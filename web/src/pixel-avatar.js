// Illustrated Manga Avatars (Plan A — Base Illustration + Cel-Ramp Recolor Mask):
// 20 expressive anime/manga professions × 12 customizable outfit colors × 5 named Chinese action clips.
//
// Architecture:
// - Static `<img>` & SVG `<image>` (`getPixelAvatarImageUrl`): uses cached 256×256 tinted manga portrait
//   WebP data URLs (`avatar-assets.js`), with an instant lightweight Vector SVG fallback before load or in Node.
// - 60fps Animated `<canvas>` (`drawMangaAvatarCanvas` / `drawChibiCanvas`): blits pre-tinted 4×2 (768×384)
//   illustrated manga sprite sheets (`0..7`) at 0ms/frame recolor cost, choreographing all 5 named clips per role
//   with lively squash/stretch/tilt/vibe transforms and 30 crisp manga comic FX overlays!

import {
  PIXEL_AVATAR_COLORS,
  PIXEL_AVATAR_ROLES,
} from "../../shared/employee-avatars";
import {
  drawMangaAvatarBackdrop,
  getMangaAnimPair,
  getTintedMangaAnimCanvas,
  getTintedMangaPortraitUrl,
  getTransparentTintedPortraitCanvas,
  hasMangaAnimReady,
  hasMangaAvatarReady,
  initMangaAvatarAssets,
  preloadMangaRole,
} from "./avatar-assets.js";
import { normalizeAvatarHex as normalizeHexCore } from "./avatar-recolor.js";
import {
  CHIBI_SKINS,
  buildChibiPalette,
  drawChibiCanvas as drawProceduralChibiCanvas,
  mixHex,
  renderChibiToSvgPaths,
  shadeHex,
} from "./chibi-renderer.js";
import {
  COAT_STYLES,
  DEFAULT_POSE,
  HAIR_STYLES,
  HEAD_EXPRESSIONS,
  NUMERIC_CHANNELS,
  PIXEL_GRID_SIZE,
  RIG_ANGLES,
  RIG_PARTS,
  blendFluidPoses,
  computeFluidAirborneCamera,
  evaluateFluidClip,
  evaluateFluidIdle,
  fluidClip,
  makeChibiRole,
  normalizePose,
  shade,
  shadePaletteForAngle,
} from "./pixel-rig.js";
import { ROLE_FACTORIES_1, ROLE_IDS_1 } from "./pixel-roles-1.js";
import { ROLE_FACTORIES_2, ROLE_IDS_2 } from "./pixel-roles-2.js";
import { ROLE_FACTORIES_3, ROLE_IDS_3 } from "./pixel-roles-3.js";
import { ROLE_FACTORIES_4, ROLE_IDS_4 } from "./pixel-roles-4.js";

export {
  CHIBI_SKINS,
  COAT_STYLES,
  DEFAULT_POSE,
  HAIR_STYLES,
  HEAD_EXPRESSIONS,
  NUMERIC_CHANNELS,
  PIXEL_AVATAR_COLORS,
  PIXEL_AVATAR_ROLES,
  PIXEL_GRID_SIZE,
  RIG_ANGLES,
  RIG_PARTS,
  blendFluidPoses,
  buildChibiPalette,
  computeFluidAirborneCamera,
  evaluateFluidClip,
  evaluateFluidIdle,
  fluidClip,
  hasMangaAnimReady,
  hasMangaAvatarReady,
  initMangaAvatarAssets,
  makeChibiRole,
  mixHex,
  normalizePose,
  preloadMangaRole,
  renderChibiToSvgPaths,
  shade,
  shadeHex,
  shadePaletteForAngle,
};

/** Canonical 4×2 illustrated manga sprite-sheet cell order (`768×384`, 192×192 cells). */
export const MANGA_ANIM_FRAMES = Object.freeze([
  "idle_neutral",   // 0 (row 0, col 0)
  "idle_blink",     // 1 (row 0, col 1)
  "talk_smile",     // 2 (row 0, col 2)
  "work_focus",     // 3 (row 0, col 3)
  "action_windup",  // 4 (row 1, col 0)
  "action_peak",    // 5 (row 1, col 1)
  "shock_panic",    // 6 (row 1, col 2)
  "celebrate_star", // 7 (row 1, col 3)
]);

const MANGA_INK = "#2d2226";
const TWO_PI = Math.PI * 2;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

// Backward-compatible pose-view aliases for existing callers & locomotion helpers.
function attachLegacyView(pose) {
  const angle = (pose.back ?? 0) > 0.5 ? "back" : Math.abs(pose.yaw ?? 0) > 0.45 ? "side" : "front";
  return {
    ...pose,
    angle,
    head: { visible: true, variant: pose.expr || "calm", x: 0, y: pose.headNod ?? 0, rot: pose.headTilt ?? 0 },
    body: {
      x: pose.x ?? 0,
      y: pose.y ?? 0,
      rot: pose.lean ?? 0,
      sx: (pose.squashX ?? 1) * (pose.scale ?? 1),
      sy: (pose.squashY ?? 1) * (pose.scale ?? 1),
    },
  };
}
export const evaluateClipAt = (clipObj, elapsedMs = 0, timeSec = elapsedMs / 1000) =>
  attachLegacyView(evaluateFluidClip(clipObj, elapsedMs, timeSec));
export const evaluateIdleAt = (sprite, elapsedMs = 0) =>
  attachLegacyView(evaluateFluidIdle(sprite?.idlePose || DEFAULT_POSE, elapsedMs));
export const blendStates = (poseA, poseB, t = 0) =>
  attachLegacyView(blendFluidPoses(poseA, poseB, t));

export const PART_PIVOTS = Object.freeze({
  front: Object.freeze({
    shadow: [32, 59],
    body: [32, 58],
    legL: [28, 49],
    legR: [36, 49],
    torso: [32, 42],
    armL: [23, 37],
    armR: [41, 37],
    head: [32, 33.5],
    backProp: [32, 38],
    prop: [32, 36],
    fx: [32, 22],
    fx2: [32, 22],
  }),
  side: Object.freeze({
    shadow: [32, 59],
    body: [32, 58],
    legL: [30, 49],
    legR: [34, 49],
    torso: [32, 42],
    armL: [28, 37],
    armR: [36, 37],
    head: [32, 33.5],
    backProp: [32, 38],
    prop: [36, 36],
    fx: [32, 22],
    fx2: [32, 22],
  }),
  back: Object.freeze({
    shadow: [32, 59],
    body: [32, 58],
    legL: [28, 49],
    legR: [36, 49],
    torso: [32, 42],
    armL: [23, 37],
    armR: [41, 37],
    head: [32, 33.5],
    backProp: [32, 38],
    prop: [32, 36],
    fx: [32, 22],
    fx2: [32, 22],
  }),
});

const ROLE_FACTORIES = {
  ...ROLE_FACTORIES_1,
  ...ROLE_FACTORIES_2,
  ...ROLE_FACTORIES_3,
  ...ROLE_FACTORIES_4,
};
export const PIXEL_ROLE_IDS = [...ROLE_IDS_1, ...ROLE_IDS_2, ...ROLE_IDS_3, ...ROLE_IDS_4];

const spriteCache = new Map();

/** Lazily build and cache the declarative role definition (takes < 0.05ms). */
export function getPixelSprite(roleId) {
  const id = Object.prototype.hasOwnProperty.call(ROLE_FACTORIES, roleId) ? roleId : "coder";
  let sprite = spriteCache.get(id);
  if (!sprite) {
    sprite = ROLE_FACTORIES[id]();
    spriteCache.set(id, sprite);
  }
  return sprite;
}

/** Return the 5 named Chinese animation clips for a role. */
export function getRoleClips(roleId) {
  return getPixelSprite(roleId).animations;
}

// Backward-compatible lazy dictionary: reading keys is free; accessing a role lazily initializes only that role.
export const PIXEL_SPRITES = {};
for (const id of PIXEL_ROLE_IDS) {
  Object.defineProperty(PIXEL_SPRITES, id, {
    enumerable: true,
    configurable: true,
    get() {
      return getPixelSprite(id);
    },
  });
}

/** Pick a random occupation animation clip for a role, avoiding immediate repeats when `excludeClipId` is given. */
export function pickRandomAnimation(roleId, excludeClipId = "", random = Math.random) {
  const sprite = getPixelSprite(roleId);
  const clips = sprite.animations;
  const pool = excludeClipId && clips.length > 1 ? clips.filter((c) => c.id !== excludeClipId) : clips;
  return pool[Math.floor(random() * pool.length)] || clips[0];
}

// Rendered vector SVG frame cache keyed strictly by (role, clip, frame, hex).
const frameCache = new Map();
const MAX_FRAME_CACHE = 1024;

export function clearPixelFrameCache() {
  frameCache.clear();
}

export function getPixelFrameCacheSize() {
  return frameCache.size;
}

export function normalizeAvatarHex(hex) {
  return normalizeHexCore(hex);
}

export function getAvatarBadgeColors(hex = "#3878fb") {
  const color = normalizeAvatarHex(hex);
  return {
    color,
    bg: shadeHex(color, 0.87),
    border: shadeHex(color, 0.72),
  };
}

/** Compatibility helper returning approximate anatomical part bounds in 64×64 space. */
export function getPartBounds(_roleId, _angle = "front", partName = "head", _variant = "normal") {
  if (partName === "head") return { minX: 16, maxX: 48, minY: 6, maxY: 36 };
  if (partName === "torso") return { minX: 21, maxX: 43, minY: 33, maxY: 50 };
  if (partName === "armL") return { minX: 14, maxX: 26, minY: 34, maxY: 48 };
  if (partName === "armR") return { minX: 38, maxX: 50, minY: 34, maxY: 48 };
  if (partName === "legL") return { minX: 23, maxX: 32, minY: 47, maxY: 60 };
  if (partName === "legR") return { minX: 32, maxX: 41, minY: 47, maxY: 60 };
  return { minX: 14, maxX: 50, minY: 8, maxY: 60 };
}

/** Smooth airborne camera wrapper compatible with both fluid poses and legacy state callers. */
export function computeAirborneCamera(roleId, state, _pivotY = 58) {
  const sprite = getPixelSprite(roleId);
  const hat = sprite?.spec?.hatKind || "";
  const hatTop = hat === "wizard" || hat === "chef" ? 2
    : (hat === "nurse" || hat === "astronaut" || hat === "fire" || hat === "pilot" || hat === "straw" || hat === "detective") ? 5
      : 9;
  const pose = state && typeof state.y === "number"
    ? state
    : { y: state?.body?.y ?? 0, lean: state?.body?.rot ?? 0, hatLift: 0, scale: state?.body?.sy ?? 1, isIdle: state?.isIdle };
  return computeFluidAirborneCamera(pose, hatTop);
}

/** Lightweight compat stubs. */
export function composeKeyframe(_rig, keyframe) {
  return keyframe || DEFAULT_POSE;
}

export function compileGrid() {
  return [];
}

/**
 * Render (and cache) one lightweight fallback vector frame keyed by (role, clip, frame, hex).
 * Kept for instant pre-load SVG fallback and headless Node tests.
 */
export function renderPixelFrame(roleId, hex = "#3878fb", frameIndex = 0, clipId = "") {
  const sprite = getPixelSprite(roleId);
  const color = normalizeAvatarHex(hex);

  let pose, clipKey, index;
  if (clipId === "idle") {
    clipKey = "idle";
    index = 0;
    pose = sprite.idlePose || DEFAULT_POSE;
  } else {
    const active = clipId ? (sprite.animations.find((c) => c.id === clipId) || sprite.animations[0]) : sprite.animations[0];
    clipKey = active.id;
    const totalFrames = active.durations ? active.durations.length : 30;
    index = ((frameIndex % totalFrames) + totalFrames) % totalFrames;
    const totalMs = active.totalMs || 8000;
    const elapsedMs = totalFrames > 1 ? (index / (totalFrames - 1)) * totalMs : 0;
    pose = evaluateFluidClip(active, elapsedMs, elapsedMs / 1000);
  }

  const cacheKey = `${sprite.id}|${clipKey}|${index}|${color}`;
  const cached = frameCache.get(cacheKey);
  if (cached) return cached;

  const layers = renderChibiToSvgPaths(sprite, color, pose);
  const rendered = {
    width: PIXEL_GRID_SIZE,
    height: PIXEL_GRID_SIZE,
    bg: shadeHex(color, 0.87),
    border: shadeHex(color, 0.72),
    layers,
  };
  if (frameCache.size >= MAX_FRAME_CACHE) frameCache.clear();
  frameCache.set(cacheKey, rendered);
  return rendered;
}

// Shared fallback SVG Blob / data URL cache for pre-load / Node static avatars, keyed by role|hex|theme.
const MAX_IMAGE_CACHE = 512;
const imageCache = new Map();

function revokeIfBlob(url) {
  if (typeof url === "string" && url.startsWith("blob:") && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    try { URL.revokeObjectURL(url); } catch {}
  }
}

export function clearPixelImageCache() {
  for (const url of imageCache.values()) revokeIfBlob(url);
  imageCache.clear();
}

export function getPixelImageCacheSize() {
  return imageCache.size;
}

/**
 * Return a cached URL for a static avatar portrait:
 * - In browser once `/avatars/manga/manifest.json` + `<role>_portrait.webp` + `_mask` decode:
 *   returns the crisp 256×256 tinted manga portrait WebP data URL (`avatar-assets.js`).
 * - Before decoding finishes or in headless Node tests:
 *   kicks off asset loading (no-op in Node) and returns a lightweight cached Vector SVG fallback URL
 *   so `getPixelAvatarImageUrl` is ALWAYS synchronous and never returns empty!
 */
export function getPixelAvatarImageUrl(roleId, hex = "#3878fb", theme = "light") {
  const sprite = getPixelSprite(roleId);
  const color = normalizeAvatarHex(hex);
  const normalizedTheme = theme === "ink-dark" ? "ink-dark" : "light";

  // 1. Primary path: crisp 256×256 illustrated manga portrait with 12-color cel-ramp mask & theme backdrop.
  const mangaUrl = getTintedMangaPortraitUrl(sprite.id, color, normalizedTheme);
  if (mangaUrl) return mangaUrl;

  // Kick off background decode in browser (safe no-op in Node).
  preloadMangaRole(sprite.id, false);

  // 2. Instant pre-load / headless Node fallback SVG URL.
  const key = `${sprite.id}|${color}|${normalizedTheme}`;
  const cached = imageCache.get(key);
  if (cached) {
    imageCache.delete(key);
    imageCache.set(key, cached);
    return cached;
  }

  const frame = renderPixelFrame(sprite.id, color, 0, "idle");
  const bg = normalizedTheme === "ink-dark" ? mixHex(color, 0.24, "#1a2138") : frame.bg;
  const rx = PIXEL_GRID_SIZE * 0.2125;
  const paths = frame.layers.map((layer) => `<path d="${layer.d}" fill="${layer.fill}"/>`).join("");
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${PIXEL_GRID_SIZE} ${PIXEL_GRID_SIZE}" width="${PIXEL_GRID_SIZE}" height="${PIXEL_GRID_SIZE}">` +
    `<rect x="0" y="0" width="${PIXEL_GRID_SIZE}" height="${PIXEL_GRID_SIZE}" rx="${rx}" fill="${bg}"/>` +
    `<g>${paths}</g></svg>`;

  let url;
  if (typeof Blob !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  } else {
    url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  }

  if (imageCache.size >= MAX_IMAGE_CACHE) {
    const oldestKey = imageCache.keys().next().value;
    if (oldestKey !== undefined) {
      revokeIfBlob(imageCache.get(oldestKey));
      imageCache.delete(oldestKey);
    }
  }
  imageCache.set(key, url);
  return url;
}

// ============================================================================
// 8-Frame Illustrated Manga Choreography + 30 Crisp Manga Comic FX Overlays
// ============================================================================

const PEAK_FX_SET = new Set(["fire", "zap", "laser", "rainbow", "lightbulb", "boom"]);
const CELEBRATE_FX_SET = new Set(["confetti", "halo", "check"]);
const PANIC_FX_SET = new Set(["ghost"]);

/**
 * Map a 60fps evaluated clip/idle pose onto one of the 8 illustrated manga sprite frames (`0..7`):
 *   0: idle_neutral  | 1: idle_blink   | 2: talk_smile  | 3: work_focus
 *   4: action_windup | 5: action_peak  | 6: shock_panic | 7: celebrate_star
 *
 * Uses each clip's rich multi-act expression, vibe, prop, jump, and FX signals plus
 * brisk rhythmic frame alternation on high-energy beats so all 5 clips per role feel
 * distinctly choreographed, expressive, and genuinely alive!
 */
export function selectMangaFrameForPose(pose, timeSec = 0, clipId = "", clipProgress = 0) {
  const p = pose || DEFAULT_POSE;
  const t = Number.isFinite(timeSec) ? timeSec : 0;

  // Natural living idle blink cycle (single blink every 3.4s, cute double-blink every 3rd cycle).
  if (p.isIdle || !clipId || clipId === "idle") {
    const cycle = ((t % 3.4) + 3.4) % 3.4;
    const cycleIdx = Math.floor(Math.max(0, t) / 3.4);
    if (cycle < 0.145) return 1;
    if (cycleIdx % 3 === 2 && cycle > 0.25 && cycle < 0.37) return 1;
    return 0;
  }

  const expr = p.expr || "calm";
  const vibe = p.vibe || "";
  const vibeAmp = Number.isFinite(p.vibeAmp) ? p.vibeAmp : 0;
  const fx = (p.fxIntensity || 0) > 0.3 ? (p.fx || "") : "";
  const fx2 = (p.fx2Intensity || 0) > 0.3 ? (p.fx2 || "") : "";
  const prog = clamp(Number.isFinite(clipProgress) ? clipProgress : 0, 0, 1);

  // Gentle settle into neutral at the very tail of a clip.
  if (prog >= 0.95) return 0;

  // 1. Sleepy / eyes closed / deep serene blink
  if ((p.eyeOpen !== undefined && p.eyeOpen < 0.35) || expr === "sleepy") {
    return 1;
  }

  // 2. Comic shock / panic / cry / dizzy / soul-out
  if (
    expr === "shock" ||
    expr === "cry" ||
    expr === "dizzy" ||
    PANIC_FX_SET.has(fx) ||
    PANIC_FX_SET.has(fx2) ||
    (expr === "sweat" && (vibe === "shake" || vibe === "sprint" || fx === "exclaim" || fx2 === "exclaim"))
  ) {
    if (vibeAmp >= 0.65 && (vibe === "shake" || vibe === "sprint")) {
      return Math.floor(t * 6.5) % 2 === 0 ? 6 : 4;
    }
    return 6;
  }

  // 3. Celebration / starry / hearts / wink / triumphant finale
  if (
    expr === "starry" ||
    expr === "heart" ||
    expr === "wink" ||
    CELEBRATE_FX_SET.has(fx) ||
    CELEBRATE_FX_SET.has(fx2) ||
    (expr === "bliss" && ((p.y ?? 0) < -1.5 || vibeAmp >= 0.45 || fx === "hearts" || fx2 === "hearts"))
  ) {
    if (vibeAmp >= 0.65 && (vibe === "hop" || vibe === "bounce" || vibe === "wave")) {
      return Math.floor(t * 4.5) % 2 === 0 ? 7 : 2;
    }
    return 7;
  }

  // 4. Calm bliss (eyes gently closed savoring coffee/aroma/music)
  if (expr === "bliss") {
    return 1;
  }

  // 5. Signature profession gag peak (high energy, leap, fierce focus, explosive FX)
  if (
    expr === "angry" ||
    expr === "glint" ||
    (p.y ?? 0) < -3.2 ||
    vibe === "chop" ||
    vibe === "strum" ||
    vibe === "sprint" ||
    PEAK_FX_SET.has(fx) ||
    PEAK_FX_SET.has(fx2) ||
    (vibeAmp >= 0.85 && prog > 0.22 && prog < 0.82)
  ) {
    if (vibeAmp >= 0.55) {
      return Math.floor(t * 6.0) % 2 === 0 ? 5 : 4;
    }
    return 5;
  }

  // 6. Focused work with prop (typing, deadpan focus, steady craft)
  if (vibe === "type" || expr === "deadpan" || expr === "sweat") {
    if (vibe === "type" && vibeAmp >= 0.5) {
      return Math.floor(t * 5.8) % 2 === 0 ? 3 : 4;
    }
    return 3;
  }

  // 7. Energetic / mischievous windup & playful motion
  if (
    expr === "smug" ||
    vibe === "stir" ||
    vibe === "bounce" ||
    vibe === "hop" ||
    vibe === "wave" ||
    Math.abs(p.lean ?? 0) > 6.5 ||
    Math.abs(p.yaw ?? 0) > 0.5
  ) {
    if (vibeAmp >= 0.5 && (vibe === "stir" || vibe === "bounce" || vibe === "hop")) {
      return Math.floor(t * 5.0) % 2 === 0 ? 4 : 3;
    }
    return 4;
  }

  // 8. Cheerful smile / talking
  if (expr === "happy" || (p.mouthOpen ?? 0) > 0.22) {
    return 2;
  }

  // 9. Active prop in hand mid-clip -> focused work pose
  if ((p.propOpacity ?? 0) > 0.45 && prog > 0.04 && prog < 0.88) {
    return 3;
  }

  return 0;
}

// --- Crisp Vector Manga Comic FX Primitives (zero shadowBlur, 60fps GPU-friendly) ---

function drawFourPointSparkle(ctx, x, y, rOuter, rInner, fill, stroke, lw) {
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const a = (i * Math.PI) / 4;
    const r = i % 2 === 0 ? rOuter : rInner;
    const px = x + Math.cos(a) * r;
    const py = y + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  if (stroke && lw > 0) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lw;
    ctx.lineJoin = "round";
    ctx.stroke();
  }
}

function drawFivePointStar(ctx, x, y, rOuter, rInner, rot, fill, stroke, lw) {
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const a = rot - Math.PI / 2 + (i * Math.PI) / 5;
    const r = i % 2 === 0 ? rOuter : rInner;
    const px = x + Math.cos(a) * r;
    const py = y + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  if (stroke && lw > 0) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lw;
    ctx.lineJoin = "round";
    ctx.stroke();
  }
}

function drawMangaHeart(ctx, x, y, r, fill, lw) {
  ctx.save();
  ctx.translate(x, y);
  ctx.beginPath();
  ctx.moveTo(0, r * 0.85);
  ctx.bezierCurveTo(-r * 1.15, r * 0.15, -r * 1.05, -r * 0.85, 0, -r * 0.25);
  ctx.bezierCurveTo(r * 1.05, -r * 0.85, r * 1.15, r * 0.15, 0, r * 0.85);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.strokeStyle = MANGA_INK;
  ctx.lineWidth = lw;
  ctx.lineJoin = "round";
  ctx.stroke();
  // Cute white anime specular dot
  ctx.fillStyle = "#fff9ee";
  ctx.beginPath();
  ctx.arc(-r * 0.34, -r * 0.28, r * 0.16, 0, TWO_PI);
  ctx.fill();
  ctx.restore();
}

/**
 * Draw crisp espresso-ink-outlined manga comic FX overlays around the avatar margins
 * (keeping the character's face clean and unobstructed!).
 * Covers all 30 clip FX names across the 20 professions.
 */
export function drawMangaComicFx(ctx, fxName, intensity, fxX, fxY, size, timeSec, hex = "#3878fb", theme = "light") {
  if (!fxName || intensity <= 0.04) return;
  const u = size / 64; // 1 logical unit in 64-space -> scaled crisply to backing pixels
  const lw = Math.max(1.0, u * 0.95);
  const alpha = clamp(intensity, 0, 1);
  const ox = clamp((fxX || 0) * 0.45, -10, 10) * u;
  const oy = clamp((fxY || 0) * 0.45, -10, 10) * u;
  const t = Number.isFinite(timeSec) ? timeSec : 0;

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  switch (fxName) {
    case "sparkles": {
      const p1 = 0.82 + 0.24 * Math.sin(t * 7.2);
      const p2 = 0.82 + 0.24 * Math.cos(t * 6.4 + 1.1);
      drawFourPointSparkle(ctx, 11 * u + ox * 0.3, 12 * u + oy * 0.3, 5.4 * u * p1, 1.7 * u * p1, "#ffd95e", MANGA_INK, lw);
      drawFourPointSparkle(ctx, 53 * u + ox * 0.3, 14 * u + oy * 0.3, 4.6 * u * p2, 1.5 * u * p2, "#fff7df", MANGA_INK, lw * 0.9);
      drawFourPointSparkle(ctx, 51 * u, 44 * u, 3.2 * u * p1, 1.1 * u * p1, "#ffd95e", MANGA_INK, lw * 0.8);
      break;
    }

    case "stars": {
      for (let i = 0; i < 3; i++) {
        const ang = t * 4.2 + (i * TWO_PI) / 3;
        const sx = 32 * u + Math.cos(ang) * 21 * u + ox * 0.25;
        const sy = 11.5 * u + Math.sin(ang) * 4.8 * u + oy * 0.25;
        const r = (3.8 + (i % 2) * 0.9) * u;
        drawFivePointStar(ctx, sx, sy, r, r * 0.46, t * 2.4 + i, i === 1 ? "#fff4c2" : "#ffd54f", MANGA_INK, lw * 0.9);
      }
      break;
    }

    case "hearts": {
      for (let i = 0; i < 3; i++) {
        const phase = (t * 0.9 + i * 0.33) % 1;
        const side = i === 1 ? 52 : i === 0 ? 11 : 46;
        const hx = side * u + Math.sin(t * 4.5 + i * 2) * 2.4 * u + ox * 0.2;
        const hy = (24 - phase * 16) * u + oy * 0.2;
        ctx.globalAlpha = alpha * Math.sin(phase * Math.PI);
        drawMangaHeart(ctx, hx, hy, (3.4 + (i === 0 ? 0.7 : 0)) * u, i === 1 ? "#ff85b3" : "#ff4d84", lw * 0.85);
      }
      break;
    }

    case "sweat": {
      const drop = ((t * 1.45) % 1);
      const dx = 51.5 * u + ox * 0.15;
      const dy = (14.5 + drop * 6.5) * u + oy * 0.15;
      ctx.globalAlpha = alpha * (1 - drop * 0.25);
      ctx.beginPath();
      ctx.moveTo(dx, dy - 5.2 * u);
      ctx.quadraticCurveTo(dx + 4.0 * u, dy + 0.8 * u, dx, dy + 4.0 * u);
      ctx.quadraticCurveTo(dx - 4.0 * u, dy + 0.8 * u, dx, dy - 5.2 * u);
      ctx.closePath();
      ctx.fillStyle = "#79d8ff";
      ctx.fill();
      ctx.strokeStyle = MANGA_INK;
      ctx.lineWidth = lw;
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(dx - 1.1 * u, dy + 0.4 * u, 1.0 * u, 0, TWO_PI);
      ctx.fill();
      break;
    }

    case "exclaim": {
      const pop = 0.9 + 0.14 * Math.sin(t * 16);
      const cx = 52 * u + ox * 0.2;
      const cy = 14 * u + oy * 0.2;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(0.14);
      ctx.scale(pop, pop);
      // Impact spikes
      ctx.strokeStyle = "#ffd644";
      ctx.lineWidth = lw * 1.15;
      for (let i = 0; i < 3; i++) {
        const a = -0.9 + i * 0.65;
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * 5.2 * u, Math.sin(a) * 5.2 * u);
        ctx.lineTo(Math.cos(a) * 8.2 * u, Math.sin(a) * 8.2 * u);
        ctx.stroke();
      }
      // Bold ! bar
      ctx.fillStyle = "#ff4b55";
      ctx.strokeStyle = MANGA_INK;
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.moveTo(-2.1 * u, -6.5 * u);
      ctx.lineTo(2.1 * u, -6.5 * u);
      ctx.lineTo(1.2 * u, 1.5 * u);
      ctx.lineTo(-1.2 * u, 1.5 * u);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, 4.5 * u, 1.7 * u, 0, TWO_PI);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
      break;
    }

    case "question": {
      const tilt = Math.sin(t * 6) * 0.14;
      ctx.save();
      ctx.translate(51.5 * u + ox * 0.2, 14 * u + oy * 0.2);
      ctx.rotate(tilt);
      ctx.font = `900 ${Math.round(14 * u)}px system-ui, -apple-system, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.lineWidth = lw * 2.1;
      ctx.strokeStyle = MANGA_INK;
      ctx.strokeText("?", 0, 0);
      ctx.fillStyle = "#ffbe3d";
      ctx.fillText("?", 0, 0);
      ctx.restore();
      break;
    }

    case "fire": {
      const flames = [
        { x: 10 * u, y: 58 * u, s: 1.0, ph: 0 },
        { x: 54 * u, y: 58 * u, s: 1.15, ph: 1.8 },
        { x: 46 * u, y: 60 * u, s: 0.8, ph: 3.1 },
      ];
      for (const fl of flames) {
        const flick = Math.sin(t * 18 + fl.ph) * 2.2 * u;
        const h = (13.5 * fl.s + Math.cos(t * 14 + fl.ph) * 2.0) * u;
        const w = 6.2 * fl.s * u;
        // Outer vermilion flame
        ctx.beginPath();
        ctx.moveTo(fl.x - w, fl.y);
        ctx.quadraticCurveTo(fl.x - w * 0.9, fl.y - h * 0.65, fl.x + flick, fl.y - h);
        ctx.quadraticCurveTo(fl.x + w * 0.9, fl.y - h * 0.65, fl.x + w, fl.y);
        ctx.closePath();
        ctx.fillStyle = "#ff5a1f";
        ctx.fill();
        ctx.strokeStyle = MANGA_INK;
        ctx.lineWidth = lw;
        ctx.stroke();
        // Warm yellow inner tongue
        ctx.beginPath();
        ctx.moveTo(fl.x - w * 0.48, fl.y);
        ctx.quadraticCurveTo(fl.x - w * 0.35, fl.y - h * 0.42, fl.x + flick * 0.5, fl.y - h * 0.62);
        ctx.quadraticCurveTo(fl.x + w * 0.35, fl.y - h * 0.42, fl.x + w * 0.48, fl.y);
        ctx.closePath();
        ctx.fillStyle = "#ffd644";
        ctx.fill();
      }
      break;
    }

    case "steam": {
      ctx.strokeStyle = theme === "ink-dark" ? "#fff6e6" : "#ffffff";
      ctx.lineWidth = lw * 1.45;
      for (let i = 0; i < 3; i++) {
        const ph = (t * 0.85 + i * 0.33) % 1;
        const sx = (45 + i * 5) * u + ox * 0.2;
        const sy = (30 - ph * 18) * u + oy * 0.2;
        const wave = Math.sin(ph * TWO_PI + i) * 2.4 * u;
        ctx.globalAlpha = alpha * Math.sin(ph * Math.PI) * 0.9;
        ctx.beginPath();
        ctx.moveTo(sx, sy + 5 * u);
        ctx.quadraticCurveTo(sx + wave, sy + 1 * u, sx - wave * 0.6, sy - 4 * u);
        ctx.stroke();
      }
      break;
    }

    case "smoke":
    case "foam": {
      const fill = fxName === "foam" ? "#eef8ff" : "#f2efe9";
      for (let i = 0; i < 4; i++) {
        const ph = (t * 0.95 + i * 0.25) % 1;
        const side = i % 2 === 0 ? 11 + i * 3 : 53 - i * 2;
        const px = side * u + Math.sin(ph * Math.PI + i) * 3 * u;
        const py = (48 - ph * 22) * u;
        const rad = (2.8 + ph * 3.6) * u;
        ctx.globalAlpha = alpha * (1 - ph) * 0.92;
        ctx.fillStyle = fill;
        ctx.strokeStyle = MANGA_INK;
        ctx.lineWidth = lw * 0.85;
        ctx.beginPath();
        ctx.arc(px, py, rad, 0, TWO_PI);
        ctx.fill();
        ctx.stroke();
      }
      break;
    }

    case "confetti": {
      const palette = ["#ff4d7d", "#ffd23f", "#3bd189", "#48a6ff", "#b06eff"];
      for (let i = 0; i < 8; i++) {
        const ph = (t * 0.85 + i * 0.13) % 1;
        const cx = ((i * 19 + 7) % 54 + 5) * u + Math.sin(t * 5 + i) * 3 * u;
        const cy = (4 + ph * 52) * u;
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(t * 6 + i * 1.1);
        ctx.globalAlpha = alpha * Math.sin(ph * Math.PI);
        ctx.fillStyle = palette[i % palette.length];
        ctx.fillRect(-2.1 * u, -1.1 * u, 4.2 * u, 2.2 * u);
        ctx.strokeStyle = MANGA_INK;
        ctx.lineWidth = lw * 0.55;
        ctx.strokeRect(-2.1 * u, -1.1 * u, 4.2 * u, 2.2 * u);
        ctx.restore();
      }
      break;
    }

    case "zzz": {
      const letters = ["Z", "z", "z"];
      ctx.font = `900 ${Math.round(9.5 * u)}px system-ui, -apple-system, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (let i = 0; i < 3; i++) {
        const ph = (t * 0.55 + i * 0.33) % 1;
        const zx = (45 + ph * 11) * u;
        const zy = (24 - ph * 17) * u;
        const sc = 0.72 + ph * 0.45;
        ctx.save();
        ctx.translate(zx, zy);
        ctx.scale(sc, sc);
        ctx.globalAlpha = alpha * Math.sin(ph * Math.PI);
        ctx.strokeStyle = MANGA_INK;
        ctx.lineWidth = lw * 1.8;
        ctx.strokeText(letters[i], 0, 0);
        ctx.fillStyle = "#b8d6ff";
        ctx.fillText(letters[i], 0, 0);
        ctx.restore();
      }
      break;
    }

    case "notes":
    case "musicbars": {
      const symbols = ["♪", "♫", "♪"];
      const cols = ["#ff5c93", "#40c9ff", "#ffd23f"];
      ctx.font = `800 ${Math.round(11 * u)}px system-ui, -apple-system, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (let i = 0; i < 3; i++) {
        const ph = (t * 0.9 + i * 0.33) % 1;
        const nx = (i === 1 ? 53 : i === 0 ? 11 : 49) * u + Math.sin(t * 5 + i) * 2.2 * u;
        const ny = (26 - ph * 17) * u;
        ctx.globalAlpha = alpha * Math.sin(ph * Math.PI);
        ctx.strokeStyle = MANGA_INK;
        ctx.lineWidth = lw * 1.8;
        ctx.strokeText(symbols[i], nx, ny);
        ctx.fillStyle = cols[i];
        ctx.fillText(symbols[i], nx, ny);
      }
      if (fxName === "musicbars") {
        ctx.globalAlpha = alpha * 0.92;
        for (let b = 0; b < 4; b++) {
          const bh = (3.5 + Math.abs(Math.sin(t * 10 + b * 1.3)) * 7.5) * u;
          const bx = (6 + b * 3.4) * u;
          ctx.fillStyle = cols[b % cols.length];
          ctx.fillRect(bx, 58 * u - bh, 2.4 * u, bh);
          ctx.strokeStyle = MANGA_INK;
          ctx.lineWidth = lw * 0.6;
          ctx.strokeRect(bx, 58 * u - bh, 2.4 * u, bh);
        }
      }
      break;
    }

    case "lightbulb": {
      const bx = 51 * u;
      const by = 13 * u;
      const pulse = 0.92 + 0.12 * Math.sin(t * 10);
      ctx.save();
      ctx.translate(bx, by);
      ctx.scale(pulse, pulse);
      // Warm rays
      ctx.strokeStyle = "#ffd644";
      ctx.lineWidth = lw * 1.1;
      for (let i = 0; i < 6; i++) {
        const a = -Math.PI + (i * Math.PI) / 5;
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * 5.8 * u, Math.sin(a) * 5.8 * u);
        ctx.lineTo(Math.cos(a) * 8.6 * u, Math.sin(a) * 8.6 * u);
        ctx.stroke();
      }
      ctx.fillStyle = "#ffe66d";
      ctx.strokeStyle = MANGA_INK;
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.arc(0, -1 * u, 4.4 * u, 0, TWO_PI);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#c8cedc";
      ctx.fillRect(-2.1 * u, 3.0 * u, 4.2 * u, 2.6 * u);
      ctx.strokeRect(-2.1 * u, 3.0 * u, 4.2 * u, 2.6 * u);
      ctx.restore();
      break;
    }

    case "zap": {
      const bolts = [
        [10 * u, 8 * u, 1],
        [54 * u, 11 * u, -1],
      ];
      for (const [bx, by, dir] of bolts) {
        const j = Math.sin(t * 28 + bx) * 1.4 * u;
        ctx.beginPath();
        ctx.moveTo(bx + j, by);
        ctx.lineTo(bx - 3.5 * dir * u, by + 6 * u);
        ctx.lineTo(bx + 1.2 * dir * u, by + 6.5 * u);
        ctx.lineTo(bx - 2.6 * dir * u, by + 13 * u);
        ctx.strokeStyle = MANGA_INK;
        ctx.lineWidth = lw * 2.5;
        ctx.stroke();
        ctx.strokeStyle = "#ffe44d";
        ctx.lineWidth = lw * 1.2;
        ctx.stroke();
      }
      break;
    }

    case "code": {
      const tokens = ["</>", "{ }", "01"];
      ctx.font = `800 ${Math.round(6.8 * u)}px ui-monospace, SFMono-Regular, monospace`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (let i = 0; i < 3; i++) {
        const ph = (t * 0.95 + i * 0.33) % 1;
        const cx = (i === 1 ? 52 : i === 0 ? 12 : 49) * u;
        const cy = (28 - ph * 19) * u;
        ctx.globalAlpha = alpha * Math.sin(ph * Math.PI);
        ctx.strokeStyle = MANGA_INK;
        ctx.lineWidth = lw * 1.7;
        ctx.strokeText(tokens[i], cx, cy);
        ctx.fillStyle = i === 1 ? "#7effb2" : "#6ce5ff";
        ctx.fillText(tokens[i], cx, cy);
      }
      break;
    }

    case "check": {
      const cx = 52 * u;
      const cy = 13 * u;
      const sc = 0.92 + 0.1 * Math.sin(t * 8);
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(sc, sc);
      ctx.fillStyle = "#22c55e";
      ctx.strokeStyle = MANGA_INK;
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.arc(0, 0, 6.2 * u, 0, TWO_PI);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = lw * 1.6;
      ctx.beginPath();
      ctx.moveTo(-2.7 * u, 0.2 * u);
      ctx.lineTo(-0.5 * u, 2.5 * u);
      ctx.lineTo(3.2 * u, -2.2 * u);
      ctx.stroke();
      ctx.restore();
      break;
    }

    case "ghost": {
      const ph = (t * 0.7) % 1;
      const gx = (48 + Math.sin(t * 4) * 3) * u;
      const gy = (26 - ph * 16) * u;
      ctx.globalAlpha = alpha * Math.sin(ph * Math.PI) * 0.92;
      ctx.beginPath();
      ctx.arc(gx, gy - 2 * u, 4.4 * u, Math.PI, 0);
      ctx.lineTo(gx + 4.4 * u, gy + 5 * u);
      ctx.quadraticCurveTo(gx + 2 * u, gy + 2.5 * u, gx, gy + 5 * u);
      ctx.quadraticCurveTo(gx - 2 * u, gy + 2.5 * u, gx - 4.4 * u, gy + 5 * u);
      ctx.closePath();
      ctx.fillStyle = "#dff6ff";
      ctx.fill();
      ctx.strokeStyle = MANGA_INK;
      ctx.lineWidth = lw * 0.9;
      ctx.stroke();
      ctx.fillStyle = MANGA_INK;
      ctx.beginPath();
      ctx.arc(gx - 1.5 * u, gy - 2 * u, 0.85 * u, 0, TWO_PI);
      ctx.arc(gx + 1.5 * u, gy - 2 * u, 0.85 * u, 0, TWO_PI);
      ctx.fill();
      break;
    }

    case "halo": {
      const hy = (7.2 + Math.sin(t * 4.5) * 1.1) * u;
      ctx.strokeStyle = MANGA_INK;
      ctx.lineWidth = lw * 2.4;
      ctx.beginPath();
      ctx.ellipse(32 * u, hy, 13 * u, 3.2 * u, 0, 0, TWO_PI);
      ctx.stroke();
      ctx.strokeStyle = "#ffe066";
      ctx.lineWidth = lw * 1.3;
      ctx.beginPath();
      ctx.ellipse(32 * u, hy, 13 * u, 3.2 * u, 0, 0, TWO_PI);
      ctx.stroke();
      break;
    }

    case "aura": {
      ctx.strokeStyle = normalizeAvatarHex(hex);
      ctx.lineWidth = lw * 1.35;
      for (let i = 0; i < 6; i++) {
        const ph = (t * 1.6 + i * 0.17) % 1;
        const side = i < 3 ? 6 + i * 4.2 : 58 - (i - 3) * 4.2;
        const ay = (58 - ph * 46) * u;
        ctx.globalAlpha = alpha * Math.sin(ph * Math.PI) * 0.8;
        ctx.beginPath();
        ctx.moveTo(side * u, ay + 6 * u);
        ctx.lineTo(side * u, ay - 4 * u);
        ctx.stroke();
      }
      break;
    }

    case "rainbow": {
      const bands = ["#ff5c7c", "#ffb347", "#ffe45e", "#4cd97b", "#48b6ff"];
      ctx.lineWidth = lw * 1.6;
      for (let i = 0; i < bands.length; i++) {
        ctx.strokeStyle = bands[i];
        ctx.beginPath();
        ctx.arc(32 * u, 30 * u, (27.5 - i * 1.8) * u, Math.PI * 1.12, Math.PI * 1.88);
        ctx.stroke();
      }
      break;
    }

    case "bubbles": {
      for (let i = 0; i < 4; i++) {
        const ph = (t * 0.75 + i * 0.25) % 1;
        const bx = (i % 2 === 0 ? 10 + i * 2 : 52 - i * 2) * u + Math.sin(t * 4 + i) * 2 * u;
        const by = (46 - ph * 34) * u;
        const br = (2.2 + (i % 3) * 1.1) * u;
        ctx.globalAlpha = alpha * Math.sin(ph * Math.PI);
        ctx.fillStyle = "rgba(185, 236, 255, 0.55)";
        ctx.strokeStyle = MANGA_INK;
        ctx.lineWidth = lw * 0.8;
        ctx.beginPath();
        ctx.arc(bx, by, br, 0, TWO_PI);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = "#ffffff";
        ctx.beginPath();
        ctx.arc(bx - br * 0.32, by - br * 0.32, br * 0.25, 0, TWO_PI);
        ctx.fill();
      }
      break;
    }

    case "petals":
    case "leaves":
    case "snow": {
      const col = fxName === "petals" ? "#ffa6c8" : fxName === "leaves" ? "#56c970" : "#ffffff";
      for (let i = 0; i < 6; i++) {
        const ph = (t * 0.65 + i * 0.17) % 1;
        const px = ((i * 17 + 8) % 52 + 6) * u + Math.sin(t * 3.5 + i * 1.4) * 4 * u;
        const py = (4 + ph * 52) * u;
        ctx.save();
        ctx.translate(px, py);
        ctx.rotate(t * 2.5 + i);
        ctx.globalAlpha = alpha * Math.sin(ph * Math.PI);
        ctx.fillStyle = col;
        ctx.strokeStyle = MANGA_INK;
        ctx.lineWidth = lw * 0.65;
        ctx.beginPath();
        if (fxName === "snow") {
          ctx.arc(0, 0, 2.0 * u, 0, TWO_PI);
        } else {
          ctx.ellipse(0, 0, 2.8 * u, 1.5 * u, 0, 0, TWO_PI);
        }
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
      break;
    }

    case "glint": {
      const p = 0.75 + 0.35 * Math.sin(t * 11);
      drawFourPointSparkle(ctx, 48 * u, 16 * u, 8.2 * u * p, 1.6 * u * p, "#fffdf5", MANGA_INK, lw * 0.85);
      drawFourPointSparkle(ctx, 14 * u, 12 * u, 4.4 * u * (1.5 - p * 0.5), 1.1 * u, "#ffe57a", MANGA_INK, lw * 0.75);
      break;
    }

    case "radar":
    case "soundwave": {
      ctx.strokeStyle = fxName === "radar" ? "#38e89a" : "#ff8f3f";
      ctx.lineWidth = lw * 1.25;
      for (let i = 0; i < 3; i++) {
        const ph = (t * 1.25 + i * 0.33) % 1;
        ctx.globalAlpha = alpha * (1 - ph);
        ctx.beginPath();
        ctx.arc(54 * u, 20 * u, (4 + ph * 11) * u, Math.PI * 0.65, Math.PI * 1.35);
        ctx.stroke();
      }
      break;
    }

    case "laser": {
      const flash = 0.7 + 0.3 * Math.sin(t * 24);
      ctx.globalAlpha = alpha * flash;
      ctx.strokeStyle = "#ff4575";
      ctx.lineWidth = lw * 2.6;
      ctx.beginPath();
      ctx.moveTo(4 * u, 16 * u);
      ctx.lineTo(60 * u, 10 * u);
      ctx.stroke();
      ctx.strokeStyle = "#fff8dc";
      ctx.lineWidth = lw * 1.0;
      ctx.beginPath();
      ctx.moveTo(4 * u, 16 * u);
      ctx.lineTo(60 * u, 10 * u);
      ctx.stroke();
      break;
    }

    default: {
      // Gentle default sparkle for any custom FX identifier.
      drawFourPointSparkle(ctx, 52 * u, 13 * u, 4.2 * u, 1.4 * u, "#ffd95e", MANGA_INK, lw * 0.8);
      break;
    }
  }

  ctx.restore();
}

/**
 * Draw one 60fps animated frame of an illustrated manga avatar onto `ctx`.
 * - Primary path: composites the theme-adaptive backdrop + rim halo, blits the pre-tinted
 *   4×2 manga anim sprite cell (`0..7`) with lively squash/stretch/tilt/vibe transforms &
 *   afterimage trails, and renders crisp manga comic FX overlays (`fx` + `fx2`).
 * - Intermediate fallback (portrait loaded, anim sheet still decoding): animates the crisp
 *   tinted portrait bust seamlessly so there is zero flash!
 * - Pre-load / headless Node fallback: delegates cleanly to lightweight procedural vector rendering.
 *
 * Returns the selected manga frame index (`0..7`).
 */
export function drawMangaAvatarCanvas(ctx, roleInput, hex = "#3878fb", poseInput = null, theme = "light", options = null) {
  if (!ctx) return 0;
  const sprite = typeof roleInput === "string" ? getPixelSprite(roleInput) : (roleInput || getPixelSprite("coder"));
  const roleId = sprite.id || "coder";
  const color = normalizeAvatarHex(hex);
  const normalizedTheme = theme === "ink-dark" ? "ink-dark" : "light";
  const pose = poseInput || sprite.idlePose || DEFAULT_POSE;
  const size = Number.isFinite(options?.size) && options.size > 0 ? options.size : 64;
  const timeSec = Number.isFinite(options?.timeSec) ? options.timeSec : 0;
  const clipId = typeof options?.clipId === "string" ? options.clipId : "";
  const clipProgress = Number.isFinite(options?.clipProgress) ? options.clipProgress : 0;

  const animSheet = getTintedMangaAnimCanvas(roleId, color);
  const animPair = animSheet ? getMangaAnimPair(roleId) : null;
  const portraitBust = !animSheet ? getTransparentTintedPortraitCanvas(roleId, color) : null;

  // Fallback when manga images are not yet decoded or running in Node tests.
  if (!animSheet && !portraitBust) {
    preloadMangaRole(roleId, true);
    ctx.save();
    if (size !== 64) {
      const sc = size / 64;
      ctx.scale(sc, sc);
    }
    drawProceduralChibiCanvas(ctx, sprite, color, pose, normalizedTheme);
    ctx.restore();
    return 0;
  }

  const frameIdx = selectMangaFrameForPose(pose, timeSec, clipId, clipProgress);
  const u = size / 64;

  // 1. Theme-adaptive studio backdrop + subtle shoulder rim halo (matches static portrait 1:1).
  ctx.save();
  drawMangaAvatarBackdrop(ctx, size, color, normalizedTheme);

  // 2. Smooth 60fps squash/stretch, breath, tilt, bounce & energetic vibe micro-motion.
  const isIdle = !!pose.isIdle || !clipId || clipId === "idle";
  const breath = Math.sin(timeSec * 2.5);
  const vibe = pose.vibe || "";
  const vibeAmp = Number.isFinite(pose.vibeAmp) ? clamp(pose.vibeAmp, 0, 1.4) : 0;

  let vibeDx = 0;
  let vibeDy = 0;
  let vibeRot = 0;
  let vibeSx = 1;
  let vibeSy = 1;

  if (!isIdle && vibeAmp > 0.02) {
    if (vibe === "shake") {
      vibeDx = Math.sin(timeSec * 52) * 1.9 * vibeAmp * u;
      vibeRot = Math.cos(timeSec * 46) * 0.045 * vibeAmp;
    } else if (vibe === "type" || vibe === "chop") {
      vibeDy = Math.abs(Math.sin(timeSec * 26)) * -1.4 * vibeAmp * u;
      vibeRot = Math.sin(timeSec * 26) * 0.03 * vibeAmp;
    } else if (vibe === "bounce" || vibe === "hop" || vibe === "strum") {
      const b = Math.abs(Math.sin(timeSec * 14));
      vibeDy = -b * 2.6 * vibeAmp * u;
      vibeSx = 1 + (0.5 - b) * 0.06 * vibeAmp;
      vibeSy = 1 + (b - 0.5) * 0.07 * vibeAmp;
    } else if (vibe === "sprint") {
      vibeDy = Math.abs(Math.sin(timeSec * 22)) * -2.2 * vibeAmp * u;
      vibeDx = Math.sin(timeSec * 11) * 1.5 * vibeAmp * u;
    } else if (vibe === "stir" || vibe === "wave") {
      vibeRot = Math.sin(timeSec * 11) * 0.06 * vibeAmp;
      vibeDx = Math.sin(timeSec * 11) * 1.2 * vibeAmp * u;
    }
  }

  const baseDx = clamp(pose.x ?? 0, -7, 7) * 0.62 * u;
  const baseDy = clamp(pose.y ?? 0, -10.5, 4.5) * 0.56 * u;
  const idleDy = isIdle ? breath * 0.55 * u : 0;
  const idleRot = isIdle ? Math.sin(timeSec * 1.35) * 0.014 : 0;
  const rotRad = clamp(((pose.lean ?? 0) * 0.48 + (pose.headTilt ?? 0) * 0.34), -13, 13) * (Math.PI / 180) + idleRot + vibeRot;

  const baseScale = clamp(pose.scale ?? 1, 0.82, 1.14);
  const sx = clamp((pose.squashX ?? 1) * baseScale * vibeSx * (isIdle ? 1 - breath * 0.008 : 1), 0.86, 1.16);
  const sy = clamp((pose.squashY ?? 1) * baseScale * vibeSy * (isIdle ? 1 + breath * 0.016 : 1), 0.85, 1.16);

  const pivotX = size * 0.5;
  const pivotY = size * 0.94;
  // Slightly inset draw box (96%) so high-energy leaps & tilts keep clean headroom inside rounded cards.
  const drawW = size * 0.96;
  const drawH = size * 0.96;
  const drawX = -drawW * 0.5;
  const drawY = -drawH + size * 0.05;

  ctx.imageSmoothingEnabled = true;
  if ("imageSmoothingQuality" in ctx) ctx.imageSmoothingQuality = "high";

  const drawSpriteOnce = (offsetX, offsetY, alphaMul) => {
    ctx.save();
    if (alphaMul < 1) ctx.globalAlpha = alphaMul;
    ctx.translate(pivotX + baseDx + vibeDx + offsetX, pivotY + baseDy + idleDy + vibeDy + offsetY);
    ctx.rotate(rotRad);
    ctx.scale(sx, sy);

    if (animSheet && animPair) {
      const cols = animPair.cols || 4;
      const rows = animPair.rows || 2;
      const cw = animSheet.width / cols;
      const ch = animSheet.height / rows;
      const col = frameIdx % cols;
      const row = Math.floor(frameIdx / cols) % rows;
      ctx.drawImage(animSheet, col * cw, row * ch, cw, ch, drawX, drawY, drawW, drawH);
    } else if (portraitBust) {
      ctx.drawImage(portraitBust, 0, 0, portraitBust.width, portraitBust.height, drawX, drawY, drawW, drawH);
    }
    ctx.restore();
  };

  // 3. Speed afterimage echoes during dash/flash moments (e.g. ninja shadowstep, coder panic)
  const afterimage = clamp(pose.afterimage ?? 0, 0, 1);
  if (!isIdle && afterimage > 0.25) {
    const trailDir = baseDx >= 0 ? -1 : 1;
    drawSpriteOnce(trailDir * 5.2 * u, 1.2 * u, afterimage * 0.22);
    drawSpriteOnce(trailDir * 2.6 * u, 0.5 * u, afterimage * 0.34);
  }

  // 4. Primary illustrated manga character
  drawSpriteOnce(0, 0, 1);

  // 5. Comic petrify / gloom wash (e.g. coder:bsod 蓝屏魂飞)
  const petrify = clamp(pose.petrify ?? 0, 0, 1);
  if (!isIdle && petrify > 0.25) {
    ctx.save();
    ctx.fillStyle = `rgba(52, 76, 128, ${(petrify * 0.28).toFixed(3)})`;
    ctx.fillRect(0, 0, size, size);
    ctx.strokeStyle = `rgba(38, 48, 86, ${(petrify * 0.55).toFixed(3)})`;
    ctx.lineWidth = Math.max(1, u * 0.85);
    for (let i = 0; i < 6; i++) {
      const lx = (7 + i * 10) * u;
      ctx.beginPath();
      ctx.moveTo(lx, 0);
      ctx.lineTo(lx, (13 + (i % 2) * 5) * u);
      ctx.stroke();
    }
    ctx.restore();
  }

  // 6. Crisp manga comic FX overlays (`fx` and `fx2`)
  if (!isIdle) {
    if (pose.fx && (pose.fxIntensity ?? 0) > 0.04) {
      drawMangaComicFx(ctx, pose.fx, pose.fxIntensity, pose.fxX, pose.fxY, size, timeSec, color, normalizedTheme);
    }
    if (pose.fx2 && (pose.fx2Intensity ?? 0) > 0.04) {
      drawMangaComicFx(ctx, pose.fx2, pose.fx2Intensity, pose.fx2X, pose.fx2Y, size, timeSec, color, normalizedTheme);
    }
  }

  ctx.restore();
  return frameIdx;
}

/**
 * Unified animated Canvas renderer (backward-compatible signature with `chibi-renderer.js`).
 * Automatically renders crisp illustrated manga sprites when loaded and falls back cleanly
 * to the procedural vector renderer before load or in headless Node tests.
 */
export function drawChibiCanvas(ctx, role, hex = "#3878fb", poseInput = null, theme = "light", options = null) {
  return drawMangaAvatarCanvas(ctx, role, hex, poseInput, theme, options);
}
