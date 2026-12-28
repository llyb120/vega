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
import { captionKey, captionTimeline, renderCaptionBands, type ClipCaption, type CaptionFrame, type CaptionBand } from "./browser-video-caption";

const FPS = 15;
const HARD_INPUT_MAX_FRAMES = 600;
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const exec = promisify(execFile);

export type Frame = { ms: number; data: Buffer; width: number; height: number };
export type ClipMeta = {
  partial?: boolean;
  completed?: number;
  totalSteps?: number;
  error?: string;
  trail?: string[];
  url?: string;
  caption?: ClipCaption;
};
export type Clip = { id: string; frames: Frame[]; size: number } & ClipMeta;

export type VideoTrimConfig = {
  /** Export frame rate (15 fps). */
  fps: number;
  /** Thumbnail dimensions used for perceptual frame diffing. */
  diffWidth: number;
  diffHeight: number;
  /** Per-channel RGB delta threshold (0-255) for a thumbnail pixel to count as changed. */
  diffChannelThreshold: number;
  /** Minimum changed thumbnail pixels required to treat two frames as visually distinct. */
  diffMinPixels: number;
  /** Minimum hold for the opening frame of the video (ms). */
  startHoldMs: number;
  /** Minimum hold for a settled or discrete intermediate state (ms). */
  minStateHoldMs: number;
  /** Inter-frame gap threshold below which frames in multi-frame bursts stay real-time motion (ms). */
  continuousMotionMs: number;
  /** Cap for intra-clip still/waiting gaps so idle waits are gently trimmed without flashing (ms). */
  maxIntraClipGapMs: number;
  /** Pause at the end of a clip before moving to the next clip (ms). */
  clipBoundaryHoldMs: number;
  /** Minimum hold for the opening frame of a clip after a scene cut to a different screen (ms). */
  sceneCutStartHoldMs: number;
  /** Hold for the final outcome frame of the video (ms). */
  endHoldMs: number;
  /** Keep partial multi-step clips when >=1 step completed on a safe page before a later step failed. */
  allowPartialClips: boolean;
  /** How many consecutive identical no-progress retry clips to keep AFTER the first attempt (0 = keep 1st only). */
  maxConsecutiveDuplicateRetries: number;
  /** Maximum peak changed-pixel ratio for a same-start/same-end clip to be classified as a no-progress retry. */
  duplicateRetryMaxPeakDiffRatio: number;
  /** Per-clip frame/byte/duration limits (frames/bytes thin gracefully instead of discarding the whole clip). */
  maxClipFrames: number;
  maxClipBytes: number;
  maxClipDurationMs: number;
  /** In-memory pending clip buffer bounds. */
  maxPendingClips: number;
  maxPendingBytes: number;
};

export const DEFAULT_VIDEO_TRIM_CONFIG: Readonly<VideoTrimConfig> = Object.freeze({
  fps: FPS,
  diffWidth: 320,
  diffHeight: 180,
  diffChannelThreshold: 12,
  diffMinPixels: 4,
  startHoldMs: 800,
  minStateHoldMs: 400,
  continuousMotionMs: 160,
  maxIntraClipGapMs: 1000,
  clipBoundaryHoldMs: 800,
  sceneCutStartHoldMs: 600,
  endHoldMs: 1600,
  allowPartialClips: true,
  maxConsecutiveDuplicateRetries: 0,
  duplicateRetryMaxPeakDiffRatio: 0.02,
  maxClipFrames: 160,
  maxClipBytes: 16 << 20,
  maxClipDurationMs: 60_000,
  maxPendingClips: 24,
  maxPendingBytes: 48 << 20,
});

function envInt(name: string, fallback: number, min: number, max: number) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}

function envFloat(name: string, fallback: number, min: number, max: number) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

function envBool(name: string, fallback: boolean) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  if (/^(1|true|yes|on)$/i.test(raw.trim())) return true;
  if (/^(0|false|no|off)$/i.test(raw.trim())) return false;
  return fallback;
}

function clampNum(v: number | undefined, fallback: number, min: number, max: number, round = true) {
  if (v === undefined || !Number.isFinite(v)) return fallback;
  const clamped = Math.max(min, Math.min(max, v));
  return round ? Math.round(clamped) : clamped;
}

export function resolveVideoTrimConfig(overrides?: Partial<VideoTrimConfig>): VideoTrimConfig {
  const d = DEFAULT_VIDEO_TRIM_CONFIG;
  const base: VideoTrimConfig = {
    fps: FPS,
    diffWidth: envInt("VEGA_VIDEO_DIFF_WIDTH", d.diffWidth, 64, 640),
    diffHeight: envInt("VEGA_VIDEO_DIFF_HEIGHT", d.diffHeight, 36, 360),
    diffChannelThreshold: envInt("VEGA_VIDEO_DIFF_CHANNEL", d.diffChannelThreshold, 1, 64),
    diffMinPixels: envInt("VEGA_VIDEO_DIFF_PIXELS", d.diffMinPixels, 1, 500),
    startHoldMs: envInt("VEGA_VIDEO_START_HOLD_MS", d.startHoldMs, 100, 5000),
    minStateHoldMs: envInt("VEGA_VIDEO_MIN_STEP_MS", d.minStateHoldMs, 0, 3000),
    continuousMotionMs: envInt("VEGA_VIDEO_CONTINUOUS_MS", d.continuousMotionMs, 0, 1000),
    maxIntraClipGapMs: envInt("VEGA_VIDEO_MAX_GAP_MS", d.maxIntraClipGapMs, 100, 10_000),
    clipBoundaryHoldMs: envInt("VEGA_VIDEO_CLIP_GAP_MS", d.clipBoundaryHoldMs, 100, 5000),
    sceneCutStartHoldMs: envInt("VEGA_VIDEO_SCENE_START_MS", d.sceneCutStartHoldMs, 0, 5000),
    endHoldMs: envInt("VEGA_VIDEO_END_HOLD_MS", d.endHoldMs, 200, 10_000),
    allowPartialClips: envBool("VEGA_VIDEO_ALLOW_PARTIAL", d.allowPartialClips),
    maxConsecutiveDuplicateRetries: envInt("VEGA_VIDEO_MAX_DUP_RETRIES", d.maxConsecutiveDuplicateRetries, 0, 10),
    duplicateRetryMaxPeakDiffRatio: envFloat("VEGA_VIDEO_DUP_PEAK_RATIO", d.duplicateRetryMaxPeakDiffRatio, 0, 0.5),
    maxClipFrames: envInt("VEGA_VIDEO_MAX_CLIP_FRAMES", d.maxClipFrames, 16, HARD_INPUT_MAX_FRAMES),
    maxClipBytes: envInt("VEGA_VIDEO_MAX_CLIP_BYTES", d.maxClipBytes, 2 << 20, 32 << 20),
    maxClipDurationMs: envInt("VEGA_VIDEO_MAX_CLIP_MS", d.maxClipDurationMs, 5_000, 180_000),
    maxPendingClips: envInt("VEGA_VIDEO_MAX_CLIPS", d.maxPendingClips, 4, 64),
    maxPendingBytes: envInt("VEGA_VIDEO_MAX_BYTES", d.maxPendingBytes, 4 << 20, 128 << 20),
  };
  if (!overrides) return base;
  return {
    fps: clampNum(overrides.fps, base.fps, 5, 30),
    diffWidth: clampNum(overrides.diffWidth, base.diffWidth, 64, 640),
    diffHeight: clampNum(overrides.diffHeight, base.diffHeight, 36, 360),
    diffChannelThreshold: clampNum(overrides.diffChannelThreshold, base.diffChannelThreshold, 1, 64),
    diffMinPixels: clampNum(overrides.diffMinPixels, base.diffMinPixels, 1, 500),
    startHoldMs: clampNum(overrides.startHoldMs, base.startHoldMs, 100, 5000),
    minStateHoldMs: clampNum(overrides.minStateHoldMs, base.minStateHoldMs, 0, 3000),
    continuousMotionMs: clampNum(overrides.continuousMotionMs, base.continuousMotionMs, 0, 1000),
    maxIntraClipGapMs: clampNum(overrides.maxIntraClipGapMs, base.maxIntraClipGapMs, 100, 10_000),
    clipBoundaryHoldMs: clampNum(overrides.clipBoundaryHoldMs, base.clipBoundaryHoldMs, 100, 5000),
    sceneCutStartHoldMs: clampNum(overrides.sceneCutStartHoldMs, base.sceneCutStartHoldMs, 0, 5000),
    endHoldMs: clampNum(overrides.endHoldMs, base.endHoldMs, 200, 10_000),
    allowPartialClips: overrides.allowPartialClips ?? base.allowPartialClips,
    maxConsecutiveDuplicateRetries: clampNum(overrides.maxConsecutiveDuplicateRetries, base.maxConsecutiveDuplicateRetries, 0, 10),
    duplicateRetryMaxPeakDiffRatio: clampNum(overrides.duplicateRetryMaxPeakDiffRatio, base.duplicateRetryMaxPeakDiffRatio, 0, 0.5, false),
    maxClipFrames: clampNum(overrides.maxClipFrames, base.maxClipFrames, 16, HARD_INPUT_MAX_FRAMES),
    maxClipBytes: clampNum(overrides.maxClipBytes, base.maxClipBytes, 2 << 20, 32 << 20),
    maxClipDurationMs: clampNum(overrides.maxClipDurationMs, base.maxClipDurationMs, 5_000, 180_000),
    maxPendingClips: clampNum(overrides.maxPendingClips, base.maxPendingClips, 4, 64),
    maxPendingBytes: clampNum(overrides.maxPendingBytes, base.maxPendingBytes, 4 << 20, 128 << 20),
  };
}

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

/** Downsample intermediate frames while always preserving opening and closing context frames. */
function thinClipFrames(frames: Frame[], maxFrames: number, maxBytes: number): { frames: Frame[]; size: number } {
  let kept = frames;
  let size = kept.reduce((n, f) => n + f.data.length, 0);
  while (kept.length > 2 && (kept.length > maxFrames || size > maxBytes)) {
    const next: Frame[] = [kept[0]];
    for (let i = 1; i < kept.length - 1; i += 2) next.push(kept[i]);
    next.push(kept[kept.length - 1]);
    if (next.length === kept.length) break;
    kept = next;
    size = kept.reduce((n, f) => n + f.data.length, 0);
  }
  return { frames: kept, size };
}

// Only the current Tools instance can redeem these candidates. No raw frames in history,
// the shared ledger or the file archive. Closing the run discards unselected attempts.
export class BrowserClips {
  private pending: Clip[] = [];
  private readonly configOverrides?: Partial<VideoTrimConfig>;

  constructor(config?: Partial<VideoTrimConfig>) {
    this.configOverrides = config;
  }

  private trimConfig(): VideoTrimConfig {
    return resolveVideoTrimConfig(this.configOverrides);
  }

  clear() { this.pending = []; }

  /** Read-only snapshot of buffered clips for diagnostics/tests. */
  list(): readonly Clip[] { return this.pending; }

  remember(result: Obj, steps: number, meta?: Pick<ClipMeta, "trail" | "url" | "caption">) {
    const cfg = this.trimConfig();
    const { recording, view } = result;
    const completed = Number(result.completed) || 0;
    const fullOk = result.ok === true && !result.error && completed === steps && steps > 0;
    const partialOk = cfg.allowPartialClips && completed > 0 && completed < steps;
    if ((!fullOk && !partialOk) || result.executed === false ||
        (result.status && result.status !== "executed") || result.observationError ||
        result.openedTabs?.length || result.viewError || view?.screenshotError || !safeView(view) ||
        !Array.isArray(recording?.frames) || recording.frames.length < 1 || recording.frames.length > HARD_INPUT_MAX_FRAMES) return;

    const endMs = Number.isInteger(recording.endMs)
      ? Math.max(recording.endMs, Number(recording.frames.at(-1)?.ms) || 0)
      : undefined;
    if (endMs === undefined || endMs > cfg.maxClipDurationMs) return;

    const rawFrames: Frame[] = [];
    for (const f of [...recording.frames, { data: view.screenshotB64, ms: endMs }]) {
      if (typeof f?.data !== "string" || f.data.length > (4 << 20) ||
          !Number.isInteger(f.ms) || f.ms < (rawFrames.at(-1)?.ms ?? 0) || f.ms > cfg.maxClipDurationMs) return;
      const data = Buffer.from(f.data, "base64");
      const dims = jpegDimensions(data);
      if (!dims || dims.width < 2 || dims.height < 2 || dims.width * dims.height > 10_000_000) return;
      if (!rawFrames.at(-1)?.data.equals(data)) rawFrames.push({ ms: f.ms, data, ...dims });
    }
    const { frames, size } = thinClipFrames(rawFrames, cfg.maxClipFrames, cfg.maxClipBytes);
    if (frames.length < 2 || size > cfg.maxClipBytes) return;

    const clip: Clip = {
      id: id("clip-").slice(0, 13),
      frames,
      size, completed, totalSteps: steps,
      ...(meta?.caption && {caption:meta.caption}),
      ...(partialOk ? {
        partial: true,
        ...(typeof result.error === "string" && result.error ? { error: result.error.slice(0, 240) } : {}),
      } : {}),
      ...(meta?.trail?.length ? { trail: meta.trail.slice(0, 12) } : {}),
      ...(typeof meta?.url === "string" && meta.url ? { url: meta.url } : {}),
    };
    this.pending.push(clip);
    while (this.pending.length > cfg.maxPendingClips || this.pending.reduce((n, c) => n + c.size, 0) > cfg.maxPendingBytes)
      this.pending.shift();
    return clip.id;
  }

  /** Build the compacted timeline for selected clip IDs without invoking FFmpeg (useful for inspection & tests). */
  async plan(ids: string[], signal: AbortSignal, config?: Partial<VideoTrimConfig>): Promise<VideoTimelinePlan> {
    const selected = this.pending.filter(c => ids.includes(c.id));
    assert(selected.length && selected.length === ids.length, "只能选择本轮已有且不重复的 clipId。缺失时改用真实截图，勿重放操作");
    return planVideoTimeline(selected, resolveVideoTrimConfig({ ...this.configOverrides, ...config }), signal);
  }

  async export(ids: string[], files: Files, session: Session, signal: AbortSignal, config?: Partial<VideoTrimConfig>, captions = true) {
    // Retain actual execution order even if the selection was supplied out of order.
    const selected = this.pending.filter(c => ids.includes(c.id));
    assert(selected.length && selected.length === ids.length, "只能选择本轮已有且不重复的 clipId。缺失时改用真实截图，勿重放操作");
    const bins = await findFfmpegBinaries();
    if (!bins) return;
    const dir = await mkdtemp(join(tmpdir(), "vega-verification-"));
    try {
      const output = join(dir, "verification.mp4");
      const cfg = resolveVideoTrimConfig({ ...this.configOverrides, ...config });
      const wantCaptions = captions && selected.some(clip => !!clip.caption);
      // A partial attempt can still be important when its text was redacted.
      const preserveAnchors = wantCaptions || (captions && selected.some(clip => clip.partial));
      const plain = await planVideoTimeline(selected, cfg, signal, preserveAnchors);
      let frames: CaptionFrame[] = plain.timeline;
      if (frames.length < 2) return;
      let band: CaptionBand | undefined;
      if (wantCaptions) {
        try {
          const annotated = captionTimeline(frames, selected, cfg.fps);
          const {width} = videoDimensions(frames);
          if(width>=160) band = await renderCaptionBands(width, annotated.frames, signal);
          if(band) frames = annotated.frames;
        } catch {
          signal.throwIfAborted();
          // Rendering happens before encoder start, so falling back does not
          // replay browser operations or invoke a second video encoding.
          band = undefined;
        }
        if(!band) frames = (await planVideoTimeline(selected,cfg,signal)).timeline;
        if(frames.length<2)return;
      }
      const proc = exec(bins.ffmpeg, [
        "-v", "error", "-xerror", "-f", "image2pipe", "-framerate", String(cfg.fps), "-c:v", "mjpeg",
        "-threads", "2", "-i", "pipe:0", "-an", "-c:v", "libx264", "-preset", "veryfast",
        "-pix_fmt", "yuv420p", "-threads", "2", "-crf", "19", "-movflags", "+faststart", output,
      ], { signal, timeout: 30_000, windowsHide: true });
      await Promise.all([proc, pipeline(videoFrames(frames,band), proc.child.stdin!, { signal })]);
      assert((await stat(output)).size <= ATTACHMENT_BYTES, "视频超过文件上限");
      const probe = await probeVideo(output, signal);
      assert(probe.videoCodec === "h264" && probe.durationSec > 0, "视频无法播放");
      const data = await readFile(output);
      signal.throwIfAborted();
      const path = await files.writeFallback(session, join("media", "verification-" + digest(data) + ".mp4"), data);
      this.pending = this.pending.filter(c => !selected.includes(c));
      return { url: files.url(path), durationSec: probe.durationSec, clips: selected.length, captioned:!!band, ...(wantCaptions&&!band&&{captionWarning:"字幕不可用，已保留无字幕视频"}) };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export type ScreenDiff = {
  same: boolean;
  changedPixels: number;
  totalPixels: number;
  changedRatio: number;
};

// JPEG quality, clocks and tiny repaints can change the bytes of a still page.
// Compare a 320x180 thumbnail against the last *retained* frame so cursor motion,
// click ripples, typed text and inline error banners remain visible while genuine
// still screens and compression jitter are still collapsed.
export function diffScreen(
  a: Buffer,
  b: Buffer,
  config: Pick<VideoTrimConfig, "diffChannelThreshold" | "diffMinPixels"> = DEFAULT_VIDEO_TRIM_CONFIG,
): ScreenDiff {
  const len = Math.min(a.length, b.length);
  const totalPixels = Math.max(1, Math.floor(len / 3));
  let changedPixels = 0;
  const threshold = config.diffChannelThreshold;
  for (let i = 0; i + 2 < len; i += 3) {
    if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) > threshold) {
      changedPixels++;
    }
  }
  return {
    same: changedPixels < config.diffMinPixels,
    changedPixels,
    totalPixels,
    changedRatio: changedPixels / totalPixels,
  };
}

export function sameScreen(
  a: Buffer,
  b: Buffer,
  config: Pick<VideoTrimConfig, "diffChannelThreshold" | "diffMinPixels"> = DEFAULT_VIDEO_TRIM_CONFIG,
): boolean {
  return diffScreen(a, b, config).same;
}

export type TimedFrame = { frame: Frame; count: number; clipId?: string };

type FrameObservation = "changed"|"unchanged"|"unconfirmed";

export type VideoClipPlanSummary = {
  clipId: string;
  status: "kept" | "dropped_still" | "dropped_duplicate_retry";
  partial: boolean;
  inputFrames: number;
  keptFrames: number;
  sceneCut: boolean;
  peakDiffRatio: number;
  observation: FrameObservation;
};

export type VideoTimelinePlan = {
  timeline: TimedFrame[];
  stats: {
    fps: number;
    totalOutputFrames: number;
    durationSec: number;
    inputClips: number;
    keptClips: number;
    droppedStillClips: number;
    droppedDuplicateClips: number;
    droppedStillFrames: number;
    sceneCuts: number;
    clips: VideoClipPlanSummary[];
  };
};

function msToFrames(ms: number, fps: number, min = 0) {
  return Math.max(min, Math.round(ms * fps / 1000));
}

type SampledFrame = { frame: Frame; sample: Buffer; ms: number };

export async function planVideoTimeline(
  clips: readonly Clip[],
  configOrOverrides?: Partial<VideoTrimConfig>,
  signal?: AbortSignal,
  preserveCaptionAnchors = false,
): Promise<VideoTimelinePlan> {
  const cfg = resolveVideoTrimConfig(configOrOverrides);
  const fps = cfg.fps;
  const startHoldFrames = msToFrames(cfg.startHoldMs, fps, 1);
  const minStateHoldFrames = msToFrames(cfg.minStateHoldMs, fps, 0);
  const maxIntraClipGapFrames = msToFrames(cfg.maxIntraClipGapMs, fps, 1);
  const clipBoundaryHoldFrames = msToFrames(cfg.clipBoundaryHoldMs, fps, 1);
  const sceneCutStartHoldFrames = msToFrames(cfg.sceneCutStartHoldMs, fps, 0);
  const endHoldFrames = msToFrames(cfg.endHoldMs, fps, 1);

  type InternalTimedFrame = TimedFrame & { isVideoStart?: boolean; isSceneCutStart?: boolean };
  const timeline: InternalTimedFrame[] = [];
  const clipSummaries: VideoClipPlanSummary[] = [];

  let lastSample: Buffer | undefined;
  let droppedStillFrames = 0;
  let droppedStillClips = 0;
  let droppedDuplicateClips = 0;
  let sceneCuts = 0;
  let prevClipNoProgress = false;
  let prevClipPartial = false;
  let prevClipTrailKey = "";
  let consecutiveDuplicateRetries = 0;

  for (const clip of clips) {
    if (!clip.frames.length) continue;

    // Step 1: Decode thumbnail samples & gently collapse genuinely identical still frames inside this clip.
    const clipKept: SampledFrame[] = [];
    let firstObserved:Buffer|undefined,lastObserved:Buffer|undefined;
    for (let idx = 0; idx < clip.frames.length; idx++) {
      signal?.throwIfAborted();
      const frame = clip.frames[idx];
      const sample = await sharp(frame.data, { limitInputPixels: 10_000_000 })
        .resize(cfg.diffWidth, cfg.diffHeight, { fit: "fill" })
        .toColourspace("srgb")
        .removeAlpha()
        .raw()
        .toBuffer();
      firstObserved??=sample;lastObserved=sample;
      const prev = clipKept.at(-1);
      if (prev && sameScreen(prev.sample, sample, cfg)) {
        if (idx === clip.frames.length - 1) prev.frame = frame;
        droppedStillFrames++;
        continue;
      }
      clipKept.push({ frame, sample, ms: frame.ms });
    }

    // Compare the actual opening and final captured pixels before any still
    // compression/scene-splicing. This is a visual observation, not a pass.
    const observation:FrameObservation=firstObserved&&lastObserved&&clip.frames.length>=2
      ? (sameScreen(firstObserved,lastObserved,cfg)?"unchanged":"changed"):"unconfirmed";
    const firstSample = clipKept[0].sample;
    const endSample = clipKept.at(-1)!.sample;
    let peakDiffRatio = 0;
    for (let i = 1; i < clipKept.length; i++) {
      const ratio = diffScreen(firstSample, clipKept[i].sample, cfg).changedRatio;
      if (ratio > peakDiffRatio) peakDiffRatio = ratio;
    }

    const trailKey = clip.trail?.length ? clip.trail.join(" > ") : "";
    const hasPrev = timeline.length > 0 && lastSample !== undefined;
    const startSameAsPrev = hasPrev && sameScreen(lastSample!, firstSample, cfg);
    const endSameAsPrev = hasPrev && sameScreen(lastSample!, endSample, cfg);

    // Step 2: Collapse a clip whose entire visual sequence is completely identical to the previous retained screen.
    if (hasPrev && clipKept.every(item => sameScreen(lastSample!, item.sample, cfg))) {
      // Preserve a single meaningful partial-failure boundary even when the real
      // screen did not visibly change. Subsequent identical attempts are still
      // removed. No prior clip's screen receives this clip's outcome caption.
      if (preserveCaptionAnchors && clip.partial &&
          (!prevClipPartial || trailKey !== prevClipTrailKey)) {
        timeline.at(-1)!.count = clipBoundaryHoldFrames;
        timeline.push({ frame:clipKept.at(-1)!.frame, count:endHoldFrames, clipId:clip.id });
        lastSample=endSample;prevClipNoProgress=true;prevClipPartial=true;prevClipTrailKey=trailKey;
        clipSummaries.push({clipId:clip.id,status:"kept",partial:true,inputFrames:clip.frames.length,keptFrames:1,sceneCut:false,peakDiffRatio,observation});
        continue;
      }
      // Plain exports retain the original behavior. Captioned exports must
      // preserve the true origin of the prior image, not silently substitute a
      // later (visually similar) frame while retaining the prior clip ID.
      if (!preserveCaptionAnchors) timeline.at(-1)!.frame = clipKept.at(-1)!.frame;
      droppedStillClips++;
      droppedStillFrames += clipKept.length;
      clipSummaries.push({
        clipId: clip.id,
        status: "dropped_still",
        partial: Boolean(clip.partial),
        inputFrames: clip.frames.length,
        keptFrames: 0,
        sceneCut: false,
        peakDiffRatio,
        observation,
      });
      continue;
    }

    // Step 3: Gently trim ONLY consecutive duplicate no-progress retries (preserve the 1st error/attempt!).
    const noNetProgress = startSameAsPrev && endSameAsPrev && (Boolean(clip.partial) || peakDiffRatio <= cfg.duplicateRetryMaxPeakDiffRatio);
    const matchesPreviousRetry =
      !(preserveCaptionAnchors&&clip.partial&&!prevClipPartial) && noNetProgress && (
        prevClipNoProgress ||
        (Boolean(clip.partial) && prevClipPartial) ||
        (Boolean(trailKey) && trailKey === prevClipTrailKey)
      );
    if (matchesPreviousRetry) {
      consecutiveDuplicateRetries++;
      if (consecutiveDuplicateRetries > cfg.maxConsecutiveDuplicateRetries) {
        droppedDuplicateClips++;
        clipSummaries.push({
          clipId: clip.id,
          status: "dropped_duplicate_retry",
          partial: Boolean(clip.partial),
          inputFrames: clip.frames.length,
          keptFrames: 0,
          sceneCut: false,
          peakDiffRatio,
          observation,
        });
        continue;
      }
    } else {
      consecutiveDuplicateRetries = 0;
    }

    // Step 4: Splice retained clip frames onto the timeline with readable context holds and gentle wait capping.
    let startIndex = 0;
    let prevBelongsToClip = false;
    let isSceneCut = false;

    if (!hasPrev) {
      timeline.push({ frame: clipKept[0].frame, count: endHoldFrames, clipId: clip.id, isVideoStart: true });
      startIndex = 1;
      prevBelongsToClip = true;
    } else if (startSameAsPrev) {
      // Smooth continuation from the previous clip's end screen: pause briefly to show the previous outcome.
      timeline.at(-1)!.count = clipBoundaryHoldFrames;
      startIndex = 1;
      if(preserveCaptionAnchors&&clip.caption){
        timeline.push({frame:clipKept[0].frame,count:endHoldFrames,clipId:clip.id});
        prevBelongsToClip=true;
      }else prevBelongsToClip=false;
    } else {
      // Scene cut to a different screen: hold the previous outcome AND give the incoming screen a readable establish hold.
      isSceneCut = true;
      sceneCuts++;
      timeline.at(-1)!.count = clipBoundaryHoldFrames;
      timeline.push({ frame: clipKept[0].frame, count: endHoldFrames, clipId: clip.id, isSceneCutStart: true });
      startIndex = 1;
      prevBelongsToClip = true;
    }

    const isDiscreteClip = clipKept.length <= 3;
    let emittedForClip = startSameAsPrev&&!prevBelongsToClip ? 0 : 1;

    for (let i = startIndex; i < clipKept.length; i++) {
      const cur = clipKept[i];
      if (prevBelongsToClip) {
        const prevItem = timeline.at(-1)!;
        const dt = Math.max(0, cur.ms - clipKept[i - 1].ms);
        const rawFrames = Math.round(dt * fps / 1000);
        const isSettledGap = dt > cfg.continuousMotionMs;
        let floor = 1;
        if (isDiscreteClip || isSettledGap) floor = Math.max(floor, minStateHoldFrames);
        if (prevItem.isSceneCutStart) floor = Math.max(floor, sceneCutStartHoldFrames);
        if (prevItem.isVideoStart) floor = Math.max(floor, startHoldFrames);
        const cap = Math.max(floor, maxIntraClipGapFrames);
        prevItem.count = Math.max(floor, Math.min(cap, rawFrames));
      }
      timeline.push({ frame: cur.frame, count: endHoldFrames, clipId: clip.id });
      prevBelongsToClip = true;
      emittedForClip++;
    }

    lastSample = endSample;
    prevClipNoProgress = noNetProgress;
    prevClipPartial = Boolean(clip.partial);
    prevClipTrailKey = trailKey;

    clipSummaries.push({
      clipId: clip.id,
      status: "kept",
      partial: Boolean(clip.partial),
      inputFrames: clip.frames.length,
      keptFrames: emittedForClip,
      sceneCut: isSceneCut,
      peakDiffRatio,
      observation,
    });
  }

  if (timeline.length) {
    timeline[0].count = Math.max(startHoldFrames, timeline[0].count);
  }

  const publicTimeline: TimedFrame[] = timeline.map(({ frame, count, clipId }) => ({ frame, count, ...(clipId ? { clipId } : {}) }));
  const totalOutputFrames = publicTimeline.reduce((n, f) => n + f.count, 0);

  return {
    timeline: publicTimeline,
    stats: {
      fps,
      totalOutputFrames,
      durationSec: Number((totalOutputFrames / fps).toFixed(3)),
      inputClips: clips.length,
      keptClips: clipSummaries.filter(c => c.status === "kept").length,
      droppedStillClips,
      droppedDuplicateClips,
      droppedStillFrames,
      sceneCuts,
      clips: clipSummaries,
    },
  };
}

export async function compactFrames(
  clips: readonly Clip[],
  signal?: AbortSignal,
  config?: Partial<VideoTrimConfig>,
): Promise<TimedFrame[]> {
  return (await planVideoTimeline(clips, config, signal)).timeline;
}

// The verified screenshot and the stream may have different sizes.
function videoDimensions(timeline: readonly TimedFrame[]) {
  const first=timeline[0].frame;
  const scale=Math.min(1,1440/first.width,1080/first.height);
  return {width:2*Math.floor(first.width*scale/2),height:2*Math.floor(first.height*scale/2)};
}
async function* videoFrames(timeline: CaptionFrame[],band?:CaptionBand) {
  const {width,height}=videoDimensions(timeline);
  // Repeated holds stream the same compressed frame, without recompositing.
  for (const {frame,count,cue} of timeline) {
    const jpeg=band
      ? await sharp(frame.data,{limitInputPixels:10_000_000})
          .resize(width,height,{fit:"contain"})
          .extend({bottom:band.height,top:0,left:0,right:0,background:"#172033"})
          .composite([{input:band.images.get(captionKey(cue))!,left:0,top:height}])
          .jpeg({quality:88}).toBuffer()
      : frame.width===width&&frame.height===height?frame.data:
          await sharp(frame.data,{limitInputPixels:10_000_000}).resize(width,height,{fit:"contain"}).jpeg({quality:88}).toBuffer();
    for(let n=0;n<count;n++)yield jpeg;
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
