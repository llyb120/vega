// 3/4 Front-Angled Manga/Comic Diorama Zone Rugs, Depth-Sorted Illustrated Props
// & Interactive Hit-Box Registry for Vega 2.5D Office.
//
// Zero-GC 60fps Architecture:
//   - Renders grounded zone floor rugs (`lounge`, `cafe`, `meeting`, `bedroom`) matching
//     every archetype's actual zone rects (`classic`, `mirrored`, `atrium`, `panoramic`).
//   - Pre-builds & caches static prop descriptor lists per `layout` in a `WeakMap` so
//     `collectMangaSceneProps25D(layout, state, outList)` performs ZERO per-frame allocations.
//   - Renders all 34 AI-illustrated transparent WebP props via `getOffice25DProp(propId)`
//     preserving exact natural aspect ratio + soft grounded contact shadows, with rich
//     hand-inked manga vector fallbacks when assets are still loading or in headless Node.
//   - Enforces razor-sharp seated & bed occlusion via monotonic `sortY` + `subLayer`:
//       Desk (sub 1) < Seated actor (sub 2) < Swivel chair back (sub 3)
//       Sofa (sub 1) < Seated actor (sub 2) < Coffee table (sub 3)
//       Bed frame (sub 1) < Lying sleeper (sub 2) < Bed duvet (sub 3)
//   - STRICT PERFORMANCE RULE: Zero `ctx.shadowBlur`, zero per-frame gradient allocations.

import { getOffice25DProp, getOffice25DRug } from "./office-assets-25d.js";
import {
  CELL_H,
  CELL_W,
  ORIGIN_X,
  ORIGIN_Y,
} from "./office-outer-25d.js";

const MANGA_INK = "#2d2226";
const MANGA_INK_SOFT = "rgba(45, 34, 38, 0.42)";

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Shared 2.5D projection scale helper (strict parallel-orthographic 3/4 view = 1.0).
 * Uniform scale across the room keeps desks, chairs, rugs, walls, and floor tiles
 * 100% architecturally aligned with zero vanishing-point clash.
 */
export function getDepthPerspectiveScale25D(_gy) {
  return 1;
}

/**
 * Shared horizontal desk offset helper (strict parallel-orthographic 3/4 view = 0).
 * Keeps workstation columns strictly parallel with vertical walls & floor tiles.
 */
export function getDeskPerspectiveOffsetX25D(_layout, _wx, _chairGy) {
  return 0;
}

// ============================================================================
// Shared Bed Geometry Helper (Single Source of Truth for Scene + Engine Sleeper)
// ============================================================================

export function getMangaBedAnchors25D(bed) {
  const isNorthRow = (bed?.gy ?? 6) <= 7;
  const wx = ORIGIN_X + ((bed?.gx ?? 38) + (bed?.gw ?? 2) * 0.5) * CELL_W;
  const footGy = isNorthRow ? (bed?.gy ?? 6) + 1.22 : (bed?.gy ?? 10) + 1.78;
  const wy = ORIGIN_Y + footGy * CELL_H;
  const bedW = 60;
  const bedH = 84;
  return {
    wx,
    wy,
    bedW,
    bedH,
    // Vertical ~42° modern bed: headboard & crisp white pillow at TOP, tucked quilted duvet over lower ~64%
    headX: wx,
    headY: wy - 64,
    shoulderX: wx,
    shoulderY: wy - 48,
    frameSortY: ORIGIN_Y + ((bed?.gy ?? 6) + 0.72) * CELL_H,
    sleeperSortY: ORIGIN_Y + ((bed?.gy ?? 6) + 0.80) * CELL_H,
    duvetSortY: ORIGIN_Y + ((bed?.gy ?? 6) + 0.90) * CELL_H,
  };
}

// ============================================================================
// Shared Meeting Room Track Perimeter (Single Source of Truth: Carpet + Glass)
// ============================================================================

function getMeetingRoomTrackRect(mr) {
  const isAgainstNorthWall = mr.gy <= 5;
  const x0 = ORIGIN_X + (mr.gx + 0.14) * CELL_W;
  const x1 = ORIGIN_X + (mr.gx + mr.gw - 0.14) * CELL_W;
  // When flush against the north panoramic window wall (gy=5, floor top=338, window bottom=326),
  // anchor the north track at gy+0.68 (y=361.1) with 28px height -> topY=333.1, STRICTLY below window sill!
  const yNorth = ORIGIN_Y + (mr.gy + (isAgainstNorthWall ? 0.68 : 0.52)) * CELL_H;
  const ySouth = ORIGIN_Y + (mr.gy + mr.gh - 0.16) * CELL_H;
  const northH = isAgainstNorthWall ? 28 : 40;
  const sideH = isAgainstNorthWall ? 28 : 34;
  const southH = isAgainstNorthWall ? 28 : 32;
  return { x0, x1, yNorth, ySouth, northH, sideH, southH, isAgainstNorthWall };
}

// ============================================================================
// 1. Zone Floor Rugs (`drawMangaZoneRugs25D`) — Strict Parallel 0° Rectangles!
// ============================================================================

/**
 * Aspect-safe 9-slice straight-edged rectangular rug blitter (zero allocations, zero stretch!).
 * Keeps corners & perimeter trim crisp at 1:1 proportions and seamlessly tiles the woven interior
 * along the long axis whenever the target rect's aspect differs significantly from the sprite's natural aspect.
 * Draws directly from a sub-rectangle `(sx, sy, sw, sh)` in the shared `props_rugs` WebP atlas.
 */
function drawAspectSafeRectRug(ctx, img, sx, sy, sw, sh, x, y, w, h, alpha = 0.94, allowRotate90 = true) {
  if (!(sw > 0) || !(sh > 0) || !(w > 4) || !(h > 4)) return;

  ctx.save();
  ctx.globalAlpha = alpha;

  // Match sprite orientation to portrait vs landscape zone rects before slicing so weave stays 1:1!
  if (allowRotate90 && h > w * 1.06 && sw > sh * 1.06) {
    ctx.translate(x + w * 0.5, y + h * 0.5);
    ctx.rotate(Math.PI * 0.5);
    drawAspectSafeRectRugLocal(ctx, img, sx, sy, sw, sh, -h * 0.5, -w * 0.5, h, w);
  } else {
    drawAspectSafeRectRugLocal(ctx, img, sx, sy, sw, sh, x, y, w, h);
  }

  ctx.restore();
}

function drawAspectSafeRectRugLocal(ctx, img, sx, sy, sw, sh, x, y, w, h) {
  const natAspect = sw / Math.max(1, sh);
  const dstAspect = w / Math.max(1, h);
  const distortion = dstAspect > natAspect ? dstAspect / natAspect : natAspect / dstAspect;

  // Within <= 1.28x of natural aspect ratio: single fast blit preserves exact illustrated proportions
  if (distortion <= 1.28 || sw < 64 || sh < 64) {
    ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
    return;
  }

  // 9-slice border preservation + proportional mirrored center weave tiling (zero stretching!)
  // Matches the crisp ~14-16px straight perimeter trim on our 522×278 modern rugs (including 5px alpha margin)
  const sb = Math.max(10, Math.round(Math.min(sw, sh) * 0.065));
  const innerSrcW = Math.max(16, sw - sb * 2);
  const innerSrcH = Math.max(16, sh - sb * 2);
  const baseScale = Math.min(w / sw, h / sh);
  const db = clamp(Math.round(sb * baseScale * 1.15), 8, Math.min(18, w * 0.16, h * 0.16));
  const innerDstW = Math.max(1, w - db * 2);
  const innerDstH = Math.max(1, h - db * 2);

  // 4 corners (1:1 aspect)
  ctx.drawImage(img, sx, sy, sb, sb, x, y, db, db);
  ctx.drawImage(img, sx + sw - sb, sy, sb, sb, x + w - db, y, db, db);
  ctx.drawImage(img, sx, sy + sh - sb, sb, sb, x, y + h - db, db, db);
  ctx.drawImage(img, sx + sw - sb, sy + sh - sb, sb, sb, x + w - db, y + h - db, db, db);

  // Top & bottom border strips
  ctx.drawImage(img, sx + sb, sy, innerSrcW, sb, x + db, y, innerDstW, db);
  ctx.drawImage(img, sx + sb, sy + sh - sb, innerSrcW, sb, x + db, y + h - db, innerDstW, db);

  // Left & right border strips
  ctx.drawImage(img, sx, sy + sb, sb, innerSrcH, x, y + db, db, innerDstH);
  ctx.drawImage(img, sx + sw - sb, sy + sb, sb, innerSrcH, x + w - db, y + db, db, innerDstH);

  // Center interior: tile seamlessly along long axis so woven texture stays crisp & unstretched!
  const srcInnerAspect = innerSrcW / innerSrcH;
  const dstInnerAspect = innerDstW / innerDstH;
  const tilesX = dstInnerAspect > srcInnerAspect * 1.25
    ? Math.max(1, Math.min(6, Math.round(dstInnerAspect / srcInnerAspect)))
    : 1;
  const tilesY = srcInnerAspect > dstInnerAspect * 1.25
    ? Math.max(1, Math.min(6, Math.round(srcInnerAspect / dstInnerAspect)))
    : 1;
  const tileW = innerDstW / tilesX;
  const tileH = innerDstH / tilesY;

  for (let ty = 0; ty < tilesY; ty++) {
    const dy = y + db + ty * tileH;
    const flipY = (ty & 1) === 1;
    for (let tx = 0; tx < tilesX; tx++) {
      const dx = x + db + tx * tileW;
      const flipX = (tx & 1) === 1;
      if (!flipX && !flipY) {
        ctx.drawImage(img, sx + sb, sy + sb, innerSrcW, innerSrcH, dx, dy, tileW + 0.5, tileH + 0.5);
      } else {
        ctx.save();
        ctx.translate(dx + (flipX ? tileW : 0), dy + (flipY ? tileH : 0));
        ctx.scale(flipX ? -1 : 1, flipY ? -1 : 1);
        ctx.drawImage(img, sx + sb, sy + sb, innerSrcW, innerSrcH, 0, 0, tileW + 0.5, tileH + 0.5);
        ctx.restore();
      }
    }
  }
}

function drawRugSpriteOrFallback(ctx, rugId, x, y, w, h, fallbackKind, themeColors, allowRotate90 = false) {
  const rug = getOffice25DRug(rugId);
  const img = rug?.img || rug;
  if (img && img.complete && img.naturalWidth > 0) {
    const sx = Number.isFinite(rug?.sx) ? rug.sx : 0;
    const sy = Number.isFinite(rug?.sy) ? rug.sy : 0;
    const sw = Number.isFinite(rug?.sw) && rug.sw > 0 ? rug.sw : img.naturalWidth;
    const sh = Number.isFinite(rug?.sh) && rug.sh > 0 ? rug.sh : img.naturalHeight;
    drawAspectSafeRectRug(ctx, img, sx, sy, sw, sh, x, y, w, h, 0.93, allowRotate90);
    return;
  }

  // Hand-inked straight parallel architectural floor rug fallback matching theme palette (zero gradients, zero shadowBlur)
  const c = themeColors || {};
  ctx.save();
  // Subtle grounded rug thickness shadow
  ctx.fillStyle = "rgba(45, 34, 38, 0.08)";
  ctx.fillRect(x + 2, y + 3, w, h);

  if (fallbackKind === "cafe") {
    // Terrazzo cafe floor mat
    ctx.fillStyle = c.terrazzoBase || "#f3ede2";
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = c.terrazzoBorder || "#cfc4b2";
    ctx.lineWidth = 1.6;
    ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);
    ctx.strokeStyle = "rgba(45, 34, 38, 0.06)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let gx = x + 36; gx < x + w - 4; gx += 36) {
      ctx.moveTo(gx, y + 2);
      ctx.lineTo(gx, y + h - 2);
    }
    for (let gy = y + 34; gy < y + h - 4; gy += 34) {
      ctx.moveTo(x + 2, gy);
      ctx.lineTo(x + w - 2, gy);
    }
    ctx.stroke();
    const chips = c.terrazzoChips || ["#c8b498", "#8ea38e", "#d69474", "#b8b4ac"];
    for (let i = 0; i < 24; i++) {
      const fx = x + 12 + ((i * 53 + 17) % Math.max(16, Math.floor(w - 24)));
      const fy = y + 10 + ((i * 37 + 11) % Math.max(16, Math.floor(h - 20)));
      ctx.fillStyle = chips[i % chips.length];
      ctx.fillRect(fx, fy, 4, 3);
    }
  } else if (fallbackKind === "meeting") {
    // Acoustic woven studio carpet for Glass Strategy Room
    ctx.fillStyle = c.meetingFloor || "#e4e6e2";
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = c.meetingBorder || "#bfc4bc";
    ctx.lineWidth = 1.8;
    ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);
    ctx.strokeStyle = "rgba(45, 34, 38, 0.10)";
    ctx.lineWidth = 1.0;
    ctx.strokeRect(x + 7, y + 7, w - 14, h - 14);
  } else {
    // Woven modern lounge or bedroom rug (strictly parallel straight edges)
    const baseCol = fallbackKind === "bedroom" ? (c.rugInner || "#ebe2d2") : (c.rugBase || "#e8decb");
    const innerCol = c.rugInner || "#f4ede0";
    const borderCol = c.rugBorder || "#c4b299";
    ctx.fillStyle = baseCol;
    ctx.fillRect(x, y, w, h);
    ctx.fillStyle = innerCol;
    ctx.fillRect(x + 9, y + 9, Math.max(8, w - 18), Math.max(8, h - 18));
    ctx.strokeStyle = borderCol;
    ctx.lineWidth = 2.0;
    ctx.strokeRect(x + 4, y + 4, Math.max(8, w - 8), Math.max(8, h - 8));
    ctx.strokeStyle = "rgba(45, 34, 38, 0.45)";
    ctx.lineWidth = 1.2;
    ctx.strokeRect(x, y, w, h);
  }
  ctx.restore();
}

function drawWorkspaceZoneMat(ctx, minGx, maxGx, minGy, maxGy, themeId) {
  // Strictly straight-edged parallel architectural acoustic carpet framing the desk bay inside inner walls [262, 1510]!
  const rx0 = Math.max(262, ORIGIN_X + (minGx - 0.44) * CELL_W);
  const rx1 = Math.min(1510, ORIGIN_X + (maxGx + 0.44) * CELL_W);
  const ry0 = Math.max(ORIGIN_Y + 5.28 * CELL_H, ORIGIN_Y + (minGy - 0.36) * CELL_H);
  const ry1 = Math.min(ORIGIN_Y + 21.56 * CELL_H, ORIGIN_Y + (maxGy + 0.42) * CELL_H);
  const w = rx1 - rx0;
  const h = ry1 - ry0;
  if (!(w > 16) || !(h > 16)) return;

  // Prefer the straight parallel-edged modern office `workspace` rug from the propsRugs atlas with aspect-safe 9-slice + orientation match!
  const rug = getOffice25DRug("workspace");
  const rugImg = rug?.img || rug;
  if (rugImg && rugImg.complete && rugImg.naturalWidth > 0) {
    const sx = Number.isFinite(rug?.sx) ? rug.sx : 0;
    const sy = Number.isFinite(rug?.sy) ? rug.sy : 0;
    const sw = Number.isFinite(rug?.sw) && rug.sw > 0 ? rug.sw : rugImg.naturalWidth;
    const sh = Number.isFinite(rug?.sh) && rug.sh > 0 ? rug.sh : rugImg.naturalHeight;
    // Subtle soft contact edge beneath carpet
    ctx.save();
    ctx.fillStyle = "rgba(38, 30, 26, 0.055)";
    ctx.fillRect(rx0 + 1.5, ry0 + 2, w, h);
    ctx.restore();
    // Calm, refined opacity so daylight shafts & room wood/stone harmonize smoothly with the mat
    drawAspectSafeRectRug(ctx, rugImg, sx, sy, sw, sh, rx0, ry0, w, h, 0.84, true);
    return;
  }

  // Fallback: Calm, subtle, strictly straight-edged parallel cool-mist woven acoustic office mat (0° taper!)
  const baseFill = themeId === "kyoto"
    ? "rgba(222, 230, 224, 0.46)"
    : themeId === "loft"
      ? "rgba(214, 220, 226, 0.44)"
      : themeId === "coastal"
        ? "rgba(218, 234, 244, 0.44)"
        : "rgba(222, 230, 238, 0.46)";
  const tileAltFill = "rgba(148, 163, 184, 0.045)";
  const seamCol = "rgba(100, 116, 139, 0.11)";
  const borderCol = "rgba(100, 116, 139, 0.30)";

  ctx.save();

  // Subtle grounded perimeter contact lip
  ctx.fillStyle = "rgba(38, 30, 26, 0.06)";
  ctx.fillRect(rx0 + 2, ry0 + 2.5, w, h);

  // Flat straight-edged parallel mat base
  ctx.fillStyle = baseFill;
  ctx.fillRect(rx0, ry0, w, h);

  // Subtle parallel architectural acoustic carpet tile grid (uniform modular tiles, zero loud checkerboard!)
  const tileW = 54;
  const tileH = 51;
  const cols = Math.max(2, Math.round(w / tileW));
  const rows = Math.max(2, Math.round(h / tileH));
  const cw = w / cols;
  const ch = h / rows;

  ctx.fillStyle = tileAltFill;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (((r + c) & 1) === 1) {
        ctx.fillRect(rx0 + c * cw, ry0 + r * ch, cw, ch);
      }
    }
  }

  ctx.strokeStyle = seamCol;
  ctx.lineWidth = 0.85;
  ctx.beginPath();
  for (let c = 1; c < cols; c++) {
    const lx = rx0 + c * cw;
    ctx.moveTo(lx, ry0 + 1);
    ctx.lineTo(lx, ry1 - 1);
  }
  for (let r = 1; r < rows; r++) {
    const ly = ry0 + r * ch;
    ctx.moveTo(rx0 + 1, ly);
    ctx.lineTo(rx1 - 1, ly);
  }
  ctx.stroke();

  // Crisp subtle double-hairline architectural perimeter border
  ctx.strokeStyle = "rgba(255, 255, 255, 0.38)";
  ctx.lineWidth = 1.0;
  ctx.strokeRect(rx0 + 4, ry0 + 4, Math.max(4, w - 8), Math.max(4, h - 8));

  ctx.strokeStyle = borderCol;
  ctx.lineWidth = 1.25;
  ctx.strokeRect(rx0, ry0, w, h);

  ctx.restore();
}

export function drawMangaZoneRugs25D(ctx, layout, _state = {}) {
  if (!layout) return;
  const colors = layout.theme?.colors;

  // 0. Airy cool-toned acoustic floor zone mat beneath the workstation desk cluster
  const desks = layout.desks;
  if (Array.isArray(desks) && desks.length > 0) {
    if (layout.archetypeId === "panoramic") {
      // Twin wings: west wing (gx < 18) and east wing (gx >= 18)
      let wMinX = Infinity, wMaxX = -Infinity, wMinY = Infinity, wMaxY = -Infinity;
      let eMinX = Infinity, eMaxX = -Infinity, eMinY = Infinity, eMaxY = -Infinity;
      for (let i = 0; i < desks.length; i++) {
        const d = desks[i];
        const x0 = d.gx;
        const x1 = d.gx + (d.gw || 3);
        const y0 = d.gy;
        const y1 = Math.max(d.gy + (d.gh || 1), (d.chairY ?? d.gy + 1) + 1);
        if (d.gx < 18) {
          if (x0 < wMinX) wMinX = x0;
          if (x1 > wMaxX) wMaxX = x1;
          if (y0 < wMinY) wMinY = y0;
          if (y1 > wMaxY) wMaxY = y1;
        } else {
          if (x0 < eMinX) eMinX = x0;
          if (x1 > eMaxX) eMaxX = x1;
          if (y0 < eMinY) eMinY = y0;
          if (y1 > eMaxY) eMaxY = y1;
        }
      }
      if (wMinX < wMaxX) drawWorkspaceZoneMat(ctx, wMinX, wMaxX, wMinY, wMaxY, layout.themeId);
      if (eMinX < eMaxX) drawWorkspaceZoneMat(ctx, eMinX, eMaxX, eMinY, eMaxY, layout.themeId);
    } else {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let i = 0; i < desks.length; i++) {
        const d = desks[i];
        const x0 = d.gx;
        const x1 = d.gx + (d.gw || 3);
        const y0 = d.gy;
        const y1 = Math.max(d.gy + (d.gh || 1), (d.chairY ?? d.gy + 1) + 1);
        if (x0 < minX) minX = x0;
        if (x1 > maxX) maxX = x1;
        if (y0 < minY) minY = y0;
        if (y1 > maxY) maxY = y1;
      }
      if (minX < maxX) drawWorkspaceZoneMat(ctx, minX, maxX, minY, maxY, layout.themeId);
    }
  }

  // 1. Glass Strategy Room acoustic floor carpet (`rug_meeting`, flush with aluminum track rails!)
  if (layout.meetingRoom) {
    const tr = getMeetingRoomTrackRect(layout.meetingRoom);
    const x = tr.x0;
    const y = tr.yNorth;
    const w = Math.max(32, tr.x1 - tr.x0);
    const h = Math.max(32, tr.ySouth - tr.yNorth);
    drawRugSpriteOrFallback(ctx, "meeting", x, y, w, h, "meeting", colors, false);
  }

  // 2. Espresso Bar cafe floor mat (`rug_cafe`) — upper cafe bar + optional bistro mat below
  if (layout.espressoBar) {
    const eb = layout.espressoBar;
    const x = ORIGIN_X + (eb.gx + 0.25) * CELL_W;
    const y = ORIGIN_Y + (eb.gy + 0.15) * CELL_H;
    const w = (eb.gw - 0.5) * CELL_W;
    const h = 5.5 * CELL_H;
    drawRugSpriteOrFallback(ctx, "cafe", x, y, w, h, "cafe", colors, false);

    if (eb.bistroTable) {
      const bt = eb.bistroTable;
      const bx = ORIGIN_X + (bt.solidRect.gx - 1.6) * CELL_W;
      const by = ORIGIN_Y + (bt.solidRect.gy - 0.9) * CELL_H;
      const bw = 5.2 * CELL_W;
      const bh = 2.8 * CELL_H;
      drawRugSpriteOrFallback(ctx, "cafe", bx, by, bw, bh, "cafe", colors, false);
    }
  }

  // 3. Cozy Lounge woven area rug (`rug_lounge`)
  if (layout.lounge?.rug) {
    const r = layout.lounge.rug;
    const x = ORIGIN_X + (r.gx + 0.15) * CELL_W;
    const y = ORIGIN_Y + (r.gy + 0.15) * CELL_H;
    const w = (r.gw - 0.3) * CELL_W;
    const h = (r.gh - 0.3) * CELL_H;
    drawRugSpriteOrFallback(ctx, "lounge", x, y, w, h, "lounge", colors, false);
  }

  // 4. East-Wing Bedroom Annex modern straight-edged woven area rug (reuses straight 0°-taper `rug_lounge`, never old trapezoid gingham!)
  if (layout.bedroom?.rug) {
    const br = layout.bedroom.rug;
    const cx = ORIGIN_X + (br.gx + br.gw * 0.5) * CELL_W;
    const cy = ORIGIN_Y + (br.gy + br.gh * 0.5) * CELL_H;
    const w = 124;
    const h = 68;
    drawRugSpriteOrFallback(ctx, "lounge", cx - w * 0.5, cy - h * 0.5, w, h, "bedroom", colors, false);
  }
}

// ============================================================================
// 2. Deterministic Layout Prop Builder (Cached per `layout` in WeakMap, Zero-GC!)
// ============================================================================

const layoutPropCache = new WeakMap();

function pickDeskPropId(desk, idx, seedHash) {
  if (desk.screenTheme === "design") return "desk_designer";
  if (desk.screenTheme === "code") return ((idx + seedHash) % 3 === 2) ? "desk_cozy" : "desk_coder";
  if (desk.screenTheme === "logs") return ((idx + seedHash) % 2 === 0) ? "desk_coder" : "desk_cozy";
  return ((idx + seedHash) % 2 === 0) ? "desk_designer" : "desk_cozy";
}

function makePropItem(spec) {
  const halfW = (spec.targetW || 48) * 0.55;
  const hEst = spec.maxH || spec.targetH || 72;
  const isFixedArch =
    spec.propKind === "glass_wall_h" ||
    spec.propKind === "glass_wall_v" ||
    spec.propKind === "bedroom_curtain" ||
    spec.propKind === "bed_frame" ||
    spec.propKind === "bed_duvet" ||
    spec.propKind === "studio_cat_sit";
  const depthScale = Number.isFinite(spec.depthScale)
    ? spec.depthScale
    : (isFixedArch ? 1 : getDepthPerspectiveScale25D((spec.wy - ORIGIN_Y) / CELL_H));
  return {
    kind: "prop",
    propKind: spec.propKind,
    propId: spec.propId || null,
    id: spec.id || spec.propKind,
    sortY: spec.sortY,
    subLayer: spec.subLayer,
    wx: spec.wx,
    wy: spec.wy,
    targetW: spec.targetW || 0,
    targetH: spec.targetH || 0,
    maxH: spec.maxH || 0,
    depthScale,
    shadowRx: spec.shadowRx ?? halfW * 0.72,
    shadowRy: spec.shadowRy ?? Math.max(6, halfW * 0.22),
    shadowOffY: spec.shadowOffY ?? 0,
    flipX: Boolean(spec.flipX),
    slotId: spec.slotId || null,
    occupancyMode: spec.occupancyMode || "always", // "always" | "occupied" | "unoccupied"
    extra: spec.extra || null,
    minX: spec.minX ?? (spec.wx - halfW * depthScale - 14),
    maxX: spec.maxX ?? (spec.wx + halfW * depthScale + 14),
    minY: spec.minY ?? (spec.wy - hEst * depthScale - 16),
    maxY: spec.maxY ?? (spec.wy + 20),
  };
}

function buildArchetypeAccentProps(layout) {
  const arch = layout.archetypeId || "classic";
  const out = [];

  // Tall Bookshelves (matched 94px architectural height to trophy_shelf!), Filing Cabinets & Coat Racks strictly INSIDE inner floor [258, 1514]
  if (arch === "classic") {
    out.push({ propId: "bookshelf_tall", propKind: "bookshelf", gx: 35.55, gy: 14.8, targetW: 76, targetH: 94, maxH: 96 });
    out.push({ propId: "filing_cabinet", propKind: "filing_cabinet", gx: 35.72, gy: 18.0, targetW: 40, maxH: 68 });
    out.push({ propId: "coat_parcel_rack", propKind: "coat_rack", gx: 31.8, gy: 20.6, targetW: 64, maxH: 88 });
  } else if (arch === "mirrored") {
    out.push({ propId: "bookshelf_tall", propKind: "bookshelf", gx: 2.75, gy: 14.8, targetW: 76, targetH: 94, maxH: 96 });
    out.push({ propId: "filing_cabinet", propKind: "filing_cabinet", gx: 2.55, gy: 18.0, targetW: 40, maxH: 68 });
    out.push({ propId: "coat_parcel_rack", propKind: "coat_rack", gx: 9.8, gy: 20.6, targetW: 64, maxH: 88 });
  } else if (arch === "atrium") {
    out.push({ propId: "bookshelf_tall", propKind: "bookshelf", gx: 18.8, gy: 6.0, targetW: 76, targetH: 94, maxH: 96 });
    out.push({ propId: "filing_cabinet", propKind: "filing_cabinet", gx: 14.15, gy: 6.1, targetW: 40, maxH: 68 });
    out.push({ propId: "coat_parcel_rack", propKind: "coat_rack", gx: 35.4, gy: 13.0, targetW: 64, maxH: 88 });
  } else {
    // panoramic
    out.push({ propId: "bookshelf_tall", propKind: "bookshelf", gx: 22.85, gy: 6.0, targetW: 76, targetH: 94, maxH: 96 });
    out.push({ propId: "filing_cabinet", propKind: "filing_cabinet", gx: 12.1, gy: 16.5, targetW: 40, maxH: 68 });
    out.push({ propId: "coat_parcel_rack", propKind: "coat_rack", gx: 35.4, gy: 12.6, targetW: 64, maxH: 88 });
  }

  return out;
}

function buildStaticPropsForLayout(layout) {
  const items = [];
  const seed = layout.seedHash >>> 0;

  // 1. Elastic Workstations (strict parallel-orthographic 3/4 grid alignment, uniform 1.0 scale) + Ergonomic Swivel Chairs
  const desks = layout.desks || [];
  for (let i = 0; i < desks.length; i++) {
    const d = desks[i];
    const deskPropId = pickDeskPropId(d, i, seed);
    const deskWx = ORIGIN_X + (d.gx + d.gw * 0.5) * CELL_W;
    const deskWy = ORIGIN_Y + (d.gy + 0.90) * CELL_H;
    items.push(makePropItem({
      id: d.id,
      propKind: "desk",
      propId: deskPropId,
      wx: deskWx,
      wy: deskWy,
      sortY: deskWy,
      subLayer: 1,
      targetW: 104,
      maxH: 84,
      depthScale: 1,
      shadowRx: 45,
      shadowRy: 10,
      slotId: d.slotId,
      occupancyMode: "always",
      extra: d,
    }));

    const chairWx = ORIGIN_X + (d.chairX + 0.5) * CELL_W;
    // Unoccupied chair: rear-facing ergonomic swivel chair neatly tucked in toward desk edge
    items.push(makePropItem({
      id: `${d.id}_chair_idle`,
      propKind: "swivel_chair",
      propId: "chair_swivel_back",
      wx: chairWx,
      wy: ORIGIN_Y + (d.chairY + 0.36) * CELL_H,
      sortY: ORIGIN_Y + (d.chairY + 0.36) * CELL_H,
      subLayer: 1,
      targetW: 40,
      maxH: 56,
      depthScale: 1,
      shadowRx: 14,
      shadowRy: 5,
      slotId: d.slotId,
      occupancyMode: "unoccupied",
      extra: d,
    }));
    // Occupied chair: rear-facing ergonomic `chair_swivel_back` rendered IN FRONT OF the back-facing seated desk worker
    // (sortY chairY+0.62, subLayer=3 > worker chairY+0.50, subLayer=2 > desk chairY-0.10, subLayer=1)
    items.push(makePropItem({
      id: `${d.id}_chair_occ`,
      propKind: "swivel_chair_back",
      propId: "chair_swivel_back",
      wx: chairWx,
      wy: ORIGIN_Y + (d.chairY + 0.62) * CELL_H,
      sortY: ORIGIN_Y + (d.chairY + 0.62) * CELL_H,
      subLayer: 3,
      targetW: 42,
      maxH: 58,
      depthScale: 1,
      shadowRx: 15,
      shadowRy: 5.5,
      slotId: d.slotId,
      occupancyMode: "occupied",
      extra: d,
    }));
  }

  // 2. Glass Strategy Room (Clean Architectural Aluminum Track Partition strictly below north window sill + Table + Chairs + Sprint Board)
  if (layout.meetingRoom) {
    const mr = layout.meetingRoom;
    const tr = getMeetingRoomTrackRect(mr);
    const { x0, x1, yNorth, ySouth, northH, sideH, southH } = tr;
    const doorX0 = ORIGIN_X + mr.door.gx * CELL_W;
    const doorX1 = ORIGIN_X + (mr.door.gx + mr.door.width) * CELL_W;

    // North glass wall (cleanly below north window sill when mr.gy <= 5; split if door is on north)
    if (mr.door.side === "north") {
      if (doorX0 > x0 + 4) {
        items.push(makePropItem({
          id: "meet_glass_n_l", propKind: "glass_wall_h", wx: (x0 + doorX0) * 0.5, wy: yNorth,
          sortY: yNorth, subLayer: 1, targetW: doorX0 - x0, maxH: northH + 8,
          minX: x0, maxX: doorX0, minY: yNorth - northH - 4, maxY: yNorth + 6,
          extra: { x0, x1: doorX0, y: yNorth, height: northH, isSouth: false, handleSide: "right" },
        }));
      }
      if (x1 > doorX1 + 4) {
        items.push(makePropItem({
          id: "meet_glass_n_r", propKind: "glass_wall_h", wx: (doorX1 + x1) * 0.5, wy: yNorth,
          sortY: yNorth, subLayer: 1, targetW: x1 - doorX1, maxH: northH + 8,
          minX: doorX1, maxX: x1, minY: yNorth - northH - 4, maxY: yNorth + 6,
          extra: { x0: doorX1, x1, y: yNorth, height: northH, isSouth: false, handleSide: "left" },
        }));
      }
    } else {
      items.push(makePropItem({
        id: "meet_glass_n", propKind: "glass_wall_h", wx: (x0 + x1) * 0.5, wy: yNorth,
        sortY: yNorth, subLayer: 1, targetW: x1 - x0, maxH: northH + 8,
        minX: x0, maxX: x1, minY: yNorth - northH - 4, maxY: yNorth + 6,
        extra: { x0, x1, y: yNorth, height: northH, isSouth: false, handleSide: "" },
      }));
    }

    // West & East slender side aluminum-track glass dividers spanning cleanly yNorth..ySouth (zero corner gaps, zero stacked alpha!)
    const segCount = Math.max(2, Math.round((ySouth - yNorth) / CELL_H));
    const segH = (ySouth - yNorth) / segCount;
    for (let si = 0; si < segCount; si++) {
      const sy0 = yNorth + si * segH;
      const sy1 = si === segCount - 1 ? ySouth : (yNorth + (si + 1) * segH);
      const isFirst = si === 0;
      const isLast = si === segCount - 1;
      items.push(makePropItem({
        id: `meet_glass_w_${si}`, propKind: "glass_wall_v", wx: x0 + 2, wy: sy1,
        sortY: sy0 + segH * 0.5, subLayer: 1, targetW: 10, maxH: sideH + 12,
        minX: x0 - 4, maxX: x0 + 10, minY: sy0 - sideH - 4, maxY: sy1 + 4,
        extra: { x: x0 + 2, y0: sy0, y1: sy1, height: sideH, isFirst, isLast, northH, southH },
      }));
      items.push(makePropItem({
        id: `meet_glass_e_${si}`, propKind: "glass_wall_v", wx: x1 - 2, wy: sy1,
        sortY: sy0 + segH * 0.5, subLayer: 1, targetW: 10, maxH: sideH + 12,
        minX: x1 - 10, maxX: x1 + 4, minY: sy0 - sideH - 4, maxY: sy1 + 4,
        extra: { x: x1 - 2, y0: sy0, y1: sy1, height: sideH, isFirst, isLast, northH, southH },
      }));
    }

    // South low-cutaway translucent glass wall anchored cleanly onto south carpet edge
    if (mr.door.side === "south") {
      if (doorX0 > x0 + 4) {
        items.push(makePropItem({
          id: "meet_glass_s_l", propKind: "glass_wall_h", wx: (x0 + doorX0) * 0.5, wy: ySouth,
          sortY: ySouth, subLayer: 3, targetW: doorX0 - x0, maxH: southH + 8,
          minX: x0, maxX: doorX0, minY: ySouth - southH - 4, maxY: ySouth + 6,
          extra: { x0, x1: doorX0, y: ySouth, height: southH, isSouth: true, handleSide: "right" },
        }));
      }
      if (x1 > doorX1 + 4) {
        items.push(makePropItem({
          id: "meet_glass_s_r", propKind: "glass_wall_h", wx: (doorX1 + x1) * 0.5, wy: ySouth,
          sortY: ySouth, subLayer: 3, targetW: x1 - doorX1, maxH: southH + 8,
          minX: doorX1, maxX: x1, minY: ySouth - southH - 4, maxY: ySouth + 6,
          extra: { x0: doorX1, x1, y: ySouth, height: southH, isSouth: true, handleSide: "left" },
        }));
      }
    } else {
      items.push(makePropItem({
        id: "meet_glass_s", propKind: "glass_wall_h", wx: (x0 + x1) * 0.5, wy: ySouth,
        sortY: ySouth, subLayer: 3, targetW: x1 - x0, maxH: southH + 8,
        minX: x0, maxX: x1, minY: ySouth - southH - 4, maxY: ySouth + 6,
        extra: { x0, x1, y: ySouth, height: southH, isSouth: true, handleSide: "" },
      }));
    }

    // Conference Table
    const tb = mr.table;
    const tbWx = ORIGIN_X + tb.gx * CELL_W;
    const tbWy = ORIGIN_Y + (tb.solidRect.gy + 0.88) * CELL_H;
    items.push(makePropItem({
      id: "meeting_table",
      propKind: "meeting_table",
      propId: "meeting_table",
      wx: tbWx,
      wy: tbWy,
      sortY: tbWy,
      subLayer: 2,
      targetW: 154,
      maxH: 92,
      shadowRx: 68,
      shadowRy: 14,
      extra: tb,
    }));

    // Meeting Chairs (calibrated human scale matching desks & sofas!)
    for (let i = 0; i < mr.chairs.length; i++) {
      const ch = mr.chairs[i];
      const cx = ORIGIN_X + (ch.gx + 0.5) * CELL_W;
      if (ch.facing === "up") {
        items.push(makePropItem({
          id: `${ch.id}_idle`, propKind: "meeting_chair", propId: "chair_swivel_back",
          wx: cx, wy: ORIGIN_Y + (ch.gy + 0.36) * CELL_H,
          sortY: ORIGIN_Y + (ch.gy + 0.36) * CELL_H, subLayer: 1,
          targetW: 40, maxH: 54, shadowRx: 14, shadowRy: 5,
          slotId: ch.slotId, occupancyMode: "unoccupied", extra: ch,
        }));
        items.push(makePropItem({
          id: `${ch.id}_occ`, propKind: "meeting_chair_back", propId: "chair_swivel_back",
          wx: cx, wy: ORIGIN_Y + (ch.gy + 0.60) * CELL_H,
          sortY: ORIGIN_Y + (ch.gy + 0.60) * CELL_H, subLayer: 3,
          targetW: 42, maxH: 56, shadowRx: 15, shadowRy: 5,
          slotId: ch.slotId, occupancyMode: "occupied", extra: ch,
        }));
      } else {
        const chairSprite = ch.facing === "down" && i % 2 === 0 ? "chair_swivel_seat" : "meeting_chair";
        items.push(makePropItem({
          id: ch.id, propKind: "meeting_chair", propId: chairSprite,
          wx: cx, wy: ORIGIN_Y + (ch.gy + 0.56) * CELL_H,
          sortY: ORIGIN_Y + (ch.gy + 0.34) * CELL_H, subLayer: 1,
          targetW: 44, maxH: 56, shadowRx: 14, shadowRy: 5,
          flipX: ch.facing === "left", extra: ch,
        }));
      }
    }

    // Sticky-Note Sprint Board mounted cleanly near the meeting room doorway wall
    if (mr.sprintBoard) {
      const sb = mr.sprintBoard;
      const sbWx = ORIGIN_X + (sb.gx + 0.5) * CELL_W;
      const sbWy = ORIGIN_Y + (sb.gy + 0.88) * CELL_H;
      items.push(makePropItem({
        id: "sprint_board",
        propKind: "sprint_board",
        propId: "sprint_board",
        wx: sbWx,
        wy: sbWy,
        sortY: sbWy + (mr.door.side === "south" ? 4 : 0),
        subLayer: mr.door.side === "south" ? 3 : 1,
        targetW: 76,
        maxH: 80,
        shadowRx: 32,
        shadowRy: 8,
        extra: sb,
      }));
    }
  }

  // 3. Espresso Bar (Calibrated real-world scale Credenza, Counter, Bar Stools, Bistro Table & Chairs)
  if (layout.espressoBar) {
    const eb = layout.espressoBar;
    const cr = eb.credenza;
    const crWx = ORIGIN_X + (cr.gx + cr.gw * 0.5) * CELL_W;
    const crWy = ORIGIN_Y + (cr.gy + 0.92) * CELL_H;
    items.push(makePropItem({
      id: "snack_credenza",
      propKind: "snack_credenza",
      propId: "snack_credenza",
      wx: crWx,
      wy: crWy,
      sortY: crWy,
      subLayer: 1,
      targetW: 164,
      maxH: 118,
      shadowRx: 74,
      shadowRy: 12,
      extra: cr,
    }));

    const co = eb.counter;
    // Align counter symmetrically with credenza, barista spot, pendants & all 3 bar stools along eb.gx + 4.5!
    const coWx = ORIGIN_X + (eb.gx + eb.gw * 0.5) * CELL_W;
    const coWy = ORIGIN_Y + (co.gy + 0.94) * CELL_H;
    items.push(makePropItem({
      id: "coffee_counter",
      propKind: "coffee_counter",
      propId: "coffee_counter",
      wx: coWx,
      wy: coWy,
      sortY: coWy,
      subLayer: 1,
      targetW: 170,
      maxH: 124,
      shadowRx: 76,
      shadowRy: 12,
      extra: co,
    }));

    for (let i = 0; i < eb.stools.length; i++) {
      const st = eb.stools[i];
      items.push(makePropItem({
        id: st.id,
        propKind: "bar_stool",
        propId: i % 2 === 0 ? "bar_stool_a" : "bar_stool_b",
        wx: ORIGIN_X + (st.gx + 0.5) * CELL_W,
        wy: ORIGIN_Y + (st.gy + 0.74) * CELL_H,
        sortY: ORIGIN_Y + (st.gy + 0.44) * CELL_H,
        subLayer: 1,
        targetW: 36,
        maxH: 54,
        shadowRx: 14,
        shadowRy: 5,
        extra: st,
      }));
    }

    if (eb.bistroTable) {
      const bt = eb.bistroTable;
      const btWx = ORIGIN_X + bt.gx * CELL_W;
      const btWy = ORIGIN_Y + (bt.solidRect.gy + 0.88) * CELL_H;
      items.push(makePropItem({
        id: "bistro_table",
        propKind: "bistro_table",
        propId: "bistro_table",
        wx: btWx,
        wy: btWy,
        sortY: btWy,
        subLayer: 2,
        targetW: 84,
        maxH: 82,
        shadowRx: 32,
        shadowRy: 10,
        extra: bt,
      }));
      for (let i = 0; i < bt.chairs.length; i++) {
        const ch = bt.chairs[i];
        items.push(makePropItem({
          id: ch.id,
          propKind: "bistro_chair",
          propId: "meeting_chair",
          wx: ORIGIN_X + (ch.gx + 0.5) * CELL_W,
          wy: ORIGIN_Y + (ch.gy + 0.62) * CELL_H,
          sortY: ORIGIN_Y + (ch.gy + 0.38) * CELL_H,
          subLayer: 1,
          targetW: 44,
          maxH: 56,
          shadowRx: 14,
          shadowRy: 5,
          flipX: ch.facing === "left",
          extra: ch,
        }));
      }
    }
  }

  // 4. Cozy Lounge (Varied Modular Sofa, Coffee Table, Varied Floor Poufs, Sleeping Studio Cat!)
  if (layout.lounge) {
    const lg = layout.lounge;
    const sf = lg.sofa;
    const sofaVariant = (layout.themeId === "kyoto" || layout.themeId === "loft")
      ? ((seed & 1) === 0 ? "sofa_plush_b" : "sofa_plush_a")
      : ((seed & 1) === 0 ? "sofa_plush_a" : "sofa_plush_b");
    const sfWx = ORIGIN_X + (sf.gx + sf.gw * 0.5) * CELL_W;
    const sfWy = ORIGIN_Y + (sf.gy + 0.92) * CELL_H;
    items.push(makePropItem({
      id: "lounge_sofa",
      propKind: "sofa",
      propId: sofaVariant,
      wx: sfWx,
      wy: sfWy,
      sortY: ORIGIN_Y + (sf.gy + 0.85) * CELL_H,
      subLayer: 1,
      targetW: 164,
      maxH: 88,
      shadowRx: 72,
      shadowRy: 13,
      extra: sf,
    }));

    const ct = lg.coffeeTable;
    const ctWx = ORIGIN_X + (ct.gx + ct.gw * 0.5) * CELL_W;
    const ctWy = ORIGIN_Y + (ct.gy + 0.88) * CELL_H;
    items.push(makePropItem({
      id: "lounge_coffee_table",
      propKind: "coffee_table",
      propId: "coffee_table",
      wx: ctWx,
      wy: ctWy,
      sortY: ORIGIN_Y + (ct.gy + 0.85) * CELL_H,
      subLayer: 3,
      targetW: 94,
      maxH: 48,
      shadowRx: 40,
      shadowRy: 9,
      extra: ct,
    }));

    // Floor Poufs (pouf_left -> pouf_a, pouf_right -> pouf_b)
    for (let i = 0; i < lg.seats.length; i++) {
      const s = lg.seats[i];
      if (s.id !== "pouf_left" && s.id !== "pouf_right") continue;
      items.push(makePropItem({
        id: s.id,
        propKind: "pouf",
        propId: s.id === "pouf_left" ? "pouf_a" : "pouf_b",
        wx: ORIGIN_X + (s.gx + 0.5) * CELL_W,
        wy: ORIGIN_Y + (s.gy + 0.64) * CELL_H,
        sortY: ORIGIN_Y + (s.gy + 0.32) * CELL_H,
        subLayer: 1,
        targetW: 44,
        maxH: 38,
        shadowRx: 18,
        shadowRy: 6,
        extra: s,
      }));
    }

    // Living Studio Orange Cat #1: Curled up sleeping on the warm lounge rug corner beside the sofa!
    const sleepCatWx = ORIGIN_X + (lg.gx + 1.15) * CELL_W;
    const sleepCatWy = ORIGIN_Y + (lg.gy + 0.82) * CELL_H;
    items.push(makePropItem({
      id: "studio_cat_sleep",
      propKind: "studio_cat_sleep",
      propId: "studio_cat_sleep",
      wx: sleepCatWx,
      wy: sleepCatWy,
      sortY: sleepCatWy,
      subLayer: 2,
      targetW: 44,
      maxH: 30,
      shadowRx: 16,
      shadowRy: 5,
    }));
  }

  // 5. Rolling Star Whiteboard & Trophy Display Shelf (matched 94px architectural cabinet height to bookshelf_tall!)
  if (layout.whiteboard) {
    const wb = layout.whiteboard;
    const wbWx = ORIGIN_X + (wb.gx + wb.gw * 0.5) * CELL_W;
    const wbWy = ORIGIN_Y + (wb.gy + 0.90) * CELL_H;
    items.push(makePropItem({
      id: "whiteboard",
      propKind: "whiteboard",
      propId: "whiteboard",
      wx: wbWx,
      wy: wbWy,
      sortY: wbWy,
      subLayer: 1,
      targetW: 92,
      maxH: 94,
      shadowRx: 40,
      shadowRy: 9,
      extra: wb,
    }));
  }

  if (layout.trophyShelf) {
    const ts = layout.trophyShelf;
    const tsWx = ORIGIN_X + (ts.gx + ts.gw * 0.5) * CELL_W;
    const tsWy = ORIGIN_Y + (ts.gy + 0.90) * CELL_H;
    items.push(makePropItem({
      id: "trophy_shelf",
      propKind: "trophy_shelf",
      propId: "trophy_shelf",
      wx: tsWx,
      wy: tsWy,
      sortY: tsWy,
      subLayer: 1,
      targetW: 94,
      targetH: 94,
      maxH: 96,
      shadowRx: 40,
      shadowRy: 9,
      extra: ts,
    }));
  }

  // 6. Arched Floor Lamp
  if (layout.decor?.floorLamp) {
    const fl = layout.decor.floorLamp;
    const flWx = ORIGIN_X + (fl.gx + 0.5) * CELL_W;
    const flWy = ORIGIN_Y + (fl.gy + 0.82) * CELL_H;
    items.push(makePropItem({
      id: "floor_lamp",
      propKind: "floor_lamp",
      propId: "floor_lamp",
      wx: flWx,
      wy: flWy,
      sortY: flWy,
      subLayer: 2,
      targetW: 84,
      maxH: 98,
      shadowRx: 16,
      shadowRy: 6,
      extra: fl,
    }));
  }

  // 7. East-Wing Bedroom Annex: Split Bed Frames (sub 1) + Bed Duvets (sub 3) + Nightstands + Doorway Curtain
  if (layout.bedroom) {
    const br = layout.bedroom;
    for (let i = 0; i < br.beds.length; i++) {
      const bed = br.beds[i];
      const anchor = getMangaBedAnchors25D(bed);
      items.push(makePropItem({
        id: `${bed.id}_frame`,
        propKind: "bed_frame",
        propId: "bed_frame",
        wx: anchor.wx,
        wy: anchor.wy,
        sortY: anchor.frameSortY,
        subLayer: 1,
        targetW: anchor.bedW,
        maxH: anchor.bedH,
        shadowRx: 28,
        shadowRy: 10,
        extra: { bed, anchor },
      }));
      items.push(makePropItem({
        id: `${bed.id}_duvet`,
        propKind: "bed_duvet",
        propId: "bed_duvet",
        wx: anchor.wx,
        wy: anchor.wy - 5,
        sortY: anchor.duvetSortY,
        subLayer: 3,
        targetW: anchor.bedW,
        maxH: 54,
        shadowRx: 0,
        shadowRy: 0,
        extra: { bed, anchor },
      }));
    }

    for (let i = 0; i < br.nightstands.length; i++) {
      const ns = br.nightstands[i];
      const nsWx = ORIGIN_X + (ns.gx + 0.5) * CELL_W;
      const nsWy = ORIGIN_Y + (ns.gy + 1.05) * CELL_H;
      items.push(makePropItem({
        id: ns.id,
        propKind: "nightstand",
        propId: "nightstand",
        wx: nsWx,
        wy: nsWy,
        sortY: ORIGIN_Y + (ns.gy + 0.92) * CELL_H,
        subLayer: 1,
        targetW: 38,
        maxH: 50,
        shadowRx: 15,
        shadowRy: 6,
        extra: ns,
      }));
    }

    // Soft linen doorway curtain valence across the annex threshold (gx=37, gy=8..9)
    if (br.door) {
      const doorWx = ORIGIN_X + (br.door.gx + 0.45) * CELL_W;
      const doorWy = ORIGIN_Y + (br.door.gy + 0.25) * CELL_H;
      items.push(makePropItem({
        id: "bedroom_curtain",
        propKind: "bedroom_curtain",
        wx: doorWx,
        wy: doorWy,
        sortY: ORIGIN_Y + (br.door.gy + br.door.width - 0.1) * CELL_H,
        subLayer: 3,
        targetW: 26,
        maxH: 76,
        shadowRx: 0,
        shadowRy: 0,
        extra: br.door,
      }));
    }
  }

  // 8. Potted Plants (4 Botanical Varieties: monstera, fiddle, olive, bamboo — kept strictly inside inner floor [278, 1490]!)
  const plants = layout.plants || [];
  for (let i = 0; i < plants.length; i++) {
    const pl = plants[i];
    const kind = pl.kind || "monstera";
    let plWx = ORIGIN_X + (pl.gx + 0.5) * CELL_W;
    if (pl.gx <= 1.5) plWx = Math.max(278, plWx);
    else if (pl.gx >= 35.5) plWx = Math.min(1490, plWx);
    const plWy = ORIGIN_Y + (pl.gy + 0.85) * CELL_H;
    const sc = clamp(Number(pl.scale) || 1, 0.82, 1.2);
    items.push(makePropItem({
      id: pl.id,
      propKind: "plant",
      propId: `plant_${kind}`,
      wx: plWx,
      wy: plWy,
      sortY: plWy,
      subLayer: 1,
      targetH: Math.round(76 * sc),
      targetW: Math.round(58 * sc),
      maxH: Math.round(88 * sc),
      shadowRx: Math.round(16 * sc),
      shadowRy: Math.round(6 * sc),
      extra: pl,
    }));
  }

  // 9. Handcrafted Studio Storytelling Props (Tall Bookshelf, Filing Cabinet, Coat/Parcel Rack)
  const accents = buildArchetypeAccentProps(layout);
  for (let i = 0; i < accents.length; i++) {
    const ac = accents[i];
    const wx = ORIGIN_X + ac.gx * CELL_W;
    const wy = ORIGIN_Y + (ac.gy + 0.86) * CELL_H;
    items.push(makePropItem({
      id: `${ac.propId}_${i}`,
      propKind: ac.propKind,
      propId: ac.propId,
      wx,
      wy,
      sortY: wy,
      subLayer: 1,
      targetW: ac.targetW,
      targetH: ac.targetH || 0,
      maxH: ac.maxH,
      shadowRx: ac.targetW * 0.40,
      shadowRy: 7,
    }));
  }

  // 10. Living Studio Orange Cat #2: Perched adorably on the sunny north windowsill!
  const catSitGx = layout.archetypeId === "panoramic" ? 18.2 : 9.4;
  const catSitWx = ORIGIN_X + catSitGx * CELL_W;
  const catSitWy = ORIGIN_Y + 4.92 * CELL_H; // right on the sunlit north sill (y ≈ 335)
  items.push(makePropItem({
    id: "studio_cat_sit",
    propKind: "studio_cat_sit",
    propId: "studio_cat_sit",
    wx: catSitWx,
    wy: catSitWy,
    sortY: catSitWy,
    subLayer: 2,
    targetW: 32,
    maxH: 42,
    shadowRx: 12,
    shadowRy: 4,
  }));

  return items;
}

export function collectMangaSceneProps25D(layout, state = {}, outList = []) {
  if (!layout) return outList;
  let cached = layoutPropCache.get(layout);
  if (!cached) {
    cached = buildStaticPropsForLayout(layout);
    layoutPropCache.set(layout, cached);
  }
  const occupiedSlots = state?.occupiedSlots;
  for (let i = 0; i < cached.length; i++) {
    const item = cached[i];
    if (item.occupancyMode !== "always" && item.slotId) {
      const isOcc = Boolean(occupiedSlots && typeof occupiedSlots.has === "function" && occupiedSlots.has(item.slotId));
      if (item.occupancyMode === "occupied" && !isOcc) continue;
      if (item.occupancyMode === "unoccupied" && isOcc) continue;
    }
    outList.push(item);
  }
  return outList;
}

// ============================================================================
// 3. Illustrated Prop Blitter + Hand-Inked Manga Vector Fallbacks
// ============================================================================

function drawDirectionalGroundShadow(ctx, item, ds = 1) {
  const rx = (item.shadowRx || 0) * ds;
  const ry = (item.shadowRy || 0) * ds;
  if (!(rx > 0) || !(ry > 0)) return;
  const wx = item.wx;
  const wy = item.wy + (item.shadowOffY || 0);

  // Subtle, soft warm-espresso manga architectural grounding directly beneath furniture bases & feet (ZERO shadowBlur!)
  if (item.propKind === "desk") {
    const hw = rx;
    // Soft rounded floor ambient shadow directly beneath desk footprint
    ctx.fillStyle = "rgba(38, 30, 26, 0.075)";
    ctx.beginPath();
    ctx.ellipse(wx + 1.5 * ds, wy + 1.2 * ds, hw * 0.96, ry * 0.88, 0, 0, Math.PI * 2);
    ctx.fill();

    // Soft contact grounding ovals directly under left & right desk leg feet
    ctx.fillStyle = "rgba(32, 24, 20, 0.115)";
    ctx.beginPath();
    ctx.ellipse(wx - hw * 0.80 + 0.8 * ds, wy + 0.5 * ds, 9 * ds, 3.0 * ds, 0, 0, Math.PI * 2);
    ctx.ellipse(wx + hw * 0.80 + 0.8 * ds, wy + 0.5 * ds, 9 * ds, 3.0 * ds, 0, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  if (
    item.propKind === "swivel_chair" ||
    item.propKind === "swivel_chair_back" ||
    item.propKind === "swivel_chair_seat" ||
    item.propKind === "meeting_chair" ||
    item.propKind === "meeting_chair_back" ||
    item.propKind === "bistro_chair"
  ) {
    // Soft elliptical chair base grounding shadow
    ctx.fillStyle = "rgba(38, 30, 26, 0.085)";
    ctx.beginPath();
    ctx.ellipse(wx + 1.6 * ds, wy + 1.2 * ds, rx * 0.96, ry * 0.92, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "rgba(32, 24, 20, 0.11)";
    ctx.beginPath();
    ctx.ellipse(wx + 0.6 * ds, wy + 0.4 * ds, rx * 0.64, ry * 0.62, 0, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  // All other furniture/plants/props: clean soft 2-tier warm-espresso contact shadow
  ctx.fillStyle = "rgba(38, 30, 26, 0.08)";
  ctx.beginPath();
  ctx.ellipse(wx + 1.8 * ds, wy + 1.2 * ds, rx * 0.95, ry * 0.90, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "rgba(32, 24, 20, 0.095)";
  ctx.beginPath();
  ctx.ellipse(wx + 0.6 * ds, wy + 0.4 * ds, rx * 0.64, ry * 0.60, 0, 0, Math.PI * 2);
  ctx.fill();
}

const PROP_METRICS_SCRATCH = { drawW: 0, drawH: 0, ax: 0.5, ay: 0.98 };

function drawSpriteProp(ctx, item, entry, scaleX = 1, scaleY = 1) {
  const img = entry.img;
  const meta = entry.meta;
  const sx = Number.isFinite(entry.sx) ? entry.sx : 0;
  const sy = Number.isFinite(entry.sy) ? entry.sy : 0;
  const sw = Number.isFinite(entry.sw) && entry.sw > 0 ? entry.sw : (img.naturalWidth || 1);
  const sh = Number.isFinite(entry.sh) && entry.sh > 0 ? entry.sh : (img.naturalHeight || 1);
  const imgW = entry.origWidth || meta?.width || sw;
  const imgH = entry.origHeight || meta?.height || sh;
  const rawAx = entry.anchorX ?? meta?.anchorX;
  const rawAy = entry.anchorY ?? meta?.anchorY;
  const ax = rawAx != null ? (rawAx > 1 ? rawAx / imgW : rawAx) : 0.5;
  const ay = rawAy != null ? (rawAy > 1 ? rawAy / imgH : rawAy) : 0.98;
  const natAspect = imgW / Math.max(1, imgH);

  let drawW;
  let drawH;
  if (item.targetH > 0) {
    // Height-driven scaling (ideal for plants of varied widths!)
    drawH = item.targetH;
    drawW = drawH * natAspect;
    if (item.maxH > 0 && drawH > item.maxH) {
      drawH = item.maxH;
      drawW = drawH * natAspect;
    }
  } else {
    drawW = item.targetW || 64;
    drawH = drawW / natAspect;
    if (item.maxH > 0 && drawH > item.maxH) {
      drawH = item.maxH;
      drawW = drawH * natAspect;
    }
  }

  ctx.save();
  ctx.translate(item.wx, item.wy);
  if (item.flipX) ctx.scale(-scaleX, scaleY);
  else if (scaleX !== 1 || scaleY !== 1) ctx.scale(scaleX, scaleY);
  ctx.drawImage(img, sx, sy, sw, sh, -drawW * ax, -drawH * ay, drawW, drawH);
  ctx.restore();

  PROP_METRICS_SCRATCH.drawW = drawW;
  PROP_METRICS_SCRATCH.drawH = drawH;
  PROP_METRICS_SCRATCH.ax = ax;
  PROP_METRICS_SCRATCH.ay = ay;
  return PROP_METRICS_SCRATCH;
}

function drawGlassWallH(ctx, ex, _themeColors) {
  const { x0, x1, y, height, isSouth, handleSide } = ex;
  const w = x1 - x0;
  const topY = y - height;
  // Sleek modern charcoal-anodized architectural aluminum office glass partition
  const frameDark = "#334155";
  const frameMid = "#526072";
  const frameHighlight = "rgba(226, 232, 240, 0.52)";

  // Subtle floor track grounding strip
  ctx.fillStyle = "rgba(32, 28, 26, 0.09)";
  ctx.fillRect(x0, y - 1, w, 4);

  // Translucent cool architectural tempered glass pane
  ctx.fillStyle = isSouth ? "rgba(212, 234, 248, 0.14)" : "rgba(212, 234, 248, 0.18)";
  ctx.fillRect(x0, topY, w, height);

  // Subtle translucent frosted architectural privacy band across mid-glass
  const frostY = topY + Math.round(height * 0.36);
  const frostH = Math.max(6, Math.round(height * 0.22));
  ctx.fillStyle = isSouth ? "rgba(246, 250, 254, 0.26)" : "rgba(246, 250, 254, 0.32)";
  ctx.fillRect(x0 + 2, frostY, Math.max(2, w - 4), frostH);
  ctx.fillStyle = "rgba(255, 255, 255, 0.44)";
  ctx.fillRect(x0 + 2, frostY - 1, Math.max(2, w - 4), 1);
  ctx.fillRect(x0 + 2, frostY + frostH, Math.max(2, w - 4), 1);

  // Crisp subtle diagonal glass reflection streaks
  ctx.save();
  ctx.beginPath();
  ctx.rect(x0, topY, w, height);
  ctx.clip();
  ctx.fillStyle = "rgba(255, 255, 255, 0.14)";
  for (let gx = x0 + 26; gx < x1; gx += 84) {
    ctx.beginPath();
    ctx.moveTo(gx, topY);
    ctx.lineTo(gx + 10, topY);
    ctx.lineTo(gx - 5, y);
    ctx.lineTo(gx - 13, y);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();

  // Crisp anodized aluminum floor track channel & slim top rail
  ctx.fillStyle = frameMid;
  ctx.fillRect(x0, y - 4.5, w, 4.5);
  ctx.fillStyle = frameDark;
  ctx.fillRect(x0, topY, w, 2.5);
  ctx.fillStyle = frameHighlight;
  ctx.fillRect(x0 + 1, topY + 0.8, Math.max(1, w - 2), 1.0);
  ctx.fillRect(x0 + 1, y - 4.0, Math.max(1, w - 2), 0.9);

  // Crisp outer aluminum frame
  ctx.strokeStyle = frameDark;
  ctx.lineWidth = 1.6;
  ctx.strokeRect(x0, topY, w, height);

  // Slender vertical aluminum mullions
  const panels = Math.max(1, Math.round(w / 82));
  ctx.strokeStyle = frameMid;
  ctx.lineWidth = 1.3;
  ctx.beginPath();
  for (let i = 1; i < panels; i++) {
    const mx = x0 + (w * i) / panels;
    ctx.moveTo(mx, topY);
    ctx.lineTo(mx, y);
  }
  ctx.stroke();

  // Brushed stainless-steel sliding glass door pull handle beside doorway
  if ((handleSide === "left" || handleSide === "right") && w >= 20) {
    const hx = handleSide === "right" ? x1 - 7.0 : x0 + 5.0;
    const hy = topY + Math.round(height * 0.24);
    const hh = Math.max(11, Math.round(height * 0.44));
    ctx.fillStyle = "#64748b";
    ctx.fillRect(hx - 1.0, hy + 1.5, 4.0, 1.6);
    ctx.fillRect(hx - 1.0, hy + hh - 3.2, 4.0, 1.6);
    ctx.fillStyle = "#cbd5e1";
    ctx.fillRect(hx, hy, 2.2, hh);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(hx + 0.4, hy + 0.8, 0.8, hh - 1.6);
    ctx.strokeStyle = frameDark;
    ctx.lineWidth = 0.7;
    ctx.strokeRect(hx, hy, 2.2, hh);
  }
}

function drawGlassWallV(ctx, ex, _themeColors) {
  const { x, y0, y1, isFirst, isLast, northH = 28, southH = 28 } = ex;
  const frameDark = "#334155";
  const frameMid = "#526072";
  const segH = y1 - y0;

  // Non-overlapping edge-on aluminum floor track anchored cleanly along the meeting carpet side edge
  ctx.fillStyle = "rgba(32, 28, 26, 0.08)";
  ctx.fillRect(x - 1.5, y0, 5, segH);

  ctx.fillStyle = frameMid;
  ctx.fillRect(x - 2.5, y0, 5, segH);

  // Subtle inner edge-on tempered glass glint strip down the center of the aluminum channel
  ctx.fillStyle = "rgba(218, 238, 250, 0.72)";
  ctx.fillRect(x - 0.9, y0, 1.8, segH);

  // Crisp parallel vertical frame rails (left & right edges of channel, zero horizontal seams between segments!)
  ctx.strokeStyle = frameDark;
  ctx.lineWidth = 1.1;
  ctx.beginPath();
  ctx.moveTo(x - 2.5, y0); ctx.lineTo(x - 2.5, y1);
  ctx.moveTo(x + 2.5, y0); ctx.lineTo(x + 2.5, y1);
  ctx.stroke();

  // Crisp vertical corner mullion posts joining seamlessly to the north & south horizontal glass walls
  if (isFirst) {
    ctx.fillStyle = frameMid;
    ctx.fillRect(x - 2.5, y0 - northH, 5, northH);
    ctx.strokeStyle = frameDark;
    ctx.lineWidth = 1.3;
    ctx.strokeRect(x - 2.5, y0 - northH, 5, northH);
  }
  if (isLast) {
    ctx.fillStyle = frameMid;
    ctx.fillRect(x - 2.5, y1 - southH, 5, southH);
    ctx.strokeStyle = frameDark;
    ctx.lineWidth = 1.3;
    ctx.strokeRect(x - 2.5, y1 - southH, 5, southH);
  }
}

function drawBedroomDoorCurtain(ctx, ex, layout) {
  const x = ORIGIN_X + (ex.gx + 0.12) * CELL_W;
  const y0 = ORIGIN_Y + ex.gy * CELL_H;
  const h = ex.width * CELL_H;
  const col = layout?.bedroom?.palette?.curtain || "#f1e8da";
  const accent = layout?.bedroom?.palette?.wallAccent || "#c5a77e";

  // Wooden lintel rod
  ctx.fillStyle = accent;
  ctx.strokeStyle = MANGA_INK;
  ctx.lineWidth = 1.4;
  ctx.fillRect(x - 4, y0 - 26, 12, 5);
  ctx.strokeRect(x - 4, y0 - 26, 12, 5);

  // Soft tied-back top linen valence drape framing doorway without obscuring walkthrough
  ctx.fillStyle = col;
  ctx.beginPath();
  ctx.moveTo(x - 2, y0 - 21);
  ctx.lineTo(x + 12, y0 - 21);
  ctx.quadraticCurveTo(x + 14, y0 + 2, x + 2, y0 + 10);
  ctx.lineTo(x - 2, y0 + 8);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Lower gentle side tie-back fold
  ctx.beginPath();
  ctx.moveTo(x - 2, y0 + h - 14);
  ctx.quadraticCurveTo(x + 10, y0 + h - 6, x + 6, y0 + h + 2);
  ctx.lineTo(x - 2, y0 + h + 2);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
}

function drawTrophyShelfSparklesAndHits(ctx, item, layout, state, renderedMetrics) {
  const trophies = state?.trophies;
  if (!Array.isArray(trophies) || trophies.length === 0) return;

  const drawW = renderedMetrics ? renderedMetrics.drawW : 65;
  const drawH = renderedMetrics ? renderedMetrics.drawH : 94;
  const left = item.wx - drawW * (renderedMetrics ? renderedMetrics.ax : 0.5);
  const top = item.wy - drawH * (renderedMetrics ? renderedMetrics.ay : 0.98);
  const simTime = Number(state?.simTime) || 0;
  const reducedMotion = Boolean(state?.reducedMotion);
  const hasSprite = Boolean(renderedMetrics);
  const hitOut = Array.isArray(state?.trophyWorldHits) ? state.trophyWorldHits : null;

  const maxSlots = Math.min(8, trophies.length);
  const colFracs = [0.24, 0.50, 0.76, 0.24];
  const rowFracs = [0.28, 0.53, 0.77];
  const badgeColors = ["#f59e0b", "#38bdf8", "#a855f7", "#10b981", "#f43f5e", "#eab308", "#6366f1", "#fb923c"];

  for (let i = 0; i < maxSlots; i++) {
    const tr = trophies[i];
    const col = i % 3;
    const row = Math.min(2, Math.floor(i / 3));
    const tx = left + drawW * colFracs[col];
    const ty = top + drawH * rowFracs[row];

    if (hitOut) {
      hitOut.push({ index: i, trophy: tr, wx: tx, wy: ty, radius: 13 });
    }

    if (!hasSprite) {
      // Fallback miniature hand-inked golden trophy cup
      const colHex = tr?.color || badgeColors[i % badgeColors.length];
      ctx.fillStyle = colHex;
      ctx.strokeStyle = MANGA_INK;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(tx, ty - 2, 5.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#7c5838";
      ctx.fillRect(tx - 4, ty + 3, 8, 3);
    }

    // Subtle 4-point manga sparkle glint on earned trophies
    const pulse = reducedMotion ? 0.7 : 0.4 + 0.6 * Math.sin(simTime * 2.4 + i * 1.4);
    if (pulse > 0.55) {
      const s = 3.5 + (pulse - 0.55) * 4.5;
      ctx.fillStyle = `rgba(255, 248, 206, ${(0.55 + pulse * 0.4).toFixed(2)})`;
      ctx.fillRect(tx - s, ty - 7.5, s * 2, 1.3);
      ctx.fillRect(tx - 0.65, ty - 7.5 - s, 1.3, s * 2);
    }
  }
}

function drawMangaVectorFallbackProp(ctx, item, layout) {
  const c = layout?.theme?.colors || {};
  const wx = item.wx;
  const wy = item.wy;
  const deskTop = c.deskTop || "#e4c99e";
  const deskEdge = c.deskEdge || "#b89668";
  const wood = c.tableWood || "#8d6846";
  const sofa = c.sofaMain || "#e2c39a";
  const sofaDeep = c.sofaDeep || "#be986a";
  const brass = c.brass || "#d4a456";

  ctx.save();
  ctx.strokeStyle = MANGA_INK;
  ctx.lineWidth = 1.6;
  ctx.lineJoin = "round";

  switch (item.propKind) {
    case "desk": {
      const w = 104, h = 44;
      // Legs
      ctx.fillStyle = deskEdge;
      ctx.fillRect(wx - w * 0.46, wy - 28, 7, 28);
      ctx.strokeRect(wx - w * 0.46, wy - 28, 7, 28);
      ctx.fillRect(wx + w * 0.46 - 7, wy - 28, 7, 28);
      ctx.strokeRect(wx + w * 0.46 - 7, wy - 28, 7, 28);
      // Tabletop surface
      ctx.fillStyle = deskTop;
      ctx.fillRect(wx - w * 0.5, wy - h, w, 24);
      ctx.strokeRect(wx - w * 0.5, wy - h, w, 24);
      // Monitor
      ctx.fillStyle = "#3a4556";
      ctx.fillRect(wx - 22, wy - h - 24, 44, 26);
      ctx.strokeRect(wx - 22, wy - h - 24, 44, 26);
      ctx.fillStyle = "#d9ecff";
      ctx.fillRect(wx - 19, wy - h - 21, 38, 20);
      break;
    }
    case "swivel_chair":
    case "swivel_chair_seat":
    case "swivel_chair_back":
    case "meeting_chair":
    case "meeting_chair_seat":
    case "meeting_chair_back":
    case "bistro_chair": {
      // Casters / legs
      ctx.fillStyle = "#524648";
      ctx.fillRect(wx - 2, wy - 16, 4, 14);
      ctx.fillRect(wx - 12, wy - 4, 24, 4);
      // Curved teal/wood backrest
      ctx.fillStyle = "#5b8d8b";
      ctx.beginPath();
      ctx.roundRect?.(wx - 15, wy - 42, 30, 26, 6) ?? ctx.rect(wx - 15, wy - 42, 30, 26);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = wood;
      ctx.fillRect(wx - 14, wy - 26, 28, 10);
      ctx.strokeRect(wx - 14, wy - 26, 28, 10);
      break;
    }
    case "coffee_counter":
    case "snack_credenza": {
      const w = item.targetW || 196;
      const h = 54;
      ctx.fillStyle = c.counterFront || "#9c724b";
      ctx.fillRect(wx - w * 0.5, wy - h + 14, w, h - 14);
      ctx.strokeRect(wx - w * 0.5, wy - h + 14, w, h - 14);
      // Terrazzo top
      ctx.fillStyle = c.terrazzoBase || "#f6f1e7";
      ctx.fillRect(wx - w * 0.5 - 3, wy - h, w + 6, 16);
      ctx.strokeRect(wx - w * 0.5 - 3, wy - h, w + 6, 16);
      // Brass espresso machine accent
      ctx.fillStyle = brass;
      ctx.fillRect(wx - w * 0.34, wy - h - 24, 38, 24);
      ctx.strokeRect(wx - w * 0.34, wy - h - 24, 38, 24);
      break;
    }
    case "bar_stool": {
      ctx.strokeStyle = MANGA_INK;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(wx - 8, wy); ctx.lineTo(wx - 5, wy - 28);
      ctx.moveTo(wx + 8, wy); ctx.lineTo(wx + 5, wy - 28);
      ctx.stroke();
      ctx.fillStyle = wood;
      ctx.beginPath();
      ctx.ellipse(wx, wy - 30, 12, 6, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case "bistro_table": {
      ctx.fillStyle = "#484246";
      ctx.fillRect(wx - 3, wy - 36, 6, 36);
      ctx.fillStyle = "#f4eee2";
      ctx.beginPath();
      ctx.ellipse(wx, wy - 38, 28, 13, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case "sofa": {
      const w = 148, h = 52;
      ctx.fillStyle = sofaDeep;
      ctx.fillRect(wx - w * 0.5, wy - h, w, h - 4);
      ctx.strokeRect(wx - w * 0.5, wy - h, w, h - 4);
      ctx.fillStyle = sofa;
      ctx.fillRect(wx - w * 0.44, wy - h + 14, w * 0.88, h - 22);
      ctx.strokeRect(wx - w * 0.44, wy - h + 14, w * 0.88, h - 22);
      break;
    }
    case "coffee_table": {
      const w = 80, h = 24;
      ctx.fillStyle = wood;
      ctx.fillRect(wx - w * 0.44, wy - 14, 5, 14);
      ctx.fillRect(wx + w * 0.44 - 5, wy - 14, 5, 14);
      ctx.fillStyle = deskTop;
      ctx.fillRect(wx - w * 0.5, wy - h, w, 14);
      ctx.strokeRect(wx - w * 0.5, wy - h, w, 14);
      break;
    }
    case "pouf": {
      ctx.fillStyle = c.pillowA || "#d47452";
      ctx.beginPath();
      ctx.ellipse(wx, wy - 10, 16, 11, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case "meeting_table": {
      const w = 144, h = 42;
      ctx.fillStyle = wood;
      ctx.fillRect(wx - w * 0.34, wy - 20, 8, 20);
      ctx.fillRect(wx + w * 0.34 - 8, wy - 20, 8, 20);
      ctx.fillStyle = deskTop;
      ctx.beginPath();
      ctx.ellipse(wx, wy - h * 0.65, w * 0.5, 20, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case "whiteboard":
    case "sprint_board": {
      const w = item.propKind === "whiteboard" ? 96 : 74;
      const h = 68;
      ctx.fillStyle = "#524c50";
      ctx.fillRect(wx - w * 0.42, wy - 18, 4, 18);
      ctx.fillRect(wx + w * 0.42 - 4, wy - 18, 4, 18);
      ctx.fillStyle = "#fdfcf9";
      ctx.fillRect(wx - w * 0.5, wy - h - 10, w, h - 10);
      ctx.strokeRect(wx - w * 0.5, wy - h - 10, w, h - 10);
      // Sticky notes
      ctx.fillStyle = "#fde047"; ctx.fillRect(wx - 22, wy - h + 2, 12, 12);
      ctx.fillStyle = "#f9a8d4"; ctx.fillRect(wx - 6, wy - h + 4, 12, 12);
      ctx.fillStyle = "#7dd3fc"; ctx.fillRect(wx + 10, wy - h + 2, 12, 12);
      break;
    }
    case "trophy_shelf":
    case "bookshelf": {
      const w = item.propKind === "trophy_shelf" ? 76 : 64;
      const h = 94;
      ctx.fillStyle = wood;
      ctx.fillRect(wx - w * 0.5, wy - h, w, h);
      ctx.strokeRect(wx - w * 0.5, wy - h, w, h);
      ctx.fillStyle = "#6e4f36";
      for (let r = 0; r < 3; r++) {
        ctx.fillRect(wx - w * 0.44, wy - h + 10 + r * 26, w * 0.88, 19);
      }
      break;
    }
    case "filing_cabinet": {
      ctx.fillStyle = "#c9c3b8";
      ctx.fillRect(wx - 16, wy - 56, 32, 56);
      ctx.strokeRect(wx - 16, wy - 56, 32, 56);
      ctx.beginPath();
      ctx.moveTo(wx - 14, wy - 37); ctx.lineTo(wx + 14, wy - 37);
      ctx.moveTo(wx - 14, wy - 18); ctx.lineTo(wx + 14, wy - 18);
      ctx.stroke();
      break;
    }
    case "coat_rack": {
      ctx.fillStyle = wood;
      ctx.fillRect(wx - 2, wy - 76, 4, 74);
      ctx.strokeRect(wx - 2, wy - 76, 4, 74);
      ctx.fillStyle = "#d9a66b";
      ctx.fillRect(wx + 6, wy - 20, 18, 18);
      ctx.strokeRect(wx + 6, wy - 20, 18, 18);
      break;
    }
    case "floor_lamp": {
      ctx.strokeStyle = MANGA_INK;
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.moveTo(wx, wy);
      ctx.lineTo(wx, wy - 86);
      ctx.quadraticCurveTo(wx + 10, wy - 102, wx + 22, wy - 86);
      ctx.stroke();
      ctx.fillStyle = "#fff1d0";
      ctx.beginPath();
      ctx.arc(wx + 22, wy - 82, 12, Math.PI, 0);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      break;
    }
    case "bed_frame": {
      const bPal = layout?.bedroom?.palette;
      const bw = 56, bh = 78;
      // Headboard + wooden frame
      ctx.fillStyle = bPal?.bedWood || "#b0865a";
      ctx.fillRect(wx - bw * 0.5, wy - bh, bw, bh);
      ctx.strokeRect(wx - bw * 0.5, wy - bh, bw, bh);
      // Cream mattress
      ctx.fillStyle = bPal?.mattress || "#faf5eb";
      ctx.fillRect(wx - bw * 0.44, wy - bh + 12, bw * 0.88, bh - 18);
      ctx.strokeRect(wx - bw * 0.44, wy - bh + 12, bw * 0.88, bh - 18);
      // Fluffy top pillow
      ctx.fillStyle = bPal?.pillow || "#ffffff";
      ctx.fillRect(wx - 15, wy - bh + 15, 30, 15);
      ctx.strokeRect(wx - 15, wy - bh + 15, 30, 15);
      break;
    }
    case "bed_duvet": {
      const bPal = layout?.bedroom?.palette;
      const bIdx = item.extra?.bed?.blanketColorIndex ?? 0;
      const col = bPal?.blankets?.[bIdx % 4] || "#8ea9bd";
      const bw = 54, dh = 46;
      ctx.fillStyle = col;
      ctx.fillRect(wx - bw * 0.5, wy - dh - 2, bw, dh);
      ctx.strokeRect(wx - bw * 0.5, wy - dh - 2, bw, dh);
      // Folded cuff at top
      ctx.fillStyle = "rgba(255, 255, 255, 0.34)";
      ctx.fillRect(wx - bw * 0.5, wy - dh - 2, bw, 9);
      ctx.strokeRect(wx - bw * 0.5, wy - dh - 2, bw, 9);
      break;
    }
    case "nightstand": {
      ctx.fillStyle = layout?.bedroom?.palette?.bedWood || "#a88058";
      ctx.fillRect(wx - 16, wy - 34, 32, 34);
      ctx.strokeRect(wx - 16, wy - 34, 32, 34);
      // Cozy bedside lamp
      ctx.fillStyle = "#ffda8c";
      ctx.beginPath();
      ctx.arc(wx, wy - 44, 9, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case "plant": {
      // Terracotta pot + lush manga leaves
      ctx.fillStyle = "#c97b56";
      ctx.beginPath();
      ctx.moveTo(wx - 12, wy - 20);
      ctx.lineTo(wx + 12, wy - 20);
      ctx.lineTo(wx + 9, wy);
      ctx.lineTo(wx - 9, wy);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#5b8e5e";
      ctx.beginPath();
      ctx.arc(wx, wy - 42, 18, 0, Math.PI * 2);
      ctx.arc(wx - 12, wy - 34, 13, 0, Math.PI * 2);
      ctx.arc(wx + 12, wy - 34, 13, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case "studio_cat_sleep":
    case "studio_cat_sit": {
      ctx.fillStyle = "#e89c52";
      ctx.beginPath();
      ctx.ellipse(wx, wy - 10, 15, 10, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(wx + 8, wy - 16, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      break;
    }
    default:
      break;
  }

  ctx.restore();
}

export function drawMangaProp25D(ctx, item, layoutOrState, maybeState) {
  if (!item) return;
  // Support both `(ctx, item, layout, state)` AND `(ctx, item, state)`
  const hasLayout = Boolean(layoutOrState && (layoutOrState.desks || layoutOrState.theme || layoutOrState.archetypeId));
  const layout = hasLayout ? layoutOrState : null;
  const state = hasLayout ? (maybeState || {}) : (layoutOrState || {});

  // Special architectural overlays (translucent glass partitions & bedroom doorway curtain)
  if (item.propKind === "glass_wall_h") {
    drawGlassWallH(ctx, item.extra, layout?.theme?.colors);
    return;
  }
  if (item.propKind === "glass_wall_v") {
    drawGlassWallV(ctx, item.extra, layout?.theme?.colors);
    return;
  }
  if (item.propKind === "bedroom_curtain") {
    drawBedroomDoorCurtain(ctx, item.extra, layout);
    return;
  }

  const isOccupiedSlot = Boolean(
    item.slotId &&
    state?.occupiedSlots &&
    typeof state.occupiedSlots.has === "function" &&
    state.occupiedSlots.has(item.slotId),
  );
  const prevAlpha = ctx.globalAlpha;
  // Subtly quiet unoccupied workstations & empty desk chairs so occupied active desks draw the eye immediately
  if (item.propKind === "desk" && item.slotId && !isOccupiedSlot) {
    ctx.globalAlpha = prevAlpha * 0.88;
  } else if (item.propKind === "swivel_chair" && item.occupancyMode === "unoccupied") {
    ctx.globalAlpha = prevAlpha * 0.84;
  }

  const ds = Number.isFinite(item.depthScale) && item.depthScale > 0 ? item.depthScale : 1;

  // Directional SE grounded 3D cast shadow beneath every furniture / plant / cat piece
  drawDirectionalGroundShadow(ctx, item, ds);

  // Subtle breathing squash/stretch for living studio orange cats!
  let sx = ds;
  let sy = ds;
  if (item.propKind === "studio_cat_sleep" && !state?.reducedMotion) {
    const breath = Math.sin((Number(state?.simTime) || 0) * 1.9) * 0.032;
    sx = ds * (1 + breath);
    sy = ds * (1 - breath * 0.85);
  } else if (item.propKind === "studio_cat_sit" && !state?.reducedMotion) {
    const bob = Math.sin((Number(state?.simTime) || 0) * 2.4 + 1.1) * 0.018;
    sx = ds * (1 - bob * 0.6);
    sy = ds * (1 + bob);
  }

  const entry = item.propId ? getOffice25DProp(item.propId) : null;
  const hasSprite = Boolean(entry?.img && entry.img.complete && entry.img.naturalWidth > 0);
  let metrics = null;

  if (hasSprite) {
    metrics = drawSpriteProp(ctx, item, entry, sx, sy);
  } else {
    drawMangaVectorFallbackProp(ctx, item, layout);
  }

  // Active occupied workstation: subtle natural monitor luminance (stronger at night) + crisp tiny active LED (ZERO shadowBlur/gradients!)
  if (item.propKind === "desk" && isOccupiedSlot) {
    const nightBoost = clamp(Number(state?.lit?.screenGlow) || 0, 0, 1);
    const drawW = (metrics ? metrics.drawW : 102) * ds;
    const drawH = (metrics ? metrics.drawH : 78) * ds;
    const glowY = item.wy - drawH * 0.58;
    ctx.save();
    ctx.fillStyle = "#38bdf8";
    ctx.globalAlpha = prevAlpha * (0.055 + nightBoost * 0.14);
    ctx.beginPath();
    ctx.ellipse(item.wx, glowY, drawW * 0.34, drawH * 0.15, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#7dd3fc";
    ctx.globalAlpha = prevAlpha * (0.075 + nightBoost * 0.14);
    ctx.beginPath();
    ctx.ellipse(item.wx, glowY - drawH * 0.08, drawW * 0.22, drawH * 0.09, 0, 0, Math.PI * 2);
    ctx.fill();

    // Crisp subtle active mint status LED indicator on desk front edge
    ctx.fillStyle = "#10b981";
    ctx.globalAlpha = prevAlpha * 0.92;
    ctx.beginPath();
    ctx.arc(item.wx + drawW * 0.31, item.wy - drawH * 0.44, 2.2 * ds, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#a7f3d0";
    ctx.beginPath();
    ctx.arc(item.wx + drawW * 0.31 - 0.4 * ds, item.wy - drawH * 0.44 - 0.4 * ds, 0.85 * ds, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  ctx.globalAlpha = prevAlpha;

  // Trophy shelf: interactive trophy sparkle accents & optional world hit recording
  if (item.propKind === "trophy_shelf") {
    drawTrophyShelfSparklesAndHits(ctx, item, layout, state, metrics);
  }
}

// ============================================================================
// 4. Interactive Prop Hit-Boxes (`getMangaInteractivePropBounds25D` & Trophies)
// ============================================================================

const interactiveBoundsCache = new WeakMap();

export function getMangaInteractivePropBounds25D(layout) {
  if (!layout) return [];
  const cached = interactiveBoundsCache.get(layout);
  if (cached) return cached;

  const zoneById = new Map();
  const izList = layout.interactiveZones || [];
  for (let i = 0; i < izList.length; i++) {
    zoneById.set(izList[i].id, izList[i]);
  }

  const bounds = [];
  const pushBox = (id, fallbackZone, fallbackAction, fallbackLabel, fallbackHover, minX, maxX, minY, maxY) => {
    const iz = zoneById.get(id);
    bounds.push({
      id,
      zone: iz?.zone || fallbackZone,
      action: iz?.action || fallbackAction,
      label: iz?.label || fallbackLabel,
      hoverLabel: iz?.hoverLabel || fallbackHover,
      minX,
      maxX,
      minY,
      maxY,
      cx: (minX + maxX) * 0.5,
      cy: (minY + maxY) * 0.5,
      labelY: minY - 6,
      data: iz || null,
    });
  };

  // 1. Frosted Star Whiteboard (`star_map`)
  if (layout.whiteboard) {
    const wb = layout.whiteboard;
    const cx = ORIGIN_X + (wb.gx + wb.gw * 0.5) * CELL_W;
    const wy = ORIGIN_Y + (wb.gy + 0.90) * CELL_H;
    pushBox("whiteboard", "library", "star_map", "星空白板区", "星空白板区 · 群星星图", cx - 48, cx + 48, wy - 96, wy + 8);
  }

  // 2. Sprint Board (`board`)
  if (layout.meetingRoom?.sprintBoard) {
    const sb = layout.meetingRoom.sprintBoard;
    const cx = ORIGIN_X + (sb.gx + 0.5) * CELL_W;
    const wy = ORIGIN_Y + (sb.gy + 0.88) * CELL_H;
    pushBox("sprint_board", "guild_board", "board", "任务看板", "任务看板 · 真实任务板", cx - 40, cx + 40, wy - 82, wy + 8);
  }

  // 3. Glass Strategy Room Conference Table (`territory_map`)
  if (layout.meetingRoom?.table) {
    const tb = layout.meetingRoom.table;
    const cx = ORIGIN_X + tb.gx * CELL_W;
    const wy = ORIGIN_Y + (tb.solidRect.gy + 0.88) * CELL_H;
    pushBox("meeting_room", "guild_board", "territory_map", "玻璃战略室", "玻璃战略室 · 疆域图", cx - 78, cx + 78, wy - 76, wy + 12);
  }

  // 4. Studio Trophy Shelf (`trophies`)
  if (layout.trophyShelf) {
    const ts = layout.trophyShelf;
    const cx = ORIGIN_X + (ts.gx + ts.gw * 0.5) * CELL_W;
    const wy = ORIGIN_Y + (ts.gy + 0.90) * CELL_H;
    pushBox("trophy_shelf", "trophy_shelf", "trophies", "工作室纪念架", "工作室纪念架 · 团队荣誉", cx - 46, cx + 46, wy - 98, wy + 8);
  }

  // 5. Espresso Bar Counter (`tavern`)
  if (layout.espressoBar?.counter) {
    const eb = layout.espressoBar;
    const co = eb.counter;
    const cx = ORIGIN_X + (eb.gx + eb.gw * 0.5) * CELL_W;
    const wy = ORIGIN_Y + (co.gy + 0.94) * CELL_H;
    pushBox("espresso_bar", "tavern", "tavern", "意式咖啡吧", "意式咖啡吧 · 群聊记录", cx - 84, cx + 84, wy - 122, wy + 10);
  }

  interactiveBoundsCache.set(layout, bounds);
  return bounds;
}

export function getMangaTrophyHitPoints25D(layout, trophies = []) {
  if (!layout?.trophyShelf || !Array.isArray(trophies) || trophies.length === 0) return [];
  const ts = layout.trophyShelf;
  const wx = ORIGIN_X + (ts.gx + ts.gw * 0.5) * CELL_W;
  const wy = ORIGIN_Y + (ts.gy + 0.90) * CELL_H;
  const drawW = 65;
  const drawH = 94;
  const left = wx - drawW * 0.5;
  const top = wy - drawH * 0.985;
  const colFracs = [0.24, 0.50, 0.76];
  const rowFracs = [0.28, 0.53, 0.77];

  const hits = [];
  const maxSlots = Math.min(8, trophies.length);
  for (let i = 0; i < maxSlots; i++) {
    const col = i % 3;
    const row = Math.min(2, Math.floor(i / 3));
    hits.push({
      index: i,
      trophy: trophies[i],
      wx: left + drawW * colFracs[col],
      wy: top + drawH * rowFracs[row],
      radius: 13,
    });
  }
  return hits;
}
