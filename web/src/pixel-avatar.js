// Illustrated Manga Avatars (Plan A — Base Illustration + Cel-Ramp Recolor Mask):
// 20 expressive anime/manga professions × 12 customizable outfit colors × 5 named Chinese action clips.
//
// Architecture:
// - Static `<img>` & SVG `<image>` (`getPixelAvatarImageUrl`): uses cached 256×256 tinted manga portrait
//   WebP data URLs (`avatar-assets.js`), returning `""` while decoding so callers display a clean shimmer
//   placeholder with zero legacy procedural pixel-avatar fallback.
// - 60fps Animated `<canvas>` (`drawMangaAvatarCanvas` / `drawChibiCanvas`): blits pre-tinted 4×3 (768×576)
//   illustrated manga sprite sheets (`0..11`) at 0ms/frame recolor cost, choreographing all 5 named clips per role
//   with deliberate 4-beat anime storyboards, silky Live2D breathing/sway (strictly unflipped), and gentle comic FX.

import {
  PIXEL_AVATAR_COLORS,
  PIXEL_AVATAR_ROLES,
} from "../../shared/employee-avatars";
import {
  clearMangaAvatarCaches,
  drawMangaAvatarBackdrop,
  getMangaAnimPair,
  getMangaAvatarAssetStats,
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
  COAT_STYLES,
  DEFAULT_POSE,
  HAIR_STYLES,
  HEAD_EXPRESSIONS,
  NUMERIC_CHANNELS,
  PIXEL_GRID_SIZE,
  RIG_ANGLES,
  RIG_PARTS,
  blendFluidPoses,
  buildChibiPalette,
  computeFluidAirborneCamera,
  evaluateFluidClip,
  evaluateFluidIdle,
  fluidClip,
  makeChibiRole,
  mixHex,
  normalizePose,
  shade,
  shadeHex,
  shadePaletteForAngle,
} from "./pixel-rig.js";
import { ROLE_FACTORIES_1, ROLE_IDS_1 } from "./pixel-roles-1.js";
import { ROLE_FACTORIES_2, ROLE_IDS_2 } from "./pixel-roles-2.js";
import { ROLE_FACTORIES_3, ROLE_IDS_3 } from "./pixel-roles-3.js";
import { ROLE_FACTORIES_4, ROLE_IDS_4 } from "./pixel-roles-4.js";
import { SERIES_CLIP_STORYBOARDS, SERIES_ROLE_FACTORIES, SERIES_ROLE_IDS } from "./pixel-roles-series.js";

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
  clearMangaAvatarCaches,
  computeFluidAirborneCamera,
  evaluateFluidClip,
  evaluateFluidIdle,
  fluidClip,
  getMangaAvatarAssetStats,
  hasMangaAnimReady,
  hasMangaAvatarReady,
  initMangaAvatarAssets,
  makeChibiRole,
  mixHex,
  normalizePose,
  preloadMangaRole,
  shade,
  shadeHex,
  shadePaletteForAngle,
};

/** Canonical 4×3 illustrated manga sprite-sheet cell order (`768×576`, 192×192 cells). */
export const MANGA_ANIM_FRAMES = Object.freeze([
  "idle_neutral",   // 0 (row 0, col 0)
  "idle_blink",     // 1 (row 0, col 1)
  "talk_smile",     // 2 (row 0, col 2)
  "work_focus",     // 3 (row 0, col 3)
  "action_windup",  // 4 (row 1, col 0)
  "action_peak",    // 5 (row 1, col 1)
  "shock_panic",    // 6 (row 1, col 2)
  "celebrate_star", // 7 (row 1, col 3)
  // The final row holds four additional job-specific drawings per role.
  "special_1",      // 8
  "special_2",      // 9
  "special_3",      // 10
  "special_4",      // 11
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
  ...SERIES_ROLE_FACTORIES,
};
export const PIXEL_ROLE_IDS = [...ROLE_IDS_1, ...ROLE_IDS_2, ...ROLE_IDS_3, ...ROLE_IDS_4, ...SERIES_ROLE_IDS];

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

/**
 * Return a cached WebP data URL for a static illustrated manga portrait once decoded.
 * Before decoding finishes (or in headless Node tests), kicks off on-demand manga portrait
 * loading and returns `""` so callers keep a clean shimmer/backdrop placeholder and NEVER
 * flash legacy procedural pixel avatars.
 */
export function getPixelAvatarImageUrl(roleId, hex = "#3878fb", theme = "light") {
  const sprite = getPixelSprite(roleId);
  const color = normalizeAvatarHex(hex);
  const normalizedTheme = theme === "ink-dark" ? "ink-dark" : "light";

  const mangaUrl = getTintedMangaPortraitUrl(sprite.id, color, normalizedTheme);
  if (mangaUrl) return mangaUrl;

  preloadMangaRole(sprite.id, false);
  return "";
}

// ============================================================================
// 12-Frame Illustrated Manga Storyboards + Gentle Margin-Anchored Comic FX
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
 *   8–11: four additional role-specific action poses
 *
 * Every role's 5 clips have distinct, thematic non-flickering arcs and cover all 12 frames (`0..11`).
 */
const CLIP_STORYBOARDS = Object.freeze({
  // coder — 键盘起火啦 / 咖啡升天 / 玄学求通过 / 蓝屏魂飞 / 橡皮鸭捉虫
  typing:     [3, 5, 6, 7],
  coffee:     [1, 8, 6, 2],
  deploy:     [3, 9, 1, 7],
  bsod:       [3, 6, 10, 0],
  debug:      [2, 4, 11, 7],

  // doctor — 听诊蹦迪 / 天书狂草 / 巨型糖丸 / 爱之电击 / 续命吊瓶
  heartbeat:  [0, 4, 8, 7],
  chart:      [3, 9, 6, 2],
  remedy:     [1, 2, 5, 7],
  defib:      [4, 10, 6, 7],
  coffee_iv:  [1, 6, 11, 0],

  // chef — 颠锅炒星星 / 撒盐撒出雪 / 中华小当家 / 无影雕萝卜 / 帽里藏小猫
  wok:        [3, 4, 5, 7],
  salt:       [0, 8, 6, 2],
  taste:      [3, 9, 1, 7],
  chop:       [2, 3, 10, 7],
  hat_pop:    [0, 11, 6, 7],

  // artist — 甩笔彩虹雨 / 灵感撞飞帽 / 调色变魔术 / 灵魂简笔画 / 颜料变猫胡
  splash:     [3, 4, 5, 7],
  eureka:     [1, 8, 6, 2],
  palette:    [4, 3, 9, 7],
  portrait:   [2, 3, 10, 7],
  paint_face: [3, 6, 11, 0],

  // scientist — 药水长蘑菇 / 镜片反白光 / 炸出毛绒头 / 迷你口袋版 / 公式飘成河
  flask:      [3, 4, 8, 6],
  atom:       [0, 4, 9, 7],
  boom:       [3, 5, 6, 2],
  shrink:     [0, 10, 6, 7],
  eureka_eq:  [2, 3, 11, 1],

  // astronaut — 失重翻跟头 / 太空钓鱼乐 / 背包喷彩虹 / 外星碰拳礼 / 月球太空步
  float:      [4, 8, 0, 7],
  wave:       [2, 3, 9, 7],
  boost:      [2, 4, 10, 5],
  alien:      [0, 6, 11, 7],
  moonwalk:   [2, 4, 1, 7],

  // barista — 拉花拉出猫 / 咖啡豆蹦迪 / 圣光手冲壶 / 奶泡变云朵 / 浓缩瞬间醒
  latte:      [3, 4, 5, 7],
  grind:      [3, 8, 6, 2],
  serve:      [3, 9, 2, 7],
  foam:       [2, 5, 10, 1],
  espresso:   [1, 6, 11, 0],

  // detective — 放大镜找猫 / 真相只有一个 / 问号排排站 / 泡泡烟斗术 / 秒戴假胡子
  inspect:    [3, 4, 5, 6],
  aha:        [0, 3, 8, 7],
  clues:      [0, 9, 6, 2],
  pipe:       [4, 10, 1, 7],
  disguise:   [2, 11, 6, 0],

  // musician — 吉他弹飞音 / 耳机摇摆魂 / 电吉他召唤 / 飙高音震云 / 节奏摇摇乐
  strum:      [4, 3, 8, 7],
  bass:       [3, 9, 1, 2],
  solo:       [3, 4, 10, 7],
  mic:        [2, 5, 6, 7],
  headbang:   [0, 11, 7, 2],

  // firefighter — 水炮变彩虹 / 头盔迪斯科 / 浓烟里吃面 / 云梯摘星星 / 泡沫堆雪人
  hose:       [3, 4, 5, 7],
  siren:      [2, 8, 1, 7],
  victory:    [6, 9, 1, 7],
  ladder:     [0, 3, 10, 2],
  extinguish: [4, 6, 11, 0],

  // teacher — 头顶巨灯泡 / 书页变纸鹤 / 暴风贴红花 / 粉笔神射手 / 推镜发圣光
  lecture:    [2, 3, 5, 7],
  books:      [3, 4, 8, 7],
  goldstar:   [2, 5, 9, 7],
  chalk:      [3, 4, 10, 6],
  glasses:    [0, 1, 11, 5],

  // gardener — 浇水长巨花 / 修剪变小鸭 / 蝴蝶偷草帽 / 拔出巨萝卜 / 洒水造彩虹
  bloom:      [3, 4, 5, 7],
  prune:      [3, 8, 2, 7],
  butterfly:  [0, 9, 6, 1],
  carrot:     [0, 10, 6, 7],
  rainbow:    [3, 4, 11, 2],

  // photographer — 闪光变墨镜 / 蹲姿找机位 / 看片冒星星 / 连拍飘胶卷 / 比耶自拍光
  flash:      [3, 5, 6, 7],
  focus:      [2, 8, 3, 4],
  review:     [4, 9, 1, 7],
  burst:      [3, 4, 10, 6],
  selfie:     [0, 2, 11, 7],

  // courier — 风火轮送达 / 扫码出烟花 / 五星好评雨 / 杂技顶高箱 / 按铃叫醒猫
  dash:       [4, 5, 7, 2],
  scan:       [3, 8, 5, 7],
  fivestar:   [2, 5, 9, 1],
  stack:      [4, 10, 6, 7],
  horn:       [0, 11, 6, 2],

  // wizard — 星阵召彩虹 / 魔球变泡泡 / 帽尖放烟花 / 失手变青蛙 / 扫帚慢悠飞
  cast:       [3, 4, 5, 7],
  orb:        [3, 4, 8, 2],
  meteor:     [4, 2, 9, 7],
  frog:       [4, 10, 6, 1],
  broom:      [0, 2, 11, 7],

  // athlete — 指尖转火球 / 弹跳摘云朵 / 捧杯下彩带 / 慢动作暴扣 / 爆气变太阳
  dribble:    [3, 4, 5, 2],
  warmup:     [1, 8, 2, 4],
  trophy:     [9, 7, 1, 2],
  dunk:       [3, 4, 10, 6],
  flex:       [0, 4, 11, 7],

  // pilot — 墨镜反星光 / 纸飞机冲天 / 塔台报天气 / 云海兜个风 / 稳如老机长
  salute:     [2, 4, 5, 7],
  takeoff:    [3, 8, 2, 7],
  radio:      [3, 9, 2, 1],
  barrel:     [0, 4, 10, 6],
  turbulence: [0, 6, 11, 7],

  // mechanic — 扳手拧星星 / 齿轮奏交响 / 一敲就修好 / 电钻雕爱心 / 机油画腮红
  wrench:     [3, 4, 5, 7],
  gears:      [3, 8, 2, 7],
  greenlight: [4, 6, 9, 7],
  drill:      [3, 4, 10, 1],
  oil:        [0, 6, 11, 2],

  // baker — 堆出三层塔 / 打发云朵霜 / 面包香起飞 / 甩饼飞上天 / 糖粉变雪人
  frosting:   [3, 4, 5, 7],
  whisk:      [3, 8, 2, 7],
  fresh:      [1, 9, 7, 2],
  dough:      [0, 4, 10, 6],
  sugar:      [3, 6, 11, 0],

  // ninja — 手里剑折纸 / 烟雾遁喝茶 / 影分身猜拳 / 替身变萌桩 / 火球烤红薯
  shuriken:   [3, 4, 5, 7],
  smoke:      [4, 8, 1, 0],
  shadowstep: [4, 9, 2, 7],
  log:        [3, 10, 6, 2],
  fireball:   [4, 11, 1, 7],
  ...SERIES_CLIP_STORYBOARDS,
});

function getStoryboardBeatIndex(prog) {
  for (let i = 0; i < STORYBOARD_BEATS.length - 1; i++) {
    if (prog < STORYBOARD_BEATS[i]) return i;
  }
  return STORYBOARD_BEATS.length - 1;
}

/**
 * Map a 60fps evaluated clip/idle pose onto one of the 12 illustrated manga sprite frames (`0..11`):
 *   0: idle_neutral  | 1: idle_blink   | 2: talk_smile  | 3: work_focus
 *   4: action_windup | 5: action_peak  | 6: shock_panic | 7: celebrate_star
 *   8–11: four additional role-specific action poses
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
 *   4×3 manga anim sprite cell (`0..11`) with silky Live2D-style breathing, gentle sway,
 *   and a soft 180ms pose-entry settle (strictly unflipped `scaleX > 0`, zero twitching/jitter!),
 *   plus tasteful corner-anchored manga comic FX overlays.
 * - Intermediate fallback (portrait loaded, anim sheet still decoding): applies the same gentle
 *   Live2D breathing/sway to the crisp tinted portrait bust so there is zero pop!
 * - Pre-load / headless Node fallback: delegates cleanly to lightweight procedural vector rendering.
 *
 * Returns the selected manga frame index (`0..11`).
 */
export function evaluateMangaClipLite(clipObj, elapsedMs) {
  if (!clipObj?.points?.length || !clipObj.ts?.length) return DEFAULT_POSE;
  const totalMs = clipObj.totalMs || 10800;
  const clampedMs = Math.max(0, Math.min(totalMs, elapsedMs));
  const u = clampedMs / totalMs;
  const pts = clipObj.points;
  const ts = clipObj.ts;

  let i = 0;
  const hi = ts.length - 2;
  while (i < hi && u > ts[i + 1]) i++;

  const t0 = ts[i], t1 = ts[i + 1];
  const s = Math.max(0, Math.min(1, (u - t0) / Math.max(1e-5, t1 - t0)));
  const pA = pts[i].pose;
  const pB = pts[i + 1].pose;
  const lerp = (a, b) => a + (b - a) * s;

  return {
    isIdle: false,
    expr: s < 0.45 ? pA.expr : pB.expr,
    fx: (pA.fx && pB.fx) ? (s < 0.5 ? pA.fx : pB.fx) : (pA.fx || pB.fx),
    fxIntensity: lerp(pA.fxIntensity ?? 0, pB.fxIntensity ?? 0),
    fxX: lerp(pA.fxX ?? 0, pB.fxX ?? 0),
    fxY: lerp(pA.fxY ?? 0, pB.fxY ?? 0),
    fx2: (pA.fx2 && pB.fx2) ? (s < 0.5 ? pA.fx2 : pB.fx2) : (pA.fx2 || pB.fx2),
    fx2Intensity: lerp(pA.fx2Intensity ?? 0, pB.fx2Intensity ?? 0),
    fx2X: lerp(pA.fx2X ?? 0, pB.fx2X ?? 0),
    fx2Y: lerp(pA.fx2Y ?? 0, pB.fx2Y ?? 0),
    petrify: lerp(pA.petrify ?? 0, pB.petrify ?? 0),
    eyeOpen: lerp(pA.eyeOpen ?? 1, pB.eyeOpen ?? 1),
    vibe: s < 0.5 ? pA.vibe : pB.vibe,
    y: lerp(pA.y ?? 0, pB.y ?? 0),
  };
}

/**
 * Draw one 60fps animated frame of an illustrated manga avatar onto `ctx`.
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {string|Record<string, any>} roleInput
 * @param {string} [hex]
 * @param {Record<string, any>|null} [poseInput]
 * @param {string} [theme]
 * @param {{ size?: number, timeSec?: number, clipId?: string, clipProgress?: number }|null} [options]
 * @returns {number}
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

  // Before manga assets decode (or in Node), render clean theme-adaptive backdrop — never legacy pixel art.
  if (!animSheet && !portraitBust) {
    preloadMangaRole(roleId, true);
    drawMangaAvatarBackdrop(ctx, size, color, normalizedTheme);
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

  // The new close-ups fill the tile. Keep sway small so the gaze stays near
  // the same spot between frames, especially on 28–40px chat icons.
  const swayPrimary = Math.sin(timeSec * 1.35);
  const swaySecondary = Math.sin(timeSec * 0.72 + 0.9);
  const rotRad = (swayPrimary * 0.015 + swaySecondary * 0.005) * energy;
  const offsetX = (swayPrimary * 0.42 + swaySecondary * 0.14) * energy * u;
  const swayY = (-breath * 0.55 + Math.cos(timeSec * 1.35) * 0.18) * energy;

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
  const pivotY = size * 0.5;
  // Leave 3% bleed on each side for rotation, breathing and translation.
  // Otherwise the cropped shoulders and hats float off the canvas edges.
  const drawW = size * 1.06;
  const drawH = size * 1.06;
  const drawX = -drawW * 0.5;
  const drawY = -drawH * 0.5;

  ctx.imageSmoothingEnabled = true;
  if ("imageSmoothingQuality" in ctx) ctx.imageSmoothingQuality = size <= 96 ? "medium" : "high";

  // 3. Draw primary illustrated manga character (single clean pass, strictly unflipped)
  ctx.save();
  ctx.translate(pivotX + offsetX, pivotY + offsetY);
  ctx.rotate(rotRad);
  ctx.scale(sx, sy);

  if (animSheet && animPair) {
    const cols = animPair.cols;
    const rows = animPair.rows;
    const cw = animSheet.width / cols;
    const ch = animSheet.height / rows;
    const col = frameIdx % cols;
    const row = Math.floor(frameIdx / cols);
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
 * Unified animated Canvas renderer for illustrated manga sprites.
 */
export function drawChibiCanvas(ctx, role, hex = "#3878fb", poseInput = null, theme = "light", options = null) {
  return drawMangaAvatarCanvas(ctx, role, hex, poseInput, theme, options);
}
