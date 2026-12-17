import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generateOfficeLayout, type OfficeArchetypeId } from "../shared/office-layout";
import { createAnchorReservationRegistry, createTownPathfinder } from "../web/src/town-pathfinding.js";

function sampleAllArchetypes() {
  const byArch = new Map<OfficeArchetypeId, ReturnType<typeof generateOfficeLayout>>();
  for (let i = 0; i < 80 && byArch.size < 4; i++) {
    const layout = generateOfficeLayout(`pathfind-group-${i}`, 0, 6);
    if (!byArch.has(layout.archetypeId)) {
      byArch.set(layout.archetypeId, layout);
    }
  }
  assert.equal(byArch.size, 4, "must sample all 4 office archetypes");
  return [...byArch.values()];
}

test("cross-zone encounter with stale preferredSlotId reserves a target-zone slot and yields a real A* path", () => {
  for (const layout of sampleAllArchetypes()) {
    const pf = createTownPathfinder(layout);
    const anchors = createAnchorReservationRegistry(layout, pf);

    // Actor starts in library at library_desk_2
    const initial = anchors.reserve("emp-b", {
      zone: "library",
      preferredSlotId: "library_desk_2",
      activity: "read_memory",
    });
    assert.equal(initial.zone, "library", `${layout.archetypeId}: initial reservation must be in library`);
    assert.equal(initial.slotId, "library_desk_2", `${layout.archetypeId}: initial slot must honor library_desk_2`);

    // Cross-zone encounter moves emp-b to tavern while carrying stale preferredSlotId="library_desk_2"
    const moved = anchors.reserve("emp-b", {
      zone: "tavern",
      preferredSlotId: "library_desk_2",
      activity: "chat_pair",
      nearTx: initial.tx,
      nearTy: initial.ty,
    });
    assert.equal(moved.zone, "tavern", `${layout.archetypeId}: cross-zone reserve must land in tavern, not stale library`);
    assert.notEqual(moved.slotId, "library_desk_2", `${layout.archetypeId}: stale cross-zone preferredSlotId must be ignored`);
    assert.equal(pf.isWalkable(moved.tx, moved.ty), true, `${layout.archetypeId}: target tavern slot must be walkable`);

    // Old library_desk_2 slot must have been released so another colleague can claim it immediately
    const other = anchors.reserve("emp-c", {
      zone: "library",
      preferredSlotId: "library_desk_2",
      activity: "read_memory",
    });
    assert.equal(other.zone, "library");
    assert.equal(other.slotId, "library_desk_2", `${layout.archetypeId}: old library_desk_2 must be released after cross-zone move`);

    // A* pathfinder must produce a valid multi-step path from library to tavern
    const path = pf.findPath(initial.tx, initial.ty, moved.tx, moved.ty, { simplify: false });
    assert.ok(path.length >= 2, `${layout.archetypeId}: expected multi-step path from library to tavern, got ${path.length}`);
    const last = path[path.length - 1];
    assert.equal(last.tx, moved.tx, `${layout.archetypeId}: path end tx must match reserved tavern slot`);
    assert.equal(last.ty, moved.ty, `${layout.archetypeId}: path end ty must match reserved tavern slot`);
    for (const wp of path) {
      assert.equal(pf.isWalkable(wp.tx, wp.ty), true, `${layout.archetypeId}: every path tile (${wp.tx},${wp.ty}) must be walkable`);
    }
  }
});

test("fresh actor with mismatched cross-zone preferredSlotId still reserves inside requested zone", () => {
  const layout = generateOfficeLayout("pathfind-fresh-cross", 0, 6);
  const pf = createTownPathfinder(layout);
  const anchors = createAnchorReservationRegistry(layout, pf);

  const rec = anchors.reserve("emp-fresh", {
    zone: "tavern",
    preferredSlotId: "library_desk_2",
    activity: "sit_coffee",
  });
  assert.equal(rec.zone, "tavern");
  assert.notEqual(rec.slotId, "library_desk_2");
  assert.equal(pf.isWalkable(rec.tx, rec.ty), true);
});

test("same-zone preferredSlotId reuse and intra-zone slot switching continue to work normally", () => {
  const layout = generateOfficeLayout("pathfind-same-zone", 0, 6);
  const pf = createTownPathfinder(layout);
  const anchors = createAnchorReservationRegistry(layout, pf);

  const first = anchors.reserve("emp-a", {
    zone: "library",
    preferredSlotId: "library_desk_2",
    activity: "read_memory",
  });
  assert.equal(first.zone, "library");
  assert.equal(first.slotId, "library_desk_2");

  // Re-reserving the exact same zone + preferredSlotId returns the existing reservation cleanly
  const reused = anchors.reserve("emp-a", {
    zone: "library",
    preferredSlotId: "library_desk_2",
    activity: "read_memory",
  });
  assert.equal(reused, first, "same-zone same-slot reserve should reuse existing reservation");

  // Switching to another preferredSlotId in the same zone updates cleanly and frees the previous slot
  const switched = anchors.reserve("emp-a", {
    zone: "library",
    preferredSlotId: "library_desk_1",
    activity: "read_memory",
  });
  assert.equal(switched.zone, "library");
  assert.equal(switched.slotId, "library_desk_1");

  const claimedOld = anchors.reserve("emp-b", {
    zone: "library",
    preferredSlotId: "library_desk_2",
    activity: "read_memory",
  });
  assert.equal(claimedOld.slotId, "library_desk_2");
});

test("frontend Living Theater keepalive heartbeat, unmount hygiene, and lossless SSE queue contracts", () => {
  const appVue = readFileSync("web/src/App.vue", "utf8");
  assert.match(appVue, /__townQueue:\s*true/, "App.vue must wrap Town SSE events in a monotonic queue envelope");
  assert.match(appVue, /__townSeq:\s*seq/, "App.vue must tag queued Town SSE events with monotonic __townSeq");
  assert.match(appVue, /:town-event="townEvent"/, "App.vue must keep :town-event=\"townEvent\" prop wiring");

  const pixelTown = readFileSync("web/src/GroupPixelTown.vue", "utf8");
  assert.match(pixelTown, /VIEWPORT_HEARTBEAT_MS\s*=\s*60_000/, "GroupPixelTown must send 60s viewport keepalive");
  assert.match(pixelTown, /setInterval\(/, "GroupPixelTown must schedule periodic viewport heartbeat interval");
  assert.match(pixelTown, /allowDuringUnmount\s*=\s*false/, "GroupPixelTown must allow unmount hidden report before disposal");
  assert.match(
    pixelTown,
    /await props\.api\([\s\S]*?\/town\/viewport[\s\S]*?\);\s*if \(!disposed(?:\s*&&\s*props\.groupId\s*===\s*targetGroupId)?\) lastViewportPayloadKey = key;/,
    "lastViewportPayloadKey must update only after POST succeeds",
  );
  assert.match(pixelTown, /ev\.__townQueue && Array\.isArray\(ev\.events\)/, "GroupPixelTown must drain queued Town SSE bursts losslessly");
  assert.match(pixelTown, /snapshot\.value = \{ \.\.\.snapshot\.value, npcs:/, "mergeNpcIntents must keep snapshot.value.npcs synced for style switches");
  assert.match(
    pixelTown,
    /async function readSnapshot\(signal\)[\s\S]*?if \(!isViewportHeartbeatActive\(\)\) \{\s*void reportViewport\(\{ hidden: true, mode: "town" \}, \{ force: true \}\);\s*\}/,
    "GroupPixelTown must immediately re-pause after fetchSnapshot when hidden/inactive/modal-open",
  );

  const streetStrip = readFileSync("web/src/TownStreetStrip.vue", "utf8");
  assert.match(streetStrip, /\/town\/viewport/, "TownStreetStrip must report /town/viewport presence");
  assert.match(streetStrip, /VIEWPORT_HEARTBEAT_MS\s*=\s*60_000/, "TownStreetStrip must keep 60s heartbeat while visible");
  assert.match(streetStrip, /"strip"/, "TownStreetStrip must send mode 'strip' while visible & uncollapsed");
  assert.match(streetStrip, /mode:\s*"classic"/, "TownStreetStrip must send hidden/classic when collapsed or unmounted");
  assert.match(
    streetStrip,
    /async function fetchSnapshot\(\)[\s\S]*?if \(!isStripViewportVisible\(\)\) \{\s*void reportViewport\(\{ hidden: true, mode: "classic" \}, \{ force: true \}\);\s*\}/,
    "TownStreetStrip must immediately re-pause after fetchSnapshot when collapsed/hidden/inactive",
  );
  assert.match(streetStrip, /ev\.__townQueue && Array\.isArray\(ev\.events\)/, "TownStreetStrip must drain queued Town SSE bursts losslessly");
});
