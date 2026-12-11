import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve, dirname, basename, join } from "node:path";
import { assert } from "./util";
export async function readPath(cwd: string, input: string, fs = { stat }, home = homedir()) {
  let value = input.trim().replace(/^@/, "");
  if (value === "~" || /^~[\\/]/.test(value))
    value = join(home, value.slice(2));
  const first = resolve(cwd, value),
    name = basename(first),
    variants = [
      first,
      ...[
        name.replace(/[‘’]/g, "'"),
        name.replace(/ (AM|PM)/g, "\u202f$1"),
      ].map((v) => join(dirname(first), v)),
    ];
  for (const path of new Set(variants)) {
    try {
      if ((await fs.stat(path)).isFile()) return path;
    } catch (e: any) {
      if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e;
    }
  }
  let hasCrdownload = false;
  try {
    hasCrdownload = (await fs.stat(first + ".crdownload")).isFile();
  } catch (e: any) {
    if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") throw e;
  }
  if (hasCrdownload) {
    throw Error(
      `File not found (download still in progress: ${input}.crdownload exists, not finalized yet). Wait for state=complete in browser_debug(kind="downloads") instead of switching execution target.`,
    );
  }
  throw Error("File not found: " + input);
}
export function textSlice(content: string, offset = 1, limit = 2000, maxBytes = 50 * 1024) {
  assert(
    Number.isInteger(offset) &&
      offset >= 1 &&
      Number.isInteger(limit) &&
      limit >= 1 &&
      limit <= 20000,
    "Invalid offset/limit",
  );
  const lines = content.split(/\r?\n/);
  assert(
    offset <= lines.length,
    `Offset ${offset} is beyond end of file (${lines.length} lines total)`,
  );
  const selected: string[] = [];
  let bytes = 0;
  const end = Math.min(lines.length, offset - 1 + limit, offset - 1 + 2000);
  for (let at = offset - 1; at < end; at++) {
    const line = `${at + 1}|${lines[at]}`,
      size = Buffer.byteLength(line) + 1;
    if (bytes + size > maxBytes) break;
    selected.push(line);
    bytes += size;
  }
  if (!selected.length)
    return {
      text: `[Line ${offset} exceeds ${Math.round(maxBytes / 1024)}KiB. Use bounded shell extraction; no line was skipped.]`,
      firstLineExceedsLimit: true,
      truncated: true,
      hasMore: true,
      nextOffset: offset,
      totalLines: lines.length,
    };
  const nextOffset = offset + selected.length;
  return {
    text: selected.join("\n"),
    hasMore: nextOffset <= lines.length,
    nextOffset,
    totalLines: lines.length,
    truncated: nextOffset - 1 < end,
  };
}

export type ReadRange = { offset: number; limit?: number };

/** Read multiple non-contiguous line slices of one UTF-8 text file in a single call (eliminates `sed -n` scripts). */
export function textMultiSlice(content: string, ranges: ReadRange[], maxBytes = 50 * 1024) {
  assert(Array.isArray(ranges) && ranges.length >= 1 && ranges.length <= 20, "ranges must contain 1–20 slices");
  const lines = content.split(/\r?\n/);
  const blocks: string[] = [];
  const slices: Array<{ offset: number; endLine: number; truncated: boolean }> = [];
  let bytes = 0;
  let truncated = false;
  for (const r of ranges) {
    assert(r && typeof r === "object", "Invalid range entry");
    const offset = r.offset;
    const limit = r.limit ?? 200;
    assert(
      Number.isInteger(offset) && offset >= 1 && Number.isInteger(limit) && limit >= 1 && limit <= 20000,
      "Invalid range offset/limit",
    );
    assert(offset <= lines.length, `Offset ${offset} is beyond end of file (${lines.length} lines total)`);
    const end = Math.min(lines.length, offset - 1 + limit, offset - 1 + 2000);
    const header = ranges.length > 1 ? `--- lines ${offset}-${end} ---` : "";
    const chunk: string[] = [];
    if (header) {
      const hSize = Buffer.byteLength(header) + 1;
      if (bytes + hSize > maxBytes && blocks.length > 0) {
        truncated = true;
        break;
      }
      chunk.push(header);
      bytes += hSize;
    }
    let lastIncluded = offset - 1;
    let sliceTruncated = false;
    for (let at = offset - 1; at < end; at++) {
      const line = `${at + 1}|${lines[at]}`;
      const size = Buffer.byteLength(line) + 1;
      if (bytes + size > maxBytes && (chunk.length > (header ? 1 : 0) || blocks.length > 0)) {
        sliceTruncated = true;
        truncated = true;
        break;
      }
      chunk.push(line);
      bytes += size;
      lastIncluded = at + 1;
    }
    if (lastIncluded >= offset) {
      blocks.push(chunk.join("\n"));
      slices.push({ offset, endLine: lastIncluded, truncated: sliceTruncated });
    }
    if (truncated) break;
  }
  return {
    text: blocks.join("\n\n"),
    slices,
    totalLines: lines.length,
    truncated,
  };
}

/** Archive lines longer than this are split across consecutive numbered lines. */
export const ARCHIVE_WRAP = 2000;
/**
 * A SQLite archive (observation, tool output) as numbered pretty-JSON lines, paged like a text file.
 * Pages stay under ~12KiB so the JSON-escaped page fits one tool result (32KiB) and is never clipped.
 */
export function archiveSlice(value: unknown, offset?: number, limit?: number) {
  const lines = JSON.stringify(value, null, 1).split("\n").flatMap((line) => {
    const parts: string[] = [];
    for (let at = 0; at < line.length; at += ARCHIVE_WRAP) parts.push(line.slice(at, at + ARCHIVE_WRAP));
    return parts.length ? parts : [""];
  });
  return { ...textSlice(lines.join("\n"), offset, limit, 12 * 1024), wrappedAt: ARCHIVE_WRAP };
}

/** Format a single-range `textSlice` result into Nova Lyra plain text with continuation hint. */
export function formatReadText(
  slice: ReturnType<typeof textSlice>,
  offset = 1,
  maxBytes = 50 * 1024,
): string {
  if ((slice as any).firstLineExceedsLimit || !slice.hasMore) return slice.text;
  const startLine = Math.max(1, offset);
  const endLine = slice.nextOffset - 1;
  if (slice.truncated) {
    return `${slice.text}\n\n[Showing lines ${startLine}-${endLine} of ${slice.totalLines} (${Math.round(maxBytes / 1024)}KB limit). Use offset=${slice.nextOffset} to continue.]`;
  }
  return `${slice.text}\n\n[${slice.totalLines - endLine} more lines in file. Use offset=${slice.nextOffset} to continue.]`;
}

/** Format a multi-range `textMultiSlice` result into plain text. */
export function formatMultiReadText(multi: ReturnType<typeof textMultiSlice>, maxBytes = 50 * 1024): string {
  if (!multi.truncated) return multi.text;
  return `${multi.text}\n\n[Output truncated at ${Math.round(maxBytes / 1024)}KB limit (${multi.totalLines} lines total).]`;
}
