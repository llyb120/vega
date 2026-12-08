// Procedural A+B Hybrid Oversized 2.5D Modern Office Floorplate & Full-Bleed Exterior Renderer.
// Supports all 3 placement modes ("interior" | "north_edge" | "nw_corner") × 4 themes × 5 day phases × 13 weathers.
//
// Zero-GC 60fps Architecture:
//   - Pre-bakes the continuous floorplate, active floor (no plinth/shadow), exterior sky-terrace,
//     extended curtain wall frames, and back interior office wings into a 2×2 tiled offscreen cache
//     (`backTiles`, each tile <= 2048px w/ 2px bleed padding for seam-free bilinear blitting).
//   - Pre-bakes foreground low-cutaway (STRICT iz <= 0.45) interior wings (South, East, SE L-notch)
//     into a separate 2×1 tiled offscreen cache (`frontTiles`) drawn AFTER active live entities.
//   - Zero outer entities ever enter `office-engine-25d.js`'s live `entityPool` topological sort!
//   - Returns world-space `nightGlows` for culled additive warm/monitor lamp pools at dusk/night.

export const ISO_COLS = 18;
export const ISO_ROWS = 12;
export const TILE_W = 68;
export const TILE_H = 34;
export const ELEV = 36;
export const WALL_H = 3.85;
export const INT_WALL_H = 2.95;

// World-cropped 1840×1200 outer canvas centered on active studio (178, 194)
export const OUTER_RENDER_RECT = Object.freeze({
  minX: -742,
  maxX: 1098,
  minY: -406,
  maxY: 794,
  width: 1840,
  height: 1200,
  centerX: 178,
  centerY: 194,
});

// Tight camera-center pan focus bounds keeping camera anchored on active studio while clearing drawers
export const CORE_FOCUS_RECT = Object.freeze({
  minX: -340,
  maxX: 730,
  minY: -80,
  maxY: 480,
});

// Foreground cutaway cache rect (lower portion where iy >= 12 || ix >= 18)
const FRONT_CACHE_RECT = Object.freeze({
  minX: -742,
  maxX: 1098,
  minY: 0,
  maxY: 794,
  width: 1840,
  height: 794,
});

const TILE_BLEED = 2; // World-px bleed on each offscreen tile to eliminate subpixel bilinear seams
const FRONT_MAX_Z = 0.45; // Strict foreground cutaway ceiling so active office is NEVER occluded

// ============================================================================
// Pure Math, Color & Iso Drawing Primitives
// ============================================================================

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function isoToWorld(ix, iy, iz = 0) {
  return {
    x: (ix - iy) * (TILE_W * 0.5),
    y: (ix + iy) * (TILE_H * 0.5) - iz * ELEV,
  };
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

const rgbCache = new Map();
function hexToRgbArr(hex, fallback = [228, 222, 212]) {
  if (typeof hex !== "string" || !/^#[0-9a-fA-F]{6}$/.test(hex)) return fallback;
  let arr = rgbCache.get(hex);
  if (arr) return arr;
  const n = parseInt(hex.slice(1), 16);
  arr = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  rgbCache.set(hex, arr);
  return arr;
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

function shadeHex(hex, amount) {
  const arr = hexToRgbArr(hex, [145, 142, 138]);
  const target = amount < 0 ? 0 : 255;
  const k = Math.abs(amount);
  const r = clamp(Math.round(arr[0] + (target - arr[0]) * k), 0, 255);
  const g = clamp(Math.round(arr[1] + (target - arr[1]) * k), 0, 255);
  const b = clamp(Math.round(arr[2] + (target - arr[2]) * k), 0, 255);
  return "#" + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1);
}

function mixHex(hexA, hexB, t) {
  const a = hexToRgbArr(hexA, [220, 215, 205]);
  const b = hexToRgbArr(hexB, [200, 195, 188]);
  const r = clamp(Math.round(a[0] + (b[0] - a[0]) * t), 0, 255);
  const g = clamp(Math.round(a[1] + (b[1] - a[1]) * t), 0, 255);
  const bl = clamp(Math.round(a[2] + (b[2] - a[2]) * t), 0, 255);
  return "#" + ((1 << 24) | (r << 16) | (g << 8) | bl).toString(16).slice(1);
}

function desaturateHex(hex, amount) {
  const a = hexToRgbArr(hex, [180, 180, 180]);
  const lum = a[0] * 0.299 + a[1] * 0.587 + a[2] * 0.114;
  const r = clamp(Math.round(a[0] + (lum - a[0]) * amount), 0, 255);
  const g = clamp(Math.round(a[1] + (lum - a[1]) * amount), 0, 255);
  const bl = clamp(Math.round(a[2] + (lum - a[2]) * amount), 0, 255);
  return "#" + ((1 << 24) | (r << 16) | (g << 8) | bl).toString(16).slice(1);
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

function drawIsoBoxOn(g, ix, iy, iz, w, d, h, topCol, leftCol, rightCol, strokeCol = null, lw = 0.72) {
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

function drawIsoShadowOn(g, ix, iy, rx, alpha = 0.065) {
  const c = isoToWorld(ix, iy, 0.004);
  g.save();
  g.translate(c.x, c.y);
  g.scale(1, 0.5);
  g.beginPath();
  g.arc(0, 0, rx * TILE_W * 0.5, 0, Math.PI * 2);
  g.fillStyle = `rgba(36, 44, 58, ${alpha})`;
  g.fill();
  g.restore();
}

function drawGroundedShadowOn(g, x0, y0, x1, y1, strength = 0.50) {
  drawPolyOn(
    g,
    [
      isoToWorld(x0 - 0.01, y0 - 0.01),
      isoToWorld(x1 + 0.08, y0 - 0.01),
      isoToWorld(x1 + 0.08, y1 + 0.09),
      isoToWorld(x0 - 0.01, y1 + 0.09),
    ],
    `rgba(36, 44, 58, ${(0.040 * strength).toFixed(3)})`,
  );
  drawPolyOn(
    g,
    [
      isoToWorld(x0 + 0.02, y0 + 0.02),
      isoToWorld(x1 + 0.05, y0 + 0.02),
      isoToWorld(x1 + 0.05, y1 + 0.05),
      isoToWorld(x0 + 0.02, y1 + 0.05),
    ],
    `rgba(32, 40, 54, ${(0.068 * strength).toFixed(3)})`,
  );
}

function drawIsoCylinderOn(g, ix, iy, iz, r, h, topCol, sideColL, sideColR, strokeCol = null) {
  const radX = r * TILE_W * 0.5;
  const radY = r * TILE_H * 0.5;
  const bot = isoToWorld(ix, iy, iz);
  const top = isoToWorld(ix, iy, iz + h);

  g.beginPath();
  g.ellipse(bot.x, bot.y, radX, radY, 0, 0, Math.PI);
  g.lineTo(top.x - radX, top.y);
  g.ellipse(top.x, top.y, radX, radY, 0, Math.PI, 0, true);
  g.closePath();
  g.fillStyle = sideColL;
  g.fill();

  g.beginPath();
  g.ellipse(bot.x, bot.y, radX, radY, 0, 0, Math.PI * 0.5);
  g.lineTo(top.x, top.y + radY);
  g.ellipse(top.x, top.y, radX, radY, 0, Math.PI * 0.5, 0, true);
  g.closePath();
  g.fillStyle = sideColR;
  g.fill();

  if (strokeCol) {
    g.strokeStyle = strokeCol;
    g.lineWidth = 0.68;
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
    g.lineWidth = 0.68;
    g.stroke();
  }
}

function isoBoxIntersectsRect(x0, y0, x1, y1, zMax, rect, pad = 28) {
  const halfW = TILE_W * 0.5;
  const halfH = TILE_H * 0.5;
  const wx0 = (x0 - y1) * halfW;
  const wx1 = (x1 - y0) * halfW;
  const wy0 = (x0 + y0) * halfH - zMax * ELEV;
  const wy1 = (x1 + y1) * halfH;
  return (
    wx1 >= rect.minX - pad &&
    wx0 <= rect.maxX + pad &&
    wy1 >= rect.minY - pad &&
    wy0 <= rect.maxY + pad
  );
}

// ============================================================================
// Exterior & Interior Clip Polygons for All 3 Modes
// ============================================================================

export function getExteriorClipPoly25D(placement, rect = OUTER_RENDER_RECT, seamPad = 6) {
  if (!placement) return null;
  if (placement.northExterior && placement.westExterior) {
    // nw_corner: everything outside BOTH ix = 0 (wy = -0.5*wx) and iy = 0 (wy = +0.5*wx)
    return [
      { x: rect.minX, y: -rect.minX * 0.5 + seamPad },
      { x: 0, y: seamPad },
      { x: rect.maxX, y: rect.maxX * 0.5 + seamPad },
      { x: rect.maxX, y: rect.minY },
      { x: rect.minX, y: rect.minY },
    ];
  }
  if (placement.northExterior) {
    // north_edge: everything north of iy = 0 (wy <= 0.5*wx)
    return [
      { x: rect.minX, y: rect.minX * 0.5 + seamPad },
      { x: rect.maxX, y: rect.maxX * 0.5 + seamPad },
      { x: rect.maxX, y: rect.minY },
      { x: rect.minX, y: rect.minY },
    ];
  }
  return null;
}

function getInteriorFloorClipPoly(placement, rect = OUTER_RENDER_RECT) {
  if (placement.northExterior && placement.westExterior) {
    return [
      { x: rect.minX, y: -rect.minX * 0.5 },
      { x: 0, y: 0 },
      { x: rect.maxX, y: rect.maxX * 0.5 },
      { x: rect.maxX, y: rect.maxY },
      { x: rect.minX, y: rect.maxY },
    ];
  }
  if (placement.northExterior) {
    return [
      { x: rect.minX, y: rect.minX * 0.5 },
      { x: rect.maxX, y: rect.maxX * 0.5 },
      { x: rect.maxX, y: rect.maxY },
      { x: rect.minX, y: rect.maxY },
    ];
  }
  return [
    { x: rect.minX, y: rect.minY },
    { x: rect.maxX, y: rect.minY },
    { x: rect.maxX, y: rect.maxY },
    { x: rect.minX, y: rect.maxY },
  ];
}

function clipPolyPath(g, pts) {
  g.beginPath();
  g.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y);
  g.closePath();
  g.clip();
}

// ============================================================================
// Theme-Cohesive Calm Cool-Muted Outer Palette (Recedes Behind Warm Active Hero)
// ============================================================================

function buildOuterPalette(geo, themeId = "nordic") {
  const c = geo.colors;
  const cf = geo.craft;
  // Per-theme cool matte architectural stone anchor (~18-24% quieter/cooler than active warm oak)
  const coolAnchor =
    themeId === "kyoto"
      ? "#bfc5bf"
      : themeId === "loft"
        ? "#b4bac4"
        : themeId === "coastal"
          ? "#c0c8d2"
          : "#c3c8d0";
  const coolMid = shadeHex(coolAnchor, -0.07);
  const coolDeep = shadeHex(coolAnchor, -0.17);
  const calm = (hex, desat = 0.62, pull = 0.56) => mixHex(desaturateHex(hex, desat), coolAnchor, pull);

  const stoneA = mixHex(desaturateHex(c.wallShade, 0.70), coolAnchor, 0.78);
  const stoneB = shadeHex(stoneA, -0.022);

  return {
    stoneA,
    stoneB,
    stoneLine: hexAlpha(shadeHex(coolAnchor, -0.28), 0.20),
    corridorBase: shadeHex(stoneA, 0.032),
    corridorAlt: shadeHex(stoneA, 0.016),
    corridorGrout: hexAlpha(shadeHex(coolAnchor, -0.26), 0.15),
    carpetA: mixHex(desaturateHex(cf.rugBase, 0.72), coolMid, 0.68),
    carpetB: mixHex(desaturateHex(cf.meetFloor, 0.72), shadeHex(coolAnchor, -0.04), 0.70),
    carpetBorder: hexAlpha(shadeHex(coolAnchor, -0.30), 0.22),
    brass: mixHex(desaturateHex(cf.brassTrim, 0.55), coolMid, 0.45),
    deskTop: calm(c.deskHighlight, 0.68, 0.52),
    deskSideL: calm(c.deskTop, 0.68, 0.58),
    deskSideR: mixHex(desaturateHex(c.deskEdge, 0.68), coolDeep, 0.62),
    deskMat: mixHex(desaturateHex(cf.deskMat, 0.70), coolDeep, 0.64),
    woodTop: calm(c.tableWoodHi, 0.66, 0.54),
    woodL: mixHex(desaturateHex(cf.barFront, 0.68), coolMid, 0.62),
    woodR: mixHex(desaturateHex(cf.barFrontShade, 0.70), coolDeep, 0.66),
    sofaTop: mixHex(desaturateHex(cf.sofaMain, 0.68), coolMid, 0.58),
    sofaL: mixHex(desaturateHex(cf.sofaShade, 0.68), coolDeep, 0.60),
    sofaR: mixHex(desaturateHex(cf.sofaDeep, 0.70), shadeHex(coolDeep, -0.08), 0.62),
    cushionSoft: mixHex(desaturateHex(cf.pillows[0], 0.65), coolAnchor, 0.55),
    chairTop: mixHex("#d6dadf", coolAnchor, 0.48),
    chairShade: mixHex("#bfc5cd", coolMid, 0.54),
    // Soft muted cool-stone architectural columns (never bright glaring white!)
    colTop: shadeHex(stoneA, 0.05),
    colL: shadeHex(stoneA, 0.015),
    colR: shadeHex(stoneA, -0.065),
    wallPlaster: shadeHex(stoneA, 0.025),
    wallShade: shadeHex(stoneA, -0.045),
    // Tonal cool-slate monitors (never stark black/navy rectangles!)
    monitorTop: "#bfc6cf",
    monitorSideL: "#8e98a6",
    monitorSideR: "#a3acb8",
    monitorScreen: "#7f8a9a",
    // Ultra-soft muted cool grey-taupe ink & mullions so outer rooms recede cleanly
    mullion: "rgba(92, 102, 116, 0.24)",
    glassFill: "rgba(226, 232, 240, 0.16)",
    inkSoft: "rgba(68, 76, 90, 0.22)",
    inkHair: "rgba(74, 82, 96, 0.13)",
    // Quiet desaturated sage indoor outer plants
    foliageA: "#819186",
    foliageB: "#93a398",
    foliageC: "#6f7f74",
    planterTop: shadeHex(stoneA, 0.03),
    planterL: shadeHex(stoneA, -0.04),
    planterR: shadeHex(stoneA, -0.10),
    // Crisp exterior sky-terrace deck & lush outdoor planter accents (north_edge / nw_corner)
    deckA: mixHex(cf.planks[2], "#c5b69e", 0.32),
    deckB: mixHex(cf.planks[3], "#b9a990", 0.32),
    deckSeam: hexAlpha(cf.plankLine, 0.42),
    coping: mixHex(c.wallPlaster, c.plinthTop, 0.40),
    copingEdge: mixHex(c.plinthFront, c.plinthDeep, 0.35),
    terracePlanterTop: mixHex(c.wallPlaster, c.plinthTop, 0.24),
    terracePlanterL: mixHex(c.wallShade, c.plinthFront, 0.24),
    terracePlanterR: mixHex(c.plinthFront, c.plinthDeep, 0.24),
    terraceInk: hexAlpha(c.ink, 0.22),
    extRailMullion: hexAlpha(shadeHex(c.glassMullion, 0.16), 0.56),
    terraceFoliageA: "#587d5c",
    terraceFoliageB: "#6e9471",
    terraceFoliageC: "#45684a",
  };
}

// ============================================================================
// One-Time Topological Isometric Sorter for Baked Outer Decor
// ============================================================================

function topoSortItems(items) {
  const n = items.length;
  if (n <= 1) return items;
  items.sort((a, b) => (a.x0 + a.x1 + a.y0 + a.y1) - (b.x0 + b.x1 + b.y0 + b.y1));

  const adj = Array.from({ length: n }, () => []);
  const eps = 0.02;
  for (let i = 0; i < n; i++) {
    const a = items[i];
    for (let j = i + 1; j < n; j++) {
      const b = items[j];
      const aBehindX = a.x1 <= b.x0 + eps;
      const bBehindX = b.x1 <= a.x0 + eps;
      const aBehindY = a.y1 <= b.y0 + eps;
      const bBehindY = b.y1 <= a.y0 + eps;
      if ((aBehindX || aBehindY) && !bBehindX && !bBehindY) {
        adj[j].push(i);
      } else if ((bBehindX || bBehindY) && !aBehindX && !aBehindY) {
        adj[i].push(j);
      }
    }
  }

  const state = new Uint8Array(n);
  const out = [];
  function visit(u) {
    if (state[u] === 2) return;
    state[u] = 1;
    const deps = adj[u];
    for (let k = 0; k < deps.length; k++) {
      const v = deps[k];
      if (state[v] === 0) visit(v);
    }
    state[u] = 2;
    out.push(items[u]);
  }
  for (let i = 0; i < n; i++) {
    if (state[i] === 0) visit(i);
  }
  return out;
}

// ============================================================================
// Architectural Outer Floor & Flush Active Perimeter Seam
// ============================================================================

function paintOuterFloorplate(g, placement, geo, pal, neMaxX, annexMaxY, tileRect) {
  const floorClip = getInteriorFloorClipPoly(placement, OUTER_RENDER_RECT);
  g.save();
  clipPolyPath(g, floorClip);

  // 1. Calm matte cool-stone large-format architectural slab flooring (quiet contrast vs warm active oak!)
  g.fillStyle = pal.stoneA;
  g.fillRect(tileRect.minX - 4, tileRect.minY - 4, tileRect.width + 8, tileRect.height + 8);

  const slabStep = 2.4;
  const minIy = placement.northExterior ? 0 : -30;
  const maxIy = 36;
  const minIx = placement.westExterior ? 0 : -26;
  const maxIx = 43;

  let yi = 0;
  for (let y = Math.floor(minIy / slabStep) * slabStep; y < maxIy; y += slabStep, yi++) {
    const yn = y + slabStep;
    const rowMinY = (minIx + y) * (TILE_H * 0.5);
    const rowMaxY = (maxIx + yn) * (TILE_H * 0.5);
    if (rowMaxY < tileRect.minY - 24 || rowMinY > tileRect.maxY + 24) continue;

    let xi = 0;
    for (let x = Math.floor(minIx / slabStep) * slabStep; x < maxIx; x += slabStep, xi++) {
      const xn = x + slabStep;
      if (!isoBoxIntersectsRect(x, y, xn, yn, 0, tileRect, 14)) continue;
      // Skip painting slabs deep under the active studio interior (painted cleanly afterwards)
      if (x >= 0.4 && xn <= ISO_COLS - 0.4 && y >= 0.4 && yn <= ISO_ROWS - 0.4) continue;
      if (((xi + yi) & 1) === 1) {
        drawPolyOn(
          g,
          [isoToWorld(x, y), isoToWorld(xn, y), isoToWorld(xn, yn), isoToWorld(x, yn)],
          pal.stoneB,
        );
      }
    }
  }

  // Whisper-soft architectural stone micro-joint grid
  g.strokeStyle = pal.stoneLine;
  g.lineWidth = 0.52;
  g.beginPath();
  for (let x = Math.ceil(minIx / slabStep) * slabStep; x <= maxIx; x += slabStep) {
    if (!isoBoxIntersectsRect(x, minIy, x, maxIy, 0, tileRect, 16)) continue;
    const a = isoToWorld(x, minIy), b = isoToWorld(x, maxIy);
    g.moveTo(a.x, a.y); g.lineTo(b.x, b.y);
  }
  for (let y = Math.ceil(minIy / slabStep) * slabStep; y <= maxIy; y += slabStep) {
    if (!isoBoxIntersectsRect(minIx, y, maxIx, y, 0, tileRect, 16)) continue;
    const a = isoToWorld(minIx, y), b = isoToWorld(maxIx, y);
    g.moveTo(a.x, a.y); g.lineTo(b.x, b.y);
  }
  g.stroke();

  // 2. Serene uncluttered breathing gallery walkways wrapping all indoor sides (~2.8 iso tiles wide)
  const paintCorridorStrip = (x0, y0, x1, y1, horizontal) => {
    if (x1 <= x0 || y1 <= y0) return;
    if (!isoBoxIntersectsRect(x0, y0, x1, y1, 0, tileRect, 20)) return;
    const poly = [isoToWorld(x0, y0), isoToWorld(x1, y0), isoToWorld(x1, y1), isoToWorld(x0, y1)];
    drawPolyOn(g, poly, pal.corridorBase);

    const step = 2.0;
    g.strokeStyle = pal.corridorGrout;
    g.lineWidth = 0.50;
    g.beginPath();
    if (horizontal) {
      for (let x = Math.ceil(x0 / step) * step; x < x1 - 0.04; x += step) {
        const a = isoToWorld(x, y0), b = isoToWorld(x, y1);
        g.moveTo(a.x, a.y); g.lineTo(b.x, b.y);
      }
      const b0 = isoToWorld(x0, y0), b1 = isoToWorld(x1, y0);
      const b2 = isoToWorld(x0, y1), b3 = isoToWorld(x1, y1);
      g.moveTo(b0.x, b0.y); g.lineTo(b1.x, b1.y);
      g.moveTo(b2.x, b2.y); g.lineTo(b3.x, b3.y);
    } else {
      for (let y = Math.ceil(y0 / step) * step; y < y1 - 0.04; y += step) {
        const a = isoToWorld(x0, y), b = isoToWorld(x1, y);
        g.moveTo(a.x, a.y); g.lineTo(b.x, b.y);
      }
      const b0 = isoToWorld(x0, y0), b1 = isoToWorld(x0, y1);
      const b2 = isoToWorld(x1, y0), b3 = isoToWorld(x1, y1);
      g.moveTo(b0.x, b0.y); g.lineTo(b1.x, b1.y);
      g.moveTo(b2.x, b2.y); g.lineTo(b3.x, b3.y);
    }
    g.stroke();
  };

  // South breathing gallery (all modes)
  paintCorridorStrip(placement.westExterior ? 0 : -25, ISO_ROWS, 42, ISO_ROWS + 2.8, true);
  // East breathing gallery past annex (all modes)
  paintCorridorStrip(neMaxX, 0, neMaxX + 2.8, 36, false);
  // North breathing gallery (only when north is interior)
  if (!placement.northExterior) {
    paintCorridorStrip(placement.westExterior ? 0 : -25, -2.9, 42, 0, true);
    paintCorridorStrip(placement.westExterior ? 0 : -25, -11.4, 42, -9.4, true);
  }
  // West breathing gallery (only when west is interior)
  if (!placement.westExterior) {
    paintCorridorStrip(-2.9, placement.northExterior ? 0 : -28, 0, 35, false);
  }
  // Secondary South cross-aisle for long depth rhythm
  paintCorridorStrip(placement.westExterior ? 0 : -25, ISO_ROWS + 9.6, 42, ISO_ROWS + 11.4, true);

  // 3. Soft skylight daylight hint patches along back corridors (when north is interior)
  if (!placement.northExterior) {
    const skyPools = [
      [-1.45, 4.2], [5.0, -1.45], [14.0, -1.45], [24.0, -1.45],
    ];
    for (const [sx, sy] of skyPools) {
      if (placement.westExterior && sx < 0) continue;
      if (!isoBoxIntersectsRect(sx - 1.1, sy - 0.9, sx + 1.1, sy + 0.9, 0, tileRect, 12)) continue;
      drawPolyOn(
        g,
        [isoToWorld(sx - 1.0, sy - 0.65), isoToWorld(sx + 1.0, sy - 0.65), isoToWorld(sx + 1.0, sy + 0.65), isoToWorld(sx - 1.0, sy + 0.65)],
        "rgba(255, 253, 248, 0.085)",
      );
    }
  }

  g.restore();
}

// Soft outer contact-AO drop-strip painted strictly BEFORE active studio floor (inner half cleanly masked!)
function paintActiveOuterAOStrip25D(g, floorOutline) {
  if (!floorOutline || floorOutline.length < 4) return;
  g.save();
  g.beginPath();
  g.moveTo(floorOutline[0].x, floorOutline[0].y);
  for (let i = 1; i < floorOutline.length; i++) g.lineTo(floorOutline[i].x, floorOutline[i].y);
  g.closePath();
  g.lineJoin = "round";
  g.strokeStyle = "rgba(20, 26, 38, 0.045)";
  g.lineWidth = 22;
  g.stroke();
  g.strokeStyle = "rgba(20, 26, 38, 0.080)";
  g.lineWidth = 11.5;
  g.stroke();
  g.strokeStyle = "rgba(18, 24, 36, 0.135)";
  g.lineWidth = 5.2;
  g.stroke();
  g.restore();
}

// Crisp architectural threshold frame (dark-bronze shadow reveal + brushed-brass inlay) locking the eye onto the active studio
export function paintActiveFlushPerimeter25D(g, floorOutline, geo, wallStyle) {
  if (!floorOutline || floorOutline.length < 4) return;
  const c = geo.colors;
  const cf = geo.craft;

  // 1. Refined dark-bronze / deep-walnut architectural shadow-line reveal right along the active studio seam
  drawPolyOn(g, floorOutline, null, hexAlpha(shadeHex(c.ink, 0.04), 0.56), 3.1);
  // 2. Crisp warm brushed-brass studio threshold inlay
  drawPolyOn(g, floorOutline, null, hexAlpha(cf.brassTrim, 0.94), 1.55);

  // 3. Subtle warm sunlit rim along the open SW / SE / annex front seams so the warm studio lifts cleanly
  const brAnnex = geo.bedroom?.isAnnex ? geo.bedroom : null;
  const pSW = isoToWorld(0, ISO_ROWS);
  const pSE = isoToWorld(ISO_COLS, ISO_ROWS);
  g.strokeStyle = "rgba(255, 250, 236, 0.44)";
  g.lineWidth = 0.85;
  g.beginPath();
  g.moveTo(pSW.x, pSW.y - 1.1);
  g.lineTo(pSE.x, pSE.y - 1.1);
  if (brAnnex) {
    const pN = isoToWorld(ISO_COLS, brAnnex.ay1);
    const pAE = isoToWorld(brAnnex.ax1, brAnnex.ay1);
    g.lineTo(pN.x, pN.y - 1.1);
    g.lineTo(pAE.x, pAE.y - 1.1);
  }
  g.stroke();

  // 4. Crisp brushed-brass corner threshold pins on open interior corners
  const pins = brAnnex
    ? [pSW, pSE, isoToWorld(ISO_COLS, brAnnex.ay1), isoToWorld(brAnnex.ax1, brAnnex.ay1)]
    : [pSW, pSE, isoToWorld(ISO_COLS, 0)];

  g.fillStyle = cf.brassTrim;
  g.strokeStyle = hexAlpha(c.ink, 0.42);
  g.lineWidth = 0.7;
  for (const p of pins) {
    g.beginPath();
    g.arc(p.x, p.y, 2.2, 0, Math.PI * 2);
    g.fill();
    g.stroke();
  }

  // Soft interior doorway transition highlight on north interior threshold
  if (!wallStyle.north || wallStyle.north === "interior_partition") {
    const nA = isoToWorld(8.2, 0), nB = isoToWorld(10.0, 0);
    g.strokeStyle = hexAlpha(cf.brassTrim, 0.92);
    g.lineWidth = 2.2;
    g.beginPath(); g.moveTo(nA.x, nA.y); g.lineTo(nB.x, nB.y); g.stroke();
  }
}

// ============================================================================
// Exterior Cantilevered Sky-Terrace & Extended Curtain Wall Frames
// ============================================================================

function paintExteriorSkyTerrace(g, placement, geo, pal, tileRect) {
  const deckW = 2.35;
  const railH = 0.84;
  const slabH = 0.42;

  // Helper to paint one terrace run (north along iy ∈ [-deckW, 0] or west along ix ∈ [-deckW, 0])
  const paintNorthTerrace = (xStart, xEnd) => {
    const yOut = -deckW;
    const yIn = 0;
    if (!isoBoxIntersectsRect(xStart, yOut, xEnd, yIn, railH, tileRect, 24)) return;

    // Concrete deck underside thickness along outer lip
    drawPolyOn(
      g,
      [isoToWorld(xStart, yOut, 0), isoToWorld(xEnd, yOut, 0), isoToWorld(xEnd, yOut, -slabH), isoToWorld(xStart, yOut, -slabH)],
      pal.copingEdge,
      pal.terraceInk,
      0.7,
    );
    // Coping rim + weathered cedar terrace deck
    drawPolyOn(
      g,
      [isoToWorld(xStart, yOut, 0), isoToWorld(xEnd, yOut, 0), isoToWorld(xEnd, yIn, 0), isoToWorld(xStart, yIn, 0)],
      pal.coping,
      pal.terraceInk,
      0.7,
    );
    drawPolyOn(
      g,
      [isoToWorld(xStart, yOut + 0.28, 0.005), isoToWorld(xEnd, yOut + 0.28, 0.005), isoToWorld(xEnd, yIn - 0.14, 0.005), isoToWorld(xStart, yIn - 0.14, 0.005)],
      pal.deckA,
    );
    // Deck plank seams
    g.strokeStyle = pal.deckSeam;
    g.lineWidth = 0.55;
    g.beginPath();
    for (let y = yOut + 0.56; y < yIn - 0.2; y += 0.30) {
      const a = isoToWorld(xStart, y, 0.008), b = isoToWorld(xEnd, y, 0.008);
      g.moveTo(a.x, a.y); g.lineTo(b.x, b.y);
    }
    g.stroke();

    // Built-in architectural planter troughs along outer terrace parapet
    for (let px = Math.ceil(xStart / 5.5) * 5.5 + 0.8; px < xEnd - 2.0; px += 5.5) {
      if (!isoBoxIntersectsRect(px, yOut + 0.2, px + 2.0, yOut + 0.9, 1.0, tileRect, 20)) continue;
      drawIsoBoxOn(g, px, yOut + 0.22, 0.01, 1.95, 0.55, 0.44, pal.terracePlanterTop, pal.terracePlanterL, pal.terracePlanterR, pal.terraceInk, 0.65);
      drawPolyOn(
        g,
        [isoToWorld(px + 0.08, yOut + 0.28, 0.455), isoToWorld(px + 1.87, yOut + 0.28, 0.455), isoToWorld(px + 1.87, yOut + 0.71, 0.455), isoToWorld(px + 0.08, yOut + 0.71, 0.455)],
        "#4c3e32",
      );
      // Lush low ornamental bushes & architectural grass tufts
      for (let gi = 0; gi < 4; gi++) {
        const gp = isoToWorld(px + 0.32 + gi * 0.44, yOut + 0.50, 0.48);
        g.fillStyle = gi % 2 === 0 ? pal.terraceFoliageC : pal.terraceFoliageA;
        g.beginPath(); g.ellipse(gp.x, gp.y - 4, 8.5, 5.2, 0, 0, Math.PI * 2); g.fill();
        g.fillStyle = pal.terraceFoliageB;
        g.beginPath(); g.ellipse(gp.x + 1.5, gp.y - 7.5, 5.5, 3.6, 0, 0, Math.PI * 2); g.fill();
      }
    }

    // Translucent glass safety balustrade + brushed graphite posts & top handrail
    const r0 = isoToWorld(xStart, yOut + 0.08, 0.04);
    const r1 = isoToWorld(xEnd, yOut + 0.08, 0.04);
    const r2 = isoToWorld(xEnd, yOut + 0.08, railH);
    const r3 = isoToWorld(xStart, yOut + 0.08, railH);
    drawPolyOn(g, [r0, r1, r2, r3], "rgba(218, 236, 250, 0.20)");
    g.strokeStyle = pal.extRailMullion;
    g.lineWidth = 1.45;
    g.beginPath(); g.moveTo(r3.x, r3.y); g.lineTo(r2.x, r2.y); g.stroke();
    g.lineWidth = 1.05;
    g.beginPath();
    for (let x = Math.ceil(xStart / 2.6) * 2.6; x <= xEnd; x += 2.6) {
      const a = isoToWorld(x, yOut + 0.08, 0.02), b = isoToWorld(x, yOut + 0.08, railH);
      g.moveTo(a.x, a.y); g.lineTo(b.x, b.y);
    }
    g.stroke();
  };

  const paintWestTerrace = (yStart, yEnd) => {
    const xOut = -deckW;
    const xIn = 0;
    if (!isoBoxIntersectsRect(xOut, yStart, xIn, yEnd, railH, tileRect, 24)) return;

    drawPolyOn(
      g,
      [isoToWorld(xOut, yStart, 0), isoToWorld(xOut, yEnd, 0), isoToWorld(xOut, yEnd, -slabH), isoToWorld(xOut, yStart, -slabH)],
      pal.copingEdge,
      pal.terraceInk,
      0.7,
    );
    drawPolyOn(
      g,
      [isoToWorld(xOut, yStart, 0), isoToWorld(xIn, yStart, 0), isoToWorld(xIn, yEnd, 0), isoToWorld(xOut, yEnd, 0)],
      pal.coping,
      pal.terraceInk,
      0.7,
    );
    drawPolyOn(
      g,
      [isoToWorld(xOut + 0.28, yStart, 0.005), isoToWorld(xIn - 0.14, yStart, 0.005), isoToWorld(xIn - 0.14, yEnd, 0.005), isoToWorld(xOut + 0.28, yEnd, 0.005)],
      pal.deckB,
    );
    g.strokeStyle = pal.deckSeam;
    g.lineWidth = 0.55;
    g.beginPath();
    for (let x = xOut + 0.56; x < xIn - 0.2; x += 0.30) {
      const a = isoToWorld(x, yStart, 0.008), b = isoToWorld(x, yEnd, 0.008);
      g.moveTo(a.x, a.y); g.lineTo(b.x, b.y);
    }
    g.stroke();

    for (let py = Math.ceil(yStart / 5.2) * 5.2 + 0.8; py < yEnd - 2.0; py += 5.2) {
      if (!isoBoxIntersectsRect(xOut + 0.2, py, xOut + 0.9, py + 2.0, 1.0, tileRect, 20)) continue;
      drawIsoBoxOn(g, xOut + 0.22, py, 0.01, 0.55, 1.95, 0.44, pal.terracePlanterTop, pal.terracePlanterL, pal.terracePlanterR, pal.terraceInk, 0.65);
      for (let gi = 0; gi < 4; gi++) {
        const gp = isoToWorld(xOut + 0.50, py + 0.32 + gi * 0.44, 0.48);
        g.fillStyle = gi % 2 === 0 ? pal.terraceFoliageC : pal.terraceFoliageA;
        g.beginPath(); g.ellipse(gp.x, gp.y - 4, 8.2, 5.0, 0, 0, Math.PI * 2); g.fill();
        g.fillStyle = pal.terraceFoliageB;
        g.beginPath(); g.ellipse(gp.x - 1.5, gp.y - 7.2, 5.2, 3.4, 0, 0, Math.PI * 2); g.fill();
      }
    }

    const r0 = isoToWorld(xOut + 0.08, yStart, 0.04);
    const r1 = isoToWorld(xOut + 0.08, yEnd, 0.04);
    const r2 = isoToWorld(xOut + 0.08, yEnd, railH);
    const r3 = isoToWorld(xOut + 0.08, yStart, railH);
    drawPolyOn(g, [r0, r1, r2, r3], "rgba(218, 236, 250, 0.18)");
    g.strokeStyle = pal.extRailMullion;
    g.lineWidth = 1.45;
    g.beginPath(); g.moveTo(r3.x, r3.y); g.lineTo(r2.x, r2.y); g.stroke();
    g.lineWidth = 1.05;
    g.beginPath();
    for (let y = Math.ceil(yStart / 2.6) * 2.6; y <= yEnd; y += 2.6) {
      const a = isoToWorld(xOut + 0.08, y, 0.02), b = isoToWorld(xOut + 0.08, y, railH);
      g.moveTo(a.x, a.y); g.lineTo(b.x, b.y);
    }
    g.stroke();
  };

  if (placement.northExterior && placement.westExterior) {
    // Wraparound NW corner sky-terrace (start west rail at -deckW so glass rail wraps the corner seamlessly)
    paintNorthTerrace(-deckW, 38);
    paintWestTerrace(-deckW, 26);
  } else if (placement.northExterior) {
    paintNorthTerrace(-24, 38);
  }
}

// Extended exterior glass curtain wall segments continuing seamlessly past the active studio
function paintExtendedExteriorCurtainWalls(g, placement, geo, neMaxX, tileRect) {
  const c = geo.colors;
  const thick = 0.24;
  const mullionCol = shadeHex(c.glassMullion, 0.08);
  const baySpan = 4.6;
  const pierW = 0.72;

  const paintExtSpan = (isNW, aStart, aEnd) => {
    if (aEnd <= aStart + 0.05) return;
    if (isNW) {
      if (!isoBoxIntersectsRect(-thick, aStart, 0.1, aEnd, WALL_H, tileRect, 24)) return;
    } else {
      if (!isoBoxIntersectsRect(aStart, -thick, aEnd, 0.1, WALL_H, tileRect, 24)) return;
    }

    const p0 = isNW ? isoToWorld(0, aStart, 0) : isoToWorld(aStart, 0, 0);
    const p1 = isNW ? isoToWorld(0, aEnd, 0) : isoToWorld(aEnd, 0, 0);
    const p2 = isNW ? isoToWorld(0, aEnd, WALL_H) : isoToWorld(aEnd, 0, WALL_H);
    const p3 = isNW ? isoToWorld(0, aStart, WALL_H) : isoToWorld(aStart, 0, WALL_H);

    // Top parapet thickness cap
    if (isNW) {
      drawPolyOn(
        g,
        [isoToWorld(-thick, aStart, WALL_H), isoToWorld(0, aStart, WALL_H), isoToWorld(0, aEnd, WALL_H), isoToWorld(-thick, aEnd, WALL_H)],
        c.wallPlaster,
        shadeHex(c.plinthFront, -0.08),
        0.7,
      );
    } else {
      drawPolyOn(
        g,
        [isoToWorld(aStart, -thick, WALL_H), isoToWorld(aEnd, -thick, WALL_H), isoToWorld(aEnd, 0, WALL_H), isoToWorld(aStart, 0, WALL_H)],
        c.wallPlaster,
        shadeHex(c.plinthFront, -0.08),
        0.7,
      );
    }

    // Subtle glass sheen strip + low knee wall + oak sill
    drawPolyOn(g, [p0, p1, p2, p3], "rgba(255, 255, 255, 0.035)");
    const kb2 = isNW ? isoToWorld(0, aEnd, 0.42) : isoToWorld(aEnd, 0, 0.42);
    const kb3 = isNW ? isoToWorld(0, aStart, 0.42) : isoToWorld(aStart, 0, 0.42);
    const solidCol = isNW ? c.wallPlaster : c.wallShade;
    drawPolyOn(g, [p0, p1, kb2, kb3], solidCol, hexAlpha(c.ink, 0.16), 0.7);
    g.strokeStyle = shadeHex(c.deskEdge, -0.06);
    g.lineWidth = 1.9;
    g.beginPath(); g.moveTo(kb3.x, kb3.y); g.lineTo(kb2.x, kb2.y); g.stroke();

    // Repeating piers & mullions matching active suite rhythm
    const solidStroke = hexAlpha(c.plinthDeep, 0.50);
    for (let u = Math.floor(aStart / baySpan) * baySpan; u < aEnd; u += baySpan) {
      const pA = Math.max(aStart, u);
      const pB = Math.min(aEnd, u + pierW);
      if (pB > pA + 0.08) {
        const sA = isNW ? isoToWorld(0, pA, 0) : isoToWorld(pA, 0, 0);
        const sB = isNW ? isoToWorld(0, pB, 0) : isoToWorld(pB, 0, 0);
        const sC = isNW ? isoToWorld(0, pB, WALL_H) : isoToWorld(pB, 0, WALL_H);
        const sD = isNW ? isoToWorld(0, pA, WALL_H) : isoToWorld(pA, 0, WALL_H);
        drawPolyOn(g, [sA, sB, sC, sD], solidCol, solidStroke, 0.7);
      }
      const winA = Math.max(aStart, u + pierW);
      const winB = Math.min(aEnd, u + baySpan);
      if (winB > winA + 0.25) {
        const sub = 3;
        for (let mi = 0; mi <= sub; mi++) {
          const pos = lerp(winA, winB, mi / sub);
          const ma = isNW ? isoToWorld(0, pos, 0.42) : isoToWorld(pos, 0, 0.42);
          const mb = isNW ? isoToWorld(0, pos, WALL_H) : isoToWorld(pos, 0, WALL_H);
          g.strokeStyle = hexAlpha(mullionCol, mi === 0 || mi === sub ? 0.80 : 0.62);
          g.lineWidth = mi === 0 || mi === sub ? 1.65 : 1.2;
          g.beginPath(); g.moveTo(ma.x, ma.y); g.lineTo(mb.x, mb.y); g.stroke();
        }
        const trA = isNW ? isoToWorld(0, winA, 3.08) : isoToWorld(winA, 0, 3.08);
        const trB = isNW ? isoToWorld(0, winB, 3.08) : isoToWorld(winB, 0, 3.08);
        g.strokeStyle = hexAlpha(mullionCol, 0.62);
        g.lineWidth = 1.1;
        g.beginPath(); g.moveTo(trA.x, trA.y); g.lineTo(trB.x, trB.y); g.stroke();
      }
    }

    // Header cornice rail
    g.strokeStyle = hexAlpha(mullionCol, 0.84);
    g.lineWidth = 1.9;
    g.beginPath(); g.moveTo(p3.x, p3.y); g.lineTo(p2.x, p2.y); g.stroke();
  };

  if (placement.northExterior) {
    if (!placement.westExterior) {
      paintExtSpan(false, -24, 0);
    }
    paintExtSpan(false, neMaxX, 38);
  }
  if (placement.westExterior) {
    paintExtSpan(true, ISO_ROWS, 26);
  }
}

// ============================================================================
// Interior Frameless Glass-and-Wood Studio Partition (Replaces Exterior Wall on Interior Sides)
// ============================================================================

export function paintInteriorPartitionWall25D(g, isNW, geo, ctxHelpers) {
  const { paintFramedArtOn } = ctxHelpers;
  const c = geo.colors;
  const cf = geo.craft;
  const brAnnex = geo.bedroom?.isAnnex ? geo.bedroom : null;
  const neSpanLen = brAnnex ? brAnnex.ax1 : ISO_COLS;
  const spanLen = isNW ? ISO_ROWS : neSpanLen;
  const h = INT_WALL_H;
  const mullionCol = shadeHex(c.glassMullion, 0.14);
  const solidCol = isNW ? c.wallPlaster : c.wallShade;
  const solidStroke = hexAlpha(c.plinthDeep, 0.50);

  const p0 = isoToWorld(0, 0, 0);
  const p1 = isNW ? isoToWorld(0, ISO_ROWS, 0) : isoToWorld(neSpanLen, 0, 0);
  const p2 = isNW ? isoToWorld(0, ISO_ROWS, h) : isoToWorld(neSpanLen, 0, h);
  const p3 = isoToWorld(0, 0, h);

  // Architectural frosted glazing wash (~24% milk/cool frost) so outer wings read softly recessed behind real studio glass
  drawPolyOn(g, [p0, p1, p2, p3], "rgba(232, 238, 244, 0.24)");

  // Architectural frosted acoustic privacy band (z = 0.88..1.34) with refined thin satin transom hairlines
  const fr0 = isoToWorld(0, 0, 0.88);
  const fr1 = isNW ? isoToWorld(0, ISO_ROWS, 0.88) : isoToWorld(neSpanLen, 0, 0.88);
  const fr2 = isNW ? isoToWorld(0, ISO_ROWS, 1.34) : isoToWorld(neSpanLen, 0, 1.34);
  const fr3 = isoToWorld(0, 0, 1.34);
  drawPolyOn(g, [fr0, fr1, fr2, fr3], "rgba(246, 248, 251, 0.30)");
  g.strokeStyle = "rgba(128, 138, 152, 0.28)";
  g.lineWidth = 0.75;
  g.beginPath();
  g.moveTo(fr0.x, fr0.y); g.lineTo(fr1.x, fr1.y);
  g.moveTo(fr3.x, fr3.y); g.lineTo(fr2.x, fr2.y);
  g.stroke();

  // Delicate diagonal specular glass reflection bands
  for (let k = 0; k < 3; k++) {
    const u = 0.14 + k * 0.28;
    const a = isNW ? isoToWorld(0, u * spanLen, h) : isoToWorld(u * spanLen, 0, h);
    const b = isNW ? isoToWorld(0, (u + 0.036) * spanLen, h) : isoToWorld((u + 0.036) * spanLen, 0, h);
    const cc = isNW ? isoToWorld(0, (u + 0.095) * spanLen, 0.34) : isoToWorld((u + 0.095) * spanLen, 0, 0.34);
    const d = isNW ? isoToWorld(0, (u + 0.059) * spanLen, 0.34) : isoToWorld((u + 0.059) * spanLen, 0, 0.34);
    drawPolyOn(g, [a, b, cc, d], "rgba(255, 255, 255, 0.085)");
  }

  // Low oak architectural base curb (z = 0..0.34)
  const kb2 = isNW ? isoToWorld(0, ISO_ROWS, 0.34) : isoToWorld(neSpanLen, 0, 0.34);
  const kb3 = isoToWorld(0, 0, 0.34);
  drawPolyOn(g, [p0, p1, kb2, kb3], solidCol, hexAlpha(c.ink, 0.16), 0.68);
  g.strokeStyle = shadeHex(c.deskEdge, -0.05);
  g.lineWidth = 1.9;
  g.beginPath(); g.moveTo(kb3.x, kb3.y); g.lineTo(kb2.x, kb2.y); g.stroke();

  // Solid architectural piers (at existing window gaps so framed art, clock & bedroom privacy stay 100% intact!)
  const wins = isNW
    ? geo.westWindows
    : (brAnnex?.annexWindow ? [...geo.northWindows, brAnnex.annexWindow] : geo.northWindows);

  const paintPier = (a0, a1, tintCol = solidCol, wainCol = null) => {
    const sA = isNW ? isoToWorld(0, a0, 0) : isoToWorld(a0, 0, 0);
    const sB = isNW ? isoToWorld(0, a1, 0) : isoToWorld(a1, 0, 0);
    const sC = isNW ? isoToWorld(0, a1, h) : isoToWorld(a1, 0, h);
    const sD = isNW ? isoToWorld(0, a0, h) : isoToWorld(a0, 0, h);
    drawPolyOn(g, [sA, sB, sC, sD], tintCol, solidStroke, 0.72);
    if (wainCol) {
      const wA = isNW ? isoToWorld(0, a0, 0.56) : isoToWorld(a0, 0, 0.56);
      const wB = isNW ? isoToWorld(0, a1, 0.56) : isoToWorld(a1, 0, 0.56);
      drawPolyOn(g, [sA, sB, wB, wA], wainCol, hexAlpha(c.ink, 0.14), 0.6);
    }
    const bA = isNW ? isoToWorld(0, a0, 0.12) : isoToWorld(a0, 0, 0.12);
    const bB = isNW ? isoToWorld(0, a1, 0.12) : isoToWorld(a1, 0, 0.12);
    drawPolyOn(g, [sA, sB, bB, bA], shadeHex(wainCol || tintCol, -0.06));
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
      // Frosted cozy corridor clerestory transom window with sheer curtains for the bedroom wing
      const sillZ = 0.72;
      const ws0 = isoToWorld(w.s0, 0, 0), ws1 = isoToWorld(w.s1, 0, 0);
      const ws2 = isoToWorld(w.s1, 0, sillZ), ws3 = isoToWorld(w.s0, 0, sillZ);
      drawPolyOn(g, [ws0, ws1, ws2, ws3], brAnnex.palette.wallAccent, hexAlpha(c.ink, 0.16), 0.68);
      // Warm frosted glass pane for bedroom privacy
      const fg2 = isoToWorld(w.s1, 0, h - 0.18), fg3 = isoToWorld(w.s0, 0, h - 0.18);
      drawPolyOn(g, [ws3, ws2, fg2, fg3], "rgba(246, 242, 234, 0.56)");
      const cCol = hexAlpha(brAnnex.palette.curtain || "#f4efe6", 0.74);
      const cEdge = hexAlpha(shadeHex(brAnnex.palette.curtain || "#f4efe6", -0.18), 0.70);
      const cSpan = (w.s1 - w.s0) * 0.28;
      for (const side of [-1, 1]) {
        const outX = side === -1 ? w.s0 + 0.02 : w.s1 - 0.02;
        const inTop = side === -1 ? w.s0 + cSpan : w.s1 - cSpan;
        const inTie = side === -1 ? w.s0 + cSpan * 0.45 : w.s1 - cSpan * 0.45;
        const inBot = side === -1 ? w.s0 + cSpan * 0.72 : w.s1 - cSpan * 0.72;
        drawPolyOn(
          g,
          [isoToWorld(outX, 0, h - 0.20), isoToWorld(inTop, 0, h - 0.20), isoToWorld(inTie, 0, 1.48), isoToWorld(inBot, 0, sillZ + 0.04), isoToWorld(outX, 0, sillZ + 0.04)],
          cCol,
          cEdge,
          0.6,
        );
      }
      cursor = w.s1;
      continue;
    }

    // Slim interior architectural mullions
    const mCount = Math.max(1, (w.mullions || 2) + 1);
    for (let mi = 0; mi <= mCount; mi++) {
      const pos = lerp(w.s0, w.s1, mi / mCount);
      const ma = isNW ? isoToWorld(0, pos, 0.34) : isoToWorld(pos, 0, 0.34);
      const mb = isNW ? isoToWorld(0, pos, h) : isoToWorld(pos, 0, h);
      g.strokeStyle = hexAlpha(mullionCol, mi === 0 || mi === mCount ? 0.78 : 0.55);
      g.lineWidth = mi === 0 || mi === mCount ? 1.55 : 1.05;
      g.beginPath(); g.moveTo(ma.x, ma.y); g.lineTo(mb.x, mb.y); g.stroke();
    }
    cursor = w.s1;
  }

  if (cursor < spanLen - 0.05) {
    if (!isNW && brAnnex && cursor >= ISO_COLS - 0.05) {
      paintPier(cursor, spanLen, shadeHex(brAnnex.palette.wallTint, -0.02), brAnnex.palette.wallAccent);
    } else {
      paintPier(cursor, spanLen);
    }
  }

  // Keep studio framed gallery artwork & bedroom pier botanical art on the solid piers
  if (!isNW) {
    if (typeof paintFramedArtOn === "function") {
      for (const art of geo.decor.framedArt) paintFramedArtOn(g, art);
    }
    if (brAnnex) {
      const jBot = isoToWorld(brAnnex.wallW, 0, 0);
      const jTop = isoToWorld(brAnnex.wallW, 0, h);
      g.strokeStyle = hexAlpha(shadeHex(brAnnex.palette.bedWood, -0.08), 0.52);
      g.lineWidth = 1.9;
      g.beginPath(); g.moveTo(jBot.x, jBot.y); g.lineTo(jTop.x, jTop.y); g.stroke();

      // Keep annex north-east botanical mini-frame on the solid bedroom pier
      const pierX0 = (brAnnex.annexWindow ? brAnnex.annexWindow.s1 : ISO_COLS + 2.2) + 0.30;
      const pierX1 = Math.min(brAnnex.ax1 - 0.28, pierX0 + 0.86);
      if (brAnnex.northPierArt && pierX1 - pierX0 >= 0.42) {
        const f0 = isoToWorld(pierX0, 0.01, 1.32);
        const f1 = isoToWorld(pierX1, 0.01, 1.32);
        const f2 = isoToWorld(pierX1, 0.01, 2.06);
        const f3 = isoToWorld(pierX0, 0.01, 2.06);
        drawPolyOn(g, [f0, f1, f2, f3], "#faf7f2", shadeHex(brAnnex.palette.bedWood, -0.10), 1.4);
        const mp = (u, v) => ({
          x: lerp(lerp(f0.x, f1.x, u), lerp(f3.x, f2.x, u), v),
          y: lerp(lerp(f0.y, f1.y, u), lerp(f3.y, f2.y, u), v),
        });
        drawPolyOn(g, [mp(0.14, 0.14), mp(0.86, 0.14), mp(0.86, 0.86), mp(0.14, 0.86)], "#dfe8dc");
        const s0 = mp(0.42, 0.22), s1 = mp(0.58, 0.78);
        g.strokeStyle = "#527358"; g.lineWidth = 1.0;
        g.beginPath(); g.moveTo(s0.x, s0.y); g.lineTo(s1.x, s1.y); g.stroke();
        g.fillStyle = "#6c9172";
        const l1 = mp(0.36, 0.50), l2 = mp(0.64, 0.46), l3 = mp(0.52, 0.72);
        g.beginPath();
        g.ellipse(l1.x, l1.y, 2.5, 1.2, -0.45, 0, Math.PI * 2);
        g.ellipse(l2.x, l2.y, 2.5, 1.2, 0.45, 0, Math.PI * 2);
        g.ellipse(l3.x, l3.y, 2.0, 1.0, 0.1, 0, Math.PI * 2);
        g.fill();
      }
    }
  }

  // Slim warm oak + brushed-brass top architectural header rail (clean interior studio cap)
  g.strokeStyle = shadeHex(c.deskEdge, -0.10);
  g.lineWidth = 2.6;
  g.lineCap = "round";
  g.beginPath(); g.moveTo(p3.x, p3.y); g.lineTo(p2.x, p2.y); g.stroke();
  g.strokeStyle = hexAlpha(cf.brassTrim, 0.62);
  g.lineWidth = 0.85;
  g.beginPath(); g.moveTo(p3.x, p3.y + 1.6); g.lineTo(p2.x, p2.y + 1.6); g.stroke();
}

// ============================================================================
// Procedural Neighboring Office Furniture & Architectural Props (Back & Cutaway Front)
// ============================================================================

function drawOuterDesk(g, x0, y0, w, d, pal, isFront, facingSouth = true) {
  const legH = isFront ? 0.24 : 0.64;
  const topH = isFront ? 0.06 : 0.08;
  const surfZ = legH + topH;
  drawGroundedShadowOn(g, x0, y0, x0 + w, y0 + d, isFront ? 0.42 : 0.52);

  // Tapered muted legs
  g.strokeStyle = pal.woodR;
  g.lineWidth = isFront ? 1.3 : 1.7;
  const inset = 0.09;
  for (const [lx, ly] of [
    [x0 + inset, y0 + inset],
    [x0 + w - inset, y0 + inset],
    [x0 + inset, y0 + d - inset],
    [x0 + w - inset, y0 + d - inset],
  ]) {
    const a = isoToWorld(lx, ly, 0), b = isoToWorld(lx, ly, legH);
    g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
  }

  // Calm matte desktop slab
  drawIsoBoxOn(g, x0, y0, legH, w, d, topH, pal.deskTop, pal.deskSideL, pal.deskSideR, pal.inkSoft, 0.52);

  // Tonal desk mat
  drawPolyOn(
    g,
    [
      isoToWorld(x0 + w * 0.22, y0 + d * 0.30, surfZ + 0.004),
      isoToWorld(x0 + w * 0.78, y0 + d * 0.30, surfZ + 0.004),
      isoToWorld(x0 + w * 0.78, y0 + d * 0.78, surfZ + 0.004),
      isoToWorld(x0 + w * 0.22, y0 + d * 0.78, surfZ + 0.004),
    ],
    pal.deskMat,
  );

  // Soft muted tonal monitor / laptop (NO stark dark rectangles! Strictly <= FRONT_MAX_Z on foreground!)
  const mw = Math.min(0.62, w * 0.44);
  const mx = x0 + (w - mw) * 0.5;
  const my = facingSouth ? y0 + d * 0.22 : y0 + d * 0.72;
  if (isFront) {
    drawIsoBoxOn(g, mx, my, surfZ + 0.005, mw, 0.05, 0.12, pal.monitorTop, pal.monitorSideL, pal.monitorSideR, pal.inkHair, 0.42);
  } else {
    drawIsoBoxOn(g, mx, my, surfZ + 0.10, mw, 0.04, 0.40, pal.monitorTop, pal.monitorSideL, pal.monitorSideR, pal.inkHair, 0.45);
    const s0 = isoToWorld(mx + 0.03, my + 0.044, surfZ + 0.13);
    const s1 = isoToWorld(mx + mw - 0.03, my + 0.044, surfZ + 0.13);
    const s2 = isoToWorld(mx + mw - 0.03, my + 0.044, surfZ + 0.47);
    const s3 = isoToWorld(mx + 0.03, my + 0.044, surfZ + 0.47);
    drawPolyOn(g, [s0, s1, s2, s3], pal.monitorScreen);
  }
}

function drawOuterChair(g, ix, iy, pal, isFront) {
  const seatZ = isFront ? 0.18 : 0.36;
  const backH = isFront ? Math.min(0.20, FRONT_MAX_Z - seatZ - 0.04) : 0.40;
  drawIsoShadowOn(g, ix, iy, 0.20, 0.055);
  drawIsoCylinderOn(g, ix, iy, seatZ, 0.18, 0.05, pal.chairTop, pal.chairShade, shadeHex(pal.chairShade, -0.06), pal.inkHair);
  drawIsoBoxOn(g, ix - 0.13, iy + 0.10, seatZ + 0.04, 0.26, 0.05, backH, pal.chairTop, pal.chairShade, shadeHex(pal.chairShade, -0.08), pal.inkHair, 0.42);
}

function drawOuterSofa(g, x0, y0, w, d, pal, isFront, horizontal = true) {
  const baseZ = 0.04;
  const seatH = isFront ? 0.19 : 0.28;
  const backH = isFront ? 0.38 : 0.64;
  const armH = isFront ? Math.min(backH * 0.78, FRONT_MAX_Z - baseZ) : backH * 0.74;
  drawGroundedShadowOn(g, x0, y0, x0 + w, y0 + d, isFront ? 0.44 : 0.56);
  drawIsoBoxOn(g, x0 + 0.04, y0 + 0.04, baseZ, w - 0.08, d - 0.08, seatH, pal.sofaTop, pal.sofaL, pal.sofaR, pal.inkSoft, 0.50);
  if (horizontal) {
    drawIsoBoxOn(g, x0, y0, baseZ, w, Math.min(0.20, d * 0.28), backH, pal.sofaTop, pal.sofaL, pal.sofaR, pal.inkSoft, 0.52);
    drawIsoBoxOn(g, x0, y0, baseZ, 0.14, d, armH, pal.sofaTop, pal.sofaL, pal.sofaR, pal.inkHair, 0.42);
    drawIsoBoxOn(g, x0 + w - 0.14, y0, baseZ, 0.14, d, armH, pal.sofaTop, pal.sofaL, pal.sofaR, pal.inkHair, 0.42);
    // Quiet tonal cushion matching the calm sofa family (no vivid accent pop!)
    drawIsoBoxOn(g, x0 + 0.26, y0 + 0.18, baseZ + seatH, 0.22, 0.10, isFront ? 0.14 : 0.21, pal.cushionSoft, shadeHex(pal.cushionSoft, -0.07), shadeHex(pal.cushionSoft, -0.14), pal.inkHair, 0.38);
  } else {
    drawIsoBoxOn(g, x0, y0, baseZ, Math.min(0.20, w * 0.28), d, backH, pal.sofaTop, pal.sofaL, pal.sofaR, pal.inkSoft, 0.52);
    drawIsoBoxOn(g, x0, y0, baseZ, w, 0.14, armH, pal.sofaTop, pal.sofaL, pal.sofaR, pal.inkHair, 0.42);
    drawIsoBoxOn(g, x0, y0 + d - 0.14, baseZ, w, 0.14, armH, pal.sofaTop, pal.sofaL, pal.sofaR, pal.inkHair, 0.42);
  }
}

function drawOuterTable(g, x0, y0, w, d, pal, isFront, isConf = false) {
  const legH = isFront ? (isConf ? 0.26 : 0.20) : (isConf ? 0.64 : 0.34);
  const topH = isFront ? 0.06 : 0.07;
  drawGroundedShadowOn(g, x0, y0, x0 + w, y0 + d, isFront ? 0.42 : 0.54);
  g.strokeStyle = pal.woodR;
  g.lineWidth = 1.4;
  for (const [dx, dy] of [[0.14, 0.14], [w - 0.14, 0.14], [0.14, d - 0.14], [w - 0.14, d - 0.14]]) {
    const a = isoToWorld(x0 + dx, y0 + dy, 0), b = isoToWorld(x0 + dx, y0 + dy, legH);
    g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
  }
  const topC = isConf ? pal.deskTop : pal.woodTop;
  const sideL = isConf ? pal.deskSideL : pal.woodL;
  const sideR = isConf ? pal.deskSideR : pal.woodR;
  drawIsoBoxOn(g, x0, y0, legH, w, d, topH, topC, sideL, sideR, pal.inkSoft, 0.50);
}

function drawOuterPlant(g, ix, iy, pal, isFront, scale = 1) {
  drawIsoShadowOn(g, ix, iy, 0.22 * scale, 0.06);
  const potH = isFront ? 0.19 : 0.32 * scale;
  const potR = isFront ? 0.16 : 0.19 * scale;
  drawIsoCylinderOn(g, ix, iy, 0, potR, potH, pal.planterTop, pal.planterL, pal.planterR, pal.inkHair);
  // Keep foliage strictly under FRONT_MAX_Z (0.45 * 36 = 16.2px) when foreground
  const crown = isoToWorld(ix, iy, isFront ? 0.31 : (potH + 0.26 * scale));
  const rx = isFront ? 6.8 : 10.6 * scale;
  const ry = isFront ? 4.1 : 7.4 * scale;
  g.fillStyle = pal.foliageC;
  g.beginPath();
  g.ellipse(crown.x - rx * 0.44, crown.y + 1, rx * 0.70, ry * 0.70, -0.35, 0, Math.PI * 2);
  g.ellipse(crown.x + rx * 0.44, crown.y + 1, rx * 0.70, ry * 0.70, 0.35, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = pal.foliageA;
  g.beginPath();
  g.ellipse(crown.x, crown.y - (isFront ? 1.4 : 4.2 * scale), rx * 0.78, ry * 0.78, 0, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = pal.foliageB;
  g.beginPath();
  g.ellipse(crown.x + 1.1, crown.y - (isFront ? 2.4 : 6.8 * scale), rx * 0.46, ry * 0.46, 0, 0, Math.PI * 2);
  g.fill();
}

function drawOuterColumn(g, ix, iy, pal, isFront) {
  const s = 0.44;
  const h = isFront ? 0.42 : 2.60;
  drawGroundedShadowOn(g, ix, iy, ix + s, iy + s, isFront ? 0.36 : 0.44);
  drawIsoBoxOn(g, ix, iy, 0, s, s, h, pal.colTop, pal.colL, pal.colR, pal.inkHair, 0.50);
  // Subtle recessed stone plinth collar
  drawIsoBoxOn(g, ix - 0.015, iy - 0.015, 0, s + 0.03, s + 0.03, 0.10, pal.colL, pal.colR, shadeHex(pal.colR, -0.05), pal.inkHair, 0.40);
}

function drawOuterCredenzaOrShelf(g, x0, y0, w, d, pal, isFront, tall = false) {
  const h = isFront ? 0.38 : (tall ? 1.48 : 0.68);
  drawGroundedShadowOn(g, x0, y0, x0 + w, y0 + d, isFront ? 0.40 : 0.52);
  drawIsoBoxOn(g, x0, y0, 0, w, d, Math.min(h, 0.54), pal.woodTop, pal.woodL, pal.woodR, pal.inkSoft, 0.50);
  if (!isFront && tall) {
    // Calm muted upper architectural shelves (tonal, no loud colorful book clutter!)
    drawIsoBoxOn(g, x0 + 0.03, y0 + 0.03, 1.00, w - 0.06, d - 0.06, 0.06, pal.deskTop, pal.deskSideL, pal.deskSideR, pal.inkHair, 0.42);
    drawIsoBoxOn(g, x0, y0, h - 0.06, w, d, 0.06, pal.deskTop, pal.deskSideL, pal.deskSideR, pal.inkHair, 0.45);
  }
}

function drawOuterGlassPartition(g, ax, ay, bx, by, pal, isFront) {
  const h = isFront ? 0.38 : 1.85;
  const p0 = isoToWorld(ax, ay, 0);
  const p1 = isoToWorld(bx, by, 0);
  const p2 = isoToWorld(bx, by, h);
  const p3 = isoToWorld(ax, ay, h);
  if (isFront) {
    const m2 = isoToWorld(bx, by, 0.26);
    const m3 = isoToWorld(ax, ay, 0.26);
    drawPolyOn(g, [p0, p1, m2, m3], pal.wallShade, pal.inkHair, 0.50);
    drawPolyOn(g, [m3, m2, p2, p3], "rgba(226, 234, 242, 0.16)");
    g.strokeStyle = pal.mullion;
    g.lineWidth = 0.75;
    g.beginPath(); g.moveTo(p3.x, p3.y); g.lineTo(p2.x, p2.y); g.stroke();
  } else {
    drawPolyOn(g, [p0, p1, p2, p3], pal.glassFill);
    const f0 = isoToWorld(ax, ay, 0.80), f1 = isoToWorld(bx, by, 0.80);
    const f2 = isoToWorld(bx, by, 1.12), f3 = isoToWorld(ax, ay, 1.12);
    drawPolyOn(g, [f0, f1, f2, f3], "rgba(240, 244, 248, 0.18)");
    g.strokeStyle = pal.mullion;
    g.lineWidth = 0.85;
    g.beginPath();
    g.moveTo(p0.x, p0.y); g.lineTo(p1.x, p1.y);
    g.moveTo(p3.x, p3.y); g.lineTo(p2.x, p2.y);
    g.moveTo(p0.x, p0.y); g.lineTo(p3.x, p3.y);
    g.moveTo(p1.x, p1.y); g.lineTo(p2.x, p2.y);
    g.stroke();
  }
}

function drawOuterFloorInlay(g, x0, y0, x1, y1, fill, border) {
  drawPolyOn(
    g,
    [isoToWorld(x0, y0), isoToWorld(x1, y0), isoToWorld(x1, y1), isoToWorld(x0, y1)],
    fill,
    border,
    0.72,
  );
}

// ============================================================================
// Procedural Neighboring Room Generators (Calm, De-cluttered Architectural Blocks)
// ============================================================================

function populateBay(items, inlays, glows, bx, by, bw, bd, archetype, isFront, pal) {
  const pad = 0.42;
  const x0 = bx + pad, y0 = by + pad;
  const x1 = bx + bw - pad, y1 = by + bd - pad;
  const w = x1 - x0, d = y1 - y0;
  if (w < 2.2 || d < 2.0) return;

  const cx = (x0 + x1) * 0.5;
  const cy = (y0 + y1) * 0.5;
  const maxZ = isFront ? FRONT_MAX_Z : 2.1;

  if (!isoBoxIntersectsRect(bx, by, bx + bw, by + bd, maxZ, OUTER_RENDER_RECT, 40)) return;

  const push = (ix0, iy0, ix1, iy1, draw) => {
    items.push({ x0: ix0, y0: iy0, x1: ix1, y1: iy1, zMax: maxZ, draw });
  };

  if (archetype === 0) {
    // Calm Open Workstation Pair (2 spacious tonal desks w/ breathing space — ~50% sparser!)
    inlays.push({ x0, y0, x1, y1, fill: pal.carpetB, border: pal.carpetBorder });
    const dw = Math.min(2.15, w * 0.42);
    const dd = Math.min(0.88, d * 0.24);
    const colXs = [cx - dw - 0.24, cx + 0.24];
    const rowY = cy - dd * 0.5;
    for (const dx of colXs) {
      push(dx, rowY, dx + dw, rowY + dd, (g) => drawOuterDesk(g, dx, rowY, dw, dd, pal, isFront, true));
      push(dx + dw * 0.5 - 0.2, rowY + dd + 0.14, dx + dw * 0.5 + 0.2, rowY + dd + 0.54, (g) => drawOuterChair(g, dx + dw * 0.5, rowY + dd + 0.34, pal, isFront));
    }
    const glW = isoToWorld(cx, cy, isFront ? 0.36 : 0.90);
    glows.push({ x: glW.x, y: glW.y, rx: 52, ry: 28, kind: "warm", strength: 0.11 });
  } else if (archetype === 1) {
    // Calm Open Architectural Conference Bay (NO dark wireframe glass cube competing with active meeting room!)
    inlays.push({ x0, y0, x1, y1, fill: pal.corridorAlt, border: pal.carpetBorder });
    const tw = Math.min(2.65, w * 0.56);
    const td = Math.min(1.22, d * 0.32);
    const tx = cx - tw * 0.5, ty = cy - td * 0.5;
    push(tx, ty, tx + tw, ty + td, (g) => drawOuterTable(g, tx, ty, tw, td, pal, isFront, true));
    for (const ox of [-tw * 0.27, tw * 0.27]) {
      push(cx + ox - 0.2, ty - 0.50, cx + ox + 0.2, ty - 0.12, (g) => drawOuterChair(g, cx + ox, ty - 0.32, pal, isFront));
      push(cx + ox - 0.2, ty + td + 0.12, cx + ox + 0.2, ty + td + 0.50, (g) => drawOuterChair(g, cx + ox, ty + td + 0.32, pal, isFront));
    }
    const glC = isoToWorld(cx, cy, isFront ? 0.34 : 0.90);
    glows.push({ x: glC.x, y: glC.y, rx: 58, ry: 30, kind: "warm", strength: 0.12 });
  } else if (archetype === 2) {
    // Serene Minimal Breakout Lounge (quiet tonal rug, single architectural sofa, low coffee table)
    inlays.push({ x0: x0 + 0.30, y0: y0 + 0.30, x1: x1 - 0.30, y1: y1 - 0.30, fill: pal.carpetA, border: pal.carpetBorder });
    const sw = Math.min(2.45, w * 0.56);
    const sd = 0.86;
    const sx = cx - sw * 0.5;
    const sy = cy - 0.85;
    push(sx, sy, sx + sw, sy + sd, (g) => drawOuterSofa(g, sx, sy, sw, sd, pal, isFront, true));
    const cw = Math.min(1.42, sw * 0.62);
    const cd = 0.68;
    const tx = cx - cw * 0.5, ty = sy + sd + 0.44;
    push(tx, ty, tx + cw, ty + cd, (g) => drawOuterTable(g, tx, ty, cw, cd, pal, isFront, false));
    const glL = isoToWorld(cx, cy, isFront ? 0.32 : 0.82);
    glows.push({ x: glL.x, y: glL.y, rx: 54, ry: 28, kind: "warm", strength: 0.12 });
  } else {
    // Quiet Architectural Gallery / Reading Nook (generous negative space + sleek credenza + sculptural plant)
    inlays.push({ x0: x0 + 0.24, y0: y0 + 0.24, x1: x1 - 0.24, y1: y1 - 0.24, fill: pal.carpetB, border: pal.carpetBorder });
    const cw = Math.min(2.4, w * 0.56);
    push(cx - cw * 0.5, y0 + 0.42, cx + cw * 0.5, y0 + 0.90, (g) => drawOuterCredenzaOrShelf(g, cx - cw * 0.5, y0 + 0.42, cw, 0.48, pal, isFront, false));
    push(x1 - 0.68, y1 - 0.68, x1 - 0.28, y1 - 0.28, (g) => drawOuterPlant(g, x1 - 0.48, y1 - 0.48, pal, isFront, 0.88));
    const glA = isoToWorld(cx, cy, isFront ? 0.32 : 0.85);
    glows.push({ x: glA.x, y: glA.y, rx: 48, ry: 26, kind: "warm", strength: 0.10 });
  }
}

function buildOuterSceneLists(placement, geo, pal, neMaxX, annexMaxY) {
  const backItems = [];
  const backInlays = [];
  const frontItems = [];
  const frontInlays = [];
  const nightGlows = [];
  const v = placement.variants || { north: 0, west: 0, east: 0, south: 0, seNotch: 0 };

  // --------------------------------------------------------------------------
  // A. BACK WINGS (iy < -3.0 when !northExterior; ix < -3.0 when !westExterior)
  //    Wide 2.9-tile clean breathing corridor immediately outside active N/W partitions!
  // --------------------------------------------------------------------------

  if (!placement.northExterior) {
    // Quiet recessed stone columns spaced generously along outer North corridor edge (skip right behind NW apex!)
    for (let cx = placement.westExterior ? 6.5 : -17.5; cx <= 34; cx += 12.0) {
      if (Math.abs(cx) < 3.5) continue;
      if (!isoBoxIntersectsRect(cx, -3.15, cx + 0.44, -2.71, 2.7, OUTER_RENDER_RECT, 20)) continue;
      backItems.push({
        x0: cx, y0: -3.15, x1: cx + 0.44, y1: -2.71, zMax: 2.7,
        draw: (g) => drawOuterColumn(g, cx, -3.15, pal, false),
      });
    }

    // North suite rows behind the 2.9-tile breathing corridor
    const northRows = [
      { y: -9.3, d: 6.1 },
      { y: -17.7, d: 6.0 },
      { y: -26.0, d: 6.0 },
    ];
    const startX = placement.westExterior ? 0.4 : -22.5;
    for (let ri = 0; ri < northRows.length; ri++) {
      const nr = northRows[ri];
      let bi = 0;
      for (let bx = startX; bx < 36; bx += 6.8, bi++) {
        // Leave West breathing corridor clear (ix ∈ [-3.0, 0.2])
        if (!placement.westExterior && bx < 0.2 && bx + 6.5 > -3.0) continue;
        // Leave calm breathing gallery pockets (~1 in 4 bays empty quiet stone!)
        if (((bi + ri + v.north) % 4) === 3) {
          backInlays.push({ x0: bx + 0.5, y0: nr.y + 0.5, x1: bx + 6.0, y1: nr.y + nr.d - 0.5, fill: pal.corridorAlt, border: pal.carpetBorder });
          continue;
        }
        const arch = (v.north + bi + ri * 2) & 3;
        populateBay(backItems, backInlays, nightGlows, bx, nr.y, 6.4, nr.d, arch, false, pal);
      }
    }
  }

  if (!placement.westExterior) {
    // Quiet recessed stone columns spaced generously along outer West corridor edge
    for (let cy = 6.2; cy <= 11.2; cy += 10.5) {
      if (!isoBoxIntersectsRect(-3.15, cy, -2.71, cy + 0.44, 2.7, OUTER_RENDER_RECT, 20)) continue;
      backItems.push({
        x0: -3.15, y0: cy, x1: -2.71, y1: cy + 0.44, zMax: 2.7,
        draw: (g) => drawOuterColumn(g, -3.15, cy, pal, false),
      });
    }
    // West neighboring suites behind the 2.9-tile breathing corridor
    const westCols = [
      { x: -9.6, w: 6.4 },
      { x: -16.4, w: 6.4 },
      { x: -23.2, w: 6.4 },
    ];
    for (let ci = 0; ci < westCols.length; ci++) {
      const wc = westCols[ci];
      for (let ry = 0; ry < 2; ry++) {
        const by = 0.45 + ry * 5.85;
        const arch = (v.west + ci + ry * 2) & 3;
        populateBay(backItems, backInlays, nightGlows, wc.x, by, wc.w, 5.55, arch, false, pal);
      }
    }
  }

  // --------------------------------------------------------------------------
  // B. FOREGROUND WINGS (ALWAYS interior, STRICT cutaway z <= 0.45!)
  //    Clean 2.8-tile breathing gallery hugging South & East; ZERO column stubs!
  // --------------------------------------------------------------------------

  // B1. SE L-Notch Fill (ix ∈ [18.2, 22.3], iy ∈ [6.0, 11.8]) — calm minimal architectural lounge pad
  if (neMaxX > ISO_COLS + 0.5 && annexMaxY > 1) {
    const nx0 = ISO_COLS + 0.45;
    const nx1 = neMaxX - 0.35;
    const ny0 = annexMaxY + 0.55;
    const ny1 = ISO_ROWS - 0.35;
    if (nx1 - nx0 >= 2.2 && ny1 - ny0 >= 2.2) {
      const ncx = (nx0 + nx1) * 0.5;
      const ncy = (ny0 + ny1) * 0.5;
      frontInlays.push({ x0: nx0, y0: ny0, x1: nx1, y1: ny1, fill: pal.carpetA, border: pal.carpetBorder });
      const sw = Math.min(2.05, (nx1 - nx0) * 0.58);
      const sd = 0.78;
      const sx = ncx - sw * 0.5;
      const sy = ncy - 0.72;
      frontItems.push({
        x0: sx, y0: sy, x1: sx + sw, y1: sy + sd, zMax: FRONT_MAX_Z,
        draw: (g) => drawOuterSofa(g, sx, sy, sw, sd, pal, true, true),
      });
      const tw = Math.min(1.18, sw * 0.58);
      const td = 0.58;
      const tx = ncx - tw * 0.5, ty = sy + sd + 0.42;
      frontItems.push({
        x0: tx, y0: ty, x1: tx + tw, y1: ty + td, zMax: FRONT_MAX_Z,
        draw: (g) => drawOuterTable(g, tx, ty, tw, td, pal, true, false),
      });
    }
  }

  // B2. East Foreground Suites behind the 2.8-tile breathing corridor (NO distracting column stubs!)
  const eastCols = [
    { x: neMaxX + 3.0, w: 6.2 },
    { x: neMaxX + 9.6, w: 6.2 },
    { x: neMaxX + 16.2, w: 6.2 },
  ];
  for (let ci = 0; ci < eastCols.length; ci++) {
    const ec = eastCols[ci];
    for (let ri = 0; ri < 4; ri++) {
      const by = 0.45 + ri * 6.0;
      // Leave South breathing corridor clear (iy ∈ [12.0, 14.9])
      if (by < ISO_ROWS + 2.9 && by + 5.7 > ISO_ROWS) continue;
      if (((ci + ri + v.east) % 3) === 2) {
        frontInlays.push({ x0: ec.x + 0.45, y0: by + 0.45, x1: ec.x + ec.w - 0.45, y1: by + 5.2, fill: pal.corridorAlt, border: pal.carpetBorder });
        continue;
      }
      const arch = (v.east + ci + ri * 2) & 3;
      populateBay(frontItems, frontInlays, nightGlows, ec.x, by, ec.w, 5.6, arch, true, pal);
    }
  }

  // B3. South Foreground Suites behind the 2.8-tile breathing corridor (calmer, sparser foreground rhythm!)
  const southRows = [
    { y: ISO_ROWS + 3.0, d: 6.3 },
    { y: ISO_ROWS + 11.6, d: 6.2 },
    { y: ISO_ROWS + 18.2, d: 6.0 },
  ];
  const sStartX = placement.westExterior ? 0.5 : -16.2;
  for (let ri = 0; ri < southRows.length; ri++) {
    const sr = southRows[ri];
    let bi = 0;
    for (let bx = sStartX; bx < neMaxX + 2.4; bx += 6.7, bi++) {
      if (!placement.westExterior && bx < 0.2 && bx + 6.4 > -3.0) continue;
      // Leave ~1 in 3 foreground bays as serene quiet architectural negative space
      if (((bi + ri + v.south) % 3) === 2) {
        frontInlays.push({ x0: bx + 0.48, y0: sr.y + 0.48, x1: bx + 5.9, y1: sr.y + sr.d - 0.48, fill: pal.corridorAlt, border: pal.carpetBorder });
        continue;
      }
      const arch = (v.south + bi + ri * 2) & 3;
      populateBay(frontItems, frontInlays, nightGlows, bx, sr.y, 6.3, sr.d, arch, true, pal);
    }
  }

  // Filter night glows strictly inside OUTER_RENDER_RECT
  const filteredGlows = nightGlows.filter(
    (gl) =>
      gl.x >= OUTER_RENDER_RECT.minX - 60 &&
      gl.x <= OUTER_RENDER_RECT.maxX + 60 &&
      gl.y >= OUTER_RENDER_RECT.minY - 60 &&
      gl.y <= OUTER_RENDER_RECT.maxY + 60,
  );

  return {
    backItems: topoSortItems(backItems),
    backInlays,
    frontItems: topoSortItems(frontItems),
    frontInlays,
    nightGlows: filteredGlows,
  };
}

// ============================================================================
// Tiled Offscreen Cache Builder & Blitter (Each Tile <= 2048px!)
// ============================================================================

function bakeTiledLayer(rect, cols, rows, scale, drawTileFn) {
  const tiles = [];
  const tileW = rect.width / cols;
  const tileH = rect.height / rows;
  const padPx = Math.round(TILE_BLEED * scale);

  for (let ty = 0; ty < rows; ty++) {
    for (let tx = 0; tx < cols; tx++) {
      const ox = rect.minX + tx * tileW;
      const oy = rect.minY + ty * tileH;
      const cw = Math.ceil((tileW + TILE_BLEED * 2) * scale);
      const ch = Math.ceil((tileH + TILE_BLEED * 2) * scale);
      const off = createOffscreenCanvas(cw, ch);
      if (!off) {
        // Release any already-created tiles on partial failure
        for (const t of tiles) releaseOffscreenCanvas(t.canvas);
        return null;
      }
      const { canvas, ctx: g } = off;
      g.setTransform(scale, 0, 0, scale, -(ox - TILE_BLEED) * scale, -(oy - TILE_BLEED) * scale);
      const tileRect = {
        minX: ox - TILE_BLEED,
        maxX: ox + tileW + TILE_BLEED,
        minY: oy - TILE_BLEED,
        maxY: oy + tileH + TILE_BLEED,
        width: tileW + TILE_BLEED * 2,
        height: tileH + TILE_BLEED * 2,
      };
      drawTileFn(g, tileRect);
      tiles.push({
        canvas,
        ox,
        oy,
        w: tileW,
        h: tileH,
        sx: padPx,
        sy: padPx,
        sw: Math.round(tileW * scale),
        sh: Math.round(tileH * scale),
      });
    }
  }
  return tiles;
}

export function blitOuterTiles25D(ctx, tiles, visMinX, visMaxX, visMinY, visMaxY) {
  if (!tiles || !tiles.length) return false;
  for (let i = 0; i < tiles.length; i++) {
    const t = tiles[i];
    if (t.ox + t.w < visMinX - 4 || t.ox > visMaxX + 4 || t.oy + t.h < visMinY - 4 || t.oy > visMaxY + 4) {
      continue;
    }
    ctx.drawImage(t.canvas, t.sx, t.sy, t.sw, t.sh, t.ox, t.oy, t.w, t.h);
  }
  return true;
}

export function releaseOuterCaches25D(caches) {
  if (!caches) return;
  if (Array.isArray(caches.backTiles)) {
    for (const t of caches.backTiles) releaseOffscreenCanvas(t?.canvas);
  }
  if (Array.isArray(caches.frontTiles)) {
    for (const t of caches.frontTiles) releaseOffscreenCanvas(t?.canvas);
  }
}

function paintRadialOuterDimVeil(g, tileRect, clipPoly = null, useSourceAtop = false) {
  g.save();
  if (clipPoly) clipPolyPath(g, clipPoly);
  if (useSourceAtop) g.globalCompositeOperation = "source-atop";
  if (typeof g.createRadialGradient === "function") {
    // Elliptical isometric radial falloff centered on active studio hero (178, 198)
    // Gentle ~16% cool-slate separation near active perimeter -> ~34% toward outer screen edges (baked ONCE offscreen!)
    const cx = OUTER_RENDER_RECT.centerX;
    const cy = OUTER_RENDER_RECT.centerY + 4;
    const sx = 1.36;
    const sy = 0.82;
    g.translate(cx, cy);
    g.scale(sx, sy);
    const grad = g.createRadialGradient(0, 0, 250, 0, 0, 860);
    grad.addColorStop(0.0, "rgba(24, 34, 48, 0.16)");
    grad.addColorStop(0.42, "rgba(22, 32, 46, 0.23)");
    grad.addColorStop(0.76, "rgba(18, 28, 42, 0.30)");
    grad.addColorStop(1.0, "rgba(15, 24, 38, 0.35)");
    g.fillStyle = grad;
    const rx0 = (tileRect.minX - cx) / sx - 8;
    const ry0 = (tileRect.minY - cy) / sy - 8;
    const rw = tileRect.width / sx + 16;
    const rh = tileRect.height / sy + 16;
    g.fillRect(rx0, ry0, rw, rh);
  } else {
    g.fillStyle = "rgba(22, 32, 46, 0.22)";
    g.fillRect(tileRect.minX - 4, tileRect.minY - 4, tileRect.width + 8, tileRect.height + 8);
  }
  g.restore();
}

export function buildOuterCaches25D({
  placement,
  wallStyle,
  geo,
  dpr = 1,
  maxCacheScale = 2,
  paintActiveFloorFn,
  floorOutline,
}) {
  const scaleCap = Number.isFinite(maxCacheScale) && maxCacheScale > 0 ? Math.min(2, maxCacheScale) : 2;
  const effectiveCacheScale = Math.min(scaleCap, Math.max(1.25, dpr || 1));
  const pal = buildOuterPalette(geo, placement?.themeId || "nordic");
  const brAnnex = geo.bedroom?.isAnnex ? geo.bedroom : null;
  const neMaxX = brAnnex ? brAnnex.ax1 : ISO_COLS;
  const annexMaxY = brAnnex ? brAnnex.ay1 : 0;

  const scene = buildOuterSceneLists(placement, geo, pal, neMaxX, annexMaxY);
  const floorClip = getInteriorFloorClipPoly(placement, OUTER_RENDER_RECT);

  // 1. Pre-bake 2×2 Tiled Back Layer (outer terrace + ext curtain walls + continuous stone floor + quiet back wings + radial veil + active hero floor)
  const backTiles = bakeTiledLayer(OUTER_RENDER_RECT, 2, 2, effectiveCacheScale, (g, tileRect) => {
    // Exterior cantilevered sky-terrace (behind curtain walls; sky behind stays transparent!)
    if (placement.northExterior || placement.westExterior) {
      paintExteriorSkyTerrace(g, placement, geo, pal, tileRect);
      paintExtendedExteriorCurtainWalls(g, placement, geo, neMaxX, tileRect);
    }

    // Continuous cool-matte stone interior floorplate across interior half-plane
    paintOuterFloorplate(g, placement, geo, pal, neMaxX, annexMaxY, tileRect);

    // Back & front muted floor inlays / rugs (clipped strictly to interior)
    g.save();
    clipPolyPath(g, floorClip);
    for (let i = 0; i < scene.backInlays.length; i++) {
      const r = scene.backInlays[i];
      if (!isoBoxIntersectsRect(r.x0, r.y0, r.x1, r.y1, 0, tileRect, 12)) continue;
      drawOuterFloorInlay(g, r.x0, r.y0, r.x1, r.y1, r.fill, r.border);
    }
    for (let i = 0; i < scene.frontInlays.length; i++) {
      const r = scene.frontInlays[i];
      if (!isoBoxIntersectsRect(r.x0, r.y0, r.x1, r.y1, 0, tileRect, 12)) continue;
      drawOuterFloorInlay(g, r.x0, r.y0, r.x1, r.y1, r.fill, r.border);
    }
    g.restore();

    // Back-wing depth-sorted furniture & recessed stone architecture (strictly behind active core)
    for (let i = 0; i < scene.backItems.length; i++) {
      const it = scene.backItems[i];
      if (!isoBoxIntersectsRect(it.x0, it.y0, it.x1, it.y1, it.zMax, tileRect, 30)) continue;
      it.draw(g);
    }

    // Baked elliptical radial atmospheric dimming veil across outer indoor regions (strictly clipped to indoor floorplate, ZERO per-frame cost!)
    paintRadialOuterDimVeil(g, tileRect, floorClip, false);

    // Soft outer contact-AO drop-strip immediately hugging outside the active studio outline (inner half cleanly masked below!)
    if (floorOutline) {
      paintActiveOuterAOStrip25D(g, floorOutline);
    }

    // Paint active warm sunlit studio floor cleanly ON TOP at 100% brightness & clarity (no floating plinth!)
    if (typeof paintActiveFloorFn === "function") {
      paintActiveFloorFn(g);
    }
    if (floorOutline) {
      paintActiveFlushPerimeter25D(g, floorOutline, geo, wallStyle);
    }
  });

  // 2. Pre-bake 2×1 Tiled Foreground Cutaway Layer (STRICT z <= 0.45, drawn AFTER active entities)
  const frontTiles = bakeTiledLayer(FRONT_CACHE_RECT, 2, 1, effectiveCacheScale, (g, tileRect) => {
    for (let i = 0; i < scene.frontItems.length; i++) {
      const it = scene.frontItems[i];
      if (!isoBoxIntersectsRect(it.x0, it.y0, it.x1, it.y1, it.zMax, tileRect, 24)) continue;
      it.draw(g);
    }
    // Apply matching radial dimming veil strictly onto foreground outer furniture pixels via `source-atop`
    paintRadialOuterDimVeil(g, tileRect, null, true);
  });

  return {
    backTiles,
    frontTiles,
    nightGlows: scene.nightGlows,
    cacheScale: effectiveCacheScale,
    mode: placement.mode,
    themeId: placement.themeId,
  };
}

// ============================================================================
// Live Full-Bleed Exterior Panorama (Sky, Horizon, Ocean/City/Bamboo & Weather)
// Fills 100% of the exterior half-plane / NW corner with ZERO blank triangles!
// ============================================================================

const EXT_OCEAN_TOP = [118, 198, 242];
const EXT_OCEAN_BOT = [224, 244, 254];
const EXT_TWILIGHT_TOP = [52, 58, 96];
const EXT_TWILIGHT_BOT = [222, 168, 146];
const EXT_SEA_FAR_DAY = [108, 194, 232];
const EXT_SEA_FAR_NIGHT = [28, 60, 108];
const EXT_SEA_NEAR_DAY = [44, 148, 204];
const EXT_SEA_NEAR_NIGHT = [18, 44, 84];
const EXT_WEATHER_STRIDE = 7;

const scratchSkyTop = [0, 0, 0];
const scratchSkyBot = [0, 0, 0];
const scratchSeaFar = [0, 0, 0];
const scratchSeaNear = [0, 0, 0];

function drawPainterlyCloud(ctx, cx, cy, rx, crownCol, bodyCol, bellyCol) {
  const h = rx * 0.24;
  ctx.fillStyle = bellyCol;
  ctx.beginPath();
  ctx.ellipse(cx + 2, cy + h * 0.36, rx * 0.88, h * 0.56, 0, 0, Math.PI * 2);
  ctx.ellipse(cx - rx * 0.36, cy + h * 0.30, rx * 0.44, h * 0.44, 0, 0, Math.PI * 2);
  ctx.ellipse(cx + rx * 0.38, cy + h * 0.30, rx * 0.46, h * 0.44, 0, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = bodyCol;
  ctx.beginPath();
  ctx.ellipse(cx, cy + h * 0.08, rx * 0.86, h * 0.62, 0, 0, Math.PI * 2);
  ctx.ellipse(cx - rx * 0.42, cy + h * 0.12, rx * 0.42, h * 0.48, 0, 0, Math.PI * 2);
  ctx.ellipse(cx + rx * 0.44, cy + h * 0.10, rx * 0.40, h * 0.46, 0, 0, Math.PI * 2);
  ctx.ellipse(cx - rx * 0.16, cy - h * 0.28, rx * 0.36, h * 0.64, 0, 0, Math.PI * 2);
  ctx.ellipse(cx + rx * 0.19, cy - h * 0.22, rx * 0.34, h * 0.58, 0, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = crownCol;
  ctx.beginPath();
  ctx.ellipse(cx - rx * 0.15, cy - h * 0.42, rx * 0.28, h * 0.36, 0, 0, Math.PI * 2);
  ctx.ellipse(cx + rx * 0.18, cy - h * 0.34, rx * 0.24, h * 0.32, 0, 0, Math.PI * 2);
  ctx.fill();
}

export function drawFullBleedExterior25D(ctx, params) {
  const {
    placement,
    geo,
    lit,
    stamps,
    townState,
    simTime,
    reducedMotion,
    lightningFlash,
    extWeatherPool,
    bokehDots,
  } = params;

  const clipPoly = getExteriorClipPoly25D(placement, OUTER_RENDER_RECT, 6);
  if (!clipPoly) return;

  const view = geo.exteriorView || placement.exteriorView || "city";
  const weather = townState.weather;
  const R = OUTER_RENDER_RECT;
  const minX = R.minX - 12;
  const minY = R.minY - 12;
  const spanW = R.width + 24;
  const spanH = (R.maxX * 0.5 + 16) - minY; // Covers down to y = +565

  ctx.save();
  clipPolyPath(ctx, clipPoly);

  // 1. Full-bleed sky gradient strip (ZERO per-frame createLinearGradient!)
  // Natural flat horizontal horizon anchors the sky-to-horizon transition cleanly across all modes & aspect ratios.
  const seaHorizonY = -110;
  const skyGradBotY = view === "ocean" ? (seaHorizonY + 6) : (R.maxX * 0.5 + 16);
  const skyGradH = Math.max(120, skyGradBotY - minY);

  if (view === "ocean") {
    mixRgbInPlace(scratchSkyTop, lit.skyTop, EXT_OCEAN_TOP, 0.35 * (1 - lit.nightFactor));
    mixRgbInPlace(scratchSkyBot, lit.skyBot, EXT_OCEAN_BOT, 0.35 * (1 - lit.nightFactor));
  } else if (view === "twilight_city") {
    mixRgbInPlace(scratchSkyTop, lit.skyTop, EXT_TWILIGHT_TOP, 0.30);
    mixRgbInPlace(scratchSkyBot, lit.skyBot, EXT_TWILIGHT_BOT, 0.22 * (1 - lit.nightFactor));
  } else {
    scratchSkyTop[0] = lit.skyTop[0]; scratchSkyTop[1] = lit.skyTop[1]; scratchSkyTop[2] = lit.skyTop[2];
    scratchSkyBot[0] = lit.skyBot[0]; scratchSkyBot[1] = lit.skyBot[1]; scratchSkyBot[2] = lit.skyBot[2];
  }
  const skyKey = `${Math.round(scratchSkyTop[0])},${Math.round(scratchSkyTop[1])},${Math.round(scratchSkyTop[2])}|${Math.round(scratchSkyBot[0])},${Math.round(scratchSkyBot[1])},${Math.round(scratchSkyBot[2])}`;

  if (stamps?.skyStrip) {
    if (stamps.lastSkyKey !== skyKey) {
      stamps.lastSkyKey = skyKey;
      paintVerticalStrip2(stamps.skyStrip, scratchSkyTop, scratchSkyBot);
    }
    ctx.drawImage(stamps.skyStrip.canvas, minX, minY, spanW, skyGradH);
  } else {
    ctx.fillStyle = rgbStr(scratchSkyBot);
    ctx.fillRect(minX, minY, spanW, skyGradH);
  }

  // Distant thunder lightning flash
  if (weather === "thunder" && lightningFlash > 0.004) {
    ctx.fillStyle = `rgba(222, 236, 255, ${(lightningFlash * 0.86).toFixed(3)})`;
    ctx.fillRect(minX, minY, spanW, spanH);
  }

  // Building parapet edge Y at a given world X (used ONLY for terrace-adjacent foreground trees/stalks, NEVER for distant horizons!)
  const terraceEdgeYAt = (x) => {
    if (placement.westExterior && x < 0) return -x * 0.5 - 52;
    return x * 0.5 - 52;
  };
  const clipBotY = R.maxX * 0.5 + 32; // Below every point of clipPoly (+581)

  // 2. Luminous twinkling night stars across the calm upper sky band
  if (lit.starAlpha > 0.03) {
    const starMaxY = view === "ocean" ? (seaHorizonY - 24) : -140;
    for (let i = 0; i < 48; i++) {
      const u = ((i * 23 + 11) % 96) / 100 + 0.02;
      const sx = minX + u * spanW;
      const sy = lerp(minY + 14, starMaxY, ((i * 37 + 13) % 100) / 100);
      const tw = 0.50 + 0.50 * Math.sin(simTime * 2.1 + i * 1.7);
      const a = (lit.starAlpha * tw * 0.88).toFixed(3);
      ctx.fillStyle = i % 5 === 0
        ? `rgba(255, 238, 198, ${a})`
        : i % 4 === 0
          ? `rgba(202, 228, 255, ${a})`
          : `rgba(238, 246, 255, ${a})`;
      const sz = i % 6 === 0 ? 2.6 : 1.9;
      ctx.fillRect(sx - sz * 0.5, sy - sz * 0.5, sz, sz);
    }
  }

  // 3. Rainbow arc (`rainbow_clear`) anchored calmly above the flat horizon
  if (weather === "rainbow_clear" && stamps?.rainbowArc) {
    const rbAlpha = clamp((1 - lit.nightFactor * 0.76) * 0.76, 0.14, 0.82);
    ctx.save();
    ctx.globalAlpha = rbAlpha;
    ctx.translate(320, seaHorizonY + 24);
    ctx.rotate(0.03);
    ctx.drawImage(stamps.rainbowArc, -250, -165, 500, 250);
    ctx.restore();
  }

  // 4. Layered drifting painterly clouds floating in the upper sky above the horizon
  const isHeavyCloud =
    weather === "cloudy" ||
    weather === "overcast_mist" ||
    weather === "drizzle" ||
    weather === "rain" ||
    weather === "thunder" ||
    weather === "storm_fog";
  const duskWarm = lit.duskFactor * (1 - lit.nightFactor);

  if (isHeavyCloud || weather === "partly_cloudy" || weather === "snow" || lit.sunAlpha > 0.05) {
    const isStorm = weather === "rain" || weather === "thunder";
    const isOutage = weather === "storm_fog";
    const cloudCount = isHeavyCloud ? 10 : weather === "partly_cloudy" || weather === "snow" ? 8 : 7;
    const speed = isStorm ? 0.009 : weather === "breeze" ? 0.012 : 0.0045;
    const baseA = isHeavyCloud ? 0.36 : clamp(0.24 + lit.sunAlpha * 0.85, 0.22, 0.44);
    const bodyCol = isOutage
      ? (lit.nightFactor > 0.5 ? `rgba(74, 72, 102, ${baseA})` : `rgba(182, 178, 206, ${baseA})`)
      : isStorm
        ? (lit.nightFactor > 0.5 ? `rgba(48, 62, 90, ${baseA})` : `rgba(136, 152, 178, ${baseA})`)
        : lit.nightFactor > 0.5
          ? `rgba(76, 98, 134, ${(baseA * 0.62).toFixed(3)})`
          : duskWarm > 0.25
            ? `rgba(248, 212, 194, ${baseA.toFixed(3)})`
            : weather === "sakura_wind"
              ? `rgba(255, 240, 246, ${baseA.toFixed(3)})`
              : `rgba(252, 253, 255, ${baseA.toFixed(3)})`;
    const crownCol = lit.nightFactor > 0.5
      ? `rgba(128, 154, 196, ${(baseA * 0.46).toFixed(3)})`
      : duskWarm > 0.25
        ? `rgba(255, 234, 208, ${(baseA * 0.72).toFixed(3)})`
        : `rgba(255, 255, 255, ${(baseA * 0.76).toFixed(3)})`;
    const bellyCol = lit.nightFactor > 0.5
      ? `rgba(38, 52, 82, ${(baseA * 0.42).toFixed(3)})`
      : `rgba(168, 188, 212, ${(baseA * 0.32).toFixed(3)})`;

    const cloudBotY = view === "ocean" ? (seaHorizonY - 36) : -155;
    for (let ci = 0; ci < cloudCount; ci++) {
      const drift = reducedMotion ? 0 : simTime * speed * (0.85 + (ci % 3) * 0.14);
      const u = ((ci / cloudCount + drift + 0.06) % 1.24) - 0.12;
      const sx = minX + u * spanW;
      const cy = lerp(minY + 38, cloudBotY, ((ci * 37 + 19) % 100) / 100);
      drawPainterlyCloud(ctx, sx, cy, 58 + (ci % 3) * 18, crownCol, bodyCol, bellyCol);
    }
  }

  // 5. Theme-Specific Natural Horizontal Panorama Layers (zero tent-shaped horizons, zero empty upper-right corners!)
  const windFreq = weather === "breeze" ? 1.95 : weather === "thunder" ? 1.80 : weather === "sakura_wind" ? 1.45 : 0.90;

  if (view === "ocean") {
    // Calm flat horizontal ocean horizon at `seaHorizonY` filling the entire exterior down to the building edge!
    mixRgbInPlace(scratchSeaFar, EXT_SEA_FAR_DAY, EXT_SEA_FAR_NIGHT, lit.nightFactor);
    mixRgbInPlace(scratchSeaNear, EXT_SEA_NEAR_DAY, EXT_SEA_NEAR_NIGHT, lit.nightFactor);
    if (duskWarm > 0.05) {
      scratchSeaFar[0] = lerp(scratchSeaFar[0], 176, duskWarm * 0.30);
      scratchSeaFar[1] = lerp(scratchSeaFar[1], 162, duskWarm * 0.22);
      scratchSeaNear[0] = lerp(scratchSeaNear[0], 68, duskWarm * 0.24);
      scratchSeaNear[1] = lerp(scratchSeaNear[1], 108, duskWarm * 0.22);
    }
    const seaKey = `${Math.round(scratchSeaFar[0])},${Math.round(scratchSeaFar[1])},${Math.round(scratchSeaFar[2])}|${Math.round(scratchSeaNear[0])},${Math.round(scratchSeaNear[1])},${Math.round(scratchSeaNear[2])}`;

    // Distant hazy coastal headlands resting flat on `seaHorizonY`
    const farLandCol = rgbStr(mixRgb(duskWarm > 0.25 ? [146, 152, 174] : [152, 186, 202], [32, 46, 74], lit.nightFactor), 0.44);
    ctx.fillStyle = farLandCol;
    for (const [x0, x1, pk] of [[-660, -210, 44], [140, 560, 52], [620, 1080, 40]]) {
      const cx = (x0 + x1) * 0.5;
      ctx.beginPath();
      ctx.moveTo(x0, seaHorizonY + 4);
      ctx.quadraticCurveTo(cx, seaHorizonY - pk, x1, seaHorizonY + 4);
      ctx.closePath();
      ctx.fill();
    }
    const nearLandCol = rgbStr(mixRgb(duskWarm > 0.25 ? [116, 136, 156] : [126, 166, 182], [26, 40, 66], lit.nightFactor), 0.62);
    ctx.fillStyle = nearLandCol;
    for (const [x0, x1, pk] of [[-460, -140, 28], [260, 520, 34], [760, 1040, 26]]) {
      const cx = (x0 + x1) * 0.5;
      ctx.beginPath();
      ctx.moveTo(x0, seaHorizonY + 4);
      ctx.quadraticCurveTo(cx, seaHorizonY - pk, x1, seaHorizonY + 4);
      ctx.closePath();
      ctx.fill();
    }

    // Coastal white lighthouse perched cleanly on the flat right-center headland
    const lhX = 390;
    const lhY = seaHorizonY - 14;
    ctx.fillStyle = lit.nightFactor > 0.5 ? "#9fb2c8" : "#f4f6f8";
    ctx.fillRect(lhX - 2.0, lhY - 13, 4.0, 13);
    ctx.fillStyle = "#c95848";
    ctx.fillRect(lhX - 2.4, lhY - 15.6, 4.8, 2.8);
    if (lit.nightFactor > 0.15 || lit.duskFactor > 0.35) {
      const pulse = reducedMotion ? 0.8 : 0.55 + 0.45 * Math.sin(simTime * 2.2);
      ctx.fillStyle = `rgba(255, 224, 148, ${(0.78 * pulse).toFixed(2)})`;
      ctx.beginPath(); ctx.arc(lhX, lhY - 14.2, 2.8, 0, Math.PI * 2); ctx.fill();
    }

    // Full-bleed flat-horizon ocean sheet from `seaHorizonY` down to `clipBotY`
    const seaH = Math.max(80, clipBotY - seaHorizonY);
    if (stamps?.seaStrip) {
      if (stamps.lastSeaKey !== seaKey) {
        stamps.lastSeaKey = seaKey;
        paintVerticalStrip2(stamps.seaStrip, scratchSeaFar, scratchSeaNear);
      }
      ctx.drawImage(stamps.seaStrip.canvas, minX, seaHorizonY, spanW, seaH);
    } else {
      ctx.fillStyle = rgbStr(scratchSeaNear);
      ctx.fillRect(minX, seaHorizonY, spanW, seaH);
    }

    // Crisp horizontal horizon mist seam
    ctx.strokeStyle = lit.nightFactor > 0.5 ? "rgba(148, 178, 220, 0.24)" : duskWarm > 0.25 ? "rgba(255, 218, 188, 0.44)" : "rgba(244, 250, 255, 0.48)";
    ctx.lineWidth = 2.6;
    ctx.beginPath();
    ctx.moveTo(minX, seaHorizonY);
    ctx.lineTo(minX + spanW, seaHorizonY);
    ctx.stroke();

    // True horizontal shimmering wave glints distributed across the full sea expanse
    const waveRate = reducedMotion ? 0 : simTime * (weather === "breeze" ? 0.014 : 0.007);
    ctx.strokeStyle = lit.nightFactor > 0.5 ? "rgba(208, 228, 255, 0.26)" : duskWarm > 0.25 ? "rgba(255, 228, 198, 0.34)" : "rgba(255, 255, 255, 0.38)";
    ctx.lineWidth = 0.95;
    ctx.beginPath();
    for (let wi = 0; wi < 44; wi++) {
      const u = ((wi * 0.067 + waveRate * (0.65 + (wi % 3) * 0.22)) % 0.96) + 0.02;
      const wx = minX + u * spanW;
      const depthT = ((wi * 29 + 7) % 100) / 100;
      const wy = lerp(seaHorizonY + 14, clipBotY - 36, depthT * depthT * 0.35 + depthT * 0.65);
      const wLen = lerp(14, 34, depthT);
      ctx.moveTo(wx, wy);
      ctx.lineTo(wx + wLen, wy);
    }
    ctx.stroke();

    // Gliding twin-sail sailboats scaled with depth from horizon to foreground terrace
    const boats = [
      { u0: 0.14, y: -62, sc: 0.62, spd: 0.0024 },
      { u0: 0.34, y: -38, sc: 0.72, spd: 0.0030 },
      { u0: 0.58, y: -50, sc: 0.68, spd: 0.0027 },
      { u0: 0.80, y: -22, sc: 0.76, spd: 0.0032 },
      { u0: 0.22, y: 58,  sc: 0.90, spd: 0.0038 },
      { u0: 0.66, y: 92,  sc: 0.96, spd: 0.0040 },
      { u0: 0.86, y: 195, sc: 1.05, spd: 0.0044 },
      { u0: 0.10, y: 185, sc: 1.02, spd: 0.0042 },
    ];
    for (let bi = 0; bi < boats.length; bi++) {
      const bt = boats[bi];
      const drift = reducedMotion ? 0 : simTime * bt.spd;
      const u = ((bt.u0 + drift) % 0.94) + 0.03;
      const bx = minX + u * spanW;
      const bob = reducedMotion ? 0 : Math.sin(simTime * 1.9 + bi * 2.1) * 1.1;
      const by = bt.y + bob;
      const sc = bt.sc;
      // Soft inverted water reflection streaks
      ctx.strokeStyle = lit.nightFactor > 0.5 ? "rgba(186, 212, 244, 0.20)" : "rgba(255, 250, 244, 0.28)";
      ctx.lineWidth = 1.0;
      ctx.beginPath();
      ctx.moveTo(bx - 5.2 * sc, by + 4.4 * sc); ctx.lineTo(bx + 5.2 * sc, by + 4.4 * sc);
      ctx.moveTo(bx - 3.0 * sc, by + 6.8 * sc); ctx.lineTo(bx + 3.0 * sc, by + 6.8 * sc);
      ctx.stroke();
      ctx.fillStyle = lit.nightFactor > 0.5 ? "#cbdcf0" : duskWarm > 0.25 ? "#fff4e6" : "#ffffff";
      ctx.beginPath(); ctx.moveTo(bx + 0.4, by - 1.2 * sc); ctx.lineTo(bx + 0.4, by - 14.5 * sc); ctx.lineTo(bx + 7.5 * sc, by - 1.2 * sc); ctx.closePath(); ctx.fill();
      ctx.fillStyle = lit.nightFactor > 0.5 ? "#9eb8d6" : duskWarm > 0.25 ? "#f0dfcc" : "#e8eff5";
      ctx.beginPath(); ctx.moveTo(bx - 0.6, by - 1.2 * sc); ctx.lineTo(bx - 0.6, by - 10.8 * sc); ctx.lineTo(bx - 5.8 * sc, by - 1.2 * sc); ctx.closePath(); ctx.fill();
      ctx.fillStyle = lit.nightFactor > 0.5 ? "#6c829e" : "#28415c";
      ctx.beginPath(); ctx.moveTo(bx - 8 * sc, by); ctx.lineTo(bx + 8 * sc, by); ctx.lineTo(bx + 5 * sc, by + 3 * sc); ctx.lineTo(bx - 5 * sc, by + 3 * sc); ctx.closePath(); ctx.fill();
    }
  } else if (view === "bamboo") {
    // Calm flat/gently-rolling Kyoto misty mountain ridges spanning the full upper exterior width
    const paintFlatRidge = (col, baseY, amp, freq, phase) => {
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.moveTo(minX, clipBotY);
      for (let s = 0; s <= 28; s++) {
        const u = s / 28;
        const x = minX + u * spanW;
        const y = baseY - Math.sin(u * freq + phase) * amp - Math.cos(u * freq * 0.52 + phase * 0.7) * (amp * 0.45);
        ctx.lineTo(x, y);
      }
      ctx.lineTo(minX + spanW, clipBotY);
      ctx.closePath();
      ctx.fill();
    };
    paintFlatRidge(rgbStr(mixRgb([150, 174, 158], [28, 44, 54], lit.nightFactor), 0.34), -175, 32, 6.8, 1.1);
    paintFlatRidge(rgbStr(mixRgb([124, 156, 134], [24, 42, 48], lit.nightFactor), 0.48), -92, 26, 8.4, 2.3);
    paintFlatRidge(rgbStr(mixRgb([96, 134, 108], [20, 38, 42], lit.nightFactor), 0.58), 18, 22, 9.6, 0.5);

    const amp = weather === "breeze" ? 7.0 : weather === "thunder" ? 5.6 : 3.0;
    const drawBambooLayer = (count, baseFn, heightBase, heightSpread, lwBase, alphaFar, colA, colB, seedOff) => {
      for (let i = 0; i < count; i++) {
        const u = (i + 0.32) / count;
        const x = minX + u * spanW;
        const sway = reducedMotion ? 0 : Math.sin(simTime * windFreq + i * 1.1 + seedOff) * amp * (alphaFar < 0.55 ? 0.65 : 1.0);
        const botY = baseFn(x, i);
        const topY = botY - (heightBase + ((i * 19 + seedOff) % 5) * heightSpread);
        const col = i % 2 === 0
          ? rgbStr(colA, alphaFar)
          : rgbStr(colB, alphaFar * 0.88);
        ctx.strokeStyle = col;
        ctx.lineWidth = lwBase + (i % 2) * 0.85;
        ctx.beginPath();
        ctx.moveTo(x, botY + 24);
        ctx.quadraticCurveTo(x + sway * 0.45, lerp(botY, topY, 0.5), x + sway, topY);
        ctx.stroke();
        ctx.fillStyle = col;
        for (let seg = 1; seg <= 4; seg++) {
          const t = seg * 0.22;
          const lx = lerp(x, x + sway, t), ly = lerp(botY, topY, t);
          ctx.beginPath();
          ctx.ellipse(lx + 10, ly - 2, 11.5, 2.8, -0.35, 0, Math.PI * 2);
          ctx.ellipse(lx - 9.5, ly - 4, 10.5, 2.5, 0.38, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    };

    const farA = mixRgb([96, 146, 106], [26, 48, 46], lit.nightFactor);
    const farB = mixRgb([122, 166, 122], [34, 60, 54], lit.nightFactor);
    const nearA = mixRgb([76, 134, 86], [26, 52, 46], lit.nightFactor);
    const nearB = mixRgb([106, 156, 102], [36, 66, 56], lit.nightFactor);

    // Tall upper-horizon misty bamboo grove filling the upper-right & upper-left sky smoothly
    drawBambooLayer(34, (x, i) => Math.max(80, terraceEdgeYAt(x) - 10) + (i % 3) * 28, 300, 32, 2.1, 0.48, farA, farB, 3);
    // Crisp foreground terrace-edge bamboo stalks visible right outside the panoramic glass
    drawBambooLayer(28, (x) => terraceEdgeYAt(x) + 48, 225, 28, 2.8, 0.76, nearA, nearB, 11);
  } else if (view === "twilight_city") {
    // Calm flat-horizon far high-rise silhouettes (true vertical towers filling upper-right & upper-left cleanly!)
    for (let i = 0; i < 20; i++) {
      const u0 = i / 20 + 0.004;
      const x0 = minX + u0 * spanW;
      const w = (0.044 + (i % 3) * 0.008) * spanW;
      const roofY = -205 + ((i * 29 + 7) % 10) * 14;
      const farCol = rgbStr(mixRgb([134, 142, 168], [22, 30, 56], Math.max(0.35, lit.nightFactor)), 0.38);
      ctx.fillStyle = farCol;
      ctx.fillRect(x0, roofY, w, clipBotY - roofY);
    }
    // Mid-ground architectural skyscrapers with vertical windows & aviation beacons
    const towers = 24;
    for (let i = 0; i < towers; i++) {
      const u0 = i / towers + 0.004;
      const x0 = minX + u0 * spanW;
      const w = (0.034 + (i % 3) * 0.010) * spanW;
      const roofY = -125 + ((i * 37 + 19) % 12) * 16;
      const baseRgb = i % 2 === 0
        ? mixRgb([118, 128, 150], [28, 38, 64], Math.max(0.35, lit.nightFactor))
        : mixRgb([138, 146, 164], [36, 48, 76], Math.max(0.35, lit.nightFactor));
      ctx.fillStyle = rgbStr(baseRgb, 0.84);
      ctx.fillRect(x0, roofY, w, clipBotY - roofY);

      if (i % 3 === 1) {
        const ax = x0 + w * 0.5;
        ctx.strokeStyle = rgbStr(baseRgb, 0.72); ctx.lineWidth = 0.9;
        ctx.beginPath(); ctx.moveTo(ax, roofY); ctx.lineTo(ax, roofY - 22); ctx.stroke();
        const blink = reducedMotion ? 0.7 : 0.35 + 0.65 * Math.max(0, Math.sin(simTime * 2.4 + i * 1.9));
        ctx.fillStyle = `rgba(248, 113, 113, ${(0.84 * blink).toFixed(2)})`;
        ctx.beginPath(); ctx.arc(ax, roofY - 22, 1.6, 0, Math.PI * 2); ctx.fill();
      }
      const winGlow = Math.max(0.32, lit.bokehAlpha);
      const winBot = Math.min(clipBotY - 12, terraceEdgeYAt(x0 + w * 0.5) + 40);
      for (let wy = roofY + 14; wy < winBot; wy += 16) {
        for (let col = 0; col < 3; col++) {
          if (((i * 7 + wy + col * 3) % 5) === 0) continue;
          const wx = x0 + w * (0.20 + col * 0.28);
          ctx.fillStyle = (i + col) % 3 === 0
            ? `rgba(162, 208, 255, ${(0.56 * winGlow).toFixed(2)})`
            : `rgba(255, 218, 142, ${(0.70 * winGlow).toFixed(2)})`;
          ctx.fillRect(wx - 1.6, wy - 1.2, 3.2, 2.4);
        }
      }
    }
    if (lit.bokehAlpha > 0.08 && bokehDots) {
      for (let i = 0; i < bokehDots.length; i++) {
        const bk = bokehDots[i];
        const sx = minX + bk.u * spanW;
        const sy = lerp(-150, 240, bk.v);
        const glow = reducedMotion ? 0.85 : 0.65 + 0.35 * Math.sin(simTime * 1.6 + bk.phase);
        ctx.fillStyle = rgbStr(bk.col, lit.bokehAlpha * 0.24 * glow);
        ctx.beginPath(); ctx.arc(sx, sy, Math.max(1.8, bk.r * 0.5), 0, Math.PI * 2); ctx.fill();
      }
    }
  } else {
    // Nordic "city": Flat-horizon pastel skyline + rolling park hills + layered swaying park treetops
    for (let i = 0; i < 18; i++) {
      const u0 = i / 18 + 0.006;
      const x0 = minX + u0 * spanW;
      const w = 0.048 * spanW;
      const roofY = -195 + ((i * 31 + 11) % 9) * 14;
      const farCol = rgbStr(mixRgb([180, 198, 216], [30, 44, 74], lit.nightFactor), lit.nightFactor > 0.45 ? 0.36 : 0.28);
      ctx.fillStyle = farCol;
      ctx.fillRect(x0, roofY, w, clipBotY - roofY);
    }
    const towers = 20;
    for (let i = 0; i < towers; i++) {
      const u0 = i / towers + 0.006;
      const x0 = minX + u0 * spanW;
      const w = 0.040 * spanW;
      const roofY = -110 + ((i * 23 + 13) % 10) * 16;
      const col = rgbStr(mixRgb([164, 184, 202], [38, 54, 88], lit.nightFactor), lit.nightFactor > 0.45 ? 0.60 : 0.44);
      ctx.fillStyle = col;
      ctx.fillRect(x0, roofY, w, clipBotY - roofY);
      if (lit.bokehAlpha > 0.14) {
        const winBot = Math.min(clipBotY - 12, terraceEdgeYAt(x0 + w * 0.5) + 40);
        for (let wy = roofY + 18; wy < winBot; wy += 18) {
          for (let wc = 0; wc < 2; wc++) {
            if (((i * 5 + wy + wc * 3) % 4) === 0) continue;
            const wx = x0 + w * (0.30 + wc * 0.40);
            ctx.fillStyle = (i + wc) % 4 === 0
              ? `rgba(182, 218, 255, ${(lit.bokehAlpha * 0.54).toFixed(2)})`
              : `rgba(255, 222, 148, ${(lit.bokehAlpha * 0.68).toFixed(2)})`;
            ctx.fillRect(wx - 1.8, wy - 1.2, 3.6, 2.4);
          }
        }
      }
    }
    // Calm horizontal rolling park hills across the lower skyline
    ctx.fillStyle = rgbStr(lit.treeA, 0.34);
    ctx.beginPath();
    ctx.moveTo(minX, clipBotY);
    for (let s = 0; s <= 24; s++) {
      const u = s / 24;
      const x = minX + u * spanW;
      const y = 32 - Math.sin(u * 8.4) * 24 - Math.cos(u * 4.1) * 14;
      ctx.lineTo(x, y);
    }
    ctx.lineTo(minX + spanW, clipBotY);
    ctx.closePath();
    ctx.fill();

    // Two-tier park canopy treetops (mid-distance horizontal band + terrace-adjacent trees)
    const wAmp = weather === "breeze" ? 6.5 : weather === "thunder" ? 5.2 : 2.8;
    const drawCanopyRow = (count, yFn, rBase, alphaMul, phaseOff) => {
      for (let i = 0; i < count; i++) {
        const u = (i + 0.38) / count;
        const bx = minX + u * spanW;
        const by = yFn(bx, i);
        const sway = reducedMotion ? 0 : Math.sin(simTime * windFreq + i * 1.4 + phaseOff) * wAmp;
        const r = rBase + (i % 3) * 8;
        ctx.fillStyle = rgbStr(lit.treeA, 0.62 * alphaMul);
        ctx.beginPath();
        ctx.arc(bx - 10 + sway, by - r * 0.9, r * 0.85, 0, Math.PI * 2);
        ctx.arc(bx + 12 + sway * 0.9, by - r * 0.82, r * 0.76, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = rgbStr(lit.treeB, 0.58 * alphaMul);
        ctx.beginPath(); ctx.arc(bx + 2 + sway * 1.15, by - r * 1.38, r * 0.82, 0, Math.PI * 2); ctx.fill();
        if (weather === "snow") {
          ctx.fillStyle = lit.nightFactor > 0.5 ? "rgba(196, 214, 236, 0.28)" : "rgba(246, 250, 255, 0.52)";
          ctx.beginPath(); ctx.arc(bx + 2 + sway * 1.18, by - r * 1.62, r * 0.52, Math.PI, 0); ctx.fill();
        } else if (weather === "sakura_wind") {
          ctx.fillStyle = lit.nightFactor > 0.5 ? "rgba(222, 166, 192, 0.34)" : "rgba(255, 206, 222, 0.56)";
          ctx.beginPath(); ctx.arc(bx + 4 + sway * 1.18, by - r * 1.54, r * 0.56, 0, Math.PI * 2); ctx.fill();
        }
      }
    };
    drawCanopyRow(20, (_x, i) => 55 + (i % 4) * 32, 20, 0.72, 0.5);
    drawCanopyRow(20, (x) => terraceEdgeYAt(x) + 12, 24, 1.0, 2.2);
  }

  // 6. Live Exterior Weather Overlay (Strictly clipped to exterior — NEVER falls indoors!)
  if (extWeatherPool) {
    const densityMul = reducedMotion ? 0.5 : 1.0;
    const totalCount = Math.floor(extWeatherPool.length / EXT_WEATHER_STRIDE);

    if (weather === "overcast_mist" && stamps?.mistVeil) {
      ctx.save();
      ctx.fillStyle = lit.nightFactor > 0.5 ? "rgba(150, 168, 196, 0.14)" : "rgba(228, 236, 242, 0.22)";
      ctx.fillRect(minX, minY, spanW, spanH);
      ctx.globalAlpha = lit.nightFactor > 0.5 ? 0.36 : 0.56;
      for (let mi = 0; mi < 8; mi++) {
        const drift = reducedMotion ? 0 : simTime * (0.011 + (mi % 3) * 0.003);
        const u = ((mi * 0.16 + drift) % 1.32) - 0.16;
        const mx = minX + u * spanW;
        const my = lerp(minY + 90, 220, (mi % 4) / 3);
        ctx.drawImage(stamps.mistVeil, mx - 150, my - 46, 300, 92);
      }
      ctx.restore();
    } else if (weather === "storm_fog" && stamps?.stormMistVeil) {
      ctx.save();
      ctx.fillStyle = lit.nightFactor > 0.5 ? "rgba(92, 84, 128, 0.22)" : "rgba(148, 138, 178, 0.26)";
      ctx.fillRect(minX, minY, spanW, spanH);
      ctx.globalAlpha = lit.nightFactor > 0.5 ? 0.50 : 0.66;
      for (let mi = 0; mi < 8; mi++) {
        const drift = reducedMotion ? 0 : simTime * (0.015 + (mi % 3) * 0.004);
        const u = ((mi * 0.16 + drift) % 1.34) - 0.17;
        const mx = minX + u * spanW;
        const my = lerp(minY + 80, 240, (mi % 4) / 3);
        ctx.drawImage(stamps.stormMistVeil, mx - 165, my - 52, 330, 104);
      }
      ctx.restore();
    } else if (weather === "drizzle" || weather === "rain" || weather === "thunder") {
      if (weather !== "drizzle") {
        ctx.fillStyle = weather === "thunder" ? "rgba(44, 68, 110, 0.14)" : "rgba(56, 88, 136, 0.10)";
        ctx.fillRect(minX, minY, spanW, spanH);
      }
      const count = Math.min(totalCount, Math.floor((weather === "drizzle" ? 56 : weather === "rain" ? 96 : 128) * densityMul));
      const dxNear = weather === "drizzle" ? -3.4 : weather === "rain" ? -6.2 : -9.0;
      const dyNear = weather === "drizzle" ? 13 : weather === "rain" ? 19 : 25;
      ctx.strokeStyle = weather === "drizzle" ? "rgba(226, 244, 255, 0.42)" : "rgba(220, 242, 255, 0.58)";
      ctx.lineWidth = weather === "drizzle" ? 0.95 : weather === "rain" ? 1.25 : 1.45;
      ctx.beginPath();
      for (let i = 0; i < count; i++) {
        const b = i * EXT_WEATHER_STRIDE;
        const rx = minX + extWeatherPool[b] * spanW;
        const ry = minY + (1 - extWeatherPool[b + 1]) * spanH;
        ctx.moveTo(rx, ry);
        ctx.lineTo(rx + dxNear, ry + dyNear);
      }
      ctx.stroke();
    } else if (weather === "snow") {
      const count = Math.min(totalCount, Math.floor(96 * densityMul));
      ctx.fillStyle = "rgba(255, 255, 255, 0.80)";
      ctx.beginPath();
      for (let i = 0; i < count; i++) {
        const b = i * EXT_WEATHER_STRIDE;
        const sx = minX + extWeatherPool[b] * spanW;
        const sy = minY + (1 - extWeatherPool[b + 1]) * spanH;
        const r = 1.5 + extWeatherPool[b + 4] * 0.9;
        ctx.moveTo(sx + r, sy);
        ctx.arc(sx, sy, r, 0, Math.PI * 2);
      }
      ctx.fill();
    } else if (weather === "sakura_wind") {
      const count = Math.min(totalCount, Math.floor(64 * densityMul));
      ctx.fillStyle = "rgba(255, 198, 218, 0.82)";
      ctx.beginPath();
      for (let i = 0; i < count; i++) {
        const b = i * EXT_WEATHER_STRIDE;
        const sx = minX + extWeatherPool[b] * spanW;
        const sy = minY + (1 - extWeatherPool[b + 1]) * spanH;
        const rx = 2.8 + extWeatherPool[b + 4] * 1.1;
        const ang = extWeatherPool[b + 5] + simTime * 1.6;
        ctx.moveTo(sx + Math.cos(ang) * rx, sy + Math.sin(ang) * rx);
        ctx.ellipse(sx, sy, rx, rx * 0.52, ang, 0, Math.PI * 2);
      }
      ctx.fill();
    } else if (weather === "breeze") {
      const streaks = Math.min(totalCount, Math.floor(20 * densityMul));
      ctx.strokeStyle = lit.nightFactor > 0.5 ? "rgba(206, 228, 255, 0.22)" : "rgba(255, 255, 255, 0.34)";
      ctx.lineWidth = 1.2;
      ctx.lineCap = "round";
      ctx.beginPath();
      for (let i = 0; i < streaks; i++) {
        const b = i * EXT_WEATHER_STRIDE;
        const sx = minX + extWeatherPool[b] * spanW;
        const sy = minY + (1 - extWeatherPool[b + 1]) * spanH * 0.72;
        ctx.moveTo(sx, sy);
        ctx.quadraticCurveTo(sx + 28, sy - 6, sx + 58, sy - 2);
      }
      ctx.stroke();
    }
  }

  ctx.restore();
}
