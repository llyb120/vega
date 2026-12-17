/* global __VEGA_BUILD_VERSION__, __VEGA_BUILD_TIME__ */

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

/**
 * Format a build timestamp in Beijing time (UTC+8) into a compact YYMMDDHHmmss
 * version label (e.g. "261217214042") and a human-readable tooltip string.
 * @param {Date | number | string} [input]
 */
export function formatBuildMeta(input = new Date()) {
  let ms;
  if (input instanceof Date) {
    ms = input.getTime();
  } else if (typeof input === "number") {
    ms = input;
  } else if (typeof input === "string" && input.trim()) {
    const numeric = Number(input);
    ms = Number.isFinite(numeric) ? numeric : Date.parse(input);
  } else {
    ms = Date.now();
  }
  if (!Number.isFinite(ms)) ms = Date.now();
  const d = new Date(ms + BEIJING_OFFSET_MS);
  const yyyy = d.getUTCFullYear();
  const yy = String(yyyy % 100).padStart(2, "0");
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const min = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  const version = `${yy}${mm}${dd}${hh}${min}${ss}`;
  const timestamp = `${yyyy}-${mm}-${dd} ${hh}:${min}:${ss}`;
  return {
    version,
    timestamp,
    title: `构建时间 ${timestamp}`,
  };
}

/**
 * Append the build version to an HTML document `<title>` element if present.
 * @param {string} html
 * @param {string} version
 */
export function injectHtmlTitleVersion(html, version) {
  if (!version) return html;
  return html.replace(/(<title\b[^>]*>)([\s\S]*?)(<\/title>)/i, (match, open, title, close) => {
    const trimmed = title.trim();
    if (!trimmed) return `${open}${version}${close}`;
    if (trimmed.includes(version)) return match;
    return `${open}${trimmed} · ${version}${close}`;
  });
}

export const BUILD_VERSION =
  typeof __VEGA_BUILD_VERSION__ === "string" ? __VEGA_BUILD_VERSION__ : "";

export const BUILD_TIME =
  typeof __VEGA_BUILD_TIME__ === "string" ? __VEGA_BUILD_TIME__ : "";

export const BUILD_TITLE = BUILD_TIME ? `构建时间 ${BUILD_TIME}` : "";
