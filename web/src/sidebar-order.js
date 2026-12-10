// Per-user custom drag-to-reorder persistence for the left sidebar lists
// ("热心市民" employees and "群聊" groups).
// Stored in localStorage keyed by user identity so each logged-in user keeps
// their custom order across SSE refreshes and page reloads without leaking across accounts.

import { groupMapUserKey } from "./group-map-pref.js";

export const SIDEBAR_ORDER_PREFIX = "vega:sidebar-order:v1:";

/**
 * @typedef {{ getItem(key: string): string | null; setItem(key: string, value: string): void }} StorageLike
 * @typedef {{ employees: string[]; groups: string[] }} SidebarOrder
 */

/** @returns {StorageLike | null} */
function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** @returns {SidebarOrder} */
export function emptySidebarOrder() {
  return { employees: [], groups: [] };
}

/**
 * Normalize an arbitrary value into a deduplicated list of non-empty string IDs.
 * @param {unknown} list
 * @returns {string[]}
 */
export function normalizeIdList(list) {
  if (!Array.isArray(list)) return [];
  /** @type {string[]} */
  const result = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== "string") continue;
    if (!item || !item.trim() || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
  }
  return result;
}

/**
 * Normalize a parsed or partial sidebar order payload into `{ employees, groups }`.
 * @param {unknown} raw
 * @returns {SidebarOrder}
 */
export function normalizeSidebarOrder(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return emptySidebarOrder();
  }
  const obj = /** @type {Record<string, unknown>} */ (raw);
  return {
    employees: normalizeIdList(obj.employees),
    groups: normalizeIdList(obj.groups),
  };
}

/**
 * Extract the per-user storage identity string, or "" when unavailable.
 * @param {unknown} user
 * @returns {string}
 */
export function sidebarOrderUserKey(user) {
  return groupMapUserKey(user);
}

/**
 * Build the scoped localStorage key for a given user, or "" when user identity is unknown.
 * @param {unknown} user
 * @returns {string}
 */
export function sidebarOrderKey(user) {
  const userKey = sidebarOrderUserKey(user);
  return userKey ? `${SIDEBAR_ORDER_PREFIX}${userKey}` : "";
}

/**
 * Load the user's saved sidebar order safely, returning empty lists on missing or corrupt data.
 * @param {unknown} user
 * @param {{ getItem(key: string): string | null } | null} [storage]
 * @returns {SidebarOrder}
 */
export function loadSidebarOrder(user, storage = defaultStorage()) {
  const key = sidebarOrderKey(user);
  if (!key || typeof storage?.getItem !== "function") return emptySidebarOrder();
  try {
    const raw = storage.getItem(key);
    if (!raw) return emptySidebarOrder();
    return normalizeSidebarOrder(JSON.parse(raw));
  } catch {
    return emptySidebarOrder();
  }
}

/**
 * Persist the user's sidebar order `{ employees, groups }` to storage. Returns true when saved.
 * @param {unknown} user
 * @param {unknown} order
 * @param {{ setItem(key: string, value: string): void } | null} [storage]
 * @returns {boolean}
 */
export function saveSidebarOrder(user, order, storage = defaultStorage()) {
  const key = sidebarOrderKey(user);
  if (!key || typeof storage?.setItem !== "function") return false;
  const clean = normalizeSidebarOrder(order);
  try {
    storage.setItem(key, JSON.stringify(clean));
    return true;
  } catch {
    return false;
  }
}

/**
 * Apply a user's saved ID order to incoming sidebar items without mutating the source array.
 * - Items matching `savedIds` appear first in the exact saved order.
 * - Any new items not yet in `savedIds` are appended in their incoming order.
 * - Deleted IDs present in `savedIds` are ignored cleanly.
 * @template T
 * @param {readonly T[] | null | undefined} items
 * @param {unknown} savedIds
 * @param {(item: T) => unknown} [getId]
 * @returns {T[]}
 */
export function applySidebarOrder(items, savedIds, getId = (x) => /** @type {any} */ (x)?.id) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const ids = normalizeIdList(savedIds);
  if (ids.length === 0) return [...items];

  const savedSet = new Set(ids);
  /** @type {Map<string, T[]>} */
  const buckets = new Map();
  /** @type {T[]} */
  const remainder = [];

  for (const item of items) {
    const id = typeof getId === "function" ? getId(item) : /** @type {any} */ (item)?.id;
    if (typeof id === "string" && id.length > 0 && savedSet.has(id)) {
      let bucket = buckets.get(id);
      if (!bucket) {
        bucket = [];
        buckets.set(id, bucket);
      }
      bucket.push(item);
    } else {
      remainder.push(item);
    }
  }

  /** @type {T[]} */
  const ordered = [];
  for (const id of ids) {
    const bucket = buckets.get(id);
    if (bucket) ordered.push(...bucket);
  }
  for (const item of remainder) ordered.push(item);
  return ordered;
}

/**
 * Move `draggedId` before or after `targetId` within `visibleIds`, returning a new deduplicated array.
 * Returns a deduplicated copy of `visibleIds` unchanged if inputs are invalid or no move occurs.
 * @param {unknown} visibleIds
 * @param {unknown} draggedId
 * @param {unknown} targetId
 * @param {"before" | "after"} [position]
 * @returns {string[]}
 */
export function reorderSidebarIds(visibleIds, draggedId, targetId, position = "before") {
  const base = normalizeIdList(visibleIds);
  if (position !== "before" && position !== "after") return base;
  if (typeof draggedId !== "string" || typeof targetId !== "string") return base;
  if (!draggedId || !targetId || draggedId === targetId) return base;
  if (!base.includes(draggedId) || !base.includes(targetId)) return base;

  const next = base.filter((id) => id !== draggedId);
  const targetIndex = next.indexOf(targetId);
  const insertIndex = position === "after" ? targetIndex + 1 : targetIndex;
  next.splice(insertIndex, 0, draggedId);
  return next;
}

/**
 * Determine whether a pointer Y coordinate falls in the upper ("before") or lower ("after")
 * half of a target row's bounding rectangle.
 * @param {number} clientY
 * @param {{ top: number; height: number } | null | undefined} rect
 * @returns {"before" | "after"}
 */
export function resolveDropPosition(clientY, rect) {
  if (!rect || typeof rect.top !== "number" || typeof rect.height !== "number" || rect.height <= 0) {
    return "after";
  }
  return clientY < rect.top + rect.height / 2 ? "before" : "after";
}
