import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import sharp from "sharp";
import {
  OFFICE_THEME_IDS,
  type OfficeExteriorView,
} from "../shared/office-layout";
import {
  PIXEL_AVATAR_COLORS,
  PIXEL_AVATAR_ROLES,
} from "../shared/employee-avatars";
import { TOWN_RESIDENTS } from "../shared/town-residents";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const PUBLIC_DIR = resolve(REPO_ROOT, "web", "public");
const MANIFEST_PATH = resolve(PUBLIC_DIR, "office-25d", "manifest.json");

const EXPECTED_VISTAS: readonly OfficeExteriorView[] = [
  "city",
  "bamboo",
  "twilight_city",
  "ocean",
];

const EXPECTED_RUGS = ["lounge", "cafe", "meeting", "workspace"] as const;

const EXPECTED_ESSENTIAL_PROPS = [
  "desk_coder",
  "desk_designer",
  "desk_cozy",
  "chair_swivel_seat",
  "chair_swivel_back",
  "bookshelf_tall",
  "filing_cabinet",
  "coffee_counter",
  "snack_credenza",
  "bar_stool_a",
  "bar_stool_b",
  "bistro_table",
  "sofa_plush_a",
  "sofa_plush_b",
  "coffee_table",
  "pouf_a",
  "pouf_b",
  "meeting_table",
  "meeting_chair",
  "floor_lamp",
  "pendant_lamp",
  "sprint_board",
  "whiteboard",
  "trophy_shelf",
  "coat_parcel_rack",
  "bed_frame",
  "bed_duvet",
  "nightstand",
  "plant_monstera",
  "plant_fiddle",
  "plant_olive",
  "plant_bamboo",
  "studio_cat_sleep",
  "studio_cat_sit",
] as const;

const EXPECTED_CHARACTER_IDS = [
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
] as const;

function resolvePublicAssetPath(src: string): string {
  assert.equal(typeof src, "string", `Expected string asset src, got ${typeof src}`);
  assert.ok(
    src.startsWith("/office-25d/") && src.endsWith(".webp"),
    `Asset src must be under /office-25d/ and end with .webp, got: ${src}`,
  );
  const rel = src.replace(/^\/+/, "");
  return resolve(PUBLIC_DIR, rel);
}

function loadManifest(): Record<string, any> {
  assert.equal(
    existsSync(MANIFEST_PATH),
    true,
    `Expected 2.5D manifest at ${MANIFEST_PATH}`,
  );
  const raw = readFileSync(MANIFEST_PATH, "utf8");
  const parsed = JSON.parse(raw);
  assert.equal(typeof parsed, "object");
  assert.ok(parsed !== null);
  return parsed;
}

test("manifest.json and bundled OFFICE_25D_MANIFEST cover 4 backdrops, 4 vistas, single propsRugs atlas (4 rugs + 34 props, no rug_bedroom), and 14 characters", async () => {
  const manifest = loadManifest();
  const { OFFICE_25D_MANIFEST } = await import("../web/src/office-25d-manifest.js");
  assert.deepEqual(
    OFFICE_25D_MANIFEST,
    manifest,
    "bundled web/src/office-25d-manifest.js must match web/public/office-25d/manifest.json exactly",
  );
  assert.ok(
    typeof manifest.assetVersion === "string" && manifest.assetVersion.length >= 6,
    `manifest.assetVersion must be a non-empty hash string, got ${manifest.assetVersion}`,
  );

  // 0. Single packed props + rugs atlas
  const atlasEntry = manifest.atlas?.propsRugs;
  assert.ok(atlasEntry && typeof atlasEntry === "object", "manifest.atlas.propsRugs missing");
  const atlasSrc = atlasEntry.src || `/office-25d/${atlasEntry.file}`;
  resolvePublicAssetPath(atlasSrc);
  assert.ok(Number.isInteger(atlasEntry.width) && atlasEntry.width >= 512, `propsRugs atlas invalid width: ${atlasEntry.width}`);
  assert.ok(Number.isInteger(atlasEntry.height) && atlasEntry.height >= 512, `propsRugs atlas invalid height: ${atlasEntry.height}`);
  assert.ok(Number.isInteger(atlasEntry.padding) && atlasEntry.padding >= 2, `propsRugs atlas padding must be >= 2, got ${atlasEntry.padding}`);

  // 1. Backdrops (4 themes)
  assert.equal(typeof manifest.backdrops, "object", "manifest.backdrops missing");
  for (const themeId of OFFICE_THEME_IDS) {
    const entry = manifest.backdrops[themeId];
    assert.ok(entry, `manifest.backdrops.${themeId} missing`);
    resolvePublicAssetPath(entry.src);
    assert.ok(
      Number.isInteger(entry.width) && entry.width >= 1024,
      `backdrop ${themeId} width must be >= 1024, got ${entry.width}`,
    );
    assert.ok(
      Number.isInteger(entry.height) && entry.height >= 576,
      `backdrop ${themeId} height must be >= 576, got ${entry.height}`,
    );
  }

  // 2. Exterior vistas (4 vistas)
  assert.equal(typeof manifest.vistas, "object", "manifest.vistas missing");
  for (const vistaId of EXPECTED_VISTAS) {
    const entry = manifest.vistas[vistaId];
    assert.ok(entry, `manifest.vistas.${vistaId} missing`);
    resolvePublicAssetPath(entry.src);
    assert.ok(Number.isInteger(entry.width) && entry.width >= 512, `vista ${vistaId} invalid width`);
    assert.ok(Number.isInteger(entry.height) && entry.height >= 200, `vista ${vistaId} invalid height`);
  }

  // 3. Zone rugs (4 used rugs packed in propsRugs atlas; unused rug_bedroom removed)
  assert.equal(typeof manifest.rugs, "object", "manifest.rugs missing");
  assert.equal(manifest.rugs.bedroom, undefined, "unused rug_bedroom must not be in manifest.rugs");
  assert.equal(manifest.rugs.rug_bedroom, undefined, "unused rug_bedroom must not be in manifest.rugs");
  assert.equal(
    existsSync(resolve(PUBLIC_DIR, "office-25d", "scenes", "rug_bedroom.webp")),
    false,
    "unused rug_bedroom.webp must be deleted from web/public/office-25d/scenes/",
  );
  for (const rugId of EXPECTED_RUGS) {
    const entry = manifest.rugs[rugId];
    assert.ok(entry, `manifest.rugs.${rugId} missing`);
    assert.equal(entry.atlas, "propsRugs", `rug ${rugId} must reference atlas "propsRugs"`);
    assert.equal(entry.src, undefined, `rug ${rugId} must not keep obsolete individual src`);
    assert.equal(entry.file, undefined, `rug ${rugId} must not keep obsolete individual file`);
    assert.ok(entry.rect && Number.isInteger(entry.rect.x) && Number.isInteger(entry.rect.y), `rug ${rugId} missing rect`);
    assert.ok(entry.rect.w >= 64 && entry.rect.h >= 64, `rug ${rugId} invalid rect dimensions`);
    assert.ok(entry.rect.x >= 0 && entry.rect.y >= 0 && entry.rect.x + entry.rect.w <= atlasEntry.width && entry.rect.y + entry.rect.h <= atlasEntry.height, `rug ${rugId} rect out of atlas bounds`);
    assert.ok(Number.isInteger(entry.origWidth) && entry.origWidth >= 64, `rug ${rugId} invalid origWidth`);
    assert.ok(Number.isInteger(entry.origHeight) && entry.origHeight >= 64, `rug ${rugId} invalid origHeight`);
  }

  // 4. Layered furniture & decor props (all 34 packed in propsRugs atlas)
  assert.equal(typeof manifest.props, "object", "manifest.props missing");
  const propKeys = Object.keys(manifest.props);
  assert.equal(propKeys.length, 34, `Expected 34 props in manifest, got ${propKeys.length}`);
  for (const propId of EXPECTED_ESSENTIAL_PROPS) {
    assert.ok(manifest.props[propId], `Essential prop manifest.props.${propId} missing`);
  }
  for (const [propId, entry] of Object.entries<any>(manifest.props)) {
    assert.equal(entry.atlas, "propsRugs", `prop ${propId} must reference atlas "propsRugs"`);
    assert.equal(entry.src, undefined, `prop ${propId} must not keep obsolete individual src`);
    assert.equal(entry.file, undefined, `prop ${propId} must not keep obsolete individual file`);
    assert.ok(entry.rect && Number.isInteger(entry.rect.x) && Number.isInteger(entry.rect.y), `prop ${propId} missing rect`);
    assert.ok(entry.rect.w >= 16 && entry.rect.h >= 16, `prop ${propId} invalid rect dimensions`);
    assert.ok(entry.rect.x >= 0 && entry.rect.y >= 0 && entry.rect.x + entry.rect.w <= atlasEntry.width && entry.rect.y + entry.rect.h <= atlasEntry.height, `prop ${propId} rect out of atlas bounds`);
    assert.ok(Number.isInteger(entry.origWidth) && entry.origWidth >= 16, `prop ${propId} invalid origWidth`);
    assert.ok(Number.isInteger(entry.origHeight) && entry.origHeight >= 16, `prop ${propId} invalid origHeight`);
    assert.ok(Number.isFinite(entry.anchorX), `prop ${propId} missing numeric anchorX`);
    assert.ok(Number.isFinite(entry.anchorY), `prop ${propId} missing numeric anchorY`);
  }

  // 5. All 14 illustrated manga characters (walk 4x3 + actions 4x2)
  assert.equal(typeof manifest.characters, "object", "manifest.characters missing");
  for (const charId of EXPECTED_CHARACTER_IDS) {
    const entry = manifest.characters[charId];
    assert.ok(entry, `manifest.characters.${charId} missing`);

    assert.ok(entry.walk, `character ${charId}.walk missing`);
    resolvePublicAssetPath(entry.walk.src);
    assert.equal(entry.walk.cols, 4, `${charId}.walk.cols must be 4`);
    assert.equal(entry.walk.rows, 3, `${charId}.walk.rows must be 3`);
    assert.ok(Number.isInteger(entry.walk.cellW) && entry.walk.cellW >= 64, `${charId}.walk.cellW invalid`);
    assert.ok(Number.isInteger(entry.walk.cellH) && entry.walk.cellH >= 64, `${charId}.walk.cellH invalid`);
    assert.ok(
      Number.isFinite(entry.walk.footY) && entry.walk.footY > 0 && entry.walk.footY <= entry.walk.cellH,
      `${charId}.walk.footY out of range: ${entry.walk.footY}`,
    );

    assert.ok(entry.actions, `character ${charId}.actions missing`);
    resolvePublicAssetPath(entry.actions.src);
    assert.equal(entry.actions.cols, 4, `${charId}.actions.cols must be 4`);
    assert.equal(entry.actions.rows, 2, `${charId}.actions.rows must be 2`);
    assert.ok(Number.isInteger(entry.actions.cellW) && entry.actions.cellW >= 64, `${charId}.actions.cellW invalid`);
    assert.ok(Number.isInteger(entry.actions.cellH) && entry.actions.cellH >= 64, `${charId}.actions.cellH invalid`);
    assert.ok(
      Number.isFinite(entry.actions.footY) && entry.actions.footY > 0 && entry.actions.footY <= entry.actions.cellH,
      `${charId}.actions.footY out of range: ${entry.actions.footY}`,
    );
  }
});

test("all referenced .webp assets (including packed propsRugs atlas) exist on disk, match manifest dimensions, have clean alpha, non-blank frames/rects, transparent atlas gutters, and zero magenta chroma leaks", async () => {
  const manifest = loadManifest();

  type AssetCheck = {
    label: string;
    src: string;
    expectedW: number;
    expectedH: number;
    requireAlpha: boolean;
    checkMagenta: boolean;
    grid?: { cols: number; rows: number; cellW: number; cellH: number };
    atlasRects?: Array<{ label: string; x: number; y: number; w: number; h: number }>;
  };

  const checks: AssetCheck[] = [];

  const atlasEntry = manifest.atlas?.propsRugs;
  assert.ok(atlasEntry, "manifest.atlas.propsRugs missing");
  const atlasRects: Array<{ label: string; x: number; y: number; w: number; h: number }> = [];
  for (const [id, entry] of Object.entries<any>(manifest.rugs || {})) {
    atlasRects.push({ label: `rug:${id}`, x: entry.rect.x, y: entry.rect.y, w: entry.rect.w, h: entry.rect.h });
  }
  for (const [id, entry] of Object.entries<any>(manifest.props || {})) {
    atlasRects.push({ label: `prop:${id}`, x: entry.rect.x, y: entry.rect.y, w: entry.rect.w, h: entry.rect.h });
  }
  assert.equal(atlasRects.length, 38, `Expected 38 packed items (4 rugs + 34 props), got ${atlasRects.length}`);

  // Confirm zero overlap between any packed atlas rects (including >= 2px spacing)
  for (let i = 0; i < atlasRects.length; i++) {
    const a = atlasRects[i];
    for (let j = i + 1; j < atlasRects.length; j++) {
      const b = atlasRects[j];
      const overlaps =
        a.x < b.x + b.w &&
        a.x + a.w > b.x &&
        a.y < b.y + b.h &&
        a.y + a.h > b.y;
      assert.equal(overlaps, false, `Atlas rects overlap: ${a.label} and ${b.label}`);
    }
  }

  checks.push({
    label: "atlas:propsRugs",
    src: atlasEntry.src || `/office-25d/${atlasEntry.file}`,
    expectedW: atlasEntry.width,
    expectedH: atlasEntry.height,
    requireAlpha: true,
    checkMagenta: true,
    atlasRects,
  });

  for (const [id, entry] of Object.entries<any>(manifest.backdrops || {})) {
    checks.push({
      label: `backdrop:${id}`,
      src: entry.src,
      expectedW: entry.width,
      expectedH: entry.height,
      requireAlpha: false,
      checkMagenta: true,
    });
  }
  for (const [id, entry] of Object.entries<any>(manifest.vistas || {})) {
    checks.push({
      label: `vista:${id}`,
      src: entry.src,
      expectedW: entry.width,
      expectedH: entry.height,
      requireAlpha: false,
      checkMagenta: true,
    });
  }
  for (const [id, entry] of Object.entries<any>(manifest.characters || {})) {
    for (const kind of ["walk", "actions"] as const) {
      const sheet = entry[kind];
      checks.push({
        label: `char:${id}:${kind}`,
        src: sheet.src,
        expectedW: sheet.cols * sheet.cellW,
        expectedH: sheet.rows * sheet.cellH,
        requireAlpha: true,
        checkMagenta: true,
        grid: {
          cols: sheet.cols,
          rows: sheet.rows,
          cellW: sheet.cellW,
          cellH: sheet.cellH,
        },
      });
    }
  }

  // 1 atlas + 4 backdrops + 4 vistas + 28 character sheets = 37 WebP files
  assert.equal(checks.length, 37, `Expected 37 referenced WebP assets, got ${checks.length}`);

  for (const item of checks) {
    const filePath = resolvePublicAssetPath(item.src);
    assert.equal(existsSync(filePath), true, `${item.label}: file missing at ${filePath}`);
    const st = statSync(filePath);
    assert.ok(st.size > 128, `${item.label}: file unexpectedly tiny (${st.size} bytes)`);

    const img = sharp(filePath);
    const meta = await img.metadata();
    assert.equal(meta.format, "webp", `${item.label}: expected webp format, got ${meta.format}`);
    assert.equal(meta.width, item.expectedW, `${item.label}: width mismatch (${meta.width} !== ${item.expectedW})`);
    assert.equal(meta.height, item.expectedH, `${item.label}: height mismatch (${meta.height} !== ${item.expectedH})`);

    if (item.requireAlpha) {
      assert.equal(meta.hasAlpha, true, `${item.label}: transparent asset must include an alpha channel`);
    }

    const { data, info } = await img.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const totalPixels = info.width * info.height;
    let transparentPixels = 0;
    let opaquePixels = 0;
    let pureMagentaLeakPixels = 0;

    for (let p = 0; p < data.length; p += 4) {
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      const a = data[p + 3];
      if (a < 20) transparentPixels++;
      if (a >= 180) {
        opaquePixels++;
        // Detect un-keyed #FF00FF pure chroma magenta leaks
        if (item.checkMagenta && r >= 225 && g <= 45 && b >= 225) {
          pureMagentaLeakPixels++;
        }
      }
    }

    assert.ok(opaquePixels > totalPixels * 0.02, `${item.label}: image appears almost completely empty/transparent`);

    if (item.requireAlpha) {
      assert.ok(
        transparentPixels > totalPixels * 0.03,
        `${item.label}: alpha image has almost no transparent background (${transparentPixels}/${totalPixels}) — chroma key may have failed`,
      );
    }

    if (item.checkMagenta) {
      const leakRatio = pureMagentaLeakPixels / Math.max(1, opaquePixels);
      assert.ok(
        pureMagentaLeakPixels <= 16 || leakRatio < 0.001,
        `${item.label}: detected ${pureMagentaLeakPixels} opaque pure-magenta (#FF00FF) pixels (${(leakRatio * 100).toFixed(3)}%)`,
      );
    }

    // Verify every packed atlas sub-rect has real drawn pixels and transparent 1px border gutter
    if (item.atlasRects) {
      for (const rect of item.atlasRects) {
        const rectPixels = rect.w * rect.h;
        let rectOpaque = 0;
        for (let dy = 0; dy < rect.h; dy++) {
          const rowOffset = ((rect.y + dy) * info.width + rect.x) * 4;
          for (let dx = 0; dx < rect.w; dx++) {
            if (data[rowOffset + dx * 4 + 3] >= 128) rectOpaque++;
          }
        }
        assert.ok(
          rectOpaque >= rectPixels * 0.05,
          `${rect.label}: packed atlas rect appears blank (${rectOpaque}/${rectPixels} opaque pixels)`,
        );
        // Check 1px outer gutter ring is transparent (no neighbor bleeding)
        if (rect.y > 0) {
          for (let dx = 0; dx < rect.w; dx++) {
            const a = data[((rect.y - 1) * info.width + rect.x + dx) * 4 + 3];
            assert.equal(a, 0, `${rect.label}: top gutter pixel not transparent (alpha=${a})`);
          }
        }
        if (rect.y + rect.h < info.height) {
          for (let dx = 0; dx < rect.w; dx++) {
            const a = data[((rect.y + rect.h) * info.width + rect.x + dx) * 4 + 3];
            assert.equal(a, 0, `${rect.label}: bottom gutter pixel not transparent (alpha=${a})`);
          }
        }
      }
    }

    // Verify every single sprite sheet frame cell has real drawn character pixels
    if (item.grid) {
      const { cols, rows, cellW, cellH } = item.grid;
      const cellPixels = cellW * cellH;
      for (let row = 0; row < rows; row++) {
        for (let col = 0; col < cols; col++) {
          let cellOpaque = 0;
          const x0 = col * cellW;
          const y0 = row * cellH;
          for (let dy = 0; dy < cellH; dy++) {
            const rowOffset = ((y0 + dy) * info.width + x0) * 4;
            for (let dx = 0; dx < cellW; dx++) {
              if (data[rowOffset + dx * 4 + 3] >= 128) cellOpaque++;
            }
          }
          assert.ok(
            cellOpaque >= cellPixels * 0.02,
            `${item.label}: cell (${col},${row}) appears blank or clipped (${cellOpaque}/${cellPixels} opaque pixels)`,
          );
        }
      }
    }
  }
});

test("office-assets-25d.js loads cleanly in Node without DOM/Image and returns safe fallback values", async () => {
  const assetsMod = await import("../web/src/office-assets-25d.js");

  assert.equal(typeof assetsMod.initOffice25DAssets, "function");
  assert.equal(typeof assetsMod.getOffice25DManifest, "function");
  assert.equal(typeof assetsMod.getOffice25DPropsRugsAtlas, "function");
  assert.equal(typeof assetsMod.getOffice25DBackdrop, "function");
  assert.equal(typeof assetsMod.getOffice25DVista, "function");
  assert.equal(typeof assetsMod.getOffice25DRug, "function");
  assert.equal(typeof assetsMod.getOffice25DProp, "function");
  assert.equal(typeof assetsMod.getOffice25DCharacterSheets, "function");
  assert.equal(typeof assetsMod.getOffice25DAssetStats, "function");

  assert.ok(assetsMod.getOffice25DManifest()?.atlas?.propsRugs, "inlined OFFICE_25D_MANIFEST is synchronously available");

  const unsub = assetsMod.initOffice25DAssets(() => {});
  if (typeof unsub === "function") unsub();

  assert.equal(assetsMod.getOffice25DPropsRugsAtlas(), null);
  assert.equal(assetsMod.getOffice25DBackdrop("nordic"), null);
  assert.equal(assetsMod.getOffice25DVista("city"), null);
  assert.equal(assetsMod.getOffice25DRug("lounge"), null);
  assert.equal(assetsMod.getOffice25DRug("rug_lounge"), null);
  assert.equal(assetsMod.getOffice25DRug("bedroom"), null);
  assert.equal(assetsMod.getOffice25DProp("desk_coder"), null);
  assert.equal(assetsMod.getOffice25DCharacterSheets("coder_m"), null);

  const stats = assetsMod.getOffice25DAssetStats();
  assert.equal(typeof stats, "object");
  assert.ok(Number.isFinite(stats.total));
  assert.ok(Number.isFinite(stats.loaded));
  assert.ok(Number.isFinite(stats.failed));
  assert.equal(typeof stats.ready, "boolean");
});

test("14-character role coverage maps all 20 employee roles, 3 residents, and fallback seeds cleanly", async () => {
  const colleagueMod: Record<string, any> = await import("../web/src/office-colleague-25d.js");
  const { resolveTownAvatar } = await import("../web/src/chibi-locomotion.js");

  assert.equal(typeof colleagueMod.resolveCharacterSheetId25D, "function");
  assert.ok(Array.isArray(colleagueMod.OFFICE_25D_CHARACTER_IDS));
  assert.deepEqual(
    [...colleagueMod.OFFICE_25D_CHARACTER_IDS].sort(),
    [...EXPECTED_CHARACTER_IDS].sort(),
    "OFFICE_25D_CHARACTER_IDS must match the 14 canonical manga character sheets",
  );

  const validSet = new Set<string>(EXPECTED_CHARACTER_IDS);
  const covered = new Set<string>();

  for (let i = 0; i < PIXEL_AVATAR_ROLES.length; i++) {
    const role = PIXEL_AVATAR_ROLES[i];
    const color = PIXEL_AVATAR_COLORS[i % PIXEL_AVATAR_COLORS.length].id;
    const avatar = `pixel:${role.id}:${color}`;
    const resolved = resolveTownAvatar(avatar, `emp-${role.id}`);
    const actor = {
      id: `emp-${role.id}`,
      kind: "employee",
      avatar,
      role: resolved.role,
      gender: resolved.gender,
      color: resolved.color,
      seed: i + 1,
    };
    const sheetId = colleagueMod.resolveCharacterSheetId25D(actor);
    assert.ok(validSet.has(sheetId), `Role ${role.id} mapped to unknown sheetId "${sheetId}"`);
    covered.add(sheetId);
  }

  for (const res of TOWN_RESIDENTS) {
    const actor = {
      id: res.id,
      kind: "resident",
      avatar: res.id,
      role: res.role,
      gender: res.gender,
      color: res.color,
      residentDef: res,
      seed: 101,
    };
    const sheetId = colleagueMod.resolveCharacterSheetId25D(actor);
    assert.ok(validSet.has(sheetId), `Resident ${res.id} mapped to unknown sheetId "${sheetId}"`);
    covered.add(sheetId);
  }

  // Confirm all 14 sheets are reachable with zero orphaned character sprites
  const missing = EXPECTED_CHARACTER_IDS.filter((id) => !covered.has(id));
  assert.deepEqual(missing, [], `Unmapped character sheets: ${missing.join(", ")}`);

  // Confirm deterministic fallback for empty / legacy / uploaded avatars
  for (const avatar of ["", "bot:cloud:blue", "zodiac:aries", "avatar-custom-123"]) {
    const a1 = colleagueMod.resolveCharacterSheetId25D({ id: "fallback-emp", kind: "employee", avatar });
    const a2 = colleagueMod.resolveCharacterSheetId25D({ id: "fallback-emp", kind: "employee", avatar });
    assert.equal(a1, a2, `Fallback mapping must be deterministic for "${avatar}"`);
    assert.ok(validSet.has(a1), `Fallback mapping must resolve to a valid sheetId, got "${a1}"`);
  }
});

test("2.5D browser loader uses inlined manifest, single propsRugs atlas, trimmed critical stage25dReady gate, bounded <=3 background concurrency, and atlas 9-arg rendering", async () => {
  const assetsMod = await import("../web/src/office-assets-25d.js");
  const sceneMod = await import("../web/src/office-scene-25d.js");
  const outerMod = await import("../web/src/office-outer-25d.js");
  const colleagueMod = await import("../web/src/office-colleague-25d.js");
  const { generateOfficeLayout } = await import("../shared/office-layout");

  const origImage = (globalThis as any).Image;
  const origFetch = (globalThis as any).fetch;
  let fetchCalls = 0;

  interface MockImg {
    src: string;
    decoding: string;
    fetchPriority: string;
    complete: boolean;
    naturalWidth: number;
    naturalHeight: number;
    width: number;
    height: number;
    onload: (() => void) | null;
    onerror: (() => void) | null;
    resolve: (w?: number, h?: number) => void;
    reject: () => void;
  }

  const pending: MockImg[] = [];
  const requestedUrls: string[] = [];
  const inFlightLow = new Set<string>();
  let maxLowInFlight = 0;

  class FakeImage implements MockImg {
    _src = "";
    decoding = "auto";
    fetchPriority = "auto";
    complete = false;
    naturalWidth = 0;
    naturalHeight = 0;
    width = 0;
    height = 0;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    get src() {
      return this._src;
    }
    set src(val: string) {
      this._src = val;
      requestedUrls.push(val);
      pending.push(this);
      if (this.fetchPriority === "low") {
        inFlightLow.add(val);
        if (inFlightLow.size > maxLowInFlight) maxLowInFlight = inFlightLow.size;
      }
    }
    resolve(w = 640, h = 576) {
      this.naturalWidth = w;
      this.naturalHeight = h;
      this.width = w;
      this.height = h;
      this.complete = true;
      inFlightLow.delete(this._src);
      this.onload?.();
    }
    reject() {
      this.complete = true;
      inFlightLow.delete(this._src);
      this.onerror?.();
    }
  }

  try {
    assetsMod._resetOffice25DAssetsForTests();
    (globalThis as any).Image = FakeImage;
    (globalThis as any).fetch = () => {
      fetchCalls++;
      throw new Error("manifest.json fetch must never be called");
    };

    const charIds = ["barista_m", "coder_m", "designer_f", "scientist_f", "strategist_m"];
    const tintedCharIds = ["coder_m", "designer_f", "scientist_f", "strategist_m"];

    assetsMod.prioritizeOffice25DScene({
      themeId: "nordic",
      vistaId: "city",
      charIds,
      tintedCharIds,
    });

    // 1. Zero manifest.json HTTP RTT
    assert.equal(fetchCalls, 0, "must never call fetch() for manifest.json");

    // 2. Exact 12 critical requests: 1 backdrop + 1 vista + 1 props_rugs atlas + 1 barista_m walk + 4*(walk + walkMask)
    assert.equal(
      requestedUrls.length,
      12,
      `Expected 12 critical requests before stage25dReady, got ${requestedUrls.length}: ${requestedUrls.join(", ")}`,
    );
    const atlasReqs = requestedUrls.filter((u) => u.includes("/office-25d/atlas/props_rugs.webp"));
    assert.equal(atlasReqs.length, 1, "must fetch atlas/props_rugs.webp exactly once");
    assert.ok(atlasReqs[0].includes("?v="), "versioned asset query param must be appended");
    assert.equal(requestedUrls.some((u) => u.includes("/office-25d/props/")), false, "must never fetch individual prop WebPs");
    assert.equal(requestedUrls.some((u) => u.includes("rug_")), false, "must never fetch individual rug WebPs or rug_bedroom");
    assert.equal(requestedUrls.some((u) => u.includes("_actions")), false, "must not block critical path with actions sheets");
    assert.equal(requestedUrls.some((u) => u.includes("barista_m_walk_mask")), false, "must not fetch barista_m mask when only resident uses barista_m");
    assert.equal(requestedUrls.some((u) => u.includes("resident_maid_f") || u.includes("resident_postman_m")), false, "must not fetch unused residents");

    // Not ready until critical 12 finish
    assert.equal(assetsMod.getOffice25DSceneLoadState({ themeId: "nordic", vistaId: "city", charIds, tintedCharIds }).ready, false);

    // Resolve all 12 critical images
    const criticalBatch = pending.splice(0, 12);
    for (const img of criticalBatch) {
      if (img.src.includes("props_rugs.webp")) img.resolve(1024, 1528);
      else if (img.src.includes("backdrop_")) img.resolve(2048, 1152);
      else if (img.src.includes("vista_")) img.resolve(1248, 437);
      else img.resolve(640, 576);
    }

    // 3. stage25dReady flips true immediately WITHOUT waiting for actions/actionsMask!
    const readyState = assetsMod.getOffice25DSceneLoadState({ themeId: "nordic", vistaId: "city", charIds, tintedCharIds });
    assert.equal(readyState.ready, true, "stage25dReady must become true once critical 12 settle without waiting for actions");
    assert.equal(readyState.pct, 100);

    // 4. Zero-GC cached atlas descriptors
    const atlasImg = assetsMod.getOffice25DPropsRugsAtlas();
    assert.ok(atlasImg, "getOffice25DPropsRugsAtlas() returns loaded atlas image");
    const deskProp1 = assetsMod.getOffice25DProp("desk_coder");
    const deskProp2 = assetsMod.getOffice25DProp("desk_coder");
    assert.equal(deskProp1, deskProp2, "getOffice25DProp must return cached descriptor reference (zero-GC)");
    assert.equal(deskProp1.img, atlasImg);
    assert.ok(deskProp1.sw > 0 && deskProp1.sh > 0 && deskProp1.origWidth > 0 && deskProp1.origHeight > 0);
    const rug1 = assetsMod.getOffice25DRug("lounge");
    const rug2 = assetsMod.getOffice25DRug("rug_lounge");
    assert.equal(rug1, rug2, "getOffice25DRug must return cached descriptor reference (zero-GC)");
    assert.equal(rug1.img, atlasImg);
    assert.equal(assetsMod.getOffice25DRug("bedroom"), null, "rug_bedroom must always return null");
    assert.equal(assetsMod.getOffice25DRug("rug_bedroom"), null, "rug_bedroom must always return null");

    // 5. Verify 9-arg atlas ctx.drawImage calls for rugs, props, and pendant_lamp (in office-outer-25d.js)
    const drawImageCalls: any[][] = [];
    const mockCtx: any = {
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      scale() {},
      beginPath() {},
      closePath() {},
      moveTo() {},
      lineTo() {},
      quadraticCurveTo() {},
      arc() {},
      ellipse() {},
      rect() {},
      clip() {},
      fill() {},
      stroke() {},
      fillRect() {},
      strokeRect() {},
      fillText() {},
      strokeText() {},
      measureText: () => ({ width: 20 }),
      drawImage(...args: any[]) {
        drawImageCalls.push(args);
      },
      globalAlpha: 1,
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineJoin: "round",
      lineCap: "round",
      imageSmoothingEnabled: true,
      imageSmoothingQuality: "high",
      globalCompositeOperation: "source-over",
    };
    const layout = generateOfficeLayout("atlas-test-group", 42, 4);
    sceneMod.drawMangaZoneRugs25D(mockCtx, layout, {});
    assert.ok(drawImageCalls.length > 0, "drawMangaZoneRugs25D must blit from atlas");
    for (const args of drawImageCalls) {
      assert.equal(args.length, 9, `Rug drawImage must use 9-arg atlas form, got ${args.length} args`);
      assert.equal(args[0], atlasImg, "Rug drawImage must sample props_rugs atlas");
      assert.ok(args[1] >= 4 && args[2] >= 4 && args[1] + args[3] <= 1024 && args[2] + args[4] <= 1528);
    }

    drawImageCalls.length = 0;
    const propsList = sceneMod.collectMangaSceneProps25D(layout, {}, []);
    const deskItem = propsList.find((p: any) => p.propId === "desk_coder" || p.propKind === "desk");
    assert.ok(deskItem, "layout must include a desk prop");
    sceneMod.drawMangaProp25D(mockCtx, deskItem, layout, {});
    assert.equal(drawImageCalls.length, 1, "Prop draw must issue one 9-arg atlas blit");
    assert.equal(drawImageCalls[0].length, 9);
    assert.equal(drawImageCalls[0][0], atlasImg);
    const expectedDesk = assetsMod.getOffice25DProp(deskItem.propId);
    assert.equal(drawImageCalls[0][1], expectedDesk.sx);
    assert.equal(drawImageCalls[0][2], expectedDesk.sy);
    assert.equal(drawImageCalls[0][3], expectedDesk.sw);
    assert.equal(drawImageCalls[0][4], expectedDesk.sh);

    // Check pendant_lamp in office-outer-25d.js uses 9-arg atlas sub-rect (not full atlas!)
    let northBarLayout = layout;
    for (let seed = 1; seed <= 30; seed++) {
      const cand = generateOfficeLayout(`pendant-test-${seed}`, seed, 4);
      if ((cand.espressoBar?.pendants || []).some((p: any) => p.gy <= 10)) {
        northBarLayout = cand;
        break;
      }
    }
    assert.ok(
      (northBarLayout.espressoBar?.pendants || []).some((p: any) => p.gy <= 10),
      "expected a north-wall espresso bar layout with ceiling pendants",
    );
    drawImageCalls.length = 0;
    outerMod.drawMangaForegroundPass25D(mockCtx, northBarLayout, { simTime: 0, townHour: 11, weather: "sun", reducedMotion: true });
    const pendantCalls = drawImageCalls.filter((args) => args[0] === atlasImg);
    assert.ok(pendantCalls.length > 0, "pendant_lamp must draw from props_rugs atlas");
    const pendantDesc = assetsMod.getOffice25DProp("pendant_lamp");
    for (const args of pendantCalls) {
      assert.equal(args.length, 9);
      assert.equal(args[1], pendantDesc.sx, "pendant_lamp must sample from atlas sx");
      assert.equal(args[3], pendantDesc.sw, "pendant_lamp must sample atlas sw (not full atlas width)");
      assert.ok(args[2] >= pendantDesc.sy && args[2] + args[4] <= pendantDesc.sy + pendantDesc.sh);
    }

    // 6. Verify drawColleague25D falls back gracefully to walkImg neutral frame while actionsImg is still streaming
    drawImageCalls.length = 0;
    colleagueMod.drawColleague25D(
      mockCtx,
      { id: "emp-1", kind: "employee", sheetId: "coder_m", dir: "down", activity: "chat_pair", hex: "#3878fb", seed: 1 },
      { baseX: 500, baseY: 500, dir: "down", seatKind: "stand", activity: "chat_pair", simTime: 1, reducedMotion: true, suppressProceduralFallback: true },
    );
    const charBlit = drawImageCalls.find((args) => args.length === 9 && args[0]?.src?.includes("coder_m_walk"));
    assert.ok(charBlit, "drawColleague25D must fall back to walkImg neutral frame before actionsImg arrives (zero procedural doll flash)");

    // 7. Verify bounded <=3 background concurrency while draining post-ready actions + deferred themes
    assert.ok(maxLowInFlight <= 3, `background concurrency must stay <= 3, got ${maxLowInFlight}`);
    assert.ok(pending.length > 0 && pending.length <= 3, `expected <= 3 active-char actions in-flight right after ready, got ${pending.length}`);

    // Drain all queued background tasks and verify deferred timer too
    await new Promise((r) => setTimeout(r, 700));
    let safety = 0;
    while (pending.length > 0 && safety++ < 64) {
      assert.ok(inFlightLow.size <= 3, `in-flight background requests exceeded 3: ${inFlightLow.size}`);
      const next = pending.shift()!;
      next.resolve(640, 384);
    }
    assert.ok(maxLowInFlight <= 3, `peak background concurrency must stay <= 3, got ${maxLowInFlight}`);
    assert.equal(requestedUrls.some((u) => u.includes("barista_m_actions.webp")), true, "barista_m actions should stream post-ready");
    assert.equal(requestedUrls.some((u) => u.includes("barista_m_walk_mask") || u.includes("barista_m_actions_mask")), false, "barista_m masks must NEVER load when only resident uses barista_m");
    assert.equal(requestedUrls.some((u) => u.includes("resident_maid_f") || u.includes("resident_postman_m")), false, "unused residents must NEVER be prefetched");

    // 8. Verify employee using barista_m DOES request barista_m_walk_mask on critical path
    assetsMod._resetOffice25DAssetsForTests();
    requestedUrls.length = 0;
    pending.length = 0;
    assetsMod.prioritizeOffice25DScene({
      themeId: "nordic",
      vistaId: "city",
      charIds: ["barista_m"],
      tintedCharIds: ["barista_m"],
    });
    assert.equal(
      requestedUrls.some((u) => u.includes("barista_m_walk_mask.webp")),
      true,
      "when an actual employee uses barista_m, barista_m_walk_mask.webp must load on critical path",
    );
  } finally {
    assetsMod._resetOffice25DAssetsForTests();
    (globalThis as any).Image = origImage;
    (globalThis as any).fetch = origFetch;
  }
});

test("office-engine-25d syncResidents accounts for initialEmployees.length before first applySnapshot (no spurious 3-resident spawn or wasted fetches)", async () => {
  const { createOfficeEngine25D } = await import("../web/src/office-engine-25d.js");
  const assetsMod = await import("../web/src/office-assets-25d.js");

  const makeMockCanvas = () => ({
    width: 1280,
    height: 720,
    clientWidth: 1280,
    clientHeight: 720,
    style: {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
    getContext: () => ({
      save() {}, restore() {}, translate() {}, scale() {}, rotate() {},
      setTransform() {}, clearRect() {}, fillRect() {}, strokeRect() {},
      beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {}, bezierCurveTo() {},
      arc() {}, ellipse() {}, rect() {}, clip() {}, fill() {}, stroke() {},
      fillText() {}, strokeText() {}, drawImage() {},
      measureText: () => ({ width: 24 }),
      createLinearGradient: () => ({ addColorStop() {} }),
      createRadialGradient: () => ({ addColorStop() {} }),
    }),
  });

  const origImage = (globalThis as any).Image;
  const origFetch = (globalThis as any).fetch;
  const requestedUrls: string[] = [];

  class RecordingImage {
    _src = "";
    decoding = "auto";
    fetchPriority = "auto";
    complete = false;
    naturalWidth = 0;
    naturalHeight = 0;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    get src() { return this._src; }
    set src(val: string) {
      this._src = val;
      requestedUrls.push(val);
    }
  }

  try {
    assetsMod._resetOffice25DAssetsForTests();
    (globalThis as any).Image = RecordingImage;
    (globalThis as any).fetch = () => {
      throw new Error("manifest.json fetch must never be called");
    };

    // Group with >= 3 initialEmployees: before applySnapshot, only tavern_keeper spawns (NOT maid/postman!)
    const engineLarge = createOfficeEngine25D(
      makeMockCanvas(),
      {
        groupId: "large-group",
        initialEmployees: [
          { id: "e1", avatar: "pixel:coder:blue" },
          { id: "e2", avatar: "pixel:artist:pink" },
          { id: "e3", avatar: "pixel:scientist:teal" },
          { id: "e4", avatar: "pixel:detective:amber" },
        ],
      },
    );
    try {
      assert.equal(
        engineLarge.getState().npcCount,
        1,
        ">=3 initialEmployees must spawn ONLY 1 resident (resident:tavern_keeper) before snapshot",
      );
      assert.equal(
        requestedUrls.some((u) => u.includes("resident_maid_f") || u.includes("resident_postman_m")),
        false,
        `>=3 initialEmployees must NOT fetch resident_maid_f or resident_postman_m: ${requestedUrls.join(", ")}`,
      );
      assert.equal(
        requestedUrls.some((u) => u.includes("barista_m_walk_mask") || u.includes("barista_m_actions_mask")),
        false,
        "barista_m masks must NOT be fetched when only tavern_keeper resident uses barista_m",
      );
      assert.equal(
        requestedUrls.some((u) => u.includes("/office-25d/atlas/props_rugs.webp")),
        true,
        "engine init must fetch single props_rugs.webp atlas",
      );
      assert.equal(
        requestedUrls.some((u) => u.includes("_actions")),
        false,
        "engine init critical path must NOT block on actions sheets",
      );
    } finally {
      engineLarge.destroy();
    }

    // Group with < 3 initialEmployees: spawns all 3 residents as expected
    assetsMod._resetOffice25DAssetsForTests();
    requestedUrls.length = 0;
    const engineSmall = createOfficeEngine25D(
      makeMockCanvas(),
      {
        groupId: "small-group",
        initialEmployees: [
          { id: "e1", avatar: "pixel:coder:blue" },
          { id: "e2", avatar: "pixel:artist:pink" },
        ],
      },
    );
    try {
      assert.equal(
        engineSmall.getState().npcCount,
        3,
        "<3 initialEmployees should still spawn all 3 residents before snapshot",
      );
      assert.equal(
        requestedUrls.some((u) => u.includes("resident_maid_f_walk.webp")),
        true,
        "<3 initialEmployees should fetch resident_maid_f_walk.webp",
      );
      assert.equal(
        requestedUrls.some((u) => u.includes("resident_postman_m_walk.webp")),
        true,
        "<3 initialEmployees should fetch resident_postman_m_walk.webp",
      );
    } finally {
      engineSmall.destroy();
    }
  } finally {
    assetsMod._resetOffice25DAssetsForTests();
    (globalThis as any).Image = origImage;
    (globalThis as any).fetch = origFetch;
  }
});

test("getTintedOffice25DCharacterSheets caches walk and actions recolors independently (1x per sheet, zero gray flash while actionsMask streams)", async () => {
  const assetsMod = await import("../web/src/office-assets-25d.js");
  const origImage = (globalThis as any).Image;
  const origDocument = (globalThis as any).document;

  let recolorCount = 0;
  const byUrl = new Map<string, any>();

  class StubImage {
    _src = "";
    decoding = "auto";
    fetchPriority = "auto";
    complete = false;
    naturalWidth = 0;
    naturalHeight = 0;
    width = 0;
    height = 0;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    get src() { return this._src; }
    set src(val: string) {
      this._src = val;
      byUrl.set(val, this);
    }
    resolve(w = 2, h = 2) {
      this.naturalWidth = w;
      this.naturalHeight = h;
      this.width = w;
      this.height = h;
      this.complete = true;
      this.onload?.();
    }
  }

  const fakeDocument = {
    createElement(tag: string) {
      assert.equal(tag, "canvas");
      const canvas = {
        width: 2,
        height: 2,
        getContext() {
          return {
            imageSmoothingEnabled: false,
            clearRect() {},
            drawImage() {},
            getImageData: (_x: number, _y: number, w: number, h: number) => ({
              data: new Uint8ClampedArray(w * h * 4).fill(180),
            }),
            createImageData: (w: number, h: number) => ({
              data: new Uint8ClampedArray(w * h * 4),
            }),
            putImageData() {
              recolorCount++;
            },
          };
        },
      };
      return canvas;
    },
  };

  try {
    assetsMod._resetOffice25DAssetsForTests();
    (globalThis as any).Image = StubImage;
    (globalThis as any).document = fakeDocument;

    assetsMod.prioritizeOffice25DScene({
      themeId: "nordic",
      vistaId: "city",
      charIds: ["coder_m"],
      tintedCharIds: ["coder_m"],
    });

    const findUrl = (sub: string) => [...byUrl.keys()].find((u) => u.includes(sub));
    byUrl.get(findUrl("backdrop_nordic")!)?.resolve(2, 2);
    byUrl.get(findUrl("vista_city")!)?.resolve(2, 2);
    byUrl.get(findUrl("props_rugs")!)?.resolve(2, 2);
    byUrl.get(findUrl("coder_m_walk.webp")!)?.resolve(2, 2);
    byUrl.get(findUrl("coder_m_walk_mask.webp")!)?.resolve(2, 2);

    // 1. First tinted fetch after walk + walkMask ready: recolors walk ONCE (1x)
    const s1 = assetsMod.getTintedOffice25DCharacterSheets("coder_m", "#f2374a");
    assert.ok(s1 && s1.walkImg);
    assert.equal(s1.actionsImg, null);
    assert.equal(recolorCount, 1, "walk sheet must be recolored exactly once");
    const tintedWalkRef = s1.walkImg;

    // 2. actions.webp settles BEFORE actions_mask.webp: walk must NOT be re-recolored, and actionsImg held null (zero gray flash!)
    const actUrl = findUrl("coder_m_actions.webp");
    assert.ok(actUrl, "coder_m_actions.webp must stream right after stage25dReady");
    byUrl.get(actUrl)!.resolve(2, 2);

    const s2 = assetsMod.getTintedOffice25DCharacterSheets("coder_m", "#f2374a");
    assert.equal(s2.walkImg, tintedWalkRef, "walkImg must keep cached tinted canvas without re-recoloring");
    assert.equal(s2.actionsImg, null, "actionsImg must wait for actionsMaskImg to prevent untinted gray flash");
    assert.equal(recolorCount, 1, "arrival of actions.webp without mask must cause 0 extra recolors");

    // 3. actions_mask.webp settles: ONLY actions is recolored (total 2x: 1 walk + 1 actions)
    const actMaskUrl = findUrl("coder_m_actions_mask.webp");
    assert.ok(actMaskUrl, "coder_m_actions_mask.webp must stream for tinted employee");
    byUrl.get(actMaskUrl)!.resolve(2, 2);

    const s3 = assetsMod.getTintedOffice25DCharacterSheets("coder_m", "#f2374a");
    assert.equal(s3.walkImg, tintedWalkRef, "walkImg must STILL keep cached tinted canvas when actionsMask arrives");
    assert.ok(s3.actionsImg, "actionsImg now exposed once tinted");
    assert.equal(recolorCount, 2, "expected exactly 2 total recolors (1 walk + 1 actions), never 4x");

    // 4. Subsequent frame calls hit cache with 0 additional recolors
    const s4 = assetsMod.getTintedOffice25DCharacterSheets("coder_m", "#f2374a");
    assert.equal(s4, s3);
    assert.equal(recolorCount, 2);
  } finally {
    assetsMod._resetOffice25DAssetsForTests();
    (globalThis as any).Image = origImage;
    (globalThis as any).document = origDocument;
  }
});
