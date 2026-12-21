import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";
import { botWorkspaceRel, chainWorkspaceRel, cloudFor, within } from "./cloud";
import type { Task } from "./employee";
import type { Store } from "./store";
import type { ExternalMcpRecord } from "./external-mcp";
import { checkLabel, NOVA_DEFAULT_GIT_CHECK } from "./coding-receipt-scope";

const exec = promisify(execFile);
export const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
export type Grant = {
  configId: string;
  employeeId: string;
  repo: string;
  root: string;
  actions: string[];
  checks?: string[];
  autoSource?: string;
  autoTaskId?: string;
};
function grantRows(): unknown[] | undefined {
  try {
    const rows = JSON.parse(process.env.VEGA_NOVA_GRANTS || "[]");
    return Array.isArray(rows) ? rows : undefined;
  } catch { return; }
}
function isGrant(value: unknown): value is Grant {
  const g = value as Grant | undefined;
  return !!g && typeof g.configId === "string" && typeof g.employeeId === "string" &&
    typeof g.repo === "string" && Array.isArray(g.actions);
}

export const DEFAULT_NOVA_CHECK = NOVA_DEFAULT_GIT_CHECK;

export type DetectedGitInfo = { repo?: string; branch?: string; ref?: string; sha?: string };

/** Strip embedded HTTP credentials and reject control characters or server-local paths. */
export function sanitizeRepoUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500 || /[\r\n\0]/.test(trimmed)) return undefined;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      u.username = "";
      u.password = "";
      u.search = "";
      u.hash = "";
      return u.href;
    } catch {
      return undefined;
    }
  }
  if (/^git@[a-zA-Z0-9.-]+:[a-zA-Z0-9_./-]+$/.test(trimmed)) return trimmed;
  return undefined;
}

/**
 * Best-effort, read-only Git context detection for a task directory.
 * Never throws and never exposes server-local paths or credentials.
 */
export async function detectGitInfo(ownerId: string, cwd?: string): Promise<DetectedGitInfo> {
  if (!cwd || !isAbsolute(cwd)) return {};
  const cloud = cloudFor({ ownerId });
  if (cloud) {
    try {
      const root = await cloud.rootCwd();
      if (!within(root, cwd)) return {};
    } catch {
      return {};
    }
  }
  const runGit = async (args: string[]) => {
    const flags = [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.attributesFile=/dev/null",
      ...args,
    ];
    const vars = {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
    };
    const launched = cloud?.launch("/usr/bin/git", flags, cwd, vars) || {
      command: "git",
      args: flags,
      cwd,
      env: { PATH: process.env.PATH, ...vars },
    };
    const { stdout } = await exec(launched.command, launched.args, {
      cwd: launched.cwd,
      env: launched.env,
      encoding: "utf8",
      timeout: 3000,
      maxBuffer: 64 * 1024,
    });
    return stdout.trim();
  };
  const info: DetectedGitInfo = {};
  try {
    const toplevel = await runGit(["rev-parse", "--show-toplevel"]);
    if (!toplevel) return {};
    if (!cloud && (within(process.cwd(), toplevel) || within(toplevel, process.cwd()))) return {};
  } catch {
    return {};
  }
  try {
    const origin = await runGit(["remote", "get-url", "origin"]);
    const repo = sanitizeRepoUrl(origin);
    if (repo) info.repo = repo;
  } catch { /* Non-git dir or no remote origin is normal. */ }
  try {
    const branch = await runGit(["symbolic-ref", "--short", "HEAD"]);
    if (branch && /^[a-zA-Z0-9._/-]{1,200}$/.test(branch) && !branch.includes("..")) {
      info.branch = branch;
      info.ref = "refs/heads/" + branch;
    }
  } catch { /* Detached HEAD or non-git dir is normal. */ }
  try {
    const sha = await runGit(["rev-parse", "--verify", "HEAD"]);
    if (fullSha(sha)) info.sha = sha;
  } catch { /* Empty repo or non-git dir is normal. */ }
  return info;
}

function defaultPath(profile?: {cwd?: string; executionCwds?: Record<string, string>}) {
  return profile?.executionCwds?.server || profile?.cwd;
}

export function explicitNovaGrant(record: ExternalMcpRecord, employeeId: string): Grant | undefined {
  ensure(record.enabled && record.tokenHash && record.employees.includes(employeeId), "未授权该连接或目标");
  const rows = grantRows();
  ensure(rows && rows.every(x => x && typeof (x as Grant).configId === "string"), "交接授权配置无效");
  const scoped = rows.filter(x => (x as Grant).configId === record.id);
  if (!scoped.length) return;
  ensure(scoped.every(isGrant), "交接授权配置无效");
  const matches = scoped.filter(g => g.employeeId === employeeId);
  ensure(matches.length === 1, "未授权该连接或目标");
  const {autoSource: _internal, autoTaskId: _internalTask, ...grant} = matches[0];
  return grant;
}
export type NovaRepoScope = {repo?:string; source?:string; sourceTaskId?:string; task?:Task};
export async function effectiveNovaGrant(store: Store, record: ExternalMcpRecord, employeeId: string, wanted:NovaRepoScope = {}): Promise<Grant> {
  const explicit = explicitNovaGrant(record,employeeId);
  if (explicit) {
    ensure(!wanted.repo || wanted.repo===explicit.repo, "当前仓库不在此对象的交接授权范围内");
    return explicit;
  }

  type Profile = { id?: string; ownerId?: string; cwd?: string; executionCwds?: Record<string, string> };
  const profile = employeeId === "default" ? await store.get<Profile>("employee", {})
    : await store.object<Profile>("employee", employeeId);
  const user = await store.one("SELECT id,role FROM web_users WHERE id=? AND disabled=0", record.ownerId);
  ensure(user && profile?.ownerId === record.ownerId, "仅支持本人所属目标");
  const selected = defaultPath(profile);
  const missing = "此 Bot 没有可确认归属的独立 Git 仓库。请使用其已有私有 Git 工作区，或先在正常 Bot 工作区中准备仓库";
  ensure(selected && isAbsolute(selected), missing);
  const cloud = cloudFor({ownerId: record.ownerId}), io = cloud?.fs || fs;
  const source = await io.realpath(selected).catch(() => undefined);
  ensure(source && source === resolve(selected), missing);
  if (cloud) {
    const root = join(await cloud.rootCwd(), botWorkspaceRel(employeeId));
    ensure(within(root, source), missing);
  } else {
    // Without account filesystem isolation, arbitrary profile.cwd is not ownership proof.
    // Only a server with one account (the actual administrator) can infer this binding.
    const users = await store.all("SELECT id,role FROM web_users LIMIT 2");
    ensure(users.length === 1 && user.role === "admin" && !within(process.cwd(), source) && !within(source, process.cwd()), missing);
    const profiles = await store.objects<Profile>("employee");
    profiles.push({ ...(await store.get<Profile>("employee", {})), id: "default" });
    for (const other of profiles) {
      const path = defaultPath(other);
      if (other.id === employeeId || !path || !isAbsolute(path)) continue;
      const real = await io.realpath(path).catch(() => undefined);
      ensure(!real || (!within(real, source) && !within(source, real)), missing);
    }
  }
  const resolveGrant = async (cwd:string, taskId?:string):Promise<Grant|undefined> => {
    if (wanted.source && wanted.source!==cwd) return;
    const grant: Grant = { configId: record.id, employeeId, repo:"", root:cwd, autoSource:cwd,
      ...(taskId && {autoTaskId:taskId}), actions:user.role==="viewer" ? ["read"] : ["read","verify","take"],
      checks:[DEFAULT_NOVA_CHECK] };
    try { grant.repo=await workspace(record.ownerId,grant).discover(); }
    catch { return; } // Raw filesystem errors, especially ENOENT, are not wire data.
    return !wanted.repo || grant.repo===wanted.repo ? grant : undefined;
  };
  const taskGrant = async (id:string) => {
    if (!cloud) return;
    const row=await store.employeeTask(id);
    const t=row?.task as Task|undefined;
    if (!t || row?.employee!==employeeId || t.employeeId!==employeeId ||
        t.owner?.token!==record.ownerId || !t.workSession || !t.workspaceId || t.group || t.schedule ||
        t.scheduleTemplateId || t.spawnedFromScheduleTemplateId || t.novaVerify || t.computerSession ||
        t.execution?.localAgent || t.execution?.localBrowser || !isAbsolute(t.cwd)) return;
    const session=await store.session(t.workSession).catch(()=>undefined);
    if (!session || session.ownerId!==record.ownerId || session.employeeId!==employeeId || session.taskId!==t.id ||
        session.cwd!==t.cwd || session.localAgent || session.localBrowser || session.relayComputer || session.phaseRole || session.readOnly) return;
    const root=join(await cloud.rootCwd(),chainWorkspaceRel(employeeId,t.workspaceId));
    const actual=await io.realpath(t.cwd).catch(()=>undefined);
    if (!actual || actual!==t.cwd || !within(root,actual)) return;
    return resolveGrant(actual,t.id);
  };
  if (wanted.sourceTaskId) {
    const pinned=await taskGrant(wanted.sourceTaskId);
    ensure(pinned,missing);
    return pinned;
  }
  if (wanted.task && wanted.task.cwd!==source && !wanted.task.novaVerify) {
    const task=await taskGrant(wanted.task.id);
    ensure(task,missing);
    return task;
  }
  const profileGrant=await resolveGrant(source);
  if (profileGrant) return profileGrant;
  if (cloud && !wanted.source && !wanted.task) {
    // Bounded indexed metadata, not a recursive scan of the tenant directory.
    const recent=await store.all("SELECT id FROM employee_tasks WHERE employee=? AND group_id IS NULL ORDER BY created DESC,seq DESC LIMIT 32",employeeId);
    const byOrigin=new Map<string,Grant>();
    for (let i=0;i<recent.length;i+=4) {
      const found=await Promise.all(recent.slice(i,i+4).map(row=>taskGrant(String(row.id)).catch(()=>undefined)));
      for (const match of found) if (match && !byOrigin.has(match.repo)) byOrigin.set(match.repo,match);
      if (wanted.repo && byOrigin.has(wanted.repo)) return byOrigin.get(wanted.repo)!;
      if (byOrigin.size>1) break;
    }
    ensure(byOrigin.size<2,"此 Bot 有多个 Git 仓库，请明确当前仓库重试");
    if (byOrigin.size===1) return byOrigin.values().next().value!;
  }
  throw Error(missing);

}

export function sameNovaGrant(a: Grant, b: Grant) {
  return a.configId === b.configId && a.employeeId === b.employeeId && a.repo === b.repo &&
    a.root === b.root && a.autoSource === b.autoSource && a.autoTaskId===b.autoTaskId;
}
export function requiredChecks(grant: Grant) {
  if (grant.autoSource) return [DEFAULT_NOVA_CHECK];
  ensure(
    Array.isArray(grant.checks) &&
      grant.checks.length > 0 &&
      grant.checks.length <= 10 &&
      grant.checks.every(
        (s) => typeof s === "string" && s.length <= 240 && /^[a-zA-Z0-9][a-zA-Z0-9 ._:/@-]*$/.test(s) && !!checkLabel(s) && !s.includes(".."),
      ),
    "此仓库未配置有效的验收命令",
  );
  return grant.checks;
}
export const checkKey = (t: Task, command: string) => hash(JSON.stringify([t.id,t.novaVerify.scope,t.novaVerify.fingerprint,command]));
export async function beforeVerification(store: Store, owner: string, employeeId: string, task: Task) {
  const v = task.novaVerify;
  const rows = grantRows();
  const configId: string | undefined = v.configId || rows?.filter(isGrant).find(
    g => g.employeeId === employeeId && hash(JSON.stringify([g.configId, owner, employeeId, g.repo])) === v.scope,
  )?.configId;
  ensure(configId, "送验授权已失效");
  const record=await ensureNovaCredential(store,owner,employeeId,configId,v.credentialVersion,v.groupId);
  const grant = await effectiveNovaGrant(store, record, employeeId,
    {repo:v.repo,source:v.autoSource,sourceTaskId:v.autoTaskId});
  ensure(
    hash(JSON.stringify([grant.configId,owner,employeeId,grant.repo,...(v.groupId?[v.groupId]:[])]))===v.scope &&
      grant.autoSource === v.autoSource &&
      grant.actions.includes("read") && grant.actions.includes("verify") &&
      JSON.stringify(requiredChecks(grant)) === JSON.stringify(v.checks) &&
      !task.execution?.localAgent && !task.execution?.localBrowser && !task.novaTaken,
    "验收权限、命令或执行环境已改变",
  );
  await workspace(owner, grant).check(task.cwd, v.sha, v.tree);
  return grant;
}
export async function novaRecordForAudience(store:Store,record:ExternalMcpRecord,owner:string,employeeId:string,groupId?:string) {
  if (!groupId) return record;
  const group=record.groups.includes(groupId) && await store.object<{users:string[];employees:{id:string;ownerId:string}[]}>("group",groupId);
  ensure(group && group.users.includes(owner) && group.employees.some(e=>e.id===employeeId && e.ownerId===owner),
    "群聊授权或验证者成员资格已改变");
  return {...record,employees:[...new Set([...record.employees,employeeId])]};
}
export async function ensureNovaCredential(store: Store, owner: string, employeeId: string, configId: string, version: string, groupId?:string) {
  ensure(await store.one("SELECT 1 AS ok FROM web_users WHERE id=? AND disabled=0 AND role IN ('admin','operator')", owner),
    "送验账户不可用");
  const record = await store.object<ExternalMcpRecord>("external-mcp", configId);
  ensure(record?.enabled && record.tokenHash && record.ownerId === owner &&
    hash("nova-grant-generation:" + record.tokenHash) === version, "送验连接已失效或重新签发");
  const scoped=await novaRecordForAudience(store,record,owner,employeeId,groupId);
  ensure(scoped.employees.includes(employeeId),"未授权该连接或目标");
  return scoped;
}
export const fullSha = (s: string) => /^[a-f0-9]{40}$/.test(s);
export const fullRef = (s: string) => /^refs\/heads\/[a-zA-Z0-9][a-zA-Z0-9_./-]{0,200}$/.test(s) && !s.includes("..");
export function ensure(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message);
}
// The client never chooses a server path, Git transport, command, or repository URL.
export function workspace(ownerId: string, grant: Grant) {
  const cloud = cloudFor({ ownerId }),
    io = cloud?.fs || fs;
  const repo = grant.repo;
  const implicit = grant.autoSource;
  const isolatedGit = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1" };
  const validRepo = async (value: string) => {
    const hosted = (implicit ? /^https:\/\//.test(value) : /^(https:\/\/|git@)/.test(value)) &&
      /^(https:\/\/|git@)[a-zA-Z0-9.-]+[/:][a-zA-Z0-9_./-]+$/.test(value) &&
      (!implicit || ["github.com","gitlab.com","bitbucket.org","codeberg.org"].includes(new URL(value).hostname));
    const local = isAbsolute(value) && !cloud && (!implicit ||
      value !== implicit && within(implicit, value) && !within(join(implicit, ".git"), value) &&
      await io.realpath(value).catch(() => undefined) === value);
    ensure(hosted || local, "仓库未授权、使用了凭据，或不在本 Bot 的 Git 工作区");
  };
  const scratch = implicit && join(implicit, ".git", "vega-nova");
  const root = async () => {
    if (scratch) {
      if (cloud) return cloud.ensureDir(relative(await cloud.rootCwd(), scratch));
      await io.mkdir(scratch, {mode: 0o700}).catch(e => { if (e.code !== "EEXIST") throw e; });
      ensure((await io.lstat(scratch)).isDirectory() && await io.realpath(scratch) === scratch, "验收暂存目录不安全");
      return scratch;
    }
    if (cloud) return cloud.rootCwd();
    ensure(isAbsolute(grant.root || ""), "需要配置独立工作区根目录");
    return io.realpath(grant.root);
  };
  const tempDir = async (prefix: string) => cloud
    ? cloud.ensureDir(implicit ? join(relative(await cloud.rootCwd(), await root()), prefix + randomUUID()) : prefix + randomUUID())
    : io.mkdtemp(join(await root(), prefix));
  const git = async (cwd: string, args: string[], env: Record<string, string> = {}, signal?: AbortSignal) => {
    const flags = [
      "--no-replace-objects",
      "-c",
      "core.attributesFile=/dev/null",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "protocol.ext.allow=never",
      "-c",
      "diff.external=",
      "-c",
      "fetch.recurseSubmodules=false",
      ...(implicit ? ["-c","credential.helper=","-c","http.followRedirects=false","-c","protocol.ext.allow=never"] : []),
      ...args,
    ];
    const remoteOperation = ["ls-remote","fetch"].includes(args[0]);
    const vars = { ...((implicit || !remoteOperation) && isolatedGit),
      ...(implicit && {HOME:"/dev/null", XDG_CONFIG_HOME:"/dev/null"}), ...env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
    // A tenant's ~/.local/bin or ~/.netrc must not alter implicit Git operations.
    const run = cloud?.launch(implicit ? "/usr/bin/git" : "git", flags, cwd, vars) || {
      command: "git",
      args: flags,
      cwd,
      env: { PATH: process.env.PATH, ...(!implicit && {HOME: process.env.HOME, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK}), ...vars },
    };
    try {
      const { stdout } = await exec(run.command, run.args, {
        cwd: run.cwd,
        env: run.env,
        encoding: "buffer",
        timeout: 90000,
        signal,
        maxBuffer: 1024 * 1024,
      });
      return stdout;
    } catch {
      throw Error("无法执行 Git " + args[0] + "，请检查授权、分支、版本和文件大小");
    }
  };
  const read = async (cwd: string, ...args: string[]) => (await git(cwd, args)).toString().trim();
  const checkPath = async (cwd: string, discover = false) => {
    const actual = await io.realpath(cwd);
    if (implicit) ensure(actual === cwd && (actual === implicit || !!scratch && /^nova-[a-zA-Z0-9-]+$/.test(relative(scratch, actual))),
      "仅支持本 Bot 的原仓库或对应送验工作区");
    else {
      const rel = relative(await root(), actual);
      ensure(rel && !rel.startsWith("..") && !isAbsolute(rel), "仅支持授权工作区内的独立任务目录");
    }
    ensure(
      (await io.lstat(join(actual, ".git"))).isDirectory(),
      "需要独立 Git 仓库根目录",
    );
    // A task controls its clone. Before repository discovery, read ONLY its literal
    // config (without includes); ordinary preview must never run a clone-supplied
    // helper, filter, custom SSH command or credential program.
    const meta = join(actual,".git");
    const cfg = await io.lstat(join(meta,"config"));
    ensure(cfg.isFile() && cfg.size < 64*1024, "不支持此仓库配置");
    const entries = (await git(actual,["config","--file",join(meta,"config"),"--no-includes","--null","--list"])).toString().split("\0").filter(Boolean);
    let urls=0, origin = "";
    for(const row of entries){
      const cut=row.indexOf("\n"),key=row.slice(0,cut),value=row.slice(cut+1);
      const ok =
        key==="remote.origin.url" ? (++urls===1 && !!(origin = value) && (discover || value===repo)) :
        key==="remote.origin.pushurl" ? value==="disabled://verification" :
        key==="remote.origin.fetch" ? value==="+refs/heads/*:refs/remotes/origin/*" :
        key==="core.repositoryformatversion" ? value==="0" :
        key==="core.bare" ? value==="false" :
        /^core\.(?:filemode|logallrefupdates|ignorecase|precomposeunicode|symlinks)$/.test(key) ? /^(?:true|false)$/i.test(value) :
        /^branch\.[a-zA-Z0-9_./-]+\.(?:remote|merge|vscode-merge-base)$/.test(key) ||
        /^(?:user\.(?:name|email)|remote\.origin\.tagopt)$/.test(key);
      ensure(cut>0 && ok, "不支持自定义 Git 配置的工作区");
    }
    ensure(urls===1 && (await read(actual,"rev-parse","--show-toplevel"))===actual,"需要授权仓库根目录");
    await validRepo(origin);
    ensure((await read(actual, "remote", "get-url", "origin")) === origin, "仓库与授权 origin 不匹配");
    return origin;
  };
  const check = async (cwd: string, sha: string, tree: string) => {
    await checkPath(cwd);
    ensure(
      (await read(cwd, "rev-parse", "HEAD")) === sha &&
        (await read(cwd, "rev-parse", "HEAD^{tree}")) === tree &&
        !(await read(cwd, "status", "--porcelain", "--untracked-files=all")),
      "候选版本或文件已变化，不能认定通过",
    );
  };
  async function checkout(ref: string, sha: string, tree: string) {
    ensure(fullRef(ref) && fullSha(sha) && fullSha(tree), "需要完整分支引用及 commit/tree SHA");
    await validRepo(repo);
    const cwd = await tempDir("nova-");
    try {
      await git(cwd, ["init", "-q"]);
      await git(cwd, ["remote", "add", "origin", repo]);
      await git(cwd, ["fetch", "--no-tags", implicit ? "--depth=2" : "--depth=1", "origin", ref]);
      ensure((await read(cwd, "rev-parse", "FETCH_HEAD")) === sha, "远端版本不一致，请重新送验");
      await git(cwd, ["checkout", "--detach", sha]);
      await check(cwd, sha, tree);
      // A verification checkout has no push destination.
      await git(cwd, ["remote", "set-url", "--push", "origin", "disabled://verification"]);
      return cwd;
    } catch (e) {
      if (cloud) await cloud.removeDir(cwd).catch(() => {});
      else await fs.rm(cwd, { recursive: true, force: true }).catch(() => {});
      throw e;
    }
  }
  async function snapshot(t: Task) {
    const cwd = t.cwd;
    await checkPath(cwd);
    const sha = await read(cwd, "rev-parse", "HEAD");
    const ref = t.novaVerify?.ref || (await read(cwd, "symbolic-ref", "-q", "HEAD"));
    ensure(fullSha(sha) && fullRef(ref), "缺少可获取的分支和已提交版本");
    ensure(
      (await read(cwd, "ls-remote", "--refs", "origin", ref)) === sha + "\t" + ref,
      "远端没有对应的基准提交，请先发布或恢复该分支",
    );
    const tree = await read(cwd, "rev-parse", "HEAD^{tree}");
    ensure(!(await read(cwd, "ls-files", "-u")), "存在未解决的合并冲突");
    const status = (await git(cwd, ["status", "--porcelain=v1", "--no-renames", "-z", "--untracked-files=all"]))
      .toString()
      .split("\0")
      .filter(Boolean);
    ensure(
      !status.some((row) => row[0] !== " " && row[0] !== "?" && row[1] !== " "),
      "文件部分暂存，不能无损交接，请先整理",
    );
    // A private index captures staged + unstaged changes and new, non-ignored files.
    // git add writes objects even when the index is private. Keep *all* candidate
    // blobs, including rejected paths/content, outside the task clone.
    const tmp = await tempDir("nova-preview-");
    const objects = join(cwd,".git","objects");
    const env = { GIT_INDEX_FILE:join(tmp,"index"), GIT_OBJECT_DIRECTORY:join(tmp,"objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES:objects };
    try {
      ensure(!objects.includes(delimiter) && (await io.lstat(objects)).isDirectory(),"不支持该工作区对象目录");
      await io.mkdir(env.GIT_OBJECT_DIRECTORY,{mode:0o700});
      await git(cwd, ["read-tree", sha], env);
      const changed = (await git(cwd, ["ls-files", "-z", "-m", "-d", "-o", "--exclude-standard"], env))
        .toString()
        .split("\0")
        .filter(Boolean);
      ensure(changed.length <= 200, "交接文件过多，请先整理");
      for (const path of changed) {
        ensure(
          !path
            .split("/")
            .some((seg) =>
              /^(?:\.env.*|\.ssh|\.npmrc|\.netrc|\.gitmodules|id_rsa|id_ed25519|.*(?:secret|credential|token|password).*|.*\.(?:key|pem|p12|pfx))$/i.test(
                seg,
              ),
            ) && !/[\x00-\x1f\\\uFFFD]/.test(path),
          "包含敏感或不安全的路径，无法交接",
        );
        const st = await io.lstat(join(cwd, path)).catch((e) => {
          if (e.code !== "ENOENT") throw e;
        });
        if (st) ensure(st.isFile() && st.size < 512 * 1024, "不支持链接、子模块或过大文件");
      }
      if (changed.length) await git(cwd, ["add", "-A", "--", "."], env);
      const patch = await git(
        cwd,
        ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--cached", "--binary", sha],
        env,
      );
      ensure(
        Buffer.from(patch.toString("utf8")).equals(patch) &&
          patch.length <= 512 * 1024 &&
          !/GIT binary patch|^(?:new file mode|deleted file mode|new mode|old mode) (?:120|160)|PRIVATE KEY|Bearer\s+\S{10}|https?:\/\/[^/\s]+@|(?:api[_-]?key|password|token|secret)["']?\s*[:=]\s*["']?\S{6}|(?:gh[pousr]_|sk-|vmcp_)[\w-]{12}/im.test(
            patch.toString(),
          ),
        "补丁过大、非文本或可能包含凭据",
      );
      const resultTree = (await git(cwd, ["write-tree"], env)).toString().trim();
      const files = (await git(cwd, ["diff", "--cached", "--no-renames", "--name-only", "-z", sha], env))
        .toString()
        .split("\0")
        .filter(Boolean);
      ensure(
        files.every((p) => changed.includes(p)),
        "生成补丁期间工作区变化，请刷新",
      );
      const meta = { repo, ref, sha, tree, resultTree, files, bytes: patch.length, digest: hash(patch) };
      const revision = hash(
        JSON.stringify([t.id, t.status, t.revision, t.planRevision, t.summary, t.waiting, t.checkpoint, meta]),
      );
      return { ...meta, revision, patch: patch.toString("base64") };
    } finally {
      if (cloud) await cloud.removeDir(tmp); else await fs.rm(tmp,{recursive:true,force:true});
    }
  }
  const defaultCheck = async (cwd: string, signal: AbortSignal) => {
    ensure(implicit, "仅可使用服务器内置验收");
    await checkPath(cwd);
    signal.throwIfAborted();
    await git(cwd, ["show","--check","--format=","--diff-merges=first-parent","--no-ext-diff","--no-textconv","HEAD"], {}, signal);
  };
  const discardCheckout = async (cwd: string) => {
    const parent = await root();
    ensure(/^nova-[a-zA-Z0-9-]+$/.test(relative(parent, cwd)) &&
      (await io.lstat(cwd)).isDirectory() && await io.realpath(cwd) === cwd, "不是本次验收检出目录");
    if (cloud) await cloud.removeDir(cwd); else await io.rm(cwd, {recursive:true, force:true});
  };
  return { checkout, check, checkPath, snapshot, defaultCheck, discardCheckout,
    discover: () => { ensure(implicit, "缺少 Bot 工作区"); return checkPath(implicit, true); } };
}
