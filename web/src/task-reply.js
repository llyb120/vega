import { splitStreamingMarkdown } from "./markdown.js";

const attentionHeading = /^\*\*需要(?:你)?处理\*\*\r?\n\r?\n/;
const decision = /^(?:#{1,6}\s+)?(?:\*\*)?(?:[一二三四五六七八九十\d]+[、.．]\s*)?(?:请(?:你)?(?:确认|选择|决定|提供|补充)|需要你(?:确认|选择|决定|处理)|待确认|是否|要不要)/;
const minReplyLength = 140;
const nextStep = /^\*\*(?:下一步\*\*：|有 \d+ 项待你确认)/;

// A short list or a couple of separate answers belong with the opening
// sentence. Keep whole blocks together, never part of a list or a table.
function overviewEnd(blocks) {
  let end = 1, length = blocks[0].length;
  while (end < blocks.length && end <= 3) {
    const block = blocks[end];
    length += block.length + 2;
    if (length > 180) break;
    const lines = block.split("\n");
    if (lines.length <= 4 && lines.every(line => /^(?:[-+*]|\d+[.)])\s+\S/.test(line))) return end + 1;
    if (lines.length !== 1 || block.length > 80 || !/^(?:\*\*)?\p{L}.*[。！？.!?](?:\*\*)?$/u.test(block)) break;
    end++;
  }
  return end;
}

// Some older summaries arrived as one dense paragraph. Only reflow short
// prose for display, with complete emphasis and inline code on each side.
// Leave quoted text, links, blocks and the original message untouched.
export function formatTaskLead(text) {
  const first = text.split("\n", 1)[0];
  if (first.length < 48 || first.length > 300 || !/^(?:\*\*)?\p{L}/u.test(first)) return text;
  // Older notices often put a second result immediately after a bold
  // sentence, sometimes with a field name in inline code.
  const opening = /^\*\*(?:[^*`]|`[^`]+`)+[。！？]\*\*(?= *\p{L})/u.exec(first);
  if (opening) return opening[0] + "\n\n" + text.slice(opening[0].length).trimStart();
  let parts = first.split(/(?<=[。？！])(?=(?:\*\*)?\p{L})/u);
  if (parts.length === 1) parts = first.split(/(?<=；)(?=(?:\*\*)?\p{L})/u);
  if (parts.length < 2 || parts.length > 5) return text;
  for (const part of parts) {
    const plain = part.replace(/\*\*[^*`]+\*\*|`[^`]+`|（[^（）]*）|\([^()]*\)/g, "");
    if (/[`*_~<>{}（）()\[\]|\\“”「」‘’"@]|:\/\//.test(plain)) return text;
  }
  return parts.join("\n\n") + text.slice(first.length);
}

// Keep the author's complete paragraphs. Never mine a log, code sample or a
// different revision for a "better" answer. Only the chat presentation folds.
export function taskReplyParts(text, {
  terminal = false, partial = false, waiting = false, resolved = false, hasChoices = false, decisionTables = false, preserveComparison = false,
}) {
  const heading = waiting && text.match(attentionHeading)?.[0];
  // A bound assist card already signals the pending decision.
  const hideHeading = heading && (resolved || hasChoices);
  const body = hideHeading ? text.slice(heading.length) : text;
  const open = { lead: body, details: "", tail: "" };
  if (preserveComparison || (!terminal && !waiting) || (body.length <= minReplyLength && !body.includes("**下一步**："))) return open;

  // A bound choice can arrive as a single paragraph with the explanation
  // immediately after the question. Split only a plain, complete question.
  if (hasChoices && !resolved && !body.includes("\n")) {
    const question = /^([\p{L}\p{N} ，、。：“”‘’（）()\-]{1,100}？)([\s\S]+)$/u.exec(body);
    if (question && question[2].trim() && !/[？?]/.test(question[2]))
      return { lead: question[1], details: question[2].trim(), tail: "" };
  }

  const prefix = heading && !hideHeading ? heading : "";
  const { settled, tail } = splitStreamingMarkdown(body.slice(prefix.length), decisionTables);
  const blocks = [...settled, tail].filter(block => block.trim());
  const first = blocks[0];
  if (!first) return open;

  // The host appends nextAction, caveats and numbered questions after the
  // answer. For older help messages retain the entire question and its options.
  const at = resolved ? -1 : blocks.findIndex((block, i) => i > 0 && (terminal
    ? nextStep.test(block)
    : decision.test(block) || /^[^\n]{1,240}[?？](?:\*\*)?$/.test(block)));
  // An unstructured live request may put choices or conditions anywhere.
  // Leave it intact unless its question or bound controls stay visible.
  if (waiting && !resolved && !hasChoices && at < 0) return open;
  // Numbered questions can follow the limitations of a partial result.
  // Only the canonical next action precedes those limitations.
  if (partial && !blocks[at]?.startsWith("**下一步**：")) return open;

  const before = at < 0 ? blocks : blocks.slice(0, at);
  const lead = prefix + before.join("\n\n");
  const rest = at < 0 ? "" : blocks.slice(at).join("\n\n");
  const end = resolved ? 1 : overviewEnd(before);
  const details = before.slice(end).join("\n\n");
  // Standalone titles (including quotation labels) are not conclusions.
  if (details && lead.length > minReplyLength && first.length <= 180 &&
      !/^(?:#|[>|]|\s*```|!\[)|^(?:\*\*)?[^\n]{1,40}[:：](?:\*\*)?$|^\*\*[^*。！？!?]{1,32}\*\*$/.test(first)) {
    return { lead: prefix + before.slice(0, end).join("\n\n"), details, tail: rest };
  }
  return terminal && at > 0 ? { lead, details: "", tail: rest } : open;
}
