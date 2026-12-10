// Browser-safe, Node-safe asset manifest & WebP image loader for the 2.5D Manga Diorama.
// Loads `/office-25d/manifest.json` and decodes backdrops, exterior vistas, zone rugs,
// depth-sorted props, and illustrated character walk/action sprite sheets with zero-waterfall
// active-scene prioritization and idle background prefetch for unused themes/characters.
//
// In Node (e.g. `npx.cmd tsx --test`), `Image` is undefined so `initOffice25DAssets`
// cleanly no-ops and all getters return `null`, letting callers use lightweight fallbacks.

import { recolorCanvasWithMask } from "./avatar-recolor.js";

const DEFAULT_MANIFEST_URL = "/office-25d/manifest.json";
const ASSET_BASE_PREFIX = "/office-25d/";
const TINTED_CHARS_CACHE_MAX = 48;
const SCENE_STALL_TIMEOUT_MS = 4500;
const SCENE_HARD_MAX_DEADLINE_MS = 18000;
const DEFERRED_PREFETCH_DELAY_MS = 400;
const ESTIMATED_RUGS_AND_PROPS = 39; // 5 rugs + 34 props

let started = false;
let manifestData = null;
let manifestSettled = false;
let notifyScheduled = false;

let activeThemeId = "";
let activeVistaId = "";
const activeCharIds = new Set();

let deferredScheduled = false;
let deferredTimer = null;
let graceTimer = null;
let lastNetworkProgressAt = 0;
const sceneGraceStartByKey = new Map(); // `${themeId}|${vistaId}` -> startMs

const listeners = new Set();

const imageStates = new Map(); // resolvedUrl -> { state: "loading"|"loaded"|"failed", img, callbacks: Set<fn>, firstRequestedAt }
const backdropsMap = new Map(); // themeId -> HTMLImageElement
const vistasMap = new Map();    // vistaId -> HTMLImageElement
const rugsMap = new Map();      // rugId -> HTMLImageElement
const propsMap = new Map();     // propId -> { img: HTMLImageElement, meta: object }
const charsMap = new Map();     // charId -> { walkImg, walkMaskImg, walkMeta, actionsImg, actionsMaskImg, actionsMeta, revision, firstRequestedAt, loadedAt, walkFailed, actionsFailed }
const charFirstRequestedAt = new Map(); // charId -> ms
const tintedCharsCache = new Map(); // `${charId}|${hex}` -> { rev, sheets }

const stats = {
  total: 0,
  loaded: 0,
  failed: 0,
  ready: false,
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

function resolveBackdropUrl(themeId) {
  const clean = stripPrefix(themeId, "backdrop_");
  if (!clean) return "";
  const entry = manifestData?.backdrops?.[clean];
  if (entry) {
    const src = typeof entry === "string" ? entry : entry?.src;
    if (src) return resolveAssetUrl(src);
  }
  return isSafeAssetId(clean) ? `${ASSET_BASE_PREFIX}scenes/backdrop_${clean}.webp` : "";
}

function resolveVistaUrl(vistaId) {
  const clean = stripPrefix(vistaId, "vista_");
  if (!clean) return "";
  const entry = manifestData?.vistas?.[clean];
  if (entry) {
    const src = typeof entry === "string" ? entry : entry?.src;
    if (src) return resolveAssetUrl(src);
  }
  return isSafeAssetId(clean) ? `${ASSET_BASE_PREFIX}scenes/vista_${clean}.webp` : "";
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

function loadImage(src, onReady, priority = "low", onFailed = null) {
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
    maybeScheduleDeferred();
    rescheduleActiveGraceTimer();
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
    maybeScheduleDeferred();
    rescheduleActiveGraceTimer();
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
      loadedAt: 0,
      walkStarted: false,
      walkMaskStarted: false,
      actionsStarted: false,
      actionsMaskStarted: false,
      walkFailed: false,
      actionsFailed: false,
    };
    charsMap.set(charId, record);
  } else if (entry && typeof entry === "object") {
    if (walkRaw) record.walkMeta = normalizeSheetMeta(walkRaw, 4, 3, record.walkImg);
    if (actRaw) record.actionsMeta = normalizeSheetMeta(actRaw, 4, 2, record.actionsImg);
  }
  return record;
}

function loadCharacterById(charId, priority = "high") {
  if (typeof charId !== "string" || !charId) return;
  const entry = manifestData?.characters?.[charId] || null;
  if (manifestSettled && manifestData?.characters && !entry) return;
  const { walkSrc, walkMaskSrc, actionsSrc, actionsMaskSrc } = resolveCharSrcsById(charId);
  if (!walkSrc && !actionsSrc) return;

  if (!charFirstRequestedAt.has(charId)) {
    charFirstRequestedAt.set(charId, nowMsSafe());
  }
  const record = ensureCharRecord(charId, entry);

  if (walkSrc) {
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
          record.revision++;
          invalidateTintedCharCache(charId);
        },
        priority,
        () => {
          record.walkFailed = true;
        },
      );
    } else if (priority === "high") {
      loadImage(walkSrc, null, "high");
    }
  }

  if (walkMaskSrc) {
    if (!record.walkMaskStarted) {
      record.walkMaskStarted = true;
      loadImage(
        walkMaskSrc,
        (img) => {
          record.walkMaskImg = img;
          record.revision++;
          invalidateTintedCharCache(charId);
        },
        priority,
      );
    } else if (priority === "high") {
      loadImage(walkMaskSrc, null, "high");
    }
  }

  if (actionsSrc) {
    if (!record.actionsStarted) {
      record.actionsStarted = true;
      loadImage(
        actionsSrc,
        (img) => {
          const curEntry = manifestData?.characters?.[charId];
          const actRaw = curEntry?.actions
            ? (typeof curEntry.actions === "string" ? { src: curEntry.actions } : curEntry.actions)
            : { cols: 4, rows: 2, cellW: 160, cellH: 192, footY: 182 };
          record.actionsImg = img;
          record.actionsMeta = normalizeSheetMeta(actRaw, 4, 2, img);
          if (!record.loadedAt) record.loadedAt = nowMsSafe();
          record.revision++;
          invalidateTintedCharCache(charId);
        },
        priority,
        () => {
          record.actionsFailed = true;
        },
      );
    } else if (priority === "high") {
      loadImage(actionsSrc, null, "high");
    }
  }

  if (actionsMaskSrc) {
    if (!record.actionsMaskStarted) {
      record.actionsMaskStarted = true;
      loadImage(
        actionsMaskSrc,
        (img) => {
          record.actionsMaskImg = img;
          record.revision++;
          invalidateTintedCharCache(charId);
        },
        priority,
      );
    } else if (priority === "high") {
      loadImage(actionsMaskSrc, null, "high");
    }
  }
}

function queueDeferredAssets() {
  deferredTimer = null;
  if (!canLoadInBrowser() || !manifestData) return;

  if (manifestData.backdrops && typeof manifestData.backdrops === "object") {
    for (const id of Object.keys(manifestData.backdrops)) {
      loadBackdropById(id, "low");
    }
  }
  if (manifestData.vistas && typeof manifestData.vistas === "object") {
    for (const id of Object.keys(manifestData.vistas)) {
      loadVistaById(id, "low");
    }
  }
  if (manifestData.characters && typeof manifestData.characters === "object") {
    for (const charId of Object.keys(manifestData.characters)) {
      loadCharacterById(charId, "low");
    }
  }
  updateReadyFlag();
}

function maybeScheduleDeferred() {
  if (!canLoadInBrowser() || !manifestData || deferredScheduled) return;
  const activeState = getOffice25DSceneLoadState();
  if (!activeState.ready) return;

  if (graceTimer) {
    clearTimeout(graceTimer);
    graceTimer = null;
  }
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
  if (!canLoadInBrowser() || (!activeThemeId && !activeVistaId && activeCharIds.size === 0)) return;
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

function ingestManifest(data) {
  lastNetworkProgressAt = nowMsSafe();
  if (!data || typeof data !== "object") {
    manifestSettled = true;
    updateReadyFlag();
    notifyListeners();
    return;
  }

  manifestData = data;
  manifestSettled = true;

  // Pre-register character metadata records without kicking off unused sheet downloads yet.
  if (data.characters && typeof data.characters === "object") {
    for (const [charId, entry] of Object.entries(data.characters)) {
      if (entry && typeof entry === "object") {
        ensureCharRecord(charId, entry);
      }
    }
  }

  const hasExplicitScene = Boolean(activeThemeId || activeVistaId || activeCharIds.size > 0);

  // 1. Active theme backdrop + active exterior vista (deduplicated against zero-waterfall speculative fetches)
  if (activeThemeId) {
    loadBackdropById(activeThemeId, "high");
  }
  if (activeVistaId) {
    loadVistaById(activeVistaId, "high");
  }

  // 2. Active characters currently in the scene (walk + actions + masks) BEFORE decorative props!
  if (activeCharIds.size > 0) {
    for (const charId of activeCharIds) {
      loadCharacterById(charId, "high");
    }
  }

  // 3. All 5 zone floor rugs (high priority for complete room framing)
  if (data.rugs && typeof data.rugs === "object") {
    for (const [id, entry] of Object.entries(data.rugs)) {
      const src = typeof entry === "string" ? entry : entry?.src;
      loadImage(src, (img) => {
        rugsMap.set(id, img);
      }, "high");
    }
  }

  // 4. All 34 layered furniture & props (high priority)
  if (data.props && typeof data.props === "object") {
    for (const [id, entry] of Object.entries(data.props)) {
      const metaObj = typeof entry === "string" ? { src: entry } : entry;
      loadImage(metaObj?.src, (img) => {
        propsMap.set(id, {
          img,
          meta: normalizePropMeta(metaObj, img),
        });
      }, "high");
    }
  }

  // If initialized standalone without an active scene hint, queue remaining assets directly
  if (!hasExplicitScene) {
    queueDeferredAssets();
  }

  updateReadyFlag();
  maybeScheduleDeferred();
  rescheduleActiveGraceTimer();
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

/**
 * Zero-waterfall scene prioritizer.
 * Immediately starts fetching the active theme's backdrop + exterior vista in parallel with
 * `manifest.json` using deterministic URLs & `fetchPriority = "high"`, and prioritizes ONLY
 * active scene characters while deferring unused themes/characters until after `ready: true`.
 */
export function prioritizeOffice25DScene({ themeId, vistaId, charIds } = {}) {
  if (!canLoadInBrowser()) return;

  if (!started) initOffice25DAssets();

  const now = nowMsSafe();
  const cleanTheme = stripPrefix(themeId, "backdrop_");
  const cleanVista = stripPrefix(vistaId, "vista_");
  if (cleanTheme) activeThemeId = cleanTheme;
  if (cleanVista) activeVistaId = cleanVista;

  const sceneKey = `${activeThemeId}|${activeVistaId}`;
  let addedAnyNewChar = false;
  if (Array.isArray(charIds)) {
    for (let i = 0; i < charIds.length; i++) {
      const cid = charIds[i];
      if (typeof cid === "string" && cid) {
        if (!activeCharIds.has(cid)) {
          activeCharIds.add(cid);
          addedAnyNewChar = true;
        }
        if (!charFirstRequestedAt.has(cid)) {
          charFirstRequestedAt.set(cid, now);
        }
      }
    }
  }
  if (addedAnyNewChar) {
    lastNetworkProgressAt = Math.max(lastNetworkProgressAt, now);
  }

  // Speculatively start active backdrop, vista, AND active characters IMMEDIATELY in parallel with manifest.json!
  if (activeThemeId) loadBackdropById(activeThemeId, "high");
  if (activeVistaId) loadVistaById(activeVistaId, "high");
  if (Array.isArray(charIds)) {
    for (let i = 0; i < charIds.length; i++) {
      const cid = charIds[i];
      if (typeof cid === "string" && cid) {
        loadCharacterById(cid, "high");
      }
    }
  } else {
    for (const cid of activeCharIds) {
      loadCharacterById(cid, "high");
    }
  }

  const currentState = getOffice25DSceneLoadState({
    themeId: activeThemeId,
    vistaId: activeVistaId,
    charIds: Array.isArray(charIds) ? charIds : undefined,
  });
  if (!currentState.ready) {
    scheduleGraceTimerForScene(sceneKey);
  } else {
    maybeScheduleDeferred();
  }
}

function collectRequiredUrlsForScene(themeId, vistaId, charIds) {
  const urls = new Set();
  const backdropUrl = resolveBackdropUrl(themeId);
  if (backdropUrl) urls.add(backdropUrl);
  const vistaUrl = resolveVistaUrl(vistaId);
  if (vistaUrl) urls.add(vistaUrl);

  for (let i = 0; i < charIds.length; i++) {
    const cid = charIds[i];
    if (typeof cid !== "string" || !cid) continue;
    const { walkSrc, walkMaskSrc, actionsSrc, actionsMaskSrc } = resolveCharSrcsById(cid);
    if (walkSrc) urls.add(resolveAssetUrl(walkSrc));
    if (walkMaskSrc) urls.add(resolveAssetUrl(walkMaskSrc));
    if (actionsSrc) urls.add(resolveAssetUrl(actionsSrc));
    if (actionsMaskSrc) urls.add(resolveAssetUrl(actionsMaskSrc));
  }

  if (manifestData) {
    if (manifestData.rugs && typeof manifestData.rugs === "object") {
      for (const entry of Object.values(manifestData.rugs)) {
        const u = resolveAssetUrl(typeof entry === "string" ? entry : entry?.src);
        if (u) urls.add(u);
      }
    }
    if (manifestData.props && typeof manifestData.props === "object") {
      for (const entry of Object.values(manifestData.props)) {
        const u = resolveAssetUrl(typeof entry === "string" ? entry : entry?.src);
        if (u) urls.add(u);
      }
    }
  }
  return urls;
}

/**
 * Inspect active-scene readiness: `{ ready, loaded, total, pct, timedOut }`.
 * In Node (`typeof Image === "undefined"`), immediately returns `{ ready: true, ... }`.
 */
export function getOffice25DSceneLoadState({ themeId, vistaId, charIds } = {}) {
  if (!canLoadInBrowser()) {
    return { ready: true, loaded: 0, total: 0, pct: 100, timedOut: false };
  }

  const effTheme = stripPrefix(themeId || activeThemeId, "backdrop_");
  const effVista = stripPrefix(vistaId || activeVistaId, "vista_");
  const effChars = Array.isArray(charIds) ? charIds : [...activeCharIds];
  const sceneKey = `${effTheme}|${effVista}`;

  const requiredUrls = collectRequiredUrlsForScene(effTheme, effVista, effChars);
  let settledUrls = 0;
  for (const url of requiredUrls) {
    const st = imageStates.get(url);
    if (st && (st.state === "loaded" || st.state === "failed")) {
      settledUrls++;
    }
  }

  const manifestStep = manifestSettled ? 1 : 0;
  const estimatedPending = manifestSettled ? 0 : ESTIMATED_RUGS_AND_PROPS;
  const total = requiredUrls.size + 1 + estimatedPending;
  const loaded = settledUrls + manifestStep;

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
  if (!reqAt) {
    reqAt = now;
    charFirstRequestedAt.set(charId, now);
    activeCharIds.add(charId);
    loadCharacterById(charId, "high");
  } else if (!entry || (!entry.walkStarted && !entry.actionsStarted)) {
    loadCharacterById(charId, "high");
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

  let tintedWalk = entry.walkImg;
  let tintedActions = entry.actionsImg;
  try {
    if (hasWalkMask) {
      tintedWalk = recolorCanvasWithMask(entry.walkImg, entry.walkMaskImg, normHex) || entry.walkImg;
    }
    if (hasActionsMask) {
      tintedActions = recolorCanvasWithMask(entry.actionsImg, entry.actionsMaskImg, normHex) || entry.actionsImg;
    }
  } catch {
    return entry;
  }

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
