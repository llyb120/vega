/**
 * Native structured code search primitives (`glob`, `grep`, `outline`) for server, cloud, and localAgent.
 * - All input roots and returned file paths are strictly absolute paths.
 * - Zero matches return an empty array (never exit-code-1 errors).
 * - Automatically ignores build/dependency/VCS directories and bounds output size.
 */
import { spawn } from "node:child_process";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, posix, win32 } from "node:path";
import type { CloudRuntime } from "./cloud";
import type { Agent, LocalAgents } from "./local-agent";
import { absoluteFilePath, assert, type Obj } from "./util";

export const DEFAULT_IGNORE_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "target",
  "dist",
  "build",
  ".output",
  ".nitro",
  ".next",
  ".nuxt",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  "vendor",
  "coverage",
  ".cargo-target",
]);

const BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svgz",
  ".pdf", ".zip", ".gz", ".tar", ".tgz", ".7z", ".rar", ".jar", ".war",
  ".exe", ".dll", ".so", ".dylib", ".bin", ".o", ".a", ".lib", ".pdb",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".mp3", ".mp4", ".mov", ".avi", ".mkv", ".wav", ".ogg",
  ".sqlite", ".db", ".wasm", ".pyc", ".class",
]);

const MAX_GLOB_RESULTS = 500;
const MAX_GREP_RESULTS = 200;
const MAX_GREP_BYTES = 32 * 1024;
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;

export type GlobResult = {
  /** Bounded native admitted catalog; internal proof only. */
  nativeCatalog?: string[];
  root: string;
  pattern?: string;
  files: string[];
  total: number;
  truncated: boolean;
};

export type GrepMatch = {
  path: string;
  line: number;
  text: string;
  before?: string[];
  after?: string[];
};

export type GrepResult = {
  /** Present only for internal complete-native proof requests. */
  nativeSearches?: number;
  /** Internal preflight union completed without truncation. */
  nativeComplete?:true;
  root: string;
  pattern: string;
  matches: GrepMatch[];
  total: number;
  truncated: boolean;
};

export type OutlineItem = {
  line: number;
  kind: string;
  name: string;
  signature: string;
};

/** Convert a simple glob pattern (*, **, ?, {a,b}) into a RegExp matching slash-normalized relative paths. */
export function globToRegExp(pattern: string, caseInsensitive = false): RegExp {
  const norm = pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  const hasSlash = norm.includes("/");
  let re = hasSlash ? "^" : "(?:^|/)";
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i++;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i++;
    } else if (ch === "{") {
      const close = norm.indexOf("}", i + 1);
      if (close > i) {
        const alts = norm
          .slice(i + 1, close)
          .split(",")
          .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        re += `(?:${alts.join("|")})`;
        i = close + 1;
      } else {
        re += "\\{";
        i++;
      }
    } else if (/[.+^$()|[\]\\]/.test(ch)) {
      re += "\\" + ch;
      i++;
    } else {
      re += ch;
      i++;
    }
  }
  re += "$";
  return new RegExp(re, caseInsensitive ? "i" : "");
}

function runProcess(
  bin: string,
  args: string[],
  cwd: string,
  signal?: AbortSignal,
  timeoutMs = 20_000,
  launch?: { command: string; args: string[]; cwd: string; env?: Record<string, string> },
  waitForClose = false,
): Promise<{ stdout: string; stderr: string; exitCode: number; enoent?: boolean }> {
  return new Promise((resolvePromise) => {
    const child = spawn(launch?.command || bin, launch?.args || args, {
      cwd: launch?.cwd || cwd,
      env: launch?.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let stopping = false;
    const cap = 4 << 20;
    const finish = (code: number, enoent = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise({ stdout, stderr, exitCode: code, enoent });
    };
    const killChild = () => {
      try {
        child.kill("SIGKILL");
      } catch {}
    };
    const onAbort = () => {
      stopping = true;
      killChild();
      // Exact lookups may fall back to another native scan. Wait for this
      // host process to close first; ordinary searches keep their old API.
      if (!waitForClose) finish(-1);
    };
    const timer = setTimeout(onAbort, timeoutMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (buf) => {
      if (stdout.length < cap) stdout += buf.toString("utf8").slice(0, cap - stdout.length);
    });
    child.stderr.on("data", (buf) => {
      if (stderr.length < 64_000) stderr += buf.toString("utf8").slice(0, 64_000 - stderr.length);
    });
    child.on("error", (err: any) => finish(-1, err?.code === "ENOENT"));
    child.on("close", (code) => finish(stopping ? -1 : code ?? -1));
  });
}

function rgExcludeArgs(): string[] {
  const args: string[] = [];
  for (const dir of DEFAULT_IGNORE_DIRS) args.push("--glob", `!**/${dir}/**`);
  return args;
}

function toAbsoluteResultPath(root: string, item: string, windows: boolean): string {
  const trimmed = item.trim();
  if (!trimmed) return "";
  const pathLib = windows ? win32 : posix;
  if (windows ? /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(trimmed) : trimmed.startsWith("/")) {
    return trimmed;
  }
  return pathLib.resolve(root, trimmed);
}

async function nodeWalkFiles(
  root: string,
  pattern: string | undefined,
  maxResults: number,
  signal?: AbortSignal,
): Promise<GlobResult> {
  const matcher = pattern ? globToRegExp(pattern, process.platform === "win32") : undefined;
  const files: string[] = [];
  let truncated = false;
  let visitedDirs = 0;
  const MAX_DIRS = 15_000;

  async function walk(dir: string) {
    if (truncated || signal?.aborted || visitedDirs >= MAX_DIRS) {
      if (visitedDirs >= MAX_DIRS) truncated = true;
      return;
    }
    visitedDirs++;
    let entries: any[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    for (const entry of entries) {
      if (truncated || signal?.aborted) return;
      const name = String(entry.name);
      if (entry.isDirectory()) {
        if (DEFAULT_IGNORE_DIRS.has(name)) continue;
        await walk(join(dir, name));
      } else if (entry.isFile()) {
        const full = join(dir, name);
        const rel = relative(root, full).replace(/\\/g, "/");
        if (!matcher || matcher.test(rel)) {
          if (files.length >= maxResults) {
            truncated = true;
            return;
          }
          files.push(full);
        }
      }
    }
  }

  await walk(root);
  return { root, ...(pattern ? { pattern } : {}), files, total: files.length, truncated };
}

async function localGlobFallbackShell(
  hub: LocalAgents,
  agent: Agent,
  cwd: string,
  root: string,
  pattern: string | undefined,
  maxResults: number,
  signal: AbortSignal,
): Promise<GlobResult> {
  const windows = agent.platform === "windows";
  const esc = (s: string) => (windows ? `'${s.replaceAll("'", "''")}'` : `'${s.replaceAll("'", "'\\''")}'`);
  const globFlag = pattern ? ` --glob ${esc(pattern)}` : "";
  const excludes = [...DEFAULT_IGNORE_DIRS].map((d) => `--glob ${esc(`!**/${d}/**`)}`).join(" ");
  const command = windows
    ? `if (Get-Command rg -ErrorAction SilentlyContinue) { rg --files ${excludes}${globFlag} ${esc(root)} | Select-Object -First ${maxResults + 1} } else { Get-ChildItem -LiteralPath ${esc(root)} -Recurse -File -ErrorAction SilentlyContinue | Where-Object { $_.FullName -notmatch '(\\\\|/)(\\.git|node_modules|target|dist|build|\\.output|vendor)(\\\\|/)' } | Select-Object -First ${maxResults + 1} -ExpandProperty FullName }`
    : `if command -v rg >/dev/null 2>&1; then rg --files ${excludes}${globFlag} ${esc(root)} | head -n ${maxResults + 1}; else find ${esc(root)} \\( -name .git -o -name node_modules -o -name target -o -name dist -o -name build -o -name vendor \\) -prune -o -type f -print | head -n ${maxResults + 1}; fi`;
  const r = await hub.request(agent, "exec", { cwd, command, timeout: 25 }, signal);
  const lines = String(r.output || "")
    .split(/\r?\n/)
    .map((l) => toAbsoluteResultPath(root, l, windows))
    .filter(Boolean);
  const matcher = !windows && pattern ? globToRegExp(pattern, false) : windows && pattern ? globToRegExp(pattern, true) : undefined;
  const filtered = matcher
    ? lines.filter((f) => {
        const rel = f.replace(/\\/g, "/").slice(root.replace(/\\/g, "/").replace(/\/$/, "").length + 1);
        return matcher.test(rel) || matcher.test(f.replace(/\\/g, "/"));
      })
    : lines;
  const truncated = filtered.length > maxResults;
  const files = filtered.slice(0, maxResults);
  return { root, ...(pattern ? { pattern } : {}), files, total: files.length, truncated };
}

export async function runGlob(opts: {
  cwd: string;
  path: string;
  pattern?: string;
  requireCompleteNative?: boolean;
  recordCatalog?: boolean;
  maxResults?: number;
  signal: AbortSignal;
  cloud?: CloudRuntime;
  local?: { hub: LocalAgents; agent: Agent };
}): Promise<GlobResult> {
  const windows = opts.local ? opts.local.agent.platform === "windows" : process.platform === "win32";
  const root = absoluteFilePath(opts.path, windows);
  const pattern = typeof opts.pattern === "string" && opts.pattern.trim() ? opts.pattern.trim() : undefined;
  const maxResults = Math.max(1, Math.min(MAX_GLOB_RESULTS, opts.maxResults ?? 200));

  if (opts.requireCompleteNative) {
    opts.signal.throwIfAborted();
    assert(!opts.local,"Exact native catalog cannot use remote or fallback listing");
  }

  if (opts.local) {
    const r = await opts.local.hub.request(
      opts.local.agent,
      "file",
      { op: "glob", cwd: opts.cwd, path: root, pattern: pattern || "", maxResults,...(opts.recordCatalog?{recordCatalog:true}:{}) },
      opts.signal,
    );
    if (r.error === "Unknown file operation") {
      return localGlobFallbackShell(opts.local.hub, opts.local.agent, opts.cwd, root, pattern, maxResults, opts.signal);
    }
    assert(!r.error, String(r.error));
    const files = Array.isArray(r.files) ? r.files.map((f: any) => String(f)) : [];
    return {
      root: String(r.root || root),
      ...(pattern ? { pattern } : {}),
      files,
      total: typeof r.total === "number" ? r.total : files.length,
      truncated: !!r.truncated,
      ...(opts.recordCatalog&&r.nativeCatalogProtocol==="rg-nul-v1"&&Array.isArray(r.nativeCatalog)&&r.nativeCatalog.length<=4000&&r.nativeCatalog.every((f:any)=>typeof f==="string"&&f===f.trim()&&!/[\r\n\0\ufffd]/.test(f))?{nativeCatalog:r.nativeCatalog as string[]} : {}),
    };
  }

  const st = await (opts.cloud?.fs || { stat }).stat(root);
  assert(st.isDirectory(), `Directory required: ${root}`);

  const nativeProof=opts.requireCompleteNative||opts.recordCatalog;
  // A line-delimited listing cannot prove file identity: POSIX filenames
  // may themselves contain newline bytes. Keep the legacy ordinary glob
  // output route, but require one NUL-framed native query for any proof.
  const rgArgs = ["--files", "--color=never",...(nativeProof?["--null"]:[]), ...rgExcludeArgs()];
  if (pattern) rgArgs.push("--glob", pattern);
  rgArgs.push(root);

  // IPC stat above may outlive the exact probe's deadline.
  if (opts.requireCompleteNative) opts.signal.throwIfAborted();
  const launch = opts.cloud?.launch("rg", rgArgs, root);
  if (opts.requireCompleteNative) opts.signal.throwIfAborted();
  const res = await runProcess("rg", rgArgs, root, opts.signal, 20_000, launch, opts.requireCompleteNative===true);
  if (!res.enoent && (res.exitCode === 0 || res.exitCode === 1)) {
    let malformed=false;
    let rawLines:string[];
    if(nativeProof){
      const pathLib=windows?win32:posix;
      const ended=!res.stdout||res.stdout.endsWith("\0");
      malformed=!ended||res.stdout.includes("\ufffd");
      // Do not turn any fragment of an unfinished/invalid path into a
      // displayed or admitted filename, even when falling back later.
      const entries=res.stdout.split("\0");entries.pop();
      rawLines=[];
      for(const name of entries){
        if(!name||name!==name.trim()||/[\r\n\ufffd]/.test(name)){malformed=true;continue;}
        const file=toAbsoluteResultPath(root,name,windows);
        const rel=pathLib.relative(root,pathLib.resolve(file));
        if(!rel||rel===".."||rel.startsWith(".."+pathLib.sep)||pathLib.isAbsolute(rel)){malformed=true;continue;}
        rawLines.push(file);
      }
      rawLines.sort();
    }else rawLines=res.stdout.split(/\r?\n/).map(l=>toAbsoluteResultPath(root,l,windows)).filter(Boolean).sort();
    const truncated = malformed||rawLines.length > maxResults;
    const unique=new Set(rawLines).size===rawLines.length;
    if (opts.requireCompleteNative) {
      opts.signal.throwIfAborted();
      assert(!res.stderr.trim()&&!truncated&&res.stdout.length<(4<<20)&&unique,
        "Exact native catalog was incomplete");
    }
    const files = rawLines.slice(0, maxResults);
    const nativeCatalog=opts.recordCatalog&&!malformed&&!res.stderr.trim()&&rawLines.length<=4000&&res.stdout.length<(4<<20)&&unique?rawLines:undefined;
    return { root, ...(pattern ? { pattern } : {}), files, total: files.length, truncated,...(nativeCatalog?{nativeCatalog}:{}) };
  }

  if (opts.requireCompleteNative) throw new Error("Exact native catalog did not complete; use ordinary selection");
  if (opts.cloud) {
    // Cloud fallback via /bin/sh find when rg isn't installed in container
    const esc = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
    const findCmd = `find ${esc(root)} \\( -name .git -o -name node_modules -o -name target -o -name dist -o -name build -o -name .output -o -name vendor \\) -prune -o -type f -print | head -n ${maxResults + 1}`;
    const sh = opts.cloud.launch("/bin/sh", ["-c", findCmd], root);
    const out = await runProcess("/bin/sh", ["-c", findCmd], root, opts.signal, 20_000, sh);
    const matcher = pattern ? globToRegExp(pattern, false) : undefined;
    const raw = out.stdout
      .split(/\r?\n/)
      .map((l) => toAbsoluteResultPath(root, l, false))
      .filter((f) => {
        if (!f) return false;
        if (!matcher) return true;
        const rel = f.startsWith(root.replace(/\/$/, "") + "/") ? f.slice(root.replace(/\/$/, "").length + 1) : f;
        return matcher.test(rel);
      })
      .sort();
    return {
      root,
      ...(pattern ? { pattern } : {}),
      files: raw.slice(0, maxResults),
      total: Math.min(raw.length, maxResults),
      truncated: raw.length > maxResults,
    };
  }

  return nodeWalkFiles(root, pattern, maxResults, opts.signal);
}

function parseRgJsonOutput(
  stdout: string,
  root: string,
  windows: boolean,
  maxResults: number,
  contextLines: number,
): { matches: GrepMatch[]; truncated: boolean } {
  // Parse `rg --json` events accurately (handles colons in Windows drive paths, multiline, and context lines).
  const matches: GrepMatch[] = [];
  const contextBuffer = new Map<string, Map<number, string>>();
  let truncated = false;
  let bytes = 0;

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    let evt: any;
    try {
      evt = JSON.parse(rawLine);
    } catch {
      continue;
    }
    if (evt.type === "context" && contextLines > 0) {
      const p = toAbsoluteResultPath(root, evt.data?.path?.text || "", windows);
      const lineNo = evt.data?.line_number;
      const text = String(evt.data?.lines?.text ?? "").replace(/\r?\n$/, "");
      if (p && typeof lineNo === "number") {
        let map = contextBuffer.get(p);
        if (!map) contextBuffer.set(p, (map = new Map()));
        map.set(lineNo, text.slice(0, 400));
      }
      continue;
    }
    if (evt.type !== "match") continue;
    const p = toAbsoluteResultPath(root, evt.data?.path?.text || "", windows);
    const lineNo = evt.data?.line_number;
    const text = String(evt.data?.lines?.text ?? "").replace(/\r?\n$/, "").slice(0, 500);
    if (!p || typeof lineNo !== "number") continue;
    if (matches.length >= maxResults || bytes + text.length + p.length + 32 > MAX_GREP_BYTES) {
      truncated = true;
      break;
    }
    matches.push({ path: p, line: lineNo, text });
    bytes += text.length + p.length + 32;
  }

  if (contextLines > 0 && contextBuffer.size > 0) {
    for (const m of matches) {
      const map = contextBuffer.get(m.path);
      if (!map) continue;
      const before: string[] = [];
      const after: string[] = [];
      for (let d = contextLines; d >= 1; d--) {
        const t = map.get(m.line - d);
        if (t !== undefined) before.push(`${m.line - d}|${t}`);
      }
      for (let d = 1; d <= contextLines; d++) {
        const t = map.get(m.line + d);
        if (t !== undefined) after.push(`${m.line + d}|${t}`);
      }
      if (before.length) m.before = before;
      if (after.length) m.after = after;
    }
  }
  return { matches, truncated };
}

async function nodeGrep(
  root: string,
  pattern: string,
  opts: { glob?: string; regex: boolean; ignoreCase: boolean; context: number; maxResults: number; signal?: AbortSignal },
): Promise<GrepResult> {
  const st = await stat(root);
  const files = st.isFile()
    ? [root]
    : (await nodeWalkFiles(root, opts.glob, 4000, opts.signal)).files;
  let re: RegExp;
  try {
    const src = opts.regex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    re = new RegExp(src, opts.ignoreCase ? "i" : "");
  } catch (e: any) {
    throw new Error(`Invalid grep regex: ${e.message}`);
  }

  const matches: GrepMatch[] = [];
  let truncated = false;
  let bytes = 0;

  for (const file of files) {
    if (truncated || opts.signal?.aborted) break;
    if (BINARY_EXTS.has(extname(file).toLowerCase())) continue;
    let info: any;
    try {
      info = await stat(file);
      if (!info.isFile() || info.size > MAX_SEARCH_FILE_BYTES) continue;
    } catch {
      continue;
    }
    let buf: Buffer;
    try {
      const handle = await open(file, "r");
      try {
        buf = Buffer.alloc(info.size);
        await handle.read(buf, 0, info.size, 0);
      } finally {
        await handle.close();
      }
    } catch {
      continue;
    }
    if (buf.includes(0)) continue;
    const lines = buf.toString("utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (!re.test(lines[i])) continue;
      const text = lines[i].slice(0, 500);
      if (matches.length >= opts.maxResults || bytes + text.length + file.length + 32 > MAX_GREP_BYTES) {
        truncated = true;
        break;
      }
      const match: GrepMatch = { path: file, line: i + 1, text };
      if (opts.context > 0) {
        const before: string[] = [];
        const after: string[] = [];
        for (let b = Math.max(0, i - opts.context); b < i; b++) before.push(`${b + 1}|${lines[b].slice(0, 400)}`);
        for (let a = i + 1; a <= Math.min(lines.length - 1, i + opts.context); a++) after.push(`${a + 1}|${lines[a].slice(0, 400)}`);
        if (before.length) match.before = before;
        if (after.length) match.after = after;
      }
      matches.push(match);
      bytes += text.length + file.length + 32;
    }
  }

  return { root, pattern, matches, total: matches.length, truncated };
}

async function localGrepFallbackShell(
  hub: LocalAgents,
  agent: Agent,
  cwd: string,
  root: string,
  opts: { pattern: string; glob?: string; regex: boolean; ignoreCase: boolean; context: number; maxResults: number },
  signal: AbortSignal,
): Promise<GrepResult> {
  const windows = agent.platform === "windows";
  const esc = (s: string) => (windows ? `'${s.replaceAll("'", "''")}'` : `'${s.replaceAll("'", "'\\''")}'`);
  const flags = [
    "--json",
    "--max-filesize", "2M",
    "--max-count", String(opts.maxResults),
    ...(opts.regex ? [] : ["-F"]),
    ...(opts.ignoreCase ? ["-i"] : []),
    ...(opts.context > 0 ? ["-C", String(opts.context)] : []),
    ...(opts.glob ? ["--glob", esc(opts.glob)] : []),
    ...[...DEFAULT_IGNORE_DIRS].map((d) => `--glob ${esc(`!**/${d}/**`)}`),
  ].join(" ");
  const command = windows
    ? `rg ${flags} -e ${esc(opts.pattern)} ${esc(root)}; $LASTEXITCODE = 0`
    : `rg ${flags} -e ${esc(opts.pattern)} ${esc(root)} || true`;
  const r = await hub.request(agent, "exec", { cwd, command, timeout: 25 }, signal);
  const parsed = parseRgJsonOutput(String(r.output || ""), root, windows, opts.maxResults, opts.context);
  return { root, pattern: opts.pattern, matches: parsed.matches, total: parsed.matches.length, truncated: parsed.truncated };
}

export async function runGrep(opts: {
  cwd: string;
  path: string;
  pattern: string;
  glob?: string;
  regex?: boolean;
  /** Internal exact-selection proof: only a complete native rg JSON search is sufficient. */
  requireCompleteNative?: boolean;
  /** Only return actual native JSON prefix; never invoke a fallback scan. */
  nativePrefixOnly?:boolean;
  ignoreCase?: boolean;
  context?: number;
  maxResults?: number;
  signal: AbortSignal;
  cloud?: CloudRuntime;
  local?: { hub: LocalAgents; agent: Agent };
}): Promise<GrepResult> {
  const windows = opts.local ? opts.local.agent.platform === "windows" : process.platform === "win32";
  const root = absoluteFilePath(opts.path, windows);
  assert(typeof opts.pattern === "string" && opts.pattern.length > 0, "pattern required");
  const glob = typeof opts.glob === "string" && opts.glob.trim() ? opts.glob.trim() : undefined;
  const regex = opts.regex === true;
  const ignoreCase = opts.ignoreCase === true;
  const context = Math.max(0, Math.min(5, Number.isInteger(opts.context) ? opts.context! : 0));
  const maxResults = Math.max(1, Math.min(MAX_GREP_RESULTS, opts.maxResults ?? 60));

  if (opts.requireCompleteNative||opts.nativePrefixOnly) {
    opts.signal?.throwIfAborted();
    assert(!opts.local && !context, "Exact native search cannot use a remote/fallback or context scan");
  }

  if (opts.local) {
    const r = await opts.local.hub.request(
      opts.local.agent,
      "file",
      { op: "grep", cwd: opts.cwd, path: root, pattern: opts.pattern, glob: glob || "", regex, ignoreCase, context, maxResults },
      opts.signal,
    );
    if (r.error === "Unknown file operation") {
      return localGrepFallbackShell(opts.local.hub, opts.local.agent, opts.cwd, root, { pattern: opts.pattern, glob, regex, ignoreCase, context, maxResults }, opts.signal);
    }
    assert(!r.error, String(r.error));
    const matches = Array.isArray(r.matches) ? r.matches : [];
    return {
      root: String(r.root || root),
      pattern: opts.pattern,
      matches,
      total: typeof r.total === "number" ? r.total : matches.length,
      truncated: !!r.truncated,
    };
  }

  const st = await (opts.cloud?.fs || { stat }).stat(root);
  const execCwd = st.isDirectory() ? root : dirname(root);

  const rgArgs = [
    "--json",
    "--max-filesize", "2M",
    "--max-count", String(maxResults),
    ...rgExcludeArgs(),
  ];
  if (!regex) rgArgs.push("-F");
  if (ignoreCase) rgArgs.push("-i");
  if (context > 0) rgArgs.push("-C", String(context));
  if (glob) rgArgs.push("--glob", glob);
  rgArgs.push("-e", opts.pattern, "--", root);

  // IPC stat above may outlive the exact probe's deadline.
  if (opts.requireCompleteNative||opts.nativePrefixOnly) opts.signal?.throwIfAborted();
  const launch = opts.cloud?.launch("rg", rgArgs, isAbsolute(execCwd) ? execCwd : opts.cwd);
  if (opts.requireCompleteNative||opts.nativePrefixOnly) opts.signal?.throwIfAborted();
  const res = await runProcess("rg", rgArgs, opts.cwd, opts.signal, 25_000, launch, opts.requireCompleteNative===true||opts.nativePrefixOnly===true);
  if (!res.enoent && (res.exitCode === 0 || res.exitCode === 1)) {
    const parsed = parseRgJsonOutput(res.stdout, root, windows, maxResults, context);
    let nativeSearches: number | undefined;
    if (opts.requireCompleteNative) {
      // Ordinary exploration may tolerate partial JSON and fallback backends;
      // bypassing selection must not mistake an incomplete scan for uniqueness.
      opts.signal.throwIfAborted();
      assert(!res.stderr.trim() && !parsed.truncated && parsed.matches.length < maxResults &&
        res.stdout.length < (4 << 20), "Exact native search reached an incomplete result");
      const events = res.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
      const summary = events.at(-1);
      const hits = events.filter(e => e.type === "match");
      assert(summary?.type === "summary" && Number.isInteger(summary.data?.stats?.matched_lines) &&
        summary.data.stats.matched_lines === hits.length && hits.length === parsed.matches.length &&
        hits.every(e => typeof e.data?.path?.text === "string" && typeof e.data?.lines?.text === "string" &&
          Number.isSafeInteger(e.data?.line_number)) && Number.isSafeInteger(summary.data?.stats?.searches),
        "Exact native search lacks a complete native result summary");
      nativeSearches=summary.data.stats.searches;
    }
    let nativeComplete=false;
    if(opts.nativePrefixOnly){
      opts.signal?.throwIfAborted();
      if(res.stderr.trim())throw Error("Native prefix emitted diagnostics");
      if(!parsed.truncated&&parsed.matches.length<maxResults&&res.stdout.length<(4<<20)){
        try{
          const events=res.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line)),summary=events.at(-1),hits=events.filter(e=>e.type==="match");
          nativeComplete=summary?.type==="summary"&&summary.data?.stats?.matched_lines===hits.length&&hits.length===parsed.matches.length&&
            hits.every(e=>typeof e.data?.path?.text==="string"&&typeof e.data?.lines?.text==="string"&&Number.isSafeInteger(e.data?.line_number));
        }catch{}
      }
    }
    return { root, pattern: opts.pattern, matches: parsed.matches, total: parsed.matches.length, truncated: parsed.truncated,
      ...(nativeSearches!==undefined&&{nativeSearches}),...(nativeComplete?{nativeComplete:true as const}:{}) };
  }
  if (opts.requireCompleteNative||opts.nativePrefixOnly) throw new Error("Exact native search did not complete; use ordinary selection");
  if (!res.enoent && res.exitCode === 2 && res.stderr) {
    throw new Error(`grep error: ${res.stderr.trim().slice(0, 400)}`);
  }

  if (opts.cloud) {
    // Cloud fallback via grep -rn when rg is absent in container
    const esc = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
    const gFlags = [
      "-rnH",
      ...(regex ? ["-E"] : ["-F"]),
      ...(ignoreCase ? ["-i"] : []),
      "--exclude-dir=.git", "--exclude-dir=node_modules", "--exclude-dir=target", "--exclude-dir=dist", "--exclude-dir=build",
    ].join(" ");
    const cmd = `grep ${gFlags} -e ${esc(opts.pattern)} ${esc(root)} | head -n ${maxResults + 1} || true`;
    const sh = opts.cloud.launch("/bin/sh", ["-c", cmd], opts.cwd);
    const out = await runProcess("/bin/sh", ["-c", cmd], opts.cwd, opts.signal, 25_000, sh);
    const matches: GrepMatch[] = [];
    for (const line of out.stdout.split(/\r?\n/)) {
      const m = /^([^:]+):(\d+):(.*)$/.exec(line);
      if (!m) continue;
      if (matches.length >= maxResults) break;
      matches.push({ path: toAbsoluteResultPath(root, m[1], false), line: Number(m[2]), text: m[3].slice(0, 500) });
    }
    return { root, pattern: opts.pattern, matches, total: matches.length, truncated: out.stdout.split(/\r?\n/).filter(Boolean).length > maxResults };
  }

  return nodeGrep(root, opts.pattern, { glob, regex, ignoreCase, context, maxResults, signal: opts.signal });
}

/** Fast language-agnostic structural symbol outline for Polaris multi-file exploration. */
export function extractOutline(content: string, filePath: string, maxItems = 120): OutlineItem[] {
  const ext = extname(filePath).toLowerCase();
  const lines = content.split(/\r?\n/);
  const items: OutlineItem[] = [];
  const push = (line: number, kind: string, name: string, sig: string) => {
    if (items.length < maxItems) items.push({ line, kind, name, signature: sig.trim().slice(0, 140) });
  };

  const patterns: Array<{ exts?: string[]; re: RegExp; kind: string; group: number }> = [
    // TS / JS / Vue script
    { exts: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue"], re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*[(<]/, kind: "fn", group: 1 },
    { exts: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue"], re: /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: "class", group: 1 },
    { exts: [".ts", ".tsx", ".mts", ".cts"], re: /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/, kind: "interface", group: 1 },
    { exts: [".ts", ".tsx", ".mts", ".cts"], re: /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/, kind: "type", group: 1 },
    { exts: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue"], re: /^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/, kind: "const", group: 1 },
    { exts: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"], re: /^\s{2}(?:public\s+|private\s+|protected\s+)?(?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?::[^{]*)?\{/, kind: "method", group: 1 },
    // Go
    { exts: [".go"], re: /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*[([]/, kind: "func", group: 1 },
    { exts: [".go"], re: /^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/, kind: "type", group: 1 },
    // Rust
    { exts: [".rs"], re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/, kind: "fn", group: 1 },
    { exts: [".rs"], re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|mod)\s+([A-Za-z_]\w*)/, kind: "type", group: 1 },
    { exts: [".rs"], re: /^\s*impl(?:<[^>]*>)?\s+([A-Za-z_][\w:<> ]+?)\s*(?:for\s+([A-Za-z_][\w:<>]+))?\s*\{/, kind: "impl", group: 1 },
    // Python
    { exts: [".py"], re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/, kind: "def", group: 1 },
    { exts: [".py"], re: /^\s*class\s+([A-Za-z_]\w*)/, kind: "class", group: 1 },
    // Java / C# / C++ / Kotlin
    { exts: [".java", ".kt", ".cs", ".cpp", ".cc", ".h", ".hpp"], re: /^\s*(?:public|private|protected|internal|export)?\s*(?:static\s+)?(?:class|interface|struct|enum|record)\s+([A-Za-z_]\w*)/, kind: "type", group: 1 },
  ];

  const active = patterns.filter((p) => !p.exts || p.exts.includes(ext));
  const skipMethods = new Set(["if", "for", "while", "switch", "catch", "constructor", "return"]);

  for (let i = 0; i < lines.length && items.length < maxItems; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    for (const p of active) {
      const m = p.re.exec(line);
      if (m && m[p.group]) {
        if (p.kind === "method" && skipMethods.has(m[p.group])) continue;
        push(i + 1, p.kind, m[p.group], line);
        break;
      }
    }
  }
  return items;
}

export async function readSmallText(path: string, fs = { stat, readFile }): Promise<string | undefined> {
  try {
    const st = await fs.stat(path);
    if (!st.isFile() || st.size > MAX_SEARCH_FILE_BYTES) return undefined;
    const buf = await fs.readFile(path);
    if (buf.includes(0)) return undefined;
    return buf.toString("utf8");
  } catch {
    return undefined;
  }
}

export function formatGlobText(res: GlobResult): string {
  if (!res.files.length) {
    return `${res.root}: 未匹配到文件${res.pattern ? `（pattern: ${res.pattern}）` : ""}`;
  }
  const head = `${res.root}${res.pattern ? ` (${res.pattern})` : ""}（共 ${res.total} 项${res.truncated ? "，已截断" : ""}）`;
  return `${head}\n${res.files.join("\n")}`;
}

export function formatGrepText(res: GrepResult): string {
  if (!res.matches.length) {
    return `${res.root}: 未命中 "${res.pattern}"`;
  }
  const lines: string[] = [
    `${res.root} 搜索 "${res.pattern}"（共 ${res.total} 处命中${res.truncated ? "，已截断" : ""}）`,
  ];
  const hasContext = res.matches.some((m) => m.before?.length || m.after?.length);
  for (let i = 0; i < res.matches.length; i++) {
    const m = res.matches[i];
    if (hasContext && i > 0) lines.push("--");
    if (m.before?.length) {
      const start = m.line - m.before.length;
      m.before.forEach((b, idx) => lines.push(`${m.path}-${start + idx}-${b}`));
    }
    lines.push(`${m.path}:${m.line}: ${m.text}`);
    if (m.after?.length) {
      m.after.forEach((a, idx) => lines.push(`${m.path}-${m.line + 1 + idx}-${a}`));
    }
  }
  return lines.join("\n");
}
