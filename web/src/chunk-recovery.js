const RELOAD_STAMP_KEY = "vega:chunk-reload-at";
const RELOAD_COOLDOWN_MS = 15_000;

const CHUNK_ERROR_RE =
  /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS for|Loading (?:CSS )?chunk [\w-]+ failed/i;

let suppressCount = 0;

export function isChunkLoadError(error) {
  if (!error) return false;
  if (error.name === "ChunkLoadError") return true;
  const msg = typeof error === "string" ? error : String(error.message || "");
  return CHUNK_ERROR_RE.test(msg);
}

export function formatChunkLoadError(error) {
  if (isChunkLoadError(error)) return "前端资源已更新或加载失败，请刷新页面后重试";
  return error?.message || String(error);
}

/**
 * Run an optional dynamic import that has its own graceful fallback (e.g. fflate -> zipStoreSync)
 * without triggering a full-page stale-chunk reload if the hashed chunk 404s after a deploy.
 */
export async function withSuppressedChunkReload(fn) {
  suppressCount++;
  try {
    return await fn();
  } finally {
    suppressCount = Math.max(0, suppressCount - 1);
  }
}

/**
 * @typedef {{ getItem?: (key: string) => string | null; setItem?: (key: string, value: string) => void }} StorageLike
 * @typedef {{ addEventListener?: (type: string, fn: (ev: any) => void) => void; removeEventListener?: (type: string, fn: (ev: any) => void) => void }} EventTargetLike
 * @typedef {{ storage?: StorageLike | null; reload?: () => any; now?: () => number; cooldownMs?: number }} ChunkReloadOptions
 */

/** @param {ChunkReloadOptions} [opts] */
export function tryReloadForChunkError(opts = {}) {
  const {
    storage = typeof sessionStorage !== "undefined" ? sessionStorage : null,
    reload = () => typeof location !== "undefined" && location.reload(),
    now = () => Date.now(),
    cooldownMs = RELOAD_COOLDOWN_MS,
  } = opts;
  if (suppressCount > 0) return false;
  const ts = now();
  try {
    const prev = Number(storage?.getItem?.(RELOAD_STAMP_KEY) || 0);
    if (Number.isFinite(prev) && prev > 0 && ts - prev < cooldownMs) return false;
    storage?.setItem?.(RELOAD_STAMP_KEY, String(ts));
  } catch {
    // Avoid infinite reload loops when storage cannot be written.
    return false;
  }
  reload();
  return true;
}

/**
 * @param {EventTargetLike | null} [target]
 * @param {ChunkReloadOptions} [reloadOpts]
 */
export function initChunkRecovery(target = typeof window !== "undefined" ? window : null, reloadOpts) {
  if (!target?.addEventListener) return () => {};
  const onPreloadError = (event) => {
    if (suppressCount > 0) return;
    if (tryReloadForChunkError(reloadOpts)) {
      event?.preventDefault?.();
    }
  };
  const onUnhandledRejection = (event) => {
    if (suppressCount > 0 || !isChunkLoadError(event?.reason)) return;
    if (tryReloadForChunkError(reloadOpts)) {
      event?.preventDefault?.();
    }
  };
  target.addEventListener("vite:preloadError", onPreloadError);
  target.addEventListener("unhandledrejection", onUnhandledRejection);
  return () => {
    target.removeEventListener("vite:preloadError", onPreloadError);
    target.removeEventListener("unhandledrejection", onUnhandledRejection);
  };
}
