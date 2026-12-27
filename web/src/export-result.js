import { renderMarkdown } from "./markdown.js";
import { formatBeijing } from "../../shared/time";
import { canPreviewHtml, exportTitleOf, getPreviewCsrf, setPreviewCsrf } from "./export-meta.js";
import { ARCHIVED_IMG, buildResultHtmlDocument, escapeXml, previewHtml, submitHtmlPreviewForm } from "./html-preview.js";
import { withSuppressedChunkReload } from "./chunk-recovery.js";

export { buildResultHtmlDocument, canPreviewHtml, exportTitleOf, previewHtml, setPreviewCsrf, submitHtmlPreviewForm };

let cachedFflate = null;
async function loadFflate() {
  if (cachedFflate) return cachedFflate;
  try {
    cachedFflate = await withSuppressedChunkReload(() => import("fflate"));
    return cachedFflate;
  } catch {
    return null;
  }
}

const textEncoder = new TextEncoder();
const toU8 = (text) => textEncoder.encode(String(text));

let crcTable = null;
function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Tiny standards-compliant ZIP (STORE method 0) fallback for sync callers before fflate is dynamically imported. */
function zipStoreSync(files) {
  const entries = Object.entries(files).map(([name, data]) => {
    const nameBytes = toU8(name);
    const body = data instanceof Uint8Array ? data : toU8(data);
    return { nameBytes, body, crc: crc32(body) };
  });
  let localTotal = 0;
  let cdTotal = 0;
  for (const e of entries) {
    localTotal += 30 + e.nameBytes.length + e.body.length;
    cdTotal += 46 + e.nameBytes.length;
  }
  const out = new Uint8Array(localTotal + cdTotal + 22);
  const view = new DataView(out.buffer);
  let offset = 0;
  const offsets = [];
  for (const e of entries) {
    offsets.push(offset);
    view.setUint32(offset, 0x04034b50, true);
    view.setUint16(offset + 4, 20, true);
    view.setUint16(offset + 6, 0x0800, true);
    view.setUint16(offset + 8, 0, true);
    view.setUint32(offset + 14, e.crc, true);
    view.setUint32(offset + 18, e.body.length, true);
    view.setUint32(offset + 22, e.body.length, true);
    view.setUint16(offset + 26, e.nameBytes.length, true);
    out.set(e.nameBytes, offset + 30);
    out.set(e.body, offset + 30 + e.nameBytes.length);
    offset += 30 + e.nameBytes.length + e.body.length;
  }
  const cdOffset = offset;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    view.setUint32(offset, 0x02014b50, true);
    view.setUint16(offset + 4, 20, true);
    view.setUint16(offset + 6, 20, true);
    view.setUint16(offset + 8, 0x0800, true);
    view.setUint16(offset + 10, 0, true);
    view.setUint32(offset + 16, e.crc, true);
    view.setUint32(offset + 20, e.body.length, true);
    view.setUint32(offset + 24, e.body.length, true);
    view.setUint16(offset + 28, e.nameBytes.length, true);
    view.setUint32(offset + 42, offsets[i], true);
    out.set(e.nameBytes, offset + 46);
    offset += 46 + e.nameBytes.length;
  }
  view.setUint32(offset, 0x06054b50, true);
  view.setUint16(offset + 8, entries.length, true);
  view.setUint16(offset + 10, entries.length, true);
  view.setUint32(offset + 12, cdTotal, true);
  view.setUint32(offset + 16, cdOffset, true);
  return out;
}

function packZip(files, fflateMod = cachedFflate) {
  return fflateMod?.zipSync ? fflateMod.zipSync(files) : zipStoreSync(files);
}

function stamp(at = Date.now()) {
  return formatBeijing(at).replace(/[/: ]/g, (c) => (c === " " ? "_" : "-")) || String(at);
}

export function exportBasename(title = "任务结果", at = Date.now()) {
  const slug = String(title || "任务结果")
    .replace(/[\\/:*?"<>|\s]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 48) || "任务结果";
  return `${slug}_${stamp(at)}`;
}

function base64(bytes) {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}

export function archivedImagePaths(markdown, archiveBase) {
  const { html } = renderMarkdown(markdown || "", { archiveBase });
  return [...new Set([...html.matchAll(ARCHIVED_IMG)].map((m) => m[1].replace(/&amp;/g, "&")))];
}

/**
 * Fetch every archived image (/api/blobs/…, /api/files/…) the result shows, while the signed-in page can still read it.
 * The exported file is opened elsewhere (file://, mail, another browser) where the strict session cookie is not
 * sent, so linked archive images would break; the map holds a data: URI, or null when the image is unavailable.
 */
export async function fetchArchivedImages(markdown, fetcher = fetch, archiveBase) {
  const paths = archivedImagePaths(markdown, archiveBase);
  const images = new Map();
  await Promise.all(paths.map(async (path) => {
    try {
      const response = await fetcher(path, { credentials: "same-origin" });
      const mime = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      if (!response.ok || !/^image\/(?:png|jpeg|gif|webp|bmp|avif)$/.test(mime)) throw Error(String(response.status));
      images.set(path, `data:${mime};base64,${base64(new Uint8Array(await response.arrayBuffer()))}`);
    } catch { images.set(path, null); }
  }));
  return images;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function downloadHtml({ title, request, markdown, filename, archiveBase, reading, appendix, referenceNotice, shouldPublish } = {}) {
  const images=await fetchArchivedImages(`${request || ""}\n\n${markdown || ""}\n\n${appendix || ""}`, fetch, archiveBase);
  if(shouldPublish&&!shouldPublish())return;
  const doc = buildResultHtmlDocument({ title, request, markdown, archiveBase, reading, appendix, referenceNotice, images });
  downloadBlob(new Blob([doc], { type: "text/html;charset=utf-8" }), (filename || exportBasename(title)) + ".html");
}

export async function printPdf({ title, request, markdown, archiveBase, reading, appendix, referenceNotice, shouldPublish } = {}) {
  // Embedded images are already decoded when print runs; lazy archive links in a hidden frame may never load.
  const images=await fetchArchivedImages(`${request || ""}\n\n${markdown || ""}\n\n${appendix || ""}`, fetch, archiveBase);
  if(shouldPublish&&!shouldPublish())return;
  const doc = buildResultHtmlDocument({ title, request, markdown, archiveBase, reading, appendix, referenceNotice, images });
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  Object.assign(frame.style, { position: "fixed", right: "0", bottom: "0", width: "0", height: "0", border: "0" });
  document.body.appendChild(frame);
  const win = frame.contentWindow;
  const finish = () => { try { frame.remove(); } catch {} };
  if (!win) { finish(); throw Error("无法打开打印预览"); }
  win.document.open();
  win.document.write(doc);
  win.document.close();
  const run = () => {
    try {
      if(shouldPublish&&!shouldPublish())return;
      win.focus();
      win.print();
    } finally {
      setTimeout(finish, 1000);
    }
  };
  if (win.document.readyState === "complete") setTimeout(run, 50);
  else win.addEventListener("load", () => setTimeout(run, 50), { once: true });
}

function parseMarkdownTables(markdown) {
  const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
  const tables = [];
  const row = (line) => {
    if (!line.includes("|")) return;
    const cells = [""];
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === "\\" && ["\\", "|"].includes(line[i + 1])) cells[cells.length - 1] += line[++i];
      else if (ch === "|") cells.push("");
      else cells[cells.length - 1] += ch;
    }
    if (cells.length < 2) return;
    if (!cells[0].trim()) cells.shift();
    if (cells.length && !cells.at(-1).trim()) cells.pop();
    return cells.map((cell) => cell.trim());
  };
  for (let i = 0; i < lines.length; i++) {
    const header = row(lines[i]);
    const divider = header && row(lines[i + 1] || "");
    if (!header || !divider || divider.length !== header.length || !divider.every((cell) => /^:?-+:?$/.test(cell))) continue;
    const body = [];
    i++;
    while (i + 1 < lines.length) {
      const cells = row(lines[i + 1]);
      if (!cells) break;
      body.push(cells);
      i++;
    }
    tables.push({ header, rows: body });
  }
  return tables;
}

function sheetXml(rows) {
  const built = rows.map((row, r) => {
    const cols = row.map((value, c) => {
      const ref = `${colName(c)}${r + 1}`;
      const text = String(value ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
      return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(text)}</t></is></c>`;
    }).join("");
    return `<row r="${r + 1}">${cols}</row>`;
  }).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${built}</sheetData></worksheet>`;
}

function colName(index) {
  let n = index, s = "";
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}

export function buildXlsxBytes(markdown, fflateMod = cachedFflate, notice) {
  const encode = fflateMod?.strToU8 || toU8;
  const tables = parseMarkdownTables(markdown);
  const rows = tables.length
    ? tables.flatMap((table, index) => {
        const block = [table.header, ...table.rows.map((row) => {
          const padded = [...row];
          while (padded.length < table.header.length) padded.push("");
          return padded.slice(0, table.header.length);
        })];
        return index ? [[""], ...block] : block;
      })
    : String(markdown || "").split(/\r\n?|\n/).map((line) => [line]);
  // Table-only extraction would otherwise lose the draft's review status.
  if (tables.length && notice) rows.unshift([notice]);
  const width = Math.max(1, ...rows.map((row) => row.length));
  const normalized = rows.map((row) => {
    const next = [...row];
    while (next.length < width) next.push("");
    return next;
  });
  const files = {
    "[Content_Types].xml": encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
      `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
      `</Types>`),
    "_rels/.rels": encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
      `</Relationships>`),
    "xl/workbook.xml": encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
      `<sheets><sheet name="结果" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
      `</Relationships>`),
    "xl/worksheets/sheet1.xml": encode(sheetXml(normalized)),
  };
  return packZip(files, fflateMod);
}

export async function downloadXlsx({ title, markdown, filename, notice, shouldPublish } = {}) {
  const fflateMod = await loadFflate();
  if(shouldPublish&&!shouldPublish())return;
  const bytes = buildXlsxBytes(markdown, fflateMod, notice);
  downloadBlob(new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), (filename || exportBasename(title)) + ".xlsx");
}

function htmlToDocxParagraphs(markdown) {
  // Keep a readable plain-text-ish Word document; embed absolute image links as text when images are present.
  const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
  const origin = typeof location !== "undefined" ? location.origin : "";
  const paras = [];
  for (const line of lines) {
    const trimmed = line.trimEnd();
    if (!trimmed) {
      paras.push('<w:p><w:r><w:t></w:t></w:r></w:p>');
      continue;
    }
    const withLinks = trimmed
      .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, url) => {
        const clean = url.replace(/^<|>$/g, "");
        const src = /^(?:\/api\/blobs\/|sqlite:blob\/)?blob-[a-f\d]{32}$/i.test(clean)
          ? `${origin}/api/blobs/${clean.replace(/^(?:\/api\/blobs\/|sqlite:blob\/)/, "")}`
          : /^\/api\/(?:blobs|files)\//.test(clean) ? origin + clean : clean;
        return `${alt || "图片"}（${src}）`;
      })
      .replace(/(^|[\s：:，、,（【])((?:\/api\/blobs\/|sqlite:blob\/)?blob-[a-f\d]{32}|\/api\/files\/(?:[\w.%-]+\/)*[\w.%-]+\.(?:webp|png|jpe?g|gif|bmp))(?=$|[\s，。；！？、）】]|[.,;!?](?=\s|$))/gi, (_, prefix, id) => {
        const src = /^(?:\/api\/blobs\/|sqlite:blob\/)?blob-/i.test(id)
          ? `${origin}/api/blobs/${id.replace(/^(?:\/api\/blobs\/|sqlite:blob\/)/, "")}`
          : origin + id;
        return `${prefix}${src}`;
      });
    paras.push(`<w:p><w:r><w:t xml:space="preserve">${escapeXml(withLinks)}</w:t></w:r></w:p>`);
  }
  return paras.join("");
}

export function buildDocxBytes({ title, request, markdown } = {}, fflateMod = cachedFflate) {
  const encode = fflateMod?.strToU8 || toU8;
  const body = (String(request || "").trim() ? htmlToDocxParagraphs(`原始要求：\n${request}\n`) : "") + htmlToDocxParagraphs(markdown);
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:body><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>${escapeXml(title || "任务结果")}</w:t></w:r></w:p>${body}` +
    `<w:sectPr/></w:body></w:document>`;
  const files = {
    "[Content_Types].xml": encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `</Types>`),
    "_rels/.rels": encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
      `</Relationships>`),
    "word/document.xml": encode(document),
  };
  return packZip(files, fflateMod);
}

export async function downloadDocx({ title, request, markdown, filename, shouldPublish } = {}) {
  const fflateMod = await loadFflate();
  if(shouldPublish&&!shouldPublish())return;
  const bytes = buildDocxBytes({ title, request, markdown }, fflateMod);
  downloadBlob(new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }), (filename || exportBasename(title)) + ".docx");
}

/** HTML and PDF fetch archived images first, so this returns a promise for every format. */
export async function exportResult(format, { title, request, markdown, archiveBase, notice, reading, appendix, referenceNotice, shouldPublish } = {}) {
  const filename = exportBasename(title);
  if(shouldPublish&&!shouldPublish())return;
  if (format === "md") return downloadBlob(new Blob([String(markdown || "")], { type: "text/markdown;charset=utf-8" }), filename + ".md");
  if (format === "html") return downloadHtml({ title, request, markdown, filename, archiveBase, reading, appendix, referenceNotice, shouldPublish });
  if (format === "pdf") return printPdf({ title, request, markdown, archiveBase, reading, appendix, referenceNotice, shouldPublish });
  if (format === "docx") return downloadDocx({ title, request, markdown, filename, shouldPublish });
  if (format === "xlsx") return downloadXlsx({ title, markdown, filename, notice, shouldPublish });
  throw Error("不支持的导出格式");
}
