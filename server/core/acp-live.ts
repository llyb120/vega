import type { Message } from "./store";
import { units } from "./history";

export type Arm = "A" | "B" | "C";
export function liveArm(value = process.env.VEGA_ACP_EXPERIMENT): Arm {
  return value === "B" || value === "C" ? value : "A";
}

// Only append to a new, eligible system prefix. No per-turn history edits.
export function developmentGuide(arm: Arm, enabled = process.env.VEGA_ACP_WORKFLOW) {
  if (arm !== "C" || enabled !== "1") return "";
  return `
Repository edits: use three dependent rounds when safe under tool policy.
1. Get definition, caller and test fixture together. With shell-only access, make the FIRST call a single script combining basename resolution and exact-symbol searches with nearby lines (git grep -n -w -C4 with paths or globs). No directory guesses, whole-file dumps or separate scouting round. Fill only specific gaps.
2. Add regression and run only that test together. Check units and boundary expectations against the source.
3. Batch remaining edits and verification where permitted. Chain required tests, git diff --check and a scoped git diff -U1 with failure propagation. Inspect diagnostics before retrying. Only repeat for changes, incomplete evidence or transient failure. Never skip required checks.`;
}

// Measure the wire text, and never split a UTF-8 code point.
function edge(text: string, size: number, tail = false) {
  const bytes = Buffer.from(text);
  let i = tail ? Math.max(0, bytes.length - size) : Math.min(size, bytes.length);
  while ((bytes[i] & 192) === 128) i += tail ? 1 : -1;
  return (tail ? bytes.subarray(i) : bytes.subarray(0, i)).toString();
}

const diagnostic = /\b(?:error|exception|failed|fatal|panic|traceback|TS\d+|HTTP [45]\d\d)\b|错误|失败/i;

// If exact diagnostics overflow, keep the first and last verbatim examples
// of repeated failure shapes. Never silently label a sample as a complete log.
function diagnosticStorm(raw: string, lines: string[], path: string, exit: number) {
  if (exit === 0) return;
  const groups = new Map<string, {first: number; last: number; count: number}>();
  for (const [i, line] of lines.entries()) {
    if (!diagnostic.test(line)) continue;
    if (Buffer.byteLength(line) > 640) return;
    const key = line.replace(/\b[a-fA-F0-9]{6,}\b|[0-9]+/g, "#");
    const group = groups.get(key);
    if (group) { group.count++; group.last = i; }
    else if (groups.size < 32) groups.set(key, {first:i, last:i, count:1});
    else return;
  }
  if (![...groups.values()].some(g => g.count >= 8)) return;
  const samples: string[] = [];
  for (const {first,last,count} of groups.values()) {
    samples.push("L"+(first+1)+" ("+count+" occurrences) "+lines[first]);
    if (first !== last) samples.push("L"+(last+1)+" "+lines[last]);
  }
  const text = ["[Partial log, diagnostics grouped by pattern. Read archive for other IDs.]",
    ...samples, "[Head]", edge(raw,1600), "[Tail]", edge(raw,1800,true),
    "[exit="+exit+" / "+lines.length+" lines / read "+path+" for exact output]"].join("\n");
  if (Buffer.byteLength(text) <= 8192) return text;
}

// Successful test runners often emit hundreds of consecutive numbered rows.
// Only replace ranges we can reconstruct exactly. Preserve gaps, exceptions
// and every other line. This preview is final on entry to keep the prefix stable.
function counterPreview(lines: string[], path: string) {
  const out: string[] = ["[Partial log, consecutive counters]"];
  let removed = 0, bytes = 0;
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (Buffer.byteLength(line) > 2048) return;
    const hit = /^(.* )([0-9]{1,9})$/.exec(line);
    let end = i + 1;
    if (hit && hit[0] === line && hit[2] === String(Number(hit[2])) && !diagnostic.test(line)) {
      const first = Number(hit[2]);
      while (end < lines.length && lines[end] === hit[1] + (first + end - i)) end++;
    }
    if (end - i >= 16) {
      const item = [line, "[… " + (end - i - 2) + " consecutive counters omitted …]", lines[end-1]].join("\n");
      out.push(item);
      removed += end - i - 2;
      bytes += Buffer.byteLength(item) + 1;
      i = end;
    } else {
      out.push(line);
      bytes += Buffer.byteLength(line) + 1;
      i++;
    }
    if (bytes > 4096) return;
  }
  if (removed < lines.length / 2) return;
  const preview = [...out,
    "[exit=0 / " + lines.length + " lines / read " + path + " for exact output]"].join("\n");
  if (Buffer.byteLength(preview) <= 4096) return preview;
}

// Node's spec reporter emits one timed row per passing leaf. Keep failures,
// uncategorized lines and the complete totals. The archive holds every name.
export function testReport(raw: string, exit: number, arm: Arm) {
  if (arm !== "C" || !Number.isSafeInteger(exit) || raw.length > 32768 ||
      !raw.includes("ℹ tests ") || !raw.includes("✔ ")) return;
  const size = Buffer.byteLength(raw);
  if (size < 1536 || size > 32768) return;
  const body = samplePassingRows(raw, exit);
  return body && Buffer.byteLength(body) + 1024 <= size ? body : undefined;
}

export function samplePassingRows(raw: string, exit: number) {
  const lines = raw.split("\n");
  const summary = lines.findIndex(line => line.startsWith("ℹ tests "));
  if (summary < 8) return;
  const count = (i: number, label: string) => {
    const line = lines[summary+i]?.replace(/\r$/, "");
    const prefix = "ℹ " + label + " ";
    if (!line?.startsWith(prefix)) return -1;
    const n = Number(line.slice(prefix.length));
    return Number.isSafeInteger(n) && n >= 0 && prefix+n === line ? n : -1;
  };
  const passed = count(2, "pass"), failed = count(3, "fail");
  if (passed < 8 || failed < 0 || (failed === 0) !== (exit === 0) ||
      count(0,"tests") !== passed + failed || count(1,"suites") !== 0 ||
      count(4,"cancelled") !== 0 || count(5,"skipped") !== 0 || count(6,"todo") !== 0 ||
      !/^ℹ duration_ms [0-9]+(?:\.[0-9]+)?\r?$/.test(lines[summary+7] ?? "") ||
      lines.slice(summary+8).some(line => line.startsWith("ℹ tests "))) return;
  if (lines.slice(0, summary).filter(line => line.startsWith("✖ ")).length !== failed) return;
  const ids: number[] = [];
  for (let i = 0; i < summary; i++)
    if (/^✔ .+ \([0-9]+(?:\.[0-9]+)?ms\)\r?$/.test(lines[i])) ids.push(i);
  if (ids.length !== passed) return;
  const drop = new Set(ids.slice(1, -1));
  return lines.filter((_, i) => !drop.has(i)).join("\n");
}

export function reportPreview(body: string, path: string, exit: number) {
  if (!path) return;
  const text = "[Partial test report, only passing rows omitted. Failure details retained.]\n" +
    body + "\n[exit=" + exit + " / full list of passed tests: " + path + "]";
  if (Buffer.byteLength(text) <= 8192) return text;
}

// Never treat a string printed by a command as its exit status.
export function logPreview(raw: string, path: string, exit: number, arm: Arm) {
  if (arm === "A" || !path || !Number.isSafeInteger(exit) || Buffer.byteLength(raw) <= 32768) return;
  if (Buffer.byteLength(raw) > 2_000_000) return;
  const lines = raw.split("\n");
  if (lines.length > 50000) return;
  if (arm === "C" && exit === 0) {
    const result = counterPreview(lines, path);
    if (result) return result;
  }
  // Distinct line shapes keep a retry storm from crowding out rare failures.
  // Keep verbatim samples, never substitute normalized numbers into the result.
  const shapes = new Map<string, {line:number; last:number; sample:string; count:number; diagnostic:boolean}>();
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
    if (hit) { hit.count++; hit.last=i+1; continue; }
    if (shapes.size >= 128) return diagnosticStorm(raw, lines, path, exit);
    shapes.set(key, {line:i+1, last:i+1, sample, count:1, diagnostic:!!match});
  }
  const ranked = [...shapes.values()].filter(x=>x.diagnostic || x.count <= 8);
  // Highly repetitive progress with a few unique status lines is still a log.
  // Do not collapse separate error codes, paths or identifiers into one hit.
  if (!ranked.some(x=>x.diagnostic) && (lines.length < 100 ||
      ![...shapes.values()].some(x => x.count >= lines.length / 2))) return;
  // Prefer exact samples. Only group repeated failures on overflow.
  // A small series can be revisions, not progress noise. Keep both endpoints
  // in chronological order so a later value cannot be mistaken for the first.
  const selected: [number,string][] = [];
  for (const x of ranked) {
    selected.push([x.line, x.sample]);
    if (!x.diagnostic && x.count > 1 && lines[x.last-1] !== x.sample)
      selected.push([x.last, lines[x.last-1]]);
  }
  const hits = selected.sort((a,b)=>a[0]-b[0]).map(([n,text])=>"L"+n+" "+text);
  if (Buffer.byteLength(hits.join("\n")) > 3800) return diagnosticStorm(raw, lines, path, exit);
  const preview = ["[Partial log, selected lines]", ...hits, "[Head]", edge(raw,1600),
    "[Tail]", edge(raw,1800,true), "[exit=" + exit + " / " + lines.length + " lines / read " + path + " for exact output]"].join("\n");
  if (Buffer.byteLength(preview) <= 8192) return preview;
}

// Relative cost model in byte equivalents. Estimate four subsequent cache reads,
// one rewrite, and extra reload risk after readbacks. No model pricing assumed.
export function profitable(saved: number, suffix: number, reads: number) {
  return saved * 4 > suffix + 512 + Math.min(4, reads) * saved;
}

// Lossless shorthand for adjacent grep/rg records. A literal marker or a
// non-record breaks the run. Never remove a line number, separator or payload.
export function compactPaths(text: string) {
  if (text.length > 32768 || !text.includes("/")) return;
  const bytes = Buffer.byteLength(text);
  if (bytes < 512 || bytes > 32768 || text.includes("\0") || /(?:^|\n)=[-:]/.test(text)) return;
  const lines = text.split("\n");
  let prior = "", saved = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = /^([A-Za-z0-9_@./-]{8,256}\.[A-Za-z0-9_]{1,12})(?::[0-9]{1,10}:|-[0-9]{1,10}-)/.exec(line);
    const path = match?.[1] ?? "";
    if (path && path === prior && path.includes("/")) {
      lines[i] = "=" + line.slice(path.length);
      saved += path.length - 1;
    }
    prior = path;
  }
  if (saved >= 256) return "[= repeats the preceding file path]\n" + lines.join("\n");
}

// A later command can succeed after a failed test. This is an advisory
// about the visible report, never a synthetic process status or a retry.
export function developmentView(text: string, workflow: boolean) {
  if (workflow && text.length <= 32768 && text.includes("ℹ fail ") &&
      /(?:^|\n)ℹ tests [0-9]+\r?\nℹ suites [0-9]+\r?\nℹ pass [0-9]+\r?\nℹ fail [1-9][0-9]*\r?(?:\n|$)/.test(text)) {
    const annotated = "[Test report includes failures. Check diagnostics before treating the run as passed.]\n" + text;
    if (Buffer.byteLength(annotated) <= 32768) return annotated;
  }
  return compactPaths(text);
}

export function shrinkLogs(rows: Message[], arm: Arm): Map<number, string> {
  const edits = new Map<number, string>();
  if (arm === "A") return edits;
  const workflow = arm === "C" && process.env.VEGA_ACP_WORKFLOW === "1";
  let archived = false;
  for (const m of rows) {
    if (!m.seq || m.role !== "tool" || m.images?.length || m.asyncPending ||
        m.privateResultRef || m.historicalRead || (m.name !== "bash" && m.name !== "bash_poll")) continue;
    if (m.acpLog) {
      archived = true;
      edits.set(m.seq, m.acpLog.preview);
    } else if (arm === "C" && !m.error && m.text) {
      const grouped = developmentView(m.text, workflow);
      if (grouped) edits.set(m.seq, grouped);
    }
  }
  if (!archived) return edits;
  const groups = units(rows);
  const paths = new Set<string>();
  const readIds = new Set<string>();
  const index = new Map(rows.map((r, i) => [r.seq, i]));
  const bytes = [0], reads = [0];
  for (const row of rows) {
    if (row.acpLog) paths.add(row.acpLog.path);
    for (const call of row.calls || [])
      if (call.name === "read" && paths.has(call.arguments?.path)) readIds.add(call.id);
    bytes.push(bytes.at(-1)! + Buffer.byteLength((row.seq ? edits.get(row.seq) : undefined) ?? row.text ?? "") +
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
    if (m.acpLog.preview.startsWith("[Partial log, consecutive counters]") || m.acpLog.preview.startsWith("[Partial test report,")) continue;
    const compact = m.acpLog.preview.split("\n[Head]\n", 1)[0] + "\n[… older log, exit=0, read " + m.acpLog.path + " …]\n" + edge(m.acpLog.preview, 640, true);
    const gain = Buffer.byteLength(m.acpLog.preview) - Buffer.byteLength(compact);
    if (gain >= 1024 && (arm === "B" || profitable(gain, bytes[end] - bytes[start+2], reads[end])))
      edits.set(m.seq, compact);
  }
  return edits;
}
