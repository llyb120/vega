// Pure archive reference conventions shared by report rendering and revision continuity.
/** Chrome/desktop/UI-polish screenshot basename: <32-hex>[-n].webp, live-<tag>-n.webp, appuse-<...>.jpg, or ui-(cap|diff|sample)-<...>.png */
const SCREENSHOT_NAME = /^(?:[a-f\d]{32}(?:-\d+)?|live-[\w-]+|appuse-[\w.-]+|ui-(?:cap|diff|sample)-[\w.-]+)\.(?:webp|png|jpe?g)$/i;
const ROOT_FILE_BUCKETS = new Set(["employees", "users", "views", "groups", "avatars", "skills", "html-previews", "blobs", "keys"]);
const EMPLOYEE_ID_SEG = /^e[a-f\d]{32}$/i;
/** Delimiters around a standalone archive URL / screenshot name in report prose. */
const BEFORE = "(^|[\\s：:，、,（【])";
const AFTER = "(?=$|[\\s，。；！？、）】]|[.,;!?](?=\\s|$))";

// Hoisted module-level regexes so renderInline() never compiles new RegExp instances per line.
const ARCHIVE_CORE_PATTERN =
  `(?:\\/api\\/blobs\\/|sqlite:blob\\/)?blob-[a-f\\d]{32}` +
  `|\\/api\\/files\\/(?:[\\w.%-]+\\/)*[\\w.%-]+\\.(?:webp|png|jpe?g|gif|bmp)` +
  `|(?:[A-Za-z]:)?(?:\\/[\\w.-]+)+\\/(?:employees|users|views|groups)\\/(?:[\\w.-]+\\/)+[\\w.-]+\\.(?:webp|png|jpe?g|gif|bmp)`;
export const ARCHIVE_URL_RE = new RegExp(`${BEFORE}(${ARCHIVE_CORE_PATTERN})${AFTER}`, "gi");
export const ARCHIVE_URL_WITH_BASE_RE = new RegExp(
  `${BEFORE}(${ARCHIVE_CORE_PATTERN}|(?:(?:\\.{3}|…)\\/)?(?:[a-f\\d]{32}(?:-\\d+)?|live-[\\w-]+)\\.(?:webp|png|jpe?g))${AFTER}`,
  "gi",
);

function baseEmployeeSegment(archiveBase) {
  if (!archiveBase) return "";
  const match = /^\/api\/(?:[\w.~%-]+\/)*?(?:debug\/)?files\/employees\/([^/?#]+)\//.exec(String(archiveBase));
  return match ? match[1] : "";
}

/** Repair task file URLs where `employees/` was omitted after `files/` (e.g. `/api/files/<employeeId>/<taskId>/<shot>`). */
export function normalizeLocalArchiveURL(url, archiveBase) {
  const value = String(url || "");
  const match = /^(\/api\/(?:[\w.~%-]+\/)*?(?:debug\/)?files\/)([^?#]+)(.*)$/.exec(value);
  if (!match) return value;
  const [, prefix, rawRest, suffix] = match;
  if (rawRest.startsWith("/") || rawRest.includes("//")) return value;
  const parts = rawRest.split("/").filter(Boolean);
  if (parts.length < 3 || parts.some((seg) => seg === "." || seg === "..")) return value;
  let first = parts[0];
  try { first = decodeURIComponent(first); } catch { return value; }
  if (ROOT_FILE_BUCKETS.has(first)) return value;
  const baseEmp = baseEmployeeSegment(archiveBase);
  if ((baseEmp && parts[0] === baseEmp) || EMPLOYEE_ID_SEG.test(first)) {
    return `${prefix}employees/${parts.join("/")}${suffix}`;
  }
  return value;
}

/** Absolute or relative disk path under the files tree → /api/files/… */
export function archivePathURL(value) {
  const normalized = String(value || "").replace(/\\/g, "/");
  const match = normalized.match(/(?:^|\/)((?:employees|users|views|groups)\/(?:[\w.-]+\/)+[\w.-]+\.(?:webp|png|jpe?g|gif|bmp))$/i);
  if (!match || /(^|\/)\.\.?(\/|$)/.test(match[1])) return;
  return "/api/files/" + match[1].split("/").map(encodeURIComponent).join("/");
}

/** Task/session-scoped Chrome screenshot filename (optionally prefixed with .../ or …/) → /api/files/… */
export function taskScreenshotURL(value,archiveBase) {
  if (!archiveBase) return;
  const bare = String(value || "").replace(/^(?:\.{3}|…)\//, "");
  if (!SCREENSHOT_NAME.test(bare) || bare.includes("..")) return;
  const base = String(archiveBase).replace(/\/+$/, "");
  if (/^\/api\/files\/(?:[\w.%-]+\/)+[\w.%-]+$/i.test(base)) return `${base}/${encodeURIComponent(bare)}`;
}

/** Inline-code archive screenshot path (/api/files/...jpg, /data/files/employees/...jpg, or task-scoped 32-hex / .../32-hex). */
export function inlineArchiveImage(code,archiveBase) {
  const trimmed = String(code || "").trim();
  if (!trimmed || /\s/.test(trimmed)) return;
  const value = normalizeLocalArchiveURL(trimmed,archiveBase);
  const raw = /^\/api\/(?:debug\/)?files\/(?:[\w.%-]+\/)*[\w.%-]+\.(?:webp|png|jpe?g|gif|bmp)$/i.test(value) && !/(^|\/)\.\.?(\/|$)/.test(value.replace(/^\/api\/(?:debug\/)?files\//, ""))
    ? value
    : archivePathURL(value) || taskScreenshotURL(value,archiveBase);
  return raw;
}
