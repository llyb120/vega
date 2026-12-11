import * as filesystem from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import type { Obj } from "./util";

function isWithinDownloadDir(path: unknown, directory: string): path is string {
  return typeof path === "string" && isAbsolute(path) && dirname(resolve(path)) === directory && path === resolve(path);
}

async function isRegularFile(path: string, fs: typeof filesystem): Promise<boolean> {
  try {
    return (await fs.lstat(path)).isFile();
  } catch {
    return false;
  }
}

async function sanitizeDownloadRow(row: Obj, directory: string, fs: typeof filesystem): Promise<Obj> {
  if (!row || typeof row !== "object" || row.state === "complete") return row;
  const next: Obj = { ...row, readable: false };
  const rawPath = row.path;
  if (typeof rawPath === "string" && rawPath) {
    const inDir = isWithinDownloadDir(rawPath, directory);
    const finalized = inDir ? await isRegularFile(rawPath, fs) : false;
    const hasPartialFile = inDir ? await isRegularFile(`${rawPath}.crdownload`, fs) : false;
    if (!finalized) {
      delete next.path;
      next.pendingPath = rawPath;
      next.exists = false;
    }
    if (hasPartialFile) next.hasPartialFile = true;
  } else {
    next.exists = false;
  }
  return next;
}

function isStalledFullBytes(row: Obj | undefined): boolean {
  if (!row || row.state !== "in_progress") return false;
  const received = Number(row.bytesReceived);
  const total = Number(row.totalBytes);
  return Number.isFinite(received) && Number.isFinite(total) && total > 0 && received >= total;
}

/** Office spreadsheet rows, matched by MIME or by any known file path/URL of the record. */
export function isXlsxDownloadRow(row: Obj): boolean {
  const mime = String(row?.mime || "").toLowerCase();
  if (mime.includes("spreadsheetml") || mime.includes("ms-excel")) return true;
  // The right boundary tolerates Content-Disposition style suffixes (?query, #hash, quotes, &a=b, %2E encoded params).
  return [row?.path, row?.pendingPath, row?.url, row?.finalUrl].some(
    (value) => typeof value === "string" && /\.xls[xm](?:$|[?#\s"'&%])/i.test(value),
  );
}

/** Guidance appended to in-progress receipts so a slow export is read on demand instead of waited out. */
function progressGuidance(row: Obj): string {
  const total = Number(row?.totalBytes) || 0;
  const received = Number(row?.bytesReceived) || 0;
  if (isXlsxDownloadRow(row) && (total >= 8 << 20 || received >= 4 << 20)) {
    return `也可以无需等整包下完：直接调用 browser_download(downloadId="${row.id}", sheet="目标页签名") 远程按需解析单工作表并提取高清原图（不确定页签名先传 sheet="*" 列出全部页签与文字索引）。`;
  }
  if (!isXlsxDownloadRow(row) && total >= 16 << 20) {
    return `也可直接调用 browser_download(downloadId="${row.id}", accelerate=true) 切换服务端并发分片加速下载。`;
  }
  return "";
}

// Lists are browser-wide. Only verify the exact record requested, never guess which click created it.
export async function privateDownloadReceipt(result: Obj, id: unknown, directory: string, fs = filesystem): Promise<Obj> {
  const rawDownloads: Obj[] | undefined = Array.isArray(result.downloads) ? result.downloads : undefined;
  const sanitizedDownloads = rawDownloads
    ? await Promise.all(rawDownloads.map((row) => sanitizeDownloadRow(row, directory, fs)))
    : rawDownloads;
  const sanitizedSingle = result.download && typeof result.download === "object"
    ? (sanitizedDownloads?.find((row) => row.id === result.download.id) ?? await sanitizeDownloadRow(result.download, directory, fs))
    : result.download;
  const receipt: Obj = {
    ...result,
    ...(sanitizedDownloads ? { downloads: sanitizedDownloads } : {}),
    ...(result.download !== undefined ? { download: sanitizedSingle } : {}),
    directory,
  };
  if (!sanitizedDownloads?.length) return { ...receipt, notice: "未检测到匹配的下载记录；大表格/大文件页面可能仍在服务端打包生成（常需 10–30 秒），请先 wait 数秒后再次调用 browser_debug(kind=\"downloads\") 复查，切勿重复点击导出或过早放弃。" };
  const item: Obj | undefined = id ? sanitizedDownloads.find((row: Obj) => row.id === id) : undefined;
  if (!item) {
    const inProgressRows = sanitizedDownloads.filter((row: Obj) => row?.state === "in_progress");
    const inProgressHint = inProgressRows.length
      ? inProgressRows.some(isStalledFullBytes)
        ? ' 注意：存在已收齐字节但仍停留在 state=in_progress 的下载（文件尚未完成重命名/落盘，readable=false），切勿对 pendingPath 调用 read，也严禁切换 target="client"；请稍等数秒后用 downloadId 复查，若持续未变为 complete 请标为未确认并改用接口/页面证据。'
        : ' 注意：state=in_progress 的下载尚未落盘（readable=false），切勿提前调用 read，也不要切换 target="client"；请稍等数秒后用 downloadId 复查直到 state=complete。'
      : "";
    const guidance = inProgressRows.filter((row: Obj) => !isStalledFullBytes(row)).map(progressGuidance).find(Boolean) || "";
    return { ...receipt, notice: `${result.notice || ""} 按时间和文件名确认后，用 downloadId 核实文件是否仍在私有目录。${inProgressHint}${guidance}` };
  }
  if (item.state === "interrupted") {
    const bytesReceived = Number(item.bytesReceived) || 0;
    const totalBytes = Number.isFinite(Number(item.totalBytes)) ? Number(item.totalBytes) : -1;
    const canResume = Boolean(item.canResume);
    const resumeAttempts = Number(result.resumeAttempts) || 0;
    const errorCode = item.error || "UNKNOWN";
    const progress = totalBytes > 0 ? `${bytesReceived}/${totalBytes}` : `${bytesReceived}/unknown`;
    const rangeErr = typeof result.rangeFallbackError === "string" && result.rangeFallbackError ? result.rangeFallbackError : "";
    const authIssue = /UNAUTHORIZED|FORBIDDEN|AUTH|401|403/i.test(String(errorCode)) || /HTTP 40[13]/i.test(rangeErr);
    const actionHint = authIssue
      ? "疑似登录态或临时签名权限失效，请先确认来源页面登录状态或重新获取最新附件直链。"
      : canResume
        ? `可调用 browser_download(downloadId="${item.id}") 继续续传已有进度，无需从 0 重下。`
        : "当前下载不可直接续传，请回到来源页面重新获取最新直链并携带 tab 参数重试 browser_download。";
    return {
      ...receipt,
      error: errorCode,
      bytesReceived,
      totalBytes,
      canResume,
      resumeAttempts,
      notice: `下载中断（error=${errorCode}，进度 ${progress} 字节，canResume=${canResume}，已自动续传 ${resumeAttempts} 次${rangeErr ? `，Range 分片兜底失败：${rangeErr}` : ""}）。${actionHint}`,
    };
  }
  if (item.state !== "complete") {
    const received = Number(item.bytesReceived) || 0;
    const total = Number.isFinite(Number(item.totalBytes)) ? Number(item.totalBytes) : -1;
    const stalled = isStalledFullBytes(item);
    // Already-complete bytes waiting on a rename get no download advice: the transfer is over.
    const guidance = stalled ? "" : progressGuidance(item);
    return {
      ...receipt,
      notice: stalled
        ? `下载 ${item.id} 已接收全部字节（${received}/${total}），但 Chrome 状态仍为 in_progress、尚未完成落盘（readable=false${item.hasPartialFile ? "，目录中仅存在 .crdownload 临时文件" : ""}）。切勿对 pendingPath 调用 read，也严禁传 target="client"；可稍后复查 downloadId，若长时间未变为 complete 请如实标注未确认。${guidance}`
        : `下载 ${item.id} 仍在进行中（state=${item.state || "in_progress"}，进度 ${received}/${total} 字节，readable=false），尚未落盘。请勿调用 read 或切换 target="client"，稍后继续用 downloadId 复查。${guidance}`,
    };
  }
  const path = item.path;
  if (!isWithinDownloadDir(path, directory))
    return { ...receipt, saved: false, notice: "Chrome 报告下载完成，但路径不在当前下载目录（可能是历史记录）；未确认保存位置。" };
  try {
    if (!(await fs.lstat(directory)).isDirectory() || !(await fs.lstat(path)).isFile())
      return { ...receipt, saved: false, notice: "Chrome 报告下载完成，但私有下载目录中未找到对应的常规文件。" };
    return { ...receipt, saved: true, savedPath: path, notice: "已确认文件在服务端下载目录。" };
  } catch (error: any) {
    return { ...receipt, saved: false, notice: `Chrome 报告下载完成，但目前无法确认文件：${error.code || "文件不可访问"}。不要重复提交导出。` };
  }
}
