// Browser-safe, Node-safe asset manifest & WebP image loader for the 2.5D Manga Diorama.
// Loads `/office-25d/manifest.json` and decodes backdrops, exterior vistas, zone rugs,
// depth-sorted props, and illustrated character walk/action sprite sheets.
//
// In Node (e.g. `npx.cmd tsx --test`), `Image` is undefined so `initOffice25DAssets`
// cleanly no-ops and all getters return `null`, letting callers use lightweight fallbacks.

import { recolorCanvasWithMask } from "./avatar-recolor.js";

const DEFAULT_MANIFEST_URL = "/office-25d/manifest.json";
const ASSET_BASE_PREFIX = "/office-25d/";
const TINTED_CHARS_CACHE_MAX = 48;

let started = false;
let manifestData = null;
let manifestSettled = false;
let notifyScheduled = false;

const listeners = new Set();

const backdropsMap = new Map(); // themeId -> HTMLImageElement
const vistasMap = new Map();    // vistaId -> HTMLImageElement
const rugsMap = new Map();      // rugId -> HTMLImageElement
const propsMap = new Map();     // propId -> { img: HTMLImageElement, meta: object }
const charsMap = new Map();     // charId -> { walkImg, walkMaskImg, walkMeta, actionsImg, actionsMaskImg, actionsMeta, revision }
const tintedCharsCache = new Map(); // `${charId}|${hex}` -> { rev, sheets }

const stats = {
  total: 0,
  loaded: 0,
  failed: 0,
  ready: false,
};

function normalizeOptionalHex(hex) {
  if (typeof hex !== "string") return "";
  const trimmed = hex.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const r = trimmed[1];
    const g = trimmed[2];
    const b = trimmed[3];
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return "";
}

function invalidateTintedCharCache(charId) {
  const prefix = `${charId}|`;
  for (const key of tintedCharsCache.keys()) {
    if (key.startsWith(prefix)) tintedCharsCache.delete(key);
  }
}

function canLoadInBrowser() {
  return typeof Image !== "undefined" && typeof fetch === "function";
}

function resolveAssetUrl(src) {
  if (typeof src !== "string" || !src) return "";
  const trimmed = src.trim();
  if (!trimmed) return "";
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("blob:")
  ) {
    return trimmed;
  }
  return ASSET_BASE_PREFIX + trimmed.replace(/^\.\//, "");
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
        // Never allow a listener error to break asset decoding.
      }
    }
  });
}

function normalizeSheetMeta(raw, defaultCols, defaultRows, img) {
  const cols = Number.isFinite(raw?.cols) && raw.cols > 0 ? raw.cols : defaultCols;
  const rows = Number.isFinite(raw?.rows) && raw.rows > 0 ? raw.rows : defaultRows;
  const imgW = img && img.naturalWidth > 0 ? img.naturalWidth : 0;
  const imgH = img && img.naturalHeight > 0 ? img.naturalHeight : 0;
  const cellW = Number.isFinite(raw?.cellW) && raw.cellW > 0
    ? raw.cellW
    : (imgW > 0 ? Math.round(imgW / cols) : 160);
  const cellH = Number.isFinite(raw?.cellH) && raw.cellH > 0
    ? raw.cellH
    : (imgH > 0 ? Math.round(imgH / rows) : 192);
  const rawFootY = raw?.footY;
  const footY = Number.isFinite(rawFootY) && rawFootY > 0
    ? (rawFootY <= 1.5 ? Math.round(rawFootY * cellH) : rawFootY)
    : Math.round(cellH * 0.92);
  return {
    src: raw?.src || "",
    cols,
    rows,
    cellW,
    cellH,
    footY,
  };
}

function normalizePropMeta(raw, img) {
  const width = Number.isFinite(raw?.width) && raw.width > 0
    ? raw.width
    : (img && img.naturalWidth > 0 ? img.naturalWidth : 0);
  const height = Number.isFinite(raw?.height) && raw.height > 0
    ? raw.height
    : (img && img.naturalHeight > 0 ? img.naturalHeight : 0);
  const anchorX = Number.isFinite(raw?.anchorX) ? raw.anchorX : 0.5;
  const anchorY = Number.isFinite(raw?.anchorY) ? raw.anchorY : 0.92;
  return {
    src: raw?.src || "",
    width,
    height,
    anchorX,
    anchorY,
  };
}

function loadImage(src, onReady) {
  const url = resolveAssetUrl(src);
  if (!url) {
    stats.total++;
    stats.failed++;
    updateReadyFlag();
    return;
  }

  stats.total++;
  const img = new Image();
  img.decoding = "async";

  let settled = false;
  const markLoaded = () => {
    if (settled) return;
    settled = true;
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      stats.loaded++;
      onReady(img);
    } else {
      stats.failed++;
    }
    updateReadyFlag();
    notifyListeners();
  };

  const markFailed = () => {
    if (settled) return;
    settled = true;
    stats.failed++;
    updateReadyFlag();
    notifyListeners();
  };

  img.onload = () => {
    if (typeof img.decode === "function") {
      img.decode().then(markLoaded, markLoaded);
    } else {
      markLoaded();
    }
  };
  img.onerror = markFailed;
  img.src = url;
}

function ingestManifest(data) {
  if (!data || typeof data !== "object") {
    manifestSettled = true;
    updateReadyFlag();
    notifyListeners();
    return;
  }

  manifestData = data;
  manifestSettled = true;

  // 1. Backdrops (highest priority for instant room framing)
  if (data.backdrops && typeof data.backdrops === "object") {
    for (const [id, entry] of Object.entries(data.backdrops)) {
      const src = typeof entry === "string" ? entry : entry?.src;
      loadImage(src, (img) => {
        backdropsMap.set(id, img);
      });
    }
  }

  // 2. Exterior window vistas
  if (data.vistas && typeof data.vistas === "object") {
    for (const [id, entry] of Object.entries(data.vistas)) {
      const src = typeof entry === "string" ? entry : entry?.src;
      loadImage(src, (img) => {
        vistasMap.set(id, img);
      });
    }
  }

  // 3. Zone floor rugs
  if (data.rugs && typeof data.rugs === "object") {
    for (const [id, entry] of Object.entries(data.rugs)) {
      const src = typeof entry === "string" ? entry : entry?.src;
      loadImage(src, (img) => {
        rugsMap.set(id, img);
      });
    }
  }

  // 4. Layered furniture & props
  if (data.props && typeof data.props === "object") {
    for (const [id, entry] of Object.entries(data.props)) {
      const metaObj = typeof entry === "string" ? { src: entry } : entry;
      loadImage(metaObj?.src, (img) => {
        propsMap.set(id, {
          img,
          meta: normalizePropMeta(metaObj, img),
        });
      });
    }
  }

  // 5. Illustrated character walk + multi-action sprite sheets (plus optional garment recolor masks)
  if (data.characters && typeof data.characters === "object") {
    for (const [charId, entry] of Object.entries(data.characters)) {
      if (!entry || typeof entry !== "object") continue;
      let record = charsMap.get(charId);
      if (!record) {
        record = {
          walkImg: null,
          walkMaskImg: null,
          walkMeta: entry.walk ? normalizeSheetMeta(entry.walk, 4, 3, null) : null,
          actionsImg: null,
          actionsMaskImg: null,
          actionsMeta: entry.actions ? normalizeSheetMeta(entry.actions, 4, 2, null) : null,
          revision: 0,
        };
        charsMap.set(charId, record);
      }

      if (entry.walk) {
        const walkRaw = typeof entry.walk === "string" ? { src: entry.walk } : entry.walk;
        loadImage(walkRaw?.src, (img) => {
          record.walkImg = img;
          record.walkMeta = normalizeSheetMeta(walkRaw, 4, 3, img);
          record.revision++;
          invalidateTintedCharCache(charId);
        });
      }

      const walkMaskSrc = typeof entry.walkMask === "string"
        ? entry.walkMask
        : (entry.walkMask?.src || entry.walk?.mask || entry.walk?.maskSrc || "");
      if (walkMaskSrc) {
        loadImage(walkMaskSrc, (img) => {
          record.walkMaskImg = img;
          record.revision++;
          invalidateTintedCharCache(charId);
        });
      }

      if (entry.actions) {
        const actRaw = typeof entry.actions === "string" ? { src: entry.actions } : entry.actions;
        loadImage(actRaw?.src, (img) => {
          record.actionsImg = img;
          record.actionsMeta = normalizeSheetMeta(actRaw, 4, 2, img);
          record.revision++;
          invalidateTintedCharCache(charId);
        });
      }

      const actionsMaskSrc = typeof entry.actionsMask === "string"
        ? entry.actionsMask
        : (entry.actionsMask?.src || entry.actions?.mask || entry.actions?.maskSrc || "");
      if (actionsMaskSrc) {
        loadImage(actionsMaskSrc, (img) => {
          record.actionsMaskImg = img;
          record.revision++;
          invalidateTintedCharCache(charId);
        });
      }
    }
  }

  updateReadyFlag();
  notifyListeners();
}

/**
 * Idempotent asset initializer for the 2.5D Manga Diorama.
 * Safe no-op in Node environments where `Image` or `fetch` are unavailable.
 * Returns an unsubscribe callback to detach `onLoaded` on engine destroy.
 */
export function initOffice25DAssets(onLoaded) {
  const hasCb = typeof onLoaded === "function";
  if (hasCb) {
    listeners.add(onLoaded);
    if (manifestSettled || stats.loaded > 0) {
      Promise.resolve().then(() => {
        if (listeners.has(onLoaded)) {
          try {
            onLoaded();
          } catch {
            // ignore listener failure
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
  fetch(DEFAULT_MANIFEST_URL)
    .then((res) => {
      if (!res || !res.ok) {
        throw new Error(`HTTP ${res ? res.status : "ERR"}`);
      }
      return res.json();
    })
    .then((json) => {
      ingestManifest(json);
    })
    .catch(() => {
      manifestSettled = true;
      updateReadyFlag();
      notifyListeners();
    });

  return unsubscribe;
}

export function getOffice25DManifest() {
  return manifestData;
}

function lookupWithPrefix(map, id, prefix) {
  if (typeof id !== "string" || !id) return null;
  const direct = map.get(id);
  if (direct) return direct;
  if (id.startsWith(prefix)) {
    return map.get(id.slice(prefix.length)) || null;
  }
  return map.get(prefix + id) || null;
}

export function getOffice25DBackdrop(themeId) {
  return lookupWithPrefix(backdropsMap, themeId, "backdrop_");
}

export function getOffice25DVista(vistaId) {
  return lookupWithPrefix(vistasMap, vistaId, "vista_");
}

export function getOffice25DRug(rugId) {
  return lookupWithPrefix(rugsMap, rugId, "rug_");
}

export function getOffice25DProp(propId) {
  if (typeof propId !== "string" || !propId) return null;
  return propsMap.get(propId) || null;
}

export function getOffice25DCharacterSheets(charId) {
  if (typeof charId !== "string" || !charId) return null;
  const entry = charsMap.get(charId);
  if (!entry || (!entry.walkImg && !entry.actionsImg)) return null;
  return entry;
}

/**
 * Return `{ walkImg, walkMeta, actionsImg, actionsMeta }` with garment recoloring applied
 * via `recolorCanvasWithMask` (bounded LRU cache, max 48 entries, keyed by `${charId}|${hex}`).
 * Falls back transparently to the raw untinted sheets if `hex` is absent/invalid, `charId`
 * belongs to a fixed studio resident (`resident_*`), masks are absent/unloaded, or in Node.
 */
export function getTintedOffice25DCharacterSheets(charId, hex) {
  const entry = getOffice25DCharacterSheets(charId);
  if (!entry) return null;

  const normHex = normalizeOptionalHex(hex);
  if (!normHex || charId.startsWith("resident_")) {
    return entry;
  }

  const hasWalkMask = Boolean(entry.walkImg && entry.walkMaskImg);
  const hasActionsMask = Boolean(entry.actionsImg && entry.actionsMaskImg);
  if (!hasWalkMask && !hasActionsMask) {
    return entry;
  }

  const key = `${charId}|${normHex}`;
  const cached = tintedCharsCache.get(key);
  if (cached && cached.rev === entry.revision) {
    if (tintedCharsCache.size > 1) {
      tintedCharsCache.delete(key);
      tintedCharsCache.set(key, cached);
    }
    return cached.sheets;
  }

  const tintedWalk = hasWalkMask
    ? (recolorCanvasWithMask(entry.walkImg, entry.walkMaskImg, normHex) || entry.walkImg)
    : entry.walkImg;
  const tintedActions = hasActionsMask
    ? (recolorCanvasWithMask(entry.actionsImg, entry.actionsMaskImg, normHex) || entry.actionsImg)
    : entry.actionsImg;

  const sheets = {
    walkImg: tintedWalk,
    walkMeta: entry.walkMeta,
    actionsImg: tintedActions,
    actionsMeta: entry.actionsMeta,
  };

  if (tintedCharsCache.has(key)) tintedCharsCache.delete(key);
  while (tintedCharsCache.size >= TINTED_CHARS_CACHE_MAX) {
    const oldestKey = tintedCharsCache.keys().next().value;
    if (oldestKey === undefined) break;
    tintedCharsCache.delete(oldestKey);
  }
  tintedCharsCache.set(key, { rev: entry.revision, sheets });
  return sheets;
}

export function getOffice25DAssetStats() {
  return {
    total: stats.total,
    loaded: stats.loaded,
    failed: stats.failed,
    ready: stats.ready,
  };
}
