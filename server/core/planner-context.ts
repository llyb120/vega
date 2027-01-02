import { createHash } from "node:crypto";
import { posix } from "node:path";
import { parseShellSegmentsForWriteCheck } from "./shell-policy";
import { isSuccessfulObservation } from "./agent-phase";
import type { Task } from "./employee";
import type { Call, Message } from "./store";
import { clip, type Redactor } from "./util";

const http = /https?:\/\/[^\s<>"'，。；（）】」\x60]+/ig;
const repoUrl = /(?:\.git(?:[?#]|$)|^https?:\/\/(?:github\.com|gitlab\.com|git\.)[^/]*\/[^/]+\/[^/?#]+\/?$)/i;
const sourcePath = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|rs|go|pyi?|cs|java|c|cc|cpp|cxx|h|hh|hpp|php|css|scss|sass|less|swift|kts?|scala|dart|rb|lua|pl|r|exs?|erl|hs|zig|sh|bash|zsh|ps1|bat|cmd|sql|graphql|gql|proto|html?|gradle|cmake)$/i;
const sourceFile = new RegExp(sourcePath.source.slice(0, -1) + "\\b|\\.(?:toml|json)\\b", "i");
const inaccessible = /(?:http(?:\/[\d.]+)?\s*[=: ]\s*(?:40[134]|410|5\d\d)|^\s*(?:分享链接已失效|链接已过期|需要登录)|<title>[^<]*(?:登录|login|过期|失效)|fatal: |not a git repository)/i;
const sensitive = /(?:authorization:|cookie:|-----BEGIN .*PRIVATE KEY|(?:password|secret|(?:access[_-]?)?token|api[_-]?key|signature)["']?\s*[:=]|https?:\/\/[^/\s]+:[^/\s]+@)/i;
const privatePath = /(?:^|[\s/'"\\])(?:\.env\b|\.npmrc|\.netrc|\.ssh\b|id_rsa|credentials\b)/i;

// rg omits the filename for a single explicit file. Only infer a literal
// relative path from an unambiguous invocation; never forward the pattern.
function searchPath(command: string) {
  if (!/^\s*(?:rg|grep)\s/.test(command) || /[;&|<>\n\x60$]/.test(command)) return "";
  const parts = parseShellSegmentsForWriteCheck(command);
  if (parts?.length !== 1) return "";
  const args = parts[0].slice(1);
  while (args.length && /^-(?:[nHiwF]+|-line-number|-with-filename)$/.test(args[0])) args.shift();
  if (args.length !== 2 || args[0].startsWith("-")) return "";
  const file = args[1];
  return /^[\w.][\w./-]*$/.test(file) && !file.split("/").includes("..") &&
    sourcePath.test(file) && !privatePath.test(file) && !sensitive.test(file) ? file : "";
}

type Entry = { seq:number; source:string; text:string; page:boolean; code:boolean;
  slot:string; hit?:boolean; file?:string; direct?:boolean; test?:boolean };

// Keep the file header and the vicinity of requested symbols. Preserve original
// line numbers and mark every gap, even when the visible text fits the budget.
function codeExcerpt(text: string, budget: number, terms: readonly string[]) {
  if (text.length <= budget) return text;
  const gap = "\n[…节选…]\n";
  const width = Math.floor((budget - 2*gap.length) / 3);
  const rest = text.slice(width);
  const at = terms.map(t => rest.indexOf(t)).find(n => n >= 0);
  const start = at !== undefined ? width + Math.max(0, at - Math.floor(width / 3)) : width;
  const middle = Math.min(start, text.length - 2*width);
  return text.slice(0,width) + (middle > width ? gap : "") +
    text.slice(middle,middle+width) + gap + text.slice(-width);
}

// Only recognize the local tool's line-numbered blocks, never a model brief.
// Treat every matching file as one privacy unit, including disjoint ranges.
function polarisSections(text: string, root: string, terms: readonly string[], redact: Redactor) {
  if (!/^Polaris (?:耗时：|检索完成)/.test(text)) return;
  if (!text.includes("\n=== ")) {
    // A modern status-only response, a catalog or a model brief is not
    // source evidence. Older, unstructured observations have no block count.
    return /(?:片段|文件)=\d+/.test(text.split("\n",1)[0]) ? [] : undefined;
  }
  if (!root) return [];
  if (text.length > 320 * 1024 || /[\r\n]/.test(root)) return [];
  const base = root.replaceAll("\\","/").replace(/\/$/,"") + "/";
  const blocks = text.split("\n=== ").slice(1);
  const count = /片段=(\d+)/.exec(text.split("\n",1)[0]);
  if (!count || Number(count[1]) !== blocks.length) return [];
  const blocked = new Set<string>();
  const sections: {file:string; lines:string[]; span:string}[] = [];
  for (const block of blocks) {
    const [label,...lines] = block.trimEnd().split("\n");
    const header = /^(.+) \(lines (\d+)-(\d+) \/ (\d+)\) ===$/.exec(label);
    if (!header) return [];
    const path = header[1].replaceAll("\\","/");
    if (!path.startsWith(base)) continue;
    const file = path.slice(base.length);
    // A JS regex ending in a title matcher followed by .test() or .exec()
    // isn't an HTML start tag. Don't join it to unrelated text on later lines.
    // Apply the original privacy checks to the unmodified block.
    const statusText = /\.[cm]?[jt]sx?$/i.test(file)
      ? block.replace(/<title>\/[dgimsuvy]*\.(?:test|exec)\(/gi,"")
      : block;
    if (!file || file.split("/").some(s => !s || s === "." || s === "..") ||
        privatePath.test(path) || sensitive.test(block) || inaccessible.test(statusText)) {
      blocked.add(file);
      continue;
    }
    const from = Number(header[2]), to = Number(header[3]);
    if (from < 1 || to > Number(header[4]) || lines.length !== to-from+1 ||
        !lines.every((line,i) => line.startsWith((from+i)+"|"))) continue;
    sections.push({file,lines,span:from+"-"+to+"/"+Number(header[4])});
  }
  const results: {file:string; text:string; hit:boolean; identity:string; span:string}[] = [];
  for (const {file,lines,span} of sections) {
    if (blocked.has(file)) continue;
    const matches = lines.flatMap((line,i) => terms.some(t => line.includes(t)) ? [i] : []);
    // Keep exact hits together with nearby lines, even past the old 24k prefix.
    const windows = matches.length ? matches.slice(0,8) : [0];
    const seen = new Set<number>();
    const keep: string[] = [];
    for (const i of windows) {
      for (let j=Math.max(i-2,0);j<=Math.min(i+2,lines.length-1);j++) {
        if (!seen.has(j)) keep.push(lines[j]);
        seen.add(j);
      }
    }
    const excerpt = lines.join("\n");
    const body = excerpt.length <= 2400 ? excerpt : matches.length
      ? keep.join("\n")+"\n[…节选…]" : codeExcerpt(excerpt,2400,[]);
    const identity = createHash("sha256").update(redact.text(excerpt)).digest("hex");
    results.push({identity,span,file:redact.text(file),text:redact.text(body.replaceAll(base,"./")
      .replace(/data:[^\s;]+;base64,[a-zA-Z0-9+/=]+/g,"[图片]")),hit:matches.length>0});
  }
  return results;
}

// Only pass bounded observations from this frame, never command arguments,
// history, credentials, a pending job, or a model's proposed action.
export function plannerContext(task: Task, rows: readonly Readonly<Message>[], redact: Redactor, question = "", trackReadReceipts = false) {
  const supplement = String(task.lastSupplement || "");
  const urls = task.text.match(http) || question.match(http) || [], added = supplement.match(http) || [];
  const cwd = task.cwd?.replaceAll("\\","/").replace(/\/$/,"");
  const pages = (added.some(u => !repoUrl.test(u)) ? added : urls).filter(u => !repoUrl.test(u));
  const needsRepo = [...urls,...added].some(u => repoUrl.test(u)) || /仓库|代码库|现有(?:代码|工程)|worktree|\bgit clone\b/i.test(task.text + "\n" + supplement + "\n" + question);
  const entries: Entry[] = [];
  const request = [task.text,supplement,question].join("\n").slice(-16000);
  const terms = [...new Set(request.match(/[a-zA-Z_$][\w$]{3,63}/g) || [])]
    .filter(x => !/^(?:const|function|export|return|import|from|class|async|test|tests|spec|true|false|src)$/i.test(x))
    .sort((a,b) => b.length - a.length).slice(0,16);
  // Index host observations, not seq IDs, model prose or consult wording. Job
  // IDs are local to a server boot; match both fields in this task frame.
  const observations = new Set<string>();
  const sourceBatches = new Set<number>();
  const readReceipts = new Map<string, boolean>(); // originating batch:call → contains source code
  let batch = 0, batchSeq = 0;
  const cloneJobs = new Map<string,number>();
  const failedClones = new Set<number | null>();
  const digest = (s:string) => createHash("sha256").update(s).digest("hex");
  const downloads = new Set<string>();
  // An independent read may complete after the next assistant turn.
  // Its host batch/index identifies the originating call, including reused ids.
  const turns = new Map<number,{batch:number;calls:readonly Call[]}>();
  const args = new Map<string, Call>();
  for (const row of rows) {
    if (row.role === "assistant") {
      batch++;
      batchSeq = row.seq || 0;
      args.clear();
      if (row.seq && row.calls?.length) turns.set(row.seq,{batch,calls:row.calls});
      for (const c of row.calls || []) args.set(c.id, c);
      continue;
    }
    if (!row.seq || !row.text || row.privateResultRef || row.historicalRead || row.codingGate ||
        row.retiredContextReceipt || row.skillReplayHash) continue;
    if (row.role === "user" && row.backgroundReceipt) {
      for (const job of row.backgroundJobs || [])
        if (job.exit !== 0 && cloneJobs.get(job.identity) === job.id) failedClones.add(job.exit);
      continue;
    }
    if (row.asyncPending) continue;
    const ref = row.asyncObservation;
    const origin = ref && turns.get(ref.batch);
    const call = ref ? origin?.calls[ref.index-1] : row.callId ? args.get(row.callId) : undefined;
    if (ref && (!call || !row.callId || call.id !== row.callId || call.name !== row.name)) continue;
    const issued = call?.name === row.name ? call?.arguments : undefined;
    if (row.role === "tool" && row.name === "bash" && issued && typeof issued.command === "string" &&
        /^git\s+clone\s/i.test(issued.command) && !/[;&|<>\n]/.test(issued.command)) {
      const rec = row.commandReceipt;
      if (rec?.running && rec.identity && Number.isInteger(rec.job)) cloneJobs.set(rec.identity,rec.job!);
      if (rec?.exit !== undefined && rec.exit !== 0) failedClones.add(rec.exit);
    }
    if (row.commandReceipt?.running || row.error || (row.commandReceipt?.exit ?? 0) !== 0) continue;
    const phase = row.role === "user" && row.phaseObservation && row.phaseWork?.stage;
    if (!phase && (!["read","bash","bash_poll","polaris","workspace_probe","mcp"].includes(row.name || "") ||
        !isSuccessfulObservation(row, true))) continue;
    const a = issued;
    const path = a && typeof a.path === "string" ? a.path : "";
    const command = a && typeof a.command === "string" ? a.command : "";
    if (privatePath.test(path) || sensitive.test(path) || privatePath.test(command) || /(?:^|[;&|\s])(?:printenv|env|set|export)(?:\s|$)/i.test(command)) continue;
    let text = row.text, visited = "";
    if (phase) {
      try {
        const data = JSON.parse(text.slice(text.indexOf("{")));
        if (data.status !== "completed" || typeof data.result !== "string") continue;
        text = data.result;
        visited = JSON.stringify(data.evidence?.visitedUrls || []);
      } catch { continue; }
    }
    if (row.name === "polaris" && !phase && issued) {
      const parts = polarisSections(text,typeof issued.root === "string" ? issued.root : cwd || "",terms,redact);
      if (parts) {
        for (const {identity,span,...part} of parts) {
          // Keep original block boundaries separate from the numbered excerpt.
          // File length alone is not a new source observation.
          const label = clip(part.file,240);
          const source = "polaris [原段/总行数 "+span+"] " + label;
          const slot = digest(JSON.stringify(["polaris " + label,identity]));
          if (!observations.has(slot)) sourceBatches.add(origin?.batch ?? batch);
          observations.add(slot);
          entries.push({seq:row.seq,source,...part,slot,page:false,code:true,direct:true,
            test:/(?:^|[./_-])(?:tests?|specs?|__tests__)(?:[./_-]|$)/i.test(part.file)});
        }
        continue;
      }
    }
    if (!text.trim() || sensitive.test(text)) continue;
    const raw = text.slice(0, 24000);
    // A download receipt can be long even when it only contains headers and
    // transfer statistics. Attribute the body to the later read of that file.
    let savedToFile = false;
    if (pages.length && /\b(?:curl|wget)\b/.test(command)) {
      let dir = cwd || ".";
      for (const [tool,...args] of parseShellSegmentsForWriteCheck(command) || []) {
        if (tool === "cd" && args.length === 1) dir = posix.resolve(dir,args[0]);
        if (tool !== "curl" && tool !== "wget") continue;
        const opt = args.findIndex(a => tool === "curl" ? a === "-o" || a === "--output" : a === "-O" || a === "--output-document");
        const dest = opt >= 0 && args[opt+1];
        if (!dest || dest === "-") continue;
        savedToFile = true;
        const file = posix.resolve(dir,dest);
        downloads.delete(file);
        if (!inaccessible.test(raw) && pages.some(u => args.includes(u))) downloads.add(file);
      }
    }
    const downloaded = row.name === "read" && !!path && downloads.has(posix.resolve(cwd || ".",path));
    const webSource = downloaded || row.phaseWork?.phase.name === "browser_agent" || row.name === "mcp" ||
      /\b(?:curl|wget)\b/.test(command) || /<html\b|<title>/i.test(raw);
    const searched = row.name === "bash" && !webSource ? searchPath(command) : "";
    const codeSource = row.name === "polaris" || !!searched || sourceFile.test(path) ||
      /\bgit\s+(?:-C\s+\S+\s+)?(?:clone|status|rev-parse|ls-files|grep|log|show|diff)\b/.test(command) ||
      (!webSource && sourceFile.test(raw));
    if (!webSource && !codeSource && !phase && !["read","workspace_probe"].includes(row.name || "")) continue;
    const available = !inaccessible.test(raw);
    // A newer link supersedes an earlier snapshot. Never count a status line,
    // an unrelated MCP call, or a login/expired page as the requested body.
    const page = available && webSource && !savedToFile && (!!phase || downloaded || raw.length > (row.name === "mcp" ? 64 : 220)) &&
      (downloaded || pages.some(u => raw.includes(u) || visited.includes(u) || command.includes(u) ||
        row.phaseWork?.scope?.includes(u.replace(/^https?:\/\//,"")) || (row.name === "mcp" && JSON.stringify(a || {}).includes(u))));
    if (added.length && webSource && !page && !codeSource && !available) continue;
    const relative = cwd ? raw.replaceAll(cwd + "/","./") : raw;
    const safe = redact.text(relative.replace(/data:[^\s;]+;base64,[a-zA-Z0-9+/=]+/g, "[图片]"));
    const file = (path || searched).replaceAll("\\","/");
    const local = cwd && file.startsWith(cwd + "/") ? file.slice(cwd.length+1) :
      /^(?:[a-z]:)?\//i.test(file) ? file.split("/").at(-1) : file;
    const source = phase ? "专家回执" : row.name! + (local ? " " + redact.text(clip(local,240)) : "");
    // Ignore volatile tool envelopes (notably Polaris duration and bash exit
    // timing). Hash the redacted material, before selection/clip ordering.
    let content = raw;
    if (row.name === "polaris") content = content.replace(/^Polaris (?:耗时：|检索完成)[^\n]*\n/, "");
    if (row.name === "bash" || row.name === "bash_poll") {
      try { const value = JSON.parse(raw); content = typeof value.output === "string" ? value.output : ""; }
      catch { content = raw.replace(/\[exit code: [^\]]+\]\s*$/, ""); }
    }
    // Transfer meters and a directory merely containing .git are not source
    // material. Use the subsequent read, not a changing download speed.
    const transfer = savedToFile || /(?:^|&&)\s*git\s+clone\s/i.test(command);
    const key = digest(JSON.stringify([source,redact.text(content.trim())]));
    const sourceCommand = row.name === "bash" && codeSource && !webSource &&
      /(?:^|[;&|])\s*(?:rg|grep|cat|head|tail|sed|awk|git(?: -C \S+)? (?:grep|show))\s/.test(command);
    if (available && !transfer && content.trim()) {
      if (issued && !observations.has(key) &&
          (row.name === "polaris" || (row.name === "read" && !downloaded && (sourcePath.test(path) || /(?:^|[\\/])(?:Dockerfile|Makefile|CMakeLists\.txt|Gemfile|Rakefile|Justfile|Procfile)$/i.test(path))) ||
           sourceCommand))
        sourceBatches.add(origin?.batch ?? batch);
      observations.add(key);
    }
    const code = available && codeSource && !transfer && row.name !== "workspace_probe";
    const direct = code && !!issued && !webSource && (row.name === "read" || row.name === "polaris" || sourceCommand);
    if (trackReadReceipts && available && !webSource && issued && row.name === "read" && content.trim())
      readReceipts.set((ref?.batch ?? batchSeq) + ":" + row.callId, direct && sourcePath.test(path));
    const excerpt = direct ? codeExcerpt(safe,4800,terms) : clip(safe,phase ? 5200 : webSource ? 2600 : codeSource ? 2400 : 1200);
    const slot = direct && row.name === "read" && path
      ? digest(JSON.stringify([path,a?.target,a?.clientId,a?.cwd,a?.offset ?? 1,a?.limit,a?.ranges]))
      : key;
    const test = direct && /(?:^|[./_-])(?:tests?|specs?|__tests__)(?:[./_-]|$)/i.test(local ?? "");
    entries.push({seq:row.seq, source, text:excerpt, page, code, direct, slot, test, file:local});
  }
  const latest = new Map(entries.map(e => [e.slot,e] as const));
  const first = entries.find(e => e.direct);
  const page = entries.findLast(e => e.page), repo = entries.findLast(e => e.code);
  const recent = entries.reverse();
  const explicit = recent.filter(e => e.direct && e.file && request.includes(e.file));
  const selected = new Set<Entry>(), slots = new Set<string>();
  // Reserve space for the latest user material, the named entry, current
  // implementation and regression evidence before noisy status/metadata.
  const hits = recent.filter(e=>e.hit);
  const hitFiles = new Set<string>();
  const diverse = hits.filter(e => {
    if (!e.file || hitFiles.has(e.file)) return false;
    hitFiles.add(e.file);
    return true;
  });
  const candidates = [page,explicit[0],recent.find(e=>e.test),first,...diverse,
    recent.find(e=>e.direct),...hits,...explicit,...recent.filter(e=>e.direct),repo,...recent];
  for (const e of candidates) {
    if (!e || selected.size >= 10 || slots.has(e.slot)) continue;
    const newest = latest.get(e.slot)!;
    slots.add(e.slot);
    selected.add(newest);
  }
  let remaining = 12000, count = selected.size;
  for (const e of selected) {
    // Short documents return their spare budget to longer ones.
    const budget = Math.min(remaining - 720*(count-1), e.direct ? 3200 : 5200);
    e.text = e.direct ? codeExcerpt(e.text,budget,terms) : e.text.length <= budget ? e.text : e.text.slice(0,budget-8) + "\n[…节选…]";
    remaining -= e.text.length;
    count--;
  }
  const materials = [...selected].sort((a,b) => a.seq-b.seq).map(e => ({ref:"main#"+e.seq,source:e.source,text:e.text}));
  const missing = [
    ...(pages.length && !page ? ["网页或需求单正文（失效页、登录页、状态码不含需求内容）。用浏览器专家、MCP 或只读请求取得正文、关键截图的可见事实和限制"] : []),
    ...(needsRepo && !repo ? ["相关代码仓库。确认授权目录与基线，必要时先准备仓库，查找入口、实现和相关测试"] : []),
  ];
  const failures = [...failedClones].map(exit => (exit === null ? "本帧仓库克隆未取得成功回执" : "本帧仓库克隆失败（退出码 " + exit + "）") + "，不代表已取得源码。").sort();
  for (const failure of failures) observations.add(digest(failure));
  return {materials, missing, needsRepo, failures, readReceipts, sourceBatches:sourceBatches.size, fingerprint:digest([...observations].sort().join(""))};
}
