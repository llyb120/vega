import * as filesystem from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { cloudRequest, DEFAULT_CLOUD_SOCKET } from "../../shared/cloud-wire.mjs";
import type { Session } from "./store";

export type CloudIdentity = { owner: string; uid: number; name: string; home: string; cwd: string; tmp: string };
export const CHAIN_TMP_DIR = ".tmp";
export const CHAIN_WORKSPACE_GC_DAYS = 14;
export const cloudEnabled = () => process.env.VEGA_CLOUD_ISOLATION === "1";
const SAFE_SEGMENT = /^[a-zA-Z0-9_-]{1,100}$/;
export function botWorkspaceRel(employeeId: string) {
  if (!SAFE_SEGMENT.test(employeeId || "")) throw Error("Invalid employee workspace id");
  return `bots/${employeeId}`;
}
export function chainWorkspaceRel(employeeId: string, workspaceId: string) {
  if (!SAFE_SEGMENT.test(employeeId || "") || !SAFE_SEGMENT.test(workspaceId || ""))
    throw Error("Invalid chain workspace id");
  return `bots/${employeeId}/chains/${workspaceId}`;
}
const normSlashes = (dir: string) => dir.replaceAll("\\", "/").replace(/\/+$/, "");
export function isBotWorkspace(dir: string | undefined, employeeId: string) {
  if (!dir || !SAFE_SEGMENT.test(employeeId || "")) return false;
  return normSlashes(dir).endsWith(`/bots/${employeeId}`);
}
export function isChainWorkspace(dir: string | undefined, employeeId?: string) {
  if (!dir) return false;
  const normalized = normSlashes(dir);
  if (employeeId) {
    if (!SAFE_SEGMENT.test(employeeId)) return false;
    const match = /\/bots\/([a-zA-Z0-9_-]{1,100})\/chains\/([a-zA-Z0-9_-]{1,100})$/.exec(normalized);
    return !!match && match[1] === employeeId;
  }
  return /\/bots\/[a-zA-Z0-9_-]{1,100}\/chains\/[a-zA-Z0-9_-]{1,100}$/.test(normalized);
}
/** If `dir` is `<botDir>/chains/<workspaceId>`, return `<botDir>`; otherwise undefined. */
export function botWorkspaceFromChain(dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  const trimmed = dir.replace(/[\\/]+$/, "");
  const match = /^(.*[\\/]bots[\\/][a-zA-Z0-9_-]{1,100})[\\/]chains[\\/][a-zA-Z0-9_-]{1,100}$/.exec(trimmed);
  return match ? match[1] : undefined;
}
/**
 * True when `dir` is a multi-task container root inside a user's cloud workspace
 * (`<root>`, `<root>/bots`, `<root>/bots/<id>`, or `<root>/bots/<id>/chains`),
 * rather than an individual project checkout or task-chain workspace.
 */
export function isCloudContainerRoot(dir: string | undefined, cloudRoot: string | undefined): boolean {
  if (!dir || !cloudRoot) return false;
  const target = normSlashes(dir);
  const root = normSlashes(cloudRoot);
  if (target === root) return true;
  if (!target.startsWith(root + "/")) return false;
  const rel = target.slice(root.length + 1);
  return (
    rel === "bots" ||
    /^bots\/[a-zA-Z0-9_-]{1,100}$/.test(rel) ||
    /^bots\/[a-zA-Z0-9_-]{1,100}\/chains$/.test(rel)
  );
}
export const socketPath = () => process.env.VEGA_CLOUD_SOCKET || DEFAULT_CLOUD_SOCKET;
export const cloudHealthy = () => cloudRequest(socketPath(), { kind: "health" });
const identities = new Map<string, Promise<CloudIdentity>>();
const rootCwds = new Map<string, Promise<string>>();
const methods = ["access", "readFile", "writeFile", "stat", "lstat", "mkdir", "rm", "realpath", "rename", "unlink", "chmod", "readdir", "cp", "mkdtemp", "readlink"];
function entry(value: any) {
  return { ...value, isFile: () => value.file, isDirectory: () => value.directory, isSymbolicLink: () => value.symlink };
}
export function within(root: string, path: string) {
  const part = relative(root, path);
  return part === "" || (part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part));
}

/** Files and commands never fall back to the service UID when the Docker executor fails. */
export class CloudRuntime {
  fs: typeof filesystem;
  constructor(readonly owner: string) {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(owner || "")) throw Error("云端执行缺少所属用户；请先确认历史会话或热心市民归属哪个账号");
    this.fs = Object.fromEntries(methods.map((method) => [method, async (...args: unknown[]) => {
      const value: any = await cloudRequest(socketPath(), { kind: "fs", owner, method, args });
      if (method === "stat" || method === "lstat") return entry(value);
      if (method === "readdir" && (args[1] as any)?.withFileTypes) return value.map(entry);
      return value;
    }])) as unknown as typeof filesystem;
  }
  signal(pid: number, signal: number | NodeJS.Signals) {
    return cloudRequest(socketPath(), { kind: "fs", owner: this.owner, method: "signal", args: [pid, signal] });
  }
  readRange(path: string, offset: number, length: number): Promise<Buffer> {
    return cloudRequest(socketPath(), { kind: "fs", owner: this.owner, method: "readRange", args: [path, offset, length] }) as Promise<Buffer>;
  }
  identity() {
    const key = socketPath() + ":" + this.owner;
    let pending = identities.get(key);
    if (!pending) {
      pending = cloudRequest(socketPath(), { kind: "ensure", owner: this.owner }) as Promise<CloudIdentity>;
      identities.set(key, pending);
      pending.catch(() => identities.delete(key));
    }
    return pending;
  }
  async cwd(input?: string) {
    const identity = await this.identity(), path = resolve(identity.cwd, input || ".");
    if (!within(identity.cwd, path)) throw Error("云端工作目录必须位于当前用户的私有工作区；旧公共目录需管理员确认归属后迁移");
    const actual = await this.fs.realpath(path);
    if (!within(identity.cwd, actual) || !(await this.fs.stat(actual)).isDirectory()) throw Error("云端工作目录越界或不存在");
    return actual;
  }
  rootCwd() {
    const key = socketPath() + ":" + this.owner;
    let pending = rootCwds.get(key);
    if (!pending) {
      pending = this.cwd();
      rootCwds.set(key, pending);
      pending.catch(() => rootCwds.delete(key));
    }
    return pending;
  }
  /** 在用户私有工作区内逐级创建子目录，拒绝链接与越界路径；用于新建 bot 等隔离目录。 */
  async ensureDir(rel: string) {
    const identity = await this.identity();
    const parts = rel.split("/").filter(Boolean);
    if (!parts.length || parts.some((part) => part === "." || part === ".." || part.includes("\\")))
      throw Error("云端工作目录路径无效");
    let current = identity.cwd;
    for (const part of parts) {
      current = resolve(current, part);
      if (!within(identity.cwd, current)) throw Error("云端工作目录越界");
      let info: any;
      try {
        info = await this.fs.lstat(current);
      } catch (error: any) {
        if (error?.code !== "ENOENT") throw error;
      }
      if (!info) {
        try { await this.fs.mkdir(current, { mode: 0o700 }); }
        catch (error: any) { if (error?.code !== "EEXIST") throw error; }
        info = await this.fs.lstat(current);
      }
      if (info.isSymbolicLink() || !info.isDirectory()) throw Error("云端工作目录越界或不存在");
    }
    return this.cwd(current);
  }
  /** 安全移除用户私有工作区内的子目录（拒绝删除根目录自身、符号链接及越界路径）。 */
  async removeDir(pathOrRel: string) {
    const identity = await this.identity();
    const target = resolve(identity.cwd, pathOrRel);
    if (target === resolve(identity.cwd) || !within(identity.cwd, target))
      throw Error("云端工作目录越界");
    let info: any;
    try {
      info = await this.fs.lstat(target);
    } catch (error: any) {
      if (error?.code === "ENOENT") return false;
      throw error;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
    const actual = await this.fs.realpath(target);
    if (actual === resolve(identity.cwd) || !within(identity.cwd, actual))
      throw Error("云端工作目录越界");
    await this.fs.rm(actual, { recursive: true, force: true });
    return true;
  }
  launch(command: string, args: string[], cwd: string, env: Record<string, string> = {}, pipes = false) {
    return {
      command: process.execPath,
      args: [process.env.VEGA_CLOUD_EXEC || "/app/docker/cloud-exec.mjs"],
      cwd: "/",
      env: { PATH: process.env.PATH || "", VEGA_CLOUD_SOCKET: socketPath(),
        VEGA_CLOUD_REQUEST: JSON.stringify({ kind: "exec", owner: this.owner, command, args, cwd, env, pipes }) },
    };
  }
}
export function cloudFor(session: Pick<Session, "ownerId" | "localAgent">): CloudRuntime | undefined {
  if (!cloudEnabled() || session.localAgent) return;
  return new CloudRuntime(session.ownerId || "");
}
