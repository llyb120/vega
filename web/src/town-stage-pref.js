// Per-user preference for the GroupChat primary stage ("town" full-screen modern office vs "classic" group chat),
// preferred office render style ("3d" | "25d" | "pixel"), classic-mode living strip visibility, and pinned IDs.
// Reuses groupMapUserKey so preferences isolate cleanly per logged-in account.

import { groupMapUserKey } from "./group-map-pref.js";

export const DEFAULT_GROUP_STAGE_MODE = "town";
export const GROUP_STAGE_MODES = Object.freeze(["town", "classic"]);
export const GROUP_STAGE_PREF_PREFIX = "vega:group-stage-mode:";
export const DEFAULT_OFFICE_STYLE = "3d";
export const OFFICE_STYLES = Object.freeze(["3d", "25d", "pixel"]);
export const OFFICE_STYLE_PREF_PREFIX = "vega:office-style:";
export const TOWN_STRIP_PREF_PREFIX = "vega:town-strip-collapsed:";
export const TOWN_PINNED_PREF_PREFIX = "vega:town-pinned:";
export const OFFICE_3D_VIEW_LOCK_PREF_PREFIX = "vega:office-3d-view-lock:";

/**
 * @typedef {{ getItem(key: string): string | null; setItem(key: string, value: string): void }} StorageLike
 */

/** @returns {StorageLike | null} */
function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * @param {unknown} mode
 * @param {"town" | "classic" | null} [fallback]
 * @returns {"town" | "classic" | null}
 */
export function normalizeGroupStageMode(mode, fallback = DEFAULT_GROUP_STAGE_MODE) {
  return mode === "town" || mode === "classic" ? mode : fallback;
}

/** @param {unknown} user */
export function groupStagePrefKey(user) {
  const userKey = groupMapUserKey(user);
  return userKey ? `${GROUP_STAGE_PREF_PREFIX}${userKey}` : "";
}

/**
 * @param {unknown} user
 * @param {{ getItem(key: string): string | null } | null} [storage]
 * @returns {"town" | "classic"}
 */
export function loadGroupStageMode(user, storage = defaultStorage()) {
  const key = groupStagePrefKey(user);
  if (!key || typeof storage?.getItem !== "function") return DEFAULT_GROUP_STAGE_MODE;
  try {
    return /** @type {"town" | "classic"} */ (
      normalizeGroupStageMode(storage.getItem(key), DEFAULT_GROUP_STAGE_MODE)
    );
  } catch {
    return DEFAULT_GROUP_STAGE_MODE;
  }
}

/**
 * @param {unknown} user
 * @param {unknown} mode
 * @param {{ setItem(key: string, value: string): void } | null} [storage]
 */
export function saveGroupStageMode(user, mode, storage = defaultStorage()) {
  const normalized = normalizeGroupStageMode(mode, null);
  if (!normalized) return false;
  const key = groupStagePrefKey(user);
  if (!key || typeof storage?.setItem !== "function") return false;
  try {
    storage.setItem(key, normalized);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {unknown} [initialUser]
 * @param {{ storage?: StorageLike | null; getStorage?: () => StorageLike | null }} [options]
 */
export function createGroupStageModeController(initialUser = null, options = {}) {
  const resolveStorage = () => {
    if (typeof options.getStorage === "function") return options.getStorage();
    if ("storage" in options) return options.storage ?? null;
    return defaultStorage();
  };

  let currentUserKey = groupMapUserKey(initialUser);
  /** @type {"town" | "classic"} */
  let currentMode = currentUserKey
    ? loadGroupStageMode(currentUserKey, resolveStorage())
    : DEFAULT_GROUP_STAGE_MODE;
  /** @type {"town" | "classic" | null} */
  let pendingAnonymousMode = null;
  /** @type {{ userKey: string; mode: "town" | "classic" } | null} */
  let unsavedExplicitMode = null;

  /** @param {unknown} user */
  function syncUser(user) {
    const nextKey = groupMapUserKey(user);
    if (nextKey === currentUserKey) return currentMode;
    const prevKey = currentUserKey;
    currentUserKey = nextKey;

    if (!prevKey && nextKey) {
      if (pendingAnonymousMode) {
        const chosen = pendingAnonymousMode;
        pendingAnonymousMode = null;
        currentMode = chosen;
        const saved = saveGroupStageMode(nextKey, chosen, resolveStorage());
        unsavedExplicitMode = saved ? null : { userKey: nextKey, mode: chosen };
        return currentMode;
      }
      unsavedExplicitMode = null;
      currentMode = loadGroupStageMode(nextKey, resolveStorage());
      return currentMode;
    }

    pendingAnonymousMode = null;
    unsavedExplicitMode = null;
    currentMode = nextKey
      ? loadGroupStageMode(nextKey, resolveStorage())
      : DEFAULT_GROUP_STAGE_MODE;
    return currentMode;
  }

  /**
   * @param {unknown} mode
   * @param {unknown} [user]
   */
  function selectMode(mode, user) {
    const normalized = normalizeGroupStageMode(mode, null);
    if (!normalized) return currentMode;
    const key = arguments.length >= 2 ? groupMapUserKey(user) : currentUserKey;
    currentMode = normalized;
    if (key) {
      currentUserKey = key;
      pendingAnonymousMode = null;
      const saved = saveGroupStageMode(key, normalized, resolveStorage());
      unsavedExplicitMode = saved ? null : { userKey: key, mode: normalized };
    } else {
      currentUserKey = "";
      pendingAnonymousMode = normalized;
      unsavedExplicitMode = null;
    }
    return currentMode;
  }

  /** @param {unknown} [user] */
  function syncGroup(user) {
    if (arguments.length >= 1) syncUser(user);
    if (currentUserKey) {
      if (unsavedExplicitMode && unsavedExplicitMode.userKey === currentUserKey) {
        currentMode = unsavedExplicitMode.mode;
      } else {
        currentMode = loadGroupStageMode(currentUserKey, resolveStorage());
      }
    } else {
      currentMode = pendingAnonymousMode || DEFAULT_GROUP_STAGE_MODE;
    }
    return currentMode;
  }

  return {
    getMode: () => currentMode,
    getUserKey: () => currentUserKey,
    selectMode,
    syncUser,
    syncGroup,
  };
}

/**
 * @param {unknown} user
 * @param {{ getItem(key: string): string | null } | null} [storage]
 */
export function loadTownStripCollapsed(user, storage = defaultStorage()) {
  const defaultCollapsed =
    typeof window !== "undefined" &&
    Number.isFinite(window.innerWidth) &&
    window.innerWidth <= 767;
  const userKey = groupMapUserKey(user);
  if (!userKey || typeof storage?.getItem !== "function") return defaultCollapsed;
  try {
    const raw = storage.getItem(`${TOWN_STRIP_PREF_PREFIX}${userKey}`);
    if (raw === "1") return true;
    if (raw === "0") return false;
    return defaultCollapsed;
  } catch {
    return defaultCollapsed;
  }
}

/**
 * @param {unknown} user
 * @param {boolean} collapsed
 * @param {{ setItem(key: string, value: string): void } | null} [storage]
 */
export function saveTownStripCollapsed(user, collapsed, storage = defaultStorage()) {
  const userKey = groupMapUserKey(user);
  if (!userKey || typeof storage?.setItem !== "function") return false;
  try {
    storage.setItem(`${TOWN_STRIP_PREF_PREFIX}${userKey}`, collapsed ? "1" : "0");
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {unknown} user
 * @param {{ getItem(key: string): string | null } | null} [storage]
 * @returns {boolean}
 */
export function loadOffice3dViewLocked(user, storage = defaultStorage()) {
  const userKey = groupMapUserKey(user);
  if (!userKey || typeof storage?.getItem !== "function") return false;
  try {
    return storage.getItem(`${OFFICE_3D_VIEW_LOCK_PREF_PREFIX}${userKey}`) === "1";
  } catch {
    return false;
  }
}

/**
 * @param {unknown} user
 * @param {boolean} locked
 * @param {{ setItem(key: string, value: string): void } | null} [storage]
 * @returns {boolean}
 */
export function saveOffice3dViewLocked(user, locked, storage = defaultStorage()) {
  const userKey = groupMapUserKey(user);
  if (!userKey || typeof storage?.setItem !== "function") return false;
  try {
    storage.setItem(`${OFFICE_3D_VIEW_LOCK_PREF_PREFIX}${userKey}`, locked ? "1" : "0");
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {unknown} user
 * @param {string} groupId
 * @param {{ getItem(key: string): string | null } | null} [storage]
 * @returns {string[]}
 */
export function loadTownPinnedIds(user, groupId, storage = defaultStorage()) {
  const userKey = groupMapUserKey(user);
  if (!userKey || !groupId || typeof storage?.getItem !== "function") return [];
  try {
    const raw = storage.getItem(`${TOWN_PINNED_PREF_PREFIX}${userKey}:${groupId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string" && id) : [];
  } catch {
    return [];
  }
}

/**
 * @param {unknown} user
 * @param {string} groupId
 * @param {string[]} ids
 * @param {{ setItem(key: string, value: string): void } | null} [storage]
 */
export function saveTownPinnedIds(user, groupId, ids, storage = defaultStorage()) {
  const userKey = groupMapUserKey(user);
  if (!userKey || !groupId || typeof storage?.setItem !== "function") return false;
  try {
    const clean = [...new Set((ids || []).filter((id) => typeof id === "string" && id))];
    storage.setItem(`${TOWN_PINNED_PREF_PREFIX}${userKey}:${groupId}`, JSON.stringify(clean));
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {unknown} style
 * @param {"3d" | "25d" | "pixel" | null} [fallback]
 * @returns {"3d" | "25d" | "pixel" | null}
 */
export function normalizeOfficeStyle(style, fallback = DEFAULT_OFFICE_STYLE) {
  return style === "3d" || style === "25d" || style === "pixel" ? style : fallback;
}

/** @param {unknown} user */
export function officeStylePrefKey(user) {
  const userKey = groupMapUserKey(user);
  return userKey ? `${OFFICE_STYLE_PREF_PREFIX}${userKey}` : "";
}

/**
 * @param {unknown} user
 * @param {{ getItem(key: string): string | null } | null} [storage]
 * @returns {"3d" | "25d" | "pixel"}
 */
export function loadOfficeStyle(user, storage = defaultStorage()) {
  const key = officeStylePrefKey(user);
  if (!key || typeof storage?.getItem !== "function") return DEFAULT_OFFICE_STYLE;
  try {
    return /** @type {"3d" | "25d" | "pixel"} */ (
      normalizeOfficeStyle(storage.getItem(key), DEFAULT_OFFICE_STYLE)
    );
  } catch {
    return DEFAULT_OFFICE_STYLE;
  }
}

/**
 * @param {unknown} user
 * @param {unknown} style
 * @param {{ setItem(key: string, value: string): void } | null} [storage]
 */
export function saveOfficeStyle(user, style, storage = defaultStorage()) {
  const normalized = normalizeOfficeStyle(style, null);
  if (!normalized) return false;
  const key = officeStylePrefKey(user);
  if (!key || typeof storage?.setItem !== "function") return false;
  try {
    storage.setItem(key, normalized);
    return true;
  } catch {
    return false;
  }
}

/**
 * Per-user controller for office render engine preference ("3d" | "25d" | "pixel").
 * Mirrors createGroupStageModeController so anonymous -> logged-in transitions stay lossless.
 *
 * @param {unknown} [initialUser]
 * @param {{ storage?: StorageLike | null; getStorage?: () => StorageLike | null }} [options]
 */
export function createOfficeStyleController(initialUser = null, options = {}) {
  const resolveStorage = () => {
    if (typeof options.getStorage === "function") return options.getStorage();
    if ("storage" in options) return options.storage ?? null;
    return defaultStorage();
  };

  let currentUserKey = groupMapUserKey(initialUser);
  /** @type {"3d" | "25d" | "pixel"} */
  let currentStyle = currentUserKey
    ? loadOfficeStyle(currentUserKey, resolveStorage())
    : DEFAULT_OFFICE_STYLE;
  /** @type {"3d" | "25d" | "pixel" | null} */
  let pendingAnonymousStyle = null;
  /** @type {{ userKey: string; style: "3d" | "25d" | "pixel" } | null} */
  let unsavedExplicitStyle = null;

  /** @param {unknown} user */
  function syncUser(user) {
    const nextKey = groupMapUserKey(user);
    if (nextKey === currentUserKey) return currentStyle;
    const prevKey = currentUserKey;
    currentUserKey = nextKey;

    if (!prevKey && nextKey) {
      if (pendingAnonymousStyle) {
        const chosen = pendingAnonymousStyle;
        pendingAnonymousStyle = null;
        currentStyle = chosen;
        const saved = saveOfficeStyle(nextKey, chosen, resolveStorage());
        unsavedExplicitStyle = saved ? null : { userKey: nextKey, style: chosen };
        return currentStyle;
      }
      unsavedExplicitStyle = null;
      currentStyle = loadOfficeStyle(nextKey, resolveStorage());
      return currentStyle;
    }

    pendingAnonymousStyle = null;
    unsavedExplicitStyle = null;
    currentStyle = nextKey
      ? loadOfficeStyle(nextKey, resolveStorage())
      : DEFAULT_OFFICE_STYLE;
    return currentStyle;
  }

  /**
   * @param {unknown} style
   * @param {unknown} [user]
   */
  function selectStyle(style, user) {
    const normalized = normalizeOfficeStyle(style, null);
    if (!normalized) return currentStyle;
    const key = arguments.length >= 2 ? groupMapUserKey(user) : currentUserKey;
    currentStyle = normalized;
    if (key) {
      currentUserKey = key;
      pendingAnonymousStyle = null;
      const saved = saveOfficeStyle(key, normalized, resolveStorage());
      unsavedExplicitStyle = saved ? null : { userKey: key, style: normalized };
    } else {
      currentUserKey = "";
      pendingAnonymousStyle = normalized;
      unsavedExplicitStyle = null;
    }
    return currentStyle;
  }

  /** @param {unknown} [user] */
  function syncGroup(user) {
    if (arguments.length >= 1) syncUser(user);
    if (currentUserKey) {
      if (unsavedExplicitStyle && unsavedExplicitStyle.userKey === currentUserKey) {
        currentStyle = unsavedExplicitStyle.style;
      } else {
        currentStyle = loadOfficeStyle(currentUserKey, resolveStorage());
      }
    } else {
      currentStyle = pendingAnonymousStyle || DEFAULT_OFFICE_STYLE;
    }
    return currentStyle;
  }

  return {
    getStyle: () => currentStyle,
    getUserKey: () => currentUserKey,
    selectStyle,
    syncUser,
    syncGroup,
  };
}
