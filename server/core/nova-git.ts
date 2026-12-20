import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { delimiter, isAbsolute, join, relative } from "node:path";
import { cloudFor } from "./cloud";
import type { Task } from "./employee";
import type { Store } from "./store";
import type { ExternalMcpRecord } from "./external-mcp";
import { checkLabel } from "./coding-receipt-scope";

const exec = promisify(execFile);
export const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
export type Grant = {
  configId: string;
  employeeId: string;
  repo: string;
  root: string;
  actions: string[];
  checks?: string[];
};
export function configuredGrants(): Grant[] {
  try {
    const rows = JSON.parse(process.env.VEGA_NOVA_GRANTS || "[]");
    return Array.isArray(rows)
      ? rows.filter(
          (g) =>
            g &&
            typeof g.configId === "string" &&
            typeof g.employeeId === "string" &&
            typeof g.repo === "string" &&
            Array.isArray(g.actions),
        )
      : [];
  } catch {
    return [];
  }
}
export function requiredChecks(grant: Grant) {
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
  const matches = configuredGrants().filter(
    (g) => g.employeeId === employeeId && hash(JSON.stringify([g.configId, owner, employeeId, g.repo])) === v.scope,
  );
  const grant = matches[0];
  ensure(
    matches.length === 1 &&
      grant.actions.includes("read") &&
      grant.actions.includes("verify") &&
      JSON.stringify(requiredChecks(grant)) === JSON.stringify(v.checks) &&
      !task.execution?.localAgent &&
      !task.execution?.localBrowser &&
      !task.novaTaken,
    "验收权限、命令或执行环境已改变",
  );
  ensure(await store.one("SELECT 1 AS ok FROM web_users WHERE id=? AND disabled=0 AND role IN ('admin','operator')",owner),
    "送验账户不可用");
  const record = await store.object<ExternalMcpRecord>("external-mcp", grant.configId);
  ensure(record?.enabled && record.tokenHash && record.ownerId === owner && record.employees.includes(employeeId)
    && hash("nova-grant-generation:" + record.tokenHash) === v.credentialVersion, "送验连接已失效或重新签发");
  await workspace(owner, grant).check(task.cwd, v.sha, v.tree);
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
  ensure(
    /^(https:\/\/|git@)[a-zA-Z0-9.-]+[/:][a-zA-Z0-9_./-]+$/.test(repo) || (isAbsolute(repo) && !cloud),
    "仓库未授权或带有凭据",
  );
  const root = async () => {
    if (cloud) return cloud.rootCwd();
    ensure(isAbsolute(grant.root || ""), "需要配置独立工作区根目录");
    return io.realpath(grant.root);
  };
  const git = async (cwd: string, args: string[], env: Record<string, string> = {}) => {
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
      ...args,
    ];
    const remoteOperation = ["ls-remote","fetch"].includes(args[0]);
    const vars = { ...(!remoteOperation && {GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",GIT_ATTR_NOSYSTEM:"1"}), ...env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
    const run = cloud?.launch("git", flags, cwd, vars) || {
      command: "git",
      args: flags,
      cwd,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK, ...vars },
    };
    try {
      const { stdout } = await exec(run.command, run.args, {
        cwd: run.cwd,
        env: run.env,
        encoding: "buffer",
        timeout: 90000,
        maxBuffer: 1024 * 1024,
      });
      return stdout;
    } catch {
      throw Error("无法执行 Git " + args[0] + "，请检查授权、分支、版本和文件大小");
    }
  };
  const read = async (cwd: string, ...args: string[]) => (await git(cwd, args)).toString().trim();
  const checkPath = async (cwd: string) => {
    const actual = await io.realpath(cwd);
    const rel = relative(await root(), actual);
    ensure(rel && !rel.startsWith("..") && !isAbsolute(rel), "仅支持授权工作区内的独立任务目录");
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
    let urls=0;
    for(const row of entries){
      const cut=row.indexOf("\n"),key=row.slice(0,cut),value=row.slice(cut+1);
      const ok =
        key==="remote.origin.url" ? (++urls===1 && value===repo) :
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
    ensure((await read(actual, "remote", "get-url", "origin")) === repo, "仓库与授权 origin 不匹配");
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
    const id = "nova-" + randomUUID();
    const cwd = cloud ? await cloud.ensureDir(id) : await fs.mkdtemp(join(await root(), "nova-"));
    try {
      await git(cwd, ["init", "-q"]);
      await git(cwd, ["remote", "add", "origin", repo]);
      await git(cwd, ["fetch", "--no-tags", "--depth=1", "origin", ref]);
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
    const tmp = cloud ? await cloud.ensureDir("nova-preview-"+randomUUID()) : await fs.mkdtemp(join(await root(),"nova-preview-"));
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
  return { checkout, check, checkPath, snapshot };
}
