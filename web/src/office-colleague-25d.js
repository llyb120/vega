// Pure Canvas 2D 2.5D Manga Diorama Illustrated Colleague Renderer for Vega (「一群一户」).
// Primary renderer blits AI-drawn manga/anime walk-cycle (4x3) and multi-action (4x2) WebP sprite
// sheets at 3/4 diorama scale (~84–94 world px tall, grounded by footY) with crisp comic micro-overlays,
// and falls back cleanly while assets decode or in headless Node tests.
//   - ZERO `ctx.shadowBlur`
//   - ZERO `ctx.createLinearGradient` / `ctx.createRadialGradient`
//   - ZERO per-frame object / array allocations

import {
  getOffice25DCharacterFadeAlpha,
  getOffice25DCharacterSheets,
  getTintedOffice25DCharacterSheets,
  isOffice25DCharacterLoading,
} from "./office-assets-25d.js";
import {
  OFFICE_25D_CHARACTER_IDS,
  resolveCharacterSheetId25D,
  assignDistinctCharacterSheets25D,
  resolveColleaguePalette25D,
  drawColleagueShoe25D,
  drawColleagueLowerGarment25D,
  drawColleagueTorsoOutfit25D,
  drawColleagueBackHair25D,
  drawColleagueFrontHairAndHat25D,
  drawColleagueFaceAccessories25D,
  drawColleagueHeldProp25D,
  drawSleepingHairOnPillow25D,
} from "./office-colleague-25d-wardrobe.js";

export {
  OFFICE_25D_CHARACTER_IDS,
  resolveCharacterSheetId25D,
  assignDistinctCharacterSheets25D,
  resolveColleaguePalette25D,
};

const TWO_PI = Math.PI * 2;
const HALF_PI = Math.PI * 0.5;
const INV_SQRT2 = Math.SQRT1_2;

// Pre-allocated zero-GC scratch object for sprite-sheet frame selection
const SPRITE_FRAME_SCRATCH = {
  img: null,
  meta: null,
  col: 0,
  row: 0,
  mirrorX: 1,
  isAction: false,
};

// Pre-allocated zero-GC scratch object passed to `drawColleagueTorsoOutfit25D`
const TORSO_OPTS = {
  torsoTopY: -28.6,
  hipY: -14.2,
  chestLift: 0,
  leanX: 0,
  flipX: 1,
  isFront: true,
  gender: "male",
  pal: null,
  coat: "hoodie",
  legs: "pants",
  torsoDetail: "",
  roleId: "coder",
  heldProp: null,
  activity: "idle",
};

// Static colors used with `globalAlpha` to avoid per-frame string / object churn
const COL_SHADOW_WARM = "#1c1610";
const COL_SHADOW_DEEP = "#16100b";
const COL_MANGA_INK = "#2d2226";
const COL_MANGA_CREAM = "#fffaf0";
const COL_DUVET_CUFF = "#f7f0e4";
const COL_DUVET_SHADE = "#e5d8c8";
const COL_STEAM_CREAM = "#fffcf5";
const COL_MUSIC_CORAL = "#f45d7e";
const COL_ZZZ_FILL = "#eef4ff";
const COL_SUN_DAY = "#fff4d4";
const COL_SUN_DUSK = "#ffca90";
const COL_NIGHT_SHADE = "#141f3d";
const COL_SCREEN_BOUNCE = "#93c5fd";
const COL_LAMP_WARM = "#ffda88";
const COL_SOCK = "#faf8fc";
const COL_SOCK_SHADE = "#d4d8ec";
const COL_WHITE = "#ffffff";
const COL_URGENT_RED = "#ef4444";
const COL_URGENT_HI = "#fca5a5";
const COL_PIN_AMBER = "#f59e0b";
const COL_MOON_BG = "#1e293b";
const COL_MOON_RIM = "#64748b";
const COL_MOON_GOLD = "#fde047";
const COL_PROG_BG = "#0f172a";
const COL_PROG_FILL = "#38bdf8";
const COL_PROG_HI = "#bae6fd";
const COL_EYE_WHITE = "#ffffff";
const COL_SCLERA_SHADE = "rgba(154, 168, 218, 0.42)";
const COL_PUPIL_DEEP = "#1c1328";
const COL_BLUSH_HATCH = "rgba(242, 102, 126, 0.34)";
const COL_MOUTH_OPEN = "#e2727c";
const COL_MOUTH_TONGUE = "#ffb8c0";
const COL_SWEAT_FILL = "#8ee2ff";
const COL_SWEAT_STROKE = "#3b8ec4";
const COL_SPARKLE_GOLD = "#ffe26a";

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function isStudioResident25D(a) {
  return Boolean(
    !a ||
    a.kind === "resident" ||
    (typeof a.id === "string" && a.id.startsWith("resident:")),
  );
}

function getActorCharacterSheets25D(a, charId) {
  if (isStudioResident25D(a) || !a.hex) {
    return getOffice25DCharacterSheets(charId);
  }
  return getTintedOffice25DCharacterSheets(charId, a.hex);
}

/**
 * Zero-allocation rounded rectangle path helper (4 scalar radii).
 */
function roundedRectPath(ctx, x, y, w, h, tl, tr = tl, br = tl, bl = tr) {
  const maxR = Math.min(Math.abs(w) * 0.5, Math.abs(h) * 0.5);
  const rTL = tl < maxR ? tl : maxR;
  const rTR = tr < maxR ? tr : maxR;
  const rBR = br < maxR ? br : maxR;
  const rBL = bl < maxR ? bl : maxR;
  ctx.beginPath();
  ctx.moveTo(x + rTL, y);
  ctx.lineTo(x + w - rTR, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rTR);
  ctx.lineTo(x + w, y + h - rBR);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rBR, y + h);
  ctx.lineTo(x + rBL, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rBL);
  ctx.lineTo(x, y + rTL);
  ctx.quadraticCurveTo(x, y, x + rTL, y);
  ctx.closePath();
}

/**
 * Draws a tapered 2.5D limb capsule from `(x0, y0)` (radius `r0`) to `(x1, y1)` (radius `r1`)
 * with rounded joint caps, NW->SE directional cel-shading, optional NW highlight sliver, and crisp ink contour.
 * When `openStart` is true, the proximal cap stroke is omitted so sleeves flow seamlessly out of shoulders
 * and lower limbs merge cleanly at elbows/knees with zero dark joint rings.
 * Zero allocations, zero shadowBlur, zero gradients.
 */
export function drawTaperedLimbSegment(
  ctx,
  x0,
  y0,
  x1,
  y1,
  r0,
  r1,
  fillCol,
  shadeCol,
  inkCol,
  hiCol = "",
  openStart = false,
) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);

  if (len < 0.05) {
    const r = r0 > r1 ? r0 : r1;
    ctx.beginPath();
    ctx.arc(x0, y0, r, 0, TWO_PI);
    ctx.fillStyle = fillCol;
    ctx.fill();
    if (inkCol && !openStart) {
      const prevA = ctx.globalAlpha;
      ctx.globalAlpha = prevA * 0.82;
      ctx.strokeStyle = inkCol;
      ctx.lineWidth = 0.92;
      ctx.stroke();
      ctx.globalAlpha = prevA;
    }
    return;
  }

  const invLen = 1 / len;
  const ux = dx * invLen;
  const uy = dy * invLen;
  const ang = Math.atan2(dy, dx);

  // Outer tapered capsule fill
  ctx.beginPath();
  ctx.arc(x0, y0, r0, ang + HALF_PI, ang + Math.PI * 1.5, false);
  ctx.arc(x1, y1, r1, ang - HALF_PI, ang + HALF_PI, false);
  ctx.closePath();
  ctx.fillStyle = fillCol;
  ctx.fill();

  // Compute SE-facing shadow normal (key light NW = (-1,-1), shadow SE = (+1,+1))
  const nx = -uy;
  const ny = ux;
  const dotSE = (nx + ny) * INV_SQRT2;
  const sSign = dotSE >= 0 ? 1 : -1;
  const sx = nx * sSign;
  const sy = ny * sSign;

  // Directional SE shadow band along the shaded half of the limb
  if (shadeCol) {
    const in0 = r0 * 0.14;
    const out0 = r0 * 0.94;
    const in1 = r1 * 0.14;
    const out1 = r1 * 0.94;
    ctx.beginPath();
    ctx.moveTo(x0 + sx * in0, y0 + sy * in0);
    ctx.lineTo(x1 + sx * in1, y1 + sy * in1);
    ctx.lineTo(x1 + sx * out1, y1 + sy * out1);
    ctx.lineTo(x0 + sx * out0, y0 + sy * out0);
    ctx.closePath();
    ctx.fillStyle = shadeCol;
    ctx.fill();
  }

  // Subtle NW-facing sunlit edge highlight sliver
  if (hiCol) {
    const hiIn0 = r0 * 0.36;
    const hiOut0 = r0 * 0.84;
    const hiIn1 = r1 * 0.36;
    const hiOut1 = r1 * 0.84;
    ctx.beginPath();
    ctx.moveTo(x0 - sx * hiIn0, y0 - sy * hiIn0);
    ctx.lineTo(x1 - sx * hiIn1, y1 - sy * hiIn1);
    ctx.lineTo(x1 - sx * hiOut1, y1 - sy * hiOut1);
    ctx.lineTo(x0 - sx * hiOut0, y0 - sy * hiOut0);
    ctx.closePath();
    ctx.fillStyle = hiCol;
    ctx.fill();
  }

  // Refined architectural contour (open start cap omits shoulder/joint ring seam!)
  if (inkCol) {
    const prevA = ctx.globalAlpha;
    ctx.globalAlpha = prevA * 0.82;
    ctx.strokeStyle = inkCol;
    ctx.lineWidth = 0.94;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    if (openStart) {
      const aTop = ang - HALF_PI;
      const aBot = ang + HALF_PI;
      ctx.beginPath();
      ctx.moveTo(x0 + Math.cos(aTop) * r0, y0 + Math.sin(aTop) * r0);
      ctx.arc(x1, y1, r1, aTop, aBot, false);
      ctx.lineTo(x0 + Math.cos(aBot) * r0, y0 + Math.sin(aBot) * r0);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(x0, y0, r0, ang + HALF_PI, ang + Math.PI * 1.5, false);
      ctx.arc(x1, y1, r1, ang - HALF_PI, ang + HALF_PI, false);
      ctx.closePath();
      ctx.stroke();
    }
    ctx.globalAlpha = prevA;
  }
}

/**
 * Draws a crisp rolled cuff band where sleeve meets wrist/forearm or sock meets ankle.
 */
function drawCuffBand(ctx, x, y, ux, uy, halfW, fillCol, shadeCol, inkCol) {
  const nx = -uy;
  const ny = ux;
  const t = 1.15;
  ctx.beginPath();
  ctx.moveTo(x - ux * t - nx * halfW, y - uy * t - ny * halfW);
  ctx.lineTo(x + ux * t - nx * halfW, y + uy * t - ny * halfW);
  ctx.lineTo(x + ux * t + nx * halfW, y + uy * t + ny * halfW);
  ctx.lineTo(x - ux * t + nx * halfW, y - uy * t + ny * halfW);
  ctx.closePath();
  ctx.fillStyle = fillCol;
  ctx.fill();
  if (shadeCol) {
    ctx.beginPath();
    ctx.moveTo(x - ux * t, y - uy * t);
    ctx.lineTo(x + ux * t, y + uy * t);
    ctx.lineTo(x + ux * t + nx * halfW, y + uy * t + ny * halfW);
    ctx.lineTo(x - ux * t + nx * halfW, y - uy * t + ny * halfW);
    ctx.closePath();
    ctx.fillStyle = shadeCol;
    ctx.fill();
  }
  if (inkCol) {
    ctx.strokeStyle = inkCol;
    ctx.lineWidth = 0.58;
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(x - ux * t - nx * halfW, y - uy * t - ny * halfW);
    ctx.lineTo(x + ux * t - nx * halfW, y + uy * t - ny * halfW);
    ctx.lineTo(x + ux * t + nx * halfW, y + uy * t + ny * halfW);
    ctx.lineTo(x - ux * t + nx * halfW, y - uy * t + ny * halfW);
    ctx.closePath();
    ctx.stroke();
  }
}

/**
 * Draws a sculpted dainty anime SD hand (soft palm oval + tiny thumb + 色トレス skinInk outline).
 */
function drawSculptedHand(ctx, x, y, dirAngle, flipX, pal, isFar) {
  const baseCol = isFar ? pal.skinShade : pal.skin;
  const shadeCol = isFar ? pal.skinDeep : pal.skinShade;
  const skinInk = pal.skinInk || pal.ink;
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(dirAngle);

  // Cute rounded anime palm
  ctx.beginPath();
  ctx.ellipse(0.5, 0, 2.05, 1.62, 0, 0, TWO_PI);
  ctx.fillStyle = baseCol;
  ctx.fill();

  ctx.beginPath();
  ctx.ellipse(0.6, 0.45, 1.55, 0.9, 0, 0, Math.PI);
  ctx.fillStyle = shadeCol;
  ctx.fill();

  // Tiny thumb silhouette
  const thumbSide = flipX > 0 ? -1 : 1;
  ctx.beginPath();
  ctx.ellipse(-0.3, thumbSide * 1.25, 0.98, 0.72, thumbSide * 0.45, 0, TWO_PI);
  ctx.fillStyle = baseCol;
  ctx.fill();

  // Delicate colored skin lineart
  const prevA = ctx.globalAlpha;
  ctx.globalAlpha = prevA * (isFar ? 0.65 : 0.84);
  ctx.strokeStyle = skinInk;
  ctx.lineWidth = 0.68;
  ctx.beginPath();
  ctx.ellipse(0.5, 0, 2.05, 1.62, 0, 0, TWO_PI);
  ctx.stroke();
  ctx.globalAlpha = prevA;

  ctx.restore();
}

/**
 * Draws one nimble 2-bone anime SD articulated leg (thigh -> knee -> calf -> optional anime knee/crew sock -> shoe).
 */
function drawArticulatedLeg(
  ctx,
  hipX,
  hipY,
  kneeX,
  kneeY,
  ankleX,
  ankleY,
  shoeTilt,
  flipX,
  isFront,
  isFar,
  pal,
  legs,
  coat,
  roleId,
) {
  const isShorts = legs === "shorts";
  const isSkirt = legs === "skirt";
  const isDarkTights = isSkirt && (coat === "robe" || roleId === "musician" || roleId === "wizard");
  const isKneeHigh = isSkirt && !isDarkTights;

  // Thigh fill/shade
  let thighFill = isFar ? pal.pantsShade : pal.pants;
  let thighShade = isFar ? pal.pantsDeep : pal.pantsShade;
  let thighHi = isFar ? "" : pal.pantsHi;
  if (isSkirt && !isDarkTights) {
    thighFill = isFar ? pal.skinShade : pal.skin;
    thighShade = isFar ? pal.skinDeep : pal.skinShade;
    thighHi = "";
  }

  // Calf fill/shade (anime skirt roles wear crisp anime white crew/knee-high socks!)
  let calfFill = isFar ? pal.pantsShade : pal.pants;
  let calfShade = isFar ? pal.pantsDeep : pal.pantsShade;
  let calfHi = isFar ? "" : pal.pantsHi;
  const bareCalf = isShorts;
  if (bareCalf) {
    calfFill = isFar ? pal.skinShade : pal.skin;
    calfShade = isFar ? pal.skinDeep : pal.skinShade;
    calfHi = "";
  } else if (isKneeHigh) {
    calfFill = isFar ? COL_SOCK_SHADE : COL_SOCK;
    calfShade = COL_SOCK_SHADE;
    calfHi = "";
  }

  const ink = isFar ? pal.inkSoft : pal.ink;
  const thighInk = (isSkirt && !isDarkTights) ? (pal.skinInk || ink) : ink;
  const calfInk = bareCalf ? (pal.skinInk || ink) : ink;

  // Upper leg (trim anime thigh)
  drawTaperedLimbSegment(ctx, hipX, hipY, kneeX, kneeY, 2.45, 1.98, thighFill, thighShade, thighInk, thighHi, true);

  // Lower leg (trim anime calf or crisp anime knee-high sock!)
  drawTaperedLimbSegment(ctx, kneeX, kneeY, ankleX, ankleY, 2.02, 1.54, calfFill, calfShade, calfInk, calfHi, true);

  // Crisp sock cuff stripe (anime knee-high top band for skirts, neat ankle sock for shorts)
  if (bareCalf || isKneeHigh) {
    const cdx = ankleX - kneeX;
    const cdy = ankleY - kneeY;
    const clen = Math.hypot(cdx, cdy) || 1;
    const cux = cdx / clen;
    const cuy = cdy / clen;
    if (isKneeHigh) {
      drawCuffBand(ctx, kneeX + cux * 0.9, kneeY + cuy * 0.9, cux, cuy, 2.08, COL_SOCK, pal.accent, pal.inkSoft);
    } else {
      const sockX = ankleX - cux * 1.35;
      const sockY = ankleY - cuy * 1.35;
      drawCuffBand(ctx, sockX, sockY, cux, cuy, 1.7, COL_SOCK, COL_SOCK_SHADE, pal.inkSoft);
    }
  }

  // Crafted 2.5D shoe at ankle/sole contact
  drawColleagueShoe25D(ctx, ankleX, ankleY + 2.0, shoeTilt, flipX, isFront, pal, roleId, coat);
}

/**
 * Draws one nimble 2-bone anime SD articulated arm (shoulder -> elbow -> wrist + sleeve cuff + dainty anime hand).
 */
function drawArticulatedArm(
  ctx,
  shX,
  shY,
  elX,
  elY,
  wrX,
  wrY,
  flipX,
  isFar,
  pal,
  coat,
) {
  const isShirtSleeve = coat === "vest";
  const isShortSleeve = coat === "jersey";
  const isRolledSleeve = coat === "cafe" || coat === "apron" || coat === "overalls";

  const slvBase = isShirtSleeve ? pal.inner : pal.outfit;
  const slvShade = isShirtSleeve ? pal.innerShade : pal.outfitShade;
  const slvDeep = isShirtSleeve ? pal.innerShade : pal.outfitDeep;
  const slvHi = isShirtSleeve ? "" : pal.outfitHi;

  const upperFill = isFar ? slvShade : slvBase;
  const upperShade = isFar ? slvDeep : slvShade;
  const upperHi = isFar ? "" : slvHi;

  const bareForearm = isShortSleeve || isRolledSleeve;
  const foreFill = bareForearm
    ? (isFar ? pal.skinShade : pal.skin)
    : upperFill;
  const foreShade = bareForearm
    ? (isFar ? pal.skinDeep : pal.skinShade)
    : upperShade;
  const foreHi = bareForearm ? "" : upperHi;

  const ink = isFar ? pal.inkSoft : pal.ink;
  const foreInk = bareForearm ? (pal.skinInk || ink) : ink;

  // Trim anime upper arm & forearm (seamless open shoulder/elbow caps!)
  drawTaperedLimbSegment(ctx, shX, shY, elX, elY, 2.08, 1.72, upperFill, upperShade, ink, upperHi, true);
  drawTaperedLimbSegment(ctx, elX, elY, wrX, wrY, 1.76, 1.36, foreFill, foreShade, foreInk, foreHi, true);

  const fdx = wrX - elX;
  const fdy = wrY - elY;
  const flen = Math.hypot(fdx, fdy) || 1;
  const fux = fdx / flen;
  const fuy = fdy / flen;

  if (isRolledSleeve) {
    drawCuffBand(ctx, elX + fux * 1.05, elY + fuy * 1.05, fux, fuy, 1.85, pal.outfitHi || slvBase, slvShade, pal.inkSoft);
  } else if (!isShortSleeve) {
    const cuffFill = (coat === "labcoat" || coat === "chef" || coat === "spacesuit")
      ? pal.outfitHi
      : (coat === "pilot" || coat === "fire")
        ? pal.accent
        : slvShade;
    drawCuffBand(ctx, wrX - fux * 0.95, wrY - fuy * 0.95, fux, fuy, 1.5, cuffFill, slvDeep, pal.inkSoft);
  }

  const handAng = Math.atan2(fdy, fdx);
  drawSculptedHand(ctx, wrX + fux * 0.85, wrY + fuy * 0.85, handAng, flipX, pal, isFar);
}

/**
 * Draws the grounded 2-tier floor shadow & crisp double-ring selection/hover/pinned/urgent floor halo
 * in world ground coordinates `(baseX, baseY)`.
 */
function drawFloorShadowAndRings(
  ctx,
  baseX,
  baseY,
  isSeated,
  isDesk,
  isStool,
  isWalking,
  strideNorm,
  flipX,
  airLift,
  simTime,
  reducedMotion,
  isSelected,
  isHovered,
  isPinned,
  isUrgent,
  accentHex,
  nightFactor,
  darkUi,
  scale = 1,
  isSpriteMode = false,
) {
  const prevAlpha = ctx.globalAlpha;
  const s = scale > 0 ? scale : 1;
  const ringMul = isSpriteMode ? 1.36 * s : s;
  const ringAspectY = isSpriteMode ? 0.44 : 0.5;

  // 1. Refined Double-Ring Architectural / Manga 3/4 Floor Halo + Ambient Figure-Ground Separation
  const ringY = baseY + (isSpriteMode && isDesk ? 9.5 * s : 0);
  if (isSelected || isHovered || isPinned || isUrgent) {
    const pulse = reducedMotion ? 0.5 : 0.5 + 0.5 * Math.sin(simTime * 2.6);
    ctx.save();
    ctx.translate(baseX, ringY);
    ctx.scale(1, ringAspectY);

    if (isUrgent) {
      // Calm, steady urgent floor ring with subtle opacity pulse (NO jumping or jarring radius bounce!)
      const rOuter = (25.0 + pulse * 0.8) * ringMul;
      const rInner = 19.2 * ringMul;
      ctx.globalAlpha = prevAlpha * (0.14 + pulse * 0.06);
      ctx.fillStyle = COL_URGENT_RED;
      ctx.beginPath();
      ctx.arc(0, 0, rOuter, 0, TWO_PI);
      ctx.fill();

      ctx.globalAlpha = prevAlpha * (0.36 + pulse * 0.24);
      ctx.strokeStyle = COL_URGENT_RED;
      ctx.lineWidth = 1.5 * s;
      ctx.beginPath();
      ctx.arc(0, 0, rOuter, 0, TWO_PI);
      ctx.stroke();

      ctx.globalAlpha = prevAlpha * (0.76 + pulse * 0.18);
      ctx.strokeStyle = COL_URGENT_RED;
      ctx.lineWidth = 2.4 * s;
      ctx.beginPath();
      ctx.arc(0, 0, rInner, 0, TWO_PI);
      ctx.stroke();
    } else {
      const ringCol = isPinned && !isSelected ? COL_PIN_AMBER : (accentHex || "#3878fb");
      const rOuter = (isSelected ? 23.2 : 19.8) * ringMul;
      const rInner = (isSelected ? 18.6 : 16.0) * ringMul;

      ctx.globalAlpha = prevAlpha * (isSelected ? 0.18 : 0.12);
      ctx.fillStyle = ringCol;
      ctx.beginPath();
      ctx.arc(0, 0, rOuter, 0, TWO_PI);
      ctx.fill();

      // Delicate outer comic halo
      ctx.globalAlpha = prevAlpha * (isSelected ? 0.50 : 0.38);
      ctx.strokeStyle = ringCol;
      ctx.lineWidth = 1.3 * s;
      ctx.beginPath();
      ctx.arc(0, 0, rOuter, 0, TWO_PI);
      ctx.stroke();

      // Crisp inner anchor ring
      ctx.globalAlpha = prevAlpha * (isSelected ? 0.94 : 0.78);
      ctx.strokeStyle = ringCol;
      ctx.lineWidth = (isSelected ? 2.35 : 1.75) * s;
      ctx.beginPath();
      ctx.arc(0, 0, rInner, 0, TWO_PI);
      ctx.stroke();

      // Crisp cardinal ticks on selected ring
      if (isSelected) {
        ctx.globalAlpha = prevAlpha * 0.88;
        ctx.strokeStyle = ringCol;
        ctx.lineWidth = 1.75 * s;
        ctx.beginPath();
        ctx.moveTo(rInner + 1.4 * s, 0); ctx.lineTo(rOuter + 2.6 * s, 0);
        ctx.moveTo(-rInner - 1.4 * s, 0); ctx.lineTo(-rOuter - 2.6 * s, 0);
        ctx.moveTo(0, rInner + 1.4 * s); ctx.lineTo(0, rOuter + 2.6 * s);
        ctx.moveTo(0, -rInner - 1.4 * s); ctx.lineTo(0, -rOuter - 2.6 * s);
        ctx.stroke();
      }
    }
    ctx.restore();
    ctx.globalAlpha = prevAlpha;
  }

  // 2. Grounded 2-Tier Warm-Espresso Contact AO Shadow (natural grounding — ZERO neon rings on idle characters!)
  if (isSpriteMode) {
    const shrink = 1 / (1 + Math.max(0, airLift) * 0.045);
    const nightSoft = 1 - Math.max(nightFactor, darkUi ? 0.30 : 0) * 0.16;
    const seatFade = isSeated ? 0.65 : 1.0;
    const strideStretch = isWalking ? Math.abs(strideNorm) * 2.8 * s : 0;
    const shiftX = (1.6 + (isWalking ? strideNorm * flipX * 1.2 : 0)) * s;
    const shiftY = 1.0 * s;
    const baseRx = (isSeated ? 16.5 : 19.5) * s;
    const baseRy = (isSeated ? 6.2 : 7.4) * s;

    // Tier A: Soft warm-espresso penumbra directly beneath shoes/chair
    ctx.fillStyle = COL_SHADOW_WARM;
    ctx.globalAlpha = prevAlpha * 0.15 * shrink * nightSoft * seatFade;
    ctx.beginPath();
    ctx.ellipse(baseX + shiftX, ringY + shiftY, (baseRx + strideStretch) * shrink, baseRy * shrink, 0, 0, TWO_PI);
    ctx.fill();

    // Tier B: Soft tight core contact shadow under shoes
    ctx.fillStyle = COL_SHADOW_DEEP;
    ctx.globalAlpha = prevAlpha * 0.25 * shrink * nightSoft * seatFade;
    ctx.beginPath();
    ctx.ellipse(baseX + 0.5 * s, ringY + 0.35 * s, (baseRx * 0.64 + strideStretch * 0.45) * shrink, baseRy * 0.62 * shrink, 0, 0, TWO_PI);
    ctx.fill();

    ctx.globalAlpha = prevAlpha;
    return;
  }

  if (!isDesk && !isStool && !isSeated) {
    const shrink = 1 / (1 + Math.max(0, airLift) * 0.052);
    const nightSoft = 1 - Math.max(nightFactor, darkUi ? 0.35 : 0) * 0.25;
    const strideStretch = isWalking ? Math.abs(strideNorm) * 2.4 : 0;
    const shiftX = 1.8 + (isWalking ? strideNorm * flipX * 1.15 : 0);
    const shiftY = 0.95;

    // Tier A: Soft wide penumbra shifted subtly SE (matching NW->SE daylight)
    ctx.fillStyle = COL_SHADOW_WARM;
    ctx.globalAlpha = prevAlpha * 0.145 * shrink * nightSoft;
    ctx.beginPath();
    ctx.ellipse(baseX + shiftX, baseY + shiftY, (12.2 + strideStretch) * shrink, 5.8 * shrink, 0, 0, TWO_PI);
    ctx.fill();

    // Tier B: Crisp tight core umbra directly under stance
    ctx.fillStyle = COL_SHADOW_DEEP;
    ctx.globalAlpha = prevAlpha * 0.235 * shrink * nightSoft;
    ctx.beginPath();
    ctx.ellipse(baseX + 0.6, baseY + 0.35, (8.0 + strideStretch * 0.55) * shrink, 3.8 * shrink, 0, 0, TWO_PI);
    ctx.fill();

    ctx.globalAlpha = prevAlpha;
  }
}

/**
 * Draws a tight dark under-shoe floor contact shadow where a shoe meets the ground or footrest.
 */
function drawFootContactShadow(ctx, x, groundY, liftPx, flipX, prevAlpha) {
  if (liftPx > 4.2) return;
  const k = clamp(1 - liftPx / 4.2, 0, 1);
  ctx.fillStyle = COL_SHADOW_DEEP;
  ctx.globalAlpha = prevAlpha * 0.30 * k * k;
  ctx.beginPath();
  ctx.ellipse(x + flipX * 0.65, groundY + 0.35, 4.1 * (0.75 + 0.25 * k), 1.75 * (0.75 + 0.25 * k), 0, 0, TWO_PI);
  ctx.fill();
  ctx.globalAlpha = prevAlpha;
}

/**
 * Draws subtle warm contact AO shadow on the seat cushion right under seated hips so
 * characters sit solidly inside chairs / stools / sofa / poufs.
 */
function drawSeatCushionContactAO(ctx, hipY, seatKind, flipX, prevAlpha) {
  const rx = seatKind === "sit_sofa" ? 9.8 : seatKind === "sit_pouf" ? 8.8 : 8.2;
  const ry = seatKind === "sit_stool" ? 3.5 : 3.9;
  const cy = hipY + 2.4;
  ctx.fillStyle = COL_SHADOW_WARM;
  ctx.globalAlpha = prevAlpha * 0.18;
  ctx.beginPath();
  ctx.ellipse(flipX * 0.5, cy + 0.4, rx, ry, 0, 0, TWO_PI);
  ctx.fill();

  ctx.fillStyle = COL_SHADOW_DEEP;
  ctx.globalAlpha = prevAlpha * 0.22;
  ctx.beginPath();
  ctx.ellipse(flipX * 0.3, cy, rx * 0.74, ry * 0.68, 0, 0, TWO_PI);
  ctx.fill();
  ctx.globalAlpha = prevAlpha;
}

/**
 * Sculpted Japanese Anime Mochi-Chibi 3/4 Head Contour:
 * Soft plump anime cheeks peaking below mid-face + delicate gently pointed anime chin!
 */
function traceSculptedHeadPath(ctx, hx, hy, flipX, rx, ry) {
  const chinShift = flipX * 0.72;
  ctx.beginPath();
  ctx.moveTo(hx, hy - ry);
  // Right half (round anime crown -> temple -> soft puffed anime lower cheek -> delicate pointed chin)
  ctx.bezierCurveTo(
    hx + rx * 0.64, hy - ry,
    hx + rx * 1.02, hy - ry * 0.42,
    hx + rx * 1.02, hy + ry * 0.20,
  );
  ctx.bezierCurveTo(
    hx + rx * 1.02, hy + ry * 0.76,
    hx + rx * 0.42 + chinShift, hy + ry * 0.96,
    hx + chinShift, hy + ry * 1.0,
  );
  // Left half (delicate chin -> puffed left cheek -> temple -> crown)
  ctx.bezierCurveTo(
    hx - rx * 0.42 + chinShift, hy + ry * 0.96,
    hx - rx * 1.02, hy + ry * 0.76,
    hx - rx * 1.02, hy + ry * 0.20,
  );
  ctx.bezierCurveTo(
    hx - rx * 1.02, hy - ry * 0.42,
    hx - rx * 0.64, hy - ry,
    hx, hy - ry,
  );
  ctx.closePath();
}

/**
 * Draws the sculpted anime mochi-chibi head, slender anime neck with V-cel chin shadow,
 * dainty ears, and clean cel skin shading with 色トレス (skin-colored lineart!).
 */
function drawNeckAndSculptedHead(ctx, hx, hy, torsoTopY, flipX, isFront, pal) {
  const prevAlpha = ctx.globalAlpha;
  const skinInk = pal.skinInk || pal.ink;

  // 1. Slender Anime Neck + Crisp Cel-Shaded V-Chin Shadow
  const neckTop = hy + 6.8;
  const neckBot = torsoTopY + 1.8;
  ctx.beginPath();
  ctx.moveTo(hx - 1.65, neckTop);
  ctx.lineTo(hx + 1.65, neckTop);
  ctx.lineTo(hx + 2.05, neckBot);
  ctx.lineTo(hx - 2.05, neckBot);
  ctx.closePath();
  ctx.fillStyle = pal.skin;
  ctx.fill();

  // Crisp anime triangular chin cast shadow right beneath chin
  ctx.fillStyle = pal.skinShade;
  ctx.beginPath();
  ctx.moveTo(hx - 1.75, neckTop);
  ctx.lineTo(hx + 1.75, neckTop);
  ctx.lineTo(hx + flipX * 0.35, neckTop + 2.45);
  ctx.closePath();
  ctx.fill();

  // Delicate colored neck side strokes
  ctx.globalAlpha = prevAlpha * 0.72;
  ctx.strokeStyle = skinInk;
  ctx.lineWidth = 0.62;
  ctx.beginPath();
  ctx.moveTo(hx - 1.65, neckTop + 0.9); ctx.lineTo(hx - 2.0, neckBot - 0.3);
  ctx.moveTo(hx + 1.65, neckTop + 0.9); ctx.lineTo(hx + 2.0, neckBot - 0.3);
  ctx.stroke();
  ctx.globalAlpha = prevAlpha;

  // 2. Dainty Anime Ears (tucked softly alongside cheek-framing side-locks)
  const exposedSide = isFront ? -flipX : flipX;
  const farSide = -exposedSide;

  const farEarX = hx + farSide * 9.25;
  const farEarY = hy + 1.35;
  ctx.beginPath();
  ctx.ellipse(farEarX, farEarY, 1.45, 1.95, farSide * 0.14, 0, TWO_PI);
  ctx.fillStyle = pal.skinShade;
  ctx.fill();
  ctx.globalAlpha = prevAlpha * 0.74;
  ctx.strokeStyle = skinInk;
  ctx.lineWidth = 0.62;
  ctx.stroke();
  ctx.globalAlpha = prevAlpha;

  const nearEarX = hx + exposedSide * 9.5;
  const nearEarY = hy + 1.35;
  ctx.beginPath();
  ctx.ellipse(nearEarX, nearEarY, 1.75, 2.2, exposedSide * 0.12, 0, TWO_PI);
  ctx.fillStyle = exposedSide < 0 ? pal.skin : pal.skinShade;
  ctx.fill();
  ctx.globalAlpha = prevAlpha * 0.80;
  ctx.strokeStyle = skinInk;
  ctx.lineWidth = 0.68;
  ctx.stroke();
  ctx.globalAlpha = prevAlpha;

  // Soft peach inner ear shadow
  ctx.strokeStyle = pal.skinDeep;
  ctx.lineWidth = 0.58;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.arc(nearEarX - exposedSide * 0.15, nearEarY + 0.1, 0.85, exposedSide < 0 ? -0.9 : 2.2, exposedSide < 0 ? 1.1 : 4.1);
  ctx.stroke();

  // 3. Sculpted Anime Mochi-Chibi Head Base (rx = 10.0, ry = 8.9)
  const rx = 10.0;
  const ry = 8.9;
  traceSculptedHeadPath(ctx, hx, hy, flipX, rx, ry);
  ctx.fillStyle = pal.skin;
  ctx.fill();

  // 4. Airy Anime Cel Lit Cheek/Forehead Highlight
  ctx.fillStyle = pal.skinHi;
  ctx.globalAlpha = prevAlpha * 0.56;
  ctx.beginPath();
  ctx.ellipse(hx - 3.6, hy - 1.8, 4.6, 3.3, -0.38, 0, TWO_PI);
  ctx.fill();

  // 5. Crisp Hue-Shifted Peach-Coral SE Jaw Cel Shadow Crescent
  ctx.fillStyle = pal.skinShade;
  ctx.globalAlpha = prevAlpha * 0.44;
  ctx.beginPath();
  ctx.moveTo(hx + rx * 0.86, hy - 0.8);
  ctx.bezierCurveTo(
    hx + rx * 0.99, hy + 5.2,
    hx + 3.6, hy + ry * 0.96,
    hx - 0.8, hy + ry * 0.92,
  );
  ctx.bezierCurveTo(
    hx + 3.4, hy + ry * 0.76,
    hx + rx * 0.72, hy + 3.4,
    hx + rx * 0.86, hy - 0.8,
  );
  ctx.closePath();
  ctx.fill();
  ctx.globalAlpha = prevAlpha;

  // 6. Silky 色トレス (Warm Rose-Chestnut Skin Lineart — makes anime faces glow cleanly!)
  traceSculptedHeadPath(ctx, hx, hy, flipX, rx, ry);
  ctx.globalAlpha = prevAlpha * 0.86;
  ctx.strokeStyle = skinInk;
  ctx.lineWidth = 0.88;
  ctx.lineJoin = "round";
  ctx.stroke();
  ctx.globalAlpha = prevAlpha;
}

/**
 * Draws Authentic Sparkling Japanese Anime Eyes (large jewel-colored iris, deep upper ring,
 * luminous bottom bounce crescent, sweeping tapered eyelash wings, double eyelid, dual catchlights,
 * delicate manga blush hatching `//`, anime expressions & micro-emotes).
 */
function drawExpressiveFace(
  ctx,
  hx,
  hy,
  eyeCx,
  flipX,
  pal,
  expr,
  simTime,
  phaseOffset,
  reducedMotion,
  coat,
  beardKind,
  isFemale,
) {
  const prevAlpha = ctx.globalAlpha;
  const eyeY = hy + 1.85;
  const leftEyeX = eyeCx - (flipX > 0 ? 3.45 : 3.20);
  const rightEyeX = eyeCx + (flipX > 0 ? 3.20 : 3.45);
  const skinInk = pal.skinInk || pal.ink;
  const lashCol = pal.lash || pal.ink;
  const irisCol = pal.iris || "#3872dc";
  const irisDeep = pal.irisDeep || "#1e2048";
  const irisGlow = pal.irisGlow || "#9ad8ff";

  // 1. Soft Anime Peach-Rose Cheek Blush + Delicate Manga `//` Blush Hatching!
  const blushBoost = expr === "cheer" || expr === "chat" || expr === "sip" ? 1.18 : 1.0;
  ctx.fillStyle = pal.blush;
  ctx.globalAlpha = prevAlpha * clamp(0.74 * blushBoost, 0, 0.88);
  ctx.beginPath();
  ctx.ellipse(leftEyeX - 1.55, hy + 4.55, 2.2, 1.1, -0.06, 0, TWO_PI);
  ctx.ellipse(rightEyeX + 1.55, hy + 4.55, 2.2, 1.1, 0.06, 0, TWO_PI);
  ctx.fill();

  // Delicate subtle anime `//` diagonal blush hatch ticks inside cheeks!
  ctx.strokeStyle = COL_BLUSH_HATCH;
  ctx.lineWidth = 0.46;
  ctx.lineCap = "round";
  ctx.globalAlpha = prevAlpha * (expr === "cheer" ? 0.68 : 0.46);
  ctx.beginPath();
  ctx.moveTo(leftEyeX - 2.25, hy + 5.0); ctx.lineTo(leftEyeX - 1.65, hy + 4.15);
  ctx.moveTo(leftEyeX - 1.25, hy + 5.0); ctx.lineTo(leftEyeX - 0.65, hy + 4.15);
  ctx.moveTo(rightEyeX + 0.65, hy + 5.0); ctx.lineTo(rightEyeX + 1.25, hy + 4.15);
  ctx.moveTo(rightEyeX + 1.65, hy + 5.0); ctx.lineTo(rightEyeX + 2.25, hy + 4.15);
  ctx.stroke();
  ctx.globalAlpha = prevAlpha;

  // 2. Sparkling Japanese Anime Eyes
  if (expr === "sleep") {
    // Peaceful anime long-lashed closed sleeping eyes (◡ ◡) with outer eyelash flick
    ctx.strokeStyle = lashCol;
    ctx.lineWidth = isFemale ? 1.35 : 1.22;
    ctx.lineCap = "round";
    for (let ei = 0; ei < 2; ei++) {
      const ex = ei === 0 ? leftEyeX : rightEyeX;
      const side = ei === 0 ? -1 : 1;
      ctx.beginPath();
      ctx.arc(ex, eyeY - 0.15, 2.1, 0.14 * Math.PI, 0.86 * Math.PI);
      ctx.stroke();
      if (isFemale) {
        ctx.lineWidth = 0.95;
        ctx.beginPath();
        ctx.moveTo(ex + side * 1.9, eyeY + 0.8);
        ctx.lineTo(ex + side * 2.55, eyeY + 1.2);
        ctx.stroke();
        ctx.lineWidth = 1.35;
      }
    }
  } else if (expr === "blink") {
    // Crisp graceful anime blink lash arc
    ctx.strokeStyle = lashCol;
    ctx.lineWidth = isFemale ? 1.38 : 1.25;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(leftEyeX - 2.15, eyeY + 0.35);
    ctx.quadraticCurveTo(leftEyeX, eyeY + 1.15, leftEyeX + 2.1, eyeY + 0.45);
    ctx.moveTo(rightEyeX - 2.1, eyeY + 0.45);
    ctx.quadraticCurveTo(rightEyeX, eyeY + 1.15, rightEyeX + 2.15, eyeY + 0.35);
    ctx.stroke();
  } else if (expr === "cheer" || expr === "sip") {
    // Iconic joyful anime curved smiling eyes (^ ^) with expressive thick outer lash wings!
    ctx.strokeStyle = lashCol;
    ctx.lineWidth = isFemale ? 1.55 : 1.38;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.arc(leftEyeX, eyeY + 1.35, 2.25, Math.PI * 1.14, Math.PI * 1.86);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(rightEyeX, eyeY + 1.35, 2.25, Math.PI * 1.14, Math.PI * 1.86);
    ctx.stroke();

    // Cheerful golden 4-point anime sparkle beside temple on `cheer`!
    if (expr === "cheer") {
      const sx = eyeCx + flipX * 7.6;
      const sy = hy - 1.2;
      ctx.fillStyle = COL_SPARKLE_GOLD;
      ctx.beginPath();
      ctx.moveTo(sx, sy - 2.2);
      ctx.lineTo(sx + 0.65, sy - 0.65);
      ctx.lineTo(sx + 2.2, sy);
      ctx.lineTo(sx + 0.65, sy + 0.65);
      ctx.lineTo(sx, sy + 2.2);
      ctx.lineTo(sx - 0.65, sy + 0.65);
      ctx.lineTo(sx - 2.2, sy);
      ctx.lineTo(sx - 0.65, sy - 0.65);
      ctx.closePath();
      ctx.fill();
    }
  } else {
    // Signature Multi-Layer Jewel Japanese Anime Eyes!
    const isAlert = expr === "alert";
    const gazeX = expr === "work" ? flipX * 0.32 : 0;
    const sclRx = 2.38;
    const sclRy = isFemale ? 2.28 : 2.02;
    const irisRx = isAlert ? 1.62 : 1.88;
    const irisRy = isAlert ? 1.88 : (isFemale ? 2.10 : 1.86);

    for (let ei = 0; ei < 2; ei++) {
      const ex = ei === 0 ? leftEyeX : rightEyeX;
      const side = ei === 0 ? -1 : 1;
      const ix = ex + gazeX;

      // 2a) Clean crisp white sclera oval
      ctx.fillStyle = COL_EYE_WHITE;
      ctx.beginPath();
      ctx.ellipse(ex, eyeY + 0.1, sclRx, sclRy, 0, 0, TWO_PI);
      ctx.fill();

      // 2b) Soft cool-lavender upper sclera shadow right under upper eyelid (Kyoto Animation touch!)
      ctx.fillStyle = COL_SCLERA_SHADE;
      ctx.beginPath();
      ctx.ellipse(ex, eyeY - sclRy * 0.42, sclRx * 0.92, sclRy * 0.48, 0, Math.PI, TWO_PI);
      ctx.fill();

      // 2c) Vibrant role-tailored colored anime iris base
      ctx.fillStyle = irisCol;
      ctx.beginPath();
      ctx.ellipse(ix, eyeY + 0.15, irisRx, irisRy, 0, 0, TWO_PI);
      ctx.fill();

      // 2d) Deep upper-half iris cel shadow band
      ctx.fillStyle = irisDeep;
      ctx.beginPath();
      ctx.ellipse(ix, eyeY - irisRy * 0.14, irisRx * 0.94, irisRy * 0.64, 0, Math.PI, TWO_PI);
      ctx.fill();

      // 2e) Luminous glowing lower-iris crescent bounce light (THE anime sparkle jewel effect!)
      ctx.fillStyle = irisGlow;
      ctx.beginPath();
      ctx.ellipse(ix, eyeY + irisRy * 0.56, irisRx * 0.72, irisRy * 0.36, 0, 0, TWO_PI);
      ctx.fill();

      // 2f) Crisp dark central anime pupil (shrunk slightly on `alert` for expressive manga shock!)
      ctx.fillStyle = COL_PUPIL_DEEP;
      ctx.beginPath();
      ctx.ellipse(ix, eyeY + 0.12, isAlert ? 0.62 : 0.92, isAlert ? 0.78 : 1.12, 0, 0, TWO_PI);
      ctx.fill();

      // 2g) Subtle iris rim definition
      ctx.strokeStyle = irisDeep;
      ctx.lineWidth = 0.55;
      ctx.beginPath();
      ctx.ellipse(ix, eyeY + 0.15, irisRx, irisRy, 0, 0, TWO_PI);
      ctx.stroke();

      // 2h) Bold Sweeping Tapered Upper Anime Eyelash Arch + Winged Outer Flick!
      ctx.strokeStyle = lashCol;
      ctx.lineWidth = isFemale ? 1.65 : 1.48;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(ex - side * (sclRx - 0.1), eyeY - sclRy * 0.25);
      ctx.quadraticCurveTo(ex, eyeY - sclRy - 0.35, ex + side * (sclRx + 0.18), eyeY - sclRy * 0.18);
      ctx.stroke();

      if (isFemale) {
        // Cute upturned anime outer eyelash wing + subtle lower outer lash tick
        ctx.lineWidth = 1.18;
        ctx.beginPath();
        ctx.moveTo(ex + side * (sclRx - 0.1), eyeY - sclRy * 0.28);
        ctx.lineTo(ex + side * (sclRx + 0.95), eyeY - sclRy * 0.68);
        ctx.stroke();

        ctx.globalAlpha = prevAlpha * 0.55;
        ctx.lineWidth = 0.65;
        ctx.beginPath();
        ctx.moveTo(ex + side * 0.9, eyeY + sclRy * 0.88);
        ctx.lineTo(ex + side * 1.9, eyeY + sclRy * 0.68);
        ctx.stroke();
        ctx.globalAlpha = prevAlpha;
      }

      // 2i) Delicate double-eyelid crease (双眼皮线) floating cleanly above eye
      ctx.globalAlpha = prevAlpha * 0.44;
      ctx.strokeStyle = skinInk;
      ctx.lineWidth = 0.52;
      ctx.beginPath();
      ctx.arc(ex, eyeY - 0.35, sclRx + 0.45, Math.PI * 1.20, Math.PI * 1.80);
      ctx.stroke();
      ctx.globalAlpha = prevAlpha;

      // 2j) Sparkling Dual Anime Catchlights (NW main pearl + SE luminous bounce glint!)
      ctx.fillStyle = COL_WHITE;
      ctx.beginPath();
      ctx.arc(ix - 0.72, eyeY - 0.78, isAlert ? 0.75 : 0.86, 0, TWO_PI);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(ix + 0.76, eyeY + 0.92, 0.42, 0, TWO_PI);
      ctx.fill();
      if (expr === "chat" && !isAlert) {
        ctx.beginPath();
        ctx.arc(ix + 0.65, eyeY - 0.62, 0.28, 0, TWO_PI);
        ctx.fill();
      }
    }

    // Iconic cyan anime sweat-drop beside temple on `alert`!
    if (isAlert) {
      const dx = eyeCx - flipX * 6.8;
      const dy = hy - 0.4;
      ctx.fillStyle = COL_SWEAT_FILL;
      ctx.beginPath();
      ctx.moveTo(dx, dy - 2.3);
      ctx.quadraticCurveTo(dx + 1.5, dy + 0.2, dx, dy + 1.4);
      ctx.quadraticCurveTo(dx - 1.5, dy + 0.2, dx, dy - 2.3);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = COL_SWEAT_STROKE;
      ctx.lineWidth = 0.58;
      ctx.stroke();
      ctx.fillStyle = COL_WHITE;
      ctx.beginPath();
      ctx.arc(dx - 0.35, dy - 0.1, 0.35, 0, TWO_PI);
      ctx.fill();
    }
  }

  // 3. Delicate Anime Eyebrows (tinted in pal.hairInk, peeking charmingly near brow line)
  const browCol = pal.hairInk || pal.hairShade || pal.ink;
  ctx.globalAlpha = prevAlpha * 0.86;
  ctx.strokeStyle = browCol;
  ctx.lineWidth = isFemale ? 0.78 : 0.96;
  ctx.lineCap = "round";
  ctx.beginPath();
  if (expr === "work") {
    ctx.moveTo(leftEyeX - 1.7, eyeY - 3.65); ctx.lineTo(leftEyeX + 1.4, eyeY - 3.1);
    ctx.moveTo(rightEyeX - 1.4, eyeY - 3.1); ctx.lineTo(rightEyeX + 1.7, eyeY - 3.65);
  } else if (expr === "cheer") {
    ctx.moveTo(leftEyeX - 1.6, eyeY - 3.75);
    ctx.quadraticCurveTo(leftEyeX, eyeY - 4.55, leftEyeX + 1.5, eyeY - 3.8);
    ctx.moveTo(rightEyeX - 1.5, eyeY - 3.8);
    ctx.quadraticCurveTo(rightEyeX, eyeY - 4.55, rightEyeX + 1.6, eyeY - 3.75);
  } else if (expr === "alert") {
    ctx.moveTo(leftEyeX - 1.6, eyeY - 3.6);
    ctx.quadraticCurveTo(leftEyeX, eyeY - 4.6, leftEyeX + 1.4, eyeY - 4.2);
    ctx.moveTo(rightEyeX - 1.4, eyeY - 4.2);
    ctx.quadraticCurveTo(rightEyeX, eyeY - 4.6, rightEyeX + 1.6, eyeY - 3.6);
  } else if (expr === "sleep") {
    ctx.moveTo(leftEyeX - 1.5, eyeY - 2.9);
    ctx.quadraticCurveTo(leftEyeX, eyeY - 3.25, leftEyeX + 1.5, eyeY - 2.9);
    ctx.moveTo(rightEyeX - 1.5, eyeY - 2.9);
    ctx.quadraticCurveTo(rightEyeX, eyeY - 3.25, rightEyeX + 1.5, eyeY - 2.9);
  } else {
    ctx.moveTo(leftEyeX - 1.55, eyeY - 3.45);
    ctx.quadraticCurveTo(leftEyeX, eyeY - 4.0, leftEyeX + 1.45, eyeY - 3.5);
    ctx.moveTo(rightEyeX - 1.45, eyeY - 3.5);
    ctx.quadraticCurveTo(rightEyeX, eyeY - 4.0, rightEyeX + 1.55, eyeY - 3.45);
  }
  ctx.stroke();
  ctx.globalAlpha = prevAlpha;

  // 4. Whisper-Subtle Anime Nose Pinpoint (barely-there cute dot — classic anime!)
  if (coat !== "ninja") {
    ctx.fillStyle = pal.skinDeep;
    ctx.globalAlpha = prevAlpha * 0.52;
    ctx.beginPath();
    ctx.arc(eyeCx + flipX * 0.2, hy + 3.8, 0.35, 0, TWO_PI);
    ctx.fill();
    ctx.globalAlpha = prevAlpha;
  }

  // 5. Cute Minimal Anime Mouth (positioned cleanly at lower face `hy + 5.4`)
  if (coat !== "ninja" && beardKind !== "beard") {
    const my = hy + 5.4;
    if (expr === "cheer") {
      // Adorable joyful anime D-laugh mouth w/ pastel pink tongue
      ctx.fillStyle = COL_MOUTH_OPEN;
      ctx.beginPath();
      ctx.moveTo(eyeCx - 1.8, my - 0.35);
      ctx.lineTo(eyeCx + 1.8, my - 0.35);
      ctx.quadraticCurveTo(eyeCx, my + 2.0, eyeCx - 1.8, my - 0.35);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = COL_MOUTH_TONGUE;
      ctx.beginPath();
      ctx.ellipse(eyeCx, my + 0.72, 0.95, 0.45, 0, 0, TWO_PI);
      ctx.fill();
      ctx.globalAlpha = prevAlpha * 0.65;
      ctx.strokeStyle = pal.mouth;
      ctx.lineWidth = 0.62;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(eyeCx - 1.8, my - 0.35);
      ctx.lineTo(eyeCx + 1.8, my - 0.35);
      ctx.stroke();
      ctx.globalAlpha = prevAlpha;
    } else if (expr === "alert") {
      // Cute tiny anime startled "o" mouth
      ctx.fillStyle = COL_MOUTH_OPEN;
      ctx.beginPath();
      ctx.ellipse(eyeCx, my + 0.25, 0.92, 1.08, 0, 0, TWO_PI);
      ctx.fill();
    } else if (expr === "sip") {
      // Blissful cute anime cat-smile `ω`
      ctx.strokeStyle = pal.mouth;
      ctx.lineWidth = 0.85;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(eyeCx - 0.72, my - 0.05, 0.72, 0.08 * Math.PI, 0.92 * Math.PI);
      ctx.arc(eyeCx + 0.72, my - 0.05, 0.72, 0.08 * Math.PI, 0.92 * Math.PI);
      ctx.stroke();
    } else if (expr === "chat" && !reducedMotion && Math.sin(simTime * 11.5 + phaseOffset) > 0.15) {
      // Delicate cute anime talking open peach crescent
      ctx.fillStyle = COL_MOUTH_OPEN;
      ctx.beginPath();
      ctx.moveTo(eyeCx - 1.4, my - 0.15);
      ctx.quadraticCurveTo(eyeCx, my + 0.12, eyeCx + 1.4, my - 0.15);
      ctx.quadraticCurveTo(eyeCx, my + 1.45, eyeCx - 1.4, my - 0.15);
      ctx.closePath();
      ctx.fill();
    } else if (expr === "work") {
      // Focused sleek minimal anime mouth
      ctx.strokeStyle = pal.mouth;
      ctx.lineWidth = 0.82;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(eyeCx - 1.05, my + 0.15);
      ctx.quadraticCurveTo(eyeCx, my + 0.45, eyeCx + 1.05, my + 0.05);
      ctx.stroke();
    } else if (expr === "sleep") {
      ctx.strokeStyle = pal.mouth;
      ctx.lineWidth = 0.78;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(eyeCx, my + 0.05, 0.88, 0.20 * Math.PI, 0.80 * Math.PI);
      ctx.stroke();
    } else {
      // Warm cute minimal anime smile
      ctx.strokeStyle = pal.mouth;
      ctx.lineWidth = 0.86;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(eyeCx, my - 0.4, 1.55, 0.20 * Math.PI, 0.80 * Math.PI);
      ctx.stroke();
    }
  }
}

/**
 * Applies Real-Time Scene Lighting Integration (NW day/dusk sunlight rim, nocturnal/ink-dark SE shade veil,
 * desk monitor cool bounce light, and warm studio lamp amber rim) — ZERO gradients, ZERO shadowBlur.
 */
function drawSceneLightingOverlay(
  ctx,
  headX,
  headY,
  torsoTopY,
  hipY,
  leanX,
  flipX,
  isFront,
  isDeskWork,
  lit,
  darkUi,
) {
  const prevAlpha = ctx.globalAlpha;
  const nightF = lit ? (lit.nightFactor || 0) : 0;
  const duskF = lit ? (lit.duskFactor || 0) : 0;
  const sunA = lit ? (lit.sunAlpha || 0) : 0.26;
  const lampG = lit ? (lit.lampGlow || 0) : 0;
  const screenG = lit ? (lit.screenGlow || 0) : 0;
  const warmLift = lit ? (lit.interiorWarmLift || 0) : 0;

  // 1. Night / Ink-Dark Ambient Shade Veil on full silhouette + deeper SE half (eliminates daytime sticker look!)
  const coolStrength = Math.max(nightF, darkUi ? 0.52 : 0);
  if (coolStrength > 0.12) {
    // Full-body cool slate-navy nocturnal harmonizer across wider anime head, torso & lower silhouette
    ctx.fillStyle = COL_NIGHT_SHADE;
    ctx.globalAlpha = prevAlpha * clamp(coolStrength * 0.165, 0, 0.18);
    ctx.beginPath();
    ctx.ellipse(headX, headY - 0.4, 10.6, 9.6, 0, 0, TWO_PI);
    ctx.fill();
    roundedRectPath(ctx, leanX - 7.6, torsoTopY, 15.2, hipY - torsoTopY + 3.0, 5.0, 5.0, 3.6, 3.6);
    ctx.fill();
    roundedRectPath(ctx, -6.2, hipY + 1.0, 12.4, Math.max(4, -hipY - 1.0), 3.0, 3.0, 2.5, 2.5);
    ctx.fill();

    // Deeper SE-facing crescent shadow along lower-right cheek & right torso plane
    ctx.globalAlpha = prevAlpha * clamp(coolStrength * 0.245, 0, 0.26);
    ctx.beginPath();
    ctx.arc(headX + 0.6, headY + 0.5, 9.5, -0.15 * Math.PI, 0.62 * Math.PI);
    ctx.quadraticCurveTo(headX + 2.6, headY + 2.0, headX + 9.0, headY - 3.4);
    ctx.closePath();
    ctx.fill();

    roundedRectPath(ctx, leanX + 0.5, torsoTopY + 1.0, 6.8, hipY - torsoTopY + 1.2, 1.5, 4.6, 3.0, 1.0);
    ctx.fill();
  }

  // 2. Day / Dawn / Dusk NW Sunlight Rim Highlight along upper-left crown & NW shoulder
  const rimStrength = clamp((sunA * 1.35 + duskF * 0.86) * (1 - nightF * 0.68), 0, 0.92);
  if (rimStrength > 0.06) {
    ctx.strokeStyle = duskF > 0.28 ? COL_SUN_DUSK : COL_SUN_DAY;
    ctx.lineCap = "round";
    ctx.lineWidth = duskF > 0.28 ? 1.65 : 1.45;
    ctx.globalAlpha = prevAlpha * clamp(rimStrength * (duskF > 0.28 ? 0.52 : 0.44), 0, 0.48);
    ctx.beginPath();
    ctx.arc(headX, headY - 0.5, 10.1, Math.PI * 1.04, Math.PI * 1.54);
    ctx.stroke();

    ctx.lineWidth = duskF > 0.28 ? 1.5 : 1.35;
    ctx.globalAlpha = prevAlpha * clamp(rimStrength * (duskF > 0.28 ? 0.44 : 0.36), 0, 0.40);
    ctx.beginPath();
    ctx.moveTo(leanX - 6.6, torsoTopY + 5.6);
    ctx.quadraticCurveTo(leanX - 6.8, torsoTopY + 1.4, leanX - 2.8, torsoTopY + 0.4);
    ctx.stroke();
  }

  // 3. Warm Studio Lamp / Pendant Amber Bounce Rim in dusk / evening / night / ink-dark
  const warmAmt = Math.max(lampG, warmLift, darkUi ? 0.32 : 0);
  if (warmAmt > 0.18) {
    ctx.strokeStyle = COL_LAMP_WARM;
    ctx.lineCap = "round";
    ctx.lineWidth = 1.3;
    ctx.globalAlpha = prevAlpha * clamp(warmAmt * 0.26, 0, 0.25);
    ctx.beginPath();
    ctx.arc(headX, headY - 0.6, 10.0, Math.PI * 1.18, Math.PI * 1.82);
    ctx.stroke();

    ctx.lineWidth = 1.15;
    ctx.globalAlpha = prevAlpha * clamp(warmAmt * 0.20, 0, 0.20);
    ctx.beginPath();
    ctx.moveTo(leanX - 6.4, torsoTopY + 2.0);
    ctx.quadraticCurveTo(leanX, torsoTopY - 0.3, leanX + 6.4, torsoTopY + 2.0);
    ctx.stroke();
  }

  // 4. Desk Monitor Cool-Sky Bounce Reflection when seated working at a desk in dusk/night/darkUi
  if (isDeskWork) {
    const monStrength = Math.max(screenG, nightF * 0.85, darkUi ? 0.52 : 0);
    if (monStrength > 0.16) {
      const mSide = flipX;
      ctx.fillStyle = COL_SCREEN_BOUNCE;
      ctx.globalAlpha = prevAlpha * clamp(monStrength * 0.24, 0, 0.26);
      // Monitor glow kissing forward cheek/temple facing the screen
      ctx.beginPath();
      ctx.ellipse(headX + mSide * 5.6, headY + 0.4, 3.1, 4.6, mSide * 0.18, 0, TWO_PI);
      ctx.fill();
      // Subtle cool rim along monitor-facing shoulder/chest edge
      ctx.strokeStyle = COL_SCREEN_BOUNCE;
      ctx.lineWidth = 1.45;
      ctx.lineCap = "round";
      ctx.globalAlpha = prevAlpha * clamp(monStrength * 0.34, 0, 0.34);
      ctx.beginPath();
      ctx.moveTo(leanX + mSide * 6.8, torsoTopY + 2.4);
      ctx.quadraticCurveTo(leanX + mSide * 7.8, torsoTopY + 7.4, leanX + mSide * 6.2, hipY - 1.5);
      ctx.stroke();
      if (isFront) {
        ctx.globalAlpha = prevAlpha * clamp(monStrength * 0.14, 0, 0.16);
        ctx.beginPath();
        ctx.ellipse(headX + mSide * 1.8, headY + 1.2, 4.8, 3.8, 0, 0, TWO_PI);
        ctx.fill();
      }
    }
  }

  ctx.globalAlpha = prevAlpha;
}

/**
 * Built-in drifting manga `Z z` fallback when `env.drawFloatingZzz` is not provided.
 */
function drawBuiltinMangaZzz(ctx, x, y, simTime, phase, reducedMotion, scale = 1) {
  const prevAlpha = ctx.globalAlpha;
  const s = scale > 0 ? scale : 1;
  ctx.save();
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";

  for (let i = 0; i < 2; i++) {
    const t = reducedMotion ? (0.3 + i * 0.4) : ((simTime * 0.45 + phase * 0.3 + i * 0.5) % 1);
    const zx = x + (i * 5 + Math.sin(t * TWO_PI) * 2.4 + t * 4.5) * s;
    const zy = y - (t * 16 + i * 3) * s;
    const alpha = Math.sin(t * Math.PI) * 0.88;
    const fontSize = Math.round((8.5 + (1 - t) * 2.5 - i * 1.2) * s);
    ctx.globalAlpha = prevAlpha * alpha;
    ctx.font = `800 ${fontSize}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.strokeStyle = COL_MANGA_INK;
    ctx.lineWidth = 2.0 * s;
    ctx.strokeText(i === 0 ? "Z" : "z", zx, zy);
    ctx.fillStyle = COL_ZZZ_FILL;
    ctx.fillText(i === 0 ? "Z" : "z", zx, zy);
  }

  ctx.restore();
  ctx.globalAlpha = prevAlpha;
}

/**
 * Draws a crisp 4-point manga sparkle star (zero allocations).
 */
function drawMangaSparkleStar(ctx, cx, cy, rOuter, rInner, fillCol, strokeCol) {
  ctx.beginPath();
  ctx.moveTo(cx, cy - rOuter);
  ctx.lineTo(cx + rInner, cy - rInner);
  ctx.lineTo(cx + rOuter, cy);
  ctx.lineTo(cx + rInner, cy + rInner);
  ctx.lineTo(cx, cy + rOuter);
  ctx.lineTo(cx - rInner, cy + rInner);
  ctx.lineTo(cx - rOuter, cy);
  ctx.lineTo(cx - rInner, cy - rInner);
  ctx.closePath();
  ctx.fillStyle = fillCol;
  ctx.fill();
  if (strokeCol) {
    ctx.strokeStyle = strokeCol;
    ctx.lineWidth = 0.85;
    ctx.lineJoin = "round";
    ctx.stroke();
  }
}

/**
 * Draws crisp comic/manga micro-emote accents around illustrated sprites:
 * coffee steam curls, celebration sparkles, thinking twinkle, music notes, urgent sweat drop.
 */
function drawMangaEmoteAccents25D(
  ctx,
  a,
  charId,
  activity,
  headTopY,
  mirrorX,
  isWalking,
  isNap,
  isCheer,
  isAlert,
  isDeskWork,
  simTime,
  phase,
  reducedMotion,
  scale,
) {
  const prevAlpha = ctx.globalAlpha;
  const s = scale > 0 ? scale : 1;

  // 1. Cozy rising manga coffee steam wisps
  if (!isWalking && !isNap && (activity === "sit_coffee" || a.carryCup)) {
    const baseSx = mirrorX * 15 * s;
    const baseSy = -44 * s;
    ctx.strokeStyle = COL_STEAM_CREAM;
    ctx.lineCap = "round";
    ctx.lineWidth = 1.45 * s;
    for (let i = 0; i < 2; i++) {
      const t = reducedMotion ? (0.35 + i * 0.35) : ((simTime * 0.65 + phase + i * 0.5) % 1);
      const wave = Math.sin(t * TWO_PI + i) * 2.2 * s;
      const sx = baseSx + (i * 4.2 - 2.0) * s;
      const sy = baseSy - t * 14 * s;
      ctx.globalAlpha = prevAlpha * Math.sin(t * Math.PI) * 0.72;
      ctx.beginPath();
      ctx.moveTo(sx, sy + 5 * s);
      ctx.quadraticCurveTo(sx + wave, sy + 1.5 * s, sx - wave * 0.6, sy - 3 * s);
      ctx.stroke();
    }
    ctx.globalAlpha = prevAlpha;
  }

  // 2. Celebratory golden manga sparkles (`cheer_deliver`) — calm gentle twinkle, zero vertical hopping
  if (isCheer) {
    const pulse = reducedMotion ? 1 : 0.84 + 0.18 * Math.sin(simTime * 3.8 + phase);
    drawMangaSparkleStar(ctx, -22 * s, headTopY + 6 * s, 5.2 * s * pulse, 1.6 * s * pulse, COL_SPARKLE_GOLD, COL_MANGA_INK);
    drawMangaSparkleStar(ctx, 23 * s, headTopY + 10 * s, 4.4 * s * (1.72 - pulse * 0.72), 1.35 * s, COL_SPARKLE_GOLD, COL_MANGA_INK);
    drawMangaSparkleStar(ctx, 3 * s, headTopY - 8 * s, 3.6 * s * pulse, 1.15 * s, COL_MANGA_CREAM, COL_MANGA_INK);
    ctx.globalAlpha = prevAlpha;
  }

  // 3. Urgent manga sweat drop accent beside temple (`alert_help` / `a.urgent`) — calm & grounded, zero jumping
  if (isAlert) {
    const dx = mirrorX * 22 * s;
    const dy = headTopY + 15 * s;
    ctx.globalAlpha = prevAlpha * 0.88;
    ctx.fillStyle = COL_SWEAT_FILL;
    ctx.strokeStyle = COL_SWEAT_STROKE;
    ctx.lineWidth = 1.0 * s;
    ctx.beginPath();
    ctx.moveTo(dx, dy - 4.2 * s);
    ctx.quadraticCurveTo(dx + 3.0 * s, dy + 0.5 * s, dx, dy + 3.0 * s);
    ctx.quadraticCurveTo(dx - 3.0 * s, dy + 0.5 * s, dx, dy - 4.2 * s);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.globalAlpha = prevAlpha;
  }

  // 4. Thinking / inspecting board subtle manga insight sparkle
  if (!isWalking && !isNap && !isAlert && (activity === "inspect_board" || activity === "read_memory")) {
    const tw = reducedMotion ? 0.85 : 0.45 + 0.55 * Math.max(0, Math.sin(simTime * 2.8 + phase));
    if (tw > 0.55) {
      ctx.globalAlpha = prevAlpha * tw * 0.9;
      drawMangaSparkleStar(ctx, mirrorX * 19 * s, headTopY + 6 * s, 4.2 * s, 1.3 * s, COL_SPARKLE_GOLD, COL_MANGA_INK);
      ctx.globalAlpha = prevAlpha;
    }
  }

  // 5. Musician floating manga eighth note `♪`
  if (!isNap && !isAlert && (charId === "musician_f" || a.roleId === "musician") && !isDeskWork) {
    const t = reducedMotion ? 0.45 : ((simTime * 0.32 + phase * 0.5) % 1);
    if (t < 0.72) {
      const k = t / 0.72;
      const nx = mirrorX * (16 + Math.sin(k * Math.PI * 2) * 3.5) * s;
      const ny = headTopY + (6 - k * 14) * s;
      ctx.globalAlpha = prevAlpha * Math.sin(k * Math.PI) * 0.85;
      ctx.fillStyle = COL_MUSIC_CORAL;
      ctx.strokeStyle = COL_MANGA_INK;
      ctx.lineWidth = 0.85 * s;
      ctx.beginPath();
      ctx.ellipse(nx, ny, 2.4 * s, 1.8 * s, -0.35, 0, TWO_PI);
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(nx + 2.0 * s, ny - 0.5 * s);
      ctx.lineTo(nx + 2.0 * s, ny - 7.5 * s);
      ctx.quadraticCurveTo(nx + 5.8 * s, ny - 6.8 * s, nx + 5.2 * s, ny - 3.6 * s);
      ctx.stroke();
      ctx.globalAlpha = prevAlpha;
    }
  }
}

/**
 * Draws polished diegetic micro-status badges (Sleep moon medallion, Urgent [!] badge, Floating Zzz).
 */
function drawMicroStatusBadges(ctx, a, headX, headY, isWalking, isScheduledDoze, simTime, reducedMotion, drawFloatingZzz, scale = 1, isSpriteMode = false) {
  const s = scale > 0 ? scale : 1;
  const prevAlpha = ctx.globalAlpha;

  if (a.sleeping) {
    const mx = headX + (isSpriteMode ? 20.0 : 11.5) * s;
    const my = headY + (isSpriteMode ? 4.0 : -11.5) * s;
    // Sleek dark-slate medallion with crisp rim (steady, zero bounce)
    ctx.fillStyle = COL_MOON_BG;
    ctx.strokeStyle = COL_MOON_RIM;
    ctx.lineWidth = 1.1 * s;
    ctx.beginPath();
    ctx.arc(mx, my, 6.6 * s, 0, TWO_PI);
    ctx.fill();
    ctx.stroke();
    // Crisp golden crescent moon
    ctx.fillStyle = COL_MOON_GOLD;
    ctx.beginPath();
    ctx.arc(mx - 0.6 * s, my + 0.1 * s, 3.65 * s, 0, TWO_PI);
    ctx.fill();
    ctx.fillStyle = COL_MOON_BG;
    ctx.beginPath();
    ctx.arc(mx + 1.3 * s, my - 1.0 * s, 3.1 * s, 0, TWO_PI);
    ctx.fill();
    // Tiny sparkle speck
    ctx.fillStyle = COL_MOON_GOLD;
    ctx.beginPath();
    ctx.arc(mx + 2.4 * s, my - 2.4 * s, 0.78 * s, 0, TWO_PI);
    ctx.fill();
  } else if (a.urgent || a.activity === "alert_help") {
    // Rock-steady urgent [!] pill — ZERO vertical jumping or scale hopping; subtle calm outer halo opacity pulse only!
    const ringAlpha = reducedMotion ? 0.30 : (0.18 + 0.20 * (0.5 + 0.5 * Math.sin(simTime * 2.6)));
    const hat = a.hatKind || "";
    const tallHatPad = isSpriteMode
      ? 0
      : ((hat === "wizard") ? 7.5
        : (hat === "chef" || hat === "pilot" || hat === "detective" || hat === "astronaut" || hat === "fire" || hat === "hardhat") ? 4.5
          : hat ? 2.5
            : 0);
    const badgeY = isSpriteMode
      ? headY - 14.0 * s
      : headY - 24.0 - tallHatPad;

    ctx.save();
    ctx.translate(headX, badgeY);
    ctx.scale(s, s);

    // Subtle calm breathing outer alert halo (opacity only, ZERO shadowBlur, ZERO jump!)
    ctx.globalAlpha = prevAlpha * ringAlpha;
    roundedRectPath(ctx, -10.4, -9.4, 20.8, 18.2, 6.8);
    ctx.strokeStyle = COL_URGENT_RED;
    ctx.lineWidth = 1.6;
    ctx.stroke();
    ctx.globalAlpha = prevAlpha;

    // Subtle badge drop shadow (solid offset, ZERO shadowBlur)
    ctx.fillStyle = "rgba(18, 22, 32, 0.22)";
    roundedRectPath(ctx, -7.8, -6.2, 15.6, 14.0, 4.8);
    ctx.fill();

    // Pointer notch + crisp coral-red comic pill with dark espresso ink
    ctx.fillStyle = COL_URGENT_RED;
    ctx.beginPath();
    ctx.moveTo(-2.7, 6.0);
    ctx.lineTo(2.7, 6.0);
    ctx.lineTo(0, 9.2);
    ctx.closePath();
    ctx.fill();

    roundedRectPath(ctx, -8.2, -7.4, 16.4, 14.2, 5.0);
    ctx.fillStyle = COL_URGENT_RED;
    ctx.fill();
    ctx.strokeStyle = isSpriteMode ? COL_MANGA_INK : COL_WHITE;
    ctx.lineWidth = 1.45;
    ctx.stroke();

    // Subtle upper highlight bar inside pill
    ctx.strokeStyle = COL_URGENT_HI;
    ctx.lineWidth = 0.82;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(-4.2, -5.1); ctx.lineTo(4.2, -5.1);
    ctx.stroke();

    ctx.fillStyle = COL_WHITE;
    ctx.font = '800 10.5px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("!", 0, 0.2);
    ctx.restore();
    ctx.globalAlpha = prevAlpha;
  } else if ((isScheduledDoze || a.activity === "nap" || a.activity === "sleep") && !isWalking) {
    const zx = headX + (isSpriteMode ? 17.5 : 10.5) * s;
    const zy = headY + (isSpriteMode ? 2.5 : -10.5) * s;
    if (typeof drawFloatingZzz === "function") {
      drawFloatingZzz(zx, zy, a.phaseOffset || 0, 0.94 * s);
    } else {
      drawBuiltinMangaZzz(ctx, zx, zy, simTime, a.phaseOffset || 0, reducedMotion, s);
    }
  }
}

/**
 * Draws the sleek manga-inked task progress bar below active task runners (in world coords).
 */
function drawTaskProgressBar(ctx, baseX, baseY, a, simTime, reducedMotion, scale = 1, isSpriteMode = false, isDesk = false) {
  if (!a.task || (a.task.status !== "running" && a.priority !== "task_running") || a.urgent) return;
  const s = scale > 0 ? scale : 1;
  const bw = (isSpriteMode ? 36 : 26) * s;
  const bh = (isSpriteMode ? 5.6 : 4.6) * s;
  const bx = baseX - bw * 0.5;
  const by = baseY + (isSpriteMode ? (isDesk ? 22.0 : 10.5) : 7.5) * s;
  const prevAlpha = ctx.globalAlpha;

  // Recessed manga-inked track
  ctx.globalAlpha = prevAlpha * 0.86;
  ctx.fillStyle = COL_PROG_BG;
  roundedRectPath(ctx, bx - 1.3 * s, by - 1.2 * s, bw + 2.6 * s, bh + 2.4 * s, 3.2 * s);
  ctx.fill();

  ctx.globalAlpha = prevAlpha * (isSpriteMode ? 0.65 : 0.34);
  ctx.strokeStyle = isSpriteMode ? COL_MANGA_CREAM : COL_WHITE;
  ctx.lineWidth = 0.85 * s;
  ctx.stroke();

  // Animated progress fill bar + crisp leading highlight
  ctx.globalAlpha = prevAlpha;
  const prog = reducedMotion ? 0.62 : ((simTime * 0.34 + (a.phaseOffset || 0)) % 1);
  const fillW = Math.max(5.5 * s, bw * (0.24 + 0.68 * prog));
  ctx.fillStyle = COL_PROG_FILL;
  roundedRectPath(ctx, bx, by, fillW, bh - 1.6 * s, 1.5 * s);
  ctx.fill();

  ctx.fillStyle = COL_PROG_HI;
  roundedRectPath(ctx, bx + Math.max(0, fillW - 4.2 * s), by + 0.3 * s, Math.min(3.8 * s, fillW), bh - 2.3 * s, 1.0 * s);
  ctx.fill();
}

/**
 * Normalizes canonical 3/4 facing direction (`"down" | "up" | "left" | "right"`) from either
 * new 3/4 `env.dir` / `a.dir` or legacy isometric `a.face` (`"SW" | "SE" | "NW" | "NE"`).
 */
function resolveDirection25D(a, env, isWalking) {
  const raw = (env && env.dir) || a.dir || a.face || "down";
  if (raw === "down" || raw === "up" || raw === "left" || raw === "right") {
    return raw;
  }
  if (raw === "SW") return isWalking ? "left" : "down";
  if (raw === "SE") return isWalking ? "right" : "down";
  if (raw === "NW") return isWalking ? "left" : "up";
  if (raw === "NE") return isWalking ? "right" : "up";
  return "down";
}

/**
 * Selects the active sprite sheet (`walk` 4x3 or `actions` 4x2), cell `(col, row)`, and `mirrorX`
 * into `out` (zero heap allocations).
 *
 * Strict Pose Invariants:
 *  - `walk` sheet Col 1 is ALWAYS neutral feet-together standing (Cols 0, 2, 3 are active stride frames).
 *  - Stationary non-walking characters NEVER freeze on stride Col 0/2/3.
 *  - Seated bent-knee frames (`actions` Row 0) are ONLY selected when `seatKind` is a real seated slot
 *    (`sit_desk`, `sit_stool`, `sit_meet`, `sit_sofa`, `sit_pouf`, `sit_bistro`) AND `!isWalking` — ZERO air-sitting!
 *  - Desk computer work (`sit_desk`) and south-side meeting seats (`sit_meet` facing `"up"`) render
 *    clean back-facing neutral (`walk` Row 2, Col 1) looking away toward the monitor/table!
 *
 * @param {any} sheets
 * @param {string} dir
 * @param {string} activity
 * @param {string} seatKind
 * @param {boolean} isWalking
 * @param {boolean} isNap
 * @param {boolean} isCheer
 * @param {boolean} isAlert
 * @param {boolean} isChat
 * @param {boolean} isDeskWork
 * @param {number} walkCyc
 * @param {number} typingPhase
 * @param {number} simTime
 * @param {number} phase
 * @param {boolean} reducedMotion
 * @param {any} out
 * @param {string | null} [heldProp]
 * @param {boolean} [inTransit]
 */
export function selectSpriteFrame25D(
  sheets,
  dir,
  activity,
  seatKind,
  isWalking,
  isNap,
  isCheer,
  isAlert,
  isChat,
  isDeskWork,
  walkCyc,
  typingPhase,
  simTime,
  phase,
  reducedMotion,
  out,
  heldProp = null,
  inTransit = false,
) {
  const walkImg = sheets.walkImg;
  const walkMeta = sheets.walkMeta;
  const actionsImg = sheets.actionsImg;
  const actionsMeta = sheets.actionsMeta;
  const sideMirror = dir === "left" ? -1 : 1;
  const isSeatedSeat =
    !isWalking &&
    !inTransit &&
    (seatKind === "sit_desk" ||
      seatKind === "sit_stool" ||
      seatKind === "sit_meet" ||
      seatKind === "sit_sofa" ||
      seatKind === "sit_pouf" ||
      seatKind === "sit_bistro");

  // 1. Actively walking / running -> Walk sheet (4 cols x 3 rows: Row 0=down, Row 1=right [flip left], Row 2=up)
  if (isWalking && walkImg) {
    out.img = walkImg;
    out.meta = walkMeta;
    out.isAction = false;
    if (dir === "up") {
      out.row = 2;
      out.mirrorX = 1;
    } else if (dir === "right") {
      out.row = 1;
      out.mirrorX = 1;
    } else if (dir === "left") {
      out.row = 1;
      out.mirrorX = -1;
    } else {
      out.row = 0;
      out.mirrorX = 1;
    }
    if (reducedMotion) {
      out.col = 1;
    } else {
      const idx = Math.floor((((walkCyc / HALF_PI) % 4) + 4) % 4) & 3;
      out.col = idx;
    }
    return true;
  }

  // 1b. Temporarily paused mid-transit (e.g. crowded doorway yield past grace window) -> calm neutral Col 1!
  //     NEVER flash destination seated/emote `actions` poses before the actor actually arrives and stops.
  if (inTransit && walkImg) {
    out.img = walkImg;
    out.meta = walkMeta;
    out.isAction = false;
    out.col = 1;
    if (dir === "up") {
      out.row = 2;
      out.mirrorX = 1;
    } else if (dir === "right") {
      out.row = 1;
      out.mirrorX = 1;
    } else if (dir === "left") {
      out.row = 1;
      out.mirrorX = -1;
    } else {
      out.row = 0;
      out.mirrorX = 1;
    }
    return true;
  }

  // 2. Urgent / celebration standing emotes (calmly grounded when alert!)
  if (actionsImg && !isWalking && !inTransit) {
    if (isAlert) {
      out.img = actionsImg;
      out.meta = actionsMeta;
      out.isAction = true;
      out.row = 1;
      out.col = 3;
      out.mirrorX = sideMirror;
      return true;
    }
    if (isCheer) {
      out.img = actionsImg;
      out.meta = actionsMeta;
      out.isAction = true;
      out.row = 1;
      out.col = 2;
      out.mirrorX = sideMirror;
      return true;
    }
  }

  // 3. Computer desk work (`sit_desk`) & south-side meeting seat facing north -> BACK-FACING neutral (`walk` Row 2, Col 1)!
  if (!isWalking && !inTransit && (seatKind === "sit_desk" || (seatKind === "sit_meet" && dir === "up"))) {
    if (walkImg) {
      out.img = walkImg;
      out.meta = walkMeta;
      out.isAction = false;
      out.row = 2;
      out.col = 1;
      out.mirrorX = 1;
      return true;
    }
    if (actionsImg) {
      out.img = actionsImg;
      out.meta = actionsMeta;
      out.isAction = true;
      out.row = 0;
      out.col = 0;
      out.mirrorX = 1;
      return true;
    }
  }

  // 4. Real seated furniture ONLY (`sit_stool`, `sit_sofa`, `sit_pouf`, `sit_bistro`, non-up `sit_meet`)
  //    NEVER reachable when `seatKind === "stand"` or `"walk"` -> mathematically zero air-sitting!
  if (isSeatedSeat && actionsImg) {
    if (isNap) {
      out.img = actionsImg;
      out.meta = actionsMeta;
      out.isAction = true;
      out.row = 0;
      out.col = 3;
      out.mirrorX = sideMirror;
      return true;
    }
    if (
      seatKind === "sit_stool" ||
      seatKind === "sit_sofa" ||
      seatKind === "sit_pouf" ||
      seatKind === "sit_bistro"
    ) {
      out.img = actionsImg;
      out.meta = actionsMeta;
      out.isAction = true;
      out.row = 0;
      out.col = reducedMotion ? 2 : (Math.sin(simTime * 0.72 + phase) > 0.42 ? 3 : 2);
      out.mirrorX = sideMirror;
      return true;
    }
    if (seatKind === "sit_meet") {
      out.img = actionsImg;
      out.meta = actionsMeta;
      out.isAction = true;
      out.row = 0;
      out.col = 2;
      out.mirrorX = sideMirror;
      return true;
    }
  }

  // 5. Standing expressive actions (Row 1 of `actions` sheet — strictly standing feet on floor!)
  if (!isWalking && !inTransit && !isSeatedSeat && actionsImg) {
    if (isChat) {
      out.img = actionsImg;
      out.meta = actionsMeta;
      out.isAction = true;
      out.row = 1;
      out.col = 0;
      out.mirrorX = sideMirror;
      return true;
    }
    if (activity === "inspect_board" || activity === "read_memory") {
      out.img = actionsImg;
      out.meta = actionsMeta;
      out.isAction = true;
      out.row = 1;
      out.col = 1;
      out.mirrorX = sideMirror;
      return true;
    }
    // Standing barista serving behind bar or around cafe floor (holds serving tray upright — NEVER bent-knee!)
    if (heldProp === "servingTray" && (activity === "work_desk" || activity === "idle")) {
      out.img = actionsImg;
      out.meta = actionsMeta;
      out.isAction = true;
      out.row = 1;
      out.col = 0;
      out.mirrorX = sideMirror;
      return true;
    }
  }

  // 6. Idle / neutral standing (feet together!) -> Walk sheet Col 1 (NEVER stride Col 0!)
  if (walkImg) {
    out.img = walkImg;
    out.meta = walkMeta;
    out.isAction = false;
    out.col = 1;
    if (dir === "up") {
      out.row = 2;
      out.mirrorX = 1;
    } else if (dir === "right") {
      out.row = 1;
      out.mirrorX = 1;
    } else if (dir === "left") {
      out.row = 1;
      out.mirrorX = -1;
    } else {
      out.row = 0;
      out.mirrorX = 1;
    }
    return true;
  }

  // 7. Last-resort when only actionsImg is loaded (standing Row 1 Col 0 — never air-sitting!)
  if (actionsImg) {
    out.img = actionsImg;
    out.meta = actionsMeta;
    out.isAction = true;
    out.row = 1;
    out.col = 0;
    out.mirrorX = sideMirror;
    return true;
  }

  return false;
}

/**
 * Main 2.5D Manga Diorama Illustrated Colleague Renderer.
 *
 * `env` fields (caller should reuse a single scratch object per engine instance for zero GC!):
 * - `baseX`, `baseY` (or `wx`, `wy` / `sx`, `sy`): world ground foot anchor (`gridToWorld25D`)
 * - `dir`: `"down" | "up" | "left" | "right"` (falls back cleanly to `a.dir` or legacy `a.face`)
 * - `seatKind`: `"walk" | "stand" | "sit_desk" | "sit_stool" | "sit_meet" | "sit_sofa" | "sit_pouf" | "sit_bistro"`
 * - `activity`, `simTime` (or `animTime`), `walkCycle` (or `walkPhase`), `typingPhase`
 * - `scale`, `zoom`, `reducedMotion`, `lit`, `nightFactor` (or `nightAmt`), `darkUi`
 * - `isSelected` (`selected`), `isHovered` (`hovered`), `isPinned` (`pinned`), `urgent`, `isScheduledDoze`
 * - `drawFloatingZzz`: optional `(wx, wy, phaseOffset, scale) => void`
 *
 * Returns `cy` (effective grounded foot Y = `baseY - seatLift - bobY`) so caller aligns `screenBox`
 * (visual center `cy - 42 * scale`, head crown `cy - 86 * scale`).
 */
export function drawColleague25D(ctx, a, env) {
  const pal = a.pal || (a.pal = resolveColleaguePalette25D(a));

  const baseX = Number.isFinite(env.baseX)
    ? env.baseX
    : (Number.isFinite(env.wx) ? env.wx : (Number.isFinite(env.sx) ? env.sx : 0));
  const baseY = Number.isFinite(env.baseY)
    ? env.baseY
    : (Number.isFinite(env.wy) ? env.wy : (Number.isFinite(env.sy) ? env.sy : 0));
  const scale = Number.isFinite(env.scale) && env.scale > 0 ? env.scale : 1;
  const activity = env.activity || a.activity || "idle";
  const seatKind = env.seatKind || (a.moving ? "walk" : "stand");
  const simTime = Number.isFinite(env.simTime)
    ? env.simTime
    : (Number.isFinite(env.animTime) ? env.animTime : 0);
  const reducedMotion = Boolean(env.reducedMotion);
  const lit = env.lit || null;
  const darkUi = Boolean(env.darkUi);
  const nightFactor = Number.isFinite(env.nightFactor)
    ? env.nightFactor
    : (Number.isFinite(env.nightAmt) ? env.nightAmt : (lit ? (lit.nightFactor || 0) : 0));
  const isSelected = Boolean(env.isSelected ?? env.selected);
  const isHovered = Boolean(env.isHovered ?? env.hovered);
  const isPinned = Boolean(env.isPinned ?? env.pinned);
  const isUrgent = Boolean(env.urgent ?? a.urgent);
  const isScheduledDoze = Boolean(env.isScheduledDoze);

  const isWalking = env.isMoving !== undefined
    ? Boolean(env.isMoving)
    : (Boolean(a.moving) || seatKind === "walk");
  const inTransit = env.inTransit !== undefined
    ? Boolean(env.inTransit)
    : Boolean(a.moving);
  const isSeated = !isWalking && !inTransit && (
    seatKind === "sit_desk" ||
    seatKind === "sit_stool" ||
    seatKind === "sit_meet" ||
    seatKind === "sit_sofa" ||
    seatKind === "sit_pouf" ||
    seatKind === "sit_bistro"
  );
  const isDesk = !isWalking && !inTransit && seatKind === "sit_desk";
  const isStool = !isWalking && !inTransit && seatKind === "sit_stool";
  const isMeet = !isWalking && !inTransit && seatKind === "sit_meet";
  const isBistro = !isWalking && !inTransit && seatKind === "sit_bistro";
  const isSofa = !isWalking && !inTransit && seatKind === "sit_sofa";
  const isPouf = !isWalking && !inTransit && seatKind === "sit_pouf";
  const dir = resolveDirection25D(a, env, isWalking);
  const isFront = isDesk
    ? false
    : (a.face === "SW" || a.face === "SE" || (!a.face && dir !== "up") || dir === "down" || dir === "left" || dir === "right");
  const flipX = (dir === "right" || a.face === "SE" || a.face === "NE") ? 1 : -1;

  const isCheer = !isWalking && !inTransit && activity === "cheer_deliver";
  const isAlert = !isWalking && !inTransit && (isUrgent || activity === "alert_help");
  const isNap = !isWalking && !inTransit && (isScheduledDoze || activity === "nap" || activity === "sleep" || Boolean(a.sleeping) || activity === "sleeping_mode");
  const isChat = !isWalking && !inTransit && (activity === "chat_pair" || activity === "talking_to_player" || (a.waveTimer || 0) > 0);
  const isDeskWork = isDesk && activity === "work_desk";
  const isWorking = !inTransit && (isDesk || activity === "work_desk" || activity === "inspect_board" || activity === "read_memory");

  const phase = a.phaseOffset || 0;
  const breath = reducedMotion ? 0 : Math.sin(simTime * (isScheduledDoze ? 1.35 : 1.75) + phase);
  const wakePop = !isAlert && (a.wakeBounceTimer || 0) > 0 && !reducedMotion
    ? Math.sin((a.wakeBounceTimer / 0.55) * Math.PI) * 4.4
    : 0;

  const walkCyc = Number.isFinite(env.walkCycle)
    ? env.walkCycle
    : (Number.isFinite(env.walkPhase) ? env.walkPhase : (a.walkCycle || 0));
  const typingPhase = Number.isFinite(env.typingPhase) ? env.typingPhase : (a.typingPhase || 0);
  const runMul = a.running ? 1.24 : 1.0;
  const sinWalk = isWalking ? Math.sin(walkCyc) : 0;
  const cosWalk = isWalking ? Math.cos(walkCyc) : 0;
  // C-infinity continuous sinusoidal stride lift (0 at wide stride Col 0/2, 1 at passing Col 1/3, zero boundary cusps)
  const walkBob01 = (isWalking && !reducedMotion) ? (0.5 - 0.5 * Math.sin(walkCyc * 2)) : 0;

  // ============================================================================
  // Primary Path: AI-Drawn Illustrated Manga Sprite Sheets (4x3 Walk / 4x2 Actions)
  // ============================================================================
  const charId = resolveCharacterSheetId25D(a);
  const sheets = typeof ctx.drawImage === "function" ? getActorCharacterSheets25D(a, charId) : null;
  if (
    sheets &&
    selectSpriteFrame25D(
      sheets,
      dir,
      activity,
      seatKind,
      isWalking,
      isNap,
      isCheer,
      isAlert,
      isChat,
      isDeskWork,
      walkCyc,
      typingPhase,
      simTime,
      phase,
      reducedMotion,
      SPRITE_FRAME_SCRATCH,
      a.heldProp || null,
      inTransit,
    )
  ) {
    const frame = SPRITE_FRAME_SCRATCH;
    const img = frame.img;
    const meta = frame.meta;

    // NO non-walking actor state (alert, cheer_deliver, wake, idle) EVER jumps or hops vertically!
    // Walking uses continuous C-infinity sinusoidal bob (<= 1.75px run / <= 1.35px walk) with zero cusps.
    const airLift = isWalking
      ? walkBob01 * (a.running ? 1.75 : 1.35) * scale
      : 0;
    const bobY = airLift;

    const seatLift = (isStool ? 11.0
      : isDesk ? 1.8
        : (isMeet || isBistro) ? 5.0
          : isSofa ? 4.0
            : isPouf ? 2.0
              : 0) * scale;

    const idleSwayX = (!isWalking && !isNap && !isAlert && !reducedMotion)
      ? (isDesk
          ? Math.sin(simTime * 0.85 + phase) * 0.42 * scale
          : !isSeated
            ? Math.sin(simTime * 0.90 + phase) * 0.40 * scale
            : 0)
      : 0;

    const cx = baseX + idleSwayX;
    const cy = baseY - seatLift - bobY;

    // 1. Grounded 3/4 Contact Shadow & Crisp Ambient/Active Floor Halo
    drawFloorShadowAndRings(
      ctx,
      baseX,
      baseY,
      isSeated,
      isDesk,
      isStool,
      isWalking,
      sinWalk,
      frame.mirrorX,
      airLift,
      simTime,
      reducedMotion,
      isSelected,
      isHovered,
      isPinned,
      isUrgent,
      a.hex || pal.accent,
      nightFactor,
      darkUi,
      scale,
      true,
    );

    // 2. Compute exact source slice & footY-grounded destination rect (~106-110 visual world px tall!)
    const cols = (meta && meta.cols > 0) ? meta.cols : 4;
    const rows = (meta && meta.rows > 0) ? meta.rows : (frame.isAction ? 2 : 3);
    const natW = img.naturalWidth || img.width || (cols * ((meta && meta.cellW) || 160));
    const natH = img.naturalHeight || img.height || (rows * ((meta && meta.cellH) || 192));
    const cellW = natW / cols;
    const cellH = natH / rows;
    const metaCellH = (meta && meta.cellH > 0) ? meta.cellH : cellH;
    const rawFootY = meta && meta.footY > 0 ? meta.footY : metaCellH * 0.92;
    const footRatio = clamp(rawFootY <= 1.5 ? rawFootY : rawFootY / metaCellH, 0.55, 0.99);

    // Generous ~22% larger character presence (~100-108 visual px standing, ~94-100 seated)
    const destH = (isSeated ? 120 : 128) * scale;
    const destW = destH * (cellW / cellH);
    const drawX = -destW * 0.5;
    const drawY = -destH * footRatio;

    const sx = frame.col * cellW;
    const sy = frame.row * cellH;

    // 3. Calm, Smooth Organic Breathing & Locomotion Lean around Foot Anchor (0, 0) — ZERO twitching!
    let squashX = 1;
    let squashY = 1;
    let leanRad = 0;

    if (isWalking) {
      const land = reducedMotion ? 0 : (1 - walkBob01);
      squashY = 1 - land * 0.011;
      squashX = 1 + land * 0.007;
      const leanDir = Number.isFinite(env.walkLean)
        ? env.walkLean
        : (dir === "left" ? -1 : dir === "right" ? 1 : 0);
      leanRad = reducedMotion ? 0 : leanDir * (a.running ? 0.026 : 0.014);
    } else if (isDesk || isDeskWork) {
      // Calm, cozy focused breathing (~0.995..1.005) — ZERO rapid frame jitter or twitchy tapping!
      const workBreath = reducedMotion ? 0 : Math.sin(simTime * 1.55 + phase);
      squashY = 1 + workBreath * 0.005;
      squashX = 1 - workBreath * 0.003;
    } else if (isAlert) {
      // Calmly grounded alert stance (ultra-gentle breathing only, ZERO hopping!)
      const alertBreath = reducedMotion ? 0 : Math.sin(simTime * 1.8 + phase);
      squashY = 1 + alertBreath * 0.004;
      squashX = 1 - alertBreath * 0.0025;
    } else if (isCheer) {
      // Joyfully grounded celebration (raised arms + sparkles/confetti, ZERO hopping!)
      squashY = 1 + breath * 0.008;
      squashX = 1 - breath * 0.005;
    } else if (isChat) {
      squashY = 1 + breath * 0.007;
      squashX = 1 - breath * 0.004;
      leanRad = reducedMotion ? 0 : Math.sin(simTime * 2.1 + phase) * 0.009;
    } else {
      // Gentle idle / resting breathing squash & stretch (~0.993..1.007)
      squashY = 1 + breath * 0.007;
      squashX = 1 - breath * 0.004;
    }

    ctx.save();
    ctx.translate(cx, cy);
    if (env.suppressProceduralFallback) {
      const fadeAlpha = getOffice25DCharacterFadeAlpha(charId, 180);
      if (fadeAlpha < 1) ctx.globalAlpha *= fadeAlpha;
    }
    if (a.sleeping) ctx.globalAlpha *= 0.86;

    ctx.save();
    if (leanRad) ctx.rotate(leanRad);
    ctx.scale(frame.mirrorX * squashX, squashY);
    ctx.imageSmoothingEnabled = true;
    if ("imageSmoothingQuality" in ctx) ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, sx, sy, cellW, cellH, drawX, drawY, destW, destH);
    ctx.restore();

    // 4. Crisp Comic / Manga Micro-Emotes & Status Badges
    const headTopY = drawY + destH * 0.16;
    drawMangaEmoteAccents25D(
      ctx,
      a,
      charId,
      activity,
      headTopY,
      frame.mirrorX,
      isWalking,
      isNap,
      isCheer,
      isAlert,
      isDeskWork,
      simTime,
      phase,
      reducedMotion,
      scale,
    );

    drawMicroStatusBadges(
      ctx,
      a,
      0,
      headTopY,
      isWalking,
      isScheduledDoze,
      simTime,
      reducedMotion,
      env.drawFloatingZzz,
      scale,
      true,
    );

    ctx.restore();

    // 5. Recessed Task Progress Micro-Bar Below Feet (shifted below chair casters when seated at desk)
    drawTaskProgressBar(ctx, baseX, baseY, a, simTime, reducedMotion, scale, true, isDesk);

    return cy;
  }

  // ============================================================================
  // Browser Mid-Session Loading Guard: soft grounded shadow only (zero stick-figure flash!)
  // ============================================================================
  if (env.suppressProceduralFallback && isOffice25DCharacterLoading(charId, 1200)) {
    const airLift = isWalking
      ? walkBob01 * (a.running ? 1.75 : 1.35) * scale
      : 0;
    const seatLift = (isStool ? 11.0
      : isDesk ? 1.8
        : (isMeet || isBistro) ? 5.0
          : isSofa ? 4.0
            : isPouf ? 2.0
              : 0) * scale;
    drawFloorShadowAndRings(
      ctx,
      baseX,
      baseY,
      isSeated,
      isDesk,
      isStool,
      isWalking,
      sinWalk,
      flipX,
      airLift,
      simTime,
      reducedMotion,
      isSelected,
      isHovered,
      isPinned,
      isUrgent,
      a.hex || pal.accent,
      nightFactor,
      darkUi,
      scale,
      true,
    );
    return baseY - seatLift - airLift;
  }

  // ============================================================================
  // Lightweight Procedural Fallback (ONLY while WebP sheets load or in Node tests)
  // ============================================================================
  // Only active walking lifts feet — NO non-walking state (alert, cheer, wake, idle) ever hops vertically!
  const airLift = isWalking
    ? walkBob01 * (a.running ? 1.8 : 1.45)
    : 0;
  const bobY = airLift + (isWalking || isCheer || isAlert ? 0 : breath * 0.45);

  // Calibrated seat lifts
  const seatLift = isStool ? 13.4
    : isSofa ? 4.6
      : isDesk ? 5.0
        : (isMeet || isBistro) ? 5.0
          : isPouf ? 0.8
            : 0;

  // Idle subtle organic weight-shift micro-sway so standing colleagues feel alive
  const idleSwayX = (!isWalking && !isSeated && !isNap && !reducedMotion)
    ? Math.sin(simTime * 0.95 + phase) * 0.45
    : 0;

  const cx = baseX + idleSwayX;
  const cy = baseY - seatLift - bobY;

  // 1. Floor Rings & Grounded 2-Tier Contact Shadows (in world ground space)
  drawFloorShadowAndRings(
    ctx,
    baseX,
    baseY,
    isSeated,
    isDesk,
    isStool,
    isWalking,
    sinWalk,
    flipX,
    airLift,
    simTime,
    reducedMotion,
    isSelected,
    isHovered,
    isPinned,
    isUrgent,
    a.hex,
    nightFactor,
    darkUi,
    scale,
    false,
  );

  ctx.save();
  ctx.translate(cx, cy);
  if (scale !== 1) ctx.scale(scale, scale);
  if (a.sleeping) ctx.globalAlpha *= 0.84;
  const actorAlpha = ctx.globalAlpha;

  // 2. Iconic Anime 2.2-Head SD Anatomical Landmarks (compact cute torso + expressive larger head!)
  const isFemale = a.gender === "female";
  const chestLift = breath * 0.34;
  const hipY = isSeated ? (isPouf ? -12.2 : -13.0) : -14.2;
  const torsoTopY = isSeated ? (isPouf ? -26.2 : -27.2) : -28.6;
  const leanX = isWalking
    ? flipX * (a.running ? 1.65 : 0.88)
    : isDeskWork
      ? flipX * 1.05
      : isSofa
        ? -flipX * 0.55
        : isChat && !reducedMotion
          ? flipX * (0.45 + Math.sin(simTime * 2.6 + phase) * 0.35)
          : 0;

  // 3. Leg Kinematics (2-bone hip -> knee -> ankle)
  // Far leg is on the -flipX hip side in 3/4 view; near leg is on the +flipX side (wait: when facing right +1,
  // right side is closer to front-right OR left side? Let's put far hip at +flipX * 2.4 when !isFront, or:
  // In isometric 3/4 view, the side pointing AWAY from camera is far, and side pointing TOWARD camera is near!
  // For SW (isFront, flipX=-1) and SE (isFront, flipX=+1): the back/trailing hip is -flipX * 2.8, front hip is +flipX * 2.8?
  // Wait: facing SE (+x, +y): body faces down-right, so the far side (further NW/NE away from viewer) is +flipX (front-left shoulder/leg),
  // while the near side (closer SW toward viewer) is -flipX!
  // Let's keep hip/shoulder conventions crystal clear and physically consistent with 3/4 view:
  //   - Far side = +flipX * 2.6 (legs) / +flipX * 6.2 (arm) when isFront? WAIT:
  //     Think of a person standing facing down-right (SE, flipX = +1):
  //     - Their chest faces right-down (+x).
  //     - Their LEFT arm/leg (viewer's right, +x side) is FURTHER from the camera (partially tucked behind chest edge)!
  //     - Their RIGHT arm/leg (viewer's left, -x side) is CLOSER to the camera (in front of torso)!
  //     Wait: what about holding a coffee cup or gesturing forward in SE (+1)?
  //     If their near hand (-x shoulder) reaches forward across/out toward +x, OR their forward (+x) arm holds the cup out in front of them:
  //     When holding a cup out in front (`+flipX` direction), drawing the forward-reaching arm AFTER the torso (on top) ensures the cup & hand are NEVER hidden behind the torso!
  //     And the trailing (`-flipX`) arm drawn BEFORE the torso cleanly stays behind the back edge!
  //     Wait: let's check both! In classic 2.5D chibi/isometric illustration (including the existing `office-engine-25d.js`!):
  //     - `farArmX = -flipX * 6.5` (back edge of torso, drawn behind torso)
  //     - `nearArmX = +flipX * 6.6` (front-facing side of torso, drawn in front of torso, holding cup/clipboard/gesturing forward!)
  //     WAIT — check what happens visually when `flipX = +1` (facing right):
  //     - `-flipX` (left side of screen) is behind torso, `+flipX` (right side of screen) reaches forward toward the right with the coffee cup clearly visible in front!
  //     - That's why existing `office-engine-25d.js` put `farArmX = -flipX * 7.3` behind and `nearArmX = +flipX * 7.3` in front!
  //     - AND when `!isFront` (facing away, e.g. desk `NE`, `flipX = +1`): the forward-reaching arms (`+flipX` side) reach AWAY toward the desk/monitor, so BOTH arms should layer BEHIND the torso/head when `!isFront`!
  //     THAT'S SO SMART! Let's verify:
  //     - When `isFront === true`: far arm (`-flipX`) behind torso, near/forward arm (`+flipX`) in front of torso (so coffee cup, scroll, waving hand read super clearly!).
  //     - When `isFront === false` (facing away toward desk/counter/wall): BOTH arms reach forward AWAY from viewer (behind torso), except the viewer-facing shoulder cap overlaps cleanly on top!

  const farHipX = -flipX * 2.55;
  const nearHipX = flipX * 2.55;

  let farKneeX, farKneeY, farAnkleX, farAnkleY, farTilt, farLift;
  let nearKneeX, nearKneeY, nearAnkleX, nearAnkleY, nearTilt, nearLift;

  if (isSeated) {
    // Seated thigh & calf geometry tailored to each furniture type
    const kneeReach = isSofa ? 5.8 : isPouf ? 5.2 : isStool ? 3.1 : 4.6;
    const kneeDrop = isPouf ? 2.2 : isDesk ? 2.8 : isSofa ? 3.5 : isStool ? 2.4 : 3.2;
    const calfBack = isStool ? -1.1 : isSofa ? 0.9 : isPouf ? 0.7 : 0.45;
    const footY = isPouf ? -1.2 : isSofa ? 3.0 : isStool ? 3.0 : isDesk ? 1.8 : 2.2;
    const yTiltBack = isFront ? 0.6 : -1.0; // Facing away (NE/NW): knees angle slightly up (-y) into iso depth!

    farKneeX = farHipX + flipX * kneeReach;
    farKneeY = hipY + kneeDrop + yTiltBack;
    farAnkleX = farKneeX + flipX * calfBack;
    farAnkleY = footY + (isFront ? 0.2 : -0.8);
    farTilt = flipX * (isStool ? 0.14 : 0.04);
    farLift = 0;

    nearKneeX = nearHipX + flipX * kneeReach;
    nearKneeY = hipY + kneeDrop + yTiltBack + 0.5;
    nearAnkleX = nearKneeX + flipX * calfBack;
    nearAnkleY = footY + (isFront ? 0.6 : -0.4);
    nearTilt = flipX * (isStool ? 0.14 : 0.04);
    nearLift = 0;
  } else if (isWalking) {
    const strideAmp = 5.4 * runMul;
    // Near leg phase = walkCyc; Far leg phase = walkCyc + PI
    const sN = sinWalk;
    const cN = cosWalk;
    const sF = -sinWalk;
    const cF = -cosWalk;

    nearLift = Math.max(0, cN) * (a.running ? 3.6 : 2.5);
    farLift = Math.max(0, cF) * (a.running ? 3.6 : 2.5);

    nearAnkleX = nearHipX + flipX * sN * strideAmp;
    nearAnkleY = -2.2 - nearLift;
    nearKneeX = (nearHipX + nearAnkleX) * 0.5 + flipX * (1.25 + nearLift * 0.52);
    nearKneeY = (hipY + nearAnkleY) * 0.5 - nearLift * 0.36;
    nearTilt = flipX * (-sN * 0.20 + (nearLift > 0.35 ? -0.12 : 0));

    farAnkleX = farHipX + flipX * sF * strideAmp;
    farAnkleY = -2.2 - farLift;
    farKneeX = (farHipX + farAnkleX) * 0.5 + flipX * (1.25 + farLift * 0.52);
    farKneeY = (hipY + farAnkleY) * 0.5 - farLift * 0.36;
    farTilt = flipX * (-sF * 0.20 + (farLift > 0.35 ? -0.12 : 0));
  } else {
    // Standing stance (relaxed contrapposto / joyful wider jump stance when cheering)
    const spread = isCheer ? 1.45 : isAlert ? 0.85 : 0.35;
    const kneeBend = isCheer ? 1.3 : 0.55;
    farAnkleX = farHipX - flipX * spread;
    farAnkleY = -2.1;
    farKneeX = (farHipX + farAnkleX) * 0.5 + flipX * kneeBend;
    farKneeY = (hipY + farAnkleY) * 0.5;
    farTilt = isCheer ? -flipX * 0.14 : 0;
    farLift = airLift;

    nearAnkleX = nearHipX + flipX * (spread + 0.3);
    nearAnkleY = -2.0;
    nearKneeX = (nearHipX + nearAnkleX) * 0.5 + flipX * kneeBend;
    nearKneeY = (hipY + nearAnkleY) * 0.5;
    nearTilt = isCheer ? flipX * 0.14 : 0;
    nearLift = airLift;
  }

  // 4. Arm Kinematics (trim anime SD shoulder pivots aligned to torso!)
  const shY = torsoTopY + 2.15 - chestLift * 0.38;
  const shSpan = isFemale ? 5.65 : 6.05;
  const farShX = leanX - flipX * shSpan;
  const nearShX = leanX + flipX * (shSpan + 0.1);

  const typeOsc = isDeskWork && !reducedMotion ? Math.sin(typingPhase || simTime * 2.4) * 0.45 : 0;
  const waveOsc = (isAlert || isCheer || (a.waveTimer || 0) > 0) && !reducedMotion
    ? Math.sin(simTime * (isAlert ? 3.2 : 7.5) + phase)
    : 0;
  const sipWave = (!isWalking && a.carryCup && a.activity === "sit_coffee")
    ? (reducedMotion ? 0.25 : Math.max(0, Math.sin(simTime * 1.3 + phase)))
    : 0;
  const isSipping = sipWave > 0.58;

  // Determine held prop kind for near hand (and satchel for mailBag)
  let handPropKind = "";
  if (!isDesk && !isAlert && !isCheer && !isNap) {
    if (a.heldProp === "servingTray" && a.activity !== "sit_coffee") {
      handPropKind = "servingTray";
    } else if (a.carryCup) {
      handPropKind = "coffee";
    } else if (a.heldProp === "questScroll") {
      handPropKind = "questScroll";
    }
  }
  const hasMailBag = a.heldProp === "mailBag" || a.activity === "carry_depart";

  let farElX, farElY, farWrX, farWrY;
  let nearElX, nearElY, nearWrX, nearWrY;

  if (isDeskWork) {
    // Both arms bent cleanly forward toward keyboard (tucked elbows — never flaring outward!)
    const upOffset = isFront ? 0 : -2.8;
    farElX = farShX + flipX * 2.2;
    farElY = shY + 4.8 + upOffset * 0.3;
    farWrX = leanX + flipX * 2.4;
    farWrY = shY + 4.2 + upOffset + typeOsc * 1.4;

    nearElX = nearShX + flipX * 0.75;
    nearElY = shY + 5.0 + upOffset * 0.3;
    nearWrX = nearShX + flipX * 3.7;
    nearWrY = shY + 4.0 + upOffset - typeOsc * 1.4;
  } else if (isCheer) {
    // Both arms raised high in celebratory V!
    farElX = farShX - flipX * 3.2;
    farElY = shY - 3.0;
    farWrX = farShX - flipX * 5.6 + waveOsc * 1.4;
    farWrY = shY - 9.2 + Math.abs(waveOsc) * 1.2;

    nearElX = nearShX + flipX * 3.4;
    nearElY = shY - 3.2;
    nearWrX = nearShX + flipX * 5.8 - waveOsc * 1.4;
    nearWrY = shY - 9.6 + Math.abs(waveOsc) * 1.2;
  } else if (isAlert) {
    // Near arm waving high energetically, far arm poised out for attention
    farElX = farShX - flipX * 2.2;
    farElY = shY + 4.4;
    farWrX = farShX - flipX * 3.2;
    farWrY = shY + 8.6;

    nearElX = nearShX + flipX * 3.6;
    nearElY = shY - 2.6;
    nearWrX = nearShX + flipX * 5.4 + waveOsc * 3.0;
    nearWrY = shY - 9.0 + Math.abs(waveOsc) * 0.9;
  } else if (isNap && isSeated) {
    // Hands relaxed gently in lap
    farElX = farShX + flipX * 0.8;
    farElY = shY + 6.0;
    farWrX = farShX + flipX * 3.2;
    farWrY = hipY + 0.5;

    nearElX = nearShX - flipX * 0.2;
    nearElY = shY + 6.0;
    nearWrX = nearShX - flipX * 1.8;
    nearWrY = hipY + 0.8;
  } else if (handPropKind === "coffee") {
    // Near arm bent gracefully holding coffee cup, lifting smoothly on sip cycle (stays clear of face/mustache!)
    const sipLift = sipWave * 4.4;
    farElX = farShX - flipX * 0.6;
    farElY = shY + 5.6;
    farWrX = farShX + flipX * (isSeated ? 2.4 : 0.4);
    farWrY = shY + (isSeated ? 9.4 : 10.6);

    nearElX = nearShX + flipX * (1.4 - sipLift * 0.10);
    nearElY = shY + 5.2 - sipLift * 0.32;
    nearWrX = nearShX + flipX * (5.5 - sipLift * 0.24);
    nearWrY = shY + 4.4 - sipLift;
  } else if (handPropKind === "servingTray") {
    // Barista poised arm carrying serving tray level
    farElX = farShX - flipX * 0.7;
    farElY = shY + 5.4;
    farWrX = farShX - flipX * 0.2;
    farWrY = shY + 10.4;

    nearElX = nearShX + flipX * 1.4;
    nearElY = shY + 4.8;
    nearWrX = nearShX + flipX * 5.2;
    nearWrY = shY + 3.2 + (isWalking ? Math.abs(sinWalk) * 0.6 : breath * 0.35);
  } else if (handPropKind === "questScroll") {
    // Holding clipboard/scroll neatly in front
    farElX = farShX - flipX * 0.6;
    farElY = shY + 5.6;
    farWrX = farShX + flipX * 0.6;
    farWrY = shY + 10.4;

    nearElX = nearShX + flipX * 1.2;
    nearElY = shY + 5.2;
    nearWrX = nearShX + flipX * 4.4;
    nearWrY = shY + 4.6 + breath * 0.3;
  } else if (isChat) {
    // Expressive conversational hand gesture
    const gest = reducedMotion ? 0.3 : Math.sin(simTime * 5.8 + phase);
    farElX = farShX - flipX * 0.8;
    farElY = shY + 5.6;
    farWrX = farShX + flipX * (isSeated ? 2.0 : 0.4);
    farWrY = shY + (isSeated ? 9.6 : 10.6);

    nearElX = nearShX + flipX * 1.8;
    nearElY = shY + 4.8;
    nearWrX = nearShX + flipX * (4.8 + gest * 1.1);
    nearWrY = shY + 2.8 - gest * 2.1;
  } else if (isWalking) {
    // Natural counter-swinging walking arms with soft elbow bend
    const armAmp = 5.0 * runMul;
    // Far arm swings WITH near leg (`sinWalk`), near arm swings OPPOSITE (`-sinWalk`)
    const fSw = flipX * sinWalk * armAmp;
    const nSw = -flipX * sinWalk * armAmp;

    farElX = farShX + fSw * 0.46 - flipX * 0.65;
    farElY = shY + 5.4 - Math.abs(fSw) * 0.14;
    farWrX = farShX + fSw;
    farWrY = shY + 10.4 - Math.abs(fSw) * 0.28;

    nearElX = nearShX + nSw * 0.46 - flipX * 0.65;
    nearElY = shY + 5.4 - Math.abs(nSw) * 0.14;
    nearWrX = nearShX + nSw;
    nearWrY = shY + 10.4 - Math.abs(nSw) * 0.28;
  } else {
    // Relaxed natural standing/seated arm hang with subtle elbow curve & breathing
    const relaxShift = isSeated ? flipX * 2.2 : 0;
    farElX = farShX - flipX * 0.9;
    farElY = shY + 5.5;
    farWrX = farShX + relaxShift - flipX * 0.3;
    farWrY = shY + (isSeated ? 9.8 : 10.8) + breath * 0.25;

    nearElX = nearShX + flipX * 0.85;
    nearElY = shY + 5.5;
    nearWrX = nearShX + relaxShift + flipX * 0.65;
    nearWrY = shY + (isSeated ? 9.8 : 10.8) + breath * 0.25;
  }

  // 5. Head Landmark & Hair Sway
  const dozeNod = isScheduledDoze
    ? (1.7 + (reducedMotion ? 0 : Math.max(0, Math.sin(simTime * 1.15 + phase)) * 1.3))
    : 0;
  const chatNod = isChat && !reducedMotion ? Math.sin(simTime * 3.4 + phase) * 0.6 : 0;
  const sipTilt = isSipping ? -0.45 : 0;
  const headX = leanX * 1.05;
  const headY = torsoTopY - 10.7 - chestLift * 0.55 + dozeNod + chatNod + sipTilt;

  const hairSway = isWalking
    ? (-flipX * (0.85 + Math.abs(sinWalk) * 1.05) * runMul + (reducedMotion ? 0 : Math.sin(walkCyc * 2) * 0.35))
    : isCheer
      ? (reducedMotion ? 0 : Math.sin(simTime * 8.2 + phase) * 1.6)
      : (reducedMotion ? 0 : Math.sin(simTime * 1.6 + phase) * 0.28);

  // ============================================================================
  // Depth-Ordered Painter Pipeline (Proper Front & Back View Occlusion!)
  // ============================================================================

  // A. Seat Cushion Contact AO (under seated hips) & Under-Shoe Foot Contact Shadows
  if (isSeated) {
    drawSeatCushionContactAO(ctx, hipY, seatKind, flipX, actorAlpha);
  }
  if (!isStool) {
    drawFootContactShadow(ctx, farAnkleX, farAnkleY + 2.2 + farLift, farLift, flipX, actorAlpha);
    drawFootContactShadow(ctx, nearAnkleX, nearAnkleY + 2.2 + nearLift, nearLift, flipX, actorAlpha);
  }

  // B. Far Leg
  drawArticulatedLeg(
    ctx, farHipX, hipY, farKneeX, farKneeY, farAnkleX, farAnkleY,
    farTilt, flipX, isFront, true, pal, a.legs || "pants", a.coat || "hoodie", a.roleId || "coder",
  );

  // C. Far Arm (and when facing away `!isFront`, also draw the forward-reaching near arm behind the torso!)
  drawArticulatedArm(ctx, farShX, shY, farElX, farElY, farWrX, farWrY, flipX, true, pal, a.coat || "hoodie");
  if (!isFront) {
    drawArticulatedArm(ctx, nearShX, shY, nearElX, nearElY, nearWrX, nearWrY, flipX, false, pal, a.coat || "hoodie");
    if (handPropKind) {
      drawColleagueHeldProp25D(ctx, nearWrX, nearWrY, flipX, simTime, reducedMotion, pal, handPropKind, phase, isSipping);
    }
  }

  // D. Back Hair Layer (flows naturally behind shoulders & torso!)
  drawColleagueBackHair25D(ctx, headX, headY, isFront, flipX, hairSway, pal, a.hairStyle || "short", a.hatKind || "");

  // E. Near Leg
  drawArticulatedLeg(
    ctx, nearHipX, hipY, nearKneeX, nearKneeY, nearAnkleX, nearAnkleY,
    nearTilt, flipX, isFront, false, pal, a.legs || "pants", a.coat || "hoodie", a.roleId || "coder",
  );

  // F. Lower Garment (waistband / pleated skirt / shorts / coat flare)
  drawColleagueLowerGarment25D(
    ctx,
    hipY,
    flipX,
    isFront,
    isSeated,
    isWalking ? sinWalk : 0,
    pal,
    a.legs || "pants",
    a.coat || "hoodie",
  );

  // G. Tailored Sculpted Anime SD Torso Outfit (zero-GC via reused TORSO_OPTS)
  TORSO_OPTS.torsoTopY = torsoTopY;
  TORSO_OPTS.hipY = hipY;
  TORSO_OPTS.chestLift = chestLift;
  TORSO_OPTS.leanX = leanX;
  TORSO_OPTS.flipX = flipX;
  TORSO_OPTS.isFront = isFront;
  TORSO_OPTS.gender = a.gender || "male";
  TORSO_OPTS.pal = pal;
  TORSO_OPTS.coat = a.coat || "hoodie";
  TORSO_OPTS.legs = a.legs || "pants";
  TORSO_OPTS.torsoDetail = a.torsoDetail || "";
  TORSO_OPTS.roleId = a.roleId || "coder";
  TORSO_OPTS.heldProp = a.heldProp || null;
  TORSO_OPTS.activity = a.activity || "idle";
  drawColleagueTorsoOutfit25D(ctx, TORSO_OPTS);

  // Optional crossbody leather mail satchel slung neatly at hip
  if (hasMailBag) {
    drawColleagueHeldProp25D(
      ctx,
      leanX - flipX * 6.9,
      hipY - 1.8,
      flipX,
      simTime,
      reducedMotion,
      pal,
      "mailBag",
      phase,
      false,
    );
  }

  // H. Slender Anime Neck, Dainty Ears & Sculpted Anime Mochi-Chibi Head
  drawNeckAndSculptedHead(ctx, headX, headY, torsoTopY, flipX, isFront, pal);

  // I. Sparkling Japanese Anime Face + Face Accessories (when facing viewer)
  if (isFront) {
    const eyeCx = headX + flipX * 1.55;
    // Natural seeded periodic blink (~3.4–4.2s)
    const blinkPeriod = 3.45 + ((a.seed || 0) % 75) * 0.01;
    const blinkPhase = (simTime + phase * 1.7) % blinkPeriod;
    const isBlinking = !reducedMotion && blinkPhase > blinkPeriod - 0.13;

    let expr = "calm";
    if (isNap) expr = "sleep";
    else if (isCheer) expr = "cheer";
    else if (isAlert) expr = "alert";
    else if (isSipping) expr = "sip";
    else if (isBlinking) expr = "blink";
    else if (isChat) expr = "chat";
    else if (isWorking) expr = "work";

    drawExpressiveFace(
      ctx,
      headX,
      headY,
      eyeCx,
      flipX,
      pal,
      expr,
      simTime,
      phase,
      reducedMotion,
      a.coat || "hoodie",
      a.beardKind || "",
      isFemale,
    );

    drawColleagueFaceAccessories25D(
      ctx,
      eyeCx,
      headY,
      flipX,
      pal,
      a.eyeStyle || "",
      a.beardKind || "",
      a.coat || "hoodie",
    );
  }

  // J. Front Hair Crown, Bangs, Sheen & Hat (layers cleanly over forehead/face/visor!)
  drawColleagueFrontHairAndHat25D(
    ctx,
    headX,
    headY,
    isFront,
    flipX,
    hairSway,
    pal,
    a.hairStyle || "short",
    a.hatKind || "",
    a.coat || "hoodie",
    a.roleId || "coder",
  );

  // K. Near Arm & Held Prop (when facing viewer — draws cleanly in front of torso!)
  if (isFront) {
    drawArticulatedArm(ctx, nearShX, shY, nearElX, nearElY, nearWrX, nearWrY, flipX, false, pal, a.coat || "hoodie");
    if (handPropKind) {
      drawColleagueHeldProp25D(ctx, nearWrX, nearWrY, flipX, simTime, reducedMotion, pal, handPropKind, phase, isSipping);
    }
  }

  // L. Real-Time Scene Lighting Integration (NW sun/dusk rim, nocturnal SE shade, desk monitor glow, lamp warm kiss)
  drawSceneLightingOverlay(
    ctx,
    headX,
    headY,
    torsoTopY,
    hipY,
    leanX,
    flipX,
    isFront,
    isDeskWork,
    lit,
    darkUi,
  );

  // M. Diegetic Micro-Status Indicators
  drawMicroStatusBadges(
    ctx,
    a,
    headX,
    headY,
    isWalking,
    isScheduledDoze,
    simTime,
    reducedMotion,
    env.drawFloatingZzz,
  );

  ctx.restore();

  // N. Recessed Task Progress Bar in world coordinates below feet
  drawTaskProgressBar(ctx, baseX, baseY, a, simTime, reducedMotion);

  return cy;
}

/**
 * Upgraded Cozy Bedroom Bed Sleeper Renderer (`drawLyingColleagueOnBed25D`).
 * Primary path crops the character's head/upper shoulders from their illustrated manga sprite sheet,
 * nestles them gently on the pillow with a cozy tucked duvet fold, bedroom lamp rim, and floating Zzz.
 * Falls back cleanly to the procedural sleeper when sprites are loading or in Node tests.
 *
 * `env` fields (reusable scratch object):
 * - `headX`, `headY`: world coords of pillow head center
 * - `shoulderX`, `shoulderY`: world coords of tucked shoulder center
 * - `bedX`, `bedY`, `bedW`, `bedH`: optional bed bounds in 3/4 world space
 * - `breath`: `-1..+1` breathing wave
 * - `simTime`, `scale`, `lit`, `darkUi`, `lampOn`, `drawFloatingZzz`
 */
export function drawLyingColleagueOnBed25D(ctx, a, bed, env) {
  const pal = a.pal || (a.pal = resolveColleaguePalette25D(a));
  const isEastHead = bed && bed.facing === "left";
  const dirSign = isEastHead ? -1 : 1;

  const headX = Number.isFinite(env.headX) ? env.headX : (Number.isFinite(env.bedX) ? env.bedX : 0);
  const headY = Number.isFinite(env.headY) ? env.headY : (Number.isFinite(env.bedY) ? env.bedY : 0);
  const shoulderX = Number.isFinite(env.shoulderX) ? env.shoulderX : headX + dirSign * 10;
  const shoulderY = Number.isFinite(env.shoulderY) ? env.shoulderY : headY + 8;
  const breath = Number.isFinite(env.breath) ? env.breath : 0;
  const simTime = Number.isFinite(env.simTime) ? env.simTime : 0;
  const scale = Number.isFinite(env.scale) && env.scale > 0 ? env.scale : 1;
  const lit = env.lit || null;
  const darkUi = Boolean(env.darkUi);
  const lampOn = Boolean(env.lampOn);
  const prevAlpha = ctx.globalAlpha;

  // ============================================================================
  // Primary Path: Illustrated Manga Sprite Head/Upper-Body Crop on Pillow
  // ============================================================================
  const charId = resolveCharacterSheetId25D(a);
  const sheets = typeof ctx.drawImage === "function" ? getActorCharacterSheets25D(a, charId) : null;
  const srcImg = sheets ? (sheets.walkImg || sheets.actionsImg) : null;
  const srcMeta = sheets ? (sheets.walkImg ? sheets.walkMeta : sheets.actionsMeta) : null;

  if (srcImg) {
    const isWalk = srcImg === sheets.walkImg;
    const cols = (srcMeta && srcMeta.cols > 0) ? srcMeta.cols : 4;
    const rows = (srcMeta && srcMeta.rows > 0) ? srcMeta.rows : (isWalk ? 3 : 2);
    const natW = srcImg.naturalWidth || srcImg.width || (cols * ((srcMeta && srcMeta.cellW) || 160));
    const natH = srcImg.naturalHeight || srcImg.height || (rows * ((srcMeta && srcMeta.cellH) || 192));
    const cellW = natW / cols;
    const cellH = natH / rows;
    const metaCellH = (srcMeta && srcMeta.cellH > 0) ? srcMeta.cellH : cellH;
    const rawFootY = (srcMeta && srcMeta.footY > 0) ? srcMeta.footY : metaCellH * 0.92;
    const footRatio = clamp(rawFootY <= 1.5 ? rawFootY : rawFootY / metaCellH, 0.55, 0.99);

    // Front-facing neutral frame: walk (row 0, col 1) or resting action (row 0, col 3)
    const frameCol = isWalk ? 1 : 3;
    const frameRow = 0;
    const frameX = frameCol * cellW;
    const frameY = frameRow * cellH;

    // Crop head + upper collar cleanly from top ~56% of character height
    const cropX = frameX + cellW * 0.14;
    const cropY = frameY + cellH * 0.03;
    const cropW = cellW * 0.72;
    const cropH = cellH * (footRatio * 0.56);

    const nightF = lit ? (lit.nightFactor || 0) : 0;
    const coolStrength = Math.max(nightF, darkUi ? 0.45 : 0);

    ctx.save();
    if (env.suppressProceduralFallback) {
      const fadeAlpha = getOffice25DCharacterFadeAlpha(charId, 180);
      if (fadeAlpha < 1) ctx.globalAlpha *= fadeAlpha;
    }
    ctx.translate(headX, headY + breath * 0.45 * scale);
    ctx.rotate(dirSign > 0 ? -0.18 : 0.18);
    ctx.scale(scale, scale);

    // 1. Soft 2-tier pillow indentation AO shadow beneath head
    ctx.fillStyle = COL_SHADOW_WARM;
    ctx.globalAlpha = prevAlpha * 0.15;
    ctx.beginPath();
    ctx.ellipse(0.5, 4.2, 18.5, 12.2, 0, 0, TWO_PI);
    ctx.fill();

    ctx.fillStyle = COL_SHADOW_DEEP;
    ctx.globalAlpha = prevAlpha * 0.20;
    ctx.beginPath();
    ctx.ellipse(0.3, 3.0, 14.5, 9.2, 0, 0, TWO_PI);
    ctx.fill();
    ctx.globalAlpha = prevAlpha;

    // 2. Clipped illustrated head + collar resting snugly on pillow
    ctx.save();
    ctx.beginPath();
    ctx.ellipse(0, -1.5, 19.5, 17.5, 0, 0, TWO_PI);
    ctx.clip();

    ctx.imageSmoothingEnabled = true;
    if ("imageSmoothingQuality" in ctx) ctx.imageSmoothingQuality = "high";
    const dstW = 42;
    const dstH = dstW * (cropH / cropW);
    if (isEastHead) {
      ctx.save();
      ctx.scale(-1, 1);
      ctx.drawImage(srcImg, cropX, cropY, cropW, cropH, -dstW * 0.5, -dstH * 0.54, dstW, dstH);
      ctx.restore();
    } else {
      ctx.drawImage(srcImg, cropX, cropY, cropW, cropH, -dstW * 0.5, -dstH * 0.54, dstW, dstH);
    }

    // Subtle serene sleep shadow & warm lamp glow inside head silhouette
    if (coolStrength > 0.15) {
      ctx.fillStyle = COL_NIGHT_SHADE;
      ctx.globalAlpha = prevAlpha * clamp(coolStrength * 0.15, 0, 0.16);
      ctx.fillRect(-22, -22, 44, 44);
    }
    ctx.restore();
    ctx.globalAlpha = prevAlpha;

    // Warm bedside lamp amber rim hugging top crown
    if (lampOn || (lit && (lit.lampGlow || 0) > 0.25)) {
      ctx.strokeStyle = COL_LAMP_WARM;
      ctx.lineWidth = 1.65;
      ctx.lineCap = "round";
      ctx.globalAlpha = prevAlpha * 0.34;
      ctx.beginPath();
      ctx.arc(0, -2.0, 16.5, Math.PI * 1.12, Math.PI * 1.88);
      ctx.stroke();
      ctx.globalAlpha = prevAlpha;
    }

    // 3. Cozy manga-inked tucked duvet cuff curving across chin/collar
    const cuffY = 10.5 + breath * 0.35;
    ctx.fillStyle = COL_DUVET_CUFF;
    ctx.beginPath();
    ctx.moveTo(-18.5, cuffY + 1.8);
    ctx.quadraticCurveTo(0, cuffY - 4.4, 18.5, cuffY + 1.8);
    ctx.quadraticCurveTo(16.5, cuffY + 8.6, 0, cuffY + 7.4);
    ctx.quadraticCurveTo(-16.5, cuffY + 8.6, -18.5, cuffY + 1.8);
    ctx.closePath();
    ctx.fill();

    // Soft linen fold crease & warm espresso manga contour
    ctx.fillStyle = COL_DUVET_SHADE;
    ctx.globalAlpha = prevAlpha * 0.65;
    ctx.beginPath();
    ctx.moveTo(-15.5, cuffY + 3.6);
    ctx.quadraticCurveTo(0, cuffY - 0.6, 15.5, cuffY + 3.6);
    ctx.quadraticCurveTo(0, cuffY + 6.4, -15.5, cuffY + 3.6);
    ctx.closePath();
    ctx.fill();

    ctx.globalAlpha = prevAlpha * 0.85;
    ctx.strokeStyle = COL_MANGA_INK;
    ctx.lineWidth = 1.25;
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(-18.2, cuffY + 1.8);
    ctx.quadraticCurveTo(0, cuffY - 4.4, 18.2, cuffY + 1.8);
    ctx.stroke();
    ctx.globalAlpha = prevAlpha;

    ctx.restore();

    // 4. Floating Zzz above pillow
    const zX = headX + (isEastHead ? -14 : 14) * scale;
    const zY = headY - 14 * scale;
    if (typeof env.drawFloatingZzz === "function") {
      env.drawFloatingZzz(zX, zY, a.phaseOffset || 0, 0.9 * scale);
    } else {
      drawBuiltinMangaZzz(ctx, zX, zY, simTime, a.phaseOffset || 0, false, scale);
    }
    return;
  }

  if (env.suppressProceduralFallback && isOffice25DCharacterLoading(charId, 1200)) {
    return;
  }

  // ============================================================================
  // Procedural Fallback (while sprites decode or in headless Node tests)
  // ============================================================================
  ctx.save();

  // 1. Cozy Shoulders, Collar & Relaxed Hand Peeking Out From Under the Top Sheet Cuff
  ctx.save();
  ctx.translate(shoulderX, shoulderY);
  ctx.rotate(dirSign > 0 ? 0.44 : -2.70);

  // Subtle shoulder contact AO on mattress
  ctx.fillStyle = COL_SHADOW_WARM;
  ctx.globalAlpha = prevAlpha * 0.16;
  roundedRectPath(ctx, -6.2, -6.4, 13.4, 14.6, 5.4);
  ctx.fill();
  ctx.globalAlpha = prevAlpha;

  // Sculpted upper torso/shoulders in outfit color with SE shading
  roundedRectPath(ctx, -6.6, -7.4, 13.2, 14.8, 5.4);
  ctx.fillStyle = pal.outfit;
  ctx.fill();

  // Lower-side fabric shade half
  roundedRectPath(ctx, -6.2, 0.2, 12.6, 7.0, 1.5, 1.5, 5.0, 5.0);
  ctx.fillStyle = pal.outfitShade;
  ctx.fill();

  roundedRectPath(ctx, -6.6, -7.4, 13.2, 14.8, 5.4);
  ctx.globalAlpha = prevAlpha * 0.56;
  ctx.strokeStyle = pal.inkSoft;
  ctx.lineWidth = 0.72;
  ctx.stroke();
  ctx.globalAlpha = prevAlpha;

  // Crisp inner neckline collar & fold
  ctx.fillStyle = pal.inner || COL_WHITE;
  ctx.beginPath();
  ctx.ellipse(-4.3, 0, 2.35, 3.9, 0, 0, TWO_PI);
  ctx.fill();
  ctx.strokeStyle = pal.innerShade || pal.outfitShade;
  ctx.lineWidth = 0.60;
  ctx.stroke();

  // Relaxed sculpted hand peeking gently onto the sheet cuff beside cheek
  const handY = dirSign * (4.9 + breath * 0.25);
  ctx.fillStyle = pal.skin;
  ctx.beginPath();
  ctx.ellipse(-4.6, handY, 2.35, 1.85, dirSign * 0.22, 0, TWO_PI);
  ctx.fill();
  ctx.fillStyle = pal.skinShade;
  ctx.beginPath();
  ctx.ellipse(-4.4, handY + 0.55, 1.8, 0.95, 0, 0, Math.PI);
  ctx.fill();
  // Tiny thumb tucked softly inward
  ctx.fillStyle = pal.skin;
  ctx.beginPath();
  ctx.ellipse(-3.6, handY - dirSign * 1.25, 1.05, 0.78, -dirSign * 0.35, 0, TWO_PI);
  ctx.fill();
  ctx.globalAlpha = prevAlpha * 0.56;
  ctx.strokeStyle = pal.inkSoft;
  ctx.lineWidth = 0.62;
  ctx.beginPath();
  ctx.ellipse(-4.6, handY, 2.35, 1.85, dirSign * 0.22, 0, TWO_PI);
  ctx.stroke();
  ctx.globalAlpha = prevAlpha;

  ctx.restore();

  // 2. Peaceful Sculpted Sleeping Head Nestled Deep Into Plump Pillow
  ctx.save();
  ctx.translate(headX, headY);
  ctx.rotate(dirSign > 0 ? -0.22 : 0.24);
  ctx.scale(0.88, 0.88);

  // 2-tier plush pillow indentation AO shadow beneath head
  ctx.fillStyle = COL_SHADOW_WARM;
  ctx.globalAlpha = prevAlpha * 0.14;
  ctx.beginPath();
  ctx.ellipse(0.3, 2.4, 9.6, 6.8, 0, 0, TWO_PI);
  ctx.fill();

  ctx.fillStyle = COL_SHADOW_DEEP;
  ctx.globalAlpha = prevAlpha * 0.18;
  ctx.beginPath();
  ctx.ellipse(0.2, 1.8, 7.6, 5.1, 0, 0, TWO_PI);
  ctx.fill();
  ctx.globalAlpha = prevAlpha;

  // Exposed dainty anime ear resting on pillow
  const skinInk = pal.skinInk || pal.ink;
  const lashCol = pal.lash || pal.ink;
  const isFemale = a.gender === "female";
  const earSide = -dirSign;
  ctx.beginPath();
  ctx.ellipse(earSide * 9.0, 1.1, 1.65, 2.05, earSide * 0.12, 0, TWO_PI);
  ctx.fillStyle = pal.skin;
  ctx.fill();
  ctx.globalAlpha = prevAlpha * 0.62;
  ctx.strokeStyle = skinInk;
  ctx.lineWidth = 0.65;
  ctx.stroke();
  ctx.globalAlpha = prevAlpha;
  ctx.strokeStyle = pal.skinDeep;
  ctx.lineWidth = 0.58;
  ctx.beginPath();
  ctx.arc(earSide * 8.85, 1.2, 0.82, earSide < 0 ? -0.8 : 2.3, earSide < 0 ? 1.0 : 4.0);
  ctx.stroke();

  // Sculpted anime mochi-chibi sleeping head
  traceSculptedHeadPath(ctx, 0, 0, dirSign, 9.4, 8.4);
  ctx.fillStyle = pal.skin;
  ctx.fill();

  ctx.fillStyle = pal.skinHi;
  ctx.globalAlpha = prevAlpha * 0.52;
  ctx.beginPath();
  ctx.ellipse(-3.0, -1.8, 4.2, 2.9, -0.35, 0, TWO_PI);
  ctx.fill();

  ctx.fillStyle = pal.skinShade;
  ctx.globalAlpha = prevAlpha * 0.42;
  ctx.beginPath();
  ctx.arc(0.5, 0.5, 8.6, 0.05 * Math.PI, 0.72 * Math.PI);
  ctx.quadraticCurveTo(1.8, 3.0, 8.8, 1.5);
  ctx.closePath();
  ctx.fill();

  traceSculptedHeadPath(ctx, 0, 0, dirSign, 9.4, 8.4);
  ctx.globalAlpha = prevAlpha * 0.66;
  ctx.strokeStyle = skinInk;
  ctx.lineWidth = 0.78;
  ctx.stroke();
  ctx.globalAlpha = prevAlpha;

  // Cozy draped anime sleeping hair & bangs on pillow
  drawSleepingHairOnPillow25D(ctx, 0, 0, dirSign, pal, a.hairStyle || "short");

  // Serene Anime Sleeping Expression: delicate brows, long-lashed `◡ ◡` lashes, peach blush + `//` ticks!
  const eyeShift = dirSign * 0.85;

  ctx.globalAlpha = prevAlpha * 0.72;
  ctx.strokeStyle = pal.hairInk || pal.hairShade || pal.ink;
  ctx.lineWidth = 0.78;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(eyeShift - 4.4, -1.2);
  ctx.quadraticCurveTo(eyeShift - 3.1, -1.65, eyeShift - 1.8, -1.2);
  ctx.moveTo(eyeShift + 1.8, -1.2);
  ctx.quadraticCurveTo(eyeShift + 3.1, -1.65, eyeShift + 4.4, -1.2);
  ctx.stroke();

  // Peaceful anime long-lashed closed sleeping eyes (`◡ ◡`)
  ctx.globalAlpha = prevAlpha * 0.80;
  ctx.strokeStyle = lashCol;
  ctx.lineWidth = isFemale ? 1.2 : 1.08;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.arc(eyeShift - 3.1, 1.0, 1.9, 0.14 * Math.PI, 0.86 * Math.PI);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(eyeShift + 3.1, 1.0, 1.9, 0.14 * Math.PI, 0.86 * Math.PI);
  ctx.stroke();
  ctx.globalAlpha = prevAlpha;

  // Soft anime rosy sleeping cheeks + tiny `//` hatch lines
  ctx.fillStyle = pal.blush;
  ctx.globalAlpha = prevAlpha * 0.78;
  ctx.beginPath();
  ctx.ellipse(eyeShift - 4.9, 3.3, 2.05, 1.08, 0, 0, TWO_PI);
  ctx.ellipse(eyeShift + 4.9, 3.3, 2.05, 1.08, 0, 0, TWO_PI);
  ctx.fill();
  ctx.strokeStyle = COL_BLUSH_HATCH;
  ctx.lineWidth = 0.52;
  ctx.globalAlpha = prevAlpha * 0.55;
  ctx.beginPath();
  ctx.moveTo(eyeShift - 5.4, 3.7); ctx.lineTo(eyeShift - 4.8, 2.9);
  ctx.moveTo(eyeShift + 4.8, 3.7); ctx.lineTo(eyeShift + 5.4, 2.9);
  ctx.stroke();
  ctx.globalAlpha = prevAlpha;

  // Mustache/beard or calm serene anime sleeping smile
  if (a.beardKind === "mustache") {
    ctx.fillStyle = pal.hair;
    ctx.beginPath();
    ctx.ellipse(eyeShift - 1.5, 4.1, 2.0, 0.95, -0.2, 0, TWO_PI);
    ctx.ellipse(eyeShift + 1.5, 4.1, 2.0, 0.95, 0.2, 0, TWO_PI);
    ctx.fill();
  } else if (a.beardKind === "beard") {
    ctx.fillStyle = pal.hair;
    ctx.beginPath();
    ctx.arc(eyeShift, 4.3, 4.2, 0.05 * Math.PI, 0.95 * Math.PI);
    ctx.fill();
  } else {
    ctx.globalAlpha = prevAlpha * 0.78;
    ctx.strokeStyle = pal.mouth;
    ctx.lineWidth = 0.82;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.arc(eyeShift, 4.2, 1.15, 0.18 * Math.PI, 0.82 * Math.PI);
    ctx.stroke();
    ctx.globalAlpha = prevAlpha;
  }

  // Soft nocturnal shading + warm bedside lamp amber glow on sleeper's crown
  const nightF = lit ? (lit.nightFactor || 0) : 0;
  const coolStrength = Math.max(nightF, darkUi ? 0.45 : 0);
  if (coolStrength > 0.15) {
    ctx.fillStyle = COL_NIGHT_SHADE;
    ctx.globalAlpha = prevAlpha * clamp(coolStrength * 0.12, 0, 0.14);
    traceSculptedHeadPath(ctx, 0, 0, dirSign, 9.4, 8.4);
    ctx.fill();
  }
  if (lampOn || (lit && (lit.lampGlow || 0) > 0.25)) {
    ctx.strokeStyle = COL_LAMP_WARM;
    ctx.lineWidth = 1.4;
    ctx.lineCap = "round";
    ctx.globalAlpha = prevAlpha * 0.30;
    ctx.beginPath();
    ctx.arc(0, -0.3, 8.55, Math.PI * 1.15, Math.PI * 1.82);
    ctx.stroke();
  }
  ctx.globalAlpha = prevAlpha;

  ctx.restore();
  ctx.restore();
}
