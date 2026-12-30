import { createHash } from "node:crypto";
import { posix } from "node:path";
import { parseShellSegmentsForWriteCheck } from "./shell-policy";
import { isSuccessfulObservation } from "./agent-phase";
import type { Task } from "./employee";
import type { Message } from "./store";
import { clip, type Redactor } from "./util";

const http = /https?:\/\/[^\s<>"'，。；（）】」\x60]+/ig;
const repoUrl = /(?:\.git(?:[?#]|$)|^https?:\/\/(?:github\.com|gitlab\.com|git\.)[^/]*\/[^/]+\/[^/?#]+\/?$)/i;
const sourceFile = /\.(?:[cm]?[jt]sx?|vue|rs|go|py|cs|java|cpp|php|css|swift|kt|toml|json)\b/i;
const inaccessible = /(?:http(?:\/[\d.]+)?\s*[=: ]\s*(?:40[134]|410|5\d\d)|^\s*(?:分享链接已失效|链接已过期|需要登录)|<title>[^<]*(?:登录|login|过期|失效)|fatal: |not a git repository)/i;
const sensitive = /(?:authorization:|cookie:|-----BEGIN .*PRIVATE KEY|(?:password|secret|(?:access[_-]?)?token|api[_-]?key|signature)["']?\s*[:=]|https?:\/\/[^/\s]+:[^/\s]+@)/i;
const privatePath = /(?:^|[\s/'"\\])(?:\.env\b|\.npmrc|\.netrc|\.ssh\b|id_rsa|credentials\b)/i;

type Entry = { seq:number; source:string; text:string; page:boolean; code:boolean };

// Only pass bounded observations from this frame, never command arguments,
// history, credentials, a pending job, or a model's proposed action.
export function plannerContext(task: Task, rows: readonly Readonly<Message>[], redact: Redactor, question = "") {
  const supplement = String(task.lastSupplement || "");
  const urls = task.text.match(http) || question.match(http) || [], added = supplement.match(http) || [];
  const cwd = task.cwd?.replaceAll("\\","/").replace(/\/$/,"");
  const pages = (added.some(u => !repoUrl.test(u)) ? added : urls).filter(u => !repoUrl.test(u));
  const needsRepo = [...urls,...added].some(u => repoUrl.test(u)) || /仓库|代码库|现有(?:代码|工程)|worktree|\bgit clone\b/i.test(task.text + "\n" + supplement + "\n" + question);
  const entries: Entry[] = [];
  // Index host observations, not seq IDs, model prose or consult wording. Job
  // IDs are local to a server boot; match both fields in this task frame.
  const observations = new Set<string>();
  const cloneJobs = new Map<string,number>();
  const failedClones = new Set<number | null>();
  const digest = (s:string) => createHash("sha256").update(s).digest("hex");
  const downloads = new Set<string>();
  const args = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    if (row.role === "assistant") {
      args.clear();
      for (const c of row.calls || []) args.set(c.id, c.arguments);
      continue;
    }
    if (!row.seq || !row.text || row.privateResultRef || row.historicalRead || row.codingGate ||
        row.retiredContextReceipt || row.skillReplayHash) continue;
    if (row.role === "user" && row.backgroundReceipt) {
      for (const job of row.backgroundJobs || [])
        if (job.exit !== 0 && cloneJobs.get(job.identity) === job.id) failedClones.add(job.exit);
      continue;
    }
    const issued = row.callId && args.get(row.callId);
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
    const a = row.callId && args.get(row.callId);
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
    const codeSource = row.name === "polaris" || sourceFile.test(path) ||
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
    const excerpt = redact.text(clip(relative.replace(/data:[^\s;]+;base64,[a-zA-Z0-9+/=]+/g, "[图片]"), phase ? 5200 : webSource ? 2600 : 1200));
    const file = path.replaceAll("\\","/");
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
    if (available && !transfer && content.trim()) observations.add(digest(JSON.stringify([source,redact.text(content.trim())])));
    entries.push({seq:row.seq, source, text:excerpt, page, code:available && codeSource && !transfer && row.name !== "workspace_probe"});
  }
  // Reserve space for both the page and the repository, even after a long
  // sequence of file reads. Keep the final excerpts in observation order.
  const page = entries.findLast(e => e.page), repo = entries.findLast(e => e.code);
  const selected = new Set<Entry>();
  let remaining = 12000;
  for (const entry of [page,repo,...entries.reverse()]) {
    if (!entry || selected.has(entry)) continue;
    if (remaining <= 0 || selected.size === 10) break;
    selected.add(entry);
    entry.text = clip(entry.text,remaining);
    remaining -= entry.text.length;
  }
  const materials = [...selected].sort((a,b) => a.seq-b.seq).map(e => ({ref:"main#"+e.seq,source:e.source,text:e.text}));
  const missing = [
    ...(pages.length && !page ? ["网页或需求单正文（失效页、登录页、状态码不含需求内容）。用浏览器专家、MCP 或只读请求取得正文、关键截图的可见事实和限制"] : []),
    ...(needsRepo && !repo ? ["相关代码仓库。确认授权目录与基线，必要时先准备仓库，查找入口、实现和相关测试"] : []),
  ];
  const failures = [...failedClones].map(exit => (exit === null ? "本帧仓库克隆未取得成功回执" : "本帧仓库克隆失败（退出码 " + exit + "）") + "，不代表已取得源码。").sort();
  for (const failure of failures) observations.add(digest(failure));
  return {materials, missing, needsRepo, failures, fingerprint:digest([...observations].sort().join(""))};
}
