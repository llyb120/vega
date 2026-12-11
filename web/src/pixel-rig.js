// Lightweight role metadata, palette & declarative clip factory for Illustrated Manga Avatars.
// Zero procedural 64×64 pixel-grid allocation at runtime!

import {
  DEFAULT_POSE,
  NUMERIC_CHANNELS,
  VIBE_MODES,
  blendFluidPoses,
  computeFluidAirborneCamera,
  evaluateFluidClip,
  evaluateFluidIdle,
  fluidClip,
  normalizePose,
} from "./chibi-timeline.js";
import { mixHex, shadeHex, shadePaletteForAngle } from "./pixel-rig-angles.js";

export const CHIBI_SKINS = Object.freeze({
  fair:  { S: "#ffe3c4", s: "#e5a97e", sHi: "#fff4e6", P: "#ff7888", m: "#a83238" },
  peach: { S: "#ffd0a4", s: "#de9664", sHi: "#ffe8d0", P: "#f86e7e", m: "#9e2d34" },
  warm:  { S: "#f0b47c", s: "#c87f4a", sHi: "#ffd2a8", P: "#e8646c", m: "#8c282e" },
  tan:   { S: "#d68f58", s: "#a86132", sHi: "#edb07e", P: "#d45c5e", m: "#782428" },
  deep:  { S: "#b0683c", s: "#824220", sHi: "#cc8658", P: "#b44c4e", m: "#601c20" },
});

export function buildChibiPalette(spec = {}, hex = "#3878fb", petrify = 0) {
  const color = /^#[0-9a-fA-F]{6}$/.test(hex || "") ? hex : "#3878fb";
  const skin = typeof spec.skin === "string" ? (CHIBI_SKINS[spec.skin] || CHIBI_SKINS.peach) : (spec.skin || CHIBI_SKINS.peach);
  const hairBase = spec.hairColor || "#2c201c";
  const pal = {
    O: "#2d2226",
    E: "#161422",
    S: skin.S,
    s: skin.s,
    sHi: skin.sHi || shadeHex(skin.S, 0.25),
    P: skin.P,
    m: skin.m,
    H: hairBase,
    h: spec.hairHi || shadeHex(hairBase, 0.36),
    k: spec.hairShade || shadeHex(hairBase, -0.34),
    A: color,
    a: shadeHex(color, 0.34),
    d: shadeHex(color, -0.32),
    W: "#ffffff",
    w: "#cfd9ec",
    N: "#263252",
    n: "#3d5280",
    B: "#7d4424",
    b: "#e0aa64",
    G: "#98a8c2",
    g: "#4e5c78",
    Y: "#ffd028",
    YD: "#d49418",
    R: "#f02c3e",
    RD: "#b41c2c",
    OR: "#ff781c",
    C: "#24dcfa",
    V: "#22cf68",
    VD: "#169448",
    M: "#f24ca0",
    BL: "#2674ff",
  };
  if (petrify > 0.02) {
    const p = Math.min(1, petrify);
    for (const key of ["S", "s", "sHi", "P", "H", "h", "k", "A", "a", "d", "N", "n", "B", "b"]) {
      pal[key] = mixHex("#9ca6b8", p * 0.72, pal[key]);
    }
  }
  return pal;
}

export {
  DEFAULT_POSE,
  NUMERIC_CHANNELS,
  VIBE_MODES,
  blendFluidPoses,
  computeFluidAirborneCamera,
  evaluateFluidClip,
  evaluateFluidIdle,
  fluidClip,
  mixHex,
  normalizePose,
  shadeHex,
  shadePaletteForAngle,
};

export const PIXEL_GRID_SIZE = 64;
export const RIG_PARTS = Object.freeze(["head", "torso", "armL", "armR", "legL", "legR", "prop"]);
export const RIG_ANGLES = Object.freeze(["front", "side", "back"]);

export const HEAD_EXPRESSIONS = Object.freeze([
  "calm", "happy", "smug", "deadpan", "shock", "starry", "sweat",
  "dizzy", "sleepy", "angry", "cry", "bliss", "wink", "heart", "glint",
]);

export const HAIR_STYLES = Object.freeze([
  "short", "spiky", "long", "wavy", "ponytail", "twintails", "bob", "fluffy", "bun", "sidepart",
]);

export const COAT_STYLES = Object.freeze([
  "hoodie", "labcoat", "chef", "apron", "cafe", "trench", "fire",
  "vest", "overalls", "robe", "jersey", "pilot", "ninja", "spacesuit", "jacket",
]);

export const SKIN = CHIBI_SKINS;
export const shade = shadeHex;

function defineLazy(target, key, compute) {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      const value = compute();
      Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
      return value;
    },
  });
}

/**
 * Create a lightweight, instant-loading (< 0.05ms) declarative chibi role entry.
 *
 * `spec`: {
 *   gender, skin, hairStyle, hairColor, hairHi?, hairShade?, eyeStyle?, coat, hatKind?,
 *   legs?, boots?, beardKind?, torsoDetail?, customKind?
 * }
 */
export function makeChibiRole({
  id,
  name,
  gender,
  spec,
  idlePose = {},
  animations,
  buildAnimations,
  actions,
}) {
  const fullSpec = { id, gender, ...spec };
  const idle = normalizePose(idlePose);
  const role = {
    id,
    name,
    gender,
    spec: fullSpec,
    idlePose: idle,
    idleKeyframe: idle,
    palette: (hex) => buildChibiPalette(fullSpec, hex, 0),
  };

  if (animations !== undefined) {
    role.animations = animations;
    role.action = animations[0].name;
    role.actions = animations.map((a) => a.name);
    role.durations = animations[0].durations;
  } else {
    defineLazy(role, "animations", buildAnimations);
    if (Array.isArray(actions) && actions.length) {
      role.action = actions[0];
      role.actions = actions;
    } else {
      defineLazy(role, "action", () => role.animations[0].name);
      defineLazy(role, "actions", () => role.animations.map((a) => a.name));
    }
    defineLazy(role, "durations", () => role.animations[0].durations);
  }
  return role;
}
