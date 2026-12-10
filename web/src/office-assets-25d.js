// Browser-safe, Node-safe asset manifest & WebP image loader for the 2.5D Manga Diorama.
// Bundles `OFFICE_25D_MANIFEST` inline (zero manifest HTTP RTT), loads all 34 props + 4 rugs
// in a single `atlas/props_rugs.webp` request with zero-GC cached descriptors, gates
// `stage25dReady` strictly on `backdrop + vista + propsRugs atlas + active chars' walk
// (+ walkMask for tinted employees)`, streams active chars' `actions` + `actionsMask` right
// after curtain reveal, and bounds all background requests to <= 3 concurrent in-flight.
//
// In Node (e.g. `npx.cmd tsx --test`), `Image` is undefined so `initOffice25DAssets`
// cleanly no-ops and all getters return `null`, letting callers use lightweight fallbacks.

import { recolorCanvasWithMask } from "./avatar-recolor.js";
import { OFFICE_25D_MANIFEST } from "./office-25d-manifest.js";

const ASSET_BASE_PREFIX = "/office-25d/";
const TINTED_CHARS_CACHE_MAX = 48;
const SCENE_STALL_TIMEOUT_MS = 4500;
const SCENE_HARD_MAX_DEADLINE_MS = 18000;
const DEFERRED_PREFETCH_DELAY_MS = 600;
const MAX_BACKGROUND_CONCURRENCY = 3;

let started = false;
let manifestData = OFFICE_25D_MANIFEST;
let manifestSettled = true;
let notifyScheduled = false;

let activeThemeId = "";
let activeVistaId = "";
const activeCharIds = new Set();
const currentSceneCharIds = new Set();
const currentSceneTintedCharIds = new Set();
const activeTintedCharIds = new Set();
let hasExplicitSceneTinted = false;

let deferredScheduled = false;
let deferredTimer = null;
let graceTimer = null;
let lastNetworkProgressAt = 0;
const sceneGraceStartByKey = new Map(); // `${themeId}|${vistaId}` -> startMs

const listeners = new Set();

const imageStates = new Map(); // resolvedUrl -> { state: "loading"|"loaded"|"failed", img, priority, firstRequestedAt, callbacks: Set<fn>, failCallbacks: Set<fn> }
const backdropsMap = new Map(); // themeId -> HTMLImageElement
const vistasMap = new Map();    // vistaId -> HTMLImageElement
let propsRugsAtlasImg = null;
let propsRugsPopulatedForImg = null;
const rugsMap = new Map();      // rugId -> { img, sx, sy, sw, sh, origWidth, origHeight }
const propsMap = new Map();     // propId -> { img, sx, sy, sw, sh, origWidth, origHeight, anchorX, anchorY, meta }
const charsMap = new Map();     // charId -> record
const charFirstRequestedAt = new Map(); // charId -> ms
const tintedCharsCache = new Map(); // `${charId}|${hex}` -> { walkRev, actionsRev, tintedWalk, tintedActions, sheets }

// Bounded background request queue (max MAX_BACKGROUND_CONCURRENCY in-flight, paused while critical scene loads)
const bgQueue = []; // { url, tier, onReadyList, onFailedList }
const bgQueuedByUrl = new Map(); // url -> item
const bgInFlightUrls = new Set();
let pumpingBgQueue = false;

const stats = {
  total: 0,
  loaded: 0,
  failed: 0,
  ready: true,
};

function nowMsSafe() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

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

function stripPrefix(id, prefix) {
  if (typeof id !== "string") return "";
  const clean = id.trim();
  if (!clean) return "";
  return clean.startsWith(prefix) ? clean.slice(prefix.length) : clean;
}

function isSafeAssetId(id) {
  return typeof id === "string" && /^[a-z0-9_-]+$/i.test(id);
}

function isResidentOnlyByDefault(charId) {
  return typeof charId === "string" && (charId.startsWith("resident_") || charId === "barista_m");
}

function canLoadInBrowser() {
  return typeof Image !== "undefined";
}

function appendAssetVersion(url) {
  const ver = manifestData?.assetVersion;
  if (!ver || !url || url.startsWith("data:") || url.startsWith("blob:") || url.includes("?")) {
    return url;
  }
  return `${url}?v=${encodeURIComponent(String(ver))}`;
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
  return appendAssetVersion(url);
}

function resolvePropsRugsAtlasUrl() {
  const atlasEntry = manifestData?.atlas?.propsRugs;
  if (!atlasEntry) return "";
  const rawSrc = typeof atlasEntry === "string"
    ? atlasEntry
    : (atlasEntry.src || atlasEntry.file || "");
  return rawSrc ? resolveAssetUrl(rawSrc) : "";
}

function resolveBackdropUrl(themeId) {
  const clean = stripPrefix(themeId, "backdrop_");
  if (!clean) return "";
  const entry = manifestData?.backdrops?.[clean];
  if (entry) {
    const src = typeof entry === "string" ? entry : entry?.src;
    if (src) return resolveAssetUrl(src);
  }
  return isSafeAssetId(clean) ? resolveAssetUrl(`${ASSET_BASE_PREFIX}scenes/backdrop_${clean}.webp`) : "";
}

function resolveVistaUrl(vistaId) {
  const clean = stripPrefix(vistaId, "vista_");
  if (!clean) return "";
  const entry = manifestData?.vistas?.[clean];
  if (entry) {
    const src = typeof entry === "string" ? entry : entry?.src;
    if (src) return resolveAssetUrl(src);
  }
  return isSafeAssetId(clean) ? resolveAssetUrl(`${ASSET_BASE_PREFIX}scenes/vista_${clean}.webp`) : "";
}

function extractCharSrcs(entry) {
  if (!entry || typeof entry !== "object") {
    return { walkSrc: "", walkMaskSrc: "", actionsSrc: "", actionsMaskSrc: "" };
  }
  const walkRaw = typeof entry.walk === "string" ? { src: entry.walk } : entry.walk;
  const actRaw = typeof entry.actions === "string" ? { src: entry.actions } : entry.actions;
  const walkMaskSrc = typeof entry.walkMask === "string"
    ? entry.walkMask
    : (entry.walkMask?.src || entry.walk?.mask || entry.walk?.maskSrc || "");
  const actionsMaskSrc = typeof entry.actionsMask === "string"
    ? entry.actionsMask
    : (entry.actionsMask?.src || entry.actions?.mask || entry.actions?.maskSrc || "");
  return {
    walkSrc: walkRaw?.src || "",
    walkMaskSrc,
    actionsSrc: actRaw?.src || "",
    actionsMaskSrc,
  };
}

function resolveCharSrcsById(charId) {
  if (typeof charId !== "string" || !charId) {
    return { walkSrc: "", walkMaskSrc: "", actionsSrc: "", actionsMaskSrc: "" };
  }
  const entry = manifestData?.characters?.[charId];
  if (entry && typeof entry === "object") {
    return extractCharSrcs(entry);
  }
  if (manifestSettled && manifestData?.characters) {
    return { walkSrc: "", walkMaskSrc: "", actionsSrc: "", actionsMaskSrc: "" };
  }
  if (!isSafeAssetId(charId)) {
    return { walkSrc: "", walkMaskSrc: "", actionsSrc: "", actionsMaskSrc: "" };
  }
  const hasMasks = !charId.startsWith("resident_");
  return {
    walkSrc: `${ASSET_BASE_PREFIX}characters/${charId}_walk.webp`,
    walkMaskSrc: hasMasks ? `${ASSET_BASE_PREFIX}characters/${charId}_walk_mask.webp` : "",
    actionsSrc: `${ASSET_BASE_PREFIX}characters/${charId}_actions.webp`,
    actionsMaskSrc: hasMasks ? `${ASSET_BASE_PREFIX}characters/${charId}_actions_mask.webp` : "",
  };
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

function ensureCharRecord(charId, entry) {
  let record = charsMap.get(charId);
  const walkRaw = entry?.walk ? (typeof entry.walk === "string" ? { src: entry.walk } : entry.walk) : null;
  const actRaw = entry?.actions ? (typeof entry.actions === "string" ? { src: entry.actions } : entry.actions) : null;
  if (!record) {
    record = {
      walkImg: null,
      walkMaskImg: null,
      walkMeta: normalizeSheetMeta(walkRaw || { cols: 4, rows: 3, cellW: 160, cellH: 192, footY: 182 }, 4, 3, null),
      actionsImg: null,
      actionsMaskImg: null,
      actionsMeta: normalizeSheetMeta(actRaw || { cols: 4, rows: 2, cellW: 160, cellH: 192, footY: 182 }, 4, 2, null),
      revision: 0,
      walkRev: 0,
      actionsRev: 0,
      loadedAt: 0,
      needsMasks: false,
      walkStarted: false,
      walkMaskStarted: false,
      actionsStarted: false,
      actionsMaskStarted: false,
      walkFailed: false,
      walkMaskFailed: false,
      actionsFailed: false,
      actionsMaskFailed: false,
    };
    charsMap.set(charId, record);
  } else if (entry && typeof entry === "object") {
    if (walkRaw) record.walkMeta = normalizeSheetMeta(walkRaw, 4, 3, record.walkImg);
    if (actRaw) record.actionsMeta = normalizeSheetMeta(actRaw, 4, 2, record.actionsImg);
  }
  return record;
}

function seedCharRecordsFromManifest(data) {
  if (!data?.characters || typeof data.characters !== "object") return;
  for (const [charId, entry] of Object.entries(data.characters)) {
    if (entry && typeof entry === "object") {
      ensureCharRecord(charId, entry);
    }
  }
}

// Pre-register all character sheet metadata synchronously at module import (ZERO network requests).
seedCharRecordsFromManifest(manifestData);

function populatePropsAndRugsFromAtlas(img, atlasUrl) {
  if (!img || propsRugsPopulatedForImg === img) return;
  propsRugsPopulatedForImg = img;

  const rugsObj = manifestData?.rugs;
  if (rugsObj && typeof rugsObj === "object") {
    for (const [id, entry] of Object.entries(rugsObj)) {
      if (id === "bedroom" || id === "rug_bedroom") continue;
      const rect = entry?.rect;
      if (!rect || !(rect.w > 0) || !(rect.h > 0)) continue;
      const origWidth = Number.isFinite(entry.origWidth) && entry.origWidth > 0
        ? entry.origWidth
        : (Number.isFinite(entry.width) && entry.width > 0 ? entry.width : rect.w);
      const origHeight = Number.isFinite(entry.origHeight) && entry.origHeight > 0
        ? entry.origHeight
        : (Number.isFinite(entry.height) && entry.height > 0 ? entry.height : rect.h);
      rugsMap.set(id, {
        img,
        sx: rect.x,
        sy: rect.y,
        sw: rect.w,
        sh: rect.h,
        origWidth,
        origHeight,
      });
    }
  }

  const propsObj = manifestData?.props;
  if (propsObj && typeof propsObj === "object") {
    for (const [id, entry] of Object.entries(propsObj)) {
      const rect = entry?.rect;
      if (!rect || !(rect.w > 0) || !(rect.h > 0)) continue;
      const origWidth = Number.isFinite(entry.origWidth) && entry.origWidth > 0
        ? entry.origWidth
        : (Number.isFinite(entry.width) && entry.width > 0 ? entry.width : rect.w);
      const origHeight = Number.isFinite(entry.origHeight) && entry.origHeight > 0
        ? entry.origHeight
        : (Number.isFinite(entry.height) && entry.height > 0 ? entry.height : rect.h);
      const anchorX = Number.isFinite(entry.anchorX) ? entry.anchorX : 0.5;
      const anchorY = Number.isFinite(entry.anchorY) ? entry.anchorY : 0.92;
      propsMap.set(id, {
        img,
        sx: rect.x,
        sy: rect.y,
        sw: rect.w,
        sh: rect.h,
        origWidth,
        origHeight,
        anchorX,
        anchorY,
        meta: {
          src: atlasUrl,
          width: origWidth,
          height: origHeight,
          sx: rect.x,
          sy: rect.y,
          sw: rect.w,
          sh: rect.h,
          anchorX,
          anchorY,
        },
      });
    }
  }
}

function loadImage(src, onReady, priority = "low", onFailed = null) {
  if (!canLoadInBrowser()) return;
  const url = resolveAssetUrl(src);
  if (!url) {
    if (typeof onFailed === "function") onFailed();
    return;
  }

  const existing = imageStates.get(url);
  if (existing) {
    if (existing.state === "loaded" && existing.img) {
      if (typeof onReady === "function") onReady(existing.img);
    } else if (existing.state === "failed") {
      if (typeof onFailed === "function") onFailed();
    } else {
      if (typeof onReady === "function") existing.callbacks.add(onReady);
      if (typeof onFailed === "function") existing.failCallbacks.add(onFailed);
      if (priority === "high" && existing.img && existing.priority !== "high") {
        existing.priority = "high";
        try {
          existing.img.fetchPriority = "high";
        } catch {
          // ignore unsupported fetchPriority
        }
      }
    }
    return;
  }

  stats.total++;
  updateReadyFlag();
  const img = new Image();
  img.decoding = "async";
  if (priority === "high" || priority === "low") {
    try {
      img.fetchPriority = priority;
    } catch {
      // ignore unsupported fetchPriority
    }
  }

  const entry = {
    state: "loading",
    img,
    priority,
    firstRequestedAt: nowMsSafe(),
    callbacks: new Set(),
    failCallbacks: new Set(),
  };
  if (typeof onReady === "function") entry.callbacks.add(onReady);
  if (typeof onFailed === "function") entry.failCallbacks.add(onFailed);
  imageStates.set(url, entry);

  let settled = false;
  const markLoaded = () => {
    if (settled) return;
    settled = true;
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      entry.state = "loaded";
      stats.loaded++;
      for (const cb of entry.callbacks) {
        try {
          cb(img);
        } catch {
          // ignore callback errors
        }
      }
    } else {
      entry.state = "failed";
      stats.failed++;
      for (const cb of entry.failCallbacks) {
        try {
          cb();
        } catch {
          // ignore callback errors
        }
      }
    }
    entry.callbacks.clear();
    entry.failCallbacks.clear();
    lastNetworkProgressAt = nowMsSafe();
    updateReadyFlag();
    onSceneProgress();
    notifyListeners();
  };

  const markFailed = () => {
    if (settled) return;
    settled = true;
    entry.state = "failed";
    stats.failed++;
    for (const cb of entry.failCallbacks) {
      try {
        cb();
      } catch {
        // ignore callback errors
      }
    }
    entry.callbacks.clear();
    entry.failCallbacks.clear();
    lastNetworkProgressAt = nowMsSafe();
    updateReadyFlag();
    onSceneProgress();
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

function loadPropsRugsAtlas(priority = "high") {
  const url = resolvePropsRugsAtlasUrl();
  if (!url) return;
  loadImage(
    url,
    (img) => {
      propsRugsAtlasImg = img;
      populatePropsAndRugsFromAtlas(img, url);
    },
    priority,
  );
}

function loadBackdropById(themeId, priority = "high") {
  const clean = stripPrefix(themeId, "backdrop_");
  if (!clean) return;
  const url = resolveBackdropUrl(clean);
  if (!url) return;
  loadImage(url, (img) => {
    backdropsMap.set(clean, img);
  }, priority);
}

function loadVistaById(vistaId, priority = "high") {
  const clean = stripPrefix(vistaId, "vista_");
  if (!clean) return;
  const url = resolveVistaUrl(clean);
  if (!url) return;
  loadImage(url, (img) => {
    vistasMap.set(clean, img);
  }, priority);
}

function invokeCallbackList(list, arg) {
  for (let i = 0; i < list.length; i++) {
    try {
      list[i](arg);
    } catch {
      // ignore callback errors
    }
  }
}

function enqueueBackgroundTask(src, onReady, onFailed = null, tier = 1) {
  if (!canLoadInBrowser()) return;
  const url = resolveAssetUrl(src);
  if (!url) {
    if (typeof onFailed === "function") onFailed();
    return;
  }

  const existing = imageStates.get(url);
  if (existing) {
    if (existing.state === "loaded" && existing.img) {
      if (typeof onReady === "function") onReady(existing.img);
    } else if (existing.state === "failed") {
      if (typeof onFailed === "function") onFailed();
    } else {
      if (typeof onReady === "function") existing.callbacks.add(onReady);
      if (typeof onFailed === "function") existing.failCallbacks.add(onFailed);
    }
    return;
  }

  const queued = bgQueuedByUrl.get(url);
  if (queued) {
    if (typeof onReady === "function") queued.onReadyList.push(onReady);
    if (typeof onFailed === "function") queued.onFailedList.push(onFailed);
    if (tier < queued.tier) {
      queued.tier = tier;
      const idx = bgQueue.indexOf(queued);
      if (idx > 0) {
        bgQueue.splice(idx, 1);
        insertBgQueueItem(queued);
      }
    }
    pumpBackgroundQueue();
    return;
  }

  const item = {
    url,
    tier,
    onReadyList: typeof onReady === "function" ? [onReady] : [],
    onFailedList: typeof onFailed === "function" ? [onFailed] : [],
  };
  bgQueuedByUrl.set(url, item);
  insertBgQueueItem(item);
  pumpBackgroundQueue();
}

function insertBgQueueItem(item) {
  if (item.tier === 0) {
    let pos = bgQueue.length;
    for (let i = 0; i < bgQueue.length; i++) {
      if (bgQueue[i].tier > 0) {
        pos = i;
        break;
      }
    }
    bgQueue.splice(pos, 0, item);
  } else {
    bgQueue.push(item);
  }
}

function isSceneReadyForBackgroundWork() {
  if (!activeThemeId && !activeVistaId && currentSceneCharIds.size === 0) {
    return true;
  }
  return getOffice25DSceneLoadState().ready;
}

function pumpBackgroundQueue() {
  if (!canLoadInBrowser() || pumpingBgQueue) return;
  if (bgQueue.length === 0) return;
  if (!isSceneReadyForBackgroundWork()) return;

  pumpingBgQueue = true;
  try {
    while (bgInFlightUrls.size < MAX_BACKGROUND_CONCURRENCY && bgQueue.length > 0) {
      if (!isSceneReadyForBackgroundWork()) break;
      const item = bgQueue.shift();
      bgQueuedByUrl.delete(item.url);

      const existing = imageStates.get(item.url);
      if (existing) {
        if (existing.state === "loaded" && existing.img) {
          invokeCallbackList(item.onReadyList, existing.img);
        } else if (existing.state === "failed") {
          invokeCallbackList(item.onFailedList);
        } else {
          for (let i = 0; i < item.onReadyList.length; i++) existing.callbacks.add(item.onReadyList[i]);
          for (let i = 0; i < item.onFailedList.length; i++) existing.failCallbacks.add(item.onFailedList[i]);
        }
        continue;
      }

      bgInFlightUrls.add(item.url);
      loadImage(
        item.url,
        (img) => {
          bgInFlightUrls.delete(item.url);
          invokeCallbackList(item.onReadyList, img);
          pumpBackgroundQueue();
        },
        "low",
        () => {
          bgInFlightUrls.delete(item.url);
          invokeCallbackList(item.onFailedList);
          pumpBackgroundQueue();
        },
      );
    }
  } finally {
    pumpingBgQueue = false;
  }
}

function loadCharacterCriticalById(charId, needsMasks, priority = "high") {
  if (typeof charId !== "string" || !charId) return;
  const entry = manifestData?.characters?.[charId] || null;
  if (manifestSettled && manifestData?.characters && !entry) return;
  const { walkSrc, walkMaskSrc } = resolveCharSrcsById(charId);
  if (!walkSrc) return;

  if (!charFirstRequestedAt.has(charId)) {
    charFirstRequestedAt.set(charId, nowMsSafe());
  }
  const record = ensureCharRecord(charId, entry);
  const shouldFetchMasks = Boolean(needsMasks && !charId.startsWith("resident_"));
  if (shouldFetchMasks) {
    record.needsMasks = true;
  }

  if (!record.walkStarted) {
    record.walkStarted = true;
    loadImage(
      walkSrc,
      (img) => {
        const curEntry = manifestData?.characters?.[charId];
        const walkRaw = curEntry?.walk
          ? (typeof curEntry.walk === "string" ? { src: curEntry.walk } : curEntry.walk)
          : { cols: 4, rows: 3, cellW: 160, cellH: 192, footY: 182 };
        record.walkImg = img;
        record.walkMeta = normalizeSheetMeta(walkRaw, 4, 3, img);
        if (!record.loadedAt) record.loadedAt = nowMsSafe();
        record.walkRev++;
        record.revision++;
      },
      priority,
      () => {
        record.walkFailed = true;
      },
    );
  } else if (priority === "high") {
    loadImage(walkSrc, null, "high");
  }

  if (shouldFetchMasks && walkMaskSrc) {
    if (!record.walkMaskStarted) {
      record.walkMaskStarted = true;
      loadImage(
        walkMaskSrc,
        (img) => {
          record.walkMaskImg = img;
          record.walkRev++;
          record.revision++;
        },
        priority,
        () => {
          record.walkMaskFailed = true;
          record.walkRev++;
          record.revision++;
        },
      );
    } else if (priority === "high") {
      loadImage(walkMaskSrc, null, "high");
    }
  }
}

function enqueueCharacterActionsById(charId, needsMasks) {
  if (!canLoadInBrowser() || typeof charId !== "string" || !charId) return;
  const entry = manifestData?.characters?.[charId] || null;
  if (manifestSettled && manifestData?.characters && !entry) return;
  const { actionsSrc, actionsMaskSrc } = resolveCharSrcsById(charId);
  const record = ensureCharRecord(charId, entry);
  const shouldFetchMasks = Boolean((needsMasks || record.needsMasks) && !charId.startsWith("resident_"));
  if (shouldFetchMasks) {
    record.needsMasks = true;
  }

  if (actionsSrc && !record.actionsStarted) {
    record.actionsStarted = true;
    enqueueBackgroundTask(
      actionsSrc,
      (img) => {
        const curEntry = manifestData?.characters?.[charId];
        const actRaw = curEntry?.actions
          ? (typeof curEntry.actions === "string" ? { src: curEntry.actions } : curEntry.actions)
          : { cols: 4, rows: 2, cellW: 160, cellH: 192, footY: 182 };
        record.actionsImg = img;
        record.actionsMeta = normalizeSheetMeta(actRaw, 4, 2, img);
        if (!record.loadedAt) record.loadedAt = nowMsSafe();
        record.actionsRev++;
        record.revision++;
      },
      () => {
        record.actionsFailed = true;
      },
      0,
    );
  }

  if (shouldFetchMasks && actionsMaskSrc && !record.actionsMaskStarted) {
    record.actionsMaskStarted = true;
    enqueueBackgroundTask(
      actionsMaskSrc,
      (img) => {
        record.actionsMaskImg = img;
        record.actionsRev++;
        record.revision++;
      },
      () => {
        record.actionsMaskFailed = true;
        record.actionsRev++;
        record.revision++;
      },
      0,
    );
  }
}

function enqueueActiveCharActions() {
  for (const cid of currentSceneCharIds) {
    const needsMask = !cid.startsWith("resident_") &&
      (currentSceneTintedCharIds.has(cid) || activeTintedCharIds.has(cid));
    enqueueCharacterActionsById(cid, needsMask);
  }
}

function queueDeferredAssets() {
  deferredTimer = null;
  if (!canLoadInBrowser() || !manifestData) return;

  // Gently warm unused theme backdrops and vistas through the concurrency-limited queue (max 3 in-flight).
  // Unused characters (`resident_maid_f`, `resident_postman_m`, unused employees, and resident-only
  // `barista_m` masks) are NEVER prefetched unconditionally — they load strictly on demand.
  if (manifestData.backdrops && typeof manifestData.backdrops === "object") {
    for (const id of Object.keys(manifestData.backdrops)) {
      if (backdropsMap.has(id)) continue;
      const url = resolveBackdropUrl(id);
      if (url) {
        enqueueBackgroundTask(url, (img) => {
          backdropsMap.set(id, img);
        }, null, 1);
      }
    }
  }
  if (manifestData.vistas && typeof manifestData.vistas === "object") {
    for (const id of Object.keys(manifestData.vistas)) {
      if (vistasMap.has(id)) continue;
      const url = resolveVistaUrl(id);
      if (url) {
        enqueueBackgroundTask(url, (img) => {
          vistasMap.set(id, img);
        }, null, 1);
      }
    }
  }
  pumpBackgroundQueue();
  updateReadyFlag();
}

function maybeScheduleDeferred() {
  if (!canLoadInBrowser() || !manifestData) return;
  const activeState = getOffice25DSceneLoadState();
  if (!activeState.ready) return;

  if (graceTimer) {
    clearTimeout(graceTimer);
    graceTimer = null;
  }

  // Immediately stream active scene characters' `actions` (+ `actionsMask` for tinted employees)
  // via the bounded concurrency-3 background queue without blocking curtain reveal.
  enqueueActiveCharActions();
  pumpBackgroundQueue();

  if (deferredScheduled) return;
  deferredScheduled = true;
  deferredTimer = setTimeout(() => {
    deferredTimer = null;
    if (typeof requestIdleCallback === "function") {
      requestIdleCallback(() => queueDeferredAssets(), { timeout: 1500 });
    } else {
      queueDeferredAssets();
    }
  }, DEFERRED_PREFETCH_DELAY_MS);
  if (typeof deferredTimer?.unref === "function") deferredTimer.unref();
}

function scheduleGraceTimerForScene(sceneKey) {
  if (!canLoadInBrowser()) return;
  const now = nowMsSafe();
  if (!sceneGraceStartByKey.has(sceneKey)) {
    sceneGraceStartByKey.set(sceneKey, now);
  }
  const startAt = sceneGraceStartByKey.get(sceneKey);
  const lastActivity = Math.max(startAt, lastNetworkProgressAt);
  const stallRemaining = Math.max(0, SCENE_STALL_TIMEOUT_MS - (now - lastActivity));
  const hardRemaining = Math.max(0, SCENE_HARD_MAX_DEADLINE_MS - (now - startAt));
  const remaining = Math.min(stallRemaining, hardRemaining);

  if (graceTimer) {
    clearTimeout(graceTimer);
    graceTimer = null;
  }
  if (remaining <= 0) return;
  graceTimer = setTimeout(() => {
    graceTimer = null;
    maybeScheduleDeferred();
    notifyListeners();
  }, remaining + 20);
  if (typeof graceTimer?.unref === "function") graceTimer.unref();
}

function rescheduleActiveGraceTimer() {
  if (!canLoadInBrowser() || (!activeThemeId && !activeVistaId && currentSceneCharIds.size === 0)) return;
  const sceneKey = `${activeThemeId}|${activeVistaId}`;
  if (!sceneGraceStartByKey.has(sceneKey)) return;
  const st = getOffice25DSceneLoadState();
  if (st.ready) {
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
    return;
  }
  scheduleGraceTimerForScene(sceneKey);
}

function onSceneProgress() {
  maybeScheduleDeferred();
  rescheduleActiveGraceTimer();
  pumpBackgroundQueue();
}

/**
 * Idempotent asset initializer for the 2.5D Manga Diorama.
 * Uses inline `OFFICE_25D_MANIFEST` (zero `manifest.json` HTTP RTT).
 * Safe no-op in Node environments where `Image` is unavailable.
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
  seedCharRecordsFromManifest(manifestData);
  loadPropsRugsAtlas("high");
  updateReadyFlag();
  return unsubscribe;
}

/**
 * Zero-waterfall scene prioritizer.
 * Immediately starts fetching ONLY the critical-path assets (`backdrop + vista + propsRugs atlas +
 * active chars' walk [+ walkMask for tinted employees]`) with `fetchPriority = "high"`.
 * Streams active chars' `actions` (+ `actionsMask` for tinted employees) and idle theme assets
 * afterward through a concurrency-3 background queue without blocking curtain reveal.
 */
export function prioritizeOffice25DScene({ themeId, vistaId, charIds, tintedCharIds, employeeCharIds } = {}) {
  if (!canLoadInBrowser()) return;

  if (!started) initOffice25DAssets();

  const now = nowMsSafe();
  const cleanTheme = stripPrefix(themeId, "backdrop_");
  const cleanVista = stripPrefix(vistaId, "vista_");
  if (cleanTheme) activeThemeId = cleanTheme;
  if (cleanVista) activeVistaId = cleanVista;

  const explicitTinted = Array.isArray(tintedCharIds)
    ? tintedCharIds
    : (Array.isArray(employeeCharIds) ? employeeCharIds : null);
  if (explicitTinted !== null) {
    hasExplicitSceneTinted = true;
  }

  let addedAnyNewChar = false;
  if (Array.isArray(charIds)) {
    currentSceneCharIds.clear();
    currentSceneTintedCharIds.clear();
    const explicitSet = explicitTinted ? new Set(explicitTinted) : null;
    for (let i = 0; i < charIds.length; i++) {
      const cid = charIds[i];
      if (typeof cid !== "string" || !cid) continue;
      currentSceneCharIds.add(cid);
      if (!activeCharIds.has(cid)) {
        activeCharIds.add(cid);
        addedAnyNewChar = true;
      }
      if (!charFirstRequestedAt.has(cid)) {
        charFirstRequestedAt.set(cid, now);
      }
      const isTinted = explicitSet !== null
        ? (!cid.startsWith("resident_") && explicitSet.has(cid))
        : !isResidentOnlyByDefault(cid);
      if (isTinted) {
        currentSceneTintedCharIds.add(cid);
        activeTintedCharIds.add(cid);
      }
    }
  } else if (explicitTinted !== null) {
    currentSceneTintedCharIds.clear();
    for (let i = 0; i < explicitTinted.length; i++) {
      const cid = explicitTinted[i];
      if (typeof cid === "string" && cid && !cid.startsWith("resident_")) {
        currentSceneTintedCharIds.add(cid);
        activeTintedCharIds.add(cid);
      }
    }
  }

  if (addedAnyNewChar) {
    lastNetworkProgressAt = Math.max(lastNetworkProgressAt, now);
  }

  const sceneKey = `${activeThemeId}|${activeVistaId}`;

  // Critical path: active backdrop + active vista + single propsRugs atlas + active chars' walk (+ walkMask for tinted employees)
  if (activeThemeId) loadBackdropById(activeThemeId, "high");
  if (activeVistaId) loadVistaById(activeVistaId, "high");
  loadPropsRugsAtlas("high");

  for (const cid of currentSceneCharIds) {
    const needsMask = !cid.startsWith("resident_") &&
      (currentSceneTintedCharIds.has(cid) || activeTintedCharIds.has(cid));
    loadCharacterCriticalById(cid, needsMask, "high");
  }

  const currentState = getOffice25DSceneLoadState({
    themeId: activeThemeId,
    vistaId: activeVistaId,
    charIds: Array.isArray(charIds) ? charIds : undefined,
    tintedCharIds: explicitTinted || undefined,
  });
  if (!currentState.ready) {
    scheduleGraceTimerForScene(sceneKey);
  } else {
    maybeScheduleDeferred();
  }
}

function collectRequiredUrlsForScene(themeId, vistaId, charIds, tintedCharIds = null) {
  const urls = new Set();
  const backdropUrl = resolveBackdropUrl(themeId);
  if (backdropUrl) urls.add(backdropUrl);
  const vistaUrl = resolveVistaUrl(vistaId);
  if (vistaUrl) urls.add(vistaUrl);
  const atlasUrl = resolvePropsRugsAtlasUrl();
  if (atlasUrl) urls.add(atlasUrl);

  const explicitTintedSet = Array.isArray(tintedCharIds) ? new Set(tintedCharIds) : null;

  for (let i = 0; i < charIds.length; i++) {
    const cid = charIds[i];
    if (typeof cid !== "string" || !cid) continue;
    const { walkSrc, walkMaskSrc } = resolveCharSrcsById(cid);
    if (walkSrc) urls.add(resolveAssetUrl(walkSrc));
    const needsMask = !cid.startsWith("resident_") && (
      explicitTintedSet !== null
        ? explicitTintedSet.has(cid)
        : (hasExplicitSceneTinted
            ? currentSceneTintedCharIds.has(cid)
            : (activeTintedCharIds.has(cid) || !isResidentOnlyByDefault(cid)))
    );
    if (needsMask && walkMaskSrc) {
      urls.add(resolveAssetUrl(walkMaskSrc));
    }
  }
  return urls;
}

/**
 * Inspect active-scene critical-path readiness: `{ ready, loaded, total, pct, timedOut }`.
 * Gates strictly on `backdrop + vista + propsRugs atlas + active chars' walk (+ walkMask for tinted employees)`
 * — never blocks on `actions`/`actionsMask`, unused themes, or unused characters.
 * In Node (`typeof Image === "undefined"`), immediately returns `{ ready: true, ... }`.
 */
export function getOffice25DSceneLoadState({ themeId, vistaId, charIds, tintedCharIds, employeeCharIds } = {}) {
  if (!canLoadInBrowser()) {
    return { ready: true, loaded: 0, total: 0, pct: 100, timedOut: false };
  }

  const effTheme = stripPrefix(themeId || activeThemeId, "backdrop_");
  const effVista = stripPrefix(vistaId || activeVistaId, "vista_");
  const effChars = Array.isArray(charIds) ? charIds : [...currentSceneCharIds];
  const explicitTinted = Array.isArray(tintedCharIds)
    ? tintedCharIds
    : (Array.isArray(employeeCharIds) ? employeeCharIds : null);
  if (explicitTinted !== null) {
    hasExplicitSceneTinted = true;
  }
  const sceneKey = `${effTheme}|${effVista}`;

  const requiredUrls = collectRequiredUrlsForScene(effTheme, effVista, effChars, explicitTinted);
  let settledUrls = 0;
  for (const url of requiredUrls) {
    const st = imageStates.get(url);
    if (st && (st.state === "loaded" || st.state === "failed")) {
      settledUrls++;
    }
  }

  const total = requiredUrls.size;
  const loaded = settledUrls;
  const allSettled = manifestSettled && settledUrls >= requiredUrls.size;
  const graceStart = sceneGraceStartByKey.get(sceneKey) || 0;
  const now = nowMsSafe();
  const lastActivity = Math.max(graceStart, lastNetworkProgressAt);
  const stalled = graceStart > 0 && (now - lastActivity) >= SCENE_STALL_TIMEOUT_MS;
  const hitHardCap = graceStart > 0 && (now - graceStart) >= SCENE_HARD_MAX_DEADLINE_MS;
  const timedOut = !allSettled && (stalled || hitHardCap);
  const ready = allSettled || timedOut;
  const pct = ready ? 100 : (total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0);

  return {
    ready,
    loaded,
    total,
    pct,
    timedOut,
  };
}

/**
 * Returns `true` ONLY in browser mode when a character's AI sprite sheet is actively
 * in-flight (not yet decoded, not failed, and not stalled). Prevents flashing procedural
 * vector stick-figures while real sprite sheets are downloading over slow/throttled links.
 * Always returns `false` in headless Node so procedural tests remain 100% unaffected.
 */
export function isOffice25DCharacterLoading(charId, graceMs = 1500) {
  if (!canLoadInBrowser() || typeof charId !== "string" || !charId) return false;
  const entry = charsMap.get(charId);
  if (entry && (entry.walkImg || entry.actionsImg)) return false;
  if (entry && entry.walkFailed && entry.actionsFailed) return false;
  if (manifestSettled && (!manifestData?.characters || !manifestData.characters[charId])) return false;

  const now = nowMsSafe();
  let reqAt = charFirstRequestedAt.get(charId);
  const needsMask = !charId.startsWith("resident_") &&
    (activeTintedCharIds.has(charId) || !isResidentOnlyByDefault(charId));
  if (!reqAt) {
    reqAt = now;
    charFirstRequestedAt.set(charId, now);
    activeCharIds.add(charId);
    currentSceneCharIds.add(charId);
    if (needsMask) {
      currentSceneTintedCharIds.add(charId);
      activeTintedCharIds.add(charId);
    }
    loadCharacterCriticalById(charId, needsMask, "high");
  } else if (!entry || !entry.walkStarted) {
    loadCharacterCriticalById(charId, needsMask, "high");
  }

  const { walkSrc, actionsSrc } = resolveCharSrcsById(charId);
  const walkState = walkSrc ? imageStates.get(resolveAssetUrl(walkSrc))?.state : "";
  const actState = actionsSrc ? imageStates.get(resolveAssetUrl(actionsSrc))?.state : "";
  const activelyInFlight = walkState === "loading" || actState === "loading";
  if (activelyInFlight) {
    const lastActivity = Math.max(reqAt, lastNetworkProgressAt);
    if ((now - lastActivity) < SCENE_STALL_TIMEOUT_MS && (now - reqAt) < SCENE_HARD_MAX_DEADLINE_MS) {
      return true;
    }
  }
  return (now - reqAt) < graceMs;
}

/**
 * Smooth `0 -> 1` fade-in alpha over `fadeMs` for newly decoded mid-session characters.
 * Always returns `1` in Node or once fade completes.
 */
export function getOffice25DCharacterFadeAlpha(charId, fadeMs = 180) {
  if (!canLoadInBrowser() || typeof charId !== "string" || !charId || fadeMs <= 0) return 1;
  const entry = charsMap.get(charId);
  if (!entry || !entry.loadedAt) return 1;
  const elapsed = nowMsSafe() - entry.loadedAt;
  if (elapsed >= fadeMs) return 1;
  if (elapsed <= 0) return 0.05;
  const t = elapsed / fadeMs;
  return 0.05 + 0.95 * (1 - (1 - t) * (1 - t));
}

export function getOffice25DManifest() {
  return manifestData;
}

export function getOffice25DPropsRugsAtlas() {
  return propsRugsAtlasImg;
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

/** Return zero-GC cached atlas descriptor `{ img, sx, sy, sw, sh, origWidth, origHeight }` for a zone rug. */
export function getOffice25DRug(rugId) {
  if (typeof rugId !== "string" || !rugId || rugId === "bedroom" || rugId === "rug_bedroom") {
    return null;
  }
  return lookupWithPrefix(rugsMap, rugId, "rug_");
}

/** Return zero-GC cached atlas descriptor `{ img, sx, sy, sw, sh, origWidth, origHeight, anchorX, anchorY, meta }` for a prop. */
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
 * Recolors `walk` and `actions` independently (1× per sheet, never re-recoloring `walk` when
 * `actions` arrives) and holds `actionsImg` until `actionsMaskImg` settles whenever `walkImg` is
 * already available (preventing untinted gray flashes while actions stream in).
 */
export function getTintedOffice25DCharacterSheets(charId, hex) {
  const entry = getOffice25DCharacterSheets(charId);
  if (!entry) return null;

  const normHex = normalizeOptionalHex(hex);
  if (!normHex || charId.startsWith("resident_")) {
    return entry;
  }

  // If a char previously loaded without masks (e.g. resident `barista_m`) is now used by a tinted employee,
  // lazily trigger mask loading on demand.
  const { walkMaskSrc, actionsMaskSrc } = resolveCharSrcsById(charId);
  if (canLoadInBrowser()) {
    if (!entry.needsMasks) {
      entry.needsMasks = true;
      activeTintedCharIds.add(charId);
    }
    if (walkMaskSrc && !entry.walkMaskStarted) {
      entry.walkMaskStarted = true;
      loadImage(
        walkMaskSrc,
        (img) => {
          entry.walkMaskImg = img;
          entry.walkRev++;
          entry.revision++;
        },
        "high",
        () => {
          entry.walkMaskFailed = true;
          entry.walkRev++;
          entry.revision++;
        },
      );
    }
    if (actionsMaskSrc && entry.actionsStarted && !entry.actionsMaskStarted) {
      enqueueCharacterActionsById(charId, true);
    }
  }

  const hasWalkMask = Boolean(entry.walkImg && entry.walkMaskImg);
  const hasActionsMask = Boolean(entry.actionsImg && entry.actionsMaskImg);
  const actionsMaskPending = Boolean(
    entry.actionsImg &&
    !entry.actionsMaskImg &&
    !entry.actionsMaskFailed &&
    actionsMaskSrc &&
    entry.walkImg,
  );

  if (!hasWalkMask && !hasActionsMask && !actionsMaskPending) {
    return entry;
  }

  const key = `${charId}|${normHex}`;
  let cached = tintedCharsCache.get(key);
  if (cached) {
    if (tintedCharsCache.size > 1) {
      tintedCharsCache.delete(key);
      tintedCharsCache.set(key, cached);
    }
  } else {
    while (tintedCharsCache.size >= TINTED_CHARS_CACHE_MAX) {
      const oldestKey = tintedCharsCache.keys().next().value;
      if (oldestKey === undefined) break;
      tintedCharsCache.delete(oldestKey);
    }
    cached = {
      walkRev: -1,
      actionsRev: -1,
      tintedWalk: null,
      tintedActions: null,
      sheets: {
        walkImg: null,
        walkMeta: entry.walkMeta,
        actionsImg: null,
        actionsMeta: entry.actionsMeta,
      },
    };
    tintedCharsCache.set(key, cached);
  }

  if (cached.walkRev !== entry.walkRev) {
    if (hasWalkMask) {
      try {
        cached.tintedWalk = recolorCanvasWithMask(entry.walkImg, entry.walkMaskImg, normHex) || entry.walkImg;
      } catch {
        cached.tintedWalk = entry.walkImg;
      }
    } else {
      cached.tintedWalk = entry.walkImg;
    }
    cached.walkRev = entry.walkRev;
  }

  if (cached.actionsRev !== entry.actionsRev) {
    if (hasActionsMask) {
      try {
        cached.tintedActions = recolorCanvasWithMask(entry.actionsImg, entry.actionsMaskImg, normHex) || entry.actionsImg;
      } catch {
        cached.tintedActions = entry.actionsImg;
      }
    } else if (actionsMaskPending) {
      // Keep neutral tinted `walkImg` frame until `actionsMaskImg` settles (zero untinted gray flash).
      cached.tintedActions = null;
    } else {
      cached.tintedActions = entry.actionsImg;
    }
    cached.actionsRev = entry.actionsRev;
  }

  cached.sheets.walkImg = cached.tintedWalk;
  cached.sheets.walkMeta = entry.walkMeta;
  cached.sheets.actionsImg = cached.tintedActions;
  cached.sheets.actionsMeta = entry.actionsMeta;
  return cached.sheets;
}

export function getOffice25DAssetStats() {
  return {
    total: stats.total,
    loaded: stats.loaded,
    failed: stats.failed,
    ready: stats.ready,
    inFlightBackground: bgInFlightUrls.size,
    queuedBackground: bgQueue.length,
  };
}

/** Internal test helper to reset module-level loader state cleanly between unit tests. */
export function _resetOffice25DAssetsForTests() {
  if (deferredTimer) {
    clearTimeout(deferredTimer);
    deferredTimer = null;
  }
  if (graceTimer) {
    clearTimeout(graceTimer);
    graceTimer = null;
  }
  started = false;
  manifestData = OFFICE_25D_MANIFEST;
  manifestSettled = true;
  notifyScheduled = false;
  activeThemeId = "";
  activeVistaId = "";
  activeCharIds.clear();
  currentSceneCharIds.clear();
  currentSceneTintedCharIds.clear();
  activeTintedCharIds.clear();
  hasExplicitSceneTinted = false;
  deferredScheduled = false;
  lastNetworkProgressAt = 0;
  sceneGraceStartByKey.clear();
  listeners.clear();
  imageStates.clear();
  backdropsMap.clear();
  vistasMap.clear();
  propsRugsAtlasImg = null;
  propsRugsPopulatedForImg = null;
  rugsMap.clear();
  propsMap.clear();
  charsMap.clear();
  charFirstRequestedAt.clear();
  tintedCharsCache.clear();
  bgQueue.length = 0;
  bgQueuedByUrl.clear();
  bgInFlightUrls.clear();
  pumpingBgQueue = false;
  stats.total = 0;
  stats.loaded = 0;
  stats.failed = 0;
  stats.ready = true;
  seedCharRecordsFromManifest(manifestData);
}
