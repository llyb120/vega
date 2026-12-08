// Shared deterministic A+B hybrid outer-office placement & wall-style planner.
// Pure ESM with zero DOM or Three.js dependencies so 2.5D, 3D, and Node tests share identical logic.

export const OUTER_PLACEMENT_MODES = Object.freeze(["interior", "north_edge", "nw_corner"]);

const OUTER_PLACEMENT_LABELS = Object.freeze({
  interior: "中庭大平层",
  north_edge: "北向临窗翼",
  nw_corner: "西北转角套件",
});

/** Deterministic 32-bit FNV-1a string hash matching `shared/office-layout.ts`. */
function hashString(input) {
  let h = 2166136261 >>> 0;
  const s = String(input ?? "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * Resolve deterministic A+B hybrid outer-office placement for a given `OfficeLayout`.
 *
 * Placement modes:
 *   - `interior` ("中庭大平层"): surrounded on all 4 sides by neighboring indoor office wings
 *   - `north_edge` ("北向临窗翼"): north facade is an extended panoramic exterior curtain wall; W/E/S are indoor
 *   - `nw_corner` ("西北转角套件"): north & west facades are extended exterior curtain walls; E/S are indoor
 */
export function resolveOuterPlacement(layout) {
  const seedHash = Number.isFinite(layout?.seedHash)
    ? (layout.seedHash >>> 0)
    : hashString(`${layout?.groupId || "default"}:${layout?.layoutSeed || 0}`);

  // Avalanche bit-mix independent of `seedHash % 16` (which chooses archetype × theme)
  const mixed = Math.imul(((seedHash >>> 4) ^ (seedHash >>> 13) ^ 0x9e3779b1) >>> 0, 0x85ebca6b) >>> 0;

  let mode;
  const explicit = layout?.outerPlacementMode;
  const globalOverride = typeof globalThis !== "undefined" ? globalThis.__VEGA_OUTER_MODE__ : undefined;
  if (typeof explicit === "string" && OUTER_PLACEMENT_MODES.includes(explicit)) {
    mode = explicit;
  } else if (typeof globalOverride === "string" && OUTER_PLACEMENT_MODES.includes(globalOverride)) {
    mode = globalOverride;
  } else {
    mode = OUTER_PLACEMENT_MODES[mixed % 3];
  }

  return Object.freeze({
    mode,
    label: OUTER_PLACEMENT_LABELS[mode],
    northExterior: mode !== "interior",
    westExterior: mode === "nw_corner",
    eastInterior: true,
    southInterior: true,
    themeId: layout?.themeId || "nordic",
    exteriorView: layout?.exteriorView || "city",
    seed: seedHash >>> 0,
    variants: Object.freeze({
      north: (mixed >>> 2) & 3,
      west: (mixed >>> 4) & 3,
      east: (mixed >>> 6) & 3,
      south: (mixed >>> 8) & 3,
      seNotch: (mixed >>> 10) & 3,
    }),
  });
}

/**
 * Derive wall architectural style and weather visibility flags from a resolved placement.
 */
export function getOuterWallStyle(placement) {
  const northExterior = Boolean(placement?.northExterior);
  const westExterior = Boolean(placement?.westExterior);
  return Object.freeze({
    north: northExterior ? "exterior" : "interior_partition",
    west: westExterior ? "exterior" : "interior_partition",
    allowNorthWeather: northExterior,
    allowWestWeather: westExterior,
  });
}
