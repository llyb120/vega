// Pure Canvas 2D 6-Layer Pixel Town Engine for 「织星佣兵镇 (Vega Mercenary Town)」
// Zero external engines, crisp nearest-neighbor pixel rendering, Vue 3.6 Vapor friendly (pure imperative JS).
//
// 6-Layer Pipeline:
//   L0: Offscreen static terrain cache from atlasImage + atlasData (with warm Stardew/Kairosoft procedural fallback)
//   L1: Animated 4-frame water/fountain tiles, rain ripples, selection/pin rings, drag-assign path guide
//   L2: Y-Sorted 2.5D entities (buildings split by footY/roofSplitY, smooth roof fade, indoor hiding badge >12 NPCs,
//       outdoor props, Work-to-Town trophies, up to 20 group NPCs + 3 Resident NPCs) via zero-GC insertion sort
//   L3: 2-hour accelerated 5-phase day/night lighting on quarter-res offscreen canvas with destination-out carved warm glows
//   L4: Zero-GC Float32Array weather & celebration particle pool (sun motes, breeze, drizzle, rain, thunder, storm_fog, fireworks, confetti)
//   L5: Crisp 9-slice Canvas pixel bubbles (Speech / Thought / Shout / 16x16 Emote), task progress bars,
//       clickable off-screen [!] directional edge pointers, greedy anti-overlap layout & zoom LOD
//
// Also supports `stripMode: true` compact horizontal 160px Living Street Strip mode for Classic Group Chat.

import { createMapCamera } from "./use-map-camera.js";
import { createAnchorReservationRegistry, createTownPathfinder } from "./town-pathfinding.js";

// ============================================================================
// Constants & Shared Warm Palette (aligned with art-director #17)
// ============================================================================

export const TOWN_INK = "#2a1d28";

const PALETTE = Object.freeze({
  outline: "#2a1d28",
  inkDark: "#1e141f",
  shadowWarm: "#442e3c",
  grassHi: "#9fd262",
  grass: "#7ab84d",
  grassMid: "#5e9941",
  grassShade: "#437a3b",
  foliageDark: "#2f5a36",
  terracottaHi: "#e87a58",
  terracotta: "#c9543e",
  terracottaDark: "#9a3730",
  workshopHi: "#6ba8a2",
  workshop: "#467c7e",
  workshopDark: "#2e525c",
  libraryHi: "#6e8cc2",
  library: "#476296",
  libraryDark: "#2f3f6b",
  sageHi: "#9bc27c",
  sage: "#6b965c",
  woodHi: "#e6b97a",
  wood: "#c78f52",
  woodMid: "#a46a3a",
  woodDark: "#78472b",
  creamHi: "#fff7e6",
  cream: "#f3e3c6",
  creamShade: "#d9c2a0",
  stoneHi: "#e5d7c3",
  stone: "#c8b7a2",
  stoneMid: "#a59282",
  stoneDark: "#7c6a64",
  glowCore: "#fff9d6",
  glowWarm: "#ffd972",
  glowAmber: "#f0a341",
  glowOrange: "#d4732f",
  crystalGlow: "#7ef5e8",
  waterHi: "#e8fbff",
  waterLight: "#94e2f0",
  water: "#56b8d4",
  waterMid: "#3b8fb3",
  waterDeep: "#2b648a",
  sakuraHi: "#ffe3ec",
  sakura: "#f6b4c8",
  sakuraDark: "#d682a0",
  alertRed: "#e64848",
  alertDark: "#9e2424",
});

// Shared 512x448 offscreen sprite slot atlas: 8 cols x 7 rows = 56 slots of 64x64
const SPRITE_ATLAS_W = 512;
const SPRITE_ATLAS_H = 448;
const SPRITE_CELL = 64;
const SPRITE_COLS = 8;
const SPRITE_MAX_SLOTS = 56;
const SPRITE_DRAW_SIZE = 36; // ~0.82x proportional cozy chibi scale on 16px tiles (crisp nearest-neighbor)
const SPRITE_FEET_RATIO = 58 / 64;

const BUILDING_HOVER_TAGS = Object.freeze({
  guild_hall: "🏛️ 公会大厅 · 战略疆域图",
  cork_board: "📋 公告板 · 发布委托",
  library: "🔭 观星穹顶 · 群星星图",
  tavern: "🍺 星辉酒馆 · 话题与日志",
  workshop: "⚒️ 极客工坊 · 查看工位",
  trophy_pavilion: "🏆 镇史陈列架",
  airship_dock: "⛵ 远征港 · 招募/出征",
  fountain: "⛲ 中心喷泉广场",
  cottage_warm: "🏡 温馨民居 · 市民休憩",
});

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

function drawRoundedPill(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

const DAY_CYCLE_DEFAULT_MS = 7_200_000; // 2 real hours = 1 town day
const MAX_PARTICLES = 320;
const PARTICLE_STRIDE = 8; // x, y, vx, vy, life, maxLife, size, kindColor
const MAX_RIPPLES = 48;
const RIPPLE_STRIDE = 4; // x, y, age, maxAge

const NPC_BASE_WALK_SPEED = 46; // world px/sec (~2.87 tiles/sec)
const NPC_RUN_SPEED = 74; // world px/sec (~4.6 tiles/sec)
const VIEWPORT_DEBOUNCE_MS = 2000;
const INDOOR_HIDE_THRESHOLD = 12;

const ZONE_LABELS = Object.freeze({
  guild_board: "公会公告板",
  tavern: "星辉酒馆",
  plaza: "喷泉广场",
  workshop: "工坊街区",
  library: "记忆图书馆",
  gate: "远征飞艇港",
  altar: "星陨祭坛",
  residence: "温馨民居",
  trophy_shelf: "镇史纪念架",
});

const FALLBACK_RESIDENTS = Object.freeze([
  {
    id: "resident:tavern_keeper",
    name: "老麦",
    title: "酒馆老板",
    role: "barista",
    color: "amber",
    hex: "#d4732f",
    heldProp: "servingTray",
    homeZone: "tavern",
    homeSlotId: "tavern_bar_1",
    patrolZones: ["tavern"],
    defaultActivity: "idle",
    idleFacing: "down",
    dialogues: {
      greeting: ["来杯热星辉拿铁吗？", "今天酒馆刚烘了新豆子！"],
      rain: ["下雨啦，快进棚子避避雨！", "雨天最配一杯热可可~"],
      idle: ["大家忙完记得来歇会儿。", "听说广场今天挺热闹！"],
      celebrate: ["干杯！今晚全场星辉气泡水免单！"],
    },
  },
  {
    id: "resident:guild_maid",
    name: "星璃",
    title: "公会看板娘",
    role: "secretary",
    color: "rose",
    hex: "#d682a0",
    heldProp: "questScroll",
    homeZone: "guild_board",
    homeSlotId: "board_host_1",
    patrolZones: ["guild_board", "plaza"],
    defaultActivity: "inspect_board",
    idleFacing: "down",
    dialogues: {
      greeting: ["公告板随时准备接新悬赏！", "有新委托直接钉上来就行~"],
      rain: ["把羊皮纸悬赏单盖好防雨！"],
      idle: ["让我整理下今天的委托清单…", "热心市民们今天干劲满满！"],
      celebrate: ["太棒啦，又一单漂亮交付！"],
    },
  },
  {
    id: "resident:postman",
    name: "阿羽",
    title: "镇邮差",
    role: "courier",
    color: "sky",
    hex: "#476296",
    heldProp: "mailBag",
    homeZone: "plaza",
    homeSlotId: "plaza_post_1",
    patrolZones: ["plaza", "guild_board", "tavern", "trophy_shelf"],
    defaultActivity: "stroll",
    idleFacing: "down",
    dialogues: {
      greeting: ["叮咚！今天的织星镇风声我全知道~"],
      morning_paper: ["号外号外！新一期《织星镇晨报》送达！"],
      rain: ["信袋拉紧！雨再大也准时送达！"],
      idle: ["刚路过工坊，大伙儿正埋头冲刺呢。", "广场喷泉今天水花格外亮~"],
      celebrate: ["这份喜讯我得第一时间写进晨报！"],
    },
  },
]);

// ============================================================================
// Pure Utilities
// ============================================================================

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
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

function hash2D(x, y) {
  let h = (x * 374761393 + y * 668265263) | 0;
  h = ((h ^ (h >> 13)) * 1274126177) | 0;
  return ((h ^ (h >> 16)) >>> 0) / 4294967296;
}

const rgbCache = new Map();
function hexToRgb(hex, fallback = "255,217,114") {
  if (!hex || typeof hex !== "string") return fallback;
  const cached = rgbCache.get(hex);
  if (cached) return cached;
  if (/^#[0-9a-fA-F]{6}$/.test(hex)) {
    const n = parseInt(hex.slice(1), 16);
    const out = `${(n >> 16) & 255},${(n >> 8) & 255},${n & 255}`;
    rgbCache.set(hex, out);
    return out;
  }
  return fallback;
}

function prefersReducedMotion() {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function dirFromDelta(dx, dy, fallback = "down") {
  if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) return fallback;
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? "right" : "left";
  return dy >= 0 ? "down" : "up";
}

function isRainyWeather(weather) {
  return weather === "drizzle" || weather === "rain" || weather === "thunder";
}

function dayPhaseFromHour(h) {
  const hr = ((h % 24) + 24) % 24;
  if (hr >= 5.0 && hr < 7.5) return "dawn";
  if (hr >= 7.5 && hr < 16.5) return "day";
  if (hr >= 16.5 && hr < 19.0) return "dusk";
  if (hr >= 19.0 && hr < 21.5) return "evening";
  return "night";
}

// 5-phase ambient daylight/nighttime lighting stops (r, g, b, veilAlpha, lampStrength, starAlpha)
const LIGHTING_STOPS = [
  { h: 0.0,  r: 18,  g: 22,  b: 54,  a: 0.54, lamp: 1.00, star: 0.95 },
  { h: 4.5,  r: 22,  g: 26,  b: 60,  a: 0.50, lamp: 0.95, star: 0.80 },
  { h: 6.0,  r: 196, g: 112, b: 96,  a: 0.24, lamp: 0.55, star: 0.15 }, // Dawn rose-peach
  { h: 7.5,  r: 255, g: 214, b: 158, a: 0.07, lamp: 0.10, star: 0.00 }, // Morning warm glow
  { h: 10.0, r: 255, g: 248, b: 224, a: 0.00, lamp: 0.00, star: 0.00 }, // Crisp Day
  { h: 15.5, r: 255, g: 240, b: 206, a: 0.02, lamp: 0.00, star: 0.00 },
  { h: 17.5, r: 218, g: 118, b: 56,  a: 0.24, lamp: 0.45, star: 0.00 }, // Golden Dusk
  { h: 19.0, r: 120, g: 64,  b: 92,  a: 0.34, lamp: 0.82, star: 0.28 }, // Dusk -> Evening
  { h: 20.5, r: 30,  g: 36,  b: 76,  a: 0.44, lamp: 0.96, star: 0.65 }, // Evening twilight
  { h: 22.0, r: 18,  g: 22,  b: 54,  a: 0.54, lamp: 1.00, star: 0.95 }, // Starlight Night
  { h: 24.0, r: 18,  g: 22,  b: 54,  a: 0.54, lamp: 1.00, star: 0.95 },
];

function sampleDayNightLighting(townHour, weather, out) {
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
  const t = clamp((hr - a.h) / span, 0, 1);
  // Smoothstep for gentle phase transitions
  const s = t * t * (3 - 2 * t);

  let r = lerp(a.r, b.r, s);
  let g = lerp(a.g, b.g, s);
  let bl = lerp(a.b, b.b, s);
  let alpha = lerp(a.a, b.a, s);
  let lamp = lerp(a.lamp, b.lamp, s);
  let star = lerp(a.star, b.star, s);

  // Weather lighting tint modulation
  if (weather === "cloudy" || weather === "drizzle") {
    r = lerp(r, 70, 0.25);
    g = lerp(g, 84, 0.25);
    bl = lerp(bl, 114, 0.25);
    alpha = Math.min(0.62, alpha + 0.08);
    lamp = Math.min(1, lamp + 0.2);
    star *= 0.25;
  } else if (weather === "rain" || weather === "thunder") {
    r = lerp(r, 38, 0.42);
    g = lerp(g, 52, 0.42);
    bl = lerp(bl, 88, 0.42);
    alpha = Math.min(0.66, alpha + 0.16);
    lamp = Math.min(1, lamp + 0.45);
    star = 0;
  } else if (weather === "storm_fog") {
    r = lerp(r, 78, 0.5);
    g = lerp(g, 68, 0.5);
    bl = lerp(bl, 108, 0.5);
    alpha = Math.min(0.64, alpha + 0.22);
    lamp = Math.min(1, lamp + 0.55);
    star = 0;
  }

  out.r = Math.round(r);
  out.g = Math.round(g);
  out.b = Math.round(bl);
  out.alpha = alpha;
  out.lamp = lamp;
  out.star = star;
  return out;
}

// ============================================================================
// Built-in Fallback 40x26 Town Map Spec (used ONLY if deps.mapSpec not passed)
// ============================================================================

function createFallbackMapSpec() {
  const tileSize = 16;
  const cols = 40;
  const rows = 26;
  const total = cols * rows;
  const ground = new Array(total).fill("grass_1");
  const overlay = new Array(total).fill("");
  const water = new Array(total).fill("");
  const collision = new Array(total).fill(0);
  const moveCost = new Array(total).fill(1.8);
  const zoneGrid = new Array(total).fill(null);

  const idx = (tx, ty) => ty * cols + tx;
  const fillRect = (x0, y0, x1, y1, fn) => {
    for (let y = Math.max(0, y0); y <= Math.min(rows - 1, y1); y++) {
      for (let x = Math.max(0, x0); x <= Math.min(cols - 1, x1); x++) {
        fn(x, y, idx(x, y));
      }
    }
  };

  // Perimeter trees / border collision
  fillRect(0, 0, cols - 1, 0, (_, __, i) => { collision[i] = 1; moveCost[i] = 0; });
  fillRect(0, rows - 1, cols - 1, rows - 1, (_, __, i) => { collision[i] = 1; moveCost[i] = 0; });
  fillRect(0, 0, 0, rows - 1, (_, __, i) => { collision[i] = 1; moveCost[i] = 0; });
  fillRect(cols - 1, 0, cols - 1, rows - 1, (_, __, i) => { collision[i] = 1; moveCost[i] = 0; });

  // Main cobblestone avenues & central fountain plaza
  fillRect(3, 13, 36, 15, (_, __, i) => { ground[i] = "road_cobble"; moveCost[i] = 1.0; });
  fillRect(18, 4, 21, 22, (_, __, i) => { ground[i] = "road_cobble"; moveCost[i] = 1.0; });
  fillRect(15, 11, 24, 17, (_, __, i) => { ground[i] = "plaza_stone"; moveCost[i] = 1.0; zoneGrid[i] = "plaza"; });

  // Central fountain basin (solid 2x2)
  fillRect(19, 13, 20, 14, (_, __, i) => { water[i] = "water_fountain"; collision[i] = 1; moveCost[i] = 0; });

  // Outdoor cafe wood deck by Tavern
  fillRect(25, 10, 32, 12, (_, __, i) => { ground[i] = "wood_deck"; moveCost[i] = 1.4; zoneGrid[i] = "tavern"; });

  // Semantic zone regions
  fillRect(14, 7, 24, 10, (_, __, i) => { zoneGrid[i] = "guild_board"; });
  fillRect(25, 6, 35, 13, (_, __, i) => { zoneGrid[i] = "tavern"; });
  fillRect(4, 16, 14, 23, (_, __, i) => { zoneGrid[i] = "workshop"; });
  fillRect(4, 5, 13, 12, (_, __, i) => { zoneGrid[i] = "library"; });
  fillRect(31, 16, 37, 23, (_, __, i) => { zoneGrid[i] = "gate"; });
  fillRect(15, 18, 24, 23, (_, __, i) => { zoneGrid[i] = "altar"; });
  fillRect(25, 17, 30, 23, (_, __, i) => { zoneGrid[i] = "residence"; });
  fillRect(22, 11, 25, 12, (_, __, i) => { zoneGrid[i] = "trophy_shelf"; });

  const buildings = [
    { id: "b_guild", label: "织星公会大厅", zone: "guild_board", sprite: "guild_hall", tileX: 16, tileY: 3, tileW: 7, tileH: 5, footprint: { x: 16 * 16, y: 3 * 16, w: 7 * 16, h: 5 * 16 }, footY: 8 * 16, roofSplitY: 5.5 * 16, doorTile: { tx: 19, ty: 8 }, interactive: true, action: "open_board", lights: [{ x: 19.5 * 16, y: 7.2 * 16, radius: 52, color: PALETTE.glowWarm }] },
    { id: "b_tavern", label: "星辉酒馆", zone: "tavern", sprite: "tavern", tileX: 26, tileY: 4, tileW: 7, tileH: 5, footprint: { x: 26 * 16, y: 4 * 16, w: 7 * 16, h: 5 * 16 }, footY: 9 * 16, roofSplitY: 6.5 * 16, doorTile: { tx: 29, ty: 9 }, interactive: true, action: "open_tavern", lights: [{ x: 28 * 16, y: 8 * 16, radius: 60, color: PALETTE.glowWarm }, { x: 31 * 16, y: 8 * 16, radius: 54, color: PALETTE.glowAmber }] },
    { id: "b_library", label: "记忆图书馆", zone: "library", sprite: "library", tileX: 5, tileY: 4, tileW: 6, tileH: 5, footprint: { x: 5 * 16, y: 4 * 16, w: 6 * 16, h: 5 * 16 }, footY: 9 * 16, roofSplitY: 6.5 * 16, doorTile: { tx: 8, ty: 9 }, interactive: true, action: "open_library", lights: [{ x: 8 * 16, y: 7.5 * 16, radius: 48, color: PALETTE.glowWarm }] },
    { id: "b_workshop", label: "工坊街区", zone: "workshop", sprite: "workshop", tileX: 5, tileY: 17, tileW: 7, tileH: 5, footprint: { x: 5 * 16, y: 17 * 16, w: 7 * 16, h: 5 * 16 }, footY: 22 * 16, roofSplitY: 19.5 * 16, doorTile: { tx: 8, ty: 22 }, interactive: true, action: "open_workshop", lights: [{ x: 7.5 * 16, y: 20.5 * 16, radius: 56, color: PALETTE.crystalGlow }, { x: 10.5 * 16, y: 20.5 * 16, radius: 48, color: PALETTE.glowWarm }] },
    { id: "b_residence", label: "温馨民居", zone: "residence", sprite: "cottage", tileX: 25, tileY: 18, tileW: 5, tileH: 4, footprint: { x: 25 * 16, y: 18 * 16, w: 5 * 16, h: 4 * 16 }, footY: 22 * 16, roofSplitY: 20 * 16, doorTile: { tx: 27, ty: 22 }, interactive: true, action: "open_residence", lights: [{ x: 27.5 * 16, y: 21 * 16, radius: 44, color: PALETTE.glowWarm }] },
    { id: "b_gate", label: "远征飞艇港", zone: "gate", sprite: "airship_dock", tileX: 32, tileY: 17, tileW: 6, tileH: 5, footprint: { x: 32 * 16, y: 17 * 16, w: 6 * 16, h: 5 * 16 }, footY: 22 * 16, roofSplitY: 19.5 * 16, doorTile: { tx: 34, ty: 16 }, interactive: true, action: "open_gate", lights: [{ x: 35 * 16, y: 19 * 16, radius: 52, color: PALETTE.glowAmber }] },
    { id: "b_trophy", label: "镇史纪念架", zone: "trophy_shelf", sprite: "trophy_pavilion", tileX: 22, tileY: 9, tileW: 3, tileH: 2, footprint: { x: 22 * 16, y: 9 * 16, w: 3 * 16, h: 2 * 16 }, footY: 11 * 16, roofSplitY: 9.8 * 16, doorTile: { tx: 23, ty: 11 }, interactive: true, action: "open_trophies", lights: [{ x: 23.5 * 16, y: 10 * 16, radius: 42, color: PALETTE.glowWarm }] },
  ];

  // Mark building footprints solid (leaving doorRow walkable!)
  for (const b of buildings) {
    fillRect(b.tileX, b.tileY, b.tileX + b.tileW - 1, b.tileY + b.tileH - 2, (_, __, i) => {
      collision[i] = 1;
      moveCost[i] = 0;
    });
  }

  const slots = {
    board_host_1: { id: "board_host_1", zone: "guild_board", tx: 18, ty: 9, facing: "down", activityHint: "inspect_board" },
    board_watch_1: { id: "board_watch_1", zone: "guild_board", tx: 19, ty: 9, facing: "up", activityHint: "inspect_board" },
    board_watch_2: { id: "board_watch_2", zone: "guild_board", tx: 20, ty: 9, facing: "up", activityHint: "inspect_board" },
    board_watch_3: { id: "board_watch_3", zone: "guild_board", tx: 17, ty: 10, facing: "up", activityHint: "inspect_board" },
    board_watch_4: { id: "board_watch_4", zone: "guild_board", tx: 21, ty: 10, facing: "up", activityHint: "inspect_board" },
    tavern_bar_1: { id: "tavern_bar_1", zone: "tavern", tx: 29, ty: 10, facing: "down", activityHint: "sit_coffee" },
    tavern_seat_1: { id: "tavern_seat_1", zone: "tavern", tx: 26, ty: 11, facing: "right", activityHint: "sit_coffee", seatOffsetY: -2 },
    tavern_seat_2: { id: "tavern_seat_2", zone: "tavern", tx: 28, ty: 11, facing: "left", activityHint: "sit_coffee", seatOffsetY: -2 },
    tavern_seat_3: { id: "tavern_seat_3", zone: "tavern", tx: 30, ty: 11, facing: "right", activityHint: "sit_coffee", seatOffsetY: -2 },
    tavern_seat_4: { id: "tavern_seat_4", zone: "tavern", tx: 32, ty: 11, facing: "left", activityHint: "sit_coffee", seatOffsetY: -2 },
    tavern_indoor_1: { id: "tavern_indoor_1", zone: "tavern", tx: 29, ty: 9, facing: "down", activityHint: "sit_coffee", indoor: true, capacity: 4 },
    plaza_post_1: { id: "plaza_post_1", zone: "plaza", tx: 17, ty: 13, facing: "down", activityHint: "stroll" },
    plaza_bench_1: { id: "plaza_bench_1", zone: "plaza", tx: 16, ty: 12, facing: "down", activityHint: "nap", seatOffsetY: -2 },
    plaza_bench_2: { id: "plaza_bench_2", zone: "plaza", tx: 23, ty: 12, facing: "down", activityHint: "nap", seatOffsetY: -2 },
    plaza_fountain_1: { id: "plaza_fountain_1", zone: "plaza", tx: 18, ty: 15, facing: "up", activityHint: "idle" },
    plaza_fountain_2: { id: "plaza_fountain_2", zone: "plaza", tx: 21, ty: 15, facing: "up", activityHint: "idle" },
    plaza_center_1: { id: "plaza_center_1", zone: "plaza", tx: 19, ty: 16, facing: "down", activityHint: "alert_help" },
    plaza_center_2: { id: "plaza_center_2", zone: "plaza", tx: 20, ty: 16, facing: "down", activityHint: "cheer_deliver" },
    workshop_desk_1: { id: "workshop_desk_1", zone: "workshop", tx: 6, ty: 22, facing: "up", activityHint: "work_desk" },
    workshop_desk_2: { id: "workshop_desk_2", zone: "workshop", tx: 8, ty: 22, facing: "up", activityHint: "work_desk" },
    workshop_desk_3: { id: "workshop_desk_3", zone: "workshop", tx: 10, ty: 22, facing: "up", activityHint: "work_desk" },
    workshop_indoor_1: { id: "workshop_indoor_1", zone: "workshop", tx: 8, ty: 21, facing: "up", activityHint: "work_desk", indoor: true, capacity: 6 },
    library_read_1: { id: "library_read_1", zone: "library", tx: 7, ty: 10, facing: "up", activityHint: "read_memory" },
    library_read_2: { id: "library_read_2", zone: "library", tx: 9, ty: 10, facing: "up", activityHint: "read_memory" },
    library_indoor_1: { id: "library_indoor_1", zone: "library", tx: 8, ty: 9, facing: "up", activityHint: "read_memory", indoor: true, capacity: 4 },
    gate_dock_1: { id: "gate_dock_1", zone: "gate", tx: 33, ty: 16, facing: "right", activityHint: "carry_depart" },
    gate_dock_2: { id: "gate_dock_2", zone: "gate", tx: 35, ty: 16, facing: "right", activityHint: "carry_depart" },
    altar_1: { id: "altar_1", zone: "altar", tx: 19, ty: 20, facing: "down", activityHint: "idle" },
    altar_2: { id: "altar_2", zone: "altar", tx: 21, ty: 20, facing: "down", activityHint: "idle" },
    residence_home_1: { id: "residence_home_1", zone: "residence", tx: 27, ty: 22, facing: "down", activityHint: "sleeping_mode", indoor: true, capacity: 8 },
    residence_yard_1: { id: "residence_yard_1", zone: "residence", tx: 26, ty: 23, facing: "down", activityHint: "nap" },
    trophy_view_1: { id: "trophy_view_1", zone: "trophy_shelf", tx: 23, ty: 11, facing: "up", activityHint: "idle" },
  };

  const trophyPedestals = [];
  for (let i = 0; i < 8; i++) {
    trophyPedestals.push({
      slotIndex: i,
      x: 22 * 16 + 6 + (i % 4) * 11,
      y: 9 * 16 + 14 + Math.floor(i / 4) * 11,
    });
  }

  const lights = [
    { x: 16 * 16, y: 12 * 16, radius: 56, color: PALETTE.glowWarm, kind: "lamp" },
    { x: 24 * 16, y: 12 * 16, radius: 56, color: PALETTE.glowWarm, kind: "lamp" },
    { x: 16 * 16, y: 16 * 16, radius: 56, color: PALETTE.glowWarm, kind: "lamp" },
    { x: 24 * 16, y: 16 * 16, radius: 56, color: PALETTE.glowWarm, kind: "lamp" },
    { x: 20 * 16, y: 20.5 * 16, radius: 64, color: PALETTE.crystalGlow, kind: "altar", pulse: true },
  ];

  const props = [
    { id: "lamp_nw", sprite: "streetlamp", x: 16 * 16, y: 12 * 16, footY: 12 * 16 + 8 },
    { id: "lamp_ne", sprite: "streetlamp", x: 24 * 16, y: 12 * 16, footY: 12 * 16 + 8 },
    { id: "lamp_sw", sprite: "streetlamp", x: 16 * 16, y: 16 * 16, footY: 16 * 16 + 8 },
    { id: "lamp_se", sprite: "streetlamp", x: 24 * 16, y: 16 * 16, footY: 16 * 16 + 8 },
    { id: "tree_1", sprite: "sakura_tree", x: 13 * 16, y: 7 * 16, footY: 8 * 16 },
    { id: "tree_2", sprite: "oak_tree", x: 35 * 16, y: 7 * 16, footY: 8 * 16 },
    { id: "tree_3", sprite: "sakura_tree", x: 13 * 16, y: 20 * 16, footY: 21 * 16 },
    { id: "tree_4", sprite: "oak_tree", x: 3 * 16, y: 11 * 16, footY: 12 * 16 },
  ];

  return {
    tileSize,
    cols,
    rows,
    width: cols * tileSize,
    height: rows * tileSize,
    ground,
    overlay,
    water,
    collision,
    moveCost,
    zoneGrid,
    zones: {
      guild_board: { tx: 19, ty: 9, label: ZONE_LABELS.guild_board },
      tavern: { tx: 29, ty: 11, label: ZONE_LABELS.tavern },
      plaza: { tx: 19, ty: 14, label: ZONE_LABELS.plaza },
      workshop: { tx: 8, ty: 22, label: ZONE_LABELS.workshop },
      library: { tx: 8, ty: 10, label: ZONE_LABELS.library },
      gate: { tx: 34, ty: 16, label: ZONE_LABELS.gate },
      altar: { tx: 20, ty: 20, label: ZONE_LABELS.altar },
      residence: { tx: 27, ty: 22, label: ZONE_LABELS.residence },
      trophy_shelf: { tx: 23, ty: 10, label: ZONE_LABELS.trophy_shelf },
    },
    slots,
    buildings,
    props,
    trophyPedestals,
    lights,
    residentAnchors: {
      "resident:tavern_keeper": { zone: "tavern", slotId: "tavern_bar_1" },
      "resident:guild_maid": { zone: "guild_board", slotId: "board_host_1" },
      "resident:postman": { zone: "plaza", slotId: "plaza_post_1" },
    },
    defaultCamera: { x: 320, y: 208, scale: 2.0 },
    stripCamera: { x: 340, y: 192, scale: 1.45, bandHeight: 112 },
  };
}

// ============================================================================
// Crisp 16x16 Pixel Emote Icons (Zero System-Font Emoji Flakiness!)
// ============================================================================

function drawPixelEmoteIcon(ctx, emote, cx, cy, scale = 1, timeMs = 0) {
  const s = Math.max(1, Math.round(scale));
  const x0 = Math.round(cx - 6 * s);
  const y0 = Math.round(cy - 6 * s);
  const px = (gx, gy, gw, gh, col) => {
    ctx.fillStyle = col;
    ctx.fillRect(x0 + gx * s, y0 + gy * s, gw * s, gh * s);
  };

  switch (emote) {
    case "heart": {
      const pulse = Math.sin(timeMs * 0.009) > 0.35 ? -1 : 0;
      px(2, 2 + pulse, 3, 2, "#e6485c");
      px(7, 2 + pulse, 3, 2, "#e6485c");
      px(1, 3 + pulse, 10, 3, "#e6485c");
      px(2, 6 + pulse, 8, 2, "#e6485c");
      px(4, 8 + pulse, 4, 2, "#c93048");
      px(5, 10 + pulse, 2, 1, "#c93048");
      px(2, 3 + pulse, 2, 1, "#ffb8c6");
      break;
    }
    case "alert": {
      const blink = Math.floor(timeMs / 260) % 2 === 0;
      const col = blink ? "#e64848" : "#f0a341";
      px(5, 1, 2, 6, col);
      px(5, 9, 2, 2, col);
      px(4, 2, 1, 4, "#fff7e6");
      break;
    }
    case "question": {
      px(3, 1, 6, 2, "#476296");
      px(7, 3, 2, 2, "#476296");
      px(5, 5, 2, 2, "#476296");
      px(5, 9, 2, 2, "#476296");
      break;
    }
    case "idea": {
      px(4, 1, 4, 1, PALETTE.glowWarm);
      px(3, 2, 6, 4, PALETTE.glowWarm);
      px(4, 6, 4, 2, PALETTE.glowAmber);
      px(4, 8, 4, 2, PALETTE.stoneMid);
      px(5, 10, 2, 1, PALETTE.outline);
      px(4, 2, 2, 2, PALETTE.glowCore);
      break;
    }
    case "coffee": {
      const steamShift = Math.floor(timeMs / 350) % 2;
      px(3 + steamShift, 1, 1, 2, PALETTE.creamShade);
      px(7 - steamShift, 1, 1, 2, PALETTE.creamShade);
      px(2, 4, 7, 6, PALETTE.creamHi);
      px(3, 5, 5, 2, PALETTE.woodDark);
      px(9, 5, 2, 4, PALETTE.creamShade);
      px(2, 10, 7, 1, PALETTE.outline);
      break;
    }
    case "zzz": {
      const bob = Math.floor(timeMs / 400) % 2;
      px(2, 6 - bob, 4, 1, "#476296");
      px(4, 7 - bob, 1, 1, "#476296");
      px(3, 8 - bob, 1, 1, "#476296");
      px(2, 9 - bob, 4, 1, "#476296");
      px(6, 2 + bob, 5, 1, "#6e8cc2");
      px(9, 3 + bob, 1, 1, "#6e8cc2");
      px(8, 4 + bob, 1, 1, "#6e8cc2");
      px(6, 5 + bob, 5, 1, "#6e8cc2");
      break;
    }
    case "fire": {
      const flick = Math.floor(timeMs / 180) % 2;
      px(5, 1 + flick, 2, 2, PALETTE.glowAmber);
      px(4, 3, 4, 3, PALETTE.terracottaHi);
      px(3, 5, 6, 5, PALETTE.terracotta);
      px(4, 6, 4, 4, PALETTE.glowWarm);
      px(5, 8, 2, 2, PALETTE.glowCore);
      break;
    }
    case "sparkle": {
      px(5, 1, 2, 10, PALETTE.glowWarm);
      px(1, 5, 10, 2, PALETTE.glowWarm);
      px(4, 4, 4, 4, PALETTE.glowCore);
      break;
    }
    case "music": {
      px(5, 2, 5, 2, "#9a4c9e");
      px(5, 4, 1, 5, "#9a4c9e");
      px(9, 4, 1, 4, "#9a4c9e");
      px(3, 8, 3, 2, "#9a4c9e");
      px(7, 7, 3, 2, "#9a4c9e");
      break;
    }
    case "sweat": {
      px(5, 2, 2, 2, PALETTE.waterLight);
      px(4, 4, 4, 4, PALETTE.water);
      px(5, 8, 2, 2, PALETTE.waterMid);
      px(5, 4, 1, 2, PALETTE.waterHi);
      break;
    }
    default: {
      px(3, 5, 2, 2, PALETTE.outline);
      px(6, 5, 2, 2, PALETTE.outline);
      px(9, 5, 2, 2, PALETTE.outline);
      break;
    }
  }
}

// Crisp 9-slice warm pixel bubble in screen space
function drawPixelBubbleBox(ctx, x, y, w, h, opts = {}) {
  const {
    fill = PALETTE.creamHi,
    shade = PALETTE.creamShade,
    border = PALETTE.outline,
    tailX = null,
    style = "speech",
  } = opts;

  const rx = Math.round(x);
  const ry = Math.round(y);
  const rw = Math.round(w);
  const rh = Math.round(h);

  // Soft warm drop shadow (1px offset)
  ctx.fillStyle = "rgba(42, 29, 40, 0.22)";
  ctx.fillRect(rx + 2, ry + rh, rw - 2, 2);
  ctx.fillRect(rx + rw, ry + 2, 2, rh - 2);

  // Outer crisp pixel border (chamfered 1px corners)
  ctx.fillStyle = border;
  ctx.fillRect(rx + 2, ry, rw - 4, 2);
  ctx.fillRect(rx + 2, ry + rh - 2, rw - 4, 2);
  ctx.fillRect(rx, ry + 2, 2, rh - 4);
  ctx.fillRect(rx + rw - 2, ry + 2, 2, rh - 4);
  ctx.fillRect(rx + 1, ry + 1, 2, 2);
  ctx.fillRect(rx + rw - 3, ry + 1, 2, 2);
  ctx.fillRect(rx + 1, ry + rh - 3, 2, 2);
  ctx.fillRect(rx + rw - 3, ry + rh - 3, 2, 2);

  // Inner cream fill
  ctx.fillStyle = fill;
  ctx.fillRect(rx + 2, ry + 2, rw - 4, rh - 4);

  // Bottom warm inner bevel
  ctx.fillStyle = shade;
  ctx.fillRect(rx + 2, ry + rh - 4, rw - 4, 2);

  // Tail or thought-cloud dots
  if (tailX !== null) {
    const tx = Math.round(clamp(tailX, rx + 8, rx + rw - 10));
    if (style === "thought") {
      ctx.fillStyle = border;
      ctx.fillRect(tx - 2, ry + rh + 2, 5, 5);
      ctx.fillStyle = fill;
      ctx.fillRect(tx - 1, ry + rh + 3, 3, 3);
      ctx.fillStyle = border;
      ctx.fillRect(tx - 1, ry + rh + 9, 3, 3);
      ctx.fillStyle = fill;
      ctx.fillRect(tx, ry + rh + 10, 1, 1);
    } else {
      ctx.fillStyle = border;
      ctx.fillRect(tx - 4, ry + rh - 2, 8, 2);
      ctx.fillRect(tx - 3, ry + rh, 6, 2);
      ctx.fillRect(tx - 2, ry + rh + 2, 4, 2);
      ctx.fillRect(tx - 1, ry + rh + 4, 2, 2);
      ctx.fillStyle = fill;
      ctx.fillRect(tx - 3, ry + rh - 2, 6, 2);
      ctx.fillRect(tx - 2, ry + rh, 4, 2);
      ctx.fillRect(tx - 1, ry + rh + 2, 2, 2);
    }
  }
}

function wrapBubbleText(ctx, rawText, maxWidth, maxLines = 3) {
  const text = String(rawText || "").replace(/\s+/g, " ").trim();
  if (!text) return [];
  const lines = [];
  let cur = "";
  for (const ch of text) {
    const test = cur + ch;
    if (ctx.measureText(test).width > maxWidth && cur.length > 0) {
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
// Procedural Fallback Renderers (when atlasImage or chibi-renderer not injected yet)
// ============================================================================

function drawFallbackTile(ctx, tileName, tx, ty, ts) {
  const x = tx * ts;
  const y = ty * ts;
  const h = hash2D(tx, ty);

  if (tileName && (tileName.includes("road") || tileName.includes("cobble") || tileName.includes("plaza") || tileName.includes("stone"))) {
    ctx.fillStyle = tileName.includes("plaza") ? PALETTE.stoneHi : PALETTE.stone;
    ctx.fillRect(x, y, ts, ts);
    ctx.fillStyle = PALETTE.stoneMid;
    ctx.fillRect(x, y + ts - 1, ts, 1);
    ctx.fillRect(x + ((tx + ty) % 2 === 0 ? 7 : 3), y, 1, ts);
    if (h > 0.65) {
      ctx.fillStyle = PALETTE.creamHi;
      ctx.fillRect(x + 2, y + 2, 4, 2);
    }
    return;
  }
  if (tileName && (tileName.includes("wood") || tileName.includes("deck") || tileName.includes("plank"))) {
    ctx.fillStyle = PALETTE.wood;
    ctx.fillRect(x, y, ts, ts);
    ctx.fillStyle = PALETTE.woodHi;
    ctx.fillRect(x, y + 1, ts, 2);
    ctx.fillStyle = PALETTE.woodMid;
    ctx.fillRect(x, y + 7, ts, 1);
    ctx.fillRect(x, y + 15, ts, 1);
    return;
  }
  // Lush meadow grass with subtle pixel clover/wildflowers
  ctx.fillStyle = h > 0.72 ? PALETTE.grassHi : h < 0.25 ? PALETTE.grassMid : PALETTE.grass;
  ctx.fillRect(x, y, ts, ts);
  if (h > 0.82) {
    ctx.fillStyle = PALETTE.grassShade;
    ctx.fillRect(x + 3, y + 10, 2, 2);
    ctx.fillRect(x + 5, y + 9, 2, 2);
  } else if (h < 0.08) {
    ctx.fillStyle = PALETTE.creamHi;
    ctx.fillRect(x + 6, y + 5, 2, 2);
    ctx.fillStyle = PALETTE.glowWarm;
    ctx.fillRect(x + 7, y + 6, 1, 1);
  } else if (h > 0.44 && h < 0.49) {
    ctx.fillStyle = PALETTE.sakura;
    ctx.fillRect(x + 9, y + 11, 2, 2);
  }
}

/**
 * Resolve a building's full visual bounding rect in world pixels.
 * `shared/town-map.ts` stores `tileX, tileY, tileW, tileH` and `footprint` in tile units,
 * while synthetic/legacy test specs may provide pixel-space `footprint` directly without `tileX`.
 */
function getBuildingWorldRect(b, spr = null, ts = 16) {
  if (Number.isFinite(b.tileX) && Number.isFinite(b.tileY)) {
    const x = Math.round(b.tileX * ts);
    const y = Math.round(b.tileY * ts);
    const w = spr && Number.isFinite(spr.w) ? spr.w : Math.round((b.tileW || 5) * ts);
    const h = spr && Number.isFinite(spr.h) ? spr.h : Math.round((b.tileH || 4) * ts);
    return { x, y, w, h };
  }
  if (b.footprint) {
    return {
      x: Math.round(b.footprint.x),
      y: Math.round(b.footprint.y),
      w: Math.round(b.footprint.w),
      h: Math.round(b.footprint.h),
    };
  }
  return { x: 0, y: 0, w: spr?.w || 5 * ts, h: spr?.h || 4 * ts };
}

function drawFallbackBuilding(ctx, b, part, alpha = 1) {
  const fp = getBuildingWorldRect(b, null, 16);
  const splitY = Number.isFinite(b.roofSplitY)
    ? (b.roofSplitY > fp.y && b.roofSplitY < fp.y + fp.h ? b.roofSplitY : fp.y + clamp(b.roofSplitY, 0, fp.h))
    : fp.y + Math.round(fp.h * 0.52);
  const roofMain =
    b.zone === "workshop" ? PALETTE.workshop
      : b.zone === "library" ? PALETTE.library
        : b.zone === "residence" ? PALETTE.sage
          : b.zone === "gate" ? PALETTE.wood
            : PALETTE.terracotta;
  const roofHi =
    b.zone === "workshop" ? PALETTE.workshopHi
      : b.zone === "library" ? PALETTE.libraryHi
        : b.zone === "residence" ? PALETTE.sageHi
          : b.zone === "gate" ? PALETTE.woodHi
            : PALETTE.terracottaHi;

  ctx.save();
  ctx.globalAlpha *= alpha;

  if (part === "base" || part === "full") {
    const wallY = splitY;
    const wallH = Math.max(8, fp.y + fp.h - wallY);
    // Contact shadow
    ctx.fillStyle = "rgba(68, 46, 60, 0.25)";
    ctx.fillRect(fp.x - 2, fp.y + fp.h - 2, fp.w + 4, 5);
    // Wall body
    ctx.fillStyle = PALETTE.outline;
    ctx.fillRect(fp.x, wallY, fp.w, wallH);
    ctx.fillStyle = PALETTE.cream;
    ctx.fillRect(fp.x + 1, wallY + 1, fp.w - 2, wallH - 2);
    ctx.fillStyle = PALETTE.creamShade;
    ctx.fillRect(fp.x + 1, fp.y + fp.h - 5, fp.w - 2, 4);
    // Timber posts
    ctx.fillStyle = PALETTE.woodDark;
    ctx.fillRect(fp.x + 2, wallY + 1, 3, wallH - 2);
    ctx.fillRect(fp.x + fp.w - 5, wallY + 1, 3, wallH - 2);
    // Door
    const doorX = b.doorTile ? b.doorTile.tx * 16 + 2 : Math.round(fp.x + fp.w / 2 - 6);
    ctx.fillStyle = PALETTE.outline;
    ctx.fillRect(doorX - 1, fp.y + fp.h - 15, 14, 15);
    ctx.fillStyle = PALETTE.woodMid;
    ctx.fillRect(doorX, fp.y + fp.h - 14, 12, 13);
    ctx.fillStyle = PALETTE.glowWarm;
    ctx.fillRect(doorX + 9, fp.y + fp.h - 8, 2, 2);
    // Warm windows
    ctx.fillStyle = PALETTE.outline;
    ctx.fillRect(fp.x + 10, wallY + 5, 11, 10);
    ctx.fillStyle = PALETTE.glowWarm;
    ctx.fillRect(fp.x + 11, wallY + 6, 9, 8);
    if (fp.w > 64) {
      ctx.fillStyle = PALETTE.outline;
      ctx.fillRect(fp.x + fp.w - 21, wallY + 5, 11, 10);
      ctx.fillStyle = PALETTE.glowWarm;
      ctx.fillRect(fp.x + fp.w - 20, wallY + 6, 9, 8);
    }
  }

  if (part === "roof" || part === "full") {
    const roofH = Math.max(10, splitY - fp.y + 4);
    ctx.fillStyle = PALETTE.outline;
    ctx.fillRect(fp.x - 2, fp.y - 2, fp.w + 4, roofH + 2);
    ctx.fillStyle = roofMain;
    ctx.fillRect(fp.x - 1, fp.y - 1, fp.w + 2, roofH);
    ctx.fillStyle = roofHi;
    ctx.fillRect(fp.x, fp.y, fp.w, 6);
    // Shingle rows
    ctx.fillStyle = PALETTE.shadowWarm;
    for (let sy = fp.y + 8; sy < fp.y + roofH - 2; sy += 6) {
      ctx.fillRect(fp.x, sy, fp.w, 1);
    }
  }
  ctx.restore();
}

function drawFallbackProp(ctx, prop) {
  const x = Math.round(prop.x);
  const y = Math.round(prop.y);
  const name = String(prop.sprite || "");
  if (name.includes("lamp")) {
    ctx.fillStyle = PALETTE.outline;
    ctx.fillRect(x - 1, y - 14, 3, 18);
    ctx.fillStyle = PALETTE.glowWarm;
    ctx.fillRect(x - 2, y - 16, 5, 4);
    return;
  }
  if (name.includes("sakura") || name.includes("tree")) {
    const isSakura = name.includes("sakura");
    ctx.fillStyle = "rgba(68, 46, 60, 0.22)";
    ctx.fillRect(x - 10, y + 3, 20, 6);
    ctx.fillStyle = PALETTE.woodDark;
    ctx.fillRect(x - 3, y - 6, 6, 12);
    ctx.fillStyle = PALETTE.outline;
    ctx.fillRect(x - 12, y - 22, 24, 18);
    ctx.fillStyle = isSakura ? PALETTE.sakura : PALETTE.grassMid;
    ctx.fillRect(x - 11, y - 21, 22, 16);
    ctx.fillStyle = isSakura ? PALETTE.sakuraHi : PALETTE.grassHi;
    ctx.fillRect(x - 9, y - 20, 14, 7);
    return;
  }
  // Generic warm wooden prop
  ctx.fillStyle = PALETTE.outline;
  ctx.fillRect(x - 6, y - 6, 12, 10);
  ctx.fillStyle = PALETTE.wood;
  ctx.fillRect(x - 5, y - 5, 10, 8);
}

function drawFallbackTrophy(ctx, icon, x, y) {
  const rx = Math.round(x - 6);
  const ry = Math.round(y - 10);
  const col =
    icon === "bug_jar" ? PALETTE.grassHi
      : icon === "web_frame" ? PALETTE.crystalGlow
        : icon === "cat_plush" ? PALETTE.terracottaHi
          : icon === "firework_box" ? PALETTE.sakura
            : PALETTE.glowWarm;
  ctx.fillStyle = PALETTE.outline;
  ctx.fillRect(rx, ry, 12, 12);
  ctx.fillStyle = col;
  ctx.fillRect(rx + 1, ry + 1, 10, 8);
  ctx.fillStyle = PALETTE.woodDark;
  ctx.fillRect(rx + 2, ry + 9, 8, 2);
  ctx.fillStyle = PALETTE.glowCore;
  ctx.fillRect(rx + 2, ry + 2, 3, 2);
}

function drawFallbackSpriteSlot(ctx, sx, sy, hex, dir, state, timeMs) {
  ctx.clearRect(sx, sy, SPRITE_CELL, SPRITE_CELL);
  const bob = state === "walk" || state === "run" ? Math.round(Math.sin(timeMs * 0.015) * 2) : 0;
  const cx = sx + 32;
  const cy = sy + 40 + bob;
  // Warm plum-brown outline silhouette matching #17/#19
  ctx.fillStyle = PALETTE.outline;
  ctx.fillRect(cx - 10, cy - 18, 20, 16);
  ctx.fillRect(cx - 8, cy - 2, 16, 15);
  // Head
  ctx.fillStyle = "#ffd8b1";
  ctx.fillRect(cx - 8, cy - 16, 16, 12);
  // Hair
  ctx.fillStyle = "#4d332c";
  ctx.fillRect(cx - 9, cy - 17, 18, dir === "up" ? 12 : 5);
  // Eyes when not facing away
  if (dir !== "up") {
    ctx.fillStyle = PALETTE.outline;
    const ex = dir === "left" ? -3 : dir === "right" ? 3 : 0;
    ctx.fillRect(cx - 4 + ex, cy - 10, 2, 3);
    ctx.fillRect(cx + 2 + ex, cy - 10, 2, 3);
  }
  // Outfit
  ctx.fillStyle = hex || "#5b8def";
  ctx.fillRect(cx - 7, cy - 1, 14, 12);
  // Boots
  ctx.fillStyle = PALETTE.woodDark;
  const legOff = state === "walk" || state === "run" ? Math.round(Math.sin(timeMs * 0.015) * 3) : 0;
  ctx.fillRect(cx - 6, cy + 11 + legOff, 5, 5);
  ctx.fillRect(cx + 1, cy + 11 - legOff, 5, 5);
}

// ============================================================================
// Main Town Engine Factory
// ============================================================================

/**
 * Create the Pure Canvas 2D 6-Layer Pixel Town Engine.
 * Uses clean dependency injection so parallel modules (map, atlas, chibi sprite renderer,
 * locomotion engine, residents, backend snapshot/SSE) plug in with zero tight coupling.
 */
export function createTownEngine(canvas, deps = {}) {
  if (!canvas || typeof canvas.getContext !== "function") {
    throw new Error("createTownEngine requires a valid HTMLCanvasElement");
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Failed to acquire 2D rendering context");

  let mapSpec = deps.mapSpec || createFallbackMapSpec();
  let atlasImage = deps.atlasImage || null;
  let atlasData = deps.atlasData || null;
  let atlasLoaded = Boolean(atlasImage && (atlasImage.complete !== false) && (atlasImage.naturalWidth || atlasImage.width));
  let stripMode = Boolean(deps.stripMode);
  let residentMode = normalizeResidentMode(deps.residentMode, deps.showResidents);
  let showResidents = residentMode !== "off";
  let callbacks = deps.callbacks || {};

  const renderChibiSprite = typeof deps.renderChibiSprite === "function" ? deps.renderChibiSprite : null;
  const blitChibiToCanvas = typeof deps.blitChibiToCanvas === "function" ? deps.blitChibiToCanvas : null;
  const getLocomotionPose = typeof deps.getLocomotionPose === "function" ? deps.getLocomotionPose : null;
  const createPoseScratch = typeof deps.createPoseScratch === "function" ? deps.createPoseScratch : null;
  const blendLocomotionWithClip = typeof deps.blendLocomotionWithClip === "function" ? deps.blendLocomotionWithClip : null;
  const pickQuirkyClip = typeof deps.pickQuirkyClip === "function" ? deps.pickQuirkyClip : null;
  const resolveTownAvatar = typeof deps.resolveTownAvatar === "function" ? deps.resolveTownAvatar : null;
  const pickResidentLine = typeof deps.pickResidentLine === "function" ? deps.pickResidentLine : null;
  const residentDefs = Array.isArray(deps.residents) && deps.residents.length ? deps.residents : FALLBACK_RESIDENTS;

  let pathfinder = createTownPathfinder(mapSpec);
  let anchors = createAnchorReservationRegistry(mapSpec, pathfinder);

  // Offscreen canvases (L0 terrain, L3 quarter-res lighting, 512x448 shared sprite slot atlas)
  const terrainCanvas = document.createElement("canvas");
  const terrainCtx = terrainCanvas.getContext("2d");
  let terrainDirty = true;

  const lightCanvas = document.createElement("canvas");
  const lightCtx = lightCanvas.getContext("2d");

  const spriteAtlas = document.createElement("canvas");
  spriteAtlas.width = SPRITE_ATLAS_W;
  spriteAtlas.height = SPRITE_ATLAS_H;
  const spriteAtlasCtx = spriteAtlas.getContext("2d");
  let fallbackSpriteImgData = spriteAtlasCtx ? spriteAtlasCtx.createImageData(SPRITE_CELL, SPRITE_CELL) : null;

  // Shared pose scratch buffers (zero-GC hot loop)
  const poseScratch = createPoseScratch ? createPoseScratch() : {};
  const clipOutScratch = createPoseScratch ? createPoseScratch() : {};
  const lightingScratch = { r: 18, g: 22, b: 54, alpha: 0, lamp: 0, star: 0 };

  // Pre-allocated water tile cache
  let animatedWaterTiles = [];

  // World simulation state
  const townState = {
    groupId: "",
    groupName: "织星佣兵镇",
    townHour: 10.5,
    townDay: 1,
    dayPhase: "day",
    dayCycleMs: DAY_CYCLE_DEFAULT_MS,
    weather: "sparkle_sun",
    vividness: "vivid",
    activeEvent: null,
    unreadChronicle: false,
    lastClockTickMs: 0,
  };

  // Actors: Map<id, ActorRuntime>
  const actors = new Map();
  const pinnedIds = new Set(Array.isArray(deps.pinnedIds) ? deps.pinnedIds : []);
  let trophies = [];
  let selectedNpcId = null;
  let focusedNpcId = null;
  let hoveredHit = null; // { kind, id, data }
  let dragAssignGuide = null; // { fromX, fromY, toX, toY, label?, employeeId? }

  // Active timed bubbles & scripts
  const bubblesByActor = new Map(); // actorId -> BubbleRuntime
  const activeScripts = []; // Active encounter/board reaction timers
  const edgePointerHits = []; // Screen-space hit boxes for clickable off-screen [!] pointers
  const buildingRoofAlphas = new Map(); // buildingId -> float [0.25..1.0]

  // Sprite slot LRU allocator (56 slots in 512x448)
  const slotOwner = new Array(SPRITE_MAX_SLOTS).fill(null); // actorId | null
  const slotLastUsed = new Float64Array(SPRITE_MAX_SLOTS);
  const slotLastKey = new Array(SPRITE_MAX_SLOTS).fill("");
  const slotLastRasterMs = new Float64Array(SPRITE_MAX_SLOTS);

  // Zero-GC Y-sort queue for L2
  const renderQueue = [];
  let renderQueueLen = 0;

  // Zero-GC particle & ripple pools for L4/L1
  const particles = new Float32Array(MAX_PARTICLES * PARTICLE_STRIDE);
  let particleCursor = 0;
  const ripples = new Float32Array(MAX_RIPPLES * RIPPLE_STRIDE);
  let rippleCursor = 0;
  let lightningFlash = 0;
  let nextLightningAt = 0;
  let fireworksUntil = 0;
  let nextFireworkAt = 0;

  // Screen/DPR sizing & RAF loop state
  let dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
  let canvasCssW = 0;
  let canvasCssH = 0;
  let rafId = 0;
  let running = false;
  let destroyed = false;
  let paused = false;
  let lastFrameMs = 0;
  let reducedMotion = prefersReducedMotion();
  let viewportDebounceTimer = 0;
  let lastViewportSummaryKey = "";
  let stripUserInteractedAt = 0;

  // Reusable bubble layout boxes (L5 greedy anti-overlap)
  const placedBubbleRects = [];

  // ============================================================================
  // Camera Setup (reusing use-map-camera.js with elastic world bounds & DPR snap)
  // ============================================================================

  const camera = createMapCamera({
    minScale: stripMode ? 0.9 : 0.85,
    maxScale: stripMode ? 2.4 : 4.5,
    flyMinScale: 1.0,
    flyMaxScale: 4.0,
    wheelMode: "smooth",
    wheelCommitDelay: 120,
    inertiaPointers: "all",
    snapToDevicePixel: true,
    elasticGive: 64,
    isActive: () => !destroyed && !paused,
    getWorldBounds: () => {
      if (stripMode) {
        const sc = mapSpec.stripCamera || { y: mapSpec.height * 0.46, bandHeight: 112 };
        const halfH = (sc.bandHeight || 112) * 0.5;
        return {
          minX: 0,
          maxX: mapSpec.width,
          minY: Math.max(0, sc.y - halfH),
          maxY: Math.min(mapSpec.height, sc.y + halfH),
          padX: 12,
          padY: 4,
        };
      }
      return { width: mapSpec.width, height: mapSpec.height, padX: 28, padY: 28 };
    },
    onGesture: () => {
      stripUserInteractedAt = performance.now();
    },
    onCommit: () => {
      scheduleViewportSummary();
    },
    onGestureStart: () => {
      stripUserInteractedAt = performance.now();
    },
  });
  const cam = camera.cam;

  // ============================================================================
  // Atlas & Map Geometry Helpers
  // ============================================================================

  function rebuildAnimatedWaterList() {
    animatedWaterTiles = [];
    const { cols, rows, tileSize } = mapSpec;
    const wArr = mapSpec.water || [];
    const gArr = mapSpec.ground || [];
    const animKeys = atlasData?.animatedTiles || null;
    const total = cols * rows;
    for (let i = 0; i < total; i++) {
      const wName = wArr[i];
      const gName = gArr[i];
      const name = wName || (animKeys && gName && animKeys[gName] ? gName : "");
      if (!name) continue;
      const tx = i % cols;
      const ty = (i / cols) | 0;
      animatedWaterTiles.push({
        tx,
        ty,
        x: tx * tileSize,
        y: ty * tileSize,
        name,
      });
    }
  }

  function resizeOffscreenBuffers() {
    const w = Math.max(64, mapSpec.width || (mapSpec.cols * mapSpec.tileSize));
    const h = Math.max(64, mapSpec.height || (mapSpec.rows * mapSpec.tileSize));
    if (terrainCanvas.width !== w || terrainCanvas.height !== h) {
      terrainCanvas.width = w;
      terrainCanvas.height = h;
    }
    const lw = Math.max(32, Math.ceil(w / 4));
    const lh = Math.max(32, Math.ceil(h / 4));
    if (lightCanvas.width !== lw || lightCanvas.height !== lh) {
      lightCanvas.width = lw;
      lightCanvas.height = lh;
    }
    terrainDirty = true;
  }

  function rebuildTerrainCache() {
    if (!terrainCtx) return;
    const { cols, rows, tileSize, ground = [], overlay = [] } = mapSpec;
    const w = terrainCanvas.width;
    const h = terrainCanvas.height;
    terrainCtx.imageSmoothingEnabled = false;
    terrainCtx.fillStyle = PALETTE.grass;
    terrainCtx.fillRect(0, 0, w, h);

    const tileRects = atlasLoaded && atlasData?.tiles ? atlasData.tiles : null;

    for (let ty = 0; ty < rows; ty++) {
      for (let tx = 0; tx < cols; tx++) {
        const i = ty * cols + tx;
        const gName = ground[i];
        const dx = tx * tileSize;
        const dy = ty * tileSize;

        if (tileRects && gName && tileRects[gName]) {
          const r = tileRects[gName];
          terrainCtx.drawImage(atlasImage, r.x, r.y, r.w, r.h, dx, dy, tileSize, tileSize);
        } else {
          drawFallbackTile(terrainCtx, gName, tx, ty, tileSize);
        }

        const oName = overlay[i];
        if (oName && tileRects && tileRects[oName]) {
          const r = tileRects[oName];
          terrainCtx.drawImage(atlasImage, r.x, r.y, r.w, r.h, dx, dy, tileSize, tileSize);
        }
      }
    }
    terrainDirty = false;
  }

  function loadAtlasFromUrl(url) {
    if (!url || typeof Image === "undefined") return;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (destroyed) return;
      atlasImage = img;
      atlasLoaded = true;
      terrainDirty = true;
    };
    img.src = url;
  }

  function setAtlas(img, data) {
    if (data) {
      atlasData = data;
      rebuildAnimatedWaterList();
    }
    if (img) {
      atlasImage = img;
      if (img.complete !== false && (img.naturalWidth || img.width)) {
        atlasLoaded = true;
        terrainDirty = true;
      } else if (typeof img.addEventListener === "function") {
        atlasLoaded = false;
        img.addEventListener("load", () => {
          if (destroyed) return;
          atlasLoaded = true;
          terrainDirty = true;
        }, { once: true });
      }
    } else if (data?.image && !atlasImage) {
      loadAtlasFromUrl(data.image);
    }
    terrainDirty = true;
  }

  if (atlasImage && !atlasLoaded && typeof atlasImage.addEventListener === "function") {
    atlasImage.addEventListener("load", () => {
      if (destroyed) return;
      atlasLoaded = true;
      terrainDirty = true;
    }, { once: true });
  } else if (!atlasImage && (deps.atlasUrl || atlasData?.image)) {
    loadAtlasFromUrl(deps.atlasUrl || atlasData.image);
  }

  // ============================================================================
  // Sprite Slot Atlas (512x448) Allocation & Tiered Rasterization
  // ============================================================================

  function acquireSpriteSlot(actorId, nowMs) {
    const actor = actors.get(actorId);
    if (actor && actor.slotIdx >= 0 && slotOwner[actor.slotIdx] === actorId) {
      slotLastUsed[actor.slotIdx] = nowMs;
      return actor.slotIdx;
    }
    // Find empty slot or oldest LRU slot
    let bestIdx = -1;
    let oldestTime = Infinity;
    for (let i = 0; i < SPRITE_MAX_SLOTS; i++) {
      if (!slotOwner[i]) {
        bestIdx = i;
        break;
      }
      if (slotLastUsed[i] < oldestTime) {
        oldestTime = slotLastUsed[i];
        bestIdx = i;
      }
    }
    if (bestIdx < 0) bestIdx = 0;
    const prevOwner = slotOwner[bestIdx];
    if (prevOwner && prevOwner !== actorId) {
      const prevActor = actors.get(prevOwner);
      if (prevActor && prevActor.slotIdx === bestIdx) prevActor.slotIdx = -1;
    }
    slotOwner[bestIdx] = actorId;
    slotLastUsed[bestIdx] = nowMs;
    slotLastKey[bestIdx] = "";
    slotLastRasterMs[bestIdx] = 0;
    if (actor) actor.slotIdx = bestIdx;
    return bestIdx;
  }

  function releaseSpriteSlot(actor) {
    if (!actor || actor.slotIdx < 0) return;
    if (slotOwner[actor.slotIdx] === actor.id) {
      slotOwner[actor.slotIdx] = null;
      slotLastKey[actor.slotIdx] = "";
    }
    actor.slotIdx = -1;
  }

  function getActorRefreshIntervalMs(actor) {
    if (
      actor.id === selectedNpcId ||
      actor.id === focusedNpcId ||
      (hoveredHit && hoveredHit.id === actor.id) ||
      actor.activity === "alert_help" ||
      actor.activity === "cheer_deliver" ||
      actor.activity === "talking_to_player" ||
      actor.urgent
    ) {
      return 42; // 24fps focused / urgent
    }
    if (
      actor.moving ||
      actor.activity === "walk" ||
      actor.activity === "run" ||
      actor.activity === "carry_depart" ||
      actor.activity === "chat_pair" ||
      actor.activity === "work_desk" ||
      actor.activeClip
    ) {
      return 72; // ~14fps active walk/work
    }
    return 166; // 6fps idle/rest
  }

  function ensureActorSpriteUpToDate(actor, nowMs) {
    if (!spriteAtlasCtx) return -1;
    const slotIdx = acquireSpriteSlot(actor.id, nowMs);
    const sx = (slotIdx & (SPRITE_COLS - 1)) << 6;
    const sy = (slotIdx >> 3) << 6;
    const interval = getActorRefreshIntervalMs(actor);
    const effectiveState = actor.moving
      ? (actor.running ? "run" : "walk")
      : (actor.activity || "idle");
    const indoor = Boolean(actor.reservation?.indoor);
    const umbrella = !indoor && isRainyWeather(townState.weather) && effectiveState !== "sleeping_mode";
    const speaking = Boolean(bubblesByActor.has(actor.id));
    const sit = effectiveState === "sit_coffee" || (effectiveState === "nap" && Boolean(actor.reservation?.seatOffsetY));
    const qFrame = Math.floor((nowMs + actor.phaseOffset) / interval);

    const cacheKey = `${actor.roleId}|${actor.hex}|${effectiveState}|${actor.dir}|${qFrame}|${umbrella ? 1 : 0}|${sit ? 1 : 0}|${speaking ? 1 : 0}|${actor.urgent ? 1 : 0}|${actor.activeClip ? 1 : 0}`;
    if (slotLastKey[slotIdx] === cacheKey) return slotIdx;
    if (nowMs - slotLastRasterMs[slotIdx] < interval * 0.75 && slotLastKey[slotIdx] !== "") {
      return slotIdx;
    }

    slotLastKey[slotIdx] = cacheKey;
    slotLastRasterMs[slotIdx] = nowMs;

    if (renderChibiSprite) {
      let pose = null;
      if (getLocomotionPose) {
        pose = getLocomotionPose(effectiveState, actor.dir, qFrame * interval, actor.roleId, {
          out: poseScratch,
          seed: actor.seed,
          weather: townState.weather,
          indoor,
          umbrella,
          sit: sit ? 1 : 0,
          speaking,
          mood: actor.moodWeather,
          urgent: actor.urgent,
          heldProp: actor.heldProp || null,
          facingPlayer: actor.activity === "talking_to_player",
          phaseOffset: actor.phaseOffset,
        });
        // Optional quirky profession clip blend on idle/celebrate
        if (actor.activeClip && blendLocomotionWithClip) {
          const clipElapsed = nowMs - actor.activeClipStartMs;
          const dur = actor.activeClip.durationMs || 2600;
          if (clipElapsed >= dur) {
            actor.activeClip = null;
          } else {
            const fadeIn = clamp(clipElapsed / 240, 0, 1);
            const fadeOut = clamp((dur - clipElapsed) / 260, 0, 1);
            const weight = Math.min(fadeIn, fadeOut);
            pose = blendLocomotionWithClip(pose, actor.activeClip, clipElapsed, weight, nowMs * 0.001, clipOutScratch);
          }
        }
      }
      const spriteObj = actor.spriteObj || actor.roleId;
      const rgba = renderChibiSprite(spriteObj, actor.hex, pose, {
        includeBg: false,
        includeShadow: false,
        style: "town",
      });
      if (rgba) {
        if (blitChibiToCanvas) {
          blitChibiToCanvas(rgba, spriteAtlasCtx, sx, sy, SPRITE_CELL, SPRITE_CELL, { clear: true });
        } else if (fallbackSpriteImgData) {
          if (rgba instanceof Uint8ClampedArray) {
            fallbackSpriteImgData.data.set(rgba);
          } else if (rgba instanceof Uint32Array) {
            new Uint32Array(fallbackSpriteImgData.data.buffer).set(rgba);
          }
          spriteAtlasCtx.putImageData(fallbackSpriteImgData, sx, sy);
        }
        return slotIdx;
      }
    }

    drawFallbackSpriteSlot(spriteAtlasCtx, sx, sy, actor.hex, actor.dir, effectiveState, qFrame * interval);
    return slotIdx;
  }

  // ============================================================================
  // Actor Creation, Pathing & Semantic Sync
  // ============================================================================

  function resolveAvatarInfo(avatar, id, customDef = null) {
    if (resolveTownAvatar) {
      const info = resolveTownAvatar(avatar, id);
      if (info) {
        return {
          roleId: info.role || customDef?.role || "coder",
          hex: info.hex || customDef?.hex || "#4c8dff",
          spriteObj: info.sprite || customDef || null,
        };
      }
    }
    const paletteFallback = ["#4c8dff", "#e87a58", "#6ba8a2", "#9a5be0", "#d4732f", "#5e9941", "#d682a0"];
    const h = hashStr(id);
    return {
      roleId: customDef?.role || "coder",
      hex: customDef?.hex || paletteFallback[h % paletteFallback.length],
      spriteObj: customDef || null,
    };
  }

  function createOrUpdateActor(id, data, kind = "employee", nowMs = performance.now()) {
    let actor = actors.get(id);
    const isNew = !actor;
    const avatarInfo = resolveAvatarInfo(data.avatar, id, kind === "resident" ? data : null);

    if (!actor) {
      const seed = hashStr(id);
      const startZone = data.zone || data.homeZone || "plaza";
      const rec = anchors.reserve(id, {
        zone: startZone,
        preferredSlotId: data.slotId || data.homeSlotId || null,
        activity: data.activity || data.defaultActivity || "idle",
        allowResidentSlot: kind === "resident",
      });

      actor = {
        id,
        kind,
        name: data.name || id,
        title: data.title || "",
        avatar: data.avatar || "",
        ownerId: data.ownerId || "",
        mine: Boolean(data.mine),
        roleId: avatarInfo.roleId,
        hex: avatarInfo.hex,
        spriteObj: avatarInfo.spriteObj,
        heldProp: data.heldProp || null,
        residentDef: kind === "resident" ? data : null,
        seed,
        phaseOffset: (seed % 1000) * 1.7,
        zone: rec.zone,
        slotId: rec.slotId,
        reservation: rec,
        activity: data.activity || data.defaultActivity || "idle",
        priority: data.priority || "autonomous",
        stateVersion: Number(data.stateVersion) || 0,
        sleeping: Boolean(data.sleeping),
        moodWeather: data.moodWeather || "sun",
        task: data.task || null,
        companionId: data.companionId || null,
        urgent: isRealTaskUrgent(data),
        // Smooth world position
        x: rec.x,
        y: rec.y,
        dir: rec.facing || data.idleFacing || "down",
        path: [],
        pathIdx: 0,
        moving: false,
        running: false,
        yieldUntilMs: 0,
        // Animation / quirky clips / resident timer
        slotIdx: -1,
        activeClip: null,
        activeClipStartMs: 0,
        nextQuirkyAt: nowMs + 14000 + (seed % 18000),
        nextResidentActionAt: nowMs + 5000 + (seed % 7000),
        nextResidentBubbleAt: nowMs + 7000 + (seed % 10000),
        patrolIdx: 0,
        hiddenIndoors: false,
      };
      actors.set(id, actor);
      return actor;
    }

    // Update existing actor metadata
    actor.name = data.name || actor.name;
    actor.title = data.title ?? actor.title;
    if (data.avatar && data.avatar !== actor.avatar) {
      actor.avatar = data.avatar;
      const nextAv = resolveAvatarInfo(data.avatar, id, actor.residentDef);
      actor.roleId = nextAv.roleId;
      actor.hex = nextAv.hex;
      actor.spriteObj = nextAv.spriteObj;
    }
    if (data.ownerId !== undefined) actor.ownerId = data.ownerId;
    if (data.mine !== undefined) actor.mine = Boolean(data.mine);
    if (data.sleeping !== undefined) actor.sleeping = Boolean(data.sleeping);
    if (data.moodWeather !== undefined) actor.moodWeather = data.moodWeather;
    if (data.task !== undefined) actor.task = data.task;
    if (data.companionId !== undefined) actor.companionId = data.companionId;
    if (Number.isFinite(data.stateVersion)) actor.stateVersion = Math.max(actor.stateVersion, data.stateVersion);

    const nextActivity = data.activity || actor.activity;
    const nextZone = data.zone || actor.zone;
    const nextSlotId = data.slotId || null;
    actor.priority = data.priority || actor.priority;
    actor.urgent = isRealTaskUrgent({ ...data, activity: nextActivity, priority: actor.priority }, actor.task, actor.priority);

    const needsMove =
      !isNew &&
      (nextZone !== actor.zone ||
        (nextSlotId && nextSlotId !== actor.slotId) ||
        (nextActivity === "sleeping_mode" && !actor.reservation?.indoor) ||
        (nextActivity !== actor.activity && (nextActivity === "alert_help" || nextActivity === "carry_depart")));

    actor.activity = nextActivity;
    if (needsMove) {
      commandActorToZone(actor, nextZone, {
        preferredSlotId: nextSlotId,
        activity: nextActivity,
        run: actor.urgent || nextActivity === "carry_depart" || nextActivity === "alert_help",
      });
    }
    return actor;
  }

  function commandActorToZone(actor, zone, opts = {}) {
    if (!actor) return;
    const curTile = pathfinder.worldToTile(actor.x, actor.y);
    const rec = anchors.reserve(actor.id, {
      zone,
      preferredSlotId: opts.preferredSlotId || null,
      activity: opts.activity || actor.activity,
      preferIndoor: opts.preferIndoor ?? (opts.activity === "sleeping_mode"),
      preferOutdoor: opts.preferOutdoor ?? false,
      allowResidentSlot: actor.kind === "resident",
      nearTx: curTile.tx,
      nearTy: curTile.ty,
    });
    actor.zone = rec.zone;
    actor.slotId = rec.slotId;
    actor.reservation = rec;
    actor.running = Boolean(opts.run);

    const dist = Math.hypot(rec.x - actor.x, rec.y - actor.y);
    if (dist < 2.5) {
      actor.x = rec.x;
      actor.y = rec.y;
      actor.path.length = 0;
      actor.pathIdx = 0;
      actor.moving = false;
      actor.dir = rec.facing || actor.dir;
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
    if (!actor || !rec) return;
    actor.zone = rec.zone;
    actor.slotId = rec.slotId;
    actor.reservation = rec;
    actor.running = run;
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
    // Smart Auto-Residents: <3 real citizens -> show all 3 residents; >=3 -> only Tavern Keeper 老麦 quietly tending bar
    if (realCitizenCount < 3) return true;
    return def.id === "resident:tavern_keeper";
  }

  function syncResidents(nowMs = performance.now()) {
    const realCitizenCount = countRealCitizens();
    for (const def of residentDefs) {
      if (shouldShowResidentDef(def, realCitizenCount)) {
        createOrUpdateActor(def.id, {
          ...def,
          zone: def.homeZone,
          slotId: def.homeSlotId,
          activity: def.defaultActivity || "idle",
        }, "resident", nowMs);
      } else {
        const existing = actors.get(def.id);
        if (existing) {
          anchors.release(def.id);
          releaseSpriteSlot(existing);
          bubblesByActor.delete(def.id);
          actors.delete(def.id);
        }
      }
    }
  }

  // ============================================================================
  // Bubble, Encounter Script & Board Reaction Players
  // ============================================================================

  function pushBubble(bubble, nowMs = performance.now()) {
    if (!bubble || !bubble.actorId) return;
    const actor = actors.get(bubble.actorId);
    if (!actor) return;
    // Optimistic stateVersion guard: skip stale bubble if actor moved to higher version
    if (Number.isFinite(bubble.stateVersion) && bubble.stateVersion < actor.stateVersion) {
      return;
    }
    const duration = clamp(Number(bubble.durationMs) || 4600, 1200, 14000);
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
    const nowMs = performance.now();
    const participants = (script.participantIds || []).filter((id) => actors.has(id));
    if (participants.length === 0) return;

    // Optimistic stateVersion & busy preemption guard
    const versions = script.stateVersions || {};
    for (const pid of participants) {
      const a = actors.get(pid);
      if (!a) continue;
      if (a.activity === "talking_to_player" || a.sleeping || a.urgent) return;
      if (Number.isFinite(versions[pid]) && versions[pid] < a.stateVersion) return;
    }

    // Reserve facing pair for the first 2 participants so they walk together & face each other
    if (participants.length >= 2) {
      const a0 = actors.get(participants[0]);
      const a1 = actors.get(participants[1]);
      const [rec0, rec1] = anchors.reservePair(a0.id, a1.id, script.zone || a0.zone || "plaza");
      a0.activity = "chat_pair";
      a1.activity = "chat_pair";
      commandActorToReservation(a0, rec0, false);
      commandActorToReservation(a1, rec1, false);
    }

    // Schedule each dialogue turn sequentially
    let accDelay = 350;
    const timers = [];
    for (let i = 0; i < script.lines.length; i++) {
      const line = script.lines[i];
      accDelay += Math.max(0, Number(line.delayMs) || (i === 0 ? 300 : 2600));
      const tid = setTimeout(() => {
        if (destroyed) return;
        const speaker = actors.get(line.speakerId);
        if (!speaker || speaker.sleeping || speaker.activity === "talking_to_player") return;
        pushBubble({
          actorId: line.speakerId,
          style: "speech",
          text: line.text,
          emote: line.emote || null,
          durationMs: 3600,
          priority: 4,
        });
      }, accDelay);
      timers.push(tid);
    }
    activeScripts.push({ id: script.id || `enc:${nowMs}`, timers });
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
        // 0ms immediate emote pop + step toward notice board watch slots!
        actor.activity = "inspect_board";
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
          if (item.picked) {
            a.activity = "carry_depart";
            commandActorToZone(a, item.zone || "workshop", { activity: "work_desk", run: true });
            triggerConfetti(a.x, a.y - 14, 14);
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

  // ============================================================================
  // Snapshot & SSE Event Application (100% aligned with town-backend-dev #18)
  // ============================================================================

  function applySnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return;
    const nowMs = performance.now();

    if (snapshot.groupId) townState.groupId = snapshot.groupId;
    if (snapshot.groupName) townState.groupName = snapshot.groupName;

    if (snapshot.town) {
      const t = snapshot.town;
      if (Number.isFinite(t.townHour)) townState.townHour = t.townHour;
      if (Number.isFinite(t.townDay)) townState.townDay = t.townDay;
      if (t.dayPhase) townState.dayPhase = t.dayPhase;
      else townState.dayPhase = dayPhaseFromHour(townState.townHour);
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
      if (t.activeEvent?.kind === "harvest_fireworks" || t.activeEvent?.id?.includes("firework")) {
        triggerFireworks();
      }
    }

    if (typeof snapshot.unreadChronicle === "boolean") {
      townState.unreadChronicle = snapshot.unreadChronicle;
    }

    if (Array.isArray(snapshot.trophies)) {
      trophies = snapshot.trophies.slice();
    }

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
          triggerConfetti(actor.x, actor.y - 16, 18);
        }
      }
      // Remove departed group NPCs
      for (const [id, actor] of actors.entries()) {
        if (actor.kind === "employee" && !seen.has(id)) {
          anchors.release(id);
          releaseSpriteSlot(actor);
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
    const nowMs = performance.now();

    if (data.groupId && townState.groupId && data.groupId !== townState.groupId) {
      return;
    }

    switch (type) {
      case "npc_intent": {
        if (Number.isFinite(data.townHour)) townState.townHour = data.townHour;
        if (Number.isFinite(data.townDay)) townState.townDay = data.townDay;
        if (data.dayPhase) townState.dayPhase = data.dayPhase;
        if (data.weather) townState.weather = data.weather;
        townState.lastClockTickMs = nowMs;
        const intents = Array.isArray(data.intents) ? data.intents : [];
        for (const intent of intents) {
          if (!intent?.employeeId) continue;
          const prev = actors.get(intent.employeeId);
          if (prev && Number.isFinite(intent.stateVersion) && intent.stateVersion < prev.stateVersion) {
            continue;
          }
          const wasDeliver = prev?.activity === "cheer_deliver";
          const actor = createOrUpdateActor(intent.employeeId, intent, "employee", nowMs);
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
        if (data.weather) townState.weather = data.weather;
        if (Number.isFinite(data.townHour)) townState.townHour = data.townHour;
        if (Number.isFinite(data.townDay)) townState.townDay = data.townDay;
        if (data.dayPhase) townState.dayPhase = data.dayPhase;
        const ev = data.event;
        if (ev && (ev.kind === "harvest_fireworks" || ev.kind === "fireworks" || String(ev.title || "").includes("烟花"))) {
          triggerFireworks(12000);
        }
        break;
      }
      case "town_chronicle": {
        townState.unreadChronicle = true;
        const postman = actors.get("resident:postman");
        if (postman) {
          commandActorToZone(postman, "plaza", { activity: "stroll", run: true });
          const text = pickResidentLine
            ? pickResidentLine("resident:postman", "morning_paper", { townHour: townState.townHour, weather: townState.weather })
            : "号外号外！新一期《织星镇晨报》送达！";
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
          const ped = getTrophyPedestalPos(trophy.slotIndex ?? trophies.length - 1);
          if (ped) triggerConfetti(ped.x, ped.y - 8, 24);
        }
        break;
      }
      case "town_side_quest": {
        const q = data.quest || data;
        if (q?.status === "completed") {
          const center = anchors.getZoneCenterTile("plaza");
          const wp = pathfinder.tileToWorld(center.tx, center.ty);
          triggerConfetti(wp.x, wp.y - 16, 26);
        }
        break;
      }
      case "employee_changed": {
        const empId = data.employeeId || data.id;
        const existing = empId ? actors.get(empId) : null;
        if (existing) {
          if (typeof data.sleeping === "boolean") existing.sleeping = data.sleeping;
          if (typeof data.attention === "number") existing.urgent = data.attention > 0;
        }
        break;
      }
      default:
        break;
    }
  }

  // ============================================================================
  // Zero-GC Particles (L4) & Rain Ripples (L1)
  // ============================================================================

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

  function spawnRipple(x, y, maxAge = 0.65) {
    const base = rippleCursor * RIPPLE_STRIDE;
    rippleCursor = (rippleCursor + 1) % MAX_RIPPLES;
    ripples[base] = x;
    ripples[base + 1] = y;
    ripples[base + 2] = 0;
    ripples[base + 3] = maxAge;
  }

  // Particle color codes (packed integer tags to avoid strings in Float32Array)
  const PK_SUN = 1;
  const PK_SAKURA = 2;
  const PK_LEAF = 3;
  const PK_RAIN = 4;
  const PK_FOG = 5;
  const PK_CONFETTI_0 = 10; // 10..15 multi-color confetti & firework sparks

  const CONFETTI_COLORS = [
    PALETTE.glowWarm,
    PALETTE.terracottaHi,
    PALETTE.crystalGlow,
    PALETTE.sakura,
    PALETTE.grassHi,
    PALETTE.creamHi,
  ];

  function triggerConfetti(wx, wy, count = 20) {
    if (reducedMotion) count = Math.min(8, count);
    for (let i = 0; i < count; i++) {
      const ang = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.4;
      const spd = 22 + Math.random() * 48;
      spawnParticle(
        wx,
        wy,
        Math.cos(ang) * spd,
        Math.sin(ang) * spd - 36,
        0.9 + Math.random() * 0.85,
        2,
        PK_CONFETTI_0 + (i % CONFETTI_COLORS.length),
      );
    }
  }

  function burstFirework(wx, wy) {
    const count = reducedMotion ? 14 : 28;
    const baseCol = Math.floor(Math.random() * CONFETTI_COLORS.length);
    for (let i = 0; i < count; i++) {
      const ang = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.15;
      const spd = 28 + Math.random() * 54;
      spawnParticle(
        wx,
        wy,
        Math.cos(ang) * spd,
        Math.sin(ang) * spd - 12,
        0.85 + Math.random() * 0.65,
        2,
        PK_CONFETTI_0 + ((baseCol + (i & 1)) % CONFETTI_COLORS.length),
      );
    }
  }

  function triggerFireworks(durationMs = 9500) {
    const now = performance.now();
    fireworksUntil = Math.max(fireworksUntil, now + durationMs);
    nextFireworkAt = now + 120;
  }

  function updateWeatherAndParticles(dtSec, nowMs) {
    const w = mapSpec.width;
    const h = mapSpec.height;
    const weather = townState.weather;
    const densityScale = reducedMotion ? 0.35 : 1.0;

    // Emit ambient weather particles
    if (weather === "rain" || weather === "thunder" || weather === "drizzle") {
      const rate = (weather === "thunder" ? 130 : weather === "rain" ? 95 : 40) * densityScale;
      const count = Math.floor(rate * dtSec + Math.random());
      for (let i = 0; i < count; i++) {
        const rx = Math.random() * (w + 60);
        const ry = Math.random() * h - 30;
        spawnParticle(rx, ry, -42, weather === "drizzle" ? 150 : 230, 0.7 + Math.random() * 0.45, weather === "drizzle" ? 1 : 1.5, PK_RAIN);
      }
      if (Math.random() < (weather === "drizzle" ? 6 : 16) * densityScale * dtSec) {
        spawnRipple(Math.random() * w, Math.random() * h, 0.55 + Math.random() * 0.35);
      }
      if (weather === "thunder") {
        if (nowMs >= nextLightningAt) {
          lightningFlash = reducedMotion ? 0.15 : 0.42;
          nextLightningAt = nowMs + 5500 + Math.random() * 9000;
        }
        if (lightningFlash > 0) lightningFlash = Math.max(0, lightningFlash - dtSec * 1.9);
      } else {
        lightningFlash = 0;
      }
    } else {
      lightningFlash = 0;
      if (weather === "sparkle_sun" || weather === "sun") {
        const rate = (weather === "sparkle_sun" ? 14 : 6) * densityScale;
        if (Math.random() < rate * dtSec) {
          spawnParticle(Math.random() * w, Math.random() * h, 6 + Math.random() * 8, -4 - Math.random() * 6, 2.2 + Math.random() * 1.6, 2, PK_SUN);
        }
      } else if (weather === "breeze" || weather === "partly_cloudy") {
        const rate = (weather === "breeze" ? 18 : 7) * densityScale;
        if (Math.random() < rate * dtSec) {
          const isSakura = Math.random() < 0.65;
          spawnParticle(-10 + Math.random() * w * 0.8, Math.random() * h * 0.8, 22 + Math.random() * 18, 8 + Math.random() * 10, 3.0 + Math.random() * 1.8, 2, isSakura ? PK_SAKURA : PK_LEAF);
        }
      } else if (weather === "storm_fog") {
        if (Math.random() < 10 * densityScale * dtSec) {
          spawnParticle(-40, Math.random() * h, 16 + Math.random() * 14, (Math.random() - 0.5) * 4, 5.5 + Math.random() * 2.5, 22, PK_FOG);
        }
      }
    }

    // Periodic fireworks bursts when active
    if (nowMs < fireworksUntil && nowMs >= nextFireworkAt) {
      burstFirework(w * (0.25 + Math.random() * 0.5), h * (0.18 + Math.random() * 0.35));
      nextFireworkAt = nowMs + (reducedMotion ? 1100 : 520 + Math.random() * 480);
    }

    // Integrate active particles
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
      if (kind >= PK_CONFETTI_0) {
        particles[base + 2] *= Math.pow(0.92, dtSec * 60);
        particles[base + 3] += 88 * dtSec; // gravity
      } else if (kind === PK_SAKURA || kind === PK_LEAF) {
        particles[base + 1] += Math.sin(nowMs * 0.004 + i) * 10 * dtSec;
      }
    }

    // Integrate rain ripples
    for (let i = 0; i < MAX_RIPPLES; i++) {
      const base = i * RIPPLE_STRIDE;
      const maxAge = ripples[base + 3];
      if (maxAge <= 0) continue;
      const age = ripples[base + 2] + dtSec;
      if (age >= maxAge) ripples[base + 3] = 0;
      else ripples[base + 2] = age;
    }
  }

  // ============================================================================
  // Actor Movement, Autonomous Residents & Roof Fade Updates
  // ============================================================================

  function updateActors(dtSec, nowMs) {
    // Advance local 2-hour accelerated clock smoothly between server syncs
    if (townState.lastClockTickMs > 0 && townState.dayCycleMs > 0) {
      const dh = (dtSec * 1000 * 24) / townState.dayCycleMs;
      townState.townHour = (townState.townHour + dh) % 24;
      townState.dayPhase = dayPhaseFromHour(townState.townHour);
    }
    townState.lastClockTickMs = nowMs;

    // Expire old bubbles
    for (const [aid, b] of bubblesByActor.entries()) {
      if (nowMs >= b.expiresAt) bubblesByActor.delete(aid);
    }

    for (const actor of actors.values()) {
      // Smooth 60fps world-space movement along A* waypoints
      if (actor.moving && actor.pathIdx < actor.path.length) {
        if (nowMs < actor.yieldUntilMs) {
          continue;
        }
        const wp = actor.path[actor.pathIdx];
        const dx = wp.x - actor.x;
        const dy = wp.y - actor.y;
        const dist = Math.hypot(dx, dy);
        const speed = actor.running ? NPC_RUN_SPEED : NPC_BASE_WALK_SPEED;
        const step = speed * dtSec;

        if (dist <= step) {
          actor.x = wp.x;
          actor.y = wp.y;
          actor.pathIdx++;
          // Doorway spacing check when entering a threshold tile
          const doorRank = anchors.touchDoorway(actor.id, wp.tx, wp.ty, nowMs, 750);
          if (doorRank > 0 && !actor.running) {
            actor.yieldUntilMs = nowMs + Math.min(550, doorRank * 260);
          }
          if (actor.pathIdx >= actor.path.length) {
            actor.moving = false;
            actor.running = false;
            actor.dir = actor.reservation?.facing || actor.dir;
          }
        } else {
          actor.x += (dx / dist) * step;
          actor.y += (dy / dist) * step;
          actor.dir = dirFromDelta(dx, dy, actor.dir);
        }
      } else {
        // Optional quirky profession clip trigger when idle
        if (
          actor.kind === "employee" &&
          !actor.sleeping &&
          !actor.activeClip &&
          !reducedMotion &&
          pickQuirkyClip &&
          (actor.activity === "idle" || actor.activity === "cheer_deliver") &&
          nowMs >= actor.nextQuirkyAt
        ) {
          const clip = pickQuirkyClip(actor.roleId);
          if (clip) {
            actor.activeClip = clip;
            actor.activeClipStartMs = nowMs;
          }
          actor.nextQuirkyAt = nowMs + 22000 + ((actor.seed + Math.floor(nowMs)) % 24000);
        }
      }

      // Autonomous zero-token Resident NPC patrols & template bubbles
      if (actor.kind === "resident" && actor.residentDef) {
        const def = actor.residentDef;
        if (!actor.moving && nowMs >= actor.nextResidentActionAt) {
          const patrol = Array.isArray(def.patrolZones) && def.patrolZones.length ? def.patrolZones : [def.homeZone || "plaza"];
          if (patrol.length > 1) {
            actor.patrolIdx = (actor.patrolIdx + 1) % patrol.length;
            const nextZone = patrol[actor.patrolIdx];
            const prefSlot = nextZone === def.homeZone ? def.homeSlotId : null;
            commandActorToZone(actor, nextZone, { preferredSlotId: prefSlot, activity: def.defaultActivity || "stroll", run: false });
          } else {
            // Gentle facing turn behind bar / booth
            actor.dir = actor.dir === "down" ? "left" : actor.dir === "left" ? "right" : "down";
          }
          actor.nextResidentActionAt = nowMs + 11000 + (actor.seed % 9000);
        }
        if (nowMs >= actor.nextResidentBubbleAt && !bubblesByActor.has(actor.id)) {
          const cat =
            townState.unreadChronicle && actor.id === "resident:postman"
              ? "morning_paper"
              : isRainyWeather(townState.weather)
                ? "rain"
                : Math.random() < 0.45
                  ? "greeting"
                  : "idle";
          let text = "";
          if (pickResidentLine) {
            text = pickResidentLine(actor.id, cat, {
              townHour: townState.townHour,
              weather: townState.weather,
              seed: Math.floor(nowMs / 1000),
            });
          } else {
            const pool = def.dialogues?.[cat] || def.dialogues?.idle || def.dialogues?.greeting || [];
            if (pool.length) text = pool[Math.floor(Math.random() * pool.length)];
          }
          if (text) {
            pushBubble({
              actorId: actor.id,
              style: "speech",
              text,
              durationMs: 4200,
              priority: 1,
            }, nowMs);
          }
          const quietAutoKeeper = residentMode === "auto" && countRealCitizens() >= 3 && actor.id === "resident:tavern_keeper";
          actor.nextResidentBubbleAt = nowMs + (quietAutoKeeper ? 38000 : 18000) + (actor.seed % 14000);
        }
      }
    }

    // Smooth roof fade interpolation (target 0.28 when an active/focused NPC enters inside; keep roofs crisp on building hover!)
    const buildings = mapSpec.buildings || [];
    const tsFade = mapSpec.tileSize || 16;
    const fadeSprites = atlasLoaded && atlasData?.sprites ? atlasData.sprites : null;
    for (let i = 0; i < buildings.length; i++) {
      const b = buildings[i];
      let npcEnteringOrFocusedInside = false;
      const fp = getBuildingWorldRect(b, fadeSprites ? fadeSprites[b.sprite] : null, tsFade);
      for (const a of actors.values()) {
        if (a.reservation?.indoor && a.zone === b.zone && (a.id === selectedNpcId || a.id === focusedNpcId)) {
          npcEnteringOrFocusedInside = true;
          break;
        }
        if (a.x >= fp.x + 2 && a.x <= fp.x + fp.w - 2 && a.y >= fp.y + 4 && a.y <= fp.y + fp.h - 2) {
          npcEnteringOrFocusedInside = true;
          break;
        }
      }
      const target = npcEnteringOrFocusedInside ? 0.28 : 1.0;
      const cur = buildingRoofAlphas.has(b.id) ? buildingRoofAlphas.get(b.id) : 1.0;
      const next = cur + (target - cur) * Math.min(1, dtSec * 10);
      buildingRoofAlphas.set(b.id, Math.abs(next - target) < 0.01 ? target : next);
    }

    // Gentle auto-scroll in stripMode if user hasn't dragged recently and an urgent NPC is off-screen
    if (stripMode && !camera.isInteracting() && nowMs - stripUserInteractedAt > 6000) {
      let focusActor = null;
      for (const a of actors.values()) {
        if (a.urgent || (a.id === selectedNpcId)) {
          focusActor = a;
          break;
        }
      }
      if (focusActor) {
        const rect = camera.getViewportRect();
        if (rect) {
          const desiredCamX = rect.width * 0.5 - focusActor.x * cam.scale;
          cam.x += (desiredCamX - cam.x) * Math.min(1, dtSec * 2.4);
          camera.clampToBounds();
        }
      }
    }
  }

  // ============================================================================
  // 6-Layer Render Pipeline
  // ============================================================================

  function getTrophyPedestalPos(slotIndex) {
    const peds = mapSpec.trophyPedestals || [];
    if (!peds.length) return null;
    const p = peds[((slotIndex | 0) % peds.length + peds.length) % peds.length];
    return p ? { x: p.x, y: p.y } : null;
  }

  function pushRenderItem(sortY, kind, ref, extra = 0) {
    let item = renderQueue[renderQueueLen];
    if (!item) {
      item = { sortY: 0, kind: 0, ref: null, extra: 0 };
      renderQueue[renderQueueLen] = item;
    }
    item.sortY = sortY;
    item.kind = kind;
    item.ref = ref;
    item.extra = extra;
    renderQueueLen++;
  }

  // Zero-GC in-place insertion sort (optimal for nearly-sorted Y-depth queues)
  function sortRenderQueue() {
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

  const RK_BUILDING_BASE = 1;
  const RK_BUILDING_ROOF = 2;
  const RK_PROP = 3;
  const RK_TROPHY = 4;
  const RK_ACTOR = 5;

  function drawL1GroundDynamics(nowMs, vis) {
    const ts = mapSpec.tileSize || 16;

    // 1a. Animated 4-frame fountain & water tiles
    const animMap = atlasLoaded && atlasData?.animatedTiles ? atlasData.animatedTiles : null;
    for (let i = 0; i < animatedWaterTiles.length; i++) {
      const wt = animatedWaterTiles[i];
      if (wt.x + ts < vis.minX || wt.x > vis.maxX || wt.y + ts < vis.minY || wt.y > vis.maxY) continue;
      const anim = animMap ? animMap[wt.name] : null;
      if (anim && Array.isArray(anim.frames) && anim.frames.length > 0) {
        const fps = anim.fps || 4;
        const fi = Math.floor((nowMs * 0.001) * fps) % anim.frames.length;
        const f = anim.frames[fi];
        ctx.drawImage(atlasImage, f.x, f.y, f.w, f.h, wt.x, wt.y, ts, ts);
      } else {
        // Cozy 4-frame procedural shimmering pixel water
        const fi = Math.floor(nowMs / 240) % 4;
        ctx.fillStyle = PALETTE.water;
        ctx.fillRect(wt.x, wt.y, ts, ts);
        ctx.fillStyle = PALETTE.waterMid;
        ctx.fillRect(wt.x, wt.y, ts, 2);
        ctx.fillStyle = PALETTE.waterLight;
        ctx.fillRect(wt.x + ((fi * 3 + 2) % 10), wt.y + 4, 5, 2);
        ctx.fillRect(wt.x + ((12 - fi * 3) % 10), wt.y + 10, 4, 2);
        ctx.fillStyle = PALETTE.waterHi;
        ctx.fillRect(wt.x + ((fi * 4 + 1) % 12), wt.y + 5, 2, 1);
      }
    }

    // 1b. Rain ripples
    for (let i = 0; i < MAX_RIPPLES; i++) {
      const base = i * RIPPLE_STRIDE;
      const maxAge = ripples[base + 3];
      if (maxAge <= 0) continue;
      const rx = ripples[base];
      const ry = ripples[base + 1];
      if (rx < vis.minX - 10 || rx > vis.maxX + 10 || ry < vis.minY - 10 || ry > vis.maxY + 10) continue;
      const t = ripples[base + 2] / maxAge;
      const rad = 1.5 + t * 5.5;
      ctx.strokeStyle = `rgba(232, 251, 255, ${(1 - t) * 0.55})`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.ellipse(rx, ry, rad, rad * 0.55, 0, 0, Math.PI * 2);
      ctx.stroke();
    }

    // 1c. Hovered building gentle soft warm highlight halo
    if (hoveredHit && hoveredHit.kind === "building" && hoveredHit.data) {
      const b = hoveredHit.data;
      const spr = atlasLoaded && atlasData?.sprites ? atlasData.sprites[b.sprite] : null;
      const fp = getBuildingWorldRect(b, spr, ts);
      const glowPulse = 0.5 + 0.5 * Math.sin(nowMs * 0.005);
      const cx = fp.x + fp.w * 0.5;
      const cy = fp.y + fp.h * 0.58;
      const rad = Math.max(fp.w, fp.h) * 0.68;
      ctx.save();
      const grad = ctx.createRadialGradient(cx, cy, rad * 0.2, cx, cy, rad);
      grad.addColorStop(0, `rgba(255, 224, 138, ${(0.24 + 0.08 * glowPulse).toFixed(3)})`);
      grad.addColorStop(0.7, `rgba(255, 210, 112, ${(0.12 + 0.05 * glowPulse).toFixed(3)})`);
      grad.addColorStop(1, "rgba(255, 210, 112, 0)");
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.ellipse(cx, cy + 4, fp.w * 0.64, fp.h * 0.58, 0, 0, Math.PI * 2);
      ctx.fill();

      drawRoundedPill(ctx, fp.x - 2, fp.y - 2, fp.w + 4, fp.h + 4, 6);
      ctx.strokeStyle = `rgba(255, 230, 146, ${(0.58 + 0.22 * glowPulse).toFixed(3)})`;
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.restore();
    }

    // 1d. Ground rings for pinned, selected, hovered & urgent NPCs (proportioned for 36px chibis)
    const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.007);
    for (const a of actors.values()) {
      if (a.x < vis.minX - 24 || a.x > vis.maxX + 24 || a.y < vis.minY - 24 || a.y > vis.maxY + 24) continue;
      const isPinned = pinnedIds.has(a.id);
      const isSel = a.id === selectedNpcId || a.id === focusedNpcId;
      const isHov = hoveredHit && hoveredHit.id === a.id;

      if (a.urgent) {
        ctx.strokeStyle = `rgba(230, 72, 72, ${0.55 + 0.4 * pulse})`;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.ellipse(a.x, a.y + 1, 9 + pulse * 2.5, 4 + pulse * 1.2, 0, 0, Math.PI * 2);
        ctx.stroke();
      }
      if (isPinned) {
        // Star-pinned golden foot ring
        ctx.strokeStyle = PALETTE.glowWarm;
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        ctx.ellipse(a.x, a.y + 1, 8.8, 3.8, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = PALETTE.glowCore;
        ctx.fillRect(Math.round(a.x + Math.cos(nowMs * 0.004) * 8.5) - 1, Math.round(a.y + 1 + Math.sin(nowMs * 0.004) * 3.5) - 1, 2, 2);
      }
      if (isSel || isHov) {
        ctx.strokeStyle = isSel ? PALETTE.creamHi : "rgba(255, 247, 230, 0.72)";
        ctx.lineWidth = isSel ? 1.5 : 1.05;
        ctx.beginPath();
        ctx.ellipse(a.x, a.y + 1, 10.2, 4.4, 0, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // 1e. Drag-assign path guide
    if (dragAssignGuide) {
      const { fromX, fromY, toX, toY } = dragAssignGuide;
      ctx.save();
      ctx.strokeStyle = PALETTE.glowWarm;
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 4]);
      ctx.lineDashOffset = -(nowMs * 0.025);
      ctx.beginPath();
      const midX = (fromX + toX) * 0.5;
      const midY = Math.min(fromY, toY) - 24;
      ctx.moveTo(fromX, fromY);
      ctx.quadraticCurveTo(midX, midY, toX, toY);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.strokeStyle = PALETTE.glowCore;
      ctx.beginPath();
      ctx.ellipse(toX, toY, 10 + pulse * 2.5, 4.5 + pulse, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
  }

  function drawL2Entities(nowMs, vis) {
    renderQueueLen = 0;

    // Count active group NPCs for >12 indoor hiding rule
    let groupNpcCount = 0;
    for (const a of actors.values()) {
      if (a.kind === "employee") groupNpcCount++;
    }
    const hideIndoorNpcs = groupNpcCount > INDOOR_HIDE_THRESHOLD;
    const indoorHiddenCountByZone = new Map();

    const ts = mapSpec.tileSize || 16;
    const spritesMap = atlasLoaded && atlasData?.sprites ? atlasData.sprites : null;
    const trophyRects = atlasLoaded && atlasData?.trophies ? atlasData.trophies : null;

    // 2a. Queue buildings (base + roof split by footY / roofSplitY)
    const buildings = mapSpec.buildings || [];
    let trophyPavilionFootY = 0;
    for (let i = 0; i < buildings.length; i++) {
      const b = buildings[i];
      const spr = spritesMap ? spritesMap[b.sprite] : null;
      const fp = getBuildingWorldRect(b, spr, ts);
      const footY = Number.isFinite(b.footY) ? b.footY : fp.y + fp.h;
      if (b.zone === "trophy_shelf" || b.id === "trophy_pavilion") {
        trophyPavilionFootY = footY;
      }
      if (fp.x + fp.w < vis.minX - 24 || fp.x > vis.maxX + 24 || fp.y + fp.h < vis.minY - 32 || fp.y > vis.maxY + 24) {
        continue;
      }
      pushRenderItem(footY - 0.5, RK_BUILDING_BASE, b, 0);
      pushRenderItem(footY + 0.5, RK_BUILDING_ROOF, b, 0);
    }

    // 2b. Queue outdoor props
    const propList = mapSpec.props || [];
    for (let i = 0; i < propList.length; i++) {
      const p = propList[i];
      if (p.x + 64 < vis.minX - 24 || p.x > vis.maxX + 48 || p.y + 64 < vis.minY - 24 || p.y > vis.maxY + 48) continue;
      pushRenderItem(Number.isFinite(p.footY) ? p.footY : p.y, RK_PROP, p, 0);
    }

    // 2c. Queue Work-to-Town pixel trophies strictly above the trophy_pavilion base (footY - 0.5) and below roof (footY + 0.5)
    for (let i = 0; i < trophies.length; i++) {
      const t = trophies[i];
      const ped = getTrophyPedestalPos(t.slotIndex ?? i);
      if (!ped) continue;
      if (ped.x < vis.minX - 24 || ped.x > vis.maxX + 24 || ped.y < vis.minY - 24 || ped.y > vis.maxY + 24) continue;
      const trophySortY = trophyPavilionFootY > 0
        ? Math.max(ped.y + 1, trophyPavilionFootY - 0.2 + i * 0.001)
        : ped.y + 1;
      pushRenderItem(trophySortY, RK_TROPHY, t, i);
    }

    // 2d. Queue NPCs & Residents
    for (const a of actors.values()) {
      const isIndoorHidden =
        hideIndoorNpcs &&
        a.kind === "employee" &&
        a.reservation?.indoor &&
        !a.moving &&
        a.id !== selectedNpcId &&
        a.id !== focusedNpcId &&
        !a.urgent &&
        !pinnedIds.has(a.id);

      a.hiddenIndoors = isIndoorHidden;
      if (isIndoorHidden) {
        indoorHiddenCountByZone.set(a.zone, (indoorHiddenCountByZone.get(a.zone) || 0) + 1);
        continue;
      }
      if (a.x < vis.minX - 36 || a.x > vis.maxX + 36 || a.y < vis.minY - 48 || a.y > vis.maxY + 32) continue;
      pushRenderItem(a.y, RK_ACTOR, a, 0);
    }

    sortRenderQueue();

    for (let i = 0; i < renderQueueLen; i++) {
      const item = renderQueue[i];
      if (item.kind === RK_BUILDING_BASE || item.kind === RK_BUILDING_ROOF) {
        const b = item.ref;
        const isRoof = item.kind === RK_BUILDING_ROOF;
        const roofAlpha = isRoof ? (buildingRoofAlphas.get(b.id) ?? 1) : 1;
        const spr = spritesMap ? spritesMap[b.sprite] : null;
        if (spr) {
          let srcRect = spr;
          if (Array.isArray(spr.frames) && spr.frames.length > 0) {
            const fi = Math.floor((nowMs * 0.001) * (spr.fps || 3)) % spr.frames.length;
            srcRect = spr.frames[fi];
          }
          const wr = getBuildingWorldRect(b, srcRect, ts);
          const drawX = wr.x;
          const drawY = wr.y;

          let splitRel;
          if (Number.isFinite(spr.roofSplitY)) {
            splitRel = clamp(Math.round(spr.roofSplitY), 0, srcRect.h);
          } else if (Number.isFinite(b.roofSplitY)) {
            // Support both world-space roofSplitY and sprite-local roofSplitY
            const isWorld = b.roofSplitY > drawY && b.roofSplitY < drawY + srcRect.h;
            splitRel = clamp(Math.round(isWorld ? b.roofSplitY - drawY : b.roofSplitY), 0, srcRect.h);
          } else {
            splitRel = Math.round(srcRect.h * 0.55);
          }

          ctx.save();
          if (isRoof) {
            ctx.globalAlpha *= roofAlpha;
            if (splitRel > 0) {
              ctx.drawImage(atlasImage, srcRect.x, srcRect.y, srcRect.w, splitRel, drawX, drawY, srcRect.w, splitRel);
            }
          } else {
            const baseH = srcRect.h - splitRel;
            if (baseH > 0) {
              ctx.drawImage(atlasImage, srcRect.x, srcRect.y + splitRel, srcRect.w, baseH, drawX, drawY + splitRel, srcRect.w, baseH);
            }
          }
          ctx.restore();
        } else {
          drawFallbackBuilding(ctx, b, isRoof ? "roof" : "base", roofAlpha);
        }

        // Draw indoor hiding badge on building roof pass when >12 NPCs active
        if (isRoof) {
          const hiddenCnt = indoorHiddenCountByZone.get(b.zone) || 0;
          if (hiddenCnt > 0) {
            const fp = getBuildingWorldRect(b, spr, ts);
            const bx = Math.round(fp.x + fp.w - 18);
            const by = Math.round(fp.y + 4);
            ctx.fillStyle = PALETTE.outline;
            ctx.fillRect(bx - 1, by - 1, 20, 11);
            ctx.fillStyle = PALETTE.creamHi;
            ctx.fillRect(bx, by, 18, 9);
            ctx.fillStyle = PALETTE.terracotta;
            ctx.fillRect(bx + 2, by + 2, 5, 5);
            ctx.fillStyle = PALETTE.outline;
            ctx.font = "bold 7px monospace";
            ctx.textAlign = "left";
            ctx.textBaseline = "middle";
            ctx.fillText(`+${hiddenCnt}`, bx + 8, by + 5);
          }
        }
      } else if (item.kind === RK_PROP) {
        const p = item.ref;
        const spr = spritesMap ? spritesMap[p.sprite] : null;
        if (spr) {
          let rect = spr;
          if (Array.isArray(spr.frames) && spr.frames.length > 0) {
            const fi = Math.floor((nowMs * 0.001) * (spr.fps || 4)) % spr.frames.length;
            rect = spr.frames[fi];
          }
          const footRel = Number.isFinite(spr.footY) ? spr.footY : rect.h;
          const dx = Math.round(p.x);
          const dy = Number.isFinite(p.y) ? Math.round(p.y) : Math.round((Number.isFinite(p.footY) ? p.footY : 0) - footRel);
          ctx.drawImage(atlasImage, rect.x, rect.y, rect.w, rect.h, dx, dy, rect.w, rect.h);
        } else {
          drawFallbackProp(ctx, p);
        }
      } else if (item.kind === RK_TROPHY) {
        const t = item.ref;
        const ped = getTrophyPedestalPos(t.slotIndex ?? item.extra);
        if (ped) {
          const rect = trophyRects ? trophyRects[t.icon] : null;
          const glint = Math.sin(nowMs * 0.005 + item.extra * 1.7) > 0.85;
          if (rect) {
            ctx.drawImage(atlasImage, rect.x, rect.y, rect.w, rect.h, Math.round(ped.x - 8), Math.round(ped.y - 14), 16, 16);
          } else {
            drawFallbackTrophy(ctx, t.icon, ped.x, ped.y);
          }
          if (glint) {
            ctx.fillStyle = PALETTE.glowCore;
            ctx.fillRect(Math.round(ped.x + 3), Math.round(ped.y - 12), 2, 2);
          }
        }
      } else if (item.kind === RK_ACTOR) {
        const a = item.ref;
        const slotIdx = ensureActorSpriteUpToDate(a, nowMs);
        // Warm grounded contact shadow ellipse (proportioned to 36px chibi scale)
        ctx.fillStyle = "rgba(68, 46, 60, 0.28)";
        ctx.beginPath();
        ctx.ellipse(a.x, a.y + 1, 6.2, 2.5, 0, 0, Math.PI * 2);
        ctx.fill();

        const seatOff = !a.moving && a.reservation?.seatOffsetY ? a.reservation.seatOffsetY : 0;
        const dx = Math.round(a.x - SPRITE_DRAW_SIZE * 0.5);
        const dy = Math.round(a.y - SPRITE_DRAW_SIZE * SPRITE_FEET_RATIO + seatOff);

        if (slotIdx >= 0) {
          const sx = (slotIdx & (SPRITE_COLS - 1)) << 6;
          const sy = (slotIdx >> 3) << 6;
          ctx.save();
          if (a.sleeping) ctx.globalAlpha *= 0.78;
          ctx.drawImage(spriteAtlas, sx, sy, SPRITE_CELL, SPRITE_CELL, dx, dy, SPRITE_DRAW_SIZE, SPRITE_DRAW_SIZE);
          ctx.restore();
        }

        // Manual sleeping crescent moon badge (distinct from casual outdoor nap)
        if (a.sleeping) {
          const mx = Math.round(a.x + 6);
          const my = Math.round(dy + 4 + Math.sin(nowMs * 0.003) * 1.5);
          ctx.fillStyle = PALETTE.outline;
          ctx.fillRect(mx - 1, my - 1, 8, 8);
          ctx.fillStyle = PALETTE.libraryDark;
          ctx.fillRect(mx, my, 6, 6);
          ctx.fillStyle = PALETTE.glowWarm;
          ctx.fillRect(mx + 1, my + 1, 3, 4);
          ctx.fillStyle = PALETTE.libraryDark;
          ctx.fillRect(mx + 3, my + 2, 2, 2);
        } else if (a.priority === "side_quest" && !a.urgent && !bubblesByActor.has(a.id)) {
          // Soft golden question/lightbulb indicator for B-track side quests awaiting choice (NEVER red [!] alert!)
          const qx = Math.round(a.x - 4);
          const qy = Math.round(dy - 4 + Math.sin(nowMs * 0.005 + a.seed) * 1.4);
          ctx.fillStyle = PALETTE.woodDark;
          ctx.fillRect(qx - 1, qy - 1, 9, 9);
          ctx.fillStyle = PALETTE.glowWarm;
          ctx.fillRect(qx, qy, 7, 7);
          ctx.fillStyle = PALETTE.woodDeep || PALETTE.outline;
          ctx.fillRect(qx + 2, qy + 1, 3, 1);
          ctx.fillRect(qx + 4, qy + 2, 1, 1);
          ctx.fillRect(qx + 3, qy + 3, 1, 1);
          ctx.fillRect(qx + 3, qy + 5, 1, 1);
        }

        // Active task mini progress bar beneath feet
        if (a.task && (a.task.status === "running" || a.priority === "task_running") && !a.urgent) {
          const bw = 20;
          const bx = Math.round(a.x - bw * 0.5);
          const by = Math.round(a.y + 4);
          ctx.fillStyle = PALETTE.outline;
          ctx.fillRect(bx - 1, by - 1, bw + 2, 4);
          ctx.fillStyle = PALETTE.inkDark;
          ctx.fillRect(bx, by, bw, 2);
          const phase = ((nowMs * 0.00045 + (a.seed % 100) * 0.01) % 1);
          const fillW = Math.max(4, Math.round(bw * (0.28 + 0.62 * phase)));
          ctx.fillStyle = PALETTE.crystalGlow;
          ctx.fillRect(bx, by, fillW, 2);
        }
      }
    }
  }

  function collectAllLights() {
    const out = [];
    let workshopActive = false;
    for (const a of actors.values()) {
      if (a.zone === "workshop" && (a.activity === "work_desk" || a.priority === "task_running")) {
        workshopActive = true;
        break;
      }
    }

    if (Array.isArray(mapSpec.lights)) {
      for (const l of mapSpec.lights) out.push(l);
    }
    const spritesMap = atlasLoaded && atlasData?.sprites ? atlasData.sprites : null;
    const buildings = mapSpec.buildings || [];
    for (const b of buildings) {
      const boost = b.zone === "workshop" && workshopActive ? 1.18 : 1;
      const pulse = b.zone === "altar";
      if (Array.isArray(b.lights) && b.lights.length > 0) {
        for (const l of b.lights) {
          out.push(boost !== 1 || pulse ? { ...l, intensity: Math.min(1, (l.intensity ?? 0.92) * boost), pulse: l.pulse || pulse } : l);
        }
      } else if (spritesMap && spritesMap[b.sprite]?.lights) {
        const spr = spritesMap[b.sprite];
        const wr = getBuildingWorldRect(b, spr, mapSpec.tileSize || 16);
        const drawX = wr.x;
        const drawY = wr.y;
        for (const l of spr.lights) {
          out.push({
            x: drawX + l.x,
            y: drawY + l.y,
            radius: l.radius || 48,
            color: l.color || PALETTE.glowWarm,
            intensity: Math.min(1, (l.intensity ?? 0.92) * boost),
            pulse: l.pulse || pulse,
          });
        }
      }
    }
    const props = mapSpec.props || [];
    for (const p of props) {
      if (p.light) out.push({ x: p.x + (p.light.dx || 0), y: p.y + (p.light.dy || 0), ...p.light });
    }
    return out;
  }

  function drawL3Lighting(nowMs) {
    const lit = sampleDayNightLighting(townState.townHour, townState.weather, lightingScratch);
    if (lit.alpha < 0.01 && lightningFlash <= 0.01) return;

    const w = mapSpec.width;
    const h = mapSpec.height;

    if (lightCtx && lit.alpha >= 0.01) {
      const lw = lightCanvas.width;
      const lh = lightCanvas.height;
      const sx = lw / w;
      const sy = lh / h;

      lightCtx.globalCompositeOperation = "source-over";
      lightCtx.clearRect(0, 0, lw, lh);
      lightCtx.fillStyle = `rgba(${lit.r}, ${lit.g}, ${lit.b}, ${lit.alpha.toFixed(3)})`;
      lightCtx.fillRect(0, 0, lw, lh);

      // Carve warm pools around streetlamps, tavern windows, workshop glows, and altar crystal
      const lights = collectAllLights();
      if (lit.lamp > 0.04 && lights.length > 0) {
        lightCtx.globalCompositeOperation = "destination-out";
        for (let i = 0; i < lights.length; i++) {
          const l = lights[i];
          const flick = l.pulse
            ? 0.84 + 0.16 * Math.sin(nowMs * 0.0042 + i)
            : 0.94 + 0.06 * Math.sin(nowMs * 0.008 + i * 2.1);
          const lx = l.x * sx;
          const ly = l.y * sy;
          const rad = Math.max(4, (l.radius || 48) * sx * flick);
          const strength = clamp((l.intensity ?? 0.92) * lit.lamp, 0, 1);
          const grad = lightCtx.createRadialGradient(lx, ly, rad * 0.12, lx, ly, rad);
          grad.addColorStop(0, `rgba(0,0,0,${strength.toFixed(3)})`);
          grad.addColorStop(0.55, `rgba(0,0,0,${(strength * 0.55).toFixed(3)})`);
          grad.addColorStop(1, "rgba(0,0,0,0)");
          lightCtx.fillStyle = grad;
          lightCtx.beginPath();
          lightCtx.arc(lx, ly, rad, 0, Math.PI * 2);
          lightCtx.fill();
        }
      }

      // Composite quarter-res lighting veil smoothly over world
      ctx.save();
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(lightCanvas, 0, 0, lw, lh, 0, 0, w, h);

      // Soft additive warm lantern, monitor & crystal blooms
      if (lit.lamp > 0.12 && lights.length > 0) {
        ctx.globalCompositeOperation = "lighter";
        for (let i = 0; i < lights.length; i++) {
          const l = lights[i];
          const flick = l.pulse
            ? 0.84 + 0.16 * Math.sin(nowMs * 0.0042 + i)
            : 0.95 + 0.05 * Math.sin(nowMs * 0.007 + i * 1.9);
          const rad = (l.radius || 48) * 0.72 * flick;
          const rgb = hexToRgb(l.color, l.kind === "altar" ? "126,245,232" : "255,217,114");
          const a0 = (l.pulse ? 0.2 : 0.15) * lit.lamp * (l.intensity ?? 1);
          const grad = ctx.createRadialGradient(l.x, l.y, 1, l.x, l.y, rad);
          grad.addColorStop(0, `rgba(${rgb}, ${a0.toFixed(3)})`);
          grad.addColorStop(1, `rgba(${rgb}, 0)`);
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(l.x, l.y, rad, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // Starlight night subtle firefly / starlight glints
      if (lit.star > 0.2 && !reducedMotion) {
        ctx.globalCompositeOperation = "lighter";
        for (let i = 0; i < 12; i++) {
          const fx = ((i * 73 + 29) % (w - 40)) + 20 + Math.sin(nowMs * 0.001 + i) * 8;
          const fy = ((i * 53 + 17) % (h - 40)) + 20 + Math.cos(nowMs * 0.0013 + i) * 6;
          const tw = 0.25 + 0.75 * Math.max(0, Math.sin(nowMs * 0.003 + i * 1.7));
          ctx.fillStyle = `rgba(255, 249, 214, ${(tw * lit.star * 0.55).toFixed(2)})`;
          ctx.fillRect(Math.round(fx), Math.round(fy), 2, 2);
        }
      }
      ctx.restore();
    }

    // Thunder lightning flash
    if (lightningFlash > 0.01) {
      ctx.fillStyle = `rgba(235, 244, 255, ${lightningFlash.toFixed(3)})`;
      ctx.fillRect(0, 0, w, h);
    }
  }

  function drawL4Particles(vis) {
    for (let i = 0; i < MAX_PARTICLES; i++) {
      const base = i * PARTICLE_STRIDE;
      const maxLife = particles[base + 5];
      if (maxLife <= 0) continue;
      const x = particles[base];
      const y = particles[base + 1];
      if (x < vis.minX - 40 || x > vis.maxX + 40 || y < vis.minY - 40 || y > vis.maxY + 40) continue;
      const t = particles[base + 4] / maxLife;
      const alpha = t < 0.15 ? t / 0.15 : t > 0.75 ? (1 - t) / 0.25 : 1;
      const size = particles[base + 6];
      const kind = particles[base + 7];

      if (kind === PK_RAIN) {
        ctx.strokeStyle = `rgba(216, 244, 255, ${(alpha * 0.62).toFixed(2)})`;
        ctx.lineWidth = size;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x - 3, y + 8);
        ctx.stroke();
      } else if (kind === PK_SUN) {
        ctx.fillStyle = `rgba(255, 244, 194, ${(alpha * 0.65).toFixed(2)})`;
        ctx.fillRect(Math.round(x), Math.round(y), size, size);
      } else if (kind === PK_SAKURA) {
        ctx.fillStyle = `rgba(255, 227, 236, ${(alpha * 0.9).toFixed(2)})`;
        ctx.fillRect(Math.round(x), Math.round(y), 3, 2);
      } else if (kind === PK_LEAF) {
        ctx.fillStyle = `rgba(159, 210, 98, ${(alpha * 0.85).toFixed(2)})`;
        ctx.fillRect(Math.round(x), Math.round(y), 3, 2);
      } else if (kind === PK_FOG) {
        ctx.fillStyle = `rgba(204, 198, 224, ${(alpha * 0.16).toFixed(2)})`;
        ctx.fillRect(Math.round(x), Math.round(y), size * 3, size);
      } else if (kind >= PK_CONFETTI_0) {
        const col = CONFETTI_COLORS[(kind - PK_CONFETTI_0) % CONFETTI_COLORS.length];
        ctx.save();
        ctx.globalAlpha = clamp(alpha, 0, 1);
        ctx.fillStyle = col;
        ctx.fillRect(Math.round(x), Math.round(y), size, size);
        ctx.restore();
      }
    }
  }

  function rectsOverlap(a, b, pad = 4) {
    return a.x < b.x + b.w + pad && a.x + a.w + pad > b.x && a.y < b.y + b.h + pad && a.y + a.h + pad > b.y;
  }

  function drawL5OverlayUI(nowMs) {
    const vpW = canvasCssW;
    const vpH = canvasCssH;
    placedBubbleRects.length = 0;
    edgePointerHits.length = 0;

    // Reserve compact HUD safe zones (top-left pill, top-right icons, bottom-center Quick-Dispatch Bar)
    if (!stripMode) {
      const dispatchW = Math.min(440, vpW - 24);
      placedBubbleRects.push(
        { x: 0, y: 0, w: Math.min(310, vpW * 0.42), h: 52 },
        { x: Math.max(0, vpW - 240), y: 0, w: 240, h: 52 },
        { x: Math.max(0, (vpW - dispatchW) * 0.5), y: Math.max(0, vpH - 64), w: dispatchW, h: 64 },
      );
    }

    const scale = cam.scale || 1;
    const isZoomedOut = !stripMode && scale < 1.35;

    // 5a. Minimal translucent nameplates — HIDDEN by default!
    // Shown ONLY when: (a) mouse hovers that NPC/resident, (b) selected/open in Drawer, OR (c) active real task/urgent alert.
    ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    const placedNameplates = [];
    for (const a of actors.values()) {
      if (a.hiddenIndoors) continue;
      const sc = camera.worldToScreen(a.x, a.y);
      const onScreen = sc.x >= -24 && sc.x <= vpW + 24 && sc.y >= -24 && sc.y <= vpH + 24;
      if (!onScreen) continue;

      const isHovered = Boolean(hoveredHit && hoveredHit.id === a.id && (hoveredHit.kind === "npc" || hoveredHit.kind === "resident"));
      const isSelected = a.id === selectedNpcId || a.id === focusedNpcId;
      const hasActiveRealTask =
        a.kind === "employee" &&
        (a.urgent ||
          a.priority === "task_running" ||
          a.priority === "task_attention" ||
          a.activity === "work_desk" ||
          a.activity === "working_task" ||
          Boolean(a.task && (a.task.status === "running" || a.task.status === "recovering" || a.task.status === "queued" || a.task.needsAttention)));

      if (!isHovered && !isSelected && !hasActiveRealTask) continue;

      const label = a.kind === "resident" && a.title && isHovered ? `${a.name} · ${a.title}` : a.name;
      const tw = Math.ceil(ctx.measureText(label).width);
      const pw = tw + 14;
      const ph = 18;
      const px = Math.round(sc.x - pw * 0.5);
      let py = Math.round(sc.y + 7);
      for (let tries = 0; tries < 3; tries++) {
        const box = { x: px, y: py, w: pw, h: ph };
        if (!placedNameplates.some((prev) => rectsOverlap(box, prev, 2))) break;
        py += ph + 2;
      }
      const plateRect = { x: px, y: py, w: pw, h: ph };
      placedNameplates.push(plateRect);
      placedBubbleRects.push(plateRect);

      drawRoundedPill(ctx, px, py, pw, ph, 9);
      ctx.fillStyle = a.urgent
        ? "rgba(154, 42, 42, 0.86)"
        : isSelected || isHovered
          ? "rgba(32, 25, 40, 0.84)"
          : "rgba(32, 25, 40, 0.68)";
      ctx.fill();
      ctx.strokeStyle = a.urgent
        ? "rgba(255, 180, 180, 0.65)"
        : hasActiveRealTask
          ? "rgba(126, 245, 232, 0.48)"
          : "rgba(255, 240, 205, 0.34)";
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = a.kind === "resident" ? PALETTE.glowWarm : PALETTE.creamHi;
      ctx.fillText(label, sc.x, py + ph * 0.5 + 0.5);
    }

    // 5b. Collect & sort bubbles by priority for greedy anti-overlap placement
    const candidates = [];
    for (const a of actors.values()) {
      const sc = camera.worldToScreen(a.x, a.y);
      const onScreen = sc.x >= 16 && sc.x <= vpW - 16 && sc.y >= 20 && sc.y <= vpH - 12;

      if (!onScreen) {
        // Off-screen [!] urgent task directional edge pointer!
        if (a.urgent) {
          const cx = vpW * 0.5;
          const cy = vpH * 0.5;
          const dx = sc.x - cx;
          const dy = sc.y - cy;
          const marginX = 56;
          const marginY = stripMode ? 24 : 52;
          const tx = dx !== 0 ? (dx > 0 ? (vpW - marginX - cx) / dx : (marginX - cx) / dx) : Infinity;
          const ty = dy !== 0 ? (dy > 0 ? (vpH - marginY - cy) / dy : (marginY - cy) / dy) : Infinity;
          const t = Math.min(Math.abs(tx), Math.abs(ty));
          const ex = clamp(cx + dx * t, marginX, vpW - marginX);
          const ey = clamp(cy + dy * t, marginY, vpH - marginY);
          const ang = Math.atan2(dy, dx);
          drawEdgePointer(ex, ey, ang, a, nowMs);
        }
        continue;
      }

      const b = bubblesByActor.get(a.id);
      if (a.urgent) {
        candidates.push({
          actor: a,
          screenX: sc.x,
          headY: sc.y - SPRITE_DRAW_SIZE * SPRITE_FEET_RATIO * scale,
          style: "shout",
          text: b?.text || (a.task?.title ? `求援：${a.task.title.slice(0, 10)}` : "需要支援！"),
          emote: "alert",
          priority: 10,
        });
      } else if (b) {
        candidates.push({
          actor: a,
          screenX: sc.x,
          headY: sc.y - SPRITE_DRAW_SIZE * SPRITE_FEET_RATIO * scale,
          style: b.style,
          text: b.text,
          emote: b.emote,
          priority: b.priority + (a.id === selectedNpcId ? 3 : 0),
        });
      }
    }

    candidates.sort((x, y) => y.priority - x.priority);

    const maxTextWidth = stripMode ? 128 : isZoomedOut ? 110 : 152;
    const maxLines = stripMode ? 1 : isZoomedOut ? 1 : 3;
    const fontSize = stripMode ? 11 : 12;
    ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`;

    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      const forceEmoteOnly = isZoomedOut && c.priority < 4 && c.emote;
      const isEmoteOnly = forceEmoteOnly || c.style === "emote" || !c.text;

      let bw, bh, lines = [];
      if (isEmoteOnly) {
        bw = 26;
        bh = 24;
      } else {
        lines = wrapBubbleText(ctx, c.text, maxTextWidth - (c.emote ? 20 : 0), maxLines);
        let maxLw = 0;
        for (const ln of lines) maxLw = Math.max(maxLw, Math.ceil(ctx.measureText(ln).width));
        bw = Math.max(44, maxLw + 16 + (c.emote ? 18 : 0));
        bh = lines.length * (fontSize + 4) + 10;
      }

      // Greedy anti-overlap search (try directly above head, then wider vertical/horizontal slots clear of HUD & neighbors)
      const baseX = c.screenX - bw * 0.5;
      const baseY = c.headY - bh - 12;
      const minY = stripMode ? 6 : 12;
      const maxY = Math.max(minY, vpH - bh - (stripMode ? 8 : 68));
      const offsets = [
        [0, 0],
        [0, -bh - 10],
        [38, -10],
        [-38, -10],
        [0, -bh * 2 - 18],
        [56, -bh - 10],
        [-56, -bh - 10],
        [0, Math.round(SPRITE_DRAW_SIZE * scale * 0.65) + 26],
      ];
      let chosen = null;
      for (let oi = 0; oi < offsets.length; oi++) {
        const rect = {
          x: clamp(baseX + offsets[oi][0], 8, Math.max(8, vpW - bw - 8)),
          y: clamp(baseY + offsets[oi][1], minY, maxY),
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
      if (!chosen) continue; // Crowd-overflow protection: never pile unreadable overlapping bubbles
      placedBubbleRects.push(chosen);

      const fill =
        c.style === "thought" ? "#eef6ff"
          : c.style === "shout" ? "#fff2cc"
            : PALETTE.creamHi;
      const border = c.actor.urgent ? PALETTE.alertRed : PALETTE.outline;
      const shade = c.style === "thought" ? "#cbdcf0" : c.style === "shout" ? PALETTE.glowWarm : PALETTE.creamShade;

      drawPixelBubbleBox(ctx, chosen.x, chosen.y, chosen.w, chosen.h, {
        fill,
        shade,
        border,
        tailX: c.screenX,
        style: c.style,
      });

      if (isEmoteOnly) {
        drawPixelEmoteIcon(ctx, c.emote || "sparkle", chosen.x + chosen.w * 0.5, chosen.y + chosen.h * 0.5 - 1, 1.3, nowMs);
      } else {
        let textX = chosen.x + 8;
        if (c.emote) {
          drawPixelEmoteIcon(ctx, c.emote, chosen.x + 13, chosen.y + chosen.h * 0.5 - 1, 1.1, nowMs);
          textX += 17;
        }
        ctx.fillStyle = PALETTE.inkDark;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        const lineH = fontSize + 4;
        const startY = chosen.y + 6 + fontSize * 0.5;
        for (let li = 0; li < lines.length; li++) {
          ctx.fillText(lines[li], textX, startY + li * lineH);
        }
      }
    }

    // 5c. Diegetic floating pixel-tag directly above hovered interactive landmark (or trophy)
    if (!stripMode && hoveredHit && (hoveredHit.kind === "building" || hoveredHit.kind === "trophy")) {
      const tsTag = mapSpec.tileSize || 16;
      let tagText = "";
      let anchorSc = null;

      if (hoveredHit.kind === "building" && hoveredHit.data) {
        const b = hoveredHit.data;
        const spr = atlasLoaded && atlasData?.sprites ? atlasData.sprites[b.sprite] : null;
        const fp = getBuildingWorldRect(b, spr, tsTag);
        tagText = BUILDING_HOVER_TAGS[b.id] || b.hoverTag || b.label || "小镇地标";
        anchorSc = camera.worldToScreen(fp.x + fp.w * 0.5, fp.y);
      } else if (hoveredHit.kind === "trophy" && hoveredHit.data) {
        const t = hoveredHit.data;
        const idx = trophies.indexOf(t);
        const ped = getTrophyPedestalPos(t.slotIndex ?? (idx >= 0 ? idx : 0));
        tagText = `🏆 ${t.title || "镇史纪念物"}`;
        if (ped) anchorSc = camera.worldToScreen(ped.x, ped.y - 14);
      }

      if (tagText && anchorSc) {
        ctx.save();
        ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
        const tw = Math.ceil(ctx.measureText(tagText).width);
        const pw = tw + 20;
        const ph = 26;
        const bob = reducedMotion ? 0 : Math.sin(nowMs * 0.0045) * 1.5;
        const px = Math.round(clamp(anchorSc.x - pw * 0.5, 10, Math.max(10, vpW - pw - 10)));
        const py = Math.round(clamp(anchorSc.y - ph - 10 + bob, 54, Math.max(54, vpH - ph - 72)));

        // Subtle shadow
        drawRoundedPill(ctx, px, py + 2, pw, ph, 13);
        ctx.fillStyle = "rgba(18, 12, 24, 0.28)";
        ctx.fill();

        // Translucent warm obsidian-wood tag body with crisp golden hairline
        drawRoundedPill(ctx, px, py, pw, ph, 13);
        ctx.fillStyle = "rgba(30, 23, 38, 0.88)";
        ctx.fill();
        ctx.strokeStyle = "rgba(255, 220, 132, 0.68)";
        ctx.lineWidth = 1;
        ctx.stroke();

        // Tiny downward pointer caret toward landmark roof
        const caretX = Math.round(clamp(anchorSc.x, px + 14, px + pw - 14));
        ctx.fillStyle = "rgba(30, 23, 38, 0.88)";
        ctx.beginPath();
        ctx.moveTo(caretX - 4, py + ph - 0.5);
        ctx.lineTo(caretX + 4, py + ph - 0.5);
        ctx.lineTo(caretX, py + ph + 4.5);
        ctx.closePath();
        ctx.fill();

        ctx.fillStyle = "#fff7e6";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(tagText, px + pw * 0.5, py + ph * 0.5 + 0.5);
        ctx.restore();
      }
    }
  }

  function drawEdgePointer(ex, ey, angle, actor, nowMs) {
    const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.008);
    const label = `[!] ${actor.name}`;
    ctx.font = '700 11px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
    const tw = Math.ceil(ctx.measureText(label).width);
    const pw = tw + 18;
    const ph = 24;
    const rx = Math.round(ex - pw * 0.5);
    const ry = Math.round(ey - ph * 0.5);

    // Directional chevron pointing toward off-screen actor
    const tipX = ex + Math.cos(angle) * (pw * 0.5 + 8);
    const tipY = ey + Math.sin(angle) * (ph * 0.5 + 8);
    ctx.fillStyle = PALETTE.alertRed;
    ctx.beginPath();
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(tipX - Math.cos(angle - 0.55) * 9, tipY - Math.sin(angle - 0.55) * 9);
    ctx.lineTo(tipX - Math.cos(angle + 0.55) * 9, tipY - Math.sin(angle + 0.55) * 9);
    ctx.closePath();
    ctx.fill();

    // Crisp pixel pill body
    drawPixelBubbleBox(ctx, rx, ry, pw, ph, {
      fill: pulse > 0.5 ? "#ffe4e4" : "#fff4cc",
      shade: "#f4b8b8",
      border: PALETTE.alertRed,
      tailX: null,
    });

    ctx.fillStyle = PALETTE.alertDark;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, ex, ey + 0.5);

    edgePointerHits.push({
      x: rx - 4,
      y: ry - 4,
      w: pw + 8,
      h: ph + 8,
      actorId: actor.id,
      actor,
    });
  }

  function renderFrame(nowMs) {
    if (destroyed) return;
    if (terrainDirty) rebuildTerrainCache();

    const w = canvasCssW;
    const h = canvasCssH;
    if (w <= 0 || h <= 0) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = false;

    // Warm dark backdrop outside world bounds
    ctx.fillStyle = "#1f1824";
    ctx.fillRect(0, 0, w, h);

    const vis = camera.getVisibleWorldBounds();

    // World-space layers L0 -> L4
    ctx.save();
    ctx.translate(cam.x, cam.y);
    ctx.scale(cam.scale, cam.scale);
    ctx.imageSmoothingEnabled = false;

    // L0: Static terrain cache
    ctx.drawImage(terrainCanvas, 0, 0);

    // L1: Animated water, ripples, selection/pin rings, drag-assign guide
    drawL1GroundDynamics(nowMs, vis);

    // L2: Y-Sorted 2.5D buildings, props, trophies, NPCs & Residents
    drawL2Entities(nowMs, vis);

    // L3: 2-hour 5-phase day/night lighting & carved warm glows
    drawL3Lighting(nowMs);

    // L4: Weather & celebration particle pool
    drawL4Particles(vis);

    ctx.restore();

    // L5: Crisp screen-space 9-slice pixel bubbles, emotes, nameplates & clickable [!] edge pointers
    drawL5OverlayUI(nowMs);
  }

  function tick(nowMs) {
    if (!running || destroyed) return;
    const dtSec = lastFrameMs > 0 ? clamp((nowMs - lastFrameMs) * 0.001, 0.001, 0.05) : 0.016;
    lastFrameMs = nowMs;

    updateActors(dtSec, nowMs);
    updateWeatherAndParticles(dtSec, nowMs);
    renderFrame(nowMs);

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
  // Hit Testing (`pickAt`), Pointer Interaction & Viewport Summary Reporting
  // ============================================================================

  function pickAt(clientX, clientY) {
    const rect = camera.getViewportRect();
    if (!rect) return null;
    const localX = clientX - rect.left;
    const localY = clientY - rect.top;

    // 1. Check screen-space clickable off-screen [!] edge pointers first
    for (let i = edgePointerHits.length - 1; i >= 0; i--) {
      const ep = edgePointerHits[i];
      if (localX >= ep.x && localX <= ep.x + ep.w && localY >= ep.y && localY <= ep.y + ep.h) {
        return {
          kind: "edge_pointer",
          id: ep.actorId,
          data: ep.actor,
          worldX: ep.actor.x,
          worldY: ep.actor.y,
        };
      }
    }

    const wp = camera.screenToWorld(clientX, clientY);
    const wx = wp.x;
    const wy = wp.y;

    // 2. Check actors (front-most highest Y first, skipping indoor-hidden NPCs)
    let bestActor = null;
    let bestSortY = -Infinity;
    for (const a of actors.values()) {
      if (a.hiddenIndoors) continue;
      const halfW = 12;
      const topY = a.y - 29;
      const botY = a.y + 5;
      if (wx >= a.x - halfW && wx <= a.x + halfW && wy >= topY && wy <= botY) {
        if (a.y > bestSortY) {
          bestSortY = a.y;
          bestActor = a;
        }
      }
    }
    if (bestActor) {
      return {
        kind: bestActor.kind === "resident" ? "resident" : "npc",
        id: bestActor.id,
        data: bestActor,
        worldX: wx,
        worldY: wy,
      };
    }

    // 3. Check Work-to-Town trophies on pedestals
    for (let i = trophies.length - 1; i >= 0; i--) {
      const t = trophies[i];
      const ped = getTrophyPedestalPos(t.slotIndex ?? i);
      if (!ped) continue;
      if (Math.abs(wx - ped.x) <= 9 && wy >= ped.y - 16 && wy <= ped.y + 4) {
        return { kind: "trophy", id: t.id, data: t, worldX: wx, worldY: wy };
      }
    }

    // 4. Check interactive buildings
    const buildings = mapSpec.buildings || [];
    const pickTs = mapSpec.tileSize || 16;
    const pickSprites = atlasLoaded && atlasData?.sprites ? atlasData.sprites : null;
    for (let i = buildings.length - 1; i >= 0; i--) {
      const b = buildings[i];
      if (b.interactive === false) continue;
      const fp = getBuildingWorldRect(b, pickSprites ? pickSprites[b.sprite] : null, pickTs);
      if (wx >= fp.x && wx <= fp.x + fp.w && wy >= fp.y && wy <= fp.y + fp.h) {
        return { kind: "building", id: b.id, data: b, worldX: wx, worldY: wy };
      }
    }

    const tile = pathfinder.worldToTile(wx, wy);
    const zone = mapSpec.zoneGrid ? mapSpec.zoneGrid[tile.ty * mapSpec.cols + tile.tx] : null;
    return { kind: "ground", id: zone || "ground", data: { tx: tile.tx, ty: tile.ty, zone }, worldX: wx, worldY: wy };
  }

  function getViewportSummary() {
    const hidden = typeof document !== "undefined" ? document.hidden || paused : paused;
    const vis = camera.getVisibleWorldBounds();
    const visibleZoneSet = new Set();
    const visibleNpcIds = [];

    const ts = mapSpec.tileSize || 16;
    const tx0 = clamp(Math.floor(vis.minX / ts), 0, mapSpec.cols - 1);
    const tx1 = clamp(Math.ceil(vis.maxX / ts), 0, mapSpec.cols - 1);
    const ty0 = clamp(Math.floor(vis.minY / ts), 0, mapSpec.rows - 1);
    const ty1 = clamp(Math.ceil(vis.maxY / ts), 0, mapSpec.rows - 1);

    if (Array.isArray(mapSpec.zoneGrid)) {
      for (let ty = ty0; ty <= ty1; ty += 2) {
        for (let tx = tx0; tx <= tx1; tx += 2) {
          const z = mapSpec.zoneGrid[ty * mapSpec.cols + tx];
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

  // ============================================================================
  // Camera Navigation Helpers
  // ============================================================================

  function flyToNpc(id, opts = {}) {
    const actor = actors.get(id);
    if (!actor) return false;
    const targetScale = opts.scale ?? (stripMode ? cam.scale : Math.max(cam.scale, 2.35));
    camera.flyTo(actor.x, actor.y - 10, targetScale, { duration: opts.duration ?? 320, ...opts });
    return true;
  }

  function flyToZone(zone, opts = {}) {
    const center = anchors.getZoneCenterTile(zone);
    const wp = pathfinder.tileToWorld(center.tx, center.ty);
    const targetScale = opts.scale ?? (stripMode ? cam.scale : Math.max(cam.scale, 2.15));
    camera.flyTo(wp.x, wp.y, targetScale, { duration: opts.duration ?? 320, ...opts });
    return true;
  }

  function resetCamera(animate = false) {
    const rect = camera.getViewportRect(true);
    if (!rect || rect.width < 20 || rect.height < 20) return false;
    if (stripMode) {
      const sc = mapSpec.stripCamera || { x: mapSpec.width * 0.5, y: mapSpec.height * 0.46, bandHeight: 112 };
      const scale = clamp(rect.height / (sc.bandHeight || 112), 1.0, 2.4);
      camera.setScaleLimits(scale * 0.9, Math.max(2.4, scale * 1.4));
      camera.flyTo(sc.x ?? mapSpec.width * 0.5, sc.y ?? mapSpec.height * 0.46, scale, {
        instant: !animate,
        duration: 280,
      });
      return true;
    }
    const minFit = Math.max(0.85, Math.min(rect.width / mapSpec.width, rect.height / mapSpec.height));
    camera.setScaleLimits(minFit * 0.92, 4.5);
    const def = mapSpec.defaultCamera;
    if (def && Number.isFinite(def.x) && Number.isFinite(def.y)) {
      const targetScale = clamp(Math.max(minFit * 1.12, def.scale || 2.0), minFit, 3.2);
      camera.flyTo(def.x, def.y, targetScale, { instant: !animate, duration: 300 });
      return true;
    }
    return camera.fitWorld({ width: mapSpec.width, height: mapSpec.height }, { mode: "cover", animate });
  }

  // ============================================================================
  // DOM Event Listeners, Visibility Pause & Lifecycle
  // ============================================================================

  function onCanvasClick(e) {
    if (camera.isClickSuppressed()) return;
    const hit = pickAt(e.clientX, e.clientY);
    if (!hit) return;
    if (hit.kind === "edge_pointer") {
      flyToNpc(hit.id);
      callbacks.onClickAlertPointer?.(hit.data);
      return;
    }
    if (hit.kind === "npc") {
      selectedNpcId = hit.id;
      callbacks.onSelectNpc?.(hit.data);
      scheduleViewportSummary();
      return;
    }
    if (hit.kind === "resident") {
      callbacks.onSelectResident?.(hit.data);
      // Friendly immediate zero-token greeting bubble on click!
      const text = pickResidentLine
        ? pickResidentLine(hit.id, "greeting", { townHour: townState.townHour, weather: townState.weather })
        : (hit.data.residentDef?.dialogues?.greeting?.[0] || "欢迎光临！");
      pushBubble({ actorId: hit.id, style: "speech", text, emote: "heart", durationMs: 3600, priority: 4 });
      return;
    }
    if (hit.kind === "trophy") {
      callbacks.onSelectTrophy?.(hit.data);
      return;
    }
    if (hit.kind === "building") {
      callbacks.onSelectBuilding?.(hit.data);
    }
  }

  function onCanvasPointerMove(e) {
    if (camera.isInteracting()) return;
    const hit = pickAt(e.clientX, e.clientY);
    const prevKey = hoveredHit ? `${hoveredHit.kind}:${hoveredHit.id}` : "";
    const nextKey = hit && hit.kind !== "ground" ? `${hit.kind}:${hit.id}` : "";
    if (prevKey !== nextKey) {
      hoveredHit = hit && hit.kind !== "ground" ? hit : null;
      canvas.style.cursor = hoveredHit ? "pointer" : "grab";
      callbacks.onHoverChange?.(hoveredHit);
    }
  }

  function onCanvasPointerLeave() {
    if (hoveredHit) {
      hoveredHit = null;
      canvas.style.cursor = "";
      callbacks.onHoverChange?.(null);
    }
  }

  function resize() {
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width || canvas.clientWidth || 0));
    const h = Math.max(1, Math.round(rect.height || canvas.clientHeight || 0));
    const nextDpr = Math.min(2, (typeof window !== "undefined" && window.devicePixelRatio) || 1);
    const firstResize = canvasCssW === 0 || canvasCssH === 0;
    const prevW = canvasCssW;
    const prevH = canvasCssH;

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

    if (firstResize) {
      resetCamera(false);
    } else if (prevW > 0 && prevH > 0) {
      cam.x += (w - prevW) * 0.5;
      cam.y += (h - prevH) * 0.5;
      camera.clampToBounds();
    }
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

  const reducedMotionQuery = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
  function onReducedMotionChange(e) {
    reducedMotion = Boolean(e?.matches);
  }

  let resizeObserver = null;
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => {
      if (!destroyed) resize();
    });
    resizeObserver.observe(canvas);
  }

  // Boot initialization
  resizeOffscreenBuffers();
  rebuildAnimatedWaterList();
  camera.attach(canvas);
  canvas.addEventListener("click", onCanvasClick);
  canvas.addEventListener("pointermove", onCanvasPointerMove, { passive: true });
  canvas.addEventListener("pointerleave", onCanvasPointerLeave);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  reducedMotionQuery?.addEventListener?.("change", onReducedMotionChange);

  syncResidents();
  resize();
  if (typeof document === "undefined" || !document.hidden) {
    startLoop();
  }

  // ============================================================================
  // Public Engine API
  // ============================================================================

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
    canvas.removeEventListener("click", onCanvasClick);
    canvas.removeEventListener("pointermove", onCanvasPointerMove);
    canvas.removeEventListener("pointerleave", onCanvasPointerLeave);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    reducedMotionQuery?.removeEventListener?.("change", onReducedMotionChange);
    resizeObserver?.disconnect();
    anchors.clear();
    actors.clear();
    bubblesByActor.clear();
  }

  return {
    applySnapshot,
    applyEvent,
    playEncounterScript,
    triggerBoardReactions,
    triggerFireworks,
    triggerConfetti,
    pickAt,
    flyToNpc,
    flyToZone,
    flyToWorld(x, y, scale, opts) {
      camera.flyTo(x, y, scale, opts);
    },
    resetCamera,
    zoomBy(factor, opts) {
      camera.zoomBy(factor, opts);
    },
    getCamera() {
      return { x: cam.x, y: cam.y, scale: cam.scale };
    },
    setPinnedIds(ids) {
      pinnedIds.clear();
      if (ids) {
        for (const id of ids) pinnedIds.add(id);
      }
    },
    setSelectedNpcId(id) {
      selectedNpcId = id || null;
      scheduleViewportSummary();
    },
    setFocusedNpcId(id) {
      focusedNpcId = id || null;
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
    setAtlas,
    setMapSpec(nextSpec) {
      if (!nextSpec) return;
      mapSpec = nextSpec;
      pathfinder = createTownPathfinder(mapSpec);
      anchors = createAnchorReservationRegistry(mapSpec, pathfinder);
      resizeOffscreenBuffers();
      rebuildAnimatedWaterList();
      // Re-anchor existing actors safely onto new map
      for (const a of actors.values()) {
        const rec = anchors.reserve(a.id, {
          zone: a.zone,
          preferredSlotId: a.slotId,
          activity: a.activity,
          allowResidentSlot: a.kind === "resident",
        });
        a.reservation = rec;
        a.slotId = rec.slotId;
        a.x = rec.x;
        a.y = rec.y;
        a.path.length = 0;
        a.moving = false;
      }
      resetCamera(false);
    },
    setCallbacks(nextCallbacks) {
      callbacks = nextCallbacks || {};
    },
    getViewportSummary,
    getState() {
      return {
        ...townState,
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
      stopLoop();
      emitViewportSummaryNow();
    },
    resume() {
      paused = false;
      if (typeof document === "undefined" || !document.hidden) {
        startLoop();
      }
      emitViewportSummaryNow();
    },
    destroy,
  };
}
