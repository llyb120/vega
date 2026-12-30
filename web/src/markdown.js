import { publicInlineReportSource } from "./report-source-safety.js";
import { verificationVideoLabel } from "../../shared/verification-media";
import { safeVerificationAssets, verificationAssetSignature } from "./verification-media.js";
import { ARCHIVE_URL_RE, ARCHIVE_URL_WITH_BASE_RE, archivePathURL, taskScreenshotURL, normalizeLocalArchiveURL, inlineArchiveImage } from "../../shared/markdown-archive-image.js";
const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const MARK = String.fromCharCode(0);
const escape = (value) =>
  String(value).replace(/[&<>"]/g, (c) => ESCAPES[c]);

const TOKEN = new RegExp(MARK + "(\\d+)" + MARK, "g");
const NEVER_MATCH_MENTION_RE = /(?!)()()/gu;

const MAX_MENTION_CACHE = 64;
const mentionCache = new Map();

const MAX_MARKDOWN_CACHE = 384;
const MAX_MARKDOWN_CACHE_CHARS = 80_000;
const markdownCache = new Map();

/** Deterministic content signature for a mentions people list ({ id, name, link? }) for stable downstream caching. */
export function mentionSignature(people) {
  if (!Array.isArray(people) || !people.length) return "";
  let sig = "";
  for (let i = 0; i < people.length; i++) {
    const p = people[i];
    if (!p?.id) continue;
    const name = String(p.name || "").trim();
    if (!name) continue;
    sig += `${p.id}\x1f${name}\x1f${p.link !== false ? "1" : "0"}\x1e`;
  }
  return sig;
}

function resolveMentions(people, sig) {
  if (!sig) return { pattern: undefined, ids: undefined };
  const cached = mentionCache.get(sig);
  if (cached) {
    mentionCache.delete(sig);
    mentionCache.set(sig, cached);
    return cached;
  }
  const ids = new Map();
  for (let i = 0; i < people.length; i++) {
    const p = people[i];
    if (!p?.id) continue;
    const name = String(p.name || "").trim();
    if (!name) continue;
    ids.set(name, { id: String(p.id), link: p.link !== false });
  }
  const names = [...ids.keys()]
    .sort((a, b) => b.length - a.length)
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  // Longest name first, so "@研发助手处理" finds 研发助手; "@" right after a letter or digit (an email) does not count.
  const pattern = names.length ? new RegExp(`(^|[^\\p{L}\\p{N}_])@(${names.join("|")})`, "gu") : undefined;
  const compiled = { pattern, ids };
  if (mentionCache.size >= MAX_MENTION_CACHE) {
    const oldest = mentionCache.keys().next().value;
    if (oldest !== undefined) mentionCache.delete(oldest);
  }
  mentionCache.set(sig, compiled);
  return compiled;
}

export function clearMarkdownCache() {
  markdownCache.clear();
  mentionCache.clear();
}

/** Task/session files directory as a web prefix, e.g. /api/files/employees/<id>/<taskId> */
export function filesArchiveBase(employeeId, taskId) {
  if (!employeeId || !taskId) return;
  return `/api/files/employees/${encodeURIComponent(String(employeeId))}/${encodeURIComponent(String(taskId))}`;
}

const normalizeArchiveFilesURL = (url) => normalizeLocalArchiveURL(url, archiveBase);

/** Route `/api/files/…` and `/api/blobs/…` through the read-only admin `/api/debug/…` endpoints when `debug` is true. */
export function archiveURL(url, debug = false) {
  const value = normalizeArchiveFilesURL(url);
  if (!value) return value;
  if (!debug) {
    if (/^https?:\/\//i.test(value) && typeof location !== "undefined") {
      try {
        const parsed = new URL(value);
        if (parsed.origin === location.origin || parsed.origin.replace(/^http:/, "https:") === location.origin) {
          const path = parsed.pathname + parsed.search + parsed.hash;
          const rewritten = normalizeArchiveFilesURL(path);
          if (rewritten !== path) return parsed.origin + rewritten;
        }
      } catch {}
    }
    return value;
  }
  if (value.startsWith("/api/files/") || value.startsWith("/api/blobs/")) {
    return "/api/debug/" + value.slice("/api/".length);
  }
  const prefixed = /^(\/api\/(?:[\w.~%-]+\/)*?)(files\/|blobs\/)/.exec(value);
  if (prefixed && !prefixed[1].endsWith("/debug/")) {
    return prefixed[1] + "debug/" + value.slice(prefixed[1].length);
  }
  if (/^https?:\/\//i.test(value) && typeof location !== "undefined") {
    try {
      const parsed = new URL(value);
      if (parsed.origin === location.origin || parsed.origin.replace(/^http:/, "https:") === location.origin) {
        const path = parsed.pathname + parsed.search + parsed.hash;
        const rewritten = archiveURL(path, true);
        if (rewritten !== path) return parsed.origin + rewritten;
      }
    } catch {}
  }
  return value;
}

function inlineCodeImageURL(code) {
  const raw = inlineArchiveImage(code, archiveBase);
  return raw ? archiveURL(raw, archiveDebug) : undefined;
}

function imageURL(rawValue) {
  const value = normalizeArchiveFilesURL(rawValue);
  // Prefer strict 32-hex archive ids (bare blob-… or prefixed); keep prefixed non-hex ids for fixtures/legacy.
  const hex = /^(?:\/api\/(?:debug\/)?blobs\/|sqlite:blob\/)?(blob-[a-f\d]{32})$/i.exec(value);
  if (hex) return archiveURL("/api/blobs/" + hex[1], archiveDebug || value.startsWith("/api/debug/"));
  const archived = /^(?:\/api\/(?:debug\/)?blobs\/|sqlite:blob\/)(blob-[\w-]+)$/.exec(value);
  if (archived) return archiveURL("/api/blobs/" + archived[1], archiveDebug || value.startsWith("/api/debug/"));
  // Archived Chrome screenshots and pure-file images.
  if (/^\/api\/(?:[\w.~%-]+\/)*?(?:debug\/)?files\/(?:[\w.%-]+\/)*[\w.%-]+\.(?:webp|png|jpe?g|gif|bmp)$/i.test(value) && !/(^|\/)\.\.?(\/|$)/.test(value.replace(/^\/api\/(?:[\w.~%-]+\/)*?(?:debug\/)?files\//, ""))) {
    return archiveURL(value, archiveDebug);
  }
  const fromPath = archivePathURL(value);
  if (fromPath) return archiveURL(fromPath, archiveDebug);
  // Bare Chrome screenshot filename when the page knows the task/session files directory.
  const fromTask = taskScreenshotURL(value, archiveBase);
  if (fromTask) return archiveURL(fromTask, archiveDebug);
  if (/^data:image\/(?:png|jpeg|gif|webp|bmp|avif);base64,[A-Za-z0-9+/]+={0,2}$/i.test(value))
    return value;
  if (!/^https?:\/\//i.test(value) || /[\u0000-\u001f\u007f\\]/.test(value)) return;
  try {
    const url = new URL(value);
    if (url.hostname && !url.username && !url.password) return archiveURL(url.href, archiveDebug);
  } catch {}
}

/**
 * "@名称" of known people, active only during one renderMarkdown call ({ name, id, link? } list; names are unique per
 * user and per group). Employees the reader can open become links; `link: false` (users, other people's employees in
 * a group) renders a highlighted mention only.
 */
let mentionPattern, mentionIds, archiveBase, archiveDebug = false, verificationAssets;
function useMentions(people, sig) {
  const resolved = resolveMentions(people, sig);
  mentionPattern = resolved.pattern;
  mentionIds = resolved.ids;
}

function imgTag(url, alt = "存档图片") {
  return `<img src="${escape(url)}" alt="${escape(alt)}" loading="lazy" decoding="async" referrerpolicy="no-referrer">`;
}

function formatEmphasis(value) {
  const text = String(value);
  if (!text.includes("*") && !text.includes("~~")) return text;
  const nodes = [];
  let plainStart = 0;
  for (let i = 0; i < text.length; ) {
    const ch = text[i];
    if (ch === "*" || ch === "~") {
      let end = i + 1;
      while (end < text.length && text[end] === ch) end++;
      const len = end - i;
      // Single `~` (e.g. 2026-12-14~2026-12-25) and 3+ `~` stay literal.
      if (ch === "~" && len !== 2) {
        i = end;
        continue;
      }
      const prev = i > 0 ? text[i - 1] : "";
      const next = end < text.length ? text[end] : "";
      const canOpen = Boolean(next) && !/\s/.test(next);
      const canClose = Boolean(prev) && !/\s/.test(prev);
      if (canOpen || canClose) {
        if (i > plainStart) nodes.push({ type: "text", text: text.slice(plainStart, i) });
        nodes.push({ type: "delim", ch, len, origLen: len, canOpen, canClose, openTags: [], closeTags: [] });
        plainStart = end;
      }
      i = end;
    } else {
      i++;
    }
  }
  if (plainStart < text.length) nodes.push({ type: "text", text: text.slice(plainStart) });

  const openers = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.type !== "delim") continue;
    while (node.canClose && node.len > 0) {
      let matchIdx = -1;
      for (let k = openers.length - 1; k >= 0; k--) {
        const candidate = nodes[openers[k]];
        if (candidate.ch !== node.ch || candidate.len <= 0) continue;
        // CommonMark Rule 9/10 for `*`: prevent intraword `*` from splitting `**...**`.
        if (
          node.ch === "*" &&
          ((node.canOpen && node.canClose) || (candidate.canOpen && candidate.canClose)) &&
          (candidate.origLen + node.origLen) % 3 === 0 &&
          (candidate.origLen % 3 !== 0 || node.origLen % 3 !== 0)
        ) {
          continue;
        }
        matchIdx = k;
        break;
      }
      if (matchIdx === -1) break;
      const opener = nodes[openers[matchIdx]];
      let use, tag;
      if (node.ch === "~") {
        use = 2;
        tag = "del";
      } else {
        use = (opener.len === 3 && node.len === 3) ? 1 : (opener.len >= 2 && node.len >= 2 ? 2 : 1);
        tag = use === 2 ? "strong" : "em";
      }
      opener.openTags.unshift(`<${tag}>`);
      node.closeTags.push(`</${tag}>`);
      opener.len -= use;
      node.len -= use;
      openers.splice(matchIdx + 1);
      if (opener.len === 0) openers.splice(matchIdx, 1);
    }
    if (node.canOpen && node.len > 0) {
      openers.push(i);
    }
  }

  let out = "";
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.type === "text") {
      out += node.text;
    } else {
      if (node.closeTags.length) out += node.closeTags.join("");
      if (node.len > 0) out += node.ch.repeat(node.len);
      if (node.openTags.length) out += node.openTags.join("");
    }
  }
  return out;
}

function isPrecededByOddBackslashes(str, index) {
  let count = 0;
  for (let i = index - 1; i >= 0 && str[i] === "\\"; i--) count++;
  return count % 2 === 1;
}

function extractInlineCode(text, protect, report = false) {
  if (!text.includes("`")) return text;
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "`") {
      out += text[i++];
      continue;
    }
    if (isPrecededByOddBackslashes(text, i)) {
      out += text[i++];
      continue;
    }
    let openEnd = i + 1;
    while (openEnd < text.length && text[openEnd] === "`") openEnd++;
    const tickLen = openEnd - i;

    let closeStart = -1;
    for (let j = openEnd; j < text.length; ) {
      if (text[j] === "\n") break;
      if (text[j] !== "`") { j++; continue; }
      let runEnd = j + 1;
      while (runEnd < text.length && text[runEnd] === "`") runEnd++;
      if (runEnd - j === tickLen) {
        closeStart = j;
        break;
      }
      j = runEnd;
    }

    if (closeStart === -1) {
      out += text.slice(i, openEnd);
      i = openEnd;
      continue;
    }
    let code = text.slice(openEnd, closeStart);
    if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code)) {
      code = code.slice(1, -1);
    }
    const src = inlineCodeImageURL(code);
    const authored = report && !src && publicInlineReportSource(code);
    if(authored)out+=protect(`<a href="${escape(authored.href)}" target="_blank" rel="noopener noreferrer" class="report-source report-inline-source" title="报告所列来源（未核实）：${escape(authored.href)}">报告所列来源（未核实） · ${escape(authored.host)}</a>`,code,true,true);
    else out += src ? protect(imgTag(src), code) : protect(`<code>${escape(code)}</code>`, code);
    i = closeStart + tickLen;
  }
  return out;
}

function isSafeLinkUrl(escapedUrl) {
  if (!escapedUrl || escapedUrl.includes(MARK)) return false;
  if (/^\/preview\/pv-[a-f\d]{32}(?:\/[^\s\u0000]*)?$/.test(escapedUrl)) return true;
  if (!/^https?:\/\/[^\s\u0000]+$/i.test(escapedUrl)) return false;
  const raw = escapedUrl.replace(/&amp;/g, "&");
  if (raw.includes("\\")) return false;
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && !!parsed.hostname && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

// Only shorten unlabelled web addresses in reports. Keep authored labels, code
// and the original URL (including query parameters) intact.
function linkHtml(href, label, report) {
  const attrs = `href="${href}" target="_blank" rel="noopener noreferrer"`;
  if (report && href === label && href.length > 36 && /^https?:\/\//i.test(href)) {
    const host = new URL(href.replace(/&amp;/g, "&")).host.replace(/^www\./i, "");
    return `<a ${attrs} class="report-source" title="${href}">${escape(host)}</a>`;
  }
  return `<a ${attrs}>${label}</a>`;
}

function replaceMarkdownLinks(escaped, fragments, protect, report) {
  if (!escaped.includes("](")) return escaped;
  let out = "";
  let i = 0;
  while (i < escaped.length) {
    if (escaped[i] !== "[") {
      out += escaped[i++];
      continue;
    }
    let closeBracket = -1;
    for (let j = i + 1; j < escaped.length; j++) {
      const ch = escaped[j];
      if (ch === "\n" || ch === "[") break;
      if (ch === "]") { closeBracket = j; break; }
    }
    if (closeBracket <= i + 1 || escaped[closeBracket + 1] !== "(") {
      out += escaped[i++];
      continue;
    }
    let depth = 0;
    let closeParen = -1;
    for (let j = closeBracket + 2; j < escaped.length; j++) {
      const ch = escaped[j];
      if (/\s/.test(ch) || ch === MARK || ch === "<" || ch === ">" || ch === '"') break;
      if (ch === "(") depth++;
      else if (ch === ")") {
        if (depth === 0) { closeParen = j; break; }
        depth--;
      }
    }
    if (closeParen === -1) {
      out += escaped[i++];
      continue;
    }
    const label = escaped.slice(i + 1, closeBracket);
    const url = escaped.slice(closeBracket + 2, closeParen);
    if (!isSafeLinkUrl(url)) {
      out += escaped[i++];
      continue;
    }
    const renderedLabel = formatEmphasis(label).replace(TOKEN, (_, idx) => fragments[idx].reportCodeSource ? `<code>${escape(fragments[idx].plain)}</code>` : fragments[idx].html);
    out += protect(linkHtml(url, renderedLabel, report), label, true);
    i = closeParen + 1;
  }
  return out;
}

function parseBareUrl(escapedCandidate) {
  let trimmed = escapedCandidate;
  let suffix = "";
  while (trimmed) {
    const last = trimmed.slice(-1);
    if (/[.,;:!?]/.test(last)) {
      suffix = last + suffix;
      trimmed = trimmed.slice(0, -1);
    } else if (last === ")" || last === "]" || last === "}") {
      const open = last === ")" ? "(" : last === "]" ? "[" : "{";
      const opens = trimmed.split(open).length - 1;
      const closes = trimmed.split(last).length - 1;
      if (closes > opens) {
        suffix = last + suffix;
        trimmed = trimmed.slice(0, -1);
      } else break;
    } else break;
  }
  if (!trimmed) return null;
  const rawUrl = trimmed.replace(/&amp;/g, "&");
  if (rawUrl.includes("\\")) return null;
  try {
    const parsed = new URL(rawUrl);
    if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) return null;
    return { href: trimmed, suffix };
  } catch {
    return null;
  }
}

export function renderInline(text, { report = false, cell = false } = {}) {
  const fragments = [];
  const protect = (html, plain, link = false, reportCodeSource = false) => {
    fragments.push({ html, plain, link, reportCodeSource });
    return MARK + (fragments.length - 1) + MARK;
  };
  let source = extractInlineCode(String(text).replace(/\u0000/g, ""), protect, report)
    .replace(
      /!\[([^\]\n]*)\]\([ \t]*(?:<([^<>\n]+)>|((?:\\[()\\]|[^()\s\\]|\([^()\s]*\))+))(?:[ \t]+(?:"([^"\n]*)"|'([^'\n]*)'))?[ \t]*\)/g,
      (match, alt, bracketed, bare, doubleTitle, singleTitle, offset, str) => {
        if (isPrecededByOddBackslashes(str, offset)) return match;
        const rawUrl=(bracketed||bare).replace(/\\([()\\])/g,"$1");
        alt = alt.replace(TOKEN, (_, i) => fragments[i].plain);
        if(verificationVideoLabel(alt)){
          const asset=verificationAssets?.get(rawUrl);
          if(!asset)return protect('<span class="md-video-unavailable">'+escape(alt)+'（本版未绑定可播放视频，请查看附件）</span>',alt);
          return protect('<span class="md-verification-video"><video controls playsinline preload="none" src="'+escape(asset.src)+'" aria-label="'+escape(alt)+'"></video><span class="md-video-label">'+escape(alt)+'</span></span>',alt);
        }
        const url = imageURL(rawUrl);
        if (!url) return protect(escape(match), match);
        const title = (doubleTitle ?? singleTitle)?.replace(TOKEN, (_, i) => fragments[i].plain);
        return protect(`<img src="${escape(url)}" alt="${escape(alt)}"${title === undefined ? "" : ` title="${escape(title)}"`} loading="lazy" decoding="async" referrerpolicy="no-referrer">`, alt);
      },
    )
    // Older task reports printed archive URLs / Chrome screenshot names instead of Markdown images.
    .replace(
      archiveBase ? ARCHIVE_URL_WITH_BASE_RE : ARCHIVE_URL_RE,
      (match, prefix, url) => {
        const src = imageURL(url);
        return src ? prefix + protect(imgTag(src), url) : match;
      },
    );
  if (mentionPattern && source.includes("@")) {
    source = source.replace(mentionPattern || NEVER_MATCH_MENTION_RE, (match, prefix, name) => {
      const { id, link } = mentionIds.get(name);
      return prefix + protect(link ? `<a class="mention" href="/employees/${encodeURIComponent(id)}" data-employee="${escape(id)}">@${escape(name)}</a>` : `<span class="mention">@${escape(name)}</span>`, "@" + name);
    });
  }
  source = source.replace(/\\([\\*`[\]~])/g, (_, ch) => protect(escape(ch), ch));
  let escaped = replaceMarkdownLinks(escape(source), fragments, protect, report)
    .replace(
      /(^|[^\w/@=&])(https?:\/\/(?:&amp;|[^\s<>&"'\u0000。，；！？、）】》”’])+)/gi,
      (match, prefix, candidate, offset, str) => {
        const urlStart = offset + prefix.length;
        const afterChar = str[offset + match.length];
        if (str.slice(Math.max(0, urlStart - 2), urlStart) === "](" || afterChar === MARK) return match;
        const parsed = parseBareUrl(candidate);
        if (!parsed) return match;
        return prefix + protect(linkHtml(parsed.href, parsed.href, report), parsed.href, true) + parsed.suffix;
      },
    );
  // Only plain breaks are allowed. Links and code are already protected.
  if (report && cell) escaped = escaped.replace(/&lt;br\s*\/?&gt;/gi, "<br>");
  // Separate a run of source notes only if each clause actually cites a link.
  // At this point URLs and code are opaque tokens, so their semicolons stay put.
  if (report && !cell && /[;；]/.test(escaped) && fragments.length > 1) {
    const notes = escaped.split(/(?<=[;；])\s*/);
    const citesLink = note => [...note.matchAll(TOKEN)].some(([, i]) => fragments[i].link);
    if (notes.length > 1 && notes.every(citesLink)) {
      escaped = notes.join("<br>");
    }
  }
  // Only an explicit bold label at the start of a line can carry a tone.
  // Code, links and mentions are still opaque tokens at this point.
  const formatted = formatEmphasis(escaped)
    .replace(/^<strong>(需求理解 · V\d+)<\/strong>/, '<strong class="md-brief">$1</strong>')
    .replace(/^<strong>(已验证|已通过|已完成|已修复)([：:]?)<\/strong>/, '<strong class="md-ok">$1$2</strong>')
    .replace(/^<strong>(容易漏掉|待确认|待验证|未验证|注意|风险)([：:]?)<\/strong>/, '<strong class="md-warn">$1$2</strong>')
    .replace(/^<strong>(未通过|失败|阻塞)([：:]?)<\/strong>/, '<strong class="md-danger">$1$2</strong>');
  return formatted.replace(TOKEN, (_, i) => fragments[i].html);
}

function tableRow(line) {
  if (!line.includes("|")) return;
  const cells = [""];
  let pipes = 0;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === "\\" && ["\\", "|"].includes(line[i + 1]))
      cells[cells.length - 1] += line[++i];
    else if (char === "|") {
      cells.push("");
      pipes++;
    } else cells[cells.length - 1] += char;
  }
  if (!pipes) return;
  if (!cells[0].trim()) cells.shift();
  if (cells.length && !cells[cells.length - 1].trim()) cells.pop();
  if (cells.length) return cells.map((cell) => cell.trim());
}

// Some decision prompts contain a visually explicit comparison table but
// omit the GFM header separator. Repair only the rendering grammar, never
// the question text: require a full block of outer-pipe rows, a nonempty
// header, >=2 columns, >=2 equally wide body rows. No pipe commands,
// inconsistent rows or escaped closing delimiter qualify. Start only at
// the block boundary, so a malformed row cannot turn the suffix into a table.
const pipeDecisionLine = line => /^[ \t]*\|/.test(line || "");
const dividerCell = cell => /^:?-+:?$/.test(cell);
function explicitDecisionRow(line) {
  if (!/^ {0,3}\|/.test(line)) return;
  const value = line.trimEnd();
  if (!value.endsWith("|")) return;
  let slash = 0;
  for (let i = value.length - 2; value[i] === "\\"; i--) slash++;
  if (slash % 2) return;
  // Raw pipes inside a code span are not valid table separators. GFM
  // escaped pipes remain handled by the existing tableRow parser.
  let codeTicks = 0;
  for(let i=0;i<value.length;i++){
    if(value[i]==="\\"&&["\\","|","`"].includes(value[i+1])){i++;continue;}
    if(value[i]==="`"){
      let n=1;while(value[i+n]==="`")n++;
      if(!codeTicks)codeTicks=n;else if(codeTicks===n)codeTicks=0;
      i+=n-1;
    }else if(codeTicks&&value[i]==="|")return;
  }
  if(codeTicks)return;
  return tableRow(line);
}
// Both decision rendering and its streaming block splitter use the same
// fence character/length. A triple-backtick sample cannot close an outer
// four-backtick code fence and accidentally expose its literal pipe rows.
function decisionFence(line) {
  const m=line.match(/^[ \t]*(`{3,}|~{3,})(.*)$/);
  if(!m)return;
  return {language:m[2].trim(),close:new RegExp("^[ \t]*"+m[1][0]+"{"+m[1].length+",}[ \t]*$")};
}
function decisionTableEnd(lines,index) {
  if(index>0&&pipeDecisionLine(lines[index-1]))return;
  const header=explicitDecisionRow(lines[index]);
  if(!header||header.length<2||header.some(cell=>!cell)||header.every(dividerCell))return;
  let end=index+1;
  while(end<lines.length&&pipeDecisionLine(lines[end])){
    const cells=explicitDecisionRow(lines[end]);
    if(!cells||cells.length!==header.length||cells.every(dividerCell))return;
    end++;
  }
  return end-index>=3?end:undefined;
}

/**
 * Split streaming Markdown into immutable closed prefix blocks and an active tail block.
 * Every boundary matches renderBlocks() flush points (closed fenced code blocks or blank lines outside fences)
 * so settled prefix DOM nodes stay mounted while only the active tail updates.
 */
export function splitStreamingMarkdown(text, decisionTables=false) {
  const normalized = String(text || "").replace(/\r\n?/g, "\n");
  if (!normalized) return { settled: [], tail: "" };
  const lines = normalized.split("\n");
  const settled = [];
  let blockStart = 0;
  let inFence = false, closingFence;

  const pushChunk = (start, end) => {
    if (end <= start) return;
    let hasContent = false;
    for (let k = start; k < end; k++) {
      if (lines[k].trim()) { hasContent = true; break; }
    }
    if (hasContent) settled.push(lines.slice(start, end).join("\n"));
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inFence) {
      const fence=decisionTables?decisionFence(line):undefined;
      if (decisionTables?Boolean(fence):/^\s*```/.test(line)) {
        closingFence=fence?.close??/^\s*```/;
        if (i < lines.length - 1) {
          pushChunk(blockStart, i);
          blockStart = i;
        }
        inFence = true;
        continue;
      }
      if (!line.trim() && i < lines.length - 1) {
        pushChunk(blockStart, i);
        blockStart = i + 1;
      }
    } else if (closingFence.test(line) && i < lines.length - 1) {
      inFence = false;
      pushChunk(blockStart, i + 1);
      blockStart = i + 1;
    }
  }

  const tail = lines.slice(blockStart).join("\n");
  return { settled, tail };
}

// shortcut: chat-oriented Markdown subset (no raw HTML or reference-style images);
// upgrade to a full parser if richer message formatting is required.
export function renderMarkdown(text, options = {}) {
  const str = String(text || "");
  if (!str) return { html: "", codes: [] };
  const base = options.archiveBase || "";
  const debug = Boolean(options.debug);
  const report = Boolean(options.report);
  const decisionTables = Boolean(options.decisionTables);
  const sig = typeof options.mentionSig === "string" ? options.mentionSig : mentionSignature(options.mentions);
  const useCache = !options.readingMarks && !options.streaming && str.length <= MAX_MARKDOWN_CACHE_CHARS;
  const media=safeVerificationAssets(options.verificationMedia);
  const mediaSig=verificationAssetSignature(media);
  const cacheKey = useCache ? `${report ? "1" : "0"}|${debug ? "1" : "0"}|${decisionTables ? "1" : "0"}|${sig.length}:${sig}|${base.length}:${base}|${mediaSig.length}:${mediaSig}|${str}` : "";

  if (useCache) {
    const hit = markdownCache.get(cacheKey);
    if (hit) {
      markdownCache.delete(cacheKey);
      markdownCache.set(cacheKey, hit);
      return hit;
    }
  }

  useMentions(options.mentions, sig);
  archiveBase = base || undefined;
  archiveDebug = debug;
  verificationAssets=new Map(media.map(a=>[a.sourceUrl,a]));
  let result;
  try {
    result = renderBlocks(str, report, report ? options.readingMarks : undefined, options.staticReferences === true, undefined, undefined, decisionTables, decisionTables && !options.streaming);
  } finally {
    mentionPattern = undefined;
    mentionIds = undefined;
    archiveBase = undefined;
    archiveDebug = false;
    verificationAssets=undefined;
  }

  if (useCache) {
    if (markdownCache.size >= MAX_MARKDOWN_CACHE) {
      const oldest = markdownCache.keys().next().value;
      if (oldest !== undefined) markdownCache.delete(oldest);
    }
    markdownCache.set(cacheKey, result);
  }
  return result;
}

function indentWidth(leading) {
  let width = 0;
  for (let i = 0; i < leading.length; i++) {
    width += leading[i] === "\t" ? 4 : 1;
  }
  return width;
}

// A compressed row can contain several parallel series. Only expand plain
// numeric lists of equal length. Never split prose, Markdown or URL parameters.
const NUMERIC_ITEM = /^[<>=≤≥+~≈￥¥$€£−-]*\s*\d[\d\s.,，%％‰<>=≤≥+~≈/—–−-]*(?:[(（][\p{L}\d\s.,%％+/-]+[)）])?[⁰¹²³⁴⁵⁶⁷⁸⁹]*$/u;
function reportSeries(cells) {
  const series = cells.map(value => {
    if (!/[;；]|<br\s*\/?>/i.test(value)) return null;
    const items = value.split(/[;；]|<br\s*\/?>/i).map(item => item.trim());
    return items.length <= 100 && items.every(item => NUMERIC_ITEM.test(item)) ? items : null;
  });
  const lists = series.filter(Boolean);
  return lists.length >= 2 && lists.every(list => list.length === lists[0].length) ? series : null;
}

/**
 * Deliberately narrow publication surface. Uses the renderer's table parser
 * and report-series decision, never guesses inner Markdown spans.
 * Only complete plain lines, rendered data cells, or standalone top-level list items qualify.
 * These are literal excerpts, not independently adjudicated statements.
 * Offsets retain original CRLF UTF-16 units.
 */
function markdownListItem(line) {
  const unordered=line.match(/^([ \t]*)[-*+]\s+(.+)$/),ordered=line.match(/^([ \t]*)(\d+)[.)]\s+(.+)$/);
  if(!unordered&&!ordered)return;
  const item=unordered?unordered[2]:ordered[3];
  return {tag:unordered?"ul":"ol",indent:indentWidth(unordered?unordered[1]:ordered[1]),item,
    start:ordered?Number(ordered[2]):1,offset:line.length-item.length};
}
// A readable legacy single-line claim may be the parent of explicit source
// notes, but not a continuation or a different nested proposition. These
// child labels are presentation boundaries only, never sources or grants.
function sourceNoteChild(item) {
  return /^(?:原文短引|原文引文|原文摘录)\s*[:：]\s*(?:“[^”]+”|「[^」]+」|"[^"]+")\s*$/.test(item)||
    /^(?:来源|出处)\s*[:：]\s*(?:https?:\/\/[^\s]+|\[[^\]\r\n]+\]\(https?:\/\/[^\s)]+\))\s*$/i.test(item);
}
// Source ordinal and exact spelling must agree with the actual block renderer;
// a styled copy elsewhere (e.g. "st**ab**le") also makes the claim ambiguous.
// Build this projection lazily, once per indexed publication, not per item.
function listPublicationCheck(text) {
  let visible;const rows=new Set();
  const comparable=s=>s.normalize("NFC").replace(/\p{Cf}/gu,"").replace(/[\p{Zs}\t\f]+/gu," ");
  return (row,claim)=>{
    if(visible===undefined){
      try{
        const {html}=renderBlocks(text,true,undefined,false,i=>rows.add(i));
        // Only our renderer's escaped HTML is processed, never author HTML.
        // Keep block boundaries; unwrap inline tags before decoding once.
        const entities={"&amp;":"&","&lt;":"<","&gt;":">","&quot;":'"'};
        visible=comparable(html.replace(/<[^>]+>/g,tag=>/^<\/?(?:p|li|ul|ol|h[1-6]|div|td|th|blockquote|br|pre|hr|img|video)(?:\s|\/?>)/i.test(tag)?"\n":"")
          .replace(/&(?:amp|lt|gt|quot);/g,e=>entities[e]));
      }catch{visible="";} // An unrecognizable publication can't gain a citation.
    }
    const name=comparable(claim),at=visible.indexOf(name);
    return rows.has(row)&&at>=0&&visible.indexOf(name,at+1)<0;
  };
}
export function exactReportStatementUnit(units,at,claim){
  const unit=units.get(at);
  return unit&&unit.chars===claim.length&&(!unit.check||unit.check(claim))?unit:undefined;
}
export function plainReportStatementUnits(text,{legacyListItems=false}={}) {
  const units=new Map();
  if(typeof text!=="string"||!text||text.length>512*1024)return units;
  const segments=text.split(/(\r\n|\r|\n)/),lines=[],offsets=[];
  let at=0;
  for(let i=0;i<segments.length;i+=2){
    lines.push(segments[i]);offsets.push(at);at+=segments[i].length+(segments[i+1]?.length||0);
  }
  const listCheck=listPublicationCheck(text);
  // Don't interpret Markdown inside opaque HTML containers or comments.
  // Conservative by design: decline this *new* surface if raw HTML is used.
  const opaqueMarkup=/<!--|<\/?[a-z][a-z\d:-]*(?:[\s/>]|$)/im.test(text.replace(/<br\s*\/?>/gi,""));
  const archivePattern=new RegExp(ARCHIVE_URL_WITH_BASE_RE.source,"i");
  const plain=value=>value.length>0&&value.length<=320&&
    !/[\x00-\x1f\x7f\p{Cf}\x60\\*~_\[\]<>|]/u.test(value)&&!/https?:\/\//i.test(value)&&!archivePattern.test(value);
  const put=(value,start,surface)=>{
    const excerpt=value.trim();
    if(plain(excerpt))units.set(start+value.indexOf(excerpt),{chars:excerpt.length,surface});
  };
  const special=/^\s*(?:#{1,6}\s|>|[-*+]\s|\d+[.)]\s|[-*_](?:\s*[-*_]){2,}\s*$)/;
  const tableEnd=/^\s{0,3}(?:\x60\x60\x60|#{1,6}\s|>|[-*+]\s|\d+[.)]\s)/;
  let fence="",comment=false,htmlTag="";
  const unsafe=new Set();
  for(let i=0;i<lines.length;i++){
    const line=lines[i];
    if(fence){if(line.trimStart().startsWith(fence))fence="";unsafe.add(i);continue;}
    const opening=/^\s*(\x60\x60\x60|~~~)/.exec(line);
    if(opening){fence=opening[1];unsafe.add(i);continue;}
    if(comment){if(line.includes("-->"))comment=false;unsafe.add(i);continue;}
    if(line.includes("<!--")){comment=line.lastIndexOf("<!--")>line.lastIndexOf("-->");unsafe.add(i);continue;}
    if(htmlTag){if(line.toLowerCase().includes("</"+htmlTag+">"))htmlTag="";unsafe.add(i);continue;}
    const tag=/(?:^|\s)<([a-z][a-z0-9-]*)(?:\s|>|$)/i.exec(line);
    if(tag&&!line.toLowerCase().includes("</"+tag[1].toLowerCase()+">")&&
      !/\/\s*>$/.test(line)&&!/^(?:br|hr|img|input|meta|link|wbr)$/i.test(tag[1])){
      htmlTag=tag[1].toLowerCase();unsafe.add(i);
    }
  }
  for(let i=0;i<lines.length;i++){
    const line=lines[i];
    if(unsafe.has(i)||!line.trim())continue;
    const row=markdownListItem(line);
    if(row){
      const excerpt=row.item.trim();
      if(row.indent===0&&excerpt.length>0&&excerpt.length<=320&&
        !/[\x00-\x1f\x7f\p{Cf}\x60\\*~\[\]<>|]/u.test(excerpt)&&!/https?:\/\//i.test(excerpt)&&
        !archivePattern.test(excerpt)&&(!legacyListItems||renderInline(excerpt,{report:true})===escape(excerpt))){
        const start=offsets[i]+row.offset+row.item.indexOf(excerpt);
        let j=i+1,valid=true,childIndent=null;
        for(;j<lines.length&&lines[j].trim();j++){
          const child=markdownListItem(lines[j]);
          if(child?.indent===0||/^\s{0,3}(?:#{1,6}\s|>|[-*_](?:\s*[-*_]){2,}\s*$|\x60\x60\x60|~~~)/.test(lines[j]))break;
          if(!legacyListItems||unsafe.has(j)||!child||!child.indent||childIndent!==null&&child.indent!==childIndent||!sourceNoteChild(child.item.trim())){valid=false;break;}
          childIndent=child.indent;
        }
        while(valid&&j<lines.length&&!lines[j].trim())j++;
        if(valid&&j<lines.length&&/^[ \t]/.test(lines[j]))valid=false;
        if(valid){
          // A new locator excludes only a standard marker; it must not borrow
          // a nested source note, absorb a continuation, or hide any syntax.
          const strict=childIndent===null&&!opaqueMarkup&&/^(?:[-+*]|\d{1,9}[.)]) [^\s]/.test(line)&&
            row.item===excerpt&&!/ {2}|[\p{Zl}\p{Zp}]/u.test(excerpt)&&!/^#{1,6}\s/.test(excerpt)&&!markdownListItem(excerpt)&&
            !/(?:^|[^\p{L}\p{N}])_|_(?:[^\p{L}\p{N}]|$)/u.test(excerpt);
          if(strict)units.set(start,{chars:excerpt.length,surface:"list_item",check:claim=>listCheck(i,claim)});
          else if(legacyListItems)units.set(start,{chars:excerpt.length,surface:"legacy_list_item"});
        }
      }
      continue;
    }
    if(special.test(line))continue;
    const head=tableRow(line),divider=head&&tableRow(lines[i+1]||"");
    if(head&&divider?.length===head.length&&divider.every(cell=>/^:?-+:?$/.test(cell))){
      ++i;
      while(i+1<lines.length&&!tableEnd.test(lines[i+1])){
        const cells=tableRow(lines[i+1]);
        if(!cells)break;
        ++i;
        if(unsafe.has(i)||head.length>64||cells.length>64)continue;
        const row=lines[i];
        if(/[\\\x60*~_\[\]<>]/.test(row)||reportSeries(head.map((_,column)=>cells[column]||"")))continue;
        let pos=offsets[i];
        const entries=row.split("|").map(value=>{const result={value,pos};pos+=value.length+1;return result;});
        if(!entries[0]?.value.trim())entries.shift();
        if(entries.length&&!entries.at(-1)?.value.trim())entries.pop();
        if(entries.length!==cells.length)continue;
        // Renderer drops columns beyond the declared header.
        entries.slice(0,head.length).forEach(({value,pos})=>put(value,pos,"table_cell"));
      }
      continue;
    }
    if(!/^\s/.test(line))put(line,offsets[i],"line");
  }
  return units;
}

// V2: only independently rendered complete units. Keep the V1 index above
// unchanged for already-published locators. Display text is not a new fact;
// it is the actual renderer's text, or an explicitly labeled table row.
// No whitespace-folding/normalization is used to ACCEPT a new claim.
const comparableUnit=s=>s.normalize("NFC").replace(/\p{Cf}/gu,"").replace(/[\p{Zs}\t\f]+/gu," ");
const decodeUnit=s=>s.replace(/&(amp|lt|gt|quot);/g,(_,v)=>({amp:"&",lt:"<",gt:">",quot:'"'}[v]));
const boundedUnit=s=>typeof s==="string"&&s.length>0&&s.length<=320&&!/[\x00-\x1f\x7f\p{Cf}\p{Zl}\p{Zp}]/u.test(s);
function richInline(raw,cell=false) {
  if(!boundedUnit(raw)||/https?:\/\//i.test(raw)||/\\/.test(raw)||/ {2}/.test(raw)||
     new RegExp(ARCHIVE_URL_WITH_BASE_RE.source,"i").test(raw))return;
  const html=renderInline(raw,{report:true,cell});
  // Whitelist only emphasis and inline code. Links, strikethrough, images,
  // placeholders, line breaks and other transformations are not transparent.
  const tags=html.match(/<[^>]*>/g)||[];
  if(tags.some(t=>!/^<\/?(?:strong|em|code)(?: class="md-(?:brief|ok|warn|danger)")?>$/.test(t)))return;
  const plain=decodeUnit(html.replace(/<[^>]+>/g,""));
  if(!boundedUnit(plain)||plain!==plain.trim()||/^<code>[^<]*<\/code>$/.test(html))return;
  return {plain,formatted:html!==escape(raw)};
}
export function richReportStatementUnits(text) {
  const units=new Map(),pending=[];
  if(typeof text!=="string"||!text||text.length>512*1024)return units;
  // The version reader can resolve a short screenshot reference into an
  // angle-bracketed /api/files/... Markdown image destination. It is not an
  // HTML container. Remove only that recognized image-destination syntax
  // from the safety scan, not from the indexed original text.
  const markup=text.replace(/(!\[[^\]<>\r\n]*\]\([ \t]*)<((?:\/api\/files\/|https?:\/\/)[^<>\r\n]+)>/gi,"$1$2");
  if(/<!--|<\/?[a-z][a-z\d:-]*(?:[\s/>]|$)/im.test(markup.replace(/<br\s*\/?>/gi,"")))return units;
  const parts=text.split(/(\r\n|\r|\n)/),lines=[],offsets=[];
  let pos=0;
  for(let i=0;i<parts.length;i+=2){lines.push(parts[i]);offsets.push(pos);pos+=parts[i].length+(parts[i+1]?.length||0);}
  const hardBoundary=line=>!line?.trim()||/^\s{0,3}(?:#{1,6}\s|>|[-*+]\s|\d+[.)]\s|(?:[-*_]\s*){3,}$|\x60\x60\x60)/.test(line);
  const fences=new Set();let tilde=false;
  for(let i=0;i<lines.length;i++){
    if(/^\s*~~~/.test(lines[i])){tilde=!tilde;fences.add(i);}
    else if(tilde)fences.add(i);
  }
  // All candidates are generated by the real block renderer; reject any
  // block whose raw spelling is ambiguous. Bound memory/work for large reports.
  let rendered;
  try{
    rendered=renderBlocks(text,true,undefined,false,undefined,u=>{
      if(pending.length>1024)return;
      if(u.kind==="table"){
        if(u.header.length<2||u.header.length>12)return;
        const headers=u.header.map(h=>richInline(h,true)?.plain);
        if(headers.some(h=>!h||h.length>64)||new Set(headers.map(comparableUnit)).size!==headers.length)return;
        const keys=new Map();
        for(const r of u.rows){
          const key=richInline(r.cells[0],true)?.plain;
          // A row ineligible for its own citation still affects every
          // sibling's visible identity. If its key cannot be determined
          // under the same exact renderer rules (e.g. a link label or an
          // entire code span), withholding the table is safer than assuming
          // that key cannot duplicate another visible row.
          if(!key)return;
          const k=comparableUnit(key);keys.set(k,(keys.get(k)||0)+1);
        }
        for(const r of u.rows){
          if(pending.length>1024)return;
          const raw=lines[r.row].trim();
          if(fences.has(r.row)||!boundedUnit(raw)||r.cells.length!==headers.length||
             /\\/.test(raw)||reportSeries(r.cells))continue;
          const vals=r.cells.map(v=>richInline(v,true)?.plain);
          if(vals.some(v=>!v)||keys.get(comparableUnit(vals[0]))!==1)continue;
          const visible=vals.map((v,i)=>headers[i]+"："+v).join("；");
          if(!boundedUnit(visible))continue;
          pending.push({start:offsets[r.row]+lines[r.row].indexOf(raw),chars:raw.length,raw,text:visible,surface:"table_row"});
        }
        return;
      }
      const i=u.row,raw=u.raw;
      if(fences.has(i)||!boundedUnit(raw)||raw!==raw.trim())return;
      const visible=richInline(raw);
      if(!visible?.formatted||!visible.plain||visible.plain===raw)return;
      if(u.kind==="rich_line"){
        // A physical line wrap is not its own proposition.
        if(!hardBoundary(lines[i-1])||!hardBoundary(lines[i+1]))return;
      }else{
        // The actual top-level item must not have a continuation, child,
        // loose indentation or task checkbox. Do not strip their qualifiers.
        if(!/^(?:[-+*]|\d{1,9}[.)]) [^\s]/.test(lines[i]))return;
        let j=i+1;
        if(lines[j]?.trim()&&!hardBoundary(lines[j]))return;
        while(j<lines.length&&!lines[j].trim())j++;
        if(j<lines.length&&/^[ \t]/.test(lines[j]))return;
      }
      pending.push({start:offsets[i]+u.offset,chars:raw.length,raw,text:visible.plain,surface:u.kind});
    }).html;
  }catch{return units;}
  if(pending.length>1024)return units;
  const display=comparableUnit(decodeUnit(rendered.replace(/<[^>]+>/g,tag=>/^<\/?(?:p|li|ul|ol|h[1-6]|div|td|th|blockquote|br|pre|hr|img|video)(?:\s|\/?>)/i.test(tag)?"\n":"")));
  const counts=new Map();
  for(const u of pending){const k=comparableUnit(u.text);counts.set(k,(counts.get(k)||0)+1);}
  for(const u of pending){
    const key=comparableUnit(u.text);
    u.check=()=>{
      const at=text.indexOf(u.raw);
      if(at!==u.start||text.indexOf(u.raw,at+1)!==-1||counts.get(key)!==1)return false;
      if(u.surface==="table_row")return true;
      const v=display.indexOf(key);
      return v>=0&&display.indexOf(key,v+1)===-1;
    };
    units.set(u.start,u);
  }
  return units;
}
export function findRichReportStatement(units,claim,raw,surface) {
  if(!boundedUnit(claim))return;
  const matches=[...units.values()].filter(u=>(raw===undefined?(u.raw===claim||u.text===claim):(u.raw===raw&&u.text===claim))&&
    (!surface||surface===u.surface)&&u.check());
  return matches.length===1?matches[0]:undefined;
}

function renderTableRow(cells, attributes, report, notes) {
  const values = attributes.map((_, column) => cells[column] || "");
  const series = report ? reportSeries(values) : null;
  const count = series?.find(Boolean)?.length || 1;
  const rows = [];
  for (let i = 0; i < count; i++) {
    const columns = values.map((value, column) => {
      const items = series?.[column];
      if (i && !items) return "";
      const span = series && !items ? ` rowspan="${count}"` : "";
      const body = renderInline(items ? items[i] : value, { report, cell: true });
      return `<td${attributes[column]}${span}>${body}${!series && notes ? notes(column) : ""}</td>`;
    });
    rows.push(`<tr${i ? ' class="series-continuation"' : ""}>${columns.join("")}</tr>`);
  }
  return rows.join("");
}

// Marker content is generated exclusively from bounded integer IDs and fixed labels.
function marker(item,staticRefs) {
  if(!item||!Number.isSafeInteger(item.idx)||item.idx<0||!Array.isArray(item.numbers))return "";
  const nums=item.numbers.filter(n=>Number.isSafeInteger(n)&&n>0&&n<=200);
  const flag=item.kind==="inference"?"据此推断":item.kind==="gap"?"待核对":"";
  const indices=nums.map(n=>"["+n+"]").join("");
  const visible=item.kind==="inference"?flag+" "+indices:flag||indices;
  if(!visible)return "";
  if(staticRefs)return nums.length?'<sup>'+(flag||"")+nums.map(n=>'<a href="#vega-ref-'+n+'">['+n+']</a>').join("")+'</sup>':'<small>（待核对）</small>';
  return '<button type="button" class="report-note '+(flag?"report-note-label":"")+'" data-report-note="'+item.idx+'" aria-haspopup="dialog" aria-label="'+(flag||"查看依据 "+nums.join("、"))+'">'+visible+'</button>';
}
function renderBlocks(text, report, marks, staticRefs=false, plainListRow, publicationUnit, decisionTables=false, inferDecisionTables=false) {
  const inline = value => renderInline(value, { report });
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n"),
    html = [],
    codes = [];
  const offsets=[];
  if(marks?.size){
    let pos=0; for(const line of text.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g)||[]){offsets.push(pos);pos+=line.length;}
  }
  const noteAt=at=>marker(marks?.get(at),staticRefs);
  let paragraph = [],
    listStack = [],
    quote = [];
  const flushParagraphAndQuote = () => {
    if (paragraph.length) {
      html.push(`<p>${paragraph.join("<br>")}</p>`);
      paragraph = [];
    }
    if (quote.length) {
      html.push(
        `<blockquote>${quote.map(inline).join("<br>")}</blockquote>`,
      );
      quote = [];
    }
  };
  const closeListTo = (depth = 0) => {
    while (listStack.length > depth) {
      const top = listStack.pop();
      if (top.liOpen) html.push("</li>");
      html.push(`</${top.tag}>`);
    }
  };
  const flush = () => {
    flushParagraphAndQuote();
    closeListTo(0);
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence=decisionTables?decisionFence(line):undefined;
    if (decisionTables?Boolean(fence):/^\s*```/.test(line)) {
      flush();
      const language = fence?fence.language:line.trim().slice(3).trim(),
        body = [];
      const closes=fence?.close??/^\s*```/;
      while (i + 1 < lines.length && !closes.test(lines[++i]))
        body.push(lines[i]);
      const code = body.join("\n");
      codes.push(code);
      const block = `<div class="code-block"><div class="code-head"><span>${escape(language || "code")}</span><button type="button" class="code-copy" data-code="${codes.length - 1}">复制</button></div><pre><code>${escape(code)}</code></pre></div>`;
      html.push(
        body.length > 18
          ? `<details class="code-fold"><summary>展开 ${escape(language || "code")} 代码 · ${body.length} 行</summary>${block}</details>`
          : block,
      );
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+)$/);
    if (heading) {
      flush();
      html.push(`<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`);
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      html.push("<hr>");
      continue;
    }
    const listItem=markdownListItem(line);
    if(listItem) {
      const {tag,indent,item,start}=listItem;
      if (paragraph.length || quote.length) flushParagraphAndQuote();
      while (listStack.length && listStack[listStack.length - 1].indent > indent) {
        closeListTo(listStack.length - 1);
      }
      const top = listStack[listStack.length - 1];
      if (!top || indent > top.indent) {
        // Keep the author's numbering when a list resumes after other blocks ("4. …" after bullets).
        html.push(tag === "ol" && start !== 1 ? `<ol start="${start}">` : `<${tag}>`);
        listStack.push({ tag, indent, liOpen: false });
      } else if (top.tag !== tag) {
        closeListTo(listStack.length - 1);
        html.push(tag === "ol" && start !== 1 ? `<ol start="${start}">` : `<${tag}>`);
        listStack.push({ tag, indent, liOpen: false });
      } else if (top.liOpen) {
        html.push("</li>");
        top.liOpen = false;
      }
      const taskMatch = item.match(/^\[([ xX])\](?:\s+(.*)|$)/);
      if (taskMatch) {
        const checked = taskMatch[1].toLowerCase() === "x";
        html.push(`<li class="task-list-item"><input type="checkbox" class="task-checkbox" disabled${checked ? " checked" : ""}>${inline(taskMatch[2] || "")}`);
      } else {
        const body=inline(item);
        if(plainListRow&&indent===0&&body===escape(item))plainListRow(i);
        if(publicationUnit&&indent===0)publicationUnit({kind:"rich_list_item",row:i,raw:item,offset:listItem.offset});
        const reading=marks?.size&&indent===0?noteAt(offsets[i]+listItem.offset+item.indexOf(item.trim())):"";
        html.push(`<li>${body}${reading}`);
      }
      listStack[listStack.length - 1].liOpen = true;
      continue;
    }
    const quoted = line.match(/^\s*>\s?(.*)$/);
    if (quoted) {
      if (paragraph.length || listStack.length) {
        if (paragraph.length) {
          html.push(`<p>${paragraph.join("<br>")}</p>`);
          paragraph = [];
        }
        closeListTo(0);
      }
      quote.push(quoted[1]);
      continue;
    }
    const header = tableRow(line),
      divider = header && tableRow(lines[i + 1] || "");
    const standard=header&&divider?.length===header.length&&divider.every(dividerCell);
    const inferredEnd=!standard&&inferDecisionTables&&!listStack.length&&!quote.length?decisionTableEnd(lines,i):undefined;
    if (standard||inferredEnd!==undefined) {
      flush();
      const tableReport=report&&!decisionTables;
      const align = (standard?divider:header.map(()=>"")).map((cell) => {
        if (cell.endsWith(":")) return cell.startsWith(":") ? "center" : "right";
        return cell.startsWith(":") ? "left" : "";
      });
      // Only plain, short headings can act as labels in the narrow layout.
      const stack = tableReport && header.length >= 3 && header.length <= 6 &&
        header.every(value => value.length && value.length <= 24 && !/[`*~\[\]<>]/.test(value));
      const styles = align.map(value => value ? ` style="text-align:${value}"` : "");
      const headings = header.map((value, column) =>
        `<th scope="col"${styles[column]}>${renderInline(value, { report:tableReport, cell: true })}</th>`);
      const attributes = header.map((value, column) =>
        styles[column] + (stack ? ` data-label="${escape(value)}"` : ""));
      const body = [], publicationRows=publicationUnit?[]:undefined;
      if(standard)i++;
      while (i + 1 < (inferredEnd??lines.length)) {
        if (/^\s{0,3}(?:```|#{1,6}\s|>|[-*+]\s|\d+[.)]\s)/.test(lines[i + 1])) break;
        const cells = tableRow(lines[i + 1]);
        if (!cells) break;
        publicationRows?.push({row:i+1,cells});
        const rowOffset=marks?.size?offsets[i+1]+lines[i+1].indexOf(lines[i+1].trim()):undefined;
        const rowMark=marks?.get(rowOffset);
        let cellNote;
        if(rowMark?.surface==="table_row")cellNote=col=>col===header.length-1?marker(rowMark,staticRefs):"";
        else if(marks?.size && !/[\\`*~_\[\]<>]/.test(lines[i+1])){
          let pos=offsets[i+1];
          const pieces=lines[i+1].split("|").map(value=>{const at=pos+value.indexOf(value.trim());pos+=value.length+1;return {at,value};});
          if(!pieces[0]?.value.trim())pieces.shift();
          if(pieces.length&&!pieces.at(-1)?.value.trim())pieces.pop();
          if(pieces.length===cells.length)cellNote=col=>pieces[col]?noteAt(pieces[col].at):"";
        }
        body.push(renderTableRow(cells, attributes, tableReport,cellNote));
        i++;
      }
      if(publicationUnit)publicationUnit({kind:"table",header,rows:publicationRows});
      const classes = "markdown-table" + (tableReport ? " report-table" : "") + (stack ? " can-stack" : "");
      html.push(`<div class="${classes}" role="region" aria-label="表格" tabindex="0"><table><thead><tr>${headings.join("")}</tr></thead><tbody>${body.join("")}</tbody></table></div>`);
      continue;
    }
    if (listStack.length) {
      const top = listStack[listStack.length - 1];
      const lineIndent = indentWidth(line.match(/^([ \t]*)/)[1]);
      if (top.liOpen && lineIndent > top.indent) {
        html.push(`<br>${inline(line.trim())}`);
        continue;
      }
      closeListTo(0);
    }
    if (quote.length) flushParagraphAndQuote();
    if(publicationUnit)publicationUnit({kind:"rich_line",row:i,raw:line,offset:0});
    paragraph.push(inline(line)+(marks?.size?noteAt(offsets[i]+line.indexOf(line.trim())):""));
  }
  flush();
  return { html: html.join(""), codes };
}
