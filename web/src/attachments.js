import { getCurrentScope, onScopeDispose, ref } from "vue";
import { isTransportStream, VIDEO_PREFIX_BYTES } from "../../shared/transport-stream.js";
import { archiveURL } from "./markdown.js";

// Composer attachments: at most 16 per message; inline JSON attachments <= 25MiB each / 64MiB total,
// and video files up to 256MiB stream directly to POST /api/uploads without base64 bloat.
export const IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp"];
export const ATTACHMENTS_MAX = 16, ATTACHMENT_BYTES = 25 << 20, ATTACHMENTS_BYTES = 64 << 20;
export const VIDEO_UPLOAD_MAX_BYTES = 256 << 20;
const VIDEO_STREAM_THRESHOLD = 10 << 20;
const VIDEO_EXT_RE = /\.(?:mp4|mov|webm|mkv|avi|m4v|flv|wmv|ogv|3gp)$/i;

let uploadCsrfToken = "";
export function setUploadCsrf(token) {
  uploadCsrfToken = token || "";
}

export const isVideo = (item) =>
  Boolean(item && (String(item.mime || item.type || "").toLowerCase().startsWith("video/") || VIDEO_EXT_RE.test(String(item.name || ""))));

export const isImage = (item) => Boolean(item && IMAGE_MIMES.includes(item.mime || item.type));

export const isUploadAborted = (error) => Boolean(error && (error.aborted || error.name === "AbortError"));

function makeAbortError() {
  return Object.assign(Error("已取消上传"), { name: "AbortError", aborted: true });
}

function createPreviewUrl(file, mime) {
  if (!IMAGE_MIMES.includes(mime)) return "";
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return "";
  if (typeof Blob === "undefined" || !(file instanceof Blob)) return "";
  try {
    return URL.createObjectURL(file);
  } catch {
    return "";
  }
}

/** Revoke a single attachment item's local object URL thumbnail if present. */
export function revokeAttachmentPreview(item) {
  if (!item?.previewUrl) return;
  const url = item.previewUrl;
  item.previewUrl = "";
  if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    try { URL.revokeObjectURL(url); } catch {}
  }
}

/** Revoke local object URL thumbnails for a list of attachment items. */
export function revokeAttachmentPreviews(items = []) {
  for (const item of items || []) revokeAttachmentPreview(item);
}

/** Remove one attachment at `index` from a mutable list and automatically revoke its preview URL. */
export function removeAttachment(items, index) {
  if (!Array.isArray(items) || index < 0 || index >= items.length) return undefined;
  const [removed] = items.splice(index, 1);
  revokeAttachmentPreview(removed);
  return removed;
}

/** Clear all attachments from a mutable list and automatically revoke all preview URLs. */
export function clearAttachments(items) {
  if (!Array.isArray(items)) return [];
  revokeAttachmentPreviews(items);
  items.length = 0;
  return items;
}

function streamUploadFile(file, csrf, { onProgress, signal } = {}) {
  if (signal?.aborted) return Promise.reject(makeAbortError());
  if (typeof XMLHttpRequest !== "undefined") {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let settled = false;
      const cleanup = () => { signal?.removeEventListener("abort", onAbort); };
      const finishResolve = (value) => { if (settled) return; settled = true; cleanup(); resolve(value); };
      const finishReject = (err) => { if (settled) return; settled = true; cleanup(); reject(err); };
      const onAbort = () => {
        try { xhr.abort(); } catch {}
        finishReject(makeAbortError());
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      xhr.open("POST", "/api/uploads", true);
      xhr.withCredentials = true;
      if (csrf) xhr.setRequestHeader("X-CSRF-Token", csrf);
      xhr.setRequestHeader("X-File-Name", encodeURIComponent(file.name || "video.mp4"));
      xhr.setRequestHeader("X-File-Mime", file.type || "application/octet-stream");
      xhr.setRequestHeader("Content-Type", "application/octet-stream");

      if (xhr.upload) {
        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable && ev.total > 0) onProgress?.(ev.loaded, ev.total);
        };
      }
      xhr.onabort = () => finishReject(makeAbortError());
      xhr.onerror = () => finishReject(Error("上传失败：网络错误"));
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress?.(file.size || 1, file.size || 1);
          try {
            finishResolve(JSON.parse(xhr.responseText || "{}"));
          } catch {
            finishReject(Error("上传响应解析失败"));
          }
          return;
        }
        let msg = `上传失败（HTTP ${xhr.status}）`;
        try {
          const err = JSON.parse(xhr.responseText || "{}");
          msg = err?.message || err?.statusMessage || msg;
        } catch {}
        finishReject(Error(msg));
      };
      xhr.send(file);
    });
  }

  // Fallback for non-browser environments without XMLHttpRequest.
  return fetch("/api/uploads", {
    method: "POST",
    credentials: "same-origin",
    signal,
    headers: {
      ...(csrf ? { "X-CSRF-Token": csrf } : {}),
      "X-File-Name": encodeURIComponent(file.name || "video.mp4"),
      "X-File-Mime": file.type || "application/octet-stream",
      "Content-Type": "application/octet-stream",
    },
    body: file,
  }).then(async (response) => {
    if (!response.ok) {
      let msg = `上传失败（HTTP ${response.status}）`;
      try {
        const err = await response.json();
        msg = err?.message || err?.statusMessage || msg;
      } catch {}
      throw Error(msg);
    }
    onProgress?.(file.size || 1, file.size || 1);
    return await response.json();
  }).catch((err) => {
    if (signal?.aborted || err?.name === "AbortError") throw makeAbortError();
    throw err;
  });
}

/**
 * Reads picked files into composer items `{ name, size, mime, data, previewUrl? }`
 * or pre-uploaded `{ name, size, mime, url }`.
 * Supports optional `{ csrf, onProgress(percent, { loaded, total }), signal }`.
 */
export async function readAttachments(picked, current = [], options = {}) {
  const incoming = [...picked];
  if (current.length + incoming.length > ATTACHMENTS_MAX) throw Error(`每条消息最多 ${ATTACHMENTS_MAX} 个附件`);
  const csrf = options.csrf ?? uploadCsrfToken;
  const signal = options.signal;
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;
  if (signal?.aborted) throw makeAbortError();

  let inlineTotal = current.reduce((sum, item) => sum + ((item.url || item.blobId) && item.data === undefined ? 0 : item.size || 0), 0);
  const plan = await Promise.all(incoming.map(async (file) => {
    let mime = file.type || "application/octet-stream";
    if (/\.ts$/i.test(file.name) && file.slice) {
      const head = new Uint8Array(await file.slice(0, VIDEO_PREFIX_BYTES).arrayBuffer());
      if (isTransportStream(head)) mime = "video/mp2t";
      else if (mime.startsWith("video/")) mime = "text/plain";
    }
    const video = isVideo({ name: file.name, mime });
    const shouldStream = Boolean(video && (file.size > ATTACHMENT_BYTES || (csrf && file.size > VIDEO_STREAM_THRESHOLD)));
    if (shouldStream) {
      if (file.size > VIDEO_UPLOAD_MAX_BYTES) throw Error("单个视频附件不能超过 256MiB");
    } else {
      if (file.size > ATTACHMENT_BYTES) throw Error("单个附件不能超过 25MiB");
      inlineTotal += file.size;
      if (inlineTotal > ATTACHMENTS_BYTES) throw Error("附件总大小不能超过 64MiB");
    }
    return { file, shouldStream, mime };
  }));

  const weights = plan.map(({ file }) => Math.max(1, Number(file.size) || 1));
  const totalBytes = weights.reduce((sum, n) => sum + n, 0);
  const loadedBytes = weights.map(() => 0);
  const report = (index, loaded, total) => {
    if (!onProgress) return;
    const ratio = total > 0 ? Math.min(1, Math.max(0, loaded / total)) : 1;
    loadedBytes[index] = weights[index] * ratio;
    const sum = loadedBytes.reduce((acc, n) => acc + n, 0);
    const pct = totalBytes > 0 ? Math.min(100, Math.max(0, Math.round((sum / totalBytes) * 100))) : 100;
    onProgress(pct, { loaded: Math.round(sum), total: totalBytes });
  };

  const createdItems = [];
  try {
    const results = await Promise.all(plan.map(({ file, shouldStream, mime }, index) => {
      if (shouldStream) {
        return streamUploadFile(file, csrf, {
          signal,
          onProgress: (loaded, total) => report(index, loaded, total),
        });
      }
      return new Promise((resolve, reject) => {
        if (signal?.aborted) { reject(makeAbortError()); return; }
        const reader = new FileReader();
        let settled = false;
        const cleanup = () => { signal?.removeEventListener("abort", onAbort); };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          try { reader.abort?.(); } catch {}
          reject(makeAbortError());
        };
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
        reader.onprogress = (ev) => {
          if (ev.lengthComputable && ev.total > 0) report(index, ev.loaded, ev.total);
        };
        reader.onabort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(makeAbortError());
        };
        reader.onload = () => {
          if (settled) return;
          settled = true;
          cleanup();
          report(index, weights[index], weights[index]);
          const previewUrl = createPreviewUrl(file, mime);
          const item = {
            name: file.name,
            size: file.size,
            mime,
            data: String(reader.result).split(",")[1] || "",
            ...(previewUrl ? { previewUrl } : {}),
          };
          createdItems.push(item);
          resolve(item);
        };
        reader.onerror = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(Error("读取附件失败：" + file.name));
        };
        reader.readAsDataURL(file);
      });
    }));
    onProgress?.(100, { loaded: totalBytes, total: totalBytes });
    return results;
  } catch (err) {
    revokeAttachmentPreviews(createdItems);
    throw err;
  }
}

function extractClipboardFiles(clipboard) {
  if (!clipboard) return [];
  const items = [...(clipboard.items || [])];
  if (items.length) {
    const fileItems = items.filter((item) => item.kind === "file");
    if (!fileItems.length) return [];
    const extracted = fileItems.map((item) => item.getAsFile?.()).filter(Boolean);
    if (extracted.length) return extracted;
  }
  return [...(clipboard.files || [])].filter(Boolean);
}

function hasTransferFiles(dataTransfer) {
  if (!dataTransfer) return false;
  if (dataTransfer.types) {
    const types = [...dataTransfer.types];
    if (types.includes("Files")) return true;
  }
  if (dataTransfer.files?.length) return true;
  if (dataTransfer.items?.length) return [...dataTransfer.items].some((item) => item.kind === "file");
  return false;
}

function extractDropFiles(dataTransfer) {
  if (!dataTransfer) return [];
  const direct = [...(dataTransfer.files || [])].filter(Boolean);
  if (direct.length) return direct;
  return [...(dataTransfer.items || [])]
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile?.())
    .filter(Boolean);
}

/**
 * Composer attachment input helper:
 * - Serial queue for concurrent file picks/pastes/drops (never drops files while uploading)
 * - Supports pasting any file type (while preserving native text paste)
 * - Drag-and-drop state & handlers (`dragging`, `dragenter`, `dragover`, `dragleave`, `drop`)
 * - Real-time `progress` (0..100) and `cancelUpload()` via AbortController passed to `add(picked, { signal, onProgress })`
 * - Preview cleanup helpers (`remove`, `clear`, `revoke`, `revokeAll`)
 */
export function useAttachmentInput(add) {
  const uploading = ref(false);
  const progress = ref(0);
  const queuedCount = ref(0);
  const dragging = ref(false);

  const pendingQueue = [];
  let processing = false;
  let activeController = null;
  let dragDepth = 0;

  function syncQueueCount(activeBatchSize = 0) {
    queuedCount.value = activeBatchSize + pendingQueue.reduce((sum, job) => sum + job.batch.length, 0);
  }

  async function drain() {
    if (processing) return;
    processing = true;
    uploading.value = true;
    while (pendingQueue.length) {
      const job = pendingQueue.shift();
      syncQueueCount(job.batch.length);
      progress.value = 0;
      const controller = new AbortController();
      activeController = controller;
      const ctx = {
        signal: controller.signal,
        onProgress: (pct) => {
          if (activeController === controller) {
            progress.value = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
          }
        },
      };
      let result, failed = false, failure;
      try {
        result = await add(job.batch, ctx);
      } catch (err) {
        if (!isUploadAborted(err)) {
          failed = true;
          failure = err;
        }
      } finally {
        if (activeController === controller) activeController = null;
      }
      if (!pendingQueue.length) {
        processing = false;
        uploading.value = false;
        progress.value = 0;
        queuedCount.value = 0;
      } else {
        syncQueueCount(0);
      }
      if (failed) job.reject(failure);
      else job.resolve(result);
    }
    processing = false;
    uploading.value = false;
    progress.value = 0;
    queuedCount.value = 0;
  }

  function read(picked) {
    const batch = [...(picked || [])].filter(Boolean);
    if (!batch.length) return;
    return new Promise((resolve, reject) => {
      pendingQueue.push({ batch, resolve, reject });
      syncQueueCount(activeController ? 1 : 0);
      void drain();
    });
  }

  function cancelUpload() {
    const dropped = pendingQueue.splice(0, pendingQueue.length);
    for (const job of dropped) job.resolve(undefined);
    if (activeController) {
      const ctrl = activeController;
      activeController = null;
      ctrl.abort();
    }
    progress.value = 0;
    queuedCount.value = 0;
  }

  function upload(event) {
    const picked = [...(event?.target?.files || [])];
    if (event?.target) event.target.value = "";
    return read(picked);
  }

  function paste(event) {
    const files = extractClipboardFiles(event?.clipboardData);
    if (!files.length) return;
    event.preventDefault();
    return read(files);
  }

  function dragenter(event) {
    if (!hasTransferFiles(event?.dataTransfer)) return;
    event.preventDefault();
    dragDepth++;
    dragging.value = true;
  }

  function dragover(event) {
    if (!hasTransferFiles(event?.dataTransfer)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      try { event.dataTransfer.dropEffect = "copy"; } catch {}
    }
    dragging.value = true;
  }

  function dragleave(event) {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!event?.relatedTarget || !event?.currentTarget?.contains?.(event.relatedTarget)) {
      dragDepth = 0;
    }
    if (dragDepth === 0) dragging.value = false;
  }

  function drop(event) {
    dragDepth = 0;
    dragging.value = false;
    if (!hasTransferFiles(event?.dataTransfer)) return;
    event.preventDefault();
    const files = extractDropFiles(event.dataTransfer);
    return read(files);
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      cancelUpload();
    });
  }

  return {
    uploading,
    progress,
    queuedCount,
    dragging,
    upload,
    paste,
    dragenter,
    dragover,
    dragleave,
    drop,
    addFiles: read,
    cancelUpload,
    remove: removeAttachment,
    clear: clearAttachments,
    revoke: revokeAttachmentPreview,
    revokeAll: revokeAttachmentPreviews,
  };
}

/** The message body fields for composer items (a file's size is only shown on the unsent copy; the server measures it). */
export function attachmentPayload(items = []) {
  return {
    images: items.filter(isImage).map(({ mime, data }) => ({ mime, data })),
    files: items.filter((item) => !isImage(item)).map(({ name, size, mime, data, url, blobId }) => (
      url && data === undefined
        ? { name, size, mime, url }
        : blobId && data === undefined
          ? { name, size, mime, blobId }
          : { name, size, mime, data }
    )),
  };
}

export function formatSize(bytes = 0) {
  return bytes < 1024 ? `${bytes} B` : bytes < 1 << 20 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1 << 20)).toFixed(1)} MB`;
}

/** Stable key for a stored file attachment (pure-file URL or legacy blobId). */
export const fileKey = (file) => file?.url || file?.blobId || "";

/** Download link of a stored file; the server sends non-image types as an attachment with this name. */
export const fileUrl = (file, debug = false) => {
  const source = file?.url || (file?.blobId ? `/api/blobs/${encodeURIComponent(file.blobId)}` : "");
  if (!source) return "";
  const base = archiveURL(source, debug);
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}name=${encodeURIComponent(file.name || "file")}`;
};

/** Inline streaming URL for video files (supports HTTP Range seeking). */
export const videoUrl = (file, debug = false) => {
  const source = file?.url || (file?.blobId ? `/api/blobs/${encodeURIComponent(file.blobId)}` : "");
  if (!source) return "";
  const base = archiveURL(source, debug);
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}inline=1`;
};
