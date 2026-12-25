// 400 and 120 characters are guidance, not delivery gates. Much higher
// limits protect storage/rendering without making models count ordinary answers.
export const DELIVERY_SUMMARY_MAX = 8000;
export const DELIVERY_NEXT_ACTION_MAX = 1000;
export const validDeliverySummary = value => typeof value === "string" && !!value.trim() && [...value].length <= DELIVERY_SUMMARY_MAX;

/** Only standalone receipts. "已核实 A …" or "未完成 …" can carry real information. */
export function isDeliveryStatusOnly(text) {
  const value = text.trim();
  if (/^(?:完整交付物)?(?:详见|见|请查看)任务详情[。！!.]*$/.test(value)) return true;
  return /^(?:(?:任务|报告|方案|清单)?(?:已|已经)?(?:全部)?(?:完成|交付|处理完毕|搞定)|(?:已|已经)(?:核实|修正|验证|核对)|done|completed)(?:[，,。！!\s]+(?:详见|见|请查看)任务详情)?[。！!.]*$/i.test(value);
}

const clean = value => typeof value === "string" ? value.replace(/\r\n?/g, "\n").trim() : "";

/** Older accepted tasks may have caveats or a waiver but no quality field. */
export function isPartialDelivery(task) {
  return task?.deliveryQuality === "partial" || (task?.status === "done" &&
    (task.hadApprovedPartial === true || (Array.isArray(task.caveats) && task.caveats.some(item => clean(item)))));
}

// Only unwrap the exact suffix generated from this task's structured caveats.
// A similar heading in a report or a pasted example is ordinary Markdown.
export function withoutCaveats(raw, caveats) {
  if (!raw || !caveats.length) return raw;
  const block = "[注意事项 / 未验证项]\n" + caveats.map((text, i) => `${i + 1}. ${text}`).join("\n");
  const at = raw.lastIndexOf(block);
  if (at < 0 || (at && raw[at - 1] !== "\n")) return raw;
  const after = raw.slice(at + block.length);
  return !after || /^\n\[宿主 Git 审计\] [^\n]+$/.test(after) ? (raw.slice(0, at) + after).trim() : raw;
}

// Old workers sometimes wrapped a standalone receipt in a heading or bold
// markup. Normalize only the summary field. Never search a report for commands
// or try to extract a conclusion from one of its headings.
function normalizeSummary(original) {
  const unhead = text => text.replace(/^#{1,6}[ \t]+(?=\S)/, "");
  const text = unhead(original);
  const first = text.split("\n", 1)[0].trim();
  const label = first.replace(/^\*\*(.+)\*\*$/, "$1");
  if (isDeliveryStatusOnly(label)) return unhead(text.slice(first.length).trim()) || label;
  return text.replace(/^(?:已交付|已核实|已修正|已完成)[。！!]\s*(?=\S)/, "");
}

// Keep a whole accepted answer. A Markdown table need not have outer pipes.
function shortAnswer(text, maxChars = 400) {
  if (!text || text.length > maxChars * 2 || [...text].length > maxChars || isDeliveryStatusOnly(text)) return "";
  if (/^(?:#{1,6}\s|!\[)/.test(text) || /^[ \t]*(?:```|~~~|>|\|)/m.test(text)) return "";
  if (/^[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?$/m.test(text)) return "";
  return text;
}

/** Shared by the receipt, task report and final task-session message. */
export function deliveryAnswer(task) {
  const caveats = [...new Set((Array.isArray(task?.caveats) ? task.caveats : []).map(clean).filter(Boolean))];
  const partial = isPartialDelivery(task) || caveats.length > 0;
  const original = clean(task?.summary);
  const summary = normalizeSummary(original);
  const body = clean(task?.deliverable);
  const evidence = withoutCaveats(clean(task?.completion), caveats);
  const answer = shortAnswer(summary, DELIVERY_SUMMARY_MAX) || shortAnswer(body) || shortAnswer(evidence) ||
    (!body && !evidence && (!summary || isDeliveryStatusOnly(summary)) ? shortAnswer(clean(task?.result)) : "");
  return { answer, partial, caveats, summary, original };
}

/** Use a bounded, explicitly labelled excerpt when no complete short answer
 * exists. Never turn a fragment into a verdict or put embedded media, raw HTML
 * or an incomplete table on the chat timeline. Full Markdown stays on demand. */
export function reportExcerpt(raw) {
  const text = clean(raw);
  if (!text || isDeliveryStatusOnly(text)) return "";
  const lines = text.slice(0, 1200).split("\n");
  const heading = /^#{1,6}\s+(.+)$/;
  const title = lines[0].match(heading)?.[1];
  const fallback = title && title.length <= 150 && !/[<>]|!\[|data:/i.test(title) ? "**正文标题**\n\n> " + title : "";
  const start = lines.findIndex(line => line.trim() && !heading.test(line));
  if (start < 0) return fallback;
  const first = lines[start], rule = lines[start + 1] || "";
  const image = /^!\[([^<>[\]\n]{1,120})\]\(/.exec(first);
  if (image && !/data:|https?:/i.test(image[1])) return "**附图**\n\n> " + image[1];
  if (first.includes("|") && rule.includes("|") && /^[ |:-]+$/.test(rule)) {
    const rows = [first, rule];
    for (const line of lines.slice(start + 2, start + 4)) {
      if (!line.includes("|") || /!\[|<|data:/i.test(line) || rows.join("\n").length + line.length > 320) break;
      rows.push(line);
    }
    return rows.length > 2 && !/<|!\[|data:/i.test(first) ? "**表格节选**\n\n" + rows.join("\n") : fallback;
  }
  if (/^\s*(?:```|~~~)/.test(first)) {
    const snippet = [];
    for (const line of lines.slice(start + 1, start + 7)) {
      if (/```|~~~|data:|<|!\[/i.test(line) || snippet.join("\n").length + line.length > 280) break;
      snippet.push(line);
    }
    return snippet.join("").trim() ? "**代码节选**\n\n```\n" + snippet.join("\n") + "\n```" : fallback;
  }
  const paragraph = lines.slice(start).join("\n").split(/\n\s*\n/)[0].trim();
  if (/^\s*(?:```|~~~|>|\|)|!\[|<|data:/im.test(paragraph) || first.includes("|")) return fallback;
  // An unbroken first sentence is explicitly a fragment. Never cut through
  // a Markdown link, a URL or an inline code span.
  let excerpt = paragraph;
  if (paragraph.length > 300) {
    const prefix = [...paragraph.slice(0, 600)].slice(0, 280).join("").split(/\[|`|https?:\/\//i)[0];
    const stop = Math.max(prefix.lastIndexOf("。"), prefix.lastIndexOf(". "), prefix.lastIndexOf("！"), prefix.lastIndexOf("？"));
    if (!prefix.trim()) return fallback;
    excerpt = stop >= 0 ? prefix.slice(0, stop + 1) : prefix.trimEnd() + "…";
  }
  return "**正文节选**\n\n" + excerpt.split("\n").map(line => "> " + line).join("\n");
}
