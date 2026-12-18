import { deliveryAnswer, isDeliveryStatusOnly, withoutCaveats } from "../../shared/task-delivery.js";

const HAS_BLOCK_MD_RE = /^\s*(?:```|#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s|\|[^|\n]+\|)/;
const OPEN_PARENS = new Set(["(", "（"]);
const CLOSE_PARENS = new Set([")", "）"]);
const OPEN_BRACKETS = new Set(["[", "【", "「", "『"]);
const CLOSE_BRACKETS = new Set(["]", "】", "」", "』"]);

/**
 * Split a single line on top-level Chinese semicolons (`；`), ignoring semicolons
 * nested inside inline code spans, parentheses, brackets, or Chinese quotes.
 */
export function splitTopLevelSemicolons(line) {
  const text = String(line || "");
  if (!text.includes("；")) return text.trim() ? [text.trim()] : [];
  const parts = [];
  let start = 0;
  let codeTicks = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quoteOpen = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "`") {
      let run = 1;
      while (i + run < text.length && text[i + run] === "`") run++;
      if (codeTicks === 0) codeTicks = run;
      else if (codeTicks === run) codeTicks = 0;
      i += run - 1;
      continue;
    }
    if (codeTicks > 0) continue;
    if (OPEN_PARENS.has(ch)) { parenDepth++; continue; }
    if (CLOSE_PARENS.has(ch)) { if (parenDepth > 0) parenDepth--; continue; }
    if (OPEN_BRACKETS.has(ch)) { bracketDepth++; continue; }
    if (CLOSE_BRACKETS.has(ch)) { if (bracketDepth > 0) bracketDepth--; continue; }
    if (ch === "“") { quoteOpen = true; continue; }
    if (ch === "”") { quoteOpen = false; continue; }
    if (ch === "；" && parenDepth === 0 && bracketDepth === 0 && !quoteOpen) {
      const segment = text.slice(start, i).trim();
      if (segment) parts.push(segment);
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Split a line on top-level sentence boundaries right before numbered section markers
 * like `。1) ...` / `。2) ...`, ignoring markers inside inline code, parens, brackets, or quotes.
 */
function splitTopLevelNumberedBoundaries(line) {
  const text = String(line || "");
  if (!/[。！？]\s*\d+[)）]\s/.test(text)) return text.trim() ? [text.trim()] : [];
  const parts = [];
  let start = 0;
  let codeTicks = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quoteOpen = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "`") {
      let run = 1;
      while (i + run < text.length && text[i + run] === "`") run++;
      if (codeTicks === 0) codeTicks = run;
      else if (codeTicks === run) codeTicks = 0;
      i += run - 1;
      continue;
    }
    if (codeTicks > 0) continue;
    if (OPEN_PARENS.has(ch)) { parenDepth++; continue; }
    if (CLOSE_PARENS.has(ch)) { if (parenDepth > 0) parenDepth--; continue; }
    if (OPEN_BRACKETS.has(ch)) { bracketDepth++; continue; }
    if (CLOSE_BRACKETS.has(ch)) { if (bracketDepth > 0) bracketDepth--; continue; }
    if (ch === "“") { quoteOpen = true; continue; }
    if (ch === "”") { quoteOpen = false; continue; }
    if ((ch === "。" || ch === "！" || ch === "？") && parenDepth === 0 && bracketDepth === 0 && !quoteOpen) {
      const ahead = text.slice(i + 1);
      const numMatch = /^\s*(\d+[)）]\s)/.exec(ahead);
      if (numMatch) {
        const segment = text.slice(start, i + 1).trim();
        if (segment) parts.push(segment);
        start = i + 1 + ahead.indexOf(numMatch[1]);
      }
    }
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Format dense unformatted telemetry/evidence strings into scannable Markdown bullets
 * while preserving already structured Markdown (lists, headings, tables, code fences, blockquotes).
 */
export function formatEvidenceMarkdown(raw) {
  const normalized = String(raw || "").replace(/\r\n?/g, "\n").trim();
  if (!normalized) return { markdown: "", count: 0 };

  const rawLines = normalized.split("\n");
  if (rawLines.some((line) => HAS_BLOCK_MD_RE.test(line))) {
    return { markdown: normalized, count: 0 };
  }

  const hasBlankParagraphs = /\n[ \t]*\n/.test(normalized);
  const nonEmptyLines = rawLines.map((line) => line.trim()).filter(Boolean);
  let didSplitSemicolon = false;
  let didSplitNumbered = false;
  const items = [];

  for (const line of nonEmptyLines) {
    const split = splitTopLevelSemicolons(line);
    if (split.length > 1) didSplitSemicolon = true;
    for (const part of split) {
      const subParts = splitTopLevelNumberedBoundaries(part);
      if (subParts.length > 1) didSplitNumbered = true;
      for (const sub of subParts) {
        const cleaned = sub.replace(/^[•·]\s+/, "").trim();
        if (cleaned) items.push(cleaned);
      }
    }
  }

  if ((didSplitSemicolon || didSplitNumbered) && items.length > 1) {
    return {
      markdown: items.map((item) => `- ${item}`).join("\n"),
      count: items.length,
    };
  }
  if (!hasBlankParagraphs && nonEmptyLines.length > 1) {
    const lineItems = nonEmptyLines.map((line) => line.replace(/^[•·]\s+/, "").trim()).filter(Boolean);
    if (lineItems.length > 1) {
      return {
        markdown: lineItems.map((item) => `- ${item}`).join("\n"),
        count: lineItems.length,
      };
    }
  }
  return { markdown: normalized, count: 1 };
}

function findSectionDivider(text, headingRe) {
  const lines = text.split("\n");
  let inFence = false;
  let lastMatch = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^[ \t]*---[ \t]*$/.test(line)) {
      let next = i + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      if (next < lines.length && headingRe.test(lines[next])) {
        lastMatch = { hrLine: i, headingLine: next, heading: lines[next].trim() };
      }
    }
  }

  if (lastMatch) {
    const main = lines.slice(0, lastMatch.hrLine).join("\n").trim();
    const evidence = lines.slice(lastMatch.headingLine + 1).join("\n").trim();
    return { matched: true, hasDivider: true, heading: lastMatch.heading, main, evidence };
  }

  if (lines.length && headingRe.test(lines[0])) {
    return {
      matched: true,
      hasDivider: false,
      heading: lines[0].trim(),
      main: "",
      evidence: lines.slice(1).join("\n").trim(),
    };
  }

  return { matched: false, hasDivider: false, heading: "", main: text.trim(), evidence: "" };
}

const EVIDENCE_HEADING_RE = /^[ \t]*\*\*验证证据\*\*[ \t]*$/;
const CONCLUSION_OR_EVIDENCE_HEADING_RE = /^[ \t]*\*\*(?:结论|验证证据)\*\*[ \t]*$/;

function findEvidenceDivider(text) {
  return findSectionDivider(text, EVIDENCE_HEADING_RE);
}

/**
 * Format dense unformatted evidence paragraphs appended under `**结论**` or `**验证证据**`
 * in execution session transcript messages, while preserving structured Markdown untouched.
 */
export function formatSessionConclusionMarkdown(raw) {
  const text = String(raw ?? "");
  if (!text.trim()) return text;
  const normalized = text.replace(/\r\n?/g, "\n");
  const split = findSectionDivider(normalized, CONCLUSION_OR_EVIDENCE_HEADING_RE);
  if (!split.matched || !split.evidence) return text;
  const formatted = formatEvidenceMarkdown(split.evidence);
  if (!formatted.markdown || formatted.markdown === split.evidence) return text;
  if (split.hasDivider) {
    return split.main
      ? `${split.main}\n\n---\n\n${split.heading}\n\n${formatted.markdown}`
      : `---\n\n${split.heading}\n\n${formatted.markdown}`;
  }
  return `${split.heading}\n\n${formatted.markdown}`;
}

/**
 * Split a task result string (or task object) into prominent `mainContent` and
 * optional structured `evidenceContent` for TaskDetail rendering.
 */
export function parseTaskResultSections(input) {
  const isObj = Boolean(input && typeof input === "object");
  const rawResult = String(isObj ? (input.result ?? "") : (input ?? "")).replace(/\r\n?/g, "\n");
  const trimmedResult = rawResult.trim();

  if (!trimmedResult) {
    return { mainContent: "", evidenceRaw: "", evidenceContent: "", evidenceCount: 0 };
  }

  if (isObj && input.status === "failed") {
    return { mainContent: trimmedResult, evidenceRaw: "", evidenceContent: "", evidenceCount: 0 };
  }

  // Prefer the exact archived fields over searching the author's Markdown.
  // A literal evidence divider (even inside evidence) is valid report content.
  if (isObj) {
    const deliverable = String(input.deliverable || "").replace(/\r\n?/g, "\n").trim();
    const summary = String(input.summary || "").replace(/\r\n?/g, "\n").trim();
    const completion = String(input.completion || "").replace(/\r\n?/g, "\n").trim();
    const main = deliverable || summary;
    if (completion && (trimmedResult === main + "\n\n---\n\n**验证证据**\n\n" + completion ||
        (!deliverable && trimmedResult === completion))) {
      return { mainContent: main === completion ? "" : main, evidenceRaw: completion, ...evidenceFields(completion) };
    }
    if (deliverable && trimmedResult === deliverable) {
      const evidenceRaw = completion === deliverable ? "" : completion;
      return { mainContent: deliverable, evidenceRaw, ...evidenceFields(evidenceRaw) };
    }
  }

  const split = findEvidenceDivider(rawResult);
  if (split.matched)
    return { mainContent: split.main, evidenceRaw: split.evidence, ...evidenceFields(split.evidence) };
  return { mainContent: trimmedResult, evidenceRaw: "", evidenceContent: "", evidenceCount: 0 };
}

/** Project accepted fields without rewriting the archived report or inventing a conclusion. */
export function deliveryView(task, parsed = parseTaskResultSections(task)) {
  if (task?.status === "failed") return { lead: "", partial: false, caveats: [], sections: parsed };
  const { answer, partial, caveats, summary, original } = deliveryAnswer(task);
  const raw = parsed.evidenceRaw || (!task?.result ? String(task?.completion || "").replace(/\r\n?/g, "\n").trim() : "");
  const evidence = withoutCaveats(raw, caveats);
  let main = parsed.mainContent || (!task?.result ? String(task?.deliverable || "").trim() : "");
  if (main === original && !task?.deliverable) main = evidence && isDeliveryStatusOnly(summary) ? "" : summary;
  // With a partial delivery the caveats precede the body. Promote an exact
  // opening paragraph to the lead so readers get the answer before its limits.
  let lead = answer;
  if (partial && answer && (main === answer || main.startsWith(answer + "\n\n")))
    main = main.slice(answer.length + 2);
  else if (main === answer || main.startsWith(answer + "\n")) lead = "";
  // Preserve a historical table or other non-prose summary in the full report.
  if (summary && summary !== answer && !isDeliveryStatusOnly(summary) && summary !== evidence &&
      main !== summary && !main.startsWith(summary + "\n")) main = [main, summary].filter(Boolean).join("\n\n");
  // A one-sentence lookup may have only a single, self-contained evidence
  // field. Show it once as the answer and retain the original for export.
  if (!main && lead && lead === evidence)
    return { lead, partial, caveats, sections: { mainContent: "", evidenceRaw: evidence, evidenceContent: "", evidenceCount: 0 } };
  const sections = evidence === parsed.evidenceRaw && main === parsed.mainContent ? parsed :
    { mainContent: main, evidenceRaw: evidence, ...evidenceFields(evidence) };
  return { lead, partial, caveats, sections };
}

function evidenceFields(raw) {
  const { markdown, count } = formatEvidenceMarkdown(raw);
  return { evidenceContent: markdown, evidenceCount: count };
}

/** Chat and task detail must export the same full text, including restrictions on partial deliveries. */
export function taskExportMarkdown(task, view = deliveryView(task)) {
  if (!task?.result && !task?.completion && !task?.deliverable) return "";
  if (task.status === "failed") return String(task.result || task.completion || "").trim();
  const { mainContent, evidenceRaw } = view.sections;
  const parts = [view.lead];
  if (view.partial) {
    parts.push(["**部分交付**", ...view.caveats.map(item => "- " + item)].join("\n"));
  }
  if (mainContent && mainContent !== view.lead) parts.push(mainContent);
  if (evidenceRaw && evidenceRaw !== mainContent && evidenceRaw !== view.lead) {
    parts.push(parts.some(Boolean) ? "---\n\n**验证证据**\n\n" + evidenceRaw : evidenceRaw);
  }
  return parts.filter(Boolean).join("\n\n");
}
