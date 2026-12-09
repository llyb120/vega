// Pure Canvas 2D HiDPI Real-Time 2.5D Isometric Vector Modern Office Engine for Vega (「一群一户」).
// Zero WebGL, zero external dependencies, 100% `OfficeEngineAPI` compliant.
//
// Extreme-60fps Zero-GC Rendering Architecture (< 3ms/frame with 20 citizens):
//   - Pre-baked 2x HiDPI Offscreen Static Floor & Plinth Cache (`floorCache`): 1 `drawImage` per frame for
//     cutaway plinth, ~288 oak floorboards w/ woodgrain highlights, terrazzo zone, tatami/stone room floor,
//     woven fringed rug, and wall contact AO shadows.
//   - Pre-baked 2x HiDPI Offscreen Curtain Wall Frame Cache (`wallFrameCache`): 1 `drawImage` per frame for
//     glass reflection bands, baseboard knee wall, plaster piers, graphite mullions, transom rails & framed art.
//   - Pre-baked 2x HiDPI Offscreen Vector Furniture & Plant Sprite Caches (`spriteCache`): desks (keyboard,
//     mouse pad, sticky notes, mug, lamp, monitor), espresso credenza (bean grinder, gooseneck kettle, shelf),
//     terrazzo island (dual-group machine, croissant tray, pastry cloche), sofa (throw blanket & cushions),
//     coffee table, poufs, chairs, stools, trophy shelf, whiteboard stand, segmented glass walls & plants.
//   - ZERO per-frame `ctx.shadowBlur` and ZERO per-frame `createLinearGradient` / `createRadialGradient`!
//     All glows, pendant light cones, sunbeams, vignettes & sky/backdrop strips use pre-baked offscreen stamps.
//   - Pre-allocated zero-GC entity pool + in-place insertion sort + flat Int32Array topological AABB sort
//     + fixed Float32Array steam / dust / weather / confetti / fireworks particle pools; DPR capped <= 2.

import {
  OFFICE_FLOOR_BOUNDS,
  OFFICE_THEMES,
  OFFICE_ZONE_LABELS,
  floorGridToIso,
  generateOfficeLayout,
  getInteractiveZoneAt,
  isoToFloorGrid,
  officeActionToBuildingAction,
} from "../../shared/office-layout";
import {
  TOWN_RESIDENTS,
  pickResidentLine as defaultPickResidentLine,
} from "../../shared/town-residents";
import { resolveTownAvatar as defaultResolveTownAvatar } from "./chibi-locomotion.js";
import {
  drawColleague25D,
  drawLyingColleagueOnBed25D,
  resolveColleaguePalette25D,
} from "./office-colleague-25d.js";
import {
  CORE_FOCUS_RECT,
  INT_WALL_H,
  OUTER_RENDER_RECT,
  blitOuterTiles25D,
  buildOuterCaches25D,
  drawFullBleedExterior25D,
  getExteriorClipPoly25D,
  paintInteriorPartitionWall25D,
  releaseOuterCaches25D,
} from "./office-outer-25d.js";
import { getOuterWallStyle, resolveOuterPlacement } from "./office-outer-plan.js";
import { createAnchorReservationRegistry, createTownPathfinder } from "./town-pathfinding.js";
import { createMapCamera } from "./use-map-camera.js";

// ============================================================================
// Constants & Isometric Projection Parameters (18 × 12 Iso Space)
// ============================================================================

const ISO_COLS = 18;
const ISO_ROWS = 12;
const TILE_W = 68;
const TILE_H = 34;
const ELEV = 36;
const WALL_H = 3.85;
const PLINTH_H = 0.68;
const CACHE_SCALE = 2; // Crisp 2x HiDPI pre-baked vector sprites & architectural layers

const DAY_CYCLE_DEFAULT_MS = 86_400_000; // Real-world 24h wall-clock cycle default
const NPC_BASE_WALK_SPEED = 42;
const NPC_RUN_SPEED = 70;
const VIEWPORT_DEBOUNCE_MS = 2000;

const MAX_PARTICLES = 320;
const PARTICLE_STRIDE = 8; // x, y, vx, vy, life, maxLife, size, kindColor
const MAX_STEAM = 32;
const STEAM_STRIDE = 8; // ix, iy, iz, life, maxLife, sway, amp, r
const DUST_COUNT = 36;
const DUST_STRIDE = 7; // ix, iy, iz, vx, vy, phase, size
const MAX_EXT_WEATHER = 128; // Shared zero-GC pool for NW (0..63) & NE (64..127) exterior vistas
const EXT_WEATHER_STRIDE = 7; // u, v, speedU, speedV, size, phase, variant

const TEXT_WIDTH_CACHE_MAX = 512;
const BUBBLE_WRAP_CACHE_MAX = 256;

const MAX_ENTITIES = 192;
const MAX_TOPO_EDGES = 12000;

const PK_PETAL = 2;
const PK_LEAF = 3;
const PK_SNOW = 4;
const PK_FOG = 5;
const PK_CONFETTI_0 = 10;

// Exact 13 locked `TownWeatherId` values (defined inline per contract #89)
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

// Entity render kinds for zero-closure dispatch
const EK_DESK = 1;
const EK_SWIVEL_CHAIR = 2;
const EK_GLASS_SEG = 3;
const EK_SPRINT_BOARD = 4;
const EK_CONF_TABLE = 5;
const EK_MEET_CHAIR = 6;
const EK_WHITEBOARD = 7;
const EK_TROPHY_SHELF = 8;
const EK_CREDENZA = 9;
const EK_ISLAND = 10;
const EK_BAR_STOOL = 11;
const EK_BISTRO_TABLE = 12;
const EK_SOFA = 13;
const EK_COFFEE_TABLE = 14;
const EK_POUF = 15;
const EK_FLOOR_LAMP = 16;
const EK_PLANT = 17;
const EK_ACTOR = 18;
const EK_BEDROOM_WALL = 19;
const EK_BED = 20;
const EK_NIGHTSTAND = 21;
const EK_BEDROOM_CURTAIN = 22;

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

const POT_HEX = Object.freeze({
  terracotta: { top: "#d0815b", left: "#be6f4a", right: "#a25a39" },
  ceramic_cream: { top: "#f0eae0", left: "#ded6c9", right: "#c8bfb0" },
  ceramic_sage: { top: "#8da78f", left: "#79937b", right: "#637b66" },
  matte_stone: { top: "#c7b296", left: "#b29c7e", right: "#988264" },
});

// Clean 4-tier architectural value separation per theme (verified |Δ lum(wood, pantryTile)| >= 0.14!)
const THEME_CRAFT_25D = Object.freeze({
  coastal: Object.freeze({
    planks: ["#e0cfb4", "#d9c6a8", "#d2be9e", "#ceb998", "#e5d5bc"],
    plankLine: "#a89172",
    pantryTile: "#96aab7",
    pantryTileAlt: "#8ea3b1",
    pantryGrout: "#748896",
    brassTrim: "#c8a464",
    meetFloor: "#c4d3dc",
    meetBorder: "#7a95a6",
    meetRugBase: "#8fa8b9",
    meetRugInner: "#e2ebf0",
    meetRugBorder: "#53738b",
    rugBase: "#8fa8b9",
    rugInner: "#e1eaf0",
    rugBorder: "#53738b",
    barFront: "#8b6f54",
    barFrontShade: "#705740",
    barGroove: "#523d2b",
    quartzTop: "#f6f7f8",
    quartzLeft: "#dde2e7",
    quartzRight: "#c7ced5",
    sofaMain: "#7fa0ba",
    sofaShade: "#6a8aa4",
    sofaDeep: "#56738c",
    sofaThrow: "#d97c64",
    pillows: ["#f4eee4", "#e6c896", "#46637d", "#d97c64"],
    deskMat: "#567084",
    deskMatBorder: "#3e5566",
    pedestal: "#ebe6dc",
    pedestalShade: "#d4cdc0",
    pedestalDeep: "#bfb7a8",
    shelfBack: "#e4e8eb",
    books: ["#486b86", "#d97c64", "#c9a66b", "#6e9284", "#ece6dc"],
  }),
  nordic: Object.freeze({
    planks: ["#dfc9a4", "#d6be96", "#ceb48b", "#c9ae84", "#e4cfa9"],
    plankLine: "#9f845e",
    pantryTile: "#92989f",
    pantryTileAlt: "#8a9097",
    pantryGrout: "#70767d",
    brassTrim: "#c9a45f",
    meetFloor: "#c5c3bc",
    meetBorder: "#8c887d",
    meetRugBase: "#a8a090",
    meetRugInner: "#eae5da",
    meetRugBorder: "#6f675a",
    rugBase: "#aba292",
    rugInner: "#ebe5d9",
    rugBorder: "#736a5c",
    barFront: "#8f6a47",
    barFrontShade: "#745335",
    barGroove: "#563b23",
    quartzTop: "#f6f4ef",
    quartzLeft: "#dfd9cf",
    quartzRight: "#cac3b7",
    sofaMain: "#8f9d8e",
    sofaShade: "#788677",
    sofaDeep: "#616f60",
    sofaThrow: "#c96b4b",
    pillows: ["#f4efe6", "#d9a95b", "#4e5c6e", "#c96b4b"],
    deskMat: "#5c6d63",
    deskMatBorder: "#425148",
    pedestal: "#eeeae2",
    pedestalShade: "#d8d1c5",
    pedestalDeep: "#c2baac",
    shelfBack: "#e6e1d7",
    books: ["#3b5f8a", "#c96b4b", "#7c9478", "#c8a258", "#ede8de"],
  }),
  kyoto: Object.freeze({
    planks: ["#d9c398", "#d0b88a", "#c6ad7f", "#c1a778", "#dfc99f"],
    plankLine: "#947a52",
    pantryTile: "#8a9286",
    pantryTileAlt: "#828a7e",
    pantryGrout: "#687064",
    brassTrim: "#ba9856",
    meetFloor: "#b9c4a4",
    meetBorder: "#5c6d52",
    meetRugBase: "#8e9e80",
    meetRugInner: "#e4e8da",
    meetRugBorder: "#536549",
    rugBase: "#9ca88f",
    rugInner: "#e8eadf",
    rugBorder: "#5c6f53",
    barFront: "#785234",
    barFrontShade: "#5f3f26",
    barGroove: "#442b18",
    quartzTop: "#f4f2eb",
    quartzLeft: "#dcd7ca",
    quartzRight: "#c7c1b2",
    sofaMain: "#7e9178",
    sofaShade: "#697b64",
    sofaDeep: "#53644f",
    sofaThrow: "#c9803c",
    pillows: ["#f3efe4", "#4b5c6b", "#c9803c", "#a3b597"],
    deskMat: "#546452",
    deskMatBorder: "#3c493b",
    pedestal: "#e8e2d4",
    pedestalShade: "#d1c9b7",
    pedestalDeep: "#bab19d",
    shelfBack: "#e2e0d2",
    books: ["#4d6e54", "#c9803c", "#4f5e70", "#b89a56", "#ece7da"],
  }),
  loft: Object.freeze({
    planks: ["#cec3b3", "#c5b9a7", "#bcb09d", "#b5a894", "#d5cab9"],
    plankLine: "#8d806e",
    pantryTile: "#7f858f",
    pantryTileAlt: "#777d87",
    pantryGrout: "#606670",
    brassTrim: "#c08d58",
    meetFloor: "#b4bac3",
    meetBorder: "#6f7784",
    meetRugBase: "#858f9d",
    meetRugInner: "#e0e4e9",
    meetRugBorder: "#4c5666",
    rugBase: "#8c96a4",
    rugInner: "#e2e5ea",
    rugBorder: "#4e5c70",
    barFront: "#6e4e36",
    barFrontShade: "#563b27",
    barGroove: "#3c2819",
    quartzTop: "#f3f0ea",
    quartzLeft: "#d9d3c9",
    quartzRight: "#c4bdb1",
    sofaMain: "#b57a4c",
    sofaShade: "#9a643b",
    sofaDeep: "#7f4f2c",
    sofaThrow: "#4f6684",
    pillows: ["#f2ede4", "#4f6684", "#8e5838", "#c8b9a4"],
    deskMat: "#495466",
    deskMatBorder: "#333c4b",
    pedestal: "#3f4654",
    pedestalShade: "#323845",
    pedestalDeep: "#252a35",
    shelfBack: "#dcd9d2",
    books: ["#c0683c", "#4b627f", "#6e7a6d", "#c29c5a", "#e8e3da"],
  }),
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

// Modern studio resident display names locked per contract #89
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

// Locked 5-phase real-world boundaries per contract #89:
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

function releaseOffscreenCanvas(c) {
  if (!c) return;
  try {
    c.width = 0;
    c.height = 0;
  } catch {}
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

function mixRgb(a, b, t) {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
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

// Smooth 2xH vertical gradient strip painter — ZERO `createLinearGradient` calls inside RAF!
function paintVerticalStrip2(strip, topRgb, botRgb) {
  const g = strip.ctx;
  const h = strip.canvas.height;
  const denom = Math.max(1, h - 1);
  for (let y = 0; y < h; y++) {
    const t = y / denom;
    const r = clamp(Math.round(topRgb[0] + (botRgb[0] - topRgb[0]) * t), 0, 255);
    const gr = clamp(Math.round(topRgb[1] + (botRgb[1] - topRgb[1]) * t), 0, 255);
    const b = clamp(Math.round(topRgb[2] + (botRgb[2] - topRgb[2]) * t), 0, 255);
    g.fillStyle = `rgb(${r},${gr},${b})`;
    g.fillRect(0, y, 2, 1);
  }
}

function paintVerticalStrip3(strip, topRgb, midRgb, botRgb, midStop = 0.55) {
  const g = strip.ctx;
  const h = strip.canvas.height;
  const denom = Math.max(1, h - 1);
  for (let y = 0; y < h; y++) {
    const u = y / denom;
    let r, gr, b;
    if (u <= midStop) {
      const t = u / midStop;
      r = topRgb[0] + (midRgb[0] - topRgb[0]) * t;
      gr = topRgb[1] + (midRgb[1] - topRgb[1]) * t;
      b = topRgb[2] + (midRgb[2] - topRgb[2]) * t;
    } else {
      const t = (u - midStop) / (1 - midStop);
      r = midRgb[0] + (botRgb[0] - midRgb[0]) * t;
      gr = midRgb[1] + (botRgb[1] - midRgb[1]) * t;
      b = midRgb[2] + (botRgb[2] - midRgb[2]) * t;
    }
    g.fillStyle = `rgb(${clamp(Math.round(r), 0, 255)},${clamp(Math.round(gr), 0, 255)},${clamp(Math.round(b), 0, 255)})`;
    g.fillRect(0, y, 2, 1);
  }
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

function gridDirToIsoFace(dir) {
  if (dir === "up") return "NE";
  if (dir === "left") return "NW";
  if (dir === "right") return "SE";
  return "SW";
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

function isoToWorld(ix, iy, iz = 0) {
  return {
    x: (ix - iy) * (TILE_W * 0.5),
    y: (ix + iy) * (TILE_H * 0.5) - iz * ELEV,
  };
}

function worldToIso(wx, wy) {
  const a = wx / (TILE_W * 0.5);
  const b = wy / (TILE_H * 0.5);
  return { ix: (a + b) * 0.5, iy: (b - a) * 0.5 };
}

function rectToIso(r) {
  const p0 = floorGridToIso(r.gx, r.gy, ISO_COLS, ISO_ROWS);
  const p1 = floorGridToIso(r.gx + r.gw, r.gy + r.gh, ISO_COLS, ISO_ROWS);
  return {
    x0: p0.ix,
    y0: p0.iy,
    x1: p1.ix,
    y1: p1.iy,
    w: p1.ix - p0.ix,
    d: p1.iy - p0.iy,
    cx: (p0.ix + p1.ix) * 0.5,
    cy: (p0.iy + p1.iy) * 0.5,
  };
}

function tileCenterToIso(gx, gy) {
  return floorGridToIso(gx + 0.5, gy + 0.5, ISO_COLS, ISO_ROWS);
}

// ============================================================================
// Context-Agnostic Isometric Drawing Primitives (used both for baking & live)
// ============================================================================

function drawPolyOn(g, pts, fill, stroke = null, lineWidth = 1) {
  g.beginPath();
  g.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y);
  g.closePath();
  if (fill) {
    g.fillStyle = fill;
    g.fill();
  }
  if (stroke) {
    g.strokeStyle = stroke;
    g.lineWidth = lineWidth;
    g.lineJoin = "round";
    g.stroke();
  }
}

function drawIsoBoxOn(g, ix, iy, iz, w, d, h, topCol, leftCol, rightCol, strokeCol = null, lw = 0.85) {
  const p000 = isoToWorld(ix, iy, iz);
  const p100 = isoToWorld(ix + w, iy, iz);
  const p110 = isoToWorld(ix + w, iy + d, iz);
  const p010 = isoToWorld(ix, iy + d, iz);
  const p001 = isoToWorld(ix, iy, iz + h);
  const p101 = isoToWorld(ix + w, iy, iz + h);
  const p111 = isoToWorld(ix + w, iy + d, iz + h);
  const p011 = isoToWorld(ix, iy + d, iz + h);
  drawPolyOn(g, [p010, p110, p111, p011], leftCol, strokeCol, lw);
  drawPolyOn(g, [p100, p110, p111, p101], rightCol, strokeCol, lw);
  drawPolyOn(g, [p001, p101, p111, p011], topCol, strokeCol, lw);
}

function drawIsoShadowOn(g, ix, iy, rx, alpha = 0.14) {
  const c = isoToWorld(ix, iy, 0.005);
  g.save();
  g.translate(c.x, c.y);
  g.scale(1, 0.5);
  g.beginPath();
  g.arc(0, 0, rx * TILE_W * 0.5, 0, Math.PI * 2);
  g.fillStyle = `rgba(26, 22, 18, ${alpha})`;
  g.fill();
  g.restore();
}

function drawIsoCylinderOn(g, ix, iy, iz, r, h, topCol, sideColL, sideColR, strokeCol = null) {
  const radX = r * TILE_W * 0.5;
  const radY = r * TILE_H * 0.5;
  const bot = isoToWorld(ix, iy, iz);
  const top = isoToWorld(ix, iy, iz + h);

  // Two-tone shaded cylinder body (zero per-frame gradient allocation when called live!)
  g.beginPath();
  g.ellipse(bot.x, bot.y, radX, radY, 0, 0, Math.PI);
  g.lineTo(top.x - radX, top.y);
  g.ellipse(top.x, top.y, radX, radY, 0, Math.PI, 0, true);
  g.closePath();
  g.fillStyle = sideColL;
  g.fill();

  // Right-side deeper volume shading half
  g.beginPath();
  g.ellipse(bot.x, bot.y, radX, radY, 0, 0, Math.PI * 0.5);
  g.lineTo(top.x, top.y + radY);
  g.ellipse(top.x, top.y, radX, radY, 0, Math.PI * 0.5, 0, true);
  g.closePath();
  g.fillStyle = sideColR;
  g.fill();

  if (strokeCol) {
    g.strokeStyle = strokeCol;
    g.lineWidth = 0.78;
    g.beginPath();
    g.ellipse(bot.x, bot.y, radX, radY, 0, 0, Math.PI);
    g.lineTo(top.x - radX, top.y);
    g.ellipse(top.x, top.y, radX, radY, 0, Math.PI, 0, true);
    g.closePath();
    g.stroke();
  }

  g.beginPath();
  g.ellipse(top.x, top.y, radX, radY, 0, 0, Math.PI * 2);
  g.fillStyle = topCol;
  g.fill();
  if (strokeCol) {
    g.strokeStyle = strokeCol;
    g.lineWidth = 0.78;
    g.stroke();
  }
}

// Soft 2-tier warm-charcoal contact AO shadow beneath rectangular iso furniture (pre-baked into spriteCache!)
function drawGroundedBoxShadowOn(g, x0, y0, x1, y1, strength = 1.0) {
  drawPolyOn(
    g,
    [
      isoToWorld(x0 - 0.04, y0 - 0.02),
      isoToWorld(x1 + 0.14, y0 - 0.02),
      isoToWorld(x1 + 0.14, y1 + 0.16),
      isoToWorld(x0 - 0.04, y1 + 0.16),
    ],
    `rgba(28, 22, 16, ${(0.075 * strength).toFixed(3)})`,
  );
  drawPolyOn(
    g,
    [
      isoToWorld(x0 + 0.02, y0 + 0.03),
      isoToWorld(x1 + 0.08, y0 + 0.03),
      isoToWorld(x1 + 0.08, y1 + 0.09),
      isoToWorld(x0 + 0.02, y1 + 0.09),
    ],
    `rgba(24, 18, 12, ${(0.145 * strength).toFixed(3)})`,
  );
}

// Delicate trailing mini-pothos vine for shelves & display units (pre-baked once!)
function drawTrailingPothosOn(g, ix, iy, iz, dropPx = 22) {
  drawIsoCylinderOn(g, ix, iy, iz, 0.075, 0.09, "#ece6db", "#d7cfc1", "#c2b8a8", "rgba(70,60,48,0.28)");
  const top = isoToWorld(ix, iy, iz + 0.09);
  g.fillStyle = "#487c50";
  g.beginPath();
  g.ellipse(top.x - 2.5, top.y - 1.5, 4.0, 2.3, -0.35, 0, Math.PI * 2);
  g.ellipse(top.x + 2.8, top.y - 1.8, 3.8, 2.2, 0.35, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = "#629c68";
  g.beginPath();
  g.ellipse(top.x, top.y - 3.0, 3.6, 2.1, 0, 0, Math.PI * 2);
  g.fill();
  // Two graceful trailing vines spilling softly down outer edge
  g.strokeStyle = "#3f6e46";
  g.lineWidth = 1.05;
  g.beginPath();
  g.moveTo(top.x + 2.2, top.y);
  g.quadraticCurveTo(top.x + 7.2, top.y + dropPx * 0.45, top.x + 4.8, top.y + dropPx);
  g.moveTo(top.x + 0.4, top.y + 1);
  g.quadraticCurveTo(top.x - 1.6, top.y + dropPx * 0.35, top.x + 0.8, top.y + dropPx * 0.68);
  g.stroke();
  const leaves = [
    [5.8, dropPx * 0.24, 0.45, "#508956"],
    [3.8, dropPx * 0.50, -0.40, "#649f69"],
    [6.6, dropPx * 0.72, 0.35, "#477b4d"],
    [4.6, dropPx * 0.96, -0.20, "#6ca870"],
    [-0.8, dropPx * 0.38, -0.50, "#5a935f"],
    [1.0, dropPx * 0.66, 0.30, "#4c8353"],
  ];
  for (const [dx, dy, rot, col] of leaves) {
    g.fillStyle = col;
    g.beginPath();
    g.ellipse(top.x + dx, top.y + dy, 2.7, 1.7, rot, 0, Math.PI * 2);
    g.fill();
  }
}

// ============================================================================
// Pre-Baked Offscreen Light / Cone / Vignette / Sunbeam Stamps (Built ONCE!)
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

  // Warm tungsten-gold glow stamp (peak alpha = 1.0 so draw globalAlpha IS effectivePeakAlpha — zero double-attenuation!)
  const glowWarm = makeRadialStamp(128, [
    [0.0, "rgba(255, 198, 42, 1.0)"],
    [0.36, "rgba(255, 180, 34, 0.62)"],
    [0.70, "rgba(244, 154, 28, 0.22)"],
    [1.0, "rgba(234, 140, 22, 0.0)"],
  ]);

  // Soft honey-amber ambient interior lift stamp (keeps evening/night/winter studio cozy without flattening lamp contrast)
  const glowAmbientWarm = makeRadialStamp(256, [
    [0.0, "rgba(255, 202, 88, 1.0)"],
    [0.45, "rgba(246, 180, 72, 0.48)"],
    [0.78, "rgba(236, 158, 56, 0.15)"],
    [1.0, "rgba(228, 146, 48, 0.0)"],
  ]);

  // Sapphire cyan glow stamp (monitors, holographic Territory Map; peak alpha = 1.0)
  const glowBlue = makeRadialStamp(128, [
    [0.0, "rgba(108, 178, 255, 1.0)"],
    [0.48, "rgba(68, 140, 246, 0.44)"],
    [1.0, "rgba(56, 122, 234, 0.0)"],
  ]);

  // Violet glow stamp (frosted Whiteboard; peak alpha = 1.0)
  const glowViolet = makeRadialStamp(128, [
    [0.0, "rgba(154, 122, 250, 1.0)"],
    [0.5, "rgba(120, 64, 232, 0.40)"],
    [1.0, "rgba(112, 54, 222, 0.0)"],
  ]);

  // Soft studio backdrop radial vignette stamps (day / dusk / night / ink-dark)
  const vigDay = makeRadialStamp(256, [
    [0.0, "rgba(255, 255, 255, 0.34)"],
    [0.55, "rgba(255, 255, 255, 0.08)"],
    [1.0, "rgba(176, 162, 144, 0.14)"],
  ]);
  const vigDusk = makeRadialStamp(256, [
    [0.0, "rgba(255, 186, 134, 0.24)"],
    [0.58, "rgba(86, 56, 78, 0.08)"],
    [1.0, "rgba(24, 16, 32, 0.22)"],
  ]);
  const vigNight = makeRadialStamp(256, [
    [0.0, "rgba(96, 122, 178, 0.26)"],
    [0.48, "rgba(44, 58, 96, 0.12)"],
    [1.0, "rgba(8, 12, 26, 0.26)"],
  ]);
  const vigInkDark = makeRadialStamp(256, [
    [0.0, "rgba(118, 112, 138, 0.22)"],
    [0.52, "rgba(40, 48, 72, 0.10)"],
    [1.0, "rgba(8, 11, 20, 0.28)"],
  ]);

  // Pre-baked pendant downward warm tungsten-gold light cone stamp (soft lateral feather, peak alpha = 1.0)
  let coneWarm = null;
  const coneOff = createOffscreenCanvas(144, 128);
  if (coneOff) {
    const { canvas, ctx: g } = coneOff;
    const grad = g.createLinearGradient(0, 0, 0, 128);
    grad.addColorStop(0.0, "rgba(255, 206, 50, 1.0)");
    grad.addColorStop(0.48, "rgba(252, 184, 38, 0.54)");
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
    // Smooth lateral feather so volumetric cones read soft rather than hard paper triangles
    g.globalCompositeOperation = "destination-in";
    const hMask = g.createLinearGradient(0, 0, 144, 0);
    hMask.addColorStop(0.0, "rgba(0, 0, 0, 0.0)");
    hMask.addColorStop(0.18, "rgba(0, 0, 0, 0.48)");
    hMask.addColorStop(0.38, "rgba(0, 0, 0, 0.94)");
    hMask.addColorStop(0.50, "rgba(0, 0, 0, 1.0)");
    hMask.addColorStop(0.62, "rgba(0, 0, 0, 0.94)");
    hMask.addColorStop(0.82, "rgba(0, 0, 0, 0.48)");
    hMask.addColorStop(1.0, "rgba(0, 0, 0, 0.0)");
    g.fillStyle = hMask;
    g.fillRect(0, 0, 144, 128);
    g.globalCompositeOperation = "source-over";
    coneWarm = canvas;
  }

  // Pre-baked soft floor sunlight beam stamp (vertical alpha falloff stretched onto floor quad)
  let sunbeam = null;
  const sunOff = createOffscreenCanvas(64, 128);
  if (sunOff) {
    const { canvas, ctx: g } = sunOff;
    const grad = g.createLinearGradient(0, 0, 0, 128);
    grad.addColorStop(0.0, "rgba(255, 240, 200, 0.90)");
    grad.addColorStop(0.52, "rgba(252, 228, 178, 0.40)");
    grad.addColorStop(1.0, "rgba(248, 218, 162, 0.0)");
    g.fillStyle = grad;
    g.fillRect(0, 0, 64, 128);
    sunbeam = canvas;
  }

  // Lazy weather-only stamps (allocated only if the matching weather actually renders)
  let rainbowArcBuilt = false;
  let rainbowArcCache = null;
  let mistVeilBuilt = false;
  let mistVeilCache = null;
  let stormMistVeilBuilt = false;
  let stormMistVeilCache = null;

  // Pre-baked soft floor cloud-shadow sweep stamp (`partly_cloudy`)
  const cloudShadow = makeEllipticalStamp(192, 96, [
    [0.0, "rgba(58, 78, 108, 0.20)"],
    [0.52, "rgba(68, 88, 118, 0.10)"],
    [1.0, "rgba(68, 88, 118, 0.0)"],
  ]);

  // Reusable 2x32 vertical gradient strips (painted directly on RGB change — ZERO per-frame createLinearGradient!)
  const backdropStrip = createOffscreenCanvas(2, 32);
  const skyStrip = createOffscreenCanvas(2, 32);
  const seaStrip = createOffscreenCanvas(2, 24);

  return {
    glowWarm,
    glowAmbientWarm,
    glowBlue,
    glowViolet,
    vigDay,
    vigDusk,
    vigNight,
    vigInkDark,
    coneWarm,
    sunbeam,
    get rainbowArc() {
      if (!rainbowArcBuilt) {
        rainbowArcBuilt = true;
        const rbOff = createOffscreenCanvas(320, 160);
        if (rbOff) {
          const { canvas, ctx: g } = rbOff;
          const cx = 160;
          const cy = 162;
          const bands = [
            [134, "rgba(255, 152, 166, 0.36)"],
            [127, "rgba(255, 198, 142, 0.36)"],
            [120, "rgba(255, 238, 152, 0.36)"],
            [113, "rgba(156, 232, 186, 0.36)"],
            [106, "rgba(142, 212, 255, 0.36)"],
            [99,  "rgba(168, 180, 255, 0.32)"],
            [92,  "rgba(212, 174, 255, 0.28)"],
          ];
          g.lineWidth = 7.4;
          g.lineCap = "round";
          for (const [rad, col] of bands) {
            g.strokeStyle = col;
            g.beginPath();
            g.arc(cx, cy, rad, Math.PI * 1.06, Math.PI * 1.94);
            g.stroke();
          }
          g.globalCompositeOperation = "destination-in";
          const fade = g.createLinearGradient(0, 18, 0, 158);
          fade.addColorStop(0.0, "rgba(255, 255, 255, 0.96)");
          fade.addColorStop(0.56, "rgba(255, 255, 255, 0.78)");
          fade.addColorStop(0.86, "rgba(255, 255, 255, 0.22)");
          fade.addColorStop(1.0, "rgba(255, 255, 255, 0.0)");
          g.fillStyle = fade;
          g.fillRect(0, 0, 320, 160);
          g.globalCompositeOperation = "source-over";
          rainbowArcCache = canvas;
        }
      }
      return rainbowArcCache;
    },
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
    cloudShadow,
    backdropStrip,
    skyStrip,
    seaStrip,
    lastBackdropKey: "",
    lastSkyKey: "",
    lastSeaKey: "",
  };
}

// Module-level shared stamp singleton (guarded against swapped document/OffscreenCanvas in tests)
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
// Smooth 5-Phase Real-World Lighting Stops (Locked per #89)
// 05:30-08:29 dawn | 08:30-16:59 day | 17:00-19:29 dusk | 19:30-21:29 evening | 21:30-05:29 night
// Evening & night stay warm, inviting, atmospheric, and clearly readable (never pitch black!)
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

// Frozen RGB palette targets & scratch buffers for 100% zero-GC `sampleTargetLighting`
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
const W_RGB_DAY_FALLBACK = [230, 237, 244];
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
    bgTop: [223, 236, 245],
    bgMid: [237, 234, 224],
    bgBot: [228, 220, 206],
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
    case "sun":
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

  // Harmonize `ink-dark` theme smoothly with a cozy ambient interior lift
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
// Crisp Vector Emote Icons & Bubble Word Wrapper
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
      ctx.fillStyle = "#a1623a";
      drawRoundedRectPath(ctx, -r * 0.58, -r * 0.22, r * 1.0, r * 0.88, 2);
      ctx.fill();
      ctx.strokeStyle = "#a1623a";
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

  // Module-shared global glow / cone / vignette / sunbeam / weather stamps (ZERO per-frame gradients or rebuild on switch!)
  const stamps = getSharedPrebakedStamps();

  // Bounded `ctx.measureText` width & wrapped-bubble caches (max 512 / 256 entries, keyed by `font|text`)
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

  // Cached `ink-dark` flag updated via MutationObserver (ZERO per-frame DOM reads inside RAF!)
  let cachedInkDark = isAppInkDark();

  // Derived layout geometry + offscreen static caches rebuilt on `setLayout`
  let pathfinder = null;
  let anchors = null;
  let geo = null;
  let outerPlacement = resolveOuterPlacement(layout);
  let outerWallStyle = getOuterWallStyle(outerPlacement);
  let outerCaches = null; // { backTiles, frontTiles, nightGlows, cacheScale, mode, themeId }
  let lastOuterCacheScale = 0;
  let lastSpriteCacheScale = 0;
  let floorCache = null; // fallback only when offscreen outer cache unavailable
  let wallFrameCache = null; // { canvas, ox, oy, w, h }
  const spriteCache = new Map(); // key -> { canvas, ox, oy, w, h }
  const residentAnchorById = new Map(); // residentId -> anchor object (O(1) lookup, zero per-frame `.find()`)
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

  // Zero-GC Typed-Array Particle Pools (Weather/Confetti/Fireworks, Espresso Steam, Dust Motes)
  const particles = new Float32Array(MAX_PARTICLES * PARTICLE_STRIDE);
  let particleCursor = 0;

  const steamPool = new Float32Array(MAX_STEAM * STEAM_STRIDE);
  let steamCursor = 0;
  let brewBoostTimer = 5.0;

  const dustPool = new Float32Array(DUST_COUNT * DUST_STRIDE);
  for (let i = 0; i < DUST_COUNT; i++) {
    const b = i * DUST_STRIDE;
    dustPool[b] = 1.0 + ((i * 7.3) % (ISO_COLS - 2));
    dustPool[b + 1] = 1.0 + ((i * 4.9) % (ISO_ROWS - 2));
    dustPool[b + 2] = 0.4 + ((i * 1.37) % 2.4);
    dustPool[b + 3] = 0.08 + (i % 4) * 0.035;
    dustPool[b + 4] = 0.04 + (i % 3) * 0.03;
    dustPool[b + 5] = i * 0.9;
    dustPool[b + 6] = 1.15 + (i % 3) * 0.55;
  }

  // Zero-GC pooled exterior curtain-wall weather array (0..63 = NW wall, 64..127 = NE wall)
  // Layout: [u, v, speedU, speedV, size, phase, variant]
  const extWeatherPool = new Float32Array(MAX_EXT_WEATHER * EXT_WEATHER_STRIDE);
  for (let i = 0; i < MAX_EXT_WEATHER; i++) {
    const b = i * EXT_WEATHER_STRIDE;
    const h1 = ((i * 2654435761) >>> 0) / 4294967295;
    const h2 = (((i + 37) * 2246822519) >>> 0) / 4294967295;
    const h3 = (((i + 91) * 3266489917) >>> 0) / 4294967295;
    extWeatherPool[b] = h1; // u in [0, 1)
    extWeatherPool[b + 1] = h2; // v in [0, 1)
    extWeatherPool[b + 2] = 0.72 + h3 * 0.56; // speedU multiplier
    extWeatherPool[b + 3] = 0.75 + ((i * 17) % 11) * 0.048; // speedV multiplier
    extWeatherPool[b + 4] = 0.75 + (i % 4) * 0.34; // size scale
    extWeatherPool[b + 5] = h3 * Math.PI * 2; // phase offset
    extWeatherPool[b + 6] = i % 3; // color / layer variant (0, 1, 2)
  }

  // Scratch RGB buffers for zero-GC exterior sky/sea strip updates
  const scratchSkyTop = [0, 0, 0];
  const scratchSkyBot = [0, 0, 0];
  const scratchSeaFar = [0, 0, 0];
  const scratchSeaNear = [0, 0, 0];

  const bokehDots = Array.from({ length: 24 }, (_, i) => ({
    u: 0.05 + (i / 24) * 0.9 + Math.sin(i * 4.1) * 0.02,
    v: 0.24 + ((i * 37) % 58) / 100,
    r: 3.8 + (i % 5) * 2.4,
    col: i % 3 === 0 ? [255, 206, 134] : i % 3 === 1 ? [146, 198, 255] : [255, 168, 132],
    phase: i * 1.1,
  }));

  // Restrained distant lightning glow envelope (100-150ms smooth fade, comfortable on eyes)
  let lightningFlash = 0;
  let lightningAge = 1;
  let lightningDuration = 0.13;
  let lightningPeak = 0;
  let nextLightningAt = 0;
  let fireworksUntil = 0;
  let nextFireworkAt = 0;

  // Zero-GC Pre-allocated Entity Pool & Flat Topological AABB Sort Workspace
  const entityPool = Array.from({ length: MAX_ENTITIES }, () => ({
    kind: 0,
    ref: null,
    idx: 0,
    x0: 0,
    x1: 0,
    y0: 0,
    y1: 0,
    depth: 0,
  }));
  let entityCount = 0;
  const entityOrder = new Int32Array(MAX_ENTITIES);
  const adjHead = new Int32Array(MAX_ENTITIES);
  const adjTo = new Int32Array(MAX_TOPO_EDGES);
  const adjNext = new Int32Array(MAX_TOPO_EDGES);
  const topoState = new Uint8Array(MAX_ENTITIES);
  const topoOut = new Int32Array(MAX_ENTITIES);
  const occupiedSlotsScratch = new Set();
  const occupyingActorByBedId = new Map();

  // Zero-GC Overlay Scratch Arrays & Colleague Render Env Scratches
  const placedRectsScratch = [];
  const bubbleCandidatesScratch = [];
  const sortedActorsScratch = [];
  const trophySlotMapScratch = new Map();
  const colleagueEnvScratch = {
    baseX: 0,
    baseY: 0,
    seatKind: "stand",
    simTime: 0,
    reducedMotion: false,
    lit: null,
    darkUi: false,
    isSelected: false,
    isHovered: false,
    isPinned: false,
    isScheduledDoze: false,
    drawFloatingZzz: null,
  };
  const bedSleeperEnvScratch = {
    headX: 0,
    headY: 0,
    shoulderX: 0,
    shoulderY: 0,
    breath: 0,
    lit: null,
    darkUi: false,
    lampOn: false,
  };

  // Viewport / RAF / lifecycle state
  let isMobilePerf = detectMobilePerf();
  const getMaxDpr = () => (isMobilePerf ? 1.5 : 2);
  const getCacheScale = () => (isMobilePerf ? 1.5 : CACHE_SCALE);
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
  let rafId = 0;
  let running = false;
  let paused = false;
  let destroyed = false;
  let simTime = 0;
  let lastFrameMs = 0;
  let reducedMotion = prefersReducedMotion();
  let viewportDebounceTimer = 0;
  let lastViewportSummaryKey = "";
  let stripUserInteractedAt = 0;

  // Tight architectural diorama bounds (updated automatically for the L-shaped East-Wing Annex)
  const DIORAMA_BOUNDS = {
    minX: 0, maxX: 0, minY: 0, maxY: 0, width: 1, height: 1, centerX: 0, centerY: 0,
  };
  // Diorama world bounds in isometric world pixels (padded for panning & exterior particles)
  const WORLD_BOUNDS = {
    minX: 0, maxX: 0, minY: 0, maxY: 0, centerX: 0, centerY: 0,
  };

  function syncDioramaBounds(annexMaxX = ISO_COLS, annexMaxY = 0) {
    const wallThick = 0.24;
    const neX = Math.max(ISO_COLS, annexMaxX);
    const c00 = isoToWorld(-wallThick, -wallThick, WALL_H);
    const c10 = isoToWorld(neX, -wallThick, 0);
    const c01 = isoToWorld(-wallThick, ISO_ROWS, 0);
    const c11 = isoToWorld(ISO_COLS, ISO_ROWS, -PLINTH_H);
    const aSE = annexMaxX > ISO_COLS ? isoToWorld(annexMaxX, annexMaxY, -PLINTH_H) : c11;
    const maxY = Math.max(c11.y, aSE.y);
    DIORAMA_BOUNDS.minX = c01.x;
    DIORAMA_BOUNDS.maxX = c10.x;
    DIORAMA_BOUNDS.minY = c00.y;
    DIORAMA_BOUNDS.maxY = maxY;
    DIORAMA_BOUNDS.width = c10.x - c01.x;
    DIORAMA_BOUNDS.height = maxY - c00.y;
    DIORAMA_BOUNDS.centerX = (c01.x + c10.x) * 0.5;
    DIORAMA_BOUNDS.centerY = (c00.y + maxY) * 0.5;

    const w00 = isoToWorld(0, 0, WALL_H);
    const w10 = isoToWorld(neX, 0, 0);
    const w01 = isoToWorld(0, ISO_ROWS, 0);
    const wMaxY = Math.max(c11.y, aSE.y);
    WORLD_BOUNDS.minX = w01.x - 68;
    WORLD_BOUNDS.maxX = w10.x + 68;
    WORLD_BOUNDS.minY = w00.y - 44;
    WORLD_BOUNDS.maxY = wMaxY + 72;
    WORLD_BOUNDS.centerX = (w01.x + w10.x) * 0.5;
    WORLD_BOUNDS.centerY = (w00.y + wMaxY) * 0.5 + 16;
  }
  syncDioramaBounds(
    layout.bedroom?.isAnnex
      ? floorGridToIso(layout.bedroom.gx + layout.bedroom.gw, layout.bedroom.gy, ISO_COLS, ISO_ROWS).ix
      : ISO_COLS,
    layout.bedroom?.isAnnex
      ? floorGridToIso(layout.bedroom.gx, layout.bedroom.gy + layout.bedroom.gh, ISO_COLS, ISO_ROWS).iy
      : 0,
  );

  // ============================================================================
  // Camera Setup (`createMapCamera`)
  // ============================================================================

  const camera = createMapCamera({
    minScale: 0.42,
    maxScale: 3.4,
    flyMinScale: 0.48,
    flyMaxScale: 3.2,
    wheelMode: "smooth",
    wheelCommitDelay: 110,
    inertiaPointers: "all",
    snapToDevicePixel: false,
    enablePan: () => {
      if (stripMode) return true;
      const vis = camera?.getVisibleWorldBounds?.();
      if (!vis) return false;
      return vis.width < DIORAMA_BOUNDS.width - 4 || vis.height < DIORAMA_BOUNDS.height - 4;
    },
    elasticGive: () => (stripMode ? 72 : 0),
    enforceCoverMinScale: () => !stripMode,
    isActive: () => !destroyed && !paused,
    getViewportInsets: () => viewportInsets,
    getWorldBounds: () => {
      if (stripMode) {
        return {
          minX: WORLD_BOUNDS.minX + 30,
          maxX: WORLD_BOUNDS.maxX - 30,
          minY: WORLD_BOUNDS.centerY - 120,
          maxY: WORLD_BOUNDS.centerY + 135,
          padX: 36,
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
    getFocusBounds: () => (stripMode ? null : CORE_FOCUS_RECT),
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
      const isTouch = e?.pointerType === "touch";
      return Boolean(pickAt(e.clientX, e.clientY, isTouch));
    },
    onDoubleTap: (clientX, clientY, e) => {
      if (stripMode) return;
      const isTouch = e?.pointerType === "touch";
      if (pickAt(clientX, clientY, isTouch)) return;
      const rect = camera.getViewportRect();
      if (!rect) return;
      const base = computeOverviewScale(rect);
      if (cam.scale > base * 1.25) {
        resetCamera(true);
      } else {
        const wp = camera.screenToWorld(clientX, clientY);
        const effMin = getEffectiveCameraMinScale();
        const targetScale = clamp(base * 1.6, effMin, cameraScaleMax);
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
  let cameraScaleMin = 0.42;
  let cameraScaleMax = 3.4;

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

  function isoToScreen(ix, iy, iz = 0) {
    const w = isoToWorld(ix, iy, iz);
    return camera.worldToScreen(w.x, w.y);
  }

  function computeCoverMinScale(rect) {
    const w = Math.max(160, rect?.width || canvasCssW || 1280);
    const h = Math.max(120, rect?.height || canvasCssH || 720);
    return Math.max(w / OUTER_RENDER_RECT.width, h / OUTER_RENDER_RECT.height);
  }

  function computeOverviewScale(rect) {
    const w = Math.max(160, rect?.width || canvasCssW || 1280);
    const h = Math.max(120, rect?.height || canvasCssH || 720);
    const isInterior = !stripMode && outerPlacement && !outerPlacement.northExterior && !outerPlacement.westExterior;
    const padX = stripMode ? 12 : isInterior ? Math.min(40, Math.max(14, w * 0.024)) : Math.min(48, Math.max(16, w * 0.03));
    const padY = stripMode ? 10 : isInterior ? Math.min(34, Math.max(14, h * 0.026)) : Math.min(54, Math.max(18, h * 0.04));
    const availW = Math.max(120, w - padX);
    const availH = Math.max(80, h - padY);
    // In interior mode, the shorter interior glass partition & flush (plinth-less) floor let us frame the active studio slightly bolder!
    const fitH = isInterior ? Math.max(540, DIORAMA_BOUNDS.height - 52) : DIORAMA_BOUNDS.height;
    const coreScale = Math.min(availW / DIORAMA_BOUNDS.width, availH / fitH);
    if (stripMode) {
      return clamp(coreScale, 0.58, 2.25);
    }
    const coverMin = computeCoverMinScale(rect);
    return clamp(Math.max(coverMin, coreScale), coverMin, Math.max(2.25, coverMin));
  }

  function syncCameraScaleLimits(rect) {
    const vw = rect?.width || canvasCssW || 1280;
    const vh = rect?.height || canvasCssH || 720;
    if (stripMode) {
      const scale = clamp(vh / 205, 0.66, 1.48);
      applyCameraScaleLimits(scale * 0.78, Math.max(2.0, scale * 1.75));
      return { fitScale: scale, minScale: cameraScaleMin, maxScale: cameraScaleMax };
    }
    const fitScale = computeOverviewScale(rect);
    const coverMin = computeCoverMinScale(rect);
    const lo = Math.max(0.28, coverMin);
    const hi = Math.max(2.8, fitScale * 2.2, lo * 2.4);
    applyCameraScaleLimits(lo, hi);
    return { fitScale, minScale: lo, maxScale: hi };
  }

  // ============================================================================
  // Dynamic Geometry Compiler & Offscreen HiDPI Sprite Baking
  // ============================================================================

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

  function buildLayoutGeometry(officeLayout) {
    const theme = officeLayout.theme || OFFICE_THEMES[officeLayout.themeId] || OFFICE_THEMES.nordic;
    const colors = theme.colors;

    const desks = (officeLayout.desks || []).map((d, idx) => {
      const box = rectToIso(d);
      const seat = tileCenterToIso(d.chairX, d.chairY);
      const lamp = floorGridToIso(d.lampX + 0.5, d.lampY + 0.35, ISO_COLS, ISO_ROWS);
      if (!chairAngles.has(d.id)) chairAngles.set(d.id, 0.28);
      return {
        ...d,
        index: idx,
        x0: box.x0 + 0.04,
        y0: box.y0 + 0.04,
        x1: box.x1 - 0.04,
        y1: box.y1 - 0.03,
        w: Math.max(0.6, box.w - 0.08),
        d: Math.max(0.45, box.d - 0.07),
        seatIx: seat.ix,
        seatIy: seat.iy,
        lampIx: lamp.ix,
        lampIy: lamp.iy,
      };
    });

    const mr = officeLayout.meetingRoom;
    const mrBox = rectToIso(mr);
    const wallW = floorGridToIso(mr.gx + 0.5, mr.gy, ISO_COLS, ISO_ROWS).ix;
    const wallE = floorGridToIso(mr.gx + mr.gw - 0.5, mr.gy, ISO_COLS, ISO_ROWS).ix;
    const wallN = floorGridToIso(mr.gx, mr.gy + 0.5, ISO_COLS, ISO_ROWS).iy;
    const wallS = floorGridToIso(mr.gx, mr.gy + mr.gh - 0.5, ISO_COLS, ISO_ROWS).iy;
    const midY = (wallN + wallS) * 0.5;
    const midX = (wallW + wallE) * 0.5;
    const doorX0 = floorGridToIso(mr.door.gx, mr.door.gy, ISO_COLS, ISO_ROWS).ix;
    const doorX1 = floorGridToIso(mr.door.gx + mr.door.width, mr.door.gy, ISO_COLS, ISO_ROWS).ix;

    const glassSegments = [];
    const pad = 0.03;
    glassSegments.push(
      { id: "gl_w1", x0: wallW - pad, x1: wallW + pad, y0: wallN, y1: midY, ax: wallW, ay: wallN, bx: wallW, by: midY, isDoorEdge: false },
      { id: "gl_w2", x0: wallW - pad, x1: wallW + pad, y0: midY, y1: wallS, ax: wallW, ay: midY, bx: wallW, by: wallS, isDoorEdge: false },
      { id: "gl_e1", x0: wallE - pad, x1: wallE + pad, y0: wallN, y1: midY, ax: wallE, ay: wallN, bx: wallE, by: midY, isDoorEdge: false },
      { id: "gl_e2", x0: wallE - pad, x1: wallE + pad, y0: midY, y1: wallS, ax: wallE, ay: midY, bx: wallE, by: wallS, isDoorEdge: false },
    );
    if (mr.door.side === "south") {
      glassSegments.push(
        { id: "gl_n1", x0: wallW, x1: midX, y0: wallN - pad, y1: wallN + pad, ax: wallW, ay: wallN, bx: midX, by: wallN, isDoorEdge: false },
        { id: "gl_n2", x0: midX, x1: wallE, y0: wallN - pad, y1: wallN + pad, ax: midX, ay: wallN, bx: wallE, by: wallN, isDoorEdge: false },
        { id: "gl_s1", x0: wallW, x1: doorX0, y0: wallS - pad, y1: wallS + pad, ax: wallW, ay: wallS, bx: doorX0, by: wallS, isDoorEdge: true },
        { id: "gl_s2", x0: doorX1, x1: wallE, y0: wallS - pad, y1: wallS + pad, ax: doorX1, ay: wallS, bx: wallE, by: wallS, isDoorEdge: false },
      );
    } else {
      glassSegments.push(
        { id: "gl_n1", x0: wallW, x1: doorX0, y0: wallN - pad, y1: wallN + pad, ax: wallW, ay: wallN, bx: doorX0, by: wallN, isDoorEdge: true },
        { id: "gl_n2", x0: doorX1, x1: wallE, y0: wallN - pad, y1: wallN + pad, ax: doorX1, ay: wallN, bx: wallE, by: wallN, isDoorEdge: false },
        { id: "gl_s1", x0: wallW, x1: midX, y0: wallS - pad, y1: wallS + pad, ax: wallW, ay: wallS, bx: midX, by: wallS, isDoorEdge: false },
        { id: "gl_s2", x0: midX, x1: wallE, y0: wallS - pad, y1: wallS + pad, ax: midX, ay: wallS, bx: wallE, by: wallS, isDoorEdge: false },
      );
    }

    const tableRect = rectToIso(mr.table.solidRect);
    const meetingChairs = (mr.chairs || []).map((c) => {
      const p = tileCenterToIso(c.gx, c.gy);
      return { ...c, ix: p.ix, iy: p.iy, face: gridDirToIsoFace(c.facing) };
    });
    const sprintPos = floorGridToIso(mr.sprintBoard.gx + 0.5, mr.sprintBoard.gy + 0.5, ISO_COLS, ISO_ROWS);

    const meetingRoom = {
      ...mr,
      box: mrBox,
      wallW,
      wallE,
      wallN,
      wallS,
      glassSegments,
      table: {
        ...mr.table,
        ...tableRect,
        rx: Math.min(1.02, tableRect.w * 0.48),
        ry: Math.min(0.58, tableRect.d * 0.72),
      },
      chairs: meetingChairs,
      sprintBoard: {
        ...mr.sprintBoard,
        ix: sprintPos.ix,
        iy: mr.door.side === "south" ? wallS + 0.04 : wallN - 0.04,
      },
    };

    const eb = officeLayout.espressoBar;
    const ebBox = rectToIso(eb);
    const credBox = rectToIso(eb.credenza);
    const counterBox = rectToIso(eb.counter);
    const stools = (eb.stools || []).map((s) => {
      const p = tileCenterToIso(s.gx, s.gy);
      return { ...s, ix: p.ix, iy: p.iy };
    });
    const pendants = (eb.pendants || []).map((p) => {
      const ip = tileCenterToIso(p.gx, p.gy);
      return { gx: p.gx, gy: p.gy, ix: ip.ix, iy: counterBox.cy };
    });
    const bistroTable = eb.bistroTable
      ? {
          ...eb.bistroTable,
          box: rectToIso(eb.bistroTable.solidRect),
          chairs: (eb.bistroTable.chairs || []).map((c) => {
            const p = tileCenterToIso(c.gx, c.gy);
            return { ...c, ix: p.ix, iy: p.iy, face: gridDirToIsoFace(c.facing) };
          }),
        }
      : null;
    const espressoBar = {
      ...eb,
      box: ebBox,
      credenza: {
        ...credBox,
        x0: credBox.x0 + 0.05,
        y0: credBox.y0 + 0.04,
        x1: credBox.x1 - 0.05,
        y1: credBox.y1 - 0.04,
        w: Math.max(0.8, credBox.w - 0.1),
        d: Math.max(0.45, credBox.d - 0.08),
      },
      counter: {
        ...counterBox,
        x0: counterBox.x0 + 0.04,
        y0: counterBox.y0 + 0.02,
        x1: counterBox.x1 - 0.04,
        y1: counterBox.y1 - 0.02,
        w: Math.max(0.9, counterBox.w - 0.08),
        d: Math.max(0.50, counterBox.d - 0.04),
      },
      stools,
      pendants,
      bistroTable,
      machinePos: { ix: counterBox.x0 + counterBox.w * 0.34, iy: counterBox.cy },
    };

    const lg = officeLayout.lounge;
    const rugBox = rectToIso(lg.rug);
    const sofaBox = rectToIso(lg.sofa);
    const ctBox = rectToIso(lg.coffeeTable);
    const poufs = (lg.seats || [])
      .filter((s) => s.id.startsWith("pouf_"))
      .map((s) => {
        const p = tileCenterToIso(s.gx, s.gy);
        return { ...s, ix: p.ix, iy: p.iy };
      });
    const lounge = {
      ...lg,
      rug: rugBox,
      sofa: {
        ...sofaBox,
        x0: sofaBox.x0 + 0.04,
        y0: sofaBox.y0 + 0.03,
        x1: sofaBox.x1 - 0.04,
        y1: sofaBox.y1 - 0.02,
        w: Math.max(0.9, sofaBox.w - 0.08),
        d: Math.max(0.55, sofaBox.d - 0.05),
      },
      coffeeTable: {
        ...ctBox,
        x0: ctBox.x0 + 0.05,
        y0: ctBox.y0 + 0.05,
        x1: ctBox.x1 - 0.05,
        y1: ctBox.y1 - 0.05,
        w: Math.max(0.6, ctBox.w - 0.1),
        d: Math.max(0.45, ctBox.d - 0.1),
      },
      poufs,
    };

    const brRaw = officeLayout.bedroom || null;
    let bedroom = null;
    if (brRaw) {
      const isAnnex = Boolean(brRaw.isAnnex) || brRaw.gx >= OFFICE_FLOOR_BOUNDS.maxX + 1;
      const outerSpec = brRaw.outerRect || brRaw;
      const brBox = rectToIso(outerSpec);
      const floorIso = brRaw.floorRect ? rectToIso(brRaw.floorRect) : null;
      const ax0 = brBox.x0;
      const ax1 = brBox.x1;
      const ay0 = brBox.y0;
      const ay1 = brBox.y1;
      const bWallW = floorGridToIso(outerSpec.gx + 0.5, outerSpec.gy, ISO_COLS, ISO_ROWS).ix;
      const bWallE = isAnnex
        ? (ax1 - 0.10)
        : floorGridToIso(outerSpec.gx + outerSpec.gw - 0.5, outerSpec.gy, ISO_COLS, ISO_ROWS).ix;
      const bWallN = isAnnex
        ? ay0
        : floorGridToIso(outerSpec.gx, outerSpec.gy + 0.5, ISO_COLS, ISO_ROWS).iy;
      const bWallS = isAnnex
        ? (ay1 - 0.10)
        : floorGridToIso(outerSpec.gx, outerSpec.gy + outerSpec.gh - 0.5, ISO_COLS, ISO_ROWS).iy;
      const bMidX = (bWallW + bWallE) * 0.5;
      const bMidY = (bWallN + bWallS) * 0.5;
      const doorSide = brRaw.door?.side || "north";
      const isVerticalDoor = doorSide === "west" || doorSide === "east";
      const bDoorX0 = floorGridToIso(brRaw.door.gx, brRaw.door.gy, ISO_COLS, ISO_ROWS).ix;
      const bDoorX1 = floorGridToIso(brRaw.door.gx + (isVerticalDoor ? 1 : brRaw.door.width), brRaw.door.gy, ISO_COLS, ISO_ROWS).ix;
      const bDoorY0 = floorGridToIso(brRaw.door.gx, brRaw.door.gy, ISO_COLS, ISO_ROWS).iy;
      const bDoorY1 = floorGridToIso(brRaw.door.gx, brRaw.door.gy + (isVerticalDoor ? brRaw.door.width : 1), ISO_COLS, ISO_ROWS).iy;
      const bPad = 0.032;
      const artList = brRaw.wallArt || [];
      const westArt = artList.find((a) => a.wall === "west") || null;
      const northArt = artList.find((a) => a.wall === "north") || artList.find((a) => a.wall === "east") || null;

      // North exterior bedroom window (`win_bedroom_north`, gx=40..42, length=3, mullions=1)
      const annexWindow = isAnnex && brRaw.window
        ? {
            ...brRaw.window,
            s0: floorGridToIso(brRaw.window.gx, OFFICE_FLOOR_BOUNDS.minY, ISO_COLS, ISO_ROWS).ix,
            s1: floorGridToIso(brRaw.window.gx + (brRaw.window.length || 3), OFFICE_FLOOR_BOUNDS.minY, ISO_COLS, ISO_ROWS).ix,
          }
        : null;

      const wallSegments = [];
      if (isAnnex && isVerticalDoor) {
        // Shared west seam partition (h=1.65) split cleanly around the vertical 2-tile doorway (gy=8..9)
        const sharedH = 1.65;
        wallSegments.push(
          { id: "br_w_top", side: "west", cutaway: false, height: sharedH, x0: bWallW - bPad, x1: bWallW + bPad, y0: ay0, y1: bDoorY0, ax: bWallW, ay: ay0, bx: bWallW, by: bDoorY0, art: westArt ? { ...westArt, t: 0.72 } : null },
          { id: "br_w_bot", side: "west", cutaway: false, height: sharedH, x0: bWallW - bPad, x1: bWallW + bPad, y0: bDoorY1, y1: bWallS, ax: bWallW, ay: bDoorY1, bx: bWallW, by: bWallS, art: null },
          // Outer east & south curbs: low translucent cutaway (h=0.42) so all 4 beds & sleeping Bots remain 100% open!
          { id: "br_e1", side: "east", cutaway: true, x0: bWallE - bPad, x1: bWallE + bPad, y0: ay0, y1: bMidY, ax: bWallE, ay: ay0, bx: bWallE, by: bMidY, art: null },
          { id: "br_e2", side: "east", cutaway: true, x0: bWallE - bPad, x1: bWallE + bPad, y0: bMidY, y1: bWallS, ax: bWallE, ay: bMidY, bx: bWallE, by: bWallS, art: null },
          { id: "br_s1", side: "south", cutaway: true, x0: bWallW, x1: bMidX, y0: bWallS - bPad, y1: bWallS + bPad, ax: bWallW, ay: bWallS, bx: bMidX, by: bWallS, art: null },
          { id: "br_s2", side: "south", cutaway: true, x0: bMidX, x1: bWallE, y0: bWallS - bPad, y1: bWallS + bPad, ax: bMidX, ay: bWallS, bx: bWallE, by: bWallS, art: null },
        );
      } else {
        wallSegments.push(
          { id: "br_w1", side: "west", cutaway: false, x0: bWallW - bPad, x1: bWallW + bPad, y0: bWallN, y1: bMidY, ax: bWallW, ay: bWallN, bx: bWallW, by: bMidY, art: westArt ? { ...westArt, t: 0.72 } : null },
          { id: "br_w2", side: "west", cutaway: false, x0: bWallW - bPad, x1: bWallW + bPad, y0: bMidY, y1: bWallS, ax: bWallW, ay: bMidY, bx: bWallW, by: bWallS, art: null },
          { id: "br_e1", side: "east", cutaway: true, x0: bWallE - bPad, x1: bWallE + bPad, y0: bWallN, y1: bMidY, ax: bWallE, ay: bWallN, bx: bWallE, by: bMidY, art: null },
          { id: "br_e2", side: "east", cutaway: true, x0: bWallE - bPad, x1: bWallE + bPad, y0: bMidY, y1: bWallS, ax: bWallE, ay: bMidY, bx: bWallE, by: bWallS, art: null },
        );
        if (doorSide === "south") {
          wallSegments.push(
            { id: "br_n1", side: "north", cutaway: false, x0: bWallW, x1: bMidX, y0: bWallN - bPad, y1: bWallN + bPad, ax: bWallW, ay: bWallN, bx: bMidX, by: bWallN, art: null },
            { id: "br_n2", side: "north", cutaway: false, x0: bMidX, x1: bWallE, y0: bWallN - bPad, y1: bWallN + bPad, ax: bMidX, ay: bWallN, bx: bWallE, by: bWallN, art: northArt ? { ...northArt, t: 0.52 } : null },
            { id: "br_s1", side: "south", cutaway: true, x0: bWallW, x1: bDoorX0, y0: bWallS - bPad, y1: bWallS + bPad, ax: bWallW, ay: bWallS, bx: bDoorX0, by: bWallS, art: null },
            { id: "br_s2", side: "south", cutaway: true, x0: bDoorX1, x1: bWallE, y0: bWallS - bPad, y1: bWallS + bPad, ax: bDoorX1, ay: bWallS, bx: bWallE, by: bWallS, art: null },
          );
        } else {
          wallSegments.push(
            { id: "br_n1", side: "north", cutaway: false, x0: bWallW, x1: bDoorX0, y0: bWallN - bPad, y1: bWallN + bPad, ax: bWallW, ay: bWallN, bx: bDoorX0, by: bWallN, art: null },
            { id: "br_n2", side: "north", cutaway: false, x0: bDoorX1, x1: bWallE, y0: bWallN - bPad, y1: bWallN + bPad, ax: bDoorX1, ay: bWallN, bx: bWallE, by: bWallN, art: northArt ? { ...northArt, t: 0.54 } : null },
            { id: "br_s1", side: "south", cutaway: true, x0: bWallW, x1: bMidX, y0: bWallS - bPad, y1: bWallS + bPad, ax: bWallW, ay: bWallS, bx: bMidX, by: bWallS, art: null },
            { id: "br_s2", side: "south", cutaway: true, x0: bMidX, x1: bWallE, y0: bWallS - bPad, y1: bWallS + bPad, ax: bMidX, ay: bWallS, bx: bWallE, by: bWallS, art: null },
          );
        }
      }
      const bedById = new Map();
      const beds = (brRaw.beds || []).map((b) => {
        const r = rectToIso(b);
        const ix0 = r.x0 + 0.03;
        const iy0 = r.y0 + 0.04;
        const ix1 = r.x1 - 0.03;
        const iy1 = r.y1 - 0.04;
        const pillow = floorGridToIso(b.pillowX, b.pillowY, ISO_COLS, ISO_ROWS);
        const sleep = floorGridToIso(b.sleepX, b.sleepY, ISO_COLS, ISO_ROWS);
        const approach = tileCenterToIso(b.approachX, b.approachY);
        const slippers = b.slippers ? floorGridToIso(b.slippers.gx, b.slippers.gy, ISO_COLS, ISO_ROWS) : null;
        const bedObj = {
          ...b,
          x0: ix0,
          y0: iy0,
          x1: ix1,
          y1: iy1,
          w: Math.max(0.55, ix1 - ix0),
          d: Math.max(0.42, iy1 - iy0),
          cx: (ix0 + ix1) * 0.5,
          cy: (iy0 + iy1) * 0.5,
          pillow,
          sleep,
          approach,
          slippers,
        };
        bedById.set(b.id, bedObj);
        return bedObj;
      });
      const nightstands = (brRaw.nightstands || []).map((ns, idx) => {
        const r = rectToIso(ns);
        const nw = Math.max(0.28, r.w * 0.72);
        const nd = Math.max(0.32, r.d * 0.62);
        const nx0 = r.cx - nw * 0.5;
        const ny0 = r.cy - nd * 0.5;
        const lamp = floorGridToIso(ns.lampX, ns.lampY, ISO_COLS, ISO_ROWS);
        return {
          ...ns,
          idx,
          x0: nx0,
          y0: ny0,
          x1: nx0 + nw,
          y1: ny0 + nd,
          w: nw,
          d: nd,
          cx: r.cx,
          cy: r.cy,
          lamp,
        };
      });
      const lamps = (brRaw.lamps || []).map((lp) => floorGridToIso(lp.gx, lp.gy, ISO_COLS, ISO_ROWS));
      const brRug = rectToIso(brRaw.rug);
      bedroom = {
        ...brRaw,
        isAnnex,
        box: brBox,
        floorIso: floorIso || { x0: bWallW, y0: bWallN, x1: bWallE, y1: bWallS },
        ax0,
        ax1,
        ay0,
        ay1,
        wallW: bWallW,
        wallE: bWallE,
        wallN: bWallN,
        wallS: bWallS,
        isVerticalDoor,
        doorX0: bDoorX0,
        doorX1: bDoorX1,
        doorY0: bDoorY0,
        doorY1: bDoorY1,
        doorX: doorSide === "east" ? bWallE : bWallW,
        doorY: doorSide === "south" ? bWallS : bWallN,
        annexWindow,
        northPierArt: isAnnex ? northArt : null,
        wallSegments,
        rug: {
          ...brRug,
          x0: brRug.x0 + 0.08,
          y0: brRug.y0 + 0.12,
          x1: brRug.x1 - 0.08,
          y1: brRug.y1 - 0.12,
          w: Math.max(0.6, brRug.w - 0.16),
          d: Math.max(0.8, brRug.d - 0.24),
        },
        beds,
        bedById,
        nightstands,
        lamps,
        palette: brRaw.palette || {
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
        },
      };
    }

    const wb = officeLayout.whiteboard;
    const wbBox = rectToIso(wb);
    const whiteboard = {
      ...wb,
      ...wbBox,
      x0: wbBox.x0 + 0.06,
      x1: wbBox.x1 - 0.06,
      w: Math.max(0.8, wbBox.w - 0.12),
      midY: wbBox.cy,
    };

    const ts = officeLayout.trophyShelf;
    const tsBox = rectToIso(ts);
    const pedestals = (ts.pedestals || []).map((ped) => {
      const p = floorGridToIso(ped.gx, ped.gy, ISO_COLS, ISO_ROWS);
      return { ...ped, ix: p.ix, iy: p.iy };
    });
    const trophyShelf = {
      ...ts,
      ...tsBox,
      x0: tsBox.x0 + 0.05,
      y0: tsBox.y0 + 0.06,
      x1: tsBox.x1 - 0.05,
      y1: tsBox.y1 - 0.06,
      w: Math.max(1.0, tsBox.w - 0.1),
      d: Math.max(0.42, tsBox.d - 0.12),
      pedestals,
    };

    const plants = (officeLayout.plants || []).map((pl, idx) => {
      const p = tileCenterToIso(pl.gx, pl.gy);
      return {
        ...pl,
        ix: p.ix,
        iy: p.iy,
        phase: idx * 1.37 + (hashStr(pl.id) % 100) * 0.06,
      };
    });

    const dec = officeLayout.decor || {
      wallClock: { gx: 13, gy: 2, wall: "north" },
      framedArt: [],
      floorLamp: { gx: 23, gy: 16 },
    };
    const floorLampIso = tileCenterToIso(dec.floorLamp.gx, dec.floorLamp.gy);
    const wallClockIx = floorGridToIso(dec.wallClock.gx + 0.5, OFFICE_FLOOR_BOUNDS.minY, ISO_COLS, ISO_ROWS).ix;
    const framedArt = (dec.framedArt || []).map((art) => {
      const a0 = floorGridToIso(art.gx, OFFICE_FLOOR_BOUNDS.minY, ISO_COLS, ISO_ROWS).ix;
      const a1 = floorGridToIso(art.gx + (art.gw || 1), OFFICE_FLOOR_BOUNDS.minY, ISO_COLS, ISO_ROWS).ix;
      return { ...art, ix0: a0 + 0.1, ix1: a1 - 0.1 };
    });

    const northWindows = [];
    const westWindows = [];
    for (const w of officeLayout.windows || []) {
      if (w.side === "north") {
        const s0 = floorGridToIso(w.start, OFFICE_FLOOR_BOUNDS.minY, ISO_COLS, ISO_ROWS).ix;
        const s1 = floorGridToIso(w.start + w.length, OFFICE_FLOOR_BOUNDS.minY, ISO_COLS, ISO_ROWS).ix;
        northWindows.push({ ...w, s0, s1 });
      } else {
        const s0 = floorGridToIso(OFFICE_FLOOR_BOUNDS.minX, w.start, ISO_COLS, ISO_ROWS).iy;
        const s1 = floorGridToIso(OFFICE_FLOOR_BOUNDS.minX, w.start + w.length, ISO_COLS, ISO_ROWS).iy;
        westWindows.push({ ...w, s0, s1 });
      }
    }

    const interactiveZones = (officeLayout.interactiveZones || []).map((z) => ({
      ...z,
      isoBounds: rectToIso(z.bounds),
    }));

    const craft = THEME_CRAFT_25D[officeLayout.themeId] || THEME_CRAFT_25D.nordic;
    return {
      theme,
      colors,
      craft,
      exteriorView: officeLayout.exteriorView || theme.exteriorView || "city",
      desks,
      meetingRoom,
      espressoBar,
      lounge,
      bedroom,
      whiteboard,
      trophyShelf,
      plants,
      decor: {
        wallClockIx,
        framedArt,
        floorLamp: { ...dec.floorLamp, ix: floorLampIso.ix, iy: floorLampIso.iy },
      },
      northWindows,
      westWindows,
      interactiveZones,
      plankPalette: craft.planks,
    };
  }

  // Helper to bake any world-space vector draw callback into a HiDPI offscreen sprite (capped 1.5x on mobile)
  function bakeWorldSprite(minX, minY, maxX, maxY, drawFn) {
    const cs = getCacheScale();
    const w = Math.max(4, Math.ceil(maxX - minX));
    const h = Math.max(4, Math.ceil(maxY - minY));
    const off = createOffscreenCanvas(w * cs, h * cs);
    if (!off) return null;
    const { canvas: c, ctx: g } = off;
    g.setTransform(cs, 0, 0, cs, -minX * cs, -minY * cs);
    drawFn(g);
    return { canvas: c, ox: minX, oy: minY, w, h };
  }

  function isWorldBoxVisible(x0, y0, x1, y1, pad = 0) {
    return x1 >= visMinX - pad && x0 <= visMaxX + pad && y1 >= visMinY - pad && y0 <= visMaxY + pad;
  }

  function drawStampCulled(img, dx, dy, dw, dh, pad = 16) {
    if (!img || !isWorldBoxVisible(dx, dy, dx + dw, dy + dh, pad)) return;
    ctx.drawImage(img, dx, dy, dw, dh);
  }

  function blitSprite(sp, pad = 32) {
    if (!sp) return false;
    if (!isWorldBoxVisible(sp.ox, sp.oy, sp.ox + sp.w, sp.oy + sp.h, pad)) return true;
    ctx.drawImage(sp.canvas, sp.ox, sp.oy, sp.w, sp.h);
    return true;
  }

  // ---- High-Craft Architectural & Furniture Painters (Rendered ONCE into 2x Cache!) ----

  function buildFloorOutlinePoly() {
    const br = geo.bedroom;
    const c00 = isoToWorld(0, 0, 0);
    const c11 = isoToWorld(ISO_COLS, ISO_ROWS, 0);
    const c01 = isoToWorld(0, ISO_ROWS, 0);
    if (br && br.isAnnex) {
      return [
        c00,
        isoToWorld(br.ax1, 0, 0),
        isoToWorld(br.ax1, br.ay1, 0),
        isoToWorld(ISO_COLS, br.ay1, 0),
        c11,
        c01,
      ];
    }
    return [c00, isoToWorld(ISO_COLS, 0, 0), c11, c01];
  }

  function paintStaticFloorAndPlinth(g, opts = {}) {
    const skipPlinthAndShadow = Boolean(opts.skipPlinthAndShadow);
    const c = geo.colors;
    const cf = geo.craft;
    const brAnnex = geo.bedroom?.isAnnex ? geo.bedroom : null;
    const c00 = isoToWorld(0, 0, 0);
    const c10 = isoToWorld(ISO_COLS, 0, 0);
    const c11 = isoToWorld(ISO_COLS, ISO_ROWS, 0);
    const c01 = isoToWorld(0, ISO_ROWS, 0);
    const floorOutline = buildFloorOutlinePoly();

    if (!skipPlinthAndShadow) {
      // Seamless L-shaped floating diorama dual drop shadow (zero seam doubling at main↔annex join!)
      g.save();
      g.translate(0, 26);
      drawPolyOn(g, floorOutline, "rgba(18, 22, 32, 0.14)");
      g.translate(0, 14);
      drawPolyOn(g, floorOutline, "rgba(18, 22, 32, 0.065)");
      g.restore();

      // Thick architectural cutaway plinth slab (true L-shape — NO dark seam painted across ix=18 doorway!)
      const b11 = isoToWorld(ISO_COLS, ISO_ROWS, -PLINTH_H);
      const b01 = isoToWorld(0, ISO_ROWS, -PLINTH_H);
      const t11 = isoToWorld(ISO_COLS, ISO_ROWS, -0.10);
      const t01 = isoToWorld(0, ISO_ROWS, -0.10);
      const plinthFrontCol = shadeHex(c.plinthFront, -0.06);
      const plinthRightCol = shadeHex(c.plinthDeep, -0.08);
      const plinthRightStroke = shadeHex(c.plinthDeep, -0.20);

      if (brAnnex) {
        const aNE = isoToWorld(brAnnex.ax1, 0, 0);
        const aSE = isoToWorld(brAnnex.ax1, brAnnex.ay1, 0);
        const aNotch = isoToWorld(ISO_COLS, brAnnex.ay1, 0);
        const abNE = isoToWorld(brAnnex.ax1, 0, -PLINTH_H);
        const abSE = isoToWorld(brAnnex.ax1, brAnnex.ay1, -PLINTH_H);
        const abNotch = isoToWorld(ISO_COLS, brAnnex.ay1, -PLINTH_H);
        const atNE = isoToWorld(brAnnex.ax1, 0, -0.10);
        const atSE = isoToWorld(brAnnex.ax1, brAnnex.ay1, -0.10);
        const atNotch = isoToWorld(ISO_COLS, brAnnex.ay1, -0.10);

        // 1. Annex south outer plinth + annex east outer plinth (further back in painter order)
        drawPolyOn(g, [aNotch, aSE, abSE, abNotch], plinthFrontCol, c.plinthDeep, 0.9);
        drawPolyOn(g, [aNE, aSE, abSE, abNE], plinthRightCol, plinthRightStroke, 0.9);
        // 2. Main east plinth ONLY south of the annex notch (ay1..ISO_ROWS) + main south plinth
        drawPolyOn(g, [aNotch, c11, b11, abNotch], plinthRightCol, plinthRightStroke, 0.9);
        drawPolyOn(g, [c01, c11, b11, b01], plinthFrontCol, c.plinthDeep, 0.9);

        // Cream reveal trim strip + continuous brushed-brass hairline along outer L-perimeter
        drawPolyOn(g, [aNotch, aSE, atSE, atNotch], c.wallPlaster);
        drawPolyOn(g, [aNE, aSE, atSE, atNE], c.wallShade);
        drawPolyOn(g, [aNotch, c11, t11, atNotch], c.wallShade);
        drawPolyOn(g, [c01, c11, t11, t01], c.wallPlaster);
        g.strokeStyle = hexAlpha(cf.brassTrim, 0.65);
        g.lineWidth = 1.05;
        g.beginPath();
        g.moveTo(t01.x, t01.y);
        g.lineTo(t11.x, t11.y);
        g.lineTo(atNotch.x, atNotch.y);
        g.lineTo(atSE.x, atSE.y);
        g.lineTo(atNE.x, atNE.y);
        g.stroke();
      } else {
        const b10 = isoToWorld(ISO_COLS, 0, -PLINTH_H);
        const t10 = isoToWorld(ISO_COLS, 0, -0.10);
        drawPolyOn(g, [c01, c11, b11, b01], plinthFrontCol, c.plinthDeep, 0.9);
        drawPolyOn(g, [c10, c11, b11, b10], plinthRightCol, plinthRightStroke, 0.9);
        drawPolyOn(g, [c01, c11, t11, t01], c.wallPlaster);
        drawPolyOn(g, [c10, c11, t11, t10], c.wallShade);
        g.strokeStyle = hexAlpha(cf.brassTrim, 0.65);
        g.lineWidth = 1.05;
        g.beginPath();
        g.moveTo(t01.x, t01.y); g.lineTo(t11.x, t11.y); g.lineTo(t10.x, t10.y);
        g.stroke();
      }
    }

    // Tier 1: Rich Warm Straight-Grain Wood Plank Floor (clipped to full L-shaped outline)
    drawPolyOn(g, floorOutline, cf.planks[1]);

    g.save();
    g.beginPath();
    g.moveTo(floorOutline[0].x, floorOutline[0].y);
    for (let i = 1; i < floorOutline.length; i++) g.lineTo(floorOutline[i].x, floorOutline[i].y);
    g.closePath();
    g.clip();

    const plankW = 0.5;
    const plankStroke = hexAlpha(cf.plankLine, 0.44);
    const hiStroke = "rgba(255, 252, 244, 0.22)";
    for (let row = 0; row < ISO_ROWS * 2; row++) {
      const iy0 = row * plankW;
      const offset = (row % 3) * 1.15;
      for (let seg = -1; seg < 7; seg++) {
        const rowMaxX = brAnnex && iy0 < brAnnex.ay1 ? brAnnex.wallW : ISO_COLS;
        const ix0 = Math.max(0, seg * 3.0 + offset);
        const ix1 = Math.min(rowMaxX, (seg + 1) * 3.0 + offset);
        if (ix1 <= ix0) continue;
        const col = geo.plankPalette[(row * 7 + seg * 3 + 12) % geo.plankPalette.length];
        drawPolyOn(
          g,
          [isoToWorld(ix0, iy0), isoToWorld(ix1, iy0), isoToWorld(ix1, iy0 + plankW), isoToWorld(ix0, iy0 + plankW)],
          col,
          plankStroke,
          0.62,
        );
        // Subtle straight-grain top bevel sheen highlight
        if ((row + seg) % 2 === 0) {
          const ha = isoToWorld(ix0 + 0.10, iy0 + 0.08);
          const hb = isoToWorld(ix1 - 0.10, iy0 + 0.08);
          g.strokeStyle = hiStroke;
          g.lineWidth = 0.65;
          g.beginPath();
          g.moveTo(ha.x, ha.y); g.lineTo(hb.x, hb.y);
          g.stroke();
        }
      }
    }

    // Tier 2: Clean Large-Format Matte Limestone / Ceramic Pantry Tile Zone (ZERO messy confetti speckles, Δ lum >= 0.14!)
    const eb = geo.espressoBar.box;
    const tileStep = 0.90;
    const ebPoly = [isoToWorld(eb.x0, eb.y0), isoToWorld(eb.x1, eb.y0), isoToWorld(eb.x1, eb.y1), isoToWorld(eb.x0, eb.y1)];
    drawPolyOn(g, ebPoly, cf.pantryTile);
    g.save();
    g.beginPath();
    g.moveTo(ebPoly[0].x, ebPoly[0].y); g.lineTo(ebPoly[1].x, ebPoly[1].y); g.lineTo(ebPoly[2].x, ebPoly[2].y); g.lineTo(ebPoly[3].x, ebPoly[3].y);
    g.closePath();
    g.clip();
    // Subtle checkerboard matte stone slab variation (refined low-contrast value shift)
    let tyIdx = 0;
    for (let y = eb.y0; y < eb.y1 - 0.01; y += tileStep, tyIdx++) {
      let txIdx = 0;
      const yNext = Math.min(eb.y1, y + tileStep);
      for (let x = eb.x0; x < eb.x1 - 0.01; x += tileStep, txIdx++) {
        const xNext = Math.min(eb.x1, x + tileStep);
        if ((txIdx + tyIdx) % 2 === 1) {
          drawPolyOn(g, [isoToWorld(x, y), isoToWorld(xNext, y), isoToWorld(xNext, yNext), isoToWorld(x, yNext)], cf.pantryTileAlt);
        }
        // Faint matte tile bevel highlight on north-west edge
        const ba = isoToWorld(x + 0.04, y + 0.04);
        const bb = isoToWorld(xNext - 0.04, y + 0.04);
        g.strokeStyle = "rgba(255, 255, 255, 0.16)";
        g.lineWidth = 0.55;
        g.beginPath(); g.moveTo(ba.x, ba.y); g.lineTo(bb.x, bb.y); g.stroke();
      }
    }
    // Crisp fine architectural grout lines
    g.strokeStyle = hexAlpha(cf.pantryGrout, 0.62);
    g.lineWidth = 0.72;
    g.beginPath();
    for (let x = eb.x0 + tileStep; x < eb.x1 - 0.04; x += tileStep) {
      const a = isoToWorld(x, eb.y0), b = isoToWorld(x, eb.y1);
      g.moveTo(a.x, a.y); g.lineTo(b.x, b.y);
    }
    for (let y = eb.y0 + tileStep; y < eb.y1 - 0.04; y += tileStep) {
      const a = isoToWorld(eb.x0, y), b = isoToWorld(eb.x1, y);
      g.moveTo(a.x, a.y); g.lineTo(b.x, b.y);
    }
    g.stroke();
    g.restore();
    // Single crisp warm brushed-brass perimeter transition trim
    drawPolyOn(g, ebPoly, null, hexAlpha(c.ink, 0.24), 2.1);
    drawPolyOn(g, ebPoly, null, cf.brassTrim, 1.35);

    // Tier 3: Strategy Room Honed Stone / Tatami Floor Inlay + Round Bordered Flat-Weave Linen Rug!
    const mr = geo.meetingRoom;
    const mrPoly = [
      isoToWorld(mr.wallW, mr.wallN),
      isoToWorld(mr.wallE, mr.wallN),
      isoToWorld(mr.wallE, mr.wallS),
      isoToWorld(mr.wallW, mr.wallS),
    ];
    drawPolyOn(g, mrPoly, cf.meetFloor, hexAlpha(cf.meetBorder, 0.72), 1.15);
    if (layout.themeId === "kyoto") {
      // Authentic Kyoto tatami heri tape seams
      g.strokeStyle = hexAlpha(cf.meetBorder, 0.78);
      g.lineWidth = 1.65;
      const mx = (mr.wallW + mr.wallE) * 0.5;
      const my = (mr.wallN + mr.wallS) * 0.5;
      const a1 = isoToWorld(mx, mr.wallN), b1 = isoToWorld(mx, mr.wallS);
      const a2 = isoToWorld(mr.wallW, my), b2 = isoToWorld(mr.wallE, my);
      g.beginPath();
      g.moveTo(a1.x, a1.y); g.lineTo(b1.x, b1.y);
      g.moveTo(a2.x, a2.y); g.lineTo(b2.x, b2.y);
      g.stroke();
    } else {
      // Subtle honed limestone slab joints inside meeting room
      g.strokeStyle = hexAlpha(cf.meetBorder, 0.26);
      g.lineWidth = 0.6;
      g.beginPath();
      const midX = (mr.wallW + mr.wallE) * 0.5;
      const midY = (mr.wallN + mr.wallS) * 0.5;
      const a1 = isoToWorld(midX, mr.wallN), b1 = isoToWorld(midX, mr.wallS);
      const a2 = isoToWorld(mr.wallW, midY), b2 = isoToWorld(mr.wallE, midY);
      g.moveTo(a1.x, a1.y); g.lineTo(b1.x, b1.y);
      g.moveTo(a2.x, a2.y); g.lineTo(b2.x, b2.y);
      g.stroke();
    }
    // Round bordered woven linen rug directly beneath conference table
    {
      const tb = mr.table;
      const rugRx = Math.min(tb.rx * 1.48, (mr.wallE - mr.wallW) * 0.44);
      const rugRy = Math.min(tb.ry * 1.56, (mr.wallS - mr.wallN) * 0.44);
      const steps = 32;
      const outerPts = [], innerPts = [], shadowPts = [];
      for (let i = 0; i < steps; i++) {
        const a = (i / steps) * Math.PI * 2;
        const ca = Math.cos(a), sa = Math.sin(a);
        shadowPts.push(isoToWorld(tb.cx + ca * rugRx + 0.05, tb.cy + sa * rugRy + 0.06));
        outerPts.push(isoToWorld(tb.cx + ca * rugRx, tb.cy + sa * rugRy));
        innerPts.push(isoToWorld(tb.cx + ca * (rugRx * 0.84), tb.cy + sa * (rugRy * 0.84)));
      }
      drawPolyOn(g, shadowPts, "rgba(28, 24, 20, 0.09)");
      drawPolyOn(g, outerPts, cf.meetRugBase, cf.meetRugBorder, 1.1);
      drawPolyOn(g, innerPts, cf.meetRugInner, hexAlpha(cf.meetRugBorder, 0.65), 0.85);
    }

    // Tier 4: Crisp Bordered Flat-Weave Linen Lounge Rug (unmistakable contrast vs wood floor!)
    const r = geo.lounge.rug;
    drawPolyOn(
      g,
      [isoToWorld(r.x0 + 0.07, r.y0 + 0.08), isoToWorld(r.x1 + 0.09, r.y0 + 0.08), isoToWorld(r.x1 + 0.09, r.y1 + 0.10), isoToWorld(r.x0 + 0.07, r.y1 + 0.10)],
      "rgba(28, 22, 16, 0.14)",
    );
    // Neat short woven hem fringe along -ix and +ix ends
    g.strokeStyle = hexAlpha(cf.rugBorder, 0.72);
    g.lineWidth = 0.85;
    g.beginPath();
    for (let fy = r.y0 + 0.12; fy < r.y1 - 0.06; fy += 0.15) {
      const f0 = isoToWorld(r.x0, fy), f1 = isoToWorld(r.x0 - 0.10, fy);
      const e0 = isoToWorld(r.x1, fy), e1 = isoToWorld(r.x1 + 0.10, fy);
      g.moveTo(f0.x, f0.y); g.lineTo(f1.x, f1.y);
      g.moveTo(e0.x, e0.y); g.lineTo(e1.x, e1.y);
    }
    g.stroke();
    // Outer field + crisp border + double-inset tailored linen frame
    drawPolyOn(g, [isoToWorld(r.x0, r.y0), isoToWorld(r.x1, r.y0), isoToWorld(r.x1, r.y1), isoToWorld(r.x0, r.y1)], cf.rugBase, cf.rugBorder, 1.35);
    drawPolyOn(g, [isoToWorld(r.x0 + 0.18, r.y0 + 0.16), isoToWorld(r.x1 - 0.18, r.y0 + 0.16), isoToWorld(r.x1 - 0.18, r.y1 - 0.16), isoToWorld(r.x0 + 0.18, r.y1 - 0.16)], cf.rugInner, cf.rugBorder, 0.95);
    drawPolyOn(g, [isoToWorld(r.x0 + 0.30, r.y0 + 0.27), isoToWorld(r.x1 - 0.30, r.y0 + 0.27), isoToWorld(r.x1 - 0.30, r.y1 - 0.27), isoToWorld(r.x0 + 0.30, r.y1 - 0.27)], null, hexAlpha(cf.rugBorder, 0.48), 0.72);
    // Subtle flat-weave horizontal linen rib texture
    g.strokeStyle = hexAlpha(cf.rugBorder, 0.22);
    g.lineWidth = 0.6;
    g.beginPath();
    for (let y = r.y0 + 0.44; y < r.y1 - 0.32; y += 0.26) {
      const a = isoToWorld(r.x0 + 0.34, y), b = isoToWorld(r.x1 - 0.34, y);
      g.moveTo(a.x, a.y); g.lineTo(b.x, b.y);
    }
    g.stroke();

    // Tier 5: Cozy Partitioned Bedroom Floor Inlay, Warm Bordered Aisle Rug & Baked Slippers
    if (geo.bedroom) {
      const br = geo.bedroom;
      const bp = br.palette;
      const fx0 = br.wallW;
      const fx1 = br.isAnnex ? br.ax1 : br.wallE;
      const fy0 = br.isAnnex ? br.ay0 : br.wallN;
      const fy1 = br.isAnnex ? br.ay1 : br.wallS;
      const brPoly = [
        isoToWorld(fx0, fy0),
        isoToWorld(fx1, fy0),
        isoToWorld(fx1, fy1),
        isoToWorld(fx0, fy1),
      ];
      const floorWarm = shadeHex(bp.floorBase, -0.04);
      const floorAlt = shadeHex(bp.floorBase, -0.09);
      const floorSeam = shadeHex(bp.floorBorder, -0.14);
      drawPolyOn(g, brPoly, floorWarm);
      g.save();
      g.beginPath();
      g.moveTo(brPoly[0].x, brPoly[0].y); g.lineTo(brPoly[1].x, brPoly[1].y);
      g.lineTo(brPoly[2].x, brPoly[2].y); g.lineTo(brPoly[3].x, brPoly[3].y);
      g.closePath();
      g.clip();
      // Tactile warm cork / soft vertical timber parquet planks inside bedroom
      const bStepX = 0.42;
      const bStepY = 0.85;
      let bxIdx = 0;
      for (let x = fx0; x < fx1 - 0.01; x += bStepX, bxIdx++) {
        const xNext = Math.min(fx1, x + bStepX);
        const yOff = (bxIdx % 2) * (bStepY * 0.48);
        for (let y = fy0 - yOff; y < fy1; y += bStepY) {
          const y0 = Math.max(fy0, y);
          const y1 = Math.min(fy1, y + bStepY);
          if (y1 - y0 < 0.03) continue;
          if ((bxIdx + Math.floor((y - fy0 + 1) / bStepY)) % 3 === 1) {
            drawPolyOn(g, [isoToWorld(x, y0), isoToWorld(xNext, y0), isoToWorld(xNext, y1), isoToWorld(x, y1)], floorAlt);
          }
        }
        if (x > fx0 + 0.02) {
          const sa = isoToWorld(x, fy0), sb = isoToWorld(x, fy1);
          g.strokeStyle = hexAlpha(floorSeam, 0.34);
          g.lineWidth = 0.62;
          g.beginPath(); g.moveTo(sa.x, sa.y); g.lineTo(sb.x, sb.y); g.stroke();
        }
      }
      // Subtle warm inner wall contact AO along back north & west bedroom walls (skip open vertical doorway gap!)
      drawPolyOn(
        g,
        [isoToWorld(br.wallW, fy0), isoToWorld(fx1, fy0), isoToWorld(fx1, fy0 + 0.30), isoToWorld(br.wallW, fy0 + 0.30)],
        "rgba(36, 26, 18, 0.085)",
      );
      if (br.isVerticalDoor) {
        drawPolyOn(
          g,
          [isoToWorld(br.wallW, fy0), isoToWorld(br.wallW + 0.24, fy0), isoToWorld(br.wallW + 0.24, br.doorY0), isoToWorld(br.wallW, br.doorY0)],
          "rgba(36, 26, 18, 0.095)",
        );
        drawPolyOn(
          g,
          [isoToWorld(br.wallW, br.doorY1), isoToWorld(br.wallW + 0.24, br.doorY1), isoToWorld(br.wallW + 0.24, fy1), isoToWorld(br.wallW, fy1)],
          "rgba(36, 26, 18, 0.095)",
        );
      } else {
        drawPolyOn(
          g,
          [isoToWorld(br.wallW, br.wallN), isoToWorld(br.wallW + 0.26, br.wallN), isoToWorld(br.wallW + 0.26, br.wallS), isoToWorld(br.wallW, br.wallS)],
          "rgba(36, 26, 18, 0.095)",
        );
      }
      g.restore();

      // Subtle framed inner bedroom floorRect inlay border (38..44 x 6..11) + brushed-brass doorway threshold strip
      if (br.isAnnex && br.floorIso) {
        const fi = br.floorIso;
        drawPolyOn(
          g,
          [isoToWorld(fi.x0, fi.y0), isoToWorld(fi.x1, fi.y0), isoToWorld(fi.x1, fi.y1), isoToWorld(fi.x0, fi.y1)],
          null,
          hexAlpha(bp.floorBorder, 0.52),
          0.95,
        );
      } else {
        drawPolyOn(g, brPoly, null, hexAlpha(bp.floorBorder, 0.88), 1.45);
      }
      if (br.isVerticalDoor) {
        // Warm continuous wood-to-cork transition sill + vertical brushed-brass threshold across doorway (37, 8..9)
        drawPolyOn(
          g,
          [isoToWorld(br.ax0, br.doorY0), isoToWorld(br.wallW, br.doorY0), isoToWorld(br.wallW, br.doorY1), isoToWorld(br.ax0, br.doorY1)],
          cf.planks[1],
        );
        const th0 = isoToWorld(br.wallW, br.doorY0 + 0.02);
        const th1 = isoToWorld(br.wallW, br.doorY1 - 0.02);
        g.strokeStyle = cf.brassTrim;
        g.lineWidth = 2.6;
        g.lineCap = "butt";
        g.beginPath(); g.moveTo(th0.x, th0.y); g.lineTo(th1.x, th1.y); g.stroke();
      } else {
        const th0 = isoToWorld(br.doorX0 + 0.02, br.doorY);
        const th1 = isoToWorld(br.doorX1 - 0.02, br.doorY);
        g.strokeStyle = cf.brassTrim;
        g.lineWidth = 2.4;
        g.lineCap = "butt";
        g.beginPath(); g.moveTo(th0.x, th0.y); g.lineTo(th1.x, th1.y); g.stroke();
      }

      // Cozy double-bordered woven aisle rug down the center of the bedroom
      const bg = br.rug;
      const rugOuter = shadeHex(bp.rugBorder, -0.06);
      const rugField = bp.rugBase;
      const rugInner = shadeHex(bp.rugBase, 0.08);
      drawPolyOn(
        g,
        [isoToWorld(bg.x0 + 0.05, bg.y0 + 0.06), isoToWorld(bg.x1 + 0.06, bg.y0 + 0.06), isoToWorld(bg.x1 + 0.06, bg.y1 + 0.07), isoToWorld(bg.x0 + 0.05, bg.y1 + 0.07)],
        "rgba(32, 24, 18, 0.11)",
      );
      // Soft woven hem fringe ticks on north & south ends of aisle rug
      g.strokeStyle = hexAlpha(rugOuter, 0.65);
      g.lineWidth = 0.78;
      g.beginPath();
      for (let fx = bg.x0 + 0.10; fx < bg.x1 - 0.05; fx += 0.12) {
        const na = isoToWorld(fx, bg.y0), nb = isoToWorld(fx, bg.y0 - 0.08);
        const sa = isoToWorld(fx, bg.y1), sb = isoToWorld(fx, bg.y1 + 0.08);
        g.moveTo(na.x, na.y); g.lineTo(nb.x, nb.y);
        g.moveTo(sa.x, sa.y); g.lineTo(sb.x, sb.y);
      }
      g.stroke();
      drawPolyOn(
        g,
        [isoToWorld(bg.x0, bg.y0), isoToWorld(bg.x1, bg.y0), isoToWorld(bg.x1, bg.y1), isoToWorld(bg.x0, bg.y1)],
        rugField,
        rugOuter,
        1.15,
      );
      drawPolyOn(
        g,
        [isoToWorld(bg.x0 + 0.12, bg.y0 + 0.16), isoToWorld(bg.x1 - 0.12, bg.y0 + 0.16), isoToWorld(bg.x1 - 0.12, bg.y1 - 0.16), isoToWorld(bg.x0 + 0.12, bg.y1 - 0.16)],
        rugInner,
        hexAlpha(rugOuter, 0.78),
        0.82,
      );
      // Subtle cozy weave stripes across aisle rug
      g.strokeStyle = hexAlpha(rugOuter, 0.24);
      g.lineWidth = 0.55;
      g.beginPath();
      for (let ry = bg.y0 + 0.34; ry < bg.y1 - 0.24; ry += 0.24) {
        const ra = isoToWorld(bg.x0 + 0.16, ry), rb = isoToWorld(bg.x1 - 0.16, ry);
        g.moveTo(ra.x, ra.y); g.lineTo(rb.x, rb.y);
      }
      g.stroke();

      // Grounded cute slippers tucked beside each bed (baked cleanly on floor so walking Bots step right over them)
      for (const bed of br.beds) {
        if (!bed.slippers) continue;
        const slCol = bp.blankets[(bed.blanketColorIndex ?? 0) % bp.blankets.length] || "#8ea9bd";
        const slDark = shadeHex(slCol, -0.24);
        const dirSign = bed.facing === "right" ? 1 : -1;
        for (const off of [-0.07, 0.07]) {
          const sp = isoToWorld(bed.slippers.ix + off * 0.85, bed.slippers.iy + off * 0.35, 0.01);
          g.fillStyle = "rgba(28, 22, 16, 0.16)";
          g.beginPath(); g.ellipse(sp.x + 0.6, sp.y + 0.8, 3.0, 1.5, dirSign * 0.42, 0, Math.PI * 2); g.fill();
          g.fillStyle = slCol;
          g.strokeStyle = slDark;
          g.lineWidth = 0.55;
          g.beginPath(); g.ellipse(sp.x, sp.y, 2.8, 1.4, dirSign * 0.42, 0, Math.PI * 2); g.fill(); g.stroke();
          g.fillStyle = "#faf6ef";
          g.beginPath(); g.ellipse(sp.x - dirSign * 0.7, sp.y - 0.2, 1.1, 0.7, dirSign * 0.42, 0, Math.PI * 2); g.fill();
        }
      }
    }

    // Soft Baseboard & Wall Contact Ambient Occlusion Shadows (Baked ONCE!)
    const aoNW = g.createLinearGradient(isoToWorld(0, ISO_ROWS * 0.5).x, isoToWorld(0, ISO_ROWS * 0.5).y, isoToWorld(1.25, ISO_ROWS * 0.5).x, isoToWorld(1.25, ISO_ROWS * 0.5).y);
    aoNW.addColorStop(0, "rgba(28, 22, 16, 0.22)");
    aoNW.addColorStop(0.28, "rgba(28, 22, 16, 0.085)");
    aoNW.addColorStop(1, "rgba(28, 22, 16, 0)");
    drawPolyOn(g, [isoToWorld(0, 0), isoToWorld(1.25, 0), isoToWorld(1.25, ISO_ROWS), isoToWorld(0, ISO_ROWS)], aoNW);

    const neMaxX = brAnnex ? brAnnex.ax1 : ISO_COLS;
    const aoNE = g.createLinearGradient(isoToWorld(neMaxX * 0.5, 0).x, isoToWorld(neMaxX * 0.5, 0).y, isoToWorld(neMaxX * 0.5, 1.25).x, isoToWorld(neMaxX * 0.5, 1.25).y);
    aoNE.addColorStop(0, "rgba(28, 22, 16, 0.20)");
    aoNE.addColorStop(0.28, "rgba(28, 22, 16, 0.075)");
    aoNE.addColorStop(1, "rgba(28, 22, 16, 0)");
    drawPolyOn(g, [isoToWorld(0, 0), isoToWorld(neMaxX, 0), isoToWorld(neMaxX, 1.25), isoToWorld(0, 1.25)], aoNE);

    g.restore();

    if (!skipPlinthAndShadow) {
      // Crisp outer rim hairline tracing exact L-shaped floor perimeter (never cuts across doorway!)
      drawPolyOn(g, floorOutline, null, hexAlpha(c.ink, 0.30), 1.05);
    }
  }

  function paintFramedArtOn(g, art) {
    const c = geo.colors;
    const cf = geo.craft;
    const p0 = isoToWorld(art.ix0, 0.02, 1.50);
    const p1 = isoToWorld(art.ix1, 0.02, 1.50);
    const p2 = isoToWorld(art.ix1, 0.02, 2.70);
    const p3 = isoToWorld(art.ix0, 0.02, 2.70);
    // Subtle cast drop shadow behind gallery frame
    g.save();
    g.translate(1.8, 2.6);
    drawPolyOn(g, [p0, p1, p2, p3], "rgba(26, 22, 18, 0.16)");
    g.restore();
    // Solid oak/walnut outer frame + warm cream mat board
    drawPolyOn(g, [p0, p1, p2, p3], "#faf8f3", shadeHex(cf.barFront, -0.08), 2.1);
    const ux = p1.x - p0.x, uy = p1.y - p0.y;
    const vx = p3.x - p0.x, vy = p3.y - p0.y;
    const aPt = (u, v) => ({ x: p0.x + ux * u + vx * v, y: p0.y + uy * u + vy * v });
    // Recessed archival print area inside mat border
    drawPolyOn(g, [aPt(0.12, 0.11), aPt(0.88, 0.11), aPt(0.88, 0.89), aPt(0.12, 0.89)], "#f2ede3", "rgba(90, 82, 72, 0.18)", 0.55);
    if (art.variant === "bauhaus") {
      drawPolyOn(g, [aPt(0.16, 0.16), aPt(0.56, 0.16), aPt(0.56, 0.54), aPt(0.16, 0.54)], cf.sofaThrow);
      drawPolyOn(g, [aPt(0.56, 0.16), aPt(0.84, 0.16), aPt(0.84, 0.36), aPt(0.56, 0.36)], cf.sofaMain);
      const cp = aPt(0.62, 0.68);
      g.fillStyle = cf.books[0];
      g.beginPath(); g.arc(cp.x, cp.y, 5.8, 0, Math.PI * 2); g.fill();
      g.strokeStyle = hexAlpha(c.ink, 0.55); g.lineWidth = 0.9;
      const l0 = aPt(0.18, 0.68), l1 = aPt(0.46, 0.68);
      g.beginPath(); g.moveTo(l0.x, l0.y); g.lineTo(l1.x, l1.y); g.stroke();
    } else if (art.variant === "botanical") {
      // Minimalist eucalyptus sprig w/ fine stem & layered sage leaves
      const sb = aPt(0.46, 0.18), st = aPt(0.56, 0.82);
      g.strokeStyle = "#486b4e"; g.lineWidth = 1.05;
      g.beginPath(); g.moveTo(sb.x, sb.y); g.quadraticCurveTo(aPt(0.52, 0.50).x, aPt(0.52, 0.50).y, st.x, st.y); g.stroke();
      const lvs = [[0.40, 0.34, -0.5, "#5a8660"], [0.62, 0.42, 0.45, "#6b9972"], [0.42, 0.56, -0.4, "#517c58"], [0.64, 0.64, 0.5, "#78a67e"], [0.53, 0.78, 0.05, "#619168"]];
      for (const [lu, lv, rot, col] of lvs) {
        const lp = aPt(lu, lv);
        g.fillStyle = col;
        g.beginPath(); g.ellipse(lp.x, lp.y, 3.6, 2.2, rot, 0, Math.PI * 2); g.fill();
      }
    } else if (art.variant === "horizon") {
      // Layered minimalist coastal/mountain horizon print + tiny sun disc
      drawPolyOn(g, [aPt(0.13, 0.54), aPt(0.87, 0.54), aPt(0.87, 0.88), aPt(0.13, 0.88)], hexAlpha(cf.sofaThrow, 0.28));
      const sun = aPt(0.64, 0.71);
      g.fillStyle = "#e8a862";
      g.beginPath(); g.arc(sun.x, sun.y, 3.6, 0, Math.PI * 2); g.fill();
      drawPolyOn(g, [aPt(0.13, 0.38), aPt(0.87, 0.38), aPt(0.87, 0.54), aPt(0.13, 0.54)], hexAlpha(cf.sofaMain, 0.55));
      drawPolyOn(g, [aPt(0.13, 0.12), aPt(0.87, 0.12), aPt(0.87, 0.38), aPt(0.13, 0.38)], hexAlpha(cf.rugBorder, 0.72));
    } else {
      g.strokeStyle = hexAlpha(c.ink, 0.82);
      g.lineWidth = 1.9;
      g.lineCap = "round";
      const s0 = aPt(0.24, 0.70), s1 = aPt(0.74, 0.56), s2 = aPt(0.32, 0.28);
      g.beginPath(); g.moveTo(s0.x, s0.y); g.quadraticCurveTo(s1.x, s1.y, s2.x, s2.y); g.stroke();
      const dot = aPt(0.68, 0.28);
      g.fillStyle = cf.sofaThrow;
      g.beginPath(); g.arc(dot.x, dot.y, 2.5, 0, Math.PI * 2); g.fill();
    }
  }

  function paintStaticWallFrames(g) {
    const c = geo.colors;
    const cf = geo.craft;
    const brAnnex = geo.bedroom?.isAnnex ? geo.bedroom : null;
    const neSpanLen = brAnnex ? brAnnex.ax1 : ISO_COLS;
    const thick = 0.24;
    const mullionCol = shadeHex(c.glassMullion, 0.08);

    function paintOneFrame(isNW) {
      const isExterior = isNW ? outerWallStyle.west === "exterior" : outerWallStyle.north === "exterior";
      if (!isExterior) {
        paintInteriorPartitionWall25D(g, isNW, geo, { paintFramedArtOn });
        return;
      }

      const spanLen = isNW ? ISO_ROWS : neSpanLen;
      const p0 = isoToWorld(0, 0, 0);
      const p1 = isNW ? isoToWorld(0, ISO_ROWS, 0) : isoToWorld(neSpanLen, 0, 0);
      const p2 = isNW ? isoToWorld(0, ISO_ROWS, WALL_H) : isoToWorld(neSpanLen, 0, WALL_H);
      const p3 = isoToWorld(0, 0, WALL_H);

      // Exterior architectural parapet cap (omit side end-caps since outer extended curtain walls continue seamlessly!)
      if (isNW) {
        drawPolyOn(g, [isoToWorld(-thick, 0, WALL_H), isoToWorld(0, 0, WALL_H), isoToWorld(0, ISO_ROWS, WALL_H), isoToWorld(-thick, ISO_ROWS, WALL_H)], c.wallPlaster, shadeHex(c.plinthFront, -0.08), 0.75);
      } else {
        drawPolyOn(g, [isoToWorld(0, -thick, WALL_H), isoToWorld(neSpanLen, -thick, WALL_H), isoToWorld(neSpanLen, 0, WALL_H), isoToWorld(0, 0, WALL_H)], c.wallPlaster, shadeHex(c.plinthFront, -0.08), 0.75);
      }

      g.save();
      g.beginPath();
      g.moveTo(p0.x, p0.y); g.lineTo(p1.x, p1.y); g.lineTo(p2.x, p2.y); g.lineTo(p3.x, p3.y);
      g.closePath();
      g.clip();

      // Very delicate subtle diagonal specular glass reflection sheen (no harsh thick white stripes!)
      const sheenCount = !isNW && brAnnex ? 4 : 3;
      for (let k = 0; k < sheenCount; k++) {
        const u = 0.11 + k * (0.86 / sheenCount);
        const a = isNW ? isoToWorld(0, u * spanLen, WALL_H) : isoToWorld(u * spanLen, 0, WALL_H);
        const b = isNW ? isoToWorld(0, (u + 0.042) * spanLen, WALL_H) : isoToWorld((u + 0.042) * spanLen, 0, WALL_H);
        const cc = isNW ? isoToWorld(0, (u + 0.12) * spanLen, 0.42) : isoToWorld((u + 0.12) * spanLen, 0, 0.42);
        const d = isNW ? isoToWorld(0, (u + 0.078) * spanLen, 0.42) : isoToWorld((u + 0.078) * spanLen, 0, 0.42);
        drawPolyOn(g, [a, b, cc, d], "rgba(255, 255, 255, 0.055)");
        const e = isNW ? isoToWorld(0, (u + 0.058) * spanLen, WALL_H) : isoToWorld((u + 0.058) * spanLen, 0, WALL_H);
        const f = isNW ? isoToWorld(0, (u + 0.073) * spanLen, WALL_H) : isoToWorld((u + 0.073) * spanLen, 0, WALL_H);
        const h1 = isNW ? isoToWorld(0, (u + 0.15) * spanLen, 0.42) : isoToWorld((u + 0.15) * spanLen, 0, 0.42);
        const h2 = isNW ? isoToWorld(0, (u + 0.135) * spanLen, 0.42) : isoToWorld((u + 0.135) * spanLen, 0, 0.42);
        drawPolyOn(g, [e, f, h1, h2], "rgba(255, 255, 255, 0.032)");
      }

      // Low Warm Architectural Baseboard / Knee Wall + Molding Reveal + Oak Sill Ledge
      const kb2 = isNW ? isoToWorld(0, ISO_ROWS, 0.42) : isoToWorld(neSpanLen, 0, 0.42);
      const kb3 = isoToWorld(0, 0, 0.42);
      drawPolyOn(g, [p0, p1, kb2, kb3], isNW ? c.wallPlaster : c.wallShade, hexAlpha(c.ink, 0.18), 0.72);
      // Recessed skirting baseboard band + subtle shadow line
      const sk2 = isNW ? isoToWorld(0, ISO_ROWS, 0.14) : isoToWorld(neSpanLen, 0, 0.14);
      const sk3 = isoToWorld(0, 0, 0.14);
      drawPolyOn(g, [p0, p1, sk2, sk3], shadeHex(isNW ? c.wallPlaster : c.wallShade, -0.06));
      g.strokeStyle = hexAlpha(c.ink, 0.14);
      g.lineWidth = 0.7;
      g.beginPath(); g.moveTo(sk3.x, sk3.y); g.lineTo(sk2.x, sk2.y); g.stroke();
      // Warm mitered oak window sill ledge + crisp shadow underneath
      const slA = isoToWorld(0, 0, 0.39);
      const slB = isNW ? isoToWorld(0, ISO_ROWS, 0.39) : isoToWorld(neSpanLen, 0, 0.39);
      g.strokeStyle = "rgba(38, 28, 18, 0.16)";
      g.lineWidth = 1.4;
      g.beginPath(); g.moveTo(slA.x, slA.y); g.lineTo(slB.x, slB.y); g.stroke();
      g.strokeStyle = shadeHex(c.deskEdge, -0.06);
      g.lineWidth = 2.1;
      g.beginPath(); g.moveTo(kb3.x, kb3.y); g.lineTo(kb2.x, kb2.y); g.stroke();
      g.strokeStyle = hexAlpha(c.ink, 0.28);
      g.lineWidth = 1.25;
      g.beginPath(); g.moveTo(p0.x, p0.y); g.lineTo(p1.x, p1.y); g.stroke();

      // Solid Plaster Piers (w/ subtle picture-rail molding) & Slim Crisp Mullions
      const wins = isNW
        ? geo.westWindows
        : (brAnnex?.annexWindow ? [...geo.northWindows, brAnnex.annexWindow] : geo.northWindows);
      const solidCol = isNW ? c.wallPlaster : c.wallShade;
      const solidStroke = hexAlpha(c.plinthDeep, 0.55);
      const paintPier = (a0, a1, tintCol = solidCol, wainCol = null) => {
        const sA = isNW ? isoToWorld(0, a0, 0) : isoToWorld(a0, 0, 0);
        const sB = isNW ? isoToWorld(0, a1, 0) : isoToWorld(a1, 0, 0);
        const sC = isNW ? isoToWorld(0, a1, WALL_H) : isoToWorld(a1, 0, WALL_H);
        const sD = isNW ? isoToWorld(0, a0, WALL_H) : isoToWorld(a0, 0, WALL_H);
        drawPolyOn(g, [sA, sB, sC, sD], tintCol, solidStroke, 0.72);
        if (wainCol) {
          const wA = isNW ? isoToWorld(0, a0, 0.62) : isoToWorld(a0, 0, 0.62);
          const wB = isNW ? isoToWorld(0, a1, 0.62) : isoToWorld(a1, 0, 0.62);
          drawPolyOn(g, [sA, sB, wB, wA], wainCol, hexAlpha(c.ink, 0.16), 0.65);
        }
        // Baseboard + subtle upper molding reveal on solid pier
        const bA = isNW ? isoToWorld(0, a0, 0.14) : isoToWorld(a0, 0, 0.14);
        const bB = isNW ? isoToWorld(0, a1, 0.14) : isoToWorld(a1, 0, 0.14);
        drawPolyOn(g, [sA, sB, bB, bA], shadeHex(wainCol || tintCol, -0.06));
        const mA = isNW ? isoToWorld(0, a0, 3.08) : isoToWorld(a0, 0, 3.08);
        const mB = isNW ? isoToWorld(0, a1, 3.08) : isoToWorld(a1, 0, 3.08);
        g.strokeStyle = hexAlpha(c.ink, 0.12);
        g.lineWidth = 0.75;
        g.beginPath(); g.moveTo(mA.x, mA.y); g.lineTo(mB.x, mB.y); g.stroke();
      };
      let cursor = 0;
      for (const w of wins) {
        const isBedroomWin = !isNW && brAnnex && w === brAnnex.annexWindow;
        if (w.s0 > cursor + 0.05) {
          if (isBedroomWin && cursor < ISO_COLS - 0.05) {
            paintPier(cursor, ISO_COLS);
            paintPier(ISO_COLS, w.s0, shadeHex(brAnnex.palette.wallTint, -0.02), brAnnex.palette.wallAccent);
          } else if (isBedroomWin) {
            paintPier(cursor, w.s0, shadeHex(brAnnex.palette.wallTint, -0.02), brAnnex.palette.wallAccent);
          } else {
            paintPier(cursor, w.s0);
          }
        }
        if (isBedroomWin) {
          // Cozy lower wainscot under the bedroom window sill (z=0..0.72) + oak sill ledge
          const sillZ = 0.72;
          const ws0 = isoToWorld(w.s0, 0, 0), ws1 = isoToWorld(w.s1, 0, 0);
          const ws2 = isoToWorld(w.s1, 0, sillZ), ws3 = isoToWorld(w.s0, 0, sillZ);
          drawPolyOn(g, [ws0, ws1, ws2, ws3], brAnnex.palette.wallAccent, hexAlpha(c.ink, 0.18), 0.7);
          const head0 = isoToWorld(w.s0, 0, 3.12), head1 = isoToWorld(w.s1, 0, 3.12);
          const head2 = isoToWorld(w.s1, 0, WALL_H), head3 = isoToWorld(w.s0, 0, WALL_H);
          drawPolyOn(g, [head0, head1, head2, head3], shadeHex(brAnnex.palette.wallTint, -0.02), solidStroke, 0.65);

          // Slim crisp bedroom window mullions (`mullions: 1` -> 2 bright panes)
          const mCount = Math.max(1, (w.mullions ?? 1) + 1);
          for (let mi = 0; mi <= mCount; mi++) {
            const pos = lerp(w.s0, w.s1, mi / mCount);
            const ma = isoToWorld(pos, 0, sillZ);
            const mb = isoToWorld(pos, 0, 3.12);
            g.strokeStyle = hexAlpha(mullionCol, mi === 0 || mi === mCount ? 0.88 : 0.72);
            g.lineWidth = mi === 0 || mi === mCount ? 1.85 : 1.35;
            g.beginPath(); g.moveTo(ma.x, ma.y); g.lineTo(mb.x, mb.y); g.stroke();
          }
          // Upper transom & oak sill bar
          g.strokeStyle = hexAlpha(mullionCol, 0.74);
          g.lineWidth = 1.25;
          g.beginPath(); g.moveTo(head0.x, head0.y); g.lineTo(head1.x, head1.y); g.stroke();
          g.strokeStyle = shadeHex(brAnnex.palette.bedWood, 0.08);
          g.lineWidth = 2.4;
          g.beginPath(); g.moveTo(ws3.x, ws3.y); g.lineTo(ws2.x, ws2.y); g.stroke();

          // Soft sheer tied-back bedroom window half-curtains framing the glass (leaves central sky view wide open!)
          const cCol = hexAlpha(brAnnex.palette.curtain || "#f4efe6", 0.68);
          const cEdge = hexAlpha(shadeHex(brAnnex.palette.curtain || "#f4efe6", -0.18), 0.72);
          const cSpan = (w.s1 - w.s0) * 0.24;
          for (const side of [-1, 1]) {
            const outX = side === -1 ? w.s0 + 0.02 : w.s1 - 0.02;
            const inTop = side === -1 ? w.s0 + cSpan : w.s1 - cSpan;
            const inTie = side === -1 ? w.s0 + cSpan * 0.44 : w.s1 - cSpan * 0.44;
            const inBot = side === -1 ? w.s0 + cSpan * 0.72 : w.s1 - cSpan * 0.72;
            drawPolyOn(
              g,
              [
                isoToWorld(outX, 0, 3.10),
                isoToWorld(inTop, 0, 3.10),
                isoToWorld(inTie, 0, 1.56),
                isoToWorld(inBot, 0, sillZ + 0.04),
                isoToWorld(outX, 0, sillZ + 0.04),
              ],
              cCol,
              cEdge,
              0.65,
            );
            const tA = isoToWorld(outX, 0, 1.56), tB = isoToWorld(inTie, 0, 1.56);
            g.strokeStyle = cf.brassTrim; g.lineWidth = 1.15;
            g.beginPath(); g.moveTo(tA.x, tA.y); g.lineTo(tB.x, tB.y); g.stroke();
          }
          // Delicate brushed-brass curtain rod above window head
          const rA = isoToWorld(w.s0 - 0.09, 0, 3.16), rB = isoToWorld(w.s1 + 0.09, 0, 3.16);
          g.strokeStyle = cf.brassTrim; g.lineWidth = 1.65; g.lineCap = "round";
          g.beginPath(); g.moveTo(rA.x, rA.y); g.lineTo(rB.x, rB.y); g.stroke();
          cursor = w.s1;
          continue;
        }
        // Slim crisp architectural graphite mullions (refined 1.35px interior, 1.8px jambs)
        const mCount = Math.max(1, (w.mullions || 2) + 1);
        for (let mi = 0; mi <= mCount; mi++) {
          const pos = lerp(w.s0, w.s1, mi / mCount);
          const ma = isNW ? isoToWorld(0, pos, 0.42) : isoToWorld(pos, 0, 0.42);
          const mb = isNW ? isoToWorld(0, pos, WALL_H) : isoToWorld(pos, 0, WALL_H);
          g.strokeStyle = hexAlpha(mullionCol, mi === 0 || mi === mCount ? 0.86 : 0.70);
          g.lineWidth = mi === 0 || mi === mCount ? 1.8 : 1.35;
          g.beginPath(); g.moveTo(ma.x, ma.y); g.lineTo(mb.x, mb.y); g.stroke();
          // Tiny brushed metallic highlight edge on interior mullions
          if (mi > 0 && mi < mCount) {
            g.strokeStyle = "rgba(255, 255, 255, 0.16)";
            g.lineWidth = 0.5;
            g.beginPath(); g.moveTo(ma.x + 0.9, ma.y); g.lineTo(mb.x + 0.9, mb.y); g.stroke();
          }
        }
        g.strokeStyle = hexAlpha(mullionCol, 0.68);
        g.lineWidth = 1.15;
        const trA = isNW ? isoToWorld(0, w.s0, 3.08) : isoToWorld(w.s0, 0, 3.08);
        const trB = isNW ? isoToWorld(0, w.s1, 3.08) : isoToWorld(w.s1, 0, 3.08);
        g.beginPath(); g.moveTo(trA.x, trA.y); g.lineTo(trB.x, trB.y); g.stroke();
        cursor = w.s1;
      }
      if (cursor < spanLen - 0.05) {
        if (!isNW && brAnnex && cursor >= ISO_COLS - 0.05) {
          paintPier(cursor, spanLen, shadeHex(brAnnex.palette.wallTint, -0.02), brAnnex.palette.wallAccent);
        } else {
          paintPier(cursor, spanLen);
        }
      }

      if (!isNW) {
        for (const art of geo.decor.framedArt) paintFramedArtOn(g, art);
        if (brAnnex) {
          // Subtle vertical timber pilaster seam marking main studio ↔ bedroom wing join at `ix=18.25`
          const jBot = isoToWorld(brAnnex.wallW, 0, 0);
          const jTop = isoToWorld(brAnnex.wallW, 0, WALL_H);
          g.strokeStyle = hexAlpha(shadeHex(brAnnex.palette.bedWood, -0.08), 0.52);
          g.lineWidth = 2.0;
          g.beginPath(); g.moveTo(jBot.x, jBot.y); g.lineTo(jTop.x, jTop.y); g.stroke();

          // Dreamy framed mini botanical artwork on the annex north-east pier right above `bed_2`
          const pierX0 = (brAnnex.annexWindow ? brAnnex.annexWindow.s1 : ISO_COLS + 2.2) + 0.30;
          const pierX1 = Math.min(brAnnex.ax1 - 0.28, pierX0 + 0.86);
          if (brAnnex.northPierArt && pierX1 - pierX0 >= 0.42) {
            const f0 = isoToWorld(pierX0, 0.01, 1.32);
            const f1 = isoToWorld(pierX1, 0.01, 1.32);
            const f2 = isoToWorld(pierX1, 0.01, 2.06);
            const f3 = isoToWorld(pierX0, 0.01, 2.06);
            drawPolyOn(g, [f0, f1, f2, f3], "#faf7f2", shadeHex(brAnnex.palette.bedWood, -0.10), 1.5);
            const mp = (u, v) => ({
              x: lerp(lerp(f0.x, f1.x, u), lerp(f3.x, f2.x, u), v),
              y: lerp(lerp(f0.y, f1.y, u), lerp(f3.y, f2.y, u), v),
            });
            drawPolyOn(g, [mp(0.14, 0.14), mp(0.86, 0.14), mp(0.86, 0.86), mp(0.14, 0.86)], "#dfe8dc");
            const s0 = mp(0.42, 0.22), s1 = mp(0.58, 0.78);
            g.strokeStyle = "#527358"; g.lineWidth = 1.05;
            g.beginPath(); g.moveTo(s0.x, s0.y); g.lineTo(s1.x, s1.y); g.stroke();
            g.fillStyle = "#6c9172";
            const l1 = mp(0.36, 0.50), l2 = mp(0.64, 0.46), l3 = mp(0.52, 0.72);
            g.beginPath();
            g.ellipse(l1.x, l1.y, 2.6, 1.3, -0.45, 0, Math.PI * 2);
            g.ellipse(l2.x, l2.y, 2.6, 1.3, 0.45, 0, Math.PI * 2);
            g.ellipse(l3.x, l3.y, 2.1, 1.1, 0.1, 0, Math.PI * 2);
            g.fill();
          }
        }
      }
      g.restore();

      // Clean slim header rail + subtle cornice shadow
      g.strokeStyle = hexAlpha(mullionCol, 0.88);
      g.lineWidth = 2.0;
      g.beginPath(); g.moveTo(p3.x, p3.y); g.lineTo(p2.x, p2.y); g.stroke();
    }

    paintOneFrame(true);
    paintOneFrame(false);
    const cornerH = (outerWallStyle.west === "exterior" || outerWallStyle.north === "exterior") ? WALL_H : INT_WALL_H;
    const cBot = isoToWorld(0, 0, 0), cTop = isoToWorld(0, 0, cornerH);
    g.strokeStyle = hexAlpha(mullionCol, 0.92);
    g.lineWidth = 2.8;
    g.beginPath(); g.moveTo(cBot.x, cBot.y); g.lineTo(cTop.x, cTop.y); g.stroke();
    g.strokeStyle = hexAlpha(cf.brassTrim, 0.30);
    g.lineWidth = 0.7;
    g.beginPath(); g.moveTo(cBot.x + 1.2, cBot.y); g.lineTo(cTop.x + 1.2, cTop.y); g.stroke();
  }

  function paintDeskBaseOn(g, desk) {
    const c = geo.colors;
    const cf = geo.craft;
    const { x0: gx, y0: gy, w, d } = desk;
    const dIdx = desk.index | 0;

    // Grounded 2-tier warm-charcoal contact AO shadow
    drawGroundedBoxShadowOn(g, gx, gy, gx + w, gy + d, 1.0);

    // Tapered desk legs + rear cable crossbar
    const legH = 0.72;
    const inset = 0.09;
    g.strokeStyle = shadeHex(c.deskEdge, -0.26);
    g.lineWidth = 2.6;
    g.lineCap = "round";
    for (const [lx, ly] of [[gx + inset, gy + inset], [gx + w - inset, gy + inset], [gx + inset, gy + d - inset], [gx + w - inset, gy + d - inset]]) {
      const a = isoToWorld(lx, ly, 0), b = isoToWorld(lx, ly, legH);
      g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
    }
    g.lineWidth = 1.5;
    const cbA = isoToWorld(gx + inset, gy + inset, 0.42), cbB = isoToWorld(gx + w - inset, gy + inset, 0.42);
    g.beginPath(); g.moveTo(cbA.x, cbA.y); g.lineTo(cbB.x, cbB.y); g.stroke();

    // Slim under-desk 3-drawer pedestal with tiny brass pulls (tucked far right, clear of seated chair!)
    const pw = Math.min(0.36, w * 0.24);
    const pd = Math.max(0.34, d - 0.16);
    const px0 = gx + w - pw - 0.06;
    const py0 = gy + 0.08;
    drawIsoBoxOn(g, px0, py0, 0.05, pw, pd, legH - 0.06, cf.pedestal, cf.pedestalShade, cf.pedestalDeep, hexAlpha(c.ink, 0.28), 0.65);
    for (let dr = 0; dr < 3; dr++) {
      const z0 = 0.08 + dr * 0.205;
      if (dr > 0) {
        const sA = isoToWorld(px0, py0 + pd, z0), sB = isoToWorld(px0 + pw, py0 + pd, z0);
        g.strokeStyle = hexAlpha(c.ink, 0.28); g.lineWidth = 0.6;
        g.beginPath(); g.moveTo(sA.x, sA.y); g.lineTo(sB.x, sB.y); g.stroke();
      }
      const pA = isoToWorld(px0 + pw * 0.34, py0 + pd + 0.008, z0 + 0.11);
      const pB = isoToWorld(px0 + pw * 0.66, py0 + pd + 0.008, z0 + 0.11);
      g.strokeStyle = cf.brassTrim; g.lineWidth = 1.25;
      g.beginPath(); g.moveTo(pA.x, pA.y); g.lineTo(pB.x, pB.y); g.stroke();
    }

    // Crisp beveled oak desktop slab + subtle woodgrain highlight lines
    drawIsoBoxOn(g, gx, gy, legH, w, d, 0.10, c.deskHighlight, c.deskTop, shadeHex(c.deskEdge, -0.06), hexAlpha(c.ink, 0.30), 0.82);
    g.strokeStyle = "rgba(255,255,255,0.34)";
    g.lineWidth = 0.7;
    const gA = isoToWorld(gx + 0.06, gy + 0.06, legH + 0.102);
    const gB = isoToWorld(gx + w - 0.06, gy + 0.06, legH + 0.102);
    g.beginPath(); g.moveTo(gA.x, gA.y); g.lineTo(gB.x, gB.y); g.stroke();

    // Contrasting theme felt desk mat (crisp tactile dark felt vs pale oak desktop!)
    drawPolyOn(
      g,
      [isoToWorld(gx + w * 0.21, gy + d * 0.34, 0.826), isoToWorld(gx + w * 0.79, gy + d * 0.34, 0.826), isoToWorld(gx + w * 0.79, gy + d * 0.87, 0.826), isoToWorld(gx + w * 0.21, gy + d * 0.87, 0.826)],
      cf.deskMat,
      hexAlpha(cf.deskMatBorder, 0.65),
      0.65,
    );

    // Crisp dark mechanical keyboard w/ micro keycap rows + subtle accent Esc / Enter keys!
    const kx = gx + w * 0.27, ky = gy + d * 0.54, kw = w * 0.36, kd = d * 0.25;
    drawIsoBoxOn(g, kx, ky, 0.828, kw, kd, 0.032, "#353c49", "#252b36", "#1a1f28", "rgba(18,22,30,0.48)", 0.5);
    g.strokeStyle = "rgba(220, 228, 240, 0.42)";
    g.lineWidth = 0.72;
    for (let r = 0.26; r <= 0.76; r += 0.25) {
      const ka = isoToWorld(kx + 0.04, ky + kd * r, 0.864);
      const kb = isoToWorld(kx + kw - 0.04, ky + kd * r, 0.864);
      g.beginPath(); g.moveTo(ka.x, ka.y); g.lineTo(kb.x, kb.y); g.stroke();
    }
    const escPt = isoToWorld(kx + 0.045, ky + kd * 0.25, 0.866);
    g.fillStyle = cf.sofaThrow;
    g.fillRect(escPt.x - 1.3, escPt.y - 0.9, 2.4, 1.6);
    const entPt = isoToWorld(kx + kw - 0.06, ky + kd * 0.55, 0.866);
    g.fillStyle = c.accent;
    g.fillRect(entPt.x - 1.6, entPt.y - 0.9, 3.0, 1.6);

    // Sleek wireless mouse beside keyboard on desk mat
    const msPos = isoToWorld(gx + w * 0.71, gy + d * 0.67, 0.844);
    g.fillStyle = "#eceff4";
    g.strokeStyle = "rgba(35, 42, 56, 0.42)";
    g.lineWidth = 0.55;
    g.beginPath();
    g.ellipse(msPos.x, msPos.y, 3.2, 2.0, -0.45, 0, Math.PI * 2);
    g.fill();
    g.stroke();

    // Varied ceramic mug on cork/stone coaster
    const mugPalette = ["#fbf8f2", "#8ea78f", "#d67f64", "#6e8da6"];
    const mugCol = mugPalette[dIdx % mugPalette.length];
    const mugX = gx + w * 0.88, mugY = gy + d * 0.55;
    drawIsoCylinderOn(g, mugX, mugY, 0.822, 0.095, 0.012, "#cbb08c", "#b59872", "#9e825d");
    drawIsoCylinderOn(g, mugX, mugY, 0.834, 0.068, 0.115, mugCol, shadeHex(mugCol, -0.09), shadeHex(mugCol, -0.20), "rgba(60,52,44,0.28)");
    const mugTop = isoToWorld(mugX, mugY, 0.952);
    g.fillStyle = "#5c3922";
    g.beginPath(); g.ellipse(mugTop.x, mugTop.y, 1.85, 0.95, 0, 0, Math.PI * 2); g.fill();

    // Slim pen cup w/ colorful pencils & stylus on back-right corner
    const pcX = gx + w * 0.87, pcY = gy + d * 0.25;
    drawIsoCylinderOn(g, pcX, pcY, 0.824, 0.056, 0.115, "#424a58", "#343b47", "#262c36", "rgba(25,30,40,0.3)");
    const pcTop = isoToWorld(pcX, pcY, 0.94);
    const pens = [[-1.6, -5.2, "#f59e0b"], [0.4, -6.0, c.accent], [2.0, -4.6, cf.sofaThrow]];
    for (const [pdx, pdy, pcol] of pens) {
      g.strokeStyle = pcol; g.lineWidth = 1.05;
      g.beginPath(); g.moveTo(pcTop.x + pdx * 0.3, pcTop.y); g.lineTo(pcTop.x + pdx, pcTop.y + pdy); g.stroke();
    }

    // Colorful sticky note pad on front-right desk corner
    const padCols = ["#fef08a", "#bae6fd", "#fecdd3"];
    const pTop = padCols[dIdx % padCols.length];
    drawIsoBoxOn(g, gx + w * 0.81, gy + d * 0.74, 0.824, 0.14, 0.13, 0.018, pTop, shadeHex(pTop, -0.10), shadeHex(pTop, -0.22), "rgba(90,72,28,0.24)", 0.45);

    // Matte brass articulated desk lamp
    const lx = gx + w * 0.13, ly = gy + d * 0.24;
    drawIsoCylinderOn(g, lx, ly, 0.82, 0.092, 0.036, cf.brassTrim, shadeHex(cf.brassTrim, -0.15), shadeHex(cf.brassTrim, -0.28), "rgba(65,48,20,0.28)");
    const lampBase = isoToWorld(lx, ly, 0.86);
    const lampElbow = isoToWorld(lx - 0.05, ly - 0.04, 1.32);
    const lampHead = isoToWorld(lx + 0.14, ly + 0.10, 1.38);
    g.strokeStyle = shadeHex(cf.brassTrim, -0.16);
    g.lineWidth = 1.85;
    g.beginPath(); g.moveTo(lampBase.x, lampBase.y); g.lineTo(lampElbow.x, lampElbow.y); g.lineTo(lampHead.x, lampHead.y); g.stroke();
    g.fillStyle = cf.brassTrim;
    g.beginPath(); g.ellipse(lampHead.x, lampHead.y, 7.6, 4.6, -0.3, Math.PI, Math.PI * 2); g.closePath(); g.fill();
    g.strokeStyle = shadeHex(cf.brassTrim, -0.30); g.lineWidth = 0.65; g.stroke();

    // Studio Display stand, neck & aluminum monitor shell
    const mw = Math.min(0.84, w * 0.56);
    const mx = gx + (w - mw) * 0.5;
    const my = gy + d * 0.18;
    const mh = 0.54;
    drawIsoBoxOn(g, mx + mw * 0.30, my - 0.03, 0.822, mw * 0.40, 0.14, 0.024, "#e6eaf0", "#cbd2dc", "#aeb8c6", "rgba(40,48,62,0.28)", 0.45);
    const neckA = isoToWorld(mx + mw * 0.5, my + 0.02, 0.84);
    const neckB = isoToWorld(mx + mw * 0.5, my + 0.02, 1.02);
    g.strokeStyle = "#aeb7c6"; g.lineWidth = 2.9;
    g.beginPath(); g.moveTo(neckA.x, neckA.y); g.lineTo(neckB.x, neckB.y); g.stroke();
    drawIsoBoxOn(g, mx, my, 1.0, mw, 0.04, mh, "#eef1f6", "#182030", "#b3bcc9", "rgba(28,36,52,0.48)", 0.72);
    drawPolyOn(g, [isoToWorld(mx, my + 0.042, 1.0), isoToWorld(mx + mw, my + 0.042, 1.0), isoToWorld(mx + mw, my + 0.042, 1.045), isoToWorld(mx, my + 0.042, 1.045)], "#d7dde6");
    // Tiny colorful sticky note tabs perched along lower-right monitor bezel
    const sn1 = isoToWorld(mx + mw - 0.055, my + 0.048, 1.06);
    g.fillStyle = dIdx % 2 === 0 ? "#fde047" : "#fbcfe8";
    g.fillRect(sn1.x - 2.3, sn1.y - 2.4, 4.4, 4.4);
    const sn2 = isoToWorld(mx + mw - 0.13, my + 0.048, 1.055);
    g.fillStyle = dIdx % 3 === 0 ? "#a7f3d0" : "#bae6fd";
    g.fillRect(sn2.x - 2.0, sn2.y - 2.0, 3.8, 3.8);

    // Deterministic cycling personal left-side workstation vignette (mod 3)
    const variant = dIdx % 3;
    if (variant === 0) {
      // Open notebook + brass stylus + mini terracotta desk succulent
      drawIsoBoxOn(g, gx + 0.05, gy + d * 0.54, 0.824, 0.24, 0.26, 0.022, "#f8f5ee", cf.books[0], shadeHex(cf.books[0], -0.2), "rgba(55,48,40,0.28)", 0.45);
      const nbA = isoToWorld(gx + 0.17, gy + d * 0.55, 0.848), nbB = isoToWorld(gx + 0.17, gy + d * 0.79, 0.848);
      g.strokeStyle = "rgba(80,74,66,0.34)"; g.lineWidth = 0.6;
      g.beginPath(); g.moveTo(nbA.x, nbA.y); g.lineTo(nbB.x, nbB.y); g.stroke();
      const stA = isoToWorld(gx + 0.23, gy + d * 0.58, 0.852), stB = isoToWorld(gx + 0.26, gy + d * 0.76, 0.852);
      g.strokeStyle = cf.brassTrim; g.lineWidth = 1.1;
      g.beginPath(); g.moveTo(stA.x, stA.y); g.lineTo(stB.x, stB.y); g.stroke();
      drawIsoCylinderOn(g, gx + 0.14, gy + d * 0.41, 0.824, 0.056, 0.08, "#cc7e5a", "#b46846", "#9a5435");
      const sp = isoToWorld(gx + 0.14, gy + d * 0.41, 0.92);
      g.fillStyle = "#528c5c"; g.beginPath(); g.arc(sp.x, sp.y, 3.4, 0, Math.PI * 2); g.fill();
      g.fillStyle = "#76b380"; g.beginPath(); g.arc(sp.x + 1.0, sp.y - 1.0, 2.0, 0, Math.PI * 2); g.fill();
    } else if (variant === 1) {
      // Slim side laptop on desk + mini ceramic barrel cactus
      drawIsoBoxOn(g, gx + 0.04, gy + d * 0.55, 0.824, 0.25, 0.24, 0.016, "#d9dfe8", "#bcc4d1", "#a3adbd", "rgba(40,48,62,0.32)", 0.42);
      const l0 = isoToWorld(gx + 0.05, gy + d * 0.56, 0.84);
      const l1 = isoToWorld(gx + 0.28, gy + d * 0.56, 0.84);
      const l2 = isoToWorld(gx + 0.28, gy + d * 0.52, 1.04);
      const l3 = isoToWorld(gx + 0.05, gy + d * 0.52, 1.04);
      drawPolyOn(g, [l0, l1, l2, l3], "#243248", "#bcc4d1", 0.95);
      drawIsoCylinderOn(g, gx + 0.14, gy + d * 0.40, 0.824, 0.055, 0.075, "#ede8de", "#d5cec0", "#bfb7a7");
      const cp = isoToWorld(gx + 0.14, gy + d * 0.40, 0.94);
      g.fillStyle = "#4d8657"; g.beginPath(); g.ellipse(cp.x, cp.y, 2.8, 4.4, 0, 0, Math.PI * 2); g.fill();
      g.fillStyle = "#f472b6"; g.beginPath(); g.arc(cp.x, cp.y - 4.0, 1.3, 0, Math.PI * 2); g.fill();
    } else {
      // Sleek headphone stand w/ over-ear headphones + closed leather journal
      const hx = gx + 0.13, hy = gy + d * 0.44;
      drawIsoCylinderOn(g, hx, hy, 0.824, 0.06, 0.018, "#3e4654", "#2c3340", "#1e232d");
      const hb = isoToWorld(hx, hy, 0.84), ht = isoToWorld(hx, hy, 1.12);
      g.strokeStyle = "#343b48"; g.lineWidth = 1.6;
      g.beginPath(); g.moveTo(hb.x, hb.y); g.lineTo(ht.x, ht.y); g.stroke();
      g.strokeStyle = cf.sofaThrow; g.lineWidth = 2.0;
      g.beginPath(); g.arc(ht.x, ht.y + 3.0, 4.6, Math.PI, Math.PI * 2); g.stroke();
      g.fillStyle = "#262d3a";
      g.beginPath(); g.ellipse(ht.x - 4.4, ht.y + 4.4, 1.9, 2.8, 0, 0, Math.PI * 2); g.ellipse(ht.x + 4.4, ht.y + 4.4, 1.9, 2.8, 0, 0, Math.PI * 2); g.fill();
      drawIsoBoxOn(g, gx + 0.06, gy + d * 0.62, 0.824, 0.21, 0.20, 0.028, cf.books[1], shadeHex(cf.books[1], -0.14), shadeHex(cf.books[1], -0.26), "rgba(48,38,30,0.26)", 0.45);
    }
  }

  function paintCredenzaOn(g) {
    const c = geo.colors;
    const cf = geo.craft;
    const cr = geo.espressoBar.credenza;

    drawGroundedBoxShadowOn(g, cr.x0, cr.y0, cr.x1, cr.y1, 1.0);
    // Warm Shaker base cabinet + crisp honed-quartz countertop (zero speckles!)
    drawIsoBoxOn(g, cr.x0, cr.y0, 0, cr.w, cr.d, 0.78, shadeHex(c.wallShade, -0.02), shadeHex(c.wallShade, -0.08), shadeHex(c.plinthFront, -0.12), hexAlpha(c.ink, 0.30), 0.82);
    // Recessed toe-kick shadow strip
    drawPolyOn(g, [isoToWorld(cr.x0, cr.y1, 0), isoToWorld(cr.x1, cr.y1, 0), isoToWorld(cr.x1, cr.y1, 0.08), isoToWorld(cr.x0, cr.y1, 0.08)], "rgba(32, 26, 20, 0.24)");
    // Shaker inset cabinet door frames & matte-brass handles
    const doorStep = 0.78;
    for (let x = cr.x0 + 0.06; x < cr.x1 - 0.14; x += doorStep) {
      const dx1 = Math.min(cr.x1 - 0.06, x + doorStep - 0.04);
      if (dx1 - x < 0.24) break;
      drawPolyOn(
        g,
        [isoToWorld(x + 0.07, cr.y1 + 0.004, 0.14), isoToWorld(dx1 - 0.07, cr.y1 + 0.004, 0.14), isoToWorld(dx1 - 0.07, cr.y1 + 0.004, 0.70), isoToWorld(x + 0.07, cr.y1 + 0.004, 0.70)],
        shadeHex(c.wallShade, -0.12),
        hexAlpha(c.ink, 0.22),
        0.58,
      );
      const hA = isoToWorld(dx1 - 0.12, cr.y1 + 0.012, 0.50), hB = isoToWorld(dx1 - 0.12, cr.y1 + 0.012, 0.62);
      g.strokeStyle = cf.brassTrim; g.lineWidth = 1.45;
      g.beginPath(); g.moveTo(hA.x, hA.y); g.lineTo(hB.x, hB.y); g.stroke();
    }
    // Bright honed-quartz credenza slab
    drawIsoBoxOn(g, cr.x0 - 0.02, cr.y0, 0.78, cr.w + 0.04, cr.d + 0.03, 0.09, cf.quartzTop, cf.quartzLeft, cf.quartzRight, hexAlpha(c.ink, 0.26), 0.78);

    // Double stocked floating oak wall shelves (mugs, tea tins, leaning books, trailing pothos!)
    const shW = Math.max(0.85, cr.w - 0.36);
    const shX0 = cr.x0 + 0.18;
    // Lower floating shelf (z = 1.66)
    drawIsoBoxOn(g, shX0, cr.y0 - 0.02, 1.66, shW, 0.28, 0.07, c.deskHighlight, c.deskTop, shadeHex(c.deskEdge, -0.08), hexAlpha(c.ink, 0.26), 0.65);
    const mugCols = ["#f8f5ee", cf.sofaThrow, cf.sofaMain, "#f3ede2", "#3a4454", cf.brassTrim];
    for (let i = 0; i < 4; i++) {
      const mx = shX0 + 0.22 + i * (shW * 0.18);
      drawIsoCylinderOn(g, mx, cr.y0 + 0.12, 1.73, 0.068, 0.12, mugCols[i], shadeHex(mugCols[i], -0.10), shadeHex(mugCols[i], -0.22), "rgba(60,52,44,0.24)");
      if (i % 2 === 0) {
        // Stacked second espresso mug!
        drawIsoCylinderOn(g, mx, cr.y0 + 0.12, 1.85, 0.062, 0.10, "#faf8f3", "#e2dcd0", "#cdc5b7", "rgba(60,52,44,0.22)");
      }
    }
    // Tea tins on right of lower shelf
    drawIsoCylinderOn(g, shX0 + shW - 0.42, cr.y0 + 0.12, 1.73, 0.078, 0.20, "#6d8c74", "#58765f", "#45604b", "rgba(40,55,44,0.28)");
    drawIsoCylinderOn(g, shX0 + shW - 0.20, cr.y0 + 0.12, 1.73, 0.072, 0.17, cf.brassTrim, shadeHex(cf.brassTrim, -0.14), shadeHex(cf.brassTrim, -0.26), "rgba(60,48,22,0.26)");

    // Upper floating shelf (z = 2.18): leaning recipe/coffee books + ceramic vessel + trailing mini pothos
    drawIsoBoxOn(g, shX0 + 0.10, cr.y0 - 0.02, 2.18, Math.max(0.7, shW - 0.16), 0.26, 0.065, c.deskHighlight, c.deskTop, shadeHex(c.deskEdge, -0.08), hexAlpha(c.ink, 0.24), 0.62);
    for (let bi = 0; bi < 4; bi++) {
      const bx = shX0 + 0.26 + bi * 0.09;
      const bh = 0.24 + (bi % 2) * 0.06;
      const bcol = cf.books[bi % cf.books.length];
      drawIsoBoxOn(g, bx, cr.y0 + 0.04, 2.245, 0.072, 0.18, bh, bcol, shadeHex(bcol, -0.12), shadeHex(bcol, -0.24), "rgba(35,30,25,0.24)", 0.42);
    }
    drawIsoCylinderOn(g, shX0 + shW * 0.56, cr.y0 + 0.12, 2.245, 0.085, 0.22, "#ebe4d8", "#d6cec0", "#c2b8a8", "rgba(65,58,48,0.24)");
    drawTrailingPothosOn(g, shX0 + shW - 0.22, cr.y0 + 0.13, 2.245, 21);

    // Matte-black gooseneck pour-over kettle with curved spout
    const kx = cr.x0 + cr.w * 0.16, ky = cr.cy;
    drawIsoCylinderOn(g, kx, ky, 0.87, 0.115, 0.20, "#3b424f", "#2b313c", "#1c212a", "rgba(18,22,30,0.34)");
    const spA = isoToWorld(kx + 0.09, ky + 0.02, 0.91), spB = isoToWorld(kx + 0.23, ky + 0.08, 1.08);
    g.strokeStyle = "#2b313c"; g.lineWidth = 1.85; g.lineCap = "round";
    g.beginPath(); g.moveTo(spA.x, spA.y); g.quadraticCurveTo(spA.x + 6, spA.y - 2, spB.x, spB.y); g.stroke();

    // V60 ceramic pour-over dripper perched atop glass server carafe
    const vx = cr.x0 + cr.w * 0.36;
    drawIsoCylinderOn(g, vx, ky, 0.87, 0.095, 0.13, "rgba(210,228,242,0.55)", "#4c3222", "#3a2417", "rgba(255,255,255,0.52)");
    drawIsoCylinderOn(g, vx, ky, 1.00, 0.085, 0.08, "#faf7f0", "#e5ddd2", "#d2c8ba", "rgba(80,72,62,0.24)");

    // Conical burr espresso bean grinder (clear hopper w/ dark roast coffee beans)
    const grx = cr.x0 + cr.w * 0.56;
    drawIsoBoxOn(g, grx - 0.12, ky - 0.10, 0.87, 0.24, 0.20, 0.27, "#404857", "#2c3340", "#1c222e", "rgba(18,22,30,0.35)", 0.55);
    drawIsoCylinderOn(g, grx, ky, 1.14, 0.11, 0.16, "#4d3221", "#6b4730", "#3a2416", "rgba(255,255,255,0.48)");

    // Coffee bean glass jar + amber syrup bottle + sage matcha tin
    drawIsoCylinderOn(g, cr.x0 + cr.w * 0.74, ky, 0.87, 0.088, 0.20, "#c8aa82", "#5a3c28", "#422a1b", "rgba(255,255,255,0.40)");
    drawIsoCylinderOn(g, cr.x0 + cr.w * 0.86, ky - 0.04, 0.87, 0.052, 0.24, "#d99b44", "#b87928", "#8f5b1a", "rgba(75,45,15,0.28)");
    drawIsoCylinderOn(g, cr.x0 + cr.w * 0.90, ky + 0.10, 0.87, 0.082, 0.17, "#7c9b7e", "#668568", "#516e53", "rgba(40,56,42,0.26)");
  }

  function paintTerrazzoIslandOn(g) {
    const c = geo.colors;
    const cf = geo.craft;
    const co = geo.espressoBar.counter;
    const h = 0.96;

    // Grounded 2-tier contact AO shadow
    drawGroundedBoxShadowOn(g, co.x0, co.y0, co.x1, co.y1, 1.12);

    // Rich deep fluted vertical wood-slat apron cabinet
    drawIsoBoxOn(g, co.x0 + 0.03, co.y0 + 0.03, 0, co.w - 0.06, co.d - 0.06, h - 0.10, c.deskTop, cf.barFront, cf.barFrontShade, hexAlpha(c.ink, 0.34), 0.88);
    // Dark recessed plinth shadow under slats
    drawPolyOn(
      g,
      [isoToWorld(co.x0 + 0.03, co.y1 - 0.03, 0), isoToWorld(co.x1 - 0.03, co.y1 - 0.03, 0), isoToWorld(co.x1 - 0.03, co.y1 - 0.03, 0.09), isoToWorld(co.x0 + 0.03, co.y1 - 0.03, 0.09)],
      "rgba(24, 16, 10, 0.34)",
    );
    // Crisp alternating shadow groove + warm highlight rib vertical slats on front & side
    for (let sx = co.x0 + 0.13; sx < co.x1 - 0.08; sx += 0.125) {
      const a = isoToWorld(sx, co.y1 - 0.028, 0.09), b = isoToWorld(sx, co.y1 - 0.028, h - 0.11);
      g.strokeStyle = hexAlpha(cf.barGroove, 0.65); g.lineWidth = 0.95;
      g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
      const ha = isoToWorld(sx + 0.045, co.y1 - 0.028, 0.10), hb = isoToWorld(sx + 0.045, co.y1 - 0.028, h - 0.12);
      g.strokeStyle = "rgba(255, 232, 200, 0.15)"; g.lineWidth = 0.55;
      g.beginPath(); g.moveTo(ha.x, ha.y); g.lineTo(hb.x, hb.y); g.stroke();
    }
    for (let sy = co.y0 + 0.12; sy < co.y1 - 0.08; sy += 0.14) {
      const a = isoToWorld(co.x1 - 0.028, sy, 0.09), b = isoToWorld(co.x1 - 0.028, sy, h - 0.11);
      g.strokeStyle = hexAlpha(cf.barGroove, 0.58); g.lineWidth = 0.85;
      g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
    }
    // Sleek brushed-brass footrest rail + standoffs along customer front
    {
      const rY = co.y1 + 0.08;
      const rA = isoToWorld(co.x0 + 0.14, rY, 0.15), rB = isoToWorld(co.x1 - 0.14, rY, 0.15);
      g.strokeStyle = shadeHex(cf.brassTrim, -0.25); g.lineWidth = 2.1; g.lineCap = "round";
      g.beginPath(); g.moveTo(rA.x, rA.y + 0.7); g.lineTo(rB.x, rB.y + 0.7); g.stroke();
      g.strokeStyle = cf.brassTrim; g.lineWidth = 1.6;
      g.beginPath(); g.moveTo(rA.x, rA.y); g.lineTo(rB.x, rB.y); g.stroke();
      for (const u of [0.16, 0.50, 0.84]) {
        const bx = lerp(co.x0, co.x1, u);
        const s0 = isoToWorld(bx, co.y1 - 0.02, 0.15), s1 = isoToWorld(bx, rY, 0.15);
        g.strokeStyle = cf.brassTrim; g.lineWidth = 1.25;
        g.beginPath(); g.moveTo(s0.x, s0.y); g.lineTo(s1.x, s1.y); g.stroke();
      }
    }

    // Crisp bright honed-quartz countertop slab (ZERO messy terrazzo confetti speckles!)
    drawPolyOn(
      g,
      [isoToWorld(co.x0 + 0.02, co.y1 - 0.02, h - 0.14), isoToWorld(co.x1 - 0.02, co.y1 - 0.02, h - 0.14), isoToWorld(co.x1 - 0.02, co.y1 - 0.02, h - 0.09), isoToWorld(co.x0 + 0.02, co.y1 - 0.02, h - 0.09)],
      "rgba(24, 18, 12, 0.22)",
    );
    drawIsoBoxOn(g, co.x0, co.y0, h - 0.10, co.w, co.d, 0.12, cf.quartzTop, cf.quartzLeft, cf.quartzRight, hexAlpha(c.ink, 0.28), 0.88);
    // Crisp specular quartz bevel rim along top front edge
    const qA = isoToWorld(co.x0 + 0.04, co.y1 - 0.02, h + 0.022), qB = isoToWorld(co.x1 - 0.04, co.y1 - 0.02, h + 0.022);
    g.strokeStyle = "rgba(255, 255, 255, 0.72)"; g.lineWidth = 0.85;
    g.beginPath(); g.moveTo(qA.x, qA.y); g.lineTo(qB.x, qB.y); g.stroke();

    // Dual-group stainless espresso machine (w/ pressure gauge, steam wand, stacked mugs & walnut portafilters!)
    const ew = Math.min(0.74, co.w * 0.27);
    const ed = Math.min(0.46, co.d * 0.68);
    const ex = geo.espressoBar.machinePos.ix - ew * 0.5;
    const ey = co.y0 + (co.d - ed) * 0.44;
    drawIsoBoxOn(g, ex, ey, h + 0.02, ew, ed, 0.45, "#f0f3f7", "#cfd6df", "#aeb7c4", "rgba(42,50,64,0.44)", 0.82);
    // Warm recessed stainless drip tray & cup warmer rail
    drawIsoBoxOn(g, ex + 0.03, ey + 0.03, h + 0.47, ew - 0.06, ed - 0.06, 0.045, "#e0e6ee", "#c5cdd8", "#a8b2c0");
    drawIsoCylinderOn(g, ex + ew * 0.26, ey + ed * 0.48, h + 0.515, 0.06, 0.075, "#fcfaf5", "#e5ddd1", "#cfc5b8", "rgba(65,58,48,0.22)");
    drawIsoCylinderOn(g, ex + ew * 0.26, ey + ed * 0.48, h + 0.59, 0.055, 0.065, "#faf7f0", "#dfd7cb", "#c8bfb2", "rgba(65,58,48,0.20)");
    drawIsoCylinderOn(g, ex + ew * 0.64, ey + ed * 0.48, h + 0.515, 0.06, 0.075, cf.sofaMain, cf.sofaShade, cf.sofaDeep, "rgba(45,55,68,0.22)");
    // Dark recessed brew bay
    drawPolyOn(g, [isoToWorld(ex + 0.06, ey + ed + 0.005, h + 0.06), isoToWorld(ex + ew - 0.06, ey + ed + 0.005, h + 0.06), isoToWorld(ex + ew - 0.06, ey + ed + 0.005, h + 0.29), isoToWorld(ex + 0.06, ey + ed + 0.005, h + 0.29)], "#1f2735");
    // Tiny analog pressure gauge dial on upper face
    const gaugeP = isoToWorld(ex + ew * 0.50, ey + ed + 0.008, h + 0.37);
    g.fillStyle = "#faf8f4"; g.strokeStyle = cf.brassTrim; g.lineWidth = 0.8;
    g.beginPath(); g.arc(gaugeP.x, gaugeP.y, 2.7, 0, Math.PI * 2); g.fill(); g.stroke();
    g.strokeStyle = "#dc2626"; g.lineWidth = 0.6;
    g.beginPath(); g.moveTo(gaugeP.x, gaugeP.y); g.lineTo(gaugeP.x + 1.5, gaugeP.y - 1.3); g.stroke();
    // Dual group heads, walnut portafilters & chrome steam wand
    for (const u of [0.30, 0.66]) {
      const gh = isoToWorld(ex + ew * u, ey + ed + 0.02, h + 0.25);
      const pf = isoToWorld(ex + ew * u + 0.07, ey + ed + 0.13, h + 0.21);
      g.strokeStyle = "#7b4e2d"; g.lineWidth = 1.85; g.lineCap = "round";
      g.beginPath(); g.moveTo(gh.x, gh.y); g.lineTo(pf.x, pf.y); g.stroke();
      g.fillStyle = "#e2e8f0"; g.beginPath(); g.arc(gh.x, gh.y, 2.2, 0, Math.PI * 2); g.fill();
      drawIsoCylinderOn(g, ex + ew * u, ey + ed - 0.02, h + 0.06, 0.055, 0.072, "#fbf8f2", "#dfd8ce", "#ccc3b8");
    }
    const sw0 = isoToWorld(ex + ew * 0.88, ey + ed + 0.01, h + 0.29), sw1 = isoToWorld(ex + ew * 0.94, ey + ed + 0.09, h + 0.14);
    g.strokeStyle = "#cbd5e1"; g.lineWidth = 1.1;
    g.beginPath(); g.moveTo(sw0.x, sw0.y); g.lineTo(sw1.x, sw1.y); g.stroke();

    // Amber caramel & vanilla syrup bottles next to espresso machine
    const syX = Math.min(co.x0 + co.w * 0.49, ex + ew + 0.14);
    drawIsoCylinderOn(g, syX, co.y0 + co.d * 0.30, h + 0.02, 0.042, 0.21, "#e2a246", "#c48024", "#985f16", "rgba(70,42,10,0.28)");
    drawIsoCylinderOn(g, syX + 0.10, co.y0 + co.d * 0.30, h + 0.02, 0.042, 0.19, "#f2dfb8", "#dcc496", "#bfa474", "rgba(80,64,34,0.26)");

    // Wooden pastry tray with golden flaky croissants
    const tx = co.x0 + co.w * 0.57, ty = co.y0 + co.d * 0.42;
    drawIsoBoxOn(g, tx, ty, h + 0.02, 0.40, 0.28, 0.028, "#d4b48a", "#ba976a", "#9f7d53", "rgba(70,50,28,0.26)", 0.45);
    for (const [dx, dy] of [[0.13, 0.13], [0.27, 0.15]]) {
      const cp = isoToWorld(tx + dx, ty + dy, h + 0.062);
      g.fillStyle = "#d98c36";
      g.strokeStyle = "#8c4e14";
      g.lineWidth = 0.6;
      g.beginPath(); g.ellipse(cp.x, cp.y, 4.7, 2.5, -0.35, 0, Math.PI * 2); g.fill(); g.stroke();
      g.fillStyle = "rgba(255, 224, 162, 0.45)";
      g.beginPath(); g.ellipse(cp.x - 1.0, cp.y - 0.7, 2.1, 0.9, -0.35, 0, Math.PI * 2); g.fill();
    }

    // Mini A-frame chalkboard menu easel on counter
    const chX = co.x0 + co.w * 0.74, chY = co.y0 + co.d * 0.30;
    const m0 = isoToWorld(chX - 0.11, chY + 0.04, h + 0.02);
    const m1 = isoToWorld(chX + 0.11, chY + 0.04, h + 0.02);
    const m2 = isoToWorld(chX + 0.11, chY - 0.02, h + 0.27);
    const m3 = isoToWorld(chX - 0.11, chY - 0.02, h + 0.27);
    drawPolyOn(g, [m0, m1, m2, m3], "#242c34", "#b58b5b", 1.25);
    g.strokeStyle = "rgba(248, 244, 232, 0.72)"; g.lineWidth = 0.7;
    for (const v of [0.32, 0.54, 0.74]) {
      const la = { x: lerp(m0.x, m3.x, v) + 2.2, y: lerp(m0.y, m3.y, v) + 0.5 };
      const lb = { x: lerp(m1.x, m2.x, v) - 2.2, y: lerp(m1.y, m2.y, v) - 0.5 };
      g.beginPath(); g.moveTo(la.x, la.y); g.lineTo(lb.x, lb.y); g.stroke();
    }

    // Glass pastry cloche dome w/ golden scones/muffins + crisp specular arc
    const pdIx = co.x0 + co.w * 0.88, pdIy = co.cy + 0.04;
    drawIsoCylinderOn(g, pdIx, pdIy, h + 0.02, 0.17, 0.032, "#e0c9a8", "#c8ae8a", "#b09470", "rgba(75,58,36,0.26)");
    const pd = isoToWorld(pdIx, pdIy, h + 0.052);
    g.fillStyle = "#c88642";
    g.beginPath(); g.ellipse(pd.x - 3.3, pd.y - 1.6, 4.1, 2.9, 0, 0, Math.PI * 2); g.ellipse(pd.x + 3.2, pd.y - 1.0, 4.0, 2.7, 0, 0, Math.PI * 2); g.fill();
    g.fillStyle = "#e2a964";
    g.beginPath(); g.ellipse(pd.x - 0.2, pd.y - 3.2, 3.3, 2.2, 0, 0, Math.PI * 2); g.fill();
    g.fillStyle = "rgba(222, 238, 252, 0.26)";
    g.strokeStyle = "rgba(255, 255, 255, 0.72)";
    g.lineWidth = 0.88;
    g.beginPath(); g.arc(pd.x, pd.y - 0.4, 10.6, Math.PI, Math.PI * 2); g.closePath(); g.fill(); g.stroke();
    // Little glass knob atop cloche dome
    g.fillStyle = "rgba(255, 255, 255, 0.82)";
    g.beginPath(); g.arc(pd.x, pd.y - 11.4, 1.5, 0, Math.PI * 2); g.fill();

    // Dual matte sorting waste bin tucked cleanly beside the right end of the bar counter
    const wbX = co.x1 + 0.06, wbY = co.y0 + 0.14;
    drawGroundedBoxShadowOn(g, wbX, wbY, wbX + 0.28, wbY + 0.42, 0.75);
    drawIsoBoxOn(g, wbX, wbY, 0, 0.26, 0.20, 0.44, "#4e5664", "#3d4450", "#2f3540", "rgba(20,24,32,0.34)", 0.55);
    drawIsoBoxOn(g, wbX, wbY + 0.22, 0, 0.26, 0.20, 0.44, "#5c7466", "#496052", "#394d41", "rgba(20,28,24,0.34)", 0.55);
    // Tiny lid slot trims
    drawPolyOn(g, [isoToWorld(wbX + 0.05, wbY + 0.06, 0.444), isoToWorld(wbX + 0.21, wbY + 0.06, 0.444), isoToWorld(wbX + 0.21, wbY + 0.14, 0.444), isoToWorld(wbX + 0.05, wbY + 0.14, 0.444)], "#1e242e");
    drawPolyOn(g, [isoToWorld(wbX + 0.05, wbY + 0.28, 0.444), isoToWorld(wbX + 0.21, wbY + 0.28, 0.444), isoToWorld(wbX + 0.21, wbY + 0.36, 0.444), isoToWorld(wbX + 0.05, wbY + 0.36, 0.444)], "#1f2e25");
  }

  function paintModularSofaOn(g) {
    const c = geo.colors;
    const cf = geo.craft;
    const s = geo.lounge.sofa;
    drawGroundedBoxShadowOn(g, s.x0, s.y0, s.x1, s.y1, 1.08);
    // Warm walnut/oak sofa plinth + tapered feet
    drawIsoBoxOn(g, s.x0 + 0.05, s.y0 + 0.05, 0.05, s.w - 0.10, s.d - 0.08, 0.11, c.tableWoodHi, cf.barFront, cf.barFrontShade, hexAlpha(c.ink, 0.26), 0.7);
    g.strokeStyle = cf.barGroove; g.lineWidth = 2.0;
    for (const [fx, fy] of [[s.x0 + 0.12, s.y1 - 0.06], [s.x1 - 0.12, s.y1 - 0.06], [s.x1 - 0.12, s.y0 + 0.08]]) {
      const a = isoToWorld(fx, fy, 0), b = isoToWorld(fx, fy, 0.06);
      g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
    }
    // 3 rich upholstered seat cushions w/ crisp piping & tuck highlights
    const segW = (s.w - 0.32) / 3;
    for (let i = 0; i < 3; i++) {
      const cx0 = s.x0 + 0.16 + i * segW;
      drawIsoBoxOn(g, cx0, s.y0 + 0.17, 0.16, segW - 0.024, s.d - 0.19, 0.28, cf.sofaMain, cf.sofaShade, cf.sofaDeep, hexAlpha(c.ink, 0.28), 0.74);
      const pA = isoToWorld(cx0 + 0.05, s.y1 - 0.06, 0.443), pB = isoToWorld(cx0 + segW - 0.07, s.y1 - 0.06, 0.443);
      g.strokeStyle = "rgba(255, 255, 255, 0.22)"; g.lineWidth = 0.7;
      g.beginPath(); g.moveTo(pA.x, pA.y); g.lineTo(pB.x, pB.y); g.stroke();
    }
    // High tailored backrest w/ 3 segmented back cushion seams + armrests
    drawIsoBoxOn(g, s.x0, s.y0, 0.16, s.w, 0.22, 0.73, cf.sofaMain, cf.sofaShade, cf.sofaDeep, hexAlpha(c.ink, 0.30), 0.80);
    for (let i = 1; i <= 2; i++) {
      const bx = s.x0 + 0.16 + i * segW;
      const ba = isoToWorld(bx, s.y0 + 0.222, 0.45), bb = isoToWorld(bx, s.y0 + 0.222, 0.86);
      g.strokeStyle = hexAlpha(cf.sofaDeep, 0.75); g.lineWidth = 0.9;
      g.beginPath(); g.moveTo(ba.x, ba.y); g.lineTo(bb.x, bb.y); g.stroke();
    }
    drawIsoBoxOn(g, s.x0, s.y0, 0.16, 0.16, s.d, 0.53, cf.sofaMain, cf.sofaShade, cf.sofaDeep, hexAlpha(c.ink, 0.28), 0.74);
    drawIsoBoxOn(g, s.x1 - 0.16, s.y0, 0.16, 0.16, s.d, 0.53, cf.sofaMain, cf.sofaShade, cf.sofaDeep, hexAlpha(c.ink, 0.28), 0.74);

    // Draped knit throw blanket over left armrest w/ subtle knit rib stripes & hem tassels
    drawIsoBoxOn(g, s.x0 - 0.025, s.y0 + 0.18, 0.21, 0.225, s.d * 0.56, 0.485, cf.sofaThrow, shadeHex(cf.sofaThrow, -0.12), shadeHex(cf.sofaThrow, -0.24), hexAlpha(c.ink, 0.24), 0.65);
    g.strokeStyle = "rgba(255, 248, 236, 0.28)"; g.lineWidth = 0.65;
    for (const u of [0.28, 0.48, 0.68]) {
      const ry = s.y0 + 0.18 + s.d * 0.56 * u;
      const ra = isoToWorld(s.x0 - 0.025, ry, 0.698), rb = isoToWorld(s.x0 + 0.20, ry, 0.698);
      g.beginPath(); g.moveTo(ra.x, ra.y); g.lineTo(rb.x, rb.y); g.stroke();
    }

    // 4 contrasting curated accent pillows tucked cleanly along backrest
    const pCols = cf.pillows;
    const pSpecs = [
      [s.x0 + 0.22, 0.27, 0.27, pCols[0]],
      [s.x0 + 0.45, 0.23, 0.22, pCols[1]],
      [s.x1 - 0.70, 0.23, 0.22, pCols[2]],
      [s.x1 - 0.47, 0.27, 0.27, pCols[3]],
    ];
    for (const [px, pw, ph, pcol] of pSpecs) {
      if (px + pw > s.x1 - 0.16) continue;
      drawIsoBoxOn(g, px, s.y0 + 0.19, 0.44, pw, 0.115, ph, pcol, shadeHex(pcol, -0.10), shadeHex(pcol, -0.22), hexAlpha(c.ink, 0.26), 0.62);
    }

    // Woven rattan storage basket w/ rolled cream throw tucked beside right armrest
    const bkX = s.x1 + 0.21, bkY = s.y0 + s.d * 0.52;
    drawIsoShadowOn(g, bkX, bkY, 0.20, 0.16);
    drawIsoCylinderOn(g, bkX, bkY, 0, 0.165, 0.27, "#c9b08d", "#b59a74", "#9a7f5b", "rgba(70,54,34,0.34)");
    const bkMid = isoToWorld(bkX, bkY, 0.14);
    g.strokeStyle = "rgba(86, 66, 40, 0.42)"; g.lineWidth = 0.7;
    g.beginPath(); g.ellipse(bkMid.x, bkMid.y, 7.6, 3.6, 0, 0, Math.PI); g.stroke();
    drawIsoCylinderOn(g, bkX - 0.03, bkY, 0.24, 0.09, 0.09, "#f4efe6", "#dfd7cb", "#cac1b4");
  }

  function paintCoffeeTableOn(g) {
    const c = geo.colors;
    const cf = geo.craft;
    const ct = geo.lounge.coffeeTable;
    drawGroundedBoxShadowOn(g, ct.x0, ct.y0, ct.x1, ct.y1, 1.0);
    g.strokeStyle = cf.barGroove; g.lineWidth = 2.15;
    for (const [dx, dy] of [[0.10, 0.10], [ct.w - 0.10, 0.10], [0.10, ct.d - 0.10], [ct.w - 0.10, ct.d - 0.10]]) {
      const a = isoToWorld(ct.x0 + dx, ct.y0 + dy, 0), b = isoToWorld(ct.x0 + dx, ct.y0 + dy, 0.36);
      g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
    }
    drawIsoBoxOn(g, ct.x0, ct.y0, 0.34, ct.w, ct.d, 0.088, c.tableWoodHi, c.tableWood, shadeHex(c.tableWoodDark, -0.06), hexAlpha(c.ink, 0.32), 0.82);
    // Stacked art books (left)
    drawIsoBoxOn(g, ct.x0 + ct.w * 0.08, ct.y0 + ct.d * 0.16, 0.428, ct.w * 0.28, ct.d * 0.42, 0.036, "#f5f1e8", cf.books[0], shadeHex(cf.books[0], -0.2), "rgba(35,45,65,0.28)", 0.48);
    drawIsoBoxOn(g, ct.x0 + ct.w * 0.10, ct.y0 + ct.d * 0.19, 0.464, ct.w * 0.24, ct.d * 0.35, 0.028, cf.books[1], shadeHex(cf.books[1], -0.14), shadeHex(cf.books[1], -0.26), "rgba(50,36,28,0.26)", 0.45);
    // Open illustrated magazine (front center)
    const mx = ct.x0 + ct.w * 0.34, my = ct.y0 + ct.d * 0.56;
    drawPolyOn(g, [isoToWorld(mx, my, 0.43), isoToWorld(mx + ct.w * 0.24, my, 0.43), isoToWorld(mx + ct.w * 0.24, my + ct.d * 0.30, 0.43), isoToWorld(mx, my + ct.d * 0.30, 0.43)], "#faf7f2", "rgba(90,82,70,0.32)", 0.5);
    drawPolyOn(g, [isoToWorld(mx + 0.02, my + 0.03, 0.432), isoToWorld(mx + ct.w * 0.10, my + 0.03, 0.432), isoToWorld(mx + ct.w * 0.10, my + ct.d * 0.20, 0.432), isoToWorld(mx + 0.02, my + ct.d * 0.20, 0.432)], hexAlpha(cf.sofaMain, 0.65));
    // Wooden serving tray holding 2 ceramic mugs (right)
    const tx = ct.x0 + ct.w * 0.58, ty = ct.y0 + ct.d * 0.24;
    drawIsoBoxOn(g, tx, ty, 0.428, ct.w * 0.34, ct.d * 0.54, 0.024, "#d8bd97", "#bf9f76", "#a6855c", "rgba(70,52,32,0.28)", 0.45);
    drawIsoCylinderOn(g, tx + ct.w * 0.11, ty + ct.d * 0.22, 0.452, 0.056, 0.082, "#fcfaf5", "#dfd7cb", "#cac0b2", "rgba(65,58,48,0.22)");
    drawIsoCylinderOn(g, tx + ct.w * 0.24, ty + ct.d * 0.36, 0.452, 0.056, 0.082, cf.sofaThrow, shadeHex(cf.sofaThrow, -0.12), shadeHex(cf.sofaThrow, -0.24), "rgba(65,45,35,0.22)");
    // Tiny ceramic olive-sprig bud vase
    const vx = ct.x0 + ct.w * 0.47, vy = ct.y0 + ct.d * 0.28;
    drawIsoCylinderOn(g, vx, vy, 0.428, 0.052, 0.13, "#ebe5da", "#d4ccc0", "#beb5a8", "rgba(65,58,48,0.24)");
    const vp = isoToWorld(vx, vy, 0.56);
    g.strokeStyle = "#5b7258"; g.lineWidth = 0.95;
    g.beginPath(); g.moveTo(vp.x, vp.y); g.quadraticCurveTo(vp.x + 2, vp.y - 6, vp.x + 4, vp.y - 10); g.stroke();
    g.fillStyle = "#7c9979";
    g.beginPath(); g.ellipse(vp.x + 1.5, vp.y - 5.5, 2.8, 1.3, -0.5, 0, Math.PI * 2); g.ellipse(vp.x + 4.4, vp.y - 8.5, 2.8, 1.3, 0.4, 0, Math.PI * 2); g.fill();
  }

  function paintPlantFoliageOn(g, pl) {
    // Baked at local origin (0, 0) = soil center so runtime sway is just 1 shear-transformed drawImage!
    const scale = pl.scale || 1;
    const kind = pl.kind;
    if (kind === "fiddle") {
      g.strokeStyle = "#5c4430"; g.lineWidth = 2.6 * scale; g.lineCap = "round";
      g.beginPath(); g.moveTo(0, 0); g.quadraticCurveTo(-1 * scale, -24 * scale, 0, -50 * scale); g.stroke();
      const leaves = [
        [-11, -18, -0.82, 11, 6.8, "#315b38"], [12, -20, 0.78, 11, 6.8, "#396640"],
        [-15, -28, -0.60, 12.8, 7.8, "#3d6e44"], [15, -30, 0.58, 12.8, 7.8, "#4b8052"],
        [-17, -39, -0.40, 13.5, 8.2, "#45784d"], [15, -41, 0.42, 13.5, 8.2, "#558c5d"],
        [-8, -49, -0.22, 12.5, 8.0, "#629c68"], [9, -50, 0.24, 12.5, 8.0, "#518758"],
        [0, -58, 0.0, 11.5, 7.8, "#72b077"],
      ];
      for (const [lx, ly, rot, rx, ry, col] of leaves) {
        g.save();
        g.translate(lx * scale, ly * scale);
        g.rotate(rot);
        g.fillStyle = col;
        g.strokeStyle = "rgba(22, 44, 26, 0.26)"; g.lineWidth = 0.65;
        g.beginPath(); g.ellipse(0, 0, rx * scale, ry * scale, 0, 0, Math.PI * 2); g.fill(); g.stroke();
        g.strokeStyle = "rgba(232, 250, 224, 0.30)"; g.lineWidth = 0.75;
        g.beginPath(); g.moveTo(-rx * 0.62 * scale, 0); g.lineTo(rx * 0.62 * scale, 0); g.stroke();
        g.restore();
      }
    } else if (kind === "olive") {
      g.strokeStyle = "#6c5846"; g.lineWidth = 2.1 * scale; g.lineCap = "round";
      g.beginPath();
      g.moveTo(0, 0); g.quadraticCurveTo(-1 * scale, -24 * scale, -8 * scale, -46 * scale);
      g.moveTo(0, -18 * scale); g.quadraticCurveTo(6 * scale, -34 * scale, 10 * scale, -52 * scale);
      g.moveTo(-2 * scale, -28 * scale); g.lineTo(1 * scale, -55 * scale);
      g.stroke();
      const twigs = [
        [-14, -32, -0.65, "#5c755f"], [12, -32, 0.68, "#647e67"],
        [-12, -41, -0.45, "#749078"], [14, -43, 0.46, "#7b977e"],
        [-6, -48, -0.25, "#87a48a"], [9, -50, 0.32, "#8ca890"],
        [0, -56, 0.06, "#9ab69d"], [4, -44, -0.1, "#a6c1a8"],
        [-8, -25, -0.78, "#607963"], [7, -27, 0.72, "#6c8670"],
      ];
      for (const [lx, ly, rot, col] of twigs) {
        g.save(); g.translate(lx * scale, ly * scale); g.rotate(rot);
        g.fillStyle = col;
        g.beginPath();
        g.ellipse(-3.8 * scale, 0, 5.4 * scale, 2.3 * scale, -0.28, 0, Math.PI * 2);
        g.ellipse(3.8 * scale, -1 * scale, 5.4 * scale, 2.3 * scale, 0.28, 0, Math.PI * 2);
        g.ellipse(0, -3.2 * scale, 4.4 * scale, 1.9 * scale, 0, 0, Math.PI * 2);
        g.fill();
        g.restore();
      }
    } else if (kind === "bamboo") {
      const culms = [[-7, -46, "#457d4c"], [0, -56, "#55945c"], [7, -43, "#3a6e42"], [-2.5, -36, "#4d8954"]];
      for (const [bx, bh, col] of culms) {
        g.strokeStyle = col; g.lineWidth = 2.6 * scale; g.lineCap = "round";
        g.beginPath(); g.moveTo(bx * 0.55 * scale, 0); g.quadraticCurveTo(bx * scale, bh * 0.5 * scale, bx * scale, bh * scale); g.stroke();
        // Crisp pale bamboo node rings
        g.strokeStyle = "rgba(220, 240, 200, 0.55)"; g.lineWidth = 0.85;
        for (const nt of [0.28, 0.56, 0.80]) {
          const nx = lerp(bx * 0.55, bx, nt) * scale, ny = bh * nt * scale;
          g.beginPath(); g.moveTo(nx - 1.6 * scale, ny); g.lineTo(nx + 1.6 * scale, ny); g.stroke();
        }
        g.fillStyle = shadeHex(col, 0.14);
        const topX = bx * scale, topY = bh * scale;
        g.beginPath();
        g.ellipse(topX - 6.5 * scale, topY + 2 * scale, 8.5 * scale, 2.5 * scale, -0.42, 0, Math.PI * 2);
        g.ellipse(topX + 6.5 * scale, topY + 4 * scale, 8.5 * scale, 2.5 * scale, 0.42, 0, Math.PI * 2);
        g.ellipse(topX, topY - 2.5 * scale, 7.5 * scale, 2.2 * scale, -0.1, 0, Math.PI * 2);
        g.fill();
      }
    } else {
      // Lush multi-tone Monstera with subtle fenestration highlight notches
      const fronds = [
        [-17, -14, -0.92, 12.8, 9.2, "#2f5f3c"], [17, -13, 0.88, 12.8, 9.2, "#386b45"],
        [-15, -27, -0.52, 14.5, 10.4, "#427a50"], [15, -28, 0.50, 14.5, 10.4, "#4f8a5d"],
        [-6, -34, -0.22, 13.0, 9.4, "#589566"], [7, -33, 0.24, 12.8, 9.2, "#4a8458"],
        [0, -39, 0.04, 14.0, 10.2, "#67a874"],
      ];
      for (const [lx, ly, rot, rx, ry, col] of fronds) {
        const tx = lx * scale, ty = ly * scale;
        g.strokeStyle = "#3c6947"; g.lineWidth = 1.65 * scale;
        g.beginPath(); g.moveTo(0, 0); g.quadraticCurveTo(lx * 0.4 * scale, ly * 0.5 * scale, tx, ty); g.stroke();
        g.save(); g.translate(tx, ty); g.rotate(rot);
        g.fillStyle = col;
        g.strokeStyle = "rgba(20, 44, 28, 0.24)"; g.lineWidth = 0.6;
        g.beginPath(); g.ellipse(0, 0, rx * scale, ry * scale, 0, 0, Math.PI * 2); g.fill(); g.stroke();
        g.strokeStyle = "rgba(225, 248, 220, 0.30)"; g.lineWidth = 0.78;
        g.beginPath();
        g.moveTo(-rx * 0.55 * scale, 0); g.lineTo(rx * 0.55 * scale, 0);
        g.moveTo(-rx * 0.2 * scale, -ry * 0.45 * scale); g.lineTo(0, 0); g.lineTo(rx * 0.25 * scale, ry * 0.45 * scale);
        g.stroke();
        g.restore();
      }
    }
  }

  function paintConfTableBaseOn(g) {
    const c = geo.colors;
    const cf = geo.craft;
    const tb = geo.meetingRoom.table;
    const cx = tb.cx, cy = tb.cy;
    // Soft 2-tier contact shadow under conference table
    drawIsoShadowOn(g, cx, cy, tb.rx * 1.12, 0.085);
    drawIsoShadowOn(g, cx, cy, tb.rx * 0.92, 0.14);
    drawIsoCylinderOn(g, cx - tb.rx * 0.42, cy, 0, 0.16, 0.74, c.deskTop, cf.barFront, cf.barFrontShade, hexAlpha(c.ink, 0.26));
    drawIsoCylinderOn(g, cx + tb.rx * 0.42, cy, 0, 0.16, 0.74, c.deskTop, cf.barFront, cf.barFrontShade, hexAlpha(c.ink, 0.26));
    const topZ = 0.76, thick = 0.098, steps = 28;
    const topPts = [], botPts = [];
    for (let i = 0; i < steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      topPts.push(isoToWorld(cx + Math.cos(a) * tb.rx, cy + Math.sin(a) * tb.ry, topZ + thick));
      botPts.push(isoToWorld(cx + Math.cos(a) * tb.rx, cy + Math.sin(a) * tb.ry, topZ));
    }
    drawPolyOn(g, botPts, shadeHex(c.deskEdge, -0.08), hexAlpha(c.ink, 0.30), 0.88);
    drawPolyOn(g, topPts, c.deskHighlight, hexAlpha(c.ink, 0.30), 0.88);
    const surfZ = topZ + thick + 0.006;
    // Central recessed holographic emitter ring
    const hc = isoToWorld(cx, cy, surfZ);
    g.save();
    g.translate(hc.x, hc.y);
    g.scale(1, 0.5);
    g.beginPath(); g.arc(0, 0, 15.5, 0, Math.PI * 2);
    g.fillStyle = hexAlpha(c.accent, 0.14); g.fill();
    g.strokeStyle = hexAlpha(c.accent, 0.55); g.lineWidth = 1.25; g.stroke();
    g.restore();

    // Tabletop lived-in meeting micro-props (speakerphone puck, water carafe + glasses, succulent dish, 2 open notebooks)
    drawIsoCylinderOn(g, cx - tb.rx * 0.34, cy + tb.ry * 0.10, surfZ, 0.09, 0.028, "#363e4d", "#262c38", "#1a1f28", "rgba(255,255,255,0.22)");
    const spDot = isoToWorld(cx - tb.rx * 0.34, cy + tb.ry * 0.10, surfZ + 0.03);
    g.fillStyle = "#34d399"; g.beginPath(); g.arc(spDot.x, spDot.y, 1.1, 0, Math.PI * 2); g.fill();

    // Glass water carafe + 2 tiny tumblers
    const wx = cx + tb.rx * 0.42, wy = cy - tb.ry * 0.14;
    drawIsoCylinderOn(g, wx, wy, surfZ, 0.068, 0.16, "#dcecf7", "#b8d7eb", "#94bdd6", "rgba(255,255,255,0.62)");
    drawIsoCylinderOn(g, wx + 0.12, wy + 0.08, surfZ, 0.036, 0.072, "#e8f4fc", "#c4e0f2", "#a2c9e2", "rgba(255,255,255,0.55)");
    drawIsoCylinderOn(g, wx - 0.08, wy + 0.12, surfZ, 0.036, 0.072, "#e8f4fc", "#c4e0f2", "#a2c9e2", "rgba(255,255,255,0.55)");

    // Shallow ceramic succulent dish
    const sx = cx - tb.rx * 0.56, sy = cy - tb.ry * 0.16;
    drawIsoCylinderOn(g, sx, sy, surfZ, 0.095, 0.048, "#ece6db", "#d5cdc0", "#bfb6a7", "rgba(70,62,52,0.26)");
    const sPt = isoToWorld(sx, sy, surfZ + 0.06);
    g.fillStyle = "#568f60"; g.beginPath(); g.arc(sPt.x - 1.5, sPt.y, 3.0, 0, Math.PI * 2); g.arc(sPt.x + 2.2, sPt.y + 0.5, 2.5, 0, Math.PI * 2); g.fill();
    g.fillStyle = "#76b280"; g.beginPath(); g.arc(sPt.x + 0.2, sPt.y - 1.4, 2.2, 0, Math.PI * 2); g.fill();

    // Two open notebooks near participant seats
    for (const [nx, ny] of [[cx - tb.rx * 0.20, cy + tb.ry * 0.48], [cx + tb.rx * 0.22, cy - tb.ry * 0.52]]) {
      drawPolyOn(g, [isoToWorld(nx - 0.11, ny - 0.07, surfZ), isoToWorld(nx + 0.11, ny - 0.07, surfZ), isoToWorld(nx + 0.11, ny + 0.07, surfZ), isoToWorld(nx - 0.11, ny + 0.07, surfZ)], "#faf7f0", "rgba(75,68,58,0.34)", 0.48);
      const ca = isoToWorld(nx, ny - 0.065, surfZ + 0.002), cb = isoToWorld(nx, ny + 0.065, surfZ + 0.002);
      g.strokeStyle = "rgba(85,78,68,0.34)"; g.lineWidth = 0.55;
      g.beginPath(); g.moveTo(ca.x, ca.y); g.lineTo(cb.x, cb.y); g.stroke();
    }
  }

  function paintBarStoolOn(g, ix, iy) {
    const c = geo.colors;
    const cf = geo.craft;
    drawIsoShadowOn(g, ix, iy, 0.24, 0.085);
    drawIsoShadowOn(g, ix, iy, 0.17, 0.14);
    const legs = [[-0.12, -0.12], [0.12, -0.12], [-0.12, 0.12], [0.12, 0.12]];
    g.strokeStyle = cf.barFrontShade; g.lineWidth = 1.65;
    g.beginPath();
    for (const [dx, dy] of legs) {
      const a = isoToWorld(ix + dx, iy + dy, 0), b = isoToWorld(ix + dx * 0.72, iy + dy * 0.72, 0.60);
      g.moveTo(a.x, a.y); g.lineTo(b.x, b.y);
    }
    g.stroke();
    const fr = isoToWorld(ix, iy, 0.22);
    g.strokeStyle = cf.brassTrim; g.lineWidth = 1.15;
    g.beginPath(); g.ellipse(fr.x, fr.y, 8, 4, 0, 0, Math.PI * 2); g.stroke();
    drawIsoCylinderOn(g, ix, iy, 0.58, 0.195, 0.082, cf.sofaMain, cf.sofaShade, cf.sofaDeep, hexAlpha(c.ink, 0.30));
  }

  function paintBistroTableOn(g, bt) {
    const c = geo.colors;
    const cf = geo.craft;
    const cx = bt.box.cx, cy = bt.box.cy;
    drawIsoShadowOn(g, cx, cy, 0.48, 0.085);
    drawIsoShadowOn(g, cx, cy, 0.32, 0.145);
    drawIsoCylinderOn(g, cx, cy, 0, 0.19, 0.035, "#3f4654", "#2e3440", "#1f242e");
    drawIsoCylinderOn(g, cx, cy, 0.03, 0.065, 0.65, "#4c5464", "#3a404c", "#2a2f3a");
    // Honed-quartz café tabletop w/ slim brass perimeter band
    drawIsoCylinderOn(g, cx, cy, 0.66, 0.42, 0.075, cf.quartzTop, cf.brassTrim, shadeHex(cf.brassTrim, -0.18), hexAlpha(c.ink, 0.28));
    // Ceramic latte cup on saucer
    drawIsoCylinderOn(g, cx - 0.16, cy + 0.08, 0.736, 0.075, 0.014, "#f4f1ea", "#dcd6ca", "#c6bfb2");
    drawIsoCylinderOn(g, cx - 0.16, cy + 0.08, 0.75, 0.052, 0.072, "#fcfaf5", "#e2dad0", "#ccc2b5", "rgba(70,60,50,0.24)");
    const lt = isoToWorld(cx - 0.16, cy + 0.08, 0.824);
    g.fillStyle = "#b07d52"; g.beginPath(); g.ellipse(lt.x, lt.y, 1.7, 0.9, 0, 0, Math.PI * 2); g.fill();
    // Small pastry plate w/ golden mini croissant
    drawIsoCylinderOn(g, cx + 0.02, cy + 0.18, 0.736, 0.082, 0.015, "#faf8f4", "#e0dad0", "#cbc4b8");
    const cp = isoToWorld(cx + 0.02, cy + 0.18, 0.756);
    g.fillStyle = "#d98e3b"; g.beginPath(); g.ellipse(cp.x, cp.y, 3.1, 1.7, -0.3, 0, Math.PI * 2); g.fill();
    // Slim open laptop on far side of bistro table
    drawIsoBoxOn(g, cx - 0.14, cy - 0.20, 0.736, 0.22, 0.16, 0.014, "#dce2eb", "#bfc7d4", "#a4aebe", "rgba(38,46,60,0.28)", 0.4);
    const l0 = isoToWorld(cx - 0.13, cy - 0.19, 0.75), l1 = isoToWorld(cx + 0.07, cy - 0.19, 0.75);
    const l2 = isoToWorld(cx + 0.07, cy - 0.23, 0.90), l3 = isoToWorld(cx - 0.13, cy - 0.23, 0.90);
    drawPolyOn(g, [l0, l1, l2, l3], "#243248", "#bfc7d4", 0.85);
    // Bud vase w/ delicate green sprig
    drawIsoCylinderOn(g, cx + 0.16, cy - 0.06, 0.736, 0.048, 0.125, cf.sofaMain, cf.sofaShade, cf.sofaDeep, "rgba(45,55,68,0.24)");
    const bp = isoToWorld(cx + 0.16, cy - 0.06, 0.865);
    g.strokeStyle = "#4d7c54"; g.lineWidth = 0.95;
    g.beginPath(); g.moveTo(bp.x, bp.y); g.lineTo(bp.x + 1.8, bp.y - 7.5); g.stroke();
    g.fillStyle = "#6ca472"; g.beginPath(); g.ellipse(bp.x + 2.2, bp.y - 6.8, 2.5, 1.4, -0.4, 0, Math.PI * 2); g.fill();
  }

  function paintLoungePoufOn(g, p, idx) {
    const c = geo.colors;
    const cf = geo.craft;
    drawIsoShadowOn(g, p.ix, p.iy, 0.30, 0.085);
    drawIsoShadowOn(g, p.ix, p.iy, 0.22, 0.14);
    const baseCol = idx % 2 === 0 ? cf.pillows[1] : cf.sofaThrow;
    drawIsoCylinderOn(g, p.ix, p.iy, 0, 0.235, 0.29, baseCol, shadeHex(baseCol, -0.11), shadeHex(baseCol, -0.23), hexAlpha(c.ink, 0.28));
    // Tactile knit horizontal rib bands around pouf circumference
    g.strokeStyle = "rgba(255, 250, 240, 0.26)"; g.lineWidth = 0.75;
    for (const rz of [0.10, 0.19]) {
      const rp = isoToWorld(p.ix, p.iy, rz);
      g.beginPath(); g.ellipse(rp.x, rp.y, 10.6, 5.1, 0, 0, Math.PI); g.stroke();
    }
    const tp = isoToWorld(p.ix, p.iy, 0.292);
    g.fillStyle = shadeHex(baseCol, -0.18);
    g.beginPath(); g.arc(tp.x, tp.y, 1.5, 0, Math.PI * 2); g.fill();
  }

  function paintFloorLampStemOn(g) {
    const fl = geo.decor.floorLamp;
    const cf = geo.craft;
    drawIsoShadowOn(g, fl.ix, fl.iy, 0.26, 0.085);
    drawIsoShadowOn(g, fl.ix, fl.iy, 0.18, 0.15);
    drawIsoCylinderOn(g, fl.ix, fl.iy, 0, 0.155, 0.055, cf.brassTrim, shadeHex(cf.brassTrim, -0.15), shadeHex(cf.brassTrim, -0.28), "rgba(60,46,20,0.32)");
    const bot = isoToWorld(fl.ix, fl.iy, 0.055);
    const top = isoToWorld(fl.ix, fl.iy, 2.08);
    const head = isoToWorld(fl.ix - 0.14, fl.iy + 0.16, 1.94);
    g.strokeStyle = cf.brassTrim; g.lineWidth = 2.05;
    g.beginPath(); g.moveTo(bot.x, bot.y); g.lineTo(top.x, top.y); g.quadraticCurveTo(top.x - 10, top.y - 6, head.x, head.y); g.stroke();
  }

  function paintWhiteboardFrameOn(g) {
    const wb = geo.whiteboard;
    const gx = wb.x0, gy = wb.midY, w = wb.w;
    drawIsoShadowOn(g, gx + w * 0.5, gy + 0.05, Math.min(0.80, w * 0.54), 0.12);
    for (const sx of [gx + 0.06, gx + w - 0.06]) {
      const fA = isoToWorld(sx, gy - 0.18, 0.04), fB = isoToWorld(sx, gy + 0.20, 0.04);
      g.strokeStyle = "#7a8496"; g.lineWidth = 2.5; g.lineCap = "round";
      g.beginPath(); g.moveTo(fA.x, fA.y); g.lineTo(fB.x, fB.y); g.stroke();
      const pBot = isoToWorld(sx, gy, 0.04), pTop = isoToWorld(sx, gy, 1.96);
      g.strokeStyle = "#dce1e9"; g.lineWidth = 3.0;
      g.beginPath(); g.moveTo(pBot.x, pBot.y); g.lineTo(pTop.x, pTop.y); g.stroke();
      g.strokeStyle = "#7a8496"; g.lineWidth = 0.85; g.stroke();
    }
    const tr0 = isoToWorld(gx + 0.12, gy + 0.04, 0.55);
    const tr1 = isoToWorld(gx + w - 0.12, gy + 0.04, 0.55);
    g.strokeStyle = "#a2acb9"; g.lineWidth = 2.8;
    g.beginPath(); g.moveTo(tr0.x, tr0.y); g.lineTo(tr1.x, tr1.y); g.stroke();
    for (let mi = 0; mi < 3; mi++) {
      const u = 0.24 + mi * 0.14;
      const ma = { x: lerp(tr0.x, tr1.x, u), y: lerp(tr0.y, tr1.y, u) - 1.5 };
      g.fillStyle = mi === 0 ? "#ef4444" : mi === 1 ? "#3b82f6" : "#10b981";
      g.fillRect(ma.x - 2, ma.y - 1.2, 4.5, 2.0);
    }
  }

  function paintPlantPotOn(g, pl) {
    const { ix, iy, pot, scale = 1 } = pl;
    const potCol = POT_HEX[pot] || POT_HEX.ceramic_cream;
    // 2-tier grounded contact AO shadow
    drawIsoShadowOn(g, ix, iy, 0.34 * scale, 0.09);
    drawIsoShadowOn(g, ix, iy, 0.24 * scale, 0.16);

    if (pot === "terracotta") {
      // Ribbed terracotta planter w/ ceramic drip saucer & rolled upper rim
      drawIsoCylinderOn(g, ix, iy, 0, 0.26 * scale, 0.055 * scale, potCol.left, potCol.right, shadeHex(potCol.right, -0.14), "rgba(85,45,28,0.32)");
      drawIsoCylinderOn(g, ix, iy, 0.05 * scale, 0.215 * scale, 0.31 * scale, potCol.top, potCol.left, potCol.right, "rgba(85,45,28,0.30)");
      g.strokeStyle = "rgba(92, 46, 26, 0.28)"; g.lineWidth = 0.72;
      for (const rz of [0.14, 0.22, 0.30]) {
        const rp = isoToWorld(ix, iy, rz * scale);
        g.beginPath(); g.ellipse(rp.x, rp.y, 10.2 * scale, 4.9 * scale, 0, 0, Math.PI); g.stroke();
      }
      drawIsoCylinderOn(g, ix, iy, 0.35 * scale, 0.235 * scale, 0.065 * scale, shadeHex(potCol.top, 0.06), potCol.top, potCol.left, "rgba(85,45,28,0.32)");
    } else if (pot === "matte_stone") {
      // Woven seagrass / rattan basket planter w/ darker woven rim
      drawIsoCylinderOn(g, ix, iy, 0, 0.225 * scale, 0.39 * scale, potCol.top, potCol.left, potCol.right, "rgba(76,60,38,0.34)");
      g.strokeStyle = "rgba(78, 60, 36, 0.36)"; g.lineWidth = 0.78;
      for (const rz of [0.09, 0.17, 0.25, 0.33]) {
        const rp = isoToWorld(ix, iy, rz * scale);
        g.beginPath(); g.ellipse(rp.x, rp.y, 10.6 * scale, 5.1 * scale, 0, 0, Math.PI); g.stroke();
      }
      // Subtle vertical basket stitch ticks
      g.strokeStyle = "rgba(255, 244, 224, 0.26)"; g.lineWidth = 0.65;
      for (let a = 0.25; a <= Math.PI - 0.25; a += 0.52) {
        const bot = isoToWorld(ix, iy, 0.06 * scale);
        const top = isoToWorld(ix, iy, 0.36 * scale);
        const ox = Math.cos(a) * 9.8 * scale, oy = Math.sin(a) * 4.5 * scale;
        g.beginPath(); g.moveTo(bot.x + ox, bot.y + oy); g.lineTo(top.x + ox, top.y + oy); g.stroke();
      }
    } else {
      // Footed matte ceramic planter (`ceramic_cream` / `ceramic_sage`) on tiny walnut stand legs
      g.strokeStyle = "#62462e"; g.lineWidth = 2.0 * scale; g.lineCap = "round";
      for (const [dx, dy] of [[-0.14, 0.12], [0.14, 0.12], [0.12, -0.14]]) {
        const a = isoToWorld(ix + dx * scale, iy + dy * scale, 0);
        const b = isoToWorld(ix + dx * scale, iy + dy * scale, 0.10 * scale);
        g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
      }
      drawIsoCylinderOn(g, ix, iy, 0.08 * scale, 0.22 * scale, 0.33 * scale, potCol.top, potCol.left, potCol.right, "rgba(62,56,48,0.30)");
      const rim = isoToWorld(ix, iy, 0.39 * scale);
      g.strokeStyle = "rgba(255, 255, 255, 0.35)"; g.lineWidth = 0.7;
      g.beginPath(); g.ellipse(rim.x, rim.y, 10.4 * scale, 4.9 * scale, 0, Math.PI, Math.PI * 2); g.stroke();
    }

    // Rich dark espresso potting soil + faint organic bark highlights
    const soil = isoToWorld(ix, iy, 0.405 * scale);
    g.fillStyle = "#3f3024";
    g.beginPath(); g.ellipse(soil.x, soil.y, 10.2 * scale, 4.9 * scale, 0, 0, Math.PI * 2); g.fill();
    g.fillStyle = "#5a4636";
    g.beginPath();
    g.arc(soil.x - 3.2 * scale, soil.y + 0.6 * scale, 1.3 * scale, 0, Math.PI * 2);
    g.arc(soil.x + 3.5 * scale, soil.y - 0.5 * scale, 1.1 * scale, 0, Math.PI * 2);
    g.fill();
  }

  function paintTrophyShelfBaseOn(g) {
    const ts = geo.trophyShelf;
    const c = geo.colors;
    const cf = geo.craft;
    drawGroundedBoxShadowOn(g, ts.x0, ts.y0, ts.x1, ts.y1, 1.08);

    // Lower Shaker cabinet console w/ recessed toe-kick, inset doors & matte-brass pulls
    drawIsoBoxOn(g, ts.x0, ts.y0, 0, ts.w, ts.d, 0.56, c.tableWoodHi, cf.barFront, cf.barFrontShade, hexAlpha(c.ink, 0.32), 0.88);
    drawPolyOn(g, [isoToWorld(ts.x0, ts.y1, 0), isoToWorld(ts.x1, ts.y1, 0), isoToWorld(ts.x1, ts.y1, 0.06), isoToWorld(ts.x0, ts.y1, 0.06)], "rgba(24, 16, 10, 0.32)");
    const doorCnt = Math.max(2, Math.round(ts.w / 0.68));
    const dw = (ts.w - 0.08) / doorCnt;
    for (let di = 0; di < doorCnt; di++) {
      const dx0 = ts.x0 + 0.04 + di * dw;
      const dx1 = dx0 + dw - 0.03;
      // Recessed Shaker door panel
      drawPolyOn(
        g,
        [isoToWorld(dx0 + 0.06, ts.y1 + 0.005, 0.11), isoToWorld(dx1 - 0.06, ts.y1 + 0.005, 0.11), isoToWorld(dx1 - 0.06, ts.y1 + 0.005, 0.49), isoToWorld(dx0 + 0.06, ts.y1 + 0.005, 0.49)],
        shadeHex(cf.barFront, -0.10),
        hexAlpha(cf.barGroove, 0.52),
        0.65,
      );
      // Tiny matte-brass knob pull
      const kp = isoToWorld(di % 2 === 0 ? dx1 - 0.10 : dx0 + 0.10, ts.y1 + 0.012, 0.34);
      g.fillStyle = cf.brassTrim;
      g.beginPath(); g.arc(kp.x, kp.y, 1.55, 0, Math.PI * 2); g.fill();
    }

    // Matte warm architectural back panel (clean flat finish — zero white glare streaks!)
    drawPolyOn(
      g,
      [isoToWorld(ts.x0 + 0.03, ts.y0 + 0.03, 0.56), isoToWorld(ts.x1 - 0.03, ts.y0 + 0.03, 0.56), isoToWorld(ts.x1 - 0.03, ts.y0 + 0.03, 1.82), isoToWorld(ts.x0 + 0.03, ts.y0 + 0.03, 1.82)],
      cf.shelfBack,
      hexAlpha(c.ink, 0.20),
      0.8,
    );
    // Soft underside shadow beneath middle & top shelves
    for (const sz of [1.14, 1.78]) {
      drawPolyOn(
        g,
        [isoToWorld(ts.x0 + 0.03, ts.y0 + 0.032, sz - 0.08), isoToWorld(ts.x1 - 0.03, ts.y0 + 0.032, sz - 0.08), isoToWorld(ts.x1 - 0.03, ts.y0 + 0.032, sz), isoToWorld(ts.x0 + 0.03, ts.y0 + 0.032, sz)],
        "rgba(28, 24, 20, 0.12)",
      );
    }

    // Slim brushed-brass uprights (back first, shelves, then front)
    g.strokeStyle = shadeHex(cf.brassTrim, -0.10); g.lineWidth = 1.65;
    for (const ux of [ts.x0 + 0.05, ts.x0 + ts.w * 0.5, ts.x1 - 0.05]) {
      const a = isoToWorld(ux, ts.y0 + 0.04, 0.56), b = isoToWorld(ux, ts.y0 + 0.04, 1.82);
      g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
    }
    // Middle & top oak shelves
    drawIsoBoxOn(g, ts.x0 + 0.02, ts.y0 + 0.02, 1.15, ts.w - 0.04, ts.d - 0.04, 0.065, c.deskHighlight, c.deskTop, shadeHex(c.deskEdge, -0.08), hexAlpha(c.ink, 0.28), 0.72);
    drawIsoBoxOn(g, ts.x0, ts.y0, 1.79, ts.w, ts.d, 0.072, c.deskHighlight, c.deskTop, shadeHex(c.deskEdge, -0.08), hexAlpha(c.ink, 0.30), 0.80);

    // Subtle curated outer-margin bookends on lower shelf (strictly outside trophy pedestal centers!)
    drawIsoBoxOn(g, ts.x0 + 0.07, ts.y0 + 0.08, 0.565, 0.055, 0.22, 0.26, cf.books[0], shadeHex(cf.books[0], -0.12), shadeHex(cf.books[0], -0.24), "rgba(30,28,26,0.24)", 0.4);
    drawIsoBoxOn(g, ts.x0 + 0.13, ts.y0 + 0.09, 0.565, 0.05, 0.20, 0.22, cf.books[1], shadeHex(cf.books[1], -0.12), shadeHex(cf.books[1], -0.24), "rgba(30,28,26,0.24)", 0.4);
    drawIsoCylinderOn(g, ts.x1 - 0.12, ts.y0 + 0.18, 0.565, 0.052, 0.18, "#e6dfd4", "#cfc6b8", "#b8ae9f", "rgba(60,54,46,0.24)");

    // Curated TOP-SHELF styling (z = 1.862 — 100% clear of all 8 trophy pedestals below!)
    const topZ = 1.862;
    const midY = ts.y0 + ts.d * 0.48;
    // Woven linen storage box (far left)
    drawIsoBoxOn(g, ts.x0 + 0.09, ts.y0 + 0.08, topZ, Math.min(0.38, ts.w * 0.18), Math.max(0.22, ts.d - 0.16), 0.21, "#ebe5da", "#d8d0c2", "#c2b9a9", "rgba(65,58,48,0.28)", 0.55);
    const lbP = isoToWorld(ts.x0 + 0.09 + Math.min(0.19, ts.w * 0.09), ts.y1 - 0.07, topZ + 0.11);
    g.fillStyle = cf.brassTrim; g.fillRect(lbP.x - 2.6, lbP.y - 0.9, 5.2, 1.8);
    // Leaning color-coordinated art books (left-center)
    const bkStart = ts.x0 + ts.w * 0.28;
    for (let bi = 0; bi < 4; bi++) {
      const bcol = cf.books[bi % cf.books.length];
      drawIsoBoxOn(g, bkStart + bi * 0.068, ts.y0 + 0.09, topZ, 0.056, 0.22, 0.25 + (bi % 2) * 0.07, bcol, shadeHex(bcol, -0.12), shadeHex(bcol, -0.24), "rgba(32,28,24,0.26)", 0.42);
    }
    // Pair of matte ceramic vases (center-right)
    drawIsoCylinderOn(g, ts.x0 + ts.w * 0.56, midY, topZ, 0.075, 0.26, cf.sofaMain, cf.sofaShade, cf.sofaDeep, "rgba(40,48,58,0.26)");
    drawIsoCylinderOn(g, ts.x0 + ts.w * 0.65, midY + 0.04, topZ, 0.058, 0.17, "#f0ebe1", "#dad2c4", "#c4bba9", "rgba(60,54,46,0.24)");
    // Tiny retro rangefinder camera accent
    const camX = ts.x0 + ts.w * 0.74;
    drawIsoBoxOn(g, camX, midY - 0.05, topZ, 0.15, 0.09, 0.11, "#d8dde6", "#2b313c", "#1e232c", "rgba(18,22,30,0.34)", 0.45);
    const lens = isoToWorld(camX + 0.075, midY + 0.045, topZ + 0.055);
    g.fillStyle = "#526074"; g.strokeStyle = "#d8dde6"; g.lineWidth = 0.7;
    g.beginPath(); g.arc(lens.x, lens.y, 2.2, 0, Math.PI * 2); g.fill(); g.stroke();
    // Dainty trailing mini pothos cascading gently over outer right edge
    drawTrailingPothosOn(g, ts.x1 - 0.14, midY, topZ, 26);

    // Front brushed-brass uprights
    g.strokeStyle = cf.brassTrim; g.lineWidth = 1.85;
    for (const ux of [ts.x0 + 0.05, ts.x0 + ts.w * 0.5, ts.x1 - 0.05]) {
      const a = isoToWorld(ux, ts.y1 - 0.04, 0.56), b = isoToWorld(ux, ts.y1 - 0.04, 1.82);
      g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
    }
  }

  // Cozy Bedroom Bed Base Sprite (grounded shadow, tapered legs, wood frame, headboard, crisp mattress & plump pillow)
  function paintBedroomBedBaseOn(g, bed) {
    const br = geo.bedroom;
    if (!br) return;
    const bp = br.palette;
    const c = geo.colors;
    const woodTop = shadeHex(bp.bedWood, 0.14);
    const woodLeft = bp.bedWood;
    const woodRight = shadeHex(bp.bedWood, -0.18);
    const inkStroke = hexAlpha(c.ink, 0.28);
    const isEastHead = bed.facing === "left";

    // Grounded contact AO shadow
    drawGroundedBoxShadowOn(g, bed.x0, bed.y0, bed.x1, bed.y1, 1.04);

    // Tapered wooden bed legs
    g.strokeStyle = woodRight;
    g.lineWidth = 2.2;
    g.lineCap = "round";
    for (const [lx, ly] of [
      [bed.x0 + 0.07, bed.y1 - 0.06],
      [bed.x1 - 0.07, bed.y1 - 0.06],
      [bed.x1 - 0.07, bed.y0 + 0.06],
      [bed.x0 + 0.07, bed.y0 + 0.06],
    ]) {
      const la = isoToWorld(lx, ly, 0), lb = isoToWorld(lx, ly, 0.13);
      g.beginPath(); g.moveTo(la.x, la.y); g.lineTo(lb.x, lb.y); g.stroke();
    }

    // West headboard (behind pillow — full tall sculpted slatted oak board)
    const hbThick = 0.085;
    if (!isEastHead) {
      drawIsoBoxOn(g, bed.x0 - 0.01, bed.y0 - 0.01, 0.11, hbThick, bed.d + 0.02, 0.78, woodTop, woodLeft, woodRight, inkStroke, 0.78);
      // Warm vertical spindle / slat grooves on inner face (+x)
      g.strokeStyle = hexAlpha(woodRight, 0.58);
      g.lineWidth = 0.7;
      for (const u of [0.22, 0.40, 0.60, 0.78]) {
        const sy = bed.y0 + bed.d * u;
        const sa = isoToWorld(bed.x0 + hbThick - 0.008, sy, 0.42);
        const sb = isoToWorld(bed.x0 + hbThick - 0.008, sy, 0.84);
        g.beginPath(); g.moveTo(sa.x, sa.y); g.lineTo(sb.x, sb.y); g.stroke();
      }
      // Subtle top oak cap bevel highlight
      const ha = isoToWorld(bed.x0 + 0.02, bed.y0 + 0.03, 0.892);
      const hb = isoToWorld(bed.x0 + 0.02, bed.y1 - 0.03, 0.892);
      g.strokeStyle = "rgba(255, 250, 240, 0.34)";
      g.lineWidth = 0.85;
      g.beginPath(); g.moveTo(ha.x, ha.y); g.lineTo(hb.x, hb.y); g.stroke();
    }

    // Sculpted solid wooden platform frame
    drawIsoBoxOn(g, bed.x0, bed.y0, 0.11, bed.w, bed.d, 0.12, woodTop, woodLeft, woodRight, inkStroke, 0.72);

    // Crisp plush fitted-sheet mattress slab
    const matTop = bp.mattress;
    const matLeft = shadeHex(bp.mattress, -0.07);
    const matRight = shadeHex(bp.mattress, -0.14);
    const mx0 = bed.x0 + (isEastHead ? 0.03 : hbThick);
    const mw = Math.max(0.45, bed.w - hbThick - 0.03);
    drawIsoBoxOn(g, mx0, bed.y0 + 0.035, 0.23, mw, bed.d - 0.07, 0.15, matTop, matLeft, matRight, hexAlpha(c.ink, 0.20), 0.62);

    // Plump soft pillow resting near headboard end
    const pilW = Math.min(0.27, mw * 0.32);
    const pilD = Math.max(0.32, bed.d - 0.18);
    const pilX = isEastHead ? (mx0 + mw - pilW - 0.03) : (mx0 + 0.03);
    const pilY = bed.y0 + (bed.d - pilD) * 0.5;
    const pilTop = bp.pillow;
    const pilLeft = shadeHex(bp.pillow, -0.06);
    const pilRight = shadeHex(bp.pillow, -0.12);
    drawIsoBoxOn(g, pilX, pilY, 0.38, pilW, pilD, 0.095, pilTop, pilLeft, pilRight, hexAlpha(c.ink, 0.18), 0.52);
    // Soft puffy pillow highlight & subtle head-nestle crease
    const pMid = isoToWorld(pilX + pilW * 0.5, pilY + pilD * 0.5, 0.478);
    g.fillStyle = "rgba(180, 174, 166, 0.16)";
    g.beginPath(); g.ellipse(pMid.x, pMid.y, 4.2, 2.2, 0.42, 0, Math.PI * 2); g.fill();

    // Footboard (low wooden lip opposite headboard)
    if (!isEastHead) {
      drawIsoBoxOn(g, bed.x1 - 0.045, bed.y0, 0.11, 0.045, bed.d, 0.19, woodTop, woodLeft, woodRight, inkStroke, 0.62);
    } else {
      // Footboard on west + sleek cutaway low east headboard (z=0.45) so east sleeping Bot face stays 100% readable!
      drawIsoBoxOn(g, bed.x0, bed.y0, 0.11, 0.045, bed.d, 0.22, woodTop, woodLeft, woodRight, inkStroke, 0.62);
      drawIsoBoxOn(g, bed.x1 - hbThick + 0.01, bed.y0 - 0.01, 0.11, hbThick, bed.d + 0.02, 0.36, woodTop, woodLeft, woodRight, inkStroke, 0.72);
    }
  }

  // Quilted Duvet + Folded Cream Top Sheet Cuff (drawn directly onto live ctx so breathing lift & Bot tuck-in stay seamless!)
  function drawBedroomDuvetOn(g, bed, breathLift = 0, occupied = false) {
    const br = geo.bedroom;
    if (!br) return;
    const bp = br.palette;
    const c = geo.colors;
    const isEastHead = bed.facing === "left";
    const hbThick = 0.085;
    const mx0 = bed.x0 + (isEastHead ? 0.03 : hbThick);
    const mw = Math.max(0.45, bed.w - hbThick - 0.03);
    const blanket = bp.blankets[(bed.blanketColorIndex ?? 0) % bp.blankets.length] || "#8ea9bd";
    const blTop = shadeHex(blanket, 0.06);
    const blLeft = shadeHex(blanket, -0.09);
    const blRight = shadeHex(blanket, -0.20);
    const cuffTop = "#fffdf8";
    const cuffLeft = "#eee9de";
    const cuffRight = "#ded7c9";
    const stroke = hexAlpha(c.ink, 0.24);

    const covFrac = occupied ? 0.63 : 0.60;
    const dLen = mw * covFrac;
    const cuffLen = Math.min(0.11, mw * 0.125);
    const baseZ = 0.34;
    const dH = (occupied ? 0.125 : 0.085) + breathLift;
    const dx0 = isEastHead ? mx0 - 0.01 : (mx0 + mw - dLen + 0.01);
    const dy0 = bed.y0 + 0.018;
    const dDepth = bed.d - 0.036;

    // Quilted duvet overhang down mattress sides
    drawIsoBoxOn(g, dx0, dy0, baseZ, dLen, dDepth, dH, blTop, blLeft, blRight, stroke, 0.62);

    // Subtle quilted puff seam lines across duvet top
    g.strokeStyle = hexAlpha(blRight, 0.42);
    g.lineWidth = 0.68;
    const topZ = baseZ + dH + 0.004;
    for (const u of [0.34, 0.68]) {
      const qx = dx0 + dLen * u;
      const qa = isoToWorld(qx, dy0 + 0.05, topZ);
      const qb = isoToWorld(qx, dy0 + dDepth - 0.05, topZ);
      g.beginPath(); g.moveTo(qa.x, qa.y); g.lineTo(qb.x, qb.y); g.stroke();
    }
    // Soft highlight crest down middle when occupied (cozy tucked body mound!)
    if (occupied) {
      const moundA = isoToWorld(dx0 + dLen * 0.18, bed.cy, topZ + 0.012);
      const moundB = isoToWorld(dx0 + dLen * 0.82, bed.cy, topZ + 0.008);
      g.strokeStyle = "rgba(255, 255, 255, 0.24)";
      g.lineWidth = 3.2;
      g.lineCap = "round";
      g.beginPath(); g.moveTo(moundA.x, moundA.y); g.lineTo(moundB.x, moundB.y); g.stroke();
    }

    // Folded cream top sheet cuff right under sleeper's chin / pillow edge
    const cx0 = isEastHead ? (dx0 + dLen - cuffLen) : dx0;
    drawIsoBoxOn(g, cx0, dy0 - 0.006, baseZ + 0.01, cuffLen, dDepth + 0.012, dH + 0.012, cuffTop, cuffLeft, cuffRight, hexAlpha(c.ink, 0.20), 0.54);
  }

  // Cozy Wooden Nightstand Sprite (drawer w/ brass knob, mini book / alarm clock, ceramic lamp base)
  function paintBedroomNightstandOn(g, ns) {
    const br = geo.bedroom;
    if (!br) return;
    const bp = br.palette;
    const c = geo.colors;
    const cf = geo.craft;
    const woodTop = shadeHex(bp.bedWood, 0.16);
    const woodLeft = bp.bedWood;
    const woodRight = shadeHex(bp.bedWood, -0.18);
    drawGroundedBoxShadowOn(g, ns.x0, ns.y0, ns.x1, ns.y1, 0.85);
    // Tapered short legs
    g.strokeStyle = woodRight;
    g.lineWidth = 1.6;
    for (const [lx, ly] of [[ns.x0 + 0.04, ns.y1 - 0.04], [ns.x1 - 0.04, ns.y1 - 0.04], [ns.x1 - 0.04, ns.y0 + 0.04]]) {
      const a = isoToWorld(lx, ly, 0), b = isoToWorld(lx, ly, 0.09);
      g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
    }
    // Cabinet body + slightly overhanging oak top
    drawIsoBoxOn(g, ns.x0, ns.y0, 0.08, ns.w, ns.d, 0.34, woodTop, woodLeft, woodRight, hexAlpha(c.ink, 0.28), 0.65);
    drawIsoBoxOn(g, ns.x0 - 0.015, ns.y0 - 0.015, 0.42, ns.w + 0.03, ns.d + 0.03, 0.04, shadeHex(bp.bedWood, 0.22), woodTop, woodLeft, hexAlpha(c.ink, 0.24), 0.55);
    // Drawer seam & tiny brushed-brass knob
    const drA = isoToWorld(ns.x0 + 0.04, ns.y1 + 0.004, 0.26);
    const drB = isoToWorld(ns.x1 - 0.04, ns.y1 + 0.004, 0.26);
    g.strokeStyle = hexAlpha(woodRight, 0.72);
    g.lineWidth = 0.7;
    g.beginPath(); g.moveTo(drA.x, drA.y); g.lineTo(drB.x, drB.y); g.stroke();
    const kn = isoToWorld(ns.cx, ns.y1 + 0.008, 0.34);
    g.fillStyle = cf.brassTrim;
    g.beginPath(); g.arc(kn.x, kn.y, 1.35, 0, Math.PI * 2); g.fill();

    // Small bedtime detail: mini clock on west nightstand, stacked paperback book on east nightstand
    if (ns.idx % 2 === 0) {
      const clX = ns.x0 + ns.w * 0.26, clY = ns.y1 - ns.d * 0.26;
      drawIsoBoxOn(g, clX - 0.04, clY - 0.03, 0.46, 0.09, 0.06, 0.075, "#334155", "#1e293b", "#0f172a", "rgba(15,23,42,0.35)", 0.45);
      const cfP = isoToWorld(clX + 0.005, clY + 0.032, 0.498);
      g.fillStyle = "#fde68a";
      g.beginPath(); g.arc(cfP.x, cfP.y, 1.5, 0, Math.PI * 2); g.fill();
    } else {
      const bkCol = cf.books[0] || "#486b86";
      drawIsoBoxOn(g, ns.x0 + 0.04, ns.y1 - 0.16, 0.46, 0.14, 0.11, 0.035, bkCol, shadeHex(bkCol, -0.15), "#f4efe6", hexAlpha(c.ink, 0.22), 0.4);
    }

    // Ceramic table lamp base (linen shade drawn live so it lights warm when resting/dusk/night!)
    drawIsoCylinderOn(g, ns.lamp.ix, ns.lamp.iy, 0.46, 0.058, 0.14, "#efeae0", "#dcd4c6", "#c4bba9", hexAlpha(c.ink, 0.26));
    g.strokeStyle = cf.brassTrim;
    g.lineWidth = 1.1;
    const st0 = isoToWorld(ns.lamp.ix, ns.lamp.iy, 0.60);
    const st1 = isoToWorld(ns.lamp.ix, ns.lamp.iy, 0.67);
    g.beginPath(); g.moveTo(st0.x, st0.y); g.lineTo(st1.x, st1.y); g.stroke();
  }

  function releaseStaticCaches() {
    for (const sp of spriteCache.values()) {
      releaseOffscreenCanvas(sp?.canvas);
    }
    spriteCache.clear();
    releaseOuterCaches25D(outerCaches);
    outerCaches = null;
    lastOuterCacheScale = 0;
    releaseOffscreenCanvas(floorCache?.canvas);
    floorCache = null;
    releaseOffscreenCanvas(wallFrameCache?.canvas);
    wallFrameCache = null;
  }

  function rebuildOuterLayerCaches() {
    releaseOuterCaches25D(outerCaches);
    outerCaches = buildOuterCaches25D({
      placement: outerPlacement,
      wallStyle: outerWallStyle,
      geo,
      dpr,
      maxCacheScale: getMaxDpr(),
      paintActiveFloorFn: (g) => paintStaticFloorAndPlinth(g, { skipPlinthAndShadow: true }),
      floorOutline: buildFloorOutlinePoly(),
    });
    lastOuterCacheScale = outerCaches?.cacheScale || 0;
  }

  function rebuildStaticCaches() {
    releaseStaticCaches();
    lastSpriteCacheScale = getCacheScale();

    const brAnnex = geo.bedroom?.isAnnex ? geo.bedroom : null;
    const neMaxX = brAnnex ? brAnnex.ax1 : ISO_COLS;
    const annexMaxY = brAnnex ? brAnnex.ay1 : 0;
    syncDioramaBounds(neMaxX, annexMaxY);

    // 1. Pre-bake 2×2 Tiled A+B Hybrid Outer Floorplate + Active Floor (no plinth) + 2×1 Cutaway Foreground
    rebuildOuterLayerCaches();
    if (!outerCaches?.backTiles) {
      // Fallback single active floor sprite only when offscreen canvas allocation failed
      const fMinX = isoToWorld(0, ISO_ROWS, 0).x - 24;
      const fMaxX = isoToWorld(neMaxX, 0, 0).x + 28;
      const fMinY = isoToWorld(0, 0, 0).y - 16;
      const fMaxY = Math.max(
        isoToWorld(ISO_COLS, ISO_ROWS, -PLINTH_H).y,
        brAnnex ? isoToWorld(neMaxX, annexMaxY, -PLINTH_H).y : 0,
      ) + 64;
      floorCache = bakeWorldSprite(fMinX, fMinY, fMaxX, fMaxY, (g) => paintStaticFloorAndPlinth(g, { skipPlinthAndShadow: true }));
    }

    // 2. Pre-bake Static Curtain Wall Frame, Mullions, Piers, Framed Art & East-Wing North Window
    const wMinX = isoToWorld(-0.35, ISO_ROWS, WALL_H).x - 18;
    const wMaxX = isoToWorld(neMaxX + 0.35, 0, WALL_H).x + 22;
    const wMinY = isoToWorld(0, 0, WALL_H).y - 18;
    const wMaxY = Math.max(isoToWorld(0, ISO_ROWS, 0).y, isoToWorld(neMaxX, 0, 0).y) + 20;
    wallFrameCache = bakeWorldSprite(wMinX, wMinY, wMaxX, wMaxY, paintStaticWallFrames);

    // 3. Pre-bake Individual Desks (including keyboard, mouse, mug, sticky notes, lamp & monitor frame!)
    for (const desk of geo.desks) {
      const pTop = isoToWorld(desk.x0, desk.y0, 1.65);
      const pLeft = isoToWorld(desk.x0, desk.y1, 0);
      const pRight = isoToWorld(desk.x1, desk.y0, 0);
      const pBot = isoToWorld(desk.x1, desk.y1, 0);
      const sp = bakeWorldSprite(
        Math.min(pLeft.x, pTop.x) - 24,
        pTop.y - 22,
        Math.max(pRight.x, pBot.x) + 24,
        pBot.y + 18,
        (g) => paintDeskBaseOn(g, desk),
      );
      if (sp) spriteCache.set(`desk:${desk.id}`, sp);
    }

    // 4. Pre-bake Credenza, Terrazzo Island, Sofa, Coffee Table, Conference Table Base, Trophy Shelf Base
    const bakeBoxEntity = (key, box, zMax, padX, padY, fn) => {
      const pTop = isoToWorld(box.x0, box.y0, zMax);
      const pLeft = isoToWorld(box.x0, box.y1, 0);
      const pRight = isoToWorld(box.x1, box.y0, 0);
      const pBot = isoToWorld(box.x1, box.y1, 0);
      const sp = bakeWorldSprite(
        Math.min(pLeft.x, pTop.x) - padX,
        pTop.y - padY,
        Math.max(pRight.x, pBot.x) + padX,
        pBot.y + padY,
        fn,
      );
      if (sp) spriteCache.set(key, sp);
    };

    bakeBoxEntity("credenza", geo.espressoBar.credenza, 2.72, 28, 22, paintCredenzaOn);
    bakeBoxEntity("island", geo.espressoBar.counter, 1.75, 42, 24, paintTerrazzoIslandOn);
    bakeBoxEntity("sofa", geo.lounge.sofa, 1.15, 36, 20, paintModularSofaOn);
    bakeBoxEntity("coffee_table", geo.lounge.coffeeTable, 0.85, 20, 16, paintCoffeeTableOn);
    bakeBoxEntity("conf_table", geo.meetingRoom.table, 1.15, 34, 20, paintConfTableBaseOn);
    bakeBoxEntity("trophy_shelf", geo.trophyShelf, 2.48, 30, 22, paintTrophyShelfBaseOn);

    // 4a. Pre-bake Cozy Bedroom Beds & Nightstands (auto-released in `releaseStaticCaches()`)
    if (geo.bedroom) {
      for (const bed of geo.bedroom.beds) {
        bakeBoxEntity(`bed_base:${bed.id}`, bed, 0.98, 22, 16, (g) => paintBedroomBedBaseOn(g, bed));
      }
      for (const ns of geo.bedroom.nightstands) {
        bakeBoxEntity(`nightstand:${ns.id}`, ns, 0.82, 18, 14, (g) => paintBedroomNightstandOn(g, ns));
      }
    }

    // 4b. Pre-bake Bar Stools, Optional Bistro Table, Poufs, Floor Lamp Base & Whiteboard Frame
    const bakePointEntity = (key, ix, iy, zMax, padX, padTop, padBot, fn) => {
      const pBot = isoToWorld(ix, iy, 0);
      const pTop = isoToWorld(ix, iy, zMax);
      const sp = bakeWorldSprite(pBot.x - padX, pTop.y - padTop, pBot.x + padX, pBot.y + padBot, fn);
      if (sp) spriteCache.set(key, sp);
    };
    for (let i = 0; i < geo.espressoBar.stools.length; i++) {
      const st = geo.espressoBar.stools[i];
      bakePointEntity(`stool:${i}`, st.ix, st.iy, 0.72, 24, 14, 14, (g) => paintBarStoolOn(g, st.ix, st.iy));
    }
    if (geo.espressoBar.bistroTable) {
      const bt = geo.espressoBar.bistroTable;
      bakePointEntity("bistro_table", bt.box.cx, bt.box.cy, 0.96, 42, 18, 22, (g) => paintBistroTableOn(g, bt));
    }
    for (let i = 0; i < geo.lounge.poufs.length; i++) {
      const pf = geo.lounge.poufs[i];
      bakePointEntity(`pouf:${i}`, pf.ix, pf.iy, 0.40, 26, 14, 16, (g) => paintLoungePoufOn(g, pf, i));
    }
    bakePointEntity(
      "floor_lamp_stem",
      geo.decor.floorLamp.ix,
      geo.decor.floorLamp.iy,
      2.2,
      36,
      20,
      16,
      paintFloorLampStemOn,
    );
    {
      const wb = geo.whiteboard;
      const pL = isoToWorld(wb.x0, wb.midY + 0.22, 0);
      const pR = isoToWorld(wb.x1, wb.midY - 0.22, 0);
      const pT = isoToWorld(wb.x0, wb.midY, 2.02);
      const pB = isoToWorld(wb.x1, wb.midY + 0.22, 0);
      const sp = bakeWorldSprite(
        Math.min(pL.x, pT.x) - 24,
        pT.y - 16,
        Math.max(pR.x, pB.x) + 24,
        Math.max(pL.y, pB.y) + 22,
        paintWhiteboardFrameOn,
      );
      if (sp) spriteCache.set("whiteboard_frame", sp);
    }

    // 5. Pre-bake Plant Pots & Foliage Sprites (2 drawImages/plant, ZERO runtime vector paths!)
    for (const pl of geo.plants) {
      const s = pl.scale || 1;
      bakePointEntity(`plant_pot:${pl.id}`, pl.ix, pl.iy, 0.48 * s, 26 * s, 14 * s, 16 * s, (g) => paintPlantPotOn(g, pl));
      const fKey = `plant_foliage:${pl.kind}:${pl.scale}`;
      if (!spriteCache.has(fKey)) {
        const cs = getCacheScale();
        const off = createOffscreenCanvas(76 * s * cs, 86 * s * cs);
        if (off) {
          const { canvas: c, ctx: g } = off;
          const ox = -38 * s;
          const oy = -76 * s;
          g.setTransform(cs, 0, 0, cs, -ox * cs, -oy * cs);
          paintPlantFoliageOn(g, pl);
          spriteCache.set(fKey, { canvas: c, ox, oy, w: 76 * s, h: 86 * s });
        }
      }
    }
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
    pathfinder = createTownPathfinder(layout);
    anchors = createAnchorReservationRegistry(anchorSpec, pathfinder);
    outerPlacement = resolveOuterPlacement(layout);
    outerWallStyle = getOuterWallStyle(outerPlacement);
    geo = buildLayoutGeometry(layout);
    rebuildStaticCaches();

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
        const isoPos = floorGridToIso(a.x / ts, a.y / ts, ISO_COLS, ISO_ROWS);
        a.ix = isoPos.ix;
        a.iy = isoPos.iy;
        a.dir = rec.facing || a.dir || "down";
        a.face = gridDirToIsoFace(a.dir);
        a.path.length = 0;
        a.pathIdx = 0;
        a.moving = false;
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
    return Boolean(a && a.kind === "employee" && !a.sleeping && (a.restState === "nap" || a.restState === "sleep"));
  }

  function getActorRestingBed(a) {
    if (!a || a.moving || !isActorScheduledResting(a) || !a.bedId || !geo?.bedroom?.bedById) return null;
    return geo.bedroom.bedById.get(a.bedId) || null;
  }

  function hasAnyBedroomSleeper() {
    if (!geo?.bedroom?.bedById) return false;
    for (const a of actors.values()) {
      if (isActorScheduledResting(a) && a.bedId && geo.bedroom.bedById.has(a.bedId)) return true;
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
      const startZone = residentAnchor?.zone || data.zone || data.homeZone || "plaza";
      const rawPrefSlot = residentAnchor?.slotId || data.slotId || data.homeSlotId || null;
      const prefSlot = kind === "resident" && String(rawPrefSlot || "").startsWith("bedroom_bed_") ? null : rawPrefSlot;
      const rec = anchors.reserve(id, {
        zone: kind === "resident" && startZone === "bedroom" ? "plaza" : startZone,
        preferredSlotId: prefSlot,
        activity: data.activity || data.defaultActivity || "idle",
        allowResidentSlot: kind === "resident",
      });

      const app = resolveActorAppearance(data.avatar, id, kind === "resident" ? data : null);
      const isoPos = floorGridToIso(rec.x / ts, rec.y / ts, ISO_COLS, ISO_ROWS);
      const dir = rec.facing || data.idleFacing || "down";

      const modernMeta = kind === "resident" ? MODERN_RESIDENT_META[id] : null;
      const normalizedPriority = data.priority === "side_quest" ? "autonomous" : (data.priority || "autonomous");
      const isManualSleep = kind === "employee" && Boolean(data.sleeping);
      const initRestState = kind === "employee" && !isManualSleep ? normalizeRestState(data.restState) : "none";
      const initBedId = kind === "employee" && !isManualSleep && initRestState !== "none" && data.bedId
        ? String(data.bedId)
        : null;
      const initWakeUntil = kind === "employee" && Number.isFinite(data.wakeOverrideUntil)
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
        ix: isoPos.ix,
        iy: isoPos.iy,
        dir,
        face: gridDirToIsoFace(dir),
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
        nextAmbientRoamAt: simTime + 14 + deterministicRoamJitterSec(seed),
        walkCycle: (seed % 628) * 0.01,
        typingPhase: (seed % 628) * 0.01,
        waveTimer: 0,
        carryCup: id === "resident:tavern_keeper" || data.activity === "sit_coffee",
        patrolIdx: 0,
        nextResidentActionAt: nowMs + (id === "resident:tavern_keeper" ? 8000 : 6000) + (seed % 8000),
        nextResidentBubbleAt: nowMs + 9000 + (seed % 11000),
        screenBox: { x: -9999, y: -9999, rx: 18, ry: 28 },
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
    const prevBedObj = prevBedId && geo?.bedroom?.bedById ? geo.bedroom.bedById.get(prevBedId) : null;

    if (data.sleeping !== undefined) actor.sleeping = Boolean(data.sleeping);
    if (actor.kind === "employee") {
      if (actor.sleeping) {
        actor.restState = "none";
        actor.bedId = null;
      } else {
        if (data.restState !== undefined) {
          actor.restState = normalizeRestState(data.restState);
        }
        if (data.bedId !== undefined) {
          actor.bedId = data.bedId ? String(data.bedId) : null;
        } else if (actor.restState === "none") {
          actor.bedId = null;
        }
      }
      if (data.wakeOverrideUntil !== undefined) {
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
          const ip = floorGridToIso(ax / ts, ay / ts, ISO_COLS, ISO_ROWS);
          actor.ix = ip.ix;
          actor.iy = ip.iy;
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
      actor.x = rec.x;
      actor.y = rec.y;
      const ts = layout.tileSize || 16;
      const ip = floorGridToIso(actor.x / ts, actor.y / ts, ISO_COLS, ISO_ROWS);
      actor.ix = ip.ix;
      actor.iy = ip.iy;
      actor.path.length = 0;
      actor.pathIdx = 0;
      actor.moving = false;
      actor.dir = rec.facing || actor.dir;
      actor.face = gridDirToIsoFace(actor.dir);
      return;
    }

    pathfinder.findPath(curTile.tx, curTile.ty, rec.tx, rec.ty, {
      simplify: true,
      out: actor.path,
    });
    actor.pathIdx = 0;
    actor.moving = actor.path.length > 0;
  }

  function commandActorToReservation(actor, rec, run = false) {
    if (!actor || !rec || !pathfinder) return;
    actor.zone = rec.zone;
    actor.slotId = rec.slotId;
    actor.requestedZone = rec.zone;
    actor.requestedSlotId = rec.slotId;
    actor.reservation = rec;
    actor.running = run;
    if (actor.kind === "employee") {
      actor.isAmbientRoaming = false;
    }
    const curTile = pathfinder.worldToTile(actor.x, actor.y);
    pathfinder.findPath(curTile.tx, curTile.ty, rec.tx, rec.ty, {
      simplify: true,
      out: actor.path,
    });
    actor.pathIdx = 0;
    actor.moving = actor.path.length > 0;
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

  function syncResidents(nowMs = nowMsSafe()) {
    const realCount = countRealCitizens();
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

  function spawnSteamCurl(ix, iy) {
    const b = steamCursor * STEAM_STRIDE;
    steamCursor = (steamCursor + 1) % MAX_STEAM;
    steamPool[b] = ix + (Math.random() - 0.5) * 0.22;
    steamPool[b + 1] = iy + (Math.random() - 0.5) * 0.16;
    steamPool[b + 2] = 1.44;
    steamPool[b + 3] = 0;
    steamPool[b + 4] = 2.0 + Math.random() * 1.1;
    steamPool[b + 5] = Math.random() * 6.28;
    steamPool[b + 6] = 0.09 + Math.random() * 0.11;
    steamPool[b + 7] = 3.5 + Math.random() * 3.8;
  }

  function resolveConfettiWorldPoint(x, y) {
    if (Number.isFinite(x) && Number.isFinite(y)) {
      if (x >= 0 && x <= layout.width && y >= 0 && y <= layout.height) {
        const ts = layout.tileSize || 16;
        const isoPos = floorGridToIso(x / ts, y / ts, ISO_COLS, ISO_ROWS);
        return isoToWorld(isoPos.ix, isoPos.iy, 1.4);
      }
      return { x, y };
    }
    return isoToWorld(ISO_COLS * 0.5, ISO_ROWS * 0.5, 1.6);
  }

  function triggerConfetti(x, y, count = 22) {
    const wp = resolveConfettiWorldPoint(x, y);
    const n = reducedMotion ? Math.min(8, count) : clamp(count, 6, 60);
    for (let i = 0; i < n; i++) {
      const ang = (Math.PI * 2 * i) / n + (Math.random() - 0.5) * 0.45;
      const spd = 48 + Math.random() * 96;
      spawnParticle(
        wp.x,
        wp.y,
        Math.cos(ang) * spd,
        Math.sin(ang) * spd - 76,
        1.0 + Math.random() * 0.9,
        3.2 + Math.random() * 1.8,
        PK_CONFETTI_0 + (i % CONFETTI_COLORS.length),
      );
    }
  }

  function burstFirework(wx, wy) {
    const count = reducedMotion ? 14 : 30;
    const baseCol = Math.floor(Math.random() * CONFETTI_COLORS.length);
    for (let i = 0; i < count; i++) {
      const ang = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.14;
      const spd = 60 + Math.random() * 115;
      spawnParticle(
        wx,
        wy,
        Math.cos(ang) * spd,
        Math.sin(ang) * spd - 22,
        0.95 + Math.random() * 0.65,
        3.0 + Math.random() * 1.4,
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
            const wp = isoToWorld(a.ix, a.iy, 1.4);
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
      if (Number.isFinite(t.townHour)) townState.townHour = t.townHour;
      if (Number.isFinite(t.townDay)) townState.townDay = t.townDay;
      townState.dayPhase = t.dayPhase || dayPhaseForOfficeHour(townState.townHour);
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

    if (Array.isArray(snapshot.npcs)) {
      const seen = new Set();
      for (const npc of snapshot.npcs) {
        if (!npc || !npc.employeeId) continue;
        seen.add(npc.employeeId);
        const actor = createOrUpdateActor(npc.employeeId, npc, "employee", nowMs);
        if (npc.activeBubble) pushBubble({ ...npc.activeBubble, actorId: npc.employeeId }, nowMs);
        if (actor.activity === "cheer_deliver") {
          const wp = isoToWorld(actor.ix, actor.iy, 1.5);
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
    }

    syncResidents(nowMs);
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
        if (Number.isFinite(data.townHour)) {
          townState.townHour = data.townHour;
          if (!data.dayPhase) townState.dayPhase = dayPhaseForOfficeHour(townState.townHour);
        }
        if (Number.isFinite(data.townDay)) townState.townDay = data.townDay;
        if (data.dayPhase) townState.dayPhase = data.dayPhase;
        if (data.scheduledRest !== undefined) townState.scheduledRest = normalizeRestState(data.scheduledRest);
        if (data.weather) townState.weather = normalizeWeatherId(data.weather, townState.weather);
        townState.lastClockTickMs = nowMs;
        const intents = Array.isArray(data.intents) ? data.intents : [];
        for (const intent of intents) {
          if (!intent?.employeeId) continue;
          const prev = actors.get(intent.employeeId);
          if (prev && Number.isFinite(intent.stateVersion) && intent.stateVersion < prev.stateVersion) continue;
          const wasDeliver = prev?.activity === "cheer_deliver";
          const actor = createOrUpdateActor(intent.employeeId, intent, "employee", nowMs, { fromIntent: true });
          if (!wasDeliver && actor.activity === "cheer_deliver") {
            const wp = isoToWorld(actor.ix, actor.iy, 1.5);
            triggerConfetti(wp.x, wp.y, 22);
          }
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
        if (Number.isFinite(data.townHour)) {
          townState.townHour = data.townHour;
          if (!data.dayPhase) townState.dayPhase = dayPhaseForOfficeHour(townState.townHour);
        }
        if (Number.isFinite(data.townDay)) townState.townDay = data.townDay;
        if (data.dayPhase) townState.dayPhase = data.dayPhase;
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
          const ped = geo?.trophyShelf?.pedestals?.[((trophy.slotIndex ?? trophies.length - 1) % 8 + 8) % 8];
          if (ped) {
            const wp = isoToWorld(ped.ix, ped.iy, 1.3);
            triggerConfetti(wp.x, wp.y, 24);
          }
        }
        break;
      }
      case "town_side_quest": {
        // Side-quest events retired per contract #89; ignore gracefully without throwing.
        break;
      }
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

    if (townState.lastClockTickMs > 0 && townState.dayCycleMs > 0) {
      const dh = (dt * 1000 * 24) / townState.dayCycleMs;
      townState.townHour = (townState.townHour + dh) % 24;
      townState.dayPhase = dayPhaseForOfficeHour(townState.townHour);
    }
    townState.lastClockTickMs = nowMs;

    sampleTargetLighting(townState.townHour, townState.weather, geo.colors, cachedInkDark, litTarget);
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
      a.typingPhase += dt * (a.activity === "work_desk" && !a.moving ? 9.5 : 3.0);
      if (a.zone === "tavern" && !a.moving) barActive = true;

      if (a.moving && a.pathIdx < a.path.length) {
        if (nowMs >= a.yieldUntilMs) {
          const wp = a.path[a.pathIdx];
          const dx = wp.x - a.x;
          const dy = wp.y - a.y;
          const dist = Math.hypot(dx, dy);
          const speed = a.running ? NPC_RUN_SPEED : NPC_BASE_WALK_SPEED;
          const step = speed * dt;

          if (dist <= step) {
            a.x = wp.x;
            a.y = wp.y;
            a.pathIdx++;
            const doorRank = anchors.touchDoorway(a.id, wp.tx, wp.ty, nowMs, 700);
            if (doorRank > 0 && !a.running) {
              a.yieldUntilMs = nowMs + Math.min(500, doorRank * 220);
            }
            if (a.pathIdx >= a.path.length) {
              a.moving = false;
              a.running = false;
              if (a.kind === "employee" && a.isAmbientRoaming) {
                a.isAmbientRoaming = false;
                a.nextAmbientRoamAt = simTime + 18 + Math.random() * 26;
              }
              a.dir = a.reservation?.facing || a.dir;
              a.face = gridDirToIsoFace(a.dir);
              if (a.zone === "tavern") {
                a.carryCup = true;
                brewBoostTimer = Math.max(brewBoostTimer, 4.5);
              } else if (a.activity === "work_desk") {
                a.carryCup = false;
              }
            }
          } else {
            a.x += (dx / dist) * step;
            a.y += (dy / dist) * step;
            a.walkCycle += dt * (a.running ? 14.5 : 10.2);
            a.dir = dirFromDelta(dx, dy, a.dir);
            a.face = gridDirToIsoFace(a.dir);
          }
          const ip = floorGridToIso(a.x / ts, a.y / ts, ISO_COLS, ISO_ROWS);
          a.ix = ip.ix;
          a.iy = ip.iy;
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
                commandActorToZone(a, chosenSlotObj.zone, {
                  preferredSlotId: chosenSlotId,
                  activity: def.defaultActivity || "stroll",
                  run: false,
                });
              }
            } else {
              const dirs = ["down", "left", "down", "right"];
              a.patrolIdx = (a.patrolIdx + 1) % dirs.length;
              a.dir = dirs[a.patrolIdx];
              a.face = gridDirToIsoFace(a.dir);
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
          const quietAutoKeeper = residentMode === "auto" && countRealCitizens() >= 3 && a.id === "resident:tavern_keeper";
          a.nextResidentBubbleAt = nowMs + (quietAutoKeeper ? 40000 : 19000) + (a.seed % 14000);
        }
      } else if (a.kind === "employee" && simTime >= a.nextAmbientRoamAt && isAmbientRoamEligible(a)) {
        if (tryStartAmbientRoam(a, simTime, activeAmbientRoamers, maxAmbientRoamers)) {
          activeAmbientRoamers++;
        }
      }
    }

    // Espresso steam curls (fixed Float32Array pool)
    if (barActive) brewBoostTimer = Math.max(brewBoostTimer, 1.6);
    if (brewBoostTimer > 0) brewBoostTimer = Math.max(0, brewBoostTimer - dt);
    const steamRate = reducedMotion ? 1.8 : brewBoostTimer > 0 ? 10 : 3.2;
    if (Math.random() < steamRate * dt) {
      spawnSteamCurl(geo.espressoBar.machinePos.ix, geo.espressoBar.machinePos.iy);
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
        steamPool[b + 2] += dt * 0.62;
      }
    }

    if (!reducedMotion) {
      for (let i = 0; i < DUST_COUNT; i++) {
        const b = i * DUST_STRIDE;
        dustPool[b] += dustPool[b + 3] * dt;
        dustPool[b + 1] += dustPool[b + 4] * dt;
        dustPool[b + 5] += dt * 1.4;
        if (dustPool[b] > ISO_COLS - 0.8) dustPool[b] = 0.8;
        if (dustPool[b + 1] > ISO_ROWS - 0.8) dustPool[b + 1] = 0.8;
      }
    }

    // Weather, confetti & fireworks (100% fixed Float32Array pools — zero per-frame allocations!)
    const weather = townState.weather;
    const density = reducedMotion ? 0.35 : 1.0;

    // Restrained occasional distant lightning glow flash (110-150ms smooth fade, comfortable on eyes)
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

    // Advance exterior curtain-wall weather Float32Array pool in-place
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

    // Spawn world-space exterior weather particles ONLY when an exterior facade exists (never indoors!)
    const hasExteriorWeather = outerWallStyle.allowNorthWeather || outerWallStyle.allowWestWeather;
    const worldSpanX = OUTER_RENDER_RECT.width;
    if (hasExteriorWeather) {
      if (weather === "breeze") {
        if (Math.random() < 5.5 * density * dt) {
          spawnParticle(
            OUTER_RENDER_RECT.minX + Math.random() * worldSpanX * 0.85,
            OUTER_RENDER_RECT.minY + Math.random() * 260,
            46 + Math.random() * 34,
            14 + Math.random() * 14,
            2.8 + Math.random() * 1.4,
            3.1 + Math.random() * 0.9,
            PK_LEAF,
          );
        }
      } else if (weather === "sakura_wind") {
        if (Math.random() < 6.8 * density * dt) {
          spawnParticle(
            OUTER_RENDER_RECT.minX + Math.random() * worldSpanX * 0.88,
            OUTER_RENDER_RECT.minY + Math.random() * 280,
            36 + Math.random() * 26,
            16 + Math.random() * 14,
            3.4 + Math.random() * 1.6,
            3.2 + Math.random() * 1.1,
            PK_PETAL,
          );
        }
      } else if (weather === "snow") {
        if (Math.random() < 4.4 * density * dt) {
          spawnParticle(
            OUTER_RENDER_RECT.minX + Math.random() * worldSpanX * 0.96,
            OUTER_RENDER_RECT.minY + Math.random() * 160,
            (Math.random() - 0.35) * 14,
            22 + Math.random() * 16,
            4.2 + Math.random() * 2.0,
            1.9 + Math.random() * 1.3,
            PK_SNOW,
          );
        }
      } else if (weather === "overcast_mist") {
        if (Math.random() < 1.9 * density * dt) {
          spawnParticle(
            OUTER_RENDER_RECT.minX - 60,
            OUTER_RENDER_RECT.minY + 30 + Math.random() * 320,
            18 + Math.random() * 12,
            (Math.random() - 0.5) * 4,
            6.0 + Math.random() * 2.5,
            44,
            PK_FOG,
          );
        }
      } else if (weather === "storm_fog") {
        if (Math.random() < 4.2 * density * dt) {
          spawnParticle(
            OUTER_RENDER_RECT.minX - 60,
            OUTER_RENDER_RECT.minY + Math.random() * 440,
            26 + Math.random() * 16,
            (Math.random() - 0.5) * 6,
            5.2 + Math.random() * 2.2,
            48,
            PK_FOG,
          );
        }
      }
    }

    if (nowMs < fireworksUntil && nowMs >= nextFireworkAt) {
      const fx = WORLD_BOUNDS.minX + 200 + Math.random() * ((WORLD_BOUNDS.maxX - WORLD_BOUNDS.minX) - 400);
      const fy = WORLD_BOUNDS.minY + 40 + Math.random() * 170;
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
        particles[base + 3] += 135 * dt;
      } else if (kind === PK_PETAL || kind === PK_LEAF) {
        particles[base + 1] += Math.sin(simTime * 3.4 + i) * 16 * dt;
      } else if (kind === PK_SNOW) {
        particles[base] += Math.sin(simTime * 1.9 + i * 1.3) * 14 * dt;
      }
    }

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
          const wp = isoToWorld(focusActor.ix, focusActor.iy, 0.5);
          const desiredCamX = rect.width * 0.5 - wp.x * cam.scale;
          cam.x += (desiredCamX - cam.x) * Math.min(1, dt * 2.2);
          camera.clampToBounds();
        }
      }
    }
  }

  // ============================================================================
  // Ultra-Fast Live Rendering Layers (ZERO Per-Frame Gradients or shadowBlur!)
  // ============================================================================

  function drawStudioBackdrop() {
    const tr = Math.round(lit.bgTop[0]), tg = Math.round(lit.bgTop[1]), tb = Math.round(lit.bgTop[2]);
    const mr = Math.round(lit.bgMid[0]), mg = Math.round(lit.bgMid[1]), mb = Math.round(lit.bgMid[2]);
    const br = Math.round(lit.bgBot[0]), bg = Math.round(lit.bgBot[1]), bb = Math.round(lit.bgBot[2]);
    const key = `${tr},${tg},${tb}|${mr},${mg},${mb}|${br},${bg},${bb}`;

    if (stamps.backdropStrip) {
      if (stamps.lastBackdropKey !== key) {
        stamps.lastBackdropKey = key;
        paintVerticalStrip3(stamps.backdropStrip, lit.bgTop, lit.bgMid, lit.bgBot, 0.55);
      }
      ctx.drawImage(stamps.backdropStrip.canvas, 0, 0, canvasCssW, canvasCssH);
    } else {
      ctx.fillStyle = `rgb(${mr},${mg},${mb})`;
      ctx.fillRect(0, 0, canvasCssW, canvasCssH);
    }

    // Pre-baked radial spotlight vignette stamp (zero per-frame createRadialGradient!)
    const vig = lit.nightFactor > 0.52
      ? stamps.vigNight
      : cachedInkDark
        ? (stamps.vigInkDark || stamps.vigNight)
        : lit.duskFactor > 0.42
          ? stamps.vigDusk
          : stamps.vigDay;
    if (vig) {
      const c = worldToScreen(WORLD_BOUNDS.centerX, WORLD_BOUNDS.centerY);
      const rad = Math.max(canvasCssW, canvasCssH) * 0.64;
      ctx.drawImage(vig, c.x - rad, c.y - rad, rad * 2, rad * 2);
    }
  }

  function drawFloorSunbeams() {
    if (!stamps.sunbeam) return;
    const isSparkle = townState.weather === "sparkle_sun" || townState.weather === "rainbow_clear";
    const drift = reducedMotion ? 0 : Math.sin(simTime * 0.25) * 0.14;
    const skew = lit.sunSkew + drift * 0.2;
    const shimmer = isSparkle && !reducedMotion ? (0.94 + Math.sin(simTime * 1.9) * 0.08) : 1.0;
    const isInteriorAtrium = outerWallStyle.north !== "exterior";
    ctx.save();
    ctx.globalCompositeOperation = "screen";
    ctx.globalAlpha = clamp(
      lit.sunAlpha * (isSparkle ? 0.96 : 0.78) * shimmer * (isInteriorAtrium ? 0.56 : 1.0),
      0,
      isInteriorAtrium ? 0.22 : 0.36,
    );

    if (isInteriorAtrium) {
      // Soft overhead skylight shafts illuminating the interior atrium suite without pretending there is a side window
      const skylights = [
        { gx: 2.2, gy: 1.8, bw: 2.6, len: 4.8 },
        { gx: 7.4, gy: 2.6, bw: 3.1, len: 5.2 },
        { gx: 13.0, gy: 2.0, bw: 2.5, len: 4.6 },
      ];
      for (let i = 0; i < skylights.length; i++) {
        const sk = skylights[i];
        const p0 = isoToWorld(sk.gx, sk.gy);
        const p1 = isoToWorld(sk.gx + sk.bw, sk.gy);
        const p3 = isoToWorld(sk.gx - skew * sk.len * 0.24, sk.gy + sk.len);
        ctx.save();
        ctx.transform((p1.x - p0.x) / 64, (p1.y - p0.y) / 64, (p3.x - p0.x) / 128, (p3.y - p0.y) / 128, p0.x, p0.y);
        ctx.drawImage(stamps.sunbeam, 0, 0);
        ctx.restore();
      }
      ctx.restore();
      return;
    }

    const paintOneBeam = (w, isAnnexWin) => {
      const bw = Math.min(isAnnexWin ? 1.45 : 3.4, (w.s1 - w.s0) * (isSparkle ? 0.78 : 0.72));
      const gx = w.s0 + (w.s1 - w.s0 - bw) * 0.5;
      const len = isAnnexWin ? 4.1 : (isSparkle ? 6.9 : 6.2);
      const p0 = isoToWorld(gx, 0.15);
      const p1 = isoToWorld(gx + bw, 0.15);
      const p3 = isoToWorld(gx - skew * len * 0.38, 0.15 + len);
      ctx.save();
      ctx.transform((p1.x - p0.x) / 64, (p1.y - p0.y) / 64, (p3.x - p0.x) / 128, (p3.y - p0.y) / 128, p0.x, p0.y);
      ctx.drawImage(stamps.sunbeam, 0, 0);
      ctx.restore();
    };
    for (let i = 0; i < geo.northWindows.length; i++) paintOneBeam(geo.northWindows[i], false);
    if (geo.bedroom?.annexWindow) paintOneBeam(geo.bedroom.annexWindow, true);
    ctx.restore();
  }

  function drawFloorAndPlinth() {
    if (!blitOuterTiles25D(ctx, outerCaches?.backTiles, visMinX, visMaxX, visMinY, visMaxY)) {
      if (!blitSprite(floorCache)) {
        paintStaticFloorAndPlinth(ctx, { skipPlinthAndShadow: true });
      }
    }

    const hasSun = lit.sunAlpha > 0.015;
    const hasExterior = outerWallStyle.allowNorthWeather || outerWallStyle.allowWestWeather;
    const hasCloudSweep = hasExterior && townState.weather === "partly_cloudy" && lit.nightFactor < 0.65 && Boolean(stamps.cloudShadow);
    const hasHover = Boolean(hoveredHit && hoveredHit.kind === "zone" && hoveredHit.data?.isoBounds);
    const hasTint = lit.floorTintA > 0.005;

    if (!hasSun && !hasCloudSweep && !hasHover && !hasTint) return;

    const floorOutline = buildFloorOutlinePoly();
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(floorOutline[0].x, floorOutline[0].y);
    for (let i = 1; i < floorOutline.length; i++) ctx.lineTo(floorOutline[i].x, floorOutline[i].y);
    ctx.closePath();
    ctx.clip();

    if (hasSun) drawFloorSunbeams();
    if (hasCloudSweep) {
      const sweepAlpha = clamp((1 - lit.nightFactor) * 0.56, 0, 0.56);
      const t = reducedMotion ? 0.35 : (simTime * 0.032) % 1;
      const neSpan = geo.bedroom?.isAnnex ? geo.bedroom.ax1 : ISO_COLS;
      ctx.save();
      ctx.globalAlpha = sweepAlpha;
      for (let si = 0; si < 2; si++) {
        const u = ((t + si * 0.52) % 1.24) - 0.12;
        const p = isoToWorld(u * neSpan, (0.28 + si * 0.40) * ISO_ROWS, 0);
        ctx.drawImage(stamps.cloudShadow, p.x - 190, p.y - 78, 380, 156);
      }
      ctx.restore();
    }
    if (hasHover) {
      const b = hoveredHit.data.isoBounds;
      const pulse = 0.74 + Math.sin(simTime * 4.5) * 0.22;
      const zCol = hoveredHit.color || geo.colors.accent;
      drawPolyOn(ctx, [isoToWorld(b.x0, b.y0), isoToWorld(b.x1, b.y0), isoToWorld(b.x1, b.y1), isoToWorld(b.x0, b.y1)], hexAlpha(zCol, 0.13 * pulse), hexAlpha(zCol, 0.68 * pulse), 1.8);
    }
    if (hasTint) {
      drawPolyOn(ctx, floorOutline, rgbStr(lit.floorTint, lit.floorTintA));
    }
    ctx.restore();
  }

  const OCEAN_SKY_TOP_TINT = [118, 198, 242];
  const OCEAN_SKY_BOT_TINT = [224, 244, 254];
  const TWILIGHT_SKY_TOP_TINT = [52, 58, 96];
  const TWILIGHT_SKY_BOT_TINT = [222, 168, 146];
  const SEA_FAR_DAY = [108, 194, 232];
  const SEA_FAR_NIGHT = [28, 60, 108];
  const SEA_NEAR_DAY = [44, 148, 204];
  const SEA_NEAR_NIGHT = [18, 44, 84];

  function drawExteriorVista(isNW, spanLen, p0, p1, p2, p3) {
    const view = geo.exteriorView;
    const weather = townState.weather;
    const minY = Math.min(p2.y, p3.y);
    const maxY = Math.max(p0.y, p1.y);
    const minX = Math.min(p0.x, p1.x) - 10;
    const maxW = Math.abs(p1.x - p0.x) + 20;

    // Sky vertical gradient cached into 2x32 strip (painted directly ONLY when integer RGB changes — ZERO createLinearGradient!)
    if (view === "ocean") {
      mixRgbInPlace(scratchSkyTop, lit.skyTop, OCEAN_SKY_TOP_TINT, 0.35 * (1 - lit.nightFactor));
      mixRgbInPlace(scratchSkyBot, lit.skyBot, OCEAN_SKY_BOT_TINT, 0.35 * (1 - lit.nightFactor));
    } else if (view === "twilight_city") {
      mixRgbInPlace(scratchSkyTop, lit.skyTop, TWILIGHT_SKY_TOP_TINT, 0.30);
      mixRgbInPlace(scratchSkyBot, lit.skyBot, TWILIGHT_SKY_BOT_TINT, 0.22 * (1 - lit.nightFactor));
    } else {
      scratchSkyTop[0] = lit.skyTop[0]; scratchSkyTop[1] = lit.skyTop[1]; scratchSkyTop[2] = lit.skyTop[2];
      scratchSkyBot[0] = lit.skyBot[0]; scratchSkyBot[1] = lit.skyBot[1]; scratchSkyBot[2] = lit.skyBot[2];
    }
    const skyKey = `${Math.round(scratchSkyTop[0])},${Math.round(scratchSkyTop[1])},${Math.round(scratchSkyTop[2])}|${Math.round(scratchSkyBot[0])},${Math.round(scratchSkyBot[1])},${Math.round(scratchSkyBot[2])}`;

    if (stamps.skyStrip) {
      if (stamps.lastSkyKey !== skyKey) {
        stamps.lastSkyKey = skyKey;
        paintVerticalStrip2(stamps.skyStrip, scratchSkyTop, scratchSkyBot);
      }
      ctx.drawImage(stamps.skyStrip.canvas, minX, minY - 10, maxW, maxY - minY + 20);
    } else {
      ctx.fillStyle = rgbStr(scratchSkyBot);
      ctx.fillRect(minX, minY - 10, maxW, maxY - minY + 20);
    }

    // Restrained distant lightning glow illuminating the exterior sky (`thunder`)
    if (weather === "thunder" && lightningFlash > 0.004) {
      ctx.fillStyle = `rgba(222, 236, 255, ${(lightningFlash * 0.92).toFixed(3)})`;
      ctx.fillRect(minX, minY - 10, maxW, maxY - minY + 20);
    }

    const vistaPt = (u, z) => (isNW ? isoToWorld(0, u * spanLen, z) : isoToWorld(u * spanLen, 0, z));

    // Luminous twinkling night stars (warm white, soft gold, pale ice blue)
    if (lit.starAlpha > 0.03) {
      for (let i = 0; i < 22; i++) {
        const u = ((i * 29 + (isNW ? 7 : 19)) % 94) / 100 + 0.03;
        const v = 0.50 + ((i * 41) % 45) / 100;
        const sp = vistaPt(u, v * WALL_H);
        const tw = 0.52 + 0.48 * Math.sin(simTime * 2.2 + i * 1.9);
        const a = (lit.starAlpha * tw * 0.88).toFixed(3);
        ctx.fillStyle = i % 5 === 0
          ? `rgba(255, 238, 198, ${a})`
          : i % 4 === 0
            ? `rgba(202, 228, 255, ${a})`
            : `rgba(238, 246, 255, ${a})`;
        const sz = i % 6 === 0 ? 2.6 : 1.9;
        ctx.fillRect(sp.x - sz * 0.5, sp.y - sz * 0.5, sz, sz);
      }
    }

    // Delicate translucent pastel rainbow arc behind exterior glass windows (`rainbow_clear`, pre-baked stamp!)
    if (weather === "rainbow_clear" && stamps.rainbowArc) {
      const rbAlpha = clamp((1 - lit.nightFactor * 0.76) * (isNW ? 0.46 : 0.86), 0.14, 0.88);
      const rbCenter = vistaPt(isNW ? 0.56 : 0.48, WALL_H * 0.42);
      const rbW = isNW ? 250 : 340;
      const rbH = isNW ? 125 : 170;
      ctx.save();
      ctx.globalAlpha = rbAlpha;
      ctx.translate(rbCenter.x, rbCenter.y);
      ctx.rotate(isNW ? -0.18 : 0.16);
      ctx.drawImage(stamps.rainbowArc, -rbW * 0.5, -rbH * 0.78, rbW, rbH);
      ctx.restore();
    }

    // Soft layered multi-lobe painterly drifting clouds (warm dusk crown + clean body + gentle shaded belly)
    const drawPainterlyCloud = (cx, cy, rx, crownCol, bodyCol, bellyCol) => {
      const h = rx * 0.24;
      // Soft atmospheric under-belly shadow
      ctx.fillStyle = bellyCol;
      ctx.beginPath();
      ctx.ellipse(cx + 2, cy + h * 0.36, rx * 0.88, h * 0.56, 0, 0, Math.PI * 2);
      ctx.ellipse(cx - rx * 0.36, cy + h * 0.30, rx * 0.44, h * 0.44, 0, 0, Math.PI * 2);
      ctx.ellipse(cx + rx * 0.38, cy + h * 0.30, rx * 0.46, h * 0.44, 0, 0, Math.PI * 2);
      ctx.fill();
      // Main 5-lobe cloud silhouette
      ctx.fillStyle = bodyCol;
      ctx.beginPath();
      ctx.ellipse(cx, cy + h * 0.08, rx * 0.86, h * 0.62, 0, 0, Math.PI * 2);
      ctx.ellipse(cx - rx * 0.42, cy + h * 0.12, rx * 0.42, h * 0.48, 0, 0, Math.PI * 2);
      ctx.ellipse(cx + rx * 0.44, cy + h * 0.10, rx * 0.40, h * 0.46, 0, 0, Math.PI * 2);
      ctx.ellipse(cx - rx * 0.16, cy - h * 0.28, rx * 0.36, h * 0.64, 0, 0, Math.PI * 2);
      ctx.ellipse(cx + rx * 0.19, cy - h * 0.22, rx * 0.34, h * 0.58, 0, 0, Math.PI * 2);
      ctx.fill();
      // Subtle top sunlit / dusk-lit rim crown
      ctx.fillStyle = crownCol;
      ctx.beginPath();
      ctx.ellipse(cx - rx * 0.15, cy - h * 0.42, rx * 0.28, h * 0.36, 0, 0, Math.PI * 2);
      ctx.ellipse(cx + rx * 0.18, cy - h * 0.34, rx * 0.24, h * 0.32, 0, 0, Math.PI * 2);
      ctx.ellipse(cx - rx * 0.40, cy - h * 0.04, rx * 0.24, h * 0.24, 0, 0, Math.PI * 2);
      ctx.fill();
    };

    const isHeavyCloud =
      weather === "cloudy" ||
      weather === "overcast_mist" ||
      weather === "drizzle" ||
      weather === "rain" ||
      weather === "thunder" ||
      weather === "storm_fog";
    const duskWarm = lit.duskFactor * (1 - lit.nightFactor);
    if (isHeavyCloud) {
      const isStorm = weather === "rain" || weather === "thunder";
      const isOutage = weather === "storm_fog";
      const baseA = isStorm ? 0.38 : isOutage ? 0.34 : 0.36;
      const bodyCol = isOutage
        ? (lit.nightFactor > 0.5 ? `rgba(74, 72, 102, ${baseA})` : `rgba(182, 178, 206, ${baseA})`)
        : isStorm
          ? (lit.nightFactor > 0.5 ? `rgba(48, 62, 90, ${baseA})` : `rgba(136, 152, 178, ${baseA})`)
          : (lit.nightFactor > 0.5
            ? `rgba(68, 86, 118, ${baseA})`
            : duskWarm > 0.25
              ? `rgba(232, 202, 194, ${baseA})`
              : `rgba(228, 236, 244, ${baseA})`);
      const crownCol = isOutage
        ? `rgba(216, 210, 236, ${(baseA * 0.55).toFixed(3)})`
        : isStorm
          ? `rgba(176, 192, 216, ${(baseA * 0.48).toFixed(3)})`
          : (lit.nightFactor > 0.5
            ? `rgba(116, 140, 178, ${(baseA * 0.52).toFixed(3)})`
            : duskWarm > 0.25
              ? `rgba(255, 224, 198, ${(baseA * 0.72).toFixed(3)})`
              : `rgba(252, 254, 255, ${(baseA * 0.68).toFixed(3)})`);
      const bellyCol = isOutage
        ? `rgba(118, 114, 148, ${(baseA * 0.42).toFixed(3)})`
        : isStorm
          ? `rgba(72, 88, 116, ${(baseA * 0.50).toFixed(3)})`
          : (lit.nightFactor > 0.5
            ? `rgba(36, 48, 76, ${(baseA * 0.45).toFixed(3)})`
            : duskWarm > 0.25
              ? `rgba(146, 134, 158, ${(baseA * 0.36).toFixed(3)})`
              : `rgba(168, 182, 200, ${(baseA * 0.36).toFixed(3)})`);
      const speed = isStorm ? 0.011 : 0.0055;
      for (let ci = 0; ci < 5; ci++) {
        const drift = reducedMotion ? 0 : simTime * speed * (0.9 + (ci % 3) * 0.16);
        const u = ((ci * 0.25 + drift + (isNW ? 0.05 : 0.16)) % 1.32) - 0.16;
        const cp = vistaPt(u, WALL_H * (0.71 + (ci % 3) * 0.085));
        const rx = 44 + (ci % 3) * 13;
        drawPainterlyCloud(cp.x, cp.y, rx, crownCol, bodyCol, bellyCol);
      }
    } else if (weather === "partly_cloudy" || weather === "snow") {
      const count = weather === "partly_cloudy" ? 4 : 4;
      const baseA = weather === "snow" ? 0.38 : clamp(0.26 + lit.sunAlpha * 0.95, 0.24, 0.50);
      const bodyCol = lit.nightFactor > 0.5
        ? `rgba(92, 116, 154, ${(baseA * 0.56).toFixed(3)})`
        : duskWarm > 0.25
          ? `rgba(248, 214, 196, ${baseA.toFixed(3)})`
          : `rgba(250, 252, 255, ${baseA.toFixed(3)})`;
      const crownCol = lit.nightFactor > 0.5
        ? `rgba(142, 168, 208, ${(baseA * 0.48).toFixed(3)})`
        : duskWarm > 0.25
          ? `rgba(255, 236, 212, ${(baseA * 0.78).toFixed(3)})`
          : `rgba(255, 255, 255, ${(baseA * 0.80).toFixed(3)})`;
      const bellyCol = lit.nightFactor > 0.5
        ? `rgba(48, 66, 102, ${(baseA * 0.42).toFixed(3)})`
        : duskWarm > 0.25
          ? `rgba(170, 146, 166, ${(baseA * 0.36).toFixed(3)})`
          : `rgba(176, 198, 222, ${(baseA * 0.36).toFixed(3)})`;
      for (let ci = 0; ci < count; ci++) {
        const drift = reducedMotion ? 0 : simTime * (weather === "partly_cloudy" ? 0.012 : 0.006);
        const u = ((ci * 0.29 + drift + (isNW ? 0.08 : 0.22)) % 1.28) - 0.14;
        const cp = vistaPt(u, WALL_H * (0.72 + (ci % 3) * 0.08));
        drawPainterlyCloud(cp.x, cp.y, 40 + (ci % 2) * 11, crownCol, bodyCol, bellyCol);
      }
    } else if (lit.sunAlpha > 0.06) {
      const speed = weather === "breeze" ? 0.014 : weather === "sakura_wind" ? 0.009 : 0.0045;
      const baseA = clamp(lit.sunAlpha * 0.95, 0, 0.42);
      const bodyCol = weather === "sakura_wind"
        ? `rgba(255, 240, 246, ${baseA.toFixed(3)})`
        : `rgba(254, 252, 248, ${baseA.toFixed(3)})`;
      const crownCol = `rgba(255, 255, 255, ${(baseA * 0.75).toFixed(3)})`;
      const bellyCol = `rgba(186, 206, 228, ${(baseA * 0.28).toFixed(3)})`;
      for (let ci = 0; ci < 3; ci++) {
        const drift = reducedMotion ? 0 : simTime * speed;
        const u = ((ci * 0.35 + drift + (isNW ? 0.10 : 0.24)) % 1.22) - 0.11;
        const cp = vistaPt(u, WALL_H * (0.76 + (ci % 2) * 0.08));
        drawPainterlyCloud(cp.x, cp.y, 38 + (ci % 2) * 8, crownCol, bodyCol, bellyCol);
      }
    }

    const windSpeedFreq = weather === "breeze" ? 1.95 : weather === "thunder" ? 1.80 : weather === "sakura_wind" ? 1.45 : 0.90;

    if (view === "ocean") {
      const seaTop = vistaPt(0, 1.85), seaEnd = vistaPt(1, 1.85);
      const seaBot0 = vistaPt(0, 0), seaBot1 = vistaPt(1, 0);
      // Warm dusk-blended horizon water palette (harmonizes dusk 17:19 sunset with calm slate-teal ocean)
      mixRgbInPlace(scratchSeaFar, SEA_FAR_DAY, SEA_FAR_NIGHT, lit.nightFactor);
      mixRgbInPlace(scratchSeaNear, SEA_NEAR_DAY, SEA_NEAR_NIGHT, lit.nightFactor);
      if (duskWarm > 0.05) {
        scratchSeaFar[0] = lerp(scratchSeaFar[0], 176, duskWarm * 0.32);
        scratchSeaFar[1] = lerp(scratchSeaFar[1], 162, duskWarm * 0.22);
        scratchSeaFar[2] = lerp(scratchSeaFar[2], 180, duskWarm * 0.18);
        scratchSeaNear[0] = lerp(scratchSeaNear[0], 68, duskWarm * 0.24);
        scratchSeaNear[1] = lerp(scratchSeaNear[1], 108, duskWarm * 0.22);
        scratchSeaNear[2] = lerp(scratchSeaNear[2], 146, duskWarm * 0.20);
      }
      const seaKey = `${Math.round(scratchSeaFar[0])},${Math.round(scratchSeaFar[1])},${Math.round(scratchSeaFar[2])}|${Math.round(scratchSeaNear[0])},${Math.round(scratchSeaNear[1])},${Math.round(scratchSeaNear[2])}`;

      // Misty layered distant coastal headlands sitting above the horizon line
      const farLandCol = rgbStr(mixRgb(duskWarm > 0.25 ? [146, 152, 174] : [156, 188, 202], [32, 46, 74], lit.nightFactor), 0.40);
      ctx.fillStyle = farLandCol;
      ctx.beginPath();
      const fA = vistaPt(isNW ? 0.38 : 0.48, 1.84), fB = vistaPt(isNW ? 0.94 : 0.96, 1.84);
      const fP1 = vistaPt(isNW ? 0.58 : 0.66, 2.26), fP2 = vistaPt(isNW ? 0.78 : 0.84, 2.18);
      ctx.moveTo(fA.x, fA.y); ctx.quadraticCurveTo(fP1.x, fP1.y, (fP1.x + fP2.x) * 0.5, (fP1.y + fP2.y) * 0.5 + 3); ctx.quadraticCurveTo(fP2.x, fP2.y, fB.x, fB.y); ctx.closePath(); ctx.fill();

      const nearLandCol = rgbStr(mixRgb(duskWarm > 0.25 ? [116, 136, 156] : [126, 166, 182], [26, 40, 66], lit.nightFactor), 0.62);
      ctx.fillStyle = nearLandCol;
      ctx.beginPath();
      const islA = vistaPt(0.05, 1.84), islB = vistaPt(0.42, 1.84), islPeak = vistaPt(0.22, 2.34);
      ctx.moveTo(islA.x, islA.y); ctx.quadraticCurveTo(islPeak.x, islPeak.y, islB.x, islB.y); ctx.closePath(); ctx.fill();
      // Tiny minimalist coastal white lighthouse on NE headland + gentle warm dusk/night beacon
      if (!isNW) {
        const lh = vistaPt(0.26, 2.09);
        ctx.fillStyle = lit.nightFactor > 0.5 ? "#9fb2c8" : "#f4f6f8";
        ctx.fillRect(lh.x - 1.5, lh.y - 9.5, 3.0, 9.5);
        ctx.fillStyle = "#c95848";
        ctx.fillRect(lh.x - 1.8, lh.y - 11.2, 3.6, 2.0);
        if (lit.nightFactor > 0.15 || lit.duskFactor > 0.35) {
          const pulse = reducedMotion ? 0.8 : 0.55 + 0.45 * Math.sin(simTime * 2.2);
          ctx.fillStyle = `rgba(255, 224, 148, ${(0.72 * pulse).toFixed(2)})`;
          ctx.beginPath(); ctx.arc(lh.x, lh.y - 10.2, 2.1, 0, Math.PI * 2); ctx.fill();
        }
      }

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(seaTop.x, seaTop.y); ctx.lineTo(seaEnd.x, seaEnd.y); ctx.lineTo(seaBot1.x, seaBot1.y); ctx.lineTo(seaBot0.x, seaBot0.y);
      ctx.closePath();
      ctx.clip();
      if (stamps.seaStrip) {
        if (stamps.lastSeaKey !== seaKey) {
          stamps.lastSeaKey = seaKey;
          paintVerticalStrip2(stamps.seaStrip, scratchSeaFar, scratchSeaNear);
        }
        const syMin = Math.min(seaTop.y, seaEnd.y);
        const syMax = Math.max(seaBot0.y, seaBot1.y);
        ctx.drawImage(stamps.seaStrip.canvas, minX, syMin, maxW, Math.max(4, syMax - syMin));
      } else {
        ctx.fillStyle = rgbStr(scratchSeaNear);
        ctx.fill();
      }
      ctx.restore();

      // Delicate atmospheric horizon mist seam softening sky-to-ocean transition
      ctx.strokeStyle = lit.nightFactor > 0.5
        ? "rgba(148, 178, 220, 0.24)"
        : duskWarm > 0.25
          ? "rgba(255, 218, 188, 0.42)"
          : "rgba(244, 250, 255, 0.46)";
      ctx.lineWidth = 2.6;
      ctx.beginPath(); ctx.moveTo(seaTop.x, seaTop.y); ctx.lineTo(seaEnd.x, seaEnd.y); ctx.stroke();

      // Delicate 2-tier fine shimmering horizontal ocean wave hairlines (2 batched paths)
      const waveRate = reducedMotion ? 0 : simTime * (weather === "breeze" ? 0.015 : 0.008);
      ctx.strokeStyle = lit.nightFactor > 0.5 ? "rgba(208, 228, 255, 0.26)" : duskWarm > 0.25 ? "rgba(255, 228, 198, 0.34)" : "rgba(255, 255, 255, 0.38)";
      ctx.lineWidth = 0.85;
      ctx.beginPath();
      for (let wi = 0; wi < 12; wi++) {
        const u = ((wi * 0.145 + waveRate * (0.7 + (wi % 3) * 0.25)) % 0.88) + 0.06;
        const z = 0.58 + (wi % 5) * 0.25;
        const len = 0.032 + (wi % 3) * 0.014;
        const a = vistaPt(u, z), b = vistaPt(u + len, z);
        ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
      }
      ctx.stroke();

      // Crisp minimalist twin-sail sailboats w/ subtle inverted water reflection streaks
      const boatCount = isNW ? 2 : 3;
      for (let bi = 0; bi < boatCount; bi++) {
        const drift = reducedMotion ? 0 : simTime * (0.0042 + bi * 0.0012);
        const u = ((0.18 + bi * 0.30 + drift) % 0.84) + 0.08;
        const bob = reducedMotion ? 0 : Math.sin(simTime * 1.9 + bi * 2.2) * 1.1;
        const sc = bi % 2 === 0 ? 1.0 : 0.78;
        const bp = vistaPt(u, 1.28 + (bi % 2) * 0.32);
        const by = bp.y + bob;
        // Soft water reflection streak beneath hull
        ctx.strokeStyle = lit.nightFactor > 0.5 ? "rgba(186, 212, 244, 0.20)" : "rgba(255, 250, 244, 0.28)";
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.moveTo(bp.x - 5.5 * sc, by + 4.4 * sc); ctx.lineTo(bp.x + 5.5 * sc, by + 4.4 * sc);
        ctx.moveTo(bp.x - 3.6 * sc, by + 6.6 * sc); ctx.lineTo(bp.x + 3.2 * sc, by + 6.6 * sc);
        ctx.moveTo(bp.x - 1.8 * sc, by + 8.8 * sc); ctx.lineTo(bp.x + 1.6 * sc, by + 8.8 * sc);
        ctx.stroke();
        // Slim mast
        ctx.strokeStyle = lit.nightFactor > 0.5 ? "rgba(180,198,220,0.65)" : "rgba(42,64,88,0.60)";
        ctx.lineWidth = 0.8;
        ctx.beginPath(); ctx.moveTo(bp.x, by); ctx.lineTo(bp.x, by - 14.2 * sc); ctx.stroke();
        // Mainsail & soft cream jib
        ctx.fillStyle = lit.nightFactor > 0.5 ? "#cbdcf0" : duskWarm > 0.25 ? "#fff4e6" : "#ffffff";
        ctx.beginPath(); ctx.moveTo(bp.x + 0.4, by - 1.2 * sc); ctx.lineTo(bp.x + 0.4, by - 13.5 * sc); ctx.lineTo(bp.x + 7.2 * sc, by - 1.2 * sc); ctx.closePath(); ctx.fill();
        ctx.fillStyle = lit.nightFactor > 0.5 ? "#9eb8d6" : duskWarm > 0.25 ? "#f0dfcc" : "#e8eff5";
        ctx.beginPath(); ctx.moveTo(bp.x - 0.6, by - 1.2 * sc); ctx.lineTo(bp.x - 0.6, by - 10.2 * sc); ctx.lineTo(bp.x - 5.6 * sc, by - 1.2 * sc); ctx.closePath(); ctx.fill();
        // Crisp dark navy/slate hull + tiny white waterline stripe
        ctx.fillStyle = lit.nightFactor > 0.5 ? "#6c829e" : "#28415c";
        ctx.beginPath(); ctx.moveTo(bp.x - 7.8 * sc, by); ctx.lineTo(bp.x + 7.8 * sc, by); ctx.lineTo(bp.x + 4.8 * sc, by + 2.8 * sc); ctx.lineTo(bp.x - 4.8 * sc, by + 2.8 * sc); ctx.closePath(); ctx.fill();
      }
    } else if (view === "bamboo") {
      // Far soft misty mountain ridge + closer rolling hill
      ctx.fillStyle = rgbStr(mixRgb([144, 168, 152], [28, 44, 54], lit.nightFactor), 0.24);
      ctx.beginPath();
      const fm0 = vistaPt(0, 0.3);
      ctx.moveTo(fm0.x, fm0.y + 70);
      for (let s = 0; s <= 10; s++) {
        const u = s / 10;
        const mp = vistaPt(u, 2.25 + Math.sin(u * 5.2 + (isNW ? 1.8 : 0.4)) * 0.45);
        ctx.lineTo(mp.x, mp.y);
      }
      const fm1 = vistaPt(1, 0.3);
      ctx.lineTo(fm1.x, fm1.y + 70); ctx.closePath(); ctx.fill();

      ctx.fillStyle = rgbStr(mixRgb([118, 148, 128], [24, 42, 48], lit.nightFactor), 0.38);
      ctx.beginPath();
      const m0 = vistaPt(0, 0.3);
      ctx.moveTo(m0.x, m0.y + 70);
      for (let s = 0; s <= 10; s++) {
        const u = s / 10;
        const mp = vistaPt(u, 1.70 + Math.sin(u * 6.5 + (isNW ? 0.4 : 2.2)) * 0.48);
        ctx.lineTo(mp.x, mp.y);
      }
      const m1 = vistaPt(1, 0.3);
      ctx.lineTo(m1.x, m1.y + 70); ctx.closePath(); ctx.fill();

      const stalkCount = isNW ? 10 : 12;
      const bambooAmp = weather === "breeze" ? 6.8 : weather === "thunder" ? 5.6 : weather === "sakura_wind" ? 4.8 : 3.2;
      for (let i = 0; i < stalkCount; i++) {
        const u = (i + 0.35) / stalkCount;
        const sway = reducedMotion ? 0 : Math.sin(simTime * windSpeedFreq + i * 1.1) * bambooAmp;
        const bBot = vistaPt(u, 0.25);
        const bTop = vistaPt(u, WALL_H * (0.76 + (i % 3) * 0.08));
        const col = i % 2 === 0
          ? rgbStr(mixRgb([88, 142, 94], [30, 56, 50], lit.nightFactor), 0.72)
          : rgbStr(mixRgb([118, 164, 110], [40, 70, 60], lit.nightFactor), 0.62);
        ctx.strokeStyle = col;
        ctx.lineWidth = 2.5 + (i % 2) * 0.9;
        ctx.beginPath();
        ctx.moveTo(bBot.x, bBot.y + 12);
        ctx.quadraticCurveTo(lerp(bBot.x, bTop.x, 0.5) + sway * 0.5, lerp(bBot.y, bTop.y, 0.5), bTop.x + sway, bTop.y);
        ctx.stroke();
        ctx.fillStyle = col;
        for (let seg = 1; seg <= 3; seg++) {
          const t = seg * 0.26;
          const lx = lerp(bBot.x, bTop.x + sway, t), ly = lerp(bBot.y, bTop.y, t);
          ctx.fillRect(lx - 2.0, ly - 0.5, 4.0, 1.0);
          ctx.beginPath();
          ctx.ellipse(lx + 9, ly - 2, 10, 2.5, -0.35, 0, Math.PI * 2);
          ctx.ellipse(lx - 8, ly - 4, 9, 2.3, 0.38, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    } else if (view === "twilight_city") {
      const towerCount = isNW ? 8 : 10;
      for (let i = 0; i < towerCount; i++) {
        const u0 = i / towerCount + 0.015;
        const u1 = u0 + (0.068 + (i % 3) * 0.022);
        const th = 1.45 + ((i * 37 + (isNW ? 11 : 23)) % 18) * 0.10;
        const baseRgb = i % 2 === 0
          ? mixRgb([124, 134, 152], [28, 38, 64], Math.max(0.35, lit.nightFactor))
          : mixRgb([144, 150, 166], [36, 48, 76], Math.max(0.35, lit.nightFactor));
        drawPolyOn(ctx, [vistaPt(u0, 0.25), vistaPt(u1, 0.25), vistaPt(u1, th), vistaPt(u0, th)], rgbStr(baseRgb, 0.80));
        // Slim rooftop antenna + blinking red aviation beacon on tallest towers
        if (i % 3 === 1) {
          const at0 = vistaPt((u0 + u1) * 0.5, th), at1 = vistaPt((u0 + u1) * 0.5, th + 0.34);
          ctx.strokeStyle = rgbStr(baseRgb, 0.72); ctx.lineWidth = 0.9;
          ctx.beginPath(); ctx.moveTo(at0.x, at0.y); ctx.lineTo(at1.x, at1.y); ctx.stroke();
          const blink = reducedMotion ? 0.7 : 0.35 + 0.65 * Math.max(0, Math.sin(simTime * 2.4 + i * 1.9));
          ctx.fillStyle = `rgba(248, 113, 113, ${(0.82 * blink).toFixed(2)})`;
          ctx.beginPath(); ctx.arc(at1.x, at1.y, 1.35, 0, Math.PI * 2); ctx.fill();
        }
        const winGlow = Math.max(0.30, lit.bokehAlpha);
        for (let wy = 0.65; wy < th - 0.2; wy += 0.28) {
          for (let col = 0; col < 3; col++) {
            if (((i * 7 + Math.round(wy * 10) + col * 3) % 5) === 0) continue;
            const wp = vistaPt(lerp(u0, u1, 0.22 + col * 0.28), wy);
            ctx.fillStyle = (i + col) % 3 === 0
              ? `rgba(162, 208, 255, ${(0.58 * winGlow).toFixed(2)})`
              : `rgba(255, 218, 142, ${(0.72 * winGlow).toFixed(2)})`;
            ctx.fillRect(wp.x - 1.5, wp.y - 1.2, 3.0, 2.2);
          }
        }
      }
    } else {
      // Nordic "city": Pastel architectural towers (with cozy evening/night lit windows!) + park hills + swaying treetops
      const bCount = isNW ? 6 : 8;
      for (let i = 0; i < bCount; i++) {
        const u0 = i / bCount + 0.02, u1 = u0 + 0.088;
        const bh = 1.68 + ((i * 23 + (isNW ? 5 : 13)) % 10) * 0.13;
        const col = rgbStr(mixRgb([172, 188, 204], [38, 54, 88], lit.nightFactor), lit.nightFactor > 0.45 ? 0.56 : 0.38);
        drawPolyOn(ctx, [vistaPt(u0, 0.3), vistaPt(u1, 0.3), vistaPt(u1, bh), vistaPt(u0, bh)], col);
        if (lit.bokehAlpha > 0.14) {
          for (let wy = 0.78; wy < bh - 0.20; wy += 0.30) {
            for (let wc = 0; wc < 2; wc++) {
              if (((i * 5 + Math.round(wy * 10) + wc * 3) % 4) === 0) continue;
              const wp = vistaPt(lerp(u0, u1, 0.30 + wc * 0.40), wy);
              ctx.fillStyle = (i + wc) % 4 === 0
                ? `rgba(182, 218, 255, ${(lit.bokehAlpha * 0.54).toFixed(2)})`
                : `rgba(255, 222, 148, ${(lit.bokehAlpha * 0.68).toFixed(2)})`;
              ctx.fillRect(wp.x - 1.8, wp.y - 1.1, 3.6, 2.2);
            }
          }
        }
      }

      ctx.fillStyle = rgbStr(lit.treeA, 0.26);
      ctx.beginPath();
      const hStart = vistaPt(0, 0.35), hEnd = vistaPt(1, 0.35);
      ctx.moveTo(hStart.x, hStart.y + 80);
      for (let s = 0; s <= 12; s++) {
        const u = s / 12;
        const hp = vistaPt(u, 1.32 + Math.sin(u * 7.2 + (isNW ? 0 : 2.1)) * 0.34);
        ctx.lineTo(hp.x, hp.y);
      }
      ctx.lineTo(hEnd.x, hEnd.y + 80); ctx.closePath(); ctx.fill();

      const count = isNW ? 6 : 8;
      const windAmp = weather === "breeze" ? 6.4 : weather === "thunder" ? 5.2 : weather === "sakura_wind" ? 4.4 : 2.8;
      for (let i = 0; i < count; i++) {
        const u = (i + 0.42) / count;
        const sway = reducedMotion ? 0 : Math.sin(simTime * windSpeedFreq + i * 1.4) * windAmp;
        const base = vistaPt(u, 0.32);
        const r = 20 + (i % 3) * 8;
        ctx.strokeStyle = lit.nightFactor > 0.5 ? "rgba(38,52,78,0.68)" : "rgba(116, 98, 82, 0.40)";
        ctx.lineWidth = 2.4;
        ctx.beginPath(); ctx.moveTo(base.x, base.y + 10); ctx.lineTo(base.x + sway * 0.4, base.y - r * 1.05); ctx.stroke();
        ctx.fillStyle = rgbStr(lit.treeA, 0.62);
        ctx.beginPath();
        ctx.arc(base.x - 9 + sway, base.y - r * 1.02, r * 0.84, 0, Math.PI * 2);
        ctx.arc(base.x + 11 + sway * 0.9, base.y - r * 0.94, r * 0.74, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = rgbStr(lit.treeB, 0.58);
        ctx.beginPath(); ctx.arc(base.x + 2 + sway * 1.15, base.y - r * 1.45, r * 0.80, 0, Math.PI * 2); ctx.fill();
        if (weather === "snow") {
          ctx.fillStyle = lit.nightFactor > 0.5 ? "rgba(196, 214, 236, 0.28)" : "rgba(246, 250, 255, 0.52)";
          ctx.beginPath(); ctx.arc(base.x + 2 + sway * 1.18, base.y - r * 1.70, r * 0.52, Math.PI, 0); ctx.fill();
        } else if (weather === "sakura_wind") {
          ctx.fillStyle = lit.nightFactor > 0.5 ? "rgba(222, 166, 192, 0.34)" : "rgba(255, 206, 222, 0.54)";
          ctx.beginPath(); ctx.arc(base.x + 4 + sway * 1.18, base.y - r * 1.62, r * 0.56, 0, Math.PI * 2); ctx.fill();
        } else if (lit.sunAlpha > 0.05) {
          ctx.fillStyle = `rgba(232, 245, 212, ${(lit.sunAlpha * 0.82).toFixed(3)})`;
          ctx.beginPath(); ctx.arc(base.x + 5 + sway * 1.2, base.y - r * 1.68, r * 0.44, 0, Math.PI * 2); ctx.fill();
        }
      }
    }

    // Subtle crisp tiny bokeh reserved STRICTLY for evening/night `twilight_city` (loft) — NEVER over ocean/bamboo/park!
    if (view === "twilight_city" && lit.bokehAlpha > 0.08) {
      for (const bk of bokehDots) {
        const sp = vistaPt(bk.u, bk.v * WALL_H * 0.56);
        const glow = reducedMotion ? 0.85 : 0.65 + 0.35 * Math.sin(simTime * 1.6 + bk.phase);
        ctx.fillStyle = rgbStr(bk.col, lit.bokehAlpha * 0.26 * glow);
        ctx.beginPath(); ctx.arc(sp.x, sp.y, Math.max(1.6, bk.r * 0.45), 0, Math.PI * 2); ctx.fill();
      }
    }

    // Pre-allocated Float32Array pooled weather overlays outside panoramic windows (ZERO per-frame allocations!)
    const poolStart = isNW ? 0 : 64;
    const densityMul = reducedMotion ? 0.5 : 1.0;

    if (weather === "overcast_mist" && stamps.mistVeil) {
      ctx.save();
      ctx.fillStyle = lit.nightFactor > 0.5 ? "rgba(150, 168, 196, 0.14)" : "rgba(228, 236, 242, 0.22)";
      ctx.fillRect(minX, minY - 10, maxW, maxY - minY + 20);
      ctx.globalAlpha = lit.nightFactor > 0.5 ? 0.36 : 0.58;
      for (let mi = 0; mi < 5; mi++) {
        const drift = reducedMotion ? 0 : simTime * (0.012 + mi * 0.003);
        const u = ((mi * 0.24 + drift + (isNW ? 0.05 : 0.2)) % 1.36) - 0.18;
        const mp = vistaPt(u, WALL_H * (0.18 + mi * 0.14));
        const mw = 230 + (mi % 2) * 70;
        const mh = 76 + (mi % 3) * 18;
        ctx.drawImage(stamps.mistVeil, mp.x - mw * 0.5, mp.y - mh * 0.5, mw, mh);
      }
      ctx.restore();
    } else if (weather === "storm_fog" && stamps.stormMistVeil) {
      ctx.save();
      ctx.fillStyle = lit.nightFactor > 0.5 ? "rgba(92, 84, 128, 0.22)" : "rgba(148, 138, 178, 0.26)";
      ctx.fillRect(minX, minY - 10, maxW, maxY - minY + 20);
      ctx.globalAlpha = lit.nightFactor > 0.5 ? 0.52 : 0.68;
      for (let mi = 0; mi < 5; mi++) {
        const drift = reducedMotion ? 0 : simTime * (0.016 + mi * 0.004);
        const u = ((mi * 0.23 + drift + (isNW ? 0.1 : 0.32)) % 1.38) - 0.19;
        const mp = vistaPt(u, WALL_H * (0.16 + mi * 0.16));
        const mw = 250 + (mi % 2) * 80;
        const mh = 86 + (mi % 3) * 20;
        ctx.drawImage(stamps.stormMistVeil, mp.x - mw * 0.5, mp.y - mh * 0.5, mw, mh);
      }
      ctx.restore();
    } else if (weather === "drizzle" || weather === "rain" || weather === "thunder") {
      const count = Math.floor((weather === "drizzle" ? 26 : weather === "rain" ? 48 : 64) * densityMul);
      const dxFar = weather === "drizzle" ? -2.4 : weather === "rain" ? -4.2 : -6.2;
      const dyFar = weather === "drizzle" ? 9.5 : weather === "rain" ? 13.5 : 17.0;
      const dxNear = weather === "drizzle" ? -3.4 : weather === "rain" ? -6.0 : -8.8;
      const dyNear = weather === "drizzle" ? 12.5 : weather === "rain" ? 18.5 : 23.0;

      // Subtle cool-blue exterior rain contrast tint that warms the interior lamps
      if (weather !== "drizzle") {
        ctx.fillStyle = weather === "thunder" ? "rgba(44, 68, 110, 0.14)" : "rgba(56, 88, 136, 0.10)";
        ctx.fillRect(minX, minY - 10, maxW, maxY - minY + 20);
      }

      // Layer 1: Far soft diagonal rain threads (1 batched stroke)
      ctx.strokeStyle = weather === "drizzle" ? "rgba(218, 238, 255, 0.30)" : "rgba(202, 228, 255, 0.30)";
      ctx.lineWidth = weather === "drizzle" ? 0.78 : 0.95;
      ctx.beginPath();
      for (let i = 0; i < count; i += 2) {
        const b = (poolStart + i) * EXT_WEATHER_STRIDE;
        const rp = vistaPt(extWeatherPool[b], 0.18 + extWeatherPool[b + 1] * (WALL_H - 0.18));
        ctx.moveTo(rp.x, rp.y);
        ctx.lineTo(rp.x + dxFar, rp.y + dyFar);
      }
      ctx.stroke();

      // Layer 2: Near crisp slanting rain streaks (1 batched stroke)
      ctx.strokeStyle = weather === "drizzle" ? "rgba(226, 244, 255, 0.44)" : weather === "rain" ? "rgba(220, 242, 255, 0.56)" : "rgba(228, 246, 255, 0.64)";
      ctx.lineWidth = weather === "drizzle" ? 0.95 : weather === "rain" ? 1.25 : 1.45;
      ctx.beginPath();
      for (let i = 1; i < count; i += 2) {
        const b = (poolStart + i) * EXT_WEATHER_STRIDE;
        const rp = vistaPt(extWeatherPool[b], 0.18 + extWeatherPool[b + 1] * (WALL_H - 0.18));
        ctx.moveTo(rp.x, rp.y);
        ctx.lineTo(rp.x + dxNear, rp.y + dyNear);
      }
      ctx.stroke();
    } else if (weather === "snow") {
      const count = Math.floor(46 * densityMul);
      // Small distant snowflakes (1 batched fill)
      ctx.fillStyle = "rgba(244, 249, 255, 0.58)";
      ctx.beginPath();
      for (let i = 0; i < count; i += 2) {
        const b = (poolStart + i) * EXT_WEATHER_STRIDE;
        const r = 1.15 + extWeatherPool[b + 4] * 0.55;
        const sp = vistaPt(extWeatherPool[b], 0.18 + extWeatherPool[b + 1] * (WALL_H - 0.18));
        ctx.moveTo(sp.x + r, sp.y);
        ctx.arc(sp.x, sp.y, r, 0, Math.PI * 2);
      }
      ctx.fill();

      // Larger soft fluttering foreground flakes (1 batched fill)
      ctx.fillStyle = "rgba(255, 255, 255, 0.84)";
      ctx.beginPath();
      for (let i = 1; i < count; i += 2) {
        const b = (poolStart + i) * EXT_WEATHER_STRIDE;
        const r = 1.85 + extWeatherPool[b + 4] * 0.85;
        const sp = vistaPt(extWeatherPool[b], 0.18 + extWeatherPool[b + 1] * (WALL_H - 0.18));
        ctx.moveTo(sp.x + r, sp.y);
        ctx.arc(sp.x, sp.y, r, 0, Math.PI * 2);
      }
      ctx.fill();
    } else if (weather === "sakura_wind") {
      const count = Math.floor(28 * densityMul);
      for (let pass = 0; pass < 2; pass++) {
        ctx.fillStyle = pass === 0 ? "rgba(255, 214, 228, 0.84)" : "rgba(255, 174, 200, 0.78)";
        ctx.beginPath();
        for (let i = pass; i < count; i += 2) {
          const b = (poolStart + i) * EXT_WEATHER_STRIDE;
          const sp = vistaPt(extWeatherPool[b], 0.22 + extWeatherPool[b + 1] * (WALL_H - 0.25));
          const rx = 2.6 + extWeatherPool[b + 4] * 1.1;
          const ry = rx * 0.52;
          const ang = extWeatherPool[b + 5] + simTime * 1.6;
          ctx.moveTo(sp.x + Math.cos(ang) * rx, sp.y + Math.sin(ang) * rx);
          ctx.ellipse(sp.x, sp.y, rx, ry, ang, 0, Math.PI * 2);
        }
        ctx.fill();
      }
    } else if (weather === "breeze") {
      // Soft gliding wind-streak ribbons (1 batched stroke)
      ctx.strokeStyle = lit.nightFactor > 0.5 ? "rgba(206, 228, 255, 0.20)" : "rgba(255, 255, 255, 0.34)";
      ctx.lineWidth = 1.15;
      ctx.lineCap = "round";
      ctx.beginPath();
      const streaks = Math.floor(8 * densityMul);
      for (let i = 0; i < streaks; i++) {
        const b = (poolStart + i) * EXT_WEATHER_STRIDE;
        const u = extWeatherPool[b];
        const z = 0.75 + extWeatherPool[b + 1] * (WALL_H - 1.15);
        const a = vistaPt(u, z);
        const m = vistaPt(u + 0.06, z + 0.06 * Math.sin(extWeatherPool[b + 5]));
        const e = vistaPt(u + 0.13, z + 0.02);
        ctx.moveTo(a.x, a.y);
        ctx.quadraticCurveTo(m.x, m.y, e.x, e.y);
      }
      ctx.stroke();

      // Floating leaf wisps outside windows (1 batched fill)
      ctx.fillStyle = lit.nightFactor > 0.5 ? "rgba(114, 168, 128, 0.62)" : "rgba(134, 192, 122, 0.78)";
      ctx.beginPath();
      const leaves = Math.floor(14 * densityMul);
      for (let i = 0; i < leaves; i++) {
        const b = (poolStart + 10 + i) * EXT_WEATHER_STRIDE;
        const lp = vistaPt(extWeatherPool[b], 0.35 + extWeatherPool[b + 1] * (WALL_H - 0.55));
        const rx = 2.6 + extWeatherPool[b + 4] * 0.9;
        const ang = extWeatherPool[b + 5] * 0.9 + simTime * 1.4;
        ctx.moveTo(lp.x + Math.cos(ang) * rx, lp.y + Math.sin(ang) * rx);
        ctx.ellipse(lp.x, lp.y, rx, rx * 0.44, ang, 0, Math.PI * 2);
      }
      ctx.fill();
    }
  }

  function drawWallClock(ix) {
    const c = geo.colors;
    const clockZ = outerWallStyle.north === "exterior" ? 2.38 : 2.18;
    const center = isoToWorld(ix, 0.02, clockZ);
    ctx.save();
    ctx.translate(center.x, center.y);
    ctx.transform(0.88, 0.44, 0, 1, 0, 0);
    ctx.fillStyle = c.wallPlaster;
    ctx.strokeStyle = c.brass;
    ctx.lineWidth = 2.0;
    ctx.beginPath(); ctx.arc(0, 0, 11, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    const hrAngle = ((townState.townHour % 12) / 12) * Math.PI * 2 - Math.PI * 0.5;
    const minAngle = ((townState.townHour % 1) * Math.PI * 2) - Math.PI * 0.5;
    ctx.strokeStyle = c.ink; ctx.lineWidth = 1.6; ctx.lineCap = "round";
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(Math.cos(hrAngle) * 5.2, Math.sin(hrAngle) * 5.2); ctx.stroke();
    ctx.lineWidth = 1.1;
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(Math.cos(minAngle) * 7.8, Math.sin(minAngle) * 7.8); ctx.stroke();
    ctx.fillStyle = c.brass;
    ctx.beginPath(); ctx.arc(0, 0, 1.6, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  }

  function drawBackGlassWalls() {
    // 1. Pre-baked architectural curtain wall OR frameless interior glass partition (1 drawImage!)
    // (Live full-bleed exterior vista + sky-terrace already rendered seamlessly behind `outerCaches.backTiles`!)
    if (!blitSprite(wallFrameCache)) {
      paintStaticWallFrames(ctx);
    }

    // 2. Live moving wall clock hands
    drawWallClock(geo.decor.wallClockIx);
  }

  // ============================================================================
  // Live Entity Drawers (Blit Pre-baked 2x Sprites + Lightweight Live Details!)
  // ============================================================================

  function isDeskOccupied(desk) {
    return occupiedSlotsScratch.has(desk.slotId);
  }

  function drawWorkstation(desk) {
    // 1. Blit pre-baked 2x desk sprite (shadow, legs, oak slab, felt mat, keyboard, mouse, mug, sticky notes, lamp, monitor shell)
    const sp = spriteCache.get(`desk:${desk.id}`);
    if (!blitSprite(sp)) {
      paintDeskBaseOn(ctx, desk);
    }

    const occupied = isDeskOccupied(desk);
    const { x0: gx, y0: gy, w, d } = desk;

    // 2. Warm inner lamp bulb highlight at dusk/night/ink-dark
    const glowStrength = Math.max(lit.lampGlow, cachedInkDark ? 0.85 : 0) * (occupied ? 1.0 : 0.60);
    if (glowStrength > 0.12) {
      const lampHead = isoToWorld(gx + w * 0.14 + 0.14, gy + d * 0.26 + 0.10, 1.38);
      ctx.fillStyle = `rgba(255, 240, 188, ${clamp(0.92 * glowStrength, 0, 0.92).toFixed(3)})`;
      ctx.beginPath();
      ctx.ellipse(lampHead.x, lampHead.y + 0.8, 5.6, 2.4, -0.3, 0, Math.PI * 2);
      ctx.fill();
    }

    // 3. Lightweight live animated monitor screen quad (ZERO gradient allocation!)
    const mw = Math.min(0.84, w * 0.56);
    const mx = gx + (w - mw) * 0.5;
    const my = gy + d * 0.18;
    const mh = 0.54;
    const s0 = isoToWorld(mx + 0.03, my + 0.046, 1.052);
    const s1 = isoToWorld(mx + mw - 0.03, my + 0.046, 1.052);
    const s2 = isoToWorld(mx + mw - 0.03, my + 0.046, 1.0 + mh - 0.028);
    const s3 = isoToWorld(mx + 0.03, my + 0.046, 1.0 + mh - 0.028);
    drawPolyOn(ctx, [s0, s1, s2, s3], occupied ? "#111829" : "#1c2840");

    const ux = s1.x - s0.x, uy = s1.y - s0.y;
    const vx = s3.x - s0.x, vy = s3.y - s0.y;
    const mPt = (u, v) => ({ x: s0.x + ux * u + vx * v, y: s0.y + uy * u + vy * v });

    if (occupied) {
      drawPolyOn(ctx, [mPt(0, 0), mPt(0.22, 0), mPt(0.22, 1), mPt(0, 1)], "rgba(42, 58, 92, 0.55)");
      const palette = desk.screenTheme === "design"
        ? ["#d8b4fe", "#60a5fa", "#f472b6", "#34d399"]
        : desk.screenTheme === "logs"
          ? ["#fcd34d", "#38bdf8", "#c4b5fd", "#4ade80"]
          : desk.screenTheme === "chart"
            ? ["#34d399", "#38bdf8", "#fbbf24", "#f472b6"]
            : ["#60a5fa", "#34d399", "#fbbf24", "#c084fc"];
      const scroll = reducedMotion ? 0.25 : (simTime * 1.45 + desk.index * 0.3) % 1;
      ctx.lineWidth = 2.0;
      ctx.lineCap = "round";
      for (let line = 0; line < 6; line++) {
        const v = 0.88 - (line + scroll) * 0.145;
        if (v < 0.08 || v > 0.92) continue;
        const indent = 0.28 + ((line * 3) % 3) * 0.07;
        const len = 0.24 + ((line * 17 + ((simTime * 2) | 0) + desk.index) % 4) * 0.095;
        const a = mPt(indent, v);
        const b = mPt(Math.min(0.92, indent + len), v);
        ctx.strokeStyle = palette[line % palette.length];
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      }
      if (((simTime * 3.2) | 0) % 2 === 0) {
        const cp = mPt(0.80, 0.22);
        ctx.fillStyle = "#93c5fd";
        ctx.beginPath(); ctx.arc(cp.x, cp.y, 1.5, 0, Math.PI * 2); ctx.fill();
      }
    } else {
      const wave = 0.48 + Math.sin(simTime * 1.6 + desk.index) * 0.14;
      const a = mPt(0.24, 0.56), b = mPt(0.76, 0.56);
      ctx.strokeStyle = `rgba(176, 206, 255, ${wave.toFixed(2)})`;
      ctx.lineWidth = 1.8;
      ctx.lineCap = "round";
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    }
  }

  function drawSwivelChairAt(ix, iy, angleOffset = 0, backOnly = false, seatOnly = false) {
    const c = isoToWorld(ix, iy, 0);
    if (!backOnly) {
      drawIsoShadowOn(ctx, ix, iy, 0.30, 0.11);
      ctx.strokeStyle = "#8a94a6";
      ctx.lineWidth = 1.55;
      ctx.beginPath();
      for (let i = 0; i < 5; i++) {
        const a = (i / 5) * Math.PI * 2 + angleOffset;
        const pEnd = isoToWorld(ix + Math.cos(a) * 0.25, iy + Math.sin(a) * 0.25, 0.02);
        ctx.moveTo(c.x, c.y - 2.5); ctx.lineTo(pEnd.x, pEnd.y);
      }
      ctx.stroke();
      const stemTop = isoToWorld(ix, iy, 0.42);
      ctx.strokeStyle = "#647082";
      ctx.lineWidth = 2.4;
      ctx.beginPath(); ctx.moveTo(c.x, c.y - 2.5); ctx.lineTo(stemTop.x, stemTop.y); ctx.stroke();
      drawIsoCylinderOn(ctx, ix, iy, 0.40, 0.23, 0.065, "#f5f3ee", "#ddd9d0", "#cbc5b9", "rgba(90,94,102,0.26)");
    }
    if (!seatOnly) {
      const bx = ix + Math.sin(angleOffset) * 0.07;
      const by = iy + 0.18;
      drawPolyOn(ctx, [isoToWorld(bx - 0.19, by, 0.48), isoToWorld(bx + 0.19, by, 0.48), isoToWorld(bx + 0.17, by + 0.04, 0.96), isoToWorld(bx - 0.17, by + 0.04, 0.96)], "#eceae4", "#b5b2aa", 1.0);
      drawPolyOn(ctx, [isoToWorld(bx - 0.14, by, 0.54), isoToWorld(bx + 0.14, by, 0.54), isoToWorld(bx + 0.12, by + 0.03, 0.89), isoToWorld(bx - 0.12, by + 0.03, 0.89)], "#f7f5f0");
    }
  }

  function drawGlassWallSegment(seg, h = 2.75) {
    const c = geo.colors;
    const cf = geo.craft;
    const { ax: x0, ay: y0, bx: x1, by: y1, isDoorEdge } = seg;
    const p0 = isoToWorld(x0, y0, 0);
    const p1 = isoToWorld(x1, y1, 0);
    const p2 = isoToWorld(x1, y1, h);
    const p3 = isoToWorld(x0, y0, h);

    // Subtle translucent architectural low-iron glass tint
    const glassFill = lit.nightFactor > 0.55 ? "rgba(130, 178, 245, 0.10)" : hexAlpha(c.glassTint, 0.16);
    drawPolyOn(ctx, [p0, p1, p2, p3], glassFill);

    // Delicate diagonal specular sheen bands (refined, never harsh white stripes)
    const sheenCol = lit.nightFactor > 0.55 ? "rgba(180, 215, 255, 0.055)" : "rgba(255, 255, 255, 0.115)";
    const sA = { x: lerp(p3.x, p2.x, 0.18), y: lerp(p3.y, p2.y, 0.18) };
    const sB = { x: lerp(p3.x, p2.x, 0.28), y: lerp(p3.y, p2.y, 0.28) };
    const sC = { x: lerp(p0.x, p1.x, 0.54), y: lerp(p0.y, p1.y, 0.54) };
    const sD = { x: lerp(p0.x, p1.x, 0.44), y: lerp(p0.y, p1.y, 0.44) };
    drawPolyOn(ctx, [sA, sB, sC, sD], sheenCol);

    const tA = { x: lerp(p3.x, p2.x, 0.36), y: lerp(p3.y, p2.y, 0.36) };
    const tB = { x: lerp(p3.x, p2.x, 0.41), y: lerp(p3.y, p2.y, 0.41) };
    const tC = { x: lerp(p0.x, p1.x, 0.67), y: lerp(p0.y, p1.y, 0.67) };
    const tD = { x: lerp(p0.x, p1.x, 0.62), y: lerp(p0.y, p1.y, 0.62) };
    drawPolyOn(ctx, [tA, tB, tC, tD], lit.nightFactor > 0.55 ? "rgba(180, 215, 255, 0.032)" : "rgba(255, 255, 255, 0.065)");

    // Mid-height architectural frosted acoustic privacy film band + crisp hairlines
    const fr0 = isoToWorld(x0, y0, 1.00), fr1 = isoToWorld(x1, y1, 1.00);
    const fr2 = isoToWorld(x1, y1, 1.28), fr3 = isoToWorld(x0, y0, 1.28);
    drawPolyOn(ctx, [fr0, fr1, fr2, fr3], lit.nightFactor > 0.55 ? "rgba(196, 218, 248, 0.14)" : "rgba(248, 250, 252, 0.26)");
    ctx.strokeStyle = lit.nightFactor > 0.55 ? "rgba(210, 228, 255, 0.22)" : "rgba(255, 255, 255, 0.44)";
    ctx.lineWidth = 0.6;
    ctx.beginPath(); ctx.moveTo(fr0.x, fr0.y); ctx.lineTo(fr1.x, fr1.y); ctx.moveTo(fr3.x, fr3.y); ctx.lineTo(fr2.x, fr2.y); ctx.stroke();

    // Refined architectural aluminum perimeter channel (soft slate, less harsh than raw black 1px wireframe!)
    ctx.strokeStyle = lit.nightFactor > 0.55 ? "rgba(148, 180, 228, 0.48)" : hexAlpha(shadeHex(c.glassMullion, 0.22), 0.54);
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(p0.x, p0.y); ctx.lineTo(p1.x, p1.y);
    ctx.moveTo(p3.x, p3.y); ctx.lineTo(p2.x, p2.y);
    ctx.moveTo(p0.x, p0.y); ctx.lineTo(p3.x, p3.y);
    ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y);
    ctx.stroke();
    // Subtle dark floor/header track anchor bar
    ctx.strokeStyle = lit.nightFactor > 0.55 ? "rgba(128, 160, 210, 0.52)" : hexAlpha(c.glassMullion, 0.62);
    ctx.lineWidth = 1.85;
    ctx.beginPath();
    ctx.moveTo(p0.x, p0.y); ctx.lineTo(p1.x, p1.y);
    ctx.moveTo(p3.x, p3.y); ctx.lineTo(p2.x, p2.y);
    ctx.stroke();

    // Slim matte-brass vertical sliding door pull handle on doorway edge
    if (isDoorEdge) {
      const hA = isoToWorld(lerp(x0, x1, 0.88), lerp(y0, y1, 0.88), 0.90);
      const hB = isoToWorld(lerp(x0, x1, 0.88), lerp(y0, y1, 0.88), 1.42);
      ctx.strokeStyle = shadeHex(cf.brassTrim, -0.22);
      ctx.lineWidth = 3.0;
      ctx.lineCap = "round";
      ctx.beginPath(); ctx.moveTo(hA.x + 0.5, hA.y + 0.5); ctx.lineTo(hB.x + 0.5, hB.y + 0.5); ctx.stroke();
      ctx.strokeStyle = cf.brassTrim;
      ctx.lineWidth = 2.0;
      ctx.beginPath(); ctx.moveTo(hA.x, hA.y); ctx.lineTo(hB.x, hB.y); ctx.stroke();
    }
  }

  function drawSprintBoard() {
    const sb = geo.meetingRoom.sprintBoard;
    const c = geo.colors;
    const isHov = hoveredHit?.kind === "zone" && hoveredHit.id === "sprint_board";
    const isNight = lit.nightFactor > 0.5;
    const w = 0.78;
    const p0 = isoToWorld(sb.ix - w * 0.5, sb.iy, 1.00);
    const p1 = isoToWorld(sb.ix + w * 0.5, sb.iy, 1.00);
    const p2 = isoToWorld(sb.ix + w * 0.5, sb.iy, 1.90);
    const p3 = isoToWorld(sb.ix - w * 0.5, sb.iy, 1.90);
    drawPolyOn(ctx, [p0, p1, p2, p3], isNight ? "rgba(26, 36, 58, 0.92)" : "rgba(252, 250, 245, 0.96)", isHov ? c.accent : hexAlpha(c.glassMullion, 0.72), isHov ? 2.0 : 1.25);
    const ux = p1.x - p0.x, uy = p1.y - p0.y;
    const vx = p3.x - p0.x, vy = p3.y - p0.y;
    const q = (u, v) => ({ x: p0.x + ux * u + vx * v, y: p0.y + uy * u + vy * v });
    // Accent header bar + subtle 3-column lane dividers
    drawPolyOn(ctx, [q(0.02, 0.84), q(0.98, 0.84), q(0.98, 0.97), q(0.02, 0.97)], c.accent);
    ctx.strokeStyle = isNight ? "rgba(180, 200, 232, 0.22)" : "rgba(60, 72, 92, 0.14)";
    ctx.lineWidth = 0.6;
    ctx.beginPath();
    for (const cu of [0.35, 0.67]) {
      const ca = q(cu, 0.08), cb = q(cu, 0.82);
      ctx.moveTo(ca.x, ca.y); ctx.lineTo(cb.x, cb.y);
    }
    ctx.stroke();
    // Crisp Kanban cards w/ top status accent stripe
    const cards = [
      [0.08, 0.58, "#fef3c7", "#d97706"], [0.40, 0.58, "#dbeafe", "#2563eb"], [0.72, 0.58, "#dcfce7", "#16a34a"],
      [0.08, 0.30, "#fee2e2", "#dc2626"], [0.40, 0.30, "#ede9fe", "#7c3aed"], [0.72, 0.30, "#dcfce7", "#16a34a"],
    ];
    for (const [cu, cv, bgCol, barCol] of cards) {
      drawPolyOn(ctx, [q(cu, cv), q(cu + 0.21, cv), q(cu + 0.21, cv + 0.20), q(cu, cv + 0.20)], bgCol, "rgba(40,50,68,0.16)", 0.35);
      drawPolyOn(ctx, [q(cu + 0.02, cv + 0.14), q(cu + 0.15, cv + 0.14), q(cu + 0.15, cv + 0.18), q(cu + 0.02, cv + 0.18)], barCol);
    }
    // Slim aluminum bottom marker tray + 3 colored markers
    ctx.strokeStyle = isNight ? "#64748b" : "#94a3b8"; ctx.lineWidth = 2.2; ctx.lineCap = "round";
    const tA = q(0.10, 0.00), tB = q(0.90, 0.00);
    ctx.beginPath(); ctx.moveTo(tA.x, tA.y + 1.0); ctx.lineTo(tB.x, tB.y + 1.0); ctx.stroke();
    const mCols = ["#ef4444", "#2563eb", "#10b981"];
    for (let mi = 0; mi < 3; mi++) {
      const mp = q(0.28 + mi * 0.14, 0.01);
      ctx.fillStyle = mCols[mi];
      ctx.fillRect(mp.x - 1.6, mp.y - 0.8, 3.4, 1.5);
    }
  }

  function drawConferenceTableAndHolo() {
    // 1. Blit pre-baked 2x conference table base
    if (!blitSprite(spriteCache.get("conf_table"))) {
      paintConfTableBaseOn(ctx);
    }

    // 2. Live animated floating holographic Territory Map (ZERO gradient allocation!)
    const tb = geo.meetingRoom.table;
    const cx = tb.cx, cy = tb.cy;
    const topZ = 0.855;
    const hoverBoost = hoveredHit?.kind === "zone" && hoveredHit.id === "meeting_room" ? 1.32 : 1.0;
    const boost = lit.holoBoost * hoverBoost;
    const floatZ = topZ + 0.40 + (reducedMotion ? 0 : Math.sin(simTime * 2.1) * 0.065);

    ctx.save();
    ctx.globalCompositeOperation = lit.nightFactor > 0.35 || lit.duskFactor > 0.4 ? "screen" : "source-over";

    // Soft translucent projection cone (solid soft tint, zero createLinearGradient!)
    drawPolyOn(
      ctx,
      [isoToWorld(cx - 0.30, cy + 0.14, topZ), isoToWorld(cx + 0.30, cy - 0.14, topZ), isoToWorld(cx + 0.66, cy - 0.34, floatZ), isoToWorld(cx - 0.66, cy + 0.34, floatZ)],
      `rgba(68, 140, 255, ${Math.min(0.16, 0.095 * boost).toFixed(3)})`,
    );

    const h0 = isoToWorld(cx - 0.62, cy - 0.42, floatZ);
    const h1 = isoToWorld(cx + 0.62, cy - 0.42, floatZ);
    const h2 = isoToWorld(cx + 0.62, cy + 0.42, floatZ);
    const h3 = isoToWorld(cx - 0.62, cy + 0.42, floatZ);
    drawPolyOn(ctx, [h0, h1, h2, h3], `rgba(56, 130, 246, ${Math.min(0.18, 0.115 * boost).toFixed(3)})`, `rgba(96, 168, 255, ${Math.min(0.62, 0.48 * boost).toFixed(3)})`, 1.1);

    const territories = [
      { dx: -0.30, dy: -0.16, col: "#3b82f6" },
      { dx: 0.26, dy: -0.18, col: "#a855f7" },
      { dx: 0.28, dy: 0.16, col: "#f59e0b" },
      { dx: -0.28, dy: 0.18, col: "#10b981" },
    ];
    const t0 = isoToWorld(cx - 0.30, cy - 0.16, floatZ + 0.04);
    const t1 = isoToWorld(cx + 0.26, cy - 0.18, floatZ + 0.04);
    const t2 = isoToWorld(cx + 0.28, cy + 0.16, floatZ + 0.04);
    const t3 = isoToWorld(cx - 0.28, cy + 0.18, floatZ + 0.04);
    const tPts = [t0, t1, t2, t3];

    ctx.strokeStyle = `rgba(147, 197, 253, ${(0.55 * boost).toFixed(3)})`;
    ctx.lineWidth = 1.0;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(t0.x, t0.y); ctx.lineTo(t1.x, t1.y); ctx.lineTo(t2.x, t2.y); ctx.lineTo(t3.x, t3.y);
    ctx.closePath(); ctx.stroke();
    ctx.setLineDash([]);

    for (let idx = 0; idx < 4; idx++) {
      const t = territories[idx];
      const p = tPts[idx];
      const pulse = reducedMotion ? 0.85 : 0.65 + 0.35 * Math.sin(simTime * 3.2 + idx * 1.4);
      ctx.fillStyle = t.col;
      ctx.globalAlpha = Math.min(1, 0.78 * pulse * hoverBoost);
      ctx.beginPath(); ctx.ellipse(p.x, p.y, 10, 5, 0, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = "#ffffff"; ctx.lineWidth = 1.1;
      ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x, p.y - 7 - pulse * 2.8); ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.beginPath(); ctx.arc(p.x, p.y - 8 - pulse * 2.8, 1.9, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
  }

  function drawMeetingChair(ix, iy, face, part = "all") {
    if (part !== "back") {
      drawIsoShadowOn(ctx, ix, iy, 0.22, 0.10);
      const legs = [[-0.12, -0.12], [0.12, -0.12], [-0.12, 0.12], [0.12, 0.12]];
      ctx.strokeStyle = "#525b6c"; ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (const [dx, dy] of legs) {
        const a = isoToWorld(ix + dx, iy + dy, 0), b = isoToWorld(ix + dx, iy + dy, 0.40);
        ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
      }
      ctx.stroke();
      drawIsoBoxOn(ctx, ix - 0.17, iy - 0.17, 0.40, 0.34, 0.34, 0.055, "#ece6dc", "#d8d0c3", "#c8bfb0", "rgba(90,84,74,0.24)", 0.65);
    }
    if (part !== "seat") {
      const bk = face === "SW" ? [0, -0.16] : face === "NE" ? [0, 0.16] : face === "SE" ? [-0.16, 0] : [0.16, 0];
      const w = face === "SW" || face === "NE" ? 0.34 : 0.055;
      const d = face === "SW" || face === "NE" ? 0.055 : 0.34;
      drawIsoBoxOn(ctx, ix + bk[0] - w * 0.5, iy + bk[1] - d * 0.5, 0.455, w, d, 0.38, "#e5dac8", "#d2c4ae", "#c2b39c", "rgba(90,80,68,0.26)", 0.65);
    }
  }

  function drawPantryCredenza() {
    if (!blitSprite(spriteCache.get("credenza"))) {
      paintCredenzaOn(ctx);
    }
  }

  function drawTerrazzoIslandAndEspresso() {
    if (!blitSprite(spriteCache.get("island"))) {
      paintTerrazzoIslandOn(ctx);
    }

    // Live brewing status LED
    const co = geo.espressoBar.counter;
    const ew = Math.min(0.72, co.w * 0.26);
    const ed = Math.min(0.46, co.d * 0.68);
    const ex = geo.espressoBar.machinePos.ix - ew * 0.5;
    const ey = co.y0 + (co.d - ed) * 0.45;
    const led = isoToWorld(ex + ew - 0.10, ey + ed + 0.01, 1.34);
    ctx.fillStyle = brewBoostTimer > 0 ? "#fb923c" : "#34d399";
    ctx.beginPath(); ctx.arc(led.x, led.y, 2.1, 0, Math.PI * 2); ctx.fill();

    // Live steam curls from zero-GC Float32Array pool
    const baseAlpha = brewBoostTimer > 0 ? 0.50 : 0.26;
    for (let i = 0; i < MAX_STEAM; i++) {
      const b = i * STEAM_STRIDE;
      const maxL = steamPool[b + 4];
      if (maxL <= 0) continue;
      const life = steamPool[b + 3];
      const t = life / maxL;
      const alpha = Math.sin(t * Math.PI) * baseAlpha;
      const sway = steamPool[b + 5];
      const amp = steamPool[b + 6];
      const sx = steamPool[b] + Math.sin(life * 3.1 + sway) * amp;
      const sy = steamPool[b + 1] + Math.cos(life * 2.4 + sway) * amp * 0.6;
      const pos = isoToWorld(sx, sy, steamPool[b + 2]);
      ctx.fillStyle = `rgba(255, 252, 246, ${alpha.toFixed(3)})`;
      ctx.beginPath(); ctx.arc(pos.x, pos.y, steamPool[b + 7] * (0.7 + t * 0.85), 0, Math.PI * 2); ctx.fill();
    }
  }

  function drawBarStool(ix, iy, idx = -1) {
    if (idx >= 0 && blitSprite(spriteCache.get(`stool:${idx}`))) return;
    paintBarStoolOn(ctx, ix, iy);
  }

  function drawBistroTable(bt) {
    if (blitSprite(spriteCache.get("bistro_table"))) return;
    paintBistroTableOn(ctx, bt);
  }

  function drawModularSofa() {
    if (!blitSprite(spriteCache.get("sofa"))) {
      paintModularSofaOn(ctx);
    }
  }

  function drawCoffeeTable() {
    if (!blitSprite(spriteCache.get("coffee_table"))) {
      paintCoffeeTableOn(ctx);
    }
  }

  function drawLoungePouf(p, idx) {
    if (blitSprite(spriteCache.get(`pouf:${idx}`))) return;
    paintLoungePoufOn(ctx, p, idx);
  }

  function drawFloorLamp() {
    if (!blitSprite(spriteCache.get("floor_lamp_stem"))) {
      paintFloorLampStemOn(ctx);
    }
    const fl = geo.decor.floorLamp;
    const c = geo.colors;
    const head = isoToWorld(fl.ix - 0.14, fl.iy + 0.16, 1.94);
    const shadeLit = lit.lampGlow > 0.35 || cachedInkDark;
    ctx.fillStyle = shadeLit ? "#fff2c2" : "#f7f3ea";
    ctx.strokeStyle = c.brass; ctx.lineWidth = 0.9;
    ctx.beginPath(); ctx.arc(head.x, head.y + 4, 7.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    if (shadeLit) {
      ctx.fillStyle = "#fffef4";
      ctx.beginPath(); ctx.arc(head.x - 1.8, head.y + 2.2, 3.0, 0, Math.PI * 2); ctx.fill();
    }
  }

  // Slow drifting stylized `Zzz` over sleeping/napping Bots (respects `reducedMotion`!)
  function drawFloatingZzz(wx, wy, phaseOffset, scale = 1) {
    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const isDark = cachedInkDark || lit.nightFactor > 0.42 || lit.duskFactor > 0.48;
    const fillCol = isDark ? "#fef3c7" : "#4f46e5";
    const strokeCol = isDark ? "rgba(18, 24, 48, 0.72)" : "rgba(255, 255, 255, 0.90)";
    const glyphs = ["z", "Z", "Z"];
    for (let i = 0; i < 3; i++) {
      const cycle = reducedMotion ? (0.22 + i * 0.28) : ((simTime * 0.34 + phaseOffset * 0.6 + i * 0.333) % 1);
      const alpha = reducedMotion ? (0.86 - i * 0.16) : Math.sin(cycle * Math.PI) * 0.92;
      if (alpha <= 0.04) continue;
      const dx = (cycle * 13 + (reducedMotion ? 0 : Math.sin(cycle * Math.PI * 2 + i) * 2.1)) * scale;
      const dy = -(cycle * 21 + i * 2.0) * scale;
      const fSize = (6.8 + i * 1.55 + cycle * 1.8) * scale;
      ctx.globalAlpha = clamp(alpha, 0, 0.92);
      ctx.font = `700 ${fSize.toFixed(1)}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.lineWidth = 2.0 * scale;
      ctx.strokeStyle = strokeCol;
      ctx.strokeText(glyphs[i], wx + dx, wy + dy);
      ctx.fillStyle = fillCol;
      ctx.fillText(glyphs[i], wx + dx, wy + dy);
    }
    ctx.restore();
  }

  // Dreamy matted mini artwork hung on tall back bedroom partition walls (`moon` / `botanical` / `horizon`)
  function drawBedroomWallArt(seg, art) {
    if (!art || seg.cutaway) return;
    const t = art.t ?? 0.52;
    const span = 0.24;
    const t0 = clamp(t - span, 0.10, 0.85);
    const t1 = clamp(t + span, t0 + 0.14, 0.92);
    const ax0 = lerp(seg.ax, seg.bx, t0), ay0 = lerp(seg.ay, seg.by, t0);
    const ax1 = lerp(seg.ax, seg.bx, t1), ay1 = lerp(seg.ay, seg.by, t1);
    const offX = seg.side === "west" ? 0.014 : 0;
    const offY = seg.side === "north" ? 0.014 : 0;
    const z0 = 0.94, z1 = 1.44;
    const f0 = isoToWorld(ax0 + offX, ay0 + offY, z0);
    const f1 = isoToWorld(ax1 + offX, ay1 + offY, z0);
    const f2 = isoToWorld(ax1 + offX, ay1 + offY, z1);
    const f3 = isoToWorld(ax0 + offX, ay0 + offY, z1);
    const bp = geo.bedroom.palette;
    drawPolyOn(ctx, [f0, f1, f2, f3], "#faf7f2", shadeHex(bp.bedWood, -0.10), 1.45);
    const mPt = (u, v) => ({
      x: lerp(lerp(f0.x, f1.x, u), lerp(f3.x, f2.x, u), v),
      y: lerp(lerp(f0.y, f1.y, u), lerp(f3.y, f2.y, u), v),
    });
    const bgCol = art.variant === "moon" ? "#263452" : art.variant === "botanical" ? "#dfe8dc" : "#e9d8c4";
    drawPolyOn(ctx, [mPt(0.14, 0.14), mPt(0.86, 0.14), mPt(0.86, 0.86), mPt(0.14, 0.86)], bgCol);
    const cMid = mPt(0.50, 0.54);
    if (art.variant === "moon") {
      ctx.fillStyle = "#fde68a";
      ctx.beginPath(); ctx.arc(cMid.x - 0.5, cMid.y - 0.5, 2.8, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = bgCol;
      ctx.beginPath(); ctx.arc(cMid.x + 1.0, cMid.y - 1.2, 2.3, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = "rgba(255, 252, 224, 0.85)";
      const s1 = mPt(0.28, 0.72), s2 = mPt(0.74, 0.34);
      ctx.fillRect(s1.x, s1.y, 1.0, 1.0);
      ctx.fillRect(s2.x, s2.y, 1.0, 1.0);
    } else if (art.variant === "botanical") {
      const s0 = mPt(0.42, 0.24), s1 = mPt(0.58, 0.76);
      ctx.strokeStyle = "#527358"; ctx.lineWidth = 0.9;
      ctx.beginPath(); ctx.moveTo(s0.x, s0.y); ctx.lineTo(s1.x, s1.y); ctx.stroke();
      ctx.fillStyle = "#6c9172";
      const l1 = mPt(0.38, 0.52), l2 = mPt(0.62, 0.48), l3 = mPt(0.52, 0.72);
      ctx.beginPath();
      ctx.ellipse(l1.x, l1.y, 2.1, 1.1, -0.5, 0, Math.PI * 2);
      ctx.ellipse(l2.x, l2.y, 2.1, 1.1, 0.5, 0, Math.PI * 2);
      ctx.ellipse(l3.x, l3.y, 1.8, 1.0, 0.1, 0, Math.PI * 2);
      ctx.fill();
    } else {
      drawPolyOn(ctx, [mPt(0.14, 0.14), mPt(0.86, 0.14), mPt(0.86, 0.46), mPt(0.14, 0.46)], "#7fa0ba");
      ctx.fillStyle = "#e6a874";
      ctx.beginPath(); ctx.arc(cMid.x, cMid.y - 0.8, 2.2, 0, Math.PI * 2); ctx.fill();
    }
  }

  // Semi-private architectural isometric bedroom partition wall segment
  // Back walls (north/west) stand cozy wainscot-tall (`h=1.78`); front walls (south/east) are low translucent cutaway (`h=0.46` + delicate open rail) so all 4 beds & sleeping Bots remain completely unobstructed!
  function drawBedroomWallSegment(seg) {
    const br = geo.bedroom;
    if (!br) return;
    const bp = br.palette;
    const c = geo.colors;
    const cf = geo.craft;
    const isNight = lit.nightFactor > 0.52;
    const baseFill = seg.side === "west" || seg.side === "east"
      ? shadeHex(bp.wallTint, isNight ? -0.14 : -0.04)
      : shadeHex(bp.wallTint, isNight ? -0.10 : 0.02);
    const wainscot = seg.side === "west" || seg.side === "east"
      ? shadeHex(bp.wallAccent, isNight ? -0.12 : -0.06)
      : shadeHex(bp.wallAccent, isNight ? -0.08 : 0.0);
    const capCol = shadeHex(bp.bedWood, 0.10);
    const strokeCol = hexAlpha(c.ink, seg.cutaway ? 0.24 : 0.30);

    if (seg.cutaway) {
      const hLow = 0.42;
      const hRail = 0.72;
      const p0 = isoToWorld(seg.ax, seg.ay, 0);
      const p1 = isoToWorld(seg.bx, seg.by, 0);
      const p2 = isoToWorld(seg.bx, seg.by, hLow);
      const p3 = isoToWorld(seg.ax, seg.ay, hLow);
      ctx.save();
      ctx.globalAlpha = 0.78;
      drawPolyOn(ctx, [p0, p1, p2, p3], wainscot, strokeCol, 0.85);
      // Thin architectural oak ledge cap along cutaway wall
      ctx.strokeStyle = capCol; ctx.lineWidth = 2.1; ctx.lineCap = "round";
      ctx.beginPath(); ctx.moveTo(p3.x, p3.y); ctx.lineTo(p2.x, p2.y); ctx.stroke();
      // Delicate translucent frosted glass whisper rail above low cutaway wainscot
      const r2 = isoToWorld(seg.bx, seg.by, hRail);
      const r3 = isoToWorld(seg.ax, seg.ay, hRail);
      drawPolyOn(ctx, [p3, p2, r2, r3], isNight ? "rgba(182, 206, 238, 0.10)" : "rgba(255, 252, 246, 0.18)");
      ctx.strokeStyle = hexAlpha(capCol, 0.52); ctx.lineWidth = 1.05;
      ctx.beginPath();
      ctx.moveTo(r3.x, r3.y); ctx.lineTo(r2.x, r2.y);
      ctx.moveTo(p3.x, p3.y); ctx.lineTo(r3.x, r3.y);
      ctx.moveTo(p2.x, p2.y); ctx.lineTo(r2.x, r2.y);
      ctx.stroke();
      ctx.restore();
      return;
    }

    const hFull = seg.height ?? 1.78;
    const hWain = 0.60;
    const p0 = isoToWorld(seg.ax, seg.ay, 0);
    const p1 = isoToWorld(seg.bx, seg.by, 0);
    const w2 = isoToWorld(seg.bx, seg.by, hWain);
    const w3 = isoToWorld(seg.ax, seg.ay, hWain);
    const t2 = isoToWorld(seg.bx, seg.by, hFull);
    const t3 = isoToWorld(seg.ax, seg.ay, hFull);

    // Upper matte plaster + lower warm timber wainscot paneling
    drawPolyOn(ctx, [w3, w2, t2, t3], baseFill, strokeCol, 0.85);
    drawPolyOn(ctx, [p0, p1, w2, w3], wainscot, strokeCol, 0.85);
    // Subtle vertical beadboard lines in wainscot
    ctx.strokeStyle = hexAlpha(shadeHex(bp.wallAccent, -0.22), 0.34);
    ctx.lineWidth = 0.6;
    const steps = 4;
    ctx.beginPath();
    for (let i = 1; i < steps; i++) {
      const u = i / steps;
      const sx = lerp(seg.ax, seg.bx, u), sy = lerp(seg.ay, seg.by, u);
      const ba = isoToWorld(sx, sy, 0.04), bb = isoToWorld(sx, sy, hWain - 0.02);
      ctx.moveTo(ba.x, ba.y); ctx.lineTo(bb.x, bb.y);
    }
    ctx.stroke();
    // Baseboard, chair rail & top architectural oak cap + thin brass reveal
    ctx.strokeStyle = shadeHex(bp.bedWood, -0.14); ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.moveTo(p0.x, p0.y); ctx.lineTo(p1.x, p1.y); ctx.stroke();
    ctx.strokeStyle = capCol; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(w3.x, w3.y); ctx.lineTo(w2.x, w2.y); ctx.stroke();
    ctx.lineWidth = 2.4; ctx.lineCap = "round";
    ctx.beginPath(); ctx.moveTo(t3.x, t3.y); ctx.lineTo(t2.x, t2.y); ctx.stroke();
    ctx.strokeStyle = hexAlpha(cf.brassTrim, 0.72); ctx.lineWidth = 0.75;
    ctx.beginPath(); ctx.moveTo(t3.x, t3.y + 1.8); ctx.lineTo(t2.x, t2.y + 1.8); ctx.stroke();

    if (seg.art) drawBedroomWallArt(seg, seg.art);
  }

  // Soft pleated doorway curtain drapes framing the bedroom opening (supports vertical `west`/`east` & horizontal `north`/`south` doors!)
  function drawBedroomCurtain() {
    const br = geo.bedroom;
    if (!br || !br.curtain) return;
    const bp = br.palette;
    const cf = geo.craft;
    const drapeCol = bp.curtain;
    const drapeShade = shadeHex(bp.curtain, -0.14);
    const woodJamb = shadeHex(bp.bedWood, 0.04);
    const sway = reducedMotion ? 0 : Math.sin(simTime * 1.1) * 0.018;

    if (br.isVerticalDoor) {
      const x = br.doorX;
      const y0 = br.doorY0;
      const y1 = br.doorY1;
      const hTop = 1.65;
      // Wood door jamb posts flanking vertical opening (gy=8..9) + lintel beam
      ctx.strokeStyle = woodJamb;
      ctx.lineWidth = 2.6;
      ctx.lineCap = "round";
      const j0B = isoToWorld(x, y0, 0), j0T = isoToWorld(x, y0, hTop);
      const j1B = isoToWorld(x, y1, 0), j1T = isoToWorld(x, y1, hTop);
      ctx.beginPath();
      ctx.moveTo(j0B.x, j0B.y); ctx.lineTo(j0T.x, j0T.y);
      ctx.moveTo(j1B.x, j1B.y); ctx.lineTo(j1T.x, j1T.y);
      ctx.moveTo(j0T.x, j0T.y); ctx.lineTo(j1T.x, j1T.y);
      ctx.stroke();

      // Brushed-brass curtain rod right beneath lintel
      const rodA = isoToWorld(x, y0 - 0.04, hTop - 0.05);
      const rodB = isoToWorld(x, y1 + 0.04, hTop - 0.05);
      ctx.strokeStyle = cf.brassTrim;
      ctx.lineWidth = 1.85;
      ctx.beginPath(); ctx.moveTo(rodA.x, rodA.y); ctx.lineTo(rodB.x, rodB.y); ctx.stroke();

      // Tied-back pleated fabric curtains on north (`gy=8`) & south (`gy=9`) jambs (wide clear walk opening!)
      const span = (y1 - y0) * 0.25;
      for (const side of [-1, 1]) {
        const outer = side === -1 ? y0 : y1;
        const innerTop = side === -1 ? (y0 + span) : (y1 - span);
        const innerTie = side === -1 ? (y0 + span * 0.42) : (y1 - span * 0.42);
        const innerBot = side === -1 ? (y0 + span * 0.76 + sway) : (y1 - span * 0.76 + sway);
        const pTopOut = isoToWorld(x, outer, hTop - 0.06);
        const pTopIn = isoToWorld(x, innerTop, hTop - 0.06);
        const pTieIn = isoToWorld(x, innerTie, 0.70);
        const pBotIn = isoToWorld(x, innerBot, 0.06);
        const pBotOut = isoToWorld(x, outer, 0.06);
        drawPolyOn(ctx, [pTopOut, pTopIn, pTieIn, pBotIn, pBotOut], drapeCol, hexAlpha(drapeShade, 0.78), 0.75);
        const mTop = isoToWorld(x, lerp(outer, innerTop, 0.5), hTop - 0.08);
        const mTie = isoToWorld(x, lerp(outer, innerTie, 0.5), 0.70);
        const mBot = isoToWorld(x, lerp(outer, innerBot, 0.5), 0.08);
        ctx.strokeStyle = hexAlpha(drapeShade, 0.55); ctx.lineWidth = 0.75;
        ctx.beginPath(); ctx.moveTo(mTop.x, mTop.y); ctx.lineTo(mTie.x, mTie.y); ctx.lineTo(mBot.x, mBot.y); ctx.stroke();
        const tieOut = isoToWorld(x, outer, 0.70);
        ctx.strokeStyle = cf.brassTrim; ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.moveTo(tieOut.x, tieOut.y); ctx.lineTo(pTieIn.x, pTieIn.y); ctx.stroke();
      }
      return;
    }

    const x0 = br.doorX0;
    const x1 = br.doorX1;
    const y = br.doorY;
    const hTop = br.door.side === "south" ? 0.74 : 1.78;
    const rodA = isoToWorld(x0 - 0.05, y, hTop - 0.02);
    const rodB = isoToWorld(x1 + 0.05, y, hTop - 0.02);

    // Brushed-brass curtain rod
    ctx.strokeStyle = cf.brassTrim;
    ctx.lineWidth = 2.0;
    ctx.lineCap = "round";
    ctx.beginPath(); ctx.moveTo(rodA.x, rodA.y); ctx.lineTo(rodB.x, rodB.y); ctx.stroke();
    if (br.door.side === "south") return;

    const span = (x1 - x0) * 0.25;

    // Left & right tied-back pleated fabric panels (wide open middle aisle!)
    for (const side of [-1, 1]) {
      const outer = side === -1 ? x0 : x1;
      const innerTop = side === -1 ? (x0 + span) : (x1 - span);
      const innerTie = side === -1 ? (x0 + span * 0.42) : (x1 - span * 0.42);
      const innerBot = side === -1 ? (x0 + span * 0.78 + sway) : (x1 - span * 0.78 + sway);
      const pTopOut = isoToWorld(outer, y, hTop - 0.04);
      const pTopIn = isoToWorld(innerTop, y, hTop - 0.04);
      const pTieIn = isoToWorld(innerTie, y, 0.74);
      const pBotIn = isoToWorld(innerBot, y, 0.06);
      const pBotOut = isoToWorld(outer, y, 0.06);
      drawPolyOn(ctx, [pTopOut, pTopIn, pTieIn, pBotIn, pBotOut], drapeCol, hexAlpha(drapeShade, 0.75), 0.75);
      // Soft vertical pleat crease
      const mTop = isoToWorld(lerp(outer, innerTop, 0.5), y, hTop - 0.06);
      const mTie = isoToWorld(lerp(outer, innerTie, 0.5), y, 0.74);
      const mBot = isoToWorld(lerp(outer, innerBot, 0.5), y, 0.08);
      ctx.strokeStyle = hexAlpha(drapeShade, 0.55); ctx.lineWidth = 0.75;
      ctx.beginPath(); ctx.moveTo(mTop.x, mTop.y); ctx.lineTo(mTie.x, mTie.y); ctx.lineTo(mBot.x, mBot.y); ctx.stroke();
      // Tiny warm brass tie-back band
      const tieOut = isoToWorld(outer, y, 0.74);
      ctx.strokeStyle = cf.brassTrim; ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.moveTo(tieOut.x, tieOut.y); ctx.lineTo(pTieIn.x, pTieIn.y); ctx.stroke();
    }
  }

  function computeBedroomLampScale() {
    const mainScale = computeLampEmissiveScale();
    if (mainScale > 0.002) return clamp(Math.max(mainScale, hasAnyBedroomSleeper() ? 0.62 : 0), 0, 1);
    return hasAnyBedroomSleeper() ? 0.52 : 0;
  }

  function drawBedroomNightstand(ns) {
    if (!blitSprite(spriteCache.get(`nightstand:${ns.id}`))) {
      paintBedroomNightstandOn(ctx, ns);
    }
    const lampOn = computeBedroomLampScale() > 0.08;
    const pBase = isoToWorld(ns.lamp.ix, ns.lamp.iy, 0.65);
    const pTop = isoToWorld(ns.lamp.ix, ns.lamp.iy, 0.80);
    // Warm pleated linen bedside lamp shade
    ctx.fillStyle = lampOn ? "#ffefb8" : "#f3ede2";
    ctx.strokeStyle = lampOn ? "#d4a45a" : "rgba(110, 96, 78, 0.42)";
    ctx.lineWidth = 0.75;
    ctx.beginPath();
    ctx.moveTo(pBase.x - 5.2, pBase.y);
    ctx.lineTo(pTop.x - 3.2, pTop.y);
    ctx.lineTo(pTop.x + 3.2, pTop.y);
    ctx.lineTo(pBase.x + 5.2, pBase.y);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    if (lampOn) {
      ctx.fillStyle = "#fffef4";
      ctx.beginPath();
      ctx.ellipse(pBase.x, pBase.y - 0.6, 3.0, 1.15, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Charming isometric lying-down sleeping pose tucked onto the bed pillow (torso tucked beneath duvet top layer!)
  function drawLyingColleagueOnBed(a, bed, breath) {
    const isEastHead = bed.facing === "left";
    const headIx = isEastHead ? (bed.pillow.ix - 0.07) : (bed.pillow.ix + 0.05);
    const headIy = bed.pillow.iy;
    const headW = isoToWorld(headIx, headIy, 0.49 + breath * 0.010);
    const shoulderIx = isEastHead ? (headIx - 0.16) : (headIx + 0.16);
    const shoulderW = isoToWorld(shoulderIx, headIy, 0.44 + breath * 0.015);

    bedSleeperEnvScratch.headX = headW.x;
    bedSleeperEnvScratch.headY = headW.y;
    bedSleeperEnvScratch.shoulderX = shoulderW.x;
    bedSleeperEnvScratch.shoulderY = shoulderW.y;
    bedSleeperEnvScratch.breath = breath;
    bedSleeperEnvScratch.lit = lit;
    bedSleeperEnvScratch.darkUi = cachedInkDark;
    bedSleeperEnvScratch.lampOn = computeBedroomLampScale() > 0.08;
    drawLyingColleagueOnBed25D(ctx, a, bed, bedSleeperEnvScratch);
  }

  function drawBedroomBed(bed) {
    const sleeper = occupyingActorByBedId.get(bed.id) || null;
    if (!blitSprite(spriteCache.get(`bed_base:${bed.id}`))) {
      paintBedroomBedBaseOn(ctx, bed);
    }

    if (!sleeper) {
      drawBedroomDuvetOn(ctx, bed, 0, false);
      return;
    }

    // Subtle selection / hover / pinned outline cleanly framing the occupied bed
    const isSelected = selectedNpcId === sleeper.id || focusedNpcId === sleeper.id;
    const isHovered = hoveredHit?.id === sleeper.id && hoveredHit.kind === "npc";
    const isPinned = pinnedIds.has(sleeper.id);
    if (isSelected || isHovered || isPinned) {
      const ringCol = isPinned && !isSelected ? "#f59e0b" : sleeper.hex;
      const bedPoly = [
        isoToWorld(bed.x0 - 0.04, bed.y0 - 0.04, 0.03),
        isoToWorld(bed.x1 + 0.04, bed.y0 - 0.04, 0.03),
        isoToWorld(bed.x1 + 0.04, bed.y1 + 0.04, 0.03),
        isoToWorld(bed.x0 - 0.04, bed.y1 + 0.04, 0.03),
      ];
      drawPolyOn(ctx, bedPoly, hexAlpha(ringCol, 0.14), ringCol, isSelected ? 2.2 : 1.6);
    }

    const breath = reducedMotion ? 0 : Math.sin(simTime * 1.45 + sleeper.phaseOffset);
    const breathLift = (breath * 0.5 + 0.5) * 0.028;
    const isEastHead = bed.facing === "left";

    // Layer order: for west beds draw sleeper then tucked-in duvet over lower body;
    // for east beds draw tucked-in duvet first (further NW) then sleeper head resting on front-east pillow!
    if (isEastHead) {
      drawBedroomDuvetOn(ctx, bed, breathLift, true);
      drawLyingColleagueOnBed(sleeper, bed, breath);
    } else {
      drawLyingColleagueOnBed(sleeper, bed, breath);
      drawBedroomDuvetOn(ctx, bed, breathLift, true);
    }

    // Update accurate hover/click screenBox directly over the bed & sleeper
    const hitW = isoToWorld(bed.sleep.ix, bed.sleep.iy, 0.44);
    const hitScr = worldToScreen(hitW.x, hitW.y);
    sleeper.screenBox.x = hitScr.x;
    sleeper.screenBox.y = hitScr.y;
    sleeper.screenBox.rx = Math.max(18, 28 * cam.scale);
    sleeper.screenBox.ry = Math.max(16, 20 * cam.scale);

    // Slow drifting stylized floating `Zzz` rising gently above pillow
    const zAnchor = isoToWorld(bed.pillow.ix, bed.pillow.iy, 0.72);
    drawFloatingZzz(zAnchor.x + 2, zAnchor.y - 4, sleeper.phaseOffset, 0.96);
  }

  function drawFrostedWhiteboard() {
    if (!blitSprite(spriteCache.get("whiteboard_frame"))) {
      paintWhiteboardFrameOn(ctx);
    }
    const wb = geo.whiteboard;
    const c = geo.colors;
    const gx = wb.x0, gy = wb.midY, w = wb.w;

    const p0 = isoToWorld(gx + 0.06, gy, 0.56);
    const p1 = isoToWorld(gx + w - 0.06, gy, 0.56);
    const p2 = isoToWorld(gx + w - 0.06, gy, 1.90);
    const p3 = isoToWorld(gx + 0.06, gy, 1.90);

    const isHover = hoveredHit?.kind === "zone" && hoveredHit.id === "whiteboard";
    const paneBg = lit.nightFactor > 0.55 ? "rgba(28, 42, 74, 0.76)" : "rgba(248, 250, 255, 0.84)";
    const paneBorder = isHover ? "#7c3aed" : (lit.nightFactor > 0.55 ? "rgba(162, 192, 248, 0.55)" : "#bfc7d4");
    drawPolyOn(ctx, [p0, p1, p2, p3], paneBg, paneBorder, isHover ? 2.2 : 1.45);

    const ux = p1.x - p0.x, uy = p1.y - p0.y;
    const vx = p3.x - p0.x, vy = p3.y - p0.y;
    const wPt = (u, v) => ({ x: p0.x + ux * u + vx * v, y: p0.y + uy * u + vy * v });

    const defaultCols = ["#3b82f6", "#a855f7", "#f59e0b", "#10b981", "#ec4899"];
    const starCoords = [[0.22, 0.68], [0.46, 0.78], [0.72, 0.60], [0.56, 0.34], [0.28, 0.28]];
    const sPts = [wPt(0.22, 0.68), wPt(0.46, 0.78), wPt(0.72, 0.60), wPt(0.56, 0.34), wPt(0.28, 0.28)];

    ctx.strokeStyle = lit.nightFactor > 0.55 ? "rgba(178, 198, 255, 0.64)" : hexAlpha(c.accent, 0.44);
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(sPts[0].x, sPts[0].y); ctx.lineTo(sPts[1].x, sPts[1].y);
    ctx.lineTo(sPts[2].x, sPts[2].y); ctx.lineTo(sPts[3].x, sPts[3].y);
    ctx.lineTo(sPts[4].x, sPts[4].y); ctx.lineTo(sPts[0].x, sPts[0].y);
    ctx.moveTo(sPts[1].x, sPts[1].y); ctx.lineTo(sPts[3].x, sPts[3].y);
    ctx.stroke();

    let empIdx = 0;
    const empCols = [];
    for (const a of actors.values()) {
      if (a.kind === "employee") {
        empCols.push(a.hex);
        if (++empIdx >= 5) break;
      }
    }

    for (let i = 0; i < starCoords.length; i++) {
      const sp = sPts[i];
      const col = empCols[i] || defaultCols[i];
      const tw = reducedMotion ? 0.85 : 0.68 + 0.32 * Math.sin(simTime * 2.8 + i * 1.5);
      if (lit.nightFactor > 0.4 || isHover) {
        ctx.fillStyle = col;
        ctx.globalAlpha = 0.28 * tw;
        ctx.beginPath(); ctx.arc(sp.x, sp.y, 6.0, 0, Math.PI * 2); ctx.fill();
        ctx.globalAlpha = 1;
      }
      ctx.fillStyle = col;
      ctx.beginPath(); ctx.arc(sp.x, sp.y, 2.5 + (isHover ? 0.6 : 0), 0, Math.PI * 2); ctx.fill();
    }
  }

  function drawMiniVectorTrophy(trophy, px, py, hovered) {
    ctx.save();
    ctx.translate(px, py);
    if (hovered) {
      ctx.fillStyle = "rgba(251, 191, 36, 0.28)";
      ctx.beginPath(); ctx.arc(0, -6, 11, 0, Math.PI * 2); ctx.fill();
    }
    ctx.fillStyle = "#b78b46";
    ctx.beginPath(); ctx.ellipse(0, 0, 6.2, 3.0, 0, 0, Math.PI * 2); ctx.fill();

    switch (trophy.icon) {
      case "all_nighter_lamp":
        ctx.strokeStyle = "#d9ae62"; ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(-2, -7); ctx.lineTo(2, -11); ctx.stroke();
        ctx.fillStyle = "#fde047"; ctx.beginPath(); ctx.arc(2.5, -10.5, 3.6, 0, Math.PI * 2); ctx.fill();
        break;
      case "bug_jar":
        ctx.fillStyle = "rgba(186, 230, 253, 0.85)"; ctx.strokeStyle = "#64748b"; ctx.lineWidth = 0.9;
        drawRoundedRectPath(ctx, -4, -11, 8, 10, 2.5); ctx.fill(); ctx.stroke();
        ctx.fillStyle = "#22c55e"; ctx.beginPath(); ctx.arc(0, -5.5, 2.3, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = "#b45309"; ctx.fillRect(-3.2, -12.5, 6.4, 2);
        break;
      case "web_frame":
        ctx.fillStyle = "#38bdf8"; ctx.strokeStyle = "#1e293b"; ctx.lineWidth = 1.0;
        drawRoundedRectPath(ctx, -5.5, -11.5, 11, 9.5, 1.8); ctx.fill(); ctx.stroke();
        ctx.fillStyle = "#e0f2fe"; ctx.fillRect(-4, -9.5, 8, 2);
        ctx.fillStyle = "#ffffff"; ctx.fillRect(-4, -6.5, 3.5, 3);
        break;
      case "golden_scroll":
        ctx.fillStyle = "#fef3c7"; ctx.strokeStyle = "#d97706"; ctx.lineWidth = 1.0;
        drawRoundedRectPath(ctx, -5, -10.5, 10, 8.5, 2); ctx.fill(); ctx.stroke();
        ctx.fillStyle = "#f59e0b"; ctx.fillRect(-6, -11, 12, 2.2); ctx.fillRect(-6, -3.2, 12, 2.2);
        break;
      case "coffee_crown":
        ctx.fillStyle = "#f8fafc"; ctx.strokeStyle = "#b45309"; ctx.lineWidth = 0.9;
        drawRoundedRectPath(ctx, -4.2, -8.5, 8.4, 7.5, 1.8); ctx.fill(); ctx.stroke();
        ctx.fillStyle = "#fbbf24";
        ctx.beginPath(); ctx.moveTo(-4, -8.5); ctx.lineTo(-3, -12.5); ctx.lineTo(0, -10); ctx.lineTo(3, -12.5); ctx.lineTo(4, -8.5); ctx.closePath(); ctx.fill();
        break;
      case "star_compass":
        ctx.fillStyle = "#3b82f6"; ctx.strokeStyle = "#fbbf24"; ctx.lineWidth = 1.3;
        ctx.beginPath(); ctx.arc(0, -6.5, 5.2, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.fillStyle = "#fef08a";
        ctx.beginPath(); ctx.moveTo(0, -10.5); ctx.lineTo(1.8, -6.5); ctx.lineTo(0, -2.5); ctx.lineTo(-1.8, -6.5); ctx.closePath(); ctx.fill();
        break;
      case "cat_plush":
        ctx.fillStyle = "#fb923c"; ctx.beginPath(); ctx.arc(0, -5.5, 4.5, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.moveTo(-4, -8.5); ctx.lineTo(-2.8, -12.2); ctx.lineTo(-0.8, -9.2);
        ctx.moveTo(4, -8.5); ctx.lineTo(2.8, -12.2); ctx.lineTo(0.8, -9.2); ctx.fill();
        ctx.fillStyle = "#1e293b"; ctx.fillRect(-2, -6.2, 1.2, 1.2); ctx.fillRect(1, -6.2, 1.2, 1.2);
        break;
      case "firework_box":
      default:
        ctx.fillStyle = "#ec4899"; ctx.strokeStyle = "#fde047"; ctx.lineWidth = 1.0;
        drawRoundedRectPath(ctx, -4.5, -9.5, 9, 8.5, 1.5); ctx.fill(); ctx.stroke();
        ctx.fillStyle = "#fde047"; ctx.beginPath(); ctx.arc(0, -11.5, 2.2, 0, Math.PI * 2); ctx.fill();
        break;
    }

    if (!reducedMotion && Math.sin(simTime * 3.8 + px * 0.1) > 0.72) {
      ctx.fillStyle = "#fffef5";
      ctx.beginPath(); ctx.arc(3.5, -11.5, 1.6, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
  }

  function drawTrophyShelf() {
    if (!blitSprite(spriteCache.get("trophy_shelf"))) {
      paintTrophyShelfBaseOn(ctx);
    }

    const ts = geo.trophyShelf;
    const c = geo.colors;
    trophySlotMapScratch.clear();
    for (let i = 0; i < trophies.length; i++) {
      const tr = trophies[i];
      const slot = ((Number.isFinite(tr.slotIndex) ? tr.slotIndex : i) % 8 + 8) % 8;
      if (!trophySlotMapScratch.has(slot)) trophySlotMapScratch.set(slot, tr);
    }

    for (let pi = 0; pi < ts.pedestals.length; pi++) {
      const ped = ts.pedestals[pi];
      const zBase = ped.shelfRow === 0 ? 1.24 : 0.63;
      const worldP = isoToWorld(ped.ix, ts.cy, zBase);
      const trophy = trophySlotMapScratch.get(ped.index);
      if (trophy) {
        const isHov = hoveredHit?.kind === "trophy" && hoveredHit.id === trophy.id;
        drawMiniVectorTrophy(trophy, worldP.x, worldP.y, isHov);
        const sc = worldToScreen(worldP.x, worldP.y - 6);
        trophyScreenHits.push({ trophy, x: sc.x, y: sc.y, r: Math.max(12, 13 * cam.scale) });
      } else {
        ctx.fillStyle = hexAlpha(c.brass, 0.26);
        ctx.beginPath(); ctx.ellipse(worldP.x, worldP.y, 4.2, 2.0, 0, 0, Math.PI * 2); ctx.fill();
      }
    }
  }

  function drawPottedPlant(pl) {
    const { ix, iy, scale = 1, phase = 0 } = pl;
    if (!blitSprite(spriteCache.get(`plant_pot:${pl.id}`))) {
      paintPlantPotOn(ctx, pl);
    }

    // Blit pre-baked 2x foliage sprite with smooth weather-reactive shear sway (1 drawImage, ZERO bezier re-stroking!)
    const base = isoToWorld(ix, iy, 0.42 * scale);
    const sp = spriteCache.get(`plant_foliage:${pl.kind}:${pl.scale}`);
    if (sp && !isWorldBoxVisible(base.x + sp.ox, base.y + sp.oy, base.x + sp.ox + sp.w, base.y + sp.oy + sp.h, 24)) {
      return;
    }
    let shear = 0;
    if (!reducedMotion) {
      const w = townState.weather;
      if (w === "breeze") {
        shear = Math.sin(simTime * 2.85 + phase) * 0.092 + Math.sin(simTime * 5.2 + phase * 1.7) * 0.018;
      } else if (w === "sakura_wind") {
        shear = Math.sin(simTime * 2.05 + phase) * 0.062;
      } else {
        shear = Math.sin(simTime * 1.55 + phase) * 0.044;
      }
    }
    ctx.save();
    ctx.translate(base.x, base.y);
    if (shear !== 0) ctx.transform(1, 0, shear, 1, 0, 0);
    if (sp) {
      ctx.drawImage(sp.canvas, sp.ox, sp.oy, sp.w, sp.h);
    } else {
      paintPlantFoliageOn(ctx, pl);
    }
    ctx.restore();
  }

  function drawBrassPendants() {
    const pends = geo.espressoBar.pendants;
    if (!pends || !pends.length) return;
    const c = geo.colors;
    const railA = isoToWorld(pends[0].ix - 0.35, pends[0].iy, 3.82);
    const railB = isoToWorld(pends[pends.length - 1].ix + 0.35, pends[pends.length - 1].iy, 3.82);
    ctx.strokeStyle = lit.nightFactor > 0.55 ? "#3b475e" : "#4b515d";
    ctx.lineWidth = 2.4; ctx.lineCap = "round";
    ctx.beginPath(); ctx.moveTo(railA.x, railA.y); ctx.lineTo(railB.x, railB.y); ctx.stroke();

    const warmLit = lit.pendantGlow > 0.35 || cachedInkDark;
    for (const l of pends) {
      const top = isoToWorld(l.ix, l.iy, 3.82);
      const globe = isoToWorld(l.ix, l.iy, 2.78);
      ctx.strokeStyle = c.brass; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(top.x, top.y); ctx.lineTo(globe.x, globe.y - 6.5); ctx.stroke();
      ctx.fillStyle = c.brass;
      ctx.beginPath(); ctx.ellipse(globe.x, globe.y - 6.5, 5.2, 2.6, 0, 0, Math.PI * 2); ctx.fill();

      // Frosted opal globe (pure solid + specular crescent, zero per-frame gradient!)
      ctx.fillStyle = warmLit ? "#ffe8ae" : "#f2ece0";
      ctx.beginPath(); ctx.arc(globe.x, globe.y, 8.0, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = warmLit ? "#fffef6" : "#ffffff";
      ctx.beginPath(); ctx.arc(globe.x - 2.4, globe.y - 2.4, 3.3, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = "rgba(165, 132, 78, 0.45)"; ctx.lineWidth = 0.75;
      ctx.beginPath(); ctx.arc(globe.x, globe.y, 8.0, 0, Math.PI * 2); ctx.stroke();
    }
  }

  function smoothRamp(e0, e1, x) {
    const t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function computeLampEmissiveScale() {
    if (cachedInkDark) return 1.0;
    const hr = ((Number(townState.townHour) || 0) % 24 + 24) % 24;
    // Smooth dusk/dawn envelope: 0 at noon (12:00 sun), ~0.50-0.56 at 17:19, ~0.82-0.86 at 18:21, 1.0 by 19:35..05:15
    const duskRamp = smoothRamp(15.15, 19.55, hr);
    const dawnRamp = 1 - smoothRamp(5.2, 8.0, hr);
    const solarDark = Math.max(duskRamp, dawnRamp, lit.nightFactor);
    // Gentle daytime boost strictly for overcast/rainy skies (0 on sunny noon where darkOverlayA <= 0.02!)
    const overcastLift = smoothRamp(0.030, 0.11, lit.darkOverlayA - solarDark * 0.14) * 0.32;
    // Slight cloudy/rainy bump during twilight ramp
    const duskWeatherBump = solarDark > 0.05 && solarDark < 0.98
      ? clamp((lit.pendantGlow - (0.55 + 0.35 * solarDark)) * 0.24, 0, 0.07)
      : 0;
    return clamp(Math.max(solarDark + duskWeatherBump, overcastLift), 0, 1);
  }

  function drawEmissivePinpoint(x, y, r, alpha) {
    if (alpha <= 0.01 || !isWorldBoxVisible(x - r, y - r, x + r, y + r)) return;
    ctx.globalAlpha = alpha;
    ctx.fillStyle = "#fff2c2";
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  // Dedicated Post-Shadow Warm Emissive Light Pass — 100% Pre-baked Stamps + Crisp Pinpoint Cores (ZERO Gradients!)
  // Uses `screen` blending with peak-1.0 warm tungsten-gold stamps (no double-attenuation!) so lamps shine clearly
  // from dusk through night without darkening pale surfaces or blowing out to additive `#ffffff`.
  function drawEmissiveLightPass() {
    if (!stamps.glowWarm) return;
    const emissiveScale = computeLampEmissiveScale();
    const bedLampScale = geo.bedroom?.lamps?.length ? computeBedroomLampScale() : 0;
    if (emissiveScale <= 0.002 && bedLampScale <= 0.002) return;

    ctx.save();
    ctx.globalCompositeOperation = "screen";

    if (emissiveScale > 0.002) {
      // 0. Subtle Cozy Warm Interior Lift (keeps lamp pools high-contrast while warming evening/night shadows)
      if (stamps.glowAmbientWarm) {
        const lift = clamp(Math.max(lit.interiorWarmLift, cachedInkDark ? 0.55 : 0), 0, 1) * emissiveScale;
        if (lift > 0.015) {
          const roomA = isoToWorld(ISO_COLS * 0.46, ISO_ROWS * 0.52, 0.45);
          ctx.globalAlpha = clamp(0.052 * lift, 0, 0.055);
          drawStampCulled(stamps.glowAmbientWarm, roomA.x - 420, roomA.y - 210, 840, 420);
          const roomB = isoToWorld(geo.espressoBar.counter.cx, geo.lounge.rug.cy, 0.65);
          ctx.globalAlpha = clamp(0.036 * lift, 0, 0.040);
          drawStampCulled(stamps.glowAmbientWarm, roomB.x - 280, roomB.y - 150, 560, 300);
          if (geo.bedroom?.isAnnex) {
            const roomC = isoToWorld((geo.bedroom.wallW + geo.bedroom.wallE) * 0.5, (geo.bedroom.ay0 + geo.bedroom.ay1) * 0.5, 0.45);
            ctx.globalAlpha = clamp(0.034 * lift, 0, 0.038);
            drawStampCulled(stamps.glowAmbientWarm, roomC.x - 140, roomC.y - 82, 280, 164);
          }
        }
      }

      // 1. Coffee-Bar Brass Pendant Volumetric Cones, Counter Pools, Opal Halos & Filament Pinpoints
      // Overlap-compensated so 3 adjacent pendants merge into a lush cozy golden pool without washing out Bots/ink!
      const pends = geo.espressoBar.pendants;
      if (pends && pends.length) {
        const pendOverlap = pends.length >= 3 ? 0.70 : pends.length === 2 ? 0.84 : 1.0;
        const coneAlpha = clamp(0.45 * pendOverlap * emissiveScale, 0, 0.45);
        const poolAlpha = clamp(0.44 * pendOverlap * emissiveScale, 0, 0.44);
        const haloAlpha = clamp(0.44 * emissiveScale, 0, 0.44);
        const coreAlpha = clamp(0.68 * emissiveScale, 0, 0.68);
        for (const l of pends) {
          const globe = isoToWorld(l.ix, l.iy, 2.78);
          const counterHit = isoToWorld(l.ix, l.iy, 1.0);
          if (stamps.coneWarm && coneAlpha > 0.005) {
            ctx.globalAlpha = coneAlpha;
            const ch = Math.max(28, counterHit.y + 24 - (globe.y + 4));
            drawStampCulled(stamps.coneWarm, globe.x - 58, globe.y + 4, 116, ch);
          }
          if (poolAlpha > 0.005) {
            ctx.globalAlpha = poolAlpha;
            drawStampCulled(stamps.glowWarm, counterHit.x - 66, counterHit.y - 27, 132, 64);
          }
          if (haloAlpha > 0.005) {
            ctx.globalAlpha = haloAlpha;
            drawStampCulled(stamps.glowWarm, globe.x - 31, globe.y - 31, 62, 62);
          }
          drawEmissivePinpoint(globe.x, globe.y, 5.4, coreAlpha);
        }
      }

      // 2. Workstation Desk Lamp Warm Pools, Bulb Halos, Filament Pinpoints & Soft Monitor Bounce
      for (const desk of geo.desks) {
        const occupied = isDeskOccupied(desk);
        const lampStrength = emissiveScale * (occupied ? 1.0 : 0.60);
        if (lampStrength > 0.01) {
          const pool = isoToWorld(desk.x0 + desk.w * 0.22, desk.y0 + desk.d * 0.56, 0.85);
          ctx.globalAlpha = clamp(0.41 * lampStrength, 0, 0.41);
          drawStampCulled(stamps.glowWarm, pool.x - 58, pool.y - 29, 116, 58);

          const bulb = isoToWorld(desk.x0 + desk.w * 0.14 + 0.14, desk.y0 + desk.d * 0.26 + 0.10, 1.38);
          ctx.globalAlpha = clamp(0.40 * lampStrength, 0, 0.40);
          drawStampCulled(stamps.glowWarm, bulb.x - 20, bulb.y - 20, 40, 40);
          drawEmissivePinpoint(bulb.x, bulb.y + 0.8, 4.2, clamp(0.64 * lampStrength, 0, 0.64));
        }
        if (lit.screenGlow > 0.10 && stamps.glowBlue) {
          const sc = isoToWorld(desk.x0 + desk.w * 0.52, desk.y0 + desk.d * 0.52, 1.0);
          const rad = occupied ? 36 : 23;
          ctx.globalAlpha = clamp(lit.screenGlow * emissiveScale * (occupied ? 0.22 : 0.11), 0, 0.22);
          drawStampCulled(stamps.glowBlue, sc.x - rad, sc.y - rad * 0.54, rad * 2, rad * 1.08);
        }
      }

      // 3. Arched Lounge Floor Lamp Shade Aura, Opal Pinpoint & Downward Rug Pool
      {
        const fl = geo.decor.floorLamp;
        const head = isoToWorld(fl.ix - 0.14, fl.iy + 0.16, 1.94);
        const shadeX = head.x;
        const shadeY = head.y + 4;
        ctx.globalAlpha = clamp(0.32 * emissiveScale, 0, 0.32);
        drawStampCulled(stamps.glowWarm, shadeX - 58, shadeY - 58, 116, 116);
        const rugPool = isoToWorld(fl.ix - 0.18, fl.iy + 0.34, 0.18);
        ctx.globalAlpha = clamp(0.43 * emissiveScale, 0, 0.43);
        drawStampCulled(stamps.glowWarm, rugPool.x - 84, rugPool.y - 42, 168, 84);
        drawEmissivePinpoint(shadeX, shadeY, 6.2, clamp(0.68 * emissiveScale, 0, 0.68));
      }

      // 4. Trophy Shelf Warm Display Strip, Holographic Strategy Map & Whiteboard Soft Auras
      {
        const ts = geo.trophyShelf;
        const tsC = isoToWorld(ts.cx, ts.cy, 1.22);
        ctx.globalAlpha = clamp(0.30 * emissiveScale, 0, 0.30);
        drawStampCulled(stamps.glowWarm, tsC.x - 56, tsC.y - 30, 112, 60);

        const holoK = clamp(Math.max(lit.holoBoost - 0.72, cachedInkDark ? 0.50 : 0.32), 0, 0.72) * emissiveScale;
        if (holoK > 0.015) {
          if (stamps.glowBlue) {
            const tb = geo.meetingRoom.table;
            const holoC = isoToWorld(tb.cx, tb.cy, 1.32);
            ctx.globalAlpha = clamp(0.30 * holoK, 0, 0.24);
            drawStampCulled(stamps.glowBlue, holoC.x - 72, holoC.y - 40, 144, 80);
          }
          if (stamps.glowViolet) {
            const wb = geo.whiteboard;
            const wbC = isoToWorld(wb.cx, wb.midY, 1.24);
            ctx.globalAlpha = clamp(0.26 * holoK, 0, 0.20);
            drawStampCulled(stamps.glowViolet, wbC.x - 50, wbC.y - 50, 100, 100);
          }
        }
      }
      // 6. Whisper-Soft Culled Ambient Lamp Pools in Surrounding Outer Office Bays (active studio stays the luminous hero!)
      if (outerCaches?.nightGlows?.length) {
        const glows = outerCaches.nightGlows;
        for (let i = 0; i < glows.length; i++) {
          const gl = glows[i];
          const stamp = gl.kind === "blue" ? stamps.glowBlue : stamps.glowWarm;
          if (!stamp) continue;
          ctx.globalAlpha = clamp(gl.strength * emissiveScale, 0, 0.14);
          drawStampCulled(stamp, gl.x - gl.rx, gl.y - gl.ry, gl.rx * 2, gl.ry * 2);
        }
      }
    }

    // 5. Cozy Bedroom Bedside Lamps (gentle amber `screen` halo + `#fff2c2` filament dot during rest/dusk/night)
    if (bedLampScale > 0.005 && geo.bedroom?.lamps?.length) {
      const poolA = clamp(0.30 * bedLampScale, 0, 0.30);
      const haloA = clamp(0.34 * bedLampScale, 0, 0.34);
      const pinA = clamp(0.62 * bedLampScale, 0, 0.62);
      for (const lp of geo.bedroom.lamps) {
        const shadeW = isoToWorld(lp.ix, lp.iy, 0.71);
        const poolW = isoToWorld(lp.ix, lp.iy, 0.36);
        ctx.globalAlpha = poolA;
        drawStampCulled(stamps.glowWarm, poolW.x - 42, poolW.y - 24, 84, 48);
        ctx.globalAlpha = haloA;
        drawStampCulled(stamps.glowWarm, shadeW.x - 18, shadeW.y - 18, 36, 36);
        drawEmissivePinpoint(shadeW.x, shadeW.y, 3.2, pinA);
      }
    }

    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.restore();
  }

  // ============================================================================
  // Articulated Smooth-Vector Full-Body Colleagues (Hair Rim Highlights, Collar/Apron Folds, Blink & Breathing!)
  // ============================================================================

  function getActorSeatKind(a) {
    if (a.moving) return "walk";
    const slotId = a.slotId || "";
    if (slotId.startsWith("workshop_desk_")) return "sit_desk";
    if (slotId === "tavern_seat_1" || slotId === "tavern_seat_2" || slotId === "tavern_seat_3") return "sit_stool";
    if (slotId.startsWith("board_watch_") || slotId.startsWith("meeting_seat_")) return "sit_meet";
    if (slotId === "plaza_spot_1" || slotId === "plaza_spot_2" || slotId === "residence_sleep_1") return "sit_sofa";
    if (slotId === "plaza_spot_3" || slotId === "plaza_spot_4") return "sit_pouf";
    if (slotId.startsWith("residence_sleep_") && isActorScheduledResting(a)) return "sit_pouf";
    if (slotId === "tavern_seat_4" || slotId === "tavern_lounge_1") {
      return geo.espressoBar.bistroTable ? "sit_bistro" : "stand";
    }
    return "stand";
  }

  function getActorSeatIsoCoords(a, seatKind) {
    if (seatKind === "sit_sofa" && geo?.lounge?.sofa) {
      const sf = geo.lounge.sofa;
      const seatIx = clamp(a.ix + 0.14, sf.x0 + 0.52, sf.x1 - 0.44);
      const seatIy = sf.y0 + 0.17 + (sf.d - 0.19) * 0.62;
      return isoToWorld(seatIx, seatIy, 0);
    }
    return isoToWorld(a.ix, a.iy, 0);
  }

  function drawColleague(a) {
    const seatKind = getActorSeatKind(a);
    const isDesk = seatKind === "sit_desk";
    const isStool = seatKind === "sit_stool";
    const isMeet = seatKind === "sit_meet";
    const isBistro = seatKind === "sit_bistro";
    const isFront = a.face === "SW" || a.face === "SE";

    if (isDesk) {
      drawSwivelChairAt(a.ix, a.iy, 0, false, true);
    } else if (isStool) {
      drawBarStool(a.ix, a.iy);
    } else if (isMeet || isBistro) {
      drawMeetingChair(a.ix, a.iy, a.face, isFront ? "all" : "seat");
    }

    const base = getActorSeatIsoCoords(a, seatKind);
    colleagueEnvScratch.baseX = base.x;
    colleagueEnvScratch.baseY = base.y;
    colleagueEnvScratch.seatKind = seatKind;
    colleagueEnvScratch.simTime = simTime;
    colleagueEnvScratch.reducedMotion = reducedMotion;
    colleagueEnvScratch.lit = lit;
    colleagueEnvScratch.darkUi = cachedInkDark;
    colleagueEnvScratch.isSelected = selectedNpcId === a.id || focusedNpcId === a.id;
    colleagueEnvScratch.isHovered = hoveredHit?.id === a.id && (hoveredHit.kind === "npc" || hoveredHit.kind === "resident");
    colleagueEnvScratch.isPinned = pinnedIds.has(a.id);
    colleagueEnvScratch.isScheduledDoze = !a.moving && isActorScheduledResting(a);
    colleagueEnvScratch.drawFloatingZzz = drawFloatingZzz;

    const cy = drawColleague25D(ctx, a, colleagueEnvScratch);

    const scr = worldToScreen(base.x, cy - 25);
    a.screenBox.x = scr.x;
    a.screenBox.y = scr.y;
    a.screenBox.rx = Math.max(15, 18 * cam.scale);
    a.screenBox.ry = Math.max(22, 29 * cam.scale);

    if (isDesk) {
      drawSwivelChairAt(a.ix, a.iy, 0, true, false);
    } else if ((isMeet || isBistro) && (a.face === "NE" || a.face === "NW")) {
      drawMeetingChair(a.ix, a.iy, a.face, "back");
    }
  }

  // ============================================================================
  // Zero-GC Entity Collector + In-Place Insertion Sort + Flat Topological AABB Sort
  // ============================================================================

  function pushEntity(kind, ref, idx, x0, x1, y0, y1) {
    if (entityCount >= MAX_ENTITIES) return;
    const e = entityPool[entityCount];
    e.kind = kind;
    e.ref = ref;
    e.idx = idx;
    e.x0 = x0;
    e.x1 = x1;
    e.y0 = y0;
    e.y1 = y1;
    e.depth = x0 + x1 + y0 + y1;
    entityOrder[entityCount] = entityCount;
    entityCount++;
  }

  function collectAndDrawDepthSortedScene() {
    entityCount = 0;
    occupiedSlotsScratch.clear();
    occupyingActorByBedId.clear();
    for (const a of actors.values()) {
      if (!a.moving && a.slotId) occupiedSlotsScratch.add(a.slotId);
      const restBed = getActorRestingBed(a);
      if (restBed && !occupyingActorByBedId.has(restBed.id)) {
        a.screenBox.x = -9999;
        a.screenBox.y = -9999;
        occupyingActorByBedId.set(restBed.id, a);
      }
    }

    // 1. Elastic Workstations + Unoccupied Chairs
    for (let i = 0; i < geo.desks.length; i++) {
      const desk = geo.desks[i];
      pushEntity(EK_DESK, desk, i, desk.x0, desk.x1, desk.y0, desk.y1);
      const occupied = occupiedSlotsScratch.has(desk.slotId);
      const curAng = chairAngles.get(desk.id) ?? 0.28;
      chairAngles.set(desk.id, lerp(curAng, occupied ? 0.0 : 0.32, 0.12));
      if (!occupied) {
        pushEntity(EK_SWIVEL_CHAIR, desk, i, desk.seatIx - 0.24, desk.seatIx + 0.24, desk.seatIy - 0.24, desk.seatIy + 0.24);
      }
    }

    // 2. Segmented Glass Strategy Room + Sprint Board + Oval Table + Unoccupied Chairs
    for (let i = 0; i < geo.meetingRoom.glassSegments.length; i++) {
      const seg = geo.meetingRoom.glassSegments[i];
      pushEntity(EK_GLASS_SEG, seg, i, seg.x0, seg.x1, seg.y0, seg.y1);
    }
    const sb = geo.meetingRoom.sprintBoard;
    pushEntity(EK_SPRINT_BOARD, sb, 0, sb.ix - 0.36, sb.ix + 0.36, sb.iy - 0.04, sb.iy + 0.04);

    const tb = geo.meetingRoom.table;
    pushEntity(EK_CONF_TABLE, tb, 0, tb.x0 + 0.04, tb.x1 - 0.04, tb.y0 + 0.04, tb.y1 - 0.04);
    for (let i = 0; i < geo.meetingRoom.chairs.length; i++) {
      const ch = geo.meetingRoom.chairs[i];
      if (ch.slotId && occupiedSlotsScratch.has(ch.slotId)) continue;
      pushEntity(EK_MEET_CHAIR, ch, i, ch.ix - 0.19, ch.ix + 0.19, ch.iy - 0.19, ch.iy + 0.19);
    }

    // 3. Frosted Star Whiteboard & Trophy Shelf
    const wb = geo.whiteboard;
    pushEntity(EK_WHITEBOARD, wb, 0, wb.x0, wb.x1, wb.midY - 0.08, wb.midY + 0.08);
    const ts = geo.trophyShelf;
    pushEntity(EK_TROPHY_SHELF, ts, 0, ts.x0, ts.x1, ts.y0, ts.y1);

    // 4. Espresso Bar Credenza, Island, Stools & Optional Bistro Table
    const cr = geo.espressoBar.credenza;
    pushEntity(EK_CREDENZA, cr, 0, cr.x0, cr.x1, cr.y0, cr.y1);
    const co = geo.espressoBar.counter;
    pushEntity(EK_ISLAND, co, 0, co.x0, co.x1, co.y0, co.y1);
    for (let i = 0; i < geo.espressoBar.stools.length; i++) {
      const st = geo.espressoBar.stools[i];
      if (st.slotId && occupiedSlotsScratch.has(st.slotId)) continue;
      pushEntity(EK_BAR_STOOL, st, i, st.ix - 0.19, st.ix + 0.19, st.iy - 0.19, st.iy + 0.19);
    }
    if (geo.espressoBar.bistroTable) {
      const bt = geo.espressoBar.bistroTable;
      pushEntity(EK_BISTRO_TABLE, bt, 0, bt.box.x0 + 0.06, bt.box.x1 - 0.06, bt.box.y0 + 0.06, bt.box.y1 - 0.06);
      for (let i = 0; i < bt.chairs.length; i++) {
        const ch = bt.chairs[i];
        if (ch.slotId && occupiedSlotsScratch.has(ch.slotId)) continue;
        pushEntity(EK_MEET_CHAIR, ch, i, ch.ix - 0.19, ch.ix + 0.19, ch.iy - 0.19, ch.iy + 0.19);
      }
    }

    // 5. Lounge Sofa, Coffee Table, Poufs & Arched Floor Lamp
    const sf = geo.lounge.sofa;
    pushEntity(EK_SOFA, sf, 0, sf.x0, sf.x1, sf.y0, sf.y1);
    const ct = geo.lounge.coffeeTable;
    pushEntity(EK_COFFEE_TABLE, ct, 0, ct.x0, ct.x1, ct.y0, ct.y1);
    for (let i = 0; i < geo.lounge.poufs.length; i++) {
      const pf = geo.lounge.poufs[i];
      pushEntity(EK_POUF, pf, i, pf.ix - 0.22, pf.ix + 0.22, pf.iy - 0.22, pf.iy + 0.22);
    }
    const fl = geo.decor.floorLamp;
    pushEntity(EK_FLOOR_LAMP, fl, 0, fl.ix - 0.18, fl.ix + 0.18, fl.iy - 0.18, fl.iy + 0.18);

    // 5b. Cozy Partitioned Bedroom (walls, doorway pleated curtain, 4 beds w/ tucked-in sleepers & 2 nightstands)
    if (geo.bedroom) {
      const br = geo.bedroom;
      for (let i = 0; i < br.wallSegments.length; i++) {
        const seg = br.wallSegments[i];
        pushEntity(EK_BEDROOM_WALL, seg, i, seg.x0, seg.x1, seg.y0, seg.y1);
      }
      if (br.curtain) {
        if (br.isVerticalDoor) {
          pushEntity(EK_BEDROOM_CURTAIN, br.curtain, 0, br.doorX - 0.03, br.doorX + 0.03, br.doorY0, br.doorY1);
        } else {
          pushEntity(EK_BEDROOM_CURTAIN, br.curtain, 0, br.doorX0, br.doorX1, br.doorY - 0.03, br.doorY + 0.03);
        }
      }
      for (let i = 0; i < br.beds.length; i++) {
        const bed = br.beds[i];
        pushEntity(EK_BED, bed, i, bed.x0, bed.x1, bed.y0, bed.y1);
      }
      for (let i = 0; i < br.nightstands.length; i++) {
        const ns = br.nightstands[i];
        pushEntity(EK_NIGHTSTAND, ns, i, ns.x0, ns.x1, ns.y0, ns.y1);
      }
    }

    // 6. Potted Plants
    for (let i = 0; i < geo.plants.length; i++) {
      const pl = geo.plants[i];
      pushEntity(EK_PLANT, pl, i, pl.ix - 0.26, pl.ix + 0.26, pl.iy - 0.26, pl.iy + 0.26);
    }

    // 7. Live Articulated Colleagues & Residents (skip upright draw when tucked into an assigned bed!)
    for (const a of actors.values()) {
      const restBed = getActorRestingBed(a);
      if (restBed && occupyingActorByBedId.get(restBed.id) === a) continue;
      const seatKind = getActorSeatKind(a);
      let sy0 = a.iy - 0.19;
      let sy1 = a.iy + 0.19;
      if (seatKind === "sit_sofa" && sf.y1 < ct.y0 - 0.14) {
        sy0 = Math.max(sf.y1 + 0.04, a.iy - 0.14);
        sy1 = Math.max(sy0 + 0.14, Math.min(ct.y0 - 0.04, sy0 + 0.28));
      }
      pushEntity(EK_ACTOR, a, 0, a.ix - 0.19, a.ix + 0.19, sy0, sy1);
    }

    const n = entityCount;

    // Step A: Zero-GC In-Place Insertion Sort by iso center depth (optimal for ~60-90 entities!)
    for (let i = 1; i < n; i++) {
      const curIdx = entityOrder[i];
      const key = entityPool[curIdx].depth;
      let j = i - 1;
      while (j >= 0 && entityPool[entityOrder[j]].depth > key) {
        entityOrder[j + 1] = entityOrder[j];
        j--;
      }
      entityOrder[j + 1] = curIdx;
    }

    // Step B: Exact 2D Isometric Topological AABB Dependency Graph in flat Int32Arrays (ZERO allocations!)
    for (let i = 0; i < n; i++) {
      adjHead[i] = -1;
      topoState[i] = 0;
    }
    let edgeCount = 0;
    const eps = 0.025;
    for (let i = 0; i < n; i++) {
      const a = entityPool[entityOrder[i]];
      for (let j = i + 1; j < n; j++) {
        const b = entityPool[entityOrder[j]];
        const aBehindX = a.x1 <= b.x0 + eps;
        const bBehindX = b.x1 <= a.x0 + eps;
        const aBehindY = a.y1 <= b.y0 + eps;
        const bBehindY = b.y1 <= a.y0 + eps;
        if ((aBehindX || aBehindY) && !bBehindX && !bBehindY) {
          if (edgeCount < MAX_TOPO_EDGES) {
            adjTo[edgeCount] = i;
            adjNext[edgeCount] = adjHead[j];
            adjHead[j] = edgeCount++;
          }
        } else if ((bBehindX || bBehindY) && !aBehindX && !aBehindY) {
          if (edgeCount < MAX_TOPO_EDGES) {
            adjTo[edgeCount] = j;
            adjNext[edgeCount] = adjHead[i];
            adjHead[i] = edgeCount++;
          }
        }
      }
    }

    let outLen = 0;
    function visit(u) {
      if (topoState[u] === 2) return;
      topoState[u] = 1;
      for (let e = adjHead[u]; e !== -1; e = adjNext[e]) {
        const v = adjTo[e];
        if (topoState[v] === 0) visit(v);
      }
      topoState[u] = 2;
      topoOut[outLen++] = entityOrder[u];
    }
    for (let i = 0; i < n; i++) {
      if (topoState[i] === 0) visit(i);
    }

    // Step C: Dispatch zero-closure draws in exact topological order (with generous world-AABB viewport culling)
    const halfTileW = TILE_W * 0.5;
    const halfTileH = TILE_H * 0.5;
    for (let i = 0; i < outLen; i++) {
      const item = entityPool[topoOut[i]];
      const wx0 = (item.x0 - item.y1) * halfTileW - 64;
      const wx1 = (item.x1 - item.y0) * halfTileW + 64;
      const wy0 = (item.x0 + item.y0) * halfTileH - 148;
      const wy1 = (item.x1 + item.y1) * halfTileH + 48;
      if (wx1 < visMinX || wx0 > visMaxX || wy1 < visMinY || wy0 > visMaxY) continue;
      switch (item.kind) {
        case EK_DESK: drawWorkstation(item.ref); break;
        case EK_SWIVEL_CHAIR: drawSwivelChairAt(item.ref.seatIx, item.ref.seatIy, chairAngles.get(item.ref.id) || 0, false, false); break;
        case EK_GLASS_SEG: drawGlassWallSegment(item.ref); break;
        case EK_SPRINT_BOARD: drawSprintBoard(); break;
        case EK_CONF_TABLE: drawConferenceTableAndHolo(); break;
        case EK_MEET_CHAIR: drawMeetingChair(item.ref.ix, item.ref.iy, item.ref.face); break;
        case EK_WHITEBOARD: drawFrostedWhiteboard(); break;
        case EK_TROPHY_SHELF: drawTrophyShelf(); break;
        case EK_CREDENZA: drawPantryCredenza(); break;
        case EK_ISLAND: drawTerrazzoIslandAndEspresso(); break;
        case EK_BAR_STOOL: drawBarStool(item.ref.ix, item.ref.iy, item.idx); break;
        case EK_BISTRO_TABLE: drawBistroTable(item.ref); break;
        case EK_SOFA: drawModularSofa(); break;
        case EK_COFFEE_TABLE: drawCoffeeTable(); break;
        case EK_POUF: drawLoungePouf(item.ref, item.idx); break;
        case EK_FLOOR_LAMP: drawFloorLamp(); break;
        case EK_PLANT: drawPottedPlant(item.ref); break;
        case EK_ACTOR: drawColleague(item.ref); break;
        case EK_BEDROOM_WALL: drawBedroomWallSegment(item.ref); break;
        case EK_BED: drawBedroomBed(item.ref); break;
        case EK_NIGHTSTAND: drawBedroomNightstand(item.ref); break;
        case EK_BEDROOM_CURTAIN: drawBedroomCurtain(); break;
      }
    }
  }

  // ============================================================================
  // Dust Motes, Particles, Drag Guide & ZERO-shadowBlur Screen Overlay UI
  // ============================================================================

  function drawDustMotes() {
    if (lit.sunAlpha < 0.05) return;
    const isSparkle = townState.weather === "sparkle_sun" || townState.weather === "rainbow_clear";
    const count = isSparkle ? DUST_COUNT : 20;
    for (let i = 0; i < count; i++) {
      const b = i * DUST_STRIDE;
      const ph = dustPool[b + 5];
      const p = isoToWorld(dustPool[b], dustPool[b + 1], dustPool[b + 2] + Math.sin(ph) * 0.14);
      const pulse = 0.42 + 0.55 * Math.sin(ph * 1.3);
      const a = lit.sunAlpha * (isSparkle ? 1.32 : 0.95) * pulse;
      const r = dustPool[b + 6];
      ctx.fillStyle = rgbStr(lit.sunColor, a);
      ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2); ctx.fill();
      // Delicate golden 4-point sparkle glint on select motes during `sparkle_sun` / `rainbow_clear`
      if (isSparkle && i % 3 === 0 && pulse > 0.66) {
        const gl = r * 2.4;
        ctx.fillStyle = `rgba(255, 248, 212, ${clamp(a * 1.15, 0, 0.85).toFixed(3)})`;
        ctx.fillRect(p.x - gl, p.y - 0.5, gl * 2, 1.0);
        ctx.fillRect(p.x - 0.5, p.y - gl, 1.0, gl * 2);
      }
    }
  }

  function drawOuterForeground() {
    blitOuterTiles25D(ctx, outerCaches?.frontTiles, visMinX, visMaxX, visMinY, visMaxY);
  }

  function drawWorldParticles() {
    const isStormFog = townState.weather === "storm_fog";
    const extClip = (outerWallStyle.allowNorthWeather || outerWallStyle.allowWestWeather)
      ? getExteriorClipPoly25D(outerPlacement, OUTER_RENDER_RECT, 4)
      : null;
    let fogStamp;

    // Pass 1: Outdoor perimeter weather particles (strictly clipped to exterior — NEVER falls indoors!)
    if (extClip) {
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(extClip[0].x, extClip[0].y);
      for (let k = 1; k < extClip.length; k++) ctx.lineTo(extClip[k].x, extClip[k].y);
      ctx.closePath();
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
        if (x + pad < visMinX || x - pad > visMaxX || y + pad < visMinY || y - pad > visMaxY) continue;
        const t = particles[base + 4] / maxLife;
        const alpha = t < 0.15 ? t / 0.15 : t > 0.75 ? (1 - t) / 0.25 : 1;

        if (kind === PK_PETAL) {
          ctx.fillStyle = (i & 1) === 0
            ? `rgba(255, 212, 226, ${(alpha * 0.82).toFixed(2)})`
            : `rgba(255, 178, 204, ${(alpha * 0.76).toFixed(2)})`;
          ctx.beginPath(); ctx.ellipse(x, y, size, size * 0.54, simTime * 2 + i, 0, Math.PI * 2); ctx.fill();
        } else if (kind === PK_LEAF) {
          ctx.fillStyle = `rgba(134, 190, 122, ${(alpha * 0.78).toFixed(2)})`;
          ctx.beginPath(); ctx.ellipse(x, y, size * 1.12, size * 0.48, simTime * 1.9 + i, 0, Math.PI * 2); ctx.fill();
        } else if (kind === PK_SNOW) {
          ctx.fillStyle = `rgba(250, 253, 255, ${(alpha * 0.78).toFixed(2)})`;
          ctx.beginPath(); ctx.arc(x, y, size, 0, Math.PI * 2); ctx.fill();
        } else if (kind === PK_FOG) {
          if (fogStamp === undefined) {
            fogStamp = isStormFog ? stamps.stormMistVeil : stamps.mistVeil;
          }
          if (fogStamp) {
            ctx.save();
            ctx.globalAlpha = alpha * (isStormFog ? 0.26 : 0.18);
            ctx.drawImage(fogStamp, x - size * 2.6, y - size * 1.0, size * 5.2, size * 2.0);
            ctx.restore();
          } else {
            ctx.fillStyle = isStormFog
              ? `rgba(166, 156, 196, ${(alpha * 0.13).toFixed(2)})`
              : `rgba(222, 232, 240, ${(alpha * 0.11).toFixed(2)})`;
            ctx.beginPath(); ctx.ellipse(x, y, size * 2.4, size * 0.9, 0, 0, Math.PI * 2); ctx.fill();
          }
        }
      }
      ctx.restore();
    }

    // Pass 2: Celebration confetti & fireworks (unclipped in all modes!)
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
      if (x + pad < visMinX || x - pad > visMaxX || y + pad < visMinY || y - pad > visMaxY) continue;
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
    ctx.strokeStyle = geo.colors.brass;
    ctx.lineWidth = 2.6;
    ctx.setLineDash([7, 5]);
    ctx.lineDashOffset = -(nowMs * 0.03);
    ctx.beginPath();
    ctx.moveTo(fromX, fromY);
    ctx.quadraticCurveTo((fromX + toX) * 0.5, Math.min(fromY, toY) - 42, toX, toY);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.strokeStyle = "#fde047";
    ctx.lineWidth = 2.0;
    ctx.beginPath(); ctx.ellipse(toX, toY, 16 + pulse * 4, 8 + pulse * 2, 0, 0, Math.PI * 2); ctx.stroke();
    ctx.restore();
  }

  function drawAtmosphereNightGrade() {
    if (lit.darkOverlayA >= 0.008) {
      ctx.fillStyle = rgbStr(lit.darkOverlay, lit.darkOverlayA * 0.84);
      ctx.fillRect(0, 0, canvasCssW, canvasCssH);
    }
    // Restrained eye-comfortable ambient lightning spill (primary flash illuminates exterior sky!)
    if (lightningFlash > 0.004) {
      ctx.fillStyle = `rgba(228, 240, 255, ${(lightningFlash * 0.36).toFixed(3)})`;
      ctx.fillRect(0, 0, canvasCssW, canvasCssH);
    }
  }

  // Soft 2-layer crisp pill drop shadow — ZERO `ctx.shadowBlur`!
  function drawSoftPillShadow(x, y, w, h, r, isDark) {
    drawRoundedRectPath(ctx, x - 2, y + 3, w + 4, h + 3, r + 2);
    ctx.fillStyle = isDark ? "rgba(0, 0, 0, 0.22)" : "rgba(18, 24, 38, 0.07)";
    ctx.fill();
    drawRoundedRectPath(ctx, x - 0.5, y + 2, w + 1, h + 1, r + 0.5);
    ctx.fillStyle = isDark ? "rgba(0, 0, 0, 0.28)" : "rgba(18, 24, 38, 0.09)";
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
    ctx.closePath(); ctx.fill();

    drawSoftPillShadow(rx, ry, pw, ph, 13, isDarkUI);
    drawRoundedRectPath(ctx, rx, ry, pw, ph, 13);
    ctx.fillStyle = isDarkUI ? "rgba(127, 29, 29, 0.94)" : "rgba(254, 242, 242, 0.96)";
    ctx.fill();
    ctx.strokeStyle = "#ef4444";
    ctx.lineWidth = 1.4;
    ctx.stroke();

    ctx.fillStyle = isDarkUI ? "#fecaca" : "#b91c1c";
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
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

    const isDarkUI = cachedInkDark || lit.nightFactor > 0.40 || lit.duskFactor > 0.55;

    if (!stripMode) {
      const dispatchW = Math.min(460, vpW - 24);
      placedRectsScratch.push(
        { x: 0, y: 0, w: Math.min(320, vpW * 0.42), h: 56 },
        { x: Math.max(0, vpW - 260), y: 0, w: 260, h: 56 },
        { x: Math.max(0, (vpW - dispatchW) * 0.5), y: Math.max(0, vpH - 74), w: dispatchW, h: 74 },
      );
    }

    for (const a of actors.values()) {
      const restBed = getActorRestingBed(a);
      let headSc;
      if (restBed) {
        headSc = isoToScreen(restBed.pillow.ix, restBed.pillow.iy, 1.08);
      } else {
        const seatKind = getActorSeatKind(a);
        const seatBase = getActorSeatIsoCoords(a, seatKind);
        headSc = worldToScreen(seatBase.x, seatBase.y - 68);
      }
      const onScreen = headSc.x >= 18 && headSc.x <= vpW - 18 && headSc.y >= 18 && headSc.y <= vpH - 12;

      if (!onScreen) {
        if (a.urgent) {
          const cx = vpW * 0.5, cy = vpH * 0.5;
          const dx = headSc.x - cx, dy = headSc.y - cy;
          const mx = 58, my = stripMode ? 22 : 56;
          const tx = dx !== 0 ? (dx > 0 ? (vpW - mx - cx) / dx : (mx - cx) / dx) : Infinity;
          const ty = dy !== 0 ? (dy > 0 ? (vpH - my - cy) / dy : (my - cy) / dy) : Infinity;
          const t = Math.min(Math.abs(tx), Math.abs(ty));
          drawEdgePointer(clamp(cx + dx * t, mx, vpW - mx), clamp(cy + dy * t, my, vpH - my), Math.atan2(dy, dx), a, isDarkUI);
        }
        continue;
      }

      const b = bubblesByActor.get(a.id);
      if (a.urgent) {
        bubbleCandidatesScratch.push({
          actor: a,
          anchorX: headSc.x,
          anchorY: headSc.y - 20,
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
      let bw, bh, lines = [];
      if (isEmoteOnly) {
        bw = 30; bh = 26;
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
        let ox = 0, oy = 0;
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

      ctx.save();
      ctx.globalAlpha = c.alpha;
      drawSoftPillShadow(chosen.x, chosen.y, chosen.w, chosen.h, 13, isDarkUI);

      const bg = c.actor.urgent
        ? (isDarkUI ? "rgba(127, 29, 29, 0.95)" : "rgba(255, 245, 245, 0.96)")
        : c.style === "thought"
          ? (isDarkUI ? "rgba(22, 34, 60, 0.93)" : "rgba(242, 247, 255, 0.95)")
          : (isDarkUI ? "rgba(17, 24, 42, 0.93)" : "rgba(255, 254, 250, 0.95)");
      const border = c.actor.urgent
        ? "rgba(248, 113, 113, 0.80)"
        : isDarkUI
          ? (c.style === "thought" ? "rgba(186, 212, 255, 0.28)" : "rgba(255, 228, 182, 0.26)")
          : "rgba(25, 32, 48, 0.11)";

      drawRoundedRectPath(ctx, chosen.x, chosen.y, chosen.w, chosen.h, 13);
      ctx.fillStyle = bg; ctx.fill();
      ctx.strokeStyle = border; ctx.lineWidth = c.actor.urgent ? 1.4 : 1.05; ctx.stroke();

      const px = clamp(c.anchorX, chosen.x + 14, chosen.x + chosen.w - 14);
      ctx.fillStyle = bg;
      if (c.style === "thought") {
        ctx.beginPath();
        ctx.arc(px, chosen.y + chosen.h + 4, 2.6, 0, Math.PI * 2);
        ctx.arc(px - 2, chosen.y + chosen.h + 9, 1.6, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(px - 5, chosen.y + chosen.h - 0.5);
        ctx.lineTo(px + 5, chosen.y + chosen.h - 0.5);
        ctx.lineTo(px, chosen.y + chosen.h + 5.5);
        ctx.closePath(); ctx.fill();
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
          ctx.beginPath(); ctx.arc(chosen.x + 11, chosen.y + chosen.h * 0.5, 3.2, 0, Math.PI * 2); ctx.fill();
        }
        ctx.fillStyle = c.actor.urgent && isDarkUI ? "#fff1f2" : (isDarkUI ? "#f4f7ff" : "#181d27");
        ctx.textAlign = "left"; ctx.textBaseline = "middle";
        const lineH = fontSize + 5;
        const startY = chosen.y + chosen.h * 0.5 - ((lines.length - 1) * lineH) * 0.5 + 0.5;
        for (let li = 0; li < lines.length; li++) {
          ctx.fillText(lines[li], textX, startY + li * lineH, chosen.w - (textX - chosen.x) - 10);
        }
      }
      ctx.restore();
    }

    // Hover-Only Minimal Frosted Tag (NO permanent dark nameplates, ZERO shadowBlur!)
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
        ctx.fillStyle = isDarkUI ? "rgba(17, 24, 42, 0.94)" : "rgba(255, 254, 250, 0.95)";
        ctx.fill();
        ctx.strokeStyle = isDarkUI ? "rgba(255, 228, 182, 0.24)" : "rgba(25, 32, 48, 0.11)";
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.fillStyle = hoveredHit.color || geo.colors.accent;
        ctx.beginPath(); ctx.arc(px + 12, py + ph * 0.5, 3.5, 0, Math.PI * 2); ctx.fill();

        ctx.textAlign = "left"; ctx.textBaseline = "middle";
        ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
        ctx.fillStyle = isDarkUI ? "#f4f7ff" : "#171b24";
        ctx.fillText(title, px + 21, py + ph * 0.5 + 0.5);
        if (sub) {
          ctx.font = '500 11.5px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
          ctx.fillStyle = isDarkUI ? "#a9bad8" : "#656e7f";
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

    trophyScreenHits.length = 0;

    const invScale = cam.scale > 0 ? 1 / cam.scale : 1;
    visMinX = -cam.x * invScale;
    visMaxX = (canvasCssW - cam.x) * invScale;
    visMinY = -cam.y * invScale;
    visMaxY = (canvasCssH - cam.y) * invScale;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    if (!outerCaches?.backTiles || stripMode) {
      drawStudioBackdrop();
    } else {
      ctx.fillStyle = rgbStr(lit.bgMid);
      ctx.fillRect(0, 0, canvasCssW, canvasCssH);
    }

    ctx.save();
    ctx.translate(cam.x, cam.y);
    ctx.scale(cam.scale, cam.scale);

    if (outerWallStyle.allowNorthWeather || outerWallStyle.allowWestWeather) {
      drawFullBleedExterior25D(ctx, {
        placement: outerPlacement,
        geo,
        lit,
        stamps,
        townState,
        simTime,
        reducedMotion,
        lightningFlash,
        extWeatherPool,
        bokehDots,
      });
    }

    drawFloorAndPlinth();
    drawBackGlassWalls();
    drawDragAssignGuide(nowMs);
    collectAndDrawDepthSortedScene();
    drawBrassPendants();
    drawOuterForeground();
    drawDustMotes();
    drawWorldParticles();

    ctx.restore();

    // Ambient Dusk/Night Shadow Grade BEFORE Post-Shadow Additive Emissive Light Pass!
    drawAtmosphereNightGrade();

    // Post-Shadow Emissive Additive Light Pass (pure pre-baked stamps!)
    ctx.save();
    ctx.translate(cam.x, cam.y);
    ctx.scale(cam.scale, cam.scale);
    drawEmissiveLightPass();
    ctx.restore();

    drawScreenOverlayUI(nowMs);
  }

  function tick(nowMs) {
    if (!running || destroyed) return;
    const dt = lastFrameMs > 0 ? clamp((nowMs - lastFrameMs) * 0.001, 0.001, 0.05) : 0.016;
    lastFrameMs = nowMs;

    updateSimulation(dt, nowMs);
    renderFrame(nowMs);

    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(tick);
    }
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
      default: return geo.colors.accent;
    }
  }

  function pickAt(clientX, clientY, isTouch = false) {
    const rect = camera.getViewportRect();
    const localX = rect ? clientX - rect.left : clientX;
    const localY = rect ? clientY - rect.top : clientY;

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

    sortedActorsScratch.length = 0;
    for (const a of actors.values()) sortedActorsScratch.push(a);
    sortedActorsScratch.sort((a, b) => (b.ix + b.iy) - (a.ix + a.iy));

    const minRx = isTouch ? 22 : 14;
    const minRy = isTouch ? 24 : 20;
    let matchedActor = null;
    let bestTouchD2 = Infinity;
    for (let i = 0; i < sortedActorsScratch.length; i++) {
      const a = sortedActorsScratch[i];
      const b = a.screenBox;
      const dx = (localX - b.x) / Math.max(minRx, b.rx);
      const dy = (localY - b.y) / Math.max(minRy, b.ry);
      const d2 = dx * dx + dy * dy;
      if (d2 <= 1.18) {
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
            : (ACTIVITY_LABELS_OFFICE[a.activity] || zoneLabel);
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

    const wbMid = isoToScreen(geo.whiteboard.cx, geo.whiteboard.midY, 1.24);
    if (Math.abs(localX - wbMid.x) < 56 * cam.scale && Math.abs(localY - wbMid.y) < 34 * cam.scale) {
      const z = geo.interactiveZones.find((iz) => iz.id === "whiteboard");
      if (z) {
        return {
          kind: "zone", id: z.id, title: z.label, subtitle: z.hoverLabel.split(" · ")[1] || "点击打开",
          color: zoneColorForAction(z.action), clientX, clientY, screenX: wbMid.x, screenY: wbMid.y - 26 * cam.scale,
          zone: z.zone, action: z.action, data: z,
        };
      }
    }

    const sbMid = isoToScreen(geo.meetingRoom.sprintBoard.ix, geo.meetingRoom.sprintBoard.iy, 1.45);
    if (Math.abs(localX - sbMid.x) < 34 * cam.scale && Math.abs(localY - sbMid.y) < 26 * cam.scale) {
      const z = geo.interactiveZones.find((iz) => iz.id === "sprint_board");
      if (z) {
        return {
          kind: "zone", id: z.id, title: z.label, subtitle: z.hoverLabel.split(" · ")[1] || "任务看板",
          color: zoneColorForAction(z.action), clientX, clientY, screenX: sbMid.x, screenY: sbMid.y - 20 * cam.scale,
          zone: z.zone, action: z.action, data: z,
        };
      }
    }

    const holoMid = isoToScreen(geo.meetingRoom.table.cx, geo.meetingRoom.table.cy, 1.28);
    if (Math.abs(localX - holoMid.x) < 68 * cam.scale && Math.abs(localY - holoMid.y) < 38 * cam.scale) {
      const z = geo.interactiveZones.find((iz) => iz.id === "meeting_room");
      if (z) {
        return {
          kind: "zone", id: z.id, title: z.label, subtitle: z.hoverLabel.split(" · ")[1] || "项目总览",
          color: zoneColorForAction(z.action), clientX, clientY, screenX: holoMid.x, screenY: holoMid.y - 28 * cam.scale,
          zone: z.zone, action: z.action, data: z,
        };
      }
    }

    const tsMid = isoToScreen(geo.trophyShelf.cx, geo.trophyShelf.cy, 1.15);
    if (Math.abs(localX - tsMid.x) < 64 * cam.scale && Math.abs(localY - tsMid.y) < 34 * cam.scale) {
      const z = geo.interactiveZones.find((iz) => iz.id === "trophy_shelf");
      if (z) {
        return {
          kind: "zone", id: z.id, title: z.label, subtitle: z.hoverLabel.split(" · ")[1] || "荣誉展示架",
          color: zoneColorForAction(z.action), clientX, clientY, screenX: tsMid.x, screenY: tsMid.y - 26 * cam.scale,
          zone: z.zone, action: z.action, data: z,
        };
      }
    }

    const wp = camera.screenToWorld(clientX, clientY);
    const isoPos = worldToIso(wp.x, wp.y);
    const inMainFloor = isoPos.ix >= 0 && isoPos.ix <= ISO_COLS && isoPos.iy >= 0 && isoPos.iy <= ISO_ROWS;
    const brAnnex = geo.bedroom?.isAnnex ? geo.bedroom : null;
    const inAnnexFloor = Boolean(
      brAnnex
      && isoPos.ix >= brAnnex.ax0
      && isoPos.ix <= brAnnex.ax1
      && isoPos.iy >= brAnnex.ay0
      && isoPos.iy <= brAnnex.ay1,
    );
    if (inMainFloor || inAnnexFloor) {
      const fg = isoToFloorGrid(isoPos.ix, isoPos.iy, ISO_COLS, ISO_ROWS);
      const rawZone = getInteractiveZoneAt(layout, fg.gx, fg.gy);
      if (rawZone) {
        const z = geo.interactiveZones.find((iz) => iz.id === rawZone.id) || { ...rawZone, isoBounds: rectToIso(rawZone.bounds) };
        const parts = String(z.hoverLabel || z.label).split(" · ");
        return {
          kind: "zone", id: z.id, title: parts[0] || z.label, subtitle: parts[1] || "",
          color: zoneColorForAction(z.action), clientX, clientY, screenX: localX, screenY: localY - 8,
          zone: z.zone, action: z.action, data: z,
        };
      }
    }
    return null;
  }

  function toHoverTarget(hit) {
    if (!hit || hit.kind === "edge_pointer") return null;
    return {
      kind: hit.kind, id: hit.id, title: hit.title, subtitle: hit.subtitle,
      color: hit.color, clientX: hit.clientX, clientY: hit.clientY, zone: hit.zone, action: hit.action,
    };
  }

  function onCanvasClick(e) {
    if (camera.isClickSuppressed()) return;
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
        id: z.id, zone: z.zone, action: z.action, label: z.label, hoverLabel: z.hoverLabel,
        bounds: z.bounds, centerX: z.centerX, centerY: z.centerY, cameraPreset: z.cameraPreset,
      });
      callbacks.onSelectBuilding?.({
        id: z.id, zone: z.zone, action: officeActionToBuildingAction(z.action), label: z.label, hoverTag: z.hoverLabel,
      });
    }
  }

  function getIdleCanvasCursor() {
    if (isCameraDragging) return "grabbing";
    return stripMode || camera.isPanEnabled?.() ? "grab" : "default";
  }

  function syncCanvasCursor() {
    if (canvas.style) {
      canvas.style.cursor = hoveredHit ? "pointer" : getIdleCanvasCursor();
    }
  }

  function onCanvasPointerMove(e) {
    if (e.pointerType === "touch") return;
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
    const wp = restBed
      ? isoToWorld(restBed.sleep.ix, restBed.sleep.iy, 0.45)
      : isoToWorld(a.ix, a.iy, 0.55);
    const rect = camera.getViewportRect();
    const effMin = getEffectiveCameraMinScale();
    const base = computeOverviewScale(rect);
    const maxFly = Math.max(2.35, cameraScaleMax * 0.92);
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
        : 1.45;
      const minFocusScale = Math.max(effMin, base * 1.45, 1.35);
      targetScale = clamp(Math.max(cam.scale, minFocusScale, needScale), minFocusScale, maxFly);
    } else {
      targetScale = clamp(Math.max(cam.scale, base * 1.36), Math.max(effMin, 0.85), maxFly);
    }
    camera.flyTo(wp.x, wp.y, targetScale, flyOpts);
  }

  function flyToZone(zoneId) {
    const z = layout.zones?.[zoneId];
    if (!z) return;
    const ip = floorGridToIso(z.centerX, z.centerY, ISO_COLS, ISO_ROWS);
    const wp = isoToWorld(ip.ix, ip.iy, 0.45);
    const rect = camera.getViewportRect();
    const effMin = getEffectiveCameraMinScale();
    const base = computeOverviewScale(rect);
    const maxFly = Math.max(2.25, cameraScaleMax * 0.88);
    const targetScale = stripMode ? cam.scale : clamp(base * 1.32, Math.max(effMin, 0.82), maxFly);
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
    const ip = floorGridToIso(preset.gx, preset.gy, ISO_COLS, ISO_ROWS);
    const wp = isoToWorld(ip.ix, ip.iy, 0.45);
    const rect = camera.getViewportRect();
    const effMin = getEffectiveCameraMinScale();
    const base = computeOverviewScale(rect);
    const zoomFactor = preset.zoom ? Math.max(1.15, preset.zoom * 0.9) : 1.32;
    const maxFly = Math.max(2.35, cameraScaleMax * 0.92);
    const targetScale = clamp(base * zoomFactor, Math.max(effMin, 0.78), maxFly);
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
      camera.flyTo(DIORAMA_BOUNDS.centerX, WORLD_BOUNDS.centerY + 14, limits.fitScale, {
        instant: !animate,
        duration: 280,
        minScale: effMin,
        maxScale: cameraScaleMax,
      });
      return;
    }

    const fitScale = Math.max(effMin, limits.fitScale);
    const isInterior = outerPlacement && !outerPlacement.northExterior && !outerPlacement.westExterior;
    camera.flyTo(DIORAMA_BOUNDS.centerX, DIORAMA_BOUNDS.centerY + (isInterior ? 2 : -8), fitScale, {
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
      // Uses `use-map-camera`'s ease-out cubic animation; auto-cancels immediately on drag/pinch/wheel/flyTo*/resetCamera.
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

    // Headless / pre-layout fallback without measurable viewport rect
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
      const ip = floorGridToIso(z.centerX, z.centerY, ISO_COLS, ISO_ROWS);
      const wp = isoToWorld(ip.ix, ip.iy, 0.3);
      if (wp.x >= vis.minX - 90 && wp.x <= vis.maxX + 90 && wp.y >= vis.minY - 90 && wp.y <= vis.maxY + 90) {
        visibleZoneSet.add(z.id);
      }
    }

    for (const a of actors.values()) {
      if (a.kind !== "employee") continue;
      const wp = isoToWorld(a.ix, a.iy, 0.5);
      if (wp.x >= vis.minX - 40 && wp.x <= vis.maxX + 40 && wp.y >= vis.minY - 50 && wp.y <= vis.maxY + 40) {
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
    isMobilePerf = detectMobilePerf();
    const maxDpr = getMaxDpr();
    const nextDpr = Math.min(maxDpr, (typeof window !== "undefined" && window.devicePixelRatio) || 1);
    const needsInitialCamera = canvasCssW === 0 || canvasCssH === 0 || (!hasMeasuredLayout && layoutReady && stripUserInteractedAt === 0);
    const prevW = canvasCssW;
    const prevH = canvasCssH;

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

    const desiredSpriteScale = getCacheScale();
    const desiredOuterScale = Math.min(maxDpr, Math.max(1.25, dpr || 1));
    if (geo && lastSpriteCacheScale > 0 && Math.abs(desiredSpriteScale - lastSpriteCacheScale) > 0.01) {
      rebuildStaticCaches();
    } else if (geo && lastOuterCacheScale > 0 && Math.abs(desiredOuterScale - lastOuterCacheScale) > 0.01) {
      rebuildOuterLayerCaches();
    }

    if (needsInitialCamera) {
      resetCamera(false);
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
  resize();
  if (typeof document === "undefined" || !document.hidden) {
    startLoop();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    stopLoop();
    clearTimeout(viewportDebounceTimer);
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
    occupiedSlotsScratch.clear();
    occupyingActorByBedId.clear();
    bubblesByActor.clear();
    releaseStaticCaches();
    residentAnchorById.clear();
    textWidthCache.clear();
    bubbleWrapCache.clear();
  }

  // ============================================================================
  // Public `OfficeEngineAPI` Implementation (`style: "25d"`)
  // ============================================================================

  return {
    get style() {
      return "25d";
    },
    applySnapshot,
    applyEvent,
    playEncounterScript,
    triggerBoardReactions,
    triggerFireworks,
    triggerConfetti,
    setLayout,
    getLayout() {
      return layout;
    },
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
    setSelectedNpcId(id) {
      const prevId = selectedNpcId;
      selectedNpcId = id || null;
      if (prevId && prevId !== selectedNpcId) {
        const prevActor = actors.get(prevId);
        if (prevActor && prevActor.kind === "employee" && prevActor.nextAmbientRoamAt <= simTime) {
          prevActor.nextAmbientRoamAt = simTime + 8 + Math.random() * 12;
        }
      }
      scheduleViewportSummary();
    },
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
        const wp = isoToWorld(a.ix, a.iy, 0.2);
        fromX = wp.x;
        fromY = wp.y;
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
