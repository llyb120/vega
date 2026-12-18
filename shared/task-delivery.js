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
function shortAnswer(text) {
  if (!text || text.length > 800 || [...text].length > 400 || isDeliveryStatusOnly(text)) return "";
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
  const answer = shortAnswer(summary) || shortAnswer(body) || shortAnswer(evidence) ||
    (!body && !evidence && (!summary || isDeliveryStatusOnly(summary)) ? shortAnswer(clean(task?.result)) : "");
  return { answer, partial, caveats, summary, original };
}
