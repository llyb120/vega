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

const EXPECTED_RUGS = ["lounge", "cafe", "meeting", "bedroom"] as const;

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

test("manifest.json schema covers all 4 backdrops, 4 vistas, 4 rugs, essential props, and 14 characters", () => {
  const manifest = loadManifest();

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

  // 3. Zone rugs (4 rugs)
  assert.equal(typeof manifest.rugs, "object", "manifest.rugs missing");
  for (const rugId of EXPECTED_RUGS) {
    const entry = manifest.rugs[rugId] || manifest.rugs[`rug_${rugId}`];
    assert.ok(entry, `manifest.rugs.${rugId} missing`);
    resolvePublicAssetPath(entry.src);
    assert.ok(Number.isInteger(entry.width) && entry.width >= 64, `rug ${rugId} invalid width`);
    assert.ok(Number.isInteger(entry.height) && entry.height >= 64, `rug ${rugId} invalid height`);
  }

  // 4. Layered furniture & decor props
  assert.equal(typeof manifest.props, "object", "manifest.props missing");
  const propKeys = Object.keys(manifest.props);
  assert.ok(propKeys.length >= 25, `Expected at least 25 props in manifest, got ${propKeys.length}`);
  for (const propId of EXPECTED_ESSENTIAL_PROPS) {
    assert.ok(manifest.props[propId], `Essential prop manifest.props.${propId} missing`);
  }
  for (const [propId, entry] of Object.entries<any>(manifest.props)) {
    resolvePublicAssetPath(entry.src);
    assert.ok(Number.isInteger(entry.width) && entry.width >= 16, `prop ${propId} invalid width`);
    assert.ok(Number.isInteger(entry.height) && entry.height >= 16, `prop ${propId} invalid height`);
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

test("all referenced .webp assets exist on disk, match manifest dimensions, have clean alpha, non-blank frames, and zero magenta chroma leaks", async () => {
  const manifest = loadManifest();

  type AssetCheck = {
    label: string;
    src: string;
    expectedW: number;
    expectedH: number;
    requireAlpha: boolean;
    checkMagenta: boolean;
    grid?: { cols: number; rows: number; cellW: number; cellH: number };
  };

  const checks: AssetCheck[] = [];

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
  for (const [id, entry] of Object.entries<any>(manifest.rugs || {})) {
    checks.push({
      label: `rug:${id}`,
      src: entry.src,
      expectedW: entry.width,
      expectedH: entry.height,
      requireAlpha: true,
      checkMagenta: true,
    });
  }
  for (const [id, entry] of Object.entries<any>(manifest.props || {})) {
    checks.push({
      label: `prop:${id}`,
      src: entry.src,
      expectedW: entry.width,
      expectedH: entry.height,
      requireAlpha: true,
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

  assert.ok(checks.length >= 60, `Expected at least 60 referenced WebP assets, got ${checks.length}`);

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
  assert.equal(typeof assetsMod.getOffice25DBackdrop, "function");
  assert.equal(typeof assetsMod.getOffice25DVista, "function");
  assert.equal(typeof assetsMod.getOffice25DRug, "function");
  assert.equal(typeof assetsMod.getOffice25DProp, "function");
  assert.equal(typeof assetsMod.getOffice25DCharacterSheets, "function");
  assert.equal(typeof assetsMod.getOffice25DAssetStats, "function");

  const unsub = assetsMod.initOffice25DAssets(() => {});
  if (typeof unsub === "function") unsub();

  assert.equal(assetsMod.getOffice25DBackdrop("nordic"), null);
  assert.equal(assetsMod.getOffice25DVista("city"), null);
  assert.equal(assetsMod.getOffice25DRug("lounge"), null);
  assert.equal(assetsMod.getOffice25DRug("rug_lounge"), null);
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
