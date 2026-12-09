// Per-user preference for the group work panel view ("territory" | "star" | "list").
// Stored in localStorage keyed by user identity so each logged-in user resumes
// their last selected view across reloads and group switches without leaking across accounts.

export const DEFAULT_GROUP_MAP_MODE = "territory";
export const GROUP_MAP_MODES = Object.freeze(["territory", "star", "list"]);
export const GROUP_MAP_PREF_PREFIX = "vega:group-map-mode:";

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Validate a map mode value, returning `fallback` (default "territory") when invalid.
 * @param {unknown} mode
 * @param {string | null} [fallback]
 */
export function normalizeGroupMapMode(mode, fallback = DEFAULT_GROUP_MAP_MODE) {
  return mode === "territory" || mode === "star" || mode === "list" ? mode : fallback;
}

/**
 * Extract a stable per-user storage identifier from a user object or raw user ID.
 * Returns "" when no usable user identity is available yet.
 * @param {unknown} user
 */
export function groupMapUserKey(user) {
  if (user == null) return "";
  if (typeof user === "string") return user.trim();
  if (typeof user === "number") return Number.isFinite(user) ? String(user) : "";
  if (typeof user === "object" && !Array.isArray(user)) {
    const obj = /** @type {Record<string, unknown>} */ (user);
    const id = obj.id ?? obj.userId;
    if (typeof id === "string" && id.trim()) return id.trim();
    if (typeof id === "number" && Number.isFinite(id)) return String(id);
    if (typeof obj.username === "string" && obj.username.trim()) {
      return `username:${obj.username.trim()}`;
    }
  }
  return "";
}

/**
 * Build the localStorage key for a given user, or "" when user identity is unknown.
 * @param {unknown} user
 */
export function groupMapPrefKey(user) {
  const userKey = groupMapUserKey(user);
  return userKey ? `${GROUP_MAP_PREF_PREFIX}${userKey}` : "";
}

/**
 * Load the user's preferred group work panel mode from storage, falling back safely to "territory".
 * @param {unknown} user
 * @param {{ getItem(key: string): string | null } | null} [storage]
 * @returns {"territory" | "star" | "list"}
 */
export function loadGroupMapMode(user, storage = defaultStorage()) {
  const key = groupMapPrefKey(user);
  if (!key || typeof storage?.getItem !== "function") return DEFAULT_GROUP_MAP_MODE;
  try {
    return /** @type {"territory" | "star" | "list"} */ (
      normalizeGroupMapMode(storage.getItem(key), DEFAULT_GROUP_MAP_MODE)
    );
  } catch {
    return DEFAULT_GROUP_MAP_MODE;
  }
}

/**
 * Persist the user's preferred group map mode to storage. Returns true when saved.
 * @param {unknown} user
 * @param {unknown} mode
 * @param {{ setItem(key: string, value: string): void } | null} [storage]
 */
export function saveGroupMapMode(user, mode, storage = defaultStorage()) {
  const normalized = normalizeGroupMapMode(mode, null);
  if (!normalized) return false;
  const key = groupMapPrefKey(user);
  if (!key || typeof storage?.setItem !== "function") return false;
  try {
    storage.setItem(key, normalized);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stateful preference controller for a mounted GroupChat instance.
 * - Initializes synchronously from storage when the user identity is already available.
 * - Saves explicit selections under the active user's key.
 * - Reconciles asynchronous user loading without clobbering an explicit click already made on the page.
 * - Switches cleanly when the logged-in user changes without leaking preferences between users.
 * - Preserves the active user's preferred map mode when switching between groups.
 * @param {unknown} [initialUser]
 * @param {{ storage?: { getItem(key: string): string | null; setItem(key: string, value: string): void } | null; getStorage?: () => { getItem(key: string): string | null; setItem(key: string, value: string): void } | null }} [options]
 */
export function createGroupMapModeController(initialUser = null, options = {}) {
  const resolveStorage = () => {
    if (typeof options.getStorage === "function") return options.getStorage();
    if ("storage" in options) return options.storage ?? null;
    return defaultStorage();
  };

  let currentUserKey = groupMapUserKey(initialUser);
  /** @type {"territory" | "star" | "list"} */
  let currentMode = currentUserKey
    ? loadGroupMapMode(currentUserKey, resolveStorage())
    : DEFAULT_GROUP_MAP_MODE;
  /** @type {"territory" | "star" | "list" | null} */
  let pendingAnonymousMode = null;
  /** @type {{ userKey: string; mode: "territory" | "star" | "list" } | null} */
  let unsavedExplicitMode = null;

  /**
   * Reconcile when the logged-in user changes or resolves asynchronously.
   * @param {unknown} user
   */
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
        const saved = saveGroupMapMode(nextKey, chosen, resolveStorage());
        unsavedExplicitMode = saved ? null : { userKey: nextKey, mode: chosen };
        return currentMode;
      }
      unsavedExplicitMode = null;
      currentMode = loadGroupMapMode(nextKey, resolveStorage());
      return currentMode;
    }

    pendingAnonymousMode = null;
    unsavedExplicitMode = null;
    currentMode = nextKey
      ? loadGroupMapMode(nextKey, resolveStorage())
      : DEFAULT_GROUP_MAP_MODE;
    return currentMode;
  }

  /**
   * Record an explicit work panel mode selection ("territory" | "star" | "list") by the user.
   * @param {unknown} mode
   * @param {unknown} [user]
   */
  function selectMode(mode, user) {
    const normalized = /** @type {"territory" | "star" | "list" | null} */ (
      normalizeGroupMapMode(mode, null)
    );
    if (!normalized) return currentMode;

    const key = arguments.length >= 2 ? groupMapUserKey(user) : currentUserKey;
    currentMode = normalized;

    if (key) {
      currentUserKey = key;
      pendingAnonymousMode = null;
      const saved = saveGroupMapMode(key, normalized, resolveStorage());
      unsavedExplicitMode = saved ? null : { userKey: key, mode: normalized };
    } else {
      currentUserKey = "";
      pendingAnonymousMode = normalized;
      unsavedExplicitMode = null;
    }
    return currentMode;
  }

  /**
   * Resolve the map mode to show when entering or switching to another group.
   * @param {unknown} [user]
   */
  function syncGroup(user) {
    if (arguments.length >= 1) syncUser(user);
    if (currentUserKey) {
      if (unsavedExplicitMode && unsavedExplicitMode.userKey === currentUserKey) {
        currentMode = unsavedExplicitMode.mode;
      } else {
        currentMode = loadGroupMapMode(currentUserKey, resolveStorage());
      }
    } else {
      currentMode = pendingAnonymousMode || DEFAULT_GROUP_MAP_MODE;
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
