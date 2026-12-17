import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { nextTick, reactive, ref, shallowRef, watch } from "vue";
import {
  DEFAULT_GROUP_MAP_MODE,
  GROUP_MAP_PREF_PREFIX,
  createGroupMapModeController,
  groupMapPrefKey,
  groupMapUserKey,
  loadGroupMapMode,
  normalizeGroupMapMode,
  saveGroupMapMode,
} from "../web/src/group-map-pref.js";

function createMemoryStorage(initial: Record<string, string> = {}) {
  const items = new Map<string, string>(Object.entries(initial));
  return {
    items,
    getItem(key: string) {
      return items.has(key) ? items.get(key)! : null;
    },
    setItem(key: string, value: string) {
      items.set(key, String(value));
    },
    removeItem(key: string) {
      items.delete(key);
    },
    clear() {
      items.clear();
    },
  };
}

async function withGlobalLocalStorage<T>(
  storage: ReturnType<typeof createMemoryStorage> | undefined | (() => never),
  fn: () => T | Promise<T>,
): Promise<T> {
  const hadOwn = Object.prototype.hasOwnProperty.call(globalThis, "localStorage");
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  try {
    if (typeof storage === "function") {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        get: storage,
      });
    } else if (storage === undefined) {
      delete (globalThis as Record<string, unknown>).localStorage;
    } else {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        writable: true,
        value: storage,
      });
    }
    return await fn();
  } finally {
    if (hadOwn && prevDesc) {
      Object.defineProperty(globalThis, "localStorage", prevDesc);
    } else {
      delete (globalThis as Record<string, unknown>).localStorage;
    }
  }
}

test("normalizeGroupMapMode and user key extraction validate inputs safely", () => {
  assert.equal(DEFAULT_GROUP_MAP_MODE, "territory");
  assert.equal(normalizeGroupMapMode("territory"), "territory");
  assert.equal(normalizeGroupMapMode("star"), "star");
  assert.equal(normalizeGroupMapMode("list"), "list");
  assert.equal(normalizeGroupMapMode("STAR"), "territory");
  assert.equal(normalizeGroupMapMode("unknown"), "territory");
  assert.equal(normalizeGroupMapMode("", null), null);
  assert.equal(normalizeGroupMapMode(null, null), null);

  assert.equal(groupMapUserKey("u-1"), "u-1");
  assert.equal(groupMapUserKey("  u-2  "), "u-2");
  assert.equal(groupMapUserKey(42), "42");
  assert.equal(groupMapUserKey(Number.NaN), "");
  assert.equal(groupMapUserKey({ id: "user-a", username: "alice" }), "user-a");
  assert.equal(groupMapUserKey({ userId: "user-b" }), "user-b");
  assert.equal(groupMapUserKey({ username: "carol" }), "username:carol");
  assert.equal(groupMapUserKey({ id: "   ", username: "dave" }), "username:dave");
  assert.equal(groupMapUserKey(null), "");
  assert.equal(groupMapUserKey(undefined), "");
  assert.equal(groupMapUserKey({}), "");
  assert.equal(groupMapUserKey([]), "");

  assert.equal(groupMapPrefKey({ id: "u-1" }), `${GROUP_MAP_PREF_PREFIX}u-1`);
  assert.equal(groupMapPrefKey(null), "");
});

test("per-user storage isolates preferences across users and defaults to territory", () => {
  const storage = createMemoryStorage();

  assert.equal(loadGroupMapMode({ id: "alice" }, storage), "territory");
  assert.equal(loadGroupMapMode({ id: "bob" }, storage), "territory");

  assert.equal(saveGroupMapMode({ id: "alice" }, "star", storage), true);
  assert.equal(loadGroupMapMode({ id: "alice" }, storage), "star");
  assert.equal(loadGroupMapMode({ id: "bob" }, storage), "territory", "other user must not inherit alice's mode");

  assert.equal(saveGroupMapMode({ id: "bob" }, "territory", storage), true);
  assert.equal(loadGroupMapMode({ id: "alice" }, storage), "star");
  assert.equal(loadGroupMapMode({ id: "bob" }, storage), "territory");

  assert.equal(saveGroupMapMode({ id: "alice" }, "territory", storage), true);
  assert.equal(loadGroupMapMode({ id: "alice" }, storage), "territory");

  // Unknown/empty user identity never writes polluted keys into storage
  assert.equal(saveGroupMapMode(null, "star", storage), false);
  assert.equal(saveGroupMapMode(undefined, "star", storage), false);
  assert.equal(saveGroupMapMode({ id: "   " }, "star", storage), false);
  assert.equal(storage.items.has(`${GROUP_MAP_PREF_PREFIX}`), false);
  assert.equal(storage.items.has(`${GROUP_MAP_PREF_PREFIX}undefined`), false);
});

test("invalid storage values and throwing/missing storage safely fall back to territory", async () => {
  const storage = createMemoryStorage({
    [`${GROUP_MAP_PREF_PREFIX}u1`]: "galaxy",
    [`${GROUP_MAP_PREF_PREFIX}u2`]: "",
    [`${GROUP_MAP_PREF_PREFIX}u3`]: "STAR",
    [`${GROUP_MAP_PREF_PREFIX}u4`]: "star",
  });

  assert.equal(loadGroupMapMode("u1", storage), "territory");
  assert.equal(loadGroupMapMode("u2", storage), "territory");
  assert.equal(loadGroupMapMode("u3", storage), "territory");
  assert.equal(loadGroupMapMode("u4", storage), "star");

  // Invalid mode must be rejected without clobbering existing valid preference
  assert.equal(saveGroupMapMode("u4", "invalid", storage), false);
  assert.equal(loadGroupMapMode("u4", storage), "star");

  // Null storage
  assert.equal(loadGroupMapMode("u4", null), "territory");
  assert.equal(saveGroupMapMode("u4", "star", null), false);

  // Throwing storage methods
  const brokenStorage = {
    getItem() {
      throw new Error("SecurityError");
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
  };
  assert.equal(loadGroupMapMode("u4", brokenStorage), "territory");
  assert.equal(saveGroupMapMode("u4", "star", brokenStorage), false);

  // Missing global localStorage and throwing localStorage getter
  await withGlobalLocalStorage(undefined, () => {
    assert.equal(loadGroupMapMode("u4"), "territory");
    assert.equal(saveGroupMapMode("u4", "star"), false);
  });
  await withGlobalLocalStorage(() => {
    throw new Error("localStorage blocked");
  }, () => {
    assert.equal(loadGroupMapMode("u4"), "territory");
    assert.equal(saveGroupMapMode("u4", "star"), false);
  });
});

test("controller restores last mode on reload, preserves mode across group switches, and isolates users", () => {
  const storage = createMemoryStorage();

  // First visit by user A defaults to territory and does not prematurely write to storage
  const firstVisit = createGroupMapModeController({ id: "u-a" }, { storage });
  assert.equal(firstVisit.getMode(), "territory");
  assert.equal(storage.items.size, 0);

  // User A switches to star map
  assert.equal(firstVisit.selectMode("star", { id: "u-a" }), "star");
  assert.equal(storage.getItem(groupMapPrefKey("u-a")), "star");

  // Switching to another group keeps star map
  assert.equal(firstVisit.syncGroup({ id: "u-a" }), "star");

  // Reload / fresh GroupChat mount for user A defaults immediately to star map
  const reloadedA = createGroupMapModeController({ id: "u-a" }, { storage });
  assert.equal(reloadedA.getMode(), "star");

  // Switching directly to user B loads user B's own preference (default territory)
  assert.equal(reloadedA.syncUser({ id: "u-b" }), "territory");
  assert.equal(reloadedA.syncGroup({ id: "u-b" }), "territory");

  // Logging out resets to territory and does not carry over to next user
  assert.equal(reloadedA.syncUser(null), "territory");
  assert.equal(reloadedA.syncUser({ id: "u-a" }), "star");

  // Same-user object refresh (e.g. avatar loaded by bootstrap) is a clean no-op
  assert.equal(reloadedA.syncUser({ id: "u-a", avatar: "avatar.png" }), "star");
});

test("controller handles async user load without clobbering explicit user clicks", () => {
  const storage = createMemoryStorage({
    [`${GROUP_MAP_PREF_PREFIX}u-star`]: "star",
    [`${GROUP_MAP_PREF_PREFIX}u-terr`]: "territory",
  });

  // Case 1: User mounts before auth finishes, makes no click -> adopts stored preference once user arrives
  const passive = createGroupMapModeController(null, { storage });
  assert.equal(passive.getMode(), "territory");
  assert.equal(passive.syncUser({ id: "u-star" }), "star");
  assert.equal(storage.getItem(groupMapPrefKey("u-star")), "star", "must not overwrite stored star with territory");

  // Case 2: User mounts before auth finishes, clicks star -> arriving user with old territory pref does NOT clobber click
  const clickedStar = createGroupMapModeController(null, { storage });
  assert.equal(clickedStar.selectMode("star", null), "star");
  assert.equal(storage.items.has(`${GROUP_MAP_PREF_PREFIX}`), false, "no anonymous storage write");
  assert.equal(clickedStar.syncUser({ id: "u-terr" }), "star");
  assert.equal(storage.getItem(groupMapPrefKey("u-terr")), "star", "explicit click is persisted once user resolves");

  // Case 3: User mounts before auth finishes, explicitly clicks territory -> arriving user with old star pref does NOT clobber click
  const clickedTerritory = createGroupMapModeController(null, { storage });
  assert.equal(clickedTerritory.selectMode("territory", null), "territory");
  assert.equal(clickedTerritory.syncUser({ id: "u-star" }), "territory");
  assert.equal(storage.getItem(groupMapPrefKey("u-star")), "territory");
});

test("controller preserves in-session explicit mode across group switch even if storage writes fail, without leaking across users", () => {
  const failingStorage = {
    getItem() {
      return null;
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
  };

  const ctrl = createGroupMapModeController({ id: "u-a" }, { storage: failingStorage });
  assert.equal(ctrl.getMode(), "territory");
  assert.equal(ctrl.selectMode("star", { id: "u-a" }), "star");
  assert.equal(ctrl.syncGroup({ id: "u-a" }), "star");
  assert.equal(ctrl.syncUser({ id: "u-b" }), "territory", "unsaved choice must not leak to another user");
  assert.equal(ctrl.syncGroup({ id: "u-b" }), "territory");
});

test("GroupChat.vue wires per-user map mode persistence across mount, toggle, group switch, user switch, and async user load", async () => {
  const source = readFileSync("web/src/GroupChat.vue", "utf8");
  assert.match(source, /import \{ createGroupMapModeController, groupMapUserKey \} from "\.\/group-map-pref\.js";/);
  assert.match(source, /const mapModePref = createGroupMapModeController\(props\.user\);/);
  assert.match(source, /const workMode = ref\(mapModePref\.getMode\(\)\);/);
  assert.match(source, /workMode\.value = mapModePref\.syncGroup\(props\.user\);/);
  assert.doesNotMatch(source, /workMode\.value\s*=\s*"territory";\s*returnToMapFullscreen/);

  // Extract the actual initialization, toggle handlers, and group/user watchers from GroupChat.vue
  const initSlice = source.slice(
    source.indexOf("const mapModePref ="),
    source.indexOf("const workLoading ="),
  );
  const toggleAndWatchSlice = source.slice(
    source.indexOf("function toggleWork()"),
    source.indexOf("watch(work,"),
  );

  function mountGroupChatSlice(initialProps: { user: Record<string, unknown> | null; groupId: string }) {
    const props = reactive(initialProps);
    const context = {
      ref,
      shallowRef,
      watch,
      props,
      createGroupMapModeController,
      groupMapUserKey,
      roomy: () => true,
      panel: ref(false),
      topic: ref(null),
      historyKey: ref(""),
      revisionTimer: null,
      historyRequest: 0,
      retryHistory: { reset() {} },
      historyLoading: ref(false),
      hydrated: ref(false),
      history: shallowRef(null),
      mainHistory: null,
      topicHistory: null,
      botHistory: null,
      messages: shallowRef([]),
      resetVirtualWindow() {},
      readSeq: 0,
      settled: false,
      baseSeq: 0,
      newFrom: ref(0),
      seenSeq: () => 0,
      markGone: ref(false),
      group: ref(null),
      editDirty: ref(false),
      edit: ref({ name: "", bulletin: "" }),
      inviteSelected: ref([]),
      bringSelected: ref([]),
      returnToMapFullscreen: false,
      focusedBotId: ref(""),
      exitTask() {},
      showTask() {},
      run() {},
      load() {},
      clearTimeout() {},
    };
    const state = vm.runInNewContext(
      `${initSlice}\n${toggleAndWatchSlice}\n({ work, workMode, mapFullscreen, toggleWork, toggleStarMap, toggleTaskPanel })`,
      context,
    );
    return { props, ...state };
  }

  const storage = createMemoryStorage();
  await withGlobalLocalStorage(storage, async () => {
    // 1. User A enters group g1 for first time -> defaults to territory
    const gc1 = mountGroupChatSlice({ user: { id: "alice" }, groupId: "g1" });
    assert.equal(gc1.workMode.value, "territory");

    // 2. User A clicks 星空图 -> switches to star & persists
    gc1.toggleStarMap();
    assert.equal(gc1.work.value, true);
    assert.equal(gc1.workMode.value, "star");
    assert.equal(storage.getItem(groupMapPrefKey("alice")), "star");

    // 3. Switching groups on the same component instance preserves star map (no reset to territory!)
    gc1.props.groupId = "g2";
    await nextTick();
    assert.equal(gc1.workMode.value, "star");

    // 4. Fresh mount (simulating page reload or keyed remount on group switch) defaults to star map
    const gcReload = mountGroupChatSlice({ user: { id: "alice" }, groupId: "g3" });
    assert.equal(gcReload.workMode.value, "star");

    // 5. Clicking active 星空图 button collapses panel without overwriting saved star preference
    gcReload.toggleStarMap();
    assert.equal(gcReload.work.value, false);
    assert.equal(storage.getItem(groupMapPrefKey("alice")), "star");

    // 6. Switching logged-in user to Bob (no preference yet) defaults to territory, not Alice's star
    gcReload.props.user = { id: "bob" };
    assert.equal(gcReload.workMode.value, "territory");

    // 7. Bob explicitly switches to 星空图, Alice switches back to 疆域图 -> isolated per user
    gcReload.toggleStarMap();
    assert.equal(gcReload.workMode.value, "star");
    assert.equal(storage.getItem(groupMapPrefKey("bob")), "star");

    const gcAliceBack = mountGroupChatSlice({ user: { id: "alice" }, groupId: "g1" });
    assert.equal(gcAliceBack.workMode.value, "star");
    gcAliceBack.toggleWork();
    assert.equal(gcAliceBack.workMode.value, "territory");
    assert.equal(storage.getItem(groupMapPrefKey("alice")), "territory");
    assert.equal(storage.getItem(groupMapPrefKey("bob")), "star");

    // 8. Async user load after mount: no click -> loads Bob's saved star
    const gcAsyncPassive = mountGroupChatSlice({ user: null, groupId: "g1" });
    assert.equal(gcAsyncPassive.workMode.value, "territory");
    gcAsyncPassive.props.user = { id: "bob" };
    assert.equal(gcAsyncPassive.workMode.value, "star");

    // 9. Async user load after mount: explicit click before user arrives is preserved & persisted
    const gcAsyncClicked = mountGroupChatSlice({ user: null, groupId: "g1" });
    gcAsyncClicked.toggleStarMap();
    assert.equal(gcAsyncClicked.workMode.value, "star");
    gcAsyncClicked.props.user = { id: "alice" }; // Alice previously saved territory
    assert.equal(gcAsyncClicked.workMode.value, "star", "explicit click must not be clobbered by async user load");
    assert.equal(storage.getItem(groupMapPrefKey("alice")), "star");

    // 10. Traditional task panel ("list") toggles, clears fullscreen, persists per user, and toggles off cleanly
    gcAsyncClicked.mapFullscreen.value = true;
    gcAsyncClicked.toggleTaskPanel();
    assert.equal(gcAsyncClicked.work.value, true);
    assert.equal(gcAsyncClicked.workMode.value, "list");
    assert.equal(gcAsyncClicked.mapFullscreen.value, false);
    assert.equal(storage.getItem(groupMapPrefKey("alice")), "list");
    gcAsyncClicked.toggleTaskPanel();
    assert.equal(gcAsyncClicked.work.value, false);
    assert.equal(storage.getItem(groupMapPrefKey("alice")), "list");
  });
});
