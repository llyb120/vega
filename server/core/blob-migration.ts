import { join } from "node:path";
import { extForMime } from "./files";
import { safeFileName, type FileRef } from "./attachments";
import { parseBlobRef, type Message, type Session, type Store } from "./store";
import { sleep, type Obj } from "./util";

export const BLOBS_MIGRATED_KEY = "blobs_migrated_v1";
const BLOB_ID_RE = /^blob-[a-f\d]{32}$/;
const BLOB_URL_RE = /(?:\/api\/blobs\/|sqlite:blob\/)(blob-[a-f\d]{32})/g;
const BATCH_SIZE = 50;
const PURGE_BATCH = 100;

export type BlobMigrationResult = {
  skipped?: boolean;
  aborted?: boolean;
  completed: boolean;
  migratedBlobs: number;
  updatedRows: number;
  missingBlobs: number;
  transientErrors: number;
};

type ExportedFile = { path: string; url: string; mime: string; size: number };

function collectBlobUrls(text: unknown, out: Set<string>) {
  if (typeof text !== "string" || !text.includes("blob-")) return;
  for (const match of text.matchAll(BLOB_URL_RE)) out.add(match[1]);
}

function replaceBlobUrls(text: unknown, map: Map<string, string>): { value: any; changed: boolean } {
  if (typeof text !== "string" || !text.includes("blob-")) return { value: text, changed: false };
  let changed = false;
  const next = text.replace(BLOB_URL_RE, (full, blobId) => {
    const url = map.get(blobId);
    if (!url) return full;
    changed = true;
    return url;
  });
  return { value: next, changed };
}

function isAbortLike(error: any, signal?: AbortSignal) {
  if (signal?.aborted) return true;
  const msg = String(error?.message || error || "");
  return /database.*closed|Pool is closed|closed/i.test(msg);
}

/**
 * One-time, idempotent, resumable migration that exports all historical `blobs` table rows to pure files
 * under their owning directories, rewrites references across DB tables, and empties `blobs` / `blob_access` /
 * `blob_user_access`. For offline recovery of legacy data only; never run during server startup.
 */
export async function migrateBlobsToFiles(
  store: Store,
  options: { batchSize?: number; yieldMs?: number; signal?: AbortSignal } = {},
): Promise<BlobMigrationResult> {
  const batchSize = Math.max(1, options.batchSize ?? BATCH_SIZE);
  const yieldMs = options.yieldMs ?? 10;
  const signal = options.signal;
  const maybeYield = () => (yieldMs > 0 ? sleep(yieldMs) : Promise.resolve());

  const already = await store.get<any>(BLOBS_MIGRATED_KEY, null);
  if (already) {
    return { skipped: true, completed: true, migratedBlobs: 0, updatedRows: 0, missingBlobs: 0, transientErrors: 0 };
  }

  const hasAnyBlob = await store.one("SELECT 1 AS ok FROM blobs LIMIT 1");
  const hasAnyAccess = !hasAnyBlob && (
    await store.one("SELECT 1 AS ok FROM blob_access LIMIT 1") ||
    await store.one("SELECT 1 AS ok FROM blob_user_access LIMIT 1")
  );
  if (!hasAnyBlob && !hasAnyAccess) {
    await store.put(BLOBS_MIGRATED_KEY, { at: Date.now(), migratedBlobs: 0, updatedRows: 0, missingBlobs: 0 });
    return { completed: true, migratedBlobs: 0, updatedRows: 0, missingBlobs: 0, transientErrors: 0 };
  }

  let migratedBlobs = 0;
  let updatedRows = 0;
  let missingBlobs = 0;
  let transientErrors = 0;
  const countedBlobs = new Set<string>();
  const missingSet = new Set<string>();

  const sessionCache = new Map<string, Session | null>();
  const employeeOwnerCache = new Map<string, string | undefined>();

  const getSession = async (sessionId: string): Promise<Session | undefined> => {
    if (sessionCache.has(sessionId)) return sessionCache.get(sessionId) || undefined;
    const s = await store.session(sessionId).catch(() => undefined);
    if (sessionCache.size > 500) sessionCache.clear();
    sessionCache.set(sessionId, s || null);
    return s;
  };

  const getEmployeeOwner = async (employeeId: string): Promise<string | undefined> => {
    if (employeeOwnerCache.has(employeeId)) return employeeOwnerCache.get(employeeId);
    const emp = employeeId === "default"
      ? await store.get<any>("employee", {})
      : await store.object<any>("employee", employeeId);
    const owner = emp?.ownerId ? String(emp.ownerId) : undefined;
    employeeOwnerCache.set(employeeId, owner);
    return owner;
  };

  const readLegacyBlob = async (blobId: string): Promise<{ mime: string; data: Buffer } | undefined> => {
    const blob = await store.blobData(blobId);
    if (!blob) {
      if (!missingSet.has(blobId)) {
        missingSet.add(blobId);
        missingBlobs++;
      }
      return undefined;
    }
    return { mime: blob.mime || "application/octet-stream", data: Buffer.from(blob.data) };
  };

  const markBlobMigrated = (blobId: string) => {
    if (!countedBlobs.has(blobId)) {
      countedBlobs.add(blobId);
      migratedBlobs++;
    }
  };

  const exportScopedBlob = async (
    scope: Session,
    blobId: string,
    subdir: "attachments" | "deliverables" | "media",
    preferredName?: string,
  ): Promise<ExportedFile | undefined> => {
    const loaded = await readLegacyBlob(blobId);
    if (!loaded) return undefined;
    const ext = extForMime(loaded.mime, ".bin");
    const fileName = preferredName ? safeFileName(preferredName) : `${blobId}${ext}`;
    const relName = subdir === "media"
      ? join("media", fileName)
      : join(subdir, blobId.slice(5, 17), fileName);
    const path = await store.files.write(scope, relName, loaded.data);
    markBlobMigrated(blobId);
    return { path, url: store.files.url(path), mime: loaded.mime, size: loaded.data.length };
  };

  // Phase 1: User avatars
  const userAvatars = (await store.all("SELECT id,data FROM objects WHERE kind='user-avatar'")) as { id: string; data: string }[];
  for (const row of userAvatars) {
    if (signal?.aborted) return { aborted: true, completed: false, migratedBlobs, updatedRows, missingBlobs, transientErrors };
    if (!row.data.includes("blob-")) continue;
    try {
      const parsed = JSON.parse(row.data);
      const blobId = parsed?.avatar;
      if (typeof blobId !== "string" || !BLOB_ID_RE.test(blobId)) continue;
      const loaded = await readLegacyBlob(blobId);
      if (!loaded) continue;
      const avatarId = "avatar-" + blobId.slice(5);
      await store.files.writeAvatar("users", row.id, avatarId, loaded.data);
      markBlobMigrated(blobId);
      const changed = await store.transaction(async () => {
        const fresh = await store.object<any>("user-avatar", row.id);
        if (fresh?.avatar !== blobId) return false;
        await store.save("user-avatar", row.id, { ...fresh, avatar: avatarId });
        return true;
      });
      if (changed) updatedRows++;
    } catch (error) {
      if (isAbortLike(error, signal)) return { aborted: true, completed: false, migratedBlobs, updatedRows, missingBlobs, transientErrors };
      transientErrors++;
    }
  }

  // Phase 2: Employee avatars (named employees + default employee setting)
  const employeeRows = (await store.all("SELECT id,data FROM objects WHERE kind='employee'")) as { id: string; data: string }[];
  for (const row of employeeRows) {
    if (signal?.aborted) return { aborted: true, completed: false, migratedBlobs, updatedRows, missingBlobs, transientErrors };
    if (!row.data.includes("blob-")) continue;
    try {
      const parsed = JSON.parse(row.data);
      const blobId = parsed?.avatar;
      if (typeof blobId !== "string" || !BLOB_ID_RE.test(blobId)) continue;
      const loaded = await readLegacyBlob(blobId);
      if (!loaded) continue;
      const avatarId = "avatar-" + blobId.slice(5);
      await store.files.writeAvatar("employees", row.id, avatarId, loaded.data);
      markBlobMigrated(blobId);
      const changed = await store.transaction(async () => {
        const fresh = await store.object<any>("employee", row.id);
        if (fresh?.avatar !== blobId) return false;
        await store.save("employee", row.id, { ...fresh, avatar: avatarId });
        return true;
      });
      if (changed) updatedRows++;
    } catch (error) {
      if (isAbortLike(error, signal)) return { aborted: true, completed: false, migratedBlobs, updatedRows, missingBlobs, transientErrors };
      transientErrors++;
    }
  }
  {
    const defEmp = await store.get<any>("employee", null);
    if (defEmp && typeof defEmp.avatar === "string" && BLOB_ID_RE.test(defEmp.avatar)) {
      try {
        const blobId = defEmp.avatar;
        const loaded = await readLegacyBlob(blobId);
        if (loaded) {
          const avatarId = "avatar-" + blobId.slice(5);
          await store.files.writeAvatar("employees", "default", avatarId, loaded.data);
          markBlobMigrated(blobId);
          const changed = await store.transaction(async () => {
            const fresh = await store.get<any>("employee", null);
            if (fresh?.avatar !== blobId) return false;
            await store.put("employee", { ...fresh, avatar: avatarId });
            return true;
          });
          if (changed) updatedRows++;
        }
      } catch (error) {
        if (isAbortLike(error, signal)) return { aborted: true, completed: false, migratedBlobs, updatedRows, missingBlobs, transientErrors };
        transientErrors++;
      }
    }
  }

  // Phase 3: Skill assets
  const skillRows = (await store.all("SELECT kind,id,data FROM objects WHERE kind='skill' OR kind LIKE 'skill:%'")) as { kind: string; id: string; data: string }[];
  for (const row of skillRows) {
    if (signal?.aborted) return { aborted: true, completed: false, migratedBlobs, updatedRows, missingBlobs, transientErrors };
    if (!row.data.includes("blob-")) continue;
    try {
      const parsed = JSON.parse(row.data);
      const assets: Obj[] = Array.isArray(parsed?.assets) ? parsed.assets : [];
      const exported = new Map<string, string>();
      for (const asset of assets) {
        if (asset && typeof asset.blob === "string" && BLOB_ID_RE.test(asset.blob) && !asset.file) {
          const loaded = await readLegacyBlob(asset.blob);
          if (!loaded) continue;
          const assetKey = "skill-" + asset.blob.slice(5);
          await store.files.writeSkillAsset(assetKey, loaded.data);
          markBlobMigrated(asset.blob);
          exported.set(asset.blob, assetKey);
        }
      }
      if (exported.size) {
        const changed = await store.transaction(async () => {
          const fresh = await store.object<any>(row.kind, row.id);
          if (!Array.isArray(fresh?.assets)) return false;
          let dirty = false;
          const nextAssets = fresh.assets.map((asset: Obj) => {
            if (asset && typeof asset.blob === "string" && exported.has(asset.blob)) {
              dirty = true;
              const { blob, ...rest } = asset;
              return { ...rest, file: exported.get(blob) };
            }
            return asset;
          });
          if (!dirty) return false;
          await store.save(row.kind, row.id, { ...fresh, assets: nextAssets });
          return true;
        });
        if (changed) updatedRows++;
      }
    } catch (error) {
      if (isAbortLike(error, signal)) return { aborted: true, completed: false, migratedBlobs, updatedRows, missingBlobs, transientErrors };
      transientErrors++;
    }
  }

  // Phase 4: Employee tasks (attachments, deliverables, stepOutputs, markdown/text URLs)
  let taskCursor = 0;
  for (;;) {
    if (signal?.aborted) return { aborted: true, completed: false, migratedBlobs, updatedRows, missingBlobs, transientErrors };
    const rows = (await store.all(
      `SELECT seq,id,employee,data FROM employee_tasks WHERE seq>? ORDER BY seq LIMIT ${batchSize}`,
      taskCursor,
    )) as { seq: number; id: string; employee: string; data: string }[];
    if (!rows.length) break;
    taskCursor = Number(rows.at(-1)!.seq);

    for (const row of rows) {
      if (signal?.aborted) return { aborted: true, completed: false, migratedBlobs, updatedRows, missingBlobs, transientErrors };
      if (!row.data.includes("blob-")) continue;
      try {
        const task = JSON.parse(row.data);
        const ownerId = await getEmployeeOwner(row.employee);
        const scope = {
          id: task.workSession || row.id,
          cwd: task.cwd || process.cwd(),
          employeeId: row.employee,
          taskId: row.id,
          ownerId,
          localAgent: task.execution?.localAgent,
        } as Session;

        const exportedImages = new Map<string, ExportedFile>();
        const exportedFiles = new Map<string, ExportedFile>();
        const exportedMediaUrls = new Map<string, string>();

        for (const im of task.attachments?.images || []) {
          if (im?.blobId && !im.url && BLOB_ID_RE.test(im.blobId) && !exportedImages.has(im.blobId)) {
            const res = await exportScopedBlob(scope, im.blobId, "attachments", `image${extForMime(im.mime, ".png")}`);
            if (res) exportedImages.set(im.blobId, res);
          }
        }
        for (const f of task.attachments?.files || []) {
          if (f?.blobId && !f.url && BLOB_ID_RE.test(f.blobId) && !exportedFiles.has("att:" + f.blobId)) {
            const res = await exportScopedBlob(scope, f.blobId, "attachments", f.name);
            if (res) exportedFiles.set("att:" + f.blobId, res);
          }
        }
        for (const f of task.deliverableFiles || []) {
          if (f?.blobId && !f.url && BLOB_ID_RE.test(f.blobId) && !exportedFiles.has("del:" + f.blobId)) {
            const res = await exportScopedBlob(scope, f.blobId, "deliverables", f.name);
            if (res) exportedFiles.set("del:" + f.blobId, res);
          }
        }
        for (const out of task.stepOutputs || []) {
          for (const f of out?.files || []) {
            if (f?.blobId && !f.url && BLOB_ID_RE.test(f.blobId) && !exportedFiles.has("del:" + f.blobId)) {
              const res = await exportScopedBlob(scope, f.blobId, "deliverables", f.name);
              if (res) exportedFiles.set("del:" + f.blobId, res);
            }
          }
        }

        const inlineIds = new Set<string>();
        collectBlobUrls(task.result, inlineIds);
        collectBlobUrls(task.deliverable, inlineIds);
        collectBlobUrls(task.summary, inlineIds);
        for (const out of task.stepOutputs || []) collectBlobUrls(out?.text, inlineIds);
        for (const blobId of inlineIds) {
          const existing = exportedImages.get(blobId) || exportedFiles.get("del:" + blobId) || exportedFiles.get("att:" + blobId);
          if (existing) {
            exportedMediaUrls.set(blobId, existing.url);
          } else {
            const res = await exportScopedBlob(scope, blobId, "media");
            if (res) exportedMediaUrls.set(blobId, res.url);
          }
        }

        if (!exportedImages.size && !exportedFiles.size && !exportedMediaUrls.size) continue;

        const changed = await store.transaction(async () => {
          const freshRow = (await store.one("SELECT data FROM employee_tasks WHERE id=?", row.id)) as { data: string } | undefined;
          if (!freshRow) return false;
          const fresh = JSON.parse(freshRow.data);
          let dirty = false;

          if (Array.isArray(fresh.attachments?.images)) {
            fresh.attachments.images = fresh.attachments.images.map((im: any) => {
              if (im?.blobId && !im.url && exportedImages.has(im.blobId)) {
                const res = exportedImages.get(im.blobId)!;
                dirty = true;
                const { blobId: _, ...rest } = im;
                return { ...rest, mime: im.mime || res.mime, path: res.path, url: res.url };
              }
              return im;
            });
          }
          if (Array.isArray(fresh.attachments?.files)) {
            fresh.attachments.files = fresh.attachments.files.map((f: FileRef) => {
              if (f?.blobId && !f.url && exportedFiles.has("att:" + f.blobId)) {
                const res = exportedFiles.get("att:" + f.blobId)!;
                dirty = true;
                const { blobId: _, ...rest } = f;
                return { ...rest, path: res.path, url: res.url };
              }
              return f;
            });
          }
          if (Array.isArray(fresh.deliverableFiles)) {
            fresh.deliverableFiles = fresh.deliverableFiles.map((f: FileRef) => {
              if (f?.blobId && !f.url && exportedFiles.has("del:" + f.blobId)) {
                const res = exportedFiles.get("del:" + f.blobId)!;
                dirty = true;
                const { blobId: _, ...rest } = f;
                return { ...rest, path: res.path, url: res.url };
              }
              return f;
            });
          }
          if (Array.isArray(fresh.stepOutputs)) {
            for (const out of fresh.stepOutputs) {
              if (Array.isArray(out?.files)) {
                out.files = out.files.map((f: FileRef) => {
                  if (f?.blobId && !f.url && exportedFiles.has("del:" + f.blobId)) {
                    const res = exportedFiles.get("del:" + f.blobId)!;
                    dirty = true;
                    const { blobId: _, ...rest } = f;
                    return { ...rest, path: res.path, url: res.url };
                  }
                  return f;
                });
              }
              if (typeof out?.text === "string" && exportedMediaUrls.size) {
                const r = replaceBlobUrls(out.text, exportedMediaUrls);
                if (r.changed) { out.text = r.value; dirty = true; }
              }
            }
          }
          if (exportedMediaUrls.size) {
            for (const field of ["result", "deliverable", "summary"] as const) {
              const r = replaceBlobUrls(fresh[field], exportedMediaUrls);
              if (r.changed) { fresh[field] = r.value; dirty = true; }
            }
          }
          if (!dirty) return false;
          await store.run("UPDATE employee_tasks SET data=? WHERE id=?", JSON.stringify(fresh), row.id);
          return true;
        });
        if (changed) updatedRows++;
      } catch (error) {
        if (isAbortLike(error, signal)) return { aborted: true, completed: false, migratedBlobs, updatedRows, missingBlobs, transientErrors };
        transientErrors++;
      }
    }
    await maybeYield();
  }

  // Phase 5: Messages (images, files, stepOutput.files, text/displayText/stepOutput.text)
  let msgSession = "";
  let msgSeq = -1;
  for (;;) {
    if (signal?.aborted) return { aborted: true, completed: false, migratedBlobs, updatedRows, missingBlobs, transientErrors };
    const rows = (await store.all(
      `SELECT session,seq,data FROM messages WHERE (session>? OR (session=? AND seq>?)) ORDER BY session,seq LIMIT ${batchSize}`,
      msgSession,
      msgSession,
      msgSeq,
    )) as { session: string; seq: number; data: string }[];
    if (!rows.length) break;
    msgSession = rows.at(-1)!.session;
    msgSeq = Number(rows.at(-1)!.seq);

    for (const row of rows) {
      if (signal?.aborted) return { aborted: true, completed: false, migratedBlobs, updatedRows, missingBlobs, transientErrors };
      if (!row.data.includes("blob-")) continue;
      try {
        const sessionObj = await getSession(row.session);
        if (!sessionObj) continue;
        const msg = JSON.parse(row.data) as Message;
        const exportedImages = new Map<string, ExportedFile>();
        const exportedFiles = new Map<string, ExportedFile>();
        const exportedMediaUrls = new Map<string, string>();

        for (const im of msg.images || []) {
          if (im?.blobId && !im.url && BLOB_ID_RE.test(im.blobId) && !exportedImages.has(im.blobId)) {
            const res = await exportScopedBlob(sessionObj, im.blobId, "attachments", `image${extForMime(im.mime, ".png")}`);
            if (res) exportedImages.set(im.blobId, res);
          }
        }
        for (const f of msg.files || []) {
          if (f?.blobId && !f.url && BLOB_ID_RE.test(f.blobId) && !exportedFiles.has(f.blobId)) {
            const res = await exportScopedBlob(sessionObj, f.blobId, "attachments", f.name);
            if (res) exportedFiles.set(f.blobId, res);
          }
        }
        if (typeof msg.stepOutput === "object" && msg.stepOutput) {
          for (const f of msg.stepOutput.files || []) {
            if (f?.blobId && !f.url && BLOB_ID_RE.test(f.blobId) && !exportedFiles.has(f.blobId)) {
              const res = await exportScopedBlob(sessionObj, f.blobId, "attachments", f.name);
              if (res) exportedFiles.set(f.blobId, res);
            }
          }
        }

        const inlineIds = new Set<string>();
        collectBlobUrls(msg.text, inlineIds);
        collectBlobUrls(msg.displayText, inlineIds);
        if (typeof msg.stepOutput === "object" && msg.stepOutput) collectBlobUrls(msg.stepOutput.text, inlineIds);
        for (const blobId of inlineIds) {
          const existing = exportedImages.get(blobId) || exportedFiles.get(blobId);
          if (existing) {
            exportedMediaUrls.set(blobId, existing.url);
          } else {
            const res = await exportScopedBlob(sessionObj, blobId, "media");
            if (res) exportedMediaUrls.set(blobId, res.url);
          }
        }

        if (!exportedImages.size && !exportedFiles.size && !exportedMediaUrls.size) continue;

        const changed = await store.transaction(async () => {
          const freshRow = (await store.one("SELECT data FROM messages WHERE session=? AND seq=?", row.session, row.seq)) as { data: string } | undefined;
          if (!freshRow) return false;
          const fresh = JSON.parse(freshRow.data) as Message;
          let dirty = false;

          if (Array.isArray(fresh.images)) {
            fresh.images = fresh.images.map((im) => {
              if (im?.blobId && !im.url && exportedImages.has(im.blobId)) {
                const res = exportedImages.get(im.blobId)!;
                dirty = true;
                const { blobId: _, ...rest } = im;
                return { ...rest, mime: im.mime || res.mime, path: res.path, url: res.url };
              }
              return im;
            });
          }
          if (Array.isArray(fresh.files)) {
            fresh.files = fresh.files.map((f) => {
              if (f?.blobId && !f.url && exportedFiles.has(f.blobId)) {
                const res = exportedFiles.get(f.blobId)!;
                dirty = true;
                const { blobId: _, ...rest } = f;
                return { ...rest, path: res.path, url: res.url };
              }
              return f;
            });
          }
          if (typeof fresh.stepOutput === "object" && fresh.stepOutput) {
            if (Array.isArray(fresh.stepOutput.files)) {
              fresh.stepOutput.files = fresh.stepOutput.files.map((f) => {
                if (f?.blobId && !f.url && exportedFiles.has(f.blobId)) {
                  const res = exportedFiles.get(f.blobId)!;
                  dirty = true;
                  const { blobId: _, ...rest } = f;
                  return { ...rest, path: res.path, url: res.url };
                }
                return f;
              });
            }
            if (exportedMediaUrls.size && typeof fresh.stepOutput.text === "string") {
              const r = replaceBlobUrls(fresh.stepOutput.text, exportedMediaUrls);
              if (r.changed) { fresh.stepOutput.text = r.value; dirty = true; }
            }
          }
          if (exportedMediaUrls.size) {
            for (const field of ["text", "displayText"] as const) {
              const r = replaceBlobUrls(fresh[field], exportedMediaUrls);
              if (r.changed) { fresh[field] = r.value; dirty = true; }
            }
          }
          if (!dirty) return false;
          await store.run("UPDATE messages SET data=? WHERE session=? AND seq=?", JSON.stringify(fresh), row.session, row.seq);
          return true;
        });
        if (changed) {
          store.clearRowCache(row.session);
          updatedRows++;
        }
      } catch (error) {
        if (isAbortLike(error, signal)) return { aborted: true, completed: false, migratedBlobs, updatedRows, missingBlobs, transientErrors };
        transientErrors++;
      }
    }
    await maybeYield();
  }

  // Phase 6: Folds (inline blob URLs)
  let foldSession = "";
  let foldId = "";
  for (;;) {
    if (signal?.aborted) return { aborted: true, completed: false, migratedBlobs, updatedRows, missingBlobs, transientErrors };
    const rows = (await store.all(
      `SELECT session,id,data FROM folds WHERE (session>? OR (session=? AND id>?)) ORDER BY session,id LIMIT ${batchSize}`,
      foldSession,
      foldSession,
      foldId,
    )) as { session: string; id: string; data: string }[];
    if (!rows.length) break;
    foldSession = rows.at(-1)!.session;
    foldId = rows.at(-1)!.id;

    for (const row of rows) {
      if (signal?.aborted) return { aborted: true, completed: false, migratedBlobs, updatedRows, missingBlobs, transientErrors };
      if (!row.data.includes("blob-")) continue;
      try {
        const sessionObj = await getSession(row.session);
        if (!sessionObj) continue;
        const ids = new Set<string>();
        collectBlobUrls(row.data, ids);
        if (!ids.size) continue;
        const map = new Map<string, string>();
        for (const blobId of ids) {
          const res = await exportScopedBlob(sessionObj, blobId, "media");
          if (res) map.set(blobId, res.url);
        }
        if (!map.size) continue;
        const changed = await store.transaction(async () => {
          const fresh = (await store.one("SELECT data FROM folds WHERE session=? AND id=?", row.session, row.id)) as { data: string } | undefined;
          if (!fresh) return false;
          const r = replaceBlobUrls(fresh.data, map);
          if (!r.changed) return false;
          await store.run("UPDATE folds SET data=? WHERE session=? AND id=?", r.value, row.session, row.id);
          return true;
        });
        if (changed) updatedRows++;
      } catch (error) {
        if (isAbortLike(error, signal)) return { aborted: true, completed: false, migratedBlobs, updatedRows, missingBlobs, transientErrors };
        transientErrors++;
      }
    }
    await maybeYield();
  }

  // Phase 7: Only purge legacy tables and mark done when zero transient errors occurred.
  if (transientErrors > 0 || signal?.aborted) {
    return { aborted: Boolean(signal?.aborted), completed: false, migratedBlobs, updatedRows, missingBlobs, transientErrors };
  }

  try {
    await store.run("DELETE FROM blob_access");
    await store.run("DELETE FROM blob_user_access");
    for (;;) {
      if (signal?.aborted) return { aborted: true, completed: false, migratedBlobs, updatedRows, missingBlobs, transientErrors };
      const rows = (await store.all(`SELECT id,data FROM blobs LIMIT ${PURGE_BATCH}`)) as { id: string; data: Uint8Array }[];
      if (!rows.length) break;
      for (const row of rows) {
        await store.removeBlobRecord(row.id, parseBlobRef(row.data));
      }
      await maybeYield();
    }
    await store.put(BLOBS_MIGRATED_KEY, { at: Date.now(), migratedBlobs, updatedRows, missingBlobs });
    return { completed: true, migratedBlobs, updatedRows, missingBlobs, transientErrors: 0 };
  } catch (error) {
    if (isAbortLike(error, signal)) return { aborted: true, completed: false, migratedBlobs, updatedRows, missingBlobs, transientErrors };
    throw error;
  }
}
