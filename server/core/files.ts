import * as localFs from "node:fs/promises";
import { cp, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { cloudEnabled, cloudFor, within } from "./cloud";
import type { Session } from "./store";
import { assert, id } from "./util";

export const IMAGE_TYPES: Record<string, string> = {
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

const MIME_EXTS: Record<string, string> = {
  "image/webp": ".webp",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/gif": ".gif",
  "image/bmp": ".bmp",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "video/x-matroska": ".mkv",
  "video/x-msvideo": ".avi",
  "application/json": ".json",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "application/pdf": ".pdf",
  "application/zip": ".zip",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
};

export function extForMime(mime?: string, fallback = ".bin") {
  const key = String(mime || "").split(";")[0].trim().toLowerCase();
  return MIME_EXTS[key] || fallback;
}

const AVATAR_ID = /^(?:avatar|blob)-[a-f\d]{32}$/;
const SKILL_ASSET_ID = /^skill-[a-f\d]{32}$/;
const SAFE_SEGMENT = /^[^/\\.\u0000][^/\\\u0000]*$/;
const USER_FILE_DIRS = new Set(["attachments", "deliverables", "media", "uploads"]);
const ROOT_FILE_BUCKETS = new Set(["employees", "users", "views", "groups", "avatars", "skills", "html-previews", "blobs", "keys"]);

const TASK_SHOT = /^(?:[a-f\d]{32}(?:-\d+)?|live-[\w-]+|appuse-[\w.-]+|ui-(?:cap|diff|sample)-[\w.-]+)\.(?:webp|png|jpe?g)$/i;
const SOM_SHOT = /^([a-f\d]{32}(?:-\d+)?|appuse-[\w.-]+)-som\.(webp|png|jpe?g)$/i;
const TASK_SHOT_URL = /^\/api\/(?:[\w-]+\/)*files\/(employees\/)?([\w%-]+)\/([\w-]+)\/([\w.-]+)([?#].*)?$/;
// shortcut: task reports use inline images, extend alongside the renderer if reference-style images are added.
const INLINE_IMAGE = /(`+)[^\n]*?\1|\\!|(!\[[^\]\n]*\]\([ \t]*)(<[^<>\r\n]+>|[^()<>\s]+)([ \t]*(?:(?:"[^"\r\n]*"|'[^'\r\n]*')[ \t]*)?\))/g;

/**
 * Local files for results too large or too stale for the model context: Chrome screenshots, Chrome DOM records and
 * oversized tool results. History keeps a preview plus the absolute path; `read` loads it back.
 *
 * Layout under root: employees/<employeeId>/<taskId or sessionId>/… for employee sessions (one directory per task, shared
 * by its work and computer sessions), users/<ownerId>/<sessionId>/… for other sessions, views/<userId>/… for the
 * signed-in user's browser view. A session may read anything under its employee (or owner) directory.
 */
export class Files {
  readonly fallbackRoots: readonly string[];
  constructor(readonly root: string, fallbackRoots: readonly string[] = []) {
    const primary = resolve(root);
    this.fallbackRoots = [...new Set(fallbackRoots.map((dir) => resolve(dir)).filter((dir) => dir !== primary))];
  }
  private user(id?: string) { return join(this.root, "users", id || "_"); }
  employee(id: string) { return join(this.root, "employees", id); }
  task(employeeId: string, taskId: string) { return join(this.employee(employeeId), taskId); }
  preview(employeeId: string, taskId: string, previewId: string) { return join(this.task(employeeId, taskId), "previews", previewId); }
  htmlPreview(previewId: string) {
    assert(/^hp-[a-f\d]{32}$/.test(previewId), "Invalid html preview id");
    return join(this.root, "html-previews", previewId);
  }
  group(groupId: string) {
    assert(SAFE_SEGMENT.test(groupId), "Invalid group id");
    return join(this.root, "groups", groupId);
  }
  uploads(userId: string) {
    assert(SAFE_SEGMENT.test(userId), "Invalid user id");
    return join(this.user(userId), "uploads");
  }
  avatarPath(kind: "employees" | "users", ownerId: string, avatarId: string) {
    assert(SAFE_SEGMENT.test(ownerId) && AVATAR_ID.test(avatarId), "Invalid avatar path");
    return join(this.root, "avatars", kind, ownerId, avatarId + ".webp");
  }
  async writeAvatar(kind: "employees" | "users", ownerId: string, avatarId: string, data: Uint8Array) {
    const target = this.avatarPath(kind, ownerId, avatarId);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, data, { mode: 0o600 });
    return target;
  }
  async readAvatar(kind: "employees" | "users", ownerId: string, avatarId: string): Promise<Buffer | undefined> {
    try { return await this.read(this.avatarPath(kind, ownerId, avatarId)); } catch { return undefined; }
  }
  async removeAvatar(kind: "employees" | "users", ownerId: string, avatarId?: string) {
    if (!avatarId || !AVATAR_ID.test(avatarId)) return;
    await rm(this.avatarPath(kind, ownerId, avatarId), { force: true }).catch(() => {});
  }
  skillAssetPath(assetKey: string) {
    assert(SKILL_ASSET_ID.test(assetKey), "Invalid skill asset id");
    return join(this.root, "skills", assetKey);
  }
  async writeSkillAsset(assetKey: string, data: Uint8Array) {
    const target = this.skillAssetPath(assetKey);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, data, { mode: 0o600 });
    return target;
  }
  async readSkillAsset(assetKey: string): Promise<Buffer | undefined> {
    try { return await this.read(this.skillAssetPath(assetKey)); } catch { return undefined; }
  }
  async removeSkillAsset(assetKey?: string) {
    if (!assetKey || !SKILL_ASSET_ID.test(assetKey)) return;
    await rm(this.skillAssetPath(assetKey), { force: true }).catch(() => {});
  }
  /** Write a user's pre-uploaded file (POST /api/uploads) into server-owned temporary upload space. */
  async writeUpload(userId: string, safeName: string, data: Uint8Array) {
    assert(SAFE_SEGMENT.test(safeName), "Invalid upload file name");
    const token = id("up-");
    const target = join(this.uploads(userId), token, safeName);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, data, { mode: 0o600 });
    return { path: target, url: this.url(target) };
  }
  /** Where a session (or "browser-view:<userId>") writes. */
  dir(owner: Session | string) {
    if (typeof owner === "string") {
      assert(owner.startsWith("browser-view:"), "Unknown file owner");
      return join(this.root, "views", owner.slice("browser-view:".length) || "_");
    }
    if (owner.groupId && !owner.employeeId) return this.group(owner.groupId);
    return owner.employeeId ? this.task(owner.employeeId, owner.taskId || owner.id) : join(this.user(owner.ownerId), owner.id);
  }
  /** What a session may read back. */
  scope(session: Session) {
    if (session.groupId && !session.employeeId) return this.group(session.groupId);
    return session.employeeId ? this.employee(session.employeeId) : this.user(session.ownerId);
  }
  private archiveRel(path: string): string | undefined {
    const full = resolve(path);
    const primary = resolve(this.root);
    if (full.startsWith(primary + sep)) return relative(primary, full);
    const marker = sep + ".vega-files" + sep;
    const idx = full.lastIndexOf(marker);
    if (idx >= 0) {
      const rel = full.slice(idx + marker.length);
      const parts = rel.split(sep);
      if (rel && !parts.some((part) => !part || part === "." || part === "..") && ["employees", "users", "views", "groups"].includes(parts[0]!)) {
        return rel;
      }
    }
    return undefined;
  }
  private cloudOwnerFromPath(path: string): string | undefined {
    const normalized = resolve(path).replaceAll("\\", "/");
    return /\/\.vega-users\/([a-zA-Z0-9_-]{1,100})\/workspace\/\.vega-files\//.exec(normalized)?.[1];
  }
  private async workspaceRoot(owner?: Pick<Session, "ownerId" | "cwd" | "localAgent" | "groupId" | "employeeId"> | string): Promise<{ root: string; fs: typeof localFs } | undefined> {
    if (!owner || typeof owner === "string" || owner.localAgent) return undefined;
    if (owner.groupId && !owner.employeeId) return undefined;
    if (cloudEnabled() && owner.ownerId) {
      const cloud = cloudFor(owner);
      if (cloud) return { root: join((await cloud.identity()).cwd, ".vega-files"), fs: cloud.fs };
    }
    return undefined;
  }
  private async workspaceRootByOwner(ownerId?: string): Promise<{ root: string; fs: typeof localFs } | undefined> {
    if (cloudEnabled() && ownerId) {
      const cloud = cloudFor({ ownerId });
      if (cloud) return { root: join((await cloud.identity()).cwd, ".vega-files"), fs: cloud.fs };
    }
    return undefined;
  }
  async workspaceArchiveRoot(ownerId?: string): Promise<string | undefined> {
    return (await this.workspaceRootByOwner(ownerId))?.root;
  }
  private async readSafeFile(fsApi: typeof localFs, root: string, target: string): Promise<Buffer> {
    const st = await fsApi.lstat(target);
    assert(st.isFile() && !st.isSymbolicLink(), "Invalid archive file");
    const realRoot = await fsApi.realpath(root);
    const realTarget = await fsApi.realpath(target);
    assert(within(realRoot, realTarget), "Archive path outside workspace root");
    return Buffer.from(await fsApi.readFile(realTarget));
  }
  async write(owner: Session | string, name: string, data: Uint8Array | string) {
    const dir = resolve(this.dir(owner)), path = resolve(dir, name);
    assert(path.startsWith(dir + sep), "Invalid archive file name");
    const ws = await this.workspaceRoot(owner);
    if (ws) {
      const rel = relative(resolve(this.root), path);
      const wsPath = join(ws.root, rel);
      await ws.fs.mkdir(dirname(wsPath), { recursive: true, mode: 0o700 });
      await ws.fs.writeFile(wsPath, data, { mode: 0o600 });
      return wsPath;
    }
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, data, { mode: 0o600 });
    return path;
  }
  /**
   * Write directly into server `files.root` (bypassing user cloud workspace) as an archive fallback without touching DB blobs.
   * Keeps strict 0o700/0o600 service-UID permissions so multi-tenant cloud isolation is preserved on shared `files.root`;
   * callers should expose `files.url(path)` (`/api/files/...`) so reads flow through access-controlled `files.read()` instead of raw tenant bash.
   */
  async writeFallback(owner: Session | string, name: string, data: Uint8Array | string) {
    const dir = resolve(this.dir(owner)), path = resolve(dir, name);
    assert(path.startsWith(dir + sep), "Invalid archive file name");
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, data, { mode: 0o600 });
    return path;
  }
  private isFallbackRecoverableWsError(error: any): boolean {
    const code = String(error?.code || "");
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EIO", "ECONNREFUSED", "EPIPE", "ECONNRESET", "ETIMEDOUT"].includes(code)) {
      return true;
    }
    const msg = String(error?.message || "");
    // Never swallow symlink/path-escape security assertions from readSafeFile.
    if (/Invalid archive file|Archive path outside workspace root|Invalid workspace archive path/.test(msg)) {
      return false;
    }
    return false;
  }
  /** The web address of a file under root or a workspace `.vega-files` directory. */
  url(path: string) {
    const rel = this.archiveRel(path) ?? relative(this.root, path);
    return "/api/files/" + rel.split(sep).map(encodeURIComponent).join("/");
  }
  /** Locate a regular file in the user workspace, `root`, or read-only legacy fallback roots without following symlinks. */
  private async existingFile(path: string, ownerId?: string): Promise<string | undefined> {
    const rel = this.archiveRel(path);
    const cloudOwner = this.cloudOwnerFromPath(path);
    const ws = rel
      ? await this.workspaceRootByOwner(ownerId || cloudOwner).catch((err) => {
          if (cloudOwner) throw err;
          return undefined;
        })
      : undefined;
    if (ws && rel) {
      const candidate = resolve(ws.root, rel);
      if (candidate.startsWith(resolve(ws.root) + sep)) {
        const ok = await ws.fs.lstat(candidate).then((file) => file.isFile() && !file.isSymbolicLink(), () => false);
        if (ok) return candidate;
      }
    }
    if (await lstat(path).then((file) => file.isFile(), () => false)) return path;
    if (!this.fallbackRoots.length) return undefined;
    const primary = resolve(this.root), full = resolve(path);
    if (!full.startsWith(primary + sep)) return undefined;
    const primaryRel = relative(primary, full);
    for (const fallback of this.fallbackRoots) {
      const alt = resolve(fallback, primaryRel);
      if (!alt.startsWith(fallback + sep)) continue;
      if (await lstat(alt).then((file) => file.isFile(), () => false)) return alt;
    }
    return undefined;
  }
  private async taskShotUrl(employeeId: string, taskId: string, value: string, ownerId?: string) {
    const link = TASK_SHOT_URL.exec(value);
    if (link && !link[1]) {
      try {
        if (ROOT_FILE_BUCKETS.has(decodeURIComponent(link[2]))) return;
      } catch {
        return;
      }
    }
    const rawName = link ? link[4] : value.replace(/^(?:\.{3}|…)\//, "");
    if (!rawName || rawName.includes("..")) return;
    const som = SOM_SHOT.exec(rawName);
    const name = som ? `${som[1]}.${som[2]}` : rawName;
    const suffix = link?.[5] || "";
    if (som) {
      if (link && link[2] === encodeURIComponent(employeeId)) {
        const targetTaskId = link[3] || taskId;
        const cleanPath = join(this.task(employeeId, targetTaskId), name);
        if (await this.existingFile(cleanPath, ownerId)) return this.url(cleanPath) + suffix;
      } else if (!link) {
        const cleanPath = join(this.task(employeeId, taskId), name);
        if (await this.existingFile(cleanPath, ownerId)) return this.url(cleanPath);
      }
      return;
    }
    if (!TASK_SHOT.test(name) || (link && link[2] !== encodeURIComponent(employeeId))) return;
    const path = join(this.task(employeeId, taskId), name);
    const canonical = this.url(path) + suffix;
    if (link && value === canonical) return;
    if (!await this.existingFile(path, ownerId)) return;
    // An explicit link to another real archive wins. Only fix missing targets using this task's actual file.
    if (link && link[3] !== taskId) {
      const otherPath = join(this.task(employeeId, link[3]), name);
      if (await this.existingFile(otherPath, ownerId)) return;
      if (await lstat(otherPath).then(() => true,
        (e: NodeJS.ErrnoException) => e.code !== "ENOENT" && e.code !== "ENOTDIR")) return;
    }
    return canonical;
  }
  /** Resolve a task-scoped screenshot/archive/blob image reference into a safe web URL, or undefined if invalid/external. */
  async resolveTaskImageUrl(scope: Pick<Session, "employeeId" | "taskId" | "ownerId">, raw: string): Promise<string | undefined> {
    const value = String(raw || "").trim();
    if (!value || /\s|[\u0000-\u001f\u007f]/.test(value) || value.includes("..")) return undefined;
    const blob = /^(?:\/api\/blobs\/|sqlite:blob\/)(blob-[a-f\d]{32})$/i.exec(value);
    if (blob) return "/api/blobs/" + blob[1];
    if (scope.employeeId && scope.taskId) {
      const resolved = await this.taskShotUrl(scope.employeeId, scope.taskId, value, scope.ownerId);
      if (resolved) return resolved;
    }
    if (/^\/api\/files\/(?:[\w.%-]+\/)*[\w.%-]+\.(?:webp|png|jpe?g|gif|bmp)$/i.test(value) && !/(^|\/)\.\.?(\/|$)/.test(value.slice(11))) {
      return value;
    }
    const own = this.own(value);
    if (own && this.mime(own) && await this.existingFile(own, scope.ownerId)) {
      return this.url(own);
    }
    return undefined;
  }
  async resolveTaskScreenshots(
    { employeeId, taskId, taskIds, ownerId }: Pick<Session, "employeeId" | "taskId" | "ownerId"> & { taskIds?: readonly string[] },
    text: string,
  ) {
    const candidates = [...new Set([taskId, ...(taskIds || [])].filter((id): id is string => typeof id === "string" && !!id))];
    if (!employeeId || !candidates.length || !text.includes("![")) return text;
    const urls = new Map<string, Promise<string | undefined>>();
    const resolveCandidate = async (value: string) => {
      for (const candidateTaskId of candidates) {
        const resolved = await this.taskShotUrl(employeeId, candidateTaskId, value, ownerId);
        if (resolved) return resolved;
      }
      return undefined;
    };
    let fence = "";
    const lines = text.split("\n").map((line) => {
      const mark = /^[ \t]*(`{3,}|~{3,})(.*)/.exec(line);
      if (fence) {
        if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = "";
        return line;
      }
      if (mark) { fence = mark[1]; return line; }
      const matches = [...line.matchAll(INLINE_IMAGE)];
      if (!matches.some((m) => m[3])) return line;
      return Promise.all(matches.map(async ([original, , prefix, dest, end]) => {
        if (!dest) return original;
        const value = dest.startsWith("<") ? dest.slice(1, -1) : dest;
        if (!urls.has(value)) urls.set(value, resolveCandidate(value));
        const url = await urls.get(value);
        return url ? `${prefix}<${url}>${end}` : original;
      })).then((replacements) => {
        let i = 0;
        return line.replace(INLINE_IMAGE, () => replacements[i++]!);
      });
    });
    return (await Promise.all(lines)).join("\n");
  }
  /** A path under root or a user's workspace `.vega-files` archive, or undefined when outside (an ordinary file). */
  own(path: string) {
    const full = resolve(path);
    const primary = resolve(this.root);
    if (full.startsWith(primary + sep)) return full;
    if (!this.archiveRel(full)) return undefined;
    if (cloudEnabled() && this.cloudOwnerFromPath(full)) return full;
    return undefined;
  }
  /** Absolute path for a web address segment list, kept inside root. */
  fromUrl(parts: string[]) {
    const root = resolve(this.root);
    const decoded = parts.map((segment) => {
      const value = decodeURIComponent(segment);
      assert(value && value !== "." && value !== ".." && !value.includes("/") && !value.includes("\\") && !value.includes("\u0000"), "Invalid file path");
      return value;
    });
    assert(decoded.length > 0, "Invalid file path");
    const full = resolve(root, ...decoded);
    assert(full.startsWith(root + sep), "Invalid file path");
    return full;
  }
  /** Resolve `/api/files/...` URL segments into `{ file, parts }`, falling back to `employees/<id>/<taskId>/...` when `employees/` was omitted. */
  fromHttpParts(rawParts: string[]): { file: string; parts: string[] } {
    const file = this.fromUrl(rawParts);
    const parts = relative(resolve(this.root), file).split(sep);
    if (parts.length >= 3 && !ROOT_FILE_BUCKETS.has(parts[0]!)) {
      const empParts = ["employees", ...parts];
      return { file: this.fromUrl(empParts), parts: empParts };
    }
    return { file, parts };
  }
  /** Parse `/api/files/...` (ignoring query/hash) into an absolute path and decoded segments. */
  parseUrl(raw: string): { path: string; parts: string[] } | undefined {
    const clean = String(raw || "").split(/[?#]/)[0];
    if (!clean.startsWith("/api/files/")) return undefined;
    const rawParts = clean.slice("/api/files/".length).split("/").filter(Boolean);
    if (!rawParts.length) return undefined;
    const { file, parts } = this.fromHttpParts(rawParts);
    return { path: file, parts };
  }
  inside(path: string, dir: string) { return resolve(path).startsWith(dir + sep); }
  readable(session: Session, path: string) {
    const full = this.own(path);
    const rel = full ? this.archiveRel(full) : undefined;
    const scopeRel = relative(resolve(this.root), resolve(this.scope(session)));
    const groupRel = session.groupId ? relative(resolve(this.root), resolve(this.group(session.groupId))) : undefined;
    const cloudOwner = full ? this.cloudOwnerFromPath(full) : undefined;
    const inScope = Boolean(rel && (rel === scopeRel || rel.startsWith(scopeRel + sep)));
    const inGroup = Boolean(rel && groupRel && (rel === groupRel || rel.startsWith(groupRel + sep)));
    assert(
      full && (inScope || inGroup) && (!cloudOwner || cloudOwner === session.ownerId),
      "只能读取当前热心市民的存档文件（普通会话只能读本人的存档）",
    );
    return full;
  }
  async read(path: string, ownerId?: string) {
    const cloudOwner = this.cloudOwnerFromPath(path);
    if (cloudOwner) {
      assert(!ownerId || cloudOwner === ownerId, "Invalid workspace archive path");
      const ws = await this.workspaceRootByOwner(cloudOwner);
      assert(ws, "Invalid workspace archive path");
      return await this.readSafeFile(ws.fs, ws.root, path);
    }
    const rel = this.archiveRel(path);
    if (rel) {
      // When reading a server `files.root` archive path (e.g. written by `writeFallback`),
      // prefer the tenant's workspace copy if healthy, but fall back cleanly to `files.root`
      // if the tenant workspace is unavailable or returns a recoverable FS/socket error.
      const ws = await this.workspaceRootByOwner(ownerId).catch(() => undefined);
      if (ws) {
        const candidate = resolve(ws.root, rel);
        if (candidate.startsWith(resolve(ws.root) + sep)) {
          try { return await this.readSafeFile(ws.fs, ws.root, candidate); }
          catch (error: any) {
            if (!this.isFallbackRecoverableWsError(error)) throw error;
          }
        }
      }
    }
    try {
      return await readFile(path);
    } catch (error: any) {
      if ((error?.code !== "ENOENT" && error?.code !== "ENOTDIR") || !this.fallbackRoots.length) throw error;
      const primary = resolve(this.root), full = resolve(path);
      if (full.startsWith(primary + sep)) {
        const primaryRel = relative(primary, full);
        for (const fallback of this.fallbackRoots) {
          const alt = resolve(fallback, primaryRel);
          if (!alt.startsWith(fallback + sep)) continue;
          if (await lstat(alt).then((file) => file.isFile(), () => false)) return await readFile(alt);
        }
      }
      throw error;
    }
  }
  /** A user-uploaded attachment / deliverable / media file: read like an ordinary file, not as a JSON tool-output archive. */
  attachment(path: string) {
    const rel = this.archiveRel(path) ?? relative(this.root, path);
    return rel.split(sep).some((seg) => USER_FILE_DIRS.has(seg));
  }
  /** Whether a path under files.root may be served over HTTP GET /api/files/... (images or user/deliverable/media files). */
  isHttpAccessible(path: string, parts: string[]) {
    return Boolean(this.mime(path)) || parts.some((seg) => USER_FILE_DIRS.has(seg));
  }
  mime(path: string) { return IMAGE_TYPES[extname(path).toLowerCase()]; }
  async remove(dir: string, ownerId?: string) {
    assert(this.inside(dir, this.root), "Invalid file directory");
    const rel = relative(resolve(this.root), resolve(dir));
    await rm(dir, { recursive: true, force: true });
    const ws = await this.workspaceRootByOwner(ownerId);
    if (ws && rel && !rel.startsWith("..")) {
      const target = resolve(ws.root, rel);
      if (target.startsWith(resolve(ws.root) + sep)) {
        await ws.fs.rm(target, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
  /** Copy a directory (a forked session's files), if it exists. */
  async copy(from: string, to: string, ownerId?: string) {
    assert(this.inside(from, this.root) && this.inside(to, this.root), "Invalid file directory");
    await cp(from, to, { recursive: true }).catch((e) => { if (e.code !== "ENOENT") throw e; });
    const ws = await this.workspaceRootByOwner(ownerId);
    if (ws) {
      const relFrom = relative(resolve(this.root), resolve(from));
      const relTo = relative(resolve(this.root), resolve(to));
      const wsFrom = resolve(ws.root, relFrom), wsTo = resolve(ws.root, relTo);
      if (wsFrom.startsWith(resolve(ws.root) + sep) && wsTo.startsWith(resolve(ws.root) + sep)) {
        await ws.fs.mkdir(dirname(wsTo), { recursive: true, mode: 0o700 }).catch(() => {});
        await ws.fs.cp(wsFrom, wsTo, { recursive: true }).catch((e: any) => { if (e?.code !== "ENOENT") throw e; });
      }
    }
  }
}
