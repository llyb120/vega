// 3/4 Front-Angled Manga/Comic Diorama Backdrop, Exterior Window Vistas,
// Projection Contract & Foreground Atmosphere Renderer for Vega 2.5D Office.
//
// Zero-GC 60fps Architecture:
//   - Locked 2048×1152 full-bleed 16:9 manga world space (0° yaw, ~32° pitch 3/4 view).
//   - Composites AI-illustrated theme backdrops (`getOffice25DBackdrop`) + dynamic time-of-day
//     & weather window panoramas (`getOffice25DVista`) with razor-sharp theme-authentic
//     architectural mullions redrawn cleanly on top.
//   - Applies dramatic north-exterior time-of-day color grading + live outdoor weather
//     (rain streaks, glass droplets, thunder bolts, snowflakes, roof/sill snow frost,
//     blowing leaves, sakura petals, rolling fog) STRICTLY clipped outside the north
//     curtain-wall facade, while keeping indoor building hallways dry & calmly lit and
//     keeping our lit office suite crisp, bright, and high-contrast at every hour.
//   - Provides pre-baked hand-inked architectural fallback shells mirroring all 4
//     modern office floor materials (Nordic pale terrazzo-ash, Kyoto warm limestone,
//     Loft polished concrete-terrazzo w/ brass inlay, Coastal architectural porcelain).
//   - STRICT PERFORMANCE RULE: Zero `ctx.shadowBlur`, zero per-frame gradient allocations,
//     zero per-frame array/object churn in hot draw loops.

import {
  getOffice25DBackdrop,
  getOffice25DProp,
  getOffice25DVista,
} from "./office-assets-25d.js";

// ============================================================================
// Locked 3/4 Projection Constants & Coordinate Helpers
// ============================================================================

export const WORLD_W = 2048;
export const WORLD_H = 1152;
export const ORIGIN_X = 196;
export const ORIGIN_Y = 168;
export const CELL_W = 36;
export const CELL_H = 34;
export const ELEV_Y = 38;

export const OUTER_RENDER_RECT = Object.freeze({
  minX: 0,
  maxX: WORLD_W,
  minY: 0,
  maxY: WORLD_H,
  width: WORLD_W,
  height: WORLD_H,
  centerX: WORLD_W * 0.5,
  centerY: WORLD_H * 0.5,
});

export const DIORAMA_BOUNDS = Object.freeze({
  minX: ORIGIN_X,
  maxX: ORIGIN_X + 46 * CELL_W, // 1852
  minY: ORIGIN_Y,
  maxY: ORIGIN_Y + 24 * CELL_H, // 984
  width: 46 * CELL_W, // 1656
  height: 24 * CELL_H, // 816
  centerX: ORIGIN_X + 23 * CELL_W, // 1024
  centerY: ORIGIN_Y + 12 * CELL_H, // 576
});

export const CORE_FOCUS_RECT = Object.freeze({
  minX: 340,
  maxX: 1708,
  minY: 240,
  maxY: 880,
  width: 1368,
  height: 640,
  centerX: 1024,
  centerY: 560,
});

// Active interior floor pixel rects derived directly from canonical grid
const MAIN_FLOOR_X0 = ORIGIN_X + 1 * CELL_W; // 232
const MAIN_FLOOR_X1 = ORIGIN_X + 37 * CELL_W; // 1528
const MAIN_FLOOR_W = MAIN_FLOOR_X1 - MAIN_FLOOR_X0; // 1296
const MAIN_FLOOR_Y0 = ORIGIN_Y + 5 * CELL_H; // 338
const MAIN_FLOOR_Y1 = ORIGIN_Y + 22 * CELL_H; // 916
const MAIN_FLOOR_H = MAIN_FLOOR_Y1 - MAIN_FLOOR_Y0; // 578

const ANNEX_OUTER_X0 = ORIGIN_X + 37 * CELL_W; // 1528
const ANNEX_OUTER_X1 = ORIGIN_X + 46 * CELL_W; // 1852
const ANNEX_OUTER_Y0 = ORIGIN_Y + 5 * CELL_H; // 338
const ANNEX_OUTER_Y1 = ORIGIN_Y + 13 * CELL_H; // 610
const ANNEX_FLOOR_X0 = ORIGIN_X + 38 * CELL_W; // 1564
const ANNEX_FLOOR_X1 = ORIGIN_X + 45 * CELL_W; // 1816
const ANNEX_FLOOR_Y0 = ORIGIN_Y + 6 * CELL_H; // 372
const ANNEX_FLOOR_Y1 = ORIGIN_Y + 12 * CELL_H; // 576

// Exterior cutaway shell boundaries matching all 4 pixel-aligned backdrops (2048×1152)
const SHELL_WEST_X = 214;
const SHELL_NORTH_Y = 150;
const SHELL_MAIN_EAST_X = 1546;
const SHELL_MAIN_SOUTH_Y = 964;
const SHELL_ANNEX_NORTH_Y = 224;
const SHELL_ANNEX_EAST_X = 1870;
const SHELL_ANNEX_SOUTH_Y = 646;

// Panoramic window apertures matching .tmp/blueprint_25d_guide.png (exact 6-bay ribbon + 2-pane annex window)
const NORTH_VISTA_RECT = Object.freeze({
  x: 256,
  y: 184,
  w: 1248, // 256..1504 (6 bays × 208px)
  h: 142, // 184..326
});

// Secondary exterior hallway windows on far west/east edges in coastal indoor backdrop
const COASTAL_HALL_WIN_RECTS = Object.freeze([
  Object.freeze({ x: 0, y: 184, w: 212, h: 132 }),
  Object.freeze({ x: 1872, y: 248, w: 176, h: 70 }),
]);

const BEDROOM_VISTA_RECT = Object.freeze({
  x: 1636,
  y: 248,
  w: 108, // 1636..1744 (2 panes × 54px)
  h: 78, // 248..326
});

export function gridToWorld25D(gx, gy, gz = 0) {
  return {
    x: ORIGIN_X + gx * CELL_W,
    y: ORIGIN_Y + gy * CELL_H - gz * ELEV_Y,
  };
}

export function worldToGrid25D(wx, wy) {
  return {
    gx: (wx - ORIGIN_X) / CELL_W,
    gy: (wy - ORIGIN_Y) / CELL_H,
  };
}

export function gridToWorld25DInto(gx, gy, gz = 0, out = { x: 0, y: 0 }) {
  out.x = ORIGIN_X + gx * CELL_W;
  out.y = ORIGIN_Y + gy * CELL_H - gz * ELEV_Y;
  return out;
}

// ============================================================================
// Pure Math, Color Helpers & Theme Architectural Palettes
// ============================================================================

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function mixRgbArr(a, b, t, out) {
  out[0] = a[0] + (b[0] - a[0]) * t;
  out[1] = a[1] + (b[1] - a[1]) * t;
  out[2] = a[2] + (b[2] - a[2]) * t;
  return out;
}

function mixRgbInto(dst, r, g, b, t) {
  dst[0] = dst[0] + (r - dst[0]) * t;
  dst[1] = dst[1] + (g - dst[1]) * t;
  dst[2] = dst[2] + (b - dst[2]) * t;
  return dst;
}

function rgbCss(arr, alpha = 1) {
  const r = clamp(Math.round(arr[0]), 0, 255);
  const g = clamp(Math.round(arr[1]), 0, 255);
  const b = clamp(Math.round(arr[2]), 0, 255);
  if (alpha >= 0.999) return `rgb(${r},${g},${b})`;
  return `rgba(${r},${g},${b},${clamp(alpha, 0, 1).toFixed(3)})`;
}

const MANGA_INK = "#2d2226";
const MANGA_INK_SOFT = "rgba(45, 34, 38, 0.48)";

const THEME_MANGA_PALETTES = Object.freeze({
  nordic: Object.freeze({
    ink: "#26282e",
    outerBg: "#d8e2e8",
    outerEave: "#aeb6bf",
    outerDeck: "#d4d8dc",
    outerDeckLine: "#b4bbc2",
    foliageA: "#628e68",
    foliageB: "#80aa82",
    foliageC: "#4a7152",
    wallTop: "#f7f8fa",
    wallMain: "#eef1f4",
    wallShade: "#dce1e7",
    baseboard: "#b8c0ca",
    // Sleek matte charcoal-graphite anodized aluminum curtain-wall frame
    windowFrame: "#383d46",
    windowFrameHi: "#6c7380",
    windowSill: "#c8ced6",
    // Cool pale Scandinavian terrazzo-ash modern studio floor
    planks: ["#f1f2f3", "#ebeef0", "#f5f6f7", "#e5e8ec", "#eef0f2"],
    plankSeam: "rgba(116, 126, 140, 0.22)",
    terrazzoChips: ["#cfd5dc", "#a6b0bc", "#ffffff", "#d8cbb8"],
    bedroomFloor: "#ece9e2",
    bedroomWall: "#f4f5f7",
    bedroomTrim: "#b4bec8",
    cutawayTop: "#d6dce2",
    cutawayFront: "#aeb7c2",
    cutawayDeep: "#7e8794",
    brass: "#c8a35a",
    brassHi: "#ead08c",
    signWood: "#3b4350",
    signTrim: "#9fb0c4",
    accent: "#2860e1",
  }),
  kyoto: Object.freeze({
    ink: "#2b2522",
    outerBg: "#d8e0d8",
    outerEave: "#9f978c",
    outerDeck: "#cfc9be",
    outerDeckLine: "#b0a89b",
    foliageA: "#58865e",
    foliageB: "#77a379",
    foliageC: "#416a48",
    wallTop: "#f6f3ec",
    wallMain: "#eee9df",
    wallShade: "#ddd6c8",
    baseboard: "#9e907e",
    // Sleek warm architectural dark-bronze aluminum curtain-wall frame
    windowFrame: "#483e36",
    windowFrameHi: "#7d6f63",
    windowSill: "#c4b8a6",
    // Modern honed warm limestone architectural floor slabs
    planks: ["#ede6d8", "#e7dfd0", "#f2ece0", "#e1d8c6", "#eae2d3"],
    plankSeam: "rgba(124, 112, 94, 0.24)",
    limestoneJoint: "#9e8e78",
    bedroomFloor: "#e8e0d0",
    bedroomWall: "#f3efe6",
    bedroomTrim: "#9e8e78",
    cutawayTop: "#d4ccc0",
    cutawayFront: "#b2a898",
    cutawayDeep: "#857c6f",
    brass: "#c69a52",
    brassHi: "#ebd088",
    signWood: "#4a4038",
    signTrim: "#c8ad7c",
    accent: "#3f7d58",
  }),
  loft: Object.freeze({
    ink: "#232228",
    outerBg: "#d2d7df",
    outerEave: "#93969e",
    outerDeck: "#bcb8b2",
    outerDeckLine: "#999590",
    foliageA: "#617b66",
    foliageB: "#7b947d",
    foliageC: "#48604d",
    wallTop: "#f0eee9",
    wallMain: "#e6e4de",
    wallShade: "#d2cfc8",
    baseboard: "#8a837b",
    // Sleek industrial matte black-iron steel curtain-wall frame
    windowFrame: "#2e3139",
    windowFrameHi: "#5b606e",
    windowSill: "#aba69f",
    // Polished warm-grey concrete & speckled terrazzo slabs w/ brass divider inlay
    planks: ["#dedad2", "#d8d3ca", "#e4e0d8", "#d1ccc2", "#dbd6ce"],
    plankSeam: "rgba(92, 88, 84, 0.22)",
    terrazzoBrass: "#c99b52",
    terrazzoChips: ["#b8ab9a", "#8a837c", "#f1ede5", "#c49674", "#6b686e"],
    bedroomFloor: "#dcd4c8",
    bedroomWall: "#ece9e2",
    bedroomTrim: "#8d8276",
    cutawayTop: "#c8c5be",
    cutawayFront: "#a3a09a",
    cutawayDeep: "#7a7874",
    brass: "#c99254",
    brassHi: "#e9c183",
    signWood: "#32353e",
    signTrim: "#cfa263",
    accent: "#c96f3b",
  }),
  coastal: Object.freeze({
    ink: "#222c38",
    outerBg: "#d1e4f2",
    outerEave: "#b9cad8",
    outerDeck: "#dce3ea",
    outerDeckLine: "#b8c5d1",
    foliageA: "#5f8c74",
    foliageB: "#7da88f",
    foliageC: "#48705c",
    wallTop: "#fafcfe",
    wallMain: "#f2f6fa",
    wallShade: "#dce5ef",
    baseboard: "#b8c9d8",
    // Sleek brushed marine-grade silver-blue aluminum curtain-wall frame
    windowFrame: "#587186",
    windowFrameHi: "#8ea8bd",
    windowSill: "#d6e0e9",
    // Bright coastal architectural porcelain tiles w/ soft sea-glass accents
    planks: ["#f4f7f9", "#edf2f6", "#f8fafc", "#e7eef3", "#f1f5f8"],
    plankSeam: "rgba(128, 146, 164, 0.24)",
    tileAccentA: "#a8cfde",
    tileAccentB: "#dce6ee",
    bedroomFloor: "#eef3f7",
    bedroomWall: "#f3f7fb",
    bedroomTrim: "#9cb5c7",
    cutawayTop: "#d7e1ea",
    cutawayFront: "#b4c4d4",
    cutawayDeep: "#879bb0",
    brass: "#c8b272",
    brassHi: "#ebd99c",
    signWood: "#354b60",
    signTrim: "#9bc1d8",
    accent: "#1f7bb6",
  }),
});

function getThemePalette(layout) {
  const id = layout?.themeId || "nordic";
  return THEME_MANGA_PALETTES[id] || THEME_MANGA_PALETTES.nordic;
}

// ============================================================================
// Constant Zero-GC Tables (Sky Palettes, Rainbow, Puddles, Shafts, Frost)
// ============================================================================

const RAINBOW_BANDS = Object.freeze([
  "rgba(255, 118, 118, 0.36)",
  "rgba(255, 184, 96, 0.34)",
  "rgba(255, 238, 112, 0.32)",
  "rgba(128, 224, 152, 0.32)",
  "rgba(116, 188, 255, 0.34)",
  "rgba(176, 138, 250, 0.32)",
]);

// Static floor sunlight shaft base geometries: [x0, y0, w, baseDrop, baseSlant]
const SUN_SHAFTS = Object.freeze([
  [264, MAIN_FLOOR_Y0, 194, 196, 76],
  [472, MAIN_FLOOR_Y0, 194, 196, 76],
  [680, MAIN_FLOOR_Y0, 194, 196, 76],
  [888, MAIN_FLOOR_Y0, 194, 196, 76],
  [1096, MAIN_FLOOR_Y0, 194, 196, 76],
  [1304, MAIN_FLOOR_Y0, 194, 196, 76],
  [BEDROOM_VISTA_RECT.x + 4, ANNEX_FLOOR_Y0, BEDROOM_VISTA_RECT.w - 8, 118, 44],
]);

// 4-stop anime sky palettes keyed by `${phase}|${skyMood}`: [top, mid, low, bot]
const SKY_GRADIENT_STOPS = Object.freeze({
  // CLEAR (sun, sparkle_sun, partly_cloudy, breeze, sakura_wind, rainbow_clear)
  "dawn|clear":    [[96, 120, 186], [218, 154, 176], [255, 188, 146], [255, 232, 186]],
  "day|clear":     [[58, 152, 234], [122, 198, 248], [186, 229, 254], [238, 249, 255]],
  "dusk|clear":    [[62, 56, 128],  [196, 84, 110],  [246, 134, 76],  [255, 206, 106]],
  "evening|clear": [[16, 26, 70],   [38, 50, 112],   [82, 70, 134],   [152, 98, 132]],
  "night|clear":   [[8, 15, 42],    [17, 32, 76],    [29, 52, 106],   [45, 74, 134]],

  // CLOUDY (overcast pale slate-silver)
  "dawn|cloudy":    [[112, 116, 144], [164, 150, 162], [202, 184, 184], [224, 210, 204]],
  "day|cloudy":     [[110, 128, 148], [150, 166, 184], [188, 198, 210], [216, 222, 230]],
  "dusk|cloudy":    [[76, 72, 100],   [138, 102, 108], [182, 136, 122], [206, 168, 144]],
  "evening|cloudy": [[22, 30, 56],    [42, 52, 82],    [68, 72, 100],   [98, 92, 112]],
  "night|cloudy":   [[10, 16, 32],    [20, 28, 52],    [32, 42, 68],    [46, 56, 82]],

  // FOG (overcast_mist, storm_fog)
  "dawn|fog":    [[138, 142, 164], [184, 178, 190], [216, 212, 218], [234, 230, 232]],
  "day|fog":     [[132, 148, 166], [176, 188, 200], [210, 218, 226], [232, 238, 242]],
  "dusk|fog":    [[92, 86, 114],   [150, 122, 126], [190, 160, 150], [214, 192, 180]],
  "evening|fog": [[34, 42, 68],    [62, 70, 96],    [94, 98, 122],   [124, 124, 144]],
  "night|fog":   [[16, 24, 44],    [32, 42, 68],    [50, 62, 88],    [72, 84, 108]],

  // RAIN (drizzle, rain)
  "dawn|rain":    [[72, 86, 120],  [114, 120, 146], [156, 152, 166], [184, 178, 186]],
  "day|rain":     [[62, 84, 112],  [94, 118, 146],  [132, 154, 178], [166, 184, 202]],
  "dusk|rain":    [[52, 56, 92],   [106, 84, 102],  [146, 110, 110], [176, 138, 128]],
  "evening|rain": [[14, 22, 48],   [28, 40, 74],    [48, 60, 94],    [70, 78, 110]],
  "night|rain":   [[6, 12, 28],    [14, 24, 50],    [24, 38, 68],    [36, 52, 84]],

  // STORM (thunder)
  "dawn|storm":    [[42, 50, 78],  [72, 76, 104],  [104, 104, 128], [134, 130, 148]],
  "day|storm":     [[36, 48, 72],  [58, 74, 102],  [90, 106, 134],  [124, 138, 162]],
  "dusk|storm":    [[34, 34, 64],  [72, 56, 80],   [106, 76, 88],   [136, 98, 98]],
  "evening|storm": [[10, 16, 36],  [22, 30, 58],   [36, 46, 76],    [54, 62, 92]],
  "night|storm":   [[4, 8, 22],    [10, 18, 40],   [18, 28, 56],    [28, 40, 72]],

  // SNOW (snow, sleet)
  "dawn|snow":    [[118, 136, 182], [186, 178, 204], [226, 212, 222], [244, 236, 240]],
  "day|snow":     [[114, 152, 192], [166, 196, 222], [210, 228, 244], [238, 246, 254]],
  "dusk|snow":    [[78, 86, 136],   [152, 130, 164], [208, 172, 182], [236, 208, 202]],
  "evening|snow": [[22, 34, 72],    [48, 64, 108],   [86, 98, 140],   [124, 132, 168]],
  "night|snow":   [[12, 22, 52],    [26, 44, 86],    [46, 70, 114],   [72, 96, 138]],
});

const LEAF_COLORS_DAY = Object.freeze(["#5e9658", "#7fb36a", "#a4c472", "#d8a654"]);
const LEAF_COLORS_DUSK = Object.freeze(["#c97b42", "#e29e52", "#9e6d44", "#ebb866"]);
const LEAF_COLORS_NIGHT = Object.freeze(["#385958", "#4b7270", "#5d847c", "#749288"]);

const VISTA_Y_BIAS = Object.freeze({
  city: 0.24,
  twilight_city: 0.34,
  bamboo: 0.28,
  ocean: 0.42,
});

// Zero-GC frozen RGB tuples for floor shade & procedural fallback vistas
const RGB_SHADE_NIGHT = Object.freeze([20, 34, 72]);
const RGB_SHADE_CLOUD = Object.freeze([68, 86, 118]);
const RGB_SEA_DAY_A = Object.freeze([74, 168, 218]);
const RGB_SEA_NIGHT_A = Object.freeze([18, 42, 84]);
const RGB_SEA_DUSK_A = Object.freeze([188, 102, 86]);
const RGB_SEA_DAY_B = Object.freeze([128, 206, 238]);
const RGB_SEA_NIGHT_B = Object.freeze([32, 62, 108]);
const RGB_HILL_DAY = Object.freeze([122, 166, 188]);
const RGB_HILL_NIGHT = Object.freeze([28, 44, 74]);
const RGB_PARK_HILL_DAY = Object.freeze([124, 166, 136]);
const RGB_PARK_HILL_NIGHT = Object.freeze([24, 44, 48]);
const RGB_STALK_DAY = Object.freeze([82, 138, 88]);
const RGB_STALK_NIGHT = Object.freeze([26, 56, 48]);
const RGB_LEAF_DAY = Object.freeze([112, 168, 106]);
const RGB_LEAF_NIGHT = Object.freeze([36, 70, 56]);
const RGB_TOWER_TWILIGHT_FAR = Object.freeze([126, 128, 158]);
const RGB_TOWER_DAY_FAR = Object.freeze([156, 182, 208]);
const RGB_TOWER_NIGHT_FAR = Object.freeze([22, 34, 66]);
const RGB_TOWER_TWILIGHT_NEAR = Object.freeze([104, 108, 140]);
const RGB_TOWER_DAY_NEAR = Object.freeze([136, 164, 194]);
const RGB_TOWER_NIGHT_NEAR = Object.freeze([16, 26, 54]);
const RGB_TREE_DAY = Object.freeze([102, 152, 108]);
const RGB_TREE_NIGHT = Object.freeze([24, 46, 50]);
const RGB_TREE_HI_DAY = Object.freeze([136, 182, 130]);
const RGB_TREE_HI_NIGHT = Object.freeze([34, 62, 60]);

// ============================================================================
// Lighting & Weather Computation (5 Day Phases × All Weathers & Aliases)
// ============================================================================

const lightingScratch = {
  phase: "day",
  weatherKey: "sun",
  skyMood: "clear",
  townHour: 11,
  nightFactor: 0,
  duskFactor: 0,
  dawnFactor: 0,
  lampIntensity: 0,
  sunAlpha: 0.22,
  shadeFloorAlpha: 0,
  rainIntensity: 0,
  snowIntensity: 0,
  leafIntensity: 0,
  cloudDensity: 0.35,
  windStrength: 0.2,
  fogAlpha: 0,
  hasRainbow: false,
  isSparkle: false,
  hasSakura: false,
  hasThunder: false,
  skyTop: [58, 152, 234],
  skyMid: [122, 198, 248],
  skyLow: [186, 229, 254],
  skyBot: [238, 249, 255],
  vistaAlpha: 0.9,
  vistaTint: [255, 255, 255],
  vistaTintAlpha: 0,
  vistaMultiply: [255, 255, 255],
  vistaMultiplyAlpha: 0,
  outdoorColor: [255, 255, 255],
  outdoorAlpha: 0,
  outdoorSkyColor: [255, 255, 255],
  outdoorSkyAlpha: 0,
  gradeColor: [255, 248, 236],
  gradeAlpha: 0,
  sunColor: [255, 242, 204],
};

const _tmpRgbA = [0, 0, 0];
const _tmpRgbB = [0, 0, 0];

function resolvePhase(dayPhase, townHour) {
  if (
    dayPhase === "dawn" ||
    dayPhase === "day" ||
    dayPhase === "dusk" ||
    dayPhase === "evening" ||
    dayPhase === "night"
  ) {
    return dayPhase;
  }
  const h = ((Number(townHour) || 11) % 24 + 24) % 24;
  if (h >= 5.5 && h < 8.5) return "dawn";
  if (h >= 8.5 && h < 17.0) return "day";
  if (h >= 17.0 && h < 19.5) return "dusk";
  if (h >= 19.5 && h < 21.5) return "evening";
  return "night";
}

function normalizeWeatherKey(raw) {
  const w = typeof raw === "string" ? raw.trim().toLowerCase() : "sun";
  if (!w || w === "clear" || w === "sunny") return "sun";
  if (w === "overcast") return "cloudy";
  if (w === "fog" || w === "mist") return "overcast_mist";
  if (w === "shower" || w === "showers") return "rain";
  if (w === "storm" || w === "thunderstorm") return "thunder";
  if (w === "wind" || w === "windy") return "breeze";
  if (w === "sleet") return "sleet";
  return w;
}

function copyRgb3(dst, src) {
  dst[0] = src[0];
  dst[1] = src[1];
  dst[2] = src[2];
}

export function computeMangaLighting25D(dayPhase, townHour = 11, weather = "sun", out = lightingScratch) {
  const phase = resolvePhase(dayPhase, townHour);
  const w = normalizeWeatherKey(weather);

  out.phase = phase;
  out.weatherKey = w;
  out.townHour = Number.isFinite(Number(townHour)) ? Number(townHour) : 11;

  // 1. Base time-of-day lighting curves (dramatic exterior windows/sky, crisp high-contrast lit indoor suite!)
  if (phase === "dawn") {
    out.nightFactor = 0.14;
    out.duskFactor = 0.0;
    out.dawnFactor = 0.90;
    out.lampIntensity = 0.24;
    out.vistaAlpha = 0.84;
    out.vistaMultiply[0] = 255; out.vistaMultiply[1] = 204; out.vistaMultiply[2] = 178;
    out.vistaMultiplyAlpha = 0.44;
    out.vistaTint[0] = 255; out.vistaTint[1] = 196; out.vistaTint[2] = 164;
    out.vistaTintAlpha = 0.22;
    out.outdoorColor[0] = 255; out.outdoorColor[1] = 176; out.outdoorColor[2] = 148;
    out.outdoorAlpha = 0.28;
    out.outdoorSkyColor[0] = 236; out.outdoorSkyColor[1] = 166; out.outdoorSkyColor[2] = 178;
    out.outdoorSkyAlpha = 0.40;
    out.gradeColor[0] = 255; out.gradeColor[1] = 208; out.gradeColor[2] = 174;
    out.gradeAlpha = 0.032;
    out.sunColor[0] = 255; out.sunColor[1] = 216; out.sunColor[2] = 174;
  } else if (phase === "dusk") {
    out.nightFactor = 0.34;
    out.duskFactor = 0.95;
    out.dawnFactor = 0.0;
    out.lampIntensity = 0.58;
    out.vistaAlpha = 0.82;
    out.vistaMultiply[0] = 242; out.vistaMultiply[1] = 132; out.vistaMultiply[2] = 86;
    out.vistaMultiplyAlpha = 0.56;
    out.vistaTint[0] = 250; out.vistaTint[1] = 128; out.vistaTint[2] = 74;
    out.vistaTintAlpha = 0.28;
    out.outdoorColor[0] = 236; out.outdoorColor[1] = 108; out.outdoorColor[2] = 52;
    out.outdoorAlpha = 0.36;
    out.outdoorSkyColor[0] = 204; out.outdoorSkyColor[1] = 88; out.outdoorSkyColor[2] = 108;
    out.outdoorSkyAlpha = 0.56;
    out.gradeColor[0] = 246; out.gradeColor[1] = 156; out.gradeColor[2] = 102;
    out.gradeAlpha = 0.048;
    out.sunColor[0] = 255; out.sunColor[1] = 176; out.sunColor[2] = 102;
  } else if (phase === "evening") {
    out.nightFactor = 0.72;
    out.duskFactor = 0.24;
    out.dawnFactor = 0.0;
    out.lampIntensity = 0.88;
    out.vistaAlpha = 0.72;
    out.vistaMultiply[0] = 44; out.vistaMultiply[1] = 60; out.vistaMultiply[2] = 132;
    out.vistaMultiplyAlpha = 0.72;
    out.vistaTint[0] = 30; out.vistaTint[1] = 42; out.vistaTint[2] = 94;
    out.vistaTintAlpha = 0.38;
    out.outdoorColor[0] = 22; out.outdoorColor[1] = 36; out.outdoorColor[2] = 94;
    out.outdoorAlpha = 0.50;
    out.outdoorSkyColor[0] = 26; out.outdoorSkyColor[1] = 38; out.outdoorSkyColor[2] = 98;
    out.outdoorSkyAlpha = 0.68;
    out.gradeColor[0] = 28; out.gradeColor[1] = 40; out.gradeColor[2] = 82;
    out.gradeAlpha = 0.072;
    out.sunColor[0] = 255; out.sunColor[1] = 216; out.sunColor[2] = 152;
  } else if (phase === "night") {
    out.nightFactor = 0.96;
    out.duskFactor = 0.0;
    out.dawnFactor = 0.0;
    out.lampIntensity = 1.0;
    out.vistaAlpha = 0.56;
    out.vistaMultiply[0] = 20; out.vistaMultiply[1] = 36; out.vistaMultiply[2] = 86;
    out.vistaMultiplyAlpha = 0.86;
    out.vistaTint[0] = 12; out.vistaTint[1] = 24; out.vistaTint[2] = 64;
    out.vistaTintAlpha = 0.48;
    out.outdoorColor[0] = 10; out.outdoorColor[1] = 22; out.outdoorColor[2] = 58;
    out.outdoorAlpha = 0.62;
    out.outdoorSkyColor[0] = 10; out.outdoorSkyColor[1] = 20; out.outdoorSkyColor[2] = 56;
    out.outdoorSkyAlpha = 0.80;
    out.gradeColor[0] = 18; out.gradeColor[1] = 30; out.gradeColor[2] = 66;
    out.gradeAlpha = 0.098;
    out.sunColor[0] = 186; out.sunColor[1] = 210; out.sunColor[2] = 255;
  } else {
    // day
    out.nightFactor = 0;
    out.duskFactor = 0;
    out.dawnFactor = 0;
    out.lampIntensity = 0.05;
    out.vistaAlpha = 0.92;
    out.vistaMultiply[0] = 255; out.vistaMultiply[1] = 255; out.vistaMultiply[2] = 255;
    out.vistaMultiplyAlpha = 0.0;
    out.vistaTint[0] = 255; out.vistaTint[1] = 252; out.vistaTint[2] = 244;
    out.vistaTintAlpha = 0.02;
    out.outdoorColor[0] = 255; out.outdoorColor[1] = 252; out.outdoorColor[2] = 244;
    out.outdoorAlpha = 0.0;
    out.outdoorSkyColor[0] = 126; out.outdoorSkyColor[1] = 196; out.outdoorSkyColor[2] = 248;
    out.outdoorSkyAlpha = 0.08;
    out.gradeColor[0] = 255; out.gradeColor[1] = 250; out.gradeColor[2] = 238;
    out.gradeAlpha = 0.0;
    out.sunColor[0] = 255; out.sunColor[1] = 242; out.sunColor[2] = 198;
  }

  // 2. Weather modifiers across all 13 TownWeatherId values + aliases
  out.skyMood = "clear";
  out.rainIntensity = 0;
  out.snowIntensity = 0;
  out.leafIntensity = 0;
  out.cloudDensity = 0.28;
  out.windStrength = 0.22;
  out.fogAlpha = 0;
  out.hasRainbow = false;
  out.isSparkle = false;
  out.hasSakura = false;
  out.hasThunder = false;

  let sunMul = 1.0;
  let forceNoSun = false;
  let floorShade = 0;

  switch (w) {
    case "sparkle_sun":
      out.isSparkle = true;
      out.cloudDensity = 0.22;
      sunMul = 1.28;
      break;
    case "sun":
      out.cloudDensity = 0.28;
      sunMul = 1.05;
      break;
    case "partly_cloudy":
      out.cloudDensity = 0.58;
      sunMul = 0.56;
      break;
    case "breeze":
      out.windStrength = 0.88;
      out.leafIntensity = 0.92;
      out.cloudDensity = 0.44;
      sunMul = 0.92;
      break;
    case "cloudy":
      out.skyMood = "cloudy";
      out.cloudDensity = 0.92;
      forceNoSun = true;
      floorShade = 0.14;
      out.lampIntensity = Math.max(out.lampIntensity, 0.24);
      if (out.nightFactor < 0.5) {
        out.vistaMultiply[0] = 178; out.vistaMultiply[1] = 190; out.vistaMultiply[2] = 206;
        out.vistaMultiplyAlpha = Math.max(out.vistaMultiplyAlpha, 0.48);
        out.vistaTint[0] = 176; out.vistaTint[1] = 188; out.vistaTint[2] = 202;
        out.vistaTintAlpha = Math.max(out.vistaTintAlpha, 0.24);
        mixRgbInto(out.outdoorColor, 122, 140, 162, out.outdoorAlpha > 0.05 ? 0.55 : 1.0);
        out.outdoorAlpha = Math.max(out.outdoorAlpha, 0.24);
        mixRgbInto(out.outdoorSkyColor, 132, 148, 168, 0.72);
        out.outdoorSkyAlpha = Math.max(out.outdoorSkyAlpha, 0.42);
      }
      out.gradeColor[0] = 112; out.gradeColor[1] = 128; out.gradeColor[2] = 152;
      out.gradeAlpha = Math.max(out.gradeAlpha, 0.025);
      break;
    case "overcast_mist":
      out.skyMood = "fog";
      out.cloudDensity = 0.85;
      out.fogAlpha = 0.52;
      forceNoSun = true;
      floorShade = 0.16;
      out.lampIntensity = Math.max(out.lampIntensity, 0.30);
      if (out.nightFactor < 0.5) {
        out.vistaMultiply[0] = 186; out.vistaMultiply[1] = 196; out.vistaMultiply[2] = 208;
        out.vistaMultiplyAlpha = Math.max(out.vistaMultiplyAlpha, 0.36);
        mixRgbInto(out.outdoorColor, 196, 208, 222, out.outdoorAlpha > 0.05 ? 0.55 : 1.0);
        out.outdoorAlpha = Math.max(out.outdoorAlpha, 0.32);
        mixRgbInto(out.outdoorSkyColor, 186, 198, 212, 0.75);
        out.outdoorSkyAlpha = Math.max(out.outdoorSkyAlpha, 0.48);
      }
      out.gradeColor[0] = 128; out.gradeColor[1] = 142; out.gradeColor[2] = 162;
      out.gradeAlpha = Math.max(out.gradeAlpha, 0.030);
      break;
    case "drizzle":
      out.skyMood = "rain";
      out.rainIntensity = 0.52;
      out.cloudDensity = 0.90;
      out.windStrength = 0.45;
      forceNoSun = true;
      floorShade = 0.17;
      out.lampIntensity = Math.max(out.lampIntensity, 0.38);
      if (out.nightFactor < 0.5) {
        out.vistaMultiply[0] = 128; out.vistaMultiply[1] = 152; out.vistaMultiply[2] = 184;
        out.vistaMultiplyAlpha = Math.max(out.vistaMultiplyAlpha, 0.54);
        out.vistaTint[0] = 114; out.vistaTint[1] = 142; out.vistaTint[2] = 176;
        out.vistaTintAlpha = Math.max(out.vistaTintAlpha, 0.26);
        mixRgbInto(out.outdoorColor, 84, 110, 144, out.outdoorAlpha > 0.05 ? 0.52 : 1.0);
        out.outdoorAlpha = Math.max(out.outdoorAlpha, 0.28);
        mixRgbInto(out.outdoorSkyColor, 94, 118, 150, 0.72);
        out.outdoorSkyAlpha = Math.max(out.outdoorSkyAlpha, 0.48);
      }
      out.gradeColor[0] = 88; out.gradeColor[1] = 112; out.gradeColor[2] = 146;
      out.gradeAlpha = Math.max(out.gradeAlpha, 0.035);
      break;
    case "rain":
      out.skyMood = "rain";
      out.rainIntensity = 0.88;
      out.cloudDensity = 0.96;
      out.windStrength = 0.68;
      out.leafIntensity = 0.24;
      forceNoSun = true;
      floorShade = 0.20;
      out.lampIntensity = Math.max(out.lampIntensity, 0.52);
      if (out.nightFactor < 0.5) {
        mixRgbInto(out.vistaMultiply, 92, 122, 164, out.duskFactor > 0.4 ? 0.55 : 1.0);
        out.vistaMultiplyAlpha = Math.max(out.vistaMultiplyAlpha, 0.64);
        mixRgbInto(out.vistaTint, 84, 114, 156, out.duskFactor > 0.4 ? 0.52 : 1.0);
        out.vistaTintAlpha = Math.max(out.vistaTintAlpha, 0.34);
        mixRgbInto(out.outdoorColor, 58, 86, 126, out.duskFactor > 0.4 ? 0.50 : 1.0);
        out.outdoorAlpha = Math.max(out.outdoorAlpha, 0.38);
        mixRgbInto(out.outdoorSkyColor, 68, 94, 134, out.duskFactor > 0.4 ? 0.55 : 0.85);
        out.outdoorSkyAlpha = Math.max(out.outdoorSkyAlpha, 0.58);
      } else {
        out.outdoorAlpha = Math.max(out.outdoorAlpha, 0.62);
      }
      if (out.nightFactor < 0.5) {
        mixRgbInto(out.gradeColor, 72, 98, 138, out.duskFactor > 0.4 ? 0.45 : 1.0);
        out.gradeAlpha = Math.max(out.gradeAlpha, 0.042);
      }
      break;
    case "thunder":
      out.skyMood = "storm";
      out.rainIntensity = 1.0;
      out.cloudDensity = 1.0;
      out.windStrength = 1.0;
      out.leafIntensity = 0.45;
      out.hasThunder = true;
      forceNoSun = true;
      floorShade = 0.24;
      out.lampIntensity = Math.max(out.lampIntensity, 0.68);
      out.vistaMultiply[0] = 56; out.vistaMultiply[1] = 74; out.vistaMultiply[2] = 114;
      out.vistaMultiplyAlpha = Math.max(out.vistaMultiplyAlpha, 0.76);
      out.vistaTint[0] = 42; out.vistaTint[1] = 58; out.vistaTint[2] = 98;
      out.vistaTintAlpha = Math.max(out.vistaTintAlpha, 0.42);
      mixRgbInto(out.outdoorColor, 30, 44, 80, 0.82);
      out.outdoorAlpha = Math.max(out.outdoorAlpha, 0.52);
      out.outdoorSkyColor[0] = 32; out.outdoorSkyColor[1] = 44; out.outdoorSkyColor[2] = 78;
      out.outdoorSkyAlpha = Math.max(out.outdoorSkyAlpha, 0.72);
      if (out.nightFactor < 0.6) {
        out.gradeColor[0] = 44; out.gradeColor[1] = 60; out.gradeColor[2] = 98;
        out.gradeAlpha = Math.max(out.gradeAlpha, 0.058);
      }
      break;
    case "snow":
      out.skyMood = "snow";
      out.snowIntensity = 0.95;
      out.cloudDensity = 0.74;
      out.windStrength = 0.48;
      forceNoSun = true;
      floorShade = 0.15;
      out.lampIntensity = Math.max(out.lampIntensity, 0.36);
      if (out.nightFactor < 0.5) {
        out.vistaMultiply[0] = 198; out.vistaMultiply[1] = 218; out.vistaMultiply[2] = 240;
        out.vistaMultiplyAlpha = Math.max(out.vistaMultiplyAlpha, 0.40);
        out.vistaTint[0] = 212; out.vistaTint[1] = 230; out.vistaTint[2] = 248;
        out.vistaTintAlpha = Math.max(out.vistaTintAlpha, 0.24);
        mixRgbInto(out.outdoorColor, 182, 208, 236, out.outdoorAlpha > 0.05 ? 0.55 : 1.0);
        out.outdoorAlpha = Math.max(out.outdoorAlpha, 0.26);
        mixRgbInto(out.outdoorSkyColor, 172, 200, 228, 0.72);
        out.outdoorSkyAlpha = Math.max(out.outdoorSkyAlpha, 0.42);
      } else {
        out.outdoorColor[0] = 18; out.outdoorColor[1] = 34; out.outdoorColor[2] = 72;
        out.outdoorAlpha = Math.max(out.outdoorAlpha, 0.54);
      }
      if (out.nightFactor < 0.5) {
        out.gradeColor[0] = 166; out.gradeColor[1] = 192; out.gradeColor[2] = 224;
        out.gradeAlpha = Math.max(out.gradeAlpha, 0.025);
      }
      break;
    case "sleet":
      out.skyMood = "snow";
      out.snowIntensity = 0.74;
      out.rainIntensity = 0.45;
      out.cloudDensity = 0.88;
      out.windStrength = 0.62;
      forceNoSun = true;
      floorShade = 0.18;
      out.lampIntensity = Math.max(out.lampIntensity, 0.44);
      if (out.nightFactor < 0.5) {
        out.vistaMultiply[0] = 154; out.vistaMultiply[1] = 176; out.vistaMultiply[2] = 204;
        out.vistaMultiplyAlpha = Math.max(out.vistaMultiplyAlpha, 0.50);
        mixRgbInto(out.outdoorColor, 126, 152, 184, 0.78);
        out.outdoorAlpha = Math.max(out.outdoorAlpha, 0.30);
      }
      break;
    case "sakura_wind":
      out.hasSakura = true;
      out.windStrength = 0.76;
      out.cloudDensity = 0.36;
      sunMul = 0.96;
      break;
    case "rainbow_clear":
      out.hasRainbow = true;
      out.isSparkle = true;
      out.cloudDensity = 0.34;
      sunMul = 1.18;
      break;
    case "storm_fog":
      out.skyMood = "fog";
      out.fogAlpha = 0.64;
      out.rainIntensity = 0.40;
      out.cloudDensity = 0.95;
      out.windStrength = 0.65;
      forceNoSun = true;
      floorShade = 0.22;
      out.lampIntensity = Math.max(out.lampIntensity, 0.54);
      out.vistaMultiply[0] = 94; out.vistaMultiply[1] = 92; out.vistaMultiply[2] = 132;
      out.vistaMultiplyAlpha = Math.max(out.vistaMultiplyAlpha, 0.60);
      out.vistaTint[0] = 104; out.vistaTint[1] = 100; out.vistaTint[2] = 138;
      out.vistaTintAlpha = Math.max(out.vistaTintAlpha, 0.38);
      mixRgbInto(out.outdoorColor, 76, 82, 118, 0.80);
      out.outdoorAlpha = Math.max(out.outdoorAlpha, 0.46);
      out.outdoorSkyColor[0] = 82; out.outdoorSkyColor[1] = 84; out.outdoorSkyColor[2] = 118;
      out.outdoorSkyAlpha = Math.max(out.outdoorSkyAlpha, 0.62);
      if (out.nightFactor < 0.6) {
        out.gradeColor[0] = 74; out.gradeColor[1] = 80; out.gradeColor[2] = 114;
        out.gradeAlpha = Math.max(out.gradeAlpha, 0.048);
      }
      break;
    default:
      break;
  }

  // 3. Populate 4-stop anime sky colors from pre-frozen phase × skyMood palette
  const skyKey = `${phase}|${out.skyMood}`;
  const stops = SKY_GRADIENT_STOPS[skyKey] || SKY_GRADIENT_STOPS["day|clear"];
  copyRgb3(out.skyTop, stops[0]);
  copyRgb3(out.skyMid, stops[1]);
  copyRgb3(out.skyLow, stops[2]);
  copyRgb3(out.skyBot, stops[3]);

  // 4. Floor sunlight shafts: bright on clear day/dusk/dawn, VANISH completely on overcast/rain/snow/fog/evening/night
  if (forceNoSun || phase === "evening" || phase === "night") {
    out.sunAlpha = 0;
  } else {
    const phaseBase = phase === "dusk" ? 0.25 : phase === "dawn" ? 0.20 : 0.24;
    out.sunAlpha = clamp(phaseBase * sunMul, 0, 0.32);
  }

  // Soft floor shade neutralization when no sunlight enters (softens baked daytime streaks on backdrop)
  if (out.sunAlpha <= 0.005) {
    const nightShade = phase === "night" ? 0.26 : phase === "evening" ? 0.20 : 0;
    out.shadeFloorAlpha = Math.max(floorShade, nightShade);
  } else {
    out.shadeFloorAlpha = 0;
  }

  return out;
}

// ============================================================================
// Offscreen Caches (Lazy, 100% Node-Safe, Zero Per-Frame Allocations)
// ============================================================================

function createOffscreen(w, h) {
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.ceil(w));
    canvas.height = Math.max(1, Math.ceil(h));
    const ctx = canvas.getContext?.("2d");
    if (ctx) return { canvas, ctx };
  }
  return null;
}

// Probe once per HTMLImageElement whether the AI backdrop has transparent window cutouts
const backdropAlphaProbeCache = new WeakMap();
let probeCanvas = null;

function hasTransparentNorthWindows(img) {
  if (!img || !img.complete || !(img.naturalWidth > 0)) return false;
  const cached = backdropAlphaProbeCache.get(img);
  if (cached !== undefined) return cached;
  if (typeof document === "undefined") {
    backdropAlphaProbeCache.set(img, false);
    return false;
  }
  try {
    if (!probeCanvas) probeCanvas = createOffscreen(4, 1);
    if (!probeCanvas) {
      backdropAlphaProbeCache.set(img, false);
      return false;
    }
    const g = probeCanvas.ctx;
    g.clearRect(0, 0, 4, 1);
    const sx0 = Math.floor((440 / WORLD_W) * img.naturalWidth);
    const sx1 = Math.floor((880 / WORLD_W) * img.naturalWidth);
    const sx2 = Math.floor((1320 / WORLD_W) * img.naturalWidth);
    const sy = Math.floor((232 / WORLD_H) * img.naturalHeight);
    g.drawImage(img, sx0, sy, 1, 1, 0, 0, 1, 1);
    g.drawImage(img, sx1, sy, 1, 1, 1, 0, 1, 1);
    g.drawImage(img, sx2, sy, 1, 1, 2, 0, 1, 1);
    const data = g.getImageData(0, 0, 3, 1).data;
    const avgAlpha = (data[3] + data[7] + data[11]) / 3;
    const isTransparent = avgAlpha < 200;
    backdropAlphaProbeCache.set(img, isTransparent);
    return isTransparent;
  } catch {
    backdropAlphaProbeCache.set(img, false);
    return false;
  }
}

// Pre-baked 1×64 anime sky gradient strips (created ONCE lazily per phase|skyMood, ZERO per-frame gradients!)
const skyStripCache = new Map();
const skyVeilStripCache = new Map();

function getOrBakeSkyStrip(phase, skyMood, lit) {
  const key = `${phase}|${skyMood}`;
  const cached = skyStripCache.get(key);
  if (cached !== undefined) return cached;
  const off = createOffscreen(1, 64);
  if (!off) {
    skyStripCache.set(key, null);
    return null;
  }
  const c = off.ctx;
  const grad = c.createLinearGradient(0, 0, 0, 64);
  grad.addColorStop(0.0, rgbCss(lit.skyTop));
  grad.addColorStop(0.38, rgbCss(lit.skyMid));
  grad.addColorStop(0.72, rgbCss(lit.skyLow));
  grad.addColorStop(1.0, rgbCss(lit.skyBot));
  c.fillStyle = grad;
  c.fillRect(0, 0, 1, 64);
  skyStripCache.set(key, off.canvas);
  return off.canvas;
}

// Pre-baked 1×64 upper-sky atmospheric veil that blends the top sky cleanly into the lower skyline/sea
function getOrBakeSkyVeilStrip(phase, skyMood, lit) {
  const key = `${phase}|${skyMood}`;
  const cached = skyVeilStripCache.get(key);
  if (cached !== undefined) return cached;
  const off = createOffscreen(1, 64);
  if (!off) {
    skyVeilStripCache.set(key, null);
    return null;
  }
  const c = off.ctx;
  const topA =
    phase === "night"
      ? 0.92
      : phase === "evening"
        ? 0.84
        : phase === "dusk"
          ? 0.78
          : skyMood === "storm"
            ? 0.84
            : skyMood === "rain" || skyMood === "fog"
              ? 0.74
              : skyMood === "cloudy" || skyMood === "snow"
                ? 0.64
                : phase === "dawn"
                  ? 0.66
                  : 0.42;
  const midA = topA * 0.44;
  const grad = c.createLinearGradient(0, 0, 0, 64);
  grad.addColorStop(0.0, rgbCss(lit.skyTop, topA));
  grad.addColorStop(0.36, rgbCss(lit.skyMid, midA));
  grad.addColorStop(0.62, rgbCss(lit.skyLow, 0.0));
  grad.addColorStop(1.0, rgbCss(lit.skyBot, 0.0));
  c.fillStyle = grad;
  c.fillRect(0, 0, 1, 64);
  skyVeilStripCache.set(key, off.canvas);
  return off.canvas;
}

// Pre-baked soft radial glow stamps (created ONCE lazily in browser, ZERO per-frame gradients!)
let warmGlowStamp = null;
let coolGlowStamp = null;

function buildRadialStamp(r, g, b) {
  const size = 128;
  const half = size * 0.5;
  const off = createOffscreen(size, size);
  if (!off) return null;
  const c = off.ctx;
  const grad = c.createRadialGradient(half, half, 2, half, half, half);
  grad.addColorStop(0.0, `rgba(${r},${g},${b},0.92)`);
  grad.addColorStop(0.32, `rgba(${r},${g},${b},0.46)`);
  grad.addColorStop(0.68, `rgba(${r},${g},${b},0.14)`);
  grad.addColorStop(1.0, `rgba(${r},${g},${b},0.0)`);
  c.fillStyle = grad;
  c.fillRect(0, 0, size, size);
  return off.canvas;
}

function getWarmGlowStamp() {
  if (!warmGlowStamp) warmGlowStamp = buildRadialStamp(255, 206, 128);
  return warmGlowStamp;
}

function getCoolGlowStamp() {
  if (!coolGlowStamp) coolGlowStamp = buildRadialStamp(148, 204, 255);
  return coolGlowStamp;
}

// Pre-baked fallback manga studio shell per themeId (1 drawImage per frame when AI backdrop is loading)
const fallbackShellCache = new Map();

function getOrBakeFallbackShell(themeId, pal) {
  const cached = fallbackShellCache.get(themeId);
  if (cached) return cached;
  const off = createOffscreen(WORLD_W, WORLD_H);
  if (!off) return null;
  paintMangaArchitecturalShell(off.ctx, pal, themeId);
  fallbackShellCache.set(themeId, off.canvas);
  return off.canvas;
}

// ============================================================================
// Seamless Hand-Inked Manga Architectural Fallback Shell (4 Floor Materials!)
// ============================================================================

function drawInkRect(ctx, x, y, w, h, fill, stroke = null, lw = 1.6) {
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fillRect(x, y, w, h);
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lw;
    ctx.strokeRect(x, y, w, h);
  }
}

function paintWoodPlankFloor(ctx, x0, y0, w, h, pal) {
  ctx.fillStyle = pal.planks[0];
  ctx.fillRect(x0, y0, w, h);
  const plankH = 18;
  const plankW = 114;
  const x1 = x0 + w;
  const y1 = y0 + h;
  let rowIdx = 0;
  for (let y = y0; y < y1; y += plankH, rowIdx++) {
    const ph = Math.min(plankH, y1 - y);
    const offset = (rowIdx % 3) * 38;
    for (let x = x0 - offset; x < x1; x += plankW) {
      const px0 = Math.max(x0, x);
      const px1 = Math.min(x1, x + plankW);
      if (px1 <= px0) continue;
      const hash = ((rowIdx * 17 + Math.floor((x + 200) / plankW) * 31) >>> 0) % pal.planks.length;
      ctx.fillStyle = pal.planks[hash];
      ctx.fillRect(px0, y, px1 - px0, ph);
    }
  }
  ctx.strokeStyle = pal.plankSeam;
  ctx.lineWidth = 0.9;
  ctx.beginPath();
  for (let y = y0 + plankH; y < y1; y += plankH) {
    ctx.moveTo(x0, y);
    ctx.lineTo(x1, y);
  }
  rowIdx = 0;
  for (let y = y0; y < y1; y += plankH, rowIdx++) {
    const y2 = Math.min(y1, y + plankH);
    const offset = (rowIdx % 3) * 38;
    for (let x = x0 + plankW - offset; x < x1; x += plankW) {
      if (x > x0 && x < x1) {
        ctx.moveTo(x, y);
        ctx.lineTo(x, y2);
      }
    }
  }
  ctx.stroke();
}

function paintNordicTerrazzoAshFloor(ctx, x0, y0, w, h, pal) {
  // Cool pale Scandinavian architectural terrazzo-ash wide planks & light stone micro-fleck
  paintWoodPlankFloor(ctx, x0, y0, w, h, pal);
  const chips = pal.terrazzoChips || ["#cfd5dc", "#a6b0bc", "#ffffff", "#d8cbb8"];
  ctx.globalAlpha = 0.32;
  for (let k = 0; k < 140; k++) {
    const seed = (k * 131 + 17) >>> 0;
    const fx = x0 + 12 + ((seed * 47) % Math.max(1, Math.floor(w - 24)));
    const fy = y0 + 12 + ((seed * 83 + k * 29) % Math.max(1, Math.floor(h - 24)));
    ctx.fillStyle = chips[seed % chips.length];
    ctx.fillRect(fx, fy, 2.2, 1.8);
  }
  ctx.globalAlpha = 1;
}

function paintWarmLimestoneFloor(ctx, x0, y0, w, h, pal) {
  // Modern honed warm architectural limestone slabs (minimalist tech-zen studio)
  const cols = 6;
  const rows = 4;
  const sw = w / cols;
  const sh = h / rows;

  for (let r = 0; r < rows; r++) {
    const rowOff = (r % 2) * (sw * 0.5);
    for (let c = -1; c <= cols; c++) {
      const sx = Math.max(x0, x0 + c * sw + rowOff);
      const sx1 = Math.min(x0 + w, x0 + (c + 1) * sw + rowOff);
      if (sx1 <= sx) continue;
      const sy = y0 + r * sh;
      ctx.fillStyle = pal.planks[((r * 5 + (c + 2) * 3) >>> 0) % pal.planks.length];
      ctx.fillRect(sx, sy, sx1 - sx, sh);

      // Subtle architectural limestone mineral streak
      ctx.fillStyle = "rgba(164, 150, 130, 0.12)";
      ctx.fillRect(sx + 10, sy + sh * 0.35 + (r % 2) * 8, (sx1 - sx) * 0.62, 3);
    }
  }

  // Crisp minimalist architectural grout joints
  ctx.strokeStyle = pal.plankSeam;
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  for (let r = 1; r < rows; r++) {
    const gy = y0 + r * sh;
    ctx.moveTo(x0, gy);
    ctx.lineTo(x0 + w, gy);
  }
  for (let r = 0; r < rows; r++) {
    const rowOff = (r % 2) * (sw * 0.5);
    const sy0 = y0 + r * sh;
    const sy1 = sy0 + sh;
    for (let c = 0; c <= cols; c++) {
      const gx = x0 + c * sw + rowOff;
      if (gx > x0 + 2 && gx < x0 + w - 2) {
        ctx.moveTo(gx, sy0);
        ctx.lineTo(gx, sy1);
      }
    }
  }
  ctx.stroke();
}

function paintLoftTerrazzoFloor(ctx, x0, y0, w, h, pal) {
  // Polished warm-grey concrete & speckled terrazzo slabs with brass divider inlay
  const cols = 5;
  const rows = 3;
  const sw = w / cols;
  const sh = h / rows;
  const chips = pal.terrazzoChips || ["#b8a998", "#8e847b", "#efeae1", "#c59876"];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const sx = x0 + c * sw;
      const sy = y0 + r * sh;
      ctx.fillStyle = pal.planks[(r * 3 + c * 2) % pal.planks.length];
      ctx.fillRect(sx, sy, sw, sh);

      // Subtle deterministic terrazzo mineral speckles baked once into offscreen shell
      for (let k = 0; k < 28; k++) {
        const seed = (r * 97 + c * 53 + k * 31) >>> 0;
        const fx = sx + 8 + ((seed * 37) % Math.max(1, Math.floor(sw - 16)));
        const fy = sy + 8 + ((seed * 71 + k * 19) % Math.max(1, Math.floor(sh - 16)));
        const fw = 2.0 + (seed % 3) * 1.1;
        const fh = 1.6 + ((seed >> 2) % 3) * 0.9;
        ctx.fillStyle = chips[seed % chips.length];
        ctx.globalAlpha = 0.55;
        ctx.fillRect(fx, fy, fw, fh);
      }
      ctx.globalAlpha = 1;
    }
  }

  // Gleaming slim brass divider inlays between concrete slabs
  ctx.fillStyle = pal.terrazzoBrass || "#c99b52";
  for (let c = 1; c < cols; c++) {
    const gx = x0 + c * sw;
    ctx.fillRect(gx - 2, y0, 4, h);
  }
  for (let r = 1; r < rows; r++) {
    const gy = y0 + r * sh;
    ctx.fillRect(x0, gy - 2, w, 4);
  }
  ctx.strokeStyle = "rgba(45, 34, 38, 0.34)";
  ctx.lineWidth = 0.9;
  ctx.beginPath();
  for (let c = 1; c < cols; c++) {
    const gx = x0 + c * sw;
    ctx.moveTo(gx - 2, y0); ctx.lineTo(gx - 2, y0 + h);
    ctx.moveTo(gx + 2, y0); ctx.lineTo(gx + 2, y0 + h);
  }
  for (let r = 1; r < rows; r++) {
    const gy = y0 + r * sh;
    ctx.moveTo(x0, gy - 2); ctx.lineTo(x0 + w, gy - 2);
    ctx.moveTo(x0, gy + 2); ctx.lineTo(x0 + w, gy + 2);
  }
  ctx.stroke();
}

function paintCoastalCeramicFloor(ctx, x0, y0, w, h, pal) {
  // Sunlit pale cream limestone & powder-blue / terracotta artisan diamond mosaic tiles
  const tile = 72;
  const cols = Math.ceil(w / tile);
  const rows = Math.ceil(h / tile);
  const x1 = x0 + w;
  const y1 = y0 + h;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const tx = x0 + c * tile;
      const ty = y0 + r * tile;
      const tw = Math.min(tile, x1 - tx);
      const th = Math.min(tile, y1 - ty);
      ctx.fillStyle = pal.planks[(r * 5 + c * 3) % pal.planks.length];
      ctx.fillRect(tx, ty, tw, th);
    }
  }

  // Warm limestone grout grid
  ctx.strokeStyle = pal.plankSeam;
  ctx.lineWidth = 1.1;
  ctx.beginPath();
  for (let x = x0 + tile; x < x1; x += tile) {
    ctx.moveTo(x, y0);
    ctx.lineTo(x, y1);
  }
  for (let y = y0 + tile; y < y1; y += tile) {
    ctx.moveTo(x0, y);
    ctx.lineTo(x1, y);
  }
  ctx.stroke();

  // Alternating sea-glass powder-blue & peach ceramic diamond cabochon inlays
  const colA = pal.tileAccentA || "#95bfce";
  const colB = pal.tileAccentB || "#e3b98e";
  const d = 6.5;
  for (let r = 1; r < rows; r++) {
    const cy = y0 + r * tile;
    if (cy >= y1 - 4) continue;
    for (let c = 1; c < cols; c++) {
      const cx = x0 + c * tile;
      if (cx >= x1 - 4) continue;
      ctx.fillStyle = (r + c) % 2 === 0 ? colA : colB;
      ctx.beginPath();
      ctx.moveTo(cx, cy - d);
      ctx.lineTo(cx + d, cy);
      ctx.lineTo(cx, cy + d);
      ctx.lineTo(cx - d, cy);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = "rgba(45, 34, 38, 0.34)";
      ctx.lineWidth = 0.9;
      ctx.stroke();
    }
  }
}

function paintMangaArchitecturalShell(ctx, pal, themeId) {
  // 1. Sleek Modern High-Floor Indoor Office Tower Building Perimeter (ZERO outdoor rooftop/void!)
  // North exterior open sky strip above building facade (y=0..150)
  ctx.fillStyle = pal.outerBg;
  ctx.fillRect(0, 0, WORLD_W, SHELL_NORTH_Y + 80);

  // Indoor office tower public corridor & SE elevator lobby floor (cool architectural stone pavers)
  ctx.fillStyle = pal.outerDeck;
  ctx.fillRect(0, SHELL_NORTH_Y, WORLD_W, WORLD_H - SHELL_NORTH_Y);
  ctx.strokeStyle = pal.outerDeckLine;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 0; x <= WORLD_W; x += 72) {
    ctx.moveTo(x, SHELL_NORTH_Y);
    ctx.lineTo(x, WORLD_H);
  }
  for (let y = SHELL_NORTH_Y; y <= WORLD_H; y += 64) {
    ctx.moveTo(0, y);
    ctx.lineTo(WORLD_W, y);
  }
  ctx.stroke();

  // SE brushed-steel elevator lobby wall & double elevator doors (indoor tower detail)
  drawInkRect(ctx, ANNEX_OUTER_X0, ANNEX_OUTER_Y1 + 12, 324, 108, pal.wallShade, pal.ink, 1.8);
  drawInkRect(ctx, 1612, ANNEX_OUTER_Y1 + 32, 68, 86, "#9aa4ae", pal.ink, 1.6);
  drawInkRect(ctx, 1732, ANNEX_OUTER_Y1 + 32, 68, 86, "#9aa4ae", pal.ink, 1.6);
  ctx.strokeStyle = pal.ink;
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(1646, ANNEX_OUTER_Y1 + 32); ctx.lineTo(1646, ANNEX_OUTER_Y1 + 118);
  ctx.moveTo(1766, ANNEX_OUTER_Y1 + 32); ctx.lineTo(1766, ANNEX_OUTER_Y1 + 118);
  ctx.stroke();

  // Soft architectural drop-shadow beneath the main studio & bedroom annex shell
  ctx.fillStyle = "rgba(45, 34, 38, 0.14)";
  ctx.fillRect(ORIGIN_X + 10, MAIN_FLOOR_Y1 + 12, MAIN_FLOOR_X1 - ORIGIN_X + 6, 34);
  ctx.fillRect(ANNEX_OUTER_X0 + 8, ANNEX_OUTER_Y1 + 6, ANNEX_OUTER_X1 - ANNEX_OUTER_X0 + 4, 22);

  // 2. Main Studio Interior Floor (4 Distinct Modern Architectural Office Floor Materials!)
  if (themeId === "kyoto") {
    paintWarmLimestoneFloor(ctx, MAIN_FLOOR_X0, MAIN_FLOOR_Y0, MAIN_FLOOR_W, MAIN_FLOOR_H, pal);
  } else if (themeId === "loft") {
    paintLoftTerrazzoFloor(ctx, MAIN_FLOOR_X0, MAIN_FLOOR_Y0, MAIN_FLOOR_W, MAIN_FLOOR_H, pal);
  } else if (themeId === "coastal") {
    paintCoastalCeramicFloor(ctx, MAIN_FLOOR_X0, MAIN_FLOOR_Y0, MAIN_FLOOR_W, MAIN_FLOOR_H, pal);
  } else {
    paintNordicTerrazzoAshFloor(ctx, MAIN_FLOOR_X0, MAIN_FLOOR_Y0, MAIN_FLOOR_W, MAIN_FLOOR_H, pal);
  }

  // Subtle ambient occlusion shadow along interior north & west baseboards
  ctx.fillStyle = "rgba(45, 34, 38, 0.08)";
  ctx.fillRect(MAIN_FLOOR_X0, MAIN_FLOOR_Y0, MAIN_FLOOR_W, 12);
  ctx.fillRect(MAIN_FLOOR_X0, MAIN_FLOOR_Y0, 12, MAIN_FLOOR_H);
  ctx.fillStyle = "rgba(45, 34, 38, 0.045)";
  ctx.fillRect(MAIN_FLOOR_X0, MAIN_FLOOR_Y0 + 12, MAIN_FLOOR_W, 10);

  // 3. East-Wing Bedroom Annex Floor
  const annexW = ANNEX_FLOOR_X1 - ANNEX_FLOOR_X0;
  const annexH = ANNEX_FLOOR_Y1 - ANNEX_FLOOR_Y0;
  ctx.fillStyle = pal.bedroomFloor;
  ctx.fillRect(ANNEX_FLOOR_X0, ANNEX_FLOOR_Y0, annexW, annexH);
  ctx.strokeStyle = pal.plankSeam;
  ctx.lineWidth = 0.9;
  ctx.beginPath();
  for (let y = ANNEX_FLOOR_Y0 + 18; y < ANNEX_FLOOR_Y1; y += 18) {
    ctx.moveTo(ANNEX_FLOOR_X0, y);
    ctx.lineTo(ANNEX_FLOOR_X1, y);
  }
  ctx.stroke();

  // Doorway threshold connecting main floor to east bedroom annex (gx=37, gy=8..9)
  const doorY0 = ORIGIN_Y + 8 * CELL_H; // 440
  const doorH = 2 * CELL_H; // 68
  ctx.fillStyle = pal.bedroomFloor;
  ctx.fillRect(ANNEX_OUTER_X0, doorY0, CELL_W, doorH);
  ctx.fillStyle = pal.brass;
  ctx.fillRect(ANNEX_OUTER_X0 + 14, doorY0 + 2, 6, doorH - 4);
  ctx.strokeStyle = pal.ink;
  ctx.lineWidth = 1.2;
  ctx.strokeRect(ANNEX_OUTER_X0 + 14, doorY0 + 2, 6, doorH - 4);

  // 4. North Panoramic Wall & Continuous 6-Bay Ribbon Window
  drawInkRect(ctx, ORIGIN_X - 8, 124, MAIN_FLOOR_X1 - ORIGIN_X + 20, 28, pal.outerEave, pal.ink, 2.0);
  drawInkRect(ctx, ORIGIN_X, 152, MAIN_FLOOR_X1 - ORIGIN_X + 12, 32, pal.wallTop, pal.ink, 1.8);
  drawInkRect(ctx, MAIN_FLOOR_X0, 184, 24, 142, pal.wallMain, pal.ink, 1.6);
  drawInkRect(ctx, 1504, 184, 24, 142, pal.wallMain, pal.ink, 1.6);
  drawInkRect(ctx, MAIN_FLOOR_X0, 326, MAIN_FLOOR_W, 12, pal.baseboard, pal.ink, 1.4);

  // Clear the 6-bay panoramic north window so live exterior vista shows cleanly behind
  ctx.clearRect(NORTH_VISTA_RECT.x, NORTH_VISTA_RECT.y, NORTH_VISTA_RECT.w, NORTH_VISTA_RECT.h);
  drawThemeWindowMullions(ctx, NORTH_VISTA_RECT, 6, themeId, pal, lightingScratch, false);

  // 5. West Studio Wall
  drawInkRect(ctx, ORIGIN_X, 152, CELL_W, MAIN_FLOOR_Y1 - 152, pal.wallMain, pal.ink, 2.0);
  drawInkRect(ctx, ORIGIN_X + 6, 158, 12, MAIN_FLOOR_Y1 - 164, pal.wallTop);
  drawInkRect(ctx, ORIGIN_X + 22, 412, 14, 286, "rgba(216, 236, 250, 0.42)", pal.windowFrame, 1.6);

  // 6. East-Wing Bedroom Annex North Wall & Cozy Window
  drawInkRect(ctx, ANNEX_OUTER_X0, 204, 324, 24, pal.outerEave, pal.ink, 2.0);
  drawInkRect(ctx, ANNEX_OUTER_X0, 228, 324, 144, pal.bedroomWall, pal.ink, 2.0);
  drawInkRect(ctx, ANNEX_FLOOR_X0, 362, annexW, 10, pal.bedroomTrim, pal.ink, 1.2);
  ctx.clearRect(BEDROOM_VISTA_RECT.x, BEDROOM_VISTA_RECT.y, BEDROOM_VISTA_RECT.w, BEDROOM_VISTA_RECT.h);
  drawThemeWindowMullions(ctx, BEDROOM_VISTA_RECT, 2, themeId, pal, lightingScratch, true);
  drawInkRect(ctx, BEDROOM_VISTA_RECT.x - 14, 244, 20, 88, pal.wallShade, pal.ink, 1.5);
  drawInkRect(ctx, BEDROOM_VISTA_RECT.x + BEDROOM_VISTA_RECT.w - 6, 244, 20, 88, pal.wallShade, pal.ink, 1.5);

  // Bedroom east & seam walls
  drawInkRect(ctx, ANNEX_FLOOR_X1, 240, CELL_W, ANNEX_OUTER_Y1 - 240, pal.bedroomWall, pal.ink, 2.0);
  drawInkRect(ctx, ANNEX_OUTER_X0, 338, CELL_W, doorY0 - 338, pal.wallMain, pal.ink, 1.8);
  drawInkRect(ctx, ANNEX_OUTER_X0, doorY0 + doorH, CELL_W, ANNEX_OUTER_Y1 - (doorY0 + doorH), pal.wallMain, pal.ink, 1.8);
  drawInkRect(ctx, MAIN_FLOOR_X1, ANNEX_OUTER_Y1, 18, MAIN_FLOOR_Y1 - ANNEX_OUTER_Y1, pal.wallShade, pal.ink, 1.8);

  // Bedroom south cutaway plinth wall
  drawInkRect(ctx, ANNEX_OUTER_X0, ANNEX_FLOOR_Y1, 324, 22, pal.cutawayTop, pal.ink, 1.8);
  drawInkRect(ctx, ANNEX_OUTER_X0, ANNEX_FLOOR_Y1 + 22, 324, 14, pal.cutawayFront, pal.ink, 1.6);

  // 7. South Architectural Cutaway Slab below Main Studio Floor
  drawInkRect(ctx, ORIGIN_X, MAIN_FLOOR_Y1, MAIN_FLOOR_X1 - ORIGIN_X + 18, 18, pal.cutawayTop, pal.ink, 1.8);
  drawInkRect(ctx, ORIGIN_X, MAIN_FLOOR_Y1 + 18, MAIN_FLOOR_X1 - ORIGIN_X + 18, 16, pal.cutawayFront, pal.ink, 1.8);
  drawInkRect(ctx, ORIGIN_X, MAIN_FLOOR_Y1 + 34, MAIN_FLOOR_X1 - ORIGIN_X + 18, 6, pal.cutawayDeep, pal.ink, 1.4);

  if (themeId === "kyoto") {
    ctx.strokeStyle = pal.baseboard;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(MAIN_FLOOR_X0, 178);
    ctx.lineTo(MAIN_FLOOR_X1, 178);
    ctx.stroke();
  }
}

// ============================================================================
// Crisp Hand-Inked Theme-Authentic Window Mullions (Redrawn ON TOP of Glass!)
// ============================================================================

function drawGlassSheen(ctx, rect, lit) {
  const { x, y, w, h } = rect;
  const sheenAlpha = lit.nightFactor > 0.55 ? 0.045 : lit.rainIntensity > 0.35 ? 0.055 : 0.095;
  ctx.fillStyle = `rgba(255, 255, 255, ${sheenAlpha.toFixed(3)})`;
  ctx.beginPath();
  ctx.moveTo(x + w * 0.07, y);
  ctx.lineTo(x + w * 0.115, y);
  ctx.lineTo(x + w * 0.035, y + h);
  ctx.lineTo(x + w * 0.005, y + h);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = `rgba(255, 255, 255, ${(sheenAlpha * 0.62).toFixed(3)})`;
  ctx.beginPath();
  ctx.moveTo(x + w * 0.40, y);
  ctx.lineTo(x + w * 0.43, y);
  ctx.lineTo(x + w * 0.355, y + h);
  ctx.lineTo(x + w * 0.33, y + h);
  ctx.closePath();
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(x + w * 0.74, y);
  ctx.lineTo(x + w * 0.775, y);
  ctx.lineTo(x + w * 0.695, y + h);
  ctx.lineTo(x + w * 0.665, y + h);
  ctx.closePath();
  ctx.fill();
}

function drawMullionBar(ctx, x, y, w, h, fill, ink) {
  ctx.fillStyle = fill;
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = ink;
  ctx.lineWidth = 1.1;
  ctx.strokeRect(x, y, w, h);
}

function drawThemeWindowMullions(ctx, rect, panels, themeId, pal, lit, isBedroom) {
  const { x, y, w, h } = rect;
  const ink = pal.ink || MANGA_INK;
  const frameFill = pal.windowFrame;
  const frameHi = pal.windowFrameHi || pal.windowSill;
  const bayW = w / panels;
  const transomY = y + Math.round(h * 0.27); // ~222 for north window

  // 1. Sleek Modern Aluminum / Charcoal / Dark-Bronze Curtain-Wall Mullions (pixel-matched to all 4 indoor tower backdrops!)
  if (!isBedroom) {
    if (themeId === "coastal") {
      // Wide unobstructed 6-bay panoramic waterfront curtain wall + sleek transom bar at y=224
      drawMullionBar(ctx, x + 2, transomY - 2.2, w - 4, 4.6, frameFill, ink);
      for (let i = 1; i < panels; i++) {
        const mx = x + i * bayW;
        drawMullionBar(ctx, mx - 3.6, y, 7.2, h, frameFill, ink);
        ctx.fillStyle = frameHi;
        ctx.fillRect(mx - 1.2, y + 2, 1.6, h - 4);
      }
    } else {
      // Nordic, Kyoto & Loft indoor office towers: continuous 6-bay curtain wall + slim center muntin per bay + sleek transom bar
      for (let b = 0; b < panels; b++) {
        const bx = x + b * bayW;
        drawMullionBar(ctx, bx + bayW * 0.5 - 1.6, y + 3, 3.2, h - 6, frameFill, ink);
      }
      drawMullionBar(ctx, x + 2, transomY - 2.2, w - 4, 4.5, frameFill, ink);
      for (let i = 1; i < panels; i++) {
        const mx = x + i * bayW;
        drawMullionBar(ctx, mx - 3.6, y, 7.2, h, frameFill, ink);
        ctx.fillStyle = frameHi;
        ctx.fillRect(mx - 1.2, y + 2, 1.6, h - 4);
      }
    }
  } else {
    // 2-pane modern aluminum east annex window
    const midX = x + w * 0.5;
    drawMullionBar(ctx, midX - 2.2, y + 2, 4.4, h - 4, frameFill, ink);
  }

  // 2. Crisp outer architectural window box frame (4 sides + ink outline)
  const bt = isBedroom ? 4.5 : 5.5;
  drawMullionBar(ctx, x, y, w, bt, frameFill, ink); // Top rail
  drawMullionBar(ctx, x, y + h - bt, w, bt, frameFill, ink); // Bottom rail
  drawMullionBar(ctx, x, y, bt, h, frameFill, ink); // Left jamb
  drawMullionBar(ctx, x + w - bt, y, bt, h, frameFill, ink); // Right jamb

  // Subtle top highlight on outer sill ledge
  ctx.fillStyle = frameHi;
  ctx.fillRect(x + bt, y + h - bt + 1, w - bt * 2, 1.8);

  // Subtle time-of-day shading over frame bars at evening/night so frames integrate naturally
  if (lit.nightFactor > 0.35) {
    const shadeA = clamp((lit.nightFactor - 0.35) * 0.42, 0, 0.28);
    ctx.fillStyle = `rgba(16, 24, 52, ${shadeA.toFixed(2)})`;
    ctx.fillRect(x, y, w, bt);
    ctx.fillRect(x, y + h - bt, w, bt);
    ctx.fillRect(x, y, bt, h);
    ctx.fillRect(x + w - bt, y, bt, h);
  }

  // Delicate snow frost rim resting along the exterior windowsill when snowing
  if (lit.snowIntensity > 0.08) {
    const snowH = isBedroom ? 3.5 : 4.5;
    ctx.fillStyle = lit.nightFactor > 0.5 ? "rgba(202, 224, 248, 0.88)" : "rgba(246, 251, 255, 0.94)";
    ctx.beginPath();
    ctx.moveTo(x + bt, y + h - bt);
    const steps = isBedroom ? 6 : 24;
    for (let s = 0; s <= steps; s++) {
      const sx = x + bt + ((w - bt * 2) * s) / steps;
      const bump = Math.sin(s * 1.9 + x * 0.03) * 1.4;
      ctx.lineTo(sx, y + h - bt - snowH + bump);
    }
    ctx.lineTo(x + w - bt, y + h - bt);
    ctx.closePath();
    ctx.fill();
  }
}

// ============================================================================
// North Exterior Sky vs Indoor Hallway vs Suite Interior Clipping Helpers
// (Indoor office tower: ONLY the north facade faces outdoor sky & weather!)
// ============================================================================

function clipNorthExteriorSky(ctx, themeId) {
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(WORLD_W, 0);
  if (themeId === "nordic") {
    // Open sky above north facade + east of bedroom annex down to stairwell wall (y=608)
    ctx.lineTo(WORLD_W, 608);
    ctx.lineTo(SHELL_ANNEX_EAST_X, 608);
    ctx.lineTo(SHELL_ANNEX_EAST_X, SHELL_ANNEX_NORTH_Y);
    ctx.lineTo(SHELL_MAIN_EAST_X, SHELL_ANNEX_NORTH_Y);
    ctx.lineTo(SHELL_MAIN_EAST_X, SHELL_NORTH_Y);
    ctx.lineTo(0, SHELL_NORTH_Y);
  } else if (themeId === "kyoto") {
    // Open sky & green tech-park campus above north facade + NW/NE campus setbacks (y=388)
    ctx.lineTo(WORLD_W, 388);
    ctx.lineTo(SHELL_ANNEX_EAST_X, 388);
    ctx.lineTo(SHELL_ANNEX_EAST_X, SHELL_ANNEX_NORTH_Y);
    ctx.lineTo(SHELL_MAIN_EAST_X, SHELL_ANNEX_NORTH_Y);
    ctx.lineTo(SHELL_MAIN_EAST_X, SHELL_NORTH_Y);
    ctx.lineTo(SHELL_WEST_X, SHELL_NORTH_Y);
    ctx.lineTo(SHELL_WEST_X, 388);
    ctx.lineTo(0, 388);
  } else {
    // Loft & Coastal indoor towers: outdoor sky/skyline/harbor strictly above north roofline
    ctx.lineTo(WORLD_W, SHELL_ANNEX_NORTH_Y);
    ctx.lineTo(SHELL_MAIN_EAST_X, SHELL_ANNEX_NORTH_Y);
    ctx.lineTo(SHELL_MAIN_EAST_X, SHELL_NORTH_Y);
    ctx.lineTo(0, SHELL_NORTH_Y);
  }
  ctx.closePath();
  ctx.clip();
}

function clipIndoorHallwayPerimeter(ctx, themeId) {
  ctx.beginPath();
  // Indoor building floorplate polygon BELOW the north exterior sky line
  if (themeId === "nordic") {
    ctx.moveTo(0, SHELL_NORTH_Y);
    ctx.lineTo(SHELL_MAIN_EAST_X, SHELL_NORTH_Y);
    ctx.lineTo(SHELL_MAIN_EAST_X, SHELL_ANNEX_NORTH_Y);
    ctx.lineTo(SHELL_ANNEX_EAST_X, SHELL_ANNEX_NORTH_Y);
    ctx.lineTo(SHELL_ANNEX_EAST_X, 608);
    ctx.lineTo(WORLD_W, 608);
    ctx.lineTo(WORLD_W, WORLD_H);
    ctx.lineTo(0, WORLD_H);
  } else if (themeId === "kyoto") {
    ctx.moveTo(0, 388);
    ctx.lineTo(SHELL_WEST_X, 388);
    ctx.lineTo(SHELL_WEST_X, SHELL_NORTH_Y);
    ctx.lineTo(SHELL_MAIN_EAST_X, SHELL_NORTH_Y);
    ctx.lineTo(SHELL_MAIN_EAST_X, SHELL_ANNEX_NORTH_Y);
    ctx.lineTo(SHELL_ANNEX_EAST_X, SHELL_ANNEX_NORTH_Y);
    ctx.lineTo(SHELL_ANNEX_EAST_X, 388);
    ctx.lineTo(WORLD_W, 388);
    ctx.lineTo(WORLD_W, WORLD_H);
    ctx.lineTo(0, WORLD_H);
  } else {
    ctx.moveTo(0, SHELL_NORTH_Y);
    ctx.lineTo(SHELL_MAIN_EAST_X, SHELL_NORTH_Y);
    ctx.lineTo(SHELL_MAIN_EAST_X, SHELL_ANNEX_NORTH_Y);
    ctx.lineTo(WORLD_W, SHELL_ANNEX_NORTH_Y);
    ctx.lineTo(WORLD_W, WORLD_H);
    ctx.lineTo(0, WORLD_H);
  }
  ctx.closePath();
  // Cut out our lit office suite interior (counter-clockwise so both nonzero & evenodd exclude suite!)
  ctx.moveTo(SHELL_WEST_X, SHELL_NORTH_Y);
  ctx.lineTo(SHELL_WEST_X, SHELL_MAIN_SOUTH_Y);
  ctx.lineTo(SHELL_MAIN_EAST_X, SHELL_MAIN_SOUTH_Y);
  ctx.lineTo(SHELL_MAIN_EAST_X, SHELL_ANNEX_SOUTH_Y);
  ctx.lineTo(SHELL_ANNEX_EAST_X, SHELL_ANNEX_SOUTH_Y);
  ctx.lineTo(SHELL_ANNEX_EAST_X, SHELL_ANNEX_NORTH_Y);
  ctx.lineTo(SHELL_MAIN_EAST_X, SHELL_ANNEX_NORTH_Y);
  ctx.lineTo(SHELL_MAIN_EAST_X, SHELL_NORTH_Y);
  ctx.closePath();
  ctx.clip("evenodd");
}

function clipStudioInterior(ctx) {
  ctx.beginPath();
  ctx.moveTo(SHELL_WEST_X, SHELL_NORTH_Y);
  ctx.lineTo(SHELL_MAIN_EAST_X, SHELL_NORTH_Y);
  ctx.lineTo(SHELL_MAIN_EAST_X, SHELL_ANNEX_NORTH_Y);
  ctx.lineTo(SHELL_ANNEX_EAST_X, SHELL_ANNEX_NORTH_Y);
  ctx.lineTo(SHELL_ANNEX_EAST_X, SHELL_ANNEX_SOUTH_Y);
  ctx.lineTo(SHELL_MAIN_EAST_X, SHELL_ANNEX_SOUTH_Y);
  ctx.lineTo(SHELL_MAIN_EAST_X, SHELL_MAIN_SOUTH_Y);
  ctx.lineTo(SHELL_WEST_X, SHELL_MAIN_SOUTH_Y);
  ctx.closePath();
  ctx.clip();
}

// ============================================================================
// Exterior Vista, Dynamic Anime Sky & All Weather Layers (Inside Windows!)
// ============================================================================

function drawSkyBackdropInRect(ctx, rect, lit) {
  const { x, y, w, h } = rect;
  const strip = getOrBakeSkyStrip(lit.phase, lit.skyMood, lit);
  if (strip) {
    ctx.drawImage(strip, x, y, w, h);
  } else {
    // Headless Node zero-gradient 4-band fallback
    ctx.fillStyle = rgbCss(lit.skyTop);
    ctx.fillRect(x, y, w, h * 0.30);
    ctx.fillStyle = rgbCss(lit.skyMid);
    ctx.fillRect(x, y + h * 0.28, w, h * 0.28);
    ctx.fillStyle = rgbCss(lit.skyLow);
    ctx.fillRect(x, y + h * 0.54, w, h * 0.26);
    ctx.fillStyle = rgbCss(lit.skyBot);
    ctx.fillRect(x, y + h * 0.78, w, h * 0.24);
  }
}

function drawWindowCelestials(ctx, rect, lit, t, reducedMotion, isBedroom = false) {
  const { x, y, w, h } = rect;
  const isOvercast =
    lit.skyMood === "storm" ||
    lit.skyMood === "rain" ||
    lit.skyMood === "cloudy" ||
    lit.fogAlpha > 0.42;

  if (lit.nightFactor > 0.55) {
    // Twinkling anime starfield (muted when overcast/rainy!)
    const starVis = isOvercast ? 0.16 : 1.0;
    const starCount = Math.max(8, Math.round(w / 34));
    ctx.fillStyle = "#fff8df";
    for (let i = 0; i < starCount; i++) {
      const sx = x + ((i * 97 + 19) % 98 + 1) * 0.01 * w;
      const sy = y + ((i * 43 + 7) % 52 + 4) * 0.01 * h;
      const tw = reducedMotion ? 0.85 : 0.42 + 0.58 * Math.sin(t * 2.3 + i * 1.65);
      const sz = i % 5 === 0 ? 2.4 : i % 2 === 0 ? 1.8 : 1.2;
      ctx.globalAlpha = clamp(tw * starVis * (0.55 + (lit.nightFactor - 0.55) * 1.0), 0, 0.96);
      ctx.fillRect(sx - sz * 0.5, sy - sz * 0.5, sz, sz);
      // 4-point anime star sparkle on brightest stars
      if (i % 7 === 0 && tw > 0.65 && starVis > 0.5) {
        const gl = sz * 2.1;
        ctx.fillRect(sx - gl, sy - 0.45, gl * 2, 0.9);
        ctx.fillRect(sx - 0.45, sy - gl, 0.9, gl * 2);
      }
    }
    ctx.globalAlpha = 1;

    // Single glowing pale crescent moon + soft radial halo in the main north panorama (never duplicated in bedroom!)
    if (!isBedroom && w > 240 && starVis > 0.25) {
      const mx = x + w * 0.82;
      const my = y + h * 0.30;
      const coolStamp = getCoolGlowStamp();
      if (coolStamp) {
        ctx.save();
        ctx.globalCompositeOperation = "lighter";
        ctx.globalAlpha = 0.36 * starVis;
        ctx.drawImage(coolStamp, mx - 34, my - 34, 68, 68);
        ctx.restore();
      } else {
        ctx.fillStyle = "rgba(218, 234, 255, 0.22)";
        ctx.beginPath();
        ctx.arc(mx, my, 22, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = "#fff6cf";
      ctx.beginPath();
      ctx.arc(mx, my, 12.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = rgbCss(lit.skyTop);
      ctx.beginPath();
      ctx.arc(mx + 5.2, my - 2.6, 10.6, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (!isBedroom && !isOvercast && lit.skyMood !== "snow") {
    // Single Dawn rising sun / Day bright sun / Dusk Makoto-Shinkai setting sun (main panorama only!)
    const sx = lit.dawnFactor > 0.4 ? x + w * 0.20 : x + w * 0.78;
    const sy = lit.duskFactor > 0.4
      ? y + h * 0.54
      : lit.dawnFactor > 0.4
        ? y + h * 0.48
        : y + h * 0.22;
    const warmStamp = getWarmGlowStamp();
    if (warmStamp) {
      const rad = lit.duskFactor > 0.4 ? 68 : lit.dawnFactor > 0.4 ? 56 : 46;
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = lit.duskFactor > 0.4 ? 0.62 : lit.dawnFactor > 0.4 ? 0.50 : 0.40;
      ctx.drawImage(warmStamp, sx - rad, sy - rad, rad * 2, rad * 2);
      ctx.restore();
    }
    ctx.fillStyle = lit.duskFactor > 0.4
      ? "rgba(255, 214, 134, 0.94)"
      : lit.dawnFactor > 0.4
        ? "rgba(255, 232, 188, 0.92)"
        : "rgba(255, 252, 232, 0.92)";
    ctx.beginPath();
    ctx.arc(sx, sy, lit.duskFactor > 0.4 ? 14 : 11, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawWindowClouds(ctx, rect, lit, t) {
  const { x, y, w, h } = rect;
  const density = lit.cloudDensity;
  if (density <= 0.05) return;

  const isStorm = lit.skyMood === "storm";
  const isRain = lit.skyMood === "rain";
  const isCloudy = lit.skyMood === "cloudy" || lit.skyMood === "fog";
  const isHeavy = isStorm || isRain || isCloudy;
  const baseCount = Math.max(2, Math.round((w / 220) * (0.45 + density * 0.95)));
  const speed = 0.007 + lit.windStrength * 0.016;

  let mainCol;
  let rimCol;
  if (lit.nightFactor > 0.55) {
    mainCol = isStorm ? "rgba(24, 34, 62, 0.44)" : "rgba(52, 72, 114, 0.20)";
    rimCol = "rgba(118, 146, 198, 0.12)";
  } else if (isStorm) {
    mainCol = "rgba(48, 60, 88, 0.48)";
    rimCol = "rgba(116, 130, 158, 0.24)";
  } else if (isRain) {
    mainCol = lit.duskFactor > 0.4 ? "rgba(118, 96, 112, 0.42)" : "rgba(102, 122, 148, 0.42)";
    rimCol = lit.duskFactor > 0.4 ? "rgba(224, 154, 122, 0.24)" : "rgba(182, 198, 218, 0.24)";
  } else if (isCloudy) {
    mainCol = lit.duskFactor > 0.4 ? "rgba(164, 128, 126, 0.38)" : "rgba(198, 208, 220, 0.40)";
    rimCol = lit.duskFactor > 0.4 ? "rgba(244, 186, 146, 0.24)" : "rgba(242, 246, 252, 0.28)";
  } else if (lit.duskFactor > 0.4) {
    mainCol = "rgba(240, 138, 108, 0.30)";
    rimCol = "rgba(255, 224, 154, 0.36)";
  } else if (lit.dawnFactor > 0.4) {
    mainCol = "rgba(255, 208, 196, 0.28)";
    rimCol = "rgba(255, 242, 220, 0.34)";
  } else {
    mainCol = "rgba(255, 254, 252, 0.25)";
    rimCol = "rgba(235, 246, 255, 0.18)";
  }

  // Soft, elongated anime cloud wisps tucked cleanly into upper sky band (y = 4%..24%) so skyscrapers stay crisp!
  for (let i = 0; i < baseCount; i++) {
    const u = ((i / baseCount + t * speed * (0.65 + (i % 3) * 0.22)) % 1.26) - 0.13;
    const cx = x + u * w;
    const cy = y + h * ((isHeavy ? 0.04 : 0.06) + ((i * 29) % 19) * 0.01);
    const rw = (isHeavy ? 64 : 48) + (i % 3) * 18;
    const rh = (isHeavy ? 13 : 9.5) + (i % 3) * 2.8;

    ctx.fillStyle = mainCol;
    ctx.beginPath();
    ctx.ellipse(cx - rw * 0.38, cy + rh * 0.22, rw * 0.62, rh * 0.72, 0, 0, Math.PI * 2);
    ctx.ellipse(cx, cy, rw * 0.78, rh, 0, 0, Math.PI * 2);
    ctx.ellipse(cx + rw * 0.40, cy + rh * 0.18, rw * 0.56, rh * 0.68, 0, 0, Math.PI * 2);
    ctx.fill();

    // Subtle luminous anime cloud rim
    ctx.fillStyle = rimCol;
    ctx.beginPath();
    const ry = lit.duskFactor > 0.4 ? cy + rh * 0.36 : cy - rh * 0.30;
    ctx.ellipse(cx, ry, rw * 0.68, rh * 0.40, 0, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawVistaNightAndDuskLights(ctx, rect, vistaId, lit, t, reducedMotion) {
  if (lit.nightFactor < 0.28 && lit.duskFactor < 0.45) return;
  const { x, y, w, h } = rect;
  const strength = lit.nightFactor > 0.45
    ? clamp(0.45 + (lit.nightFactor - 0.45) * 1.05, 0, 1)
    : clamp((lit.duskFactor - 0.40) * 0.85, 0, 0.55);

  if (vistaId === "ocean") {
    // Silver-gold moonlight / sunset shimmer dancing on the sea + warm lighthouse beacon
    const shimmerCol = lit.nightFactor > 0.5
      ? `rgba(210, 234, 255, ${(strength * 0.62).toFixed(2)})`
      : `rgba(255, 214, 138, ${(strength * 0.65).toFixed(2)})`;
    ctx.strokeStyle = shimmerCol;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    const count = Math.max(6, Math.round(w / 46));
    for (let i = 0; i < count; i++) {
      const spread = 0.22 + (i % 5) * 0.04;
      const center = lit.nightFactor > 0.5 ? 0.78 : 0.74;
      const sx = x + (center + Math.sin(i * 2.1 + t * 0.6) * spread * 0.55) * w;
      const sy = y + h * (0.66 + ((i * 19) % 30) * 0.01);
      const len = 10 + (i % 4) * 7;
      ctx.moveTo(sx - len * 0.5, sy);
      ctx.lineTo(sx + len * 0.5, sy);
    }
    ctx.stroke();

    // Warm coastal lighthouse beam glint on right headland
    if (w > 240) {
      const lx = x + w * 0.748;
      const ly = y + h * 0.47;
      const beamPulse = reducedMotion ? 0.85 : 0.45 + 0.55 * Math.sin(t * 1.9);
      const warmStamp = getWarmGlowStamp();
      if (warmStamp) {
        ctx.save();
        ctx.globalCompositeOperation = "lighter";
        ctx.globalAlpha = clamp(strength * beamPulse * 0.75, 0, 0.75);
        ctx.drawImage(warmStamp, lx - 24, ly - 24, 48, 48);
        ctx.restore();
      }
      ctx.fillStyle = `rgba(255, 240, 186, ${(strength * beamPulse).toFixed(2)})`;
      ctx.beginPath();
      ctx.arc(lx, ly, 3.2, 0, Math.PI * 2);
      ctx.fill();
    }
    return;
  }

  if (vistaId === "bamboo") {
    // Modern green tech-park glass pavilions lit warmly at dusk/evening/night + campus pond shimmer!
    const count = Math.max(5, Math.round(w / 52));
    for (let i = 0; i < count; i++) {
      const px = x + ((i * 83 + 11) % 92 + 4) * 0.01 * w;
      const py = y + h * (0.58 + ((i * 23) % 30) * 0.01);
      const pulse = reducedMotion ? 0.9 : 0.78 + 0.22 * Math.sin(t * 1.5 + i * 1.7);
      const alpha = clamp(strength * pulse * 0.85, 0, 0.88);
      ctx.fillStyle = i % 3 === 0
        ? `rgba(182, 226, 255, ${alpha.toFixed(2)})`
        : `rgba(255, 224, 152, ${alpha.toFixed(2)})`;
      // Sleek horizontal glass office band strip
      ctx.fillRect(px, py, 9 + (i % 3) * 4, 2.8);
    }
    return;
  }

  // City / Twilight City: crisp glowing warm skyscraper windows & distant skyline bokeh!
  const clusterCount = Math.max(6, Math.round(w / 34));
  for (let i = 0; i < clusterCount; i++) {
    const bx = x + ((i * 71 + 17) % 94 + 3) * 0.01 * w;
    const by = y + h * (0.52 + ((i * 29 + 7) % 40) * 0.01);
    const pulse = reducedMotion ? 0.9 : 0.72 + 0.28 * Math.sin(t * 1.4 + i * 1.9);
    const alpha = clamp(strength * pulse * 0.90, 0, 0.92);
    ctx.fillStyle = i % 5 === 0
      ? `rgba(176, 224, 255, ${alpha.toFixed(2)})`
      : i % 3 === 0
        ? `rgba(255, 186, 110, ${alpha.toFixed(2)})`
        : `rgba(255, 226, 142, ${alpha.toFixed(2)})`;
    // Architectural mini-window pair so skyline reads like illuminated buildings
    const ww = 3.4 + (i % 2) * 1.4;
    const wh = 2.6 + (i % 2) * 0.8;
    ctx.fillRect(bx, by, ww, wh);
    if (i % 2 === 0) {
      ctx.fillRect(bx + ww + 2.5, by, ww, wh);
    }
  }
}

function drawProceduralMangaVista(ctx, rect, vistaId, lit, t, reducedMotion) {
  const { x, y, w, h } = rect;
  const horizonY = y + h * 0.72;
  const swayT = reducedMotion ? 0 : t;

  if (vistaId === "ocean") {
    const seaA = mixRgbArr(RGB_SEA_DAY_A, RGB_SEA_NIGHT_A, lit.nightFactor, _tmpRgbA);
    if (lit.duskFactor > 0.4) mixRgbArr(seaA, RGB_SEA_DUSK_A, 0.48, seaA);
    ctx.fillStyle = rgbCss(seaA, 0.95);
    ctx.fillRect(x, horizonY, w, y + h - horizonY);
    const seaB = mixRgbArr(RGB_SEA_DAY_B, RGB_SEA_NIGHT_B, lit.nightFactor, _tmpRgbB);
    ctx.fillStyle = rgbCss(seaB, 0.45);
    ctx.fillRect(x, horizonY, w, (y + h - horizonY) * 0.36);

    ctx.fillStyle = rgbCss(mixRgbArr(RGB_HILL_DAY, RGB_HILL_NIGHT, lit.nightFactor, _tmpRgbA), 0.78);
    ctx.beginPath();
    ctx.moveTo(x, horizonY);
    ctx.quadraticCurveTo(x + w * 0.16, horizonY - 34, x + w * 0.36, horizonY);
    ctx.quadraticCurveTo(x + w * 0.72, horizonY - 26, x + w, horizonY);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = "rgba(255, 255, 255, 0.48)";
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    for (let i = 0; i < 18; i++) {
      const u = ((i * 0.083 + swayT * 0.008) % 0.94) + 0.03;
      const wx = x + u * w;
      const wy = horizonY + 8 + (i % 5) * 8;
      ctx.moveTo(wx, wy);
      ctx.lineTo(wx + 16 + (i % 3) * 8, wy);
    }
    ctx.stroke();

    for (let bi = 0; bi < 3; bi++) {
      const bx = x + (((0.18 + bi * 0.31 + swayT * 0.003) % 0.88) + 0.06) * w;
      const by = horizonY + 14 + (bi % 2) * 12;
      ctx.fillStyle = lit.nightFactor > 0.5 ? "#c8d6e8" : "#ffffff";
      ctx.beginPath();
      ctx.moveTo(bx, by - 14);
      ctx.lineTo(bx + 9, by - 2);
      ctx.lineTo(bx, by - 2);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = "#35536e";
      ctx.fillRect(bx - 7, by - 2, 16, 3);
    }
  } else if (vistaId === "bamboo") {
    ctx.fillStyle = rgbCss(mixRgbArr(RGB_PARK_HILL_DAY, RGB_PARK_HILL_NIGHT, lit.nightFactor, _tmpRgbA), 0.62);
    ctx.beginPath();
    ctx.moveTo(x, y + h);
    for (let s = 0; s <= 12; s++) {
      const u = s / 12;
      ctx.lineTo(x + u * w, horizonY - 22 - Math.sin(u * 5.2 + 0.6) * 20);
    }
    ctx.lineTo(x + w, y + h);
    ctx.closePath();
    ctx.fill();

    const stalkCol = rgbCss(mixRgbArr(RGB_STALK_DAY, RGB_STALK_NIGHT, lit.nightFactor, _tmpRgbA), 0.86);
    const leafCol = rgbCss(mixRgbArr(RGB_LEAF_DAY, RGB_LEAF_NIGHT, lit.nightFactor, _tmpRgbB), 0.88);
    const stalks = Math.max(6, Math.round(w / 44));
    for (let i = 0; i < stalks; i++) {
      const bx = x + ((i + 0.4) / stalks) * w;
      const sw = Math.sin(swayT * (1.2 + lit.windStrength) + i * 1.1) * (3 + lit.windStrength * 5);
      ctx.strokeStyle = stalkCol;
      ctx.lineWidth = 3.2 + (i % 2) * 1.2;
      ctx.beginPath();
      ctx.moveTo(bx, y + h + 4);
      ctx.quadraticCurveTo(bx + sw * 0.4, y + h * 0.5, bx + sw, y + 6);
      ctx.stroke();
      ctx.fillStyle = leafCol;
      for (let seg = 1; seg <= 3; seg++) {
        const st = seg * 0.28;
        const lx = bx + sw * st;
        const ly = y + h * (1 - st);
        ctx.beginPath();
        ctx.ellipse(lx + 10, ly, 11, 3, -0.35, 0, Math.PI * 2);
        ctx.ellipse(lx - 9, ly - 3, 10, 2.8, 0.35, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  } else {
    const isTwilight = vistaId === "twilight_city";
    const towerCount = Math.max(4, Math.round(w / 56));
    const bFar = mixRgbArr(
      isTwilight ? RGB_TOWER_TWILIGHT_FAR : RGB_TOWER_DAY_FAR,
      RGB_TOWER_NIGHT_FAR,
      Math.max(lit.duskFactor * 0.35, lit.nightFactor),
      _tmpRgbA,
    );
    const bNear = mixRgbArr(
      isTwilight ? RGB_TOWER_TWILIGHT_NEAR : RGB_TOWER_DAY_NEAR,
      RGB_TOWER_NIGHT_NEAR,
      Math.max(lit.duskFactor * 0.40, lit.nightFactor),
      _tmpRgbB,
    );
    for (let i = 0; i < towerCount; i++) {
      const tx = x + (i / towerCount) * w + 2;
      const tw = (w / towerCount) * 0.84;
      const th = 48 + ((i * 37 + 13) % 7) * 12;
      const ty = y + h - th;
      ctx.fillStyle = i % 2 === 0 ? rgbCss(bFar, 0.88) : rgbCss(bNear, 0.92);
      ctx.fillRect(tx, ty, tw, th);
      ctx.strokeStyle = "rgba(45, 34, 38, 0.24)";
      ctx.lineWidth = 1;
      ctx.strokeRect(tx, ty, tw, th);
    }
    const treeCol = rgbCss(mixRgbArr(RGB_TREE_DAY, RGB_TREE_NIGHT, lit.nightFactor, _tmpRgbA), 0.92);
    const treeHi = rgbCss(mixRgbArr(RGB_TREE_HI_DAY, RGB_TREE_HI_NIGHT, lit.nightFactor, _tmpRgbB), 0.88);
    const treeCount = Math.max(4, Math.round(w / 62));
    for (let i = 0; i < treeCount; i++) {
      const cx = x + ((i + 0.5) / treeCount) * w;
      const sw = Math.sin(swayT * 1.1 + i * 1.3) * (1.8 + lit.windStrength * 2.8);
      const r = 20 + (i % 3) * 6;
      ctx.fillStyle = treeCol;
      ctx.beginPath();
      ctx.arc(cx + sw, y + h - 4, r, Math.PI, 0);
      ctx.fill();
      ctx.fillStyle = treeHi;
      ctx.beginPath();
      ctx.arc(cx - 4 + sw * 1.1, y + h - 10, r * 0.65, Math.PI, 0);
      ctx.fill();
    }
  }
}

function drawWindowWeatherOverlay(ctx, rect, lit, t, lightningFlash, panoRect = rect) {
  const { x, y, w, h } = rect;
  const pr = panoRect || rect;

  // 1. Rainbow arc (`rainbow_clear` — unified across full north panorama!)
  if (lit.hasRainbow && lit.nightFactor < 0.55) {
    const rcx = pr.x + pr.w * 0.52;
    const rcy = pr.y + pr.h * 1.16;
    const baseR = Math.min(pr.w * 0.44, pr.h * 1.06);
    ctx.lineWidth = 4.6;
    for (let b = 0; b < RAINBOW_BANDS.length; b++) {
      ctx.strokeStyle = RAINBOW_BANDS[b];
      ctx.beginPath();
      ctx.arc(rcx, rcy, Math.max(12, baseR - b * 4.6), Math.PI * 1.10, Math.PI * 1.90);
      ctx.stroke();
    }
  }

  // 2. Rolling mist & storm fog veils (`overcast_mist`, `storm_fog`)
  if (lit.fogAlpha > 0.05) {
    ctx.fillStyle = lit.nightFactor > 0.5
      ? `rgba(118, 138, 174, ${(lit.fogAlpha * 0.52).toFixed(2)})`
      : `rgba(228, 236, 244, ${(lit.fogAlpha * 0.72).toFixed(2)})`;
    ctx.fillRect(x, y, w, h);
    const mistCount = Math.max(3, Math.round(w / 180));
    ctx.fillStyle = lit.nightFactor > 0.5
      ? `rgba(148, 168, 202, ${(lit.fogAlpha * 0.34).toFixed(2)})`
      : `rgba(244, 248, 252, ${(lit.fogAlpha * 0.46).toFixed(2)})`;
    for (let i = 0; i < mistCount; i++) {
      const u = ((i * 0.31 + t * 0.018) % 1.32) - 0.16;
      const mx = x + u * w;
      const my = y + h * (0.44 + (i % 3) * 0.18);
      ctx.beginPath();
      ctx.ellipse(mx, my, 108, 24, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 3. Sweeping anime wind ribbons & blowing leaves (`breeze`, `wind`, windy rain)
  if (lit.windStrength >= 0.74 && lit.rainIntensity < 0.25) {
    ctx.strokeStyle = lit.nightFactor > 0.5 ? "rgba(210, 232, 255, 0.34)" : "rgba(255, 255, 255, 0.62)";
    ctx.lineWidth = 1.6;
    ctx.lineCap = "round";
    ctx.beginPath();
    const lines = Math.max(3, Math.round(w / 150));
    for (let i = 0; i < lines; i++) {
      const u = ((i * 0.27 + t * 0.22) % 1.24) - 0.12;
      const wx = x + u * w;
      const wy = y + h * (0.22 + (i % 4) * 0.18);
      ctx.moveTo(wx, wy);
      ctx.quadraticCurveTo(wx + 32, wy - 8, wx + 66, wy - 1);
    }
    ctx.stroke();
  }
  if (lit.leafIntensity > 0.08) {
    const leafPal = lit.nightFactor > 0.55
      ? LEAF_COLORS_NIGHT
      : lit.duskFactor > 0.4
        ? LEAF_COLORS_DUSK
        : LEAF_COLORS_DAY;
    const count = Math.max(4, Math.round((w / 82) * lit.leafIntensity));
    for (let i = 0; i < count; i++) {
      const lx = x + (((i * 91.3 + t * (95 + (i % 3) * 32)) % w) + w) % w;
      const ly = y + (((i * 33.7 + t * (26 + (i % 4) * 10) + Math.sin(t * 2.6 + i) * 12) % h) + h) % h;
      const ang = t * 2.8 + i * 1.1;
      ctx.fillStyle = leafPal[i % leafPal.length];
      ctx.beginPath();
      ctx.ellipse(lx, ly, 4.4, 2.1, ang, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 4. Two-layer delicate anime slanted rain threads + subtle rain beads on window glass
  if (lit.rainIntensity > 0.05) {
    const ri = lit.rainIntensity;
    // Far fine rain threads
    const farCount = Math.max(10, Math.round((w / 18) * ri));
    const dxFar = -(4 + ri * 6);
    const dyFar = 13 + ri * 10;
    ctx.strokeStyle = lit.nightFactor > 0.5
      ? "rgba(184, 214, 250, 0.28)"
      : "rgba(210, 232, 252, 0.34)";
    ctx.lineWidth = 0.85;
    ctx.beginPath();
    for (let i = 0; i < farCount; i++) {
      const rx = x + (((i * 73.13 + t * (105 + (i % 3) * 35) * -0.42) % w) + w) % w;
      const ry = y + (((i * 41.7 + t * (240 + (i % 4) * 60)) % (h + 22)) - 11);
      ctx.moveTo(rx, ry);
      ctx.lineTo(rx + dxFar, ry + dyFar);
    }
    ctx.stroke();

    // Near crisp fine anime rain threads
    const nearCount = Math.max(7, Math.round((w / 28) * ri));
    const dxNear = -(5.5 + ri * 7.5);
    const dyNear = 18 + ri * 12;
    ctx.strokeStyle = lit.nightFactor > 0.5
      ? "rgba(216, 236, 255, 0.48)"
      : "rgba(234, 246, 255, 0.56)";
    ctx.lineWidth = ri > 0.65 ? 1.25 : 1.05;
    ctx.beginPath();
    for (let i = 0; i < nearCount; i++) {
      const rx = x + (((i * 113.7 + 19 + t * (140 + (i % 3) * 42) * -0.45) % w) + w) % w;
      const ry = y + (((i * 59.3 + t * (320 + (i % 4) * 70)) % (h + 30)) - 15);
      ctx.moveTo(rx, ry);
      ctx.lineTo(rx + dxNear, ry + dyNear);
    }
    ctx.stroke();

    // Subtle rain droplets & slow-sliding water beads right on the window glass
    const dropCount = Math.max(5, Math.round((w / 38) * ri));
    ctx.fillStyle = lit.nightFactor > 0.5 ? "rgba(194, 224, 255, 0.36)" : "rgba(232, 246, 255, 0.44)";
    ctx.beginPath();
    for (let i = 0; i < dropCount; i++) {
      const gx = x + ((i * 89 + 13) % 96 + 2) * 0.01 * w;
      const slide = (t * (4 + (i % 3) * 3.5) + i * 19.3) % (h - 14);
      const gy = y + 8 + slide;
      const dr = 1.25 + (i % 3) * 0.5;
      ctx.moveTo(gx + dr, gy);
      ctx.ellipse(gx, gy, dr * 0.78, dr * 1.28, 0, 0, Math.PI * 2);
    }
    ctx.fill();
    // Tiny specular pinpoints inside glass droplets
    ctx.fillStyle = "rgba(255, 255, 255, 0.72)";
    for (let i = 0; i < dropCount; i += 2) {
      const gx = x + ((i * 89 + 13) % 96 + 2) * 0.01 * w;
      const slide = (t * (4 + (i % 3) * 3.5) + i * 19.3) % (h - 14);
      const gy = y + 8 + slide;
      ctx.fillRect(gx - 0.5, gy - 1.0, 0.9, 0.9);
    }
  }

  // 5. Thunder lightning bolt & sky flash pulse (`thunder`)
  if (lit.hasThunder) {
    const pulse = lightningFlash > 0
      ? lightningFlash
      : Math.max(0, Math.sin(t * 0.9) * Math.sin(t * 7.3) - 0.86) * 6.2;
    if (pulse > 0.04) {
      ctx.fillStyle = `rgba(228, 240, 255, ${clamp(pulse * 0.56, 0, 0.62).toFixed(2)})`;
      ctx.fillRect(x, y, w, h);
      // Distant forked lightning bolt silhouette in wide north window
      if (w > 260 && pulse > 0.18) {
        const bx = x + w * (0.32 + (Math.floor(t * 0.5) % 3) * 0.22);
        ctx.strokeStyle = `rgba(246, 250, 255, ${clamp(pulse * 0.95, 0, 0.95).toFixed(2)})`;
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.moveTo(bx, y + 4);
        ctx.lineTo(bx - 12, y + h * 0.34);
        ctx.lineTo(bx + 6, y + h * 0.46);
        ctx.lineTo(bx - 16, y + h * 0.84);
        ctx.stroke();
      }
    }
  }

  // 6. Softly layered drifting snowflakes inside windows (`snow`, `sleet`)
  if (lit.snowIntensity > 0.05) {
    const si = lit.snowIntensity;
    const farCount = Math.max(10, Math.round((w / 22) * si));
    ctx.fillStyle = "rgba(236, 246, 255, 0.58)";
    ctx.beginPath();
    for (let i = 0; i < farCount; i++) {
      const sway = Math.sin(t * 1.2 + i * 1.9) * 12;
      const sx = x + (((i * 59.7 + sway + t * (10 + lit.windStrength * 14)) % w) + w) % w;
      const sy = y + (((i * 31.3 + t * (24 + (i % 3) * 9)) % h) + h) % h;
      const r = 1.0 + (i % 3) * 0.35;
      ctx.moveTo(sx + r, sy);
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
    }
    ctx.fill();

    const nearCount = Math.max(8, Math.round((w / 28) * si));
    ctx.fillStyle = "rgba(255, 255, 255, 0.82)";
    ctx.beginPath();
    for (let i = 0; i < nearCount; i++) {
      const sway = Math.sin(t * 1.45 + i * 1.7) * 15;
      const sx = x + (((i * 79.3 + 17 + sway + t * (14 + lit.windStrength * 18)) % w) + w) % w;
      const sy = y + (((i * 43.9 + t * (32 + (i % 3) * 12)) % h) + h) % h;
      const r = 1.5 + (i % 3) * 0.48;
      ctx.moveTo(sx + r, sy);
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
    }
    ctx.fill();
  }

  // 7. Tumbling two-tone sakura petals (`sakura_wind`)
  if (lit.hasSakura) {
    const count = Math.max(10, Math.round(w / 22));
    for (let i = 0; i < count; i++) {
      const sx = x + (((i * 83.1 + t * (54 + (i % 3) * 20)) % w) + w) % w;
      const sy = y + (((i * 29.7 + t * (28 + (i % 4) * 11) + Math.sin(t * 2.1 + i) * 9) % h) + h) % h;
      const ang = t * 1.9 + i * 0.9;
      ctx.fillStyle = i % 2 === 0 ? "rgba(255, 184, 210, 0.92)" : "rgba(255, 222, 234, 0.90)";
      ctx.beginPath();
      ctx.ellipse(sx, sy, 4.0, 2.2, ang, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

// Unified panoramic window renderer: vivid time-of-day sky + graded vista + lights + weather + glass sheen!
// Accepts optional `panoRect` so multi-bay openings (e.g. Loft's 3 pier-framed bays) share ONE continuous skyline,
// ONE cloud layer, and ONE single moon/sun behind the piers!
function drawDynamicWindowScenery(
  ctx,
  rect,
  vistaImg,
  vistaId,
  lit,
  simTime,
  reducedMotion,
  lightningFlash,
  isBedroom = false,
  panoRect = rect,
) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.w, rect.h);
  ctx.clip();

  const t = reducedMotion ? 0 : simTime;
  const worldRect = panoRect || rect;

  // 1. Vivid time-of-day × weather anime sky gradient (completely replaces static painted glass!)
  drawSkyBackdropInRect(ctx, rect, lit);

  // 2. Composite illustrated `vista_*` panorama clearly with time & weather color grading!
  if (vistaImg && vistaImg.complete && vistaImg.naturalWidth > 0) {
    const imgW = vistaImg.naturalWidth;
    const imgH = vistaImg.naturalHeight;
    const scale = Math.max(worldRect.w / imgW, worldRect.h / imgH);
    const dw = imgW * scale;
    const dh = imgH * scale;
    const dx = worldRect.x + (worldRect.w - dw) * 0.5;
    const yBias = VISTA_Y_BIAS[vistaId] ?? 0.46;
    const dy = worldRect.y + (worldRect.h - dh) * yBias;

    ctx.save();
    ctx.globalAlpha = lit.vistaAlpha;
    ctx.drawImage(vistaImg, dx, dy, dw, dh);
    ctx.restore();

    // Balance warm sunset-painted `twilight_city` during crisp daytime so day vs dusk is unmistakably distinct
    if (vistaId === "twilight_city" && lit.phase === "day" && lit.skyMood === "clear") {
      ctx.fillStyle = "rgba(156, 212, 255, 0.24)";
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h * 0.58);
    }

    // Time-of-day & weather `multiply` color grading over the illustrated vista
    if (lit.vistaMultiplyAlpha > 0.01) {
      ctx.save();
      ctx.globalCompositeOperation = "multiply";
      ctx.fillStyle = rgbCss(lit.vistaMultiply, lit.vistaMultiplyAlpha);
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
      ctx.restore();
    }

    // Pre-baked upper-sky gradient veil smoothly replaces static painted sky with live sky gradient
    const veil = getOrBakeSkyVeilStrip(lit.phase, lit.skyMood, lit);
    if (veil) {
      ctx.drawImage(veil, rect.x, rect.y, rect.w, rect.h);
    } else {
      ctx.fillStyle = rgbCss(lit.skyTop, lit.nightFactor > 0.5 ? 0.65 : 0.35);
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h * 0.45);
    }

    // Subtle atmospheric horizon glaze (warm dusk glow, cool night depth, rainy haze)
    if (lit.vistaTintAlpha > 0.01) {
      ctx.fillStyle = rgbCss(lit.vistaTint, lit.vistaTintAlpha * 0.58);
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    }
  } else {
    drawProceduralMangaVista(ctx, worldRect, vistaId, lit, t, reducedMotion);
  }

  // 3. Celestial bodies (single moon/sun across full north panorama; stars only in bedroom!)
  drawWindowCelestials(ctx, worldRect, lit, t, reducedMotion, isBedroom);

  // 4. Drifting elongated upper-sky anime clouds
  drawWindowClouds(ctx, worldRect, lit, t);

  // 5. Sparkling night/dusk skyline windows, tech-park pavilions, coastal lighthouse & moonlit sea shimmer
  drawVistaNightAndDuskLights(ctx, worldRect, vistaId, lit, t, reducedMotion);

  // 6. Active weather layers inside windows (rainbow, fog, wind/leaves, rain + glass drops, thunder, snow, sakura)
  drawWindowWeatherOverlay(ctx, rect, lit, t, lightningFlash, worldRect);

  // 7. Translucent anime glass diagonal reflection sheen
  drawGlassSheen(ctx, rect, lit);

  ctx.restore();
}

function drawVistaInAperture(ctx, rect, vistaImg, vistaId, lit, simTime, reducedMotion, lightningFlash, isBedroom = false) {
  drawDynamicWindowScenery(ctx, rect, vistaImg, vistaId, lit, simTime, reducedMotion, lightningFlash, isBedroom, rect);
}

function drawVistaBlendOnBackdrop(
  ctx,
  rect,
  panels,
  themeId,
  pal,
  vistaImg,
  vistaId,
  lit,
  simTime,
  reducedMotion,
  lightningFlash,
  isBedroom,
  panoRect = rect,
) {
  drawDynamicWindowScenery(ctx, rect, vistaImg, vistaId, lit, simTime, reducedMotion, lightningFlash, isBedroom, panoRect);
  // Redraw crisp hand-inked architectural mullions & outer frame ON TOP so framing stays razor sharp!
  drawThemeWindowMullions(ctx, rect, panels, themeId, pal, lit, isBedroom);
}

// ============================================================================
// North Exterior Sky Grading, Indoor Hallway Lighting & Exterior Weather
// (Strictly separates outdoor north sky from dry indoor hallways & lit suite!)
// ============================================================================

function drawOutdoorPerimeterBackdropGrade(ctx, themeId, lit, simTime, reducedMotion) {
  const t = reducedMotion ? 0 : simTime;

  // A. NORTH EXTERIOR SKY / SKYLINE / CAMPUS (strictly outside north curtain wall!)
  ctx.save();
  clipNorthExteriorSky(ctx, themeId);

  // 1. Vivid time-of-day × weather sky/skyline color grade
  const skyA = Math.max(lit.outdoorSkyAlpha, lit.outdoorAlpha);
  if (skyA > 0.01) {
    ctx.save();
    ctx.globalCompositeOperation = "multiply";
    ctx.fillStyle = rgbCss(lit.outdoorSkyColor, clamp(skyA * 0.78, 0, 0.82));
    ctx.fillRect(0, 0, WORLD_W, 620);
    ctx.restore();

    ctx.fillStyle = rgbCss(lit.outdoorColor, clamp(skyA * 0.56, 0, 0.62));
    ctx.fillRect(0, 0, WORLD_W, 620);
  }

  // 2. Twinkling stars in north exterior sky at evening/night (clear/snow)
  if (lit.nightFactor > 0.55 && lit.skyMood !== "storm" && lit.skyMood !== "rain" && lit.fogAlpha < 0.4) {
    const starVis = lit.skyMood === "cloudy" ? 0.18 : 1.0;
    ctx.fillStyle = "#fff8df";
    for (let i = 0; i < 42; i++) {
      const sx = ((i * 157 + 41) % (WORLD_W - 60)) + 30;
      const sy = ((i * 43 + 11) % 128) + 8;
      const tw = reducedMotion ? 0.85 : 0.45 + 0.55 * Math.sin(t * 2.1 + i * 1.4);
      ctx.globalAlpha = clamp(tw * starVis * (lit.nightFactor - 0.35), 0, 0.90);
      const sz = i % 4 === 0 ? 2.4 : 1.6;
      ctx.fillRect(sx, sy, sz, sz);
    }
    ctx.globalAlpha = 1;
  }

  // 3. Glowing distant skyscraper windows in exterior skyline (loft / coastal / kyoto) at dusk/night
  if ((lit.nightFactor > 0.42 || lit.duskFactor > 0.55) && themeId !== "nordic") {
    const lf = lit.nightFactor > 0.42
      ? clamp((lit.nightFactor - 0.42) / 0.54, 0, 1)
      : clamp((lit.duskFactor - 0.55) * 1.1, 0, 0.45);
    for (let i = 0; i < 32; i++) {
      const bx = 42 + ((i * 131 + 29) % (WORLD_W - 84));
      const by = 48 + ((i * 37 + 13) % 92);
      ctx.fillStyle = i % 4 === 0
        ? `rgba(176, 224, 255, ${(lf * 0.72).toFixed(2)})`
        : `rgba(255, 224, 146, ${(lf * 0.78).toFixed(2)})`;
      ctx.fillRect(bx, by, 4, 2.8);
    }
  }

  // 4. Exterior snow frost cap along north building cornice when snowing
  if (lit.snowIntensity > 0.08) {
    const si = lit.snowIntensity;
    const snowCol = lit.nightFactor > 0.5
      ? `rgba(198, 222, 248, ${(0.80 * si).toFixed(2)})`
      : `rgba(248, 252, 255, ${(0.92 * si).toFixed(2)})`;
    const snowEdge = lit.nightFactor > 0.5
      ? "rgba(88, 118, 164, 0.45)"
      : "rgba(150, 178, 206, 0.48)";

    ctx.fillStyle = snowCol;
    ctx.strokeStyle = snowEdge;
    ctx.lineWidth = 1.2;

    // Main north roofline snow cap
    ctx.beginPath();
    ctx.moveTo(SHELL_WEST_X - 4, SHELL_NORTH_Y);
    for (let sx = SHELL_WEST_X - 4; sx <= SHELL_MAIN_EAST_X + 4; sx += 32) {
      const wave = Math.sin(sx * 0.025) * 2.8;
      ctx.lineTo(sx, SHELL_NORTH_Y - 7.5 + wave);
    }
    ctx.lineTo(SHELL_MAIN_EAST_X + 4, SHELL_NORTH_Y);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // East annex north roofline snow cap
    ctx.beginPath();
    ctx.moveTo(SHELL_MAIN_EAST_X, SHELL_ANNEX_NORTH_Y);
    for (let sx = SHELL_MAIN_EAST_X; sx <= SHELL_ANNEX_EAST_X + 4; sx += 28) {
      const wave = Math.cos(sx * 0.03) * 2.4;
      ctx.lineTo(sx, SHELL_ANNEX_NORTH_Y - 6.5 + wave);
    }
    ctx.lineTo(SHELL_ANNEX_EAST_X + 4, SHELL_ANNEX_NORTH_Y);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }

  ctx.restore();

  // B. SECONDARY HALLWAY EXTERIOR WINDOWS (Coastal far west/east side windows)
  if (themeId === "coastal") {
    const sideWins = COASTAL_HALL_WIN_RECTS;
    const tintA = Math.max(lit.vistaTintAlpha, lit.outdoorAlpha * 0.72);
    if (tintA > 0.04) {
      ctx.save();
      for (let i = 0; i < sideWins.length; i++) {
        const wr = sideWins[i];
        ctx.fillStyle = rgbCss(lit.outdoorSkyColor, clamp(tintA * 0.78, 0, 0.68));
        ctx.fillRect(wr.x, wr.y, wr.w, wr.h);
      }
      ctx.restore();
    }
  }

  // C. INDOOR PUBLIC HALLWAY & ELEVATOR LOBBY (100% dry indoors! Calm evening/night dimming + ceiling downlights!)
  const hallDim = lit.nightFactor > 0.5
    ? clamp(0.24 + (lit.nightFactor - 0.5) * 0.24, 0.24, 0.36)
    : lit.duskFactor > 0.4
      ? 0.14
      : lit.hasThunder
        ? 0.14
        : lit.rainIntensity > 0.5
          ? 0.09
          : 0.0;

  if (hallDim > 0.01) {
    ctx.save();
    clipIndoorHallwayPerimeter(ctx, themeId);
    ctx.fillStyle = lit.duskFactor > 0.4 && lit.nightFactor < 0.5
      ? `rgba(42, 46, 72, ${hallDim.toFixed(3)})`
      : `rgba(18, 28, 56, ${hallDim.toFixed(3)})`;
    ctx.fillRect(0, SHELL_NORTH_Y, WORLD_W, WORLD_H - SHELL_NORTH_Y);

    // Subtle warm recessed architectural ceiling downlights in SE elevator lobby & south corridor at night
    if (lit.nightFactor > 0.42) {
      const lf = clamp((lit.nightFactor - 0.42) / 0.54, 0, 1);
      const warmStamp = getWarmGlowStamp();
      ctx.globalCompositeOperation = "lighter";
      drawGlowPoolAt(ctx, 1690, 742, 84, lf * 0.34, warmStamp, "#ffd684");
      drawGlowPoolAt(ctx, 1810, 742, 76, lf * 0.30, warmStamp, "#ffd684");
      drawGlowPoolAt(ctx, 880, 1048, 92, lf * 0.26, warmStamp, "#ffd684");
      drawGlowPoolAt(ctx, 118, 560, 74, lf * 0.22, warmStamp, "#ffd684");
    }
    ctx.restore();
  }
}

function drawOutdoorPerimeterWeatherParticles(ctx, themeId, lit, simTime, reducedMotion, lightningFlash) {
  const hasAny =
    lit.rainIntensity > 0.05 ||
    lit.snowIntensity > 0.05 ||
    lit.leafIntensity > 0.05 ||
    lit.hasSakura ||
    lit.fogAlpha > 0.05 ||
    lit.hasThunder;
  if (!hasAny) return;

  const t = reducedMotion ? 0 : simTime;
  const maxSkyY = themeId === "nordic" ? 612 : themeId === "kyoto" ? 392 : 230;

  ctx.save();
  // STRICTLY clipped to NORTH EXTERIOR SKY above building roofline — ZERO weather inside building corridors or suite!
  clipNorthExteriorSky(ctx, themeId);

  // 1. Rolling outdoor fog/mist clouds (`overcast_mist`, `storm_fog`)
  if (lit.fogAlpha > 0.05) {
    const mistCol = lit.nightFactor > 0.5
      ? `rgba(124, 146, 184, ${(lit.fogAlpha * 0.38).toFixed(2)})`
      : `rgba(232, 240, 248, ${(lit.fogAlpha * 0.48).toFixed(2)})`;
    ctx.fillStyle = mistCol;
    for (let i = 0; i < 10; i++) {
      const u = ((i * 0.17 + t * (0.012 + (i % 3) * 0.004)) % 1.3) - 0.15;
      const mx = u * WORLD_W;
      const my = 48 + ((i * 53) % Math.max(80, maxSkyY - 56));
      ctx.beginPath();
      ctx.ellipse(mx, my, 210 + (i % 3) * 55, 44 + (i % 2) * 14, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 2. Subtle atmospheric upper-sky rain threads (delicate distant-sky scale — NEVER thick harsh bars across roofs!)
  if (lit.rainIntensity > 0.05) {
    const ri = lit.rainIntensity;
    const midCount = Math.round(46 + ri * 54);
    const dxMid = -(5 + ri * 6);
    const dyMid = 14 + ri * 10;
    ctx.strokeStyle = lit.nightFactor > 0.5
      ? "rgba(176, 212, 252, 0.24)"
      : "rgba(210, 234, 255, 0.30)";
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    for (let i = 0; i < midCount; i++) {
      const rx = (((i * 193.7 + t * (140 + (i % 3) * 40) * -0.42) % WORLD_W) + WORLD_W) % WORLD_W;
      const ry = (((i * 89.3 + t * (280 + (i % 4) * 70)) % (maxSkyY + 32)) - 16);
      ctx.moveTo(rx, ry);
      ctx.lineTo(rx + dxMid, ry + dyMid);
    }
    ctx.stroke();

    const fgCount = Math.round(28 + ri * 36);
    const dxFg = -(6.5 + ri * 8);
    const dyFg = 20 + ri * 11;
    ctx.strokeStyle = lit.nightFactor > 0.5
      ? "rgba(214, 236, 255, 0.36)"
      : "rgba(236, 248, 255, 0.42)";
    ctx.lineWidth = 1.05;
    ctx.beginPath();
    for (let i = 0; i < fgCount; i++) {
      const rx = (((i * 251.3 + 47 + t * (180 + (i % 3) * 48) * -0.45) % WORLD_W) + WORLD_W) % WORLD_W;
      const ry = (((i * 127.9 + t * (360 + (i % 4) * 80)) % (maxSkyY + 40)) - 20);
      ctx.moveTo(rx, ry);
      ctx.lineTo(rx + dxFg, ry + dyFg);
    }
    ctx.stroke();
  }

  // 3. Outdoor thunder flash pulse (`thunder`)
  if (lit.hasThunder) {
    const pulse = lightningFlash > 0
      ? lightningFlash
      : Math.max(0, Math.sin(t * 0.9) * Math.sin(t * 7.3) - 0.86) * 6.2;
    if (pulse > 0.04) {
      ctx.fillStyle = `rgba(222, 238, 255, ${clamp(pulse * 0.42, 0, 0.46).toFixed(2)})`;
      ctx.fillRect(0, 0, WORLD_W, maxSkyY);
    }
  }

  // 4. Delicate upper-sky drifting snowflakes (`snow`, `sleet`)
  if (lit.snowIntensity > 0.05) {
    const si = lit.snowIntensity;
    const count = Math.round(48 + si * 36);
    ctx.fillStyle = lit.nightFactor > 0.5
      ? "rgba(196, 224, 255, 0.22)"
      : "rgba(255, 255, 255, 0.28)";
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const sway = Math.sin(t * 1.25 + i * 1.6) * 20;
      const sx = (((i * 197.3 + sway + t * (18 + lit.windStrength * 22)) % WORLD_W) + WORLD_W) % WORLD_W;
      const sy = (((i * 73.7 + t * (36 + (i % 4) * 12)) % maxSkyY) + maxSkyY) % maxSkyY;
      const r = 2.0 + (i % 3) * 0.7;
      ctx.moveTo(sx + r, sy);
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
    }
    ctx.fill();

    ctx.fillStyle = "rgba(255, 255, 255, 0.76)";
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const sway = Math.sin(t * 1.25 + i * 1.6) * 20;
      const sx = (((i * 197.3 + sway + t * (18 + lit.windStrength * 22)) % WORLD_W) + WORLD_W) % WORLD_W;
      const sy = (((i * 73.7 + t * (36 + (i % 4) * 12)) % maxSkyY) + maxSkyY) % maxSkyY;
      const r = 1.15 + (i % 3) * 0.45;
      ctx.moveTo(sx + r, sy);
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
    }
    ctx.fill();
  }

  // 5. Outdoor sweeping wind ribbons & blowing leaves (`breeze`, `wind`, windy storms)
  if (lit.windStrength >= 0.74 && lit.rainIntensity < 0.25) {
    ctx.strokeStyle = lit.nightFactor > 0.5 ? "rgba(202, 226, 255, 0.34)" : "rgba(255, 255, 255, 0.64)";
    ctx.lineWidth = 2.0;
    ctx.lineCap = "round";
    ctx.beginPath();
    for (let i = 0; i < 8; i++) {
      const u = ((i * 0.21 + t * (0.20 + (i % 3) * 0.04)) % 1.24) - 0.12;
      const wx = u * WORLD_W;
      const wy = 24 + ((i * 67) % Math.max(90, maxSkyY - 36));
      ctx.moveTo(wx, wy);
      ctx.quadraticCurveTo(wx + 52, wy - 12, wx + 108, wy - 2);
    }
    ctx.stroke();
  }

  if (lit.leafIntensity > 0.06) {
    const leafPal = lit.nightFactor > 0.55
      ? LEAF_COLORS_NIGHT
      : lit.duskFactor > 0.4
        ? LEAF_COLORS_DUSK
        : LEAF_COLORS_DAY;
    const count = Math.round(14 + lit.leafIntensity * 18);
    for (let i = 0; i < count; i++) {
      const lx = (((i * 179.3 + t * (125 + (i % 3) * 38)) % WORLD_W) + WORLD_W) % WORLD_W;
      const ly = (((i * 61.7 + t * (28 + (i % 4) * 10) + Math.sin(t * 2.4 + i) * 16) % maxSkyY) + maxSkyY) % maxSkyY;
      const ang = t * 2.6 + i * 1.15;
      ctx.fillStyle = leafPal[i % leafPal.length];
      ctx.beginPath();
      ctx.ellipse(lx, ly, 5.8, 2.8, ang, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "rgba(45, 34, 38, 0.35)";
      ctx.lineWidth = 0.8;
      ctx.stroke();
    }
  }

  // 6. Outdoor tumbling pink sakura petals (`sakura_wind`)
  if (lit.hasSakura) {
    const count = 42;
    for (let i = 0; i < count; i++) {
      const sx = (((i * 167.1 + t * (72 + (i % 3) * 24)) % WORLD_W) + WORLD_W) % WORLD_W;
      const sy = (((i * 59.7 + t * (34 + (i % 4) * 12) + Math.sin(t * 2.0 + i) * 14) % maxSkyY) + maxSkyY) % maxSkyY;
      const ang = t * 2.1 + i * 0.95;
      ctx.fillStyle = i % 2 === 0 ? "rgba(255, 182, 208, 0.92)" : "rgba(255, 224, 236, 0.90)";
      ctx.beginPath();
      ctx.ellipse(sx, sy, 5.0, 2.6, ang, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  ctx.restore();
}

// ============================================================================
// Interior Sunbeams, Floor Shade Modulation, Wall Clock, Studio Sign & Hover
// ============================================================================

function drawWindowFloorSunbeams(ctx, lit, simTime, reducedMotion, hasBackdrop) {
  // When overcast / rain / thunder / snow / fog / evening / night: sunbeams vanish COMPLETELY!
  if (lit.sunAlpha < 0.02) {
    // Gently soften the backdrop's baked daytime sunlight patches along the north floor
    if (hasBackdrop && lit.shadeFloorAlpha > 0.01) {
      const baseA = lit.shadeFloorAlpha;
      const shadeRgb = lit.nightFactor > 0.5 ? RGB_SHADE_NIGHT : RGB_SHADE_CLOUD;
      ctx.save();
      // Stepped fade bands (zero createLinearGradient!) over north main floor & north bedroom floor
      ctx.fillStyle = rgbCss(shadeRgb, baseA);
      ctx.fillRect(MAIN_FLOOR_X0, MAIN_FLOOR_Y0, MAIN_FLOOR_W, 84);
      ctx.fillRect(ANNEX_FLOOR_X0, ANNEX_FLOOR_Y0, ANNEX_FLOOR_X1 - ANNEX_FLOOR_X0, 56);
      ctx.fillStyle = rgbCss(shadeRgb, baseA * 0.58);
      ctx.fillRect(MAIN_FLOOR_X0, MAIN_FLOOR_Y0 + 84, MAIN_FLOOR_W, 56);
      ctx.fillRect(ANNEX_FLOOR_X0, ANNEX_FLOOR_Y0 + 56, ANNEX_FLOOR_X1 - ANNEX_FLOOR_X0, 34);
      ctx.fillStyle = rgbCss(shadeRgb, baseA * 0.24);
      ctx.fillRect(MAIN_FLOOR_X0, MAIN_FLOOR_Y0 + 140, MAIN_FLOOR_W, 40);
      ctx.restore();
    }
    return;
  }

  const shimmer = reducedMotion ? 1 : 0.93 + 0.07 * Math.sin(simTime * 0.7);
  const strengthMul = hasBackdrop ? 0.72 : 1.0;
  const a1 = lit.sunAlpha * 0.68 * shimmer * strengthMul;
  const a2 = lit.sunAlpha * 0.36 * shimmer * strengthMul;
  const col1 = rgbCss(lit.sunColor, a1);
  const col2 = rgbCss(lit.sunColor, a2);

  // Time-of-day sun angle: dawn slants slightly left, day diagonal right, dusk long dramatic golden shafts!
  const dropMul = lit.duskFactor > 0.4 ? 1.38 : lit.dawnFactor > 0.4 ? 1.14 : 1.0;
  const slantMul = lit.duskFactor > 0.4 ? 1.65 : lit.dawnFactor > 0.4 ? -0.95 : 1.0;

  ctx.save();
  ctx.beginPath();
  ctx.rect(MAIN_FLOOR_X0, MAIN_FLOOR_Y0, MAIN_FLOOR_W, MAIN_FLOOR_H);
  ctx.rect(ANNEX_FLOOR_X0, ANNEX_FLOOR_Y0, ANNEX_FLOOR_X1 - ANNEX_FLOOR_X0, ANNEX_FLOOR_Y1 - ANNEX_FLOOR_Y0);
  ctx.clip();

  for (let i = 0; i < SUN_SHAFTS.length; i++) {
    const s = SUN_SHAFTS[i];
    const x0 = s[0];
    const y0 = s[1];
    const w = s[2];
    const drop = s[3] * dropMul;
    const slant = s[4] * slantMul;

    // Upper brighter half of shaft
    ctx.fillStyle = col1;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x0 + w, y0);
    ctx.lineTo(x0 + w + slant * 0.55, y0 + drop * 0.55);
    ctx.lineTo(x0 + slant * 0.55, y0 + drop * 0.55);
    ctx.closePath();
    ctx.fill();

    // Softer far half of shaft
    ctx.fillStyle = col2;
    ctx.beginPath();
    ctx.moveTo(x0 + slant * 0.55, y0 + drop * 0.55);
    ctx.lineTo(x0 + w + slant * 0.55, y0 + drop * 0.55);
    ctx.lineTo(x0 + w + slant, y0 + drop);
    ctx.lineTo(x0 + slant, y0 + drop);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

function drawAnalogWallClock(ctx, _layout, townHour, pal) {
  // Petite brass analog clock perched neatly on the upper north wall header beam (clear of glass mullions!)
  const cx = 672;
  const cy = 170;
  const r = 12;

  ctx.fillStyle = "rgba(45, 34, 38, 0.16)";
  ctx.beginPath();
  ctx.arc(cx + 2, cy + 3, r + 1.5, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = pal.brass;
  ctx.strokeStyle = pal.ink;
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.arc(cx, cy, r + 2, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = "#fffaf0";
  ctx.beginPath();
  ctx.arc(cx, cy, r - 1.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = MANGA_INK_SOFT;
  ctx.lineWidth = 0.9;
  ctx.stroke();

  ctx.strokeStyle = pal.ink;
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2;
    ctx.moveTo(cx + Math.cos(a) * (r - 5.5), cy + Math.sin(a) * (r - 5.5));
    ctx.lineTo(cx + Math.cos(a) * (r - 2.5), cy + Math.sin(a) * (r - 2.5));
  }
  ctx.stroke();

  const hNorm = ((Number(townHour) || 10.15) % 24 + 24) % 24;
  const hrAng = ((hNorm % 12) / 12) * Math.PI * 2 - Math.PI * 0.5;
  const minAng = (hNorm % 1) * Math.PI * 2 - Math.PI * 0.5;

  ctx.lineCap = "round";
  ctx.strokeStyle = pal.ink;
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(cx + Math.cos(hrAng) * (r * 0.48), cy + Math.sin(hrAng) * (r * 0.48));
  ctx.stroke();

  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(cx + Math.cos(minAng) * (r * 0.72), cy + Math.sin(minAng) * (r * 0.72));
  ctx.stroke();

  ctx.fillStyle = pal.brass;
  ctx.beginPath();
  ctx.arc(cx, cy, 2.2, 0, Math.PI * 2);
  ctx.fill();
}

function drawWallStudioSignOrArt(ctx, groupName, pal) {
  const cleanName = typeof groupName === "string" ? groupName.trim() : "";
  if (cleanName.length === 0) return;

  const cx = 880;
  const cy = 169;
  const display = cleanName.length > 10 ? `${cleanName.slice(0, 9)}…` : cleanName;
  const pw = clamp(Math.max(78, display.length * 10.5 + 24), 78, 156);
  const ph = 21;
  const px = cx - pw * 0.5;
  const py = cy - ph * 0.5;

  ctx.fillStyle = "rgba(45, 34, 38, 0.16)";
  ctx.fillRect(px + 2, py + 2.5, pw, ph);

  drawInkRect(ctx, px, py, pw, ph, pal.signWood, pal.ink, 1.7);
  ctx.strokeStyle = pal.signTrim;
  ctx.lineWidth = 1.0;
  ctx.strokeRect(px + 3, py + 3, pw - 6, ph - 6);

  ctx.save();
  ctx.font = '700 11px "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillStyle = "#fff9ed";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(display, cx, cy + 0.5, pw - 14);
  ctx.restore();
}

function drawHoveredZoneFloorHighlight(ctx, state, pal) {
  const hovered = state?.hoveredHit;
  if (!hovered || hovered.kind !== "zone" || !hovered.data?.bounds) return;
  const b = hovered.data.bounds;
  const x = ORIGIN_X + b.gx * CELL_W;
  const y = ORIGIN_Y + b.gy * CELL_H;
  const w = b.gw * CELL_W;
  const h = b.gh * CELL_H;

  ctx.save();
  ctx.fillStyle = "rgba(255, 245, 214, 0.16)";
  ctx.fillRect(x + 2, y + 2, w - 4, h - 4);
  ctx.strokeStyle = hovered.color || pal.accent;
  ctx.globalAlpha = 0.55;
  ctx.lineWidth = 2.0;
  ctx.setLineDash([7, 5]);
  ctx.strokeRect(x + 3, y + 3, w - 6, h - 6);
  ctx.setLineDash([]);
  ctx.restore();
}

// ============================================================================
// Public Render Pass 1: drawMangaBackdrop25D(ctx, layout, state)
// ============================================================================

export function drawMangaBackdrop25D(ctx, layout, state = {}) {
  const pal = getThemePalette(layout);
  const themeId = layout?.themeId || "nordic";
  const vistaId =
    layout?.theme?.vista ||
    layout?.theme?.exteriorView ||
    layout?.exteriorView ||
    "city";
  const simTime = Number(state?.simTime) || 0;
  const townHour = state?.townHour ?? 11;
  const dayPhase = state?.dayPhase;
  const weather = state?.weather || "sun";
  const reducedMotion = Boolean(state?.reducedMotion);
  const lightningFlash = Number(state?.lightningFlash) || 0;

  const lit = computeMangaLighting25D(dayPhase, townHour, weather, lightingScratch);

  const backdropImg = getOffice25DBackdrop(themeId);
  const vistaImg = getOffice25DVista(vistaId);
  const hasBackdrop = Boolean(backdropImg && backdropImg.complete && backdropImg.naturalWidth > 0);

  if (hasBackdrop) {
    const transparentWins = hasTransparentNorthWindows(backdropImg);
    if (transparentWins) {
      drawVistaInAperture(ctx, NORTH_VISTA_RECT, vistaImg, vistaId, lit, simTime, reducedMotion, lightningFlash, false);
      drawVistaInAperture(ctx, BEDROOM_VISTA_RECT, vistaImg, vistaId, lit, simTime, reducedMotion, lightningFlash, true);
      ctx.drawImage(backdropImg, 0, 0, WORLD_W, WORLD_H);
    } else {
      // 1. Full 2048×1152 AI-illustrated manga studio & diverse floor backdrop
      ctx.drawImage(backdropImg, 0, 0, WORLD_W, WORLD_H);
      // 2. Replace static window glass with vivid time-of-day sky + graded vista + weather + crisp mullions ON TOP!
      drawVistaBlendOnBackdrop(
        ctx,
        NORTH_VISTA_RECT,
        6,
        themeId,
        pal,
        vistaImg,
        vistaId,
        lit,
        simTime,
        reducedMotion,
        lightningFlash,
        false,
        NORTH_VISTA_RECT,
      );
      drawVistaBlendOnBackdrop(
        ctx,
        BEDROOM_VISTA_RECT,
        2,
        themeId,
        pal,
        vistaImg,
        vistaId,
        lit,
        simTime,
        reducedMotion,
        lightningFlash,
        true,
        BEDROOM_VISTA_RECT,
      );
    }
  } else {
    // Seamless hand-inked architectural fallback (4 distinct floor materials)
    drawVistaInAperture(ctx, NORTH_VISTA_RECT, vistaImg, vistaId, lit, simTime, reducedMotion, lightningFlash, false);
    drawVistaInAperture(ctx, BEDROOM_VISTA_RECT, vistaImg, vistaId, lit, simTime, reducedMotion, lightningFlash, true);
    const shell = getOrBakeFallbackShell(themeId, pal);
    if (shell) {
      ctx.drawImage(shell, 0, 0, WORLD_W, WORLD_H);
    } else {
      paintMangaArchitecturalShell(ctx, pal, themeId);
    }
  }

  // 3. Distinct outdoor-perimeter time-of-day atmosphere, night lights, puddle ripples & roof snow frost
  //    (strictly clipped OUTSIDE studio cutaway walls so indoor floor stays warm & dry!)
  drawOutdoorPerimeterBackdropGrade(ctx, themeId, lit, simTime, reducedMotion);

  // 4. Time & weather modulated interior floor sunlight shafts (vanish cleanly on overcast/rain/snow/night!)
  drawWindowFloorSunbeams(ctx, lit, simTime, reducedMotion, hasBackdrop);

  // 5. Hovered interactive zone highlight on floor
  drawHoveredZoneFloorHighlight(ctx, state, pal);

  // 6. Live analog wall clock + real group studio sign
  drawAnalogWallClock(ctx, layout, townHour, pal);
  drawWallStudioSignOrArt(ctx, state?.groupName, pal);
}

// ============================================================================
// Public Render Pass 2: drawMangaForegroundPass25D(ctx, layout, state)
// ============================================================================

function drawHangingPendantLamp(ctx, wx, wy, lampIntensity, pal, pendantEntry, anchorTopY = 184) {
  if (pendantEntry?.img && pendantEntry.img.complete && pendantEntry.img.naturalWidth > 0) {
    const img = pendantEntry.img;
    const sx = Number.isFinite(pendantEntry.sx) ? pendantEntry.sx : 0;
    const sy = Number.isFinite(pendantEntry.sy) ? pendantEntry.sy : 0;
    const sw = Number.isFinite(pendantEntry.sw) && pendantEntry.sw > 0 ? pendantEntry.sw : img.naturalWidth;
    const sh = Number.isFinite(pendantEntry.sh) && pendantEntry.sh > 0 ? pendantEntry.sh : img.naturalHeight;
    // Crop below the sprite's baked top rosette so a continuous slim brass rod anchors cleanly to the ceiling header beam!
    const cropTop = Math.round(sh * 0.15);
    const cropH = Math.max(1, sh - cropTop);
    const drawH = 38;
    const drawW = clamp(drawH * (sw / cropH), 22, 34);
    const shadeTopY = wy - drawH + 8;

    // Small architectural ceiling canopy cap anchored flush to the header beam + slender suspension rod
    if (shadeTopY > anchorTopY + 4) {
      ctx.fillStyle = pal.brass || "#c8a35a";
      ctx.fillRect(wx - 4, anchorTopY, 8, 3);
      ctx.strokeStyle = pal.ink || MANGA_INK;
      ctx.lineWidth = 0.8;
      ctx.strokeRect(wx - 4, anchorTopY, 8, 3);

      ctx.strokeStyle = "rgba(62, 46, 38, 0.72)";
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(wx, anchorTopY + 3);
      ctx.lineTo(wx, shadeTopY + 4);
      ctx.stroke();
    }
    ctx.drawImage(img, sx, sy + cropTop, sw, cropH, wx - drawW * 0.5, shadeTopY, drawW, drawH);
  } else {
    const cordTopY = anchorTopY;
    ctx.strokeStyle = MANGA_INK_SOFT;
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.moveTo(wx, cordTopY);
    ctx.lineTo(wx, wy - 11);
    ctx.stroke();

    ctx.fillStyle = pal.brass;
    ctx.strokeStyle = pal.ink;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(wx - 3.5, wy - 11);
    ctx.lineTo(wx + 3.5, wy - 11);
    ctx.quadraticCurveTo(wx + 12, wy - 3, wx + 13, wy + 4);
    ctx.lineTo(wx - 13, wy + 4);
    ctx.quadraticCurveTo(wx - 12, wy - 3, wx - 3.5, wy - 11);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = pal.brassHi;
    ctx.beginPath();
    ctx.ellipse(wx - 3.2, wy - 3, 2.6, 4.4, 0.25, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = lampIntensity > 0.2 ? "#fff4c6" : "#f5ebd6";
    ctx.beginPath();
    ctx.ellipse(wx, wy + 4, 10.5, 3.0, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = pal.ink;
    ctx.lineWidth = 1.1;
    ctx.stroke();
  }
}

function drawGlowPoolAt(ctx, wx, wy, radius, alpha, stamp, fallbackRgb) {
  if (alpha <= 0.01) return;
  if (stamp) {
    ctx.globalAlpha = clamp(alpha, 0, 0.9);
    ctx.drawImage(stamp, wx - radius, wy - radius, radius * 2, radius * 2);
  } else {
    ctx.globalAlpha = clamp(alpha * 0.26, 0, 0.45);
    ctx.fillStyle = fallbackRgb;
    ctx.beginPath();
    ctx.arc(wx, wy, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = clamp(alpha * 0.34, 0, 0.55);
    ctx.beginPath();
    ctx.arc(wx, wy, radius * 0.52, 0, Math.PI * 2);
    ctx.fill();
  }
}

export function drawMangaForegroundPass25D(ctx, layout, state = {}) {
  const pal = getThemePalette(layout);
  const simTime = Number(state?.simTime) || 0;
  const townHour = state?.townHour ?? 11;
  const dayPhase = state?.dayPhase;
  const weather = state?.weather || "sun";
  const reducedMotion = Boolean(state?.reducedMotion);
  const lightningFlash = Number(state?.lightningFlash) || 0;
  const lit = computeMangaLighting25D(dayPhase, townHour, weather, lightingScratch);

  // 1. Subtle south architectural cutaway lip framing the foreground edge cleanly
  const backdropImg = getOffice25DBackdrop(layout?.themeId || "nordic");
  const hasBackdrop = Boolean(backdropImg && backdropImg.complete && backdropImg.naturalWidth > 0);
  ctx.save();
  if (hasBackdrop) {
    ctx.strokeStyle = "rgba(45, 34, 38, 0.24)";
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(MAIN_FLOOR_X0, MAIN_FLOOR_Y1 - 1);
    ctx.lineTo(MAIN_FLOOR_X1, MAIN_FLOOR_Y1 - 1);
    ctx.stroke();
  } else {
    ctx.fillStyle = pal.cutawayTop;
    ctx.fillRect(MAIN_FLOOR_X0 - 2, MAIN_FLOOR_Y1 - 2, MAIN_FLOOR_W + 4, 5);
    ctx.strokeStyle = pal.ink;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(MAIN_FLOOR_X0 - 2, MAIN_FLOOR_Y1 - 2);
    ctx.lineTo(MAIN_FLOOR_X1 + 2, MAIN_FLOOR_Y1 - 2);
    ctx.stroke();
    ctx.fillStyle = pal.brass;
    ctx.beginPath();
    ctx.arc(MAIN_FLOOR_X0, MAIN_FLOOR_Y1, 3.2, 0, Math.PI * 2);
    ctx.arc(MAIN_FLOOR_X1, MAIN_FLOOR_Y1, 3.2, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  // 2. Hanging brass pendant lamps over north-wall Espresso Bars (anchored cleanly to north header y=184, well above credenza items;
  //    omit floating mid-room ceiling pendants for panoramic mid-room island cafes so no disconnected cords hang over desks!)
  const pendants = layout?.espressoBar?.pendants;
  if (Array.isArray(pendants) && pendants.length > 0) {
    const pendantEntry = getOffice25DProp("pendant_lamp");
    for (let i = 0; i < pendants.length; i++) {
      const p = pendants[i];
      if (p.gy > 10) continue;
      const wx = ORIGIN_X + (p.gx + 0.5) * CELL_W;
      const wy = 264; // shade bottom ~272, cleanly 13px above snack_credenza kettle (~285)
      drawHangingPendantLamp(ctx, wx, wy, lit.lampIntensity, pal, pendantEntry, NORTH_VISTA_RECT.y);
    }
  }

  // 3. Drifting sunlit dust motes & golden sparkles inside main floor (sunny phases only)
  if (lit.sunAlpha > 0.04) {
    const t = reducedMotion ? 0 : simTime;
    const count = lit.isSparkle ? 28 : 18;
    ctx.save();
    for (let i = 0; i < count; i++) {
      const seed = i * 137.5;
      const mx = MAIN_FLOOR_X0 + 42 + (((seed * 9.7 + t * (6 + (i % 4) * 2.5)) % (MAIN_FLOOR_W - 84)) + (MAIN_FLOOR_W - 84)) % (MAIN_FLOOR_W - 84);
      const my = MAIN_FLOOR_Y0 + 28 + ((i * 53) % 290) + Math.sin(t * 0.9 + i * 1.3) * 10;
      const pulse = 0.4 + 0.6 * Math.sin(t * 1.6 + i * 2.1);
      const r = 1.3 + (i % 3) * 0.65;
      const alpha = clamp(lit.sunAlpha * (lit.isSparkle ? 1.8 : 1.2) * pulse, 0, 0.72);
      ctx.fillStyle = rgbCss(lit.sunColor, alpha);
      ctx.beginPath();
      ctx.arc(mx, my, r, 0, Math.PI * 2);
      ctx.fill();
      if (lit.isSparkle && i % 3 === 0 && pulse > 0.68) {
        const gl = r * 2.8;
        ctx.fillStyle = `rgba(255, 250, 224, ${(alpha * 1.1).toFixed(2)})`;
        ctx.fillRect(mx - gl, my - 0.6, gl * 2, 1.2);
        ctx.fillRect(mx - 0.6, my - gl, 1.2, gl * 2);
      }
    }
    ctx.restore();
  }

  // 4. Cozy INTERIOR-ONLY atmospheric color grade (keeps indoor studio warm & crisp while outdoor is dramatic!)
  if (lit.gradeAlpha > 0.008) {
    ctx.save();
    clipStudioInterior(ctx);
    ctx.fillStyle = rgbCss(lit.gradeColor, lit.gradeAlpha);
    ctx.fillRect(SHELL_WEST_X, SHELL_NORTH_Y, SHELL_ANNEX_EAST_X - SHELL_WEST_X, SHELL_MAIN_SOUTH_Y - SHELL_NORTH_Y);
    ctx.restore();
  }

  // 5. Warm Evening / Night / Rainy Lamp Glow Pools (pre-baked radial stamps, ZERO shadowBlur, ZERO gradients!)
  const lampMul = Number.isFinite(Number(state?.lampEmissiveScale))
    ? Number(state.lampEmissiveScale)
    : 1.0;
  const effLamp = clamp(lit.lampIntensity * lampMul, 0, 1);

  if (effLamp > 0.06 && layout) {
    const warmStamp = getWarmGlowStamp();
    const coolStamp = getCoolGlowStamp();
    ctx.save();
    ctx.globalCompositeOperation = "lighter";

    const desks = layout.desks || [];
    for (let i = 0; i < desks.length; i++) {
      const d = desks[i];
      const lx = ORIGIN_X + (d.lampX + 0.5) * CELL_W;
      const ly = ORIGIN_Y + (d.lampY + 0.35) * CELL_H - 12;
      drawGlowPoolAt(ctx, lx, ly, 62, effLamp * 0.36, warmStamp, "#ffce7a");

      const mx = ORIGIN_X + (d.gx + 1.45) * CELL_W;
      const my = ORIGIN_Y + (d.gy + 0.45) * CELL_H - 14;
      drawGlowPoolAt(ctx, mx, my, 44, effLamp * 0.18, coolStamp, "#90caff");
    }

    if (Array.isArray(pendants)) {
      for (let i = 0; i < pendants.length; i++) {
        const p = pendants[i];
        const px = ORIGIN_X + (p.gx + 0.5) * CELL_W;
        const py = p.gy <= 10 ? 290 : (ORIGIN_Y + (p.gy + 0.2) * CELL_H - 42);
        drawGlowPoolAt(ctx, px, py, 92, effLamp * 0.42, warmStamp, "#ffce7a");
      }
    }

    if (layout.decor?.floorLamp) {
      const fl = layout.decor.floorLamp;
      const fx = ORIGIN_X + (fl.gx + 0.5) * CELL_W;
      const fy = ORIGIN_Y + (fl.gy + 0.5) * CELL_H - 32;
      drawGlowPoolAt(ctx, fx, fy, 118, effLamp * 0.48, warmStamp, "#ffce7a");
    }

    const bedLamps = layout.bedroom?.lamps;
    const bedMul = Number.isFinite(Number(state?.bedroomLampScale))
      ? Number(state.bedroomLampScale)
      : state?.hasBedroomSleeper
        ? 0.55
        : 1.0;
    const effBedLamp = clamp(Math.max(effLamp, state?.hasBedroomSleeper ? 0.38 : 0) * bedMul, 0, 1);
    if (Array.isArray(bedLamps) && effBedLamp > 0.06) {
      for (let i = 0; i < bedLamps.length; i++) {
        const bl = bedLamps[i];
        const bx = ORIGIN_X + bl.gx * CELL_W;
        const by = ORIGIN_Y + bl.gy * CELL_H - 18;
        drawGlowPoolAt(ctx, bx, by, 80, effBedLamp * 0.44, warmStamp, "#ffd684");
      }
    }

    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.restore();
  }

  // 6. Live North-Exterior Weather Particles (rain, snow, blowing leaves, sakura, rolling fog)
  //    STRICTLY clipped outside the north facade — indoor hallways & lit suite stay 100% dry!
  drawOutdoorPerimeterWeatherParticles(ctx, layout?.themeId || "nordic", lit, simTime, reducedMotion, lightningFlash);
}
