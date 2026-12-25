/** Human-readable projection at a model boundary, never the wire format for tools,
 * a storage codec, or a source of execution authority. No length caps here: the
 * caller owns redaction, evidence selection and the original data budget. */
type Packet = Record<string, unknown>;
export function usesModelText(session: unknown, messageSeq?: number): boolean {
  const s = session as { asyncCoordinator?: boolean; modelTextV1?: boolean; modelTextFromSeq?: number } | null;
  return s?.asyncCoordinator === true && s.modelTextV1 === true &&
    (messageSeq === undefined || messageSeq >= (s.modelTextFromSeq ?? 1));
}

const record = (v: unknown): v is Packet => v !== null && typeof v === "object" && !Array.isArray(v);
// Actual newlines are only inserted by the renderer. Blocks use an indent on
// *every* line including blank and trailing lines. Even embedded END/REF,
// bidi controls, bare CR and tab cannot construct a new record or table cell.
export function escapedModelText(s: string): string {
  return s.replace(/[\\\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ch =>
    ch === "\\" ? "\\\\" : ch === "\r" ? "\\r" : ch === "\n" ? "\\n" : ch === "\t" ? "\\t" :
      "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
}
function label(s: string) {
  // Keys usually come from typed host records; occasionally a key is a
  // user-controlled name. It too must stay a single unambiguous field.
  return /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(s) ? s : JSON.stringify(escapedModelText(s));
}
function atom(v: unknown): string {
  if (typeof v === "string") {
    const text = escapedModelText(v);
    // Preserve the distinction between scalar strings and host metadata.
    if (!text || /^(?:true|false|null|\||\[\]|\{\}|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/i.test(text) || /^['"]/.test(text))
      return "'" + text;
    return text;
  }
  return String(v);
}
const entries = (v: Packet) => Object.keys(v).filter(k => v[k] !== undefined);
const scalar = (v: unknown) => v === null || typeof v === "string" || typeof v === "boolean" || typeof v === "number";

/** Stable field order follows the typed packet's declaration/insertion order,
 * not locale or process state. Table headers take first occurrence order.
 * null, empty string/list/record and missing optional table cells stay distinct. */
export function renderModelText(data: unknown): string {
  const lines: string[] = [];
  const field = (key: string, value: unknown, pad: string) => {
    const name = pad + key;
    if (typeof value === "string" && value.includes("\n")) {
      lines.push(name + " |");
      for (const line of value.split("\n")) lines.push(pad + " " + escapedModelText(line));
    } else if (scalar(value) || value === undefined) {
      lines.push(name + " " + atom(value === undefined ? null : value));
    } else if (Array.isArray(value) && !value.length) lines.push(name + " []");
    else if (record(value) && !entries(value).length) lines.push(name + " {}");
    else { lines.push(name); walk(value, pad + " "); }
  };
  function walk(value: unknown, pad: string) {
    if (Array.isArray(value)) {
      if (!value.length) { lines.push(pad + "[]"); return; }
      // Most audit receipts / reference lists repeat the same scalar fields.
      // Tab separates columns; literal tabs/newlines in data are escaped.
      if (value.length > 1 && value.every(record)) {
        const rows = value as Packet[];
        const keys = [...new Set(rows.flatMap(entries))];
        if (keys.length > 0 && keys.length <= 24 &&
          rows.every(row => entries(row).length * 2 >= keys.length && entries(row).every(k => scalar(row[k])))) {
          lines.push(pad + "# " + keys.map(label).join("\t"));
          for (const row of rows) lines.push(pad + "| " + keys.map(k => Object.hasOwn(row,k) && row[k] !== undefined ? atom(row[k]) : "").join("\t"));
          return;
        }
      }
      for (const item of value) field("-", item, pad);
    } else if (record(value)) {
      const keys = entries(value);
      if (!keys.length) { lines.push(pad + "{}"); return; }
      for (const k of keys) field(label(k) + ":", value[k], pad);
    } else field("value:", value, pad);
  }
  walk(data, "");
  return lines.join("\n");
}
