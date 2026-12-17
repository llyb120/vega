import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import sharp from "sharp";
import { ATTACHMENT_BYTES } from "./attachments";
import { jpegDimensions } from "./browser-live";
import { credentialOrigins, type CredentialBinding } from "./credentials";
import type { Files } from "./files";
import { findFfmpegBinaries, probeVideo } from "./media";
import type { Session } from "./store";
import { assert, id, type Obj } from "./util";

const FPS = 15;
const MAX_CLIPS = 12, MAX_BYTES = 24 << 20;
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const exec = promisify(execFile);
type Frame = { ms: number; data: Buffer; width: number; height: number };
type Clip = { id: string; frames: Frame[]; size: number };

function safeView(view?: Obj) {
  return !!view && /^https?:\/\//i.test(view.url) && !view.loadingState &&
    !/\/(?:ui-sandbox|s)\/sb-|(?:[/?#.&_-]|^)(?:login|sign[-_]?in|oauth|sso|auth|passport|captcha|otp|token|access_token|password)(?:[=/?#.&_-]|$)/i.test(view.url) &&
    !/验证码|扫码登录|账号密码|密码登录|one.time (?:password|code)|ERR_(?:CONNECTION|NAME_NOT|TIMED_OUT)/i.test([view.title, view.text].join(" ")) &&
    Array.isArray(view.items) && !view.items.some((item: Obj) => item?.password || item?.val === "***" || item?.editable && /密码|password|otp|验证码/i.test(item.name));
}

export function canRecord(steps: Obj[], view: Obj | undefined, credentials: CredentialBinding[]) {
  return safeView(view) && steps.some(s => s.op !== "wait") &&
    !steps.some(s => s.op === "upload" || (s.op === "press" && /[+](?:v|x|c)$/i.test(s.key)) ||
      (s.op === "type" && (credentialOrigins(s.text, credentials).length || /^\s*\d{4,8}\s*$/.test(s.text))));
}

// Only the current Tools instance can redeem these candidates. No raw frames in history,
// the shared ledger or the file archive. Closing the run discards unselected attempts.
export class BrowserClips {
  private pending: Clip[] = [];
  clear() { this.pending = []; }

  remember(result: Obj, steps: number) {
    const { recording, view } = result;
    if (result.ok !== true || result.executed === false || result.error || result.completed !== steps ||
        (result.status && result.status !== "executed") || result.observationError ||
        result.openedTabs?.length || result.viewError || view?.screenshotError || !safeView(view) ||
        !Array.isArray(recording?.frames) || recording.frames.length < 2 || recording.frames.length > 96) return;
    const frames: Frame[] = [];
    let size = 0;
    for (const f of [...recording.frames, { data: view.screenshotB64, ms: recording.endMs }]) {
      if (typeof f?.data !== "string" || f.data.length > (4 << 20) ||
          !Number.isInteger(f.ms) || f.ms < (frames.at(-1)?.ms ?? 0) || f.ms > 30_000) return;
      const data = Buffer.from(f.data, "base64");
      const dims = jpegDimensions(data);
      size += data.length;
      if (!dims || dims.width < 2 || dims.height < 2 || dims.width * dims.height > 10_000_000 || size > (10 << 20)) return;
      if (!frames.at(-1)?.data.equals(data)) frames.push({ ms: f.ms, data, ...dims });
    }
    if (frames.length < 2) return;
    const clip = { id: id("clip-").slice(0, 13), frames, size };
    this.pending.push(clip);
    while (this.pending.length > MAX_CLIPS || this.pending.reduce((n, c) => n + c.size, 0) > MAX_BYTES)
      this.pending.shift();
    return clip.id;
  }

  async export(ids: string[], files: Files, session: Session, signal: AbortSignal) {
    // Retain actual execution order even if the selection was supplied out of order.
    const selected = this.pending.filter(c => ids.includes(c.id));
    assert(selected.length && selected.length === ids.length, "只能选择本轮已有且不重复的 clipId。缺失时改用真实截图，勿重放操作");
    const bins = await findFfmpegBinaries();
    if (!bins) return;
    const dir = await mkdtemp(join(tmpdir(), "vega-verification-"));
    try {
      const output = join(dir, "verification.mp4");
      const frames = await compactFrames(selected, signal);
      if (frames.length < 2) return;
      const proc = exec(bins.ffmpeg, [
        "-v", "error", "-xerror", "-f", "image2pipe", "-framerate", String(FPS), "-c:v", "mjpeg",
        "-threads", "2", "-i", "pipe:0", "-an", "-c:v", "libx264", "-preset", "veryfast",
        "-pix_fmt", "yuv420p", "-threads", "2", "-crf", "19", "-movflags", "+faststart", output,
      ], { signal, timeout: 30_000, windowsHide: true });
      await Promise.all([proc, pipeline(videoFrames(frames), proc.child.stdin!, { signal })]);
      assert((await stat(output)).size <= ATTACHMENT_BYTES, "视频超过文件上限");
      const probe = await probeVideo(output, signal);
      assert(probe.videoCodec === "h264" && probe.durationSec > 0, "视频无法播放");
      const data = await readFile(output);
      signal.throwIfAborted();
      const path = await files.writeFallback(session, join("media", "verification-" + digest(data) + ".mp4"), data);
      this.pending = this.pending.filter(c => !selected.includes(c));
      return { url: files.url(path), durationSec: probe.durationSec, clips: selected.length };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

// JPEG quality, clocks and tiny repaints can change the bytes of a still page.
// Compare a small thumbnail against the last *retained* frame so gradual changes
// accumulate. Never carry wall-clock time (model thinking) across actions.
function sameScreen(a: Buffer, b: Buffer) {
  let changed = 0;
  for (let i = 0; i < a.length; i += 3) {
    if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) > 18 &&
        ++changed >= 5) return false;
  }
  return true;
}

type TimedFrame = { frame: Frame; count: number };
async function compactFrames(clips: Clip[], signal: AbortSignal) {
  const timeline: TimedFrame[] = [];
  let previous: Buffer | undefined;
  for (const { frames } of clips) {
    let lastMs: number | undefined;
    for (const frame of frames) {
      signal.throwIfAborted();
      const sample = await sharp(frame.data, { limitInputPixels: 10_000_000 })
        .resize(160, 90, { fit: "fill" }).toColourspace("srgb").removeAlpha().raw().toBuffer();
      const last = timeline.at(-1);
      if (last && previous && sameScreen(previous, sample)) {
        if (frame === frames.at(-1)) last.frame = frame;
        continue;
      }
      if (last) {
        // A cut gets a brief pause. Within an action cap still gaps at 1/3 second.
        last.count = lastMs === undefined ? 10 : Math.max(1, Math.min(5, Math.round((frame.ms - lastMs) * FPS / 1000)));
      }
      timeline.push({ frame, count: 18 }); // hold the final outcome for 1.2 s
      previous = sample;
      lastMs = frame.ms;
    }
  }
  if (timeline.length) timeline[0].count = Math.max(6, timeline[0].count);
  return timeline;
}

// The verified screenshot and the stream may have different sizes.
async function* videoFrames(timeline: TimedFrame[]) {
  const first = timeline[0].frame;
  const scale = Math.min(1, 1440 / first.width, 1080 / first.height);
  const width = 2 * Math.floor(first.width * scale / 2), height = 2 * Math.floor(first.height * scale / 2);
  for (const { frame, count } of timeline) {
    const jpeg = frame.width === width && frame.height === height ? frame.data :
      await sharp(frame.data, { limitInputPixels: 10_000_000 }).resize(width, height, { fit: "contain" }).jpeg({ quality: 88 }).toBuffer();
    for (let n = 0; n < count; n++) yield jpeg;
  }
}

// A client-side task can attach its server-side verification movie. Never turn
// arbitrary archive URLs into filesystem paths or read another task's media.
export async function verificationAttachment(files: Files, session: Session, url: string) {
  const hash = /\/media\/verification-([a-f0-9]{64})\.mp4$/.exec(url)?.[1];
  assert(hash && session.taskId && session.employeeId, "仅支持当前任务的浏览器验证视频");
  const path = join(files.dir(session), "media", "verification-" + hash + ".mp4");
  assert(files.url(path) === url, "仅支持当前任务的浏览器验证视频");
  const data = await readFile(path);
  assert(digest(data) === hash, "验证视频已变化");
  return { name: "浏览器验证-" + hash.slice(0, 8) + ".mp4", data };
}
