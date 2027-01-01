import type { Message } from "./store";
import { units } from "./history";

export type Arm = "A" | "B" | "C";
export function liveArm(value = process.env.VEGA_ACP_EXPERIMENT): Arm {
  return value === "B" || value === "C" ? value : "A";
}

// Measure the wire text, and never split a UTF-8 code point.
function edge(text: string, size: number, tail = false) {
  const bytes = Buffer.from(text);
  let i = tail ? Math.max(0, bytes.length - size) : Math.min(size, bytes.length);
  while ((bytes[i] & 192) === 128) i += tail ? 1 : -1;
  return (tail ? bytes.subarray(i) : bytes.subarray(0, i)).toString();
}

const diagnostic = /\b(?:error|exception|failed|fatal|panic|traceback|TS\d+|HTTP [45]\d\d)\b|错误|失败/i;

// Never treat a string printed by a command as its exit status.
export function logPreview(raw: string, path: string, exit: number, arm: Arm) {
  if (arm === "A" || !path || !Number.isSafeInteger(exit) || Buffer.byteLength(raw) <= 32768) return;
  if (Buffer.byteLength(raw) > 2_000_000) return;
  const lines = raw.split("\n");
  if (lines.length > 50000) return;
  // Distinct line shapes keep a retry storm from crowding out rare failures.
  // Keep verbatim samples, never substitute normalized numbers into the result.
  const shapes = new Map<string, {line:number; sample:string; count:number; diagnostic:boolean}>();
  for (const [i, line] of lines.entries()) {
    const match = diagnostic.exec(line);
    const at = match?.index ?? 0;
    const after = line.slice(at);
    // Without a diagnostic anchor a middle cut may destroy the sole ID.
    if (!match && Buffer.byteLength(line) > 2048) return;
    const sample = edge(line.slice(0, at), 120, true) + (!match || Buffer.byteLength(after) <= 480
      ? after : edge(after, 320) + " […] " + edge(after, 152, true));
    const key = match ? sample : sample.replace(/\b[a-fA-F0-9]{6,}\b|[0-9]+/g, "#");
    const hit = shapes.get(key);
    if (hit) { hit.count++; continue; }
    if (shapes.size >= 128) return; // High diversity, e.g. source or data. Keep baseline.
    shapes.set(key, {line:i+1, sample, count:1, diagnostic:!!match});
  }
  const ranked = [...shapes.values()].filter(x=>x.diagnostic || x.count === 1);
  // Highly repetitive progress with a few unique status lines is still a log.
  // Do not collapse separate error codes, paths or identifiers into one hit.
  if (!ranked.some(x=>x.diagnostic) && (lines.length < 100 ||
      ![...shapes.values()].some(x => x.count >= lines.length / 2))) return;
  // Bound by bytes, not a fixed line count. Do not drop distinct diagnostics
  // to make the new preview fit: use the normal archive view on overflow.
  const hits = ranked.map(x=>"L"+x.line+" "+x.sample);
  if (Buffer.byteLength(hits.join("\n")) > 3800) return;
  const preview = ["[Partial log, selected lines]", ...hits, "[Head]", edge(raw,1600),
    "[Tail]", edge(raw,1800,true), "[exit=" + exit + " / " + lines.length + " lines / read " + path + " for exact output]"].join("\n");
  if (Buffer.byteLength(preview) <= 8192) return preview;
}

// Relative cost model in byte equivalents. Estimate four subsequent cache reads,
// one rewrite, and extra reload risk after readbacks. No model pricing assumed.
export function profitable(saved: number, suffix: number, reads: number) {
  return saved * 4 > suffix + 512 + Math.min(4, reads) * saved;
}

export function shrinkLogs(rows: Message[], arm: Arm): Map<number, string> {
  const edits = new Map<number, string>();
  if (arm === "A") return edits;
  for (const m of rows)
    if (m.acpLog && m.seq && m.role === "tool" && !m.images?.length && !m.asyncPending &&
        !m.privateResultRef && !m.historicalRead && (m.name === "bash" || m.name === "bash_poll"))
      edits.set(m.seq, m.acpLog.preview);
  if (!edits.size) return edits;
  const groups = units(rows);
  const paths = new Set<string>();
  const readIds = new Set<string>();
  const index = new Map(rows.map((r, i) => [r.seq, i]));
  const bytes = [0], reads = [0];
  for (const row of rows) {
    if (row.acpLog) paths.add(row.acpLog.path);
    for (const call of row.calls || [])
      if (call.name === "read" && paths.has(call.arguments?.path)) readIds.add(call.id);
    bytes.push(bytes.at(-1)! + Buffer.byteLength(row.acpLog?.preview ?? row.text ?? "") +
      (row.calls ? Buffer.byteLength(JSON.stringify(row.calls)) : 0));
    const reread = row.role === "tool" && !row.error && (row.name === "recall" ||
      row.name === "search_context" || (row.name === "read" && readIds.has(row.callId || "")));
    reads.push(reads.at(-1)! + Number(!!reread));
  }
  // Freeze the score at the first eligible boundary. Later appends must not
  // repeatedly rewrite an already priced prefix. Only isolated closed calls.
  for (let g = 0; g + 2 < groups.length; g++) {
    const unit = groups[g];
    if (unit.open || groups[g+1].open || groups[g+2].open) break;
    const start = index.get(unit.start), end = index.get(groups[g+2].start);
    if (start === undefined || end === undefined || end <= start + 1) continue;
    const call = rows[start].calls, m = rows[start+1];
    if (call?.length !== 1 || !call[0].id || call[0].id !== m.callId || call[0].name !== m.name ||
        m.role !== "tool" || m.acpLog?.exit !== 0 || !m.seq || !m.text || m.error || m.images?.length ||
        m.asyncPending || m.privateResultRef || m.historicalRead || m.reviewEvidence?.evidenceClass === "counterevidence" ||
        (m.name !== "bash" && m.name !== "bash_poll")) continue;
    const compact = m.acpLog.preview.split("\n[Head]\n", 1)[0] + "\n[… older log, exit=0, read " + m.acpLog.path + " …]\n" + edge(m.acpLog.preview, 640, true);
    const gain = Buffer.byteLength(m.acpLog.preview) - Buffer.byteLength(compact);
    if (gain >= 1024 && (arm === "B" || profitable(gain, bytes[end] - bytes[start+2], reads[end])))
      edits.set(m.seq, compact);
  }
  return edits;
}
