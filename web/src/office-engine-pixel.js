// Production Flat Top-Down 3/4 Pixel Modern Office Engine for 「现代工作室 (Vega Modern Office)」.
// Pure Canvas 2D offscreen pixel-baked engine (608 × 384 logical world @ 16px, nearest-neighbor blit
// + crisp HiDPI pixel speech bubbles, hover tags, and clickable offscreen [!] edge pointers).
//
// Extreme 60fps Zero-GC Architecture (< 2ms/frame with 20 citizens):
//   - Static room floor, cutaway plinth, limestone strategy floor, speckled terrazzo & woven rug
//     pre-baked into 1 offscreen 608×384 cache on `setLayout` (1 `drawImage`/frame).
//   - Static north window mullions, piers, framed artworks, mug shelf & stepped floor sunbeam mask
//     pre-baked into offscreen caches on `setLayout` (2 `drawImage`/frame).
//   - All furniture, plants, trophies & 22×30 colleague frames (4-dir walk/sit/mug/chat/blink/cheer)
//     baked once into offscreen sprite canvases (pure `drawImage` at runtime).
//   - ZERO per-frame `ctx.shadowBlur`, ZERO per-frame `createLinearGradient`/`createRadialGradient`
//     (additive warm pendant cones, desk lamp halos, screen/holo glows & studio backdrop all use
//     pre-baked glow stamps & a cached pixel skyline).
//   - Pre-allocated pooled Y-sort render queue with in-place insertion sort (zero closures/frame)
//     + fixed Float32Array particle pool + DPR capped <= 2.

import {
  MAIN_OFFICE_PIXEL_WIDTH,
  OFFICE_BEDROOM_PALETTES,
  OFFICE_COLS,
  OFFICE_PIXEL_HEIGHT,
  OFFICE_PIXEL_WIDTH,
  OFFICE_ROWS,
  OFFICE_TILE_SIZE,
  OFFICE_ZONE_LABELS,
  createSeededRng,
  generateOfficeLayout,
  gridToPixel,
  hashString,
  officeActionToBuildingAction,
  pixelToGrid,
} from "../../shared/office-layout";
import {
  TOWN_RESIDENTS,
  pickResidentLine as defaultPickResidentLine,
} from "../../shared/town-residents";
import { NPC_ACTIVITY_LABELS } from "../../shared/town-types";
import { resolveTownAvatar as defaultResolveTownAvatar } from "./chibi-locomotion.js";
import {
  createAnchorReservationRegistry,
  createTownPathfinder,
} from "./town-pathfinding.js";
import { createMapCamera } from "./use-map-camera.js";
import { paintHangingPlant, paintRoofGarden, paintSkyline } from "./office-pixel-decor.js";

// ============================================================================
// Constants & Palette Helpers
// ============================================================================

const TILE = OFFICE_TILE_SIZE; // 16
const MAIN_W = MAIN_OFFICE_PIXEL_WIDTH; // 608 (main 38-col studio footprint)
const WORLD_W = OFFICE_PIXEL_WIDTH; // 736 (46-col L-shape incl. east-wing bedroom annex)
const WORLD_H = OFFICE_PIXEL_HEIGHT; // 384
// Bounds of the walls and front plinth in bakeRoomBaseCache. The soft drop
// shadow can extend into the gutter between the room and the dispatch bar.
const ROOM_LEFT = 6;
const ROOM_TOP = 10;
const ROOM_BOTTOM = 368;
const ROOM_CENTER_Y = (ROOM_TOP + ROOM_BOTTOM) / 2;
const DEFAULT_INK = "#2c2e38";
const DAY_CYCLE_DEFAULT_MS = 86_400_000; // Real-world 24h wall-clock cycle default
const VIEWPORT_DEBOUNCE_MS = 2000;

const NPC_WALK_SPEED = 56; // logical px/sec (~3.5 tiles/sec)
const NPC_RUN_SPEED = 86; // logical px/sec (~5.4 tiles/sec)
const PIXEL_WALK_FRAME_DISTANCE = TILE / 2;
const PIXEL_FACING_AXIS_HYSTERESIS = 1.28;
const PIXEL_FACING_MIN_DWELL_SEC = 0.16;
const PIXEL_FACING_SMOOTH_RATE = 10;
const PIXEL_FACING_REVERSAL_DOT = -0.75;

const MAX_PARTICLES = 340;
const PARTICLE_STRIDE = 8; // x, y, vx, vy, life, maxLife, size, kindColor

const MAX_DUST_MOTES = 36;
const DUST_STRIDE = 5; // x, y, vx, vy, phase

const MAX_TEXT_MEASURE_CACHE = 512;
const MAX_BUBBLE_WRAP_CACHE = 128;

// Locked 13 TownWeatherId values (inline literals per contract #89)
const TOWN_WEATHER_IDS = Object.freeze([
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
const TOWN_WEATHER_SET = new Set(TOWN_WEATHER_IDS);

const PK_STEAM = 1;
const PK_RAIN = 2;
const PK_DRIZZLE = 3;
const PK_PETAL_0 = 4;
const PK_PETAL_1 = 5;
const PK_LEAF = 6;
const PK_WIND = 7;
const PK_SNOW = 8;
const PK_MIST = 9;
const PK_FOG = 10;
const PK_SPLASH = 11;
const PK_SPARKLE = 12;
const PK_CONFETTI_0 = 20;

const MODERN_RESIDENT_META = Object.freeze({
  "resident:tavern_keeper": Object.freeze({ name: "驻店咖啡师·老麦", title: "茶水间咖啡师" }),
  "resident:guild_maid": Object.freeze({ name: "行政·星璃", title: "工作室行政" }),
  "resident:postman": Object.freeze({ name: "内勤·阿羽", title: "工作室行政内勤" }),
});

const OFFICE_FALLBACK_LINES = Object.freeze({
  greeting: Object.freeze([
    "早呀，刚磨了一壶浅烘美式，要来一杯吗？",
    "今天窗外光线挺舒服的，忙完记得歇会儿。",
    "午饭打算点什么？楼下新开了家轻食。",
  ]),
  rain: Object.freeze([
    "外面在下雨，茶水间备了热拿铁和姜茶。",
    "听着雨声写方案还挺专注的，下班记得带伞。",
  ]),
  snow: Object.freeze([
    "外面飘雪啦，屋里暖气开足了，来杯热可可吧。",
    "下雪天配热美式，看着窗外特别解压。",
  ]),
  morning_paper: Object.freeze([
    "今日工作室简报整理好了，放在任务看板旁。",
    "最新的团队周报和天气提醒都更新好啦。",
  ]),
  idle: Object.freeze([
    "昨晚回家撸猫差点睡过头，还好赶上早班地铁。",
    "下班去公园慢跑五公里，周末打算睡个懒觉。",
    "刚换了新的燕麦奶，下午拉花应该更顺滑。",
    "窗边的绿植又冒新芽了，午休顺手浇点水。",
  ]),
});

// Hoisted static render tables (zero per-frame array/object allocations!)
const DEFAULT_DESK_DECOR = Object.freeze({
  mugCol: "#ffffff",
  noteCol: "#fde68a",
  bezelNoteCol: "#fde68a",
  hasBezelNote: false,
  hasPenCup: false,
  plantKind: 0,
  sidePropKind: -1,
  hasTote: false,
  toteOnLeft: true,
  useKanban: false,
});
const DESK_CODE_LINES = Object.freeze([
  ["#60a5fa", 9], ["#34d399", 13], ["#c084fc", 7],
  ["#fbbf24", 12], ["#60a5fa", 14], ["#f472b6", 10],
]);
const DESK_CHART_BARS = Object.freeze([3, 6, 4, 8, 5]);
const DESK_KANBAN_COLS = Object.freeze([
  ["#fbbf24", "#f472b6"],
  ["#60a5fa", "#a78bfa", "#38bdf8"],
  ["#34d399", "#34d399"],
]);
const BOKEH_COLS = Object.freeze(["#fbbf24", "#38bdf8", "#f472b6"]);
const GUIDE_LINE_DASH = Object.freeze([4, 3]);
const EMPTY_LINE_DASH = Object.freeze([]);
const BUBBLE_OFFSET_X = Object.freeze([0, 0, 36, -36, 0, 56, -56]);
const BUBBLE_OFFSET_Y_MULT = Object.freeze([0, -1, 0, 0, -2, -1, -1]);
const BUBBLE_OFFSET_Y_PAD = Object.freeze([0, -8, -8, -8, -16, -8, -8]);

// Per-theme Unpacking/Stardew interior craft palette:
// guarantees clean 4-tier floor hierarchy (0 terrazzo speckles, relative luminance delta >= 0.14
// between wood floorboards and matte limestone pantry tile across all 4 themes!)
const THEME_CRAFT_PIXEL = Object.freeze({
  nordic: Object.freeze({
    woodBase: "#d8c29e",
    woodAlt: "#cfba95",
    woodHi: "#e2cea9",
    woodMid: "#d4be9a",
    woodLine: "#b79e78",
    woodGrainHi: "#e7d5b5",
    woodGrainLo: "#c3aa83",
    pantryBase: "#f4f1ea",
    pantryAlt: "#ebe6dc",
    pantryGrout: "#d3cabd",
    quartzTop: "#f7f5f0",
    quartzVein: "#e4dfd6",
    quartzEdge: "#dad3c7",
    rugBase: "#4f6d6a",
    rugInner: "#ebe4d6",
    rugOuterBorder: "#3b5351",
    rugInnerBorder: "#c87a56",
    rugStripe: "#dcd2bf",
    rugFringe: "#f6f2e8",
    meetRugBase: "#cfd5d8",
    meetRugInner: "#e7eaec",
    meetRugBorder: "#96a6b2",
    pillowC: "#e5b869",
    baseboard: "#c4ab86",
    baseboardHi: "#dbc6a4",
    sillTop: "#dfcaa6",
    sillFront: "#be9f76",
    feltMat: "#4d5563",
  }),
  kyoto: Object.freeze({
    woodBase: "#cfb68a",
    woodAlt: "#c6ac7f",
    woodHi: "#dabf96",
    woodMid: "#cbb185",
    woodLine: "#aa9066",
    woodGrainHi: "#e1caa2",
    woodGrainLo: "#b89d72",
    pantryBase: "#eff3e9",
    pantryAlt: "#e4ebdc",
    pantryGrout: "#c2cfb6",
    quartzTop: "#f4f6ef",
    quartzVein: "#dde4d6",
    quartzEdge: "#cfd8c7",
    rugBase: "#4c6852",
    rugInner: "#ece7d8",
    rugOuterBorder: "#374f3d",
    rugInnerBorder: "#c48a46",
    rugStripe: "#dcd5c1",
    rugFringe: "#f5f1e4",
    meetRugBase: "#c3cfb9",
    meetRugInner: "#dfe7d6",
    meetRugBorder: "#7d9874",
    pillowC: "#b45d48",
    baseboard: "#a6895e",
    baseboardHi: "#c7ac82",
    sillTop: "#cfb282",
    sillFront: "#a18254",
    feltMat: "#485249",
  }),
  loft: Object.freeze({
    woodBase: "#c2bab0",
    woodAlt: "#b9b1a6",
    woodHi: "#cdc5bb",
    woodMid: "#bdb5ab",
    woodLine: "#9f968b",
    woodGrainHi: "#d4cdc3",
    woodGrainLo: "#aca398",
    pantryBase: "#f0ede7",
    pantryAlt: "#e6e1d9",
    pantryGrout: "#cac3b8",
    quartzTop: "#f5f3ef",
    quartzVein: "#e0dcd5",
    quartzEdge: "#d2cdc4",
    rugBase: "#445468",
    rugInner: "#e6e0d6",
    rugOuterBorder: "#313e4e",
    rugInnerBorder: "#c47144",
    rugStripe: "#d4ccc0",
    rugFringe: "#f2eee6",
    meetRugBase: "#c2c9d2",
    meetRugInner: "#dce1e8",
    meetRugBorder: "#7a8899",
    pillowC: "#d4a65a",
    baseboard: "#8f857b",
    baseboardHi: "#b0a69c",
    sillTop: "#b8a796",
    sillFront: "#8a7968",
    feltMat: "#3c434f",
  }),
  coastal: Object.freeze({
    woodBase: "#d8c9b0",
    woodAlt: "#cfc0a6",
    woodHi: "#e2d4bc",
    woodMid: "#d4c5ab",
    woodLine: "#b7a68a",
    woodGrainHi: "#e8dcc6",
    woodGrainLo: "#c3b296",
    pantryBase: "#f5f9fc",
    pantryAlt: "#e9f1f7",
    pantryGrout: "#c4d5e3",
    quartzTop: "#f8fbfd",
    quartzVein: "#dfeaf2",
    quartzEdge: "#cddbe6",
    rugBase: "#3f6a84",
    rugInner: "#eef3f7",
    rugOuterBorder: "#2d4f64",
    rugInnerBorder: "#dc8268",
    rugStripe: "#d6e2eb",
    rugFringe: "#f7fafc",
    meetRugBase: "#c4d8e4",
    meetRugInner: "#e3eef4",
    meetRugBorder: "#749fb8",
    pillowC: "#5c9ead",
    baseboard: "#c4b49a",
    baseboardHi: "#ded0b9",
    sillTop: "#e0d3bc",
    sillFront: "#b8a68a",
    feltMat: "#485868",
  }),
});

function getThemeCraftPixel(themeId) {
  return THEME_CRAFT_PIXEL[themeId] || THEME_CRAFT_PIXEL.nordic;
}

// Pooled Y-sort entity kinds (zero closures allocated per frame!)
const RK_GLASS_NORTH = 1;
const RK_GLASS_SIDES = 2;
const RK_GLASS_SOUTH = 3;
const RK_SPRINT_BOARD = 4;
const RK_MEET_CHAIR = 5;
const RK_CONF_TABLE = 6;
const RK_DESK = 7;
const RK_DESK_CHAIR = 8;
const RK_WHITEBOARD = 9;
const RK_TROPHY_SHELF = 10;
const RK_CREDENZA = 11;
const RK_ISLAND = 12;
const RK_STOOL = 13;
const RK_BISTRO = 14;
const RK_SOFA = 15;
const RK_COFFEE_TABLE = 16;
const RK_POUF = 17;
const RK_FLOOR_LAMP = 18;
const RK_PLANT = 19;
const RK_ACTOR = 20;
const RK_EXTRA_PROP = 21;
const RK_BEDROOM_WALL_NORTH = 22;
const RK_BEDROOM_WALL_SIDES = 23;
const RK_BEDROOM_WALL_SOUTH = 24;
const RK_BED = 25;
const RK_NIGHTSTAND = 26;

const CONFETTI_COLORS = [
  "#fbbf24",
  "#f472b6",
  "#60a5fa",
  "#34d399",
  "#a78bfa",
  "#fb923c",
];

const SKIN_HEX = Object.freeze({
  fair: "#fce4d4",
  peach: "#f7dac5",
  warm: "#efc6a4",
  tan: "#d9a47c",
  deep: "#9d6847",
});

const POT_HEX = Object.freeze({
  terracotta: "#cb7b55",
  ceramic_cream: "#ece6dc",
  ceramic_sage: "#7f9d84",
  matte_stone: "#7a8596",
});

const ZONE_ACCENT_COLORS = Object.freeze({
  territory_map: "#2860e1",
  star_map: "#7c3aed",
  tavern: "#c97a3a",
  board: "#d97706",
  trophies: "#ca8a04",
  desks: "#0f766e",
  lounge: "#15803d",
  bedroom: "#8b6fa8",
});

// ============================================================================
// Pure Utility Helpers
// ============================================================================

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function lerpArr(dst, target, t) {
  for (let i = 0; i < dst.length; i++) dst[i] = lerp(dst[i], target[i], t);
}

function rgbStr(arr, alpha) {
  if (alpha === undefined) return `rgb(${arr[0] | 0},${arr[1] | 0},${arr[2] | 0})`;
  return `rgba(${arr[0] | 0},${arr[1] | 0},${arr[2] | 0},${alpha.toFixed(3)})`;
}

function hexToRgbTuple(hex) {
  if (typeof hex !== "string" || !/^#[0-9a-fA-F]{6}$/.test(hex)) return [120, 140, 180];
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function shadeHex(hex, amt) {
  const [r, g, b] = hexToRgbTuple(hex);
  const c = (v) => clamp(Math.round(v + amt), 0, 255);
  return "#" + [c(r), c(g), c(b)].map((v) => v.toString(16).padStart(2, "0")).join("");
}

function mixHex(hexA, hexB, t) {
  const [ar, ag, ab] = hexToRgbTuple(hexA);
  const [br, bg, bb] = hexToRgbTuple(hexB);
  const r = clamp(Math.round(lerp(ar, br, t)), 0, 255);
  const g = clamp(Math.round(lerp(ag, bg, t)), 0, 255);
  const b = clamp(Math.round(lerp(ab, bb, t)), 0, 255);
  return "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
}

function nowPerfMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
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

function isDocumentDarkTheme() {
  if (typeof document === "undefined") return false;
  return document.documentElement?.dataset?.theme === "ink-dark";
}

function normalizeResidentMode(mode, showFlag) {
  if (mode === "auto" || mode === "all" || mode === "off") return mode;
  if (showFlag === false) return "off";
  return "auto";
}

function computeDeskTier(citizenCount) {
  const n = Number.isFinite(Number(citizenCount)) ? Math.max(1, Math.floor(Number(citizenCount))) : 4;
  return Math.max(4, Math.min(12, Math.ceil(n / 2) * 2));
}

/**
 * Keep a crisp four-way sprite facing stable when a path is diagonal or
 * crosses a tile corner. The filtered heading and short dwell prevent a
 * one-frame left/right or up/down flip caused by floating point noise.
 */
function updateWalkingFacingPixel(actor, dx, dy, dt, isStartingWalk = false) {
  const len = Math.hypot(dx, dy);
  if (len < 1e-5) return;

  const ux = dx / len;
  const uy = dy / len;
  const cur = actor.dir || "down";
  const dot = cur === "right" ? ux : cur === "left" ? -ux : cur === "down" ? uy : -uy;
  const isReversal = !isStartingWalk && dot < PIXEL_FACING_REVERSAL_DOT;
  const prevVx = Number.isFinite(actor.smoothVx) ? actor.smoothVx : 0;
  const prevVy = Number.isFinite(actor.smoothVy) ? actor.smoothVy : 0;
  if (isStartingWalk || isReversal || (Math.abs(prevVx) < 1e-4 && Math.abs(prevVy) < 1e-4)) {
    actor.smoothVx = ux;
    actor.smoothVy = uy;
  } else {
    const alpha = 1 - Math.exp(-Math.max(dt, 0.001) * PIXEL_FACING_SMOOTH_RATE);
    actor.smoothVx = prevVx + (ux - prevVx) * alpha;
    actor.smoothVy = prevVy + (uy - prevVy) * alpha;
  }

  const svx = actor.smoothVx;
  const svy = actor.smoothVy;
  const ax = Math.abs(svx);
  const ay = Math.abs(svy);
  if (ax < 0.05 && ay < 0.05) return;

  let nextDir = cur;
  if (isStartingWalk || isReversal) {
    if (ax >= ay * 0.95) nextDir = svx >= 0 ? "right" : "left";
    else nextDir = svy >= 0 ? "down" : "up";
  } else if (cur === "left" || cur === "right") {
    if (ay > ax * PIXEL_FACING_AXIS_HYSTERESIS && ay > 0.15) {
      nextDir = svy >= 0 ? "down" : "up";
    } else if ((cur === "right" && svx < -0.22) || (cur === "left" && svx > 0.22)) {
      nextDir = svx >= 0 ? "right" : "left";
    }
  } else if (ax > ay * PIXEL_FACING_AXIS_HYSTERESIS && ax > 0.15) {
    nextDir = svx >= 0 ? "right" : "left";
  } else if ((cur === "down" && svy < -0.22) || (cur === "up" && svy > 0.22)) {
    nextDir = svy >= 0 ? "down" : "up";
  }

  if (isStartingWalk || isReversal || (nextDir !== cur && actor.dirHoldTimer <= 0)) {
    actor.dir = nextDir;
    actor.dirHoldTimer = PIXEL_FACING_MIN_DWELL_SEC;
  }
}

function stopPixelWalk(actor) {
  actor.moving = false;
  actor.running = false;
  actor.yieldUntilMs = 0;
  actor.dirHoldTimer = 0;
  actor.smoothVx = 0;
  actor.smoothVy = 0;
  actor.dir = actor.reservation?.facing || actor.dir;
}

// All routes, including paired encounters and resident patrols, start here.
export function initWalkStartStatePixel(actor) {
  const wasMoving = actor.moving;
  actor.pathIdx = 0;
  const path = actor.path;
  while (actor.pathIdx < path.length) {
    const wp = path[actor.pathIdx];
    if (Math.hypot(wp.x - actor.x, wp.y - actor.y) > 1e-5) break;
    actor.pathIdx++;
  }
  if (actor.pathIdx === path.length) {
    stopPixelWalk(actor);
    return;
  }
  actor.moving = true;
  // Keep gait and facing on a live re-route. An actor leaving a seat
  // immediately faces the first actual step, even before the next tick.
  if (!wasMoving) {
    actor.yieldUntilMs = 0;
    const wp = path[actor.pathIdx];
    updateWalkingFacingPixel(actor, wp.x - actor.x, wp.y - actor.y, 0, true);
  }
}

/**
 * Carry the unused part of each step through turns. The animation advances
 * by distance travelled, so a doorway wait holds the pose and never slides.
 * @param {Pick<ReturnType<typeof createAnchorReservationRegistry>, "touchDoorway"> | null} [anchors]
 */
export function stepActorLocomotionPixel(actor, dt, nowMs, anchors = null) {
  if (!actor.moving || dt <= 0) return false;
  actor.dirHoldTimer = Math.max(0, actor.dirHoldTimer - dt);
  if (nowMs < actor.yieldUntilMs) return false;

  const prevX = actor.x;
  const prevY = actor.y;
  const step = (actor.running ? NPC_RUN_SPEED : NPC_WALK_SPEED) * dt;
  let remaining = step;
  while (remaining > 0 && actor.pathIdx < actor.path.length) {
    const wp = actor.path[actor.pathIdx];
    const dx = wp.x - actor.x;
    const dy = wp.y - actor.y;
    const dist = Math.hypot(dx, dy);
    if (dist > remaining) {
      actor.x += (dx / dist) * remaining;
      actor.y += (dy / dist) * remaining;
      remaining = 0;
      break;
    }
    actor.x = wp.x;
    actor.y = wp.y;
    remaining -= dist;
    actor.pathIdx++;
    if (dist === 0) continue;
    const rank = anchors?.touchDoorway(actor.id, wp.tx, wp.ty, nowMs, 700);
    if (rank > 0 && !actor.running && actor.pathIdx < actor.path.length) {
      actor.yieldUntilMs = nowMs + Math.min(500, rank * 240);
      break;
    }
  }

  actor.walkCycle += (step - remaining) / PIXEL_WALK_FRAME_DISTANCE;
  if (actor.pathIdx >= actor.path.length) {
    stopPixelWalk(actor);
    return true;
  }
  updateWalkingFacingPixel(actor, actor.x - prevX, actor.y - prevY, dt);
  return false;
}

// Real-world day phase boundaries locked per contract #89:
// 05:30–08:29 dawn, 08:30–16:59 day, 17:00–19:29 dusk, 19:30–21:29 evening, 21:30–05:29 night.
function computeOfficeDayPhase(townHour) {
  const h = (((Number(townHour) || 0) % 24) + 24) % 24;
  if (h >= 5.5 && h < 8.5) return "dawn";
  if (h >= 8.5 && h < 17) return "day";
  if (h >= 17 && h < 19.5) return "dusk";
  if (h >= 19.5 && h < 21.5) return "evening";
  return "night";
}

function normalizeWeatherId(raw, fallback = "sun") {
  return typeof raw === "string" && TOWN_WEATHER_SET.has(raw) ? raw : fallback;
}

function isRainyWeather(weather) {
  return weather === "drizzle" || weather === "rain" || weather === "thunder";
}

function isExteriorWeatherParticle(kind) {
  return kind >= PK_RAIN && kind <= PK_SPARKLE;
}

function pickOfficeFallbackLine(category, seed = 0) {
  const pool = OFFICE_FALLBACK_LINES[category] || OFFICE_FALLBACK_LINES.idle;
  const idx = Math.abs(Math.floor(Number(seed) || 0)) % pool.length;
  return pool[idx];
}

function isRealTaskUrgent(data, fallbackTask = null, fallbackPriority = "autonomous") {
  const task = data?.task !== undefined ? data.task : fallbackTask;
  const priority = data?.priority ?? fallbackPriority;
  if (priority === "side_quest") return false;
  if (task && (task.needsAttention || task.status === "waiting" || task.status === "approval")) return true;
  if (priority === "task_attention") return true;
  return data?.activity === "alert_help";
}

function rectsOverlap(a, b, pad = 4) {
  return a.x < b.x + b.w + pad && a.x + a.w + pad > b.x && a.y < b.y + b.h + pad && a.y + a.h + pad > b.y;
}

function pixelPanel(ctx, x, y, w, h, ink, fill, tailX = null) {
  ctx.fillStyle = ink;
  ctx.fillRect(x + 3, y, w - 6, h + 2);
  ctx.fillRect(x, y + 3, w, h - 4);
  ctx.fillStyle = fill;
  ctx.fillRect(x + 4, y + 2, w - 8, h - 4);
  ctx.fillRect(x + 2, y + 4, w - 4, h - 8);
  if (tailX !== null) {
    const tx = clamp(Math.round(tailX), x + 9, x + w - 9);
    ctx.fillStyle = ink;
    ctx.fillRect(tx - 5, y + h, 10, 4);
    ctx.fillRect(tx - 3, y + h + 4, 6, 2);
    ctx.fillStyle = fill;
    ctx.fillRect(tx - 3, y + h - 2, 6, 4);
    ctx.fillRect(tx - 1, y + h + 2, 2, 2);
  }
}

function wrapTextLines(ctx, rawText, maxWidth, maxLines = 2, measureFn = null) {
  const text = String(rawText || "").replace(/\s+/g, " ").trim();
  if (!text) return [];
  const lines = [];
  let cur = "";
  for (const ch of text) {
    const test = cur + ch;
    const width = measureFn
      ? measureFn(ctx, test)
      : (typeof ctx.measureText === "function" ? ctx.measureText(test).width : test.length * 7);
    if (width > maxWidth && cur.length > 0) {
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

function drawStarWhiteboardNode(g, sx, sy, col, idx, nightMode, reducedMotion, simTime) {
  g.fillStyle = col;
  g.fillRect(sx - 1, sy - 1, 3, 3);
  if (nightMode || (!reducedMotion && Math.sin(simTime * 3.2 + idx * 1.4) > 0.35)) {
    g.fillStyle = "#ffffff";
    g.fillRect(sx, sy, 1, 1);
  }
}

// ============================================================================
// Offscreen Canvas & Procedural Pixel-Art Buffer (Headless-Safe!)
// ============================================================================

function createNoopCtx(w, h) {
  const data = new Uint8ClampedArray(Math.max(1, w * h * 4));
  return {
    imageSmoothingEnabled: false,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    clearRect() {},
    fillRect() {},
    strokeRect() {},
    drawImage() {},
    save() {},
    restore() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arcTo() {},
    quadraticCurveTo() {},
    arc() {},
    ellipse() {},
    rect() {},
    clip() {},
    fill() {},
    stroke() {},
    setLineDash() {},
    setTransform() {},
    translate() {},
    scale() {},
    fillText() {},
    measureText(str) { return { width: String(str || "").length * 7 }; },
    createLinearGradient() { return { addColorStop() {} }; },
    createRadialGradient() { return { addColorStop() {} }; },
    getImageData() { return { data, width: w, height: h }; },
  };
}

function makeOffscreenCanvas(w, h) {
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    return c;
  }
  if (typeof OffscreenCanvas !== "undefined") {
    return new OffscreenCanvas(w, h);
  }
  const noop = createNoopCtx(w, h);
  return {
    width: w,
    height: h,
    getContext() { return noop; },
  };
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x11223344]).buffer)[0] === 0x44;
const MAX_PACKED_COLOR_CACHE = 512;
const packedColorCache = new Map();
let outlineMarkScratch = new Uint8Array(4096);

function getOutlineMarkScratch(size) {
  if (outlineMarkScratch.length < size) {
    outlineMarkScratch = new Uint8Array(size);
  } else {
    outlineMarkScratch.fill(0, 0, size);
  }
  return outlineMarkScratch;
}

function packHexColor(col) {
  const key = typeof col === "string" ? col : "";
  const cached = packedColorCache.get(key);
  if (cached !== undefined) return cached;
  let r = 120;
  let g = 140;
  let b = 180;
  if (key.length === 7 && key.charCodeAt(0) === 35) {
    const n = parseInt(key.slice(1), 16);
    if (Number.isFinite(n)) {
      r = (n >> 16) & 255;
      g = (n >> 8) & 255;
      b = n & 255;
    }
  } else if (key.length === 4 && key.charCodeAt(0) === 35) {
    const n = parseInt(key.slice(1), 16);
    if (Number.isFinite(n)) {
      r = ((n >> 8) & 15) * 17;
      g = ((n >> 4) & 15) * 17;
      b = (n & 15) * 17;
    }
  }
  const packed = IS_LITTLE_ENDIAN
    ? ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0
    : ((r << 24) | (g << 16) | (b << 8) | 255) >>> 0;
  if (packedColorCache.size >= MAX_PACKED_COLOR_CACHE) {
    const oldest = packedColorCache.keys().next().value;
    if (oldest !== undefined) packedColorCache.delete(oldest);
  }
  packedColorCache.set(key, packed);
  return packed;
}

function releaseCanvas(c) {
  if (!c) return;
  try {
    c.width = 0;
    c.height = 0;
  } catch {
    // Ignore read-only headless mock canvases
  }
}

function createPixelBuffer(w, h, targetCanvas = null, targetCtx = null, offsetX = 0, offsetY = 0) {
  const c = targetCanvas || makeOffscreenCanvas(w, h);
  const g = targetCtx || c.getContext("2d") || createNoopCtx(w, h);
  g.imageSmoothingEnabled = false;
  const ox = offsetX | 0;
  const oy = offsetY | 0;
  const size = Math.max(0, (w | 0) * (h | 0));
  const img =
    size > 0 && typeof g.createImageData === "function" && typeof g.putImageData === "function"
      ? g.createImageData(w, h)
      : null;
  const useImageData = Boolean(
    img && img.data && img.data.length === size * 4 && (img.data.byteOffset & 3) === 0,
  );

  if (useImageData) {
    const u32 = new Uint32Array(img.data.buffer, img.data.byteOffset, size);
    let dirty = false;

    const fillBox = (x, y, rw, rh, packed) => {
      let x0 = x | 0;
      let y0 = y | 0;
      let x1 = x0 + (rw | 0);
      let y1 = y0 + (rh | 0);
      if (x1 < x0) { const t = x0; x0 = x1; x1 = t; }
      if (y1 < y0) { const t = y0; y0 = y1; y1 = t; }
      if (x0 < 0) x0 = 0;
      if (y0 < 0) y0 = 0;
      if (x1 > w) x1 = w;
      if (y1 > h) y1 = h;
      if (x0 >= x1 || y0 >= y1) return;
      for (let py = y0; py < y1; py++) {
        const row = py * w;
        for (let px = x0; px < x1; px++) u32[row + px] = packed;
      }
      dirty = true;
    };

    return {
      get canvas() {
        if (dirty) {
          g.putImageData(img, ox, oy);
          dirty = false;
        }
        return c;
      },
      ctx: g,
      w,
      h,
      px(x, y, col) {
        const ix = x | 0;
        const iy = y | 0;
        if (ix < 0 || ix >= w || iy < 0 || iy >= h) return;
        u32[iy * w + ix] = packHexColor(col);
        dirty = true;
      },
      rect(x, y, rw, rh, col) {
        fillBox(x, y, rw, rh, packHexColor(col));
      },
      roundRect(x, y, rw, rh, col) {
        x |= 0;
        y |= 0;
        rw |= 0;
        rh |= 0;
        const packed = packHexColor(col);
        if (rw <= 2 || rh <= 2) {
          fillBox(x, y, rw, rh, packed);
          return;
        }
        fillBox(x + 1, y, rw - 2, rh, packed);
        fillBox(x, y + 1, rw, rh - 2, packed);
      },
      oval(cx, cy, rx, ry, col) {
        const packed = packHexColor(col);
        const x0 = Math.max(0, Math.floor(cx - rx));
        const x1 = Math.min(w - 1, Math.ceil(cx + rx));
        const y0 = Math.max(0, Math.floor(cy - ry));
        const y1 = Math.min(h - 1, Math.ceil(cy + ry));
        for (let py = y0; py <= y1; py++) {
          const dy = (py + 0.5 - cy) / ry;
          const dy2 = dy * dy;
          if (dy2 > 1.0) continue;
          let runStart = -1;
          let runEnd = -1;
          for (let px = x0; px <= x1; px++) {
            const dx = (px + 0.5 - cx) / rx;
            if (dx * dx + dy2 <= 1.0) {
              if (runStart < 0) runStart = px;
              runEnd = px;
            } else if (runStart >= 0) {
              break;
            }
          }
          if (runStart >= 0) {
            const row = py * w;
            for (let px = runStart; px <= runEnd; px++) u32[row + px] = packed;
            dirty = true;
          }
        }
      },
      outline(inkCol = DEFAULT_INK) {
        const mark = getOutlineMarkScratch(size);
        for (let y = 0; y < h; y++) {
          const row = y * w;
          for (let x = 0; x < w; x++) {
            const idx = row + x;
            if (u32[idx] !== 0) continue;
            if (
              (x > 0 && u32[idx - 1] !== 0) ||
              (x < w - 1 && u32[idx + 1] !== 0) ||
              (y > 0 && u32[idx - w] !== 0) ||
              (y < h - 1 && u32[idx + w] !== 0)
            ) {
              mark[idx] = 1;
            }
          }
        }
        const packedInk = packHexColor(inkCol);
        for (let i = 0; i < size; i++) {
          if (mark[i]) {
            u32[i] = packedInk;
            dirty = true;
          }
        }
      },
    };
  }

  // Headless / fillRect-only fallback: pure JS alpha mask (zero getImageData!) + clipped horizontal-span fills
  const alpha = new Uint8Array(size);
  const fillClamped = (x, y, rw, rh) => {
    let x0 = x | 0;
    let y0 = y | 0;
    let x1 = x0 + (rw | 0);
    let y1 = y0 + (rh | 0);
    if (x1 < x0) { const t = x0; x0 = x1; x1 = t; }
    if (y1 < y0) { const t = y0; y0 = y1; y1 = t; }
    if (x0 < 0) x0 = 0;
    if (y0 < 0) y0 = 0;
    if (x1 > w) x1 = w;
    if (y1 > h) y1 = h;
    if (x0 >= x1 || y0 >= y1) return;
    g.fillRect(ox + x0, oy + y0, x1 - x0, y1 - y0);
    for (let py = y0; py < y1; py++) {
      const row = py * w;
      for (let px = x0; px < x1; px++) alpha[row + px] = 1;
    }
  };

  return {
    canvas: c,
    ctx: g,
    w,
    h,
    px(x, y, col) {
      const ix = x | 0;
      const iy = y | 0;
      if (ix < 0 || ix >= w || iy < 0 || iy >= h) return;
      g.fillStyle = col;
      g.fillRect(ox + ix, oy + iy, 1, 1);
      alpha[iy * w + ix] = 1;
    },
    rect(x, y, rw, rh, col) {
      g.fillStyle = col;
      fillClamped(x, y, rw, rh);
    },
    roundRect(x, y, rw, rh, col) {
      x |= 0;
      y |= 0;
      rw |= 0;
      rh |= 0;
      g.fillStyle = col;
      if (rw <= 2 || rh <= 2) {
        fillClamped(x, y, rw, rh);
        return;
      }
      fillClamped(x + 1, y, rw - 2, rh);
      fillClamped(x, y + 1, rw, rh - 2);
    },
    oval(cx, cy, rx, ry, col) {
      g.fillStyle = col;
      const x0 = Math.max(0, Math.floor(cx - rx));
      const x1 = Math.min(w - 1, Math.ceil(cx + rx));
      const y0 = Math.max(0, Math.floor(cy - ry));
      const y1 = Math.min(h - 1, Math.ceil(cy + ry));
      for (let py = y0; py <= y1; py++) {
        const dy = (py + 0.5 - cy) / ry;
        const dy2 = dy * dy;
        if (dy2 > 1.0) continue;
        let runStart = -1;
        let runEnd = -1;
        for (let px = x0; px <= x1; px++) {
          const dx = (px + 0.5 - cx) / rx;
          if (dx * dx + dy2 <= 1.0) {
            if (runStart < 0) runStart = px;
            runEnd = px;
          } else if (runStart >= 0) {
            break;
          }
        }
        if (runStart >= 0) {
          fillClamped(runStart, py, runEnd - runStart + 1, 1);
        }
      }
    },
    outline(inkCol = DEFAULT_INK) {
      if (size <= 0) return;
      const mark = getOutlineMarkScratch(size);
      for (let y = 0; y < h; y++) {
        const row = y * w;
        for (let x = 0; x < w; x++) {
          const idx = row + x;
          if (alpha[idx]) continue;
          if (
            (x > 0 && alpha[idx - 1]) ||
            (x < w - 1 && alpha[idx + 1]) ||
            (y > 0 && alpha[idx - w]) ||
            (y < h - 1 && alpha[idx + w])
          ) {
            mark[idx] = 1;
          }
        }
      }
      g.fillStyle = inkCol;
      for (let y = 0; y < h; y++) {
        const row = y * w;
        let x = 0;
        while (x < w) {
          if (!mark[row + x]) {
            x++;
            continue;
          }
          const runStart = x;
          while (x < w && mark[row + x]) {
            alpha[row + x] = 1;
            x++;
          }
          g.fillRect(ox + runStart, oy + y, x - runStart, 1);
        }
      }
    },
  };
}

// ============================================================================
// Pre-Baked Screen-Blend Emissive Glow & Vignette Stamps (ZERO Per-Frame Gradients!)
// ============================================================================

function smoothstep01(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Smooth dusk/evening/night lamp visibility gate (0 at sunny noon, ~0.54 at 17:19 cloudy,
 * ~0.85 at 18:21, 1.0 by 20:00–05:30). Combines townHour with nightTint alpha so
 * clear-sky 18:21 stays brightly lit instead of trailing behind overcast 17:19.
 */
function computeLampDarkGate(townHour, nightTintAlpha, darkTheme) {
  const h = ((townHour % 24) + 24) % 24;
  let hourGate = 0;
  if (h >= 16.5 && h < 20.0) {
    const u = smoothstep01(16.5, 19.6, h);
    hourGate = Math.pow(u, 0.36);
    if (h < 16.85) hourGate *= smoothstep01(16.5, 16.85, h);
  } else if (h >= 20.0 || h < 5.5) {
    hourGate = 1.0;
  } else if (h >= 5.5 && h < 8.0) {
    hourGate = 1.0 - smoothstep01(5.5, 7.8, h);
  }
  const tintGate = smoothstep01(0.06, 0.28, nightTintAlpha);
  let gate = Math.max(hourGate, tintGate * 0.56);
  if (hourGate > 0.05 && nightTintAlpha > 0.16) {
    gate = Math.min(1, gate + (nightTintAlpha - 0.16) * 0.45);
  }
  if (darkTheme && gate > 0.02) {
    gate = Math.min(1, gate * 1.08);
  }
  return gate;
}

function bakeGlowStamps() {
  const makeRadial = (size, stops) => {
    const c = makeOffscreenCanvas(size, size);
    const g = c.getContext("2d") || createNoopCtx(size, size);
    const half = size * 0.5;
    const grad = g.createRadialGradient(half, half, 1, half, half, half);
    for (const [offset, color] of stops) grad.addColorStop(offset, color);
    g.fillStyle = grad;
    g.fillRect(0, 0, size, size);
    return c;
  };

  // Rich golden-amber lamp / pendant pool stamp (calibrated for "screen" blend —
  // high peak alpha avoids double-attenuation with ctx.globalAlpha, low blue keeps R-B warm
  // and preserves dark ink legibility while brightening tiles without #ffffff whiteout!)
  const warm = makeRadial(64, [
    [0, "rgba(255, 172, 16, 0.86)"],
    [0.34, "rgba(255, 166, 14, 0.56)"],
    [0.68, "rgba(248, 152, 12, 0.20)"],
    [1, "rgba(242, 142, 12, 0)"],
  ]);

  // Crisp tight warm filament/bulb halo placed directly under lamp shades (32 × 32)
  const bulbCore = makeRadial(32, [
    [0, "rgba(255, 240, 184, 0.92)"],
    [0.36, "rgba(255, 214, 108, 0.58)"],
    [0.72, "rgba(255, 182, 36, 0.18)"],
    [1, "rgba(255, 174, 24, 0)"],
  ]);

  // Subtle broad warm interior amber lift pool (keeps unlit corners cozy without muddying ink)
  const warmAmbient = makeRadial(128, [
    [0, "rgba(255, 186, 36, 0.42)"],
    [0.52, "rgba(248, 172, 28, 0.16)"],
    [1, "rgba(242, 160, 22, 0)"],
  ]);

  // Cool blue live monitor / holographic map glow stamp
  const cyan = makeRadial(64, [
    [0, "rgba(102, 188, 255, 0.72)"],
    [0.48, "rgba(86, 168, 248, 0.28)"],
    [1, "rgba(80, 156, 242, 0)"],
  ]);

  // Soft violet design screen / star whiteboard glow stamp
  const violet = makeRadial(64, [
    [0, "rgba(166, 138, 255, 0.68)"],
    [0.48, "rgba(142, 110, 244, 0.25)"],
    [1, "rgba(136, 102, 238, 0)"],
  ]);

  // Tapered golden-amber brass pendant light cone stamp (64 × 80)
  const cone = makeOffscreenCanvas(64, 80);
  const cg = cone.getContext("2d") || createNoopCtx(64, 80);
  const grad = cg.createLinearGradient(32, 0, 32, 80);
  grad.addColorStop(0, "rgba(255, 198, 48, 0.82)");
  grad.addColorStop(0.36, "rgba(255, 178, 18, 0.54)");
  grad.addColorStop(0.74, "rgba(248, 160, 14, 0.20)");
  grad.addColorStop(1, "rgba(242, 148, 12, 0)");
  cg.fillStyle = grad;
  cg.beginPath();
  cg.moveTo(25, 0);
  cg.lineTo(39, 0);
  cg.lineTo(63, 80);
  cg.lineTo(1, 80);
  cg.closePath();
  cg.fill();

  // Lazy-baked translucent pastel 7-band pixel rainbow arc (420 × 60, only built on `rainbow_clear`!)
  const makeRainbowArc = () => {
    const c = makeOffscreenCanvas(420, 60);
    const rbg = c.getContext("2d") || createNoopCtx(420, 60);
    rbg.imageSmoothingEnabled = false;
    const rbColors = ["#ff9aa2", "#ffc08a", "#fff199", "#a9f0b8", "#97d8ff", "#a9bcff", "#d8b4fe"];
    for (let y = 0; y < 58; y++) {
      const vertFade = clamp((58 - y) / 26, 0, 1);
      if (vertFade <= 0.02) continue;
      const dy = (y - 60) / 53;
      const dy2 = dy * dy;
      for (let x = 0; x < 420; x += 2) {
        const dx = (x - 210) / 182;
        const r = Math.sqrt(dx * dx + dy2);
        if (r > 1.0 || r < 0.70) continue;
        const u = (1.0 - r) / 0.30;
        const band = Math.min(6, (u * 7) | 0);
        const edgeFade = u < 0.1 ? u / 0.1 : u > 0.9 ? (1 - u) / 0.1 : 1;
        rbg.globalAlpha = 0.58 * vertFade * edgeFade;
        rbg.fillStyle = rbColors[band];
        rbg.fillRect(x, y, 2, 1);
      }
    }
    rbg.globalAlpha = 1;
    return c;
  };

  // Seamlessly tileable lazy-baked horizontal mist veil stamp (288 × 60, only built on mist/fog weather!)
  const makeMistVeil = (rgbTuple, baseAlpha, bandRgbTuple) => {
    const w = 288;
    const h = 60;
    const c = makeOffscreenCanvas(w, h);
    const mg = c.getContext("2d") || createNoopCtx(w, h);
    const [r, g, b] = rgbTuple;
    const [br, bg, bb] = bandRgbTuple;
    const vGrad = mg.createLinearGradient(0, 0, 0, h);
    vGrad.addColorStop(0, `rgba(${r},${g},${b},${(baseAlpha * 0.25).toFixed(3)})`);
    vGrad.addColorStop(0.55, `rgba(${r},${g},${b},${(baseAlpha * 0.72).toFixed(3)})`);
    vGrad.addColorStop(1, `rgba(${r},${g},${b},${baseAlpha.toFixed(3)})`);
    mg.fillStyle = vGrad;
    mg.fillRect(0, 0, w, h);

    // Wrapped soft rolling mist puffs for seamless horizontal scroll
    const puffs = [
      [24, 34, 62, 16, 0.42],
      [96, 26, 74, 18, 0.36],
      [168, 40, 66, 15, 0.44],
      [238, 30, 68, 17, 0.38],
      [62, 46, 80, 14, 0.34],
      [204, 48, 76, 13, 0.35],
    ];
    for (let i = 0; i < puffs.length; i++) {
      const [px, py, rx, ry, pa] = puffs[i];
      for (const ox of [-w, 0, w]) {
        const cx = px + ox;
        if (cx + rx < 0 || cx - rx > w) continue;
        const rad = mg.createRadialGradient(cx, py, 2, cx, py, rx);
        rad.addColorStop(0, `rgba(${br},${bg},${bb},${(baseAlpha * pa).toFixed(3)})`);
        rad.addColorStop(1, `rgba(${br},${bg},${bb},0)`);
        mg.save();
        mg.translate(cx, py);
        mg.scale(1, ry / rx);
        mg.translate(-cx, -py);
        mg.fillStyle = rad;
        mg.fillRect(cx - rx, py - rx, rx * 2, rx * 2);
        mg.restore();
      }
    }
    return c;
  };

  // Lazy-baked glass partition pattern strip (256 × 12): row 0 = frosted dash band, rows 2..11 = diagonal streaks.
  // Replaces ~210 repeating per-frame fillRect calls with 2 crisp drawImage blits per horizontal glass segment!
  const makeGlassPatternStrip = () => {
    const c = makeOffscreenCanvas(256, 12);
    const gg = c.getContext("2d") || createNoopCtx(256, 12);
    gg.imageSmoothingEnabled = false;
    gg.fillStyle = "rgba(255, 255, 255, 0.20)";
    for (let fx = 0; fx < 256; fx += 5) {
      gg.fillRect(fx, 0, Math.min(3, 256 - fx), 1);
    }
    gg.fillStyle = "rgba(255, 255, 255, 0.34)";
    for (let gx = 0; gx < 256; gx += 20) {
      for (let s = 0; s < 10; s++) {
        if (gx + s < 256) gg.fillRect(gx + s, 2 + s, Math.min(2, 256 - gx - s), 1);
      }
    }
    return c;
  };

  let rainbowArc = null;
  let mistVeil = null;
  let stormMistVeil = null;
  let glassPatternStrip = null;

  // Outer studio vignette stamps (light & dark variants, zero per-frame radial gradients!)
  const makeVignette = (edgeColor) => {
    const c = makeOffscreenCanvas(128, 128);
    const vg = c.getContext("2d") || createNoopCtx(128, 128);
    const r = vg.createRadialGradient(64, 64, 28, 64, 64, 84);
    r.addColorStop(0, "rgba(0,0,0,0)");
    r.addColorStop(1, edgeColor);
    vg.fillStyle = r;
    vg.fillRect(0, 0, 128, 128);
    return c;
  };

  return {
    warm,
    bulbCore,
    warmAmbient,
    cyan,
    violet,
    cone,
    get rainbowArc() {
      if (!rainbowArc) rainbowArc = makeRainbowArc();
      return rainbowArc;
    },
    get mistVeil() {
      if (!mistVeil) mistVeil = makeMistVeil([224, 234, 244], 0.36, [242, 248, 255]);
      return mistVeil;
    },
    get stormMistVeil() {
      if (!stormMistVeil) stormMistVeil = makeMistVeil([136, 124, 168], 0.44, [182, 170, 212]);
      return stormMistVeil;
    },
    get glassPatternStrip() {
      if (!glassPatternStrip) glassPatternStrip = makeGlassPatternStrip();
      return glassPatternStrip;
    },
    vignetteLight: makeVignette("rgba(40, 32, 20, 0.08)"),
    vignetteDark: makeVignette("rgba(8, 12, 24, 0.28)"),
  };
}

// ============================================================================
// 5-Phase Real-World Lighting Presets & Continuous Hour Sampler (Contract #89)
// 05:30–08:29 dawn | 08:30–16:59 day | 17:00–19:29 dusk | 19:30–21:29 evening | 21:30–05:29 night
// ============================================================================

const LIGHTING_KEYFRAMES = [
  {
    h: 0.0,
    bgTop: [22, 28, 46], bgMid: [34, 40, 62], bgBot: [19, 24, 40],
    skyTop: [14, 24, 52], skyBot: [36, 52, 88],
    sunColor: [146, 180, 255], sunAlpha: 0.0, sunShift: 22,
    nightTint: [24, 28, 52, 0.26],
    warmLift: 0.25,
    lampGlow: 1.0, pendantGlow: 1.0, screenGlow: 0.96,
    holoBoost: 1.38, starAlpha: 0.96, cityLightAlpha: 1.0, cloudAlpha: 0.18,
  },
  {
    h: 5.2,
    bgTop: [26, 33, 54], bgMid: [42, 46, 70], bgBot: [23, 28, 46],
    skyTop: [22, 34, 66], skyBot: [64, 72, 112],
    sunColor: [204, 188, 238], sunAlpha: 0.02, sunShift: 14,
    nightTint: [28, 30, 56, 0.22],
    warmLift: 0.21,
    lampGlow: 0.92, pendantGlow: 0.94, screenGlow: 0.88,
    holoBoost: 1.28, starAlpha: 0.72, cityLightAlpha: 0.88, cloudAlpha: 0.28,
  },
  {
    h: 6.8,
    bgTop: [159, 172, 228], bgMid: [250, 206, 196], bgBot: [255, 237, 203],
    skyTop: [146, 182, 228], skyBot: [252, 210, 188],
    sunColor: [255, 226, 194], sunAlpha: 0.22, sunShift: 14,
    nightTint: [58, 38, 48, 0.07],
    warmLift: 0.09,
    lampGlow: 0.36, pendantGlow: 0.44, screenGlow: 0.32,
    holoBoost: 0.96, starAlpha: 0.12, cityLightAlpha: 0.24, cloudAlpha: 0.80,
  },
  {
    h: 8.8,
    bgTop: [125, 195, 239], bgMid: [186, 232, 244], bgBot: [255, 244, 211],
    skyTop: [152, 204, 240], skyBot: [240, 244, 236],
    sunColor: [255, 248, 220], sunAlpha: 0.25, sunShift: 18,
    nightTint: [18, 26, 48, 0.0],
    warmLift: 0.0,
    lampGlow: 0.08, pendantGlow: 0.12, screenGlow: 0.18,
    holoBoost: 0.88, starAlpha: 0.0, cityLightAlpha: 0.0, cloudAlpha: 0.86,
  },
  {
    h: 15.2,
    bgTop: [144, 196, 238], bgMid: [205, 230, 238], bgBot: [255, 224, 186],
    skyTop: [186, 210, 230], skyBot: [252, 228, 190],
    sunColor: [255, 224, 162], sunAlpha: 0.30, sunShift: 36,
    nightTint: [44, 28, 14, 0.03],
    warmLift: 0.04,
    lampGlow: 0.18, pendantGlow: 0.26, screenGlow: 0.24,
    holoBoost: 0.92, starAlpha: 0.0, cityLightAlpha: 0.08, cloudAlpha: 0.78,
  },
  {
    h: 18.2,
    bgTop: [80, 72, 140], bgMid: [175, 118, 152], bgBot: [255, 180, 125],
    skyTop: [68, 58, 108], skyBot: [244, 152, 108],
    sunColor: [255, 174, 118], sunAlpha: 0.20, sunShift: 50,
    nightTint: [38, 26, 48, 0.16],
    warmLift: 0.16,
    lampGlow: 0.82, pendantGlow: 0.90, screenGlow: 0.72,
    holoBoost: 1.18, starAlpha: 0.36, cityLightAlpha: 0.68, cloudAlpha: 0.56,
  },
  {
    h: 20.4,
    bgTop: [31, 38, 79], bgMid: [56, 68, 117], bgBot: [122, 112, 164],
    skyTop: [24, 35, 72], skyBot: [78, 70, 114],
    sunColor: [188, 172, 236], sunAlpha: 0.02, sunShift: 34,
    nightTint: [28, 28, 54, 0.22],
    warmLift: 0.22,
    lampGlow: 0.95, pendantGlow: 0.98, screenGlow: 0.88,
    holoBoost: 1.30, starAlpha: 0.76, cityLightAlpha: 0.94, cloudAlpha: 0.28,
  },
  {
    h: 21.8,
    bgTop: [22, 28, 46], bgMid: [34, 40, 62], bgBot: [19, 24, 40],
    skyTop: [14, 24, 52], skyBot: [36, 52, 88],
    sunColor: [146, 180, 255], sunAlpha: 0.0, sunShift: 22,
    nightTint: [24, 28, 52, 0.26],
    warmLift: 0.25,
    lampGlow: 1.0, pendantGlow: 1.0, screenGlow: 0.96,
    holoBoost: 1.38, starAlpha: 0.96, cityLightAlpha: 1.0, cloudAlpha: 0.18,
  },
  {
    h: 24.0,
    bgTop: [22, 28, 46], bgMid: [34, 40, 62], bgBot: [19, 24, 40],
    skyTop: [14, 24, 52], skyBot: [36, 52, 88],
    sunColor: [146, 180, 255], sunAlpha: 0.0, sunShift: 22,
    nightTint: [24, 28, 52, 0.26],
    warmLift: 0.25,
    lampGlow: 1.0, pendantGlow: 1.0, screenGlow: 0.96,
    holoBoost: 1.38, starAlpha: 0.96, cityLightAlpha: 1.0, cloudAlpha: 0.18,
  },
];

function createLightingState() {
  return {
    bgTop: [223, 236, 245],
    bgMid: [237, 233, 223],
    bgBot: [227, 219, 205],
    skyTop: [152, 204, 240],
    skyBot: [240, 244, 236],
    sunColor: [255, 248, 220],
    sunAlpha: 0.25,
    sunShift: 18,
    nightTint: [18, 26, 48, 0.0],
    warmLift: 0.0,
    lampGlow: 0.08,
    pendantGlow: 0.12,
    screenGlow: 0.18,
    holoBoost: 0.88,
    starAlpha: 0.0,
    cityLightAlpha: 0.0,
    cloudAlpha: 0.86,
  };
}

function copyLightingState(dst, src) {
  for (let i = 0; i < 3; i++) {
    dst.bgTop[i] = src.bgTop[i];
    dst.bgMid[i] = src.bgMid[i];
    dst.bgBot[i] = src.bgBot[i];
    dst.skyTop[i] = src.skyTop[i];
    dst.skyBot[i] = src.skyBot[i];
    dst.sunColor[i] = src.sunColor[i];
    dst.nightTint[i] = src.nightTint[i];
  }
  dst.nightTint[3] = src.nightTint[3];
  dst.sunAlpha = src.sunAlpha;
  dst.sunShift = src.sunShift;
  dst.warmLift = src.warmLift;
  dst.lampGlow = src.lampGlow;
  dst.pendantGlow = src.pendantGlow;
  dst.screenGlow = src.screenGlow;
  dst.holoBoost = src.holoBoost;
  dst.starAlpha = src.starAlpha;
  dst.cityLightAlpha = src.cityLightAlpha;
  dst.cloudAlpha = src.cloudAlpha;
}

function sampleTargetLighting(townHour, weather, out) {
  const hr = ((Number(townHour) || 10) % 24 + 24) % 24;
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
  const rawT = clamp((hr - a.h) / span, 0, 1);
  const t = rawT * rawT * (3 - 2 * rawT);

  for (let i = 0; i < 3; i++) {
    out.bgTop[i] = lerp(a.bgTop[i], b.bgTop[i], t);
    out.bgMid[i] = lerp(a.bgMid[i], b.bgMid[i], t);
    out.bgBot[i] = lerp(a.bgBot[i], b.bgBot[i], t);
    out.skyTop[i] = lerp(a.skyTop[i], b.skyTop[i], t);
    out.skyBot[i] = lerp(a.skyBot[i], b.skyBot[i], t);
    out.sunColor[i] = lerp(a.sunColor[i], b.sunColor[i], t);
    out.nightTint[i] = lerp(a.nightTint[i], b.nightTint[i], t);
  }
  out.nightTint[3] = lerp(a.nightTint[3], b.nightTint[3], t);
  out.sunAlpha = lerp(a.sunAlpha, b.sunAlpha, t);
  out.sunShift = lerp(a.sunShift, b.sunShift, t);
  out.warmLift = lerp(a.warmLift, b.warmLift, t);
  out.lampGlow = lerp(a.lampGlow, b.lampGlow, t);
  out.pendantGlow = lerp(a.pendantGlow, b.pendantGlow, t);
  out.screenGlow = lerp(a.screenGlow, b.screenGlow, t);
  out.holoBoost = lerp(a.holoBoost, b.holoBoost, t);
  out.starAlpha = lerp(a.starAlpha, b.starAlpha, t);
  out.cityLightAlpha = lerp(a.cityLightAlpha, b.cityLightAlpha, t);
  out.cloudAlpha = lerp(a.cloudAlpha, b.cloudAlpha, t);

  // Weather grading across all 13 locked TownWeatherIds (nightTint alpha strictly <= 0.36 for crisp readability!)
  switch (weather) {
    case "sparkle_sun":
      out.sunAlpha = Math.min(0.42, out.sunAlpha * 1.24);
      out.sunColor[0] = lerp(out.sunColor[0], 255, 0.25);
      out.sunColor[1] = lerp(out.sunColor[1], 246, 0.22);
      out.sunColor[2] = lerp(out.sunColor[2], 198, 0.22);
      out.skyTop[0] = lerp(out.skyTop[0], 132, 0.14);
      out.skyTop[1] = lerp(out.skyTop[1], 202, 0.14);
      out.skyTop[2] = lerp(out.skyTop[2], 248, 0.14);
      out.cloudAlpha *= 0.72;
      break;
    case "sun":
      // Warm clear baseline daylight
      break;
    case "partly_cloudy":
      out.sunAlpha *= 0.80;
      out.cloudAlpha = Math.min(1, Math.max(out.cloudAlpha * 1.18, 0.34));
      break;
    case "breeze":
      out.skyTop[0] = lerp(out.skyTop[0], 138, 0.16);
      out.skyTop[1] = lerp(out.skyTop[1], 204, 0.16);
      out.skyTop[2] = lerp(out.skyTop[2], 238, 0.16);
      out.cloudAlpha = Math.min(0.95, out.cloudAlpha * 1.05);
      break;
    case "cloudy":
      out.sunAlpha *= 0.26;
      out.starAlpha *= 0.25;
      out.cloudAlpha = Math.min(1, Math.max(out.cloudAlpha * 1.3, 0.52));
      out.skyTop[0] = lerp(out.skyTop[0], 132, 0.42);
      out.skyTop[1] = lerp(out.skyTop[1], 146, 0.42);
      out.skyTop[2] = lerp(out.skyTop[2], 166, 0.42);
      out.skyBot[0] = lerp(out.skyBot[0], 184, 0.34);
      out.skyBot[1] = lerp(out.skyBot[1], 194, 0.34);
      out.skyBot[2] = lerp(out.skyBot[2], 208, 0.34);
      out.nightTint[3] = Math.min(0.32, out.nightTint[3] + 0.04);
      out.warmLift = Math.min(0.34, out.warmLift + 0.06);
      out.lampGlow = Math.min(1, out.lampGlow + 0.26);
      out.pendantGlow = Math.min(1, out.pendantGlow + 0.24);
      break;
    case "overcast_mist":
      out.sunAlpha *= 0.14;
      out.starAlpha *= 0.18;
      out.cloudAlpha = Math.min(1, Math.max(out.cloudAlpha * 1.15, 0.48));
      out.skyTop[0] = lerp(out.skyTop[0], 164, 0.48);
      out.skyTop[1] = lerp(out.skyTop[1], 178, 0.48);
      out.skyTop[2] = lerp(out.skyTop[2], 194, 0.48);
      out.skyBot[0] = lerp(out.skyBot[0], 216, 0.46);
      out.skyBot[1] = lerp(out.skyBot[1], 226, 0.46);
      out.skyBot[2] = lerp(out.skyBot[2], 234, 0.46);
      out.nightTint[3] = Math.min(0.32, out.nightTint[3] + 0.04);
      out.warmLift = Math.min(0.34, out.warmLift + 0.08);
      out.lampGlow = Math.min(1, out.lampGlow + 0.30);
      out.pendantGlow = Math.min(1, out.pendantGlow + 0.28);
      break;
    case "drizzle":
      out.sunAlpha *= 0.14;
      out.starAlpha *= 0.2;
      out.cloudAlpha = Math.min(1, Math.max(out.cloudAlpha * 1.22, 0.48));
      out.skyTop[0] = lerp(out.skyTop[0], 108, 0.45);
      out.skyTop[1] = lerp(out.skyTop[1], 128, 0.45);
      out.skyTop[2] = lerp(out.skyTop[2], 154, 0.45);
      out.skyBot[0] = lerp(out.skyBot[0], 158, 0.36);
      out.skyBot[1] = lerp(out.skyBot[1], 176, 0.36);
      out.skyBot[2] = lerp(out.skyBot[2], 196, 0.36);
      out.nightTint[3] = Math.min(0.33, out.nightTint[3] + 0.05);
      out.warmLift = Math.min(0.36, out.warmLift + 0.10);
      out.lampGlow = Math.min(1, out.lampGlow + 0.34);
      out.pendantGlow = Math.min(1, out.pendantGlow + 0.32);
      break;
    case "rain":
      out.sunAlpha = 0;
      out.starAlpha *= 0.12;
      out.cloudAlpha = Math.min(1, Math.max(out.cloudAlpha * 1.2, 0.46));
      out.skyTop[0] = lerp(out.skyTop[0], 62, 0.56);
      out.skyTop[1] = lerp(out.skyTop[1], 84, 0.56);
      out.skyTop[2] = lerp(out.skyTop[2], 122, 0.56);
      out.skyBot[0] = lerp(out.skyBot[0], 108, 0.46);
      out.skyBot[1] = lerp(out.skyBot[1], 130, 0.46);
      out.skyBot[2] = lerp(out.skyBot[2], 164, 0.46);
      out.nightTint[3] = Math.min(0.34, out.nightTint[3] + 0.08);
      out.warmLift = Math.min(0.40, out.warmLift + 0.15);
      out.lampGlow = Math.min(1, out.lampGlow + 0.56);
      out.pendantGlow = Math.min(1, out.pendantGlow + 0.52);
      out.screenGlow = Math.min(1, out.screenGlow + 0.28);
      break;
    case "thunder":
      out.sunAlpha = 0;
      out.starAlpha = 0;
      out.cloudAlpha = Math.min(1, Math.max(out.cloudAlpha * 1.2, 0.52));
      out.skyTop[0] = lerp(out.skyTop[0], 44, 0.64);
      out.skyTop[1] = lerp(out.skyTop[1], 56, 0.64);
      out.skyTop[2] = lerp(out.skyTop[2], 90, 0.64);
      out.skyBot[0] = lerp(out.skyBot[0], 82, 0.54);
      out.skyBot[1] = lerp(out.skyBot[1], 98, 0.54);
      out.skyBot[2] = lerp(out.skyBot[2], 134, 0.54);
      out.nightTint[3] = Math.min(0.36, out.nightTint[3] + 0.10);
      out.warmLift = Math.min(0.42, out.warmLift + 0.18);
      out.lampGlow = Math.min(1, out.lampGlow + 0.66);
      out.pendantGlow = Math.min(1, out.pendantGlow + 0.62);
      out.screenGlow = Math.min(1, out.screenGlow + 0.34);
      break;
    case "snow":
      out.sunAlpha *= 0.18;
      out.starAlpha *= 0.35;
      out.skyTop[0] = lerp(out.skyTop[0], 172, 0.42);
      out.skyTop[1] = lerp(out.skyTop[1], 194, 0.42);
      out.skyTop[2] = lerp(out.skyTop[2], 222, 0.42);
      out.skyBot[0] = lerp(out.skyBot[0], 226, 0.42);
      out.skyBot[1] = lerp(out.skyBot[1], 236, 0.42);
      out.skyBot[2] = lerp(out.skyBot[2], 248, 0.42);
      out.nightTint[3] = Math.min(0.30, out.nightTint[3] + 0.03);
      out.warmLift = Math.min(0.42, out.warmLift + 0.16);
      out.lampGlow = Math.min(1, out.lampGlow + 0.44);
      out.pendantGlow = Math.min(1, out.pendantGlow + 0.46);
      out.screenGlow = Math.min(1, out.screenGlow + 0.16);
      break;
    case "sakura_wind":
      out.sunAlpha *= 0.96;
      out.skyBot[0] = lerp(out.skyBot[0], 254, 0.24);
      out.skyBot[1] = lerp(out.skyBot[1], 224, 0.24);
      out.skyBot[2] = lerp(out.skyBot[2], 236, 0.24);
      out.sunColor[0] = lerp(out.sunColor[0], 255, 0.2);
      out.sunColor[1] = lerp(out.sunColor[1], 234, 0.2);
      out.sunColor[2] = lerp(out.sunColor[2], 238, 0.2);
      break;
    case "rainbow_clear":
      out.sunAlpha = Math.min(0.38, out.sunAlpha * 1.12);
      out.skyTop[0] = lerp(out.skyTop[0], 124, 0.20);
      out.skyTop[1] = lerp(out.skyTop[1], 198, 0.20);
      out.skyTop[2] = lerp(out.skyTop[2], 246, 0.20);
      out.skyBot[0] = lerp(out.skyBot[0], 224, 0.20);
      out.skyBot[1] = lerp(out.skyBot[1], 246, 0.20);
      out.skyBot[2] = lerp(out.skyBot[2], 252, 0.20);
      out.cloudAlpha *= 0.80;
      break;
    case "storm_fog":
      out.sunAlpha = 0;
      out.starAlpha = 0;
      out.skyTop[0] = lerp(out.skyTop[0], 98, 0.58);
      out.skyTop[1] = lerp(out.skyTop[1], 90, 0.58);
      out.skyTop[2] = lerp(out.skyTop[2], 132, 0.58);
      out.skyBot[0] = lerp(out.skyBot[0], 144, 0.50);
      out.skyBot[1] = lerp(out.skyBot[1], 134, 0.50);
      out.skyBot[2] = lerp(out.skyBot[2], 172, 0.50);
      out.nightTint[0] = lerp(out.nightTint[0], 46, 0.45);
      out.nightTint[1] = lerp(out.nightTint[1], 36, 0.45);
      out.nightTint[2] = lerp(out.nightTint[2], 68, 0.45);
      out.nightTint[3] = Math.min(0.36, out.nightTint[3] + 0.10);
      out.warmLift = Math.min(0.38, out.warmLift + 0.14);
      out.lampGlow = Math.min(1, out.lampGlow + 0.62);
      out.pendantGlow = Math.min(1, out.pendantGlow + 0.56);
      out.screenGlow = Math.min(1, out.screenGlow + 0.26);
      break;
    default:
      break;
  }

  return out;
}

function getThemeBackdropTint(themeId) {
  if (themeId === "kyoto") return [2, 4, -4];
  if (themeId === "loft") return [-4, -3, 2];
  if (themeId === "coastal") return [-5, 2, 8];
  return [0, 0, 0];
}

// ============================================================================
// Crisp 16x16 Pixel Emote Icons & Trophy Icons
// ============================================================================

function drawPixelEmoteIcon(ctx, emote, cx, cy, scale = 1, timeMs = 0) {
  const s = Math.max(1, Math.round(scale));
  const x0 = Math.round(cx - 5 * s);
  const y0 = Math.round(cy - 5 * s);
  const px = (gx, gy, gw, gh, col) => {
    ctx.fillStyle = col;
    ctx.fillRect(x0 + gx * s, y0 + gy * s, gw * s, gh * s);
  };

  switch (emote) {
    case "heart": {
      const p = Math.sin(timeMs * 0.009) > 0.35 ? -1 : 0;
      px(1, 2 + p, 3, 2, "#ef4444");
      px(6, 2 + p, 3, 2, "#ef4444");
      px(0, 3 + p, 10, 3, "#ef4444");
      px(1, 6 + p, 8, 2, "#ef4444");
      px(3, 8 + p, 4, 1, "#dc2626");
      px(4, 9 + p, 2, 1, "#dc2626");
      px(2, 3 + p, 2, 1, "#fecaca");
      break;
    }
    case "alert": {
      const blink = Math.floor(timeMs / 260) % 2 === 0;
      const col = blink ? "#ef4444" : "#f59e0b";
      px(4, 1, 2, 5, col);
      px(4, 8, 2, 2, col);
      px(3, 2, 1, 3, "#fff7ed");
      break;
    }
    case "question": {
      px(2, 1, 6, 2, "#3b82f6");
      px(6, 3, 2, 2, "#3b82f6");
      px(4, 5, 2, 2, "#3b82f6");
      px(4, 8, 2, 2, "#3b82f6");
      break;
    }
    case "idea": {
      px(3, 1, 4, 1, "#fde047");
      px(2, 2, 6, 4, "#facc15");
      px(3, 6, 4, 2, "#f59e0b");
      px(3, 8, 4, 1, "#94a3b8");
      px(4, 9, 2, 1, "#475569");
      px(3, 2, 2, 2, "#fef9c3");
      break;
    }
    case "coffee": {
      const st = Math.floor(timeMs / 360) % 2;
      px(2 + st, 0, 1, 2, "#cbd5e1");
      px(6 - st, 0, 1, 2, "#cbd5e1");
      px(1, 3, 6, 6, "#ffffff");
      px(2, 4, 4, 2, "#784421");
      px(7, 4, 2, 4, "#cbd5e1");
      px(1, 9, 6, 1, "#475569");
      break;
    }
    case "zzz": {
      const bob = Math.floor(timeMs / 400) % 2;
      px(1, 5 - bob, 4, 1, "#60a5fa");
      px(3, 6 - bob, 1, 1, "#60a5fa");
      px(2, 7 - bob, 1, 1, "#60a5fa");
      px(1, 8 - bob, 4, 1, "#60a5fa");
      px(5, 1 + bob, 4, 1, "#93c5fd");
      px(7, 2 + bob, 1, 1, "#93c5fd");
      px(6, 3 + bob, 1, 1, "#93c5fd");
      px(5, 4 + bob, 4, 1, "#93c5fd");
      break;
    }
    case "fire": {
      const f = Math.floor(timeMs / 180) % 2;
      px(4, 1 + f, 2, 2, "#f59e0b");
      px(3, 3, 4, 3, "#f97316");
      px(2, 5, 6, 4, "#ef4444");
      px(3, 6, 4, 3, "#fde047");
      px(4, 7, 2, 2, "#fef9c3");
      break;
    }
    case "sparkle": {
      px(4, 1, 2, 8, "#fbbf24");
      px(1, 4, 8, 2, "#fbbf24");
      px(3, 3, 4, 4, "#fef9c3");
      break;
    }
    case "music": {
      px(4, 1, 5, 2, "#a855f7");
      px(4, 3, 1, 5, "#a855f7");
      px(8, 3, 1, 4, "#a855f7");
      px(2, 7, 3, 2, "#a855f7");
      px(6, 6, 3, 2, "#a855f7");
      break;
    }
    case "sweat": {
      px(4, 1, 2, 2, "#bae6fd");
      px(3, 3, 4, 4, "#38bdf8");
      px(4, 7, 2, 2, "#0284c7");
      px(4, 3, 1, 2, "#ffffff");
      break;
    }
    default: {
      px(2, 4, 2, 2, "#64748b");
      px(5, 4, 2, 2, "#64748b");
      px(8, 4, 2, 2, "#64748b");
      break;
    }
  }
}

function bakeTrophySprites(ink) {
  const icons = [
    "all_nighter_lamp",
    "bug_jar",
    "web_frame",
    "golden_scroll",
    "coffee_crown",
    "star_compass",
    "cat_plush",
    "firework_box",
  ];
  const out = {};
  for (const kind of icons) {
    const b = createPixelBuffer(12, 12);
    switch (kind) {
      case "all_nighter_lamp":
        b.rect(4, 9, 4, 2, "#c99a4a");
        b.rect(5, 5, 2, 4, "#eab354");
        b.rect(3, 2, 6, 3, "#f59e0b");
        b.rect(4, 4, 4, 2, "#fef3c7");
        break;
      case "bug_jar":
        b.rect(4, 1, 4, 2, "#92623a");
        b.roundRect(3, 3, 6, 8, "#d8f3dc");
        b.rect(4, 4, 4, 6, "#86efac");
        b.px(5, 6, "#166534");
        b.px(6, 7, "#166534");
        b.px(4, 4, "#ffffff");
        break;
      case "web_frame":
        b.rect(2, 2, 8, 8, "#334155");
        b.rect(3, 3, 6, 6, "#e0f2fe");
        b.rect(3, 3, 6, 2, "#38bdf8");
        b.rect(4, 6, 2, 2, "#818cf8");
        b.rect(7, 6, 1, 2, "#f472b6");
        break;
      case "golden_scroll":
        b.rect(2, 3, 8, 6, "#fde68a");
        b.rect(2, 2, 8, 1, "#d97706");
        b.rect(2, 9, 8, 1, "#d97706");
        b.rect(4, 5, 4, 1, "#92400e");
        b.rect(4, 7, 3, 1, "#92400e");
        b.px(6, 5, "#ef4444");
        break;
      case "coffee_crown":
        b.rect(3, 5, 5, 5, "#ffffff");
        b.rect(8, 6, 2, 3, "#cbd5e1");
        b.rect(4, 5, 3, 1, "#784421");
        b.rect(3, 2, 5, 3, "#fbbf24");
        b.px(3, 1, "#fde047");
        b.px(5, 1, "#fde047");
        b.px(7, 1, "#fde047");
        break;
      case "star_compass":
        b.oval(6, 6, 4.2, 4.2, "#eab354");
        b.oval(6, 6, 2.8, 2.8, "#1e3a5f");
        b.px(6, 4, "#fef08a");
        b.px(6, 8, "#93c5fd");
        b.px(4, 6, "#93c5fd");
        b.px(8, 6, "#fef08a");
        b.px(6, 6, "#ffffff");
        break;
      case "cat_plush":
        b.rect(3, 3, 2, 2, "#f59e0b");
        b.rect(7, 3, 2, 2, "#f59e0b");
        b.roundRect(3, 4, 6, 6, "#fb923c");
        b.rect(4, 7, 4, 3, "#ffedd5");
        b.px(4, 6, ink);
        b.px(7, 6, ink);
        b.px(5, 7, "#fb7185");
        break;
      case "firework_box":
        b.rect(3, 5, 6, 6, "#ef4444");
        b.rect(4, 6, 4, 2, "#fbbf24");
        b.px(4, 2, "#fde047");
        b.px(7, 2, "#60a5fa");
        b.px(5, 3, "#f472b6");
        b.px(6, 4, "#34d399");
        break;
    }
    b.outline(ink);
    out[kind] = b.canvas;
  }
  return out;
}

// ============================================================================
// Theme Furniture, Unpacking-Style Micro-Props & Plant Sprite Bakery
// ============================================================================

function bakeThemeSprites(theme) {
  const c = theme.colors;
  const craft = getThemeCraftPixel(theme.id);
  const ink = c.ink || DEFAULT_INK;
  const brass = c.brass || "#eab354";
  const brassHi = shadeHex(brass, 22);
  const sprites = {};

  // 1) Elastic Minimalist Pixel Desk + Under-Desk 3-Drawer Pedestal, Felt Mat,
  //    Dark Mechanical Keyboard, Monitor Bezel & Brass Lamp (48 × 36 logical px)
  // Vertical offset +10 puts desk surface at y+10, monitor at y+2, brass lamp at y+9.
  {
    const b = createPixelBuffer(48, 36);
    const oy = 10;
    const legDark = shadeHex(c.deskEdge, -30);
    // Left & right tapered wooden legs + rear stretcher bar
    b.rect(3, oy + 17, 3, 7, legDark);
    b.rect(42, oy + 17, 3, 7, legDark);
    b.rect(4, oy + 17, 1, 6, c.deskEdge);
    b.rect(43, oy + 17, 1, 6, c.deskEdge);
    b.rect(6, oy + 19, 28, 2, shadeHex(c.deskEdge, -16));
    // Slim under-desk 3-drawer pedestal tucked on right (clear of centered swivel chair & Bot!)
    const pedBody = shadeHex(c.deskTop, -14);
    const pedFace = shadeHex(c.deskTop, -4);
    const pedSeam = shadeHex(c.deskEdge, -28);
    b.rect(34, oy + 17, 9, 8, pedBody);
    b.rect(35, oy + 17, 7, 2, pedFace);
    b.rect(35, oy + 20, 7, 2, pedFace);
    b.rect(35, oy + 23, 7, 1, pedFace);
    b.rect(34, oy + 19, 9, 1, pedSeam);
    b.rect(34, oy + 22, 9, 1, pedSeam);
    // 1px brushed-brass drawer pulls
    b.rect(37, oy + 18, 3, 1, brass);
    b.rect(37, oy + 21, 3, 1, brass);
    b.rect(37, oy + 23, 3, 1, brass);
    // Solid beveled tabletop with subtle straight wood grain
    b.roundRect(2, oy + 3, 44, 12, c.deskTop);
    b.rect(3, oy + 3, 42, 2, c.deskHighlight);
    b.rect(5, oy + 6, 16, 1, c.deskHighlight);
    b.rect(25, oy + 8, 17, 1, shadeHex(c.deskTop, -10));
    b.rect(7, oy + 11, 12, 1, shadeHex(c.deskTop, -9));
    b.rect(34, oy + 12, 9, 1, c.deskHighlight);
    b.rect(2, oy + 14, 44, 4, c.deskEdge);
    b.rect(3, oy + 14, 42, 1, shadeHex(c.deskEdge, 15));
    b.rect(3, oy + 17, 42, 1, shadeHex(c.deskEdge, -14));
    b.outline(ink);
    // Contrasting felt desk mat + stitched rim highlight
    b.rect(11, oy + 9, 25, 5, craft.feltMat);
    b.rect(12, oy + 9, 23, 1, shadeHex(craft.feltMat, 14));
    // Dark mechanical keyboard with colored Esc (#f87171) & Enter (#38bdf8) accent keys!
    b.rect(14, oy + 10, 15, 3, "#262c38");
    for (let kx = 15; kx < 28; kx += 2) {
      b.px(kx, oy + 10, "#9ba4b5");
      b.px(kx, oy + 11, "#cfd5e0");
      b.px(kx, oy + 12, "#7f8899");
    }
    b.px(15, oy + 10, "#f87171"); // coral Esc key
    b.rect(26, oy + 11, 2, 1, "#38bdf8"); // sky Enter key
    b.rect(19, oy + 12, 5, 1, "#e5e9f0"); // spacebar
    // Ergonomic wireless mouse
    b.rect(31, oy + 10, 3, 3, "#f1f3f7");
    b.px(32, oy + 10, "#9aa3b2");
    b.px(31, oy + 12, "#cbd1dc");
    // Slim Brushed-Aluminum Pixel Monitor stand & bezel (centered at x=13, y=2)
    const mx = 13;
    const my = oy - 8;
    b.rect(mx + 8, my + 12, 6, 4, ink);
    b.rect(mx + 9, my + 12, 4, 3, "#c8cfd9");
    b.rect(mx + 7, my + 15, 8, 2, "#b7c0cc");
    b.rect(mx + 8, my + 15, 6, 1, "#e6ebf2");
    b.rect(mx - 1, my - 1, 24, 14, ink);
    b.rect(mx, my, 22, 12, "#2b3344");
    b.rect(mx, my, 22, 1, "#3d475c");
    b.rect(mx + 1, my + 1, 20, 10, "#182135");
    // Brass Desk Lamp aligned to desk.lampX (x=37, y=9)
    const lx = 37;
    const ly = oy - 1;
    b.rect(lx + 1, ly + 7, 6, 3, ink);
    b.rect(lx + 3, ly + 1, 2, 6, ink);
    b.rect(lx, ly - 1, 7, 4, ink);
    b.rect(lx + 2, ly + 8, 4, 1, brass);
    b.rect(lx + 4, ly + 2, 1, 5, brass);
    b.rect(lx + 1, ly, 5, 2, brass);
    b.rect(lx + 2, ly, 3, 1, brassHi);
    sprites.desk = b.canvas;
  }

  // 1b) Individualized Workstation Unpacking Micro-Props (flat canvases for auto LRU teardown!)
  // Blooming terracotta desk cactus (9 × 11)
  {
    const b = createPixelBuffer(9, 11);
    b.rect(3, 7, 3, 3, "#cb7b55");
    b.px(5, 8, "#a65f3e");
    b.rect(2, 6, 5, 1, "#de926d");
    b.rect(3, 3, 3, 3, "#5a9667");
    b.px(2, 4, "#4b8257");
    b.px(6, 4, "#6eac74");
    b.px(4, 2, "#f472b6"); // coral bloom
    b.px(4, 4, "#87c489");
    b.outline(ink);
    sprites.miniCactus = b.canvas;
  }
  // Rosette jade succulent in cream ceramic pot (9 × 11)
  {
    const b = createPixelBuffer(9, 11);
    b.rect(2, 7, 5, 3, "#ede7dc");
    b.rect(2, 7, 5, 1, "#ffffff");
    b.px(6, 8, "#cfc6b8");
    b.rect(2, 5, 5, 2, "#5b9a72");
    b.rect(3, 4, 3, 2, "#7ec091");
    b.px(4, 3, "#a8dbb2");
    b.px(2, 5, "#467d5b");
    b.px(6, 5, "#467d5b");
    b.outline(ink);
    sprites.miniSucculent = b.canvas;
  }
  // Twin ribbed saguaro cactus in sage pot (9 × 11)
  {
    const b = createPixelBuffer(9, 11);
    b.rect(2, 7, 5, 3, "#7c9b82");
    b.rect(2, 6, 5, 1, "#9bb8a0");
    b.rect(2, 3, 2, 3, "#498055");
    b.px(2, 3, "#6eab76");
    b.rect(5, 2, 2, 4, "#569162");
    b.px(5, 2, "#87c489");
    b.px(6, 1, "#fbbf24"); // tiny yellow flower tip
    b.outline(ink);
    sprites.miniTwinCactus = b.canvas;
  }
  // Tiny ceramic pen cup holding 3 colored pens (7 × 9)
  {
    const b = createPixelBuffer(7, 9);
    b.px(2, 1, "#f472b6"); b.px(2, 2, "#f472b6");
    b.px(3, 2, "#fbbf24"); b.px(3, 3, "#fbbf24");
    b.px(4, 1, "#38bdf8"); b.px(4, 2, "#38bdf8");
    b.rect(2, 4, 3, 4, "#f4efe4");
    b.px(2, 4, "#ffffff");
    b.px(4, 5, "#d6cebe");
    b.outline(ink);
    sprites.penCup = b.canvas;
  }
  // Compact angled open mini-laptop (11 × 10)
  {
    const b = createPixelBuffer(11, 10);
    b.rect(2, 1, 7, 5, "#4b5563");
    b.rect(3, 2, 5, 3, "#7dd3fc");
    b.rect(3, 2, 3, 1, "#e0f2fe");
    b.rect(1, 6, 9, 2, "#cbd5e1");
    b.rect(2, 6, 7, 1, "#94a3b8");
    b.outline(ink);
    sprites.sideLaptop = b.canvas;
  }
  // Open cream sketchbook spread + tiny stylus (11 × 10)
  {
    const b = createPixelBuffer(11, 10);
    b.rect(1, 3, 9, 5, "#faf7f0");
    b.rect(5, 3, 1, 5, "#c9c0b1");
    b.rect(2, 4, 2, 2, c.pillowA);
    b.px(3, 6, "#60a5fa");
    b.rect(7, 4, 2, 1, "#94a3b8");
    b.rect(7, 6, 2, 1, "#cbd5e1");
    b.px(8, 2, "#f59e0b"); b.px(9, 1, "#334155"); // stylus
    b.outline(ink);
    sprites.sideSketchbook = b.canvas;
  }
  // Wooden stand with over-ear headphones (10 × 11)
  {
    const b = createPixelBuffer(10, 11);
    b.rect(3, 8, 4, 1, c.tableWood);
    b.rect(4, 3, 2, 5, c.tableWoodHi);
    b.rect(2, 2, 6, 1, "#2f3645");
    b.rect(2, 3, 1, 3, "#2f3645");
    b.rect(7, 3, 1, 3, "#2f3645");
    b.rect(2, 5, 2, 2, c.pillowA);
    b.rect(6, 5, 2, 2, c.pillowA);
    b.outline(ink);
    sprites.sideHeadphones = b.canvas;
  }
  // Leaning miniature framed desk photo (9 × 10)
  {
    const b = createPixelBuffer(9, 10);
    b.rect(2, 2, 5, 6, c.tableWoodHi);
    b.rect(3, 3, 3, 4, "#bae6fd");
    b.rect(3, 5, 3, 2, "#7ab478");
    b.px(4, 3, "#fef08a");
    b.outline(ink);
    sprites.sidePhoto = b.canvas;
  }
  // Leaning canvas tote bag / compact backpack beside desk leg (10 × 12)
  {
    const b = createPixelBuffer(10, 12);
    b.rect(3, 2, 4, 2, "#d8ceb8");
    b.px(4, 3, "#efe9dc"); b.px(5, 3, "#efe9dc");
    b.roundRect(2, 4, 6, 6, "#ede6d6");
    b.rect(2, 8, 6, 2, c.pillowA);
    b.rect(3, 5, 4, 2, "#ffffff");
    b.px(4, 6, c.accent);
    b.outline(ink);
    sprites.deskTote = b.canvas;
  }

  // 2) Sleek Mid-Back Ergonomic Swivel Chair (20 × 20)
  {
    const b = createPixelBuffer(20, 20);
    b.rect(9, 14, 2, 3, "#535b6d");
    b.rect(5, 16, 10, 2, "#464d5c");
    b.px(4, 17, ink); b.px(15, 17, ink); b.px(9, 18, ink); b.px(10, 18, ink);
    b.roundRect(4, 9, 12, 5, "#e3e6ed");
    b.rect(5, 9, 10, 2, "#f5f6f9");
    b.roundRect(5, 5, 10, 6, "#f5f4f0");
    b.rect(6, 6, 8, 3, "#ffffff");
    b.rect(6, 9, 8, 2, "#dfe2ea");
    b.rect(7, 7, 6, 1, "#eceef4"); // subtle lumbar seam
    b.rect(3, 8, 2, 5, "#cdd2dc");
    b.rect(15, 8, 2, 5, "#cdd2dc");
    b.outline(ink);
    sprites.chairBack = b.canvas;
  }

  // 3) Meeting Chair (16 × 16)
  {
    const b = createPixelBuffer(16, 16);
    b.rect(4, 10, 2, 4, "#9d8364");
    b.rect(10, 10, 2, 4, "#9d8364");
    b.roundRect(3, 7, 10, 4, "#ece7dd");
    b.roundRect(3, 2, 10, 5, "#f6f3ec");
    b.rect(4, 3, 8, 2, "#ffffff");
    b.px(6, 5, "#dbd4c8"); b.px(9, 5, "#dbd4c8");
    b.outline(ink);
    sprites.meetChair = b.canvas;
  }

  // 4) Oval Conference Table with low rim micro-props (68 × 32)
  //    Center stays clean for holographic map; rim holds speakerphone puck, low succulent dish,
  //    water carafe + 2 glasses & 4 tiny open notebooks!
  {
    const b = createPixelBuffer(68, 32);
    b.rect(18, 22, 4, 7, c.tableWoodDark);
    b.rect(46, 22, 4, 7, c.tableWoodDark);
    b.rect(22, 24, 24, 3, c.deskEdge);
    b.oval(34, 17, 31, 11, c.deskEdge);
    b.oval(34, 14, 31, 11, c.deskTop);
    b.oval(34, 12, 27, 8.5, c.deskHighlight);
    b.oval(34, 14, 25, 7.5, c.deskTop);
    // Subtle wood plank seam down oval center
    b.rect(11, 14, 46, 1, shadeHex(c.deskTop, -9));
    // Central recessed projector plate + speakerphone puck w/ green LED
    b.roundRect(26, 12, 16, 4, "#4b5263");
    b.rect(28, 13, 12, 2, "#6a758c");
    b.rect(32, 12, 4, 3, "#2a303d");
    b.px(33, 13, "#4ade80");
    // 4 tiny open notebooks along oval rim (top-left, top-right, bottom-left, bottom-right)
    const nbSpots = [
      [15, 7, c.pillowA],
      [47, 7, c.accent],
      [16, 19, c.pillowB],
      [46, 19, brass],
    ];
    for (const [nx, ny, pen] of nbSpots) {
      b.rect(nx, ny, 5, 3, "#f7f4ec");
      b.rect(nx + 2, ny, 1, 3, "#c9c2b4");
      b.px(nx + 5, ny + 1, pen); // tiny pen
    }
    // Glass water carafe + 2 tiny glass cups (left mid-rim)
    b.rect(9, 12, 3, 4, "#cfe8f7");
    b.px(10, 11, "#e8f5fc");
    b.px(10, 12, "#ffffff");
    b.rect(13, 13, 2, 2, "#dceef9");
    b.rect(13, 16, 2, 2, "#dceef9");
    // Low ceramic succulent dish (right mid-rim)
    b.rect(54, 13, 5, 3, "#efeae0");
    b.rect(55, 12, 3, 2, "#5a9667");
    b.px(56, 12, "#87c489");
    b.px(55, 13, "#467a52");
    b.outline(ink);
    sprites.confTable = b.canvas;
  }

  // 5) Fluted Wood-Slat & Honed-Quartz Espresso Island Counter (96 × 28) — ZERO terrazzo speckles!
  {
    const b = createPixelBuffer(96, 28);
    const slatHi = shadeHex(c.counterFront, 14);
    const slatLo = shadeHex(c.counterFrontShade, -16);
    b.rect(2, 13, 92, 13, c.counterFront);
    // Deep crisp vertical fluted wood slats (3px repeat: hi / mid / shade)
    for (let x = 3; x < 93; x += 3) {
      b.rect(x, 13, 1, 11, slatHi);
      b.rect(x + 1, 13, 1, 11, c.counterFront);
      b.rect(x + 2, 13, 1, 11, slatLo);
    }
    // Under-counter shadow band & recessed toe-kick
    b.rect(2, 13, 92, 1, shadeHex(slatLo, -12));
    b.rect(2, 24, 92, 2, shadeHex(c.counterFrontShade, -26));
    // Crisp 1px brushed-brass footrest rail along bottom front
    b.rect(5, 24, 86, 1, brass);
    b.px(18, 24, brassHi); b.px(48, 24, brassHi); b.px(78, 24, brassHi);
    // Clean honed-quartz countertop (no speckles — only 2 delicate soft stone veins!)
    b.roundRect(1, 2, 94, 12, craft.quartzTop);
    b.rect(2, 2, 92, 2, "#ffffff");
    b.rect(14, 6, 18, 1, craft.quartzVein);
    b.rect(30, 7, 10, 1, craft.quartzVein);
    b.rect(62, 5, 16, 1, craft.quartzVein);
    b.rect(76, 6, 9, 1, craft.quartzVein);
    b.rect(2, 12, 92, 2, craft.quartzEdge);
    b.outline(ink);
    sprites.island = b.canvas;
  }

  // 5b) Countertop Coffee Bar Vignette: Gooseneck Kettle, V60 Server, Glass Pastry Cloche
  //     (golden croissant + berry donut + chocolate muffin), Napkin Holder & Mini Sign (62 × 16)
  {
    const b = createPixelBuffer(62, 16);
    // Matte-black gooseneck kettle (left)
    b.rect(2, 6, 6, 7, "#2a303c");
    b.rect(3, 7, 2, 4, "#4b5563");
    b.px(8, 9, "#2a303c"); b.px(9, 8, "#2a303c"); b.px(10, 7, "#2a303c"); // spout
    b.px(1, 8, "#2a303c"); b.px(1, 9, "#2a303c"); // handle
    b.rect(3, 5, 4, 1, "#94a3b8"); // lid + knob
    // V60 ceramic dripper perched on glass pour-over server
    b.rect(13, 8, 6, 5, "#dbeaf5");
    b.rect(14, 10, 4, 3, "#6b4027"); // brewed coffee
    b.px(14, 8, "#ffffff");
    b.rect(13, 5, 6, 2, "#f7f3eb"); // ceramic V60 cone
    b.rect(14, 7, 4, 1, "#e2dacb");
    b.px(15, 5, "#8b5a3c"); // coffee bloom
    // Glass Pastry Cloche Dome over golden croissant + berry donut + chocolate muffin!
    b.rect(22, 11, 21, 3, "#c49660"); // walnut/oak plinth
    b.rect(23, 11, 19, 1, "#dfc096");
    b.oval(32, 8, 9.5, 5, "#d8ebf7");
    b.oval(32, 8, 8, 3.8, "#eef6fc");
    // Golden croissant (left inside dome)
    b.rect(25, 9, 5, 2, "#dd9444");
    b.rect(26, 8, 3, 1, "#f4b968");
    // Berry-glazed donut (center inside dome)
    b.rect(31, 9, 4, 2, "#e0b074");
    b.rect(31, 8, 4, 2, "#f472b6");
    b.px(32, 8, "#fde68a"); b.px(33, 9, "#ffffff");
    // Chocolate muffin (right inside dome)
    b.rect(36, 9, 4, 2, "#8c6747");
    b.rect(36, 8, 4, 2, "#543625");
    b.px(37, 8, "#754c35");
    b.px(27, 5, "#ffffff"); b.px(28, 5, "#ffffff"); // dome glass glint
    b.rect(31, 2, 3, 1, brass); // finial knob
    b.px(32, 1, brassHi);
    // Compact brass/wood napkin holder between dome and sign
    b.rect(45, 7, 4, 6, "#f8f6f0");
    b.rect(45, 10, 4, 3, "#9c744c");
    b.px(46, 11, brass);
    // Mini Countertop Chalkboard Café Sign (right)
    b.rect(51, 3, 10, 11, "#9c744c");
    b.rect(52, 4, 8, 9, "#222731");
    b.rect(53, 6, 6, 1, "#fde68a");
    b.rect(53, 8, 4, 1, "#f8fafc");
    b.rect(53, 10, 5, 1, "#cbd5e1");
    b.px(58, 8, "#f472b6");
    b.outline(ink);
    sprites.counterProps = b.canvas;
  }

  // 6) Back Pantry Credenza (112 × 26): honed-quartz top, Shaker doors, coffee bean jars w/ cork lids,
  //    burr grinder, 3 colored syrup bottles, kettle, steel sink + gooseneck faucet
  {
    const b = createPixelBuffer(112, 26);
    b.rect(2, 11, 108, 13, "#f4f1ea");
    b.rect(2, 22, 108, 2, "#d8d2c6");
    // Shaker inset cabinet doors w/ 1px brass pulls
    for (let x = 4; x < 104; x += 26) {
      b.rect(x, 12, 24, 10, "#e6e0d4");
      b.rect(x + 2, 13, 20, 8, "#f5f2eb");
      b.rect(x + 19, 16, 2, 1, brass);
      b.rect(x + 25, 12, 1, 10, "#cfc8ba");
    }
    // Clean honed-quartz counter top
    b.rect(1, 6, 110, 6, craft.quartzTop);
    b.rect(2, 6, 108, 1, "#ffffff");
    b.rect(2, 11, 108, 1, craft.quartzEdge);
    // Steel sink + curved faucet
    b.rect(84, 8, 16, 3, "#cfd6df");
    b.rect(86, 9, 12, 1, "#a7b2c2");
    b.rect(91, 3, 2, 5, "#94a0b0");
    b.rect(92, 3, 3, 1, "#b8c3d1");
    // Coffee bean glass jars w/ cork lids (left)
    b.rect(6, 2, 5, 5, "#6b432a"); b.px(7, 3, "#9c6b49"); b.rect(7, 1, 3, 1, "#c79a63"); // cork
    b.rect(13, 3, 5, 4, "#8a5a3c"); b.px(14, 3, "#b5815c"); b.rect(14, 2, 3, 1, "#c79a63"); // cork
    b.rect(20, 2, 5, 5, "#7e9e82"); b.rect(21, 1, 3, 1, "#c79a63"); // matcha tin w/ cork lid
    // Burr grinder w/ clear bean hopper
    b.rect(28, 3, 6, 4, "#323948"); b.rect(29, 0, 4, 3, "#cbd5e1"); b.rect(29, 1, 4, 2, "#593825");
    // 3 colored syrup bottles w/ tiny white pump tops (vanilla amber, caramel gold, berry rose)
    b.rect(56, 2, 3, 5, "#d97706"); b.px(57, 1, "#f8fafc");
    b.rect(60, 2, 3, 5, "#eab308"); b.px(61, 1, "#f8fafc");
    b.rect(64, 2, 3, 5, "#ec4899"); b.px(65, 1, "#f8fafc");
    // Gooseneck kettle beside sink
    b.rect(72, 3, 6, 4, "#3b4252"); b.px(78, 4, "#3b4252"); b.px(79, 3, "#3b4252");
    b.px(73, 4, "#64748b");
    b.outline(ink);
    sprites.credenza = b.canvas;
  }

  // 7) La Marzocco Stainless Pixel Espresso Machine (24 × 20): portafilters, pressure dial & warming cups
  {
    const b = createPixelBuffer(24, 20);
    b.rect(3, 14, 18, 4, "#525a6a");
    b.rect(4, 15, 16, 2, "#8a94a6");
    b.roundRect(3, 3, 18, 12, "#dfe5ee");
    b.rect(4, 4, 16, 3, "#f4f7fb");
    b.rect(4, 10, 16, 4, "#2d3444");
    // Dual group heads & dark portafilter handles
    b.rect(6, 8, 4, 2, "#8a95a8"); b.rect(7, 10, 2, 2, "#1f2430");
    b.rect(14, 8, 4, 2, "#8a95a8"); b.rect(15, 10, 2, 2, "#1f2430");
    // Steam wand pixel on left
    b.px(4, 11, "#cbd5e1"); b.px(4, 12, "#cbd5e1");
    // Espresso cups pulling shots
    b.rect(6, 12, 3, 3, "#ffffff"); b.px(7, 12, "#6f472e");
    b.rect(14, 12, 3, 3, "#ffffff"); b.px(15, 12, "#6f472e");
    // Center pressure dial pixel + status LEDs
    b.rect(10, 5, 4, 3, "#ffffff");
    b.px(11, 6, "#ef4444"); b.px(12, 5, "#334155");
    b.px(6, 6, "#4ade80");
    b.px(8, 6, "#fbbf24");
    // Stacked warming cups on brass top rail
    b.rect(4, 2, 16, 1, brass);
    b.rect(5, 0, 3, 2, c.pillowA);
    b.rect(10, 0, 3, 2, "#f7f3eb");
    b.rect(15, 0, 3, 2, c.pillowB);
    b.outline(ink);
    sprites.espressoMachine = b.canvas;
  }

  // 7b) Cute A-Frame Mini Chalkboard Café Menu Easel (14 × 18)
  {
    const b = createPixelBuffer(14, 18);
    b.rect(2, 14, 2, 3, "#8a633d");
    b.rect(10, 14, 2, 3, "#8a633d");
    b.rect(2, 3, 10, 12, "#b58858");
    b.rect(3, 4, 8, 10, "#232934");
    b.rect(4, 6, 6, 1, "#fde68a"); // chalk title
    b.rect(4, 8, 4, 1, "#f8fafc"); // line 1
    b.rect(4, 10, 5, 1, "#cbd5e1"); // line 2
    b.rect(5, 12, 3, 1, "#f472b6"); // tiny saucer/cup note
    b.px(9, 8, "#fbbf24");
    b.outline(ink);
    sprites.menuEasel = b.canvas;
  }

  // 7c) Slim Dual Matte Recycling / Waste Bin (14 × 16)
  {
    const b = createPixelBuffer(14, 16);
    // Left: recycle bin (muted slate-sage)
    b.rect(2, 4, 5, 10, "#64837d");
    b.rect(2, 3, 5, 2, "#7fa099");
    b.rect(3, 5, 3, 1, "#2a3335"); // slot
    b.px(4, 8, "#d1fae5"); // tiny recycle mark
    // Right: general waste bin (matte charcoal)
    b.rect(7, 4, 5, 10, "#4b5260");
    b.rect(7, 3, 5, 2, "#636c7d");
    b.rect(8, 5, 3, 1, "#222730"); // slot
    b.px(9, 8, "#cbd5e1");
    b.rect(2, 13, 10, 1, "#333945");
    b.outline(ink);
    sprites.dualBin = b.canvas;
  }

  // 8) Wooden Bar Stool (14 × 18) with brass footrest rung
  {
    const b = createPixelBuffer(14, 18);
    b.rect(3, 7, 2, 9, "#9c7c58");
    b.rect(9, 7, 2, 9, "#9c7c58");
    b.rect(4, 13, 6, 1, brass);
    b.oval(7, 6, 5.2, 3.0, c.deskTop);
    b.oval(7, 5, 4.2, 1.9, c.deskHighlight);
    b.outline(ink);
    sprites.barStool = b.canvas;
  }

  // 9) Enriched Cozy Café Bistro Table (28 × 22): bud vase, latte, iced coffee, pastry saucer & mini laptop!
  {
    const b = createPixelBuffer(28, 22);
    b.rect(13, 12, 2, 7, "#4b5263");
    b.rect(9, 18, 10, 2, "#3a404f");
    b.oval(14, 9, 11, 6.5, c.deskEdge);
    b.oval(14, 7, 11, 6, c.deskTop);
    b.oval(14, 6, 9, 4.4, c.deskHighlight);
    // Compact open mini-laptop (left edge)
    b.rect(6, 4, 5, 3, "#3b4252");
    b.rect(7, 5, 3, 2, "#93c5fd");
    b.rect(5, 7, 6, 2, "#cbd5e1");
    // Ceramic bud vase w/ mini bloom (center-back)
    b.rect(13, 2, 3, 4, "#f7f4ec");
    b.px(14, 1, "#5b9166"); b.px(15, 1, c.pillowA); b.px(13, 1, "#fbbf24");
    // Pastry saucer w/ golden mini croissant (center-front)
    b.rect(12, 8, 5, 3, "#ffffff");
    b.rect(13, 8, 3, 2, "#d99248");
    // Latte cup & tall iced coffee w/ straw (right)
    b.rect(19, 6, 3, 3, "#ffffff"); b.px(20, 6, "#764b30");
    b.rect(17, 2, 3, 4, "#e0f2fe");
    b.rect(17, 4, 3, 2, "#8b5a3c");
    b.px(18, 1, "#34d399"); // straw
    b.outline(ink);
    sprites.bistroTable = b.canvas;
  }

  // 10) Plush Linen Sofa (64 × 28) with cushion seams, tapered wood feet,
  //     3 contrasting accent throw pillows & folded ribbed knit throw blanket over armrest!
  {
    const b = createPixelBuffer(64, 28);
    // Tapered walnut feet w/ glint
    b.rect(4, 23, 3, 3, c.tableWoodDark); b.px(4, 23, c.tableWoodHi);
    b.rect(57, 23, 3, 3, c.tableWoodDark); b.px(57, 23, c.tableWoodHi);
    b.rect(31, 23, 2, 3, c.tableWoodDark);
    // Base frame & shadow skirt
    b.rect(3, 20, 58, 4, c.sofaDeep);
    b.rect(4, 20, 56, 1, shadeHex(c.sofaDeep, -14));
    // 3 plump seat cushions with piped top highlights & seam lines
    b.roundRect(6, 11, 17, 10, c.sofaMain);
    b.roundRect(23, 11, 18, 10, c.sofaMain);
    b.roundRect(41, 11, 17, 10, c.sofaMain);
    b.rect(8, 12, 13, 1, shadeHex(c.sofaMain, 12));
    b.rect(25, 12, 14, 1, shadeHex(c.sofaMain, 12));
    b.rect(43, 12, 13, 1, shadeHex(c.sofaMain, 12));
    b.rect(7, 18, 50, 2, c.sofaShade);
    b.rect(23, 12, 1, 8, c.sofaDeep);
    b.rect(41, 12, 1, 8, c.sofaDeep);
    // Backrest with subtle vertical bolster divisions
    b.roundRect(4, 2, 56, 10, c.sofaMain);
    b.rect(6, 3, 52, 2, shadeHex(c.sofaMain, 12));
    b.rect(6, 9, 52, 3, c.sofaShade);
    b.rect(23, 3, 1, 8, c.sofaShade);
    b.rect(41, 3, 1, 8, c.sofaShade);
    // Padded armrests
    b.roundRect(2, 6, 5, 16, c.sofaShade);
    b.rect(3, 7, 3, 13, c.sofaMain);
    b.roundRect(57, 6, 5, 16, c.sofaShade);
    b.rect(58, 7, 3, 13, c.sofaMain);
    // 3 contrasting accent throw pillows (left, center-offset, right!)
    b.roundRect(8, 7, 8, 7, c.pillowA);
    b.rect(9, 8, 5, 2, shadeHex(c.pillowA, 22));
    b.px(11, 11, shadeHex(c.pillowA, -18)); // tuft dot
    b.roundRect(27, 8, 7, 6, craft.pillowC);
    b.rect(28, 9, 4, 1, shadeHex(craft.pillowC, 22));
    b.roundRect(45, 7, 8, 7, c.pillowB);
    b.rect(46, 8, 5, 2, shadeHex(c.pillowB, 20));
    b.px(48, 11, shadeHex(c.pillowB, -18));
    // Folded ribbed knit throw blanket draped over right armrest w/ cream fringe!
    const blMain = mixHex(c.pillowA, "#f4e4cc", 0.34);
    const blHi = shadeHex(blMain, 18);
    const blLo = shadeHex(blMain, -20);
    b.rect(54, 7, 8, 14, blMain);
    for (let bx = 55; bx <= 61; bx += 2) {
      b.rect(bx, 8, 1, 12, blHi);
    }
    b.rect(54, 11, 8, 1, blLo);
    b.rect(54, 15, 8, 1, blLo);
    b.rect(54, 19, 8, 1, blLo);
    for (let fx = 54; fx <= 61; fx += 2) b.px(fx, 21, "#f7f3eb");
    b.outline(ink);
    sprites.sofa = b.canvas;
  }

  // 11) Low Walnut Coffee Table Vignette (38 × 20): wooden serving tray, 2 mugs,
  //     stacked art books + open magazine spread, mini olive-sprig ceramic bud vase!
  {
    const b = createPixelBuffer(38, 20);
    b.rect(4, 13, 3, 5, c.tableWoodDark);
    b.rect(31, 13, 3, 5, c.tableWoodDark);
    b.roundRect(2, 3, 34, 10, c.tableWood);
    b.rect(3, 4, 32, 2, c.tableWoodHi);
    b.rect(2, 12, 34, 3, c.tableWoodDark);
    // Stacked colorful art books + tiny open magazine spread (left)
    b.rect(4, 5, 9, 6, "#f7f5ef");
    b.rect(5, 6, 7, 4, c.accent);
    b.rect(6, 5, 5, 3, c.pillowB);
    b.rect(12, 8, 7, 4, "#faf7f0");
    b.rect(15, 8, 1, 4, "#c9c2b2");
    b.rect(13, 9, 2, 2, c.pillowA);
    b.px(17, 9, "#64748b"); b.px(17, 11, "#94a3b8");
    // Mini olive-sprig ceramic bud vase (center-back)
    b.rect(16, 2, 3, 4, "#f1ece2");
    b.px(17, 1, "#6c8c6e"); b.px(18, 0, "#8eb092"); b.px(16, 1, "#557357");
    // Wooden serving tray holding 2 tiny mugs (right)
    b.rect(21, 5, 13, 7, "#c9a476");
    b.rect(22, 6, 11, 5, "#dfc097");
    b.rect(23, 6, 4, 4, "#ffffff"); b.rect(24, 7, 2, 1, "#7c5034"); // latte mug
    b.rect(28, 7, 4, 3, c.pillowA); b.px(29, 7, "#658f5e"); // matcha mug
    b.outline(ink);
    sprites.coffeeTable = b.canvas;
  }

  // 12) Textured Knitted Round Pouf (16 × 14) with braided stitch rows & tuft button
  {
    const b = createPixelBuffer(16, 14);
    const knitHi = shadeHex(c.sofaMain, 14);
    const knitLo = shadeHex(c.sofaShade, -14);
    b.oval(8, 8, 6, 4.2, c.sofaDeep);
    b.oval(8, 6, 6, 4.2, c.sofaMain);
    b.oval(8, 5, 4.2, 2.5, knitHi);
    for (let px = 4; px <= 12; px += 2) {
      b.px(px, 8, knitLo);
      b.px(px + 1, 9, knitHi);
      if (px >= 5 && px <= 11) b.px(px, 6, c.sofaShade);
    }
    b.rect(7, 4, 2, 2, knitLo); // center tuft button
    b.outline(ink);
    sprites.pouf = b.canvas;
  }

  // 12b) Woven Rattan Storage Basket w/ rolled cream knit blanket peeking out (13 × 14)
  {
    const b = createPixelBuffer(13, 14);
    // Rolled cream blanket puff on top
    b.oval(6, 4, 4.2, 2.4, "#f6f1e6");
    b.rect(4, 3, 4, 1, "#ffffff");
    b.px(6, 4, "#dcd2c0");
    // Woven rattan basket body
    b.rect(2, 6, 9, 6, "#c29662");
    b.rect(2, 5, 9, 1, "#d9b180");
    for (let by = 6; by < 12; by++) {
      for (let bx = 2; bx < 11; bx++) {
        if (((bx + by) & 1) === 0) b.px(bx, by, "#9e7445");
      }
    }
    b.rect(3, 11, 7, 1, "#855e34");
    b.outline(ink);
    sprites.rattanBasket = b.canvas;
  }

  // 12c) Compact Wooden Floor Magazine Rack (11 × 13)
  {
    const b = createPixelBuffer(11, 13);
    // Colorful magazine spines peeking up
    b.rect(3, 2, 2, 5, c.pillowA);
    b.rect(5, 1, 2, 6, "#f7f4ec");
    b.rect(7, 3, 2, 4, c.accent);
    // Slatted oak V-rack body & feet
    b.rect(2, 5, 7, 6, c.tableWood);
    b.rect(3, 6, 5, 1, c.tableWoodHi);
    b.rect(3, 8, 5, 1, c.tableWoodHi);
    b.rect(2, 11, 2, 1, c.tableWoodDark);
    b.rect(7, 11, 2, 1, c.tableWoodDark);
    b.outline(ink);
    sprites.magRack = b.canvas;
  }

  // 13) Curated Studio Trophy & Display Shelf (68 × 36, drawn at x-2, pt.y-20)
  //     - Top gallery ledge (y=0..7): art books, 2 tiny vases, retro camera, linen box (ZERO pedestal overlap!)
  //     - Two unobstructed trophy tiers (y=8..26): matches getTrophyPedestalPixel() pixel-exact!
  //     - Shaker lower cabinet doors w/ 1px brass knobs (y=27..33)
  //     - Trailing mini pothos cascading down outer right edge (x=62..66, y=4..20)!
  {
    const b = createPixelBuffer(68, 36);
    const ox = 2;
    const oy = 6;
    // Lower wooden legs
    b.rect(ox + 4, oy + 27, 3, 2, c.tableWoodDark);
    b.rect(ox + 57, oy + 27, 3, 2, c.tableWoodDark);
    // Outer frame & warm matte backing behind trophy rows
    b.rect(ox + 3, oy + 3, 58, 25, shadeHex(c.tableWood, 12));
    b.rect(ox + 5, oy + 5, 54, 16, mixHex(c.wallShade, "#e8dcc8", 0.45));
    // Two trophy shelf planks (exact match to old local y=13 & y=21!)
    b.rect(ox + 4, oy + 13, 56, 3, c.deskTop);
    b.rect(ox + 4, oy + 13, 56, 1, c.deskHighlight);
    b.rect(ox + 4, oy + 21, 56, 2, c.deskTop);
    b.rect(ox + 4, oy + 21, 56, 1, c.deskHighlight);
    // Subtle lower Shaker cabinet base (3 inset doors + 1px brass knobs)
    b.rect(ox + 4, oy + 23, 56, 5, "#efeae0");
    for (let dx = 0; dx < 3; dx++) {
      const sx = ox + 5 + dx * 18;
      b.rect(sx, oy + 23, 17, 4, "#dfd8ca");
      b.rect(sx + 1, oy + 24, 15, 2, "#f6f3ec");
      b.px(sx + 8, oy + 24, brass);
    }
    // Top cap plank & brass accent trim rail
    b.rect(ox + 2, oy + 2, 60, 3, c.deskTop);
    b.rect(ox + 3, oy + 2, 58, 1, c.deskHighlight);
    b.rect(ox + 5, oy + 4, 54, 1, brass);
    // Subtle vertical dividers between the 4 trophy columns
    for (let x = 18; x <= 48; x += 14) b.rect(ox + x, oy + 5, 1, 16, c.deskEdge);
    // Curated top-ledge Unpacking props (strictly y=1..7, completely clear of all 8 pedestals!)
    // Leaning color-coded art books (left)
    b.rect(ox + 6, 2, 2, 6, c.pillowA);
    b.rect(ox + 8, 3, 2, 5, "#e5b869");
    b.rect(ox + 10, 2, 2, 6, c.accent);
    b.rect(ox + 12, 4, 2, 4, "#f4f1ea");
    b.px(ox + 14, 5, c.pillowB); b.px(ox + 14, 6, c.pillowB); b.px(ox + 15, 7, c.pillowB);
    // 2 tiny ceramic vases (center-left)
    b.rect(ox + 22, 4, 3, 4, "#f4f1ea"); b.px(ox + 23, 3, "#6eac74");
    b.rect(ox + 26, 3, 3, 5, "#7fa2b4"); b.px(ox + 27, 2, "#e5edf2");
    // Retro mini camera (center-right)
    b.rect(ox + 35, 4, 6, 4, "#2f3645");
    b.rect(ox + 35, 4, 6, 1, "#cbd5e1");
    b.rect(ox + 37, 5, 2, 2, "#94a3b8");
    b.px(ox + 39, 3, "#e2e8f0");
    // Linen storage box w/ 1px brass pull (right-center)
    b.rect(ox + 45, 3, 9, 5, "#e8e1d4");
    b.rect(ox + 45, 3, 9, 1, "#f7f4ec");
    b.rect(ox + 48, 5, 3, 1, brass);
    // Potted mini pothos on outer right corner with trailing vine cascading outside shelf edge!
    b.rect(ox + 56, 4, 4, 4, "#cb7b55");
    b.rect(ox + 56, 2, 5, 3, "#4e865d");
    b.rect(ox + 58, 1, 3, 2, "#78b57d");
    // Cascading trailing vine along outer right edge (local x = 62..65, clear of trophies!)
    b.rect(62, 4, 2, 5, "#4e865d");
    b.px(64, 7, "#6eac74"); b.px(63, 9, "#78b57d");
    b.rect(63, 10, 2, 4, "#3e704c");
    b.px(64, 13, "#6eac74"); b.px(62, 14, "#4e865d");
    b.rect(63, 15, 2, 3, "#6eac74");
    b.px(64, 18, "#87c489");
    b.outline(ink);
    sprites.trophyShelf = b.canvas;
  }

  // 13b) Clear-Corner Wooden Coat Rack w/ Cap + Glazed Ceramic Umbrella Stand (14 × 30)
  {
    const b = createPixelBuffer(14, 30);
    // Tripod wooden base & slender central pole
    b.rect(3, 26, 7, 2, c.tableWoodDark);
    b.rect(5, 6, 2, 21, c.tableWood);
    b.rect(5, 6, 1, 20, c.tableWoodHi);
    // Brass hooks near top
    b.rect(3, 8, 2, 1, brass);
    b.rect(7, 9, 2, 1, brass);
    // Hanging cap & draped scarf
    b.rect(4, 3, 4, 3, c.pillowA);
    b.rect(3, 5, 6, 1, shadeHex(c.pillowA, -18));
    b.rect(7, 9, 3, 7, c.pillowB);
    b.px(8, 16, "#f7f4ec");
    // Glazed ceramic umbrella stand beside base w/ 2 tiny umbrella handles
    b.rect(8, 19, 4, 8, "#7b98a8");
    b.rect(8, 19, 4, 1, "#a7c1cf");
    b.px(9, 16, "#d97706"); b.px(9, 17, "#d97706"); b.px(9, 18, "#334155");
    b.px(11, 17, "#e11d48"); b.px(11, 18, "#475569");
    b.outline(ink);
    sprites.coatRack = b.canvas;
  }

  // 14) Arched Brass Floor Lamp (16 × 32)
  {
    const b = createPixelBuffer(16, 32);
    b.oval(6, 29, 4, 2, "#3a404f");
    b.px(5, 28, "#64748b");
    b.rect(5, 8, 2, 21, brass);
    b.rect(5, 8, 1, 20, brassHi);
    b.rect(6, 6, 4, 2, brass);
    b.rect(9, 7, 2, 3, brass);
    b.roundRect(7, 9, 7, 5, "#f7ebd0");
    b.rect(8, 10, 5, 2, "#ffffff");
    b.px(10, 12, "#e6d4ae");
    b.outline(ink);
    sprites.floorLamp = b.canvas;
  }

  // 15) 4 Potted Pixel Plant Species × 4 Differentiated Pot Styles × 3 Sway Frames (-1, 0, +1)
  //     STRICT INVARIANT: Pot (y=21..33, all 26 cols) & lower stem (y=19..20) are 100% bit-exact
  //     identical across dx = -1, 0, +1 while only upper foliage sways!
  sprites.plants = {};
  sprites.getPlantFrames = (kind, pot) => {
    const valid =
      (kind === "monstera" || kind === "fiddle" || kind === "olive" || kind === "bamboo") &&
      Object.prototype.hasOwnProperty.call(POT_HEX, pot);
    const safeKind = valid ? kind : "monstera";
    const safePot = valid ? pot : "terracotta";
    let byPot = sprites.plants[safeKind];
    if (!byPot) {
      byPot = {};
      sprites.plants[safeKind] = byPot;
    }
    let frames = byPot[safePot];
    if (!frames) {
      const potCol = POT_HEX[safePot];
      const potShade = shadeHex(potCol, -24);
      const potHi = shadeHex(potCol, 16);
      const ox = 1;
      frames = [-1, 0, 1].map((dx) => {
        const b = createPixelBuffer(26, 34);
        // Fixed differentiated pot & soil (y=21..32, IDENTICAL across all 3 sway frames!)
        if (safePot === "terracotta") {
          // Ribbed terracotta planter with wide rim & bottom drip saucer
          b.rect(ox + 7, 23, 10, 7, potCol);
          b.rect(ox + 6, 21, 12, 3, potHi);
          b.rect(ox + 13, 24, 4, 6, potShade);
          // Subtle vertical fluted ribs
          b.rect(ox + 9, 24, 1, 5, potHi);
          b.rect(ox + 12, 24, 1, 5, potShade);
          b.rect(ox + 15, 24, 1, 5, shadeHex(potShade, -10));
          // Terracotta drip saucer
          b.rect(ox + 6, 30, 12, 2, potShade);
          b.rect(ox + 7, 30, 7, 1, potCol);
        } else if (safePot === "ceramic_cream") {
          // Smooth matte cream ceramic pot seated in a tiny footed walnut cross-stand!
          b.rect(ox + 7, 22, 10, 7, "#efeae0");
          b.rect(ox + 7, 22, 3, 7, "#ffffff");
          b.rect(ox + 14, 22, 3, 7, "#d3cbbe");
          b.rect(ox + 6, 21, 12, 2, "#f8f5ef");
          // Walnut stand ring + slender legs
          b.rect(ox + 6, 27, 12, 1, "#6f4e34");
          b.rect(ox + 7, 28, 2, 4, "#593d27");
          b.rect(ox + 15, 28, 2, 4, "#593d27");
          b.rect(ox + 9, 30, 6, 1, "#7d593c");
        } else if (safePot === "ceramic_sage") {
          // Woven seagrass belly basket with warm oat upper band & diagonal weave!
          b.rect(ox + 7, 22, 10, 9, "#c49c6a");
          b.rect(ox + 6, 24, 12, 5, "#c49c6a");
          b.rect(ox + 6, 21, 12, 2, "#e5d5b7"); // folded oat rim
          for (let py = 23; py <= 30; py++) {
            for (let px = ox + 7; px < ox + 17; px++) {
              if (((px + py) & 1) === 0) b.px(px, py, "#9e7748");
              else if (px < ox + 10) b.px(px, py, "#d8b484");
            }
          }
          b.rect(ox + 7, 29, 10, 2, "#6a8870"); // dipped sage-green base stripe
        } else {
          // Glazed slate planter with double horizontal rim band & glossy specular streak
          b.rect(ox + 7, 23, 10, 8, "#5d6b7c");
          b.rect(ox + 6, 21, 12, 2, "#7c8ca0");
          b.rect(ox + 7, 24, 10, 1, "#8ea0b5");
          b.rect(ox + 13, 24, 4, 7, "#445060");
          b.rect(ox + 8, 25, 1, 5, "#9fb2c7"); // glaze specular glint
        }
        b.rect(ox + 8, 22, 8, 1, "#5c4a3a"); // dark potting soil

        if (safeKind === "fiddle") {
          b.rect(ox + 11, 16, 2, 6, "#755942");
          b.rect(ox + 11 + dx, 10, 2, 7, "#755942");
          const leaves = [
            [7, 13, 4.8, 3.6, "#315e40"], [16, 13, 4.8, 3.6, "#315e40"],
            [11, 8, 6, 4.6, "#467f55"], [6, 9, 4, 3, "#569364"],
            [17, 9, 4, 3, "#569364"], [12, 5, 5, 3.6, "#6eac74"],
            [8, 12, 3, 2, "#5f9d6c"], [15, 12, 3, 2, "#4e885d"],
            [9, 10, 2.6, 1.8, "#7cb980"], [14, 7, 3, 2, "#8ecb8f"],
          ];
          for (const [lx, ly, rx, ry, col] of leaves) b.oval(ox + lx + dx, ly, rx, ry, col);
          // Crisp 1px pale leaf veins
          b.px(ox + 7 + dx, 13, "#9dd69c");
          b.px(ox + 16 + dx, 13, "#9dd69c");
          b.px(ox + 12 + dx, 5, "#b3e4b0");
        } else if (safeKind === "monstera") {
          b.rect(ox + 11, 17, 2, 5, "#447350");
          b.rect(ox + 11 + dx, 13, 2, 5, "#447350");
          // Lower ovals stay strictly <= y=18 so outline stays <= y=19 and y=21..33 is 100% locked!
          b.oval(ox + 7 + dx, 15, 4.6, 3.2, "#326142");
          b.oval(ox + 17 + dx, 15, 4.6, 3.2, "#326142");
          b.oval(ox + 12 + dx, 11, 6, 4.5, "#4b845a");
          b.oval(ox + 8 + dx, 10, 4, 3, "#5e9c6a");
          b.oval(ox + 16 + dx, 10, 4, 3, "#5e9c6a");
          b.oval(ox + 12 + dx, 7, 4.5, 3, "#74b279");
          b.oval(ox + 11 + dx, 6, 2.4, 1.5, "#92ce94");
          // Signature monstera leaf fenestration slits
          b.px(ox + 6 + dx, 14, "#244731"); b.px(ox + 8 + dx, 15, "#244731");
          b.px(ox + 16 + dx, 14, "#244731"); b.px(ox + 18 + dx, 15, "#244731");
          b.px(ox + 10 + dx, 10, "#336041"); b.px(ox + 14 + dx, 10, "#336041");
        } else if (safeKind === "olive") {
          b.rect(ox + 11, 16, 2, 6, "#856a50");
          b.rect(ox + 11 + dx, 11, 2, 6, "#856a50");
          b.rect(ox + 9 + dx, 13, 2, 1, "#856a50");
          b.rect(ox + 13 + dx, 12, 2, 1, "#856a50");
          const foliage = [
            [8, 12, 4.2, 3, "#516e57"], [15, 12, 4.2, 3, "#516e57"],
            [12, 8, 5.2, 4, "#6f9274"], [7, 8, 3.2, 2.2, "#87aa8c"],
            [16, 8, 3.2, 2.2, "#87aa8c"], [12, 5, 4.2, 2.6, "#a4c6a6"],
            [10, 7, 2, 1.4, "#bfd9bf"],
          ];
          for (const [lx, ly, rx, ry, col] of foliage) b.oval(ox + lx + dx, ly, rx, ry, col);
          // Tiny silvery-dark olive accents
          b.px(ox + 9 + dx, 11, "#3f5242"); b.px(ox + 15 + dx, 9, "#3f5242");
        } else {
          const splitY = 15;
          const stalks = [
            [8, 9, 2, 13, "#498052"],
            [11, 5, 2, 17, "#629c66"],
            [14, 8, 2, 14, "#498052"],
          ];
          for (const [sx, sy, sw, , col] of stalks) {
            b.rect(ox + sx, splitY, sw, 22 - splitY, col);
            b.rect(ox + sx + dx, sy, sw, splitY - sy + 1, col);
            for (let ny = sy + 3; ny < 21; ny += 4) {
              b.rect(ox + sx + (ny < splitY ? dx : 0), ny, sw, 1, "#b2d892");
            }
          }
          b.rect(ox + 5 + dx, 11, 4, 2, "#7ab478"); b.px(ox + 5 + dx, 11, "#9bd496");
          b.rect(ox + 15 + dx, 10, 4, 2, "#7ab478"); b.px(ox + 18 + dx, 10, "#9bd496");
          b.rect(ox + 9 + dx, 4, 6, 2, "#8fc989"); b.rect(ox + 10 + dx, 3, 4, 1, "#b0e2a8");
          b.rect(ox + 6 + dx, 7, 4, 2, "#639f67");
          b.rect(ox + 14 + dx, 6, 4, 2, "#5b9660");
        }
        b.outline(ink);
        return b.canvas;
      });
      byPot[safePot] = frames;
    }
    return frames;
  };

  // 16) All 8 Crisp Pixel Trophy Icons
  sprites.trophies = bakeTrophySprites(ink);

  // 17) Cozy Partitioned Bedroom Sprites (flat canvases -> 100% auto-released by releaseThemeSprites!)
  //     4 blanket colorways × (facing="right" & facing="left") + separate tucked-blanket overlay strips
  //     (drawn OVER sleeping Bot's torso/legs!) + cute pixel slippers + nightstand w/ clock & lamp.
  {
    const bedPal = OFFICE_BEDROOM_PALETTES[theme.id] || OFFICE_BEDROOM_PALETTES.nordic;
    const wood = bedPal.bedWood || c.tableWood;
    const woodHi = shadeHex(wood, 20);
    const woodLo = shadeHex(wood, -24);
    const woodDeep = shadeHex(wood, -36);
    const matt = bedPal.mattress || "#faf6ef";
    const mattLo = shadeHex(matt, -14);
    const pil = bedPal.pillow || "#fffdf9";
    const pilLo = shadeHex(pil, -16);
    const sheetCuff = shadeHex(matt, 4);
    const sheetLine = shadeHex(matt, -20);
    const blankets = Array.isArray(bedPal.blankets) && bedPal.blankets.length
      ? bedPal.blankets
      : ["#8ea9bd", "#c98b70", "#8cab8e", "#bfa38a"];

    const bakeBedBase = (faceRight, blankHex) => {
      const b = createPixelBuffer(34, 22);
      const bHi = shadeHex(blankHex, 18);
      const bLo = shadeHex(blankHex, -20);
      const bDeep = shadeHex(blankHex, -32);
      // Tapered wooden corner feet
      b.rect(2, 19, 3, 2, woodDeep);
      b.rect(29, 19, 3, 2, woodDeep);
      // Lower wooden bed-rail side apron
      b.rect(2, 16, 30, 3, woodLo);
      b.rect(3, 16, 28, 1, wood);
      // Crisp full mattress base
      b.roundRect(2, 5, 30, 12, matt);
      b.rect(3, 15, 28, 2, mattLo);

      if (faceRight) {
        // Slatted wooden headboard (west) & low footboard (east)
        b.roundRect(1, 2, 5, 16, wood);
        b.rect(2, 2, 3, 2, woodHi);
        b.rect(2, 5, 1, 10, woodHi);
        b.rect(4, 5, 1, 10, woodLo);
        b.rect(29, 6, 4, 12, wood);
        b.rect(30, 6, 2, 2, woodHi);
        b.rect(31, 9, 1, 8, woodLo);
        // Plump beveled pillow resting against west headboard
        b.roundRect(6, 6, 7, 9, pil);
        b.rect(7, 7, 4, 2, "#ffffff");
        b.rect(6, 13, 7, 2, pilLo);
        b.px(9, 10, pilLo);
        // Crisp folded cream top-sheet cuff
        b.rect(13, 5, 3, 11, sheetCuff);
        b.rect(15, 5, 1, 11, sheetLine);
        // Colorful quilted theme duvet covering east side
        b.rect(16, 5, 14, 12, blankHex);
        b.rect(16, 5, 14, 2, bHi);
        b.rect(16, 14, 14, 3, bLo);
        b.rect(16, 16, 14, 1, bDeep);
        // Subtle stitched quilt fold lines
        b.rect(19, 8, 9, 1, bHi);
        b.rect(18, 11, 10, 1, bLo);
        b.px(22, 9, bLo); b.px(26, 9, bLo);
      } else {
        // Slatted wooden headboard (east) & low footboard (west)
        b.roundRect(28, 2, 5, 16, wood);
        b.rect(29, 2, 3, 2, woodHi);
        b.rect(30, 5, 1, 10, woodHi);
        b.rect(28, 5, 1, 10, woodLo);
        b.rect(1, 6, 4, 12, wood);
        b.rect(2, 6, 2, 2, woodHi);
        b.rect(2, 9, 1, 8, woodLo);
        // Plump beveled pillow resting against east headboard
        b.roundRect(21, 6, 7, 9, pil);
        b.rect(23, 7, 4, 2, "#ffffff");
        b.rect(21, 13, 7, 2, pilLo);
        b.px(24, 10, pilLo);
        // Crisp folded cream top-sheet cuff
        b.rect(18, 5, 3, 11, sheetCuff);
        b.rect(18, 5, 1, 11, sheetLine);
        // Colorful quilted theme duvet covering west side
        b.rect(4, 5, 14, 12, blankHex);
        b.rect(4, 5, 14, 2, bHi);
        b.rect(4, 14, 14, 3, bLo);
        b.rect(4, 16, 14, 1, bDeep);
        b.rect(6, 8, 9, 1, bHi);
        b.rect(6, 11, 10, 1, bLo);
        b.px(8, 9, bLo); b.px(12, 9, bLo);
      }
      b.outline(ink);
      return b.canvas;
    };

    // Separate puffy tucked-blanket overlay strip (22 × 16) drawn OVER sleeping Bot's torso & legs!
    const bakeBedOverlay = (faceRight, blankHex) => {
      const b = createPixelBuffer(22, 16);
      const bHi = shadeHex(blankHex, 22);
      const bLo = shadeHex(blankHex, -20);
      const bDeep = shadeHex(blankHex, -32);
      if (faceRight) {
        // Slightly raised puffy dome over torso + crisp folded cream cuff on left (under chin!)
        b.roundRect(2, 2, 3, 11, sheetCuff);
        b.rect(2, 2, 2, 2, "#ffffff");
        b.rect(4, 2, 1, 11, sheetLine);
        b.roundRect(5, 1, 14, 13, blankHex);
        b.rect(6, 2, 12, 3, bHi);
        b.rect(7, 5, 10, 1, shadeHex(bHi, 10)); // cozy quilt crest
        b.rect(5, 11, 14, 3, bLo);
        b.rect(5, 13, 14, 1, bDeep);
        b.rect(8, 7, 8, 1, bLo);
        b.px(10, 9, bHi); b.px(14, 9, bHi);
        // Right wooden footboard cap peeking cleanly over blanket foot
        b.rect(18, 3, 3, 11, wood);
        b.rect(19, 3, 1, 2, woodHi);
      } else {
        // Left wooden footboard cap + puffy quilt + folded cream cuff on right (under chin!)
        b.roundRect(17, 2, 3, 11, sheetCuff);
        b.rect(18, 2, 2, 2, "#ffffff");
        b.rect(17, 2, 1, 11, sheetLine);
        b.roundRect(3, 1, 14, 13, blankHex);
        b.rect(4, 2, 12, 3, bHi);
        b.rect(5, 5, 10, 1, shadeHex(bHi, 10));
        b.rect(3, 11, 14, 3, bLo);
        b.rect(3, 13, 14, 1, bDeep);
        b.rect(6, 7, 8, 1, bLo);
        b.px(8, 9, bHi); b.px(12, 9, bHi);
        b.rect(1, 3, 3, 11, wood);
        b.rect(2, 3, 1, 2, woodHi);
      }
      b.outline(ink);
      return b.canvas;
    };

    for (let ci = 0; ci < 4; ci++) {
      const blankHex = blankets[ci % blankets.length];
      sprites[`bedR_${ci}`] = bakeBedBase(true, blankHex);
      sprites[`bedL_${ci}`] = bakeBedBase(false, blankHex);
      sprites[`bedOverlayR_${ci}`] = bakeBedOverlay(true, blankHex);
      sprites[`bedOverlayL_${ci}`] = bakeBedOverlay(false, blankHex);
    }

    // Tiny cute bedroom slippers pair (9 × 6)
    {
      const b = createPixelBuffer(9, 6);
      const slipCol = mixHex(c.pillowA, "#f6f1e6", 0.52);
      const slipHi = shadeHex(slipCol, 16);
      b.rect(1, 1, 3, 4, slipCol); b.px(2, 1, slipHi); b.px(2, 3, "#d8cfc0");
      b.rect(5, 1, 3, 4, slipCol); b.px(6, 1, slipHi); b.px(6, 3, "#d8cfc0");
      b.outline(ink);
      sprites.bedSlippers = b.canvas;
    }

    // Cozy Nightstand w/ recessed drawer, brass knob, lower book cubby, mini alarm clock & bedside lamp (16 × 20)
    {
      const b = createPixelBuffer(16, 20);
      // Tapered wood legs
      b.rect(2, 16, 2, 3, woodDeep);
      b.rect(12, 16, 2, 3, woodDeep);
      // Cabinet body & lower open cubby holding a tiny book
      b.rect(2, 9, 12, 8, wood);
      b.rect(3, 10, 10, 3, woodHi); // upper drawer front
      b.rect(7, 11, 2, 1, brass); // 1px brass pull knob
      b.rect(3, 13, 10, 1, woodDeep);
      b.rect(3, 14, 10, 2, woodLo); // open cubby recess
      b.rect(4, 14, 5, 2, blankets[0]); b.px(5, 14, "#f8fafc"); // tiny bedtime book
      // Beveled wood top surface
      b.rect(1, 7, 14, 3, woodHi);
      b.rect(2, 7, 12, 1, shadeHex(woodHi, 14));
      b.rect(2, 9, 12, 1, woodLo);
      // Miniature brass bedside lamp (left-center)
      b.rect(4, 6, 4, 1, brass);
      b.rect(5, 4, 2, 2, brass);
      b.roundRect(3, 1, 6, 4, "#f7ebd0");
      b.rect(4, 1, 4, 2, "#ffffff");
      b.px(6, 3, "#e3cfa6");
      // Tiny vintage twin-bell alarm clock (right)
      b.rect(10, 4, 4, 3, "#e2e8f0");
      b.rect(11, 5, 2, 1, "#ffffff");
      b.px(10, 3, brass); b.px(13, 3, brass);
      b.outline(ink);
      sprites.nightstand = b.canvas;
    }
  }

  return sprites;
}

// ============================================================================
// Offscreen Static Room, Window Frame & Stepped Floor Sunbeam Caches
// ============================================================================

function bakeRoomBaseCache(rctx, layout) {
  const c = layout.theme.colors;
  const craft = getThemeCraftPixel(layout.themeId);
  const ink = c.ink || DEFAULT_INK;
  const brass = c.brass || "#d9ae62";
  const floorTones = [
    craft.woodBase,
    craft.woodAlt,
    craft.woodHi,
    craft.woodMid,
  ];

  rctx.clearRect(0, 0, WORLD_W, WORLD_H);

  const isAnnex = Boolean(layout.bedroom?.isAnnex);
  const mainW = layout.mainWidth || MAIN_W; // 608
  const rx0 = ROOM_LEFT;
  const ry0 = ROOM_TOP;
  const rw = mainW - 12; // 596 -> x = 6..602
  const rh = ROOM_BOTTOM - ROOM_TOP - 16; // y = 10..352, plus the front plinth
  const annexBr = isAnnex ? layout.bedroom : null;
  const ax0 = annexBr ? (annexBr.gx * TILE) | 0 : 0; // 592
  const ax1 = annexBr ? Math.min(WORLD_W - 6, (annexBr.gx + annexBr.gw) * TILE - 6) : 0; // 730
  const ay1 = annexBr ? ((annexBr.gy + annexBr.gh) * TILE) | 0 : 0; // 208

  // Outer floating architectural drop-shadow beneath main studio plinth
  rctx.fillStyle = "rgba(26, 30, 44, 0.14)";
  rctx.fillRect(10, 368, mainW - 20, 10);
  rctx.fillStyle = "rgba(26, 30, 44, 0.08)";
  rctx.fillRect(14, 378, mainW - 28, 4);

  // The planted roof below the bedroom is scenery, outside the navigation grid.
  if (annexBr) {
    const apx0 = rx0 + rw - 2; // 600 (tucks cleanly behind main right wall corner)
    const apw = ax1 - apx0;
    paintRoofGarden(rctx, rx0 + rw, ay1 + 14, ax1, ROOM_BOTTOM, c, ink);
    rctx.fillStyle = c.plinthFront;
    rctx.fillRect(apx0, ay1, apw, 13);
    rctx.fillStyle = c.plinthDeep;
    rctx.fillRect(apx0, ay1 + 9, apw, 4);
    rctx.fillStyle = c.plinthTop;
    rctx.fillRect(apx0, ay1 - 2, apw, 4);
  }

  // Main south bevel cutaway plinth
  rctx.fillStyle = c.plinthFront;
  rctx.fillRect(rx0, ry0 + rh, rw, 15);
  rctx.fillStyle = c.plinthDeep;
  rctx.fillRect(rx0, ry0 + rh + 11, rw, 4);
  rctx.fillStyle = c.plinthTop;
  rctx.fillRect(rx0, ry0 + rh - 2, rw, 5);

  // Main plaster outer shell & side walls
  rctx.fillStyle = c.wallPlaster;
  rctx.fillRect(rx0, ry0, rw, rh - 2);
  rctx.fillStyle = c.wallShade;
  rctx.fillRect(rx0, ry0 + 66, 10, rh - 68);
  rctx.fillRect(rx0 + rw - 10, ry0 + 66, 10, rh - 68);

  // Seamless attached East-Wing Annex outer plaster shell & north fascia (x = 592..730, y = 10..208)
  if (annexBr) {
    rctx.fillStyle = c.wallPlaster;
    rctx.fillRect(ax0, ry0, ax1 - ax0, ay1 - ry0);
    rctx.fillStyle = c.wallShade;
    rctx.fillRect(ax1 - 10, ry0 + 66, 10, ay1 - ry0 - 68);
  }

  const fx0 = layout.floorBounds.minX * TILE;
  const fy0 = layout.floorBounds.minY * TILE;
  const fw = layout.floorBounds.width * TILE;
  const fh = layout.floorBounds.height * TILE;

  // 1) Tier-1 Richer Staggered Straight-Grain Oak / Hinoki / Loft / Maple Floorboards
  const plankH = 7;
  for (let py = fy0; py < fy0 + fh; py += plankH) {
    const rowIdx = ((py - fy0) / plankH) | 0;
    const offset = (rowIdx % 3) * 19 + ((rowIdx * 13) % 11);
    const plankLen = 44;
    const h = Math.min(plankH, fy0 + fh - py);
    for (let px = fx0 - offset; px < fx0 + fw; px += plankLen) {
      const xStart = Math.max(fx0, px);
      const xEnd = Math.min(fx0 + fw, px + plankLen);
      const segW = xEnd - xStart;
      if (segW <= 0) continue;
      const seg = Math.floor((px + offset) / plankLen);
      const toneIdx = (rowIdx * 5 + seg * 3) & 3;
      rctx.fillStyle = floorTones[toneIdx];
      rctx.fillRect(xStart, py, segW, h);
      // Tactile straight-grain wood streaks (clean horizontal fiber lines, zero speckle noise!)
      if (segW > 12 && h >= 5) {
        const hash = (rowIdx * 17 + seg * 31) & 15;
        if (hash < 6) {
          rctx.fillStyle = craft.woodGrainHi;
          rctx.fillRect(xStart + 3, py + 1, Math.min(18, segW - 6), 1);
        }
        if (hash % 3 === 1) {
          rctx.fillStyle = craft.woodGrainLo;
          rctx.fillRect(xStart + 5 + (hash & 3), py + 3, Math.min(16, segW - 9), 1);
        }
        if (hash === 2 || hash === 11) {
          rctx.fillStyle = craft.woodGrainLo;
          rctx.fillRect(xStart + 2, py + 4, Math.min(9, segW - 5), 1);
        }
      }
      if (xStart > fx0) {
        rctx.fillStyle = craft.woodLine;
        rctx.fillRect(xStart, py, 1, h);
      }
    }
    rctx.fillStyle = craft.woodLine;
    rctx.fillRect(fx0, py + h - 1, fw, 1);
  }

  // North & side wall baseboard wood molding + grounded ambient occlusion shadow
  rctx.fillStyle = craft.baseboard;
  rctx.fillRect(fx0, fy0, fw, 3);
  rctx.fillStyle = craft.baseboardHi;
  rctx.fillRect(fx0, fy0, fw, 1);
  rctx.fillStyle = craft.baseboard;
  rctx.fillRect(fx0, fy0, 2, fh);
  rctx.fillRect(fx0 + fw - 2, fy0, 2, fh);
  rctx.fillStyle = "rgba(38, 42, 56, 0.11)";
  rctx.fillRect(fx0, fy0 + 3, fw, 2);
  rctx.fillStyle = "rgba(38, 42, 56, 0.05)";
  rctx.fillRect(fx0, fy0 + 5, fw, 3);
  rctx.fillRect(fx0 + 2, fy0 + 3, 2, fh - 3);
  rctx.fillRect(fx0 + fw - 4, fy0 + 3, 2, fh - 3);

  // Woven chair mats visually group each workstation, including the denser 12-desk layout.
  const mat = mixHex(craft.rugBase, craft.woodBase, 0.46);
  const matEdge = mixHex(craft.rugOuterBorder, craft.woodLine, 0.38);
  const matStitch = mixHex(mat, craft.rugFringe, 0.56);
  for (const desk of layout.desks) {
    const x = desk.gx * TILE - 2;
    const y = desk.gy * TILE + 6;
    rctx.fillStyle = matEdge;
    rctx.fillRect(x, y + 2, 52, 30);
    rctx.fillRect(x + 2, y, 48, 34);
    rctx.fillStyle = mat;
    rctx.fillRect(x + 1, y + 2, 50, 29);
    rctx.fillRect(x + 2, y + 1, 48, 31);
    rctx.fillStyle = matStitch;
    for (let i = 4; i < 49; i += 4) rctx.fillRect(x + i, y + 29, 2, 1);
  }

  // 2) Tier-2 Glass Strategy Room Inset Limestone / Tatami Flooring + Clean Bordered Oval Rug
  {
    const mr = layout.meetingRoom;
    const sx = Math.round((mr.gx + 0.35) * TILE);
    const sy = Math.round((mr.gy + 0.45) * TILE);
    const sw = Math.round((mr.gw - 0.7) * TILE);
    const sh = Math.round((mr.gh - 0.6) * TILE);
    rctx.fillStyle = c.meetingFloor;
    rctx.fillRect(sx, sy, sw, sh);
    rctx.fillStyle = c.meetingBorder;
    for (let tx = sx + 20; tx < sx + sw; tx += 20) rctx.fillRect(tx, sy, 1, sh);
    for (let ty = sy + 20; ty < sy + sh; ty += 20) rctx.fillRect(sx, ty, sw, 1);
    rctx.strokeStyle = c.meetingBorder;
    rctx.lineWidth = 1;
    rctx.strokeRect(sx + 0.5, sy + 0.5, sw - 1, sh - 1);

    // Clean bordered oval pixel rug centered under conference table (clamped safely inside room!)
    const rcx = Math.round(mr.table.gx * TILE);
    const rcy = Math.round(mr.table.gy * TILE + 2);
    const orx = Math.min(48, Math.max(26, ((sw * 0.40) | 0)));
    const ory = Math.min(26, Math.max(16, ((sh * 0.34) | 0)));
    const fillPixelOval = (cx, cy, rx, ry, col) => {
      rctx.fillStyle = col;
      const yMin = Math.max(sy + 2, Math.ceil(cy - ry));
      const yMax = Math.min(sy + sh - 3, Math.floor(cy + ry));
      for (let y = yMin; y <= yMax; y++) {
        const ny = (y - cy) / ry;
        const span = Math.sqrt(Math.max(0, 1 - ny * ny)) * rx;
        const x0 = Math.max(sx + 2, Math.round(cx - span));
        const x1 = Math.min(sx + sw - 2, Math.round(cx + span));
        if (x1 > x0) rctx.fillRect(x0, y, x1 - x0, 1);
      }
    };
    fillPixelOval(rcx + 1, rcy + 1, orx, ory, "rgba(38, 42, 56, 0.08)");
    fillPixelOval(rcx, rcy, orx, ory, craft.meetRugBorder);
    fillPixelOval(rcx, rcy, orx - 2, ory - 2, craft.meetRugBase);
    fillPixelOval(rcx, rcy, orx - 5, ory - 4, craft.meetRugBorder);
    fillPixelOval(rcx, rcy, orx - 6, ory - 5, craft.meetRugInner);
  }

  // 3) Tier-3 Specialty Espresso Bar / Pantry Clean Matte Limestone Tile Zone
  //    (ZERO terrazzo speckles! Relative luminance delta >= 0.30 vs wood + brushed-brass trim!)
  {
    const eb = layout.espressoBar;
    const ex = (eb.gx * TILE) | 0;
    const ey = (eb.gy * TILE) | 0;
    const ew = (eb.gw * TILE) | 0;
    const eh = (eb.gh * TILE) | 0;
    const tileSz = 16;
    for (let ty = ey, r = 0; ty < ey + eh; ty += tileSz, r++) {
      const th = Math.min(tileSz, ey + eh - ty);
      for (let tx = ex, col = 0; tx < ex + ew; tx += tileSz, col++) {
        const tw = Math.min(tileSz, ex + ew - tx);
        rctx.fillStyle = ((r + col) & 1) === 0 ? craft.pantryBase : craft.pantryAlt;
        rctx.fillRect(tx, ty, tw, th);
        // Crisp 1px top-left matte limestone bevel glint
        if (tw > 4 && th > 4) {
          rctx.fillStyle = "rgba(255, 255, 255, 0.42)";
          rctx.fillRect(tx + 1, ty + 1, tw - 2, 1);
        }
      }
    }
    // Fine 1px limestone tile grout grid
    rctx.fillStyle = craft.pantryGrout;
    for (let tx = ex; tx <= ex + ew; tx += tileSz) rctx.fillRect(tx, ey, 1, eh);
    for (let ty = ey; ty <= ey + eh; ty += tileSz) rctx.fillRect(ex, ty, ew, 1);
    // Small glazed diamonds at the tile joins.
    rctx.fillStyle = mixHex(craft.pantryGrout, craft.rugBase, 0.55);
    for (let ty = ey + tileSz; ty < ey + eh; ty += tileSz) {
      for (let tx = ex + tileSz; tx < ex + ew; tx += tileSz) {
        rctx.fillRect(tx - 1, ty, 3, 1);
        rctx.fillRect(tx, ty - 1, 1, 3);
      }
    }
    // Crisp 1px brushed-brass transition trim strip & soft outer shadow edge
    rctx.fillStyle = "rgba(38, 42, 56, 0.14)";
    rctx.fillRect(ex - 1, ey - 1, ew + 2, 1);
    rctx.fillRect(ex - 1, ey + eh, ew + 2, 1);
    rctx.fillRect(ex - 1, ey, 1, eh);
    rctx.fillRect(ex + ew, ey, 1, eh);
    rctx.fillStyle = brass;
    rctx.fillRect(ex, ey, ew, 1);
    rctx.fillRect(ex, ey + eh - 1, ew, 1);
    rctx.fillRect(ex, ey, 1, eh);
    rctx.fillRect(ex + ew - 1, ey, 1, eh);
  }

  // 4) Tier-4 High-Contrast Double-Inset Bordered Woven Lounge Rug with Fringe
  {
    const rug = layout.lounge.rug;
    const lx = (rug.gx * TILE + 2) | 0;
    const ly = (rug.gy * TILE + 2) | 0;
    const lw = (rug.gw * TILE - 4) | 0;
    const lh = (rug.gh * TILE - 4) | 0;
    // Soft grounded contact shadow
    rctx.fillStyle = "rgba(32, 36, 48, 0.14)";
    rctx.fillRect(lx + 1, ly + 2, lw + 1, lh);
    // Outer dark binding & rich colored border frame
    rctx.fillStyle = craft.rugOuterBorder;
    rctx.fillRect(lx, ly, lw, lh);
    rctx.fillStyle = craft.rugBase;
    rctx.fillRect(lx + 1, ly + 1, lw - 2, lh - 2);
    // First inset light field
    rctx.fillStyle = craft.rugInner;
    rctx.fillRect(lx + 6, ly + 6, lw - 12, lh - 12);
    // Double-inset warm accent rule inside border
    rctx.fillStyle = craft.rugInnerBorder;
    rctx.fillRect(lx + 4, ly + 4, lw - 8, 1);
    rctx.fillRect(lx + 4, ly + lh - 5, lw - 8, 1);
    rctx.fillRect(lx + 4, ly + 4, 1, lh - 8);
    rctx.fillRect(lx + lw - 5, ly + 4, 1, lh - 8);
    // Second thin inner woven rule
    rctx.fillStyle = craft.rugBase;
    rctx.fillRect(lx + 8, ly + 8, lw - 16, 1);
    rctx.fillRect(lx + 8, ly + lh - 9, lw - 16, 1);
    rctx.fillRect(lx + 8, ly + 8, 1, lh - 16);
    rctx.fillRect(lx + lw - 9, ly + 8, 1, lh - 16);
    // Geometric corner diamonds
    rctx.fillStyle = craft.rugInnerBorder;
    rctx.fillRect(lx + 2, ly + 2, 2, 2);
    rctx.fillRect(lx + lw - 4, ly + 2, 2, 2);
    rctx.fillRect(lx + 2, ly + lh - 4, 2, 2);
    rctx.fillRect(lx + lw - 4, ly + lh - 4, 2, 2);
    // Subtle flat-weave horizontal stripes
    rctx.fillStyle = craft.rugStripe;
    for (let sy = ly + 12; sy < ly + lh - 10; sy += 5) {
      rctx.fillRect(lx + 11, sy, lw - 22, 1);
    }
    // Crisp side tassel fringe
    rctx.fillStyle = craft.rugFringe;
    for (let sy = ly + 2; sy < ly + lh - 2; sy += 3) {
      rctx.fillRect(lx - 2, sy, 2, 1);
      rctx.fillRect(lx + lw, sy, 2, 1);
    }
  }

  // 4b) Cozy Partitioned Bedroom: Warm Matte Timber/Cork Parquet Floor & Soft Bordered Aisle Rug (0 speckles!)
  if (layout.bedroom) {
    const br = layout.bedroom;
    const pal = br.palette || OFFICE_BEDROOM_PALETTES[layout.themeId] || OFFICE_BEDROOM_PALETTES.nordic;
    const bx = isAnnex ? ((br.floorRect?.gx ?? (br.gx + 1)) * TILE - 4) | 0 : (br.gx * TILE) | 0; // 604 in annex
    const by = isAnnex ? ((br.floorRect?.gy ?? (br.gy + 1)) * TILE - 2) | 0 : (br.gy * TILE) | 0; // 94 in annex
    const bw = isAnnex ? ((br.floorRect?.gw ?? (br.gw - 2)) * TILE + 6) | 0 : (br.gw * TILE) | 0; // 118 -> 604..722
    const bh = isAnnex ? ((br.floorRect?.gh ?? (br.gh - 2)) * TILE + 10) | 0 : (br.gh * TILE) | 0; // 106 -> 94..200
    // Soft warm acoustic cork / matte timber blocks (distinct calm hue from main wood planks, 0 noise!)
    const corkA = mixHex(pal.floorBase, "#e5d1b4", 0.28);
    const corkB = shadeHex(corkA, -7);
    const corkC = shadeHex(corkA, 6);
    const corkSeam = pal.floorBorder || shadeHex(corkA, -18);
    const tileW = 16;
    const tileH = 8;
    for (let py = by, r = 0; py < by + bh; py += tileH, r++) {
      const th = Math.min(tileH, by + bh - py);
      const stagger = (r & 1) * 8;
      for (let px = bx - stagger, col = 0; px < bx + bw; px += tileW, col++) {
        const x0 = Math.max(bx, px);
        const x1 = Math.min(bx + bw, px + tileW);
        if (x1 <= x0) continue;
        const tIdx = (r * 3 + col) % 3;
        rctx.fillStyle = tIdx === 0 ? corkA : tIdx === 1 ? corkB : corkC;
        rctx.fillRect(x0, py, x1 - x0, th);
        if (x0 > bx) {
          rctx.fillStyle = corkSeam;
          rctx.fillRect(x0, py, 1, th);
        }
      }
      rctx.fillStyle = corkSeam;
      rctx.fillRect(bx, py + th - 1, bw, 1);
    }
    // Warm inner perimeter baseboard ambient occlusion shadow
    rctx.fillStyle = "rgba(44, 38, 52, 0.10)";
    if (isAnnex) {
      rctx.fillRect(bx, by + 2, bw, 3);
      rctx.fillRect(bx + 1, by + 2, 2, bh - 4);
      rctx.fillRect(bx + bw - 4, by + 2, 3, bh - 4);
      rctx.fillStyle = "rgba(44, 38, 52, 0.08)";
      rctx.fillRect(bx, by + bh - 4, bw, 3);
    } else {
      rctx.fillRect(bx + 6, by + 12, bw - 12, 3);
      rctx.fillRect(bx + 6, by + 12, 3, bh - 16);
      rctx.fillRect(bx + bw - 9, by + 12, 3, bh - 16);
      rctx.fillStyle = "rgba(44, 38, 52, 0.08)";
      rctx.fillRect(bx + 6, by + bh - 8, bw - 12, 3);
    }
    // Continuous doorway floor transition & brushed-brass threshold strip (handles vertical west/east & horizontal north/south!)
    if (br.door) {
      if (br.door.side === "west" || br.door.side === "east") {
        const dty = (br.door.gy * TILE) | 0; // 128
        const dth = (br.door.width * TILE) | 0; // 32 (gy = 8..9)
        const dtx = (br.door.gx * TILE) | 0; // 592
        // Seamless warm wood on main-office side -> vertical brass bar -> cork parquet on annex side
        rctx.fillStyle = craft.woodBase;
        rctx.fillRect(dtx - 3, dty, 11, dth);
        rctx.fillStyle = craft.woodLine;
        for (let py = dty + 6; py < dty + dth; py += 7) rctx.fillRect(dtx - 3, py, 11, 1);
        rctx.fillStyle = corkA;
        rctx.fillRect(dtx + 9, dty, 8, dth);
        rctx.fillStyle = corkSeam;
        for (let py = dty + 7; py < dty + dth; py += 8) rctx.fillRect(dtx + 9, py, 8, 1);
        // Vertical brushed-brass doorway threshold transition bar at shared seam
        rctx.fillStyle = shadeHex(brass, -20);
        rctx.fillRect(dtx + 7, dty, 3, dth);
        rctx.fillStyle = brass;
        rctx.fillRect(dtx + 8, dty + 1, 1, dth - 2);
      } else {
        const dtx = (br.door.gx * TILE) | 0;
        const dtw = (br.door.width * TILE) | 0;
        const dty = br.door.side === "north" ? (by + 4) : (by + bh - 5);
        rctx.fillStyle = shadeHex(brass, -18);
        rctx.fillRect(dtx, dty - 1, dtw, 3);
        rctx.fillStyle = brass;
        rctx.fillRect(dtx + 1, dty, dtw - 2, 1);
      }
    }
    // Soft bordered aisle woven pixel rug (`br.rug`, e.g. 3 × 4 = 48 × 64 px)
    if (br.rug) {
      const rx = (br.rug.gx * TILE + 3) | 0;
      const ry = (br.rug.gy * TILE + 2) | 0;
      const rw = (br.rug.gw * TILE - 6) | 0;
      const rh = (br.rug.gh * TILE - 4) | 0;
      const rugOuter = shadeHex(pal.rugBorder, -14);
      const rugInner = shadeHex(pal.rugBase, 8);
      const rugStripe = shadeHex(pal.rugBase, -8);
      const rugAccent = pal.blankets?.[0] || pal.wallAccent;
      rctx.fillStyle = "rgba(38, 36, 52, 0.10)";
      rctx.fillRect(rx + 1, ry + 1, rw, rh + 1);
      rctx.fillStyle = rugOuter;
      rctx.fillRect(rx, ry, rw, rh);
      rctx.fillStyle = pal.rugBorder;
      rctx.fillRect(rx + 1, ry + 1, rw - 2, rh - 2);
      rctx.fillStyle = pal.rugBase;
      rctx.fillRect(rx + 4, ry + 4, rw - 8, rh - 8);
      // Soft accent inset rule
      rctx.fillStyle = rugAccent;
      rctx.fillRect(rx + 3, ry + 3, rw - 6, 1);
      rctx.fillRect(rx + 3, ry + rh - 4, rw - 6, 1);
      rctx.fillRect(rx + 3, ry + 3, 1, rh - 6);
      rctx.fillRect(rx + rw - 4, ry + 3, 1, rh - 6);
      // Inner plush weave field + delicate horizontal tread rows
      rctx.fillStyle = rugInner;
      rctx.fillRect(rx + 6, ry + 6, rw - 12, rh - 12);
      rctx.fillStyle = rugStripe;
      for (let sy = ry + 10; sy < ry + rh - 8; sy += 5) {
        rctx.fillRect(rx + 8, sy, rw - 16, 1);
      }
      // Subtle north/south cream rug fringe ticks
      rctx.fillStyle = "#f7f3eb";
      for (let fx = rx + 3; fx < rx + rw - 3; fx += 3) {
        rctx.fillRect(fx, ry - 2, 1, 2);
        rctx.fillRect(fx, ry + rh, 1, 2);
      }
    }
  }

  // 5) Crisp Charcoal Architectural Outlines (True L-shaped silhouette when east-wing annex is attached!)
  rctx.fillStyle = ink;
  if (annexBr) {
    const apx0 = rx0 + rw - 2; // 600
    // Continuous north roof outer line across main studio + annex
    rctx.fillRect(rx0, ry0, ax1 - rx0, 2);
    // Main left outer edge & main south plinth edge
    rctx.fillRect(rx0, ry0, 2, rh + 15);
    rctx.fillRect(rx0, ry0 + rh + 14, rw, 2);
    rctx.fillRect(rx0 + 2, ry0 + rh - 2, rw - 4, 1);
    rctx.fillRect(rx0 + 2, ry0 + rh + 3, rw - 4, 1);
    // Annex right outer edge (y = 10..222) & annex south bevel plinth outlines (x = 600..730)
    rctx.fillRect(ax1 - 2, ry0, 2, ay1 - ry0 + 13);
    rctx.fillRect(apx0, ay1 + 12, ax1 - apx0, 2);
    rctx.fillRect(apx0 + 2, ay1 - 2, ax1 - apx0 - 4, 1);
    rctx.fillRect(apx0 + 2, ay1 + 2, ax1 - apx0 - 4, 1);
    // Inner L-corner step: main right outer edge strictly BELOW the annex south wall (y = 206..367)
    rctx.fillRect(apx0, ay1 - 2, 2, (ry0 + rh + 15) - (ay1 - 2));
    // Inner main floor edges — leave west doorway vertical gap (gy = 8..9) completely OPEN!
    rctx.fillRect(fx0 - 1, fy0 - 1, fw + 2, 1);
    rctx.fillRect(fx0 - 1, fy0, 1, fh);
    if (annexBr.door && annexBr.door.side === "west") {
      const gapY0 = (annexBr.door.gy * TILE) | 0;
      const gapY1 = ((annexBr.door.gy + annexBr.door.width) * TILE) | 0;
      if (gapY0 > fy0) rctx.fillRect(fx0 + fw, fy0, 1, gapY0 - fy0);
      if (fy0 + fh > gapY1) rctx.fillRect(fx0 + fw, gapY1, 1, (fy0 + fh) - gapY1);
    } else {
      rctx.fillRect(fx0 + fw, fy0, 1, fh);
    }
  } else {
    rctx.fillRect(rx0, ry0, rw, 2);
    rctx.fillRect(rx0, ry0, 2, rh + 15);
    rctx.fillRect(rx0 + rw - 2, ry0, 2, rh + 15);
    rctx.fillRect(rx0, ry0 + rh + 14, rw, 2);
    rctx.fillRect(rx0 + 2, ry0 + rh - 2, rw - 4, 1);
    rctx.fillRect(rx0 + 2, ry0 + rh + 3, rw - 4, 1);
    rctx.fillRect(fx0 - 1, fy0 - 1, fw + 2, 1);
    rctx.fillRect(fx0 - 1, fy0, 1, fh);
    rctx.fillRect(fx0 + fw, fy0, 1, fh);
  }
}

/**
 * Pre-bake static north window frame, oak windowsill ledge w/ mini succulents & books,
 * mullions, specular streaks, structural piers, crisp pixel wall clock + mini pinboard,
 * theme-tailored matted gallery wall art, double stocked espresso shelves w/ trailing pothos
 * & brass crest once on `setLayout`.
 * Returns the pixel center `{ x, y }` of the wall clock so only the 2 hands animate per frame!
 */
function bakeWindowFrameCache(fctx, layout) {
  fctx.clearRect(0, 0, WORLD_W, 82);
  const mainW = layout.mainWidth || MAIN_W; // 608
  const wx = 16;
  const wy = 16;
  const ww = mainW - 32; // 576 (main panoramic glass strictly x = 16..592!)
  const wh = 60;
  const c = layout.theme.colors;
  const craft = getThemeCraftPixel(layout.themeId);
  const ink = c.ink || DEFAULT_INK;
  const brass = c.brass || "#d9ae62";
  const mullion = c.glassMullion || "#363c4b";

  // Crisp diagonal specular reflections across window glass
  fctx.fillStyle = "rgba(255, 255, 255, 0.14)";
  for (let mx = wx + 18; mx < wx + ww; mx += 72) {
    for (let d = 0; d < wh; d += 2) {
      fctx.fillRect(mx + (d >> 1), wy + d, 4, 2);
    }
  }

  // Window outer frame, dark-graphite mullions & upper transom bar
  fctx.fillStyle = mullion;
  fctx.fillRect(wx - 1, wy - 1, ww + 2, 2);
  fctx.fillRect(wx - 1, wy + wh, ww + 2, 2);
  for (let mx = wx; mx <= wx + ww; mx += 64) {
    fctx.fillRect(mx, wy, 2, wh);
  }
  fctx.fillStyle = shadeHex(mullion, 22);
  fctx.fillRect(wx, wy + 13, ww, 1);

  // Track opaque pier & shelf spans so windowsill micro-props sit strictly on clear glass bays!
  const blockedSpans = [];
  const hasCredShelf = Boolean(layout.espressoBar && layout.espressoBar.credenza.gy <= 6);
  if (hasCredShelf) {
    const cred = layout.espressoBar.credenza;
    blockedSpans.push([(cred.gx * TILE) - 4, (cred.gx + cred.gw) * TILE + 4]);
  }

  let clockCenter = null;

  if (layout.decor) {
    // Structural pier behind wallClock + tiny wall pinboard/calendar below clock
    const clkP = gridToPixel(layout.decor.wallClock.gx, 0);
    const pierX = clamp(clkP.x - 1, wx + 4, wx + ww - 22);
    blockedSpans.push([pierX - 3, pierX + 21]);
    fctx.fillStyle = ink;
    fctx.fillRect(pierX - 1, wy, 20, wh);
    fctx.fillStyle = c.wallPlaster;
    fctx.fillRect(pierX, wy + 1, 18, wh - 2);
    fctx.fillStyle = c.wallShade;
    fctx.fillRect(pierX, wy + wh - 6, 18, 5);

    // Crisp Pixel Wall Clock w/ wood/brass rim & cardinal + minor dial ticks
    const cx = pierX + 9;
    const cy = wy + 22;
    clockCenter = { x: cx, y: cy };
    fctx.fillStyle = ink;
    fctx.fillRect(cx - 6, cy - 5, 13, 11);
    fctx.fillRect(cx - 5, cy - 6, 11, 13);
    fctx.fillStyle = brass;
    fctx.fillRect(cx - 5, cy - 4, 11, 9);
    fctx.fillRect(cx - 4, cy - 5, 9, 11);
    fctx.fillStyle = "#fdfbf5";
    fctx.fillRect(cx - 4, cy - 3, 9, 7);
    fctx.fillRect(cx - 3, cy - 4, 7, 9);
    // Cardinal & corner hour ticks
    fctx.fillStyle = ink;
    fctx.fillRect(cx, cy - 4, 1, 1);
    fctx.fillRect(cx, cy + 4, 1, 1);
    fctx.fillRect(cx - 4, cy, 1, 1);
    fctx.fillRect(cx + 4, cy, 1, 1);
    fctx.fillStyle = "#94a3b8";
    fctx.fillRect(cx - 3, cy - 3, 1, 1);
    fctx.fillRect(cx + 3, cy - 3, 1, 1);
    fctx.fillRect(cx - 3, cy + 3, 1, 1);
    fctx.fillRect(cx + 3, cy + 3, 1, 1);

    // Mini wall cork pinboard / calendar card mounted neatly below the clock on same pier
    const pbx = pierX + 3;
    const pby = wy + 34;
    fctx.fillStyle = ink;
    fctx.fillRect(pbx, pby, 12, 13);
    fctx.fillStyle = "#c89f6e";
    fctx.fillRect(pbx + 1, pby + 1, 10, 11);
    // Tiny calendar slip (top-left) + pinned colorful notes
    fctx.fillStyle = "#ffffff";
    fctx.fillRect(pbx + 2, pby + 2, 4, 5);
    fctx.fillStyle = c.pillowA;
    fctx.fillRect(pbx + 2, pby + 2, 4, 1);
    fctx.fillStyle = "#fde68a";
    fctx.fillRect(pbx + 7, pby + 3, 3, 3);
    fctx.fillStyle = "#bae6fd";
    fctx.fillRect(pbx + 3, pby + 8, 4, 3);
    fctx.fillStyle = "#ef4444";
    fctx.fillRect(pbx + 8, pby + 3, 1, 1); // pinhead
    fctx.fillStyle = "#22c55e";
    fctx.fillRect(pbx + 8, pby + 8, 2, 2);

    // Theme-Tailored Matted Gallery Wall Artworks on North Piers
    const themeId = layout.themeId || "nordic";
    for (let ai = 0; ai < (layout.decor.framedArt || []).length; ai++) {
      const art = layout.decor.framedArt[ai];
      const ap = gridToPixel(art.gx, 0);
      const aw = Math.max(18, art.gw * TILE);
      const ax = clamp(ap.x, wx + 2, wx + ww - aw - 2);
      blockedSpans.push([ax - 3, ax + aw + 3]);
      fctx.fillStyle = ink;
      fctx.fillRect(ax - 1, wy, aw + 2, wh);
      fctx.fillStyle = c.wallPlaster;
      fctx.fillRect(ax, wy + 1, aw, wh - 2);
      fctx.fillStyle = c.wallShade;
      fctx.fillRect(ax, wy + wh - 6, aw, 5);

      const fx = ax + 2;
      const fy = wy + 14;
      const fw = aw - 4;
      const fh = 24;
      // Subtle frame shadow, oak/dark frame & crisp double gallery mat
      fctx.fillStyle = "rgba(38, 42, 56, 0.14)";
      fctx.fillRect(fx + 1, fy + fh, fw, 2);
      fctx.fillStyle = ink;
      fctx.fillRect(fx, fy, fw, fh);
      fctx.fillStyle = c.tableWoodHi;
      fctx.fillRect(fx + 1, fy + 1, fw - 2, fh - 2);
      fctx.fillStyle = "#faf8f3";
      fctx.fillRect(fx + 2, fy + 2, fw - 4, fh - 4);
      // Inner art window
      const ix = fx + 3;
      const iy = fy + 3;
      const iw = Math.max(6, fw - 6);
      const ih = fh - 6;

      if (themeId === "coastal" && (art.variant === "horizon" || ai === 0)) {
        // Coastal lighthouse & sunlit sea cove
        fctx.fillStyle = "#9fd3f5"; fctx.fillRect(ix, iy, iw, 10);
        fctx.fillStyle = "#fef3c7"; fctx.fillRect(ix + 2, iy + 2, 3, 3);
        fctx.fillStyle = "#3b82b6"; fctx.fillRect(ix, iy + 10, iw, ih - 10);
        fctx.fillStyle = "#e0f2fe"; fctx.fillRect(ix + 1, iy + 12, Math.max(3, iw - 5), 1);
        const lhx = ix + Math.max(2, iw - 6);
        fctx.fillStyle = "#ffffff"; fctx.fillRect(lhx, iy + 5, 3, 8);
        fctx.fillStyle = "#e05a47"; fctx.fillRect(lhx, iy + 7, 3, 2);
        fctx.fillStyle = "#fbbf24"; fctx.fillRect(lhx + 1, iy + 4, 1, 1);
      } else if (themeId === "kyoto" && (art.variant === "horizon" || ai === 0)) {
        // Kyoto mist mountain & crimson torii motif
        fctx.fillStyle = "#f2ebe0"; fctx.fillRect(ix, iy, iw, ih);
        fctx.fillStyle = "#d97757"; fctx.fillRect(ix + (iw >> 1) - 2, iy + 2, 4, 4);
        fctx.fillStyle = "#6c8772"; fctx.fillRect(ix, iy + 9, iw, 9);
        fctx.fillStyle = "#4b6652"; fctx.fillRect(ix + 1, iy + 7, Math.max(4, iw >> 1), 6);
        fctx.fillStyle = "#c43c2c";
        const tx = ix + (iw >> 1) - 3;
        fctx.fillRect(tx, iy + 10, 6, 1);
        fctx.fillRect(tx + 1, iy + 11, 1, 5);
        fctx.fillRect(tx + 4, iy + 11, 1, 5);
      } else if (art.variant === "bauhaus" || (themeId === "loft" && ai === 0)) {
        // Geometric Bauhaus / Loft modernist print
        fctx.fillStyle = "#f3eee4"; fctx.fillRect(ix, iy, iw, ih);
        fctx.fillStyle = c.pillowA; fctx.fillRect(ix + 1, iy + 1, Math.max(3, (iw >> 1) - 1), 8);
        fctx.fillStyle = c.accent; fctx.fillRect(ix + (iw >> 1), iy + 8, Math.max(3, (iw >> 1) - 1), 8);
        fctx.fillStyle = brass; fctx.fillRect(ix + iw - 5, iy + 2, 4, 4);
        fctx.fillStyle = ink; fctx.fillRect(ix + 1, iy + 12, Math.max(3, (iw >> 1) - 2), 2);
      } else if (art.variant === "botanical") {
        // Framed botanical leaf study
        fctx.fillStyle = "#f4f2ea"; fctx.fillRect(ix, iy, iw, ih);
        const mx = ix + (iw >> 1);
        fctx.fillStyle = "#3a6b48"; fctx.fillRect(mx, iy + 3, 1, ih - 5);
        fctx.fillStyle = "#5c9967";
        fctx.fillRect(mx - 3, iy + 5, 3, 3);
        fctx.fillRect(mx + 1, iy + 8, 3, 3);
        fctx.fillRect(mx - 2, iy + 11, 2, 2);
        fctx.fillStyle = "#87c489";
        fctx.fillRect(mx - 2, iy + 5, 1, 1);
        fctx.fillRect(mx + 2, iy + 8, 1, 1);
      } else if (art.variant === "horizon") {
        // Nordic sunlit mountain & fjord horizon print
        fctx.fillStyle = "#93c5fd"; fctx.fillRect(ix, iy, iw, 9);
        fctx.fillStyle = "#fef3c7"; fctx.fillRect(ix + (iw >> 1) - 2, iy + 5, 4, 3);
        fctx.fillStyle = "#64748b"; fctx.fillRect(ix + 1, iy + 7, Math.max(3, iw >> 1), 3);
        fctx.fillStyle = c.pillowA; fctx.fillRect(ix, iy + 10, iw, ih - 10);
        fctx.fillStyle = "#fde68a"; fctx.fillRect(ix + 2, iy + 12, Math.max(2, iw - 4), 1);
      } else {
        // Minimalist ink calligraphy + red seal stamp
        fctx.fillStyle = "#f6f2e8"; fctx.fillRect(ix, iy, iw, ih);
        fctx.fillStyle = ink;
        fctx.fillRect(ix + 2, iy + 4, Math.max(3, iw - 4), 2);
        fctx.fillRect(ix + (iw >> 1), iy + 4, 2, 10);
        fctx.fillStyle = "#dc2626";
        fctx.fillRect(ix + iw - 3, iy + ih - 3, 2, 2);
      }
      // Subtle brass picture-light pin above wide gallery frames
      if (fw >= 20) {
        fctx.fillStyle = brass;
        fctx.fillRect(fx + (fw >> 1) - 3, fy - 2, 6, 1);
      }
    }
  }

  // Oak windowsill ledge along entire north window bottom (y = 75..79 inside 82px cache!)
  fctx.fillStyle = ink;
  fctx.fillRect(wx - 1, wy + wh - 1, ww + 2, 1);
  fctx.fillStyle = craft.sillTop;
  fctx.fillRect(wx - 1, wy + wh, ww + 2, 2);
  fctx.fillStyle = "rgba(255, 255, 255, 0.35)";
  fctx.fillRect(wx, wy + wh, ww, 1);
  fctx.fillStyle = craft.sillFront;
  fctx.fillRect(wx - 1, wy + wh + 2, ww + 2, 2);
  fctx.fillStyle = ink;
  fctx.fillRect(wx - 1, wy + wh + 4, ww + 2, 1);

  // Tiny deterministic windowsill mini-succulents & mini stacked books on clear sunlit bays
  const isSpanClear = (x0, x1) => {
    for (let i = 0; i < blockedSpans.length; i++) {
      if (x1 > blockedSpans[i][0] && x0 < blockedSpans[i][1]) return false;
    }
    return true;
  };
  const sillY = wy + wh - 1;
  // Hang vines in open window bays only, clear of the clock, art and coffee shelf.
  for (let bay = 0; bay < 9; bay += 2) {
    const x = wx + bay * 64 + (bay % 4 ? 48 : 18);
    if (isSpanClear(x - 12, x + 12)) paintHangingPlant(fctx, x, wy + 1, bay % 4 ? -1 : 1, ink);
  }
  for (let bay = 0; bay < 8; bay++) {
    const bx = wx + 22 + bay * 64;
    if (bx + 18 >= wx + ww) break;
    if (!isSpanClear(bx - 2, bx + 20)) continue;
    const kind = (bay + (layout.seedHash & 3)) % 3;
    if (kind === 0) {
      // Tiny potted windowsill succulent
      fctx.fillStyle = ink; fctx.fillRect(bx, sillY - 6, 7, 6);
      fctx.fillStyle = "#cb7b55"; fctx.fillRect(bx + 1, sillY - 3, 5, 3);
      fctx.fillStyle = "#5a9667"; fctx.fillRect(bx + 1, sillY - 5, 5, 2);
      fctx.fillStyle = "#87c489"; fctx.fillRect(bx + 2, sillY - 6, 3, 2);
    } else if (kind === 1) {
      // Tiny horizontal stack of 2 books + mini pebble bud vase
      fctx.fillStyle = ink; fctx.fillRect(bx, sillY - 5, 10, 5);
      fctx.fillStyle = c.accent; fctx.fillRect(bx + 1, sillY - 2, 8, 2);
      fctx.fillStyle = "#f7f4ec"; fctx.fillRect(bx + 1, sillY - 4, 7, 2);
      fctx.fillStyle = c.pillowA; fctx.fillRect(bx + 2, sillY - 4, 5, 1);
      fctx.fillStyle = ink; fctx.fillRect(bx + 12, sillY - 5, 5, 5);
      fctx.fillStyle = "#ede7dc"; fctx.fillRect(bx + 13, sillY - 3, 3, 3);
      fctx.fillStyle = "#76b37d"; fctx.fillRect(bx + 13, sillY - 5, 3, 2);
    } else {
      // Pair of tiny sage & cream succulents
      fctx.fillStyle = ink; fctx.fillRect(bx + 4, sillY - 5, 6, 5);
      fctx.fillStyle = "#ede7dc"; fctx.fillRect(bx + 5, sillY - 2, 4, 2);
      fctx.fillStyle = "#4d875c"; fctx.fillRect(bx + 5, sillY - 4, 4, 2);
      fctx.fillStyle = "#f472b6"; fctx.fillRect(bx + 6, sillY - 5, 1, 1);
    }
  }

  // Double stocked north-wall floating oak shelves above back credenza when near north wall:
  // stacked mugs, tea tins, leaning recipe books, framed mini sign & dainty trailing pothos vines!
  if (hasCredShelf) {
    const cred = layout.espressoBar.credenza;
    const shx = (cred.gx * TILE + 5) | 0;
    const shw = Math.max(48, cred.gw * TILE - 10);
    const drawOakShelf = (sy) => {
      fctx.fillStyle = "rgba(38, 42, 56, 0.16)";
      fctx.fillRect(shx + 1, sy + 5, shw, 2);
      fctx.fillStyle = c.deskHighlight;
      fctx.fillRect(shx, sy, shw, 1);
      fctx.fillStyle = c.deskEdge;
      fctx.fillRect(shx, sy + 1, shw, 3);
      fctx.fillStyle = ink;
      fctx.fillRect(shx, sy + 4, shw, 1);
      // Tiny brass shelf brackets
      fctx.fillStyle = brass;
      fctx.fillRect(shx + 6, sy + 4, 2, 2);
      fctx.fillRect(shx + shw - 8, sy + 4, 2, 2);
    };

    // Upper floating oak shelf (tea tins, leaning recipe books, tiny café sign, trailing left pothos!)
    const syTop = wy + wh - 27;
    drawOakShelf(syTop);
    // Dainty trailing pothos at left end of upper shelf
    fctx.fillStyle = ink; fctx.fillRect(shx + 2, syTop - 6, 7, 6);
    fctx.fillStyle = "#cb7b55"; fctx.fillRect(shx + 3, syTop - 3, 5, 3);
    fctx.fillStyle = "#4d875c"; fctx.fillRect(shx + 3, syTop - 6, 5, 3);
    fctx.fillStyle = "#76b37d";
    fctx.fillRect(shx + 2, syTop + 1, 2, 4);
    fctx.fillRect(shx + 1, syTop + 4, 2, 5);
    fctx.fillRect(shx + 2, syTop + 8, 1, 3);
    // Leaning recipe books (left-center)
    const bookCols = [c.pillowA, "#e5b869", c.accent, "#7ca382", "#f6f2e8"];
    for (let bi = 0; bi < 4; bi++) {
      const bx = shx + 14 + bi * 3;
      const bh = 6 + (bi % 2);
      if (bx + 3 < shx + shw - 28) {
        fctx.fillStyle = ink; fctx.fillRect(bx - 1, syTop - bh - 1, 4, bh + 1);
        fctx.fillStyle = bookCols[bi]; fctx.fillRect(bx, syTop - bh, 2, bh);
      }
    }
    // Small framed café sign (center)
    if (shw >= 64) {
      const sgx = shx + (shw >> 1) - 8;
      fctx.fillStyle = ink; fctx.fillRect(sgx, syTop - 10, 16, 10);
      fctx.fillStyle = "#faf7f0"; fctx.fillRect(sgx + 1, syTop - 9, 14, 8);
      fctx.fillStyle = "#6f442a"; fctx.fillRect(sgx + 3, syTop - 7, 10, 2);
      fctx.fillStyle = c.pillowA; fctx.fillRect(sgx + 5, syTop - 4, 6, 1);
    }
    // Colorful tea tins (right of upper shelf)
    const tinCols = ["#7ca382", "#e5b869", "#8ea7c7"];
    for (let ti = 0; ti < 3; ti++) {
      const tx = shx + shw - 26 + ti * 7;
      if (tx < shx + 32) continue;
      fctx.fillStyle = ink; fctx.fillRect(tx, syTop - 7, 6, 7);
      fctx.fillStyle = tinCols[ti]; fctx.fillRect(tx + 1, syTop - 6, 4, 5);
      fctx.fillStyle = brass; fctx.fillRect(tx + 1, syTop - 6, 4, 1);
    }

    // Lower floating oak shelf (stacked colorful mugs + right trailing pothos vine!)
    const syBot = wy + wh - 11;
    drawOakShelf(syBot);
    const mugCols = ["#d47452", "#f6f2e8", "#7ca382", "#e5b869", "#8ea7c7", "#c48ab5"];
    for (let i = 0; i < 6; i++) {
      const mx = shx + 7 + i * 13;
      if (mx + 6 > shx + shw - 13) break;
      fctx.fillStyle = ink; fctx.fillRect(mx - 1, syBot - 5, 6, 5);
      fctx.fillStyle = mugCols[i % mugCols.length]; fctx.fillRect(mx, syBot - 4, 4, 4);
      fctx.fillStyle = "#ffffff"; fctx.fillRect(mx + 1, syBot - 4, 1, 2);
      // Stack a second tiny cup on alternating positions
      if ((i & 1) === 1) {
        fctx.fillStyle = ink; fctx.fillRect(mx, syBot - 9, 5, 4);
        fctx.fillStyle = mugCols[(i + 2) % mugCols.length]; fctx.fillRect(mx + 1, syBot - 8, 3, 3);
      }
    }
    // Trailing pothos plant on right end of lower shelf
    fctx.fillStyle = ink; fctx.fillRect(shx + shw - 11, syBot - 6, 8, 6);
    fctx.fillStyle = "#ede7dc"; fctx.fillRect(shx + shw - 10, syBot - 3, 6, 3);
    fctx.fillStyle = "#4d875c"; fctx.fillRect(shx + shw - 10, syBot - 6, 6, 3);
    fctx.fillStyle = "#76b37d";
    fctx.fillRect(shx + shw - 9, syBot - 5, 3, 2);
    fctx.fillRect(shx + shw - 6, syBot + 1, 2, 5);
    fctx.fillRect(shx + shw - 5, syBot + 5, 2, 4);
    fctx.fillStyle = "#4d875c";
    fctx.fillRect(shx + shw - 8, syBot + 3, 2, 3);
  }

  // Minimal brass VEGA studio header crest (centered above main panoramic window!)
  fctx.fillStyle = brass;
  fctx.fillRect(mainW * 0.5 - 16, 12, 32, 3);
  fctx.fillStyle = "#fff8dc";
  fctx.fillRect(mainW * 0.5 - 2, 12, 4, 2);

  // Cozy East-Wing Bedroom Annex North Fascia & 3-Tile Window (`win_bedroom_north`, gx=40..42)
  if (layout.bedroom?.isAnnex) {
    const br = layout.bedroom;
    const pal = br.palette || OFFICE_BEDROOM_PALETTES[layout.themeId] || OFFICE_BEDROOM_PALETTES.nordic;
    const ax0 = (br.gx * TILE + 8) | 0; // 600 (meets main right wall seam cleanly)
    const ax1 = Math.min(WORLD_W - 8, (br.gx + br.gw) * TILE - 8); // 728
    const bWin = br.window || { gx: 40, gy: 5, length: 3, mullions: 1 };
    const bwx = (bWin.gx * TILE) | 0; // 640
    const bww = (bWin.length * TILE) | 0; // 48 (3 tiles)
    const bwy = wy; // 16
    const bwh = wh; // 60

    // Warm calm bedroom plaster shading on left/right flanks of north fascia (never paints over window glass!)
    const wallTint = pal.wallTint || c.wallPlaster;
    const wainscot = shadeHex(wallTint, -13);
    const capCol = pal.wallAccent || c.wallTrim;
    const leftW = Math.max(0, bwx - ax0 - 1);
    const rightX = bwx + bww + 1;
    const rightW = Math.max(0, ax1 - rightX);
    if (leftW > 0) {
      fctx.fillStyle = wallTint;
      fctx.fillRect(ax0, 12, leftW, 68);
      fctx.fillStyle = wainscot;
      fctx.fillRect(ax0, 68, leftW, 12);
      fctx.fillStyle = capCol;
      fctx.fillRect(ax0, 67, leftW, 1);
    }
    if (rightW > 0) {
      fctx.fillStyle = wallTint;
      fctx.fillRect(rightX, 12, rightW, 68);
      fctx.fillStyle = wainscot;
      fctx.fillRect(rightX, 68, rightW, 12);
      fctx.fillStyle = capCol;
      fctx.fillRect(rightX, 67, rightW, 1);
    }
    // Thin vertical architectural seam accent separating main panoramic wing from bedroom annex fascia
    fctx.fillStyle = shadeHex(c.wallShade, -14);
    fctx.fillRect(ax0 - 1, 12, 2, 68);
    // Tiny subtle brass moon header pin centered over the bedroom window
    fctx.fillStyle = brass;
    fctx.fillRect(bwx + (bww >> 1) - 8, 12, 16, 2);

    // Subtle diagonal glass specular reflection streak inside bedroom window
    fctx.fillStyle = "rgba(255, 255, 255, 0.16)";
    for (let d = 0; d < bwh; d += 2) {
      const gx = bwx + 12 + (d >> 1);
      if (gx + 3 < bwx + bww) fctx.fillRect(gx, bwy + d, 3, 2);
    }

    // Dainty sheer tied-back side curtains flanking left & right of bedroom window
    const curCol = pal.curtain || "#efe6d8";
    const curHi = shadeHex(curCol, 10);
    const curLo = shadeHex(curCol, -16);
    const drawWindowDrape = (dx, isLeft) => {
      fctx.fillStyle = curCol;
      fctx.fillRect(dx, bwy, 7, 28);
      fctx.fillRect(isLeft ? dx : dx + 2, bwy + 28, 5, 10);
      fctx.fillRect(dx, bwy + 38, 7, bwh - 38);
      fctx.fillStyle = curHi;
      fctx.fillRect(dx + (isLeft ? 1 : 5), bwy + 1, 1, bwh - 2);
      fctx.fillRect(dx + 3, bwy + 1, 1, 26);
      fctx.fillStyle = curLo;
      fctx.fillRect(dx + (isLeft ? 5 : 1), bwy + 1, 1, 26);
      fctx.fillRect(dx + (isLeft ? 5 : 1), bwy + 39, 1, bwh - 40);
      // Soft sheer inner edge
      fctx.fillStyle = "rgba(255, 253, 248, 0.42)";
      fctx.fillRect(isLeft ? dx + 7 : dx - 2, bwy + 1, 2, 24);
      // Tiny brass tie-back cord at waist
      fctx.fillStyle = brass;
      fctx.fillRect(isLeft ? dx : dx + 1, bwy + 32, 6, 1);
    };
    drawWindowDrape(bwx + 1, true);
    drawWindowDrape(bwx + bww - 8, false);

    // Outer dark-graphite window frame, upper transom bar & center mullion(s)
    fctx.fillStyle = mullion;
    fctx.fillRect(bwx - 1, bwy - 1, bww + 2, 2);
    fctx.fillRect(bwx - 1, bwy, 2, bwh);
    fctx.fillRect(bwx + bww - 1, bwy, 2, bwh);
    const mulCount = Math.max(0, bWin.mullions | 0);
    for (let mi = 1; mi <= mulCount; mi++) {
      const mx = Math.round(bwx + (bww * mi) / (mulCount + 1)) - 1;
      fctx.fillRect(mx, bwy, 2, bwh);
    }
    fctx.fillStyle = shadeHex(mullion, 22);
    fctx.fillRect(bwx, bwy + 14, bww, 1);
    // Slim brass curtain rod above bedroom window w/ finial dots
    fctx.fillStyle = ink;
    fctx.fillRect(bwx - 5, bwy - 3, bww + 10, 2);
    fctx.fillStyle = brass;
    fctx.fillRect(bwx - 4, bwy - 3, bww + 8, 1);
    fctx.fillStyle = "#fff8dc";
    fctx.fillRect(bwx - 5, bwy - 3, 1, 1);
    fctx.fillRect(bwx + bww + 4, bwy - 3, 1, 1);

    // Oak windowsill ledge beneath bedroom window w/ mini bedtime books & potted succulent!
    const bsY = bwy + bwh - 1;
    fctx.fillStyle = ink;
    fctx.fillRect(bwx - 3, bsY, bww + 6, 1);
    fctx.fillStyle = craft.sillTop;
    fctx.fillRect(bwx - 3, bsY + 1, bww + 6, 2);
    fctx.fillStyle = "rgba(255, 255, 255, 0.35)";
    fctx.fillRect(bwx - 2, bsY + 1, bww + 4, 1);
    fctx.fillStyle = craft.sillFront;
    fctx.fillRect(bwx - 3, bsY + 3, bww + 6, 2);
    fctx.fillStyle = ink;
    fctx.fillRect(bwx - 3, bsY + 5, bww + 6, 1);
    // Tiny windowsill book stack (left-center) + mini potted succulent (right-center)
    fctx.fillStyle = ink; fctx.fillRect(bwx + 11, bsY - 5, 10, 5);
    fctx.fillStyle = pal.blankets?.[0] || c.accent; fctx.fillRect(bwx + 12, bsY - 2, 8, 2);
    fctx.fillStyle = "#faf7f0"; fctx.fillRect(bwx + 12, bsY - 4, 7, 2);
    fctx.fillStyle = pal.blankets?.[1] || c.pillowA; fctx.fillRect(bwx + 13, bsY - 4, 5, 1);
    fctx.fillStyle = ink; fctx.fillRect(bwx + bww - 18, bsY - 6, 7, 6);
    fctx.fillStyle = "#ede7dc"; fctx.fillRect(bwx + bww - 17, bsY - 3, 5, 3);
    fctx.fillStyle = "#5a9667"; fctx.fillRect(bwx + bww - 17, bsY - 5, 5, 2);
    fctx.fillStyle = "#87c489"; fctx.fillRect(bwx + bww - 16, bsY - 6, 3, 2);

    // Dreamy matted mini pixel artworks on left (moon) & right (botanical) north fascia flanks!
    const drawFlankFrame = (fx, fy, variant) => {
      fctx.fillStyle = "rgba(38, 42, 56, 0.14)";
      fctx.fillRect(fx + 1, fy + 20, 18, 2);
      fctx.fillStyle = ink;
      fctx.fillRect(fx, fy, 18, 20);
      fctx.fillStyle = pal.bedWood || c.tableWoodHi;
      fctx.fillRect(fx + 1, fy + 1, 16, 18);
      fctx.fillStyle = "#faf8f3";
      fctx.fillRect(fx + 2, fy + 2, 14, 16);
      if (variant === "moon") {
        fctx.fillStyle = "#263357"; fctx.fillRect(fx + 4, fy + 4, 10, 12);
        fctx.fillStyle = "#3b4b7a"; fctx.fillRect(fx + 4, fy + 12, 10, 4);
        fctx.fillStyle = "#fde68a"; fctx.fillRect(fx + 6, fy + 6, 4, 5);
        fctx.fillStyle = "#263357"; fctx.fillRect(fx + 8, fy + 6, 3, 4);
        fctx.fillStyle = "#fffbeb";
        fctx.fillRect(fx + 12, fy + 6, 1, 1);
        fctx.fillRect(fx + 11, fy + 9, 1, 1);
        fctx.fillRect(fx + 6, fy + 13, 1, 1);
      } else {
        fctx.fillStyle = "#f4f2ea"; fctx.fillRect(fx + 4, fy + 4, 10, 12);
        fctx.fillStyle = "#3a6b48"; fctx.fillRect(fx + 9, fy + 6, 1, 9);
        fctx.fillStyle = "#62a06d";
        fctx.fillRect(fx + 6, fy + 7, 3, 2);
        fctx.fillRect(fx + 10, fy + 9, 3, 2);
        fctx.fillRect(fx + 7, fy + 11, 2, 2);
        fctx.fillStyle = "#92ce94";
        fctx.fillRect(fx + 7, fy + 7, 1, 1);
        fctx.fillRect(fx + 11, fy + 9, 1, 1);
      }
    };
    if (leftW >= 22) drawFlankFrame(ax0 + ((leftW - 18) >> 1), 28, "moon");
    if (rightW >= 22) drawFlankFrame(rightX + ((rightW - 18) >> 1), 28, "botanical");
  }

  return clockCenter;
}

/** Pre-bake soft stepped sunlit oak floor patches once per sun-shift bucket (1 `drawImage`/frame!). */
function bakeSunbeamCache(sctx, layout, sunColor, shift) {
  sctx.clearRect(0, 0, WORLD_W, 120);
  const mainW = layout.mainWidth || MAIN_W;
  const fx0 = layout.floorBounds.minX * TILE;
  const fw = layout.floorBounds.width * TILE;
  const fy0 = layout.floorBounds.minY * TILE;
  sctx.save();
  sctx.beginPath();
  sctx.rect(fx0, 0, fw, 120);
  if (layout.bedroom?.isAnnex) {
    const fr = layout.bedroom.floorRect || { gx: 38, gy: 6, gw: 7, gh: 6 };
    sctx.rect(fr.gx * TILE, Math.max(0, fr.gy * TILE - fy0), fr.gw * TILE, fr.gh * TILE);
  }
  sctx.clip();
  sctx.fillStyle = rgbStr(sunColor);
  for (let wx = 28; wx < mainW - 48; wx += 64) {
    const steps = 20;
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      const bx = (wx + t * shift) | 0;
      const by = (t * 92) | 0;
      sctx.globalAlpha = 1 - t * 0.86;
      sctx.fillRect(bx, by, 44, 5);
    }
  }
  // Gentle sunlit patch falling through the 3-tile east-wing bedroom window onto the aisle rug!
  if (layout.bedroom?.isAnnex && layout.bedroom.window) {
    const bwx = layout.bedroom.window.gx * TILE + 6;
    const bww = Math.max(24, layout.bedroom.window.length * TILE - 12);
    const steps = 16;
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      const bx = (bwx + t * shift * 0.6) | 0;
      const by = (16 + t * 68) | 0;
      sctx.globalAlpha = (1 - t * 0.86) * 0.78;
      sctx.fillRect(bx, by, bww, 5);
    }
  }
  sctx.restore();
}

// ============================================================================
// 22×30 Articulated Pixel Colleague Bakery (All 20 Vega Roles + 3 Residents!)
// ============================================================================

const ROLE_VISUAL_DEFAULTS = Object.freeze({
  coder:        { skin: "peach", hairStyle: "spiky",     hairColor: "#28233a", eyeStyle: "glasses",     coat: "hoodie",    hatKind: "" },
  doctor:       { skin: "fair",  hairStyle: "ponytail",  hairColor: "#5c3627", eyeStyle: "",            coat: "labcoat",   hatKind: "nurse",      detail: "stethoscope" },
  chef:         { skin: "warm",  hairStyle: "short",     hairColor: "#36221a", eyeStyle: "",            coat: "chef",      hatKind: "chef",       beardKind: "mustache" },
  artist:       { skin: "fair",  hairStyle: "wavy",      hairColor: "#9c3c2e", eyeStyle: "",            coat: "apron",     hatKind: "beret" },
  scientist:    { skin: "peach", hairStyle: "fluffy",    hairColor: "#483c6b", eyeStyle: "",            coat: "labcoat",   hatKind: "goggles" },
  astronaut:    { skin: "warm",  hairStyle: "short",     hairColor: "#2d3748", eyeStyle: "",            coat: "spacesuit", hatKind: "astronaut" },
  barista:      { skin: "peach", hairStyle: "bun",       hairColor: "#543224", eyeStyle: "",            coat: "cafe",      hatKind: "barista" },
  detective:    { skin: "peach", hairStyle: "sidepart",  hairColor: "#422e23", eyeStyle: "",            coat: "trench",    hatKind: "detective" },
  musician:     { skin: "fair",  hairStyle: "twintails", hairColor: "#7c2d6e", eyeStyle: "",            coat: "jacket",    hatKind: "headphones" },
  firefighter:  { skin: "warm",  hairStyle: "spiky",     hairColor: "#2b211c", eyeStyle: "",            coat: "fire",      hatKind: "fire" },
  teacher:      { skin: "warm",  hairStyle: "bun",       hairColor: "#543425", eyeStyle: "goldglasses", coat: "vest",      hatKind: "" },
  gardener:     { skin: "tan",   hairStyle: "fluffy",    hairColor: "#5e3d24", eyeStyle: "",            coat: "overalls",  hatKind: "straw",      beardKind: "beard" },
  photographer: { skin: "peach", hairStyle: "bob",       hairColor: "#25263d", eyeStyle: "",            coat: "jacket",    hatKind: "beret",      detail: "camera" },
  courier:      { skin: "warm",  hairStyle: "spiky",     hairColor: "#2e221b", eyeStyle: "",            coat: "jacket",    hatKind: "courier",    detail: "strap" },
  wizard:       { skin: "fair",  hairStyle: "wavy",      hairColor: "#63489c", eyeStyle: "",            coat: "robe",      hatKind: "wizard" },
  athlete:      { skin: "deep",  hairStyle: "spiky",     hairColor: "#1d1a26", eyeStyle: "",            coat: "jersey",    hatKind: "headband" },
  pilot:        { skin: "peach", hairStyle: "ponytail",  hairColor: "#38251e", eyeStyle: "shades",      coat: "pilot",     hatKind: "pilot" },
  mechanic:     { skin: "tan",   hairStyle: "short",     hairColor: "#2d231e", eyeStyle: "",            coat: "overalls",  hatKind: "hardhat" },
  baker:        { skin: "fair",  hairStyle: "twintails", hairColor: "#9c4d2e", eyeStyle: "",            coat: "apron",     hatKind: "bow" },
  ninja:        { skin: "peach", hairStyle: "spiky",     hairColor: "#1d1a2e", eyeStyle: "",            coat: "ninja",     hatKind: "ninja" },
});

function buildColleagueVisualProfile(roleId, hex, spec = null, residentId = "") {
  const base = ROLE_VISUAL_DEFAULTS[roleId] || ROLE_VISUAL_DEFAULTS.coder;
  const s = spec || {};
  const skinKey = s.skin || base.skin || "peach";
  const skin = SKIN_HEX[skinKey] || SKIN_HEX.peach;
  const hair = s.hairColor || base.hairColor || "#2a2736";
  const hairHi = s.hairHi || shadeHex(hair, 32);
  const hairStyle = s.hairStyle || base.hairStyle || "short";
  const eyeStyle = s.eyeStyle || base.eyeStyle || "";
  const coat = s.coat || base.coat || "hoodie";
  const hatKind = s.hatKind !== undefined ? s.hatKind : (base.hatKind || "");
  const beardKind = s.beardKind || base.beardKind || "";
  const detail = s.torsoDetail || base.detail || (residentId === "resident:postman" ? "strap" : "");
  const mainHex = /^#[0-9a-fA-F]{6}$/.test(hex || "") ? hex : "#3878fb";

  let outfit = mainHex;
  let collar = "#f7f8fb";
  let apron = "";
  let pants = "#333c4f";

  if (coat === "labcoat") {
    outfit = "#f4f6fa";
    collar = mainHex;
  } else if (coat === "chef") {
    outfit = "#faf8f4";
    collar = mainHex;
    apron = "#eef1f6";
  } else if (coat === "spacesuit") {
    outfit = "#f1f5f9";
    collar = mainHex;
    pants = "#cbd5e1";
  } else if (coat === "cafe") {
    outfit = "#f6eee2";
    apron = residentId === "resident:tavern_keeper" ? "#b86834" : mixHex(mainHex, "#a86434", 0.45);
    pants = "#4a3f38";
  } else if (coat === "apron") {
    outfit = residentId === "resident:guild_maid" ? "#3b4876" : mixHex(mainHex, "#ffffff", 0.2);
    apron = "#faf8f4";
  } else if (coat === "trench") {
    outfit = mixHex(mainHex, "#c4a47c", 0.58);
    collar = "#2f3a4d";
  } else if (coat === "fire") {
    outfit = mixHex(mainHex, "#b91c1c", 0.4);
    collar = "#facc15";
    pants = "#2d3340";
  } else if (coat === "overalls") {
    outfit = "#f5f1e8";
    apron = mixHex(mainHex, "#3b5998", 0.45);
  } else if (coat === "ninja") {
    outfit = "#27293d";
    collar = mainHex;
    pants = "#1e2030";
  } else if (coat === "pilot") {
    outfit = mixHex(mainHex, "#1e3a5f", 0.55);
    collar = "#f8fafc";
  }

  return {
    roleId,
    residentId,
    color: mainHex,
    outfit,
    outfitHi: shadeHex(outfit, 24),
    outfitLo: shadeHex(outfit, -26),
    collar,
    apron,
    apronHi: apron ? shadeHex(apron, 18) : "",
    pants,
    skin,
    hair,
    hairHi,
    hairStyle,
    eyeStyle,
    coat,
    hatKind,
    beardKind,
    detail,
  };
}

function bakeColleagueSprite(
  p,
  dir,
  mode,
  frameIdx,
  carryCup,
  forceBlink = false,
  ink = DEFAULT_INK,
  targetCanvas = null,
  targetCtx = null,
  offsetX = 0,
  offsetY = 0,
) {
  const b = createPixelBuffer(COLLEAGUE_CELL_W, COLLEAGUE_CELL_H, targetCanvas, targetCtx, offsetX, offsetY);
  const isSit = mode === "sit" || mode === "type" || mode === "nap";
  const isType = mode === "type";
  const isWalk = mode === "walk";
  const isChat = mode === "chat";
  const isCheer = mode === "cheer";
  const isNap = mode === "nap";

  const step = isWalk ? (frameIdx % 4) : 0;
  // Keep the head and planted foot steady. A whole-sprite pixel jump can
  // reverse the apparent direction of a slow diagonal step at high zoom.
  const bob = isCheer && frameIdx % 2 === 1 ? -1 : 0;
  const shoulderLift = (mode === "idle" || mode === "sit") && frameIdx === 1 ? -1 : 0;
  const sitY = isSit ? 3 : 0;
  const hy = 5 + bob + sitY + (isNap ? 1 : 0);
  const ty = 15 + bob + sitY;

  const skinLo = shadeHex(p.skin, -16);
  const cheek = "#ee9e92";

  // ---- Legs & Shoes ----
  if (!isSit) {
    const lOff = step === 1 ? -1 : step === 3 ? 1 : 0;
    const rOff = -lOff;
    if (dir === "left" || dir === "right") {
      const backX = 9 - 2 * lOff;
      const frontX = 10 + 2 * lOff;
      b.rect(backX, ty + 7, 3, 5, shadeHex(p.pants, -12));
      b.rect(backX, ty + 11 + Math.min(0, rOff), 3, 2, "#3f4654");
      b.rect(frontX, ty + 7, 3, 5, p.pants);
      b.rect(frontX, ty + 11 + Math.min(0, lOff), 4, 2, "#f3f1eb");
    } else {
      b.rect(7, ty + 7 + Math.min(0, lOff), 3, 5, p.pants);
      b.rect(12, ty + 7 + Math.min(0, rOff), 3, 5, p.pants);
      b.rect(7, ty + 11 + Math.min(0, lOff), 3, 2, "#f3f1eb");
      b.rect(12, ty + 11 + Math.min(0, rOff), 3, 2, "#f3f1eb");
    }
  } else {
    b.rect(7, ty + 7, 8, 3, p.pants);
    b.rect(7, ty + 9, 3, 2, "#f3f1eb");
    b.rect(12, ty + 9, 3, 2, "#f3f1eb");
  }

  // ---- Torso & Outfit ----
  if (dir === "left" || dir === "right") {
    b.roundRect(7, ty, 8, 8, p.outfit);
    b.rect(8, ty + 1, 5, 2, p.outfitHi);
    b.rect(8, ty + 6, 6, 2, p.outfitLo);
  } else {
    b.roundRect(6, ty, 10, 8, p.outfit);
    b.rect(7, ty + 1, 8, 2, p.outfitHi);
    b.rect(7, ty + 6, 8, 2, p.outfitLo);
  }

  if (dir !== "up") {
    if (p.collar) b.rect(9, ty, 4, 2, p.collar);
    if (p.coat === "cafe" || p.coat === "apron" || p.coat === "overalls") {
      const ac = p.apron || p.outfitLo;
      b.rect(7, ty + 2, 8, 6, ac);
      b.rect(8, ty + 2, 6, 1, p.apronHi || shadeHex(ac, 14));
      b.rect(8, ty, 1, 2, ac);
      b.rect(13, ty, 1, 2, ac);
      if (p.coat === "cafe" || p.coat === "overalls") {
        b.px(8, ty + 2, "#eab354");
        b.px(13, ty + 2, "#eab354");
      }
      b.rect(9, ty + 5, 4, 2, shadeHex(ac, -16));
    } else if (p.coat === "trench") {
      b.rect(9, ty, 4, 3, p.collar);
      b.rect(7, ty + 5, 8, 1, p.outfitLo);
      b.px(10, ty + 5, "#eab354");
    } else if (p.coat === "chef") {
      b.rect(7, ty + 4, 8, 4, "#f9f7f2");
      b.px(9, ty + 2, p.color);
      b.px(12, ty + 2, p.color);
    } else if (p.coat === "labcoat") {
      b.rect(10, ty + 2, 2, 6, p.color);
      if (p.detail === "stethoscope") {
        b.px(8, ty + 2, "#475569");
        b.px(13, ty + 2, "#475569");
        b.rect(9, ty + 3, 4, 1, "#64748b");
      }
    } else if (p.coat === "fire") {
      b.rect(6, ty + 4, 10, 1, "#facc15");
      b.rect(6, ty + 6, 10, 1, "#facc15");
    } else if (p.coat === "robe") {
      b.rect(8, ty + 1, 6, 1, "#fbbf24");
      b.rect(10, ty + 2, 2, 6, "#fde68a");
    } else if (p.coat === "spacesuit") {
      b.rect(7, ty + 3, 8, 2, p.color);
      b.px(10, ty + 3, "#38bdf8");
    } else if (p.coat === "jersey") {
      b.rect(8, ty + 3, 6, 2, "#ffffff");
    } else if (p.coat === "pilot") {
      b.px(7, ty + 1, "#fbbf24");
      b.px(14, ty + 1, "#fbbf24");
      b.rect(10, ty + 2, 2, 4, "#1e293b");
    } else if (p.coat === "ninja") {
      b.rect(7, ty + 1, 8, 2, p.color);
      b.px(14, ty + 2, p.color);
    } else if (p.detail === "strap") {
      b.px(8, ty + 1, "#92623a");
      b.px(9, ty + 2, "#92623a");
      b.px(10, ty + 3, "#92623a");
      b.px(11, ty + 4, "#92623a");
      b.px(12, ty + 5, "#92623a");
    } else if (p.detail === "camera") {
      b.rect(9, ty + 3, 4, 3, "#334155");
      b.px(10, ty + 4, "#38bdf8");
    }
  } else if (p.apron) {
    b.rect(7, ty + 4, 8, 1, p.apron);
    b.rect(10, ty + 5, 2, 2, p.apron);
  }

  // ---- Arms & Hands ----
  const armSwing = isWalk ? (step === 1 ? 1 : step === 3 ? -1 : 0) : 0;
  const armY = ty + shoulderLift;
  const typeL = isType ? (frameIdx % 2 === 0 ? -1 : 0) : 0;
  const typeR = isType ? (frameIdx % 2 === 1 ? -1 : 0) : 0;
  const waveR = isChat && frameIdx % 2 === 1 ? -2 : 0;

  if (isCheer) {
    b.rect(4, ty - 3, 2, 5, p.outfitHi);
    b.rect(4, ty - 4, 2, 2, p.skin);
    b.rect(16, ty - 3, 2, 5, p.outfitHi);
    b.rect(16, ty - 4, 2, 2, p.skin);
  } else if (dir === "down" || dir === "up") {
    b.rect(4, armY + 1 + armSwing + typeL, 2, 5, p.outfitLo);
    b.rect(4, armY + 5 + armSwing + typeL, 2, 2, p.skin);
    b.rect(16, armY + 1 - armSwing + typeR + waveR, 2, 5, p.outfitLo);
    b.rect(16, armY + 5 - armSwing + typeR + waveR, 2, 2, p.skin);
  } else if (dir === "left") {
    b.rect(6, armY + 2 + armSwing, 2, 5, p.outfitHi);
    b.rect(6, armY + 6 + armSwing, 2, 2, p.skin);
  } else {
    b.rect(14, armY + 2 + armSwing, 2, 5, p.outfitHi);
    b.rect(14, armY + 6 + armSwing, 2, 2, p.skin);
  }

  if (carryCup && !isType && !isCheer) {
    const mx = dir === "left" ? 3 : 16;
    const my = armY + 3;
    b.rect(mx, my, 4, 4, "#ffffff");
    b.rect(mx + 1, my, 2, 1, "#7b4f32");
    b.px(mx + 3, my + 1, "#dce3ee");
  }

  // ---- Head & Expressive Face (including natural blink frame!) ----
  b.roundRect(6, hy + 1, 10, 9, p.skin);
  b.rect(7, hy + 9, 8, 1, skinLo);

  if (dir === "up") {
    b.roundRect(5, hy, 12, 9, p.hair);
    b.rect(7, hy + 1, 8, 2, p.hairHi);
    if (p.hairStyle === "wavy" || p.hairStyle === "twintails") {
      b.rect(5, hy + 7, 12, 4, p.hair);
    } else if (p.hairStyle === "bun") {
      b.rect(8, hy - 2, 6, 3, p.hair);
      b.rect(9, hy - 2, 4, 1, p.hairHi);
    } else if (p.hairStyle === "ponytail") {
      b.rect(9, hy + 6, 4, 5, p.hair);
    }
  } else if (dir === "down") {
    b.roundRect(5, hy - 1, 12, 5, p.hair);
    b.rect(7, hy, 8, 2, p.hairHi);
    b.rect(5, hy + 2, 2, 5, p.hair);
    b.rect(15, hy + 2, 2, 5, p.hair);

    if (p.hairStyle === "bun") {
      b.rect(8, hy - 3, 6, 3, p.hair);
      b.rect(9, hy - 3, 4, 1, p.hairHi);
    } else if (p.hairStyle === "wavy") {
      b.rect(4, hy + 3, 2, 8, p.hair);
      b.rect(16, hy + 3, 2, 8, p.hair);
    } else if (p.hairStyle === "twintails") {
      b.rect(3, hy + 3, 2, 7, p.hair);
      b.rect(17, hy + 3, 2, 7, p.hair);
    } else if (p.hairStyle === "bob") {
      b.rect(5, hy + 4, 2, 4, p.hair);
      b.rect(15, hy + 4, 2, 4, p.hair);
    } else if (p.hairStyle === "spiky") {
      b.px(7, hy - 2, p.hair);
      b.px(11, hy - 2, p.hair);
      b.px(14, hy - 2, p.hair);
    } else if (p.hairStyle === "sidepart") {
      b.px(10, hy + 3, p.skin);
    }

    if (isNap || forceBlink) {
      b.rect(8, hy + 6, 2, 1, ink);
      b.rect(12, hy + 6, 2, 1, ink);
    } else if (p.eyeStyle === "shades") {
      b.rect(7, hy + 5, 4, 2, "#1e293b");
      b.rect(11, hy + 5, 4, 2, "#1e293b");
      b.px(8, hy + 5, "#93c5fd");
      b.px(12, hy + 5, "#93c5fd");
    } else {
      b.rect(8, hy + 5, 2, 2, ink);
      b.rect(12, hy + 5, 2, 2, ink);
      b.px(8, hy + 5, "#ffffff");
      b.px(12, hy + 5, "#ffffff");
    }
    b.px(7, hy + 7, cheek);
    b.px(14, hy + 7, cheek);

    if (p.eyeStyle === "glasses" || p.eyeStyle === "goldglasses") {
      const gc = p.eyeStyle === "goldglasses" ? "#c99a4a" : "#2a3346";
      b.rect(7, hy + 4, 4, 1, gc);
      b.rect(11, hy + 4, 4, 1, gc);
      b.rect(7, hy + 7, 4, 1, gc);
      b.rect(11, hy + 7, 4, 1, gc);
      b.px(7, hy + 5, gc); b.px(7, hy + 6, gc);
      b.px(14, hy + 5, gc); b.px(14, hy + 6, gc);
      b.px(10, hy + 5, "#93c5fd"); b.px(11, hy + 5, "#93c5fd");
    }

    if (p.beardKind === "mustache") {
      b.rect(9, hy + 8, 4, 1, p.hair);
    } else if (p.beardKind === "beard") {
      b.rect(8, hy + 8, 6, 2, p.hair);
    }
    if (p.hatKind === "ninja") {
      b.rect(6, hy + 7, 10, 3, "#1f2436");
    }
  } else {
    const flip = dir === "left";
    b.roundRect(5, hy - 1, 12, 5, p.hair);
    b.rect(7, hy, 8, 2, p.hairHi);
    if (flip) {
      b.rect(11, hy + 2, 6, 6, p.hair);
      if (isNap || forceBlink) b.rect(7, hy + 6, 2, 1, ink);
      else { b.rect(7, hy + 5, 2, 2, ink); b.px(7, hy + 5, "#ffffff"); }
      b.px(7, hy + 7, cheek);
      if (p.eyeStyle === "glasses" || p.eyeStyle === "goldglasses") b.rect(6, hy + 4, 4, 1, "#2a3346");
      if (p.eyeStyle === "shades") b.rect(6, hy + 5, 4, 2, "#1e293b");
      if (p.hairStyle === "wavy" || p.hairStyle === "ponytail") b.rect(14, hy + 5, 3, 6, p.hair);
    } else {
      b.rect(5, hy + 2, 6, 6, p.hair);
      if (isNap || forceBlink) b.rect(13, hy + 6, 2, 1, ink);
      else { b.rect(13, hy + 5, 2, 2, ink); b.px(14, hy + 5, "#ffffff"); }
      b.px(14, hy + 7, cheek);
      if (p.eyeStyle === "glasses" || p.eyeStyle === "goldglasses") b.rect(12, hy + 4, 4, 1, "#2a3346");
      if (p.eyeStyle === "shades") b.rect(12, hy + 5, 4, 2, "#1e293b");
      if (p.hairStyle === "wavy" || p.hairStyle === "ponytail") b.rect(5, hy + 5, 3, 6, p.hair);
    }
    if (p.hairStyle === "bun") b.rect(8, hy - 3, 6, 3, p.hair);
  }

  // ---- Signature Profession & Resident Headwear ----
  switch (p.hatKind) {
    case "chef":
      b.roundRect(6, hy - 5, 10, 5, "#fbfaf6");
      b.rect(5, hy - 4, 12, 3, "#ffffff");
      b.rect(7, hy - 1, 8, 2, "#e4dfd3");
      b.px(9, hy - 4, "#e8e4da"); b.px(12, hy - 4, "#e8e4da");
      break;
    case "detective":
      b.roundRect(5, hy - 3, 12, 4, "#5a667a");
      b.rect(7, hy - 3, 8, 2, "#758399");
      b.rect(dir === "left" ? 4 : dir === "right" ? 7 : 6, hy, 11, 1, "#3b4454");
      break;
    case "wizard":
      b.rect(4, hy - 1, 14, 2, p.color);
      b.rect(6, hy - 3, 10, 2, shadeHex(p.color, -12));
      b.rect(8, hy - 5, 6, 2, p.color);
      b.rect(10, hy - 6, 3, 2, shadeHex(p.color, 18));
      b.px(11, hy - 2, "#fbbf24");
      break;
    case "beret":
      b.roundRect(5, hy - 3, 12, 4, p.color);
      b.rect(6, hy - 3, 8, 1, shadeHex(p.color, 22));
      b.px(11, hy - 4, shadeHex(p.color, -18));
      break;
    case "nurse":
      b.rect(7, hy - 3, 8, 3, "#ffffff");
      b.px(10, hy - 2, "#ef4444");
      b.px(11, hy - 2, "#ef4444");
      break;
    case "goggles":
      b.rect(6, hy - 1, 10, 2, "#64748b");
      b.rect(7, hy - 1, 3, 2, "#38bdf8");
      b.rect(12, hy - 1, 3, 2, "#38bdf8");
      break;
    case "astronaut":
      b.roundRect(5, hy - 2, 12, 11, "#f1f5f9");
      if (dir !== "up") {
        b.roundRect(7, hy + 2, 8, 5, "#38bdf8");
        b.rect(8, hy + 3, 4, 2, "#bae6fd");
      }
      break;
    case "headphones":
      b.rect(5, hy - 2, 12, 1, "#334155");
      b.rect(4, hy + 3, 2, 4, p.color);
      b.rect(16, hy + 3, 2, 4, p.color);
      break;
    case "fire":
      b.roundRect(5, hy - 3, 12, 4, "#dc2626");
      b.rect(4, hy, 14, 1, "#991b1b");
      b.rect(10, hy - 2, 2, 2, "#fbbf24");
      break;
    case "straw":
      b.rect(3, hy, 16, 2, "#eab354");
      b.roundRect(6, hy - 3, 10, 3, "#facc15");
      b.rect(6, hy - 1, 10, 1, p.color);
      break;
    case "hardhat":
      b.roundRect(5, hy - 3, 12, 4, "#facc15");
      b.rect(4, hy, 14, 1, "#ca8a04");
      b.rect(9, hy - 3, 4, 2, "#fef08a");
      break;
    case "pilot":
      b.roundRect(5, hy - 3, 12, 4, "#1e3a5f");
      b.rect(5, hy, 12, 1, "#0f172a");
      b.rect(9, hy - 2, 4, 1, "#fbbf24");
      break;
    case "courier":
    case "postman":
    case "barista": {
      const hc = p.hatKind === "postman" ? "#2e8b7d" : p.color;
      b.roundRect(5, hy - 3, 12, 4, hc);
      b.rect(dir === "left" ? 4 : 7, hy, 10, 1, shadeHex(hc, -26));
      if (p.hatKind === "postman") b.px(10, hy - 2, "#fbbf24");
      break;
    }
    case "headband":
      b.rect(5, hy + 1, 12, 2, p.color);
      b.px(10, hy + 1, "#ffffff");
      break;
    case "bow":
      b.rect(7, hy - 2, 3, 2, p.color);
      b.rect(12, hy - 2, 3, 2, p.color);
      b.rect(10, hy - 1, 2, 1, "#ffffff");
      break;
    case "maid":
      b.rect(6, hy - 2, 10, 2, "#ffffff");
      b.px(7, hy - 3, "#ffffff");
      b.px(11, hy - 3, "#ffffff");
      b.px(14, hy - 3, "#ffffff");
      break;
    case "ninja":
      b.rect(5, hy + 1, 12, 2, p.color);
      b.rect(9, hy + 1, 4, 1, "#cbd5e1");
      break;
    default:
      if (p.roleId === "wizard") b.px(14, hy + 1, "#fbbf24");
      break;
  }

  b.outline(ink);
  return b.canvas;
}

const COLLEAGUE_CELL_W = 22;
const COLLEAGUE_CELL_H = 30;
const COLLEAGUE_FRAMES_PER_DIR = 31;
const COLLEAGUE_ATLAS_W = COLLEAGUE_CELL_W * COLLEAGUE_FRAMES_PER_DIR;
const COLLEAGUE_ATLAS_H = COLLEAGUE_CELL_H * 4; // 120

function bakeColleagueSheet(profile, ink) {
  return {
    profile,
    ink,
    atlas: null,
    atlasCtx: null,
    baked: new Uint8Array(4 * COLLEAGUE_FRAMES_PER_DIR),
  };
}

function getColleagueFrameIdx(sheet, dir, mode, frameIdx, carryCup, forceBlink = false) {
  let dIdx = 0;
  let canonDir = "down";
  if (dir === "up") {
    dIdx = 1;
    canonDir = "up";
  } else if (dir === "left") {
    dIdx = 2;
    canonDir = "left";
  } else if (dir === "right") {
    dIdx = 3;
    canonDir = "right";
  }

  // Blink and breathing are independent. Keep the exact same pose behind
  // closed eyes, including when facing away or wearing opaque sunglasses.
  const effBlink = mode === "nap" || (forceBlink && canonDir !== "up" && sheet.profile.eyeStyle !== "shades");
  const f = frameIdx;
  let slot = 0;
  if (mode === "idle" || mode === "sit") {
    slot = (mode === "sit" ? 16 : 0) + (carryCup ? 4 : 0) + (effBlink ? 2 : 0) + (f & 1);
  } else if (mode === "walk") {
    slot = (carryCup ? 12 : 8) + (f & 3);
  } else if (mode === "type") {
    slot = 24 + (f & 1);
  } else if (mode === "chat") {
    slot = 26 + (f & 1);
  } else if (mode === "cheer") {
    slot = 28 + (f & 1);
  } else {
    slot = 30; // nap
  }

  if (!sheet.atlas || sheet.atlas.width === 0 || sheet.atlas.height === 0) {
    sheet.atlas = makeOffscreenCanvas(COLLEAGUE_ATLAS_W, COLLEAGUE_ATLAS_H);
    sheet.atlasCtx = sheet.atlas.getContext("2d") || createNoopCtx(COLLEAGUE_ATLAS_W, COLLEAGUE_ATLAS_H);
    sheet.atlasCtx.imageSmoothingEnabled = false;
    sheet.baked.fill(0);
  }

  const idx = dIdx * COLLEAGUE_FRAMES_PER_DIR + slot;
  if (!sheet.baked[idx]) {
    const sx = slot * COLLEAGUE_CELL_W;
    const sy = dIdx * COLLEAGUE_CELL_H;
    bakeColleagueSprite(
      sheet.profile,
      canonDir,
      mode,
      f,
      carryCup,
      effBlink,
      sheet.ink,
      sheet.atlas,
      sheet.atlasCtx,
      sx,
      sy,
    );
    sheet.baked[idx] = 1;
  }
  return idx;
}

function releaseColleagueSheet(sheet) {
  if (!sheet) return;
  releaseCanvas(sheet.atlas);
  sheet.atlas = null;
  sheet.atlasCtx = null;
  sheet.baked.fill(0);
}

function releaseThemeSprites(spritesObj) {
  if (!spritesObj || typeof spritesObj !== "object") return;
  for (const [k, v] of Object.entries(spritesObj)) {
    if (k === "getPlantFrames" || !v) continue;
    if (k === "trophies" && typeof v === "object") {
      for (const tc of Object.values(v)) releaseCanvas(tc);
    } else if (k === "plants" && typeof v === "object") {
      for (const byPot of Object.values(v)) {
        if (!byPot || typeof byPot !== "object") continue;
        for (const frames of Object.values(byPot)) {
          if (Array.isArray(frames)) {
            for (const fc of frames) releaseCanvas(fc);
          }
        }
      }
      spritesObj.plants = {};
    } else if (typeof v === "object" && "width" in v && "height" in v) {
      releaseCanvas(v);
    }
  }
}

// ============================================================================
// Shared Module-Level Immutable Sprite/Stamp/Sheet Caches (Persisted Across Switches!)
// ============================================================================

const MAX_THEME_SPRITE_CACHE = 8;
const MAX_SHEET_CACHE = 48;
let sharedCanvasEnv = null;
let sharedGlowStamps = null;
const sharedThemeSpritesCache = new Map();
const sharedColleagueSheetCache = new Map();

function syncSharedCanvasEnv() {
  const env =
    typeof document !== "undefined" && typeof document.createElement === "function"
      ? document
      : typeof OffscreenCanvas !== "undefined"
        ? OffscreenCanvas
        : "noop";
  if (env !== sharedCanvasEnv) {
    sharedCanvasEnv = env;
    sharedGlowStamps = null;
    sharedThemeSpritesCache.clear();
    sharedColleagueSheetCache.clear();
  }
}

function getSharedGlowStamps() {
  syncSharedCanvasEnv();
  if (!sharedGlowStamps) sharedGlowStamps = bakeGlowStamps();
  return sharedGlowStamps;
}

function getSharedThemeSprites(themeId, theme) {
  syncSharedCanvasEnv();
  const ink = theme?.colors?.ink || DEFAULT_INK;
  const key = `${themeId || "default"}|${ink}`;
  let cached = sharedThemeSpritesCache.get(key);
  if (cached) {
    if (sharedThemeSpritesCache.size > 1) {
      sharedThemeSpritesCache.delete(key);
      sharedThemeSpritesCache.set(key, cached);
    }
    return cached;
  }
  if (sharedThemeSpritesCache.size >= MAX_THEME_SPRITE_CACHE) {
    const oldest = sharedThemeSpritesCache.keys().next().value;
    if (oldest !== undefined) {
      const evicted = sharedThemeSpritesCache.get(oldest);
      sharedThemeSpritesCache.delete(oldest);
      releaseThemeSprites(evicted);
    }
  }
  cached = bakeThemeSprites(theme);
  sharedThemeSpritesCache.set(key, cached);
  return cached;
}

function getSharedColleagueSheet(key, roleId, hex, spec, residentTag, ink) {
  syncSharedCanvasEnv();
  let sheet = sharedColleagueSheetCache.get(key);
  if (sheet) {
    if (sharedColleagueSheetCache.size > 1) {
      sharedColleagueSheetCache.delete(key);
      sharedColleagueSheetCache.set(key, sheet);
    }
    return sheet;
  }
  if (sharedColleagueSheetCache.size >= MAX_SHEET_CACHE) {
    const oldest = sharedColleagueSheetCache.keys().next().value;
    if (oldest !== undefined) {
      const evicted = sharedColleagueSheetCache.get(oldest);
      sharedColleagueSheetCache.delete(oldest);
      releaseColleagueSheet(evicted);
    }
  }
  const profile = buildColleagueVisualProfile(roleId, hex, spec, residentTag);
  sheet = bakeColleagueSheet(profile, ink);
  sharedColleagueSheetCache.set(key, sheet);
  return sheet;
}

// ============================================================================
// Layered Exterior Vista Static Geometry
// ============================================================================

const SKY_STARS = Array.from({ length: 48 }, (_, i) => ({
  x: 20 + ((i * 53) % (WORLD_W - 40)),
  y: 20 + ((i * 19) % 34),
  phase: i * 1.3,
  wide: i % 9 === 0,
}));
const STAR_ALPHA_BUCKETS = Object.freeze([0.22, 0.48, 0.74, 0.96]);
const starBucketScratch = new Uint8Array(SKY_STARS.length);

// Multi-depth layered parallax clouds (distant wispy + extra mid deck + foreground fluffy)
const CLOUDS_FAR = [
  { x: 24, y: 19, w: 26, spd: 1.1 },
  { x: 210, y: 18, w: 32, spd: 0.9 },
  { x: 412, y: 20, w: 28, spd: 1.2 },
  { x: 618, y: 19, w: 30, spd: 1.0 },
];
const CLOUDS_MID = [
  { x: 0, y: 21, w: 48, spd: 1.8 },
  { x: 112, y: 20, w: 54, spd: 1.6 },
  { x: 248, y: 22, w: 50, spd: 1.9 },
  { x: 378, y: 19, w: 56, spd: 1.5 },
  { x: 506, y: 22, w: 46, spd: 1.7 },
  { x: 626, y: 20, w: 50, spd: 1.6 },
];
const CLOUDS_NEAR = [
  { x: 52, y: 24, w: 32, spd: 3.1 },
  { x: 184, y: 22, w: 38, spd: 2.3 },
  { x: 336, y: 27, w: 28, spd: 3.5 },
  { x: 472, y: 23, w: 36, spd: 2.6 },
  { x: 628, y: 24, w: 34, spd: 2.8 },
];

const FAR_TOWERS = [
  { x: 18, w: 34, h: 32 }, { x: 84, w: 40, h: 38 }, { x: 164, w: 36, h: 34 },
  { x: 236, w: 42, h: 42 }, { x: 314, w: 38, h: 35 }, { x: 392, w: 44, h: 40 },
  { x: 474, w: 36, h: 36 }, { x: 536, w: 44, h: 30 }, { x: 616, w: 42, h: 38 },
  { x: 672, w: 44, h: 33 },
];

const CITY_TOWERS = [
  { x: 20, w: 24, h: 26 }, { x: 48, w: 18, h: 19 }, { x: 72, w: 28, h: 32 },
  { x: 106, w: 20, h: 22 }, { x: 142, w: 30, h: 35 }, { x: 178, w: 22, h: 24 },
  { x: 216, w: 26, h: 29 }, { x: 250, w: 32, h: 37 }, { x: 288, w: 20, h: 22 },
  { x: 326, w: 28, h: 31 }, { x: 362, w: 24, h: 26 }, { x: 400, w: 32, h: 36 },
  { x: 440, w: 22, h: 24 }, { x: 476, w: 28, h: 31 }, { x: 512, w: 26, h: 28 },
  { x: 546, w: 34, h: 24 }, { x: 628, w: 24, h: 31 }, { x: 656, w: 26, h: 25 },
  { x: 684, w: 28, h: 34 },
];

// Pre-partitioned skyline window coords by (color × 4 twinkle phase groups) for minimal state churn at night
const CITY_WIN_COLORS = Object.freeze(["#ffe396", "#a3d6ff", "#f472b6"]);
const CITY_WIN_ALPHA_MULT = Object.freeze([1.0, 0.80, 0.88]);
const CITY_WIN_PHASE_OFFSETS = Object.freeze([0.0, 1.55, 3.10, 4.65]);
const cityWinTwinkleScratch = new Float32Array(4);

function buildCityWindowBatches(isLoft) {
  const wy = 16;
  const wh = 60;
  const colorCount = isLoft ? 3 : 2;
  const raw = Array.from({ length: colorCount }, () => [[], [], [], []]);
  for (let i = 0; i < CITY_TOWERS.length; i++) {
    const t = CITY_TOWERS[i];
    const h = isLoft ? Math.min(wh - 6, t.h + 8) : t.h;
    const ty = wy + wh - h;
    for (let wyi = ty + 4; wyi < wy + wh - 5; wyi += 5) {
      for (let wxi = t.x + 3; wxi < t.x + t.w - 4; wxi += 5) {
        const hash = (i * 17 + wxi * 7 + wyi * 13) % 11;
        if (hash < 6) {
          const ci = isLoft && hash === 4 ? 2 : (hash % 2 === 0 ? 0 : 1);
          const pi = (i + wxi) & 3;
          raw[ci][pi].push(wxi, wyi);
        }
      }
    }
  }
  return raw.map((phases) => phases.map((arr) => Int16Array.from(arr)));
}

const CITY_WINDOWS_NORMAL = buildCityWindowBatches(false);
const CITY_WINDOWS_LOFT = buildCityWindowBatches(true);

// ============================================================================
// Main Production Engine Factory (`createOfficeEnginePixel`)
// ============================================================================

/**
 * Create the Production Flat Top-Down 3/4 Pixel Modern Office Engine (`style: "pixel"`).
 * Implements 100% of `OfficeEngineAPI` from `shared/office-layout.ts`.
 *
 * @param {HTMLCanvasElement} canvas
 * @param {import("../../shared/office-layout").OfficeEngineOptions} [options={}]
 * @returns {import("../../shared/office-layout").OfficeEngineAPI & {
 *   setHudInsets(insets: { top: number, bottom: number }): void
 * }}
 */
export function createOfficeEnginePixel(canvas, options = {}) {
  if (!canvas || typeof canvas.getContext !== "function") {
    throw new Error("createOfficeEnginePixel requires a valid HTMLCanvasElement");
  }
  const ctx = canvas.getContext("2d", { alpha: false }) || canvas.getContext("2d");
  if (!ctx) throw new Error("Failed to acquire 2D rendering context");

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

  let layout = options.layout || generateOfficeLayout(
    options.groupId || "default-group",
    options.layoutSeed ?? 0,
    options.citizenCount ?? 4,
  );

  // Offscreen static & dynamic buffers (1:1 crisp logical pixel pipeline)
  const worldCanvas = makeOffscreenCanvas(WORLD_W, WORLD_H);
  const wctx = worldCanvas.getContext("2d", { alpha: true }) || createNoopCtx(WORLD_W, WORLD_H);
  wctx.imageSmoothingEnabled = false;

  const roomCache = makeOffscreenCanvas(WORLD_W, WORLD_H);
  const rctx = roomCache.getContext("2d", { alpha: true }) || createNoopCtx(WORLD_W, WORLD_H);
  rctx.imageSmoothingEnabled = false;

  const windowFrameCache = makeOffscreenCanvas(WORLD_W, 82);
  const fctx = windowFrameCache.getContext("2d", { alpha: true }) || createNoopCtx(WORLD_W, 82);
  fctx.imageSmoothingEnabled = false;

  const sunbeamCache = makeOffscreenCanvas(WORLD_W, 120);
  const sctx = sunbeamCache.getContext("2d", { alpha: true }) || createNoopCtx(WORLD_W, 120);
  sctx.imageSmoothingEnabled = false;

  const backdrop = makeOffscreenCanvas(1, 1);
  const bctx = backdrop.getContext("2d") || createNoopCtx(1, 1);
  let lastBackdropKey = "";

  // Shared module-level read-only glow/vignette stamps, theme sprites & lazy 22×30 colleague sheets
  const glowStamps = getSharedGlowStamps();
  let cachedThemeKey = `${layout.themeId || "default"}|${layout.theme?.colors?.ink || DEFAULT_INK}`;
  let sprites = getSharedThemeSprites(layout.themeId, layout.theme);
  let cachedBrassRodCol = shadeHex(layout.theme?.colors?.brass || "#eab354", -12);
  let deskOccupiedMask = 0;
  const initialCitizenHint =
    options.citizenCount !== undefined && Number.isFinite(Number(options.citizenCount))
      ? Math.max(0, Math.floor(Number(options.citizenCount)))
      : 0;
  let hasAppliedSnapshot = false;

  let wallClockCenter = null;
  let lastSunbeamKey = "";

  // Pathfinder & Anchor Reservation Registry adapted cleanly for OfficeLayout
  let pathfinder = null;
  let anchors = null;
  const residentHomeSlotIds = new Set();

  function buildPathfinderSpec(officeLayout) {
    const residentMap = {};
    for (const r of officeLayout.residentAnchors || []) {
      residentMap[r.residentId] = r;
    }
    const mr = officeLayout.meetingRoom;
    const virtualBuildings = mr
      ? [
          { id: "meeting_room_door_0", zone: "guild_board", doorTile: { tx: mr.door.gx, ty: mr.door.gy } },
          { id: "meeting_room_door_1", zone: "guild_board", doorTile: { tx: mr.door.gx + 1, ty: mr.door.gy } },
        ]
      : [];
    return {
      ...officeLayout,
      residentAnchors: residentMap,
      buildings: virtualBuildings,
    };
  }

  function rebuildNavigation() {
    const spec = buildPathfinderSpec(layout);
    residentHomeSlotIds.clear();
    for (const r of Object.values(spec.residentAnchors || {})) {
      const sid = typeof r === "string" ? r : r?.slotId || r?.homeSlotId;
      if (sid) residentHomeSlotIds.add(sid);
    }
    pathfinder = createTownPathfinder(spec);
    anchors = createAnchorReservationRegistry(spec, pathfinder);
  }

  rebuildNavigation();
  bakeRoomBaseCache(rctx, layout);
  wallClockCenter = bakeWindowFrameCache(fctx, layout);

  // ==========================================================================
  // World Simulation State & Zero-GC Pooled Queues
  // ==========================================================================

  const townState = {
    groupId: layout.groupId,
    groupName: typeof options.groupName === "string" ? options.groupName.trim() : "",
    townHour: 9.7,
    townDay: 1,
    dayPhase: computeOfficeDayPhase(9.7),
    scheduledRest: "none",
    dayCycleMs: DAY_CYCLE_DEFAULT_MS,
    weather: "sparkle_sun",
    vividness: "vivid",
    activeEvent: null,
    unreadChronicle: false,
    lastClockTickMs: 0,
  };

  const lit = createLightingState();
  const targetLit = createLightingState();
  sampleTargetLighting(townState.townHour, townState.weather, targetLit);
  copyLightingState(lit, targetLit);

  const actors = new Map();
  const pinnedIds = new Set();
  let trophies = [];
  let selectedNpcId = null;
  let focusedNpcId = null;
  let hoveredHit = null;
  let dragAssignGuide = null;

  const bubblesByActor = new Map();
  const activeScripts = [];
  const edgePointerHits = [];

  // Bounded `measureText` & bubble line-wrap caches (ZERO repeated measureText per frame!)
  const textWidthCache = new Map();
  const bubbleWrapCache = new Map();

  function measureTextWidth(targetCtx, rawText) {
    const str = String(rawText || "");
    if (!str) return 0;
    const key = `${targetCtx.font || ""}|${str}`;
    const cached = textWidthCache.get(key);
    if (cached !== undefined) return cached;
    const w = typeof targetCtx.measureText === "function"
      ? targetCtx.measureText(str).width
      : str.length * 7;
    if (textWidthCache.size >= MAX_TEXT_MEASURE_CACHE) {
      const oldest = textWidthCache.keys().next().value;
      if (oldest !== undefined) textWidthCache.delete(oldest);
    }
    textWidthCache.set(key, w);
    return w;
  }

  function getWrappedBubbleLines(targetCtx, rawText, maxWidth, maxLines) {
    const key = `${targetCtx.font || ""}|${maxWidth}|${maxLines}|${rawText}`;
    const cached = bubbleWrapCache.get(key);
    if (cached !== undefined) return cached;
    const lines = wrapTextLines(targetCtx, rawText, maxWidth, maxLines, measureTextWidth);
    let maxLw = 0;
    for (let li = 0; li < lines.length; li++) {
      maxLw = Math.max(maxLw, Math.ceil(measureTextWidth(targetCtx, lines[li])));
    }
    const entry = { lines, maxLw };
    if (bubbleWrapCache.size >= MAX_BUBBLE_WRAP_CACHE) {
      const oldest = bubbleWrapCache.keys().next().value;
      if (oldest !== undefined) bubbleWrapCache.delete(oldest);
    }
    bubbleWrapCache.set(key, entry);
    return entry;
  }

  // Pre-allocated pooled Y-sort queue & overlay scratch arrays (zero per-frame array/closure GC!)
  const renderQueue = [];
  let renderQueueLen = 0;
  const placedBubbleRects = [];
  const bubbleCandidates = [];

  function pushRenderItem(sortY, kind, ref, x = 0, y = 0, extra = 0) {
    let item = renderQueue[renderQueueLen];
    if (!item) {
      item = { sortY: 0, kind: 0, ref: null, x: 0, y: 0, extra: 0 };
      renderQueue[renderQueueLen] = item;
    }
    item.sortY = sortY;
    item.kind = kind;
    item.ref = ref;
    item.x = x;
    item.y = y;
    item.extra = extra;
    renderQueueLen++;
  }

  function sortRenderQueueInPlace() {
    for (let i = 1; i < renderQueueLen; i++) {
      const cur = renderQueue[i];
      const key = cur.sortY;
      let j = i - 1;
      while (j >= 0 && renderQueue[j].sortY > key) {
        renderQueue[j + 1] = renderQueue[j];
        j--;
      }
      renderQueue[j + 1] = cur;
    }
  }

  // Zero-GC Float32Array Particle & Dust Mote Pools (ALL 13 weather states!)
  const particles = new Float32Array(MAX_PARTICLES * PARTICLE_STRIDE);
  let particleCursor = 0;
  let brewBoostUntil = 0;
  let fireworksUntil = 0;
  let nextFireworkAt = 0;
  let lightningFlash = 0;
  let lightningAgeMs = 0;
  let lightningDurMs = 0;
  let lightningPeak = 0;
  let nextLightningAt = 0;

  const dustMotes = new Float32Array(MAX_DUST_MOTES * DUST_STRIDE);
  for (let i = 0; i < MAX_DUST_MOTES; i++) {
    const b = i * DUST_STRIDE;
    const mx = 32 + ((i * 29) % (WORLD_W - 64));
    let my = 84 + ((i * 41) % 248);
    // Keep motes strictly inside the L-shaped building (never floating in empty void below annex!)
    if (mx > MAIN_W - 22 && my > 192) my = 96 + ((i * 23) % 92);
    dustMotes[b] = mx;
    dustMotes[b + 1] = my;
    dustMotes[b + 2] = 1.7 + (i % 4) * 0.65;
    dustMotes[b + 3] = 0.55 + (i % 3) * 0.32;
    dustMotes[b + 4] = i * 0.87;
  }

  // Render & Viewport state (DPR capped <= 1.5 on mobile, <= 2 on desktop for rock-solid 60fps!)
  let isMobilePerf = detectMobilePerf();
  const getMaxDpr = () => (isMobilePerf || stripMode ? 1.5 : 2);
  let dpr = Math.min((typeof window !== "undefined" && window.devicePixelRatio) || 1, getMaxDpr());
  let viewportInsets = { top: 0, right: 0, bottom: 0, left: 0 };
  let hudInsets = { top: 0, right: 0, bottom: 0, left: 0 };
  // The mobile colleague sheet temporarily replaces the bottom controls.
  const visibleInsets = () => (
    stripMode || viewportInsets.top || viewportInsets.bottom || viewportInsets.left || viewportInsets.right
      ? viewportInsets : hudInsets
  );
  let isCameraDragging = false;
  let canvasCssW = 0;
  let canvasCssH = 0;
  let lastStablePortrait = null;
  let simTime = 0;
  let lastFrameMs = 0;
  let rafId = 0;
  let frameTimerId = 0;
  let running = false;
  let paused = false;
  let destroyed = false;
  let reducedMotion = prefersReducedMotion();
  let viewportDebounceTimer = 0;
  let lastViewportSummaryKey = "";
  let stripUserInteractedAt = 0;

  // Deterministic individualized desk micro-props + precomputed clear-space interior vignette props
  // (computed once on init & setLayout — ZERO per-frame collision checks or allocations!)
  let deskDecorById = new Map();
  let layoutExtraProps = [];
  function rebuildDeskDecor() {
    deskDecorById = new Map();
    const rng = createSeededRng((layout.seedHash ^ 0x3f2d) >>> 0);
    const mugCols = ["#ffffff", "#d47452", "#7ca382", "#e5b869", "#8ea7c7", "#c48ab5"];
    const noteCols = ["#fde68a", "#bfdbfe", "#fbcfe8", "#bbf7d0", "#fed7aa"];
    const fbMinX = layout.floorBounds.minX * TILE + 4;
    const fbMaxX = (layout.floorBounds.minX + layout.floorBounds.width) * TILE - 4;
    const fbMinY = layout.floorBounds.minY * TILE + 4;
    const fbMaxY = (layout.floorBounds.minY + layout.floorBounds.height) * TILE - 4;

    const roomBlocks = [];
    if (layout.meetingRoom) {
      const m = layout.meetingRoom;
      roomBlocks.push([m.gx * TILE - 2, m.gy * TILE - 2, (m.gx + m.gw) * TILE + 2, (m.gy + m.gh) * TILE + 4]);
    }
    if (layout.bedroom) {
      const br = layout.bedroom;
      roomBlocks.push([br.gx * TILE - 4, br.gy * TILE - 4, (br.gx + br.gw) * TILE + 4, (br.gy + br.gh) * TILE + 4]);
      if (br.door) {
        if (br.door.side === "west" || br.door.side === "east") {
          // Vertical doorway: keep main-office approach tiles (e.g. (36,8)&(36,9)) completely unobstructed!
          roomBlocks.push([
            br.door.approachX * TILE - 4,
            br.door.gy * TILE - 4,
            (br.door.approachX + 1) * TILE + 4,
            (br.door.gy + br.door.width) * TILE + 4,
          ]);
        } else {
          roomBlocks.push([
            br.door.gx * TILE - 2,
            br.door.approachY * TILE - 2,
            (br.door.gx + br.door.width) * TILE + 2,
            (br.door.approachY + 1) * TILE + 2,
          ]);
        }
      }
    }
    const hitsRoomBlock = (x0, y0, x1, y1) => {
      for (let ri = 0; ri < roomBlocks.length; ri++) {
        const rb = roomBlocks[ri];
        if (x1 > rb[0] && x0 < rb[2] && y1 > rb[1] && y0 < rb[3]) return true;
      }
      return false;
    };

    for (let i = 0; i < layout.desks.length; i++) {
      const d = layout.desks[i];
      const dx = d.gx * TILE;
      const dy = d.gy * TILE;
      const sideRoll = (i + ((rng() * 4) | 0)) % 4;
      const showPlant = i % 3 !== 1; // ~2/3 show a varied succulent/cactus, others show penCup + note/sideProp
      const wantTote = i % 3 === 0;
      let hasTote = false;
      let toteOnLeft = true;
      if (wantTote) {
        const leftClear = dx - 8 >= fbMinX &&
          !hitsRoomBlock(dx - 8, dy + 8, dx + 3, dy + 22) &&
          !layout.desks.some((o, oi) =>
            oi !== i && Math.abs(o.gy - d.gy) < 1.5 && Math.abs((o.gx * TILE + 46) - (dx - 4)) < 11,
          );
        const rightClear = dx + 54 <= fbMaxX &&
          !hitsRoomBlock(dx + 44, dy + 8, dx + 55, dy + 22) &&
          !layout.desks.some((o, oi) =>
            oi !== i && Math.abs(o.gy - d.gy) < 1.5 && Math.abs(o.gx * TILE - (dx + 48)) < 11,
          );
        if (leftClear) { hasTote = true; toteOnLeft = true; }
        else if (rightClear) { hasTote = true; toteOnLeft = false; }
      }
      deskDecorById.set(d.id, {
        mugCol: mugCols[(i + ((rng() * mugCols.length) | 0)) % mugCols.length],
        noteCol: noteCols[(i + ((rng() * noteCols.length) | 0)) % noteCols.length],
        bezelNoteCol: noteCols[(i + 2 + ((rng() * noteCols.length) | 0)) % noteCols.length],
        hasBezelNote: (i % 3 !== 2) || rng() > 0.4,
        hasPenCup: (i & 1) === 0 || !showPlant,
        plantKind: showPlant ? ((i + ((rng() * 3) | 0)) % 3) : -1,
        sidePropKind: sideRoll, // 0: laptop, 1: sketchbook, 2: headphones, 3: photo
        hasTote,
        toteOnLeft,
        useKanban: i % 5 === 4 || (d.screenTheme === "chart" && (i & 1) === 1),
      });
    }

    // Build obstacle footprint boxes [x0, y0, x1, y1] in logical pixels for subtle vignette props
    const obstacles = roomBlocks.slice();
    for (let i = 0; i < layout.desks.length; i++) {
      const d = layout.desks[i];
      obstacles.push([d.gx * TILE - 4, d.gy * TILE - 4, d.gx * TILE + 52, d.gy * TILE + 30]);
      obstacles.push([d.chairX * TILE - 2, d.chairY * TILE - 2, (d.chairX + 1) * TILE + 2, (d.chairY + 1) * TILE + 2]);
    }
    const eb = layout.espressoBar;
    if (eb) {
      obstacles.push([eb.credenza.gx * TILE, eb.credenza.gy * TILE - 2, (eb.credenza.gx + eb.credenza.gw) * TILE, eb.credenza.gy * TILE + 20]);
      obstacles.push([eb.counter.gx * TILE, eb.counter.gy * TILE - 2, eb.counter.gx * TILE + 96, eb.counter.gy * TILE + 22]);
      for (const st of eb.stools || []) {
        obstacles.push([st.gx * TILE - 1, st.gy * TILE - 1, (st.gx + 1) * TILE + 1, (st.gy + 1) * TILE + 1]);
      }
      if (eb.bistroTable) {
        const bx = eb.bistroTable.gx * TILE;
        const by = eb.bistroTable.gy * TILE;
        obstacles.push([bx - 16, by - 14, bx + 16, by + 12]);
        for (const bc of eb.bistroTable.chairs || []) {
          obstacles.push([bc.gx * TILE - 1, bc.gy * TILE - 1, (bc.gx + 1) * TILE + 1, (bc.gy + 1) * TILE + 1]);
        }
      }
    }
    const lg = layout.lounge;
    if (lg) {
      obstacles.push([lg.sofa.gx * TILE, lg.sofa.gy * TILE - 2, lg.sofa.gx * TILE + 64, lg.sofa.gy * TILE + 22]);
      obstacles.push([lg.coffeeTable.gx * TILE - 3, lg.coffeeTable.gy * TILE - 2, lg.coffeeTable.gx * TILE + 35, lg.coffeeTable.gy * TILE + 17]);
      for (const s of lg.seats || []) {
        obstacles.push([s.gx * TILE - 1, s.gy * TILE - 1, (s.gx + 1) * TILE + 1, (s.gy + 1) * TILE + 1]);
      }
    }
    if (layout.decor?.floorLamp) {
      const fl = layout.decor.floorLamp;
      obstacles.push([fl.gx * TILE, fl.gy * TILE, (fl.gx + 1) * TILE, (fl.gy + 1) * TILE]);
    }
    if (layout.whiteboard) {
      const wb = layout.whiteboard;
      obstacles.push([wb.gx * TILE - 2, wb.gy * TILE - 4, (wb.gx + wb.gw) * TILE + 2, wb.gy * TILE + 18]);
    }
    if (layout.trophyShelf) {
      const ts = layout.trophyShelf;
      obstacles.push([ts.gx * TILE - 4, ts.gy * TILE - 6, ts.gx * TILE + 68, ts.gy * TILE + 18]);
    }
    for (const p of layout.plants || []) {
      obstacles.push([p.gx * TILE - 2, p.gy * TILE - 2, (p.gx + 1) * TILE + 2, (p.gy + 1) * TILE + 2]);
    }
    const slotPoints = Object.values(layout.slots || {});

    const isFootprintClear = (x0, y0, w, h, checkSlots = true) => {
      const x1 = x0 + w;
      const y1 = y0 + h;
      if (x0 < fbMinX || x1 > fbMaxX || y0 < fbMinY || y1 > fbMaxY) return false;
      for (let i = 0; i < obstacles.length; i++) {
        const o = obstacles[i];
        if (x1 > o[0] && x0 < o[2] && y1 > o[1] && y0 < o[3]) return false;
      }
      if (checkSlots) {
        for (let i = 0; i < slotPoints.length; i++) {
          const sp = slotPoints[i];
          const sx = (sp.gx + 0.5) * TILE;
          const sy = (sp.gy + 0.5) * TILE;
          if (sx >= x0 - 4 && sx <= x1 + 4 && sy >= y0 - 4 && sy <= y1 + 4) return false;
        }
      }
      return true;
    };

    const placed = [];
    const tryPlace = (spriteKey, candidates, w, h, drawOffsetY, sortOffsetY, shadowW, checkSlots = true) => {
      for (let i = 0; i < candidates.length; i++) {
        const [cx, cy] = candidates[i];
        const rx = cx | 0;
        const ry = cy | 0;
        if (!isFootprintClear(rx, ry, w, h, checkSlots)) continue;
        placed.push({
          key: spriteKey,
          x: rx,
          y: (ry + drawOffsetY) | 0,
          sortY: ry + sortOffsetY,
          shadowX: (rx + 1) | 0,
          shadowY: (ry + h - 2) | 0,
          shadowW,
        });
        obstacles.push([rx - 1, ry - 1, rx + w + 1, ry + h + 1]);
        return true;
      }
      return false;
    };

    // 1) Woven rattan blanket basket tucked beside one sofa end (clear of seats/walkables)
    if (lg) {
      const sx = lg.sofa.gx * TILE;
      const sy = lg.sofa.gy * TILE;
      tryPlace("rattanBasket", [
        [sx - 14, sy + 7],
        [sx + 65, sy + 7],
        [sx - 13, sy + 1],
      ], 13, 12, -2, 11, 11, false);
    }
    // 2) Compact wooden floor magazine rack beside arched brass floor lamp
    if (layout.decor?.floorLamp) {
      const flx = layout.decor.floorLamp.gx * TILE;
      const fly = layout.decor.floorLamp.gy * TILE;
      tryPlace("magRack", [
        [flx + 17, fly + 3],
        [flx - 12, fly + 3],
        [flx + 2, fly + 17],
      ], 11, 11, -2, 10, 9, false);
    }
    // 3) Slim dual matte recycling/waste bin beside right (or left) end of back pantry credenza
    if (eb) {
      const crx = eb.credenza.gx * TILE;
      const cry = eb.credenza.gy * TILE;
      const crw = eb.credenza.gw * TILE;
      tryPlace("dualBin", [
        [crx + crw + 2, cry + 4],
        [crx - 16, cry + 4],
        [crx + crw - 12, cry + 22],
      ], 14, 14, -2, 13, 12, false);
      // 4) Cute A-frame mini chalkboard menu easel beside espresso island counter
      const cnx = eb.counter.gx * TILE;
      const cny = eb.counter.gy * TILE;
      tryPlace("menuEasel", [
        [cnx - 15, cny + 5],
        [cnx + 98, cny + 5],
        [cnx - 14, cny + 20],
        [cnx + 97, cny + 20],
      ], 14, 15, -3, 14, 12, true);
    }
    // 5) Subtle clear-corner wooden coat rack w/ cap + ceramic umbrella stand (strictly clear!)
    tryPlace("coatRack", [
      [fbMinX + 2, fbMaxY - 16],
      [fbMaxX - 16, fbMaxY - 16],
      [fbMinX + 2, fbMinY + 6],
      [fbMaxX - 16, fbMinY + 6],
    ], 14, 14, -16, 13, 11, true);

    layoutExtraProps = placed;
  }
  rebuildDeskDecor();

  // ==========================================================================
  // Camera Setup (Shared `createMapCamera`)
  // ==========================================================================

  function computeBaseOverviewScale(rect) {
    const w = Math.round(rect?.width || canvasCssW || 960);
    const h = Math.round(rect?.height || canvasCssH || 640);
    if (stripMode) {
      return clamp(h / 172, 0.85, 2.2);
    }
    const hudHeight = hudInsets.top + hudInsets.bottom;
    if (hudHeight) {
      const fitHeight = Math.max(1, h - hudHeight) / (ROOM_BOTTOM - ROOM_TOP);
      // On phones, keep the full floor depth and pan between rooms. Pinching
      // out can still reveal the entire floor plan, including the side wing.
      if (w < h) return fitHeight;
      const fitWidth = Math.max(1, w - 24) / (WORLD_W - 2 * ROOM_LEFT);
      return Math.min(fitWidth, fitHeight);
    }
    // Embedded canvases without the studio controls use their own framing.
    if (w < h) return Math.min(clamp((h * 0.55) / WORLD_H, 0.95, 1.25), h / WORLD_H);
    const padH = h < 480 ? 32 : 148;
    const zW = Math.max(80, w - 24) / (WORLD_W - 2 * ROOM_LEFT);
    const zH = Math.max(80, h - padH) / (WORLD_H - 12);
    return Math.max(0.75, Math.min(zW, zH));
  }

  function deskFocusX(width, scale) {
    // In the split layout the shared preset is in the aisle. When the two
    // banks won't fit, center the western bank instead of the empty aisle.
    if (layout.archetypeId === "panoramic" && width / scale < MAIN_W - 4 * TILE) {
      const west = layout.desks.filter((d) => d.gx * TILE < MAIN_W / 2);
      if (west.length) {
        const start = Math.min(...west.map((d) => d.gx));
        const end = Math.max(...west.map((d) => d.gx + d.gw));
        return (start + end) * TILE / 2;
      }
    }
    return (layout.cameraPresets?.desks?.gx ?? MAIN_W / (2 * TILE)) * TILE;
  }

  function overviewCenterX(width, height, scale) {
    if (stripMode || Math.round(width) >= Math.round(height) || !(hudInsets.top + hudInsets.bottom)) return WORLD_W / 2;
    const half = Math.min(WORLD_W / 2, width / (2 * scale));
    return clamp(deskFocusX(width, scale), half, WORLD_W - half);
  }

  function computeScaleLimits(rect) {
    const w = rect?.width || canvasCssW || 960;
    const h = rect?.height || canvasCssH || 640;
    const baseScale = computeBaseOverviewScale(rect);
    const fitWidthScale = Math.max(0.35, (w - 16) / WORLD_W);
    const minS = !stripMode && w < h
      ? Math.min(baseScale * 0.72, fitWidthScale)
      : baseScale * 0.72;
    const maxS = Math.max(3.6, baseScale * 2.5);
    return { baseScale, minS, maxS };
  }

  function isMobileInteractiveViewport(rect = null) {
    if (stripMode) return true;
    if (isMobilePerf) return true;
    const w = rect?.width || canvasCssW || (typeof window !== "undefined" ? window.innerWidth : 0) || 960;
    const h = rect?.height || canvasCssH || (typeof window !== "undefined" ? window.innerHeight : 0) || 640;
    return w <= 767 || w < h;
  }

  function syncCanvasCursor() {
    if (!canvas.style) return;
    if (hoveredHit) {
      canvas.style.cursor = "pointer";
    } else if (isCameraDragging) {
      canvas.style.cursor = "grabbing";
    } else {
      canvas.style.cursor = camera?.isPanEnabled?.() ? "grab" : "default";
    }
  }

  const camera = createMapCamera({
    minScale: 0.45,
    maxScale: 4.2,
    flyMinScale: 0.45,
    flyMaxScale: 3.8,
    wheelMode: "smooth",
    wheelCommitDelay: 120,
    inertiaPointers: "all",
    snapToDevicePixel: true,
    elasticGive: 68,
    enablePan: () => {
      if (stripMode) return true;
      const rect = camera?.getViewportRect?.();
      if (!isMobileInteractiveViewport(rect)) return false;
      const vis = camera?.getVisibleWorldBounds?.();
      if (!vis) return false;
      const s = cam.scale || 1;
      const insets = visibleInsets();
      const effW = Math.max(1, vis.viewportWidth - insets.left - insets.right);
      const effH = Math.max(1, vis.viewportHeight - insets.top - insets.bottom);
      return effW / s < WORLD_W - 2 * ROOM_LEFT - 4 || effH / s < ROOM_BOTTOM - ROOM_TOP - 4;
    },
    enableZoom: () => Boolean(stripMode) || isMobileInteractiveViewport(camera?.getViewportRect?.()),
    isActive: () => !destroyed && !paused,
    getViewportInsets: visibleInsets,
    getWorldBounds: () => {
      if (stripMode) {
        return {
          minX: 8,
          maxX: WORLD_W - 8,
          minY: 96,
          maxY: WORLD_H - 36,
          padX: 16,
          padY: 8,
        };
      }
      if (hudInsets.top || hudInsets.bottom) {
        return { minX: 0, maxX: WORLD_W, minY: ROOM_TOP, maxY: ROOM_BOTTOM, padX: 4 };
      }
      return { width: WORLD_W, height: WORLD_H, padX: 48, padY: 44 };
    },
    onGesture: () => {
      stripUserInteractedAt = nowPerfMs();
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
      if (stripMode || !camera.isZoomEnabled?.()) return;
      const isTouch = e?.pointerType === "touch";
      if (pickAt(clientX, clientY, isTouch)) return;
      const rect = camera.getViewportRect();
      if (!rect) return;
      const { baseScale, minS, maxS } = computeScaleLimits(rect);
      if (cam.scale > baseScale * 1.25) {
        resetCamera(true);
      } else {
        const wp = camera.screenToWorld(clientX, clientY);
        const targetScale = clamp(baseScale * 1.6, minS, maxS);
        camera.flyTo(wp.x, wp.y, targetScale, {
          duration: 300,
          minScale: minS,
          maxScale: maxS,
        });
      }
    },
    onGestureStart: () => {
      stripUserInteractedAt = nowPerfMs();
      if (hoveredHit) {
        hoveredHit = null;
        callbacks.onHoverChange?.(null);
      }
    },
  });
  const cam = camera.cam;

  // ==========================================================================
  // Sprite Sheet Resolver (20 Vega Professions + 3 Residents, Lazy-Cached)
  // ==========================================================================

  function resolveAvatarInfo(avatar, id, residentDef = null) {
    let info = null;
    if (resolveTownAvatar) {
      try {
        info = resolveTownAvatar(avatar, id);
      } catch {
        info = null;
      }
    }
    const roleId = info?.role || residentDef?.role || "coder";
    const hex = info?.hex || residentDef?.hex || "#3878fb";
    const spec = info?.sprite?.spec || residentDef?.spec || null;
    const ink = layout.theme.colors.ink || DEFAULT_INK;
    const residentTag = residentDef?.id || (String(id).startsWith("resident:") ? id : "");
    const key = `${roleId}|${hex}|${residentTag}|${ink}`;

    const sheet = getSharedColleagueSheet(key, roleId, hex, spec, residentTag, ink);
    return { roleId, hex, sheet };
  }

  // ==========================================================================
  // Actor Lifecycle, Reservations, Pathfinding & Smart Auto-Residents
  // ==========================================================================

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

  function getResidentAnchorSpec(residentId) {
    return (layout.residentAnchors || []).find((r) => r.residentId === residentId) || null;
  }

  function normalizeRestState(raw) {
    return raw === "nap" || raw === "sleep" ? raw : "none";
  }

  function findBedById(bedId) {
    if (!bedId || !layout.bedroom?.beds) return null;
    const beds = layout.bedroom.beds;
    for (let i = 0; i < beds.length; i++) {
      if (beds[i].id === bedId) return beds[i];
    }
    return null;
  }

  function isActorResting(a) {
    if (!a || a.kind === "resident") return false;
    return a.restState === "nap" || a.restState === "sleep" || a.activity === "nap" || a.activity === "sleep";
  }

  function getActorBed(a) {
    if (!a || a.kind !== "employee" || !a.bedId) return null;
    return findBedById(a.bedId);
  }

  function isActorTuckedInBed(a) {
    if (!a || a.moving || !isActorResting(a)) return null;
    return getActorBed(a);
  }

  function getActorVisualAnchor(a) {
    const bed = isActorTuckedInBed(a);
    if (bed) {
      return { x: bed.sleepX * TILE, y: bed.sleepY * TILE, inBed: true, bed };
    }
    return { x: a.x, y: a.y, inBed: false, bed: null };
  }

  function isBedSlotId(slotId) {
    return typeof slotId === "string" && slotId.startsWith("bedroom_bed_");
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
    if (a.moving || a.sleeping || isActorResting(a) || a.urgent) return false;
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
      if (slot.indoor || isBedSlotId(slot.id)) continue;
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
    const ts = layout.tileSize || TILE;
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
          !isBedSlotId(pref.id) &&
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

  function createOrUpdateActor(id, data, kind = "employee", nowMs = nowPerfMs(), updateOpts = null) {
    let actor = actors.get(id);
    const isNew = !actor;
    const fromIntent = Boolean(updateOpts?.fromIntent);
    const resAnchor = kind === "resident" ? getResidentAnchorSpec(id) : null;
    const avatarInfo = resolveAvatarInfo(data.avatar, id, kind === "resident" ? data : null);

    if (!actor) {
      const seed = hashString(id);
      const isResident = kind === "resident";
      const isManualSleep = !isResident && Boolean(data.sleeping);
      const startActivity = data.activity || data.defaultActivity || "idle";
      const rawStartRest = !isResident && data.restState !== undefined ? normalizeRestState(data.restState) : "none";
      const startRestState = isResident
        ? "none"
        : (rawStartRest !== "none"
            ? rawStartRest
            : (isManualSleep || startActivity === "sleep" ? "sleep" : startActivity === "nap" ? "nap" : "none"));
      const startBedId = !isResident && startRestState !== "none" && typeof data.bedId === "string" && data.bedId
        ? data.bedId
        : null;
      const startBed = startBedId ? findBedById(startBedId) : null;
      let startZone = resAnchor?.zone || data.zone || data.homeZone || (startBed ? "bedroom" : "plaza");
      let prefSlot = resAnchor?.slotId || data.slotId || data.homeSlotId || (startBed ? startBed.slotId : null);
      if (isResident) {
        if (startZone === "bedroom") startZone = "plaza";
        if (isBedSlotId(prefSlot)) prefSlot = null;
      }
      const startWakeOverride = !isResident && !isManualSleep && Number.isFinite(data.wakeOverrideUntil)
        ? data.wakeOverrideUntil
        : null;
      const rec = anchors.reserve(id, {
        zone: startZone,
        preferredSlotId: prefSlot,
        activity: startActivity,
        preferIndoor: startActivity === "sleeping_mode" || Boolean(startBed),
        allowResidentSlot: isResident,
      });

      const resMeta = isResident ? MODERN_RESIDENT_META[id] : null;
      actor = {
        id,
        kind,
        name: data.name || resMeta?.name || data.shortName || id,
        title: data.title || resMeta?.title || "",
        avatar: data.avatar || "",
        ownerId: data.ownerId || "",
        mine: Boolean(data.mine),
        roleId: avatarInfo.roleId,
        hex: avatarInfo.hex,
        sheet: avatarInfo.sheet,
        residentDef: isResident ? data : null,
        seed,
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
        restState: startRestState,
        bedId: startBedId,
        wakeOverrideUntil: startWakeOverride,
        wakeBounceUntilMs: 0,
        moodWeather: data.moodWeather || "sun",
        task: data.task || null,
        companionId: data.companionId || null,
        urgent: isRealTaskUrgent(data),
        x: rec.x,
        y: rec.y,
        dir: rec.facing || data.idleFacing || "down",
        path: [],
        pathIdx: 0,
        moving: false,
        running: false,
        yieldUntilMs: 0,
        dirHoldTimer: 0,
        smoothVx: 0,
        smoothVy: 0,
        isAmbientRoaming: false,
        ambientRoamed: false,
        ambientStrollAway: false,
        activeEncounter: false,
        activeEncounterUntil: 0,
        nextAmbientRoamAt: simTime + 14 + deterministicRoamJitterSec(seed),
        walkCycle: (seed % 100) * 0.06,
        typingPhase: (seed % 100) * 0.06,
        chatTimer: 0,
        carryCup: id === "resident:tavern_keeper" || rec.zone === "tavern" || startActivity === "sit_coffee",
        patrolIdx: 0,
        nextResidentActionAt: nowMs + (id === "resident:tavern_keeper" ? 8000 : 6000) + (seed % 7000),
        nextResidentBubbleAt: nowMs + 7500 + (seed % 10000),
      };
      actors.set(id, actor);
      return actor;
    }

    const isResident = actor.kind === "resident";
    const prevResting = isActorResting(actor);
    const prevBedId = actor.bedId;
    const prevRestState = actor.restState;
    const prevSleeping = actor.sleeping;
    const prevPriority = actor.priority;
    const prevStateVersion = actor.stateVersion;
    const prevServerZone = actor.serverZone || actor.zone;
    const prevServerSlotId = actor.serverSlotId || actor.slotId;
    const prevServerActivity = actor.serverActivity || actor.activity;
    const prevTuckedBed = isActorTuckedInBed(actor);

    actor.name = data.name || data.shortName || actor.name;
    actor.title = data.title ?? actor.title;
    if (data.avatar && data.avatar !== actor.avatar) {
      actor.avatar = data.avatar;
      const nextAv = resolveAvatarInfo(data.avatar, id, actor.residentDef);
      actor.roleId = nextAv.roleId;
      actor.hex = nextAv.hex;
      actor.sheet = nextAv.sheet;
    }
    if (data.ownerId !== undefined) actor.ownerId = data.ownerId;
    if (data.mine !== undefined) actor.mine = Boolean(data.mine);
    if (data.sleeping !== undefined) actor.sleeping = !isResident && Boolean(data.sleeping);
    if (data.moodWeather !== undefined) actor.moodWeather = data.moodWeather;
    if (data.task !== undefined) actor.task = data.task;
    if (data.companionId !== undefined) actor.companionId = data.companionId;
    if (Number.isFinite(data.stateVersion)) actor.stateVersion = Math.max(actor.stateVersion, data.stateVersion);

    const nextActivity = data.activity || actor.serverActivity || actor.activity;
    let nextRestState = actor.restState;
    let nextBedId = actor.bedId;
    if (isResident) {
      nextRestState = "none";
      nextBedId = null;
      actor.wakeOverrideUntil = null;
    } else {
      if (data.restState !== undefined) {
        nextRestState = normalizeRestState(data.restState);
      } else if (actor.sleeping) {
        nextRestState = "sleep";
      } else if (data.activity !== undefined) {
        if (nextActivity === "sleep") nextRestState = "sleep";
        else if (nextActivity === "nap") nextRestState = "nap";
        else if (nextRestState !== "none") nextRestState = "none";
      } else if (prevSleeping && !actor.sleeping) {
        nextRestState = "none";
      }
      if ("bedId" in data) {
        nextBedId = typeof data.bedId === "string" && data.bedId ? data.bedId : null;
      } else if (
        nextRestState === "none" &&
        ((data.activity !== undefined && nextActivity !== "nap" && nextActivity !== "sleep") || (prevSleeping && !actor.sleeping))
      ) {
        nextBedId = null;
      }
      if (actor.sleeping) {
        actor.wakeOverrideUntil = null;
      } else if ("wakeOverrideUntil" in data) {
        actor.wakeOverrideUntil = Number.isFinite(data.wakeOverrideUntil) ? data.wakeOverrideUntil : null;
      }
    }
    actor.restState = nextRestState;
    actor.bedId = nextBedId;

    const nextBed = nextBedId ? findBedById(nextBedId) : null;
    let nextZone = data.zone || (fromIntent ? actor.serverZone : null) || actor.zone;
    let nextSlotId = data.slotId || (nextBed ? nextBed.slotId : null);
    if (isResident) {
      if (nextZone === "bedroom") nextZone = "plaza";
      if (isBedSlotId(nextSlotId)) nextSlotId = null;
    }
    actor.priority = data.priority || actor.priority;
    actor.urgent = isRealTaskUrgent({ ...data, activity: nextActivity, priority: actor.priority }, actor.task, actor.priority);

    const nextResting = !isResident &&
      (nextRestState === "nap" || nextRestState === "sleep" || nextActivity === "nap" || nextActivity === "sleep");
    const justWokeUp = !isResident && prevResting && !nextResting;

    const hasBackendChange =
      fromIntent ||
      actor.stateVersion > prevStateVersion ||
      actor.sleeping !== prevSleeping ||
      actor.restState !== prevRestState ||
      actor.bedId !== prevBedId ||
      actor.priority !== prevPriority ||
      actor.urgent ||
      nextResting ||
      justWokeUp ||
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

    if (!isResident) {
      if (data.zone) actor.serverZone = nextZone;
      if (nextSlotId) actor.serverSlotId = nextSlotId;
      if (data.activity) actor.serverActivity = nextActivity;
      if (hasBackendChange) {
        preemptAmbientRoam(actor, simTime);
        if (nextActivity !== "chat_pair" || actor.sleeping || actor.urgent || nextResting) {
          actor.activeEncounter = false;
        }
      } else if (actor.ambientRoamed) {
        return actor;
      }
    }

    if (justWokeUp) {
      // Stand actor cleanly upright at the bed's walkable approach tile with a brief wake hop!
      if (prevTuckedBed) {
        actor.x = (prevTuckedBed.approachX + 0.5) * TILE;
        actor.y = (prevTuckedBed.approachY + 0.5) * TILE;
        actor.dir = "down";
      }
      actor.wakeBounceUntilMs = nowMs + 650;
    }

    const sameBedTarget = (!nextBedId && !prevBedId) || nextBedId === prevBedId;
    const sameSlotTarget = !nextSlotId || nextSlotId === actor.slotId || nextSlotId === actor.requestedSlotId;
    const alreadyWalkingToSameTarget =
      !isNew &&
      actor.moving &&
      actor.path.length > 0 &&
      actor.pathIdx < actor.path.length &&
      !justWokeUp &&
      !(nextActivity === "sleeping_mode" && !actor.reservation?.indoor) &&
      nextZone === actor.zone &&
      sameSlotTarget &&
      sameBedTarget;

    const needsMove =
      !isNew &&
      !alreadyWalkingToSameTarget &&
      (nextZone !== actor.zone ||
        nextBedId !== prevBedId ||
        justWokeUp ||
        (nextSlotId && nextSlotId !== actor.slotId) ||
        (nextActivity === "sleeping_mode" && !actor.reservation?.indoor) ||
        (nextActivity !== actor.activity &&
          (nextActivity === "alert_help" || nextActivity === "carry_depart" || nextActivity === "work_desk")));

    actor.activity = nextActivity;
    if (alreadyWalkingToSameTarget) {
      if (actor.urgent || nextActivity === "carry_depart" || nextActivity === "alert_help") {
        actor.running = true;
      }
    } else if (needsMove) {
      commandActorToZone(actor, nextZone, {
        preferredSlotId: nextSlotId,
        activity: nextActivity,
        preferIndoor: nextActivity === "sleeping_mode" || Boolean(nextBed),
        run: actor.urgent || nextActivity === "carry_depart" || nextActivity === "alert_help",
      });
    } else {
      actor.carryCup =
        actor.id === "resident:tavern_keeper" ||
        actor.zone === "tavern" ||
        actor.activity === "sit_coffee";
    }
    return actor;
  }

  function commandActorToZone(actor, zone, opts = {}) {
    if (!actor) return;
    let targetZone = zone;
    let prefSlot = opts.preferredSlotId || null;
    // Resident NPCs MUST NEVER claim employee bedroom beds (bed_1..bed_4)!
    if (actor.kind === "resident") {
      if (targetZone === "bedroom") targetZone = "plaza";
      if (isBedSlotId(prefSlot)) prefSlot = null;
    }
    if (prefSlot && layout.slots?.[prefSlot] && layout.slots[prefSlot].zone !== targetZone) {
      prefSlot = null;
    }
    const prevMoving = actor.moving;
    const prevZone = actor.zone;
    const prevSlotId = actor.slotId;
    const prevTx = actor.reservation?.tx;
    const prevTy = actor.reservation?.ty;
    const curTile = pathfinder.worldToTile(actor.x, actor.y);
    const rec = anchors.reserve(actor.id, {
      zone: targetZone,
      preferredSlotId: prefSlot,
      activity: opts.activity || actor.activity,
      preferIndoor: opts.preferIndoor ?? opts.activity === "sleeping_mode",
      preferOutdoor: opts.preferOutdoor ?? false,
      allowResidentSlot: actor.kind === "resident",
      nearTx: curTile.tx,
      nearTy: curTile.ty,
    });
    actor.zone = rec.zone;
    actor.slotId = rec.slotId;
    actor.requestedZone = targetZone;
    actor.requestedSlotId = prefSlot || rec.slotId;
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
      actor.path.length = 0;
      actor.pathIdx = 0;
      stopPixelWalk(actor);
      return;
    }

    pathfinder.findPath(curTile.tx, curTile.ty, rec.tx, rec.ty, {
      simplify: true,
      out: actor.path,
    });
    initWalkStartStatePixel(actor);
    if (!actor.moving && !opts.ambient) {
      actor.x = rec.x;
      actor.y = rec.y;
    }
  }

  function commandActorToReservation(actor, rec, run = false) {
    if (!actor || !rec) return;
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
    initWalkStartStatePixel(actor);
    if (!actor.moving) {
      actor.x = rec.x;
      actor.y = rec.y;
    }
  }

  function syncResidents(nowMs = nowPerfMs()) {
    const realCount = hasAppliedSnapshot
      ? countRealCitizens()
      : Math.max(countRealCitizens(), initialCitizenHint);
    for (const def of residentDefs) {
      if (shouldShowResidentDef(def, realCount)) {
        const existing = actors.get(def.id);
        if (existing && existing.kind === "resident" && layout.slots?.[existing.slotId]) {
          continue;
        }
        const ra = getResidentAnchorSpec(def.id);
        createOrUpdateActor(
          def.id,
          {
            ...def,
            zone: ra?.zone || def.homeZone,
            slotId: ra?.slotId || def.homeSlotId,
            activity: def.defaultActivity || "idle",
          },
          "resident",
          nowMs,
        );
      } else if (actors.has(def.id)) {
        anchors.release(def.id);
        bubblesByActor.delete(def.id);
        actors.delete(def.id);
      }
    }
  }

  // ==========================================================================
  // Dynamic Layout Switching (`setLayout`)
  // ==========================================================================

  function setLayout(nextLayout) {
    if (!nextLayout || typeof nextLayout !== "object") return;
    const prevThemeKey = cachedThemeKey;
    const prevInk = layout?.theme?.colors?.ink || DEFAULT_INK;
    layout = nextLayout;
    townState.groupId = layout.groupId || townState.groupId;

    const nextInk = layout.theme?.colors?.ink || DEFAULT_INK;
    const nextThemeKey = `${layout.themeId || "default"}|${nextInk}`;
    if (nextThemeKey !== prevThemeKey || !sprites) {
      sprites = getSharedThemeSprites(layout.themeId, layout.theme);
      cachedThemeKey = nextThemeKey;
    }
    cachedBrassRodCol = shadeHex(layout.theme?.colors?.brass || "#eab354", -12);
    if (nextInk !== prevInk) {
      for (const a of actors.values()) {
        const av = resolveAvatarInfo(a.avatar, a.id, a.residentDef);
        a.sheet = av.sheet;
      }
    }

    bakeRoomBaseCache(rctx, layout);
    wallClockCenter = bakeWindowFrameCache(fctx, layout);
    lastSunbeamKey = "";
    lastBackdropKey = "";
    rebuildDeskDecor();
    rebuildNavigation();

    for (const a of actors.values()) {
      const ra = a.kind === "resident" ? getResidentAnchorSpec(a.id) : null;
      const bed = getActorBed(a);
      let targetZone = ra?.zone || (bed && isActorResting(a) ? "bedroom" : a.zone) || "plaza";
      let prefSlot = ra?.slotId || (bed && isActorResting(a) ? bed.slotId : (a.slotId && layout.slots[a.slotId] ? a.slotId : null));
      if (a.kind === "resident") {
        if (targetZone === "bedroom") targetZone = "plaza";
        if (isBedSlotId(prefSlot)) prefSlot = null;
      }
      const rec = anchors.reserve(a.id, {
        zone: targetZone,
        preferredSlotId: prefSlot,
        activity: a.activity,
        preferIndoor: a.activity === "sleeping_mode" || Boolean(bed),
        allowResidentSlot: a.kind === "resident",
      });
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
      a.reservation = rec;
      a.x = rec.x;
      a.y = rec.y;
      a.path.length = 0;
      a.pathIdx = 0;
      stopPixelWalk(a);
    }

    syncResidents();
    hoveredHit = null;
    if (canvasCssW > 0 && canvasCssH > 0) {
      resetCamera(false);
    }
    scheduleViewportSummary();
  }

  // ==========================================================================
  // Bubbles, Encounter Scripts & Board Reactions
  // ==========================================================================

  function pushBubble(bubble, nowMs = nowPerfMs()) {
    if (!bubble || !bubble.actorId) return;
    const actor = actors.get(bubble.actorId);
    if (!actor) return;
    if (Number.isFinite(bubble.stateVersion) && bubble.stateVersion < actor.stateVersion) {
      return;
    }
    const duration = clamp(Number(bubble.durationMs) || 4600, 1200, 14000);
    actor.chatTimer = Math.max(actor.chatTimer, 2.2);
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

  function playEncounterScript(script) {
    if (!script || !Array.isArray(script.lines) || !script.lines.length) return;
    const nowMs = nowPerfMs();
    const participants = (script.participantIds || []).filter((id) => actors.has(id));
    if (participants.length === 0) return;

    const versions = script.stateVersions || {};
    for (const pid of participants) {
      const a = actors.get(pid);
      if (!a) continue;
      if (a.activity === "talking_to_player" || a.sleeping || isActorResting(a) || a.urgent) return;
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
      if (script.zone === "tavern") brewBoostUntil = Math.max(brewBoostUntil, nowMs + 8000);
    }

    let accDelay = 320;
    const timers = [];
    const entry = { id: script.id || `enc:${nowMs}`, timers, remaining: script.lines.length };
    const pruneEntry = () => {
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
    activeScripts.push(entry);
    for (let i = 0; i < script.lines.length; i++) {
      const line = script.lines[i];
      accDelay += Math.max(0, Number(line.delayMs) || (i === 0 ? 300 : 2500));
      const tid = setTimeout(() => {
        pruneEntry();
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
  }

  function triggerBoardReactions(reactions) {
    if (!reactions || !Array.isArray(reactions.items)) return;
    const nowMs = nowPerfMs();
    const phase = reactions.phase || "gather";
    const timers = [];
    const entry = { id: reactions.id || `br:${nowMs}`, timers, remaining: 0 };
    const pruneEntry = () => {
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
        if (!paused) {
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
        }
      } else {
        const delay = Math.max(0, Number(item.delayMs) || 0);
        entry.remaining++;
        const tid = setTimeout(() => {
          pruneEntry();
          if (destroyed) return;
          const a = actors.get(item.employeeId);
          if (!a || a.sleeping) return;
          preemptAmbientRoam(a, simTime);
          a.activeEncounter = false;
          if (item.picked) {
            a.activity = "carry_depart";
            a.serverZone = item.zone || "workshop";
            a.serverActivity = "work_desk";
            commandActorToZone(a, item.zone || "workshop", { activity: "work_desk", run: true });
            if (!paused) triggerConfetti(a.x, a.y - 16, 14);
          }
          if (!paused) {
            pushBubble({
              actorId: a.id,
              style: item.picked ? "shout" : "speech",
              text: item.comment || "",
              emote: item.emote || (item.picked ? "fire" : "question"),
              durationMs: 4200,
              priority: item.picked ? 5 : 3,
            });
          }
        }, delay);
        timers.push(tid);
      }
    }
    if (entry.remaining > 0) activeScripts.push(entry);
  }

  // ==========================================================================
  // Snapshot & SSE Event Sync
  // ==========================================================================

  function maybeAutoSyncLayout(groupId, layoutSeed, citizenCount) {
    const nextGid = groupId || layout.groupId;
    const nextSeed = Number.isFinite(Number(layoutSeed)) ? Math.trunc(Number(layoutSeed)) : layout.layoutSeed;
    const nextCount = Number.isFinite(Number(citizenCount)) && citizenCount > 0 ? citizenCount : layout.citizenCount;
    const changed =
      nextGid !== layout.groupId ||
      nextSeed !== layout.layoutSeed ||
      computeDeskTier(nextCount) !== computeDeskTier(layout.citizenCount);
    if (changed) {
      setLayout(generateOfficeLayout(nextGid, nextSeed, nextCount));
    }
  }

  function applySnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return;
    const nowMs = nowPerfMs();

    if (snapshot.groupId) townState.groupId = snapshot.groupId;
    if (typeof snapshot.groupName === "string" && snapshot.groupName.trim()) {
      townState.groupName = snapshot.groupName.trim();
    }

    const npcList = Array.isArray(snapshot.npcs) ? snapshot.npcs : null;
    const snapSeed = snapshot.town?.layoutSeed;
    maybeAutoSyncLayout(
      snapshot.groupId || townState.groupId,
      snapSeed !== undefined ? snapSeed : layout.layoutSeed,
      npcList && npcList.length > 0 ? npcList.length : layout.citizenCount,
    );

    if (snapshot.town) {
      const t = snapshot.town;
      if (Number.isFinite(t.townHour)) townState.townHour = t.townHour;
      if (Number.isFinite(t.townDay)) townState.townDay = t.townDay;
      townState.dayPhase = t.dayPhase || computeOfficeDayPhase(townState.townHour);
      if (t.scheduledRest !== undefined) townState.scheduledRest = normalizeRestState(t.scheduledRest);
      if (Number.isFinite(t.dayCycleMs) && t.dayCycleMs > 1000) townState.dayCycleMs = t.dayCycleMs;
      if (t.weather) setWeatherState(t.weather, nowMs);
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

    if (typeof snapshot.unreadChronicle === "boolean") {
      townState.unreadChronicle = snapshot.unreadChronicle;
    }

    if (Array.isArray(snapshot.trophies)) {
      trophies = snapshot.trophies.slice();
    }

    if (npcList) {
      hasAppliedSnapshot = true;
      const seen = new Set();
      for (const npc of npcList) {
        if (!npc || !npc.employeeId) continue;
        seen.add(npc.employeeId);
        // A snapshot fetched before a live move can arrive after the intent.
        const current = actors.get(npc.employeeId);
        if (current && Number.isFinite(npc.stateVersion) && npc.stateVersion < current.stateVersion) continue;
        const actor = createOrUpdateActor(npc.employeeId, npc, "employee", nowMs);
        if (npc.activeBubble) {
          pushBubble({ ...npc.activeBubble, actorId: npc.employeeId }, nowMs);
        }
        if (actor.activity === "cheer_deliver") {
          triggerConfetti(actor.x, actor.y - 16, 18);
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
    const nowMs = nowPerfMs();

    if (data.groupId && townState.groupId && data.groupId !== townState.groupId) {
      return;
    }

    switch (type) {
      case "npc_intent": {
        if (Number.isFinite(data.townHour)) townState.townHour = data.townHour;
        if (Number.isFinite(data.townDay)) townState.townDay = data.townDay;
        townState.dayPhase = data.dayPhase || computeOfficeDayPhase(townState.townHour);
        if (data.scheduledRest !== undefined) townState.scheduledRest = normalizeRestState(data.scheduledRest);
        if (data.weather) setWeatherState(data.weather, nowMs);
        townState.lastClockTickMs = nowMs;
        const intents = Array.isArray(data.intents) ? data.intents : [];
        for (const intent of intents) {
          if (!intent?.employeeId) continue;
          const prev = actors.get(intent.employeeId);
          if (prev && Number.isFinite(intent.stateVersion) && intent.stateVersion < prev.stateVersion) {
            continue;
          }
          const wasDeliver = prev?.activity === "cheer_deliver";
          const actor = createOrUpdateActor(intent.employeeId, intent, "employee", nowMs, { fromIntent: true });
          if (!wasDeliver && actor.activity === "cheer_deliver") {
            triggerConfetti(actor.x, actor.y - 16, 22);
          }
        }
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
        if (data.weather) setWeatherState(data.weather, nowMs);
        if (Number.isFinite(data.townHour)) townState.townHour = data.townHour;
        if (Number.isFinite(data.townDay)) townState.townDay = data.townDay;
        townState.dayPhase = data.dayPhase || computeOfficeDayPhase(townState.townHour);
        if (Number.isFinite(data.layoutSeed) && data.layoutSeed !== layout.layoutSeed) {
          setLayout(generateOfficeLayout(layout.groupId, data.layoutSeed, countRealCitizens() || layout.citizenCount));
        }
        const ev = data.event;
        if (ev && (ev.kind === "harvest_fireworks" || ev.effect === "fireworks" || String(ev.title || "").includes("烟花"))) {
          triggerFireworks(12000);
        }
        if (ev && ev.effect === "confetti") {
          triggerConfetti(WORLD_W * 0.5, WORLD_H * 0.45, 28);
        }
        break;
      }
      case "town_chronicle": {
        townState.unreadChronicle = true;
        const courier = actors.get("resident:postman");
        if (courier) {
          commandActorToZone(courier, "plaza", { activity: "stroll", run: true });
          const text =
            pickResidentLine("resident:postman", "morning_paper", {
              townHour: townState.townHour,
              weather: townState.weather,
            }) || pickOfficeFallbackLine("morning_paper", nowMs / 1000);
          pushBubble({ actorId: courier.id, style: "shout", text, emote: "sparkle", durationMs: 6500, priority: 5 }, nowMs);
        }
        break;
      }
      case "town_trophy": {
        const trophy = data.trophy || data;
        if (trophy?.id) {
          const idx = trophies.findIndex((t) => t.id === trophy.id);
          if (idx >= 0) trophies[idx] = trophy;
          else trophies.push(trophy);
          const pos = getTrophyPedestalPixel(trophy.slotIndex ?? trophies.length - 1);
          if (pos) triggerConfetti(pos.x, pos.y - 6, 22);
        }
        break;
      }
      case "town_side_quest": {
        // Side-quest badges & choice prompts removed; ignore gracefully without throwing.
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

  // ==========================================================================
  // Particles (Fixed Float32Array Pool: Steam, Rain, Petals, Fog, Confetti, Fireworks)
  // ==========================================================================

  function spawnParticle(x, y, vx, vy, maxLife, size, kindColor) {
    const base = particleCursor * PARTICLE_STRIDE;
    particleCursor = (particleCursor + 1) % MAX_PARTICLES;
    particles[base] = x;
    particles[base + 1] = y;
    particles[base + 2] = vx;
    particles[base + 3] = vy;
    particles[base + 4] = 0;
    particles[base + 5] = maxLife;
    particles[base + 6] = size;
    particles[base + 7] = kindColor;
  }

  function triggerConfetti(wx, wy, count = 20) {
    const x = Number.isFinite(wx) ? wx : WORLD_W * 0.5;
    const y = Number.isFinite(wy) ? wy : WORLD_H * 0.48;
    const n = reducedMotion ? Math.min(8, count) : count;
    for (let i = 0; i < n; i++) {
      const ang = (Math.PI * 2 * i) / n + (Math.random() - 0.5) * 0.4;
      const spd = 24 + Math.random() * 48;
      spawnParticle(
        x,
        y,
        Math.cos(ang) * spd,
        Math.sin(ang) * spd - 36,
        0.95 + Math.random() * 0.85,
        2,
        PK_CONFETTI_0 + (i % CONFETTI_COLORS.length),
      );
    }
  }

  function burstFirework(wx, wy) {
    const count = reducedMotion ? 12 : 26;
    const baseCol = Math.floor(Math.random() * CONFETTI_COLORS.length);
    for (let i = 0; i < count; i++) {
      const ang = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.16;
      const spd = 22 + Math.random() * 46;
      spawnParticle(
        wx,
        wy,
        Math.cos(ang) * spd,
        Math.sin(ang) * spd - 10,
        0.85 + Math.random() * 0.65,
        2,
        PK_CONFETTI_0 + ((baseCol + (i & 1)) % CONFETTI_COLORS.length),
      );
    }
  }

  function triggerFireworks(durationMs = 9500) {
    const now = nowPerfMs();
    fireworksUntil = Math.max(fireworksUntil, now + durationMs);
    nextFireworkAt = now + 100;
  }

  function clearExteriorWeatherParticles() {
    for (let i = 0; i < MAX_PARTICLES; i++) {
      const base = i * PARTICLE_STRIDE;
      if (particles[base + 5] > 0 && isExteriorWeatherParticle(particles[base + 7])) {
        particles[base + 5] = 0;
      }
    }
  }

  function seedWeatherParticles(weather) {
    const mult = reducedMotion ? 0.4 : 1.0;
    if (weather === "drizzle") {
      const n = Math.round(14 * mult);
      for (let i = 0; i < n; i++) {
        spawnParticle(18 + Math.random() * (WORLD_W - 28), 16 + Math.random() * 54, -22, 84, 0.35 + Math.random() * 0.35, 1, PK_DRIZZLE);
      }
    } else if (weather === "rain" || weather === "thunder") {
      const n = Math.round((weather === "thunder" ? 42 : 28) * mult);
      for (let i = 0; i < n; i++) {
        spawnParticle(
          18 + Math.random() * (WORLD_W - 24),
          16 + Math.random() * 54,
          weather === "thunder" ? -46 : -34,
          weather === "thunder" ? 172 : 142,
          0.25 + Math.random() * 0.3,
          1,
          PK_RAIN,
        );
      }
    } else if (weather === "snow") {
      const n = Math.round(30 * mult);
      for (let i = 0; i < n; i++) {
        spawnParticle(
          18 + Math.random() * (WORLD_W - 32),
          16 + Math.random() * 56,
          -4 + Math.random() * 8,
          12 + Math.random() * 10,
          2.2 + Math.random() * 2.4,
          i % 3 === 0 ? 2 : 1,
          PK_SNOW,
        );
      }
    } else if (weather === "sakura_wind") {
      const n = Math.round(22 * mult);
      for (let i = 0; i < n; i++) {
        spawnParticle(
          16 + Math.random() * (WORLD_W - 36),
          17 + Math.random() * 50,
          22 + Math.random() * 18,
          6 + Math.random() * 8,
          2.0 + Math.random() * 2.0,
          i % 3 === 0 ? 2 : 1,
          i % 2 === 0 ? PK_PETAL_0 : PK_PETAL_1,
        );
      }
    } else if (weather === "breeze") {
      const n = Math.round(12 * mult);
      for (let i = 0; i < n; i++) {
        if (i % 2 === 0) {
          spawnParticle(16 + Math.random() * (WORLD_W - 60), 20 + Math.random() * 44, 48 + Math.random() * 26, 2, 1.4 + Math.random() * 0.9, 10 + (i % 3) * 4, PK_WIND);
        } else {
          spawnParticle(16 + Math.random() * (WORLD_W - 40), 18 + Math.random() * 46, 26 + Math.random() * 16, 4 + Math.random() * 5, 2.0 + Math.random() * 1.4, 2, PK_LEAF);
        }
      }
    } else if (weather === "overcast_mist") {
      const n = Math.round(7 * mult);
      for (let i = 0; i < n; i++) {
        spawnParticle(16 + Math.random() * (WORLD_W - 72), 26 + Math.random() * 34, 7 + Math.random() * 6, 0, 4.2 + Math.random() * 2.2, 34 + (i % 3) * 14, PK_MIST);
      }
    } else if (weather === "storm_fog") {
      const n = Math.round(8 * mult);
      for (let i = 0; i < n; i++) {
        spawnParticle(16 + Math.random() * (WORLD_W - 72), 22 + Math.random() * 38, 10 + Math.random() * 9, 0, 4.0 + Math.random() * 2.0, 42 + (i % 3) * 14, PK_FOG);
      }
    } else if (weather === "sparkle_sun" || weather === "rainbow_clear") {
      const n = Math.round((weather === "sparkle_sun" ? 12 : 8) * mult);
      for (let i = 0; i < n; i++) {
        spawnParticle(22 + Math.random() * (WORLD_W - 44), 19 + Math.random() * 42, 4 + Math.random() * 5, -1.5 + Math.random() * 3, 1.6 + Math.random() * 1.6, 1, PK_SPARKLE);
      }
    }
  }

  function setWeatherState(rawWeather, nowMs = nowPerfMs()) {
    const next = normalizeWeatherId(rawWeather, townState.weather || "sun");
    if (next === townState.weather) return;
    townState.weather = next;
    clearExteriorWeatherParticles();
    seedWeatherParticles(next);
    if (next === "thunder") {
      lightningFlash = 0;
      lightningDurMs = 0;
      nextLightningAt = nowMs + 2200 + Math.random() * 2800;
    } else {
      lightningFlash = 0;
      lightningDurMs = 0;
      nextLightningAt = 0;
    }
  }

  function updateParticles(dtSec, nowMs) {
    const density = reducedMotion ? 0.35 : 1.0;

    // 1) Rising pixel steam from Espresso Machine & Gooseneck Pour-over
    const steamRate = (nowMs < brewBoostUntil ? 7.5 : 3.0) * density;
    if (layout.espressoBar && Math.random() < steamRate * dtSec) {
      const eb = layout.espressoBar;
      const onCounter = Math.random() < 0.65;
      const pt = onCounter
        ? gridToPixel(eb.counter.gx + 1.2, eb.counter.gy - 0.25)
        : gridToPixel(eb.machine.gx + 0.5, eb.machine.gy - 0.2);
      spawnParticle(
        pt.x + (Math.random() - 0.5) * 8,
        pt.y,
        (Math.random() - 0.5) * 3.0,
        -7.5 - Math.random() * 4.5,
        1.3 + Math.random() * 0.9,
        Math.random() > 0.5 ? 2 : 1,
        PK_STEAM,
      );
    }

    // 2) Exterior Window Weather Particles (ALL 13 TownWeatherIds — Zero-GC Float32Array Pool!)
    const w = townState.weather;
    if (w === "drizzle") {
      lightningFlash = 0;
      lightningDurMs = 0;
      const count = Math.floor(26 * density * dtSec + Math.random());
      for (let i = 0; i < count; i++) {
        spawnParticle(
          18 + Math.random() * (WORLD_W - 18),
          14 + Math.random() * 14,
          -22,
          84 + Math.random() * 16,
          0.55 + Math.random() * 0.28,
          1,
          PK_DRIZZLE,
        );
      }
    } else if (w === "rain" || w === "thunder") {
      const isThunder = w === "thunder";
      const rate = (isThunder ? 105 : 68) * density;
      const count = Math.floor(rate * dtSec + Math.random());
      for (let i = 0; i < count; i++) {
        spawnParticle(
          20 + Math.random() * (WORLD_W - 12),
          13 + Math.random() * 15,
          isThunder ? -46 : -34,
          isThunder ? 174 + Math.random() * 24 : 144 + Math.random() * 18,
          0.38 + Math.random() * 0.22,
          1,
          PK_RAIN,
        );
      }
      // Subtle pixel windowsill raindrop splashes
      const splashRate = (isThunder ? 26 : 15) * density;
      if (Math.random() < splashRate * dtSec) {
        spawnParticle(20 + Math.random() * (WORLD_W - 40), 74, (Math.random() - 0.5) * 14, -14 - Math.random() * 8, 0.16, 1, PK_SPLASH);
      }
      if (isThunder) {
        if (nextLightningAt <= 0) {
          nextLightningAt = nowMs + 2400 + Math.random() * 3200;
        }
        if (nowMs >= nextLightningAt && lightningDurMs <= 0) {
          // Restrained distant lightning glow: 115–145ms smooth fade, comfortable on eyes
          lightningAgeMs = 0;
          lightningDurMs = 115 + Math.random() * 30;
          lightningPeak = reducedMotion ? 0.09 : 0.22 + Math.random() * 0.05;
          nextLightningAt = nowMs + 6200 + Math.random() * 6800;
        }
        if (lightningDurMs > 0) {
          lightningAgeMs += dtSec * 1000;
          const u = lightningAgeMs / lightningDurMs;
          if (u >= 1) {
            lightningFlash = 0;
            lightningDurMs = 0;
          } else if (u < 0.16) {
            lightningFlash = lightningPeak * (u / 0.16);
          } else {
            const k = 1 - (u - 0.16) / 0.84;
            lightningFlash = lightningPeak * k * k;
          }
        }
      } else {
        lightningFlash = 0;
        lightningDurMs = 0;
      }
    } else {
      lightningFlash = 0;
      lightningDurMs = 0;
      if (w === "snow") {
        const count = Math.floor(15 * density * dtSec + Math.random());
        for (let i = 0; i < count; i++) {
          spawnParticle(
            14 + Math.random() * (WORLD_W - 22),
            15 + Math.random() * 6,
            -5 + Math.random() * 10,
            11 + Math.random() * 10,
            3.6 + Math.random() * 2.2,
            Math.random() < 0.34 ? 2 : 1,
            PK_SNOW,
          );
        }
      } else if (w === "sakura_wind") {
        const count = Math.floor(13 * density * dtSec + Math.random());
        for (let i = 0; i < count; i++) {
          const fromLeft = Math.random() < 0.45;
          spawnParticle(
            fromLeft ? 14 : 18 + Math.random() * (WORLD_W * 0.72),
            fromLeft ? 16 + Math.random() * 38 : 15,
            24 + Math.random() * 18,
            7 + Math.random() * 8,
            2.6 + Math.random() * 1.8,
            Math.random() < 0.42 ? 2 : 1,
            Math.random() < 0.55 ? PK_PETAL_0 : PK_PETAL_1,
          );
        }
        if (Math.random() < 2.2 * density * dtSec) {
          spawnParticle(10, 22 + Math.random() * 40, 44 + Math.random() * 20, 2.5, 1.5, 10, PK_WIND);
        }
      } else if (w === "breeze") {
        if (Math.random() < 9.5 * density * dtSec) {
          spawnParticle(
            12 + Math.random() * (WORLD_W * 0.55),
            17 + Math.random() * 38,
            28 + Math.random() * 18,
            3 + Math.random() * 6,
            2.2 + Math.random() * 1.4,
            2,
            PK_LEAF,
          );
        }
        if (Math.random() < 5.5 * density * dtSec) {
          spawnParticle(
            8,
            19 + Math.random() * 46,
            54 + Math.random() * 28,
            1.5 + Math.random() * 2.5,
            1.6 + Math.random() * 0.9,
            10 + ((Math.random() * 8) | 0),
            PK_WIND,
          );
        }
      } else if (w === "overcast_mist") {
        if (Math.random() < 3.6 * density * dtSec) {
          spawnParticle(
            4,
            26 + Math.random() * 36,
            7 + Math.random() * 6,
            0,
            6.0 + Math.random() * 2.5,
            34 + ((Math.random() * 22) | 0),
            PK_MIST,
          );
        }
      } else if (w === "storm_fog") {
        if (Math.random() < 5.5 * density * dtSec) {
          spawnParticle(
            4,
            22 + Math.random() * 40,
            11 + Math.random() * 9,
            0,
            5.2 + Math.random() * 2.0,
            40 + ((Math.random() * 22) | 0),
            PK_FOG,
          );
        }
      } else if (w === "sparkle_sun" || w === "rainbow_clear") {
        const sRate = (w === "sparkle_sun" ? 7.5 : 4.5) * density;
        if (Math.random() < sRate * dtSec) {
          spawnParticle(
            20 + Math.random() * (WORLD_W - 40),
            19 + Math.random() * 44,
            4 + Math.random() * 5,
            -1.8 + Math.random() * 3.4,
            1.6 + Math.random() * 1.4,
            1,
            PK_SPARKLE,
          );
        }
      }
    }

    // 3) Celebratory Fireworks Bursts
    if (nowMs < fireworksUntil && nowMs >= nextFireworkAt) {
      const inSky = Math.random() < 0.55;
      const fx = 64 + Math.random() * (WORLD_W - 128);
      const fy = inSky ? 24 + Math.random() * 30 : 120 + Math.random() * 120;
      burstFirework(fx, fy);
      nextFireworkAt = nowMs + (reducedMotion ? 1100 : 480 + Math.random() * 440);
    }

    // 4) Integrate Active Particles (zero heap allocations)
    for (let i = 0; i < MAX_PARTICLES; i++) {
      const base = i * PARTICLE_STRIDE;
      const maxLife = particles[base + 5];
      if (maxLife <= 0) continue;
      const life = particles[base + 4] + dtSec;
      if (life >= maxLife) {
        particles[base + 5] = 0;
        continue;
      }
      particles[base + 4] = life;
      const kind = particles[base + 7];
      particles[base] += particles[base + 2] * dtSec;
      particles[base + 1] += particles[base + 3] * dtSec;
      if (kind === PK_STEAM) {
        particles[base] += Math.sin(life * 4.2 + i) * 2.2 * dtSec;
      } else if (kind >= PK_CONFETTI_0) {
        particles[base + 2] *= Math.pow(0.92, dtSec * 60);
        particles[base + 3] += 84 * dtSec;
      } else if (kind === PK_PETAL_0 || kind === PK_PETAL_1 || kind === PK_LEAF) {
        particles[base + 1] += Math.sin(nowMs * 0.0046 + i * 1.3) * 9.5 * dtSec;
      } else if (kind === PK_SNOW) {
        particles[base] += Math.sin(simTime * 2.1 + i * 1.7) * 9.0 * dtSec;
        if (particles[base + 1] > 76) particles[base + 5] = 0;
      } else if (kind === PK_SPLASH) {
        particles[base + 3] += 110 * dtSec;
      } else if (kind === PK_RAIN || kind === PK_DRIZZLE) {
        if (particles[base + 1] > 78) particles[base + 5] = 0;
      }
    }

    // 5) Sunlit golden dust motes (Float32Array pool, kept strictly inside L-shaped building!)
    if (!reducedMotion) {
      const mainLimitX = (layout.mainWidth || MAIN_W) - 22;
      const hasAnnex = Boolean(layout.bedroom?.isAnnex);
      const annexMaxY = hasAnnex ? ((layout.bedroom.gy + layout.bedroom.gh) * TILE - 14) : 342;
      const breezeBoost = w === "breeze" ? 1.55 : w === "sakura_wind" ? 1.25 : 1.0;
      for (let i = 0; i < MAX_DUST_MOTES; i++) {
        const b = i * DUST_STRIDE;
        let mx = dustMotes[b] + dustMotes[b + 2] * breezeBoost * dtSec;
        let my = dustMotes[b + 1] + (dustMotes[b + 3] + Math.sin(simTime * 1.15 + dustMotes[b + 4]) * 0.85) * dtSec;
        if (mx > (hasAnnex ? WORLD_W - 22 : mainLimitX)) mx = 28;
        if (hasAnnex && mx > mainLimitX && my > annexMaxY) {
          mx = 28;
          my = 96 + (i * 19) % 230;
        } else if (my > 342) {
          my = 84;
        }
        dustMotes[b] = mx;
        dustMotes[b + 1] = my;
      }
    }
  }

  // ==========================================================================
  // Actor Update Loop (Smooth A* Path Following & Zero-Token Resident AI)
  // ==========================================================================

  function updateSimulation(dtSec, nowMs) {
    if (townState.lastClockTickMs > 0 && townState.dayCycleMs > 0) {
      const dh = (dtSec * 1000 * 24) / townState.dayCycleMs;
      townState.townHour = (townState.townHour + dh) % 24;
      townState.dayPhase = computeOfficeDayPhase(townState.townHour);
    }
    townState.lastClockTickMs = nowMs;

    sampleTargetLighting(townState.townHour, townState.weather, targetLit);
    const lk = Math.min(1, dtSec * 4.2);
    lerpArr(lit.bgTop, targetLit.bgTop, lk);
    lerpArr(lit.bgMid, targetLit.bgMid, lk);
    lerpArr(lit.bgBot, targetLit.bgBot, lk);
    lerpArr(lit.skyTop, targetLit.skyTop, lk);
    lerpArr(lit.skyBot, targetLit.skyBot, lk);
    lerpArr(lit.sunColor, targetLit.sunColor, lk);
    lerpArr(lit.nightTint, targetLit.nightTint, lk);
    lit.sunAlpha = lerp(lit.sunAlpha, targetLit.sunAlpha, lk);
    lit.sunShift = lerp(lit.sunShift, targetLit.sunShift, lk);
    lit.warmLift = lerp(lit.warmLift, targetLit.warmLift, lk);
    lit.lampGlow = lerp(lit.lampGlow, targetLit.lampGlow, lk);
    lit.pendantGlow = lerp(lit.pendantGlow, targetLit.pendantGlow, lk);
    lit.screenGlow = lerp(lit.screenGlow, targetLit.screenGlow, lk);
    lit.holoBoost = lerp(lit.holoBoost, targetLit.holoBoost, lk);
    lit.starAlpha = lerp(lit.starAlpha, targetLit.starAlpha, lk);
    lit.cityLightAlpha = lerp(lit.cityLightAlpha, targetLit.cityLightAlpha, lk);
    lit.cloudAlpha = lerp(lit.cloudAlpha, targetLit.cloudAlpha, lk);

    for (const [aid, b] of bubblesByActor.entries()) {
      if (nowMs >= b.expiresAt) bubblesByActor.delete(aid);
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
      if (a.activeEncounter && simTime >= a.activeEncounterUntil) {
        a.activeEncounter = false;
      }
      if (a.chatTimer > 0) a.chatTimer = Math.max(0, a.chatTimer - dtSec);
      a.typingPhase += dtSec * (a.activity === "work_desk" ? 5.6 : 2.6);

      if (a.moving && stepActorLocomotionPixel(a, dtSec, nowMs, anchors)) {
        if (a.kind === "employee" && a.isAmbientRoaming) {
          a.isAmbientRoaming = false;
          a.nextAmbientRoamAt = simTime + 18 + Math.random() * 26;
        }
        a.carryCup = a.id === "resident:tavern_keeper" || a.zone === "tavern" || a.activity === "sit_coffee";
        if (a.zone === "tavern") brewBoostUntil = Math.max(brewBoostUntil, nowMs + 4200);
      }

      if (a.kind === "resident" && a.residentDef) {
        const def = a.residentDef;
        const ra = getResidentAnchorSpec(a.id);
        if (!a.moving && nowMs >= a.nextResidentActionAt) {
          if (selectedNpcId === a.id || focusedNpcId === a.id) {
            a.nextResidentActionAt = nowMs + 6000;
          } else {
            const patrolSlots = ra?.patrolSlots || [];
            if (patrolSlots.length > 1) {
              let chosenSlotId = null;
              let chosenSlotObj = null;
              for (let step = 1; step <= patrolSlots.length; step++) {
                const candIdx = (a.patrolIdx + step) % patrolSlots.length;
                const candId = patrolSlots[candIdx];
                const candObj = layout.slots?.[candId];
                if (!candObj || candObj.zone === "bedroom" || isBedSlotId(candId)) continue;
                if (candId === a.slotId) continue;
                const occ = anchors.getSlotOccupants(candId);
                if (occ.length === 0 || candId === ra?.slotId) {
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
                if (fallbackObj && fallbackObj.zone !== "bedroom" && !isBedSlotId(fallbackId)) {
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
          const seedNum = Math.floor(nowMs / 1000) + a.seed;
          const text =
            pickResidentLine(a.id, cat, {
              townHour: townState.townHour,
              weather: townState.weather,
              seed: Math.floor(nowMs / 1000),
            }) || pickOfficeFallbackLine(townState.weather === "snow" ? "snow" : cat, seedNum);
          if (text) {
            pushBubble({ actorId: a.id, style: "speech", text, durationMs: 4200, priority: 1 }, nowMs);
          }
          const quietAutoKeeper = residentMode === "auto" && countRealCitizens() >= 3 && a.id === "resident:tavern_keeper";
          a.nextResidentBubbleAt = nowMs + (quietAutoKeeper ? 38000 : 18000) + (a.seed % 14000);
        }
      } else if (a.kind === "employee" && simTime >= a.nextAmbientRoamAt && isAmbientRoamEligible(a)) {
        if (tryStartAmbientRoam(a, simTime, activeAmbientRoamers, maxAmbientRoamers)) {
          activeAmbientRoamers++;
        }
      }
    }

    if (stripMode && !camera.isInteracting() && nowMs - stripUserInteractedAt > 6000 && canvasCssW > 0) {
      let focusActor = null;
      for (const a of actors.values()) {
        if (a.urgent || a.id === selectedNpcId) {
          focusActor = a;
          break;
        }
      }
      if (focusActor) {
        const desiredCamX = canvasCssW * 0.5 - focusActor.x * cam.scale;
        cam.x += (desiredCamX - cam.x) * Math.min(1, dtSec * 2.4);
        camera.clampToBounds();
      }
    }
  }

  // ==========================================================================
  // North Panoramic Glass Window Exterior Vistas + Cached Frame/Sunbeams
  // ==========================================================================

  function drawNorthWindowAndSunbeams() {
    const mainW = layout.mainWidth || MAIN_W; // 608
    const mainWw = mainW - 32; // 576
    const annexWin = layout.bedroom?.isAnnex ? layout.bedroom.window : null;
    const wx = 16;
    const wy = 16;
    const ww = annexWin ? Math.max(mainWw, (annexWin.gx + annexWin.length) * TILE - wx) : mainWw;
    const wh = 60;
    const phase = townState.dayPhase;
    const w = townState.weather;
    const isNight = phase === "night" || phase === "evening";
    const isDusk = phase === "dusk";
    const isOvercast = w === "cloudy" || w === "overcast_mist" || w === "drizzle" || w === "rain" || w === "thunder" || w === "storm_fog";
    const cloudSpeedMult = w === "breeze" ? 1.9 : w === "sakura_wind" ? 1.45 : w === "thunder" ? 1.6 : 1.0;

    wctx.save();
    wctx.beginPath();
    wctx.rect(wx, wy, mainWw, wh);
    if (annexWin) {
      wctx.rect((annexWin.gx * TILE) | 0, wy, (annexWin.length * TILE) | 0, wh);
    }
    wctx.clip();

    // 1) Crisp 6-band pixel sky gradient
    for (let i = 0; i < 6; i++) {
      const t = i / 5;
      const r = lerp(lit.skyTop[0], lit.skyBot[0], t) | 0;
      const g = lerp(lit.skyTop[1], lit.skyBot[1], t) | 0;
      const b = lerp(lit.skyTop[2], lit.skyBot[2], t) | 0;
      wctx.fillStyle = `rgb(${r},${g},${b})`;
      wctx.fillRect(wx, wy + Math.floor(i * (wh / 6)), ww, Math.ceil(wh / 6) + 1);
    }

    // Subtle warm city horizon glow band at evening/night so skyline silhouettes read clearly
    if (isNight && !isOvercast) {
      wctx.globalAlpha = phase === "evening" ? 0.24 : 0.16;
      wctx.fillStyle = phase === "evening" ? "#8b72b4" : "#4b6296";
      wctx.fillRect(wx, wy + wh - 18, ww, 18);
      wctx.globalAlpha = 1;
    }

    // 2) Twinkling pixel stars (batched into 4 alpha buckets: 48 -> 4 globalAlpha switches!) & crescent moon
    if (lit.starAlpha > 0.04) {
      wctx.fillStyle = "#eef6ff";
      let usedMask = 0;
      for (let i = 0; i < SKY_STARS.length; i++) {
        const tw = 0.48 + 0.52 * Math.sin(simTime * 2.6 + SKY_STARS[i].phase);
        const b = tw < 0.35 ? 0 : tw < 0.60 ? 1 : tw < 0.85 ? 2 : 3;
        starBucketScratch[i] = b;
        usedMask |= 1 << b;
      }
      for (let b = 0; b < 4; b++) {
        if ((usedMask & (1 << b)) === 0) continue;
        wctx.globalAlpha = lit.starAlpha * STAR_ALPHA_BUCKETS[b];
        for (let i = 0; i < SKY_STARS.length; i++) {
          if (starBucketScratch[i] !== b) continue;
          const st = SKY_STARS[i];
          wctx.fillRect(st.x, st.y, st.wide && b === 3 ? 2 : 1, 1);
        }
      }
      const mx = 532;
      const my = 22;
      wctx.globalAlpha = lit.starAlpha * 0.94;
      wctx.fillStyle = "#fff5cc";
      wctx.fillRect(mx, my, 5, 7);
      wctx.fillRect(mx + 1, my - 1, 4, 9);
      wctx.globalAlpha = 1;
      wctx.fillStyle = rgbStr(lit.skyTop);
      wctx.fillRect(mx + 3, my, 4, 6);
    }

    // 2.5) Post-rain pastel pixel rainbow arc (pre-baked stamp, ZERO runtime gradients!)
    if (w === "rainbow_clear") {
      wctx.globalAlpha = isNight ? 0.28 : isDusk ? 0.56 : 0.78;
      wctx.drawImage(glowStamps.rainbowArc, 94, wy);
      wctx.globalAlpha = 1;
    }

    // 3) Drifting multi-layer parallax pixel clouds (responsive to weather!)
    if (lit.cloudAlpha > 0.05) {
      const cloudMain =
        w === "thunder" ? (isNight ? "#3a4566" : "#8b98b2")
          : w === "storm_fog" ? (isNight ? "#4b4468" : "#b4abc9")
            : w === "rain" ? (isNight ? "#435274" : "#a9b9ce")
              : (w === "cloudy" || w === "overcast_mist" || w === "drizzle") ? (isNight ? "#506080" : "#dbe4ef")
                : w === "sakura_wind" && !isNight ? "#fff4f8"
                  : isDusk ? "#ffceb2"
                    : isNight ? "#9cb0d6" : "#fffffc";
      const cloudShade =
        w === "thunder" ? "#5d6b88"
          : w === "storm_fog" ? "#8b81a6"
            : w === "rain" ? "#7e90aa"
              : isOvercast ? "#b2c0d2"
                : isDusk ? "#d99b88"
                  : "#d7e3ee";

      wctx.fillStyle = cloudMain;
      wctx.globalAlpha = lit.cloudAlpha * (isOvercast ? 0.65 : 0.48);
      for (let i = 0; i < CLOUDS_FAR.length; i++) {
        const cl = CLOUDS_FAR[i];
        const cx = wx + ((((cl.x + (reducedMotion ? 0 : simTime * cl.spd * cloudSpeedMult)) % (ww + 56)) - 28) | 0);
        wctx.fillRect(cx, cl.y + 2, cl.w, 2);
        wctx.fillRect(cx + 5, cl.y, cl.w - 10, 2);
      }

      // Fuller layered mid cloud deck for partly_cloudy & overcast/rainy states
      if (w === "partly_cloudy" || isOvercast || w === "snow") {
        const midAlpha = w === "partly_cloudy" ? lit.cloudAlpha * 0.72 : lit.cloudAlpha * 0.78;
        for (let i = 0; i < CLOUDS_MID.length; i++) {
          const cl = CLOUDS_MID[i];
          const cx = wx + ((((cl.x + (reducedMotion ? 0 : simTime * cl.spd * cloudSpeedMult)) % (ww + 76)) - 38) | 0);
          wctx.globalAlpha = midAlpha;
          wctx.fillStyle = cloudMain;
          wctx.fillRect(cx, cl.y + 2, cl.w, 5);
          wctx.fillRect(cx + 6, cl.y, cl.w - 12, 3);
          wctx.fillRect(cx + 12, cl.y - 2, cl.w - 24, 2);
          wctx.globalAlpha = midAlpha * 0.62;
          wctx.fillStyle = cloudShade;
          wctx.fillRect(cx + 2, cl.y + 6, cl.w - 4, 2);
          if (w === "partly_cloudy" && !isNight) {
            wctx.globalAlpha = midAlpha * 0.85;
            wctx.fillStyle = "#fffdf2";
            wctx.fillRect(cx + 12, cl.y - 2, cl.w - 26, 1);
          }
        }
      }

      wctx.globalAlpha = lit.cloudAlpha * 0.88;
      wctx.fillStyle = cloudMain;
      for (let i = 0; i < CLOUDS_NEAR.length; i++) {
        const cl = CLOUDS_NEAR[i];
        const cx = wx + ((((cl.x + (reducedMotion ? 0 : simTime * cl.spd * cloudSpeedMult)) % (ww + 60)) - 30) | 0);
        wctx.fillRect(cx, cl.y + 3, cl.w, 4);
        wctx.fillRect(cx + 4, cl.y + 1, cl.w - 9, 3);
        wctx.fillRect(cx + 8, cl.y - 1, cl.w - 18, 2);
        if (w === "partly_cloudy" || isOvercast) {
          wctx.fillStyle = cloudShade;
          wctx.fillRect(cx + 2, cl.y + 6, cl.w - 4, 1);
          wctx.fillStyle = cloudMain;
        }
      }
      wctx.globalAlpha = 1;
    }

    // 4) Exterior Vista matching layout.exteriorView
    const ext = layout.exteriorView || layout.theme.exteriorView || "city";
    if (ext === "ocean") {
      const seaY = wy + 36;
      wctx.fillStyle = isNight ? "#1a3360" : isDusk ? "#5d5a84" : w === "snow" ? "#89b2d0" : "#6caad4";
      wctx.fillRect(wx, seaY, ww, 10);
      wctx.fillStyle = isNight ? "#12264d" : isDusk ? "#c9857c" : w === "snow" ? "#a6c9e0" : "#89c0e0";
      wctx.fillRect(wx, seaY + 10, ww, 16);
      // Sparkling animated ocean shimmer ripples
      wctx.fillStyle = isNight ? "#fff4c6" : "#ffffff";
      wctx.globalAlpha = isNight ? 0.58 : (w === "sparkle_sun" || w === "rainbow_clear" ? 0.85 : isOvercast ? 0.30 : 0.68);
      for (let i = 0; i < 42; i++) {
        const sx = wx + (((i * 31 + Math.sin(simTime * (1.4 * cloudSpeedMult) + i) * 5) % ww) + ww) % ww;
        const sy = seaY + 2 + ((i * 7) % 19);
        wctx.fillRect(sx | 0, sy, i % 3 === 0 ? 4 : 2, 1);
      }
      wctx.globalAlpha = 1;
      for (let bi = 0; bi < 2; bi++) {
        const bx = wx + (((110 + bi * 260 + (reducedMotion ? 0 : simTime * (2.4 - bi * 0.7) * cloudSpeedMult)) % (ww - 36)) | 0);
        const by = seaY + bi * 5;
        wctx.fillStyle = "#f8f6f0";
        wctx.fillRect(bx, by - 5, 2, 5);
        wctx.fillRect(bx + 2, by - 3, 2, 3);
        wctx.fillStyle = bi === 0 ? "#525e72" : "#c96f3b";
        wctx.fillRect(bx - 1, by, 6, 2);
      }
    } else if (ext === "bamboo") {
      const hillFar = isNight ? "#1a2f36" : isDusk ? "#4a4f5e" : w === "snow" ? "#c2d4de" : "#a8c1b4";
      const hillNear = isNight ? "#223d3b" : isDusk ? "#3d4d4d" : w === "snow" ? "#9cb5bd" : "#7ca387";
      wctx.fillStyle = hillFar;
      for (let hx = wx - 16; hx < wx + ww + 20; hx += 64) {
        const hh = 20 + ((hx * 7) % 10);
        wctx.fillRect(hx, wy + wh - hh, 74, hh);
        wctx.fillRect(hx + 8, wy + wh - hh - 4, 58, 4);
      }
      wctx.fillStyle = hillNear;
      for (let hx = wx - 8; hx < wx + ww + 20; hx += 48) {
        const hh = 13 + ((hx * 11) % 7);
        wctx.fillRect(hx, wy + wh - hh, 56, hh);
        wctx.fillRect(hx + 6, wy + wh - hh - 3, 44, 3);
      }
      const stalkCol = isNight ? "#284c3e" : isDusk ? "#3e5e4b" : "#5a8f63";
      const nodeCol = isNight ? "#3b6b54" : isDusk ? "#68886e" : "#9ac492";
      const leafCol = isNight ? "#325e4a" : isDusk ? "#52785e" : w === "sakura_wind" ? "#8ac28c" : "#7cb47e";
      const swayRate = w === "breeze" ? 3.8 : w === "sakura_wind" ? 2.8 : 1.2;
      const swayAmp = w === "breeze" ? 2.0 : w === "sakura_wind" ? 1.5 : 1.0;
      for (let bx = wx + 10; bx < wx + ww - 8; bx += 22) {
        const sway = reducedMotion ? 0 : Math.round(Math.sin(simTime * swayRate + bx * 0.05) * swayAmp);
        const topY = wy + 12 + ((bx * 5) % 14);
        wctx.fillStyle = stalkCol;
        wctx.fillRect(bx + sway, topY, 2, wy + wh - topY);
        wctx.fillStyle = nodeCol;
        for (let ny = topY + 6; ny < wy + wh - 2; ny += 9) wctx.fillRect(bx + sway, ny, 2, 1);
        wctx.fillStyle = leafCol;
        wctx.fillRect(bx + sway - 4, topY + 4, 4, 2);
        wctx.fillRect(bx + sway + 2, topY + 8, 5, 2);
        wctx.fillRect(bx + sway - 3, topY + 15, 4, 2);
        if (w === "snow") {
          wctx.fillStyle = "#f0f7ff";
          wctx.fillRect(bx + sway - 4, topY + 3, 4, 1);
          wctx.fillRect(bx + sway + 2, topY + 7, 4, 1);
        }
      }
    } else {
      const isLoft = ext === "twilight_city";
      // Distant far skyline depth layer
      wctx.fillStyle = isNight ? "#162442" : isDusk ? "#423a5c" : isLoft ? "#b5c2d1" : "#d4dfe8";
      for (let i = 0; i < FAR_TOWERS.length; i++) {
        const ft = FAR_TOWERS[i];
        const fh = isLoft ? Math.min(wh - 4, ft.h + 6) : ft.h;
        wctx.fillRect(ft.x, wy + wh - fh, ft.w, fh);
      }

      // Midground architectural skyscrapers (batched passes: towers -> snow -> beacons -> windows -> bokeh)
      const towerCol = isNight ? "#1d2d50" : isDusk ? "#4f466a" : isLoft ? "#9aa9bc" : "#c6d4df";
      wctx.fillStyle = towerCol;
      for (let i = 0; i < CITY_TOWERS.length; i++) {
        const t = CITY_TOWERS[i];
        const h = isLoft ? Math.min(wh - 6, t.h + 8) : t.h;
        wctx.fillRect(t.x, wy + wh - h, t.w, h);
      }
      if (w === "snow") {
        wctx.fillStyle = isNight ? "#cadbf0" : "#f4f9ff";
        for (let i = 0; i < CITY_TOWERS.length; i++) {
          const t = CITY_TOWERS[i];
          const h = isLoft ? Math.min(wh - 6, t.h + 8) : t.h;
          wctx.fillRect(t.x, wy + wh - h, t.w, 1);
        }
      }
      if (isLoft || isNight) {
        let beaconLitMask = 0;
        let beaconDimMask = 0;
        for (let i = 0; i < CITY_TOWERS.length; i += 3) {
          if (Math.sin(simTime * 3.0 + i) > 0.2) beaconLitMask |= 1 << i;
          else beaconDimMask |= 1 << i;
        }
        if (beaconLitMask) {
          wctx.fillStyle = "#fb7185";
          for (let i = 0; i < CITY_TOWERS.length; i += 3) {
            if ((beaconLitMask & (1 << i)) === 0) continue;
            const t = CITY_TOWERS[i];
            const h = isLoft ? Math.min(wh - 6, t.h + 8) : t.h;
            wctx.fillRect(t.x + (t.w >> 1), wy + wh - h - 3, 1, 3);
          }
        }
        if (beaconDimMask) {
          wctx.fillStyle = "#475569";
          for (let i = 0; i < CITY_TOWERS.length; i += 3) {
            if ((beaconDimMask & (1 << i)) === 0) continue;
            const t = CITY_TOWERS[i];
            const h = isLoft ? Math.min(wh - 6, t.h + 8) : t.h;
            wctx.fillRect(t.x + (t.w >> 1), wy + wh - h - 3, 1, 3);
          }
        }
      }

      const winAlpha = isLoft ? Math.max(0.28, lit.cityLightAlpha) : Math.max(isOvercast && !isNight ? 0.14 : 0, lit.cityLightAlpha);
      if (winAlpha > 0.05) {
        for (let p = 0; p < 4; p++) {
          cityWinTwinkleScratch[p] = 0.78 + 0.22 * Math.sin(simTime * 1.5 + CITY_WIN_PHASE_OFFSETS[p]);
        }
        const batches = isLoft ? CITY_WINDOWS_LOFT : CITY_WINDOWS_NORMAL;
        for (let ci = 0; ci < batches.length; ci++) {
          wctx.fillStyle = CITY_WIN_COLORS[ci];
          const colorAlpha = winAlpha * CITY_WIN_ALPHA_MULT[ci];
          const phaseGroups = batches[ci];
          for (let p = 0; p < 4; p++) {
            const coords = phaseGroups[p];
            if (coords.length === 0) continue;
            wctx.globalAlpha = colorAlpha * cityWinTwinkleScratch[p];
            for (let k = 0; k < coords.length; k += 2) {
              wctx.fillRect(coords[k], coords[k + 1], 2, 2);
            }
          }
        }
        wctx.globalAlpha = 1;
      }

      if (isLoft && lit.cityLightAlpha > 0.25) {
        wctx.globalAlpha = 0.34;
        for (let ci = 0; ci < 3; ci++) {
          wctx.fillStyle = BOKEH_COLS[ci];
          for (let bi = ci; bi < 14; bi += 3) {
            const bx = wx + ((bi * 43 + 12) % (ww - 24));
            const by = wy + wh - 6 - ((bi * 7) % 10);
            wctx.fillRect(bx, by, 3, 3);
          }
        }
        wctx.globalAlpha = 1;
      }

      if (!isLoft) {
        const treeDark = isNight ? "#1a3145" : isDusk ? "#3f4a5c" : w === "sakura_wind" ? "#c985a2" : "#7ca884";
        const treeLite = isNight ? "#26445c" : isDusk ? "#5b5e70" : w === "sakura_wind" ? "#f4b9d1" : w === "snow" ? "#dce8f2" : "#9dc29d";
        for (let tx = wx + 8; tx < wx + ww; tx += 34) {
          const r = 13 + ((tx * 7) % 6);
          const cy = wy + wh - 4 + ((tx * 3) % 5);
          wctx.fillStyle = treeDark;
          wctx.fillRect(tx - r, cy - r + 4, r * 2, r);
          wctx.fillRect(tx - r + 3, cy - r, r * 2 - 6, r);
          wctx.fillStyle = treeLite;
          wctx.fillRect(tx - r + 4, cy - r + 1, r - 2, 5);
        }
      }
    }

    // 4.5) Pre-baked seamlessly scrolling mist veils (`overcast_mist` & `storm_fog`, ZERO runtime gradients!)
    if (w === "overcast_mist" || w === "storm_fog") {
      const veilStamp = w === "storm_fog" ? glowStamps.stormMistVeil : glowStamps.mistVeil;
      const veilW = 288;
      const s1 = reducedMotion ? 0 : (((simTime * (w === "storm_fog" ? 9.5 : 5.5)) % veilW) | 0);
      wctx.globalAlpha = isNight ? 0.56 : 0.86;
      for (let x = wx - s1; x < wx + ww; x += veilW) {
        wctx.drawImage(veilStamp, x, wy);
      }
      const s2 = reducedMotion ? 96 : ((((simTime * (w === "storm_fog" ? 15.0 : 9.2)) + 120) % veilW) | 0);
      wctx.globalAlpha = isNight ? 0.34 : 0.48;
      for (let x = wx - s2; x < wx + ww; x += veilW) {
        wctx.drawImage(veilStamp, x, wy + 10);
      }
      wctx.globalAlpha = 1;
    }

    // Crisp subtle snow-frosted windowsill edge during `snow`
    if (w === "snow") {
      wctx.fillStyle = isNight ? "#c8daf0" : "#f4faff";
      wctx.globalAlpha = 0.85;
      wctx.fillRect(wx, wy + wh - 2, ww, 2);
      for (let sx = wx + 4; sx < wx + ww - 8; sx += 26) {
        wctx.fillRect(sx, wy + wh - 3, 10 + ((sx * 3) % 8), 1);
      }
      wctx.globalAlpha = 1;
    }

    // Crisp upper sun-glint shimmer bar during `sparkle_sun` & `rainbow_clear`
    if ((w === "sparkle_sun" || w === "rainbow_clear") && !isNight) {
      wctx.globalAlpha = w === "sparkle_sun" ? 0.22 : 0.14;
      wctx.fillStyle = "#fffbe0";
      wctx.fillRect(wx, wy, ww, 4);
      wctx.globalAlpha = 1;
    }

    // 5) Exterior Weather Particles inside window clip (ALL 13 weather states, zero-GC!)
    for (let i = 0; i < MAX_PARTICLES; i++) {
      const base = i * PARTICLE_STRIDE;
      const maxLife = particles[base + 5];
      if (maxLife <= 0) continue;
      const kind = particles[base + 7];
      if (!isExteriorWeatherParticle(kind)) continue;
      const px = particles[base] | 0;
      const py = particles[base + 1] | 0;
      const t = particles[base + 4] / maxLife;
      const alpha = t < 0.15 ? t / 0.15 : t > 0.75 ? (1 - t) / 0.25 : 1;
      const sz = particles[base + 6] | 0;
      if (kind === PK_RAIN) {
        wctx.globalAlpha = alpha * (w === "thunder" ? 0.76 : 0.66);
        wctx.fillStyle = isNight ? "#c6eaff" : "#dff6ff";
        wctx.fillRect(px, py, 1, 4);
        wctx.fillRect(px - 1, py + 4, 1, 4);
        if (w === "thunder") wctx.fillRect(px - 2, py + 7, 1, 3);
      } else if (kind === PK_DRIZZLE) {
        wctx.globalAlpha = alpha * 0.46;
        wctx.fillStyle = isNight ? "#b8dcf2" : "#e6f5ff";
        wctx.fillRect(px, py, 1, 3);
        wctx.fillRect(px - 1, py + 3, 1, 2);
      } else if (kind === PK_SPLASH) {
        wctx.globalAlpha = alpha * 0.65;
        wctx.fillStyle = "#eef9ff";
        wctx.fillRect(px, py, 1, 1);
      } else if (kind === PK_SNOW) {
        wctx.globalAlpha = alpha * (sz >= 2 ? 0.92 : 0.76);
        wctx.fillStyle = i % 4 === 0 ? "#dcefff" : "#ffffff";
        wctx.fillRect(px, py, sz, sz);
      } else if (kind === PK_PETAL_0 || kind === PK_PETAL_1) {
        wctx.globalAlpha = alpha * 0.92;
        wctx.fillStyle = kind === PK_PETAL_0 ? "#ffd1e3" : "#ffb3d1";
        const flip = ((simTime * 5 + i) | 0) & 1;
        wctx.fillRect(px, py, sz >= 2 ? 2 : (flip ? 2 : 1), sz >= 2 ? (flip ? 2 : 1) : 1);
        if (sz >= 2) {
          wctx.fillStyle = "#fff2f7";
          wctx.fillRect(px, py, 1, 1);
        }
      } else if (kind === PK_LEAF) {
        wctx.globalAlpha = alpha * 0.86;
        wctx.fillStyle = i % 3 === 0 ? "#7bc46c" : "#a3d66c";
        wctx.fillRect(px, py, 2, 1);
        if ((i & 1) === 0) wctx.fillRect(px + 1, py + 1, 1, 1);
      } else if (kind === PK_WIND) {
        wctx.globalAlpha = alpha * (isNight ? 0.24 : 0.38);
        wctx.fillStyle = w === "sakura_wind" ? "#ffeaf3" : "#f4fbff";
        wctx.fillRect(px, py, sz, 1);
        wctx.fillRect(px + 3, py + 1, Math.max(2, sz - 6), 1);
      } else if (kind === PK_MIST) {
        wctx.globalAlpha = alpha * 0.24;
        wctx.fillStyle = isNight ? "#c2d2e6" : "#edf4fb";
        wctx.fillRect(px, py, sz, 6);
        wctx.fillRect(px + 5, py - 2, Math.max(8, sz - 10), 2);
      } else if (kind === PK_FOG) {
        wctx.globalAlpha = alpha * 0.28;
        wctx.fillStyle = isNight ? "#a49ac2" : "#d3cbe8";
        wctx.fillRect(px, py, sz, 8);
        wctx.fillRect(px + 6, py - 2, Math.max(8, sz - 12), 2);
      } else if (kind === PK_SPARKLE) {
        const tw = 0.45 + 0.55 * Math.sin(simTime * 5.2 + i * 2.1);
        wctx.globalAlpha = alpha * tw * (isNight ? 0.42 : 0.90);
        wctx.fillStyle = w === "rainbow_clear" && i % 2 === 0 ? "#ffffff" : "#fff2a8";
        wctx.fillRect(px, py, 1, 1);
        if (tw > 0.86) wctx.fillRect(px + 1, py, 1, 1);
      }
    }
    wctx.globalAlpha = 1;

    // Restrained occasional distant lightning glow (115–145ms smooth fade)
    if (lightningFlash > 0.008) {
      wctx.globalAlpha = lightningFlash;
      wctx.fillStyle = "#e6f2ff";
      wctx.fillRect(wx, wy, ww, wh);
      wctx.globalAlpha = 1;
    }
    wctx.restore();

    // 6) Composite pre-baked static window mullions, piers, framed art & mug shelf in 1 `drawImage`!
    wctx.drawImage(windowFrameCache, 0, 0);

    // Animate only the 2 clock hands on the pre-baked wall clock dial
    if (wallClockCenter) {
      const cx = wallClockCenter.x;
      const cy = wallClockCenter.y;
      const ink = layout.theme.colors.ink || DEFAULT_INK;
      const hAng = ((townState.townHour % 12) / 12) * Math.PI * 2 - Math.PI * 0.5;
      const mAng = (townState.townHour % 1) * Math.PI * 2 - Math.PI * 0.5;
      wctx.fillStyle = ink;
      wctx.fillRect(cx, cy, 1, 1);
      wctx.fillRect((cx + Math.round(Math.cos(hAng) * 2)) | 0, (cy + Math.round(Math.sin(hAng) * 2)) | 0, 1, 1);
      wctx.fillStyle = layout.theme.colors.accent || "#2860e1";
      wctx.fillRect((cx + Math.round(Math.cos(mAng) * 3)) | 0, (cy + Math.round(Math.sin(mAng) * 3)) | 0, 1, 1);
    }

    // 7) Soft Stepped Floor Sunbeams (cached offscreen canvas -> 1 `drawImage`!)
    if (lit.sunAlpha >= 0.02) {
      const shiftBucket = Math.round(lit.sunShift);
      const colKey = `${shiftBucket}|${lit.sunColor[0] >> 2}|${lit.sunColor[1] >> 2}|${lit.sunColor[2] >> 2}`;
      if (colKey !== lastSunbeamKey) {
        bakeSunbeamCache(sctx, layout, lit.sunColor, shiftBucket);
        lastSunbeamKey = colKey;
      }
      wctx.globalAlpha = lit.sunAlpha;
      wctx.drawImage(sunbeamCache, 0, layout.floorBounds.minY * TILE);
      wctx.globalAlpha = 1;
    }

    // 7.5) Subtle moving cloud-shadow sweep across office floor during `partly_cloudy`
    if (w === "partly_cloudy" && !isNight && !reducedMotion) {
      const fb = layout.floorBounds;
      const fx = fb.minX * TILE;
      const fy = fb.minY * TILE;
      const fw = fb.width * TILE;
      const fh = fb.height * TILE;
      const span = fw + 220;
      const sx = fx + (((simTime * 14) % span) | 0) - 180;
      wctx.save();
      wctx.beginPath();
      wctx.rect(fx, fy, fw, fh);
      wctx.clip();
      wctx.fillStyle = "rgba(44, 68, 104, 0.042)";
      wctx.fillRect(sx, fy, 118, fh);
      wctx.fillStyle = "rgba(44, 68, 104, 0.028)";
      wctx.fillRect(sx + 18, fy, 82, fh);
      wctx.restore();
    }
  }

  // ==========================================================================
  // Live Animated Furniture, Glass Reflections & Y-Sorted Scene Drawers
  // ==========================================================================

  function isDeskOccupied(desk) {
    const cx = (desk.chairX + 0.5) * TILE;
    const cy = (desk.chairY + 0.5) * TILE;
    for (const a of actors.values()) {
      if (a.moving || a.sleeping) continue;
      if (a.slotId === desk.slotId) return true;
      const dx = a.x - cx;
      const dy = a.y - cy;
      if (dx * dx + dy * dy < 100) return true;
    }
    return false;
  }

  function updateDeskOccupiedMask() {
    let mask = 0;
    const desks = layout.desks;
    const limit = desks.length < 31 ? desks.length : 31;
    for (let i = 0; i < limit; i++) {
      if (isDeskOccupied(desks[i])) mask |= 1 << i;
    }
    deskOccupiedMask = mask;
  }

  function isDeskOccupiedCached(desk, deskIdx) {
    if (deskIdx >= 0 && deskIdx < 31) return (deskOccupiedMask & (1 << deskIdx)) !== 0;
    return isDeskOccupied(desk);
  }

  let frameDarkGate = 0;

  function drawDeskEntity(desk, deskIdx = -1) {
    const x = (desk.gx * TILE) | 0;
    const y = (desk.gy * TILE - 4) | 0;
    const ink = layout.theme.colors.ink || DEFAULT_INK;
    const occupied = isDeskOccupiedCached(desk, deskIdx);
    const animFrame = reducedMotion ? 0 : ((simTime * 4) | 0) % 4;
    const decor = deskDecorById.get(desk.id) || DEFAULT_DESK_DECOR;

    // Grounded 1–2px pixel contact drop-shadow under desk legs & 3-drawer pedestal
    wctx.fillStyle = "rgba(32, 36, 50, 0.16)";
    wctx.fillRect(x + 2, y + 23, 44, 2);
    wctx.fillStyle = "rgba(32, 36, 50, 0.08)";
    wctx.fillRect(x + 3, y + 25, 42, 1);

    // Optional leaning canvas tote bag beside desk leg (deskIdx % 3 === 0 when clear)
    if (decor.hasTote) {
      const tx = decor.toteOnLeft ? x - 7 : x + 44;
      const ty = y + 13;
      wctx.fillStyle = "rgba(32, 36, 50, 0.14)";
      wctx.fillRect(tx + 2, ty + 10, 6, 2);
      wctx.drawImage(sprites.deskTote, tx, ty);
    }

    wctx.drawImage(sprites.desk, x, y - 10);

    // Dynamic monitor screen content & power LED (bezel/stand/lamp pre-baked into sprites.desk!)
    const mx = x + 13;
    const my = y - 8;
    if (occupied) {
      wctx.fillStyle = "#11192d";
      wctx.fillRect(mx + 1, my + 1, 20, 10);
    }
    wctx.fillStyle = occupied ? "#4ade80" : "#f59e0b";
    wctx.fillRect(mx + 20, my + 11, 1, 1);

    if (occupied) {
      if (decor.useKanban) {
        // 3-column pastel kanban card board
        for (let col = 0; col < 3; col++) {
          const cx = mx + 2 + col * 6;
          wctx.fillStyle = "#1e293b";
          wctx.fillRect(cx, my + 2, 5, 8);
          const cards = DESK_KANBAN_COLS[(col + (animFrame >> 1)) % 3];
          for (let ci = 0; ci < cards.length; ci++) {
            wctx.fillStyle = cards[ci];
            wctx.fillRect(cx + 1, my + 3 + ci * 2, 3, 1);
          }
        }
      } else if (desk.screenTheme === "code") {
        // Left line-number gutter + animated syntax highlight bars
        wctx.fillStyle = "#1f2b44";
        wctx.fillRect(mx + 1, my + 1, 2, 10);
        for (let r = 0; r < 4; r++) {
          const ln = DESK_CODE_LINES[(r + animFrame) % DESK_CODE_LINES.length];
          wctx.fillStyle = ln[0];
          wctx.fillRect(mx + 4 + (r % 2) * 2, my + 2 + r * 2, Math.min(13, ln[1]), 1);
        }
      } else if (desk.screenTheme === "logs") {
        for (let r = 0; r < 4; r++) {
          wctx.fillStyle = (r + animFrame) % 3 === 0 ? "#fbbf24" : "#34d399";
          wctx.fillRect(mx + 3, my + 2 + r * 2, 2, 1);
          wctx.fillStyle = "#93c5fd";
          wctx.fillRect(mx + 6, my + 2 + r * 2, 7 + ((r * 3 + animFrame * 2) % 7), 1);
        }
      } else if (desk.screenTheme === "design") {
        // Artboard canvas + color swatches strip
        wctx.fillStyle = "#a78bfa";
        wctx.fillRect(mx + 3, my + 2, 6, 8);
        wctx.fillStyle = "#f472b6";
        wctx.fillRect(mx + 11, my + 2 + (animFrame % 2), 8, 3);
        wctx.fillStyle = "#38bdf8";
        wctx.fillRect(mx + 11, my + 7, 5 + (animFrame % 3), 3);
        wctx.fillStyle = "#fde68a";
        wctx.fillRect(mx + 4, my + 3, 2, 2);
      } else {
        // Mini bar chart + warm trend dot caps
        for (let i = 0; i < 5; i++) {
          const bh = DESK_CHART_BARS[(i + animFrame) % DESK_CHART_BARS.length];
          wctx.fillStyle = i % 2 === 0 ? "#34d399" : "#60a5fa";
          wctx.fillRect(mx + 3 + i * 3, my + 10 - bh, 2, bh);
          wctx.fillStyle = "#fef08a";
          wctx.fillRect(mx + 3 + i * 3, my + 9 - bh, 2, 1);
        }
      }
    } else {
      wctx.fillStyle = "#597099";
      wctx.fillRect(mx + 5, my + 4, 3, 4);
      wctx.fillRect(mx + 9, my + 4, 1, 1);
      wctx.fillRect(mx + 9, my + 7, 1, 1);
      wctx.fillRect(mx + 12, my + 4, 3, 4);
      wctx.fillStyle = "#182135";
      wctx.fillRect(mx + 6, my + 5, 1, 2);
      wctx.fillRect(mx + 13, my + 5, 1, 2);
    }

    // Tiny pastel sticky note pinned onto monitor bezel corner
    if (decor.hasBezelNote) {
      wctx.fillStyle = decor.bezelNoteCol;
      wctx.fillRect(mx + 1, my, 3, 2);
    }

    // Crisp warm lit bulb filament right under desk lamp shade (unmistakably ON at dusk/night!)
    const lampLit = frameDarkGate > 0.05 || (occupied && lit.lampGlow > 0.35);
    if (lampLit) {
      wctx.fillStyle = "#ffe28a";
      wctx.fillRect(x + 37, y + 1, 5, 2);
      wctx.fillStyle = "#fff4bd";
      wctx.fillRect(x + 38, y + 1, 3, 1);
      wctx.fillStyle = "#ffffff";
      wctx.fillRect(x + 39, y + 1, 1, 1);
    }

    // Individualized Unpacking micro-props (deterministic per desk index):
    // 1) Upper-left slot: varied succulent / blooming cactus / twin cactus OR ceramic pen cup
    if (decor.plantKind === 0) {
      wctx.drawImage(sprites.miniCactus, x + 2, y - 3);
    } else if (decor.plantKind === 1) {
      wctx.drawImage(sprites.miniSucculent, x + 2, y - 3);
    } else if (decor.plantKind === 2) {
      wctx.drawImage(sprites.miniTwinCactus, x + 2, y - 3);
    } else {
      wctx.drawImage(sprites.penCup, x + 3, y - 1);
    }

    // 2) Secondary cycling prop: side mini-laptop / sketchbook+stylus / headphone stand / leaning photo
    if (decor.sidePropKind === 0) {
      wctx.drawImage(sprites.sideLaptop, x + 1, y + 6);
    } else if (decor.sidePropKind === 1) {
      wctx.drawImage(sprites.sideSketchbook, x + 1, y + 6);
    } else if (decor.sidePropKind === 2) {
      wctx.drawImage(sprites.sideHeadphones, x + 2, y + 5);
    } else {
      wctx.drawImage(sprites.sidePhoto, x + 2, y + 6);
    }

    // 3) Compact pen cup or tiny sticky note near right side (clear of lamp & mat)
    if (decor.plantKind >= 0 && decor.hasPenCup) {
      wctx.drawImage(sprites.penCup, x + 34, y + 2);
    } else {
      wctx.fillStyle = ink;
      wctx.fillRect(x + 36, y + 4, 5, 4);
      wctx.fillStyle = decor.noteCol;
      wctx.fillRect(x + 37, y + 5, 3, 2);
    }

    // 4) Colorful mug perched on a warm cork coaster (front-right beside lamp base)
    const mugX = x + 39;
    const mugY = y + 9;
    wctx.fillStyle = "#b88d5c"; // cork coaster
    wctx.fillRect(mugX - 1, mugY + 3, 7, 2);
    wctx.fillStyle = ink;
    wctx.fillRect(mugX, mugY, 5, 4);
    wctx.fillStyle = decor.mugCol;
    wctx.fillRect(mugX + 1, mugY + 1, 3, 2);
    wctx.fillStyle = "#6e462d"; // coffee surface pixel
    wctx.fillRect(mugX + 2, mugY + 1, 1, 1);
  }

  function drawHolographicTerritoryMap() {
    const tbl = layout.meetingRoom.table;
    const pt = gridToPixel(tbl.gx, tbl.gy);
    const cx = pt.x | 0;
    const cy = pt.y | 0;
    const hoverBoost = hoveredHit?.kind === "zone" && hoveredHit.data?.action === "territory_map" ? 0.32 : 0;
    const alpha = Math.min(1, 0.72 * lit.holoBoost + hoverBoost);
    const bob = reducedMotion ? 0 : Math.round(Math.sin(simTime * 2.6) * 1.5);
    const hy = cy - 12 + bob;

    wctx.globalAlpha = 0.20 * alpha;
    wctx.fillStyle = "#60a5fa";
    wctx.fillRect(cx - 14, cy - 6, 28, 7);
    wctx.globalAlpha = 0.24 * alpha;
    wctx.fillStyle = "#93c5fd";
    wctx.fillRect(cx - 10, hy + 7, 20, 6);

    wctx.fillStyle = "#2563eb";
    wctx.fillRect(cx - 20, hy, 40, 12);
    wctx.globalAlpha = 0.78 * alpha;
    wctx.fillStyle = "#93c5fd";
    wctx.fillRect(cx - 20, hy, 40, 1);
    wctx.fillRect(cx - 20, hy + 11, 40, 1);
    wctx.fillRect(cx - 20, hy, 1, 12);
    wctx.fillRect(cx + 19, hy, 1, 12);

    wctx.globalAlpha = alpha;
    wctx.fillStyle = "#60a5fa"; wctx.fillRect(cx - 16, hy + 2, 11, 4);
    wctx.fillStyle = "#c084fc"; wctx.fillRect(cx + 1, hy + 2, 13, 4);
    wctx.fillStyle = "#fbbf24"; wctx.fillRect(cx + 3, hy + 7, 11, 3);
    wctx.fillStyle = "#34d399"; wctx.fillRect(cx - 15, hy + 7, 12, 3);

    if (!reducedMotion) {
      const scanX = cx - 19 + (((simTime * 22) | 0) % 38);
      wctx.globalAlpha = 0.75 * alpha;
      wctx.fillStyle = "#ffffff";
      wctx.fillRect(scanX, hy + 1, 1, 10);
    }

    wctx.globalAlpha = 1;
    const pulse = !reducedMotion && Math.sin(simTime * 4.5) > 0 ? 1 : 0;
    wctx.fillStyle = "#ffffff";
    wctx.fillRect(cx - 11, hy + 3 - pulse, 2, 2);
    wctx.fillRect(cx + 7, hy + 3, 2, 2);
    wctx.fillRect(cx + 8, hy + 8 - pulse, 2, 2);
  }

  function drawGlassPartitionWall(x0, y0, x1, y1, wallH = 24, highlight = false) {
    const isHoriz = Math.abs(y1 - y0) < Math.abs(x1 - x0);
    const isNight = townState.dayPhase === "night" || townState.dayPhase === "evening";
    const glassCol = isNight
      ? (highlight ? "rgba(125, 190, 255, 0.30)" : "rgba(96, 158, 232, 0.19)")
      : (highlight ? "rgba(130, 196, 245, 0.36)" : "rgba(166, 214, 245, 0.24)");
    const frameCol = highlight ? (layout.theme.colors.accent || "#2860e1") : (layout.theme.colors.glassMullion || "#3a4254");

    if (isHoriz) {
      const x = Math.min(x0, x1) | 0;
      const w = Math.abs(x1 - x0) | 0;
      const y = y0 | 0;
      if (w <= 1) return;
      wctx.fillStyle = glassCol;
      wctx.fillRect(x, y - wallH, w, wallH);
      // Pre-baked frosted privacy band & 1px diagonal pixel glass reflections (2 drawImage blits!)
      const strip = glowStamps.glassPatternStrip;
      if (w > 7) {
        const dashSpan = Math.min(256, (((w - 8) / 5) | 0) * 5 + 3);
        wctx.drawImage(strip, 0, 0, dashSpan, 1, x + 3, y - (wallH >> 1), dashSpan, 1);
      }
      if (w > 14) {
        const sheenSpan = Math.min(256, (((w - 15) / 20) | 0) * 20 + 11);
        wctx.drawImage(strip, 0, 2, sheenSpan, 10, x + 6, y - wallH + 4, sheenSpan, 10);
      }
      wctx.fillStyle = frameCol;
      wctx.fillRect(x, y - wallH, w, 2);
      wctx.fillRect(x, y - 1, w, 2);
      wctx.fillRect(x, y - wallH, 2, wallH + 1);
      wctx.fillRect(x + w - 2, y - wallH, 2, wallH + 1);
    } else {
      const x = x0 | 0;
      const yTop = Math.min(y0, y1) | 0;
      const len = Math.abs(y1 - y0) | 0;
      wctx.fillStyle = glassCol;
      wctx.fillRect(x - 1, yTop - 6, 4, len + 6);
      wctx.fillStyle = frameCol;
      wctx.fillRect(x, yTop - 6, 2, len + 6);
      wctx.fillStyle = "rgba(255, 255, 255, 0.38)";
      wctx.fillRect(x + 2, yTop, 1, Math.max(2, len - 4));
    }
  }

  function drawSprintBoardBadge() {
    const sb = layout.meetingRoom.sprintBoard;
    const pt = gridToPixel(sb.gx, sb.gy);
    const ink = layout.theme.colors.ink || DEFAULT_INK;
    const hl = hoveredHit?.kind === "zone" && hoveredHit.data?.action === "board";
    const x = (pt.x - 14) | 0;
    const y = (pt.y - 18) | 0;
    // Soft shadow + wood/dark frame
    wctx.fillStyle = "rgba(32, 36, 50, 0.14)";
    wctx.fillRect(x + 1, y + 17, 26, 2);
    wctx.fillStyle = hl ? "#f59e0b" : ink;
    wctx.fillRect(x, y, 28, 17);
    wctx.fillStyle = "#faf6ee";
    wctx.fillRect(x + 1, y + 1, 26, 15);
    // Subtle 3-column kanban dividers & header bars
    wctx.fillStyle = "#e2ddd2";
    wctx.fillRect(x + 9, y + 2, 1, 13);
    wctx.fillRect(x + 18, y + 2, 1, 13);
    wctx.fillStyle = "#475569";
    wctx.fillRect(x + 2, y + 2, 6, 1);
    wctx.fillRect(x + 11, y + 2, 6, 1);
    wctx.fillRect(x + 20, y + 2, 6, 1);
    // Sticky-note grid + tiny flowchart link arrow
    wctx.fillStyle = "#fbbf24"; wctx.fillRect(x + 2, y + 4, 5, 4);
    wctx.fillStyle = "#f472b6"; wctx.fillRect(x + 3, y + 9, 5, 4);
    wctx.fillStyle = "#60a5fa"; wctx.fillRect(x + 11, y + 4, 5, 4);
    wctx.fillStyle = "#a78bfa"; wctx.fillRect(x + 11, y + 10, 5, 3);
    wctx.fillStyle = "#34d399"; wctx.fillRect(x + 20, y + 4, 5, 4);
    wctx.fillStyle = "#2dd4bf"; wctx.fillRect(x + 20, y + 9, 5, 3);
    // Tiny text lines / connector inside sticky notes
    wctx.fillStyle = "#94a3b8";
    wctx.fillRect(x + 8, y + 6, 3, 1);
    wctx.fillRect(x + 16, y + 6, 4, 1);
    // Bottom aluminum marker tray with 3 colored 1px markers & dark eraser!
    wctx.fillStyle = "#94a3b8";
    wctx.fillRect(x + 5, y + 16, 18, 2);
    wctx.fillStyle = "#ef4444"; wctx.fillRect(x + 7, y + 15, 3, 1);
    wctx.fillStyle = "#2563eb"; wctx.fillRect(x + 11, y + 15, 3, 1);
    wctx.fillStyle = "#10b981"; wctx.fillRect(x + 15, y + 15, 3, 1);
    wctx.fillStyle = "#334155"; wctx.fillRect(x + 19, y + 15, 3, 1); // eraser
  }

  function drawFrostedStarWhiteboard() {
    const wb = layout.whiteboard;
    const pt = gridToPixel(wb.gx, wb.gy);
    const x = pt.x | 0;
    const y = pt.y | 0;
    const w = (wb.gw * TILE) | 0;
    const ink = layout.theme.colors.ink || DEFAULT_INK;
    const hl = hoveredHit?.kind === "zone" && hoveredHit.data?.action === "star_map";

    wctx.fillStyle = "rgba(32, 36, 50, 0.16)";
    wctx.fillRect(x + 2, y + 13, w - 4, 3);
    wctx.fillStyle = ink;
    wctx.fillRect(x + 4, y + 4, 3, 11);
    wctx.fillRect(x + w - 7, y + 4, 3, 11);
    wctx.fillRect(x + 2, y + 13, 7, 2);
    wctx.fillRect(x + w - 9, y + 13, 7, 2);
    wctx.fillStyle = "#c7ced9";
    wctx.fillRect(x + 5, y + 5, 1, 8);
    wctx.fillRect(x + w - 6, y + 5, 1, 8);

    const by = y - 20;
    const bh = 26;
    wctx.fillStyle = hl ? "#7c3aed" : ink;
    wctx.fillRect(x + 1, by, w - 2, bh);
    const nightMode = townState.dayPhase === "night" || townState.dayPhase === "evening" || townState.dayPhase === "dusk";
    wctx.fillStyle = nightMode ? "#172546" : "#edf4fb";
    wctx.fillRect(x + 3, by + 2, w - 6, bh - 4);
    wctx.fillStyle = nightMode ? "rgba(130, 170, 255, 0.10)" : "rgba(255, 255, 255, 0.65)";
    wctx.fillRect(x + 4, by + 3, w - 8, 4);
    // Subtle corner sticky notes + faint grid guide line
    wctx.fillStyle = nightMode ? "rgba(148, 163, 184, 0.16)" : "rgba(148, 163, 184, 0.24)";
    wctx.fillRect(x + 4, by + 13, w - 8, 1);
    wctx.fillStyle = "#fde68a"; wctx.fillRect(x + w - 10, by + 4, 4, 3);
    wctx.fillStyle = "#f472b6"; wctx.fillRect(x + 4, by + 18, 4, 3);

    let c0 = "#3b82f6", c1 = "#a855f7", c2 = "#f59e0b", c3 = "#22c55e", c4 = "#ec7a3a";
    let ci = 0;
    for (const a of actors.values()) {
      if (a.kind !== "employee") continue;
      if (ci === 0) c0 = a.hex;
      else if (ci === 1) c1 = a.hex;
      else if (ci === 2) c2 = a.hex;
      else if (ci === 3) c3 = a.hex;
      else if (ci === 4) c4 = a.hex;
      ci++;
      if (ci >= 5) break;
    }

    const p0x = x + 10, p0y = by + 10;
    const p1x = x + 22, p1y = by + 7;
    const p2x = x + 36, p2y = by + 11;
    const p3x = x + 31, p3y = by + 18;
    const p4x = x + 15, p4y = by + 18;

    wctx.strokeStyle = nightMode ? "rgba(167, 198, 255, 0.65)" : "rgba(100, 130, 185, 0.55)";
    wctx.lineWidth = 1;
    wctx.beginPath();
    wctx.moveTo(p0x + 0.5, p0y + 0.5); wctx.lineTo(p1x + 0.5, p1y + 0.5);
    wctx.lineTo(p2x + 0.5, p2y + 0.5); wctx.lineTo(p3x + 0.5, p3y + 0.5);
    wctx.lineTo(p4x + 0.5, p4y + 0.5); wctx.lineTo(p0x + 0.5, p0y + 0.5);
    wctx.moveTo(p1x + 0.5, p1y + 0.5); wctx.lineTo(p3x + 0.5, p3y + 0.5);
    wctx.stroke();

    drawStarWhiteboardNode(wctx, p0x, p0y, c0, 0, nightMode, reducedMotion, simTime);
    drawStarWhiteboardNode(wctx, p1x, p1y, c1, 1, nightMode, reducedMotion, simTime);
    drawStarWhiteboardNode(wctx, p2x, p2y, c2, 2, nightMode, reducedMotion, simTime);
    drawStarWhiteboardNode(wctx, p3x, p3y, c3, 3, nightMode, reducedMotion, simTime);
    drawStarWhiteboardNode(wctx, p4x, p4y, c4, 4, nightMode, reducedMotion, simTime);

    // Bottom marker tray w/ 3 colored 1px dry-erase markers & dark felt eraser
    wctx.fillStyle = "#aeb7c6";
    wctx.fillRect(x + 9, by + bh - 2, w - 18, 2);
    wctx.fillStyle = "#ef4444"; wctx.fillRect(x + 12, by + bh - 3, 4, 1);
    wctx.fillStyle = "#3b82f6"; wctx.fillRect(x + 18, by + bh - 3, 4, 1);
    wctx.fillStyle = "#10b981"; wctx.fillRect(x + 24, by + bh - 3, 4, 1);
    wctx.fillStyle = "#334155"; wctx.fillRect(x + w - 16, by + bh - 3, 4, 1);
  }

  function getTrophyPedestalPixel(slotIndex) {
    const peds = layout.trophyShelf?.pedestals || [];
    if (!peds.length) return null;
    const p = peds[((slotIndex | 0) % peds.length + peds.length) % peds.length];
    const base = gridToPixel(layout.trophyShelf.gx, layout.trophyShelf.gy);
    const col = p.index % 4;
    const row = p.shelfRow;
    return {
      x: base.x + 11 + col * 14,
      y: base.y - 6 + row * 8,
    };
  }

  function drawTrophyShelfAndItems() {
    const ts = layout.trophyShelf;
    const pt = gridToPixel(ts.gx, ts.gy);
    const x = pt.x | 0;
    const y = (pt.y - 14) | 0;
    const hl = hoveredHit?.kind === "zone" && hoveredHit.data?.action === "trophies";

    // Grounded contact drop-shadow under Shaker display cabinet
    wctx.fillStyle = "rgba(32, 36, 50, 0.16)";
    wctx.fillRect(x + 3, y + 27, 58, 3);
    // Drawn at (x - 2, y - 6) so both 4-slot trophy tiers align 100% pixel-exact with getTrophyPedestalPixel!
    wctx.drawImage(sprites.trophyShelf, x - 2, y - 6);

    if (hl) {
      wctx.strokeStyle = "rgba(234, 179, 84, 0.9)";
      wctx.lineWidth = 1;
      wctx.strokeRect(x + 0.5, y + 0.5, 63, 29);
    }

    let claimedMask = 0;
    for (let i = 0; i < trophies.length; i++) {
      const t = trophies[i];
      const slotIdx = ((t.slotIndex ?? i) % 8 + 8) % 8;
      claimedMask |= 1 << slotIdx;
      const pos = getTrophyPedestalPixel(slotIdx);
      if (!pos) continue;
      const spr = sprites.trophies[t.icon] || sprites.trophies.golden_scroll;
      wctx.drawImage(spr, (pos.x - 6) | 0, (pos.y - 8) | 0);
      if (!reducedMotion && Math.sin(simTime * 3.8 + i * 1.7) > 0.78) {
        wctx.fillStyle = "#fff9d6";
        wctx.fillRect((pos.x + 2) | 0, (pos.y - 7) | 0, 2, 2);
      }
      if (hoveredHit?.kind === "trophy" && hoveredHit.id === t.id) {
        wctx.strokeStyle = "#fbbf24";
        wctx.lineWidth = 1;
        wctx.strokeRect(pos.x - 6.5, pos.y - 8.5, 13, 13);
      }
    }

    wctx.fillStyle = "rgba(180, 150, 96, 0.45)";
    for (let i = 0; i < 8; i++) {
      if (claimedMask & (1 << i)) continue;
      const pos = getTrophyPedestalPixel(i);
      if (pos) wctx.fillRect((pos.x - 2) | 0, (pos.y + 1) | 0, 4, 1);
    }
  }

  function drawBrassPendants() {
    const pendants = layout.espressoBar?.pendants || [];
    if (!pendants.length) return;
    const ink = layout.theme.colors.ink || DEFAULT_INK;
    const brass = layout.theme.colors.brass || "#eab354";
    const baseY = pendants[0].gy * TILE;
    const globeY = (baseY - 26) | 0;
    const rodTop = Math.max(16, globeY - 30);
    const isLit = frameDarkGate > 0.05 && lit.pendantGlow > 0.08;

    if (pendants.length >= 2) {
      let x0 = Infinity;
      let x1 = -Infinity;
      for (let i = 0; i < pendants.length; i++) {
        const px = (pendants[i].gx + 0.5) * TILE;
        if (px < x0) x0 = px;
        if (px > x1) x1 = px;
      }
      wctx.fillStyle = ink;
      wctx.fillRect((x0 - 8) | 0, rodTop - 1, (x1 - x0 + 17) | 0, 3);
      wctx.fillStyle = cachedBrassRodCol;
      wctx.fillRect((x0 - 7) | 0, rodTop, (x1 - x0 + 15) | 0, 1);
    }
    for (let i = 0; i < pendants.length; i++) {
      const x = ((pendants[i].gx + 0.5) * TILE) | 0;
      wctx.fillStyle = "#8a6d3b";
      wctx.fillRect(x, rodTop + 1, 1, globeY - rodTop - 1);
      wctx.fillStyle = ink;
      wctx.fillRect(x - 2, globeY - 2, 5, 3);
      wctx.fillStyle = brass;
      wctx.fillRect(x - 1, globeY - 1, 3, 2);
      wctx.fillStyle = ink;
      wctx.fillRect(x - 3, globeY + 1, 7, 6);
      wctx.fillRect(x - 2, globeY, 5, 8);
      if (isLit) {
        // Warm glowing amber glass globe + crisp bright filament pixel core!
        wctx.fillStyle = "#ffd966";
        wctx.fillRect(x - 2, globeY + 1, 5, 6);
        wctx.fillStyle = "#fff0bc";
        wctx.fillRect(x - 2, globeY + 2, 5, 4);
        wctx.fillStyle = "#fffbe0";
        wctx.fillRect(x - 1, globeY + 2, 3, 3);
        wctx.fillStyle = "#ffffff";
        wctx.fillRect(x, globeY + 3, 1, 2);
      } else {
        wctx.fillStyle = "#f2e7cf";
        wctx.fillRect(x - 2, globeY + 1, 5, 6);
        wctx.fillStyle = "#ffffff";
        wctx.fillRect(x - 1, globeY + 2, 2, 2);
      }
    }
  }

  // Crisp pixel `z` / `Z` glyph renderer (zero font blur, zero allocations!)
  function drawPixelZGlyph(x, y, size, fillCol, inkCol) {
    const ix = x | 0;
    const iy = y | 0;
    if (size <= 3) {
      wctx.fillStyle = inkCol;
      wctx.fillRect(ix, iy + 1, 3, 1);
      wctx.fillRect(ix, iy + 3, 3, 1);
      wctx.fillStyle = fillCol;
      wctx.fillRect(ix, iy, 3, 1);
      wctx.fillRect(ix + 1, iy + 1, 1, 1);
      wctx.fillRect(ix, iy + 2, 3, 1);
    } else if (size === 4) {
      wctx.fillStyle = inkCol;
      wctx.fillRect(ix, iy + 1, 4, 1);
      wctx.fillRect(ix, iy + 4, 4, 1);
      wctx.fillStyle = fillCol;
      wctx.fillRect(ix, iy, 4, 1);
      wctx.fillRect(ix + 2, iy + 1, 1, 1);
      wctx.fillRect(ix + 1, iy + 2, 1, 1);
      wctx.fillRect(ix, iy + 3, 4, 1);
    } else {
      wctx.fillStyle = inkCol;
      wctx.fillRect(ix, iy + 1, 5, 1);
      wctx.fillRect(ix, iy + 5, 5, 1);
      wctx.fillStyle = fillCol;
      wctx.fillRect(ix, iy, 5, 1);
      wctx.fillRect(ix + 3, iy + 1, 1, 1);
      wctx.fillRect(ix + 2, iy + 2, 1, 1);
      wctx.fillRect(ix + 1, iy + 3, 1, 1);
      wctx.fillRect(ix, iy + 4, 5, 1);
    }
  }

  function drawFloatingPixelZzz(originX, originY, seed, nowMs, isNightSleep) {
    const ink = layout.theme.colors.ink || DEFAULT_INK;
    const colA = isNightSleep ? "#e0e7ff" : "#fef3c7";
    const colB = isNightSleep ? "#fef9c3" : "#ffffff";
    if (reducedMotion) {
      wctx.globalAlpha = 0.85;
      drawPixelZGlyph(originX, originY - 2, 3, colA, ink);
      drawPixelZGlyph(originX + 4, originY - 7, 4, colB, ink);
      wctx.globalAlpha = 1;
      return;
    }
    const baseT = nowMs * 0.00036 + (seed % 47) * 0.07;
    for (let k = 0; k < 3; k++) {
      const p = (baseT + k * 0.333) % 1;
      const alpha = p < 0.16 ? p / 0.16 : p > 0.72 ? (1 - p) / 0.28 : 1;
      if (alpha <= 0.05) continue;
      const driftY = Math.round(p * 14);
      const driftX = Math.round(k * 2 + p * 4 + Math.sin(p * Math.PI * 2 + k) * 1.4);
      const sz = p < 0.35 ? 3 : p < 0.72 ? 4 : 5;
      wctx.globalAlpha = alpha * 0.9;
      drawPixelZGlyph(originX + driftX, originY - driftY, sz, k === 1 ? colB : colA, ink);
    }
    wctx.globalAlpha = 1;
  }

  // Reusable zero-GC lookup mapping `bed.id -> tucked employee actor` per frame
  const tuckedActorByBedId = new Map();
  let frameBedroomRestingCount = 0;

  function drawBedroomMiniArt(fx, fy, variant, pal, ink, brass) {
    wctx.fillStyle = ink;
    wctx.fillRect(fx, fy, 12, 9);
    wctx.fillStyle = pal.bedWood || "#9c744c";
    wctx.fillRect(fx + 1, fy + 1, 10, 7);
    if (variant === "moon") {
      // Dreamy indigo night sky w/ golden crescent moon & tiny star
      wctx.fillStyle = "#263357";
      wctx.fillRect(fx + 2, fy + 2, 8, 5);
      wctx.fillStyle = "#fde68a";
      wctx.fillRect(fx + 4, fy + 3, 2, 3);
      wctx.fillStyle = "#263357";
      wctx.fillRect(fx + 5, fy + 3, 1, 2);
      wctx.fillStyle = "#fffbeb";
      wctx.fillRect(fx + 8, fy + 3, 1, 1);
      wctx.fillRect(fx + 7, fy + 5, 1, 1);
    } else if (variant === "botanical") {
      // Calm framed sage botanical sprig on cream mat
      wctx.fillStyle = "#f7f4ec";
      wctx.fillRect(fx + 2, fy + 2, 8, 5);
      wctx.fillStyle = "#4d7c58";
      wctx.fillRect(fx + 5, fy + 3, 1, 3);
      wctx.fillStyle = "#78a97e";
      wctx.fillRect(fx + 4, fy + 3, 1, 2);
      wctx.fillRect(fx + 6, fy + 4, 2, 1);
      wctx.fillRect(fx + 6, fy + 2, 1, 1);
    } else {
      // Soft dusk horizon print
      wctx.fillStyle = "#93c5fd";
      wctx.fillRect(fx + 2, fy + 2, 8, 3);
      wctx.fillStyle = pal.blankets?.[1] || "#c98b70";
      wctx.fillRect(fx + 2, fy + 5, 8, 2);
      wctx.fillStyle = brass;
      wctx.fillRect(fx + 5, fy + 4, 2, 1);
    }
  }

  function drawBedroomWallNorth(br, hlBed) {
    const pal = br.palette || OFFICE_BEDROOM_PALETTES[layout.themeId] || OFFICE_BEDROOM_PALETTES.nordic;
    const ink = layout.theme.colors.ink || DEFAULT_INK;
    const brass = layout.theme.colors.brass || "#eab354";
    const capCol = pal.wallAccent || "#c9aa80";
    const capHi = shadeHex(capCol, 18);
    const faceCol = pal.wallTint || "#f3ece1";
    const wainscot = shadeHex(faceCol, -14);
    const frameOutline = hlBed ? "#8b6fa8" : ink;

    // East-wing annex mode: north wall (gy=5, y=80..94) sits right under the north exterior fascia & 3-tile window!
    // Render crisp interior wainscoting baseboard strip without covering win_bedroom_north (y=16..76) or bed_1/bed_2!
    if (br.isAnnex) {
      const sx = (br.gx * TILE + 8) | 0; // 600
      const sy = (br.gy * TILE) | 0; // 80
      const sx1 = Math.min(WORLD_W - 8, (br.gx + br.gw) * TILE - 8); // 728
      const sw = sx1 - sx;
      wctx.fillStyle = "rgba(38, 36, 52, 0.14)";
      wctx.fillRect(sx, sy + 14, sw, 3);
      wctx.fillStyle = faceCol;
      wctx.fillRect(sx, sy, sw, 14);
      wctx.fillStyle = wainscot;
      wctx.fillRect(sx, sy + 7, sw, 6);
      wctx.fillStyle = capCol;
      wctx.fillRect(sx, sy + 6, sw, 1);
      wctx.fillRect(sx, sy + 12, sw, 2);
      wctx.fillStyle = capHi;
      wctx.fillRect(sx, sy + 12, sw, 1);
      wctx.fillStyle = frameOutline;
      wctx.fillRect(sx, sy + 14, sw, 1);
      // Re-emphasize oak shadow lip right underneath win_bedroom_north
      if (br.window) {
        const bwx = (br.window.gx * TILE) | 0;
        const bww = (br.window.length * TILE) | 0;
        wctx.fillStyle = "rgba(38, 36, 52, 0.12)";
        wctx.fillRect(bwx - 2, sy, bww + 4, 2);
      }
      return;
    }

    const walls = br.walls || [];
    for (let i = 0; i < walls.length; i++) {
      const seg = walls[i];
      if (seg.side !== "north") continue;
      const sx = (seg.gx * TILE) | 0;
      const sy = (seg.gy * TILE) | 0;
      const sw = (seg.gw * TILE) | 0;
      // Soft cast shadow just south of partition base
      wctx.fillStyle = "rgba(38, 36, 52, 0.14)";
      wctx.fillRect(sx, sy + 13, sw, 3);
      // Warm architectural plaster partition (compact height so beds stay super readable!)
      wctx.fillStyle = frameOutline;
      wctx.fillRect(sx, sy - 6, sw, 20);
      wctx.fillStyle = capCol;
      wctx.fillRect(sx + 1, sy - 5, sw - 2, 4);
      wctx.fillStyle = capHi;
      wctx.fillRect(sx + 1, sy - 5, sw - 2, 1);
      wctx.fillStyle = faceCol;
      wctx.fillRect(sx + 1, sy - 1, sw - 2, 13);
      // Warm lower wainscoting molding strip
      wctx.fillStyle = wainscot;
      wctx.fillRect(sx + 1, sy + 9, sw - 2, 3);
      wctx.fillStyle = capCol;
      wctx.fillRect(sx + 1, sy + 8, sw - 2, 1);
      // Tiny dreamy framed pixel artwork mounted neatly on wide north-wall flanks!
      if (sw >= 28) {
        const isLeft = seg.id.includes("left") || seg.gx === br.gx;
        const artSpec = (br.wallArt || [])[isLeft ? 0 : 1];
        const variant = artSpec?.variant || (isLeft ? "moon" : "botanical");
        const ax = sx + ((sw - 12) >> 1);
        drawBedroomMiniArt(ax, sy - 1, variant, pal, ink, brass);
      }
      // Subtle crescent-moon brass bedroom door plaque right beside the doorway!
      if (seg.id === "wall_north_left" && sw >= 16) {
        const px = sx + sw - 7;
        const py = sy + 1;
        wctx.fillStyle = ink; wctx.fillRect(px, py, 5, 5);
        wctx.fillStyle = "#312e59"; wctx.fillRect(px + 1, py + 1, 3, 3);
        wctx.fillStyle = "#fde68a"; wctx.fillRect(px + 1, py + 1, 2, 2);
        wctx.fillStyle = "#312e59"; wctx.fillRect(px + 2, py + 1, 1, 1);
      }
    }

    // Pleated pixel doorway curtain (`br.curtain`) softly tied back on brass rod
    if (br.curtain && br.curtain.side === "north") {
      const dx0 = (br.curtain.gx * TILE) | 0;
      const dw = (br.curtain.width * TILE) | 0;
      const dy = (br.curtain.gy * TILE) | 0;
      const curMain = pal.curtain || "#efe6d8";
      const curHi = shadeHex(curMain, 10);
      const curLo = shadeHex(curMain, -18);
      // Brass curtain rod spanning doorway opening
      wctx.fillStyle = ink;
      wctx.fillRect(dx0 - 2, dy - 6, dw + 4, 3);
      wctx.fillStyle = brass;
      wctx.fillRect(dx0 - 1, dy - 5, dw + 2, 1);
      // Soft top valance ripple
      wctx.fillStyle = curLo;
      wctx.fillRect(dx0, dy - 3, dw, 2);
      wctx.fillStyle = curMain;
      for (let rx = dx0 + 1; rx < dx0 + dw - 1; rx += 4) {
        wctx.fillRect(rx, dy - 3, 2, 2);
      }
      // Left pleated tied-back curtain edge (5px wide — leaves center opening wide & inviting!)
      wctx.fillStyle = ink;
      wctx.fillRect(dx0, dy - 3, 6, 16);
      wctx.fillStyle = curMain;
      wctx.fillRect(dx0, dy - 2, 5, 14);
      wctx.fillStyle = curHi;
      wctx.fillRect(dx0 + 1, dy - 2, 1, 13);
      wctx.fillRect(dx0 + 3, dy - 2, 1, 7);
      wctx.fillStyle = curLo;
      wctx.fillRect(dx0 + 2, dy - 2, 1, 13);
      wctx.fillRect(dx0 + 4, dy + 7, 1, 5);
      wctx.fillStyle = brass;
      wctx.fillRect(dx0, dy + 6, 5, 1); // tie-back cord
      // Right pleated tied-back curtain edge (5px wide)
      const rx0 = dx0 + dw - 5;
      wctx.fillStyle = ink;
      wctx.fillRect(rx0 - 1, dy - 3, 6, 16);
      wctx.fillStyle = curMain;
      wctx.fillRect(rx0, dy - 2, 5, 14);
      wctx.fillStyle = curHi;
      wctx.fillRect(rx0 + 3, dy - 2, 1, 13);
      wctx.fillRect(rx0 + 1, dy - 2, 1, 7);
      wctx.fillStyle = curLo;
      wctx.fillRect(rx0 + 2, dy - 2, 1, 13);
      wctx.fillRect(rx0, dy + 7, 1, 5);
      wctx.fillStyle = brass;
      wctx.fillRect(rx0, dy + 6, 5, 1); // tie-back cord
    }
  }

  function drawBedroomWallSides(br, hlBed) {
    const pal = br.palette || OFFICE_BEDROOM_PALETTES[layout.themeId] || OFFICE_BEDROOM_PALETTES.nordic;
    const ink = layout.theme.colors.ink || DEFAULT_INK;
    const brass = layout.theme.colors.brass || "#eab354";
    const capCol = pal.wallAccent || "#c9aa80";
    const capHi = shadeHex(capCol, 18);
    const frameOutline = hlBed ? "#8b6fa8" : ink;
    const bx = (br.gx * TILE) | 0;
    const by = (br.gy * TILE) | 0;
    const bw = (br.gw * TILE) | 0;
    const bh = (br.gh * TILE) | 0;

    // East-wing annex mode: shared west seam wall with vertical 2-tile doorway (gy = 8..9, y = 128..160)!
    if (br.isAnnex) {
      const wx = bx + 4; // 596..604 centered on shared east wall seam gx=37
      const ex = Math.min(WORLD_W - 12, bx + bw - 14); // 722..728 outer annex east wall
      const topY = by; // 80
      const botY = by + bh - 2; // 206
      const door = br.door;
      if (door && door.side === "west") {
        const gapY0 = (door.gy * TILE) | 0; // 128
        const gapY1 = ((door.gy + door.width) * TILE) | 0; // 160
        // Upper shared west wall (`wall_west_top`, y = 80..128)
        wctx.fillStyle = frameOutline;
        wctx.fillRect(wx, topY, 9, gapY0 - topY);
        wctx.fillStyle = capCol;
        wctx.fillRect(wx + 1, topY + 1, 7, Math.max(0, gapY0 - topY - 2));
        wctx.fillStyle = capHi;
        wctx.fillRect(wx + 1, topY + 1, 2, Math.max(0, gapY0 - topY - 2));
        // Tiny warm crescent-moon bedroom plaque beside top doorway jamb (visible from main office!)
        wctx.fillStyle = ink;
        wctx.fillRect(wx + 1, gapY0 - 9, 6, 6);
        wctx.fillStyle = "#312e59";
        wctx.fillRect(wx + 2, gapY0 - 8, 4, 4);
        wctx.fillStyle = "#fde68a";
        wctx.fillRect(wx + 3, gapY0 - 7, 2, 2);
        wctx.fillStyle = "#312e59";
        wctx.fillRect(wx + 4, gapY0 - 7, 1, 1);
        // Lower shared west wall (`wall_west_bottom`, y = 160..206)
        wctx.fillStyle = frameOutline;
        wctx.fillRect(wx, gapY1, 9, botY - gapY1);
        wctx.fillStyle = capCol;
        wctx.fillRect(wx + 1, gapY1 + 1, 7, Math.max(0, botY - gapY1 - 2));
        wctx.fillStyle = capHi;
        wctx.fillRect(wx + 1, gapY1 + 1, 2, Math.max(0, botY - gapY1 - 2));
        // Warm wooden doorway jamb caps + brass lintel trim
        wctx.fillStyle = pal.bedWood || capCol;
        wctx.fillRect(wx - 1, gapY0 - 2, 11, 3);
        wctx.fillRect(wx - 1, gapY1 - 1, 11, 3);
        wctx.fillStyle = brass;
        wctx.fillRect(wx + 3, gapY0, 2, 1);
        wctx.fillRect(wx + 3, gapY1 - 1, 2, 1);
        // Softly tied-back pleated pixel curtains flanking top (gy=8) & bottom (gy=9) of vertical doorway!
        if (br.curtain && br.curtain.side === "west") {
          const curMain = pal.curtain || "#efe6d8";
          const curHi = shadeHex(curMain, 10);
          const curLo = shadeHex(curMain, -18);
          // Top pleated tie-back bundle (y = 128..134)
          wctx.fillStyle = ink; wctx.fillRect(wx + 1, gapY0, 8, 6);
          wctx.fillStyle = curMain; wctx.fillRect(wx + 2, gapY0 + 1, 6, 4);
          wctx.fillStyle = curHi; wctx.fillRect(wx + 2, gapY0 + 1, 6, 1);
          wctx.fillStyle = curLo; wctx.fillRect(wx + 2, gapY0 + 3, 6, 1);
          wctx.fillStyle = brass; wctx.fillRect(wx + 4, gapY0 + 1, 1, 4);
          // Bottom pleated tie-back bundle (y = 154..160)
          wctx.fillStyle = ink; wctx.fillRect(wx + 1, gapY1 - 6, 8, 6);
          wctx.fillStyle = curMain; wctx.fillRect(wx + 2, gapY1 - 5, 6, 4);
          wctx.fillStyle = curHi; wctx.fillRect(wx + 2, gapY1 - 5, 6, 1);
          wctx.fillStyle = curLo; wctx.fillRect(wx + 2, gapY1 - 3, 6, 1);
          wctx.fillStyle = brass; wctx.fillRect(wx + 4, gapY1 - 5, 1, 4);
        }
      } else {
        wctx.fillStyle = frameOutline;
        wctx.fillRect(wx, topY, 9, botY - topY);
        wctx.fillStyle = capCol;
        wctx.fillRect(wx + 1, topY + 1, 7, botY - topY - 2);
      }

      // Outer annex east wall (`wall_east`, x = 722..728)
      wctx.fillStyle = frameOutline;
      wctx.fillRect(ex, topY, 7, botY - topY);
      wctx.fillStyle = capCol;
      wctx.fillRect(ex + 1, topY + 1, 5, botY - topY - 2);
      wctx.fillStyle = capHi;
      wctx.fillRect(ex + 4, topY + 1, 1, botY - topY - 2);

      // Subtle side-mounted dreamy wall-art frame accents aligned with `br.wallArt` coords
      const arts = br.wallArt || [];
      for (let i = 0; i < arts.length; i++) {
        const a = arts[i];
        const ay = (a.gy * TILE + 2) | 0;
        if (a.wall === "west") {
          wctx.fillStyle = ink; wctx.fillRect(wx + 8, ay, 2, 10);
          wctx.fillStyle = a.variant === "moon" ? "#fde68a" : "#78a97e";
          wctx.fillRect(wx + 8, ay + 2, 1, 6);
        } else if (a.wall === "east") {
          wctx.fillStyle = ink; wctx.fillRect(ex - 1, ay, 2, 10);
          wctx.fillStyle = a.variant === "moon" ? "#fde68a" : "#78a97e";
          wctx.fillRect(ex, ay + 2, 1, 6);
        }
      }
      return;
    }

    const sideTop = by - 5;
    const sideH = bh + 5;
    // Slim 6px outer side walls keeping interior beds completely readable!
    // West wall
    wctx.fillStyle = frameOutline;
    wctx.fillRect(bx, sideTop, 6, sideH);
    wctx.fillStyle = capCol;
    wctx.fillRect(bx + 1, sideTop + 1, 4, sideH - 2);
    wctx.fillStyle = capHi;
    wctx.fillRect(bx + 1, sideTop + 1, 1, sideH - 2);
    // East wall
    wctx.fillStyle = frameOutline;
    wctx.fillRect(bx + bw - 6, sideTop, 6, sideH);
    wctx.fillStyle = capCol;
    wctx.fillRect(bx + bw - 5, sideTop + 1, 4, sideH - 2);
    wctx.fillStyle = capHi;
    wctx.fillRect(bx + bw - 2, sideTop + 1, 1, sideH - 2);

    // Subtle slim side-mounted frame accent strips aligned with `br.wallArt` coords
    const arts = br.wallArt || [];
    for (let i = 0; i < arts.length; i++) {
      const a = arts[i];
      const ay = (a.gy * TILE + 2) | 0;
      if (a.wall === "west") {
        wctx.fillStyle = ink; wctx.fillRect(bx + 5, ay, 2, 10);
        wctx.fillStyle = a.variant === "moon" ? "#fde68a" : "#78a97e";
        wctx.fillRect(bx + 5, ay + 2, 1, 6);
      } else if (a.wall === "east") {
        wctx.fillStyle = ink; wctx.fillRect(bx + bw - 7, ay, 2, 10);
        wctx.fillStyle = a.variant === "moon" ? "#fde68a" : "#78a97e";
        wctx.fillRect(bx + bw - 6, ay + 2, 1, 6);
      }
    }
  }

  function drawBedroomWallSouth(br, hlBed) {
    const pal = br.palette || OFFICE_BEDROOM_PALETTES[layout.themeId] || OFFICE_BEDROOM_PALETTES.nordic;
    const ink = layout.theme.colors.ink || DEFAULT_INK;
    const capCol = pal.wallAccent || "#c9aa80";
    const capHi = shadeHex(capCol, 18);
    const frameOutline = hlBed ? "#8b6fa8" : ink;
    const bx = br.isAnnex ? (br.gx * TILE + 4) | 0 : (br.gx * TILE) | 0;
    const by = (br.gy * TILE + br.gh * TILE - 6) | 0;
    const bw = br.isAnnex ? (Math.min(WORLD_W - 6, (br.gx + br.gw) * TILE - 6) - bx) : (br.gw * TILE) | 0;
    // Slim low-cutaway south partition cap (6px tall) so bed_3 / bed_4 & sleeping Bots stay 100% readable!
    if (!br.isAnnex) {
      wctx.fillStyle = "rgba(32, 34, 48, 0.16)";
      wctx.fillRect(bx + 1, by + 6, bw - 2, 2);
    }
    wctx.fillStyle = frameOutline;
    wctx.fillRect(bx, by, bw, 6);
    wctx.fillStyle = capCol;
    wctx.fillRect(bx + 1, by + 1, bw - 2, 4);
    wctx.fillStyle = capHi;
    wctx.fillRect(bx + 1, by + 1, bw - 2, 1);

    if (hlBed) {
      wctx.strokeStyle = "rgba(139, 111, 168, 0.85)";
      wctx.lineWidth = 1;
      wctx.strokeRect(bx + 0.5, br.isAnnex ? br.gy * TILE - 0.5 : br.gy * TILE - 5.5, bw - 1, br.isAnnex ? br.gh * TILE : br.gh * TILE + 5);
    }
  }

  // Crisp horizontal lying-down pixel Bot resting head on pillow (drawn BEFORE blanket overlay!)
  function drawSleepingBotOnBed(a, bed, bx, by, breath) {
    const p = a.sheet?.profile;
    const ink = layout.theme.colors.ink || DEFAULT_INK;
    const skin = p?.skin || "#f7dac5";
    const skinLo = shadeHex(skin, -15);
    const hair = p?.hair || "#3c342e";
    const hairHi = p?.hairHi || shadeHex(hair, 18);
    const outfit = p?.outfit || a.hex || "#3b82f6";
    const outfitHi = p?.outfitHi || shadeHex(outfit, 20);
    const faceRight = bed.facing === "right";
    const hy = (by + 5 + (breath < 0 ? 0 : 0)) | 0; // head stays calm on pillow while blanket breathes

    if (faceRight) {
      // Peeking horizontal collar/shoulder tucked under west cream cuff (x = bx+12..bx+16)
      wctx.fillStyle = ink;
      wctx.fillRect(bx + 12, hy + 1, 5, 8);
      wctx.fillStyle = outfit;
      wctx.fillRect(bx + 12, hy + 2, 4, 6);
      wctx.fillStyle = outfitHi;
      wctx.fillRect(bx + 12, hy + 2, 3, 2);
      if (p?.collar) {
        wctx.fillStyle = p.collar;
        wctx.fillRect(bx + 12, hy + 3, 1, 4);
      }
      // Crisp 9×9 rounded chibi head resting squarely on west pillow (bx+4..bx+13)
      const hx = bx + 4;
      wctx.fillStyle = ink;
      wctx.fillRect(hx + 1, hy, 7, 10);
      wctx.fillRect(hx, hy + 1, 9, 8);
      // Warm skin face
      wctx.fillStyle = skin;
      wctx.fillRect(hx + 2, hy + 1, 6, 8);
      wctx.fillStyle = skinLo;
      wctx.fillRect(hx + 2, hy + 8, 5, 1);
      // Hair cap nestled against west headboard + top bangs highlight
      wctx.fillStyle = hair;
      wctx.fillRect(hx + 1, hy + 1, 2, 8);
      wctx.fillRect(hx + 2, hy + 1, 6, 2);
      wctx.fillRect(hx + 1, hy + 7, 2, 2);
      wctx.fillStyle = hairHi;
      wctx.fillRect(hx + 1, hy + 2, 2, 2);
      wctx.fillRect(hx + 4, hy + 1, 2, 1);
      // Tiny signature hat/bow/headband accent pixel so Bot identity stays clear!
      if (p?.hatKind && p.hatKind !== "none") {
        wctx.fillStyle = p.hatKind === "maid" ? "#ffffff" : (p.color || a.hex);
        wctx.fillRect(hx + 1, hy + 3, 2, 3);
      }
      // Calm closed horizontal pixel eye lines + rosy sleeping cheeks
      wctx.fillStyle = ink;
      wctx.fillRect(hx + 3, hy + 5, 2, 1);
      wctx.fillRect(hx + 6, hy + 5, 2, 1);
      wctx.fillStyle = "#ee9e92";
      wctx.fillRect(hx + 3, hy + 6, 1, 1);
      wctx.fillRect(hx + 7, hy + 6, 1, 1);
    } else {
      // Peeking horizontal collar/shoulder tucked under east cream cuff (x = bx+17..bx+21)
      wctx.fillStyle = ink;
      wctx.fillRect(bx + 17, hy + 1, 5, 8);
      wctx.fillStyle = outfit;
      wctx.fillRect(bx + 18, hy + 2, 4, 6);
      wctx.fillStyle = outfitHi;
      wctx.fillRect(bx + 19, hy + 2, 3, 2);
      if (p?.collar) {
        wctx.fillStyle = p.collar;
        wctx.fillRect(bx + 21, hy + 3, 1, 4);
      }
      // Crisp 9×9 rounded chibi head resting squarely on east pillow (bx+21..bx+29)
      const hx = bx + 21;
      wctx.fillStyle = ink;
      wctx.fillRect(hx + 1, hy, 7, 10);
      wctx.fillRect(hx, hy + 1, 9, 8);
      // Warm skin face
      wctx.fillStyle = skin;
      wctx.fillRect(hx + 1, hy + 1, 6, 8);
      wctx.fillStyle = skinLo;
      wctx.fillRect(hx + 2, hy + 8, 5, 1);
      // Hair cap nestled against east headboard + top bangs highlight
      wctx.fillStyle = hair;
      wctx.fillRect(hx + 6, hy + 1, 2, 8);
      wctx.fillRect(hx + 1, hy + 1, 6, 2);
      wctx.fillRect(hx + 6, hy + 7, 2, 2);
      wctx.fillStyle = hairHi;
      wctx.fillRect(hx + 6, hy + 2, 2, 2);
      wctx.fillRect(hx + 3, hy + 1, 2, 1);
      if (p?.hatKind && p.hatKind !== "none") {
        wctx.fillStyle = p.hatKind === "maid" ? "#ffffff" : (p.color || a.hex);
        wctx.fillRect(hx + 6, hy + 3, 2, 3);
      }
      // Calm closed horizontal pixel eye lines + rosy sleeping cheeks
      wctx.fillStyle = ink;
      wctx.fillRect(hx + 1, hy + 5, 2, 1);
      wctx.fillRect(hx + 4, hy + 5, 2, 1);
      wctx.fillStyle = "#ee9e92";
      wctx.fillRect(hx + 1, hy + 6, 1, 1);
      wctx.fillRect(hx + 5, hy + 6, 1, 1);
    }
  }

  function drawBedAndSleeper(bed, nowMs) {
    const bx = (bed.gx * TILE - 1) | 0;
    const by = (bed.gy * TILE - 5) | 0;
    const ci = ((bed.blanketColorIndex | 0) % 4 + 4) % 4;
    const faceRight = bed.facing === "right";
    const occupant = tuckedActorByBedId.get(bed.id) || null;

    // Grounded 2px pixel drop-shadow below bed frame
    wctx.fillStyle = "rgba(32, 34, 48, 0.16)";
    wctx.fillRect(bx + 2, by + 20, 30, 2);
    wctx.fillStyle = "rgba(32, 34, 48, 0.08)";
    wctx.fillRect(bx + 3, by + 22, 28, 1);

    // Cute tiny bedroom slippers right beside the bed (`bed.slippers`)
    if (bed.slippers && sprites.bedSlippers) {
      const slx = Math.round(bed.slippers.gx * TILE - 4);
      const sly = Math.round(bed.slippers.gy * TILE - 2);
      wctx.fillStyle = "rgba(32, 34, 48, 0.11)";
      wctx.fillRect(slx + 1, sly + 5, 7, 1);
      wctx.drawImage(sprites.bedSlippers, slx, sly);
    }

    // Base bed sprite
    const baseSpr = faceRight ? sprites[`bedR_${ci}`] : sprites[`bedL_${ci}`];
    if (baseSpr) wctx.drawImage(baseSpr, bx, by);

    if (occupant) {
      const isHov = hoveredHit && hoveredHit.kind === "npc" && hoveredHit.id === occupant.id;
      const isSel = occupant.id === selectedNpcId || occupant.id === focusedNpcId;
      const isPinned = pinnedIds.has(occupant.id);
      if (isSel || isHov || isPinned) {
        wctx.strokeStyle = isSel ? occupant.hex : isPinned ? "#fbbf24" : "#8b6fa8";
        wctx.lineWidth = 1;
        wctx.strokeRect(bx + 0.5, by + 1.5, 33, 19);
      }
      // Subtle slow ~3.6s blanket breathing pulse (0 when reducedMotion)
      const breath = reducedMotion ? 0 : (Math.sin(simTime * 1.75 + (occupant.seed % 19)) > 0.35 ? -1 : 0);
      drawSleepingBotOnBed(occupant, bed, bx, by, breath);
      // Separate puffy tucked-blanket overlay strip drawn OVER the Bot's torso & legs!
      const ovSpr = faceRight ? sprites[`bedOverlayR_${ci}`] : sprites[`bedOverlayL_${ci}`];
      if (ovSpr) {
        wctx.drawImage(ovSpr, faceRight ? bx + 11 : bx + 1, by + 4 + breath);
      }
      // Soft slow-rising floating pixel `Zzz` over the pillow!
      const zOriginX = faceRight ? bx + 7 : bx + 20;
      drawFloatingPixelZzz(zOriginX, by + 1, occupant.seed, nowMs, occupant.restState === "sleep");
    }
  }

  function drawBedroomNightstand(ns) {
    const nx = (ns.gx * TILE) | 0;
    const ny = (ns.gy * TILE - 4) | 0;
    wctx.fillStyle = "rgba(32, 34, 48, 0.15)";
    wctx.fillRect(nx + 2, ny + 18, 12, 2);
    if (sprites.nightstand) wctx.drawImage(sprites.nightstand, nx, ny);
    const lampLit = frameDarkGate > 0.05 || frameBedroomRestingCount > 0;
    if (lampLit) {
      wctx.fillStyle = "#ffe28a";
      wctx.fillRect(nx + 4, ny + 2, 4, 3);
      wctx.fillStyle = "#fff0bc";
      wctx.fillRect(nx + 4, ny + 3, 4, 2);
      wctx.fillStyle = "#ffffff";
      wctx.fillRect(nx + 5, ny + 3, 2, 1);
    }
  }

  function drawColleagueEntity(a, nowMs) {
    const cx = Math.round(a.x);
    const seatOff = !a.moving && a.reservation?.seatOffsetY ? a.reservation.seatOffsetY : 0;
    // Brief gentle wake hop bounce when woken up from scheduled nap/sleep
    let wakeHop = 0;
    const wakeRem = !reducedMotion && a.wakeBounceUntilMs > nowMs ? (a.wakeBounceUntilMs - nowMs) / 650 : 0;
    if (wakeRem > 0) {
      wakeHop = -Math.round(Math.abs(Math.sin(wakeRem * Math.PI * 2)) * 3 * wakeRem);
    }
    const cy = Math.round(a.y + seatOff + wakeHop);
    const isHov = hoveredHit && (hoveredHit.kind === "npc" || hoveredHit.kind === "resident") && hoveredHit.id === a.id;
    const isSel = a.id === selectedNpcId || a.id === focusedNpcId;
    const isPinned = pinnedIds.has(a.id);
    const ink = layout.theme.colors.ink || DEFAULT_INK;

    // Soft stepped pixel ground shadow
    wctx.fillStyle = "rgba(34, 38, 54, 0.20)";
    wctx.fillRect(cx - 5, Math.round(a.y) - 1, 10, 3);
    wctx.fillRect(cx - 4, Math.round(a.y) - 2, 8, 5);

    const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.007);
    if (a.urgent) {
      wctx.globalAlpha = 0.6 + 0.35 * pulse;
      wctx.fillStyle = "#ef4444";
      wctx.fillRect(cx - 8, Math.round(a.y) - 3, 16, 1);
      wctx.fillRect(cx - 8, Math.round(a.y) + 3, 16, 1);
      wctx.fillRect(cx - 9, Math.round(a.y) - 2, 1, 5);
      wctx.fillRect(cx + 8, Math.round(a.y) - 2, 1, 5);
      wctx.globalAlpha = 1;
    } else if (isPinned) {
      wctx.fillStyle = "#fbbf24";
      wctx.fillRect(cx - 7, Math.round(a.y) - 2, 14, 1);
      wctx.fillRect(cx - 7, Math.round(a.y) + 3, 14, 1);
      wctx.fillRect(cx - 8, Math.round(a.y) - 1, 1, 4);
      wctx.fillRect(cx + 7, Math.round(a.y) - 1, 1, 4);
    } else if (isHov || isSel) {
      wctx.fillStyle = isSel ? a.hex : "#2860e1";
      wctx.globalAlpha = isSel ? 1 : 0.68;
      wctx.fillRect(cx - 7, Math.round(a.y) - 2, 14, 1);
      wctx.fillRect(cx - 7, Math.round(a.y) + 3, 14, 1);
      wctx.fillRect(cx - 8, Math.round(a.y) - 1, 1, 4);
      wctx.fillRect(cx + 7, Math.round(a.y) - 1, 1, 4);
      wctx.globalAlpha = 1;
    }

    // Select crisp lazily-baked 22×30 colleague atlas cell (zero per-frame object allocation!)
    const blinkCycle = (simTime + (a.seed % 37) * 0.13) % 3.6;
    const isBlinking = !reducedMotion && blinkCycle > 3.44;
    const breathFrame = reducedMotion ? 0 : ((simTime * 0.64 + (a.seed % 97) / 49) | 0) & 1;
    const overflowResting = !a.moving && isActorResting(a);
    // Reservations only contain navigation fields. Seat and desk metadata
    // come from the actual slot, and only apply once the actor arrives.
    const slot = !a.moving && layout.slots[a.slotId];

    let frameIdx;
    if (a.moving) {
      const f = (a.walkCycle | 0) & 3;
      frameIdx = getColleagueFrameIdx(a.sheet, a.dir, "walk", f, a.carryCup, false);
    } else if (a.sleeping || overflowResting || a.activity === "sleeping_mode") {
      frameIdx = getColleagueFrameIdx(a.sheet, a.dir, "nap", 0, false, true);
    } else if (a.activity === "cheer_deliver") {
      const f = reducedMotion ? 0 : ((simTime * 5) | 0) & 1;
      frameIdx = getColleagueFrameIdx(a.sheet, a.dir, "cheer", f, false, false);
    } else if (a.activity === "work_desk" && slot?.deskId) {
      const f = reducedMotion ? 0 : (a.typingPhase | 0) & 1;
      frameIdx = getColleagueFrameIdx(a.sheet, a.dir, "type", f, false, false);
    } else if (slot?.seated) {
      frameIdx = getColleagueFrameIdx(a.sheet, a.dir, "sit", breathFrame, a.carryCup, isBlinking);
    } else if (a.activity === "chat_pair" || a.chatTimer > 0) {
      const f = reducedMotion ? 0 : ((simTime * 4.5) | 0) & 1;
      frameIdx = getColleagueFrameIdx(a.sheet, a.dir, "chat", f, false, false);
    } else {
      frameIdx = getColleagueFrameIdx(a.sheet, a.dir, "idle", breathFrame, a.carryCup, isBlinking);
    }

    const sx = (frameIdx % COLLEAGUE_FRAMES_PER_DIR) * COLLEAGUE_CELL_W;
    const sy = ((frameIdx / COLLEAGUE_FRAMES_PER_DIR) | 0) * COLLEAGUE_CELL_H;
    const drawX = cx - 11;
    const drawY = cy - 27;
    if (a.sleeping) {
      wctx.globalAlpha = 0.78;
      wctx.drawImage(
        a.sheet.atlas,
        sx,
        sy,
        COLLEAGUE_CELL_W,
        COLLEAGUE_CELL_H,
        drawX,
        drawY,
        COLLEAGUE_CELL_W,
        COLLEAGUE_CELL_H,
      );
      wctx.globalAlpha = 1;
    } else {
      wctx.drawImage(
        a.sheet.atlas,
        sx,
        sy,
        COLLEAGUE_CELL_W,
        COLLEAGUE_CELL_H,
        drawX,
        drawY,
        COLLEAGUE_CELL_W,
        COLLEAGUE_CELL_H,
      );
    }

    // Crisp brief golden pixel wake sparkle while waking up
    if (wakeRem > 0.25) {
      const spx = cx + 6;
      const spy = drawY + 2 - Math.round((1 - wakeRem) * 4);
      wctx.fillStyle = "#fde68a";
      wctx.fillRect(spx - 1, spy, 3, 1);
      wctx.fillRect(spx, spy - 1, 1, 3);
      wctx.fillStyle = "#ffffff";
      wctx.fillRect(spx, spy, 1, 1);
    }

    // Overhead status badges & floating `Zzz` for overflow seated resting Bots
    const bob = reducedMotion ? 0 : Math.round(Math.sin(nowMs * 0.0055 + a.seed) * 1.3);
    if (overflowResting && !a.urgent) {
      drawFloatingPixelZzz(cx + 3, drawY + 2, a.seed, nowMs, a.restState === "sleep" || a.sleeping);
    } else if (a.sleeping) {
      const mx = cx + 5;
      const my = drawY + 2 + bob;
      wctx.fillStyle = ink;
      wctx.fillRect(mx - 1, my - 1, 7, 7);
      wctx.fillStyle = "#1e294b";
      wctx.fillRect(mx, my, 5, 5);
      wctx.fillStyle = "#fde047";
      wctx.fillRect(mx + 1, my + 1, 3, 3);
      wctx.fillStyle = "#1e294b";
      wctx.fillRect(mx + 3, my + 1, 2, 2);
    } else if (a.urgent) {
      const bx = cx - 4;
      const by = drawY - 10 + bob;
      const flash = ((nowMs / 320) | 0) % 2 === 0;
      wctx.fillStyle = ink;
      wctx.fillRect(bx - 1, by - 1, 10, 10);
      wctx.fillStyle = flash ? "#ef4444" : "#dc2626";
      wctx.fillRect(bx, by, 8, 8);
      wctx.fillStyle = "#ffffff";
      wctx.fillRect(bx + 3, by + 1, 2, 4);
      wctx.fillRect(bx + 3, by + 6, 2, 1);
    }

    if (a.task && (a.task.status === "running" || a.priority === "task_running") && !a.urgent) {
      const bw = 18;
      const bx = cx - 9;
      const by = Math.round(a.y) + 4;
      wctx.fillStyle = ink;
      wctx.fillRect(bx - 1, by - 1, bw + 2, 4);
      wctx.fillStyle = "#1e293b";
      wctx.fillRect(bx, by, bw, 2);
      const prog = ((nowMs * 0.00045 + (a.seed % 100) * 0.01) % 1);
      const fillW = Math.max(4, Math.round(bw * (0.28 + 0.62 * prog)));
      wctx.fillStyle = "#38bdf8";
      wctx.fillRect(bx, by, fillW, 2);
    }
  }

  // ==========================================================================
  // Zero-GC Pooled In-Place Y-Sort World Composition
  // ==========================================================================

  function collectAndDrawYSortedEntities(nowMs) {
    renderQueueLen = 0;

    const mr = layout.meetingRoom;
    const mrX0 = (mr.gx + 0.35) * TILE;
    const mrX1 = (mr.gx + mr.gw - 0.35) * TILE;
    const mrY0 = (mr.gy + 0.65) * TILE;
    const mrY1 = (mr.gy + mr.gh - 0.15) * TILE;
    const doorX0 = mr.door.gx * TILE;
    const doorX1 = (mr.door.gx + mr.door.width) * TILE;

    // 1) Glass Strategy Room Walls, Sprint Board, Meeting Chairs & Oval Table
    pushRenderItem(mrY0, RK_GLASS_NORTH, mr, mrX0, mrY0, 0);
    pushRenderItem(mrY1 - 1, RK_GLASS_SIDES, mr, mrX0, mrY0, 0);
    pushRenderItem(mrY1 + 1, RK_GLASS_SOUTH, mr, mrX0, mrY1, 0);
    pushRenderItem((mr.sprintBoard.gy + 0.92) * TILE, RK_SPRINT_BOARD, mr, 0, 0, 0);

    for (let i = 0; i < mr.chairs.length; i++) {
      const ch = mr.chairs[i];
      const cx = (ch.gx + 0.5) * TILE;
      const cy = (ch.gy + 0.5) * TILE;
      pushRenderItem(cy - 2, RK_MEET_CHAIR, ch, cx, cy, 0);
    }
    const tblX = mr.table.gx * TILE;
    const tblY = mr.table.gy * TILE;
    pushRenderItem(tblY + 4, RK_CONF_TABLE, mr, tblX, tblY, 0);

    // 2) Elastic Workstations (4..12) + Swivel Chairs
    for (let i = 0; i < layout.desks.length; i++) {
      const d = layout.desks[i];
      const dx = d.gx * TILE;
      const dy = d.gy * TILE;
      const cx = (d.chairX + 0.5) * TILE;
      const cy = (d.chairY + 0.5) * TILE;
      pushRenderItem(dy + 15, RK_DESK, d, dx, dy, i);
      pushRenderItem(cy + 2, RK_DESK_CHAIR, d, cx, cy, 0);
    }

    // 3) Star Whiteboard & Two-Tier Trophy Shelf
    pushRenderItem((layout.whiteboard.gy + 0.95) * TILE, RK_WHITEBOARD, layout.whiteboard, 0, 0, 0);
    pushRenderItem((layout.trophyShelf.gy + 0.95) * TILE, RK_TROPHY_SHELF, layout.trophyShelf, 0, 0, 0);

    // 4) Espresso Bar Credenza, Terrazzo Island, Stools & Optional Bistro
    const eb = layout.espressoBar;
    pushRenderItem(eb.credenza.gy * TILE + 15, RK_CREDENZA, eb, eb.credenza.gx * TILE, eb.credenza.gy * TILE, 0);
    pushRenderItem(eb.counter.gy * TILE + 15, RK_ISLAND, eb, eb.counter.gx * TILE, eb.counter.gy * TILE, 0);
    for (let i = 0; i < eb.stools.length; i++) {
      const st = eb.stools[i];
      const sx = (st.gx + 0.5) * TILE;
      const sy = (st.gy + 0.5) * TILE;
      pushRenderItem(sy - 2, RK_STOOL, st, sx, sy, 0);
    }
    if (eb.bistroTable) {
      for (let i = 0; i < eb.bistroTable.chairs.length; i++) {
        const bc = eb.bistroTable.chairs[i];
        pushRenderItem((bc.gy + 0.5) * TILE - 2, RK_STOOL, bc, (bc.gx + 0.5) * TILE, (bc.gy + 0.5) * TILE, 0);
      }
      const bx = eb.bistroTable.gx * TILE;
      const by = eb.bistroTable.gy * TILE;
      pushRenderItem(by + 3, RK_BISTRO, eb.bistroTable, bx, by, 0);
    }

    // 5) Cozy Lounge Sofa, Walnut Coffee Table, Linen Poufs & Arched Floor Lamp
    const lg = layout.lounge;
    pushRenderItem(lg.sofa.gy * TILE + 15, RK_SOFA, lg, lg.sofa.gx * TILE, lg.sofa.gy * TILE, 0);
    pushRenderItem(lg.coffeeTable.gy * TILE + 15, RK_COFFEE_TABLE, lg, lg.coffeeTable.gx * TILE, lg.coffeeTable.gy * TILE, 0);
    for (let i = 0; i < lg.seats.length; i++) {
      const s = lg.seats[i];
      if (!s.id.startsWith("pouf_")) continue;
      const px = (s.gx + 0.5) * TILE;
      const py = (s.gy + 0.5) * TILE;
      pushRenderItem(py - 2, RK_POUF, s, px, py, 0);
    }
    if (layout.decor?.floorLamp) {
      const flx = (layout.decor.floorLamp.gx + 0.5) * TILE;
      const fly = (layout.decor.floorLamp.gy + 0.5) * TILE;
      pushRenderItem(fly + 4, RK_FLOOR_LAMP, layout.decor.floorLamp, flx, fly, 0);
    }

    // 6) Potted Plants & Precomputed Clear-Space Interior Vignette Props
    for (let i = 0; i < layout.plants.length; i++) {
      const p = layout.plants[i];
      const px = (p.gx + 0.5) * TILE;
      const py = (p.gy + 0.5) * TILE;
      pushRenderItem(py + 4, RK_PLANT, p, px, py, i);
    }
    for (let i = 0; i < layoutExtraProps.length; i++) {
      const ep = layoutExtraProps[i];
      pushRenderItem(ep.sortY, RK_EXTRA_PROP, ep, ep.x, ep.y, 0);
    }

    // 6b) Cozy Partitioned Bedroom Walls, 4 Beds & 2 Nightstands
    tuckedActorByBedId.clear();
    frameBedroomRestingCount = 0;
    const br = layout.bedroom;
    if (br) {
      for (const a of actors.values()) {
        if (a.kind !== "employee") continue;
        if (isActorResting(a) && (a.zone === "bedroom" || a.bedId)) {
          frameBedroomRestingCount++;
        }
        const bed = isActorTuckedInBed(a);
        if (bed && !tuckedActorByBedId.has(bed.id)) {
          tuckedActorByBedId.set(bed.id, a);
        }
      }
      const brNorthY = (br.gy + 0.85) * TILE;
      const brSouthY = (br.gy + br.gh) * TILE;
      pushRenderItem(brNorthY, RK_BEDROOM_WALL_NORTH, br, 0, 0, 0);
      pushRenderItem(brSouthY - 1, RK_BEDROOM_WALL_SIDES, br, 0, 0, 0);
      pushRenderItem(brSouthY + 1, RK_BEDROOM_WALL_SOUTH, br, 0, 0, 0);
      const beds = br.beds || [];
      for (let i = 0; i < beds.length; i++) {
        const bed = beds[i];
        pushRenderItem((bed.gy + bed.gh) * TILE - 1, RK_BED, bed, bed.gx * TILE, bed.gy * TILE, i);
      }
      const stands = br.nightstands || [];
      for (let i = 0; i < stands.length; i++) {
        const ns = stands[i];
        pushRenderItem((ns.gy + ns.gh) * TILE - 1, RK_NIGHTSTAND, ns, ns.gx * TILE, ns.gy * TILE, i);
      }
    }

    // 7) All Real Vega Citizens & Active Smart Auto-Residents
    //    (skip Bots currently tucked into a bed — they render inside RK_BED beneath the blanket overlay!)
    for (const a of actors.values()) {
      if (a.bedId && tuckedActorByBedId.get(a.bedId) === a) continue;
      pushRenderItem(a.y, RK_ACTOR, a, a.x, a.y, 0);
    }

    // Zero-GC In-Place Insertion Sort!
    sortRenderQueueInPlace();

    const hlStrat = hoveredHit?.kind === "zone" && hoveredHit.data?.action === "territory_map";
    const hlBar = hoveredHit?.kind === "zone" && hoveredHit.data?.action === "tavern";
    const hlBed = hoveredHit?.kind === "zone" && hoveredHit.data?.action === "bedroom";
    const inkCol = layout.theme.colors.ink || DEFAULT_INK;
    const brass = layout.theme.colors.brass || "#eab354";

    for (let i = 0; i < renderQueueLen; i++) {
      const item = renderQueue[i];
      switch (item.kind) {
        case RK_GLASS_NORTH:
          if (mr.door.side === "north") {
            drawGlassPartitionWall(mrX0, mrY0, doorX0, mrY0, 22, hlStrat);
            drawGlassPartitionWall(doorX1, mrY0, mrX1, mrY0, 22, hlStrat);
            wctx.fillStyle = "rgba(70, 82, 104, 0.35)";
            wctx.fillRect(doorX0, mrY0 - 1, doorX1 - doorX0, 2);
            // Crisp vertical 2px brass sliding-door pull handles w/ dark edge & glint
            wctx.fillStyle = inkCol;
            wctx.fillRect(doorX0 - 5, mrY0 - 15, 4, 9);
            wctx.fillRect(doorX1 + 1, mrY0 - 15, 4, 9);
            wctx.fillStyle = brass;
            wctx.fillRect(doorX0 - 4, mrY0 - 14, 2, 7);
            wctx.fillRect(doorX1 + 2, mrY0 - 14, 2, 7);
            wctx.fillStyle = "#fff6cf";
            wctx.fillRect(doorX0 - 4, mrY0 - 13, 1, 2);
            wctx.fillRect(doorX1 + 2, mrY0 - 13, 1, 2);
          } else {
            drawGlassPartitionWall(mrX0, mrY0, mrX1, mrY0, 22, hlStrat);
          }
          break;
        case RK_GLASS_SIDES:
          drawGlassPartitionWall(mrX0, mrY0, mrX0, mrY1, 24, hlStrat);
          drawGlassPartitionWall(mrX1 - 2, mrY0, mrX1 - 2, mrY1, 24, hlStrat);
          break;
        case RK_GLASS_SOUTH:
          if (mr.door.side === "south") {
            drawGlassPartitionWall(mrX0, mrY1, doorX0, mrY1, 24, hlStrat);
            drawGlassPartitionWall(doorX1, mrY1, mrX1, mrY1, 24, hlStrat);
            wctx.fillStyle = "rgba(70, 82, 104, 0.35)";
            wctx.fillRect(doorX0, mrY1 - 1, doorX1 - doorX0, 2);
            // Crisp vertical 2px brass sliding-door pull handles w/ dark edge & glint
            wctx.fillStyle = inkCol;
            wctx.fillRect(doorX0 - 5, mrY1 - 16, 4, 9);
            wctx.fillRect(doorX1 + 1, mrY1 - 16, 4, 9);
            wctx.fillStyle = brass;
            wctx.fillRect(doorX0 - 4, mrY1 - 15, 2, 7);
            wctx.fillRect(doorX1 + 2, mrY1 - 15, 2, 7);
            wctx.fillStyle = "#fff6cf";
            wctx.fillRect(doorX0 - 4, mrY1 - 14, 1, 2);
            wctx.fillRect(doorX1 + 2, mrY1 - 14, 1, 2);
          } else {
            drawGlassPartitionWall(mrX0, mrY1, mrX1, mrY1, 24, hlStrat);
          }
          break;
        case RK_SPRINT_BOARD:
          drawSprintBoardBadge();
          break;
        case RK_MEET_CHAIR:
          wctx.fillStyle = "rgba(32, 36, 50, 0.13)";
          wctx.fillRect((item.x - 5) | 0, (item.y + 4) | 0, 10, 2);
          wctx.drawImage(sprites.meetChair, (item.x - 8) | 0, (item.y - 10) | 0);
          break;
        case RK_CONF_TABLE:
          wctx.fillStyle = "rgba(32, 36, 50, 0.15)";
          wctx.fillRect((item.x - 30) | 0, (item.y + 11) | 0, 60, 3);
          wctx.drawImage(sprites.confTable, (item.x - 34) | 0, (item.y - 16) | 0);
          drawHolographicTerritoryMap();
          break;
        case RK_DESK:
          drawDeskEntity(item.ref, item.extra);
          break;
        case RK_DESK_CHAIR:
          wctx.fillStyle = "rgba(32, 36, 50, 0.14)";
          wctx.fillRect((item.x - 6) | 0, (item.y + 5) | 0, 12, 2);
          wctx.drawImage(sprites.chairBack, (item.x - 10) | 0, (item.y - 12) | 0);
          break;
        case RK_WHITEBOARD:
          drawFrostedStarWhiteboard();
          break;
        case RK_TROPHY_SHELF:
          drawTrophyShelfAndItems();
          break;
        case RK_CREDENZA: {
          const machX = (eb.machine.gx + 0.5) * TILE;
          const machY = eb.machine.gy * TILE;
          wctx.fillStyle = "rgba(32, 36, 50, 0.15)";
          wctx.fillRect((item.x + 2) | 0, (item.y + 17) | 0, 108, 3);
          wctx.drawImage(sprites.credenza, item.x | 0, (item.y - 6) | 0);
          wctx.drawImage(sprites.espressoMachine, (machX - 12) | 0, (machY - 12) | 0);
          break;
        }
        case RK_ISLAND:
          wctx.fillStyle = "rgba(32, 36, 50, 0.17)";
          wctx.fillRect((item.x + 2) | 0, (item.y + 19) | 0, 92, 3);
          wctx.fillStyle = "rgba(32, 36, 50, 0.08)";
          wctx.fillRect((item.x + 3) | 0, (item.y + 22) | 0, 90, 2);
          wctx.drawImage(sprites.island, item.x | 0, (item.y - 6) | 0);
          if (hlBar) {
            wctx.strokeStyle = "rgba(201, 122, 58, 0.88)";
            wctx.lineWidth = 1;
            wctx.strokeRect(item.x + 0.5, item.y - 5.5, 95, 27);
          }
          // Espresso machine + pre-baked gooseneck kettle / V60 / glass pastry dome / napkin holder / sign!
          wctx.drawImage(sprites.espressoMachine, (item.x + 6) | 0, (item.y - 15) | 0);
          wctx.drawImage(sprites.counterProps, (item.x + 31) | 0, (item.y - 7) | 0);
          break;
        case RK_STOOL:
          wctx.fillStyle = "rgba(32, 36, 50, 0.13)";
          wctx.fillRect((item.x - 4) | 0, (item.y + 6) | 0, 8, 2);
          wctx.drawImage(sprites.barStool, (item.x - 7) | 0, (item.y - 10) | 0);
          break;
        case RK_BISTRO:
          wctx.fillStyle = "rgba(32, 36, 50, 0.15)";
          wctx.fillRect((item.x - 10) | 0, (item.y + 6) | 0, 20, 3);
          wctx.drawImage(sprites.bistroTable, (item.x - 14) | 0, (item.y - 12) | 0);
          break;
        case RK_SOFA:
          wctx.fillStyle = "rgba(32, 36, 50, 0.16)";
          wctx.fillRect((item.x + 3) | 0, (item.y + 19) | 0, 58, 3);
          wctx.fillStyle = "rgba(32, 36, 50, 0.08)";
          wctx.fillRect((item.x + 4) | 0, (item.y + 22) | 0, 56, 1);
          wctx.drawImage(sprites.sofa, item.x | 0, (item.y - 6) | 0);
          break;
        case RK_COFFEE_TABLE:
          wctx.fillStyle = "rgba(32, 36, 50, 0.15)";
          wctx.fillRect((item.x - 1) | 0, (item.y + 13) | 0, 34, 3);
          wctx.drawImage(sprites.coffeeTable, (item.x - 3) | 0, (item.y - 3) | 0);
          break;
        case RK_POUF:
          wctx.fillStyle = "rgba(32, 36, 50, 0.14)";
          wctx.fillRect((item.x - 6) | 0, (item.y + 4) | 0, 12, 2);
          wctx.drawImage(sprites.pouf, (item.x - 8) | 0, (item.y - 8) | 0);
          break;
        case RK_FLOOR_LAMP: {
          const flx = (item.x - 7) | 0;
          const fly = (item.y - 27) | 0;
          wctx.fillStyle = "rgba(32, 36, 50, 0.16)";
          wctx.fillRect(flx + 1, fly + 30, 10, 2);
          wctx.drawImage(sprites.floorLamp, flx, fly);
          if (frameDarkGate > 0.05 && lit.lampGlow > 0.14) {
            wctx.fillStyle = "#ffe28a";
            wctx.fillRect(flx + 8, fly + 10, 5, 4);
            wctx.fillStyle = "#fff4bd";
            wctx.fillRect(flx + 8, fly + 12, 5, 2);
            wctx.fillStyle = "#ffffff";
            wctx.fillRect(flx + 10, fly + 12, 1, 1);
          }
          break;
        }
        case RK_PLANT: {
          const p = item.ref;
          const frames = sprites.getPlantFrames(p.kind, p.pot);
          let sway = 0;
          if (!reducedMotion) {
            const wId = townState.weather;
            if (wId === "breeze") {
              sway = Math.round(Math.sin(simTime * 2.8 + item.extra * 1.15));
            } else if (wId === "sakura_wind") {
              const s = Math.sin(simTime * 2.2 + item.extra * 1.25);
              sway = s > 0.45 ? 1 : (s < -0.65 ? -1 : 0);
            } else if (Math.sin(simTime * 1.15 + item.extra * 1.3) > 0.78) {
              sway = 1;
            }
          }
          const spr = frames[sway + 1] || frames[1];
          wctx.fillStyle = "rgba(32, 36, 50, 0.16)";
          wctx.fillRect((item.x - 7) | 0, (item.y + 3) | 0, 14, 2);
          wctx.drawImage(spr, (item.x - 13) | 0, (item.y - 28) | 0);
          break;
        }
        case RK_EXTRA_PROP: {
          const ep = item.ref;
          const spr = sprites[ep.key];
          if (spr) {
            wctx.fillStyle = "rgba(32, 36, 50, 0.15)";
            wctx.fillRect(ep.shadowX, ep.shadowY, ep.shadowW, 2);
            wctx.drawImage(spr, item.x, item.y);
          }
          break;
        }
        case RK_BEDROOM_WALL_NORTH:
          drawBedroomWallNorth(item.ref, hlBed);
          break;
        case RK_BEDROOM_WALL_SIDES:
          drawBedroomWallSides(item.ref, hlBed);
          break;
        case RK_BEDROOM_WALL_SOUTH:
          drawBedroomWallSouth(item.ref, hlBed);
          break;
        case RK_BED:
          drawBedAndSleeper(item.ref, nowMs);
          break;
        case RK_NIGHTSTAND:
          drawBedroomNightstand(item.ref);
          break;
        case RK_ACTOR:
          drawColleagueEntity(item.ref, nowMs);
          break;
      }
    }
  }

  function drawWorldParticlesAndGuides(nowMs) {
    for (let i = 0; i < MAX_PARTICLES; i++) {
      const base = i * PARTICLE_STRIDE;
      const maxLife = particles[base + 5];
      if (maxLife <= 0) continue;
      const kind = particles[base + 7];
      if (isExteriorWeatherParticle(kind)) continue;
      const px = particles[base];
      const py = particles[base + 1];
      const t = particles[base + 4] / maxLife;
      const alpha = t < 0.12 ? t / 0.12 : 1 - t;
      const size = particles[base + 6];
      if (kind === PK_STEAM) {
        wctx.globalAlpha = alpha * 0.78;
        wctx.fillStyle = "#fffcf5";
        wctx.fillRect(px | 0, py | 0, size, size);
      } else if (kind >= PK_CONFETTI_0) {
        wctx.globalAlpha = clamp(alpha, 0, 1);
        wctx.fillStyle = CONFETTI_COLORS[(kind - PK_CONFETTI_0) % CONFETTI_COLORS.length];
        wctx.fillRect(px | 0, py | 0, size, size);
      }
    }
    wctx.globalAlpha = 1;

    if (lit.sunAlpha > 0.04) {
      const wId = townState.weather;
      const isSparkle = wId === "sparkle_sun";
      const moteCount = isSparkle ? MAX_DUST_MOTES : (wId === "rainbow_clear" ? 26 : wId === "sun" ? 22 : 16);
      const baseAlpha = Math.min(1, lit.sunAlpha * (isSparkle ? 1.85 : 1.4));
      wctx.fillStyle = isSparkle ? "#fff2ad" : "#fffae0";
      const mainLimitX = (layout.mainWidth || MAIN_W) - 18;
      const hasAnnex = Boolean(layout.bedroom?.isAnnex);
      const annexMaxY = hasAnnex ? ((layout.bedroom.gy + layout.bedroom.gh) * TILE - 12) : 346;
      for (let i = 0; i < moteCount; i++) {
        const b = i * DUST_STRIDE;
        const mx = dustMotes[b] | 0;
        const my = dustMotes[b + 1] | 0;
        if (mx > mainLimitX && (!hasAnnex || my > annexMaxY)) continue;
        if (isSparkle) {
          const tw = 0.42 + 0.58 * Math.sin(simTime * 3.8 + dustMotes[b + 4] * 2.3);
          wctx.globalAlpha = baseAlpha * tw;
          wctx.fillRect(mx, my, tw > 0.90 && i % 4 === 0 ? 2 : 1, 1);
        } else {
          wctx.globalAlpha = baseAlpha;
          wctx.fillRect(mx, my, 1, 1);
        }
      }
      wctx.globalAlpha = 1;
    }

    if (dragAssignGuide) {
      const { fromX, fromY, toX, toY } = dragAssignGuide;
      const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.008);
      wctx.save();
      wctx.strokeStyle = "#fbbf24";
      wctx.lineWidth = 2;
      wctx.setLineDash(GUIDE_LINE_DASH);
      wctx.lineDashOffset = -(nowMs * 0.025);
      wctx.beginPath();
      wctx.moveTo(fromX, fromY);
      wctx.quadraticCurveTo((fromX + toX) * 0.5, Math.min(fromY, toY) - 22, toX, toY);
      wctx.stroke();
      wctx.setLineDash(EMPTY_LINE_DASH);
      wctx.strokeStyle = "#fff9d6";
      wctx.beginPath();
      wctx.ellipse(toX, toY, 8 + pulse * 2, 4 + pulse, 0, 0, Math.PI * 2);
      wctx.stroke();
      wctx.restore();
    }
  }

  // ==========================================================================
  // Zero-Gradient Studio Backdrop, Night Grade & Pre-Baked Glow Stamp Pass
  // ==========================================================================

  function drawStudioBackdrop(darkUi = isDocumentDarkTheme()) {
    const t = getThemeBackdropTint(layout.themeId);
    const isNight = townState.dayPhase === "night" || townState.dayPhase === "evening";

    let r0 = lit.bgTop[0] + t[0];
    let g0 = lit.bgTop[1] + t[1];
    let b0 = lit.bgTop[2] + t[2];
    let r1 = lit.bgMid[0] + t[0];
    let g1 = lit.bgMid[1] + t[1];
    let b1 = lit.bgMid[2] + t[2];
    let r2 = lit.bgBot[0] + t[0];
    let g2 = lit.bgBot[1] + t[1];
    let b2 = lit.bgBot[2] + t[2];

    // Harmonize smoothly with `ink-dark` UI theme (preserves warm time-of-day hue hints without crushing to black)
    if (darkUi) {
      const blend = isNight ? 0.24 : 0.84;
      r0 = lerp(r0, 21 + t[0] * 0.5, blend);
      g0 = lerp(g0, 27 + t[1] * 0.5, blend);
      b0 = lerp(b0, 42 + t[2] * 0.5, blend);
      r1 = lerp(r1, 32 + t[0] * 0.5, blend);
      g1 = lerp(g1, 38 + t[1] * 0.5, blend);
      b1 = lerp(b1, 56 + t[2] * 0.5, blend);
      r2 = lerp(r2, 17 + t[0] * 0.5, blend);
      g2 = lerp(g2, 22 + t[1] * 0.5, blend);
      b2 = lerp(b2, 35 + t[2] * 0.5, blend);
    }

    r0 = clamp(r0, 0, 255) | 0;
    g0 = clamp(g0, 0, 255) | 0;
    b0 = clamp(b0, 0, 255) | 0;
    r1 = clamp(r1, 0, 255) | 0;
    g1 = clamp(g1, 0, 255) | 0;
    b1 = clamp(b1, 0, 255) | 0;
    r2 = clamp(r2, 0, 255) | 0;
    g2 = clamp(g2, 0, 255) | 0;
    b2 = clamp(b2, 0, 255) | 0;

    // Bake at ~2 CSS pixels per texel, independent of DPR and camera scale.
    const step = Math.max(2, canvasCssW / 960, canvasCssH / 600);
    const w = Math.ceil(canvasCssW / step);
    const h = Math.ceil(canvasCssH / step);
    const dark = isNight || darkUi;
    const key = `${w},${h},${dark},${stripMode}|${r0 >> 2},${g0 >> 2},${b0 >> 2}|${r1 >> 2},${g1 >> 2},${b1 >> 2}|${r2 >> 2},${g2 >> 2},${b2 >> 2}`;
    if (key !== lastBackdropKey) {
      lastBackdropKey = key;
      if (backdrop.width !== w) backdrop.width = w;
      if (backdrop.height !== h) backdrop.height = h;
      for (let y = 0; y < 64; y++) {
        const u = y / 63;
        let rr, gg, bb;
        if (u <= 0.55) {
          const k = u / 0.55;
          rr = lerp(r0, r1, k) | 0;
          gg = lerp(g0, g1, k) | 0;
          bb = lerp(b0, b1, k) | 0;
        } else {
          const k = (u - 0.55) / 0.45;
          rr = lerp(r1, r2, k) | 0;
          gg = lerp(g1, g2, k) | 0;
          bb = lerp(b1, b2, k) | 0;
        }
        bctx.fillStyle = `rgb(${rr},${gg},${bb})`;
        bctx.fillRect(0, Math.floor(y * h / 64), w, Math.ceil(h / 64) + 1);
      }
      if (!stripMode) paintSkyline(bctx, w, h, layout.seedHash, dark);
    }

    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(backdrop, 0, 0, w, h, 0, 0, canvasCssW, canvasCssH);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(isNight || darkUi ? glowStamps.vignetteDark : glowStamps.vignetteLight, 0, 0, 128, 128, 0, 0, canvasCssW, canvasCssH);
  }

  function drawAtmosphereNightGrade() {
    const a = lit.nightTint[3];
    if (a < 0.01 && lightningFlash <= 0.015) return;
    const mainW = layout.mainWidth || MAIN_W; // 608
    const annexBr = layout.bedroom?.isAnnex ? layout.bedroom : null;
    const winTL = camera.worldToScreen(16, 16);
    const winBR = camera.worldToScreen(mainW - 16, 76);

    ctx.save();
    if (a >= 0.01) {
      ctx.beginPath();
      // The planted roof shares the night grade, but not the warm indoor light.
      const east = annexBr ? Math.min(WORLD_W, (annexBr.gx + annexBr.gw) * TILE) : mainW;
      const outerTL = camera.worldToScreen(ROOM_LEFT, ROOM_TOP);
      const outerBR = camera.worldToScreen(east - ROOM_LEFT, ROOM_BOTTOM);
      ctx.rect(outerTL.x, outerTL.y, outerBR.x - outerTL.x, outerBR.y - outerTL.y);
      // Punch out main panoramic window + cozy east-wing bedroom window so night skies glow un-tinted!
      ctx.rect(winTL.x, winTL.y, winBR.x - winTL.x, winBR.y - winTL.y);
      if (annexBr?.window) {
        const bwTL = camera.worldToScreen(annexBr.window.gx * TILE, 16);
        const bwBR = camera.worldToScreen((annexBr.window.gx + annexBr.window.length) * TILE, 76);
        ctx.rect(bwTL.x, bwTL.y, bwBR.x - bwTL.x, bwBR.y - bwTL.y);
      }
      ctx.fillStyle = rgbStr(lit.nightTint, a);
      ctx.fill("evenodd");
    }

    // Subtle soft cool sky bounce near windows during distant lightning
    if (lightningFlash > 0.015) {
      ctx.globalAlpha = lightningFlash * 0.14;
      ctx.fillStyle = "#d8ecff";
      ctx.fillRect(winTL.x, winBR.y, winBR.x - winTL.x, (cam.scale || 1) * 58);
      if (annexBr?.window) {
        const bwTL = camera.worldToScreen(annexBr.window.gx * TILE, 16);
        const bwBR = camera.worldToScreen((annexBr.window.gx + annexBr.window.length) * TILE, 76);
        ctx.fillRect(bwTL.x, bwBR.y, bwBR.x - bwTL.x, (cam.scale || 1) * 48);
      }
      ctx.globalAlpha = 1;
    }
    ctx.restore();
  }

  function drawEmissiveLightPass(darkTheme = false) {
    const scale = cam.scale || 1;
    // Scale lamp warmth smoothly via townHour + interior darkness (0 at sunny noon, ~0.54 at 17:19 cloudy,
    // ~0.85 at 18:21, 1.0 by 20:00–05:30). Uses "screen" blend (never "lighter"!) so warm pools brighten
    // tiles richly without ever darkening pale surfaces or clipping overlaps to #ffffff whiteout.
    const darkGate = computeLampDarkGate(townState.townHour, lit.nightTint[3], darkTheme);
    const mainW = layout.mainWidth || MAIN_W;
    const annexBr = layout.bedroom?.isAnnex ? layout.bedroom : null;

    ctx.save();
    ctx.globalCompositeOperation = "screen";
    ctx.imageSmoothingEnabled = true;

    // 0) Subtle broad warm interior amber lift pool (clipped strictly to L-shaped interior, never tints void!)
    if (lit.warmLift > 0.02 && darkGate > 0.02) {
      const roomTL = camera.worldToScreen(10, 72);
      const roomBR = camera.worldToScreen(mainW - 10, 364);
      ctx.save();
      ctx.beginPath();
      ctx.rect(roomTL.x, roomTL.y, roomBR.x - roomTL.x, roomBR.y - roomTL.y);
      if (annexBr) {
        const aTL = camera.worldToScreen(annexBr.gx * TILE, 72);
        const aBR = camera.worldToScreen(Math.min(WORLD_W - 8, (annexBr.gx + annexBr.gw) * TILE - 8), (annexBr.gy + annexBr.gh) * TILE);
        ctx.rect(aTL.x, aTL.y, aBR.x - aTL.x, aBR.y - aTL.y);
      }
      ctx.clip();
      const liftR = 175 * scale;
      const liftA = Math.min(0.08, lit.warmLift * 0.24 * darkGate);
      const c1 = camera.worldToScreen(mainW * 0.26, 224);
      const c2 = camera.worldToScreen(mainW * 0.54, 212);
      const c3 = camera.worldToScreen(mainW * 0.80, 228);
      ctx.globalAlpha = liftA;
      ctx.drawImage(glowStamps.warmAmbient, c1.x - liftR, c1.y - liftR * 0.78, liftR * 2, liftR * 1.56);
      ctx.drawImage(glowStamps.warmAmbient, c2.x - liftR * 1.1, c2.y - liftR * 0.82, liftR * 2.2, liftR * 1.64);
      ctx.drawImage(glowStamps.warmAmbient, c3.x - liftR, c3.y - liftR * 0.78, liftR * 2, liftR * 1.56);
      ctx.restore();
    }

    // 1) Pre-Baked Warm Golden-Amber Brass Pendant Cones, Tabletop Pools & Crisp Bulb Cores
    if (lit.pendantGlow > 0.08 && darkGate > 0.02 && layout.espressoBar?.pendants) {
      const pendants = layout.espressoBar.pendants;
      // Pendants sit ~32px apart; gently trim multi-pendant edge overlap without double-attenuating!
      const overlapScale = pendants.length >= 3 ? 0.81 : pendants.length === 2 ? 0.90 : 1.0;
      const coneW = 60 * scale;
      const coneH = 58 * scale;
      const poolR = 38 * scale;
      const bulbR = 9.5 * scale;
      const coneAlpha = Math.min(0.49, lit.pendantGlow * 0.49 * darkGate * overlapScale);
      const poolAlpha = Math.min(0.45, lit.pendantGlow * 0.45 * darkGate * overlapScale);
      const bulbAlpha = Math.min(0.76, lit.pendantGlow * 0.74 * darkGate);
      for (let i = 0; i < pendants.length; i++) {
        const p = pendants[i];
        const lx = (p.gx + 0.5) * TILE;
        const baseY = p.gy * TILE;
        const topP = camera.worldToScreen(lx, baseY - 22);
        const botP = camera.worldToScreen(lx, baseY + 10);

        ctx.globalAlpha = coneAlpha;
        ctx.drawImage(glowStamps.cone, topP.x - coneW * 0.5, topP.y, coneW, coneH);

        ctx.globalAlpha = poolAlpha;
        ctx.drawImage(glowStamps.warm, botP.x - poolR, botP.y - poolR, poolR * 2, poolR * 2);

        // Tight bright warm bulb halo right at the glass pendant globe (reads unmistakably ON!)
        ctx.globalAlpha = bulbAlpha;
        ctx.drawImage(glowStamps.bulbCore, topP.x - bulbR, topP.y - bulbR * 0.95, bulbR * 2, bulbR * 2);
      }
      if (layout.espressoBar.bistroTable) {
        const bt = layout.espressoBar.bistroTable;
        const bp = camera.worldToScreen(bt.gx * TILE, bt.gy * TILE - 2);
        const br = 30 * scale;
        ctx.globalAlpha = Math.min(0.38, lit.pendantGlow * 0.36 * darkGate);
        ctx.drawImage(glowStamps.warm, bp.x - br, bp.y - br, br * 2, br * 2);
      }
    }

    // 2) Warm Brass Desk Lamp Halos + Tight Shade Bulb Cores + Soft Glowing Monitors
    const lampR = 31 * scale;
    const deskBulbR = 6.5 * scale;
    const monR = 22 * scale;
    const monGate = darkGate;
    for (let i = 0; i < layout.desks.length; i++) {
      const d = layout.desks[i];
      const occ = isDeskOccupiedCached(d, i);
      const lampStr = lit.lampGlow * (occ ? 0.60 : 0.48) * darkGate;
      if (lampStr > 0.015) {
        const lp = camera.worldToScreen(d.gx * TILE + 40, d.gy * TILE + 6);
        ctx.globalAlpha = Math.min(0.60, lampStr);
        ctx.drawImage(glowStamps.warm, lp.x - lampR, lp.y - lampR, lampR * 2, lampR * 2);
        const bp = camera.worldToScreen(d.gx * TILE + 39.5, d.gy * TILE - 3);
        ctx.globalAlpha = Math.min(0.74, lit.lampGlow * (occ ? 0.72 : 0.56) * darkGate);
        ctx.drawImage(glowStamps.bulbCore, bp.x - deskBulbR, bp.y - deskBulbR, deskBulbR * 2, deskBulbR * 2);
      }
      if (lit.screenGlow > 0.12 && monGate > 0.02) {
        const mp = camera.worldToScreen(d.gx * TILE + 24, d.gy * TILE - 3);
        const stamp = d.screenTheme === "design" ? glowStamps.violet : glowStamps.cyan;
        if (occ) {
          ctx.globalAlpha = Math.min(0.42, lit.screenGlow * 0.38 * monGate);
          ctx.drawImage(stamp, mp.x - monR, mp.y - monR, monR * 2, monR * 2);
        } else if (lit.screenGlow > 0.45 && darkGate > 0.25) {
          // Gentle night standby shimmer on idle desks
          ctx.globalAlpha = (lit.screenGlow - 0.35) * 0.14 * darkGate;
          ctx.drawImage(glowStamps.cyan, mp.x - monR * 0.75, mp.y - monR * 0.75, monR * 1.5, monR * 1.5);
        }
      }
    }

    // 3) Glowing Holographic Territory Map Halo
    if (darkGate > 0.02) {
      const tbl = layout.meetingRoom.table;
      const hp = camera.worldToScreen(tbl.gx * TILE, tbl.gy * TILE - 9);
      const hr = 38 * scale;
      const str = 0.38 * darkGate * (0.50 + 0.50 * lit.screenGlow);
      ctx.globalAlpha = Math.min(0.40, str);
      ctx.drawImage(glowStamps.cyan, hp.x - hr, hp.y - hr, hr * 2, hr * 2);
      ctx.globalAlpha = Math.min(0.20, str * 0.42);
      ctx.drawImage(glowStamps.violet, hp.x - hr * 0.8, hp.y - hr * 0.8, hr * 1.6, hr * 1.6);
    }

    // 4) Star Whiteboard Violet Glow
    if (lit.screenGlow > 0.22 && darkGate > 0.04) {
      const wb = layout.whiteboard;
      const wp = camera.worldToScreen((wb.gx + wb.gw * 0.5) * TILE, (wb.gy - 0.5) * TILE);
      const wr = 30 * scale;
      ctx.globalAlpha = Math.min(0.36, lit.screenGlow * 0.34 * darkGate);
      ctx.drawImage(glowStamps.violet, wp.x - wr, wp.y - wr, wr * 2, wr * 2);
    }

    // 5) Lounge Arched Brass Floor Lamp Warm Pool (grounded on rug below shade) + Tight Shade Bulb Core
    if (lit.lampGlow > 0.14 && darkGate > 0.02 && layout.decor?.floorLamp) {
      const fl = layout.decor.floorLamp;
      const fp = camera.worldToScreen((fl.gx + 0.5) * TILE + 3, (fl.gy + 0.5) * TILE - 2);
      const fr = 42 * scale;
      ctx.globalAlpha = Math.min(0.58, lit.lampGlow * 0.58 * darkGate);
      ctx.drawImage(glowStamps.warm, fp.x - fr, fp.y - fr, fr * 2, fr * 2);
      const fbp = camera.worldToScreen((fl.gx + 0.5) * TILE + 3.5, (fl.gy + 0.5) * TILE - 16);
      const fbr = 7.5 * scale;
      ctx.globalAlpha = Math.min(0.76, lit.lampGlow * 0.74 * darkGate);
      ctx.drawImage(glowStamps.bulbCore, fbp.x - fbr, fbp.y - fbr, fbr * 2, fbr * 2);
    }

    // 6) Trophy Shelf Night Accent Spotlight (warm golden wash showcasing cabinet & trophies)
    if (lit.lampGlow > 0.22 && darkGate > 0.04 && layout.trophyShelf) {
      const ts = layout.trophyShelf;
      const tp = camera.worldToScreen((ts.gx + ts.gw * 0.5) * TILE, ts.gy * TILE - 4);
      const tr = 28 * scale;
      ctx.globalAlpha = Math.min(0.42, lit.lampGlow * (trophies.length > 0 ? 0.40 : 0.26) * darkGate);
      ctx.drawImage(glowStamps.warm, tp.x - tr, tp.y - tr, tr * 2, tr * 2);
    }

    // 7) Cozy Bedroom Nightstand Bedside Lamps (gentle "screen" amber glow clipped inside bedroom!)
    if (layout.bedroom?.lamps?.length && (darkGate > 0.04 || frameBedroomRestingCount > 0)) {
      const br = layout.bedroom;
      const bedLamps = br.lamps;
      const bedScale = darkGate > 0.04 ? Math.max(darkGate, frameBedroomRestingCount > 0 ? 0.50 : 0) : 0.38;
      const bPoolR = 29 * scale;
      const bCoreR = 5.5 * scale;
      const poolA = Math.min(0.44, 0.42 * bedScale);
      const coreA = Math.min(0.62, 0.60 * bedScale);
      ctx.save();
      const bTL = camera.worldToScreen(br.gx * TILE + (br.isAnnex ? 4 : 0), br.gy * TILE - 4);
      const bBR = camera.worldToScreen(
        br.isAnnex ? Math.min(WORLD_W - 8, (br.gx + br.gw) * TILE - 8) : (br.gx + br.gw) * TILE,
        (br.gy + br.gh) * TILE - 2,
      );
      ctx.beginPath();
      ctx.rect(bTL.x, bTL.y, bBR.x - bTL.x, bBR.y - bTL.y);
      ctx.clip();
      for (let i = 0; i < bedLamps.length; i++) {
        const bl = bedLamps[i];
        const lp = camera.worldToScreen(bl.gx * TILE - 1, bl.gy * TILE + 2);
        ctx.globalAlpha = poolA;
        ctx.drawImage(glowStamps.warm, lp.x - bPoolR, lp.y - bPoolR, bPoolR * 2, bPoolR * 2);
        const cp = camera.worldToScreen(bl.gx * TILE - 2, bl.gy * TILE - 9);
        ctx.globalAlpha = coreA;
        ctx.drawImage(glowStamps.bulbCore, cp.x - bCoreR, cp.y - bCoreR, bCoreR * 2, bCoreR * 2);
      }
      ctx.restore();
    }

    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.restore();
  }

  // ==========================================================================
  // HiDPI speech bubbles, hover tags and offscreen pointers
  // ==========================================================================

  function isUiDarkSurface(darkTheme = isDocumentDarkTheme()) {
    return (
      darkTheme ||
      townState.dayPhase === "night" ||
      townState.dayPhase === "evening" ||
      townState.dayPhase === "dusk"
    );
  }

  function drawEdgePointer(ex, ey, angle, actor, nowMs, isDark) {
    const pulse = !reducedMotion && Math.sin(nowMs * 0.008) > 0;
    const label = `[!] ${actor.name}`;
    ctx.font = '700 11px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
    const tw = Math.ceil(measureTextWidth(ctx, label));
    const pw = Math.min(tw + 18, Math.max(32, canvasCssW - 40));
    ex = clamp(ex, pw / 2 + 14, canvasCssW - pw / 2 - 14);
    const ph = 24;
    const rx = Math.round(ex - pw * 0.5);
    const ry = Math.round(ey - ph * 0.5);

    const tipX = ex + Math.cos(angle) * (pw * 0.5 + 7);
    const tipY = ey + Math.sin(angle) * (ph * 0.5 + 7);
    ctx.fillStyle = "#ef4444";
    ctx.beginPath();
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(tipX - Math.cos(angle - 0.55) * 8, tipY - Math.sin(angle - 0.55) * 8);
    ctx.lineTo(tipX - Math.cos(angle + 0.55) * 8, tipY - Math.sin(angle + 0.55) * 8);
    ctx.closePath();
    ctx.fill();

    ctx.save();
    pixelPanel(ctx, rx, ry, pw, ph, isDark ? "#ff827a" : "#aa3444",
      isDark ? (pulse ? "#681e36" : "#511d32") : (pulse ? "#ffddd1" : "#fff1df"));

    ctx.fillStyle = isDark ? "#fee2e2" : "#991b1b";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, ex, ey + 0.5, pw - 12);
    ctx.restore();

    edgePointerHits.push({
      x: rx - 4,
      y: ry - 4,
      w: pw + 8,
      h: ph + 8,
      actorId: actor.id,
      actor,
    });
  }

  function drawPixelOverlays(nowMs, darkTheme = isDocumentDarkTheme()) {
    const vpW = canvasCssW;
    const vpH = canvasCssH;
    const isDark = isUiDarkSurface(darkTheme);
    edgePointerHits.length = 0;
    placedBubbleRects.length = 0;
    bubbleCandidates.length = 0;

    const insets = visibleInsets();
    const top = stripMode ? 6 : insets.top || 56;
    const bottom = vpH - (stripMode ? 6 : insets.bottom || 72);
    if (bottom - top < 28) return;

    for (const a of actors.values()) {
      const sc = camera.worldToScreen(a.x, a.y);
      const onScreen = sc.x >= 16 && sc.x <= vpW - 16 && sc.y >= top && sc.y <= bottom;

      if (!onScreen) {
        if (a.urgent) {
          const cx = vpW * 0.5;
          const cy = (top + bottom) * 0.5;
          const dx = sc.x - cx;
          const dy = sc.y - cy;
          const marginX = 56;
          const marginY = Math.min(22, (bottom - top) / 2);
          const tx = dx !== 0 ? (dx > 0 ? (vpW - marginX - cx) / dx : (marginX - cx) / dx) : Infinity;
          const ty = dy !== 0 ? (dy > 0 ? (bottom - marginY - cy) / dy : (top + marginY - cy) / dy) : Infinity;
          const t = Math.min(Math.abs(tx), Math.abs(ty));
          const ex = clamp(cx + dx * t, marginX, vpW - marginX);
          const ey = clamp(cy + dy * t, top + marginY, bottom - marginY);
          drawEdgePointer(ex, ey, Math.atan2(dy, dx), a, nowMs, isDark);
        }
        continue;
      }

      const b = bubblesByActor.get(a.id);
      if (!a.urgent && !b) continue;

      const atDesk = !a.moving && a.activity === "work_desk" && Boolean(layout.slots[a.slotId]?.deskId);
      const visAnchor = getActorVisualAnchor(a);
      const yLift = visAnchor.inBed ? 18 : (atDesk ? 42 : 31);
      const anchor = camera.worldToScreen(visAnchor.x, visAnchor.y - yLift);

      if (a.urgent) {
        bubbleCandidates.push({
          actor: a,
          anchorX: anchor.x,
          anchorY: anchor.y,
          style: "shout",
          text: b?.text || (a.task?.title ? `待确认：${a.task.title.slice(0, 12)}` : "需要你确认！"),
          emote: "alert",
          alpha: 1,
          priority: 10,
        });
      } else {
        const rem = Math.max(0, b.expiresAt - nowMs);
        bubbleCandidates.push({
          actor: a,
          anchorX: anchor.x,
          anchorY: anchor.y,
          style: b.style,
          text: b.text,
          emote: b.emote,
          alpha: rem < 450 ? rem / 450 : 1,
          priority: b.priority + (a.id === selectedNpcId ? 3 : 0),
        });
      }
    }

    if (bubbleCandidates.length > 0) {
      bubbleCandidates.sort((x, y) => y.priority - x.priority);

      const fontSize = stripMode ? 11 : 12;
      const maxTextW = stripMode ? 148 : 210;
      const maxLines = stripMode ? 1 : 2;
      ctx.save();
      ctx.font = `560 ${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`;

      for (let i = 0; i < bubbleCandidates.length; i++) {
        const c = bubbleCandidates[i];
        const isEmoteOnly = c.style === "emote" || !c.text;
        let bw;
        let bh;
        let lines = EMPTY_LINE_DASH;

        if (isEmoteOnly) {
          bw = 32;
          bh = 26;
        } else {
          const wrapped = getWrappedBubbleLines(ctx, c.text, maxTextW - (c.emote ? 18 : 0), maxLines);
          lines = wrapped.lines;
          bw = Math.min(256, Math.max(54, wrapped.maxLw + 26 + (c.emote ? 16 : 0)));
          bh = lines.length * (fontSize + 4) + 12;
        }

        const baseX = c.anchorX - bw * 0.5;
        const baseY = c.anchorY - bh - 6;
        const maxY = Math.max(top, bottom - bh - 6);

        let chosen = null;
        for (let oi = 0; oi < BUBBLE_OFFSET_X.length; oi++) {
          const rect = {
            x: Math.round(clamp(baseX + BUBBLE_OFFSET_X[oi], 10, Math.max(10, vpW - bw - 10))),
            y: Math.round(clamp(baseY + bh * BUBBLE_OFFSET_Y_MULT[oi] + BUBBLE_OFFSET_Y_PAD[oi], top, maxY)),
            w: bw,
            h: bh,
          };
          let hit = false;
          for (let pi = 0; pi < placedBubbleRects.length; pi++) {
            if (rectsOverlap(rect, placedBubbleRects[pi], 6)) {
              hit = true;
              break;
            }
          }
          if (!hit) {
            chosen = rect;
            break;
          }
        }
        if (!chosen) continue;
        placedBubbleRects.push(chosen);

        ctx.globalAlpha = c.alpha;
        const isUrgent = c.actor.urgent;
        const isThought = c.style === "thought";
        const ink = isUrgent ? (isDark ? "#ff827a" : "#aa3444") : (isDark ? "#10182d" : "#38354b");
        const fill = isUrgent ? (isDark ? "#511d32" : "#fff1df")
          : isThought ? (isDark ? "#24385a" : "#e4f5ff") : (isDark ? "#293550" : "#fff8e6");
        pixelPanel(ctx, chosen.x, chosen.y, chosen.w, chosen.h, ink, fill, c.anchorY > chosen.y + bh ? c.anchorX : null);

        if (isEmoteOnly) {
          drawPixelEmoteIcon(ctx, c.emote || "sparkle", chosen.x + chosen.w * 0.5, chosen.y + chosen.h * 0.5, 1.2, nowMs);
        } else {
          let textX = chosen.x + 12;
          if (c.emote) {
            drawPixelEmoteIcon(ctx, c.emote, chosen.x + 14, chosen.y + chosen.h * 0.5, 1.0, nowMs);
            textX += 16;
          } else {
            ctx.fillStyle = c.actor.hex || "#2860e1";
            ctx.fillRect(chosen.x + 9, chosen.y + chosen.h * 0.5 - 3, 6, 6);
            textX += 9;
          }

          ctx.fillStyle = isUrgent
            ? (isDark ? "#fee2e2" : "#991b1b")
            : (isDark ? "#f4f7ff" : "#181d28");
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          const lineH = fontSize + 4;
          const startY = chosen.y + (chosen.h - (lines.length - 1) * lineH) * 0.5 + 0.5;
          for (let li = 0; li < lines.length; li++) {
            ctx.fillText(lines[li], textX, startY + li * lineH, chosen.x + chosen.w - textX - 10);
          }
        }
      }
      ctx.restore();
    }

    // Hover labels share the same clear area and frame as the speech bubbles.
    if (!camera.isInteracting() && hoveredHit && hoveredHit.target) {
      const ht = hoveredHit.target;
      const ax = Number.isFinite(ht.anchorX) ? ht.anchorX : vpW * 0.5;
      const ay = Number.isFinite(ht.anchorY) ? ht.anchorY : vpH * 0.5;

      ctx.save();
      ctx.font = '620 12px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
      const titleW = Math.ceil(measureTextWidth(ctx, ht.title));
      ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
      const subText = ht.subtitle || "";
      const subW = subText ? Math.ceil(measureTextWidth(ctx, subText)) + 8 : 0;

      const pw = Math.min(vpW - 24, 28 + titleW + subW);
      const ph = 26;
      const px = Math.round(clamp(ax - pw * 0.5, 10, Math.max(10, vpW - pw - 10)));
      const py = Math.round(clamp(ay - ph - 10, top, bottom - ph - 2));
      pixelPanel(ctx, px, py, pw, ph, isDark ? "#10182d" : "#38354b", isDark ? "#293550" : "#fff8e6");

      ctx.fillStyle = ht.color || layout.theme.colors.accent || "#2860e1";
      ctx.fillRect(px + 9, py + 10, 6, 6);

      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.font = '620 12px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.fillStyle = isDark ? "#f4f7ff" : "#171b24";
      ctx.fillText(ht.title, px + 21, py + ph * 0.5 + 0.5, pw - 28);

      if (subText) {
        ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
        ctx.fillStyle = isDark ? "#b8c7e4" : "#656e7f";
        ctx.fillText(subText, px + 21 + titleW + 7, py + ph * 0.5 + 0.5, Math.max(0, pw - (28 + titleW + 7)));
      }
      ctx.restore();
    }
  }

  // ==========================================================================
  // Main 60fps Render Pipeline
  // ==========================================================================

  function renderFrame(nowMs) {
    if (destroyed) return;
    if (canvasCssW <= 0 || canvasCssH <= 0) return;

    const darkTheme = isDocumentDarkTheme();
    frameDarkGate = computeLampDarkGate(townState.townHour, lit.nightTint[3], darkTheme);
    updateDeskOccupiedMask();

    // 1) Compose crisp 1:1 logical pixel world (608 × 384) onto offscreen worldCanvas
    wctx.clearRect(0, 0, WORLD_W, WORLD_H);
    wctx.imageSmoothingEnabled = false;
    wctx.drawImage(roomCache, 0, 0);
    drawNorthWindowAndSunbeams();
    collectAndDrawYSortedEntities(nowMs);
    drawBrassPendants();
    drawWorldParticlesAndGuides(nowMs);

    // 2) Draw cached outer studio backdrop & nearest-neighbor blit worldCanvas onto HiDPI screen
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawStudioBackdrop(darkTheme);

    ctx.save();
    ctx.imageSmoothingEnabled = false;
    const dx = Math.round(cam.x);
    const dy = Math.round(cam.y);
    const dw = Math.round(WORLD_W * cam.scale);
    const dh = Math.round(WORLD_H * cam.scale);
    ctx.drawImage(worldCanvas, 0, 0, WORLD_W, WORLD_H, dx, dy, dw, dh);
    ctx.restore();

    // 3) Dusk / Evening / Night Atmosphere Grade
    drawAtmosphereNightGrade();

    // 4) Post-Shadow Pre-Baked Screen-Blend Emissive Glow Pass (ZERO per-frame gradients!)
    drawEmissiveLightPass(darkTheme);

    // 5) HiDPI speech bubbles, urgent pointers and hover labels
    drawPixelOverlays(nowMs, darkTheme);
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
    const dtSec = lastFrameMs > 0 ? clamp((nowMs - lastFrameMs) * 0.001, 0.001, 0.08) : 0.016;
    lastFrameMs = nowMs;
    simTime += dtSec;

    const workStart = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : nowMs;
    updateSimulation(dtSec, nowMs);
    updateParticles(dtSec, nowMs);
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

  // ==========================================================================
  // Hit Testing (`pickAt`), Hover Targets & Pointer Events
  // ==========================================================================

  function findInteractiveZoneAtGrid(gx, gy) {
    const priorityOrder = [
      "sprint_board",
      "whiteboard",
      "trophy_shelf",
      "meeting_room",
      "espresso_bar",
      "bedroom",
      "cozy_lounge",
      "workstation_bay",
    ];
    for (let pi = 0; pi < priorityOrder.length; pi++) {
      const id = priorityOrder[pi];
      const z = layout.interactiveZones.find((iz) => iz.id === id);
      if (!z) continue;
      const b = z.bounds;
      const padTop = id === "whiteboard" || id === "trophy_shelf" || id === "sprint_board" ? 1.2 : 0;
      if (gx >= b.gx && gx <= b.gx + b.gw && gy >= b.gy - padTop && gy <= b.gy + b.gh) {
        return z;
      }
    }
    for (let i = 0; i < layout.interactiveZones.length; i++) {
      const z = layout.interactiveZones[i];
      const b = z.bounds;
      if (gx >= b.gx && gx <= b.gx + b.gw && gy >= b.gy && gy <= b.gy + b.gh) {
        return z;
      }
    }
    return null;
  }

  function pickAt(clientX, clientY, isTouch = false) {
    const rect = camera.getViewportRect();
    if (!rect) return null;
    const localX = clientX - rect.left;
    const localY = clientY - rect.top;

    for (let i = edgePointerHits.length - 1; i >= 0; i--) {
      const ep = edgePointerHits[i];
      if (localX >= ep.x && localX <= ep.x + ep.w && localY >= ep.y && localY <= ep.y + ep.h) {
        return { kind: "edge_pointer", id: ep.actorId, data: ep.actor, target: null };
      }
    }

    const wp = camera.screenToWorld(clientX, clientY);
    const wx = wp.x;
    const wy = wp.y;

    const safeScale = Math.max(0.25, cam.scale || 1);
    const halfW = isTouch ? Math.max(12, 22 / safeScale) : 12;
    const halfH = isTouch ? Math.max(17, 22 / safeScale) : 17;
    const bedPad = isTouch ? Math.max(2, 10 / safeScale) : 2;

    let bestActor = null;
    let bestY = -Infinity;
    let bestDist2 = Infinity;
    let bestBed = null;
    for (const a of actors.values()) {
      const tuckedBed = isActorTuckedInBed(a);
      if (tuckedBed) {
        const bx0 = tuckedBed.gx * TILE - bedPad;
        const bx1 = (tuckedBed.gx + tuckedBed.gw) * TILE + bedPad;
        const by0 = tuckedBed.gy * TILE - (6 + bedPad);
        const by1 = (tuckedBed.gy + tuckedBed.gh) * TILE + (1 + bedPad);
        if (wx >= bx0 && wx <= bx1 && wy >= by0 && wy <= by1) {
          if (isTouch) {
            const bCx = (tuckedBed.gx + tuckedBed.gw * 0.5) * TILE;
            const bCy = (tuckedBed.gy + tuckedBed.gh * 0.5) * TILE;
            const d2 = (wx - bCx) * (wx - bCx) + (wy - bCy) * (wy - bCy);
            if (d2 < bestDist2) {
              bestDist2 = d2;
              bestActor = a;
              bestBed = tuckedBed;
            }
          } else {
            const sortY = (tuckedBed.gy + tuckedBed.gh) * TILE;
            if (sortY > bestY) {
              bestY = sortY;
              bestActor = a;
              bestBed = tuckedBed;
            }
          }
        }
        continue;
      }
      const seatOff = !a.moving && a.reservation?.seatOffsetY ? a.reservation.seatOffsetY : 0;
      const cy = a.y + seatOff;
      const actorCenterY = cy - 12;
      if (Math.abs(wx - a.x) <= halfW && Math.abs(wy - actorCenterY) <= halfH) {
        if (isTouch) {
          const d2 = (wx - a.x) * (wx - a.x) + (wy - actorCenterY) * (wy - actorCenterY);
          if (d2 < bestDist2) {
            bestDist2 = d2;
            bestActor = a;
            bestBed = null;
          }
        } else if (a.y > bestY) {
          bestY = a.y;
          bestActor = a;
          bestBed = null;
        }
      }
    }
    if (bestActor) {
      const sc = bestBed
        ? camera.worldToScreen(bestBed.sleepX * TILE, bestBed.gy * TILE - 8)
        : camera.worldToScreen(bestActor.x, bestActor.y - 30);
      const baseLabel = bestActor.task?.title
        ? bestActor.task.title.slice(0, 14)
        : (!bestBed && bestActor.activity === "sleep" && bestActor.zone !== "bedroom"
            ? "正在休息区安睡"
            : (NPC_ACTIVITY_LABELS[bestActor.activity] ||
                (bestActor.restState === "sleep" ? "正在卧室安睡" : bestActor.restState === "nap" ? "正在午休小憩" : "") ||
                OFFICE_ZONE_LABELS[bestActor.zone] ||
                ""));
      const actLabel = bestBed && !bestActor.task?.title
        ? `${baseLabel || "正在休息"} · ${bestBed.label || bestBed.id}`
        : baseLabel;
      const kind = bestActor.kind === "resident" ? "resident" : "npc";
      return {
        kind,
        id: bestActor.id,
        data: bestActor,
        target: {
          kind,
          id: bestActor.id,
          title: bestActor.name,
          subtitle: bestActor.kind === "resident" ? (bestActor.title || "常驻同事") : actLabel,
          color: bestActor.hex,
          clientX,
          clientY,
          zone: bestActor.zone,
          anchorX: sc.x,
          anchorY: sc.y,
        },
      };
    }

    const trophyPad = isTouch ? Math.max(7, 20 / safeScale) : 7;
    for (let i = trophies.length - 1; i >= 0; i--) {
      const t = trophies[i];
      const pos = getTrophyPedestalPixel(t.slotIndex ?? i);
      if (!pos) continue;
      if (Math.abs(wx - pos.x) <= trophyPad && wy >= pos.y - (trophyPad + 3) && wy <= pos.y + Math.max(4, trophyPad - 3)) {
        const sc = camera.worldToScreen(pos.x, pos.y - 10);
        return {
          kind: "trophy",
          id: t.id,
          data: t,
          target: {
            kind: "trophy",
            id: t.id,
            title: t.title || "工作室纪念物",
            subtitle: t.subtitle || "点击查看纪念详情",
            color: "#eab354",
            clientX,
            clientY,
            zone: "trophy_shelf",
            action: "trophies",
            anchorX: sc.x,
            anchorY: sc.y,
          },
        };
      }
    }

    const gp = pixelToGrid(wx, wy);
    const zone = findInteractiveZoneAtGrid(gp.gx, gp.gy);
    if (zone) {
      const sc = camera.worldToScreen(zone.centerX * TILE, zone.bounds.gy * TILE);
      return {
        kind: "zone",
        id: zone.id,
        data: zone,
        target: {
          kind: "zone",
          id: zone.id,
          title: zone.label,
          subtitle: zone.hoverLabel,
          color: ZONE_ACCENT_COLORS[zone.action] || layout.theme.colors.accent,
          clientX,
          clientY,
          zone: zone.zone,
          action: zone.action,
          anchorX: localX,
          anchorY: Math.min(localY, sc.y + 24),
        },
      };
    }

    return null;
  }

  function stripInternalAnchor(target) {
    if (!target) return null;
    const { anchorX: _ax, anchorY: _ay, ...pub } = target;
    return pub;
  }

  function onCanvasClick(e) {
    if (camera.isClickSuppressed()) return;
    const isTouch = e?.pointerType === "touch" || (camera.getLastTouchAt() > 0 && nowPerfMs() - camera.getLastTouchAt() < 600);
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
      callbacks.onSelectNpc?.({
        id: hit.data.id,
        name: hit.data.name,
        zone: hit.data.zone,
        activity: hit.data.activity,
      });
      scheduleViewportSummary();
      return;
    }
    if (hit.kind === "resident") {
      callbacks.onSelectResident?.({
        id: hit.data.id,
        name: hit.data.name,
        zone: hit.data.zone,
      });
      const text =
        pickResidentLine(hit.id, "greeting", {
          townHour: townState.townHour,
          weather: townState.weather,
        }) || pickOfficeFallbackLine("greeting", Date.now() / 1000);
      pushBubble({ actorId: hit.id, style: "speech", text, emote: "heart", durationMs: 3600, priority: 4 });
      return;
    }
    if (hit.kind === "trophy") {
      callbacks.onSelectTrophy?.(hit.data);
      return;
    }
    if (hit.kind === "zone") {
      const z = hit.data;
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

  function onCanvasPointerMove(e) {
    if (e.pointerType === "touch") return;
    if (camera.isInteracting()) return;
    const hit = pickAt(e.clientX, e.clientY, false);
    const prevKey = hoveredHit ? `${hoveredHit.kind}:${hoveredHit.id}` : "";
    const nextKey = hit ? `${hit.kind}:${hit.id}` : "";
    hoveredHit = hit;
    syncCanvasCursor();
    if (prevKey !== nextKey) {
      callbacks.onHoverChange?.(stripInternalAnchor(hit?.target || null));
    }
  }

  function onCanvasPointerLeave() {
    if (hoveredHit) {
      hoveredHit = null;
      syncCanvasCursor();
      callbacks.onHoverChange?.(null);
    }
  }

  // ==========================================================================
  // Camera Presets, Fly-To & Viewport Summary
  // ==========================================================================

  function isOverview(width, height) {
    if (stripMode || focusedNpcId || camera.isInteracting() || !width || !height) return false;
    const scale = computeBaseOverviewScale({ width, height });
    const centerX = overviewCenterX(width, height, scale);
    return Math.abs(cam.scale - scale) < 0.001 && Math.abs(cam.x + centerX * scale - width / 2) <= 1;
  }

  function setHudInsets({ top, bottom }) {
    if (top === hudInsets.top && bottom === hudInsets.bottom) return;
    // A toolbar reflow can be observed before the canvas resize in the same frame.
    // Consume the size delta first so it isn't applied twice to the new camera.
    resize();
    const refit = isOverview(canvasCssW, canvasCssH);
    hudInsets = { top, bottom, left: 0, right: 0 };
    if (refit) resetCamera(false);
    else camera.clampToBounds();
  }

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

  function resetCamera(animate = false) {
    const rect = camera.getViewportRect(true);
    if (!rect || rect.width < 20 || rect.height < 20) return;
    const { baseScale, minS, maxS } = computeScaleLimits(rect);
    camera.setScaleLimits(minS, maxS);
    const cx = overviewCenterX(rect.width, rect.height, baseScale);
    const cy = stripMode ? 204 : (hudInsets.top + hudInsets.bottom ? ROOM_CENTER_Y : WORLD_H / 2);
    camera.flyTo(cx, cy, baseScale, {
      centerY: (rect.height + visibleInsets().top - visibleInsets().bottom) / 2,
      instant: !animate,
      duration: 300,
      minScale: minS,
      maxScale: maxS,
    });
  }

  function restoreCamera(camState, opts = {}) {
    const o = opts && typeof opts === "object" ? opts : {};
    const animate = o.animate !== false;
    if (!camState || typeof camState !== "object" || (camState.style && camState.style !== "pixel")) {
      resetCamera(animate);
      return;
    }
    const rawZoom = camState.zoom !== undefined ? camState.zoom : camState.scale;
    const tx = camState.x;
    const ty = camState.y;
    if (
      typeof tx !== "number" || !Number.isFinite(tx) ||
      typeof ty !== "number" || !Number.isFinite(ty) ||
      typeof rawZoom !== "number" || !Number.isFinite(rawZoom) ||
      rawZoom <= 0
    ) {
      resetCamera(animate);
      return;
    }
    const duration = Number.isFinite(o.duration) && o.duration >= 0 ? o.duration : 460;
    const rect = camera.getViewportRect(true);
    if (!rect || rect.width < 20 || rect.height < 20) {
      camera.stopInertia();
      const { minS, maxS } = computeScaleLimits(rect);
      camera.setScaleLimits(minS, maxS);
      cam.scale = clamp(rawZoom, minS, maxS);
      cam.x = tx;
      cam.y = ty;
      scheduleViewportSummary();
      return;
    }
    const { minS, maxS } = computeScaleLimits(rect);
    camera.setScaleLimits(minS, maxS);
    const clampedZoom = clamp(rawZoom, minS, maxS);
    const cxVp = rect.width * 0.5;
    const cyVp = rect.height * 0.5;
    const targetWorldX = (cxVp - tx) / clampedZoom;
    const targetWorldY = (cyVp - ty) / clampedZoom;
    // Delegates to `camera.flyTo` (ease-out cubic `1 - (1 - t)^3`), cancelled immediately on drag/pinch/wheel/flyTo/resetCamera.
    camera.flyTo(targetWorldX, targetWorldY, clampedZoom, {
      centerX: cxVp,
      centerY: cyVp,
      instant: !animate || duration <= 0,
      duration,
      minScale: minS,
      maxScale: maxS,
    });
  }

  function flyToNpc(employeeId) {
    const a = actors.get(employeeId);
    if (!a) return;
    const rect = camera.getViewportRect();
    const { baseScale, minS, maxS } = computeScaleLimits(rect);
    const targetScale = stripMode ? cam.scale : clamp(Math.max(cam.scale, baseScale * 1.55), minS, maxS);
    const anchor = getActorVisualAnchor(a);
    const flyOpts = { duration: 320, minScale: minS, maxScale: maxS };
    const insets = visibleInsets();
    if (!stripMode && insets.bottom > 0 && rect && rect.height > 0) {
      const clearH = Math.max(80, rect.height - insets.top - insets.bottom);
      flyOpts.centerY = insets.top + clearH * 0.52;
    }
    camera.flyTo(anchor.x, anchor.y - (anchor.inBed ? 4 : 10), targetScale, flyOpts);
  }

  function flyToZone(zone) {
    const zInfo = layout.zones?.[zone];
    const rect = camera.getViewportRect();
    const { baseScale, minS, maxS } = computeScaleLimits(rect);
    const targetScale = stripMode ? cam.scale : clamp(Math.max(cam.scale, baseScale * 1.48), minS, maxS);
    const flyOpts = { duration: 320, minScale: minS, maxScale: maxS };
    if (zInfo) {
      const pt = gridToPixel(zInfo.centerX, zInfo.centerY);
      camera.flyTo(pt.x, pt.y, targetScale, flyOpts);
      return;
    }
    if (zone === "bedroom" && layout.bedroom) {
      const br = layout.bedroom;
      const pt = gridToPixel(br.gx + br.gw * 0.5, br.gy + br.gh * 0.5);
      camera.flyTo(pt.x, pt.y, targetScale, flyOpts);
      return;
    }
    const center = anchors.getZoneCenterTile(zone);
    const wp = pathfinder.tileToWorld(center.tx, center.ty);
    camera.flyTo(wp.x, wp.y, targetScale, flyOpts);
  }

  function flyToPreset(preset) {
    if (!preset || preset === "overview") {
      resetCamera(true);
      return;
    }
    const p = layout.cameraPresets?.[preset];
    if (!p) {
      if (preset === "bedroom" && layout.bedroom) {
        flyToZone("bedroom");
        return;
      }
      resetCamera(true);
      return;
    }
    const rect = camera.getViewportRect();
    const { baseScale, minS, maxS } = computeScaleLimits(rect);
    const pt = gridToPixel(p.gx, p.gy);
    const zoom = clamp(baseScale * (p.zoom || 1.5), minS, maxS);
    const focusX = preset === "desks" && rect && rect.width < rect.height ? deskFocusX(rect.width, zoom) : pt.x;
    camera.flyTo(focusX, pt.y, zoom, {
      centerY: rect ? (rect.height + visibleInsets().top - visibleInsets().bottom) / 2 : undefined,
      duration: 320,
      minScale: minS,
      maxScale: maxS,
    });
  }

  function getViewportSummary() {
    const hidden = typeof document !== "undefined" ? Boolean(document.hidden || paused) : paused;
    const vis = camera.getVisibleWorldBounds();
    const visibleZoneSet = new Set();
    const visibleNpcIds = [];

    const tx0 = clamp(Math.floor(vis.minX / TILE), 0, OFFICE_COLS - 1);
    const tx1 = clamp(Math.ceil(vis.maxX / TILE), 0, OFFICE_COLS - 1);
    const ty0 = clamp(Math.floor(vis.minY / TILE), 0, OFFICE_ROWS - 1);
    const ty1 = clamp(Math.ceil(vis.maxY / TILE), 0, OFFICE_ROWS - 1);

    if (Array.isArray(layout.zoneGrid)) {
      for (let ty = ty0; ty <= ty1; ty += 2) {
        for (let tx = tx0; tx <= tx1; tx += 2) {
          const z = layout.zoneGrid[ty * layout.cols + tx];
          if (z) visibleZoneSet.add(z);
        }
      }
    }
    for (const a of actors.values()) {
      if (a.kind !== "employee") continue;
      if (a.x >= vis.minX - 16 && a.x <= vis.maxX + 16 && a.y >= vis.minY - 24 && a.y <= vis.maxY + 16) {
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

  // ==========================================================================
  // Resize, Visibility Pause, Reduced Motion & Clean Lifecycle
  // ==========================================================================

  function resize() {
    const rect = typeof canvas.getBoundingClientRect === "function"
      ? canvas.getBoundingClientRect()
      : { width: canvas.width || 960, height: canvas.height || 640 };
    const w = Math.max(1, Math.round(rect.width || canvas.clientWidth || canvas.width || 0));
    const h = Math.max(1, Math.round(rect.height || canvas.clientHeight || canvas.height || 0));
    const prevW = canvasCssW;
    const prevH = canvasCssH;
    const wasInteractive = prevW > 0 && prevH > 0 ? isMobileInteractiveViewport({ width: prevW, height: prevH }) : false;
    isMobilePerf = detectMobilePerf();
    const nextDpr = Math.min(getMaxDpr(), (typeof window !== "undefined" && window.devicePixelRatio) || 1);
    const firstResize = prevW === 0 || prevH === 0;

    canvasCssW = w;
    canvasCssH = h;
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
    if (firstResize || widthJumped || lastStablePortrait === null) {
      lastStablePortrait = nowPortrait;
    }

    const refit = (w !== prevW || h !== prevH) && isOverview(prevW, prevH);
    if (firstResize || refit || orientationFlipped || (wasInteractive && !nowInteractive && !stripMode && !focusedNpcId)) {
      resetCamera(false);
      if (orientationFlipped && focusedNpcId && actors.has(focusedNpcId)) {
        flyToNpc(focusedNpcId);
      }
    } else if (prevW > 0 && prevH > 0) {
      const { minS, maxS } = computeScaleLimits({ width: w, height: h });
      camera.setScaleLimits(minS, maxS);
      cam.x += (w - prevW) * 0.5;
      cam.y += (h - prevH) * 0.5;
      if (cam.scale < minS || cam.scale > maxS) {
        const clampedS = clamp(cam.scale, minS, maxS);
        const worldCx = (w * 0.5 - cam.x) / (cam.scale || 1);
        const worldCy = (h * 0.5 - cam.y) / (cam.scale || 1);
        cam.scale = clampedS;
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
      startLoop();
      emitViewportSummaryNow();
    }
  }

  const reducedMotionQuery = typeof matchMedia === "function"
    ? matchMedia("(prefers-reduced-motion: reduce)")
    : null;
  function onReducedMotionChange(e) {
    reducedMotion = Boolean(e?.matches);
  }

  let resizeObserver = null;
  if (typeof ResizeObserver !== "undefined" && typeof canvas.getBoundingClientRect === "function") {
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

  syncResidents();
  seedWeatherParticles(townState.weather);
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
    if (typeof canvas.removeEventListener === "function") {
      canvas.removeEventListener("click", onCanvasClick);
      canvas.removeEventListener("pointermove", onCanvasPointerMove);
      canvas.removeEventListener("pointerleave", onCanvasPointerLeave);
    }
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    reducedMotionQuery?.removeEventListener?.("change", onReducedMotionChange);
    resizeObserver?.disconnect();
    anchors.clear();
    actors.clear();
    bubblesByActor.clear();
    textWidthCache.clear();
    bubbleWrapCache.clear();
    renderQueue.length = 0;
    placedBubbleRects.length = 0;
    bubbleCandidates.length = 0;
    hoveredHit = null;
    dragAssignGuide = null;
    releaseCanvas(worldCanvas);
    releaseCanvas(roomCache);
    releaseCanvas(windowFrameCache);
    releaseCanvas(sunbeamCache);
    releaseCanvas(backdrop);
  }

  // ==========================================================================
  // Public OfficeEngineAPI (100% Contract Compliant)
  // ==========================================================================

  return {
    get style() {
      return "pixel";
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
    setHudInsets,
    setViewportInsets,
    zoomBy(factor, opts) {
      camera.zoomBy(factor, opts);
    },
    getCamera() {
      const zoom = Number.isFinite(cam.scale) ? cam.scale : 1;
      return {
        style: "pixel",
        x: Number.isFinite(cam.x) ? cam.x : 0,
        y: Number.isFinite(cam.y) ? cam.y : 0,
        zoom,
        scale: zoom,
      };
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
      syncResidents();
    },
    setResidentMode(mode) {
      residentMode = normalizeResidentMode(mode, showResidents);
      showResidents = residentMode !== "off";
      syncResidents();
    },
    setStripMode(enabled) {
      const next = Boolean(enabled);
      if (next === stripMode) return;
      stripMode = next;
      camera.resetInteraction();
      resetCamera(false);
      syncCanvasCursor();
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
        fromX = a.x;
        fromY = a.y;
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
        style: "pixel",
        groupId: layout.groupId || townState.groupId,
        groupName: townState.groupName,
        layoutSeed: layout.layoutSeed,
        archetypeId: layout.archetypeId,
        themeId: layout.themeId,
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
    resize,
    pause() {
      paused = true;
      camera.stopInertia();
      stopLoop();
      emitViewportSummaryNow();
    },
    resume() {
      paused = false;
      lastFrameMs = 0;
      townState.lastClockTickMs = 0;
      if (typeof document === "undefined" || !document.hidden) {
        startLoop();
      }
      emitViewportSummaryNow();
    },
    destroy,
  };
}
