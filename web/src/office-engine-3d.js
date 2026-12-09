// Production Real-Time 3D Modern Office Engine for 「Vega 现代工作室 · Vega Studio」.
//
// Visual & Performance Architecture:
//   - Tactile Pixar/Apple Scandinavian-Japanese architectural diorama powered by Three.js WebGL2
//   - Consumes ANY deterministic `OfficeLayout` from `shared/office-layout.ts` (4 archetypes × 4 themes × 4..12 desks)
//   - `createInstancedBatcher` collapses all repeated static furniture/trim/slats/casters/foliage into `THREE.InstancedMesh`
//     with `matrixAutoUpdate = false`, keeping static scene draw calls dramatically low (< 65 total!)
//   - Single 1024×1024 tight-frustum directional sun shadow map + at most 3 non-shadow practical PointLights
//     paired with emissive bulbs, volumetric cones & pre-baked warm radial glow pool decals
//   - Staggered round-robin live monitor CanvasTexture uploads (1–2 screens/frame at ~7fps effective)
//   - Fixed-capacity `InstancedMesh` zero-GC particle pools (steam, rain/motes/petals, confetti/fireworks)
//   - Pre-allocated Vector3/Matrix4/Quaternion/Color scratch objects outside RAF (strict zero per-frame GC)
//   - 100% `OfficeEngineAPI` compliance + leak-free disposal across `setLayout()` & `destroy()`.

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import {
  OFFICE_FLOOR_BOUNDS,
  OFFICE_TILE_SIZE,
  floorGridTo3D,
  generateOfficeLayout,
  officeActionToBuildingAction,
  world3DToFloorGrid,
} from "../../shared/office-layout";
import {
  TOWN_RESIDENTS,
  pickResidentLine as defaultPickResidentLine,
} from "../../shared/town-residents";
import {
  createAnchorReservationRegistry,
  createTownPathfinder,
} from "./town-pathfinding.js";
import {
  resolveTownAvatar as defaultResolveTownAvatar,
} from "./chibi-locomotion.js";
import {
  resolveOuterPlacement,
  getOuterWallStyle,
} from "./office-outer-plan.js";
import {
  OUTER_WORLD_BOUNDS,
  buildOuterOffice3D,
} from "./office-outer-3d.js";

// ============================================================================
// 1. WebGL Detection & Constants
// ============================================================================

/** Detect whether WebGL rendering is available in the current browser runtime. */
export function isWebGLAvailable() {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  try {
    const canvas = document.createElement("canvas");
    const gl =
      canvas.getContext("webgl2", { failIfMajorPerformanceCaveat: false }) ||
      canvas.getContext("webgl", { failIfMajorPerformanceCaveat: false }) ||
      canvas.getContext("experimental-webgl", { failIfMajorPerformanceCaveat: false });
    if (!gl) return false;
    const lose = typeof gl.getExtension === "function" ? gl.getExtension("WEBGL_lose_context") : null;
    if (lose && typeof lose.loseContext === "function") {
      try { lose.loseContext(); } catch {}
    }
    return true;
  } catch {
    return false;
  }
}

const FLOOR_WIDTH_3D = OFFICE_FLOOR_BOUNDS.width * 0.5; // 18.0m
const FLOOR_DEPTH_3D = OFFICE_FLOOR_BOUNDS.height * 0.6; // 10.2m
const FLOOR_HALF_W = FLOOR_WIDTH_3D * 0.5; // 9.0m
const FLOOR_HALF_D = FLOOR_DEPTH_3D * 0.5; // 5.1m
const WALL_H = 4.25;
const DAY_CYCLE_DEFAULT_MS = 86_400_000; // Real-world 24h wall-clock cycle default
const VIEWPORT_DEBOUNCE_MS = 2000;
const NPC_WALK_SPEED_PX = 44;
const NPC_RUN_SPEED_PX = 74;

const SKIN_HEX = Object.freeze({
  fair: "#fae4d4",
  peach: "#f6d7c0",
  warm: "#ebb990",
  tan: "#d49769",
  deep: "#ab6d47",
});

const EMOTE_META = Object.freeze({
  heart: { glyph: "♥", color: "#e5485e" },
  alert: { glyph: "!", color: "#e64848" },
  question: { glyph: "?", color: "#d99026" },
  idea: { glyph: "💡", color: "#3b82f6" },
  coffee: { glyph: "☕", color: "#b86b35" },
  zzz: { glyph: "zZ", color: "#64748b" },
  fire: { glyph: "🔥", color: "#ea580c" },
  sparkle: { glyph: "✦", color: "#eab308" },
  music: { glyph: "♪", color: "#9333ea" },
  sweat: { glyph: "💧", color: "#0284c7" },
});

const CONFETTI_HEX = [
  "#f59e0b",
  "#ef4444",
  "#3b82f6",
  "#10b981",
  "#ec4899",
  "#a855f7",
  "#38bdf8",
  "#fde047",
];

// ============================================================================
// 2. Pure Math, Color & State Utilities
// ============================================================================

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function shortestAngleDelta(a, b) {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function hashStr(str) {
  let h = 2166136261 >>> 0;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function makeRng(seed) {
  let s = (seed >>> 0) || 1337;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hexToRgbObj(hex, fallback = { r: 224, g: 200, b: 164 }) {
  if (typeof hex !== "string" || !/^#[0-9a-fA-F]{6}$/.test(hex)) return fallback;
  const n = parseInt(hex.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function rgbCss(r, g, b, a = 1) {
  const cr = clamp(Math.round(r), 0, 255);
  const cg = clamp(Math.round(g), 0, 255);
  const cb = clamp(Math.round(b), 0, 255);
  return a >= 1 ? `rgb(${cr},${cg},${cb})` : `rgba(${cr},${cg},${cb},${a})`;
}

function facingToYaw(facing) {
  switch (facing) {
    case "up": return Math.PI;
    case "right": return Math.PI * 0.5;
    case "left": return -Math.PI * 0.5;
    case "down":
    default: return 0;
  }
}

function dirFromDelta(dx, dy, fallback = "down") {
  if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) return fallback;
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? "right" : "left";
  return dy >= 0 ? "down" : "up";
}

function normalizeResidentMode(mode, showFlag) {
  if (mode === "auto" || mode === "all" || mode === "off") return mode;
  if (showFlag === false) return "off";
  return "auto";
}

// Locked exact 13 TownWeatherId values (contract #89; inline so frontend compiles independently)
const SAKURA_PETAL_HEX = ["#ffb7cf", "#ffd0e1", "#ffe6ef", "#f8a6c4"];
const BREEZE_LEAF_HEX = ["#7ab885", "#94ca98", "#a8d8a2"];

const MODERN_RESIDENT_META = Object.freeze({
  "resident:tavern_keeper": { name: "驻店咖啡师·老麦", title: "茶水间咖啡师" },
  "resident:guild_maid": { name: "行政·星璃", title: "工作室行政" },
  "resident:postman": { name: "内勤·阿羽", title: "工作室行政内勤" },
});

const MODERN_FALLBACK_LINES = Object.freeze({
  "resident:tavern_keeper": [
    "刚烘好的耶加雪菲，来杯手冲醒醒神？",
    "今天燕麦拿铁拉花手感特别顺。",
    "晚点顺路去买点猫粮，楼下橘猫又来晒太阳了。",
    "下雨天最适合在茶水间听水壶咕嘟冒泡。",
    "加班也别忘喝口温水，冰美式给你留好了。",
  ],
  "resident:guild_maid": [
    "午饭点单还差两位，今天大家想吃轻食还是热汤面？",
    "窗台绿植刚浇过水，今天通风很舒服。",
    "周末打算去江边慢跑五公里，天气预报说放晴。",
    "快递刚送到茶水间旁边的置物架啦。",
    "工作室简报整理好了，空了随时翻翻看。",
  ],
  "resident:postman": [
    "刚把新的工作室简报放到任务看板旁边了。",
    "外面起风了，晚上回去记得多带件薄外套。",
    "楼下那家面包店新出了海盐卷，下午茶可以冲！",
    "今天步数已经破八千，效率拉满。",
    "傍晚光线真好，落地窗那边拍照特别出片。",
  ],
});

function pickModernFallbackLine(residentId, seed = 0) {
  const pool = MODERN_FALLBACK_LINES[residentId] || MODERN_FALLBACK_LINES["resident:guild_maid"];
  const idx = Math.abs(Math.floor(seed)) % pool.length;
  return pool[idx];
}

function dayPhaseFromHour(h) {
  const hr = ((Number(h) || 10) % 24 + 24) % 24;
  if (hr >= 5.5 && hr < 8.5) return "dawn";
  if (hr >= 8.5 && hr < 17.0) return "day";
  if (hr >= 17.0 && hr < 19.5) return "dusk";
  if (hr >= 19.5 && hr < 21.5) return "evening";
  return "night";
}

function isRealTaskUrgent(data, fallbackTask = null, fallbackPriority = "autonomous") {
  const task = data?.task !== undefined ? data.task : fallbackTask;
  const priority = data?.priority ?? fallbackPriority;
  if (task && (task.needsAttention || task.status === "waiting" || task.status === "approval")) return true;
  if (priority === "task_attention") return true;
  if (priority === "side_quest") return false;
  return data?.activity === "alert_help";
}

function isRainyWeather(weather) {
  return weather === "drizzle" || weather === "rain" || weather === "thunder";
}

function prefersReducedMotion() {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function isInkDarkTheme() {
  if (typeof document === "undefined") return false;
  return document.documentElement?.getAttribute("data-theme") === "ink-dark";
}

function tileCenter3D(gx, gy) {
  return floorGridTo3D(gx + 0.5, gy + 0.5);
}

function rectCenter3D(rect) {
  return floorGridTo3D(rect.gx + rect.gw * 0.5, rect.gy + rect.gh * 0.5);
}

function worldPxTo3D(wx, wy, tileSize = OFFICE_TILE_SIZE) {
  return floorGridTo3D(wx / tileSize, wy / tileSize);
}

function layoutSignature(layout) {
  if (!layout) return "";
  const outerMode = resolveOuterPlacement(layout).mode;
  return `${layout.groupId}|${layout.layoutSeed}|${layout.archetypeId}|${layout.themeId}|${layout.desks?.length || 0}|${outerMode}`;
}

function deskCountBucket(citizenCount) {
  const n = Math.max(1, Math.floor(Number(citizenCount) || 4));
  return Math.max(4, Math.min(12, Math.ceil(n / 2) * 2));
}

function formatTownHour(hour) {
  const hNorm = ((Number(hour) || 0) % 24 + 24) % 24;
  const hh = Math.floor(hNorm);
  const mm = Math.floor((hNorm - hh) * 60);
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function freezeStatic(obj) {
  obj.updateMatrix();
  obj.matrixAutoUpdate = false;
  return obj;
}

// ============================================================================
// 3. Disposable GPU Resource Bag & Static InstancedMesh Batcher
// ============================================================================

function createDisposableBag() {
  const geometries = new Set();
  const materials = new Set();
  const textures = new Set();
  return {
    geo(g) {
      if (g) geometries.add(g);
      return g;
    },
    mat(m) {
      if (m) materials.add(m);
      return m;
    },
    tex(t) {
      if (t) textures.add(t);
      return t;
    },
    disposeAll() {
      for (const g of geometries) {
        try { g.dispose(); } catch {}
      }
      for (const m of materials) {
        try { m.dispose(); } catch {}
      }
      for (const t of textures) {
        try { t.dispose(); } catch {}
      }
      geometries.clear();
      materials.clear();
      textures.clear();
    },
  };
}

/**
 * Safely merges heterogeneous Three.js geometries (indexed or non-indexed)
 * into a single BufferGeometry so multi-part furniture/character pieces render in 1 draw call.
 */
function mergeNormalizedGeos(parts) {
  const prepared = [];
  for (const item of parts) {
    if (!item) continue;
    const raw = item.geo || item;
    const g = raw.index ? raw.toNonIndexed() : raw.clone();
    if (item.matrix) g.applyMatrix4(item.matrix);
    if (!g.attributes.normal) g.computeVertexNormals();
    if (!g.attributes.uv) {
      const count = g.attributes.position.count;
      g.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(count * 2), 2));
    }
    for (const key of Object.keys(g.attributes)) {
      if (key !== "position" && key !== "normal" && key !== "uv") {
        g.deleteAttribute(key);
      }
    }
    prepared.push(g);
  }
  const merged = mergeGeometries(prepared, false);
  for (const g of prepared) g.dispose();
  if (!merged) throw new Error("Failed to merge normalized geometries");
  return merged;
}

/**
 * Merges multi-color parts into a single vertex-colored BufferGeometry (1 draw call!).
 * Each entry is `{ geo, matrix?, color }` where `color` is a THREE.Color or CSS hex string.
 */
const _vcTmpCol = new THREE.Color();
function mergeColoredGeos(parts) {
  const prepared = [];
  for (const item of parts) {
    if (!item) continue;
    const raw = item.geo || item;
    const g = raw.index ? raw.toNonIndexed() : raw.clone();
    if (item.matrix) g.applyMatrix4(item.matrix);
    if (!g.attributes.normal) g.computeVertexNormals();
    const count = g.attributes.position.count;
    if (!g.attributes.uv) {
      g.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(count * 2), 2));
    }
    for (const key of Object.keys(g.attributes)) {
      if (key !== "position" && key !== "normal" && key !== "uv" && key !== "color") {
        g.deleteAttribute(key);
      }
    }
    const c = item.color?.isColor ? item.color : _vcTmpCol.set(item.color || "#ffffff");
    const colArr = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      colArr[i * 3] = c.r;
      colArr[i * 3 + 1] = c.g;
      colArr[i * 3 + 2] = c.b;
    }
    g.setAttribute("color", new THREE.BufferAttribute(colArr, 3));
    prepared.push(g);
  }
  const merged = mergeGeometries(prepared, false);
  for (const g of prepared) g.dispose();
  if (!merged) throw new Error("Failed to merge vertex-colored geometries");
  return merged;
}

function makeTrsMatrix(px = 0, py = 0, pz = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
  const m = new THREE.Matrix4();
  m.compose(
    new THREE.Vector3(px, py, pz),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz, "XYZ")),
    new THREE.Vector3(sx, sy, sz),
  );
  return m;
}

/**
 * Collapses ALL static architectural/furniture/foliage meshes by material (and optional
 * vertex-color PBR buckets) into single merged BufferGeometries with `matrixAutoUpdate = false`,
 * keeping an entire 12-desk architectural studio under ~28 static draw calls!
 */
function createStaticMergedBatcher(bag, vcMaterials = {}) {
  const buckets = new Map();
  const tmpPos = new THREE.Vector3();
  const tmpQuat = new THREE.Quaternion();
  const tmpEuler = new THREE.Euler();
  const tmpScale = new THREE.Vector3(1, 1, 1);

  function addMatrix(geometry, material, matrix, castShadow = false, receiveShadow = false) {
    const vcKey = material?.userData?.vcBucket;
    const targetMat = vcKey && vcMaterials[vcKey] ? vcMaterials[vcKey] : material;
    const useVC = Boolean(vcKey && vcMaterials[vcKey]);
    const key = targetMat.uuid;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        material: targetMat,
        useVC,
        castShadow: false,
        receiveShadow: !targetMat.transparent,
        parts: [],
      };
      buckets.set(key, bucket);
    }
    if (castShadow && !targetMat.transparent) bucket.castShadow = true;
    if (receiveShadow && !targetMat.transparent) bucket.receiveShadow = true;
    bucket.parts.push({
      geo: geometry,
      matrix: matrix.clone(),
      color: useVC ? material.color.clone() : null,
    });
  }

  function addTRS(geometry, material, px, py, pz, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1, castShadow = false, receiveShadow = false, parentMatrix = null) {
    tmpPos.set(px, py, pz);
    tmpEuler.set(rx, ry, rz, "XYZ");
    tmpQuat.setFromEuler(tmpEuler);
    tmpScale.set(sx, sy, sz);
    const mat = new THREE.Matrix4().compose(tmpPos, tmpQuat, tmpScale);
    if (parentMatrix) mat.premultiply(parentMatrix);
    addMatrix(geometry, material, mat, castShadow, receiveShadow);
  }

  function flush(targetGroup) {
    let drawCount = 0;
    for (const b of buckets.values()) {
      if (!b.parts.length) continue;
      const merged = bag.geo(b.useVC ? mergeColoredGeos(b.parts) : mergeNormalizedGeos(b.parts));
      const mesh = new THREE.Mesh(merged, b.material);
      mesh.castShadow = b.castShadow;
      mesh.receiveShadow = b.receiveShadow;
      freezeStatic(mesh);
      targetGroup.add(mesh);
      drawCount++;
    }
    buckets.clear();
    return drawCount;
  }

  return { addMatrix, addTRS, flush };
}

// ============================================================================
// 4. Scoped Frosted-Glass Overlay Styles (Light + ink-dark + Night Adaptive)
// ============================================================================

const OVERLAY_STYLE_ID = "vega-office-3d-overlay-styles";

function ensureOverlayStyles() {
  if (typeof document === "undefined") return;
  if (document.getElementById(OVERLAY_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = OVERLAY_STYLE_ID;
  style.textContent = `
.vega-o3d-overlay {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
  z-index: 6;
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif;
  --o3d-bg: rgba(255, 253, 250, 0.88);
  --o3d-bg-strong: rgba(255, 254, 252, 0.95);
  --o3d-border: rgba(30, 38, 52, 0.12);
  --o3d-text: #181c24;
  --o3d-muted: #5d6678;
  --o3d-shadow: 0 10px 28px rgba(24, 32, 48, 0.14), 0 1px 3px rgba(24, 32, 48, 0.08);
}
.vega-o3d-overlay[data-tone="dark"],
:root[data-theme="ink-dark"] .vega-o3d-overlay {
  --o3d-bg: rgba(18, 25, 42, 0.90);
  --o3d-bg-strong: rgba(24, 33, 54, 0.96);
  --o3d-border: rgba(214, 226, 252, 0.25);
  --o3d-text: #f5f7ff;
  --o3d-muted: #b0c0de;
  --o3d-shadow: 0 12px 30px rgba(4, 8, 20, 0.46), 0 0 0 1px rgba(255, 224, 178, 0.06);
}
.vega-o3d-bubble {
  position: absolute;
  left: 0;
  top: 0;
  max-width: 232px;
  padding: 7px 11px;
  border-radius: 14px 14px 14px 4px;
  background: var(--o3d-bg);
  border: 1px solid var(--o3d-border);
  box-shadow: var(--o3d-shadow);
  backdrop-filter: blur(14px) saturate(1.45);
  -webkit-backdrop-filter: blur(14px) saturate(1.45);
  color: var(--o3d-text);
  transform: translate3d(-9999px, -9999px, 0) translate(-50%, -100%);
  will-change: transform, opacity;
  transition: opacity 0.2s ease;
  pointer-events: none;
}
.vega-o3d-bubble.style-thought { border-radius: 16px; border-style: dashed; }
.vega-o3d-bubble.style-shout {
  border-color: rgba(234, 88, 12, 0.48);
  box-shadow: var(--o3d-shadow), 0 0 0 1px rgba(245, 158, 11, 0.22);
}
.vega-o3d-bubble.style-emote {
  padding: 4px 9px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.vega-o3d-bubble-head {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-bottom: 2px;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.01em;
}
.vega-o3d-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
.vega-o3d-bubble-text { font-size: 12px; line-height: 1.42; font-weight: 500; word-break: break-word; }
.vega-o3d-emote-glyph { font-size: 13px; line-height: 1; font-weight: 700; }
.vega-o3d-hover {
  position: absolute;
  left: 0;
  top: 0;
  z-index: 16;
  pointer-events: none;
  padding: 6px 11px;
  border-radius: 11px;
  background: var(--o3d-bg-strong);
  border: 1px solid var(--o3d-border);
  box-shadow: var(--o3d-shadow);
  backdrop-filter: blur(16px) saturate(1.4);
  -webkit-backdrop-filter: blur(16px) saturate(1.4);
  color: var(--o3d-text);
  display: flex;
  align-items: center;
  gap: 7px;
  opacity: 0;
  transform: translate3d(-9999px, -9999px, 0) translate(-50%, -132%);
  will-change: transform, opacity;
  transition: opacity 0.14s ease;
  white-space: nowrap;
}
.vega-o3d-hover.visible { opacity: 1; }
.vega-o3d-hover-title { font-size: 12px; font-weight: 700; }
.vega-o3d-hover-sub { font-size: 11px; color: var(--o3d-muted); font-weight: 500; }
.vega-o3d-badge {
  position: absolute;
  left: 0;
  top: 0;
  transform: translate3d(-9999px, -9999px, 0) translate(-50%, -100%);
  will-change: transform;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  line-height: 1.15;
  white-space: nowrap;
  box-shadow: 0 6px 16px rgba(15, 23, 42, 0.22);
  pointer-events: none;
}
.vega-o3d-badge.kind-urgent {
  background: linear-gradient(135deg, #ef4444, #dc2626);
  color: #ffffff;
  border: 1px solid rgba(255, 255, 255, 0.45);
  animation: vega-o3d-pulse 1.25s ease-in-out infinite;
  pointer-events: auto;
  cursor: pointer;
}
.vega-o3d-badge.kind-zzz {
  padding: 2px 7px;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.04em;
  background: rgba(248, 250, 252, 0.80);
  color: #5b6288;
  border: 1px solid rgba(139, 111, 168, 0.28);
  box-shadow: 0 3px 10px rgba(30, 41, 59, 0.12);
  animation: vega-o3d-zzz 2.8s ease-in-out infinite;
}
.vega-o3d-overlay[data-tone="dark"] .vega-o3d-badge.kind-zzz,
:root[data-theme="ink-dark"] .vega-o3d-overlay .vega-o3d-badge.kind-zzz {
  background: rgba(24, 32, 54, 0.82);
  color: #c7d2fe;
  border-color: rgba(165, 180, 252, 0.30);
}
.vega-o3d-overlay[data-paused="true"] .vega-o3d-badge.kind-zzz,
.vega-o3d-overlay[data-reduced-motion="true"] .vega-o3d-badge.kind-zzz {
  animation: none;
}
.vega-o3d-edge-arrow {
  position: absolute;
  left: 0;
  top: 0;
  z-index: 14;
  transform: translate3d(-9999px, -9999px, 0) translate(-50%, -50%);
  will-change: transform;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 999px;
  background: rgba(220, 38, 38, 0.94);
  color: #ffffff;
  border: 1px solid rgba(255, 226, 226, 0.65);
  box-shadow: 0 8px 22px rgba(185, 28, 28, 0.38);
  font-size: 11.5px;
  font-weight: 700;
  cursor: pointer;
  pointer-events: auto;
  white-space: nowrap;
  transition: background 0.14s ease, filter 0.14s ease;
}
.vega-o3d-edge-arrow:hover { background: #b91c1c; filter: brightness(1.06); }
.vega-o3d-edge-chevron { display: inline-block; font-size: 11px; line-height: 1; }
@keyframes vega-o3d-pulse {
  0%, 100% { box-shadow: 0 6px 16px rgba(220, 38, 38, 0.32), 0 0 0 0 rgba(239, 68, 68, 0.42); filter: brightness(1); }
  50% { box-shadow: 0 8px 22px rgba(220, 38, 38, 0.48), 0 0 0 5px rgba(239, 68, 68, 0.0); filter: brightness(1.09); }
}
@keyframes vega-o3d-zzz {
  0%, 100% { opacity: 0.68; margin-top: 0px; }
  50% { opacity: 0.94; margin-top: -5px; }
}
@media (prefers-reduced-motion: reduce) {
  .vega-o3d-badge.kind-urgent,
  .vega-o3d-badge.kind-zzz { animation: none; }
}
@media (pointer: coarse) {
  .vega-o3d-bubble,
  .vega-o3d-hover {
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    background: var(--o3d-bg-strong);
  }
}
`;
  document.head.appendChild(style);
}

// ============================================================================
// 5. Procedural High-Craft Canvas Textures (Theme-Aware & Pre-Baked Glows!)
// ============================================================================

function getThemeInteriorPalette(themeId, tc) {
  if (themeId === "coastal") {
    return {
      floorBase: "#cdb697",
      floorAlt: "#bfa684",
      floorHighlight: "#dfd0b8",
      floorPlankLine: "#8e7556",
      wallPlaster: "#e9eef2",
      baseboard: "#b3a089",
      cornice: "#cba250",
      deskTop: "#c3a27a",
      deskEdge: "#8a6d4b",
      walnut: "#624731",
      counterFront: "#8d6d4c",
      counterShade: "#6f5337",
      pantryTileBase: "#7f94a6",
      pantryTileGrout: "#5c7082",
      counterStone: "#edf1f3",
      rugBase: "#86a0b5",
      rugInner: "#dce5ec",
      rugBorder: "#365672",
      meetingFloor: "#8ca6b8",
      meetingInner: "#dae5ec",
      meetingBorder: "#3b5f7a",
      sofaMain: "#4d718f",
      sofaShade: "#375570",
      throwBlanket: "#e6dccb",
      pillowA: "#c9583c",
      pillowB: "#d49f4c",
      pillowC: "#1e5b73",
      chairShell: "#d4cbbd",
      chairCushion: "#436885",
      drawerBody: "#cdc2b2",
      deskMats: ["#35586e", "#a86245", "#3f6a60", "#424e60"],
      mugs: ["#e9e1d4", "#c9583c", "#3b6f8a", "#d19c46", "#548273"],
      books: ["#2b5470", "#bf563b", "#cc9c4b", "#3f6e62", "#69584a", "#e4dacb"],
      potRim: "#9f7f5d",
      accent: "#186496",
    };
  }
  if (themeId === "kyoto") {
    return {
      floorBase: "#c6ad84",
      floorAlt: "#b79c71",
      floorHighlight: "#dbc7a4",
      floorPlankLine: "#826b48",
      wallPlaster: "#e7e1d4",
      baseboard: "#7b5e3f",
      cornice: "#c29244",
      deskTop: "#b88a55",
      deskEdge: "#7c5a34",
      walnut: "#4a3220",
      counterFront: "#7a5538",
      counterShade: "#5c3e26",
      pantryTileBase: "#7f8a7c",
      pantryTileGrout: "#5b6658",
      counterStone: "#eceae2",
      rugBase: "#8f9982",
      rugInner: "#dfd9c7",
      rugBorder: "#3e523a",
      meetingFloor: "#839186",
      meetingInner: "#d9dfd6",
      meetingBorder: "#394f46",
      sofaMain: "#5c7353",
      sofaShade: "#44593d",
      throwBlanket: "#e4d9c3",
      pillowA: "#c26124",
      pillowB: "#e3d3b4",
      pillowC: "#2e4866",
      chairShell: "#cfc5b3",
      chairCushion: "#4b6444",
      drawerBody: "#baaa8f",
      deskMats: ["#3a543c", "#7c5636", "#35495e", "#595242"],
      mugs: ["#ebe2d3", "#496d4e", "#c06228", "#2f4861", "#aa8a56"],
      books: ["#33573d", "#b55a26", "#2b435c", "#7d6040", "#983d32", "#e5dccb"],
      potRim: "#785a3a",
      accent: "#2d6643",
    };
  }
  if (themeId === "loft") {
    return {
      floorBase: "#bab0a2",
      floorAlt: "#aca192",
      floorHighlight: "#d1c7b8",
      floorPlankLine: "#7d7366",
      wallPlaster: "#e2ddd4",
      baseboard: "#4e4741",
      cornice: "#ba8b46",
      deskTop: "#b89468",
      deskEdge: "#7a5f40",
      walnut: "#3d322c",
      counterFront: "#7e5e41",
      counterShade: "#61462e",
      pantryTileBase: "#7e858f",
      pantryTileGrout: "#5a616b",
      counterStone: "#eae7e0",
      rugBase: "#968d82",
      rugInner: "#dcd5ca",
      rugBorder: "#8c4a2b",
      meetingFloor: "#86909d",
      meetingInner: "#d4dae2",
      meetingBorder: "#3c4857",
      sofaMain: "#a35e31",
      sofaShade: "#804620",
      throwBlanket: "#e2d8c8",
      pillowA: "#365478",
      pillowB: "#e4daca",
      pillowC: "#496042",
      chairShell: "#3d424c",
      chairCushion: "#7a5134",
      drawerBody: "#454b56",
      deskMats: ["#2f3a48", "#7d4c2c", "#3c503e", "#504740"],
      mugs: ["#e8e0d2", "#b55a2c", "#375270", "#4d6346", "#c79444"],
      books: ["#304966", "#ae4e26", "#42553d", "#5c493d", "#bf9042", "#dfd6c7"],
      potRim: "#5c5148",
      accent: "#b85625",
    };
  }
  // nordic (default)
  return {
    floorBase: "#d1b182",
    floorAlt: "#c2a06f",
    floorHighlight: "#e3cca6",
    floorPlankLine: "#8e7149",
    wallPlaster: "#eae4d9",
    baseboard: "#a69174",
    cornice: "#c79e4d",
    deskTop: "#c19a67",
    deskEdge: "#87663e",
    walnut: "#593c26",
    counterFront: "#896643",
    counterShade: "#6b4d30",
    pantryTileBase: "#8c8b84",
    pantryTileGrout: "#66655e",
    counterStone: "#efece4",
    rugBase: "#929e8f",
    rugInner: "#e2e0d6",
    rugBorder: "#48594c",
    meetingFloor: "#8e9cab",
    meetingInner: "#dce2e8",
    meetingBorder: "#45586d",
    sofaMain: "#637364",
    sofaShade: "#4b5a4c",
    throwBlanket: "#e8dfd0",
    pillowA: "#c45736",
    pillowB: "#d2a046",
    pillowC: "#385678",
    chairShell: "#d4cdc0",
    chairCushion: "#47607a",
    drawerBody: "#cdc4b4",
    deskMats: ["#384c63", "#43634d", "#915338", "#544e45"],
    mugs: ["#ede5d8", "#c45736", "#496d58", "#3d5c82", "#ce9c46"],
    books: ["#2b5080", "#b85334", "#446a52", "#c4923e", "#634e40", "#e8dfd0"],
    potRim: "#927452",
    accent: tc.accent || "#2458d4",
  };
}

function makeOakFloorTextures(themeColors, seedHash = 42, pal = null) {
  const W = 1024;
  const H = 1024;
  const colCanvas = document.createElement("canvas");
  colCanvas.width = W;
  colCanvas.height = H;
  const ctx = colCanvas.getContext("2d");

  const RW = 512;
  const RH = 512;
  const roughCanvas = document.createElement("canvas");
  roughCanvas.width = RW;
  roughCanvas.height = RH;
  const rctx = roughCanvas.getContext("2d");

  const srcCol = pal || themeColors;
  const baseRgb = hexToRgbObj(srcCol.floorBase, { r: 222, g: 203, b: 169 });
  const altRgb = hexToRgbObj(srcCol.floorAlt, { r: 210, g: 188, b: 150 });
  const hiRgb = hexToRgbObj(srcCol.floorHighlight, { r: 235, g: 220, b: 185 });
  const lineRgb = hexToRgbObj(srcCol.floorPlankLine, { r: 176, g: 151, b: 114 });

  ctx.fillStyle = srcCol.floorBase || "#decba9";
  ctx.fillRect(0, 0, W, H);
  rctx.fillStyle = "#b8b8b8";
  rctx.fillRect(0, 0, RW, RH);

  const rows = 14;
  const rowH = H / rows;
  const rand = makeRng(seedHash ^ 0x9e3779b9);

  for (let r = 0; r < rows; r++) {
    const y = r * rowH;
    const cols = 3;
    const offset = ((r % 3) * (W / (cols * 3))) + (rand() - 0.5) * 32;
    for (let c = -1; c <= cols; c++) {
      const x = c * (W / cols) + offset;
      const pw = W / cols;
      const mix = rand();
      // Rich clean architectural timber tonal variation (no dark knots or speckles)
      const tone = (rand() - 0.5) * 15;
      const warmth = (rand() - 0.5) * 5;
      const R = lerp(baseRgb.r, altRgb.r, mix) + tone + warmth;
      const G = lerp(baseRgb.g, altRgb.g, mix) + tone * 0.90 + warmth * 0.35;
      const B = lerp(baseRgb.b, altRgb.b, mix) + tone * 0.78 - warmth * 0.35;
      ctx.fillStyle = rgbCss(R, G, B);
      ctx.fillRect(x, y, pw, rowH);

      // Gentle lengthwise sheen gradient
      const pg = ctx.createLinearGradient(x, y, x, y + rowH);
      pg.addColorStop(0, rgbCss(hiRgb.r, hiRgb.g, hiRgb.b, 0.11));
      pg.addColorStop(0.5, "rgba(0,0,0,0)");
      pg.addColorStop(1, rgbCss(lineRgb.r * 0.74, lineRgb.g * 0.70, lineRgb.b * 0.64, 0.12));
      ctx.fillStyle = pg;
      ctx.fillRect(x, y, pw, rowH);

      const roughVal = Math.round(172 + (rand() - 0.5) * 22);
      rctx.fillStyle = `rgb(${roughVal},${roughVal},${roughVal})`;
      rctx.fillRect(x * 0.5, y * 0.5, pw * 0.5, rowH * 0.5);

      // Clean, readable straight-grain wood lines (0 knots / 0 speckles)
      for (let g = 0; g < 13; g++) {
        const gy = y + (g + 0.5 + (rand() - 0.5) * 0.42) * (rowH / 13);
        ctx.strokeStyle = rand() > 0.42
          ? rgbCss(lineRgb.r * 0.80, lineRgb.g * 0.76, lineRgb.b * 0.70, 0.095 + rand() * 0.055)
          : rgbCss(hiRgb.r, hiRgb.g, hiRgb.b, 0.08 + rand() * 0.05);
        ctx.lineWidth = 0.9 + rand() * 1.1;
        ctx.beginPath();
        ctx.moveTo(x, gy);
        ctx.bezierCurveTo(
          x + pw * 0.33, gy + (rand() - 0.5) * 2.5,
          x + pw * 0.66, gy + (rand() - 0.5) * 2.5,
          x + pw, gy + (rand() - 0.5) * 1.6,
        );
        ctx.stroke();
      }
      // Crisp micro-bevel seam between planks
      ctx.strokeStyle = rgbCss(lineRgb.r * 0.66, lineRgb.g * 0.61, lineRgb.b * 0.55, 0.36);
      ctx.lineWidth = 1.6;
      ctx.strokeRect(x + 0.5, y + 0.5, pw - 1, rowH - 1);
      ctx.strokeStyle = rgbCss(hiRgb.r, hiRgb.g, hiRgb.b, 0.15);
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.moveTo(x + 2, y + 2);
      ctx.lineTo(x + pw - 2, y + 2);
      ctx.stroke();

      rctx.strokeStyle = "#d8d8d8";
      rctx.lineWidth = 1.0;
      rctx.strokeRect(x * 0.5, y * 0.5, pw * 0.5, rowH * 0.5);
    }
  }

  const map = new THREE.CanvasTexture(colCanvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(2.6, 1.8);
  map.anisotropy = 8;

  const roughMap = new THREE.CanvasTexture(roughCanvas);
  roughMap.wrapS = roughMap.wrapT = THREE.RepeatWrapping;
  roughMap.repeat.set(2.6, 1.8);
  roughMap.anisotropy = 4;
  return { map, roughMap };
}

function makeLimestoneTileTexture(themeColors, seedHash = 109, pal = null, repeatX = 1.6, repeatY = 1.4) {
  // Clean, large-format matte limestone / porcelain tiles: smooth mineral slabs, ~3% macro tile variance, crisp hairline grout (NO terrazzo chips/speckles!)
  const S = 512;
  const c = document.createElement("canvas");
  c.width = S;
  c.height = S;
  const ctx = c.getContext("2d");
  const srcCol = pal || themeColors;
  const baseRgb = hexToRgbObj(srcCol.pantryTileBase || "#7f94a6", { r: 127, g: 148, b: 166 });
  const groutRgb = hexToRgbObj(srcCol.pantryTileGrout || "#5c7082", { r: 92, g: 112, b: 130 });

  ctx.fillStyle = rgbCss(baseRgb.r, baseRgb.g, baseRgb.b);
  ctx.fillRect(0, 0, S, S);

  const grid = 4;
  const cell = S / grid;
  const rand = makeRng(seedHash ^ 0x517cc1b7);

  for (let row = 0; row < grid; row++) {
    for (let col = 0; col < grid; col++) {
      const tx = col * cell;
      const ty = row * cell;
      // Clean macro tile-to-tile tonal variance (~2.5–3.5% spread across 16 slabs, zero speckles)
      const delta = (rand() - 0.5) * 10.5;
      const r = clamp(Math.round(baseRgb.r + delta), 0, 255);
      const g = clamp(Math.round(baseRgb.g + delta), 0, 255);
      const b = clamp(Math.round(baseRgb.b + delta * 0.94), 0, 255);
      ctx.fillStyle = rgbCss(r, g, b);
      ctx.fillRect(tx, ty, cell, cell);

      // Subtle honed stone macro gradient across each slab
      const tg = ctx.createLinearGradient(tx, ty, tx + cell, ty + cell);
      tg.addColorStop(0, "rgba(255, 255, 255, 0.045)");
      tg.addColorStop(0.55, "rgba(255, 255, 255, 0.0)");
      tg.addColorStop(1, "rgba(22, 28, 34, 0.045)");
      ctx.fillStyle = tg;
      ctx.fillRect(tx, ty, cell, cell);
    }
  }

  // Crisp readable recessed porcelain grout grid hairlines + clean top-left micro-highlight bevel
  ctx.strokeStyle = rgbCss(groutRgb.r, groutRgb.g, groutRgb.b, 0.88);
  ctx.lineWidth = 2.6;
  for (let i = 0; i <= grid; i++) {
    const p = i * cell;
    ctx.beginPath(); ctx.moveTo(p, 0); ctx.lineTo(p, S); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, p); ctx.lineTo(S, p); ctx.stroke();
  }
  ctx.strokeStyle = "rgba(255, 255, 255, 0.22)";
  ctx.lineWidth = 1.1;
  for (let i = 0; i < grid; i++) {
    const p = i * cell + 2.2;
    ctx.beginPath(); ctx.moveTo(p, 0); ctx.lineTo(p, S); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, p); ctx.lineTo(S, p); ctx.stroke();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.anisotropy = 8;
  return tex;
}

function makeWovenRugTexture(baseHex, innerHex, borderHex, _accentHex = null, style = "calm") {
  // Bold, clean-framed flat-weave linen rug: distinct hue + crisp readable inset border (0 crosshatch / 0 dots / 0 dashed rings!)
  const S = 512;
  const c = document.createElement("canvas");
  c.width = S;
  c.height = S;
  const ctx = c.getContext("2d");
  ctx.fillStyle = baseHex || "#929e8f";
  ctx.fillRect(0, 0, S, S);

  // Subtle macro depth vignette so rug center frames furniture cleanly
  const rg = ctx.createRadialGradient(S * 0.5, S * 0.5, S * 0.08, S * 0.5, S * 0.5, S * 0.68);
  rg.addColorStop(0, "rgba(255, 252, 246, 0.11)");
  rg.addColorStop(1, "rgba(28, 25, 22, 0.09)");
  ctx.fillStyle = rg;
  ctx.fillRect(0, 0, S, S);

  // Calm tactile flat-weave linen texture (alpha 0.045–0.055, zero overview moiré)
  for (let y = 0; y < S; y += 8) {
    ctx.fillStyle = (y / 8) % 2 === 0 ? "rgba(38,34,30,0.052)" : "rgba(255,253,248,0.048)";
    ctx.fillRect(0, y, S, 4);
  }
  for (let x = 0; x < S; x += 10) {
    ctx.fillStyle = (x / 10) % 2 === 0 ? "rgba(38,34,30,0.036)" : "rgba(255,255,255,0.032)";
    ctx.fillRect(x, 0, 5, S);
  }

  if (style === "oval") {
    // Clean softly lighter rectangular inner panel anchoring the oval meeting table
    ctx.fillStyle = innerHex || "#dae5ec";
    ctx.globalAlpha = 0.24;
    ctx.fillRect(48, 48, S - 96, S - 96);
    ctx.globalAlpha = 1;
  }

  // Crisp readable architectural inset border stripe + refined light inner piping
  ctx.strokeStyle = borderHex || "#365672";
  ctx.globalAlpha = 0.68;
  ctx.lineWidth = 16;
  ctx.strokeRect(20, 20, S - 40, S - 40);
  ctx.globalAlpha = 0.78;
  ctx.strokeStyle = innerHex || "#e2e0d6";
  ctx.lineWidth = 4.5;
  ctx.strokeRect(40, 40, S - 80, S - 80);
  ctx.globalAlpha = 1;

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

function makeContactShadowTexture() {
  const S = 128;
  const c = document.createElement("canvas");
  c.width = S;
  c.height = S;
  const ctx = c.getContext("2d");
  const g = ctx.createRadialGradient(S / 2, S / 2, 4, S / 2, S / 2, S / 2);
  g.addColorStop(0, "rgba(24, 19, 14, 0.50)");
  g.addColorStop(0.40, "rgba(24, 19, 14, 0.31)");
  g.addColorStop(0.74, "rgba(24, 19, 14, 0.11)");
  g.addColorStop(1, "rgba(24, 19, 14, 0.0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, S, S);
  return new THREE.CanvasTexture(c);
}

function makeRadialGlowTexture(r = 255, g = 216, b = 148) {
  const S = 128;
  const c = document.createElement("canvas");
  c.width = S;
  c.height = S;
  const ctx = c.getContext("2d");
  const gr = ctx.createRadialGradient(S / 2, S / 2, 2, S / 2, S / 2, S / 2);
  gr.addColorStop(0, `rgba(${r},${g},${b},0.82)`);
  gr.addColorStop(0.42, `rgba(${r},${g},${b},0.34)`);
  gr.addColorStop(1, `rgba(${r},${g},${b},0.0)`);
  ctx.fillStyle = gr;
  ctx.fillRect(0, 0, S, S);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function makeSunbeamTexture() {
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext("2d");
  const g = ctx.createLinearGradient(0, 0, 256, 0);
  g.addColorStop(0.0, "rgba(255, 245, 220, 0.0)");
  g.addColorStop(0.18, "rgba(255, 245, 220, 0.28)");
  g.addColorStop(0.65, "rgba(255, 242, 214, 0.12)");
  g.addColorStop(1.0, "rgba(255, 240, 210, 0.0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 256, 256);
  return new THREE.CanvasTexture(c);
}

/** Pre-baked feathered horizontal mist bank veil for `overcast_mist` & `storm_fog` (baked ONCE!). */
function makeMistVeilTexture() {
  const W = 512;
  const H = 128;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const ctx = c.getContext("2d");
  const puffs = [
    { x: 96, y: 66, rx: 112, ry: 44, a: 0.42 },
    { x: 210, y: 58, rx: 140, ry: 50, a: 0.56 },
    { x: 330, y: 68, rx: 132, ry: 46, a: 0.48 },
    { x: 424, y: 62, rx: 98, ry: 38, a: 0.36 },
  ];
  for (const p of puffs) {
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.scale(p.rx / p.ry, 1);
    const rg = ctx.createRadialGradient(0, 0, 2, 0, 0, p.ry);
    rg.addColorStop(0.0, `rgba(255,255,255,${p.a})`);
    rg.addColorStop(0.55, `rgba(255,255,255,${(p.a * 0.45).toFixed(3)})`);
    rg.addColorStop(1.0, "rgba(255,255,255,0.0)");
    ctx.fillStyle = rg;
    ctx.beginPath();
    ctx.arc(0, 0, p.ry, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Pre-baked ultra-soft angled cloud shadow sweep band for `partly_cloudy` (baked ONCE!). */
function makeCloudShadowTexture() {
  const W = 256;
  const H = 128;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const ctx = c.getContext("2d");
  const rg = ctx.createRadialGradient(W * 0.5, H * 0.5, 8, W * 0.5, H * 0.5, W * 0.48);
  rg.addColorStop(0.0, "rgba(38, 56, 86, 0.55)");
  rg.addColorStop(0.55, "rgba(38, 56, 86, 0.22)");
  rg.addColorStop(1.0, "rgba(38, 56, 86, 0.0)");
  ctx.fillStyle = rg;
  ctx.fillRect(0, 0, W, H);
  return new THREE.CanvasTexture(c);
}

/**
 * Pre-bake crisp HiDPI 2D storybook panoramic window vista textures ONCE per room build.
 * Full `[0..1]` horizontal canvas includes `PAD_U = 0.075` safe overflow margin on both edges
 * so view-direction parallax in `makeWindowVistaMaterial` never hits edge clamping or streaks.
 */
function makeWindowVistaTextures(exteriorView, seedHash, bag) {
  const W = 1536;
  const H = 384;
  const GW = 1024;
  const GH = 256;
  const rand = makeRng((seedHash || 42) ^ 0x6c8e9cf5);

  const farCanvas = document.createElement("canvas");
  farCanvas.width = W;
  farCanvas.height = H;
  const fctx = farCanvas.getContext("2d");

  const midCanvas = document.createElement("canvas");
  midCanvas.width = W;
  midCanvas.height = H;
  const mctx = midCanvas.getContext("2d");

  const glowCanvas = document.createElement("canvas");
  glowCanvas.width = GW;
  glowCanvas.height = GH;
  const gctx = glowCanvas.getContext("2d");

  const gsX = GW / W;
  const gsY = GH / H;

  const paintGlowOrb = (x, y, r, colorInner, colorOuter) => {
    const gx = x * gsX;
    const gy = y * gsY;
    const gr = Math.max(1.5, r * gsX);
    const rad = gctx.createRadialGradient(gx, gy, 0.2, gx, gy, gr);
    rad.addColorStop(0.0, colorInner);
    rad.addColorStop(1.0, colorOuter);
    gctx.fillStyle = rad;
    gctx.beginPath();
    gctx.arc(gx, gy, gr, 0, Math.PI * 2);
    gctx.fill();
  };

  if (exteriorView === "ocean") {
    // Horizon sits at v = 0.42 -> canvas y = H * 0.58 = 222.7
    const hy = H * 0.58;

    // FAR: Soft layered distant coastal mountain headlands & pale islands resting along the horizon
    const drawIsland = (ctx, cx, spanW, peakH, col, skew = 0.0) => {
      const x0 = cx - spanW * 0.5;
      const x1 = cx + spanW * 0.5;
      const px = cx + spanW * skew;
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.moveTo(x0, hy + 3);
      ctx.bezierCurveTo(x0 + spanW * 0.22, hy - peakH * 0.25, px - spanW * 0.16, hy - peakH, px, hy - peakH);
      ctx.bezierCurveTo(px + spanW * 0.18, hy - peakH, x1 - spanW * 0.20, hy - peakH * 0.22, x1, hy + 3);
      ctx.closePath();
      ctx.fill();
    };
    // Back ultra-soft misty ridge islands
    drawIsland(fctx, W * 0.16, 360, 52, "rgba(156, 186, 202, 0.72)", -0.10);
    drawIsland(fctx, W * 0.42, 420, 62, "rgba(150, 182, 198, 0.68)", 0.12);
    drawIsland(fctx, W * 0.76, 460, 58, "rgba(154, 184, 200, 0.70)", -0.08);
    // Closer calm coastal headlands
    drawIsland(fctx, W * 0.08, 260, 34, "rgba(128, 162, 182, 0.86)", 0.08);
    drawIsland(fctx, W * 0.29, 290, 40, "rgba(124, 158, 178, 0.88)", -0.14);
    drawIsland(fctx, W * 0.58, 310, 36, "rgba(130, 164, 182, 0.84)", 0.10);
    drawIsland(fctx, W * 0.90, 320, 44, "rgba(126, 160, 180, 0.86)", -0.06);

    // MID: Charming minimalist headland cape + white & coral-striped distant lighthouse near NW corner (u ~ 0.27)
    const lhCapeX = W * 0.265;
    drawIsland(mctx, lhCapeX, 172, 24, "#6f92a6", -0.06);
    mctx.fillStyle = "#5c7d91";
    mctx.fillRect(lhCapeX - 24, hy - 22, 48, 4);
    // Minimalist tapered lighthouse tower
    const lhx = lhCapeX - 4;
    const lhy = hy - 21;
    mctx.fillStyle = "#f4f6f7";
    mctx.beginPath();
    mctx.moveTo(lhx - 6.5, lhy);
    mctx.lineTo(lhx + 6.5, lhy);
    mctx.lineTo(lhx + 4.2, lhy - 32);
    mctx.lineTo(lhx - 4.2, lhy - 32);
    mctx.closePath();
    mctx.fill();
    // Soft coral-terracotta stripe & lantern cap
    mctx.fillStyle = "#d97b66";
    mctx.beginPath();
    mctx.moveTo(lhx - 5.4, lhy - 12);
    mctx.lineTo(lhx + 5.4, lhy - 12);
    mctx.lineTo(lhx + 4.7, lhy - 21);
    mctx.lineTo(lhx - 4.7, lhy - 21);
    mctx.closePath();
    mctx.fill();
    mctx.fillStyle = "#3b5163";
    mctx.fillRect(lhx - 5.2, lhy - 34, 10.4, 2.5);
    mctx.fillStyle = "#fef4d8";
    mctx.fillRect(lhx - 3.2, lhy - 39, 6.4, 5.2);
    mctx.fillStyle = "#d97b66";
    mctx.beginPath();
    mctx.moveTo(lhx - 4.6, lhy - 39);
    mctx.lineTo(lhx, lhy - 45);
    mctx.lineTo(lhx + 4.6, lhy - 39);
    mctx.closePath();
    mctx.fill();
    paintGlowOrb(lhx, lhy - 36.5, 22, "rgba(255, 232, 174, 0.95)", "rgba(255, 224, 148, 0.0)");
    // Sailboats & coastal seabirds are rendered procedurally in `makeWindowVistaMaterial` so they glide smoothly (0 static glued boats, 0 canvas uploads!)
  } else if (exteriorView === "bamboo") {
    // FAR: Serene 3-layer misty ink-wash Kyoto mountain ridges
    const drawRidge = (baseY, amp, freq, phase, col) => {
      fctx.fillStyle = col;
      fctx.beginPath();
      fctx.moveTo(0, H);
      for (let x = 0; x <= W; x += 24) {
        const t = x / W;
        const y = baseY - Math.sin(t * Math.PI * freq + phase) * amp - Math.sin(t * Math.PI * (freq * 2.1) - phase * 0.7) * (amp * 0.34);
        fctx.lineTo(x, y);
      }
      fctx.lineTo(W, H);
      fctx.closePath();
      fctx.fill();
    };
    drawRidge(H * 0.54, 42, 4.0, 0.5, "rgba(164, 186, 174, 0.62)");
    drawRidge(H * 0.66, 36, 5.2, 2.1, "rgba(134, 162, 146, 0.78)");
    drawRidge(H * 0.79, 24, 6.4, 1.2, "rgba(110, 142, 122, 0.90)");
    // Calm soft garden gravel/wall horizon mist strip at the bottom
    const wallGrad = fctx.createLinearGradient(0, H * 0.80, 0, H);
    wallGrad.addColorStop(0.0, "rgba(196, 206, 194, 0.0)");
    wallGrad.addColorStop(0.6, "rgba(182, 196, 182, 0.38)");
    wallGrad.addColorStop(1.0, "rgba(142, 162, 144, 0.65)");
    fctx.fillStyle = wallGrad;
    fctx.fillRect(0, H * 0.80, W, H * 0.20);

    // Minimalist stone lantern (tōrō) silhouette painted on `farTex` near u = 0.29 so it stays rock-steady while bamboo sways!
    const lx = W * 0.292;
    const ly = H - 22;
    fctx.fillStyle = "#7a857d";
    fctx.fillRect(lx - 15, ly - 8, 30, 30); // base pedestal anchored to sill
    fctx.fillRect(lx - 7, ly - 44, 14, 38); // column
    fctx.beginPath(); // middle platform
    fctx.moveTo(lx - 16, ly - 44);
    fctx.lineTo(lx + 16, ly - 44);
    fctx.lineTo(lx + 12, ly - 52);
    fctx.lineTo(lx - 12, ly - 52);
    fctx.closePath();
    fctx.fill();
    // Firebox frame pillars
    fctx.fillRect(lx - 10, ly - 69, 4, 18);
    fctx.fillRect(lx + 6, ly - 69, 4, 18);
    fctx.fillStyle = "#efe2c0";
    fctx.fillRect(lx - 6, ly - 68, 12, 15);
    // Curved stone roof cap + finial knob
    fctx.fillStyle = "#6e7971";
    fctx.beginPath();
    fctx.moveTo(lx - 24, ly - 68);
    fctx.quadraticCurveTo(lx - 10, ly - 79, lx, ly - 84);
    fctx.quadraticCurveTo(lx + 10, ly - 79, lx + 24, ly - 68);
    fctx.closePath();
    fctx.fill();
    fctx.beginPath();
    fctx.arc(lx, ly - 86, 3.8, 0, Math.PI * 2);
    fctx.fill();
    paintGlowOrb(lx, ly - 60, 44, "rgba(255, 210, 124, 0.96)", "rgba(255, 192, 92, 0.0)");

    // MID: Graceful 3-depth painterly Kyoto bamboo culms & drooping pointed leaf sprigs
    const drawBambooLayer = (count, wMin, wMax, hMin, hMax, colBody, colNode, colLeaf, alpha) => {
      mctx.save();
      mctx.globalAlpha = alpha;
      for (let i = 0; i < count; i++) {
        const bx = ((i + 0.25 + rand() * 0.55) / count) * W;
        // Leave gentle breathing gap right in front of the carved stone lantern
        if (alpha > 0.85 && Math.abs(bx - lx) < 42) continue;
        const bw = lerp(wMin, wMax, rand());
        const bh = H * lerp(hMin, hMax, rand());
        const topX = bx + (rand() - 0.5) * 38;
        const segs = 6 + Math.floor(rand() * 4);
        let px = bx;
        let py = H + 6;
        for (let s = 1; s <= segs; s++) {
          const t = s / segs;
          const curve = Math.sin(t * Math.PI * 0.7) * ((topX - bx) * 0.25);
          const nx = lerp(bx, topX, t) + curve;
          const ny = H + 6 - bh * t;
          const sw = bw * (1.0 - t * 0.28);
          mctx.strokeStyle = colBody;
          mctx.lineWidth = sw;
          mctx.lineCap = "butt";
          mctx.beginPath();
          mctx.moveTo(px, py);
          mctx.lineTo(nx, ny);
          mctx.stroke();
          // Pale bamboo node joint ring
          mctx.strokeStyle = colNode;
          mctx.lineWidth = 1.6;
          mctx.beginPath();
          mctx.moveTo(nx - sw * 0.65, ny);
          mctx.lineTo(nx + sw * 0.65, ny);
          mctx.stroke();

          // Delicate drooping bamboo leaf clusters sprouting from upper/mid nodes
          if (s >= 2 && (s % 2 === 0 || rand() > 0.35)) {
            const side = (i + s) % 2 === 0 ? 1 : -1;
            const twigX = nx + side * (10 + rand() * 14);
            const twigY = ny - (4 + rand() * 8);
            mctx.strokeStyle = colBody;
            mctx.lineWidth = 1.0;
            mctx.beginPath();
            mctx.moveTo(nx, ny);
            mctx.lineTo(twigX, twigY);
            mctx.stroke();

            mctx.fillStyle = colLeaf;
            const leafN = 3 + Math.floor(rand() * 3);
            for (let k = 0; k < leafN; k++) {
              const ang = side > 0
                ? (-0.55 + k * 0.34 + (rand() - 0.5) * 0.16)
                : (Math.PI + 0.55 - k * 0.34 + (rand() - 0.5) * 0.16);
              const lLen = (15 + rand() * 13) * (0.72 + (bw / Math.max(1, wMax)) * 0.38);
              const lWid = 2.6 + rand() * 1.4;
              mctx.save();
              mctx.translate(twigX, twigY);
              mctx.rotate(ang);
              mctx.beginPath();
              mctx.moveTo(0, 0);
              mctx.quadraticCurveTo(lLen * 0.45, -lWid, lLen, 0);
              mctx.quadraticCurveTo(lLen * 0.45, lWid, 0, 0);
              mctx.closePath();
              mctx.fill();
              mctx.restore();
            }
          }
          px = nx;
          py = ny;
        }
      }
      mctx.restore();
    };
    drawBambooLayer(26, 3.2, 4.8, 0.62, 0.94, "#92b098", "#c5d6c4", "#86a88c", 0.56);
    drawBambooLayer(19, 4.8, 7.0, 0.72, 1.04, "#6f9674", "#b4cbb2", "#628b68", 0.80);
    drawBambooLayer(13, 6.6, 9.6, 0.76, 1.06, "#4d7854", "#9eb99b", "#436e4b", 0.96);
  } else if (exteriorView === "twilight_city") {
    // FAR: Tall hazy atmospheric metropolitan tower silhouettes
    let fx = -10;
    let fi = 0;
    while (fx < W + 20) {
      const bw = 34 + Math.floor(rand() * 48);
      const bh = 115 + Math.floor(rand() * 155);
      const topY = H - bh;
      fctx.fillStyle = fi % 2 === 0 ? "rgba(130, 140, 166, 0.78)" : "rgba(144, 152, 176, 0.72)";
      fctx.fillRect(fx, topY, bw, bh + 4);
      // Setback crown or slim spire on select tall towers
      if (bh > 205) {
        const sw = bw * 0.58;
        fctx.fillRect(fx + (bw - sw) * 0.5, topY - 22, sw, 23);
        if (fi % 3 === 0) {
          fctx.fillRect(fx + bw * 0.5 - 1, topY - 56, 2, 36);
        }
      }
      fx += bw + 4 + Math.floor(rand() * 14);
      fi++;
    }

    // MID: Crisp layered metropolitan skyline w/ rooftop water towers, penthouses, slim antennas & lit apartment grids (`glowTex`)
    let mx = -8;
    let mi = 0;
    const winPalette = [
      "rgba(255, 214, 142, 0.92)",
      "rgba(255, 228, 172, 0.86)",
      "rgba(168, 208, 255, 0.78)",
      "rgba(246, 184, 198, 0.74)",
    ];
    while (mx < W + 20) {
      const bw = 42 + Math.floor(rand() * 58);
      const bh = 88 + Math.floor(rand() * 142);
      const topY = H - bh;
      const shade = mi % 3 === 0 ? "#5a637c" : mi % 3 === 1 ? "#67708a" : "#515a72";
      mctx.fillStyle = shade;
      mctx.fillRect(mx, topY, bw, bh + 6);
      // Crisp vertical facade highlight edge
      mctx.fillStyle = "rgba(218, 226, 244, 0.14)";
      mctx.fillRect(mx, topY, 4, bh);
      // Rooftop penthouse / water tower / antenna silhouette
      if (mi % 4 === 0 && bw >= 52) {
        const wtx = mx + bw * 0.68;
        mctx.fillStyle = "#485066";
        mctx.fillRect(wtx - 4, topY - 9, 1.8, 9);
        mctx.fillRect(wtx + 2.2, topY - 9, 1.8, 9);
        mctx.fillRect(wtx - 6, topY - 21, 12, 13);
        mctx.beginPath();
        mctx.moveTo(wtx - 7.5, topY - 21);
        mctx.lineTo(wtx, topY - 27);
        mctx.lineTo(wtx + 7.5, topY - 21);
        mctx.closePath();
        mctx.fill();
      } else if (mi % 3 === 1) {
        mctx.fillStyle = "#4d566d";
        mctx.fillRect(mx + bw * 0.18, topY - 12, bw * 0.44, 12);
      }
      if (bh > 176 && mi % 2 === 0) {
        const ax = mx + bw * 0.48;
        mctx.fillStyle = "#4c556c";
        mctx.fillRect(ax - 1, topY - 34, 2, 34);
        // Tiny red rooftop aviation beacon in glowTex
        paintGlowOrb(ax, topY - 34, 8, "rgba(255, 96, 108, 0.96)", "rgba(255, 80, 96, 0.0)");
      }

      // Warm / cool / rose apartment window grid in `glowTex` (aligned 1:1 with `midTex`!)
      const cols = Math.max(2, Math.floor((bw - 12) / 10));
      const padX = (bw - cols * 10) * 0.5 + 2;
      for (let wy = topY + 12; wy < H - 14; wy += 12) {
        for (let c = 0; c < cols; c++) {
          if (rand() < 0.44) continue;
          const wx = mx + padX + c * 10;
          gctx.fillStyle = winPalette[Math.floor(rand() * winPalette.length)];
          gctx.fillRect(wx * gsX, wy * gsY, Math.max(1.5, 5.2 * gsX), Math.max(1.4, 5.4 * gsY));
        }
      }
      mx += bw + 3 + Math.floor(rand() * 12);
      mi++;
    }
    // Soft low-horizon evening bokeh orbs in `glowTex`
    for (let bi = 0; bi < 18; bi++) {
      const bx = (bi + 0.3 + rand() * 0.5) / 18 * W;
      const by = H - 18 - rand() * 58;
      const col = bi % 3 === 0
        ? "rgba(255, 206, 134, 0.36)"
        : bi % 3 === 1
          ? "rgba(156, 204, 255, 0.30)"
          : "rgba(244, 178, 198, 0.28)";
      paintGlowOrb(bx, by, 14 + rand() * 12, col, "rgba(255, 210, 150, 0.0)");
    }
  } else {
    // "city" (nordic): Clean 2-layer pastel architectural skyline in `farTex` + cozy rounded park treetops in `midTex`!
    // Back skyline tier
    let bx = -12;
    let bi = 0;
    while (bx < W + 24) {
      const bw = 42 + Math.floor(rand() * 52);
      const bh = 128 + Math.floor(rand() * 112);
      const topY = H - bh;
      fctx.fillStyle = bi % 2 === 0 ? "rgba(164, 180, 198, 0.72)" : "rgba(174, 188, 204, 0.66)";
      fctx.fillRect(bx, topY, bw, bh + 6);
      if (bh > 196 && bi % 3 === 0) {
        fctx.fillRect(bx + bw * 0.5 - 0.9, topY - 28, 1.8, 28);
      }
      bx += bw + 8 + Math.floor(rand() * 16);
      bi++;
    }
    // Closer articulated Nordic skyline tier (mix of clean flat parapets & gentle Scandinavian pitched gables!)
    let nx = -6;
    let ni = 0;
    while (nx < W + 20) {
      const bw = 48 + Math.floor(rand() * 56);
      const bh = 104 + Math.floor(rand() * 98);
      const topY = H - bh;
      fctx.fillStyle = ni % 3 === 0 ? "#8ea2b8" : ni % 3 === 1 ? "#9bb0c4" : "#8498ae";
      fctx.fillRect(nx, topY, bw, bh + 6);
      if (ni % 4 === 0) {
        // Gentle Nordic gable roof
        fctx.beginPath();
        fctx.moveTo(nx, topY + 1);
        fctx.lineTo(nx + bw * 0.5, topY - 18);
        fctx.lineTo(nx + bw, topY + 1);
        fctx.closePath();
        fctx.fill();
      } else {
        fctx.fillStyle = "rgba(235, 242, 248, 0.24)";
        fctx.fillRect(nx, topY, bw, 3.5);
      }
      // Subtle lit window rectangles in `glowTex` (sampled with `uvFar` so locked to towers!)
      const cols = Math.max(2, Math.floor((bw - 14) / 13));
      const padX = (bw - cols * 13) * 0.5 + 3;
      for (let wy = topY + 16; wy < H - 86; wy += 16) {
        for (let c = 0; c < cols; c++) {
          if (rand() < 0.50) continue;
          const wx = nx + padX + c * 13;
          gctx.fillStyle = (ni + c) % 4 === 0 ? "rgba(186, 222, 255, 0.80)" : "rgba(255, 224, 156, 0.88)";
          gctx.fillRect(wx * gsX, wy * gsY, Math.max(1.6, 5.8 * gsX), Math.max(1.5, 6.2 * gsY));
        }
      }
      nx += bw + 10 + Math.floor(rand() * 20);
      ni++;
    }

    // MID: Soft rolling park hill + cozy rounded storybook foreground treetops peeking above the sill!
    mctx.fillStyle = "#83a688";
    mctx.beginPath();
    mctx.moveTo(0, H + 4);
    for (let x = 0; x <= W; x += 24) {
      const t = x / W;
      const hy = H - 52 - Math.sin(t * Math.PI * 5.0 + 0.4) * 18 - Math.cos(t * Math.PI * 9.0) * 7;
      mctx.lineTo(x, hy);
    }
    mctx.lineTo(W, H + 4);
    mctx.closePath();
    mctx.fill();

    // Rounded layered park treetops (upper highlights brighter so shader cleanly shifts crowns for snow & sakura!)
    const treeCount = 24;
    for (let ti = 0; ti < treeCount; ti++) {
      const tx = ((ti + 0.35 + (rand() - 0.5) * 0.38) / treeCount) * W;
      const r = 24 + (ti % 3) * 10 + rand() * 8;
      const baseY = H - 24 - (ti % 2) * 14;
      // Subtle warm bark trunk
      mctx.fillStyle = "#6d5f52";
      mctx.fillRect(tx - 2.4, baseY - r * 0.9, 4.8, r * 1.1 + 30);
      // Shaded lower canopy puffs
      mctx.fillStyle = ti % 2 === 0 ? "#5f8a68" : "#6c9673";
      mctx.beginPath();
      mctx.arc(tx - r * 0.48, baseY - r * 0.78, r * 0.74, 0, Math.PI * 2);
      mctx.arc(tx + r * 0.50, baseY - r * 0.72, r * 0.68, 0, Math.PI * 2);
      mctx.fill();
      // Main crown puff
      mctx.fillStyle = ti % 2 === 0 ? "#77a37e" : "#82ad88";
      mctx.beginPath();
      mctx.arc(tx, baseY - r * 1.12, r * 0.86, 0, Math.PI * 2);
      mctx.fill();
      // Sunlit upper crown highlight crescent (smoothly picks up snow/sakura blush in GLSL!)
      mctx.fillStyle = "#a5c7a8";
      mctx.beginPath();
      mctx.arc(tx - r * 0.14, baseY - r * 1.38, r * 0.54, 0, Math.PI * 2);
      mctx.fill();
    }
  }

  const makeTex = (canvas, isLinear = false) => {
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = isLinear ? THREE.NoColorSpace : THREE.SRGBColorSpace;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.anisotropy = 4;
    return bag.tex(tex);
  };

  return {
    farTex: makeTex(farCanvas),
    midTex: makeTex(midCanvas),
    glowTex: makeTex(glowCanvas),
  };
}

/**
 * Single lightweight ShaderMaterial compositing the eye-level 2D panoramic vista clipped flush
 * inside the North & West glass curtain walls (1 draw call total, zero per-frame canvas uploads!).
 * Features subtle view-direction parallax, full 13-weather response, root-anchored bamboo sway,
 * animated coastal sea shimmer, snow/sakura foliage tinting, night glow lights & diagonal glass sheen.
 */
function makeWindowVistaMaterial(exteriorView, glassTintHex, farTex, midTex, glowTex, bag) {
  const viewMode =
    exteriorView === "bamboo" ? 1.0
    : exteriorView === "twilight_city" ? 2.0
    : exteriorView === "ocean" ? 3.0
    : 0.0;

  return bag.mat(new THREE.ShaderMaterial({
    side: THREE.FrontSide,
    depthWrite: true,
    toneMapped: false,
    uniforms: {
      uFarTex: { value: farTex },
      uMidTex: { value: midTex },
      uGlowTex: { value: glowTex },
      uViewMode: { value: viewMode },
      uTopColor: { value: new THREE.Color("#a2c6e2") },
      uMidColor: { value: new THREE.Color("#e2ecf4") },
      uGlowColor: { value: new THREE.Color("#fbf4e4") },
      uGlowStrength: { value: 0.24 },
      uNightMix: { value: 0.0 },
      uDuskMix: { value: 0.0 },
      uStarAlpha: { value: 0.0 },
      uAuroraAlpha: { value: 0.0 },
      uCloudCover: { value: 0.19 },
      uCloudDark: { value: 0.0 },
      uCloudPhase: { value: 0.0 },
      uCloudTint: { value: new THREE.Color("#fbfcfa") },
      uCloudShade: { value: new THREE.Color("#dae4ee") },
      uMistStrength: { value: 0.13 },
      uMistColor: { value: new THREE.Color("#e9f0f5") },
      uRainbowAlpha: { value: 0.0 },
      uCelestialVis: { value: 0.85 },
      uMoonMix: { value: 0.0 },
      uSparkleBoost: { value: 0.0 },
      uSnowMix: { value: 0.0 },
      uSakuraMix: { value: 0.0 },
      uRainMix: { value: 0.0 },
      uWindAmp: { value: 0.9 },
      uGlowLevel: { value: 0.0 },
      uLightning: { value: 0.0 },
      uTime: { value: 0.0 },
      uMotionScale: { value: 1.0 },
      uGlassTint: { value: new THREE.Color(glassTintHex || "#e2f1ff") },
    },
    vertexShader: `
      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying vec3 vWorldNormal;
      void main() {
        vUv = uv;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        vWorldNormal = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: `
      uniform sampler2D uFarTex;
      uniform sampler2D uMidTex;
      uniform sampler2D uGlowTex;
      uniform float uViewMode;
      uniform vec3 uTopColor;
      uniform vec3 uMidColor;
      uniform vec3 uGlowColor;
      uniform float uGlowStrength;
      uniform float uNightMix;
      uniform float uDuskMix;
      uniform float uStarAlpha;
      uniform float uAuroraAlpha;
      uniform float uCloudCover;
      uniform float uCloudDark;
      uniform float uCloudPhase;
      uniform vec3 uCloudTint;
      uniform vec3 uCloudShade;
      uniform float uMistStrength;
      uniform vec3 uMistColor;
      uniform float uRainbowAlpha;
      uniform float uCelestialVis;
      uniform float uMoonMix;
      uniform float uSparkleBoost;
      uniform float uSnowMix;
      uniform float uSakuraMix;
      uniform float uRainMix;
      uniform float uWindAmp;
      uniform float uGlowLevel;
      uniform float uLightning;
      uniform float uTime;
      uniform float uMotionScale;
      uniform vec3 uGlassTint;
      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying vec3 vWorldNormal;

      float wHash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
      }

      float wNoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(wHash(i), wHash(i + vec2(1.0, 0.0)), f.x),
          mix(wHash(i + vec2(0.0, 1.0)), wHash(i + vec2(1.0, 1.0)), f.x),
          f.y
        );
      }

      float wFbm(vec2 p) {
        float v = 0.58 * wNoise(p);
        p = p * 2.05 + vec2(11.3, 6.7);
        v += 0.28 * wNoise(p);
        p = p * 2.07 + vec2(4.9, 17.2);
        v += 0.14 * wNoise(p);
        return v;
      }

      // Procedural anti-aliased twin-sail minimalist sailboat w/ soft wave bob, reflection & cabin glint (0 canvas uploads!)
      vec3 compositeSailboat(vec3 baseCol, vec2 uv, float bu, float bv, float sc, float dir, float animT, float phase) {
        float du = uv.x - bu;
        if (du > 0.5) du -= 1.0;
        if (du < -0.5) du += 1.0;
        float bob = sin(animT * 1.85 + phase) * 0.0028 * (sc / 0.075);
        vec2 p = vec2(du * 4.0 * dir, uv.y - (bv + bob)) / sc;
        if (abs(p.x) > 0.72 || p.y < -0.78 || p.y > 1.15) return baseCol;

        vec3 col = baseCol;
        // Soft inverted shimmering sail reflection on the sea surface
        float refT = clamp((-p.y - 0.24) / 0.48, 0.0, 1.0);
        float refWob = sin(p.y * 28.0 - animT * 4.2 + phase) * 0.06 * refT;
        float refHalf = mix(0.38, 0.12, refT);
        float refM = (1.0 - smoothstep(refHalf - 0.06, refHalf + 0.06, abs(p.x + refWob)))
          * (1.0 - smoothstep(0.55, 1.0, refT))
          * smoothstep(-0.74, -0.58, p.y) * (1.0 - smoothstep(-0.26, -0.22, p.y));
        if (refM > 0.002) {
          vec3 refCol = mix(vec3(0.92, 0.96, 0.99), uGlowColor, uDuskMix * 0.55);
          refCol = mix(refCol, vec3(0.34, 0.46, 0.64), uNightMix * 0.80);
          col = mix(col, refCol, refM * mix(0.24, 0.12, uNightMix));
        }

        // Subtle waterline shadow beneath hull
        float wlM = (1.0 - smoothstep(0.36, 0.56, abs(p.x)))
          * smoothstep(-0.30, -0.24, p.y) * (1.0 - smoothstep(-0.22, -0.18, p.y));
        col = mix(col, vec3(0.07, 0.16, 0.25), wlM * 0.30);

        // Minimalist twin sails + mast + dark slate hull w/ coral accent stripe
        float mastM = (1.0 - smoothstep(0.018, 0.044, abs(p.x)))
          * smoothstep(-0.01, 0.02, p.y) * (1.0 - smoothstep(0.96, 1.02, p.y));
        float mt = clamp((p.y - 0.07) / 0.93, 0.0, 1.0);
        float mainEdge = mix(0.49, 0.03, mt) + sin(mt * 3.14159265) * 0.075;
        float mainM = smoothstep(0.01, 0.045, p.x) * (1.0 - smoothstep(mainEdge - 0.038, mainEdge + 0.038, p.x))
          * smoothstep(0.05, 0.09, p.y) * (1.0 - smoothstep(0.95, 1.01, p.y));
        float jt = clamp((p.y - 0.07) / 0.75, 0.0, 1.0);
        float jibEdge = mix(0.42, 0.04, jt) + sin(jt * 3.14159265) * 0.045;
        float jibM = smoothstep(0.02, 0.055, -p.x) * (1.0 - smoothstep(jibEdge - 0.038, jibEdge + 0.038, -p.x))
          * smoothstep(0.05, 0.09, p.y) * (1.0 - smoothstep(0.77, 0.83, p.y));
        float hullT = clamp((p.y + 0.22) / 0.22, 0.0, 1.0);
        float halfW = mix(0.36, 0.52, hullT);
        float hullM = (1.0 - smoothstep(halfW - 0.04, halfW + 0.04, abs(p.x - 0.01)))
          * smoothstep(-0.24, -0.20, p.y) * (1.0 - smoothstep(-0.01, 0.03, p.y));
        float stripeM = hullM * smoothstep(-0.12, -0.10, p.y) * (1.0 - smoothstep(-0.06, -0.04, p.y));

        vec3 bCol = vec3(0.0);
        float bAlpha = 0.0;
        if (mastM > 0.002) { bCol = vec3(0.28, 0.38, 0.47); bAlpha = mastM; }
        if (jibM > 0.002) { bCol = mix(bCol, vec3(0.88, 0.92, 0.95), jibM); bAlpha = max(bAlpha, jibM); }
        if (mainM > 0.002) { bCol = mix(bCol, vec3(0.98, 0.98, 0.96), mainM); bAlpha = max(bAlpha, mainM); }
        if (hullM > 0.002) {
          vec3 hCol = mix(vec3(0.18, 0.29, 0.40), vec3(0.85, 0.51, 0.42), stripeM);
          bCol = mix(bCol, hCol, hullM);
          bAlpha = max(bAlpha, hullM);
        }
        if (bAlpha > 0.002) {
          bCol = mix(bCol, bCol * vec3(0.94, 0.78, 0.72) + uGlowColor * 0.04, uDuskMix * 0.56);
          bCol = mix(bCol, bCol * vec3(0.34, 0.44, 0.60), uNightMix * 0.84);
          bCol = mix(bCol, uMidColor, mix(0.16, 0.08, uNightMix));
          col = mix(col, bCol, clamp(bAlpha, 0.0, 1.0));
        }

        // Tiny warm dusk/night cabin lantern glint moving with the hull
        if (uGlowLevel > 0.04) {
          float gDist = length(p - vec2(0.0, -0.08));
          float gOrb = (1.0 - smoothstep(0.02, 0.28, gDist)) * (0.82 + 0.18 * sin(animT * 2.1 + phase));
          col += vec3(1.0, 0.84, 0.52) * gOrb * uGlowLevel * 0.62;
        }
        return col;
      }

      // Delicate gliding distant V-wing bird silhouette w/ gentle wing-flap phase
      float wBirdMask(vec2 uv, float bu, float bv, float sc, float animT, float phase) {
        float du = uv.x - bu;
        if (du > 0.5) du -= 1.0;
        if (du < -0.5) du += 1.0;
        float glideY = sin(animT * 0.92 + phase) * 0.007;
        vec2 p = vec2(du * 4.0, uv.y - (bv + glideY)) / sc;
        if (abs(p.x) > 1.25 || abs(p.y) > 0.85) return 0.0;
        float ax = abs(p.x);
        float flap = sin(animT * 4.8 + phase);
        float wy = sin(clamp(ax, 0.0, 1.0) * 3.14159265) * (0.28 + flap * 0.16) - ax * ax * (0.24 - flap * 0.26);
        float stroke = 1.0 - smoothstep(0.055, 0.14, abs(p.y - wy));
        float span = 1.0 - smoothstep(0.86, 1.04, ax);
        return stroke * span;
      }

      void main() {
        float animT = uTime * uMotionScale;
        vec3 nrm = normalize(vWorldNormal);
        // Horizontal pane tangent aligned with +u: West nrm=(1,0,0)->(0,0,-1), North nrm=(0,0,1)->(1,0,0)
        vec3 tanU = normalize(vec3(nrm.z, 0.0, -nrm.x));
        vec3 toCam = normalize(cameraPosition - vWorldPos);
        vec3 refCam = normalize(vec3(0.60, 0.50, 0.63));
        float parX = clamp(dot(toCam - refCam, tanU), -0.85, 0.85);
        float parY = clamp(toCam.y - refCam.y, -0.45, 0.45);

        float skyU = vUv.x - parX * 0.015;
        float skyV = clamp(vUv.y - parY * 0.012, 0.0, 1.0);

        // 1) Crisp, airy eye-level panoramic sky gradient inside the glass
        float hBand = smoothstep(0.16, 0.96, skyV);
        vec3 col = mix(uMidColor, uTopColor, hBand);
        // Subtle horizon warmth ribbon around v = 0.42
        float hDist = (skyV - 0.42) * 3.6;
        float hRibbon = exp(-(hDist * hDist));
        col += uGlowColor * hRibbon * (0.055 + uGlowStrength * 0.12) * (1.0 - uCloudDark * 0.65);

        // 2) Twinkling fine night stars (clear night / ink-dark)
        if (uStarAlpha > 0.01 && skyV > 0.36) {
          float sVis = uStarAlpha * smoothstep(0.36, 0.62, skyV) * (1.0 - clamp(uCloudCover * 0.65, 0.0, 0.88));
          if (sVis > 0.005) {
            vec2 suv = vec2(skyU * 46.0, skyV * 11.5);
            vec2 sc = floor(suv);
            vec2 sf = fract(suv) - 0.5;
            float sr = wHash(sc);
            if (sr > 0.885) {
              vec2 sj = (vec2(wHash(sc + 13.7), wHash(sc + 39.2)) - 0.5) * 0.55;
              float sd = length(sf - sj);
              float tw = 0.56 + 0.44 * sin(animT * (2.2 + fract(sr * 17.0) * 1.8) + sr * 85.0);
              float core = 1.0 - smoothstep(0.015, 0.088, sd);
              float hue = fract(sr * 53.7);
              vec3 sCol = hue < 0.25 ? vec3(0.99, 0.93, 0.80) : hue < 0.55 ? vec3(0.82, 0.91, 1.0) : vec3(0.95, 0.97, 1.0);
              col += sCol * core * tw * sVis * 0.78;
            }
          }
        }

        // 3) Serene silk aurora veil on clear nights / ink-dark
        if (uAuroraAlpha > 0.004 && skyV > 0.44) {
          float aw1 = sin(skyU * 14.0 + animT * 0.34) * 0.058 + sin(skyU * 27.0 - animT * 0.22) * 0.022;
          float ad1 = (skyV - (0.72 + aw1)) * 6.8;
          float ab1 = exp(-(ad1 * ad1));
          float aw2 = cos(skyU * 11.0 - animT * 0.26 + 1.2) * 0.048;
          float ad2 = (skyV - (0.82 + aw2)) * 7.5;
          float ab2 = exp(-(ad2 * ad2));
          float arays = 0.68 + 0.32 * wNoise(vec2(skyU * 34.0 + animT * 0.42, skyV * 4.5));
          vec3 aCol = mix(vec3(0.18, 0.60, 0.50), vec3(0.34, 0.36, 0.74), clamp((skyV - 0.54) * 2.4, 0.0, 1.0));
          col += aCol * (ab1 * 0.70 + ab2 * 0.45) * arays * smoothstep(0.44, 0.64, skyV) * uAuroraAlpha * 1.15;
        }

        // 4) NW-framed celestial body (aspect-corrected circle around u=0.31, v=0.77)
        if (uCelestialVis > 0.01) {
          vec2 cOff = vec2((skyU - 0.31) * 4.6, skyV - 0.77);
          float cDist = length(cOff);
          if (cDist < 0.58) {
            if (uMoonMix < 0.98) {
              float sunW = (1.0 - uMoonMix) * uCelestialVis * (1.0 - uCloudDark * 0.55);
              float sDisc = (1.0 - smoothstep(0.032, 0.068, cDist)) * 0.48;
              float sHalo = (1.0 - smoothstep(0.035, 0.32, cDist)) * (0.20 + uSparkleBoost * 0.12);
              float sRays = (uSparkleBoost > 0.02 && cDist > 0.0001)
                ? pow(max(0.0, cos(atan(cOff.y, cOff.x) * 6.0 + animT * 0.22)), 6.0) * (1.0 - smoothstep(0.04, 0.28, cDist)) * uSparkleBoost * 0.09
                : 0.0;
              col += mix(uGlowColor, vec3(1.0, 0.98, 0.92), 0.55) * (sDisc + sHalo + sRays) * sunW;
            }
            if (uMoonMix > 0.02) {
              float moonW = uMoonMix * clamp(uCelestialVis, 0.0, 1.0);
              float outerD = 1.0 - smoothstep(0.046, 0.056, cDist);
              float cutD = 1.0 - smoothstep(0.040, 0.050, length(cOff - vec2(0.022, 0.012)));
              float cresc = clamp(outerD - cutD * 0.98, 0.0, 1.0);
              float mHalo = (1.0 - smoothstep(0.045, 0.28, cDist)) * 0.15;
              col += vec3(0.56, 0.70, 0.94) * mHalo * moonW;
              col = mix(col, vec3(0.94, 0.96, 1.0), clamp(cresc * moonW * 0.84, 0.0, 1.0));
              col += vec3(0.36, 0.48, 0.74) * outerD * 0.05 * moonW;
            }
          }
        }

        // 5) Delicate translucent pastel rainbow arc over the North glass span (rainbow_clear)
        if (uRainbowAlpha > 0.004 && skyV > 0.34) {
          vec2 ro = vec2((skyU - 0.56) * 2.55, skyV - 0.36);
          float rr = length(ro);
          float bt = (rr - 0.30) / 0.14;
          if (bt > 0.0 && bt < 1.0 && ro.y > 0.0) {
            vec3 rb = bt < 0.2
              ? mix(vec3(0.64, 0.58, 0.92), vec3(0.48, 0.72, 0.96), bt / 0.2)
              : bt < 0.4
                ? mix(vec3(0.48, 0.72, 0.96), vec3(0.50, 0.84, 0.74), (bt - 0.2) / 0.2)
                : bt < 0.6
                  ? mix(vec3(0.50, 0.84, 0.74), vec3(0.96, 0.90, 0.56), (bt - 0.4) / 0.2)
                  : bt < 0.8
                    ? mix(vec3(0.96, 0.90, 0.56), vec3(0.97, 0.72, 0.52), (bt - 0.6) / 0.2)
                    : mix(vec3(0.97, 0.72, 0.52), vec3(0.95, 0.58, 0.66), (bt - 0.8) / 0.2);
            float env = sin(bt * 3.14159265);
            env *= env;
            float legF = smoothstep(0.0, 0.16, ro.y);
            col = mix(col, mix(col, rb, 0.62) + rb * 0.08, env * legF * uRainbowAlpha * 0.54);
          }
        }

        // 6) Soft drifting 2D-style wispy watercolor clouds inside the window sky (clearly readable gentle drift!)
        if (uCloudCover > 0.002 && skyV > 0.40) {
          float cBand = smoothstep(0.40, 0.55, skyV) * (1.0 - smoothstep(0.93, 1.04, skyV));
          vec2 cUvFar = vec2(skyU * 10.5 - uCloudPhase * 7.5, skyV * 4.2 + 1.3);
          float nf = wFbm(cUvFar);
          float tf = mix(0.60, 0.36, uCloudCover);
          float df = smoothstep(tf, tf + 0.24, nf) * cBand;
          if (df > 0.002) {
            col = mix(col, mix(uCloudTint, uMidColor, 0.28), df * mix(0.28, 0.44, uCloudCover));
          }

          vec2 cUvNear = vec2(skyU * 15.0 - uCloudPhase * 18.5, skyV * 5.6 + 4.8);
          float nn = wFbm(cUvNear);
          float tn = mix(0.62, 0.34, uCloudCover);
          float dn = smoothstep(tn, tn + 0.22, nn) * cBand;
          if (dn > 0.002) {
            float nt = wFbm(cUvNear + vec2(0.0, 0.24));
            float litTop = clamp(0.60 + (nn - nt) * 1.55, 0.0, 1.0);
            vec3 cCol = mix(uCloudShade, uCloudTint, litTop);
            cCol += vec3(0.76, 0.86, 0.98) * uLightning * 0.38;
            float nOp = mix(0.38, 0.64, uCloudCover) * (1.0 - uMoonMix * 0.28 * (1.0 - uCloudDark));
            col = mix(col, cCol, dn * nOp);
          }
        }

        // 6b) Gentle gliding distant seabirds / city swifts across clear & dusk upper skies
        if ((uViewMode > 2.5 || uViewMode < 0.5 || uViewMode > 1.5) && skyV > 0.52 && skyV < 0.90 && uNightMix < 0.68 && uRainMix < 0.32) {
          float bAlpha = 0.0;
          bAlpha = max(bAlpha, wBirdMask(vec2(skyU, skyV), fract(0.16 + animT * 0.018), 0.72, 0.020, animT, 0.4));
          bAlpha = max(bAlpha, wBirdMask(vec2(skyU, skyV), fract(0.20 + animT * 0.016), 0.76, 0.014, animT, 2.3));
          bAlpha = max(bAlpha, wBirdMask(vec2(skyU, skyV), fract(0.54 + animT * 0.021), 0.68, 0.017, animT, 4.1));
          if (uViewMode > 2.5) {
            bAlpha = max(bAlpha, wBirdMask(vec2(skyU, skyV), fract(0.76 - animT * 0.014), 0.74, 0.015, animT, 5.4));
          }
          if (bAlpha > 0.002) {
            vec3 birdCol = mix(vec3(0.26, 0.36, 0.46), vec3(0.22, 0.20, 0.28), uDuskMix * 0.72);
            float birdVis = (1.0 - smoothstep(0.35, 0.68, uNightMix)) * (1.0 - uRainMix * 2.5);
            col = mix(col, birdCol, bAlpha * clamp(birdVis, 0.0, 1.0) * 0.48);
          }
        }

        // 7) Subtle view-direction parallax UV coordinates (clamped safely within padded [0..1] canvas!)
        vec2 uvFar = vec2(clamp(vUv.x - parX * 0.028, 0.004, 0.996), clamp(vUv.y - parY * 0.014, 0.003, 0.997));
        vec2 uvMid = vec2(clamp(vUv.x - parX * 0.056, 0.004, 0.996), clamp(vUv.y - parY * 0.020, 0.003, 0.997));

        // 8) Ocean animated 2-tone coastal sea band + silky wave shimmer dashes (uViewMode == 3.0)
        if (uViewMode > 2.5) {
          float hy = 0.42;
          if (uvFar.y < hy + 0.015) {
            float seaT = clamp(uvFar.y / hy, 0.0, 1.0);
            vec3 seaNearDay = mix(vec3(0.16, 0.42, 0.60), vec3(0.24, 0.40, 0.52), uCloudDark * 0.65);
            vec3 seaFarDay = mix(vec3(0.42, 0.68, 0.80), vec3(0.48, 0.60, 0.68), uCloudDark * 0.65);
            vec3 seaNearDusk = vec3(0.16, 0.20, 0.34);
            vec3 seaFarDusk = vec3(0.48, 0.38, 0.42);
            vec3 seaNearNight = vec3(0.022, 0.052, 0.115);
            vec3 seaFarNight = vec3(0.048, 0.095, 0.185);
            vec3 sNear = mix(mix(seaNearDay, seaNearDusk, uDuskMix * 0.72), seaNearNight, uNightMix);
            vec3 sFar = mix(mix(seaFarDay, seaFarDusk, uDuskMix * 0.72), seaFarNight, uNightMix);
            vec3 seaCol = mix(sNear, sFar, pow(seaT, 0.72));

            // Crisp soft horizon rim sheen
            float hRim = 1.0 - smoothstep(0.0, 0.025, abs(uvFar.y - hy));
            seaCol = mix(seaCol, mix(uMidColor, uGlowColor, 0.32), hRim * 0.34);

            // Clearly gliding silky horizontal wave shimmer bars (2.5D storybook kinship!)
            float wPersp = mix(1.0, 2.3, seaT);
            float drift = animT * (0.95 + uWindAmp * 0.48);
            float rowCoord = uvMid.y * 26.0 * mix(0.85, 1.45, seaT);
            float rowId = floor(rowCoord);
            float rowF = abs(fract(rowCoord) - 0.5);
            float rowThin = 1.0 - smoothstep(0.025, 0.145, rowF);
            float dashU = uvMid.x * 24.0 * wPersp - drift * (1.0 + fract(rowId * 0.37) * 0.65) + rowId * 2.13;
            float shimmerWave = 0.68 + 0.32 * sin(animT * 2.1 + rowId * 1.9 + uvMid.x * 16.0);
            float dash = smoothstep(0.60, 0.88, sin(dashU) * 0.5 + 0.5) * smoothstep(0.45, 0.82, wNoise(vec2(dashU * 0.30, rowId * 1.7))) * shimmerWave;
            vec3 shimCol = mix(vec3(0.92, 0.97, 1.0), vec3(0.98, 0.82, 0.66), uDuskMix * 0.68);
            shimCol = mix(shimCol, vec3(0.64, 0.78, 0.98), uNightMix * 0.78);
            float shimStr = mix(0.38, 0.22, uCloudDark) * (0.72 + uSparkleBoost * 0.52) * (1.0 - seaT * 0.32);
            seaCol += shimCol * rowThin * dash * shimStr;

            // Quiet vertical sun/moon sparkle lane under NW celestial u=0.31
            float laneDx = (uvMid.x - 0.31) * mix(4.2, 7.5, seaT);
            float lane = exp(-(laneDx * laneDx)) * smoothstep(0.05, 0.95, seaT);
            float laneSpark = 0.52 + 0.48 * sin(uvMid.y * 85.0 - animT * 3.4 + uvMid.x * 40.0);
            seaCol += mix(uGlowColor, vec3(0.82, 0.90, 1.0), uMoonMix) * lane * laneSpark * (0.11 + uSparkleBoost * 0.09) * (1.0 - uCloudDark * 0.68);

            float seaMask = 1.0 - smoothstep(hy - 0.004, hy + 0.004, uvFar.y);
            col = mix(col, seaCol, seaMask);
          }
        }

        // 9) Composite FAR illustrated layer with time-of-day atmospheric grading
        vec4 farS = texture2D(uFarTex, uvFar);
        if (farS.a > 0.004) {
          vec3 fCol = farS.rgb;
          fCol = mix(fCol, fCol * vec3(0.90, 0.72, 0.74) + uGlowColor * 0.06, uDuskMix * 0.62);
          fCol = mix(fCol, fCol * vec3(0.14, 0.20, 0.34), uNightMix * 0.88);
          if (uSnowMix > 0.01) {
            fCol = mix(fCol, mix(vec3(0.76, 0.84, 0.92), vec3(0.22, 0.30, 0.44), uNightMix), uSnowMix * 0.36);
          }
          // Gentle aerial-perspective haze toward window horizon color
          float haze = uViewMode > 2.5 ? 0.34 : (uViewMode > 1.5 ? 0.38 : 0.30);
          fCol = mix(fCol, uMidColor, mix(haze, haze * 0.55, uNightMix));
          col = mix(col, fCol, farS.a);
        }

        // For Nordic city, glowTex window lights belong to farTex towers (w/ subtle twinkle); for bamboo, stone lantern candle softly flickers!
        if (uViewMode < 1.5 && uGlowLevel > 0.01) {
          vec4 gFar = texture2D(uGlowTex, uvFar);
          float pulse = uViewMode > 0.5
            ? (0.72 + 0.28 * sin(animT * 2.4 + sin(animT * 1.1)))
            : (0.72 + 0.28 * sin(animT * (0.85 + wHash(floor(uvFar * vec2(118.0, 24.0))) * 1.35) + wHash(floor(uvFar * vec2(118.0, 24.0)) + 7.1) * 42.0));
          col += gFar.rgb * gFar.a * uGlowLevel * pulse * (uViewMode > 0.5 ? 0.92 : 0.78);
        }

        // 10) Composite MID illustrated layer (with root-anchored sway for bamboo & gentle breeze rustle for park crowns!)
        vec2 uvMidSample = uvMid;
        if (uViewMode > 0.5 && uViewMode < 1.5) {
          // Root-anchored bamboo sway: pinned strictly at sill (v = 0), graceful visible breeze drift at upper fronds (v = 1)
          // Max shift = 0.0476 (parallax) + (0.0085 + 0.0024) * 1.85 = 0.0678 < 0.075 (PAD_U)
          float swayW = smoothstep(0.05, 0.95, uvMid.y) * uvMid.y;
          float wave = sin(animT * (1.35 + uWindAmp * 0.42) + uvMid.x * 22.0) * 0.0085
                     + sin(animT * 2.25 - uvMid.x * 39.0) * 0.0024;
          uvMidSample.x = clamp(uvMid.x - wave * uWindAmp * swayW, 0.004, 0.996);
        } else if (uViewMode < 0.5) {
          // Soft organic breeze rustle on Nordic park treetop crowns (pinned at hill base)
          float crownSway = smoothstep(0.08, 0.42, uvMid.y);
          float cWave = sin(animT * (1.15 + uWindAmp * 0.35) + uvMid.x * 26.0) * 0.0028;
          uvMidSample.x = clamp(uvMid.x - cWave * uWindAmp * crownSway, 0.004, 0.996);
        }
        vec4 midS = texture2D(uMidTex, uvMidSample);
        if (midS.a > 0.004) {
          vec3 mCol = midS.rgb;
          if (uViewMode < 0.5) {
            // Nordic park foliage auto-shifts upper bright crowns for snow and sakura_wind!
            float crownMask = smoothstep(0.28, 0.62, max(mCol.g, mCol.r)) * smoothstep(0.08, 0.36, uvMid.y);
            if (uSnowMix > 0.01) {
              mCol = mix(mCol, vec3(0.84, 0.90, 0.96), crownMask * uSnowMix * 0.72);
            }
            if (uSakuraMix > 0.01) {
              mCol = mix(mCol, vec3(0.92, 0.68, 0.77), crownMask * uSakuraMix * 0.82);
            }
          } else if (uViewMode > 0.5 && uViewMode < 1.5 && uSnowMix > 0.01) {
            mCol = mix(mCol, vec3(0.74, 0.84, 0.90), uSnowMix * 0.28 * smoothstep(0.18, 0.75, uvMid.y));
          }
          // Time-of-day shading on mid layer
          mCol = mix(mCol, mCol * vec3(0.94, 0.78, 0.72) + uGlowColor * 0.04, uDuskMix * 0.56);
          vec3 nightTint = uViewMode > 2.5 ? vec3(0.32, 0.42, 0.58) : vec3(0.16, 0.23, 0.36);
          mCol = mix(mCol, mCol * nightTint, uNightMix * 0.85);
          // Light calm veil keeping foreground 3D office stronger than window silhouette
          mCol = mix(mCol, uMidColor, mix(0.14, 0.08, uNightMix));
          col = mix(col, mCol, midS.a);
        }

        // 10b) Smoothly gliding procedural coastal sailboats at 2 depths (far & mid tiers, seamless 0..1 wrap!)
        if (uViewMode > 2.5 && uvMid.y > 0.08 && uvMid.y < 0.49) {
          float bSpd = 0.85 + uWindAmp * 0.22;
          // Far distant tier
          col = compositeSailboat(col, uvMid, fract(0.20 - animT * 0.0048 * bSpd), 0.365, 0.052, -1.0, animT, 0.7);
          col = compositeSailboat(col, uvMid, fract(0.49 - animT * 0.0054 * bSpd), 0.352, 0.058, -1.0, animT, 2.4);
          col = compositeSailboat(col, uvMid, fract(0.74 + animT * 0.0058 * bSpd), 0.338, 0.062, 1.0, animT, 4.2);
          // Closer hero mid tier
          col = compositeSailboat(col, uvMid, fract(0.14 + animT * 0.0086 * bSpd), 0.292, 0.078, 1.0, animT, 1.3);
          col = compositeSailboat(col, uvMid, fract(0.41 + animT * 0.0098 * bSpd), 0.258, 0.090, 1.0, animT, 3.5);
          col = compositeSailboat(col, uvMid, fract(0.80 - animT * 0.0080 * bSpd), 0.278, 0.082, -1.0, animT, 5.1);
        }

        // For twilight_city & ocean, glowTex lights lock 1:1 to midTex (uvMid)!
        if (uViewMode > 1.5 && uGlowLevel > 0.01) {
          vec4 gMid = texture2D(uGlowTex, uvMid);
          if (uViewMode > 2.5) {
            // Smooth rotating / breathing lighthouse beacon pulse locked to painted lighthouse lantern (u=0.2624, v=0.5697)
            float lhPulse = 0.28 + 0.72 * pow(max(0.0, 0.5 + 0.5 * sin(animT * 1.85)), 2.0);
            col += gMid.rgb * gMid.a * uGlowLevel * (0.95 * lhPulse);
            // Soft sweeping twin translucent beam cone from the NW lighthouse lantern at dusk & night
            if (uGlowLevel > 0.12 && uvMid.y > 0.44 && uvMid.y < 0.72) {
              vec2 lo = vec2((uvMid.x - 0.2624) * 4.0, uvMid.y - 0.5697);
              float ld = length(lo);
              if (ld > 0.008 && ld < 0.34) {
                float sweepAng = sin(animT * 0.92) * 0.34;
                vec2 sDir = vec2(cos(sweepAng), sin(sweepAng));
                float align = abs(dot(lo / ld, sDir));
                float cone = smoothstep(0.92, 0.996, align) * (1.0 - smoothstep(0.02, 0.34, ld));
                float sweepVis = 0.35 + 0.65 * abs(cos(animT * 0.92));
                col += vec3(1.0, 0.91, 0.66) * cone * sweepVis * uGlowLevel * 0.28;
              }
            }
          } else {
            // twilight_city: crisp blinking red rooftop aviation beacons + subtle twinkling evening windows!
            float isRedBeacon = step(0.36, gMid.r - gMid.g);
            float bCell = floor(uvMid.x * 36.0);
            float redBlink = 0.16 + 1.08 * smoothstep(0.32, 0.92, 0.5 + 0.5 * sin(animT * 2.6 + bCell * 2.7));
            float wSeed = wHash(floor(uvMid * vec2(150.0, 32.0)));
            float winTwinkle = 0.70 + 0.30 * sin(animT * (0.95 + wSeed * 1.4) + wSeed * 51.0);
            col += gMid.rgb * gMid.a * uGlowLevel * 0.92 * mix(winTwinkle, redBlink, isRedBeacon);
            // Subtle slowly drifting evening bokeh shimmer along low skyline horizon
            if (uvMid.y < 0.32) {
              vec2 buv = vec2(uvMid.x * 16.0 - animT * 0.09, uvMid.y * 5.0);
              vec2 bc = floor(buv);
              vec2 bf = fract(buv) - 0.5;
              float br = wHash(bc + 31.7);
              if (br > 0.76) {
                float bd = length(bf - (vec2(wHash(bc + 3.1), wHash(bc + 14.9)) - 0.5) * 0.45);
                float bp = 0.55 + 0.45 * sin(animT * 1.4 + br * 38.0);
                vec3 bTint = br > 0.88 ? vec3(0.64, 0.82, 1.0) : vec3(1.0, 0.82, 0.54);
                col += bTint * (1.0 - smoothstep(0.05, 0.26, bd)) * bp * (1.0 - smoothstep(0.14, 0.32, uvMid.y)) * uGlowLevel * 0.16;
              }
            }
          }
        }

        // Calm warm golden dusk & night fireflies drifting softly through bamboo vista
        float ffVis = max(uNightMix, uDuskMix * 0.65);
        if (uViewMode > 0.5 && uViewMode < 1.5 && ffVis > 0.14 && uRainMix < 0.10) {
          vec2 fuv = vec2(vUv.x * 20.0 + sin(animT * 0.42) * 0.55, vUv.y * 5.0);
          vec2 fc = floor(fuv);
          vec2 ff = fract(fuv) - 0.5;
          float fr = wHash(fc + 71.3);
          if (fr > 0.78 && vUv.y < 0.72) {
            vec2 drift = vec2(sin(animT * (0.95 + fract(fr * 9.0) * 0.5) + fr * 40.0), cos(animT * 1.15 + fr * 27.0)) * 0.32;
            float fd = length(ff - drift);
            float pulse = 0.28 + 0.72 * (0.5 + 0.5 * sin(animT * 2.8 + fr * 63.0));
            col += vec3(0.96, 0.90, 0.48) * (1.0 - smoothstep(0.02, 0.15, fd)) * pulse * ffVis * 0.62;
          }
        }

        // 11) Calm atmospheric horizon mist veil
        if (uMistStrength > 0.002) {
          float mDist = (vUv.y - 0.38) * 3.0;
          float mBand = exp(-(mDist * mDist));
          col = mix(col, uMistColor, clamp(mBand * uMistStrength * 0.82, 0.0, 0.58));
        }

        // 12) Restrained in-window 2D weather micro-motion (clipped cleanly inside the glass!)
        if (uRainMix > 0.02) {
          vec2 rUv = vec2(vUv.x * 78.0 + vUv.y * 9.5, vUv.y * 6.5 + animT * 5.2);
          vec2 rc = floor(rUv);
          vec2 rf = fract(rUv);
          float rr = wHash(rc);
          if (rr > 0.70) {
            float xLine = 1.0 - smoothstep(0.02, 0.11, abs(rf.x - 0.5));
            float ySeg = smoothstep(0.08, 0.32, rf.y) * (1.0 - smoothstep(0.68, 0.94, rf.y));
            vec3 rCol = mix(vec3(0.84, 0.91, 0.98), vec3(0.55, 0.68, 0.86), uNightMix);
            col = mix(col, rCol, xLine * ySeg * uRainMix * 0.26);
          }
        }
        if (uSnowMix > 0.02) {
          vec2 snUv = vec2(vUv.x * 36.0 + sin(animT * 0.65 + vUv.y * 6.0) * 0.42, vUv.y * 8.5 + animT * 0.88);
          vec2 snc = floor(snUv);
          vec2 snf = fract(snUv) - 0.5;
          float snr = wHash(snc + 19.4);
          if (snr > 0.72) {
            vec2 sj = (vec2(wHash(snc + 5.1), wHash(snc + 23.8)) - 0.5) * 0.52;
            float flk = 1.0 - smoothstep(0.03, 0.13, length(snf - sj));
            vec3 snCol = mix(vec3(0.96, 0.98, 1.0), vec3(0.68, 0.79, 0.93), uNightMix);
            col = mix(col, snCol, flk * uSnowMix * 0.48);
          }
          // Soft snow-frosted bottom sill drift tucked directly inside the pane bottom edge!
          float driftH = 0.034 + 0.016 * wNoise(vec2(vUv.x * 26.0, 2.5));
          float sillFrost = 1.0 - smoothstep(driftH - 0.014, driftH + 0.008, vUv.y);
          vec3 frostCol = mix(vec3(0.92, 0.96, 1.0), vec3(0.46, 0.58, 0.76), uNightMix);
          col = mix(col, frostCol, sillFrost * uSnowMix * 0.88);
        }
        if (uSakuraMix > 0.02) {
          vec2 pkUv = vec2(vUv.x * 28.0 - animT * 1.05, vUv.y * 7.2 + animT * 0.68 + sin(vUv.x * 22.0 + animT * 1.4) * 0.14);
          vec2 pkc = floor(pkUv);
          vec2 pkf = fract(pkUv) - 0.5;
          float pkr = wHash(pkc + 41.9);
          if (pkr > 0.80) {
            vec2 pj = (vec2(wHash(pkc + 7.7), wHash(pkc + 29.1)) - 0.5) * 0.52;
            vec2 pd = (pkf - pj) * vec2(1.0, 1.7);
            float pet = 1.0 - smoothstep(0.03, 0.12, length(pd));
            vec3 pkCol = mix(vec3(0.98, 0.78, 0.85), vec3(0.58, 0.44, 0.56), uNightMix);
            col = mix(col, pkCol, pet * uSakuraMix * 0.54);
          }
        }

        // 13) Built-in delicate diagonal glass specular sheen + airy architectural glaze + subtle frame recess AO
        float diag = fract(vUv.x * 5.2 - vUv.y * 0.34);
        float sh1 = smoothstep(0.10, 0.13, diag) * (1.0 - smoothstep(0.19, 0.22, diag));
        float sh2 = smoothstep(0.24, 0.255, diag) * (1.0 - smoothstep(0.275, 0.29, diag));
        float shMask = (sh1 * 0.085 + sh2 * 0.055) * mix(1.0, 0.36, uNightMix);
        col = mix(col, uGlassTint, mix(0.11, 0.04, uNightMix));
        col += vec3(0.94, 0.98, 1.0) * shMask;
        // Soft sill & header recess shading so the illustrated vista sits deeply behind the 3D window frame
        float edgeAo = (1.0 - smoothstep(0.0, 0.055, vUv.y)) * 0.14 + smoothstep(0.94, 1.0, vUv.y) * 0.12;
        col *= (1.0 - edgeAo);

        // Restrained thunder lightning glint inside the glass
        if (uLightning > 0.002) {
          col += vec3(0.72, 0.84, 1.0) * uLightning * 0.32;
        }

        col = max(col, vec3(0.0));
        col = col / (1.0 + max(vec3(0.0), col - 0.95) * 0.32);
        gl_FragColor = vec4(col, 1.0);
        #include <colorspace_fragment>
      }
    `,
  }));
}

function makeStudioSignTexture(groupCode = "") {
  const c = document.createElement("canvas");
  c.width = 512;
  c.height = 84;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#242a34";
  ctx.fillRect(0, 0, 512, 84);
  ctx.fillStyle = "#efd295";
  ctx.font = "700 30px -apple-system, BlinkMacSystemFont, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(groupCode ? `✦  VEGA STUDIO · ${groupCode}` : "✦  VEGA  STUDIO", 256, 44);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function makeFramedArtTexture(variant, themeColors) {
  const W = 256;
  const H = 320;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const ctx = c.getContext("2d");
  // Gallery cream mat board + crisp recessed bevel line
  ctx.fillStyle = "#f4efe6";
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = "rgba(80, 70, 58, 0.18)";
  ctx.lineWidth = 2;
  ctx.strokeRect(22, 24, W - 44, H - 48);
  ctx.save();
  ctx.beginPath();
  ctx.rect(24, 26, W - 48, H - 52);
  ctx.clip();

  if (variant === "bauhaus") {
    ctx.fillStyle = "#ebe3d5";
    ctx.fillRect(24, 26, W - 48, H - 52);
    ctx.fillStyle = themeColors.accent || "#2860e1";
    ctx.beginPath(); ctx.arc(106, 134, 62, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = themeColors.pillowA || "#d46c52";
    ctx.beginPath(); ctx.arc(166, 232, 54, Math.PI, 0); ctx.lineTo(220, 294); ctx.lineTo(112, 294); ctx.closePath(); ctx.fill();
    ctx.fillStyle = "#d9ae5e";
    ctx.fillRect(46, 210, 62, 62);
    ctx.fillStyle = themeColors.ink || "#252b34";
    ctx.beginPath(); ctx.arc(170, 92, 22, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = themeColors.ink || "#252b34";
    ctx.lineWidth = 4;
    ctx.beginPath(); ctx.moveTo(46, 186); ctx.lineTo(208, 186); ctx.stroke();
  } else if (variant === "botanical") {
    ctx.fillStyle = "#edeae0";
    ctx.fillRect(24, 26, W - 48, H - 52);
    ctx.fillStyle = "rgba(212, 165, 116, 0.28)";
    ctx.beginPath(); ctx.arc(132, 146, 68, 0, Math.PI * 2); ctx.fill();
    // Terracotta ceramic vase silhouette
    ctx.fillStyle = "#c47152";
    ctx.beginPath(); ctx.ellipse(128, 256, 30, 34, 0, 0, Math.PI * 2); ctx.fill();
    ctx.fillRect(114, 216, 28, 16);
    ctx.strokeStyle = "#3a6343";
    ctx.lineWidth = 4.5;
    ctx.beginPath(); ctx.moveTo(128, 224); ctx.quadraticCurveTo(114, 152, 138, 60); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(126, 200); ctx.quadraticCurveTo(156, 156, 174, 98); ctx.stroke();
    for (let i = 0; i < 6; i++) {
      const y = 78 + i * 24;
      const side = i % 2 === 0 ? -1 : 1;
      ctx.fillStyle = i % 2 === 0 ? "#4d7d57" : "#64926a";
      ctx.beginPath(); ctx.ellipse(126 + side * 30, y, 26, 11, side * 0.45, 0, Math.PI * 2); ctx.fill();
    }
    for (let i = 0; i < 3; i++) {
      ctx.fillStyle = "#5c8c64";
      ctx.beginPath(); ctx.ellipse(164 + (i % 2 ? 12 : -10), 116 + i * 24, 18, 8, -0.4, 0, Math.PI * 2); ctx.fill();
    }
  } else if (variant === "calligraphy") {
    ctx.fillStyle = "#eee7d8";
    ctx.fillRect(24, 26, W - 48, H - 52);
    // Warm brushed ensō circle + vermilion hanko seal
    ctx.strokeStyle = "#2b2c2a";
    ctx.lineWidth = 17;
    ctx.lineCap = "round";
    ctx.beginPath(); ctx.arc(128, 148, 62, 0.38, Math.PI * 2.02); ctx.stroke();
    ctx.strokeStyle = "rgba(43, 44, 42, 0.35)";
    ctx.lineWidth = 6;
    ctx.beginPath(); ctx.arc(128, 148, 70, 0.55, Math.PI * 1.42); ctx.stroke();
    ctx.fillStyle = "#c24432";
    ctx.fillRect(172, 226, 26, 26);
    ctx.strokeStyle = "#eee7d8";
    ctx.lineWidth = 2;
    ctx.strokeRect(176, 230, 18, 18);
  } else if (variant === "coffee") {
    // Cozy minimalist specialty coffee studio poster for the espresso bar wall
    ctx.fillStyle = "#2b3038";
    ctx.fillRect(24, 26, W - 48, H - 52);
    ctx.fillStyle = "#d99d62";
    ctx.beginPath(); ctx.arc(128, 128, 52, 0, Math.PI * 2); ctx.fill();
    // Stylized cream latte cup + rising steam arcs
    ctx.fillStyle = "#f4ede2";
    ctx.beginPath();
    ctx.moveTo(92, 134);
    ctx.lineTo(164, 134);
    ctx.quadraticCurveTo(168, 134, 168, 138);
    ctx.lineTo(168, 164);
    ctx.quadraticCurveTo(168, 190, 140, 190);
    ctx.lineTo(116, 190);
    ctx.quadraticCurveTo(88, 190, 88, 164);
    ctx.lineTo(88, 138);
    ctx.quadraticCurveTo(88, 134, 92, 134);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = "#f4ede2";
    ctx.lineWidth = 8;
    ctx.beginPath(); ctx.arc(170, 158, 16, -Math.PI * 0.45, Math.PI * 0.45); ctx.stroke();
    ctx.fillStyle = "#e2d5c1";
    ctx.fillRect(74, 194, 108, 9);
    ctx.strokeStyle = "#f7e3c6";
    ctx.lineWidth = 4;
    ctx.lineCap = "round";
    [-18, 0, 18].forEach((dx) => {
      ctx.beginPath();
      ctx.moveTo(128 + dx, 122);
      ctx.quadraticCurveTo(122 + dx, 106, 132 + dx, 90);
      ctx.stroke();
    });
    ctx.fillStyle = "#f4ede2";
    ctx.font = "700 16px -apple-system, BlinkMacSystemFont, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("CAFE · ROAST", 128, 240);
    ctx.fillStyle = "#d9ae62";
    ctx.font = "500 10px ui-monospace, monospace";
    ctx.fillText("SINGLE ORIGIN · 08:00", 128, 258);
    ctx.textAlign = "left";
  } else {
    // Minimalist coastal/mountain horizon print with layered waves & warm sun
    const g = ctx.createLinearGradient(0, 26, 0, 192);
    g.addColorStop(0, "#7eaec9");
    g.addColorStop(0.62, "#d8e9f2");
    g.addColorStop(1, "#f2dec4");
    ctx.fillStyle = g;
    ctx.fillRect(24, 26, W - 48, 166);
    ctx.fillStyle = themeColors.pillowA || "#d9765c";
    ctx.beginPath(); ctx.arc(156, 132, 28, 0, Math.PI * 2); ctx.fill();
    // Distant headland curve
    ctx.fillStyle = "#5c849e";
    ctx.beginPath();
    ctx.moveTo(24, 190);
    ctx.quadraticCurveTo(82, 152, 142, 178);
    ctx.quadraticCurveTo(192, 162, 232, 186);
    ctx.lineTo(232, 196);
    ctx.lineTo(24, 196);
    ctx.closePath();
    ctx.fill();
    // Layered calm sea bands
    ctx.fillStyle = "#3c6c8a";
    ctx.fillRect(24, 192, W - 48, 102);
    ctx.fillStyle = "#5688a6";
    ctx.fillRect(24, 212, W - 48, 26);
    ctx.fillStyle = "#d9c2a3";
    ctx.beginPath();
    ctx.moveTo(24, 254);
    ctx.quadraticCurveTo(128, 236, 232, 262);
    ctx.lineTo(232, 294);
    ctx.lineTo(24, 294);
    ctx.closePath();
    ctx.fill();
    // Tiny cream sun reflection bars on sea
    ctx.fillStyle = "rgba(250, 238, 216, 0.72)";
    [198, 208, 220, 232].forEach((wy, i) => {
      const rw = 38 - i * 8;
      ctx.fillRect(156 - rw * 0.5, wy, rw, 3.5);
    });
  }
  ctx.restore();
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function makeCafeMenuTexture(accentHex = "#d9ae62") {
  const W = 256;
  const H = 320;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const ctx = c.getContext("2d");
  // Matte charcoal slate chalkboard
  ctx.fillStyle = "#22272e";
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = "rgba(244, 236, 222, 0.32)";
  ctx.lineWidth = 3;
  ctx.strokeRect(12, 12, W - 24, H - 24);
  ctx.fillStyle = accentHex;
  ctx.font = "700 22px -apple-system, BlinkMacSystemFont, sans-serif";
  ctx.textAlign = "center";
  ctx.fillText("✦ MENU ✦", W / 2, 48);
  ctx.strokeStyle = accentHex;
  ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(42, 60); ctx.lineTo(W - 42, 60); ctx.stroke();

  const items = [
    ["OAT LATTE", "¥28"],
    ["POUR OVER", "¥32"],
    ["AMERICANO", "¥22"],
    ["MATCHA", "¥30"],
    ["CROISSANT", "¥18"],
    ["CANELÉ", "¥16"],
  ];
  ctx.font = "600 15px ui-monospace, monospace";
  items.forEach(([name, price], i) => {
    const y = 96 + i * 33;
    ctx.fillStyle = "#f2ece1";
    ctx.textAlign = "left";
    ctx.fillText(name, 26, y);
    ctx.fillStyle = "#e8c488";
    ctx.textAlign = "right";
    ctx.fillText(price, W - 26, y);
    ctx.fillStyle = "rgba(242, 236, 225, 0.16)";
    ctx.fillRect(26, y + 8, W - 52, 1.5);
  });
  ctx.fillStyle = "#a3c4a8";
  ctx.font = "600 12px -apple-system, BlinkMacSystemFont, sans-serif";
  ctx.textAlign = "center";
  ctx.fillText("FRESH ROAST DAILY", W / 2, H - 24);
  ctx.textAlign = "left";
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function createWallClockCanvas() {
  const S = 256;
  const c = document.createElement("canvas");
  c.width = S;
  c.height = S;
  const ctx = c.getContext("2d");
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  let lastKey = "";
  const clockApi = {
    tex,
    update(townHour = 10.5) {
      const hNorm = ((Number(townHour) || 10.5) % 24 + 24) % 24;
      const minsTotal = Math.floor(hNorm * 60);
      const key = String(minsTotal);
      if (key === lastKey) return;
      lastKey = key;
      ctx.clearRect(0, 0, S, S);
      ctx.fillStyle = "#faf6ef";
      ctx.beginPath(); ctx.arc(S / 2, S / 2, 122, 0, Math.PI * 2); ctx.fill();
      for (let i = 0; i < 12; i++) {
        const ang = (i / 12) * Math.PI * 2;
        const r1 = i % 3 === 0 ? 94 : 102;
        ctx.strokeStyle = i % 3 === 0 ? "#2c333d" : "#9aa2af";
        ctx.lineWidth = i % 3 === 0 ? 5 : 2.5;
        ctx.beginPath();
        ctx.moveTo(S / 2 + Math.cos(ang) * r1, S / 2 + Math.sin(ang) * r1);
        ctx.lineTo(S / 2 + Math.cos(ang) * 112, S / 2 + Math.sin(ang) * 112);
        ctx.stroke();
      }
      const m = minsTotal % 60;
      const h = hNorm % 12;
      const drawHand = (ang, len, w, col) => {
        ctx.strokeStyle = col;
        ctx.lineWidth = w;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(S / 2, S / 2);
        ctx.lineTo(S / 2 + Math.cos(ang - Math.PI / 2) * len, S / 2 + Math.sin(ang - Math.PI / 2) * len);
        ctx.stroke();
      };
      drawHand((h / 12) * Math.PI * 2, 56, 7, "#242a34");
      drawHand((m / 60) * Math.PI * 2, 86, 5, "#3b4352");
      ctx.fillStyle = "#d98a36";
      ctx.beginPath(); ctx.arc(S / 2, S / 2, 7, 0, Math.PI * 2); ctx.fill();
      tex.needsUpdate = true;
    },
  };
  clockApi.update(10.5);
  return clockApi;
}

function createStarWhiteboardCanvas(accentHex = "#2860e1") {
  const W = 512;
  const H = 360;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const ctx = c.getContext("2d");
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;

  function redraw(stars = [], groupLabel = "群星图") {
    const bg = ctx.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, "#f5f8fc");
    bg.addColorStop(1, "#e8eff7");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    ctx.fillStyle = "rgba(100, 120, 155, 0.14)";
    for (let x = 24; x < W - 20; x += 24) {
      for (let y = 24; y < H - 20; y += 24) {
        ctx.beginPath(); ctx.arc(x, y, 1.3, 0, Math.PI * 2); ctx.fill();
      }
    }

    ctx.fillStyle = "#263248";
    ctx.font = "700 18px -apple-system, BlinkMacSystemFont, sans-serif";
    ctx.fillText(`✦ ${groupLabel}`, 24, 38);
    ctx.fillStyle = "#7b8aa5";
    ctx.font = "500 11.5px -apple-system, BlinkMacSystemFont, sans-serif";
    ctx.fillText("LIVE CONSTELLATION MAP · CLICK TO INSPECT", 24, 56);

    const pts = stars.length > 0
      ? stars.slice(0, 8).map((s, idx) => {
          const ang = (idx / Math.max(1, Math.min(8, stars.length))) * Math.PI * 2 - Math.PI * 0.4;
          const rx = idx % 2 === 0 ? 148 : 96;
          const ry = idx % 2 === 0 ? 92 : 66;
          return {
            x: 248 + Math.cos(ang) * rx,
            y: 192 + Math.sin(ang) * ry,
            col: s.hex || accentHex,
            label: String(s.name || "同事").slice(0, 6),
          };
        })
      : [
          { x: 118, y: 155, col: "#2c62e8", label: "架构主星" },
          { x: 252, y: 118, col: "#7c3aed", label: "美学主星" },
          { x: 386, y: 146, col: "#475569", label: "审计主星" },
          { x: 185, y: 266, col: "#c97a3a", label: "咖啡主星" },
          { x: 338, y: 262, col: "#15803d", label: "节奏主星" },
        ];

    ctx.strokeStyle = "rgba(79, 114, 218, 0.36)";
    ctx.lineWidth = 2.1;
    ctx.setLineDash([6, 4]);
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      if (pts.length >= 4 && i + 2 < pts.length) {
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(pts[i + 2].x, pts[i + 2].y); ctx.stroke();
      }
    }
    ctx.setLineDash([]);

    for (const p of pts) {
      const rg = ctx.createRadialGradient(p.x, p.y, 2, p.x, p.y, 26);
      rg.addColorStop(0, `${p.col}55`);
      rg.addColorStop(1, `${p.col}00`);
      ctx.fillStyle = rg;
      ctx.beginPath(); ctx.arc(p.x, p.y, 26, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = p.col;
      ctx.beginPath(); ctx.arc(p.x, p.y, 8, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2.4;
      ctx.stroke();
      ctx.fillStyle = "#1e293b";
      ctx.font = "600 12.5px -apple-system, BlinkMacSystemFont, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(p.label, p.x, p.y + 24);
    }
    ctx.textAlign = "left";
    [{ x: 422, y: 252, c: "#fef08a" }, { x: 454, y: 282, c: "#fed7aa" }].forEach((n) => {
      ctx.fillStyle = n.c;
      ctx.fillRect(n.x, n.y, 40, 38);
      ctx.fillStyle = "rgba(0,0,0,0.12)";
      ctx.fillRect(n.x + 6, n.y + 11, 24, 3);
      ctx.fillRect(n.x + 6, n.y + 19, 18, 3);
    });
    tex.needsUpdate = true;
  }

  redraw();
  return { tex, redraw };
}

function makeSprintBoardTexture(accentHex = "#2860e1") {
  const W = 384;
  const H = 264;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#f4f1ea";
  ctx.fillRect(0, 0, W, H);
  // Subtle dot-grid whiteboard texture
  ctx.fillStyle = "rgba(100, 116, 139, 0.14)";
  for (let gx = 16; gx < W - 12; gx += 18) {
    for (let gy = 44; gy < H - 12; gy += 18) {
      ctx.fillRect(gx, gy, 1.5, 1.5);
    }
  }
  ctx.fillStyle = accentHex;
  ctx.fillRect(0, 0, W, 38);
  ctx.fillStyle = "#ffffff";
  ctx.font = "700 15px -apple-system, BlinkMacSystemFont, sans-serif";
  ctx.fillText("✦ 任务看板 · SPRINT BOARD", 14, 24);
  // Mini sprint progress bar in header
  ctx.fillStyle = "rgba(255,255,255,0.28)";
  ctx.fillRect(W - 92, 15, 76, 9);
  ctx.fillStyle = "#fde68a";
  ctx.fillRect(W - 92, 15, 52, 9);

  const cols = ["#fef3c7", "#dbeafe", "#dcfce7"];
  const colBorders = ["#f59e0b", "#3b82f6", "#16a34a"];
  const headers = ["待认领 · 3", "进行中 · 3", "已完成 · 3"];
  const stickies = ["#fde68a", "#fecaca", "#bfdbfe", "#bbf7d0", "#fed7aa", "#ddd6fe"];
  for (let i = 0; i < 3; i++) {
    const x = 12 + i * 122;
    ctx.fillStyle = cols[i];
    ctx.fillRect(x, 48, 114, 168);
    ctx.fillStyle = colBorders[i];
    ctx.fillRect(x, 48, 114, 4);
    ctx.fillStyle = "#1e293b";
    ctx.font = "700 11.5px sans-serif";
    ctx.fillText(headers[i], x + 8, 67);
    for (let card = 0; card < 3; card++) {
      const cy = 76 + card * 44;
      ctx.fillStyle = "rgba(15, 23, 42, 0.08)";
      ctx.fillRect(x + 9, cy + 2, 96, 36);
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(x + 7, cy, 96, 36);
      ctx.fillStyle = colBorders[i];
      ctx.fillRect(x + 12, cy + 7, 34 + (card % 2) * 14, 4.5);
      ctx.fillStyle = "#94a3b8";
      ctx.fillRect(x + 12, cy + 17, 68 - card * 8, 3.5);
      ctx.fillStyle = "#cbd5e1";
      ctx.fillRect(x + 12, cy + 24, 48 + card * 6, 3);
      // Tiny assignee avatar dot
      ctx.fillStyle = stickies[(i * 2 + card) % stickies.length];
      ctx.beginPath(); ctx.arc(x + 92, cy + 22, 6, 0, Math.PI * 2); ctx.fill();
    }
  }
  // Bottom flowchart strip + tilted colorful sticky notes!
  ctx.strokeStyle = "#64748b";
  ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(22, 238); ctx.lineTo(194, 238); ctx.stroke();
  [26, 82, 138, 194].forEach((nx, i) => {
    ctx.fillStyle = i < 3 ? colBorders[i] : "#8b5cf6";
    ctx.beginPath(); ctx.arc(nx, 238, 6.5, 0, Math.PI * 2); ctx.fill();
  });
  [
    { x: 238, y: 222, c: "#fde047", r: -0.06 },
    { x: 280, y: 223, c: "#fda4af", r: 0.05 },
    { x: 322, y: 221, c: "#86efac", r: -0.04 },
  ].forEach((st) => {
    ctx.save();
    ctx.translate(st.x + 16, st.y + 16);
    ctx.rotate(st.r);
    ctx.fillStyle = st.c;
    ctx.fillRect(-16, -15, 32, 30);
    ctx.fillStyle = "rgba(0,0,0,0.18)";
    ctx.fillRect(-11, -6, 22, 2.5);
    ctx.fillRect(-11, 1, 16, 2.5);
    ctx.restore();
  });

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function createMonitorAtlas(slotCount = 12) {
  const COLS = 4;
  const ROWS = 3;
  const TILE_W = 256;
  const TILE_H = 170;
  const W = COLS * TILE_W; // 1024
  const H = ROWS * TILE_H; // 512
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#141c2f";
  ctx.fillRect(0, 0, W, H);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;

  const standbyKeys = new Array(Math.max(12, slotCount)).fill("");
  let dirty = false;

  function drawSlot(slotIdx, theme, time, isActive, townHour = 10.5) {
    const idx = slotIdx % (COLS * ROWS);
    if (!isActive) {
      const key = formatTownHour(townHour);
      if (standbyKeys[idx] === key) return false;
      standbyKeys[idx] = key;
    } else {
      standbyKeys[idx] = "";
    }

    const col = idx % COLS;
    const row = Math.floor(idx / COLS);
    const ox = col * TILE_W;
    const oy = row * TILE_H;

    ctx.save();
    ctx.beginPath();
    ctx.rect(ox, oy, TILE_W, TILE_H);
    ctx.clip();
    ctx.translate(ox, oy);

    if (!isActive) {
      const key = formatTownHour(townHour);
      const g = ctx.createLinearGradient(0, 0, TILE_W, TILE_H);
      g.addColorStop(0, "#141c2f");
      g.addColorStop(1, "#1e2a45");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, TILE_W, TILE_H);
      ctx.fillStyle = "rgba(226, 236, 255, 0.80)";
      ctx.font = "600 34px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.fillText(key, TILE_W / 2, TILE_H / 2 + 8);
      ctx.font = "500 10px sans-serif";
      ctx.fillStyle = "rgba(155, 178, 222, 0.58)";
      ctx.fillText("VEGA STUDIO · STANDBY", TILE_W / 2, TILE_H / 2 + 30);
      ctx.textAlign = "left";
    } else if (theme === "code") {
      ctx.fillStyle = "#0f1626";
      ctx.fillRect(0, 0, TILE_W, TILE_H);
      ctx.fillStyle = "#172036";
      ctx.fillRect(0, 0, 38, TILE_H);
      ctx.fillRect(0, 0, TILE_W, 15);
      ["#f87171", "#fbbf24", "#4ade80"].forEach((colHex, i) => {
        ctx.fillStyle = colHex;
        ctx.beginPath(); ctx.arc(9 + i * 8, 7.5, 2.4, 0, Math.PI * 2); ctx.fill();
      });
      const scroll = (time * 14) % 18;
      const palette = ["#60a5fa", "#c084fc", "#34d399", "#fbbf24", "#e2e8f0", "#fb7185"];
      for (let rIdx = 0; rIdx < 12; rIdx++) {
        const y = 23 + rIdx * 11 - scroll * 0.5;
        if (y < 17 || y > TILE_H - 22) continue;
        let x = 46 + ((rIdx * 7) % 3) * 10;
        const segs = 2 + (rIdx % 3);
        for (let s = 0; s < segs; s++) {
          const segW = 14 + ((rIdx * 17 + s * 31) % 38);
          ctx.fillStyle = palette[(rIdx + s * 2) % palette.length];
          ctx.fillRect(x, y, segW, 4.8);
          x += segW + 5;
        }
      }
      ctx.fillStyle = "#132a24";
      ctx.fillRect(38, TILE_H - 20, TILE_W - 38, 20);
      ctx.fillStyle = "#34d399";
      ctx.font = "600 9px ui-monospace, monospace";
      ctx.fillText("✓ specs passing · active", 44, TILE_H - 7);
    } else if (theme === "design") {
      ctx.fillStyle = "#f8f6fc";
      ctx.fillRect(0, 0, TILE_W, TILE_H);
      ctx.fillStyle = "#ebe6f7";
      ctx.fillRect(0, 0, 40, TILE_H);
      ctx.fillRect(0, 0, TILE_W, 16);
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(58, 28, 138, 118);
      ctx.strokeStyle = "#7c3aed";
      ctx.lineWidth = 1.6;
      ctx.strokeRect(58, 28, 138, 118);
      const g = ctx.createLinearGradient(66, 36, 188, 86);
      g.addColorStop(0, "#8b5cf6");
      g.addColorStop(1, "#38bdf8");
      ctx.fillStyle = g;
      ctx.fillRect(66, 36, 122, 46);
      const pulse = Math.sin(time * 2.4) * 2;
      ctx.fillStyle = "#f1eefb";
      ctx.fillRect(66, 90, 58, 44);
      ctx.fillRect(130, 90, 58, 44);
      ["#7c3aed", "#2c62e8", "#f59e0b", "#10b981", "#ec4899"].forEach((colHex, i) => {
        ctx.fillStyle = colHex;
        ctx.beginPath(); ctx.arc(226, 38 + i * 22 + pulse * 0.3, 6.2, 0, Math.PI * 2); ctx.fill();
      });
    } else if (theme === "logs") {
      ctx.fillStyle = "#111827";
      ctx.fillRect(0, 0, TILE_W, TILE_H);
      ctx.fillStyle = "#1f2937";
      ctx.fillRect(0, 0, TILE_W, 19);
      ctx.fillStyle = "#f59e0b";
      ctx.font = "700 9px ui-monospace, monospace";
      ctx.fillText("TRACE INSPECTOR · LIVE", 10, 13);
      ctx.strokeStyle = "#38bdf8";
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let i = 0; i < 20; i++) {
        const px = 12 + i * 11.5;
        const py = 70 + Math.sin(i * 0.55 + time * 2.2) * 18 + Math.cos(i * 1.1) * 7;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
      [
        { x: 14, w: 76, c: "#38bdf8" },
        { x: 44, w: 96, c: "#fbbf24" },
        { x: 92, w: 74, c: "#34d399" },
        { x: 138, w: 86, c: "#f87171" },
      ].forEach((sp, i) => {
        ctx.fillStyle = sp.c;
        ctx.fillRect(sp.x + Math.sin(time * 1.4 + i) * 6, 108 + i * 13, sp.w, 7.5);
      });
    } else {
      ctx.fillStyle = "#f6f8f6";
      ctx.fillRect(0, 0, TILE_W, TILE_H);
      ctx.fillStyle = "#15803d";
      ctx.fillRect(0, 0, TILE_W, 19);
      ctx.fillStyle = "#ffffff";
      ctx.font = "600 9px sans-serif";
      ctx.fillText("STUDIO METRICS · PULSE", 10, 13);
      const cols = ["#e6f4ea", "#eef2ff", "#fef3c7"];
      for (let cIdx = 0; cIdx < 3; cIdx++) {
        const x = 10 + cIdx * 81;
        ctx.fillStyle = cols[cIdx];
        ctx.fillRect(x, 28, 74, 132);
        for (let card = 0; card < 3; card++) {
          const cy = 36 + card * 36 + (cIdx === 1 && card === 1 ? Math.sin(time * 2) * 1.5 : 0);
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(x + 5, cy, 64, 28);
          ctx.fillStyle = cIdx === 0 ? "#16a34a" : cIdx === 1 ? "#2c62e8" : "#d97706";
          ctx.fillRect(x + 9, cy + 6, 28, 4.5);
          ctx.fillStyle = "#cbd5e1";
          ctx.fillRect(x + 9, cy + 15, 44, 3.5);
        }
      }
    }
    ctx.restore();
    dirty = true;
    return true;
  }

  function commit() {
    if (dirty) {
      tex.needsUpdate = true;
      dirty = false;
    }
  }

  function getSlotUV(slotIdx) {
    const idx = slotIdx % (COLS * ROWS);
    const col = idx % COLS;
    const row = Math.floor(idx / COLS);
    const padU = 1.5 / W;
    const padV = 1.5 / H;
    return {
      u0: (col * TILE_W) / W + padU,
      u1: ((col + 1) * TILE_W) / W - padU,
      v0: 1 - ((row + 1) * TILE_H) / H + padV,
      v1: 1 - (row * TILE_H) / H - padV,
    };
  }

  return { tex, drawSlot, commit, getSlotUV };
}

// ============================================================================
// 6. Continuous 5-Phase Real-World Lighting Table (Warm Inviting Night/Evening)
// ============================================================================

const LIGHTING_KEYFRAMES = [
  {
    h: 0.0,
    skyTop: "#141e36", skyMid: "#223354", skyBot: "#121a2e", skyGlow: "#5b7cb8", glowStr: 0.18, starAlpha: 0.76,
    sunPos: [-12, 14, -10], sunColor: "#8caef0", sunInt: 0.56,
    hemiSky: "#4c6296", hemiGround: "#523c2a", hemiInt: 0.54,
    fillColor: "#ffd4a3", fillInt: 0.28,
    envInt: 0.29, exposure: 1.12, beamColor: "#8db2f8", beamOp: 0.09,
    skylineColor: "#212e4b", skylineOp: 0.86, skylineWinEmissive: 1.18,
    pendantInt: 6.2, pendantGlow: 2.95, pendantHalo: 0.66,
    deskLampActive: 4.5, deskLampIdle: 1.18, deskConeOp: 0.32, deskPoolOp: 0.50,
    confInt: 3.5, floorLampInt: 4.8, floorHalo: 0.60, signEmissive: 1.68, wbEmissive: 0.46,
  },
  {
    h: 4.5,
    skyTop: "#19243e", skyMid: "#2c3c5e", skyBot: "#161f34", skyGlow: "#6c82b8", glowStr: 0.20, starAlpha: 0.62,
    sunPos: [-13, 12, -8], sunColor: "#93aee8", sunInt: 0.62,
    hemiSky: "#52669a", hemiGround: "#56402e", hemiInt: 0.56,
    fillColor: "#ffd6ab", fillInt: 0.28,
    envInt: 0.30, exposure: 1.12, beamColor: "#a2bcff", beamOp: 0.11,
    skylineColor: "#273554", skylineOp: 0.84, skylineWinEmissive: 1.02,
    pendantInt: 5.5, pendantGlow: 2.65, pendantHalo: 0.58,
    deskLampActive: 4.1, deskLampIdle: 1.08, deskConeOp: 0.28, deskPoolOp: 0.44,
    confInt: 3.1, floorLampInt: 4.3, floorHalo: 0.52, signEmissive: 1.48, wbEmissive: 0.42,
  },
  {
    h: 6.5,
    skyTop: "#a9bed8", skyMid: "#f0ddd0", skyBot: "#e8dfd7", skyGlow: "#f9dec8", glowStr: 0.30, starAlpha: 0.08,
    sunPos: [-16, 10.5, -5.5], sunColor: "#ffd1a8", sunInt: 2.02,
    hemiSky: "#f4dce0", hemiGround: "#c49d80", hemiInt: 0.61,
    fillColor: "#e6d8f5", fillInt: 0.25,
    envInt: 0.34, exposure: 1.00, beamColor: "#ffe0be", beamOp: 0.30,
    skylineColor: "#bdb8c4", skylineOp: 0.72, skylineWinEmissive: 0.22,
    pendantInt: 1.25, pendantGlow: 0.84, pendantHalo: 0.16,
    deskLampActive: 1.15, deskLampIdle: 0.22, deskConeOp: 0.08, deskPoolOp: 0.14,
    confInt: 0.90, floorLampInt: 1.05, floorHalo: 0.16, signEmissive: 0.56, wbEmissive: 0.18,
  },
  {
    h: 9.5,
    skyTop: "#a2c6e2", skyMid: "#e2ecf4", skyBot: "#eaece8", skyGlow: "#fbf4e4", glowStr: 0.24, starAlpha: 0.0,
    sunPos: [-14, 16, -6], sunColor: "#fff4e2", sunInt: 2.38,
    hemiSky: "#dceaff", hemiGround: "#d4ba98", hemiInt: 0.66,
    fillColor: "#d9e6ff", fillInt: 0.27,
    envInt: 0.36, exposure: 0.98, beamColor: "#fff5dc", beamOp: 0.30,
    skylineColor: "#bac7d6", skylineOp: 0.74, skylineWinEmissive: 0.0,
    pendantInt: 0.08, pendantGlow: 0.16, pendantHalo: 0.0,
    deskLampActive: 0.12, deskLampIdle: 0.0, deskConeOp: 0.0, deskPoolOp: 0.0,
    confInt: 0.10, floorLampInt: 0.08, floorHalo: 0.0, signEmissive: 0.20, wbEmissive: 0.08,
  },
  {
    h: 15.0,
    skyTop: "#b1cae0", skyMid: "#f1e5d3", skyBot: "#eae2d6", skyGlow: "#fae2bf", glowStr: 0.28, starAlpha: 0.0,
    sunPos: [-17, 11.2, 1.5], sunColor: "#ffdda6", sunInt: 2.48,
    hemiSky: "#ffebd0", hemiGround: "#c8a37a", hemiInt: 0.63,
    fillColor: "#ffe7cc", fillInt: 0.24,
    envInt: 0.34, exposure: 0.98, beamColor: "#ffe0a8", beamOp: 0.38,
    skylineColor: "#c0c2cc", skylineOp: 0.74, skylineWinEmissive: 0.08,
    pendantInt: 0.45, pendantGlow: 0.44, pendantHalo: 0.08,
    deskLampActive: 0.50, deskLampIdle: 0.06, deskConeOp: 0.04, deskPoolOp: 0.08,
    confInt: 0.30, floorLampInt: 0.38, floorHalo: 0.08, signEmissive: 0.36, wbEmissive: 0.10,
  },
  {
    h: 18.0,
    skyTop: "#605882", skyMid: "#d8a48f", skyBot: "#51465c", skyGlow: "#edb494", glowStr: 0.34, starAlpha: 0.24,
    sunPos: [-18, 6.2, 5.5], sunColor: "#ffa26a", sunInt: 1.32,
    hemiSky: "#826ea6", hemiGround: "#543b2f", hemiInt: 0.58,
    fillColor: "#ffc89c", fillInt: 0.26,
    envInt: 0.32, exposure: 1.07, beamColor: "#ffae78", beamOp: 0.22,
    skylineColor: "#5d5575", skylineOp: 0.82, skylineWinEmissive: 0.72,
    pendantInt: 2.55, pendantGlow: 1.55, pendantHalo: 0.28,
    deskLampActive: 2.35, deskLampIdle: 0.48, deskConeOp: 0.14, deskPoolOp: 0.24,
    confInt: 2.05, floorLampInt: 2.35, floorHalo: 0.28, signEmissive: 1.04, wbEmissive: 0.28,
  },
  {
    h: 20.3,
    skyTop: "#263458", skyMid: "#544f78", skyBot: "#242942", skyGlow: "#8673a8", glowStr: 0.24, starAlpha: 0.58,
    sunPos: [-14, 11, -5], sunColor: "#9ea6e0", sunInt: 0.72,
    hemiSky: "#5a669e", hemiGround: "#57402e", hemiInt: 0.58,
    fillColor: "#ffd09e", fillInt: 0.30,
    envInt: 0.32, exposure: 1.11, beamColor: "#9eb6f4", beamOp: 0.12,
    skylineColor: "#2d3858", skylineOp: 0.84, skylineWinEmissive: 1.06,
    pendantInt: 5.40, pendantGlow: 2.65, pendantHalo: 0.58,
    deskLampActive: 4.10, deskLampIdle: 1.02, deskConeOp: 0.28, deskPoolOp: 0.45,
    confInt: 3.20, floorLampInt: 4.30, floorHalo: 0.54, signEmissive: 1.52, wbEmissive: 0.42,
  },
  {
    h: 22.3,
    skyTop: "#141e36", skyMid: "#223354", skyBot: "#121a2e", skyGlow: "#5b7cb8", glowStr: 0.18, starAlpha: 0.76,
    sunPos: [-12, 14, -10], sunColor: "#8caef0", sunInt: 0.56,
    hemiSky: "#4c6296", hemiGround: "#523c2a", hemiInt: 0.54,
    fillColor: "#ffd4a3", fillInt: 0.28,
    envInt: 0.29, exposure: 1.12, beamColor: "#8db2f8", beamOp: 0.09,
    skylineColor: "#212e4b", skylineOp: 0.86, skylineWinEmissive: 1.18,
    pendantInt: 6.2, pendantGlow: 2.95, pendantHalo: 0.66,
    deskLampActive: 4.5, deskLampIdle: 1.18, deskConeOp: 0.32, deskPoolOp: 0.50,
    confInt: 3.5, floorLampInt: 4.8, floorHalo: 0.60, signEmissive: 1.68, wbEmissive: 0.46,
  },
  {
    h: 24.0,
    skyTop: "#141e36", skyMid: "#223354", skyBot: "#121a2e", skyGlow: "#5b7cb8", glowStr: 0.18, starAlpha: 0.76,
    sunPos: [-12, 14, -10], sunColor: "#8caef0", sunInt: 0.56,
    hemiSky: "#4c6296", hemiGround: "#523c2a", hemiInt: 0.54,
    fillColor: "#ffd4a3", fillInt: 0.28,
    envInt: 0.29, exposure: 1.12, beamColor: "#8db2f8", beamOp: 0.09,
    skylineColor: "#212e4b", skylineOp: 0.86, skylineWinEmissive: 1.18,
    pendantInt: 6.2, pendantGlow: 2.95, pendantHalo: 0.66,
    deskLampActive: 4.5, deskLampIdle: 1.18, deskConeOp: 0.32, deskPoolOp: 0.50,
    confInt: 3.5, floorLampInt: 4.8, floorHalo: 0.60, signEmissive: 1.68, wbEmissive: 0.46,
  },
];

const _cA = new THREE.Color();
const _cB = new THREE.Color();
const _cTheme = new THREE.Color();
const _vA = new THREE.Vector3();
const _vB = new THREE.Vector3();

function smoothstep01(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

function normalizeTownHour(townHour, fallback = 10.5) {
  if (townHour === null || townHour === undefined || townHour === "") return fallback;
  const raw = Number(townHour);
  return Number.isFinite(raw) ? ((raw % 24) + 24) % 24 : fallback;
}

/** Smooth pre-weather night factor derived solely from hour-of-day (zero alloc; immune to weather-zeroed starAlpha). */
function computeHourNightFactor(hr) {
  if (hr < 4.5 || hr >= 20.8) return 1.0;
  if (hr < 6.8) return 1.0 - smoothstep01(4.5, 6.8, hr);
  if (hr >= 17.2) return smoothstep01(17.2, 20.8, hr);
  return 0.0;
}

function sampleLightingTarget(townHour, weather, themeColors, out, darkUi = false) {
  const hr = normalizeTownHour(townHour, 10.5);
  let a = LIGHTING_KEYFRAMES[0];
  let b = LIGHTING_KEYFRAMES[LIGHTING_KEYFRAMES.length - 1];
  for (let i = 0; i < LIGHTING_KEYFRAMES.length - 1; i++) {
    if (hr >= LIGHTING_KEYFRAMES[i].h && hr <= LIGHTING_KEYFRAMES[i + 1].h) {
      a = LIGHTING_KEYFRAMES[i];
      b = LIGHTING_KEYFRAMES[i + 1];
      break;
    }
  }
  const span = Math.max(0.001, b.h - a.h);
  const t = clamp((hr - a.h) / span, 0, 1);
  const s = t * t * (3 - 2 * t);

  out.skyTop.copy(_cA.set(a.skyTop)).lerp(_cB.set(b.skyTop), s);
  out.skyMid.copy(_cA.set(a.skyMid)).lerp(_cB.set(b.skyMid), s);
  out.skyBot.copy(_cA.set(a.skyBot)).lerp(_cB.set(b.skyBot), s);
  out.skyGlow.copy(_cA.set(a.skyGlow)).lerp(_cB.set(b.skyGlow), s);
  out.sunColor.copy(_cA.set(a.sunColor)).lerp(_cB.set(b.sunColor), s);
  out.hemiSky.copy(_cA.set(a.hemiSky)).lerp(_cB.set(b.hemiSky), s);
  out.hemiGround.copy(_cA.set(a.hemiGround)).lerp(_cB.set(b.hemiGround), s);
  out.fillColor.copy(_cA.set(a.fillColor)).lerp(_cB.set(b.fillColor), s);
  out.beamColor.copy(_cA.set(a.beamColor)).lerp(_cB.set(b.beamColor), s);
  out.skylineColor.copy(_cA.set(a.skylineColor)).lerp(_cB.set(b.skylineColor), s);

  _vA.set(a.sunPos[0], a.sunPos[1], a.sunPos[2]);
  _vB.set(b.sunPos[0], b.sunPos[1], b.sunPos[2]);
  out.sunPos.copy(_vA).lerp(_vB, s);

  out.glowStr = lerp(a.glowStr, b.glowStr, s);
  out.starAlpha = lerp(a.starAlpha, b.starAlpha, s);
  out.sunInt = lerp(a.sunInt, b.sunInt, s);
  out.hemiInt = lerp(a.hemiInt, b.hemiInt, s);
  out.fillInt = lerp(a.fillInt, b.fillInt, s);
  out.envInt = lerp(a.envInt, b.envInt, s);
  out.exposure = lerp(a.exposure, b.exposure, s);
  out.beamOp = lerp(a.beamOp, b.beamOp, s);
  out.skylineOp = lerp(a.skylineOp, b.skylineOp, s);
  out.skylineWinEmissive = lerp(a.skylineWinEmissive, b.skylineWinEmissive, s);
  out.pendantInt = lerp(a.pendantInt, b.pendantInt, s);
  out.pendantGlow = lerp(a.pendantGlow, b.pendantGlow, s);
  out.pendantHalo = lerp(a.pendantHalo, b.pendantHalo, s);
  out.deskLampActive = lerp(a.deskLampActive, b.deskLampActive, s);
  out.deskLampIdle = lerp(a.deskLampIdle, b.deskLampIdle, s);
  out.deskConeOp = lerp(a.deskConeOp, b.deskConeOp, s);
  out.deskPoolOp = lerp(a.deskPoolOp, b.deskPoolOp, s);
  out.confInt = lerp(a.confInt, b.confInt, s);
  out.floorLampInt = lerp(a.floorLampInt, b.floorLampInt, s);
  out.floorHalo = lerp(a.floorHalo, b.floorHalo, s);
  out.signEmissive = lerp(a.signEmissive, b.signEmissive, s);
  out.wbEmissive = lerp(a.wbEmissive, b.wbEmissive, s);

  if (themeColors) {
    const isNight = hr < 5.5 || hr >= 21.5;
    const isDusk = hr >= 17.0 && hr < 21.5;
    const themeSkyHex = isNight
      ? themeColors.backdropNight
      : isDusk
        ? themeColors.backdropDusk
        : themeColors.backdropDay;
    if (themeSkyHex) {
      _cTheme.set(themeSkyHex);
      out.skyMid.lerp(_cTheme, isNight ? 0.14 : isDusk ? 0.10 : 0.14);
      out.skyBot.lerp(_cTheme, isDusk ? 0.30 : 0.24);
    }
  }

  // Keep dark skies atmospheric at night using pre-weather hour factor (decoupled from starAlpha brightness!)
  const dayFactor = 1 - computeHourNightFactor(hr) * 0.85;

  switch (weather) {
    case "sparkle_sun":
      out.sunInt *= 1.12;
      out.beamColor.lerp(_cTheme.set("#fff8dc"), 0.25 * dayFactor);
      out.beamOp = Math.min(0.48, out.beamOp * 1.32);
      out.glowStr = Math.min(0.65, out.glowStr * 1.16);
      break;
    case "sun":
      out.sunInt *= 1.03;
      out.beamOp = Math.min(0.38, out.beamOp * 1.06);
      break;
    case "partly_cloudy":
      out.skyTop.lerp(_cTheme.set("#b6cbe2"), 0.16 * dayFactor);
      out.skyMid.lerp(_cTheme.set("#e2e8f0"), 0.14 * dayFactor);
      out.sunInt *= 0.90;
      out.beamOp *= 0.72;
      out.starAlpha *= 0.70;
      break;
    case "breeze":
      out.skyTop.lerp(_cTheme.set("#a2cff2"), 0.18 * dayFactor);
      out.sunInt *= 1.02;
      break;
    case "cloudy":
      out.skyTop.lerp(_cTheme.set("#869bb4"), 0.38 * dayFactor);
      out.skyMid.lerp(_cTheme.set("#b1c0d1"), 0.34 * dayFactor);
      out.skyBot.lerp(_cTheme.set("#9fb0c4"), 0.24 * dayFactor);
      out.sunInt *= lerp(0.84, 0.68, dayFactor);
      out.beamOp *= 0.18;
      out.starAlpha *= 0.24;
      out.pendantInt = Math.max(out.pendantInt, out.pendantInt + 0.48 * dayFactor);
      out.deskLampActive = Math.max(out.deskLampActive, out.deskLampActive + 0.42 * dayFactor);
      out.deskPoolOp = Math.min(0.44, out.deskPoolOp + 0.04 * dayFactor);
      break;
    case "overcast_mist":
      out.skyTop.lerp(_cTheme.set(dayFactor > 0.5 ? "#b4c6cf" : "#223044"), 0.46);
      out.skyMid.lerp(_cTheme.set(dayFactor > 0.5 ? "#d5e0e5" : "#2e3f56"), 0.48);
      out.skyBot.lerp(_cTheme.set(dayFactor > 0.5 ? "#c4d2d8" : "#26354a"), 0.40);
      out.sunInt *= lerp(0.86, 0.64, dayFactor);
      out.beamOp *= 0.16;
      out.starAlpha *= 0.18;
      out.pendantInt = Math.max(out.pendantInt, 1.95);
      out.pendantGlow = Math.max(out.pendantGlow, 1.15);
      out.deskLampActive = Math.max(out.deskLampActive, 1.65);
      out.deskPoolOp = Math.max(out.deskPoolOp, 0.18);
      out.floorLampInt = Math.max(out.floorLampInt, 1.65);
      break;
    case "drizzle":
      out.skyTop.lerp(_cTheme.set(dayFactor > 0.5 ? "#7086a4" : "#16243d"), 0.42);
      out.skyMid.lerp(_cTheme.set(dayFactor > 0.5 ? "#98abc2" : "#223452"), 0.38);
      out.sunInt *= lerp(0.86, 0.62, dayFactor);
      out.beamOp *= 0.14;
      out.starAlpha *= 0.14;
      out.pendantInt = Math.max(out.pendantInt, 2.05);
      out.pendantGlow = Math.max(out.pendantGlow, 1.18);
      out.deskLampActive = Math.max(out.deskLampActive, 1.75);
      out.deskPoolOp = Math.max(out.deskPoolOp, 0.20);
      break;
    case "rain":
      out.skyTop.lerp(_cTheme.set(dayFactor > 0.5 ? "#384b6b" : "#0e1930"), 0.56);
      out.skyMid.lerp(_cTheme.set(dayFactor > 0.5 ? "#506586" : "#192a48"), 0.50);
      out.skyBot.lerp(_cTheme.set(dayFactor > 0.5 ? "#3a4a64" : "#121f38"), 0.44);
      out.sunInt *= lerp(0.84, 0.48, dayFactor);
      out.fillColor.lerp(_cTheme.set("#ffd6a8"), 0.22);
      out.beamOp *= 0.08;
      out.starAlpha = 0;
      out.pendantInt = Math.max(out.pendantInt, 3.3);
      out.pendantGlow = Math.max(out.pendantGlow, 1.72);
      out.pendantHalo = Math.max(out.pendantHalo, 0.36);
      out.deskLampActive = Math.max(out.deskLampActive, 2.65);
      out.deskConeOp = Math.max(out.deskConeOp, 0.16);
      out.deskPoolOp = Math.max(out.deskPoolOp, 0.28);
      out.floorLampInt = Math.max(out.floorLampInt, 2.7);
      out.floorHalo = Math.max(out.floorHalo, 0.34);
      out.confInt = Math.max(out.confInt, 1.9);
      break;
    case "thunder":
      out.skyTop.lerp(_cTheme.set(dayFactor > 0.5 ? "#24304c" : "#0a1124"), 0.66);
      out.skyMid.lerp(_cTheme.set(dayFactor > 0.5 ? "#3a4a68" : "#141f38"), 0.58);
      out.skyBot.lerp(_cTheme.set(dayFactor > 0.5 ? "#2a354e" : "#0f172b"), 0.54);
      out.sunInt *= lerp(0.80, 0.42, dayFactor);
      out.fillColor.lerp(_cTheme.set("#ffd29c"), 0.28);
      out.beamOp *= 0.04;
      out.starAlpha = 0;
      out.pendantInt = Math.max(out.pendantInt, 4.1);
      out.pendantGlow = Math.max(out.pendantGlow, 2.10);
      out.pendantHalo = Math.max(out.pendantHalo, 0.44);
      out.deskLampActive = Math.max(out.deskLampActive, 3.2);
      out.deskConeOp = Math.max(out.deskConeOp, 0.21);
      out.deskPoolOp = Math.max(out.deskPoolOp, 0.34);
      out.floorLampInt = Math.max(out.floorLampInt, 3.3);
      out.floorHalo = Math.max(out.floorHalo, 0.40);
      out.confInt = Math.max(out.confInt, 2.3);
      break;
    case "snow":
      out.skyTop.lerp(_cTheme.set(dayFactor > 0.5 ? "#b0c7e2" : "#182848"), 0.44);
      out.skyMid.lerp(_cTheme.set(dayFactor > 0.5 ? "#dfe9f5" : "#273b60"), 0.42);
      out.skyBot.lerp(_cTheme.set(dayFactor > 0.5 ? "#cedbeb" : "#1f3052"), 0.36);
      out.sunInt *= lerp(0.92, 0.78, dayFactor);
      out.hemiGround.lerp(_cTheme.set("#f2cfb0"), 0.24);
      out.fillColor.lerp(_cTheme.set("#ffdbb0"), 0.30);
      out.beamOp *= 0.22;
      out.starAlpha *= 0.36;
      out.pendantInt = Math.max(out.pendantInt, 3.4);
      out.pendantGlow = Math.max(out.pendantGlow, 1.82);
      out.pendantHalo = Math.max(out.pendantHalo, 0.38);
      out.deskLampActive = Math.max(out.deskLampActive, 2.7);
      out.deskConeOp = Math.max(out.deskConeOp, 0.16);
      out.deskPoolOp = Math.max(out.deskPoolOp, 0.28);
      out.floorLampInt = Math.max(out.floorLampInt, 2.9);
      out.floorHalo = Math.max(out.floorHalo, 0.36);
      break;
    case "sakura_wind":
      out.skyTop.lerp(_cTheme.set("#b4d2f0"), 0.18 * dayFactor);
      out.skyMid.lerp(_cTheme.set("#f9e2ea"), 0.28 * dayFactor);
      out.skyGlow.lerp(_cTheme.set("#ffd0df"), 0.32 * dayFactor);
      out.beamColor.lerp(_cTheme.set("#fff0f4"), 0.30 * dayFactor);
      out.sunInt *= 1.04;
      out.beamOp = Math.min(0.42, out.beamOp * 1.10);
      break;
    case "rainbow_clear":
      out.skyTop.lerp(_cTheme.set("#8ec2f4"), 0.28 * dayFactor);
      out.skyMid.lerp(_cTheme.set("#e6f3fc"), 0.26 * dayFactor);
      out.skyGlow.lerp(_cTheme.set("#fff6de"), 0.24 * dayFactor);
      out.sunInt *= 1.10;
      out.beamOp = Math.min(0.46, out.beamOp * 1.24);
      break;
    case "storm_fog":
      out.skyTop.lerp(_cTheme.set(dayFactor > 0.5 ? "#4b446a" : "#1c1830"), 0.62);
      out.skyMid.lerp(_cTheme.set(dayFactor > 0.5 ? "#726c8f" : "#2d2846"), 0.58);
      out.skyBot.lerp(_cTheme.set(dayFactor > 0.5 ? "#575272" : "#221e38"), 0.54);
      out.sunInt *= lerp(0.78, 0.44, dayFactor);
      out.beamOp *= 0.05;
      out.starAlpha = 0;
      out.pendantInt = Math.max(out.pendantInt, 3.6);
      out.pendantGlow = Math.max(out.pendantGlow, 1.92);
      out.pendantHalo = Math.max(out.pendantHalo, 0.38);
      out.deskLampActive = Math.max(out.deskLampActive, 2.85);
      out.deskConeOp = Math.max(out.deskConeOp, 0.18);
      out.deskPoolOp = Math.max(out.deskPoolOp, 0.32);
      out.floorLampInt = Math.max(out.floorLampInt, 3.0);
      out.floorHalo = Math.max(out.floorHalo, 0.36);
      out.confInt = Math.max(out.confInt, 2.2);
      break;
    default:
      break;
  }

  // Harmonize daytime/bright scenes with Vega Starlight (`ink-dark`) UI into a calm, low-noise deep starlight indigo palette
  if (darkUi) {
    const nightAlready = computeHourNightFactor(hr);
    const blend = lerp(0.84, 0.28, nightAlready);
    // Stronger linear-space sky blend so daytime mist skies land on true deep starlight indigo (#131d36 -> #213254) after sRGB output
    const skyBlend = lerp(0.985, 0.38, nightAlready);
    out.skyTop.lerp(_cA.set("#131d36"), skyBlend);
    out.skyMid.lerp(_cA.set("#213254"), skyBlend);
    out.skyBot.lerp(_cA.set("#10182b"), skyBlend);
    if (themeColors?.backdropNight) {
      out.skyBot.lerp(_cTheme.set(themeColors.backdropNight), 0.22);
    }
    out.skyGlow.lerp(_cA.set("#5c7db8"), skyBlend);
    out.glowStr = clamp(Math.max(out.glowStr * 0.56, 0.18), 0.16, 0.26);
    if (weather !== "rain" && weather !== "thunder" && weather !== "storm_fog") {
      out.starAlpha = Math.max(out.starAlpha, weather === "cloudy" || weather === "overcast_mist" ? 0.20 : 0.68);
    }

    out.sunColor.lerp(_cA.set("#84a8ea"), blend);
    out.sunInt = Math.min(out.sunInt, lerp(0.64, 0.54, nightAlready));
    out.hemiSky.lerp(_cA.set("#42588c"), blend);
    out.hemiGround.lerp(_cA.set("#4c3929"), blend);
    out.hemiInt = clamp(lerp(out.hemiInt, 0.52, blend * 0.85), 0.46, 0.62);
    out.fillColor.lerp(_cA.set("#f2c89c"), blend * 0.75);
    out.fillInt = clamp(Math.max(out.fillInt, 0.24), 0.22, 0.32);
    out.envInt = clamp(lerp(out.envInt, 0.27, blend * 0.85), 0.24, 0.34);
    out.exposure = Math.min(Math.max(out.exposure, 1.04), 1.09);
    out.beamColor.lerp(_cA.set("#88b0fc"), blend);
    out.beamOp = Math.min(out.beamOp, 0.10);
    out.skylineColor.lerp(_cA.set("#1f2d4b"), skyBlend);
    out.skylineOp = Math.max(out.skylineOp, 0.84);
    out.skylineWinEmissive = Math.max(out.skylineWinEmissive, 1.15);

    // Warm inviting interior practical lamps so workstations, espresso bar & lounge glow clearly
    out.pendantInt = Math.max(out.pendantInt, 5.8);
    out.pendantGlow = Math.max(out.pendantGlow, 2.75);
    out.pendantHalo = Math.max(out.pendantHalo, 0.60);
    out.deskLampActive = Math.max(out.deskLampActive, 4.3);
    out.deskLampIdle = Math.max(out.deskLampIdle, 1.08);
    out.deskConeOp = Math.max(out.deskConeOp, 0.29);
    out.deskPoolOp = Math.max(out.deskPoolOp, 0.46);
    out.confInt = Math.max(out.confInt, 3.3);
    out.floorLampInt = Math.max(out.floorLampInt, 4.5);
    out.floorHalo = Math.max(out.floorHalo, 0.56);
    out.signEmissive = Math.max(out.signEmissive, 1.60);
    out.wbEmissive = Math.max(out.wbEmissive, 0.44);
  }
  return out;
}

/** Apply gentle per-`exteriorView` atmospheric sky tint (zero-GC; uses pre-weather hour factor so stormy nights never pull day sky hex). */
function applyExteriorSkyTint(out, exteriorView, townHour, darkUi = false) {
  const hr = normalizeTownHour(townHour, 10.5);
  const nightW = darkUi ? 1.0 : computeHourNightFactor(hr);
  const dayW = 1.0 - nightW;
  const isDusk = !darkUi && hr >= 16.5 && hr < 20.5;
  if (exteriorView === "ocean") {
    out.skyTop.lerp(_cTheme.set(nightW > 0.5 ? "#152540" : "#9ac2da"), 0.18 * dayW + 0.14 * nightW);
    out.skyMid.lerp(_cTheme.set(nightW > 0.5 ? "#223859" : "#dce9f1"), 0.18 * dayW + 0.14 * nightW);
    out.skyBot.lerp(_cTheme.set(nightW > 0.5 ? "#111e34" : "#e5ecf0"), 0.14 * dayW + 0.14 * nightW);
  } else if (exteriorView === "twilight_city") {
    out.skyTop.lerp(_cTheme.set(nightW > 0.5 ? "#19203c" : "#7d84a4"), isDusk ? 0.12 : (0.16 * dayW + 0.14 * nightW));
    out.skyMid.lerp(_cTheme.set(nightW > 0.5 ? "#2b3052" : "#e7cfc4"), isDusk ? 0.10 : (0.14 * dayW + 0.14 * nightW));
    out.skyGlow.lerp(_cTheme.set("#f2cab2"), 0.14 * dayW);
    out.skylineColor.lerp(_cTheme.set(nightW > 0.5 ? "#232a47" : "#888fa6"), 0.30);
  } else if (exteriorView === "bamboo") {
    out.skyTop.lerp(_cTheme.set(nightW > 0.5 ? "#142330" : "#a8c5cc"), 0.16 * dayW + 0.14 * nightW);
    out.skyMid.lerp(_cTheme.set(nightW > 0.5 ? "#203441" : "#e5ede4"), 0.18 * dayW + 0.14 * nightW);
    out.skyBot.lerp(_cTheme.set(nightW > 0.5 ? "#121f28" : "#e5eae2"), 0.16);
  } else {
    // Nordic "city": airy calm studio park-horizon sky
    out.skyTop.lerp(_cTheme.set(nightW > 0.5 ? "#141f38" : "#a3c5de"), 0.12 * dayW + 0.10 * nightW);
    out.skyMid.lerp(_cTheme.set(nightW > 0.5 ? "#223252" : "#e4edf4"), 0.12 * dayW + 0.10 * nightW);
  }
}

/** Zero-GC per-weather procedural sky-dome shader parameter sampler across all 13 locked `TownWeatherId`s (calm watercolor restraint). */
function sampleWeatherSkyParams(weather, nightMix, duskMix, out) {
  let cover = 0.20;
  let dark = 0.0;
  let speed = 0.009;
  let tintHex = duskMix > 0.45 ? "#f5dfd0" : "#fbfcfa";
  let shadeHex = duskMix > 0.45 ? "#c5aab2" : "#dae4ee";
  let mistStr = 0.14;
  let mistHex = duskMix > 0.45 ? "#e6c3b2" : "#e9f0f5";
  let rainbow = 0.0;
  let aurora = nightMix > 0.42 ? (nightMix - 0.42) * 0.15 : 0.0;
  let sparkle = 0.0;
  let celVis = 0.86;

  switch (weather) {
    case "sparkle_sun":
      cover = 0.14; speed = 0.008; mistStr = 0.11; sparkle = 0.48; celVis = 0.92;
      tintHex = duskMix > 0.45 ? "#f7e5d6" : "#fdfdfa";
      aurora *= 1.12;
      break;
    case "sun":
      cover = 0.19; speed = 0.009; mistStr = 0.13; celVis = 0.85;
      break;
    case "partly_cloudy":
      cover = 0.46; speed = 0.015; mistStr = 0.16; celVis = 0.72;
      tintHex = duskMix > 0.45 ? "#f4ddd0" : "#fafbf9";
      shadeHex = duskMix > 0.45 ? "#b497a6" : "#cdd9e5";
      aurora *= 0.45;
      break;
    case "breeze":
      cover = 0.26; speed = 0.024; mistStr = 0.13; celVis = 0.84;
      aurora *= 0.88;
      break;
    case "cloudy":
      cover = 0.68; dark = 0.18; speed = 0.011; mistStr = 0.24; celVis = 0.22;
      tintHex = "#e2e9f0"; shadeHex = "#c0ccd8"; mistHex = "#d3dde6";
      aurora = 0.0;
      break;
    case "overcast_mist":
      cover = 0.72; dark = 0.14; speed = 0.008; mistStr = 0.44; celVis = 0.16;
      tintHex = "#e6eef1"; shadeHex = "#c5d2d8"; mistHex = "#dde7eb";
      aurora = 0.0;
      break;
    case "drizzle":
      cover = 0.72; dark = 0.28; speed = 0.013; mistStr = 0.34; celVis = 0.12;
      tintHex = "#d2dce6"; shadeHex = "#a5b5c6"; mistHex = "#bcc9d6";
      aurora = 0.0;
      break;
    case "rain":
      cover = 0.82; dark = 0.48; speed = 0.020; mistStr = 0.38; celVis = 0.04;
      tintHex = "#a3b3c6"; shadeHex = "#6c7f96"; mistHex = "#7f92ab";
      aurora = 0.0;
      break;
    case "thunder":
      cover = 0.88; dark = 0.62; speed = 0.026; mistStr = 0.42; celVis = 0.0;
      tintHex = "#808fa8"; shadeHex = "#4f5e78"; mistHex = "#61708a";
      aurora = 0.0;
      break;
    case "snow":
      cover = 0.58; dark = 0.08; speed = 0.009; mistStr = 0.34; celVis = 0.42;
      tintHex = "#f1f6fa"; shadeHex = "#cddbe8"; mistHex = "#e2ebf3";
      aurora *= 0.58;
      break;
    case "sakura_wind":
      cover = 0.26; speed = 0.017; mistStr = 0.18; celVis = 0.84; sparkle = 0.22;
      tintHex = "#fcf3f6"; shadeHex = "#e6d2dc"; mistHex = "#f4e5ec";
      aurora *= 0.78;
      break;
    case "rainbow_clear":
      cover = 0.18; speed = 0.011; mistStr = 0.14; celVis = 0.88; sparkle = 0.35;
      rainbow = lerp(0.42, 0.18, nightMix);
      aurora *= 0.82;
      break;
    case "storm_fog":
      cover = 0.80; dark = 0.52; speed = 0.015; mistStr = 0.54; celVis = 0.0;
      tintHex = "#aba5c4"; shadeHex = "#726a8c"; mistHex = "#8f88a8";
      aurora = 0.0;
      break;
    default:
      break;
  }

  out.cloudCover = cover;
  out.cloudDark = dark;
  out.cloudSpeed = speed;
  out.cloudTint.set(tintHex).lerp(_cA.set("#3f547d"), nightMix * 0.78);
  out.cloudShade.set(shadeHex).lerp(_cA.set("#1c2947"), nightMix * 0.84);
  out.mistStr = mistStr;
  out.mistColor.set(mistHex).lerp(_cA.set(weather === "storm_fog" ? "#2d2846" : "#213254"), nightMix * 0.86);
  out.rainbowAlpha = rainbow;
  out.auroraAlpha = clamp(aurora, 0.0, 0.10);
  out.sparkleBoost = sparkle * (1.0 - nightMix * 0.65);
  out.celestialVis = celVis;
  return out;
}

// ============================================================================
// 7. Shared Character Geometries & Leaf Shapes (Zero Duplicate Buffers!)
// ============================================================================

function createLeafShapeGeometry(scale = 1.0, narrow = false) {
  const wMul = narrow ? 0.45 : 1.0;
  const shape = new THREE.Shape();
  shape.moveTo(0, 0);
  shape.bezierCurveTo(0.24 * scale * wMul, 0.08 * scale, 0.34 * scale * wMul, 0.32 * scale, 0.22 * scale * wMul, 0.54 * scale);
  shape.bezierCurveTo(0.14 * scale * wMul, 0.68 * scale, 0.05 * scale * wMul, 0.76 * scale, 0, 0.80 * scale);
  shape.bezierCurveTo(-0.05 * scale * wMul, 0.76 * scale, -0.14 * scale * wMul, 0.68 * scale, -0.22 * scale * wMul, 0.54 * scale);
  shape.bezierCurveTo(-0.34 * scale * wMul, 0.32 * scale, -0.24 * scale * wMul, 0.08 * scale, 0, 0);
  const geo = new THREE.ShapeGeometry(shape, 8);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    pos.setZ(i, -0.24 * y * y + 0.08 * y + 0.26 * Math.abs(x));
  }
  geo.computeVertexNormals();
  return geo;
}

function createSharedCharacterPool(bag, contactShadowTex) {
  const singleEye = new THREE.CapsuleGeometry(0.020, 0.020, 4, 8);
  const singleGlint = new THREE.SphereGeometry(0.0075, 5, 5);
  const singleBlush = new THREE.CircleGeometry(0.034, 10);
  const singleCup = new THREE.CylinderGeometry(0.052, 0.044, 0.105, 12);
  const singleHandle = new THREE.TorusGeometry(0.028, 0.008, 5, 10);
  const singleCoffee = new THREE.CircleGeometry(0.044, 10);
  const singleRim = new THREE.TorusGeometry(0.052, 0.008, 6, 16);
  const singleBridge = new THREE.BoxGeometry(0.058, 0.010, 0.010);
  const singleLens = new RoundedBoxGeometry(0.092, 0.058, 0.018, 2, 0.014);
  const singleChefBand = new THREE.CylinderGeometry(0.21, 0.22, 0.12, 16);
  const singleChefPuffA = new THREE.SphereGeometry(0.135, 12, 10);
  const singleChefPuffB = new THREE.SphereGeometry(0.11, 12, 10);
  const singleCollar = new THREE.TorusGeometry(0.115, 0.024, 6, 14);
  const singleCard = new RoundedBoxGeometry(0.065, 0.082, 0.012, 2, 0.004);

  // Glossy eyes + crisp white catchlights merged into 1 single vertex-colored geometry!
  const eyesWithGlintsGeo = bag.geo(mergeColoredGeos([
    { geo: singleEye, color: "#1b1f29", matrix: makeTrsMatrix(-0.082, 0.008, 0.224) },
    { geo: singleEye, color: "#1b1f29", matrix: makeTrsMatrix(0.082, 0.008, 0.224) },
    { geo: singleGlint, color: "#ffffff", matrix: makeTrsMatrix(-0.076, 0.018, 0.244) },
    { geo: singleGlint, color: "#ffffff", matrix: makeTrsMatrix(0.088, 0.018, 0.244) },
  ]));
  const blushPairGeo = bag.geo(mergeNormalizedGeos([
    { geo: singleBlush, matrix: makeTrsMatrix(-0.119, -0.042, 0.215, 0, -0.34, 0) },
    { geo: singleBlush, matrix: makeTrsMatrix(0.119, -0.042, 0.215, 0, 0.34, 0) },
  ]));
  // Held steaming mug (ceramic cup + handle + dark espresso surface = 1 single draw call!)
  const mugFullGeo = bag.geo(mergeColoredGeos([
    { geo: singleCup, color: "#f8f7f4" },
    { geo: singleHandle, color: "#f8f7f4", matrix: makeTrsMatrix(0.05, 0, 0) },
    { geo: singleCoffee, color: "#4d2c19", matrix: makeTrsMatrix(0, 0.045, 0, -Math.PI / 2, 0, 0) },
  ]));
  const glassesGeo = bag.geo(mergeNormalizedGeos([
    { geo: singleRim, matrix: makeTrsMatrix(-0.084, 0.008, 0.240) },
    { geo: singleRim, matrix: makeTrsMatrix(0.084, 0.008, 0.240) },
    { geo: singleBridge, matrix: makeTrsMatrix(0, 0.012, 0.240) },
  ]));
  const shadesGeo = bag.geo(mergeNormalizedGeos([
    { geo: singleLens, matrix: makeTrsMatrix(-0.082, 0.010, 0.242) },
    { geo: singleLens, matrix: makeTrsMatrix(0.082, 0.010, 0.242) },
  ]));
  const chefHatGeo = bag.geo(mergeNormalizedGeos([
    { geo: singleChefBand, matrix: makeTrsMatrix(0, 0.21, 0) },
    { geo: singleChefPuffA, matrix: makeTrsMatrix(0, 0.33, 0) },
    { geo: singleChefPuffB, matrix: makeTrsMatrix(-0.10, 0.30, 0.05) },
    { geo: singleChefPuffB, matrix: makeTrsMatrix(0.10, 0.30, 0.05) },
    { geo: singleChefPuffB, matrix: makeTrsMatrix(0, 0.30, -0.08) },
  ]));
  const collarBadgeGeo = bag.geo(mergeNormalizedGeos([
    { geo: singleCollar, matrix: makeTrsMatrix(0, 0.41, 0, Math.PI / 2, 0, 0) },
    { geo: singleCard, matrix: makeTrsMatrix(0.06, 0.24, 0.172) },
  ]));

  [
    singleEye, singleGlint, singleBlush, singleCup, singleHandle, singleCoffee,
    singleRim, singleBridge, singleLens, singleChefBand, singleChefPuffA,
    singleChefPuffB, singleCollar, singleCard,
  ].forEach((g) => g.dispose());

  return {
    shadowGeo: bag.geo(new THREE.PlaneGeometry(0.68, 0.68)),
    shadowMat: bag.mat(new THREE.MeshBasicMaterial({ map: contactShadowTex, transparent: true, opacity: 0.54, depthWrite: false })),
    hoverRingGeo: bag.geo(new THREE.RingGeometry(0.35, 0.46, 28)),
    legGeo: bag.geo(new THREE.CapsuleGeometry(0.068, 0.22, 5, 10)),
    shoeGeo: bag.geo(new RoundedBoxGeometry(0.125, 0.086, 0.19, 3, 0.036)),
    bodyGeo: bag.geo(new THREE.CapsuleGeometry(0.19, 0.24, 6, 14)),
    skirtGeo: bag.geo(new THREE.CylinderGeometry(0.17, 0.24, 0.16, 14)),
    sleeveGeo: bag.geo(new THREE.CapsuleGeometry(0.058, 0.20, 5, 10)),
    cuffGeo: bag.geo(new THREE.TorusGeometry(0.055, 0.011, 5, 12)),
    handGeo: bag.geo(new THREE.SphereGeometry(0.055, 10, 8)),
    headGeo: bag.geo(new THREE.SphereGeometry(0.24, 22, 16)),
    eyesWithGlintsGeo,
    blushPairGeo,
    smileGeo: bag.geo(new THREE.TorusGeometry(0.026, 0.0065, 5, 12, Math.PI * 0.85)),
    collarGeo: bag.geo(new THREE.TorusGeometry(0.115, 0.024, 6, 14)),
    collarBadgeGeo,
    glintGeo: bag.geo(new THREE.SphereGeometry(0.0075, 5, 5)),
    mugFullGeo,
    glassesGeo,
    shadesGeo,
    chefHatGeo,
    pickHitGeo: bag.geo(new THREE.CapsuleGeometry(0.34, 0.96, 4, 8)),
    pickHitMat: bag.mat(new THREE.MeshBasicMaterial({ visible: false })),
    // Shared vertex-colored character PBR materials (eliminates 6+ unique materials per actor!)
    charMat: bag.mat(new THREE.MeshStandardMaterial({ color: "#ffffff", vertexColors: true, roughness: 0.66, metalness: 0.04 })),
    eyesMat: bag.mat(new THREE.MeshStandardMaterial({ color: "#ffffff", vertexColors: true, roughness: 0.16, metalness: 0.12 })),
    visorMat: bag.mat(new THREE.MeshPhysicalMaterial({
      color: "#e2f1ff",
      transparent: true,
      opacity: 0.30,
      roughness: 0.08,
      metalness: 0.1,
      depthWrite: false,
    })),
  };
}

// ============================================================================
// 8. 3D Sculpted Trophy Miniature Builder (All 8 TownTrophyIcons)
// ============================================================================

function createTrophyMesh(trophy, bag, sharedMats) {
  const g = new THREE.Group();
  const icon = trophy?.icon || "golden_scroll";
  const parts = [];
  const tempGeos = [];
  const addPart = (geo, color, matrix) => {
    tempGeos.push(geo);
    parts.push({ geo, color, matrix });
  };

  addPart(new THREE.CylinderGeometry(0.11, 0.125, 0.032, 14), sharedMats.walnut.color, makeTrsMatrix(0, 0.016, 0));
  addPart(new THREE.CylinderGeometry(0.115, 0.115, 0.01, 14), "#eab308", makeTrsMatrix(0, 0.035, 0));

  if (icon === "all_nighter_lamp") {
    addPart(new THREE.CylinderGeometry(0.012, 0.014, 0.15, 8), "#d9ae62", makeTrsMatrix(-0.02, 0.11, 0, 0, 0, -0.2));
    addPart(new THREE.SphereGeometry(0.068, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.55), "#d9ae62", makeTrsMatrix(0.02, 0.19, 0));
    addPart(new THREE.SphereGeometry(0.032, 8, 8), "#fff2a8", makeTrsMatrix(0.02, 0.16, 0));
  } else if (icon === "bug_jar") {
    addPart(new THREE.CylinderGeometry(0.065, 0.068, 0.16, 12), "#d7ecfa", makeTrsMatrix(0, 0.12, 0));
    addPart(new THREE.CylinderGeometry(0.052, 0.054, 0.03, 12), "#b89060", makeTrsMatrix(0, 0.21, 0));
    addPart(new THREE.SphereGeometry(0.030, 8, 8), "#bef264", makeTrsMatrix(0.01, 0.12, 0));
  } else if (icon === "web_frame") {
    addPart(new RoundedBoxGeometry(0.18, 0.14, 0.024, 2, 0.006), "#d5dbe3", makeTrsMatrix(0, 0.12, 0));
    addPart(new THREE.PlaneGeometry(0.15, 0.105), "#38bdf8", makeTrsMatrix(0, 0.12, 0.014));
  } else if (icon === "coffee_crown") {
    addPart(new THREE.CylinderGeometry(0.064, 0.05, 0.12, 12), "#faf6ef", makeTrsMatrix(0, 0.10, 0));
    addPart(new THREE.TorusGeometry(0.048, 0.012, 6, 12), "#eab308", makeTrsMatrix(0, 0.185, 0, Math.PI / 2, 0, 0));
  } else if (icon === "star_compass") {
    addPart(new THREE.TorusGeometry(0.075, 0.014, 6, 16), "#eab308", makeTrsMatrix(0, 0.13, 0));
    addPart(new THREE.OctahedronGeometry(0.044, 0), "#60a5fa", makeTrsMatrix(0, 0.13, 0));
  } else if (icon === "cat_plush") {
    addPart(new THREE.SphereGeometry(0.068, 10, 8), "#e8924d", makeTrsMatrix(0, 0.11, 0, 0, 0, 0, 1, 1.15, 0.95));
    addPart(new THREE.ConeGeometry(0.022, 0.045, 6), "#e8924d", makeTrsMatrix(-0.036, 0.185, 0));
    addPart(new THREE.ConeGeometry(0.022, 0.045, 6), "#e8924d", makeTrsMatrix(0.036, 0.185, 0));
  } else if (icon === "firework_box") {
    addPart(new RoundedBoxGeometry(0.13, 0.13, 0.13, 2, 0.016), "#e11d48", makeTrsMatrix(0, 0.105, 0));
    addPart(new THREE.OctahedronGeometry(0.042, 0), "#fde047", makeTrsMatrix(0, 0.215, 0));
  } else {
    addPart(new THREE.CylinderGeometry(0.036, 0.036, 0.18, 12), "#fef3c7", makeTrsMatrix(0, 0.12, 0, 0, 0, 0.55));
    addPart(new THREE.TorusGeometry(0.04, 0.011, 5, 12), "#eab308", makeTrsMatrix(0, 0.12, 0, Math.PI / 2, 0, 0.55));
  }

  const mergedGeo = bag.geo(mergeColoredGeos(parts));
  for (const tg of tempGeos) tg.dispose();
  const trophyMesh = new THREE.Mesh(mergedGeo, sharedMats.vcSatin);
  g.add(trophyMesh);

  const hit = new THREE.Mesh(
    bag.geo(new THREE.SphereGeometry(0.19, 8, 6)),
    bag.mat(new THREE.MeshBasicMaterial({ visible: false })),
  );
  hit.position.y = 0.13;
  hit.userData = { pickType: "trophy", pickId: trophy.id, trophy };
  g.add(hit);
  return { group: g, hit };
}

// ============================================================================
// 9. Articulated 3D Miniature Colleague Builder (All 20 Roles + 12 Colors + 3 Residents)
// ============================================================================

function createColleagueRig(actor, pool, bag) {
  const root = new THREE.Group();
  const spec = actor.spriteObj?.spec || {};
  const hex = actor.hex || "#3878fb";
  const skinColor = SKIN_HEX[spec.skin] || SKIN_HEX.peach;
  const hairColor = spec.hairColor || "#2c2432";
  const coatStyle = spec.coat || "hoodie";
  const hatKind = spec.hatKind || "";
  const hairStyle = spec.hairStyle || "short";
  const eyeStyle = spec.eyeStyle || "";
  const beardKind = spec.beardKind || "";
  const isSkirt = spec.legs === "skirt";

  const hoverRingMat = bag.mat(new THREE.MeshBasicMaterial({
    color: hex,
    transparent: true,
    opacity: 0.0,
    side: THREE.DoubleSide,
    depthWrite: false,
  }));
  const hoverRing = new THREE.Mesh(pool.hoverRingGeo, hoverRingMat);
  hoverRing.rotation.x = -Math.PI / 2;
  hoverRing.position.y = 0.028;
  hoverRing.visible = false;
  freezeStatic(hoverRing);
  root.add(hoverRing);

  const primaryCol = new THREE.Color(hex);
  const outfitColor =
    coatStyle === "labcoat" || coatStyle === "chef" || coatStyle === "spacesuit"
      ? new THREE.Color("#f4f2ee")
      : coatStyle === "cafe"
        ? new THREE.Color("#f7f1e7")
        : coatStyle === "ninja"
          ? new THREE.Color("#252738")
          : primaryCol.clone();
  const pantsColor =
    coatStyle === "spacesuit"
      ? new THREE.Color("#e8ecf2")
      : coatStyle === "overalls"
        ? primaryCol.clone().multiplyScalar(0.68)
        : new THREE.Color("#2e3545");
  const shoeColor =
    spec.boots === "white" ? "#f6f5f2"
      : spec.boots === "brown" ? "#6e472d"
        : spec.boots === "dark" ? "#23262f"
          : "#f2efe9";

  const tempGeos = [];
  const trackTmp = (g) => { tempGeos.push(g); return g; };

  const pelvis = new THREE.Group();
  pelvis.position.y = 0.52;
  root.add(pelvis);

  // 1-2. Articulated Legs (leg + shoe merged -> 1 draw call per leg!)
  const legMergedGeo = bag.geo(mergeColoredGeos([
    { geo: pool.legGeo, color: isSkirt ? skinColor : pantsColor, matrix: makeTrsMatrix(0, -0.17, 0) },
    { geo: pool.shoeGeo, color: shoeColor, matrix: makeTrsMatrix(0, -0.33, 0.03) },
  ]));
  const legL = new THREE.Mesh(legMergedGeo, pool.charMat);
  legL.position.set(-0.10, -0.02, 0);
  legL.castShadow = true;
  pelvis.add(legL);

  const legR = new THREE.Mesh(legMergedGeo, pool.charMat);
  legR.position.set(0.10, -0.02, 0);
  legR.castShadow = true;
  pelvis.add(legR);

  // 3. Articulated Torso (body + skirt/apron/collar/lanyard badge/buttons/stethoscope/backpack/mailBag merged -> 1 draw call!)
  const torso = new THREE.Group();
  torso.position.y = 0.04;
  pelvis.add(torso);

  const torsoParts = [
    { geo: pool.bodyGeo, color: outfitColor, matrix: makeTrsMatrix(0, 0.21, 0, 0, 0, 0, 1.06, 1.0, 0.88) },
  ];
  if (isSkirt) {
    torsoParts.push({ geo: pool.skirtGeo, color: coatStyle === "labcoat" || coatStyle === "cafe" ? primaryCol : pantsColor, matrix: makeTrsMatrix(0, 0.02, 0) });
  }
  if (coatStyle === "apron" || coatStyle === "cafe") {
    torsoParts.push({ geo: trackTmp(new RoundedBoxGeometry(0.30, 0.34, 0.08, 3, 0.028)), color: primaryCol, matrix: makeTrsMatrix(0, 0.15, 0.14) });
    torsoParts.push({ geo: trackTmp(new RoundedBoxGeometry(0.15, 0.09, 0.03, 2, 0.01)), color: "#f8f7f4", matrix: makeTrsMatrix(0, 0.09, 0.176) });
  } else if (coatStyle === "labcoat") {
    torsoParts.push({ geo: trackTmp(new RoundedBoxGeometry(0.14, 0.28, 0.04, 2, 0.01)), color: primaryCol, matrix: makeTrsMatrix(0, 0.22, 0.16) });
    if (spec.torsoDetail === "stethoscope") {
      torsoParts.push({ geo: trackTmp(new THREE.TorusGeometry(0.12, 0.016, 6, 16, Math.PI * 1.15)), color: "#232833", matrix: makeTrsMatrix(0, 0.34, 0.06, Math.PI * 0.42, 0, 0) });
    }
  } else if (coatStyle === "chef") {
    torsoParts.push({ geo: pool.collarGeo, color: primaryCol, matrix: makeTrsMatrix(0, 0.40, 0, Math.PI / 2, 0, 0) });
    [-0.055, 0.055].forEach((bx) => {
      [0.28, 0.18].forEach((by) => {
        torsoParts.push({ geo: pool.glintGeo, color: "#232833", matrix: makeTrsMatrix(bx, by, 0.172, 0, 0, 0, 2, 2, 2) });
      });
    });
  } else if (coatStyle === "trench" || coatStyle === "pilot") {
    torsoParts.push({ geo: trackTmp(new RoundedBoxGeometry(0.22, 0.12, 0.09, 2, 0.02)), color: "#f8f7f4", matrix: makeTrsMatrix(0, 0.36, 0.12) });
    if (coatStyle === "pilot") {
      const epGeo = trackTmp(new RoundedBoxGeometry(0.08, 0.025, 0.06, 2, 0.008));
      torsoParts.push({ geo: epGeo, color: "#eab308", matrix: makeTrsMatrix(-0.18, 0.41, 0) });
      torsoParts.push({ geo: epGeo, color: "#eab308", matrix: makeTrsMatrix(0.18, 0.41, 0) });
    }
  } else if (coatStyle === "robe") {
    torsoParts.push({ geo: trackTmp(new THREE.OctahedronGeometry(0.044, 0)), color: "#fbbf24", matrix: makeTrsMatrix(0.09, 0.29, 0.17) });
  } else if (coatStyle === "spacesuit") {
    torsoParts.push({ geo: trackTmp(new RoundedBoxGeometry(0.24, 0.28, 0.13, 3, 0.03)), color: "#f8f7f4", matrix: makeTrsMatrix(0, 0.23, -0.17) });
    torsoParts.push({ geo: trackTmp(new RoundedBoxGeometry(0.14, 0.10, 0.04, 2, 0.01)), color: primaryCol, matrix: makeTrsMatrix(0, 0.25, 0.16) });
  } else if (coatStyle === "fire") {
    torsoParts.push({ geo: trackTmp(new THREE.CylinderGeometry(0.20, 0.20, 0.055, 14)), color: "#fde047", matrix: makeTrsMatrix(0, 0.14, 0, 0, 0, 0, 1.06, 1, 0.89) });
  } else if (coatStyle === "overalls") {
    const strapGeo = trackTmp(new RoundedBoxGeometry(0.045, 0.24, 0.04, 2, 0.01));
    torsoParts.push({ geo: strapGeo, color: pantsColor, matrix: makeTrsMatrix(-0.08, 0.26, 0.155) });
    torsoParts.push({ geo: strapGeo, color: pantsColor, matrix: makeTrsMatrix(0.08, 0.26, 0.155) });
  } else if (coatStyle === "ninja") {
    torsoParts.push({ geo: pool.collarGeo, color: primaryCol, matrix: makeTrsMatrix(0, 0.40, 0, Math.PI / 2, 0, 0) });
  } else {
    torsoParts.push({ geo: pool.collarBadgeGeo, color: "#f8f7f4" });
    torsoParts.push({ geo: pool.glintGeo, color: primaryCol, matrix: makeTrsMatrix(0.06, 0.265, 0.180, 0, 0, 0, 3.2, 1.0, 0.8) });
  }
  if (actor.roleId === "coder" && hatKind !== "headphones") {
    torsoParts.push({ geo: trackTmp(new THREE.TorusGeometry(0.155, 0.020, 6, 18, Math.PI)), color: "#232833", matrix: makeTrsMatrix(0, 0.42, 0.02, Math.PI * 0.56, 0, 0) });
  }
  if (actor.heldProp === "mailBag") {
    torsoParts.push({ geo: trackTmp(new RoundedBoxGeometry(0.14, 0.16, 0.09, 2, 0.02)), color: "#8c5330", matrix: makeTrsMatrix(-0.20, 0.12, 0.02) });
  }
  const torsoMesh = new THREE.Mesh(bag.geo(mergeColoredGeos(torsoParts)), pool.charMat);
  torsoMesh.castShadow = true;
  torsoMesh.receiveShadow = true;
  torso.add(torsoMesh);

  // 4-5. Articulated Arms (sleeve + cuff trim + hand + resident hand props merged -> 1 draw call per arm!)
  const cuffColor = coatStyle === "labcoat" || coatStyle === "chef" ? primaryCol : "#f8f7f4";
  const armPartsBase = [
    { geo: pool.sleeveGeo, color: outfitColor, matrix: makeTrsMatrix(0, -0.13, 0) },
    { geo: pool.cuffGeo, color: cuffColor, matrix: makeTrsMatrix(0, -0.22, 0, Math.PI / 2, 0, 0) },
    { geo: pool.handGeo, color: skinColor, matrix: makeTrsMatrix(0, -0.27, 0) },
  ];
  const armLGeo = bag.geo(mergeColoredGeos(armPartsBase));
  const armL = new THREE.Mesh(armLGeo, pool.charMat);
  armL.position.set(-0.235, 0.36, 0);
  armL.castShadow = true;
  torso.add(armL);

  const armRParts = [...armPartsBase];
  if (actor.heldProp === "servingTray") {
    armRParts.push({ geo: trackTmp(new THREE.CylinderGeometry(0.14, 0.13, 0.018, 14)), color: "#232833", matrix: makeTrsMatrix(0.02, -0.28, 0.12) });
    armRParts.push({ geo: trackTmp(new THREE.CylinderGeometry(0.042, 0.036, 0.085, 10)), color: "#f8f7f4", matrix: makeTrsMatrix(0.02, -0.235, 0.12) });
  } else if (actor.heldProp === "questScroll") {
    armRParts.push({ geo: trackTmp(new THREE.CylinderGeometry(0.028, 0.028, 0.22, 10)), color: "#fef3c7", matrix: makeTrsMatrix(0, -0.28, 0.09, Math.PI / 2, 0, 0) });
  }
  const armRGeo = actor.heldProp === "servingTray" || actor.heldProp === "questScroll" ? bag.geo(mergeColoredGeos(armRParts)) : armLGeo;
  const armR = new THREE.Mesh(armRGeo, pool.charMat);
  armR.position.set(0.235, 0.36, 0);
  armR.castShadow = true;
  torso.add(armR);

  // Held 3D Steaming Coffee Mug Prop (1 draw call when visible, 0 when hidden!)
  const heldMug = new THREE.Mesh(pool.mugFullGeo, pool.charMat);
  heldMug.position.set(0, -0.30, 0.09);
  heldMug.visible = false;
  armR.add(heldMug);

  // 6-7. Articulated Head + Blinking Glossy Eyes (head+cheeks+smile+beard+glasses+hair+hat = 1 draw call, eyes+glints = 1 draw call!)
  const head = new THREE.Group();
  head.position.y = 0.64;
  torso.add(head);

  const headParts = [
    { geo: pool.headGeo, color: skinColor },
    { geo: pool.blushPairGeo, color: "#f2a49c" },
    { geo: pool.smileGeo, color: "#8f5946", matrix: makeTrsMatrix(0, -0.044, 0.232, 0, 0, Math.PI * 1.075) },
  ];

  if (beardKind === "mustache") {
    const mGeo = trackTmp(new THREE.CapsuleGeometry(0.014, 0.038, 4, 6));
    headParts.push({ geo: mGeo, color: hairColor, matrix: makeTrsMatrix(-0.032, -0.032, 0.236, 0, 0, Math.PI / 2 + 0.2) });
    headParts.push({ geo: mGeo, color: hairColor, matrix: makeTrsMatrix(0.032, -0.032, 0.236, 0, 0, Math.PI / 2 - 0.2) });
  } else if (beardKind === "beard") {
    headParts.push({ geo: trackTmp(new THREE.SphereGeometry(0.15, 12, 8, 0, Math.PI * 2, Math.PI * 0.45, Math.PI * 0.5)), color: hairColor, matrix: makeTrsMatrix(0, -0.04, 0.12) });
  }

  if (eyeStyle === "glasses" || eyeStyle === "goldglasses") {
    headParts.push({ geo: pool.glassesGeo, color: eyeStyle === "goldglasses" ? "#eab308" : "#232833" });
  } else if (eyeStyle === "shades") {
    headParts.push({ geo: pool.shadesGeo, color: "#151924" });
    headParts.push({ geo: trackTmp(new THREE.BoxGeometry(0.06, 0.012, 0.012)), color: "#eab308", matrix: makeTrsMatrix(0, 0.022, 0.242) });
  }

  headParts.push({
    geo: trackTmp(new THREE.SphereGeometry(0.264, 18, 12, 0, Math.PI * 2, 0, Math.PI * (hairStyle === "bob" || hairStyle === "wavy" ? 0.62 : 0.56))),
    color: hairColor,
    matrix: makeTrsMatrix(0, 0.024, -0.026, -0.24, 0, 0),
  });
  headParts.push({
    geo: trackTmp(new THREE.CapsuleGeometry(0.052, 0.20, 4, 8)),
    color: hairColor,
    matrix: makeTrsMatrix(0.01, 0.142, 0.182, 0, 0, Math.PI / 2 - (hairStyle === "sidepart" ? 0.18 : 0.06)),
  });

  if (hairStyle === "bun") {
    headParts.push({ geo: trackTmp(new THREE.SphereGeometry(0.11, 12, 10)), color: hairColor, matrix: makeTrsMatrix(0, 0.265, -0.08) });
    headParts.push({ geo: trackTmp(new THREE.TorusGeometry(0.092, 0.013, 5, 14)), color: "#eab308", matrix: makeTrsMatrix(0, 0.225, -0.08, Math.PI / 2, 0, 0) });
  } else if (hairStyle === "ponytail") {
    headParts.push({ geo: trackTmp(new THREE.CapsuleGeometry(0.068, 0.18, 4, 8)), color: hairColor, matrix: makeTrsMatrix(0, 0.05, -0.26, 0.42, 0, 0) });
  } else if (hairStyle === "twintails") {
    const tGeo = trackTmp(new THREE.CapsuleGeometry(0.062, 0.18, 4, 8));
    headParts.push({ geo: tGeo, color: hairColor, matrix: makeTrsMatrix(-0.23, -0.02, -0.06, 0, 0, 0.24) });
    headParts.push({ geo: tGeo, color: hairColor, matrix: makeTrsMatrix(0.23, -0.02, -0.06, 0, 0, -0.24) });
  } else if (hairStyle === "wavy") {
    const wGeo = trackTmp(new THREE.CapsuleGeometry(0.068, 0.18, 4, 8));
    headParts.push({ geo: wGeo, color: hairColor, matrix: makeTrsMatrix(-0.21, -0.07, 0.02) });
    headParts.push({ geo: wGeo, color: hairColor, matrix: makeTrsMatrix(0.21, -0.07, 0.02) });
  } else if (hairStyle === "spiky" && !hatKind) {
    const sGeo = trackTmp(new THREE.ConeGeometry(0.055, 0.12, 6));
    [-0.09, 0, 0.09].forEach((sx, idx) => {
      headParts.push({ geo: sGeo, color: hairColor, matrix: makeTrsMatrix(sx, 0.26 + (idx === 1 ? 0.02 : 0), 0.02, 0, 0, -sx * 2.2) });
    });
  } else if (hairStyle === "fluffy") {
    const fGeo = trackTmp(new THREE.SphereGeometry(0.095, 10, 8));
    headParts.push({ geo: fGeo, color: hairColor, matrix: makeTrsMatrix(-0.14, 0.17, -0.03) });
    headParts.push({ geo: fGeo, color: hairColor, matrix: makeTrsMatrix(0.14, 0.17, -0.03) });
  }

  // Headgear across all 20 roles + 3 residents merged straight into head!
  if (hatKind === "chef") {
    headParts.push({ geo: pool.chefHatGeo, color: "#f8f7f4" });
  } else if (hatKind === "detective" || hatKind === "pilot" || hatKind === "postman" || hatKind === "courier" || hatKind === "barista") {
    const capCol = hatKind === "pilot" ? "#232833" : primaryCol;
    headParts.push({ geo: trackTmp(new THREE.SphereGeometry(0.27, 16, 10, 0, Math.PI * 2, 0, Math.PI * 0.46)), color: capCol, matrix: makeTrsMatrix(0, 0.068, 0) });
    headParts.push({ geo: trackTmp(new THREE.CylinderGeometry(0.255, 0.265, 0.03, 16)), color: "#232833", matrix: makeTrsMatrix(0, 0.122, 0.075, 0.12, 0, 0, 0.95, 1, 1.18) });
    if (hatKind === "pilot" || hatKind === "postman") {
      headParts.push({ geo: trackTmp(new THREE.OctahedronGeometry(0.036, 0)), color: "#eab308", matrix: makeTrsMatrix(0, 0.20, 0.23) });
    }
  } else if (hatKind === "wizard") {
    headParts.push({ geo: trackTmp(new THREE.CylinderGeometry(0.32, 0.34, 0.025, 16)), color: primaryCol, matrix: makeTrsMatrix(0, 0.18, -0.02, -0.14, 0, 0) });
    headParts.push({ geo: trackTmp(new THREE.ConeGeometry(0.21, 0.44, 14)), color: primaryCol, matrix: makeTrsMatrix(0, 0.38, -0.05, -0.2, 0, 0) });
    headParts.push({ geo: trackTmp(new THREE.TorusGeometry(0.185, 0.02, 6, 14)), color: "#eab308", matrix: makeTrsMatrix(0, 0.21, -0.02, Math.PI / 2 - 0.14, 0, 0) });
  } else if (hatKind === "beret") {
    headParts.push({ geo: trackTmp(new THREE.SphereGeometry(0.25, 14, 10)), color: primaryCol, matrix: makeTrsMatrix(-0.04, 0.23, -0.02, 0, 0, 0.24, 1.08, 0.45, 1.05) });
  } else if (hatKind === "nurse" || hatKind === "maid") {
    headParts.push({ geo: trackTmp(new RoundedBoxGeometry(0.26, 0.10, 0.08, 2, 0.02)), color: "#f8f7f4", matrix: makeTrsMatrix(0, 0.24, 0.03, -0.15, 0, 0) });
    if (hatKind === "nurse") {
      headParts.push({ geo: trackTmp(new THREE.BoxGeometry(0.045, 0.045, 0.02)), color: primaryCol, matrix: makeTrsMatrix(0, 0.24, 0.072) });
    }
  } else if (hatKind === "goggles") {
    const gogGeo = trackTmp(new THREE.CylinderGeometry(0.05, 0.05, 0.04, 12));
    headParts.push({ geo: gogGeo, color: "#eab308", matrix: makeTrsMatrix(-0.075, 0.175, 0.20, Math.PI / 2, 0, 0) });
    headParts.push({ geo: gogGeo, color: "#eab308", matrix: makeTrsMatrix(0.075, 0.175, 0.20, Math.PI / 2, 0, 0) });
  } else if (hatKind === "headphones") {
    headParts.push({ geo: trackTmp(new THREE.TorusGeometry(0.255, 0.020, 6, 18, Math.PI)), color: primaryCol, matrix: makeTrsMatrix(0, 0.05, 0) });
    const cupGeo = trackTmp(new THREE.CylinderGeometry(0.068, 0.068, 0.045, 12));
    headParts.push({ geo: cupGeo, color: "#232833", matrix: makeTrsMatrix(-0.255, 0.01, 0, 0, 0, Math.PI / 2) });
    headParts.push({ geo: cupGeo, color: "#232833", matrix: makeTrsMatrix(0.255, 0.01, 0, 0, 0, Math.PI / 2) });
  } else if (hatKind === "fire" || hatKind === "hardhat") {
    const hCol = hatKind === "hardhat" ? "#facc15" : primaryCol;
    headParts.push({ geo: trackTmp(new THREE.SphereGeometry(0.275, 16, 10, 0, Math.PI * 2, 0, Math.PI * 0.5)), color: hCol, matrix: makeTrsMatrix(0, 0.07, 0) });
    headParts.push({ geo: trackTmp(new THREE.CylinderGeometry(0.29, 0.30, 0.028, 16)), color: hCol, matrix: makeTrsMatrix(0, 0.11, 0) });
  } else if (hatKind === "straw") {
    headParts.push({ geo: trackTmp(new THREE.CylinderGeometry(0.35, 0.36, 0.024, 16)), color: "#e5c583", matrix: makeTrsMatrix(0, 0.16, 0) });
    headParts.push({ geo: trackTmp(new THREE.CylinderGeometry(0.20, 0.22, 0.13, 14)), color: "#e5c583", matrix: makeTrsMatrix(0, 0.23, 0) });
  } else if (hatKind === "headband") {
    headParts.push({ geo: trackTmp(new THREE.TorusGeometry(0.245, 0.022, 6, 18)), color: primaryCol, matrix: makeTrsMatrix(0, 0.11, 0, Math.PI / 2 - 0.18, 0, 0) });
  } else if (hatKind === "bow") {
    const wingGeo = trackTmp(new THREE.SphereGeometry(0.068, 8, 8));
    headParts.push({ geo: wingGeo, color: primaryCol, matrix: makeTrsMatrix(-0.07, 0.25, 0.04, 0, 0, 0, 1.25, 0.72, 0.65) });
    headParts.push({ geo: wingGeo, color: primaryCol, matrix: makeTrsMatrix(0.07, 0.25, 0.04, 0, 0, 0, 1.25, 0.72, 0.65) });
  }

  const headMesh = new THREE.Mesh(bag.geo(mergeColoredGeos(headParts)), pool.charMat);
  headMesh.castShadow = true;
  headMesh.receiveShadow = true;
  head.add(headMesh);

  if (hatKind === "astronaut") {
    head.add(new THREE.Mesh(bag.geo(new THREE.SphereGeometry(0.285, 16, 12)), pool.visorMat));
  }

  for (const tg of tempGeos) tg.dispose();

  // Blinkable glossy eyes + catchlights (1 draw call!)
  const eyesGroup = new THREE.Mesh(pool.eyesWithGlintsGeo, pool.eyesMat);
  head.add(eyesGroup);

  const pickHit = new THREE.Mesh(pool.pickHitGeo, pool.pickHitMat);
  pickHit.position.y = 0.80;
  pickHit.userData = {
    pickType: actor.kind === "resident" ? "resident" : "npc",
    pickId: actor.id,
  };
  freezeStatic(pickHit);
  root.add(pickHit);

  return {
    root,
    pelvis,
    torso,
    head,
    eyesGroup,
    legL,
    legR,
    armL,
    armR,
    heldMug,
    hoverRing,
    hoverRingMat,
    pickHit,
  };
}

// ============================================================================
// 10. Dynamic 「一群一户」 Procedural 3D Room Builder (InstancedMesh Batched!)
// ============================================================================

function buildOfficeRoom(layout, ctxAssets) {
  const { contactShadowTex, warmGlowTex, steamTex, sunbeamTex, wallClock, whiteboardCanvas } = ctxAssets;
  const bag = createDisposableBag();
  const root = new THREE.Group();
  const tc = layout.theme.colors;
  const rng = makeRng(layout.seedHash || 42);
  const pal = getThemeInteriorPalette(layout.themeId, tc);
  const outerPlacement = resolveOuterPlacement(layout);
  const outerWallStyle = getOuterWallStyle(outerPlacement);
  const isNorthExterior = outerWallStyle.north === "exterior";
  const isWestExterior = outerWallStyle.west === "exterior";

  // Per-room procedural textures (disposed cleanly on setLayout)
  const oakTex = makeOakFloorTextures(tc, layout.seedHash || 42, pal);
  bag.tex(oakTex.map);
  bag.tex(oakTex.roughMap);

  const pantryRepX = 1.5;
  const pantryRepY = layout.espressoBar.gh > 8 ? 2.4 : 1.2;
  const pantryTileTex = bag.tex(makeLimestoneTileTexture(tc, layout.seedHash || 109, pal, pantryRepX, pantryRepY));
  const loungeRugTex = bag.tex(makeWovenRugTexture(pal.rugBase, pal.rugInner, pal.rugBorder, null, "calm"));
  const confRugTex = bag.tex(makeWovenRugTexture(pal.meetingFloor, pal.meetingInner, pal.meetingBorder, null, "oval"));
  const signTex = bag.tex(makeStudioSignTexture(layout.groupCode));
  const sprintTex = bag.tex(makeSprintBoardTexture(pal.accent));
  const menuTex = bag.tex(makeCafeMenuTexture(tc.brass || "#d9ae62"));

  // Shared Vertex-Color PBR Buckets (collapse solid-color wood/fabric/ceramic/book/foliage materials into ONLY 3 draw calls!)
  const vcMaterials = {
    satin: bag.mat(new THREE.MeshStandardMaterial({ color: "#ffffff", vertexColors: true, roughness: 0.56, metalness: 0.03 })),
    matte: bag.mat(new THREE.MeshStandardMaterial({ color: "#ffffff", vertexColors: true, roughness: 0.88, metalness: 0.0 })),
    foliage: bag.mat(new THREE.MeshStandardMaterial({ color: "#ffffff", vertexColors: true, roughness: 0.48, metalness: 0.02, side: THREE.DoubleSide })),
  };
  const batcher = createStaticMergedBatcher(bag, vcMaterials);

  const vcTag = (mat, bucket) => {
    mat.userData.vcBucket = bucket;
    return bag.mat(mat);
  };
  const vcCol = (hex, bucket = "satin") => vcTag(new THREE.MeshStandardMaterial({ color: hex }), bucket);

  // Shared interior glass material (meeting room partitions & clean interior glass vessels -> 1 draw call!)
  const sharedGlassMat = bag.mat(new THREE.MeshPhysicalMaterial({
    color: tc.glassTint || "#e2f1ff",
    transparent: true,
    opacity: 0.24,
    roughness: 0.06,
    metalness: 0.04,
    reflectivity: 0.88,
    depthWrite: false,
  }));

  // Shared PBR material bundle for this room (all vcTag entries merge into 3 VC draw calls = 0 extra draw calls!)
  const MAT = {
    vcSatin: vcMaterials.satin,
    vcMatte: vcMaterials.matte,
    oakFloor: bag.mat(new THREE.MeshStandardMaterial({
      map: oakTex.map,
      roughnessMap: oakTex.roughMap,
      roughness: 0.70,
      metalness: 0.02,
    })),
    deskTop: vcCol(pal.deskTop, "satin"),
    deskEdge: vcCol(pal.deskEdge, "satin"),
    walnut: vcCol(pal.walnut, "satin"),
    counterFront: vcCol(pal.counterFront, "satin"),
    counterShade: vcCol(pal.counterShade, "satin"),
    plaster: vcCol(pal.wallPlaster, "matte"),
    baseboard: vcCol(pal.baseboard, "satin"),
    plinthStone: vcCol(tc.plinthFront, "matte"),
    graphite: bag.mat(new THREE.MeshStandardMaterial({ color: tc.glassMullion || "#272d36", roughness: 0.40, metalness: 0.34 })),
    aluminum: bag.mat(new THREE.MeshStandardMaterial({ color: "#cfd6df", roughness: 0.28, metalness: 0.72 })),
    chrome: bag.mat(new THREE.MeshStandardMaterial({ color: "#e2e8f0", roughness: 0.16, metalness: 0.88 })),
    brass: bag.mat(new THREE.MeshStandardMaterial({ color: pal.cornice || tc.brass || "#d4ab5e", roughness: 0.27, metalness: 0.78 })),
    pantryTile: bag.mat(new THREE.MeshStandardMaterial({ map: pantryTileTex, roughness: 0.78, metalness: 0.01 })),
    counterStone: vcCol(pal.counterStone, "satin"),
    matteWhite: vcCol("#ebe6dc", "satin"),
    chairShell: vcCol(pal.chairShell, "satin"),
    chairCushion: vcCol(pal.chairCushion, "matte"),
    drawerBody: vcCol(pal.drawerBody, "satin"),
    paperSheet: vcCol("#f8f4eb", "matte"),
    stickyYellow: vcCol("#f6d365", "matte"),
    stickyCoral: vcCol("#f1998a", "matte"),
    stickyMint: vcCol("#8fd1b0", "matte"),
    stickySky: vcCol("#8cc4e8", "matte"),
    sofaMain: vcCol(pal.sofaMain, "matte"),
    sofaShade: vcCol(pal.sofaShade, "matte"),
    throwBlanket: vcCol(pal.throwBlanket, "matte"),
    pillowA: vcCol(pal.pillowA, "matte"),
    pillowB: vcCol(pal.pillowB, "matte"),
    pillowSlate: vcCol(pal.pillowC, "matte"),
    accentMat: vcCol(pal.accent, "satin"),
    ceramicCream: vcCol("#eee7db", "satin"),
    ceramicSage: vcCol("#5b826a", "satin"),
    terracottaPot: vcCol("#b55c3c", "matte"),
    matteStonePot: vcCol("#827c73", "matte"),
    wicker: vcCol("#ab8350", "matte"),
    potRim: vcCol(pal.potRim, "matte"),
    soil: vcCol("#3d2d22", "matte"),
    coffeeBean: vcCol("#361f14", "satin"),
    syrupAmber: vcCol("#9c5624", "satin"),
    syrupCaramel: vcCol("#c4843d", "satin"),
    syrupMatcha: vcCol("#537d4b", "satin"),
    pastryGold: vcCol("#d28e42", "matte"),
    pastryChoc: vcCol("#593424", "matte"),
    pastryBerry: vcCol("#d47380", "satin"),
    screenDark: vcCol("#1c273a", "satin"),
    ledGreen: vcCol("#34c77b", "satin"),
    leafDeep: vcTag(new THREE.MeshStandardMaterial({ color: "#32613e", roughness: 0.48, metalness: 0.02, side: THREE.DoubleSide }), "foliage"),
    leafMid: vcTag(new THREE.MeshStandardMaterial({ color: "#477c51", roughness: 0.46, metalness: 0.02, side: THREE.DoubleSide }), "foliage"),
    leafOlive: vcTag(new THREE.MeshStandardMaterial({ color: "#61835a", roughness: 0.54, metalness: 0.02, side: THREE.DoubleSide }), "foliage"),
    bambooStalk: vcCol("#55854a", "satin"),
    deskMats: pal.deskMats.map((h) => vcCol(h, "matte")),
    mugs: pal.mugs.map((h) => vcCol(h, "satin")),
    books: pal.books.map((h) => vcCol(h, "matte")),
    contactShadow: bag.mat(new THREE.MeshBasicMaterial({
      map: contactShadowTex,
      transparent: true,
      opacity: 0.68,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    })),
    partitionGlass: sharedGlassMat,
    interiorBoundaryGlass: bag.mat(new THREE.MeshPhysicalMaterial({
      color: "#e2e8f0",
      transparent: true,
      opacity: 0.34,
      roughness: 0.44,
      metalness: 0.03,
      reflectivity: 0.45,
      depthWrite: false,
    })),
    interiorMullion: vcCol("#59606c", "satin"),
    frostedBand: bag.mat(new THREE.MeshStandardMaterial({
      color: "#e6eef5",
      transparent: true,
      opacity: 0.46,
      roughness: 0.78,
      depthWrite: false,
    })),
  };

  // Pre-merged multi-part ergonomic chair upper geometries:
  //   - Single vertex-colored `chairUpperFullVCGeo` renders ALL 12 swiveling workstation chairs in 1 SINGLE DRAW CALL!
  const tmpChairSeat = new RoundedBoxGeometry(0.48, 0.07, 0.46, 1, 0.028);
  const tmpChairCush = new RoundedBoxGeometry(0.42, 0.034, 0.40, 1, 0.015);
  const tmpChairSpine = new RoundedBoxGeometry(0.10, 0.38, 0.05, 1, 0.018);
  const tmpChairBack = new RoundedBoxGeometry(0.42, 0.40, 0.06, 1, 0.025);
  const tmpChairBackPad = new RoundedBoxGeometry(0.35, 0.30, 0.022, 1, 0.012);
  const tmpChairArm = new RoundedBoxGeometry(0.048, 0.036, 0.28, 1, 0.012);
  const tmpChairSup = new THREE.CylinderGeometry(0.014, 0.014, 0.19, 6);

  const chairUpperFullVCGeo = bag.geo(mergeColoredGeos([
    { geo: tmpChairSeat, color: pal.chairShell },
    { geo: tmpChairBack, color: pal.chairShell, matrix: makeTrsMatrix(0, 0.39, -0.23, -0.10, 0, 0) },
    { geo: tmpChairBackPad, color: pal.chairCushion, matrix: makeTrsMatrix(0, 0.40, -0.20, -0.10, 0, 0) },
    { geo: tmpChairArm, color: tc.glassMullion || "#2e3540", matrix: makeTrsMatrix(-0.24, 0.19, -0.02) },
    { geo: tmpChairArm, color: tc.glassMullion || "#2e3540", matrix: makeTrsMatrix(0.24, 0.19, -0.02) },
    { geo: tmpChairCush, color: pal.chairCushion, matrix: makeTrsMatrix(0, 0.04, 0) },
    { geo: tmpChairSpine, color: "#9aa5b4", matrix: makeTrsMatrix(0, 0.22, -0.22, -0.14, 0, 0) },
    { geo: tmpChairSup, color: "#9aa5b4", matrix: makeTrsMatrix(-0.24, 0.095, -0.06) },
    { geo: tmpChairSup, color: "#9aa5b4", matrix: makeTrsMatrix(0.24, 0.095, -0.06) },
  ]));
  const chairUpperWhiteGeo = bag.geo(mergeNormalizedGeos([
    { geo: tmpChairSeat },
    { geo: tmpChairBack, matrix: makeTrsMatrix(0, 0.39, -0.23, -0.10, 0, 0) },
    { geo: tmpChairArm, matrix: makeTrsMatrix(-0.24, 0.19, -0.02) },
    { geo: tmpChairArm, matrix: makeTrsMatrix(0.24, 0.19, -0.02) },
  ]));
  const chairUpperAlumGeo = bag.geo(mergeNormalizedGeos([
    { geo: tmpChairSpine, matrix: makeTrsMatrix(0, 0.22, -0.22, -0.14, 0, 0) },
    { geo: tmpChairSup, matrix: makeTrsMatrix(-0.24, 0.095, -0.06) },
    { geo: tmpChairSup, matrix: makeTrsMatrix(0.24, 0.095, -0.06) },
  ]));
  const chairCushionShiftedGeo = bag.geo(mergeNormalizedGeos([
    { geo: tmpChairCush, matrix: makeTrsMatrix(0, 0.04, 0) },
    { geo: tmpChairBackPad, matrix: makeTrsMatrix(0, 0.40, -0.20, -0.10, 0, 0) },
  ]));
  [tmpChairSeat, tmpChairCush, tmpChairSpine, tmpChairBack, tmpChairBackPad, tmpChairArm, tmpChairSup].forEach((g) => g.dispose());

  // Shared unit primitives for aggressive static batching!
  const GEO = {
    unitBox: bag.geo(new THREE.BoxGeometry(1, 1, 1)),
    unitPlane: bag.geo(new THREE.PlaneGeometry(1, 1)),
    unitCyl: bag.geo(new THREE.CylinderGeometry(0.5, 0.5, 1, 10)),
    taperLeg: bag.geo(new THREE.CylinderGeometry(0.024, 0.017, 1, 8)),
    ribCyl: bag.geo(new THREE.CylinderGeometry(0.030, 0.030, 0.88, 7)),
    slatBox: bag.geo(new RoundedBoxGeometry(0.08, 3.25, 0.045, 1, 0.014)),
    cupCyl: bag.geo(new THREE.CylinderGeometry(0.045, 0.039, 0.092, 10)),
    wheelCyl: bag.geo(new THREE.CylinderGeometry(0.027, 0.027, 0.022, 8)),
    chairStarArm: bag.geo(new THREE.BoxGeometry(0.27, 0.028, 0.038)),
    chairHub: bag.geo(new THREE.CylinderGeometry(0.05, 0.065, 0.085, 10)),
    chairStem: bag.geo(new THREE.CylinderGeometry(0.032, 0.038, 0.32, 10)),
    chairUpperFullVC: chairUpperFullVCGeo,
    chairUpperWhite: chairUpperWhiteGeo,
    chairUpperAlum: chairUpperAlumGeo,
    chairCushion: chairCushionShiftedGeo,
    monsteraLeaf: bag.geo(createLeafShapeGeometry(0.86, false)),
    fiddleLeaf: bag.geo(createLeafShapeGeometry(0.58, false)),
    oliveLeaf: bag.geo(createLeafShapeGeometry(0.42, true)),
  };

  // STRICT LIGHT BUDGET: at most 3 non-shadow practical PointLights in the entire room!
  //   1) barLight (Espresso bar warm golden glow)
  //   2) confLight (Strategy room / Lounge warm pool)
  //   3) deskClusterLight (Moves softly over active occupied desk cluster!)
  const practicalLights = {
    barLight: null,
    barPendantGlobes: [],
    barPendantHalos: [],
    barHaloSprites: [],
    barPoolMesh: null,
    barPoolMat: null,
    deskLamps: [], // { idx, occupied, worldPos, intensity }
    deskBulbInst: null,
    deskConeInst: null,
    deskPoolInst: null,
    deskClusterLight: null,
    confLight: null,
    confBarMat: null,
    floorLampShadeMat: null,
    floorHaloSprite: null,
    floorHaloMat: null,
    floorPoolMesh: null,
    floorPoolMat: null,
    signMat: null,
    whiteboardMat: null,
    trophyLedMat: null,
    trophyGlowMat: null,
    trophyGlowMesh: null,
    bedLampShadeMat: null,
    bedLampHaloMat: null,
    bedLampHaloSprites: [],
    bedLampPoolMat: null,
    bedLampPoolInst: null,
  };

  const workstations = new Map();
  const bedroomBeds = new Map();
  let bedDuvetInst = null;
  const interactivePickables = [];
  const zoneHighlights = new Map();
  const sunBeamMats = [];
  let sunBeamInst = null;
  let floorSunInst = null;
  let floorSunMat = null;
  const exteriorRefs = {
    view: layout.exteriorView,
    vistaMat: null,
    vistaMesh: null,
    plantSwayBuckets: [],
  };
  const holoRefs = { group: null, ring: null, mats: [], baseY: 1.14 };
  const espressoSteamOrigin = new THREE.Vector3(4.5, 1.48, -2.5);
  const trophyAnchors = [];

  // Pantry matte limestone tile zone bounds so contact shadows lift cleanly above inlay (`y = 0.005`)
  const ebZoneC = rectCenter3D(layout.espressoBar);
  const pantryW = Math.min(FLOOR_WIDTH_3D - 0.8, layout.espressoBar.gw * 0.5 - 0.08);
  const pantryD = Math.min(FLOOR_DEPTH_3D - 0.8, layout.espressoBar.gh * 0.6 - 0.10);
  const pantryBounds = {
    x0: ebZoneC.x - pantryW * 0.5,
    x1: ebZoneC.x + pantryW * 0.5,
    z0: ebZoneC.z - pantryD * 0.5,
    z1: ebZoneC.z + pantryD * 0.5,
  };

  const bdZone = layout.bedroom || null;
  const isAnnex = Boolean(bdZone?.isAnnex && bdZone.wingSide === "east");
  const bdOuter = bdZone?.outerRect || bdZone;
  const bdZoneC = bdOuter ? rectCenter3D(bdOuter) : null;
  const bedroomW = bdOuter
    ? (isAnnex ? bdOuter.gw * 0.5 - 0.09 : Math.min(FLOOR_WIDTH_3D - 0.8, bdOuter.gw * 0.5 - 0.14))
    : 0;
  const bedroomD = bdOuter
    ? (isAnnex ? bdOuter.gh * 0.6 - 0.30 : Math.min(FLOOR_DEPTH_3D - 0.8, bdOuter.gh * 0.6 - 0.14))
    : 0;
  const annexRect3D = isAnnex
    ? (() => {
        const p0 = floorGridTo3D(bdOuter.gx, bdOuter.gy);
        const p1 = floorGridTo3D(bdOuter.gx + bdOuter.gw, bdOuter.gy + bdOuter.gh);
        return { x0: p0.x, x1: p1.x, z0: p0.z, z1: p1.z, w: p1.x - p0.x, d: p1.z - p0.z, cx: (p0.x + p1.x) * 0.5, cz: (p0.z + p1.z) * 0.5 };
      })()
    : null;
  const bedroomBounds = bdZoneC
    ? (isAnnex && annexRect3D
        ? {
            x0: annexRect3D.x0,
            x1: annexRect3D.x1 - 0.08,
            z0: annexRect3D.z0 + 0.18,
            z1: annexRect3D.z1 - 0.12,
          }
        : {
            x0: bdZoneC.x - bedroomW * 0.5,
            x1: bdZoneC.x + bedroomW * 0.5,
            z0: bdZoneC.z - bedroomD * 0.5,
            z1: bdZoneC.z + bedroomD * 0.5,
          })
    : null;

  function addBatchedShadow(x, z, rx, rz, y = 0.009) {
    let sy = y;
    if (y > 0 && x >= pantryBounds.x0 - rx && x <= pantryBounds.x1 + rx && z >= pantryBounds.z0 - rz && z <= pantryBounds.z1 + rz) {
      sy = Math.max(y, 0.012);
    } else if (
      bedroomBounds &&
      y > 0 &&
      x >= bedroomBounds.x0 - rx &&
      x <= bedroomBounds.x1 + rx &&
      z >= bedroomBounds.z0 - rz &&
      z <= bedroomBounds.z1 + rz
    ) {
      sy = Math.max(y, 0.012);
    }
    batcher.addTRS(GEO.unitPlane, MAT.contactShadow, x, sy, z, -Math.PI / 2, 0, 0, rx * 2, rz * 2, 1, false, false);
  }

  // --- A. Flush Active Oak Floor Slab & Pantry Limestone Tile Inlay (Continuous Floorplate — Zero Floating Plinth!) ---
  const buildMergedPlinthGeo = (mainGeo, mainPos, annexGeo, annexPos) => {
    if (!annexGeo) return bag.geo(mainGeo);
    const merged = mergeNormalizedGeos([
      { geo: mainGeo, matrix: makeTrsMatrix(mainPos[0], mainPos[1], mainPos[2], 0, 0, 0, 1, 1, 1) },
      { geo: annexGeo, matrix: makeTrsMatrix(annexPos[0], annexPos[1], annexPos[2], 0, 0, 0, 1, 1, 1) },
    ]);
    mainGeo.dispose();
    annexGeo.dispose();
    return bag.geo(merged);
  };

  // Flat-edged flush slab so the active floor meets the outer continuous floorplate with zero bevel gutter!
  const mainSlabGeo = new THREE.BoxGeometry(FLOOR_WIDTH_3D, 0.24, FLOOR_DEPTH_3D);
  const annexSlabGeo = annexRect3D
    ? new THREE.BoxGeometry(annexRect3D.w + 0.14, 0.24, annexRect3D.d - 0.002)
    : null;
  const floorSlab = freezeStatic(new THREE.Mesh(
    buildMergedPlinthGeo(
      mainSlabGeo,
      [0, -0.12, 0],
      annexSlabGeo,
      annexRect3D ? [annexRect3D.cx - 0.07, -0.1208, annexRect3D.cz] : null,
    ),
    MAT.oakFloor,
  ));
  if (!annexSlabGeo) floorSlab.position.set(0, -0.12, 0);
  floorSlab.receiveShadow = true;
  floorSlab.updateMatrix();
  root.add(floorSlab);

  // Calm large-format matte limestone pantry floor inlay framed with one clean brushed-brass perimeter trim!
  {
    batcher.addTRS(GEO.unitBox, MAT.pantryTile, ebZoneC.x, 0.0025, ebZoneC.z, 0, 0, 0, pantryW, 0.005, pantryD, false, true);
    const trimT = 0.032;
    const trimH = 0.007;
    batcher.addTRS(GEO.unitBox, MAT.brass, ebZoneC.x, 0.0038, pantryBounds.z0, 0, 0, 0, pantryW + trimT, trimH, trimT, false, false);
    batcher.addTRS(GEO.unitBox, MAT.brass, ebZoneC.x, 0.0038, pantryBounds.z1, 0, 0, 0, pantryW + trimT, trimH, trimT, false, false);
    batcher.addTRS(GEO.unitBox, MAT.brass, pantryBounds.x0, 0.0038, ebZoneC.z, 0, 0, 0, trimT, trimH, pantryD + trimT, false, false);
    batcher.addTRS(GEO.unitBox, MAT.brass, pantryBounds.x1, 0.0038, ebZoneC.z, 0, 0, 0, trimT, trimH, pantryD + trimT, false, false);
  }

  // --- B. West Wall: A+B Hybrid (Exterior Curtain Wall in `nw_corner` OR Interior Frameless Glass Corridor Partition!) ---
  {
    const wx = -FLOOR_HALF_W + 0.06;
    const bayZs = [-FLOOR_HALF_D + 0.12, -2.55, 0, 2.55, FLOOR_HALF_D - 0.12];
    if (isWestExterior) {
      batcher.addTRS(GEO.unitBox, MAT.plaster, wx, 0.34, 0, 0, 0, 0, 0.26, 0.68, FLOOR_DEPTH_3D, true, true);
      // Crisp interior baseboard + subtle floor crease shadow
      batcher.addTRS(GEO.unitBox, MAT.baseboard, wx + 0.145, 0.055, 0, 0, 0, 0, 0.032, 0.11, FLOOR_DEPTH_3D - 0.04, false, true);
      batcher.addTRS(GEO.unitBox, MAT.deskEdge, wx + 0.142, 0.655, 0, 0, 0, 0, 0.04, 0.028, FLOOR_DEPTH_3D - 0.08, false, false);
      batcher.addTRS(GEO.unitBox, MAT.deskTop, wx + 0.05, 0.70, 0, 0, 0, 0, 0.38, 0.07, FLOOR_DEPTH_3D - 0.06, true, true);
      batcher.addTRS(GEO.unitBox, MAT.plaster, wx, WALL_H - 0.14, 0, 0, 0, 0, 0.30, 0.28, FLOOR_DEPTH_3D + 0.04, true, true);
      // Slim brushed-brass interior cornice reveal along top fascia
      batcher.addTRS(GEO.unitBox, MAT.brass, wx + 0.155, WALL_H - 0.27, 0, 0, 0, 0, 0.026, 0.032, FLOOR_DEPTH_3D - 0.02, false, false);
      // Clear architectural curtain-wall glazing revealing real 3D West sky-terrace & exterior world
      batcher.addTRS(GEO.unitBox, MAT.partitionGlass, wx, 2.34, 0, 0, 0, 0, 0.032, 3.24, FLOOR_DEPTH_3D - 0.24, false, false);

      bayZs.forEach((z, idx) => {
        const isEnd = idx === 0 || idx === bayZs.length - 1;
        batcher.addTRS(
          GEO.unitBox,
          isEnd ? MAT.plaster : MAT.graphite,
          wx, (WALL_H - 0.12) * 0.5, z, 0, 0, 0,
          isEnd ? 0.30 : 0.11, WALL_H - 0.12, isEnd ? 0.30 : 0.10,
          true, true,
        );
      });
      batcher.addTRS(GEO.unitBox, MAT.graphite, wx, 3.08, 0, 0, 0, 0, 0.09, 0.07, FLOOR_DEPTH_3D - 0.24, true, false);

      // Subtle curated windowsill mini vignettes (tiny terracotta bud pots + leaning mini book resting on deep oak sill!)
      [
        { z: -3.55, kind: "pot", mat: MAT.terracottaPot },
        { z: -1.15, kind: "books" },
        { z: 1.45, kind: "pot", mat: MAT.ceramicSage },
        { z: 3.45, kind: "vase" },
      ].forEach((sItem) => {
        const sx = wx + 0.12;
        if (sItem.kind === "pot") {
          batcher.addTRS(GEO.cupCyl, sItem.mat, sx, 0.778, sItem.z, 0, 0, 0, 0.95, 0.85, 0.95, false, false);
          batcher.addTRS(GEO.unitCyl, MAT.leafMid, sx, 0.835, sItem.z, 0, 0, 0, 0.10, 0.055, 0.10, false, false);
        } else if (sItem.kind === "books") {
          batcher.addTRS(GEO.unitBox, MAT.books[0], sx, 0.748, sItem.z, 0, 0.12, 0, 0.14, 0.024, 0.20, false, false);
          batcher.addTRS(GEO.unitBox, MAT.books[2], sx, 0.770, sItem.z + 0.01, 0, -0.08, 0, 0.12, 0.020, 0.17, false, false);
        } else {
          batcher.addTRS(GEO.unitCyl, MAT.ceramicCream, sx, 0.785, sItem.z, 0, 0, 0, 0.068, 0.10, 0.068, false, false);
          batcher.addTRS(GEO.unitCyl, MAT.leafOlive, sx, 0.865, sItem.z, 0.12, 0, -0.10, 0.012, 0.11, 0.012, false, false);
        }
      });
    } else {
      // Interior smoked-frosted studio glass corridor partition (softly recesses outer West wing behind real glass!)
      const partH = 3.12;
      batcher.addTRS(GEO.unitBox, MAT.plaster, wx, 0.11, 0, 0, 0, 0, 0.16, 0.22, FLOOR_DEPTH_3D, true, true);
      batcher.addTRS(GEO.unitBox, MAT.baseboard, wx + 0.09, 0.055, 0, 0, 0, 0, 0.028, 0.11, FLOOR_DEPTH_3D - 0.04, false, true);
      batcher.addTRS(GEO.unitBox, MAT.deskTop, wx, 0.23, 0, 0, 0, 0, 0.20, 0.036, FLOOR_DEPTH_3D, true, true);
      batcher.addTRS(GEO.unitBox, MAT.interiorMullion, wx, partH, 0, 0, 0, 0, 0.075, 0.06, FLOOR_DEPTH_3D - 0.12, true, false);
      batcher.addTRS(GEO.unitBox, MAT.plaster, wx, WALL_H - 0.12, 0, 0, 0, 0, 0.26, 0.24, FLOOR_DEPTH_3D + 0.04, true, true);
      batcher.addTRS(GEO.unitBox, MAT.brass, wx + 0.135, WALL_H - 0.24, 0, 0, 0, 0, 0.024, 0.028, FLOOR_DEPTH_3D - 0.04, false, false);
      batcher.addTRS(GEO.unitBox, MAT.interiorBoundaryGlass, wx, 1.68, 0, 0, 0, 0, 0.028, partH - 0.28, FLOOR_DEPTH_3D - 0.24, false, false);
      batcher.addTRS(GEO.unitBox, MAT.frostedBand, wx, 1.32, 0, 0, 0, 0, 0.032, 0.48, FLOOR_DEPTH_3D - 0.26, false, false);
      bayZs.forEach((z, idx) => {
        const isEnd = idx === 0 || idx === bayZs.length - 1;
        batcher.addTRS(
          GEO.unitBox,
          isEnd ? MAT.plaster : MAT.interiorMullion,
          wx, isEnd ? (WALL_H - 0.12) * 0.5 : partH * 0.5, z, 0, 0, 0,
          isEnd ? 0.26 : 0.065, isEnd ? WALL_H - 0.12 : partH, isEnd ? 0.26 : 0.065,
          true, true,
        );
      });
    }
  }

  // --- C. North Glass Curtain Wall + Solid Accent Plaster & Acoustic Slat Wall ---
  const ebNorthWall = layout.espressoBar.credenza.gy <= 6;
  const solidSpan = ebNorthWall
    ? {
        xMin: floorGridTo3D(layout.espressoBar.gx, 5).x - 0.15,
        xMax: floorGridTo3D(layout.espressoBar.gx + layout.espressoBar.gw, 5).x + 0.35,
      }
    : { xMin: -2.35, xMax: 2.35 };
  solidSpan.xMin = clamp(solidSpan.xMin, -FLOOR_HALF_W + 0.2, FLOOR_HALF_W - 2.6);
  solidSpan.xMax = clamp(solidSpan.xMax, solidSpan.xMin + 2.4, FLOOR_HALF_W);
  const northGlassSegments = [];

  {
    const nz = -FLOOR_HALF_D + 0.06;
    batcher.addTRS(GEO.unitBox, MAT.plaster, 0, WALL_H - 0.14, nz, 0, 0, 0, FLOOR_WIDTH_3D + 0.04, 0.28, 0.30, true, true);
    // Crisp continuous brushed-brass cornice reveal along North wall header
    batcher.addTRS(GEO.unitBox, MAT.brass, 0, WALL_H - 0.27, nz + 0.155, 0, 0, 0, FLOOR_WIDTH_3D - 0.04, 0.032, 0.026, false, false);

    // East-wing Bedroom Annex north exterior wall extension + cozy 3-tile window (`win_bedroom_north`, +0 DC!)
    if (annexRect3D && bdZone) {
      const aXStart = FLOOR_HALF_W - 0.08; // butts flush behind main NE mullion (no crack!)
      const aXEnd = annexRect3D.x1;
      const aSpanW = aXEnd - aXStart;
      const bodyH = WALL_H - 0.28;
      // Continuous roofline header & brushed-brass cornice reveal flush with main north wall (seamless into east wing!)
      batcher.addTRS(GEO.unitBox, MAT.plaster, (FLOOR_HALF_W + 0.02 + aXEnd + 0.02) * 0.5, WALL_H - 0.14, nz, 0, 0, 0, aXEnd - FLOOR_HALF_W, 0.28, 0.30, true, true);
      batcher.addTRS(GEO.unitBox, MAT.brass, (FLOOR_HALF_W - 0.02 + aXEnd - 0.02) * 0.5, WALL_H - 0.27, nz + 0.155, 0, 0, 0, aXEnd - FLOOR_HALF_W, 0.032, 0.026, false, false);
      // Baseboard across annex north interior face
      batcher.addTRS(GEO.unitBox, MAT.baseboard, (FLOOR_HALF_W + aXEnd - 0.04) * 0.5, 0.055, nz + 0.145, 0, 0, 0, aXEnd - FLOOR_HALF_W - 0.04, 0.11, 0.032, false, true);

      const bw = bdZone.window;
      if (bw && bw.side === "north" && bw.length > 0) {
        const winX0 = floorGridTo3D(bw.gx, bw.gy).x;
        const winX1 = floorGridTo3D(bw.gx + bw.length, bw.gy).x;
        const winLen = Math.max(0.5, winX1 - winX0);
        const winCx = (winX0 + winX1) * 0.5;
        const winY0 = 0.88;
        const winY1 = 3.04;
        const winH = winY1 - winY0;
        const winCy = (winY0 + winY1) * 0.5;

        // Solid plaster spans left & right of bedroom window
        if (winX0 - aXStart > 0.06) {
          batcher.addTRS(GEO.unitBox, MAT.plaster, (aXStart + winX0) * 0.5, bodyH * 0.5, nz, 0, 0, 0, winX0 - aXStart, bodyH, 0.26, true, true);
        }
        if (aXEnd - winX1 > 0.06) {
          batcher.addTRS(GEO.unitBox, MAT.plaster, (winX1 + aXEnd) * 0.5, bodyH * 0.5, nz, 0, 0, 0, aXEnd - winX1, bodyH, 0.26, true, true);
        }
        // Lower plaster apron below sill & upper plaster lintel between window head and cornice header
        batcher.addTRS(GEO.unitBox, MAT.plaster, winCx, winY0 * 0.5, nz, 0, 0, 0, winLen, winY0, 0.26, true, true);
        const lintelH = Math.max(0.10, bodyH - winY1);
        batcher.addTRS(GEO.unitBox, MAT.plaster, winCx, winY1 + lintelH * 0.5, nz, 0, 0, 0, winLen, lintelH, 0.26, true, true);

        // Warm oak recessed windowsill + shadow lip
        batcher.addTRS(GEO.unitBox, MAT.deskEdge, winCx, winY0 - 0.015, nz + 0.142, 0, 0, 0, winLen + 0.06, 0.028, 0.04, false, false);
        batcher.addTRS(GEO.unitBox, MAT.deskTop, winCx, winY0 + 0.022, nz + 0.06, 0, 0, 0, winLen + 0.12, 0.064, 0.36, true, true);

        // Slim graphite perimeter window frame + interior mullions (`bw.mullions` -> 1 center mullion) + upper transom bar
        batcher.addTRS(GEO.unitBox, MAT.graphite, winX0 + 0.032, winCy, nz, 0, 0, 0, 0.064, winH, 0.12, true, false);
        batcher.addTRS(GEO.unitBox, MAT.graphite, winX1 - 0.032, winCy, nz, 0, 0, 0, 0.064, winH, 0.12, true, false);
        batcher.addTRS(GEO.unitBox, MAT.graphite, winCx, winY1 - 0.030, nz, 0, 0, 0, winLen, 0.060, 0.12, true, false);
        batcher.addTRS(GEO.unitBox, MAT.graphite, winCx, winY0 + 0.068, nz, 0, 0, 0, winLen, 0.044, 0.10, false, false);
        const mCount = Math.max(0, Math.floor(bw.mullions ?? 1));
        for (let mi = 1; mi <= mCount; mi++) {
          const mx = lerp(winX0, winX1, mi / (mCount + 1));
          batcher.addTRS(GEO.unitBox, MAT.graphite, mx, winCy, nz, 0, 0, 0, 0.052, winH, 0.095, true, false);
        }
        batcher.addTRS(GEO.unitBox, MAT.graphite, winCx, 2.48, nz, 0, 0, 0, winLen - 0.06, 0.038, 0.075, false, false);
        // Clear exterior glazing or soft frosted interior corridor glazing for bedroom window
        batcher.addTRS(GEO.unitBox, isNorthExterior ? MAT.partitionGlass : MAT.frostedBand, winCx, winCy, nz, 0, 0, 0, winLen - 0.08, winH - 0.08, 0.028, false, false);

        // Cozy windowsill vignette: miniature terracotta succulent & stacked bedtime book
        const sillTopY = winY0 + 0.054;
        batcher.addTRS(GEO.unitCyl, vcCol("#c97e5d", "matte"), winX0 + 0.25, sillTopY + 0.042, nz + 0.12, 0, 0, 0, 0.076, 0.084, 0.076, false, false);
        batcher.addTRS(GEO.unitCyl, MAT.leafMid, winX0 + 0.25, sillTopY + 0.105, nz + 0.12, 0, 0, 0, 0.098, 0.065, 0.098, false, false);
        batcher.addTRS(GEO.unitBox, MAT.books[1 % MAT.books.length], winX1 - 0.25, sillTopY + 0.013, nz + 0.12, 0, -0.18, 0, 0.15, 0.026, 0.11, false, false);
        batcher.addTRS(GEO.unitBox, MAT.books[3 % MAT.books.length], winX1 - 0.26, sillTopY + 0.036, nz + 0.12, 0, 0.10, 0, 0.13, 0.020, 0.095, false, false);

        // Dainty tied-back sheer curtains framing bedroom window (keeps >84% of animated vista completely open!)
        const sheerMat = vcCol(bdZone.palette?.curtain || "#f4ede2", "matte");
        const tieMat = vcCol(bdZone.palette?.wallAccent || "#c9aa80", "satin");
        const wRodY = winY1 + 0.14;
        const wRodZ = nz + 0.165;
        batcher.addTRS(GEO.unitCyl, MAT.brass, winCx, wRodY, wRodZ, 0, 0, Math.PI / 2, 0.015, winLen + 0.44, 0.015, false, false);
        [-1, 1].forEach((side) => {
          const anchorX = side < 0 ? winX0 - 0.04 : winX1 + 0.04;
          batcher.addTRS(GEO.unitCyl, MAT.brass, winCx + side * (winLen * 0.5 + 0.225), wRodY, wRodZ, 0, 0, 0, 0.028, 0.028, 0.028, false, false);
          for (let pi = 0; pi < 3; pi++) {
            const px = anchorX - side * (pi * 0.040);
            batcher.addTRS(GEO.unitCyl, sheerMat, px, wRodY - 0.62, wRodZ + (pi % 2) * 0.010, 0, 0, side * pi * 0.022, 0.044, 1.22, 0.032, false, false);
            batcher.addTRS(GEO.unitCyl, sheerMat, px + side * 0.018, winY0 + 0.42, wRodZ + ((pi + 1) % 2) * 0.010, 0, 0, -side * (0.045 + pi * 0.018), 0.042, 1.04, 0.030, false, false);
          }
          batcher.addTRS(GEO.unitBox, tieMat, anchorX - side * 0.025, winY0 + 0.96, wRodZ + 0.008, 0, 0, side * 0.12, 0.14, 0.032, 0.052, false, false);
        });
      } else {
        batcher.addTRS(GEO.unitBox, MAT.plaster, (aXStart + aXEnd) * 0.5, bodyH * 0.5, nz, 0, 0, 0, aSpanW, bodyH, 0.26, true, true);
      }
    }

    if (solidSpan.xMin > -FLOOR_HALF_W + 0.45) northGlassSegments.push([-FLOOR_HALF_W + 0.12, solidSpan.xMin]);
    if (solidSpan.xMax < FLOOR_HALF_W - 0.45) northGlassSegments.push([solidSpan.xMax, FLOOR_HALF_W - 0.12]);

    for (const [x0, x1] of northGlassSegments) {
      const len = x1 - x0;
      const cx = (x0 + x1) * 0.5;
      if (isNorthExterior) {
        batcher.addTRS(GEO.unitBox, MAT.plaster, cx, 0.34, nz, 0, 0, 0, len, 0.68, 0.26, true, true);
        batcher.addTRS(GEO.unitBox, MAT.baseboard, cx, 0.055, nz + 0.145, 0, 0, 0, len, 0.11, 0.032, false, true);
        batcher.addTRS(GEO.unitBox, MAT.deskEdge, cx, 0.655, nz + 0.142, 0, 0, 0, len - 0.06, 0.028, 0.04, false, false);
        batcher.addTRS(GEO.unitBox, MAT.deskTop, cx, 0.70, nz + 0.06, 0, 0, 0, len - 0.08, 0.07, 0.38, true, true);
        batcher.addTRS(GEO.unitBox, MAT.partitionGlass, cx, 2.34, nz, 0, 0, 0, len - 0.08, 3.24, 0.032, false, false);
        const mullions = Math.max(2, Math.round(len / 2.6));
        for (let i = 0; i <= mullions; i++) {
          const mx = lerp(x0, x1, i / mullions);
          batcher.addTRS(GEO.unitBox, MAT.graphite, mx, (WALL_H - 0.12) * 0.5, nz, 0, 0, 0, 0.10, WALL_H - 0.12, 0.12, true, false);
        }
        batcher.addTRS(GEO.unitBox, MAT.graphite, cx, 3.08, nz, 0, 0, 0, len, 0.07, 0.09, true, false);
      } else {
        // Interior smoked-frosted studio glass corridor partition (softly recesses outer North wing behind real glass!)
        const partH = 3.12;
        batcher.addTRS(GEO.unitBox, MAT.plaster, cx, 0.11, nz, 0, 0, 0, len, 0.22, 0.16, true, true);
        batcher.addTRS(GEO.unitBox, MAT.baseboard, cx, 0.055, nz + 0.09, 0, 0, 0, len, 0.11, 0.028, false, true);
        batcher.addTRS(GEO.unitBox, MAT.deskTop, cx, 0.23, nz, 0, 0, 0, len, 0.036, 0.20, true, true);
        batcher.addTRS(GEO.unitBox, MAT.interiorMullion, cx, partH, nz, 0, 0, 0, len, 0.06, 0.075, true, false);
        batcher.addTRS(GEO.unitBox, MAT.interiorBoundaryGlass, cx, 1.68, nz, 0, 0, 0, len - 0.06, partH - 0.28, 0.028, false, false);
        batcher.addTRS(GEO.unitBox, MAT.frostedBand, cx, 1.32, nz, 0, 0, 0, len - 0.08, 0.48, 0.032, false, false);
        const mullions = Math.max(2, Math.round(len / 2.6));
        for (let i = 0; i <= mullions; i++) {
          const mx = lerp(x0, x1, i / mullions);
          batcher.addTRS(GEO.unitBox, MAT.interiorMullion, mx, partH * 0.5, nz, 0, 0, 0, 0.065, partH, 0.065, true, false);
        }
      }
    }

    const solidW = solidSpan.xMax - solidSpan.xMin;
    const solidCx = (solidSpan.xMin + solidSpan.xMax) * 0.5;
    batcher.addTRS(GEO.unitBox, MAT.plaster, solidCx, WALL_H * 0.5, nz, 0, 0, 0, solidW, WALL_H, 0.26, true, true);
    batcher.addTRS(GEO.unitBox, MAT.baseboard, solidCx, 0.055, nz + 0.145, 0, 0, 0, solidW, 0.11, 0.032, false, true);
    // Subtle dark acoustic felt backing behind the pale-oak vertical slats for crisp groove depth!
    const slatCount = Math.min(14, Math.max(8, Math.floor((solidW * 0.42) / 0.15)));
    const slatStartX = solidSpan.xMin + 0.22;
    const slatSpanW = (slatCount - 1) * 0.15 + 0.12;
    const slatMidX = slatStartX + (slatCount - 1) * 0.075;
    batcher.addTRS(GEO.unitBox, MAT.walnut, slatMidX, 2.36, nz + 0.132, 0, 0, 0, slatSpanW, 3.28, 0.016, false, true);
    for (let i = 0; i < slatCount; i++) {
      batcher.addTRS(GEO.slatBox, MAT.deskEdge, slatStartX + i * 0.15, 2.36, nz + 0.152, 0, 0, 0, 1, 1, 1, true, true);
    }

    // Minimalist round brass wall clock
    const clockX = slatMidX;
    batcher.addTRS(GEO.unitCyl, MAT.brass, clockX, 3.30, nz + 0.205, Math.PI / 2, 0, 0, 0.80, 0.075, 0.80, true, false);
    const clockFace = freezeStatic(new THREE.Mesh(
      bag.geo(new THREE.CircleGeometry(0.35, 24)),
      bag.mat(new THREE.MeshStandardMaterial({ map: wallClock.tex, roughness: 0.45 })),
    ));
    clockFace.position.set(clockX, 3.30, nz + 0.247);
    clockFace.updateMatrix();
    root.add(clockFace);

    // Glowing brass "✦ VEGA STUDIO" signage bar
    const signX = clamp(solidSpan.xMax - 1.38, clockX + 1.25, solidSpan.xMax - 0.95);
    batcher.addTRS(GEO.unitBox, MAT.graphite, signX, 3.36, nz + 0.16, 0, 0, 0, 2.1, 0.34, 0.05, true, false);
    const signMat = bag.mat(new THREE.MeshStandardMaterial({
      map: signTex,
      emissive: "#f5cb78",
      emissiveMap: signTex,
      emissiveIntensity: 0.25,
      roughness: 0.35,
    }));
    practicalLights.signMat = signMat;
    const signFace = freezeStatic(new THREE.Mesh(bag.geo(new THREE.PlaneGeometry(2.02, 0.30)), signMat));
    signFace.position.set(signX, 3.36, nz + 0.188);
    signFace.updateMatrix();
    root.add(signFace);

    // Helper: hang crisp matted gallery frame facing +Z (toward isometric camera, unmirrored!)
    const addWallArt = (ax, ay, az, w, h, variant, frameMat = MAT.walnut) => {
      const artTex = bag.tex(makeFramedArtTexture(variant, pal));
      batcher.addTRS(GEO.unitBox, frameMat, ax, ay, az, 0, 0, 0, w + 0.08, h + 0.08, 0.042, true, false);
      batcher.addTRS(GEO.unitBox, MAT.brass, ax, ay + h * 0.5 + 0.055, az + 0.02, 0, 0, 0, w * 0.42, 0.016, 0.045, false, false);
      const print = freezeStatic(new THREE.Mesh(
        bag.geo(new THREE.PlaneGeometry(w, h)),
        bag.mat(new THREE.MeshStandardMaterial({ map: artTex, roughness: 0.62 })),
      ));
      print.position.set(ax, ay, az + 0.025);
      print.updateMatrix();
      root.add(print);
    };

    const primaryVariant = layout.decor?.framedArt?.[0]?.variant
      || (layout.themeId === "coastal" ? "horizon" : layout.themeId === "kyoto" ? "calligraphy" : "bauhaus");
    const secondaryVariant = layout.decor?.framedArt?.[1]?.variant
      || (layout.themeId === "kyoto" ? "botanical" : "horizon");

    if (ebNorthWall) {
      // Framed specialty coffee / botanical poster mounted on acoustic slat wall left of floating shelves (0 overlap!)
      const posterX = solidSpan.xMin + 0.68;
      addWallArt(posterX, 2.22, nz + 0.19, 0.56, 0.72, "coffee", MAT.walnut);
      // Secondary slim theme print centered cleanly beneath clock only if room remains left of shelves
      const art2X = solidSpan.xMin + 1.38;
      const shelfLeftX = rectCenter3D(layout.espressoBar.credenza).x + 0.56 - (layout.espressoBar.credenza.gw * 0.5 - 0.12) * 0.34;
      if (art2X + 0.28 < shelfLeftX - 0.10) {
        addWallArt(art2X, 2.18, nz + 0.19, 0.48, 0.62, primaryVariant, MAT.deskEdge);
      }
    } else {
      // Curated gallery diptych on solid accent wall (`panoramic` archetype)
      addWallArt(signX - 0.12, 2.40, nz + 0.155, 0.72, 0.90, primaryVariant, MAT.walnut);
      addWallArt(clockX, 2.34, nz + 0.19, 0.60, 0.76, secondaryVariant, MAT.walnut);
    }
  }

  // --- D. Volumetric Angled Daylight Beams + Soft Floor Sunbeam Patches (Adapts to Exterior Facades vs Atrium Skylights!) ---
  {
    const sharedBeamMat = bag.mat(new THREE.MeshBasicMaterial({
      map: sunbeamTex,
      color: "#fff4da",
      transparent: true,
      opacity: isWestExterior || isNorthExterior ? 0.26 : 0.14,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    }));
    sunBeamMats.push(sharedBeamMat);

    const beamMatrices = [];
    if (isWestExterior) {
      [-3.6, -1.2, 1.2, 3.6].forEach((z) => {
        beamMatrices.push(makeTrsMatrix(-5.7, 1.52, z, -0.18, 0, -0.46, 6.4, 1.9, 1));
      });
    } else if (isNorthExterior) {
      for (const [x0, x1] of northGlassSegments) {
        if (x1 - x0 >= 2.6) {
          const cx = (x0 + x1) * 0.5;
          beamMatrices.push(makeTrsMatrix(cx + 0.35, 1.68, -2.6, 0.38, 0, -0.18, Math.min(5.2, (x1 - x0) * 0.72), 1.8, 1));
        }
      }
    } else {
      // Soft high atrium skylight rays washing the central active studio in `interior` mode
      [-4.2, 1.6, 6.0].forEach((x) => {
        beamMatrices.push(makeTrsMatrix(x, 2.35, -0.4, 0.16, 0, -0.22, 3.2, 2.4, 1));
      });
    }

    if (beamMatrices.length > 0) {
      sunBeamInst = new THREE.InstancedMesh(GEO.unitPlane, sharedBeamMat, beamMatrices.length);
      beamMatrices.forEach((m, idx) => sunBeamInst.setMatrixAt(idx, m));
      sunBeamInst.instanceMatrix.needsUpdate = true;
      freezeStatic(sunBeamInst);
      bag.geo(sunBeamInst);
      root.add(sunBeamInst);
    }

    // Soft diagonal sunbeam patches laid across oak floor inward from exterior walls or overhead skylights
    const patchMatrices = [];
    if (isWestExterior) {
      patchMatrices.push(
        makeTrsMatrix(-6.15, 0.0065, -3.15, -Math.PI / 2, 0, -0.32, 4.9, 1.75, 1),
        makeTrsMatrix(-5.85, 0.0065, -0.65, -Math.PI / 2, 0, -0.32, 5.1, 1.80, 1),
        makeTrsMatrix(-6.05, 0.0065, 1.95, -Math.PI / 2, 0, -0.32, 4.8, 1.70, 1),
      );
    }
    if (isNorthExterior) {
      for (const [x0, x1] of northGlassSegments) {
        const span = x1 - x0;
        if (span >= 3.0) {
          const count = span >= 8.0 ? 2 : 1;
          for (let k = 0; k < count; k++) {
            const px = lerp(x0 + 1.4, x1 - 1.4, count === 1 ? 0.5 : k);
            patchMatrices.push(makeTrsMatrix(px + 0.55, 0.0065, -3.05, -Math.PI / 2, 0, -1.18, 3.6, 1.85, 1));
          }
        }
      }
    }
    if (!isWestExterior && !isNorthExterior) {
      patchMatrices.push(
        makeTrsMatrix(-3.8, 0.0065, -0.8, -Math.PI / 2, 0, -0.22, 4.6, 2.2, 1),
        makeTrsMatrix(2.2, 0.0065, 0.4, -Math.PI / 2, 0, -0.22, 4.8, 2.2, 1),
      );
    }
    floorSunMat = bag.mat(new THREE.MeshBasicMaterial({
      map: sunbeamTex,
      color: "#fff2d2",
      transparent: true,
      opacity: 0.14,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    }));
    if (patchMatrices.length > 0) {
      floorSunInst = new THREE.InstancedMesh(GEO.unitPlane, floorSunMat, patchMatrices.length);
      patchMatrices.forEach((m, idx) => floorSunInst.setMatrixAt(idx, m));
      floorSunInst.instanceMatrix.needsUpdate = true;
      freezeStatic(floorSunInst);
      bag.geo(floorSunInst);
      root.add(floorSunInst);
    }
  }

  // --- E. Real 3D Exterior / Continuous Floorplate replaces flat opaque 2D `vistaMesh` (handled cleanly by `office-outer-3d.js`!) ---

  // --- F. Ergonomic Chairs (Static 5-Star Base Batched! Rotating Desk Swivel = 1 SINGLE InstancedMesh for ALL 12 Chairs!) ---
  const _chairMat4 = new THREE.Matrix4();
  const _chairQuat = new THREE.Quaternion();
  const _chairPos = new THREE.Vector3();
  const _chairScale = new THREE.Vector3(1, 1, 1);
  const _chairEuler = new THREE.Euler();

  const deskCount = Math.max(1, layout.desks.length);
  const dynChairInst = new THREE.InstancedMesh(GEO.chairUpperFullVC, MAT.vcSatin, deskCount);
  dynChairInst.castShadow = true;
  dynChairInst.receiveShadow = true;
  dynChairInst.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  bag.geo(dynChairInst);
  root.add(dynChairInst);

  const dynChairs = {
    inst: dynChairInst,
    count: 0,
  };

  // Pre-merge 5-star chair base parts by material (batched into aluminum & graphite room meshes!)
  const chairBaseAlumParts = [{ geo: GEO.chairHub, matrix: makeTrsMatrix(0, 0.085, 0) }];
  const chairBaseGraphiteParts = [{ geo: GEO.chairStem, matrix: makeTrsMatrix(0, 0.25, 0) }];
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * Math.PI * 2;
    chairBaseAlumParts.push({ geo: GEO.chairStarArm, matrix: makeTrsMatrix(Math.cos(a) * 0.13, 0.07, Math.sin(a) * 0.13, 0, -a, 0) });
    chairBaseGraphiteParts.push({ geo: GEO.wheelCyl, matrix: makeTrsMatrix(Math.cos(a) * 0.25, 0.027, Math.sin(a) * 0.25, Math.PI / 2, 0, 0) });
  }
  const chairBaseAlumGeo = bag.geo(mergeNormalizedGeos(chairBaseAlumParts));
  const chairBaseGraphiteGeo = bag.geo(mergeNormalizedGeos(chairBaseGraphiteParts));

  function addChair(x, z, faceYaw, dynamicSwivel = true, shadowY = 0.010) {
    addBatchedShadow(x, z, 0.37, 0.37, shadowY);
    _chairPos.set(x, 0, z);
    _chairEuler.set(0, faceYaw, 0);
    _chairQuat.setFromEuler(_chairEuler);
    _chairMat4.compose(_chairPos, _chairQuat, _chairScale);

    batcher.addTRS(chairBaseAlumGeo, MAT.aluminum, 0, 0, 0, 0, 0, 0, 1, 1, 1, false, false, _chairMat4);
    batcher.addTRS(chairBaseGraphiteGeo, MAT.graphite, 0, 0, 0, 0, 0, 0, 1, 1, 1, false, false, _chairMat4);

    if (!dynamicSwivel) {
      batcher.addTRS(GEO.chairUpperWhite, MAT.chairShell, 0, 0.42, 0, 0, 0, 0, 1, 1, 1, true, true, _chairMat4);
      batcher.addTRS(GEO.chairUpperAlum, MAT.aluminum, 0, 0.42, 0, 0, 0, 0, 1, 1, 1, false, false, _chairMat4);
      batcher.addTRS(GEO.chairCushion, MAT.chairCushion, 0, 0.42, 0, 0, 0, 0, 1, 1, 1, false, false, _chairMat4);
      return null;
    }

    const idx = dynChairs.count++;
    dynChairInst.setMatrixAt(idx, makeTrsMatrix(x, 0.42, z, 0, faceYaw, 0, 1, 1, 1));
    return { idx, x, z, restYaw: faceYaw, targetOffsetYaw: 0, curOffsetYaw: 0, dirty: false };
  }

  // --- G. Elastic Workstations (`layout.desks`, 4..12 Desks — Lived-In Micro-Props, Zero Extra Draw Calls!) ---
  const deskTopGeo = bag.geo(new RoundedBoxGeometry(1.36, 0.056, 0.56, 2, 0.022));
  const deskApronGeo = bag.geo(new RoundedBoxGeometry(1.26, 0.024, 0.48, 1, 0.008));
  const drawerBodyGeo = bag.geo(new RoundedBoxGeometry(0.27, 0.50, 0.40, 1, 0.014));
  const tmpKb = new RoundedBoxGeometry(0.37, 0.018, 0.128, 1, 0.005);
  const tmpKbKeys = new RoundedBoxGeometry(0.34, 0.009, 0.098, 1, 0.003);
  const tmpMouse = new RoundedBoxGeometry(0.050, 0.018, 0.080, 1, 0.008);
  const tmpMonBase = new RoundedBoxGeometry(0.24, 0.014, 0.15, 1, 0.005);
  const tmpMonNeck = new RoundedBoxGeometry(0.07, 0.20, 0.032, 1, 0.01);
  const tmpMonBezel = new RoundedBoxGeometry(0.74, 0.42, 0.032, 1, 0.012);
  const tmpLampBase = new THREE.CylinderGeometry(0.082, 0.095, 0.024, 14);
  const tmpLampStem = new THREE.CylinderGeometry(0.012, 0.014, 0.42, 8);
  const tmpLampDome = new THREE.SphereGeometry(0.115, 16, 10, 0, Math.PI * 2, 0, Math.PI * 0.55);

  const deskEdgeMergedGeo = bag.geo(mergeNormalizedGeos([
    { geo: GEO.taperLeg, matrix: makeTrsMatrix(-0.58, 0.36, -0.22, 0, 0, 0, 1, 0.72, 1) },
    { geo: GEO.taperLeg, matrix: makeTrsMatrix(0.58, 0.36, -0.22, 0, 0, 0, 1, 0.72, 1) },
    { geo: GEO.taperLeg, matrix: makeTrsMatrix(-0.58, 0.36, 0.22, 0, 0, 0, 1, 0.72, 1) },
    { geo: GEO.taperLeg, matrix: makeTrsMatrix(0.58, 0.36, 0.22, 0, 0, 0, 1, 0.72, 1) },
    // Under-desk cable crossbar strut linking rear legs
    { geo: GEO.unitBox, matrix: makeTrsMatrix(0, 0.56, -0.21, 0, 0, 0, 1.12, 0.032, 0.024) },
  ]));
  const deskKbMergedGeo = bag.geo(mergeNormalizedGeos([
    { geo: tmpKb, matrix: makeTrsMatrix(-0.08, 0.785, 0.105, 0.05, 0, 0) },
    { geo: tmpMouse, matrix: makeTrsMatrix(0.24, 0.786, 0.11) },
  ]));
  const deskKeyRowGeo = bag.geo(mergeNormalizedGeos([
    { geo: tmpKbKeys, matrix: makeTrsMatrix(-0.08, 0.794, 0.104, 0.05, 0, 0) },
  ]));
  const deskMonitorMergedGeo = bag.geo(mergeNormalizedGeos([
    { geo: tmpMonBase, matrix: makeTrsMatrix(-0.04, 0.779, -0.14) },
    { geo: tmpMonNeck, matrix: makeTrsMatrix(-0.04, 0.882, -0.17, -0.12, 0, 0) },
    { geo: tmpMonBezel, matrix: makeTrsMatrix(-0.04, 1.142, -0.125) },
  ]));
  const deskLampMergedGeo = bag.geo(mergeNormalizedGeos([
    { geo: tmpLampBase, matrix: makeTrsMatrix(0.50, 0.784, -0.13) },
    { geo: tmpLampStem, matrix: makeTrsMatrix(0.50, 0.992, -0.13, 0, 0, 0.14) },
    { geo: tmpLampDome, matrix: makeTrsMatrix(0.45, 1.172, -0.11, 0, 0, 0.22) },
  ]));
  [tmpKb, tmpKbKeys, tmpMouse, tmpMonBase, tmpMonNeck, tmpMonBezel, tmpLampBase, tmpLampStem, tmpLampDome].forEach((g) => g.dispose());

  const lampBulbGeo = bag.geo(new THREE.SphereGeometry(0.040, 8, 6));
  const lampConeGeo = bag.geo(new THREE.CylinderGeometry(0.07, 0.29, 0.35, 14, 1, true));
  const miniLeafGeo = bag.geo(new THREE.SphereGeometry(0.052, 9, 7));
  const headphoneArchGeo = bag.geo(new THREE.TorusGeometry(0.056, 0.008, 5, 12, Math.PI));
  const stickyPalette = [MAT.stickyYellow, MAT.stickyCoral, MAT.stickyMint, MAT.stickySky];

  // Shared 1 non-shadow PointLight for the active desk cluster (stays within 3-PointLight room budget!)
  const deskClusterLight = new THREE.PointLight("#ffb14f", 0.0, 7.6, 1.35);
  const firstDeskPos = layout.desks.length ? rectCenter3D(layout.desks[0]) : { x: -4, z: 0 };
  deskClusterLight.position.set(firstDeskPos.x, 1.35, firstDeskPos.z);
  root.add(deskClusterLight);
  practicalLights.deskClusterLight = deskClusterLight;

  // Single 1024×512 Monitor Atlas CanvasTexture + 1 merged Screen Mesh for ALL 4..12 live displays!
  const monitorAtlas = createMonitorAtlas(layout.desks.length);
  bag.tex(monitorAtlas.tex);
  const monitorScreenMat = bag.mat(new THREE.MeshStandardMaterial({
    map: monitorAtlas.tex,
    emissive: "#ffffff",
    emissiveMap: monitorAtlas.tex,
    emissiveIntensity: 0.45,
    roughness: 0.22,
    metalness: 0.05,
  }));
  const monitorQuadParts = [];

  // 3 InstancedMeshes for ALL 4..12 desk lamp bulbs, light cones & pre-baked warm radial desk glow pools!
  const deskBulbInst = new THREE.InstancedMesh(
    lampBulbGeo,
    bag.mat(new THREE.MeshBasicMaterial({ color: "#ffffff" })),
    deskCount,
  );
  const deskConeInst = new THREE.InstancedMesh(
    lampConeGeo,
    bag.mat(new THREE.MeshBasicMaterial({
      color: "#ffffff",
      transparent: true,
      opacity: 1.0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    })),
    deskCount,
  );
  const deskPoolInst = new THREE.InstancedMesh(
    GEO.unitPlane,
    bag.mat(new THREE.MeshBasicMaterial({
      map: warmGlowTex,
      color: "#ffffff",
      transparent: true,
      opacity: 1.0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    })),
    deskCount,
  );
  deskConeInst.visible = false;
  deskPoolInst.visible = false;
  bag.geo(deskBulbInst);
  bag.geo(deskConeInst);
  bag.geo(deskPoolInst);
  practicalLights.deskBulbInst = deskBulbInst;
  practicalLights.deskConeInst = deskConeInst;
  practicalLights.deskPoolInst = deskPoolInst;

  const _deskMat4 = new THREE.Matrix4();
  const _deskPos = new THREE.Vector3();
  const _deskQuat = new THREE.Quaternion();
  const _deskEuler = new THREE.Euler();
  const _deskScale = new THREE.Vector3(1, 1, 1);
  const _initCol = new THREE.Color("#f5ead6");
  const _blackCol = new THREE.Color(0, 0, 0);
  const _tmpVec = new THREE.Vector3();

  layout.desks.forEach((d, deskIdx) => {
    const center = rectCenter3D(d);
    const rotY = d.facing === "down" ? Math.PI : 0;
    const seed = (layout.seedHash + deskIdx * 7) >>> 0;
    _deskPos.set(center.x, 0, center.z);
    _deskEuler.set(0, rotY, 0);
    _deskQuat.setFromEuler(_deskEuler);
    _deskMat4.compose(_deskPos, _deskQuat, _deskScale);

    addBatchedShadow(center.x, center.z, 0.78, 0.39, 0.009);

    // Rich beveled wood desktop + recessed edge apron + legs + dark mechanical keyboard + monitor + brass lamp
    batcher.addTRS(deskTopGeo, MAT.deskTop, 0, 0.742, 0, 0, 0, 0, 1, 1, 1, true, true, _deskMat4);
    batcher.addTRS(deskApronGeo, MAT.deskEdge, 0, 0.708, 0, 0, 0, 0, 1, 1, 1, false, false, _deskMat4);
    batcher.addTRS(deskEdgeMergedGeo, MAT.walnut, 0, 0, 0, 0, 0, 0, 1, 1, 1, true, false, _deskMat4);
    batcher.addTRS(deskMonitorMergedGeo, MAT.aluminum, 0, 0, 0, 0, 0, 0, 1, 1, 1, true, false, _deskMat4);
    batcher.addTRS(deskLampMergedGeo, MAT.brass, 0, 0, 0, 0, 0, 0, 1, 1, 1, true, false, _deskMat4);

    // Theme-coordinated contrasting felt desk mat (cycles palette!)
    const matCol = MAT.deskMats[seed % MAT.deskMats.length];
    batcher.addTRS(GEO.unitBox, matCol, 0.01, 0.774, 0.095, 0, 0, 0, 0.74, 0.007, 0.30, false, true, _deskMat4);

    // Dark mechanical keyboard + muted keycap bed + tiny colored Esc & Enter accent keycaps + mouse
    batcher.addTRS(deskKbMergedGeo, MAT.graphite, 0, 0, 0, 0, 0, 0, 1, 1, 1, false, false, _deskMat4);
    batcher.addTRS(deskKeyRowGeo, MAT.matteStonePot, 0, 0, 0, 0, 0, 0, 1, 1, 1, false, false, _deskMat4);
    const escMat = deskIdx % 2 === 0 ? MAT.pillowA : MAT.accentMat;
    batcher.addTRS(GEO.unitBox, escMat, -0.232, 0.799, 0.068, 0.05, 0, 0, 0.022, 0.008, 0.020, false, false, _deskMat4);
    batcher.addTRS(GEO.unitBox, MAT.pillowB, 0.064, 0.797, 0.112, 0.05, 0, 0, 0.036, 0.008, 0.018, false, false, _deskMat4);

    // Colorful mini sticky notes clipped to the monitor bezel corner (1–2 per desk, deterministic!)
    const stMat1 = stickyPalette[deskIdx % stickyPalette.length];
    const stSide = deskIdx % 2 === 0 ? -1 : 1;
    batcher.addTRS(GEO.unitBox, stMat1, -0.04 + stSide * 0.375, 1.245, -0.106, 0, 0, stSide * -0.14, 0.052, 0.052, 0.004, false, false, _deskMat4);
    if (deskIdx % 3 !== 1) {
      const stMat2 = stickyPalette[(deskIdx + 2) % stickyPalette.length];
      batcher.addTRS(GEO.unitBox, stMat2, -0.04 + stSide * 0.372, 1.182, -0.106, 0, 0, stSide * 0.10, 0.048, 0.048, 0.004, false, false, _deskMat4);
    }

    // Varied-glaze ceramic mug on cork/walnut coaster with dark coffee surface!
    const mugMat = MAT.mugs[(deskIdx + layout.seedHash) % MAT.mugs.length];
    const mugX = deskIdx % 2 === 0 ? 0.45 : -0.39;
    const mugZ = deskIdx % 2 === 0 ? 0.14 : -0.12;
    batcher.addTRS(GEO.unitCyl, MAT.wicker, mugX, 0.774, mugZ, 0, 0, 0, 0.105, 0.006, 0.105, false, false, _deskMat4);
    batcher.addTRS(GEO.cupCyl, mugMat, mugX, 0.818, mugZ, 0, 0, 0, 0.88, 0.92, 0.88, false, false, _deskMat4);
    batcher.addTRS(GEO.unitCyl, MAT.coffeeBean, mugX, 0.858, mugZ, 0, 0, 0, 0.068, 0.006, 0.068, false, false, _deskMat4);

    // Mini pen cup with 3 angled colored pens
    const cupX = deskIdx % 2 === 0 ? -0.40 : 0.35;
    const cupZ = -0.16;
    batcher.addTRS(GEO.cupCyl, deskIdx % 2 === 0 ? MAT.ceramicCream : MAT.matteStonePot, cupX, 0.815, cupZ, 0, 0, 0, 0.72, 0.95, 0.72, false, false, _deskMat4);
    [
      { dx: -0.010, dz: 0.005, rx: 0.14, rz: 0.22, m: MAT.pillowA },
      { dx: 0.011, dz: -0.006, rx: -0.16, rz: -0.18, m: MAT.accentMat },
      { dx: 0.001, dz: 0.010, rx: 0.20, rz: -0.06, m: MAT.brass },
    ].forEach((pn) => {
      batcher.addTRS(GEO.unitCyl, pn.m, cupX + pn.dx, 0.875, cupZ + pn.dz, pn.rx, 0, pn.rz, 0.009, 0.11, 0.009, false, false, _deskMat4);
    });

    // Varied mini potted desk succulent / twin cactus / rosette pilea
    const pPotX = -0.56;
    const pPotZ = -0.15;
    const plantVar = deskIdx % 3;
    const potStyleMat = plantVar === 0 ? MAT.ceramicSage : plantVar === 1 ? MAT.terracottaPot : MAT.ceramicCream;
    batcher.addTRS(GEO.cupCyl, potStyleMat, pPotX, 0.810, pPotZ, 0, 0, 0, 1.12, 0.86, 1.12, false, false, _deskMat4);
    batcher.addTRS(GEO.unitCyl, MAT.soil, pPotX, 0.848, pPotZ, 0, 0, 0, 0.088, 0.008, 0.088, false, false, _deskMat4);
    if (plantVar === 0) {
      // Layered rosette succulent petals
      for (let p = 0; p < 5; p++) {
        const a = (p / 5) * Math.PI * 2;
        batcher.addTRS(miniLeafGeo, p % 2 === 0 ? MAT.leafMid : MAT.leafOlive, pPotX + Math.cos(a) * 0.028, 0.868, pPotZ + Math.sin(a) * 0.028, 0, a, 0, 0.65, 0.36, 0.48, false, false, _deskMat4);
      }
      batcher.addTRS(miniLeafGeo, MAT.leafDeep, pPotX, 0.884, pPotZ, 0, 0, 0, 0.42, 0.38, 0.42, false, false, _deskMat4);
    } else if (plantVar === 1) {
      // Cute twin-column ribbed desk cactus w/ tiny coral blossom dot
      batcher.addTRS(GEO.unitCyl, MAT.leafDeep, pPotX - 0.012, 0.908, pPotZ, 0, 0, 0.06, 0.044, 0.125, 0.044, false, false, _deskMat4);
      batcher.addTRS(GEO.unitCyl, MAT.leafMid, pPotX + 0.022, 0.888, pPotZ + 0.008, 0, 0, -0.16, 0.032, 0.082, 0.032, false, false, _deskMat4);
      batcher.addTRS(miniLeafGeo, MAT.pillowA, pPotX - 0.015, 0.974, pPotZ, 0, 0, 0, 0.24, 0.22, 0.24, false, false, _deskMat4);
    } else {
      // Mini bushy desk plant
      batcher.addTRS(miniLeafGeo, MAT.leafDeep, pPotX, 0.880, pPotZ, 0, 0, 0, 0.95, 0.72, 0.95, false, false, _deskMat4);
      batcher.addTRS(miniLeafGeo, MAT.leafMid, pPotX + 0.024, 0.902, pPotZ - 0.015, 0, 0, 0, 0.62, 0.55, 0.62, false, false, _deskMat4);
    }

    // Per-desk curated secondary accessory (cycles cleanly across 4 distinct workstation setups!)
    const setupKind = deskIdx % 4;
    const bkA = MAT.books[deskIdx % MAT.books.length];
    const bkB = MAT.books[(deskIdx + 2) % MAT.books.length];
    if (setupKind === 0) {
      // Sleek open angled side aluminum laptop on left wing
      batcher.addTRS(GEO.unitBox, MAT.aluminum, -0.49, 0.778, 0.09, 0, 0.36, 0, 0.23, 0.010, 0.16, false, false, _deskMat4);
      batcher.addTRS(GEO.unitBox, MAT.graphite, -0.49, 0.785, 0.10, 0, 0.36, 0, 0.19, 0.003, 0.08, false, false, _deskMat4);
      batcher.addTRS(GEO.unitBox, MAT.aluminum, -0.525, 0.855, 0.02, -0.26, 0.36, 0, 0.23, 0.155, 0.008, true, false, _deskMat4);
      batcher.addTRS(GEO.unitBox, MAT.screenDark, -0.522, 0.855, 0.026, -0.26, 0.36, 0, 0.205, 0.132, 0.003, false, false, _deskMat4);
    } else if (setupKind === 1) {
      // Digital drawing tablet/sketchpad + stylus + stacked hardcover notebooks
      batcher.addTRS(GEO.unitBox, MAT.graphite, -0.50, 0.779, 0.09, 0, 0.18, 0, 0.22, 0.011, 0.16, false, false, _deskMat4);
      batcher.addTRS(GEO.unitBox, MAT.paperSheet, -0.50, 0.786, 0.09, 0, 0.18, 0, 0.19, 0.004, 0.13, false, false, _deskMat4);
      batcher.addTRS(GEO.unitCyl, MAT.matteWhite, -0.43, 0.791, 0.12, 0, -0.45, Math.PI / 2, 0.009, 0.13, 0.009, false, false, _deskMat4);
      batcher.addTRS(GEO.unitBox, bkA, 0.50, 0.782, 0.06, 0, -0.14, 0, 0.17, 0.020, 0.13, false, false, _deskMat4);
      batcher.addTRS(GEO.unitBox, bkB, 0.49, 0.800, 0.06, 0, 0.08, 0, 0.15, 0.016, 0.11, false, false, _deskMat4);
    } else if (setupKind === 2) {
      // Stacked studio notebooks on left + sleek brass/walnut headphone stand on right wing!
      batcher.addTRS(GEO.unitBox, bkA, -0.50, 0.783, 0.09, 0, 0.14, 0, 0.21, 0.022, 0.15, false, false, _deskMat4);
      batcher.addTRS(GEO.unitBox, MAT.paperSheet, -0.49, 0.802, 0.09, 0, -0.06, 0, 0.18, 0.016, 0.13, false, false, _deskMat4);
      batcher.addTRS(GEO.unitBox, MAT.stickyCoral, -0.44, 0.812, 0.12, 0, -0.22, 0, 0.048, 0.004, 0.048, false, false, _deskMat4);
      // Headphone stand
      batcher.addTRS(GEO.unitCyl, MAT.walnut, 0.53, 0.779, 0.04, 0, 0, 0, 0.09, 0.014, 0.09, false, false, _deskMat4);
      batcher.addTRS(GEO.unitCyl, MAT.brass, 0.53, 0.895, 0.04, 0, 0, 0, 0.014, 0.22, 0.014, false, false, _deskMat4);
      batcher.addTRS(headphoneArchGeo, MAT.graphite, 0.53, 0.96, 0.04, 0, 0.4, 0, 1, 1, 1, false, false, _deskMat4);
      batcher.addTRS(GEO.unitCyl, MAT.pillowA, 0.48, 0.94, 0.06, 0, 0.4, Math.PI / 2, 0.048, 0.026, 0.048, false, false, _deskMat4);
      batcher.addTRS(GEO.unitCyl, MAT.pillowA, 0.58, 0.94, 0.02, 0, 0.4, Math.PI / 2, 0.048, 0.026, 0.048, false, false, _deskMat4);
    } else {
      // Leaning mini framed polaroid + wooden planner & tiny ceramic desk figurine
      batcher.addTRS(GEO.unitBox, MAT.paperSheet, -0.49, 0.782, 0.11, 0, 0.18, 0, 0.19, 0.016, 0.14, false, false, _deskMat4);
      batcher.addTRS(GEO.unitBox, bkB, -0.50, 0.798, 0.10, 0, 0.05, 0, 0.16, 0.014, 0.12, false, false, _deskMat4);
      // Mini leaning polaroid photo frame
      batcher.addTRS(GEO.unitBox, MAT.walnut, 0.34, 0.832, -0.06, -0.22, -0.38, 0, 0.095, 0.118, 0.014, false, false, _deskMat4);
      batcher.addTRS(GEO.unitBox, MAT.paperSheet, 0.336, 0.832, -0.052, -0.22, -0.38, 0, 0.078, 0.100, 0.004, false, false, _deskMat4);
      batcher.addTRS(GEO.unitBox, MAT.stickySky, 0.334, 0.842, -0.049, -0.22, -0.38, 0, 0.064, 0.064, 0.003, false, false, _deskMat4);
      // Tiny cute wooden desk bird/totem figurine
      batcher.addTRS(GEO.unitCyl, MAT.deskEdge, 0.50, 0.804, 0.05, 0, 0, 0, 0.044, 0.064, 0.044, false, false, _deskMat4);
      batcher.addTRS(miniLeafGeo, MAT.pillowB, 0.50, 0.848, 0.05, 0, 0, 0, 0.42, 0.42, 0.42, false, false, _deskMat4);
    }

    // Under-desk slim rolling drawer pedestal tucked under alternating outer side (clear of chair & knees `x ∈ [-0.27, +0.27]`!)
    const pedSide = deskIdx % 2 === 0 ? 1 : -1;
    const pedX = pedSide * 0.41;
    batcher.addTRS(drawerBodyGeo, MAT.drawerBody, pedX, 0.295, -0.02, 0, 0, 0, 1, 1, 1, true, true, _deskMat4);
    [0.14, 0.30, 0.455].forEach((dy, ri) => {
      const dh = ri === 0 ? 0.15 : 0.12;
      batcher.addTRS(GEO.unitBox, MAT.deskTop, pedX, dy, 0.184, 0, 0, 0, 0.235, dh, 0.012, false, false, _deskMat4);
      batcher.addTRS(GEO.unitBox, MAT.brass, pedX, dy + 0.02, 0.194, 0, 0, 0, 0.088, 0.012, 0.014, false, false, _deskMat4);
    });
    [[-0.09, -0.14], [0.09, -0.14], [-0.09, 0.14], [0.09, 0.14]].forEach(([cx, cz]) => {
      batcher.addTRS(GEO.wheelCyl, MAT.graphite, pedX + cx, 0.024, -0.02 + cz, 0, 0, Math.PI / 2, 0.78, 0.78, 0.78, false, false, _deskMat4);
    });
    _tmpVec.set(pedX, 0, -0.02).applyMatrix4(_deskMat4);
    addBatchedShadow(_tmpVec.x, _tmpVec.z, 0.20, 0.25, 0.010);

    // Optional small leaning canvas tote bag resting beside opposite outer leg on select desks (fits within desk footprint!)
    if (deskIdx % 3 === 0) {
      const toteX = -pedSide * 0.625;
      const toteMat = deskIdx % 6 === 0 ? MAT.throwBlanket : MAT.pillowSlate;
      batcher.addTRS(GEO.unitBox, toteMat, toteX, 0.145, -0.02, 0, 0, pedSide * 0.12, 0.095, 0.28, 0.24, true, false, _deskMat4);
      batcher.addTRS(GEO.unitBox, MAT.walnut, toteX + pedSide * 0.01, 0.295, -0.02, 0, 0, pedSide * 0.12, 0.075, 0.06, 0.14, false, false, _deskMat4);
    }

    const screenTheme = d.screenTheme || "code";
    monitorAtlas.drawSlot(deskIdx, screenTheme, 0, false, 10.5);
    const uvRect = monitorAtlas.getSlotUV(deskIdx);
    const qGeo = new THREE.PlaneGeometry(0.69, 0.38);
    const uvAttr = qGeo.attributes.uv;
    for (let i = 0; i < uvAttr.count; i++) {
      uvAttr.setXY(i, uvAttr.getX(i) > 0.5 ? uvRect.u1 : uvRect.u0, uvAttr.getY(i) > 0.5 ? uvRect.v1 : uvRect.v0);
    }
    const scrOffset = new THREE.Vector3(-0.04, 1.142, -0.107).applyMatrix4(_deskMat4);
    monitorQuadParts.push({ geo: qGeo, matrix: makeTrsMatrix(scrOffset.x, scrOffset.y, scrOffset.z, 0, rotY, 0, 1, 1, 1) });

    const bulbPos = new THREE.Vector3(0.44, 1.132, -0.11).applyMatrix4(_deskMat4);
    const conePos = new THREE.Vector3(0.42, 0.962, -0.09).applyMatrix4(_deskMat4);
    const poolPos = new THREE.Vector3(0.37, 0.778, -0.05).applyMatrix4(_deskMat4);
    deskBulbInst.setMatrixAt(deskIdx, makeTrsMatrix(bulbPos.x, bulbPos.y, bulbPos.z));
    deskBulbInst.setColorAt(deskIdx, _initCol);
    deskConeInst.setMatrixAt(deskIdx, makeTrsMatrix(conePos.x, conePos.y, conePos.z));
    deskConeInst.setColorAt(deskIdx, _blackCol);
    deskPoolInst.setMatrixAt(deskIdx, makeTrsMatrix(poolPos.x, poolPos.y, poolPos.z, -Math.PI / 2, 0, 0, 0.86, 0.56, 1));
    deskPoolInst.setColorAt(deskIdx, _blackCol);

    const chairPos = tileCenter3D(d.chairX, d.chairY);
    const chair = addChair(chairPos.x, chairPos.z, facingToYaw(d.facing), true, 0.010);

    const lampEntry = {
      idx: deskIdx,
      occupied: false,
      worldPos: bulbPos.clone(),
      intensity: 0,
    };
    practicalLights.deskLamps.push(lampEntry);

    workstations.set(d.id, {
      id: d.id,
      slotId: d.slotId,
      deskIdx,
      screenTheme,
      spec: d,
      deskPos: new THREE.Vector3(center.x, 0, center.z),
      chair,
      lamp: lampEntry,
      occupant: null,
    });
  });

  dynChairInst.instanceMatrix.needsUpdate = true;

  deskBulbInst.instanceMatrix.needsUpdate = true;
  if (deskBulbInst.instanceColor) deskBulbInst.instanceColor.needsUpdate = true;
  deskConeInst.instanceMatrix.needsUpdate = true;
  if (deskConeInst.instanceColor) deskConeInst.instanceColor.needsUpdate = true;
  deskPoolInst.instanceMatrix.needsUpdate = true;
  if (deskPoolInst.instanceColor) deskPoolInst.instanceColor.needsUpdate = true;
  freezeStatic(deskBulbInst);
  freezeStatic(deskConeInst);
  freezeStatic(deskPoolInst);
  root.add(deskBulbInst, deskConeInst, deskPoolInst);

  monitorAtlas.commit();
  if (monitorQuadParts.length > 0) {
    const mergedScreensGeo = bag.geo(mergeNormalizedGeos(monitorQuadParts));
    for (const part of monitorQuadParts) part.geo.dispose();
    const screensMesh = freezeStatic(new THREE.Mesh(mergedScreensGeo, monitorScreenMat));
    root.add(screensMesh);
  }

  // --- H. Frameless Glass Project Strategy Room (`layout.meetingRoom`) ---
  {
    const mr = layout.meetingRoom;
    const glassH = 3.10;
    const xW = floorGridTo3D(mr.gx + 0.5, mr.gy).x;
    const xE = floorGridTo3D(mr.gx + mr.gw - 0.5, mr.gy).x;
    const zN = floorGridTo3D(mr.gx, mr.gy + 0.5).z;
    const zS = floorGridTo3D(mr.gx, mr.gy + mr.gh - 0.5).z;
    const roomCx = (xW + xE) * 0.5;
    const roomCz = (zN + zS) * 0.5;
    const innerW = xE - xW;
    const innerD = zS - zN;

    const confRug = freezeStatic(new THREE.Mesh(
      bag.geo(new RoundedBoxGeometry(innerW - 0.55, 0.024, innerD - 0.55, 1, 0.008)),
      bag.mat(new THREE.MeshStandardMaterial({ map: confRugTex, roughness: 0.92 })),
    ));
    confRug.position.set(roomCx, 0.012, roomCz);
    confRug.receiveShadow = true;
    confRug.updateMatrix();
    root.add(confRug);

    function addGlassPanel(x1, z1, x2, z2) {
      const dx = x2 - x1;
      const dz = z2 - z1;
      const len = Math.hypot(dx, dz);
      if (len < 0.08) return;
      const ang = -Math.atan2(dz, dx);
      const cx = (x1 + x2) * 0.5;
      const cz = (z1 + z2) * 0.5;
      batcher.addTRS(GEO.unitBox, MAT.graphite, cx, 0.028, cz, 0, ang, 0, len, 0.055, 0.07, false, false);
      batcher.addTRS(GEO.unitBox, MAT.graphite, cx, glassH, cz, 0, ang, 0, len, 0.06, 0.08, true, false);
      batcher.addTRS(GEO.unitBox, MAT.partitionGlass, cx, glassH * 0.5, cz, 0, ang, 0, Math.max(0.05, len - 0.04), glassH - 0.08, 0.028, false, false);
      // Mid-height architectural frosted/etched privacy band + twin subtle etched hairline stripes!
      const bandLen = Math.max(0.05, len - 0.05);
      batcher.addTRS(GEO.unitBox, MAT.frostedBand, cx, 1.32, cz, 0, ang, 0, bandLen, 0.28, 0.032, false, false);
      batcher.addTRS(GEO.unitBox, MAT.frostedBand, cx, 1.50, cz, 0, ang, 0, bandLen, 0.022, 0.033, false, false);
      batcher.addTRS(GEO.unitBox, MAT.frostedBand, cx, 1.14, cz, 0, ang, 0, bandLen, 0.022, 0.033, false, false);
    }

    const doorX0 = floorGridTo3D(mr.door.gx, mr.door.gy).x;
    const doorX1 = floorGridTo3D(mr.door.gx + mr.door.width, mr.door.gy).x;
    const doorZ = mr.door.side === "south" ? zS : zN;

    addGlassPanel(xW, zN, xW, zS);
    addGlassPanel(xE, zN, xE, zS);
    if (mr.door.side === "south") {
      if (mr.gy > 5) addGlassPanel(xW, zN, xE, zN);
      addGlassPanel(xW, zS, doorX0, zS);
      addGlassPanel(doorX1, zS, xE, zS);
    } else {
      addGlassPanel(xW, zS, xE, zS);
      addGlassPanel(xW, zN, doorX0, zN);
      addGlassPanel(doorX1, zN, xE, zN);
    }

    [[xW, zN], [xE, zN], [xW, zS], [xE, zS], [doorX0, doorZ], [doorX1, doorZ]].forEach(([px, pz]) => {
      batcher.addTRS(GEO.unitBox, MAT.graphite, px, (glassH + 0.04) * 0.5, pz, 0, 0, 0, 0.06, glassH + 0.04, 0.06, true, false);
    });
    const doorW = Math.max(0.6, doorX1 - doorX0);
    batcher.addTRS(GEO.unitBox, MAT.graphite, (doorX0 + doorX1) * 0.5, glassH, doorZ, 0, 0, 0, doorW + 0.14, 0.07, 0.085, true, false);

    // Parked open sliding glass door leaf + etched hairline bands + top rollers + dual brass pull handles!
    const doorDir = mr.door.side === "south" ? 1 : -1;
    const doorOffsetZ = doorDir * 0.08;
    const parkedDoorX = doorX0 - doorW * 0.48;
    const doorLeafZ = doorZ + doorOffsetZ;
    batcher.addTRS(GEO.unitBox, MAT.partitionGlass, parkedDoorX, glassH * 0.5, doorLeafZ, 0, 0, 0, doorW * 0.92, glassH - 0.10, 0.028, false, false);
    batcher.addTRS(GEO.unitBox, MAT.frostedBand, parkedDoorX, 1.32, doorLeafZ, 0, 0, 0, doorW * 0.90, 0.28, 0.032, false, false);
    batcher.addTRS(GEO.unitBox, MAT.frostedBand, parkedDoorX, 1.50, doorLeafZ, 0, 0, 0, doorW * 0.90, 0.022, 0.033, false, false);
    batcher.addTRS(GEO.unitBox, MAT.frostedBand, parkedDoorX, 1.14, doorLeafZ, 0, 0, 0, doorW * 0.90, 0.022, 0.033, false, false);
    // Sliding door top track bar & twin brass/graphite hanger clamps
    batcher.addTRS(GEO.unitCyl, MAT.graphite, parkedDoorX - doorW * 0.28, glassH - 0.04, doorLeafZ + doorDir * 0.02, Math.PI / 2, 0, 0, 0.055, 0.045, 0.055, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.graphite, parkedDoorX + doorW * 0.28, glassH - 0.04, doorLeafZ + doorDir * 0.02, Math.PI / 2, 0, 0, 0.055, 0.045, 0.055, false, false);
    // Back-to-back vertical brushed-brass door pull handles w/ standoffs
    const hx = doorX0 - 0.12;
    batcher.addTRS(GEO.unitCyl, MAT.brass, hx, 1.24, doorLeafZ + 0.055, 0, 0, 0, 0.030, 0.66, 0.030, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.brass, hx, 1.24, doorLeafZ - 0.055, 0, 0, 0, 0.026, 0.66, 0.026, false, false);
    [1.00, 1.48].forEach((hy) => {
      batcher.addTRS(GEO.unitCyl, MAT.graphite, hx, hy, doorLeafZ, Math.PI / 2, 0, 0, 0.022, 0.11, 0.022, false, false);
    });

    // Oval Pale-Oak Conference Table + subtle walnut bevel rim
    const tPos = floorGridTo3D(mr.table.gx, mr.table.gy);
    addBatchedShadow(tPos.x, tPos.z, 1.10, 0.49, 0.028);
    const ovalGeo = bag.geo(new THREE.CylinderGeometry(0.42, 0.40, 0.07, 32));
    batcher.addTRS(ovalGeo, MAT.deskTop, tPos.x, 0.74, tPos.z, 0, 0, 0, 2.25, 1, 0.95, true, true);
    batcher.addTRS(ovalGeo, MAT.walnut, tPos.x, 0.715, tPos.z, 0, 0, 0, 2.18, 0.42, 0.90, false, false);
    const pedGeo = bag.geo(new THREE.CylinderGeometry(0.14, 0.18, 0.71, 14));
    batcher.addTRS(pedGeo, MAT.walnut, tPos.x - 0.52, 0.355, tPos.z, 0, 0, 0, 1, 1, 1, true, false);
    batcher.addTRS(pedGeo, MAT.walnut, tPos.x + 0.52, 0.355, tPos.z, 0, 0, 0, 1, 1, 1, true, false);
    batcher.addTRS(GEO.unitCyl, MAT.brass, tPos.x - 0.52, 0.028, tPos.z, 0, 0, 0, 0.38, 0.022, 0.38, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.brass, tPos.x + 0.52, 0.028, tPos.z, 0, 0, 0, 0.38, 0.022, 0.38, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.graphite, tPos.x, 0.784, tPos.z, 0, 0, 0, 0.92, 0.018, 0.52, false, false);

    // Meeting tabletop vignette — kept LOW (`y <= 0.91`) & around outer rim strictly clear of hovering `holoG` (`y = 1.14`)!
    // Low conference speakerphone puck + subtle status LED at front edge of central pad
    batcher.addTRS(GEO.unitCyl, MAT.graphite, tPos.x, 0.800, tPos.z + 0.21, 0, 0, 0, 0.125, 0.022, 0.125, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.aluminum, tPos.x, 0.812, tPos.z + 0.21, 0, 0, 0, 0.092, 0.004, 0.092, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.ledGreen, tPos.x, 0.815, tPos.z + 0.21, 0, 0, 0, 0.018, 0.004, 0.018, false, false);
    // Left outer wing: low ceramic succulent dish + glass water carafe (`MAT.partitionGlass`) + 2 tiny tumblers
    batcher.addTRS(GEO.unitCyl, MAT.ceramicSage, tPos.x - 0.72, 0.798, tPos.z + 0.04, 0, 0, 0, 0.145, 0.044, 0.145, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.soil, tPos.x - 0.72, 0.822, tPos.z + 0.04, 0, 0, 0, 0.12, 0.006, 0.12, false, false);
    [[-0.024, 0], [0.022, -0.016], [0.008, 0.022]].forEach(([dx, dz], si) => {
      batcher.addTRS(miniLeafGeo, si % 2 === 0 ? MAT.leafMid : MAT.leafOlive, tPos.x - 0.72 + dx, 0.842, tPos.z + 0.04 + dz, 0, si, 0, 0.56, 0.36, 0.56, false, false);
    });
    batcher.addTRS(GEO.unitCyl, MAT.partitionGlass, tPos.x - 0.56, 0.845, tPos.z - 0.14, 0, 0, 0, 0.082, 0.14, 0.082, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.wicker, tPos.x - 0.56, 0.918, tPos.z - 0.14, 0, 0, 0, 0.046, 0.022, 0.046, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.partitionGlass, tPos.x - 0.45, 0.806, tPos.z - 0.19, 0, 0, 0, 0.048, 0.062, 0.048, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.partitionGlass, tPos.x - 0.65, 0.806, tPos.z - 0.18, 0, 0, 0, 0.048, 0.062, 0.048, false, false);
    // Right outer wing: wooden coaster tray + 2 ceramic coffee cups
    batcher.addTRS(GEO.unitBox, MAT.walnut, tPos.x + 0.68, 0.781, tPos.z - 0.02, 0, 0.12, 0, 0.20, 0.012, 0.14, false, false);
    batcher.addTRS(GEO.cupCyl, MAT.mugs[0], tPos.x + 0.64, 0.818, tPos.z - 0.04, 0, 0, 0, 0.68, 0.72, 0.68, false, false);
    batcher.addTRS(GEO.cupCyl, MAT.mugs[1], tPos.x + 0.73, 0.818, tPos.z + 0.01, 0, 0, 0, 0.68, 0.72, 0.68, false, false);
    // Open notebooks & tiny colored pens neatly placed at seat positions around the perimeter
    [
      { dx: -0.44, dz: 0.25, ry: 0.20, col: MAT.books[0] },
      { dx: 0.44, dz: 0.25, ry: -0.24, col: MAT.books[1] },
      { dx: -0.18, dz: -0.29, ry: -0.06, col: MAT.books[3] },
      { dx: 0.36, dz: -0.26, ry: 0.18, col: MAT.books[2] },
    ].forEach((nb) => {
      batcher.addTRS(GEO.unitBox, nb.col, tPos.x + nb.dx, 0.779, tPos.z + nb.dz, 0, nb.ry, 0, 0.16, 0.008, 0.11, false, false);
      batcher.addTRS(GEO.unitBox, MAT.paperSheet, tPos.x + nb.dx, 0.784, tPos.z + nb.dz, 0, nb.ry, 0, 0.145, 0.005, 0.096, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.brass, tPos.x + nb.dx + 0.04, 0.789, tPos.z + nb.dz + 0.02, 0, nb.ry + 0.4, Math.PI / 2, 0.008, 0.095, 0.008, false, false);
    });

    // Conference chairs (contact shadows lifted to `y = 0.028` right on top of `confRug`!)
    for (const ch of mr.chairs) {
      const cp = tileCenter3D(ch.gx, ch.gy);
      addChair(cp.x, cp.z, facingToYaw(ch.facing), false, 0.028);
    }

    // Linear suspended warm overhead pendant fixture w/ brushed-brass end-caps + 2nd practical PointLight
    batcher.addTRS(GEO.unitBox, MAT.graphite, tPos.x, 2.82, tPos.z, 0, 0, 0, 2.1, 0.055, 0.085, true, false);
    batcher.addTRS(GEO.unitBox, MAT.brass, tPos.x - 1.06, 2.82, tPos.z, 0, 0, 0, 0.04, 0.062, 0.092, false, false);
    batcher.addTRS(GEO.unitBox, MAT.brass, tPos.x + 1.06, 2.82, tPos.z, 0, 0, 0, 0.04, 0.062, 0.092, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.brass, tPos.x - 0.78, 3.14, tPos.z, 0, 0, 0, 0.012, 0.65, 0.012, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.brass, tPos.x + 0.78, 3.14, tPos.z, 0, 0, 0, 0.012, 0.65, 0.012, false, false);
    const confBarMat = bag.mat(new THREE.MeshStandardMaterial({
      color: "#fff9ed",
      emissive: "#ffdfad",
      emissiveIntensity: 0.25,
      roughness: 0.2,
    }));
    batcher.addTRS(GEO.unitBox, confBarMat, tPos.x, 2.785, tPos.z, 0, 0, 0, 2.02, 0.02, 0.06, false, false);
    const confLight = new THREE.PointLight("#ffdfad", 0.15, 8.0, 1.45);
    confLight.position.set(tPos.x, 2.60, tPos.z);
    root.add(confLight);
    practicalLights.confLight = confLight;
    practicalLights.confBarMat = confBarMat;

    // Live Hovering Jewel-Tone 3D Holographic Territory Map (Vertex-Colored Merged -> ONLY 3 draw calls total!)
    const holoG = new THREE.Group();
    holoG.position.set(tPos.x, holoRefs.baseY, tPos.z);
    const ringMat = bag.mat(new THREE.MeshStandardMaterial({
      color: "#3b82f6",
      emissive: "#60a5fa",
      emissiveIntensity: 0.9,
      transparent: true,
      opacity: 0.72,
      roughness: 0.2,
      depthWrite: false,
    }));
    const holoRing = new THREE.Mesh(bag.geo(new THREE.TorusGeometry(0.56, 0.013, 8, 40)), ringMat);
    holoRing.rotation.x = Math.PI / 2;
    holoRing.scale.set(1.42, 0.82, 1);
    holoG.add(holoRing);
    holoRefs.ring = holoRing;
    holoRefs.mats.push(ringMat);

    const tmpHexGeo = new THREE.CylinderGeometry(0.86, 1.0, 1.0, 6);
    const tmpPinGeo = new THREE.OctahedronGeometry(0.046, 0);
    const islands = [
      { x: -0.40, z: -0.10, r: 0.21, h: 0.09, col: "#3b82f6" },
      { x: 0.10, z: -0.14, r: 0.22, h: 0.12, col: "#8b5cf6" },
      { x: 0.39, z: 0.14, r: 0.19, h: 0.08, col: "#f97316" },
      { x: -0.18, z: 0.16, r: 0.19, h: 0.07, col: "#22c55e" },
    ];
    const holoParts = [];
    const holoTempGeos = [tmpHexGeo, tmpPinGeo];
    islands.forEach((isl, idx) => {
      holoParts.push({ geo: tmpHexGeo, color: isl.col, matrix: makeTrsMatrix(isl.x, 0.06 + (idx % 2) * 0.025, isl.z, 0, idx * 0.65, 0, isl.r, isl.h, isl.r) });
      holoParts.push({ geo: tmpPinGeo, color: isl.col, matrix: makeTrsMatrix(isl.x, 0.23 + (idx % 2) * 0.035, isl.z) });
    });
    [[0, 1], [1, 2], [0, 3], [3, 2]].forEach(([a, b]) => {
      const p1 = new THREE.Vector3(islands[a].x, 0.12, islands[a].z);
      const p2 = new THREE.Vector3(islands[b].x, 0.12, islands[b].z);
      const mid = p1.clone().add(p2).multiplyScalar(0.5);
      mid.y += 0.13;
      const ag = new THREE.TubeGeometry(new THREE.QuadraticBezierCurve3(p1, mid, p2), 10, 0.007, 5, false);
      holoTempGeos.push(ag);
      holoParts.push({ geo: ag, color: "#60a5fa" });
    });
    const holoMapGeo = bag.geo(mergeColoredGeos(holoParts));
    holoTempGeos.forEach((tg) => tg.dispose());
    const holoJewelMat = bag.mat(new THREE.MeshBasicMaterial({
      color: "#ffffff",
      vertexColors: true,
      transparent: true,
      opacity: 0.80,
      depthWrite: false,
    }));
    holoRefs.mats.push(holoJewelMat);
    holoG.add(new THREE.Mesh(holoMapGeo, holoJewelMat));

    const coneMat = bag.mat(new THREE.MeshBasicMaterial({
      color: "#3b82f6",
      transparent: true,
      opacity: 0.11,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    }));
    holoRefs.mats.push(coneMat);
    const cone = new THREE.Mesh(bag.geo(new THREE.CylinderGeometry(0.64, 0.26, 0.36, 20, 1, true)), coneMat);
    cone.scale.set(1.32, 1, 0.78);
    cone.position.y = -0.15;
    holoG.add(cone);

    holoRefs.group = holoG;
    root.add(holoG);

    // Sprint Task Board mounted next to doorway + aluminum dry-erase marker tray w/ colored markers & eraser!
    const sbPos = tileCenter3D(mr.sprintBoard.gx, mr.sprintBoard.gy);
    const sbOut = mr.door.side === "south" ? 1 : -1;
    const sbZ = doorZ + sbOut * 0.07;
    const sbRotY = mr.door.side === "north" ? Math.PI : 0;
    batcher.addTRS(GEO.unitBox, MAT.aluminum, sbPos.x, 1.38, sbZ, 0, sbRotY, 0, 0.96, 0.68, 0.04, true, false);
    batcher.addTRS(GEO.unitBox, MAT.aluminum, sbPos.x, 1.032, sbZ + sbOut * 0.044, 0, 0, 0, 0.86, 0.022, 0.068, false, false);
    [MAT.accentMat, MAT.pillowA, MAT.leafDeep].forEach((mkMat, mi) => {
      batcher.addTRS(GEO.unitCyl, mkMat, sbPos.x - 0.22 + mi * 0.14, 1.052, sbZ + sbOut * 0.056, 0, 0, Math.PI / 2, 0.015, 0.095, 0.015, false, false);
    });
    batcher.addTRS(GEO.unitBox, MAT.graphite, sbPos.x + 0.24, 1.056, sbZ + sbOut * 0.056, 0, 0, 0, 0.095, 0.028, 0.042, false, false);
    const sbFace = freezeStatic(new THREE.Mesh(
      bag.geo(new THREE.PlaneGeometry(0.90, 0.62)),
      bag.mat(new THREE.MeshStandardMaterial({ map: sprintTex, roughness: 0.45 })),
    ));
    sbFace.position.set(sbPos.x, 1.38, sbZ + sbOut * 0.024);
    sbFace.rotation.y = sbRotY;
    sbFace.updateMatrix();
    root.add(sbFace);
  }

  // --- I. Boutique Specialty Espresso Bar (`layout.espressoBar` — Lived-In Café Vignette!) ---
  {
    const eb = layout.espressoBar;

    // Back credenza + recessed cabinet doors + brass pulls + sink + kettle + pastry cloche + bean jars + retro speaker!
    const credC = rectCenter3D(eb.credenza);
    const credW = eb.credenza.gw * 0.5 - 0.12;
    const credD = eb.credenza.gh * 0.6 - 0.04;
    addBatchedShadow(credC.x, credC.z, credW * 0.54, credD * 0.68, 0.012);
    batcher.addTRS(GEO.unitBox, MAT.counterFront, credC.x, 0.42, credC.z, 0, 0, 0, credW, 0.84, credD, true, true);
    batcher.addTRS(GEO.unitBox, MAT.brass, credC.x, 0.032, credC.z, 0, 0, 0, credW - 0.04, 0.064, credD - 0.04, false, false);
    batcher.addTRS(GEO.unitBox, MAT.counterStone, credC.x, 0.875, credC.z, 0, 0, 0, credW + 0.08, 0.07, credD + 0.06, true, true);
    batcher.addTRS(GEO.unitBox, MAT.brass, credC.x, 0.838, credC.z + 0.01, 0, 0, 0, credW + 0.05, 0.012, credD + 0.04, false, false);
    for (let i = 0; i < 4; i++) {
      const dx = credC.x - credW * 0.36 + i * (credW * 0.24);
      batcher.addTRS(GEO.unitBox, MAT.counterShade, dx, 0.44, credC.z + credD * 0.504, 0, 0, 0, credW * 0.20, 0.64, 0.014, false, false);
      batcher.addTRS(GEO.unitBox, MAT.brass, dx, 0.66, credC.z + credD * 0.522, 0, 0, 0, 0.18, 0.020, 0.026, false, false);
    }

    // Sink, gooseneck faucet & amber hand-soap pump bottle
    const sinkX = credC.x - credW * 0.31;
    batcher.addTRS(GEO.unitBox, MAT.graphite, sinkX, 0.915, credC.z, 0, 0, 0, 0.54, 0.02, 0.35, false, false);
    const faucetGeo = bag.geo(new THREE.TubeGeometry(new THREE.CatmullRomCurve3([
      new THREE.Vector3(sinkX, 0.91, credC.z - 0.17),
      new THREE.Vector3(sinkX, 1.24, credC.z - 0.17),
      new THREE.Vector3(sinkX, 1.28, credC.z - 0.04),
      new THREE.Vector3(sinkX, 1.16, credC.z + 0.01),
    ]), 10, 0.015, 7, false));
    batcher.addTRS(faucetGeo, MAT.chrome, 0, 0, 0, 0, 0, 0, 1, 1, 1, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.syrupAmber, sinkX + 0.33, 0.965, credC.z - 0.11, 0, 0, 0, 0.055, 0.105, 0.055, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.brass, sinkX + 0.33, 1.03, credC.z - 0.11, 0, 0, 0, 0.018, 0.03, 0.018, false, false);

    // Retro tabletop walnut studio speaker / turntable vignette + leaning mini frame on far-left credenza edge
    const spkX = credC.x - credW * 0.45 + 0.02;
    if (Math.abs(spkX - sinkX) > 0.36) {
      batcher.addTRS(GEO.unitBox, MAT.walnut, spkX, 0.98, credC.z - 0.02, 0, 0.16, 0, 0.24, 0.135, 0.16, true, false);
      batcher.addTRS(GEO.unitBox, MAT.throwBlanket, spkX + 0.008, 0.98, credC.z + 0.062, 0, 0.16, 0, 0.20, 0.10, 0.008, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.brass, spkX - 0.06, 1.055, credC.z - 0.02, 0, 0, 0, 0.026, 0.016, 0.026, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.brass, spkX + 0.05, 1.055, credC.z - 0.02, 0, 0, 0, 0.026, 0.016, 0.026, false, false);
    } else {
      // Compact retro wireless speaker between sink & kettle
      const midSpkX = sinkX + 0.56;
      batcher.addTRS(GEO.unitBox, MAT.walnut, midSpkX, 0.975, credC.z - 0.05, 0, 0.10, 0, 0.24, 0.125, 0.14, true, false);
      batcher.addTRS(GEO.unitBox, MAT.throwBlanket, midSpkX + 0.005, 0.975, credC.z + 0.022, 0, 0.10, 0, 0.20, 0.092, 0.008, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.brass, midSpkX - 0.05, 1.045, credC.z - 0.05, 0, 0, 0, 0.024, 0.014, 0.024, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.brass, midSpkX + 0.05, 1.045, credC.z - 0.05, 0, 0, 0, 0.024, 0.014, 0.024, false, false);
    }

    // Gooseneck Pour-Over Kettle + wooden tray w/ small stacked recipe folders on Credenza center
    const kettleX = credC.x + 0.06;
    batcher.addTRS(GEO.unitCyl, MAT.graphite, kettleX, 1.00, credC.z + 0.03, 0, 0, 0, 0.165, 0.175, 0.165, true, false);
    const kSpoutGeo = bag.geo(new THREE.TubeGeometry(new THREE.CatmullRomCurve3([
      new THREE.Vector3(kettleX + 0.08, 0.96, credC.z + 0.03),
      new THREE.Vector3(kettleX + 0.15, 1.02, credC.z + 0.03),
      new THREE.Vector3(kettleX + 0.17, 1.12, credC.z + 0.03),
    ]), 8, 0.009, 5, false));
    batcher.addTRS(kSpoutGeo, MAT.graphite, 0, 0, 0, 0, 0, 0, 1, 1, 1, false, false);
    batcher.addTRS(GEO.unitBox, MAT.walnut, kettleX - 0.095, 1.01, credC.z + 0.03, 0, 0, -0.15, 0.035, 0.11, 0.022, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.brass, kettleX, 1.098, credC.z + 0.03, 0, 0, 0, 0.042, 0.025, 0.042, false, false);

    // Pair of clear glass coffee bean storage jars w/ cork lids (`MAT.partitionGlass` — clean interior glass!)
    [0.36, 0.52].forEach((dx, ji) => {
      const jh = ji === 0 ? 0.19 : 0.145;
      batcher.addTRS(GEO.unitCyl, MAT.partitionGlass, credC.x + dx, 0.91 + jh * 0.5, credC.z - 0.08, 0, 0, 0, 0.115, jh, 0.115, false, false);
      batcher.addTRS(GEO.unitCyl, ji === 0 ? MAT.coffeeBean : MAT.syrupAmber, credC.x + dx, 0.91 + jh * 0.36, credC.z - 0.08, 0, 0, 0, 0.098, jh * 0.64, 0.098, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.wicker, credC.x + dx, 0.91 + jh + 0.014, credC.z - 0.08, 0, 0, 0, 0.105, 0.028, 0.105, false, false);
      batcher.addTRS(GEO.unitBox, MAT.paperSheet, credC.x + dx, 0.91 + jh * 0.48, credC.z - 0.021, 0, 0, 0, 0.068, 0.042, 0.004, false, false);
    });

    // Pastry Glass Cloche Dome (`MAT.partitionGlass`) with golden croissants, chocolate muffin & berry-glazed donut!
    const pastryX = credC.x + credW * 0.31;
    batcher.addTRS(GEO.unitCyl, MAT.walnut, pastryX, 0.928, credC.z + 0.03, 0, 0, 0, 0.45, 0.036, 0.45, false, false);
    const croissantGeo = bag.geo(new THREE.TorusGeometry(0.042, 0.018, 6, 10, Math.PI * 1.15));
    const donutGeo = bag.geo(new THREE.TorusGeometry(0.034, 0.015, 6, 12));
    [[-0.08, -0.04, 0.4], [0.07, -0.05, -0.6]].forEach(([px, pz, ry]) => {
      batcher.addTRS(croissantGeo, MAT.pastryGold, pastryX + px, 0.968, credC.z + 0.03 + pz, Math.PI / 2, ry, 0, 1.1, 1.0, 1.0, false, false);
    });
    // Mini chocolate muffin + pink berry-glazed donut
    batcher.addTRS(GEO.unitCyl, MAT.paperSheet, pastryX - 0.02, 0.968, credC.z + 0.10, 0, 0, 0, 0.065, 0.042, 0.065, false, false);
    batcher.addTRS(miniLeafGeo, MAT.pastryChoc, pastryX - 0.02, 0.996, credC.z + 0.10, 0, 0, 0, 0.72, 0.56, 0.72, false, false);
    batcher.addTRS(donutGeo, MAT.pastryBerry, pastryX + 0.08, 0.965, credC.z + 0.08, Math.PI / 2, 0, 0, 1, 1, 1, false, false);
    const clocheGeo = bag.geo(new THREE.SphereGeometry(0.20, 16, 12, 0, Math.PI * 2, 0, Math.PI * 0.52));
    batcher.addTRS(clocheGeo, MAT.partitionGlass, pastryX, 0.942, credC.z + 0.03, 0, 0, 0, 1, 1, 1, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.brass, pastryX, 1.152, credC.z + 0.03, 0, 0, 0, 0.045, 0.04, 0.045, false, false);

    // Stacked menu folders + vintage biscuit tin on far-right credenza edge
    const tinX = credC.x + credW * 0.44;
    batcher.addTRS(GEO.unitCyl, MAT.pillowA, tinX, 0.975, credC.z - 0.09, 0, 0, 0, 0.12, 0.125, 0.12, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.brass, tinX, 1.042, credC.z - 0.09, 0, 0, 0, 0.126, 0.016, 0.126, false, false);

    // Helper: dainty trailing mini pothos pot whose heart-shaped vines drape gracefully below a shelf edge!
    const addTrailingPothos = (px, py, pz, potMat, sideDir = 1) => {
      batcher.addTRS(GEO.cupCyl, potMat, px, py + 0.052, pz, 0, 0, 0, 1.25, 1.12, 1.25, true, false);
      batcher.addTRS(GEO.unitCyl, MAT.soil, px, py + 0.098, pz, 0, 0, 0, 0.10, 0.01, 0.10, false, false);
      // Crown leaves
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * Math.PI * 2 + 0.4;
        batcher.addTRS(miniLeafGeo, i % 2 === 0 ? MAT.leafMid : MAT.leafDeep, px + Math.cos(a) * 0.045, py + 0.122, pz + Math.sin(a) * 0.045, 0.2, a, 0, 0.65, 0.34, 0.50, false, false);
      }
      // 2 draping vine strands curving down past the shelf edge
      const strands = [
        { dx: sideDir * 0.055, dz: 0.095, len: 5, stepY: -0.058, swayX: sideDir * 0.018 },
        { dx: sideDir * 0.010, dz: 0.115, len: 4, stepY: -0.052, swayX: -sideDir * 0.014 },
      ];
      for (const st of strands) {
        for (let k = 0; k < st.len; k++) {
          const lx = px + st.dx + Math.sin(k * 1.1) * st.swayX;
          const ly = py + 0.095 + k * st.stepY;
          const lz = pz + st.dz + Math.min(k, 1) * 0.025;
          batcher.addTRS(miniLeafGeo, k % 2 === 0 ? MAT.leafMid : MAT.leafOlive, lx, ly, lz, 0.55, k * 0.8, 0, 0.52, 0.24, 0.38, false, false);
        }
      }
    };

    // Floating north wall shelves stocked with curated mug rows, tea/coffee tins, leaning recipe books & trailing pothos!
    if (ebNorthWall) {
      const shelfZ = -FLOOR_HALF_D + 0.32;
      const shelfCx = credC.x + 0.56;
      const shelfLen = credW * 0.68;
      const sLeft = shelfCx - shelfLen * 0.5;
      [1.76, 2.40].forEach((sy, sIdx) => {
        batcher.addTRS(GEO.unitBox, MAT.deskTop, shelfCx, sy, shelfZ, 0, 0, 0, shelfLen, 0.055, 0.30, true, true);
        // Slim brushed-brass underside shelf brackets
        [-shelfLen * 0.34, shelfLen * 0.34].forEach((bx) => {
          batcher.addTRS(GEO.unitBox, MAT.brass, shelfCx + bx, sy - 0.065, shelfZ - 0.06, 0, 0, 0, 0.025, 0.085, 0.14, false, false);
        });
        const topY = sy + 0.028;
        if (sIdx === 0) {
          // Lower shelf: colorful mug row (stacked pairs + singles) + vintage tea tins + ceramic pour-over dripper
          for (let k = 0; k < 5; k++) {
            const mx = sLeft + 0.20 + k * 0.22;
            batcher.addTRS(GEO.cupCyl, MAT.mugs[k % MAT.mugs.length], mx, topY + 0.046, shelfZ + 0.02, 0, 0, 0, 1.0, 1.0, 1.0, false, false);
            if (k === 1 || k === 3) {
              batcher.addTRS(GEO.cupCyl, MAT.mugs[(k + 2) % MAT.mugs.length], mx, topY + 0.132, shelfZ + 0.02, 0, 0, 0, 0.95, 0.92, 0.95, false, false);
            }
          }
          // 3 labeled coffee/tea canister tins
          [MAT.ceramicSage, MAT.terracottaPot, MAT.pillowSlate].forEach((tm, ti) => {
            const tx = sLeft + 1.38 + ti * 0.22;
            const th = ti === 1 ? 0.19 : 0.155;
            batcher.addTRS(GEO.unitCyl, tm, tx, topY + th * 0.5, shelfZ - 0.01, 0, 0, 0, 0.125, th, 0.125, false, false);
            batcher.addTRS(GEO.unitCyl, MAT.brass, tx, topY + th + 0.01, shelfZ - 0.01, 0, 0, 0, 0.13, 0.018, 0.13, false, false);
          });
          // Small trailing pothos pot on right end
          addTrailingPothos(sLeft + shelfLen - 0.18, topY, shelfZ + 0.01, MAT.ceramicCream, 1);
        } else {
          // Upper shelf: trailing pothos on left + leaning recipe/art books + ceramic vessels + tall bean jar
          addTrailingPothos(sLeft + 0.20, topY, shelfZ + 0.01, MAT.terracottaPot, -1);
          // Upright & gently leaning recipe book cluster
          [0, 1, 2, 3].forEach((bi) => {
            const bx = sLeft + 0.58 + bi * 0.058;
            const bh = 0.22 + (bi % 2) * 0.045;
            const tilt = bi === 3 ? -0.22 : 0;
            batcher.addTRS(GEO.unitBox, MAT.books[bi % MAT.books.length], bx + (bi === 3 ? 0.035 : 0), topY + bh * 0.5, shelfZ, 0, 0, tilt, 0.042, bh, 0.17, false, false);
          });
          // Horizontal stacked art cookbooks + mini brass bowl
          batcher.addTRS(GEO.unitBox, MAT.books[4], sLeft + 1.14, topY + 0.018, shelfZ + 0.01, 0, 0.08, 0, 0.22, 0.036, 0.17, false, false);
          batcher.addTRS(GEO.unitBox, MAT.books[5], sLeft + 1.14, topY + 0.048, shelfZ + 0.01, 0, -0.05, 0, 0.19, 0.026, 0.15, false, false);
          batcher.addTRS(GEO.unitCyl, MAT.brass, sLeft + 1.14, topY + 0.085, shelfZ + 0.01, 0, 0, 0, 0.10, 0.048, 0.10, false, false);
          // Pair of decorative café ceramic pitchers / glass bean jar
          batcher.addTRS(GEO.unitCyl, MAT.ceramicCream, sLeft + 1.54, topY + 0.11, shelfZ, 0, 0, 0, 0.12, 0.22, 0.12, false, false);
          batcher.addTRS(GEO.unitCyl, MAT.partitionGlass, sLeft + 1.78, topY + 0.095, shelfZ, 0, 0, 0, 0.115, 0.19, 0.115, false, false);
          batcher.addTRS(GEO.unitCyl, MAT.coffeeBean, sLeft + 1.78, topY + 0.068, shelfZ, 0, 0, 0, 0.098, 0.12, 0.098, false, false);
          batcher.addTRS(GEO.unitCyl, MAT.wicker, sLeft + 1.78, topY + 0.202, shelfZ, 0, 0, 0, 0.105, 0.024, 0.105, false, false);
          batcher.addTRS(GEO.cupCyl, MAT.mugs[2], sLeft + shelfLen - 0.18, topY + 0.065, shelfZ + 0.01, 0, 0, 0, 1.2, 1.35, 1.2, false, false);
        }
      });
    }

    // Hero Honed-Stone Espresso Island Bar (`eb.counter`) + Fluted Wood Ribs + Horizontal Brass Footrest Rail!
    const barC = rectCenter3D(eb.counter);
    const barW = eb.counter.gw * 0.5 - 0.06;
    const barD = eb.counter.gh * 0.6 + 0.16;
    addBatchedShadow(barC.x, barC.z, barW * 0.57, barD * 0.68, 0.012);

    const islandBaseGeo = bag.geo(new RoundedBoxGeometry(barW, 0.92, barD - 0.10, 2, 0.036));
    batcher.addTRS(islandBaseGeo, MAT.counterFront, barC.x, 0.46, barC.z, 0, 0, 0, 1, 1, 1, true, true);

    const ribCount = Math.max(14, Math.floor((barW - 0.14) / 0.13));
    for (let i = 0; i < ribCount; i++) {
      const rx = barC.x - barW * 0.47 + (i / Math.max(1, ribCount - 1)) * (barW * 0.94);
      batcher.addTRS(GEO.ribCyl, MAT.counterShade, rx, 0.46, barC.z + (barD - 0.10) * 0.506, 0, 0, 0, 0.92, 0.96, 0.92, false, false);
    }

    const stoneTopGeo = bag.geo(new RoundedBoxGeometry(barW + 0.14, 0.095, barD + 0.12, 2, 0.032));
    batcher.addTRS(stoneTopGeo, MAT.counterStone, barC.x, 0.97, barC.z + 0.03, 0, 0, 0, 1, 1, 1, true, true);
    // Crisp recessed brass shadow-gap reveal separating warm fluted wood apron from honed quartz top
    batcher.addTRS(GEO.unitBox, MAT.brass, barC.x, 0.920, barC.z + 0.02, 0, 0, 0, barW + 0.08, 0.014, barD + 0.05, false, false);
    batcher.addTRS(GEO.unitBox, MAT.brass, barC.x, 0.032, barC.z, 0, 0, 0, barW - 0.04, 0.065, barD - 0.06, false, false);

    // Slim brushed-brass footrest rail + 3 standoff brackets spanning island bar front!
    const railZ = barC.z + (barD - 0.10) * 0.50 + 0.12;
    batcher.addTRS(GEO.unitCyl, MAT.brass, barC.x, 0.19, railZ, 0, 0, Math.PI / 2, 0.024, barW - 0.20, 0.024, false, false);
    [-barW * 0.38, 0, barW * 0.38].forEach((bx) => {
      batcher.addTRS(GEO.unitCyl, MAT.brass, barC.x + bx, 0.19, railZ - 0.06, Math.PI / 2, 0, 0, 0.018, 0.12, 0.018, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.brass, barC.x + bx, 0.095, railZ, 0, 0, 0, 0.018, 0.19, 0.018, false, false);
    });

    // La Marzocco Espresso Machine + Pressure Gauge + Steam Wand + Top Warming Mug Stack!
    const ex = barC.x + 0.42;
    const ez = barC.z - 0.02;
    const espBodyGeo = bag.geo(new RoundedBoxGeometry(0.68, 0.38, 0.42, 1, 0.03));
    batcher.addTRS(espBodyGeo, MAT.chrome, ex, 1.21, ez, 0, 0, 0, 1, 1, 1, true, false);
    batcher.addTRS(GEO.unitBox, MAT.matteWhite, ex, 1.20, ez - 0.02, 0, 0, 0, 0.70, 0.24, 0.30, false, false);
    batcher.addTRS(GEO.unitBox, MAT.walnut, ex, 1.385, ez + 0.16, 0, 0, 0, 0.64, 0.024, 0.055, false, false);
    // Pressure gauge dial centered on front faceplate
    batcher.addTRS(GEO.unitCyl, MAT.brass, ex, 1.27, ez + 0.214, Math.PI / 2, 0, 0, 0.072, 0.016, 0.072, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.paperSheet, ex, 1.27, ez + 0.223, Math.PI / 2, 0, 0, 0.054, 0.004, 0.054, false, false);
    // Articulated chrome steam wand on right side
    batcher.addTRS(GEO.unitCyl, MAT.chrome, ex + 0.29, 1.18, ez + 0.22, 0.24, 0, -0.18, 0.012, 0.17, 0.012, false, false);
    [-0.16, 0.16].forEach((gx, gi) => {
      batcher.addTRS(GEO.unitCyl, MAT.chrome, ex + gx, 1.24, ez + 0.20, 0, 0, 0, 0.11, 0.07, 0.11, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.walnut, ex + gx, 1.20, ez + 0.29, Math.PI / 2, 0, 0, 0.032, 0.14, 0.032, false, false);
      batcher.addTRS(GEO.cupCyl, gi === 0 ? MAT.ceramicCream : MAT.mugs[1], ex + gx, 1.07, ez + 0.20, 0, 0, 0, 0.76, 0.72, 0.76, false, false);
    });
    // Top warming tray stacked espresso & cappuccino cups
    [-0.20, -0.06, 0.08, 0.21].forEach((cx, ci) => {
      batcher.addTRS(GEO.cupCyl, MAT.mugs[ci % MAT.mugs.length], ex + cx, 1.432, ez - 0.04, Math.PI, 0, 0, 0.74, 0.70, 0.74, false, false);
      if (ci % 2 === 0) {
        batcher.addTRS(GEO.cupCyl, MAT.ceramicCream, ex + cx, 1.495, ez - 0.04, Math.PI, 0, 0, 0.68, 0.65, 0.68, false, false);
      }
    });
    batcher.addTRS(GEO.unitBox, MAT.graphite, ex, 1.035, ez + 0.21, 0, 0, 0, 0.64, 0.03, 0.14, false, false);
    espressoSteamOrigin.set(ex, 1.48, ez + 0.18);

    // 3 Flavored Syrup Bottles w/ Brass Pump Dispensers tucked neatly right of espresso machine!
    [MAT.syrupAmber, MAT.syrupCaramel, MAT.syrupMatcha].forEach((sm, si) => {
      const sx = ex + 0.52 + si * 0.09;
      batcher.addTRS(GEO.unitCyl, sm, sx, 1.115, ez - 0.06 + (si % 2) * 0.04, 0, 0, 0, 0.062, 0.19, 0.062, false, false);
      batcher.addTRS(GEO.unitBox, MAT.paperSheet, sx, 1.105, ez - 0.028 + (si % 2) * 0.04, 0, 0, 0, 0.044, 0.065, 0.004, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.brass, sx, 1.23, ez - 0.06 + (si % 2) * 0.04, 0, 0, 0, 0.018, 0.048, 0.018, false, false);
      batcher.addTRS(GEO.unitBox, MAT.brass, sx, 1.252, ez - 0.04 + (si % 2) * 0.04, 0, 0, 0, 0.012, 0.010, 0.042, false, false);
    });
    // Wooden napkin holder beside syrup bottles
    const napX = ex + 0.64;
    batcher.addTRS(GEO.unitBox, MAT.walnut, napX, 1.055, barC.z + 0.16, 0, -0.18, 0, 0.13, 0.075, 0.055, false, false);
    batcher.addTRS(GEO.unitBox, MAT.paperSheet, napX, 1.072, barC.z + 0.16, 0, -0.18, 0, 0.115, 0.085, 0.032, false, false);

    // Specialty Espresso Bean Grinder (metallic base + clean `MAT.partitionGlass` bean hopper!)
    const grX = ex - 0.52;
    batcher.addTRS(GEO.unitBox, MAT.graphite, grX, 1.14, ez + 0.02, 0, 0, 0, 0.18, 0.24, 0.20, true, false);
    batcher.addTRS(GEO.unitCyl, MAT.chrome, grX, 1.18, ez + 0.11, 0.3, 0, 0, 0.04, 0.10, 0.04, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.partitionGlass, grX, 1.35, ez + 0.02, 0, 0, 0, 0.16, 0.18, 0.16, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.coffeeBean, grX, 1.31, ez + 0.02, 0, 0, 0, 0.135, 0.10, 0.135, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.graphite, grX, 1.445, ez + 0.02, 0, 0, 0, 0.165, 0.018, 0.165, false, false);

    // V60 Pour-over Carafe w/ Conical Dripper & Walnut Collar (`MAT.partitionGlass`!)
    const vX = barC.x - 0.64;
    const v60ConeGeo = bag.geo(new THREE.CylinderGeometry(0.088, 0.022, 0.095, 12));
    batcher.addTRS(GEO.unitCyl, MAT.partitionGlass, vX, 1.095, barC.z + 0.02, 0, 0, 0, 0.15, 0.15, 0.15, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.coffeeBean, vX, 1.06, barC.z + 0.02, 0, 0, 0, 0.125, 0.068, 0.125, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.walnut, vX, 1.155, barC.z + 0.02, 0, 0, 0, 0.105, 0.032, 0.105, false, false);
    batcher.addTRS(v60ConeGeo, MAT.ceramicCream, vX, 1.215, barC.z + 0.02, 0, 0, 0, 1, 1, 1, false, false);
    // Serving tray w/ ready oat-latte cup beside V60
    batcher.addTRS(GEO.unitBox, MAT.deskEdge, barC.x - 0.36, 1.028, barC.z + 0.12, 0, 0.08, 0, 0.22, 0.014, 0.15, false, false);
    batcher.addTRS(GEO.cupCyl, MAT.mugs[3], barC.x - 0.36, 1.068, barC.z + 0.12, 0, 0, 0, 0.78, 0.78, 0.78, false, false);

    // Crisp Chalkboard Café Menu Card on Walnut A-Frame Easel (+1 draw call for legible menu!)
    const mX = barC.x - 1.06;
    const mZ = barC.z + 0.08;
    const mRx = -0.20;
    const mRy = 0.26;
    batcher.addTRS(GEO.unitBox, MAT.walnut, mX, 1.195, mZ, mRx, mRy, 0, 0.29, 0.35, 0.022, true, false);
    batcher.addTRS(GEO.unitBox, MAT.walnut, mX - 0.018, 1.175, mZ - 0.085, 0.26, mRy, 0, 0.22, 0.30, 0.016, false, false);
    const menuFace = freezeStatic(new THREE.Mesh(
      bag.geo(new THREE.PlaneGeometry(0.25, 0.31)),
      bag.mat(new THREE.MeshStandardMaterial({ map: menuTex, roughness: 0.84 })),
    ));
    menuFace.position.set(mX + Math.sin(mRy) * 0.014, 1.198, mZ + Math.cos(mRy) * 0.014);
    menuFace.rotation.set(mRx, mRy, 0, "YXZ");
    menuFace.updateMatrix();
    root.add(menuFace);

    // Slim matte dual recycling / waste bin tucked tightly beside right end of counter (clear of stools!)
    const binX = barC.x + barW * 0.5 + 0.21;
    const binZ = barC.z - 0.02;
    addBatchedShadow(binX, binZ, 0.20, 0.20, 0.012);
    batcher.addTRS(GEO.unitBox, MAT.graphite, binX, 0.24, binZ, 0, 0, 0, 0.31, 0.48, 0.27, true, true);
    batcher.addTRS(GEO.unitBox, MAT.ceramicCream, binX, 0.488, binZ, 0, 0, 0, 0.32, 0.022, 0.28, false, false);
    // Dual color-coded recycling (sage green) & general waste (slate) lid tabs
    batcher.addTRS(GEO.unitBox, MAT.leafMid, binX - 0.072, 0.502, binZ, 0, 0, 0, 0.115, 0.008, 0.16, false, false);
    batcher.addTRS(GEO.unitBox, MAT.pillowA, binX + 0.072, 0.502, binZ, 0, 0, 0, 0.115, 0.008, 0.16, false, false);
    batcher.addTRS(GEO.unitBox, MAT.brass, binX, 0.04, binZ + 0.138, 0, 0, 0, 0.14, 0.018, 0.012, false, false);

    // Pale-oak barstools with brass footrests (contact shadow lifted above limestone tile inlay!)
    const footrestGeo = bag.geo(new THREE.TorusGeometry(0.15, 0.011, 6, 18));
    const stoolSeatGeo = bag.geo(new THREE.CylinderGeometry(0.20, 0.18, 0.055, 16));
    for (const st of eb.stools) {
      const sp = tileCenter3D(st.gx, st.gy);
      addBatchedShadow(sp.x, sp.z, 0.27, 0.27, 0.012);
      batcher.addTRS(stoolSeatGeo, MAT.deskTop, sp.x, 0.64, sp.z, 0, 0, 0, 1, 1, 1, true, true);
      batcher.addTRS(GEO.unitCyl, MAT.chairCushion, sp.x, 0.672, sp.z, 0, 0, 0, 0.34, 0.018, 0.34, false, false);
      for (let k = 0; k < 4; k++) {
        const a = (k / 4) * Math.PI * 2 + Math.PI / 4;
        batcher.addTRS(GEO.taperLeg, MAT.walnut, sp.x + Math.cos(a) * 0.135, 0.32, sp.z + Math.sin(a) * 0.135, -Math.sin(a) * 0.08, 0, Math.cos(a) * 0.08, 0.85, 0.65, 0.85, true, false);
      }
      batcher.addTRS(footrestGeo, MAT.brass, sp.x, 0.22, sp.z, Math.PI / 2, 0, 0, 1, 1, 1, false, false);
    }

    // 3 Warm Brushed-Brass Globe Pendant Lamps (sharing 1 central PointLight + 3 emissive globes + 3 additive halos + warm counter pool!)
    const sharedGlobeMat = bag.mat(new THREE.MeshStandardMaterial({
      color: "#fff8ec",
      emissive: "#ffb24f",
      emissiveIntensity: 0.25,
      roughness: 0.20,
      metalness: 0.02,
    }));
    const sharedHaloMat = bag.mat(new THREE.SpriteMaterial({
      map: steamTex,
      color: "#ffba5c",
      transparent: true,
      opacity: 0.0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }));
    const globeGeo = bag.geo(new THREE.SphereGeometry(0.165, 16, 12));
    practicalLights.barPendantGlobes.push(sharedGlobeMat);
    practicalLights.barPendantHalos.push(sharedHaloMat);

    for (const p of eb.pendants) {
      const pp = tileCenter3D(p.gx, p.gy);
      batcher.addTRS(GEO.unitCyl, MAT.graphite, pp.x, 3.50, barC.z, 0, 0, 0, 0.016, 1.60, 0.016, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.brass, pp.x, 2.82, barC.z, 0, 0, 0, 0.15, 0.11, 0.15, false, false);
      batcher.addTRS(globeGeo, sharedGlobeMat, pp.x, 2.68, barC.z, 0, 0, 0, 1, 1, 1, false, false);
      const halo = new THREE.Sprite(sharedHaloMat);
      halo.position.set(pp.x, 2.68, barC.z);
      halo.scale.set(1.15, 1.15, 1);
      halo.visible = false;
      freezeStatic(halo);
      root.add(halo);
      practicalLights.barHaloSprites.push(halo);
    }

    // 1st practical PointLight illuminating the entire Espresso Bar warmly!
    const barLight = new THREE.PointLight("#ffb04a", 0.15, 9.6, 1.35);
    barLight.position.set(barC.x, 2.40, barC.z + 0.15);
    root.add(barLight);
    practicalLights.barLight = barLight;

    const barPoolMat = bag.mat(new THREE.MeshBasicMaterial({
      map: warmGlowTex,
      color: "#ffbc62",
      transparent: true,
      opacity: 0.0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }));
    const barPool = new THREE.Mesh(GEO.unitPlane, barPoolMat);
    barPool.position.set(barC.x, 1.024, barC.z + 0.03);
    barPool.rotation.x = -Math.PI / 2;
    barPool.scale.set(barW * 1.05, barD * 1.15, 1);
    barPool.visible = false;
    freezeStatic(barPool);
    root.add(barPool);
    practicalLights.barPoolMesh = barPool;
    practicalLights.barPoolMat = barPoolMat;

    // Optional Cafe Bistro Table + 2 Chairs + bud vase, latte, iced coffee, pastry saucer & open compact laptop!
    if (eb.bistroTable) {
      const btPos = rectCenter3D(eb.bistroTable.solidRect);
      addBatchedShadow(btPos.x, btPos.z, 0.48, 0.36, 0.012);
      batcher.addTRS(GEO.unitCyl, MAT.counterStone, btPos.x, 0.72, btPos.z, 0, 0, 0, 0.88, 0.045, 0.62, true, true);
      batcher.addTRS(GEO.unitCyl, MAT.brass, btPos.x, 0.70, btPos.z, 0, 0, 0, 0.89, 0.012, 0.63, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.brass, btPos.x, 0.35, btPos.z, 0, 0, 0, 0.075, 0.70, 0.075, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.graphite, btPos.x, 0.018, btPos.z, 0, 0, 0, 0.44, 0.03, 0.44, false, false);
      // Tiny ceramic bud vase + botanical sprig
      batcher.addTRS(GEO.unitCyl, MAT.ceramicSage, btPos.x + 0.02, 0.785, btPos.z - 0.14, 0, 0, 0, 0.068, 0.095, 0.068, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.leafDeep, btPos.x + 0.02, 0.865, btPos.z - 0.14, 0.12, 0, -0.1, 0.010, 0.11, 0.010, false, false);
      batcher.addTRS(miniLeafGeo, MAT.leafMid, btPos.x + 0.035, 0.905, btPos.z - 0.13, 0, 0.5, 0, 0.46, 0.24, 0.32, false, false);
      // Latte cup on saucer + golden mini pastry
      batcher.addTRS(GEO.unitCyl, MAT.ceramicCream, btPos.x + 0.22, 0.747, btPos.z + 0.06, 0, 0, 0, 0.14, 0.010, 0.14, false, false);
      batcher.addTRS(GEO.cupCyl, MAT.mugs[1], btPos.x + 0.22, 0.785, btPos.z + 0.06, 0, 0, 0, 0.78, 0.78, 0.78, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.ceramicCream, btPos.x + 0.06, 0.747, btPos.z + 0.14, 0, 0, 0, 0.14, 0.008, 0.14, false, false);
      batcher.addTRS(croissantGeo, MAT.pastryGold, btPos.x + 0.06, 0.768, btPos.z + 0.14, Math.PI / 2, 0.5, 0, 0.82, 0.82, 0.82, false, false);
      // Iced coffee glass (`MAT.partitionGlass`) + straw + compact open laptop on left side
      batcher.addTRS(GEO.unitCyl, MAT.partitionGlass, btPos.x - 0.20, 0.79, btPos.z - 0.10, 0, 0, 0, 0.062, 0.105, 0.062, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.syrupCaramel, btPos.x - 0.20, 0.778, btPos.z - 0.10, 0, 0, 0, 0.052, 0.072, 0.052, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.brass, btPos.x - 0.19, 0.845, btPos.z - 0.10, 0.12, 0, -0.18, 0.007, 0.09, 0.007, false, false);
      batcher.addTRS(GEO.unitBox, MAT.aluminum, btPos.x - 0.18, 0.749, btPos.z + 0.08, 0, 0.42, 0, 0.21, 0.009, 0.145, false, false);
      batcher.addTRS(GEO.unitBox, MAT.aluminum, btPos.x - 0.22, 0.818, btPos.z + 0.02, -0.26, 0.42, 0, 0.21, 0.14, 0.008, false, false);
      batcher.addTRS(GEO.unitBox, MAT.screenDark, btPos.x - 0.216, 0.818, btPos.z + 0.025, -0.26, 0.42, 0, 0.186, 0.118, 0.003, false, false);

      for (const bc of eb.bistroTable.chairs) {
        const cp = tileCenter3D(bc.gx, bc.gy);
        const yaw = facingToYaw(bc.facing);
        addBatchedShadow(cp.x, cp.z, 0.24, 0.24, 0.012);
        _chairPos.set(cp.x, 0, cp.z);
        _chairEuler.set(0, yaw, 0);
        _chairQuat.setFromEuler(_chairEuler);
        _chairMat4.compose(_chairPos, _chairQuat, _chairScale);
        batcher.addTRS(stoolSeatGeo, MAT.deskTop, 0, 0.44, 0, 0, 0, 0, 0.95, 0.85, 0.95, true, true, _chairMat4);
        batcher.addTRS(GEO.unitBox, MAT.walnut, 0, 0.64, -0.17, 0, 0, 0, 0.34, 0.30, 0.045, true, false, _chairMat4);
        for (let k = 0; k < 4; k++) {
          const a = (k / 4) * Math.PI * 2 + Math.PI / 4;
          batcher.addTRS(GEO.taperLeg, MAT.graphite, Math.cos(a) * 0.13, 0.22, Math.sin(a) * 0.13, 0, 0, 0, 0.65, 0.44, 0.65, false, false, _chairMat4);
        }
      }
    }
  }

  // --- J. Cozy Lounge (`layout.lounge` — Geometric Fringe Rug + Rich Sofa + Tray Vignette + Pouf & Rattan Basket!) ---
  {
    const lg = layout.lounge;
    const rugC = rectCenter3D(lg.rug);
    const rugW = lg.rug.gw * 0.5 - 0.18;
    const rugD = lg.rug.gh * 0.6 - 0.16;

    const rug = freezeStatic(new THREE.Mesh(
      bag.geo(new RoundedBoxGeometry(rugW, 0.024, rugD, 1, 0.008)),
      bag.mat(new THREE.MeshStandardMaterial({ map: loungeRugTex, roughness: 0.93 })),
    ));
    rug.position.set(rugC.x, 0.012, rugC.z);
    rug.receiveShadow = true;
    rug.updateMatrix();
    root.add(rug);

    // Clean narrow woven cream hem trim along left & right rug ends (calm architectural edge, 0 extra draw calls!)
    batcher.addTRS(GEO.unitBox, MAT.throwBlanket, rugC.x - rugW * 0.5 - 0.028, 0.007, rugC.z, 0, 0, 0, 0.056, 0.010, rugD - 0.04, false, true);
    batcher.addTRS(GEO.unitBox, MAT.throwBlanket, rugC.x + rugW * 0.5 + 0.028, 0.007, rugC.z, 0, 0, 0, 0.056, 0.010, rugD - 0.04, false, true);

    // Sculpted Curved Scandinavian Sofa (rich theme-accent upholstery + tapered walnut feet!)
    const sofaC = rectCenter3D(lg.sofa);
    const sofaW = lg.sofa.gw * 0.5 + 0.14;
    const sz = sofaC.z + 0.14;
    addBatchedShadow(sofaC.x, sz, sofaW * 0.56, 0.48, 0.029);

    const sofaBaseGeo = bag.geo(new RoundedBoxGeometry(sofaW, 0.10, 0.78, 1, 0.03));
    batcher.addTRS(sofaBaseGeo, MAT.walnut, sofaC.x, 0.12, sz, 0, 0, 0, 1, 1, 1, true, true);
    [[-sofaW * 0.44, -0.30], [sofaW * 0.44, -0.30], [-sofaW * 0.44, 0.30], [sofaW * 0.44, 0.30]].forEach(([lx, lz]) => {
      batcher.addTRS(GEO.taperLeg, MAT.walnut, sofaC.x + lx, 0.05, sz + lz, 0, 0, 0, 1.0, 0.08, 1.0, false, false);
    });

    const cw = (sofaW - 0.22) / 3;
    const tmpCush = new RoundedBoxGeometry(cw - 0.03, 0.24, 0.74, 2, 0.085);
    const tmpBack = new RoundedBoxGeometry(sofaW, 0.44, 0.24, 2, 0.10);
    const tmpArm = new RoundedBoxGeometry(0.22, 0.34, 0.74, 2, 0.09);
    const sofaUpholsteryGeo = bag.geo(mergeNormalizedGeos([
      { geo: tmpCush, matrix: makeTrsMatrix(sofaC.x - sofaW * 0.5 + 0.11 + cw * 0.5, 0.28, sz + 0.03) },
      { geo: tmpCush, matrix: makeTrsMatrix(sofaC.x - sofaW * 0.5 + 0.11 + cw * 1.5, 0.28, sz + 0.03) },
      { geo: tmpCush, matrix: makeTrsMatrix(sofaC.x - sofaW * 0.5 + 0.11 + cw * 2.5, 0.28, sz + 0.03) },
      { geo: tmpBack, matrix: makeTrsMatrix(sofaC.x, 0.52, sz - 0.26) },
      { geo: tmpArm, matrix: makeTrsMatrix(sofaC.x - sofaW * 0.5 + 0.11, 0.45, sz + 0.01) },
      { geo: tmpArm, matrix: makeTrsMatrix(sofaC.x + sofaW * 0.5 - 0.11, 0.45, sz + 0.01) },
    ]));
    [tmpCush, tmpBack, tmpArm].forEach((g) => g.dispose());
    batcher.addTRS(sofaUpholsteryGeo, MAT.sofaMain, 0, 0, 0, 0, 0, 0, 1, 1, 1, true, true);
    // Subtle deeper seat-crevice seam bars between the 3 cushions for tactile depth
    [-cw * 0.5, cw * 0.5].forEach((dx) => {
      batcher.addTRS(GEO.unitBox, MAT.sofaShade, sofaC.x + dx, 0.29, sz + 0.06, 0, 0, 0, 0.022, 0.22, 0.68, false, false);
    });

    // Cozy Draped Knitted Throw Blanket (contrasting cream/oatmeal w/ warm stripe border!) over right armrest
    const blanketX = sofaC.x + sofaW * 0.5 - 0.11;
    const tmpBlanketTop = new RoundedBoxGeometry(0.27, 0.056, 0.48, 1, 0.026);
    const tmpBlanketDrop = new RoundedBoxGeometry(0.056, 0.36, 0.44, 1, 0.024);
    const tmpBlanketIn = new RoundedBoxGeometry(0.048, 0.18, 0.42, 1, 0.020);
    const blanketGeo = bag.geo(mergeNormalizedGeos([
      { geo: tmpBlanketTop, matrix: makeTrsMatrix(blanketX, 0.625, sz + 0.05, 0, 0.07, 0) },
      { geo: tmpBlanketDrop, matrix: makeTrsMatrix(blanketX + 0.116, 0.455, sz + 0.05, 0, 0.07, -0.06) },
      { geo: tmpBlanketIn, matrix: makeTrsMatrix(blanketX - 0.112, 0.535, sz + 0.05, 0, 0.07, 0.12) },
    ]));
    [tmpBlanketTop, tmpBlanketDrop, tmpBlanketIn].forEach((g) => g.dispose());
    batcher.addTRS(blanketGeo, MAT.throwBlanket, 0, 0, 0, 0, 0, 0, 1, 1, 1, true, false);
    // Subtle woven accent stripe on blanket drop hem
    batcher.addTRS(GEO.unitBox, MAT.pillowA, blanketX + 0.132, 0.33, sz + 0.05, 0, 0.07, -0.06, 0.036, 0.042, 0.43, false, false);

    // 4 Rich Theme-Accent Throw Pillows (layered contrast — zero pale white-on-white!)
    const pilGeo = bag.geo(new RoundedBoxGeometry(0.32, 0.28, 0.12, 1, 0.05));
    const lumbarGeo = bag.geo(new RoundedBoxGeometry(0.34, 0.19, 0.10, 1, 0.042));
    batcher.addTRS(pilGeo, MAT.pillowA, sofaC.x - sofaW * 0.33, 0.52, sz - 0.08, -0.22, 0.42, 0, 1, 1, 1, true, false);
    batcher.addTRS(pilGeo, MAT.pillowSlate, sofaC.x - sofaW * 0.18, 0.50, sz - 0.02, -0.26, 0.22, 0, 0.88, 0.86, 0.92, true, false);
    batcher.addTRS(pilGeo, MAT.pillowB, sofaC.x + sofaW * 0.28, 0.52, sz - 0.08, -0.22, -0.36, 0, 1, 1, 1, true, false);
    batcher.addTRS(lumbarGeo, MAT.pillowA, sofaC.x + 0.04, 0.46, sz - 0.06, -0.20, -0.08, 0, 1, 1, 1, true, false);

    // Organic Walnut Oval Coffee Table + Serving Tray + Mugs on Coasters + Open Magazine + Art Books + Bud Vase w/ Olive Sprig!
    const ctC = rectCenter3D(lg.coffeeTable);
    addBatchedShadow(ctC.x, ctC.z, 0.62, 0.38, 0.029);
    const ctTopGeo = bag.geo(new THREE.CylinderGeometry(0.31, 0.29, 0.048, 24));
    batcher.addTRS(ctTopGeo, MAT.walnut, ctC.x, 0.36, ctC.z, 0, 0, 0, 1.72, 1, 0.98, true, true);
    batcher.addTRS(ctTopGeo, MAT.deskEdge, ctC.x, 0.19, ctC.z, 0, 0, 0, 1.32, 0.45, 0.72, false, true);
    [[-0.34, -0.15], [0.34, -0.15], [-0.34, 0.15], [0.34, 0.15]].forEach(([lx, lz]) => {
      batcher.addTRS(GEO.taperLeg, MAT.walnut, ctC.x + lx, 0.175, ctC.z + lz, 0, 0, 0, 0.88, 0.35, 0.88, true, false);
    });
    // Wooden serving tray w/ 2 ceramic coffee mugs on coasters
    const trX = ctC.x + 0.18;
    const trZ = ctC.z + 0.05;
    batcher.addTRS(GEO.unitBox, MAT.deskTop, trX, 0.392, trZ, 0, -0.16, 0, 0.29, 0.016, 0.20, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.wicker, trX - 0.06, 0.402, trZ - 0.02, 0, 0, 0, 0.085, 0.005, 0.085, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.wicker, trX + 0.06, 0.402, trZ + 0.03, 0, 0, 0, 0.085, 0.005, 0.085, false, false);
    batcher.addTRS(GEO.cupCyl, MAT.mugs[0], trX - 0.06, 0.436, trZ - 0.02, 0, 0, 0, 0.72, 0.72, 0.72, false, false);
    batcher.addTRS(GEO.cupCyl, MAT.mugs[1], trX + 0.06, 0.436, trZ + 0.03, 0, 0, 0, 0.72, 0.72, 0.72, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.coffeeBean, trX - 0.06, 0.468, trZ - 0.02, 0, 0, 0, 0.054, 0.004, 0.054, false, false);
    // Stacked colorful art books + open magazine spread on left side
    batcher.addTRS(GEO.unitBox, MAT.books[0], ctC.x - 0.24, 0.398, ctC.z - 0.02, 0, 0.22, 0, 0.24, 0.028, 0.17, true, false);
    batcher.addTRS(GEO.unitBox, MAT.books[1], ctC.x - 0.22, 0.422, ctC.z - 0.03, 0, 0.06, 0, 0.20, 0.022, 0.145, false, false);
    batcher.addTRS(GEO.unitBox, MAT.books[2], ctC.x - 0.21, 0.441, ctC.z - 0.03, 0, -0.08, 0, 0.16, 0.016, 0.115, false, false);
    // Open magazine on front-center of table
    batcher.addTRS(GEO.unitBox, MAT.paperSheet, ctC.x - 0.08, 0.388, ctC.z + 0.14, 0, -0.22, 0.05, 0.11, 0.005, 0.14, false, false);
    batcher.addTRS(GEO.unitBox, MAT.paperSheet, ctC.x + 0.01, 0.388, ctC.z + 0.16, 0, -0.22, -0.05, 0.11, 0.005, 0.14, false, false);
    batcher.addTRS(GEO.unitBox, MAT.stickySky, ctC.x - 0.08, 0.392, ctC.z + 0.14, 0, -0.22, 0.05, 0.075, 0.003, 0.085, false, false);
    // Sculpted ceramic bud vase + actual multi-leaf olive/botanical sprig!
    const vaseGeo = bag.geo(new THREE.SphereGeometry(0.064, 12, 10));
    const vx = ctC.x + 0.08;
    const vz = ctC.z - 0.12;
    batcher.addTRS(vaseGeo, MAT.ceramicSage, vx, 0.452, vz, 0, 0, 0, 1, 1.24, 1, true, false);
    batcher.addTRS(GEO.unitCyl, MAT.ceramicSage, vx, 0.525, vz, 0, 0, 0, 0.048, 0.042, 0.048, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.leafDeep, vx, 0.59, vz, 0.16, 0, -0.14, 0.010, 0.15, 0.010, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.leafDeep, vx - 0.01, 0.58, vz + 0.01, -0.18, 0, 0.22, 0.009, 0.13, 0.009, false, false);
    [
      [0.022, 0.625, 0.016, 0.4], [-0.032, 0.615, -0.014, -0.6],
      [0.038, 0.665, 0.022, 0.8], [-0.020, 0.655, 0.018, -0.2], [0.008, 0.685, -0.008, 1.1],
    ].forEach(([dx, dy, dz, ry], oi) => {
      batcher.addTRS(miniLeafGeo, oi % 2 === 0 ? MAT.leafOlive : MAT.leafMid, vx + dx, dy, vz + dz, 0.25, ry, 0, 0.46, 0.20, 0.26, false, false);
    });

    // Cozy knitted round pouf & woven rattan storage basket on left sofa flank (strictly clear of `lg.seats`!)
    const baskX = sofaC.x - sofaW * 0.5 - 0.30;
    const baskZ = sz - 0.10;
    addBatchedShadow(baskX, baskZ, 0.23, 0.23, 0.029);
    batcher.addTRS(GEO.unitCyl, MAT.wicker, baskX, 0.17, baskZ, 0, 0, 0, 0.34, 0.30, 0.34, true, true);
    batcher.addTRS(GEO.unitCyl, MAT.deskEdge, baskX, 0.315, baskZ, 0, 0, 0, 0.355, 0.026, 0.355, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.deskEdge, baskX, 0.14, baskZ, 0, 0, 0, 0.352, 0.020, 0.352, false, false);
    // Rolled knitted throw blanket + 2 upright colorful magazines peeking out of basket
    batcher.addTRS(GEO.unitCyl, MAT.throwBlanket, baskX - 0.055, 0.35, baskZ + 0.02, 0.18, 0.2, 0.24, 0.135, 0.24, 0.135, false, false);
    batcher.addTRS(GEO.unitBox, MAT.books[1], baskX + 0.06, 0.34, baskZ - 0.04, -0.14, 0.3, -0.16, 0.026, 0.21, 0.16, false, false);
    batcher.addTRS(GEO.unitBox, MAT.books[2], baskX + 0.09, 0.325, baskZ + 0.01, -0.10, 0.2, -0.22, 0.022, 0.19, 0.15, false, false);

    // Knitted low round pouf ottoman tucked further on left flank inside rug
    const poufX = sofaC.x - sofaW * 0.5 - 0.78;
    const poufZ = sz + 0.08;
    const poufInRug = poufX - 0.24 > rugC.x - rugW * 0.5;
    if (poufInRug) {
      addBatchedShadow(poufX, poufZ, 0.28, 0.28, 0.029);
      const poufGeo = bag.geo(new THREE.SphereGeometry(0.24, 16, 12));
      batcher.addTRS(poufGeo, MAT.pillowB, poufX, 0.165, poufZ, 0, 0, 0, 1.04, 0.64, 1.04, true, true);
      batcher.addTRS(GEO.unitCyl, MAT.pillowA, poufX, 0.165, poufZ, 0, 0, 0, 0.495, 0.032, 0.495, false, false);
    }

    // Arched Scandinavian Brass & Linen Floor Lamp (emissive shade + additive halo + pre-baked warm rug pool!)
    const flPt = tileCenter3D(layout.decor.floorLamp.gx, layout.decor.floorLamp.gy);
    addBatchedShadow(flPt.x, flPt.z, 0.26, 0.26, 0.029);
    batcher.addTRS(GEO.unitCyl, MAT.counterStone, flPt.x, 0.032, flPt.z, 0, 0, 0, 0.38, 0.042, 0.38, false, false);
    // Slim walnut & brass floor magazine rack tucked cleanly beside the arched floor lamp
    const magX = flPt.x - 0.42;
    const magZ = flPt.z - 0.10;
    addBatchedShadow(magX, magZ, 0.20, 0.14, 0.029);
    batcher.addTRS(GEO.unitBox, MAT.walnut, magX, 0.14, magZ, 0, 0.12, 0, 0.30, 0.024, 0.18, false, false);
    batcher.addTRS(GEO.unitBox, MAT.walnut, magX, 0.22, magZ - 0.075, -0.22, 0.12, 0, 0.30, 0.20, 0.018, false, false);
    batcher.addTRS(GEO.unitBox, MAT.walnut, magX, 0.22, magZ + 0.075, 0.22, 0.12, 0, 0.30, 0.20, 0.018, false, false);
    batcher.addTRS(GEO.unitBox, MAT.books[0], magX - 0.04, 0.27, magZ - 0.02, -0.10, 0.12, 0, 0.18, 0.21, 0.016, false, false);
    batcher.addTRS(GEO.unitBox, MAT.books[3], magX + 0.05, 0.255, magZ + 0.02, 0.10, 0.12, 0, 0.17, 0.19, 0.016, false, false);

    const flPoleGeo = bag.geo(new THREE.TubeGeometry(new THREE.CatmullRomCurve3([
      new THREE.Vector3(flPt.x, 0.04, flPt.z),
      new THREE.Vector3(flPt.x, 1.44, flPt.z),
      new THREE.Vector3(flPt.x - 0.16, 1.92, flPt.z + 0.18),
      new THREE.Vector3(flPt.x - 0.40, 1.86, flPt.z + 0.34),
    ]), 16, 0.015, 7, false));
    batcher.addTRS(flPoleGeo, MAT.brass, 0, 0, 0, 0, 0, 0, 1, 1, 1, true, false);

    const shadeMat = bag.mat(new THREE.MeshStandardMaterial({
      color: "#f2e9d8",
      emissive: "#ffbe6b",
      emissiveIntensity: 0.2,
      roughness: 0.78,
      side: THREE.DoubleSide,
    }));
    const flShade = freezeStatic(new THREE.Mesh(bag.geo(new THREE.CylinderGeometry(0.13, 0.22, 0.24, 18, 1, true)), shadeMat));
    flShade.position.set(flPt.x - 0.40, 1.72, flPt.z + 0.34);
    flShade.updateMatrix();
    root.add(flShade);

    const floorHaloMat = bag.mat(new THREE.SpriteMaterial({
      map: steamTex,
      color: "#ffba5c",
      transparent: true,
      opacity: 0.0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }));
    const floorHalo = new THREE.Sprite(floorHaloMat);
    floorHalo.position.set(flPt.x - 0.40, 1.66, flPt.z + 0.34);
    floorHalo.scale.set(1.45, 1.45, 1);
    floorHalo.visible = false;
    freezeStatic(floorHalo);
    root.add(floorHalo);

    const floorPoolMat = bag.mat(new THREE.MeshBasicMaterial({
      map: warmGlowTex,
      color: "#ffba5c",
      transparent: true,
      opacity: 0.0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }));
    const floorPool = new THREE.Mesh(GEO.unitPlane, floorPoolMat);
    floorPool.position.set(flPt.x - 0.45, 0.034, flPt.z + 0.42);
    floorPool.rotation.x = -Math.PI / 2;
    floorPool.scale.set(2.4, 2.4, 1);
    floorPool.visible = false;
    freezeStatic(floorPool);
    root.add(floorPool);

    practicalLights.floorLampShadeMat = shadeMat;
    practicalLights.floorHaloSprite = floorHalo;
    practicalLights.floorHaloMat = floorHaloMat;
    practicalLights.floorPoolMesh = floorPool;
    practicalLights.floorPoolMat = floorPoolMat;
  }

  // --- J2. Cozy 3D Bedroom (`layout.bedroom` — Attached L-Shaped East-Wing Annex w/ Vertical West Doorway, Low E/S Cutaways, 4 Tucked Beds & Lamps!) ---
  if (layout.bedroom && bdZoneC && bedroomBounds) {
    const bd = layout.bedroom;
    const bp = bd.palette || {
      floorBase: "#ede2d1",
      floorBorder: "#d5c5ad",
      wallTint: "#f3ece1",
      wallAccent: "#c9aa80",
      rugBase: "#e8dfd2",
      rugBorder: "#cbbba5",
      bedWood: "#b48d63",
      mattress: "#faf6ef",
      pillow: "#fffdf9",
      lampGlow: "#ffda8c",
      curtain: "#efe6d8",
      blankets: ["#8ea9bd", "#c98b70", "#8cab8e", "#bfa38a"],
    };

    // Vertex-colored PBR swatches (merge straight into existing `vcSatin` & `vcMatte` -> 0 extra draw calls!)
    const matBdFloor = vcCol(bp.floorBase, "matte");
    const matBdBorder = vcCol(bp.floorBorder, "satin");
    const matBdWall = vcCol(bp.wallTint, "matte");
    const matBdAccent = vcCol(bp.wallAccent, "satin");
    const matBdWood = vcCol(bp.bedWood, "satin");
    const matBdMattress = vcCol(bp.mattress, "matte");
    const matBdPillow = vcCol(bp.pillow, "matte");
    const matBdCurtain = vcCol(bp.curtain, "matte");
    const matBdArtNight = vcCol("#303d5c", "matte");
    const matBdBlankets = (bp.blankets || ["#8ea9bd", "#c98b70", "#8cab8e", "#bfa38a"]).map((hex) => vcCol(hex, "matte"));

    // 1) Calm solid warm timber/cork bedroom floor inlay (zero terrazzo speckles!) + slim recessed border trim
    const inlayCx = (bedroomBounds.x0 + bedroomBounds.x1) * 0.5;
    const inlayCz = (bedroomBounds.z0 + bedroomBounds.z1) * 0.5;
    const inlayW = bedroomBounds.x1 - bedroomBounds.x0;
    const inlayD = bedroomBounds.z1 - bedroomBounds.z0;
    batcher.addTRS(GEO.unitBox, matBdFloor, inlayCx, 0.0026, inlayCz, 0, 0, 0, inlayW, 0.0052, inlayD, false, true);
    const bTrimT = 0.046;
    const bTrimH = 0.0074;
    batcher.addTRS(GEO.unitBox, matBdBorder, inlayCx, 0.0038, bedroomBounds.z0, 0, 0, 0, inlayW + bTrimT, bTrimH, bTrimT, false, false);
    batcher.addTRS(GEO.unitBox, matBdBorder, inlayCx, 0.0038, bedroomBounds.z1, 0, 0, 0, inlayW + bTrimT, bTrimH, bTrimT, false, false);
    if (!isAnnex) {
      batcher.addTRS(GEO.unitBox, matBdBorder, bedroomBounds.x0, 0.0038, inlayCz, 0, 0, 0, bTrimT, bTrimH, inlayD + bTrimT, false, false);
    }
    batcher.addTRS(GEO.unitBox, matBdBorder, bedroomBounds.x1, 0.0038, inlayCz, 0, 0, 0, bTrimT, bTrimH, inlayD + bTrimT, false, false);

    // 2) Soft bordered woven aisle rug (`bd.rug`) + delicate cream woven hem strips (+1 draw call)
    if (bd.rug) {
      const bRugTex = bag.tex(makeWovenRugTexture(bp.rugBase, bp.pillow, bp.rugBorder, null, "calm"));
      const bRugC = rectCenter3D(bd.rug);
      const bRugW = Math.max(0.6, bd.rug.gw * 0.5 - 0.18);
      const bRugD = Math.max(0.8, bd.rug.gh * 0.6 - 0.18);
      const bRug = freezeStatic(new THREE.Mesh(
        bag.geo(new RoundedBoxGeometry(bRugW, 0.020, bRugD, 1, 0.007)),
        bag.mat(new THREE.MeshStandardMaterial({ map: bRugTex, roughness: 0.94 })),
      ));
      bRug.position.set(bRugC.x, 0.014, bRugC.z);
      bRug.receiveShadow = true;
      bRug.updateMatrix();
      root.add(bRug);
      batcher.addTRS(GEO.unitBox, matBdPillow, bRugC.x, 0.009, bRugC.z - bRugD * 0.5 - 0.024, 0, 0, 0, bRugW - 0.05, 0.009, 0.048, false, true);
      batcher.addTRS(GEO.unitBox, matBdPillow, bRugC.x, 0.009, bRugC.z + bRugD * 0.5 + 0.024, 0, 0, 0, bRugW - 0.05, 0.009, 0.048, false, true);
    }

    // 3) Architectural partition walls (Annex: shared West wall w/ vertical Z doorway + low E/S cutaways; exterior North wall in Section C!)
    const xW = floorGridTo3D(bd.gx + (isAnnex ? 0.30 : 0.28), bd.gy).x;
    const xE = floorGridTo3D(bd.gx + bd.gw - 0.28, bd.gy).x;
    const zN = isAnnex ? -FLOOR_HALF_D + 0.06 : floorGridTo3D(bd.gx, bd.gy + 0.30).z;
    const zNInner = isAnnex ? zN + 0.13 : zN;
    const zS = floorGridTo3D(bd.gx, bd.gy + bd.gh - (isAnnex ? 0.28 : 0.30)).z;
    const wThick = 0.10;
    const backWallH = isAnnex ? 1.55 : 1.52;
    const slatTopH = 1.98;
    const eastCutH = isAnnex ? 0.58 : 0.62;
    const southCutH = isAnnex ? 0.24 : 0.22;

    const addWallPlasterSpanX = (x0, x1, z, h, withSlats = false) => {
      const len = Math.max(0.08, x1 - x0);
      const cx = (x0 + x1) * 0.5;
      batcher.addTRS(GEO.unitBox, matBdWall, cx, h * 0.5, z, 0, 0, 0, len, h, wThick, true, true);
      batcher.addTRS(GEO.unitBox, matBdAccent, cx, 0.055, z, 0, 0, 0, len + 0.01, 0.11, wThick + 0.024, false, true);
      batcher.addTRS(GEO.unitBox, matBdWood, cx, h + 0.024, z, 0, 0, 0, len + 0.02, 0.048, wThick + 0.036, true, true);
      if (withSlats && len > 0.38) {
        const sH = slatTopH - (h + 0.048);
        const sCount = Math.max(3, Math.floor((len - 0.14) / 0.13));
        for (let si = 0; si < sCount; si++) {
          const sx = x0 + 0.09 + (sCount > 1 ? (si / (sCount - 1)) * (len - 0.18) : (len - 0.18) * 0.5);
          batcher.addTRS(GEO.unitBox, matBdWood, sx, h + 0.048 + sH * 0.5, z, 0, 0, 0, 0.038, sH, 0.044, true, false);
        }
        batcher.addTRS(GEO.unitBox, matBdWood, cx, slatTopH + 0.022, z, 0, 0, 0, len + 0.02, 0.044, wThick * 0.85, true, false);
      }
    };

    const addWallPlasterSpanZ = (z0, z1, x, h, withWainscot = true) => {
      const lenZ = Math.max(0.10, z1 - z0);
      const cz = (z0 + z1) * 0.5;
      batcher.addTRS(GEO.unitBox, matBdWall, x, h * 0.5, cz, 0, 0, 0, wThick, h, lenZ, true, true);
      batcher.addTRS(GEO.unitBox, matBdAccent, x, 0.055, cz, 0, 0, 0, wThick + 0.024, 0.11, lenZ + 0.01, false, true);
      batcher.addTRS(GEO.unitBox, matBdWood, x, h + 0.024, cz, 0, 0, 0, wThick + 0.036, 0.048, lenZ + 0.02, true, true);
      if (withWainscot && lenZ > 0.24) {
        batcher.addTRS(GEO.unitBox, matBdBorder, x + wThick * 0.52, 0.66, cz, 0, 0, 0, 0.016, 0.028, lenZ - 0.06, false, false);
      }
    };

    const door = bd.door || { gx: bd.gx + (isAnnex ? 0 : 3), gy: bd.gy + (isAnnex ? 3 : 0), width: 2, side: isAnnex ? "west" : "north" };
    const isWestDoor = door.side === "west";
    const doorX0 = floorGridTo3D(door.gx, bd.gy).x;
    const doorX1 = floorGridTo3D(door.gx + door.width, bd.gy).x;
    const doorZ0 = floorGridTo3D(door.gx, door.gy).z;
    const doorZ1 = floorGridTo3D(door.gx, door.gy + door.width).z;

    if (isWestDoor) {
      // Shared vertical West wall split around open 2-tile Z doorway (`wall_west_top` & `wall_west_bottom`, h = 1.55m sleek cap!)
      if (doorZ0 - zNInner > 0.10) addWallPlasterSpanZ(zNInner, doorZ0, xW, backWallH, true);
      if (zS + wThick * 0.5 - doorZ1 > 0.10) addWallPlasterSpanZ(doorZ1, zS + wThick * 0.5, xW, backWallH, true);

      // Vertical West doorway portal: wood jambs, lintel, brushed-brass threshold & tied-back pleated curtains along Z!
      const doorCz = (doorZ0 + doorZ1) * 0.5;
      const doorLen = Math.max(0.80, doorZ1 - doorZ0);
      const doorH = 1.92;
      // Flush brushed-brass threshold strip spanning Z between main oak floor & warm annex floor
      batcher.addTRS(GEO.unitBox, matBdWood, xW, 0.0045, doorCz, 0, 0, 0, wThick + 0.09, 0.009, doorLen, false, true);
      batcher.addTRS(GEO.unitBox, MAT.brass, xW - 0.06, 0.0056, doorCz, 0, 0, 0, 0.036, 0.008, doorLen + 0.02, false, false);
      // Vertical timber jamb posts flanking doorway along Z
      batcher.addTRS(GEO.unitBox, matBdWood, xW, doorH * 0.5, doorZ0 + 0.028, 0, 0, 0, wThick + 0.038, doorH, 0.058, true, true);
      batcher.addTRS(GEO.unitBox, matBdWood, xW, doorH * 0.5, doorZ1 - 0.028, 0, 0, 0, wThick + 0.038, doorH, 0.058, true, true);
      // Horizontal wood lintel spanning Z + subtle brushed-brass center plaque on bedroom (+X) face
      batcher.addTRS(GEO.unitBox, matBdWood, xW, doorH + 0.024, doorCz, 0, 0, 0, wThick + 0.046, 0.072, doorLen + 0.08, true, true);
      batcher.addTRS(GEO.unitBox, MAT.brass, xW + wThick * 0.5 + 0.025, doorH + 0.024, doorCz, 0, 0, 0, 0.010, 0.024, 0.24, false, false);

      // Soft tied-back pleated fabric curtains oriented along Z on inner (+X) face (central ~0.86m wide open for walking Bots!)
      const rodY = doorH - 0.09;
      const rodX = xW + wThick * 0.5 + 0.046;
      batcher.addTRS(GEO.unitCyl, MAT.brass, rodX, rodY, doorCz, Math.PI / 2, 0, 0, 0.018, doorLen + 0.22, 0.018, false, false);
      [-1, 1].forEach((side) => {
        const edgeZ = side < 0 ? doorZ0 + 0.06 : doorZ1 - 0.06;
        batcher.addTRS(GEO.unitCyl, MAT.brass, rodX, rodY, doorCz + side * (doorLen * 0.5 + 0.115), 0, 0, 0, 0.032, 0.032, 0.032, false, false);
        for (let pi = 0; pi < 3; pi++) {
          const pz = edgeZ - side * (pi * 0.042);
          // Upper straight pleat
          batcher.addTRS(GEO.unitCyl, matBdCurtain, rodX + (pi % 2) * 0.012, rodY - 0.48, pz, -side * pi * 0.030, 0, 0, 0.040, 0.92, 0.046, true, false);
          // Lower softly gathered flare below tieback
          batcher.addTRS(GEO.unitCyl, matBdCurtain, rodX + ((pi + 1) % 2) * 0.010, 0.43, pz + side * 0.015, side * (0.04 + pi * 0.02), 0, 0, 0.038, 0.76, 0.044, true, false);
        }
        // Subtle accent tieback ribbon cinching each curtain side
        batcher.addTRS(GEO.unitBox, matBdAccent, rodX + 0.008, 0.84, edgeZ - side * 0.034, -side * 0.14, 0, 0, 0.060, 0.036, 0.142, false, false);
      });
    } else {
      // Legacy north-doorway fallback (non-annex layout)
      const doorCx = (doorX0 + doorX1) * 0.5;
      const doorW = Math.max(0.70, doorX1 - doorX0);
      if (doorX0 - xW > 0.10) addWallPlasterSpanX(xW, doorX0, zN, backWallH, true);
      if (xE - doorX1 > 0.10) addWallPlasterSpanX(doorX1, xE, zN, backWallH, true);
      addWallPlasterSpanZ(zN - wThick * 0.5, zS + wThick * 0.5, xW, backWallH, true);

      const doorH = slatTopH;
      batcher.addTRS(GEO.unitBox, matBdWood, doorCx, 0.005, zN, 0, 0, 0, doorW, 0.010, wThick + 0.06, false, true);
      batcher.addTRS(GEO.unitBox, matBdWood, doorX0 + 0.024, doorH * 0.5, zN, 0, 0, 0, 0.056, doorH, wThick + 0.036, true, true);
      batcher.addTRS(GEO.unitBox, matBdWood, doorX1 - 0.024, doorH * 0.5, zN, 0, 0, 0, 0.056, doorH, wThick + 0.036, true, true);
      batcher.addTRS(GEO.unitBox, matBdWood, doorCx, doorH + 0.022, zN, 0, 0, 0, doorW + 0.08, 0.072, wThick + 0.044, true, true);
      batcher.addTRS(GEO.unitBox, MAT.brass, doorCx, doorH + 0.022, zN + wThick * 0.5 + 0.024, 0, 0, 0, 0.24, 0.024, 0.010, false, false);

      const rodY = doorH - 0.09;
      const rodZ = zN + wThick * 0.5 + 0.045;
      batcher.addTRS(GEO.unitCyl, MAT.brass, doorCx, rodY, rodZ, 0, 0, Math.PI / 2, 0.018, doorW + 0.22, 0.018, false, false);
      [-1, 1].forEach((side) => {
        const edgeX = side < 0 ? doorX0 + 0.06 : doorX1 - 0.06;
        batcher.addTRS(GEO.unitCyl, MAT.brass, doorCx + side * (doorW * 0.5 + 0.115), rodY, rodZ, 0, 0, 0, 0.032, 0.032, 0.032, false, false);
        for (let pi = 0; pi < 3; pi++) {
          const px = edgeX - side * (pi * 0.044);
          batcher.addTRS(GEO.unitCyl, matBdCurtain, px, rodY - 0.50, rodZ + (pi % 2) * 0.012, 0, 0, side * pi * 0.032, 0.048, 0.96, 0.040, true, false);
          batcher.addTRS(GEO.unitCyl, matBdCurtain, px + side * 0.015, 0.44, rodZ + ((pi + 1) % 2) * 0.010, 0, 0, -side * (0.04 + pi * 0.02), 0.046, 0.78, 0.038, true, false);
        }
        batcher.addTRS(GEO.unitBox, matBdAccent, edgeX - side * 0.035, 0.86, rodZ + 0.008, 0, 0, side * 0.14, 0.145, 0.036, 0.062, false, false);
      });
    }

    // East low cutaway dwarf wall (`h = 0.58m`) so SE camera looks straight into `bed_2` & `bed_4`!
    {
      const lenZ = Math.max(0.2, zS - zNInner);
      const cz = (zNInner + zS) * 0.5;
      batcher.addTRS(GEO.unitBox, matBdWall, xE, eastCutH * 0.5, cz, 0, 0, 0, wThick, eastCutH, lenZ + wThick, true, true);
      batcher.addTRS(GEO.unitBox, matBdAccent, xE, 0.048, cz, 0, 0, 0, wThick + 0.020, 0.096, lenZ + wThick, false, true);
      batcher.addTRS(GEO.unitBox, matBdWood, xE, eastCutH + 0.022, cz, 0, 0, 0, wThick + 0.034, 0.044, lenZ + wThick + 0.02, true, true);
      // Corner brass cap at SE post
      batcher.addTRS(GEO.unitBox, MAT.brass, xE, eastCutH + 0.048, zS, 0, 0, 0, wThick + 0.036, 0.014, wThick + 0.036, false, false);
    }

    // South ultra-low architectural cutaway sill curb (`h = 0.24m`) framing the annex with 100% open sightline!
    addWallPlasterSpanX(isAnnex ? FLOOR_HALF_W + 0.04 : xW, xE, zS, southCutH, false);

    // 5) Framed dreamy miniature wall art (`bd.wallArt`, 0 extra draw calls — crisp relief inside wood frame!)
    {
      // West wall crescent moon & stars print facing +X toward SE camera (centered on `wall_west_top` when annex!)
      const artZ = isWestDoor ? (zNInner + doorZ0) * 0.5 : (zN + zS) * 0.5;
      const artX = xW + wThick * 0.5 + 0.014;
      const artY = isAnnex ? 1.06 : 1.08;
      batcher.addTRS(GEO.unitBox, MAT.walnut, artX, artY, artZ, 0, 0, 0, 0.024, 0.44, 0.36, true, false);
      batcher.addTRS(GEO.unitBox, MAT.paperSheet, artX + 0.011, artY, artZ, 0, 0, 0, 0.008, 0.37, 0.29, false, false);
      batcher.addTRS(GEO.unitBox, matBdArtNight, artX + 0.015, artY, artZ, 0, 0, 0, 0.006, 0.29, 0.22, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.brass, artX + 0.019, artY + 0.03, artZ - 0.02, 0, 0, Math.PI / 2, 0.11, 0.006, 0.11, false, false);
      batcher.addTRS(GEO.unitCyl, matBdArtNight, artX + 0.021, artY + 0.048, artZ - 0.002, 0, 0, Math.PI / 2, 0.092, 0.006, 0.092, false, false);
      batcher.addTRS(GEO.unitBox, MAT.paperSheet, artX + 0.020, artY + 0.075, artZ + 0.055, 0, 0, 0, 0.005, 0.020, 0.020, false, false);
      batcher.addTRS(GEO.unitBox, MAT.paperSheet, artX + 0.020, artY - 0.045, artZ + 0.045, 0, 0, 0, 0.005, 0.016, 0.016, false, false);

      // Botanical print facing +Z toward SE camera (mounted on annex north wall east of `win_bedroom_north` so never over low cutaway!)
      const bSpanStart = isAnnex && bd.window ? floorGridTo3D(bd.window.gx + bd.window.length, bd.window.gy).x + 0.14 : doorX1;
      const nrSpan = xE - bSpanStart;
      if (nrSpan >= 0.58) {
        const bx = (bSpanStart + xE) * 0.5;
        const bz = isAnnex ? zNInner + 0.014 : zN + wThick * 0.5 + 0.014;
        const by = isAnnex ? 1.72 : artY;
        batcher.addTRS(GEO.unitBox, MAT.walnut, bx, by, bz, 0, 0, 0, 0.40, 0.48, 0.024, true, false);
        batcher.addTRS(GEO.unitBox, MAT.paperSheet, bx, by, bz + 0.011, 0, 0, 0, 0.32, 0.40, 0.008, false, false);
        batcher.addTRS(GEO.unitBox, matBdFloor, bx, by, bz + 0.015, 0, 0, 0, 0.25, 0.32, 0.006, false, false);
        batcher.addTRS(GEO.unitBox, MAT.leafDeep, bx, by - 0.01, bz + 0.019, 0, 0, 0.08, 0.015, 0.21, 0.006, false, false);
        batcher.addTRS(GEO.unitCyl, MAT.leafMid, bx - 0.040, by + 0.040, bz + 0.020, Math.PI / 2, 0, 0.5, 0.056, 0.006, 0.090, false, false);
        batcher.addTRS(GEO.unitCyl, MAT.leafOlive, bx + 0.040, by - 0.018, bz + 0.020, Math.PI / 2, 0, -0.5, 0.054, 0.006, 0.086, false, false);
        batcher.addTRS(GEO.unitCyl, MAT.leafMid, bx + 0.010, by + 0.088, bz + 0.020, Math.PI / 2, 0, -0.15, 0.048, 0.006, 0.074, false, false);
      }
    }

    // 6) 4 Cozy Sculpted Single Beds (`bd.beds`: headboard, frame, mattress, pillow, draped duvet w/ cream cuff & slippers!)
    const bedL = 1.14;
    const bedW = isAnnex ? 0.60 : 0.64;
    const mattressGeo = bag.geo(new RoundedBoxGeometry(bedL - 0.07, 0.135, bedW - 0.05, 1, 0.032));
    const pillowGeo = bag.geo(new RoundedBoxGeometry(0.25, 0.095, Math.min(0.43, bedW - 0.19), 1, 0.036));
    const duvetStaticGeo = bag.geo(new RoundedBoxGeometry(0.70, 0.095, bedW - 0.01, 1, 0.030));
    const cuffGeo = bag.geo(new RoundedBoxGeometry(0.15, 0.112, bedW + 0.004, 1, 0.028));
    const headboardGeo = bag.geo(new RoundedBoxGeometry(0.058, 0.56, bedW + 0.02, 1, 0.018));
    const occDuvetGeo = bag.geo(new RoundedBoxGeometry(0.68, 0.22, bedW - 0.01, 2, 0.068));
    occDuvetGeo.translate(0, 0.11, 0); // anchor base at y=0 so chest breathing expands upward cleanly!

    const bedList = Array.isArray(bd.beds) ? bd.beds : [];
    if (bedList.length > 0) {
      bedDuvetInst = new THREE.InstancedMesh(
        occDuvetGeo,
        bag.mat(new THREE.MeshStandardMaterial({ color: "#ffffff", roughness: 0.90, metalness: 0.0 })),
        bedList.length,
      );
      bedDuvetInst.castShadow = true;
      bedDuvetInst.receiveShadow = true;
      bedDuvetInst.frustumCulled = false;
      bedDuvetInst.visible = false;
      bedDuvetInst.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      const _zeroBedM = new THREE.Matrix4().makeScale(0, 0, 0);
      const _bedCol = new THREE.Color();
      bedList.forEach((bed, bi) => {
        bedDuvetInst.setMatrixAt(bi, _zeroBedM);
        const bHex = (bp.blankets && bp.blankets[bed.blanketColorIndex % bp.blankets.length]) || "#8ea9bd";
        bedDuvetInst.setColorAt(bi, _bedCol.set(bHex));
      });
      bedDuvetInst.instanceMatrix.needsUpdate = true;
      if (bedDuvetInst.instanceColor) bedDuvetInst.instanceColor.needsUpdate = true;
      bag.geo(bedDuvetInst);
      root.add(bedDuvetInst);
    }

    bedList.forEach((bed, bi) => {
      const isRight = bed.facing === "right";
      const dirSign = isRight ? 1 : -1;
      // Snug headboard flush against West/East bedroom partition without protruding past bed's aisle edge!
      const bedCx = isRight
        ? xW + wThick * 0.5 + 0.03 + bedL * 0.5
        : xE - wThick * 0.5 - 0.03 - bedL * 0.5;
      let bedCz = floorGridTo3D(bed.gx, bed.gy + 0.5).z;
      // Keep southern beds cleanly clear of vertical west doorway opening (`doorZ1 = -2.10m`)
      if (isWestDoor && bedCz > doorZ1 && bedCz - bedW * 0.5 < doorZ1 + 0.06) {
        bedCz = doorZ1 + 0.06 + bedW * 0.5;
      }
      const bMat = matBdBlankets[bed.blanketColorIndex % matBdBlankets.length];

      addBatchedShadow(bedCx, bedCz, bedL * 0.54, bedW * 0.58, 0.012);

      // Tapered wooden corner legs + low recessed platform bed frame
      const lxOff = bedL * 0.44;
      const lzOff = bedW * 0.42;
      [[-lxOff, -lzOff], [lxOff, -lzOff], [-lxOff, lzOff], [lxOff, lzOff]].forEach(([dx, dz]) => {
        batcher.addTRS(GEO.taperLeg, matBdWood, bedCx + dx, 0.065, bedCz + dz, 0, 0, 0, 1.05, 0.13, 1.05, false, false);
      });
      batcher.addTRS(GEO.unitBox, matBdWood, bedCx, 0.155, bedCz, 0, 0, 0, bedL, 0.085, bedW, true, true);
      // Footboard low wooden lip
      batcher.addTRS(GEO.unitBox, matBdWood, bedCx + dirSign * (bedL * 0.5 - 0.022), 0.23, bedCz, 0, 0, 0, 0.044, 0.14, bedW + 0.01, true, false);
      // Sculpted headboard at pillow end (west for facing==="right", east for facing==="left")
      const hbX = bedCx - dirSign * (bedL * 0.5 - 0.029);
      batcher.addTRS(headboardGeo, matBdWood, hbX, 0.36, bedCz, 0, 0, 0, 1, 1, 1, true, true);
      // Horizontal brass/accent inset bead on headboard face
      batcher.addTRS(GEO.unitBox, matBdAccent, hbX + dirSign * 0.030, 0.54, bedCz, 0, 0, 0, 0.010, 0.026, bedW - 0.08, false, false);

      // Crisp rounded mattress (top y = 0.275)
      batcher.addTRS(mattressGeo, matBdMattress, bedCx + dirSign * 0.015, 0.215, bedCz, 0, 0, 0, 1, 1, 1, true, true);

      // Plump gently angled pillow at pillow end
      const pilX = bedCx - dirSign * 0.36;
      batcher.addTRS(pillowGeo, matBdPillow, pilX, 0.318, bedCz, 0, 0, dirSign * -0.14, 1, 1, 1, true, true);

      // Neatly layered draped duvet + folded cream top cuff (cozy flat made-bed look when empty!)
      const duvX = bedCx + dirSign * 0.18;
      batcher.addTRS(duvetStaticGeo, bMat, duvX, 0.268, bedCz, 0, 0, 0, 1, 1, 1, true, true);
      // Soft side drape flaps along mattress edges
      [-1, 1].forEach((zs) => {
        batcher.addTRS(GEO.unitBox, bMat, duvX, 0.225, bedCz + zs * (bedW * 0.5 - 0.002), 0, 0, 0, 0.67, 0.11, 0.024, false, true);
      });
      // Folded cream duvet cuff
      batcher.addTRS(cuffGeo, matBdPillow, bedCx - dirSign * 0.14, 0.278, bedCz, 0, 0, 0, 1, 1, 1, true, true);

      // Cute miniature bedroom slippers tucked beside bed edge (`bed.slippers`)
      if (bed.slippers) {
        const sp = floorGridTo3D(bed.slippers.gx, bed.slippers.gy);
        const sy = 0.016;
        batcher.addTRS(GEO.unitBox, matBdPillow, sp.x - 0.042, sy, sp.z, 0, 0.18, 0, 0.052, 0.020, 0.098, false, false);
        batcher.addTRS(GEO.unitBox, bMat, sp.x - 0.042, sy + 0.014, sp.z - 0.012, 0, 0.18, 0, 0.050, 0.018, 0.048, false, false);
        batcher.addTRS(GEO.unitBox, matBdPillow, sp.x + 0.036, sy, sp.z + 0.016, 0, -0.14, 0, 0.052, 0.020, 0.098, false, false);
        batcher.addTRS(GEO.unitBox, bMat, sp.x + 0.036, sy + 0.014, sp.z + 0.004, 0, -0.14, 0, 0.050, 0.018, 0.048, false, false);
      }

      const ap3 = tileCenter3D(bed.approachX, bed.approachY);
      bedroomBeds.set(bed.id, {
        idx: bi,
        id: bed.id,
        label: bed.label || bed.id,
        facing: bed.facing,
        dirSign,
        bedCx,
        bedCz,
        pillowX: pilX,
        duvetX: duvX,
        // Positions sleeper's head (0.571m toward pillow at scale 0.84) dead-center over the pillow!
        bodyX: pilX + dirSign * 0.56,
        bodyZ: bedCz,
        yaw: isRight ? Math.PI * 0.5 : -Math.PI * 0.5,
        approachX: bed.approachX,
        approachY: bed.approachY,
        approachWorldX: ap3.x,
        approachWorldZ: ap3.z,
        occupiedBy: null,
        breath: 0,
      });
    });

    // 7) 2 Nightstands (`bd.nightstands`, trimmed depth clears BOTH `bed_1/2` and west doorway!) + Warm Mini Opal Bedside Lamps (0 extra PointLights!)
    const lamps = Array.isArray(bd.lamps) ? bd.lamps : [];
    const lampShadeParts = [];
    const lampWorldPts = [];
    const nsBodyD = isAnnex ? 0.36 : 0.40;
    const nsTopD = isAnnex ? 0.38 : 0.43;
    (bd.nightstands || []).forEach((ns, ni) => {
      const isWest = ns.gx < bd.gx + bd.gw * 0.5;
      const nx = isWest ? xW + wThick * 0.5 + 0.22 : xE - wThick * 0.5 - 0.22;
      const nz = floorGridTo3D(ns.gx, ns.gy + 0.5).z;
      const frontSign = isWest ? 1 : -1;
      addBatchedShadow(nx, nz, 0.22, nsTopD * 0.56, 0.012);
      // Wooden body + 4 mini legs + top slab + drawer w/ tiny brass knob
      const legDz = nsBodyD * 0.37;
      [[-0.14, -legDz], [0.14, -legDz], [-0.14, legDz], [0.14, legDz]].forEach(([dx, dz]) => {
        batcher.addTRS(GEO.taperLeg, matBdWood, nx + dx, 0.05, nz + dz, 0, 0, 0, 0.78, 0.10, 0.78, false, false);
      });
      batcher.addTRS(GEO.unitBox, matBdWood, nx, 0.24, nz, 0, 0, 0, 0.36, 0.29, nsBodyD, true, true);
      batcher.addTRS(GEO.unitBox, matBdBorder, nx, 0.392, nz, 0, 0, 0, 0.39, 0.024, nsTopD, true, true);
      batcher.addTRS(GEO.unitBox, matBdAccent, nx + frontSign * 0.184, 0.29, nz, 0, 0, 0, 0.012, 0.12, nsBodyD - 0.09, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.brass, nx + frontSign * 0.198, 0.29, nz, 0, 0, Math.PI / 2, 0.026, 0.020, 0.026, false, false);
      // Nightstand vignette props: mini alarm clock or stacked bedtime book + ceramic mug
      if (ni % 2 === 0) {
        batcher.addTRS(GEO.unitCyl, MAT.ceramicSage, nx + frontSign * 0.06, 0.442, nz + 0.09, 0, 0, Math.PI / 2, 0.072, 0.036, 0.072, false, false);
        batcher.addTRS(GEO.unitCyl, MAT.paperSheet, nx + frontSign * 0.080, 0.442, nz + 0.09, 0, 0, Math.PI / 2, 0.054, 0.004, 0.054, false, false);
      } else {
        batcher.addTRS(GEO.unitBox, MAT.books[2], nx + frontSign * 0.05, 0.418, nz + 0.08, 0, 0.24, 0, 0.14, 0.024, 0.10, false, false);
        batcher.addTRS(GEO.cupCyl, MAT.ceramicCream, nx + frontSign * 0.04, 0.440, nz - 0.10, 0, 0, 0, 0.65, 0.68, 0.65, false, false);
      }
      // Mini bedside lamp base & brass stem (globe dome merged into 1 single emissive Mesh!)
      const lx = nx - frontSign * 0.04;
      const lz = nz - (ni % 2 === 0 ? 0.075 : 0.01);
      batcher.addTRS(GEO.unitCyl, MAT.ceramicCream, lx, 0.422, lz, 0, 0, 0, 0.10, 0.036, 0.10, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.brass, lx, 0.485, lz, 0, 0, 0, 0.018, 0.11, 0.018, false, false);
      lampWorldPts.push({ x: lx, y: 0.56, z: lz });
    });

    if (lampWorldPts.length === 0 && lamps.length > 0) {
      for (const lp of lamps) {
        const p = floorGridTo3D(lp.gx, lp.gy);
        lampWorldPts.push({ x: p.x, y: 0.56, z: p.z });
      }
    }
    if (lampWorldPts.length > 0) {
      const tmpDome = new THREE.SphereGeometry(0.088, 12, 8);
      for (const lp of lampWorldPts) {
        lampShadeParts.push({ geo: tmpDome, matrix: makeTrsMatrix(lp.x, lp.y, lp.z, 0, 0, 0, 1.0, 0.86, 1.0) });
      }
      const bedLampShadeMat = bag.mat(new THREE.MeshStandardMaterial({
        color: "#fff7e6",
        emissive: bp.lampGlow || "#ffda8c",
        emissiveIntensity: 0.18,
        roughness: 0.36,
      }));
      const bedLampMesh = freezeStatic(new THREE.Mesh(bag.geo(mergeNormalizedGeos(lampShadeParts)), bedLampShadeMat));
      tmpDome.dispose();
      root.add(bedLampMesh);
      practicalLights.bedLampShadeMat = bedLampShadeMat;

      const bedLampHaloMat = bag.mat(new THREE.SpriteMaterial({
        map: steamTex,
        color: bp.lampGlow || "#ffda8c",
        transparent: true,
        opacity: 0.0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }));
      practicalLights.bedLampHaloMat = bedLampHaloMat;
      for (const lp of lampWorldPts) {
        const sp = new THREE.Sprite(bedLampHaloMat);
        sp.position.set(lp.x, lp.y + 0.02, lp.z);
        sp.scale.set(0.86, 0.86, 1);
        sp.visible = false;
        freezeStatic(sp);
        root.add(sp);
        practicalLights.bedLampHaloSprites.push(sp);
      }

      const bedLampPoolMat = bag.mat(new THREE.MeshBasicMaterial({
        map: warmGlowTex,
        color: bp.lampGlow || "#ffda8c",
        transparent: true,
        opacity: 0.0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }));
      const bedLampPoolInst = new THREE.InstancedMesh(GEO.unitPlane, bedLampPoolMat, lampWorldPts.length);
      lampWorldPts.forEach((lp, idx) => {
        bedLampPoolInst.setMatrixAt(idx, makeTrsMatrix(lp.x, 0.026, lp.z, -Math.PI / 2, 0, 0, 1.65, 1.65, 1));
      });
      bedLampPoolInst.instanceMatrix.needsUpdate = true;
      bedLampPoolInst.visible = false;
      bedLampPoolInst.frustumCulled = false;
      bag.geo(bedLampPoolInst);
      root.add(bedLampPoolInst);
      practicalLights.bedLampPoolMat = bedLampPoolMat;
      practicalLights.bedLampPoolInst = bedLampPoolInst;
    }
  }

  // --- K. Rolling Frosted-Glass Star Whiteboard (`layout.whiteboard`) ---
  {
    const wb = layout.whiteboard;
    const wbPos = rectCenter3D(wb);
    const wbWidth = wb.gw * 0.5 - 0.14;
    const halfW = wbWidth * 0.5;
    addBatchedShadow(wbPos.x, wbPos.z, 0.74, 0.26, 0.010);

    [-halfW, halfW].forEach((wx) => {
      batcher.addTRS(GEO.unitCyl, MAT.aluminum, wbPos.x + wx, 0.92, wbPos.z, 0, 0, 0, 0.036, 1.78, 0.036, true, false);
      batcher.addTRS(GEO.unitBox, MAT.aluminum, wbPos.x + wx, 0.055, wbPos.z, 0, 0, 0, 0.042, 0.034, 0.42, false, false);
      [-0.17, 0.17].forEach((cz) => {
        batcher.addTRS(GEO.wheelCyl, MAT.graphite, wbPos.x + wx, 0.025, wbPos.z + cz, 0, 0, Math.PI / 2, 1, 1, 1, false, false);
      });
    });
    batcher.addTRS(GEO.unitBox, MAT.aluminum, wbPos.x, 1.80, wbPos.z, 0, 0, 0, wbWidth + 0.04, 0.042, 0.042, false, false);
    batcher.addTRS(GEO.unitBox, MAT.aluminum, wbPos.x, 0.74, wbPos.z + 0.036, 0, 0, 0, wbWidth, 0.028, 0.10, false, false);
    [MAT.accentMat, MAT.pillowA, MAT.brass].forEach((m, i) => {
      batcher.addTRS(GEO.unitCyl, m, wbPos.x - 0.26 + i * 0.18, 0.765, wbPos.z + 0.06, 0, 0, Math.PI / 2, 0.018, 0.11, 0.018, false, false);
    });
    batcher.addTRS(GEO.unitBox, MAT.graphite, wbPos.x + 0.32, 0.770, wbPos.z + 0.06, 0, 0, 0, 0.11, 0.030, 0.046, false, false);

    const wbMat = bag.mat(new THREE.MeshStandardMaterial({
      map: whiteboardCanvas.tex,
      emissive: "#dbeafe",
      emissiveMap: whiteboardCanvas.tex,
      emissiveIntensity: 0.12,
      roughness: 0.34,
      metalness: 0.05,
      transparent: true,
      opacity: 0.95,
    }));
    practicalLights.whiteboardMat = wbMat;
    const wbPanel = freezeStatic(new THREE.Mesh(bag.geo(new RoundedBoxGeometry(wbWidth - 0.04, 1.00, 0.03, 1, 0.008)), wbMat));
    wbPanel.position.set(wbPos.x, 1.28, wbPos.z);
    wbPanel.castShadow = true;
    wbPanel.updateMatrix();
    root.add(wbPanel);
  }

  // --- L. Curated Studio Trophy Display Shelf (`layout.trophyShelf` — 2 Unobstructed Trophy Tiers + Curated Top Shelf!) ---
  {
    const ts = layout.trophyShelf;
    const tsPos = rectCenter3D(ts);
    const shelfW = ts.gw * 0.5 - 0.10;
    const shelfD = 0.42;
    addBatchedShadow(tsPos.x, tsPos.z, shelfW * 0.56, 0.30, 0.010);

    [-shelfW * 0.48, shelfW * 0.48].forEach((sx) => {
      [-shelfD * 0.42, shelfD * 0.42].forEach((sz) => {
        batcher.addTRS(GEO.unitCyl, MAT.brass, tsPos.x + sx, 0.81, tsPos.z + sz, 0, 0, 0, 0.036, 1.62, 0.036, true, false);
      });
    });
    // Lower credenza cabinet w/ recessed Shaker doors, brass pulls & brass plinth reveal
    batcher.addTRS(GEO.unitBox, MAT.walnut, tsPos.x, 0.22, tsPos.z, 0, 0, 0, shelfW, 0.42, shelfD, true, true);
    batcher.addTRS(GEO.unitBox, MAT.brass, tsPos.x, 0.022, tsPos.z, 0, 0, 0, shelfW - 0.04, 0.042, shelfD - 0.03, false, false);
    for (let di = 0; di < 4; di++) {
      const dx = tsPos.x - shelfW * 0.36 + di * (shelfW * 0.24);
      batcher.addTRS(GEO.unitBox, MAT.deskEdge, dx, 0.23, tsPos.z + shelfD * 0.504, 0, 0, 0, shelfW * 0.20, 0.30, 0.012, false, false);
      batcher.addTRS(GEO.unitBox, MAT.brass, dx, 0.31, tsPos.z + shelfD * 0.520, 0, 0, 0, 0.11, 0.014, 0.018, false, false);
    }

    [0.68, 1.16, 1.60].forEach((sy) => {
      batcher.addTRS(GEO.unitBox, MAT.deskTop, tsPos.x, sy, tsPos.z, 0, 0, 0, shelfW, 0.042, shelfD, true, true);
    });
    batcher.addTRS(GEO.unitBox, MAT.partitionGlass, tsPos.x, 1.02, tsPos.z - shelfD * 0.45, 0, 0, 0, shelfW - 0.08, 1.16, 0.02, false, false);

    // Recessed warm museum LED strip bars beneath upper tiers (0 extra PointLights!)
    const trophyLedMat = bag.mat(new THREE.MeshStandardMaterial({
      color: "#fff4de",
      emissive: "#ffc46e",
      emissiveIntensity: 0.16,
      roughness: 0.25,
    }));
    [1.134, 1.574].forEach((ly) => {
      batcher.addTRS(GEO.unitBox, trophyLedMat, tsPos.x, ly, tsPos.z - 0.08, 0, 0, 0, shelfW - 0.16, 0.010, 0.024, false, false);
    });
    practicalLights.trophyLedMat = trophyLedMat;

    // Subtle warm additive backlight glow pool active ONLY at dusk/night (0 daytime draw calls!)
    const trophyGlowMat = bag.mat(new THREE.MeshBasicMaterial({
      map: warmGlowTex,
      color: "#ffbe66",
      transparent: true,
      opacity: 0.0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    }));
    const trophyGlowMesh = new THREE.Mesh(GEO.unitPlane, trophyGlowMat);
    trophyGlowMesh.position.set(tsPos.x, 1.08, tsPos.z - shelfD * 0.36);
    trophyGlowMesh.scale.set(shelfW * 1.18, 1.15, 1);
    trophyGlowMesh.visible = false;
    freezeStatic(trophyGlowMesh);
    root.add(trophyGlowMesh);
    practicalLights.trophyGlowMat = trophyGlowMat;
    practicalLights.trophyGlowMesh = trophyGlowMesh;

    // Register all 8 unobstructed trophy pedestal anchors + tiny flush brass front-edge museum plaques
    for (const ped of ts.pedestals) {
      const p3 = floorGridTo3D(ped.gx, ped.gy);
      const rowY = ped.shelfRow === 0 ? 1.185 : 0.705;
      batcher.addTRS(GEO.unitBox, MAT.brass, p3.x, rowY - 0.024, tsPos.z + shelfD * 0.506, 0, 0, 0, 0.14, 0.016, 0.008, false, false);
      trophyAnchors.push({
        index: ped.index,
        pos: new THREE.Vector3(p3.x, rowY, tsPos.z + 0.02),
      });
    }

    // Curated Top Shelf (`y = 1.621` — holds ZERO trophy pedestals across all 4 archetypes!):
    const topY = 1.621;
    // 1) Left: color-coordinated art book stack (horizontal + leaning upright + brass bookend)
    const bx0 = tsPos.x - shelfW * 0.38;
    batcher.addTRS(GEO.unitBox, MAT.books[0], bx0, topY + 0.016, tsPos.z + 0.01, 0, 0.08, 0, 0.22, 0.032, 0.16, false, false);
    batcher.addTRS(GEO.unitBox, MAT.books[2], bx0, topY + 0.044, tsPos.z + 0.01, 0, -0.04, 0, 0.19, 0.024, 0.14, false, false);
    batcher.addTRS(GEO.unitBox, MAT.brass, bx0 + 0.135, topY + 0.085, tsPos.z, 0, 0, 0, 0.014, 0.17, 0.12, false, false);
    [1, 3, 4].forEach((bi, k) => {
      const bh = 0.20 + (k === 1 ? 0.045 : 0);
      const tilt = k === 2 ? -0.24 : 0;
      batcher.addTRS(GEO.unitBox, MAT.books[bi % MAT.books.length], bx0 + 0.17 + k * 0.044 + (k === 2 ? 0.028 : 0), topY + bh * 0.5, tsPos.z, 0, 0, tilt, 0.034, bh, 0.15, true, false);
    });
    // 2) Left-mid: miniature vintage rangefinder camera (graphite body + aluminum top + chrome lens + brass shutter!)
    const camX = tsPos.x - 0.20;
    batcher.addTRS(GEO.unitBox, MAT.graphite, camX, topY + 0.046, tsPos.z + 0.02, 0, 0.18, 0, 0.145, 0.072, 0.068, true, false);
    batcher.addTRS(GEO.unitBox, MAT.aluminum, camX, topY + 0.092, tsPos.z + 0.02, 0, 0.18, 0, 0.145, 0.024, 0.068, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.chrome, camX + 0.012, topY + 0.048, tsPos.z + 0.066, Math.PI / 2, 0.18, 0, 0.056, 0.042, 0.056, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.screenDark, camX + 0.015, topY + 0.048, tsPos.z + 0.086, Math.PI / 2, 0.18, 0, 0.038, 0.008, 0.038, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.brass, camX - 0.042, topY + 0.110, tsPos.z + 0.018, 0, 0, 0, 0.018, 0.014, 0.018, false, false);
    // 3) Center: pair of matte ceramic vases/vessels (tall fluted terracotta + rounded cream-sage vessel)
    const vCx = tsPos.x + 0.08;
    batcher.addTRS(GEO.unitCyl, MAT.terracottaPot, vCx, topY + 0.125, tsPos.z - 0.02, 0, 0, 0, 0.115, 0.25, 0.115, true, false);
    batcher.addTRS(GEO.unitCyl, MAT.terracottaPot, vCx, topY + 0.265, tsPos.z - 0.02, 0, 0, 0, 0.062, 0.048, 0.062, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.ceramicCream, vCx + 0.135, topY + 0.072, tsPos.z + 0.04, 0, 0, 0, 0.11, 0.14, 0.11, false, false);
    batcher.addTRS(GEO.unitCyl, MAT.ceramicSage, vCx + 0.135, topY + 0.15, tsPos.z + 0.04, 0, 0, 0, 0.048, 0.032, 0.048, false, false);
    // 4) Right-mid: wooden storage box w/ tiny brass label pull
    const boxX = tsPos.x + 0.44;
    batcher.addTRS(GEO.unitBox, MAT.wicker, boxX, topY + 0.068, tsPos.z, 0, -0.05, 0, 0.25, 0.135, 0.21, true, false);
    batcher.addTRS(GEO.unitBox, MAT.walnut, boxX, topY + 0.142, tsPos.z, 0, -0.05, 0, 0.265, 0.022, 0.225, false, false);
    batcher.addTRS(GEO.unitBox, MAT.brass, boxX, topY + 0.075, tsPos.z + 0.108, 0, -0.05, 0, 0.068, 0.026, 0.010, false, false);
    // 5) Far-right outer corner: mini potted trailing pothos draping strictly outside the right post (0 pedestal overlap!)
    const potX = tsPos.x + shelfW * 0.41;
    batcher.addTRS(GEO.cupCyl, MAT.ceramicSage, potX, topY + 0.052, tsPos.z + 0.02, 0, 0, 0, 1.22, 1.12, 1.22, true, false);
    batcher.addTRS(GEO.unitCyl, MAT.soil, potX, topY + 0.098, tsPos.z + 0.02, 0, 0, 0, 0.098, 0.01, 0.098, false, false);
    for (let li = 0; li < 4; li++) {
      const a = (li / 4) * Math.PI * 2;
      batcher.addTRS(miniLeafGeo, li % 2 === 0 ? MAT.leafMid : MAT.leafDeep, potX + Math.cos(a) * 0.045, topY + 0.124, tsPos.z + 0.02 + Math.sin(a) * 0.045, 0.2, a, 0, 0.62, 0.34, 0.48, false, false);
    }
    for (let k = 0; k < 5; k++) {
      batcher.addTRS(miniLeafGeo, k % 2 === 0 ? MAT.leafMid : MAT.leafOlive, potX + 0.135 + Math.sin(k * 1.1) * 0.018, topY + 0.075 - k * 0.065, tsPos.z + 0.04 + k * 0.008, 0.5, k * 0.9, 0, 0.50, 0.24, 0.36, false, false);
    }
  }

  // --- M. Multi-Style Botanical Planters & Tasteful Perimeter Corner Accents (`layout.plants` — Batched!) ---
  const potPts = [
    new THREE.Vector2(0.0, 0.0),
    new THREE.Vector2(0.18, 0.0),
    new THREE.Vector2(0.24, 0.14),
    new THREE.Vector2(0.23, 0.40),
    new THREE.Vector2(0.25, 0.43),
    new THREE.Vector2(0.21, 0.44),
    new THREE.Vector2(0.20, 0.36),
  ];
  const basketPts = [
    new THREE.Vector2(0.0, 0.0),
    new THREE.Vector2(0.17, 0.0),
    new THREE.Vector2(0.26, 0.18),
    new THREE.Vector2(0.24, 0.36),
    new THREE.Vector2(0.21, 0.42),
    new THREE.Vector2(0.19, 0.36),
  ];
  const sharedPotGeo = bag.geo(new THREE.LatheGeometry(potPts, 16));
  const basketPotGeo = bag.geo(new THREE.LatheGeometry(basketPts, 16));
  const potRimTorusGeo = bag.geo(new THREE.TorusGeometry(0.235, 0.018, 6, 16));
  const potMats = {
    terracotta: MAT.terracottaPot,
    ceramic_cream: MAT.ceramicCream,
    ceramic_sage: MAT.ceramicSage,
    matte_stone: MAT.wicker,
  };
  const _leafEuler = new THREE.Euler(0, 0, 0, "YXZ");
  const _leafQuat = new THREE.Quaternion();
  const _leafPos = new THREE.Vector3();
  const _leafScale = new THREE.Vector3();

  const swayLeafMap = new Map();
  function addSwayLeaf(geo, mat, x, y, z, rx, ry, rz, s, phase, castShadow = false) {
    const key = `${geo.uuid}|${mat.uuid}`;
    let b = swayLeafMap.get(key);
    if (!b) {
      b = { geo, mat, castShadow, items: [] };
      swayLeafMap.set(key, b);
    }
    b.items.push({ x, y, z, rx, ry, rz, s, phase });
  }

  for (let pIdx = 0; pIdx < layout.plants.length; pIdx++) {
    const pl = layout.plants[pIdx];
    const p3 = tileCenter3D(pl.gx, pl.gy);
    const scale = pl.scale || 1.0;
    const plantPhase = (pl.gx * 0.73 + pl.gy * 1.19);
    addBatchedShadow(p3.x, p3.z, 0.37 * scale, 0.37 * scale, 0.010);

    const styleIdx = pIdx % 3;
    const potMat = potMats[pl.pot] || (styleIdx === 0 ? MAT.terracottaPot : styleIdx === 1 ? MAT.ceramicCream : MAT.wicker);
    let potLift = 0;
    if (styleIdx === 0) {
      // Style 0: Ribbed terracotta pot w/ shallow clay saucer & crisp collar bands
      batcher.addTRS(GEO.unitCyl, MAT.terracottaPot, p3.x, 0.018 * scale, p3.z, 0, 0, 0, 0.45 * scale, 0.034 * scale, 0.45 * scale, false, true);
      batcher.addTRS(sharedPotGeo, potMat, p3.x, 0.02 * scale, p3.z, 0, 0, 0, scale, scale, scale, true, true);
      batcher.addTRS(potRimTorusGeo, MAT.potRim, p3.x, 0.36 * scale, p3.z, Math.PI / 2, 0, 0, scale * 1.02, scale * 1.02, scale, false, false);
      batcher.addTRS(potRimTorusGeo, MAT.potRim, p3.x, 0.24 * scale, p3.z, Math.PI / 2, 0, 0, scale * 0.99, scale * 0.99, scale * 0.72, false, false);
      potLift = 0.02 * scale;
    } else if (styleIdx === 1) {
      // Style 1: Mid-century footed fluted ceramic planter on slim walnut tripod legs!
      potLift = 0.08 * scale;
      for (let lk = 0; lk < 4; lk++) {
        const la = (lk / 4) * Math.PI * 2 + Math.PI / 4;
        batcher.addTRS(GEO.taperLeg, MAT.walnut, p3.x + Math.cos(la) * 0.21 * scale, 0.14 * scale, p3.z + Math.sin(la) * 0.21 * scale, 0, 0, 0, 0.95 * scale, 0.28 * scale, 0.95 * scale, true, false);
      }
      batcher.addTRS(sharedPotGeo, potMat, p3.x, potLift, p3.z, 0, 0, 0, scale * 0.96, scale * 0.92, scale * 0.96, true, true);
      batcher.addTRS(potRimTorusGeo, MAT.brass, p3.x, potLift + 0.37 * scale, p3.z, Math.PI / 2, 0, 0, scale * 0.98, scale * 0.98, scale * 0.58, false, false);
    } else {
      // Style 2: Woven seagrass belly basket planter w/ horizontal two-tone band!
      batcher.addTRS(basketPotGeo, MAT.wicker, p3.x, 0, p3.z, 0, 0, 0, scale, scale, scale, true, true);
      batcher.addTRS(potRimTorusGeo, MAT.throwBlanket, p3.x, 0.20 * scale, p3.z, Math.PI / 2, 0, 0, scale * 1.08, scale * 1.08, scale * 1.15, false, false);
      batcher.addTRS(potRimTorusGeo, MAT.walnut, p3.x, 0.34 * scale, p3.z, Math.PI / 2, 0, 0, scale * 0.98, scale * 0.98, scale * 0.72, false, false);
    }
    const soilY = potLift + 0.37 * scale;
    batcher.addTRS(GEO.unitCyl, MAT.soil, p3.x, soilY, p3.z, 0, 0, 0, 0.39 * scale, 0.05 * scale, 0.39 * scale, false, false);

    const goldenAngle = 2.39996;
    if (pl.kind === "monstera") {
      const mCount = 10;
      for (let i = 0; i < mCount; i++) {
        const ang = i * goldenAngle + rng() * 0.2;
        const tier = i / mCount;
        const stemH = (0.34 + tier * 0.52) * scale;
        const reach = (0.18 + (1 - tier * 0.42) * 0.27) * scale;
        const tipX = p3.x + Math.cos(ang) * reach;
        const tipY = soilY + stemH;
        const tipZ = p3.z + Math.sin(ang) * reach;
        batcher.addTRS(GEO.unitCyl, MAT.leafDeep, (p3.x + tipX) * 0.5, (soilY + tipY) * 0.5, (p3.z + tipZ) * 0.5, Math.sin(ang) * 0.32, 0, -Math.cos(ang) * 0.32, 0.025 * scale, stemH, 0.025 * scale, false, false);
        const ls = (0.64 + (1 - tier * 0.28) * 0.34) * scale;
        addSwayLeaf(GEO.monsteraLeaf, i % 3 === 0 ? MAT.leafDeep : MAT.leafMid, tipX, tipY, tipZ, 0.54 + tier * 0.24, -ang + Math.PI / 2, 0, ls, plantPhase + i * 0.65, true);
      }
    } else if (pl.kind === "bamboo") {
      for (let b = 0; b < 4; b++) {
        const ba = (b / 4) * Math.PI * 2 + 0.3;
        const bh = (0.80 + b * 0.16) * scale;
        const cx = p3.x + Math.cos(ba) * 0.07;
        const cz = p3.z + Math.sin(ba) * 0.07;
        batcher.addTRS(GEO.unitCyl, MAT.bambooStalk, cx, soilY + bh * 0.5, cz, 0, 0, 0, 0.048 * scale, bh, 0.048 * scale, true, false);
        for (let k = 0; k < 5; k++) {
          const la = ba + k * 1.45;
          addSwayLeaf(GEO.oliveLeaf, k % 2 === 0 ? MAT.leafMid : MAT.leafDeep, cx, soilY + bh * (0.48 + k * 0.12), cz, 0.65, la, 0.25, 0.88 * scale, plantPhase + b * 0.9 + k * 0.5, false);
        }
      }
    } else {
      const isOlive = pl.kind === "olive";
      batcher.addTRS(GEO.taperLeg, MAT.walnut, p3.x, soilY + 0.50 * scale, p3.z, 0.04, 0, 0.04, 1.15 * scale, 1.0 * scale, 1.15 * scale, true, false);
      const leafCount = isOlive ? 18 : 14;
      for (let i = 0; i < leafCount; i++) {
        const t = 0.34 + (i / (leafCount - 1)) * 0.66;
        const ang = i * goldenAngle;
        const ls = (0.68 + Math.sin(t * Math.PI) * 0.36) * scale;
        addSwayLeaf(
          isOlive ? GEO.oliveLeaf : GEO.fiddleLeaf,
          isOlive ? (i % 3 === 0 ? MAT.leafMid : MAT.leafOlive) : (i % 2 === 0 ? MAT.leafMid : MAT.leafDeep),
          p3.x + Math.cos(ang) * (0.045 + (1 - t) * 0.03),
          soilY + t * 1.06 * scale,
          p3.z + Math.sin(ang) * (0.045 + (1 - t) * 0.03),
          0.48 + (1 - t) * 0.44,
          -ang + Math.PI / 2,
          0,
          ls,
          plantPhase + i * 0.52,
          true,
        );
      }
    }
  }

  // Tasteful corner accent: slim Scandinavian wooden coat rack w/ cap, hanging canvas tote & ceramic umbrella stand
  // Pick the first verified unobstructed perimeter corner coordinate (zero overlap with plants/desks/doors/seats!)
  {
    const avoidPts = [];
    for (const pl of layout.plants) avoidPts.push(tileCenter3D(pl.gx, pl.gy));
    for (const d of layout.desks) {
      avoidPts.push(rectCenter3D(d));
      avoidPts.push(tileCenter3D(d.chairX, d.chairY));
    }
    for (const s of layout.lounge.seats) avoidPts.push(tileCenter3D(s.gx, s.gy));
    for (const st of layout.espressoBar.stools) avoidPts.push(tileCenter3D(st.gx, st.gy));
    if (layout.espressoBar.bistroTable) {
      avoidPts.push(rectCenter3D(layout.espressoBar.bistroTable.solidRect));
      for (const bc of layout.espressoBar.bistroTable.chairs) avoidPts.push(tileCenter3D(bc.gx, bc.gy));
    }
    avoidPts.push(tileCenter3D(layout.meetingRoom.door.approachX, layout.meetingRoom.door.approachY));
    if (layout.bedroom?.door) {
      avoidPts.push(tileCenter3D(layout.bedroom.door.approachX, layout.bedroom.door.approachY));
      if (layout.bedroom.door.side === "west" && (layout.bedroom.door.width || 1) >= 2) {
        avoidPts.push(tileCenter3D(layout.bedroom.door.approachX, layout.bedroom.door.approachY + 1));
      }
    }
    avoidPts.push(tileCenter3D(layout.decor.floorLamp.gx, layout.decor.floorLamp.gy));
    const candidates = [
      { gx: 1, gy: 21 },
      { gx: 36, gy: 21 },
      { gx: 1, gy: 12 },
      { gx: 36, gy: 13 },
      { gx: 12, gy: 21 },
      { gx: 25, gy: 21 },
      { gx: 1, gy: 18 },
      { gx: 36, gy: 18 },
    ];
    let rackPt = null;
    for (const c of candidates) {
      const pt = tileCenter3D(c.gx, c.gy);
      const insideMr = c.gx >= layout.meetingRoom.gx - 0.5 && c.gx <= layout.meetingRoom.gx + layout.meetingRoom.gw + 0.5
        && c.gy >= layout.meetingRoom.gy - 0.5 && c.gy <= layout.meetingRoom.gy + layout.meetingRoom.gh + 0.5;
      if (insideMr) continue;
      if (layout.bedroom) {
        const bd = layout.bedroom;
        const insideBd = c.gx >= bd.gx - 0.8 && c.gx <= bd.gx + bd.gw + 0.8
          && c.gy >= bd.gy - 0.8 && c.gy <= bd.gy + bd.gh + 0.8;
        if (insideBd) continue;
      }
      let clear = true;
      for (const ap of avoidPts) {
        if (Math.hypot(pt.x - ap.x, pt.z - ap.z) < 0.88) { clear = false; break; }
      }
      if (clear) { rackPt = pt; break; }
    }
    if (rackPt) {
      const rx = rackPt.x;
      const rz = rackPt.z;
      addBatchedShadow(rx, rz, 0.34, 0.34, 0.010);
      // Tapered walnut coat tree pole + 3 tripod legs + brass peg hooks
      batcher.addTRS(GEO.unitCyl, MAT.walnut, rx, 0.90, rz, 0, 0, 0, 0.048, 1.66, 0.048, true, false);
      for (let i = 0; i < 3; i++) {
        const a = (i / 3) * Math.PI * 2 + 0.4;
        batcher.addTRS(GEO.taperLeg, MAT.walnut, rx + Math.cos(a) * 0.14, 0.14, rz + Math.sin(a) * 0.14, Math.sin(a) * 0.58, 0, -Math.cos(a) * 0.58, 1.0, 0.36, 1.0, true, false);
      }
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * Math.PI * 2 + 0.2;
        const hy = 1.48 + (i % 2) * 0.12;
        batcher.addTRS(GEO.unitCyl, MAT.brass, rx + Math.cos(a) * 0.09, hy, rz + Math.sin(a) * 0.09, Math.sin(a) * 0.72, 0, -Math.cos(a) * 0.72, 0.018, 0.18, 0.018, false, false);
      }
      // Cute hanging linen tote bag & soft terracotta scarf/cap accent
      batcher.addTRS(GEO.unitBox, MAT.throwBlanket, rx + 0.13, 1.28, rz + 0.05, 0, 0.35, -0.08, 0.065, 0.24, 0.20, true, false);
      batcher.addTRS(miniLeafGeo, MAT.pillowA, rx - 0.09, 1.64, rz - 0.03, 0.25, 0, 0.35, 1.75, 0.82, 1.75, true, false);
      // Companion ceramic umbrella stand w/ 2 folded umbrellas
      const ux = rx + (rx > 0 ? -0.30 : 0.30);
      const uz = rz - 0.06;
      addBatchedShadow(ux, uz, 0.16, 0.16, 0.010);
      batcher.addTRS(GEO.unitCyl, MAT.ceramicCream, ux, 0.21, uz, 0, 0, 0, 0.20, 0.42, 0.20, true, true);
      batcher.addTRS(GEO.unitCyl, MAT.brass, ux, 0.415, uz, 0, 0, 0, 0.21, 0.018, 0.21, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.pillowSlate, ux - 0.025, 0.38, uz + 0.01, 0.08, 0, 0.12, 0.036, 0.48, 0.036, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.walnut, ux - 0.05, 0.61, uz + 0.03, 0.08, 0, 0.12, 0.022, 0.09, 0.022, false, false);
      batcher.addTRS(GEO.unitCyl, MAT.pillowB, ux + 0.03, 0.36, uz - 0.015, -0.10, 0, -0.10, 0.032, 0.44, 0.032, false, false);
    }
  }
  const _leafMat4 = new THREE.Matrix4();
  for (const b of swayLeafMap.values()) {
    const inst = new THREE.InstancedMesh(b.geo, b.mat, b.items.length);
    inst.castShadow = b.castShadow;
    inst.receiveShadow = false;
    inst.frustumCulled = false;
    for (let i = 0; i < b.items.length; i++) {
      const it = b.items[i];
      _leafPos.set(it.x, it.y, it.z);
      _leafEuler.set(it.rx, it.ry, it.rz, "YXZ");
      _leafQuat.setFromEuler(_leafEuler);
      _leafScale.set(it.s, it.s, it.s);
      _leafMat4.compose(_leafPos, _leafQuat, _leafScale);
      inst.setMatrixAt(i, _leafMat4);
    }
    inst.instanceMatrix.needsUpdate = true;
    root.add(inst);
    bag.geo(inst); // InstancedMesh exposes dispose() to free its instanceMatrix GPU buffer on room swap
    exteriorRefs.plantSwayBuckets.push({ inst, items: b.items });
  }

  // Flush ALL static architectural/furniture/foliage buckets into minimal InstancedMesh draw calls!
  const batchedDrawCalls = batcher.flush(root);

  // --- M2. Oversized A+B Hybrid Outer Office Floorplate & Full-Bleed Exterior (`office-outer-3d.js`) ---
  // Strictly non-interactive (NEVER pushed into `interactivePickables`), disposed cleanly via `bag`.
  const outer3D = buildOuterOffice3D({
    layout,
    placement: outerPlacement,
    wallStyle: outerWallStyle,
    pal,
    tc,
    bag,
    root,
    MAT,
    GEO,
    warmGlowTex,
    sunbeamTex,
    floorHalfW: FLOOR_HALF_W,
    floorHalfD: FLOOR_HALF_D,
    wallH: WALL_H,
    annexRect3D,
  });

  // --- N. Interactive Zone Hitboxes & Floor Hover Glow Rings ---
  const zoneColorMap = {
    territory_map: tc.accent || "#2c62e8",
    board: "#d97706",
    star_map: "#7c3aed",
    tavern: "#c97a3a",
    trophies: "#eab308",
    desks: "#0284c7",
    lounge: "#16a34a",
    bedroom: "#8b6fa8",
  };
  const sharedHitMat = bag.mat(new THREE.MeshBasicMaterial({ visible: false }));
  const sharedRingGeo = bag.geo(new THREE.RingGeometry(0.92, 1.0, 40));

  for (const iz of layout.interactiveZones) {
    const center = floorGridTo3D(iz.centerX, iz.centerY);
    const sx = Math.max(0.95, iz.bounds.gw * 0.5 - 0.15);
    const sz = Math.max(0.75, iz.bounds.gh * 0.6 - 0.15);
    const sy = iz.action === "star_map" || iz.action === "trophies" ? 1.85 : iz.action === "board" ? 1.75 : 1.35;
    const zCol = zoneColorMap[iz.action] || tc.accent || "#2c62e8";

    const hitMesh = new THREE.Mesh(GEO.unitBox, sharedHitMat);
    hitMesh.position.set(center.x, sy * 0.5, center.z);
    hitMesh.scale.set(sx, sy, sz);
    hitMesh.userData = { pickType: "zone", pickId: iz.id, zoneObj: iz, color: zCol };
    freezeStatic(hitMesh);
    root.add(hitMesh);
    interactivePickables.push(hitMesh);

    const ringMat = bag.mat(new THREE.MeshBasicMaterial({
      color: zCol,
      transparent: true,
      opacity: 0.0,
      side: THREE.DoubleSide,
      depthWrite: false,
    }));
    const ring = new THREE.Mesh(sharedRingGeo, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.scale.set(Math.min(2.5, sx * 0.48), Math.min(1.8, sz * 0.48), 1);
    ring.position.set(center.x, 0.032, center.z);
    ring.visible = false;
    freezeStatic(ring);
    root.add(ring);
    zoneHighlights.set(iz.id, { ring, mat: ringMat, targetOpacity: 0 });
  }

  return {
    root,
    bag,
    MAT,
    practicalLights,
    workstations,
    bedroomBeds,
    bedDuvetInst,
    dynChairs,
    monitorAtlas,
    monitorScreenMat,
    interactivePickables,
    zoneHighlights,
    sunBeamMats,
    sunBeamInst,
    floorSunInst,
    floorSunMat,
    exteriorRefs,
    holoRefs,
    espressoSteamOrigin,
    trophyAnchors,
    batchedDrawCalls: batchedDrawCalls + (outer3D?.drawCallCount || 0),
    outerPlacement,
    outerWallStyle,
    outer3D,
  };
}

// ============================================================================
// 11. Main Production 3D Engine Factory (`createOfficeEngine3D`)
// ============================================================================

/**
 * Create the Production Real-Time 3D Modern Office Engine (`style: "3d"`).
 * Implements 100% of `OfficeEngineAPI` from `shared/office-layout.ts`.
 *
 * @param {HTMLElement} container - DOM container element that hosts the WebGL canvas + frosted overlay.
 * @param {import("../../shared/office-layout").OfficeEngineOptions} [options={}]
 */
export function createOfficeEngine3D(container, options = {}) {
  if (!container || typeof container.appendChild !== "function") {
    throw new Error("createOfficeEngine3D requires a valid DOM container element");
  }
  const host = container.tagName === "CANVAS" && container.parentElement ? container.parentElement : container;
  ensureOverlayStyles();

  // Ensure host provides a positioning context for the absolute frosted overlay
  const prevPositionStyle = host.style.position;
  let patchedHostPosition = false;
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const compPos = window.getComputedStyle(host).position;
    if (!compPos || compPos === "static") {
      host.style.position = "relative";
      patchedHostPosition = true;
    }
  } else if (!host.style.position) {
    host.style.position = "relative";
    patchedHostPosition = true;
  }

  // Resolve injected or default helpers
  const resolveTownAvatar = typeof options.resolveTownAvatar === "function" ? options.resolveTownAvatar : defaultResolveTownAvatar;
  const pickResidentLine = typeof options.pickResidentLine === "function" ? options.pickResidentLine : defaultPickResidentLine;
  const residentDefs = Array.isArray(options.residents) && options.residents.length ? options.residents : TOWN_RESIDENTS;

  // Initial layout
  let currentLayout =
    options.layout ||
    generateOfficeLayout(
      options.groupId || "default-group",
      options.layoutSeed ?? 0,
      options.citizenCount ?? 4,
    );
  let hasExternalLayout = Boolean(options.layout);
  let currentLayoutSig = layoutSignature(currentLayout);

  let callbacks = options.callbacks || {};
  let stripMode = Boolean(options.stripMode);
  let viewLocked = Boolean(options.initialViewLocked);
  let residentMode = normalizeResidentMode(options.residentMode, options.showResidents);
  let showResidents = residentMode !== "off";

  // Persistent GPU bag for engine-lifetime shared resources (sky, particles, char pool, shared textures)
  const persistentBag = createDisposableBag();

  // --- Mobile Performance & Coarse-Pointer Detection ---
  const coarsePointerQuery =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(pointer: coarse)")
      : null;
  function isCoarsePointer() {
    return Boolean(coarsePointerQuery?.matches);
  }
  function detectMobilePerf() {
    if (typeof window === "undefined") return false;
    const minDim = Math.min(window.innerWidth || 9999, window.innerHeight || 9999);
    return isCoarsePointer() || minDim <= 500;
  }
  let isMobilePerf = detectMobilePerf();
  function getEffectivePixelRatio() {
    const rawDpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
    return Math.min(rawDpr, isMobilePerf ? 1.5 : 2);
  }

  // --- Renderer, Scene, PMREM Studio Environment, Camera & OrbitControls ---
  const renderer = new THREE.WebGLRenderer({
    antialias: true,
    alpha: false,
    powerPreference: "high-performance",
  });
  renderer.setPixelRatio(getEffectivePixelRatio());
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.06;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;

  // Smart dirty-gated shadow map scheduler (60Hz on locomotion/sun lerp, ~7.4Hz calm idle sway, 0Hz reducedMotion idle!)
  const SHADOW_IDLE_INTERVAL_SEC = 0.135;
  let shadowMapDirty = true;
  let shadowIdleAccum = 0;
  let prevSunShadowX = Number.NaN;
  let prevSunShadowY = Number.NaN;
  let prevSunShadowZ = Number.NaN;
  let prevSunShadowInt = Number.NaN;
  let prevSunShadowLit = true;
  let prevActorShadowCount = -1;
  let prevBedDuvetMask = 0;
  function markShadowMapDirty() {
    shadowMapDirty = true;
    shadowIdleAccum = 0;
  }
  renderer.domElement.style.display = "block";
  renderer.domElement.style.width = "100%";
  renderer.domElement.style.height = "100%";
  renderer.domElement.style.outline = "none";
  renderer.domElement.style.touchAction = "none";
  host.appendChild(renderer.domElement);

  const scene = new THREE.Scene();

  const pmremGenerator = new THREE.PMREMGenerator(renderer);
  const roomEnv = new RoomEnvironment();
  const envRT = pmremGenerator.fromScene(roomEnv, 0.04);
  scene.environment = envRT.texture;
  scene.environmentIntensity = 0.52;
  roomEnv.dispose();
  pmremGenerator.dispose();

  const DEFAULT_OVERVIEW_DIST = 25.5;
  const BASE_MAX_DIST = 26.0;
  const CAM_MIN_POLAR = 0.34;
  const CAM_MAX_POLAR = 0.95;
  const CAM_MIN_AZIMUTH = 0.14;
  const CAM_MAX_AZIMUTH = 1.32;
  const camera = new THREE.PerspectiveCamera(31, 16 / 9, 0.25, 240);
  camera.position.set(15.32, 16.15, 14.88);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.068;
  controls.screenSpacePanning = false;
  controls.target.set(2.95, 0.45, -0.95);
  controls.minPolarAngle = CAM_MIN_POLAR;
  controls.maxPolarAngle = CAM_MAX_POLAR;
  controls.minAzimuthAngle = CAM_MIN_AZIMUTH;
  controls.maxAzimuthAngle = CAM_MAX_AZIMUTH;
  controls.minDistance = 6.5;
  controls.maxDistance = BASE_MAX_DIST;
  controls.panSpeed = 0.72;
  controls.rotateSpeed = 0.68;
  controls.enableRotate = !viewLocked && !stripMode;
  controls.enablePan = !viewLocked;
  controls.enableZoom = !stripMode;

  function syncTouchControlsMapping() {
    if (!controls.touches || !THREE.TOUCH) return;
    if (isCoarsePointer()) {
      controls.touches.ONE = THREE.TOUCH.PAN;
      controls.touches.TWO = THREE.TOUCH.DOLLY_ROTATE;
    } else {
      controls.touches.ONE = THREE.TOUCH.ROTATE;
      controls.touches.TWO = THREE.TOUCH.DOLLY_PAN;
    }
  }
  syncTouchControlsMapping();

  // Responsive viewport dimensions, portrait optics & mobile bottom-sheet view offset state
  let viewportW = 1;
  let viewportH = 1;
  const viewportInsets = { top: 0, right: 0, bottom: 0, left: 0 };
  let curViewOffsetY = 0;
  let targetViewOffsetY = 0;
  let appliedViewOffsetY = 0;
  let appliedViewW = 0;
  let appliedViewH = 0;

  function computeTargetViewOffsetY(w = viewportW, h = viewportH) {
    if (stripMode || w > 767 || viewportInsets.bottom <= 0 || h <= 1) {
      return 0;
    }
    const top = clamp(viewportInsets.top, 0, Math.max(0, h - 80));
    const bottom = clamp(viewportInsets.bottom, 0, h);
    const desiredScrY = top + Math.max(80, h - top - bottom) * 0.50;
    return Math.round(h * 0.5 - desiredScrY);
  }

  function syncCameraViewOffset(w = viewportW, h = viewportH, force = false) {
    const safeW = Math.max(1, Math.round(Number(w) || 1));
    const safeH = Math.max(1, Math.round(Number(h) || 1));
    const roundedY = Math.round(curViewOffsetY);
    if (roundedY === 0 && targetViewOffsetY === 0) {
      if (camera.view && camera.view.enabled) {
        camera.clearViewOffset();
      } else if (force) {
        camera.updateProjectionMatrix();
      }
      appliedViewOffsetY = 0;
      appliedViewW = safeW;
      appliedViewH = safeH;
      return;
    }
    if (
      !force &&
      camera.view?.enabled &&
      appliedViewOffsetY === roundedY &&
      appliedViewW === safeW &&
      appliedViewH === safeH
    ) {
      return;
    }
    camera.setViewOffset(safeW, safeH, 0, roundedY, safeW, safeH);
    appliedViewOffsetY = roundedY;
    appliedViewW = safeW;
    appliedViewH = safeH;
  }

  function applyResponsiveCameraOptics(w, h) {
    const safeW = Math.max(1, Math.round(Number(w) || viewportW || 1));
    const safeH = Math.max(1, Math.round(Number(h) || viewportH || 1));
    const aspect = Math.max(0.25, safeW / Math.max(1, safeH));
    if (aspect < 1.0) {
      const targetHFovRad = (30 * Math.PI) / 180;
      const vFov = clamp((2 * Math.atan(Math.tan(targetHFovRad * 0.5) / aspect) * 180) / Math.PI, 31, 54);
      const vFovRad = (vFov * Math.PI) / 180;
      const effMaxPolar = Math.min(CAM_MAX_POLAR, Math.PI * 0.5 - vFovRad * 0.5 - 0.19);
      camera.fov = vFov;
      camera.aspect = aspect;
      controls.maxPolarAngle = effMaxPolar;
    } else {
      camera.fov = 31;
      camera.aspect = aspect;
      controls.maxPolarAngle = CAM_MAX_POLAR;
    }
    targetViewOffsetY = computeTargetViewOffsetY(safeW, safeH);
    curViewOffsetY = targetViewOffsetY;
    syncCameraViewOffset(safeW, safeH, true);
  }

  {
    const initRect = typeof host.getBoundingClientRect === "function" ? host.getBoundingClientRect() : null;
    const initW = Math.max(1, Math.round((initRect && initRect.width) || host.clientWidth || 640));
    const initH = Math.max(1, Math.round((initRect && initRect.height) || host.clientHeight || 360));
    viewportW = initW;
    viewportH = initH;
    applyResponsiveCameraOptics(initW, initH);
  }
  controls.update();

  // Zero-GC scratch buffers for exact closed-form affine ground-frustum clamping
  const _clampCx = new Float64Array(4);
  const _clampCz = new Float64Array(4);
  const _clampBx = new Float64Array(4);
  const _clampBz = new Float64Array(4);
  const _clampSigns = [[-1, -1], [1, -1], [1, 1], [-1, 1]];

  /**
   * Exact zero-GC closed-form frustum clamp:
   * Projects all 4 NDC viewport corners onto `y = 0` (`hit_xz = target_xz + d * c + b`),
   * solves exact `dMax` so the ground footprint fits strictly inside `OUTER_WORLD_BOUNDS.clamp*`,
   * then clamps `target_xz` to the intersection of outer-containment and active focus pan bounds
   * (with outer zero-void containment ALWAYS winning on extreme aspect ratios).
   */
  function clampCameraPose(posVec, targetVec, syncLiveCamera = false) {
    const B = OUTER_WORLD_BOUNDS;
    targetVec.y = clamp(Number.isFinite(targetVec.y) ? targetVec.y : 0.50, B.panMinY, B.panMaxY);

    let ox = posVec.x - targetVec.x;
    let oy = posVec.y - targetVec.y;
    let oz = posVec.z - targetVec.z;
    let radius = Math.hypot(ox, oy, oz);
    if (!Number.isFinite(radius) || radius < 0.01) {
      ox = 12.37;
      oy = 15.70;
      oz = 15.83;
      radius = Math.hypot(ox, oy, oz);
    }

    const maxPolar = Math.min(
      CAM_MAX_POLAR,
      Number.isFinite(controls.maxPolarAngle) ? controls.maxPolarAngle : CAM_MAX_POLAR,
    );
    const phi = clamp(Math.acos(clamp(oy / radius, -1, 1)), CAM_MIN_POLAR, maxPolar);
    const theta = clamp(Math.atan2(ox, oz), CAM_MIN_AZIMUTH, CAM_MAX_AZIMUTH);

    const sinP = Math.sin(phi);
    const cosP = Math.cos(phi);
    const sinA = Math.sin(theta);
    const cosA = Math.cos(theta);
    const camDirX = sinP * sinA;
    const camDirY = cosP;
    const camDirZ = sinP * cosA;

    const fx = -camDirX;
    const fy = -camDirY;
    const fz = -camDirZ;
    const rLen = Math.hypot(-fz, fx) || 1;
    const rx = -fz / rLen;
    const rz = fx / rLen;
    // up = cross(right, forward) with ry = 0
    const ux = -rz * fy;
    const uy = rz * fx - rx * fz;
    const uz = rx * fy;

    const aspect = clamp(camera.aspect || (16 / 9), 0.25, 4.5);
    const tanV = Math.tan((camera.fov * Math.PI) / 360);
    const tanH = tanV * aspect;
    const ty = targetVec.y;

    for (let i = 0; i < 4; i++) {
      const sx = _clampSigns[i][0];
      const sy = _clampSigns[i][1];
      const rayX = fx + sx * tanH * rx + sy * tanV * ux;
      const rayY = Math.min(-0.04, fy + sy * tanV * uy);
      const rayZ = fz + sx * tanH * rz + sy * tanV * uz;
      const invY = 1.0 / rayY;
      _clampCx[i] = camDirX - camDirY * invY * rayX;
      _clampCz[i] = camDirZ - camDirY * invY * rayZ;
      _clampBx[i] = -ty * invY * rayX;
      _clampBz[i] = -ty * invY * rayZ;
    }

    const outerW = B.clampMaxX - B.clampMinX;
    const outerD = B.clampMaxZ - B.clampMinZ;
    let dMax = BASE_MAX_DIST;
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) {
        const dcx = _clampCx[i] - _clampCx[j];
        if (dcx > 1e-6) {
          const lim = (outerW - (_clampBx[i] - _clampBx[j])) / dcx;
          if (lim < dMax) dMax = lim;
        }
        const dcz = _clampCz[i] - _clampCz[j];
        if (dcz > 1e-6) {
          const lim = (outerD - (_clampBz[i] - _clampBz[j])) / dcz;
          if (lim < dMax) dMax = lim;
        }
      }
    }
    const effMaxDist = Math.max(controls.minDistance, Math.min(BASE_MAX_DIST, dMax));
    if (syncLiveCamera) {
      controls.maxDistance = effMaxDist;
    }
    const dist = clamp(radius, controls.minDistance, effMaxDist);

    let minOffX = Infinity;
    let maxOffX = -Infinity;
    let minOffZ = Infinity;
    let maxOffZ = -Infinity;
    for (let i = 0; i < 4; i++) {
      const gx = dist * _clampCx[i] + _clampBx[i];
      const gz = dist * _clampCz[i] + _clampBz[i];
      if (gx < minOffX) minOffX = gx;
      if (gx > maxOffX) maxOffX = gx;
      if (gz < minOffZ) minOffZ = gz;
      if (gz > maxOffZ) maxOffZ = gz;
    }

    const edgeMinTx = B.clampMinX - minOffX;
    const edgeMaxTx = B.clampMaxX - maxOffX;
    const edgeMinTz = B.clampMinZ - minOffZ;
    const edgeMaxTz = B.clampMaxZ - maxOffZ;

    const loX = Math.max(edgeMinTx, B.panMinX);
    const hiX = Math.min(edgeMaxTx, B.panMaxX);
    const loZ = Math.max(edgeMinTz, B.panMinZ);
    const hiZ = Math.min(edgeMaxTz, B.panMaxZ);

    const nextTx = loX <= hiX
      ? clamp(targetVec.x, loX, hiX)
      : clamp((B.panMinX + B.panMaxX) * 0.5, Math.min(edgeMinTx, edgeMaxTx), Math.max(edgeMinTx, edgeMaxTx));
    const nextTz = loZ <= hiZ
      ? clamp(targetVec.z, loZ, hiZ)
      : clamp((B.panMinZ + B.panMaxZ) * 0.5, Math.min(edgeMinTz, edgeMaxTz), Math.max(edgeMinTz, edgeMaxTz));

    targetVec.x = nextTx;
    targetVec.z = nextTz;
    posVec.set(
      nextTx + dist * camDirX,
      ty + dist * camDirY,
      nextTz + dist * camDirZ,
    );
    if (syncLiveCamera) {
      camera.lookAt(targetVec);
    }
  }

  // --- Clean, Calm Floating Diorama Backdrop Sky Dome (1 Draw Call: Uncluttered Studio Gradient; Night/ink-dark Starlight + Crescent Moon + Subtle Silk Aurora!) ---
  const skyUniforms = {
    uTopColor: { value: new THREE.Color("#a2c6e2") },
    uMidColor: { value: new THREE.Color("#e2ecf4") },
    uBottomColor: { value: new THREE.Color("#eaece8") },
    uGlowColor: { value: new THREE.Color("#fbf4e4") },
    uGlowStrength: { value: 0.24 },
    uCelestialDir: { value: new THREE.Vector3(-0.79, -0.30, -0.535).normalize() },
    uCelestialVis: { value: 0.85 },
    uMoonMix: { value: 0.0 },
    uStarAlpha: { value: 0.0 },
    uAuroraAlpha: { value: 0.0 },
    uLightning: { value: 0.0 },
    uTime: { value: 0.0 },
    uMotionScale: { value: 1.0 },
  };
  const skyDome = freezeStatic(new THREE.Mesh(
    persistentBag.geo(new THREE.SphereGeometry(120, 36, 24)),
    persistentBag.mat(new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      toneMapped: false,
      uniforms: skyUniforms,
      vertexShader: `
        varying vec3 vRayDir;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          // Optical-infinity ray anchored to camera so zooming never shifts the backdrop horizon!
          vRayDir = wp.xyz - cameraPosition;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: `
        uniform vec3 uTopColor;
        uniform vec3 uMidColor;
        uniform vec3 uBottomColor;
        uniform vec3 uGlowColor;
        uniform float uGlowStrength;
        uniform vec3 uCelestialDir;
        uniform float uCelestialVis;
        uniform float uMoonMix;
        uniform float uStarAlpha;
        uniform float uAuroraAlpha;
        uniform float uLightning;
        uniform float uTime;
        uniform float uMotionScale;
        varying vec3 vRayDir;

        float sHash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
        }

        float sNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(sHash(i), sHash(i + vec2(1.0, 0.0)), f.x),
            mix(sHash(i + vec2(0.0, 1.0)), sHash(i + vec2(1.0, 1.0)), f.x),
            f.y
          );
        }

        void main() {
          vec3 d = normalize(vRayDir);
          float animT = uTime * uMotionScale;

          // Smooth gallery backdrop elevation mapped for default downward isometric camera
          float elRaw = (d.y + 0.49) / 0.31;
          float el = clamp(elRaw, 0.0, 1.45);
          float skyMask = smoothstep(-0.18, 0.14, elRaw);

          // Serene, uncluttered studio gradient framing the floating cutaway diorama
          vec3 col = mix(uBottomColor, uMidColor, smoothstep(-0.52, 0.14, elRaw));
          col = mix(col, uTopColor, smoothstep(0.10, 0.88, el));
          vec3 zenithDeep = uTopColor * mix(vec3(0.92, 0.95, 0.98), vec3(0.78, 0.83, 0.93), uMoonMix);
          col = mix(col, zenithDeep, smoothstep(0.78, 1.42, el) * 0.22);

          // Whispered ambient horizon warmth in light mode (no busy outer clouds, sun flare, or outer rainbow!)
          float hDist = (elRaw - 0.10) * 2.6;
          float hRibbon = exp(-(hDist * hDist));
          col += uGlowColor * hRibbon * (0.025 + uGlowStrength * 0.055) * (1.0 - uMoonMix * 0.65);

          // Quiet fine starfield & silk aurora veil on night / ink-dark backdrop (skip atan() on day pixels!)
          if ((uStarAlpha > 0.01 && elRaw > 0.06) || (uAuroraAlpha > 0.004 && elRaw > 0.18)) {
            // World-anchored azimuth with branch cut straight SE (+X,+Z, behind camera)
            float az = (abs(d.x) + abs(d.z)) > 0.0001 ? atan(d.z - d.x, -(d.x + d.z)) : 0.0;

            if (uStarAlpha > 0.01 && elRaw > 0.06) {
              float starVis = uStarAlpha * smoothstep(0.06, 0.46, elRaw);
              if (starVis > 0.005) {
                vec2 suvA = vec2(az * 14.0, el * 9.5);
                vec2 cellA = floor(suvA);
                vec2 fA = fract(suvA) - 0.5;
                float rA = sHash(cellA);
                if (rA > 0.895) {
                  vec2 jitter = (vec2(sHash(cellA + 17.3), sHash(cellA + 43.1)) - 0.5) * 0.52;
                  vec2 p = fA - jitter;
                  float dist = length(p);
                  float tw = 0.78 + 0.22 * sin(animT * (1.2 + fract(rA * 19.0) * 0.8) + rA * 90.0);
                  float core = 1.0 - smoothstep(0.010, 0.072, dist);
                  float halo = (1.0 - smoothstep(0.0, 0.18, dist)) * 0.11;
                  float huePick = fract(rA * 73.1);
                  vec3 sCol = huePick < 0.22
                    ? vec3(0.98, 0.94, 0.84)
                    : huePick < 0.52
                      ? vec3(0.84, 0.91, 0.99)
                      : vec3(0.94, 0.96, 0.99);
                  col += sCol * (core + halo) * tw * starVis * 0.48;
                }
                vec2 suvB = vec2(az * 30.0 + 4.7, el * 21.0 + 2.1);
                vec2 cellB = floor(suvB);
                vec2 fB = fract(suvB) - 0.5;
                float rB = sHash(cellB + 91.7);
                if (rB > 0.922) {
                  vec2 jB = (vec2(sHash(cellB + 11.2), sHash(cellB + 29.8)) - 0.5) * 0.55;
                  float distB = length(fB - jB);
                  float twB = 0.80 + 0.20 * sin(animT * 1.5 + rB * 120.0);
                  col += vec3(0.86, 0.92, 0.99) * (1.0 - smoothstep(0.01, 0.078, distB)) * twB * starVis * 0.22;
                }
              }
            }

            if (uAuroraAlpha > 0.004 && elRaw > 0.18) {
              float wave1 = sin(az * 2.9 + animT * 0.08) * 0.08 + sin(az * 5.8 - animT * 0.05) * 0.028;
              float bDist1 = (el - (0.55 + wave1)) * 4.6;
              float band1 = exp(-(bDist1 * bDist1));
              float wave2 = cos(az * 2.2 - animT * 0.065 + 1.4) * 0.07 + sin(az * 4.6 + animT * 0.045) * 0.024;
              float bDist2 = (el - (0.69 + wave2)) * 5.0;
              float band2 = exp(-(bDist2 * bDist2));
              float rays = 0.72 + 0.28 * sNoise(vec2(az * 11.0 + animT * 0.11, el * 2.8));
              float azFade = 0.45 + 0.55 * cos(az * 1.5 - 0.35);
              vec3 aurCol = mix(vec3(0.18, 0.56, 0.48), vec3(0.32, 0.34, 0.68), clamp((el - 0.38) * 2.0, 0.0, 1.0));
              float aurMask = (band1 * 0.72 + band2 * 0.46) * rays * max(0.0, azFade) * smoothstep(0.18, 0.46, elRaw);
              col += aurCol * aurMask * uAuroraAlpha;
            }
          }

          // Night / ink-dark slender pale-silver crescent moon + whisper halo (sun stays inside glass vista!)
          if (uMoonMix > 0.02 && uCelestialVis > 0.01) {
            vec3 cDir = normalize(uCelestialDir);
            float cDot = max(dot(d, cDir), 0.0);
            if (cDot > 0.88) {
              vec3 cRight = normalize(cross(cDir, vec3(0.0, 1.0, 0.0)));
              vec3 cUp = cross(cRight, cDir);
              vec2 cOff = vec2(dot(d - cDir * cDot, cRight), dot(d - cDir * cDot, cUp));
              float cDist = length(cOff);
              float moonW = uMoonMix * clamp(uCelestialVis, 0.0, 1.0);
              float outerDisk = 1.0 - smoothstep(0.018, 0.024, cDist);
              float cutout = 1.0 - smoothstep(0.016, 0.0215, length(cOff - vec2(0.009, 0.005)));
              float crescent = clamp(outerDisk - cutout * 0.97, 0.0, 1.0);
              float mHalo = (1.0 - smoothstep(0.020, 0.13, cDist)) * 0.10;
              col += vec3(0.56, 0.68, 0.92) * mHalo * moonW;
              col = mix(col, vec3(0.92, 0.94, 0.98), clamp(crescent * moonW * 0.64, 0.0, 1.0));
              col += vec3(0.38, 0.48, 0.72) * outerDisk * 0.032 * moonW;
            }
          }

          // Subtle ambient thunder pulse on outer studio backdrop
          if (uLightning > 0.002) {
            col += vec3(0.68, 0.80, 0.98) * uLightning * (0.06 + skyMask * 0.12);
          }

          // Smooth calm lower-surround studio fade beneath floating plinth / behind bottom input bar
          float lowStudio = 1.0 - smoothstep(-0.62, -0.08, elRaw);
          col = mix(col, uBottomColor, lowStudio * 0.68);
          float lowVig = 1.0 - smoothstep(-0.92, -0.28, elRaw);
          col *= mix(1.0, 0.93, lowVig);

          col = max(col, vec3(0.0));
          col = col / (1.0 + max(vec3(0.0), col - 0.94) * 0.36);
          gl_FragColor = vec4(col, 1.0);
          #include <colorspace_fragment>
        }
      `,
    })),
  ));
  skyDome.renderOrder = -10;
  scene.add(skyDome);

  // --- SINGLE Shadow-Casting Directional Sun (512×512 mobile / 1024×1024 desktop Tight Frustum) + Ambient Fill ---
  const sunLight = new THREE.DirectionalLight("#fff5e4", 2.52);
  sunLight.position.set(-14, 16, -6);
  sunLight.castShadow = true;
  const initShadowSize = isMobilePerf ? 512 : 1024;
  sunLight.shadow.mapSize.set(initShadowSize, initShadowSize);
  sunLight.shadow.camera.left = -13.5;
  sunLight.shadow.camera.right = 15.0;
  sunLight.shadow.camera.top = 12.2;
  sunLight.shadow.camera.bottom = -8.5;
  sunLight.shadow.camera.near = 2;
  sunLight.shadow.camera.far = 44;
  sunLight.shadow.bias = -0.0005;
  sunLight.shadow.normalBias = 0.032;
  scene.add(sunLight);

  const hemiLight = new THREE.HemisphereLight("#dceaff", "#e6d2b6", 0.94);
  scene.add(hemiLight);

  const fillLight = new THREE.DirectionalLight("#d9e6ff", 0.44);
  fillLight.position.set(12, 10, 14);
  scene.add(fillLight);

  const stormFog = new THREE.FogExp2("#7b7d94", 0.0);

  // --- Shared Persistent Textures & Character Pool ---
  const contactShadowTex = persistentBag.tex(makeContactShadowTexture());
  const warmGlowTex = persistentBag.tex(makeRadialGlowTexture(255, 200, 118));
  const steamTex = persistentBag.tex(makeRadialGlowTexture(255, 252, 246));
  const sunbeamTex = persistentBag.tex(makeSunbeamTexture());
  const mistVeilTex = persistentBag.tex(makeMistVeilTexture());
  const cloudShadowTex = persistentBag.tex(makeCloudShadowTexture());
  const wallClock = createWallClockCanvas();
  persistentBag.tex(wallClock.tex);
  const whiteboardCanvas = createStarWhiteboardCanvas(currentLayout.theme.colors.accent);
  persistentBag.tex(whiteboardCanvas.tex);
  const charPool = createSharedCharacterPool(persistentBag, contactShadowTex);

  // --- Scene Root Groups ---
  const roomHostGroup = new THREE.Group();
  const trophiesGroup = new THREE.Group();
  const actorsGroup = new THREE.Group();
  const effectsGroup = new THREE.Group();
  scene.add(roomHostGroup);
  scene.add(trophiesGroup);
  scene.add(actorsGroup);
  scene.add(effectsGroup);

  // --- Frosted-Glass Projected Overlay DOM Layer ---
  const overlayEl = document.createElement("div");
  overlayEl.className = "vega-o3d-overlay";
  overlayEl.setAttribute("data-tone", isInkDarkTheme() ? "dark" : "light");
  host.appendChild(overlayEl);

  const hoverEl = document.createElement("div");
  hoverEl.className = "vega-o3d-hover";
  hoverEl.innerHTML = `<span class="vega-o3d-dot"></span><span class="vega-o3d-hover-title"></span><span class="vega-o3d-hover-sub"></span>`;
  const hoverDotEl = hoverEl.children[0];
  const hoverTitleEl = hoverEl.children[1];
  const hoverSubEl = hoverEl.children[2];
  overlayEl.appendChild(hoverEl);

  // Shared InstancedMesh for ALL colleague & resident soft floor contact shadows (1 draw call for up to 28 actors!)
  const MAX_ACTOR_SHADOWS = 28;
  const actorShadowInst = new THREE.InstancedMesh(charPool.shadowGeo, charPool.shadowMat, MAX_ACTOR_SHADOWS);
  actorShadowInst.frustumCulled = false;
  actorShadowInst.visible = false;
  actorShadowInst.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  persistentBag.geo(actorShadowInst); // InstancedMesh.dispose() frees only instanceMatrix GPU buffer, never shared shadowGeo
  actorsGroup.add(actorShadowInst);
  const _shadowQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(-Math.PI / 2, 0, 0));
  const prevShadowX = new Float32Array(MAX_ACTOR_SHADOWS).fill(Number.NaN);
  const prevShadowZ = new Float32Array(MAX_ACTOR_SHADOWS).fill(Number.NaN);

  // --- Fixed-Capacity Zero-GC InstancedMesh Particle Pools (Only 3 Draw Calls Total!) ---
  const MAX_STEAM = 44;
  const steamData = new Float32Array(MAX_STEAM * 8); // x,y,z, vx,vy,vz, age, maxAge
  const steamMesh = new THREE.InstancedMesh(
    persistentBag.geo(new THREE.PlaneGeometry(1, 1)),
    persistentBag.mat(new THREE.MeshBasicMaterial({
      map: steamTex,
      color: "#fff8ef",
      transparent: true,
      opacity: 0.52,
      depthWrite: false,
      side: THREE.DoubleSide,
    })),
    MAX_STEAM,
  );
  steamMesh.frustumCulled = false;
  steamMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  persistentBag.geo(steamMesh);
  effectsGroup.add(steamMesh);
  let steamCursor = 0;

  const MAX_WEATHER = 192;
  const WEATHER_STRIDE = 9; // x,y,z, vx,vy,vz, age, maxAge, kind (0=rain,1=mote,2=wind,3=leaf,4=snow,5=sakura,6=mist)
  const weatherData = new Float32Array(MAX_WEATHER * WEATHER_STRIDE);
  const weatherMat = persistentBag.mat(new THREE.MeshBasicMaterial({
    color: "#ffffff",
    transparent: true,
    opacity: 0.0,
    depthWrite: false,
  }));
  const weatherMesh = new THREE.InstancedMesh(
    persistentBag.geo(new THREE.BoxGeometry(1, 1, 1)),
    weatherMat,
    MAX_WEATHER,
  );
  weatherMesh.frustumCulled = false;
  weatherMesh.visible = false;
  weatherMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  persistentBag.geo(weatherMesh);
  effectsGroup.add(weatherMesh);
  let weatherCursor = 0;

  // Persistent pre-baked exterior atmosphere planes (auto-culled when opacity <= 0.005 -> 0 draw calls!)
  // Note: `rainbow_clear` arc is rendered procedurally inside `skyDome` ShaderMaterial (retiring `rainbowMesh` -> -1 draw call!).
  const mistMatN = persistentBag.mat(new THREE.MeshBasicMaterial({
    map: mistVeilTex,
    color: "#e6f0f4",
    transparent: true,
    opacity: 0.0,
    depthWrite: false,
    side: THREE.DoubleSide,
  }));
  const mistPlaneN = new THREE.Mesh(persistentBag.geo(new THREE.PlaneGeometry(30, 5.4)), mistMatN);
  mistPlaneN.position.set(-1.5, 2.25, -7.8);
  mistPlaneN.visible = false;
  effectsGroup.add(mistPlaneN);

  const mistMatW = persistentBag.mat(new THREE.MeshBasicMaterial({
    map: mistVeilTex,
    color: "#e6f0f4",
    transparent: true,
    opacity: 0.0,
    depthWrite: false,
    side: THREE.DoubleSide,
  }));
  const mistPlaneW = new THREE.Mesh(persistentBag.geo(new THREE.PlaneGeometry(24, 5.0)), mistMatW);
  mistPlaneW.position.set(-11.2, 2.1, -1.0);
  mistPlaneW.rotation.y = Math.PI * 0.5;
  mistPlaneW.visible = false;
  effectsGroup.add(mistPlaneW);

  // Subtle moving floor cloud-shadow band (visible ONLY during `partly_cloudy`)
  const cloudShadowMat = persistentBag.mat(new THREE.MeshBasicMaterial({
    map: cloudShadowTex,
    transparent: true,
    opacity: 0.0,
    depthWrite: false,
  }));
  const cloudShadowMesh = new THREE.Mesh(persistentBag.geo(new THREE.PlaneGeometry(14, 11)), cloudShadowMat);
  cloudShadowMesh.rotation.x = -Math.PI * 0.5;
  cloudShadowMesh.rotation.z = -0.28;
  cloudShadowMesh.position.set(0, 0.018, 0);
  cloudShadowMesh.visible = false;
  effectsGroup.add(cloudShadowMesh);

  const MAX_BURST = 220;
  const burstData = new Float32Array(MAX_BURST * 10); // x,y,z, vx,vy,vz, age, maxAge, rot, kind(0=confetti,1=spark)
  const burstMesh = new THREE.InstancedMesh(
    persistentBag.geo(new THREE.BoxGeometry(0.11, 0.06, 0.025)),
    persistentBag.mat(new THREE.MeshBasicMaterial({ color: "#ffffff" })),
    MAX_BURST,
  );
  burstMesh.frustumCulled = false;
  burstMesh.visible = false;
  burstMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  persistentBag.geo(burstMesh);
  effectsGroup.add(burstMesh);
  let burstCursor = 0;

  // --- 3D Drag-Assign Floor Guide (Dashed Glowing Arc + Target Ring) ---
  const DRAG_ARC_PTS = 24;
  const dragLinePos = new Float32Array(DRAG_ARC_PTS * 3);
  const dragLineGeo = persistentBag.geo(new THREE.BufferGeometry());
  dragLineGeo.setAttribute("position", new THREE.BufferAttribute(dragLinePos, 3));
  const dragLineMat = persistentBag.mat(new THREE.LineBasicMaterial({ color: "#3b82f6", transparent: true, opacity: 0.88 }));
  const dragLine = new THREE.Line(dragLineGeo, dragLineMat);
  dragLine.visible = false;
  dragLine.frustumCulled = false;
  effectsGroup.add(dragLine);

  const dragRing = new THREE.Mesh(
    persistentBag.geo(new THREE.RingGeometry(0.28, 0.42, 24)),
    persistentBag.mat(new THREE.MeshBasicMaterial({ color: "#3b82f6", transparent: true, opacity: 0.72, side: THREE.DoubleSide, depthWrite: false })),
  );
  dragRing.rotation.x = -Math.PI / 2;
  dragRing.position.y = 0.036;
  dragRing.visible = false;
  effectsGroup.add(dragRing);

  // --- Pre-Allocated Zero-GC Scratch Objects ---
  const _m4 = new THREE.Matrix4();
  const _pos = new THREE.Vector3();
  const _quat = new THREE.Quaternion();
  const _scale = new THREE.Vector3();
  const _euler = new THREE.Euler();
  const _col = new THREE.Color();
  const _zeroScale = new THREE.Vector3(0, 0, 0);
  const _zeroMat = new THREE.Matrix4().compose(new THREE.Vector3(0, -99, 0), new THREE.Quaternion(), _zeroScale);
  const _projVec = new THREE.Vector3();
  const _worldTmp = new THREE.Vector3();
  const _frustum = new THREE.Frustum();
  const _projScreenMat = new THREE.Matrix4();
  const _raycaster = new THREE.Raycaster();
  const _pointerNdc = new THREE.Vector2(-9, -9);
  const _floorPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const _floorHit = new THREE.Vector3();
  const _bubbleAnchors = [];
  const _bubbleAnchorPool = [];
  const _actorHitScratch = [];
  const _swayEuler = new THREE.Euler(0, 0, 0, "YXZ");

  for (let i = 0; i < MAX_STEAM; i++) steamMesh.setMatrixAt(i, _zeroMat);
  steamMesh.instanceMatrix.needsUpdate = true;
  for (let i = 0; i < MAX_WEATHER; i++) {
    weatherMesh.setMatrixAt(i, _zeroMat);
    weatherMesh.setColorAt(i, _col.set("#ffffff"));
  }
  weatherMesh.instanceMatrix.needsUpdate = true;
  if (weatherMesh.instanceColor) weatherMesh.instanceColor.needsUpdate = true;
  for (let i = 0; i < MAX_BURST; i++) {
    burstMesh.setMatrixAt(i, _zeroMat);
    burstMesh.setColorAt(i, _col.set(CONFETTI_HEX[i % CONFETTI_HEX.length]));
  }
  burstMesh.instanceMatrix.needsUpdate = true;
  if (burstMesh.instanceColor) burstMesh.instanceColor.needsUpdate = true;

  // --- World Simulation & Runtime State ---
  const townState = {
    groupId: currentLayout.groupId || options.groupId || "",
    groupName: typeof options.groupName === "string" ? options.groupName.trim() : "",
    townHour: 10.5,
    townDay: 1,
    dayPhase: "day",
    scheduledRest: "none",
    dayCycleMs: DAY_CYCLE_DEFAULT_MS,
    weather: "sparkle_sun",
    vividness: "vivid",
    activeEvent: null,
    unreadChronicle: false,
    lastClockTickMs: 0,
  };

  function makeResidentAnchorsRecord(officeLayout) {
    const rec = {};
    if (Array.isArray(officeLayout?.residentAnchors)) {
      for (const a of officeLayout.residentAnchors) {
        if (a && a.residentId) rec[a.residentId] = a;
      }
    } else if (officeLayout?.residentAnchors && typeof officeLayout.residentAnchors === "object") {
      Object.assign(rec, officeLayout.residentAnchors);
    }
    return rec;
  }

  const residentHomeSlotIds = new Set();
  function refreshResidentHomeSlots(officeLayout) {
    residentHomeSlotIds.clear();
    const rec = makeResidentAnchorsRecord(officeLayout);
    for (const a of Object.values(rec)) {
      const sid = typeof a === "string" ? a : a?.slotId || a?.homeSlotId;
      if (sid) residentHomeSlotIds.add(sid);
    }
  }

  let pathfinder = createTownPathfinder(currentLayout);
  let anchors = createAnchorReservationRegistry(
    { ...currentLayout, residentAnchors: makeResidentAnchorsRecord(currentLayout) },
    pathfinder,
  );
  refreshResidentHomeSlots(currentLayout);
  let room = null;
  let trophyBag = createDisposableBag();
  let trophyPickables = [];

  const actors = new Map(); // id -> ActorRuntime
  const bubblesByActor = new Map(); // actorId -> BubbleRuntime
  const activeScripts = [];
  const pinnedIds = new Set();
  let trophies = [];
  let selectedNpcId = null;
  let focusedNpcId = null;
  let hoveredPick = null;
  let lastHoverKey = "";
  const activePointers = new Map(); // pointerId -> { x, y, pointerType }
  let maxPointersInGesture = 0;
  let lastEmptyTapAt = 0;
  let lastEmptyTapX = NaN;
  let lastEmptyTapY = NaN;
  let dragAssignGuide = null;

  // Cached layout/DOM/raycast state to eliminate per-frame layout reads & redundant raycasts
  let cachedDarkUi = isInkDarkTheme();
  let cachedCanvasRect = null;
  let canvasRectDirty = true;
  let controlsMoving = false;
  let lastRaycastAt = 0;
  let lastPointerClientX = NaN;
  let lastPointerClientY = NaN;
  let hoverThrottleTimer = 0;
  let pendingHoverX = NaN;
  let pendingHoverY = NaN;
  let lastHoverElX = NaN;
  let lastHoverElY = NaN;
  let lastHoverVisible = false;
  let lastCursor = "";
  let plantsNeedSwayReset = false;
  let lastDeskBulbHash = -1;
  let lastDeskConeOp = -1;
  let lastDeskPoolOp = -1;
  let prevWeatherId = townState.weather;
  let lastWeatherOpacity = 0;

  let rafId = 0;
  let running = false;
  let paused = false;
  let destroyed = false;
  let reducedMotion = prefersReducedMotion();
  let lastFrameMs = 0;
  let elapsedSec = 0;
  let viewportDebounceTimer = 0;
  let lastViewportSummaryKey = "";
  let camTween = null;
  let holoHoverBoost = 0;
  let espressoBrewBoost = 0;
  let fireworksUntil = 0;
  let nextFireworkAt = 0;
  let lightningFlash = 0;
  let nextLightningAt = 0;
  let steamSpawnAccum = 0;
  let monitorAccum = 0;
  let monitorRoundRobinIdx = 0;
  let clockAccum = 0;

  // Lighting interpolation state (zero allocations in RAF!)
  const makeLightStruct = () => ({
    skyTop: new THREE.Color("#c4d8ee"),
    skyMid: new THREE.Color("#ece6dc"),
    skyBot: new THREE.Color("#dfd4c6"),
    skyGlow: new THREE.Color("#fff2d8"),
    sunColor: new THREE.Color("#fff5e4"),
    hemiSky: new THREE.Color("#dceaff"),
    hemiGround: new THREE.Color("#e6d2b6"),
    fillColor: new THREE.Color("#d9e6ff"),
    beamColor: new THREE.Color("#fff5dc"),
    skylineColor: new THREE.Color("#ced9e4"),
    sunPos: new THREE.Vector3(-14, 16, -6),
    glowStr: 0.36,
    starAlpha: 0.0,
    sunInt: 2.52,
    hemiInt: 0.94,
    fillInt: 0.44,
    envInt: 0.54,
    exposure: 1.06,
    beamOp: 0.30,
    skylineOp: 0.24,
    skylineWinEmissive: 0.0,
    pendantInt: 0.08,
    pendantGlow: 0.16,
    pendantHalo: 0.0,
    deskLampActive: 0.12,
    deskLampIdle: 0.0,
    deskConeOp: 0.0,
    deskPoolOp: 0.0,
    confInt: 0.10,
    floorLampInt: 0.08,
    floorHalo: 0.0,
    signEmissive: 0.20,
    wbEmissive: 0.08,
  });
  const curLight = makeLightStruct();
  const tgtLight = makeLightStruct();

  const makeSkyFxStruct = () => ({
    cloudCover: 0.25,
    cloudDark: 0.0,
    cloudSpeed: 0.016,
    cloudTint: new THREE.Color("#fffefb"),
    cloudShade: new THREE.Color("#b8cde3"),
    mistStr: 0.14,
    mistColor: new THREE.Color("#e7f1f8"),
    rainbowAlpha: 0.0,
    auroraAlpha: 0.0,
    sparkleBoost: 0.0,
    celestialVis: 1.0,
    moonMix: 0.0,
  });
  const curSkyFx = makeSkyFxStruct();
  const tgtSkyFx = makeSkyFxStruct();
  const _celDirIso = new THREE.Vector3(-0.79, -0.30, -0.535).normalize();
  const _celDirStrip = new THREE.Vector3(-0.34, -0.295, -0.892).normalize();
  let skyCloudPhase = 0.0;

  // ============================================================================
  // Camera Presets & Smooth Fly-To
  // ============================================================================

  function computePresetPose(presetId) {
    const key = presetId === "pantry" ? "coffee" : presetId;
    let pose;
    if (key === "overview" || !currentLayout.cameraPresets?.[key]) {
      const hasEastAnnex = Boolean(currentLayout.bedroom?.isAnnex && currentLayout.bedroom?.wingSide === "east");
      if (stripMode) {
        pose = hasEastAnnex
          ? {
              pos: new THREE.Vector3(4.10, 13.4, 16.4),
              target: new THREE.Vector3(1.20, 0.55, -0.25),
            }
          : {
              pos: new THREE.Vector3(3.10, 12.6, 15.6),
              target: new THREE.Vector3(0.35, 0.55, -0.10),
            };
      } else {
        const isInteriorMode = (room?.outerPlacement?.mode || resolveOuterPlacement(currentLayout).mode) === "interior";
        pose = hasEastAnnex
          ? (isInteriorMode
              ? {
                  pos: new THREE.Vector3(14.69, 15.60, 13.99),
                  target: new THREE.Vector3(2.92, 0.45, -0.88),
                }
              : {
                  pos: new THREE.Vector3(15.32, 16.15, 14.88),
                  target: new THREE.Vector3(2.95, 0.45, -0.95),
                })
          : {
              pos: new THREE.Vector3(11.27, 14.85, 13.71),
              target: new THREE.Vector3(0.35, 0.50, -0.25),
            };
        const aspect = clamp(camera.aspect || (viewportW / Math.max(1, viewportH)) || (16 / 9), 0.25, 4.5);
        if (aspect < 1.0) {
          const portraitT = clamp((1.0 - aspect) / 0.55, 0, 1);
          const ovPhi = lerp(0.9077, 0.74, portraitT); // 52.0° -> 42.4° bird's-eye tilt
          const ovAz = lerp(0.6633, 0.52, portraitT);  // 38.0° -> 29.8° azimuth
          const dist = pose.pos.distanceTo(pose.target);
          const sinP = Math.sin(ovPhi);
          pose.pos.set(
            pose.target.x + dist * sinP * Math.sin(ovAz),
            pose.target.y + dist * Math.cos(ovPhi),
            pose.target.z + dist * sinP * Math.cos(ovAz),
          );
        }
      }
    } else {
      const preset = currentLayout.cameraPresets[key];
      const c3 = floorGridTo3D(preset.gx, preset.gy);
      const zoom = clamp(preset.zoom || 1.5, 1.0, 2.2);
      const distScale = 1.0 / zoom;
      pose = {
        pos: new THREE.Vector3(c3.x + 9.8 * distScale, 11.2 * distScale, c3.z + 10.6 * distScale),
        target: new THREE.Vector3(c3.x, 0.85, c3.z),
      };
    }
    clampCameraPose(pose.pos, pose.target, false);
    return pose;
  }

  function flyCameraTo(pos, target, duration = 0.78) {
    const endPos = pos.clone();
    const endTarget = target.clone();
    clampCameraPose(endPos, endTarget, false);
    controls._sphericalDelta?.set?.(0, 0, 0);
    controls._panOffset?.set?.(0, 0, 0);
    if (reducedMotion || duration <= 0.02) {
      camTween = null;
      camera.position.copy(endPos);
      controls.target.copy(endTarget);
      // Relax stale maxDistance from a flatter polar angle before controls.update();
      // clampCameraPose(..., true) immediately re-enforces exact effMaxDist for the new pose.
      controls.maxDistance = BASE_MAX_DIST;
      controls.update();
      clampCameraPose(camera.position, controls.target, true);
      scheduleViewportSummary();
      return;
    }
    camTween = {
      startPos: camera.position.clone(),
      endPos,
      startTarget: controls.target.clone(),
      endTarget,
      t: 0,
      duration,
    };
  }

  function onControlsStart() {
    camTween = null;
    controlsMoving = true;
    lastEmptyTapAt = 0;
    if (hoverThrottleTimer) {
      clearTimeout(hoverThrottleTimer);
      hoverThrottleTimer = 0;
    }
  }
  function onControlsEnd() {
    controlsMoving = false;
    scheduleViewportSummary();
  }
  function onWheelCancelTween() {
    camTween = null;
  }
  controls.addEventListener("start", onControlsStart);
  controls.addEventListener("end", onControlsEnd);

  // ============================================================================
  // Room Mount / Rebuild & Trophy Shelf Mount (Zero Memory Leaks!)
  // ============================================================================

  function rebuildTrophies() {
    while (trophiesGroup.children.length > 0) {
      trophiesGroup.remove(trophiesGroup.children[0]);
    }
    trophyBag.disposeAll();
    trophyBag = createDisposableBag();
    trophyPickables = [];

    if (!room || !room.trophyAnchors.length || !trophies.length) return;
    const anchorsList = room.trophyAnchors;
    const count = Math.min(anchorsList.length, trophies.length);
    for (let i = 0; i < count; i++) {
      const tr = trophies[i];
      const slotIdx = Number.isFinite(tr.slotIndex) ? ((tr.slotIndex % anchorsList.length) + anchorsList.length) % anchorsList.length : i;
      const anchor = anchorsList[slotIdx] || anchorsList[i];
      const built = createTrophyMesh(tr, trophyBag, room.MAT);
      built.group.position.copy(anchor.pos);
      freezeStatic(built.group);
      trophiesGroup.add(built.group);
      trophyPickables.push(built.hit);
    }
  }

  function refreshWhiteboardStars() {
    const stars = [];
    for (const a of actors.values()) {
      if (a.kind === "employee") stars.push({ name: a.name, hex: a.hex });
    }
    whiteboardCanvas.redraw(stars, townState.groupName ? `${townState.groupName} · 群星图` : "群星图");
  }

  function mountRoom(nextLayout) {
    if (room) {
      roomHostGroup.remove(room.root);
      room.bag.disposeAll();
      room = null;
    }
    plantsNeedSwayReset = false;
    lastDeskBulbHash = -1;
    lastDeskConeOp = -1;
    lastDeskPoolOp = -1;
    prevBedDuvetMask = -1;
    room = buildOfficeRoom(nextLayout, {
      contactShadowTex,
      warmGlowTex,
      steamTex,
      sunbeamTex,
      wallClock,
      whiteboardCanvas,
    });
    roomHostGroup.add(room.root);
    // In fully enclosed `interior` mode, disable skyDome pass completely (0 sky pixels reachable!)
    const allowN = Boolean(room.outerWallStyle?.allowNorthWeather);
    const allowW = Boolean(room.outerWallStyle?.allowWestWeather);
    skyDome.visible = allowN || allowW;
    if (!allowN) mistPlaneN.visible = false;
    if (!allowW) mistPlaneW.visible = false;
    // Clear any stale outdoor weather particles if exterior walls changed
    for (let i = 0; i < MAX_WEATHER; i++) {
      const base = i * WEATHER_STRIDE;
      if (weatherData[base + 7] > 0 && weatherData[base + 8] !== 1) {
        weatherData[base + 7] = 0;
        weatherMesh.setMatrixAt(i, _zeroMat);
      }
    }
    weatherMesh.instanceMatrix.needsUpdate = true;
    rebuildTrophies();
    wallClock.update(townState.townHour);
    cachedDarkUi = isInkDarkTheme();
    sampleLightingTarget(townState.townHour, townState.weather, nextLayout.theme.colors, tgtLight, cachedDarkUi);
    applyExteriorSkyTint(tgtLight, nextLayout.exteriorView, townState.townHour, cachedDarkUi);
    applyLightingLerp(1.0);
    markShadowMapDirty();
  }

  function setLayout(nextLayout) {
    if (!nextLayout || destroyed) return;
    hasExternalLayout = true;
    const nextSig = layoutSignature(nextLayout);
    if (room && nextSig === currentLayoutSig) return;

    currentLayout = nextLayout;
    currentLayoutSig = nextSig;
    pathfinder = createTownPathfinder(currentLayout);
    anchors = createAnchorReservationRegistry(
      { ...currentLayout, residentAnchors: makeResidentAnchorsRecord(currentLayout) },
      pathfinder,
    );
    refreshResidentHomeSlots(currentLayout);

    mountRoom(currentLayout);

    // Relocate all active actors smoothly onto valid slots in the new layout
    for (const actor of actors.values()) {
      if (actor.isLyingInBed) standActorUpFromBed(actor, false);
      const prefSlot = actor.kind === "employee" && actor.bedId ? `bedroom_${actor.bedId}` : actor.slotId;
      const safeZone = actor.kind === "resident" && actor.zone === "bedroom" ? "plaza" : actor.zone;
      const rec = anchors.reserve(actor.id, {
        zone: safeZone,
        preferredSlotId: prefSlot,
        activity: actor.activity,
        allowResidentSlot: actor.kind === "resident",
      });
      actor.zone = rec.zone;
      actor.slotId = rec.slotId;
      actor.serverZone = rec.zone;
      actor.serverSlotId = rec.slotId;
      actor.requestedZone = rec.zone;
      actor.requestedSlotId = rec.slotId;
      actor.isAmbientRoaming = false;
      actor.ambientRoamed = false;
      actor.ambientStrollAway = false;
      actor.activeEncounter = false;
      actor.activeEncounterUntil = 0;
      if (actor.kind === "employee") {
        actor.nextAmbientRoamAt = elapsedSec + 14 + deterministicRoamJitterSec(actor.seed);
      }
      actor.reservation = rec;
      actor.wx = rec.x;
      actor.wy = rec.y;
      actor.path.length = 0;
      actor.pathIdx = 0;
      actor.moving = false;
      actor.running = false;
      actor.dir = rec.facing || actor.dir;
      actor.yaw = facingToYaw(actor.dir);
      const p3 = worldPxTo3D(actor.wx, actor.wy, currentLayout.tileSize);
      actor.rig.root.position.set(p3.x, 0, p3.z);
      actor.rig.root.rotation.y = actor.yaw;
      if (isScheduledResting(actor)) {
        const bed = getAssignedBed(actor);
        if (bed) {
          actor.isLyingInBed = true;
          actor.lyingBedId = bed.id;
          actor.lieBlend = 1.0;
          actor.yaw = bed.yaw;
          actor.rig.root.position.set(bed.bodyX, 0, bed.bodyZ);
          actor.rig.root.rotation.y = bed.yaw;
        }
      }
      syncActorDeskOccupancy(actor);
    }
    refreshWhiteboardStars();
    markShadowMapDirty();
    scheduleViewportSummary();
  }

  // ============================================================================
  // Actor Management, Desk Occupancy & Smart Auto-Residents
  // ============================================================================

  function createActorOverlayDom(actor) {
    const bubbleEl = document.createElement("div");
    bubbleEl.className = "vega-o3d-bubble";
    bubbleEl.style.visibility = "hidden";
    bubbleEl.style.opacity = "0";
    overlayEl.appendChild(bubbleEl);

    const badgeEl = document.createElement("div");
    badgeEl.className = "vega-o3d-badge";
    badgeEl.style.display = "none";
    badgeEl.addEventListener("click", (e) => {
      e.stopPropagation();
      if (actor.urgent) {
        flyToNpc(actor.id);
        callbacks.onClickAlertPointer?.({ id: actor.id, name: actor.name });
      } else {
        selectedNpcId = actor.id;
        callbacks.onSelectNpc?.({ id: actor.id, name: actor.name, zone: actor.zone, activity: actor.activity });
      }
    });
    overlayEl.appendChild(badgeEl);

    const edgeEl = document.createElement("button");
    edgeEl.type = "button";
    edgeEl.className = "vega-o3d-edge-arrow";
    edgeEl.style.display = "none";
    edgeEl.addEventListener("click", (e) => {
      e.stopPropagation();
      flyToNpc(actor.id);
      callbacks.onClickAlertPointer?.({ id: actor.id, name: actor.name });
    });
    overlayEl.appendChild(edgeEl);

    return {
      bubbleEl,
      badgeEl,
      edgeEl,
      bubbleVisible: false,
      bubbleX: NaN,
      bubbleY: NaN,
      badgeVisible: false,
      badgeX: NaN,
      badgeY: NaN,
      edgeVisible: false,
      edgeX: NaN,
      edgeY: NaN,
      edgeDeg: NaN,
    };
  }

  function removeActor(id) {
    const actor = actors.get(id);
    if (!actor) return;
    releaseActorDesk(actor);
    anchors.release(id);
    bubblesByActor.delete(id);
    if (actor.rig) {
      actorsGroup.remove(actor.rig.root);
    }
    if (actor.bag) actor.bag.disposeAll();
    if (actor.dom) {
      actor.dom.bubbleEl.remove();
      actor.dom.badgeEl.remove();
      actor.dom.edgeEl.remove();
    }
    actors.delete(id);
  }

  function releaseActorDesk(actor) {
    if (!room || !actor) return;
    for (const ws of room.workstations.values()) {
      if (ws.occupant === actor.id) {
        ws.occupant = null;
        ws.lamp.occupied = false;
        if (ws.chair) {
          ws.chair.targetOffsetYaw = 0;
          ws.chair.dirty = true;
        }
      }
    }
  }

  function syncActorDeskOccupancy(actor) {
    if (!room || !actor) return;
    releaseActorDesk(actor);
    if (actor.moving) return;
    for (const ws of room.workstations.values()) {
      if (ws.slotId === actor.slotId && (actor.activity === "work_desk" || actor.zone === "workshop")) {
        ws.occupant = actor.id;
        ws.lamp.occupied = true;
        if (ws.chair) {
          ws.chair.curOffsetYaw = 0.42;
          ws.chair.targetOffsetYaw = 0;
          ws.chair.dirty = true;
        }
        break;
      }
    }
  }

  function resolveAvatarInfo(avatar, id, customDef = null) {
    const info = resolveTownAvatar ? resolveTownAvatar(avatar, id) : null;
    if (info) {
      return {
        roleId: info.role || customDef?.role || "coder",
        hex: info.hex || customDef?.hex || "#3878fb",
        spriteObj: info.sprite || customDef || null,
      };
    }
    return {
      roleId: customDef?.role || "coder",
      hex: customDef?.hex || "#3878fb",
      spriteObj: customDef || null,
    };
  }

  function normalizeRestState(v) {
    return v === "nap" || v === "sleep" ? v : "none";
  }

  function isScheduledResting(actor) {
    if (!actor || actor.kind !== "employee" || actor.sleeping) return false;
    return actor.restState === "nap" || actor.restState === "sleep" || actor.activity === "nap" || actor.activity === "sleep";
  }

  function getAssignedBed(actor) {
    if (!actor || actor.kind !== "employee" || actor.sleeping || !actor.bedId || !room?.bedroomBeds) return null;
    return room.bedroomBeds.get(actor.bedId) || null;
  }

  function standActorUpFromBed(actor, triggerBounce = true) {
    if (!actor || !actor.isLyingInBed) return;
    const prevBed = actor.lyingBedId && room?.bedroomBeds ? room.bedroomBeds.get(actor.lyingBedId) : null;
    if (prevBed) {
      const slotObj = currentLayout.slots?.[`bedroom_${prevBed.id}`];
      if (slotObj && Number.isFinite(slotObj.x) && Number.isFinite(slotObj.y)) {
        actor.wx = slotObj.x;
        actor.wy = slotObj.y;
      } else {
        const ts = currentLayout.tileSize || 16;
        actor.wx = (prevBed.approachX + 0.5) * ts;
        actor.wy = (prevBed.approachY + 0.5) * ts;
      }
      actor.rig.root.position.set(prevBed.approachWorldX, 0, prevBed.approachWorldZ);
    }
    const r = actor.rig;
    r.pelvis.rotation.set(0, 0, 0);
    r.pelvis.position.set(0, 0.52, 0);
    r.pelvis.scale.set(1, 1, 1);
    r.torso.rotation.set(0, 0, 0);
    r.torso.scale.set(1, 1, 1);
    r.head.rotation.set(0, 0, 0);
    r.legL.visible = true;
    r.legR.visible = true;
    actor.isLyingInBed = false;
    actor.lyingBedId = null;
    actor.lieBlend = 0;
    if (triggerBounce && !reducedMotion) {
      actor.wakeBounceUntilSec = elapsedSec + 0.58;
    }
    markShadowMapDirty();
  }

  const AMBIENT_STROLL_ZONES = ["plaza", "tavern", "library", "workshop"];
  const _ambientPathProbe = [];
  const _ambientCandidates = [];

  function deterministicRoamJitterSec(seed) {
    return ((seed >>> 0) % 2201) / 100;
  }

  function ambientActivityForSlot(slot, fallbackActivity = "stroll") {
    if (!slot) return "stroll";
    const hint = slot.activityHint || "";
    if (hint === "work_desk") return "work_desk";
    if (hint === "sit_coffee") return slot.seated ? "sit_coffee" : "stroll";
    if (hint === "read_memory") return "read_memory";
    if (hint === "inspect_board") return "inspect_board";
    return fallbackActivity === "work_desk" || fallbackActivity === "sit_coffee"
      ? "stroll"
      : (fallbackActivity || "stroll");
  }

  function preemptAmbientRoam(actor, simSec = elapsedSec) {
    if (!actor || actor.kind !== "employee") return;
    actor.isAmbientRoaming = false;
    actor.ambientRoamed = false;
    actor.ambientStrollAway = false;
    actor.nextAmbientRoamAt = simSec + 28 + Math.random() * 20;
  }

  function isAmbientRoamEligible(a) {
    if (!a || a.kind !== "employee") return false;
    if (a.moving || a.sleeping || isScheduledResting(a) || a.urgent || a.isLyingInBed) return false;
    if (
      a.priority === "task_running" ||
      a.priority === "task_attention" ||
      a.priority === "talking_to_player" ||
      a.priority === "sleeping" ||
      a.priority === "scheduled_rest" ||
      a.priority === "encounter" ||
      a.priority === "board_watch"
    ) {
      return false;
    }
    if (a.activeEncounter) return false;
    if (
      a.activity === "chat_pair" ||
      a.activity === "talking_to_player" ||
      a.activity === "alert_help" ||
      a.activity === "carry_depart" ||
      a.activity === "sleeping_mode" ||
      a.activity === "nap" ||
      a.activity === "sleep"
    ) {
      return false;
    }
    if (selectedNpcId === a.id || focusedNpcId === a.id) return false;
    return true;
  }

  function collectFreeAmbientSlots(zone, a, curX, curY, ts, out) {
    if (!zone || zone === "bedroom") return;
    const list = anchors.slotsByZone.get(zone);
    if (!list || !list.length) return;
    const minDist = ts * 1.1;
    for (let i = 0; i < list.length; i++) {
      const slot = list[i];
      if (!slot || slot.id === a.slotId) continue;
      if (slot.indoor || String(slot.id).startsWith("bedroom_bed_")) continue;
      if (residentHomeSlotIds.has(slot.id)) continue;
      if (anchors.getSlotOccupants(slot.id).length > 0) continue;
      if (!pathfinder.isWalkable(slot.tx, slot.ty)) continue;
      const sx = (slot.tx + 0.5) * ts;
      const sy = (slot.ty + 0.5) * ts;
      if (Math.hypot(sx - curX, sy - curY) < minDist) continue;
      out.push(slot);
    }
  }

  function tryStartAmbientRoam(a, simSec, activeAmbientRoamers, maxAmbientRoamers) {
    if (activeAmbientRoamers >= maxAmbientRoamers) {
      a.nextAmbientRoamAt = simSec + 4 + Math.random() * 6;
      return false;
    }
    const ts = currentLayout.tileSize || 16;
    const curX = a.wx;
    const curY = a.wy;
    const curTile = pathfinder.worldToTile(curX, curY);
    _ambientCandidates.length = 0;
    let nextStrollAway = false;

    if (a.ambientStrollAway && a.serverZone && a.serverZone !== "bedroom") {
      // Smoothly return toward assigned backend zone after a brief nearby stroll
      if (a.serverSlotId && a.serverSlotId !== a.slotId) {
        const pref = anchors.slotById.get(a.serverSlotId);
        if (
          pref &&
          pref.zone === a.serverZone &&
          !pref.indoor &&
          !String(pref.id).startsWith("bedroom_bed_") &&
          !residentHomeSlotIds.has(pref.id) &&
          anchors.getSlotOccupants(pref.id).length === 0 &&
          pathfinder.isWalkable(pref.tx, pref.ty) &&
          Math.hypot((pref.tx + 0.5) * ts - curX, (pref.ty + 0.5) * ts - curY) >= ts * 1.1
        ) {
          _ambientCandidates.push(pref);
        }
      }
      if (_ambientCandidates.length === 0) {
        collectFreeAmbientSlots(a.serverZone, a, curX, curY, ts, _ambientCandidates);
      }
      nextStrollAway = false;
    }

    if (_ambientCandidates.length === 0 && !a.ambientStrollAway) {
      collectFreeAmbientSlots(a.zone, a, curX, curY, ts, _ambientCandidates);
      const wantNearbyStroll = _ambientCandidates.length === 0 || Math.random() < 0.28;
      if (wantNearbyStroll) {
        const nearby = [];
        for (let i = 0; i < AMBIENT_STROLL_ZONES.length; i++) {
          const z = AMBIENT_STROLL_ZONES[i];
          if (z === a.zone) continue;
          collectFreeAmbientSlots(z, a, curX, curY, ts, nearby);
        }
        if (nearby.length > 0) {
          nearby.sort(
            (s1, s2) =>
              Math.hypot((s1.tx + 0.5) * ts - curX, (s1.ty + 0.5) * ts - curY) -
              Math.hypot((s2.tx + 0.5) * ts - curX, (s2.ty + 0.5) * ts - curY),
          );
          const poolCount = Math.min(nearby.length, Math.max(4, Math.ceil(nearby.length * 0.5)));
          _ambientCandidates.length = 0;
          for (let i = 0; i < poolCount; i++) _ambientCandidates.push(nearby[i]);
          nextStrollAway = true;
        }
      }
    }

    if (_ambientCandidates.length === 0) {
      for (let i = 0; i < AMBIENT_STROLL_ZONES.length; i++) {
        collectFreeAmbientSlots(AMBIENT_STROLL_ZONES[i], a, curX, curY, ts, _ambientCandidates);
      }
      nextStrollAway = _ambientCandidates.length > 0 && _ambientCandidates[0].zone !== a.serverZone;
    }

    if (_ambientCandidates.length === 0) {
      a.nextAmbientRoamAt = simSec + 18 + Math.random() * 26;
      return false;
    }

    let chosen = null;
    const tries = Math.min(3, _ambientCandidates.length);
    for (let t = 0; t < tries; t++) {
      const idx = Math.floor(Math.random() * _ambientCandidates.length);
      const cand = _ambientCandidates.splice(idx, 1)[0];
      if (!cand) continue;
      pathfinder.findPath(curTile.tx, curTile.ty, cand.tx, cand.ty, {
        simplify: true,
        out: _ambientPathProbe,
      });
      if (_ambientPathProbe.length > 0) {
        chosen = cand;
        break;
      }
    }

    if (!chosen) {
      a.nextAmbientRoamAt = simSec + 18 + Math.random() * 26;
      return false;
    }

    const layoutSlot = currentLayout.slots?.[chosen.id] || chosen;
    let nextAct = ambientActivityForSlot(layoutSlot);
    if (!nextStrollAway && chosen.zone === a.serverZone && a.serverActivity) {
      if (a.serverActivity === "work_desk" && chosen.zone === "workshop") nextAct = "work_desk";
      else if (a.serverActivity === "sit_coffee" && chosen.zone === "tavern" && layoutSlot.seated) nextAct = "sit_coffee";
      else if (a.serverActivity === "read_memory" && chosen.zone === "library") nextAct = "read_memory";
      else if (a.serverActivity === "inspect_board" && (chosen.zone === "guild_board" || chosen.zone === "trophy_shelf")) {
        nextAct = "inspect_board";
      }
    }

    commandActorToZone(a, chosen.zone, {
      preferredSlotId: chosen.id,
      activity: nextAct,
      run: false,
      ambient: true,
    });
    if (a.moving) {
      a.activity = nextAct;
      a.isAmbientRoaming = true;
      a.ambientRoamed = true;
      a.ambientStrollAway = nextStrollAway || chosen.zone !== a.serverZone;
      a.nextAmbientRoamAt = simSec + 18 + Math.random() * 26;
      return true;
    }
    a.nextAmbientRoamAt = simSec + 18 + Math.random() * 26;
    return false;
  }

  function createOrUpdateActor(id, data, kind = "employee", nowMs = performance.now(), updateOpts = null) {
    let actor = actors.get(id);
    const isNew = !actor;
    const fromIntent = Boolean(updateOpts?.fromIntent);
    const av = resolveAvatarInfo(data.avatar, id, kind === "resident" ? data : null);

    if (!actor) {
      const seed = hashStr(id);
      const isManualSleep = Boolean(data.sleeping);
      const initRestState = kind === "employee" && !isManualSleep ? normalizeRestState(data.restState) : "none";
      const initBedId = kind === "employee" && !isManualSleep && typeof data.bedId === "string" && data.bedId ? data.bedId : null;
      const initWakeUntil = kind === "employee" && Number.isFinite(data.wakeOverrideUntil) ? data.wakeOverrideUntil : null;
      const rawZone = data.zone || data.homeZone || "plaza";
      const startZone = kind === "resident" && rawZone === "bedroom" ? "plaza" : rawZone;
      const rawPrefSlot = data.slotId || (initBedId ? `bedroom_${initBedId}` : null) || data.homeSlotId || null;
      const prefSlot = kind === "resident" && typeof rawPrefSlot === "string" && rawPrefSlot.startsWith("bedroom_bed_") ? null : rawPrefSlot;
      const rec = anchors.reserve(id, {
        zone: startZone,
        preferredSlotId: prefSlot,
        activity: data.activity || data.defaultActivity || "idle",
        allowResidentSlot: kind === "resident",
      });

      const actorBag = createDisposableBag();
      const startActivity = data.activity || data.defaultActivity || "idle";
      const draft = {
        id,
        kind,
        name: data.name || id,
        title: data.title || "",
        avatar: data.avatar || "",
        ownerId: data.ownerId || "",
        mine: Boolean(data.mine),
        roleId: av.roleId,
        hex: av.hex,
        spriteObj: av.spriteObj,
        heldProp: data.heldProp || null,
        residentDef: kind === "resident" ? data : null,
        seed,
        animPhase: (seed % 1000) * 0.017,
        blinkPhase: (seed % 317) * 0.02,
        zone: rec.zone,
        slotId: rec.slotId,
        serverZone: rec.zone,
        serverSlotId: prefSlot || rec.slotId,
        serverActivity: startActivity,
        requestedZone: rec.zone,
        requestedSlotId: prefSlot || rec.slotId,
        reservation: rec,
        activity: startActivity,
        priority: data.priority || "autonomous",
        stateVersion: Number(data.stateVersion) || 0,
        sleeping: isManualSleep,
        restState: initRestState,
        bedId: initBedId,
        wakeOverrideUntil: initWakeUntil,
        isLyingInBed: false,
        lyingBedId: null,
        lieBlend: 0,
        wakeBounceUntilSec: 0,
        moodWeather: data.moodWeather || "sun",
        task: data.task || null,
        companionId: data.companionId || null,
        urgent: isRealTaskUrgent(data),
        wx: rec.x,
        wy: rec.y,
        dir: rec.facing || data.idleFacing || "down",
        yaw: facingToYaw(rec.facing || data.idleFacing || "down"),
        path: [],
        pathIdx: 0,
        moving: false,
        running: false,
        yieldUntilMs: 0,
        isAmbientRoaming: false,
        ambientRoamed: false,
        ambientStrollAway: false,
        activeEncounter: false,
        activeEncounterUntil: 0,
        nextAmbientRoamAt: elapsedSec + 14 + deterministicRoamJitterSec(seed),
        nextResidentActionAt: nowMs + (id === "resident:tavern_keeper" ? 8000 : 6000) + (seed % 7000),
        nextResidentBubbleAt: nowMs + 8500 + (seed % 9000),
        patrolIdx: 0,
        bag: actorBag,
        rig: null,
        dom: null,
      };
      draft.rig = createColleagueRig(draft, charPool, actorBag);
      draft.dom = createActorOverlayDom(draft);
      const p3 = worldPxTo3D(draft.wx, draft.wy, currentLayout.tileSize);
      draft.rig.root.position.set(p3.x, 0, p3.z);
      draft.rig.root.rotation.y = draft.yaw;
      // If page loads while employee is already scheduled to rest in an assigned bed, start tucked in cozily!
      if (isScheduledResting(draft)) {
        const bed = getAssignedBed(draft);
        if (bed) {
          draft.isLyingInBed = true;
          draft.lyingBedId = bed.id;
          draft.lieBlend = 1.0;
          draft.yaw = bed.yaw;
          draft.rig.root.position.set(bed.bodyX, 0, bed.bodyZ);
          draft.rig.root.rotation.y = bed.yaw;
          draft.rig.pelvis.rotation.x = -Math.PI * 0.5;
          draft.rig.pelvis.position.y = 0.415;
          draft.rig.pelvis.scale.set(0.84, 0.84, 0.84);
          draft.rig.head.rotation.set(0.22, 0, bed.dirSign * -0.13);
          draft.rig.legL.visible = false;
          draft.rig.legR.visible = false;
          draft.rig.eyesGroup.scale.y = 0.10;
          markShadowMapDirty();
        }
      }
      actorsGroup.add(draft.rig.root);
      actors.set(id, draft);
      syncActorDeskOccupancy(draft);
      return draft;
    }

    actor.name = data.name || actor.name;
    actor.title = data.title ?? actor.title;
    if (data.avatar && data.avatar !== actor.avatar) {
      actor.avatar = data.avatar;
      const nextAv = resolveAvatarInfo(data.avatar, id, actor.residentDef);
      const changedLook = nextAv.roleId !== actor.roleId || nextAv.hex !== actor.hex;
      actor.roleId = nextAv.roleId;
      actor.hex = nextAv.hex;
      actor.spriteObj = nextAv.spriteObj;
      if (changedLook) {
        const curPos = actor.rig.root.position.clone();
        actorsGroup.remove(actor.rig.root);
        actor.bag.disposeAll();
        actor.bag = createDisposableBag();
        actor.rig = createColleagueRig(actor, charPool, actor.bag);
        actor.rig.root.position.copy(curPos);
        actor.rig.root.rotation.y = actor.yaw;
        actorsGroup.add(actor.rig.root);
      }
    }
    const prevBedId = actor.bedId;
    const prevRestState = actor.restState;
    const prevSleeping = actor.sleeping;
    const prevPriority = actor.priority;
    const prevStateVersion = actor.stateVersion;
    const prevServerZone = actor.serverZone || actor.zone;
    const prevServerSlotId = actor.serverSlotId || actor.slotId;
    const prevServerActivity = actor.serverActivity || actor.activity;
    const wasLying = actor.isLyingInBed;
    if (data.ownerId !== undefined) actor.ownerId = data.ownerId;
    if (data.mine !== undefined) actor.mine = Boolean(data.mine);
    if (data.sleeping !== undefined) actor.sleeping = Boolean(data.sleeping);
    if (actor.kind === "employee") {
      if (actor.sleeping) {
        actor.restState = "none";
        actor.bedId = null;
      } else {
        if (data.restState !== undefined) {
          actor.restState = normalizeRestState(data.restState);
        }
        if (data.bedId === null || data.bedId === "") {
          actor.bedId = null;
        } else if (typeof data.bedId === "string") {
          actor.bedId = data.bedId;
        } else if (data.restState === "none") {
          actor.bedId = null;
        }
      }
      if (data.wakeOverrideUntil === null) {
        actor.wakeOverrideUntil = null;
      } else if (Number.isFinite(data.wakeOverrideUntil)) {
        actor.wakeOverrideUntil = data.wakeOverrideUntil;
      }
    } else {
      actor.restState = "none";
      actor.bedId = null;
    }
    if (data.moodWeather !== undefined) actor.moodWeather = data.moodWeather;
    if (data.task !== undefined) actor.task = data.task;
    if (data.companionId !== undefined) actor.companionId = data.companionId;
    if (Number.isFinite(data.stateVersion)) actor.stateVersion = Math.max(actor.stateVersion, data.stateVersion);

    const nextActivity = data.activity || actor.serverActivity || actor.activity;
    const rawNextZone = data.zone || (fromIntent ? actor.serverZone : null) || actor.zone;
    const nextZone = actor.kind === "resident" && rawNextZone === "bedroom" ? "plaza" : rawNextZone;
    const rawNextSlot = data.slotId || (actor.bedId ? `bedroom_${actor.bedId}` : null);
    const nextSlotId = actor.kind === "resident" && typeof rawNextSlot === "string" && rawNextSlot.startsWith("bedroom_bed_") ? null : rawNextSlot;
    actor.priority = data.priority || actor.priority;
    actor.urgent = isRealTaskUrgent({ ...data, activity: nextActivity, priority: actor.priority }, actor.task, actor.priority);

    const hasBackendChange =
      fromIntent ||
      actor.stateVersion > prevStateVersion ||
      actor.sleeping !== prevSleeping ||
      actor.restState !== prevRestState ||
      actor.bedId !== prevBedId ||
      actor.priority !== prevPriority ||
      actor.urgent ||
      isScheduledResting(actor) ||
      actor.priority === "task_running" ||
      actor.priority === "task_attention" ||
      actor.priority === "talking_to_player" ||
      actor.priority === "scheduled_rest" ||
      actor.priority === "encounter" ||
      actor.priority === "board_watch" ||
      nextZone !== prevServerZone ||
      (nextSlotId && nextSlotId !== prevServerSlotId) ||
      nextActivity !== prevServerActivity ||
      nextActivity === "alert_help" ||
      nextActivity === "carry_depart" ||
      nextActivity === "chat_pair" ||
      nextActivity === "talking_to_player" ||
      nextActivity === "sleeping_mode" ||
      nextActivity === "nap" ||
      nextActivity === "sleep";

    if (actor.kind === "employee") {
      if (data.zone) actor.serverZone = nextZone;
      if (nextSlotId) actor.serverSlotId = nextSlotId;
      if (data.activity) actor.serverActivity = nextActivity;
      if (hasBackendChange) {
        preemptAmbientRoam(actor, elapsedSec);
        if (nextActivity !== "chat_pair" || actor.sleeping || actor.urgent || isScheduledResting(actor)) {
          actor.activeEncounter = false;
        }
      } else if (actor.ambientRoamed) {
        // Unchanged idle snapshot refresh while employee is calmly ambient-roaming: preserve smooth stroll
        return actor;
      }
    }

    const stillRestingOnSameBed =
      actor.kind === "employee" &&
      !actor.sleeping &&
      Boolean(actor.bedId) &&
      actor.bedId === actor.lyingBedId &&
      (actor.restState === "nap" || actor.restState === "sleep" || nextActivity === "nap" || nextActivity === "sleep");
    if (wasLying && !stillRestingOnSameBed) {
      standActorUpFromBed(actor, true);
    }

    const sameBedTarget = (!actor.bedId && !prevBedId) || actor.bedId === prevBedId;
    const sameSlotTarget = !nextSlotId || nextSlotId === actor.slotId || nextSlotId === actor.requestedSlotId;
    const alreadyWalkingToSameTarget =
      !isNew &&
      actor.moving &&
      actor.path.length > 0 &&
      actor.pathIdx < actor.path.length &&
      !(wasLying && !stillRestingOnSameBed) &&
      !(nextActivity === "sleeping_mode" && !actor.reservation?.indoor) &&
      nextZone === actor.zone &&
      sameSlotTarget &&
      sameBedTarget;

    const needsMove =
      !isNew &&
      !alreadyWalkingToSameTarget &&
      (nextZone !== actor.zone ||
        (nextSlotId && nextSlotId !== actor.slotId) ||
        (actor.bedId && actor.bedId !== prevBedId) ||
        (wasLying && !stillRestingOnSameBed && nextZone !== "bedroom") ||
        (nextActivity === "sleeping_mode" && !actor.reservation?.indoor) ||
        (nextActivity !== actor.activity && (nextActivity === "alert_help" || nextActivity === "carry_depart")));

    actor.activity = nextActivity;
    if (alreadyWalkingToSameTarget) {
      if (actor.urgent || nextActivity === "carry_depart" || nextActivity === "alert_help") {
        actor.running = true;
      }
    } else if (needsMove) {
      commandActorToZone(actor, nextZone, {
        preferredSlotId: nextSlotId,
        activity: nextActivity,
        run: actor.urgent || nextActivity === "carry_depart" || nextActivity === "alert_help",
      });
    } else {
      syncActorDeskOccupancy(actor);
    }
    return actor;
  }

  function commandActorToZone(actor, zone, opts = {}) {
    if (!actor) return;
    if (actor.isLyingInBed) standActorUpFromBed(actor, true);
    const safeZone = actor.kind === "resident" && zone === "bedroom" ? "plaza" : zone;
    const rawPref = opts.preferredSlotId || null;
    let safePref = actor.kind === "resident" && typeof rawPref === "string" && rawPref.startsWith("bedroom_bed_") ? null : rawPref;
    if (safePref && currentLayout.slots?.[safePref] && currentLayout.slots[safePref].zone !== safeZone) {
      safePref = null;
    }
    const prevMoving = actor.moving;
    const prevZone = actor.zone;
    const prevSlotId = actor.slotId;
    const prevTx = actor.reservation?.tx;
    const prevTy = actor.reservation?.ty;
    const curTile = pathfinder.worldToTile(actor.wx, actor.wy);
    const rec = anchors.reserve(actor.id, {
      zone: safeZone,
      preferredSlotId: safePref,
      activity: opts.activity || actor.activity,
      preferIndoor: opts.preferIndoor ?? opts.activity === "sleeping_mode",
      preferOutdoor: opts.preferOutdoor ?? false,
      allowResidentSlot: actor.kind === "resident",
      nearTx: curTile.tx,
      nearTy: curTile.ty,
    });
    actor.zone = rec.zone;
    actor.slotId = rec.slotId;
    actor.requestedZone = safeZone;
    actor.requestedSlotId = safePref || rec.slotId;
    actor.reservation = rec;
    if (!opts.ambient && actor.kind === "employee") {
      actor.isAmbientRoaming = false;
    }

    // Never interrupt or snap an active smooth walk already headed to this exact reserved slot
    if (
      !opts.forceRepath &&
      prevMoving &&
      actor.path.length > 0 &&
      actor.pathIdx < actor.path.length &&
      prevZone === rec.zone &&
      prevSlotId === rec.slotId &&
      prevTx === rec.tx &&
      prevTy === rec.ty
    ) {
      actor.running = Boolean(opts.run) || actor.running;
      return;
    }

    releaseActorDesk(actor);
    actor.running = Boolean(opts.run);

    const dist = Math.hypot(rec.x - actor.wx, rec.y - actor.wy);
    if (dist < 2.5) {
      if (opts.ambient) return;
      actor.wx = rec.x;
      actor.wy = rec.y;
      actor.path.length = 0;
      actor.pathIdx = 0;
      actor.moving = false;
      actor.dir = rec.facing || actor.dir;
      syncActorDeskOccupancy(actor);
      return;
    }
    pathfinder.findPath(curTile.tx, curTile.ty, rec.tx, rec.ty, { simplify: true, out: actor.path });
    actor.pathIdx = 0;
    actor.moving = actor.path.length > 0;
    if (!actor.moving) syncActorDeskOccupancy(actor);
  }

  function commandActorToReservation(actor, rec, run = false) {
    if (!actor || !rec) return;
    releaseActorDesk(actor);
    actor.zone = rec.zone;
    actor.slotId = rec.slotId;
    actor.requestedZone = rec.zone;
    actor.requestedSlotId = rec.slotId;
    actor.reservation = rec;
    actor.running = run;
    if (actor.kind === "employee") {
      actor.isAmbientRoaming = false;
    }
    const curTile = pathfinder.worldToTile(actor.wx, actor.wy);
    pathfinder.findPath(curTile.tx, curTile.ty, rec.tx, rec.ty, { simplify: true, out: actor.path });
    actor.pathIdx = 0;
    actor.moving = actor.path.length > 0;
    if (!actor.moving) syncActorDeskOccupancy(actor);
  }

  function countRealCitizens() {
    let count = 0;
    for (const a of actors.values()) {
      if (a.kind === "employee") count++;
    }
    return count;
  }

  function shouldShowResidentDef(def, realCitizenCount) {
    if (residentMode === "off" || !showResidents) return false;
    if (residentMode === "all") return true;
    // Smart Auto-Residents: <3 real citizens -> show all 3 residents; >=3 -> only Barista tending espresso bar
    if (realCitizenCount < 3) return true;
    return def.id === "resident:tavern_keeper";
  }

  function syncResidents(nowMs = performance.now()) {
    const realCitizenCount = countRealCitizens();
    for (const def of residentDefs) {
      if (shouldShowResidentDef(def, realCitizenCount)) {
        const existing = actors.get(def.id);
        if (existing && existing.kind === "resident" && currentLayout.slots?.[existing.slotId]) {
          continue;
        }
        const anchor = currentLayout.residentAnchors?.find((r) => r.residentId === def.id);
        const modernMeta = MODERN_RESIDENT_META[def.id];
        createOrUpdateActor(def.id, {
          ...def,
          name: def.name || modernMeta?.name || def.id,
          title: def.title || modernMeta?.title || "工作室驻场",
          zone: anchor?.zone || def.homeZone,
          slotId: anchor?.slotId || def.homeSlotId,
          activity: def.defaultActivity || "idle",
        }, "resident", nowMs);
      } else if (actors.has(def.id)) {
        removeActor(def.id);
      }
    }
  }

  // ============================================================================
  // Bubbles, Encounters, Board Reactions, Snapshot & SSE Events
  // ============================================================================

  function pushBubble(bubble, nowMs = performance.now()) {
    if (!bubble || !bubble.actorId) return;
    const actor = actors.get(bubble.actorId);
    if (!actor) return;
    if (Number.isFinite(bubble.stateVersion) && bubble.stateVersion < actor.stateVersion) return;
    const duration = clamp(Number(bubble.durationMs) || 4600, 1200, 14000);
    const style = bubble.style || (bubble.text ? "speech" : "emote");
    const text = bubble.text ? String(bubble.text).trim() : "";
    const emote = bubble.emote || null;
    const contentKey = `${style}|${emote || ""}|${actor.name}|${text}`;

    const prev = bubblesByActor.get(bubble.actorId);
    const el = actor.dom.bubbleEl;
    if (prev && prev.contentKey === contentKey) {
      prev.expiresAt = nowMs + duration;
      prev.priority = bubble.priority ?? prev.priority;
      if (el.style.opacity !== "1") el.style.opacity = "1";
      return;
    }

    const entry = {
      id: bubble.id || `b:${bubble.actorId}:${nowMs}`,
      actorId: bubble.actorId,
      contentKey,
      style,
      text,
      emote,
      createdAt: nowMs,
      expiresAt: nowMs + duration,
      priority: bubble.priority ?? (style === "shout" ? 3 : style === "speech" ? 2 : 1),
      cachedW: 0,
      cachedH: 0,
      sizeDirty: true,
    };
    bubblesByActor.set(bubble.actorId, entry);

    // Update bubble DOM cleanly once when content changes (zero innerHTML churn per frame!)
    el.className = `vega-o3d-bubble style-${style}`;
    el.textContent = "";
    const em = emote ? EMOTE_META[emote] : null;
    if (style === "emote" && !text) {
      const span = document.createElement("span");
      span.className = "vega-o3d-emote-glyph";
      span.style.color = em?.color || actor.hex;
      span.textContent = em?.glyph || "✦";
      el.appendChild(span);
    } else {
      const head = document.createElement("div");
      head.className = "vega-o3d-bubble-head";
      const dot = document.createElement("span");
      dot.className = "vega-o3d-dot";
      dot.style.background = actor.hex;
      const nameSpan = document.createElement("span");
      nameSpan.textContent = actor.name;
      head.appendChild(dot);
      head.appendChild(nameSpan);
      if (em) {
        const emSpan = document.createElement("span");
        emSpan.style.color = em.color;
        emSpan.style.marginLeft = "auto";
        emSpan.textContent = em.glyph;
        head.appendChild(emSpan);
      }
      const body = document.createElement("div");
      body.className = "vega-o3d-bubble-text";
      body.textContent = text || em?.glyph || "…";
      el.appendChild(head);
      el.appendChild(body);
    }
    el.style.opacity = "1";
    // Reset cached screen transform so newly shown bubble snaps cleanly on next frame
    actor.dom.bubbleX = NaN;
    actor.dom.bubbleY = NaN;
  }

  function playEncounterScript(script) {
    if (!script || !Array.isArray(script.lines) || !script.lines.length) return;
    const nowMs = performance.now();
    const participants = (script.participantIds || []).filter((id) => actors.has(id));
    if (!participants.length) return;

    const versions = script.stateVersions || {};
    for (const pid of participants) {
      const a = actors.get(pid);
      if (!a || a.activity === "talking_to_player" || a.sleeping || isScheduledResting(a) || a.urgent) return;
      if (Number.isFinite(versions[pid]) && versions[pid] < a.stateVersion) return;
    }

    for (const pid of participants) {
      const a = actors.get(pid);
      if (!a) continue;
      preemptAmbientRoam(a, elapsedSec);
      a.activeEncounter = true;
    }

    if (script.zone === "tavern") espressoBrewBoost = Math.max(espressoBrewBoost, 6.0);
    if (participants.length >= 2) {
      const a0 = actors.get(participants[0]);
      const a1 = actors.get(participants[1]);
      const targetZone = script.zone || a0.zone || "plaza";
      const [rec0, rec1] = anchors.reservePair(a0.id, a1.id, targetZone);
      a0.activity = "chat_pair";
      a1.activity = "chat_pair";
      a0.serverZone = rec0.zone;
      a1.serverZone = rec1.zone;
      a0.serverSlotId = rec0.slotId;
      a1.serverSlotId = rec1.slotId;
      a0.serverActivity = "chat_pair";
      a1.serverActivity = "chat_pair";
      a0.companionId = a1.id;
      a1.companionId = a0.id;
      commandActorToReservation(a0, rec0, false);
      commandActorToReservation(a1, rec1, false);
    }

    let accDelay = 350;
    const timers = [];
    const entry = { id: script.id || `enc:${nowMs}`, timers, remaining: script.lines.length };
    const finishLine = () => {
      entry.remaining--;
      if (entry.remaining <= 0) {
        const idx = activeScripts.indexOf(entry);
        if (idx >= 0) activeScripts.splice(idx, 1);
        for (const pid of participants) {
          const p = actors.get(pid);
          if (p) {
            p.activeEncounter = false;
            if (p.kind === "employee") {
              p.nextAmbientRoamAt = Math.max(p.nextAmbientRoamAt, elapsedSec + 18 + Math.random() * 26);
            }
          }
        }
      }
    };
    for (let i = 0; i < script.lines.length; i++) {
      const line = script.lines[i];
      accDelay += Math.max(0, Number(line.delayMs) || (i === 0 ? 300 : 2500));
      const tid = setTimeout(() => {
        finishLine();
        if (destroyed) return;
        const speaker = actors.get(line.speakerId);
        if (!speaker || speaker.sleeping || speaker.activity === "talking_to_player") return;
        pushBubble({
          actorId: line.speakerId,
          style: "speech",
          text: line.text,
          emote: line.emote || null,
          durationMs: 3800,
          priority: 4,
        });
      }, accDelay);
      timers.push(tid);
    }
    for (const pid of participants) {
      const a = actors.get(pid);
      if (a) a.activeEncounterUntil = elapsedSec + accDelay / 1000 + 4.5;
    }
    if (timers.length) activeScripts.push(entry);
  }

  function triggerBoardReactions(reactions) {
    if (!reactions || !Array.isArray(reactions.items)) return;
    const nowMs = performance.now();
    const phase = reactions.phase || "gather";
    const timers = [];

    for (const item of reactions.items) {
      const actor = actors.get(item.employeeId);
      if (!actor || actor.sleeping || actor.activity === "talking_to_player") continue;
      if (Number.isFinite(item.stateVersion) && item.stateVersion < actor.stateVersion) continue;

      if (phase === "gather") {
        preemptAmbientRoam(actor, elapsedSec);
        actor.activeEncounter = false;
        actor.activity = "inspect_board";
        actor.serverZone = "guild_board";
        actor.serverActivity = "inspect_board";
        commandActorToZone(actor, "guild_board", { activity: "inspect_board", run: false });
        pushBubble({
          actorId: actor.id,
          style: "emote",
          emote: item.emote || "idea",
          durationMs: 2800,
          priority: 4,
        }, nowMs);
      } else {
        const delay = Math.max(0, Number(item.delayMs) || 0);
        const tid = setTimeout(() => {
          if (destroyed) return;
          const a = actors.get(item.employeeId);
          if (!a || a.sleeping) return;
          preemptAmbientRoam(a, elapsedSec);
          a.activeEncounter = false;
          if (item.picked) {
            a.activity = "carry_depart";
            a.serverZone = item.zone || "workshop";
            a.serverActivity = "work_desk";
            commandActorToZone(a, item.zone || "workshop", { activity: "work_desk", run: true });
            triggerConfetti3D(a.rig.root.position.x, 1.5, a.rig.root.position.z, 20);
          }
          pushBubble({
            actorId: a.id,
            style: item.picked ? "shout" : "speech",
            text: item.comment || "",
            emote: item.emote || (item.picked ? "fire" : "question"),
            durationMs: 4200,
            priority: item.picked ? 5 : 3,
          });
        }, delay);
        timers.push(tid);
      }
    }
    if (timers.length) activeScripts.push({ id: reactions.id || `br:${nowMs}`, timers });
  }

  function maybeAutoRebuildLayout(groupId, layoutSeed, citizenCount) {
    if (hasExternalLayout && groupId === currentLayout.groupId && layoutSeed === currentLayout.layoutSeed && deskCountBucket(citizenCount) === currentLayout.desks.length) {
      return;
    }
    const nextDeskNeed = deskCountBucket(citizenCount);
    const seedChanged = Number.isFinite(layoutSeed) && layoutSeed !== currentLayout.layoutSeed;
    const groupChanged = Boolean(groupId) && groupId !== currentLayout.groupId;
    const capacityChanged = nextDeskNeed !== currentLayout.desks.length;
    if (seedChanged || groupChanged || (!hasExternalLayout && capacityChanged)) {
      const next = generateOfficeLayout(
        groupId || currentLayout.groupId,
        Number.isFinite(layoutSeed) ? layoutSeed : currentLayout.layoutSeed,
        Math.max(1, citizenCount || currentLayout.citizenCount),
      );
      hasExternalLayout = false;
      setLayout(next);
    }
  }

  function applySnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object" || destroyed) return;
    const nowMs = performance.now();

    if (snapshot.groupId) townState.groupId = snapshot.groupId;
    if (typeof snapshot.groupName === "string" && snapshot.groupName.trim()) {
      townState.groupName = snapshot.groupName.trim();
    }

    const npcCount = Array.isArray(snapshot.npcs) ? snapshot.npcs.length : currentLayout.citizenCount;
    const snapSeed = snapshot.town && Number.isFinite(snapshot.town.layoutSeed) ? snapshot.town.layoutSeed : currentLayout.layoutSeed;
    maybeAutoRebuildLayout(snapshot.groupId || townState.groupId, snapSeed, npcCount);

    if (snapshot.town) {
      const t = snapshot.town;
      if (Number.isFinite(t.townHour)) townState.townHour = t.townHour;
      if (Number.isFinite(t.townDay)) townState.townDay = t.townDay;
      townState.dayPhase = t.dayPhase || dayPhaseFromHour(townState.townHour);
      if (t.scheduledRest === "nap" || t.scheduledRest === "sleep" || t.scheduledRest === "none") {
        townState.scheduledRest = t.scheduledRest;
      }
      if (Number.isFinite(t.dayCycleMs) && t.dayCycleMs > 1000) townState.dayCycleMs = t.dayCycleMs;
      if (t.weather) townState.weather = t.weather;
      if (t.vividness) townState.vividness = t.vividness;
      if (t.residentMode === "auto" || t.residentMode === "all" || t.residentMode === "off") {
        residentMode = t.residentMode;
        showResidents = residentMode !== "off";
      } else if (typeof t.showResidents === "boolean") {
        showResidents = t.showResidents;
        residentMode = showResidents ? (residentMode === "all" ? "all" : "auto") : "off";
      }
      townState.activeEvent = t.activeEvent || null;
      townState.lastClockTickMs = nowMs;
      wallClock.update(townState.townHour);
      if (t.activeEvent?.kind === "harvest_fireworks" || t.activeEvent?.effect === "fireworks") {
        triggerFireworks();
      }
    }

    if (typeof snapshot.unreadChronicle === "boolean") {
      townState.unreadChronicle = snapshot.unreadChronicle;
    }

    if (Array.isArray(snapshot.trophies)) {
      trophies = snapshot.trophies.slice();
      rebuildTrophies();
    }

    cachedDarkUi = isInkDarkTheme();

    if (Array.isArray(snapshot.npcs)) {
      const seen = new Set();
      for (const npc of snapshot.npcs) {
        if (!npc || !npc.employeeId) continue;
        seen.add(npc.employeeId);
        const actor = createOrUpdateActor(npc.employeeId, npc, "employee", nowMs);
        if (npc.activeBubble) {
          pushBubble({ ...npc.activeBubble, actorId: npc.employeeId }, nowMs);
        }
        if (actor.activity === "cheer_deliver") {
          triggerConfetti3D(actor.rig.root.position.x, 1.5, actor.rig.root.position.z, 22);
        }
      }
      for (const [id, actor] of actors.entries()) {
        if (actor.kind === "employee" && !seen.has(id)) removeActor(id);
      }
    }

    syncResidents(nowMs);
    refreshWhiteboardStars();
    updateOverlayTone();
    markShadowMapDirty();
    scheduleViewportSummary();
  }

  function applyEvent(sseEvent) {
    if (!sseEvent || typeof sseEvent !== "object" || destroyed) return;
    const type = sseEvent.type;
    const data = sseEvent.data || sseEvent;
    const nowMs = performance.now();

    if (data.groupId && townState.groupId && data.groupId !== townState.groupId) return;

    switch (type) {
      case "npc_intent": {
        if (Number.isFinite(data.townHour)) {
          townState.townHour = data.townHour;
          wallClock.update(townState.townHour);
        }
        if (Number.isFinite(data.townDay)) townState.townDay = data.townDay;
        if (data.dayPhase) townState.dayPhase = data.dayPhase;
        if (data.weather) townState.weather = data.weather;
        townState.lastClockTickMs = nowMs;
        const intents = Array.isArray(data.intents) ? data.intents : [];
        for (const intent of intents) {
          if (!intent?.employeeId) continue;
          const prev = actors.get(intent.employeeId);
          if (prev && Number.isFinite(intent.stateVersion) && intent.stateVersion < prev.stateVersion) continue;
          const wasDeliver = prev?.activity === "cheer_deliver";
          const actor = createOrUpdateActor(intent.employeeId, intent, "employee", nowMs, { fromIntent: true });
          if (!wasDeliver && actor.activity === "cheer_deliver") {
            triggerConfetti3D(actor.rig.root.position.x, 1.55, actor.rig.root.position.z, 26);
          }
        }
        updateOverlayTone();
        break;
      }
      case "npc_bubble": {
        const b = data.bubble || data;
        if (b?.actorId) pushBubble(b, nowMs);
        break;
      }
      case "npc_encounter_script": {
        playEncounterScript(data.script || data);
        break;
      }
      case "board_reactions": {
        triggerBoardReactions(data.reactions || data);
        break;
      }
      case "town_event": {
        townState.activeEvent = data.event || null;
        if (data.weather) townState.weather = data.weather;
        if (Number.isFinite(data.townHour)) {
          townState.townHour = data.townHour;
          wallClock.update(townState.townHour);
        }
        if (Number.isFinite(data.townDay)) townState.townDay = data.townDay;
        if (data.dayPhase) townState.dayPhase = data.dayPhase;
        if (Number.isFinite(data.layoutSeed) && data.layoutSeed !== currentLayout.layoutSeed) {
          maybeAutoRebuildLayout(data.groupId || townState.groupId, data.layoutSeed, countRealCitizens() || currentLayout.citizenCount);
        }
        const ev = data.event;
        if (ev && (ev.kind === "harvest_fireworks" || ev.effect === "fireworks" || String(ev.title || "").includes("烟花"))) {
          triggerFireworks(12000);
        }
        updateOverlayTone();
        break;
      }
      case "town_chronicle": {
        townState.unreadChronicle = true;
        const postman = actors.get("resident:postman");
        if (postman) {
          commandActorToZone(postman, "plaza", { activity: "stroll", run: true });
          const text = pickResidentLine("resident:postman", "morning_paper", {
            townHour: townState.townHour,
            weather: townState.weather,
          }) || pickModernFallbackLine("resident:postman", nowMs / 1000);
          pushBubble({ actorId: postman.id, style: "shout", text, emote: "sparkle", durationMs: 6500, priority: 5 }, nowMs);
        }
        break;
      }
      case "town_trophy": {
        const trophy = data.trophy || data;
        if (trophy?.id) {
          const idx = trophies.findIndex((t) => t.id === trophy.id);
          if (idx >= 0) trophies[idx] = trophy;
          else trophies.push(trophy);
          rebuildTrophies();
          if (room && room.trophyAnchors.length) {
            const slotIdx = Number.isFinite(trophy.slotIndex) ? ((trophy.slotIndex % room.trophyAnchors.length) + room.trophyAnchors.length) % room.trophyAnchors.length : 0;
            const p = room.trophyAnchors[slotIdx].pos;
            triggerConfetti3D(p.x, p.y + 0.35, p.z, 26);
          }
        }
        break;
      }
      case "town_side_quest": {
        // Side-quest badges removed per modern office polish; ignore legacy SSE cleanly
        break;
      }
      case "employee_changed": {
        const empId = data.employeeId || data.id;
        const existing = empId ? actors.get(empId) : null;
        if (existing) {
          if (typeof data.sleeping === "boolean") existing.sleeping = data.sleeping;
          if (typeof data.attention === "number") existing.urgent = data.attention > 0;
          if (existing.sleeping || existing.urgent) {
            preemptAmbientRoam(existing, elapsedSec);
            existing.activeEncounter = false;
          }
        }
        break;
      }
      default:
        break;
    }
  }

  // ============================================================================
  // Zero-GC Instanced Particle Spawners & Integrators
  // ============================================================================

  function spawnSteamPuff(x, y, z, scaleMul = 1.0) {
    const base = steamCursor * 8;
    steamCursor = (steamCursor + 1) % MAX_STEAM;
    steamData[base] = x + (Math.random() - 0.5) * 0.12 * scaleMul;
    steamData[base + 1] = y;
    steamData[base + 2] = z + (Math.random() - 0.5) * 0.12 * scaleMul;
    steamData[base + 3] = (Math.random() - 0.5) * 0.08;
    steamData[base + 4] = (0.28 + Math.random() * 0.15) * scaleMul;
    steamData[base + 5] = (Math.random() - 0.5) * 0.08;
    steamData[base + 6] = 0.001;
    steamData[base + 7] = 1.45 + Math.random() * 0.85;
  }

  function triggerConfetti3D(x = 0, y = 1.6, z = 0, count = 24) {
    const n = reducedMotion ? Math.min(10, count) : Math.min(60, count);
    for (let i = 0; i < n; i++) {
      const idx = burstCursor;
      burstCursor = (burstCursor + 1) % MAX_BURST;
      const base = idx * 10;
      const ang = (Math.PI * 2 * i) / n + (Math.random() - 0.5) * 0.4;
      const spd = 1.2 + Math.random() * 2.2;
      burstData[base] = x;
      burstData[base + 1] = y;
      burstData[base + 2] = z;
      burstData[base + 3] = Math.cos(ang) * spd;
      burstData[base + 4] = 2.4 + Math.random() * 2.1;
      burstData[base + 5] = Math.sin(ang) * spd;
      burstData[base + 6] = 0.001;
      burstData[base + 7] = 1.4 + Math.random() * 0.9;
      burstData[base + 8] = Math.random() * Math.PI * 2;
      burstData[base + 9] = 0; // confetti
      burstMesh.setColorAt(idx, _col.set(CONFETTI_HEX[idx % CONFETTI_HEX.length]));
    }
    if (burstMesh.instanceColor) burstMesh.instanceColor.needsUpdate = true;
  }

  function triggerConfetti(x, y, count = 24) {
    if (Number.isFinite(x) && Number.isFinite(y)) {
      // Accepts either logical pixel coordinates (0..608, 0..384) or direct 3D (x, z)
      if (x > 25 || y > 25) {
        const p3 = worldPxTo3D(x, y, currentLayout.tileSize);
        triggerConfetti3D(p3.x, 1.5, p3.z, count);
      } else {
        triggerConfetti3D(x, 1.5, y, count);
      }
    } else {
      triggerConfetti3D(0, 1.6, 0, count);
    }
  }

  function spawnFireworkBurst() {
    const fx = (Math.random() - 0.5) * 14.0;
    const fy = 5.4 + Math.random() * 3.2;
    const fz = -9.5 - Math.random() * 6.5;
    const count = reducedMotion ? 14 : 32;
    const baseCol = Math.floor(Math.random() * CONFETTI_HEX.length);
    for (let i = 0; i < count; i++) {
      const idx = burstCursor;
      burstCursor = (burstCursor + 1) % MAX_BURST;
      const base = idx * 10;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      const spd = 2.2 + Math.random() * 2.6;
      burstData[base] = fx;
      burstData[base + 1] = fy;
      burstData[base + 2] = fz;
      burstData[base + 3] = Math.sin(phi) * Math.cos(theta) * spd;
      burstData[base + 4] = Math.cos(phi) * spd;
      burstData[base + 5] = Math.sin(phi) * Math.sin(theta) * spd;
      burstData[base + 6] = 0.001;
      burstData[base + 7] = 1.0 + Math.random() * 0.7;
      burstData[base + 8] = Math.random() * 6;
      burstData[base + 9] = 1; // spark
      burstMesh.setColorAt(idx, _col.set(CONFETTI_HEX[(baseCol + (i & 1)) % CONFETTI_HEX.length]));
    }
    if (burstMesh.instanceColor) burstMesh.instanceColor.needsUpdate = true;
  }

  function triggerFireworks(durationMs = 9500) {
    const now = performance.now();
    fireworksUntil = Math.max(fireworksUntil, now + durationMs);
    nextFireworkAt = now + 100;
  }

  let weatherColorDirty = false;
  function spawnWeatherParticle(x, y, z, vx, vy, vz, maxAge, kind, hexColor) {
    const idx = weatherCursor;
    weatherCursor = (weatherCursor + 1) % MAX_WEATHER;
    const base = idx * WEATHER_STRIDE;
    weatherData[base] = x;
    weatherData[base + 1] = y;
    weatherData[base + 2] = z;
    weatherData[base + 3] = vx;
    weatherData[base + 4] = vy;
    weatherData[base + 5] = vz;
    weatherData[base + 6] = 0.001;
    weatherData[base + 7] = maxAge;
    weatherData[base + 8] = kind;
    weatherMesh.setColorAt(idx, _col.set(hexColor));
    weatherColorDirty = true;
  }

  function updateParticles(dt, nowMs) {
    const density = reducedMotion ? 0.35 : 1.0;

    // 1. Rising 3D Steam (Espresso Machine + Held Coffee Mugs)
    espressoBrewBoost = Math.max(0, espressoBrewBoost - dt);
    const rate = espressoBrewBoost > 0 ? 0.14 : 0.38;
    steamSpawnAccum += dt;
    if (steamSpawnAccum >= rate && room) {
      steamSpawnAccum = 0;
      spawnSteamPuff(room.espressoSteamOrigin.x, room.espressoSteamOrigin.y, room.espressoSteamOrigin.z, espressoBrewBoost > 0 ? 1.25 : 0.88);
      for (const a of actors.values()) {
        if (a.rig.heldMug.visible && Math.random() < 0.35) {
          a.rig.heldMug.getWorldPosition(_worldTmp);
          spawnSteamPuff(_worldTmp.x, _worldTmp.y + 0.08, _worldTmp.z, 0.5);
        }
      }
    }

    let steamDirty = false;
    for (let i = 0; i < MAX_STEAM; i++) {
      const base = i * 8;
      const maxAge = steamData[base + 7];
      if (maxAge <= 0) continue;
      steamDirty = true;
      const age = steamData[base + 6] + dt;
      if (age >= maxAge) {
        steamData[base + 7] = 0;
        steamMesh.setMatrixAt(i, _zeroMat);
        continue;
      }
      steamData[base + 6] = age;
      const t = age / maxAge;
      steamData[base] += (steamData[base + 3] + Math.sin(elapsedSec * 2.2 + i) * 0.04) * dt;
      steamData[base + 1] += steamData[base + 4] * dt;
      steamData[base + 2] += steamData[base + 5] * dt;
      const s = (0.14 + t * 0.34) * Math.sin(t * Math.PI);
      _pos.set(steamData[base], steamData[base + 1], steamData[base + 2]);
      _scale.set(s, s, s);
      _m4.compose(_pos, camera.quaternion, _scale);
      steamMesh.setMatrixAt(i, _m4);
    }
    if (steamDirty) steamMesh.instanceMatrix.needsUpdate = true;

    // 2. Rich Animated Weather Visuals for ALL 13 TownWeatherIds (Zero-GC Fixed Float32Array Pool!)
    const w = townState.weather || "sun";
    const rainy = isRainyWeather(w);
    const isNightMix = clamp(curLight.starAlpha, 0, 1);
    weatherColorDirty = false;

    if (w !== prevWeatherId) {
      prevWeatherId = w;
      // Gently accelerate aging of outgoing incompatible particles so transitions feel crisp
      for (let i = 0; i < MAX_WEATHER; i++) {
        const base = i * WEATHER_STRIDE;
        if (weatherData[base + 7] > 0) {
          weatherData[base + 6] = Math.max(weatherData[base + 6], weatherData[base + 7] * 0.72);
        }
      }
    }

    const targetWeatherOpacity =
      w === "thunder" ? 0.54
      : w === "rain" ? 0.46
      : w === "drizzle" ? 0.34
      : w === "snow" ? 0.84
      : w === "sakura_wind" ? 0.80
      : w === "breeze" ? 0.56
      : w === "sparkle_sun" || w === "rainbow_clear" ? 0.62
      : w === "sun" ? 0.44
      : w === "overcast_mist" ? 0.28
      : w === "storm_fog" ? 0.32
      : 0.38;
    lastWeatherOpacity += (targetWeatherOpacity - lastWeatherOpacity) * Math.min(1, dt * 4.5);
    weatherMat.opacity = lastWeatherOpacity;

    const allowNorthWeather = Boolean(room?.outerWallStyle?.allowNorthWeather);
    const allowWestWeather = Boolean(room?.outerWallStyle?.allowWestWeather);
    const hasExteriorWeather = allowNorthWeather || allowWestWeather;
    const pickExteriorNorth = () => {
      if (allowNorthWeather && allowWestWeather) return Math.random() < 0.58;
      if (allowNorthWeather) return true;
      if (allowWestWeather) return false;
      return null;
    };

    if (rainy) {
      const rate = w === "thunder" ? 115 : w === "rain" ? 72 : 30;
      const spawnN = hasExteriorWeather ? Math.floor(rate * density * dt + Math.random()) : 0;
      const rainHex = w === "thunder" ? "#c2d8f8" : w === "rain" ? "#b6d6ff" : "#cde3ff";
      const rainKind = w === "drizzle" ? 0.1 : w === "thunder" ? 0.3 : 0.2;
      for (let i = 0; i < spawnN; i++) {
        // Strictly spawn rain ONLY outside true exterior glass walls (never indoors in neighboring bays!)
        const northSide = pickExteriorNorth();
        if (northSide === null) break;
        spawnWeatherParticle(
          northSide ? -16.0 + Math.random() * 40.0 : -10.0 - Math.random() * 6.0,
          5.5 + Math.random() * 2.6,
          northSide ? -5.8 - Math.random() * 7.2 : -4.5 + Math.random() * 19.0,
          w === "thunder" ? -2.4 : w === "rain" ? -1.7 : -1.05,
          w === "drizzle" ? -6.8 : w === "thunder" ? -13.6 : -11.4,
          0.45,
          0.62 + Math.random() * 0.34,
          rainKind,
          rainHex,
        );
      }
      if (w === "thunder") {
        // Restrained distant lightning glow flash (100-150ms smooth fade, comfortable on eyes)
        if (nextLightningAt <= 0) nextLightningAt = nowMs + 4200 + Math.random() * 5500;
        if (nowMs >= nextLightningAt) {
          lightningFlash = reducedMotion ? 0.12 : 0.36;
          nextLightningAt = nowMs + 7200 + Math.random() * 8800;
        }
        if (lightningFlash > 0) lightningFlash = Math.max(0, lightningFlash - dt * 2.8);
      } else {
        lightningFlash = 0;
        nextLightningAt = 0;
      }
    } else {
      lightningFlash = 0;
      nextLightningAt = 0;

      if (w === "sparkle_sun" || w === "sun" || w === "rainbow_clear") {
        const rate = w === "sparkle_sun" ? 16 : w === "rainbow_clear" ? 11 : 4.5;
        if (Math.random() < rate * density * dt) {
          const hex = w === "rainbow_clear"
            ? (Math.random() < 0.35 ? "#e0f2fe" : "#fff2bf")
            : (w === "sparkle_sun" ? "#ffefb0" : "#fff1c7");
          spawnWeatherParticle(
            -7.6 + Math.random() * 10.5,
            0.55 + Math.random() * 2.75,
            (Math.random() - 0.5) * 8.6,
            0.16 + Math.random() * 0.14,
            0.05 + Math.random() * 0.10,
            (Math.random() - 0.5) * 0.10,
            2.6 + Math.random() * 1.9,
            1,
            hex,
          );
        }
      } else if (w === "breeze" && hasExteriorWeather) {
        // Soft gliding wind-streak wisps + floating fresh green leaves outside exterior windows only
        if (Math.random() < 11 * density * dt) {
          const isStreak = Math.random() < 0.52;
          const northSide = pickExteriorNorth();
          if (northSide !== null) {
            spawnWeatherParticle(
              northSide ? -12.5 - Math.random() * 4.0 : -11.0 - Math.random() * 4.5,
              1.4 + Math.random() * 3.4,
              northSide ? -6.2 - Math.random() * 5.2 : -4.5 + Math.random() * 15.0,
              isStreak ? (3.8 + Math.random() * 1.8) : (1.7 + Math.random() * 0.9),
              isStreak ? (-0.08 + Math.random() * 0.16) : (-0.28 - Math.random() * 0.22),
              isStreak ? 0.28 : (0.35 + Math.random() * 0.45),
              isStreak ? (1.4 + Math.random() * 0.7) : (3.0 + Math.random() * 1.6),
              isStreak ? 2 : 3,
              isStreak ? "#e8f6ff" : BREEZE_LEAF_HEX[weatherCursor % BREEZE_LEAF_HEX.length],
            );
          }
        }
      } else if (w === "snow" && hasExteriorWeather) {
        // Gentle fluttering soft white snowflakes drifting slowly down past exterior windows only
        const spawnN = Math.floor(26 * density * dt + Math.random());
        for (let i = 0; i < spawnN; i++) {
          const northSide = pickExteriorNorth();
          if (northSide === null) break;
          spawnWeatherParticle(
            northSide ? -16.0 + Math.random() * 40.0 : -10.0 - Math.random() * 6.0,
            5.4 + Math.random() * 2.4,
            northSide ? -5.8 - Math.random() * 7.2 : -4.5 + Math.random() * 19.0,
            -0.26 + (Math.random() - 0.5) * 0.32,
            -0.95 - Math.random() * 0.55,
            0.14 + (Math.random() - 0.5) * 0.24,
            4.2 + Math.random() * 2.2,
            4,
            Math.random() < 0.25 ? "#e6f2ff" : "#ffffff",
          );
        }
      } else if (w === "sakura_wind" && hasExteriorWeather) {
        // Soft pastel pink cherry-blossom petals drifting diagonally across exterior vistas only
        const spawnN = Math.floor(19 * density * dt + Math.random());
        for (let i = 0; i < spawnN; i++) {
          const northSide = pickExteriorNorth();
          if (northSide === null) break;
          spawnWeatherParticle(
            northSide ? -14.0 + Math.random() * 34.0 : -10.4 - Math.random() * 5.2,
            4.6 + Math.random() * 2.6,
            northSide ? -5.9 - Math.random() * 7.0 : -4.5 + Math.random() * 16.0,
            1.45 + Math.random() * 0.95,
            -0.68 - Math.random() * 0.42,
            0.35 + Math.random() * 0.45,
            3.8 + Math.random() * 2.0,
            5,
            SAKURA_PETAL_HEX[weatherCursor % SAKURA_PETAL_HEX.length],
          );
        }
      } else if ((w === "overcast_mist" || w === "storm_fog") && hasExteriorWeather) {
        // Slow drifting translucent mist wisps outside exterior windows only
        if (Math.random() < 7 * density * dt) {
          const northSide = pickExteriorNorth();
          if (northSide !== null) {
            spawnWeatherParticle(
              northSide ? -12.0 + Math.random() * 28.0 : -10.8 - Math.random() * 4.5,
              1.2 + Math.random() * 2.6,
              northSide ? -6.4 - Math.random() * 4.8 : -4.5 + Math.random() * 14.0,
              0.55 + Math.random() * 0.35,
              0.02 + (Math.random() - 0.5) * 0.06,
              0.08,
              4.2 + Math.random() * 2.2,
              6,
              w === "storm_fog" ? "#9b92bd" : (isNightMix > 0.5 ? "#5a6e8a" : "#e3eef2"),
            );
          }
        }
      }
    }

    let weatherDirty = false;
    for (let i = 0; i < MAX_WEATHER; i++) {
      const base = i * WEATHER_STRIDE;
      const maxAge = weatherData[base + 7];
      if (maxAge <= 0) continue;
      weatherDirty = true;
      const age = weatherData[base + 6] + dt;
      if (age >= maxAge || weatherData[base + 1] < -1.5) {
        weatherData[base + 7] = 0;
        weatherMesh.setMatrixAt(i, _zeroMat);
        continue;
      }
      weatherData[base + 6] = age;
      const kind = weatherData[base + 8];
      const lifeEnv = Math.sin((age / maxAge) * Math.PI);

      if (kind < 0.5) {
        // Rain threads (0.1 drizzle, 0.2 rain, 0.3 thunder)
        weatherData[base] += weatherData[base + 3] * dt;
        weatherData[base + 1] += weatherData[base + 4] * dt;
        weatherData[base + 2] += weatherData[base + 5] * dt;
        _pos.set(weatherData[base], weatherData[base + 1], weatherData[base + 2]);
        _euler.set(0, 0, kind > 0.25 ? -0.18 : kind < 0.15 ? -0.10 : -0.14);
        _quat.setFromEuler(_euler);
        const rw = kind < 0.15 ? 0.011 : kind > 0.25 ? 0.022 : 0.017;
        const rh = kind < 0.15 ? 0.34 : kind > 0.25 ? 0.62 : 0.48;
        _scale.set(rw, rh, rw);
      } else if (kind === 1) {
        // Floating golden dust motes
        weatherData[base] += (weatherData[base + 3] + Math.sin(elapsedSec * 1.1 + i) * 0.04) * dt;
        weatherData[base + 1] += (weatherData[base + 4] + Math.cos(elapsedSec * 0.9 + i) * 0.03) * dt;
        weatherData[base + 2] += weatherData[base + 5] * dt;
        _pos.set(weatherData[base], weatherData[base + 1], weatherData[base + 2]);
        const twinkle = 0.72 + 0.28 * Math.sin(elapsedSec * 4.5 + i * 1.7);
        const s = lifeEnv * 0.048 * twinkle;
        _euler.set(elapsedSec * 0.7 + i, elapsedSec + i, 0);
        _quat.setFromEuler(_euler);
        _scale.set(s, s, s);
      } else if (kind === 2) {
        // Gliding horizontal wind-streak wisps (`breeze`)
        weatherData[base] += weatherData[base + 3] * dt;
        weatherData[base + 1] += (weatherData[base + 4] + Math.sin(elapsedSec * 2.8 + i) * 0.18) * dt;
        weatherData[base + 2] += weatherData[base + 5] * dt;
        _pos.set(weatherData[base], weatherData[base + 1], weatherData[base + 2]);
        _euler.set(0, -0.08, Math.sin(elapsedSec * 2.2 + i) * 0.06);
        _quat.setFromEuler(_euler);
        _scale.set(0.92 * lifeEnv, 0.018, 0.018);
      } else if (kind === 3 || kind === 5) {
        // Fluttering green leaves (`breeze`) & pastel cherry-blossom petals (`sakura_wind`)
        const flutter = Math.sin(elapsedSec * (kind === 5 ? 2.6 : 3.2) + i * 1.3);
        weatherData[base] += (weatherData[base + 3] + flutter * 0.24) * dt;
        weatherData[base + 1] += (weatherData[base + 4] + Math.cos(elapsedSec * 2.1 + i) * 0.14) * dt;
        weatherData[base + 2] += (weatherData[base + 5] + flutter * 0.16) * dt;
        _pos.set(weatherData[base], weatherData[base + 1], weatherData[base + 2]);
        const s = lifeEnv * (kind === 5 ? 0.095 : 0.088);
        _euler.set(elapsedSec * 1.8 + i, elapsedSec * 2.3 + i * 0.7, flutter * 0.9);
        _quat.setFromEuler(_euler);
        _scale.set(s * 1.25, s * 0.16, s * 0.72);
      } else if (kind === 4) {
        // Gentle fluttering soft white snowflakes (`snow`)
        const driftX = Math.sin(elapsedSec * 1.35 + i * 1.9) * 0.36;
        const driftZ = Math.cos(elapsedSec * 1.05 + i * 1.3) * 0.24;
        weatherData[base] += (weatherData[base + 3] + driftX) * dt;
        weatherData[base + 1] += weatherData[base + 4] * dt;
        weatherData[base + 2] += (weatherData[base + 5] + driftZ) * dt;
        _pos.set(weatherData[base], weatherData[base + 1], weatherData[base + 2]);
        const s = lifeEnv * (0.055 + (i % 3) * 0.016);
        _euler.set(elapsedSec * 0.8 + i, elapsedSec * 0.6 + i, i);
        _quat.setFromEuler(_euler);
        _scale.set(s, s, s * 0.6);
      } else {
        // Slow exterior mist wisps (`overcast_mist` / `storm_fog`)
        weatherData[base] += weatherData[base + 3] * dt;
        weatherData[base + 1] += weatherData[base + 4] * dt;
        weatherData[base + 2] += weatherData[base + 5] * dt;
        _pos.set(weatherData[base], weatherData[base + 1], weatherData[base + 2]);
        _quat.identity();
        _scale.set(1.65 * lifeEnv, 0.24 * lifeEnv, 0.36 * lifeEnv);
      }
      _m4.compose(_pos, _quat, _scale);
      weatherMesh.setMatrixAt(i, _m4);
    }
    if (weatherDirty) weatherMesh.instanceMatrix.needsUpdate = true;
    if (weatherColorDirty && weatherMesh.instanceColor) weatherMesh.instanceColor.needsUpdate = true;
    weatherMesh.visible = weatherDirty;

    // Note: `rainbow_clear` pastel arc renders procedurally in `skyDome` (`uRainbowAlpha`, lerped in `applyLightingLerp`).

    // Pre-baked drifting mist veils (`overcast_mist` & `storm_fog` — 0 draw calls otherwise!)
    const isMist = w === "overcast_mist" || w === "storm_fog";
    const tgtMistOp = w === "storm_fog" ? 0.44 : w === "overcast_mist" ? lerp(0.40, 0.26, isNightMix) : 0.0;
    if (tgtMistOp > 0.004 || mistMatN.opacity > 0.004) {
      mistMatN.opacity += (tgtMistOp - mistMatN.opacity) * Math.min(1, dt * 2.4);
      mistMatW.opacity = mistMatN.opacity * 0.90;
      const mistHex = w === "storm_fog"
        ? (isNightMix > 0.5 ? "#574e78" : "#988eb8")
        : (isNightMix > 0.5 ? "#4a5c78" : "#e6f0f4");
      mistMatN.color.lerp(_col.set(mistHex), Math.min(1, dt * 3.0));
      mistMatW.color.copy(mistMatN.color);
      const vis = mistMatN.opacity > 0.005;
      mistPlaneN.visible = vis && allowNorthWeather;
      mistPlaneW.visible = vis && allowWestWeather;
      if (vis && !reducedMotion) {
        if (allowNorthWeather) mistPlaneN.position.x = -1.5 + Math.sin(elapsedSec * 0.16) * 2.8;
        if (allowWestWeather) mistPlaneW.position.z = -1.0 + Math.cos(elapsedSec * 0.14) * 2.4;
      }
    } else if (!isMist) {
      mistPlaneN.visible = false;
      mistPlaneW.visible = false;
    }

    // Subtle moving floor cloud-shadow sweep (`partly_cloudy` — 0 draw calls otherwise!)
    const tgtShadowSweep = w === "partly_cloudy" ? lerp(0.11, 0.03, isNightMix) : 0.0;
    if (tgtShadowSweep > 0.004 || cloudShadowMat.opacity > 0.004) {
      cloudShadowMat.opacity += (tgtShadowSweep - cloudShadowMat.opacity) * Math.min(1, dt * 2.4);
      const vis = cloudShadowMat.opacity > 0.005;
      cloudShadowMesh.visible = vis;
      if (vis && !reducedMotion) {
        const sweep = ((elapsedSec * 0.06) % 1) * 2 - 1;
        cloudShadowMesh.position.x = sweep * 11.5;
        cloudShadowMesh.position.z = sweep * 3.8;
      }
    } else {
      cloudShadowMesh.visible = false;
    }

    // Weather-tinted exponential fog density ramp
    const targetFogDensity =
      w === "storm_fog" ? 0.021
      : w === "overcast_mist" ? 0.011
      : w === "thunder" ? 0.0075
      : w === "snow" ? 0.0045
      : 0.0;
    if (targetFogDensity > 0.0004 || stormFog.density > 0.0004) {
      const fogHex =
        w === "storm_fog" ? (isNightMix > 0.5 ? "#28223d" : "#787096")
        : w === "overcast_mist" ? (isNightMix > 0.5 ? "#26344a" : "#c6d5dd")
        : w === "snow" ? (isNightMix > 0.5 ? "#1e2e4a" : "#d0dfed")
        : "#485672";
      stormFog.color.lerp(_col.set(fogHex), Math.min(1, dt * 3.0));
      stormFog.density += (targetFogDensity - stormFog.density) * Math.min(1, dt * 3.0);
      scene.fog = stormFog.density > 0.0004 ? stormFog : null;
    }

    // 3. Celebratory Fireworks & Tumbling 3D Confetti
    if (nowMs < fireworksUntil && nowMs >= nextFireworkAt) {
      spawnFireworkBurst();
      nextFireworkAt = nowMs + (reducedMotion ? 1100 : 540 + Math.random() * 440);
    }

    let burstDirty = false;
    for (let i = 0; i < MAX_BURST; i++) {
      const base = i * 10;
      const maxAge = burstData[base + 7];
      if (maxAge <= 0) continue;
      burstDirty = true;
      const age = burstData[base + 6] + dt;
      if (age >= maxAge || burstData[base + 1] < 0.02) {
        burstData[base + 7] = 0;
        burstMesh.setMatrixAt(i, _zeroMat);
        continue;
      }
      burstData[base + 6] = age;
      const isSpark = burstData[base + 9] > 0.5;
      const drag = Math.pow(isSpark ? 0.94 : 0.92, dt * 60);
      burstData[base + 3] *= drag;
      burstData[base + 5] *= drag;
      burstData[base + 4] -= (isSpark ? 3.2 : 4.8) * dt;
      burstData[base] += burstData[base + 3] * dt;
      burstData[base + 1] += burstData[base + 4] * dt;
      burstData[base + 2] += burstData[base + 5] * dt;
      burstData[base + 8] += dt * 7.0;

      const fade = clamp(1 - age / maxAge, 0, 1);
      _pos.set(burstData[base], burstData[base + 1], burstData[base + 2]);
      _euler.set(burstData[base + 8], burstData[base + 8] * 0.7, i);
      _quat.setFromEuler(_euler);
      const s = isSpark ? 0.9 * fade + 0.15 : 1.0 * Math.min(1, fade * 2.5);
      _scale.set(s, isSpark ? s * 1.4 : s, s);
      _m4.compose(_pos, _quat, _scale);
      burstMesh.setMatrixAt(i, _m4);
    }
    if (burstDirty) burstMesh.instanceMatrix.needsUpdate = true;
    burstMesh.visible = burstDirty;
  }

  // ============================================================================
  // Continuous 5-Phase Lighting Interpolation
  // ============================================================================

  function updateOverlayTone() {
    const darkPhase = townState.dayPhase === "dusk" || townState.dayPhase === "evening" || townState.dayPhase === "night";
    overlayEl.setAttribute("data-tone", darkPhase || cachedDarkUi ? "dark" : "light");
  }

  function applyLightingLerp(alpha) {
    const a = clamp(alpha, 0, 1);
    curLight.skyTop.lerp(tgtLight.skyTop, a);
    curLight.skyMid.lerp(tgtLight.skyMid, a);
    curLight.skyBot.lerp(tgtLight.skyBot, a);
    curLight.skyGlow.lerp(tgtLight.skyGlow, a);
    curLight.sunColor.lerp(tgtLight.sunColor, a);
    curLight.hemiSky.lerp(tgtLight.hemiSky, a);
    curLight.hemiGround.lerp(tgtLight.hemiGround, a);
    curLight.fillColor.lerp(tgtLight.fillColor, a);
    curLight.beamColor.lerp(tgtLight.beamColor, a);
    curLight.skylineColor.lerp(tgtLight.skylineColor, a);
    curLight.sunPos.lerp(tgtLight.sunPos, a);

    curLight.glowStr = lerp(curLight.glowStr, tgtLight.glowStr, a);
    curLight.starAlpha = lerp(curLight.starAlpha, tgtLight.starAlpha, a);
    curLight.sunInt = lerp(curLight.sunInt, tgtLight.sunInt, a);
    curLight.hemiInt = lerp(curLight.hemiInt, tgtLight.hemiInt, a);
    curLight.fillInt = lerp(curLight.fillInt, tgtLight.fillInt, a);
    curLight.envInt = lerp(curLight.envInt, tgtLight.envInt, a);
    curLight.exposure = lerp(curLight.exposure, tgtLight.exposure, a);
    curLight.beamOp = lerp(curLight.beamOp, tgtLight.beamOp, a);
    curLight.skylineOp = lerp(curLight.skylineOp, tgtLight.skylineOp, a);
    curLight.skylineWinEmissive = lerp(curLight.skylineWinEmissive, tgtLight.skylineWinEmissive, a);
    curLight.pendantInt = lerp(curLight.pendantInt, tgtLight.pendantInt, a);
    curLight.pendantGlow = lerp(curLight.pendantGlow, tgtLight.pendantGlow, a);
    curLight.pendantHalo = lerp(curLight.pendantHalo, tgtLight.pendantHalo, a);
    curLight.deskLampActive = lerp(curLight.deskLampActive, tgtLight.deskLampActive, a);
    curLight.deskLampIdle = lerp(curLight.deskLampIdle, tgtLight.deskLampIdle, a);
    curLight.deskConeOp = lerp(curLight.deskConeOp, tgtLight.deskConeOp, a);
    curLight.deskPoolOp = lerp(curLight.deskPoolOp, tgtLight.deskPoolOp, a);
    curLight.confInt = lerp(curLight.confInt, tgtLight.confInt, a);
    curLight.floorLampInt = lerp(curLight.floorLampInt, tgtLight.floorLampInt, a);
    curLight.floorHalo = lerp(curLight.floorHalo, tgtLight.floorHalo, a);
    curLight.signEmissive = lerp(curLight.signEmissive, tgtLight.signEmissive, a);
    curLight.wbEmissive = lerp(curLight.wbEmissive, tgtLight.wbEmissive, a);

    const hr = normalizeTownHour(townState.townHour, 10.5);
    const hourNight = computeHourNightFactor(hr);
    const duskMix = cachedDarkUi
      ? 0.0
      : hr >= 16.4 && hr < 20.4
        ? Math.sin(clamp((hr - 16.4) / 4.0, 0, 1) * Math.PI)
        : hr >= 5.2 && hr < 7.8
          ? Math.sin(clamp((hr - 5.2) / 2.6, 0, 1) * Math.PI) * 0.65
          : 0.0;
    const nightMix = cachedDarkUi ? 1.0 : hourNight;
    const w = townState.weather || "sun";

    sampleWeatherSkyParams(w, nightMix, duskMix, tgtSkyFx);
    tgtSkyFx.moonMix = cachedDarkUi ? 1.0 : clamp((hourNight - 0.20) / 0.50, 0, 1);

    curSkyFx.cloudCover = lerp(curSkyFx.cloudCover, tgtSkyFx.cloudCover, a);
    curSkyFx.cloudDark = lerp(curSkyFx.cloudDark, tgtSkyFx.cloudDark, a);
    curSkyFx.cloudSpeed = lerp(curSkyFx.cloudSpeed, tgtSkyFx.cloudSpeed, a);
    curSkyFx.cloudTint.lerp(tgtSkyFx.cloudTint, a);
    curSkyFx.cloudShade.lerp(tgtSkyFx.cloudShade, a);
    curSkyFx.mistStr = lerp(curSkyFx.mistStr, tgtSkyFx.mistStr, a);
    curSkyFx.mistColor.lerp(tgtSkyFx.mistColor, a);
    curSkyFx.rainbowAlpha = lerp(curSkyFx.rainbowAlpha, tgtSkyFx.rainbowAlpha, a);
    curSkyFx.auroraAlpha = lerp(curSkyFx.auroraAlpha, tgtSkyFx.auroraAlpha, a);
    curSkyFx.sparkleBoost = lerp(curSkyFx.sparkleBoost, tgtSkyFx.sparkleBoost, a);
    curSkyFx.celestialVis = lerp(curSkyFx.celestialVis, tgtSkyFx.celestialVis, a);
    curSkyFx.moonMix = lerp(curSkyFx.moonMix, tgtSkyFx.moonMix, a);

    skyUniforms.uTopColor.value.copy(curLight.skyTop);
    skyUniforms.uMidColor.value.copy(curLight.skyMid);
    skyUniforms.uBottomColor.value.copy(curLight.skyBot);
    skyUniforms.uGlowColor.value.copy(curLight.skyGlow);
    skyUniforms.uGlowStrength.value = curLight.glowStr;
    skyUniforms.uStarAlpha.value = curLight.starAlpha;
    skyUniforms.uAuroraAlpha.value = curSkyFx.auroraAlpha;
    skyUniforms.uCelestialVis.value = curSkyFx.celestialVis;
    skyUniforms.uMoonMix.value = curSkyFx.moonMix;
    skyUniforms.uLightning.value = lightningFlash;
    skyUniforms.uMotionScale.value = reducedMotion ? 0.0 : 1.0;
    skyUniforms.uCelestialDir.value.copy(stripMode ? _celDirStrip : _celDirIso);

    const cloudPulse = w === "partly_cloudy" && !reducedMotion
      ? 1 - 0.12 * (0.5 + 0.5 * Math.sin(elapsedSec * 0.42))
      : 1.0;
    const nextSunInt = curLight.sunInt * cloudPulse + lightningFlash * 1.9;
    const nextSunLit = nextSunInt > 0.001;
    sunLight.position.copy(curLight.sunPos);
    sunLight.color.copy(curLight.sunColor);
    sunLight.intensity = nextSunInt;
    // Flag shadow map dirty only when light geometry (sunPos > 0.004m ~0.025 shadow texels),
    // baseline sunInt (> 0.004), or lit state actually shifts — ignores depth-invariant cloudPulse!
    if (
      nextSunLit !== prevSunShadowLit ||
      !(
        Math.abs(curLight.sunPos.x - prevSunShadowX) <= 0.004 &&
        Math.abs(curLight.sunPos.y - prevSunShadowY) <= 0.004 &&
        Math.abs(curLight.sunPos.z - prevSunShadowZ) <= 0.004 &&
        Math.abs(curLight.sunInt - prevSunShadowInt) <= 0.004
      )
    ) {
      prevSunShadowX = curLight.sunPos.x;
      prevSunShadowY = curLight.sunPos.y;
      prevSunShadowZ = curLight.sunPos.z;
      prevSunShadowInt = curLight.sunInt;
      prevSunShadowLit = nextSunLit;
      shadowMapDirty = true;
    }
    hemiLight.color.copy(curLight.hemiSky);
    hemiLight.groundColor.copy(curLight.hemiGround);
    hemiLight.intensity = curLight.hemiInt + lightningFlash * 0.55;
    fillLight.color.copy(curLight.fillColor);
    fillLight.intensity = curLight.fillInt;
    scene.environmentIntensity = curLight.envInt;
    renderer.toneMappingExposure = curLight.exposure;

    if (!room) return;
    const beamVisible = curLight.beamOp > 0.005;
    if (room.sunBeamInst) room.sunBeamInst.visible = beamVisible;
    for (const m of room.sunBeamMats) {
      m.color.copy(curLight.beamColor);
      m.opacity = curLight.beamOp;
    }
    if (room.floorSunInst && room.floorSunMat) {
      const fOp = curLight.beamOp * (1.0 - nightMix * 0.72) * 0.52;
      room.floorSunMat.color.copy(curLight.beamColor);
      room.floorSunMat.opacity = fOp;
      room.floorSunInst.visible = fOp > 0.008;
    }

    // Update oversized outer floorplate night glows, corridor skylights, tower lights & coastal ocean!
    if (room.outer3D?.updateAtmosphere) {
      room.outer3D.updateAtmosphere({
        nightMix,
        duskMix,
        beamOp: curLight.beamOp,
        beamColor: curLight.beamColor,
        skyTop: curLight.skyTop,
        skyMid: curLight.skyMid,
        skyBot: curLight.skyBot,
        skyGlow: curLight.skyGlow,
        elapsedSec,
        reducedMotion,
      });
    }

    // Update single-draw-call 2D panoramic window vista shader uniforms (0 GC, 0 canvas redraws!)
    const ext = room.exteriorRefs;
    if (ext.vistaMat && ext.vistaMat.uniforms) {
      const vu = ext.vistaMat.uniforms;
      const isSnow = w === "snow";
      const isSakura = w === "sakura_wind";
      const isOvercast = w === "cloudy" || w === "overcast_mist" || w === "drizzle" || w === "rain" || w === "thunder" || w === "storm_fog";
      const isLoft = ext.view === "twilight_city";
      const rainMix = w === "rain" || w === "thunder" ? 1.0 : w === "drizzle" ? 0.52 : 0.0;
      const windAmp = w === "breeze" ? 1.85 : w === "thunder" ? 1.75 : w === "sakura_wind" ? 1.45 : w === "rain" ? 1.25 : 0.85;

      vu.uTopColor.value.copy(curLight.skyTop);
      vu.uMidColor.value.copy(curLight.skyMid);
      vu.uGlowColor.value.copy(curLight.skyGlow);
      vu.uGlowStrength.value = curLight.glowStr;
      vu.uNightMix.value = nightMix;
      vu.uDuskMix.value = duskMix;
      vu.uStarAlpha.value = curLight.starAlpha;
      vu.uAuroraAlpha.value = curSkyFx.auroraAlpha;
      vu.uCloudCover.value = curSkyFx.cloudCover;
      vu.uCloudDark.value = curSkyFx.cloudDark;
      vu.uCloudPhase.value = skyCloudPhase;
      vu.uCloudTint.value.copy(curSkyFx.cloudTint);
      vu.uCloudShade.value.copy(curSkyFx.cloudShade);
      vu.uMistStrength.value = curSkyFx.mistStr;
      vu.uMistColor.value.copy(curSkyFx.mistColor);
      vu.uRainbowAlpha.value = curSkyFx.rainbowAlpha;
      vu.uCelestialVis.value = curSkyFx.celestialVis;
      vu.uMoonMix.value = curSkyFx.moonMix;
      vu.uSparkleBoost.value = curSkyFx.sparkleBoost;
      vu.uSnowMix.value = isSnow ? 1.0 : 0.0;
      vu.uSakuraMix.value = isSakura ? 1.0 : 0.0;
      vu.uRainMix.value = rainMix;
      vu.uWindAmp.value = windAmp;
      vu.uGlowLevel.value = isLoft
        ? Math.max(0.24, nightMix * 0.92 + duskMix * 0.55)
        : ext.view === "bamboo"
          ? Math.max(0.08, nightMix * 0.86 + duskMix * 0.45)
          : ext.view === "ocean"
            ? clamp(nightMix * 0.88 + duskMix * 0.48, 0.0, 0.92)
            : Math.max(isOvercast && nightMix < 0.5 ? 0.14 : 0.0, nightMix * 0.84 + duskMix * 0.42);
      vu.uLightning.value = lightningFlash;
      vu.uMotionScale.value = reducedMotion ? 0.0 : 1.0;
    }

    const pl = room.practicalLights;
    if (pl.barLight) pl.barLight.intensity = curLight.pendantInt;
    for (const g of pl.barPendantGlobes) g.emissiveIntensity = curLight.pendantGlow;
    const barHaloVis = curLight.pendantHalo > 0.005;
    for (const h of pl.barPendantHalos) h.opacity = curLight.pendantHalo;
    for (const sp of pl.barHaloSprites) sp.visible = barHaloVis;
    if (pl.barPoolMat && pl.barPoolMesh) {
      const bpOp = curLight.pendantHalo * 0.48;
      pl.barPoolMat.opacity = bpOp;
      pl.barPoolMesh.visible = bpOp > 0.005;
    }

    // Update ALL desk lamp bulbs, volumetric cones & radial pools via 3 InstancedMeshes (0 draw calls for cones/pools in daytime!)
    let sumX = 0;
    let sumZ = 0;
    let occCount = 0;
    const showCones = curLight.deskConeOp > 0.004;
    const showPools = curLight.deskPoolOp > 0.004;
    if (pl.deskConeInst) pl.deskConeInst.visible = showCones;
    if (pl.deskPoolInst) pl.deskPoolInst.visible = showPools;

    let bulbHash = 0;
    for (const dl of pl.deskLamps) {
      const tgt = dl.occupied ? curLight.deskLampActive : curLight.deskLampIdle;
      dl.intensity += (tgt - dl.intensity) * Math.min(1, a * 1.8);
      bulbHash += Math.round(dl.intensity * 250) * (dl.idx + 1) + (dl.occupied ? 100000 * (dl.idx + 1) : 0);
      if (dl.occupied) {
        sumX += dl.worldPos.x;
        sumZ += dl.worldPos.z;
        occCount++;
      }
    }
    const bulbChanged = bulbHash !== lastDeskBulbHash;
    const coneChanged = showCones && (bulbChanged || Math.abs(curLight.deskConeOp - lastDeskConeOp) > 0.0015);
    const poolChanged = showPools && (bulbChanged || Math.abs(curLight.deskPoolOp - lastDeskPoolOp) > 0.0015);
    if (bulbChanged || coneChanged || poolChanged) {
      for (const dl of pl.deskLamps) {
        if (bulbChanged && pl.deskBulbInst) {
          const glow = clamp(dl.intensity * 0.42, 0, 1.55);
          _col.setRGB(0.95 + glow * 0.88, 0.90 + glow * 0.56, 0.78 + glow * 0.14);
          pl.deskBulbInst.setColorAt(dl.idx, _col);
        }
        if (coneChanged && pl.deskConeInst) {
          const cOp = dl.occupied ? curLight.deskConeOp : curLight.deskConeOp * 0.28;
          _col.setRGB(1.0 * cOp, 0.745 * cOp, 0.40 * cOp);
          pl.deskConeInst.setColorAt(dl.idx, _col);
        }
        if (poolChanged && pl.deskPoolInst) {
          const pOp = dl.occupied ? curLight.deskPoolOp : curLight.deskPoolOp * 0.25;
          _col.setRGB(1.0 * pOp, 0.745 * pOp, 0.40 * pOp);
          pl.deskPoolInst.setColorAt(dl.idx, _col);
        }
      }
      if (bulbChanged && pl.deskBulbInst?.instanceColor) {
        pl.deskBulbInst.instanceColor.needsUpdate = true;
        lastDeskBulbHash = bulbHash;
      }
      if (coneChanged && pl.deskConeInst?.instanceColor) {
        pl.deskConeInst.instanceColor.needsUpdate = true;
        lastDeskConeOp = curLight.deskConeOp;
      }
      if (poolChanged && pl.deskPoolInst?.instanceColor) {
        pl.deskPoolInst.instanceColor.needsUpdate = true;
        lastDeskPoolOp = curLight.deskPoolOp;
      }
    }

    if (pl.deskClusterLight) {
      if (occCount > 0) {
        pl.deskClusterLight.position.x = lerp(pl.deskClusterLight.position.x, sumX / occCount, a);
        pl.deskClusterLight.position.z = lerp(pl.deskClusterLight.position.z, sumZ / occCount, a);
        pl.deskClusterLight.intensity = lerp(pl.deskClusterLight.intensity, curLight.deskLampActive * 1.1, a);
      } else {
        pl.deskClusterLight.intensity = lerp(pl.deskClusterLight.intensity, curLight.deskLampIdle, a);
      }
    }

    if (pl.confLight) {
      pl.confLight.intensity = curLight.confInt;
      pl.confBarMat.emissiveIntensity = 0.18 + curLight.confInt * 0.70;
    }
    if (pl.floorLampShadeMat) {
      pl.floorLampShadeMat.emissiveIntensity = 0.15 + curLight.floorLampInt * 0.55;
    }
    if (pl.floorHaloMat && pl.floorHaloSprite) {
      pl.floorHaloMat.opacity = curLight.floorHalo;
      pl.floorHaloSprite.visible = curLight.floorHalo > 0.005;
    }
    if (pl.floorPoolMat && pl.floorPoolMesh) {
      const fpOp = curLight.floorHalo * 0.52;
      pl.floorPoolMat.opacity = fpOp;
      pl.floorPoolMesh.visible = fpOp > 0.005;
    }
    if (pl.signMat) pl.signMat.emissiveIntensity = curLight.signEmissive;
    if (pl.whiteboardMat) pl.whiteboardMat.emissiveIntensity = curLight.wbEmissive;
    if (pl.trophyLedMat) pl.trophyLedMat.emissiveIntensity = 0.16 + curLight.pendantGlow * 0.52;
    if (pl.trophyGlowMat && pl.trophyGlowMesh) {
      const tgOp = curLight.pendantHalo * 0.42;
      pl.trophyGlowMat.opacity = tgOp;
      pl.trophyGlowMesh.visible = tgOp > 0.008;
    }
    // Warm opal bedside lamps inside `layout.bedroom` (emissive + gentle halo/pool, 0 extra PointLights, 0 whiteout!)
    if (pl.bedLampShadeMat) {
      let anyInBedroom = false;
      for (const a of actors.values()) {
        if (a.isLyingInBed || (a.zone === "bedroom" && isScheduledResting(a))) {
          anyInBedroom = true;
          break;
        }
      }
      const restLampTarget =
        townState.scheduledRest === "sleep" ? 0.88
          : townState.scheduledRest === "nap" ? 0.56
            : anyInBedroom ? 0.62
              : 0.0;
      const bedLampLvl = Math.max(restLampTarget, curLight.floorHalo * 0.92);
      pl.bedLampShadeMat.emissiveIntensity = 0.16 + bedLampLvl * 1.38;
      if (pl.bedLampHaloMat) {
        const bhOp = Math.min(0.28, bedLampLvl * 0.30);
        pl.bedLampHaloMat.opacity = bhOp;
        const bhVis = bhOp > 0.005;
        for (const sp of pl.bedLampHaloSprites) sp.visible = bhVis;
      }
      if (pl.bedLampPoolMat && pl.bedLampPoolInst) {
        const bpOp = Math.min(0.20, bedLampLvl * 0.22);
        pl.bedLampPoolMat.opacity = bpOp;
        pl.bedLampPoolInst.visible = bpOp > 0.005;
      }
    }
  }

  // ============================================================================
  // Raycasting Hover & Click Handling (NPC/Resident > Trophy > Interactive Zone)
  // ============================================================================

  function getCanvasRect(force = false) {
    if (!force && !canvasRectDirty && cachedCanvasRect && cachedCanvasRect.width > 0 && cachedCanvasRect.height > 0) {
      return cachedCanvasRect;
    }
    const r = renderer.domElement.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      cachedCanvasRect = { left: r.left, top: r.top, width: r.width, height: r.height };
      canvasRectDirty = false;
    }
    return cachedCanvasRect || r;
  }

  function markCanvasRectDirty() {
    canvasRectDirty = true;
  }

  const TOUCH_ACTOR_SNAP_RADIUS_PX = 24;

  function pickAt(clientX, clientY, forceRect = false, isTouch = false) {
    const rect = getCanvasRect(forceRect);
    if (!rect || !rect.width || !rect.height) return null;
    _pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    _pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    _raycaster.setFromCamera(_pointerNdc, camera);

    // Reuse hoisted scratch array — zero allocation per raycast!
    _actorHitScratch.length = 0;
    for (const a of actors.values()) _actorHitScratch.push(a.rig.pickHit);
    const hitsActors = _raycaster.intersectObjects(_actorHitScratch, false);
    if (hitsActors.length > 0) return hitsActors[0].object.userData;

    // Touch proximity fallback: >= 48 CSS px hit target even at wide portrait vFov (54°)
    if (isTouch && actors.size > 0) {
      const localX = clientX - rect.left;
      const localY = clientY - rect.top;
      let bestActor = null;
      let bestDist = TOUCH_ACTOR_SNAP_RADIUS_PX;
      let bestDepth = Infinity;
      for (const a of actors.values()) {
        const p = a.rig.root.position;
        const centerY = a.isLyingInBed ? 0.48 : 0.80;
        _projVec.set(p.x, centerY, p.z).project(camera);
        if (_projVec.z < -1 || _projVec.z > 1) continue;
        const sx = (_projVec.x * 0.5 + 0.5) * rect.width;
        const sy = (-_projVec.y * 0.5 + 0.5) * rect.height;
        const d = Math.hypot(sx - localX, sy - localY);
        if (d <= bestDist && (d < bestDist - 0.5 || _projVec.z < bestDepth)) {
          bestDist = d;
          bestDepth = _projVec.z;
          bestActor = a;
        }
      }
      if (bestActor) return bestActor.rig.pickHit.userData;
    }

    if (trophyPickables.length > 0) {
      const hitsTrophies = _raycaster.intersectObjects(trophyPickables, false);
      if (hitsTrophies.length > 0) return hitsTrophies[0].object.userData;
    }

    if (room && room.interactivePickables.length > 0) {
      const hitsZones = _raycaster.intersectObjects(room.interactivePickables, false);
      if (hitsZones.length > 0) return hitsZones[0].object.userData;
    }
    return null;
  }

  function setCanvasCursor(cursor) {
    if (cursor !== lastCursor) {
      lastCursor = cursor;
      renderer.domElement.style.cursor = cursor;
    }
  }

  function updateHoverFromPointer(clientX, clientY) {
    const rect = getCanvasRect();
    if (!rect || !rect.width || !rect.height) return;
    const pick = pickAt(clientX, clientY, false);
    hoveredPick = pick;
    const localX = clientX - rect.left;
    const localY = clientY - rect.top;

    if (room) {
      for (const [zid, zh] of room.zoneHighlights.entries()) {
        zh.targetOpacity = pick?.pickType === "zone" && pick.pickId === zid ? 0.56 : 0.0;
      }
    }

    const nextKey = pick ? `${pick.pickType}:${pick.pickId}` : "";
    if (pick) {
      setCanvasCursor("pointer");
      let title = "";
      let subtitle = "";
      let color = currentLayout.theme.colors.accent || "#2c62e8";
      let hoverPayload = null;

      if (pick.pickType === "npc" || pick.pickType === "resident") {
        const a = actors.get(pick.pickId);
        if (a) {
          title = a.name;
          const restBed = a.bedId && room?.bedroomBeds ? room.bedroomBeds.get(a.bedId) : null;
          subtitle = a.task?.title
            ? `· ${a.task.title}`
            : isScheduledResting(a)
              ? restBed
                ? `· ${a.restState === "nap" || a.activity === "nap" ? "午休小憩" : "正在安睡"}（${restBed.label}）`
                : `· ${a.restState === "nap" || a.activity === "nap" ? "午休小憩" : "正在小憩"}`
              : a.title
                ? `· ${a.title}`
                : `· ${currentLayout.zones?.[a.zone]?.label || "工作室"}`;
          color = a.hex;
          hoverPayload = {
            kind: pick.pickType,
            id: a.id,
            title,
            subtitle,
            color,
            clientX,
            clientY,
            zone: a.zone,
          };
        }
      } else if (pick.pickType === "trophy" && pick.trophy) {
        title = pick.trophy.title || "荣誉展示品";
        subtitle = pick.trophy.subtitle ? `· ${pick.trophy.subtitle}` : "· 点击查看荣誉展示";
        color = "#eab308";
        hoverPayload = {
          kind: "trophy",
          id: pick.trophy.id,
          title,
          subtitle,
          color,
          clientX,
          clientY,
          zone: "trophy_shelf",
        };
      } else if (pick.pickType === "zone" && pick.zoneObj) {
        title = pick.zoneObj.label;
        subtitle = `· ${pick.zoneObj.hoverLabel}`;
        color = pick.color || color;
        hoverPayload = {
          kind: "zone",
          id: pick.zoneObj.id,
          title,
          subtitle,
          color,
          clientX,
          clientY,
          zone: pick.zoneObj.zone,
          action: pick.zoneObj.action,
        };
      }

      if (title) {
        if (nextKey !== lastHoverKey) {
          hoverDotEl.style.background = color;
          hoverTitleEl.textContent = title;
          hoverSubEl.textContent = subtitle;
        }
        const hx = clamp(localX, 84, Math.max(84, viewportW - 84));
        const hy = clamp(localY, 44, Math.max(44, viewportH - 12));
        if (!(Math.abs(hx - lastHoverElX) < 0.25 && Math.abs(hy - lastHoverElY) < 0.25)) {
          lastHoverElX = hx;
          lastHoverElY = hy;
          hoverEl.style.transform = `translate3d(${hx.toFixed(1)}px,${hy.toFixed(1)}px,0) translate(-50%,-140%)`;
        }
        if (!lastHoverVisible) {
          lastHoverVisible = true;
          hoverEl.classList.add("visible");
        }
      }
      if (nextKey !== lastHoverKey) {
        lastHoverKey = nextKey;
        callbacks.onHoverChange?.(hoverPayload);
      }
    } else {
      setCanvasCursor(controls.enablePan || controls.enableRotate ? "grab" : "default");
      if (lastHoverVisible) {
        lastHoverVisible = false;
        hoverEl.classList.remove("visible");
      }
      if (lastHoverKey !== "") {
        lastHoverKey = "";
        callbacks.onHoverChange?.(null);
      }
    }
  }

  const HOVER_RAYCAST_INTERVAL_MS = 120;
  function onPointerMove(e) {
    if (destroyed || paused) return;
    if (e.pointerType === "touch") return; // Suppress hover raycasts & tooltips on touch
    if (activePointers.size > 0 || controlsMoving) return; // Don't raycast mid-orbit drag
    const cx = e.clientX;
    const cy = e.clientY;
    // Skip redundant raycasts when pointer is effectively stationary & OrbitControls is settled
    if (!camTween && Math.abs(cx - lastPointerClientX) < 0.5 && Math.abs(cy - lastPointerClientY) < 0.5) {
      return;
    }
    lastPointerClientX = cx;
    lastPointerClientY = cy;

    // Keep already-visible hover tooltip smoothly gliding via GPU transform between raycast ticks
    if (lastHoverVisible && hoveredPick) {
      const rect = getCanvasRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        const hx = clamp(cx - rect.left, 84, Math.max(84, viewportW - 84));
        const hy = clamp(cy - rect.top, 44, Math.max(44, viewportH - 12));
        if (!(Math.abs(hx - lastHoverElX) < 0.25 && Math.abs(hy - lastHoverElY) < 0.25)) {
          lastHoverElX = hx;
          lastHoverElY = hy;
          hoverEl.style.transform = `translate3d(${hx.toFixed(1)}px,${hy.toFixed(1)}px,0) translate(-50%,-140%)`;
        }
      }
    }

    const now = performance.now();
    const elapsed = now - lastRaycastAt;
    if (elapsed >= HOVER_RAYCAST_INTERVAL_MS) {
      if (hoverThrottleTimer) {
        clearTimeout(hoverThrottleTimer);
        hoverThrottleTimer = 0;
      }
      lastRaycastAt = now;
      updateHoverFromPointer(cx, cy);
    } else {
      pendingHoverX = cx;
      pendingHoverY = cy;
      if (!hoverThrottleTimer) {
        hoverThrottleTimer = setTimeout(() => {
          hoverThrottleTimer = 0;
          if (destroyed || paused || activePointers.size > 0 || controlsMoving) return;
          if (!Number.isFinite(pendingHoverX) || !Number.isFinite(pendingHoverY)) return;
          lastRaycastAt = performance.now();
          updateHoverFromPointer(pendingHoverX, pendingHoverY);
        }, HOVER_RAYCAST_INTERVAL_MS - elapsed);
      }
    }
  }

  function clearHoverState() {
    if (hoverThrottleTimer) {
      clearTimeout(hoverThrottleTimer);
      hoverThrottleTimer = 0;
    }
    lastPointerClientX = NaN;
    lastPointerClientY = NaN;
    hoveredPick = null;
    setCanvasCursor(controls.enablePan || controls.enableRotate ? "grab" : "default");
    if (lastHoverVisible) {
      lastHoverVisible = false;
      hoverEl.classList.remove("visible");
    }
    if (room) {
      for (const zh of room.zoneHighlights.values()) zh.targetOpacity = 0;
    }
    if (lastHoverKey !== "") {
      lastHoverKey = "";
      callbacks.onHoverChange?.(null);
    }
  }

  function onPointerLeave() {
    clearHoverState();
  }

  function onPointerDown(e) {
    // Immediately cancel any running flyTo / restoreCamera tween when the user grabs the canvas
    camTween = null;
    const isTouch = e.pointerType === "touch";
    if (!isTouch && e.button !== 0) return;
    if (isTouch) clearHoverState();
    const pid = e.pointerId ?? 0;
    activePointers.set(pid, {
      x: e.clientX,
      y: e.clientY,
      pointerType: e.pointerType || "mouse",
    });
    if (activePointers.size > maxPointersInGesture) {
      maxPointersInGesture = activePointers.size;
    }
    if (maxPointersInGesture >= 2) {
      lastEmptyTapAt = 0;
    }
  }

  function onPointerCancel(e) {
    const pid = e?.pointerId ?? 0;
    activePointers.delete(pid);
    lastEmptyTapAt = 0;
    if (activePointers.size === 0) {
      maxPointersInGesture = 0;
      controlsMoving = false;
    } else {
      // Prevent remaining finger from triggering a phantom tap after a gesture cancel
      maxPointersInGesture = Math.max(maxPointersInGesture, 2);
    }
  }

  function onWindowPointerEnd(e) {
    const pid = e?.pointerId ?? 0;
    if (!activePointers.has(pid)) return;
    activePointers.delete(pid);
    lastEmptyTapAt = 0;
    if (activePointers.size === 0) {
      maxPointersInGesture = 0;
      controlsMoving = false;
    } else {
      maxPointersInGesture = Math.max(maxPointersInGesture, 2);
    }
  }

  function onWindowBlur() {
    activePointers.clear();
    maxPointersInGesture = 0;
    lastEmptyTapAt = 0;
    controlsMoving = false;
  }

  function handleEmptyFloorDoubleTap(clientX, clientY) {
    if (stripMode || !controls.enableZoom) return;
    const overviewPose = computePresetPose("overview");
    const overviewDist = overviewPose.pos.distanceTo(overviewPose.target);
    const curDist = camera.position.distanceTo(controls.target);
    if (curDist < overviewDist * 0.82 || curDist <= controls.minDistance * 1.15) {
      flyCameraTo(overviewPose.pos, overviewPose.target, 0.56);
      return;
    }
    let nextTarget = controls.target.clone();
    if (controls.enablePan) {
      const rect = getCanvasRect(true);
      if (rect && rect.width > 0 && rect.height > 0) {
        _pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
        _pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
        _raycaster.setFromCamera(_pointerNdc, camera);
        if (_raycaster.ray.intersectPlane(_floorPlane, _floorHit)) {
          const B = OUTER_WORLD_BOUNDS;
          nextTarget.set(
            clamp(_floorHit.x, B.panMinX, B.panMaxX),
            clamp(controls.target.y, B.panMinY, B.panMaxY),
            clamp(_floorHit.z, B.panMinZ, B.panMaxZ),
          );
        }
      }
    }
    const offset = camera.position.clone().sub(controls.target);
    const nextDist = clamp(curDist / 1.55, controls.minDistance, controls.maxDistance);
    offset.setLength(nextDist);
    const nextPos = nextTarget.clone().add(offset);
    flyCameraTo(nextPos, nextTarget, 0.52);
  }

  function onPointerUp(e) {
    const pid = e.pointerId ?? 0;
    const down = activePointers.get(pid);
    activePointers.delete(pid);
    const wasMultiTouch = maxPointersInGesture >= 2 || activePointers.size > 0;
    if (activePointers.size === 0) {
      maxPointersInGesture = 0;
    }
    if (!down || wasMultiTouch || destroyed) return;
    const isTouch = down.pointerType === "touch" || e.pointerType === "touch";
    if (!isTouch && e.button !== 0) return;

    const tapThreshold = isTouch ? 12 : 6;
    const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
    if (moved > tapThreshold) {
      lastEmptyTapAt = 0;
      return;
    }

    const pick = pickAt(e.clientX, e.clientY, true, isTouch);
    if (!pick) {
      const nowMs = performance.now();
      if (
        !stripMode &&
        controls.enableZoom &&
        lastEmptyTapAt > 0 &&
        nowMs - lastEmptyTapAt <= 300 &&
        Math.hypot(e.clientX - lastEmptyTapX, e.clientY - lastEmptyTapY) <= 28
      ) {
        lastEmptyTapAt = 0;
        lastEmptyTapX = NaN;
        lastEmptyTapY = NaN;
        handleEmptyFloorDoubleTap(e.clientX, e.clientY);
        return;
      }
      lastEmptyTapAt = nowMs;
      lastEmptyTapX = e.clientX;
      lastEmptyTapY = e.clientY;
      callbacks.onSelectEmpty?.();
      return;
    }
    lastEmptyTapAt = 0;

    if (pick.pickType === "npc") {
      const a = actors.get(pick.pickId);
      if (a) {
        selectedNpcId = a.id;
        callbacks.onSelectNpc?.({ id: a.id, name: a.name, zone: a.zone, activity: a.activity });
        scheduleViewportSummary();
      }
    } else if (pick.pickType === "resident") {
      const a = actors.get(pick.pickId);
      if (a) {
        callbacks.onSelectResident?.({ id: a.id, name: a.name, zone: a.zone });
        const text =
          pickResidentLine(a.id, "greeting", { townHour: townState.townHour, weather: townState.weather }) ||
          pickModernFallbackLine(a.id, performance.now() / 1000);
        pushBubble({ actorId: a.id, style: "speech", text, emote: "heart", durationMs: 3800, priority: 4 });
      }
    } else if (pick.pickType === "trophy" && pick.trophy) {
      callbacks.onSelectTrophy?.(pick.trophy);
    } else if (pick.pickType === "zone" && pick.zoneObj) {
      const z = pick.zoneObj;
      callbacks.onSelectZone?.(z);
      callbacks.onSelectBuilding?.({
        id: z.id,
        zone: z.zone,
        action: officeActionToBuildingAction(z.action),
        label: z.label,
        hoverTag: z.hoverLabel,
      });
    }
  }

  // ============================================================================
  // Viewport Summary Reporting (Frustum Visibility)
  // ============================================================================

  function getViewportSummary() {
    const hidden = typeof document !== "undefined" ? document.hidden || paused : paused;
    camera.updateMatrixWorld();
    _projScreenMat.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_projScreenMat);

    const visibleZoneSet = new Set();
    const visibleNpcIds = [];

    for (const z of Object.values(currentLayout.zones || {})) {
      const p3 = floorGridTo3D(z.centerX, z.centerY);
      _worldTmp.set(p3.x, 0.8, p3.z);
      if (_frustum.containsPoint(_worldTmp)) visibleZoneSet.add(z.id);
    }
    for (const a of actors.values()) {
      if (a.kind !== "employee") continue;
      _worldTmp.set(a.rig.root.position.x, 0.9, a.rig.root.position.z);
      if (_frustum.containsPoint(_worldTmp)) {
        visibleNpcIds.push(a.id);
        if (a.zone) visibleZoneSet.add(a.zone);
      }
    }
    return {
      visibleZones: [...visibleZoneSet],
      visibleNpcIds,
      focusedNpcId: focusedNpcId || selectedNpcId || null,
      hidden,
      mode: stripMode ? "strip" : "town",
    };
  }

  function emitViewportSummaryNow() {
    if (destroyed || !callbacks.onViewportChange) return;
    const summary = getViewportSummary();
    const key = JSON.stringify(summary);
    if (key === lastViewportSummaryKey) return;
    lastViewportSummaryKey = key;
    callbacks.onViewportChange(summary);
  }

  function scheduleViewportSummary() {
    if (!callbacks.onViewportChange) return;
    clearTimeout(viewportDebounceTimer);
    viewportDebounceTimer = setTimeout(emitViewportSummaryNow, VIEWPORT_DEBOUNCE_MS);
  }

  // ============================================================================
  // Main 60fps Animation, Locomotion, Staggered Monitors & 3D Projection Loop
  // ============================================================================

  function updateDragGuide() {
    if (!dragAssignGuide) {
      dragLine.visible = false;
      dragRing.visible = false;
      return;
    }
    let sx = dragAssignGuide.fromX;
    let sz = dragAssignGuide.fromZ;
    if (dragAssignGuide.employeeId && actors.has(dragAssignGuide.employeeId)) {
      const p = actors.get(dragAssignGuide.employeeId).rig.root.position;
      sx = p.x;
      sz = p.z;
    }
    const tx = dragAssignGuide.toX;
    const tz = dragAssignGuide.toZ;
    if (!Number.isFinite(sx) || !Number.isFinite(sz) || !Number.isFinite(tx) || !Number.isFinite(tz)) {
      dragLine.visible = false;
      dragRing.visible = false;
      return;
    }
    const dist = Math.hypot(tx - sx, tz - sz);
    const arcH = clamp(dist * 0.24, 0.45, 2.2);
    for (let i = 0; i < DRAG_ARC_PTS; i++) {
      const t = i / (DRAG_ARC_PTS - 1);
      dragLinePos[i * 3] = lerp(sx, tx, t);
      dragLinePos[i * 3 + 1] = 0.25 + Math.sin(t * Math.PI) * arcH;
      dragLinePos[i * 3 + 2] = lerp(sz, tz, t);
    }
    dragLineGeo.attributes.position.needsUpdate = true;
    dragLine.visible = true;
    dragRing.position.set(tx, 0.04, tz);
    const pulse = 1 + Math.sin(elapsedSec * 7.5) * 0.12;
    dragRing.scale.set(pulse, pulse, 1);
    dragRing.visible = true;
  }

  function tick(nowMs) {
    if (!running || destroyed) return;
    const dt = lastFrameMs > 0 ? clamp((nowMs - lastFrameMs) * 0.001, 0.001, 0.05) : 0.016;
    lastFrameMs = nowMs;
    elapsedSec += dt;
    skyUniforms.uTime.value = elapsedSec;

    // 1. Advance continuous 2-hour town clock smoothly
    if (townState.lastClockTickMs > 0 && townState.dayCycleMs > 0) {
      const prevPhase = townState.dayPhase;
      townState.townHour = (townState.townHour + (dt * 1000 * 24) / townState.dayCycleMs) % 24;
      townState.dayPhase = dayPhaseFromHour(townState.townHour);
      if (townState.dayPhase !== prevPhase) updateOverlayTone();
    }
    townState.lastClockTickMs = nowMs;

    // 2. Smooth 5-phase lighting & wall clock (uses MutationObserver-cached darkUi flag)
    sampleLightingTarget(townState.townHour, townState.weather, currentLayout.theme.colors, tgtLight, cachedDarkUi);
    applyExteriorSkyTint(tgtLight, currentLayout.exteriorView, townState.townHour, cachedDarkUi);
    applyLightingLerp(Math.min(1, dt * 3.6));
    if (!reducedMotion) {
      skyCloudPhase += dt * curSkyFx.cloudSpeed;
    }
    clockAccum += dt;
    if (clockAccum >= 1.5) {
      clockAccum = 0;
      wallClock.update(townState.townHour);
    }

    // 3. Smooth bottom-sheet frustum offset, camera tween, OrbitControls damping & strict zero-void clamp
    if (curViewOffsetY !== targetViewOffsetY) {
      const diff = targetViewOffsetY - curViewOffsetY;
      if (reducedMotion || Math.abs(diff) < 0.5) {
        curViewOffsetY = targetViewOffsetY;
      } else {
        curViewOffsetY += diff * Math.min(1, 1 - Math.exp(-dt * 12));
        if (Math.abs(targetViewOffsetY - curViewOffsetY) < 0.5) {
          curViewOffsetY = targetViewOffsetY;
        }
      }
      syncCameraViewOffset(viewportW, viewportH, false);
    }
    if (camTween) {
      camTween.t += dt / camTween.duration;
      const u = Math.min(1, camTween.t);
      const ease = 1 - Math.pow(1 - u, 3);
      camera.position.lerpVectors(camTween.startPos, camTween.endPos, ease);
      controls.target.lerpVectors(camTween.startTarget, camTween.endTarget, ease);
      controls.maxDistance = BASE_MAX_DIST;
      if (u >= 1) {
        camTween = null;
        scheduleViewportSummary();
      }
    }
    controls.update();
    clampCameraPose(camera.position, controls.target, true);

    let anyActorDynamic = false;
    let hasIdleShadowMotion = false;

    // 4. 2D Panoramic window vista clock + interior potted foliage wind sway (0 GC!)
    if (room) {
      const ext = room.exteriorRefs;
      const w = townState.weather;
      if (ext.vistaMat && ext.vistaMat.uniforms) {
        ext.vistaMat.uniforms.uTime.value = elapsedSec;
        ext.vistaMat.uniforms.uCloudPhase.value = skyCloudPhase;
      }

      if (!reducedMotion) {
        // Sway interior potted foliage briskly ONLY during breezy/windy weathers (0 CPU/GPU cost when calm!)
        const activePlantSway = w === "breeze" || w === "sakura_wind" || w === "thunder";
        if (ext.plantSwayBuckets.length > 0 && (activePlantSway || plantsNeedSwayReset)) {
          const leafAmp = activePlantSway ? (w === "breeze" ? 0.115 : w === "sakura_wind" ? 0.085 : 0.075) : 0;
          const leafFreq = w === "breeze" ? 3.4 : 2.6;
          for (let bi = 0; bi < ext.plantSwayBuckets.length; bi++) {
            const b = ext.plantSwayBuckets[bi];
            const items = b.items;
            for (let li = 0; li < items.length; li++) {
              const it = items[li];
              const sw = activePlantSway ? Math.sin(elapsedSec * leafFreq + it.phase) * leafAmp : 0;
              _pos.set(it.x, it.y, it.z);
              _swayEuler.set(it.rx + sw * 0.55, it.ry, it.rz + sw, "YXZ");
              _quat.setFromEuler(_swayEuler);
              _scale.set(it.s, it.s, it.s);
              _m4.compose(_pos, _quat, _scale);
              b.inst.setMatrixAt(li, _m4);
            }
            b.inst.instanceMatrix.needsUpdate = true;
          }
          if (activePlantSway) hasIdleShadowMotion = true;
          else shadowMapDirty = true;
          plantsNeedSwayReset = activePlantSway;
        }
      }
    }

    // 5. Holographic Territory Map hover & meeting glow
    if (room && room.holoRefs.group) {
      let meetingActive = false;
      for (const a of actors.values()) {
        if (a.zone === "guild_board" && !a.moving) { meetingActive = true; break; }
      }
      const hoveredStrat = hoveredPick?.pickType === "zone" && hoveredPick.zoneObj?.action === "territory_map";
      const nightBonus = townState.dayPhase === "dusk" || townState.dayPhase === "evening" || townState.dayPhase === "night" ? 0.45 : 0;
      const targetBoost = (hoveredStrat ? 1.0 : 0) + (meetingActive ? 0.52 : 0) + nightBonus;
      holoHoverBoost += (targetBoost - holoHoverBoost) * Math.min(1, dt * 5);

      if (!reducedMotion) {
        room.holoRefs.group.position.y = room.holoRefs.baseY + Math.sin(elapsedSec * 1.9) * 0.038;
        if (room.holoRefs.ring) room.holoRefs.ring.rotation.z = elapsedSec * 0.42;
      }
      const mats = room.holoRefs.mats;
      for (let i = 0; i < mats.length; i++) {
        const m = mats[i];
        const isCone = i === mats.length - 1;
        m.opacity = Math.min(0.95, (isCone ? 0.11 : 0.72) + holoHoverBoost * (isCone ? 0.09 : 0.14));
        if ("emissiveIntensity" in m) m.emissiveIntensity = 0.65 + holoHoverBoost * 0.42;
      }
    }

    // 6. Interactive Zone floor rings + Single Monitor Atlas staggered tick + Instanced Chair Swivel
    if (room) {
      for (const zh of room.zoneHighlights.values()) {
        if (zh.targetOpacity <= 0 && zh.mat.opacity <= 0.005) {
          if (zh.ring.visible || zh.mat.opacity !== 0) {
            zh.mat.opacity = 0;
            zh.ring.visible = false;
          }
          continue;
        }
        const tgt = zh.targetOpacity > 0 ? zh.targetOpacity * (0.86 + 0.14 * Math.sin(elapsedSec * 5)) : 0;
        zh.mat.opacity += (tgt - zh.mat.opacity) * Math.min(1, dt * 10);
        zh.ring.visible = zh.mat.opacity > 0.005;
      }

      // Staggered Monitor Atlas updates (~4Hz mobile perf / ~8Hz desktop, mipmaps disabled!)
      monitorAccum += dt;
      const wsList = room.workstations;
      const monitorInterval = isMobilePerf ? 0.25 : 0.125;
      if (monitorAccum >= monitorInterval && wsList.size > 0 && room.monitorAtlas) {
        monitorAccum = 0;
        const isNight = townState.dayPhase === "night" || townState.dayPhase === "evening" || cachedDarkUi;
        const tgtEm = isNight ? 0.88 : 0.45;
        room.monitorScreenMat.emissiveIntensity += (tgtEm - room.monitorScreenMat.emissiveIntensity) * 0.28;

        let idx = 0;
        let updated = 0;
        const maxPerTick = wsList.size > 6 ? 2 : 1;
        for (const ws of wsList.values()) {
          if (idx === monitorRoundRobinIdx || (maxPerTick === 2 && idx === (monitorRoundRobinIdx + 1) % wsList.size)) {
            room.monitorAtlas.drawSlot(ws.deskIdx, ws.screenTheme, elapsedSec, Boolean(ws.occupant), townState.townHour);
            updated++;
            if (updated >= maxPerTick) break;
          }
          idx++;
        }
        room.monitorAtlas.commit();
        monitorRoundRobinIdx = (monitorRoundRobinIdx + maxPerTick) % wsList.size;
      }

      // Dirty-only instanced chair swivel updates (zero GPU matrix upload in steady state!)
      let chairsDirty = false;
      const dc = room.dynChairs;
      for (const ws of wsList.values()) {
        const ch = ws.chair;
        if (!ch) continue;
        const delta = ch.targetOffsetYaw - ch.curOffsetYaw;
        if (ch.dirty || Math.abs(delta) > 0.001) {
          ch.curOffsetYaw += delta * Math.min(1, dt * 6);
          if (Math.abs(ch.targetOffsetYaw - ch.curOffsetYaw) <= 0.001) {
            ch.curOffsetYaw = ch.targetOffsetYaw;
            ch.dirty = false;
          }
          _pos.set(ch.x, 0.42, ch.z);
          _euler.set(0, ch.restYaw + ch.curOffsetYaw, 0);
          _quat.setFromEuler(_euler);
          _scale.set(1, 1, 1);
          _m4.compose(_pos, _quat, _scale);
          dc.inst.setMatrixAt(ch.idx, _m4);
          chairsDirty = true;
        }
      }
      if (chairsDirty && dc) {
        dc.inst.instanceMatrix.needsUpdate = true;
        shadowMapDirty = true;
      }
    }

    // 7. Expire stale bubbles & batch-measure any newly changed bubble dimensions ONCE before DOM writes
    for (const [aid, b] of bubblesByActor.entries()) {
      if (nowMs >= b.expiresAt) {
        bubblesByActor.delete(aid);
        const a = actors.get(aid);
        if (a?.dom) {
          a.dom.bubbleEl.style.opacity = "0";
          if (a.dom.bubbleVisible) {
            a.dom.bubbleVisible = false;
            a.dom.bubbleEl.style.visibility = "hidden";
          }
        }
      } else if (b.sizeDirty) {
        const a = actors.get(aid);
        if (a?.dom) {
          const ow = a.dom.bubbleEl.offsetWidth;
          const oh = a.dom.bubbleEl.offsetHeight;
          b.cachedW = ow > 0 ? ow : 224;
          b.cachedH = oh > 0 ? oh : 76;
          b.sizeDirty = false;
        }
      }
    }

    // 8. Update Articulated Colleagues, Shared Shadow InstancedMesh, Pathfinding, Residents & 3D Overlay Projection
    _bubbleAnchors.length = 0;
    const damp10 = Math.min(1, dt * 10);
    const damp8 = Math.min(1, dt * 8);
    let shadowIdx = 0;
    let actorShadowsDirty = false;
    if (room?.bedroomBeds) {
      for (const bed of room.bedroomBeds.values()) {
        bed.occupiedBy = null;
        bed.breath = 0;
      }
    }

    let activeAmbientRoamers = 0;
    let totalEmployees = 0;
    for (const a of actors.values()) {
      if (a.kind === "employee") {
        totalEmployees++;
        if (a.isAmbientRoaming && a.moving) activeAmbientRoamers++;
      }
    }
    const maxAmbientRoamers = Math.max(1, Math.ceil(totalEmployees * 0.35));

    for (const a of actors.values()) {
      const r = a.rig;
      a.animPhase += dt;
      if (a.activeEncounter && elapsedSec >= a.activeEncounterUntil) {
        a.activeEncounter = false;
      }

      // Hover / Selected / Pinned ring feedback (auto-culled & dirty-skipped when settled!)
      const isHovered = (hoveredPick?.pickType === "npc" || hoveredPick?.pickType === "resident") && hoveredPick.pickId === a.id;
      const isSelected = selectedNpcId === a.id || focusedNpcId === a.id;
      const isPinned = pinnedIds.has(a.id);
      const ringTgt = isSelected ? 0.85 : isHovered ? 0.68 : isPinned ? 0.42 : 0.0;
      if (ringTgt === 0 && r.hoverRingMat.opacity <= 0.005) {
        if (r.hoverRing.visible || r.hoverRingMat.opacity !== 0) {
          r.hoverRingMat.opacity = 0;
          r.hoverRing.visible = false;
        }
      } else {
        r.hoverRingMat.opacity += (ringTgt - r.hoverRingMat.opacity) * damp10;
        r.hoverRing.visible = r.hoverRingMat.opacity > 0.005;
      }

      // Natural periodic eye blink (every ~3.4s) & closed calm eyelids when sleeping/napping
      const resting = isScheduledResting(a);
      const assignedBed = resting ? getAssignedBed(a) : null;
      const canClaimBed = Boolean(assignedBed) && !a.moving && (!assignedBed.occupiedBy || assignedBed.occupiedBy === a.id);
      const sleepy = a.sleeping || a.activity === "sleeping_mode" || resting;
      if (sleepy) {
        r.eyesGroup.scale.y = canClaimBed ? 0.10 : 0.14;
      } else {
        const bp = (elapsedSec + a.blinkPhase) % 3.45;
        const blink = bp > 1.60 && bp < 1.73 ? 1 - 0.88 * Math.sin(((bp - 1.60) / 0.13) * Math.PI) : 1;
        r.eyesGroup.scale.y = blink;
      }

      // Autonomous zero-token Resident NPC patrols & contextual bubbles
      if (a.kind === "resident" && a.residentDef) {
        const def = a.residentDef;
        if (!a.moving && nowMs >= a.nextResidentActionAt) {
          if (isSelected) {
            a.nextResidentActionAt = nowMs + 6000;
          } else {
            const anchor = currentLayout.residentAnchors?.find((ra) => ra.residentId === def.id);
            const patrol = anchor?.patrolSlots?.length ? anchor.patrolSlots : [];
            if (patrol.length > 1) {
              let chosenSlotId = null;
              let chosenSlotObj = null;
              for (let step = 1; step <= patrol.length; step++) {
                const candIdx = (a.patrolIdx + step) % patrol.length;
                const candId = patrol[candIdx];
                const candObj = currentLayout.slots?.[candId];
                if (!candObj || candObj.zone === "bedroom" || String(candId).startsWith("bedroom_bed_")) continue;
                if (candId === a.slotId) continue;
                const occ = anchors.getSlotOccupants(candId);
                if (occ.length === 0 || candId === anchor?.slotId) {
                  a.patrolIdx = candIdx;
                  chosenSlotId = candId;
                  chosenSlotObj = candObj;
                  break;
                }
              }
              if (!chosenSlotObj) {
                const fallbackIdx = (a.patrolIdx + 1) % patrol.length;
                const fallbackId = patrol[fallbackIdx];
                const fallbackObj = currentLayout.slots?.[fallbackId];
                if (fallbackObj && fallbackObj.zone !== "bedroom" && !String(fallbackId).startsWith("bedroom_bed_")) {
                  a.patrolIdx = fallbackIdx;
                  chosenSlotId = fallbackId;
                  chosenSlotObj = fallbackObj;
                }
              }
              if (chosenSlotObj && chosenSlotId) {
                commandActorToZone(a, chosenSlotObj.zone, {
                  preferredSlotId: chosenSlotId,
                  activity: def.defaultActivity || "stroll",
                  run: false,
                });
              }
            } else {
              a.dir = a.dir === "down" ? "left" : a.dir === "left" ? "right" : "down";
            }
            a.nextResidentActionAt =
              def.id === "resident:tavern_keeper"
                ? nowMs + 20000 + Math.floor(Math.random() * 18000)
                : nowMs + 12000 + (a.seed % 9000);
          }
        }
        if (nowMs >= a.nextResidentBubbleAt && !bubblesByActor.has(a.id)) {
          const cat =
            townState.unreadChronicle && a.id === "resident:postman"
              ? "morning_paper"
              : isRainyWeather(townState.weather)
                ? "rain"
                : Math.random() < 0.45
                  ? "greeting"
                  : "idle";
          const text =
            pickResidentLine(a.id, cat, {
              townHour: townState.townHour,
              weather: townState.weather,
              seed: Math.floor(nowMs / 1000),
            }) || pickModernFallbackLine(a.id, Math.floor(nowMs / 1000) + a.seed);
          if (text) {
            pushBubble({ actorId: a.id, style: "speech", text, durationMs: 4200, priority: 1 }, nowMs);
          }
          const quietKeeper = residentMode === "auto" && countRealCitizens() >= 3 && a.id === "resident:tavern_keeper";
          a.nextResidentBubbleAt = nowMs + (quietKeeper ? 38000 : 19000) + (a.seed % 14000);
        }
      } else if (a.kind === "employee" && elapsedSec >= a.nextAmbientRoamAt && isAmbientRoamEligible(a)) {
        // Calm, staggered client-side ambient micro-roaming for idle awake employees
        if (tryStartAmbientRoam(a, elapsedSec, activeAmbientRoamers, maxAmbientRoamers)) {
          activeAmbientRoamers++;
        }
      }

      // Steaming mug visibility
      const showMug =
        a.kind === "employee" &&
        !sleepy &&
        (a.activity === "sit_coffee" || (a.zone === "tavern" && !a.moving));
      r.heldMug.visible = showMug;

      // Path movement or stationary articulated animation
      if (a.moving && a.pathIdx < a.path.length) {
        if (nowMs >= a.yieldUntilMs) {
          const wp = a.path[a.pathIdx];
          const dx = wp.x - a.wx;
          const dy = wp.y - a.wy;
          const dist = Math.hypot(dx, dy);
          const speed = a.running ? NPC_RUN_SPEED_PX : NPC_WALK_SPEED_PX;
          const step = speed * dt;

          if (dist <= step) {
            a.wx = wp.x;
            a.wy = wp.y;
            a.pathIdx++;
            if (a.pathIdx >= a.path.length) {
              a.moving = false;
              a.running = false;
              if (a.kind === "employee" && a.isAmbientRoaming) {
                a.isAmbientRoaming = false;
                a.nextAmbientRoamAt = elapsedSec + 18 + Math.random() * 26;
              }
              a.dir = a.reservation?.facing || a.dir;
              syncActorDeskOccupancy(a);
            }
          } else {
            a.wx += (dx / dist) * step;
            a.wy += (dy / dist) * step;
            a.dir = dirFromDelta(dx, dy, a.dir);
          }
        }
        const p3 = worldPxTo3D(a.wx, a.wy, currentLayout.tileSize);
        const moveDx = p3.x - r.root.position.x;
        const moveDz = p3.z - r.root.position.z;
        r.root.position.x = p3.x;
        r.root.position.z = p3.z;
        if (Math.hypot(moveDx, moveDz) > 0.0005) {
          a.yaw += shortestAngleDelta(a.yaw, Math.atan2(moveDx, moveDz)) * Math.min(1, dt * 12);
        }

        const freq = a.running ? 13.5 : 9.4;
        const stride = reducedMotion ? 0 : Math.sin(elapsedSec * freq + a.animPhase);
        const amp = a.running ? 0.72 : 0.54;
        r.pelvis.position.y += (0.52 + Math.abs(stride) * 0.036 - r.pelvis.position.y) * damp10;
        r.legL.rotation.x = stride * amp;
        r.legR.rotation.x = -stride * amp;
        r.armL.rotation.x = -stride * (amp * 0.82);
        r.armR.rotation.x = showMug ? -0.68 : stride * (amp * 0.82);
        r.armL.rotation.z = 0.06;
        r.armR.rotation.z = -0.06;
        r.torso.rotation.x += ((a.running ? 0.14 : 0.06) - r.torso.rotation.x) * damp10;
        r.head.rotation.y += (0 - r.head.rotation.y) * damp8;
        r.head.rotation.z += (0 - r.head.rotation.z) * damp8;
        anyActorDynamic = true;
      } else if (canClaimBed && assignedBed) {
        // Horizontal tucked-in sleeping/napping pose aligned with bed pillow & facing!
        if (!a.isLyingInBed || a.lyingBedId !== assignedBed.id) {
          a.isLyingInBed = true;
          a.lyingBedId = assignedBed.id;
          markShadowMapDirty();
        }
        a.lieBlend = reducedMotion ? 1.0 : Math.min(1.0, a.lieBlend + dt * 5.2);
        const lb = a.lieBlend;
        const easeLb = lb * lb * (3 - 2 * lb);
        if (lb < 0.999) {
          anyActorDynamic = true;
        } else if (!reducedMotion) {
          hasIdleShadowMotion = true;
        }
        r.root.position.x = lerp(r.root.position.x, assignedBed.bodyX, reducedMotion ? 1 : Math.min(1, dt * 11));
        r.root.position.z = lerp(r.root.position.z, assignedBed.bodyZ, reducedMotion ? 1 : Math.min(1, dt * 11));
        a.yaw += shortestAngleDelta(a.yaw, assignedBed.yaw) * (reducedMotion ? 1 : Math.min(1, dt * 12));

        const sBreath = reducedMotion ? 0 : Math.sin(elapsedSec * 1.35 + a.animPhase);
        r.pelvis.rotation.x = -Math.PI * 0.5 * easeLb;
        r.pelvis.position.y = lerp(0.52, 0.415 + sBreath * 0.008, easeLb);
        const sc = lerp(1.0, 0.84, easeLb);
        r.pelvis.scale.set(sc, sc, sc);
        r.torso.rotation.x = 0;
        r.torso.scale.y = 1 + sBreath * 0.018;
        r.head.rotation.x = 0.22 * easeLb;
        r.head.rotation.y = 0;
        r.head.rotation.z = assignedBed.dirSign * -0.13 * easeLb;
        r.armL.rotation.x = 0.06;
        r.armR.rotation.x = 0.06;
        r.armL.rotation.z = 0.10;
        r.armR.rotation.z = -0.10;
        r.legL.rotation.x = 0;
        r.legR.rotation.x = 0;
        const hideLegs = lb > 0.55;
        if (r.legL.visible === hideLegs) {
          r.legL.visible = !hideLegs;
          r.legR.visible = !hideLegs;
        }
        assignedBed.occupiedBy = a.id;
        assignedBed.breath = sBreath;
      } else {
        if (a.isLyingInBed) standActorUpFromBed(a, true);
        if (r.pelvis.rotation.x !== 0) r.pelvis.rotation.x = 0;
        if (r.pelvis.scale.x !== 1) r.pelvis.scale.set(1, 1, 1);
        if (!r.legL.visible) {
          r.legL.visible = true;
          r.legR.visible = true;
        }
        let targetYaw = facingToYaw(a.dir);
        if (a.activity === "talking_to_player") {
          targetYaw = Math.atan2(camera.position.x - r.root.position.x, camera.position.z - r.root.position.z);
        } else if (a.companionId && actors.has(a.companionId) && a.activity === "chat_pair") {
          const cp = actors.get(a.companionId).rig.root.position;
          targetYaw = Math.atan2(cp.x - r.root.position.x, cp.z - r.root.position.z);
        }
        const yawDelta = shortestAngleDelta(a.yaw, targetYaw);
        a.yaw += yawDelta * Math.min(1, dt * 7);

        const isSeated =
          Boolean(a.reservation?.seated) ||
          a.activity === "work_desk" ||
          a.activity === "sit_coffee" ||
          a.activity === "nap" ||
          (resting && !assignedBed);
        const breathFreq = sleepy ? 1.35 : 2.1;
        const breath = reducedMotion ? 0 : Math.sin(elapsedSec * breathFreq + a.animPhase);
        const waking = !reducedMotion && elapsedSec < a.wakeBounceUntilSec;
        const wakeT = waking ? 1.0 - (a.wakeBounceUntilSec - elapsedSec) / 0.58 : 0;
        const wakeHop = waking ? Math.sin(clamp(wakeT, 0, 1) * Math.PI) * 0.085 : 0;
        const pelvisY = isSeated ? 0.45 : 0.52;
        const targetPelvisY = pelvisY + breath * 0.008 + wakeHop;
        const targetLegX = isSeated ? -1.36 : 0;
        if (
          waking ||
          Math.abs(yawDelta) > 0.006 ||
          Math.abs(targetPelvisY - r.pelvis.position.y) > 0.008 ||
          Math.abs(targetLegX - r.legL.rotation.x) > 0.015 ||
          (!reducedMotion && (a.urgent || a.activity === "alert_help" || a.activity === "cheer_deliver"))
        ) {
          anyActorDynamic = true;
        } else if (!reducedMotion) {
          hasIdleShadowMotion = true;
        }
        r.pelvis.position.y += (targetPelvisY - r.pelvis.position.y) * damp10;
        r.torso.scale.y = 1 + breath * 0.015;

        r.legL.rotation.x += (targetLegX - r.legL.rotation.x) * damp10;
        r.legR.rotation.x += (targetLegX - r.legR.rotation.x) * damp10;

        if (a.urgent || a.activity === "alert_help") {
          const wave = reducedMotion ? 0 : Math.sin(elapsedSec * 12.0 + a.animPhase);
          r.pelvis.position.y += Math.abs(wave) * 0.04;
          r.armL.rotation.x += (-2.3 + wave * 0.28 - r.armL.rotation.x) * damp10;
          r.armR.rotation.x += (-2.3 - wave * 0.28 - r.armR.rotation.x) * damp10;
          r.armL.rotation.z += (0.28 - r.armL.rotation.z) * damp8;
          r.armR.rotation.z += (-0.28 - r.armR.rotation.z) * damp8;
          r.torso.rotation.x += (0 - r.torso.rotation.x) * damp8;
          r.head.rotation.y += (wave * 0.16 - r.head.rotation.y) * damp8;
          r.head.rotation.z += (0 - r.head.rotation.z) * damp8;
        } else if (waking && wakeT < 0.72) {
          // Cute brief wake-up stretch before returning to work/coffee!
          const stretch = Math.sin((wakeT / 0.72) * Math.PI);
          r.armL.rotation.x += (-1.55 * stretch - r.armL.rotation.x) * damp10;
          r.armR.rotation.x += (-1.55 * stretch - r.armR.rotation.x) * damp10;
          r.armL.rotation.z += (0.42 * stretch - r.armL.rotation.z) * damp10;
          r.armR.rotation.z += (-0.42 * stretch - r.armR.rotation.z) * damp10;
          r.torso.rotation.x += (-0.08 * stretch - r.torso.rotation.x) * damp10;
          r.head.rotation.x += (-0.10 * stretch - r.head.rotation.x) * damp10;
          r.head.rotation.z += (0 - r.head.rotation.z) * damp10;
        } else if (a.activity === "cheer_deliver") {
          const hop = reducedMotion ? 0 : Math.abs(Math.sin(elapsedSec * 9.5 + a.animPhase));
          r.pelvis.position.y += hop * 0.08;
          r.armL.rotation.x += (-2.55 - r.armL.rotation.x) * damp10;
          r.armR.rotation.x += (-2.55 - r.armR.rotation.x) * damp10;
          r.armL.rotation.z += (0.22 - r.armL.rotation.z) * damp8;
          r.armR.rotation.z += (-0.22 - r.armR.rotation.z) * damp8;
          r.torso.rotation.x += (-0.06 - r.torso.rotation.x) * damp8;
          r.head.rotation.z += (0 - r.head.rotation.z) * damp8;
        } else if (sleepy) {
          // Cozy seated dozing / nodding-off pose (overflow sofa/pouf nap or manual hibernation)
          const nod = reducedMotion ? 0 : Math.sin(elapsedSec * 1.15 + a.animPhase);
          const tilt = reducedMotion ? 0.06 : Math.sin(elapsedSec * 0.72 + a.animPhase) * 0.09 + 0.04;
          r.armL.rotation.x += (-0.24 - r.armL.rotation.x) * damp8;
          r.armR.rotation.x += (-0.24 - r.armR.rotation.x) * damp8;
          r.armL.rotation.z += (0.08 - r.armL.rotation.z) * damp8;
          r.armR.rotation.z += (-0.08 - r.armR.rotation.z) * damp8;
          r.torso.rotation.x += (0.15 + nod * 0.025 - r.torso.rotation.x) * damp8;
          r.head.rotation.x += (0.29 + nod * 0.09 - r.head.rotation.x) * damp8;
          r.head.rotation.y += (0.09 - r.head.rotation.y) * damp8;
          r.head.rotation.z += (tilt - r.head.rotation.z) * damp8;
        } else if (a.activity === "work_desk") {
          const t1 = reducedMotion ? 0 : Math.sin(elapsedSec * 13 + a.animPhase) * 0.14;
          const t2 = reducedMotion ? 0 : Math.cos(elapsedSec * 14.5 + a.animPhase) * 0.14;
          r.armL.rotation.x += (-1.04 + t1 - r.armL.rotation.x) * damp10;
          r.armR.rotation.x += (-1.04 + t2 - r.armR.rotation.x) * damp10;
          r.armL.rotation.z += (-0.18 - r.armL.rotation.z) * damp8;
          r.armR.rotation.z += (0.18 - r.armR.rotation.z) * damp8;
          r.torso.rotation.x += (0.09 - r.torso.rotation.x) * damp8;
          r.head.rotation.x += (0.08 - r.head.rotation.x) * damp8;
          r.head.rotation.y += (Math.sin(elapsedSec * 0.85 + a.animPhase) * 0.14 - r.head.rotation.y) * damp8;
          r.head.rotation.z += (0 - r.head.rotation.z) * damp8;
        } else if (a.activity === "read_memory") {
          const draw = reducedMotion ? 0 : Math.sin(elapsedSec * 4.8 + a.animPhase) * 0.22;
          r.armR.rotation.x += (-1.32 + draw - r.armR.rotation.x) * damp10;
          r.armR.rotation.z += (Math.cos(elapsedSec * 3.8 + a.animPhase) * 0.16 - r.armR.rotation.z) * damp10;
          r.armL.rotation.x += (-0.22 - r.armL.rotation.x) * damp8;
          r.torso.rotation.x += (0.03 - r.torso.rotation.x) * damp8;
          r.head.rotation.x += (0 - r.head.rotation.x) * damp8;
          r.head.rotation.z += (0 - r.head.rotation.z) * damp8;
        } else {
          // Warm conversational / idle pose with subtle head-glance (quieter late-night cadence for resident NPCs!)
          const talking = bubblesByActor.has(a.id);
          const quietRes = a.kind === "resident" && (townState.townHour >= 22.5 || townState.townHour < 7.5);
          const gest = reducedMotion ? 0 : (talking ? Math.sin(elapsedSec * 6.4 + a.animPhase) * 0.24 : breath * (quietRes ? 0.02 : 0.04));
          r.armL.rotation.x += ((talking ? -0.54 : -0.14) + gest - r.armL.rotation.x) * damp10;
          r.armR.rotation.x += ((showMug ? -0.78 : (talking ? -0.48 : -0.14)) - gest * 0.6 - r.armR.rotation.x) * damp10;
          r.armL.rotation.z += (0.10 - r.armL.rotation.z) * damp8;
          r.armR.rotation.z += (-0.10 - r.armR.rotation.z) * damp8;
          r.torso.rotation.x += ((quietRes ? 0.05 : 0.02) - r.torso.rotation.x) * damp8;
          r.head.rotation.x += ((quietRes ? 0.08 : 0) - r.head.rotation.x) * damp8;
          const glance = reducedMotion ? 0 : (talking ? Math.sin(elapsedSec * 4.0 + a.animPhase) * 0.16 : Math.sin(elapsedSec * (quietRes ? 0.35 : 0.65) + a.animPhase) * (quietRes ? 0.10 : 0.22));
          r.head.rotation.y += (glance - r.head.rotation.y) * Math.min(1, dt * 5);
          r.head.rotation.z += (0 - r.head.rotation.z) * damp8;
        }
      }
      r.root.rotation.y = a.yaw;

      // 3D -> 2D Viewport Projection for Bubbles, Real-Task [!], Zzz & Offscreen [!] Arrows (GPU translate3d, >=0.25px dirty skip!)
      if (a.isLyingInBed && assignedBed) {
        _projVec.set(assignedBed.pillowX, 0.90, assignedBed.bedCz).project(camera);
      } else {
        _projVec.set(r.root.position.x, 1.78, r.root.position.z).project(camera);
      }
      const behind = _projVec.z > 1;
      const sx = (_projVec.x * 0.5 + 0.5) * viewportW;
      const sy = (-_projVec.y * 0.5 + 0.5) * viewportH;
      const inView = !behind && sx > 14 && sx < viewportW - 14 && sy > 36 && sy < viewportH - 16;

      // Priority status badge: 1) REAL-TASK-ONLY red [!], 2) muted `Zzz` when resting/sleeping
      const activeBubble = bubblesByActor.get(a.id);
      const showZzz = !a.urgent && !activeBubble && sleepy && !a.moving;
      const dom = a.dom;
      const badgeEl = dom.badgeEl;
      const edgeEl = dom.edgeEl;

      if (a.urgent) {
        if (inView) {
          if (badgeEl.dataset.mode !== "urgent") {
            badgeEl.dataset.mode = "urgent";
            badgeEl.className = "vega-o3d-badge kind-urgent";
            badgeEl.textContent = "[!] 待处理";
          }
          if (!dom.badgeVisible) {
            dom.badgeVisible = true;
            badgeEl.style.display = "inline-flex";
          }
          const by = sy - 8;
          if (!(Math.abs(sx - dom.badgeX) < 0.25 && Math.abs(by - dom.badgeY) < 0.25)) {
            dom.badgeX = sx;
            dom.badgeY = by;
            badgeEl.style.transform = `translate3d(${sx.toFixed(1)}px,${by.toFixed(1)}px,0) translate(-50%,-100%)`;
          }
          if (dom.edgeVisible) {
            dom.edgeVisible = false;
            edgeEl.style.display = "none";
          }
        } else {
          if (dom.badgeVisible) {
            dom.badgeVisible = false;
            badgeEl.style.display = "none";
          }
          // Offscreen clickable directional [!] arrow clamped cleanly to viewport perimeter
          const cx = viewportW * 0.5;
          const cy = viewportH * 0.5;
          let dx = sx - cx;
          let dy = sy - cy;
          if (behind) { dx = -dx; dy = -dy; }
          const ang = Math.atan2(dy, dx);
          const padX = Math.max(58, Math.min(82, viewportW * 0.14));
          const padY = Math.max(30, Math.min(46, viewportH * 0.14));
          const halfW = Math.max(10, cx - padX);
          const halfH = Math.max(10, cy - padY);
          const cos = Math.cos(ang);
          const sin = Math.sin(ang);
          const tEdge = Math.min(
            Math.abs(cos) > 0.001 ? halfW / Math.abs(cos) : 1e6,
            Math.abs(sin) > 0.001 ? halfH / Math.abs(sin) : 1e6,
          );
          const ex = clamp(cx + cos * tEdge, padX, viewportW - padX);
          const ey = clamp(cy + sin * tEdge, padY, viewportH - padY);
          if (edgeEl.dataset.name !== a.name) {
            edgeEl.dataset.name = a.name;
            edgeEl.textContent = "";
            const chev = document.createElement("span");
            chev.className = "vega-o3d-edge-chevron";
            chev.textContent = "▶";
            const txt = document.createElement("span");
            txt.textContent = `[!] ${a.name}`;
            edgeEl.appendChild(chev);
            edgeEl.appendChild(txt);
            dom.edgeDeg = NaN;
          }
          const deg = (ang * 180) / Math.PI;
          if (!(Math.abs(deg - dom.edgeDeg) < 0.25)) {
            dom.edgeDeg = deg;
            edgeEl.firstChild.style.transform = `rotate(${deg.toFixed(1)}deg)`;
          }
          if (!dom.edgeVisible) {
            dom.edgeVisible = true;
            edgeEl.style.display = "inline-flex";
          }
          if (!(Math.abs(ex - dom.edgeX) < 0.25 && Math.abs(ey - dom.edgeY) < 0.25)) {
            dom.edgeX = ex;
            dom.edgeY = ey;
            edgeEl.style.transform = `translate3d(${ex.toFixed(1)}px,${ey.toFixed(1)}px,0) translate(-50%,-50%)`;
          }
        }
      } else if (showZzz && inView) {
        if (dom.edgeVisible) {
          dom.edgeVisible = false;
          edgeEl.style.display = "none";
        }
        if (badgeEl.dataset.mode !== "zzz") {
          badgeEl.dataset.mode = "zzz";
          badgeEl.className = "vega-o3d-badge kind-zzz";
          badgeEl.textContent = "Zzz";
        }
        if (!dom.badgeVisible) {
          dom.badgeVisible = true;
          badgeEl.style.display = "inline-flex";
        }
        const by = sy - 6;
        if (!(Math.abs(sx - dom.badgeX) < 0.25 && Math.abs(by - dom.badgeY) < 0.25)) {
          dom.badgeX = sx;
          dom.badgeY = by;
          badgeEl.style.transform = `translate3d(${sx.toFixed(1)}px,${by.toFixed(1)}px,0) translate(-50%,-100%)`;
        }
      } else {
        if (dom.badgeVisible) {
          dom.badgeVisible = false;
          badgeEl.style.display = "none";
        }
        if (dom.edgeVisible) {
          dom.edgeVisible = false;
          edgeEl.style.display = "none";
        }
      }

      if (activeBubble && inView) {
        if (!dom.bubbleVisible) {
          dom.bubbleVisible = true;
          dom.bubbleEl.style.visibility = "visible";
        }
        const badgeLift = a.urgent ? 38 : 10;
        const slotIdx = _bubbleAnchors.length;
        let anchorObj = _bubbleAnchorPool[slotIdx];
        if (!anchorObj) {
          anchorObj = { actor: null, x: 0, y: 0, w: 224, h: 76 };
          _bubbleAnchorPool.push(anchorObj);
        }
        anchorObj.actor = a;
        anchorObj.x = sx;
        anchorObj.y = sy - badgeLift;
        anchorObj.w = activeBubble.cachedW || 224;
        anchorObj.h = activeBubble.cachedH || 76;
        _bubbleAnchors.push(anchorObj);
      } else if (dom.bubbleVisible) {
        dom.bubbleVisible = false;
        dom.bubbleEl.style.visibility = "hidden";
      }

      if (!a.isLyingInBed && shadowIdx < MAX_ACTOR_SHADOWS) {
        const sxw = r.root.position.x;
        const szw = r.root.position.z;
        if (!(Math.abs(sxw - prevShadowX[shadowIdx]) <= 1e-4 && Math.abs(szw - prevShadowZ[shadowIdx]) <= 1e-4)) {
          prevShadowX[shadowIdx] = sxw;
          prevShadowZ[shadowIdx] = szw;
          _pos.set(sxw, 0.014, szw);
          _scale.set(1, 1, 1);
          _m4.compose(_pos, _shadowQuat, _scale);
          actorShadowInst.setMatrixAt(shadowIdx, _m4);
          actorShadowsDirty = true;
        }
        shadowIdx++;
      }
    }
    actorShadowInst.count = shadowIdx;
    actorShadowInst.visible = shadowIdx > 0;
    if (actorShadowsDirty && shadowIdx > 0) actorShadowInst.instanceMatrix.needsUpdate = true;
    if (actorShadowsDirty || shadowIdx !== prevActorShadowCount) {
      prevActorShadowCount = shadowIdx;
      shadowMapDirty = true;
    }

    // Update raised tucked-in breathing duvet InstancedMesh (0 draw calls & 0 GPU uploads when all beds empty!)
    if (room?.bedDuvetInst && room.bedroomBeds?.size > 0) {
      let occMask = 0;
      for (const bed of room.bedroomBeds.values()) {
        if (bed.occupiedBy) occMask |= 1 << bed.idx;
      }
      const maskChanged = occMask !== prevBedDuvetMask;
      if (maskChanged || (occMask !== 0 && !reducedMotion)) {
        for (const bed of room.bedroomBeds.values()) {
          if (bed.occupiedBy) {
            _pos.set(bed.duvetX, 0.258, bed.bedCz);
            _quat.identity();
            _scale.set(1, 1 + bed.breath * 0.055, 1);
            _m4.compose(_pos, _quat, _scale);
            room.bedDuvetInst.setMatrixAt(bed.idx, _m4);
          } else {
            room.bedDuvetInst.setMatrixAt(bed.idx, _zeroMat);
          }
        }
        room.bedDuvetInst.instanceMatrix.needsUpdate = true;
        room.bedDuvetInst.visible = occMask !== 0;
        if (maskChanged) {
          prevBedDuvetMask = occMask;
          shadowMapDirty = true;
        }
      }
    }

    // Pairwise screen-space anti-overlap for simultaneous multi-line speech bubbles
    // Note: `.vega-o3d-bubble` uses `transform: translate(-50%, -100%)`, so `(x, y)` is bottom-center.
    if (_bubbleAnchors.length > 0) {
      const GAP_X = 10;
      const GAP_Y = 10;
      const PAD_EDGE = 12;
      const HUD_TOP_CLEAR = viewportW <= 767 ? Math.max(58, viewportInsets.top + 8) : 58;
      const mobileBotClear =
        viewportW <= 767 && viewportInsets.bottom > 0 && viewportH - viewportInsets.bottom - 12 > HUD_TOP_CLEAR + 72
          ? viewportInsets.bottom + 12
          : 0;
      const HUD_BOT_CLEAR = Math.max(84, mobileBotClear);
      // Place lowest anchors first so upper bubbles stack cleanly above them
      _bubbleAnchors.sort((a, b) => (b.y - a.y) || (a.x - b.x));
      const overlapsAny = (candX, candY, candW, candH, count) => {
        for (let j = 0; j < count; j++) {
          const p = _bubbleAnchors[j];
          const horiz = Math.abs(candX - p.x) < (candW + p.w) * 0.5 + GAP_X;
          if (!horiz) continue;
          const vert = candY > p.y - p.h - GAP_Y && candY - candH < p.y + GAP_Y;
          if (vert) return p;
        }
        return null;
      };
      for (let i = 0; i < _bubbleAnchors.length; i++) {
        const cur = _bubbleAnchors[i];
        const halfW = cur.w * 0.5;
        const minX = PAD_EDGE + halfW;
        const maxX = Math.max(minX, viewportW - PAD_EDGE - halfW);
        const minY = HUD_TOP_CLEAR + cur.h;
        const maxY = Math.max(minY, viewportH - HUD_BOT_CLEAR);
        cur.x = clamp(cur.x, minX, maxX);
        cur.y = clamp(cur.y, minY, maxY);

        let guard = 0;
        let hit = overlapsAny(cur.x, cur.y, cur.w, cur.h, i);
        while (hit && guard++ < 12) {
          const liftY = hit.y - hit.h - GAP_Y;
          if (liftY >= minY) {
            cur.y = liftY;
          } else {
            // Vertical headroom reached top HUD — try shifting horizontally left or right beside blocker
            const leftX = hit.x - (hit.w + cur.w) * 0.5 - GAP_X;
            const rightX = hit.x + (hit.w + cur.w) * 0.5 + GAP_X;
            const preferLeft = cur.x <= hit.x || rightX > maxX;
            const firstX = preferLeft ? leftX : rightX;
            const secondX = preferLeft ? rightX : leftX;
            if (firstX >= minX && firstX <= maxX && !overlapsAny(firstX, cur.y, cur.w, cur.h, i)) {
              cur.x = firstX;
              break;
            }
            if (secondX >= minX && secondX <= maxX && !overlapsAny(secondX, cur.y, cur.w, cur.h, i)) {
              cur.x = secondX;
              break;
            }
            // Fall back to shifting left/right even if needing one more vertical pass
            if (firstX >= minX && firstX <= maxX) {
              cur.x = firstX;
            } else if (secondX >= minX && secondX <= maxX) {
              cur.x = secondX;
            } else {
              cur.y = minY;
              break;
            }
          }
          hit = overlapsAny(cur.x, cur.y, cur.w, cur.h, i);
        }
        cur.x = clamp(cur.x, minX, maxX);
        cur.y = clamp(cur.y, minY, maxY);
        const bDom = cur.actor.dom;
        // Skip compositor invalidation when projected position shifted by < 0.25px!
        if (!(Math.abs(cur.x - bDom.bubbleX) < 0.25 && Math.abs(cur.y - bDom.bubbleY) < 0.25)) {
          bDom.bubbleX = cur.x;
          bDom.bubbleY = cur.y;
          bDom.bubbleEl.style.transform = `translate3d(${cur.x.toFixed(1)}px,${cur.y.toFixed(1)}px,0) translate(-50%,-100%)`;
        }
      }
    }

    // 9. Update zero-GC instanced particles, drag guide & dirty-gated shadow map pass
    updateParticles(dt, nowMs);
    updateDragGuide();

    if (anyActorDynamic) {
      shadowMapDirty = true;
    } else if (!reducedMotion && hasIdleShadowMotion) {
      shadowIdleAccum += dt;
      if (shadowIdleAccum >= SHADOW_IDLE_INTERVAL_SEC) {
        shadowMapDirty = true;
      }
    }
    if (shadowMapDirty) {
      renderer.shadowMap.needsUpdate = true;
      shadowMapDirty = false;
      shadowIdleAccum = 0;
    }

    renderer.render(scene, camera);
    rafId = requestAnimationFrame(tick);
  }

  function startLoop() {
    if (running || destroyed || paused) return;
    running = true;
    lastFrameMs = 0;
    rafId = requestAnimationFrame(tick);
  }

  function stopLoop() {
    running = false;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  // ============================================================================
  // Navigation, Zoom, Resize & Lifecycle Events
  // ============================================================================

  function flyToNpc(employeeId) {
    const a = actors.get(employeeId);
    if (!a) return;
    const p = a.rig.root.position;
    // Slight +X offset leaves colleague framed cleanly beside desktop right-side chat drawer;
    // on mobile (<= 767px) the drawer is a bottom sheet, so skip the horizontal offset!
    const xOffset = viewportW <= 767 ? 0 : 0.65;
    const target = new THREE.Vector3(p.x + xOffset, 0.88, p.z + 0.10);
    const pos = new THREE.Vector3(p.x + 6.0, 6.9, p.z + 6.8);
    flyCameraTo(pos, target, 0.78);
  }

  function setViewportInsets(insets = { top: 0, right: 0, bottom: 0, left: 0 }) {
    if (destroyed) return;
    const src = insets && typeof insets === "object" ? insets : {};
    viewportInsets.top = Math.max(0, Number(src.top) || 0);
    viewportInsets.right = Math.max(0, Number(src.right) || 0);
    viewportInsets.bottom = Math.max(0, Number(src.bottom) || 0);
    viewportInsets.left = Math.max(0, Number(src.left) || 0);
    targetViewOffsetY = computeTargetViewOffsetY(viewportW, viewportH);
    if (reducedMotion || !running || paused) {
      curViewOffsetY = targetViewOffsetY;
      syncCameraViewOffset(viewportW, viewportH, true);
    }
  }

  function flyToZone(zone) {
    const zInfo = currentLayout.zones?.[zone];
    if (!zInfo) return;
    const c3 = floorGridTo3D(zInfo.centerX, zInfo.centerY);
    const target = new THREE.Vector3(c3.x, 0.86, c3.z);
    const pos = new THREE.Vector3(c3.x + 7.2, 8.4, c3.z + 7.8);
    flyCameraTo(pos, target, 0.80);
  }

  function flyToPreset(preset) {
    const pose = computePresetPose(preset);
    flyCameraTo(pose.pos, pose.target, 0.82);
  }

  function resetCamera(animate = false) {
    const pose = computePresetPose("overview");
    flyCameraTo(pose.pos, pose.target, animate ? 0.76 : 0);
  }

  function zoomBy(factor, opts = {}) {
    const f = Number(factor);
    if (!Number.isFinite(f) || f <= 0) return;
    const offset = camera.position.clone().sub(controls.target);
    const curDist = offset.length();
    const nextDist = clamp(curDist / f, controls.minDistance, controls.maxDistance);
    offset.setLength(nextDist);
    const nextPos = controls.target.clone().add(offset);
    flyCameraTo(nextPos, controls.target.clone(), opts?.animate === false ? 0 : 0.28);
  }

  function getCamera() {
    const grid = world3DToFloorGrid(controls.target.x, controls.target.z);
    const dist = camera.position.distanceTo(controls.target);
    const baseDist = DEFAULT_OVERVIEW_DIST;
    return {
      style: "3d",
      pos: [
        Number(camera.position.x.toFixed(4)),
        Number(camera.position.y.toFixed(4)),
        Number(camera.position.z.toFixed(4)),
      ],
      target: [
        Number(controls.target.x.toFixed(4)),
        Number(controls.target.y.toFixed(4)),
        Number(controls.target.z.toFixed(4)),
      ],
      x: grid.gx * currentLayout.tileSize,
      y: grid.gy * currentLayout.tileSize,
      scale: Number(clamp(baseDist / Math.max(1, dist), 0.5, 4.0).toFixed(3)),
    };
  }

  function restoreCamera(camState, opts = {}) {
    const shouldAnimate = opts?.animate !== false;
    const rawDur = Number(opts?.duration);
    const durationSec = !shouldAnimate
      ? 0
      : Number.isFinite(rawDur)
        ? (rawDur > 10 ? rawDur / 1000 : Math.max(0, rawDur))
        : 0.46;
    if (!camState || typeof camState !== "object" || (camState.style && camState.style !== "3d")) {
      resetCamera(shouldAnimate);
      return;
    }
    const p = camState.pos;
    const t = camState.target;
    if (
      !Array.isArray(p) || p.length < 3 ||
      !Array.isArray(t) || t.length < 3 ||
      !Number.isFinite(Number(p[0])) || !Number.isFinite(Number(p[1])) || !Number.isFinite(Number(p[2])) ||
      !Number.isFinite(Number(t[0])) || !Number.isFinite(Number(t[1])) || !Number.isFinite(Number(t[2]))
    ) {
      resetCamera(shouldAnimate);
      return;
    }
    const endPos = new THREE.Vector3(Number(p[0]), Number(p[1]), Number(p[2]));
    const endTarget = new THREE.Vector3(Number(t[0]), Number(t[1]), Number(t[2]));
    flyCameraTo(endPos, endTarget, durationSec);
  }

  function resize() {
    if (destroyed) return;
    const rect = host.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width || host.clientWidth || 640));
    const h = Math.max(1, Math.round(rect.height || host.clientHeight || 360));
    const wasPortrait = camera.aspect < 1.0;
    viewportW = w;
    viewportH = h;
    isMobilePerf = detectMobilePerf();
    renderer.setPixelRatio(getEffectivePixelRatio());
    const nextShadowSize = isMobilePerf ? 512 : 1024;
    if (sunLight.shadow.mapSize.x !== nextShadowSize) {
      sunLight.shadow.mapSize.set(nextShadowSize, nextShadowSize);
      if (sunLight.shadow.map) {
        try { sunLight.shadow.map.dispose(); } catch {}
        sunLight.shadow.map = null;
      }
    }
    renderer.setSize(w, h, false);
    applyResponsiveCameraOptics(w, h);
    if ((camera.aspect < 1.0) !== wasPortrait) {
      syncControlsLockState(false);
    }
    clampCameraPose(camera.position, controls.target, true);
    cachedCanvasRect = rect.width > 0 && rect.height > 0
      ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
      : null;
    canvasRectDirty = !cachedCanvasRect;
    markShadowMapDirty();
  }

  function onVisibilityChange() {
    if (destroyed) return;
    if (typeof document !== "undefined" && document.hidden) {
      activePointers.clear();
      maxPointersInGesture = 0;
      lastEmptyTapAt = 0;
      stopLoop();
      emitViewportSummaryNow();
    } else if (!paused) {
      markShadowMapDirty();
      startLoop();
      emitViewportSummaryNow();
    }
  }

  function onContextLost(e) {
    e.preventDefault();
    stopLoop();
  }
  function onContextRestored() {
    markShadowMapDirty();
    if (!destroyed && !paused) startLoop();
  }

  const reducedMotionQuery = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
  function onReducedMotionChange(e) {
    reducedMotion = Boolean(e?.matches);
    overlayEl.dataset.reducedMotion = reducedMotion ? "true" : "false";
    markShadowMapDirty();
  }
  overlayEl.dataset.reducedMotion = reducedMotion ? "true" : "false";
  overlayEl.dataset.paused = "false";

  let resizeObserver = null;
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => {
      if (!destroyed) resize();
    });
    resizeObserver.observe(host);
  }

  let themeObserver = null;
  if (typeof MutationObserver !== "undefined" && typeof document !== "undefined" && document.documentElement) {
    themeObserver = new MutationObserver(() => {
      cachedDarkUi = isInkDarkTheme();
      updateOverlayTone();
      sampleLightingTarget(townState.townHour, townState.weather, currentLayout.theme.colors, tgtLight, cachedDarkUi);
      applyExteriorSkyTint(tgtLight, currentLayout.exteriorView, townState.townHour, cachedDarkUi);
      applyLightingLerp(1.0);
      markShadowMapDirty();
      if (!paused && !destroyed && room) {
        renderer.shadowMap.needsUpdate = true;
        shadowMapDirty = false;
        try { renderer.render(scene, camera); } catch {}
      }
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  }

  function onCoarsePointerChange() {
    if (destroyed) return;
    syncTouchControlsMapping();
    resize();
  }

  renderer.domElement.addEventListener("pointermove", onPointerMove, { passive: true });
  renderer.domElement.addEventListener("pointerleave", onPointerLeave);
  renderer.domElement.addEventListener("pointerdown", onPointerDown);
  renderer.domElement.addEventListener("pointerup", onPointerUp);
  renderer.domElement.addEventListener("pointercancel", onPointerCancel);
  renderer.domElement.addEventListener("wheel", onWheelCancelTween, { passive: true });
  renderer.domElement.addEventListener("webglcontextlost", onContextLost);
  renderer.domElement.addEventListener("webglcontextrestored", onContextRestored);
  if (typeof window !== "undefined") {
    window.addEventListener("scroll", markCanvasRectDirty, { passive: true, capture: true });
    window.addEventListener("resize", markCanvasRectDirty, { passive: true });
    window.addEventListener("pointerup", onWindowPointerEnd, { passive: true });
    window.addEventListener("pointercancel", onWindowPointerEnd, { passive: true });
    window.addEventListener("blur", onWindowBlur);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  reducedMotionQuery?.addEventListener?.("change", onReducedMotionChange);
  coarsePointerQuery?.addEventListener?.("change", onCoarsePointerChange);

  function syncControlsLockState(haltMotion = false) {
    controls.enableRotate = !viewLocked && !stripMode;
    // On portrait (aspect < 1.0), keep pan unlocked even when viewLocked so locking angle never deadlocks a cropped screen
    controls.enablePan = !viewLocked || camera.aspect < 1.0;
    controls.enableZoom = !stripMode;
    if (haltMotion) {
      controls._sphericalDelta?.set?.(0, 0, 0);
      controls._panOffset?.set?.(0, 0, 0);
      if ("state" in controls) controls.state = 0;
      controlsMoving = false;
      controls.update();
      clampCameraPose(camera.position, controls.target, true);
    }
    if (!hoveredPick) {
      setCanvasCursor(controls.enablePan || controls.enableRotate ? "grab" : "default");
    }
  }

  function setViewLocked(locked) {
    const next = Boolean(locked);
    if (next === viewLocked) return;
    viewLocked = next;
    syncControlsLockState(next);
  }

  function isViewLocked() {
    return viewLocked;
  }

  // Boot initial room, residents & camera
  mountRoom(currentLayout);
  refreshWhiteboardStars();
  syncResidents();
  resize();
  resetCamera(false);
  syncControlsLockState(false);
  if (typeof document === "undefined" || !document.hidden) {
    startLoop();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    stopLoop();
    clearTimeout(viewportDebounceTimer);
    if (hoverThrottleTimer) {
      clearTimeout(hoverThrottleTimer);
      hoverThrottleTimer = 0;
    }
    for (const s of activeScripts) {
      for (const tid of s.timers) clearTimeout(tid);
    }
    activeScripts.length = 0;

    controls.removeEventListener("start", onControlsStart);
    controls.removeEventListener("end", onControlsEnd);
    renderer.domElement.removeEventListener("pointermove", onPointerMove);
    renderer.domElement.removeEventListener("pointerleave", onPointerLeave);
    renderer.domElement.removeEventListener("pointerdown", onPointerDown);
    renderer.domElement.removeEventListener("pointerup", onPointerUp);
    renderer.domElement.removeEventListener("pointercancel", onPointerCancel);
    renderer.domElement.removeEventListener("wheel", onWheelCancelTween);
    renderer.domElement.removeEventListener("webglcontextlost", onContextLost);
    renderer.domElement.removeEventListener("webglcontextrestored", onContextRestored);
    if (typeof window !== "undefined") {
      window.removeEventListener("scroll", markCanvasRectDirty, true);
      window.removeEventListener("resize", markCanvasRectDirty);
      window.removeEventListener("pointerup", onWindowPointerEnd);
      window.removeEventListener("pointercancel", onWindowPointerEnd);
      window.removeEventListener("blur", onWindowBlur);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    reducedMotionQuery?.removeEventListener?.("change", onReducedMotionChange);
    coarsePointerQuery?.removeEventListener?.("change", onCoarsePointerChange);
    activePointers.clear();
    maxPointersInGesture = 0;
    resizeObserver?.disconnect();
    themeObserver?.disconnect();

    for (const id of [...actors.keys()]) removeActor(id);
    anchors.clear();
    bubblesByActor.clear();

    if (room) {
      roomHostGroup.remove(room.root);
      room.bag.disposeAll();
      room = null;
    }
    trophyBag.disposeAll();
    persistentBag.disposeAll();
    try { envRT.dispose(); } catch {}
    try { controls.dispose(); } catch {}
    try { renderer.dispose(); } catch {}

    renderer.domElement.remove();
    overlayEl.remove();
    if (patchedHostPosition) host.style.position = prevPositionStyle;
  }

  // ============================================================================
  // Public OfficeEngineAPI (100% Contract Compliant)
  // ============================================================================

  return {
    get style() {
      return "3d";
    },
    applySnapshot,
    applyEvent,
    playEncounterScript,
    triggerBoardReactions,
    triggerFireworks,
    triggerConfetti,
    setLayout,
    getLayout() {
      return currentLayout;
    },
    flyToNpc,
    flyToZone,
    flyToPreset,
    resetCamera,
    restoreCamera,
    zoomBy,
    getCamera,
    setViewLocked,
    isViewLocked,
    setViewportInsets,
    setPinnedIds(ids) {
      pinnedIds.clear();
      if (ids) {
        for (const id of ids) pinnedIds.add(id);
      }
    },
    setSelectedNpcId(id) {
      const prevId = selectedNpcId;
      selectedNpcId = id || null;
      if (prevId && prevId !== selectedNpcId) {
        const prevActor = actors.get(prevId);
        if (prevActor && prevActor.kind === "employee" && prevActor.nextAmbientRoamAt <= elapsedSec) {
          prevActor.nextAmbientRoamAt = elapsedSec + 8 + Math.random() * 12;
        }
      }
      scheduleViewportSummary();
    },
    setFocusedNpcId(id) {
      const prevId = focusedNpcId;
      focusedNpcId = id || null;
      if (prevId && prevId !== focusedNpcId) {
        const prevActor = actors.get(prevId);
        if (prevActor && prevActor.kind === "employee" && prevActor.nextAmbientRoamAt <= elapsedSec) {
          prevActor.nextAmbientRoamAt = elapsedSec + 8 + Math.random() * 12;
        }
      }
      scheduleViewportSummary();
    },
    setShowResidents(visible) {
      showResidents = Boolean(visible);
      residentMode = showResidents ? (residentMode === "all" ? "all" : "auto") : "off";
      syncResidents();
      markShadowMapDirty();
    },
    setResidentMode(mode) {
      residentMode = normalizeResidentMode(mode, showResidents);
      showResidents = residentMode !== "off";
      syncResidents();
      markShadowMapDirty();
    },
    setStripMode(enabled) {
      const next = Boolean(enabled);
      if (next === stripMode) return;
      stripMode = next;
      targetViewOffsetY = computeTargetViewOffsetY(viewportW, viewportH);
      curViewOffsetY = targetViewOffsetY;
      syncCameraViewOffset(viewportW, viewportH, true);
      syncControlsLockState(false);
      resetCamera(false);
      emitViewportSummaryNow();
    },
    setDragAssignGuide(guide) {
      if (!guide) {
        dragAssignGuide = null;
        return;
      }
      let fromX = Number.isFinite(guide.fromX) ? worldPxTo3D(guide.fromX, guide.fromY ?? 0, currentLayout.tileSize).x : NaN;
      let fromZ = Number.isFinite(guide.fromY) ? worldPxTo3D(guide.fromX ?? 0, guide.fromY, currentLayout.tileSize).z : NaN;
      if (guide.employeeId && actors.has(guide.employeeId)) {
        const p = actors.get(guide.employeeId).rig.root.position;
        fromX = p.x;
        fromZ = p.z;
      }
      let toX = Number.isFinite(guide.toX) ? worldPxTo3D(guide.toX, guide.toY ?? 0, currentLayout.tileSize).x : NaN;
      let toZ = Number.isFinite(guide.toY) ? worldPxTo3D(guide.toX ?? 0, guide.toY, currentLayout.tileSize).z : NaN;
      if (Number.isFinite(guide.clientX) && Number.isFinite(guide.clientY)) {
        const rect = getCanvasRect();
        if (rect && rect.width > 0 && rect.height > 0) {
          _pointerNdc.x = ((guide.clientX - rect.left) / rect.width) * 2 - 1;
          _pointerNdc.y = -((guide.clientY - rect.top) / rect.height) * 2 + 1;
          _raycaster.setFromCamera(_pointerNdc, camera);
          if (_raycaster.ray.intersectPlane(_floorPlane, _floorHit)) {
            const annexMaxX = currentLayout.bedroom?.isAnnex && currentLayout.bedroom?.wingSide === "east"
              ? FLOOR_HALF_W + (currentLayout.bedroom.outerRect?.gw ?? currentLayout.bedroom.gw ?? 9) * 0.5
              : FLOOR_HALF_W;
            toX = clamp(_floorHit.x, -FLOOR_HALF_W, annexMaxX);
            toZ = clamp(_floorHit.z, -FLOOR_HALF_D, FLOOR_HALF_D);
          }
        }
      }
      if (Number.isFinite(fromX) && Number.isFinite(fromZ) && Number.isFinite(toX) && Number.isFinite(toZ)) {
        dragAssignGuide = { employeeId: guide.employeeId || null, fromX, fromZ, toX, toZ };
      }
    },
    clearDragAssignGuide() {
      dragAssignGuide = null;
    },
    setGroupName(name) {
      const next = typeof name === "string" ? name.trim() : "";
      if (next === townState.groupName) return;
      townState.groupName = next;
      refreshWhiteboardStars();
    },
    setCallbacks(nextCallbacks) {
      callbacks = nextCallbacks || {};
    },
    getViewportSummary,
    getState() {
      return {
        style: "3d",
        groupId: currentLayout.groupId,
        groupName: townState.groupName,
        layoutSeed: currentLayout.layoutSeed,
        archetypeId: currentLayout.archetypeId,
        themeId: currentLayout.themeId,
        outerPlacementMode: room?.outerPlacement?.mode || "interior",
        townHour: townState.townHour,
        townDay: townState.townDay,
        dayPhase: townState.dayPhase,
        weather: townState.weather,
        stripMode,
        viewLocked,
        showResidents,
        residentMode,
        npcCount: actors.size,
        trophyCount: trophies.length,
      };
    },
    resize,
    pause() {
      paused = true;
      overlayEl.dataset.paused = "true";
      activePointers.clear();
      maxPointersInGesture = 0;
      lastEmptyTapAt = 0;
      stopLoop();
      lastFrameMs = 0;
      townState.lastClockTickMs = 0;
      monitorAccum = 0;
      if (hoverThrottleTimer) {
        clearTimeout(hoverThrottleTimer);
        hoverThrottleTimer = 0;
      }
      emitViewportSummaryNow();
    },
    resume() {
      paused = false;
      overlayEl.dataset.paused = "false";
      lastFrameMs = 0;
      townState.lastClockTickMs = 0;
      monitorAccum = 0;
      cachedDarkUi = isInkDarkTheme();
      canvasRectDirty = true;
      updateOverlayTone();
      markShadowMapDirty();
      if (typeof document === "undefined" || !document.hidden) startLoop();
      emitViewportSummaryNow();
    },
    destroy,
  };
}
