// Editorial 2.5D Isometric Character Wardrobe, Palette, Hair, Hats & Props
// Zero external dependencies, zero per-frame allocations, crisp 3-tone NW->SE cel shading.
//
// Shared coordinate contract with `office-colleague-25d.js`:
// - Origin `(0, 0)` = ground contact center under standing feet; +y down, -y up; standing height ~52px.
// - `flipX`: +1 facing SE/NE (right-ish), -1 facing SW/NW (left-ish).
// - `isFront`: true for SW/SE, false for NW/NE.
// - Key light ALWAYS comes from upper-left (-x, -y = NW), regardless of `flipX`.

// ============================================================================
// Module-Level Frozen Constants (Zero Per-Frame String Allocations)
// ============================================================================

const INK_CHARCOAL = "rgba(54, 38, 54, 0.84)";
const INK_SOFT = "rgba(62, 46, 66, 0.34)";
const INK_SLEEP = "rgba(68, 50, 66, 0.54)";
const CAST_SHADOW_SOFT = "rgba(116, 86, 132, 0.16)";
const CAST_SHADOW_MED = "rgba(92, 66, 110, 0.22)";
const RIM_WHITE_SOFT = "rgba(255, 253, 250, 0.62)";
const RIM_WHITE_BRIGHT = "rgba(255, 254, 252, 0.88)";
const GLASS_TINT_COOL = "rgba(210, 236, 255, 0.16)";
const GLASS_TINT_WARM = "rgba(255, 246, 224, 0.15)";
const HELMET_GLASS_FILL = "rgba(196, 232, 255, 0.24)";
const HELMET_GLASS_BACK = "rgba(180, 218, 248, 0.16)";
const HELMET_GLARE_MAIN = "rgba(255, 255, 255, 0.78)";
const HELMET_GLARE_SUB = "rgba(255, 255, 255, 0.50)";
const SHADES_GLARE = "rgba(255, 255, 255, 0.62)";
const STEAM_MAIN = "rgba(255, 252, 248, 0.70)";
const STEAM_SOFT = "rgba(255, 252, 248, 0.44)";
const PLEAT_SHEEN = "rgba(255, 252, 248, 0.28)";
const STRAW_WEAVE = "rgba(156, 114, 48, 0.30)";
const CHEF_PLEAT = "rgba(136, 148, 184, 0.34)";
const SOLE_EDGE = "rgba(56, 42, 60, 0.26)";

const WARM_SUN = "#fff8ee";
const WARM_CREAM = "#f8f3f0";
const WARM_SHADE = "#483454";
const WARM_DEEP = "#2d2038";

// Clean luminous Japanese Anime Cel Skin Ramps (hue-shifted rose-coral shadows + 色トレス skinInk!)
const SKIN_PRESETS = Object.freeze({
  fair: Object.freeze({
    skinHi: "#fffaf5",
    skin: "#ffe9db",
    skinShade: "#f0bda8",
    skinDeep: "#d49180",
    skinInk: "#8b5752",
    blush: "rgba(255, 128, 146, 0.34)",
    mouth: "#b65a62",
  }),
  peach: Object.freeze({
    skinHi: "#fff5ea",
    skin: "#ffe0c8",
    skinShade: "#eab094",
    skinDeep: "#c9836a",
    skinInk: "#824f49",
    blush: "rgba(255, 120, 134, 0.34)",
    mouth: "#ad525a",
  }),
  warm: Object.freeze({
    skinHi: "#ffe8cc",
    skin: "#f3c7a2",
    skinShade: "#d6946e",
    skinDeep: "#b06e4d",
    skinInk: "#72423a",
    blush: "rgba(242, 108, 114, 0.32)",
    mouth: "#99484e",
  }),
  tan: Object.freeze({
    skinHi: "#f5ca9f",
    skin: "#dca378",
    skinShade: "#b87650",
    skinDeep: "#915436",
    skinInk: "#61352c",
    blush: "rgba(226, 98, 100, 0.28)",
    mouth: "#823c42",
  }),
  deep: Object.freeze({
    skinHi: "#d49a74",
    skin: "#b57754",
    skinShade: "#8c5438",
    skinDeep: "#693a26",
    skinInk: "#4d2922",
    blush: "rgba(202, 86, 88, 0.25)",
    mouth: "#6b3136",
  }),
});

// Sparkling jewel-like Japanese Anime Iris Presets per role (harmonized with accent!)
const ROLE_IRIS_PRESETS = Object.freeze({
  coder:        "#2d6be8",
  doctor:       "#1fa692",
  chef:         "#c67428",
  artist:       "#e24c84",
  scientist:    "#7c52de",
  astronaut:    "#2884dc",
  barista:      "#a86228",
  detective:    "#b87624",
  musician:     "#dc3c7c",
  firefighter:  "#d44044",
  teacher:      "#2e9c5e",
  gardener:     "#3ea048",
  photographer: "#5460a8",
  courier:      "#d08020",
  wizard:       "#7048e2",
  athlete:      "#d85430",
  pilot:        "#2878cc",
  mechanic:     "#c07a2c",
  baker:        "#e05c7a",
  ninja:        "#cc364c",
});

const SKIN_HEX_TO_KEY = Object.freeze({
  "#fae2cf": "fair",
  "#ffe3c4": "fair",
  "#ffe2c6": "fair",
  "#f5d5be": "peach",
  "#ffd0a4": "peach",
  "#f9cda3": "peach",
  "#ebc29e": "warm",
  "#f0b47c": "warm",
  "#e9b27e": "warm",
  "#d59e72": "tan",
  "#d68f58": "tan",
  "#d08f5c": "tan",
  "#ad7450": "deep",
  "#b0683c": "deep",
  "#aa6840": "deep",
});

// ============================================================================
// Color Utilities (Used ONLY inside resolveColleaguePalette25D on spawn/update)
// ============================================================================

function normalizeHex(hex, fallback = "#3878fb") {
  if (typeof hex !== "string") return fallback;
  const s = hex.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(s)) {
    return (
      "#" +
      s[1] + s[1] +
      s[2] + s[2] +
      s[3] + s[3]
    ).toLowerCase();
  }
  return fallback;
}

function hexLuminance(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function mixHex(hexA, weightA, hexB) {
  const a = parseInt(hexA.slice(1), 16);
  const b = parseInt(hexB.slice(1), 16);
  const wa = weightA < 0 ? 0 : weightA > 1 ? 1 : weightA;
  const wb = 1 - wa;
  const r = Math.round(((a >> 16) & 255) * wa + ((b >> 16) & 255) * wb);
  const g = Math.round(((a >> 8) & 255) * wa + ((b >> 8) & 255) * wb);
  const bl = Math.round((a & 255) * wa + (b & 255) * wb);
  return "#" + ((1 << 24) | (r << 16) | (g << 8) | bl).toString(16).slice(1);
}

function liftAndHarmonize(rawHex, liftTarget, warmBlend = 0.90) {
  const clean = normalizeHex(rawHex, "#3878fb");
  const lum = hexLuminance(clean);
  // Gently lift near-black values so anime cel fold lines stay clean & vibrant against plum-charcoal ink
  if (lum < 0.18) {
    const keepWeight = 0.44 + (lum / 0.18) * 0.28;
    return mixHex(clean, keepWeight, liftTarget);
  }
  // Keep light tones airy anime-bright
  if (lum > 0.85) {
    return mixHex(clean, 0.94, WARM_CREAM);
  }
  // Preserve clear, luminous Japanese anime cel chroma (never muddy!)
  const n = parseInt(clean.slice(1), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
  const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
  const chroma = (maxC - minC) / 255;
  const blend = chroma > 0.68 ? Math.min(warmBlend, 0.86) : warmBlend;
  const softTarget = chroma > 0.68 ? "#f4e9ee" : "#f7eef0";
  return mixHex(clean, blend, softTarget);
}

function brightenRich(hex, factor, warmTint = 0.14) {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  // Crisp anime cel highlight lift (clean luminous bounce without graying)
  const nr = Math.min(255, Math.round(r + (255 - r) * factor + 18 * warmTint));
  const ng = Math.min(255, Math.round(g + (255 - g) * factor + 14 * warmTint));
  const nb = Math.min(255, Math.round(b + (255 - b) * (factor * 0.96) + 12 * warmTint));
  return "#" + ((1 << 24) | (nr << 16) | (ng << 8) | nb).toString(16).slice(1);
}

function resolveSkinRamp(rawSkin) {
  if (typeof rawSkin === "string") {
    const key = rawSkin.trim().toLowerCase();
    if (SKIN_PRESETS[key]) return SKIN_PRESETS[key];
    if (SKIN_HEX_TO_KEY[key]) return SKIN_PRESETS[SKIN_HEX_TO_KEY[key]];
    if (/^#[0-9a-fA-F]{6}$/.test(key)) {
      const base = mixHex(key, 0.90, "#ffe4d0");
      return {
        skinHi: mixHex(base, 0.58, WARM_SUN),
        skin: base,
        skinShade: mixHex(base, 0.72, "#c87868"),
        skinDeep: mixHex(base, 0.50, "#8f4a44"),
        skinInk: mixHex(base, 0.34, "#5c2f2f"),
        blush: "rgba(248, 122, 134, 0.33)",
        mouth: mixHex(base, 0.28, "#8c3542"),
      };
    }
  }
  return SKIN_PRESETS.peach;
}

/**
 * Resolve and precompute the entire Japanese Anime 4-tone cel palette (with 色トレス colored lineart & jewel iris ramp).
 * Called ONCE on spawn or appearance change — NEVER inside the per-frame render loop.
 */
export function resolveColleaguePalette25D(app) {
  const spec = app || {};
  const roleId = spec.roleId || "coder";
  const coat = spec.coat || "hoodie";
  const legs = spec.legs || "pants";
  const rawHex = normalizeHex(spec.hex, "#3878fb");

  // 1. Anime Porcelain/Warm Skin Ramp + 色トレス skinInk
  const skinRamp = resolveSkinRamp(spec.skin);

  // 2. Luminous Japanese Anime Accent Color
  const accent = liftAndHarmonize(rawHex, "#625c82", 0.90);
  const accentHi = brightenRich(accent, 0.32, 0.16);
  const accentShade = mixHex(accent, 0.70, WARM_SHADE);

  // 3. Harmonized Anime Hair + Bright Angel-Ring Sheen + 色トレス hairInk
  const rawHair = normalizeHex(spec.hairColor, "#382a34");
  const hairLum = hexLuminance(rawHair);
  const hair = hairLum < 0.18
    ? mixHex(rawHair, 0.50 + (hairLum / 0.18) * 0.24, "#5a5278")
    : mixHex(rawHair, 0.92, "#784c48");
  const hasExplicitHairHi = Boolean(spec.hairHi && /^#[0-9a-fA-F]{6}$/.test(spec.hairHi));
  const hairHi = hasExplicitHairHi
    ? mixHex(normalizeHex(spec.hairHi, hair), 0.72, brightenRich(hair, 0.22, 0.12))
    : brightenRich(hair, 0.22, 0.12);
  // Crisp bright anime Angel-Ring specular sheen
  const hairSheen = brightenRich(hairHi, 0.44, 0.22);
  const rawHairShade = spec.hairShade && /^#[0-9a-fA-F]{6}$/.test(spec.hairShade)
    ? normalizeHex(spec.hairShade, hair)
    : mixHex(hair, 0.66, "#322242");
  const hairShade = mixHex(rawHairShade, 0.74, "#302040");
  const hairDeep = mixHex(hairShade, 0.58, WARM_DEEP);
  const hairInk = mixHex(hairDeep, 0.68, "#261830");

  // 4. Sparkling Japanese Anime Jewel Iris Ramp (role-signature base subtly harmonized with chosen accent!)
  const roleIris = ROLE_IRIS_PRESETS[roleId] || "#3872dc";
  const accentIrisCandidate = hexLuminance(rawHex) < 0.14 ? roleIris : rawHex;
  const iris = mixHex(roleIris, 0.64, accentIrisCandidate);
  const irisDeep = mixHex(iris, 0.42, "#1c1330");
  const irisGlow = brightenRich(iris, 0.58, 0.22);
  const lash = mixHex(hairDeep, 0.38, "#1f1526");

  // 5. Outfit, inner shirt, apron & pants (with clean cool sky-lavender shadows on white anime clothes!)
  let rawOutfit = spec.outfit ? normalizeHex(spec.outfit, accent) : "";
  let rawInner = spec.inner ? normalizeHex(spec.inner, "#faf8fd") : "#faf8fd";
  let rawApron = spec.apron ? normalizeHex(spec.apron, accent) : "";
  let rawPants = spec.pants ? normalizeHex(spec.pants, "#384158") : "";

  if (!rawOutfit) {
    if (coat === "labcoat" || coat === "chef") rawOutfit = "#fafbfe";
    else if (coat === "spacesuit") rawOutfit = "#f4f7fc";
    else if (coat === "cafe" || coat === "apron" || coat === "overalls") rawOutfit = "#fbf8f4";
    else if (coat === "trench") rawOutfit = "#cca87e";
    else if (coat === "ninja") rawOutfit = "#2e314d";
    else rawOutfit = rawHex;
  }

  let outfit;
  if (coat === "labcoat" || coat === "chef") {
    outfit = mixHex(rawOutfit, 0.80, "#fbfcfe");
  } else if (coat === "spacesuit") {
    outfit = mixHex(rawOutfit, 0.82, "#f4f7fd");
  } else if (coat === "cafe" || coat === "apron" || coat === "overalls") {
    outfit = mixHex(rawOutfit, 0.84, "#fbf8f4");
  } else if (coat === "trench") {
    outfit = mixHex(rawOutfit, 0.84, "#cca87e");
  } else if (coat === "ninja") {
    outfit = liftAndHarmonize(rawOutfit, "#4b4e70", 0.90);
  } else if (coat === "pilot") {
    const lifted = liftAndHarmonize(rawOutfit, "#445478", 0.90);
    outfit = mixHex(lifted, 0.72, "#24385c");
  } else {
    outfit = liftAndHarmonize(rawOutfit, "#545074", 0.90);
  }

  const outfitLum = hexLuminance(outfit);
  const outfitHi = outfitLum > 0.78
    ? "#ffffff"
    : brightenRich(outfit, outfitLum < 0.28 ? 0.20 : 0.28, 0.14);
  // Cool sky-lavender anime cel shadows on white garments instead of muddy beige!
  const outfitShade = outfitLum > 0.78
    ? mixHex(outfit, 0.76, "#b8c6e4")
    : mixHex(outfit, 0.72, WARM_SHADE);
  const outfitDeep = outfitLum > 0.78
    ? mixHex(outfit, 0.56, "#889ac0")
    : mixHex(outfit, 0.52, WARM_DEEP);

  const inner = (coat === "labcoat" || coat === "chef" || coat === "spacesuit" || coat === "trench" || coat === "ninja")
    ? liftAndHarmonize(rawInner || rawHex, "#565274", 0.88)
    : mixHex(rawInner, 0.88, "#fdfbff");
  const innerShade = hexLuminance(inner) > 0.78
    ? mixHex(inner, 0.76, "#b8c4e0")
    : mixHex(inner, 0.72, WARM_SHADE);

  const apronSource = rawApron || rawHex;
  const apron = liftAndHarmonize(apronSource, "#564e70", 0.88);
  const apronHi = brightenRich(apron, 0.28, 0.16);
  const apronShade = mixHex(apron, 0.72, WARM_SHADE);
  const apronDeep = mixHex(apron, 0.50, WARM_DEEP);

  let pants;
  if (coat === "spacesuit") {
    pants = "#dde6f4";
  } else if (coat === "overalls") {
    pants = mixHex(apron, 0.76, "#323b56");
  } else if (coat === "robe") {
    pants = mixHex(outfit, 0.82, WARM_SHADE);
  } else if (legs === "skirt" && !spec.pants) {
    pants = mixHex(accent, 0.58, "#383b58");
  } else if (legs === "skirt") {
    const pBase = liftAndHarmonize(rawPants, "#4b4e6b", 0.92);
    pants = coat === "labcoat" || coat === "apron" || coat === "cafe"
      ? mixHex(pBase, 0.70, accentShade)
      : pBase;
  } else if (coat === "ninja") {
    pants = "#323552";
  } else {
    pants = liftAndHarmonize(rawPants || (legs === "shorts" ? "#424c66" : "#3a455e"), "#4e5472", 0.92);
  }

  const pantsLum = hexLuminance(pants);
  const pantsHi = pantsLum > 0.72 ? "#ffffff" : brightenRich(pants, 0.22, 0.10);
  const pantsShade = pantsLum > 0.72 ? "#bcc8e2" : mixHex(pants, 0.70, WARM_SHADE);
  const pantsDeep = pantsLum > 0.72 ? "#94a4c4" : mixHex(pants, 0.48, WARM_DEEP);

  // 6. Role-appropriate anime footwear palette
  let shoeMain;
  let shoeSole = "#f8f6f2";
  let shoeTrim = "#ffffff";

  if (coat === "spacesuit") {
    shoeMain = "#ecf1fa";
    shoeSole = "#4a5670";
    shoeTrim = accent;
  } else if (coat === "fire") {
    shoeMain = "#3c4254";
    shoeSole = "#282c3a";
    shoeTrim = "#f8ce46";
  } else if (
    roleId === "gardener" ||
    roleId === "mechanic" ||
    roleId === "detective" ||
    roleId === "baker" ||
    (roleId === "barista" && legs === "pants")
  ) {
    shoeMain = "#925e42";
    shoeSole = "#4f3228";
    shoeTrim = "#e2bb8c";
  } else if (
    roleId === "pilot" ||
    roleId === "ninja" ||
    roleId === "chef" ||
    roleId === "wizard"
  ) {
    shoeMain = "#3e3e56";
    shoeSole = "#282738";
    shoeTrim = roleId === "wizard" ? "#e5be5e" : accentHi;
  } else if (roleId === "athlete") {
    shoeMain = "#f8f6f2";
    shoeSole = "#e2dce6";
    shoeTrim = accent;
  } else if (
    roleId === "doctor" ||
    roleId === "teacher" ||
    roleId === "artist" ||
    roleId === "barista" ||
    roleId === "musician" ||
    roleId === "scientist"
  ) {
    shoeMain = mixHex(accent, 0.48, "#523a44");
    shoeSole = "#f2edf0";
    shoeTrim = "#e6c072";
  } else {
    shoeMain = mixHex(accent, 0.72, "#4a5470");
    shoeSole = "#faf8f4";
    shoeTrim = "#ffffff";
  }

  const shoeHi = brightenRich(shoeMain, 0.28, 0.14);
  const shoeShade = mixHex(shoeMain, 0.66, WARM_DEEP);

  // 7. Metallic trim
  const coolMetal =
    roleId === "doctor" ||
    roleId === "scientist" ||
    roleId === "astronaut" ||
    roleId === "coder" ||
    roleId === "firefighter" ||
    roleId === "ninja";
  const metal = coolMetal ? "#9eabbf" : "#d8ae58";
  const metalHi = coolMetal ? "#eef5ff" : "#fff0b0";

  return {
    ink: INK_CHARCOAL,
    inkSoft: INK_SOFT,
    skinInk: skinRamp.skinInk,
    hairInk,
    iris,
    irisDeep,
    irisGlow,
    lash,
    skinHi: skinRamp.skinHi,
    skin: skinRamp.skin,
    skinShade: skinRamp.skinShade,
    skinDeep: skinRamp.skinDeep,
    blush: skinRamp.blush,
    mouth: skinRamp.mouth,
    hairHi,
    hair,
    hairShade,
    hairDeep,
    hairSheen,
    outfitHi,
    outfit,
    outfitShade,
    outfitDeep,
    inner,
    innerShade,
    apron,
    apronHi,
    apronShade,
    apronDeep,
    pantsHi,
    pants,
    pantsShade,
    pantsDeep,
    shoeMain,
    shoeHi,
    shoeShade,
    shoeSole,
    shoeTrim,
    accent,
    accentHi,
    accentShade,
    metal,
    metalHi,
  };
}

const FALLBACK_PALETTE = Object.freeze(resolveColleaguePalette25D({}));

// ============================================================================
// Zero-Allocation Geometry Helpers
// ============================================================================

function roundedRectPath(ctx, x, y, w, h, rTL, rTR, rBR, rBL) {
  const maxR = Math.min(w * 0.5, h * 0.5);
  const tl = Math.min(rTL, maxR);
  const tr = Math.min(rTR !== undefined ? rTR : rTL, maxR);
  const br = Math.min(rBR !== undefined ? rBR : rTL, maxR);
  const bl = Math.min(rBL !== undefined ? rBL : rTL, maxR);
  ctx.beginPath();
  ctx.moveTo(x + tl, y);
  ctx.lineTo(x + w - tr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + tr);
  ctx.lineTo(x + w, y + h - br);
  ctx.quadraticCurveTo(x + w, y + h, x + w - br, y + h);
  ctx.lineTo(x + bl, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - bl);
  ctx.lineTo(x, y + tl);
  ctx.quadraticCurveTo(x, y, x + tl, y);
  ctx.closePath();
}

function drawStar4(ctx, cx, cy, rOuter, rInner) {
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
}

function defineTorsoPath(ctx, topY, botY, lx, d, isFemale = false) {
  const h = botY - topY;
  const chestY = topY + h * 0.36;
  const waistY = topY + h * 0.76;
  // Trim cute anime SD proportions (slimmer tapered waist/shoulders for female, crisp agile silhouette for male)
  const shW = isFemale ? 6.0 : 6.55;
  const chW = isFemale ? 6.4 : 7.0;
  const waW = isFemale ? 5.55 : 6.15;
  const hiW = isFemale ? 6.45 : 6.55;

  const leftShoulderX = lx - shW + (d < 0 ? -0.3 : 0.18);
  const rightShoulderX = lx + shW + (d > 0 ? 0.3 : -0.18);
  const leftChestX = lx * 0.65 - chW + (d < 0 ? -0.25 : 0.15);
  const rightChestX = lx * 0.65 + chW + (d > 0 ? 0.25 : -0.15);
  const leftWaistX = lx * 0.2 - waW;
  const rightWaistX = lx * 0.2 + waW;
  const leftHipX = -hiW;
  const rightHipX = hiW;

  ctx.beginPath();
  ctx.moveTo(lx - 2.9, topY);
  // Sloping anime neck -> shoulder -> chest -> trim waist -> hip
  ctx.quadraticCurveTo(lx, topY - 0.6, lx + 2.9, topY);
  ctx.bezierCurveTo(lx + shW * 0.82, topY + 0.45, rightShoulderX, topY + 1.5, rightChestX, chestY);
  ctx.bezierCurveTo(rightChestX + 0.15, topY + h * 0.58, rightWaistX, waistY, rightHipX, botY - 0.5);
  ctx.quadraticCurveTo(0, botY + 1.6, leftHipX, botY - 0.5);
  ctx.bezierCurveTo(leftWaistX, waistY, leftChestX - 0.15, topY + h * 0.58, leftChestX, chestY);
  ctx.bezierCurveTo(leftShoulderX, topY + 1.5, lx - shW * 0.82, topY + 0.45, lx - 2.9, topY);
  ctx.closePath();
}

// ============================================================================
// 2. Sculpted 2.5D Isometric Footwear (Sneakers / Boots / Studio Loafers)
// ============================================================================

export function drawColleagueShoe25D(ctx, x, y, tiltRad, flipX, isFront, pal, roleId, coat) {
  const p = pal || FALLBACK_PALETTE;
  const d = (flipX ?? 1) >= 0 ? 1 : -1;
  const isBoot =
    coat === "fire" ||
    coat === "spacesuit" ||
    roleId === "gardener" ||
    roleId === "mechanic" ||
    roleId === "wizard" ||
    roleId === "detective" ||
    roleId === "chef";
  const isLoafer =
    !isBoot &&
    (roleId === "doctor" ||
      roleId === "teacher" ||
      roleId === "artist" ||
      roleId === "barista" ||
      roleId === "pilot" ||
      roleId === "ninja" ||
      roleId === "baker" ||
      roleId === "musician");

  // Anchor: (x, y) is the ground/sole base contact point (y = 0 on floor), so sole bottom sits at local y = 0!
  ctx.save();
  ctx.translate(x, y - 1.65);
  if (tiltRad) ctx.rotate(tiltRad);
  ctx.lineJoin = "round";
  ctx.lineCap = "round";

  const toeX = d * 4.2;
  const heelX = -d * 3.1;
  const midX = d * 0.55;

  if (isBoot) {
    // Sculpted 2.5D work / turnout / lunar boot
    // 1) Lugged outsole
    ctx.fillStyle = p.shoeSole;
    ctx.beginPath();
    ctx.moveTo(heelX, 0.3);
    ctx.lineTo(toeX, 0.3);
    ctx.quadraticCurveTo(toeX + d * 0.4, 1.55, toeX - d * 0.5, 1.75);
    ctx.lineTo(heelX + d * 0.3, 1.75);
    ctx.quadraticCurveTo(heelX - d * 0.3, 1.5, heelX, 0.3);
    ctx.closePath();
    ctx.fill();

    // 2) Boot upper + ankle cuff
    ctx.fillStyle = p.shoeMain;
    ctx.beginPath();
    ctx.moveTo(heelX - d * 0.1, 0.4);
    ctx.lineTo(heelX + d * 0.1, -2.7);
    ctx.quadraticCurveTo(midX - d * 1.1, -3.2, midX + d * 0.8, -2.5);
    ctx.quadraticCurveTo(toeX - d * 0.8, -1.7, toeX + d * 0.2, -0.4);
    ctx.quadraticCurveTo(toeX + d * 0.3, 0.55, toeX - d * 0.2, 0.6);
    ctx.lineTo(heelX, 0.6);
    ctx.closePath();
    ctx.fill();

    // NW lit upper-left plane (always left-side regardless of flipX)
    ctx.fillStyle = p.shoeHi;
    ctx.beginPath();
    ctx.ellipse(-1.1, -1.1, 1.8, 0.9, -0.18, 0, Math.PI * 2);
    ctx.fill();

    // SE shaded lower-right heel/side
    ctx.fillStyle = p.shoeShade;
    ctx.beginPath();
    ctx.ellipse(1.5, -0.35, 1.6, 0.85, 0.15, 0, Math.PI * 2);
    ctx.fill();

    // Safety / welt collar trim stripe
    ctx.strokeStyle = p.shoeTrim;
    ctx.lineWidth = coat === "fire" ? 1.15 : 0.85;
    ctx.beginPath();
    if (coat === "fire" || coat === "spacesuit") {
      ctx.moveTo(heelX + d * 0.3, -1.6);
      ctx.lineTo(midX + d * 1.3, -1.4);
    } else {
      ctx.moveTo(heelX + d * 0.2, 0.45);
      ctx.lineTo(toeX - d * 0.3, 0.45);
    }
    ctx.stroke();

    // Crisp outer silhouette contour
    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 0.88;
    ctx.beginPath();
    ctx.moveTo(heelX - d * 0.1, 0.4);
    ctx.lineTo(heelX + d * 0.1, -2.7);
    ctx.quadraticCurveTo(midX - d * 1.1, -3.2, midX + d * 0.8, -2.5);
    ctx.quadraticCurveTo(toeX - d * 0.8, -1.7, toeX + d * 0.2, -0.4);
    ctx.quadraticCurveTo(toeX + d * 0.35, 1.55, toeX - d * 0.5, 1.75);
    ctx.lineTo(heelX + d * 0.3, 1.75);
    ctx.quadraticCurveTo(heelX - d * 0.35, 1.45, heelX - d * 0.1, 0.4);
    ctx.closePath();
    ctx.stroke();
  } else if (isLoafer) {
    // Sleek editorial studio loafer / Mary Jane / tabi dress shoe
    // 1) Contrast sole rim
    ctx.fillStyle = p.shoeSole;
    ctx.beginPath();
    ctx.moveTo(heelX + d * 0.1, 0.4);
    ctx.lineTo(toeX, 0.4);
    ctx.quadraticCurveTo(toeX + d * 0.25, 1.45, toeX - d * 0.5, 1.6);
    ctx.lineTo(heelX + d * 0.35, 1.6);
    ctx.quadraticCurveTo(heelX - d * 0.25, 1.35, heelX + d * 0.1, 0.4);
    ctx.closePath();
    ctx.fill();

    // 2) Sculpted leather upper
    ctx.fillStyle = p.shoeMain;
    ctx.beginPath();
    ctx.moveTo(heelX, 0.45);
    ctx.quadraticCurveTo(heelX - d * 0.2, -1.8, heelX + d * 1.4, -2.0);
    ctx.quadraticCurveTo(midX + d * 0.2, -1.3, midX + d * 1.6, -1.4);
    ctx.quadraticCurveTo(toeX - d * 0.3, -1.2, toeX + d * 0.15, -0.2);
    ctx.quadraticCurveTo(toeX + d * 0.25, 0.55, toeX - d * 0.3, 0.55);
    ctx.lineTo(heelX, 0.55);
    ctx.closePath();
    ctx.fill();

    // NW highlight on left vamp
    ctx.fillStyle = p.shoeHi;
    ctx.beginPath();
    ctx.ellipse(-1.0, -0.75, 1.65, 0.68, -0.15, 0, Math.PI * 2);
    ctx.fill();

    // SE shade on right counter
    ctx.fillStyle = p.shoeShade;
    ctx.beginPath();
    ctx.ellipse(1.5, -0.15, 1.45, 0.65, 0.12, 0, Math.PI * 2);
    ctx.fill();

    // Subtle brass/cream penny strap across instep (front view)
    if (isFront) {
      ctx.strokeStyle = p.shoeTrim;
      ctx.lineWidth = 0.85;
      ctx.beginPath();
      ctx.moveTo(midX + d * 0.3, -1.25);
      ctx.lineTo(midX + d * 1.1, -0.35);
      ctx.stroke();
    }

    // Crisp outer contour
    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 0.88;
    ctx.beginPath();
    ctx.moveTo(heelX, 0.45);
    ctx.quadraticCurveTo(heelX - d * 0.2, -1.8, heelX + d * 1.4, -2.0);
    ctx.quadraticCurveTo(midX + d * 0.2, -1.3, midX + d * 1.6, -1.4);
    ctx.quadraticCurveTo(toeX - d * 0.3, -1.2, toeX + d * 0.15, -0.2);
    ctx.quadraticCurveTo(toeX + d * 0.3, 1.45, toeX - d * 0.5, 1.6);
    ctx.lineTo(heelX + d * 0.35, 1.6);
    ctx.quadraticCurveTo(heelX - d * 0.3, 1.35, heelX, 0.45);
    ctx.closePath();
    ctx.stroke();
  } else {
    // Editorial modern studio sneaker (contrast cream vulcanized sole + toe cap + tongue + laces)
    // 1) Crisp cream outsole + midsole rim
    ctx.fillStyle = p.shoeSole;
    ctx.beginPath();
    ctx.moveTo(heelX, 0.25);
    ctx.lineTo(toeX + d * 0.2, 0.25);
    ctx.quadraticCurveTo(toeX + d * 0.4, 1.5, toeX - d * 0.5, 1.7);
    ctx.lineTo(heelX + d * 0.3, 1.7);
    ctx.quadraticCurveTo(heelX - d * 0.3, 1.45, heelX, 0.25);
    ctx.closePath();
    ctx.fill();

    // Subtle midsole tread line
    ctx.strokeStyle = SOLE_EDGE;
    ctx.lineWidth = 0.6;
    ctx.beginPath();
    ctx.moveTo(heelX + d * 0.35, 1.15);
    ctx.lineTo(toeX - d * 0.35, 1.15);
    ctx.stroke();

    // 2) Sneaker upper body + raised padded tongue
    ctx.fillStyle = p.shoeMain;
    ctx.beginPath();
    ctx.moveTo(heelX, 0.35);
    ctx.quadraticCurveTo(heelX - d * 0.2, -1.9, heelX + d * 1.2, -2.15);
    ctx.quadraticCurveTo(midX + d * 0.1, -2.55, midX + d * 1.2, -1.9);
    ctx.quadraticCurveTo(toeX - d * 0.6, -1.35, toeX + d * 0.2, -0.35);
    ctx.quadraticCurveTo(toeX + d * 0.3, 0.45, toeX - d * 0.2, 0.45);
    ctx.lineTo(heelX, 0.45);
    ctx.closePath();
    ctx.fill();

    // NW lit upper-left canvas facet
    ctx.fillStyle = p.shoeHi;
    ctx.beginPath();
    ctx.ellipse(-1.1, -0.9, 1.65, 0.78, -0.18, 0, Math.PI * 2);
    ctx.fill();

    // SE shaded right heel/quarter
    ctx.fillStyle = p.shoeShade;
    ctx.beginPath();
    ctx.ellipse(1.4, -0.2, 1.5, 0.72, 0.12, 0, Math.PI * 2);
    ctx.fill();

    // Sculpted contrast toe cap
    ctx.fillStyle = p.shoeSole;
    ctx.beginPath();
    ctx.moveTo(toeX - d * 1.55, 0.4);
    ctx.quadraticCurveTo(toeX - d * 1.15, -0.85, toeX + d * 0.15, -0.35);
    ctx.quadraticCurveTo(toeX + d * 0.3, 0.45, toeX - d * 0.25, 0.45);
    ctx.closePath();
    ctx.fill();

    // Crisp lace ticks on instep (front view) or heel pull tab (back view)
    ctx.strokeStyle = p.shoeTrim;
    ctx.lineWidth = 0.75;
    ctx.beginPath();
    if (isFront) {
      ctx.moveTo(midX + d * 0.25, -1.45);
      ctx.lineTo(midX + d * 0.95, -1.15);
      ctx.moveTo(midX + d * 0.75, -0.95);
      ctx.lineTo(midX + d * 1.4, -0.68);
    } else {
      ctx.moveTo(heelX + d * 0.4, -1.75);
      ctx.lineTo(heelX + d * 0.95, -1.75);
    }
    ctx.stroke();

    // Crisp architectural silhouette contour
    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 0.88;
    ctx.beginPath();
    ctx.moveTo(heelX, 0.35);
    ctx.quadraticCurveTo(heelX - d * 0.2, -1.9, heelX + d * 1.2, -2.15);
    ctx.quadraticCurveTo(midX + d * 0.1, -2.55, midX + d * 1.2, -1.9);
    ctx.quadraticCurveTo(toeX - d * 0.6, -1.35, toeX + d * 0.2, -0.35);
    ctx.quadraticCurveTo(toeX + d * 0.4, 1.5, toeX - d * 0.5, 1.7);
    ctx.lineTo(heelX + d * 0.3, 1.7);
    ctx.quadraticCurveTo(heelX - d * 0.3, 1.45, heelX, 0.35);
    ctx.closePath();
    ctx.stroke();
  }

  ctx.restore();
}

// ============================================================================
// 3. Lower Garment & Pelvis / Skirt / Shorts / Long Coat Hem Transition
// ============================================================================

export function drawColleagueLowerGarment25D(ctx, hipY, flipX, isFront, isSeated, stride, pal, legs, coat) {
  const p = pal || FALLBACK_PALETTE;
  const d = (flipX ?? 1) >= 0 ? 1 : -1;
  const hy = hipY ?? -15;
  const st = Number.isFinite(stride) ? stride : 0;
  const seatShift = isSeated ? d * 1.65 : 0;
  const sway = isSeated ? 0 : st * 0.24;

  ctx.save();
  ctx.lineJoin = "round";
  ctx.lineCap = "round";

  // Case A: Full flowing wizard robe hem
  if (coat === "robe") {
    const hemY = isSeated ? hy + 6.0 : hy + 8.6;
    const topW = 7.0;
    const hemW = isSeated ? 9.6 : 10.4;
    const defineRobeHem = () => {
      ctx.beginPath();
      ctx.moveTo(-topW, hy - 1.4);
      ctx.lineTo(topW, hy - 1.4);
      ctx.quadraticCurveTo(topW + 1.8 + seatShift * 0.4, hy + 3.0, hemW + seatShift + sway, hemY - 0.8);
      ctx.quadraticCurveTo(seatShift + sway * 0.6, hemY + 2.2, -hemW + seatShift + sway, hemY - 0.8);
      ctx.quadraticCurveTo(-topW - 1.8 + seatShift * 0.4, hy + 3.0, -topW, hy - 1.4);
      ctx.closePath();
    };

    ctx.fillStyle = p.outfit;
    defineRobeHem();
    ctx.fill();

    // Clipped 3-tone NW->SE volume + gold hem trim
    ctx.save();
    defineRobeHem();
    ctx.clip();
    // Lit NW left fold
    ctx.fillStyle = p.outfitHi;
    ctx.fillRect(-13, hy - 2, 9.2 + seatShift * 0.3, hemY - hy + 5);
    // Shaded SE right drape
    ctx.fillStyle = p.outfitShade;
    ctx.fillRect(2.6 + seatShift * 0.3, hy - 2, 12, hemY - hy + 5);
    ctx.fillStyle = p.outfitDeep;
    ctx.fillRect(6.5 + seatShift * 0.3, hy - 2, 9, hemY - hy + 5);

    // Soft vertical robe drape creases
    ctx.strokeStyle = p.outfitDeep;
    ctx.lineWidth = 0.75;
    ctx.beginPath();
    ctx.moveTo(-2.8, hy);
    ctx.quadraticCurveTo(-3.6 + seatShift * 0.5, hy + 4.2, -4.4 + seatShift + sway * 0.8, hemY + 0.6);
    ctx.moveTo(2.4, hy);
    ctx.quadraticCurveTo(3.1 + seatShift * 0.5, hy + 4.2, 3.8 + seatShift + sway * 0.8, hemY + 0.6);
    ctx.stroke();

    // Ornate gold hem band
    ctx.strokeStyle = p.metal;
    ctx.lineWidth = 1.65;
    ctx.beginPath();
    ctx.moveTo(-hemW - 1 + seatShift + sway, hemY - 1.7);
    ctx.quadraticCurveTo(seatShift + sway * 0.6, hemY + 1.1, hemW + 1 + seatShift + sway, hemY - 1.7);
    ctx.stroke();
    ctx.strokeStyle = p.metalHi;
    ctx.lineWidth = 0.65;
    ctx.beginPath();
    ctx.moveTo(-hemW + 1 + seatShift + sway, hemY - 2.1);
    ctx.quadraticCurveTo(-2 + seatShift * 0.5, hemY - 0.4, 1.5 + seatShift * 0.5, hemY - 0.1);
    ctx.stroke();

    // Front vertical center stole continuation
    if (isFront) {
      const cxS = d * 1.45 + seatShift * 0.45;
      ctx.fillStyle = p.metal;
      ctx.fillRect(cxS - 1.05, hy - 1.5, 2.1, hemY - hy + 2.5);
    }
    ctx.restore();

    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 0.94;
    defineRobeHem();
    ctx.stroke();
    ctx.restore();
    return;
  }

  // Case B: Pleated A-line skirt (or skirt peeking under labcoat!)
  if (legs === "skirt") {
    const hemY = isSeated ? hy + 4.3 : hy + 5.7;
    const topW = 6.7;
    const hemW = isSeated ? 8.9 : 9.2;

    const defineSkirtPath = () => {
      ctx.beginPath();
      ctx.moveTo(-topW, hy - 1.6);
      ctx.lineTo(topW, hy - 1.6);
      ctx.quadraticCurveTo(topW + 1.4 + seatShift * 0.35, hy + 1.8, hemW + seatShift + sway, hemY - 0.5);
      ctx.quadraticCurveTo(seatShift + sway * 0.5, hemY + 1.6, -hemW + seatShift + sway, hemY - 0.5);
      ctx.quadraticCurveTo(-topW - 1.4 + seatShift * 0.35, hy + 1.8, -topW, hy - 1.6);
      ctx.closePath();
    };

    ctx.fillStyle = p.pants;
    defineSkirtPath();
    ctx.fill();

    // Clipped 3-tone NW->SE + crisp box pleats
    ctx.save();
    defineSkirtPath();
    ctx.clip();
    // Lit NW panel
    ctx.fillStyle = p.pantsHi;
    ctx.fillRect(-12, hy - 2, 8.6 + seatShift * 0.25, hemY - hy + 5);
    // Shaded SE right wrap
    ctx.fillStyle = p.pantsShade;
    ctx.fillRect(2.2 + seatShift * 0.25, hy - 2, 11, hemY - hy + 5);
    ctx.fillStyle = p.pantsDeep;
    ctx.fillRect(6.2 + seatShift * 0.25, hy - 2, 8, hemY - hy + 5);

    // Soft cast shadow under torso hem
    ctx.fillStyle = CAST_SHADOW_SOFT;
    ctx.fillRect(-12, hy - 1.6, 24, 1.9);

    // 3 converging tailored pleats with lit & shaded edges
    const pleatShift = d * 0.9 + seatShift * 0.3;
    ctx.strokeStyle = p.pantsDeep;
    ctx.lineWidth = 0.85;
    ctx.beginPath();
    ctx.moveTo(-3.5 + pleatShift * 0.3, hy - 0.6);
    ctx.lineTo(-4.8 + pleatShift + sway * 0.8, hemY + 1.2);
    ctx.moveTo(0.2 + pleatShift * 0.3, hy - 0.6);
    ctx.lineTo(0.2 + pleatShift + sway * 0.8, hemY + 1.4);
    ctx.moveTo(3.8 + pleatShift * 0.3, hy - 0.6);
    ctx.lineTo(5.1 + pleatShift + sway * 0.8, hemY + 1.2);
    ctx.stroke();

    ctx.strokeStyle = PLEAT_SHEEN;
    ctx.lineWidth = 0.65;
    ctx.beginPath();
    ctx.moveTo(-4.2 + pleatShift * 0.3, hy - 0.4);
    ctx.lineTo(-5.5 + pleatShift + sway * 0.8, hemY + 1.0);
    ctx.moveTo(-0.5 + pleatShift * 0.3, hy - 0.4);
    ctx.lineTo(-0.5 + pleatShift + sway * 0.8, hemY + 1.2);
    ctx.stroke();

    // Subtle hem stitch line
    ctx.strokeStyle = p.inkSoft;
    ctx.lineWidth = 0.6;
    ctx.beginPath();
    ctx.moveTo(-hemW + seatShift + sway, hemY - 1.35);
    ctx.quadraticCurveTo(seatShift + sway * 0.5, hemY + 0.55, hemW + seatShift + sway, hemY - 1.35);
    ctx.stroke();
    ctx.restore();

    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 0.94;
    defineSkirtPath();
    ctx.stroke();
  } else if (legs === "shorts") {
    // Case C: Sporty hemmed shorts with cleanly separated leg cuffs
    const cuffY = isSeated ? hy + 3.4 : hy + 4.4;
    const legSwingL = isSeated ? d * 1.4 : -st * 0.24;
    const legSwingR = isSeated ? d * 1.4 : st * 0.24;

    const defineShortsPath = () => {
      ctx.beginPath();
      ctx.moveTo(-6.6, hy - 1.8);
      ctx.lineTo(6.6, hy - 1.8);
      ctx.lineTo(7.4 + legSwingR * 0.55, cuffY);
      ctx.quadraticCurveTo(4.0 + legSwingR * 0.45, cuffY + 0.9, 1.0 + legSwingR * 0.2, cuffY);
      ctx.lineTo(0, hy + 1.4);
      ctx.lineTo(-1.0 + legSwingL * 0.2, cuffY);
      ctx.quadraticCurveTo(-4.0 + legSwingL * 0.45, cuffY + 0.9, -7.4 + legSwingL * 0.55, cuffY);
      ctx.closePath();
    };

    ctx.fillStyle = p.pants;
    defineShortsPath();
    ctx.fill();

    ctx.save();
    defineShortsPath();
    ctx.clip();
    // NW lit left short leg
    ctx.fillStyle = p.pantsHi;
    ctx.fillRect(-10, hy - 2, 7.5, cuffY - hy + 4);
    // SE shaded right short leg
    ctx.fillStyle = p.pantsShade;
    ctx.fillRect(2.0, hy - 2, 8.5, cuffY - hy + 4);
    // Athletic contrast side stripe on outer edge
    ctx.strokeStyle = p.inner;
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(d * 6.4, hy - 1.5);
    ctx.lineTo(d * 6.8 + (d > 0 ? legSwingR : legSwingL) * 0.45, cuffY + 0.3);
    ctx.stroke();
    ctx.restore();

    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 0.92;
    defineShortsPath();
    ctx.stroke();
  } else {
    // Case D: Tailored trousers pelvis/hip transition + belt buckle
    const botY = isSeated ? hy + 2.8 : hy + 3.4;
    const definePelvis = () => {
      ctx.beginPath();
      ctx.moveTo(-6.6, hy - 1.9);
      ctx.lineTo(6.6, hy - 1.9);
      ctx.quadraticCurveTo(7.3 + seatShift * 0.35, hy + 0.8, 6.2 + seatShift * 0.5, botY - 0.3);
      ctx.quadraticCurveTo(3.2 + seatShift * 0.3, botY + 0.9, 0.2 + seatShift * 0.2, botY - 0.4);
      ctx.quadraticCurveTo(-3.2 + seatShift * 0.3, botY + 0.9, -6.2 + seatShift * 0.5, botY - 0.3);
      ctx.quadraticCurveTo(-7.3 + seatShift * 0.35, hy + 0.8, -6.9, hy - 1.9);
      ctx.closePath();
    };

    ctx.fillStyle = p.pants;
    definePelvis();
    ctx.fill();

    ctx.save();
    definePelvis();
    ctx.clip();
    ctx.fillStyle = p.pantsHi;
    ctx.fillRect(-9.5, hy - 2.2, 6.8, botY - hy + 4);
    ctx.fillStyle = p.pantsShade;
    ctx.fillRect(2.2, hy - 2.2, 8.0, botY - hy + 4);
    // Subtle fly/seam crease
    ctx.strokeStyle = p.pantsDeep;
    ctx.lineWidth = 0.75;
    ctx.beginPath();
    ctx.moveTo(d * 1.1, hy - 0.6);
    ctx.lineTo(d * 0.9, botY - 0.2);
    ctx.stroke();

    // Tailored waistband belt when not covered by long coat/hoodie/apron
    if (
      coat !== "hoodie" &&
      coat !== "apron" &&
      coat !== "cafe" &&
      coat !== "overalls" &&
      coat !== "spacesuit"
    ) {
      ctx.fillStyle = p.ink;
      ctx.fillRect(-7.5, hy - 1.8, 15.0, 1.55);
      if (isFront) {
        const bx = d * 1.25;
        ctx.fillStyle = p.metal;
        ctx.fillRect(bx - 1.35, hy - 1.9, 2.7, 1.75);
        ctx.fillStyle = p.metalHi;
        ctx.fillRect(bx - 1.1, hy - 1.75, 1.1, 0.75);
      }
    }
    ctx.restore();

    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 0.92;
    definePelvis();
    ctx.stroke();
  }

  // Case E: Split long-coat tails draping cleanly over hips/legs for trench & labcoat
  if (coat === "trench" || coat === "labcoat") {
    const tailY = isSeated ? hy + 4.0 : hy + 5.6;
    const cxSplit = d * 1.45 + seatShift * 0.45;
    if (isFront) {
      // Left coat tail panel
      ctx.fillStyle = p.outfitHi;
      ctx.beginPath();
      ctx.moveTo(-7.1, hy - 1.6);
      ctx.lineTo(cxSplit - 1.1, hy - 1.6);
      ctx.lineTo(cxSplit - 1.8 + sway * 0.5, tailY);
      ctx.quadraticCurveTo(-4.8 + seatShift * 0.4 + sway * 0.7, tailY + 0.6, -8.0 + seatShift * 0.4 + sway * 0.8, tailY - 0.7);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 1.0;
      ctx.stroke();

      // Right coat tail panel (SE shaded)
      ctx.fillStyle = p.outfitShade;
      ctx.beginPath();
      ctx.moveTo(cxSplit + 1.1, hy - 1.6);
      ctx.lineTo(7.1, hy - 1.6);
      ctx.lineTo(8.0 + seatShift * 0.4 + sway * 0.8, tailY - 0.7);
      ctx.quadraticCurveTo(4.8 + seatShift * 0.4 + sway * 0.7, tailY + 0.6, cxSplit + 1.8 + sway * 0.5, tailY);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 1.0;
      ctx.stroke();
    } else {
      // Back full coat hem with center tailored vent slit
      const defineBackHem = () => {
        ctx.beginPath();
        ctx.moveTo(-7.1, hy - 1.6);
        ctx.lineTo(7.1, hy - 1.6);
        ctx.lineTo(7.9 + seatShift * 0.4 + sway * 0.8, tailY - 0.5);
        ctx.quadraticCurveTo(seatShift * 0.3 + sway * 0.4, tailY + 1.2, -7.9 + seatShift * 0.4 + sway * 0.8, tailY - 0.5);
        ctx.closePath();
      };
      ctx.fillStyle = p.outfit;
      defineBackHem();
      ctx.fill();
      ctx.save();
      defineBackHem();
      ctx.clip();
      ctx.fillStyle = p.outfitHi;
      ctx.fillRect(-10, hy - 2, 7.2, tailY - hy + 4);
      ctx.fillStyle = p.outfitShade;
      ctx.fillRect(2.4, hy - 2, 8.5, tailY - hy + 4);
      // Center vent line
      ctx.strokeStyle = p.outfitDeep;
      ctx.lineWidth = 0.85;
      ctx.beginPath();
      ctx.moveTo(0, hy + 0.6);
      ctx.lineTo(sway * 0.5, tailY + 0.8);
      ctx.stroke();
      ctx.restore();
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 1.02;
      defineBackHem();
      ctx.stroke();
    }
  }

  ctx.restore();
}

// ============================================================================
// 4. Sculpted 3/4 Torso & All 15 Bespoke Coats + Stethoscope + Crossbody Strap
// ============================================================================

export function drawColleagueTorsoOutfit25D(ctx, o) {
  const opts = o || {};
  const p = opts.pal || FALLBACK_PALETTE;
  const topY = (opts.torsoTopY ?? -30.5) - (opts.chestLift ?? 0);
  const botY = opts.hipY ?? -15.0;
  const h = Math.max(10.5, botY - topY);
  const lx = opts.leanX ?? 0;
  const d = (opts.flipX ?? 1) >= 0 ? 1 : -1;
  const isFront = opts.isFront !== false;
  const isFemale = opts.gender === "female";
  const coat = opts.coat || "hoodie";
  const roleId = opts.roleId || "coder";
  const torsoDetail = opts.torsoDetail || "";
  const heldProp = opts.heldProp || "";
  const activity = opts.activity || "";

  // 3/4 isometric centerline shift makes front/back torso read truly turned in space
  const cx = lx * 0.55 + d * 1.35;
  const neckCx = lx + d * 0.85;

  ctx.save();
  ctx.lineJoin = "round";
  ctx.lineCap = "round";

  // 1) Base sculpted anime SD torso fill + clipped NW->SE 3-tone directional cel shading
  ctx.fillStyle = p.outfit;
  defineTorsoPath(ctx, topY, botY, lx, d, isFemale);
  ctx.fill();

  ctx.save();
  defineTorsoPath(ctx, topY, botY, lx, d, isFemale);
  ctx.clip();

  // NW upper-left lit shoulder & chest plane
  ctx.fillStyle = p.outfitHi;
  ctx.beginPath();
  ctx.moveTo(lx - 9.5, topY - 1);
  ctx.lineTo(lx + 1.2, topY - 1);
  ctx.quadraticCurveTo(lx - 1.2, topY + h * 0.45, -3.2, botY + 3);
  ctx.lineTo(-10, botY + 3);
  ctx.closePath();
  ctx.fill();

  // SE lower-right core shadow wrap
  ctx.fillStyle = p.outfitShade;
  ctx.beginPath();
  ctx.moveTo(lx + 3.8, topY - 1);
  ctx.lineTo(lx + 10.5, topY - 1);
  ctx.lineTo(10.5, botY + 3);
  ctx.lineTo(1.6, botY + 3);
  ctx.quadraticCurveTo(lx + 3.4, topY + h * 0.55, lx + 3.8, topY - 1);
  ctx.closePath();
  ctx.fill();

  // Deep SE under-arm / side rim crease
  ctx.fillStyle = p.outfitDeep;
  ctx.beginPath();
  ctx.moveTo(lx + 6.3, topY + 2);
  ctx.lineTo(lx + 10.5, topY + 2);
  ctx.lineTo(10.5, botY + 3);
  ctx.lineTo(5.4, botY + 3);
  ctx.closePath();
  ctx.fill();

  // Subtle curved bottom hem shadow band
  ctx.fillStyle = CAST_SHADOW_SOFT;
  ctx.fillRect(-10, botY - 1.4, 20, 3.6);

  // 2) Bespoke Coat Craft (Front & Back for ALL 15 coats!)
  if (coat === "hoodie") {
    if (isFront) {
      // Ribbed bottom waist cuff
      ctx.fillStyle = p.outfitShade;
      ctx.fillRect(-9, botY - 2.3, 18, 4.0);
      ctx.strokeStyle = p.outfitDeep;
      ctx.lineWidth = 0.7;
      ctx.beginPath();
      ctx.moveTo(-8, botY - 2.2);
      ctx.quadraticCurveTo(0, botY - 0.8, 8, botY - 2.2);
      ctx.stroke();

      // Central trapezoid kangaroo pocket
      const pkY = botY - 6.8;
      ctx.fillStyle = p.outfitShade;
      ctx.beginPath();
      ctx.moveTo(cx - 3.6, pkY);
      ctx.lineTo(cx + 3.6, pkY);
      ctx.lineTo(cx + 4.9, botY - 2.3);
      ctx.lineTo(cx - 4.9, botY - 2.3);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = p.outfitDeep;
      ctx.lineWidth = 0.75;
      ctx.stroke();
      // Lit upper pocket rim
      ctx.strokeStyle = p.outfitHi;
      ctx.lineWidth = 0.65;
      ctx.beginPath();
      ctx.moveTo(cx - 3.3, pkY + 0.55);
      ctx.lineTo(cx + 1.2, pkY + 0.55);
      ctx.stroke();

      // Chunky folded hood collar rim around neck
      ctx.fillStyle = p.outfitShade;
      ctx.beginPath();
      ctx.ellipse(neckCx, topY + 1.6, 5.2, 2.5, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = p.outfitHi;
      ctx.beginPath();
      ctx.ellipse(neckCx - 0.8, topY + 1.2, 3.6, 1.5, -0.1, Math.PI * 0.9, Math.PI * 2.0);
      ctx.fill();
      ctx.strokeStyle = p.inkSoft;
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.arc(neckCx, topY + 1.5, 4.6, 0.1 * Math.PI, 0.9 * Math.PI);
      ctx.stroke();

      // Twin dangling hoodie drawstrings + aglet tips
      ctx.strokeStyle = p.inner;
      ctx.lineWidth = 0.95;
      ctx.beginPath();
      ctx.moveTo(neckCx - 1.5, topY + 2.8);
      ctx.quadraticCurveTo(neckCx - 1.8, topY + 5.8, cx - 1.3, topY + 8.0);
      ctx.moveTo(neckCx + 1.4, topY + 2.8);
      ctx.quadraticCurveTo(neckCx + 1.9, topY + 5.6, cx + 1.6, topY + 7.6);
      ctx.stroke();
      ctx.fillStyle = p.metal;
      ctx.fillRect(cx - 1.65, topY + 7.7, 0.8, 1.0);
      ctx.fillRect(cx + 1.25, topY + 7.3, 0.8, 1.0);
    } else {
      // Back view: ribbed cuff + slumped cozy draped hood across shoulders
      ctx.fillStyle = p.outfitShade;
      ctx.fillRect(-9, botY - 2.3, 18, 4.0);
      // Cast shadow directly under draped hood
      ctx.fillStyle = CAST_SHADOW_MED;
      ctx.beginPath();
      ctx.ellipse(lx, topY + 5.6, 5.8, 2.3, 0, 0, Math.PI * 2);
      ctx.fill();
      // Draped hood body
      ctx.fillStyle = p.outfit;
      ctx.beginPath();
      ctx.moveTo(lx - 5.4, topY + 0.5);
      ctx.quadraticCurveTo(lx - 6.2, topY + 4.8, lx - 2.2, topY + 5.8);
      ctx.quadraticCurveTo(lx, topY + 6.4, lx + 2.4, topY + 5.7);
      ctx.quadraticCurveTo(lx + 6.2, topY + 4.8, lx + 5.4, topY + 0.5);
      ctx.closePath();
      ctx.fill();
      // Lit NW crest on back hood
      ctx.fillStyle = p.outfitHi;
      ctx.beginPath();
      ctx.ellipse(lx - 2.2, topY + 2.6, 2.6, 1.5, -0.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = p.inkSoft;
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.moveTo(lx - 5.3, topY + 1.2);
      ctx.quadraticCurveTo(lx - 5.6, topY + 5.4, lx, topY + 6.1);
      ctx.quadraticCurveTo(lx + 5.6, topY + 5.4, lx + 5.3, topY + 1.2);
      ctx.stroke();
    }
  } else if (coat === "labcoat") {
    if (isFront) {
      // Crisp colored inner shirt panel
      ctx.fillStyle = p.inner;
      ctx.beginPath();
      ctx.moveTo(neckCx - 2.8, topY);
      ctx.lineTo(neckCx + 2.8, topY);
      ctx.lineTo(cx + 1.6, botY + 2);
      ctx.lineTo(cx - 1.6, botY + 2);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = p.innerShade;
      ctx.fillRect(cx + 0.3, topY, 2.5, h + 2);

      // Crisp notched left & right white coat lapels
      ctx.fillStyle = p.outfitHi;
      ctx.beginPath();
      ctx.moveTo(neckCx - 3.2, topY);
      ctx.lineTo(cx - 1.5, topY + 6.8);
      ctx.lineTo(cx - 4.8, topY + 4.2);
      ctx.lineTo(neckCx - 5.0, topY + 1.2);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = p.inkSoft;
      ctx.lineWidth = 0.7;
      ctx.stroke();

      ctx.fillStyle = p.outfit;
      ctx.beginPath();
      ctx.moveTo(neckCx + 3.2, topY);
      ctx.lineTo(cx + 1.5, topY + 6.8);
      ctx.lineTo(cx + 4.8, topY + 4.2);
      ctx.lineTo(neckCx + 5.0, topY + 1.2);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = p.inkSoft;
      ctx.lineWidth = 0.7;
      ctx.stroke();

      // Breast pocket + miniature pen with silver clip on off-center side
      const pkX = cx - d * 4.4;
      const pkY = topY + 6.2;
      ctx.fillStyle = p.outfitShade;
      ctx.fillRect(pkX - 1.6, pkY, 3.2, 3.0);
      ctx.strokeStyle = p.inkSoft;
      ctx.lineWidth = 0.65;
      ctx.strokeRect(pkX - 1.6, pkY, 3.2, 3.0);
      ctx.strokeStyle = p.accent;
      ctx.lineWidth = 1.05;
      ctx.beginPath();
      ctx.moveTo(pkX + 0.4, pkY - 1.4);
      ctx.lineTo(pkX + 0.4, pkY + 0.8);
      ctx.stroke();
      ctx.fillStyle = p.metalHi;
      ctx.fillRect(pkX + 0.2, pkY - 0.8, 0.7, 0.8);

      // Subtle button line below lapels
      ctx.fillStyle = p.inkSoft;
      ctx.beginPath();
      ctx.arc(cx + 2.2, topY + 9.0, 0.65, 0, Math.PI * 2);
      ctx.arc(cx + 2.2, topY + 12.2, 0.65, 0, Math.PI * 2);
      ctx.fill();
    } else {
      // Back labcoat martingale half-belt + center seam
      ctx.strokeStyle = p.outfitDeep;
      ctx.lineWidth = 0.75;
      ctx.beginPath();
      ctx.moveTo(lx, topY + 1.5);
      ctx.lineTo(0, botY + 1);
      ctx.stroke();
      ctx.fillStyle = p.outfitHi;
      ctx.fillRect(-4.6, botY - 5.4, 9.2, 2.0);
      ctx.strokeStyle = p.inkSoft;
      ctx.lineWidth = 0.65;
      ctx.strokeRect(-4.6, botY - 5.4, 9.2, 2.0);
      ctx.fillStyle = p.inkSoft;
      ctx.beginPath();
      ctx.arc(-3.2, botY - 4.4, 0.55, 0, Math.PI * 2);
      ctx.arc(3.2, botY - 4.4, 0.55, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (coat === "chef") {
    if (isFront) {
      // Crisp double-breasted overlapping diagonal flap
      ctx.fillStyle = p.outfitHi;
      ctx.beginPath();
      ctx.moveTo(neckCx - 3.6, topY + 1.5);
      ctx.lineTo(neckCx + 3.0, topY + 1.5);
      ctx.lineTo(cx + 2.4, botY + 2);
      ctx.lineTo(cx - 2.6, botY + 2);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = p.outfitDeep;
      ctx.lineWidth = 0.85;
      ctx.beginPath();
      ctx.moveTo(neckCx + 3.0, topY + 2.0);
      ctx.lineTo(cx + 2.4, botY + 1.5);
      ctx.stroke();

      // 2 parallel columns of 3 dark chef buttons
      ctx.fillStyle = p.ink;
      for (let i = 0; i < 3; i++) {
        const by = topY + 5.6 + i * 3.1;
        ctx.beginPath();
        ctx.arc(cx - 1.5, by, 0.68, 0, Math.PI * 2);
        ctx.arc(cx + 1.7, by, 0.68, 0, Math.PI * 2);
        ctx.fill();
      }

      // Knotted colored chef neckerchief at collar
      ctx.fillStyle = p.accent;
      ctx.beginPath();
      ctx.moveTo(neckCx - 4.2, topY + 0.5);
      ctx.quadraticCurveTo(neckCx, topY + 3.8, neckCx + 4.2, topY + 0.5);
      ctx.lineTo(neckCx + 3.6, topY + 2.4);
      ctx.quadraticCurveTo(neckCx, topY + 5.0, neckCx - 3.6, topY + 2.4);
      ctx.closePath();
      ctx.fill();
      // Fluttering knot tail
      ctx.fillStyle = p.accentShade;
      ctx.beginPath();
      ctx.moveTo(neckCx + d * 0.4, topY + 3.4);
      ctx.lineTo(neckCx + d * 2.5, topY + 6.0);
      ctx.lineTo(neckCx + d * 0.2, topY + 5.6);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = p.inkSoft;
      ctx.lineWidth = 0.65;
      ctx.stroke();
    } else {
      // Back neckerchief collar wrap + yoke seam
      ctx.fillStyle = p.accent;
      ctx.beginPath();
      ctx.moveTo(lx - 4.6, topY + 0.4);
      ctx.quadraticCurveTo(lx, topY + 2.9, lx + 4.6, topY + 0.4);
      ctx.lineTo(lx + 4.2, topY + 2.2);
      ctx.quadraticCurveTo(lx, topY + 4.3, lx - 4.2, topY + 2.2);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = p.outfitDeep;
      ctx.lineWidth = 0.7;
      ctx.beginPath();
      ctx.moveTo(lx - 6.8, topY + 4.6);
      ctx.lineTo(lx + 6.8, topY + 4.6);
      ctx.stroke();
    }
  } else if (coat === "cafe" || coat === "apron") {
    const isMaidStyle = roleId === "teacher" && coat === "apron";
    if (isFront) {
      // Crisp shirt collar peeking at top
      ctx.fillStyle = p.outfitHi;
      ctx.beginPath();
      ctx.moveTo(neckCx - 3.6, topY + 0.2);
      ctx.lineTo(neckCx - 0.5, topY + 3.2);
      ctx.lineTo(neckCx - 4.2, topY + 2.8);
      ctx.closePath();
      ctx.moveTo(neckCx + 3.6, topY + 0.2);
      ctx.lineTo(neckCx + 0.5, topY + 3.2);
      ctx.lineTo(neckCx + 4.2, topY + 2.8);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = p.inkSoft;
      ctx.lineWidth = 0.65;
      ctx.stroke();

      // Bib apron body with NW lit / SE shaded planes
      const bibY = topY + 4.3;
      const bibW = 10.4;
      const bibX = cx - bibW * 0.5;
      ctx.fillStyle = p.apron;
      roundedRectPath(ctx, bibX, bibY, bibW, botY - bibY + 2.2, 1.5, 1.5, 1.8, 1.8);
      ctx.fill();

      // NW lit left plane of apron
      ctx.fillStyle = p.apronHi;
      ctx.fillRect(bibX, bibY, 4.2, botY - bibY + 2.2);
      // SE shaded right plane of apron
      ctx.fillStyle = p.apronShade;
      ctx.fillRect(cx + 1.8, bibY, 3.6, botY - bibY + 2.2);

      // Dainty ruffled lace trim on maid/admin apron
      if (isMaidStyle) {
        ctx.fillStyle = "#fffdf8";
        for (let i = -2; i <= 2; i++) {
          ctx.beginPath();
          ctx.arc(cx + i * 2.1, bibY, 1.15, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // Twin shoulder straps rising to collar
      ctx.strokeStyle = p.apronShade;
      ctx.lineWidth = 1.65;
      ctx.beginPath();
      ctx.moveTo(cx - 3.7, bibY + 0.4);
      ctx.lineTo(neckCx - 3.5, topY + 0.4);
      ctx.moveTo(cx + 3.7, bibY + 0.4);
      ctx.lineTo(neckCx + 3.5, topY + 0.4);
      ctx.stroke();
      ctx.strokeStyle = p.apronHi;
      ctx.lineWidth = 0.7;
      ctx.beginPath();
      ctx.moveTo(cx - 4.0, bibY + 0.4);
      ctx.lineTo(neckCx - 3.8, topY + 0.5);
      ctx.stroke();

      // Waist tie band & front pouch pocket
      const waistY = botY - 5.2;
      ctx.strokeStyle = p.apronDeep;
      ctx.lineWidth = 0.95;
      ctx.beginPath();
      ctx.moveTo(-8.2, waistY);
      ctx.quadraticCurveTo(cx, waistY + 0.9, 8.2, waistY);
      ctx.stroke();

      ctx.fillStyle = p.apronShade;
      roundedRectPath(ctx, cx - 3.2, waistY + 1.2, 6.4, 3.8, 0.9, 0.9, 1.2, 1.2);
      ctx.fill();
      ctx.strokeStyle = p.apronDeep;
      ctx.lineWidth = 0.7;
      ctx.stroke();

      // Role micro-flavor on apron pocket!
      if (roleId === "artist") {
        // Tiny colorful paint dabs + brush tip peeking from pocket
        ctx.fillStyle = "#f5c542";
        ctx.beginPath(); ctx.arc(cx - 1.5, waistY + 2.9, 0.85, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = "#56b4e9";
        ctx.beginPath(); ctx.arc(cx + 0.8, waistY + 3.5, 0.75, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = "#8a5a38";
        ctx.lineWidth = 0.85;
        ctx.beginPath(); ctx.moveTo(cx + 1.8, waistY + 1.4); ctx.lineTo(cx + 2.4, waistY - 0.9); ctx.stroke();
      } else {
        // Crisp stitched pocket top rim highlight
        ctx.strokeStyle = p.apronHi;
        ctx.lineWidth = 0.65;
        ctx.beginPath();
        ctx.moveTo(cx - 2.7, waistY + 1.55);
        ctx.lineTo(cx + 1.6, waistY + 1.55);
        ctx.stroke();
      }

      // Apron outer contour
      ctx.strokeStyle = p.inkSoft;
      ctx.lineWidth = 0.75;
      roundedRectPath(ctx, bibX, bibY, bibW, botY - bibY + 2.2, 1.5, 1.5, 1.8, 1.8);
      ctx.stroke();
    } else {
      // Back view: crossed apron shoulder straps + waist tie band + sculpted 2-loop bow!
      const waistY = botY - 5.0;
      ctx.strokeStyle = p.apron;
      ctx.lineWidth = 1.65;
      ctx.beginPath();
      ctx.moveTo(lx - 3.6, topY + 0.6);
      ctx.lineTo(3.2, waistY);
      ctx.moveTo(lx + 3.6, topY + 0.6);
      ctx.lineTo(-3.2, waistY);
      ctx.stroke();

      // Waist tie wrap
      ctx.fillStyle = p.apron;
      ctx.fillRect(-8.5, waistY - 1.0, 17.0, 2.2);
      ctx.fillStyle = p.apronShade;
      ctx.fillRect(2.0, waistY - 1.0, 6.5, 2.2);

      // Sculpted back bow with twin loops & trailing tails
      const bowX = -d * 0.6;
      ctx.fillStyle = p.apronHi;
      ctx.beginPath();
      ctx.ellipse(bowX - 2.4, waistY + 0.1, 2.3, 1.45, -0.24, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = p.apronShade;
      ctx.beginPath();
      ctx.ellipse(bowX + 2.4, waistY + 0.1, 2.3, 1.45, 0.24, 0, Math.PI * 2);
      ctx.fill();
      // Trailing bow ribbons
      ctx.strokeStyle = p.apron;
      ctx.lineWidth = 1.35;
      ctx.beginPath();
      ctx.moveTo(bowX - 0.6, waistY + 0.8);
      ctx.lineTo(bowX - 2.0, waistY + 4.2);
      ctx.moveTo(bowX + 0.6, waistY + 0.8);
      ctx.lineTo(bowX + 2.1, waistY + 4.1);
      ctx.stroke();
      // Center knot
      ctx.fillStyle = p.apronDeep;
      ctx.beginPath();
      ctx.arc(bowX, waistY + 0.1, 1.15, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = p.inkSoft;
      ctx.lineWidth = 0.65;
      ctx.beginPath();
      ctx.ellipse(bowX - 2.4, waistY + 0.1, 2.3, 1.45, -0.24, 0, Math.PI * 2);
      ctx.ellipse(bowX + 2.4, waistY + 0.1, 2.3, 1.45, 0.24, 0, Math.PI * 2);
      ctx.stroke();
    }
  } else if (coat === "spacesuit") {
    // Quilted suit horizontal seams
    ctx.strokeStyle = p.outfitShade;
    ctx.lineWidth = 0.75;
    ctx.beginPath();
    ctx.moveTo(-7.8, topY + h * 0.46);
    ctx.quadraticCurveTo(0, topY + h * 0.52, 7.8, topY + h * 0.46);
    ctx.moveTo(-7.6, botY - 2.6);
    ctx.quadraticCurveTo(0, botY - 1.6, 7.6, botY - 2.6);
    ctx.stroke();

    // Accent mission shoulder/chest stripe
    ctx.fillStyle = p.accent;
    ctx.fillRect(-8.5, topY + 2.6, 17.0, 2.0);
    ctx.fillStyle = p.accentHi;
    ctx.fillRect(-8.5, topY + 2.6, 7.0, 2.0);

    // Metallic neck ring collar
    ctx.fillStyle = p.metal;
    ctx.beginPath();
    ctx.ellipse(neckCx, topY + 0.9, 5.1, 1.85, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = p.metalHi;
    ctx.lineWidth = 0.75;
    ctx.beginPath();
    ctx.arc(neckCx, topY + 0.9, 4.2, Math.PI * 1.05, Math.PI * 1.75);
    ctx.stroke();

    if (isFront) {
      // Chest life-support control module w/ cyan & amber status LEDs
      const modY = topY + 5.8;
      ctx.fillStyle = "#394354";
      roundedRectPath(ctx, cx - 3.3, modY, 6.6, 4.6, 1.0, 1.0, 1.0, 1.0);
      ctx.fill();
      ctx.strokeStyle = p.metalHi;
      ctx.lineWidth = 0.65;
      ctx.stroke();
      // Status indicator LEDs
      ctx.fillStyle = "#4cc9f0";
      ctx.fillRect(cx - 2.2, modY + 1.2, 1.6, 1.3);
      ctx.fillStyle = "#f5b841";
      ctx.fillRect(cx + 0.3, modY + 1.2, 1.8, 1.3);
      ctx.fillStyle = "#e2e8f0";
      ctx.fillRect(cx - 2.0, modY + 3.1, 4.0, 0.7);
    } else {
      // Compact PLSS backpack mounted on back
      const bpY = topY + 3.2;
      ctx.fillStyle = p.outfitHi;
      roundedRectPath(ctx, lx - 5.2, bpY, 10.4, 9.6, 1.8, 1.8, 1.6, 1.6);
      ctx.fill();
      ctx.fillStyle = p.outfitShade;
      ctx.fillRect(lx + 1.6, bpY, 3.6, 9.6);
      ctx.fillStyle = p.accent;
      ctx.fillRect(lx - 4.6, bpY + 1.6, 9.2, 1.6);
      ctx.fillStyle = p.metal;
      ctx.beginPath();
      ctx.arc(lx - 2.4, bpY + 6.0, 1.1, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = p.inkSoft;
      ctx.lineWidth = 0.85;
      roundedRectPath(ctx, lx - 5.2, bpY, 10.4, 9.6, 1.8, 1.8, 1.6, 1.6);
      ctx.stroke();
    }
  } else if (coat === "trench") {
    if (isFront) {
      // Inner shirt + neat detective tie
      ctx.fillStyle = "#f8f4ec";
      ctx.beginPath();
      ctx.moveTo(neckCx - 2.7, topY);
      ctx.lineTo(neckCx + 2.7, topY);
      ctx.lineTo(cx, topY + 6.4);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = p.inner;
      ctx.beginPath();
      ctx.moveTo(neckCx - 0.8, topY + 0.8);
      ctx.lineTo(neckCx + 0.8, topY + 0.8);
      ctx.lineTo(cx + 0.5, topY + 5.6);
      ctx.lineTo(cx, topY + 6.5);
      ctx.lineTo(cx - 0.5, topY + 5.6);
      ctx.closePath();
      ctx.fill();

      // Wide notched storm lapels
      ctx.fillStyle = p.outfitHi;
      ctx.beginPath();
      ctx.moveTo(neckCx - 3.0, topY + 0.2);
      ctx.lineTo(cx - 0.6, topY + 6.6);
      ctx.lineTo(cx - 5.2, topY + 4.6);
      ctx.lineTo(neckCx - 4.8, topY + 1.5);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = p.outfitDeep;
      ctx.lineWidth = 0.7;
      ctx.stroke();

      ctx.fillStyle = p.outfitShade;
      ctx.beginPath();
      ctx.moveTo(neckCx + 3.0, topY + 0.2);
      ctx.lineTo(cx + 0.6, topY + 6.6);
      ctx.lineTo(cx + 5.2, topY + 4.6);
      ctx.lineTo(neckCx + 4.8, topY + 1.5);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = p.outfitDeep;
      ctx.lineWidth = 0.7;
      ctx.stroke();

      // Double-breasted placket buttons
      ctx.fillStyle = "#3f3126";
      ctx.beginPath();
      ctx.arc(cx - 1.6, topY + 8.1, 0.72, 0, Math.PI * 2);
      ctx.arc(cx + 1.8, topY + 8.1, 0.72, 0, Math.PI * 2);
      ctx.fill();

      // Cinched waist belt + brass buckle
      const beltY = botY - 4.6;
      ctx.fillStyle = p.outfitDeep;
      ctx.fillRect(-8.5, beltY, 17.0, 2.2);
      ctx.fillStyle = p.metal;
      roundedRectPath(ctx, cx - 1.6, beltY - 0.25, 3.2, 2.7, 0.5, 0.5, 0.5, 0.5);
      ctx.fill();
      ctx.fillStyle = p.outfitDeep;
      ctx.fillRect(cx - 0.7, beltY + 0.45, 1.4, 1.3);
      ctx.fillStyle = p.metalHi;
      ctx.fillRect(cx - 1.4, beltY - 0.1, 1.1, 0.7);
    } else {
      // Back rain-shield storm flap yoke + cinched belt
      ctx.fillStyle = p.outfitHi;
      ctx.beginPath();
      ctx.moveTo(lx - 7.5, topY + 1.0);
      ctx.lineTo(lx + 7.5, topY + 1.0);
      ctx.lineTo(lx + 6.6, topY + 6.2);
      ctx.quadraticCurveTo(lx, topY + 7.5, lx - 6.6, topY + 6.2);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = p.outfitDeep;
      ctx.lineWidth = 0.75;
      ctx.stroke();

      ctx.fillStyle = p.outfitDeep;
      ctx.fillRect(-8.5, botY - 4.6, 17.0, 2.1);
    }
  } else if (coat === "jacket") {
    // Ribbed bomber hem
    ctx.fillStyle = p.outfitDeep;
    ctx.fillRect(-8.5, botY - 2.2, 17.0, 3.8);

    if (isFront) {
      // Crisp inner tee visible down center open zipper
      ctx.fillStyle = p.inner;
      ctx.beginPath();
      ctx.moveTo(neckCx - 2.3, topY);
      ctx.lineTo(neckCx + 2.3, topY);
      ctx.lineTo(cx + 1.9, botY - 2.0);
      ctx.lineTo(cx - 1.9, botY - 2.0);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = p.innerShade;
      ctx.fillRect(cx + 0.5, topY, 1.7, h - 2);

      // Metallic open zipper edge rails
      ctx.strokeStyle = p.metalHi;
      ctx.lineWidth = 0.75;
      ctx.beginPath();
      ctx.moveTo(neckCx - 2.4, topY + 1.2);
      ctx.lineTo(cx - 2.0, botY - 2.1);
      ctx.moveTo(neckCx + 2.4, topY + 1.2);
      ctx.lineTo(cx + 2.0, botY - 2.1);
      ctx.stroke();

      // Turned bomber/field collar folds
      ctx.fillStyle = p.outfitHi;
      ctx.beginPath();
      ctx.moveTo(neckCx - 2.6, topY + 0.2);
      ctx.lineTo(neckCx - 4.8, topY + 3.0);
      ctx.lineTo(neckCx - 2.3, topY + 3.6);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = p.outfitShade;
      ctx.beginPath();
      ctx.moveTo(neckCx + 2.6, topY + 0.2);
      ctx.lineTo(neckCx + 4.8, topY + 3.0);
      ctx.lineTo(neckCx + 2.3, topY + 3.6);
      ctx.closePath();
      ctx.fill();

      // Slanted welt pockets
      ctx.strokeStyle = p.outfitDeep;
      ctx.lineWidth = 0.85;
      ctx.beginPath();
      ctx.moveTo(cx - 5.6, botY - 5.0);
      ctx.lineTo(cx - 3.3, botY - 3.2);
      ctx.moveTo(cx + 5.6, botY - 5.0);
      ctx.lineTo(cx + 3.3, botY - 3.2);
      ctx.stroke();

      // Subtle camera neck strap for photographer!
      if (roleId === "photographer") {
        ctx.strokeStyle = "#35313a";
        ctx.lineWidth = 1.0;
        ctx.beginPath();
        ctx.moveTo(neckCx - 2.6, topY + 0.4);
        ctx.quadraticCurveTo(cx, topY + 8.6, neckCx + 2.6, topY + 0.4);
        ctx.stroke();
        // Compact retro camera silhouette hanging at chest
        ctx.fillStyle = "#2b2830";
        roundedRectPath(ctx, cx - 2.2, topY + 6.4, 4.4, 2.9, 0.6, 0.6, 0.6, 0.6);
        ctx.fill();
        ctx.fillStyle = p.metalHi;
        ctx.beginPath();
        ctx.arc(cx, topY + 7.85, 0.95, 0, Math.PI * 2);
        ctx.fill();
      }
    } else {
      // Back shoulder yoke seam & collar rib
      ctx.fillStyle = p.outfitDeep;
      ctx.fillRect(lx - 4.2, topY - 0.3, 8.4, 1.9);
      ctx.strokeStyle = p.outfitDeep;
      ctx.lineWidth = 0.75;
      ctx.beginPath();
      ctx.moveTo(lx - 6.8, topY + 4.2);
      ctx.quadraticCurveTo(lx, topY + 4.9, lx + 6.8, topY + 4.2);
      ctx.stroke();
    }
  } else if (coat === "fire") {
    // High storm collar
    ctx.fillStyle = p.outfitDeep;
    ctx.fillRect(lx - 4.6, topY - 0.4, 9.2, 2.4);

    // TWO bold yellow-lime + silver reflective horizontal turnout safety stripes!
    const s1 = topY + h * 0.48;
    const s2 = botY - 3.1;
    ctx.fillStyle = "#f4cf42";
    ctx.fillRect(-9.0, s1, 18.0, 2.35);
    ctx.fillRect(-9.0, s2, 18.0, 2.35);
    ctx.fillStyle = "#eef4fa";
    ctx.fillRect(-9.0, s1 + 0.7, 18.0, 0.95);
    ctx.fillRect(-9.0, s2 + 0.7, 18.0, 0.95);

    if (isFront) {
      // Vertical storm flap + gleaming metal clasps
      ctx.strokeStyle = p.outfitDeep;
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.moveTo(cx + 1.2, topY + 1.8);
      ctx.lineTo(cx + 1.2, botY + 1.5);
      ctx.stroke();

      ctx.fillStyle = p.metal;
      ctx.fillRect(cx - 1.3, topY + 4.0, 2.8, 1.25);
      ctx.fillRect(cx - 1.3, s1 + 0.55, 2.8, 1.25);
      ctx.fillStyle = p.metalHi;
      ctx.fillRect(cx - 1.1, topY + 4.15, 1.2, 0.6);
      ctx.fillRect(cx - 1.1, s1 + 0.7, 1.2, 0.6);
    } else {
      // Back reinforced shoulder yoke
      ctx.strokeStyle = p.outfitDeep;
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.moveTo(lx - 7.0, topY + 4.4);
      ctx.lineTo(lx + 7.0, topY + 4.4);
      ctx.stroke();
    }
  } else if (coat === "vest") {
    // Ribbed vest waist hem
    ctx.fillStyle = p.outfitShade;
    ctx.fillRect(-8.5, botY - 2.1, 17.0, 3.6);

    if (isFront) {
      // Crisp collared dress shirt V-opening
      ctx.fillStyle = p.inner;
      ctx.beginPath();
      ctx.moveTo(neckCx - 3.6, topY - 0.2);
      ctx.lineTo(neckCx + 3.6, topY - 0.2);
      ctx.lineTo(cx, topY + 6.4);
      ctx.closePath();
      ctx.fill();

      // Folded pointed shirt collar tips
      ctx.strokeStyle = p.inkSoft;
      ctx.lineWidth = 0.7;
      ctx.beginPath();
      ctx.moveTo(neckCx - 3.5, topY + 0.3);
      ctx.lineTo(neckCx - 0.6, topY + 2.9);
      ctx.lineTo(neckCx - 2.9, topY + 3.3);
      ctx.moveTo(neckCx + 3.5, topY + 0.3);
      ctx.lineTo(neckCx + 0.6, topY + 2.9);
      ctx.lineTo(neckCx + 2.9, topY + 3.3);
      ctx.stroke();

      // Ribbed V-neck trim edge
      ctx.strokeStyle = p.outfitDeep;
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.moveTo(neckCx - 3.7, topY + 0.1);
      ctx.lineTo(cx, topY + 6.5);
      ctx.lineTo(neckCx + 3.7, topY + 0.1);
      ctx.stroke();

      // Neat little ribbon tie / collar pin
      ctx.fillStyle = p.accentShade;
      ctx.beginPath();
      ctx.moveTo(neckCx - 0.8, topY + 2.3);
      ctx.lineTo(neckCx + 0.8, topY + 2.3);
      ctx.lineTo(cx + 0.6, topY + 5.6);
      ctx.lineTo(cx - 0.6, topY + 5.6);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = p.metalHi;
      ctx.beginPath();
      ctx.arc(cx - d * 3.8, topY + 6.8, 0.85, 0, Math.PI * 2);
      ctx.fill();
    } else {
      // Back shirt collar rim peeking above knit vest
      ctx.fillStyle = p.inner;
      ctx.beginPath();
      ctx.ellipse(lx, topY + 0.6, 4.1, 1.5, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = p.inkSoft;
      ctx.lineWidth = 0.65;
      ctx.stroke();
    }
  } else if (coat === "overalls") {
    if (isFront) {
      // Workshirt collar
      ctx.fillStyle = p.outfitHi;
      ctx.beginPath();
      ctx.moveTo(neckCx - 3.4, topY + 0.2);
      ctx.lineTo(neckCx, topY + 2.8);
      ctx.lineTo(neckCx + 3.4, topY + 0.2);
      ctx.strokeStyle = p.inkSoft;
      ctx.lineWidth = 0.7;
      ctx.stroke();

      // Bib overalls front panel
      const bibY = topY + 4.8;
      const bibX = cx - 5.0;
      ctx.fillStyle = p.apron;
      ctx.beginPath();
      ctx.moveTo(bibX, bibY);
      ctx.lineTo(bibX + 10.0, bibY);
      ctx.lineTo(8.5, botY - 4.2);
      ctx.lineTo(8.5, botY + 2.5);
      ctx.lineTo(-8.5, botY + 2.5);
      ctx.lineTo(-8.5, botY - 4.2);
      ctx.closePath();
      ctx.fill();

      // NW lit left / SE shaded right on overalls
      ctx.fillStyle = p.apronHi;
      ctx.fillRect(-8.5, bibY, 7.2, botY - bibY + 3);
      ctx.fillStyle = p.apronShade;
      ctx.fillRect(cx + 1.8, bibY, 7.0, botY - bibY + 3);

      // Dual wide straps
      ctx.fillStyle = p.apron;
      ctx.fillRect(cx - 4.5, topY, 2.0, 5.4);
      ctx.fillStyle = p.apronShade;
      ctx.fillRect(cx + 2.5, topY, 2.0, 5.4);

      // Gleaming brass overall clasp buttons
      ctx.fillStyle = p.metal;
      ctx.beginPath();
      ctx.arc(cx - 3.5, bibY + 0.9, 1.05, 0, Math.PI * 2);
      ctx.arc(cx + 3.5, bibY + 0.9, 1.05, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = p.metalHi;
      ctx.beginPath();
      ctx.arc(cx - 3.75, bibY + 0.65, 0.42, 0, Math.PI * 2);
      ctx.arc(cx + 3.25, bibY + 0.65, 0.42, 0, Math.PI * 2);
      ctx.fill();

      // Centered stitched bib chest pocket
      ctx.fillStyle = p.apronShade;
      roundedRectPath(ctx, cx - 2.6, bibY + 2.5, 5.2, 3.6, 0.7, 0.7, 1.2, 1.2);
      ctx.fill();
      ctx.strokeStyle = p.apronDeep;
      ctx.lineWidth = 0.7;
      ctx.stroke();

      // Role charm in bib pocket (gardener leaf sprig / mechanic wrench tip!)
      if (roleId === "gardener") {
        ctx.fillStyle = "#5aa854";
        ctx.beginPath();
        ctx.ellipse(cx + 1.1, bibY + 1.6, 1.2, 0.65, -0.5, 0, Math.PI * 2);
        ctx.fill();
      } else if (roleId === "mechanic") {
        ctx.strokeStyle = p.metalHi;
        ctx.lineWidth = 1.0;
        ctx.beginPath();
        ctx.moveTo(cx + 1.0, bibY + 2.5);
        ctx.lineTo(cx + 1.6, bibY + 0.7);
        ctx.stroke();
      }
    } else {
      // Back view: lower overall back + crossed Y straps + brass center rivet
      ctx.fillStyle = p.apron;
      ctx.fillRect(-8.5, botY - 5.2, 17.0, 7.2);
      ctx.fillStyle = p.apronShade;
      ctx.fillRect(2.2, botY - 5.2, 6.4, 7.2);
      ctx.strokeStyle = p.apron;
      ctx.lineWidth = 2.0;
      ctx.beginPath();
      ctx.moveTo(lx - 3.8, topY + 0.4);
      ctx.lineTo(0, botY - 5.2);
      ctx.lineTo(lx + 3.8, topY + 0.4);
      ctx.stroke();
      ctx.fillStyle = p.metal;
      ctx.beginPath();
      ctx.arc(0, botY - 5.0, 1.0, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (coat === "robe") {
    // Decorative shoulder mantle capelet with gold border trim (visible front & back!)
    const mantleY = topY + 6.4;
    ctx.fillStyle = p.outfitShade;
    ctx.beginPath();
    ctx.moveTo(lx - 8.5, topY - 0.5);
    ctx.lineTo(lx + 8.5, topY - 0.5);
    ctx.lineTo(lx + 8.2, mantleY);
    ctx.quadraticCurveTo(isFront ? cx : lx, mantleY + 2.2, lx - 8.2, mantleY);
    ctx.closePath();
    ctx.fill();

    // Lit NW shoulder mantle edge
    ctx.fillStyle = p.outfitHi;
    ctx.beginPath();
    ctx.moveTo(lx - 8.5, topY - 0.5);
    ctx.lineTo(lx - 0.4, topY - 0.5);
    ctx.lineTo(lx - 1.2, mantleY + 1.0);
    ctx.lineTo(lx - 8.2, mantleY);
    ctx.closePath();
    ctx.fill();

    // Gold mantle border trim
    ctx.strokeStyle = p.metal;
    ctx.lineWidth = 1.15;
    ctx.beginPath();
    ctx.moveTo(lx - 8.2, mantleY - 0.2);
    ctx.quadraticCurveTo(isFront ? cx : lx, mantleY + 2.0, lx + 8.2, mantleY - 0.2);
    ctx.stroke();

    if (isFront) {
      // Gold vertical front stole band
      ctx.fillStyle = p.metal;
      ctx.fillRect(cx - 1.0, topY + 2.4, 2.0, h - 1.5);
      // Gleaming 4-point star clasp at throat
      ctx.fillStyle = p.metalHi;
      drawStar4(ctx, neckCx, topY + 2.6, 2.35, 0.85);
      ctx.fill();
      ctx.strokeStyle = p.inkSoft;
      ctx.lineWidth = 0.55;
      ctx.stroke();
    }
    // Knotted gold waist sash cord
    ctx.strokeStyle = p.metal;
    ctx.lineWidth = 1.35;
    ctx.beginPath();
    ctx.moveTo(-7.8, botY - 2.6);
    ctx.quadraticCurveTo(isFront ? cx : 0, botY - 1.4, 7.8, botY - 2.6);
    ctx.stroke();
  } else if (coat === "jersey") {
    // Contrasting side/shoulder athletic stripes
    ctx.fillStyle = p.inner;
    ctx.fillRect(-8.5, topY + 2.6, 1.9, h);
    ctx.fillRect(6.6, topY + 2.6, 1.9, h);

    if (isFront) {
      // Athletic V-neck ribbed collar trim
      ctx.fillStyle = p.skin;
      ctx.beginPath();
      ctx.moveTo(neckCx - 3.3, topY - 0.2);
      ctx.lineTo(neckCx + 3.3, topY - 0.2);
      ctx.lineTo(cx, topY + 4.0);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = p.inner;
      ctx.lineWidth = 1.35;
      ctx.beginPath();
      ctx.moveTo(neckCx - 3.4, topY + 0.1);
      ctx.lineTo(cx, topY + 4.1);
      ctx.lineTo(neckCx + 3.4, topY + 0.1);
      ctx.stroke();

      // Sleek chest band + emblem bars
      ctx.fillStyle = p.inner;
      ctx.fillRect(-6.8, topY + 6.4, 13.6, 1.7);
      ctx.fillStyle = p.accentHi;
      ctx.fillRect(cx - 2.2, topY + 9.2, 4.4, 1.3);
      ctx.fillRect(cx - 1.4, topY + 11.1, 2.8, 1.1);
    } else {
      // Back view: crisp collar trim + stylized athletic jersey number "7"
      ctx.strokeStyle = p.inner;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(lx - 3.6, topY + 0.8);
      ctx.quadraticCurveTo(lx, topY + 2.2, lx + 3.6, topY + 0.8);
      ctx.stroke();
      ctx.strokeStyle = p.inner;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(lx - 2.1, topY + 5.2);
      ctx.lineTo(lx + 2.2, topY + 5.2);
      ctx.lineTo(lx - 0.6, topY + 11.2);
      ctx.stroke();
    }
  } else if (coat === "pilot") {
    // Gold shoulder epaulettes (visible front AND back!)
    ctx.fillStyle = "#1c2434";
    ctx.fillRect(lx - 7.4, topY + 0.6, 3.6, 2.0);
    ctx.fillRect(lx + 3.8, topY + 0.6, 3.6, 2.0);
    ctx.strokeStyle = p.metalHi;
    ctx.lineWidth = 0.75;
    ctx.beginPath();
    ctx.moveTo(lx - 6.8, topY + 1.2); ctx.lineTo(lx - 4.4, topY + 1.2);
    ctx.moveTo(lx - 6.8, topY + 2.1); ctx.lineTo(lx - 4.4, topY + 2.1);
    ctx.moveTo(lx + 4.4, topY + 1.2); ctx.lineTo(lx + 6.8, topY + 1.2);
    ctx.moveTo(lx + 4.4, topY + 2.1); ctx.lineTo(lx + 6.8, topY + 2.1);
    ctx.stroke();

    if (isFront) {
      // Crisp white shirt + dark captain tie
      ctx.fillStyle = "#faf8f4";
      ctx.beginPath();
      ctx.moveTo(neckCx - 2.8, topY);
      ctx.lineTo(neckCx + 2.8, topY);
      ctx.lineTo(cx, topY + 6.5);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = "#222938";
      ctx.beginPath();
      ctx.moveTo(neckCx - 0.75, topY + 0.7);
      ctx.lineTo(neckCx + 0.75, topY + 0.7);
      ctx.lineTo(cx + 0.55, topY + 5.5);
      ctx.lineTo(cx, topY + 6.4);
      ctx.lineTo(cx - 0.55, topY + 5.5);
      ctx.closePath();
      ctx.fill();

      // Tailored navy blazer lapels
      ctx.strokeStyle = p.outfitHi;
      ctx.lineWidth = 0.85;
      ctx.beginPath();
      ctx.moveTo(neckCx - 3.2, topY + 0.5);
      ctx.lineTo(cx - 4.6, topY + 4.6);
      ctx.lineTo(cx - 0.6, topY + 6.8);
      ctx.stroke();
      ctx.strokeStyle = p.outfitDeep;
      ctx.beginPath();
      ctx.moveTo(neckCx + 3.2, topY + 0.5);
      ctx.lineTo(cx + 4.6, topY + 4.6);
      ctx.lineTo(cx + 0.6, topY + 6.8);
      ctx.stroke();

      // Gleaming gold aviation wing pin + twin brass buttons
      const wingX = cx - d * 3.6;
      ctx.fillStyle = p.metalHi;
      ctx.beginPath();
      ctx.moveTo(wingX - 1.9, topY + 6.4);
      ctx.lineTo(wingX + 1.9, topY + 6.4);
      ctx.lineTo(wingX + 1.1, topY + 7.3);
      ctx.lineTo(wingX - 1.1, topY + 7.3);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = p.metal;
      ctx.beginPath();
      ctx.arc(cx - 1.5, topY + 9.4, 0.72, 0, Math.PI * 2);
      ctx.arc(cx + 1.7, topY + 9.4, 0.72, 0, Math.PI * 2);
      ctx.arc(cx - 1.5, topY + 12.4, 0.72, 0, Math.PI * 2);
      ctx.arc(cx + 1.7, topY + 12.4, 0.72, 0, Math.PI * 2);
      ctx.fill();
    } else {
      // Back blazer center seam
      ctx.strokeStyle = p.outfitDeep;
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.moveTo(lx, topY + 1.5);
      ctx.lineTo(0, botY + 1.2);
      ctx.stroke();
    }
  } else if (coat === "ninja") {
    if (isFront) {
      // Crossed kimono-style tactical shinobi wrap + bold accent lapel piping
      ctx.strokeStyle = p.accent;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(neckCx + 3.0, topY + 0.4);
      ctx.lineTo(cx - 3.6, botY - 4.0);
      ctx.stroke();
      ctx.strokeStyle = p.accentHi;
      ctx.lineWidth = 1.45;
      ctx.beginPath();
      ctx.moveTo(neckCx - 3.0, topY + 0.4);
      ctx.lineTo(cx + 4.0, botY - 4.0);
      ctx.stroke();

      // Cinched accent tactical obi sash belt + brushed steel buckle plate
      const obiY = botY - 4.6;
      ctx.fillStyle = p.accent;
      ctx.fillRect(-8.5, obiY, 17.0, 2.8);
      ctx.fillStyle = p.accentHi;
      ctx.fillRect(-8.5, obiY, 6.2, 2.8);
      ctx.fillStyle = p.accentShade;
      ctx.fillRect(2.6, obiY, 6.0, 2.8);
      ctx.fillStyle = p.metal;
      roundedRectPath(ctx, cx - 1.8, obiY + 0.3, 3.6, 2.1, 0.5, 0.5, 0.5, 0.5);
      ctx.fill();
      ctx.fillStyle = p.metalHi;
      ctx.fillRect(cx - 1.3, obiY + 0.55, 1.4, 0.6);
    } else {
      // Back view: subtle diagonal shoulder harness + knotted red obi sash with tails
      ctx.strokeStyle = p.outfitHi;
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.moveTo(lx - 4.4, topY + 1.0);
      ctx.lineTo(3.6, botY - 4.6);
      ctx.stroke();
      const obiY = botY - 4.6;
      ctx.fillStyle = p.accent;
      ctx.fillRect(-8.5, obiY, 17.0, 2.7);
      ctx.fillStyle = p.accentShade;
      ctx.fillRect(2.2, obiY, 6.5, 2.7);
      // Obi back knot + short tails
      ctx.fillStyle = p.accentHi;
      roundedRectPath(ctx, -1.6, obiY - 0.3, 3.2, 3.2, 0.8, 0.8, 0.8, 0.8);
      ctx.fill();
      ctx.strokeStyle = p.accent;
      ctx.lineWidth = 1.45;
      ctx.beginPath();
      ctx.moveTo(-0.7, obiY + 2.5); ctx.lineTo(-2.1, botY + 1.6);
      ctx.moveTo(0.8, obiY + 2.5); ctx.lineTo(2.2, botY + 1.4);
      ctx.stroke();
    }
  } else {
    // Graceful generic collared studio top fallback
    if (isFront) {
      ctx.fillStyle = p.inner;
      ctx.beginPath();
      ctx.moveTo(neckCx - 3.2, topY);
      ctx.lineTo(neckCx, topY + 3.4);
      ctx.lineTo(neckCx + 3.2, topY);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = p.outfitDeep;
      ctx.lineWidth = 0.8;
      ctx.stroke();
    }
  }

  // 3) Crossbody leather satchel strap (when carrying mailBag or carry_depart!)
  if (heldProp === "mailBag" || activity === "carry_depart") {
    const x0 = isFront ? lx - d * 4.8 : lx + d * 4.8;
    const x1 = isFront ? d * 6.8 : -d * 6.8;
    // Soft shadow under strap
    ctx.strokeStyle = CAST_SHADOW_MED;
    ctx.lineWidth = 2.6;
    ctx.beginPath();
    ctx.moveTo(x0, topY + 1.2);
    ctx.lineTo(x1, botY - 0.6);
    ctx.stroke();
    // Stitched cognac leather strap
    ctx.strokeStyle = "#8c5530";
    ctx.lineWidth = 2.1;
    ctx.beginPath();
    ctx.moveTo(x0, topY + 0.6);
    ctx.lineTo(x1, botY - 1.2);
    ctx.stroke();
    // NW lit leather edge
    ctx.strokeStyle = "#bb8050";
    ctx.lineWidth = 0.7;
    ctx.beginPath();
    ctx.moveTo(x0 - 0.5, topY + 0.4);
    ctx.lineTo(x1 - 0.5, botY - 1.4);
    ctx.stroke();
    // Tiny brass strap adjuster buckle
    const midSX = (x0 + x1) * 0.5;
    const midSY = (topY + botY) * 0.5 - 0.5;
    ctx.fillStyle = p.metalHi;
    ctx.beginPath();
    ctx.arc(midSX, midSY, 1.15, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = p.inkSoft;
    ctx.lineWidth = 0.6;
    ctx.stroke();
  }

  ctx.restore(); // end torso clip

  // 4) Crisp anime outer torso contour (matching gendered SD silhouette)
  ctx.strokeStyle = p.ink;
  ctx.lineWidth = 0.92;
  defineTorsoPath(ctx, topY, botY, lx, d, isFemale);
  ctx.stroke();

  // Cute anime collar bow / ribbon accent for female cafe / apron / vest roles
  if (isFront && isFemale && (coat === "apron" || coat === "cafe" || coat === "vest")) {
    const bowX = neckCx;
    const bowY = topY + 2.3;
    ctx.fillStyle = p.accent;
    ctx.beginPath();
    ctx.ellipse(bowX - 1.55, bowY, 1.55, 0.92, -0.25, 0, Math.PI * 2);
    ctx.ellipse(bowX + 1.55, bowY, 1.55, 0.92, 0.25, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = p.accentHi;
    ctx.beginPath();
    ctx.arc(bowX, bowY, 0.78, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 0.58;
    ctx.beginPath();
    ctx.ellipse(bowX - 1.55, bowY, 1.55, 0.92, -0.25, 0, Math.PI * 2);
    ctx.ellipse(bowX + 1.55, bowY, 1.55, 0.92, 0.25, 0, Math.PI * 2);
    ctx.stroke();
  }

  // 5) Draped Y-shaped Stethoscope (drawn OVER torso contour so chest piece sits cleanly!)
  if (torsoDetail === "stethoscope") {
    if (isFront) {
      // Soft tubing cast shadow
      ctx.strokeStyle = CAST_SHADOW_SOFT;
      ctx.lineWidth = 2.0;
      ctx.beginPath();
      ctx.moveTo(neckCx - 3.6, topY + 1.0);
      ctx.bezierCurveTo(neckCx - 4.4, topY + 5.8, cx - 1.8, topY + 8.6, cx + 0.4, topY + 8.6);
      ctx.bezierCurveTo(cx + 3.0, topY + 8.6, neckCx + 4.4, topY + 5.6, neckCx + 3.5, topY + 1.0);
      ctx.stroke();

      // Main charcoal-teal rubber stethoscope tubing
      ctx.strokeStyle = "#3c485a";
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(neckCx - 3.6, topY + 0.5);
      ctx.bezierCurveTo(neckCx - 4.4, topY + 5.3, cx - 1.8, topY + 8.1, cx + 0.4, topY + 8.1);
      ctx.bezierCurveTo(cx + 3.0, topY + 8.1, neckCx + 4.4, topY + 5.1, neckCx + 3.5, topY + 0.5);
      // Lower tail down to metallic chest diaphragm
      ctx.moveTo(cx + 0.4, topY + 8.1);
      ctx.quadraticCurveTo(cx + 1.2, topY + 10.6, cx + 2.4, topY + 11.4);
      ctx.stroke();

      // Metallic diaphragm disc with specular glint
      ctx.fillStyle = p.metal;
      ctx.beginPath();
      ctx.arc(cx + 2.6, topY + 11.7, 1.75, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = p.metalHi;
      ctx.beginPath();
      ctx.arc(cx + 2.2, topY + 11.3, 0.75, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 0.75;
      ctx.beginPath();
      ctx.arc(cx + 2.6, topY + 11.7, 1.75, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      // Back collar tubing curve
      ctx.strokeStyle = "#3c485a";
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(lx - 4.0, topY + 0.8);
      ctx.quadraticCurveTo(lx, topY + 2.8, lx + 4.0, topY + 0.8);
      ctx.stroke();
    }
  }

  ctx.restore();
}

// ============================================================================
// 5. Back Hair Layer (Drawn BEFORE neck/head/shoulders)
// ============================================================================

export function drawColleagueBackHair25D(ctx, headX, headY, isFront, flipX, sway, pal, hairStyle, hatKind) {
  const p = pal || FALLBACK_PALETTE;
  const hx = headX ?? 0;
  const hy = headY ?? -39.4;
  const d = (flipX ?? 1) >= 0 ? 1 : -1;
  const sw = Number.isFinite(sway) ? sway : 0;
  const hs = hairStyle || "short";
  const hat = hatKind || "";
  const hInk = p.hairInk || p.ink;

  ctx.save();
  ctx.lineJoin = "round";
  ctx.lineCap = "round";

  // Astronaut spherical rear helmet shell rim behind wider anime head
  if (hat === "astronaut") {
    ctx.fillStyle = HELMET_GLASS_BACK;
    ctx.beginPath();
    ctx.arc(hx, hy - 0.5, 12.4, 0, Math.PI * 2);
    ctx.fill();
  }

  if (!isFront) {
    // Back view: main back hair curtain & nape are drawn OVER torso/head in drawColleagueFrontHairAndHat25D!
    if (hs === "wavy" || hs === "long" || hs === "twintails") {
      ctx.fillStyle = p.hairDeep;
      ctx.beginPath();
      ctx.ellipse(hx - 9.6 + sw * 0.25, hy + 4.4, 2.3, 4.8, 0.14, 0, Math.PI * 2);
      ctx.ellipse(hx + 9.6 + sw * 0.25, hy + 4.4, 2.3, 4.8, -0.14, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
    return;
  }

  // Front view: voluminous Japanese anime behind-shoulder hair silhouettes with feathered ends & sway!
  if (hs === "wavy" || hs === "long") {
    const tailY = hy + 19.6;
    const defineWavyBack = () => {
      ctx.beginPath();
      ctx.moveTo(hx - 10.4, hy - 1.8);
      if (hs === "wavy") {
        // Lush anime princess waves flaring into feathered pointed tips
        ctx.bezierCurveTo(hx - 13.0, hy + 4.0, hx - 10.2 + sw * 0.55, hy + 9.6, hx - 12.0 + sw, hy + 15.2);
        ctx.quadraticCurveTo(hx - 10.6 + sw * 1.05, tailY + 0.6, hx - 7.4 + sw * 0.9, tailY - 0.6);
        ctx.quadraticCurveTo(hx - 4.4 + sw * 0.8, tailY + 1.4, hx - 1.8 + sw * 0.75, tailY - 1.2);
        ctx.quadraticCurveTo(hx + 0.2 + sw * 0.85, tailY + 1.8, hx + 2.4 + sw * 0.75, tailY - 1.2);
        ctx.quadraticCurveTo(hx + 5.0 + sw * 0.8, tailY + 1.4, hx + 7.4 + sw * 0.9, tailY - 0.6);
        ctx.quadraticCurveTo(hx + 10.6 + sw * 1.05, tailY + 0.6, hx + 12.0 + sw, hy + 15.2);
        ctx.bezierCurveTo(hx + 10.2 + sw * 0.55, hy + 9.6, hx + 13.0, hy + 4.0, hx + 10.4, hy - 1.8);
      } else {
        ctx.quadraticCurveTo(hx - 12.0 + sw * 0.5, hy + 8.4, hx - 10.8 + sw, tailY - 0.4);
        ctx.quadraticCurveTo(hx - 5.2 + sw * 0.8, tailY + 1.6, hx + sw * 0.8, tailY - 0.6);
        ctx.quadraticCurveTo(hx + 5.2 + sw * 0.8, tailY + 1.6, hx + 10.8 + sw, tailY - 0.4);
        ctx.quadraticCurveTo(hx + 12.0 + sw * 0.5, hy + 8.4, hx + 10.4, hy - 1.8);
      }
      ctx.closePath();
    };

    ctx.fillStyle = p.hairShade;
    defineWavyBack();
    ctx.fill();

    ctx.save();
    defineWavyBack();
    ctx.clip();
    ctx.fillStyle = p.hair;
    ctx.fillRect(hx - 14, hy - 2, 8.8, 24);
    ctx.fillStyle = p.hairHi;
    ctx.fillRect(hx - 14, hy - 1, 3.8, 17);
    ctx.fillStyle = p.hairDeep;
    ctx.fillRect(hx - 5.2, hy + 2.5, 11.2, 16);
    ctx.restore();

    ctx.strokeStyle = hInk;
    ctx.lineWidth = 0.95;
    defineWavyBack();
    ctx.stroke();
  } else if (hs === "bob") {
    // Silky anime inward-curled bob silhouette with cute flared tips
    const defineBobBack = () => {
      ctx.beginPath();
      ctx.moveTo(hx - 10.4, hy - 1.4);
      ctx.bezierCurveTo(hx - 12.4, hy + 3.8, hx - 11.6 + sw * 0.35, hy + 10.2, hx - 8.2 + sw * 0.4, hy + 12.0);
      ctx.quadraticCurveTo(hx + sw * 0.3, hy + 13.0, hx + 8.2 + sw * 0.4, hy + 12.0);
      ctx.bezierCurveTo(hx + 11.6 + sw * 0.35, hy + 10.2, hx + 12.4, hy + 3.8, hx + 10.4, hy - 1.4);
      ctx.closePath();
    };

    ctx.fillStyle = p.hairShade;
    defineBobBack();
    ctx.fill();
    ctx.save();
    defineBobBack();
    ctx.clip();
    ctx.fillStyle = p.hair;
    ctx.fillRect(hx - 13, hy - 2, 7.6, 16);
    ctx.fillStyle = p.hairDeep;
    ctx.fillRect(hx - 5.0, hy + 4.8, 10.6, 9);
    ctx.restore();
    ctx.strokeStyle = hInk;
    ctx.lineWidth = 0.95;
    defineBobBack();
    ctx.stroke();
  } else if (hs === "twintails") {
    // Iconic bouncy high-volume anime twin-tails with flared feathered tips & ribbon bows!
    const drawTail = (side) => {
      const tx = hx + side * 9.5;
      const ty = hy - 2.2;
      const tipX = hx + side * 14.2 + sw * 1.25;
      const tipY = hy + 16.4;

      const defineTail = () => {
        ctx.beginPath();
        ctx.moveTo(tx, ty);
        ctx.bezierCurveTo(tx + side * 5.8, ty + 2.4, tipX + side * 2.2, ty + 11.2, tipX, tipY);
        // Split feathered anime tail tip
        ctx.quadraticCurveTo(tipX - side * 2.4, tipY - 0.8, tipX - side * 3.0, tipY - 3.0);
        ctx.quadraticCurveTo(tipX - side * 4.4, tipY - 0.2, tipX - side * 5.2, tipY - 2.6);
        ctx.bezierCurveTo(tx - side * 0.4 + sw * 0.5, ty + 8.2, tx - side * 0.9, ty + 3.2, tx - side * 1.0, ty + 2.4);
        ctx.closePath();
      };

      ctx.fillStyle = side < 0 ? p.hair : p.hairShade;
      defineTail();
      ctx.fill();

      if (side < 0) {
        ctx.fillStyle = p.hairHi;
        ctx.beginPath();
        ctx.ellipse(tx - 2.9 + sw * 0.35, ty + 6.4, 1.5, 4.8, 0.26, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = p.hairSheen;
        ctx.beginPath();
        ctx.ellipse(tx - 3.0 + sw * 0.2, ty + 4.2, 0.85, 1.9, 0.3, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillStyle = p.hairDeep;
        ctx.beginPath();
        ctx.ellipse(tx + 1.4 + sw * 0.35, ty + 8.8, 1.4, 4.2, -0.22, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.strokeStyle = hInk;
      ctx.lineWidth = 0.94;
      defineTail();
      ctx.stroke();

      // Cute anime twin-loop ribbon tie
      ctx.fillStyle = p.accent;
      ctx.beginPath();
      ctx.ellipse(tx + side * 0.6, ty + 0.5, 2.3, 1.45, side * 0.42, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = p.accentHi;
      ctx.beginPath();
      ctx.arc(tx + side * 0.2, ty + 0.3, 0.8, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 0.7;
      ctx.beginPath();
      ctx.ellipse(tx + side * 0.6, ty + 0.5, 2.3, 1.45, side * 0.42, 0, Math.PI * 2);
      ctx.stroke();
    };
    drawTail(-1);
    drawTail(1);
  } else if (hs === "ponytail") {
    // Dynamic spirited anime side-swept high ponytail with feathered tail tip!
    const side = -d;
    const px = hx + side * 8.6;
    const py = hy - 3.6;
    const tipX = hx + side * 13.6 + sw * 1.3;
    const tipY = hy + 14.2;

    const definePony = () => {
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.bezierCurveTo(px + side * 6.2, py + 1.4, tipX + side * 2.2, py + 9.2, tipX, tipY);
      ctx.quadraticCurveTo(tipX - side * 2.6, tipY - 0.6, tipX - side * 3.4, tipY - 2.8);
      ctx.bezierCurveTo(px - side * 0.4 + sw * 0.5, py + 7.4, px - side * 1.0, py + 2.8, px - side * 1.2, py + 2.2);
      ctx.closePath();
    };

    ctx.fillStyle = side < 0 ? p.hair : p.hairShade;
    definePony();
    ctx.fill();

    if (side < 0) {
      ctx.fillStyle = p.hairHi;
      ctx.beginPath();
      ctx.ellipse(px - 3.0 + sw * 0.35, py + 5.2, 1.55, 4.4, 0.30, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = p.hairSheen;
      ctx.beginPath();
      ctx.ellipse(px - 3.1 + sw * 0.2, py + 3.4, 0.85, 1.6, 0.32, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.strokeStyle = hInk;
    ctx.lineWidth = 0.94;
    definePony();
    ctx.stroke();

    // Cute anime scrunchie ribbon
    ctx.fillStyle = p.accent;
    ctx.beginPath();
    ctx.ellipse(px + side * 0.6, py + 0.8, 2.25, 1.45, side * 0.45, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 0.7;
    ctx.stroke();
  } else if (hs === "bun") {
    const lowBun = hat === "barista" || hat === "beret" || hat === "detective" || hat === "courier" || hat === "pilot";
    const hideBun = hat === "astronaut" || hat === "hardhat" || hat === "fire";
    if (!hideBun) {
      const side = -d;
      const bx = hx + side * (lowBun ? 8.6 : 5.8);
      const by = hy + (lowBun ? -1.4 : -9.4);
      const r = lowBun ? 3.8 : 4.5;

      ctx.fillStyle = p.hair;
      ctx.beginPath();
      ctx.arc(bx, by, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = p.hairHi;
      ctx.beginPath();
      ctx.arc(bx - 1.2, by - 1.2, r * 0.54, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = p.hairShade;
      ctx.beginPath();
      ctx.arc(bx + 1.1, by + 1.1, r * 0.56, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = p.hairSheen;
      ctx.beginPath();
      ctx.ellipse(bx - 1.5, by - 1.8, 1.4, 0.72, -0.45, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = hInk;
      ctx.lineWidth = 0.92;
      ctx.beginPath();
      ctx.arc(bx, by, r, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = p.accent;
      ctx.lineWidth = 1.35;
      ctx.beginPath();
      ctx.arc(bx - side * 1.2, by + 1.1, r * 0.8, -0.5, 1.4);
      ctx.stroke();
    }
  } else if (hs === "fluffy") {
    ctx.fillStyle = p.hairShade;
    ctx.beginPath();
    ctx.arc(hx - 8.8, hy + 4.4, 3.8, 0, Math.PI * 2);
    ctx.arc(hx + 8.8, hy + 4.4, 3.8, 0, Math.PI * 2);
    ctx.arc(hx, hy + 6.6, 5.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = hInk;
    ctx.lineWidth = 0.92;
    ctx.beginPath();
    ctx.arc(hx - 8.8, hy + 4.4, 3.8, Math.PI * 0.45, Math.PI * 1.45);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(hx + 8.8, hy + 4.4, 3.8, -Math.PI * 0.45, Math.PI * 0.55);
    ctx.stroke();
  } else {
    // Subtle feathered nape tufts peeking behind jawline (authentic anime short-hair back locks!)
    ctx.fillStyle = p.hairDeep;
    ctx.beginPath();
    ctx.moveTo(hx - 8.0, hy + 3.2);
    ctx.lineTo(hx - 9.2, hy + 7.2);
    ctx.lineTo(hx - 5.2, hy + 6.6);
    ctx.quadraticCurveTo(hx, hy + 8.0, hx + 5.2, hy + 6.6);
    ctx.lineTo(hx + 9.2, hy + 7.2);
    ctx.lineTo(hx + 8.0, hy + 3.2);
    ctx.closePath();
    ctx.fill();
  }

  ctx.restore();
}

// ============================================================================
// 6. Japanese Anime Voluminous Crown Hair, Angel-Ring Sheen, Ahoge & All 19 Hats
// ============================================================================

/**
 * Iconic Japanese Anime "Angel Ring" (天使光环) segmented zigzag glossy highlight arching across the crown!
 */
function drawGlossyHairSheen(ctx, hx, hy, p) {
  ctx.fillStyle = p.hairSheen;
  // Left NW primary zigzag facet
  ctx.beginPath();
  ctx.moveTo(hx - 7.6, hy - 3.6);
  ctx.lineTo(hx - 5.2, hy - 6.6);
  ctx.lineTo(hx - 3.6, hy - 5.2);
  ctx.lineTo(hx - 1.4, hy - 7.6);
  ctx.lineTo(hx - 0.6, hy - 5.8);
  ctx.lineTo(hx - 3.2, hy - 3.8);
  ctx.lineTo(hx - 4.8, hy - 4.8);
  ctx.lineTo(hx - 6.6, hy - 2.6);
  ctx.closePath();
  ctx.fill();

  // Center-right secondary Angel-Ring gleam facet
  ctx.beginPath();
  ctx.moveTo(hx + 0.8, hy - 7.4);
  ctx.lineTo(hx + 3.2, hy - 6.8);
  ctx.lineTo(hx + 4.4, hy - 5.3);
  ctx.lineTo(hx + 6.4, hy - 4.8);
  ctx.lineTo(hx + 5.6, hy - 3.6);
  ctx.lineTo(hx + 3.4, hy - 4.4);
  ctx.lineTo(hx + 2.2, hy - 5.6);
  ctx.lineTo(hx + 0.4, hy - 5.9);
  ctx.closePath();
  ctx.fill();

  // Crisp luminous white micro-gleam on NW apex of Angel Ring
  ctx.fillStyle = RIM_WHITE_BRIGHT;
  ctx.beginPath();
  ctx.ellipse(hx - 4.4, hy - 5.6, 1.35, 0.52, -0.55, 0, Math.PI * 2);
  ctx.fill();
}

/**
 * Playful swaying Japanese Anime "Ahoge" (呆毛) cowlick on lively roles when no full crown hat covers the top.
 */
function drawAnimeAhoge(ctx, hx, hy, d, sw, p, hs, hat, roleId) {
  const fullHat =
    hat === "chef" ||
    hat === "wizard" ||
    hat === "beret" ||
    hat === "detective" ||
    hat === "astronaut" ||
    hat === "hardhat" ||
    hat === "fire" ||
    hat === "straw" ||
    hat === "barista" ||
    hat === "courier" ||
    hat === "postman" ||
    hat === "pilot";
  if (fullHat) return;

  const hasAhoge =
    hs === "spiky" ||
    hs === "fluffy" ||
    hs === "twintails" ||
    roleId === "coder" ||
    roleId === "artist" ||
    roleId === "scientist" ||
    roleId === "musician" ||
    roleId === "baker" ||
    roleId === "athlete";
  if (!hasAhoge) return;

  const hInk = p.hairInk || p.ink;
  const ax = hx - d * 0.6;
  const ay = hy - 10.6;
  const tipX = ax + d * 3.8 + sw * 0.65;
  const tipY = ay - 4.2 + Math.abs(sw) * 0.35;

  ctx.fillStyle = p.hairHi;
  ctx.beginPath();
  ctx.moveTo(ax - 1.1, ay + 0.6);
  ctx.bezierCurveTo(ax - 0.6, ay - 3.6, ax + d * 2.4 + sw * 0.4, ay - 5.2, tipX, tipY);
  ctx.bezierCurveTo(ax + d * 1.4 + sw * 0.3, ay - 3.0, ax + 0.9, ay - 1.4, ax + 1.0, ay + 0.5);
  ctx.closePath();
  ctx.fill();

  ctx.strokeStyle = hInk;
  ctx.lineWidth = 0.82;
  ctx.stroke();
}

function drawFrontHairCrown(ctx, hx, hy, d, sw, p, hs) {
  const hInk = p.hairInk || p.ink;

  // 1) Crisp translucent lavender-rose anime forehead cel shadow cast beneath pointed bangs (cleanly above eye line hy+1.85!)
  ctx.fillStyle = CAST_SHADOW_SOFT;
  ctx.beginPath();
  ctx.moveTo(hx - 9.4, hy - 1.2);
  ctx.lineTo(hx - 6.8, hy - 0.3);
  ctx.lineTo(hx - 4.0, hy - 2.0);
  ctx.lineTo(hx - 0.5 + d * 0.6, hy - 0.1);
  ctx.lineTo(hx + 2.6 + d * 0.5, hy - 2.0);
  ctx.lineTo(hx + 6.4, hy - 0.3);
  ctx.lineTo(hx + 9.4, hy - 1.2);
  ctx.lineTo(hx + 9.2, hy - 5.0);
  ctx.lineTo(hx - 9.2, hy - 5.0);
  ctx.closePath();
  ctx.fill();

  // 2) Voluminous Japanese Anime Crown + Feathered Pointed Bangs + Cheek-Framing Side-Locks (keeps eyes 100% crisp & uncrowded!)
  const defineCrownPath = () => {
    ctx.beginPath();
    if (hs === "spiky") {
      // Shonen anime protagonist dynamic swept spikes + feathered bangs clear of eyes/glasses!
      ctx.moveTo(hx - 10.2, hy + 4.4);
      ctx.lineTo(hx - 11.1, hy + 0.4);
      ctx.bezierCurveTo(hx - 12.2, hy - 3.8, hx - 9.8, hy - 8.0, hx - 8.2, hy - 9.2);
      ctx.lineTo(hx - 8.4 + sw * 0.25, hy - 12.6);
      ctx.lineTo(hx - 4.2, hy - 10.6);
      ctx.lineTo(hx - 1.6 + sw * 0.3, hy - 14.0);
      ctx.lineTo(hx + 1.8, hy - 10.8);
      ctx.lineTo(hx + 5.8 + sw * 0.3, hy - 13.0);
      ctx.lineTo(hx + 7.4, hy - 9.3);
      ctx.bezierCurveTo(hx + 11.4, hy - 6.2, hx + 12.0, hy - 2.2, hx + 11.1, hy + 0.4);
      ctx.lineTo(hx + 10.2, hy + 4.4);
      ctx.lineTo(hx + 8.6, hy + 2.4);
      ctx.lineTo(hx + 8.0, hy - 3.0);
      ctx.lineTo(hx + 5.2 + d * 0.3, hy - 1.6);
      ctx.lineTo(hx + 3.2 + d * 0.5, hy - 4.8);
      ctx.lineTo(hx + 0.3 + d * 0.7, hy - 0.6);
      ctx.lineTo(hx - 2.4 + d * 0.5, hy - 4.8);
      ctx.lineTo(hx - 5.4, hy - 1.6);
      ctx.lineTo(hx - 8.0, hy - 3.0);
      ctx.lineTo(hx - 8.6, hy + 2.4);
      ctx.closePath();
    } else if (hs === "fluffy") {
      ctx.moveTo(hx - 10.4, hy + 5.2);
      ctx.bezierCurveTo(hx - 12.6, hy + 0.2, hx - 12.2, hy - 7.6, hx - 7.2, hy - 9.8);
      ctx.quadraticCurveTo(hx - 4.0, hy - 13.0, hx - 0.2, hy - 11.4);
      ctx.quadraticCurveTo(hx + 4.2, hy - 13.2, hx + 7.2, hy - 9.8);
      ctx.bezierCurveTo(hx + 12.2, hy - 7.6, hx + 12.6, hy + 0.2, hx + 10.4, hy + 5.2);
      ctx.quadraticCurveTo(hx + 8.8, hy + 5.4, hx + 8.4, hy + 1.4);
      ctx.lineTo(hx + 7.4, hy - 2.6);
      ctx.quadraticCurveTo(hx + 5.2, hy - 1.2, hx + 3.4, hy - 4.0);
      ctx.quadraticCurveTo(hx + 0.6 + d * 0.6, hy - 0.6, hx - 1.8, hy - 4.1);
      ctx.quadraticCurveTo(hx - 4.8, hy - 1.3, hx - 7.4, hy - 2.6);
      ctx.lineTo(hx - 8.4, hy + 1.4);
      ctx.quadraticCurveTo(hx - 8.8, hy + 5.4, hx - 10.4, hy + 5.2);
      ctx.closePath();
    } else if (hs === "sidepart") {
      // Sleek anime ikemen / senpai asymmetric sweeping bangs cleanly arched over eyes!
      const partX = hx - d * 4.4;
      ctx.moveTo(hx - 10.1, hy + 4.2);
      ctx.bezierCurveTo(hx - 11.6, hy - 4.2, hx - 7.0, hy - 11.2, hx, hy - 11.2);
      ctx.bezierCurveTo(hx + 7.0, hy - 11.2, hx + 11.6, hy - 4.2, hx + 10.1, hy + 4.2);
      ctx.lineTo(hx + 8.6, hy + 2.2);
      if (d > 0) {
        ctx.lineTo(hx + 8.0, hy - 2.6);
        ctx.quadraticCurveTo(hx + 5.4, hy - 1.7, hx + 3.0, hy - 2.8);
        ctx.lineTo(hx + 0.6, hy - 0.5);
        ctx.quadraticCurveTo(hx - 1.4, hy - 2.8, partX, hy - 5.6);
        ctx.quadraticCurveTo(hx - 6.8, hy - 3.4, hx - 8.6, hy + 2.2);
      } else {
        ctx.quadraticCurveTo(hx + 6.8, hy - 3.4, partX, hy - 5.6);
        ctx.quadraticCurveTo(hx + 1.4, hy - 2.8, hx - 0.6, hy - 0.5);
        ctx.lineTo(hx - 3.0, hy - 2.8);
        ctx.quadraticCurveTo(hx - 5.4, hy - 1.7, hx - 8.0, hy - 2.6);
        ctx.lineTo(hx - 8.6, hy + 2.2);
      }
      ctx.closePath();
    } else if (hs === "bob") {
      ctx.moveTo(hx - 10.2, hy + 8.6);
      ctx.bezierCurveTo(hx - 12.2, hy + 0.8, hx - 11.4, hy - 7.2, hx - 6.4, hy - 10.6);
      ctx.quadraticCurveTo(hx, hy - 11.8, hx + 6.4, hy - 10.6);
      ctx.bezierCurveTo(hx + 11.4, hy - 7.2, hx + 12.2, hy + 0.8, hx + 10.2, hy + 8.6);
      ctx.quadraticCurveTo(hx + 8.4, hy + 8.4, hx + 8.2, hy + 3.2);
      ctx.lineTo(hx + 7.6, hy - 2.4);
      ctx.lineTo(hx + 5.2, hy - 1.5);
      ctx.lineTo(hx + 3.4, hy - 4.0);
      ctx.lineTo(hx + 0.8 + d * 0.5, hy - 0.6);
      ctx.lineTo(hx - 2.4, hy - 4.0);
      ctx.lineTo(hx - 5.2, hy - 1.5);
      ctx.lineTo(hx - 7.6, hy - 2.4);
      ctx.lineTo(hx - 8.2, hy + 3.2);
      ctx.quadraticCurveTo(hx - 8.4, hy + 8.4, hx - 10.2, hy + 8.6);
      ctx.closePath();
    } else if (hs === "wavy" || hs === "long") {
      const partX = hx + d * 0.8;
      ctx.moveTo(hx - 10.2, hy + 9.8);
      ctx.bezierCurveTo(hx - 12.2, hy + 1.4, hx - 11.4, hy - 7.4, hx - 6.4, hy - 10.7);
      ctx.quadraticCurveTo(hx, hy - 11.8, hx + 6.4, hy - 10.7);
      ctx.bezierCurveTo(hx + 11.4, hy - 7.4, hx + 12.2, hy + 1.4, hx + 10.2, hy + 9.8);
      ctx.quadraticCurveTo(hx + 8.5, hy + 8.8, hx + 8.3, hy + 3.4);
      ctx.quadraticCurveTo(hx + 7.6, hy - 2.2, hx + 5.0, hy - 1.8);
      ctx.lineTo(hx + 2.8 + d * 0.4, hy - 4.0);
      ctx.lineTo(partX, hy - 0.5);
      ctx.lineTo(hx - 2.4 + d * 0.4, hy - 4.0);
      ctx.lineTo(hx - 5.2, hy - 1.8);
      ctx.quadraticCurveTo(hx - 7.6, hy - 2.2, hx - 8.3, hy + 3.4);
      ctx.quadraticCurveTo(hx - 8.5, hy + 8.8, hx - 10.2, hy + 9.8);
      ctx.closePath();
    } else if (hs === "twintails") {
      // Classic anime idol airy feathered bangs cleanly arching over big sparkling eyes!
      ctx.moveTo(hx - 10.0, hy + 8.4);
      ctx.bezierCurveTo(hx - 11.8, hy + 0.6, hx - 11.2, hy - 7.2, hx - 6.2, hy - 10.6);
      ctx.quadraticCurveTo(hx, hy - 11.6, hx + 6.2, hy - 10.6);
      ctx.bezierCurveTo(hx + 11.2, hy - 7.2, hx + 11.8, hy + 0.6, hx + 10.0, hy + 8.4);
      ctx.quadraticCurveTo(hx + 8.4, hy + 7.6, hx + 8.2, hy + 2.6);
      ctx.lineTo(hx + 7.5, hy - 2.4);
      ctx.lineTo(hx + 5.2, hy - 1.5);
      ctx.lineTo(hx + 3.5, hy - 4.2);
      ctx.lineTo(hx + 1.2 + d * 0.4, hy - 0.5);
      ctx.lineTo(hx - 1.4, hy - 4.0);
      ctx.lineTo(hx - 3.6, hy - 1.4);
      ctx.lineTo(hx - 5.4, hy - 3.8);
      ctx.lineTo(hx - 7.5, hy - 2.4);
      ctx.lineTo(hx - 8.2, hy + 2.6);
      ctx.quadraticCurveTo(hx - 8.4, hy + 7.6, hx - 10.0, hy + 8.4);
      ctx.closePath();
    } else {
      // Crisp Japanese anime layered fringe cleanly framing above eyes (short / ponytail / bun)
      ctx.moveTo(hx - 10.0, hy + 5.6);
      ctx.bezierCurveTo(hx - 11.6, hy - 2.6, hx - 7.2, hy - 11.1, hx, hy - 11.1);
      ctx.bezierCurveTo(hx + 7.2, hy - 11.1, hx + 11.6, hy - 2.6, hx + 10.0, hy + 5.6);
      ctx.quadraticCurveTo(hx + 8.4, hy + 5.2, hx + 8.2, hy + 1.8);
      ctx.lineTo(hx + 7.6, hy - 2.5);
      ctx.lineTo(hx + 4.8, hy - 1.6);
      ctx.lineTo(hx + 2.8 + d * 0.4, hy - 4.3);
      ctx.lineTo(hx + 0.5 + d * 0.6, hy - 0.6);
      ctx.lineTo(hx - 2.6 + d * 0.4, hy - 4.3);
      ctx.lineTo(hx - 5.2, hy - 1.6);
      ctx.lineTo(hx - 7.6, hy - 2.5);
      ctx.lineTo(hx - 8.2, hy + 1.8);
      ctx.quadraticCurveTo(hx - 8.4, hy + 5.2, hx - 10.0, hy + 5.6);
      ctx.closePath();
    }
  };

  // Fill base crown
  ctx.fillStyle = p.hair;
  defineCrownPath();
  ctx.fill();

  // Clipped 3-tone anime cel shading + Angel-Ring specular sheen + lock creases
  ctx.save();
  defineCrownPath();
  ctx.clip();

  // NW upper-left lit crown mass
  ctx.fillStyle = p.hairHi;
  ctx.beginPath();
  ctx.ellipse(hx - 4.8, hy - 6.4, 7.0, 5.8, -0.28, 0, Math.PI * 2);
  ctx.fill();

  // SE right temple & lower lock cel shadow
  ctx.fillStyle = p.hairShade;
  ctx.beginPath();
  ctx.ellipse(hx + 7.8, hy - 1.8, 5.8, 8.6, 0.22, 0, Math.PI * 2);
  ctx.fill();

  // Soft translucent warm skin-tint blush peeking subtly through bang tips (classic anime airy hair!)
  ctx.fillStyle = p.skin;
  ctx.globalAlpha *= 0.16;
  ctx.fillRect(hx - 7.2, hy - 1.5, 14.4, 2.2);
  ctx.globalAlpha /= 0.16;

  // Iconic Anime "Angel Ring" Highlight!
  drawGlossyHairSheen(ctx, hx, hy, p);

  // Delicate curved anime hair-cluster crease ticks
  ctx.strokeStyle = p.hairDeep;
  ctx.lineWidth = 0.64;
  ctx.beginPath();
  if (hs === "sidepart") {
    const partX = hx - d * 4.4;
    ctx.moveTo(partX, hy - 10.0);
    ctx.quadraticCurveTo(partX + d * 1.4, hy - 7.4, partX, hy - 5.0);
  } else {
    ctx.moveTo(hx - 3.4, hy - 3.6);
    ctx.quadraticCurveTo(hx - 3.0, hy - 5.8, hx - 2.2, hy - 7.4);
    ctx.moveTo(hx + 2.8, hy - 3.6);
    ctx.quadraticCurveTo(hx + 2.6, hy - 5.6, hx + 1.8, hy - 7.2);
  }
  ctx.stroke();

  ctx.restore();

  // Silky colored hair lineart (色トレス!)
  ctx.strokeStyle = hInk;
  ctx.lineWidth = 0.90;
  defineCrownPath();
  ctx.stroke();
}

function drawBackHairCrown(ctx, hx, hy, d, sw, p, hs, hat) {
  const hInk = p.hairInk || p.ink;

  // 1) Long/medium back hair drapes falling OVER shoulders/back (feathered anime tips!)
  if (hs === "wavy" || hs === "long") {
    const tailY = hy + 19.2;
    const defineCurtain = () => {
      ctx.beginPath();
      ctx.moveTo(hx - 10.4, hy - 1.6);
      if (hs === "wavy") {
        ctx.bezierCurveTo(hx - 12.2, hy + 3.8, hx - 10.8 + sw * 0.45, hy + 9.2, hx - 9.0 + sw * 0.9, hy + 14.8);
        ctx.quadraticCurveTo(hx - 8.2 + sw * 1.05, hy + 17.6, hx - 6.2 + sw * 0.95, hy + 16.8);
        ctx.quadraticCurveTo(hx - 4.8 + sw * 0.85, hy + 15.8, hx - 4.0 + sw * 0.8, hy + 14.2);
        ctx.quadraticCurveTo(hx - 2.4 + sw * 0.9, tailY + 0.5, hx + 0.2 + sw * 1.05, tailY + 0.8);
        ctx.quadraticCurveTo(hx + 2.8 + sw * 0.95, tailY + 0.1, hx + 4.0 + sw * 0.85, hy + 14.4);
        ctx.quadraticCurveTo(hx + 5.2 + sw * 0.9, hy + 16.8, hx + 6.8 + sw * 1.0, hy + 16.4);
        ctx.quadraticCurveTo(hx + 8.4 + sw * 0.9, hy + 15.4, hx + 9.0 + sw * 0.8, hy + 13.8);
        ctx.bezierCurveTo(hx + 10.8 + sw * 0.45, hy + 8.8, hx + 12.2, hy + 3.8, hx + 10.4, hy - 1.6);
      } else {
        ctx.bezierCurveTo(hx - 11.6, hy + 5.6, hx - 10.4 + sw * 0.5, hy + 12.0, hx - 8.2 + sw * 0.95, hy + 16.8);
        ctx.quadraticCurveTo(hx - 3.8 + sw * 0.9, tailY - 0.2, hx + sw * 1.0, tailY + 0.6);
        ctx.quadraticCurveTo(hx + 3.8 + sw * 0.9, tailY - 0.2, hx + 8.2 + sw * 0.95, hy + 16.8);
        ctx.bezierCurveTo(hx + 10.4 + sw * 0.5, hy + 12.0, hx + 11.6, hy + 5.6, hx + 10.4, hy - 1.6);
      }
      ctx.bezierCurveTo(hx + 11.2, hy - 7.8, hx + 6.4, hy - 11.3, hx, hy - 11.3);
      ctx.bezierCurveTo(hx - 6.4, hy - 11.3, hx - 11.2, hy - 7.8, hx - 10.4, hy - 1.6);
      ctx.closePath();
    };

    ctx.fillStyle = p.hair;
    defineCurtain();
    ctx.fill();

    ctx.save();
    defineCurtain();
    ctx.clip();
    ctx.fillStyle = p.hairHi;
    ctx.beginPath();
    ctx.ellipse(hx - 4.8, hy - 4.8, 6.8, 7.8, -0.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(hx - 5.2 + sw * 0.5, hy + 8.2, 3.2, 6.8, 0.14, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = p.hairShade;
    ctx.beginPath();
    ctx.moveTo(hx + 2.4, hy - 12);
    ctx.lineTo(hx + 13, hy - 12);
    ctx.lineTo(hx + 13, tailY + 3);
    ctx.lineTo(hx + 1.6 + sw * 0.9, tailY + 3);
    ctx.quadraticCurveTo(hx + 3.6 + sw * 0.4, hy + 6.2, hx + 2.4, hy - 12);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = p.hairDeep;
    ctx.fillRect(hx + 6.4, hy - 3, 7.0, 23);
    drawGlossyHairSheen(ctx, hx, hy, p);

    ctx.strokeStyle = p.hairDeep;
    ctx.lineWidth = 0.62;
    ctx.beginPath();
    ctx.moveTo(hx - 4.2, hy + 2.0);
    ctx.bezierCurveTo(hx - 5.6 + sw * 0.3, hy + 6.8, hx - 3.6 + sw * 0.6, hy + 10.6, hx - 4.4 + sw * 0.85, hy + 15.0);
    ctx.moveTo(hx + 3.8, hy + 2.0);
    ctx.bezierCurveTo(hx + 5.2 + sw * 0.3, hy + 7.0, hx + 3.2 + sw * 0.6, hy + 10.8, hx + 4.2 + sw * 0.85, hy + 15.2);
    ctx.stroke();
    ctx.restore();

    ctx.strokeStyle = hInk;
    ctx.lineWidth = 0.92;
    defineCurtain();
    ctx.stroke();
    return;
  }

  if (hs === "bob") {
    const defineBobShell = () => {
      ctx.beginPath();
      ctx.moveTo(hx - 10.6, hy - 1.0);
      ctx.bezierCurveTo(hx - 12.2, hy + 4.6, hx - 11.2 + sw * 0.3, hy + 10.2, hx - 7.6 + sw * 0.4, hy + 11.8);
      ctx.quadraticCurveTo(hx + sw * 0.3, hy + 12.8, hx + 7.6 + sw * 0.4, hy + 11.8);
      ctx.bezierCurveTo(hx + 11.2 + sw * 0.3, hy + 10.2, hx + 12.2, hy + 4.6, hx + 10.6, hy - 1.0);
      ctx.bezierCurveTo(hx + 11.4, hy - 7.6, hx + 6.6, hy - 11.3, hx, hy - 11.3);
      ctx.bezierCurveTo(hx - 6.6, hy - 11.3, hx - 11.4, hy - 7.6, hx - 10.6, hy - 1.0);
      ctx.closePath();
    };
    ctx.fillStyle = p.hair;
    defineBobShell();
    ctx.fill();
    ctx.save();
    defineBobShell();
    ctx.clip();
    ctx.fillStyle = p.hairHi;
    ctx.beginPath();
    ctx.ellipse(hx - 4.8, hy - 5.2, 6.8, 7.2, -0.22, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = p.hairShade;
    ctx.fillRect(hx + 3.0, hy - 12, 11, 26);
    ctx.fillStyle = p.hairDeep;
    ctx.fillRect(hx - 12, hy + 9.0, 24, 4.8);
    drawGlossyHairSheen(ctx, hx, hy, p);
    ctx.restore();
    ctx.strokeStyle = hInk;
    ctx.lineWidth = 0.94;
    defineBobShell();
    ctx.stroke();
    return;
  }

  // Standard anime sculpted back crown with feathered nape locks & Angel-Ring highlight!
  const defineBackDome = () => {
    ctx.beginPath();
    if (hs === "spiky") {
      ctx.moveTo(hx - 9.4, hy + 1.0);
      ctx.quadraticCurveTo(hx - 11.6, hy - 4.2, hx - 8.2, hy - 9.0);
      ctx.lineTo(hx - 7.8 + sw * 0.25, hy - 12.4);
      ctx.lineTo(hx - 3.8, hy - 10.4);
      ctx.lineTo(hx - 1.2 + sw * 0.3, hy - 13.8);
      ctx.lineTo(hx + 2.0, hy - 10.6);
      ctx.lineTo(hx + 5.8 + sw * 0.3, hy - 12.6);
      ctx.lineTo(hx + 7.4, hy - 9.0);
      ctx.quadraticCurveTo(hx + 11.6, hy - 4.2, hx + 9.4, hy + 1.0);
      ctx.lineTo(hx + 7.0, hy + 7.0);
      ctx.lineTo(hx + 4.0, hy + 5.6);
      ctx.lineTo(hx + 2.0, hy + 7.8);
      ctx.lineTo(hx - 0.6, hy + 6.0);
      ctx.lineTo(hx - 3.4, hy + 7.8);
      ctx.lineTo(hx - 7.0, hy + 6.8);
      ctx.closePath();
    } else if (hs === "fluffy") {
      ctx.moveTo(hx - 9.8, hy + 2.0);
      ctx.bezierCurveTo(hx - 12.4, hy - 2.8, hx - 11.4, hy - 8.6, hx - 6.8, hy - 9.8);
      ctx.quadraticCurveTo(hx - 3.6, hy - 12.8, hx, hy - 11.4);
      ctx.quadraticCurveTo(hx + 4.0, hy - 12.8, hx + 7.0, hy - 9.8);
      ctx.bezierCurveTo(hx + 11.4, hy - 8.4, hx + 12.4, hy - 2.8, hx + 9.8, hy + 2.0);
      ctx.quadraticCurveTo(hx + 7.8, hy + 7.6, hx + 3.6, hy + 7.4);
      ctx.quadraticCurveTo(hx, hy + 8.8, hx - 3.6, hy + 7.4);
      ctx.quadraticCurveTo(hx - 7.8, hy + 7.6, hx - 9.8, hy + 2.0);
      ctx.closePath();
    } else {
      ctx.moveTo(hx - 9.2, hy + 0.8);
      ctx.bezierCurveTo(hx - 11.4, hy - 4.6, hx - 7.0, hy - 11.2, hx, hy - 11.2);
      ctx.bezierCurveTo(hx + 7.0, hy - 11.2, hx + 11.4, hy - 4.6, hx + 9.2, hy + 0.8);
      ctx.quadraticCurveTo(hx + 7.8, hy + 6.8, hx + 4.6, hy + 7.4);
      ctx.quadraticCurveTo(hx, hy + 6.0, hx - 4.6, hy + 7.4);
      ctx.quadraticCurveTo(hx - 7.8, hy + 6.8, hx - 9.2, hy + 0.8);
      ctx.closePath();
    }
  };

  ctx.fillStyle = p.hair;
  defineBackDome();
  ctx.fill();

  ctx.save();
  defineBackDome();
  ctx.clip();

  ctx.fillStyle = p.hairHi;
  ctx.beginPath();
  ctx.ellipse(hx - 4.8, hy - 5.6, 6.8, 6.4, -0.25, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = p.hairShade;
  ctx.beginPath();
  ctx.ellipse(hx + 6.6, hy + 0.8, 6.8, 9.4, 0.18, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = p.hairDeep;
  ctx.fillRect(hx - 11, hy + 5.6, 22, 4.2);

  drawGlossyHairSheen(ctx, hx, hy, p);

  ctx.strokeStyle = p.hairDeep;
  ctx.lineWidth = 0.72;
  ctx.beginPath();
  if (hs === "twintails") {
    ctx.moveTo(hx, hy - 10.4);
    ctx.lineTo(hx, hy + 7.0);
  } else {
    ctx.arc(hx + 0.4, hy - 5.0, 2.3, Math.PI * 0.2, Math.PI * 1.35);
  }
  ctx.stroke();

  ctx.restore();

  ctx.strokeStyle = hInk;
  ctx.lineWidth = 0.94;
  defineBackDome();
  ctx.stroke();

  if (hs === "ponytail") {
    const px = hx - d * 1.1;
    const py = hy + 0.4;
    const tipX = px + sw * 1.35;
    const tipY = hy + 15.6;

    ctx.beginPath();
    ctx.moveTo(px - 2.6, py + 0.4);
    ctx.bezierCurveTo(px - 6.0 + sw * 0.4, py + 5.8, tipX - 4.0, tipY - 2.8, tipX, tipY);
    ctx.bezierCurveTo(tipX + 4.2, tipY - 2.8, px + 6.0 + sw * 0.4, py + 5.8, px + 2.6, py + 0.4);
    ctx.closePath();
    ctx.fillStyle = p.hair;
    ctx.fill();

    ctx.fillStyle = p.hairHi;
    ctx.beginPath();
    ctx.ellipse(px - 2.0 + sw * 0.35, py + 5.8, 1.45, 4.6, 0.12, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = p.hairShade;
    ctx.beginPath();
    ctx.ellipse(px + 2.2 + sw * 0.35, py + 7.2, 1.55, 4.6, -0.1, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = hInk;
    ctx.lineWidth = 0.94;
    ctx.beginPath();
    ctx.moveTo(px - 2.6, py + 0.4);
    ctx.bezierCurveTo(px - 6.0 + sw * 0.4, py + 5.8, tipX - 4.0, tipY - 2.8, tipX, tipY);
    ctx.bezierCurveTo(tipX + 4.2, tipY - 2.8, px + 6.0 + sw * 0.4, py + 5.8, px + 2.6, py + 0.4);
    ctx.closePath();
    ctx.stroke();

    ctx.fillStyle = p.accent;
    ctx.beginPath();
    ctx.ellipse(px - 2.1, py + 0.1, 2.2, 1.35, -0.2, 0, Math.PI * 2);
    ctx.ellipse(px + 2.1, py + 0.1, 2.2, 1.35, 0.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = p.accentHi;
    ctx.beginPath();
    ctx.arc(px, py + 0.1, 1.35, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 0.7;
    ctx.beginPath();
    ctx.arc(px, py + 0.1, 1.35, 0, Math.PI * 2);
    ctx.stroke();
  } else if (hs === "twintails") {
    const drawBackTwin = (side) => {
      const tx = hx + side * 9.2;
      const ty = hy - 1.2;
      const tipX = hx + side * 13.4 + sw * 1.2;
      const tipY = hy + 16.0;

      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.bezierCurveTo(tx + side * 5.2, ty + 3.4, tipX + side * 1.8, ty + 11.2, tipX, tipY);
      ctx.bezierCurveTo(tipX - side * 3.8, ty + 13.8, tx - side * 1.0 + sw * 0.4, ty + 7.4, tx - side * 1.2, ty + 2.4);
      ctx.closePath();
      ctx.fillStyle = side < 0 ? p.hair : p.hairShade;
      ctx.fill();
      if (side < 0) {
        ctx.fillStyle = p.hairHi;
        ctx.beginPath();
        ctx.ellipse(tx - 2.4 + sw * 0.3, ty + 6.2, 1.4, 4.4, 0.22, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.strokeStyle = hInk;
      ctx.lineWidth = 0.94;
      ctx.stroke();

      ctx.fillStyle = p.accent;
      ctx.beginPath();
      ctx.ellipse(tx, ty + 0.4, 2.4, 1.4, side * 0.38, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 0.7;
      ctx.stroke();
    };
    drawBackTwin(-1);
    drawBackTwin(1);
  } else if (hs === "bun") {
    const lowBun = hat === "barista" || hat === "beret" || hat === "detective" || hat === "courier" || hat === "pilot";
    const hideBun = hat === "astronaut" || hat === "hardhat" || hat === "fire";
    if (!hideBun) {
      const bx = hx - d * 0.6;
      const by = lowBun ? hy + 1.8 : hy - 8.6;
      const r = lowBun ? 4.0 : 4.7;

      ctx.fillStyle = p.hair;
      ctx.beginPath();
      ctx.arc(bx, by, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = p.hairHi;
      ctx.beginPath();
      ctx.arc(bx - 1.3, by - 1.3, r * 0.54, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = p.hairShade;
      ctx.beginPath();
      ctx.arc(bx + 1.1, by + 1.2, r * 0.54, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = p.hairSheen;
      ctx.beginPath();
      ctx.ellipse(bx - 1.6, by - 2.0, 1.45, 0.75, -0.45, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = hInk;
      ctx.lineWidth = 0.90;
      ctx.beginPath();
      ctx.arc(bx, by, r, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = p.accent;
      ctx.lineWidth = 1.35;
      ctx.beginPath();
      ctx.arc(bx, by, r + 0.25, lowBun ? Math.PI * 1.15 : Math.PI * 0.15, lowBun ? Math.PI * 1.85 : Math.PI * 0.85);
      ctx.stroke();
      if (lowBun) {
        ctx.fillStyle = p.accentHi;
        ctx.beginPath();
        ctx.ellipse(bx - 1.6, by - r - 0.1, 1.6, 0.9, -0.25, 0, Math.PI * 2);
        ctx.ellipse(bx + 1.6, by - r - 0.1, 1.6, 0.9, 0.25, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
}

function drawHat25D(ctx, hx, hy, isFront, d, sw, p, hat) {
  // Soft brow cast shadow under brimmed/fitted hats
  if (
    hat !== "astronaut" &&
    hat !== "headphones" &&
    hat !== "bow" &&
    hat !== "nurse" &&
    hat !== "maid"
  ) {
    ctx.fillStyle = CAST_SHADOW_SOFT;
    ctx.beginPath();
    ctx.ellipse(hx, hy - 4.4, 9.2, 2.0, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  switch (hat) {
    case "chef": {
      // Sculpted tall pleated chef's toque (NO 3-circle snowmen!)
      const defineToque = () => {
        ctx.beginPath();
        ctx.moveTo(hx - 6.8, hy - 6.4);
        ctx.lineTo(hx - 7.1, hy - 10.2);
        ctx.bezierCurveTo(hx - 10.2, hy - 11.4, hx - 9.2, hy - 16.4, hx - 4.8, hy - 16.2);
        ctx.bezierCurveTo(hx - 3.6, hy - 19.2, hx + 3.6, hy - 19.2, hx + 4.8, hy - 16.2);
        ctx.bezierCurveTo(hx + 9.2, hy - 16.4, hx + 10.2, hy - 11.4, hx + 7.1, hy - 10.2);
        ctx.lineTo(hx + 6.8, hy - 6.4);
        ctx.quadraticCurveTo(hx, hy - 5.2, hx - 6.8, hy - 6.4);
        ctx.closePath();
      };
      ctx.fillStyle = "#faf7f1";
      defineToque();
      ctx.fill();

      ctx.save();
      defineToque();
      ctx.clip();
      // NW bright white puff highlight
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.ellipse(hx - 3.8, hy - 14.2, 5.2, 4.4, -0.2, 0, Math.PI * 2);
      ctx.fill();
      // SE warm alabaster shadow
      ctx.fillStyle = "#e2dbd0";
      ctx.fillRect(hx + 2.4, hy - 19.5, 8.5, 14.5);
      // Tailored lower headband strip
      ctx.fillStyle = "#ece6dc";
      ctx.fillRect(hx - 8, hy - 9.4, 16, 4.4);
      ctx.fillStyle = "#d8d0c3";
      ctx.fillRect(hx + 2.2, hy - 9.4, 6, 4.4);
      // Crisp toque vertical pleats
      ctx.strokeStyle = CHEF_PLEAT;
      ctx.lineWidth = 0.85;
      ctx.beginPath();
      ctx.moveTo(hx - 3.8, hy - 9.8); ctx.quadraticCurveTo(hx - 4.6, hy - 13.0, hx - 3.4, hy - 15.6);
      ctx.moveTo(hx, hy - 9.6); ctx.lineTo(hx, hy - 16.4);
      ctx.moveTo(hx + 3.8, hy - 9.8); ctx.quadraticCurveTo(hx + 4.6, hy - 13.0, hx + 3.4, hy - 15.6);
      ctx.moveTo(hx - 7.2, hy - 9.5); ctx.quadraticCurveTo(hx, hy - 8.5, hx + 7.2, hy - 9.5);
      ctx.stroke();
      ctx.restore();

      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 1.05;
      defineToque();
      ctx.stroke();
      break;
    }

    case "wizard": {
      // Sweeping tilted storybook wizard hat w/ curved drooping tip + gold band & buckle!
      const tilt = -0.07 * d;
      const tipX = hx - d * 2.2 + sw * 0.7;
      const tipY = hy - 23.0;

      // 1) Brim underside shadow + wide curved brim
      ctx.fillStyle = p.accentShade;
      ctx.beginPath();
      ctx.ellipse(hx, hy - 6.6, 13.4, 3.6, tilt, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = p.accent;
      ctx.beginPath();
      ctx.ellipse(hx - 0.5, hy - 7.1, 13.0, 3.2, tilt, 0, Math.PI * 2);
      ctx.fill();
      // Lit NW brim edge
      ctx.fillStyle = p.accentHi;
      ctx.beginPath();
      ctx.ellipse(hx - 5.2, hy - 7.4, 5.4, 1.5, tilt - 0.08, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 1.05;
      ctx.beginPath();
      ctx.ellipse(hx, hy - 6.8, 13.2, 3.4, tilt, 0, Math.PI * 2);
      ctx.stroke();

      // 2) Curved bent storybook spire
      const defineCone = () => {
        ctx.beginPath();
        ctx.moveTo(hx - 7.6, hy - 7.4);
        ctx.bezierCurveTo(hx - 6.8, hy - 14.0, hx - 3.6, hy - 18.8, tipX, tipY);
        ctx.bezierCurveTo(hx + 3.8, hy - 18.4, hx + 6.4, hy - 13.2, hx + 7.6, hy - 7.4);
        ctx.quadraticCurveTo(hx, hy - 5.8, hx - 7.6, hy - 7.4);
        ctx.closePath();
      };
      ctx.fillStyle = p.accent;
      defineCone();
      ctx.fill();

      ctx.save();
      defineCone();
      ctx.clip();
      ctx.fillStyle = p.accentHi;
      ctx.beginPath();
      ctx.moveTo(hx - 8, hy - 6);
      ctx.lineTo(tipX, tipY);
      ctx.lineTo(hx - 0.6, hy - 6);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = p.accentShade;
      ctx.beginPath();
      ctx.moveTo(hx + 2.0, hy - 6);
      ctx.lineTo(tipX + 1.0, tipY);
      ctx.lineTo(hx + 8.5, hy - 6);
      ctx.closePath();
      ctx.fill();
      // Gold hatband ribbon
      ctx.fillStyle = p.metal;
      ctx.fillRect(hx - 8.2, hy - 9.8, 16.4, 2.3);
      ctx.fillStyle = p.metalHi;
      ctx.fillRect(hx - 8.2, hy - 9.8, 6.2, 1.1);
      ctx.restore();

      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 1.05;
      defineCone();
      ctx.stroke();

      // Front square brass buckle / tiny back star
      if (isFront) {
        const bx = hx + d * 1.4;
        ctx.fillStyle = p.metalHi;
        roundedRectPath(ctx, bx - 1.6, hy - 10.1, 3.2, 2.8, 0.5, 0.5, 0.5, 0.5);
        ctx.fill();
        ctx.strokeStyle = p.ink;
        ctx.lineWidth = 0.7;
        ctx.stroke();
        ctx.fillStyle = p.accentShade;
        ctx.fillRect(bx - 0.65, hy - 9.25, 1.3, 1.15);
      } else {
        ctx.fillStyle = p.metalHi;
        drawStar4(ctx, hx, hy - 14.0, 1.9, 0.65);
        ctx.fill();
      }
      break;
    }

    case "beret": {
      // Sculpted Parisian felt beret tilted jauntily with pinched cushion + stem nub
      const bx = hx - d * 1.6;
      const by = hy - 8.6;
      const rot = -0.20 * d;

      // Snug brow headband rim
      ctx.fillStyle = p.accentShade;
      ctx.beginPath();
      ctx.ellipse(hx, hy - 6.6, 8.6, 2.2, rot * 0.5, 0, Math.PI * 2);
      ctx.fill();

      // Plump felt cushion
      ctx.save();
      ctx.translate(bx, by);
      ctx.rotate(rot);
      const defineBeret = () => {
        ctx.beginPath();
        ctx.moveTo(-10.2, 1.2);
        ctx.bezierCurveTo(-11.2, -3.2, -5.2, -5.2, 0.4, -4.8);
        ctx.bezierCurveTo(6.4, -4.4, 10.8, -1.8, 9.8, 1.8);
        ctx.quadraticCurveTo(0, 4.0, -10.2, 1.2);
        ctx.closePath();
      };
      ctx.fillStyle = p.accent;
      defineBeret();
      ctx.fill();

      ctx.save();
      defineBeret();
      ctx.clip();
      ctx.fillStyle = p.accentHi;
      ctx.beginPath();
      ctx.ellipse(-3.6, -2.0, 5.8, 2.6, -0.15, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = p.accentShade;
      ctx.beginPath();
      ctx.ellipse(4.8, 1.4, 5.4, 2.6, 0.1, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 1.05;
      defineBeret();
      ctx.stroke();

      // Pinched wool stem nub on top
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 1.35;
      ctx.beginPath();
      ctx.moveTo(-0.4, -4.5);
      ctx.quadraticCurveTo(-1.0, -6.4, -2.2, -6.8);
      ctx.stroke();
      ctx.restore();
      break;
    }

    case "detective": {
      // Classic pinched tweed fedora / trilby w/ dark grosgrain band
      // 1) Sculpted brim
      ctx.fillStyle = "#7a5e42";
      ctx.beginPath();
      ctx.ellipse(hx, hy - 6.3, 11.8, 3.1, 0.03 * d, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#a38462";
      ctx.beginPath();
      ctx.ellipse(hx - 0.4, hy - 6.7, 11.4, 2.8, 0.03 * d, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 1.05;
      ctx.beginPath();
      ctx.ellipse(hx, hy - 6.5, 11.6, 2.95, 0.03 * d, 0, Math.PI * 2);
      ctx.stroke();

      // 2) Pinched dented crown
      const defineCrown = () => {
        ctx.beginPath();
        ctx.moveTo(hx - 7.4, hy - 6.8);
        ctx.bezierCurveTo(hx - 7.6, hy - 12.2, hx - 4.4, hy - 14.4, hx - 1.6, hy - 13.8);
        ctx.quadraticCurveTo(hx, hy - 12.9, hx + 1.8, hy - 13.8);
        ctx.bezierCurveTo(hx + 4.8, hy - 14.4, hx + 7.6, hy - 12.2, hx + 7.4, hy - 6.8);
        ctx.quadraticCurveTo(hx, hy - 5.6, hx - 7.4, hy - 6.8);
        ctx.closePath();
      };
      ctx.fillStyle = "#a38462";
      defineCrown();
      ctx.fill();

      ctx.save();
      defineCrown();
      ctx.clip();
      ctx.fillStyle = "#c4a580";
      ctx.fillRect(hx - 8, hy - 15, 7.2, 9.5);
      ctx.fillStyle = "#7d6044";
      ctx.fillRect(hx + 2.4, hy - 15, 6.0, 9.5);
      // Dark espresso grosgrain ribbon
      ctx.fillStyle = "#3b2d24";
      ctx.fillRect(hx - 8, hy - 9.0, 16, 2.2);
      // Tiny subtle feather/accent tuck on left side
      ctx.fillStyle = p.accent;
      ctx.fillRect(hx - 5.4, hy - 10.6, 1.6, 2.0);
      ctx.restore();

      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 1.05;
      defineCrown();
      ctx.stroke();
      break;
    }

    case "astronaut": {
      // Space helmet: translucent glass dome (front) vs solid sculpted white-silver shell w/ comm ridge (back)!
      const cy = hy - 0.6;
      const r = 11.4;

      if (!isFront) {
        // Solid sculpted white-silver rear helmet shell (NO front visor band on back!)
        ctx.fillStyle = "#eef2f8";
        ctx.beginPath();
        ctx.arc(hx, cy, r, 0, Math.PI * 2);
        ctx.fill();

        ctx.save();
        ctx.beginPath();
        ctx.arc(hx, cy, r, 0, Math.PI * 2);
        ctx.clip();
        // NW bright sunlit ceramic crown
        ctx.fillStyle = "#ffffff";
        ctx.beginPath();
        ctx.ellipse(hx - 4.2, cy - 4.8, 6.2, 5.4, -0.25, 0, Math.PI * 2);
        ctx.fill();
        // SE shaded cool pearl-slate shell wrap
        ctx.fillStyle = "#ced7e5";
        ctx.beginPath();
        ctx.ellipse(hx + 6.6, cy + 2.8, 8.2, 10.6, 0.25, 0, Math.PI * 2);
        ctx.fill();
        // Deep lower-back rim curve
        ctx.fillStyle = "#b1bed2";
        ctx.fillRect(hx - 12, cy + 6.6, 24, 6.0);
        // Subtle mission accent stripe along crown centerline
        ctx.fillStyle = p.accent;
        ctx.fillRect(hx - 1.35, cy - 11.5, 2.7, 9.2);
        ctx.fillStyle = p.accentHi;
        ctx.fillRect(hx - 1.35, cy - 11.5, 1.1, 6.4);
        // Sleek rear structural shell seams & comm vent ridge
        ctx.strokeStyle = p.inkSoft;
        ctx.lineWidth = 0.72;
        ctx.beginPath();
        ctx.moveTo(hx - 9.8, cy + 2.6);
        ctx.quadraticCurveTo(hx, cy + 4.4, hx + 9.8, cy + 2.6);
        ctx.stroke();
        ctx.fillStyle = p.metal;
        roundedRectPath(ctx, hx - 2.6, cy + 1.2, 5.2, 2.2, 0.7, 0.7, 0.7, 0.7);
        ctx.fill();
        ctx.restore();

        // Twin ear comms pods
        ctx.fillStyle = p.accent;
        roundedRectPath(ctx, hx - 12.4, cy - 2.2, 2.2, 4.8, 0.9, 0.9, 0.9, 0.9);
        ctx.fill();
        ctx.strokeStyle = p.ink;
        ctx.lineWidth = 0.82;
        ctx.stroke();
        ctx.fillStyle = p.accentShade;
        roundedRectPath(ctx, hx + 10.2, cy - 2.2, 2.2, 4.8, 0.9, 0.9, 0.9, 0.9);
        ctx.fill();
        ctx.stroke();

        // Curved metallic neck seal ring
        ctx.fillStyle = p.metal;
        ctx.beginPath();
        ctx.ellipse(hx, hy + 8.6, 8.4, 2.0, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = p.ink;
        ctx.lineWidth = 0.88;
        ctx.stroke();

        // Clean outer shell contour
        ctx.strokeStyle = p.ink;
        ctx.lineWidth = 0.95;
        ctx.beginPath();
        ctx.arc(hx, cy, r, 0, Math.PI * 2);
        ctx.stroke();
        break;
      }

      // Front view: translucent cool sky glass dome (keeps face 100% legible inside!)
      ctx.fillStyle = HELMET_GLASS_FILL;
      ctx.beginPath();
      ctx.arc(hx, cy, r, 0, Math.PI * 2);
      ctx.fill();

      // Curved metallic bottom neck seal ring
      ctx.fillStyle = p.metal;
      ctx.beginPath();
      ctx.ellipse(hx, hy + 8.6, 8.5, 2.1, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 0.88;
      ctx.stroke();
      ctx.fillStyle = p.metalHi;
      ctx.fillRect(hx - 5.4, hy + 7.8, 4.0, 0.85);

      // Twin ear comms pods
      ctx.fillStyle = p.accent;
      roundedRectPath(ctx, hx - 12.5, cy - 2.3, 2.3, 5.0, 0.9, 0.9, 0.9, 0.9);
      ctx.fill();
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 0.82;
      ctx.stroke();
      ctx.fillStyle = p.accentShade;
      roundedRectPath(ctx, hx + 10.2, cy - 2.3, 2.3, 5.0, 0.9, 0.9, 0.9, 0.9);
      ctx.fill();
      ctx.stroke();

      // Crisp curved NW diagonal glass specular glare ribbon + sparkle dot!
      ctx.fillStyle = HELMET_GLARE_MAIN;
      ctx.beginPath();
      ctx.moveTo(hx - 8.2, cy - 3.6);
      ctx.quadraticCurveTo(hx - 6.6, cy - 8.8, hx - 1.2, cy - 9.4);
      ctx.quadraticCurveTo(hx - 1.6, cy - 7.3, hx - 6.2, cy - 2.4);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = HELMET_GLARE_SUB;
      ctx.beginPath();
      ctx.arc(hx - 8.4, cy - 0.6, 1.1, 0, Math.PI * 2);
      ctx.fill();

      // Crisp metallic/ink outer dome rim
      ctx.strokeStyle = "#bcc8da";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(hx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.arc(hx, cy, r + 0.55, 0, Math.PI * 2);
      ctx.stroke();
      break;
    }

    case "headphones": {
      // Cozy studio over-ear headphones w/ padded band & plump oval ear cups
      // Padded underside band
      ctx.strokeStyle = "#363c4a";
      ctx.lineWidth = 3.2;
      ctx.beginPath();
      ctx.arc(hx, hy - 0.8, 10.2, Math.PI * 1.04, Math.PI * 1.96);
      ctx.stroke();
      // Colored outer arch
      ctx.strokeStyle = p.accent;
      ctx.lineWidth = 2.0;
      ctx.beginPath();
      ctx.arc(hx, hy - 1.1, 10.5, Math.PI * 1.06, Math.PI * 1.94);
      ctx.stroke();
      // NW arch highlight
      ctx.strokeStyle = p.accentHi;
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.arc(hx, hy - 1.2, 10.8, Math.PI * 1.16, Math.PI * 1.56);
      ctx.stroke();
      // Thin architectural outer stroke
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 0.85;
      ctx.beginPath();
      ctx.arc(hx, hy - 1.1, 11.4, Math.PI * 1.06, Math.PI * 1.94);
      ctx.stroke();

      // Left & right over-ear cushions + colored shells
      const drawCup = (side) => {
        const ex = hx + side * 9.8;
        const ey = hy + 0.8;
        // Plush charcoal foam cushion
        ctx.fillStyle = "#323746";
        ctx.beginPath();
        ctx.ellipse(ex - side * 0.7, ey, 1.9, 4.1, 0, 0, Math.PI * 2);
        ctx.fill();
        // Outer metallic/colored housing
        ctx.fillStyle = side < 0 ? p.accent : p.accentShade;
        ctx.beginPath();
        ctx.ellipse(ex + side * 0.5, ey, 2.3, 4.2, 0, 0, Math.PI * 2);
        ctx.fill();
        if (side < 0) {
          ctx.fillStyle = p.accentHi;
          ctx.beginPath();
          ctx.ellipse(ex - 0.6, ey - 1.3, 0.95, 1.8, 0, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.strokeStyle = p.ink;
        ctx.lineWidth = 0.95;
        ctx.beginPath();
        ctx.ellipse(ex + side * 0.5, ey, 2.3, 4.2, 0, 0, Math.PI * 2);
        ctx.stroke();
      };
      drawCup(-1);
      drawCup(1);
      break;
    }

    case "hardhat": {
      // Structured industrial safety helmet w/ central structural crown ridge
      const brimShift = isFront ? d * 1.8 : -d * 1.2;

      // Dome shell
      const defineDome = () => {
        ctx.beginPath();
        ctx.arc(hx, hy - 4.4, 10.0, Math.PI * 0.98, Math.PI * 2.02);
        ctx.closePath();
      };
      ctx.fillStyle = "#f2b224";
      defineDome();
      ctx.fill();

      ctx.save();
      defineDome();
      ctx.clip();
      ctx.fillStyle = "#ffe078";
      ctx.beginPath();
      ctx.ellipse(hx - 4.2, hy - 10.0, 5.4, 4.6, -0.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#cb8412";
      ctx.fillRect(hx + 3.2, hy - 15.0, 7.5, 12.0);
      ctx.restore();

      // Raised center structural rib
      ctx.fillStyle = "#ffd65c";
      roundedRectPath(ctx, hx - 1.7 + brimShift * 0.25, hy - 14.9, 3.4, 8.2, 1.5, 1.5, 0.6, 0.6);
      ctx.fill();
      ctx.strokeStyle = p.inkSoft;
      ctx.lineWidth = 0.75;
      ctx.stroke();

      // Dome contour
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 1.05;
      defineDome();
      ctx.stroke();

      // Wrap-around safety visor brim
      ctx.fillStyle = "#e09a18";
      ctx.beginPath();
      ctx.ellipse(hx + brimShift, hy - 4.4, 11.0, 2.3, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#ffda68";
      ctx.beginPath();
      ctx.ellipse(hx + brimShift - 3.6, hy - 4.8, 4.5, 0.9, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 1.0;
      ctx.beginPath();
      ctx.ellipse(hx + brimShift, hy - 4.4, 11.0, 2.3, 0, 0, Math.PI * 2);
      ctx.stroke();
      break;
    }

    case "fire": {
      // Iconic scarlet firefighter helmet w/ sweeping rear neck-guard brim + gold front shield!
      const backDir = isFront ? -d : d;

      // 1) Extended rear neck-guard brim sweeping behind the head
      ctx.fillStyle = "#9d2121";
      ctx.beginPath();
      ctx.moveTo(hx - 10.0, hy - 4.6);
      ctx.quadraticCurveTo(hx + backDir * 4.5, hy - 1.6, hx + backDir * 12.6, hy - 2.4);
      ctx.quadraticCurveTo(hx + backDir * 10.5, hy - 6.0, hx + 10.0, hy - 4.6);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 1.0;
      ctx.stroke();

      // 2) Sculpted scarlet dome
      const defineFireDome = () => {
        ctx.beginPath();
        ctx.arc(hx, hy - 4.6, 9.8, Math.PI * 0.98, Math.PI * 2.02);
        ctx.closePath();
      };
      ctx.fillStyle = "#d63630";
      defineFireDome();
      ctx.fill();
      ctx.save();
      defineFireDome();
      ctx.clip();
      ctx.fillStyle = "#f26a5d";
      ctx.beginPath();
      ctx.ellipse(hx - 4.2, hy - 10.0, 5.2, 4.4, -0.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#9c2020";
      ctx.fillRect(hx + 3.0, hy - 15.0, 7.5, 11.5);
      ctx.restore();

      // Raised brass-trimmed top comb
      ctx.fillStyle = "#e64a42";
      roundedRectPath(ctx, hx - 1.5, hy - 15.6, 3.0, 6.4, 1.2, 1.2, 0.5, 0.5);
      ctx.fill();
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 0.85;
      ctx.stroke();

      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 1.05;
      defineFireDome();
      ctx.stroke();

      // Front gold emblem shield badge
      if (isFront) {
        const sx = hx + d * 1.4;
        ctx.fillStyle = "#f7d04e";
        ctx.beginPath();
        ctx.moveTo(sx - 2.6, hy - 11.4);
        ctx.lineTo(sx + 2.6, hy - 11.4);
        ctx.lineTo(sx + 2.2, hy - 7.6);
        ctx.lineTo(sx, hy - 6.0);
        ctx.lineTo(sx - 2.2, hy - 7.6);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = p.ink;
        ctx.lineWidth = 0.8;
        ctx.stroke();
        ctx.fillStyle = "#fff4bd";
        ctx.fillRect(sx - 1.4, hy - 10.6, 1.2, 2.2);
      }
      break;
    }

    case "straw": {
      // Wide sunlit woven straw sun-hat + colored ribbon band + tiny tucked leaf!
      // 1) Wide relaxed straw brim
      ctx.fillStyle = "#cca858";
      ctx.beginPath();
      ctx.ellipse(hx, hy - 6.2, 13.4, 3.8, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#edd38e";
      ctx.beginPath();
      ctx.ellipse(hx - 0.5, hy - 6.6, 13.0, 3.4, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#f7e5b0";
      ctx.beginPath();
      ctx.ellipse(hx - 4.8, hy - 7.0, 5.4, 1.6, -0.06, 0, Math.PI * 2);
      ctx.fill();

      // Delicate woven radial straw ticks along brim
      ctx.strokeStyle = STRAW_WEAVE;
      ctx.lineWidth = 0.65;
      ctx.beginPath();
      ctx.moveTo(hx - 10.6, hy - 6.6); ctx.lineTo(hx - 8.2, hy - 6.2);
      ctx.moveTo(hx - 6.4, hy - 4.4); ctx.lineTo(hx - 5.2, hy - 5.6);
      ctx.moveTo(hx + 5.2, hy - 5.6); ctx.lineTo(hx + 6.8, hy - 4.3);
      ctx.moveTo(hx + 8.4, hy - 6.2); ctx.lineTo(hx + 10.8, hy - 6.6);
      ctx.stroke();

      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 1.05;
      ctx.beginPath();
      ctx.ellipse(hx, hy - 6.4, 13.2, 3.6, 0, 0, Math.PI * 2);
      ctx.stroke();

      // 2) Rounded straw crown
      const defineStrawCrown = () => {
        ctx.beginPath();
        ctx.arc(hx, hy - 7.0, 7.2, Math.PI, Math.PI * 2);
        ctx.quadraticCurveTo(hx, hy - 5.8, hx - 7.2, hy - 7.0);
        ctx.closePath();
      };
      ctx.fillStyle = "#edd38e";
      defineStrawCrown();
      ctx.fill();
      ctx.save();
      defineStrawCrown();
      ctx.clip();
      ctx.fillStyle = "#f9eab8";
      ctx.fillRect(hx - 7.5, hy - 14.5, 6.8, 8.5);
      ctx.fillStyle = "#cca858";
      ctx.fillRect(hx + 2.4, hy - 14.5, 5.5, 8.5);
      // Colored cloth hatband
      ctx.fillStyle = p.accent;
      ctx.fillRect(hx - 7.6, hy - 9.2, 15.2, 2.2);
      ctx.fillStyle = p.accentHi;
      ctx.fillRect(hx - 7.6, hy - 9.2, 5.6, 1.1);
      ctx.restore();

      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 1.02;
      defineStrawCrown();
      ctx.stroke();

      // Tiny tucked leaf accent on hatband
      ctx.fillStyle = "#5aa854";
      ctx.beginPath();
      ctx.ellipse(hx - d * 6.4, hy - 9.2, 2.2, 1.0, -0.45 * d, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = p.inkSoft;
      ctx.lineWidth = 0.6;
      ctx.stroke();
      break;
    }

    case "nurse": {
      // Crisp folded winged linen nurse cap with vermilion medical cross
      const defineNurseCap = () => {
        ctx.beginPath();
        ctx.moveTo(hx - 7.8, hy - 8.2);
        ctx.lineTo(hx - 6.4, hy - 13.2);
        ctx.quadraticCurveTo(hx, hy - 14.6, hx + 6.4, hy - 13.2);
        ctx.lineTo(hx + 7.8, hy - 8.2);
        ctx.quadraticCurveTo(hx, hy - 6.6, hx - 7.8, hy - 8.2);
        ctx.closePath();
      };
      ctx.fillStyle = "#fffdf9";
      defineNurseCap();
      ctx.fill();
      ctx.save();
      defineNurseCap();
      ctx.clip();
      // Subtle SE crease fold & fitted teal trim line
      ctx.fillStyle = "#e2dcd2";
      ctx.fillRect(hx + 2.6, hy - 15, 6.0, 9.0);
      ctx.fillStyle = p.accent;
      ctx.fillRect(hx - 8.2, hy - 8.7, 16.4, 1.15);
      ctx.restore();

      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 1.0;
      defineNurseCap();
      ctx.stroke();

      if (isFront) {
        // Sharp vermilion medical cross
        const cx = hx + d * 0.6;
        ctx.fillStyle = "#e3464b";
        ctx.fillRect(cx - 0.9, hy - 12.6, 1.8, 3.8);
        ctx.fillRect(cx - 2.0, hy - 11.5, 4.0, 1.6);
      } else {
        // Neat tucked folded flaps on back
        ctx.strokeStyle = p.inkSoft;
        ctx.lineWidth = 0.7;
        ctx.beginPath();
        ctx.moveTo(hx - 3.6, hy - 13.0); ctx.lineTo(hx - 3.2, hy - 8.6);
        ctx.moveTo(hx + 3.6, hy - 13.0); ctx.lineTo(hx + 3.2, hy - 8.6);
        ctx.stroke();
      }
      break;
    }

    case "maid": {
      // Adorable scalloped lace headband with twin accent side ribbons (星璃)
      // Main white lace ruffle scallops arcing over crown
      ctx.fillStyle = "#fffdf8";
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 0.92;
      ctx.beginPath();
      ctx.arc(hx - 5.6, hy - 8.0, 2.2, Math.PI * 0.85, Math.PI * 2.1);
      ctx.arc(hx - 2.8, hy - 9.6, 2.3, Math.PI * 1.0, Math.PI * 2.05);
      ctx.arc(hx, hy - 10.2, 2.4, Math.PI * 1.05, Math.PI * 1.95);
      ctx.arc(hx + 2.8, hy - 9.6, 2.3, Math.PI * 0.95, Math.PI * 2.0);
      ctx.arc(hx + 5.6, hy - 8.0, 2.2, Math.PI * 0.9, Math.PI * 2.15);
      ctx.quadraticCurveTo(hx, hy - 6.6, hx - 7.6, hy - 7.2);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // Subtle rose-tinted headband ribbon line + twin side bows
      ctx.strokeStyle = p.accent;
      ctx.lineWidth = 1.45;
      ctx.beginPath();
      ctx.moveTo(hx - 7.2, hy - 7.4);
      ctx.quadraticCurveTo(hx, hy - 9.5, hx + 7.2, hy - 7.4);
      ctx.stroke();

      // Twin dainty side bow loops
      ctx.fillStyle = p.accent;
      ctx.beginPath();
      ctx.ellipse(hx - 7.4, hy - 7.0, 2.0, 1.25, -0.4, 0, Math.PI * 2);
      ctx.ellipse(hx + 7.4, hy - 7.0, 2.0, 1.25, 0.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 0.7;
      ctx.stroke();
      break;
    }

    case "barista":
    case "courier":
    case "postman":
    case "pilot": {
      // Tailored peaked caps: artisan flat cap / sporty delivery cap / postal cap / captain service cap!
      const isPilot = hat === "pilot";
      const isPostman = hat === "postman";
      const isBarista = hat === "barista";

      const capMain = isPilot ? "#273752" : isPostman ? "#308a7c" : p.accent;
      const capHi = isPilot ? "#40587e" : isPostman ? "#58b0a0" : p.accentHi;
      const capShade = isPilot ? "#1a2538" : isPostman ? "#1f6157" : p.accentShade;
      const visorCol = isPilot || isPostman ? "#202736" : capShade;

      const visorDir = isFront ? d : -d;
      const visorX = hx + visorDir * (isBarista ? 2.6 : 3.6);

      // 1) Visor brim (drawn behind crown when facing away so crown overlaps naturally!)
      const drawVisor = () => {
        ctx.fillStyle = visorCol;
        ctx.beginPath();
        ctx.ellipse(visorX, hy - 5.1, isBarista ? 8.2 : 9.0, 2.35, visorDir * 0.06, 0, Math.PI * 2);
        ctx.fill();
        if (isPilot || isPostman) {
          // Glossy patent-leather visor sheen
          ctx.strokeStyle = RIM_WHITE_SOFT;
          ctx.lineWidth = 0.75;
          ctx.beginPath();
          ctx.arc(visorX - 1.4, hy - 5.2, 5.4, Math.PI * 1.12, Math.PI * 1.65);
          ctx.stroke();
        }
        ctx.strokeStyle = p.ink;
        ctx.lineWidth = 1.0;
        ctx.beginPath();
        ctx.ellipse(visorX, hy - 5.1, isBarista ? 8.2 : 9.0, 2.35, visorDir * 0.06, 0, Math.PI * 2);
        ctx.stroke();
      };

      if (!isFront) drawVisor();

      // 2) Structured crown silhouette
      const defineCapCrown = () => {
        ctx.beginPath();
        if (isPilot) {
          // Crisp octagonal flat-top captain's crown
          ctx.moveTo(hx - 8.6, hy - 5.2);
          ctx.lineTo(hx - 10.0, hy - 10.6);
          ctx.quadraticCurveTo(hx, hy - 12.8, hx + 10.0, hy - 10.6);
          ctx.lineTo(hx + 8.6, hy - 5.2);
          ctx.quadraticCurveTo(hx, hy - 4.0, hx - 8.6, hy - 5.2);
        } else if (isPostman) {
          // Structured vintage postal peaked cap
          ctx.moveTo(hx - 8.8, hy - 5.2);
          ctx.lineTo(hx - 9.4, hy - 10.2);
          ctx.quadraticCurveTo(hx, hy - 12.2, hx + 9.4, hy - 10.2);
          ctx.lineTo(hx + 8.8, hy - 5.2);
          ctx.quadraticCurveTo(hx, hy - 4.0, hx - 8.8, hy - 5.2);
        } else if (isBarista) {
          // Sleek low-profile café flat cap
          ctx.moveTo(hx - 9.2, hy - 5.2);
          ctx.bezierCurveTo(hx - 9.6, hy - 11.4, hx - 4.2, hy - 12.4, hx + visorDir * 1.0, hy - 11.8);
          ctx.bezierCurveTo(hx + 6.4, hy - 11.4, hx + 9.6, hy - 9.4, hx + 9.2, hy - 5.2);
          ctx.quadraticCurveTo(hx, hy - 4.2, hx - 9.2, hy - 5.2);
        } else {
          // 6-panel sporty baseball delivery cap
          ctx.arc(hx, hy - 5.2, 9.3, Math.PI * 0.98, Math.PI * 2.02);
          ctx.quadraticCurveTo(hx, hy - 4.0, hx - 9.3, hy - 5.2);
        }
        ctx.closePath();
      };

      ctx.fillStyle = capMain;
      defineCapCrown();
      ctx.fill();

      ctx.save();
      defineCapCrown();
      ctx.clip();
      // NW highlight plane
      ctx.fillStyle = capHi;
      ctx.beginPath();
      ctx.ellipse(hx - 4.0, hy - 9.8, 5.2, 3.8, -0.2, 0, Math.PI * 2);
      ctx.fill();
      // SE shadow plane
      ctx.fillStyle = capShade;
      ctx.fillRect(hx + 3.0, hy - 14, 7.5, 10.5);

      // Hatband & panel seams
      if (isPilot || isPostman) {
        ctx.fillStyle = "#1c2230";
        ctx.fillRect(hx - 10, hy - 7.4, 20, 2.2);
        if (isPilot) {
          // Gold braided captain's cord
          ctx.strokeStyle = "#f2c650";
          ctx.lineWidth = 1.15;
          ctx.beginPath();
          ctx.moveTo(hx - 8.6, hy - 5.8);
          ctx.quadraticCurveTo(hx, hy - 4.9, hx + 8.6, hy - 5.8);
          ctx.stroke();
        }
      } else {
        ctx.strokeStyle = p.inkSoft;
        ctx.lineWidth = 0.65;
        ctx.beginPath();
        ctx.moveTo(hx - 3.6, hy - 5.4); ctx.quadraticCurveTo(hx - 3.2, hy - 10.2, hx, hy - 14.0);
        ctx.moveTo(hx + 3.6, hy - 5.4); ctx.quadraticCurveTo(hx + 3.2, hy - 10.2, hx, hy - 14.0);
        ctx.stroke();
      }
      ctx.restore();

      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 1.05;
      defineCapCrown();
      ctx.stroke();

      if (isFront) drawVisor();

      // Top button or front crest / back strap detail
      if (isFront) {
        const bx = hx + d * 1.4;
        if (isPilot) {
          ctx.fillStyle = "#f5cb52";
          ctx.beginPath();
          ctx.moveTo(bx - 2.4, hy - 9.6);
          ctx.lineTo(bx + 2.4, hy - 9.6);
          ctx.lineTo(bx + 1.3, hy - 8.2);
          ctx.lineTo(bx - 1.3, hy - 8.2);
          ctx.closePath();
          ctx.fill();
          ctx.fillStyle = "#fff4bd";
          ctx.beginPath(); ctx.arc(bx, hy - 9.8, 1.05, 0, Math.PI * 2); ctx.fill();
        } else if (isPostman) {
          ctx.fillStyle = "#f4c547";
          ctx.beginPath();
          ctx.arc(bx, hy - 9.2, 1.85, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = p.ink;
          ctx.lineWidth = 0.65;
          ctx.stroke();
        } else if (hat === "courier") {
          ctx.fillStyle = "#fffdf8";
          roundedRectPath(ctx, bx - 2.1, hy - 9.8, 4.2, 2.6, 0.8, 0.8, 0.8, 0.8);
          ctx.fill();
        }
      } else if (hat === "courier" || isBarista) {
        // Neat rear cap adjustment cutout & strap on back view!
        ctx.fillStyle = p.hairShade;
        ctx.beginPath();
        ctx.arc(hx, hy - 5.0, 2.3, Math.PI, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = capShade;
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.moveTo(hx - 2.6, hy - 5.2);
        ctx.lineTo(hx + 2.6, hy - 5.2);
        ctx.stroke();
      }
      break;
    }

    case "goggles": {
      // Retro-modern scientist forehead goggles: sleek charcoal elastic strap + twin metallic bezels + cyan lenses!
      const gy = hy - 6.6;
      // Wrap-around elastic strap (slimmer on back so fluffy hair texture shines!)
      const strapH = isFront ? 2.4 : 2.0;
      ctx.fillStyle = "#454e61";
      roundedRectPath(ctx, hx - 9.4, gy - strapH * 0.5, 18.8, strapH, 0.9, 0.9, 0.9, 0.9);
      ctx.fill();
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 0.8;
      ctx.stroke();

      if (isFront) {
        const gCx = hx + d * 1.1;
        // Center metallic bridge
        ctx.strokeStyle = p.metal;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(gCx - 1.2, gy);
        ctx.lineTo(gCx + 1.2, gy);
        ctx.stroke();

        // Twin circular metallic goggle bezels with luminous cyan lenses
        const drawLens = (ox) => {
          ctx.fillStyle = p.metal;
          ctx.beginPath();
          ctx.arc(gCx + ox, gy, 3.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = p.ink;
          ctx.lineWidth = 0.78;
          ctx.stroke();

          ctx.fillStyle = "#48c2ef";
          ctx.beginPath();
          ctx.arc(gCx + ox, gy, 2.3, 0, Math.PI * 2);
          ctx.fill();
          // Lower SE lens depth
          ctx.fillStyle = "#268ab5";
          ctx.beginPath();
          ctx.arc(gCx + ox + 0.4, gy + 0.5, 1.7, 0.1 * Math.PI, 0.9 * Math.PI);
          ctx.fill();
          // Crisp NW glass specular glint
          ctx.fillStyle = "#ffffff";
          ctx.beginPath();
          ctx.ellipse(gCx + ox - 0.85, gy - 0.85, 0.92, 0.52, -0.5, 0, Math.PI * 2);
          ctx.fill();
        };
        drawLens(-3.55);
        drawLens(3.55);
      } else {
        // Tidy compact rear elastic adjuster clasp
        ctx.fillStyle = p.metal;
        roundedRectPath(ctx, hx - 1.5, gy - 1.2, 3.0, 2.4, 0.5, 0.5, 0.5, 0.5);
        ctx.fill();
        ctx.strokeStyle = p.ink;
        ctx.lineWidth = 0.7;
        ctx.stroke();
      }
      break;
    }

    case "headband":
    case "ninja": {
      const isNinja = hat === "ninja";
      const by = hy - 5.2;

      // Trailing cloth tie ribbons streaming dynamically behind head!
      if (isNinja || !isFront) {
        const tieX = isFront ? hx - d * 8.6 : hx - d * 0.4;
        const tieY = by + 1.0;
        const tailDir = isFront ? -d : 0;
        ctx.strokeStyle = p.accent;
        ctx.lineWidth = 1.9;
        ctx.beginPath();
        ctx.moveTo(tieX, tieY);
        ctx.quadraticCurveTo(tieX + tailDir * 3.5 + sw * 0.7, tieY + 2.8, tieX + tailDir * 5.8 + sw * 1.2, tieY + 5.6);
        ctx.moveTo(tieX, tieY + 0.5);
        ctx.quadraticCurveTo(tieX + tailDir * 2.4 + sw * 0.5, tieY + 4.0, tieX + tailDir * 3.6 + sw * 0.9, tieY + 7.2);
        ctx.stroke();
        ctx.strokeStyle = p.inkSoft;
        ctx.lineWidth = 0.6;
        ctx.stroke();
      }

      // Curved snug cloth headband wrapping around brow
      const defineBand = () => {
        ctx.beginPath();
        ctx.moveTo(hx - 9.3, by - 0.6);
        ctx.quadraticCurveTo(hx, by - 2.0, hx + 9.3, by - 0.6);
        ctx.lineTo(hx + 9.3, by + 2.0);
        ctx.quadraticCurveTo(hx, by + 0.8, hx - 9.3, by + 2.0);
        ctx.closePath();
      };
      ctx.fillStyle = p.accent;
      defineBand();
      ctx.fill();

      ctx.save();
      defineBand();
      ctx.clip();
      ctx.fillStyle = p.accentHi;
      ctx.fillRect(hx - 9.6, by - 2.4, 7.2, 5.2);
      ctx.fillStyle = p.accentShade;
      ctx.fillRect(hx + 3.2, by - 2.4, 6.6, 5.2);
      if (!isNinja) {
        // Athletic white center stripe on terrycloth sweatband
        ctx.strokeStyle = "#faf8f4";
        ctx.lineWidth = 0.85;
        ctx.beginPath();
        ctx.moveTo(hx - 9.3, by + 0.65);
        ctx.quadraticCurveTo(hx, by - 0.6, hx + 9.3, by + 0.65);
        ctx.stroke();
      }
      ctx.restore();

      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 0.95;
      defineBand();
      ctx.stroke();

      // Brushed-steel shinobi forehead protector plate (front) or back knot
      if (isNinja && isFront) {
        const px = hx + d * 1.2;
        ctx.fillStyle = p.metal;
        roundedRectPath(ctx, px - 3.6, by - 1.5, 7.2, 3.0, 0.7, 0.7, 0.7, 0.7);
        ctx.fill();
        // Crisp diagonal specular sheen
        ctx.fillStyle = p.metalHi;
        ctx.beginPath();
        ctx.moveTo(px - 2.4, by - 1.3);
        ctx.lineTo(px - 0.2, by - 1.3);
        ctx.lineTo(px - 1.6, by + 1.3);
        ctx.lineTo(px - 3.0, by + 1.3);
        ctx.closePath();
        ctx.fill();
        // Corner rivets
        ctx.fillStyle = p.ink;
        ctx.fillRect(px - 3.0, by - 0.9, 0.6, 0.6);
        ctx.fillRect(px + 2.4, by - 0.9, 0.6, 0.6);
        ctx.fillRect(px - 3.0, by + 0.4, 0.6, 0.6);
        ctx.fillRect(px + 2.4, by + 0.4, 0.6, 0.6);
        ctx.strokeStyle = p.ink;
        ctx.lineWidth = 0.85;
        roundedRectPath(ctx, px - 3.6, by - 1.5, 7.2, 3.0, 0.7, 0.7, 0.7, 0.7);
        ctx.stroke();
      } else if (!isFront) {
        // Neat back tie knot
        ctx.fillStyle = p.accentHi;
        ctx.beginPath();
        ctx.arc(hx - d * 0.4, by + 0.5, 1.7, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = p.ink;
        ctx.lineWidth = 0.75;
        ctx.stroke();
      }
      break;
    }

    case "bow": {
      // Charming oversized pleated twin-loop baker's ribbon bow!
      const bx = hx + d * 0.4;
      const by = hy - 9.8;

      // Trailing delicate ribbon tails behind bow
      ctx.fillStyle = p.accentShade;
      ctx.beginPath();
      ctx.moveTo(bx - 0.8, by + 0.8);
      ctx.lineTo(bx - 3.4, by + 4.4);
      ctx.lineTo(bx - 1.4, by + 4.0);
      ctx.closePath();
      ctx.moveTo(bx + 0.8, by + 0.8);
      ctx.lineTo(bx + 3.4, by + 4.4);
      ctx.lineTo(bx + 1.4, by + 4.0);
      ctx.closePath();
      ctx.fill();

      // Left sculpted loop (NW lit)
      ctx.fillStyle = p.accent;
      ctx.beginPath();
      ctx.moveTo(bx - 0.6, by);
      ctx.bezierCurveTo(bx - 4.4, by - 4.4, bx - 8.2, by - 1.4, bx - 6.8, by + 1.8);
      ctx.bezierCurveTo(bx - 5.6, by + 3.6, bx - 2.0, by + 2.0, bx - 0.6, by + 0.8);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = p.accentHi;
      ctx.beginPath();
      ctx.ellipse(bx - 4.2, by - 0.9, 2.2, 1.0, -0.35, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 0.95;
      ctx.beginPath();
      ctx.moveTo(bx - 0.6, by);
      ctx.bezierCurveTo(bx - 4.4, by - 4.4, bx - 8.2, by - 1.4, bx - 6.8, by + 1.8);
      ctx.bezierCurveTo(bx - 5.6, by + 3.6, bx - 2.0, by + 2.0, bx - 0.6, by + 0.8);
      ctx.closePath();
      ctx.stroke();

      // Right sculpted loop (SE shaded)
      ctx.fillStyle = p.accentShade;
      ctx.beginPath();
      ctx.moveTo(bx + 0.6, by);
      ctx.bezierCurveTo(bx + 4.4, by - 4.4, bx + 8.2, by - 1.4, bx + 6.8, by + 1.8);
      ctx.bezierCurveTo(bx + 5.6, by + 3.6, bx + 2.0, by + 2.0, bx + 0.6, by + 0.8);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = p.accent;
      ctx.beginPath();
      ctx.ellipse(bx + 3.8, by - 0.7, 2.0, 0.95, 0.35, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 0.95;
      ctx.beginPath();
      ctx.moveTo(bx + 0.6, by);
      ctx.bezierCurveTo(bx + 4.4, by - 4.4, bx + 8.2, by - 1.4, bx + 6.8, by + 1.8);
      ctx.bezierCurveTo(bx + 5.6, by + 3.6, bx + 2.0, by + 2.0, bx + 0.6, by + 0.8);
      ctx.closePath();
      ctx.stroke();

      // Inner pleat fold ticks
      ctx.strokeStyle = p.inkSoft;
      ctx.lineWidth = 0.7;
      ctx.beginPath();
      ctx.moveTo(bx - 1.8, by + 0.2); ctx.lineTo(bx - 4.4, by + 0.4);
      ctx.moveTo(bx + 1.8, by + 0.2); ctx.lineTo(bx + 4.4, by + 0.4);
      ctx.stroke();

      // Plump center ribbon knot
      ctx.fillStyle = p.accentHi;
      roundedRectPath(ctx, bx - 1.7, by - 1.3, 3.4, 3.0, 1.1, 1.1, 1.1, 1.1);
      ctx.fill();
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 0.9;
      ctx.stroke();
      break;
    }

    default:
      break;
  }
}

export function drawColleagueFrontHairAndHat25D(ctx, headX, headY, isFront, flipX, sway, pal, hairStyle, hatKind, coat, roleId) {
  const p = pal || FALLBACK_PALETTE;
  const hx = headX ?? 0;
  const hy = headY ?? -39.4;
  const d = (flipX ?? 1) >= 0 ? 1 : -1;
  const sw = Number.isFinite(sway) ? sway : 0;
  const hs = hairStyle || "short";
  // Ensure ninja always receives its iconic shinobi forehead protector even if spec omitted hatKind
  const effectiveHat = hatKind || (coat === "ninja" || roleId === "ninja" ? "ninja" : "");

  ctx.save();
  ctx.lineJoin = "round";
  ctx.lineCap = "round";

  if (isFront) {
    drawFrontHairCrown(ctx, hx, hy, d, sw, p, hs);
  } else {
    drawBackHairCrown(ctx, hx, hy, d, sw, p, hs, effectiveHat);
  }

  // Playful anime ahoge (cowlick) sprouting from crown when no full-coverage hat sits on top
  drawAnimeAhoge(ctx, hx, hy, d, sw, p, hs, effectiveHat, roleId || "coder");

  if (effectiveHat) {
    // Fit all 19 sculpted hats snugly & cutely onto the wider Japanese anime mochi-chibi head (rx=10.0)
    ctx.save();
    ctx.translate(hx, hy - 1.6);
    ctx.scale(1.085, 1.045);
    ctx.translate(-hx, -(hy - 1.6));
    drawHat25D(ctx, hx, hy, isFront, d, sw, p, effectiveHat);
    ctx.restore();
  }

  ctx.restore();
}

// ============================================================================
// 7. Anime Face Accessories (Glasses / Goldglasses / Shades / Mustache / Beard / Ninja Mask)
// ============================================================================

export function drawColleagueFaceAccessories25D(ctx, eyeCx, headY, flipX, pal, eyeStyle, beardKind, coat) {
  const p = pal || FALLBACK_PALETTE;
  const cx = eyeCx ?? 0;
  const hy = headY ?? -39.4;
  const d = (flipX ?? 1) >= 0 ? 1 : -1;
  const eyeY = hy + 1.85;

  ctx.save();
  ctx.lineJoin = "round";
  ctx.lineCap = "round";

  // 1) Ninja cloth face mask sitting right below fierce sparkling crimson eyes (`hy + 3.25`)!
  if (coat === "ninja") {
    const headBaseX = cx - d * 1.55;
    const defineMask = () => {
      ctx.beginPath();
      ctx.moveTo(headBaseX - 9.6, hy + 3.35);
      ctx.quadraticCurveTo(cx, hy + 2.65, headBaseX + 9.6, hy + 3.35);
      ctx.bezierCurveTo(headBaseX + 9.1, hy + 6.8, headBaseX + 4.8 + d * 0.6, hy + 9.0, headBaseX + d * 0.7, hy + 9.0);
      ctx.bezierCurveTo(headBaseX - 4.8 + d * 0.6, hy + 9.0, headBaseX - 9.1, hy + 6.8, headBaseX - 9.6, hy + 3.35);
      ctx.closePath();
    };
    ctx.fillStyle = p.outfit;
    defineMask();
    ctx.fill();

    ctx.save();
    defineMask();
    ctx.clip();
    ctx.fillStyle = p.outfitHi;
    ctx.fillRect(headBaseX - 10, hy + 2.0, 6.8, 7.6);
    ctx.fillStyle = p.outfitShade;
    ctx.fillRect(headBaseX + 2.6, hy + 2.0, 7.8, 7.6);
    ctx.strokeStyle = p.inkSoft;
    ctx.lineWidth = 0.68;
    ctx.beginPath();
    ctx.moveTo(cx, hy + 3.1);
    ctx.lineTo(cx, hy + 8.6);
    ctx.moveTo(cx - 4.8, hy + 4.3);
    ctx.quadraticCurveTo(cx, hy + 3.7, cx + 4.8, hy + 4.3);
    ctx.stroke();
    ctx.restore();

    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 0.92;
    defineMask();
    ctx.stroke();
  }

  // 2) Sculpted Anime-Warm Facial Hair (clean breathing gap below big anime eyes!)
  if (beardKind === "mustache") {
    const my = hy + 5.05;
    const defineStache = () => {
      ctx.beginPath();
      ctx.moveTo(cx, my - 0.35);
      ctx.bezierCurveTo(cx + 1.35, my - 1.15, cx + 3.5, my - 0.4, cx + 4.2, my + 0.25);
      ctx.quadraticCurveTo(cx + 3.0, my + 1.05, cx + 1.55, my + 0.65);
      ctx.quadraticCurveTo(cx + 0.55, my + 0.75, cx, my + 0.28);
      ctx.quadraticCurveTo(cx - 0.55, my + 0.75, cx - 1.55, my + 0.65);
      ctx.quadraticCurveTo(cx - 3.0, my + 1.05, cx - 4.2, my + 0.25);
      ctx.bezierCurveTo(cx - 3.5, my - 0.4, cx - 1.35, my - 1.15, cx, my - 0.35);
      ctx.closePath();
    };
    ctx.fillStyle = p.hair;
    defineStache();
    ctx.fill();
    ctx.fillStyle = p.hairHi;
    ctx.beginPath();
    ctx.ellipse(cx - 1.6, my - 0.25, 1.3, 0.38, -0.22, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = p.hairShade;
    ctx.lineWidth = 0.62;
    defineStache();
    ctx.stroke();
  } else if (beardKind === "beard") {
    const headBaseX = cx - d * 1.55;
    const defineBeard = () => {
      ctx.beginPath();
      ctx.moveTo(headBaseX - 9.0, hy + 3.3);
      ctx.quadraticCurveTo(headBaseX - 7.2, hy + 4.8, cx - 3.6, hy + 4.7);
      ctx.quadraticCurveTo(cx, hy + 3.9, cx + 3.6, hy + 4.7);
      ctx.quadraticCurveTo(headBaseX + 7.2, hy + 4.8, headBaseX + 9.0, hy + 3.3);
      ctx.bezierCurveTo(headBaseX + 9.0, hy + 7.2, headBaseX + 5.2, hy + 9.8, cx - d * 0.3, hy + 10.0);
      ctx.bezierCurveTo(headBaseX - 5.2, hy + 9.8, headBaseX - 9.0, hy + 7.2, headBaseX - 9.0, hy + 3.3);
      ctx.closePath();
    };
    ctx.fillStyle = p.hair;
    defineBeard();
    ctx.fill();

    ctx.save();
    defineBeard();
    ctx.clip();
    ctx.fillStyle = p.hairHi;
    ctx.fillRect(headBaseX - 10, hy + 3.2, 6.8, 7.2);
    ctx.fillStyle = p.hairShade;
    ctx.fillRect(headBaseX + 2.6, hy + 3.2, 7.8, 7.8);
    ctx.restore();

    ctx.strokeStyle = p.hairInk || p.ink;
    ctx.lineWidth = 0.86;
    defineBeard();
    ctx.stroke();

    ctx.strokeStyle = p.skinHi;
    ctx.lineWidth = 0.90;
    ctx.beginPath();
    ctx.arc(cx, hy + 5.6, 1.4, 0.16 * Math.PI, 0.84 * Math.PI);
    ctx.stroke();
  }

  // 3) Anime Eyewear calibrated cleanly to `eyeY = hy + 1.85` (`±3.35px`)!
  if (eyeStyle === "glasses" || eyeStyle === "goldglasses") {
    const isGold = eyeStyle === "goldglasses";
    const frameCol = isGold ? "#cfa046" : "#3a435c";
    const lensW = 5.1;
    const lensH = 4.15;
    const ly = eyeY - 2.02;
    const leftX = cx - 5.88;
    const rightX = cx + 0.78;
    const rad = isGold ? 1.8 : 1.3;

    ctx.fillStyle = isGold ? GLASS_TINT_WARM : GLASS_TINT_COOL;
    roundedRectPath(ctx, leftX, ly, lensW, lensH, rad, rad, rad, rad);
    ctx.fill();
    roundedRectPath(ctx, rightX, ly, lensW, lensH, rad, rad, rad, rad);
    ctx.fill();

    ctx.strokeStyle = RIM_WHITE_BRIGHT;
    ctx.lineWidth = 0.60;
    ctx.beginPath();
    ctx.moveTo(leftX + 0.65, ly + 1.35); ctx.lineTo(leftX + 1.55, ly + 0.45);
    ctx.moveTo(rightX + 0.65, ly + 1.35); ctx.lineTo(rightX + 1.55, ly + 0.45);
    ctx.stroke();

    ctx.strokeStyle = frameCol;
    ctx.lineWidth = isGold ? 0.70 : 0.74;
    roundedRectPath(ctx, leftX, ly, lensW, lensH, rad, rad, rad, rad);
    ctx.stroke();
    roundedRectPath(ctx, rightX, ly, lensW, lensH, rad, rad, rad, rad);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(leftX + lensW, ly + 1.7);
    ctx.quadraticCurveTo(cx, ly + 1.3, rightX, ly + 1.7);
    if (d > 0) {
      ctx.moveTo(leftX, ly + 1.45);
      ctx.lineTo(leftX - 3.2, ly + 1.05);
    } else {
      ctx.moveTo(rightX + lensW, ly + 1.45);
      ctx.lineTo(rightX + lensW + 3.2, ly + 1.05);
    }
    ctx.stroke();
  } else if (eyeStyle === "shades") {
    const ly = eyeY - 1.9;
    const leftX = cx - 5.9;
    const rightX = cx + 0.65;
    const lw = 5.25;
    const lh = 3.95;

    ctx.fillStyle = "#1d2842";
    roundedRectPath(ctx, leftX, ly, lw, lh, 0.9, 0.9, 2.0, 1.8);
    ctx.fill();
    roundedRectPath(ctx, rightX, ly, lw, lh, 0.9, 0.9, 1.8, 2.0);
    ctx.fill();

    ctx.fillStyle = "#344c76";
    ctx.fillRect(leftX + 0.9, ly + 2.35, lw - 1.8, 1.0);
    ctx.fillRect(rightX + 0.9, ly + 2.35, lw - 1.8, 1.0);

    // Classic anime twin diagonal reflection slashes
    ctx.strokeStyle = SHADES_GLARE;
    ctx.lineWidth = 1.0;
    ctx.beginPath();
    ctx.moveTo(leftX + 1.0, ly + 3.0); ctx.lineTo(leftX + 3.2, ly + 0.7);
    ctx.moveTo(rightX + 1.0, ly + 3.0); ctx.lineTo(rightX + 3.2, ly + 0.7);
    ctx.stroke();

    ctx.strokeStyle = "#8ea0b8";
    ctx.lineWidth = 0.65;
    roundedRectPath(ctx, leftX, ly, lw, lh, 0.9, 0.9, 2.0, 1.8);
    ctx.stroke();
    roundedRectPath(ctx, rightX, ly, lw, lh, 0.9, 0.9, 1.8, 2.0);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(leftX + lw, ly + 1.25); ctx.lineTo(rightX, ly + 1.25);
    if (d > 0) {
      ctx.moveTo(leftX, ly + 1.05); ctx.lineTo(leftX - 2.9, ly + 0.75);
    } else {
      ctx.moveTo(rightX + lw, ly + 1.05); ctx.lineTo(rightX + lw + 2.9, ly + 0.75);
    }
    ctx.stroke();
  }

  ctx.restore();
}

// ============================================================================
// 8. Tactile Miniature Held Props (Coffee / QuestScroll / MailBag / ServingTray)
// ============================================================================

export function drawColleagueHeldProp25D(ctx, handX, handY, flipX, simTime, reducedMotion, pal, propKind, phaseOffset, isSipping) {
  if (!propKind) return;
  const p = pal || FALLBACK_PALETTE;
  const d = (flipX ?? 1) >= 0 ? 1 : -1;
  const t = Number.isFinite(simTime) ? simTime : 0;
  const ph = Number.isFinite(phaseOffset) ? phaseOffset : 0;

  ctx.save();
  ctx.translate(handX, handY);
  ctx.lineJoin = "round";
  ctx.lineCap = "round";

  if (propKind === "coffee") {
    // Artisan studio insulated coffee cup w/ kraft paper sleeve, travel lid & rising steam curls!
    if (isSipping) ctx.rotate(-d * 0.26);

    // Tapered cup body
    const defineCup = () => {
      ctx.beginPath();
      ctx.moveTo(-2.5, -5.0);
      ctx.lineTo(2.5, -5.0);
      ctx.lineTo(1.9, 0.8);
      ctx.quadraticCurveTo(0, 1.35, -1.9, 0.8);
      ctx.closePath();
    };
    ctx.fillStyle = "#fbf7f0";
    defineCup();
    ctx.fill();

    ctx.save();
    defineCup();
    ctx.clip();
    // SE shaded right side of cup
    ctx.fillStyle = "#e0d7ca";
    ctx.fillRect(0.6, -5.2, 2.4, 7.0);
    // Warm corrugated kraft paper heat sleeve
    ctx.fillStyle = "#c89560";
    ctx.fillRect(-2.8, -3.3, 5.6, 2.7);
    ctx.fillStyle = "#deb07c";
    ctx.fillRect(-2.8, -3.3, 2.2, 2.7);
    ctx.fillStyle = "#9f6f40";
    ctx.fillRect(0.8, -3.3, 2.2, 2.7);
    // Tiny coffee studio emblem dot on sleeve
    ctx.fillStyle = "#5b3b24";
    ctx.beginPath();
    ctx.arc(0, -1.95, 0.65, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 0.85;
    defineCup();
    ctx.stroke();

    // Snapped-on white/espresso dome travel lid
    ctx.fillStyle = "#f2ece2";
    roundedRectPath(ctx, -2.95, -6.1, 5.9, 1.35, 0.55, 0.55, 0.4, 0.4);
    ctx.fill();
    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 0.8;
    ctx.stroke();
    ctx.fillStyle = "#fffdf8";
    ctx.fillRect(-2.1, -6.7, 4.2, 0.75);
    ctx.strokeRect(-2.1, -6.7, 4.2, 0.75);

    // Gentle rising warm steam curls
    if (!reducedMotion) {
      const s1 = Math.sin(t * 3.6 + ph) * 1.25;
      const s2 = Math.cos(t * 2.9 + ph + 1.4) * 1.0;
      ctx.strokeStyle = STEAM_MAIN;
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.moveTo(-0.5, -7.4);
      ctx.quadraticCurveTo(-0.5 + s1, -10.2, -0.5 - s1 * 0.5, -12.6);
      ctx.stroke();

      ctx.strokeStyle = STEAM_SOFT;
      ctx.lineWidth = 0.75;
      ctx.beginPath();
      ctx.moveTo(1.1, -7.2);
      ctx.quadraticCurveTo(1.1 + s2, -9.6, 1.1 - s2 * 0.6, -11.6);
      ctx.stroke();
    }
  } else if (propKind === "questScroll") {
    // Crisp editorial oak clipboard / task brief with silver clip, lined notes & coral sticky corner!
    ctx.rotate(d * 0.14);
    // Warm oak backing board
    ctx.fillStyle = "#9e6d44";
    roundedRectPath(ctx, -3.3, -6.6, 6.6, 8.2, 0.9, 0.9, 0.9, 0.9);
    ctx.fill();
    // SE dark oak bevel
    ctx.fillStyle = "#794f2e";
    ctx.fillRect(1.6, -6.4, 1.6, 7.8);
    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 0.85;
    roundedRectPath(ctx, -3.3, -6.6, 6.6, 8.2, 0.9, 0.9, 0.9, 0.9);
    ctx.stroke();

    // Crisp cream paper sheet
    ctx.fillStyle = "#fdfbf5";
    ctx.fillRect(-2.5, -5.4, 5.0, 6.2);
    // Tiny coral sticky-note tag at bottom-right
    ctx.fillStyle = "#e8705e";
    ctx.fillRect(0.6, -1.2, 1.8, 1.8);
    // Miniature neat text lines + green check
    ctx.strokeStyle = "#8a94a4";
    ctx.lineWidth = 0.6;
    ctx.beginPath();
    ctx.moveTo(-1.8, -3.8); ctx.lineTo(1.7, -3.8);
    ctx.moveTo(-1.8, -2.5); ctx.lineTo(1.5, -2.5);
    ctx.moveTo(-1.8, -1.2); ctx.lineTo(0.2, -1.2);
    ctx.stroke();

    // Gleaming brushed silver top clip
    ctx.fillStyle = "#b4bfd0";
    roundedRectPath(ctx, -1.6, -7.2, 3.2, 1.8, 0.5, 0.5, 0.5, 0.5);
    ctx.fill();
    ctx.fillStyle = "#f4f7fb";
    ctx.fillRect(-1.1, -6.9, 1.3, 0.7);
    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 0.7;
    roundedRectPath(ctx, -1.6, -7.2, 3.2, 1.8, 0.5, 0.5, 0.5, 0.5);
    ctx.stroke();
  } else if (propKind === "mailBag") {
    // Stitched cognac leather courier satchel w/ folded studio paper & gleaming brass clasp!
    ctx.rotate(-d * 0.10);
    // Main leather satchel pouch
    ctx.fillStyle = "#985c34";
    roundedRectPath(ctx, -4.4, -2.8, 8.8, 7.4, 1.2, 1.2, 2.0, 2.0);
    ctx.fill();
    // SE shaded lower-right depth
    ctx.fillStyle = "#6f3f20";
    ctx.fillRect(1.5, -2.6, 2.8, 7.0);

    // Folded cream studio newspaper/envelope peeking beneath flap
    ctx.fillStyle = "#faf6ec";
    ctx.beginPath();
    ctx.moveTo(0.4, -2.6);
    ctx.lineTo(3.5, -4.2);
    ctx.lineTo(4.2, -2.2);
    ctx.lineTo(0.8, -1.2);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = p.inkSoft;
    ctx.lineWidth = 0.6;
    ctx.stroke();

    // Sculpted curved top flap (NW sunlit cognac leather)
    ctx.fillStyle = "#b67748";
    ctx.beginPath();
    ctx.moveTo(-4.4, -2.6);
    ctx.lineTo(4.4, -2.6);
    ctx.lineTo(4.4, 0.4);
    ctx.quadraticCurveTo(0, 2.3, -4.4, 0.4);
    ctx.closePath();
    ctx.fill();

    // Cast shadow beneath flap
    ctx.strokeStyle = CAST_SHADOW_MED;
    ctx.lineWidth = 1.0;
    ctx.beginPath();
    ctx.moveTo(-3.9, 0.9);
    ctx.quadraticCurveTo(0, 2.7, 3.9, 0.9);
    ctx.stroke();

    // Subtle cream saddle-stitch dashes along flap curve
    ctx.strokeStyle = "#e6c39c";
    ctx.lineWidth = 0.55;
    ctx.beginPath();
    ctx.moveTo(-3.2, 0.2); ctx.lineTo(-2.1, 0.6);
    ctx.moveTo(-1.1, 0.85); ctx.lineTo(1.1, 0.85);
    ctx.moveTo(2.1, 0.6); ctx.lineTo(3.2, 0.2);
    ctx.stroke();

    // Gleaming brass buckle clasp
    ctx.fillStyle = "#ddb354";
    roundedRectPath(ctx, -1.15, 0.3, 2.3, 2.1, 0.45, 0.45, 0.45, 0.45);
    ctx.fill();
    ctx.fillStyle = "#fff1b8";
    ctx.fillRect(-0.8, 0.55, 0.9, 0.65);
    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 0.7;
    roundedRectPath(ctx, -1.15, 0.3, 2.3, 2.1, 0.45, 0.45, 0.45, 0.45);
    ctx.stroke();

    // Crisp outer bag contour
    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 0.9;
    roundedRectPath(ctx, -4.4, -2.8, 8.8, 7.4, 1.2, 1.2, 2.0, 2.0);
    ctx.stroke();
  } else if (propKind === "servingTray") {
    // Dark walnut barista serving tray w/ ceramic stoneware latte cup, saucer & tiny latte art!
    // Tray underside rim
    ctx.fillStyle = "#523522";
    ctx.beginPath();
    ctx.ellipse(d * 1.0, -0.4, 7.0, 2.7, 0, 0, Math.PI * 2);
    ctx.fill();
    // Tray top deck
    ctx.fillStyle = "#7a5338";
    ctx.beginPath();
    ctx.ellipse(d * 1.0, -1.0, 6.7, 2.4, 0, 0, Math.PI * 2);
    ctx.fill();
    // NW lit walnut rim highlight
    ctx.strokeStyle = "#a67754";
    ctx.lineWidth = 0.75;
    ctx.beginPath();
    ctx.ellipse(d * 1.0, -1.0, 6.1, 2.0, 0, Math.PI * 1.0, Math.PI * 1.85);
    ctx.stroke();
    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 0.9;
    ctx.beginPath();
    ctx.ellipse(d * 1.0, -0.7, 6.9, 2.6, 0, 0, Math.PI * 2);
    ctx.stroke();

    // Ceramic saucer + stoneware latte cup
    const cupX = d * 1.2;
    ctx.fillStyle = "#ebe4d8";
    ctx.beginPath();
    ctx.ellipse(cupX, -1.5, 3.6, 1.35, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = p.inkSoft;
    ctx.lineWidth = 0.65;
    ctx.stroke();

    // Cup handle
    ctx.strokeStyle = "#f7f3eb";
    ctx.lineWidth = 1.0;
    ctx.beginPath();
    ctx.arc(cupX + d * 2.1, -3.2, 1.15, -Math.PI * 0.45, Math.PI * 0.45);
    ctx.stroke();

    // Ceramic latte mug body
    ctx.fillStyle = "#f9f5ee";
    roundedRectPath(ctx, cupX - 2.3, -5.0, 4.6, 3.6, 0.6, 0.6, 1.5, 1.5);
    ctx.fill();
    ctx.fillStyle = "#dcd3c4";
    ctx.fillRect(cupX + 0.6, -4.8, 1.6, 3.2);
    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 0.78;
    roundedRectPath(ctx, cupX - 2.3, -5.0, 4.6, 3.6, 0.6, 0.6, 1.5, 1.5);
    ctx.stroke();

    // Rich espresso crema & tiny white latte-art heart dot
    ctx.fillStyle = "#824e2d";
    ctx.beginPath();
    ctx.ellipse(cupX, -4.85, 2.0, 0.75, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#fff8ee";
    ctx.beginPath();
    ctx.arc(cupX - 0.2, -4.85, 0.52, 0, Math.PI * 2);
    ctx.fill();

    // Subtle rising latte steam curl
    if (!reducedMotion) {
      const sw = Math.sin(t * 3.4 + ph) * 1.0;
      ctx.strokeStyle = STEAM_MAIN;
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.moveTo(cupX, -6.0);
      ctx.quadraticCurveTo(cupX + sw, -8.4, cupX - sw * 0.5, -10.5);
      ctx.stroke();
    }
  }

  ctx.restore();
}

// ============================================================================
// 9. Cozy Pillow-Draped Sleeping Hair (Bedroom Bed Sleepers)
// ============================================================================

export function drawSleepingHairOnPillow25D(ctx, headX, headY, dirSign, pal, hairStyle) {
  const p = pal || FALLBACK_PALETTE;
  const hx = headX ?? 0;
  const hy = headY ?? 0;
  const d = (dirSign ?? 1) >= 0 ? 1 : -1;
  const hs = hairStyle || "short";

  ctx.save();
  ctx.lineJoin = "round";
  ctx.lineCap = "round";

  // 1) Soft pillow-spread side/back hair fanning gently onto the pillow
  if (hs === "wavy" || hs === "long" || hs === "twintails") {
    ctx.fillStyle = p.hairShade;
    ctx.beginPath();
    ctx.ellipse(hx - 7.8, hy + 2.4, 3.4, 5.4, 0.22, 0, Math.PI * 2);
    ctx.ellipse(hx + 7.8, hy + 2.4, 3.4, 5.4, -0.22, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = p.hair;
    ctx.beginPath();
    ctx.ellipse(hx - 8.1, hy + 1.8, 2.6, 4.4, 0.20, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = INK_SLEEP;
    ctx.lineWidth = 0.82;
    ctx.beginPath();
    ctx.ellipse(hx - 7.8, hy + 2.4, 3.4, 5.4, 0.22, Math.PI * 0.4, Math.PI * 1.55);
    ctx.stroke();
    ctx.beginPath();
    ctx.ellipse(hx + 7.8, hy + 2.4, 3.4, 5.4, -0.22, -Math.PI * 0.55, Math.PI * 0.6);
    ctx.stroke();
  } else if (hs === "bob") {
    ctx.fillStyle = p.hairShade;
    ctx.beginPath();
    ctx.ellipse(hx - 7.4, hy + 2.2, 2.9, 4.5, 0.18, 0, Math.PI * 2);
    ctx.ellipse(hx + 7.4, hy + 2.2, 2.9, 4.5, -0.18, 0, Math.PI * 2);
    ctx.fill();
  } else if (hs === "ponytail") {
    const side = -d;
    ctx.fillStyle = p.hairShade;
    ctx.beginPath();
    ctx.ellipse(hx + side * 8.4, hy + 1.6, 3.2, 5.2, side * 0.32, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = INK_SLEEP;
    ctx.lineWidth = 0.82;
    ctx.stroke();
  } else if (hs === "bun") {
    const bx = hx - d * 5.6;
    const by = hy - 6.6;
    ctx.fillStyle = p.hair;
    ctx.beginPath();
    ctx.arc(bx, by, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = p.hairHi;
    ctx.beginPath();
    ctx.arc(bx - 1.0, by - 1.0, 1.7, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = INK_SLEEP;
    ctx.lineWidth = 0.82;
    ctx.beginPath();
    ctx.arc(bx, by, 3.5, 0, Math.PI * 2);
    ctx.stroke();
  }

  // 2) Soft anime forehead cast shadow beneath feathered sleeping bangs (clears closed lashes at y = +1.35!)
  ctx.fillStyle = CAST_SHADOW_SOFT;
  ctx.beginPath();
  ctx.moveTo(hx - 8.8, hy - 0.8);
  ctx.quadraticCurveTo(hx + d * 0.8, hy - 3.2, hx + 8.8, hy - 0.8);
  ctx.quadraticCurveTo(hx + d * 0.6, hy - 1.8, hx - 8.8, hy - 0.8);
  ctx.closePath();
  ctx.fill();

  // 3) Soft anime sleeping crown with feathered bangs & cheek wisps
  const defineSleepCrown = () => {
    ctx.beginPath();
    if (hs === "fluffy") {
      ctx.moveTo(hx - 9.8, hy + 2.6);
      ctx.bezierCurveTo(hx - 11.4, hy - 2.6, hx - 9.8, hy - 8.4, hx - 5.8, hy - 9.4);
      ctx.quadraticCurveTo(hx - 2.6, hy - 11.4, hx, hy - 10.2);
      ctx.quadraticCurveTo(hx + 3.4, hy - 11.4, hx + 6.0, hy - 9.4);
      ctx.bezierCurveTo(hx + 10.0, hy - 8.4, hx + 11.4, hy - 2.6, hx + 9.8, hy + 2.6);
      ctx.lineTo(hx + 7.6, hy - 1.4);
      ctx.lineTo(hx + 4.4, hy - 0.4);
      ctx.lineTo(hx + 2.2, hy - 3.2);
      ctx.lineTo(hx, hy - 0.4);
      ctx.lineTo(hx - 2.6, hy - 3.2);
      ctx.lineTo(hx - 4.8, hy - 0.4);
      ctx.lineTo(hx - 7.6, hy - 1.4);
    } else if (hs === "spiky") {
      ctx.moveTo(hx - 9.6, hy + 2.0);
      ctx.quadraticCurveTo(hx - 10.6, hy - 4.2, hx - 7.2, hy - 8.4);
      ctx.lineTo(hx - 5.8, hy - 10.8);
      ctx.lineTo(hx - 2.6, hy - 9.4);
      ctx.lineTo(hx + 0.2, hy - 11.4);
      ctx.lineTo(hx + 3.0, hy - 9.4);
      ctx.lineTo(hx + 6.0, hy - 10.6);
      ctx.lineTo(hx + 7.4, hy - 8.2);
      ctx.quadraticCurveTo(hx + 10.6, hy - 4.2, hx + 9.6, hy + 2.0);
      ctx.lineTo(hx + 7.6, hy - 1.6);
      ctx.lineTo(hx + 4.0, hy - 0.6);
      ctx.lineTo(hx + 1.6, hy - 3.6);
      ctx.lineTo(hx - 0.6, hy - 0.5);
      ctx.lineTo(hx - 3.6, hy - 3.6);
      ctx.lineTo(hx - 7.2, hy - 1.6);
    } else {
      ctx.moveTo(hx - 9.8, hy + 3.8);
      ctx.bezierCurveTo(hx - 10.8, hy - 4.2, hx - 6.4, hy - 10.2, hx, hy - 10.2);
      ctx.bezierCurveTo(hx + 6.4, hy - 10.2, hx + 10.8, hy - 4.2, hx + 9.8, hy + 3.8);
      ctx.lineTo(hx + 8.0, hy + 2.4);
      ctx.lineTo(hx + 7.2, hy - 1.6);
      ctx.lineTo(hx + 4.4, hy - 0.6);
      ctx.lineTo(hx + 2.2, hy - 3.4);
      ctx.lineTo(hx + d * 0.5, hy - 0.4);
      ctx.lineTo(hx - 2.4, hy - 3.4);
      ctx.lineTo(hx - 4.8, hy - 0.6);
      ctx.lineTo(hx - 7.2, hy - 1.6);
      ctx.lineTo(hx - 8.0, hy + 2.4);
    }
    ctx.closePath();
  };

  ctx.fillStyle = p.hair;
  defineSleepCrown();
  ctx.fill();

  ctx.save();
  defineSleepCrown();
  ctx.clip();
  ctx.fillStyle = p.hairHi;
  ctx.beginPath();
  ctx.ellipse(hx - 3.6, hy - 5.6, 5.6, 4.4, -0.25, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = p.hairShade;
  ctx.beginPath();
  ctx.ellipse(hx + 6.2, hy - 2.0, 4.8, 6.4, 0.2, 0, Math.PI * 2);
  ctx.fill();
  drawGlossyHairSheen(ctx, hx, hy + 0.5, p);
  ctx.restore();

  ctx.strokeStyle = INK_SLEEP;
  ctx.lineWidth = 0.86;
  defineSleepCrown();
  ctx.stroke();

  ctx.restore();
}

// ============================================================================
// Illustrated Manga 2.5D Character Sheet Roster & Deterministic Role Mapping
// ============================================================================

export const OFFICE_25D_CHARACTER_IDS = Object.freeze([
  "coder_m",
  "designer_f",
  "scientist_f",
  "strategist_m",
  "musician_f",
  "mentor_f",
  "maker_m",
  "runner_m",
  "barista_m",
  "barista_f",
  "explorer_f",
  "tech_m",
  "resident_maid_f",
  "resident_postman_m",
]);

const VALID_CHARACTER_ID_SET = new Set(OFFICE_25D_CHARACTER_IDS);

const MALE_EMPLOYEE_SHEETS = Object.freeze([
  "coder_m",
  "strategist_m",
  "maker_m",
  "runner_m",
  "barista_m",
  "tech_m",
]);

const FEMALE_EMPLOYEE_SHEETS = Object.freeze([
  "designer_f",
  "scientist_f",
  "musician_f",
  "mentor_f",
  "barista_f",
  "explorer_f",
]);

const EMPLOYEE_SHEETS = Object.freeze([
  ...MALE_EMPLOYEE_SHEETS,
  ...FEMALE_EMPLOYEE_SHEETS,
]);

const RESIDENT_SHEET_MAP = Object.freeze({
  "resident:tavern_keeper": "barista_m",
  "resident:guild_maid": "resident_maid_f",
  "resident:postman": "resident_postman_m",
});

// Primary archetype + same-gender compatible variety pool for each of the 20 citizen roles
const ROLE_SHEET_POOLS = Object.freeze({
  coder:        Object.freeze(["coder_m", "tech_m", "strategist_m", "maker_m"]),
  doctor:       Object.freeze(["scientist_f", "mentor_f", "explorer_f"]),
  chef:         Object.freeze(["barista_m", "maker_m", "strategist_m"]),
  artist:       Object.freeze(["designer_f", "musician_f", "barista_f"]),
  scientist:    Object.freeze(["scientist_f", "mentor_f", "designer_f"]),
  astronaut:    Object.freeze(["tech_m", "coder_m", "runner_m"]),
  barista:      Object.freeze(["barista_f", "designer_f", "mentor_f"]),
  detective:    Object.freeze(["strategist_m", "coder_m", "tech_m"]),
  musician:     Object.freeze(["musician_f", "designer_f", "explorer_f"]),
  firefighter:  Object.freeze(["runner_m", "maker_m", "tech_m"]),
  teacher:      Object.freeze(["mentor_f", "scientist_f", "barista_f"]),
  gardener:     Object.freeze(["maker_m", "barista_m", "runner_m"]),
  photographer: Object.freeze(["musician_f", "designer_f", "explorer_f"]),
  courier:      Object.freeze(["runner_m", "maker_m", "coder_m"]),
  wizard:       Object.freeze(["explorer_f", "scientist_f", "musician_f"]),
  athlete:      Object.freeze(["runner_m", "coder_m", "tech_m"]),
  pilot:        Object.freeze(["explorer_f", "mentor_f", "musician_f"]),
  mechanic:     Object.freeze(["maker_m", "tech_m", "coder_m"]),
  baker:        Object.freeze(["designer_f", "barista_f", "mentor_f"]),
  ninja:        Object.freeze(["tech_m", "runner_m", "strategist_m"]),
});

function fnv1a32(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

/**
 * Deterministically resolves any employee or studio resident actor to one of the
 * 14 illustrated manga character sheet IDs (`OFFICE_25D_CHARACTER_IDS`).
 *
 * - Residents always map 1:1 to their dedicated signature sheets.
 * - All 20 citizen roles map cleanly across the 12 employee archetypes.
 * - Multiple employees sharing the same role diversify deterministically across
 *   same-gender compatible archetypes when `roleDuplicateIndex > 0` (set via
 *   `assignDistinctCharacterSheets25D`), avoiding clone teams.
 */
export function resolveCharacterSheetId25D(actor) {
  if (!actor || typeof actor !== "object") return "coder_m";

  // 1. Explicit override if valid
  if (typeof actor.sheetId === "string" && VALID_CHARACTER_ID_SET.has(actor.sheetId)) {
    return actor.sheetId;
  }

  // 2. Studio residents (always exact 1:1)
  const actorId = typeof actor.id === "string" ? actor.id : "";
  if (actorId && RESIDENT_SHEET_MAP[actorId]) {
    return RESIDENT_SHEET_MAP[actorId];
  }
  if (actor.kind === "resident") {
    if (actor.roleId === "barista" || actor.heldProp === "servingTray") return "barista_m";
    if (actor.heldProp === "mailBag" || actor.roleId === "courier") return "resident_postman_m";
    return "resident_maid_f";
  }

  // 3. Citizen role pool lookup (supports `actor.roleId`, `actor.role`, or `pixel:<role>:<color>` in `actor.avatar`)
  let roleId = typeof actor.roleId === "string"
    ? actor.roleId
    : (typeof actor.role === "string" ? actor.role : "");
  if (!roleId && typeof actor.avatar === "string") {
    const m = /^pixel:([a-z]+):([a-z]+)$/.exec(actor.avatar);
    if (m) roleId = m[1];
  }

  const pool = roleId ? ROLE_SHEET_POOLS[roleId] : null;
  if (pool && pool.length > 0) {
    // Explicit duplicate index (assigned across a squad sharing a role via `assignDistinctCharacterSheets25D`)
    const dupIdx = Number.isInteger(actor.roleDuplicateIndex) && actor.roleDuplicateIndex > 0
      ? actor.roleDuplicateIndex
      : 0;
    return pool[dupIdx % pool.length];
  }

  // 4. Deterministic hash fallback respecting gender when roleId is unknown/missing
  const seedKey = actorId || (typeof actor.name === "string" && actor.name) || String(actor.seed ?? 0);
  const h = fnv1a32(seedKey);
  if (actor.gender === "female") {
    return FEMALE_EMPLOYEE_SHEETS[h % FEMALE_EMPLOYEE_SHEETS.length];
  }
  if (actor.gender === "male") {
    return MALE_EMPLOYEE_SHEETS[h % MALE_EMPLOYEE_SHEETS.length];
  }
  return EMPLOYEE_SHEETS[h % EMPLOYEE_SHEETS.length];
}

/**
 * Optional roster helper: marks `roleDuplicateIndex` on employees sharing the same `roleId`
 * so teams with several identical roles (e.g. 4 coders) automatically spread across distinct
 * compatible illustrated character sheets. Accepts any Array or Iterable (e.g. `Map.values()`).
 */
export function assignDistinctCharacterSheets25D(actors) {
  if (!actors || typeof actors[Symbol.iterator] !== "function") return;
  const roleCounts = new Map();
  for (const a of actors) {
    if (!a || a.kind === "resident" || (typeof a.id === "string" && a.id.startsWith("resident:"))) {
      continue;
    }
    const r = a.roleId || a.role || "";
    if (!r) continue;
    const count = roleCounts.get(r) || 0;
    a.roleDuplicateIndex = count;
    roleCounts.set(r, count + 1);
  }
}
