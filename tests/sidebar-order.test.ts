import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  SIDEBAR_ORDER_PREFIX,
  applySidebarOrder,
  loadSidebarOrder,
  normalizeSidebarOrder,
  reorderSidebarIds,
  resolveDropPosition,
  saveSidebarOrder,
  sidebarOrderKey,
} from "../web/src/sidebar-order.js";

function createMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

test("applySidebarOrder preserves saved custom order, appends new items, ignores deleted IDs, and tolerates corrupt input", () => {
  const incoming = [
    { id: "e1", name: "Alice" },
    { id: "e2", name: "Bob" },
    { id: "e3", name: "Cara" },
    { id: "e4", name: "Dan" },
  ];

  // Preserves custom order and appends new items ("e2", "e4") in their incoming order
  const ordered = applySidebarOrder(incoming, ["e3", "e1"]);
  assert.deepEqual(ordered.map((x) => x.id), ["e3", "e1", "e2", "e4"]);
  // Does not mutate incoming array
  assert.deepEqual(incoming.map((x) => x.id), ["e1", "e2", "e3", "e4"]);

  // Safely ignores deleted IDs while retaining surviving saved order and appending new items
  const withDeleted = applySidebarOrder(incoming, ["deleted-1", "e4", "deleted-2", "e1", "e4"]);
  assert.deepEqual(withDeleted.map((x) => x.id), ["e4", "e1", "e2", "e3"]);

  // SSE refresh with fresh item references keeps exact saved order and updated live fields
  const refreshed = [
    { id: "e1", name: "Alice", unread: 5 },
    { id: "e2", name: "Bob", unread: 1 },
    { id: "e3", name: "Cara", unread: 0 },
    { id: "e5", name: "Eve", unread: 2 },
  ];
  const afterSse = applySidebarOrder(refreshed, ["e3", "e1", "e2"]);
  assert.deepEqual(afterSse.map((x) => [x.id, x.unread]), [
    ["e3", 0],
    ["e1", 5],
    ["e2", 1],
    ["e5", 2],
  ]);

  // Handles empty/corrupt savedIds cleanly
  for (const badSaved of [[], null, undefined, "corrupt", 123, { a: 1 }, [null, 42, "", "  "]]) {
    assert.deepEqual(
      applySidebarOrder(incoming, badSaved).map((x) => x.id),
      ["e1", "e2", "e3", "e4"],
    );
  }
  assert.deepEqual(applySidebarOrder([], ["e1"]), []);
  assert.deepEqual(applySidebarOrder(null, ["e1"]), []);

  // Supports custom getId extractor
  const custom = [{ key: "g1" }, { key: "g2" }, { key: "g3" }];
  assert.deepEqual(
    applySidebarOrder(custom, ["g3", "g1"], (item) => item.key).map((x) => x.key),
    ["g3", "g1", "g2"],
  );
});

test("reorderSidebarIds handles move up/down, before/after midpoints, same-item, and missing IDs", () => {
  const ids = ["a", "b", "c", "d"];

  // Move up: before and after target
  assert.deepEqual(reorderSidebarIds(ids, "c", "a", "before"), ["c", "a", "b", "d"]);
  assert.deepEqual(reorderSidebarIds(ids, "c", "a", "after"), ["a", "c", "b", "d"]);
  assert.deepEqual(reorderSidebarIds(ids, "d", "b", "before"), ["a", "d", "b", "c"]);

  // Move down: before and after target
  assert.deepEqual(reorderSidebarIds(ids, "a", "c", "before"), ["b", "a", "c", "d"]);
  assert.deepEqual(reorderSidebarIds(ids, "a", "c", "after"), ["b", "c", "a", "d"]);
  assert.deepEqual(reorderSidebarIds(ids, "a", "d", "after"), ["b", "c", "d", "a"]);

  // Adjacent swap vs adjacent no-op
  assert.deepEqual(reorderSidebarIds(ids, "a", "b", "before"), ["a", "b", "c", "d"]);
  assert.deepEqual(reorderSidebarIds(ids, "b", "a", "after"), ["a", "b", "c", "d"]);
  assert.deepEqual(reorderSidebarIds(ids, "a", "b", "after"), ["b", "a", "c", "d"]);
  assert.deepEqual(reorderSidebarIds(ids, "b", "a", "before"), ["b", "a", "c", "d"]);

  // Default position is "before"
  assert.deepEqual(reorderSidebarIds(ids, "d", "a"), ["d", "a", "b", "c"]);

  // Same-item no-op
  assert.deepEqual(reorderSidebarIds(ids, "b", "b", "before"), ["a", "b", "c", "d"]);
  assert.deepEqual(reorderSidebarIds(ids, "b", "b", "after"), ["a", "b", "c", "d"]);

  // Missing draggedId or targetId no-op
  assert.deepEqual(reorderSidebarIds(ids, "missing", "b", "before"), ["a", "b", "c", "d"]);
  assert.deepEqual(reorderSidebarIds(ids, "a", "missing", "after"), ["a", "b", "c", "d"]);

  // Deduplicates visibleIds and rejects invalid position without mutating input
  assert.deepEqual(reorderSidebarIds(["a", "b", "a", "c"], "c", "a", "before"), ["c", "a", "b"]);
  assert.deepEqual(reorderSidebarIds(ids, "c", "a", "middle" as any), ["a", "b", "c", "d"]);
  assert.deepEqual(ids, ["a", "b", "c", "d"]);
});

test("resolveDropPosition splits cleanly at the target row vertical midpoint", () => {
  const rect = { top: 100, height: 44 };
  assert.equal(resolveDropPosition(100, rect), "before");
  assert.equal(resolveDropPosition(121.9, rect), "before");
  assert.equal(resolveDropPosition(122, rect), "after");
  assert.equal(resolveDropPosition(140, rect), "after");
  assert.equal(resolveDropPosition(50, null), "after");
  assert.equal(resolveDropPosition(50, { top: 100, height: 0 }), "after");
});

test("loadSidebarOrder and saveSidebarOrder isolate per user and tolerate malformed JSON or throwing storage", () => {
  const storage = createMemoryStorage();
  assert.equal(SIDEBAR_ORDER_PREFIX, "vega:sidebar-order:v1:");
  assert.equal(sidebarOrderKey({ id: "u1" }), "vega:sidebar-order:v1:u1");
  assert.equal(sidebarOrderKey({ username: "alice" }), "vega:sidebar-order:v1:username:alice");
  assert.equal(sidebarOrderKey(null), "");
  assert.equal(sidebarOrderKey({}), "");

  // Default empty order
  assert.deepEqual(loadSidebarOrder({ id: "u1" }, storage), { employees: [], groups: [] });

  // Save & load for user u1 with deduplication and sanitization
  assert.equal(
    saveSidebarOrder(
      { id: "u1" },
      { employees: ["e2", "e1", "e2", "", null], groups: ["g3", "g1"] },
      storage,
    ),
    true,
  );
  assert.deepEqual(loadSidebarOrder({ id: "u1" }, storage), {
    employees: ["e2", "e1"],
    groups: ["g3", "g1"],
  });

  // Strict per-user isolation: u2 does NOT see u1's custom order
  assert.deepEqual(loadSidebarOrder({ id: "u2" }, storage), { employees: [], groups: [] });
  assert.equal(saveSidebarOrder({ id: "u2" }, { employees: ["e9"], groups: ["g9"] }, storage), true);
  assert.deepEqual(loadSidebarOrder({ id: "u1" }, storage), {
    employees: ["e2", "e1"],
    groups: ["g3", "g1"],
  });
  assert.deepEqual(loadSidebarOrder({ id: "u2" }, storage), {
    employees: ["e9"],
    groups: ["g9"],
  });

  // Anonymous user does not write or read
  assert.equal(saveSidebarOrder(null, { employees: ["e1"], groups: [] }, storage), false);
  assert.deepEqual(loadSidebarOrder(null, storage), { employees: [], groups: [] });

  // Malformed JSON and corrupted shapes fall back safely
  storage.setItem(sidebarOrderKey({ id: "u-bad-json" }), "{not-valid-json");
  assert.deepEqual(loadSidebarOrder({ id: "u-bad-json" }, storage), { employees: [], groups: [] });

  storage.setItem(sidebarOrderKey({ id: "u-bad-shape" }), JSON.stringify(["not", "an", "object"]));
  assert.deepEqual(loadSidebarOrder({ id: "u-bad-shape" }, storage), { employees: [], groups: [] });

  storage.setItem(
    sidebarOrderKey({ id: "u-partial" }),
    JSON.stringify({ employees: ["e3", 42, "e1", "e3"], groups: "corrupt" }),
  );
  assert.deepEqual(loadSidebarOrder({ id: "u-partial" }, storage), {
    employees: ["e3", "e1"],
    groups: [],
  });
  assert.deepEqual(normalizeSidebarOrder(null), { employees: [], groups: [] });

  // Throwing / unavailable storage (private browsing or Node without localStorage)
  const throwingStorage = {
    getItem() {
      throw new Error("SecurityError");
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
  };
  assert.deepEqual(loadSidebarOrder({ id: "u1" }, throwingStorage), { employees: [], groups: [] });
  assert.equal(saveSidebarOrder({ id: "u1" }, { employees: ["e1"], groups: [] }, throwingStorage), false);
  assert.deepEqual(loadSidebarOrder({ id: "u1" }, null), { employees: [], groups: [] });
  assert.equal(saveSidebarOrder({ id: "u1" }, { employees: ["e1"], groups: [] }, null), false);
});

test("AppSidebar.vue SFC contract wires orderedEmployees, orderedGroups, section-isolated drag handlers, and scoped drop-indicator CSS", () => {
  const src = readFileSync("web/src/AppSidebar.vue", "utf8");

  assert.match(src, /^<script setup vapor>/m, "AppSidebar.vue must remain Vue 3.6 Vapor");
  assert.match(src, /from "\.\/sidebar-order\.js"/, "must import pure sidebar-order helpers");
  assert.match(src, /const orderedEmployeeGroups = computed\(/, "must compute orderedEmployeeGroups reactively");
  assert.match(src, /const orderedEmployees = computed\(/, "must compute orderedEmployees reactively");
  assert.match(src, /const orderedGroups = computed\(/, "must compute orderedGroups reactively");
  assert.match(
    src,
    /watch\(currentUserKey,[\s\S]*?loadSidebarOrder\(nextKey\)/,
    "must reload saved order when logged-in user changes",
  );

  // Template renders from orderedEmployeeGroups & orderedGroups with draggable="true"
  assert.match(src, /<template v-for="group in orderedEmployeeGroups" :key="group\.key">/);
  assert.match(src, /v-for="chat in orderedGroups"/);
  assert.equal((src.match(/draggable="true"/g) || []).length, 2, "both employee and group rows must be draggable");
  assert.match(src, /data-sidebar-section="employees"/);
  assert.match(src, /data-sidebar-section="groups"/);

  // Strict section isolation on dragover and drop
  const dragOverMatch = src.match(/function onItemDragOver\([\s\S]*?\r?\n\}/);
  const dropMatch = src.match(/function onItemDrop\([\s\S]*?\r?\n\}/);
  assert.ok(dragOverMatch, "onItemDragOver must exist");
  assert.ok(dropMatch, "onItemDrop must exist");
  assert.match(
    dragOverMatch[0],
    /active\.section !== section \|\| active\.groupKey !== groupKey/,
    "dragover must enforce strict section & group isolation",
  );
  assert.match(
    dropMatch[0],
    /active\.section !== section \|\| active\.groupKey !== groupKey/,
    "drop must enforce strict section & group isolation",
  );
  assert.match(src, /resolveDropPosition\(event\.clientY/, "must use midpoint detection on dragover/drop");
  assert.match(src, /saveSidebarOrder\(props\.user, nextOrder\)/, "must persist updated order scoped to props.user");

  // Click preservation & stray post-drag click suppression
  assert.match(src, /function onEmployeeClick\(id\)[\s\S]*?emit\("choose", id\)/);
  assert.match(src, /function onGroupClick\(id\)[\s\S]*?emit\("open-group", id\)/);
  assert.match(src, /@click\.stop="emit\('open-tasks', entry\.id\)"/);

  // Scoped drop-indicator & drag feedback CSS without touching global style.css or clashing with .nav-item.active::after
  const styleBlock = src.slice(src.indexOf("<style scoped>"));
  assert.match(styleBlock, /\.sortable-item\s*\{[^}]*cursor:\s*grab;/);
  assert.match(styleBlock, /cursor:\s*grabbing;/);
  assert.match(styleBlock, /\.sortable-item\.is-dragging\s*\{[^}]*opacity:/);
  assert.match(styleBlock, /\.sortable-item\.drop-before::before/);
  assert.match(styleBlock, /\.sortable-item\.drop-after::before/);
  assert.match(styleBlock, /\.sortable-item :deep\(img\)[\s\S]*?pointer-events:\s*none/);
});
