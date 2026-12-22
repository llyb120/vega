import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import sharp from "sharp";
import {
  attachmentMime,
  buildAnimatedOverview,
  extractAnimatedFrame,
  formatMediaTime,
  inspectAnimatedImage,
  isVideoExtension,
  isVideoMime,
  resetFfmpegBinaryCache,
  sampleFrameIndices,
  sampleVideoTimestamps,
  sniffVideoBytes,
} from "../server/core/media";
import { isInvalidVideoError } from "../server/core/image-sanitize";
import { storeAttachments } from "../server/core/attachments";
import { convertCatalog } from "../server/core/model-capabilities";
import { resolveModel } from "../server/core/config";
import { bodyFor, ProviderError } from "../server/core/provider";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools } from "../server/core/tools";
import { Vault } from "../server/core/vault";

/** Create a multi-frame animated GIF where each frame has a distinct solid RGB color. */
async function makeAnimatedGif(
  colors: Array<{ r: number; g: number; b: number }>,
  width = 80,
  height = 60,
  delays?: number[],
): Promise<Buffer> {
  const frames = await Promise.all(
    colors.map((c) =>
      sharp({ create: { width, height, channels: 4, background: { ...c, alpha: 1 } } })
        .raw()
        .toBuffer(),
    ),
  );
  return sharp(Buffer.concat(frames), {
    raw: { width, height: height * colors.length, channels: 4, pageHeight: height },
  })
    .gif({ delay: delays ?? colors.map(() => 200) })
    .toBuffer();
}

/** Build minimal valid MP4 ftyp header bytes (for sniffing & fake-ffmpeg tests). */
function makeFakeMp4Bytes(extraBytes = 1024): Buffer {
  const head = Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, // size=24, "ftyp"
    0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, // "isom", minor
    0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31, // compatible brands
  ]);
  return Buffer.concat([head, Buffer.alloc(extraBytes, 0x11)]);
}

/**
 * Install lightweight fake `ffmpeg` & `ffprobe` wrappers in a temp dir so video
 * probing, contact-sheet overview, and targeted timestamp extraction run
 * deterministically on any machine (with or without system ffmpeg).
 */
async function installFakeFfmpeg(dir: string) {
  const redPng = await sharp({ create: { width: 160, height: 90, channels: 3, background: { r: 220, g: 40, b: 40 } } })
    .png()
    .toBuffer();
  const greenPng = await sharp({ create: { width: 160, height: 90, channels: 3, background: { r: 40, g: 200, b: 60 } } })
    .png()
    .toBuffer();
  const bluePng = await sharp({ create: { width: 160, height: 90, channels: 3, background: { r: 40, g: 90, b: 230 } } })
    .png()
    .toBuffer();
  await writeFile(join(dir, "frame-red.png"), redPng);
  await writeFile(join(dir, "frame-green.png"), greenPng);
  await writeFile(join(dir, "frame-blue.png"), bluePng);

  const ffprobeScript = join(dir, "fake-ffprobe.mjs");
  await writeFile(
    ffprobeScript,
    `
const args = process.argv.slice(2);
if (args.includes("-version")) {
  process.stdout.write("ffprobe version fake-7.0\\n");
  process.exit(0);
}
process.stdout.write(JSON.stringify({
  format: { duration: "12.50", size: "4096", format_name: "mov,mp4,m4a,3gp" },
  streams: [
    { codec_type: "video", codec_name: "h264", width: 160, height: 90, avg_frame_rate: "30/1" },
    { codec_type: "audio", codec_name: "aac", channels: 2, sample_rate: "48000" }
  ]
}));
`,
  );

  const ffmpegScript = join(dir, "fake-ffmpeg.mjs");
  await writeFile(
    ffmpegScript,
    `
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const args = process.argv.slice(2);
if (args.includes("-version")) {
  process.stdout.write("ffmpeg version fake-7.0\\n");
  process.exit(0);
}
const ssIdx = args.indexOf("-ss");
const sec = ssIdx >= 0 ? Number(args[ssIdx + 1]) : 0;
const base = dirname(fileURLToPath(import.meta.url));
const file = sec < 4 ? "frame-red.png" : sec < 8 ? "frame-green.png" : "frame-blue.png";
process.stdout.write(readFileSync(join(base, file)));
`,
  );

  const prevFfmpeg = process.env.FFMPEG_PATH;
  const prevFfprobe = process.env.FFPROBE_PATH;
  process.env.FFMPEG_PATH = ffmpegScript;
  process.env.FFPROBE_PATH = ffprobeScript;
  resetFfmpegBinaryCache();
  return () => {
    if (prevFfmpeg === undefined) delete process.env.FFMPEG_PATH;
    else process.env.FFMPEG_PATH = prevFfmpeg;
    if (prevFfprobe === undefined) delete process.env.FFPROBE_PATH;
    else process.env.FFPROBE_PATH = prevFfprobe;
    resetFfmpegBinaryCache();
  };
}

async function makeFixture(modelOptions: Record<string, any> = {}, db = ":memory:") {
  const store = await Store.open(db);
  const engine = await Engine.create(
    store,
    new Catalog(store, new Subscriptions(store, "")),
    new Chrome(store, new ChromeBridge(), ""),
  );
  engine.employee.closed = true;
  await store.put("config", {
    model: "fixture/model",
    scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"] },
    provider: {
      fixture: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: {
          model: {
            modalities: { input: ["text", "image"] },
            limit: { context: 128000, output: 8192 },
            ...modelOptions,
          },
        },
      },
    },
  });
  return {
    store,
    engine,
    close: async () => {
      await engine.close();
      await store.close();
    },
  };
}

test("TypeScript source stays text even with an OS video MIME, but transport packets remain video", () => {
  const source = Buffer.from("G".padEnd(188, " ").repeat(3));
  assert.equal(isVideoExtension(".ts"), false);
  assert.equal(sniffVideoBytes(source), undefined);
  assert.equal(attachmentMime("types.d.TS", "video/mp2t", source), "text/plain");
  const transport = Buffer.alloc(188 * 3, 0xff);
  for (const offset of [0, 188, 376]) transport.set([0x47, 0x40, 0, 0x10], offset);
  assert.equal(sniffVideoBytes(transport), "video/mp2t");
  assert.equal(attachmentMime("clip.ts", "application/octet-stream", transport), "video/mp2t");
});

test("media helpers: GIF inspection, sampling, contact sheet, frame extraction, and video sniffing", async () => {
  assert.deepEqual(sampleFrameIndices(5, 9), [1, 2, 3, 4, 5]);
  assert.deepEqual(sampleFrameIndices(20, 5), [1, 6, 11, 15, 20]);
  assert.equal(formatMediaTime(0), "00:00.0");
  assert.equal(formatMediaTime(65.4), "01:05.4");
  assert.equal(formatMediaTime(3661.2), "01:01:01.2");
  assert.deepEqual(sampleVideoTimestamps(10, 3), [0, 4.93, 9.85]);
  assert.equal(isVideoExtension(".mp4"), true);
  assert.equal(isVideoExtension(".png"), false);
  assert.equal(isVideoMime("video/mp4"), true);
  assert.equal(isVideoMime("image/gif"), false);
  assert.equal(sniffVideoBytes(makeFakeMp4Bytes()), "video/mp4");
  assert.equal(sniffVideoBytes(Buffer.from("plain text")), undefined);
  assert.equal(isInvalidVideoError("Unsupported content type: video_url"), true);
  assert.equal(isInvalidVideoError("Model does not support video inputs"), true);
  assert.equal(isInvalidVideoError("rate limit exceeded"), false);

  const gif = await makeAnimatedGif(
    [
      { r: 240, g: 20, b: 20 },
      { r: 20, g: 220, b: 20 },
      { r: 20, g: 40, b: 240 },
      { r: 240, g: 220, b: 20 },
    ],
    80,
    60,
    [100, 200, 300, 400],
  );
  const info = await inspectAnimatedImage(gif);
  assert(info?.isAnimated);
  assert.equal(info.pages, 4);
  assert.equal(info.width, 80);
  assert.equal(info.height, 60);
  assert.equal(info.totalDurationMs, 1000);

  const overview = await buildAnimatedOverview(gif);
  assert.equal(overview.contactSheet.mime, "image/jpeg");
  assert.equal(overview.sampledFrames.length, 4);
  assert.equal(overview.sampledFrames[2].frame, 3);
  assert.equal(overview.sampledFrames[2].timestampMs, 300);
  await sharp(overview.contactSheet.data, { failOn: "truncated" }).stats();

  // Extract frame 3 (blue) and verify its dominant channel is blue!
  const frame3 = await extractAnimatedFrame(gif, 3, { crop: { x: 10, y: 10, width: 40, height: 30 } });
  assert.equal(frame3.frame, 3);
  assert.equal(frame3.width, 40);
  assert.equal(frame3.height, 30);
  const stats = await sharp(frame3.data).stats();
  assert(stats.channels[2].mean > 200 && stats.channels[0].mean < 60, "frame 3 should be blue");
});

test("Tools.read renders contact sheet for animated GIFs and extracts exact frames with optional crop", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vega-gif-read-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = await Store.open(":memory:");
  t.after(async () => await store.close());
  const session = await store.newSession({ cwd: root, scene: "lightweight" });
  const engine = { store, vault: new Vault(store), mcpFor: () => ({}) } as any;
  const tools = await Tools.create(engine, session, { model: "", provider: {} } as any, new AbortController().signal, () => {});

  const gif = await makeAnimatedGif([
    { r: 230, g: 30, b: 30 },
    { r: 30, g: 220, b: 30 },
    { r: 30, g: 40, b: 230 },
  ]);
  const gifPath = join(root, "anim.gif");
  await writeFile(gifPath, gif);

  // Default read returns a labeled contact sheet overview.
  const overview = await tools.read({ path: gifPath });
  assert.equal(overview.value.animated, true);
  assert.equal(overview.value.overview, true);
  assert.equal(overview.value.frames, 3);
  assert.equal(overview.images?.length, 1);
  assert.equal(overview.images![0].mime, "image/jpeg");
  assert.match(overview.text || "", /frame=N/);

  // Targeted frame read returns exact frame #2 (green) with optional crop.
  const frame2 = await tools.read({ path: gifPath, frame: 2, crop: { x: 0, y: 0, width: 40, height: 30 } });
  assert.equal(frame2.value.frame, 2);
  assert.equal(frame2.value.totalFrames, 3);
  assert.equal(frame2.images?.length, 1);
  const frame2Data = await store.readArchiveFile(frame2.images![0]);
  assert(frame2Data);
  const stats = await sharp(frame2Data.data).stats();
  assert(stats.channels[1].mean > 180 && stats.channels[0].mean < 60, "frame 2 should be green");

  // Out-of-bounds frame rejects cleanly.
  await assert.rejects(tools.read({ path: gifPath, frame: 4 }), /between 1 and 3/);

  // Batch frame read (`frames: [...]`) returns multiple frames in one call.
  const batch = await tools.read({ path: gifPath, frames: [1, 3] });
  assert.equal(batch.images?.length, 2);
  assert.equal(batch.value.frames.length, 2);
  assert.deepEqual(batch.value.frames.map((f: any) => f.frame), [1, 3]);
});

test("change-aware GIF keyframe selection catches brief local UI annotations ('1' and '2') instead of wasting slots on static holds", async () => {
  // Simulate a 30-frame 332x285 screen recording:
  // - Most frames are a static white-on-gray canvas
  // - Frame 14 draws a small red box ("1") at (60, 80, 28x28)
  // - Frame 24 draws a second small red box ("2") at (210, 160, 28x28)
  // - Frame 30 returns to clean canvas
  const w = 332, h = 285, total = 30;
  const drawRect = (buf: Buffer, rx: number, ry: number, rw: number, rh: number, r: number, g: number, b: number) => {
    for (let y = ry; y < ry + rh; y++) {
      for (let x = rx; x < rx + rw; x++) {
        const o = (y * w + x) * 4;
        buf[o] = r; buf[o + 1] = g; buf[o + 2] = b; buf[o + 3] = 255;
      }
    }
  };
  const frames: Buffer[] = [];
  for (let i = 1; i <= total; i++) {
    const f = Buffer.alloc(w * h * 4);
    for (let p = 0; p < w * h; p++) {
      f[p * 4] = 245; f[p * 4 + 1] = 245; f[p * 4 + 2] = 245; f[p * 4 + 3] = 255;
    }
    // Slight subtle cursor/pixel tick so GIF encoder keeps every frame distinct
    drawRect(f, (i * 4) % 40, 4, 2, 2, 180, 180, 180);
    if (i >= 14 && i <= 16) drawRect(f, 60, 80, 28, 28, 235, 30, 30); // "1"
    if (i >= 24 && i <= 25) drawRect(f, 210, 160, 28, 28, 235, 30, 30); // "2"
    frames.push(f);
  }
  const gif = await sharp(Buffer.concat(frames), {
    raw: { width: w, height: h * total, channels: 4, pageHeight: h },
  })
    .gif({ delay: Array(total).fill(150), interFrameMaxError: 0 })
    .toBuffer();

  const overview = await buildAnimatedOverview(gif, { maxFrames: 8 });
  assert.equal(overview.selectionMode, "change-aware");
  const picked = overview.sampledFrames.map((f) => f.frame);
  assert(picked.includes(1), "includes first frame");
  assert(picked.includes(overview.info.pages), "includes last frame");
  assert(picked.some((f) => f >= 14 && f <= 16), `must catch first local edit ("1"), picked=${JSON.stringify(picked)}`);
  assert(picked.some((f) => f >= 24 && f <= 25), `must catch brief second local edit ("2"), picked=${JSON.stringify(picked)}`);
});

test("stratified change-aware GIF selection catches thin-stroke '1' and '2' edits amidst heavy box-drag and magnifier motion, and supports startFrame/endFrame zoom", async (t) => {
  // Faithful 43-frame 332x285 screenshot-annotation scenario:
  // - Frames 1-6: moving dark color-picker popup over gray mask (huge RGB deltas)
  // - Frames 7-18: dragging/resizing white selection box over gray mask (huge RGB deltas)
  // - Frames 19-22: thin 2px-stroke red "1" typed inside white selection
  // - Frames 23-28: thin 2px-stroke red "2" added inside white selection (followed by re-select reset!)
  // - Frames 29-43: re-selecting & dragging selection box again (more huge RGB deltas)
  const w = 332, h = 285, total = 43;
  const fillRect = (buf: Buffer, rx: number, ry: number, rw: number, rh: number, r: number, g: number, b: number) => {
    const x1 = Math.max(0, rx), y1 = Math.max(0, ry);
    const x2 = Math.min(w, rx + rw), y2 = Math.min(h, ry + rh);
    for (let y = y1; y < y2; y++) {
      for (let x = x1; x < x2; x++) {
        const o = (y * w + x) * 4;
        buf[o] = r; buf[o + 1] = g; buf[o + 2] = b; buf[o + 3] = 255;
      }
    }
  };
  const drawDigit = (buf: Buffer, glyph: string[], ox: number, oy: number) => {
    for (let gy = 0; gy < glyph.length; gy++) {
      for (let gx = 0; gx < glyph[gy].length; gx++) {
        if (glyph[gy][gx] === "1") fillRect(buf, ox + gx * 2, oy + gy * 2, 2, 2, 235, 30, 30);
      }
    }
  };
  const glyph1 = ["00100", "01100", "00100", "00100", "00100", "00100", "01110"];
  const glyph2 = ["01110", "10001", "00001", "00110", "01000", "10000", "11111"];

  const frames: Buffer[] = [];
  for (let i = 1; i <= total; i++) {
    const f = Buffer.alloc(w * h * 4);
    fillRect(f, 0, 0, w, h, 145, 145, 145); // dark gray screenshot mask
    // 1px subtle corner tick keeps all 43 frames separate in GIF encoding (mimicking real capture jitter).
    fillRect(f, i % 16, 0, 1, 1, 140, 140, 140);
    if (i <= 6) {
      // Moving dark magnifier/color-picker panel + small initial selection
      fillRect(f, 20, 40, 40 + i * 8, 30 + i * 5, 255, 255, 255);
      fillRect(f, 80 + i * 16, 90 + i * 10, 96, 110, 28, 30, 34);
      fillRect(f, 88 + i * 16, 98 + i * 10, 80, 52, 250, 250, 250);
    } else if (i <= 18) {
      // Continuous selection-box dragging / resizing (12 frames of big gray<->white diffs)
      const prog = i - 6;
      const bx = 24, by = 44;
      const bw = 90 + prog * 16;
      const bh = 70 + prog * 9;
      fillRect(f, bx, by, bw, bh, 255, 255, 255);
      fillRect(f, bx, by, bw, 2, 50, 120, 240);
      fillRect(f, bx, by + bh - 2, bw, 2, 50, 120, 240);
    } else if (i <= 28) {
      // Settled white selection box with thin red "1" (19..22) and then thin red "2" (23..28)
      fillRect(f, 24, 44, 280, 180, 255, 255, 255);
      fillRect(f, 24, 44, 280, 2, 50, 120, 240);
      fillRect(f, 24, 222, 280, 2, 50, 120, 240);
      drawDigit(f, glyph1, 110, 118);
      if (i >= 23) drawDigit(f, glyph2, 185, 132);
    } else {
      // Re-selecting / dragging selection box again (15 frames of big gray<->white diffs)
      const prog = i - 28;
      const bx = 18 + prog * 3;
      const by = 40 + prog * 2;
      const bw = 270 - prog * 10;
      const bh = 185 - prog * 5;
      fillRect(f, bx, by, bw, bh, 255, 255, 255);
      fillRect(f, bx, by, bw, 2, 50, 120, 240);
    }
    frames.push(f);
  }

  const gif = await sharp(Buffer.concat(frames), {
    raw: { width: w, height: h * total, channels: 4, pageHeight: h },
  })
    .gif({ delay: Array(total).fill(180), interFrameMaxError: 0 })
    .toBuffer();

  // Verify the encoded GIF really has all 43 frames (none pre-collapsed by GIF encoder).
  const info = await inspectAnimatedImage(gif);
  assert.equal(info?.pages, 43);

  // 1) Default compact overview (up to 25 frames at 1:1 native tile resolution, non-occluding headers).
  const fullOverview = await buildAnimatedOverview(gif);
  assert.equal(fullOverview.selectionMode, "change-aware");
  assert.equal(fullOverview.contactSheet.tileWidth, w, "compact UI GIF keeps 1:1 native tile width");
  assert.equal(fullOverview.contactSheet.tileHeight, h, "compact UI GIF keeps 1:1 native tile height");
  assert(
    fullOverview.contactSheet.height > fullOverview.contactSheet.rows * h + (fullOverview.contactSheet.rows + 1) * 8,
    "contact sheet includes dedicated non-occluding header bar above each tile",
  );
  const fullPicked = fullOverview.sampledFrames.map((f) => f.frame);
  assert(fullPicked.some((f) => f >= 19 && f <= 22), `default overview must catch "1" (19..22), picked=${JSON.stringify(fullPicked)}`);
  assert(fullPicked.some((f) => f >= 23 && f <= 28), `default overview must catch "2" (23..28), picked=${JSON.stringify(fullPicked)}`);

  // 2) Even under a tight 12-frame budget, temporal stratification + local-edit/pre-reset scoring catches "2"!
  const tightOverview = await buildAnimatedOverview(gif, { maxFrames: 12 });
  const tightPicked = tightOverview.sampledFrames.map((f) => f.frame);
  assert(tightPicked.some((f) => f >= 23 && f <= 28), `tight 12-frame overview must catch "1"+"2" state (23..28), picked=${JSON.stringify(tightPicked)}`);

  // 3) Tools.read supports startFrame/endFrame sub-range zoom into frames 19..28.
  const root = await mkdtemp(join(tmpdir(), "vega-gif-range-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = await Store.open(":memory:");
  t.after(async () => await store.close());
  const session = await store.newSession({ cwd: root, scene: "lightweight" });
  const engine = { store, vault: new Vault(store), mcpFor: () => ({}) } as any;
  const tools = await Tools.create(engine, session, { model: "", provider: {} } as any, new AbortController().signal, () => {});
  const gifPath = join(root, "drag-and-type.gif");
  await writeFile(gifPath, gif);

  const zoomed = await tools.read({ path: gifPath, startFrame: 19, endFrame: 28 });
  assert.equal(zoomed.value.animated, true);
  assert.deepEqual(zoomed.value.frameRange, { start: 19, end: 28 });
  const zoomFrames = zoomed.value.sampledFrames.map((f: any) => f.frame);
  assert(zoomFrames.every((f: number) => f >= 19 && f <= 28), `zoomed frames stayed inside 19..28: ${JSON.stringify(zoomFrames)}`);
  assert(zoomFrames.some((f: number) => f >= 19 && f <= 22), `zoomed range includes "1": ${JSON.stringify(zoomFrames)}`);
  assert(zoomFrames.some((f: number) => f >= 23 && f <= 28), `zoomed range includes "2": ${JSON.stringify(zoomFrames)}`);
});

test("Tools.read supports video overview contact sheet, timestamps, startSec/endSec, and single-frame crop", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vega-vid-read-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const restoreFfmpeg = await installFakeFfmpeg(root);
  t.after(restoreFfmpeg);

  const store = await Store.open(":memory:");
  t.after(async () => await store.close());
  const session = await store.newSession({ cwd: root, scene: "lightweight" });
  const engine = { store, vault: new Vault(store), mcpFor: () => ({}) } as any;
  const tools = await Tools.create(engine, session, { model: "", provider: {} } as any, new AbortController().signal, () => {});

  const videoPath = join(root, "demo.mp4");
  await writeFile(videoPath, makeFakeMp4Bytes());

  // 1) Default read produces metadata + contact sheet.
  const overview = await tools.read({ path: videoPath });
  assert.equal(overview.value.video, true);
  assert.equal(overview.value.overview, true);
  assert.equal(overview.value.probe.durationSec, 12.5);
  assert.equal(overview.value.probe.hasAudio, true);
  assert.equal(overview.images?.length, 1);
  assert.equal(overview.images![0].mime, "image/jpeg");
  assert.match(overview.text || "", /timestamps=\[sec/);

  // 2) Targeted timestamps return individual frames with accurate colors (1s=red, 6s=green, 10s=blue).
  const detail = await tools.read({ path: videoPath, timestamps: [1, 6, 10] });
  assert.equal(detail.value.video, true);
  assert.equal(detail.images?.length, 3);
  const b0 = await store.readArchiveFile(detail.images![0]);
  const b1 = await store.readArchiveFile(detail.images![1]);
  const b2 = await store.readArchiveFile(detail.images![2]);
  assert((await sharp(b0!.data).stats()).channels[0].mean > 180);
  assert((await sharp(b1!.data).stats()).channels[1].mean > 180);
  assert((await sharp(b2!.data).stats()).channels[2].mean > 180);

  // 3) Time range startSec..endSec extracts bounded sequence.
  const range = await tools.read({ path: videoPath, startSec: 5, endSec: 7, maxFrames: 2 });
  assert.equal(range.images?.length, 2);

  // 4) Single timestamp + crop works on video blob too (`sqlite:blob/...`).
  const videoBlobId = await store.blob("video/mp4", makeFakeMp4Bytes());
  await store.grantBlob(videoBlobId, session.id);
  const cropped = await tools.read({
    path: `sqlite:blob/${videoBlobId}`,
    timestamps: [10],
    crop: { x: 10, y: 10, width: 60, height: 40 },
  });
  assert.equal(cropped.images?.length, 1);
  assert.equal(cropped.value.frames[0].width, 60);
  assert.equal(cropped.value.frames[0].height, 40);
});

test("storeAttachments accepts pre-uploaded files (url and legacy blobId) only for authorized users", async () => {
  const store = await Store.open(":memory:");
  try {
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "user-owner", "owner", "x", "operator", 0, Date.now(), 0);
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "user-stranger", "stranger", "x", "operator", 0, Date.now(), 0);
    const session = await store.newSession({ ownerId: "user-owner" });
    const videoData = makeFakeMp4Bytes(2048);

    // 1) New pure-file pre-upload flow (POST /api/uploads -> files.writeUpload -> storeAttachments)
    const uploaded = await store.files.writeUpload("user-owner", "clip.mp4", videoData);
    await assert.rejects(
      storeAttachments(store, session.id, { files: [{ url: uploaded.url, name: "clip.mp4", mime: "video/mp4" }] }, "user-stranger"),
      /无权限/,
    );
    const stored = await storeAttachments(
      store,
      session.id,
      { files: [{ url: uploaded.url, name: "clip.mp4", mime: "video/mp4" }] },
      "user-owner",
    );
    assert.equal(stored.files.length, 1);
    assert.match(stored.files[0].url || "", /^\/api\/files\/users\/user-owner\//);
    assert.equal(stored.files[0].mime, "video/mp4");
    assert.equal(stored.files[0].size, videoData.length);
    assert.equal(Number((await store.one("SELECT count(*) n FROM blobs"))!.n), 0);

    // 2) Legacy pre-uploaded blobId flow still validates ownership and materializes as pure file
    const blobId = await store.blob("video/mp4", videoData);
    await store.grantBlobUser(blobId, "user-owner");
    await assert.rejects(
      storeAttachments(store, session.id, { files: [{ blobId, name: "legacy.mp4" }] }, "user-stranger"),
      /无权限/,
    );
    const legacyStored = await storeAttachments(
      store,
      session.id,
      { files: [{ blobId, name: "legacy.mp4" }] },
      "user-owner",
    );
    assert.equal(legacyStored.files.length, 1);
    assert.match(legacyStored.files[0].url || "", /^\/api\/files\/users\/user-owner\//);
    assert.equal(legacyStored.files[0].mime, "video/mp4");
    assert.equal(legacyStored.files[0].size, videoData.length);
  } finally {
    await store.close();
  }
});

test("model capabilities, config, and provider bodyFor support native video_url", async () => {
  const catalog = convertCatalog({
    data: [
      {
        id: "gemini-2.5-pro",
        architecture: { input_modalities: ["text", "image", "video"] },
        context_length: 1000000,
        max_output_tokens: 65536,
      },
    ],
  });
  assert.deepEqual(catalog["gemini-2.5-pro"].modalities?.input, ["text", "image", "video"]);

  const model = resolveModel({
    model: "p/gemini-2.5-pro",
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "https://openrouter.ai/api/v1",
        models: catalog,
      },
    },
  });
  assert.equal(model.supportsImages, true);
  assert.equal(model.supportsVideo, true);

  const mp4B64 = makeFakeMp4Bytes(32).toString("base64");
  const { body } = await bodyFor(
    model,
    "sys",
    [{ role: "user", text: "What happens in this video?", videos: [{ mime: "video/mp4", data: mp4B64 }] }],
    [],
  );
  const userContent = body.messages[1].content;
  assert(Array.isArray(userContent));
  assert.deepEqual(userContent[1], {
    type: "video_url",
    cache_control: { type: "ephemeral" },
    video_url: { url: `data:video/mp4;base64,${mp4B64}` },
  });
});

test("Engine projects uploaded animated GIF as contact sheet while keeping original GIF in DB", async () => {
  const { store, engine, close } = await makeFixture();
  try {
    const session = await store.newSession({ scene: "lightweight" });
    const gif = await makeAnimatedGif([
      { r: 255, g: 0, b: 0 },
      { r: 0, g: 255, b: 0 },
      { r: 0, g: 0, b: 255 },
    ]);
    const stored = await storeAttachments(store, session.id, {
      images: [{ mime: "image/gif", data: gif.toString("base64") }],
    });
    assert.equal(stored.images[0].mime, "image/gif");

    let seenMessages: any[] = [];
    engine.providers.chat = (async (_model: any, _system: string, messages: any[]) => {
      seenMessages = messages;
      return { role: "assistant", text: "看到了红绿蓝三帧" };
    }) as any;

    await engine.run(session.id, { role: "user", text: "看这个动图", images: stored.images });

    // Stored message preserves original animated GIF file for web UI playback.
    const saved = (await store.messages(session.id)).find((m) => m.role === "user");
    assert.equal(saved?.images?.[0].mime, "image/gif");
    const savedFile = await store.readArchiveFile(saved!.images![0]);
    assert.equal((await inspectAnimatedImage(savedFile!.data))?.pages, 3);

    // Model view receives synthesized JPEG contact sheet + frame inspection hint.
    const modelUser = seenMessages.find((m) => m.role === "user" && (m.text || "").includes("看这个动图"));
    assert(modelUser);
    assert.equal(modelUser.images?.[0].mime, "image/jpeg");
    assert(modelUser.images?.[0].data, "contact sheet pixels projected inline");
    assert.match(modelUser.text, /动图附件.*共 3 帧.*frames=\[帧号列表\]/);
  } finally {
    await close();
  }
});

test("Engine sends native video_url to video-capable models and automatically falls back to contact sheet on HTTP 400", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vega-vid-engine-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const restoreFfmpeg = await installFakeFfmpeg(root);
  t.after(restoreFfmpeg);

  const db = join(root, "fixture.sqlite"), modelOptions = { modalities: { input: ["text", "image", "video"] } };
  let { store, engine, close } = await makeFixture(modelOptions, db);
  try {
    const session = await store.newSession({ cwd: root, scene: "lightweight" });
    const stored = await storeAttachments(store, session.id, {
      files: [{ name: "clip.mp4", mime: "video/mp4", data: makeFakeMp4Bytes(512).toString("base64") }],
    });

    const attempts: any[] = [];
    engine.providers.chat = (async (_model: any, _system: string, messages: any[]) => {
      const userMsg = messages.find((m) => m.role === "user" && (m.text || "").includes("看看视频"));
      attempts.push({
        hasVideos: Boolean(userMsg?.videos?.length),
        hasImages: Boolean(userMsg?.images?.length),
        text: userMsg?.text || "",
      });
      if (attempts.length === 1) {
        throw new ProviderError("Upstream error: unsupported content part type video_url", 400);
      }
      return { role: "assistant", text: "已通过关键帧总览查看视频" };
    }) as any;

    await engine.run(session.id, { role: "user", text: "看看视频", files: stored.files });

    assert.equal(attempts.length, 2, "retries once after HTTP 400 video rejection");
    assert.equal(attempts[0].hasVideos, true, "first attempt sends native video_url");
    assert.equal(attempts[0].hasImages, false);
    assert.equal(attempts[1].hasVideos, false, "second attempt drops native video_url");
    assert.equal(attempts[1].hasImages, true, "second attempt injects contact sheet image");
    assert.match(attempts[1].text, /已自动生成带时间戳的关键帧总览图/);
    assert.equal((await store.object<any>("context-state", session.id)).videoNativeFallback, true);
    const chat = engine.providers.chat;
    await close();
    ({ store, engine, close } = await makeFixture(modelOptions, db));
    engine.providers.chat = chat;
    await engine.run(session.id, { role: "user", text: "继续" });
    assert.equal(attempts.length, 3);
    assert.equal(attempts[2].hasVideos, false);
    assert.equal(attempts[2].hasImages, true);
  } finally {
    await close();
  }
});

test("frontend attachments helpers and components support pre-uploaded videos, inline video playback, and supportsVideo", async () => {
  const { attachmentPayload, isVideo, videoUrl } = await import("../web/src/attachments.js");
  assert.equal(isVideo({ name: "demo.mp4", mime: "video/mp4" }), true);
  assert.equal(isVideo({ name: "clip.mov", mime: "application/octet-stream" }), true);
  assert.equal(isVideo({ name: "client.ts", mime: "text/plain" }), false);
  assert.equal(isVideo({ name: "clip.ts", mime: "video/mp2t" }), true);
  assert.equal(isVideo({ name: "doc.pdf", mime: "application/pdf" }), false);
  assert.equal(videoUrl({ blobId: "blob-123" }), "/api/blobs/blob-123?inline=1");

  const payload = attachmentPayload([
    { name: "big.mp4", size: 50 << 20, mime: "video/mp4", blobId: "blob-abc" },
    { name: "small.txt", size: 5, mime: "text/plain", data: "aGVsbG8=" },
  ]);
  assert.deepEqual(payload.files, [
    { name: "big.mp4", size: 50 << 20, mime: "video/mp4", blobId: "blob-abc" },
    { name: "small.txt", size: 5, mime: "text/plain", data: "aGVsbG8=" },
  ]);

  const card = await readFile("web/src/FileCard.vue", "utf8");
  assert.match(card, /<video[^>]+:src="videoUrl\(file, debug\)"/);
  const settings = await readFile("web/src/ProviderSettings.vue", "utf8");
  assert.match(settings, /支持视频/);
  assert.match(settings, /supportsVideo/);
});

test(
  "HTTP /api/uploads streams video binary and /api/blobs serves Range 206 inline playback vs safe attachment download",
  { timeout: 30000, skip: !existsSync(resolve(".output/server/index.mjs")) },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "vega-media-http-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const db = join(dir, "media.db");
    const token = randomBytes(24).toString("base64url");
    // Reserve a free port cleanly.
    const probe = createServer();
    await new Promise<void>((yes) => probe.listen(0, "127.0.0.1", yes));
    const port = (probe.address() as any).port;
    await new Promise<void>((yes) => probe.close(() => yes()));

    const child = spawn(process.execPath, [resolve(".output/server/index.mjs")], {
      cwd: dir,
      env: {
        ...process.env,
        NITRO_HOST: "127.0.0.1",
        NITRO_PORT: String(port),
        VEGA_DB: db,
        VEGA_TOKEN: token,
        VEGA_SKILL_CACHE: join(dir, "skills"),
        VEGA_CHROMIUM_EXTERNAL: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let logs = "";
    child.stdout?.on("data", (c) => (logs += c));
    child.stderr?.on("data", (c) => (logs += c));
    const stopChild = async () => {
      if (child.exitCode === null) {
        const exited = new Promise<void>((yes) => child.once("close", () => yes()));
        child.kill();
        await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
      }
    };
    try {
      const base = `http://127.0.0.1:${port}/api`;
      let ready = false;
      for (let i = 0; i < 80; i++) {
        try {
          const r = await fetch(`${base}/auth/me`);
          if (r.ok) { ready = true; break; }
        } catch {}
        await new Promise((r) => setTimeout(r, 100));
      }
      assert(ready, "Nitro server did not become ready:\n" + logs);

      // Setup admin account to get session cookie + CSRF token.
      const setupRes = await fetch(`${base}/auth/setup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ setupToken: token, username: "admin", password: "test-password-1234" }),
      });
      const setupBody = await setupRes.text();
      assert.equal(setupRes.status, 200, `setup failed: ${setupBody}\n${logs}`);
      const cookie = setupRes.headers.get("set-cookie")!.split(";")[0];
      const { csrfToken } = JSON.parse(setupBody);

      // 1) Binary upload via POST /api/uploads
      const mp4 = makeFakeMp4Bytes(2048);
      const upRes = await fetch(`${base}/uploads`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          "X-CSRF-Token": csrfToken,
          "X-File-Name": encodeURIComponent("录制 demo.mp4"),
          "X-File-Mime": "video/mp4",
          "Content-Type": "application/octet-stream",
        },
        body: new Uint8Array(mp4),
      });
      const upBody = await upRes.text();
      assert.equal(upRes.status, 200, `upload failed: ${upBody}`);
      const uploaded = JSON.parse(upBody);
      assert.match(uploaded.url, /^\/api\/files\//);
      assert.equal(uploaded.name, "录制 demo.mp4");
      assert.equal(uploaded.mime, "video/mp4");
      assert.equal(uploaded.size, mp4.length);

      // Browsers may label TypeScript video/mp2t. Both upload and inline retrieval must inspect bytes.
      const transport = Buffer.alloc(188 * 3, 0xff);
      for (const offset of [0, 188, 376]) transport.set([0x47, 0x40, 0, 0x10], offset);
      for (const [name, data, expected] of [
        ["main.ts", Buffer.from("export const route = 1"), "text/plain"],
        ["stream.ts", transport, "video/mp2t"],
      ] as const) {
        const upload = await fetch(`${base}/uploads`, {
          method: "POST", headers: { Cookie: cookie, "X-CSRF-Token": csrfToken, "X-File-Name": name, "X-File-Mime": "video/mp2t" },
          body: new Uint8Array(data),
        });
        assert.equal(upload.status, 200);
        const result = await upload.json();
        assert.equal(result.mime, expected);
        const inline = await fetch(new URL(result.url + "?inline=1", base), { headers: { Cookie: cookie, Range: "bytes=0-15" } });
        assert.equal(inline.status, name === "stream.ts" ? 206 : 200);
        assert.equal(inline.headers.get("content-type"), name === "stream.ts" ? "video/mp2t" : "application/octet-stream");
        await inline.arrayBuffer();
      }

      // Binary uploads now return an archive URL. Test both archive and legacy blob readers.
      const seed = await Store.open(db);
      let blobId: string;
      try {
        blobId = await seed.blob("video/mp4", mp4);
        await seed.grantBlobUser(blobId, JSON.parse(setupBody).user.id);
      } finally { await seed.close(); }
      for (const url of [new URL(uploaded.url, base).href, `${base}/blobs/${blobId}`]) {
        const rangeRes = await fetch(`${url}?inline=1`, { headers: { Cookie: cookie, Range: "bytes=0-15" } });
        assert.equal(rangeRes.status, 206);
        assert.equal(rangeRes.headers.get("content-type"), "video/mp4");
        assert.equal(rangeRes.headers.get("accept-ranges"), "bytes");
        assert.equal(rangeRes.headers.get("content-range"), `bytes 0-15/${mp4.length}`);
        assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), mp4.subarray(0, 16));
        const dlRes = await fetch(`${url}?name=demo.mp4`, { headers: { Cookie: cookie } });
        assert.equal(dlRes.status, 200);
        assert.equal(dlRes.headers.get("content-type"), "application/octet-stream");
        assert.match(dlRes.headers.get("content-disposition") || "", /^attachment;/);
        assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), mp4);
      }
    } finally {
      await stopChild();
    }
  },
);
