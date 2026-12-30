import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import type { GitRunner } from "./git-sync-guard";

// Workspace identities never carry machine paths to an adviser. The executor, not
// command output, selects the endpoint. Historical rows can only use the task binding.
export type ShellScope = { workspace: string; cwd: string; assigned: boolean; windows: boolean };
export type GitObject = { workspace: string; commit: string; tree: string; pinned?: true };
const id=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0,24);
const cleanPath=(s:string,win:boolean)=>{
  const path=win?win32:posix;
  if (!path.isAbsolute(s) || /[\x00-\x1f]/.test(s) || s.split(win?/[/\\]/:/\//).includes("..")) return;
  const p=path.normalize(s);
  const key=(p===path.parse(p).root?p:p.replace(win?/[/\\]+$/:/\/+$/,""));
  return win ? key.replaceAll("\\","/").replace(/^[A-Z]:/,m=>m.toLowerCase()) : key;
};
type Binding={side:string;clientId?:string;cwd:string;windows:boolean};
export const scopeKey=(b:Binding,dir:string)=>id([b.side,b.side==="client"?b.clientId:"",cleanPath(dir,b.windows)]);
// Only unwrap one literal directory change. Never fold ".." across possible symlinks.
// A semicolon doesn't establish that cd succeeded and is not a check launch barrier.
const cd=/^\s*(cd(?: --)?|Set-Location(?: -LiteralPath)?)\s+(?:"([^"$\x60\r\n]+)"|'([^'\r\n]+)'|([A-Za-z0-9_.:/\\-]+))\s*(&&|;|\r?\n)\s*/i;
export function shellLocation(command:string,b:Binding) {
  const p=b.windows?win32:posix;
  const m=cd.exec(command), literal=m && (m[2]||m[3]||m[4]);
  const valid=literal && (b.windows || /^cd(?: --)?$/.test(m![1])) && !literal.split(b.windows?/[/\\]/:/\//).includes("..") && !/[~$*\x60?\x00-\x1f]/.test(literal) &&
    (b.windows || !literal.includes("\\"));
  const dir=valid ? (p.isAbsolute(literal)?literal:p.join(b.cwd,literal)) : b.cwd;
  const normalized=cleanPath(dir,b.windows), base=cleanPath(b.cwd,b.windows);
  const exact=!!base && normalized===base && (!m || !!valid);
  const inBound=base && normalized && (normalized===base || normalized.startsWith(base.replace(/\/$/,"")+"/"));
  const scope:ShellScope={workspace:scopeKey(b,b.cwd),cwd:scopeKey(b,dir),assigned:exact,windows:b.windows};
  return {scope,dir,probe:!!inBound && (!m || !!valid),inner:m && valid && m[5]==="&&"?command.slice(m[0].length):command};
}
const names=/^(?:(?:npm|pnpm|bun)(?: run)? (?:test|check|build|lint|typecheck)(?::[A-Za-z0-9_-]{1,25})?|yarn (?:test|check|build|lint|typecheck)|cargo (?:test|check|build)|go (?:test|build)|pytest|tsc|node --(?:test|check)|node --import tsx --test|(?:\.\/)?node_modules\/\.bin\/tsx --test|git diff --check)$/;
// Fixed executable+entry point and literal file arguments only. Help/version,
// code injection, shell expansions, redirections and branches are not tests.
export const NOVA_DEFAULT_GIT_CHECK = "git show --check HEAD";
const checked=(s:string)=>{
  if (s.trim() === NOVA_DEFAULT_GIT_CHECK) return NOVA_DEFAULT_GIT_CHECK;
  if (/^(?:(?:npx )?tsc --noEmit|go vet \.\/\.\.\.|(?:npx )?(?:vitest run|jest)|mvn (?:compile|test|package)|gradle (?:test|build)|make (?:test|build|check))$/.test(s.trim())) return s.trim();
  // Only the standalone transform's exit status attests to this input.
  // A pipe, echo or wrapper can instead report the exit of a later process.
  const esbuild = /^(?:(?:npx (?:--yes )?)?esbuild(?:@\d+\.\d+\.\d+)?|(?:\.\/)?node_modules\/\.bin\/esbuild) ([\w./-]+\.[cm]?[jt]sx?)(?: --(?:log-level=(?:warning|error)|format=(?:esm|cjs|iife)|outfile=\/dev\/null))*$/.exec(s.trim());
  if (esbuild && !/^(?:-|\/)/.test(esbuild[1]) && !esbuild[1].split("/").includes(".."))
    return "esbuild transform [selection " + id(esbuild[1]).slice(0,8) + "]";
  const m=/^((?:npm|pnpm|yarn|bun)(?: run)? [\w:-]+|cargo \w+|go \w+|pytest|tsc|node --(?:test|check)|node --import tsx --test|(?:\.\/)?node_modules\/\.bin\/tsx --test|git diff --check)((?: +[\w./@-]+)*)$/.exec(s.trim());
  if (!m || !names.test(m[1])) return;
  const args=m[2].trim().split(/ +/).filter(Boolean);
  if(args.some(a=>a.startsWith("-") || a.split("/").includes("..") || a.startsWith("/"))) return;
  // Never include free-form file arguments or user-chosen script identifiers.
  const label=m[1].replace(/:([\w-]+)$/,(v)=>":selection-"+id(v).slice(0,8));
  return args.length?label+" [selection "+id(args).slice(0,8)+"]":label;
};
export function checkLabel(command:string) {
  const cmds=command.split(/\s*&&\s*/);
  if (cmds.length>4) return;
  const labels=cmds.map(checked);
  return labels.every(Boolean)?labels.join(" && "):undefined;
}
// A narrow grammar for project checks in a chain workspace. Keep this out of
// checkLabel (also used to validate Nova commands). A nested check must be
// tied to actual edits, not just to some directory below the session cwd.
export function projectCheck(loc: ReturnType<typeof shellLocation>, binding: Binding, edits: ReadonlySet<string>) {
  if (binding.windows || !loc.probe || !edits.size || edits.size > 10 || loc.inner.length > 4096) return;
  const command = loc.inner.trim().replace(/^(?:TMPDIR=\/tmp +)?(?:timeout +[1-9]\d{0,3}s? +)?/, "");
  const literal = (path: string) => /^[\w./-]+$/.test(path) && !path.startsWith("-") && !path.split("/").includes("..");
  const relative = (path: string) => posix.relative(binding.cwd, posix.resolve(loc.dir, path));
  const cwd = relative(".");
  const inCwd = (path: string) => !cwd || path.startsWith(cwd + "/");
  const check = /^npm(?: +--prefix +([\w./-]+))? +run +check$/.exec(command);
  if (check) {
    const project = check[1] || ".";
    if (!literal(project)) return;
    const dir = relative(project);
    if (!dir.startsWith("..") && [...edits].every(path => inCwd(path) && (!dir || path.startsWith(dir + "/"))))
      return {label:"npm run check", paths:[...edits]};
    return;
  }
  const tsx = /^(npx +tsx|(?:[\w./-]+\/)?node_modules\/\.bin\/tsx) +--test +([\w./-]+\.[cm]?[jt]sx?)$/.exec(command);
  if (!tsx || !literal(tsx[2])) return;
  const path = relative(tsx[2]);
  if (!inCwd(path) || !edits.has(path)) return;
  const bin = tsx[1];
  if (!bin.startsWith("npx ")) {
    if (!literal(bin)) return;
    const project = relative(bin.slice(0, -"node_modules/.bin/tsx".length) || ".");
    if (project && !path.startsWith(project + "/")) return;
  }
  return {label:"tsx --test [selection "+id(path).slice(0,8)+"]", paths:[path]};
}

// This is deliberately a small *positive* grammar, not the workspace lock's
// permissive mutation blacklist. Unknown programs, option sinks and shell
// expansion cannot be declared non-mutating merely because they have a read-like name.
// Only this exact literal immutable read creates pinned proof, not a branch,
// moving SHA alias, shell pipeline, current HEAD or alleged stdout identity.
export function pinnedGitRead(command:string) {
  const match = /^\s*git\s+(?:rev-parse\s+--verify\s+|cat-file\s+-e\s+)(["']?)([a-f0-9]{40}|[a-f0-9]{64})\^\{commit\}\1\s*$/i.exec(command);
  return match?.[2].toLowerCase();
}
// Treat attempts to substantiate an exact Git object as typed-only evidence,
// even when an untrusted shell command wraps one (e.g. with cd or git -C).
export function isPinnedGitAttempt(command:string) {
  return /\bgit\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)?(?:rev-parse\s+--verify\s+|cat-file\s+-e\s+)["']?[a-f0-9]{40}(?:[a-f0-9]{24})?\^\{commit\}/i.test(command);
}
export function passiveInspection(command:string,windows:boolean) {
  // The one allowed redirection is a literal POSIX stderr sink; never strip
  // a redirect to an ordinary path, a quoted expansion, or an arbitrary fallback.
  if (pinnedGitRead(command)) return true;
  if (windows || command.length>8192) return false;
  const stripped=command.replace(/ +2>\/dev\/null(?=\s*(?:\|\|\s+true\s*$|;|$))/g,"").replace(/\s*\|\|\s+true\s*$/,"");
  if (!/^[\w\s./:@+="'%;,{}^&-]+$/u.test(stripped)) return false;
  return stripped.trim().split(/\s*(?:&&|;|\r?\n)\s*/).filter(Boolean).every(part=>{
    if (/[&]/.test(part)) return false;
    const argv=part.trim().split(/\s+/);
    switch(argv[0]){
      case "cd": return argv.length===2 && /^[\w./-]+$/.test(argv[1]);
      case "echo": return true;
      case "pwd": return argv.length===1;
      case "cat":case "sha256sum":case "wc": return argv.length>1 && argv.slice(1).every(s=>/^[\w./-]+$/.test(s) && !s.startsWith("-"));
      case "git":return argv[1]==="rev-parse" && argv.length>2 && argv.slice(2).every(s=>/^(?:HEAD(?:~\d{1,3}|\^\{tree\})?|[0-9a-f]{7,64}|--short|--show-toplevel)$/.test(s));
      default:return false;
    }
  });
}
export async function observeGit(b:Binding,command:string,run:GitRunner):Promise<GitObject|undefined>{
  const loc=shellLocation(command,b);
  const pinned = pinnedGitRead(loc.inner);
  // Only sample an already requested read. Exact object IDs are local and
  // never trigger a checkout, remote fetch, lazy fetch or replacement object.
  if (!loc.probe || (!pinned && !/(?:^|[;&\n])\s*git\s+rev-parse\s+(?:--short\s+)?HEAD\b/.test(command))) return;
  try{
    const rev=pinned || "HEAD";
    const got=await run(loc.dir,["--no-lazy-fetch","--no-replace-objects","rev-parse","--show-toplevel",pinned ? rev+"^{commit}" : "HEAD",rev+"^{tree}"],{timeoutMs:1500});
    if (!got.ok || got.stdout.length>2048) return;
    const lines=got.stdout.trimEnd().split(/\r?\n/);
    if(lines.length!==3 || !cleanPath(lines[0],b.windows) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(lines[1]) ||
       lines[2].length!==lines[1].length || !/^[a-f0-9]+$/.test(lines[2])) return;
    if (pinned && pinned!==lines[1]) return;
    return {workspace:scopeKey(b,lines[0]),commit:lines[1],tree:lines[2],...(pinned ? {pinned:true as const} : {})};
  }catch{return;}
}

// Only a clean, tracked checkout can bridge opaque executions. The caller
// resolves the directory on the bound endpoint first. Never parse worker logs
// for a commit or assume that HEAD alone describes the working files.
export async function cleanCheckoutKey(b: Binding, dir: string, paths: string[], run: GitRunner,
    absent: ReadonlySet<string> = new Set()) {
  const p = b.windows ? win32 : posix;
  const root = cleanPath(b.cwd, b.windows);
  const within = (base: string, child: string) => child === base || child.startsWith(base.replace(/\/$/, "") + "/");
  const start = cleanPath(dir, b.windows);
  if (!root || !start || !within(root, start) || !paths.length || paths.length > 10) return;
  const options = ["--no-optional-locks", "--no-lazy-fetch", "--no-replace-objects", "--literal-pathspecs",
    "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"];
  const read = async (args: string[]) => {
    const result = await run(dir, [...options, ...args], { timeoutMs: 2000 });
    if (result.ok && !result.stderr && result.stdout.length < 16384) return result.stdout.replace(/\r\n/g, "\n").trimEnd();
  };
  const repo = await read(["rev-parse", "--show-toplevel", "HEAD", "HEAD^{tree}"]);
  const [top, commit, tree, ...rest] = repo?.split("\n") || [];
  const base = top && cleanPath(top, b.windows);
  if (!base || !within(root, base) || !within(base, start) || rest.length ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || !/^[a-f0-9]+$/.test(tree) || tree.length !== commit.length) return;
  const files: string[] = [], present: string[] = [];
  for (const path of paths) {
    if (p.isAbsolute(path) || path.split(/[/\\]/).some(part => !part || part.startsWith("."))) return;
    const file = cleanPath(p.resolve(b.cwd, path), b.windows);
    if (!file || !within(base, file)) return;
    const relative = p.relative(base, file).replaceAll("\\","/");
    files.push(relative);
    if (!absent.has(path)) present.push(relative);
  }
  if (!present.length) return;
  const [tracked, status] = await Promise.all([
    read(["-c", "core.quotePath=false", "ls-files", "--full-name", "-v", "--stage", "--", ...files.map(f => p.join(base, f))]),
    read(["status", "--porcelain=v2", "--branch", "--no-ahead-behind", "--untracked-files=all", "--ignore-submodules=none"]),
  ]);
  // Query ALL historical paths. A confirmed absent scratch file must also
  // be absent from the index, including sparse/assume-unchanged entries.
  // H excludes assume-unchanged and skip-worktree entries. Reject missing,
  // untracked, symlinked, conflicted and partially returned path sets.
  const names = tracked?.split("\n").map(row => /^H 100(?:644|755) [a-f0-9]{40,64} 0\t(.+)$/.exec(row)?.[1]);
  if (!names || names.length !== present.length || present.some(f => !names.includes(f))) return;
  const lines = status?.split("\n");
  if (!lines || lines[0] !== "# branch.oid " + commit || !lines[1]?.startsWith("# branch.head ") ||
      lines.some(line => !/^# branch\.(?:oid|head|upstream|ab) /.test(line))) return;
  return id([scopeKey(b,b.cwd), scopeKey(b,base), commit, tree, lines[1], tracked]);
}

