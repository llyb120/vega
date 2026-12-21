// Pure Canvas 2D HiDPI Real-Time 2.5D 3/4 Manga Diorama Modern Office Engine for Vega (「一群一户」).
// Zero WebGL, zero external dependencies, 100% `OfficeEngineAPI` compliant.
//
// Layered 3/4 Front-Angled Manga Diorama Architecture (< 3ms/frame with 20 colleagues):
//   - Full-bleed 2048×1152 illustrated manga studio backdrop + exterior window vista (`office-outer-25d.js`)
//     with dynamic 5-phase lighting & 13-weather atmosphere overlays.
//   - Archetype-adaptive illustrated zone floor rugs + depth-sorted illustrated furniture/props
//     (`office-scene-25d.js`) placed directly in 0°-yaw, ~35°-pitch 3/4 world space.
//   - AI-drawn manga character walk-cycle & multi-action sprite sheets (`office-colleague-25d.js` +
//     `office-assets-25d.js`) with razor-sharp seated/bed occlusion via monotonic `(sortY, subLayer)` sort.
//   - ZERO per-frame `ctx.shadowBlur` and ZERO per-frame `createLinearGradient` / `createRadialGradient`!
//   - Pre-allocated zero-GC render/particle/scratch pools; DPR capped <= 2 desktop / <= 1.5 mobile.

import {
  OFFICE_ANNEX_BOUNDS,
  OFFICE_FLOOR_BOUNDS,
  OFFICE_THEMES,
  OFFICE_ZONE_LABELS,
  generateOfficeLayout,
  getInteractiveZoneAt,
  officeActionToBuildingAction,
} from "../../shared/office-layout";
import {
  TOWN_RESIDENTS,
  pickResidentLine as defaultPickResidentLine,
} from "../../shared/town-residents";
import { resolveTownAvatar as defaultResolveTownAvatar } from "./chibi-locomotion.js";
import {
  getOffice25DSceneLoadState,
  initOffice25DAssets,
  prioritizeOffice25DScene,
} from "./office-assets-25d.js";
import {
  assignDistinctCharacterSheets25D,
  drawColleague25D,
  drawLyingColleagueOnBed25D,
  resolveCharacterSheetId25D,
  resolveColleaguePalette25D,
} from "./office-colleague-25d.js";
import {
  CELL_H,
  CELL_W,
  CORE_FOCUS_RECT,
  DIORAMA_BOUNDS,
  ELEV_Y,
  ORIGIN_X,
  ORIGIN_Y,
  OUTER_RENDER_RECT,
  WORLD_H,
  WORLD_W,
  drawMangaBackdrop25D,
  drawMangaForegroundPass25D,
  gridToWorld25D,
  gridToWorld25DInto,
  worldToGrid25D,
} from "./office-outer-25d.js";
import { getOuterWallStyle, resolveOuterPlacement } from "./office-outer-plan.js";
import {
  collectMangaSceneProps25D,
  drawMangaProp25D,
  drawMangaZoneRugs25D,
  getDepthPerspectiveScale25D,
  getDeskPerspectiveOffsetX25D,
  getMangaBedAnchors25D,
  getMangaInteractivePropBounds25D,
  getMangaTrophyHitPoints25D,
} from "./office-scene-25d.js";
import { createAnchorReservationRegistry, createTownPathfinder } from "./town-pathfinding.js";
import { createMapCamera } from "./use-map-camera.js";

export {
  CELL_H,
  CELL_W,
  CORE_FOCUS_RECT,
  DIORAMA_BOUNDS,
  ELEV_Y,
  ORIGIN_X,
  ORIGIN_Y,
  OUTER_RENDER_RECT,
  WORLD_H,
  WORLD_W,
  gridToWorld25D,
  worldToGrid25D,
  WALK_MOVING_GRACE_SEC,
  WALK_MIN_SPEED_PX_SEC,
  WALK_CYCLE_RATE,
  RUN_CYCLE_RATE,
  FACING_AXIS_HYSTERESIS,
  FACING_MIN_DWELL_SEC,
  updateWalkingFacing25D,
  initWalkStartState25D,
  stepActorLocomotion25D,
};

// ============================================================================
// Constants, Weather & Modern Studio Metadata
// ============================================================================

const DAY_CYCLE_DEFAULT_MS = 86_400_000; // Real-world 24h wall-clock cycle default
const NPC_BASE_WALK_SPEED = 46; // canonical 16px-tile logical px/sec (~2.87 tiles/sec)
const NPC_RUN_SPEED = 76;
const WALK_MOVING_GRACE_SEC = 0.16; // 160ms moving-state grace across tiny dt ticks, corners & brief yields
const WALK_MIN_SPEED_PX_SEC = 4.0; // true velocity threshold (movedDist / max(dt, 1e-4))
const WALK_CYCLE_RATE = 9.1; // ~5.79 frames/sec matched cleanly to 46 px/sec walking speed
const RUN_CYCLE_RATE = 12.2; // ~7.77 frames/sec matched cleanly to 76 px/sec running speed
const FACING_AXIS_HYSTERESIS = 1.28; // 28% preference for current axis (zero 45° diagonal tie flip)
const FACING_MIN_DWELL_SEC = 0.16; // 160ms minimum facing dwell while walking (bypassed on ~180° reversal)
const FACING_SMOOTH_RATE = 10.0; // exponential heading filter (~100ms time constant)
const FACING_REVERSAL_DOT = -0.75; // cosine threshold for true ~180° path reversal
const VIEWPORT_DEBOUNCE_MS = 2000;

const MAX_PARTICLES = 320;
const PARTICLE_STRIDE = 8; // x, y, vx, vy, life, maxLife, size, kindColor
const MAX_STEAM = 32;
const STEAM_STRIDE = 8; // wx, wy, rise, life, maxLife, swayPhase, amp, r
const MAX_EXT_WEATHER = 128;
const EXT_WEATHER_STRIDE = 7; // u, v, speedU, speedV, size, phase, variant
const MAX_ACTOR_POOL = 96;

const TEXT_WIDTH_CACHE_MAX = 512;
const BUBBLE_WRAP_CACHE_MAX = 256;

const PK_PETAL = 2;
const PK_LEAF = 3;
const PK_SNOW = 4;
const PK_FOG = 5;
const PK_CONFETTI_0 = 10;

// Exact 13 locked `TownWeatherId` values
const SUPPORTED_WEATHERS = Object.freeze([
  "sparkle_sun",
  "sun",
  "partly_cloudy",
  "breeze",
  "cloudy",
  "overcast_mist",
  "drizzle",
  "rain",
  "thunder",
  "snow",
  "sakura_wind",
  "rainbow_clear",
  "storm_fog",
]);
const SUPPORTED_WEATHER_SET = new Set(SUPPORTED_WEATHERS);

function normalizeWeatherId(raw, fallback = "sun") {
  return typeof raw === "string" && SUPPORTED_WEATHER_SET.has(raw) ? raw : fallback;
}

const CONFETTI_COLORS = Object.freeze([
  "#f59e0b",
  "#3b82f6",
  "#ec4899",
  "#10b981",
  "#a855f7",
  "#fde047",
]);

const SKIN_HEX = Object.freeze({
  fair: "#fae2cf",
  peach: "#f5d5be",
  warm: "#ebc29e",
  tan: "#d59e72",
  deep: "#ad7450",
});

const ROLE_FALLBACK_SPEC = Object.freeze({
  coder:        { skin: "peach", hairStyle: "spiky",     hairColor: "#24283b", eyeStyle: "glasses",     coat: "hoodie",    hatKind: "",           legs: "pants"  },
  doctor:       { skin: "fair",  hairStyle: "ponytail",  hairColor: "#5c3627", eyeStyle: "",            coat: "labcoat",   hatKind: "nurse",      legs: "skirt", torsoDetail: "stethoscope" },
  chef:         { skin: "warm",  hairStyle: "short",     hairColor: "#36221a", eyeStyle: "",            coat: "chef",      hatKind: "chef",       legs: "pants", beardKind: "mustache" },
  artist:       { skin: "fair",  hairStyle: "wavy",      hairColor: "#9c3c2e", eyeStyle: "",            coat: "apron",     hatKind: "beret",      legs: "skirt"  },
  scientist:    { skin: "peach", hairStyle: "fluffy",    hairColor: "#483c6b", eyeStyle: "",            coat: "labcoat",   hatKind: "goggles",    legs: "pants"  },
  astronaut:    { skin: "warm",  hairStyle: "short",     hairColor: "#2d3748", eyeStyle: "",            coat: "spacesuit", hatKind: "astronaut",  legs: "pants"  },
  barista:      { skin: "peach", hairStyle: "bun",       hairColor: "#543224", eyeStyle: "",            coat: "cafe",      hatKind: "barista",    legs: "skirt"  },
  detective:    { skin: "peach", hairStyle: "sidepart",  hairColor: "#422e23", eyeStyle: "",            coat: "trench",    hatKind: "detective",  legs: "pants"  },
  musician:     { skin: "fair",  hairStyle: "twintails", hairColor: "#7c2d6e", eyeStyle: "",            coat: "jacket",    hatKind: "headphones", legs: "skirt"  },
  firefighter:  { skin: "warm",  hairStyle: "spiky",     hairColor: "#2b211c", eyeStyle: "",            coat: "fire",      hatKind: "fire",       legs: "pants"  },
  teacher:      { skin: "warm",  hairStyle: "bun",       hairColor: "#543425", eyeStyle: "goldglasses", coat: "vest",      hatKind: "",           legs: "skirt"  },
  gardener:     { skin: "tan",   hairStyle: "fluffy",    hairColor: "#5e3d24", eyeStyle: "",            coat: "overalls",  hatKind: "straw",      legs: "pants", beardKind: "beard" },
  photographer: { skin: "peach", hairStyle: "bob",       hairColor: "#25263d", eyeStyle: "",            coat: "jacket",    hatKind: "beret",      legs: "pants"  },
  courier:      { skin: "warm",  hairStyle: "spiky",     hairColor: "#2e221b", eyeStyle: "",            coat: "jacket",    hatKind: "courier",    legs: "pants"  },
  wizard:       { skin: "fair",  hairStyle: "wavy",      hairColor: "#5e4394", eyeStyle: "",            coat: "robe",      hatKind: "wizard",     legs: "skirt"  },
  athlete:      { skin: "deep",  hairStyle: "spiky",     hairColor: "#1d1a26", eyeStyle: "",            coat: "jersey",    hatKind: "headband",   legs: "shorts" },
  pilot:        { skin: "peach", hairStyle: "ponytail",  hairColor: "#38251e", eyeStyle: "shades",      coat: "pilot",     hatKind: "pilot",      legs: "pants"  },
  mechanic:     { skin: "tan",   hairStyle: "short",     hairColor: "#2d231e", eyeStyle: "",            coat: "overalls",  hatKind: "hardhat",    legs: "pants"  },
  baker:        { skin: "fair",  hairStyle: "twintails", hairColor: "#9c4d2e", eyeStyle: "",            coat: "apron",     hatKind: "bow",        legs: "skirt"  },
  ninja:        { skin: "peach", hairStyle: "spiky",     hairColor: "#1d1a2e", eyeStyle: "",            coat: "ninja",     hatKind: "ninja",      legs: "pants"  },
});

const ACTIVITY_LABELS_OFFICE = Object.freeze({
  idle: "正在工作室小憩",
  stroll: "在工作室走动活动",
  work_desk: "工位专注推进中",
  sit_coffee: "在茶水间喝手冲咖啡",
  nap: "正在午休小憩",
  sleep: "正在卧室安睡",
  sleeping_mode: "静音休息模式",
  carry_depart: "正前往目标工位",
  alert_help: "等待你的协助确认",
  cheer_deliver: "任务完成，开心庆祝中",
  chat_pair: "和同事轻松聊天中",
  inspect_board: "在任务看板查看进度",
  read_memory: "在白板前梳理思路",
  talking_to_player: "正专注与你私聊",
});

// Modern studio resident display names
const MODERN_RESIDENT_META = Object.freeze({
  "resident:tavern_keeper": {
    name: "驻店咖啡师·老麦",
    shortName: "老麦",
    title: "茶水间驻店咖啡师",
  },
  "resident:guild_maid": {
    name: "行政·星璃",
    shortName: "星璃",
    title: "工作室行政专员",
  },
  "resident:postman": {
    name: "内勤·阿羽",
    shortName: "阿羽",
    title: "工作室行政内勤",
  },
});

const OFFICE_FALLBACK_LINES = Object.freeze({
  greeting: [
    "早呀，刚磨好一壶耶加雪菲，要来一杯吗？",
    "今天窗外光线不错，干活心情都跟着敞亮了。",
    "上午好！楼下那只橘猫今天又在花坛晒太阳。",
  ],
  rain: [
    "外面下雨了，刚好泡杯热美式慢慢听雨。",
    "雨天最适合在茶水间聊聊天，出门记得带伞呀。",
    "窗上的雨线真治愈，中午要不要一起点热汤面？",
  ],
  morning_paper: [
    "今日工作室简报整理好啦，有空可以翻翻看。",
    "昨天的项目进展刚归档完，茶水间还温着热茶。",
  ],
  idle: [
    "中午纠结吃轻食沙拉还是番茄牛腩面……",
    "昨晚夜跑五公里，今天感觉精神满满！",
    "周末打算去公园晒晒太阳，顺便撸撸猫。",
    "冰拿铁还是热燕麦拿铁，每天下午的固定难题。",
    "刚给窗台绿植浇了水，新叶子冒出来好几片。",
  ],
});

function pickOfficeFallbackLine(category, seed = 0) {
  const pool = OFFICE_FALLBACK_LINES[category] || OFFICE_FALLBACK_LINES.idle;
  const idx = Math.abs(Math.trunc(seed)) % pool.length;
  return pool[idx];
}

// Locked 5-phase real-world boundaries:
// 05:30-08:29 dawn, 08:30-16:59 day, 17:00-19:29 dusk, 19:30-21:29 evening, 21:30-05:29 night
function dayPhaseForOfficeHour(townHour) {
  const h = ((Number(townHour) || 0) % 24 + 24) % 24;
  if (h >= 5.5 && h < 8.5) return "dawn";
  if (h >= 8.5 && h < 17.0) return "day";
  if (h >= 17.0 && h < 19.5) return "dusk";
  if (h >= 19.5 && h < 21.5) return "evening";
  return "night";
}

// ============================================================================
// Pure Math, Color & Offscreen Canvas Helpers
// ============================================================================

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smoothRamp(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

function nowMsSafe() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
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

function prefersReducedMotion() {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function detectMobilePerf() {
  if (typeof window === "undefined") return false;
  const coarse = typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
  const minDim = Math.min(window.innerWidth || 9999, window.innerHeight || 9999);
  return Boolean(coarse || minDim <= 500);
}

function isAppInkDark() {
  if (typeof document === "undefined") return false;
  return document.documentElement?.dataset?.theme === "ink-dark";
}

function createOffscreenCanvas(w, h) {
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.ceil(w));
    c.height = Math.max(1, Math.ceil(h));
    const g = c.getContext?.("2d");
    if (g) return { canvas: c, ctx: g };
  }
  return null;
}

const rgbArrCache = new Map();
function hexToRgbArr(hex, fallback = [235, 228, 215]) {
  if (typeof hex !== "string" || !/^#[0-9a-fA-F]{6}$/.test(hex)) return fallback;
  let cached = rgbArrCache.get(hex);
  if (cached) return cached;
  const n = parseInt(hex.slice(1), 16);
  cached = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  rgbArrCache.set(hex, cached);
  return cached;
}

function rgbStr(arr, alpha) {
  const r = clamp(Math.round(arr[0]), 0, 255);
  const g = clamp(Math.round(arr[1]), 0, 255);
  const b = clamp(Math.round(arr[2]), 0, 255);
  if (alpha === undefined) return `rgb(${r},${g},${b})`;
  return `rgba(${r},${g},${b},${clamp(alpha, 0, 1).toFixed(3)})`;
}

function hexAlpha(hex, alpha) {
  return rgbStr(hexToRgbArr(hex), alpha);
}

const shadeCache = new Map();
function shadeHex(hex, amount) {
  const key = `${hex}|${amount}`;
  let cached = shadeCache.get(key);
  if (cached) return cached;
  const arr = hexToRgbArr(hex, [140, 140, 150]);
  const target = amount < 0 ? 0 : 255;
  const k = Math.abs(amount);
  const r = clamp(Math.round(arr[0] + (target - arr[0]) * k), 0, 255);
  const g = clamp(Math.round(arr[1] + (target - arr[1]) * k), 0, 255);
  const b = clamp(Math.round(arr[2] + (target - arr[2]) * k), 0, 255);
  cached = "#" + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1);
  shadeCache.set(key, cached);
  return cached;
}

function mixRgbInPlace(dst, a, b, t) {
  dst[0] = a[0] + (b[0] - a[0]) * t;
  dst[1] = a[1] + (b[1] - a[1]) * t;
  dst[2] = a[2] + (b[2] - a[2]) * t;
  return dst;
}

function lerpRgbInPlace(dst, target, t) {
  dst[0] = lerp(dst[0], target[0], t);
  dst[1] = lerp(dst[1], target[1], t);
  dst[2] = lerp(dst[2], target[2], t);
}

function normalizeResidentMode(mode, showFlag) {
  if (mode === "auto" || mode === "all" || mode === "off") return mode;
  if (showFlag === false) return "off";
  return "auto";
}

function isRealTaskUrgent(data, fallbackTask = null, fallbackPriority = "autonomous") {
  const task = data?.task !== undefined ? data.task : fallbackTask;
  const priority = data?.priority ?? fallbackPriority;
  if (task && (task.needsAttention || task.status === "waiting" || task.status === "approval")) return true;
  if (priority === "task_attention") return true;
  if (priority === "side_quest") return false;
  return data?.activity === "alert_help";
}

function computeDeskTierCount(citizenCount) {
  const n = Number.isFinite(Number(citizenCount)) ? Math.max(1, Math.floor(Number(citizenCount))) : 4;
  return Math.max(4, Math.min(12, Math.ceil(n / 2) * 2));
}

function isRainyWeather(weather) {
  return weather === "drizzle" || weather === "rain" || weather === "thunder";
}

function dirFromDelta(dx, dy, fallback = "down") {
  if (Math.abs(dx) < 0.005 && Math.abs(dy) < 0.005) return fallback;
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? "right" : "left";
  return dy >= 0 ? "down" : "up";
}

function dirUnitX(dir) {
  return dir === "right" ? 1 : dir === "left" ? -1 : 0;
}

function dirUnitY(dir) {
  return dir === "down" ? 1 : dir === "up" ? -1 : 0;
}

// Legacy `face` tag retained cleanly for colleague sprite compatibility
function dirToCompatFace(dir) {
  if (dir === "up") return "NE";
  if (dir === "left") return "NW";
  if (dir === "right") return "SE";
  return "SW";
}

const WALK_LOOKAHEAD_SCRATCH = { x: 0, y: 0 };

function computePathLookahead25D(actor, lookaheadPx, out) {
  out.x = 0;
  out.y = 0;
  const path = actor?.path;
  if (!path || !path.length) return out;
  let cx = actor.x;
  let cy = actor.y;
  let rem = lookaheadPx;
  for (let i = actor.pathIdx || 0; i < path.length && rem > 0.01; i++) {
    const wp = path[i];
    if (!wp) break;
    const dx = wp.x - cx;
    const dy = wp.y - cy;
    const d = Math.hypot(dx, dy);
    if (d <= 1e-4) continue;
    if (d >= rem) {
      out.x += (dx / d) * rem;
      out.y += (dy / d) * rem;
      rem = 0;
    } else {
      out.x += dx;
      out.y += dy;
      rem -= d;
      cx = wp.x;
      cy = wp.y;
    }
  }
  return out;
}

/**
 * Smoothly updates an actor's walking facing direction (`actor.dir` & `actor.face`) using
 * a filtered heading vector `(smoothVx, smoothVy)`, 1.28x axis hysteresis, and 160ms minimum
 * facing dwell (bypassed on walk start or true ~180° path reversal). Zero heap allocations.
 */
function updateWalkingFacing25D(actor, dx, dy, dt, isStartingWalk = false) {
  if (!actor) return "down";
  const len = Math.hypot(dx, dy);
  if (len < 1e-5) return actor.dir || "down";

  const ux = dx / len;
  const uy = dy / len;
  const cur = actor.dir || "down";
  const dot = ux * dirUnitX(cur) + uy * dirUnitY(cur);
  const isReversal = !isStartingWalk && dot < FACING_REVERSAL_DOT;

  const prevVx = Number.isFinite(actor.smoothVx) ? actor.smoothVx : 0;
  const prevVy = Number.isFinite(actor.smoothVy) ? actor.smoothVy : 0;
  if (isStartingWalk || isReversal || (Math.abs(prevVx) < 1e-4 && Math.abs(prevVy) < 1e-4)) {
    actor.smoothVx = ux;
    actor.smoothVy = uy;
  } else {
    const alpha = 1 - Math.exp(-Math.max(dt, 0.001) * FACING_SMOOTH_RATE);
    actor.smoothVx = prevVx + (ux - prevVx) * alpha;
    actor.smoothVy = prevVy + (uy - prevVy) * alpha;
  }

  const svx = actor.smoothVx;
  const svy = actor.smoothVy;
  const ax = Math.abs(svx);
  const ay = Math.abs(svy);
  if (ax < 0.05 && ay < 0.05) return cur;

  let nextDir = cur;
  if (isStartingWalk) {
    // On walk start from rest, prefer horizontal slightly on exact 45° diagonals (crisp 3/4 side walk)
    if (ax >= ay * 0.95) nextDir = svx >= 0 ? "right" : "left";
    else nextDir = svy >= 0 ? "down" : "up";
  } else if (isReversal) {
    // Immediate clean reversal on ~180° turn-around
    if (ax >= ay) nextDir = svx >= 0 ? "right" : "left";
    else nextDir = svy >= 0 ? "down" : "up";
  } else if (cur === "left" || cur === "right") {
    if (ay > ax * FACING_AXIS_HYSTERESIS && ay > 0.15) {
      nextDir = svy >= 0 ? "down" : "up";
    } else if ((cur === "right" && svx < -0.22) || (cur === "left" && svx > 0.22)) {
      nextDir = svx >= 0 ? "right" : "left";
    }
  } else {
    if (ax > ay * FACING_AXIS_HYSTERESIS && ax > 0.15) {
      nextDir = svx >= 0 ? "right" : "left";
    } else if ((cur === "down" && svy < -0.22) || (cur === "up" && svy > 0.22)) {
      nextDir = svy >= 0 ? "down" : "up";
    }
  }

  if (nextDir !== cur) {
    if (isStartingWalk || isReversal || (actor.dirHoldTimer || 0) <= 0) {
      actor.dir = nextDir;
      actor.face = dirToCompatFace(nextDir);
      actor.dirHoldTimer = FACING_MIN_DWELL_SEC;
    }
  } else if (isStartingWalk) {
    actor.face = dirToCompatFace(cur);
    actor.dirHoldTimer = FACING_MIN_DWELL_SEC;
  }

  return actor.dir;
}

/**
 * Initializes locomotion state when a path is assigned so Frame 0 immediately faces the real
 * travel direction (when starting from rest) and never resets walkCycle or flickers mid-walk.
 */
function initWalkStartState25D(actor, wasMoving = false) {
  if (!actor) return;
  const hasPath = Boolean(actor.path && actor.path.length > 0 && (actor.pathIdx || 0) < actor.path.length);
  actor.moving = hasPath;
  if (!hasPath) {
    actor.isActuallyMoving = false;
    actor.movingGraceTimer = 0;
    actor.smoothVx = 0;
    actor.smoothVy = 0;
    return;
  }
  actor.isActuallyMoving = true;
  actor.movingGraceTimer = WALK_MOVING_GRACE_SEC;
  computePathLookahead25D(actor, 24, WALK_LOOKAHEAD_SCRATCH);
  if (Math.hypot(WALK_LOOKAHEAD_SCRATCH.x, WALK_LOOKAHEAD_SCRATCH.y) > 1e-4) {
    updateWalkingFacing25D(actor, WALK_LOOKAHEAD_SCRATCH.x, WALK_LOOKAHEAD_SCRATCH.y, 0.016, !wasMoving);
  }
}

/**
 * Advances one actor along its A* path for a simulation step `dt` with continuous corner
 * carryover, true-velocity `isActuallyMoving` detection, 160ms moving grace hold, monotonic
 * `walkCycle` progression, smoothed facing hysteresis, and continuous body lean.
 * Returns `true` strictly on the frame the actor completes final arrival. Zero allocations.
 */
function stepActorLocomotion25D(actor, dt, nowMs, ts = 16, anchors = null) {
  const safeDt = Math.max(dt || 0, 0);
  if (actor.dirHoldTimer > 0) {
    actor.dirHoldTimer = Math.max(0, actor.dirHoldTimer - safeDt);
  }

  if (actor.moving && (!actor.path || actor.pathIdx >= actor.path.length)) {
    actor.moving = false;
    actor.isActuallyMoving = false;
    actor.movingGraceTimer = 0;
    actor.running = false;
    actor.smoothVx = 0;
    actor.smoothVy = 0;
  }

  let arrivedFinal = false;

  if (actor.moving && actor.pathIdx < actor.path.length) {
    const yieldUntil = actor.yieldUntilMs || 0;
    if (nowMs >= yieldUntil) {
      const prevX = actor.x;
      const prevY = actor.y;
      const wasWalking = Boolean(actor.isActuallyMoving);
      const speed = actor.running ? NPC_RUN_SPEED : NPC_BASE_WALK_SPEED;
      let remaining = speed * safeDt;
      let stepsGuard = 0;

      while (remaining > 1e-5 && actor.pathIdx < actor.path.length && stepsGuard++ < 16) {
        const wp = actor.path[actor.pathIdx];
        if (!wp) {
          actor.pathIdx = actor.path.length;
          arrivedFinal = true;
          break;
        }
        const dx = wp.x - actor.x;
        const dy = wp.y - actor.y;
        const dist = Math.hypot(dx, dy);

        if (dist <= remaining) {
          actor.x = wp.x;
          actor.y = wp.y;
          remaining -= dist;
          actor.pathIdx++;
          const doorRank = anchors && typeof anchors.touchDoorway === "function"
            ? anchors.touchDoorway(actor.id, wp.tx, wp.ty, nowMs, 700)
            : 0;
          if (actor.pathIdx >= actor.path.length) {
            arrivedFinal = true;
            break;
          }
          if (doorRank > 0 && !actor.running) {
            actor.yieldUntilMs = nowMs + Math.min(500, doorRank * 220);
            break;
          }
        } else {
          actor.x += (dx / dist) * remaining;
          actor.y += (dy / dist) * remaining;
          remaining = 0;
        }
      }

      actor.gx = actor.x / ts;
      actor.gy = actor.y / ts;

      if (arrivedFinal) {
        actor.moving = false;
        actor.isActuallyMoving = false;
        actor.movingGraceTimer = 0;
        actor.running = false;
        actor.smoothVx = 0;
        actor.smoothVy = 0;
        actor.dirHoldTimer = 0;
        actor.dir = actor.reservation?.facing || actor.dir;
        actor.face = dirToCompatFace(actor.dir);
      } else {
        const netDx = actor.x - prevX;
        const netDy = actor.y - prevY;
        const movedDist = Math.hypot(netDx, netDy);
        const actualSpeed = movedDist / Math.max(safeDt, 1e-4);

        if (actualSpeed >= WALK_MIN_SPEED_PX_SEC) {
          actor.movingGraceTimer = WALK_MOVING_GRACE_SEC;
          actor.isActuallyMoving = true;
          actor.walkCycle = (actor.walkCycle || 0) + safeDt * (actor.running ? RUN_CYCLE_RATE : WALK_CYCLE_RATE);
          updateWalkingFacing25D(actor, netDx, netDy, safeDt, !wasWalking);
        } else {
          actor.movingGraceTimer = Math.max(0, (actor.movingGraceTimer || 0) - safeDt);
          actor.isActuallyMoving = actor.movingGraceTimer > 0;
        }
      }
    } else {
      // Yielding briefly at a crowded doorway: hold walking state across <= 160ms grace
      actor.movingGraceTimer = Math.max(0, (actor.movingGraceTimer || 0) - safeDt);
      actor.isActuallyMoving = actor.movingGraceTimer > 0;
    }
  } else {
    actor.isActuallyMoving = false;
    actor.movingGraceTimer = 0;
    actor.smoothVx = 0;
    actor.smoothVy = 0;
  }

  // Smooth continuous walking body lean (-1 left, +1 right, 0 up/down/idle) — zero pops on turns
  const targetLean = actor.isActuallyMoving
    ? (actor.dir === "left" ? -1 : actor.dir === "right" ? 1 : 0)
    : 0;
  const leanAlpha = 1 - Math.exp(-Math.max(safeDt, 0.001) * 12.0);
  const nextLean = lerp(Number.isFinite(actor.walkLean) ? actor.walkLean : 0, targetLean, leanAlpha);
  actor.walkLean = targetLean === 0 && Math.abs(nextLean) < 0.005 ? 0 : nextLean;

  return arrivedFinal;
}

function drawRoundedRectPath(g, x, y, w, h, radii) {
  let tl, tr, br, bl;
  if (Array.isArray(radii)) {
    tl = radii[0] || 0;
    tr = radii[1] ?? tl;
    br = radii[2] ?? tl;
    bl = radii[3] ?? tr;
  } else {
    tl = tr = br = bl = Number(radii) || 0;
  }
  const maxR = Math.min(Math.abs(w) * 0.5, Math.abs(h) * 0.5);
  tl = Math.min(tl, maxR);
  tr = Math.min(tr, maxR);
  br = Math.min(br, maxR);
  bl = Math.min(bl, maxR);
  g.beginPath();
  g.moveTo(x + tl, y);
  g.lineTo(x + w - tr, y);
  g.quadraticCurveTo(x + w, y, x + w, y + tr);
  g.lineTo(x + w, y + h - br);
  g.quadraticCurveTo(x + w, y + h, x + w - br, y + h);
  g.lineTo(x + bl, y + h);
  g.quadraticCurveTo(x, y + h, x, y + h - bl);
  g.lineTo(x, y + tl);
  g.quadraticCurveTo(x, y, x + tl, y);
  g.closePath();
}

// ============================================================================
// Pre-Baked Offscreen Light / Cone / Sunbeam / Mist Stamps (Built ONCE!)
// ============================================================================

function buildPrebakedStamps() {
  const makeRadialStamp = (size, stops) => {
    const off = createOffscreenCanvas(size, size);
    if (!off) return null;
    const { canvas, ctx: g } = off;
    const half = size * 0.5;
    const grad = g.createRadialGradient(half, half, size * 0.04, half, half, half);
    for (const [offset, col] of stops) grad.addColorStop(offset, col);
    g.fillStyle = grad;
    g.fillRect(0, 0, size, size);
    return canvas;
  };

  const makeEllipticalStamp = (w, h, stops) => {
    const off = createOffscreenCanvas(w, h);
    if (!off) return null;
    const { canvas, ctx: g } = off;
    g.save();
    g.translate(w * 0.5, h * 0.5);
    g.scale(1, h / w);
    const half = w * 0.5;
    const grad = g.createRadialGradient(0, 0, half * 0.06, 0, 0, half);
    for (const [offset, col] of stops) grad.addColorStop(offset, col);
    g.fillStyle = grad;
    g.fillRect(-half, -half, w, w);
    g.restore();
    return canvas;
  };

  const glowWarm = makeRadialStamp(128, [
    [0.0, "rgba(255, 204, 68, 1.0)"],
    [0.36, "rgba(255, 184, 48, 0.62)"],
    [0.70, "rgba(244, 154, 34, 0.22)"],
    [1.0, "rgba(234, 140, 22, 0.0)"],
  ]);

  const glowAmbientWarm = makeRadialStamp(256, [
    [0.0, "rgba(255, 206, 102, 1.0)"],
    [0.45, "rgba(246, 182, 78, 0.48)"],
    [0.78, "rgba(236, 158, 56, 0.15)"],
    [1.0, "rgba(228, 146, 48, 0.0)"],
  ]);

  const glowBlue = makeRadialStamp(128, [
    [0.0, "rgba(108, 178, 255, 1.0)"],
    [0.48, "rgba(68, 140, 246, 0.44)"],
    [1.0, "rgba(56, 122, 234, 0.0)"],
  ]);

  const glowViolet = makeRadialStamp(128, [
    [0.0, "rgba(154, 122, 250, 1.0)"],
    [0.5, "rgba(120, 64, 232, 0.40)"],
    [1.0, "rgba(112, 54, 222, 0.0)"],
  ]);

  let coneWarm = null;
  const coneOff = createOffscreenCanvas(144, 128);
  if (coneOff) {
    const { canvas, ctx: g } = coneOff;
    const grad = g.createLinearGradient(0, 0, 0, 128);
    grad.addColorStop(0.0, "rgba(255, 210, 68, 1.0)");
    grad.addColorStop(0.48, "rgba(252, 186, 46, 0.54)");
    grad.addColorStop(0.82, "rgba(244, 158, 28, 0.18)");
    grad.addColorStop(1.0, "rgba(236, 144, 22, 0.0)");
    g.fillStyle = grad;
    g.beginPath();
    g.moveTo(60, 0);
    g.lineTo(84, 0);
    g.lineTo(142, 128);
    g.lineTo(2, 128);
    g.closePath();
    g.fill();
    g.globalCompositeOperation = "destination-in";
    const hMask = g.createLinearGradient(0, 0, 144, 0);
    hMask.addColorStop(0.0, "rgba(0, 0, 0, 0.0)");
    hMask.addColorStop(0.20, "rgba(0, 0, 0, 0.52)");
    hMask.addColorStop(0.50, "rgba(0, 0, 0, 1.0)");
    hMask.addColorStop(0.80, "rgba(0, 0, 0, 0.52)");
    hMask.addColorStop(1.0, "rgba(0, 0, 0, 0.0)");
    g.fillStyle = hMask;
    g.fillRect(0, 0, 144, 128);
    g.globalCompositeOperation = "source-over";
    coneWarm = canvas;
  }

  let sunbeam = null;
  const sunOff = createOffscreenCanvas(64, 128);
  if (sunOff) {
    const { canvas, ctx: g } = sunOff;
    const grad = g.createLinearGradient(0, 0, 0, 128);
    grad.addColorStop(0.0, "rgba(255, 242, 206, 0.90)");
    grad.addColorStop(0.52, "rgba(252, 228, 178, 0.40)");
    grad.addColorStop(1.0, "rgba(248, 218, 162, 0.0)");
    g.fillStyle = grad;
    g.fillRect(0, 0, 64, 128);
    sunbeam = canvas;
  }

  let mistVeilBuilt = false;
  let mistVeilCache = null;
  let stormMistVeilBuilt = false;
  let stormMistVeilCache = null;

  const cloudShadow = makeEllipticalStamp(192, 96, [
    [0.0, "rgba(58, 78, 108, 0.20)"],
    [0.52, "rgba(68, 88, 118, 0.10)"],
    [1.0, "rgba(68, 88, 118, 0.0)"],
  ]);

  return {
    glowWarm,
    glowAmbientWarm,
    glowBlue,
    glowViolet,
    coneWarm,
    sunbeam,
    cloudShadow,
    get mistVeil() {
      if (!mistVeilBuilt) {
        mistVeilBuilt = true;
        mistVeilCache = makeEllipticalStamp(256, 96, [
          [0.0, "rgba(238, 244, 248, 0.72)"],
          [0.45, "rgba(226, 236, 242, 0.42)"],
          [0.78, "rgba(218, 228, 236, 0.14)"],
          [1.0, "rgba(214, 224, 234, 0.0)"],
        ]);
      }
      return mistVeilCache;
    },
    get stormMistVeil() {
      if (!stormMistVeilBuilt) {
        stormMistVeilBuilt = true;
        stormMistVeilCache = makeEllipticalStamp(256, 96, [
          [0.0, "rgba(176, 166, 204, 0.68)"],
          [0.46, "rgba(148, 138, 178, 0.38)"],
          [0.78, "rgba(128, 120, 158, 0.14)"],
          [1.0, "rgba(116, 110, 146, 0.0)"],
        ]);
      }
      return stormMistVeilCache;
    },
  };
}

let sharedCanvasDoc = null;
let sharedCreateElement = null;
let sharedOffscreenCtor = null;
let sharedPrebakedStamps = null;

function syncSharedCanvasEnv() {
  const doc = typeof document !== "undefined" ? document : null;
  const createEl = doc?.createElement || null;
  const off = typeof OffscreenCanvas !== "undefined" ? OffscreenCanvas : null;
  if (doc !== sharedCanvasDoc || createEl !== sharedCreateElement || off !== sharedOffscreenCtor) {
    sharedCanvasDoc = doc;
    sharedCreateElement = createEl;
    sharedOffscreenCtor = off;
    sharedPrebakedStamps = null;
  }
}

function getSharedPrebakedStamps() {
  syncSharedCanvasEnv();
  if (!sharedPrebakedStamps) {
    sharedPrebakedStamps = buildPrebakedStamps();
  }
  return sharedPrebakedStamps;
}

// ============================================================================
// Smooth 5-Phase Real-World Lighting Stops (Zero-GC Target Sampling)
// ============================================================================

const LIGHTING_STOPS = [
  {
    h: 0.0,
    skyTop: [18, 28, 58], skyBot: [46, 66, 108],
    treeA: [30, 48, 72], treeB: [46, 68, 96],
    floorTint: [96, 78, 86], floorTintA: 0.08,
    darkOverlay: [18, 24, 48], darkOverlayA: 0.24,
    sunColor: [148, 184, 255], sunAlpha: 0.0, sunSkew: 0.48,
    lampGlow: 1.0, pendantGlow: 1.0, screenGlow: 0.96,
    holoBoost: 1.38, bokehAlpha: 0.98, starAlpha: 0.96,
    nightFactor: 1.0, duskFactor: 0.0, interiorWarmLift: 0.92,
  },
  {
    h: 5.0,
    skyTop: [24, 34, 68], skyBot: [68, 72, 116],
    treeA: [36, 52, 74], treeB: [54, 72, 98],
    floorTint: [108, 88, 98], floorTintA: 0.08,
    darkOverlay: [20, 26, 50], darkOverlayA: 0.21,
    sunColor: [255, 206, 176], sunAlpha: 0.03, sunSkew: 0.30,
    lampGlow: 0.90, pendantGlow: 0.94, screenGlow: 0.86,
    holoBoost: 1.26, bokehAlpha: 0.78, starAlpha: 0.64,
    nightFactor: 0.84, duskFactor: 0.16, interiorWarmLift: 0.78,
  },
  {
    h: 6.8,
    skyTop: [132, 160, 214], skyBot: [252, 210, 178],
    treeA: [98, 138, 118], treeB: [140, 174, 138],
    floorTint: [255, 204, 166], floorTintA: 0.08,
    darkOverlay: [38, 28, 44], darkOverlayA: 0.05,
    sunColor: [255, 224, 188], sunAlpha: 0.25, sunSkew: 0.24,
    lampGlow: 0.32, pendantGlow: 0.42, screenGlow: 0.28,
    holoBoost: 0.92, bokehAlpha: 0.14, starAlpha: 0.08,
    nightFactor: 0.10, duskFactor: 0.28, interiorWarmLift: 0.20,
  },
  {
    h: 9.0,
    skyTop: [150, 204, 240], skyBot: [244, 243, 232],
    treeA: [114, 160, 124], treeB: [146, 184, 144],
    floorTint: [255, 250, 240], floorTintA: 0.0,
    darkOverlay: [18, 26, 48], darkOverlayA: 0.0,
    sunColor: [255, 247, 218], sunAlpha: 0.28, sunSkew: 0.34,
    lampGlow: 0.06, pendantGlow: 0.09, screenGlow: 0.14,
    holoBoost: 0.82, bokehAlpha: 0.0, starAlpha: 0.0,
    nightFactor: 0.0, duskFactor: 0.0, interiorWarmLift: 0.0,
  },
  {
    h: 14.8,
    skyTop: [186, 210, 232], skyBot: [252, 230, 194],
    treeA: [120, 152, 110], treeB: [162, 178, 126],
    floorTint: [255, 216, 160], floorTintA: 0.07,
    darkOverlay: [42, 28, 16], darkOverlayA: 0.015,
    sunColor: [255, 224, 168], sunAlpha: 0.33, sunSkew: 0.56,
    lampGlow: 0.14, pendantGlow: 0.20, screenGlow: 0.20,
    holoBoost: 0.88, bokehAlpha: 0.04, starAlpha: 0.0,
    nightFactor: 0.0, duskFactor: 0.08, interiorWarmLift: 0.06,
  },
  {
    h: 18.1,
    skyTop: [84, 68, 116], skyBot: [246, 154, 112],
    treeA: [64, 66, 82], treeB: [94, 82, 90],
    floorTint: [246, 148, 96], floorTintA: 0.13,
    darkOverlay: [36, 24, 44], darkOverlayA: 0.13,
    sunColor: [255, 176, 118], sunAlpha: 0.22, sunSkew: 0.72,
    lampGlow: 0.74, pendantGlow: 0.84, screenGlow: 0.62,
    holoBoost: 1.16, bokehAlpha: 0.58, starAlpha: 0.24,
    nightFactor: 0.22, duskFactor: 0.94, interiorWarmLift: 0.48,
  },
  {
    h: 20.3,
    skyTop: [30, 44, 86], skyBot: [112, 84, 122],
    treeA: [38, 52, 76], treeB: [58, 72, 98],
    floorTint: [158, 112, 86], floorTintA: 0.09,
    darkOverlay: [22, 24, 48], darkOverlayA: 0.18,
    sunColor: [188, 168, 224], sunAlpha: 0.03, sunSkew: 0.64,
    lampGlow: 0.94, pendantGlow: 0.98, screenGlow: 0.86,
    holoBoost: 1.30, bokehAlpha: 0.88, starAlpha: 0.68,
    nightFactor: 0.66, duskFactor: 0.42, interiorWarmLift: 0.82,
  },
  {
    h: 21.7,
    skyTop: [18, 28, 58], skyBot: [46, 66, 108],
    treeA: [30, 48, 72], treeB: [46, 68, 96],
    floorTint: [96, 78, 86], floorTintA: 0.08,
    darkOverlay: [18, 24, 48], darkOverlayA: 0.24,
    sunColor: [148, 184, 255], sunAlpha: 0.0, sunSkew: 0.48,
    lampGlow: 1.0, pendantGlow: 1.0, screenGlow: 0.96,
    holoBoost: 1.38, bokehAlpha: 0.98, starAlpha: 0.96,
    nightFactor: 1.0, duskFactor: 0.0, interiorWarmLift: 0.92,
  },
  {
    h: 24.0,
    skyTop: [18, 28, 58], skyBot: [46, 66, 108],
    treeA: [30, 48, 72], treeB: [46, 68, 96],
    floorTint: [96, 78, 86], floorTintA: 0.08,
    darkOverlay: [18, 24, 48], darkOverlayA: 0.24,
    sunColor: [148, 184, 255], sunAlpha: 0.0, sunSkew: 0.48,
    lampGlow: 1.0, pendantGlow: 1.0, screenGlow: 0.96,
    holoBoost: 1.38, bokehAlpha: 0.98, starAlpha: 0.96,
    nightFactor: 1.0, duskFactor: 0.0, interiorWarmLift: 0.92,
  },
];

const W_RGB_SPARKLE_TOP = [142, 206, 248];
const W_RGB_SPARKLE_BOT = [254, 246, 224];
const W_RGB_SPARKLE_SUN = [255, 244, 194];
const W_RGB_PARTLY_TOP = [138, 180, 218];
const W_RGB_PARTLY_BOT = [228, 234, 238];
const W_RGB_BREEZE_TOP = [136, 198, 238];
const W_RGB_BREEZE_BOT = [236, 244, 238];
const W_RGB_CLOUDY_TOP = [124, 144, 168];
const W_RGB_CLOUDY_BOT = [194, 204, 214];
const W_RGB_MIST_TOP = [150, 164, 180];
const W_RGB_MIST_BOT = [216, 224, 230];
const W_RGB_DRIZZLE_TOP = [108, 130, 156];
const W_RGB_DRIZZLE_BOT = [174, 188, 202];
const W_RGB_RAIN_TOP = [66, 90, 126];
const W_RGB_RAIN_BOT = [124, 148, 178];
const W_RGB_THUNDER_TOP = [48, 64, 96];
const W_RGB_THUNDER_BOT = [96, 114, 142];
const W_RGB_SNOW_TOP = [154, 180, 212];
const W_RGB_SNOW_BOT = [228, 236, 246];
const W_RGB_SAKURA_TOP = [166, 204, 242];
const W_RGB_SAKURA_BOT = [254, 230, 236];
const W_RGB_SAKURA_SUN = [255, 228, 224];
const W_RGB_RAINBOW_TOP = [124, 198, 244];
const W_RGB_RAINBOW_BOT = [244, 248, 242];
const W_RGB_STORM_TOP = [96, 92, 128];
const W_RGB_STORM_BOT = [160, 152, 184];
const W_RGB_WARM_FLOOR = [238, 184, 124];
const W_RGB_DAY_FALLBACK = [236, 230, 218];
const W_RGB_DUSK_FALLBACK = [78, 62, 88];
const W_RGB_NIGHT_FALLBACK = [18, 26, 48];
const W_RGB_INK_DARK = [20, 26, 40];
const W_RGB_DARK_TOP = [10, 15, 30];
const W_RGB_DARK_BOT = [8, 12, 24];
const W_RGB_LIGHT_TOP = [252, 252, 250];
const W_RGB_LIGHT_BOT = [188, 178, 162];
const SCRATCH_BG_MID = [0, 0, 0];

function createLightingState() {
  return {
    bgTop: [232, 236, 242],
    bgMid: [240, 234, 224],
    bgBot: [228, 219, 204],
    skyTop: [150, 204, 240],
    skyBot: [244, 243, 232],
    treeA: [114, 160, 124],
    treeB: [146, 184, 144],
    floorTint: [255, 250, 240],
    floorTintA: 0,
    darkOverlay: [18, 26, 48],
    darkOverlayA: 0,
    sunColor: [255, 247, 218],
    sunAlpha: 0.28,
    sunSkew: 0.34,
    lampGlow: 0.06,
    pendantGlow: 0.09,
    screenGlow: 0.14,
    holoBoost: 0.82,
    bokehAlpha: 0,
    starAlpha: 0,
    nightFactor: 0,
    duskFactor: 0,
    interiorWarmLift: 0,
  };
}

function sampleTargetLighting(townHour, weather, themeColors, inkDark, out) {
  const hr = ((Number(townHour) || 10) % 24 + 24) % 24;
  let a = LIGHTING_STOPS[0];
  let b = LIGHTING_STOPS[LIGHTING_STOPS.length - 1];
  for (let i = 0; i < LIGHTING_STOPS.length - 1; i++) {
    if (hr >= LIGHTING_STOPS[i].h && hr <= LIGHTING_STOPS[i + 1].h) {
      a = LIGHTING_STOPS[i];
      b = LIGHTING_STOPS[i + 1];
      break;
    }
  }
  const span = Math.max(0.001, b.h - a.h);
  const rawT = clamp((hr - a.h) / span, 0, 1);
  const s = rawT * rawT * (3 - 2 * rawT);

  for (let i = 0; i < 3; i++) {
    out.skyTop[i] = lerp(a.skyTop[i], b.skyTop[i], s);
    out.skyBot[i] = lerp(a.skyBot[i], b.skyBot[i], s);
    out.treeA[i] = lerp(a.treeA[i], b.treeA[i], s);
    out.treeB[i] = lerp(a.treeB[i], b.treeB[i], s);
    out.floorTint[i] = lerp(a.floorTint[i], b.floorTint[i], s);
    out.darkOverlay[i] = lerp(a.darkOverlay[i], b.darkOverlay[i], s);
    out.sunColor[i] = lerp(a.sunColor[i], b.sunColor[i], s);
  }
  out.floorTintA = lerp(a.floorTintA, b.floorTintA, s);
  out.darkOverlayA = lerp(a.darkOverlayA, b.darkOverlayA, s);
  out.sunAlpha = lerp(a.sunAlpha, b.sunAlpha, s);
  out.sunSkew = lerp(a.sunSkew, b.sunSkew, s);
  out.lampGlow = lerp(a.lampGlow, b.lampGlow, s);
  out.pendantGlow = lerp(a.pendantGlow, b.pendantGlow, s);
  out.screenGlow = lerp(a.screenGlow, b.screenGlow, s);
  out.holoBoost = lerp(a.holoBoost, b.holoBoost, s);
  out.bokehAlpha = lerp(a.bokehAlpha, b.bokehAlpha, s);
  out.starAlpha = lerp(a.starAlpha, b.starAlpha, s);
  out.nightFactor = lerp(a.nightFactor, b.nightFactor, s);
  out.duskFactor = lerp(a.duskFactor, b.duskFactor, s);
  out.interiorWarmLift = lerp(a.interiorWarmLift, b.interiorWarmLift, s);

  const dayWt = 1 - out.nightFactor * 0.72;

  switch (weather) {
    case "sparkle_sun":
      lerpRgbInPlace(out.skyTop, W_RGB_SPARKLE_TOP, 0.24 * dayWt);
      lerpRgbInPlace(out.skyBot, W_RGB_SPARKLE_BOT, 0.28 * dayWt);
      lerpRgbInPlace(out.sunColor, W_RGB_SPARKLE_SUN, 0.45 * dayWt);
      out.sunAlpha = Math.min(0.42, out.sunAlpha * 1.28);
      break;
    case "partly_cloudy":
      lerpRgbInPlace(out.skyTop, W_RGB_PARTLY_TOP, 0.20 * dayWt);
      lerpRgbInPlace(out.skyBot, W_RGB_PARTLY_BOT, 0.20 * dayWt);
      out.sunAlpha *= 0.84;
      out.starAlpha *= 0.72;
      break;
    case "breeze":
      lerpRgbInPlace(out.skyTop, W_RGB_BREEZE_TOP, 0.18 * dayWt);
      lerpRgbInPlace(out.skyBot, W_RGB_BREEZE_BOT, 0.18 * dayWt);
      out.sunAlpha *= 0.96;
      break;
    case "cloudy":
      lerpRgbInPlace(out.skyTop, W_RGB_CLOUDY_TOP, 0.42 * dayWt);
      lerpRgbInPlace(out.skyBot, W_RGB_CLOUDY_BOT, 0.42 * dayWt);
      out.sunAlpha *= 0.28;
      out.lampGlow = Math.min(1, out.lampGlow + 0.26);
      out.pendantGlow = Math.min(1, out.pendantGlow + 0.30);
      out.darkOverlayA = Math.min(0.30, out.darkOverlayA + 0.04);
      out.interiorWarmLift = Math.min(1, out.interiorWarmLift + 0.18);
      out.starAlpha *= 0.22;
      break;
    case "overcast_mist":
      lerpRgbInPlace(out.skyTop, W_RGB_MIST_TOP, 0.46 * dayWt);
      lerpRgbInPlace(out.skyBot, W_RGB_MIST_BOT, 0.50 * dayWt);
      out.sunAlpha *= 0.18;
      out.lampGlow = Math.min(1, out.lampGlow + 0.28);
      out.pendantGlow = Math.min(1, out.pendantGlow + 0.34);
      out.darkOverlayA = Math.min(0.29, out.darkOverlayA + 0.03);
      out.interiorWarmLift = Math.min(1, out.interiorWarmLift + 0.22);
      out.starAlpha *= 0.15;
      break;
    case "drizzle":
      lerpRgbInPlace(out.skyTop, W_RGB_DRIZZLE_TOP, 0.44 * dayWt);
      lerpRgbInPlace(out.skyBot, W_RGB_DRIZZLE_BOT, 0.42 * dayWt);
      out.sunAlpha *= 0.24;
      out.lampGlow = Math.min(1, out.lampGlow + 0.32);
      out.pendantGlow = Math.min(1, out.pendantGlow + 0.36);
      out.darkOverlayA = Math.min(0.31, out.darkOverlayA + 0.05);
      out.interiorWarmLift = Math.min(1, out.interiorWarmLift + 0.26);
      out.starAlpha *= 0.14;
      break;
    case "rain":
      lerpRgbInPlace(out.skyTop, W_RGB_RAIN_TOP, 0.54 * dayWt + 0.16);
      lerpRgbInPlace(out.skyBot, W_RGB_RAIN_BOT, 0.50 * dayWt + 0.12);
      lerpRgbInPlace(out.floorTint, W_RGB_WARM_FLOOR, 0.22);
      out.sunAlpha *= 0.10;
      out.lampGlow = Math.min(1, out.lampGlow + 0.48);
      out.pendantGlow = Math.min(1, out.pendantGlow + 0.54);
      out.screenGlow = Math.min(1, out.screenGlow + 0.28);
      out.darkOverlayA = Math.min(0.32, out.darkOverlayA + 0.07);
      out.interiorWarmLift = Math.min(1, out.interiorWarmLift + 0.42);
      out.starAlpha = 0;
      break;
    case "thunder":
      lerpRgbInPlace(out.skyTop, W_RGB_THUNDER_TOP, 0.62 * dayWt + 0.20);
      lerpRgbInPlace(out.skyBot, W_RGB_THUNDER_BOT, 0.58 * dayWt + 0.16);
      lerpRgbInPlace(out.floorTint, W_RGB_WARM_FLOOR, 0.26);
      out.sunAlpha *= 0.06;
      out.lampGlow = Math.min(1, out.lampGlow + 0.58);
      out.pendantGlow = Math.min(1, out.pendantGlow + 0.64);
      out.screenGlow = Math.min(1, out.screenGlow + 0.34);
      out.darkOverlayA = Math.min(0.34, out.darkOverlayA + 0.09);
      out.interiorWarmLift = Math.min(1, out.interiorWarmLift + 0.52);
      out.starAlpha = 0;
      break;
    case "snow":
      lerpRgbInPlace(out.skyTop, W_RGB_SNOW_TOP, 0.42 * dayWt);
      lerpRgbInPlace(out.skyBot, W_RGB_SNOW_BOT, 0.48 * dayWt);
      lerpRgbInPlace(out.floorTint, W_RGB_WARM_FLOOR, 0.38);
      out.floorTintA = Math.max(out.floorTintA, 0.06);
      out.sunAlpha *= 0.32;
      out.lampGlow = Math.min(1, out.lampGlow + 0.40);
      out.pendantGlow = Math.min(1, out.pendantGlow + 0.46);
      out.darkOverlayA = Math.min(0.28, out.darkOverlayA + 0.02);
      out.interiorWarmLift = Math.min(1, out.interiorWarmLift + 0.46);
      out.starAlpha *= 0.30;
      break;
    case "sakura_wind":
      lerpRgbInPlace(out.skyTop, W_RGB_SAKURA_TOP, 0.26 * dayWt);
      lerpRgbInPlace(out.skyBot, W_RGB_SAKURA_BOT, 0.42 * dayWt);
      lerpRgbInPlace(out.sunColor, W_RGB_SAKURA_SUN, 0.38 * dayWt);
      out.sunAlpha = Math.min(0.38, out.sunAlpha * 1.06);
      break;
    case "rainbow_clear":
      lerpRgbInPlace(out.skyTop, W_RGB_RAINBOW_TOP, 0.34 * dayWt);
      lerpRgbInPlace(out.skyBot, W_RGB_RAINBOW_BOT, 0.30 * dayWt);
      out.sunAlpha = Math.min(0.40, out.sunAlpha * 1.18);
      break;
    case "storm_fog":
      lerpRgbInPlace(out.skyTop, W_RGB_STORM_TOP, 0.56 * dayWt + 0.16);
      lerpRgbInPlace(out.skyBot, W_RGB_STORM_BOT, 0.54 * dayWt + 0.14);
      out.sunAlpha *= 0.10;
      out.lampGlow = Math.min(1, out.lampGlow + 0.50);
      out.pendantGlow = Math.min(1, out.pendantGlow + 0.54);
      out.screenGlow = Math.min(1, out.screenGlow + 0.26);
      out.darkOverlayA = Math.min(0.34, out.darkOverlayA + 0.09);
      out.interiorWarmLift = Math.min(1, out.interiorWarmLift + 0.40);
      out.starAlpha = 0;
      break;
    default:
      break;
  }

  if (inkDark && out.nightFactor < 0.55) {
    out.pendantGlow = Math.max(out.pendantGlow, 0.28);
    out.lampGlow = Math.max(out.lampGlow, 0.18);
    out.interiorWarmLift = Math.max(out.interiorWarmLift, 0.18);
  }

  const dayRgb = hexToRgbArr(themeColors?.backdropDay, W_RGB_DAY_FALLBACK);
  const duskRgb = hexToRgbArr(themeColors?.backdropDusk, W_RGB_DUSK_FALLBACK);
  const nightRgb = hexToRgbArr(themeColors?.backdropNight, W_RGB_NIGHT_FALLBACK);

  mixRgbInPlace(SCRATCH_BG_MID, dayRgb, duskRgb, out.duskFactor);
  mixRgbInPlace(SCRATCH_BG_MID, SCRATCH_BG_MID, nightRgb, out.nightFactor);

  if (inkDark && out.nightFactor < 0.72) {
    mixRgbInPlace(SCRATCH_BG_MID, SCRATCH_BG_MID, W_RGB_INK_DARK, 0.72 * (1 - out.nightFactor));
  }
  const darkBg = out.nightFactor > 0.38 || inkDark;
  mixRgbInPlace(out.bgTop, SCRATCH_BG_MID, darkBg ? W_RGB_DARK_TOP : W_RGB_LIGHT_TOP, darkBg ? 0.18 : 0.16);
  out.bgMid[0] = SCRATCH_BG_MID[0];
  out.bgMid[1] = SCRATCH_BG_MID[1];
  out.bgMid[2] = SCRATCH_BG_MID[2];
  mixRgbInPlace(out.bgBot, SCRATCH_BG_MID, darkBg ? W_RGB_DARK_BOT : W_RGB_LIGHT_BOT, darkBg ? 0.20 : 0.18);
  return out;
}

// ============================================================================
// Crisp Manga Emote Icons & Bubble Word Wrapper
// ============================================================================

function drawVectorEmote(ctx, emote, cx, cy, size = 12, simTime = 0) {
  const r = size * 0.5;
  ctx.save();
  ctx.translate(cx, cy);
  switch (emote) {
    case "heart": {
      const s = 1 + Math.sin(simTime * 7) * 0.08;
      ctx.scale(s, s);
      ctx.fillStyle = "#ef4444";
      ctx.beginPath();
      ctx.moveTo(0, r * 0.72);
      ctx.bezierCurveTo(-r * 1.15, r * 0.1, -r * 1.05, -r * 0.9, 0, -r * 0.25);
      ctx.bezierCurveTo(r * 1.05, -r * 0.9, r * 1.15, r * 0.1, 0, r * 0.72);
      ctx.fill();
      break;
    }
    case "alert": {
      ctx.fillStyle = "#ef4444";
      ctx.beginPath();
      ctx.arc(0, 0, r * 0.92, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      drawRoundedRectPath(ctx, -1.2, -r * 0.54, 2.4, r * 0.68, 1.1);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(0, r * 0.42, 1.35, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case "question": {
      ctx.strokeStyle = "#d97706";
      ctx.lineWidth = 1.9;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(0, -r * 0.22, r * 0.36, Math.PI * 1.05, Math.PI * 2.25);
      ctx.lineTo(0, r * 0.18);
      ctx.stroke();
      ctx.fillStyle = "#d97706";
      ctx.beginPath();
      ctx.arc(0, r * 0.55, 1.25, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case "idea": {
      ctx.fillStyle = "#fbbf24";
      ctx.beginPath();
      ctx.arc(0, -r * 0.18, r * 0.55, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#94a3b8";
      ctx.fillRect(-r * 0.26, r * 0.32, r * 0.52, r * 0.34);
      ctx.fillStyle = "#fef9c3";
      ctx.beginPath();
      ctx.arc(-r * 0.15, -r * 0.3, r * 0.18, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case "coffee": {
      ctx.fillStyle = "#8c5230";
      drawRoundedRectPath(ctx, -r * 0.58, -r * 0.22, r * 1.0, r * 0.88, 2);
      ctx.fill();
      ctx.strokeStyle = "#8c5230";
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(r * 0.44, r * 0.16, r * 0.26, -Math.PI * 0.5, Math.PI * 0.5);
      ctx.stroke();
      ctx.strokeStyle = "#d97706";
      ctx.lineWidth = 1.1;
      const sw = Math.sin(simTime * 5) * 1.1;
      ctx.beginPath();
      ctx.moveTo(-r * 0.22, -r * 0.38);
      ctx.quadraticCurveTo(-r * 0.22 + sw, -r * 0.65, -r * 0.22, -r * 0.86);
      ctx.moveTo(r * 0.14, -r * 0.38);
      ctx.quadraticCurveTo(r * 0.14 - sw, -r * 0.65, r * 0.14, -r * 0.86);
      ctx.stroke();
      break;
    }
    case "zzz": {
      ctx.fillStyle = "#6366f1";
      ctx.font = `700 ${Math.round(size * 0.85)}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("zZ", 0, 0.5);
      break;
    }
    case "fire": {
      ctx.fillStyle = "#f97316";
      ctx.beginPath();
      ctx.moveTo(0, -r * 0.9);
      ctx.quadraticCurveTo(r * 0.85, -r * 0.1, r * 0.52, r * 0.72);
      ctx.quadraticCurveTo(0, r * 0.95, -r * 0.52, r * 0.72);
      ctx.quadraticCurveTo(-r * 0.85, -r * 0.1, 0, -r * 0.9);
      ctx.fill();
      ctx.fillStyle = "#fde047";
      ctx.beginPath();
      ctx.arc(0, r * 0.25, r * 0.32, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case "music": {
      ctx.fillStyle = "#8b5cf6";
      ctx.fillRect(-r * 0.2, -r * 0.7, 1.8, r * 1.15);
      ctx.fillRect(r * 0.42, -r * 0.52, 1.8, r * 0.95);
      ctx.fillRect(-r * 0.2, -r * 0.7, r * 0.74, 2.2);
      ctx.beginPath();
      ctx.ellipse(-r * 0.32, r * 0.45, 2.4, 1.8, -0.3, 0, Math.PI * 2);
      ctx.ellipse(r * 0.3, r * 0.45, 2.4, 1.8, -0.3, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case "sweat": {
      ctx.fillStyle = "#38bdf8";
      ctx.beginPath();
      ctx.moveTo(0, -r * 0.82);
      ctx.quadraticCurveTo(r * 0.7, r * 0.15, 0, r * 0.78);
      ctx.quadraticCurveTo(-r * 0.7, r * 0.15, 0, -r * 0.82);
      ctx.fill();
      ctx.fillStyle = "#e0f2fe";
      ctx.beginPath();
      ctx.arc(-r * 0.16, r * 0.12, r * 0.16, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case "sparkle":
    default: {
      ctx.rotate(Math.sin(simTime * 3) * 0.2);
      ctx.fillStyle = "#f59e0b";
      ctx.beginPath();
      for (let i = 0; i < 8; i++) {
        const ang = (i * Math.PI) / 4;
        const rad = i % 2 === 0 ? r * 0.92 : r * 0.30;
        const px = Math.cos(ang) * rad;
        const py = Math.sin(ang) * rad;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      break;
    }
  }
  ctx.restore();
}

function wrapBubbleText(ctx, rawText, maxWidth, maxLines = 2, measureWidth = null) {
  const text = String(rawText || "").replace(/\s+/g, " ").trim();
  if (!text) return [];
  const lines = [];
  let cur = "";
  for (const ch of text) {
    const test = cur + ch;
    const tw = measureWidth ? measureWidth(test) : ctx.measureText(test).width;
    if (tw > maxWidth && cur.length > 0) {
      lines.push(cur);
      cur = ch === " " ? "" : ch;
      if (lines.length >= maxLines) {
        const last = lines[maxLines - 1];
        lines[maxLines - 1] = last.length > 1 ? last.slice(0, -1) + "…" : "…";
        return lines;
      }
    } else {
      cur = test;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

// ============================================================================
// Main Factory: `createOfficeEngine25D(canvas, options)`
// ============================================================================

export function createOfficeEngine25D(canvas, options = {}) {
  if (!canvas || typeof canvas.getContext !== "function") {
    throw new Error("createOfficeEngine25D requires a valid HTMLCanvasElement");
  }
  const ctx = canvas.getContext("2d", { alpha: false }) || canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Failed to acquire 2D rendering context");
  }

  const resolveTownAvatar = typeof options.resolveTownAvatar === "function"
    ? options.resolveTownAvatar
    : defaultResolveTownAvatar;
  const pickResidentLine = typeof options.pickResidentLine === "function"
    ? options.pickResidentLine
    : defaultPickResidentLine;
  const residentDefs = Array.isArray(options.residents) && options.residents.length
    ? options.residents
    : TOWN_RESIDENTS;

  let callbacks = options.callbacks || {};
  let stripMode = Boolean(options.stripMode);
  let residentMode = normalizeResidentMode(options.residentMode, options.showResidents);
  let showResidents = residentMode !== "off";

  let layout = options.layout
    || generateOfficeLayout(
      options.groupId || "default-group",
      options.layoutSeed ?? 0,
      options.citizenCount ?? 4,
    );

  // Module-shared pre-baked radial/cone/mist stamps (zero per-frame gradient allocations)
  const stamps = getSharedPrebakedStamps();

  // Bounded `ctx.measureText` width & wrapped-bubble caches
  const textWidthCache = new Map();
  const bubbleWrapCache = new Map();

  function measureTextWidthCached(text) {
    const s = String(text || "");
    if (!s) return 0;
    const key = `${ctx.font}|${s}`;
    const cached = textWidthCache.get(key);
    if (cached !== undefined) return cached;
    const w = ctx.measureText(s).width;
    if (textWidthCache.size >= TEXT_WIDTH_CACHE_MAX) {
      let drop = TEXT_WIDTH_CACHE_MAX >> 2;
      for (const k of textWidthCache.keys()) {
        textWidthCache.delete(k);
        if (--drop <= 0) break;
      }
    }
    textWidthCache.set(key, w);
    return w;
  }

  function wrapBubbleTextCached(rawText, maxWidth, maxLines = 2) {
    const key = `${ctx.font}|${maxWidth}|${maxLines}|${rawText}`;
    const cached = bubbleWrapCache.get(key);
    if (cached !== undefined) return cached;
    const lines = wrapBubbleText(ctx, rawText, maxWidth, maxLines, measureTextWidthCached);
    if (bubbleWrapCache.size >= BUBBLE_WRAP_CACHE_MAX) {
      let drop = BUBBLE_WRAP_CACHE_MAX >> 2;
      for (const k of bubbleWrapCache.keys()) {
        bubbleWrapCache.delete(k);
        if (--drop <= 0) break;
      }
    }
    bubbleWrapCache.set(key, lines);
    return lines;
  }

  let cachedInkDark = isAppInkDark();
  let needsAssetRepaint = false;

  // Derived layout geometry & navigation
  let pathfinder = null;
  let anchors = null;
  let outerPlacement = resolveOuterPlacement(layout);
  let outerWallStyle = getOuterWallStyle(outerPlacement);
  let interactivePropBounds = [];
  const bedById = new Map();
  const residentAnchorById = new Map();
  const residentHomeSlotIds = new Set();

  // World & simulation state
  const townState = {
    groupId: layout.groupId || options.groupId || "default-group",
    groupName: typeof options.groupName === "string" ? options.groupName.trim() : "",
    townHour: 10.2,
    townDay: 1,
    dayPhase: "day",
    scheduledRest: "none",
    dayCycleMs: DAY_CYCLE_DEFAULT_MS,
    weather: "sparkle_sun",
    vividness: "vivid",
    activeEvent: null,
    unreadChronicle: false,
    lastClockTickMs: 0,
    timeOverrideHour: null,
  };

  // Smooth lighting state + target scratch
  const lit = createLightingState();
  const litTarget = createLightingState();
  let lightingInitialized = false;

  // Actors, bubbles, trophies, selection, hover, drag guide
  const actors = new Map();
  const pinnedIds = new Set();
  const bubblesByActor = new Map();
  const activeScripts = [];
  const chairAngles = new Map();
  let trophies = [];
  let selectedNpcId = null;
  let focusedNpcId = null;
  let hoveredHit = null;
  let dragAssignGuide = null;
  let lastPointerLocal = { x: -9999, y: -9999, clientX: -9999, clientY: -9999 };
  const trophyScreenHits = [];
  const edgePointerHits = [];

  // Zero-GC Typed-Array Particle Pools
  const particles = new Float32Array(MAX_PARTICLES * PARTICLE_STRIDE);
  let particleCursor = 0;

  const steamPool = new Float32Array(MAX_STEAM * STEAM_STRIDE);
  let steamCursor = 0;
  let brewBoostTimer = 5.0;

  const extWeatherPool = new Float32Array(MAX_EXT_WEATHER * EXT_WEATHER_STRIDE);
  for (let i = 0; i < MAX_EXT_WEATHER; i++) {
    const b = i * EXT_WEATHER_STRIDE;
    const h1 = ((i * 2654435761) >>> 0) / 4294967295;
    const h2 = (((i + 37) * 2246822519) >>> 0) / 4294967295;
    const h3 = (((i + 91) * 3266489917) >>> 0) / 4294967295;
    extWeatherPool[b] = h1;
    extWeatherPool[b + 1] = h2;
    extWeatherPool[b + 2] = 0.72 + h3 * 0.56;
    extWeatherPool[b + 3] = 0.75 + ((i * 17) % 11) * 0.048;
    extWeatherPool[b + 4] = 0.75 + (i % 4) * 0.34;
    extWeatherPool[b + 5] = h3 * Math.PI * 2;
    extWeatherPool[b + 6] = i % 3;
  }

  let lightningFlash = 0;
  let lightningAge = 1;
  let lightningDuration = 0.13;
  let lightningPeak = 0;
  let nextLightningAt = 0;
  let fireworksUntil = 0;
  let nextFireworkAt = 0;

  // Zero-GC Depth-Sort Queues & Render Scratches
  const scenePropsScratch = [];
  const actorDrawPool = Array.from({ length: MAX_ACTOR_POOL }, () => ({
    kind: "actor",
    sortY: 0,
    subLayer: 2,
    wx: 0,
    wy: 0,
    minX: 0,
    maxX: 0,
    minY: 0,
    maxY: 0,
    actor: null,
    bed: null,
  }));
  const combinedDrawList = [];
  const occupiedSlotsScratch = new Set();
  const occupyingActorByBedId = new Map();
  const trophyWorldHitsScratch = [];

  const placedRectsScratch = [];
  const bubbleCandidatesScratch = [];
  const sortedActorsScratch = [];
  const ptScratchA = { x: 0, y: 0 };
  const ptScratchB = { x: 0, y: 0 };
  const ptScratchC = { x: 0, y: 0 };
  const ptScratchD = { x: 0, y: 0 };

  const colleagueEnvScratch = {
    baseX: 0,
    baseY: 0,
    wx: 0,
    wy: 0,
    dir: "down",
    seatKind: "stand",
    isMoving: false,
    inTransit: false,
    walkLean: 0,
    activity: "idle",
    simTime: 0,
    walkCycle: 0,
    typingPhase: 0,
    reducedMotion: false,
    lit: null,
    darkUi: false,
    isSelected: false,
    isHovered: false,
    isPinned: false,
    isScheduledDoze: false,
    drawFloatingZzz: null,
    scale: 1,
    zoom: 1,
    nightFactor: 0,
    suppressProceduralFallback: false,
  };

  const bedSleeperEnvScratch = {
    headX: 0,
    headY: 0,
    shoulderX: 0,
    shoulderY: 0,
    bedX: 0,
    bedY: 0,
    bedW: 0,
    bedH: 0,
    breath: 0,
    lit: null,
    darkUi: false,
    lampOn: false,
    simTime: 0,
    scale: 1,
    drawFloatingZzz: null,
    suppressProceduralFallback: false,
  };

  const sceneStateScratch = {
    simTime: 0,
    nowMs: 0,
    lit,
    weather: "sparkle_sun",
    townHour: 10.2,
    dayPhase: "day",
    groupName: "",
    darkUi: false,
    reducedMotion: false,
    stripMode: false,
    lightningFlash: 0,
    placement: outerPlacement,
    wallStyle: outerWallStyle,
    visMinX: -Infinity,
    visMaxX: Infinity,
    visMinY: -Infinity,
    visMaxY: Infinity,
    camScale: 1,
    dpr: 1,
    hoveredHit: null,
    selectedNpcId: null,
    focusedNpcId: null,
    occupiedSlots: occupiedSlotsScratch,
    occupyingActorByBedId,
    chairAngles,
    trophies,
    trophyWorldHits: trophyWorldHitsScratch,
    hasBedroomSleeper: false,
    lampEmissiveScale: 0,
    bedroomLampScale: 0,
    stamps,
    extWeatherPool,
    steamPool,
  };

  // Viewport / RAF / lifecycle state
  let isMobilePerf = detectMobilePerf();
  const getMaxDpr = () => (isMobilePerf || stripMode ? 1.5 : 2);
  let dpr = Math.min(getMaxDpr(), (typeof window !== "undefined" && window.devicePixelRatio) || 1);
  let viewportInsets = { top: 0, right: 0, bottom: 0, left: 0 };
  let isCameraDragging = false;
  let canvasCssW = 0;
  let canvasCssH = 0;
  let visMinX = -Infinity;
  let visMaxX = Infinity;
  let visMinY = -Infinity;
  let visMaxY = Infinity;
  let hasMeasuredLayout = false;
  let lastStablePortrait = null;
  let rafId = 0;
  let frameTimerId = 0;
  let running = false;
  let paused = false;
  let destroyed = false;
  let simTime = 0;
  let lastFrameMs = 0;
  let reducedMotion = prefersReducedMotion();
  let viewportDebounceTimer = 0;
  let lastViewportSummaryKey = "";
  let stripUserInteractedAt = 0;

  // Browser asset readiness & curtain reveal state (Node stays immediately ready!)
  const isBrowserAssetMode = typeof Image !== "undefined";
  const activeCharIdsScratch = [];
  const activeCharIdSetScratch = new Set();
  const activeTintedCharIdsScratch = [];
  const activeTintedCharIdSetScratch = new Set();
  const revealedSceneKeys = new Set();
  const revealedWithEmployeesKeys = new Set();
  let hasAppliedSnapshot = false;
  let activeSceneKey = "";
  let sceneReady = !isBrowserAssetMode;
  let revealAlpha = sceneReady ? 1 : 0;
  let revealStartMs = 0;
  let lastAssetLoadState = {
    ready: sceneReady,
    loaded: 0,
    total: 0,
    pct: sceneReady ? 100 : 0,
    timedOut: false,
  };
  let lastEmittedLoadKey = "";
  let unsubscribeAssets = null;

  function resolveLayoutVistaId(lay) {
    return lay?.theme?.vista || lay?.theme?.exteriorView || lay?.exteriorView || "city";
  }

  function emitAssetLoadState(state, force = false) {
    lastAssetLoadState = state;
    const cb = callbacks.onAssetLoadState || options.onAssetLoadState;
    if (typeof cb !== "function") return;
    const key = `${state.ready ? 1 : 0}|${state.loaded}|${state.total}|${state.pct}|${state.timedOut ? 1 : 0}`;
    if (!force && key === lastEmittedLoadKey) return;
    lastEmittedLoadKey = key;
    try {
      cb({
        ready: Boolean(state.ready),
        loaded: state.loaded,
        total: state.total,
        pct: state.pct,
        timedOut: Boolean(state.timedOut),
      });
    } catch {
      // Never allow UI callback errors to break engine render loop.
    }
  }

  function collectActiveCharIdsForAssets() {
    activeCharIdsScratch.length = 0;
    activeCharIdSetScratch.clear();
    activeTintedCharIdsScratch.length = 0;
    activeTintedCharIdSetScratch.clear();
    let employeeCount = 0;
    for (const a of actors.values()) {
      const isEmp = a.kind === "employee";
      if (isEmp) employeeCount++;
      const cid = a.sheetId || resolveCharacterSheetId25D(a);
      if (cid) {
        if (!activeCharIdSetScratch.has(cid)) {
          activeCharIdSetScratch.add(cid);
          activeCharIdsScratch.push(cid);
        }
        if (isEmp && !cid.startsWith("resident_") && !activeTintedCharIdSetScratch.has(cid)) {
          activeTintedCharIdSetScratch.add(cid);
          activeTintedCharIdsScratch.push(cid);
        }
      }
    }
    if (employeeCount === 0 && !hasAppliedSnapshot && Array.isArray(options.initialEmployees) && options.initialEmployees.length > 0) {
      const proxies = [];
      for (let i = 0; i < options.initialEmployees.length; i++) {
        const emp = options.initialEmployees[i];
        const empId = emp?.employeeId || emp?.id;
        if (!empId) continue;
        const app = resolveActorAppearance(emp.avatar, empId, null);
        proxies.push({
          id: empId,
          kind: "employee",
          avatar: emp.avatar || "",
          roleId: app.roleId,
          gender: app.gender,
          seed: hashStr(empId),
        });
      }
      if (proxies.length > 0) {
        assignDistinctCharacterSheets25D(proxies);
        for (let i = 0; i < proxies.length; i++) {
          const cid = resolveCharacterSheetId25D(proxies[i]);
          if (cid) {
            if (!activeCharIdSetScratch.has(cid)) {
              activeCharIdSetScratch.add(cid);
              activeCharIdsScratch.push(cid);
            }
            if (!cid.startsWith("resident_") && !activeTintedCharIdSetScratch.has(cid)) {
              activeTintedCharIdSetScratch.add(cid);
              activeTintedCharIdsScratch.push(cid);
            }
          }
        }
      }
    }
    return activeCharIdsScratch;
  }

  function syncSceneAssetPriority({ prioritize = true, forceEmit = false, allowRelockForInitialEmployees = false } = {}) {
    if (!isBrowserAssetMode) {
      sceneReady = true;
      revealAlpha = 1;
      emitAssetLoadState({ ready: true, loaded: 0, total: 0, pct: 100, timedOut: false }, forceEmit);
      return lastAssetLoadState;
    }

    const themeId = layout?.themeId || "nordic";
    const vistaId = resolveLayoutVistaId(layout);
    const charIds = collectActiveCharIdsForAssets();
    const tintedCharIds = activeTintedCharIdsScratch;
    const hasEmployees = countRealCitizens() > 0;
    if (prioritize && typeof prioritizeOffice25DScene === "function") {
      prioritizeOffice25DScene({ themeId, vistaId, charIds, tintedCharIds });
    }

    const loadState = typeof getOffice25DSceneLoadState === "function"
      ? getOffice25DSceneLoadState({ themeId, vistaId, charIds, tintedCharIds })
      : { ready: true, loaded: 0, total: 0, pct: 100, timedOut: false };

    const nextKey = `${themeId}|${vistaId}`;
    if (allowRelockForInitialEmployees && hasEmployees && !revealedWithEmployeesKeys.has(nextKey) && !loadState.ready) {
      revealedSceneKeys.delete(nextKey);
      sceneReady = false;
      revealAlpha = 0;
      revealStartMs = 0;
    }

    if (nextKey !== activeSceneKey) {
      activeSceneKey = nextKey;
      const alreadyRevealed = hasEmployees
        ? revealedWithEmployeesKeys.has(nextKey)
        : revealedSceneKeys.has(nextKey);
      if (loadState.ready || alreadyRevealed) {
        sceneReady = true;
        revealedSceneKeys.add(nextKey);
        if (hasEmployees) revealedWithEmployeesKeys.add(nextKey);
        revealAlpha = 1;
        revealStartMs = 0;
      } else {
        sceneReady = false;
        revealAlpha = 0;
        revealStartMs = 0;
      }
    } else if (!sceneReady && loadState.ready) {
      sceneReady = true;
      revealedSceneKeys.add(nextKey);
      if (hasEmployees) revealedWithEmployeesKeys.add(nextKey);
      if (reducedMotion) {
        revealAlpha = 1;
        revealStartMs = 0;
      } else {
        revealAlpha = 0;
        revealStartMs = nowMsSafe();
      }
    } else if (sceneReady && hasEmployees && loadState.ready) {
      revealedWithEmployeesKeys.add(nextKey);
    }

    const effectiveState = sceneReady && !loadState.ready
      ? { ...loadState, ready: true, pct: 100 }
      : loadState;
    emitAssetLoadState(effectiveState, forceEmit);
    return effectiveState;
  }

  // ============================================================================
  // Camera Setup (`createMapCamera` on 2048×1152 3/4 Manga Diorama Space)
  // ============================================================================

  function isMobileInteractiveViewport(rect = null) {
    if (stripMode) return true;
    if (isMobilePerf) return true;
    const w = rect?.width || canvasCssW || (typeof window !== "undefined" ? window.innerWidth : 0) || 1280;
    const h = rect?.height || canvasCssH || (typeof window !== "undefined" ? window.innerHeight : 0) || 720;
    return w <= 767 || w < h;
  }

  const camera = createMapCamera({
    minScale: 0.35,
    maxScale: 3.2,
    flyMinScale: 0.42,
    flyMaxScale: 3.0,
    wheelMode: "smooth",
    wheelCommitDelay: 110,
    inertiaPointers: "all",
    snapToDevicePixel: false,
    enablePan: () => {
      if (stripMode) return true;
      const rect = camera?.getViewportRect?.();
      if (!isMobileInteractiveViewport(rect)) return false;
      const vis = camera?.getVisibleWorldBounds?.();
      if (!vis) return false;
      const s = cam.scale || 1;
      const effW = Math.max(1, vis.viewportWidth - viewportInsets.left - viewportInsets.right);
      const effH = Math.max(1, vis.viewportHeight - viewportInsets.top - viewportInsets.bottom);
      return effW / s < DIORAMA_BOUNDS.width - 4 || effH / s < DIORAMA_BOUNDS.height - 4;
    },
    enableZoom: () => Boolean(stripMode) || isMobileInteractiveViewport(camera?.getViewportRect?.()),
    elasticGive: () => (stripMode ? 72 : 0),
    enforceCoverMinScale: () => !stripMode,
    isActive: () => !destroyed && !paused,
    getViewportInsets: () => viewportInsets,
    getWorldBounds: () => {
      if (stripMode) {
        return {
          minX: DIORAMA_BOUNDS.minX - 24,
          maxX: DIORAMA_BOUNDS.maxX + 24,
          minY: DIORAMA_BOUNDS.minY + 120,
          maxY: DIORAMA_BOUNDS.maxY - 40,
          padX: 32,
          padY: 16,
        };
      }
      return {
        minX: OUTER_RENDER_RECT.minX,
        maxX: OUTER_RENDER_RECT.maxX,
        minY: OUTER_RENDER_RECT.minY,
        maxY: OUTER_RENDER_RECT.maxY,
        padX: 0,
        padY: 0,
      };
    },
    getFocusBounds: () => (
      stripMode
        ? null
        : (isMobileInteractiveViewport(camera?.getViewportRect?.()) ? DIORAMA_BOUNDS : CORE_FOCUS_RECT)
    ),
    onGesture: () => {
      stripUserInteractedAt = nowMsSafe();
      syncCanvasCursor();
    },
    onCommit: () => {
      syncCanvasCursor();
      scheduleViewportSummary();
    },
    onDraggingChange: (dragging) => {
      isCameraDragging = Boolean(dragging);
      syncCanvasCursor();
    },
    onTouch: () => {
      if (hoveredHit) {
        hoveredHit = null;
        callbacks.onHoverChange?.(null);
      }
    },
    onTap: (e) => {
      if (!sceneReady) return false;
      const isTouch = e?.pointerType === "touch";
      return Boolean(pickAt(e.clientX, e.clientY, isTouch));
    },
    onDoubleTap: (clientX, clientY, e) => {
      if (stripMode || !camera.isZoomEnabled?.()) return;
      const isTouch = e?.pointerType === "touch";
      if (pickAt(clientX, clientY, isTouch)) return;
      const rect = camera.getViewportRect();
      if (!rect) return;
      const base = computeOverviewScale(rect);
      if (cam.scale > base * 1.28) {
        resetCamera(true);
      } else {
        const wp = camera.screenToWorld(clientX, clientY);
        const effMin = getEffectiveCameraMinScale();
        const targetScale = clamp(base * 1.75, effMin, cameraScaleMax);
        camera.flyTo(wp.x, wp.y, targetScale, {
          duration: 300,
          minScale: effMin,
          maxScale: cameraScaleMax,
        });
      }
    },
    onGestureStart: (source) => {
      if (source !== "flyTo") {
        stripUserInteractedAt = nowMsSafe();
      }
      if (hoveredHit) {
        hoveredHit = null;
        callbacks.onHoverChange?.(null);
      }
    },
  });
  const cam = camera.cam;
  let cameraScaleMin = 0.35;
  let cameraScaleMax = 3.2;

  function applyCameraScaleLimits(lo, hi) {
    cameraScaleMin = lo;
    cameraScaleMax = hi;
    camera.setScaleLimits(lo, hi);
  }

  function getEffectiveCameraMinScale() {
    if (typeof camera.getEffectiveMinScale === "function") {
      const eff = camera.getEffectiveMinScale();
      if (Number.isFinite(eff) && eff > 0) return eff;
    }
    return cameraScaleMin;
  }

  function worldToScreen(wx, wy) {
    return camera.worldToScreen(wx, wy);
  }

  function computeCoverMinScale(rect) {
    const w = Math.max(160, rect?.width || canvasCssW || 1280);
    const h = Math.max(120, rect?.height || canvasCssH || 720);
    return Math.max(w / OUTER_RENDER_RECT.width, h / OUTER_RENDER_RECT.height);
  }

  function computeOverviewScale(rect) {
    const w = Math.max(160, rect?.width || canvasCssW || 1280);
    const h = Math.max(120, rect?.height || canvasCssH || 720);
    if (stripMode) {
      return clamp(h / 320, 0.42, 1.15);
    }
    const padX = Math.min(24, Math.max(8, w * 0.014));
    const padY = Math.min(28, Math.max(10, h * 0.022));
    const availW = Math.max(120, w - padX);
    const availH = Math.max(80, h - padY);
    const coreScale = Math.min(availW / DIORAMA_BOUNDS.width, availH / DIORAMA_BOUNDS.height);
    const coverMin = computeCoverMinScale(rect);
    return clamp(Math.max(coverMin, coreScale), coverMin, Math.max(2.2, coverMin));
  }

  function syncCameraScaleLimits(rect) {
    const vh = rect?.height || canvasCssH || 720;
    if (stripMode) {
      const scale = clamp(vh / 320, 0.42, 1.15);
      applyCameraScaleLimits(scale * 0.78, Math.max(1.8, scale * 1.75));
      return { fitScale: scale, minScale: cameraScaleMin, maxScale: cameraScaleMax };
    }
    const fitScale = computeOverviewScale(rect);
    const coverMin = computeCoverMinScale(rect);
    const lo = Math.max(0.28, coverMin);
    const hi = Math.max(2.6, fitScale * 2.8, lo * 2.6, 3.2);
    applyCameraScaleLimits(lo, hi);
    return { fitScale, minScale: lo, maxScale: hi };
  }

  // ============================================================================
  // Layout Initialization & Helpers
  // ============================================================================

  function getThemeColors() {
    const theme = layout?.theme || OFFICE_THEMES[layout?.themeId] || OFFICE_THEMES.nordic;
    return theme.colors;
  }

  function makeResidentAnchorsRecord(officeLayout) {
    const rec = {};
    if (Array.isArray(officeLayout.residentAnchors)) {
      for (const a of officeLayout.residentAnchors) {
        if (a && a.residentId) rec[a.residentId] = a;
      }
    } else if (officeLayout.residentAnchors && typeof officeLayout.residentAnchors === "object") {
      Object.assign(rec, officeLayout.residentAnchors);
    }
    return rec;
  }

  function isWorldBoxVisible(x0, y0, x1, y1, pad = 0) {
    return x1 >= visMinX - pad && x0 <= visMaxX + pad && y1 >= visMinY - pad && y0 <= visMaxY + pad;
  }

  function initLayoutSystems(officeLayout, preserveActors = false) {
    layout = officeLayout;
    townState.groupId = layout.groupId || townState.groupId;

    const anchorSpec = {
      ...layout,
      residentAnchors: makeResidentAnchorsRecord(layout),
    };
    residentAnchorById.clear();
    residentHomeSlotIds.clear();
    for (const [rid, ra] of Object.entries(anchorSpec.residentAnchors)) {
      residentAnchorById.set(rid, ra);
      const sid = typeof ra === "string" ? ra : ra?.slotId || ra?.homeSlotId;
      if (sid) residentHomeSlotIds.add(sid);
    }

    bedById.clear();
    if (Array.isArray(layout.bedroom?.beds)) {
      for (const bed of layout.bedroom.beds) {
        if (bed?.id) bedById.set(bed.id, bed);
      }
    }

    for (const desk of layout.desks || []) {
      if (!chairAngles.has(desk.id)) chairAngles.set(desk.id, 0.25);
    }

    pathfinder = createTownPathfinder(layout);
    anchors = createAnchorReservationRegistry(anchorSpec, pathfinder);
    outerPlacement = resolveOuterPlacement(layout);
    outerWallStyle = getOuterWallStyle(outerPlacement);
    interactivePropBounds = typeof getMangaInteractivePropBounds25D === "function"
      ? (getMangaInteractivePropBounds25D(layout) || [])
      : [];

    if (preserveActors) {
      const ts = layout.tileSize || 16;
      for (const a of actors.values()) {
        const residentAnchor = a.kind === "resident"
          ? (layout.residentAnchors || []).find((r) => r.residentId === a.id)
          : null;
        const rec = anchors.reserve(a.id, {
          zone: residentAnchor?.zone || a.zone || "plaza",
          preferredSlotId: residentAnchor?.slotId || a.slotId || null,
          activity: a.activity || "idle",
          allowResidentSlot: a.kind === "resident",
        });
        a.reservation = rec;
        a.zone = rec.zone;
        a.slotId = rec.slotId;
        a.serverZone = rec.zone;
        a.serverSlotId = rec.slotId;
        a.requestedZone = rec.zone;
        a.requestedSlotId = rec.slotId;
        a.isAmbientRoaming = false;
        a.ambientRoamed = false;
        a.ambientStrollAway = false;
        a.activeEncounter = false;
        a.activeEncounterUntil = 0;
        if (a.kind === "employee") {
          a.nextAmbientRoamAt = simTime + 14 + deterministicRoamJitterSec(a.seed);
        }
        a.x = rec.x;
        a.y = rec.y;
        a.gx = a.x / ts;
        a.gy = a.y / ts;
        a.dir = rec.facing || a.dir || "down";
        a.face = dirToCompatFace(a.dir);
        a.path.length = 0;
        a.pathIdx = 0;
        a.moving = false;
        a.isActuallyMoving = false;
        a.movingGraceTimer = 0;
        a.dirHoldTimer = 0;
        a.smoothVx = 0;
        a.smoothVy = 0;
        a.walkLean = 0;
        a.running = false;
      }
    }
    lightingInitialized = false;
  }

  initLayoutSystems(layout, false);

  // ============================================================================
  // Actor Creation, Avatar Mapping, Pathing & Smart Auto-Residents
  // ============================================================================

  function resolveActorAppearance(avatar, id, residentDef = null) {
    let info = null;
    try {
      info = resolveTownAvatar ? resolveTownAvatar(avatar, id) : null;
    } catch {
      info = null;
    }
    const roleId = info?.role || residentDef?.role || "coder";
    const hex = info?.hex || residentDef?.hex || "#3878fb";
    const rawSpec = info?.sprite?.spec || residentDef?.spec || ROLE_FALLBACK_SPEC[roleId] || ROLE_FALLBACK_SPEC.coder;
    const fallbackSpec = ROLE_FALLBACK_SPEC[roleId] || ROLE_FALLBACK_SPEC.coder;

    const skinKey = typeof rawSpec.skin === "string" ? rawSpec.skin : fallbackSpec.skin;
    const skin = SKIN_HEX[skinKey] || SKIN_HEX.peach;
    const hairStyle = rawSpec.hairStyle || fallbackSpec.hairStyle || "short";
    const hairColor = rawSpec.hairColor || fallbackSpec.hairColor || "#2c2432";
    const hairHighlight = shadeHex(hairColor, 0.34);
    const coat = rawSpec.coat || fallbackSpec.coat || "hoodie";
    const hatKind = rawSpec.hatKind !== undefined ? rawSpec.hatKind : (fallbackSpec.hatKind || "");
    const eyeStyle = rawSpec.eyeStyle !== undefined ? rawSpec.eyeStyle : (fallbackSpec.eyeStyle || "");
    const beardKind = rawSpec.beardKind || fallbackSpec.beardKind || "";
    const torsoDetail = rawSpec.torsoDetail || fallbackSpec.torsoDetail || "";
    const legs = rawSpec.legs || fallbackSpec.legs || "pants";

    let outfit = hex;
    let inner = "#f7f5f0";
    let apron = "";
    let pants = shadeHex(hex, -0.58);
    if (coat === "labcoat" || coat === "chef") {
      outfit = "#f7f6f2";
      inner = hex;
      pants = "#343c4c";
    } else if (coat === "spacesuit") {
      outfit = "#f2f4f8";
      inner = hex;
      pants = "#dde3ec";
    } else if (coat === "cafe" || coat === "apron") {
      outfit = "#f5efe6";
      apron = hex;
      pants = "#443d38";
    } else if (coat === "trench") {
      outfit = "#b69874";
      inner = hex;
      pants = "#333d4e";
    } else if (coat === "ninja") {
      outfit = "#27293c";
      inner = hex;
      pants = "#1e2030";
    } else if (coat === "overalls") {
      outfit = "#f5f1e8";
      apron = hex;
      pants = shadeHex(hex, -0.25);
    } else {
      pants = legs === "shorts" ? "#3b4252" : "#2f384a";
    }

    const app = {
      roleId,
      hex,
      gender: info?.gender || residentDef?.gender || "male",
      skin,
      hairStyle,
      hairColor,
      hairHighlight,
      coat,
      hatKind,
      eyeStyle,
      beardKind,
      torsoDetail,
      legs,
      outfit,
      outfitShade: shadeHex(outfit, -0.18),
      inner,
      apron,
      apronShade: apron ? shadeHex(apron, -0.24) : "",
      pants,
    };
    app.pal = resolveColleaguePalette25D(app);
    return app;
  }

  function normalizeRestState(raw) {
    return raw === "nap" || raw === "sleep" ? raw : "none";
  }

  function isActorScheduledResting(a) {
    return Boolean(
      a &&
        a.kind === "employee" &&
        (a.restState === "nap" || a.restState === "sleep" || (a.sleeping && a.activity === "sleep")),
    );
  }

  function getActorRestingBed(a) {
    if (!a || a.moving || !isActorScheduledResting(a) || !a.bedId) return null;
    return bedById.get(a.bedId) || null;
  }

  function hasAnyBedroomSleeper() {
    if (!bedById.size) return false;
    for (const a of actors.values()) {
      if (isActorScheduledResting(a) && a.bedId && bedById.has(a.bedId)) return true;
    }
    return false;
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

  function preemptAmbientRoam(actor, simSec = simTime) {
    if (!actor || actor.kind !== "employee") return;
    actor.isAmbientRoaming = false;
    actor.ambientRoamed = false;
    actor.ambientStrollAway = false;
    actor.nextAmbientRoamAt = simSec + 28 + Math.random() * 20;
  }

  function isAmbientRoamEligible(a) {
    if (!a || a.kind !== "employee") return false;
    if (a.moving || a.sleeping || isActorScheduledResting(a) || a.urgent) return false;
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
    if (!zone || zone === "bedroom" || !anchors || !pathfinder) return;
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
    if (!pathfinder || !anchors) return false;
    if (activeAmbientRoamers >= maxAmbientRoamers) {
      a.nextAmbientRoamAt = simSec + 4 + Math.random() * 6;
      return false;
    }
    const ts = layout.tileSize || 16;
    const curX = a.x;
    const curY = a.y;
    const curTile = pathfinder.worldToTile(curX, curY);
    _ambientCandidates.length = 0;
    let nextStrollAway = false;

    if (a.ambientStrollAway && a.serverZone && a.serverZone !== "bedroom") {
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

    const layoutSlot = layout.slots?.[chosen.id] || chosen;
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

  function createOrUpdateActor(id, data, kind = "employee", nowMs = nowMsSafe(), updateOpts = null) {
    let actor = actors.get(id);
    const isNew = !actor;
    const fromIntent = Boolean(updateOpts?.fromIntent);
    const ts = layout.tileSize || 16;

    if (!actor) {
      const seed = hashStr(id);
      const residentAnchor = kind === "resident"
        ? (layout.residentAnchors || []).find((r) => r.residentId === id)
        : null;
      const isManualSleep = kind === "employee" && Boolean(data.sleeping);
      const rawInitRest = kind === "employee" ? normalizeRestState(data.restState) : "none";
      const initRestState = kind === "employee"
        ? (rawInitRest !== "none"
            ? rawInitRest
            : (isManualSleep || data.activity === "sleep" ? "sleep" : data.activity === "nap" ? "nap" : "none"))
        : "none";
      const initBedId = kind === "employee" && initRestState !== "none" && data.bedId
        ? String(data.bedId)
        : null;
      const startZone = residentAnchor?.zone || data.zone || (initBedId ? "bedroom" : null) || data.homeZone || "plaza";
      const rawPrefSlot = residentAnchor?.slotId || data.slotId || (initBedId ? `bedroom_${initBedId}` : null) || data.homeSlotId || null;
      const prefSlot = kind === "resident" && String(rawPrefSlot || "").startsWith("bedroom_bed_") ? null : rawPrefSlot;
      const rec = anchors.reserve(id, {
        zone: kind === "resident" && startZone === "bedroom" ? "plaza" : startZone,
        preferredSlotId: prefSlot,
        activity: data.activity || data.defaultActivity || "idle",
        allowResidentSlot: kind === "resident",
      });

      const app = resolveActorAppearance(data.avatar, id, kind === "resident" ? data : null);
      const dir = rec.facing || data.idleFacing || "down";

      const modernMeta = kind === "resident" ? MODERN_RESIDENT_META[id] : null;
      const normalizedPriority = data.priority === "side_quest" ? "autonomous" : (data.priority || "autonomous");
      const initWakeUntil = kind === "employee" && !isManualSleep && Number.isFinite(data.wakeOverrideUntil)
        ? data.wakeOverrideUntil
        : null;
      const startActivity = data.activity || data.defaultActivity || "idle";

      actor = {
        id,
        kind,
        name: modernMeta ? modernMeta.name : (data.name || id),
        shortName: modernMeta ? modernMeta.shortName : (data.shortName || data.name || id),
        title: modernMeta ? modernMeta.title : (data.title || ""),
        avatar: data.avatar || "",
        ownerId: data.ownerId || "",
        mine: Boolean(data.mine),
        residentDef: kind === "resident" ? data : null,
        heldProp: data.heldProp || null,
        ...app,
        seed,
        phaseOffset: (seed % 1000) * 0.00628,
        zone: rec.zone,
        slotId: rec.slotId,
        serverZone: rec.zone,
        serverSlotId: prefSlot || rec.slotId,
        serverActivity: startActivity,
        requestedZone: rec.zone,
        requestedSlotId: prefSlot || rec.slotId,
        reservation: rec,
        activity: startActivity,
        priority: normalizedPriority,
        stateVersion: Number(data.stateVersion) || 0,
        sleeping: isManualSleep,
        restState: initRestState,
        bedId: initBedId,
        wakeOverrideUntil: initWakeUntil,
        wakeBounceTimer: 0,
        moodWeather: data.moodWeather || "sun",
        task: data.task || null,
        companionId: data.companionId || null,
        urgent: isRealTaskUrgent(data),
        x: rec.x,
        y: rec.y,
        gx: rec.x / ts,
        gy: rec.y / ts,
        dir,
        face: dirToCompatFace(dir),
        path: [],
        pathIdx: 0,
        moving: false,
        isActuallyMoving: false,
        movingGraceTimer: 0,
        dirHoldTimer: 0,
        smoothVx: 0,
        smoothVy: 0,
        walkLean: 0,
        running: false,
        yieldUntilMs: 0,
        isAmbientRoaming: false,
        ambientRoamed: false,
        ambientStrollAway: false,
        activeEncounter: false,
        activeEncounterUntil: 0,
        nextAmbientRoamAt: simTime + 14 + deterministicRoamJitterSec(seed),
        walkCycle: (seed % 628) * 0.01,
        typingPhase: (seed % 628) * 0.01,
        waveTimer: 0,
        carryCup: id === "resident:tavern_keeper" || data.activity === "sit_coffee",
        patrolIdx: 0,
        nextResidentActionAt: nowMs + (id === "resident:tavern_keeper" ? 8000 : 6000) + (seed % 8000),
        nextResidentBubbleAt: nowMs + 9000 + (seed % 11000),
        screenBox: { x: -9999, y: -9999, rx: 22, ry: 40 },
      };
      actors.set(id, actor);
      return actor;
    }

    const modernMeta = actor.kind === "resident" ? MODERN_RESIDENT_META[id] : null;
    actor.name = modernMeta ? modernMeta.name : (data.name || actor.name);
    actor.shortName = modernMeta ? modernMeta.shortName : (data.shortName || actor.shortName || actor.name);
    actor.title = modernMeta ? modernMeta.title : (data.title ?? actor.title);
    if (data.avatar && data.avatar !== actor.avatar) {
      actor.avatar = data.avatar;
      Object.assign(actor, resolveActorAppearance(data.avatar, id, actor.residentDef));
    }
    if (data.ownerId !== undefined) actor.ownerId = data.ownerId;
    if (data.mine !== undefined) actor.mine = Boolean(data.mine);
    const prevWasResting = isActorScheduledResting(actor);
    const prevBedId = actor.bedId;
    const prevRestState = actor.restState;
    const prevSleeping = actor.sleeping;
    const prevPriority = actor.priority;
    const prevStateVersion = actor.stateVersion;
    const prevServerZone = actor.serverZone || actor.zone;
    const prevServerSlotId = actor.serverSlotId || actor.slotId;
    const prevServerActivity = actor.serverActivity || actor.activity;
    const prevBedObj = prevBedId ? bedById.get(prevBedId) : null;

    if (data.sleeping !== undefined) actor.sleeping = Boolean(data.sleeping);
    if (actor.kind === "employee") {
      if (data.restState !== undefined) {
        actor.restState = normalizeRestState(data.restState);
      } else if (actor.sleeping) {
        actor.restState = "sleep";
      } else if (prevSleeping && !actor.sleeping && data.activity !== "sleep" && data.activity !== "nap") {
        actor.restState = "none";
      }
      if (data.bedId !== undefined) {
        actor.bedId = data.bedId ? String(data.bedId) : null;
      } else if (actor.restState === "none") {
        actor.bedId = null;
      }
      if (actor.sleeping) {
        actor.wakeOverrideUntil = null;
      } else if (data.wakeOverrideUntil !== undefined) {
        actor.wakeOverrideUntil = Number.isFinite(data.wakeOverrideUntil) ? data.wakeOverrideUntil : null;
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
    const nextZone = actor.kind === "resident" && rawNextZone === "bedroom" ? actor.zone : rawNextZone;
    const rawNextSlotId = data.slotId || (actor.bedId ? `bedroom_${actor.bedId}` : null);
    const nextSlotId = actor.kind === "resident" && String(rawNextSlotId || "").startsWith("bedroom_bed_") ? null : rawNextSlotId;
    actor.priority = data.priority === "side_quest" ? "autonomous" : (data.priority || actor.priority);
    actor.urgent = isRealTaskUrgent({ ...data, activity: nextActivity, priority: actor.priority }, actor.task, actor.priority);

    const hasBackendChange =
      fromIntent ||
      actor.stateVersion > prevStateVersion ||
      actor.sleeping !== prevSleeping ||
      actor.restState !== prevRestState ||
      actor.bedId !== prevBedId ||
      actor.priority !== prevPriority ||
      actor.urgent ||
      isActorScheduledResting(actor) ||
      actor.priority === "task_running" ||
      actor.priority === "task_attention" ||
      actor.priority === "talking_to_player" ||
      actor.priority === "sleeping" ||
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
        preemptAmbientRoam(actor, simTime);
        if (nextActivity !== "chat_pair" || actor.sleeping || actor.urgent || isActorScheduledResting(actor)) {
          actor.activeEncounter = false;
        }
      } else if (actor.ambientRoamed) {
        return actor;
      }
    }

    const wokeFromRest = prevWasResting && (!isActorScheduledResting(actor) || (prevBedId && !actor.bedId));
    if (wokeFromRest) {
      actor.wakeBounceTimer = 0.55;
      if (prevBedObj && !actor.moving) {
        const ax = (prevBedObj.approachX + 0.5) * ts;
        const ay = (prevBedObj.approachY + 0.5) * ts;
        if (Math.hypot(actor.x - ax, actor.y - ay) > ts * 0.25) {
          actor.x = ax;
          actor.y = ay;
          actor.gx = ax / ts;
          actor.gy = ay / ts;
        }
      }
    }

    const sameBedTarget = (!actor.bedId && !prevBedId) || actor.bedId === prevBedId;
    const sameSlotTarget = !nextSlotId || nextSlotId === actor.slotId || nextSlotId === actor.requestedSlotId;
    const alreadyWalkingToSameTarget =
      !isNew &&
      actor.moving &&
      actor.path.length > 0 &&
      actor.pathIdx < actor.path.length &&
      !wokeFromRest &&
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
        wokeFromRest ||
        (nextActivity === "sleeping_mode" && !actor.reservation?.indoor) ||
        (nextActivity !== actor.activity && (nextActivity === "alert_help" || nextActivity === "carry_depart")));

    actor.activity = nextActivity;
    if (nextActivity === "sit_coffee") actor.carryCup = true;
    else if (nextActivity === "work_desk" || nextActivity === "sleeping_mode" || nextActivity === "sleep" || nextActivity === "nap") {
      actor.carryCup = false;
    }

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
    }
    return actor;
  }

  function commandActorToZone(actor, zone, opts = {}) {
    if (!actor || !pathfinder || !anchors) return;
    const safeZone = actor.kind === "resident" && zone === "bedroom" ? "plaza" : zone;
    let safePref = opts.preferredSlotId || null;
    if (actor.kind === "resident" && typeof safePref === "string" && safePref.startsWith("bedroom_bed_")) {
      safePref = null;
    }
    if (safePref && layout.slots?.[safePref] && layout.slots[safePref].zone !== safeZone) {
      safePref = null;
    }
    const prevMoving = actor.moving;
    const prevZone = actor.zone;
    const prevSlotId = actor.slotId;
    const prevTx = actor.reservation?.tx;
    const prevTy = actor.reservation?.ty;
    const curTile = pathfinder.worldToTile(actor.x, actor.y);
    const rec = anchors.reserve(actor.id, {
      zone: safeZone,
      preferredSlotId: safePref,
      activity: opts.activity || actor.activity,
      preferIndoor: opts.preferIndoor ?? (opts.activity === "sleeping_mode"),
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

    actor.running = Boolean(opts.run);

    const dist = Math.hypot(rec.x - actor.x, rec.y - actor.y);
    if (dist < 2.5) {
      if (opts.ambient) return;
      const ts = layout.tileSize || 16;
      actor.x = rec.x;
      actor.y = rec.y;
      actor.gx = actor.x / ts;
      actor.gy = actor.y / ts;
      actor.path.length = 0;
      actor.pathIdx = 0;
      actor.moving = false;
      actor.isActuallyMoving = false;
      actor.movingGraceTimer = 0;
      actor.dirHoldTimer = 0;
      actor.smoothVx = 0;
      actor.smoothVy = 0;
      actor.dir = rec.facing || actor.dir;
      actor.face = dirToCompatFace(actor.dir);
      return;
    }

    pathfinder.findPath(curTile.tx, curTile.ty, rec.tx, rec.ty, {
      simplify: true,
      out: actor.path,
    });
    actor.pathIdx = 0;
    initWalkStartState25D(actor, prevMoving);
  }

  function commandActorToReservation(actor, rec, run = false) {
    if (!actor || !rec || !pathfinder) return;
    const prevMoving = actor.moving;
    actor.zone = rec.zone;
    actor.slotId = rec.slotId;
    actor.requestedZone = rec.zone;
    actor.requestedSlotId = rec.slotId;
    actor.reservation = rec;
    actor.running = run;
    if (actor.kind === "employee") {
      actor.isAmbientRoaming = false;
    }
    const dist = Math.hypot(rec.x - actor.x, rec.y - actor.y);
    if (dist < 2.5) {
      const ts = layout.tileSize || 16;
      actor.x = rec.x;
      actor.y = rec.y;
      actor.gx = actor.x / ts;
      actor.gy = actor.y / ts;
      actor.path.length = 0;
      actor.pathIdx = 0;
      actor.moving = false;
      actor.isActuallyMoving = false;
      actor.movingGraceTimer = 0;
      actor.dirHoldTimer = 0;
      actor.smoothVx = 0;
      actor.smoothVy = 0;
      actor.dir = rec.facing || actor.dir;
      actor.face = dirToCompatFace(actor.dir);
      return;
    }
    const curTile = pathfinder.worldToTile(actor.x, actor.y);
    pathfinder.findPath(curTile.tx, curTile.ty, rec.tx, rec.ty, {
      simplify: true,
      out: actor.path,
    });
    actor.pathIdx = 0;
    initWalkStartState25D(actor, prevMoving);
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
    if (realCitizenCount < 3) return true;
    return def.id === "resident:tavern_keeper";
  }

  function countEffectiveCitizensForResidents() {
    const realCount = countRealCitizens();
    if (realCount > 0 || hasAppliedSnapshot) return realCount;
    if (!Array.isArray(options.initialEmployees)) return 0;
    let initCount = 0;
    for (let i = 0; i < options.initialEmployees.length; i++) {
      const emp = options.initialEmployees[i];
      if (emp && (emp.employeeId || emp.id)) initCount++;
    }
    return initCount > 0 ? initCount : options.initialEmployees.length;
  }

  function syncResidents(nowMs = nowMsSafe()) {
    const realCount = countEffectiveCitizensForResidents();
    for (const def of residentDefs) {
      if (shouldShowResidentDef(def, realCount)) {
        const existing = actors.get(def.id);
        if (existing && existing.kind === "resident" && layout.slots?.[existing.slotId]) {
          continue;
        }
        const anchor = residentAnchorById.get(def.id);
        createOrUpdateActor(
          def.id,
          {
            ...def,
            zone: anchor?.zone || def.homeZone,
            slotId: anchor?.slotId || def.homeSlotId,
            activity: def.defaultActivity || "idle",
          },
          "resident",
          nowMs,
        );
      } else {
        const existing = actors.get(def.id);
        if (existing) {
          anchors.release(def.id);
          bubblesByActor.delete(def.id);
          actors.delete(def.id);
        }
      }
    }
  }

  // ============================================================================
  // Bubbles, Encounter Scripts, Board Reactions & Celebration Particles
  // ============================================================================

  function pushBubble(bubble, nowMs = nowMsSafe()) {
    if (!bubble || !bubble.actorId) return;
    const actor = actors.get(bubble.actorId);
    if (!actor) return;
    if (Number.isFinite(bubble.stateVersion) && bubble.stateVersion < actor.stateVersion) return;
    const duration = clamp(Number(bubble.durationMs) || 4600, 1200, 14000);
    actor.waveTimer = Math.max(actor.waveTimer, 1.4);
    bubblesByActor.set(bubble.actorId, {
      id: bubble.id || `b:${bubble.actorId}:${nowMs}`,
      actorId: bubble.actorId,
      style: bubble.style || (bubble.text ? "speech" : "emote"),
      text: bubble.text ? String(bubble.text).trim() : "",
      emote: bubble.emote || null,
      createdAt: nowMs,
      expiresAt: nowMs + duration,
      priority: bubble.priority ?? (bubble.style === "shout" ? 3 : bubble.style === "speech" ? 2 : 1),
    });
  }

  function spawnParticle(wx, wy, vx, vy, maxLife, size, kindColor) {
    const base = particleCursor * PARTICLE_STRIDE;
    particleCursor = (particleCursor + 1) % MAX_PARTICLES;
    particles[base] = wx;
    particles[base + 1] = wy;
    particles[base + 2] = vx;
    particles[base + 3] = vy;
    particles[base + 4] = 0;
    particles[base + 5] = maxLife;
    particles[base + 6] = size;
    particles[base + 7] = kindColor;
  }

  function spawnSteamCurl(wx, wy) {
    const b = steamCursor * STEAM_STRIDE;
    steamCursor = (steamCursor + 1) % MAX_STEAM;
    steamPool[b] = wx + (Math.random() - 0.5) * 14;
    steamPool[b + 1] = wy + (Math.random() - 0.5) * 6;
    steamPool[b + 2] = 0;
    steamPool[b + 3] = 0;
    steamPool[b + 4] = 1.9 + Math.random() * 1.1;
    steamPool[b + 5] = Math.random() * 6.28;
    steamPool[b + 6] = 4 + Math.random() * 6;
    steamPool[b + 7] = 3.2 + Math.random() * 3.4;
  }

  function resolveConfettiWorldPoint(x, y) {
    if (Number.isFinite(x) && Number.isFinite(y)) {
      // Accept either canonical pixel-layout coords (0..736, 0..384) or direct 3/4 world coords
      if (x >= 0 && x <= layout.width && y >= 0 && y <= layout.height) {
        const ts = layout.tileSize || 16;
        return gridToWorld25D(x / ts, y / ts, 1.4);
      }
      return { x, y };
    }
    return { x: DIORAMA_BOUNDS.centerX, y: DIORAMA_BOUNDS.centerY - 40 };
  }

  function triggerConfetti(x, y, count = 22) {
    const wp = resolveConfettiWorldPoint(x, y);
    const n = reducedMotion ? Math.min(8, count) : clamp(count, 6, 60);
    for (let i = 0; i < n; i++) {
      const ang = (Math.PI * 2 * i) / n + (Math.random() - 0.5) * 0.45;
      const spd = 55 + Math.random() * 105;
      spawnParticle(
        wp.x,
        wp.y,
        Math.cos(ang) * spd,
        Math.sin(ang) * spd - 85,
        1.0 + Math.random() * 0.9,
        3.6 + Math.random() * 2.0,
        PK_CONFETTI_0 + (i % CONFETTI_COLORS.length),
      );
    }
  }

  function burstFirework(wx, wy) {
    const count = reducedMotion ? 14 : 30;
    const baseCol = Math.floor(Math.random() * CONFETTI_COLORS.length);
    for (let i = 0; i < count; i++) {
      const ang = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.14;
      const spd = 68 + Math.random() * 125;
      spawnParticle(
        wx,
        wy,
        Math.cos(ang) * spd,
        Math.sin(ang) * spd - 26,
        0.95 + Math.random() * 0.65,
        3.2 + Math.random() * 1.5,
        PK_CONFETTI_0 + ((baseCol + (i & 1)) % CONFETTI_COLORS.length),
      );
    }
  }

  function triggerFireworks(durationMs = 9500) {
    const now = nowMsSafe();
    fireworksUntil = Math.max(fireworksUntil, now + Math.max(1000, Number(durationMs) || 9500));
    nextFireworkAt = now + 100;
  }

  function playEncounterScript(script) {
    if (!script || !Array.isArray(script.lines) || !script.lines.length) return;
    const nowMs = nowMsSafe();
    const participants = (script.participantIds || []).filter((id) => actors.has(id));
    if (participants.length === 0) return;

    const versions = script.stateVersions || {};
    for (const pid of participants) {
      const a = actors.get(pid);
      if (!a) continue;
      if (a.activity === "talking_to_player" || a.sleeping || isActorScheduledResting(a) || a.urgent) return;
      if (Number.isFinite(versions[pid]) && versions[pid] < a.stateVersion) return;
    }

    for (const pid of participants) {
      const a = actors.get(pid);
      if (!a) continue;
      preemptAmbientRoam(a, simTime);
      a.activeEncounter = true;
    }

    if (participants.length >= 2) {
      const a0 = actors.get(participants[0]);
      const a1 = actors.get(participants[1]);
      const [rec0, rec1] = anchors.reservePair(a0.id, a1.id, script.zone || a0.zone || "plaza");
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
              p.nextAmbientRoamAt = Math.max(p.nextAmbientRoamAt, simTime + 18 + Math.random() * 26);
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
        if (destroyed || paused) return;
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
      if (a) a.activeEncounterUntil = simTime + accDelay / 1000 + 4.5;
    }
    if (timers.length) activeScripts.push(entry);
  }

  function triggerBoardReactions(reactions) {
    if (!reactions || !Array.isArray(reactions.items)) return;
    const nowMs = nowMsSafe();
    const phase = reactions.phase || "gather";
    const timers = [];
    const entry = { id: reactions.id || `br:${nowMs}`, timers, remaining: 0 };
    const finishReaction = () => {
      entry.remaining--;
      if (entry.remaining <= 0) {
        const idx = activeScripts.indexOf(entry);
        if (idx >= 0) activeScripts.splice(idx, 1);
      }
    };

    for (const item of reactions.items) {
      const actor = actors.get(item.employeeId);
      if (!actor || actor.sleeping || actor.activity === "talking_to_player") continue;
      if (Number.isFinite(item.stateVersion) && item.stateVersion < actor.stateVersion) continue;

      if (phase === "gather") {
        preemptAmbientRoam(actor, simTime);
        actor.activeEncounter = false;
        actor.activity = "inspect_board";
        actor.serverZone = "guild_board";
        actor.serverActivity = "inspect_board";
        commandActorToZone(actor, "guild_board", { activity: "inspect_board", run: false });
        pushBubble(
          {
            actorId: actor.id,
            style: "emote",
            emote: item.emote || "idea",
            durationMs: 2800,
            priority: 4,
          },
          nowMs,
        );
      } else {
        const delay = Math.max(0, Number(item.delayMs) || 0);
        entry.remaining++;
        const tid = setTimeout(() => {
          finishReaction();
          if (destroyed || paused) return;
          const a = actors.get(item.employeeId);
          if (!a || a.sleeping) return;
          preemptAmbientRoam(a, simTime);
          a.activeEncounter = false;
          if (item.picked) {
            a.activity = "carry_depart";
            a.serverZone = item.zone || "workshop";
            a.serverActivity = "work_desk";
            commandActorToZone(a, item.zone || "workshop", { activity: "work_desk", run: true });
            const wp = gridToWorld25D(a.gx, a.gy, 1.5);
            triggerConfetti(wp.x, wp.y, 16);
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
    if (timers.length) activeScripts.push(entry);
  }

  // ============================================================================
  // Snapshot & SSE Event Sync (`applySnapshot`, `applyEvent`, `setLayout`)
  // ============================================================================

  function setLayout(nextLayout) {
    if (!nextLayout || typeof nextLayout !== "object" || !nextLayout.desks) return;
    initLayoutSystems(nextLayout, true);
    syncResidents(nowMsSafe());
    syncSceneAssetPriority({ prioritize: true });
    scheduleViewportSummary();
  }

  function applySnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return;
    const nowMs = nowMsSafe();

    if (snapshot.groupId) townState.groupId = snapshot.groupId;
    if (typeof snapshot.groupName === "string" && snapshot.groupName.trim()) {
      townState.groupName = snapshot.groupName.trim();
    }

    const nextGroupId = snapshot.groupId || layout.groupId;
    const nextSeed = Number.isFinite(snapshot.town?.layoutSeed) ? Math.trunc(snapshot.town.layoutSeed) : layout.layoutSeed;
    const nextCitizenCount = Array.isArray(snapshot.npcs) && snapshot.npcs.length > 0
      ? snapshot.npcs.length
      : layout.citizenCount;
    const neededDesks = computeDeskTierCount(nextCitizenCount);
    if (
      nextGroupId !== layout.groupId ||
      nextSeed !== layout.layoutSeed ||
      neededDesks !== layout.desks.length
    ) {
      initLayoutSystems(generateOfficeLayout(nextGroupId, nextSeed, nextCitizenCount), true);
    }

    if (snapshot.town) {
      const t = snapshot.town;
      if (townState.timeOverrideHour === null) {
        if (Number.isFinite(t.townHour)) townState.townHour = t.townHour;
        townState.dayPhase = t.dayPhase || dayPhaseForOfficeHour(townState.townHour);
      }
      if (Number.isFinite(t.townDay)) townState.townDay = t.townDay;
      if (t.scheduledRest !== undefined) townState.scheduledRest = normalizeRestState(t.scheduledRest);
      if (Number.isFinite(t.dayCycleMs) && t.dayCycleMs > 1000) townState.dayCycleMs = t.dayCycleMs;
      if (t.weather) townState.weather = normalizeWeatherId(t.weather, townState.weather);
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
      if (t.activeEvent?.kind === "harvest_fireworks" || t.activeEvent?.effect === "fireworks") {
        triggerFireworks();
      }
    }

    if (typeof snapshot.unreadChronicle === "boolean") townState.unreadChronicle = snapshot.unreadChronicle;
    if (Array.isArray(snapshot.trophies)) trophies = snapshot.trophies.slice();

    const prevEmployeeCount = countRealCitizens();
    if (Array.isArray(snapshot.npcs)) {
      hasAppliedSnapshot = true;
      const seen = new Set();
      for (const npc of snapshot.npcs) {
        if (!npc || !npc.employeeId) continue;
        seen.add(npc.employeeId);
        const actor = createOrUpdateActor(npc.employeeId, npc, "employee", nowMs);
        if (npc.activeBubble) pushBubble({ ...npc.activeBubble, actorId: npc.employeeId }, nowMs);
        if (actor.activity === "cheer_deliver") {
          const wp = gridToWorld25D(actor.gx, actor.gy, 1.5);
          triggerConfetti(wp.x, wp.y, 18);
        }
      }
      for (const [id, actor] of actors.entries()) {
        if (actor.kind === "employee" && !seen.has(id)) {
          anchors.release(id);
          bubblesByActor.delete(id);
          actors.delete(id);
        }
      }
      assignDistinctCharacterSheets25D(actors.values());
    }

    syncResidents(nowMs);
    const nextEmployeeCount = countRealCitizens();
    syncSceneAssetPriority({
      prioritize: true,
      allowRelockForInitialEmployees: prevEmployeeCount === 0 && nextEmployeeCount > 0,
    });
    scheduleViewportSummary();
  }

  function applyEvent(sseEvent) {
    if (!sseEvent || typeof sseEvent !== "object") return;
    const type = sseEvent.type;
    const data = sseEvent.data || sseEvent;
    const nowMs = nowMsSafe();

    if (data.groupId && townState.groupId && data.groupId !== townState.groupId) return;

    switch (type) {
      case "npc_intent": {
        if (townState.timeOverrideHour === null) {
          if (Number.isFinite(data.townHour)) {
            townState.townHour = data.townHour;
            if (!data.dayPhase) townState.dayPhase = dayPhaseForOfficeHour(townState.townHour);
          }
          if (data.dayPhase) townState.dayPhase = data.dayPhase;
        }
        if (Number.isFinite(data.townDay)) townState.townDay = data.townDay;
        if (data.scheduledRest !== undefined) townState.scheduledRest = normalizeRestState(data.scheduledRest);
        if (data.weather) townState.weather = normalizeWeatherId(data.weather, townState.weather);
        townState.lastClockTickMs = nowMs;
        const intents = Array.isArray(data.intents) ? data.intents : [];
        let rosterChanged = false;
        for (const intent of intents) {
          if (!intent?.employeeId) continue;
          const prev = actors.get(intent.employeeId);
          if (prev && Number.isFinite(intent.stateVersion) && intent.stateVersion < prev.stateVersion) continue;
          const wasDeliver = prev?.activity === "cheer_deliver";
          const actor = createOrUpdateActor(intent.employeeId, intent, "employee", nowMs, { fromIntent: true });
          if (!prev) rosterChanged = true;
          if (!wasDeliver && actor.activity === "cheer_deliver") {
            const wp = gridToWorld25D(actor.gx, actor.gy, 1.5);
            triggerConfetti(wp.x, wp.y, 22);
          }
        }
        if (rosterChanged) {
          assignDistinctCharacterSheets25D(actors.values());
          syncSceneAssetPriority({ prioritize: true });
        }
        break;
      }
      case "npc_bubble": {
        const b = data.bubble || data;
        if (b?.actorId) pushBubble(b, nowMs);
        break;
      }
      case "npc_encounter_script":
        playEncounterScript(data.script || data);
        break;
      case "board_reactions":
        triggerBoardReactions(data.reactions || data);
        break;
      case "town_event": {
        townState.activeEvent = data.event || null;
        if (data.weather) townState.weather = normalizeWeatherId(data.weather, townState.weather);
        if (townState.timeOverrideHour === null) {
          if (Number.isFinite(data.townHour)) {
            townState.townHour = data.townHour;
            if (!data.dayPhase) townState.dayPhase = dayPhaseForOfficeHour(townState.townHour);
          }
          if (data.dayPhase) townState.dayPhase = data.dayPhase;
        }
        if (Number.isFinite(data.townDay)) townState.townDay = data.townDay;
        if (Number.isFinite(data.layoutSeed) && Math.trunc(data.layoutSeed) !== layout.layoutSeed) {
          const cnt = Math.max(1, countRealCitizens() || layout.citizenCount);
          setLayout(generateOfficeLayout(layout.groupId, Math.trunc(data.layoutSeed), cnt));
        }
        const ev = data.event;
        if (ev && (ev.kind === "harvest_fireworks" || ev.effect === "fireworks" || String(ev.title || "").includes("烟花"))) {
          triggerFireworks(12000);
        }
        break;
      }
      case "town_chronicle": {
        townState.unreadChronicle = true;
        const postman = actors.get("resident:postman");
        if (postman) {
          commandActorToZone(postman, "plaza", { activity: "stroll", run: true });
          const text =
            pickResidentLine("resident:postman", "morning_paper", {
              townHour: townState.townHour,
              weather: townState.weather,
            }) || pickOfficeFallbackLine("morning_paper", nowMs / 1000);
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
          const ped = layout?.trophyShelf?.pedestals?.[((trophy.slotIndex ?? trophies.length - 1) % 8 + 8) % 8];
          if (ped) {
            const wp = gridToWorld25D(ped.gx, ped.gy, 1.3);
            triggerConfetti(wp.x, wp.y, 24);
          }
        }
        break;
      }
      case "town_side_quest":
        break;
      case "employee_changed": {
        const empId = data.employeeId || data.id;
        const existing = empId ? actors.get(empId) : null;
        if (existing) {
          if (typeof data.sleeping === "boolean") existing.sleeping = data.sleeping;
          if (typeof data.attention === "number") existing.urgent = data.attention > 0;
          if (existing.sleeping || existing.urgent) {
            preemptAmbientRoam(existing, simTime);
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
  // Simulation Step (Zero-GC Hot Update)
  // ============================================================================

  function updateSimulation(dt, nowMs) {
    simTime += dt;

    if (townState.timeOverrideHour !== null) {
      townState.townHour = townState.timeOverrideHour;
      townState.dayPhase = dayPhaseForOfficeHour(townState.townHour);
    } else if (townState.lastClockTickMs > 0 && townState.dayCycleMs > 0) {
      const dh = (dt * 1000 * 24) / townState.dayCycleMs;
      townState.townHour = (townState.townHour + dh) % 24;
      townState.dayPhase = dayPhaseForOfficeHour(townState.townHour);
    }
    townState.lastClockTickMs = nowMs;

    sampleTargetLighting(townState.townHour, townState.weather, getThemeColors(), cachedInkDark, litTarget);
    if (!lightingInitialized) {
      for (const k of ["bgTop", "bgMid", "bgBot", "skyTop", "skyBot", "treeA", "treeB", "floorTint", "darkOverlay", "sunColor"]) {
        lit[k][0] = litTarget[k][0];
        lit[k][1] = litTarget[k][1];
        lit[k][2] = litTarget[k][2];
      }
      lit.floorTintA = litTarget.floorTintA;
      lit.darkOverlayA = litTarget.darkOverlayA;
      lit.sunAlpha = litTarget.sunAlpha;
      lit.sunSkew = litTarget.sunSkew;
      lit.lampGlow = litTarget.lampGlow;
      lit.pendantGlow = litTarget.pendantGlow;
      lit.screenGlow = litTarget.screenGlow;
      lit.holoBoost = litTarget.holoBoost;
      lit.bokehAlpha = litTarget.bokehAlpha;
      lit.starAlpha = litTarget.starAlpha;
      lit.nightFactor = litTarget.nightFactor;
      lit.duskFactor = litTarget.duskFactor;
      lit.interiorWarmLift = litTarget.interiorWarmLift;
      lightingInitialized = true;
    } else {
      const k = Math.min(1, dt * 3.8);
      lerpRgbInPlace(lit.bgTop, litTarget.bgTop, k);
      lerpRgbInPlace(lit.bgMid, litTarget.bgMid, k);
      lerpRgbInPlace(lit.bgBot, litTarget.bgBot, k);
      lerpRgbInPlace(lit.skyTop, litTarget.skyTop, k);
      lerpRgbInPlace(lit.skyBot, litTarget.skyBot, k);
      lerpRgbInPlace(lit.treeA, litTarget.treeA, k);
      lerpRgbInPlace(lit.treeB, litTarget.treeB, k);
      lerpRgbInPlace(lit.floorTint, litTarget.floorTint, k);
      lerpRgbInPlace(lit.darkOverlay, litTarget.darkOverlay, k);
      lerpRgbInPlace(lit.sunColor, litTarget.sunColor, k);
      lit.floorTintA = lerp(lit.floorTintA, litTarget.floorTintA, k);
      lit.darkOverlayA = lerp(lit.darkOverlayA, litTarget.darkOverlayA, k);
      lit.sunAlpha = lerp(lit.sunAlpha, litTarget.sunAlpha, k);
      lit.sunSkew = lerp(lit.sunSkew, litTarget.sunSkew, k);
      lit.lampGlow = lerp(lit.lampGlow, litTarget.lampGlow, k);
      lit.pendantGlow = lerp(lit.pendantGlow, litTarget.pendantGlow, k);
      lit.screenGlow = lerp(lit.screenGlow, litTarget.screenGlow, k);
      lit.holoBoost = lerp(lit.holoBoost, litTarget.holoBoost, k);
      lit.bokehAlpha = lerp(lit.bokehAlpha, litTarget.bokehAlpha, k);
      lit.starAlpha = lerp(lit.starAlpha, litTarget.starAlpha, k);
      lit.nightFactor = lerp(lit.nightFactor, litTarget.nightFactor, k);
      lit.duskFactor = lerp(lit.duskFactor, litTarget.duskFactor, k);
      lit.interiorWarmLift = lerp(lit.interiorWarmLift, litTarget.interiorWarmLift, k);
    }

    for (const [aid, b] of bubblesByActor.entries()) {
      if (nowMs >= b.expiresAt) bubblesByActor.delete(aid);
    }

    const ts = layout.tileSize || 16;
    let barActive = false;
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
      if (a.activeEncounter && simTime >= a.activeEncounterUntil) {
        a.activeEncounter = false;
      }
      if (a.waveTimer > 0) a.waveTimer = Math.max(0, a.waveTimer - dt);
      if (a.wakeBounceTimer > 0) a.wakeBounceTimer = Math.max(0, a.wakeBounceTimer - dt);
      a.typingPhase += dt * (a.activity === "work_desk" && !a.moving ? 2.2 : 1.4);
      if (a.zone === "tavern" && !a.moving) barActive = true;

      const arrivedFinal = stepActorLocomotion25D(a, dt, nowMs, ts, anchors);
      if (arrivedFinal) {
        if (a.kind === "employee" && a.isAmbientRoaming) {
          a.isAmbientRoaming = false;
          a.nextAmbientRoamAt = simTime + 18 + Math.random() * 26;
        }
        if (a.zone === "tavern") {
          a.carryCup = true;
          brewBoostTimer = Math.max(brewBoostTimer, 4.5);
        } else if (a.activity === "work_desk") {
          a.carryCup = false;
        }
      }

      if (a.kind === "resident" && a.residentDef) {
        const def = a.residentDef;
        const rAnchor = residentAnchorById.get(a.id);
        if (!a.moving && nowMs >= a.nextResidentActionAt) {
          if (selectedNpcId === a.id || focusedNpcId === a.id) {
            a.nextResidentActionAt = nowMs + 6000;
          } else {
            const patrolSlots = Array.isArray(rAnchor?.patrolSlots) && rAnchor.patrolSlots.length > 1
              ? rAnchor.patrolSlots
              : null;
            if (patrolSlots) {
              let chosenSlotId = null;
              let chosenSlotObj = null;
              for (let step = 1; step <= patrolSlots.length; step++) {
                const candIdx = (a.patrolIdx + step) % patrolSlots.length;
                const candId = patrolSlots[candIdx];
                const candObj = layout.slots?.[candId];
                if (!candObj || candObj.zone === "bedroom" || String(candId).startsWith("bedroom_bed_")) continue;
                if (candId === a.slotId) continue;
                const occ = anchors.getSlotOccupants(candId);
                if (occ.length === 0 || candId === rAnchor?.slotId) {
                  a.patrolIdx = candIdx;
                  chosenSlotId = candId;
                  chosenSlotObj = candObj;
                  break;
                }
              }
              if (!chosenSlotObj) {
                const fallbackIdx = (a.patrolIdx + 1) % patrolSlots.length;
                const fallbackId = patrolSlots[fallbackIdx];
                const fallbackObj = layout.slots?.[fallbackId];
                if (fallbackObj && fallbackObj.zone !== "bedroom" && !String(fallbackId).startsWith("bedroom_bed_")) {
                  a.patrolIdx = fallbackIdx;
                  chosenSlotId = fallbackId;
                  chosenSlotObj = fallbackObj;
                }
              }
              if (chosenSlotObj && chosenSlotId) {
                const nextPatrolAct = chosenSlotObj.seated
                  ? (chosenSlotObj.activityHint || "sit_coffee")
                  : (a.id === "resident:tavern_keeper" ? "idle" : (def.defaultActivity || "stroll"));
                a.activity = nextPatrolAct;
                commandActorToZone(a, chosenSlotObj.zone, {
                  preferredSlotId: chosenSlotId,
                  activity: nextPatrolAct,
                  run: false,
                });
              }
            } else {
              const dirs = ["down", "left", "down", "right"];
              a.patrolIdx = (a.patrolIdx + 1) % dirs.length;
              a.dir = dirs[a.patrolIdx];
              a.face = dirToCompatFace(a.dir);
            }
            a.nextResidentActionAt =
              a.id === "resident:tavern_keeper"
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
            }) || pickOfficeFallbackLine(cat, Math.floor(nowMs / 1000) + a.seed);
          if (text) {
            pushBubble({ actorId: a.id, style: "speech", text, durationMs: 4200, priority: 1 }, nowMs);
          }
          const quietAutoKeeper = residentMode === "auto" && countEffectiveCitizensForResidents() >= 3 && a.id === "resident:tavern_keeper";
          a.nextResidentBubbleAt = nowMs + (quietAutoKeeper ? 40000 : 19000) + (a.seed % 14000);
        }
      } else if (a.kind === "employee" && simTime >= a.nextAmbientRoamAt && isAmbientRoamEligible(a)) {
        if (tryStartAmbientRoam(a, simTime, activeAmbientRoamers, maxAmbientRoamers)) {
          activeAmbientRoamers++;
        }
      }
    }

    // Espresso steam curls above espresso bar counter
    if (barActive) brewBoostTimer = Math.max(brewBoostTimer, 1.6);
    if (brewBoostTimer > 0) brewBoostTimer = Math.max(0, brewBoostTimer - dt);
    const ebCounter = layout.espressoBar?.counter;
    const steamRate = reducedMotion ? 1.5 : brewBoostTimer > 0 ? 7.5 : 2.6;
    if (ebCounter && Math.random() < steamRate * dt) {
      gridToWorld25DInto(ebCounter.gx + ebCounter.gw * 0.36, ebCounter.gy + 0.35, 1.15, ptScratchA);
      spawnSteamCurl(ptScratchA.x, ptScratchA.y);
    }
    for (let i = 0; i < MAX_STEAM; i++) {
      const b = i * STEAM_STRIDE;
      const maxL = steamPool[b + 4];
      if (maxL <= 0) continue;
      const l = steamPool[b + 3] + dt;
      if (l >= maxL) {
        steamPool[b + 4] = 0;
      } else {
        steamPool[b + 3] = l;
        steamPool[b + 2] += dt * 22;
      }
    }

    // Weather, lightning, confetti & fireworks
    const weather = townState.weather;
    const density = reducedMotion ? 0.35 : 1.0;

    if (weather === "thunder") {
      if (nextLightningAt <= 0) {
        nextLightningAt = nowMs + 3400 + Math.random() * 5200;
      } else if (nowMs >= nextLightningAt) {
        lightningDuration = 0.11 + Math.random() * 0.04;
        lightningAge = 0;
        lightningPeak = reducedMotion ? 0.06 : 0.17;
        nextLightningAt = nowMs + 6800 + Math.random() * 9200;
      }
      if (lightningAge < lightningDuration) {
        lightningAge += dt;
        const u = clamp(lightningAge / lightningDuration, 0, 1);
        const env = u < 0.18 ? u / 0.18 : Math.pow(1 - (u - 0.18) / 0.82, 2.2);
        lightningFlash = lightningPeak * env;
      } else {
        lightningFlash = 0;
      }
    } else {
      lightningFlash = 0;
      lightningAge = 1;
      nextLightningAt = 0;
    }

    if (!reducedMotion) {
      if (weather === "drizzle" || weather === "rain" || weather === "thunder") {
        const baseV = weather === "drizzle" ? 1.45 : weather === "rain" ? 2.55 : 3.55;
        const baseU = weather === "drizzle" ? -0.18 : weather === "rain" ? -0.34 : -0.52;
        for (let i = 0; i < MAX_EXT_WEATHER; i++) {
          const b = i * EXT_WEATHER_STRIDE;
          let u = extWeatherPool[b] + baseU * extWeatherPool[b + 2] * dt;
          let v = extWeatherPool[b + 1] - baseV * extWeatherPool[b + 3] * dt;
          if (u < 0) u += 1;
          else if (u >= 1) u -= 1;
          if (v < 0) v += 1;
          extWeatherPool[b] = u;
          extWeatherPool[b + 1] = v;
        }
      } else if (weather === "snow") {
        for (let i = 0; i < MAX_EXT_WEATHER; i++) {
          const b = i * EXT_WEATHER_STRIDE;
          const ph = extWeatherPool[b + 5] + dt * (1.25 + extWeatherPool[b + 2] * 0.55);
          extWeatherPool[b + 5] = ph;
          let u = extWeatherPool[b] + (Math.sin(ph) * 0.048 + 0.014) * dt;
          let v = extWeatherPool[b + 1] - (0.13 + extWeatherPool[b + 3] * 0.10) * dt;
          if (u < 0) u += 1;
          else if (u >= 1) u -= 1;
          if (v < 0) v += 1;
          extWeatherPool[b] = u;
          extWeatherPool[b + 1] = v;
        }
      } else if (weather === "sakura_wind") {
        for (let i = 0; i < MAX_EXT_WEATHER; i++) {
          const b = i * EXT_WEATHER_STRIDE;
          const ph = extWeatherPool[b + 5] + dt * 2.15;
          extWeatherPool[b + 5] = ph;
          let u = extWeatherPool[b] + (0.145 * extWeatherPool[b + 2] + Math.sin(ph) * 0.028) * dt;
          let v = extWeatherPool[b + 1] - (0.105 * extWeatherPool[b + 3] + Math.cos(ph * 0.85) * 0.022) * dt;
          if (u >= 1) u -= 1;
          else if (u < 0) u += 1;
          if (v < 0) v += 1;
          else if (v >= 1) v -= 1;
          extWeatherPool[b] = u;
          extWeatherPool[b + 1] = v;
        }
      } else if (weather === "breeze") {
        for (let i = 0; i < MAX_EXT_WEATHER; i++) {
          const b = i * EXT_WEATHER_STRIDE;
          const ph = extWeatherPool[b + 5] + dt * 2.5;
          extWeatherPool[b + 5] = ph;
          let u = extWeatherPool[b] + 0.25 * extWeatherPool[b + 2] * dt;
          let v = extWeatherPool[b + 1] + Math.sin(ph) * 0.032 * dt;
          if (u >= 1) u -= 1;
          if (v < 0.08) v = 0.92;
          else if (v > 0.96) v = 0.12;
          extWeatherPool[b] = u;
          extWeatherPool[b + 1] = v;
        }
      }
    }

    // Outdoor weather drift particles strictly in the exterior north/perimeter sky band
    if (weather === "breeze") {
      if (Math.random() < 5.0 * density * dt) {
        spawnParticle(
          Math.random() * WORLD_W * 0.85,
          40 + Math.random() * 240,
          46 + Math.random() * 34,
          12 + Math.random() * 14,
          2.8 + Math.random() * 1.4,
          3.4 + Math.random() * 1.0,
          PK_LEAF,
        );
      }
    } else if (weather === "sakura_wind") {
      if (Math.random() < 6.4 * density * dt) {
        spawnParticle(
          Math.random() * WORLD_W * 0.88,
          30 + Math.random() * 250,
          38 + Math.random() * 26,
          15 + Math.random() * 14,
          3.4 + Math.random() * 1.6,
          3.6 + Math.random() * 1.2,
          PK_PETAL,
        );
      }
    } else if (weather === "snow") {
      if (Math.random() < 4.2 * density * dt) {
        spawnParticle(
          Math.random() * WORLD_W,
          20 + Math.random() * 180,
          (Math.random() - 0.35) * 14,
          24 + Math.random() * 16,
          4.0 + Math.random() * 2.0,
          2.1 + Math.random() * 1.3,
          PK_SNOW,
        );
      }
    } else if (weather === "overcast_mist" || weather === "storm_fog") {
      const rate = weather === "storm_fog" ? 3.4 : 1.7;
      if (Math.random() < rate * density * dt) {
        spawnParticle(
          -80,
          40 + Math.random() * 250,
          22 + Math.random() * 14,
          (Math.random() - 0.5) * 4,
          5.6 + Math.random() * 2.4,
          46,
          PK_FOG,
        );
      }
    }

    if (nowMs < fireworksUntil && nowMs >= nextFireworkAt) {
      const fx = DIORAMA_BOUNDS.minX + 160 + Math.random() * (DIORAMA_BOUNDS.width - 320);
      const fy = 120 + Math.random() * 190;
      burstFirework(fx, fy);
      nextFireworkAt = nowMs + (reducedMotion ? 1150 : 520 + Math.random() * 460);
    }

    for (let i = 0; i < MAX_PARTICLES; i++) {
      const base = i * PARTICLE_STRIDE;
      const maxLife = particles[base + 5];
      if (maxLife <= 0) continue;
      const life = particles[base + 4] + dt;
      if (life >= maxLife) {
        particles[base + 5] = 0;
        continue;
      }
      particles[base + 4] = life;
      const kind = particles[base + 7];
      particles[base] += particles[base + 2] * dt;
      particles[base + 1] += particles[base + 3] * dt;
      if (kind >= PK_CONFETTI_0) {
        particles[base + 2] *= Math.pow(0.92, dt * 60);
        particles[base + 3] += 145 * dt;
      } else if (kind === PK_PETAL || kind === PK_LEAF) {
        particles[base + 1] += Math.sin(simTime * 3.4 + i) * 16 * dt;
      } else if (kind === PK_SNOW) {
        particles[base] += Math.sin(simTime * 1.9 + i * 1.3) * 14 * dt;
      }
    }

    // Gentle auto-follow in compact chat strip mode when idle
    if (stripMode && !camera.isInteracting() && nowMs - stripUserInteractedAt > 6000) {
      let focusActor = null;
      for (const a of actors.values()) {
        if (a.urgent || a.id === selectedNpcId) {
          focusActor = a;
          break;
        }
      }
      if (focusActor) {
        const rect = camera.getViewportRect();
        if (rect && rect.width > 0) {
          gridToWorld25DInto(focusActor.gx, focusActor.gy, 0.5, ptScratchA);
          const desiredCamX = rect.width * 0.5 - ptScratchA.x * cam.scale;
          cam.x += (desiredCamX - cam.x) * Math.min(1, dt * 2.2);
          camera.clampToBounds();
        }
      }
    }
  }

  // ============================================================================
  // 3/4 Manga Colleague & Depth-Sorted Scene Pipeline
  // ============================================================================

  function computeLampEmissiveScale() {
    if (cachedInkDark) return 1.0;
    const hr = ((Number(townState.townHour) || 0) % 24 + 24) % 24;
    const duskRamp = smoothRamp(15.15, 19.55, hr);
    const dawnRamp = 1 - smoothRamp(5.2, 8.0, hr);
    const solarDark = Math.max(duskRamp, dawnRamp, lit.nightFactor);
    const overcastLift = smoothRamp(0.030, 0.11, lit.darkOverlayA - solarDark * 0.14) * 0.32;
    const duskWeatherBump = solarDark > 0.05 && solarDark < 0.98
      ? clamp((lit.pendantGlow - (0.55 + 0.35 * solarDark)) * 0.24, 0, 0.07)
      : 0;
    return clamp(Math.max(solarDark + duskWeatherBump, overcastLift), 0, 1);
  }

  function computeBedroomLampScale() {
    const base = computeLampEmissiveScale();
    if (hasAnyBedroomSleeper()) return Math.max(base, 0.58);
    return base;
  }

  function drawFloatingZzz(wx, wy, phaseOffset = 0, scale = 1) {
    const t = reducedMotion ? 0.45 : (simTime * 0.55 + phaseOffset) % 1;
    ctx.save();
    for (let i = 0; i < 3; i++) {
      const u = (t + i * 0.33) % 1;
      const alpha = u < 0.2 ? u / 0.2 : u > 0.78 ? (1 - u) / 0.22 : 1;
      const zx = wx + (8 + u * 16) * scale + Math.sin(u * 5 + i) * 2.5 * scale;
      const zy = wy - (6 + u * 26) * scale;
      const fs = Math.round((8.5 + u * 4.5) * scale);
      ctx.font = `700 ${fs}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.globalAlpha = clamp(alpha * 0.85, 0, 0.9);
      ctx.strokeStyle = "#fffaf0";
      ctx.lineWidth = 2.4;
      ctx.strokeText("Z", zx, zy);
      ctx.fillStyle = "#5b6bc0";
      ctx.fillText("Z", zx, zy);
    }
    ctx.restore();
  }

  function getActorSeatKind(a) {
    if (a.moving) return a.isActuallyMoving ? "walk" : "stand";
    if (a.reservation?.overflow) return "stand";
    const slotId = a.slotId || "";
    const slot = slotId ? layout.slots?.[slotId] : null;
    // Strict seat verification: ONLY sit when physically stationed on a real `seated: true` furniture slot!
    if (!slot || !slot.seated) return "stand";
    if (Math.hypot((a.gx || 0) - (slot.tx + 0.5), (a.gy || 0) - (slot.ty + 0.5)) > 0.45) {
      return "stand";
    }
    if (slotId.startsWith("workshop_desk_")) return "sit_desk";
    if (slotId === "tavern_seat_1" || slotId === "tavern_seat_2" || slotId === "tavern_seat_3") return "sit_stool";
    if (slotId.startsWith("board_watch_") || slotId.startsWith("meeting_seat_")) return "sit_meet";
    if (slotId === "plaza_spot_1" || slotId === "plaza_spot_2" || slotId === "residence_sleep_1") return "sit_sofa";
    if (slotId === "plaza_spot_3" || slotId === "plaza_spot_4") return "sit_pouf";
    if (slotId === "tavern_seat_4" || slotId === "tavern_lounge_1") {
      return layout.espressoBar?.bistroTable ? "sit_bistro" : "stand";
    }
    return "stand";
  }

  function computeActorWorldPos(a, seatKind, out) {
    if (seatKind === "sit_sofa" && layout.lounge?.sofa) {
      const sf = layout.lounge.sofa;
      const gx = clamp(a.gx, sf.gx + 0.55, sf.gx + sf.gw - 0.55);
      const gy = sf.gy + 1.30;
      gridToWorld25DInto(gx, gy, 0, out);
      return out;
    }
    if (seatKind === "sit_desk") {
      // Position back-facing seated worker dead-center on their parallel-aligned desk & ergonomic chair!
      gridToWorld25DInto(a.gx, a.gy - 0.06, 0, out);
      out.x += getDeskPerspectiveOffsetX25D(layout, out.x, Math.floor(a.gy || 0));
      return out;
    }
    if (seatKind === "sit_meet" && a.dir === "up") {
      gridToWorld25DInto(a.gx, a.gy - 0.06, 0, out);
      return out;
    }
    if (seatKind === "sit_stool") {
      // Align cleanly onto the bar stool cushion (st.gy + 0.74) strictly in front of the espresso counter
      gridToWorld25DInto(a.gx, a.gy + 0.14, 0, out);
      return out;
    }
    if (seatKind === "sit_bistro") {
      gridToWorld25DInto(a.gx, a.gy + 0.06, 0, out);
      return out;
    }
    if (seatKind === "sit_pouf") {
      gridToWorld25DInto(a.gx, a.gy + 0.04, 0, out);
      return out;
    }
    if (!a.moving && a.slotId === "tavern_bar_1" && !a.reservation?.overflow) {
      // Stand upright right behind the terrazzo espresso bar counter (waist flush with countertop!)
      gridToWorld25DInto(a.gx, a.gy + 0.95, 0, out);
      return out;
    }
    gridToWorld25DInto(a.gx, a.gy, 0, out);
    return out;
  }

  function computeActorSortY(a, seatKind) {
    if (seatKind === "sit_sofa" && layout.lounge?.sofa) {
      // Locked band (#19): sofa (gy+0.85, sub 1) < sofa actor (gy+1.40, sub 2) < coffee table (ct.gy+0.85, sub 3)
      return ORIGIN_Y + (layout.lounge.sofa.gy + 1.40) * CELL_H;
    }
    if (seatKind === "sit_stool") {
      return ORIGIN_Y + (a.gy + 0.14) * CELL_H;
    }
    if (seatKind === "sit_bistro") {
      return ORIGIN_Y + (a.gy + 0.06) * CELL_H;
    }
    if (!a.moving && a.slotId === "tavern_bar_1" && !a.reservation?.overflow) {
      return ORIGIN_Y + (a.gy + 0.95) * CELL_H;
    }
    // Desk actor naturally sits at chairY + 0.50 -> strictly between desk (chairY - 0.10, sub 1) and chair_swivel_back (chairY + 0.62, sub 3)
    return ORIGIN_Y + a.gy * CELL_H;
  }

  function computeActorDepthScale(a, seatKind) {
    // Strict parallel-orthographic 3/4 projection: uniform 1.0 scale locked to scene props!
    const depthGy = seatKind === "sit_desk" ? Math.floor(a.gy || 0) : (a.gy || 12);
    return getDepthPerspectiveScale25D(depthGy);
  }

  function drawColleague(a) {
    const seatKind = getActorSeatKind(a);
    computeActorWorldPos(a, seatKind, ptScratchA);
    const wx = ptScratchA.x;
    const wy = ptScratchA.y;
    const depthScale = computeActorDepthScale(a, seatKind);

    const inTransit = Boolean(a.moving && a.path && a.pathIdx < a.path.length);
    colleagueEnvScratch.baseX = wx;
    colleagueEnvScratch.baseY = wy;
    colleagueEnvScratch.wx = wx;
    colleagueEnvScratch.wy = wy;
    colleagueEnvScratch.dir = a.dir || "down";
    colleagueEnvScratch.seatKind = seatKind;
    colleagueEnvScratch.isMoving = Boolean(a.moving && a.isActuallyMoving);
    colleagueEnvScratch.inTransit = inTransit;
    colleagueEnvScratch.walkLean = Number.isFinite(a.walkLean) ? a.walkLean : 0;
    colleagueEnvScratch.activity = a.activity || "idle";
    colleagueEnvScratch.simTime = simTime;
    colleagueEnvScratch.walkCycle = a.walkCycle || 0;
    colleagueEnvScratch.typingPhase = a.typingPhase || 0;
    colleagueEnvScratch.reducedMotion = reducedMotion;
    colleagueEnvScratch.lit = lit;
    colleagueEnvScratch.darkUi = cachedInkDark;
    colleagueEnvScratch.isSelected = selectedNpcId === a.id || focusedNpcId === a.id;
    colleagueEnvScratch.isHovered = hoveredHit?.id === a.id && (hoveredHit.kind === "npc" || hoveredHit.kind === "resident");
    colleagueEnvScratch.isPinned = pinnedIds.has(a.id);
    colleagueEnvScratch.isScheduledDoze = !a.moving && isActorScheduledResting(a);
    colleagueEnvScratch.drawFloatingZzz = drawFloatingZzz;
    colleagueEnvScratch.scale = depthScale;
    colleagueEnvScratch.zoom = cam.scale;
    colleagueEnvScratch.nightFactor = lit.nightFactor;
    colleagueEnvScratch.suppressProceduralFallback = isBrowserAssetMode;

    const cy = drawColleague25D(ctx, a, colleagueEnvScratch);
    const effFootY = Number.isFinite(cy) ? cy : wy;
    // Overflow sleeping bots (>4 beds, resting on lounge sofa) also display peaceful floating Zzz.
    if (a.sleeping && !a.moving && isActorScheduledResting(a) && !a.urgent) {
      drawFloatingZzz(wx + 12 * depthScale, effFootY - 90 * depthScale, a.phaseOffset || 0, 0.88 * depthScale);
    }

    // Sprite is ~106-110 * depthScale visual world px tall grounded at effFootY -> center at effFootY - 50 * depthScale
    const scr = worldToScreen(wx, effFootY - 50 * depthScale);
    a.screenBox.x = scr.x;
    a.screenBox.y = scr.y;
    a.screenBox.rx = Math.max(18, 26 * depthScale * cam.scale);
    a.screenBox.ry = Math.max(32, 52 * depthScale * cam.scale);
  }

  function drawBedSleeper(a, bed) {
    const ba = getMangaBedAnchors25D(bed);
    const breath = reducedMotion ? 0 : Math.sin(simTime * 1.9 + a.phaseOffset);
    bedSleeperEnvScratch.headX = ba.headX;
    bedSleeperEnvScratch.headY = ba.headY;
    bedSleeperEnvScratch.shoulderX = ba.shoulderX;
    bedSleeperEnvScratch.shoulderY = ba.shoulderY;
    bedSleeperEnvScratch.bedX = ba.wx - ba.bedW * 0.5;
    bedSleeperEnvScratch.bedY = ba.wy - ba.bedH;
    bedSleeperEnvScratch.bedW = ba.bedW;
    bedSleeperEnvScratch.bedH = ba.bedH;
    bedSleeperEnvScratch.breath = breath;
    bedSleeperEnvScratch.lit = lit;
    bedSleeperEnvScratch.darkUi = cachedInkDark;
    bedSleeperEnvScratch.lampOn = sceneStateScratch.bedroomLampScale > 0.2;
    bedSleeperEnvScratch.simTime = simTime;
    bedSleeperEnvScratch.scale = 1;
    bedSleeperEnvScratch.drawFloatingZzz = drawFloatingZzz;
    bedSleeperEnvScratch.suppressProceduralFallback = isBrowserAssetMode;

    drawLyingColleagueOnBed25D(ctx, a, bed, bedSleeperEnvScratch);

    const scr = worldToScreen(ba.headX, ba.headY + 12);
    a.screenBox.x = scr.x;
    a.screenBox.y = scr.y;
    a.screenBox.rx = Math.max(18, 28 * cam.scale);
    a.screenBox.ry = Math.max(18, 24 * cam.scale);
  }

  function collectAndDrawDepthSortedScene() {
    occupiedSlotsScratch.clear();
    occupyingActorByBedId.clear();

    for (const a of actors.values()) {
      if (!a.moving && a.slotId && !a.reservation?.overflow) occupiedSlotsScratch.add(a.slotId);
      const restBed = getActorRestingBed(a);
      if (restBed && !occupyingActorByBedId.has(restBed.id)) {
        a.screenBox.x = -9999;
        a.screenBox.y = -9999;
        occupyingActorByBedId.set(restBed.id, a);
      }
    }

    // Smooth swivel-chair gentle turn when desk becomes occupied/free
    for (let i = 0; i < (layout.desks?.length || 0); i++) {
      const desk = layout.desks[i];
      const occupied = occupiedSlotsScratch.has(desk.slotId);
      const curAng = chairAngles.get(desk.id) ?? 0.25;
      chairAngles.set(desk.id, lerp(curAng, occupied ? 0.0 : 0.28, 0.12));
    }

    // 1. Collect all layered manga scene furniture/props from `office-scene-25d.js`
    scenePropsScratch.length = 0;
    trophyWorldHitsScratch.length = 0;
    collectMangaSceneProps25D(layout, sceneStateScratch, scenePropsScratch);

    combinedDrawList.length = 0;
    for (let i = 0; i < scenePropsScratch.length; i++) {
      combinedDrawList.push(scenePropsScratch[i]);
    }

    // 2. Append live colleagues, residents & tucked-in bed sleepers into the unified Y-sort queue
    let poolIdx = 0;
    for (const a of actors.values()) {
      if (poolIdx >= MAX_ACTOR_POOL) break;
      const restBed = getActorRestingBed(a);
      if (restBed && occupyingActorByBedId.get(restBed.id) === a) {
        const ba = getMangaBedAnchors25D(restBed);
        const slot = actorDrawPool[poolIdx++];
        slot.kind = "bed_sleeper";
        // Shared single-source-of-truth band: bed_frame (sub 1) < sleeper (sub 2) < bed_duvet (sub 3)
        slot.sortY = ba.sleeperSortY;
        slot.subLayer = 2;
        slot.wx = ba.wx;
        slot.wy = ba.wy;
        slot.minX = ba.wx - ba.bedW;
        slot.maxX = ba.wx + ba.bedW;
        slot.minY = ba.wy - ba.bedH - 24;
        slot.maxY = ba.wy + 24;
        slot.actor = a;
        slot.bed = restBed;
        combinedDrawList.push(slot);
        continue;
      }

      const seatKind = getActorSeatKind(a);
      computeActorWorldPos(a, seatKind, ptScratchA);
      const slot = actorDrawPool[poolIdx++];
      slot.kind = "actor";
      slot.sortY = computeActorSortY(a, seatKind);
      slot.subLayer = 2;
      slot.wx = ptScratchA.x;
      slot.wy = ptScratchA.y;
      slot.minX = ptScratchA.x - 68;
      slot.maxX = ptScratchA.x + 68;
      slot.minY = ptScratchA.y - 144;
      slot.maxY = ptScratchA.y + 30;
      slot.actor = a;
      slot.bed = null;
      combinedDrawList.push(slot);
    }

    // 3. In-place insertion sort by monotonic `(sortY, subLayer)` (zero GC, ~O(N) on nearly-sorted scenes)
    const n = combinedDrawList.length;
    for (let i = 1; i < n; i++) {
      const cur = combinedDrawList[i];
      const curY = cur.sortY;
      const curSub = cur.subLayer || 0;
      let j = i - 1;
      while (j >= 0) {
        const prev = combinedDrawList[j];
        const py = prev.sortY;
        if (py < curY || (py === curY && (prev.subLayer || 0) <= curSub)) break;
        combinedDrawList[j + 1] = prev;
        j--;
      }
      combinedDrawList[j + 1] = cur;
    }

    // 4. Draw in exact back-to-front order with generous world-AABB viewport culling
    for (let i = 0; i < n; i++) {
      const item = combinedDrawList[i];
      const hasBounds = Number.isFinite(item.minX) && Number.isFinite(item.maxX) && Number.isFinite(item.minY) && Number.isFinite(item.maxY);
      if (hasBounds && !isWorldBoxVisible(item.minX, item.minY, item.maxX, item.maxY, 48)) {
        if (item.kind === "actor" || item.kind === "bed_sleeper") {
          item.actor.screenBox.x = -9999;
          item.actor.screenBox.y = -9999;
        }
        continue;
      }
      if (item.kind === "actor") {
        drawColleague(item.actor);
      } else if (item.kind === "bed_sleeper") {
        drawBedSleeper(item.actor, item.bed);
      } else {
        drawMangaProp25D(ctx, item, layout, sceneStateScratch);
      }
    }

    // 5. Collect clickable trophy hit targets in screen space
    const trophyPts = trophyWorldHitsScratch.length
      ? trophyWorldHitsScratch
      : (typeof getMangaTrophyHitPoints25D === "function" ? getMangaTrophyHitPoints25D(layout, trophies) : null);
    if (Array.isArray(trophyPts)) {
      for (let i = 0; i < trophyPts.length; i++) {
        const tp = trophyPts[i];
        if (!tp?.trophy) continue;
        const sc = worldToScreen(tp.wx, tp.wy);
        trophyScreenHits.push({
          trophy: tp.trophy,
          x: sc.x,
          y: sc.y,
          r: Math.max(13, (tp.radius || 14) * cam.scale),
        });
      }
    }
  }

  // ============================================================================
  // Zone Hover Highlight, Steam, Weather Particles, Drag Guide & Manga Overlays
  // ============================================================================

  function drawZoneHoverHighlight() {
    if (!hoveredHit || hoveredHit.kind !== "zone" || !hoveredHit.data?.bounds) return;
    const b = hoveredHit.data.bounds;
    gridToWorld25DInto(b.gx, b.gy, 0, ptScratchA);
    gridToWorld25DInto(b.gx + b.gw, b.gy + b.gh, 0, ptScratchB);
    const x = ptScratchA.x;
    const y = ptScratchA.y;
    const w = ptScratchB.x - x;
    const h = ptScratchB.y - y;
    if (!isWorldBoxVisible(x, y, x + w, y + h, 16)) return;

    const pulse = reducedMotion ? 0.85 : 0.74 + Math.sin(simTime * 4.5) * 0.22;
    const zCol = hoveredHit.color || getThemeColors().accent || "#2860e1";
    ctx.save();
    drawRoundedRectPath(ctx, x + 2, y + 2, Math.max(8, w - 4), Math.max(8, h - 4), 10);
    ctx.fillStyle = hexAlpha(zCol, 0.11 * pulse);
    ctx.fill();
    ctx.strokeStyle = hexAlpha(zCol, 0.72 * pulse);
    ctx.lineWidth = 2.0;
    ctx.setLineDash([7, 5]);
    ctx.lineDashOffset = reducedMotion ? 0 : -(simTime * 18);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
  }

  function drawEspressoSteam() {
    ctx.save();
    for (let i = 0; i < MAX_STEAM; i++) {
      const b = i * STEAM_STRIDE;
      const maxL = steamPool[b + 4];
      if (maxL <= 0) continue;
      const t = steamPool[b + 3] / maxL;
      const alpha = (t < 0.25 ? t / 0.25 : 1 - (t - 0.25) / 0.75) * 0.34;
      if (alpha <= 0.01) continue;
      const sx = steamPool[b] + Math.sin(simTime * 2.6 + steamPool[b + 5]) * steamPool[b + 6] * t;
      const sy = steamPool[b + 1] - steamPool[b + 2];
      const rad = steamPool[b + 7] * (0.7 + t * 0.85);
      if (!isWorldBoxVisible(sx - rad, sy - rad, sx + rad, sy + rad, 8)) continue;
      ctx.fillStyle = `rgba(255, 250, 242, ${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(sx, sy, rad, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  function drawWorldParticles() {
    const isStormFog = townState.weather === "storm_fog";
    let fogStamp;

    // Pass 1: Outdoor weather particles clipped cleanly to the exterior sky/window/terrace band (y <= 338)
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, WORLD_W, ORIGIN_Y + OFFICE_FLOOR_BOUNDS.minY * CELL_H);
    ctx.clip();
    for (let i = 0; i < MAX_PARTICLES; i++) {
      const base = i * PARTICLE_STRIDE;
      const maxLife = particles[base + 5];
      if (maxLife <= 0) continue;
      const kind = particles[base + 7];
      if (kind >= PK_CONFETTI_0) continue;
      const x = particles[base];
      const y = particles[base + 1];
      const size = particles[base + 6];
      const pad = size * 3 + 12;
      if (!isWorldBoxVisible(x - pad, y - pad, x + pad, y + pad)) continue;
      const t = particles[base + 4] / maxLife;
      const alpha = t < 0.15 ? t / 0.15 : t > 0.75 ? (1 - t) / 0.25 : 1;

      if (kind === PK_PETAL) {
        ctx.fillStyle = (i & 1) === 0
          ? `rgba(255, 206, 224, ${(alpha * 0.86).toFixed(2)})`
          : `rgba(255, 174, 202, ${(alpha * 0.78).toFixed(2)})`;
        ctx.beginPath();
        ctx.ellipse(x, y, size, size * 0.54, simTime * 2 + i, 0, Math.PI * 2);
        ctx.fill();
      } else if (kind === PK_LEAF) {
        ctx.fillStyle = `rgba(126, 184, 114, ${(alpha * 0.82).toFixed(2)})`;
        ctx.beginPath();
        ctx.ellipse(x, y, size * 1.15, size * 0.48, simTime * 1.9 + i, 0, Math.PI * 2);
        ctx.fill();
      } else if (kind === PK_SNOW) {
        ctx.fillStyle = `rgba(250, 253, 255, ${(alpha * 0.82).toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(x, y, size, 0, Math.PI * 2);
        ctx.fill();
      } else if (kind === PK_FOG) {
        if (fogStamp === undefined) {
          fogStamp = isStormFog ? stamps.stormMistVeil : stamps.mistVeil;
        }
        if (fogStamp) {
          ctx.save();
          ctx.globalAlpha = alpha * (isStormFog ? 0.24 : 0.16);
          ctx.drawImage(fogStamp, x - size * 2.6, y - size * 1.0, size * 5.2, size * 2.0);
          ctx.restore();
        } else {
          ctx.fillStyle = isStormFog
            ? `rgba(166, 156, 196, ${(alpha * 0.13).toFixed(2)})`
            : `rgba(222, 232, 240, ${(alpha * 0.11).toFixed(2)})`;
          ctx.beginPath();
          ctx.ellipse(x, y, size * 2.4, size * 0.9, 0, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    ctx.restore();

    // Pass 2: Unclipped celebration confetti & fireworks
    for (let i = 0; i < MAX_PARTICLES; i++) {
      const base = i * PARTICLE_STRIDE;
      const maxLife = particles[base + 5];
      if (maxLife <= 0) continue;
      const kind = particles[base + 7];
      if (kind < PK_CONFETTI_0) continue;
      const x = particles[base];
      const y = particles[base + 1];
      const size = particles[base + 6];
      const pad = size * 3 + 12;
      if (!isWorldBoxVisible(x - pad, y - pad, x + pad, y + pad)) continue;
      const t = particles[base + 4] / maxLife;
      const alpha = t < 0.15 ? t / 0.15 : t > 0.75 ? (1 - t) / 0.25 : 1;
      const col = CONFETTI_COLORS[(kind - PK_CONFETTI_0) % CONFETTI_COLORS.length];
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(simTime * 5 + i);
      ctx.globalAlpha = clamp(alpha, 0, 1);
      ctx.fillStyle = col;
      ctx.fillRect(-size * 0.5, -size * 0.35, size, size * 0.7);
      ctx.restore();
    }
  }

  function drawDragAssignGuide(nowMs) {
    if (!dragAssignGuide) return;
    const { fromX, fromY, toX, toY } = dragAssignGuide;
    const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.007);
    ctx.save();
    ctx.strokeStyle = getThemeColors().brass || "#d9ae62";
    ctx.lineWidth = 2.8;
    ctx.setLineDash([8, 5]);
    ctx.lineDashOffset = -(nowMs * 0.03);
    ctx.beginPath();
    ctx.moveTo(fromX, fromY);
    ctx.quadraticCurveTo((fromX + toX) * 0.5, Math.min(fromY, toY) - 48, toX, toY);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.strokeStyle = "#fde047";
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.ellipse(toX, toY, 18 + pulse * 4, 9 + pulse * 2, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  // Soft 2-layer crisp comic pill drop shadow — ZERO `ctx.shadowBlur`!
  function drawSoftPillShadow(x, y, w, h, r, isDark) {
    drawRoundedRectPath(ctx, x + 1.5, y + 3, w + 1, h + 1, r + 1);
    ctx.fillStyle = isDark ? "rgba(8, 12, 24, 0.34)" : "rgba(45, 34, 38, 0.13)";
    ctx.fill();
    drawRoundedRectPath(ctx, x + 0.5, y + 1.8, w, h, r);
    ctx.fillStyle = isDark ? "rgba(8, 12, 24, 0.24)" : "rgba(45, 34, 38, 0.10)";
    ctx.fill();
  }

  function drawEdgePointer(ex, ey, angle, actor, isDarkUI) {
    const label = `[!] ${actor.shortName || actor.name}`;
    ctx.font = '650 11.5px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
    const tw = Math.ceil(measureTextWidthCached(label));
    const pw = tw + 20;
    const ph = 26;
    const rx = Math.round(ex - pw * 0.5);
    const ry = Math.round(ey - ph * 0.5);

    const tipX = ex + Math.cos(angle) * (pw * 0.5 + 8);
    const tipY = ey + Math.sin(angle) * (ph * 0.5 + 8);
    ctx.fillStyle = "#ef4444";
    ctx.beginPath();
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(tipX - Math.cos(angle - 0.55) * 8.5, tipY - Math.sin(angle - 0.55) * 8.5);
    ctx.lineTo(tipX - Math.cos(angle + 0.55) * 8.5, tipY - Math.sin(angle + 0.55) * 8.5);
    ctx.closePath();
    ctx.fill();

    drawSoftPillShadow(rx, ry, pw, ph, 13, isDarkUI);
    drawRoundedRectPath(ctx, rx, ry, pw, ph, 13);
    ctx.fillStyle = isDarkUI ? "rgba(127, 29, 29, 0.95)" : "rgba(255, 244, 242, 0.97)";
    ctx.fill();
    ctx.strokeStyle = "#dc2626";
    ctx.lineWidth = 1.6;
    ctx.stroke();

    ctx.fillStyle = isDarkUI ? "#fecaca" : "#b91c1c";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, ex, ey + 0.5);

    edgePointerHits.push({ x: rx - 4, y: ry - 4, w: pw + 8, h: ph + 8, actorId: actor.id, actor });
  }

  function drawScreenOverlayUI(nowMs) {
    const vpW = canvasCssW;
    const vpH = canvasCssH;
    if (vpW <= 0 || vpH <= 0) return;

    edgePointerHits.length = 0;
    placedRectsScratch.length = 0;
    bubbleCandidatesScratch.length = 0;

    // Keep warm manga cream comic bubbles through dawn/day/dusk, soft warm parchment at night,
    // and only switch to dark ink bubbles when the app UI itself is in dark mode (`cachedInkDark`).
    const isDarkUI = cachedInkDark;
    const isNightParchment = !isDarkUI && lit.nightFactor > 0.55;

    if (!stripMode) {
      const dispatchW = Math.min(460, vpW - 24);
      placedRectsScratch.push(
        { x: 0, y: 0, w: Math.min(340, vpW * 0.42), h: 56 },
        { x: Math.max(0, vpW - 260), y: 0, w: 260, h: 56 },
        { x: Math.max(0, (vpW - dispatchW) * 0.5), y: Math.max(0, vpH - 74), w: dispatchW, h: 74 },
      );
    }

    for (const a of actors.values()) {
      const restBed = getActorRestingBed(a);
      let headSc;
      let actorDepthScale = 1;
      if (restBed) {
        const ba = getMangaBedAnchors25D(restBed);
        headSc = worldToScreen(ba.headX, ba.headY - 22);
      } else {
        const seatKind = getActorSeatKind(a);
        computeActorWorldPos(a, seatKind, ptScratchA);
        actorDepthScale = computeActorDepthScale(a, seatKind);
        // Crown sits ~104 * depthScale world px above foot anchor for the upgraded ~106-110px characters
        headSc = worldToScreen(ptScratchA.x, ptScratchA.y - 104 * actorDepthScale);
      }
      const onScreen = headSc.x >= 18 && headSc.x <= vpW - 18 && headSc.y >= 18 && headSc.y <= vpH - 12;

      if (!onScreen) {
        if (a.urgent) {
          const cx = vpW * 0.5;
          const cy = vpH * 0.5;
          const dx = headSc.x - cx;
          const dy = headSc.y - cy;
          const mx = 58;
          const my = stripMode ? 22 : 56;
          const tx = dx !== 0 ? (dx > 0 ? (vpW - mx - cx) / dx : (mx - cx) / dx) : Infinity;
          const ty = dy !== 0 ? (dy > 0 ? (vpH - my - cy) / dy : (my - cy) / dy) : Infinity;
          const t = Math.min(Math.abs(tx), Math.abs(ty));
          drawEdgePointer(clamp(cx + dx * t, mx, vpW - mx), clamp(cy + dy * t, my, vpH - my), Math.atan2(dy, dx), a, isDarkUI);
        }
        continue;
      }

      const b = bubblesByActor.get(a.id);
      if (a.urgent) {
        // Keep crisp daylight between the downward bubble tail and the world-space [!] pill halo at all zoom levels
        const urgentLift = Math.max(30, Math.ceil(24 * actorDepthScale * cam.scale + 12));
        bubbleCandidatesScratch.push({
          actor: a,
          anchorX: headSc.x,
          anchorY: headSc.y - urgentLift,
          style: "shout",
          text: b?.text || (a.task?.title ? `需要确认：${a.task.title.slice(0, 12)}` : "需要你确认一下！"),
          emote: "alert",
          priority: 10,
          alpha: 1,
        });
      } else if (b) {
        const rem = Math.max(0, (b.expiresAt - nowMs) * 0.001);
        const age = Math.max(0, (nowMs - b.createdAt) * 0.001);
        bubbleCandidatesScratch.push({
          actor: a,
          anchorX: headSc.x,
          anchorY: headSc.y - 10,
          style: b.style,
          text: b.text,
          emote: b.emote,
          priority: b.priority + (a.id === selectedNpcId ? 3 : 0),
          alpha: clamp(Math.min(age / 0.22, rem / 0.35), 0.05, 1),
        });
      }
    }

    bubbleCandidatesScratch.sort((x, y) => y.priority - x.priority);

    const fontSize = stripMode ? 11 : 12;
    const maxTextW = stripMode ? 148 : 196;
    const maxLines = stripMode ? 1 : 2;
    ctx.font = `500 ${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`;

    for (let ci = 0; ci < bubbleCandidatesScratch.length; ci++) {
      const c = bubbleCandidatesScratch[ci];
      const isEmoteOnly = c.style === "emote" || !c.text;
      let bw;
      let bh;
      let lines = [];
      if (isEmoteOnly) {
        bw = 32;
        bh = 26;
      } else {
        lines = wrapBubbleTextCached(c.text, maxTextW - (c.emote ? 18 : 12), maxLines);
        let maxLw = 0;
        for (let li = 0; li < lines.length; li++) {
          const lw = Math.ceil(measureTextWidthCached(lines[li]));
          if (lw > maxLw) maxLw = lw;
        }
        bw = Math.max(54, Math.min(238, maxLw + 28 + (c.emote ? 10 : 0)));
        bh = lines.length * (fontSize + 5) + 13;
      }

      const baseX = c.anchorX - bw * 0.5;
      const baseY = c.anchorY - bh - 10;
      const minY = stripMode ? 6 : 16;
      const maxY = Math.max(minY, vpH - bh - (stripMode ? 8 : 78));

      let chosen = null;
      for (let oi = 0; oi < 7; oi++) {
        let ox = 0;
        let oy = 0;
        if (oi === 1) { oy = -bh - 8; }
        else if (oi === 2) { ox = 44; oy = -8; }
        else if (oi === 3) { ox = -44; oy = -8; }
        else if (oi === 4) { oy = -bh * 2 - 16; }
        else if (oi === 5) { ox = 68; oy = -bh - 8; }
        else if (oi === 6) { ox = -68; oy = -bh - 8; }
        const rx = clamp(baseX + ox, 12, Math.max(12, vpW - bw - 12));
        const ry = clamp(baseY + oy, minY, maxY);
        let hit = false;
        for (let pi = 0; pi < placedRectsScratch.length; pi++) {
          const pr = placedRectsScratch[pi];
          if (rx < pr.x + pr.w + 6 && rx + bw + 6 > pr.x && ry < pr.y + pr.h + 6 && ry + bh + 6 > pr.y) {
            hit = true;
            break;
          }
        }
        if (!hit) {
          chosen = { x: rx, y: ry, w: bw, h: bh };
          break;
        }
      }
      if (!chosen) continue;
      placedRectsScratch.push(chosen);

      // Manga speech / thought / shout bubble: warm cream `#fffaf0` (soft parchment `#faf0df` at night) + espresso ink `#2d2226`
      ctx.save();
      ctx.globalAlpha = c.alpha;
      drawSoftPillShadow(chosen.x, chosen.y, chosen.w, chosen.h, 13, isDarkUI);

      const bg = c.actor.urgent
        ? (isDarkUI ? "rgba(127, 29, 29, 0.96)" : (isNightParchment ? "#fceae6" : "#fff3f2"))
        : c.style === "thought"
          ? (isDarkUI ? "rgba(24, 34, 58, 0.94)" : (isNightParchment ? "#edf1fb" : "#f5f8ff"))
          : (isDarkUI ? "rgba(22, 28, 46, 0.94)" : (isNightParchment ? "#faf0df" : "#fffaf0"));
      const border = c.actor.urgent
        ? (isDarkUI ? "rgba(248, 113, 113, 0.88)" : "#dc2626")
        : isDarkUI
          ? (c.style === "thought" ? "rgba(186, 212, 255, 0.36)" : "rgba(255, 228, 182, 0.34)")
          : "#2d2226";

      drawRoundedRectPath(ctx, chosen.x, chosen.y, chosen.w, chosen.h, 13);
      ctx.fillStyle = bg;
      ctx.fill();
      ctx.strokeStyle = border;
      ctx.lineWidth = c.actor.urgent ? 1.75 : 1.5;
      ctx.stroke();

      const px = clamp(c.anchorX, chosen.x + 14, chosen.x + chosen.w - 14);
      if (c.style === "thought") {
        ctx.fillStyle = bg;
        ctx.strokeStyle = border;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.arc(px, chosen.y + chosen.h + 4.5, 2.8, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(px - 2.2, chosen.y + chosen.h + 9.5, 1.7, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else {
        ctx.fillStyle = bg;
        ctx.beginPath();
        ctx.moveTo(px - 5.5, chosen.y + chosen.h - 1.2);
        ctx.lineTo(px + 5.5, chosen.y + chosen.h - 1.2);
        ctx.lineTo(px, chosen.y + chosen.h + 6.0);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = border;
        ctx.lineWidth = c.actor.urgent ? 1.65 : 1.45;
        ctx.lineJoin = "round";
        ctx.beginPath();
        ctx.moveTo(px - 5.5, chosen.y + chosen.h - 0.3);
        ctx.lineTo(px, chosen.y + chosen.h + 6.0);
        ctx.lineTo(px + 5.5, chosen.y + chosen.h - 0.3);
        ctx.stroke();
      }

      if (isEmoteOnly) {
        drawVectorEmote(ctx, c.emote || "sparkle", chosen.x + chosen.w * 0.5, chosen.y + chosen.h * 0.5, 13, simTime);
      } else {
        let textX = chosen.x + 19;
        if (c.emote) {
          drawVectorEmote(ctx, c.emote, chosen.x + 14, chosen.y + chosen.h * 0.5, 12, simTime);
          textX = chosen.x + 25;
        } else {
          ctx.fillStyle = c.actor.hex;
          ctx.beginPath();
          ctx.arc(chosen.x + 11, chosen.y + chosen.h * 0.5, 3.2, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.fillStyle = c.actor.urgent && isDarkUI ? "#fff1f2" : (isDarkUI ? "#f4f7ff" : "#2d2226");
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        const lineH = fontSize + 5;
        const startY = chosen.y + chosen.h * 0.5 - ((lines.length - 1) * lineH) * 0.5 + 0.5;
        for (let li = 0; li < lines.length; li++) {
          ctx.fillText(lines[li], textX, startY + li * lineH, chosen.w - (textX - chosen.x) - 10);
        }
      }
      ctx.restore();
    }

    // Hover-Only Minimal Manga Frosted Tag (NO permanent dark nameplates, ZERO shadowBlur!)
    if (!stripMode && hoveredHit && !camera.isInteracting()) {
      const title = hoveredHit.title || "";
      const sub = hoveredHit.subtitle ? ` · ${hoveredHit.subtitle}` : "";
      if (title) {
        ctx.save();
        ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
        const titleW = measureTextWidthCached(title);
        ctx.font = '500 11.5px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
        const subW = sub ? measureTextWidthCached(sub) : 0;
        const pw = Math.ceil(titleW + subW + 32);
        const ph = 28;
        const ax = hoveredHit.screenX ?? lastPointerLocal.x;
        const ay = hoveredHit.screenY ?? lastPointerLocal.y;
        const px = Math.round(clamp(ax - pw * 0.5, 12, Math.max(12, vpW - pw - 12)));
        const py = Math.round(clamp(ay - ph - 12, 12, Math.max(12, vpH - ph - 74)));

        drawSoftPillShadow(px, py, pw, ph, 14, isDarkUI);
        drawRoundedRectPath(ctx, px, py, pw, ph, 14);
        ctx.fillStyle = isDarkUI
          ? "rgba(22, 28, 46, 0.94)"
          : (isNightParchment ? "rgba(250, 240, 223, 0.96)" : "rgba(255, 250, 240, 0.96)");
        ctx.fill();
        ctx.strokeStyle = isDarkUI ? "rgba(255, 228, 182, 0.30)" : "rgba(45, 34, 38, 0.80)";
        ctx.lineWidth = 1.35;
        ctx.stroke();

        ctx.fillStyle = hoveredHit.color || getThemeColors().accent || "#2860e1";
        ctx.beginPath();
        ctx.arc(px + 12, py + ph * 0.5, 3.6, 0, Math.PI * 2);
        ctx.fill();

        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
        ctx.fillStyle = isDarkUI ? "#f4f7ff" : "#2d2226";
        ctx.fillText(title, px + 21, py + ph * 0.5 + 0.5);
        if (sub) {
          ctx.font = '500 11.5px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
          ctx.fillStyle = isDarkUI ? "#a9bad8" : "#6c5d63";
          ctx.fillText(sub, px + 21 + titleW, py + ph * 0.5 + 0.5);
        }
        ctx.restore();
      }
    }
  }

  // ============================================================================
  // Main Render Frame & 60fps Loop
  // ============================================================================

  function renderFrame(nowMs) {
    if (destroyed) return;
    if (canvasCssW <= 0 || canvasCssH <= 0) return;

    needsAssetRepaint = false;
    trophyScreenHits.length = 0;

    // Browser loading curtain: NEVER draw ugly procedural vector fallback boxes/stick-figures
    // while active illustrated WebP scene assets are still decoding!
    if (isBrowserAssetMode && !sceneReady) {
      syncSceneAssetPriority({ prioritize: false });
      if (!sceneReady) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = "source-over";
        ctx.fillStyle = cachedInkDark ? "#161b26" : "#f3efe7";
        ctx.fillRect(0, 0, canvasCssW, canvasCssH);
        return;
      }
    }

    if (isBrowserAssetMode && revealAlpha < 1) {
      if (reducedMotion || revealStartMs <= 0) {
        revealAlpha = 1;
      } else {
        const u = clamp((nowMs - revealStartMs) / 240, 0, 1);
        revealAlpha = u >= 1 ? 1 : 1 - Math.pow(1 - u, 3);
      }
    }

    const invScale = cam.scale > 0 ? 1 / cam.scale : 1;
    visMinX = -cam.x * invScale;
    visMaxX = (canvasCssW - cam.x) * invScale;
    visMinY = -cam.y * invScale;
    visMaxY = (canvasCssH - cam.y) * invScale;

    // Populate zero-GC shared scene state for `office-outer-25d.js` & `office-scene-25d.js`
    sceneStateScratch.simTime = simTime;
    sceneStateScratch.nowMs = nowMs;
    sceneStateScratch.lit = lit;
    sceneStateScratch.weather = townState.weather;
    sceneStateScratch.townHour = townState.townHour;
    sceneStateScratch.dayPhase = townState.dayPhase;
    sceneStateScratch.groupName = townState.groupName;
    sceneStateScratch.darkUi = cachedInkDark;
    sceneStateScratch.reducedMotion = reducedMotion;
    sceneStateScratch.stripMode = stripMode;
    sceneStateScratch.lightningFlash = lightningFlash;
    sceneStateScratch.placement = outerPlacement;
    sceneStateScratch.wallStyle = outerWallStyle;
    sceneStateScratch.visMinX = visMinX;
    sceneStateScratch.visMaxX = visMaxX;
    sceneStateScratch.visMinY = visMinY;
    sceneStateScratch.visMaxY = visMaxY;
    sceneStateScratch.camScale = cam.scale;
    sceneStateScratch.dpr = dpr;
    sceneStateScratch.hoveredHit = hoveredHit;
    sceneStateScratch.selectedNpcId = selectedNpcId;
    sceneStateScratch.focusedNpcId = focusedNpcId;
    sceneStateScratch.trophies = trophies;
    sceneStateScratch.hasBedroomSleeper = hasAnyBedroomSleeper();
    sceneStateScratch.lampEmissiveScale = computeLampEmissiveScale();
    sceneStateScratch.bedroomLampScale = computeBedroomLampScale();

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = rgbStr(lit.bgMid);
    ctx.fillRect(0, 0, canvasCssW, canvasCssH);

    // World-space 3/4 Manga Diorama Pass
    ctx.save();
    ctx.translate(cam.x, cam.y);
    ctx.scale(cam.scale, cam.scale);

    // Suppress backdrop-pass zone border so animated marching-ants hover renders cleanly once over rugs
    sceneStateScratch.hoveredHit = null;
    drawMangaBackdrop25D(ctx, layout, sceneStateScratch);
    sceneStateScratch.hoveredHit = hoveredHit;
    drawMangaZoneRugs25D(ctx, layout, sceneStateScratch);
    drawZoneHoverHighlight();
    drawDragAssignGuide(nowMs);
    collectAndDrawDepthSortedScene();
    drawEspressoSteam();
    drawMangaForegroundPass25D(ctx, layout, sceneStateScratch);
    drawWorldParticles();

    ctx.restore();

    if (lightningFlash > 0.004) {
      ctx.fillStyle = `rgba(228, 240, 255, ${(lightningFlash * 0.34).toFixed(3)})`;
      ctx.fillRect(0, 0, canvasCssW, canvasCssH);
    }

    drawScreenOverlayUI(nowMs);

    if (isBrowserAssetMode && revealAlpha < 0.999) {
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = clamp(1 - revealAlpha, 0, 1);
      ctx.fillStyle = cachedInkDark ? "#161b26" : "#f3efe7";
      ctx.fillRect(0, 0, canvasCssW, canvasCssH);
      ctx.restore();
    }
  }

  function scheduleNextTick(frameCostMs) {
    if (!running || destroyed || typeof requestAnimationFrame !== "function") return;
    const interactive = isCameraDragging || camera.isInteracting();
    const targetFrameMs = interactive ? 0 : (stripMode ? 50 : 33);
    if (targetFrameMs <= 0) {
      rafId = requestAnimationFrame(tick);
      return;
    }
    const delayMs = Math.max(8, Math.round(targetFrameMs - frameCostMs));
    frameTimerId = setTimeout(() => {
      frameTimerId = 0;
      if (!running || destroyed) return;
      rafId = requestAnimationFrame(tick);
    }, delayMs);
  }

  function tick(nowMs) {
    rafId = 0;
    if (!running || destroyed) return;
    const dt = lastFrameMs > 0 ? clamp((nowMs - lastFrameMs) * 0.001, 0.001, 0.08) : 0.016;
    lastFrameMs = nowMs;

    const workStart = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : nowMs;
    updateSimulation(dt, nowMs);
    renderFrame(nowMs);
    const frameCostMs = typeof performance !== "undefined" && typeof performance.now === "function" ? Math.max(0, performance.now() - workStart) : 0;

    scheduleNextTick(frameCostMs);
  }

  function startLoop() {
    if (running || destroyed || paused) return;
    running = true;
    lastFrameMs = 0;
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(tick);
    }
  }

  function stopLoop() {
    running = false;
    lastFrameMs = 0;
    townState.lastClockTickMs = 0;
    if (frameTimerId) {
      clearTimeout(frameTimerId);
      frameTimerId = 0;
    }
    if (rafId && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  // ============================================================================
  // Hit Testing (`pickAt`), Pointer Events & Viewport Summary
  // ============================================================================

  function zoneColorForAction(action) {
    switch (action) {
      case "territory_map": return "#2860e1";
      case "star_map": return "#7c3aed";
      case "tavern": return "#c97a3a";
      case "trophies": return "#d97706";
      case "board": return "#e11d48";
      case "desks": return "#0f766e";
      case "bedroom": return "#6366f1";
      default: return getThemeColors().accent || "#2860e1";
    }
  }

  function buildZoneHitResult(z, clientX, clientY, screenX, screenY) {
    const parts = String(z.hoverLabel || z.label || "").split(" · ");
    return {
      kind: "zone",
      id: z.id,
      title: parts[0] || z.label || "",
      subtitle: parts[1] || "",
      color: zoneColorForAction(z.action),
      clientX,
      clientY,
      screenX,
      screenY,
      zone: z.zone,
      action: z.action,
      data: z,
    };
  }

  function pickAt(clientX, clientY, isTouch = false) {
    const rect = camera.getViewportRect();
    const localX = rect ? clientX - rect.left : clientX;
    const localY = rect ? clientY - rect.top : clientY;

    // 1. Off-screen urgent [!] directional edge pointers
    for (let i = edgePointerHits.length - 1; i >= 0; i--) {
      const ep = edgePointerHits[i];
      if (localX >= ep.x && localX <= ep.x + ep.w && localY >= ep.y && localY <= ep.y + ep.h) {
        return {
          kind: "edge_pointer",
          id: ep.actorId,
          title: ep.actor.name,
          subtitle: ep.actor.urgent ? "点击定位待确认任务" : "点击定位同事建议",
          color: ep.actor.urgent ? "#ef4444" : "#0284c7",
          clientX,
          clientY,
          screenX: ep.x + ep.w * 0.5,
          screenY: ep.y,
          data: ep.actor,
        };
      }
    }

    // 2. Live colleagues & residents (frontmost first: largest gy)
    sortedActorsScratch.length = 0;
    for (const a of actors.values()) sortedActorsScratch.push(a);
    sortedActorsScratch.sort((a, b) => (b.gy - a.gy) || (b.screenBox.y - a.screenBox.y));

    const minRx = isTouch ? 24 : 16;
    const minRy = isTouch ? 30 : 24;
    let matchedActor = null;
    let bestTouchD2 = Infinity;
    for (let i = 0; i < sortedActorsScratch.length; i++) {
      const a = sortedActorsScratch[i];
      const b = a.screenBox;
      const dx = (localX - b.x) / Math.max(minRx, b.rx);
      const dy = (localY - b.y) / Math.max(minRy, b.ry);
      const d2 = dx * dx + dy * dy;
      if (d2 <= 1.15) {
        if (!isTouch) {
          matchedActor = a;
          break;
        }
        if (d2 < bestTouchD2) {
          bestTouchD2 = d2;
          matchedActor = a;
        }
      }
    }
    if (matchedActor) {
      const a = matchedActor;
      const b = a.screenBox;
      const zoneLabel = OFFICE_ZONE_LABELS[a.zone] || "";
      const restBed = getActorRestingBed(a);
      const actLabel = a.kind === "resident"
        ? (a.title || "工作室常驻伙伴")
        : a.task?.title
          ? `任务：${a.task.title.slice(0, 14)}`
          : restBed
            ? `${restBed.label} · ${a.restState === "nap" ? "午休中" : "安睡中"}`
            : (a.activity === "sleep" && a.zone !== "bedroom" ? "正在休息区安睡" : (ACTIVITY_LABELS_OFFICE[a.activity] || zoneLabel));
      return {
        kind: a.kind === "resident" ? "resident" : "npc",
        id: a.id,
        title: a.name,
        subtitle: actLabel,
        color: a.hex,
        clientX,
        clientY,
        screenX: b.x,
        screenY: b.y - b.ry + 4,
        zone: a.zone,
        data: a,
      };
    }

    // 3. Individual trophies on shelf
    for (let i = trophyScreenHits.length - 1; i >= 0; i--) {
      const th = trophyScreenHits[i];
      if (Math.hypot(localX - th.x, localY - th.y) <= Math.max(isTouch ? 22 : 0, th.r)) {
        return {
          kind: "trophy",
          id: th.trophy.id,
          title: th.trophy.title || "工作室荣誉展品",
          subtitle: th.trophy.subtitle || "点击查看详情",
          color: "#d97706",
          clientX,
          clientY,
          screenX: th.x,
          screenY: th.y - 10,
          zone: "trophy_shelf",
          action: "trophies",
          data: th.trophy,
        };
      }
    }

    // 4. Elevated interactive prop bounds in 3/4 world space (whiteboard, sprint board, conference table, trophy shelf, etc.)
    const wp = camera.screenToWorld(clientX, clientY);
    const pad = isTouch ? 12 : 4;
    for (let i = 0; i < interactivePropBounds.length; i++) {
      const pb = interactivePropBounds[i];
      if (!pb) continue;
      if (wp.x >= pb.minX - pad && wp.x <= pb.maxX + pad && wp.y >= pb.minY - pad && wp.y <= pb.maxY + pad) {
        const z = (layout.interactiveZones || []).find((iz) => iz.id === pb.id) || pb;
        const sc = worldToScreen(pb.cx ?? (pb.minX + pb.maxX) * 0.5, pb.minY);
        return buildZoneHitResult(z, clientX, clientY, sc.x, sc.y);
      }
    }

    // 5. Floor interactive zones mapped cleanly via inverse 3/4 transform
    const gp = worldToGrid25D(wp.x, wp.y);
    const inMainFloor =
      gp.gx >= OFFICE_FLOOR_BOUNDS.minX &&
      gp.gx <= OFFICE_FLOOR_BOUNDS.maxX + 1 &&
      gp.gy >= OFFICE_FLOOR_BOUNDS.minY &&
      gp.gy <= OFFICE_FLOOR_BOUNDS.maxY + 1;
    const inAnnexFloor =
      gp.gx >= OFFICE_ANNEX_BOUNDS.outerMinX &&
      gp.gx <= OFFICE_ANNEX_BOUNDS.outerMaxX + 1 &&
      gp.gy >= OFFICE_ANNEX_BOUNDS.outerMinY &&
      gp.gy <= OFFICE_ANNEX_BOUNDS.outerMaxY + 1;
    if (inMainFloor || inAnnexFloor) {
      const rawZone = getInteractiveZoneAt(layout, gp.gx, gp.gy);
      if (rawZone) {
        return buildZoneHitResult(rawZone, clientX, clientY, localX, localY - 8);
      }
    }
    return null;
  }

  function toHoverTarget(hit) {
    if (!hit || hit.kind === "edge_pointer") return null;
    return {
      kind: hit.kind,
      id: hit.id,
      title: hit.title,
      subtitle: hit.subtitle,
      color: hit.color,
      clientX: hit.clientX,
      clientY: hit.clientY,
      zone: hit.zone,
      action: hit.action,
    };
  }

  function onCanvasClick(e) {
    if (!sceneReady || camera.isClickSuppressed()) return;
    const isTouch = e?.pointerType === "touch" || (camera.getLastTouchAt() > 0 && nowMsSafe() - camera.getLastTouchAt() < 600);
    const hit = pickAt(e.clientX, e.clientY, isTouch);
    if (!hit) {
      callbacks.onSelectEmpty?.();
      return;
    }

    if (hit.kind === "edge_pointer") {
      flyToNpc(hit.id);
      callbacks.onClickAlertPointer?.({ id: hit.data.id, name: hit.data.name });
      return;
    }
    if (hit.kind === "npc") {
      selectedNpcId = hit.id;
      callbacks.onSelectNpc?.({ id: hit.data.id, name: hit.data.name, zone: hit.data.zone, activity: hit.data.activity });
      scheduleViewportSummary();
      return;
    }
    if (hit.kind === "resident") {
      callbacks.onSelectResident?.({ id: hit.data.id, name: hit.data.name, zone: hit.data.zone });
      const text =
        pickResidentLine(hit.id, "greeting", { townHour: townState.townHour, weather: townState.weather }) ||
        pickOfficeFallbackLine("greeting", hit.data.seed + Math.floor(nowMsSafe() / 1000));
      pushBubble({ actorId: hit.id, style: "speech", text, emote: "heart", durationMs: 3800, priority: 4 });
      return;
    }
    if (hit.kind === "trophy") {
      callbacks.onSelectTrophy?.(hit.data);
      return;
    }
    if (hit.kind === "zone" && hit.data) {
      const z = hit.data;
      callbacks.onSelectZone?.({
        id: z.id,
        zone: z.zone,
        action: z.action,
        label: z.label,
        hoverLabel: z.hoverLabel,
        bounds: z.bounds,
        centerX: z.centerX,
        centerY: z.centerY,
        cameraPreset: z.cameraPreset,
      });
      callbacks.onSelectBuilding?.({
        id: z.id,
        zone: z.zone,
        action: officeActionToBuildingAction(z.action),
        label: z.label,
        hoverTag: z.hoverLabel,
      });
    }
  }

  function getIdleCanvasCursor() {
    if (isCameraDragging) return "grabbing";
    return camera.isPanEnabled?.() ? "grab" : "default";
  }

  function syncCanvasCursor() {
    if (canvas.style) {
      canvas.style.cursor = hoveredHit ? "pointer" : getIdleCanvasCursor();
    }
  }

  function onCanvasPointerMove(e) {
    if (e.pointerType === "touch") return;
    if (!sceneReady) return;
    const rect = camera.getViewportRect();
    lastPointerLocal = {
      x: rect ? e.clientX - rect.left : e.clientX,
      y: rect ? e.clientY - rect.top : e.clientY,
      clientX: e.clientX,
      clientY: e.clientY,
    };
    if (camera.isInteracting()) return;

    const hit = pickAt(e.clientX, e.clientY, false);
    const prevKey = hoveredHit ? `${hoveredHit.kind}:${hoveredHit.id}` : "";
    const nextKey = hit ? `${hit.kind}:${hit.id}` : "";
    hoveredHit = hit;
    syncCanvasCursor();
    if (prevKey !== nextKey) callbacks.onHoverChange?.(toHoverTarget(hoveredHit));
  }

  function onCanvasPointerLeave() {
    if (hoveredHit) {
      hoveredHit = null;
      callbacks.onHoverChange?.(null);
    }
    syncCanvasCursor();
  }

  // ============================================================================
  // Camera Navigation Helpers & Viewport Summary
  // ============================================================================

  function setViewportInsets(insets = {}) {
    const nextTop = Number.isFinite(insets?.top) ? Math.max(0, insets.top) : 0;
    const nextRight = Number.isFinite(insets?.right) ? Math.max(0, insets.right) : 0;
    const nextBottom = Number.isFinite(insets?.bottom) ? Math.max(0, insets.bottom) : 0;
    const nextLeft = Number.isFinite(insets?.left) ? Math.max(0, insets.left) : 0;
    if (
      nextTop === viewportInsets.top &&
      nextRight === viewportInsets.right &&
      nextBottom === viewportInsets.bottom &&
      nextLeft === viewportInsets.left
    ) {
      return;
    }
    viewportInsets = { top: nextTop, right: nextRight, bottom: nextBottom, left: nextLeft };
    camera.clampToBounds();
    if (nextBottom > 0 && focusedNpcId && actors.has(focusedNpcId) && !stripMode) {
      flyToNpc(focusedNpcId);
    }
  }

  function flyToNpc(employeeId) {
    const a = actors.get(employeeId);
    if (!a) return;
    const restBed = getActorRestingBed(a);
    let wp;
    if (restBed) {
      const ba = getMangaBedAnchors25D(restBed);
      wp = { x: ba.wx, y: ba.wy - 34 };
    } else {
      wp = gridToWorld25D(a.gx, a.gy, 0.9);
    }
    const rect = camera.getViewportRect();
    const effMin = getEffectiveCameraMinScale();
    const base = computeOverviewScale(rect);
    const maxFly = Math.max(2.6, cameraScaleMax * 0.96);
    const hasBottomSheet = !stripMode && viewportInsets.bottom > 0 && rect && rect.height > 0;
    const flyOpts = {
      duration: 340,
      minScale: effMin,
      maxScale: cameraScaleMax,
    };
    let targetScale;
    if (stripMode) {
      targetScale = cam.scale;
    } else if (hasBottomSheet) {
      const availH = Math.max(0, rect.height - viewportInsets.top - viewportInsets.bottom);
      const centerY = availH > 0
        ? viewportInsets.top + availH * 0.52
        : Math.max(24, (rect.height - viewportInsets.bottom) * 0.5);
      flyOpts.centerY = centerY;
      // Solve minimum zoom scale so `wp.y` reaches `centerY` under `OUTER_RENDER_RECT.maxY` zero-void clamping.
      const needScale = wp.y < OUTER_RENDER_RECT.maxY - 1
        ? (rect.height - centerY) / (OUTER_RENDER_RECT.maxY - wp.y)
        : 1.5;
      const minFocusScale = Math.max(effMin, base * 1.55, 1.35);
      targetScale = clamp(Math.max(cam.scale, minFocusScale, needScale), minFocusScale, maxFly);
    } else {
      targetScale = clamp(Math.max(cam.scale, base * 1.65), Math.max(effMin, 1.15), maxFly);
    }
    camera.flyTo(wp.x, wp.y, targetScale, flyOpts);
  }

  function flyToZone(zoneId) {
    const z = layout.zones?.[zoneId];
    if (!z) return;
    const wp = gridToWorld25D(z.centerX, z.centerY, 0.35);
    const rect = camera.getViewportRect();
    const effMin = getEffectiveCameraMinScale();
    const base = computeOverviewScale(rect);
    const maxFly = Math.max(2.4, cameraScaleMax * 0.90);
    const targetScale = stripMode ? cam.scale : clamp(base * 1.55, Math.max(effMin, 1.05), maxFly);
    camera.flyTo(wp.x, wp.y, targetScale, {
      duration: 340,
      minScale: effMin,
      maxScale: cameraScaleMax,
    });
  }

  function flyToPreset(presetId) {
    if (!presetId || presetId === "overview") {
      resetCamera(true);
      return;
    }
    const preset = layout.cameraPresets?.[presetId];
    if (!preset) {
      resetCamera(true);
      return;
    }
    const wp = gridToWorld25D(preset.gx, preset.gy, 0.35);
    const rect = camera.getViewportRect();
    const effMin = getEffectiveCameraMinScale();
    const base = computeOverviewScale(rect);
    const zoomFactor = preset.zoom ? Math.max(1.32, preset.zoom * 1.05) : 1.55;
    const maxFly = Math.max(2.4, cameraScaleMax * 0.92);
    const targetScale = clamp(base * zoomFactor, Math.max(effMin, 1.05), maxFly);
    camera.flyTo(wp.x, wp.y, targetScale, {
      duration: 360,
      minScale: effMin,
      maxScale: cameraScaleMax,
    });
  }

  function resetCamera(animate = false) {
    const rect = camera.getViewportRect(true);
    const vw = rect?.width || canvasCssW || 1280;
    const vh = rect?.height || canvasCssH || 720;
    if (vw < 20 || vh < 20) return;

    const limits = syncCameraScaleLimits({ width: vw, height: vh });
    const effMin = getEffectiveCameraMinScale();

    if (stripMode) {
      camera.flyTo(DIORAMA_BOUNDS.centerX, DIORAMA_BOUNDS.centerY + 42, limits.fitScale, {
        instant: !animate,
        duration: 280,
        minScale: effMin,
        maxScale: cameraScaleMax,
      });
      return;
    }

    const fitScale = Math.max(effMin, limits.fitScale);
    camera.flyTo(DIORAMA_BOUNDS.centerX, DIORAMA_BOUNDS.centerY - 10, fitScale, {
      instant: !animate,
      duration: 320,
      minScale: effMin,
      maxScale: cameraScaleMax,
    });
  }

  function restoreCamera(camState, opts = {}) {
    const animate = opts?.animate !== false;
    if (!camState || typeof camState !== "object" || (camState.style && camState.style !== "25d")) {
      resetCamera(animate);
      return;
    }
    const rawX = camState.x;
    const rawY = camState.y;
    const rawZoom = camState.zoom !== undefined ? camState.zoom : camState.scale;
    if (!Number.isFinite(rawX) || !Number.isFinite(rawY) || !Number.isFinite(rawZoom) || rawZoom <= 0) {
      resetCamera(animate);
      return;
    }

    const rect = camera.getViewportRect(true);
    if (rect && rect.width > 0 && rect.height > 0) {
      syncCameraScaleLimits(rect);
    }
    const effMin = getEffectiveCameraMinScale();
    const targetZoom = clamp(rawZoom, effMin, cameraScaleMax);
    const duration = Number.isFinite(opts?.duration) ? Math.max(0, opts.duration) : 460;

    if (rect && rect.width > 0 && rect.height > 0) {
      const cxVp = rect.width * 0.5;
      const cyVp = rect.height * 0.5;
      const targetWorldX = (cxVp - rawX) / rawZoom;
      const targetWorldY = (cyVp - rawY) / rawZoom;
      camera.flyTo(targetWorldX, targetWorldY, targetZoom, {
        centerX: cxVp,
        centerY: cyVp,
        duration,
        instant: !animate,
        minScale: effMin,
        maxScale: cameraScaleMax,
      });
      return;
    }

    camera.stopInertia();
    cam.scale = targetZoom;
    cam.x = rawX;
    cam.y = rawY;
    scheduleViewportSummary();
  }

  function getViewportSummary() {
    const hidden = typeof document !== "undefined" ? Boolean(document.hidden) || paused : paused;
    const vis = camera.getVisibleWorldBounds();
    const visibleZoneSet = new Set();
    const visibleNpcIds = [];

    for (const z of Object.values(layout.zones || {})) {
      gridToWorld25DInto(z.centerX, z.centerY, 0.3, ptScratchA);
      if (ptScratchA.x >= vis.minX - 90 && ptScratchA.x <= vis.maxX + 90 && ptScratchA.y >= vis.minY - 90 && ptScratchA.y <= vis.maxY + 90) {
        visibleZoneSet.add(z.id);
      }
    }

    for (const a of actors.values()) {
      if (a.kind !== "employee") continue;
      gridToWorld25DInto(a.gx, a.gy, 0.5, ptScratchA);
      if (ptScratchA.x >= vis.minX - 48 && ptScratchA.x <= vis.maxX + 48 && ptScratchA.y >= vis.minY - 80 && ptScratchA.y <= vis.maxY + 48) {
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
  // Resize, Visibility Pause & Lifecycle
  // ============================================================================

  function resize() {
    const hasRectFn = typeof canvas.getBoundingClientRect === "function";
    const rect = hasRectFn
      ? canvas.getBoundingClientRect()
      : { width: canvas.width || 1280, height: canvas.height || 720 };
    const measuredW = rect.width || canvas.clientWidth || (hasRectFn ? 0 : (canvas.width || 1280));
    const measuredH = rect.height || canvas.clientHeight || (hasRectFn ? 0 : (canvas.height || 720));
    const layoutReady = measuredW >= 20 && measuredH >= 20;
    const w = Math.max(1, Math.round(measuredW || canvas.width || 1280));
    const h = Math.max(1, Math.round(measuredH || canvas.height || 720));
    const prevW = canvasCssW;
    const prevH = canvasCssH;
    const wasInteractive = prevW > 0 && prevH > 0 ? isMobileInteractiveViewport({ width: prevW, height: prevH }) : false;
    isMobilePerf = detectMobilePerf();
    const maxDpr = getMaxDpr();
    const nextDpr = Math.min(maxDpr, (typeof window !== "undefined" && window.devicePixelRatio) || 1);
    const needsInitialCamera = prevW === 0 || prevH === 0 || (!hasMeasuredLayout && layoutReady && stripUserInteractedAt === 0);

    canvasCssW = w;
    canvasCssH = h;
    if (layoutReady) hasMeasuredLayout = true;
    dpr = nextDpr;

    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    camera.measureViewportRect();

    const nowInteractive = isMobileInteractiveViewport({ width: w, height: h });
    const nowPortrait = w < h;
    const widthJumped = prevW > 0 && Math.abs(w - prevW) >= 80;
    const orientationFlipped =
      !stripMode && lastStablePortrait !== null && widthJumped && lastStablePortrait !== nowPortrait;
    if (needsInitialCamera || widthJumped || lastStablePortrait === null) {
      lastStablePortrait = nowPortrait;
    }

    if (needsInitialCamera || orientationFlipped || (wasInteractive && !nowInteractive && !stripMode && !focusedNpcId)) {
      resetCamera(false);
      if (orientationFlipped && focusedNpcId && actors.has(focusedNpcId)) {
        flyToNpc(focusedNpcId);
      }
    } else if (prevW > 0 && prevH > 0) {
      syncCameraScaleLimits({ width: w, height: h });
      cam.x += (w - prevW) * 0.5;
      cam.y += (h - prevH) * 0.5;
      const effMin = getEffectiveCameraMinScale();
      if (!stripMode && cam.scale < effMin) {
        const worldCx = (w * 0.5 - cam.x) / (cam.scale || 1);
        const worldCy = (h * 0.5 - cam.y) / (cam.scale || 1);
        cam.scale = effMin;
        cam.x = w * 0.5 - worldCx * cam.scale;
        cam.y = h * 0.5 - worldCy * cam.scale;
      }
      camera.clampToBounds();
    }
    syncCanvasCursor();
    if (needsAssetRepaint && !running && !paused) {
      renderFrame(nowMsSafe());
    }
  }

  function onVisibilityChange() {
    if (destroyed) return;
    if (typeof document !== "undefined" && document.hidden) {
      stopLoop();
      emitViewportSummaryNow();
    } else if (!paused) {
      cachedInkDark = isAppInkDark();
      startLoop();
      emitViewportSummaryNow();
    }
  }

  const reducedMotionQuery = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
  function onReducedMotionChange(e) {
    reducedMotion = Boolean(e?.matches);
  }

  let themeObserver = null;
  if (typeof MutationObserver !== "undefined" && typeof document !== "undefined" && document.documentElement) {
    try {
      themeObserver = new MutationObserver(() => {
        if (!destroyed) cachedInkDark = isAppInkDark();
      });
      themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    } catch {
      themeObserver = null;
    }
  }

  let resizeObserver = null;
  if (typeof ResizeObserver !== "undefined" && typeof canvas.addEventListener === "function") {
    try {
      resizeObserver = new ResizeObserver(() => {
        if (!destroyed) resize();
      });
      resizeObserver.observe(canvas);
    } catch {
      resizeObserver = null;
    }
  }

  if (typeof canvas.addEventListener === "function") {
    camera.attach(canvas);
    syncCanvasCursor();
    canvas.addEventListener("click", onCanvasClick);
    canvas.addEventListener("pointermove", onCanvasPointerMove, { passive: true });
    canvas.addEventListener("pointerleave", onCanvasPointerLeave);
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  reducedMotionQuery?.addEventListener?.("change", onReducedMotionChange);

  syncResidents(nowMsSafe());
  syncSceneAssetPriority({ prioritize: true, forceEmit: true });
  unsubscribeAssets = typeof initOffice25DAssets === "function"
    ? initOffice25DAssets(() => {
        if (destroyed) return;
        needsAssetRepaint = true;
        syncSceneAssetPriority({ prioritize: false });
        if (!running && !paused && canvasCssW > 0 && canvasCssH > 0) {
          renderFrame(nowMsSafe());
        }
      })
    : null;
  resize();
  if (typeof document === "undefined" || !document.hidden) {
    startLoop();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    stopLoop();
    clearTimeout(viewportDebounceTimer);
    if (typeof unsubscribeAssets === "function") {
      try {
        unsubscribeAssets();
      } catch {}
    }
    for (const s of activeScripts) {
      for (const tid of s.timers) clearTimeout(tid);
    }
    activeScripts.length = 0;
    camera.detach();
    if (canvas.style) canvas.style.cursor = "";
    if (typeof canvas.removeEventListener === "function") {
      canvas.removeEventListener("click", onCanvasClick);
      canvas.removeEventListener("pointermove", onCanvasPointerMove);
      canvas.removeEventListener("pointerleave", onCanvasPointerLeave);
    }
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    reducedMotionQuery?.removeEventListener?.("change", onReducedMotionChange);
    themeObserver?.disconnect();
    resizeObserver?.disconnect();
    anchors?.clear();
    actors.clear();
    bedById.clear();
    occupiedSlotsScratch.clear();
    occupyingActorByBedId.clear();
    bubblesByActor.clear();
    residentAnchorById.clear();
    residentHomeSlotIds.clear();
    textWidthCache.clear();
    bubbleWrapCache.clear();
    scenePropsScratch.length = 0;
    combinedDrawList.length = 0;
    interactivePropBounds = [];
  }

  // ============================================================================
  // Public `OfficeEngineAPI` Implementation (`style: "25d"`)
  // ============================================================================

  function setSelectedNpcId(id) {
    const prevId = selectedNpcId;
    selectedNpcId = id || null;
    if (prevId && prevId !== selectedNpcId) {
      const prevActor = actors.get(prevId);
      if (prevActor && prevActor.kind === "employee" && prevActor.nextAmbientRoamAt <= simTime) {
        prevActor.nextAmbientRoamAt = simTime + 8 + Math.random() * 12;
      }
    }
    scheduleViewportSummary();
  }

  function setHoveredNpc(id) {
    if (!id) {
      if (hoveredHit) {
        hoveredHit = null;
        callbacks.onHoverChange?.(null);
      }
      syncCanvasCursor();
      return;
    }
    const a = actors.get(id);
    if (!a) return;
    hoveredHit = {
      kind: a.kind === "resident" ? "resident" : "npc",
      id: a.id,
      title: a.name,
      subtitle: ACTIVITY_LABELS_OFFICE[a.activity] || OFFICE_ZONE_LABELS[a.zone] || "",
      color: a.hex,
      clientX: a.screenBox.x,
      clientY: a.screenBox.y,
      screenX: a.screenBox.x,
      screenY: a.screenBox.y - a.screenBox.ry + 4,
      zone: a.zone,
      data: a,
    };
    syncCanvasCursor();
    callbacks.onHoverChange?.(toHoverTarget(hoveredHit));
  }

  function setWeather(weatherId) {
    townState.weather = normalizeWeatherId(weatherId, townState.weather);
  }

  function setTimeOverride(hour) {
    if (hour === null || hour === undefined || !Number.isFinite(Number(hour))) {
      townState.timeOverrideHour = null;
      return;
    }
    const h = ((Number(hour) % 24) + 24) % 24;
    townState.timeOverrideHour = h;
    townState.townHour = h;
    townState.dayPhase = dayPhaseForOfficeHour(h);
    lightingInitialized = false;
  }

  return {
    get style() {
      return "25d";
    },
    applySnapshot,
    setSnapshot: applySnapshot,
    applyEvent,
    playEncounterScript,
    triggerBoardReactions,
    triggerFireworks,
    triggerConfetti,
    setLayout,
    getLayout() {
      return layout;
    },
    setWeather,
    setTimeOverride,
    flyToNpc,
    flyToZone,
    flyToPreset,
    resetCamera,
    restoreCamera,
    setViewportInsets,
    zoomBy(factor, opts) {
      camera.zoomBy(factor, opts);
    },
    getCamera() {
      const z = Number.isFinite(cam.scale) ? cam.scale : 1;
      const x = Number.isFinite(cam.x) ? cam.x : 0;
      const y = Number.isFinite(cam.y) ? cam.y : 0;
      return { style: "25d", x, y, zoom: z, scale: z };
    },
    setPinnedIds(ids) {
      pinnedIds.clear();
      if (ids) {
        for (const id of ids) pinnedIds.add(id);
      }
    },
    setSelectedNpcId,
    setSelectedNpc: setSelectedNpcId,
    setHoveredNpc,
    setFocusedNpcId(id) {
      const prevId = focusedNpcId;
      focusedNpcId = id || null;
      if (prevId && prevId !== focusedNpcId) {
        const prevActor = actors.get(prevId);
        if (prevActor && prevActor.kind === "employee" && prevActor.nextAmbientRoamAt <= simTime) {
          prevActor.nextAmbientRoamAt = simTime + 8 + Math.random() * 12;
        }
      }
      scheduleViewportSummary();
    },
    setShowResidents(visible) {
      showResidents = Boolean(visible);
      residentMode = showResidents ? (residentMode === "all" ? "all" : "auto") : "off";
      syncResidents(nowMsSafe());
    },
    setResidentMode(mode) {
      residentMode = normalizeResidentMode(mode, showResidents);
      showResidents = residentMode !== "off";
      syncResidents(nowMsSafe());
    },
    setStripMode(enabled) {
      const next = Boolean(enabled);
      if (next === stripMode) return;
      stripMode = next;
      camera.resetInteraction();
      syncCanvasCursor();
      resetCamera(false);
      emitViewportSummaryNow();
    },
    setDragAssignGuide(guide) {
      if (!guide) {
        dragAssignGuide = null;
        return;
      }
      let fromX = guide.fromX;
      let fromY = guide.fromY;
      if (guide.employeeId && actors.has(guide.employeeId)) {
        const a = actors.get(guide.employeeId);
        gridToWorld25DInto(a.gx, a.gy, 0.4, ptScratchA);
        fromX = ptScratchA.x;
        fromY = ptScratchA.y;
      }
      let toX = guide.toX;
      let toY = guide.toY;
      if (Number.isFinite(guide.clientX) && Number.isFinite(guide.clientY)) {
        const wp = camera.screenToWorld(guide.clientX, guide.clientY);
        toX = wp.x;
        toY = wp.y;
      }
      if (Number.isFinite(fromX) && Number.isFinite(fromY) && Number.isFinite(toX) && Number.isFinite(toY)) {
        dragAssignGuide = { fromX, fromY, toX, toY, employeeId: guide.employeeId || null };
      }
    },
    clearDragAssignGuide() {
      dragAssignGuide = null;
    },
    setGroupName(name) {
      townState.groupName = typeof name === "string" ? name.trim() : "";
    },
    setCallbacks(nextCallbacks) {
      callbacks = nextCallbacks || {};
      emitAssetLoadState(lastAssetLoadState, true);
    },
    getAssetLoadState() {
      return { ...lastAssetLoadState };
    },
    getViewportSummary,
    getState() {
      return {
        style: "25d",
        groupId: layout.groupId || townState.groupId,
        groupName: townState.groupName,
        layoutSeed: layout.layoutSeed,
        archetypeId: layout.archetypeId,
        themeId: layout.themeId,
        outerPlacementMode: outerPlacement.mode,
        outerPlacementLabel: outerPlacement.label,
        townHour: townState.townHour,
        townDay: townState.townDay,
        dayPhase: townState.dayPhase,
        scheduledRest: townState.scheduledRest,
        weather: townState.weather,
        stripMode,
        showResidents,
        residentMode,
        npcCount: actors.size,
        trophyCount: trophies.length,
      };
    },
    pickAt,
    resize,
    pause() {
      paused = true;
      camera.stopInertia();
      stopLoop();
      emitViewportSummaryNow();
    },
    resume() {
      paused = false;
      cachedInkDark = isAppInkDark();
      lastFrameMs = 0;
      townState.lastClockTickMs = nowMsSafe();
      if (typeof document === "undefined" || !document.hidden) {
        startLoop();
      }
      emitViewportSummaryNow();
    },
    destroy,
  };
}
