// 3/4 Front-Angled Manga/Comic Diorama Backdrop, Exterior Window Vistas,
// Projection Contract & Foreground Atmosphere Renderer for Vega 2.5D Office.
//
// Zero-GC 60fps Architecture:
//   - Locked 2048×1152 full-bleed 16:9 manga world space (0° yaw, ~32° pitch 3/4 view).
//   - Composites AI-illustrated theme backdrops (`getOffice25DBackdrop`) + exterior window
//     panoramas (`getOffice25DVista`) with automatic transparent-window detection.
//   - Provides a lush pre-baked hand-inked manga architectural fallback while assets load
//     or in headless Node tests.
//   - Renders all 5 day phases (dawn/day/dusk/evening/night) × 13 weather states, sunlit
//     floor shafts, live analog wall clock, dynamic group studio sign, south cutaway rim,
//     hanging brass pendants, drifting dust motes, and pre-baked additive lamp glow pools.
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

// Panoramic window apertures matching .tmp/blueprint_25d_guide.png (exact 6-bay ribbon + 2-pane annex window)
const NORTH_VISTA_RECT = Object.freeze({
  x: 256,
  y: 184,
  w: 1248, // 256..1504 (6 bays × 208px)
  h: 142,  // 184..326
});

const BEDROOM_VISTA_RECT = Object.freeze({
  x: 1636,
  y: 248,
  w: 108, // 1636..1744 (2 panes × 54px)
  h: 78,  // 248..326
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
// Pure Math & Theme Manga Architectural Palettes
// ============================================================================

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function mixRgbArr(a, b, t, out) {
  out[0] = a[0] + (b[0] - a[0]) * t;
  out[1] = a[1] + (b[1] - a[1]) * t;
  out[2] = a[2] + (b[2] - a[2]) * t;
  return out;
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
const MANGA_INK_FAINT = "rgba(45, 34, 38, 0.18)";

const THEME_MANGA_PALETTES = Object.freeze({
  nordic: Object.freeze({
    ink: "#2d2226",
    outerBg: "#dce5da",
    outerEave: "#c8b397",
    outerDeck: "#d4be9f",
    outerDeckLine: "#b79f7d",
    foliageA: "#689268",
    foliageB: "#84ab7c",
    foliageC: "#4f7553",
    wallTop: "#f8f2e7",
    wallMain: "#f2e9da",
    wallShade: "#e3d6c1",
    baseboard: "#c7ad87",
    windowFrame: "#3b3033",
    windowSill: "#e5cfa9",
    planks: ["#efe0c4", "#e8d6b6", "#f3e6ce", "#e3cfa9", "#ecdab9"],
    plankSeam: "rgba(138, 107, 74, 0.28)",
    bedroomFloor: "#eadbc4",
    bedroomWall: "#f5ede1",
    bedroomTrim: "#c8a97e",
    cutawayTop: "#d9c8ae",
    cutawayFront: "#b7a286",
    cutawayDeep: "#8d7860",
    brass: "#d4a456",
    brassHi: "#f3d58c",
    signWood: "#b48658",
    signTrim: "#dfc07d",
    accent: "#2860e1",
  }),
  kyoto: Object.freeze({
    ink: "#2f241f",
    outerBg: "#d6e2d0",
    outerEave: "#a98c66",
    outerDeck: "#c9b086",
    outerDeckLine: "#a78c61",
    foliageA: "#58855b",
    foliageB: "#76a374",
    foliageC: "#416847",
    wallTop: "#f6f0e1",
    wallMain: "#efe7d3",
    wallShade: "#ded2b9",
    baseboard: "#a6855c",
    windowFrame: "#3f2f24",
    windowSill: "#d7ba8c",
    planks: ["#e8d7b0", "#e0cc9f", "#eedfbe", "#d8c294", "#e4d1a8"],
    plankSeam: "rgba(128, 99, 60, 0.30)",
    bedroomFloor: "#e3d4b1",
    bedroomWall: "#f2ecd9",
    bedroomTrim: "#9e7c51",
    cutawayTop: "#cfbfa0",
    cutawayFront: "#ae9874",
    cutawayDeep: "#857050",
    brass: "#c89b4f",
    brassHi: "#edd084",
    signWood: "#8c6542",
    signTrim: "#d2b068",
    accent: "#3f7d58",
  }),
  loft: Object.freeze({
    ink: "#262228",
    outerBg: "#d4d8df",
    outerEave: "#9f9489",
    outerDeck: "#bcb1a4",
    outerDeckLine: "#9c9082",
    foliageA: "#657d67",
    foliageB: "#7f967f",
    foliageC: "#4c6250",
    wallTop: "#f0ede6",
    wallMain: "#e7e3da",
    wallShade: "#d4cfc4",
    baseboard: "#968576",
    windowFrame: "#2b2b33",
    windowSill: "#cbbca9",
    planks: ["#dfd7cb", "#d6cdc0", "#e5ded3", "#cfc5b7", "#dad1c4"],
    plankSeam: "rgba(104, 93, 82, 0.28)",
    bedroomFloor: "#dcd4c9",
    bedroomWall: "#ebe6dd",
    bedroomTrim: "#8f7a68",
    cutawayTop: "#c8c2b9",
    cutawayFront: "#a69e94",
    cutawayDeep: "#7d766e",
    brass: "#c99254",
    brassHi: "#e9c183",
    signWood: "#6c5749",
    signTrim: "#cfa263",
    accent: "#c96f3b",
  }),
  coastal: Object.freeze({
    ink: "#242d38",
    outerBg: "#d3e5f2",
    outerEave: "#d2c2aa",
    outerDeck: "#dfd2be",
    outerDeckLine: "#beae96",
    foliageA: "#638d74",
    foliageB: "#82aa8f",
    foliageC: "#4c725e",
    wallTop: "#fafbfd",
    wallMain: "#f3f6f9",
    wallShade: "#dde5ee",
    baseboard: "#c6b79f",
    windowFrame: "#2e3d4e",
    windowSill: "#eadcc6",
    planks: ["#f4eadb", "#ede1cf", "#f8f0e4", "#e6d8c3", "#f0e5d5"],
    plankSeam: "rgba(138, 120, 96, 0.25)",
    bedroomFloor: "#f0e9dd",
    bedroomWall: "#f2f6fa",
    bedroomTrim: "#9cb5c7",
    cutawayTop: "#d7e0e8",
    cutawayFront: "#b7c6d4",
    cutawayDeep: "#8d9fb2",
    brass: "#dbb96c",
    brassHi: "#f5df9c",
    signWood: "#a98c6b",
    signTrim: "#e1c47a",
    accent: "#1f7bb6",
  }),
});

function getThemePalette(layout) {
  const id = layout?.themeId || "nordic";
  return THEME_MANGA_PALETTES[id] || THEME_MANGA_PALETTES.nordic;
}

// ============================================================================
// Lighting & Weather Computation (5 Day Phases × 13 Weather States)
// ============================================================================

const lightingScratch = {
  phase: "day",
  townHour: 11,
  nightFactor: 0,
  duskFactor: 0,
  dawnFactor: 0,
  lampIntensity: 0,
  sunAlpha: 0.22,
  rainIntensity: 0,
  snowIntensity: 0,
  windStrength: 0.2,
  fogAlpha: 0,
  hasRainbow: false,
  isSparkle: false,
  hasSakura: false,
  hasThunder: false,
  skyTop: [126, 188, 240],
  skyMid: [184, 222, 250],
  skyBot: [242, 246, 252],
  vistaTint: [255, 255, 255],
  vistaTintAlpha: 0,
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

export function computeMangaLighting25D(dayPhase, townHour = 11, weather = "sun", out = lightingScratch) {
  const phase = resolvePhase(dayPhase, townHour);
  const w = typeof weather === "string" ? weather : "sun";

  out.phase = phase;
  out.townHour = Number.isFinite(Number(townHour)) ? Number(townHour) : 11;

  // Phase curves
  if (phase === "dawn") {
    out.nightFactor = 0.14;
    out.duskFactor = 0.0;
    out.dawnFactor = 0.85;
    out.lampIntensity = 0.22;
    out.skyTop[0] = 132; out.skyTop[1] = 158; out.skyTop[2] = 212;
    out.skyMid[0] = 226; out.skyMid[1] = 186; out.skyMid[2] = 194;
    out.skyBot[0] = 255; out.skyBot[1] = 220; out.skyBot[2] = 184;
    out.vistaTint[0] = 255; out.vistaTint[1] = 204; out.vistaTint[2] = 166;
    out.vistaTintAlpha = 0.22;
    out.gradeColor[0] = 255; out.gradeColor[1] = 200; out.gradeColor[2] = 156;
    out.gradeAlpha = 0.075;
    out.sunColor[0] = 255; out.sunColor[1] = 224; out.sunColor[2] = 178;
  } else if (phase === "dusk") {
    out.nightFactor = 0.34;
    out.duskFactor = 0.92;
    out.dawnFactor = 0.0;
    out.lampIntensity = 0.56;
    out.skyTop[0] = 86; out.skyTop[1] = 84; out.skyTop[2] = 148;
    out.skyMid[0] = 214; out.skyMid[1] = 132; out.skyMid[2] = 116;
    out.skyBot[0] = 255; out.skyBot[1] = 188; out.skyBot[2] = 122;
    out.vistaTint[0] = 248; out.vistaTint[1] = 138; out.vistaTint[2] = 84;
    out.vistaTintAlpha = 0.34;
    out.gradeColor[0] = 235; out.gradeColor[1] = 132; out.gradeColor[2] = 88;
    out.gradeAlpha = 0.125;
    out.sunColor[0] = 255; out.sunColor[1] = 194; out.sunColor[2] = 124;
  } else if (phase === "evening") {
    out.nightFactor = 0.72;
    out.duskFactor = 0.25;
    out.dawnFactor = 0.0;
    out.lampIntensity = 0.86;
    out.skyTop[0] = 26; out.skyTop[1] = 38; out.skyTop[2] = 82;
    out.skyMid[0] = 52; out.skyMid[1] = 66; out.skyMid[2] = 116;
    out.skyBot[0] = 92; out.skyBot[1] = 96; out.skyBot[2] = 146;
    out.vistaTint[0] = 26; out.vistaTint[1] = 38; out.vistaTint[2] = 82;
    out.vistaTintAlpha = 0.54;
    out.gradeColor[0] = 24; out.gradeColor[1] = 34; out.gradeColor[2] = 74;
    out.gradeAlpha = 0.22;
    out.sunColor[0] = 255; out.sunColor[1] = 216; out.sunColor[2] = 152;
  } else if (phase === "night") {
    out.nightFactor = 0.96;
    out.duskFactor = 0.0;
    out.dawnFactor = 0.0;
    out.lampIntensity = 1.0;
    out.skyTop[0] = 12; out.skyTop[1] = 20; out.skyTop[2] = 48;
    out.skyMid[0] = 22; out.skyMid[1] = 34; out.skyMid[2] = 72;
    out.skyBot[0] = 38; out.skyBot[1] = 54; out.skyBot[2] = 96;
    out.vistaTint[0] = 14; out.vistaTint[1] = 24; out.vistaTint[2] = 58;
    out.vistaTintAlpha = 0.68;
    out.gradeColor[0] = 15; out.gradeColor[1] = 24; out.gradeColor[2] = 54;
    out.gradeAlpha = 0.34;
    out.sunColor[0] = 186; out.sunColor[1] = 210; out.sunColor[2] = 255;
  } else {
    // day
    out.nightFactor = 0;
    out.duskFactor = 0;
    out.dawnFactor = 0;
    out.lampIntensity = 0.06;
    out.skyTop[0] = 110; out.skyTop[1] = 184; out.skyTop[2] = 244;
    out.skyMid[0] = 176; out.skyMid[1] = 222; out.skyMid[2] = 252;
    out.skyBot[0] = 238; out.skyBot[1] = 247; out.skyBot[2] = 254;
    out.vistaTint[0] = 255; out.vistaTint[1] = 252; out.vistaTint[2] = 244;
    out.vistaTintAlpha = 0.04;
    out.gradeColor[0] = 255; out.gradeColor[1] = 250; out.gradeColor[2] = 238;
    out.gradeAlpha = 0.025;
    out.sunColor[0] = 255; out.sunColor[1] = 244; out.sunColor[2] = 208;
  }

  // Weather modifiers across all 13 locked TownWeatherId values
  out.rainIntensity = 0;
  out.snowIntensity = 0;
  out.windStrength = 0.22;
  out.fogAlpha = 0;
  out.hasRainbow = false;
  out.isSparkle = false;
  out.hasSakura = false;
  out.hasThunder = false;

  let sunMul = 1.0;
  switch (w) {
    case "sparkle_sun":
      out.isSparkle = true;
      sunMul = 1.25;
      break;
    case "sun":
      sunMul = 1.0;
      break;
    case "partly_cloudy":
      sunMul = 0.72;
      break;
    case "breeze":
      out.windStrength = 0.85;
      sunMul = 0.92;
      break;
    case "cloudy":
      sunMul = 0.24;
      out.vistaTintAlpha = Math.max(out.vistaTintAlpha, 0.22);
      if (out.nightFactor < 0.4) {
        out.vistaTint[0] = 184; out.vistaTint[1] = 196; out.vistaTint[2] = 210;
      }
      break;
    case "overcast_mist":
      sunMul = 0.14;
      out.fogAlpha = 0.36;
      out.lampIntensity = Math.max(out.lampIntensity, 0.24);
      break;
    case "drizzle":
      sunMul = 0.10;
      out.rainIntensity = 0.45;
      out.lampIntensity = Math.max(out.lampIntensity, 0.30);
      if (out.nightFactor < 0.4) {
        out.vistaTint[0] = 132; out.vistaTint[1] = 158; out.vistaTint[2] = 188;
        out.vistaTintAlpha = Math.max(out.vistaTintAlpha, 0.28);
      }
      break;
    case "rain":
      sunMul = 0.06;
      out.rainIntensity = 0.82;
      out.windStrength = 0.65;
      out.lampIntensity = Math.max(out.lampIntensity, 0.42);
      if (out.nightFactor < 0.4) {
        out.vistaTint[0] = 96; out.vistaTint[1] = 128; out.vistaTint[2] = 166;
        out.vistaTintAlpha = Math.max(out.vistaTintAlpha, 0.38);
      }
      break;
    case "thunder":
      sunMul = 0.02;
      out.rainIntensity = 1.0;
      out.windStrength = 1.0;
      out.hasThunder = true;
      out.lampIntensity = Math.max(out.lampIntensity, 0.58);
      out.vistaTint[0] = 56; out.vistaTint[1] = 74; out.vistaTint[2] = 114;
      out.vistaTintAlpha = Math.max(out.vistaTintAlpha, 0.48);
      out.gradeColor[0] = 44; out.gradeColor[1] = 58; out.gradeColor[2] = 96;
      out.gradeAlpha = Math.max(out.gradeAlpha, 0.15);
      break;
    case "snow":
      sunMul = 0.26;
      out.snowIntensity = 0.92;
      out.windStrength = 0.48;
      out.lampIntensity = Math.max(out.lampIntensity, 0.28);
      if (out.nightFactor < 0.4) {
        out.vistaTint[0] = 208; out.vistaTint[1] = 224; out.vistaTint[2] = 242;
        out.vistaTintAlpha = Math.max(out.vistaTintAlpha, 0.22);
      }
      break;
    case "sakura_wind":
      sunMul = 0.96;
      out.hasSakura = true;
      out.windStrength = 0.72;
      break;
    case "rainbow_clear":
      sunMul = 1.15;
      out.hasRainbow = true;
      out.isSparkle = true;
      break;
    case "storm_fog":
      sunMul = 0.05;
      out.fogAlpha = 0.52;
      out.rainIntensity = 0.30;
      out.windStrength = 0.62;
      out.lampIntensity = Math.max(out.lampIntensity, 0.48);
      out.vistaTint[0] = 104; out.vistaTint[1] = 98; out.vistaTint[2] = 136;
      out.vistaTintAlpha = Math.max(out.vistaTintAlpha, 0.36);
      break;
    default:
      break;
  }

  out.sunAlpha = clamp((1 - out.nightFactor * 1.15) * 0.22 * sunMul, 0, 0.30);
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
    // Sample 3 interior points inside the 3 north windows (mapped into natural image pixels)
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
// Seamless Hand-Inked Manga Architectural Fallback Shell (2048×1152)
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

function drawMangaBushCluster(ctx, cx, cy, r, pal) {
  ctx.fillStyle = pal.foliageC;
  ctx.beginPath();
  ctx.arc(cx - r * 0.55, cy + r * 0.14, r * 0.72, 0, Math.PI * 2);
  ctx.arc(cx + r * 0.52, cy + r * 0.16, r * 0.68, 0, Math.PI * 2);
  ctx.arc(cx, cy - r * 0.12, r * 0.85, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = pal.foliageA;
  ctx.beginPath();
  ctx.arc(cx - r * 0.38, cy - r * 0.08, r * 0.62, 0, Math.PI * 2);
  ctx.arc(cx + r * 0.34, cy - r * 0.02, r * 0.58, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = pal.foliageB;
  ctx.beginPath();
  ctx.arc(cx - r * 0.18, cy - r * 0.34, r * 0.44, 0, Math.PI * 2);
  ctx.arc(cx + r * 0.24, cy - r * 0.26, r * 0.34, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = pal.ink;
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.arc(cx, cy - r * 0.12, r * 0.85, Math.PI * 1.05, Math.PI * 1.95);
  ctx.stroke();
}

function paintMangaArchitecturalShell(ctx, pal, themeId) {
  // 1. Cozy illustrated outer diorama rooftop/garden margin (covers 0..2048 × 0..1152 so ZERO void!)
  ctx.fillStyle = pal.outerBg;
  ctx.fillRect(0, 0, WORLD_W, WORLD_H);

  // Subtle hand-drawn warm manga courtyard stone pavers on outer perimeter
  ctx.strokeStyle = "rgba(45, 34, 38, 0.07)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 0; x <= WORLD_W; x += 64) {
    ctx.moveTo(x, 0);
    ctx.lineTo(x, WORLD_H);
  }
  for (let y = 0; y <= WORLD_H; y += 56) {
    ctx.moveTo(0, y);
    ctx.lineTo(WORLD_W, y);
  }
  ctx.stroke();

  // Warm wooden rooftop terrace deck framing the studio on West, East-South, and South
  drawInkRect(ctx, 44, 152, 160, 824, pal.outerDeck, pal.ink, 1.8);
  drawInkRect(ctx, 1846, 196, 156, 780, pal.outerDeck, pal.ink, 1.8);
  drawInkRect(ctx, 196, 948, 1656, 148, pal.outerDeck, pal.ink, 1.8);
  // Cozy SE outdoor balcony garden below bedroom annex (x=1528..1852, y=610..948)
  drawInkRect(ctx, ANNEX_OUTER_X0, ANNEX_OUTER_Y1, 324, 338, pal.outerDeck, pal.ink, 1.8);

  // Deck plank seams on terrace & SE garden deck
  ctx.strokeStyle = pal.outerDeckLine;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let y = 176; y < 972; y += 22) {
    ctx.moveTo(46, y); ctx.lineTo(202, y);
    if (y >= 210) { ctx.moveTo(1848, y); ctx.lineTo(2000, y); }
  }
  for (let y = ANNEX_OUTER_Y1 + 22; y < 944; y += 22) {
    ctx.moveTo(ANNEX_OUTER_X0 + 2, y); ctx.lineTo(ANNEX_OUTER_X1 - 2, y);
  }
  for (let x = 220; x < 1848; x += 48) {
    ctx.moveTo(x, 950); ctx.lineTo(x, 1094);
  }
  ctx.stroke();

  // Illustrated garden bushes & rooftop planters around the perimeter
  const bushes = [
    [102, 232, 34], [116, 360, 28], [94, 520, 36], [114, 710, 32], [108, 875, 38],
    [1928, 284, 34], [1916, 464, 32], [1930, 650, 38], [1912, 830, 36],
    [1620, 720, 34], [1768, 706, 38], [1710, 822, 42], [1592, 854, 30],
    [280, 1028, 30], [560, 1040, 26], [940, 1034, 28], [1320, 1038, 30], [1680, 1028, 34],
  ];
  for (let i = 0; i < bushes.length; i++) {
    drawMangaBushCluster(ctx, bushes[i][0], bushes[i][1], bushes[i][2], pal);
  }

  // SE outdoor café patio table ornament (purely decorative perimeter detail)
  ctx.fillStyle = "rgba(45, 34, 38, 0.14)";
  ctx.beginPath();
  ctx.ellipse(1692, 772, 36, 18, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#f4ece0";
  ctx.strokeStyle = pal.ink;
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.ellipse(1690, 756, 32, 16, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  // Soft architectural drop-shadow beneath the main studio & bedroom annex shell
  ctx.fillStyle = "rgba(45, 34, 38, 0.14)";
  ctx.fillRect(ORIGIN_X + 10, MAIN_FLOOR_Y1 + 12, MAIN_FLOOR_X1 - ORIGIN_X + 6, 34);
  ctx.fillRect(ANNEX_OUTER_X0 + 8, ANNEX_OUTER_Y1 + 6, ANNEX_OUTER_X1 - ANNEX_OUTER_X0 + 4, 22);

  // 2. Main Studio Interior Plank Floor (x=232..1528, y=338..916)
  ctx.fillStyle = pal.planks[0];
  ctx.fillRect(MAIN_FLOOR_X0, MAIN_FLOOR_Y0, MAIN_FLOOR_W, MAIN_FLOOR_H);

  const plankH = 17;
  const plankW = 108;
  let rowIdx = 0;
  for (let y = MAIN_FLOOR_Y0; y < MAIN_FLOOR_Y1; y += plankH, rowIdx++) {
    const ph = Math.min(plankH, MAIN_FLOOR_Y1 - y);
    const offset = (rowIdx % 3) * 36;
    for (let x = MAIN_FLOOR_X0 - offset; x < MAIN_FLOOR_X1; x += plankW) {
      const px0 = Math.max(MAIN_FLOOR_X0, x);
      const px1 = Math.min(MAIN_FLOOR_X1, x + plankW);
      if (px1 <= px0) continue;
      const hash = ((rowIdx * 17 + Math.floor((x + 200) / plankW) * 31) >>> 0) % pal.planks.length;
      ctx.fillStyle = pal.planks[hash];
      ctx.fillRect(px0, y, px1 - px0, ph);
    }
  }
  // Crisp manga woodgrain plank seams
  ctx.strokeStyle = pal.plankSeam;
  ctx.lineWidth = 0.9;
  ctx.beginPath();
  for (let y = MAIN_FLOOR_Y0 + plankH; y < MAIN_FLOOR_Y1; y += plankH) {
    ctx.moveTo(MAIN_FLOOR_X0, y);
    ctx.lineTo(MAIN_FLOOR_X1, y);
  }
  rowIdx = 0;
  for (let y = MAIN_FLOOR_Y0; y < MAIN_FLOOR_Y1; y += plankH, rowIdx++) {
    const y2 = Math.min(MAIN_FLOOR_Y1, y + plankH);
    const offset = (rowIdx % 3) * 36;
    for (let x = MAIN_FLOOR_X0 + plankW - offset; x < MAIN_FLOOR_X1; x += plankW) {
      if (x > MAIN_FLOOR_X0 && x < MAIN_FLOOR_X1) {
        ctx.moveTo(x, y);
        ctx.lineTo(x, y2);
      }
    }
  }
  ctx.stroke();

  // Warm ambient occlusion shadow along interior north & west baseboards
  ctx.fillStyle = "rgba(45, 34, 38, 0.08)";
  ctx.fillRect(MAIN_FLOOR_X0, MAIN_FLOOR_Y0, MAIN_FLOOR_W, 12);
  ctx.fillRect(MAIN_FLOOR_X0, MAIN_FLOOR_Y0, 12, MAIN_FLOOR_H);
  ctx.fillStyle = "rgba(45, 34, 38, 0.05)";
  ctx.fillRect(MAIN_FLOOR_X0, MAIN_FLOOR_Y0 + 12, MAIN_FLOOR_W, 10);

  // 3. East-Wing Bedroom Annex Floor (x=1528..1852, y=338..610; interior x=1564..1816, y=372..576)
  ctx.fillStyle = pal.bedroomFloor;
  ctx.fillRect(ANNEX_FLOOR_X0, ANNEX_FLOOR_Y0, ANNEX_FLOOR_X1 - ANNEX_FLOOR_X0, ANNEX_FLOOR_Y1 - ANNEX_FLOOR_Y0);
  // Subtle warm tatami / wide timber floor lines inside bedroom
  ctx.strokeStyle = pal.plankSeam;
  ctx.lineWidth = 0.9;
  ctx.beginPath();
  for (let y = ANNEX_FLOOR_Y0 + 17; y < ANNEX_FLOOR_Y1; y += 17) {
    ctx.moveTo(ANNEX_FLOOR_X0, y);
    ctx.lineTo(ANNEX_FLOOR_X1, y);
  }
  ctx.stroke();
  // Doorway threshold connecting main floor to east bedroom annex (gx=37, gy=8..9 -> x=1528..1564, y=440..508)
  const doorY0 = ORIGIN_Y + 8 * CELL_H; // 440
  const doorH = 2 * CELL_H; // 68
  ctx.fillStyle = pal.bedroomFloor;
  ctx.fillRect(ANNEX_OUTER_X0, doorY0, CELL_W, doorH);
  ctx.fillStyle = pal.brass;
  ctx.fillRect(ANNEX_OUTER_X0 + 14, doorY0 + 2, 6, doorH - 4);
  ctx.strokeStyle = pal.ink;
  ctx.lineWidth = 1.2;
  ctx.strokeRect(ANNEX_OUTER_X0 + 14, doorY0 + 2, 6, doorH - 4);

  // 4. North Panoramic Wall & Continuous 6-Bay Ribbon Window (exact .tmp/blueprint_25d_guide.png geometry!)
  // Top architectural roof eaves header above north wall (y=124..152)
  drawInkRect(ctx, ORIGIN_X - 8, 124, MAIN_FLOOR_X1 - ORIGIN_X + 20, 28, pal.outerEave, pal.ink, 2.0);
  // Solid cream north wall fascia header above windows (y=152..184)
  drawInkRect(ctx, ORIGIN_X, 152, MAIN_FLOOR_X1 - ORIGIN_X + 12, 32, pal.wallTop, pal.ink, 1.8);
  // Left & right flank wall piers around x=256..1504
  drawInkRect(ctx, MAIN_FLOOR_X0, 184, 24, 142, pal.wallMain, pal.ink, 1.6);
  drawInkRect(ctx, 1504, 184, 24, 142, pal.wallMain, pal.ink, 1.6);
  // Lower knee wall + baseboard under windows (y=326..338)
  drawInkRect(ctx, MAIN_FLOOR_X0, 326, MAIN_FLOOR_W, 12, pal.baseboard, pal.ink, 1.4);

  // Clear the continuous 6-bay panoramic north window (x=256..1504, y=184..326) so live exterior vista shows cleanly behind!
  ctx.clearRect(NORTH_VISTA_RECT.x, NORTH_VISTA_RECT.y, NORTH_VISTA_RECT.w, NORTH_VISTA_RECT.h);
  drawMangaWindowFrame(ctx, NORTH_VISTA_RECT.x, NORTH_VISTA_RECT.y, NORTH_VISTA_RECT.w, NORTH_VISTA_RECT.h, 6, pal);

  // 5. West Studio Wall (gx=0..1 -> x=196..232, y=152..916)
  drawInkRect(ctx, ORIGIN_X, 152, CELL_W, MAIN_FLOOR_Y1 - 152, pal.wallMain, pal.ink, 2.0);
  drawInkRect(ctx, ORIGIN_X + 6, 158, 12, MAIN_FLOOR_Y1 - 164, pal.wallTop);
  // Subtle framed architectural side window recess on west wall
  drawInkRect(ctx, ORIGIN_X + 22, 412, 14, 286, "rgba(216, 236, 250, 0.42)", pal.windowFrame, 1.6);

  // 6. East-Wing Bedroom Annex North Wall & Cozy Window (x=1528..1852, y=224..372)
  drawInkRect(ctx, ANNEX_OUTER_X0, 204, 324, 24, pal.outerEave, pal.ink, 2.0);
  drawInkRect(ctx, ANNEX_OUTER_X0, 228, 324, 144, pal.bedroomWall, pal.ink, 2.0);
  drawInkRect(ctx, ANNEX_FLOOR_X0, 362, ANNEX_FLOOR_X1 - ANNEX_FLOOR_X0, 10, pal.bedroomTrim, pal.ink, 1.2);
  // Cut out bedroom north window (x=1636..1744, y=248..326)
  ctx.clearRect(BEDROOM_VISTA_RECT.x, BEDROOM_VISTA_RECT.y, BEDROOM_VISTA_RECT.w, BEDROOM_VISTA_RECT.h);
  drawMangaWindowFrame(ctx, BEDROOM_VISTA_RECT.x, BEDROOM_VISTA_RECT.y, BEDROOM_VISTA_RECT.w, BEDROOM_VISTA_RECT.h, 2, pal);
  // Cozy pastel manga curtains flanking bedroom window
  drawInkRect(ctx, BEDROOM_VISTA_RECT.x - 14, 244, 20, 88, pal.wallShade, pal.ink, 1.5);
  drawInkRect(ctx, BEDROOM_VISTA_RECT.x + BEDROOM_VISTA_RECT.w - 6, 244, 20, 88, pal.wallShade, pal.ink, 1.5);

  // Bedroom east perimeter wall (x=1816..1852, y=240..610)
  drawInkRect(ctx, ANNEX_FLOOR_X1, 240, CELL_W, ANNEX_OUTER_Y1 - 240, pal.bedroomWall, pal.ink, 2.0);
  // Shared seam wall between main studio & bedroom annex (gx=37 -> x=1528..1564) with open doorway at gy=8..9
  drawInkRect(ctx, ANNEX_OUTER_X0, 338, CELL_W, doorY0 - 338, pal.wallMain, pal.ink, 1.8);
  drawInkRect(ctx, ANNEX_OUTER_X0, doorY0 + doorH, CELL_W, ANNEX_OUTER_Y1 - (doorY0 + doorH), pal.wallMain, pal.ink, 1.8);
  // Main studio east low wall south of annex (x=1528..1548, y=610..916)
  drawInkRect(ctx, MAIN_FLOOR_X1, ANNEX_OUTER_Y1, 18, MAIN_FLOOR_Y1 - ANNEX_OUTER_Y1, pal.wallShade, pal.ink, 1.8);

  // Bedroom south cutaway plinth wall (x=1528..1852, y=576..610)
  drawInkRect(ctx, ANNEX_OUTER_X0, ANNEX_FLOOR_Y1, 324, 22, pal.cutawayTop, pal.ink, 1.8);
  drawInkRect(ctx, ANNEX_OUTER_X0, ANNEX_FLOOR_Y1 + 22, 324, 14, pal.cutawayFront, pal.ink, 1.6);

  // 7. South Architectural Cutaway Slab below Main Studio Floor (y=916..952)
  drawInkRect(ctx, ORIGIN_X, MAIN_FLOOR_Y1, MAIN_FLOOR_X1 - ORIGIN_X + 18, 18, pal.cutawayTop, pal.ink, 1.8);
  drawInkRect(ctx, ORIGIN_X, MAIN_FLOOR_Y1 + 18, MAIN_FLOOR_X1 - ORIGIN_X + 18, 16, pal.cutawayFront, pal.ink, 1.8);
  drawInkRect(ctx, ORIGIN_X, MAIN_FLOOR_Y1 + 34, MAIN_FLOOR_X1 - ORIGIN_X + 18, 6, pal.cutawayDeep, pal.ink, 1.4);

  // Subtle Kyoto shoji accent trim or Coastal brass rail detail on north header
  if (themeId === "kyoto") {
    ctx.strokeStyle = pal.baseboard;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(MAIN_FLOOR_X0, 178);
    ctx.lineTo(MAIN_FLOOR_X1, 178);
    ctx.stroke();
  }
}

function drawMangaWindowFrame(ctx, x, y, w, h, panels, pal) {
  // Subtle anime glass reflection diagonal stripes
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.fillStyle = "rgba(255, 255, 255, 0.14)";
  ctx.beginPath();
  ctx.moveTo(x + w * 0.08, y);
  ctx.lineTo(x + w * 0.22, y);
  ctx.lineTo(x + w * 0.06, y + h);
  ctx.lineTo(x - w * 0.04, y + h);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = "rgba(255, 255, 255, 0.09)";
  ctx.beginPath();
  ctx.moveTo(x + w * 0.54, y);
  ctx.lineTo(x + w * 0.62, y);
  ctx.lineTo(x + w * 0.48, y + h);
  ctx.lineTo(x + w * 0.42, y + h);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  // Outer espresso-ink architectural frame + mullions + transom bar
  ctx.strokeStyle = pal.windowFrame;
  ctx.lineWidth = 3.2;
  ctx.strokeRect(x + 1.5, y + 1.5, w - 3, h - 3);

  ctx.lineWidth = 2.2;
  ctx.beginPath();
  // Upper transom bar
  const transomY = y + Math.round(h * 0.24);
  ctx.moveTo(x, transomY);
  ctx.lineTo(x + w, transomY);
  // Vertical mullions
  for (let i = 1; i < panels; i++) {
    const mx = x + (w * i) / panels;
    ctx.moveTo(mx, y);
    ctx.lineTo(mx, y + h);
  }
  ctx.stroke();

  // Warm wooden manga windowsill ledge
  drawInkRect(ctx, x - 4, y + h - 2, w + 8, 9, pal.windowSill, pal.ink, 1.5);
}

// ============================================================================
// Exterior Vista, Dynamic Sky & All 13 Weather Overlays (Clipped to Windows!)
// ============================================================================

function drawProceduralMangaVista(ctx, rect, vistaId, lit, simTime, reducedMotion) {
  const { x, y, w, h } = rect;
  // 3-band crisp manga sky (zero per-frame LinearGradient!)
  ctx.fillStyle = rgbCss(lit.skyTop);
  ctx.fillRect(x, y, w, h * 0.36);
  ctx.fillStyle = rgbCss(lit.skyMid);
  ctx.fillRect(x, y + h * 0.34, w, h * 0.36);
  ctx.fillStyle = rgbCss(lit.skyBot);
  ctx.fillRect(x, y + h * 0.66, w, h * 0.36);

  // Sun / Moon disc
  const sunX = x + w * 0.78;
  const sunY = y + h * 0.30;
  if (lit.nightFactor > 0.55) {
    // Twinkling stars
    ctx.fillStyle = "rgba(255, 250, 232, 0.76)";
    for (let i = 0; i < 24; i++) {
      const sx = x + ((i * 89 + 27) % 100) * 0.01 * w;
      const sy = y + ((i * 53 + 11) % 62) * 0.01 * h;
      const tw = reducedMotion ? 1 : 0.5 + 0.5 * Math.sin(simTime * 2.1 + i * 1.7);
      const r = 1.0 + (i % 2) * 0.7;
      ctx.globalAlpha = 0.35 + tw * 0.55;
      ctx.fillRect(sx - r * 0.5, sy - r * 0.5, r, r);
    }
    ctx.globalAlpha = 1;
    // Crescent moon
    ctx.fillStyle = "#fff6cf";
    ctx.beginPath();
    ctx.arc(sunX, sunY, 13, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = rgbCss(lit.skyTop);
    ctx.beginPath();
    ctx.arc(sunX + 5, sunY - 3, 11, 0, Math.PI * 2);
    ctx.fill();
  } else if (lit.rainIntensity < 0.4 && lit.fogAlpha < 0.35) {
    ctx.fillStyle = "rgba(255, 248, 212, 0.32)";
    ctx.beginPath();
    ctx.arc(sunX, sunY, 26, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "rgba(255, 250, 224, 0.86)";
    ctx.beginPath();
    ctx.arc(sunX, sunY, 14, 0, Math.PI * 2);
    ctx.fill();
  }

  const horizonY = y + h * 0.72;
  const swayT = reducedMotion ? 0 : simTime;

  if (vistaId === "ocean") {
    // Calm manga coastal sea + horizon shimmer + tiny sailboats
    const seaA = mixRgbArr([86, 174, 218], [22, 46, 86], lit.nightFactor, _tmpRgbA);
    ctx.fillStyle = rgbCss(seaA, 0.94);
    ctx.fillRect(x, horizonY, w, y + h - horizonY);
    const seaB = mixRgbArr([128, 206, 236], [34, 62, 108], lit.nightFactor, _tmpRgbB);
    ctx.fillStyle = rgbCss(seaB, 0.48);
    ctx.fillRect(x, horizonY, w, (y + h - horizonY) * 0.35);

    // Distant coastal hills
    ctx.fillStyle = rgbCss(mixRgbArr([132, 174, 194], [32, 48, 76], lit.nightFactor, _tmpRgbA), 0.75);
    ctx.beginPath();
    ctx.moveTo(x, horizonY);
    ctx.quadraticCurveTo(x + w * 0.16, horizonY - 34, x + w * 0.36, horizonY);
    ctx.quadraticCurveTo(x + w * 0.72, horizonY - 26, x + w, horizonY);
    ctx.closePath();
    ctx.fill();

    // Shimmering horizontal wave glints
    ctx.strokeStyle = "rgba(255, 255, 255, 0.48)";
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    for (let i = 0; i < 18; i++) {
      const u = ((i * 0.083 + swayT * 0.008) % 0.94) + 0.03;
      const wx = x + u * w;
      const wy = horizonY + 8 + (i % 5) * 9;
      ctx.moveTo(wx, wy);
      ctx.lineTo(wx + 16 + (i % 3) * 8, wy);
    }
    ctx.stroke();

    // Two tiny manga sailboats
    for (let bi = 0; bi < 3; bi++) {
      const bx = x + (((0.18 + bi * 0.31 + swayT * 0.003) % 0.88) + 0.06) * w;
      const by = horizonY + 14 + (bi % 2) * 14;
      ctx.fillStyle = "#ffffff";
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
    // Misty Kyoto foothills + swaying lush bamboo grove
    ctx.fillStyle = rgbCss(mixRgbArr([136, 172, 146], [28, 48, 48], lit.nightFactor, _tmpRgbA), 0.52);
    ctx.beginPath();
    ctx.moveTo(x, y + h);
    for (let s = 0; s <= 12; s++) {
      const u = s / 12;
      ctx.lineTo(x + u * w, horizonY - 24 - Math.sin(u * 5.2 + 0.6) * 20);
    }
    ctx.lineTo(x + w, y + h);
    ctx.closePath();
    ctx.fill();

    const stalkCol = rgbCss(mixRgbArr([86, 142, 92], [32, 62, 52], lit.nightFactor, _tmpRgbA), 0.82);
    const leafCol = rgbCss(mixRgbArr([114, 168, 108], [40, 76, 58], lit.nightFactor, _tmpRgbB), 0.85);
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
        const t = seg * 0.28;
        const lx = bx + sw * t;
        const ly = y + h * (1 - t);
        ctx.beginPath();
        ctx.ellipse(lx + 10, ly, 11, 3, -0.35, 0, Math.PI * 2);
        ctx.ellipse(lx - 9, ly - 3, 10, 2.8, 0.35, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  } else {
    // "city" or "twilight_city": hand-drawn manga city skyline + park treetops
    const isTwilight = vistaId === "twilight_city";
    const towerCount = Math.max(4, Math.round(w / 56));
    const bFar = mixRgbArr(
      isTwilight ? [126, 130, 162] : [164, 188, 212],
      [28, 38, 68],
      Math.max(isTwilight ? 0.3 : 0, lit.nightFactor),
      _tmpRgbA,
    );
    const bNear = mixRgbArr(
      isTwilight ? [104, 110, 144] : [144, 170, 198],
      [22, 32, 58],
      Math.max(isTwilight ? 0.35 : 0, lit.nightFactor),
      _tmpRgbB,
    );
    for (let i = 0; i < towerCount; i++) {
      const tx = x + (i / towerCount) * w + 2;
      const tw = (w / towerCount) * 0.84;
      const th = 52 + ((i * 37 + 13) % 7) * 14;
      const ty = y + h - th;
      ctx.fillStyle = i % 2 === 0 ? rgbCss(bFar, 0.82) : rgbCss(bNear, 0.88);
      ctx.fillRect(tx, ty, tw, th);
      ctx.strokeStyle = "rgba(45, 34, 38, 0.24)";
      ctx.lineWidth = 1;
      ctx.strokeRect(tx, ty, tw, th);
      // Warm glowing skyscraper windows at dusk/evening/night/twilight
      if (lit.nightFactor > 0.22 || isTwilight) {
        const winAlpha = clamp(Math.max(isTwilight ? 0.42 : 0, lit.nightFactor * 0.82), 0, 0.85);
        for (let wy = ty + 10; wy < y + h - 18; wy += 12) {
          for (let col = 0; col < 3; col++) {
            if (((i * 5 + wy + col * 3) % 4) === 0) continue;
            const wx = tx + 6 + col * ((tw - 14) / 2.6);
            ctx.fillStyle = (i + col) % 3 === 0
              ? `rgba(170, 216, 255, ${winAlpha.toFixed(2)})`
              : `rgba(255, 222, 146, ${winAlpha.toFixed(2)})`;
            ctx.fillRect(wx, wy, 4.5, 3.2);
          }
        }
      }
    }
    // Park canopy along bottom sill
    const treeCol = rgbCss(mixRgbArr([108, 158, 112], [28, 50, 52], lit.nightFactor, _tmpRgbA), 0.92);
    const treeHi = rgbCss(mixRgbArr([142, 186, 134], [38, 66, 62], lit.nightFactor, _tmpRgbB), 0.88);
    const treeCount = Math.max(4, Math.round(w / 62));
    for (let i = 0; i < treeCount; i++) {
      const cx = x + ((i + 0.5) / treeCount) * w;
      const sw = Math.sin(swayT * 1.1 + i * 1.3) * (1.8 + lit.windStrength * 2.8);
      const r = 22 + (i % 3) * 6;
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

function drawVistaInAperture(ctx, rect, vistaImg, vistaId, lit, simTime, reducedMotion, lightningFlash) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.w, rect.h);
  ctx.clip();

  if (vistaImg && vistaImg.complete && vistaImg.naturalWidth > 0) {
    // Aspect-cover blit so AI-painted vista fills aperture cleanly with zero stretching!
    const imgW = vistaImg.naturalWidth;
    const imgH = vistaImg.naturalHeight;
    const scale = Math.max(rect.w / imgW, rect.h / imgH);
    const dw = imgW * scale;
    const dh = imgH * scale;
    const dx = rect.x + (rect.w - dw) * 0.5;
    const dy = rect.y + (rect.h - dh) * 0.5;
    ctx.drawImage(vistaImg, dx, dy, dw, dh);

    // Dynamic time-of-day & weather sky tinting over the AI vista
    if (lit.vistaTintAlpha > 0.01) {
      ctx.fillStyle = rgbCss(lit.vistaTint, lit.vistaTintAlpha);
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    }
    // Twinkling stars in upper sky at night over the AI vista
    if (lit.nightFactor > 0.62) {
      ctx.fillStyle = "rgba(255, 250, 232, 0.72)";
      const count = Math.max(6, Math.round(rect.w / 64));
      for (let i = 0; i < count; i++) {
        const sx = rect.x + ((i * 97 + 19) % 100) * 0.01 * rect.w;
        const sy = rect.y + ((i * 43 + 9) % 44) * 0.01 * rect.h;
        const tw = reducedMotion ? 0.8 : 0.4 + 0.6 * Math.sin(simTime * 2.2 + i * 1.5);
        ctx.globalAlpha = tw * (lit.nightFactor - 0.5) * 1.4;
        ctx.fillRect(sx, sy, 2, 2);
      }
      ctx.globalAlpha = 1;
    }
  } else {
    drawProceduralMangaVista(ctx, rect, vistaId, lit, simTime, reducedMotion);
  }

  // Animated manga clouds drifting across window vista
  const t = reducedMotion ? 0 : simTime;
  const cloudAlpha =
    lit.fogAlpha > 0.25 ? 0.34 : lit.rainIntensity > 0.4 ? 0.30 : lit.nightFactor > 0.65 ? 0.14 : 0.48;
  const cloudCount = Math.max(2, Math.round(rect.w / 220));
  const cloudSpeed = 0.008 + lit.windStrength * 0.014;
  ctx.fillStyle = lit.nightFactor > 0.55
    ? `rgba(116, 140, 184, ${cloudAlpha.toFixed(2)})`
    : lit.duskFactor > 0.4
      ? `rgba(255, 212, 178, ${cloudAlpha.toFixed(2)})`
      : `rgba(255, 253, 248, ${cloudAlpha.toFixed(2)})`;
  for (let i = 0; i < cloudCount; i++) {
    const u = ((i / cloudCount + t * cloudSpeed * (0.7 + (i % 3) * 0.2)) % 1.24) - 0.12;
    const cx = rect.x + u * rect.w;
    const cy = rect.y + rect.h * (0.22 + (i % 3) * 0.11);
    const cr = 18 + (i % 3) * 7;
    ctx.beginPath();
    ctx.arc(cx - cr * 0.9, cy + 4, cr * 0.72, 0, Math.PI * 2);
    ctx.arc(cx, cy - 3, cr, 0, Math.PI * 2);
    ctx.arc(cx + cr * 0.95, cy + 3, cr * 0.78, 0, Math.PI * 2);
    ctx.fill();
  }

  // Rainbow arc (`rainbow_clear`)
  if (lit.hasRainbow && lit.nightFactor < 0.55) {
    const rcx = rect.x + rect.w * 0.52;
    const rcy = rect.y + rect.h * 1.18;
    const baseR = Math.min(rect.w * 0.42, rect.h * 1.05);
    const bands = [
      "rgba(255, 138, 138, 0.26)",
      "rgba(255, 198, 118, 0.24)",
      "rgba(255, 242, 138, 0.22)",
      "rgba(148, 224, 168, 0.22)",
      "rgba(138, 196, 255, 0.24)",
      "rgba(186, 152, 248, 0.22)",
    ];
    ctx.lineWidth = 4.2;
    for (let b = 0; b < bands.length; b++) {
      ctx.strokeStyle = bands[b];
      ctx.beginPath();
      ctx.arc(rcx, rcy, Math.max(12, baseR - b * 4.4), Math.PI * 1.12, Math.PI * 1.88);
      ctx.stroke();
    }
  }

  // Mist & storm fog rolling veils (`overcast_mist`, `storm_fog`)
  if (lit.fogAlpha > 0.05) {
    ctx.fillStyle = lit.nightFactor > 0.5
      ? `rgba(128, 146, 178, ${(lit.fogAlpha * 0.45).toFixed(2)})`
      : `rgba(232, 238, 246, ${(lit.fogAlpha * 0.65).toFixed(2)})`;
    ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    const mistCount = Math.max(2, Math.round(rect.w / 240));
    for (let i = 0; i < mistCount; i++) {
      const u = ((i * 0.31 + t * 0.015) % 1.3) - 0.15;
      const mx = rect.x + u * rect.w;
      const my = rect.y + rect.h * (0.42 + (i % 3) * 0.18);
      ctx.beginPath();
      ctx.ellipse(mx, my, 92, 22, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Sweeping breeze wind ribbons (`breeze`)
  if (lit.windStrength >= 0.78 && lit.rainIntensity < 0.2) {
    ctx.strokeStyle = lit.nightFactor > 0.5 ? "rgba(210, 232, 255, 0.26)" : "rgba(255, 255, 255, 0.44)";
    ctx.lineWidth = 1.4;
    ctx.lineCap = "round";
    ctx.beginPath();
    const lines = Math.max(2, Math.round(rect.w / 180));
    for (let i = 0; i < lines; i++) {
      const u = ((i * 0.27 + t * 0.18) % 1.2) - 0.1;
      const wx = rect.x + u * rect.w;
      const wy = rect.y + rect.h * (0.24 + (i % 4) * 0.16);
      ctx.moveTo(wx, wy);
      ctx.quadraticCurveTo(wx + 28, wy - 7, wx + 58, wy - 1);
    }
    ctx.stroke();
  }

  // Manga slanted rain streaks (`drizzle`, `rain`, `thunder`, `storm_fog`)
  if (lit.rainIntensity > 0.05) {
    const count = Math.max(8, Math.round((rect.w / 18) * lit.rainIntensity));
    const dx = -(4 + lit.rainIntensity * 7);
    const dy = 14 + lit.rainIntensity * 14;
    ctx.strokeStyle = lit.rainIntensity > 0.65
      ? "rgba(220, 240, 255, 0.58)"
      : "rgba(226, 244, 255, 0.42)";
    ctx.lineWidth = lit.rainIntensity > 0.65 ? 1.35 : 1.0;
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const rx = rect.x + (((i * 73.13 + t * (90 + (i % 3) * 35) * -0.45) % rect.w) + rect.w) % rect.w;
      const ry = rect.y + (((i * 41.7 + t * (210 + (i % 4) * 55)) % (rect.h + 24)) - 12);
      ctx.moveTo(rx, ry);
      ctx.lineTo(rx + dx, ry + dy);
    }
    ctx.stroke();
  }

  // Thunder lightning flash pulse (`thunder`)
  if (lit.hasThunder) {
    const pulse = lightningFlash > 0
      ? lightningFlash
      : Math.max(0, Math.sin(t * 0.9) * Math.sin(t * 7.3) - 0.88) * 6.0;
    if (pulse > 0.04) {
      ctx.fillStyle = `rgba(232, 242, 255, ${clamp(pulse * 0.45, 0, 0.48).toFixed(2)})`;
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    }
  }

  // Drifting multi-size manga snowflakes (`snow`)
  if (lit.snowIntensity > 0.05) {
    const count = Math.max(10, Math.round(rect.w / 20));
    ctx.fillStyle = "rgba(255, 255, 255, 0.84)";
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const sway = Math.sin(t * 1.4 + i * 1.7) * 14;
      const sx = rect.x + (((i * 67.3 + sway + t * 14) % rect.w) + rect.w) % rect.w;
      const sy = rect.y + (((i * 37.9 + t * (32 + (i % 3) * 12)) % rect.h) + rect.h) % rect.h;
      const r = 1.6 + (i % 3) * 0.85;
      ctx.moveTo(sx + r, sy);
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
    }
    ctx.fill();
  }

  // Tumbling pink cherry blossom petals (`sakura_wind`)
  if (lit.hasSakura) {
    const count = Math.max(8, Math.round(rect.w / 28));
    ctx.fillStyle = "rgba(255, 194, 216, 0.86)";
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const sx = rect.x + (((i * 83.1 + t * (48 + (i % 3) * 18)) % rect.w) + rect.w) % rect.w;
      const sy = rect.y + (((i * 29.7 + t * (28 + (i % 4) * 10) + Math.sin(t * 2 + i) * 8) % rect.h) + rect.h) % rect.h;
      const ang = t * 1.8 + i * 0.9;
      ctx.moveTo(sx + Math.cos(ang) * 3.4, sy + Math.sin(ang) * 3.4);
      ctx.ellipse(sx, sy, 3.6, 2.0, ang, 0, Math.PI * 2);
    }
    ctx.fill();
  }

  ctx.restore();
}

// ============================================================================
// Interior Sunbeams, Wall Clock, Studio Sign & Hovered Zone Glow
// ============================================================================

function drawWindowFloorSunbeams(ctx, lit, simTime, reducedMotion) {
  if (lit.sunAlpha < 0.03) return;
  const shimmer = reducedMotion ? 1 : 0.92 + 0.08 * Math.sin(simTime * 0.7);
  const a1 = lit.sunAlpha * 0.56 * shimmer;
  const a2 = lit.sunAlpha * 0.34 * shimmer;
  const col1 = rgbCss(lit.sunColor, a1);
  const col2 = rgbCss(lit.sunColor, a2);

  // 3 north panoramic windows + 1 east bedroom window casting warm upper-left-to-lower-right shafts
  const shafts = [
    [ORIGIN_X + 2.2 * CELL_W, MAIN_FLOOR_Y0, 9.4 * CELL_W, 210, 74],
    [ORIGIN_X + 14.2 * CELL_W, MAIN_FLOOR_Y0, 9.4 * CELL_W, 210, 74],
    [ORIGIN_X + 26.2 * CELL_W, MAIN_FLOOR_Y0, 9.4 * CELL_W, 210, 74],
    [BEDROOM_VISTA_RECT.x + 4, ANNEX_FLOOR_Y0, BEDROOM_VISTA_RECT.w - 8, 124, 42],
  ];

  ctx.save();
  for (let i = 0; i < shafts.length; i++) {
    const s = shafts[i];
    const x0 = s[0], y0 = s[1], w = s[2], drop = s[3], slant = s[4];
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

function drawVistaBlendOnBackdrop(ctx, rect, vistaImg, vistaId, lit, simTime, reducedMotion, lightningFlash) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.w, rect.h);
  ctx.clip();

  const t = reducedMotion ? 0 : simTime;

  if (lit.nightFactor > 0.42) {
    // Luminous anime twilight-indigo night sky (never crushed black!)
    const nf = clamp((lit.nightFactor - 0.42) / 0.54, 0, 1);
    ctx.fillStyle = `rgba(34, 54, 112, ${(0.34 + nf * 0.24).toFixed(2)})`;
    ctx.fillRect(rect.x, rect.y, rect.w, rect.h);

    // Subtle upper-to-lower indigo horizon glow inside glass
    ctx.fillStyle = `rgba(68, 92, 158, ${(0.18 + nf * 0.14).toFixed(2)})`;
    ctx.fillRect(rect.x, rect.y + rect.h * 0.56, rect.w, rect.h * 0.44);

    // Blend the theme's exterior panorama cleanly so twilight city skylines & seas glow through the glass
    if (vistaImg && vistaImg.complete && vistaImg.naturalWidth > 0) {
      const imgW = vistaImg.naturalWidth;
      const imgH = vistaImg.naturalHeight;
      const scale = Math.max(rect.w / imgW, rect.h / imgH);
      const dw = imgW * scale;
      const dh = imgH * scale;
      const dx = rect.x + (rect.w - dw) * 0.5;
      const dy = rect.y + (rect.h - dh) * 0.5;
      ctx.save();
      ctx.globalAlpha = 0.38;
      ctx.drawImage(vistaImg, dx, dy, dw, dh);
      ctx.restore();
    }

    // Glowing pale crescent moon in the wider north window
    if (rect.w > 260) {
      const mx = rect.x + rect.w * 0.84;
      const my = rect.y + rect.h * 0.30;
      ctx.fillStyle = "rgba(255, 246, 206, 0.24)";
      ctx.beginPath();
      ctx.arc(mx, my, 18, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "rgba(255, 248, 216, 0.88)";
      ctx.beginPath();
      ctx.arc(mx, my, 10, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "rgba(44, 66, 126, 0.92)";
      ctx.beginPath();
      ctx.arc(mx + 4.5, my - 2.2, 8.5, 0, Math.PI * 2);
      ctx.fill();
    }

    // Twinkling stars in upper window sky
    ctx.fillStyle = "rgba(255, 250, 232, 0.85)";
    const starCount = Math.max(6, Math.round(rect.w / 54));
    for (let i = 0; i < starCount; i++) {
      const sx = rect.x + ((i * 97 + 19) % 100) * 0.01 * rect.w;
      const sy = rect.y + ((i * 43 + 9) % 46) * 0.01 * rect.h;
      const tw = reducedMotion ? 0.85 : 0.45 + 0.55 * Math.sin(t * 2.2 + i * 1.5);
      ctx.globalAlpha = tw * (0.45 + nf * 0.48);
      const sz = 1.6 + (i % 2) * 0.9;
      ctx.fillRect(sx, sy, sz, sz);
    }

    // Warm glowing city bokeh / lantern / sea-glint lights along the lower window skyline
    const bokehCount = Math.max(5, Math.round(rect.w / (vistaId === "twilight_city" ? 36 : 52)));
    for (let i = 0; i < bokehCount; i++) {
      const bx = rect.x + ((i * 71 + 17) % 94 + 3) * 0.01 * rect.w;
      const by = rect.y + rect.h * (0.56 + ((i * 29 + 7) % 36) * 0.01);
      const pulse = reducedMotion ? 0.85 : 0.65 + 0.35 * Math.sin(t * 1.7 + i * 1.9);
      const r = vistaId === "ocean" ? 2.2 : 2.6 + (i % 3) * 1.4;
      ctx.globalAlpha = (0.34 + nf * 0.36) * pulse;
      ctx.fillStyle = vistaId === "ocean"
        ? "#d4ecff"
        : (i % 4 === 0 ? "#9ed2ff" : i % 3 === 0 ? "#ffb878" : "#ffe096");
      ctx.beginPath();
      ctx.arc(bx, by, r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  } else {
    // Daytime / dawn / dusk: softly multiply vista so hand-inked mullions stay razor-crisp on top!
    if (vistaImg && vistaImg.complete && vistaImg.naturalWidth > 0) {
      const imgW = vistaImg.naturalWidth;
      const imgH = vistaImg.naturalHeight;
      const scale = Math.max(rect.w / imgW, rect.h / imgH);
      const dw = imgW * scale;
      const dh = imgH * scale;
      const dx = rect.x + (rect.w - dw) * 0.5;
      const dy = rect.y + (rect.h - dh) * 0.5;
      ctx.save();
      ctx.globalCompositeOperation = "multiply";
      ctx.globalAlpha = 0.42;
      ctx.drawImage(vistaImg, dx, dy, dw, dh);
      ctx.restore();
    }

    // Dynamic Dawn / Dusk / Weather sky tint wash inside glass panes
    if (lit.vistaTintAlpha > 0.01) {
      ctx.fillStyle = rgbCss(lit.vistaTint, clamp(lit.vistaTintAlpha * 0.78, 0, 0.48));
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    }

    // Subtle warm golden city/horizon glints at dusk
    if (lit.duskFactor > 0.35 && (vistaId === "twilight_city" || vistaId === "city")) {
      const cnt = Math.max(4, Math.round(rect.w / 72));
      ctx.fillStyle = "rgba(255, 224, 152, 0.46)";
      for (let i = 0; i < cnt; i++) {
        const bx = rect.x + ((i * 79 + 23) % 92 + 4) * 0.01 * rect.w;
        const by = rect.y + rect.h * (0.64 + ((i * 31) % 28) * 0.01);
        ctx.beginPath();
        ctx.arc(bx, by, 2.2 + (i % 2), 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // Soft drifting clouds across glass
  const cloudAlpha =
    lit.fogAlpha > 0.25 ? 0.28 : lit.rainIntensity > 0.4 ? 0.24 : lit.nightFactor > 0.65 ? 0.10 : 0.30;
  const cloudCount = Math.max(2, Math.round(rect.w / 240));
  const cloudSpeed = 0.007 + lit.windStrength * 0.012;
  ctx.fillStyle = lit.nightFactor > 0.55
    ? `rgba(116, 140, 184, ${cloudAlpha.toFixed(2)})`
    : lit.duskFactor > 0.4
      ? `rgba(255, 212, 178, ${cloudAlpha.toFixed(2)})`
      : `rgba(255, 253, 248, ${cloudAlpha.toFixed(2)})`;
  for (let i = 0; i < cloudCount; i++) {
    const u = ((i / cloudCount + t * cloudSpeed * (0.7 + (i % 3) * 0.2)) % 1.24) - 0.12;
    const cx = rect.x + u * rect.w;
    const cy = rect.y + rect.h * (0.28 + (i % 3) * 0.12);
    const cr = 16 + (i % 3) * 6;
    ctx.beginPath();
    ctx.arc(cx - cr * 0.85, cy + 3, cr * 0.7, 0, Math.PI * 2);
    ctx.arc(cx, cy - 2, cr * 0.9, 0, Math.PI * 2);
    ctx.arc(cx + cr * 0.9, cy + 2, cr * 0.72, 0, Math.PI * 2);
    ctx.fill();
  }

  // Rainbow arc (`rainbow_clear`)
  if (lit.hasRainbow && lit.nightFactor < 0.55) {
    const rcx = rect.x + rect.w * 0.52;
    const rcy = rect.y + rect.h * 1.18;
    const baseR = Math.min(rect.w * 0.42, rect.h * 1.05);
    const bands = [
      "rgba(255, 138, 138, 0.28)",
      "rgba(255, 198, 118, 0.26)",
      "rgba(255, 242, 138, 0.24)",
      "rgba(148, 224, 168, 0.24)",
      "rgba(138, 196, 255, 0.26)",
      "rgba(186, 152, 248, 0.24)",
    ];
    ctx.lineWidth = 4.0;
    for (let b = 0; b < bands.length; b++) {
      ctx.strokeStyle = bands[b];
      ctx.beginPath();
      ctx.arc(rcx, rcy, Math.max(12, baseR - b * 4.2), Math.PI * 1.12, Math.PI * 1.88);
      ctx.stroke();
    }
  }

  // Mist & storm fog veils (`overcast_mist`, `storm_fog`)
  if (lit.fogAlpha > 0.05) {
    ctx.fillStyle = lit.nightFactor > 0.5
      ? `rgba(128, 146, 178, ${(lit.fogAlpha * 0.40).toFixed(2)})`
      : `rgba(232, 238, 246, ${(lit.fogAlpha * 0.55).toFixed(2)})`;
    ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
  }

  // Breeze ribbons (`breeze`)
  if (lit.windStrength >= 0.78 && lit.rainIntensity < 0.2) {
    ctx.strokeStyle = lit.nightFactor > 0.5 ? "rgba(210, 232, 255, 0.26)" : "rgba(255, 255, 255, 0.48)";
    ctx.lineWidth = 1.4;
    ctx.lineCap = "round";
    ctx.beginPath();
    const lines = Math.max(2, Math.round(rect.w / 180));
    for (let i = 0; i < lines; i++) {
      const u = ((i * 0.27 + t * 0.18) % 1.2) - 0.1;
      const wx = rect.x + u * rect.w;
      const wy = rect.y + rect.h * (0.26 + (i % 4) * 0.16);
      ctx.moveTo(wx, wy);
      ctx.quadraticCurveTo(wx + 28, wy - 7, wx + 58, wy - 1);
    }
    ctx.stroke();
  }

  // Slanted rain streaks (`drizzle`, `rain`, `thunder`, `storm_fog`)
  if (lit.rainIntensity > 0.05) {
    const count = Math.max(8, Math.round((rect.w / 18) * lit.rainIntensity));
    const dx = -(4 + lit.rainIntensity * 7);
    const dy = 14 + lit.rainIntensity * 14;
    ctx.strokeStyle = lit.rainIntensity > 0.65
      ? "rgba(220, 240, 255, 0.62)"
      : "rgba(226, 244, 255, 0.44)";
    ctx.lineWidth = lit.rainIntensity > 0.65 ? 1.4 : 1.05;
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const rx = rect.x + (((i * 73.13 + t * (90 + (i % 3) * 35) * -0.45) % rect.w) + rect.w) % rect.w;
      const ry = rect.y + (((i * 41.7 + t * (210 + (i % 4) * 55)) % (rect.h + 24)) - 12);
      ctx.moveTo(rx, ry);
      ctx.lineTo(rx + dx, ry + dy);
    }
    ctx.stroke();
  }

  // Thunder lightning pulse (`thunder`)
  if (lit.hasThunder) {
    const pulse = lightningFlash > 0
      ? lightningFlash
      : Math.max(0, Math.sin(t * 0.9) * Math.sin(t * 7.3) - 0.88) * 6.0;
    if (pulse > 0.04) {
      ctx.fillStyle = `rgba(232, 242, 255, ${clamp(pulse * 0.45, 0, 0.48).toFixed(2)})`;
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    }
  }

  // Drifting snowflakes (`snow`)
  if (lit.snowIntensity > 0.05) {
    const count = Math.max(10, Math.round(rect.w / 20));
    ctx.fillStyle = "rgba(255, 255, 255, 0.86)";
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const sway = Math.sin(t * 1.4 + i * 1.7) * 14;
      const sx = rect.x + (((i * 67.3 + sway + t * 14) % rect.w) + rect.w) % rect.w;
      const sy = rect.y + (((i * 37.9 + t * (32 + (i % 3) * 12)) % rect.h) + rect.h) % rect.h;
      const r = 1.6 + (i % 3) * 0.85;
      ctx.moveTo(sx + r, sy);
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
    }
    ctx.fill();
  }

  // Tumbling sakura petals (`sakura_wind`)
  if (lit.hasSakura) {
    const count = Math.max(8, Math.round(rect.w / 28));
    ctx.fillStyle = "rgba(255, 194, 216, 0.88)";
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const sx = rect.x + (((i * 83.1 + t * (48 + (i % 3) * 18)) % rect.w) + rect.w) % rect.w;
      const sy = rect.y + (((i * 29.7 + t * (28 + (i % 4) * 10) + Math.sin(t * 2 + i) * 8) % rect.h) + rect.h) % rect.h;
      const ang = t * 1.8 + i * 0.9;
      ctx.moveTo(sx + Math.cos(ang) * 3.4, sy + Math.sin(ang) * 3.4);
      ctx.ellipse(sx, sy, 3.6, 2.0, ang, 0, Math.PI * 2);
    }
    ctx.fill();
  }

  ctx.restore();
}

function drawAnalogWallClock(ctx, _layout, townHour, pal) {
  // Petite brass analog clock perched neatly on the upper north wall header beam (clear of glass mullions!)
  const cx = 672;
  const cy = 170;
  const r = 12;

  // Soft wall contact shadow
  ctx.fillStyle = "rgba(45, 34, 38, 0.16)";
  ctx.beginPath();
  ctx.arc(cx + 2, cy + 3, r + 1.5, 0, Math.PI * 2);
  ctx.fill();

  // Brass / espresso rim + cream dial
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

  // 4 cardinal ticks
  ctx.strokeStyle = pal.ink;
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2;
    ctx.moveTo(cx + Math.cos(a) * (r - 5.5), cy + Math.sin(a) * (r - 5.5));
    ctx.lineTo(cx + Math.cos(a) * (r - 2.5), cy + Math.sin(a) * (r - 2.5));
  }
  ctx.stroke();

  // Real-time hour & minute hands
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

  // Sleek hanging wood-and-brass fascia nameplate centered on the solid north header beam (y=168)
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
      // 1. Exterior panorama sits cleanly BEHIND backdrop's alpha-cutout windows
      drawVistaInAperture(ctx, NORTH_VISTA_RECT, vistaImg, vistaId, lit, simTime, reducedMotion, lightningFlash);
      drawVistaInAperture(ctx, BEDROOM_VISTA_RECT, vistaImg, vistaId, lit, simTime, reducedMotion, lightningFlash);
      // 2. Full 2048×1152 AI-illustrated manga diorama room & perimeter
      ctx.drawImage(backdropImg, 0, 0, WORLD_W, WORLD_H);
    } else {
      // 1. Full 2048×1152 AI-illustrated manga backdrop first (preserving all hand-inked mullions & art!)
      ctx.drawImage(backdropImg, 0, 0, WORLD_W, WORLD_H);
      // 2. Softly composite live exterior panorama + dynamic time/weather inside window panes via multiply/blend!
      drawVistaBlendOnBackdrop(ctx, NORTH_VISTA_RECT, vistaImg, vistaId, lit, simTime, reducedMotion, lightningFlash);
      drawVistaBlendOnBackdrop(ctx, BEDROOM_VISTA_RECT, vistaImg, vistaId, lit, simTime, reducedMotion, lightningFlash);
    }
  } else {
    // Seamless sunlit hand-inked manga architectural fallback (pre-baked in browser, direct in Node)
    drawVistaInAperture(ctx, NORTH_VISTA_RECT, vistaImg, vistaId, lit, simTime, reducedMotion, lightningFlash);
    drawVistaInAperture(ctx, BEDROOM_VISTA_RECT, vistaImg, vistaId, lit, simTime, reducedMotion, lightningFlash);
    const shell = getOrBakeFallbackShell(themeId, pal);
    if (shell) {
      ctx.drawImage(shell, 0, 0, WORLD_W, WORLD_H);
    } else {
      paintMangaArchitecturalShell(ctx, pal, themeId);
    }
  }

  // 3. Warm architectural window-light floor shafts (gentle shimmer when AI backdrop already paints shafts!)
  if (hasBackdrop) {
    ctx.save();
    ctx.globalAlpha = 0.42;
    drawWindowFloorSunbeams(ctx, lit, simTime, reducedMotion);
    ctx.restore();
  } else {
    drawWindowFloorSunbeams(ctx, lit, simTime, reducedMotion);
  }

  // 4. Subtle warm comic paper warmth wash (ultra-gentle unifying tint)
  if (lit.nightFactor < 0.5) {
    ctx.fillStyle = "rgba(255, 246, 228, 0.035)";
    ctx.fillRect(MAIN_FLOOR_X0, MAIN_FLOOR_Y0, MAIN_FLOOR_W, MAIN_FLOOR_H);
  }

  // 5. Hovered interactive zone highlight on floor
  drawHoveredZoneFloorHighlight(ctx, state, pal);

  // 6. Live analog wall clock + real group studio sign (or botanical art when unnamed)
  drawAnalogWallClock(ctx, layout, townHour, pal);
  drawWallStudioSignOrArt(ctx, state?.groupName, pal);
}

// ============================================================================
// Public Render Pass 2: drawMangaForegroundPass25D(ctx, layout, state)
// ============================================================================

function drawHangingPendantLamp(ctx, wx, wy, lampIntensity, pal, pendantEntry) {
  if (pendantEntry?.img && pendantEntry.img.complete && pendantEntry.img.naturalWidth > 0) {
    const img = pendantEntry.img;
    const meta = pendantEntry.meta;
    const imgW = meta?.width || img.naturalWidth;
    const imgH = meta?.height || img.naturalHeight;
    const aspect = imgW / Math.max(1, imgH);
    // Compact ~0.80x scale suspended high above the barista's head so face/eyes stay 100% clear!
    const drawH = 44;
    const drawW = clamp(drawH * aspect, 22, 44);
    const topY = wy - drawH + 10;
    if (topY > 154) {
      ctx.strokeStyle = "rgba(45, 34, 38, 0.24)";
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.moveTo(wx, Math.max(148, topY - 26));
      ctx.lineTo(wx, topY + 2);
      ctx.stroke();
    }
    ctx.drawImage(img, wx - drawW * 0.5, topY, drawW, drawH);
  } else {
    const cordTopY = Math.max(148, wy - 44);
    ctx.strokeStyle = MANGA_INK_SOFT;
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.moveTo(wx, cordTopY);
    ctx.lineTo(wx, wy - 11);
    ctx.stroke();

    // Hand-inked manga brass bell pendant shade fallback (~0.82x scale)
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
    // Zero-gradient concentric translucent circles for headless Node fallback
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
  const lit = computeMangaLighting25D(dayPhase, townHour, weather, lightingScratch);

  // 1. Subtle south architectural cutaway lip framing the foreground edge cleanly
  const backdropImg = getOffice25DBackdrop(layout?.themeId || "nordic");
  const hasBackdrop = Boolean(backdropImg && backdropImg.complete && backdropImg.naturalWidth > 0);
  ctx.save();
  if (hasBackdrop) {
    // Whisper-thin espresso ink hairline so the AI backdrop's hand-drawn wooden rim shines untouched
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

  // 2. Hanging brass pendant lamps over Espresso Bar counter (raised cleanly above barista's head!)
  const pendants = layout?.espressoBar?.pendants;
  if (Array.isArray(pendants) && pendants.length > 0) {
    const pendantEntry = getOffice25DProp("pendant_lamp");
    for (let i = 0; i < pendants.length; i++) {
      const p = pendants[i];
      const wx = ORIGIN_X + (p.gx + 0.5) * CELL_W;
      const wy = ORIGIN_Y + (p.gy + 0.5) * CELL_H - 4.45 * ELEV_Y;
      drawHangingPendantLamp(ctx, wx, wy, lit.lampIntensity, pal, pendantEntry);
    }
  }

  // 3. Drifting sunlit dust motes & golden sparkles inside main floor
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

  // 4. Gentle Day / Dusk / Evening / Night atmospheric color grade
  if (lit.gradeAlpha > 0.01) {
    ctx.save();
    ctx.fillStyle = rgbCss(lit.gradeColor, lit.gradeAlpha);
    ctx.fillRect(0, 0, WORLD_W, WORLD_H);
    ctx.restore();
  }

  // 5. Warm Evening/Night Lamp Glow Pools (pre-baked radial stamps, ZERO shadowBlur, ZERO gradients!)
  const lampMul = Number.isFinite(Number(state?.lampEmissiveScale))
    ? Number(state.lampEmissiveScale)
    : 1.0;
  const effLamp = clamp(lit.lampIntensity * lampMul, 0, 1);

  if (effLamp > 0.06 && layout) {
    const warmStamp = getWarmGlowStamp();
    const coolStamp = getCoolGlowStamp();
    ctx.save();
    ctx.globalCompositeOperation = "lighter";

    // Desk lamps & soft monitor glows
    const desks = layout.desks || [];
    for (let i = 0; i < desks.length; i++) {
      const d = desks[i];
      const lx = ORIGIN_X + (d.lampX + 0.5) * CELL_W;
      const ly = ORIGIN_Y + (d.lampY + 0.35) * CELL_H - 12;
      drawGlowPoolAt(ctx, lx, ly, 58, effLamp * 0.32, warmStamp, "#ffce7a");

      const mx = ORIGIN_X + (d.gx + 1.45) * CELL_W;
      const my = ORIGIN_Y + (d.gy + 0.45) * CELL_H - 14;
      drawGlowPoolAt(ctx, mx, my, 42, effLamp * 0.16, coolStamp, "#90caff");
    }

    // Espresso bar pendant warm pools on counter
    if (Array.isArray(pendants)) {
      for (let i = 0; i < pendants.length; i++) {
        const p = pendants[i];
        const px = ORIGIN_X + (p.gx + 0.5) * CELL_W;
        const py = ORIGIN_Y + (p.gy + 0.5) * CELL_H - 36;
        drawGlowPoolAt(ctx, px, py, 86, effLamp * 0.38, warmStamp, "#ffce7a");
      }
    }

    // Lounge floor lamp warm pool
    if (layout.decor?.floorLamp) {
      const fl = layout.decor.floorLamp;
      const fx = ORIGIN_X + (fl.gx + 0.5) * CELL_W;
      const fy = ORIGIN_Y + (fl.gy + 0.5) * CELL_H - 32;
      drawGlowPoolAt(ctx, fx, fy, 112, effLamp * 0.44, warmStamp, "#ffce7a");
    }

    // Bedroom nightstand warm cozy amber lamps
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
        drawGlowPoolAt(ctx, bx, by, 76, effBedLamp * 0.40, warmStamp, "#ffd684");
      }
    }

    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.restore();
  }
}
