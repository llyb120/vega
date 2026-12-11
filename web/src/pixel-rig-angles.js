// Lightweight color & directional lighting helpers (zero 64×64 pixel-grid allocation).

export function shadeHex(hex, amount) {
  const clean = /^#[0-9a-fA-F]{6}$/.test(hex || "") ? hex : "#3878fb";
  const n = parseInt(clean.slice(1), 16);
  const t = amount < 0 ? 0 : 255;
  const k = Math.abs(amount);
  const r = Math.round(((n >> 16) & 255) + (t - ((n >> 16) & 255)) * k);
  const g = Math.round(((n >> 8) & 255) + (t - ((n >> 8) & 255)) * k);
  const b = Math.round((n & 255) + (t - (n & 255)) * k);
  return "#" + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1);
}

export function mixHex(hexA, weightA, hexB) {
  const cleanA = /^#[0-9a-fA-F]{6}$/.test(hexA || "") ? hexA : "#3878fb";
  const cleanB = /^#[0-9a-fA-F]{6}$/.test(hexB || "") ? hexB : "#1a2138";
  const a = parseInt(cleanA.slice(1), 16);
  const b = parseInt(cleanB.slice(1), 16);
  const wb = 1 - weightA;
  const r = Math.round(((a >> 16) & 255) * weightA + ((b >> 16) & 255) * wb);
  const g = Math.round(((a >> 8) & 255) * weightA + ((b >> 8) & 255) * wb);
  const bl = Math.round((a & 255) * weightA + (b & 255) * wb);
  return "#" + ((1 << 24) | (r << 16) | (g << 8) | bl).toString(16).slice(1);
}

const SHADABLE_KEYS = ["A", "a", "d", "S", "s", "P", "m", "H", "h", "k", "N", "n", "B", "b", "w", "G", "g"];

export function shadePaletteForAngle(paletteMap, angle = "front") {
  if (!angle || angle === "front") return paletteMap;
  const shift = angle === "side" ? -0.055 : angle === "back" ? -0.115 : 0;
  if (!shift) return paletteMap;
  const out = { ...paletteMap };
  for (const key of SHADABLE_KEYS) {
    const val = out[key];
    if (typeof val === "string" && /^#[0-9a-fA-F]{6}$/.test(val)) {
      out[key] = shadeHex(val, shift);
    }
  }
  return out;
}
