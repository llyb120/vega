import type { Message } from "./store";

// Recognize control tokens, never interpret them as executable calls. Providers
// can split a single proposal between prose and native arguments, leaving only
// a broken closing parameter tag in an otherwise valid JSON string.
const control = /<\/?[｜|]DSML[｜|]\s*(?:(?:(?:function_|tool_)?calls|invoke|parameter)(?=[\s_/>]|$)|$)/i;

// Only a native argument field has an independent tool name and call ID.
// Strip an external terminator, never anything inside the JSON value. The
// caller still has to parse the entire prefix and validate the tool schema.
const closingTags = /^(?:<\/[｜|]DSML[｜|]\s*(?:(?:function_|tool_)?calls|invoke|parameter)\s*>\s*)+$/i;
export function normalizeDsmlArguments(raw: string): string {
  if (typeof raw !== "string" || !raw.trimEnd().endsWith(">")) return raw;
  const end = raw.lastIndexOf("}") + 1;
  if (!end || !raw.trimStart().startsWith("{") || !closingTags.test(raw.slice(end).trimStart())) return raw;
  const prefix = raw.slice(0, end);
  try {
    JSON.parse(prefix);
    return prefix;
  } catch {
    return raw;
  }
}

export function hasDsmlLeak(text?: string): boolean {
  if (typeof text !== "string" || !control.test(text)) return false;
  // Only paired code delimiters protect examples. A stray backtick in a
  // truncated report must not hide the remainder of the tool protocol.
  let start = 0, delimiter = "";
  for (const match of text.matchAll(/`+|~{3,}/g)) {
    if (!delimiter) {
      if (control.test(text.slice(start, match.index))) return true;
      delimiter = match[0];
      start = match.index;
    } else if (match[0] === delimiter) {
      delimiter = "";
      start = match.index + match[0].length;
    }
  }
  return control.test(text.slice(start));
}

export function hasDsmlArguments(args: Record<string, unknown>): boolean {
  const stack: unknown[] = [args];
  while (stack.length) {
    const value = stack.pop();
    if (typeof value === "string") {
      if (hasDsmlLeak(value)) return true;
    } else if (value && typeof value === "object") {
      for (const item of Object.values(value)) stack.push(item);
    }
  }
  return false;
}

// Wire projection only. Tool returns can echo older malformed proposals. Keep
// call IDs, canonical history and replay checks intact across providers.
const omit = "[工具协议残片已隔离]";
function mask(value: string) {
  return hasDsmlLeak(value) ? value.replace(/<\/?[｜|]DSML[｜|]/gi, omit) : value;
}
export function projectDsmlHistory(row: Message): Message {
  if (row.role === "tool") {
    const text = row.text && mask(row.text);
    return text === row.text ? row : { ...row, text };
  }
  if (row.role !== "assistant") return row;
  const text = hasDsmlLeak(row.text) ? omit : row.text;
  const thinking = row.thinking && hasDsmlLeak(row.thinking) ? "" : row.thinking;
  let changed = false;
  const calls = row.calls?.map(call => {
    const name = hasDsmlLeak(call.name) ? "invalid_tool" : call.name;
    if (name !== call.name) changed = true;
    if (!hasDsmlArguments(call.arguments)) return name === call.name ? call : { ...call, name };
    changed = true;
    const args = JSON.stringify(call.arguments, (_, v) => typeof v === "string" && hasDsmlLeak(v) ? omit : v);
    return { ...call, name, arguments: JSON.parse(args) };
  });
  return changed || text !== row.text || thinking !== row.thinking ? { ...row, text, thinking, calls } : row;
}
