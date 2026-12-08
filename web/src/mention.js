// @mention, #task and /command helpers for chat composers (pure; tested in tests/mention.test.ts).

/** Default slash commands available in MentionTextarea unless overridden or disabled. */
export const DEFAULT_SLASH_COMMANDS = Object.freeze([
  Object.freeze({
    id: "new",
    name: "new",
    command: "/new",
    label: "/new",
    description: "用新任务执行（保留当前对话上下文）",
    insert: "/new ",
  }),
]);

/** True when a keyboard event belongs to an active IME composition or its post-compositionend guard window. */
export function isImeEvent(event, compositionGuardUntil = 0, now = Date.now()) {
  if (!event) return false;
  return Boolean(event.isComposing || event.keyCode === 229 || (compositionGuardUntil > 0 && now < compositionGuardUntil));
}

/** True when Ctrl, Meta (Cmd) or Alt is held down. */
export function hasActionModifier(event) {
  return Boolean(event && (event.ctrlKey || event.metaKey || event.altKey));
}

/** The "@query" being typed right before the caret, or null. "@" right after a letter or digit (an email) does not count. */
export function mentionQuery(text, caret) {
  const before = String(text).slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at < 0) return null;
  if (at > 0 && /[\p{L}\p{N}_]/u.test(before[at - 1])) return null;
  const query = before.slice(at + 1);
  if (/[\n@]/.test(query) || [...query].length > 40) return null;
  return { start: at, query };
}

const key = (value) => String(value || "").normalize("NFKC").toLowerCase().trim();

/** Members matching the query: name prefix matches first, then substring matches, in list order. */
export function filterMembers(members, query, limit = 8) {
  const q = key(query);
  const rank = (m) => {
    const name = key(m.name);
    return !q ? 1 : name.startsWith(q) ? 0 : name.includes(q) ? 1 : -1;
  };
  return (members || [])
    .map((m, index) => ({ m, r: rank(m), index }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || a.index - b.index)
    .slice(0, limit)
    .map((x) => x.m);
}

/** Replace "@query" (from start to caret) with "@名称 "; returns the new text and caret. */
export function insertMention(text, start, caret, name) {
  const value = String(text), insert = "@" + name + " ";
  const after = value.slice(caret).replace(/^ /, "");
  return { text: value.slice(0, start) + insert + after, caret: start + insert.length };
}

/** The leading "/query" slash command being typed before the caret, or null. Only triggers at the start of input. */
export function slashCommandQuery(text, caret) {
  const before = String(text).slice(0, caret);
  const match = /^(\s*)\/([^\s\n/]{0,40})$/.exec(before);
  if (!match) return null;
  return { start: match[1].length, query: match[2] };
}

/** Slash commands matching the query: command/name prefix matches first, then substring on label/description/aliases. */
export function filterCommands(commands, query, limit = 8) {
  const raw = key(query).replace(/^\/+/, "");
  const rank = (cmd) => {
    const command = key(cmd.command || cmd.name).replace(/^\/+/, "");
    const name = key(cmd.name);
    const label = key(cmd.label);
    const desc = key(cmd.description || cmd.hint);
    const aliases = Array.isArray(cmd.aliases) ? cmd.aliases.map((a) => key(a).replace(/^\/+/, "")) : [];
    if (!raw) return 1;
    if (command === raw || name === raw || aliases.includes(raw)) return 0;
    if (command.startsWith(raw) || name.startsWith(raw) || aliases.some((a) => a.startsWith(raw))) return 1;
    if (command.includes(raw) || name.includes(raw) || label.includes(raw) || desc.includes(raw) || aliases.some((a) => a.includes(raw))) return 2;
    return -1;
  };
  return (commands || [])
    .map((cmd, index) => ({ cmd, r: rank(cmd), index }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || a.index - b.index)
    .slice(0, limit)
    .map((x) => x.cmd);
}

/** Replace "/query" (from start to caret) with the selected command's insert text; returns the new text and caret. */
export function insertCommand(text, start, caret, command) {
  const value = String(text);
  const rawInsert = typeof command === "string"
    ? (command.startsWith("/") ? command : "/" + command) + " "
    : (command?.insert ?? ((String(command?.command || command?.name || "").startsWith("/") ? command.command || command.name : "/" + (command?.command || command?.name || "")) + " "));
  const after = rawInsert.endsWith(" ") ? value.slice(caret).replace(/^ /, "") : value.slice(caret);
  return { text: value.slice(0, start) + rawInsert + after, caret: start + rawInsert.length };
}

/** Next highlighted index when moving through `count` items (wraps); -1 when there are none. */
export function moveActive(count, current, step) {
  return count ? (((current + step) % count) + count) % count : -1;
}

/** Clamp a popup menu's horizontal `left` offset inside its container so it never overflows the right edge. */
export function clampMenuLeft(left, containerWidth, menuWidth, padding = 0) {
  const l = Number.isFinite(left) ? left : 0;
  const cw = Number.isFinite(containerWidth) ? containerWidth : 0;
  const mw = Number.isFinite(menuWidth) ? menuWidth : 0;
  const maxLeft = cw > 0 ? Math.max(0, cw - mw - padding) : Math.max(0, l);
  return Math.max(0, Math.min(l, maxLeft));
}

/** The "#query" being typed right before the caret, or null. "#" right after ASCII word/URL chars does not count. */
export function taskHashQuery(text, caret) {
  const before = String(text).slice(0, caret);
  const hash = before.lastIndexOf("#");
  if (hash < 0) return null;
  if (hash > 0 && /[A-Za-z0-9_/:&.=+-]/.test(before[hash - 1])) return null;
  const query = before.slice(hash + 1);
  if (/[\n#]/.test(query) || [...query].length > 40) return null;
  return { start: hash, query };
}

const ENDED_SET = new Set(["done", "failed", "cancelled", "stopped", "sealed"]);

/** Tasks matching the #query: exact id/#seq first, then prefix/substring on title, text, key, id, branchLabel, employeeName. */
export function filterTasks(tasks, query, limit = 8) {
  const raw = key(query), seqQuery = raw.replace(/^#/, "");
  const rank = (t) => {
    const id = key(t.id);
    const explicit = key(t.title);
    const title = key(t.text);
    const dedupe = key(t.key || t.dedupeKey);
    const label = key(t.branchLabel);
    const emp = key(t.employeeName);
    const seq = t.chainSeq != null ? String(t.chainSeq) : "";
    if (!raw) return ENDED_SET.has(t.status) ? 2 : 1;
    if (id === raw || (seq && seq === seqQuery)) return 0;
    if (id.startsWith(raw) || explicit.startsWith(raw) || title.startsWith(raw) || dedupe.startsWith(raw) || label.startsWith(raw)) return 1;
    if (explicit.includes(raw) || title.includes(raw) || dedupe.includes(raw) || id.includes(raw) || label.includes(raw) || emp.includes(raw) || key(t.status).includes(raw)) return 2;
    return -1;
  };
  return (tasks || [])
    .map((t, index) => ({ t, r: rank(t), index }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || ((b.t.finishedAt || b.t.createdAt || 0) - (a.t.finishedAt || a.t.createdAt || 0)) || a.index - b.index)
    .slice(0, limit)
    .map((x) => x.t);
}

/** Remove "[start, caret)" (e.g. a picked #query) from text and return the adjusted text and caret. */
export function removeRange(text, start, caret) {
  const value = String(text);
  const before = value.slice(0, start);
  const after = value.slice(caret);
  const trimmedAfter = before.endsWith(" ") && after.startsWith(" ") ? after.slice(1) : after;
  return { text: before + trimmedAfter, caret: start };
}

const MIRROR_PROPS = [
  "boxSizing", "width", "fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing",
  "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
  "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
  "tabSize", "wordBreak", "overflowWrap",
];

let sharedMirror = null;
function getMirror(doc) {
  if (sharedMirror && sharedMirror.doc === doc && sharedMirror.el.isConnected) return sharedMirror;
  const el = doc.createElement("div");
  Object.assign(el.style, {
    position: "fixed",
    visibility: "hidden",
    pointerEvents: "none",
    whiteSpace: "pre-wrap",
    top: "-9999px",
    left: "-9999px",
    overflow: "hidden",
    height: "auto",
    contain: "layout style",
  });
  el.setAttribute("aria-hidden", "true");
  const textNode = doc.createTextNode("");
  const marker = doc.createElement("span");
  marker.textContent = "\u200b";
  el.appendChild(textNode);
  el.appendChild(marker);
  doc.body.appendChild(el);
  sharedMirror = { doc, el, textNode, marker };
  return sharedMirror;
}

/** Caret position inside a textarea, in pixels relative to the textarea's top-left (reusable offscreen mirror-div). */
export function caretOffset(textarea, position) {
  const doc = textarea?.ownerDocument || document;
  const style = getComputedStyle(textarea);
  const mirror = getMirror(doc);
  for (const prop of MIRROR_PROPS) mirror.el.style[prop] = style[prop];
  mirror.textNode.nodeValue = String(textarea.value || "").slice(0, position);
  const top = mirror.marker.offsetTop - textarea.scrollTop;
  const left = mirror.marker.offsetLeft - textarea.scrollLeft;
  const line = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.4;
  return { top: top + line, left };
}

/**
 * Plain text split into text and "@名称" pieces for the known people ({ id, name, link? }), longest name first;
 * "@" right after a letter or digit (an email) does not count. Used for the user's own (non-Markdown) messages.
 */
export function mentionSegments(text, people) {
  const value = String(text || ""), named = (people || []).filter((p) => p?.id && String(p.name || "").trim());
  if (!named.length || !value.includes("@")) return [{ text: value }];
  const byName = new Map(named.map((p) => [String(p.name).trim(), p]));
  const names = [...byName.keys()].sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`(^|[^\\p{L}\\p{N}_])@(${names.join("|")})`, "gu");
  const out = [];
  let last = 0;
  for (const match of value.matchAll(pattern)) {
    const start = match.index + match[1].length, person = byName.get(match[2]);
    if (start > last) out.push({ text: value.slice(last, start) });
    out.push({ text: "@" + match[2], id: String(person.id), link: person.link !== false });
    last = start + 1 + match[2].length;
  }
  if (last < value.length) out.push({ text: value.slice(last) });
  return out;
}

/** Ensure a group message targeting a specific member begins with "@name " (preserving /new and avoiding duplicate @mentions). */
export function commandTextForBot(text, botName, hasAttachments = false) {
  const value = String(text || "");
  if (!botName) return value;
  const escaped = String(botName).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`(?:^|\\s)@${escaped}(?=$|[\\s,，。：:!?！？])`, "i").test(value)) return value;
  if (/^\/new$/i.test(value) && !hasAttachments) return value;
  const newPrefix = /^\/new\s+([\s\S]*)$/i.exec(value);
  if (newPrefix) return `/new @${botName} ${newPrefix[1].trim()}`.trim();
  return value ? `@${botName} ${value}` : `@${botName}`;
}
