import { parseTree, ParseErrorCode, type Node, type ParseError } from "jsonc-parser";

/** Error probing is bounded, even when a relay echoes a long encrypted item. */
export const RESPONSES_ERROR_PREFIX = 16 * 1024;
const nestedErrors = ["error", "innererror", "inner_error", "innerError", "cause"];
const genericCodes = new Set(["400", "invalid_request_error", "invalid_request", "bad_request", "BadRequest", "BadRequestError"]);
// Bit flags: encrypted=1, different=2, conflicting/ambiguous=3.
// A generic transport wrapper alone contributes no positive evidence.
type Signal = number;

/** SDK/LiteLLM messages can contain a Python repr of the upstream JSON.
 * Convert only quoted tokens and primitive Python literals, never evaluate code.
 * Incomplete final tokens remain incomplete so a leading complete code can be read. */
function normalizeErrorLiteral(raw: string): string {
  let out = "", i = 0;
  while (i < raw.length) {
    const c = raw[i++];
    if (c === '"' || c === "'") {
      let value = "", closed = false;
      while (i < raw.length) {
        const v = raw[i++];
        if (v === c) { closed = true; break; }
        if (v === "\\" && i < raw.length) {
          const next = raw[i++];
          if (next === c || next === '"' || next === "'" || next === "\\") value += next;
          else if (next === "n") value += "\n";
          else if (next === "r") value += "\r";
          else if (next === "t") value += "\t";
          else value += "\\" + next;
        } else value += v;
      }
      const quoted = JSON.stringify(value);
      out += closed ? quoted : quoted.slice(0, -1);
    } else if (/[A-Za-z]/.test(c)) {
      const start = i - 1;
      while (i < raw.length && /[A-Za-z_]/.test(raw[i])) i++;
      const word = raw.slice(start, i);
      out += word === "None" ? "null" : word === "True" ? "true" : word === "False" ? "false" : word;
    } else out += c;
  }
  return out;
}

function messageSignal(value: string, depth: number): Signal {
  if (depth > 6) return 0;
  // An ordinary message may quote JSON supplied by the user. Only unwrap
  // known SDK exceptions with their own leading error literal.
  if (/^\s*(?:litellm\.[A-Za-z]+Error\b|(?:openai\.)?BadRequestError\b|Azure(?:OpenAI)?Exception\b|Error code:\s*400\s*-)/i.test(value)) {
    const start = value.indexOf("{");
    if (start !== -1 && start <= 512) {
      const body = value.slice(start);
      return structured(body, depth + 1) || structured(normalizeErrorLiteral(body), depth + 1);
    }
  }
  return 0;
}
function structured(text: string, depth: number, transport = false): Signal {
  if (depth > 6) return 0;
  const errors: ParseError[] = [];
  const root = parseTree(text, errors);
  if (root?.type !== "object") return 0;
  const firstError = errors.reduce((offset, error) => Math.min(offset, error.offset), text.length);
  const complete = (node: Node | undefined) => !!node && node.offset + node.length <= firstError;
  const visit = (node: Node, level: number, transportOnly = false): Signal => {
    if (level > 7 || node.offset >= firstError) return 0;
    if (node.type === "string" && complete(node))
      return transportOnly ? structured(String(node.value).trimStart(), depth + 1, true) : messageSignal(node.value, depth + 1);
    if (node.type !== "object") return 0;
    const fields = new Map<string, Node>();
    for (const prop of node.children || []) {
      const [key, value] = prop.children || [];
      if (!complete(key)) continue;
      if (fields.has(key.value)) return 3; // No ambiguous duplicate error keys.
      if (value) fields.set(key.value, value);
    }
    // A transport response/body must contain an actual error envelope.
    // Its arbitrary payload, including data/details, is never evidence.
    if (transportOnly) {
      const error = fields.get("error");
      return error ? visit(error, level + 1) : 0;
    }
    let found = 0;
    const code = fields.get("code");
    if (code && complete(code) && code.value != null) {
      if (code.value === "invalid_encrypted_content") found = 1;
      else if (!genericCodes.has(String(code.value))) return 2; // A different concrete code wins over quoted content.
    }
    for (const key of nestedErrors) {
      const value = fields.get(key);
      if (value) found |= visit(value, level + 1);
    }
    for (const key of ["response", "body"]) {
      const value = fields.get(key);
      if (value) found |= visit(value, level + 1, true);
    }
    const message = fields.get("message");
    if (message?.type === "string" &&
        (complete(message) || message.offset === firstError && errors.some(error =>
          error.error === ParseErrorCode.UnexpectedEndOfString && error.offset === message.offset &&
          error.offset + error.length >= text.length))) {
      // A cut outer string may already contain a complete inner code, but
      // only in a known SDK exception envelope; never substring-match.
      found |= messageSignal(String(message.value || ""), depth + 1);
    }
    return found;
  };
  return visit(root, 0, transport);
}

/** Only the specific upstream error code in a structured or known nested SDK
 * envelope triggers new recovery. Ordinary 4xx continuation fallback is separate. */
export function invalidResponsesEncryptedContent(bytes: Buffer): boolean {
  const text = bytes.toString("utf8").trimStart();
  try { return (text.startsWith("{") ? structured(text, 0) : messageSignal(text, 0)) === 1; }
  catch { return false; }
}
