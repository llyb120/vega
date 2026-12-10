// Illustrated Manga Avatars (Plan A — Base Illustration + Cel-Ramp Recolor Mask):
// 20 expressive anime/manga professions × 12 customizable outfit colors × 5 named Chinese action clips.
//
// Architecture:
// - Static `<img>` & SVG `<image>` (`getPixelAvatarImageUrl`): uses cached 256×256 tinted manga portrait
//   WebP data URLs (`avatar-assets.js`), with an instant lightweight Vector SVG fallback before load or in Node.
// - 60fps Animated `<canvas>` (`drawMangaAvatarCanvas` / `drawChibiCanvas`): blits pre-tinted 4×2 (768×384)
//   illustrated manga sprite sheets (`0..7`) at 0ms/frame recolor cost, choreographing all 5 named clips per role
//   with deliberate 4-beat anime storyboards, silky Live2D breathing/sway (strictly unflipped), and gentle comic FX.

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
// 8-Frame Illustrated Manga Storyboards + Gentle Margin-Anchored Comic FX
// ============================================================================

const PEAK_FX_SET = new Set(["fire", "zap", "laser", "rainbow", "lightbulb", "boom"]);
const CELEBRATE_FX_SET = new Set(["confetti", "halo", "check"]);
const PANIC_FX_SET = new Set(["ghost"]);
const AMBIENT_FX2_SET = new Set([
  "sparkles", "stars", "hearts", "petals", "leaves", "snow",
  "bubbles", "notes", "steam", "check", "glint", "halo",
]);

/**
 * Deliberate 4-beat anime storyboard boundaries (`prog ∈ [0, 1]`).
 * At PixelAvatar's ~5.4s–6.0s clip cadence, each beat holds calmly for ~1.24s–1.57s
 * so every illustrated expression reads clearly with zero rapid frame flickering.
 */
const STORYBOARD_BEATS = Object.freeze([0.23, 0.48, 0.74, 1.01]);
const POSE_ENTRY_SETTLE_SPAN = 0.032; // ~180ms ease-out settle at ~5.6s clip playback

/**
 * Hand-curated 4-beat anime storyboards (`起承转合`) across all 20 roles × 5 clips (100 unique clips).
 * Frame indices map to `MANGA_ANIM_FRAMES`:
 *   0: idle_neutral  | 1: idle_blink   | 2: talk_smile  | 3: work_focus
 *   4: action_windup | 5: action_peak  | 6: shock_panic | 7: celebrate_star
 *
 * Every role's 5 clips have distinct, thematic non-flickering arcs and cover all 8 frames (`0..7`).
 */
const CLIP_STORYBOARDS = Object.freeze({
  // coder — 键盘起火啦 / 咖啡升天 / 玄学求通过 / 蓝屏魂飞 / 橡皮鸭捉虫
  typing:     [3, 5, 6, 7],
  coffee:     [1, 4, 5, 7],
  deploy:     [3, 1, 7, 2],
  bsod:       [3, 6, 1, 0],
  debug:      [2, 4, 5, 7],

  // doctor — 听诊蹦迪 / 天书狂草 / 巨型糖丸 / 爱之电击 / 续命吊瓶
  heartbeat:  [4, 5, 2, 7],
  chart:      [3, 4, 6, 2],
  remedy:     [2, 3, 5, 7],
  defib:      [4, 6, 5, 7],
  coffee_iv:  [1, 6, 5, 0],

  // chef — 颠锅炒星星 / 撒盐撒出雪 / 中华小当家 / 无影雕萝卜 / 帽里藏小猫
  wok:        [3, 4, 5, 7],
  salt:       [4, 5, 6, 2],
  taste:      [4, 5, 1, 7],
  chop:       [3, 4, 5, 2],
  hat_pop:    [0, 6, 1, 7],

  // artist — 甩笔彩虹雨 / 灵感撞飞帽 / 调色变魔术 / 灵魂简笔画 / 颜料变猫胡
  splash:     [3, 4, 5, 7],
  eureka:     [1, 6, 5, 7],
  palette:    [3, 5, 2, 7],
  portrait:   [2, 3, 4, 7],
  paint_face: [3, 6, 2, 0],

  // scientist — 药水长蘑菇 / 镜片反白光 / 炸出毛绒头 / 迷你口袋版 / 公式飘成河
  flask:      [3, 5, 6, 7],
  atom:       [0, 4, 5, 7],
  boom:       [3, 4, 6, 2],
  shrink:     [4, 6, 1, 2],
  eureka_eq:  [3, 4, 5, 7],

  // astronaut — 失重翻跟头 / 太空钓鱼乐 / 背包喷彩虹 / 外星碰拳礼 / 月球太空步
  float:      [4, 6, 5, 7],
  wave:       [2, 3, 5, 7],
  boost:      [3, 4, 5, 7],
  alien:      [0, 6, 2, 7],
  moonwalk:   [2, 4, 1, 7],

  // barista — 拉花拉出猫 / 咖啡豆蹦迪 / 圣光手冲壶 / 奶泡变云朵 / 浓缩瞬间醒
  latte:      [3, 4, 5, 7],
  grind:      [3, 6, 4, 2],
  serve:      [3, 4, 1, 7],
  foam:       [2, 3, 5, 7],
  espresso:   [1, 6, 5, 0],

  // detective — 放大镜找猫 / 真相只有一个 / 问号排排站 / 泡泡烟斗术 / 秒戴假胡子
  inspect:    [3, 4, 6, 2],
  aha:        [3, 4, 5, 7],
  clues:      [0, 3, 4, 2],
  pipe:       [4, 1, 2, 7],
  disguise:   [2, 4, 6, 7],

  // musician — 吉他弹飞音 / 耳机摇摆魂 / 电吉他召唤 / 飙高音震云 / 节奏摇摇乐
  strum:      [4, 5, 2, 7],
  bass:       [3, 1, 4, 7],
  solo:       [3, 4, 5, 7],
  mic:        [2, 5, 6, 7],
  headbang:   [0, 3, 5, 2],

  // firefighter — 水炮变彩虹 / 头盔迪斯科 / 浓烟里吃面 / 云梯摘星星 / 泡沫堆雪人
  hose:       [3, 4, 5, 7],
  siren:      [2, 5, 1, 7],
  victory:    [6, 3, 1, 7],
  ladder:     [4, 5, 7, 2],
  extinguish: [3, 4, 6, 0],

  // teacher — 头顶巨灯泡 / 书页变纸鹤 / 暴风贴红花 / 粉笔神射手 / 推镜发圣光
  lecture:    [2, 3, 5, 7],
  books:      [3, 4, 5, 7],
  goldstar:   [4, 5, 7, 2],
  chalk:      [3, 4, 6, 7],
  glasses:    [0, 1, 4, 5],

  // gardener — 浇水长巨花 / 修剪变小鸭 / 蝴蝶偷草帽 / 拔出巨萝卜 / 洒水造彩虹
  bloom:      [3, 4, 5, 7],
  prune:      [3, 5, 2, 7],
  butterfly:  [0, 6, 2, 1],
  carrot:     [4, 6, 5, 7],
  rainbow:    [3, 1, 5, 7],

  // photographer — 闪光变墨镜 / 蹲姿找机位 / 看片冒星星 / 连拍飘胶卷 / 比耶自拍光
  flash:      [3, 5, 6, 7],
  focus:      [2, 3, 4, 5],
  review:     [4, 1, 2, 7],
  burst:      [3, 4, 5, 7],
  selfie:     [0, 2, 5, 7],

  // courier — 风火轮送达 / 扫码出烟花 / 五星好评雨 / 杂技顶高箱 / 按铃叫醒猫
  dash:       [4, 5, 7, 2],
  scan:       [3, 5, 7, 2],
  fivestar:   [2, 5, 1, 7],
  stack:      [4, 6, 5, 7],
  horn:       [0, 3, 6, 2],

  // wizard — 星阵召彩虹 / 魔球变泡泡 / 帽尖放烟花 / 失手变青蛙 / 扫帚慢悠飞
  cast:       [3, 4, 5, 7],
  orb:        [3, 1, 5, 2],
  meteor:     [4, 5, 7, 2],
  frog:       [4, 6, 1, 2],
  broom:      [0, 2, 5, 7],

  // athlete — 指尖转火球 / 弹跳摘云朵 / 捧杯下彩带 / 慢动作暴扣 / 爆气变太阳
  dribble:    [3, 4, 5, 7],
  warmup:     [2, 4, 5, 7],
  trophy:     [5, 1, 7, 2],
  dunk:       [4, 5, 6, 7],
  flex:       [0, 4, 5, 7],

  // pilot — 墨镜反星光 / 纸飞机冲天 / 塔台报天气 / 云海兜个风 / 稳如老机长
  salute:     [2, 4, 5, 7],
  takeoff:    [3, 4, 5, 7],
  radio:      [3, 2, 1, 7],
  barrel:     [4, 5, 6, 7],
  turbulence: [0, 6, 4, 7],

  // mechanic — 扳手拧星星 / 齿轮奏交响 / 一敲就修好 / 电钻雕爱心 / 机油画腮红
  wrench:     [3, 4, 5, 7],
  gears:      [3, 5, 2, 7],
  greenlight: [4, 6, 5, 7],
  drill:      [3, 4, 1, 7],
  oil:        [0, 6, 2, 7],

  // baker — 堆出三层塔 / 打发云朵霜 / 面包香起飞 / 甩饼飞上天 / 糖粉变雪人
  frosting:   [3, 4, 5, 7],
  whisk:      [3, 5, 2, 7],
  fresh:      [5, 1, 2, 7],
  dough:      [4, 5, 6, 7],
  sugar:      [0, 3, 6, 2],

  // ninja — 手里剑折纸 / 烟雾遁喝茶 / 影分身猜拳 / 替身变萌桩 / 火球烤红薯
  shuriken:   [3, 4, 5, 7],
  smoke:      [4, 1, 2, 0],
  shadowstep: [4, 5, 2, 7],
  log:        [3, 6, 2, 7],
  fireball:   [4, 5, 1, 7],
});

function getStoryboardBeatIndex(prog) {
  for (let i = 0; i < STORYBOARD_BEATS.length - 1; i++) {
    if (prog < STORYBOARD_BEATS[i]) return i;
  }
  return STORYBOARD_BEATS.length - 1;
}

/**
 * Map a 60fps evaluated clip/idle pose onto one of the 8 illustrated manga sprite frames (`0..7`):
 *   0: idle_neutral  | 1: idle_blink   | 2: talk_smile  | 3: work_focus
 *   4: action_windup | 5: action_peak  | 6: shock_panic | 7: celebrate_star
 *
 * Uses deliberate 4-beat anime storyboard timing (`~1.25s–1.57s` hold per expressive pose,
 * crisp `0.16s` natural idle eye-blinks) with ZERO rapid frame flickering or strobing.
 */
export function selectMangaFrameForPose(pose, timeSec = 0, clipId = "", clipProgress = 0) {
  const p = pose || DEFAULT_POSE;
  const t = Number.isFinite(timeSec) ? timeSec : 0;

  // Natural living idle eye-blink (calm neutral hold with a crisp 160ms blink every 3.4s).
  if (p.isIdle || !clipId || clipId === "idle") {
    const cycle = ((t % 3.4) + 3.4) % 3.4;
    if (cycle >= 2.18 && cycle < 2.34) return 1;
    return 0;
  }

  const prog = clamp(Number.isFinite(clipProgress) ? clipProgress : 0, 0, 1);

  // Primary path: deliberate 4-beat anime storyboard for all 100 role clips (zero flickering).
  if (Object.prototype.hasOwnProperty.call(CLIP_STORYBOARDS, clipId)) {
    const board = CLIP_STORYBOARDS[clipId];
    return board[getStoryboardBeatIndex(prog)];
  }

  // Flicker-free deterministic fallback for custom/synthetic clip identifiers.
  const expr = p.expr || "calm";
  const fx = (p.fxIntensity || 0) > 0.3 ? (p.fx || "") : "";
  const fx2 = (p.fx2Intensity || 0) > 0.3 ? (p.fx2 || "") : "";

  if ((p.eyeOpen !== undefined && p.eyeOpen < 0.35) || expr === "sleepy" || expr === "bliss") {
    return 1;
  }
  if (
    expr === "shock" ||
    expr === "cry" ||
    expr === "dizzy" ||
    PANIC_FX_SET.has(fx) ||
    PANIC_FX_SET.has(fx2)
  ) {
    return 6;
  }
  if (
    expr === "starry" ||
    expr === "heart" ||
    expr === "wink" ||
    CELEBRATE_FX_SET.has(fx) ||
    CELEBRATE_FX_SET.has(fx2)
  ) {
    return 7;
  }
  if (
    expr === "angry" ||
    expr === "glint" ||
    (p.y ?? 0) < -3.2 ||
    PEAK_FX_SET.has(fx) ||
    PEAK_FX_SET.has(fx2)
  ) {
    return 5;
  }
  if (expr === "deadpan" || expr === "sweat" || p.vibe === "type") {
    return 3;
  }
  if (expr === "smug") {
    return 4;
  }
  if (expr === "happy" || (p.mouthOpen ?? 0) > 0.22) {
    return 2;
  }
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
 * Draw tasteful, smooth, margin-anchored manga comic FX overlays around the avatar corners
 * (keeping the character's face clean and unobstructed; zero high-frequency strobe or shadowBlur).
 * Covers all 30 clip FX names across the 20 professions.
 */
export function drawMangaComicFx(ctx, fxName, intensity, fxX, fxY, size, timeSec, hex = "#3878fb", theme = "light") {
  if (!fxName || intensity <= 0.04) return;
  const u = size / 64; // 1 logical unit in 64-space -> scaled crisply to backing pixels
  const lw = Math.max(0.9, u * 0.85);
  const alpha = clamp(intensity, 0, 1) * 0.88;
  const ox = clamp((fxX || 0) * 0.12, -2.5, 2.5) * u;
  const oy = clamp((fxY || 0) * 0.12, -2.5, 2.5) * u;
  const t = Number.isFinite(timeSec) ? timeSec : 0;

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  switch (fxName) {
    case "sparkles": {
      const p1 = 0.88 + 0.14 * Math.sin(t * 2.6);
      const p2 = 0.88 + 0.14 * Math.cos(t * 2.3 + 1.1);
      drawFourPointSparkle(ctx, 10.5 * u + ox * 0.2, 11.5 * u + oy * 0.2, 4.3 * u * p1, 1.4 * u * p1, "#ffd95e", MANGA_INK, lw * 0.9);
      drawFourPointSparkle(ctx, 53.5 * u + ox * 0.2, 13.5 * u + oy * 0.2, 3.8 * u * p2, 1.2 * u * p2, "#fff7df", MANGA_INK, lw * 0.85);
      drawFourPointSparkle(ctx, 52.5 * u, 46 * u, 2.6 * u * p1, 0.9 * u * p1, "#ffd95e", MANGA_INK, lw * 0.75);
      break;
    }

    case "stars": {
      const spots = [
        { x: 10.5, y: 12.5, r: 3.6, col: "#ffd54f", ph: 0 },
        { x: 53.5, y: 13.5, r: 3.3, col: "#fff4c2", ph: 2.1 },
        { x: 52.5, y: 46.5, r: 2.6, col: "#ffd54f", ph: 4.2 },
      ];
      for (let i = 0; i < spots.length; i++) {
        const sp = spots[i];
        const pulse = 0.88 + 0.14 * Math.sin(t * 2.4 + sp.ph);
        const bobY = Math.sin(t * 1.8 + sp.ph) * 1.1 * u;
        const r = sp.r * u * pulse;
        drawFivePointStar(ctx, sp.x * u + ox * 0.15, sp.y * u + bobY + oy * 0.15, r, r * 0.46, t * 0.9 + i, sp.col, MANGA_INK, lw * 0.85);
      }
      break;
    }

    case "hearts": {
      for (let i = 0; i < 3; i++) {
        const phase = (t * 0.45 + i * 0.33) % 1;
        const side = i === 1 ? 53.5 : i === 0 ? 10 : 51;
        const hx = side * u + Math.sin(t * 2.0 + i * 2) * 1.3 * u + ox * 0.15;
        const hy = (24 - phase * 14) * u + oy * 0.15;
        ctx.globalAlpha = alpha * Math.sin(phase * Math.PI);
        drawMangaHeart(ctx, hx, hy, (2.9 + (i === 0 ? 0.5 : 0)) * u, i === 1 ? "#ff85b3" : "#ff4d84", lw * 0.8);
      }
      break;
    }

    case "sweat": {
      const drop = (t * 0.62) % 1;
      const dx = 53 * u + ox * 0.12;
      const dy = (13.5 + drop * 4.5) * u + oy * 0.12;
      ctx.globalAlpha = alpha * (1 - drop * 0.25);
      ctx.beginPath();
      ctx.moveTo(dx, dy - 4.4 * u);
      ctx.quadraticCurveTo(dx + 3.4 * u, dy + 0.7 * u, dx, dy + 3.4 * u);
      ctx.quadraticCurveTo(dx - 3.4 * u, dy + 0.7 * u, dx, dy - 4.4 * u);
      ctx.closePath();
      ctx.fillStyle = "#79d8ff";
      ctx.fill();
      ctx.strokeStyle = MANGA_INK;
      ctx.lineWidth = lw * 0.9;
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(dx - 0.9 * u, dy + 0.35 * u, 0.85 * u, 0, TWO_PI);
      ctx.fill();
      break;
    }

    case "exclaim": {
      const pop = 0.95 + 0.05 * Math.sin(t * 3.0);
      const cx = 53 * u + ox * 0.15;
      const cy = 13 * u + oy * 0.15;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(0.12);
      ctx.scale(pop * 0.86, pop * 0.86);
      ctx.strokeStyle = "#ffd644";
      ctx.lineWidth = lw * 1.05;
      for (let i = 0; i < 3; i++) {
        const a = -0.9 + i * 0.65;
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * 5.0 * u, Math.sin(a) * 5.0 * u);
        ctx.lineTo(Math.cos(a) * 7.6 * u, Math.sin(a) * 7.6 * u);
        ctx.stroke();
      }
      ctx.fillStyle = "#ff4b55";
      ctx.strokeStyle = MANGA_INK;
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.moveTo(-2.0 * u, -6.0 * u);
      ctx.lineTo(2.0 * u, -6.0 * u);
      ctx.lineTo(1.1 * u, 1.3 * u);
      ctx.lineTo(-1.1 * u, 1.3 * u);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, 4.2 * u, 1.55 * u, 0, TWO_PI);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
      break;
    }

    case "question": {
      const tilt = Math.sin(t * 2.2) * 0.08;
      ctx.save();
      ctx.translate(53 * u + ox * 0.15, 13 * u + oy * 0.15);
      ctx.rotate(tilt);
      ctx.font = `900 ${Math.round(12.5 * u)}px system-ui, -apple-system, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.lineWidth = lw * 1.9;
      ctx.strokeStyle = MANGA_INK;
      ctx.strokeText("?", 0, 0);
      ctx.fillStyle = "#ffbe3d";
      ctx.fillText("?", 0, 0);
      ctx.restore();
      break;
    }

    case "fire": {
      const flames = [
        { x: 9 * u, y: 59 * u, s: 0.85, ph: 0 },
        { x: 55 * u, y: 59 * u, s: 0.92, ph: 1.8 },
      ];
      for (const fl of flames) {
        const flick = Math.sin(t * 3.6 + fl.ph) * 1.1 * u;
        const h = (10.5 * fl.s + Math.cos(t * 3.0 + fl.ph) * 1.0) * u;
        const w = 5.0 * fl.s * u;
        ctx.beginPath();
        ctx.moveTo(fl.x - w, fl.y);
        ctx.quadraticCurveTo(fl.x - w * 0.9, fl.y - h * 0.65, fl.x + flick, fl.y - h);
        ctx.quadraticCurveTo(fl.x + w * 0.9, fl.y - h * 0.65, fl.x + w, fl.y);
        ctx.closePath();
        ctx.fillStyle = "#ff6830";
        ctx.fill();
        ctx.strokeStyle = MANGA_INK;
        ctx.lineWidth = lw * 0.9;
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(fl.x - w * 0.45, fl.y);
        ctx.quadraticCurveTo(fl.x - w * 0.32, fl.y - h * 0.42, fl.x + flick * 0.5, fl.y - h * 0.6);
        ctx.quadraticCurveTo(fl.x + w * 0.32, fl.y - h * 0.42, fl.x + w * 0.45, fl.y);
        ctx.closePath();
        ctx.fillStyle = "#ffd644";
        ctx.fill();
      }
      break;
    }

    case "steam": {
      ctx.strokeStyle = theme === "ink-dark" ? "#fff6e6" : "#ffffff";
      ctx.lineWidth = lw * 1.35;
      for (let i = 0; i < 3; i++) {
        const ph = (t * 0.52 + i * 0.33) % 1;
        const sx = (48 + i * 3.8) * u + ox * 0.12;
        const sy = (28 - ph * 15) * u + oy * 0.12;
        const wave = Math.sin(ph * TWO_PI + i) * 1.7 * u;
        ctx.globalAlpha = alpha * Math.sin(ph * Math.PI) * 0.85;
        ctx.beginPath();
        ctx.moveTo(sx, sy + 4.5 * u);
        ctx.quadraticCurveTo(sx + wave, sy + 1 * u, sx - wave * 0.6, sy - 3.5 * u);
        ctx.stroke();
      }
      break;
    }

    case "smoke":
    case "foam": {
      const fill = fxName === "foam" ? "#eef8ff" : "#f2efe9";
      for (let i = 0; i < 4; i++) {
        const ph = (t * 0.52 + i * 0.25) % 1;
        const side = i % 2 === 0 ? 8.5 + i * 1.2 : 55.5 - i * 1.2;
        const px = side * u + Math.sin(ph * Math.PI + i) * 1.8 * u;
        const py = (49 - ph * 19) * u;
        const rad = (2.3 + ph * 2.6) * u;
        ctx.globalAlpha = alpha * (1 - ph) * 0.82;
        ctx.fillStyle = fill;
        ctx.strokeStyle = MANGA_INK;
        ctx.lineWidth = lw * 0.8;
        ctx.beginPath();
        ctx.arc(px, py, rad, 0, TWO_PI);
        ctx.fill();
        ctx.stroke();
      }
      break;
    }

    case "confetti": {
      const palette = ["#ff4d7d", "#ffd23f", "#3bd189", "#48a6ff", "#b06eff"];
      const marginX = [7, 11, 14, 50, 53, 57];
      for (let i = 0; i < marginX.length; i++) {
        const ph = (t * 0.44 + i * 0.17) % 1;
        const cx = marginX[i] * u + Math.sin(t * 2.1 + i) * 1.8 * u;
        const cy = (6 + ph * 48) * u;
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(t * 1.8 + i * 1.1);
        ctx.globalAlpha = alpha * Math.sin(ph * Math.PI);
        ctx.fillStyle = palette[i % palette.length];
        ctx.fillRect(-1.8 * u, -0.95 * u, 3.6 * u, 1.9 * u);
        ctx.strokeStyle = MANGA_INK;
        ctx.lineWidth = lw * 0.5;
        ctx.strokeRect(-1.8 * u, -0.95 * u, 3.6 * u, 1.9 * u);
        ctx.restore();
      }
      break;
    }

    case "zzz": {
      const letters = ["Z", "z", "z"];
      ctx.font = `900 ${Math.round(8.8 * u)}px system-ui, -apple-system, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (let i = 0; i < 3; i++) {
        const ph = (t * 0.42 + i * 0.33) % 1;
        const zx = (47 + ph * 9) * u;
        const zy = (23 - ph * 15) * u;
        const sc = 0.72 + ph * 0.36;
        ctx.save();
        ctx.translate(zx, zy);
        ctx.scale(sc, sc);
        ctx.globalAlpha = alpha * Math.sin(ph * Math.PI);
        ctx.strokeStyle = MANGA_INK;
        ctx.lineWidth = lw * 1.7;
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
      ctx.font = `800 ${Math.round(10 * u)}px system-ui, -apple-system, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (let i = 0; i < 3; i++) {
        const ph = (t * 0.5 + i * 0.33) % 1;
        const nx = (i === 1 ? 54 : i === 0 ? 10 : 51) * u + Math.sin(t * 2.2 + i) * 1.5 * u;
        const ny = (25 - ph * 15) * u;
        ctx.globalAlpha = alpha * Math.sin(ph * Math.PI);
        ctx.strokeStyle = MANGA_INK;
        ctx.lineWidth = lw * 1.7;
        ctx.strokeText(symbols[i], nx, ny);
        ctx.fillStyle = cols[i];
        ctx.fillText(symbols[i], nx, ny);
      }
      if (fxName === "musicbars") {
        ctx.globalAlpha = alpha * 0.85;
        for (let b = 0; b < 4; b++) {
          const bh = (2.8 + (0.5 + 0.5 * Math.sin(t * 3.4 + b * 1.2)) * 5.2) * u;
          const bx = (5.5 + b * 3.0) * u;
          ctx.fillStyle = cols[b % cols.length];
          ctx.fillRect(bx, 58.5 * u - bh, 2.1 * u, bh);
          ctx.strokeStyle = MANGA_INK;
          ctx.lineWidth = lw * 0.55;
          ctx.strokeRect(bx, 58.5 * u - bh, 2.1 * u, bh);
        }
      }
      break;
    }

    case "lightbulb": {
      const bx = 53 * u;
      const by = 12 * u;
      const pulse = 0.95 + 0.05 * Math.sin(t * 2.8);
      ctx.save();
      ctx.translate(bx, by);
      ctx.scale(pulse * 0.88, pulse * 0.88);
      ctx.strokeStyle = "#ffd644";
      ctx.lineWidth = lw * 1.05;
      for (let i = 0; i < 6; i++) {
        const a = -Math.PI + (i * Math.PI) / 5;
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * 5.4 * u, Math.sin(a) * 5.4 * u);
        ctx.lineTo(Math.cos(a) * 7.8 * u, Math.sin(a) * 7.8 * u);
        ctx.stroke();
      }
      ctx.fillStyle = "#ffe66d";
      ctx.strokeStyle = MANGA_INK;
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.arc(0, -1 * u, 4.0 * u, 0, TWO_PI);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#c8cedc";
      ctx.fillRect(-1.9 * u, 2.7 * u, 3.8 * u, 2.3 * u);
      ctx.strokeRect(-1.9 * u, 2.7 * u, 3.8 * u, 2.3 * u);
      ctx.restore();
      break;
    }

    case "zap": {
      const bolts = [
        [9.5 * u, 9 * u, 1],
        [54.5 * u, 11 * u, -1],
      ];
      for (const [bx, by, dir] of bolts) {
        const sway = Math.sin(t * 3.6 + bx) * 0.55 * u;
        ctx.beginPath();
        ctx.moveTo(bx + sway, by);
        ctx.lineTo(bx - 2.8 * dir * u, by + 5.2 * u);
        ctx.lineTo(bx + 1.0 * dir * u, by + 5.7 * u);
        ctx.lineTo(bx - 2.1 * dir * u, by + 11 * u);
        ctx.strokeStyle = MANGA_INK;
        ctx.lineWidth = lw * 2.1;
        ctx.stroke();
        ctx.strokeStyle = "#ffe44d";
        ctx.lineWidth = lw * 1.05;
        ctx.stroke();
      }
      break;
    }

    case "code": {
      const tokens = ["</>", "{ }", "01"];
      ctx.font = `800 ${Math.round(6.4 * u)}px ui-monospace, SFMono-Regular, monospace`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (let i = 0; i < 3; i++) {
        const ph = (t * 0.5 + i * 0.33) % 1;
        const cx = (i === 1 ? 53 : i === 0 ? 11 : 50.5) * u;
        const cy = (27 - ph * 17) * u;
        ctx.globalAlpha = alpha * Math.sin(ph * Math.PI);
        ctx.strokeStyle = MANGA_INK;
        ctx.lineWidth = lw * 1.6;
        ctx.strokeText(tokens[i], cx, cy);
        ctx.fillStyle = i === 1 ? "#7effb2" : "#6ce5ff";
        ctx.fillText(tokens[i], cx, cy);
      }
      break;
    }

    case "check": {
      const cx = 53 * u;
      const cy = 12 * u;
      const sc = 0.96 + 0.04 * Math.sin(t * 2.6);
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(sc * 0.88, sc * 0.88);
      ctx.fillStyle = "#22c55e";
      ctx.strokeStyle = MANGA_INK;
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.arc(0, 0, 5.6 * u, 0, TWO_PI);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = lw * 1.5;
      ctx.beginPath();
      ctx.moveTo(-2.4 * u, 0.2 * u);
      ctx.lineTo(-0.4 * u, 2.2 * u);
      ctx.lineTo(2.9 * u, -2.0 * u);
      ctx.stroke();
      ctx.restore();
      break;
    }

    case "ghost": {
      const ph = (t * 0.44) % 1;
      const gx = (52 + Math.sin(t * 2.0) * 1.6) * u;
      const gy = (25 - ph * 14) * u;
      ctx.globalAlpha = alpha * Math.sin(ph * Math.PI) * 0.88;
      ctx.beginPath();
      ctx.arc(gx, gy - 1.8 * u, 3.8 * u, Math.PI, 0);
      ctx.lineTo(gx + 3.8 * u, gy + 4.2 * u);
      ctx.quadraticCurveTo(gx + 1.8 * u, gy + 2.2 * u, gx, gy + 4.2 * u);
      ctx.quadraticCurveTo(gx - 1.8 * u, gy + 2.2 * u, gx - 3.8 * u, gy + 4.2 * u);
      ctx.closePath();
      ctx.fillStyle = "#dff6ff";
      ctx.fill();
      ctx.strokeStyle = MANGA_INK;
      ctx.lineWidth = lw * 0.85;
      ctx.stroke();
      ctx.fillStyle = MANGA_INK;
      ctx.beginPath();
      ctx.arc(gx - 1.3 * u, gy - 1.8 * u, 0.75 * u, 0, TWO_PI);
      ctx.arc(gx + 1.3 * u, gy - 1.8 * u, 0.75 * u, 0, TWO_PI);
      ctx.fill();
      break;
    }

    case "halo": {
      const hy = (6.6 + Math.sin(t * 2.2) * 0.65) * u;
      ctx.globalAlpha = alpha * 0.85;
      ctx.strokeStyle = MANGA_INK;
      ctx.lineWidth = lw * 2.1;
      ctx.beginPath();
      ctx.ellipse(32 * u, hy, 11.5 * u, 2.6 * u, 0, 0, TWO_PI);
      ctx.stroke();
      ctx.strokeStyle = "#ffe066";
      ctx.lineWidth = lw * 1.15;
      ctx.beginPath();
      ctx.ellipse(32 * u, hy, 11.5 * u, 2.6 * u, 0, 0, TWO_PI);
      ctx.stroke();
      break;
    }

    case "aura": {
      ctx.strokeStyle = normalizeAvatarHex(hex);
      ctx.lineWidth = lw * 1.2;
      for (let i = 0; i < 4; i++) {
        const ph = (t * 0.62 + i * 0.25) % 1;
        const side = i < 2 ? 6.5 + i * 3.5 : 57.5 - (i - 2) * 3.5;
        const ay = (56 - ph * 42) * u;
        ctx.globalAlpha = alpha * Math.sin(ph * Math.PI) * 0.62;
        ctx.beginPath();
        ctx.moveTo(side * u, ay + 5 * u);
        ctx.lineTo(side * u, ay - 3.5 * u);
        ctx.stroke();
      }
      break;
    }

    case "rainbow": {
      const bands = ["#ff5c7c", "#ffb347", "#ffe45e", "#4cd97b", "#48b6ff"];
      ctx.globalAlpha = alpha * 0.62;
      ctx.lineWidth = lw * 1.35;
      for (let i = 0; i < bands.length; i++) {
        ctx.strokeStyle = bands[i];
        ctx.beginPath();
        ctx.arc(32 * u, 31 * u, (28.5 - i * 1.55) * u, Math.PI * 1.15, Math.PI * 1.85);
        ctx.stroke();
      }
      break;
    }

    case "bubbles": {
      for (let i = 0; i < 4; i++) {
        const ph = (t * 0.48 + i * 0.25) % 1;
        const bx = (i % 2 === 0 ? 9 + i * 1.5 : 55 - i * 1.5) * u + Math.sin(t * 2.0 + i) * 1.2 * u;
        const by = (47 - ph * 32) * u;
        const br = (2.0 + (i % 3) * 0.85) * u;
        ctx.globalAlpha = alpha * Math.sin(ph * Math.PI);
        ctx.fillStyle = "rgba(185, 236, 255, 0.55)";
        ctx.strokeStyle = MANGA_INK;
        ctx.lineWidth = lw * 0.75;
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
      const marginX = [7.5, 12, 15, 49, 52, 56.5];
      for (let i = 0; i < marginX.length; i++) {
        const ph = (t * 0.42 + i * 0.17) % 1;
        const px = marginX[i] * u + Math.sin(t * 1.9 + i * 1.4) * 2.0 * u;
        const py = (5 + ph * 50) * u;
        ctx.save();
        ctx.translate(px, py);
        ctx.rotate(t * 1.3 + i);
        ctx.globalAlpha = alpha * Math.sin(ph * Math.PI);
        ctx.fillStyle = col;
        ctx.strokeStyle = MANGA_INK;
        ctx.lineWidth = lw * 0.6;
        ctx.beginPath();
        if (fxName === "snow") {
          ctx.arc(0, 0, 1.8 * u, 0, TWO_PI);
        } else {
          ctx.ellipse(0, 0, 2.4 * u, 1.3 * u, 0, 0, TWO_PI);
        }
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
      break;
    }

    case "glint": {
      const p = 0.84 + 0.16 * Math.sin(t * 3.0);
      drawFourPointSparkle(ctx, 52 * u, 13 * u, 5.8 * u * p, 1.3 * u * p, "#fffdf5", MANGA_INK, lw * 0.8);
      drawFourPointSparkle(ctx, 11 * u, 12.5 * u, 3.8 * u * (1.84 - p), 1.0 * u, "#ffe57a", MANGA_INK, lw * 0.7);
      break;
    }

    case "radar":
    case "soundwave": {
      ctx.strokeStyle = fxName === "radar" ? "#38e89a" : "#ff8f3f";
      ctx.lineWidth = lw * 1.15;
      for (let i = 0; i < 3; i++) {
        const ph = (t * 0.65 + i * 0.33) % 1;
        ctx.globalAlpha = alpha * (1 - ph) * 0.85;
        ctx.beginPath();
        ctx.arc(56 * u, 18 * u, (3.5 + ph * 9) * u, Math.PI * 0.7, Math.PI * 1.3);
        ctx.stroke();
      }
      break;
    }

    case "laser": {
      const shimmer = 0.76 + 0.2 * Math.sin(t * 3.4);
      ctx.globalAlpha = alpha * shimmer * 0.8;
      ctx.strokeStyle = "#ff5c8a";
      ctx.lineWidth = lw * 1.9;
      ctx.beginPath();
      ctx.moveTo(8 * u, 7.5 * u);
      ctx.lineTo(56 * u, 6.0 * u);
      ctx.stroke();
      ctx.strokeStyle = "#fff8dc";
      ctx.lineWidth = lw * 0.8;
      ctx.beginPath();
      ctx.moveTo(8 * u, 7.5 * u);
      ctx.lineTo(56 * u, 6.0 * u);
      ctx.stroke();
      break;
    }

    default: {
      drawFourPointSparkle(ctx, 53 * u, 12.5 * u, 3.8 * u, 1.2 * u, "#ffd95e", MANGA_INK, lw * 0.75);
      break;
    }
  }

  ctx.restore();
}

/**
 * Draw one 60fps animated frame of an illustrated manga avatar onto `ctx`.
 * - Primary path: composites the theme-adaptive backdrop + rim halo, blits the pre-tinted
 *   4×2 manga anim sprite cell (`0..7`) with silky Live2D-style breathing, gentle sway,
 *   and a soft 180ms pose-entry settle (strictly unflipped `scaleX > 0`, zero twitching/jitter!),
 *   plus tasteful corner-anchored manga comic FX overlays.
 * - Intermediate fallback (portrait loaded, anim sheet still decoding): applies the same gentle
 *   Live2D breathing/sway to the crisp tinted portrait bust so there is zero pop!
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
  const clipProgress = clamp(Number.isFinite(options?.clipProgress) ? options.clipProgress : 0, 0, 1);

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

  // 2. Silky Live2D-style motion: strictly unflipped (`sx > 0`), zero vibe jitter, zero wild tilt/squash.
  //    Uses continuous shared phase frequencies across idle and clips so state handoffs have zero pop.
  const isIdle = !!pose.isIdle || !clipId || clipId === "idle";
  const clipEnvelope = isIdle ? 0 : Math.min(1, clipProgress / 0.04, (1 - clipProgress) / 0.04);
  const energy = 0.55 + 0.45 * clipEnvelope;

  // Calm breathing (`scaleY: 0.992..1.008`, `scaleX: 0.996..1.004`)
  const breath = Math.sin(timeSec * 2.1);
  const breathSx = 1 - breath * 0.004;
  const breathSy = 1 + breath * 0.008;

  // Gentle sinusoidal head/body sway (`rot <= ±0.032 rad`, `offsetX <= ±1.15px`, `offsetY <= ±1.6px`)
  const swayPrimary = Math.sin(timeSec * 1.35);
  const swaySecondary = Math.sin(timeSec * 0.72 + 0.9);
  const rotRad = clamp((swayPrimary * 0.024 + swaySecondary * 0.008) * energy, -0.035, 0.035);
  const offsetX = clamp((swayPrimary * 0.85 + swaySecondary * 0.3) * energy, -1.4, 1.4) * u;
  const swayY = (-breath * 1.15 + Math.cos(timeSec * 1.35) * 0.45) * energy;

  // Soft 180ms ease-out pose-entry settle (`1.035 -> 1.0`, zero bounce or jitter!)
  let popScale = 1;
  let popLiftY = 0;
  if (!isIdle && Object.prototype.hasOwnProperty.call(CLIP_STORYBOARDS, clipId)) {
    const beatIdx = getStoryboardBeatIndex(clipProgress);
    const beatStart = beatIdx === 0 ? 0 : STORYBOARD_BEATS[beatIdx - 1];
    const dt = clipProgress - beatStart;
    if (dt >= 0 && dt < POSE_ENTRY_SETTLE_SPAN) {
      const s = dt / POSE_ENTRY_SETTLE_SPAN;
      const ease = beatIdx === 0
        ? Math.sin(s * Math.PI) * (1 - s * 0.25)
        : (1 - s) * (1 - s) * (1 - s);
      popScale = 1 + 0.035 * ease;
      popLiftY = -0.55 * ease;
    }
  }

  const offsetY = clamp(swayY + popLiftY, -2.4, 2.4) * u;
  // Strictly positive unflipped scaleX & scaleY — NEVER mirror horizontally!
  const sx = Math.abs(clamp(breathSx * popScale, 0.99, 1.05));
  const sy = Math.abs(clamp(breathSy * popScale, 0.99, 1.05));

  const pivotX = size * 0.5;
  const pivotY = size * 0.94;
  // Slightly inset draw box (96%) so breathing & gentle sway keep clean headroom inside rounded cards.
  const drawW = size * 0.96;
  const drawH = size * 0.96;
  const drawX = -drawW * 0.5;
  const drawY = -drawH + size * 0.05;

  ctx.imageSmoothingEnabled = true;
  if ("imageSmoothingQuality" in ctx) ctx.imageSmoothingQuality = "high";

  // 3. Draw primary illustrated manga character (single clean pass, strictly unflipped)
  ctx.save();
  ctx.translate(pivotX + offsetX, pivotY + offsetY);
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

  // 4. Subtle comic gloom wash for BSOD/stun moments (smooth, face-safe)
  const petrify = clamp(pose.petrify ?? 0, 0, 1);
  if (!isIdle && petrify > 0.25) {
    ctx.save();
    ctx.fillStyle = `rgba(52, 76, 128, ${(petrify * 0.18).toFixed(3)})`;
    ctx.fillRect(0, 0, size, size);
    ctx.strokeStyle = `rgba(38, 48, 86, ${(petrify * 0.42).toFixed(3)})`;
    ctx.lineWidth = Math.max(1, u * 0.8);
    for (let i = 0; i < 5; i++) {
      const lx = (8 + i * 12) * u;
      ctx.beginPath();
      ctx.moveTo(lx, 0);
      ctx.lineTo(lx, (9 + (i % 2) * 3.5) * u);
      ctx.stroke();
    }
    ctx.restore();
  }

  // 5. Tasteful margin-anchored manga comic FX overlays (`fx` + soft ambient `fx2`)
  if (!isIdle) {
    const fxScale = clipEnvelope;
    if (pose.fx && (pose.fxIntensity ?? 0) > 0.04 && fxScale > 0.02) {
      drawMangaComicFx(ctx, pose.fx, pose.fxIntensity * fxScale, pose.fxX, pose.fxY, size, timeSec, color, normalizedTheme);
    }
    if (
      pose.fx2 &&
      pose.fx2 !== pose.fx &&
      AMBIENT_FX2_SET.has(pose.fx2) &&
      (pose.fx2Intensity ?? 0) > 0.04 &&
      fxScale > 0.02
    ) {
      drawMangaComicFx(ctx, pose.fx2, pose.fx2Intensity * fxScale * 0.55, pose.fx2X, pose.fx2Y, size, timeSec, color, normalizedTheme);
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
