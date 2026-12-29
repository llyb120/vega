import { inflateSync } from "fflate";

// Only this case means a sniffed ZIP should fall back to its non-workbook
// reader. An invalid sheet, malformed workbook or failed source read must surface.
export class NotWorkbookArchive extends Error {
  constructor() { super("ZIP archive is not an .xlsx workbook (missing xl/workbook.xml)"); }
}

export interface XlsxImageRef {
  row: number; // 1-based; 0 means sheet-level / unanchored
  col: number; // 1-based; 0 means sheet-level / unanchored
  cellRef: string; // e.g. "C18" or "sheet"
  mediaPath: string; // normalized zip path, e.g. "xl/media/image1.png"
  source: "drawing" | "dispimg" | "richdata" | "unanchored";
  name?: string;
}

export interface XlsxRow {
  row: number; // 1-based Excel row number
  cells: Map<number, string>; // 1-based col -> text
}

export interface XlsxSheet {
  index: number; // 1-based sheet index
  name: string;
  hidden: boolean;
  loaded?: boolean; // false when skipped because a different `sheet` was requested
  maxRow: number;
  maxCol: number;
  rows: XlsxRow[];
  images: XlsxImageRef[];
  merges: string[];
}

export interface XlsxMediaEntry {
  path: string;
  mime: string;
  data: Uint8Array;
}

export interface XlsxWorkbook {
  sheets: XlsxSheet[];
  media: Map<string, XlsxMediaEntry>;
  unanchoredMedia: string[];
  warnings: string[];
  mediaDeferred?: boolean;
}

export interface XlsxByteSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface ParseXlsxOptions {
  sheet?: string;
  maxExtractedBytes?: number;
  maxMediaItems?: number;
}

const MAX_ZIP_ENTRIES = 20_000;
const MAX_ZIP_CD_BYTES = 64 << 20;
const MAX_ZIP_ENTRY_BYTES = 48 << 20;
const MAX_EXTRACTED_TOTAL_BYTES = 160 << 20;
const MAX_MEDIA_ITEMS = 500;
const ZIP_SPAN_GAP_BYTES = 256 << 10;
const ZIP_SPAN_MAX_BYTES = 16 << 20;
const ZIP_LOCAL_EXTRA_SLACK = 512;

export function createBufferXlsxSource(data: Uint8Array): XlsxByteSource {
  return {
    size: data.byteLength,
    async read(offset: number, length: number): Promise<Uint8Array> {
      const start = Math.max(0, Math.min(data.byteLength, offset));
      const end = Math.max(start, Math.min(data.byteLength, start + length));
      return data.subarray(start, end);
    },
  };
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jfif: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  tif: "image/tiff",
  tiff: "image/tiff",
};

/** Quick check for ZIP/OOXML magic header (PK\x03\x04). */
export function isZipBuffer(data: Uint8Array): boolean {
  return data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04;
}

export function isXlsxExtension(ext: string): boolean {
  const lower = ext.toLowerCase();
  return lower === ".xlsx" || lower === ".xlsm";
}

export function colToLetters(col: number): string {
  if (!Number.isInteger(col) || col < 1) return "";
  let n = col;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function lettersToCol(letters: string): number {
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    const code = letters.charCodeAt(i);
    if (code >= 65 && code <= 90) col = col * 26 + (code - 64);
    else if (code >= 97 && code <= 122) col = col * 26 + (code - 96);
    else return 0;
  }
  return col;
}

export function parseCellRef(ref: string): { row: number; col: number } | null {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(ref.trim());
  if (!m) return null;
  const col = lettersToCol(m[1]);
  const row = Number(m[2]);
  if (!col || !Number.isInteger(row) || row < 1) return null;
  return { row, col };
}

function normZipPath(p: string): string {
  const parts = p.replace(/\\/g, "/").replace(/^\/+/, "").split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

function resolveRelTarget(baseFilePath: string, target: string): string {
  const cleanTarget = target.replace(/\\/g, "/").trim();
  if (!cleanTarget) return "";
  if (cleanTarget.startsWith("/")) return normZipPath(cleanTarget.slice(1));
  const slash = baseFilePath.lastIndexOf("/");
  const baseDir = slash >= 0 ? baseFilePath.slice(0, slash + 1) : "";
  return normZipPath(baseDir + cleanTarget);
}

function relsPathFor(partPath: string): string {
  const norm = normZipPath(partPath);
  const slash = norm.lastIndexOf("/");
  if (slash < 0) return `_rels/${norm}.rels`;
  return `${norm.slice(0, slash)}/_rels/${norm.slice(slash + 1)}.rels`;
}

function decodeXmlEntities(input: string): string {
  if (!input) return "";
  let text = input.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (full, ent: string) => {
    switch (ent) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        const cp = ent.startsWith("#x") || ent.startsWith("#X")
          ? parseInt(ent.slice(2), 16)
          : parseInt(ent.slice(1), 10);
        if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return full;
        try {
          return String.fromCodePoint(cp);
        } catch {
          return full;
        }
      }
    }
  });
  // Excel escapes control chars like _x000A_ / _x000D_ inside sharedStrings
  if (text.includes("_x00")) {
    text = text.replace(/_x([0-9A-Fa-f]{4})_/g, (full, hex: string) => {
      const code = parseInt(hex, 16);
      if (code === 0x0a) return "\n";
      if (code === 0x0d) return "";
      if (code === 0x09) return "\t";
      return full;
    });
  }
  return text;
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    const key = m[1];
    const val = decodeXmlEntities(m[2] ?? m[3] ?? "");
    attrs[key] = val;
    const colon = key.indexOf(":");
    if (colon >= 0) {
      const local = key.slice(colon + 1);
      if (!(local in attrs)) attrs[local] = val;
    }
  }
  return attrs;
}

function extractTextTags(xml: string): string {
  // Strip ruby phonetic runs (<rPh>...</rPh>) so CJK phonetic annotations are not duplicated.
  const cleaned = xml.includes("rPh")
    ? xml.replace(/<(?:\w+:)?rPh\b[^>]*>[\s\S]*?<\/(?:\w+:)?rPh>/g, "")
    : xml;
  const parts: string[] = [];
  const re = /<(?:\w+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned))) {
    parts.push(decodeXmlEntities(m[1]));
  }
  return parts.join("");
}

function parseRels(xml: string, basePartPath: string): Map<string, { target: string; type: string }> {
  const map = new Map<string, { target: string; type: string }>();
  const re = /<(?:\w+:)?Relationship\b([^>]*?)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const attrs = parseAttrs(m[1]);
    const id = attrs.Id || attrs.id;
    const target = attrs.Target || attrs.target;
    const type = attrs.Type || attrs.type || "";
    const mode = attrs.TargetMode || "";
    if (!id || !target || mode.toLowerCase() === "external") continue;
    map.set(id, { target: resolveRelTarget(basePartPath, target), type });
  }
  return map;
}

function parseDateStyleIndices(stylesXml: string): Set<number> {
  const dateXfIndices = new Set<number>();
  if (!stylesXml) return dateXfIndices;

  const customDateFmtIds = new Set<number>();
  const fmtRe = /<(?:\w+:)?numFmt\b([^>]*?)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = fmtRe.exec(stylesXml))) {
    const attrs = parseAttrs(m[1]);
    const id = Number(attrs.numFmtId);
    const code = (attrs.formatCode || "")
      .replace(/"[^"]*"/g, "")
      .replace(/\[[^\]]*\]/g, "")
      .toLowerCase();
    if (Number.isInteger(id) && /[ymd]/.test(code) && !/^[#0.,e%?\s+-]+$/.test(code)) {
      customDateFmtIds.add(id);
    }
  }

  const cellXfsMatch = /<(?:\w+:)?cellXfs\b[^>]*>([\s\S]*?)<\/(?:\w+:)?cellXfs>/.exec(stylesXml);
  if (!cellXfsMatch) return dateXfIndices;

  const xfRe = /<(?:\w+:)?xf\b([^>]*?)(?:\/>|>[\s\S]*?<\/(?:\w+:)?xf>)/g;
  let idx = 0;
  while ((m = xfRe.exec(cellXfsMatch[1]))) {
    const attrs = parseAttrs(m[1]);
    const fmtId = Number(attrs.numFmtId);
    const isBuiltInDate =
      (fmtId >= 14 && fmtId <= 22) ||
      (fmtId >= 45 && fmtId <= 47) ||
      fmtId === 27 ||
      fmtId === 30 ||
      fmtId === 36 ||
      fmtId === 50 ||
      fmtId === 57;
    if (Number.isInteger(fmtId) && (isBuiltInDate || customDateFmtIds.has(fmtId))) {
      dateXfIndices.add(idx);
    }
    idx++;
  }
  return dateXfIndices;
}

function formatExcelDate(serial: number, date1904: boolean): string | null {
  if (!Number.isFinite(serial) || serial < 1 || serial > 2958465) return null;
  const baseEpoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const wholeDays = Math.floor(serial);
  const frac = serial - wholeDays;
  const ms = baseEpoch + wholeDays * 86400_000 + Math.round(frac * 86400_000);
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  if (frac > 0.0001) {
    const hh = String(d.getUTCHours()).padStart(2, "0");
    const mi = String(d.getUTCMinutes()).padStart(2, "0");
    const ss = String(d.getUTCSeconds()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
  }
  return `${yyyy}-${mm}-${dd}`;
}

function parseSharedStrings(xml: string): string[] {
  const out: string[] = [];
  if (!xml) return out;
  const re = /<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    out.push(extractTextTags(m[1]));
  }
  return out;
}

function parseComments(xml: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!xml) return out;
  const re = /<(?:\w+:)?comment\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?comment>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const attrs = parseAttrs(m[1]);
    const ref = attrs.ref?.toUpperCase();
    if (!ref) continue;
    const text = extractTextTags(m[2]).replace(/\s+/g, " ").trim();
    if (text) out.set(ref, text);
  }
  return out;
}

/** Parse WPS / Tencent Docs `xl/cellimages.xml` -> Map<imageId, mediaPath>. */
function parseCellImages(
  cellImagesXml: string,
  cellImagesRels: Map<string, { target: string; type: string }>,
): Map<string, string> {
  const out = new Map<string, string>();
  if (!cellImagesXml || !cellImagesRels.size) return out;
  const re = /<(?:\w+:)?cellImage\b[^>]*>([\s\S]*?)<\/(?:\w+:)?cellImage>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cellImagesXml))) {
    const block = m[1];
    const cNvPr = /<(?:\w+:)?cNvPr\b([^>]*?)\/?>/.exec(block);
    const blip = /<(?:\w+:)?blip\b([^>]*?)\/?>/.exec(block);
    if (!cNvPr || !blip) continue;
    const cAttrs = parseAttrs(cNvPr[1]);
    const bAttrs = parseAttrs(blip[1]);
    const imgId = cAttrs.name || cAttrs.id || "";
    const rId = bAttrs.embed || bAttrs["r:embed"] || bAttrs.link || "";
    const rel = rId ? cellImagesRels.get(rId) : undefined;
    if (imgId && rel?.target) {
      out.set(imgId, rel.target);
    }
  }
  return out;
}

/** Parse Microsoft 365 RichData cell images: vm (1-based) -> mediaPath. */
function parseRichDataImages(
  getText: (path: string) => string,
  getRels: (path: string) => Map<string, { target: string; type: string }>,
): Map<number, string> {
  const vmToMedia = new Map<number, string>();
  const metadataXml = getText("xl/metadata.xml");
  const richValueXml = getText("xl/richData/rdrichvalue.xml");
  const richValueRelXml = getText("xl/richData/richValueRel.xml");
  if (!metadataXml || !richValueXml || !richValueRelXml) return vmToMedia;

  const rels = getRels("xl/richData/richValueRel.xml");
  if (!rels.size) return vmToMedia;

  // Ordered list of <rel r:id="rIdN"/> inside richValueRel.xml -> mediaPath
  const relTargets: string[] = [];
  const relRe = /<(?:\w+:)?rel\b([^>]*?)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = relRe.exec(richValueRelXml))) {
    const attrs = parseAttrs(m[1]);
    const rId = attrs.id || attrs["r:id"] || "";
    const entry = rId ? rels.get(rId) : undefined;
    relTargets.push(entry?.target || "");
  }

  // Ordered list of <rv> inside rdrichvalue.xml -> first integer <v> that points to a valid image rel
  const rvMedia: string[] = [];
  const rvRe = /<(?:\w+:)?rv\b[^>]*>([\s\S]*?)<\/(?:\w+:)?rv>/g;
  while ((m = rvRe.exec(richValueXml))) {
    const vRe = /<(?:\w+:)?v\b[^>]*>([^<]*)<\/(?:\w+:)?v>/g;
    let found = "";
    let vm: RegExpExecArray | null;
    while ((vm = vRe.exec(m[1]))) {
      const idx = Number(vm[1].trim());
      if (Number.isInteger(idx) && idx >= 0 && idx < relTargets.length && relTargets[idx]) {
        found = relTargets[idx];
        break;
      }
    }
    rvMedia.push(found);
  }

  // valueMetadata <bk> entries (1-based index matches cell vm="N")
  const vmSection = /<(?:\w+:)?valueMetadata\b[^>]*>([\s\S]*?)<\/(?:\w+:)?valueMetadata>/.exec(metadataXml);
  if (!vmSection) return vmToMedia;
  const bkRe = /<(?:\w+:)?bk\b[^>]*>([\s\S]*?)<\/(?:\w+:)?bk>/g;
  let bkIndex = 0;
  while ((m = bkRe.exec(vmSection[1]))) {
    bkIndex++;
    const rc = /<(?:\w+:)?rc\b([^>]*?)\/?>/.exec(m[1]);
    if (!rc) continue;
    const attrs = parseAttrs(rc[1]);
    const rvIdx = Number(attrs.v);
    if (Number.isInteger(rvIdx) && rvIdx >= 0 && rvIdx < rvMedia.length && rvMedia[rvIdx]) {
      vmToMedia.set(bkIndex, rvMedia[rvIdx]);
    }
  }
  return vmToMedia;
}

/** Parse drawing XML (`twoCellAnchor` / `oneCellAnchor` / `absoluteAnchor`) -> anchored image refs. */
function parseDrawingImages(
  drawingXml: string,
  drawingRels: Map<string, { target: string; type: string }>,
): XlsxImageRef[] {
  const out: XlsxImageRef[] = [];
  if (!drawingXml || !drawingRels.size) return out;
  const anchorRe = /<(?:\w+:)?(twoCellAnchor|oneCellAnchor|absoluteAnchor)\b[^>]*>([\s\S]*?)<\/(?:\w+:)?\1>/g;
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(drawingXml))) {
    const kind = m[1];
    const block = m[2];
    let row = 0;
    let col = 0;
    if (kind !== "absoluteAnchor") {
      const fromMatch = /<(?:\w+:)?from\b[^>]*>([\s\S]*?)<\/(?:\w+:)?from>/.exec(block);
      if (fromMatch) {
        const colM = /<(?:\w+:)?col\b[^>]*>\s*(\d+)\s*<\/(?:\w+:)?col>/.exec(fromMatch[1]);
        const rowM = /<(?:\w+:)?row\b[^>]*>\s*(\d+)\s*<\/(?:\w+:)?row>/.exec(fromMatch[1]);
        if (colM && rowM) {
          col = Number(colM[1]) + 1;
          row = Number(rowM[1]) + 1;
        }
      }
    }
    const cNvPr = /<(?:\w+:)?cNvPr\b([^>]*?)\/?>/.exec(block);
    const name = cNvPr ? (parseAttrs(cNvPr[1]).descr || parseAttrs(cNvPr[1]).name || undefined) : undefined;
    // A group/anchor may contain one or more <blip> tags.
    const blipRe = /<(?:\w+:)?blip\b([^>]*?)\/?>/g;
    let bm: RegExpExecArray | null;
    while ((bm = blipRe.exec(block))) {
      const bAttrs = parseAttrs(bm[1]);
      const rId = bAttrs.embed || bAttrs["r:embed"] || bAttrs.link || "";
      const rel = rId ? drawingRels.get(rId) : undefined;
      if (!rel?.target) continue;
      out.push({
        row,
        col,
        cellRef: row > 0 && col > 0 ? `${colToLetters(col)}${row}` : "sheet",
        mediaPath: rel.target,
        source: "drawing",
        name,
      });
    }
  }
  return out;
}

function sniffImageMime(path: string, data: Uint8Array): string | null {
  if (data.length >= 4) {
    if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return "image/png";
    if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
    if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38) return "image/gif";
    if (
      data.length >= 12 &&
      data[0] === 0x52 &&
      data[1] === 0x49 &&
      data[2] === 0x46 &&
      data[3] === 0x46 &&
      data[8] === 0x57 &&
      data[9] === 0x45 &&
      data[10] === 0x42 &&
      data[11] === 0x50
    ) {
      return "image/webp";
    }
    if (data[0] === 0x42 && data[1] === 0x4d) return "image/bmp";
  }
  const dot = path.lastIndexOf(".");
  if (dot >= 0) {
    const ext = path.slice(dot + 1).toLowerCase();
    if (IMAGE_MIME_BY_EXT[ext]) return IMAGE_MIME_BY_EXT[ext];
  }
  return null;
}

function extractDispImgIds(text: string): string[] {
  if (!text || !text.includes("DISPIMG")) return [];
  const ids: string[] = [];
  const re = /DISPIMG\s*\(\s*["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m[1]) ids.push(m[1]);
  }
  return ids;
}

interface ZipCdEntry {
  path: string;
  key: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  nameBytesLen: number;
}

interface ParsedSheetSpec {
  index: number; // 1-based
  name: string;
  target: string;
  hidden: boolean;
}

function readU16LE(buf: Uint8Array, off: number): number {
  return buf[off] | (buf[off + 1] << 8);
}

function readU32LE(buf: Uint8Array, off: number): number {
  return (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0;
}

function readU64LE(buf: Uint8Array, off: number): number {
  const lo = readU32LE(buf, off);
  const hi = readU32LE(buf, off + 4);
  const val = hi * 4294967296 + lo;
  if (!Number.isSafeInteger(val)) {
    throw Error("ZIP64 offset/size exceeds safe integer range");
  }
  return val;
}

function parseCentralDirectoryBuffer(cdBuf: Uint8Array): Map<string, ZipCdEntry> {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const map = new Map<string, ZipCdEntry>();
  let pos = 0;
  let entryCount = 0;

  while (pos + 46 <= cdBuf.length) {
    if (readU32LE(cdBuf, pos) !== 0x02014b50) break;
    entryCount++;
    if (entryCount > MAX_ZIP_ENTRIES) {
      throw Error(`XLSX archive exceeds ${MAX_ZIP_ENTRIES} entries`);
    }
    const compressionMethod = readU16LE(cdBuf, pos + 10);
    let compressedSize = readU32LE(cdBuf, pos + 20);
    let uncompressedSize = readU32LE(cdBuf, pos + 24);
    const nameLen = readU16LE(cdBuf, pos + 28);
    const extraLen = readU16LE(cdBuf, pos + 30);
    const commentLen = readU16LE(cdBuf, pos + 32);
    let localHeaderOffset = readU32LE(cdBuf, pos + 42);

    const nameStart = pos + 46;
    const extraStart = nameStart + nameLen;
    const nextPos = extraStart + extraLen + commentLen;
    if (nextPos > cdBuf.length) {
      throw Error("Corrupted ZIP central directory entry");
    }

    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      let ep = extraStart;
      const extraEnd = extraStart + extraLen;
      while (ep + 4 <= extraEnd) {
        const headerId = readU16LE(cdBuf, ep);
        const dataSize = readU16LE(cdBuf, ep + 2);
        const dataStart = ep + 4;
        if (dataStart + dataSize > extraEnd) break;
        if (headerId === 0x0001) {
          let p = dataStart;
          if (uncompressedSize === 0xffffffff && p + 8 <= dataStart + dataSize) {
            uncompressedSize = readU64LE(cdBuf, p);
            p += 8;
          }
          if (compressedSize === 0xffffffff && p + 8 <= dataStart + dataSize) {
            compressedSize = readU64LE(cdBuf, p);
            p += 8;
          }
          if (localHeaderOffset === 0xffffffff && p + 8 <= dataStart + dataSize) {
            localHeaderOffset = readU64LE(cdBuf, p);
            p += 8;
          }
          break;
        }
        ep = dataStart + dataSize;
      }
    }

    const rawName = decoder.decode(cdBuf.subarray(nameStart, extraStart));
    if (!rawName.endsWith("/")) {
      const norm = normZipPath(rawName);
      if (norm) {
        const key = norm.toLowerCase();
        map.set(key, {
          path: norm,
          key,
          compressionMethod,
          compressedSize,
          uncompressedSize,
          localHeaderOffset,
          nameBytesLen: nameLen,
        });
      }
    }
    pos = nextPos;
  }

  return map;
}

function locateEocdInTail(tail: Uint8Array): { eocdRelOffset: number; totalEntries: number; cdSize: number; cdOffset: number } {
  for (let pos = tail.length - 22; pos >= 0; pos--) {
    if (readU32LE(tail, pos) !== 0x06054b50) continue;
    const commentLen = readU16LE(tail, pos + 20);
    if (pos + 22 + commentLen !== tail.length) continue;
    return {
      eocdRelOffset: pos,
      totalEntries: readU16LE(tail, pos + 10),
      cdSize: readU32LE(tail, pos + 12),
      cdOffset: readU32LE(tail, pos + 16),
    };
  }
  throw Error("Not a valid .xlsx (ZIP) archive (missing EOCD)");
}

async function readZipDirectoryFromSource(source: XlsxByteSource): Promise<Map<string, ZipCdEntry>> {
  if (source.size < 22) {
    throw Error("Not a valid .xlsx (ZIP) archive");
  }
  const head = await source.read(0, 4);
  if (!isZipBuffer(head)) {
    throw Error("Not a valid .xlsx (ZIP) archive");
  }

  const tailLen = Math.min(source.size, 65557);
  const tailStart = source.size - tailLen;
  const tail = await source.read(tailStart, tailLen);
  const eocd = locateEocdInTail(tail);

  let cdSize = eocd.cdSize;
  let cdOffset = eocd.cdOffset;
  const eocdAbsOffset = tailStart + eocd.eocdRelOffset;

  if (cdOffset === 0xffffffff || cdSize === 0xffffffff || eocd.totalEntries === 0xffff) {
    const locOffset = eocdAbsOffset - 20;
    if (locOffset >= 0) {
      const loc =
        locOffset >= tailStart
          ? tail.subarray(locOffset - tailStart, locOffset - tailStart + 20)
          : await source.read(locOffset, 20);
      if (loc.length >= 20 && readU32LE(loc, 0) === 0x07064b50) {
        const z64Off = readU64LE(loc, 8);
        const z64 = await source.read(z64Off, 56);
        if (z64.length >= 56 && readU32LE(z64, 0) === 0x06064b50) {
          cdSize = readU64LE(z64, 40);
          cdOffset = readU64LE(z64, 48);
        }
      }
    }
  }

  if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > source.size) {
    throw Error("Corrupted ZIP central directory bounds");
  }
  if (cdSize > MAX_ZIP_CD_BYTES) {
    throw Error(`XLSX central directory exceeds ${MAX_ZIP_CD_BYTES >> 20}MiB`);
  }

  const cdBuf =
    cdOffset >= tailStart && cdOffset + cdSize <= tailStart + tail.length
      ? tail.subarray(cdOffset - tailStart, cdOffset - tailStart + cdSize)
      : await source.read(cdOffset, cdSize);

  return parseCentralDirectoryBuffer(cdBuf);
}

function readZipDirectoryFromBuffer(input: Uint8Array): Map<string, ZipCdEntry> {
  if (!isZipBuffer(input) || input.byteLength < 22) {
    throw Error("Not a valid .xlsx (ZIP) archive");
  }
  const tailLen = Math.min(input.byteLength, 65557);
  const tailStart = input.byteLength - tailLen;
  const tail = input.subarray(tailStart);
  const eocd = locateEocdInTail(tail);

  let cdSize = eocd.cdSize;
  let cdOffset = eocd.cdOffset;
  const eocdAbsOffset = tailStart + eocd.eocdRelOffset;

  if (cdOffset === 0xffffffff || cdSize === 0xffffffff || eocd.totalEntries === 0xffff) {
    const locOffset = eocdAbsOffset - 20;
    if (locOffset >= 0 && readU32LE(input, locOffset) === 0x07064b50) {
      const z64Off = readU64LE(input, locOffset + 8);
      if (z64Off + 56 <= input.byteLength && readU32LE(input, z64Off) === 0x06064b50) {
        cdSize = readU64LE(input, z64Off + 40);
        cdOffset = readU64LE(input, z64Off + 48);
      }
    }
  }

  if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > input.byteLength) {
    throw Error("Corrupted ZIP central directory bounds");
  }
  if (cdSize > MAX_ZIP_CD_BYTES) {
    throw Error(`XLSX central directory exceeds ${MAX_ZIP_CD_BYTES >> 20}MiB`);
  }
  return parseCentralDirectoryBuffer(input.subarray(cdOffset, cdOffset + cdSize));
}

function decompressZipPayload(entry: ZipCdEntry, compressed: Uint8Array): Uint8Array {
  if (entry.compressionMethod === 0) {
    // Copy slice so callers don't retain a large backing span buffer.
    return compressed.slice();
  }
  if (entry.compressionMethod === 8) {
    return inflateSync(compressed);
  }
  throw Error(`Unsupported ZIP compression method ${entry.compressionMethod} for ${entry.path}`);
}

function extractEntryFromBuffer(input: Uint8Array, entry: ZipCdEntry): Uint8Array {
  const lh = entry.localHeaderOffset;
  if (lh + 30 > input.byteLength || readU32LE(input, lh) !== 0x04034b50) {
    throw Error(`Corrupted ZIP local header for ${entry.path}`);
  }
  const localNameLen = readU16LE(input, lh + 26);
  const localExtraLen = readU16LE(input, lh + 28);
  const dataStart = lh + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > input.byteLength) {
    throw Error(`Truncated ZIP entry data for ${entry.path}`);
  }
  return decompressZipPayload(entry, input.subarray(dataStart, dataEnd));
}

async function extractEntriesFromSource(
  source: XlsxByteSource,
  entriesToRead: ZipCdEntry[],
  cache: Map<string, Uint8Array>,
  budget: { usedBytes: number; maxBytes: number; allowTruncate: boolean; truncated: boolean },
  warnings: string[],
): Promise<void> {
  const pending: ZipCdEntry[] = [];
  const seen = new Set<string>();
  for (const entry of entriesToRead) {
    if (cache.has(entry.key) || seen.has(entry.key)) continue;
    seen.add(entry.key);
    if (entry.uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
      warnings.push(`跳过过大条目 ${entry.path} (${entry.uncompressedSize} bytes)`);
      continue;
    }
    if (budget.usedBytes + entry.uncompressedSize > budget.maxBytes) {
      if (budget.allowTruncate) {
        budget.truncated = true;
        continue;
      }
      throw Error(`XLSX uncompressed content exceeds ${budget.maxBytes >> 20}MiB`);
    }
    pending.push(entry);
  }
  if (!pending.length) return;

  pending.sort((a, b) => a.localHeaderOffset - b.localHeaderOffset);

  // Coalesce nearby ZIP entries into bounded range reads (reduces RPC / syscall overhead).
  const spans: Array<{ start: number; end: number; items: ZipCdEntry[] }> = [];
  for (const item of pending) {
    const itemStart = item.localHeaderOffset;
    const itemEnd = Math.min(
      source.size,
      itemStart + 30 + item.nameBytesLen + ZIP_LOCAL_EXTRA_SLACK + item.compressedSize,
    );
    const last = spans[spans.length - 1];
    if (
      last &&
      itemStart - last.end <= ZIP_SPAN_GAP_BYTES &&
      Math.max(last.end, itemEnd) - last.start <= ZIP_SPAN_MAX_BYTES
    ) {
      last.end = Math.max(last.end, itemEnd);
      last.items.push(item);
    } else {
      spans.push({ start: itemStart, end: itemEnd, items: [item] });
    }
  }

  const CONCURRENCY = 4;
  for (let i = 0; i < spans.length; i += CONCURRENCY) {
    const batch = spans.slice(i, i + CONCURRENCY);
    const buffers = await Promise.all(batch.map((sp) => source.read(sp.start, sp.end - sp.start)));
    for (let j = 0; j < batch.length; j++) {
      const span = batch[j];
      const buf = buffers[j];
      for (const item of span.items) {
        const rel = item.localHeaderOffset - span.start;
        if (rel < 0 || rel + 30 > buf.byteLength || readU32LE(buf, rel) !== 0x04034b50) {
          throw Error(`Corrupted ZIP local header for ${item.path}`);
        }
        const localNameLen = readU16LE(buf, rel + 26);
        const localExtraLen = readU16LE(buf, rel + 28);
        const relDataStart = rel + 30 + localNameLen + localExtraLen;
        const relDataEnd = relDataStart + item.compressedSize;
        let compressed: Uint8Array;
        if (relDataEnd <= buf.byteLength) {
          compressed = buf.subarray(relDataStart, relDataEnd);
        } else {
          const absDataStart = item.localHeaderOffset + 30 + localNameLen + localExtraLen;
          compressed = await source.read(absDataStart, item.compressedSize);
        }
        if (compressed.byteLength < item.compressedSize) {
          throw Error(`Truncated ZIP entry data for ${item.path}`);
        }
        const raw = decompressZipPayload(item, compressed);
        if (raw.byteLength > MAX_ZIP_ENTRY_BYTES) {
          warnings.push(`跳过过大条目 ${item.path} (${raw.byteLength} bytes)`);
          continue;
        }
        if (budget.usedBytes + raw.byteLength > budget.maxBytes) {
          if (budget.allowTruncate) {
            budget.truncated = true;
            continue;
          }
          throw Error(`XLSX uncompressed content exceeds ${budget.maxBytes >> 20}MiB`);
        }
        budget.usedBytes += raw.byteLength;
        cache.set(item.key, raw);
      }
    }
  }
}

function parseWorkbookSheetSpecs(
  workbookXml: string,
  workbookRels: Map<string, { target: string; type: string }>,
): ParsedSheetSpec[] {
  const sheetSpecs: ParsedSheetSpec[] = [];
  const sheetRe = /<(?:\w+:)?sheet\b([^>]*?)\/?>/g;
  let sm: RegExpExecArray | null;
  while ((sm = sheetRe.exec(workbookXml))) {
    const attrs = parseAttrs(sm[1]);
    const name = attrs.name || `Sheet${sheetSpecs.length + 1}`;
    const rId = attrs["r:id"] || attrs.id || "";
    const rel = rId ? workbookRels.get(rId) : undefined;
    if (!rel?.target) continue;
    const state = (attrs.state || "").toLowerCase();
    sheetSpecs.push({
      index: sheetSpecs.length + 1,
      name,
      target: rel.target,
      hidden: state === "hidden" || state === "veryhidden",
    });
  }
  return sheetSpecs;
}

function resolveSheetSpecs(sheetSpecs: ParsedSheetSpec[], sheetQuery: string): ParsedSheetSpec[] {
  const q = sheetQuery.trim();
  if (!q) return sheetSpecs;
  const byExact = sheetSpecs.filter((s) => s.name === q);
  if (byExact.length) return byExact;
  const lower = q.toLowerCase();
  const byLower = sheetSpecs.filter((s) => s.name.toLowerCase() === lower);
  if (byLower.length) return byLower;
  if (/^\d+$/.test(q)) {
    const byIdx = sheetSpecs.filter((s) => s.index === Number(q));
    if (byIdx.length) return byIdx;
  }
  const bySub = sheetSpecs.filter((s) => s.name.toLowerCase().includes(lower));
  if (bySub.length) return bySub;
  const names = sheetSpecs.map((s) => `${s.index}:${s.name}`).join(", ");
  throw Error(`Worksheet "${q}" not found. Available sheets: ${names}`);
}

function isLikelyImageMediaPath(path: string): boolean {
  const lower = path.toLowerCase();
  if (!lower.startsWith("xl/media/")) return false;
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return true; // sniff later if extensionless
  return Boolean(IMAGE_MIME_BY_EXT[lower.slice(dot + 1)]);
}

function parseSingleWorksheet(
  spec: ParsedSheetSpec,
  getText: (path: string) => string,
  getRels: (path: string) => Map<string, { target: string; type: string }>,
  sharedStrings: string[],
  dateStyleIndices: Set<number>,
  date1904: boolean,
  cellImageMap: Map<string, string>,
  richDataMap: Map<number, string>,
  resolveMediaPath: (targetPath: string) => string | null,
): { sheet: XlsxSheet; referencedMediaKeys: Set<string> } | null {
  const sheetXml = getText(spec.target);
  if (!sheetXml) return null;

  const sheetRels = getRels(spec.target);
  const comments = new Map<string, string>();
  const images: XlsxImageRef[] = [];
  const referencedMediaKeys = new Set<string>();

  // 1) Drawing-based floating images & comments
  for (const rel of sheetRels.values()) {
    const lowerType = rel.type.toLowerCase();
    if (lowerType.includes("/drawing")) {
      const drawingXml = getText(rel.target);
      const drawingRels = getRels(rel.target);
      for (const img of parseDrawingImages(drawingXml, drawingRels)) {
        const canonical = resolveMediaPath(img.mediaPath);
        if (!canonical) continue;
        img.mediaPath = canonical;
        referencedMediaKeys.add(canonical.toLowerCase());
        images.push(img);
      }
    } else if (lowerType.includes("/comments")) {
      for (const [ref, note] of parseComments(getText(rel.target))) {
        comments.set(ref, note);
      }
    }
  }

  // 2) Merge ranges
  const merges: string[] = [];
  const mergeRe = /<(?:\w+:)?mergeCell\b([^>]*?)\/?>/g;
  let mm: RegExpExecArray | null;
  while ((mm = mergeRe.exec(sheetXml))) {
    const ref = parseAttrs(mm[1]).ref;
    if (ref) merges.push(ref);
  }

  // 3) Cells (and DISPIMG / RichData image bindings)
  const rowMap = new Map<number, Map<number, string>>();
  const setCell = (r: number, c: number, text: string) => {
    let row = rowMap.get(r);
    if (!row) {
      row = new Map<number, string>();
      rowMap.set(r, row);
    }
    row.set(c, text);
  };

  const sheetDataMatch = /<(?:\w+:)?sheetData\b[^>]*>([\s\S]*?)<\/(?:\w+:)?sheetData>/.exec(sheetXml);
  const sheetData = sheetDataMatch ? sheetDataMatch[1] : sheetXml;

  const cellRe = /<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g;
  let cm: RegExpExecArray | null;
  while ((cm = cellRe.exec(sheetData))) {
    const attrs = parseAttrs(cm[1]);
    const inner = cm[2] || "";
    const ref = attrs.r;
    if (!ref) continue;
    const coord = parseCellRef(ref);
    if (!coord) continue;

    const cellType = attrs.t || "";
    const styleIdx = attrs.s !== undefined ? Number(attrs.s) : -1;
    const vmIdx = attrs.vm !== undefined ? Number(attrs.vm) : 0;

    const fMatch = /<(?:\w+:)?f\b[^>]*>([\s\S]*?)<\/(?:\w+:)?f>/.exec(inner);
    const formula = fMatch ? decodeXmlEntities(fMatch[1]) : "";
    const vMatch = /<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/.exec(inner);
    const rawVal = vMatch ? decodeXmlEntities(vMatch[1]) : "";

    let text = "";
    if (cellType === "s") {
      const sIdx = Number(rawVal);
      if (Number.isInteger(sIdx) && sIdx >= 0 && sIdx < sharedStrings.length) {
        text = sharedStrings[sIdx];
      }
    } else if (cellType === "inlineStr") {
      const isMatch = /<(?:\w+:)?is\b[^>]*>([\s\S]*?)<\/(?:\w+:)?is>/.exec(inner);
      text = isMatch ? extractTextTags(isMatch[1]) : extractTextTags(inner);
    } else if (cellType === "b") {
      text = rawVal === "1" || rawVal.toLowerCase() === "true" ? "TRUE" : "FALSE";
    } else if (cellType === "str" || cellType === "e") {
      text = rawVal;
    } else if (rawVal) {
      if (styleIdx >= 0 && dateStyleIndices.has(styleIdx)) {
        const formatted = formatExcelDate(Number(rawVal), date1904);
        text = formatted ?? rawVal;
      } else {
        text = rawVal;
      }
    }

    // Check WPS / Tencent Docs DISPIMG("ID_xxx", 1) in formula or cached text
    const dispIds = [...new Set([...extractDispImgIds(formula), ...extractDispImgIds(text)])];
    let boundDispImg = false;
    for (const imgId of dispIds) {
      const target = cellImageMap.get(imgId);
      const canonical = target ? resolveMediaPath(target) : null;
      if (canonical) {
        boundDispImg = true;
        referencedMediaKeys.add(canonical.toLowerCase());
        images.push({
          row: coord.row,
          col: coord.col,
          cellRef: `${colToLetters(coord.col)}${coord.row}`,
          mediaPath: canonical,
          source: "dispimg",
          name: imgId,
        });
      }
    }
    if (boundDispImg && /^\s*=?(_xlfn\.)?DISPIMG\s*\(/i.test(text.trim())) {
      text = "";
    }

    // Check Microsoft 365 RichData cell image via vm attribute
    if (vmIdx > 0 && richDataMap.has(vmIdx)) {
      const target = richDataMap.get(vmIdx)!;
      const canonical = resolveMediaPath(target);
      if (canonical) {
        referencedMediaKeys.add(canonical.toLowerCase());
        images.push({
          row: coord.row,
          col: coord.col,
          cellRef: `${colToLetters(coord.col)}${coord.row}`,
          mediaPath: canonical,
          source: "richdata",
        });
        // RichData cells often store "#VALUE!" as fallback cached text in older Excel schemas
        if (text === "#VALUE!") text = "";
      }
    }

    const comment = comments.get(ref.toUpperCase());
    if (comment) {
      text = text ? `${text} [批注: ${comment}]` : `[批注: ${comment}]`;
    }

    if (text !== "") {
      setCell(coord.row, coord.col, text);
    }
  }

  // Fill vertical merge continuation markers for non-empty master cells so sub-rows don't lose group labels
  // (e.g., merged column A "可视化图表" across A18:A21).
  for (const range of merges) {
    const [startRef, endRef] = range.split(":");
    if (!startRef || !endRef) continue;
    const start = parseCellRef(startRef);
    const end = parseCellRef(endRef);
    if (!start || !end) continue;
    if (start.col !== end.col || end.row <= start.row || end.row - start.row > 200) continue;
    const masterText = rowMap.get(start.row)?.get(start.col);
    if (!masterText) continue;
    const shortMaster = masterText.replace(/\s+/g, " ").trim().slice(0, 24);
    for (let r = start.row + 1; r <= end.row; r++) {
      // Only annotate rows that already have other content or an image anchored on that row.
      const hasRowContent = rowMap.has(r) || images.some((im) => im.row === r);
      if (!hasRowContent) continue;
      if (!rowMap.get(r)?.has(start.col)) {
        setCell(r, start.col, `↳(${shortMaster})`);
      }
    }
  }

  // Ensure rows that only contain anchored images (no text) still appear in output.
  for (const img of images) {
    if (img.row > 0 && !rowMap.has(img.row)) {
      rowMap.set(img.row, new Map<number, string>());
    }
  }

  // Deduplicate identical (row, col, mediaPath) image bindings.
  const seenImg = new Set<string>();
  const uniqueImages: XlsxImageRef[] = [];
  for (const img of images) {
    const key = `${img.row}:${img.col}:${img.mediaPath.toLowerCase()}`;
    if (seenImg.has(key)) continue;
    seenImg.add(key);
    uniqueImages.push(img);
  }
  uniqueImages.sort((a, b) => a.row - b.row || a.col - b.col || a.mediaPath.localeCompare(b.mediaPath));

  let maxRow = 0;
  let maxCol = 0;
  const sortedRowNums = [...rowMap.keys()].sort((a, b) => a - b);
  const rows: XlsxRow[] = [];
  for (const r of sortedRowNums) {
    const cells = rowMap.get(r)!;
    if (r > maxRow) maxRow = r;
    for (const c of cells.keys()) {
      if (c > maxCol) maxCol = c;
    }
    rows.push({ row: r, cells });
  }
  for (const img of uniqueImages) {
    if (img.row > maxRow) maxRow = img.row;
    if (img.col > maxCol) maxCol = img.col;
  }

  return {
    sheet: {
      index: spec.index,
      name: spec.name,
      hidden: spec.hidden,
      loaded: true,
      maxRow,
      maxCol,
      rows,
      images: uniqueImages,
      merges,
    },
    referencedMediaKeys,
  };
}

/**
 * Selectively parse an .xlsx workbook from any random-access byte source (local FileHandle,
 * cloud readRange, or in-memory Buffer). When `options.sheet` is provided, only the requested
 * worksheet(s)' XML and referenced media are read & decompressed — skipping hundreds of MiB
 * of unrelated historical tabs' images.
 */
export async function parseXlsxSource(
  source: XlsxByteSource,
  options?: ParseXlsxOptions,
): Promise<XlsxWorkbook> {
  const maxExtractedBytes = options?.maxExtractedBytes ?? MAX_EXTRACTED_TOTAL_BYTES;
  const maxMediaItems = options?.maxMediaItems ?? MAX_MEDIA_ITEMS;
  const sheetQuery = typeof options?.sheet === "string" ? options.sheet.trim() : "";
  const warnings: string[] = [];

  const cdMap = await readZipDirectoryFromSource(source);
  const cache = new Map<string, Uint8Array>();
  const xmlBudget = { usedBytes: 0, maxBytes: maxExtractedBytes, allowTruncate: false, truncated: false };

  const lookupCd = (p: string) => cdMap.get(normZipPath(p).toLowerCase());
  const loadPaths = async (paths: string[], allowTruncate = false) => {
    const toRead: ZipCdEntry[] = [];
    for (const p of paths) {
      const e = lookupCd(p);
      if (e) toRead.push(e);
    }
    const prev = xmlBudget.allowTruncate;
    xmlBudget.allowTruncate = allowTruncate;
    try {
      await extractEntriesFromSource(source, toRead, cache, xmlBudget, warnings);
    } finally {
      xmlBudget.allowTruncate = prev;
    }
  };

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const getText = (p: string) => {
    const raw = cache.get(normZipPath(p).toLowerCase());
    return raw ? decoder.decode(raw) : "";
  };
  const getRels = (p: string) => {
    const xml = getText(relsPathFor(p));
    return xml ? parseRels(xml, normZipPath(p)) : new Map<string, { target: string; type: string }>();
  };

  // Stage 1: workbook directory & sheet list
  await loadPaths(["xl/workbook.xml", relsPathFor("xl/workbook.xml")]);
  const workbookXml = getText("xl/workbook.xml");
  if (!workbookXml) {
    throw new NotWorkbookArchive();
  }
  const date1904 = /<(?:\w+:)?workbookPr\b[^>]*\bdate1904="(?:1|true)"/i.test(workbookXml);
  const workbookRels = getRels("xl/workbook.xml");
  const allSpecs = parseWorkbookSheetSpecs(workbookXml, workbookRels);
  const selectedSpecs = resolveSheetSpecs(allSpecs, sheetQuery);
  const selectedIndexSet = new Set(selectedSpecs.map((s) => s.index));

  // Stage 2: shared tables + selected worksheet XMLs & rels
  const stage2Paths: string[] = [
    "xl/sharedStrings.xml",
    "xl/styles.xml",
    "xl/cellimages.xml",
    relsPathFor("xl/cellimages.xml"),
    "xl/metadata.xml",
    "xl/richData/rdrichvalue.xml",
    "xl/richData/richValueRel.xml",
    relsPathFor("xl/richData/richValueRel.xml"),
  ];
  for (const spec of selectedSpecs) {
    stage2Paths.push(spec.target, relsPathFor(spec.target));
  }
  await loadPaths(stage2Paths);

  // Stage 3: drawings & comments referenced ONLY by selected worksheets
  const stage3Paths: string[] = [];
  for (const spec of selectedSpecs) {
    const sheetRels = getRels(spec.target);
    for (const rel of sheetRels.values()) {
      const lowerType = rel.type.toLowerCase();
      if (lowerType.includes("/drawing")) {
        stage3Paths.push(rel.target, relsPathFor(rel.target));
      } else if (lowerType.includes("/comments")) {
        stage3Paths.push(rel.target);
      }
    }
  }
  await loadPaths(stage3Paths);

  const sharedStrings = parseSharedStrings(getText("xl/sharedStrings.xml"));
  const dateStyleIndices = parseDateStyleIndices(getText("xl/styles.xml"));
  const cellImageMap = parseCellImages(getText("xl/cellimages.xml"), getRels("xl/cellimages.xml"));
  const richDataMap = parseRichDataImages(getText, getRels);

  const resolveMediaPath = (targetPath: string): string | null => {
    const e = lookupCd(targetPath);
    if (!e || !isLikelyImageMediaPath(e.path)) return null;
    return e.path;
  };

  // Stage 4: parse selected worksheets and collect referenced media paths
  const parsedByIndex = new Map<number, XlsxSheet>();
  const referencedMediaKeys = new Set<string>();
  for (const spec of selectedSpecs) {
    const res = parseSingleWorksheet(
      spec,
      getText,
      getRels,
      sharedStrings,
      dateStyleIndices,
      date1904,
      cellImageMap,
      richDataMap,
      resolveMediaPath,
    );
    if (!res) continue;
    parsedByIndex.set(spec.index, res.sheet);
    for (const k of res.referencedMediaKeys) referencedMediaKeys.add(k);
  }

  // Stage 5: selectively decompress needed image media
  const allMediaCdEntries = [...cdMap.values()].filter((e) => isLikelyImageMediaPath(e.path));
  let mediaEntriesToLoad: ZipCdEntry[] = [];
  let mediaDeferred = false;

  if (sheetQuery) {
    // Only extract media actually referenced by the requested worksheet(s)
    for (const key of referencedMediaKeys) {
      const e = cdMap.get(key);
      if (e) mediaEntriesToLoad.push(e);
    }
    if (mediaEntriesToLoad.length > maxMediaItems) {
      warnings.push(`所选工作表内嵌图片超过 ${maxMediaItems} 个，已截断剩余媒体`);
      mediaEntriesToLoad = mediaEntriesToLoad.slice(0, maxMediaItems);
    }
  } else {
    const totalAllMediaBytes = allMediaCdEntries.reduce((sum, e) => sum + e.uncompressedSize, 0);
    if (
      allSpecs.length > 1 &&
      (allMediaCdEntries.length > maxMediaItems || xmlBudget.usedBytes + totalAllMediaBytes > maxExtractedBytes)
    ) {
      // Multi-sheet large workbook without explicit sheet filter: return all sheets' text & image anchors,
      // and guide caller to pass sheet="..." to selectively materialize images for the target sheet.
      mediaDeferred = true;
      const mb = Math.max(1, Math.round(totalAllMediaBytes / (1 << 20)));
      warnings.push(
        `工作簿含 ${allSpecs.length} 个页签、内嵌图片约 ${mb}MiB（${allMediaCdEntries.length} 张），未指定 sheet 时已先解析全部工作表文字与图片位置；请传 sheet="<页签名或序号>" 按单个工作表读取并加载高清原图`,
      );
    } else {
      if (allMediaCdEntries.length > maxMediaItems) {
        warnings.push(`工作簿内嵌媒体超过 ${maxMediaItems} 个，已截断剩余媒体`);
        mediaEntriesToLoad = allMediaCdEntries.slice(0, maxMediaItems);
      } else {
        mediaEntriesToLoad = allMediaCdEntries;
      }
    }
  }

  const media = new Map<string, XlsxMediaEntry>();
  if (mediaEntriesToLoad.length) {
    xmlBudget.truncated = false;
    await extractEntriesFromSource(
      source,
      mediaEntriesToLoad,
      cache,
      Object.assign(xmlBudget, { allowTruncate: true }),
      warnings,
    );
    if (xmlBudget.truncated) {
      warnings.push(`所选媒体总解压体积超过 ${maxExtractedBytes >> 20}MiB 上限，已截断部分图片`);
    }
    for (const e of mediaEntriesToLoad) {
      const data = cache.get(e.key);
      if (!data) continue;
      const mime = sniffImageMime(e.path, data);
      if (!mime) continue;
      media.set(e.key, { path: e.path, mime, data });
    }
  }

  // Filter out non-image / unloaded media refs unless intentionally deferred
  if (!mediaDeferred) {
    for (const sheet of parsedByIndex.values()) {
      sheet.images = sheet.images.filter((im) => media.has(im.mediaPath.toLowerCase()));
    }
  }

  const sheets: XlsxSheet[] = [];
  for (const spec of allSpecs) {
    const loaded = parsedByIndex.get(spec.index);
    if (loaded) {
      sheets.push(loaded);
    } else if (!selectedIndexSet.has(spec.index)) {
      sheets.push({
        index: spec.index,
        name: spec.name,
        hidden: spec.hidden,
        loaded: false,
        maxRow: 0,
        maxCol: 0,
        rows: [],
        images: [],
        merges: [],
      });
    }
  }

  const unanchoredMedia: string[] = [];
  if (!sheetQuery && !mediaDeferred) {
    for (const [key, entry] of media) {
      if (!referencedMediaKeys.has(key)) unanchoredMedia.push(entry.path);
    }
    unanchoredMedia.sort();
  }

  return { sheets, media, unanchoredMedia, warnings, ...(mediaDeferred ? { mediaDeferred: true } : {}) };
}

export function parseXlsxBuffer(input: Uint8Array, options?: ParseXlsxOptions): XlsxWorkbook {
  const maxExtractedBytes = options?.maxExtractedBytes ?? MAX_EXTRACTED_TOTAL_BYTES;
  const maxMediaItems = options?.maxMediaItems ?? MAX_MEDIA_ITEMS;
  const sheetQuery = typeof options?.sheet === "string" ? options.sheet.trim() : "";
  const warnings: string[] = [];

  const cdMap = readZipDirectoryFromBuffer(input);
  const cache = new Map<string, Uint8Array>();
  let usedBytes = 0;

  const lookupCd = (p: string) => cdMap.get(normZipPath(p).toLowerCase());
  const loadSync = (entry: ZipCdEntry, allowTruncate: boolean): Uint8Array | undefined => {
    const cached = cache.get(entry.key);
    if (cached) return cached;
    if (entry.uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
      warnings.push(`跳过过大条目 ${entry.path} (${entry.uncompressedSize} bytes)`);
      return undefined;
    }
    if (usedBytes + entry.uncompressedSize > maxExtractedBytes) {
      if (allowTruncate) return undefined;
      throw Error(`XLSX uncompressed content exceeds ${maxExtractedBytes >> 20}MiB`);
    }
    const raw = extractEntryFromBuffer(input, entry);
    if (raw.byteLength > MAX_ZIP_ENTRY_BYTES) {
      warnings.push(`跳过过大条目 ${entry.path} (${raw.byteLength} bytes)`);
      return undefined;
    }
    if (usedBytes + raw.byteLength > maxExtractedBytes) {
      if (allowTruncate) return undefined;
      throw Error(`XLSX uncompressed content exceeds ${maxExtractedBytes >> 20}MiB`);
    }
    usedBytes += raw.byteLength;
    cache.set(entry.key, raw);
    return raw;
  };

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const getText = (p: string) => {
    const e = lookupCd(p);
    if (!e) return "";
    const raw = loadSync(e, false);
    return raw ? decoder.decode(raw) : "";
  };
  const getRels = (p: string) => {
    const xml = getText(relsPathFor(p));
    return xml ? parseRels(xml, normZipPath(p)) : new Map<string, { target: string; type: string }>();
  };

  const workbookXml = getText("xl/workbook.xml");
  if (!workbookXml) {
    throw new NotWorkbookArchive();
  }

  const date1904 = /<(?:\w+:)?workbookPr\b[^>]*\bdate1904="(?:1|true)"/i.test(workbookXml);
  const workbookRels = getRels("xl/workbook.xml");
  const allSpecs = parseWorkbookSheetSpecs(workbookXml, workbookRels);
  const selectedSpecs = resolveSheetSpecs(allSpecs, sheetQuery);
  const selectedIndexSet = new Set(selectedSpecs.map((s) => s.index));

  const sharedStrings = parseSharedStrings(getText("xl/sharedStrings.xml"));
  const dateStyleIndices = parseDateStyleIndices(getText("xl/styles.xml"));
  const cellImageMap = parseCellImages(getText("xl/cellimages.xml"), getRels("xl/cellimages.xml"));
  const richDataMap = parseRichDataImages(getText, getRels);

  const resolveMediaPath = (targetPath: string): string | null => {
    const e = lookupCd(targetPath);
    if (!e || !isLikelyImageMediaPath(e.path)) return null;
    return e.path;
  };

  const parsedByIndex = new Map<number, XlsxSheet>();
  const referencedMediaKeys = new Set<string>();
  for (const spec of selectedSpecs) {
    const res = parseSingleWorksheet(
      spec,
      getText,
      getRels,
      sharedStrings,
      dateStyleIndices,
      date1904,
      cellImageMap,
      richDataMap,
      resolveMediaPath,
    );
    if (!res) continue;
    parsedByIndex.set(spec.index, res.sheet);
    for (const k of res.referencedMediaKeys) referencedMediaKeys.add(k);
  }

  const allMediaCdEntries = [...cdMap.values()].filter((e) => isLikelyImageMediaPath(e.path));
  let mediaEntriesToLoad: ZipCdEntry[] = [];
  let mediaDeferred = false;

  if (sheetQuery) {
    for (const key of referencedMediaKeys) {
      const e = cdMap.get(key);
      if (e) mediaEntriesToLoad.push(e);
    }
    if (mediaEntriesToLoad.length > maxMediaItems) {
      warnings.push(`所选工作表内嵌图片超过 ${maxMediaItems} 个，已截断剩余媒体`);
      mediaEntriesToLoad = mediaEntriesToLoad.slice(0, maxMediaItems);
    }
  } else {
    const totalAllMediaBytes = allMediaCdEntries.reduce((sum, e) => sum + e.uncompressedSize, 0);
    if (
      allSpecs.length > 1 &&
      (allMediaCdEntries.length > maxMediaItems || usedBytes + totalAllMediaBytes > maxExtractedBytes)
    ) {
      mediaDeferred = true;
      const mb = Math.max(1, Math.round(totalAllMediaBytes / (1 << 20)));
      warnings.push(
        `工作簿含 ${allSpecs.length} 个页签、内嵌图片约 ${mb}MiB（${allMediaCdEntries.length} 张），未指定 sheet 时已先解析全部工作表文字与图片位置；请传 sheet="<页签名或序号>" 按单个工作表读取并加载高清原图`,
      );
    } else if (allMediaCdEntries.length > maxMediaItems) {
      warnings.push(`工作簿内嵌媒体超过 ${maxMediaItems} 个，已截断剩余媒体`);
      mediaEntriesToLoad = allMediaCdEntries.slice(0, maxMediaItems);
    } else {
      mediaEntriesToLoad = allMediaCdEntries;
    }
  }

  const media = new Map<string, XlsxMediaEntry>();
  let truncatedMedia = false;
  for (const e of mediaEntriesToLoad) {
    const data = loadSync(e, true);
    if (!data) {
      if (e.uncompressedSize <= MAX_ZIP_ENTRY_BYTES) truncatedMedia = true;
      continue;
    }
    const mime = sniffImageMime(e.path, data);
    if (!mime) continue;
    media.set(e.key, { path: e.path, mime, data });
  }
  if (truncatedMedia) {
    warnings.push(`所选媒体总解压体积超过 ${maxExtractedBytes >> 20}MiB 上限，已截断部分图片`);
  }

  if (!mediaDeferred) {
    for (const sheet of parsedByIndex.values()) {
      sheet.images = sheet.images.filter((im) => media.has(im.mediaPath.toLowerCase()));
    }
  }

  const sheets: XlsxSheet[] = [];
  for (const spec of allSpecs) {
    const loaded = parsedByIndex.get(spec.index);
    if (loaded) {
      sheets.push(loaded);
    } else if (!selectedIndexSet.has(spec.index)) {
      sheets.push({
        index: spec.index,
        name: spec.name,
        hidden: spec.hidden,
        loaded: false,
        maxRow: 0,
        maxCol: 0,
        rows: [],
        images: [],
        merges: [],
      });
    }
  }

  const unanchoredMedia: string[] = [];
  if (!sheetQuery && !mediaDeferred) {
    for (const [key, entry] of media) {
      if (!referencedMediaKeys.has(key)) unanchoredMedia.push(entry.path);
    }
    unanchoredMedia.sort();
  }

  return { sheets, media, unanchoredMedia, warnings, ...(mediaDeferred ? { mediaDeferred: true } : {}) };
}

export interface MaterializedXlsxImage {
  url: string;
  mime: string;
  width?: number;
  height?: number;
}

export interface FormatXlsxOptions {
  path: string;
  sheet?: string;
  imagesByMedia: Map<string, MaterializedXlsxImage>;
}

function escapeCell(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\n+/g, " ↵ ")
    .replace(/\|/g, "\\|")
    .trim();
}

/** Render parsed workbook into structured Markdown text with inline blob image refs and image index. */
export function formatXlsxMarkdown(wb: XlsxWorkbook, opts: FormatXlsxOptions): {
  text: string;
  selectedSheets: string[];
  allSheets: Array<{ index: number; name: string; rows: number; cols: number; images: number; hidden?: boolean; loaded?: boolean }>;
  imageCount: number;
} {
  const allSheets = wb.sheets.map((s) => ({
    index: s.index,
    name: s.name,
    rows: s.rows.length,
    cols: s.maxCol,
    images: s.images.length,
    ...(s.hidden ? { hidden: true } : {}),
    ...(s.loaded === false ? { loaded: false } : {}),
  }));

  let targetSheets = wb.sheets;
  const sheetQuery = typeof opts.sheet === "string" ? opts.sheet.trim() : "";
  if (sheetQuery) {
    const byExact = wb.sheets.filter((s) => s.name === sheetQuery);
    const byLower = byExact.length ? byExact : wb.sheets.filter((s) => s.name.toLowerCase() === sheetQuery.toLowerCase());
    const byIdx =
      byLower.length
        ? byLower
        : /^\d+$/.test(sheetQuery)
          ? wb.sheets.filter((s) => s.index === Number(sheetQuery))
          : [];
    const bySub = byIdx.length ? byIdx : wb.sheets.filter((s) => s.name.toLowerCase().includes(sheetQuery.toLowerCase()));
    if (!bySub.length) {
      const names = wb.sheets.map((s) => `${s.index}:${s.name}`).join(", ");
      throw Error(`Worksheet "${sheetQuery}" not found. Available sheets: ${names}`);
    }
    targetSheets = bySub;
  }

  const lines: string[] = [];
  lines.push(`# XLSX Workbook: ${opts.path}`);
  lines.push(
    `Sheets (${wb.sheets.length}): ${wb.sheets
      .map((s) => {
        const hiddenTag = s.hidden ? " (hidden)" : "";
        if (s.loaded === false) return `[${s.index}] ${s.name}${hiddenTag} (not loaded)`;
        return `[${s.index}] ${s.name}${hiddenTag} (${s.rows.length} rows, ${s.images.length} images)`;
      })
      .join(" | ")}`,
  );
  if (wb.warnings.length) {
    lines.push(`Warnings: ${wb.warnings.join("; ")}`);
  }
  if (wb.mediaDeferred) {
    lines.push(
      `Tip: Images were deferred for this large multi-sheet workbook. Re-call read(path="${opts.path}", sheet="<sheet name or 1-based index>") to extract high-res /api/files/... image refs for a specific worksheet.`,
    );
  } else if (!sheetQuery && wb.sheets.length > 1) {
    lines.push(`Tip: Pass sheet="<sheet name or 1-based index>" to read a specific worksheet directly, and call read(path="/api/files/...") on any image ref below to inspect high-res details.`);
  } else {
    lines.push(`Tip: Call read(path="/api/files/...") on any image ref below to inspect high-res details (supports crop for large images).`);
  }

  let totalRenderedImages = 0;

  for (const sheet of targetSheets) {
    lines.push("");
    lines.push(`## Sheet ${sheet.index}: ${sheet.name}${sheet.hidden ? " (hidden)" : ""}`);
    lines.push(`Range: ${sheet.rows.length} non-empty rows (maxRow=${sheet.maxRow}), cols A..${colToLetters(Math.max(1, sheet.maxCol))}, images=${sheet.images.length}`);

    if (!sheet.rows.length && !sheet.images.length) {
      lines.push("(empty sheet)");
      continue;
    }

    // Group images by (row, col)
    const cellImgs = new Map<string, XlsxImageRef[]>();
    const sheetLevelImgs: XlsxImageRef[] = [];
    for (const img of sheet.images) {
      if (img.row > 0 && img.col > 0) {
        const key = `${img.row}:${img.col}`;
        const list = cellImgs.get(key) || [];
        list.push(img);
        cellImgs.set(key, list);
      } else {
        sheetLevelImgs.push(img);
      }
    }

    // Determine active columns (columns that actually have text or images) to avoid wide blank gaps
    const activeColSet = new Set<number>();
    for (const row of sheet.rows) {
      for (const c of row.cells.keys()) activeColSet.add(c);
    }
    for (const img of sheet.images) {
      if (img.col > 0) activeColSet.add(img.col);
    }
    const activeCols = [...activeColSet].sort((a, b) => a - b);

    if (activeCols.length) {
      const header = ["Row", ...activeCols.map((c) => colToLetters(c))];
      lines.push(`| ${header.join(" | ")} |`);
      lines.push(`| ${header.map(() => "---").join(" | ")} |`);

      for (const row of sheet.rows) {
        const vals: string[] = [String(row.row)];
        for (const c of activeCols) {
          const text = row.cells.get(c) || "";
          const imgs = cellImgs.get(`${row.row}:${c}`) || [];
          const imgTags = imgs.map((im) => {
            const mat = opts.imagesByMedia.get(im.mediaPath.toLowerCase());
            if (!mat) {
              return wb.mediaDeferred
                ? `[img: ${im.mediaPath} (pass sheet="${sheet.name}" to load)]`
                : `[img: ${im.mediaPath}]`;
            }
            const dim = mat.width && mat.height ? ` ${mat.width}x${mat.height}` : "";
            return `[img: ${mat.url}${dim}]`;
          });
          const combined = [escapeCell(text), ...imgTags].filter(Boolean).join(" ");
          vals.push(combined);
        }
        lines.push(`| ${vals.join(" | ")} |`);
      }
    }

    if (sheet.images.length) {
      lines.push("");
      lines.push(`### Images in "${sheet.name}" (${sheet.images.length})`);
      if (wb.mediaDeferred) {
        lines.push(
          `(Deferred ${sheet.images.length} embedded image(s) in this sheet — call read(path="${opts.path}", sheet="${sheet.name}") to load /api/files/... refs)`,
        );
      }
      for (const im of sheet.images) {
        const mat = opts.imagesByMedia.get(im.mediaPath.toLowerCase());
        if (!mat) continue;
        totalRenderedImages++;
        const dim = mat.width && mat.height ? `${mat.width}x${mat.height}` : "unknown";
        // Include a compact snippet from the same row so AI can quickly filter which images to inspect.
        const rowObj = im.row > 0 ? sheet.rows.find((r) => r.row === im.row) : undefined;
        const rowPreview = rowObj
          ? [...rowObj.cells.entries()]
              .sort((a, b) => a[0] - b[0])
              .map(([, v]) => escapeCell(v))
              .filter(Boolean)
              .join(" | ")
              .slice(0, 120)
          : "";
        lines.push(
          `- ${im.cellRef} (${im.source}, ${dim}): ${mat.url}${rowPreview ? ` — ${rowPreview}` : ""}`,
        );
      }
    }

    if (sheetLevelImgs.length && !activeCols.length) {
      // Already listed in Images section above.
    }
  }

  if (!sheetQuery && wb.unanchoredMedia.length) {
    lines.push("");
    lines.push(`## Unanchored Workbook Images (${wb.unanchoredMedia.length})`);
    for (const p of wb.unanchoredMedia) {
      const mat = opts.imagesByMedia.get(p.toLowerCase());
      if (!mat) continue;
      totalRenderedImages++;
      const dim = mat.width && mat.height ? `${mat.width}x${mat.height}` : "unknown";
      lines.push(`- ${p} (${dim}): ${mat.url}`);
    }
  }

  return {
    text: lines.join("\n"),
    selectedSheets: targetSheets.map((s) => s.name),
    allSheets,
    imageCount: totalRenderedImages,
  };
}
