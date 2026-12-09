import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createApp, toNodeListener } from "h3";
import { initialize } from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import { TOWN_ZONES } from "../shared/town-types";
import {
  MAIN_OFFICE_COLS,
  OFFICE_ANNEX_BOUNDS,
  OFFICE_ARCHETYPE_IDS,
  OFFICE_BEDROOM_BED_COUNT,
  OFFICE_BEDROOM_BED_IDS,
  OFFICE_COLS,
  OFFICE_ENGINE_STYLES,
  OFFICE_FLOOR_BOUNDS,
  OFFICE_ROWS,
  OFFICE_THEME_IDS,
  floorGridToIso,
  generateOfficeLayout,
  getInteractiveZoneAt,
  getOfficeRenderContractSpec,
  gridToPixel,
  hashString,
  isoToFloorGrid,
  pickNextDistinctLayoutSeed,
  pixelToGrid,
  type OfficeArchetypeId,
  type OfficeGridRect,
  type OfficeLayout,
  type OfficeThemeId,
} from "../shared/office-layout";
import { createAnchorReservationRegistry, createTownPathfinder } from "../web/src/town-pathfinding.js";

function rectsOverlap(a: OfficeGridRect, b: OfficeGridRect): boolean {
  return (
    a.gx < b.gx + b.gw &&
    a.gx + a.gw > b.gx &&
    a.gy < b.gy + b.gh &&
    a.gy + a.gh > b.gy
  );
}

function collectSolidFurnitureRects(layout: OfficeLayout): Array<{ name: string; rect: OfficeGridRect }> {
  const list: Array<{ name: string; rect: OfficeGridRect }> = [];
  for (const d of layout.desks) {
    list.push({ name: `desk:${d.id}`, rect: { gx: d.gx, gy: d.gy, gw: d.gw, gh: d.gh } });
  }
  const mr = layout.meetingRoom;
  list.push({ name: "meeting_table", rect: mr.table.solidRect });
  // Meeting room perimeter walls (excluding 2-tile open doorway)
  for (let x = mr.gx; x < mr.gx + mr.gw; x++) {
    if (!(mr.door.side === "north" && x >= mr.door.gx && x < mr.door.gx + mr.door.width)) {
      list.push({ name: `mr_wall_n_${x}`, rect: { gx: x, gy: mr.gy, gw: 1, gh: 1 } });
    }
    if (!(mr.door.side === "south" && x >= mr.door.gx && x < mr.door.gx + mr.door.width)) {
      list.push({ name: `mr_wall_s_${x}`, rect: { gx: x, gy: mr.gy + mr.gh - 1, gw: 1, gh: 1 } });
    }
  }
  for (let y = mr.gy + 1; y < mr.gy + mr.gh - 1; y++) {
    list.push({ name: `mr_wall_w_${y}`, rect: { gx: mr.gx, gy: y, gw: 1, gh: 1 } });
    list.push({ name: `mr_wall_e_${y}`, rect: { gx: mr.gx + mr.gw - 1, gy: y, gw: 1, gh: 1 } });
  }
  // Bedroom partition walls, 4 beds & nightstands
  const br = layout.bedroom;
  for (const w of br.walls) {
    list.push({ name: `bedroom_${w.id}`, rect: { gx: w.gx, gy: w.gy, gw: w.gw, gh: w.gh } });
  }
  for (const b of br.beds) {
    list.push({ name: `bedroom_${b.id}`, rect: { gx: b.gx, gy: b.gy, gw: b.gw, gh: b.gh } });
  }
  for (const ns of br.nightstands) {
    list.push({ name: `bedroom_${ns.id}`, rect: { gx: ns.gx, gy: ns.gy, gw: ns.gw, gh: ns.gh } });
  }
  list.push({ name: "espresso_credenza", rect: layout.espressoBar.credenza });
  list.push({ name: "espresso_counter", rect: layout.espressoBar.counter });
  if (layout.espressoBar.bistroTable) {
    list.push({ name: "espresso_bistro", rect: layout.espressoBar.bistroTable.solidRect });
  }
  list.push({ name: "lounge_sofa", rect: layout.lounge.sofa });
  list.push({ name: "lounge_coffee_table", rect: layout.lounge.coffeeTable });
  list.push({
    name: "whiteboard",
    rect: { gx: layout.whiteboard.gx, gy: layout.whiteboard.gy, gw: layout.whiteboard.gw, gh: layout.whiteboard.gh },
  });
  list.push({
    name: "trophy_shelf",
    rect: { gx: layout.trophyShelf.gx, gy: layout.trophyShelf.gy, gw: layout.trophyShelf.gw, gh: layout.trophyShelf.gh },
  });
  for (const p of layout.plants) {
    list.push({ name: `plant:${p.id}`, rect: { gx: p.gx, gy: p.gy, gw: 1, gh: 1 } });
  }
  return list;
}

function independentBfs(layout: OfficeLayout): Set<number> {
  const { cols, rows, walkableGrid } = layout;
  const start = layout.reachability.origin.gy * cols + layout.reachability.origin.gx;
  assert.equal(walkableGrid[start], 0, "BFS origin must be walkable");
  const seen = new Set<number>([start]);
  const queue = [start];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const cx = cur % cols;
    const cy = (cur / cols) | 0;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
      const ni = ny * cols + nx;
      if (walkableGrid[ni] === 0 && !seen.has(ni)) {
        seen.add(ni);
        queue.push(ni);
      }
    }
  }
  return seen;
}

test("office-layout determinism, per-group diversity across all 16 archetype×theme combinations, and distinct seed stepping", () => {
  const a1 = generateOfficeLayout("grp_alpha", 0, 5);
  const a2 = generateOfficeLayout("grp_alpha", 0, 5);
  assert.deepEqual(a1, a2, "identical (groupId, seed, citizenCount) must generate byte-for-byte identical layout");

  // Hash consistency
  assert.equal(hashString("grp_alpha:0"), hashString("grp_alpha:0"));
  assert.notEqual(hashString("grp_alpha:0"), hashString("grp_alpha:1"));

  // Sampling diverse groupIds with immutable layoutSeed=0 must reach all 4 archetypes × 4 themes = 16 combinations
  const seenCombos = new Set<string>();
  const seenArchetypes = new Set<OfficeArchetypeId>();
  const seenThemes = new Set<OfficeThemeId>();
  for (let i = 0; i < 200; i++) {
    const layout = generateOfficeLayout(`group_${i}`, 0, 4);
    assert.equal(layout.layoutSeed, 0);
    seenCombos.add(`${layout.archetypeId}:${layout.themeId}`);
    seenArchetypes.add(layout.archetypeId);
    seenThemes.add(layout.themeId);
  }
  assert.equal(seenArchetypes.size, OFFICE_ARCHETYPE_IDS.length, "all 4 archetypes must be produced with seed=0");
  assert.equal(seenThemes.size, OFFICE_THEME_IDS.length, "all 4 themes must be produced with seed=0");
  assert.equal(seenCombos.size, 16, "all 16 archetype×theme combinations must be reachable from groupId alone");

  // pickNextDistinctLayoutSeed guarantees both archetype & theme change visibly
  let seed = 0;
  for (let step = 0; step < 8; step++) {
    const cur = generateOfficeLayout("grp_step", seed, 4);
    const nextSeed = pickNextDistinctLayoutSeed("grp_step", seed);
    assert.notEqual(nextSeed, seed);
    const next = generateOfficeLayout("grp_step", nextSeed, 4);
    assert.notEqual(next.archetypeId, cur.archetypeId);
    assert.notEqual(next.themeId, cur.themeId);
    seed = nextSeed;
  }
});

test("all 4 archetypes × 4 themes × deskCounts (4, 6, 8, 10, 12) have cozy bedroom, zero overlaps & 100% BFS reachability across all zones", () => {
  // Find deterministic seeds hitting every single one of the 16 (archetype × theme) pairs
  const comboSeeds = new Map<string, { groupId: string; seed: number }>();
  for (let i = 0; i < 500 && comboSeeds.size < 16; i++) {
    const gid = `matrix_group_${i}`;
    const probe = generateOfficeLayout(gid, i, 4);
    const key = `${probe.archetypeId}:${probe.themeId}`;
    if (!comboSeeds.has(key)) comboSeeds.set(key, { groupId: gid, seed: i });
  }
  assert.equal(comboSeeds.size, 16, "must locate all 16 archetype×theme pairs");

  const citizenCounts = [1, 5, 8, 10, 20];
  const expectedDesks: Record<number, number> = { 1: 4, 5: 6, 8: 8, 10: 10, 20: 12 };

  for (const [comboKey, { groupId, seed }] of comboSeeds.entries()) {
    for (const count of citizenCounts) {
      const layout = generateOfficeLayout(groupId, seed, count);
      const tag = `${comboKey} (citizens=${count})`;

      assert.equal(layout.cols, OFFICE_COLS);
      assert.equal(layout.mainCols, MAIN_OFFICE_COLS);
      assert.equal(layout.mainCols, 38);
      assert.equal(layout.cols, 46);
      assert.equal(layout.rows, OFFICE_ROWS);
      assert.equal(layout.rows, 24);
      assert.deepEqual(layout.floorBounds, OFFICE_FLOOR_BOUNDS);
      assert.deepEqual(layout.floorBounds, { minX: 1, maxX: 36, minY: 5, maxY: 21, width: 36, height: 17 });
      assert.deepEqual(layout.annexBounds, OFFICE_ANNEX_BOUNDS);
      assert.equal(layout.walkableGrid.length, OFFICE_COLS * OFFICE_ROWS);
      assert.equal(layout.collision, layout.walkableGrid);
      assert.equal(layout.desks.length, expectedDesks[count], `${tag}: elastic desk count mismatch`);

      // Main office restored 100% to d4b5784 spaciousness (bistroTable on classic/mirrored, full 10x5 lounge on all 4)
      assert.equal(layout.lounge.gw, 10, `${tag}: lounge width must stay 10`);
      assert.equal(layout.lounge.gh, 5, `${tag}: lounge depth must be restored to full 5`);
      if (layout.archetypeId === "classic" || layout.archetypeId === "mirrored") {
        assert.ok(layout.espressoBar.bistroTable, `${tag}: full-size espressoBar must restore bistroTable`);
        assert.equal(layout.espressoBar.gh, 12, `${tag}: full-size espressoBar depth must be 12`);
      }

      // 1) Zero pairwise furniture overlap; main-office items stay in floorBounds, annex items stay in east-wing outerRect (> maxX)
      const br = layout.bedroom;
      assert.ok(br, `${tag}: layout.bedroom must be defined`);
      assert.equal(br.isAnnex, true, `${tag}: bedroom must be an attached side-wing annex`);
      assert.equal(br.wingSide, "east", `${tag}: bedroom annex must attach on east wing`);
      assert.ok(br.outerRect.gx > layout.floorBounds.maxX, `${tag}: bedroom annex must lie outside main floorBounds.maxX`);
      assert.equal(br.outerRect.gx, 37);
      assert.equal(br.outerRect.gy, 5);
      assert.equal(br.outerRect.gw, 9);
      assert.equal(br.outerRect.gh, 8);
      assert.deepEqual(br.floorRect, { gx: 38, gy: 6, gw: 7, gh: 6 });
      assert.ok(br.window && br.window.side === "north" && br.window.length >= 3, `${tag}: annex must expose north window spec`);

      const rects = collectSolidFurnitureRects(layout);
      for (let i = 0; i < rects.length; i++) {
        const name = rects[i].name;
        const r = rects[i].rect;
        if (name.startsWith("bedroom_")) {
          const bounds = name.startsWith("bedroom_wall_") ? br.outerRect : br.floorRect;
          assert.ok(
            r.gx >= bounds.gx &&
              r.gx + r.gw <= bounds.gx + bounds.gw &&
              r.gy >= bounds.gy &&
              r.gy + r.gh <= bounds.gy + bounds.gh,
            `${tag}: ${name} must stay inside east-wing bedroom bounds`,
          );
          assert.ok(r.gx > layout.floorBounds.maxX, `${tag}: ${name} must stay outside main office floorBounds`);
        } else {
          assert.ok(
            r.gx >= layout.floorBounds.minX &&
              r.gx + r.gw - 1 <= layout.floorBounds.maxX &&
              r.gy >= layout.floorBounds.minY &&
              r.gy + r.gh - 1 <= layout.floorBounds.maxY,
            `${tag}: ${name} must stay inside main interior floor bounds`,
          );
        }
        for (let j = i + 1; j < rects.length; j++) {
          assert.equal(
            rectsOverlap(r, rects[j].rect),
            false,
            `${tag}: ${name} overlaps ${rects[j].name}`,
          );
        }
      }

      // 1b) Every void tile outside main office (1..36, 5..21) AND outside bedroom annex (37..45, 5..12) MUST be solid!
      for (let y = 0; y < layout.rows; y++) {
        for (let x = 0; x < layout.cols; x++) {
          const inMain =
            x >= layout.floorBounds.minX &&
            x <= layout.floorBounds.maxX &&
            y >= layout.floorBounds.minY &&
            y <= layout.floorBounds.maxY;
          const inAnnex =
            x >= br.outerRect.gx &&
            x < br.outerRect.gx + br.outerRect.gw &&
            y >= br.outerRect.gy &&
            y < br.outerRect.gy + br.outerRect.gh;
          if (!inMain && !inAnnex) {
            const vi = y * layout.cols + x;
            assert.equal(layout.walkableGrid[vi], 1, `${tag}: void tile (${x},${y}) must be solid`);
            assert.equal(layout.zoneGrid[vi], null, `${tag}: void tile (${x},${y}) must have null zone`);
          }
        }
      }

      // 2) Built-in + independent BFS reachability check
      assert.equal(
        layout.reachability.allSlotsReachable,
        true,
        `${tag}: unreachable targets: ${layout.reachability.unreachableIds.join(", ")}`,
      );
      const seen = independentBfs(layout);

      // Doorway + approach tiles must be walkable and reachable (meeting room + east-wing bedroom west doorway)
      const mr = layout.meetingRoom;
      for (let dx = 0; dx < mr.door.width; dx++) {
        const doorIdx = mr.door.gy * layout.cols + (mr.door.gx + dx);
        assert.equal(layout.walkableGrid[doorIdx], 0, `${tag}: meeting room door tile must be open`);
        assert.ok(seen.has(doorIdx), `${tag}: meeting room door tile must be BFS-reachable`);
      }

      assert.equal(br.zone, "bedroom");
      assert.equal(br.door.side, "west", `${tag}: east-wing bedroom doorway must open on west shared seam`);
      assert.equal(br.door.gx, 37);
      assert.equal(br.door.width, 2);
      assert.equal(br.beds.length, OFFICE_BEDROOM_BED_COUNT, `${tag}: bedroom must have ${OFFICE_BEDROOM_BED_COUNT} beds`);
      assert.deepEqual(
        br.beds.map((b) => b.id),
        [...OFFICE_BEDROOM_BED_IDS],
        `${tag}: bedroom bed IDs must match canonical order`,
      );
      assert.ok(br.nightstands.length >= 2 && br.lamps.length >= 2, `${tag}: bedroom must include nightstands & bedside lamps`);
      assert.equal(br.palette.blankets.length, 4, `${tag}: bedroom palette must define 4 blanket colors`);
      assert.ok(layout.cameraPresets.bedroom && layout.cameraPresets.bedroom.label === "卧室", `${tag}: missing bedroom camera preset`);

      // Bedroom 2-tile vertical west doorway + main-side & annex-side entry tiles open & BFS-reachable
      const doorGx: number = br.door.gx;
      const doorApproachX: number = br.door.approachX;
      for (let dy = 0; dy < br.door.width; dy++) {
        const y = br.door.gy + dy;
        const bDoorIdx = y * layout.cols + doorGx;
        const bMainIdx = y * layout.cols + doorApproachX;
        const bInsideIdx = y * layout.cols + (doorGx + 1);
        assert.equal(layout.walkableGrid[bDoorIdx], 0, `${tag}: bedroom door tile (${doorGx},${y}) must be open`);
        assert.equal(layout.walkableGrid[bMainIdx], 0, `${tag}: bedroom main-side tile (${doorApproachX},${y}) must be open`);
        assert.equal(layout.walkableGrid[bInsideIdx], 0, `${tag}: bedroom entry tile (${doorGx + 1},${y}) must be open`);
        assert.ok(seen.has(bDoorIdx), `${tag}: bedroom door tile (${doorGx},${y}) must be BFS-reachable`);
        assert.ok(seen.has(bMainIdx), `${tag}: bedroom main-side tile must be BFS-reachable`);
        assert.ok(seen.has(bInsideIdx), `${tag}: bedroom entry tile must be BFS-reachable`);
      }

      // Every bed has distinct walkable BFS-reachable approach tile, interior sleep/pillow coords & capacity=1 slot
      const bedApproaches = new Set<string>();
      for (const bed of br.beds) {
        assert.ok(
          bed.pillowX >= bed.gx && bed.pillowX <= bed.gx + bed.gw && bed.pillowY >= bed.gy && bed.pillowY <= bed.gy + bed.gh,
          `${tag}: ${bed.id} pillow must lie inside bed rect`,
        );
        assert.ok(
          bed.sleepX >= bed.gx && bed.sleepX <= bed.gx + bed.gw && bed.sleepY >= bed.gy && bed.sleepY <= bed.gy + bed.gh,
          `${tag}: ${bed.id} sleep pos must lie inside bed rect`,
        );
        const appKey = `${bed.approachX},${bed.approachY}`;
        assert.equal(bedApproaches.has(appKey), false, `${tag}: duplicate bed approach tile ${appKey}`);
        bedApproaches.add(appKey);
        const ai = bed.approachY * layout.cols + bed.approachX;
        assert.equal(layout.walkableGrid[ai], 0, `${tag}: ${bed.id} approach must be walkable`);
        assert.ok(seen.has(ai), `${tag}: ${bed.id} approach must be BFS-reachable from all other zones`);
        const slot = layout.slots[bed.slotId];
        assert.ok(slot, `${tag}: missing slot ${bed.slotId}`);
        assert.equal(slot.zone, "bedroom");
        assert.equal(slot.bedId, bed.id);
        assert.equal(slot.capacity, 1);
      }

      // Every single desk chair, meeting chair, espresso stool, whiteboard spot, trophy spot, resident & slot
      for (const desk of layout.desks) {
        const ci = desk.chairY * layout.cols + desk.chairX;
        assert.equal(layout.walkableGrid[ci], 0, `${tag}: desk chair ${desk.id} must be walkable`);
        assert.ok(seen.has(ci), `${tag}: desk chair ${desk.id} must be BFS-reachable`);
      }
      for (const chair of mr.chairs) {
        const ci = chair.gy * layout.cols + chair.gx;
        assert.equal(layout.walkableGrid[ci], 0, `${tag}: meeting chair ${chair.id} must be walkable`);
        assert.ok(seen.has(ci), `${tag}: meeting chair ${chair.id} must be BFS-reachable`);
      }
      for (const stool of layout.espressoBar.stools) {
        const si = stool.gy * layout.cols + stool.gx;
        assert.equal(layout.walkableGrid[si], 0, `${tag}: stool ${stool.id} must be walkable`);
        assert.ok(seen.has(si), `${tag}: stool ${stool.id} must be BFS-reachable`);
      }
      for (const spot of layout.whiteboard.standSpots) {
        const wi = spot.gy * layout.cols + spot.gx;
        assert.equal(layout.walkableGrid[wi], 0, `${tag}: whiteboard spot ${spot.id} must be walkable`);
        assert.ok(seen.has(wi), `${tag}: whiteboard spot ${spot.id} must be BFS-reachable`);
      }
      for (const spot of layout.trophyShelf.viewSpots) {
        const ti = spot.gy * layout.cols + spot.gx;
        assert.equal(layout.walkableGrid[ti], 0, `${tag}: trophy spot ${spot.id} must be walkable`);
        assert.ok(seen.has(ti), `${tag}: trophy spot ${spot.id} must be BFS-reachable`);
      }

      // All 9 TownZoneIds must exist with walkable, reachable slots
      for (const z of TOWN_ZONES) {
        assert.ok(layout.zones[z], `${tag}: missing zone ${z}`);
        assert.ok(layout.zones[z].slotIds.length > 0, `${tag}: zone ${z} must have slots`);
      }
      for (const [id, slot] of Object.entries(layout.slots)) {
        const si = slot.gy * layout.cols + slot.gx;
        assert.equal(layout.walkableGrid[si], 0, `${tag}: slot ${id} must be walkable`);
        assert.ok(seen.has(si), `${tag}: slot ${id} must be BFS-reachable`);
      }
      for (const r of layout.residentAnchors) {
        const ri = r.gy * layout.cols + r.gx;
        assert.equal(layout.walkableGrid[ri], 0, `${tag}: resident ${r.residentId} must be walkable`);
        assert.ok(seen.has(ri), `${tag}: resident ${r.residentId} must be BFS-reachable`);
      }

      // Pathfinder & AnchorReservationRegistry interoperability test (20 simultaneous citizens!)
      if (count === 20) {
        const pf = createTownPathfinder(layout);
        const anchors = createAnchorReservationRegistry(layout, pf as any);
        const pathToMeeting = pf.findPath(
          layout.reachability.origin.gx,
          layout.reachability.origin.gy,
          mr.chairs[0].gx,
          mr.chairs[0].gy,
        );
        assert.ok(pathToMeeting.length > 0, `${tag}: A* must route into glass strategy room`);
        for (const bed of br.beds) {
          const pathFromDesk = pf.findPath(
            layout.desks[0].chairX,
            layout.desks[0].chairY,
            bed.approachX,
            bed.approachY,
          );
          assert.ok(pathFromDesk.length > 0, `${tag}: A* must route from desk into east-wing ${bed.id} approach`);
          const pathBackToBar = pf.findPath(
            bed.approachX,
            bed.approachY,
            layout.espressoBar.stools[0].gx,
            layout.espressoBar.stools[0].gy,
          );
          assert.ok(pathBackToBar.length > 0, `${tag}: A* must route from east-wing ${bed.id} back to espressoBar`);
        }

        const reservedTiles = new Set<string>();
        for (let c = 0; c < 20; c++) {
          const zone = TOWN_ZONES[c % TOWN_ZONES.length];
          const rec = anchors.reserve(`emp_${c}`, { zone, activity: zone === "workshop" ? "work_desk" : "idle" });
          assert.equal(pf.isWalkable(rec.tx, rec.ty), true, `${tag}: reserved tile for emp_${c} must be walkable`);
          reservedTiles.add(`${rec.tx},${rec.ty}`);
        }
        assert.ok(reservedTiles.size >= 16, `${tag}: 20 citizens should spread across distinct tiles`);
      }
    }
  }
});

test("coordinate mappers, interactive zones, render contract spec, and Vite town chunking", () => {
  // 2.5D iso round-trip + east-wing linear extrapolation (gx=37 flush at ix=18.0, gx=46 -> ix=22.5)
  const iso = floorGridToIso(19, 13.5, 18, 12);
  assert.equal(Math.abs(iso.ix - 9) < 1e-9, true);
  assert.equal(Math.abs(iso.iy - 6) < 1e-9, true);
  const backIso = isoToFloorGrid(iso.ix, iso.iy, 18, 12);
  assert.equal(Math.abs(backIso.gx - 19) < 1e-9, true);
  assert.equal(Math.abs(backIso.gy - 13.5) < 1e-9, true);
  const annexEdgeIso = floorGridToIso(37, 5, 18, 12);
  assert.equal(Math.abs(annexEdgeIso.ix - 18) < 1e-9, true);
  assert.equal(Math.abs(annexEdgeIso.iy - 0) < 1e-9, true);
  const annexIso = floorGridToIso(46, 12, 18, 12);
  assert.equal(Math.abs(annexIso.ix - 22.5) < 1e-9, true);
  const backAnnexIso = isoToFloorGrid(annexIso.ix, annexIso.iy, 18, 12);
  assert.equal(Math.abs(backAnnexIso.gx - 46) < 1e-9, true);
  assert.equal(Math.abs(backAnnexIso.gy - 12) < 1e-9, true);

  // Pixel round-trip (including east-wing annex coords beyond 608px)
  assert.deepEqual(gridToPixel(10, 5), { x: 160, y: 80 });
  assert.deepEqual(pixelToGrid(160, 80), { gx: 10, gy: 5 });
  assert.deepEqual(gridToPixel(46, 24), { x: 736, y: 384 });
  assert.deepEqual(pixelToGrid(736, 384), { gx: 46, gy: 24 });

  // Interactive zone hit-testing & contract spec
  const layout = generateOfficeLayout("contract_group", 0, 4);
  const mrHit = getInteractiveZoneAt(
    layout,
    layout.meetingRoom.gx + layout.meetingRoom.gw * 0.5,
    layout.meetingRoom.gy + layout.meetingRoom.gh * 0.5,
  );
  assert.equal(mrHit?.action, "territory_map");
  const wbHit = getInteractiveZoneAt(layout, layout.whiteboard.gx + 1, layout.whiteboard.gy + 0.5);
  assert.equal(wbHit?.action, "star_map");
  const barHit = getInteractiveZoneAt(layout, layout.espressoBar.gx + 3, layout.espressoBar.gy + 2);
  assert.equal(barHit?.action, "tavern");
  const trophyHit = getInteractiveZoneAt(layout, layout.trophyShelf.gx + 1, layout.trophyShelf.gy + 0.5);
  assert.equal(trophyHit?.action, "trophies");
  const bedHit = getInteractiveZoneAt(
    layout,
    layout.bedroom.gx + layout.bedroom.gw * 0.5,
    layout.bedroom.gy + layout.bedroom.gh * 0.5,
  );
  assert.equal(bedHit?.action, "bedroom");
  assert.equal(bedHit?.zone, "bedroom");

  const contract = getOfficeRenderContractSpec();
  assert.deepEqual([...OFFICE_ENGINE_STYLES], ["25d", "pixel"]);
  assert.deepEqual(contract.styles, OFFICE_ENGINE_STYLES);
  assert.ok(contract.requiredMethods.includes("setLayout"));
  assert.ok(contract.requiredMethods.includes("flyToPreset"));
  assert.ok(contract.requiredMethods.includes("applySnapshot"));

  // Vite chunking check (no three / office-3d chunk; pixel-town stays chunked)
  const viteConfig = readFileSync("web/vite.config.js", "utf8");
  assert.doesNotMatch(viteConfig, /\/node_modules\/three\//);
  assert.doesNotMatch(viteConfig, /office-3d/);
  assert.match(viteConfig, /return "pixel-town";/);
});

test("POST /api/groups/:id/town/settings locks layoutSeed to 0 (immutable per-group layout) and ignores reroll fields", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vega-office-layout-test-"));
  const dbPath = join(dir, "office.db");
  const token = randomBytes(32).toString("base64url");
  const savedEnv: Record<string, string | undefined> = {
    VEGA_DB: process.env.VEGA_DB,
    VEGA_TOKEN: process.env.VEGA_TOKEN,
    VEGA_CHROMIUM_EXTERNAL: process.env.VEGA_CHROMIUM_EXTERNAL,
    VEGA_CLOUD_ISOLATION: process.env.VEGA_CLOUD_ISOLATION,
    VEGA_PUBLIC_URL: process.env.VEGA_PUBLIC_URL,
  };
  process.env.VEGA_DB = dbPath;
  process.env.VEGA_TOKEN = token;
  process.env.VEGA_CHROMIUM_EXTERNAL = "1";
  delete process.env.VEGA_CLOUD_ISOLATION;
  delete process.env.VEGA_PUBLIC_URL;

  const application = await initialize("", "");
  application.engine.employee.closed = true;
  const h3 = createApp();
  h3.use(authMiddleware);
  h3.use("/api", apiHandler);
  const server = createServer(toNodeListener(h3));
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  const base = `http://127.0.0.1:${addr.port}`;

  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((yes) => server.close(() => yes()));
    application.eventsSocket.closeAll();
    application.clientSockets.closeAll();
    await application.browserLive.close();
    await application.headless.close();
    await application.engine.close();
    await application.store.close();
    await rm(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const req = async (path: string, method = "GET", body?: unknown, auth?: { cookie: string; csrf: string }) => {
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: {
        Origin: base,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(auth ? { Cookie: auth.cookie, "X-CSRF-Token": auth.csrf } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, json, res };
  };

  const setup = await req("/auth/setup", "POST", { setupToken: token, username: "admin", password: "admin-password-123" });
  assert.equal(setup.status, 200);
  const admin = { cookie: setup.res.headers.get("set-cookie")!.split(";")[0], csrf: setup.json.csrfToken, id: setup.json.user.id };

  const mkUser = async (username: string, role: string) => {
    const created = await req("/users", "POST", { username, password: "user-password-123", role }, admin);
    assert.equal(created.status, 200);
    const login = await req("/auth/login", "POST", { username, password: "user-password-123" });
    assert.equal(login.status, 200);
    return { cookie: login.res.headers.get("set-cookie")!.split(";")[0], csrf: login.json.csrfToken, id: login.json.user.id };
  };

  const op = await mkUser("office_op", "operator");
  const viewer = await mkUser("office_viewer", "viewer");

  const empRes = await req("/employees", "POST", { name: "阿码" }, op);
  assert.equal(empRes.status, 200);
  const grpRes = await req(
    "/groups",
    "POST",
    { name: "现代创意工作室", users: [viewer.id], employees: [empRes.json.id] },
    op,
  );
  assert.equal(grpRes.status, 200);
  const gid = grpRes.json.id;

  const events: any[] = [];
  application.engine.events.on("event", (ev) => events.push(ev));

  // 1) Initial snapshot defaults layoutSeed to 0
  const initSnap = await req(`/groups/${gid}/town/snapshot`, "GET", undefined, op);
  assert.equal(initSnap.status, 200);
  assert.equal(initSnap.json.town.layoutSeed, 0);

  // 2) Explicit layoutSeed is ignored/stripped (always remains 0, no layout-change town_event)
  const setPatch = await req(`/groups/${gid}/town/settings`, "POST", { layoutSeed: 42, vividness: "eco" }, op);
  assert.equal(setPatch.status, 200);
  assert.equal(setPatch.json.layoutSeed, 0);
  assert.equal(setPatch.json.vividness, "eco");

  const afterSetSnap = await req(`/groups/${gid}/town/snapshot`, "GET", undefined, op);
  assert.equal(afterSetSnap.status, 200);
  assert.equal(afterSetSnap.json.town.layoutSeed, 0);
  assert.equal(
    events.some((e) => e.type === "town_event" && e.data?.groupId === gid && e.data?.layoutSeed !== 0),
    false,
    "ignoring layoutSeed must never emit a non-zero layoutSeed town_event",
  );

  // 3) randomizeLayout is ignored/stripped (layoutSeed remains locked at 0)
  const randPatch = await req(`/groups/${gid}/town/settings`, "POST", { randomizeLayout: true }, op);
  assert.equal(randPatch.status, 200);
  assert.equal(randPatch.json.layoutSeed, 0);
  assert.equal(
    events.filter((e) => e.type === "town_event" && e.data?.groupId === gid).length,
    0,
    "ignored randomizeLayout must not emit town_event",
  );

  // 4) Non-numeric layoutSeed is stripped safely (not a crash) & legacy non-zero SQLite row normalizes back to 0
  const legacyRaw = await application.store.object<any>("town-state", `g:${gid}`);
  assert.ok(legacyRaw);
  legacyRaw.layoutSeed = 999;
  await application.store.save("town-state", `g:${gid}`, legacyRaw);
  const legacySnap = await req(`/groups/${gid}/town/snapshot`, "GET", undefined, op);
  assert.equal(legacySnap.status, 200);
  assert.equal(legacySnap.json.town.layoutSeed, 0, "legacy non-zero layoutSeed must normalize to 0");

  const ignoredBadPatch = await req(`/groups/${gid}/town/settings`, "POST", { layoutSeed: "not-a-number" }, op);
  assert.equal(ignoredBadPatch.status, 200);
  assert.equal(ignoredBadPatch.json.layoutSeed, 0);

  // 5) Viewer still receives 403
  const viewerPatch = await req(`/groups/${gid}/town/settings`, "POST", { randomizeLayout: true }, viewer);
  assert.equal(viewerPatch.status, 403);
});
