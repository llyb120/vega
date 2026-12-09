import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { createServer } from "vite";
import vue from "@vitejs/plugin-vue";
import {
  DETAIL_ZOOM_ENTER,
  DETAIL_ZOOM_EXIT,
  buildProvinces,
  capitalNodeId,
  computeGroupRealmLayout,
  computeJunAreas,
  fitCartographicText,
  junIdOf,
  resolveZoomLod,
} from "../web/src/group-map-engine.js";
import {
  BRIGHT_NAMED_STARS,
  DEFAULT_DUST_BOUNDS,
  EMPIRE_STELLARIS_PALETTES,
  SECTOR_STELLARIS_PALETTES,
  STAR_CLASSES,
  STAR_CONSTELLATIONS,
  STAR_MACRO_ZOOM_ENTER,
  STAR_MACRO_ZOOM_EXIT,
  STAR_NAMES,
  STAR_REALMS,
  STAR_SPACE_THEMES,
  buildGroupSkyConstellations,
  buildGroupStarCatalog,
  buildHyperlanes,
  buildSpaceLayers,
  buildStarJunColorMap,
  buildStarRoutes,
  computeStarFitCamera,
  computeStarSectorZoomCamera,
  disposeSpaceLayers,
  fogSitePosition,
  hashStarStr,
  paintSpace,
  resolveEmpireStarPalette,
  resolveStarLodVisibility,
  resolveStarOverviewClickAction,
  resolveStarZoomLod,
  starMetaForNode,
} from "../web/src/group-star-map-engine.js";

// =========================================================================
// 1. Unit Tests: web/src/group-star-map-engine.js
// =========================================================================

test("group-star-map-engine: expanded star naming, per-group salt, spectral classes, and hash stability", () => {
  assert.ok(STAR_NAMES.length >= 60, `exports rich traditional Chinese star names (got ${STAR_NAMES.length})`);
  assert.equal(new Set(STAR_NAMES).size, STAR_NAMES.length, "all star names in STAR_NAMES are unique");
  assert.equal(STAR_CLASSES.length, 5, "exports 5 spectral star classes (O/A/G/K/M)");
  assert.deepEqual(
    STAR_CLASSES.map((c) => c.code),
    ["O", "A", "G", "K", "M"],
  );
  for (const sc of STAR_CLASSES) {
    assert.ok(sc.cls && sc.body.startsWith("#") && sc.glow.startsWith("#"), `valid spectral spec for ${sc.code}`);
  }

  // Deterministic hashing & metadata (single-arg backwards-compatible + per-group salted)
  assert.equal(hashStarStr("alpha-star-42"), hashStarStr("alpha-star-42"));
  assert.equal(hashStarStr(""), hashStarStr(undefined));
  assert.ok(Number.isInteger(hashStarStr("中文星系-β")) && hashStarStr("中文星系-β") >= 0);

  const m1 = starMetaForNode("task-alpha-9");
  const m2 = starMetaForNode("task-alpha-9");
  assert.deepEqual(m1, m2, "starMetaForNode is deterministic");
  assert.ok(STAR_NAMES.includes(m1.starName));
  assert.ok(STAR_CLASSES.includes(m1.spectralClass));

  // Per-group determinism and variation across different groups (Req 7)
  const gA1 = starMetaForNode("task-alpha-9", "group-orion");
  const gA2 = starMetaForNode("task-alpha-9", "group-orion");
  assert.deepEqual(gA1, gA2, "group-salted starMetaForNode is deterministic for same group");
  const distinctGroupNames = new Set(
    ["group-a", "group-b", "group-c", "group-d", "group-e", "group-f"].map((gid) => starMetaForNode("task-alpha-9", gid).starName),
  );
  assert.ok(distinctGroupNames.size >= 4, "same task ID receives distinct star names across different groups");

  // Distribution across distinct node IDs
  const seenNames = new Set();
  const seenCodes = new Set();
  for (let i = 0; i < 80; i++) {
    const meta = starMetaForNode(`sys-node-${i}`, "group-dist");
    seenNames.add(meta.starName);
    seenCodes.add(meta.spectralClass.code);
  }
  assert.ok(seenNames.size >= 30, "star names distribute widely across expanded catalog");
  assert.equal(seenCodes.size, 5, "all 5 spectral classes occur across sample");
});

test("group-star-map-engine: STAR_REALMS & buildGroupStarCatalog ensure realm coherence, asterism grouping, zero duplicates & determinism", () => {
  assert.ok(STAR_REALMS.length >= 12, `exports >= 12 celestial realms (got ${STAR_REALMS.length})`);
  const validCodes = new Set(STAR_CLASSES.map((c) => c.code));
  const globalStars = new Set<string>();
  const realmIds = new Set<string>();
  const realmNames = new Set<string>();
  for (const realm of STAR_REALMS) {
    assert.ok(realm.id && realm.name && realm.latin, `realm ${realm.id} has id/name/latin`);
    assert.ok(!realmIds.has(realm.id), `unique realm id ${realm.id}`);
    assert.ok(!realmNames.has(realm.name), `unique realm name ${realm.name}`);
    realmIds.add(realm.id);
    realmNames.add(realm.name);
    assert.ok(realm.asterisms.length >= 5, `realm ${realm.id} has >= 5 asterisms`);
    const realmStars = new Set<string>();
    for (const ast of realm.asterisms) {
      assert.ok(ast.id && ast.name && ast.overflowBase, `asterism ${ast.id} has metadata`);
      assert.ok(ast.stars.length >= 5, `asterism ${realm.id}/${ast.id} has >= 5 stars`);
      for (const st of ast.stars) {
        assert.ok(st.name && validCodes.has(st.spectral), `valid star ${st.name} (${st.spectral})`);
        assert.ok(!globalStars.has(st.name), `globally unique catalog star ${st.name} across all realms`);
        globalStars.add(st.name);
        realmStars.add(st.name);
      }
    }
    for (const cap of realm.capitals) {
      assert.ok(realmStars.has(cap), `capital ${cap} exists in realm ${realm.id}`);
    }
  }
  assert.ok(globalStars.size >= 400, `rich non-overlapping catalog >= 400 stars (got ${globalStars.size})`);

  // Single-bot 25-task stress test (mirrors real 21-system empire screenshot: ZERO duplicates, 100% same realm, chains share asterism)
  const singleProv = [{ id: "bot-intel", name: "情报开发测试" }];
  const singleTasks = [
    { id: "c1-1", provinceId: "bot-intel", chainId: "ch-1", chainSeq: 1, createdAt: 100 },
    { id: "c1-2", provinceId: "bot-intel", chainId: "ch-1", chainSeq: 2, createdAt: 110 },
    { id: "c1-3", provinceId: "bot-intel", chainId: "ch-1", chainSeq: 3, createdAt: 120 },
    { id: "c2-1", provinceId: "bot-intel", chainId: "ch-2", chainSeq: 1, createdAt: 200 },
    { id: "c2-2", provinceId: "bot-intel", chainId: "ch-2", chainSeq: 2, createdAt: 210 },
    { id: "c2-3", provinceId: "bot-intel", chainId: "ch-2", chainSeq: 3, createdAt: 220 },
    { id: "c2-4", provinceId: "bot-intel", chainId: "ch-2", chainSeq: 4, createdAt: 230 },
    { id: "c3-1", provinceId: "bot-intel", chainId: "ch-3", chainSeq: 1, createdAt: 300 },
    { id: "c3-2", provinceId: "bot-intel", chainId: "ch-3", chainSeq: 2, createdAt: 310 },
    { id: "c3-3", provinceId: "bot-intel", chainId: "ch-3", chainSeq: 3, createdAt: 320 },
    ...Array.from({ length: 15 }, (_, i) => ({
      id: `solo-${i + 1}`,
      provinceId: "bot-intel",
      createdAt: 400 + i * 10,
    })),
  ];
  const singleCat = buildGroupStarCatalog({ groupKey: "group-intel-qa", provinces: singleProv, tasks: singleTasks });
  const capIntel = singleCat.byProvinceId.get("bot-intel")!;
  assert.ok(capIntel && capIntel.starName && capIntel.realmId && capIntel.realmName);
  const singleAllNames = [capIntel.starName, ...singleTasks.map((t) => singleCat.byTaskId.get(t.id)!.starName)];
  assert.equal(new Set(singleAllNames).size, singleAllNames.length, `all 26 stars in single-bot empire are strictly unique: ${singleAllNames.join(", ")}`);
  for (const t of singleTasks) {
    const info = singleCat.byTaskId.get(t.id)!;
    assert.equal(info.realmId, capIntel.realmId, `task ${t.id} (${info.starName}) belongs to capital's realm ${capIntel.realmName}`);
  }
  for (const chainIds of [
    ["c1-1", "c1-2", "c1-3"],
    ["c2-1", "c2-2", "c2-3", "c2-4"],
    ["c3-1", "c3-2", "c3-3"],
  ]) {
    const astIds = new Set(chainIds.map((id) => singleCat.byTaskId.get(id)!.asterismId));
    assert.equal(astIds.size, 1, `chain [${chainIds.join(",")}] stars share a single asterism`);
  }

  // Order-independence (reversed tasks) & stability when appending new tasks later
  const singleCatRev = buildGroupStarCatalog({
    groupKey: "group-intel-qa",
    provinces: [...singleProv],
    tasks: [...singleTasks].reverse(),
  });
  for (const t of singleTasks) {
    assert.deepEqual(singleCatRev.byTaskId.get(t.id), singleCat.byTaskId.get(t.id), `reversed task input keeps identical star for ${t.id}`);
  }
  const singleCatAppended = buildGroupStarCatalog({
    groupKey: "group-intel-qa",
    provinces: singleProv,
    tasks: [
      ...singleTasks,
      { id: "c1-4", provinceId: "bot-intel", chainId: "ch-1", chainSeq: 4, createdAt: 900 },
      { id: "solo-new", provinceId: "bot-intel", createdAt: 950 },
    ],
  });
  assert.equal(singleCatAppended.byTaskId.get("c1-4")!.asterismId, singleCat.byTaskId.get("c1-1")!.asterismId, "appended chain task joins same asterism");
  for (const id of ["c1-1", "c1-2", "c1-3", "c2-1", "c2-2", "c2-3", "c2-4"]) {
    assert.equal(
      singleCatAppended.byTaskId.get(id)!.starName,
      singleCat.byTaskId.get(id)!.starName,
      `appending later tasks preserves existing star name for ${id}`,
    );
  }

  // Multi-empire (6 bots x 10 tasks = 66 stars): each bot gets a distinct realm and ALL 66 stars are unique
  const multiProvs = Array.from({ length: 6 }, (_, i) => ({ id: `bot-${i}`, name: `成员${i}` }));
  const multiTasks = multiProvs.flatMap((p, pi) =>
    Array.from({ length: 10 }, (_, ti) => ({
      id: `m-${pi}-${ti}`,
      provinceId: p.id,
      chainId: ti < 4 ? `ch-${pi}` : undefined,
      chainSeq: ti < 4 ? ti + 1 : undefined,
      createdAt: 1000 + pi * 100 + ti * 10,
    })),
  );
  const multiCat = buildGroupStarCatalog({ groupKey: "group-multi", provinces: multiProvs, tasks: multiTasks });
  const assignedRealms = new Set(multiProvs.map((p) => multiCat.byProvinceId.get(p.id)!.realmId));
  assert.equal(assignedRealms.size, 6, "6 empires receive 6 distinct celestial realms");
  const multiAllNames = [
    ...multiProvs.map((p) => multiCat.byProvinceId.get(p.id)!.starName),
    ...multiTasks.map((t) => multiCat.byTaskId.get(t.id)!.starName),
  ];
  assert.equal(new Set(multiAllNames).size, multiAllNames.length, "all 66 stars across 6 empires are strictly unique");

  // Heavy overflow (> 80 tasks in 1 bot + 15 bots exceeding 12 realms): still ZERO duplicates & authentic 增星 names
  const heavyProvs = Array.from({ length: 15 }, (_, i) => ({ id: `hb-${i}`, name: `重度${i}` }));
  const heavyTasks = [
    ...Array.from({ length: 85 }, (_, i) => ({
      id: `ht-0-${i}`,
      provinceId: "hb-0",
      chainId: i < 15 ? "big-chain" : undefined,
      chainSeq: i < 15 ? i + 1 : undefined,
      createdAt: i * 10,
    })),
    ...Array.from({ length: 14 }, (_, i) => ({
      id: `ht-other-${i}`,
      provinceId: `hb-${i + 1}`,
      createdAt: 2000 + i * 10,
    })),
  ];
  const heavyCat = buildGroupStarCatalog({ groupKey: "group-heavy", provinces: heavyProvs, tasks: heavyTasks });
  const heavyNames = [
    ...heavyProvs.map((p) => heavyCat.byProvinceId.get(p.id)!.starName),
    ...heavyTasks.map((t) => heavyCat.byTaskId.get(t.id)!.starName),
  ];
  assert.equal(new Set(heavyNames).size, heavyNames.length, "114 stars across 15 empires (including 85-task single bot) have ZERO duplicates");
  assert.ok(heavyNames.some((n) => n.includes("增")), "overflow uses traditional Chinese 增星 naming");

  // Background sky field stars respect excludeStarNames (including synonym pairs like 织女/织女一)
  const skyExcluded = buildGroupSkyConstellations("group-intel-qa", [], {
    excludeStarNames: new Set(["织女一", "河鼓二", "北极星", "天狼", "大角"]),
  });
  const bgFieldNames = new Set(skyExcluded.fieldStars.map((s) => s.name));
  for (const forbidden of ["织女", "织女一", "牛郎", "河鼓二", "北极星", "勾陈一", "天狼", "大角"]) {
    assert.ok(!bgFieldNames.has(forbidden), `background field star excludes foreground star/synonym ${forbidden}`);
  }
});

test("group-star-map-engine: Req 7 rich constellation & bright star catalogs varied deterministically per group", () => {
  assert.ok(STAR_CONSTELLATIONS.length >= 20, `rich constellation catalog (got ${STAR_CONSTELLATIONS.length})`);
  assert.ok(BRIGHT_NAMED_STARS.length >= 35, `rich bright star catalog (got ${BRIGHT_NAMED_STARS.length})`);

  const constIds = new Set<string>();
  const constNames = new Set<string>();
  const categories = new Set<string>();
  for (const c of STAR_CONSTELLATIONS) {
    assert.ok(c.id && c.name && c.latin, `constellation ${c.id} has id/name/latin`);
    assert.ok(!constIds.has(c.id), `unique constellation id ${c.id}`);
    assert.ok(!constNames.has(c.name), `unique constellation name ${c.name}`);
    constIds.add(c.id);
    constNames.add(c.name);
    categories.add(c.category);
    assert.ok(c.stars.length >= 4, `${c.id} has >= 4 stars`);
    assert.ok(c.lines.length >= 2, `${c.id} has >= 2 lines`);
    for (const st of c.stars) {
      assert.ok(Number.isFinite(st.x) && Number.isFinite(st.y) && st.name.length > 0, `valid star in ${c.id}`);
    }
    for (const [a, b] of c.lines) {
      assert.ok(a >= 0 && a < c.stars.length && b >= 0 && b < c.stars.length && a !== b, `valid line [${a},${b}] in ${c.id}`);
    }
  }
  assert.ok(categories.has("western") && categories.has("chinese"), "catalog mixes Western constellations & Chinese asterisms");
  assert.equal(new Set(BRIGHT_NAMED_STARS.map((s) => s.name)).size, BRIGHT_NAMED_STARS.length, "all bright field stars are unique");

  const provinces = buildProvinces([{ id: "bot-a", name: "星海研发", tasks: [] }], [{ id: "bot-a", name: "星海研发", mine: true }], []);
  const tasks = [
    { id: "t1", provinceId: "bot-a", status: "done", createdAt: 100, chainId: "ch1", chainSeq: 1 },
    { id: "t2", provinceId: "bot-a", status: "running", createdAt: 200, chainId: "ch1", chainSeq: 2, parentId: "t1" },
  ];
  const layout = computeGroupRealmLayout({ provinces, tasks });

  // Deterministic across refreshes & insertion-order independent
  const skyA1 = buildGroupSkyConstellations("group-vega-1", layout.coords);
  const skyA2 = buildGroupSkyConstellations("group-vega-1", [...layout.coords.values()].reverse());
  assert.deepEqual(skyA1, skyA2, "same groupId produces byte-for-byte identical sky across refreshes & shape order");
  assert.ok(skyA1.constellations.length >= 6, "generates rich constellation set per group");
  assert.ok(skyA1.fieldStars.length >= 8, "generates standalone named bright field stars per group");

  // No duplicate star names between selected constellations and standalone field stars
  const constStarNames = new Set(skyA1.constellations.flatMap((c: { stars: Array<{ name: string }> }) => c.stars.map((s) => s.name)));
  for (const fs of skyA1.fieldStars) {
    assert.ok(!constStarNames.has(fs.name), `field star ${fs.name} does not duplicate selected constellation star`);
    assert.ok(Number.isFinite(fs.x) && Number.isFinite(fs.y));
  }

  // Distinct skies across different groups
  const groupIds = ["g-alpha", "g-beta", "g-gamma", "g-delta", "g-epsilon", "g-zeta"];
  const constellationSignatures = new Set<string>();
  const fieldStarSignatures = new Set<string>();
  for (const gid of groupIds) {
    const sky = buildGroupSkyConstellations(gid, layout.coords);
    constellationSignatures.add(sky.constellations.map((c) => c.id).sort().join(","));
    fieldStarSignatures.add(sky.fieldStars.map((s) => s.name).sort().join(","));
  }
  assert.ok(constellationSignatures.size >= 5, "different groups select distinctly different constellations");
  assert.ok(fieldStarSignatures.size >= 5, "different groups select distinctly different named bright stars");
});

test("group-star-map-engine: arbitrary >3 and >10 empire & sector palettes without crashes", () => {
  assert.ok(EMPIRE_STELLARIS_PALETTES.length >= 10);
  assert.ok(SECTOR_STELLARIS_PALETTES.length >= 10);

  // Neutral / uncolored empires across 15 indices (exceeding both 3 and 10)
  const borders = new Set();
  for (let i = 0; i < 15; i++) {
    const pal = resolveEmpireStarPalette({ id: `empire-${i}`, name: `星域${i}` }, i);
    for (const key of ["border", "ribbon", "text", "crest", "glow", "fillTint"] as const) {
      assert.equal(typeof pal[key], "string", `empire ${i} palette has ${key}`);
      assert.ok(pal[key].length > 0);
    }
    borders.add(pal.border);
  }
  assert.ok(borders.size >= 12, "15 empires receive distinct border hues beyond curated table");

  // Harmonizes chromatic bot hex color
  const pinkPal = resolveEmpireStarPalette({ id: "bot-pink", hex: "#ec4899" }, 0);
  assert.ok(pinkPal.border.startsWith("#") && pinkPal.fillTint.startsWith("rgba("));
  assert.notEqual(pinkPal.border, EMPIRE_STELLARIS_PALETTES[0].border, "chromatic bot hex overrides default blue");

  // Respects explicit Stellaris color object
  const explicit = resolveEmpireStarPalette({ id: "bot-custom", color: { border: "#123456", ribbon: "#234567" } }, 2);
  assert.equal(explicit.border, "#123456");
  assert.equal(explicit.ribbon, "#234567");
  assert.ok(explicit.fillTint.startsWith("rgba("));

  // Null/undefined province safety
  const fallback = resolveEmpireStarPalette(null, -1);
  assert.ok(fallback.border && fallback.ribbon && fallback.fillTint);

  // Arbitrary >10 sector/chain palettes & deduplication
  const ids = Array.from({ length: 16 }, (_, i) => `chain-${i}`);
  ids.push("chain-0", "chain-1"); // duplicates ignored
  const junMap = buildStarJunColorMap(ids);
  assert.equal(junMap.size, 16);
  const ribbons = new Set([...junMap.values()].map((p) => p.ribbon));
  assert.ok(ribbons.size >= 14, "sector palettes remain distinct beyond 10 clusters");
  for (const pal of junMap.values()) {
    assert.ok(pal.fill && pal.ribbon && pal.stroke && pal.star && pal.label);
  }
  // Accepts task-like objects and empty/null safely
  const fromTasks = buildStarJunColorMap([
    { id: "x1", chainId: "ch-x" },
    { id: "x2", chainId: "ch-x" },
    { id: "x3" },
  ]);
  assert.equal(fromTasks.size, 2);
  assert.ok(fromTasks.has("ch-x") && fromTasks.has(junIdOf({ id: "x3" })));
  assert.equal(buildStarJunColorMap(null as any).size, 0);
});

test("group-star-map-engine: space canvas layers are strictly dark-only, DPR-capped, and cleanly disposed", () => {
  assert.deepEqual(Object.keys(STAR_SPACE_THEMES), ["deep"], "STAR_SPACE_THEMES exposes only the dark deep-space theme");
  assert.equal(STAR_SPACE_THEMES.deep.bgVoid, "#03060c");
  assert.equal((STAR_SPACE_THEMES as Record<string, unknown>).twilight, undefined, "no twilight/light variant exists");
  assert.ok(DEFAULT_DUST_BOUNDS.w > 0 && DEFAULT_DUST_BOUNDS.h > 0);

  // Safe in Node without document
  assert.equal(buildSpaceLayers(), null, "returns null cleanly when document is absent");
  assert.equal(paintSpace(null, { x: 0, y: 0, scale: 1 }, null), false);
  disposeSpaceLayers(null);

  // Mock 2D canvas verification (tracks vignette gradient cache & 9-arg dust clipping)
  const makeMockCanvas = () => {
    const ops: string[] = [];
    const fillRectStyles: unknown[] = [];
    const drawImageArgCounts: number[] = [];
    let radialGradientCount = 0;
    const ctx = {
      globalAlpha: 1,
      fillStyle: "" as unknown,
      scale: () => ops.push("scale"),
      translate: () => ops.push("translate"),
      beginPath: () => {},
      arc: () => {},
      fill: () => ops.push("fill"),
      fillRect: () => {
        ops.push("fillRect");
        fillRectStyles.push(ctx.fillStyle);
      },
      drawImage: (...args: unknown[]) => {
        ops.push("drawImage");
        drawImageArgCounts.push(args.length);
      },
      save: () => ops.push("save"),
      restore: () => ops.push("restore"),
      setTransform: (...args: number[]) => ops.push(`setTransform:${args.join(",")}`),
      createRadialGradient: () => {
        radialGradientCount++;
        return { addColorStop: () => {} };
      },
    };
    return {
      width: 0,
      height: 0,
      clientWidth: 0,
      clientHeight: 0,
      ops,
      fillRectStyles,
      drawImageArgCounts,
      getRadialGradientCount: () => radialGradientCount,
      getContext: (kind: string) => (kind === "2d" ? ctx : null),
    };
  };

  // Even if caller passes an unknown/light theme key, buildSpaceLayers locks to dark deep theme
  const layers = buildSpaceLayers({ createCanvas: makeMockCanvas, dustCount: 120, theme: "twilight" });
  assert.ok(layers, "builds space layers when canvas factory is provided");
  assert.equal(layers.theme, STAR_SPACE_THEMES.deep, "layers always lock to dark deep theme");
  assert.equal(layers.starLayers.length, 2);
  assert.equal(layers.starLayers[0].f, 0.16);
  assert.equal(layers.starLayers[1].f, 0.4);
  assert.ok(layers.dustLayer.width >= 256 && layers.dustLayer.height >= 256);

  const target = makeMockCanvas();
  // Zero viewport is safe no-op
  assert.equal(paintSpace(target, { x: 100, y: 100, scale: 1 }, layers, { width: 0, height: 0 }), false);
  // DPR > 1.5 is capped to 1.5 and paintSpace stays dark (#03060c) regardless of theme arg
  const painted = paintSpace(target, { x: 400, y: 300, scale: 0.9 }, layers, {
    width: 800,
    height: 600,
    dpr: 3,
    theme: "light",
  });
  assert.equal(painted, true);
  assert.equal(target.width, 1200, "DPR capped at 1.5 (800 * 1.5 = 1200)");
  assert.equal(target.height, 900, "DPR capped at 1.5 (600 * 1.5 = 900)");
  assert.equal(target.fillRectStyles[0], "#03060c", "paintSpace always paints dark #03060c void");
  assert.ok(target.ops.some((op) => op.startsWith("setTransform:1.5,0,0,1.5")));
  assert.ok(target.drawImageArgCounts.includes(9), "clips dustLayer via 9-arg source-rect drawImage");
  assert.equal(target.getRadialGradientCount(), 1, "creates radial vignette once");

  // Repeated call with identical viewport reuses cached vignette gradient; zoomed-in cam clips cleanly
  assert.equal(
    paintSpace(target, { x: 260, y: 180, scale: 1.85 }, layers, { width: 800, height: 600, dpr: 3, theme: "deep" }),
    true,
  );
  assert.equal(target.getRadialGradientCount(), 1, "reuses cached vignette gradient on identical viewport/stops");

  // Far-offscreen camera skips dustLayer draw safely without throwing
  const drawsBefore = target.drawImageArgCounts.filter((n) => n === 9).length;
  assert.equal(
    paintSpace(target, { x: 999999, y: 999999, scale: 1.5 }, layers, { width: 800, height: 600, dpr: 1 }),
    true,
  );
  assert.equal(
    target.drawImageArgCounts.filter((n) => n === 9).length,
    drawsBefore,
    "skips dustLayer draw when completely offscreen",
  );

  // Group-seeded determinism: identical group seed yields identical canvas ops; distinct group seeds differ
  const captureSpaceOps = (gid: string) => {
    const seq: string[] = [];
    const factory = () => {
      const ctx = {
        globalAlpha: 1,
        fillStyle: "" as unknown,
        scale: (...a: number[]) => seq.push(`s:${a.map((n) => n.toFixed(2)).join(",")}`),
        translate: (...a: number[]) => seq.push(`t:${a.map((n) => n.toFixed(1)).join(",")}`),
        beginPath: () => {},
        arc: (x: number, y: number, r: number) => seq.push(`a:${x.toFixed(1)},${y.toFixed(1)},${r.toFixed(2)}`),
        fill: () => {},
        fillRect: (x: number, y: number) => seq.push(`r:${x.toFixed(1)},${y.toFixed(1)}`),
        drawImage: () => {},
        save: () => {},
        restore: () => {},
        setTransform: () => {},
        createRadialGradient: () => ({ addColorStop: () => {} }),
      };
      return { width: 0, height: 0, getContext: () => ctx };
    };
    const l = buildSpaceLayers({ createCanvas: factory, dustCount: 60, seed: hashStarStr("space:" + gid) });
    disposeSpaceLayers(l);
    return seq.join("|");
  };
  const opsG1a = captureSpaceOps("g-alpha");
  const opsG1b = captureSpaceOps("g-alpha");
  const opsG2 = captureSpaceOps("g-beta");
  assert.equal(opsG1a, opsG1b, "group-seeded buildSpaceLayers is deterministic across refreshes");
  assert.notEqual(opsG1a, opsG2, "different groups derive distinct deterministic starfields");

  disposeSpaceLayers(layers);
  assert.equal(layers.dustLayer, null);
  assert.equal(layers.starLayers.length, 0);
  assert.equal((layers as Record<string, unknown>)._vigCache, null, "disposeSpaceLayers clears cached vignette");
});

test("group-star-map-engine: resolveStarZoomLod 3-tier hysteresis (macro / mid / micro)", () => {
  assert.equal(STAR_MACRO_ZOOM_ENTER, 0.58);
  assert.equal(STAR_MACRO_ZOOM_EXIT, 0.66);
  assert.equal(resolveStarZoomLod(0.50, "mid"), "macro", "zooming below 0.58 enters macro");
  assert.equal(resolveStarZoomLod(0.62, "macro"), "macro", "hysteresis keeps macro between 0.58 and 0.66");
  assert.equal(resolveStarZoomLod(STAR_MACRO_ZOOM_EXIT, "macro"), "mid", "crossing 0.66 exits macro to mid");
  assert.equal(resolveStarZoomLod(0.62, "mid"), "mid", "hysteresis keeps mid above 0.58");
  assert.equal(resolveStarZoomLod(DETAIL_ZOOM_ENTER - 0.01, "mid"), "mid", "below detail enter stays mid");
  assert.equal(resolveStarZoomLod(DETAIL_ZOOM_ENTER, "mid"), "micro", "reaching detail enter transitions to micro");
  assert.equal(resolveStarZoomLod(1.10, "micro"), "micro", "hysteresis keeps micro above DETAIL_ZOOM_EXIT");
  assert.equal(resolveStarZoomLod(DETAIL_ZOOM_EXIT - 0.01, "micro"), "mid", "dropping below DETAIL_ZOOM_EXIT returns to mid");
  assert.equal(resolveStarZoomLod(1.30, "macro"), "micro", "direct jump from macro to micro succeeds");
  assert.equal(resolveStarZoomLod(0.45, "micro"), "macro", "direct jump from micro to macro succeeds");
  assert.equal(resolveStarZoomLod(0.40, "macro", true), "micro", "forceMicro overrides zoom scale");
});

test("group-star-map-engine: hyperlanes deduplication, task-chain + cross-bot wormhole routes, fit-camera, zero hardcoded c1/ops", () => {
  // Completely custom IDs (NO "c1", NO "ops") across 5 empires
  const provinces = buildProvinces(
    [
      { id: "emp-alpha", name: "星海研发", tasks: [] },
      { id: "emp-beta", name: "星轨质检", tasks: [] },
      { id: "emp-gamma", name: "深空部署", tasks: [] },
      { id: "emp-delta", name: "星图文档", tasks: [] },
      { id: "emp-epsilon", name: "遥测哨兵", tasks: [] },
    ],
    [
      { id: "emp-alpha", name: "星海研发", mine: true, avatar: "pixel:coder:blue" },
      { id: "emp-beta", name: "星轨质检", mine: false, avatar: "pixel:doctor:green" },
      { id: "emp-gamma", name: "深空部署", mine: false, avatar: "pixel:wizard:purple" },
      { id: "emp-delta", name: "星图文档", mine: false, avatar: "pixel:knight:amber" },
      { id: "emp-epsilon", name: "遥测哨兵", mine: false, avatar: "pixel:cat:pink" },
    ],
    ["emp-alpha"],
  );
  const tasks = [
    { id: "s-101", provinceId: "emp-alpha", status: "done", createdAt: 100, chainId: "ch-omega", chainSeq: 1 },
    { id: "s-102", provinceId: "emp-alpha", status: "running", createdAt: 200, chainId: "ch-omega", chainSeq: 2, parentId: "s-101", edgeKind: "follow_up" },
    { id: "s-103", provinceId: "emp-alpha", status: "waiting", createdAt: 300, chainId: "ch-omega", chainSeq: 3, parentId: "s-102", edgeKind: "retry" },
    { id: "s-201", provinceId: "emp-beta", status: "running", createdAt: 400, requester: { kind: "employee", id: "emp-alpha", name: "星海研发" } },
    { id: "s-301", provinceId: "emp-gamma", status: "approval", createdAt: 500, requester: { kind: "employee", id: "emp-beta", name: "星轨质检" } },
    { id: "s-401", provinceId: "emp-delta", status: "queued", createdAt: 600 },
  ];

  const layout = computeGroupRealmLayout({ provinces, tasks });

  // Hyperlanes
  const lanes = buildHyperlanes(layout.coords, layout.fogShapes);
  assert.ok(lanes.length > 0, "builds hyperlanes from real Voronoi layout");
  const laneIds = new Set(lanes.map((l) => l.id));
  assert.equal(laneIds.size, lanes.length, "hyperlanes are strictly deduplicated");
  for (const lane of lanes) {
    assert.notEqual(lane.fromKey, lane.toKey, "no self-loop hyperlanes");
    assert.ok(Number.isFinite(lane.x1) && Number.isFinite(lane.y1) && Number.isFinite(lane.x2) && Number.isFinite(lane.y2));
  }
  assert.ok(lanes.some((l) => !l.fog), "contains occupied star-to-star hyperlanes");
  assert.ok(lanes.some((l) => l.fog), "contains frontier ring1 fog hyperlanes");

  // Distance fallback when edge metadata is absent
  const synthetic = [
    { id: "n1", key: "0,0", cx: 0, cy: 0, provinceId: "p1" },
    { id: "n2", key: "1,0", cx: 140, cy: 10, provinceId: "p1" },
    { id: "n3", key: "2,0", cx: 280, cy: 0, provinceId: "p2" },
  ];
  const fallbackLanes = buildHyperlanes(synthetic, [{ key: "0,1", x: 10, y: 150, fade: false }, { key: "0,2", x: 10, y: 300, fade: true }]);
  assert.ok(fallbackLanes.length >= 2, "distance fallback connects nearby stars");
  assert.ok(fallbackLanes.every((l) => l.toKey !== "0,2" && l.fromKey !== "0,2"), "ring2 fade fog is excluded");

  // Empty safety
  assert.deepEqual(buildHyperlanes([], []), []);
  assert.deepEqual(buildHyperlanes(new Map(), []), []);
  assert.equal(fogSitePosition(null), null);

  // Star routes: intra-empire chains + cross-bot wormholes (deduplicated with layout.relays)
  const routes = buildStarRoutes(layout.coords, provinces, { tasks, relays: layout.relays });
  const chainRoutes = routes.filter((r) => !r.isRelay);
  const wormholes = routes.filter((r) => r.isRelay);
  assert.equal(chainRoutes.length, 2, "2 intra-empire chain routes (s-101->s-102, s-102->s-103)");
  assert.equal(wormholes.length, 2, "2 cross-bot delegation wormholes (deduplicated with layout.relays)");
  assert.ok(chainRoutes.every((r) => r.d.startsWith("M ") && r.d.includes(" Q ") && Number.isFinite(r.mx) && Number.isFinite(r.my)));
  const retryRoute = chainRoutes.find((r) => r.toId === "s-103");
  assert.ok(retryRoute && retryRoute.kind === "retry" && retryRoute.active === true && retryRoute.chainId === "ch-omega");
  const wormholeAlphaToBeta = wormholes.find((r) => r.toId === "s-201");
  assert.ok(wormholeAlphaToBeta && wormholeAlphaToBeta.fromId === capitalNodeId("emp-alpha") && wormholeAlphaToBeta.kind === "relay");
  assert.deepEqual(buildStarRoutes([], []), []);

  // Fit-camera calculation
  assert.deepEqual(computeStarFitCamera([], 0, 0), { x: 0, y: 0, scale: 1 });
  assert.deepEqual(computeStarFitCamera([], 960, 720), { x: 480, y: 360, scale: 1 });
  const cam = computeStarFitCamera(layout.coords, 960, 720, { top: 64, right: 64, bottom: 68, left: 48 });
  assert.ok(Number.isFinite(cam.x) && Number.isFinite(cam.y) && cam.scale >= 0.42 && cam.scale <= 1.08);
  // Every star centroid projects inside the viewport after fitCamera
  for (const pos of layout.coords.values()) {
    const sx = pos.cx * cam.scale + cam.x;
    const sy = pos.cy * cam.scale + cam.y;
    assert.ok(sx >= 0 && sx <= 960 && sy >= 0 && sy <= 720, `star (${sx.toFixed(1)}, ${sy.toFixed(1)}) fits in viewport`);
  }
});

test("group-star-map-engine: Req 3 LOD visibility, Req 2 sector overview click/zoom framing, Req 1 label centering & Req 5 edge labels", () => {
  // Req 3: Routes, hyperlanes, fog probes, task stars, and #seq badges MUST be hidden in overview ("macro"/"mid"/"overview") and visible in detail ("micro"/"detail")
  for (const overviewLod of ["macro", "mid", "overview"]) {
    const vis = resolveStarLodVisibility(overviewLod);
    assert.equal(vis.isDetail, false, `${overviewLod} is not detail`);
    assert.equal(vis.showRoutes, false, `${overviewLod} hides routes`);
    assert.equal(vis.showChainRoutes, false, `${overviewLod} hides internal chain routes`);
    assert.equal(vis.showRelayRoutes, false, `${overviewLod} hides cross-empire routes at overview distance`);
    assert.equal(vis.showRouteTags, false, `${overviewLod} hides route tags`);
    assert.equal(vis.showFleets, false, `${overviewLod} hides moving fleets`);
    assert.equal(vis.showHyperlanes, false, `${overviewLod} hides hyperlanes`);
    assert.equal(vis.showFogProbes, false, `${overviewLod} hides frontier probes`);
    assert.equal(vis.showTaskStars, false, `${overviewLod} hides individual task stars`);
    assert.equal(vis.showChainSeqBadges, false, `${overviewLod} hides #seq sub-node badges`);
    assert.equal(vis.showStarLabels, false, `${overviewLod} hides star labels`);
    assert.equal(vis.showCapitalPlates, false, `${overviewLod} hides capital plates`);
    assert.equal(vis.showSectorLabels, true, `${overviewLod} displays overview sector labels`);
  }
  for (const detailLod of ["micro", "detail"]) {
    const vis = resolveStarLodVisibility(detailLod);
    assert.equal(vis.isDetail, true, `${detailLod} is detail`);
    assert.equal(vis.showRoutes, true, `${detailLod} reveals routes`);
    assert.equal(vis.showChainRoutes, true, `${detailLod} reveals internal chain routes`);
    assert.equal(vis.showRelayRoutes, true, `${detailLod} reveals cross-empire relays`);
    assert.equal(vis.showRouteTags, true, `${detailLod} reveals route tags`);
    assert.equal(vis.showFleets, true, `${detailLod} reveals active fleets`);
    assert.equal(vis.showHyperlanes, true, `${detailLod} reveals hyperlanes`);
    assert.equal(vis.showTaskStars, true, `${detailLod} reveals individual task stars`);
    assert.equal(vis.showChainSeqBadges, true, `${detailLod} reveals #seq sub-node badges`);
    assert.equal(vis.showSectorLabels, false, `${detailLod} hides overview sector labels`);
  }

  // Req 2: Multi-task chain -> zoom-sector; single-task -> open-task
  assert.equal(resolveStarOverviewClickAction(null), "none");
  assert.equal(resolveStarOverviewClickAction({ tasks: [] }), "none");
  assert.equal(resolveStarOverviewClickAction({ isChain: false, tasks: [{ id: "solo" }] }), "open-task");
  assert.equal(resolveStarOverviewClickAction({ isChain: true, tasks: [{ id: "a" }, { id: "b" }] }), "zoom-sector");

  // Layout with single-task, 2-task chain (GLM regression), and 4-task chain for Req 1, Req 2, Req 5
  const provinces = buildProvinces(
    [{ id: "bot-chen", name: "热心市民小陈", tasks: [] }],
    [{ id: "bot-chen", name: "热心市民小陈", mine: true, avatar: "pixel:coder:blue" }],
    [],
  );
  const tasks = [
    { id: "cur-1", provinceId: "bot-chen", status: "done", createdAt: 100, fullTitle: "查 Cursor 改名情况", summary: "已确认未改名" },
    { id: "glm-1", provinceId: "bot-chen", status: "done", createdAt: 200, chainId: "ch-glm", chainSeq: 1, chainTitle: "智谱 GLM 改名情况核查", fullTitle: "核查官网品牌名", summary: "官网仍为智谱清言" },
    { id: "glm-2", provinceId: "bot-chen", status: "running", createdAt: 300, chainId: "ch-glm", chainSeq: 2, parentId: "glm-1", edgeKind: "follow_up", chainTitle: "智谱 GLM 改名情况核查", fullTitle: "复核海外站与文档", plan: [{ content: "比对海外站存档", status: "in_progress" }] },
    { id: "big-1", provinceId: "bot-chen", status: "done", createdAt: 400, chainId: "ch-big", chainSeq: 1, chainTitle: "星图核心引擎改造", fullTitle: "坐标系统重构" },
    { id: "big-2", provinceId: "bot-chen", status: "done", createdAt: 500, chainId: "ch-big", chainSeq: 2, parentId: "big-1", edgeKind: "follow_up", chainTitle: "星图核心引擎改造", fullTitle: "渲染性能优化", summary: "完成 60fps 渲染" },
    { id: "big-3", provinceId: "bot-chen", status: "waiting", createdAt: 600, chainId: "ch-big", chainSeq: 3, parentId: "big-2", edgeKind: "fork", chainTitle: "星图核心引擎改造", fullTitle: "航道动画验收", waiting: "等待确认配色" },
    { id: "big-4", provinceId: "bot-chen", status: "failed", createdAt: 700, chainId: "ch-big", chainSeq: 4, parentId: "big-3", edgeKind: "retry", chainTitle: "星图核心引擎改造", fullTitle: "边界回归修复", error: "构建超时" },
  ];
  const layout = computeGroupRealmLayout({ provinces, tasks });
  const areas = computeJunAreas(layout, tasks);

  const glmArea = areas.get("ch-glm")!;
  const bigArea = areas.get("ch-big")!;
  const soloArea = areas.get("jun:cur-1")!;
  assert.equal(resolveStarOverviewClickAction(glmArea), "zoom-sector");
  assert.equal(resolveStarOverviewClickAction(bigArea), "zoom-sector");
  assert.equal(resolveStarOverviewClickAction(soloArea), "open-task");

  // Req 2: Sector zoom camera ALWAYS enters detail/micro LOD and centers sector in viewport (even in compact viewports!)
  for (const [label, area, vw, vh] of [
    ["2-task desktop", glmArea, 960, 760],
    ["4-task desktop", bigArea, 960, 760],
    ["4-task compact", bigArea, 520, 480],
  ] as const) {
    const zCam = computeStarSectorZoomCamera(area, vw, vh, { top: 64, right: 64, bottom: 68, left: 48 });
    assert.ok(Number.isFinite(zCam.x) && Number.isFinite(zCam.y) && Number.isFinite(zCam.scale), `${label} camera finite`);
    assert.ok(zCam.scale >= DETAIL_ZOOM_ENTER, `${label} scale ${zCam.scale.toFixed(2)} >= DETAIL_ZOOM_ENTER (${DETAIL_ZOOM_ENTER})`);
    assert.equal(resolveZoomLod(zCam.scale, "overview"), "detail", `${label} enters detail zoom LOD`);
    assert.equal(resolveStarZoomLod(zCam.scale, "mid"), "micro", `${label} enters micro star LOD`);
    const sx = area.cx * zCam.scale + zCam.x;
    const sy = area.cy * zCam.scale + zCam.y;
    assert.ok(sx > 40 && sx < vw - 40 && sy > 40 && sy < vh - 40, `${label} sector center (${sx.toFixed(1)}, ${sy.toFixed(1)}) frames cleanly inside ${vw}x${vh}`);
  }

  // Req 1: Sector overview labels & detail star anchors stay centered within their own territories
  for (const [jid, area] of areas.entries()) {
    assert.ok(
      area.cx >= area.bounds.minX && area.cx <= area.bounds.maxX && area.cy >= area.bounds.minY && area.cy <= area.bounds.maxY,
      `overview sector ${jid} anchor (${area.cx.toFixed(1)}, ${area.cy.toFixed(1)}) stays inside sector bounds`,
    );
    const fitted = fitCartographicText(area.tasks[0]?.chainTitle || area.tasks[0]?.fullTitle || "任务", area, area.isChain);
    assert.ok(fitted.lines.length >= 1 && fitted.lines.length <= 2 && fitted.fontSize >= 13, `sector ${jid} fits cleanly in 1-2 lines`);
  }
  for (const t of tasks) {
    const pos = layout.coords.get(t.id)!;
    const xs = pos.allPts.map((p: { x: number }) => p.x);
    const ys = pos.allPts.map((p: { y: number }) => p.y);
    assert.ok(
      pos.cx >= Math.min(...xs) && pos.cx <= Math.max(...xs) && pos.cy >= Math.min(...ys) && pos.cy <= Math.max(...ys),
      `detail star ${t.id} anchor stays inside its own Voronoi cell`,
    );
  }

  // Req 5: buildStarRoutes produces meaningful, concise contextual edge labels (not all generic "后续")
  const routes = buildStarRoutes(layout.coords, provinces, { tasks, relays: layout.relays });
  assert.equal(routes.length, 4, "4 chain edges across glm (1) and big (3)");
  const routeByTo = new Map(routes.map((r) => [r.toId, r]));
  for (const r of routes) {
    assert.ok(typeof r.label === "string" && r.label.trim().length > 0, `route ${r.id} has non-empty label`);
    assert.ok([...r.label].length <= 10, `route ${r.id} label "${r.label}" stays concise`);
  }
  assert.notEqual(routeByTo.get("glm-2")?.label, "后续", `running follow-up shows current active step, got "${routeByTo.get("glm-2")?.label}"`);
  assert.ok(routeByTo.get("glm-2")?.label.includes("海外站"), `running edge reflects in-progress plan step: "${routeByTo.get("glm-2")?.label}"`);
  assert.notEqual(routeByTo.get("big-2")?.label, "后续", `completed follow-up shows outcome, got "${routeByTo.get("big-2")?.label}"`);
  assert.ok(routeByTo.get("big-2")?.label.includes("60fps"), `completed edge reflects summary outcome: "${routeByTo.get("big-2")?.label}"`);
  assert.ok(routeByTo.get("big-3")?.label.includes("确认配色"), `waiting edge reflects waiting reason: "${routeByTo.get("big-3")?.label}"`);
  assert.ok(routeByTo.get("big-4")?.label.includes("构建超时"), `failed edge reflects failure reason: "${routeByTo.get("big-4")?.label}"`);
});

// =========================================================================
// 2. Static & Contract Tests: GroupStarMap.vue & Shell Integration
// =========================================================================

test("GroupStarMap & shell integration static contracts: Vapor SFC, star-* defs, dark-only, zero prototype chrome, zero html mutations", async () => {
  const starMap = await readFile("web/src/GroupStarMap.vue", "utf8");
  const starEngine = await readFile("web/src/group-star-map-engine.js", "utf8");
  const groupChat = await readFile("web/src/GroupChat.vue", "utf8");
  const groupWork = await readFile("web/src/GroupWork.vue", "utf8");
  const icon = await readFile("web/src/Icon.vue", "utf8");

  // Vapor Mode
  assert.match(starMap, /^<script setup vapor>/m, "GroupStarMap.vue must use <script setup vapor>");
  assert.match(icon, /sparkles:\s*"M/, "Icon.vue exposes sparkles icon");

  // Strictly dark-only: zero twilight / light theme variants or global theme branching
  for (const [label, src] of [
    ["GroupStarMap.vue", starMap],
    ["group-star-map-engine.js", starEngine],
  ] as const) {
    assert.doesNotMatch(src, /\btwilight\b/i, `${label} must not contain twilight variant`);
    assert.doesNotMatch(src, /ink-light/, `${label} must not branch on ink-light`);
    assert.doesNotMatch(src, /data-map-mode\s*=\s*["']light["']/, `${label} must not style/set light map mode`);
  }
  assert.ok(!starMap.includes('./theme.js'), "GroupStarMap.vue does not subscribe to global theme toggle");
  assert.ok(starMap.includes('data-map-mode="dark"'), "GroupStarMap.vue locks data-map-mode='dark'");
  assert.ok(starMap.includes("color-scheme: dark;"), "GroupStarMap.vue isolates dark color-scheme");

  // Shared groupSeedOffset & Req 2/3/5/7 Star Map contracts (no duplicated groupSeedOffset in SFCs)
  const territoryMap = await readFile("web/src/GroupTerritoryMap.vue", "utf8");
  assert.ok(!starMap.includes("function groupSeedOffset("), "GroupStarMap.vue imports shared groupSeedOffset instead of duplicating");
  assert.ok(!territoryMap.includes("function groupSeedOffset("), "GroupTerritoryMap.vue imports shared groupSeedOffset instead of duplicating");
  assert.ok(starMap.includes("groupSeedOffset") && territoryMap.includes("groupSeedOffset"), "both maps use shared groupSeedOffset");
  assert.ok(starMap.includes("resolveStarOverviewClickAction") && starMap.includes("computeStarSectorZoomCamera"), "GroupStarMap.vue implements Req 2 overview click-to-zoom vs single-task open");
  assert.ok(starMap.includes("cursor: zoom-in;"), "GroupStarMap.vue shows zoom-in cursor on multi-task chains in overview");
  assert.ok(starMap.includes(':data-show-routes="lodVisibility.showRoutes') && starMap.includes("star-chain-seq-badge"), "GroupStarMap.vue wires Req 3 overview route/sub-node hiding");
  assert.match(starMap, /\.star-stage\[data-zoom-lod="overview"\]\s+:deep\(\[data-layer="routes"\]\)/, "overview CSS strictly hides route layer");
  assert.match(starMap, /\.star-stage\[data-zoom-lod="overview"\]\s+:deep\(\.star-hit\)/, "overview CSS strictly hides individual star sub-nodes");
  assert.ok(starMap.includes("buildGroupSkyConstellations") && starMap.includes('data-layer": "constellations"'), "GroupStarMap.vue renders Req 7 per-group background constellations");
  assert.ok(starMap.includes("mapEdgeLabel(launchKind, { task })"), "GroupStarMap.vue forwards Req 5 task context to mapEdgeLabel");
  assert.ok(starMap.includes("s?.content") && starMap.includes("compactEdgeText"), "GroupStarMap.vue preserves real server task.plan { content, status } and slices large deliverables");

  // 60fps smoothness & 3-tier semantic LOD contracts
  assert.ok(starMap.includes('class="star-pan-layer"'), "wraps SVG in overscanned GPU .star-pan-layer");
  assert.ok(starMap.includes(':data-star-lod="starLod"'), "exposes 3-tier data-star-lod attribute");
  assert.ok(!starMap.includes('filter: "url(#star-neon)"'), "avoids expensive feGaussianBlur filter on huge empire/route paths");
  assert.doesNotMatch(starMap, /\.star-stage\.is-interacting\s+:deep\([^)]*\)\s*\{[^}]*animation-play-state:\s*paused/, "keeps animations live during pan/zoom interaction");

  // Namespaced SVG defs (star-*) and root id
  for (const id of [
    "star-neon",
    "star-tacGrid",
    "star-hatch-marching",
    "star-glow-",
    "star-glow-cap-",
    "star-clip-zhou-",
    "star-clip-jun-",
    "star-arr-main",
    "star-arr-attack",
    "star-arr-retry",
    "star-arr-relay",
    "starWorldRoot",
  ]) {
    assert.ok(starMap.includes(id), `GroupStarMap.vue namespaces SVG id ${id}`);
  }
  for (const cls of [
    "star-marching-hatch",
    "star-marching-frontier",
    "star-marching-ring",
    "star-marching-reticle",
    "star-marching-badge",
    "star-marching-bar-track",
  ]) {
    assert.ok(starMap.includes(cls), `GroupStarMap.vue implements attacking visual class ${cls}`);
  }
  assert.ok(!starMap.includes('id: "worldRoot"'), "does not collide with GroupTerritoryMap #worldRoot");

  // Strip HTML/CSS comments before checking for forbidden prototype chrome markup/styles
  const starMapNoComments = starMap
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");

  // Excludes prototype topbar, command-dock, and city-modal
  for (const forbidden of [
    "VEGA 银河指挥台",
    "派遣舰队",
    "外环拓荒",
    "殖民演示",
    "重新扫描",
    "重绘星图",
    "星云配色",
    "command-dock",
    "commandForm",
    "city-modal",
    'class="topbar"',
  ]) {
    assert.ok(!starMapNoComments.includes(forbidden), `GroupStarMap.vue excludes prototype artifact "${forbidden}"`);
  }

  // Zero document.documentElement mutations & zero global html/body rules
  assert.ok(!starMap.includes("document.documentElement"), "GroupStarMap.vue never mutates document.documentElement");
  assert.match(starMap, /<style scoped>/, "GroupStarMap.vue uses scoped styles");
  assert.doesNotMatch(starMap, /(?:^|\n)\s*(?:html|body|\*)\s*\{/, "no unscoped global html/body/* selectors");

  // Shell wiring in GroupChat.vue & GroupWork.vue
  assert.match(
    groupChat,
    /@click="toggleWork"><Icon name="globe" :size="15" \/><span class="hide-mobile">疆域图<\/span><\/button>\s*<button[^>]*@click="toggleStarMap"><Icon name="sparkles" :size="15" \/><span class="hide-mobile">星空图<\/span><\/button>/,
    "星空图 button sits directly beside 疆域图 in GroupChat header",
  );
  assert.match(groupChat, /:map-kind="workMode"/, "GroupChat passes :map-kind to GroupWork");
  assert.match(groupWork, /defineVaporAsyncComponent\(\(\) => import\("\.\/GroupStarMap\.vue"\)\)/, "GroupWork lazy-loads GroupStarMap in Vapor mode");
  assert.match(groupWork, /<GroupStarMap/, "GroupWork mounts GroupStarMap");
  assert.match(groupWork, /:title="mapKind === 'star' \? '返回星空图' : mapKind === 'list' \? '返回任务面板' : '返回疆域图'"/, "TaskDetail back button reflects active panel kind");
});

// =========================================================================
// 3. Headless Chrome Browser E2E + Verification Screenshots
// =========================================================================

const execFileAsync = promisify(execFile);

test(
  "GroupChat star map browser E2E: switching, canvas+SVG, pan/zoom/grid/tooltip/filter/chain/detail/bot-filter/fullscreen/live-update/themes",
  { skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 300000 },
  async () => {
    const root = process.cwd();
    const temp = join(root, ".tmp");
    const shotDir = process.env.VEGA_STAR_MAP_SCREENSHOT_DIR || temp;
    await mkdir(temp, { recursive: true });
    await mkdir(shotDir, { recursive: true });
    const dir = await mkdtemp(join(temp, "group-star-map-e2e-"));
    const server = await createServer({
      configFile: false,
      root,
      plugins: [vue()],
      server: { host: "127.0.0.1", port: 0, watch: null },
      logLevel: "error",
    });

    try {
      await writeFile(
        join(dir, "index.html"),
        '<!doctype html><html lang="zh-CN" data-theme="ink-dark"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;height:100%}#app{display:flex;height:100vh;min-width:0}#result,#snapshot{display:none}</style><div id="app"></div><pre id="result">pending</pre><pre id="snapshot"></pre><script type="module" src="./fixture.js"></script></html>',
      );

      await writeFile(
        join(dir, "fixture.js"),
        `
        import { createApp, h, nextTick, reactive, vaporInteropPlugin } from 'vue';
        import GroupChat from '/web/src/GroupChat.vue';
        import { setTheme } from '/web/src/theme.js';
        import '/web/src/style.css';

        const pageErrors = [];
        const consoleErrors = [];
        window.addEventListener('error', (e) => pageErrors.push(e.message || String(e.error || e)));
        window.addEventListener('unhandledrejection', (e) => pageErrors.push(String(e.reason || e)));
        const origConsoleError = console.error.bind(console);
        console.error = (...args) => {
          consoleErrors.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' '));
          origConsoleError(...args);
        };

        const check = (ok, msg) => { if (!ok) throw Error(msg); };
        const flush = async (n = 10) => {
          for (let i = 0; i < n; i++) await nextTick();
          await new Promise((r) => setTimeout(r, 80));
        };
        const waitFor = async (pred, tries = 40, stepMs = 80) => {
          for (let i = 0; i < tries; i++) {
            const v = pred();
            if (v) return v;
            await nextTick();
            await new Promise((r) => setTimeout(r, stepMs));
          }
          return pred();
        };
        const inputVal = (el, value) => {
          el.value = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        };
        const parseTransform = (el) => {
          const raw = el?.getAttribute('transform') || '';
          const m = /translate\\(([-\\d.]+),\\s*([-\\d.]+)\\)\\s*scale\\(([-\\d.]+)\\)/.exec(raw);
          return m ? { x: parseFloat(m[1]), y: parseFloat(m[2]), scale: parseFloat(m[3]) } : null;
        };
        const settleReveal = async () => {
          for (let i = 0; i < 35; i++) {
            const root = document.querySelector('#starWorldRoot');
            if (root && !root.classList.contains('reveal')) break;
            for (const anim of document.getAnimations?.() || []) {
              if (anim.effect?.getTiming?.().iterations === 1) {
                try { anim.finish(); } catch {}
              }
            }
            await new Promise((r) => setTimeout(r, 70));
          }
          await flush(4);
        };
        const assertNoDuplicateSvgIds = (stageLabel) => {
          const seen = new Map();
          const dups = [];
          for (const el of document.querySelectorAll('svg [id]')) {
            const id = el.getAttribute('id');
            if (!id) continue;
            seen.set(id, (seen.get(id) || 0) + 1);
            if (seen.get(id) === 2) dups.push(id);
          }
          check(dups.length === 0, stageLabel + ': duplicate SVG IDs found: ' + dups.join(', '));
        };

        const mode = new URLSearchParams(location.search).get('mode') || 'verify';
        const isSingleBotFixture = mode === 'screenshot-mid' || mode === 'verify-single-bot';
        const isDeterminismClean = mode === 'verify-determinism-clean';
        const isDeterminismDelayed = mode === 'verify-determinism-delayed';
        setTheme(mode === 'screenshot-light' ? 'ink-light' : 'ink-dark');

        const parseTranslateOnly = (el) => {
          const raw = el?.getAttribute('transform') || '';
          const m = /translate\\(([-\\d.]+),\\s*([-\\d.]+)\\)/.exec(raw);
          return m ? { x: parseFloat(m[1]), y: parseFloat(m[2]) } : null;
        };
        const rectOverlapArea = (a, b) => {
          const x = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
          const y = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
          return x * y;
        };
        const assertCapitalPlatesVisible = (svgEl, label, opts = {}) => {
          const { expectCompact = true, expectCounterScaled = false, checkZeroJunOverlap = true } = opts;
          const plates = [...svgEl.querySelectorAll('.capital-plate-wrap')];
          const caps = [...svgEl.querySelectorAll('.capital-star-hit')];
          check(plates.length === caps.length && plates.length > 0, label + ': every capital renders a .capital-plate-wrap (' + plates.length + '/' + caps.length + ')');
          const visibleJuns = checkZeroJunOverlap
            ? [...svgEl.querySelectorAll('.star-jun-label')].filter((el) => parseFloat(getComputedStyle(el).opacity) >= 0.4)
            : [];
          for (const plate of plates) {
            const op = parseFloat(getComputedStyle(plate).opacity);
            check(op >= 0.85, label + ': capital plate must be visible (opacity >= 0.85, got ' + op + ')');
            const titleEl = plate.querySelector('.capital-plate-title');
            const titleText = (titleEl?.textContent || '').trim();
            check(titleText.length > 0, label + ': capital plate title text must be non-empty');
            const rect = plate.getBoundingClientRect();
            check(rect.width >= 40 && rect.height >= 9, label + ': capital plate rendered bounds must be readable: ' + JSON.stringify(rect));
            const compactBg = plate.querySelector('.capital-plate-bg-compact');
            const fullBg = plate.querySelector('.capital-plate-bg-full');
            const subEl = plate.querySelector('.capital-plate-sub');
            if (expectCompact) {
              check(!!compactBg && getComputedStyle(compactBg).display !== 'none', label + ': compact capital pill visible');
              check(!!fullBg && getComputedStyle(fullBg).display === 'none', label + ': full 2-line capital rect hidden in far view');
              check(!!subEl && getComputedStyle(subEl).display === 'none', label + ': verbose capital subtitle hidden in far view');
            } else {
              check(!!compactBg && getComputedStyle(compactBg).display === 'none', label + ': compact capital pill hidden in micro');
              check(!!fullBg && getComputedStyle(fullBg).display !== 'none', label + ': full 2-line capital rect visible in micro');
              check(!!subEl && getComputedStyle(subEl).display !== 'none' && (subEl.textContent || '').trim().length > 0, label + ': capital subtitle visible in micro');
            }
            const mScale = /scale\\(([-\\d.]+)\\)/.exec(plate.getAttribute('transform') || '');
            const cScale = mScale ? parseFloat(mScale[1]) : NaN;
            check(Number.isFinite(cScale) && cScale >= 1 && cScale <= 1.6, label + ': valid capped capital counter-scale: ' + plate.getAttribute('transform'));
            if (expectCounterScaled) {
              check(cScale > 1.05 && cScale <= 1.6, label + ': capital plate counter-scales >1.05 in far zoom: ' + cScale);
            } else if (!expectCompact) {
              check(Math.abs(cScale - 1) < 0.01, label + ': capital plate scale is 1 in micro zoom: ' + cScale);
            }
            for (const junEl of visibleJuns) {
              const junRect = junEl.getBoundingClientRect();
              const ov = rectOverlapArea(rect, junRect);
              check(
                ov === 0,
                label + ': capital plate "' + titleText + '" overlaps jun label "' + (junEl.textContent || '').trim() + '" by ' + ov.toFixed(1) + 'px2: cap=' + JSON.stringify(rect) + ' jun=' + JSON.stringify(junRect),
              );
            }
          }
        };
        const assertNoNaNTransforms = (svgEl, label) => {
          for (const el of svgEl.querySelectorAll('[transform], path[d]')) {
            const tr = el.getAttribute('transform') || '';
            const d = el.getAttribute('d') || '';
            check(!tr.includes('NaN') && !d.includes('NaN'), label + ': found NaN in SVG element ' + el.outerHTML.slice(0, 140));
          }
          for (const el of svgEl.querySelectorAll('.star-jun-label, .empire-watermark')) {
            const p = parseTranslateOnly(el);
            check(!!p && Number.isFinite(p.x) && Number.isFinite(p.y), label + ': invalid translate on ' + el.getAttribute('class') + ': ' + el.getAttribute('transform'));
          }
        };
        const settleLodTransitions = async () => {
          await flush(2);
          for (const anim of document.getAnimations?.() || []) {
            if (anim.effect?.getTiming?.().iterations === 1) {
              try { anim.finish(); } catch {}
            }
          }
          await flush(2);
        };

        const state = reactive({ selectedTask: null, revision: 0, user: { id: 'u1', role: 'operator' } });
        const groupId = isSingleBotFixture ? 'g-single-bot' : 'g-star';
        const group = isSingleBotFixture
          ? {
              id: 'g-single-bot',
              name: '小陈情报核查群',
              bulletin: '核查产品改名与公开动态。',
              users: [{ id: 'u1', name: 'youbin' }],
              employees: [
                { id: 'bot-chen', name: '热心市民小陈', mine: true, avatar: 'pixel:coder:blue' },
              ],
              running: [],
            }
          : {
              id: 'g-star',
              name: '深空联合研发群',
              bulletin: '研发负责编码，质检负责回归，发布负责上线，文档负责规范。',
              users: [{ id: 'u1', name: 'youbin' }],
              employees: [
                { id: 'bot-dev', name: '星海研发', mine: true, avatar: 'pixel:coder:blue' },
                { id: 'bot-qa', name: '星轨质检', mine: false, ownerName: 'chen', avatar: 'pixel:doctor:green' },
                { id: 'bot-rel', name: '深空部署', mine: false, ownerName: 'lin', avatar: 'pixel:wizard:purple' },
                { id: 'bot-doc', name: '星图文档', mine: false, ownerName: 'wu', avatar: 'pixel:knight:amber' },
              ],
              running: ['bot-dev'],
            };
        const membersData = isSingleBotFixture
          ? [
              {
                id: 'bot-chen', name: '热心市民小陈', mine: true, tasks: [
                  { id: 'cur-1', text: '查 Cursor 改名情况', status: 'done', createdAt: 100, requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
                  { id: 'glm-1', text: '智谱 GLM 改名情况核查', chainTitle: '智谱 GLM 改名情况核查', status: 'done', createdAt: 200, chainId: 'ch-glm', chainSeq: 1, requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
                  { id: 'glm-2', text: '复核智谱 GLM 是否改名', chainTitle: '智谱 GLM 改名情况核查', status: 'done', createdAt: 300, chainId: 'ch-glm', chainSeq: 2, parentId: 'glm-1', edgeKind: 'follow_up', requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
                ],
              },
            ]
          : [
              {
                id: 'bot-dev', name: '星海研发', mine: true, tasks: [
                  { id: 'dev-1', text: '星图着色器与坐标底座', chainTitle: '星空图核心引擎改造', status: 'done', createdAt: 100, chainId: 'ch-star', chainSeq: 1, requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
                  { id: 'dev-2', text: '超空间航道碰撞优化', chainTitle: '星空图核心引擎改造', status: 'waiting', waiting: '请确认星系命名规则与缩放阈值', createdAt: 200, chainId: 'ch-star', chainSeq: 2, parentId: 'dev-1', edgeKind: 'follow_up', requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
                  { id: 'dev-3', text: '跃迁舰队动画节流', chainTitle: '星空图核心引擎改造', status: 'running', createdAt: 300, chainId: 'ch-star', chainSeq: 3, parentId: 'dev-2', edgeKind: 'fork', plan: [{ content: '抽离航道层', status: 'completed' }, { content: '接入节流控制', status: 'in_progress' }], requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
                  { id: 'dev-4', text: '旧版星云脚本（已封存）', status: 'sealed', createdAt: 350, requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
                  { id: 'dev-5', text: '临时压测轨道（已停止）', status: 'stopped', createdAt: 360, requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
                ],
              },
              {
                id: 'bot-qa', name: '星轨质检', mine: false, tasks: [
                  { id: 'qa-1', text: '星图交互全量回归', status: 'done', createdAt: 400, requester: { kind: 'employee', id: 'bot-dev', name: '星海研发' }, canControl: false },
                  { id: 'qa-2', text: '暗黑主题对比度巡检', status: 'failed', error: '部分边界对比度不足', createdAt: 450, parentId: 'qa-1', chainId: 'ch-qa', chainSeq: 2, edgeKind: 'retry', requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
                  { id: 'qa-3', text: '双指捏合手势验收', status: 'running', createdAt: 470, requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
                ],
              },
              {
                id: 'bot-rel', name: '深空部署', mine: false, tasks: [
                  { id: 'rel-1', text: '灰度集群审批合入', status: 'approval', approval: '批准合入 release/star-map？', createdAt: 500, requester: { kind: 'employee', id: 'bot-qa', name: '星轨质检' }, canControl: true },
                  { id: 'rel-2', text: '废弃旧镜像清理', status: 'cancelled', createdAt: 550, requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
                ],
              },
              {
                id: 'bot-doc', name: '星图文档', mine: false, tasks: [
                  { id: 'doc-1', text: '补充星图操作指南', status: 'queued', createdAt: 580, requester: { kind: 'employee', id: 'bot-dev', name: '星海研发' }, canControl: true },
                  { id: 'doc-2', text: '外部接口联调等待', status: 'deferred', createdAt: 590, plan: [{ content: '提交联调工单', status: 'completed' }, { content: '等待外部接口回调', status: 'in_progress' }], requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
                ],
              },
            ];

        const allMessages = [
          { seq: 1, role: 'user', text: '各位同步一下星空图进度', author: { kind: 'user', id: 'u1', name: 'youbin' } },
          { seq: 2, role: 'user', text: '@星海研发 开始推进星空图核心引擎改造', author: { kind: 'user', id: 'u1', name: 'youbin' }, topicTaskId: 'dev-2' },
          { seq: 3, role: 'assistant', text: '收到，超空间航道碰撞优化需要确认阈值', author: { kind: 'employee', id: 'bot-dev', name: '星海研发' }, topicTaskId: 'dev-2', tasks: [{ id: 'dev-2', title: '超空间航道碰撞优化', status: 'waiting' }] },
          { seq: 4, role: 'assistant', text: '星轨质检环境已准备完毕', author: { kind: 'employee', id: 'bot-qa', name: '星轨质检' } },
        ];
        const sentPayloads = [];

        let releaseDelayedTasks = null;
        const delayedTasksGate = isDeterminismDelayed ? new Promise((r) => { releaseDelayedTasks = r; }) : null;
        const api = async (path, method = 'GET', body) => {
          if (path.includes('/messages?')) {
            const q = new URLSearchParams(path.split('?')[1]);
            const topicTaskId = q.get('topicTaskId');
            const employeeId = q.get('employeeId');
            const scoped = topicTaskId
              ? allMessages.filter((m) => m.topicTaskId === topicTaskId)
              : employeeId
                ? allMessages.filter((m) => m.author?.id === employeeId || (m.text || '').includes('@星海研发'))
                : allMessages;
            return {
              group,
              messages: scoped,
              hasMore: false,
              lastSeq: scoped.at(-1)?.seq || 0,
              taskStatus: { 'dev-2': 'waiting' },
              taskMeta: { 'dev-2': { id: 'dev-2', title: '超空间航道碰撞优化', status: 'waiting', employeeId: 'bot-dev' } },
            };
          }
          if (path.endsWith('/messages') && method === 'POST') {
            sentPayloads.push(body);
            allMessages.push({ seq: allMessages.length + 1, role: 'user', text: body.text, topicTaskId: body.topicTaskId, author: { kind: 'user', id: 'u1', name: 'youbin' } });
            return {};
          }
          if (path.endsWith('/read')) return {};
          if (path.startsWith('/groups/' + groupId + '/tasks?')) {
            if (delayedTasksGate) await delayedTasksGate;
            return { members: membersData.map((m) => ({ ...m, tasks: isDeterminismDelayed ? [...m.tasks].reverse() : [...m.tasks] })) };
          }
          if (path.startsWith('/groups/' + groupId + '/tasks/')) {
            const taskId = path.split('/').at(-1);
            if (method === 'POST' && body?.action === 'rename_chain') {
              const target = membersData.flatMap((m) => m.tasks).find((t) => t.id === taskId);
              if (target?.chainId) {
                for (const m of membersData) for (const t of m.tasks) if (t.chainId === target.chainId) t.chainTitle = body.chainTitle;
              } else if (target) {
                target.chainTitle = body.chainTitle;
              }
              return { ok: true, chainTitle: body.chainTitle };
            }
            const found = membersData.flatMap((m) => m.tasks).find((t) => t.id === taskId);
            return found || { id: taskId, text: '未知任务', status: 'done', canControl: true };
          }
          return {};
        };

        const app = createApp({
          render: () => h(GroupChat, {
            api,
            user: state.user,
            groupId,
            myEmployees: [],
            revision: state.revision,
            selectedTask: state.selectedTask,
            onTaskChange: (t) => { state.selectedTask = t; },
          }),
        }).use(vaporInteropPlugin);

        try {
          if (isDeterminismDelayed) {
            localStorage.setItem('vega:group-map-cells:' + groupId, JSON.stringify({ '__sentinel__': { q: 9, r: -9 } }));
          }
          app.mount('#app');
          await waitFor(() => document.querySelector('.world-svg') && document.querySelector('.realm-stage'));
          if (isDeterminismDelayed) {
            const headerButtonsEarly = [...document.querySelectorAll('.page-header .actions button')];
            const starBtnEarly = headerButtonsEarly.find((b) => b.textContent.includes('星空图'));
            starBtnEarly.click();
            await waitFor(() => !!document.querySelector('.star-stage svg.star-world-svg'));
            await flush(4);
            const midStorage = JSON.parse(localStorage.getItem('vega:group-map-cells:' + groupId) || '{}');
            check(!!midStorage['__sentinel__'], 'loading=true empty-members frame must NOT wipe localStorage cells on Star Map: ' + JSON.stringify(midStorage));
            releaseDelayedTasks();
            await waitFor(() => document.querySelectorAll('.star-stage svg.star-world-svg .star-hit').length === 12, 50, 60);
            await settleReveal();
            const starStageD = document.querySelector('.star-stage');
            const starSvgD = starStageD.querySelector('svg.star-world-svg');
            const canvasD = starStageD.querySelector('canvas.star-space-canvas');
            const ctxD = canvasD.getContext('2d');
            const samplePts = [[40, 40], [220, 180], [480, 360], [720, 520]].map(([px, py]) => [...ctxD.getImageData(px, py, 1, 1).data]);
            const snap = {
              rootTransform: starSvgD.querySelector('#starWorldRoot')?.getAttribute('transform'),
              stars: [...starSvgD.querySelectorAll('.star-hit')].map((el) => [el.getAttribute('data-map-task-id'), el.getAttribute('transform'), el.getAttribute('data-star-name'), el.getAttribute('data-star-realm'), el.getAttribute('data-star-asterism')]).sort((a, b) => a[0].localeCompare(b[0])),
              cells: [...starSvgD.querySelectorAll('.star-cell')].map((el) => [el.getAttribute('data-hit-id'), el.getAttribute('d')]).sort((a, b) => a[0].localeCompare(b[0])),
              juns: [...starSvgD.querySelectorAll('.star-jun-label')].map((el) => [el.getAttribute('data-map-jun-id'), el.getAttribute('transform')]).sort((a, b) => a[0].localeCompare(b[0])),
              watermarks: [...starSvgD.querySelectorAll('.empire-watermark')].map((el) => [el.getAttribute('data-empire-banner-id'), el.getAttribute('transform')]).sort((a, b) => a[0].localeCompare(b[0])),
              persisted: JSON.parse(localStorage.getItem('vega:group-map-cells:' + groupId) || '{}'),
              canvasSamples: samplePts,
            };
            document.querySelector('#snapshot').textContent = JSON.stringify(snap);
            document.querySelector('#result').textContent = 'ok';
            throw '__STOP__';
          }
          await flush(6);

          // 1. Default mount renders 疆域图 without regression; 星空图 button sits right next to it
          const headerButtons = [...document.querySelectorAll('.page-header .actions button')];
          const territoryBtn = headerButtons.find((b) => b.textContent.includes('疆域图'));
          const starBtn = headerButtons.find((b) => b.textContent.includes('星空图'));
          check(!!territoryBtn && !!starBtn, 'both 疆域图 and 星空图 buttons render in header');
          check(territoryBtn.nextElementSibling === starBtn, '星空图 button sits immediately next to 疆域图');
          check(territoryBtn.classList.contains('active') && territoryBtn.getAttribute('aria-expanded') === 'true', '疆域图 is active by default');
          check(!starBtn.classList.contains('active') && starBtn.getAttribute('aria-expanded') === 'false', '星空图 is inactive by default');
          check(!!document.querySelector('.world-svg') && !!document.querySelector('.realm-stage'), '疆域图 renders cleanly on default mount');
          check(!document.querySelector('.star-stage'), 'GroupStarMap is lazy-mounted only after first switch');

          // Finish territory jigsaw entrance before switching / screenshot
          for (let i = 0; i < 30 && document.querySelector('.jigsaw-entrance-canvas'); i++) {
            await new Promise((r) => setTimeout(r, 40));
          }
          await flush(4);
          if (mode === 'screenshot-switch') {
            // Capture territory -> click star map -> capture crisp switched state
            starBtn.click();
            await waitFor(() => document.querySelector('.star-stage svg.star-world-svg .star-hit'));
            await settleReveal();
            check(starBtn.classList.contains('active') && !!document.querySelector('.star-stage'), 'switched cleanly for switch screenshot');
            document.querySelector('#result').textContent = 'ok';
            throw '__STOP__';
          }

          // 2. Click 星空图 -> switches cleanly, renders canvas + 9-layer SVG, zero prototype chrome, zero html mutation
          starBtn.click();
          await waitFor(() => document.querySelector('.star-stage svg.star-world-svg .star-hit'));
          await settleReveal();

          check(starBtn.classList.contains('active') && starBtn.getAttribute('aria-expanded') === 'true', '星空图 button highlights active');
          check(!territoryBtn.classList.contains('active') && territoryBtn.getAttribute('aria-expanded') === 'false', '疆域图 button becomes inactive');

          const starStage = document.querySelector('.star-stage');
          const territoryPane = document.querySelector('.realm-stage')?.closest('.map-pane');
          const starPane = starStage?.closest('.map-pane');
          check(!!starStage && getComputedStyle(starPane).display !== 'none', 'GroupStarMap is visible');
          check(!!territoryPane && getComputedStyle(territoryPane).display === 'none', 'GroupTerritoryMap is hidden via v-show');

          const canvas = starStage.querySelector('canvas.star-space-canvas');
          const starSvg = starStage.querySelector('svg.star-world-svg');
          check(!!canvas && canvas.width > 0 && canvas.height > 0, 'deep-space canvas has non-zero dimensions: ' + canvas?.width + 'x' + canvas?.height);
          const ctx2d = canvas.getContext('2d');
          const sample = ctx2d.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data;
          check(sample[3] > 0, 'deep-space canvas is actively painted (alpha=' + sample[3] + ')');

          // Zero NaN anywhere in SVG attributes
          assertNoNaNTransforms(starSvg, isSingleBotFixture ? 'single-bot star map' : '4-bot star map');

          // Dedicated 1-bot red-box regression check (matches image.png: 1 bot + 1 solo task + 1 two-star chain)
          if (isSingleBotFixture) {
            await settleLodTransitions();
            check(starStage.getAttribute('data-zoom-lod') === 'overview', '1-bot default LOD is overview: ' + starStage.getAttribute('data-zoom-lod'));
            check(starStage.getAttribute('data-star-lod') === 'mid', '1-bot default star LOD is mid: ' + starStage.getAttribute('data-star-lod'));
            check(starStage.getAttribute('data-show-routes') === '0', '1-bot overview sets data-show-routes=0');
            const glmLabel = starSvg.querySelector('.star-jun-label[data-map-chain-id="ch-glm"]');
            const curLabel = starSvg.querySelector('.star-jun-label[data-map-jun-id="jun:cur-1"]');
            check(!!glmLabel && !!curLabel, 'both chain and solo sector labels render in 1-bot mid LOD');
            check(parseFloat(getComputedStyle(glmLabel).opacity) > 0.85, '2-star chain label is visible in mid LOD');
            check(getComputedStyle(starSvg.querySelector('.star-label-wrap')).opacity === '0', 'individual star labels fade out in mid LOD');
            const midRouteTag = starSvg.querySelector('.star-route-tag');
            if (midRouteTag) check(getComputedStyle(midRouteTag).opacity === '0', 'route tags fade out in 1-bot mid LOD');
            assertCapitalPlatesVisible(starSvg, '1-bot mid LOD', { expectCompact: true, expectCounterScaled: false, checkZeroJunOverlap: true });

            // Req 3 regression (matches user screenshot): NO routes, NO hyperlanes, NO #2 sub-node visible in overview!
            const glmRoute = starSvg.querySelector('.star-route');
            const glmGlow = starSvg.querySelector('.star-route-glow-group');
            const glmSeq = starSvg.querySelector('.star-chain-seq-badge');
            const glmHit = starSvg.querySelector('.star-hit');
            const glmLane = starSvg.querySelector('.star-lane');
            check(!!glmRoute && getComputedStyle(glmRoute).opacity === '0' && getComputedStyle(glmRoute).visibility === 'hidden', '1-bot overview hides internal chain route arrow');
            check(!!glmGlow && getComputedStyle(glmGlow).opacity === '0' && getComputedStyle(glmGlow).visibility === 'hidden', '1-bot overview hides route glow');
            check(!!glmHit && getComputedStyle(glmHit).opacity === '0' && getComputedStyle(glmHit).pointerEvents === 'none', '1-bot overview hides task star sub-nodes');
            check(!!glmSeq && getComputedStyle(glmSeq).visibility === 'hidden', '1-bot overview hides #2 chain sequence badge');
            check(!!glmLane && getComputedStyle(glmLane).opacity === '0' && getComputedStyle(glmLane).visibility === 'hidden', '1-bot overview hides hyperlanes');
            check(starSvg.querySelectorAll('.star-constellation').length >= 6, '1-bot renders group-varied background constellations');

            // Verify 2-star chain label world anchor lies strictly inside its own 2-cell sector bounding box
            const glmAnchor = parseTranslateOnly(glmLabel);
            const cell1Box = starSvg.querySelector('.star-cell[data-hit-id="glm-1"]').getBBox();
            const cell2Box = starSvg.querySelector('.star-cell[data-hit-id="glm-2"]').getBBox();
            const sectorMinX = Math.min(cell1Box.x, cell2Box.x);
            const sectorMaxX = Math.max(cell1Box.x + cell1Box.width, cell2Box.x + cell2Box.width);
            const sectorMinY = Math.min(cell1Box.y, cell2Box.y);
            const sectorMaxY = Math.max(cell1Box.y + cell1Box.height, cell2Box.y + cell2Box.height);
            check(
              glmAnchor.x >= sectorMinX && glmAnchor.x <= sectorMaxX && glmAnchor.y >= sectorMinY && glmAnchor.y <= sectorMaxY,
              '2-star chain label anchor lies strictly inside its own 2-cell sector: anchor=' + JSON.stringify(glmAnchor) + ' sector=' + JSON.stringify({ sectorMinX, sectorMaxX, sectorMinY, sectorMaxY }),
            );

            // Verify ZERO screen overlap with the capital star glyph and center distance > 90px
            const capGlyphRect = starSvg.querySelector('.capital-star-hit .star-glyph').getBoundingClientRect();
            const glmLabelRect = glmLabel.getBoundingClientRect();
            const overlap = rectOverlapArea(glmLabelRect, capGlyphRect);
            const dist = Math.hypot(
              (glmLabelRect.left + glmLabelRect.right) / 2 - (capGlyphRect.left + capGlyphRect.right) / 2,
              (glmLabelRect.top + glmLabelRect.bottom) / 2 - (capGlyphRect.top + capGlyphRect.bottom) / 2,
            );
            check(overlap === 0, '2-star chain label has ZERO overlap with capital star glyph: overlap=' + overlap.toFixed(1) + ' label=' + JSON.stringify(glmLabelRect) + ' cap=' + JSON.stringify(capGlyphRect));
            check(dist > 90, '2-star chain label stays >90px clear of capital center: dist=' + dist.toFixed(1));
            check(pageErrors.length === 0 && consoleErrors.length === 0, 'zero errors in 1-bot red-box regression');
            document.querySelector('#result').textContent = 'ok';
            throw '__STOP__';
          }

          check(!!starSvg && starSvg.querySelectorAll('.capital-star-hit').length === 4, 'all 4 bot capitals render on star map');
          check(starSvg.querySelectorAll('.star-hit').length === 12, 'all 12 task star systems render on star map');
          // Verify rendered star names are globally unique & strictly conform to each empire's celestial realm + chain asterism
          const renderedCaps = [...starSvg.querySelectorAll('.capital-star-hit')];
          const renderedStars = [...starSvg.querySelectorAll('.star-hit')];
          const capRealmByBot = new Map(renderedCaps.map((el) => [el.getAttribute('data-map-bot-id'), el.getAttribute('data-star-realm')]));
          check(new Set(capRealmByBot.values()).size === 4, '4 bot empires occupy 4 distinct celestial realms: ' + JSON.stringify([...capRealmByBot.entries()]));
          const allRenderedNames = [
            ...renderedCaps.map((el) => el.getAttribute('data-star-name')),
            ...renderedStars.map((el) => el.getAttribute('data-star-name')),
          ];
          check(allRenderedNames.every(Boolean) && new Set(allRenderedNames).size === allRenderedNames.length, 'all 16 rendered star names (4 capitals + 12 tasks) are strictly unique: ' + allRenderedNames.join(', '));
          const devChainAsts = new Set(['dev-1', 'dev-2', 'dev-3'].map((id) => starSvg.querySelector('[data-map-task-id="' + id + '"]')?.getAttribute('data-star-asterism')));
          check(devChainAsts.size === 1, '3-task chain ch-star shares one cohesive asterism: ' + JSON.stringify([...devChainAsts]));
          for (const id of ['dev-1', 'dev-2', 'dev-3', 'dev-4', 'dev-5']) {
            check(starSvg.querySelector('[data-map-task-id="' + id + '"]')?.getAttribute('data-star-realm') === capRealmByBot.get('bot-dev'), id + ' matches bot-dev celestial realm');
          }
          check(starSvg.querySelectorAll('.star-cell').length === 16, 'all 16 territory cells render (4 capitals + 12 tasks)');
          // Attacking (marching) visual representation for BOTH running (dev-3, qa-3) AND deferred (doc-2) tasks!
          check(starSvg.querySelectorAll('.star-cell.tile-marching').length === 3, 'all 3 running + deferred cells get tile-marching class');
          check(starSvg.querySelectorAll('.star-marching-hatch').length === 3, 'all 3 attacking cells render diagonal tactical hatch overlay');
          check(starSvg.querySelectorAll('.star-marching-frontier').length === 3, 'all 3 attacking cells render animated dashed frontier outline');
          check(starSvg.querySelectorAll('.star-hit.is-marching').length === 3, 'all 3 running + deferred stars render is-marching state');
          check(starSvg.querySelectorAll('.star-marching-ring').length === 6, 'all 3 attacking stars render dual pulsing radar rings');
          check(starSvg.querySelectorAll('.star-marching-reticle').length === 3, 'all 3 attacking stars render rotating tactical target-lock reticle');
          check(starSvg.querySelectorAll('.star-marching-badge').length === 3 && [...starSvg.querySelectorAll('.star-marching-badge')].every((el) => el.textContent.trim() === '攻'), 'all 3 attacking stars render 攻 assault emblem');
          check(starSvg.querySelectorAll('.star-marching-bar-track').length === 3, 'all 3 attacking stars render progress bar track');
          check(starSvg.querySelectorAll('.star-route.active.attack').length === 3, 'all 3 attacking routes use vivid attack styling');
          check(starSvg.querySelectorAll('.star-fleet.attack').length === 3, 'all 3 attacking routes animate glowing assault fleet chevrons');
          check(!!starSvg.querySelector('.star-hit[data-map-task-id="doc-2"].is-marching .star-marching-bar-fill'), 'deferred star doc-2 stays attacking with real plan progress fill');
          check(!starSvg.querySelector('.star-hit[data-map-task-id="qa-3"] .star-marching-bar-fill'), 'running star qa-3 without plan shows clean empty track without fake fill');
          check(starSvg.querySelector('.star-jun-label[data-map-jun-id="jun:qa-3"]')?.textContent.includes('⚔ 进攻中'), 'running solo sector displays ⚔ 进攻中 badge');
          check(starSvg.querySelector('.star-jun-label[data-map-jun-id="jun:doc-2"]')?.textContent.includes('⚔ 等待外部'), 'deferred solo sector displays ⚔ 等待外部 badge');
          check(getComputedStyle(starSvg.querySelector('.star-marching-frontier')).animationPlayState === 'running', 'attacking frontier outline animates live');
          check(parseFloat(getComputedStyle(starSvg.querySelector('.star-marching-frontier')).opacity) > 0.7, 'attacking frontier outline stays visible in overview LOD');
          check(starSvg.querySelectorAll('.empire-ribbon').length === 4, 'all 4 empire glow ribbons render');
          check(starSvg.querySelectorAll('.star-constellation').length >= 6, 'background constellations render in deep space');
          check(starSvg.querySelectorAll('.star-field-named').length >= 8, 'named bright field stars render in deep space');
          check(starSvg.querySelectorAll('.star-lane').length >= 10, 'hyperlanes render');
          check(starSvg.querySelectorAll('.star-route').length >= 5, 'task-chain + wormhole routes render');
          check(starSvg.querySelectorAll('.star-route.relay').length >= 3, 'all 3 cross-bot wormhole relays render');
          check(starSvg.querySelectorAll('.empire-watermark').length === 4, 'all 4 empire watermarks render');
          check(starSvg.querySelectorAll('.star-jun-label').length >= 8, 'all junAreas (chains + solos) render wrapped sector labels');

          // Zero-compromise animation & no-blur checks
          check(starSvg.querySelectorAll('[filter*="star-neon"]').length === 0, 'no huge empire/route paths use expensive url(#star-neon) filter');
          check(starSvg.querySelectorAll('.star-empire-glow').length >= 12, 'multi-stroke 3-pass luminous empire borders render');
          check(starSvg.querySelectorAll('.star-route-glow-group .star-route-glow').length >= 10, 'multi-stroke 2-pass luminous route glows render');
          check(starSvg.querySelectorAll('animateMotion').length >= 3, 'SMIL fleet chevrons animate along active routes');
          check(getComputedStyle(starSvg.querySelector('.star-pulse-ring')).animationPlayState === 'running', 'beacon pulse rings stay live');
          check(getComputedStyle(starSvg.querySelector('.star-orbit')).animationPlayState === 'running', 'star orbital rings stay live');
          check(getComputedStyle(starSvg.querySelector('.star-route.active')).animationPlayState === 'running', 'active routes animate live');

          // ZERO prototype topbar / command-dock / city-modal
          const stageText = starStage.textContent || '';
          check(!starStage.querySelector('.topbar, .command-dock, #commandForm, .city-modal'), 'zero prototype chrome elements inside star stage');
          check(!document.querySelector('.command-dock, #commandForm, .city-modal'), 'zero prototype dock/modal anywhere in document');
          check(!stageText.includes('VEGA 银河指挥台') && !stageText.includes('派遣舰队') && !stageText.includes('外环拓荒') && !stageText.includes('殖民演示'), 'zero prototype command labels');

          // ZERO document.documentElement mutations
          check(document.documentElement.getAttribute('data-mode') === null, 'html data-mode untouched');
          check(document.documentElement.getAttribute('data-grid') === null, 'html data-grid untouched');
          check(document.documentElement.getAttribute('data-hidden') === null, 'html data-hidden untouched');
          check(document.documentElement.getAttribute('data-speed') === null, 'html data-speed untouched');

          // ZERO duplicate SVG IDs with both maps in DOM
          assertNoDuplicateSvgIds('after switching to star map');

          if (isDeterminismClean) {
            const ctxC = canvas.getContext('2d');
            const samplePts = [[40, 40], [220, 180], [480, 360], [720, 520]].map(([px, py]) => [...ctxC.getImageData(px, py, 1, 1).data]);
            const snap = {
              rootTransform: starSvg.querySelector('#starWorldRoot')?.getAttribute('transform'),
              stars: [...starSvg.querySelectorAll('.star-hit')].map((el) => [el.getAttribute('data-map-task-id'), el.getAttribute('transform'), el.getAttribute('data-star-name'), el.getAttribute('data-star-realm'), el.getAttribute('data-star-asterism')]).sort((a, b) => a[0].localeCompare(b[0])),
              cells: [...starSvg.querySelectorAll('.star-cell')].map((el) => [el.getAttribute('data-hit-id'), el.getAttribute('d')]).sort((a, b) => a[0].localeCompare(b[0])),
              juns: [...starSvg.querySelectorAll('.star-jun-label')].map((el) => [el.getAttribute('data-map-jun-id'), el.getAttribute('transform')]).sort((a, b) => a[0].localeCompare(b[0])),
              watermarks: [...starSvg.querySelectorAll('.empire-watermark')].map((el) => [el.getAttribute('data-empire-banner-id'), el.getAttribute('transform')]).sort((a, b) => a[0].localeCompare(b[0])),
              persisted: JSON.parse(localStorage.getItem('vega:group-map-cells:' + groupId) || '{}'),
              canvasSamples: samplePts,
            };
            document.querySelector('#snapshot').textContent = JSON.stringify(snap);
            document.querySelector('#result').textContent = 'ok';
            throw '__STOP__';
          }

          if (mode === 'screenshot-dark') {
            check(document.documentElement.dataset.theme === 'ink-dark', 'global theme is ink-dark');
            check(starStage.getAttribute('data-map-mode') === 'dark', 'star map locked to dark');
            check(getComputedStyle(starStage).backgroundColor === 'rgb(3, 6, 12)', 'dark void bg in ink-dark');
            document.querySelector('#result').textContent = 'ok';
            throw '__STOP__';
          }
          if (mode === 'screenshot-light') {
            check(document.documentElement.dataset.theme === 'ink-light', 'global shell theme is ink-light');
            check(starStage.getAttribute('data-map-mode') === 'dark', 'star map stays dark-only under ink-light');
            check(getComputedStyle(starStage).backgroundColor === 'rgb(3, 6, 12)', 'star map void remains dark rgb(3, 6, 12) under ink-light: ' + getComputedStyle(starStage).backgroundColor);
            document.querySelector('#result').textContent = 'ok';
            throw '__STOP__';
          }

          if (mode === 'screenshot-macro') {
            const zoomOutBtn = starStage.querySelector('.star-zoom-box button[title="缩小"]');
            for (let z = 0; z < 8 && parseTransform(starSvg.querySelector('#starWorldRoot')).scale >= 0.50; z++) {
              zoomOutBtn.click();
            }
            await settleLodTransitions();
            const macroScale = parseTransform(starSvg.querySelector('#starWorldRoot')).scale;
            check(macroScale < 0.52, 'screenshot-macro zoomed out to scale < 0.52: ' + macroScale);
            check(starStage.getAttribute('data-star-lod') === 'macro', 'screenshot-macro reached macro LOD: ' + starStage.getAttribute('data-star-lod'));
            assertCapitalPlatesVisible(starSvg, 'screenshot-macro', { expectCompact: true, expectCounterScaled: true, checkZeroJunOverlap: true });
            check(getComputedStyle(starSvg.querySelector('.star-label-wrap')).opacity === '0', 'screenshot-macro hides task star labels');
            check(getComputedStyle(starSvg.querySelector('.star-route-tag')).opacity === '0', 'screenshot-macro hides route tags');
            document.querySelector('#result').textContent = 'ok';
            throw '__STOP__';
          }
          if (mode === 'screenshot-micro') {
            const zoomInBtn = starStage.querySelector('.star-zoom-box button[title="放大"]');
            for (let z = 0; z < 8 && parseTransform(starSvg.querySelector('#starWorldRoot')).scale < 1.32; z++) {
              zoomInBtn.click();
            }
            await settleLodTransitions();
            check(starStage.getAttribute('data-star-lod') === 'micro', 'screenshot-micro reached micro LOD: ' + starStage.getAttribute('data-star-lod'));
            document.querySelector('#result').textContent = 'ok';
            throw '__STOP__';
          }

          // 3. GPU-composited Panning (rapid 20-event pointermove burst on a .star-cell) + live animations during pan
          const worldRoot = starSvg.querySelector('#starWorldRoot');
          const panLayer = starStage.querySelector('.star-pan-layer');
          check(!!panLayer, 'overscanned GPU .star-pan-layer exists');
          const beforePan = parseTransform(worldRoot);
          check(!!beforePan, 'starWorldRoot has valid initial transform');
          const anyCell = starSvg.querySelector('.star-cell[data-hit-kind="task-cell"]');
          check(!!anyCell, 'task territory cell exists');
          const cellRect = anyCell.getBoundingClientRect();
          const startX = cellRect.left + cellRect.width / 2;
          const startY = cellRect.top + cellRect.height / 2;
          anyCell.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, pointerType: 'mouse', clientX: startX, clientY: startY }));
          for (let step = 1; step <= 20; step++) {
            window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, pointerType: 'mouse', clientX: startX + (110 * step) / 20, clientY: startY + (65 * step) / 20 }));
          }
          await flush(2);
          check(starStage.classList.contains('is-interacting'), 'stage marks .is-interacting during drag');
          check(panLayer.style.transform.includes('translate3d(') && !panLayer.style.transform.includes('translate3d(0px, 0px'), 'GPU .star-pan-layer translates mid-drag without SVG rebake: ' + panLayer.style.transform);
          check(parseTransform(worldRoot).x === beforePan.x, '#starWorldRoot stays untouched mid-drag for GPU compositing');
          check(getComputedStyle(starSvg.querySelector('.star-pulse-ring')).animationPlayState === 'running', 'animations remain LIVE during pan interaction');
          check(getComputedStyle(starSvg.querySelector('.star-orbit')).animationPlayState === 'running', 'orbit animations remain LIVE during pan interaction');
          window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, pointerType: 'mouse', clientX: startX + 110, clientY: startY + 65 }));
          await flush(4);
          const afterPan = parseTransform(worldRoot);
          check(Math.abs((afterPan.x - beforePan.x) - 110) <= 2 && Math.abs((afterPan.y - beforePan.y) - 65) <= 2, 'dragging on a territory cell commits exact pan delta: ' + JSON.stringify({ beforePan, afterPan }));
          check(!document.querySelector('.task-detail'), 'dragging does not accidentally trigger star click');

          // 4. Zooming (+, -, rapid 20-event wheel burst, 1:1 fit) + 3-Tier Semantic Zoom LOD (mid / macro / micro / toggle)
          const zoomInBtn = starStage.querySelector('.star-zoom-box button[title="放大"]');
          const zoomOutBtn = starStage.querySelector('.star-zoom-box button[title="缩小"]');
          const fitBtn = starStage.querySelector('.star-zoom-box button[title="重置视角"]');
          const lodToggleBtn = starStage.querySelector('.star-zoom-box .lod-toggle-btn');
          check(!!lodToggleBtn, '全览/明细 LOD toggle button renders');

          // 4a. Default fit -> overview LOD (macro or mid depending on galaxy spread)
          fitBtn.click();
          await settleLodTransitions();
          check(starStage.getAttribute('data-zoom-lod') === 'overview', 'default fit enters overview LOD: ' + starStage.getAttribute('data-zoom-lod'));
          check(['macro', 'mid'].includes(starStage.getAttribute('data-star-lod')), 'default fit is overview star LOD: ' + starStage.getAttribute('data-star-lod'));

          // 4b. Zoom out (< 0.52) -> macro / overview LOD (Req 3: routes, lanes & task stars stay strictly hidden)
          for (let z = 0; z < 8 && parseTransform(worldRoot).scale >= 0.52; z++) zoomOutBtn.click();
          await settleLodTransitions();
          check(starStage.getAttribute('data-zoom-lod') === 'overview' && starStage.getAttribute('data-star-lod') === 'macro', 'zooming out enters overview/macro LOD: scale=' + parseTransform(worldRoot).scale + ' lod=' + starStage.getAttribute('data-star-lod'));
          check(parseFloat(getComputedStyle(starSvg.querySelector('.empire-watermark')).opacity) >= 0.95, 'macro LOD emphasizes empire watermarks');
          check(parseFloat(getComputedStyle(starSvg.querySelector('.star-jun-label.is-chain')).opacity) >= 0.9, 'macro LOD keeps chain sector labels legible');
          check(parseFloat(getComputedStyle(starSvg.querySelector('.star-jun-label.is-single')).opacity) < 0.6, 'macro LOD softens quiet solo sector labels');
          check(parseFloat(getComputedStyle(starSvg.querySelector('.star-jun-label[data-map-jun-id="jun:qa-3"]')).opacity) >= 0.9, 'macro LOD keeps attacking solo sector labels crisp');
          check(parseFloat(getComputedStyle(starSvg.querySelector('.star-jun-label[data-map-jun-id="jun:doc-2"]')).opacity) >= 0.9, 'macro LOD keeps deferred attacking solo sector labels crisp');
          check(getComputedStyle(starSvg.querySelector('.star-label-wrap')).opacity === '0', 'macro LOD hides star labels');
          check(getComputedStyle(starSvg.querySelector('.star-route-tag')).opacity === '0', 'macro LOD hides route tags');
          assertCapitalPlatesVisible(starSvg, '4-bot macro LOD', { expectCompact: true, expectCounterScaled: true, checkZeroJunOverlap: true });
          check(getComputedStyle(starSvg.querySelector('.star-route')).opacity === '0' && getComputedStyle(starSvg.querySelector('.star-route')).visibility === 'hidden', 'macro LOD hides routes completely');
          check(getComputedStyle(starSvg.querySelector('.star-route.relay')).opacity === '0', 'macro LOD hides cross-empire routes completely');
          check(getComputedStyle(starSvg.querySelector('.star-lane')).opacity === '0', 'macro LOD hides hyperlanes completely');
          check(getComputedStyle(starSvg.querySelector('.star-hit')).opacity === '0', 'macro LOD hides task star sub-nodes');

          // 4c. Zoom to mid range (0.72..1.05) -> mid / overview LOD (Req 3: routes, lanes & #seq sub-nodes stay hidden)
          for (let z = 0; z < 8 && parseTransform(worldRoot).scale < 0.78; z++) zoomInBtn.click();
          await settleLodTransitions();
          check(starStage.getAttribute('data-zoom-lod') === 'overview' && starStage.getAttribute('data-star-lod') === 'mid', 'mid-range zoom enters overview/mid LOD: scale=' + parseTransform(worldRoot).scale + ' lod=' + starStage.getAttribute('data-star-lod'));
          check(parseFloat(getComputedStyle(starSvg.querySelector('.star-jun-label.is-chain')).opacity) > 0.85, 'mid LOD displays chain sector labels');
          check(parseFloat(getComputedStyle(starSvg.querySelector('.star-jun-label.is-single')).opacity) > 0.85, 'mid LOD displays solo sector labels at full opacity');
          check(getComputedStyle(starSvg.querySelector('.star-label-wrap')).opacity === '0', 'mid LOD fades star labels');
          check(getComputedStyle(starSvg.querySelector('.star-route-tag')).opacity === '0', 'mid LOD fades route tags');
          assertCapitalPlatesVisible(starSvg, '4-bot mid LOD', { expectCompact: true, expectCounterScaled: true, checkZeroJunOverlap: true });
          check(getComputedStyle(starSvg.querySelector('.star-route')).opacity === '0' && getComputedStyle(starSvg.querySelector('.star-route')).visibility === 'hidden', 'mid LOD hides routes completely');
          check(getComputedStyle(starSvg.querySelector('.star-hit')).opacity === '0' && getComputedStyle(starSvg.querySelector('.star-hit')).pointerEvents === 'none', 'mid LOD hides task star sub-nodes & disables clicks');
          check(getComputedStyle(starSvg.querySelector('.star-chain-seq-badge')).visibility === 'hidden', 'mid LOD hides #seq badges');
          check(parseFloat(getComputedStyle(starSvg.querySelector('.empire-watermark')).opacity) > 0.85, 'mid LOD shows empire watermarks');

          // 4d. Zoom in (>= 1.25) -> micro / detail LOD (Req 3 & Req 5: routes, stars, #seq badges & subtle tags reveal cleanly)
          for (let z = 0; z < 10 && parseTransform(worldRoot).scale < 1.25; z++) zoomInBtn.click();
          await settleLodTransitions();
          check(starStage.getAttribute('data-zoom-lod') === 'detail' && starStage.getAttribute('data-star-lod') === 'micro', 'zooming in enters detail/micro LOD: scale=' + parseTransform(worldRoot).scale + ' lod=' + starStage.getAttribute('data-star-lod'));
          check(starStage.getAttribute('data-show-routes') === '1', 'micro LOD sets data-show-routes=1');
          check(getComputedStyle(starSvg.querySelector('.star-jun-label')).opacity === '0', 'micro LOD fades out overview sector labels');
          check(parseFloat(getComputedStyle(starSvg.querySelector('.star-hit')).opacity) > 0.9 && getComputedStyle(starSvg.querySelector('.star-hit')).visibility === 'visible', 'micro LOD reveals task star systems');
          check(parseFloat(getComputedStyle(starSvg.querySelector('.star-route')).opacity) > 0.9 && getComputedStyle(starSvg.querySelector('.star-route')).visibility === 'visible', 'micro LOD reveals task-chain routes');
          check(parseFloat(getComputedStyle(starSvg.querySelector('.star-lane')).opacity) > 0.9 && getComputedStyle(starSvg.querySelector('.star-lane')).visibility === 'visible', 'micro LOD reveals hyperlanes');
          check(getComputedStyle(starSvg.querySelector('.star-chain-seq-badge')).visibility === 'visible', 'micro LOD reveals #seq badges');
          check(parseFloat(getComputedStyle(starSvg.querySelector('.star-label-wrap')).opacity) > 0.9, 'micro LOD reveals star names & task titles');
          assertCapitalPlatesVisible(starSvg, '4-bot micro LOD', { expectCompact: false, expectCounterScaled: false, checkZeroJunOverlap: false });
          const routeTagOp = parseFloat(getComputedStyle(starSvg.querySelector('.star-route-tag')).opacity);
          check(routeTagOp >= 0.72 && routeTagOp <= 0.96, 'micro LOD reveals subtle non-competing route tags: op=' + routeTagOp);
          const tagTexts = [...starSvg.querySelectorAll('.star-route-tag text')].map((el) => el.textContent.trim());
          check(tagTexts.some((t) => t.includes('接入节流控制') || t.includes('节流')), 'Req 5 running chain edge shows meaningful active step instead of generic 后续: ' + JSON.stringify(tagTexts));
          check(tagTexts.some((t) => t.includes('边界')), 'Req 5 failed chain edge shows concise failure context: ' + JSON.stringify(tagTexts));
          check(parseFloat(getComputedStyle(starSvg.querySelector('.empire-watermark')).opacity) < 0.8, 'micro LOD softens empire watermarks');

          // 4e. Manual 全览/明细 toggle button
          lodToggleBtn.click();
          await settleLodTransitions();
          check(starStage.getAttribute('data-zoom-lod') === 'overview', 'clicking 明细 button returns to overview LOD');
          lodToggleBtn.click();
          await settleLodTransitions();
          check(starStage.getAttribute('data-zoom-lod') === 'detail' && starStage.getAttribute('data-star-lod') === 'micro', 'clicking 全览 button zooms into detail/micro LOD');

          // 4f. +, -, rapid 20-event wheel burst commit within 80ms, and 1:1 reset
          fitBtn.click();
          await flush(4);
          const s0 = parseTransform(worldRoot).scale;
          zoomInBtn.click();
          await flush(2);
          const s1 = parseTransform(worldRoot).scale;
          check(s1 > s0 * 1.1, 'zoom + increases scale: ' + s0 + ' -> ' + s1);
          zoomOutBtn.click();
          await flush(2);
          const s2 = parseTransform(worldRoot).scale;
          check(s2 < s1, 'zoom - decreases scale: ' + s1 + ' -> ' + s2);
          const vp = starStage.querySelector('.star-viewport');
          const vpRect = vp.getBoundingClientRect();
          for (let w = 0; w < 20; w++) {
            vp.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -40, clientX: vpRect.left + vpRect.width / 2, clientY: vpRect.top + vpRect.height / 2 }));
          }
          await flush(2); // ~80ms > 55ms wheelCommitTimer
          const s3 = parseTransform(worldRoot).scale;
          check(s3 > s2 * 1.2, 'rapid 20-event wheel burst commits cleanly within 80ms: ' + s2 + ' -> ' + s3);
          fitBtn.click();
          await flush(4);
          const afterFit = parseTransform(worldRoot);
          check(Math.abs(afterFit.x - beforePan.x) <= 2 && Math.abs(afterFit.y - beforePan.y) <= 2, '1:1 resets camera back to fitted view');

          // 5. Tactical grid toggle
          const tacGrid = starSvg.querySelector('.tac-grid');
          const gridBtn = starStage.querySelector('.grid-toggle-btn');
          check(!starStage.hasAttribute('data-grid') && getComputedStyle(tacGrid).display === 'none', 'tactical grid hidden by default');
          gridBtn.click();
          await flush(2);
          check(starStage.hasAttribute('data-grid') && getComputedStyle(tacGrid).display !== 'none', 'tactical grid toggles visible');
          gridBtn.click();
          await flush(2);
          check(!starStage.hasAttribute('data-grid') && getComputedStyle(tacGrid).display === 'none', 'tactical grid toggles off cleanly');

          // 6. Hover tooltip positioning relative to .star-stage (container-relative fix) in detail LOD
          lodToggleBtn.click();
          await settleLodTransitions();
          const dev2Star = starSvg.querySelector('[data-map-task-id="dev-2"]');
          const stageRect = starStage.getBoundingClientRect();
          const hoverClientX = stageRect.left + Math.min(stageRect.width * 0.6, 420);
          const hoverClientY = stageRect.top + Math.min(stageRect.height * 0.5, 360);
          dev2Star.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: hoverClientX, clientY: hoverClientY }));
          await flush(3);
          const tt = starStage.querySelector('.star-intel-tooltip');
          check(tt.classList.contains('show'), 'hovering star in detail LOD displays intel tooltip');
          check(tt.textContent.includes('超空间航道碰撞优化'), 'tooltip renders task title');
          const ttRect = tt.getBoundingClientRect();
          check(
            ttRect.left >= stageRect.left && ttRect.right <= stageRect.right + 2 && ttRect.top >= stageRect.top && ttRect.bottom <= stageRect.bottom + 2,
            'tooltip stays strictly inside container bounds: tt=' + JSON.stringify(ttRect) + ' stage=' + JSON.stringify(stageRect),
          );
          starSvg.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
          await flush(2);
          check(!tt.classList.contains('show'), 'mouseleave hides tooltip');
          fitBtn.click();
          await settleLodTransitions();

          // 7. Status filtering
          const filterTabs = [...starStage.querySelectorAll('.star-filter-btn')];
          const runningTab = filterTabs.find((b) => b.textContent.includes('进行中'));
          const allTab = filterTabs.find((b) => b.textContent.includes('全星域'));
          runningTab.click();
          await flush(3);
          check(!starSvg.querySelector('[data-map-task-id="dev-3"]').classList.contains('dimmed'), 'running star stays bright under 进行中 filter');
          check(starSvg.querySelector('[data-map-task-id="dev-1"]').classList.contains('dimmed'), 'done star dims under 进行中 filter');
          allTab.click();
          await flush(3);
          check(!starSvg.querySelector('[data-map-task-id="dev-1"]').classList.contains('dimmed'), '全星域 filter restores all stars');

          // 8. Req 2: Overview multi-task zoom-to-sector vs single-task direct open + inline renameChain + micro-LOD route-tag focusChain
          await new Promise((r) => setTimeout(r, 180)); // past drag click suppression window
          const chainLabel = starSvg.querySelector('[data-map-chain-id="ch-star"]');
          check(!!chainLabel && chainLabel.textContent.includes('星空图核心引擎改造'), 'multi-task sector chain label renders unified chainTitle');

          // 8a. Hovering multi-task chain label or cell in overview shows zoom-in hint; solo label shows direct-open task tooltip
          const chainRect = chainLabel.getBoundingClientRect();
          chainLabel.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: chainRect.left + chainRect.width / 2, clientY: chainRect.top + chainRect.height / 2 }));
          await flush(3);
          check(tt.classList.contains('show') && tt.textContent.includes('点击放大查看星系明细'), 'chain overview tooltip promises zoom-in to detail view: ' + tt.textContent);
          const soloLabel = starSvg.querySelector('.star-jun-label[data-map-jun-id="jun:doc-1"]');
          check(!!soloLabel, 'solo sector label exists');
          const soloRect = soloLabel.getBoundingClientRect();
          soloLabel.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: soloRect.left + soloRect.width / 2, clientY: soloRect.top + soloRect.height / 2 }));
          await flush(3);
          check(tt.classList.contains('show') && tt.textContent.includes('点击进入任务话题') && !tt.textContent.includes('星区任务链'), 'solo sector label delegates to direct-open task tooltip: ' + tt.textContent);
          starSvg.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
          await flush(2);

          // 8b. Clicking multi-task chain overview label zooms & frames into detail/micro view (does NOT open TaskDetail!)
          chainLabel.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          await waitFor(() => starStage.getAttribute('data-zoom-lod') === 'detail' && parseTransform(worldRoot).scale >= 1.28, 30, 50);
          await settleLodTransitions();
          check(!document.querySelector('.task-detail'), 'clicking multi-task chain overview label does NOT open TaskDetail directly');
          check(!starStage.querySelector('.star-route-banner'), 'clicking multi-task chain overview label does NOT enter focusChain banner');
          check(
            starStage.getAttribute('data-zoom-lod') === 'detail' && starStage.getAttribute('data-star-lod') === 'micro',
            'clicking multi-task chain overview label zooms into detail/micro view: lod=' + starStage.getAttribute('data-zoom-lod') + '/' + starStage.getAttribute('data-star-lod') + ' tr=' + worldRoot.getAttribute('transform') + ' pan=' + panLayer.style.transform + ' errs=' + JSON.stringify(pageErrors) + ' cerrs=' + JSON.stringify(consoleErrors),
          );
          check(parseFloat(getComputedStyle(starSvg.querySelector('.star-route')).opacity) > 0.9, 'zooming into multi-task chain reveals internal routes cleanly');
          fitBtn.click();
          await settleLodTransitions();

          // 8c. Clicking a multi-task chain polygon cell (.star-cell) in overview ALSO zooms into detail (NOT opening TaskDetail!)
          starSvg.querySelector('.star-cell[data-hit-id="dev-1"]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
          await waitFor(() => starStage.getAttribute('data-zoom-lod') === 'detail' && parseTransform(worldRoot).scale >= 1.28, 30, 50);
          await settleLodTransitions();
          check(!document.querySelector('.task-detail'), 'clicking multi-task .star-cell in overview zooms in instead of opening TaskDetail');
          check(starStage.getAttribute('data-zoom-lod') === 'detail', 'clicking multi-task .star-cell in overview enters detail view');
          fitBtn.click();
          await settleLodTransitions();

          // 8d. Clicking a SINGLE-TASK sector label or cell in overview directly opens its TaskDetail!
          soloLabel.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          await flush(10);
          check(!!document.querySelector('.task-detail') && document.querySelector('.task-detail').textContent.includes('补充星图操作指南'), 'clicking single-task overview label directly opens TaskDetail for doc-1');
          document.querySelector('[aria-label="返回任务列表"]').click();
          await flush(10);
          check(getComputedStyle(starPane).display !== 'none' && starStage.getAttribute('data-zoom-lod') === 'overview', 'returning from single-task detail returns to overview Star Map');

          // 8e. Inline chain rename via [data-rename-jun-id="ch-star"]
          const starRenameBtn = starSvg.querySelector('[data-rename-jun-id="ch-star"]');
          check(!!starRenameBtn, 'controllable star chain exposes rename trigger');
          starRenameBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          await flush(4);
          const renameInput = starStage.querySelector('.rename-chain-card input');
          check(!!renameInput, 'inline rename chain card opens');
          inputVal(renameInput, '星海核心引擎二期');
          await flush(2);
          starStage.querySelector('.rename-chain-card button[type="submit"]').click();
          await flush(8);
          check(starSvg.querySelector('[data-map-chain-id="ch-star"]').textContent.includes('星海核心引擎二期'), 'renaming chain updates star map live');

          // 8f. Micro-LOD route-tag still focuses chain cleanly and exits back to full galaxy
          lodToggleBtn.click();
          await settleLodTransitions();
          const routeTag = starSvg.querySelector('.star-route-tag[data-hit-chain-id="ch-star"]');
          check(!!routeTag, 'micro LOD exposes clickable chain route tag');
          routeTag.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          await flush(4);
          const routeBanner = starStage.querySelector('.star-route-banner');
          check(!!routeBanner && routeBanner.textContent.includes('星海核心引擎二期'), 'clicking micro-LOD route tag focuses chain banner');
          check(!starSvg.querySelector('[data-map-task-id="dev-2"]').classList.contains('dimmed'), 'focused chain star remains highlighted');
          check(starSvg.querySelector('[data-map-task-id="doc-1"]').classList.contains('dimmed'), 'non-chain star dims during chain focus');
          starStage.querySelector('.star-route-banner button:last-child').click();
          await flush(4);
          check(!starStage.querySelector('.star-route-banner'), 'exiting chain focus dismisses banner');
          check(!starSvg.querySelector('[data-map-task-id="doc-1"]').classList.contains('dimmed'), 'all stars un-dim after exiting chain focus');

          // 9. In detail view, clicking a specific star system opens Vega TaskDetail + topic chat, and back returns cleanly to 星空图 (NOT 疆域图!)
          await new Promise((r) => setTimeout(r, 160));
          starSvg.querySelector('[data-map-task-id="dev-2"]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
          await flush(10);
          check(!!document.querySelector('.task-detail') && document.querySelector('.group-chat-tabs').textContent.includes('话题'), 'clicking star in detail view opens TaskDetail + topic chat');
          check(!document.querySelector('.city-modal'), 'prototype city-modal never appears');
          const backBtn = document.querySelector('[aria-label="返回任务列表"]');
          check(backBtn.getAttribute('title') === '返回星空图', 'back button tooltip says 返回星空图: ' + backBtn.getAttribute('title'));
          backBtn.click();
          await flush(10);
          check(getComputedStyle(starPane).display !== 'none', 'back returns to 星空图');
          check(getComputedStyle(territoryPane).display === 'none', 'back does NOT jump to 疆域图');
          check(starBtn.classList.contains('active') && !territoryBtn.classList.contains('active'), '星空图 remains active after returning from TaskDetail');
          fitBtn.click();
          await settleLodTransitions();

          // 10. Clicking a bot capital filters chat to that bot (select-bot) and auto-@s on send
          await new Promise((r) => setTimeout(r, 160));
          starSvg.querySelector('[data-map-bot-id="bot-dev"]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
          await flush(10);
          const chatText = document.querySelector('.chat-scroll').textContent || '';
          check(chatText.includes('超空间航道碰撞优化需要确认阈值') && !chatText.includes('星轨质检环境已准备完毕'), 'clicking capital star filters chat to bot-dev');
          inputVal(document.querySelector('.chat-composer textarea'), '加速超空间计算');
          await flush(4);
          document.querySelector('.chat-composer .send').click();
          await flush(8);
          check(sentPayloads.length === 1 && sentPayloads[0].text === '@星海研发 加速超空间计算', 'sending in bot filter auto-prefixes @bot: ' + JSON.stringify(sentPayloads));
          document.querySelector('[aria-label="退出治所过滤"]').click();
          await flush(6);

          // 11. Fullscreen toggle on Star Map
          const chatEl = document.querySelector('.group-chat');
          const workEl = document.querySelector('.group-work');
          const fsBtn = starStage.querySelector('.primary-toggle');
          fsBtn.click();
          await flush(10);
          check(getComputedStyle(chatEl).display === 'none', 'fullscreen collapses group chat');
          check(workEl.getBoundingClientRect().width >= 1400, 'fullscreen expands star map to full viewport');
          check(canvas.width >= 1400, 'starfield canvas resizes for fullscreen: ' + canvas.width);
          if (mode === 'screenshot-fullscreen') {
            document.querySelector('#result').textContent = 'ok';
            throw '__STOP__';
          }

          // Entering TaskDetail from fullscreen Star Map (in detail LOD) and returning restores fullscreen & preserves camera
          lodToggleBtn.click();
          await settleLodTransitions();
          const fsCamBeforeTask = starSvg.querySelector('#starWorldRoot').getAttribute('transform');
          await new Promise((r) => setTimeout(r, 160));
          starSvg.querySelector('[data-map-task-id="dev-2"]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
          await flush(10);
          check(getComputedStyle(chatEl).display !== 'none' && !!document.querySelector('.task-detail'), 'opening star from fullscreen shows topic chat + TaskDetail');
          document.querySelector('[aria-label="返回任务列表"]').click();
          await flush(10);
          check(getComputedStyle(chatEl).display === 'none' && workEl.getBoundingClientRect().width >= 1400, 'returning from TaskDetail restores fullscreen Star Map');
          check(starSvg.querySelector('#starWorldRoot').getAttribute('transform') === fsCamBeforeTask, 'returning from TaskDetail to fullscreen Star Map preserves camera: ' + fsCamBeforeTask + ' -> ' + starSvg.querySelector('#starWorldRoot').getAttribute('transform'));

          fsBtn.click();
          await flush(8);
          check(getComputedStyle(chatEl).display !== 'none', 'exiting fullscreen restores group chat');

          // 12. Dark-only invariance under global ink-light vs ink-dark themes
          const snapshotStarDarkStyles = async () => {
            const pick = (sel, props) => {
              const el = starStage.querySelector(sel);
              check(!!el, 'dark-only audit target missing: ' + sel);
              const cs = getComputedStyle(el);
              return Object.fromEntries(props.map((p) => [p, cs[p]]));
            };
            const stageCs = getComputedStyle(starStage);
            // Open rename modal directly via [data-rename-jun-id] to audit modal & input tokens under current global theme
            starSvg.querySelector('[data-rename-jun-id="ch-star"]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await flush(3);
            starStage.querySelector('.rename-chain-card input')?.blur();
            await new Promise((r) => setTimeout(r, 250));
            const snap = {
              modeAttr: starStage.getAttribute('data-map-mode'),
              bgVoidVar: stageCs.getPropertyValue('--star-bg-void').trim(),
              stageBg: stageCs.backgroundColor,
              stageColor: stageCs.color,
              filterStrip: pick('.star-filter-strip', ['backgroundColor', 'borderColor']),
              alert: pick('.star-alert', ['backgroundColor', 'color', 'borderColor']),
              hudBtn: pick('.star-hud-btn', ['backgroundColor', 'color', 'borderColor']),
              zoomBox: pick('.star-zoom-box', ['backgroundColor', 'borderColor']),
              legend: pick('.star-legend-card', ['backgroundColor', 'color', 'borderColor']),
              tooltip: pick('.star-intel-tooltip', ['backgroundColor', 'color', 'borderColor']),
              renameCard: pick('.rename-chain-card', ['backgroundColor', 'color', 'borderColor']),
              renameInput: pick('.rename-chain-card input', ['backgroundColor', 'color', 'borderColor']),
              canvasCorner: [...canvas.getContext('2d').getImageData(2, 2, 1, 1).data],
            };
            starStage.querySelector('.rename-close').click();
            await flush(2);
            return snap;
          };

          setTheme('ink-dark');
          await flush(4);
          const darkSnap = await snapshotStarDarkStyles();
          check(darkSnap.modeAttr === 'dark' && darkSnap.bgVoidVar === '#03060c' && darkSnap.stageBg === 'rgb(3, 6, 12)', 'dark baseline tokens verified: ' + JSON.stringify(darkSnap));

          setTheme('ink-light');
          await flush(6);
          const lightSnap = await snapshotStarDarkStyles();
          check(document.documentElement.dataset.theme === 'ink-light', 'global theme switched to ink-light');
          check(JSON.stringify(lightSnap) === JSON.stringify(darkSnap), 'Star Map renders IDENTICAL dark Stellaris styles under ink-light vs ink-dark: dark=' + JSON.stringify(darkSnap) + ' | light=' + JSON.stringify(lightSnap));

          setTheme('ink-dark');
          await flush(4);

          // 13. Live group update (revision bump: no-op preserves DOM, adding task updates star map)
          const sameRoot = starSvg.querySelector('#starWorldRoot');
          state.revision++;
          await flush(6);
          check(starSvg.querySelector('#starWorldRoot') === sameRoot, 'unchanged revision bump preserves live star map root');
          membersData[0].tasks.push({
            id: 'dev-6',
            text: '新增星门信标部署',
            status: 'running',
            createdAt: 900,
            requester: { kind: 'user', id: 'u1', name: 'youbin' },
            canControl: true,
          });
          state.revision++;
          await waitFor(() => starSvg.querySelectorAll('.star-hit').length === 13, 20, 80);
          check(starSvg.querySelectorAll('.star-hit').length === 13, 'live task addition adds a 13th star system');

          // 14. Switching back to 疆域图 and returning to 星空图 works with zero SVG ID collisions & pauses inactive animations
          territoryBtn.click();
          await flush(8);
          check(getComputedStyle(territoryPane).display !== 'none' && getComputedStyle(starPane).display === 'none', 'switches cleanly back to 疆域图');
          check(starStage.classList.contains('is-paused'), 'inactive star map pauses animations');
          check(getComputedStyle(starSvg.querySelector('.star-pulse-ring')).animationPlayState === 'paused', 'paused state pauses CSS animations cleanly');
          assertNoDuplicateSvgIds('after switching back to territory map');

          starBtn.click();
          await flush(8);
          check(getComputedStyle(starPane).display !== 'none' && !starStage.classList.contains('is-paused'), 'returns cleanly to 星空图 and resumes animations');
          assertNoDuplicateSvgIds('after returning to star map');

          check(pageErrors.length === 0, 'zero uncaught page errors: ' + pageErrors.join(' | '));
          check(consoleErrors.length === 0, 'zero console errors: ' + consoleErrors.join(' | '));
          document.querySelector('#result').textContent = 'ok';
        } catch (err) {
          if (err !== '__STOP__') document.querySelector('#result').textContent = (err && err.stack) || String(err);
        }
        `,
      );

      await server.listen();
      const address = server.httpServer!.address();
      assert(address && typeof address !== "string");
      const baseUrl = `http://127.0.0.1:${address.port}/.tmp/${basename(dir)}/index.html`;
      const browser = process.env.VEGA_CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";

      const runs = [
        ["verify", "star-map-verify.png"],
        ["verify-determinism-clean", "star-map-det-clean.png"],
        ["verify-determinism-delayed", "star-map-det-delayed.png"],
        ["screenshot-mid", "star-map-mid.png"],
        ["screenshot-macro", "star-map-macro.png"],
        ["screenshot-micro", "star-map-micro.png"],
        ["screenshot-dark", "star-map-dark.png"],
        ["screenshot-light", "star-map-light.png"],
        ["screenshot-fullscreen", "star-map-fullscreen.png"],
        ["screenshot-switch", "territory-to-star-switch.png"],
      ] as const;

      const snapshots: Record<string, string> = {};
      for (const [mode, shot] of runs) {
        const { stdout } = await execFileAsync(
          browser,
          [
            "--headless=new",
            "--no-first-run",
            "--no-default-browser-check",
            "--no-sandbox",
            "--disable-gpu",
            "--window-size=1440,900",
            "--user-data-dir=" + join(dir, "profile-" + mode),
            "--virtual-time-budget=24000",
            "--screenshot=" + join(shotDir, shot),
            "--dump-dom",
            `${baseUrl}?mode=${mode}`,
          ],
          { timeout: 60000, maxBuffer: 6 << 20, windowsHide: true },
        );
        const report = stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
        assert.equal(report, "ok", `${mode}: ${report || "no report"}`);
        const snap = stdout.match(/<pre id="snapshot">([\s\S]*?)<\/pre>/)?.[1];
        if (snap) snapshots[mode] = snap;
      }
      assert.ok(snapshots["verify-determinism-clean"] && snapshots["verify-determinism-delayed"], "both Star Map determinism snapshots captured");
      assert.equal(
        snapshots["verify-determinism-delayed"],
        snapshots["verify-determinism-clean"],
        "delayed-load shuffled refresh produces byte-for-byte identical Star Map layout, labels, camera, persisted cells, and starfield canvas",
      );
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  },
);
