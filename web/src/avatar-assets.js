// Browser-safe, Node-safe on-demand loader & bounded LRU cache for 2D Illustrated Manga Avatars.
// Bundles `MANGA_AVATAR_MANIFEST` inline (zero manifest HTTP RTT) and decodes
// `<role>_portrait.webp` + `_mask` and 4×2 `<role>_anim.webp` + `_mask` STRICTLY ON DEMAND
// when a specific role is requested/rendered, applying 3-stop cel-ramp mask recoloring once per
// `(role, hex)` and caching the resulting offscreen `<canvas>` / WebP data URLs.
//
// In Node (e.g. `npx.cmd tsx --test`), `Image` is undefined so `initMangaAvatarAssets`
// cleanly no-ops and all asset getters return `null` / `""` / `false`.

import { hexToRgb, normalizeAvatarHex, recolorCanvasWithMask } from "./avatar-recolor.js";
import { MANGA_AVATAR_MANIFEST } from "./manga-avatar-manifest.js";

const ASSET_BASE_PREFIX = "/avatars/manga/";

const MAX_TRANSPARENT_PORTRAIT_CACHE = 64;
const MAX_PORTRAIT_CANVAS_CACHE = 128;
const MAX_PORTRAIT_URL_CACHE = 128;
const MAX_ANIM_CANVAS_CACHE = 24;

let started = false;
let manifestData = MANGA_AVATAR_MANIFEST;
let manifestSettled = true;
let notifyScheduled = false;

const listeners = new Set();
const roleRecords = new Map(); // role -> record
const priorityAnimRoles = new Set();

// Bounded LRU caches
const transparentPortraitCache = new Map(); // `${role}|${hex}` -> HTMLCanvasElement
const portraitCanvasCache = new Map();      // `${role}|${hex}|${theme}` -> HTMLCanvasElement
const portraitUrlCache = new Map();         // `${role}|${hex}|${theme}` -> string (data URL)
const animCanvasCache = new Map();          // `${role}|${hex}` -> HTMLCanvasElement

const stats = {
  total: 0,
  loaded: 0,
  failed: 0,
  ready: true,
};

function canLoadInBrowser() {
  return typeof Image !== "undefined";
}

function nowMsSafe() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function sanitizeRoleId(role) {
  if (typeof role !== "string") return "";
  const trimmed = role.trim();
  return /^[a-z0-9_-]+$/i.test(trimmed) ? trimmed : "";
}

function extractSrc(entry) {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object" && typeof entry.src === "string") return entry.src;
  return "";
}

function getOrCreateRoleRecord(roleId, entry = null, defaults = null) {
  const safeRole = sanitizeRoleId(roleId);
  if (!safeRole) return null;
  const cols = Number.isFinite(defaults?.cols) && defaults.cols > 0 ? defaults.cols : 4;
  const rows = Number.isFinite(defaults?.rows) && defaults.rows > 0 ? defaults.rows : 2;
  const cellSize = Number.isFinite(defaults?.cellSize) && defaults.cellSize > 0 ? defaults.cellSize : 192;

  const existing = roleRecords.get(safeRole);
  if (existing) {
    if (entry && typeof entry === "object") {
      if (Number.isFinite(entry.animCols) && entry.animCols > 0) existing.cols = entry.animCols;
      else if (defaults?.cols) existing.cols = cols;
      if (Number.isFinite(entry.animRows) && entry.animRows > 0) existing.rows = entry.animRows;
      else if (defaults?.rows) existing.rows = rows;
      if (Number.isFinite(entry.cellSize) && entry.cellSize > 0) existing.cellSize = entry.cellSize;
      else if (defaults?.cellSize) existing.cellSize = cellSize;

      if (!existing.portraitStarted) {
        existing.portraitSrc = extractSrc(entry.portrait) || existing.portraitSrc;
        existing.portraitMaskSrc = extractSrc(entry.portraitMask) || existing.portraitMaskSrc;
      }
      if (!existing.animStarted) {
        existing.animSrc = extractSrc(entry.anim) || existing.animSrc;
        existing.animMaskSrc = extractSrc(entry.animMask) || existing.animMaskSrc;
      }
      existing.inManifest = true;
    }
    return existing;
  }

  const record = {
    role: safeRole,
    inManifest: Boolean(entry && typeof entry === "object"),
    portraitSrc: (entry && extractSrc(entry.portrait)) || `${ASSET_BASE_PREFIX}${safeRole}_portrait.webp`,
    portraitMaskSrc: (entry && extractSrc(entry.portraitMask)) || `${ASSET_BASE_PREFIX}${safeRole}_portrait_mask.webp`,
    animSrc: (entry && extractSrc(entry.anim)) || `${ASSET_BASE_PREFIX}${safeRole}_anim.webp`,
    animMaskSrc: (entry && extractSrc(entry.animMask)) || `${ASSET_BASE_PREFIX}${safeRole}_anim_mask.webp`,
    cols: Number.isFinite(entry?.animCols) && entry.animCols > 0 ? entry.animCols : cols,
    rows: Number.isFinite(entry?.animRows) && entry.animRows > 0 ? entry.animRows : rows,
    cellSize: Number.isFinite(entry?.cellSize) && entry.cellSize > 0 ? entry.cellSize : cellSize,
    portraitStarted: false,
    portraitRequestedAt: 0,
    portraitDone: false,
    portraitFailed: false,
    portraitImg: null,
    portraitMaskDone: false,
    portraitMaskFailed: false,
    portraitMaskImg: null,
    animStarted: false,
    animRequestedAt: 0,
    animDone: false,
    animFailed: false,
    animImg: null,
    animMaskDone: false,
    animMaskFailed: false,
    animMaskImg: null,
  };
  roleRecords.set(safeRole, record);
  return record;
}

function seedRoleRecordsFromManifest(data) {
  if (!data || typeof data !== "object") return;
  const cols = Number.isFinite(data.animCols) && data.animCols > 0 ? data.animCols : 4;
  const rows = Number.isFinite(data.animRows) && data.animRows > 0 ? data.animRows : 2;
  const cellSize = Number.isFinite(data.cellSize) && data.cellSize > 0 ? data.cellSize : 192;
  const rolesObj = data.roles && typeof data.roles === "object" ? data.roles : {};

  for (const [roleId, entry] of Object.entries(rolesObj)) {
    if (!entry || typeof entry !== "object") continue;
    getOrCreateRoleRecord(roleId, entry, { cols, rows, cellSize });
  }
}

// Register all manifest role metadata synchronously at import time (ZERO image fetches).
seedRoleRecordsFromManifest(manifestData);

function lruGet(map, key) {
  const val = map.get(key);
  if (val === undefined) return undefined;
  map.delete(key);
  map.set(key, val);
  return val;
}

function lruSet(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  while (map.size >= maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
  map.set(key, value);
  return value;
}

function resolveAssetUrl(src) {
  if (typeof src !== "string" || !src) return "";
  const trimmed = src.trim();
  if (!trimmed) return "";
  let url = trimmed;
  if (
    !trimmed.startsWith("/") &&
    !trimmed.startsWith("http://") &&
    !trimmed.startsWith("https://") &&
    !trimmed.startsWith("data:") &&
    !trimmed.startsWith("blob:")
  ) {
    url = ASSET_BASE_PREFIX + trimmed.replace(/^\.\//, "");
  }
  const ver = manifestData?.assetVersion;
  if (ver && !url.startsWith("data:") && !url.startsWith("blob:") && !url.includes("?")) {
    url = `${url}?v=${encodeURIComponent(String(ver))}`;
  }
  return url;
}

function updateReadyFlag() {
  stats.ready = manifestSettled && (stats.total === 0 || stats.loaded + stats.failed >= stats.total);
}

function notifyListeners() {
  if (listeners.size === 0 || notifyScheduled) return;
  notifyScheduled = true;
  Promise.resolve().then(() => {
    notifyScheduled = false;
    for (const cb of listeners) {
      try {
        cb();
      } catch {
        // Never allow a consumer listener error to break asset decoding.
      }
    }
  });
}

function loadImage(src, onSettled, priority = "low") {
  if (!canLoadInBrowser()) return;
  const url = resolveAssetUrl(src);
  if (!url) {
    stats.total++;
    stats.failed++;
    updateReadyFlag();
    onSettled(null, true);
    return;
  }

  stats.total++;
  updateReadyFlag();
  const img = new Image();
  img.decoding = "async";
  if (priority) {
    try {
      if ("fetchPriority" in img) img.fetchPriority = priority;
    } catch {
      // Ignore environments where fetchPriority is read-only or unsupported.
    }
  }

  let settled = false;
  const finish = (ok) => {
    if (settled) return;
    settled = true;
    if (ok && img.naturalWidth > 0 && img.naturalHeight > 0) {
      stats.loaded++;
      onSettled(img, false);
    } else {
      stats.failed++;
      onSettled(null, true);
    }
    updateReadyFlag();
    notifyListeners();
  };

  img.onload = () => {
    if (typeof img.decode === "function") {
      img.decode().then(() => finish(true), () => finish(true));
    } else {
      finish(true);
    }
  };
  img.onerror = () => finish(false);
  img.src = url;
}

function startPortraitLoad(record, priority = "high") {
  if (!canLoadInBrowser() || !record || record.portraitStarted) return;
  record.portraitStarted = true;
  record.portraitRequestedAt = nowMsSafe();

  if (record.portraitSrc) {
    loadImage(record.portraitSrc, (img, failed) => {
      record.portraitImg = img;
      record.portraitDone = true;
      record.portraitFailed = failed;
    }, priority);
  } else {
    record.portraitDone = true;
    record.portraitFailed = true;
  }

  if (record.portraitMaskSrc) {
    loadImage(record.portraitMaskSrc, (img, failed) => {
      record.portraitMaskImg = img;
      record.portraitMaskDone = true;
      record.portraitMaskFailed = failed;
    }, priority);
  } else {
    record.portraitMaskDone = true;
  }
}

function startAnimLoad(record, priority = "high") {
  if (!canLoadInBrowser() || !record || record.animStarted) return;
  record.animStarted = true;
  record.animRequestedAt = nowMsSafe();

  if (record.animSrc) {
    loadImage(record.animSrc, (img, failed) => {
      record.animImg = img;
      record.animDone = true;
      record.animFailed = failed;
    }, priority);
  } else {
    record.animDone = true;
    record.animFailed = true;
  }

  if (record.animMaskSrc) {
    loadImage(record.animMaskSrc, (img, failed) => {
      record.animMaskImg = img;
      record.animMaskDone = true;
      record.animMaskFailed = failed;
    }, priority);
  } else {
    record.animMaskDone = true;
  }
}

/**
 * Idempotent asset subscriber for 2D illustrated manga avatars.
 * Uses the inline-bundled `MANGA_AVATAR_MANIFEST` (zero `manifest.json` HTTP RTT) and does NOT
 * eagerly preload all 20 roles or `*_anim` sheets — portraits & anims load strictly on demand.
 * Safe no-op in Node environments where `Image` is unavailable.
 * Returns an unsubscribe callback to detach `onLoaded`.
 */
export function initMangaAvatarAssets(onLoaded) {
  const hasCb = typeof onLoaded === "function";
  if (hasCb) {
    listeners.add(onLoaded);
    if (manifestSettled || stats.loaded > 0) {
      Promise.resolve().then(() => {
        if (listeners.has(onLoaded)) {
          try {
            onLoaded();
          } catch {
            // ignore listener errors
          }
        }
      });
    }
  }

  const unsubscribe = () => {
    if (hasCb) listeners.delete(onLoaded);
  };

  if (!canLoadInBrowser() || started) {
    return unsubscribe;
  }

  started = true;
  seedRoleRecordsFromManifest(manifestData);
  updateReadyFlag();
  return unsubscribe;
}

/** Request prioritized on-demand decoding of a single role's portrait (and optionally 4×2 anim sheet). */
export function preloadMangaRole(role, includeAnim = false) {
  if (!canLoadInBrowser()) return;
  const safeRole = sanitizeRoleId(role);
  if (!safeRole) return;
  if (!started) initMangaAvatarAssets();
  const rec = roleRecords.get(safeRole);
  if (!rec) return;
  startPortraitLoad(rec, "high");
  if (includeAnim) {
    priorityAnimRoles.add(safeRole);
    startAnimLoad(rec, "high");
  }
}

/**
 * Inspect whether a role's illustrated manga portrait is ready, actively decoding in-flight
 * (within `graceMs`), failed, or timed out. Safe in Node (always reports `loading: false`).
 */
export function getMangaAvatarLoadState(role, graceMs = 1500) {
  if (!canLoadInBrowser()) {
    return { ready: false, loading: false, failed: false, timedOut: false, remainingMs: 0 };
  }
  const safeRole = sanitizeRoleId(role);
  if (!safeRole) {
    return { ready: false, loading: false, failed: true, timedOut: false, remainingMs: 0 };
  }
  const rec = roleRecords.get(safeRole);
  if (rec && rec.portraitImg && rec.portraitMaskDone) {
    return { ready: true, loading: false, failed: false, timedOut: false, remainingMs: 0 };
  }
  if (rec && rec.portraitDone && (rec.portraitFailed || !rec.portraitImg)) {
    return { ready: false, loading: false, failed: true, timedOut: false, remainingMs: 0 };
  }
  if (!rec || !rec.portraitStarted) {
    if (manifestSettled && !rec) {
      return { ready: false, loading: false, failed: true, timedOut: false, remainingMs: 0 };
    }
    return { ready: false, loading: false, failed: false, timedOut: false, remainingMs: 0 };
  }
  const limit = Number.isFinite(graceMs) && graceMs > 0 ? graceMs : 1500;
  const elapsed = Math.max(0, nowMsSafe() - (rec.portraitRequestedAt || 0));
  const remainingMs = Math.max(0, limit - elapsed);
  const timedOut = remainingMs <= 0;
  return {
    ready: false,
    loading: !timedOut,
    failed: false,
    timedOut,
    remainingMs,
  };
}

export function getMangaAvatarManifest() {
  return manifestData;
}

/** Return `{ baseImg, maskImg }` once BOTH portrait and its mask (if configured) have settled. */
export function getMangaPortraitPair(role) {
  if (typeof role !== "string" || !role) return null;
  const rec = roleRecords.get(role);
  if (!rec) return null;
  if (!rec.portraitStarted && canLoadInBrowser()) {
    if (!started) initMangaAvatarAssets();
    startPortraitLoad(rec, "high");
  }
  if (!rec.portraitImg || !rec.portraitMaskDone) return null;
  return {
    baseImg: rec.portraitImg,
    maskImg: rec.portraitMaskImg,
  };
}

/** Return `{ baseImg, maskImg, cols, rows, cellSize }` once BOTH anim sheet and its mask have settled. */
export function getMangaAnimPair(role) {
  if (typeof role !== "string" || !role) return null;
  const rec = roleRecords.get(role);
  if (!rec) return null;
  if (!rec.animStarted && canLoadInBrowser()) {
    if (!started) initMangaAvatarAssets();
    priorityAnimRoles.add(role);
    startAnimLoad(rec, "high");
  }
  if (!rec.animImg || !rec.animMaskDone) return null;
  return {
    baseImg: rec.animImg,
    maskImg: rec.animMaskImg,
    cols: rec.cols || 4,
    rows: rec.rows || 2,
    cellSize: rec.cellSize || 192,
  };
}

export function hasMangaAvatarReady(role) {
  if (typeof role !== "string" || !role) return false;
  const rec = roleRecords.get(role);
  return Boolean(rec && rec.portraitImg && rec.portraitMaskDone);
}

export function hasMangaAnimReady(role) {
  if (typeof role !== "string" || !role) return false;
  const rec = roleRecords.get(role);
  return Boolean(rec && rec.animImg && rec.animMaskDone);
}

function shadeRgbToCss(rgb, amount) {
  const t = amount < 0 ? 0 : 255;
  const k = Math.abs(amount);
  const r = Math.round(rgb[0] + (t - rgb[0]) * k);
  const g = Math.round(rgb[1] + (t - rgb[1]) * k);
  const b = Math.round(rgb[2] + (t - rgb[2]) * k);
  return `rgb(${r}, ${g}, ${b})`;
}

function mixRgbToCss(rgbA, weightA, rgbB, alpha = 1) {
  const wb = 1 - weightA;
  const r = Math.round(rgbA[0] * weightA + rgbB[0] * wb);
  const g = Math.round(rgbA[1] * weightA + rgbB[1] * wb);
  const b = Math.round(rgbA[2] * weightA + rgbB[2] * wb);
  return alpha < 1 ? `rgba(${r}, ${g}, ${b}, ${alpha})` : `rgb(${r}, ${g}, ${b})`;
}

/** Return the exact CSS backdrop color matching `drawMangaAvatarBackdrop` for zero-pop loading placeholders. */
export function getMangaAvatarBackdropCss(hex = "#3878fb", theme = "light") {
  const color = normalizeAvatarHex(hex);
  const rgb = hexToRgb(color);
  return theme === "ink-dark"
    ? mixRgbToCss(rgb, 0.24, [26, 33, 56])
    : shadeRgbToCss(rgb, 0.87);
}

/**
 * Shared theme-adaptive manga avatar studio backdrop + soft shoulder rim halo.
 * Used by BOTH static portraits (`getTintedMangaPortraitCanvas`) and live animated
 * canvases (`drawMangaAvatarCanvas`) so static -> animated transitions have zero pop!
 */
export function drawMangaAvatarBackdrop(ctx, size, hex = "#3878fb", theme = "light") {
  const color = normalizeAvatarHex(hex);
  const rgb = hexToRgb(color);
  const isDark = theme === "ink-dark";

  if (isDark) {
    // Deep harmonious slate-tinted backdrop matching ink-dark surfaces.
    ctx.fillStyle = mixRgbToCss(rgb, 0.24, [26, 33, 56]);
    ctx.fillRect(0, 0, size, size);

    // Subtle luminous shoulder rim halo so dark hair & #2d2226 ink outlines pop crisply on dark themes.
    const halo = ctx.createRadialGradient(
      size * 0.5,
      size * 0.58,
      size * 0.08,
      size * 0.5,
      size * 0.58,
      size * 0.52,
    );
    halo.addColorStop(0, mixRgbToCss(rgb, 0.45, [255, 249, 238], 0.34));
    halo.addColorStop(0.58, mixRgbToCss(rgb, 0.55, [255, 249, 238], 0.12));
    halo.addColorStop(1, "rgba(26, 33, 56, 0)");
    ctx.fillStyle = halo;
    ctx.fillRect(0, 0, size, size);
  } else {
    // Soft pastel studio tint matching Vega's light avatar palette.
    ctx.fillStyle = shadeRgbToCss(rgb, 0.87);
    ctx.fillRect(0, 0, size, size);

    // Gentle NW warm studio glow for manga editorial warmth.
    const glow = ctx.createRadialGradient(
      size * 0.28,
      size * 0.22,
      size * 0.04,
      size * 0.34,
      size * 0.30,
      size * 0.78,
    );
    glow.addColorStop(0, "rgba(255, 250, 240, 0.62)");
    glow.addColorStop(0.55, "rgba(255, 249, 238, 0.14)");
    glow.addColorStop(1, "rgba(45, 34, 38, 0.04)");
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, size, size);
  }
}

/**
 * Return a cached transparent recolored portrait `<canvas>` (no backdrop) for a role+hex.
 * Useful as a seamless intermediate before drawing backdrops or animating while anim sheet loads.
 */
export function getTransparentTintedPortraitCanvas(role, hex = "#3878fb") {
  const pair = getMangaPortraitPair(role);
  if (!pair || typeof document === "undefined") return null;
  const color = normalizeAvatarHex(hex);
  const key = `${role}|${color}`;
  const cached = lruGet(transparentPortraitCache, key);
  if (cached) return cached;

  const canvas = recolorCanvasWithMask(pair.baseImg, pair.maskImg, color);
  if (!canvas) return null;
  return lruSet(transparentPortraitCache, key, canvas, MAX_TRANSPARENT_PORTRAIT_CACHE);
}

/**
 * Return a cached 256×256 tinted manga portrait `<canvas>` (bounded LRU 128)
 * with theme-adaptive backdrop (`light` pastel / `ink-dark` deep tint + shoulder rim halo)
 * and crisp recolored manga bust composited on top.
 */
export function getTintedMangaPortraitCanvas(role, hex = "#3878fb", theme = "light") {
  const bust = getTransparentTintedPortraitCanvas(role, hex);
  if (!bust || typeof document === "undefined") return null;

  const color = normalizeAvatarHex(hex);
  const normalizedTheme = theme === "ink-dark" ? "ink-dark" : "light";
  const key = `${role}|${color}|${normalizedTheme}`;
  const cached = lruGet(portraitCanvasCache, key);
  if (cached) return cached;

  const size = Number.isFinite(manifestData?.portraitSize) && manifestData.portraitSize > 0
    ? manifestData.portraitSize
    : (bust.width || 256);

  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  drawMangaAvatarBackdrop(ctx, size, color, normalizedTheme);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bust, 0, 0, size, size);

  return lruSet(portraitCanvasCache, key, canvas, MAX_PORTRAIT_CANVAS_CACHE);
}

/**
 * Return a cached WebP/PNG data URL (bounded LRU 128) for `<img>` and inline SVG `<image>`.
 * Returns `""` when assets aren't loaded yet or in headless Node environments.
 */
export function getTintedMangaPortraitUrl(role, hex = "#3878fb", theme = "light") {
  const color = normalizeAvatarHex(hex);
  const normalizedTheme = theme === "ink-dark" ? "ink-dark" : "light";
  const key = `${role}|${color}|${normalizedTheme}`;
  const cached = lruGet(portraitUrlCache, key);
  if (cached) return cached;

  const canvas = getTintedMangaPortraitCanvas(role, color, normalizedTheme);
  if (!canvas || typeof canvas.toDataURL !== "function") return "";

  let url = "";
  try {
    url = canvas.toDataURL("image/webp", 0.92);
  } catch {
    try {
      url = canvas.toDataURL("image/png");
    } catch {
      return "";
    }
  }
  if (!url || !url.startsWith("data:image/")) return "";
  return lruSet(portraitUrlCache, key, url, MAX_PORTRAIT_URL_CACHE);
}

/**
 * Return a cached transparent 768×384 recolored 4×2 sprite-sheet `<canvas>` (bounded LRU 24),
 * ready for 0ms/frame 60fps `ctx.drawImage`!
 */
export function getTintedMangaAnimCanvas(role, hex = "#3878fb") {
  const pair = getMangaAnimPair(role);
  if (!pair || typeof document === "undefined") return null;

  const color = normalizeAvatarHex(hex);
  const key = `${role}|${color}`;
  const cached = lruGet(animCanvasCache, key);
  if (cached) return cached;

  const canvas = recolorCanvasWithMask(pair.baseImg, pair.maskImg, color);
  if (!canvas) return null;
  return lruSet(animCanvasCache, key, canvas, MAX_ANIM_CANVAS_CACHE);
}

export function clearMangaAvatarCaches() {
  transparentPortraitCache.clear();
  portraitCanvasCache.clear();
  portraitUrlCache.clear();
  animCanvasCache.clear();
}

export function getMangaAvatarAssetStats() {
  return {
    total: stats.total,
    loaded: stats.loaded,
    failed: stats.failed,
    ready: stats.ready,
    portraitCanvasCacheSize: portraitCanvasCache.size,
    portraitUrlCacheSize: portraitUrlCache.size,
    animCanvasCacheSize: animCanvasCache.size,
  };
}

/** Internal test helper to reset module-level loader state cleanly between unit tests. */
export function _resetMangaAvatarAssetsForTests() {
  started = false;
  manifestData = MANGA_AVATAR_MANIFEST;
  manifestSettled = true;
  notifyScheduled = false;
  listeners.clear();
  roleRecords.clear();
  priorityAnimRoles.clear();
  clearMangaAvatarCaches();
  stats.total = 0;
  stats.loaded = 0;
  stats.failed = 0;
  stats.ready = true;
  seedRoleRecordsFromManifest(manifestData);
}
