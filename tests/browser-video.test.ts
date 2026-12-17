import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import sharp from "sharp";
import { extractPhaseEvidence } from "../server/core/agent-phase";
import { BrowserClips, canRecord, verificationAttachment } from "../server/core/browser-video";
import { isWorkReceipt } from "../server/core/delivery-review";
import { Files } from "../server/core/files";
import { findFfmpegBinaries } from "../server/core/media";
import type { Message, Session } from "../server/core/store";

const view = { url: "https://example.org/orders", items: [] };
const click = [{ op: "click", x: 30, y: 50 }];
const jpeg = async (background: string, width = 240) => (await sharp({
  create: { width, height: 120, channels: 3, background },
}).jpeg().toBuffer()).toString("base64");

function act(first: string, last: string) {
  return {
    ok: true, completed: 1, view: { ...view, screenshotB64: last },
    recording: { frames: [{ data: first, ms: 0 }, { data: last, ms: 5000 }], endMs: 9000 },
  };
}

test("recording requires a known safe page, meaningful input and a complete observation", async () => {
  assert.ok(canRecord(click, view, []));
  for (const page of [undefined, { ...view, url: "https://example.org/login" },
    { ...view, text: "验证码" }, { ...view, items: [{ password: true }] }]) {
    assert.ok(!canRecord(click, page, []));
  }
  for (const step of [{ op: "wait" }, { op: "upload" }, { op: "press", key: "Ctrl+V" },
    { op: "type", text: "123456" }, { op: "type", text: "secret" }]) {
    assert.ok(!canRecord([step], view, [{ site: "https://example.org", values: ["secret"] }]));
  }
  const clips = new BrowserClips();
  const res = act(await jpeg("white"), await jpeg("black"));
  for (const changes of [{ ok: false }, { completed: 0 }, { recording: undefined }, { status: "needs_review" },
    { viewError: "failed" }, { openedTabs: ["tab"] }, { view: { ...res.view, loadingState: "loading" } }]) {
    assert.equal(clips.remember({ ...res, ...changes }, 1), undefined);
  }
  assert.ok(clips.remember(res, 1));
});

test("only selected successful acts are exported in execution order, with still gaps removed", async t => {
  const bins = await findFfmpegBinaries();
  if (!bins) return t.skip("FFmpeg unavailable");
  const dir = await mkdtemp(join(tmpdir(), "vega-video-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = new Files(dir);
  const session = { id: "s", taskId: "orders", employeeId: "e" } as Session;
  const clips = new BrowserClips();
  const publish = (...ids: string[]) => clips.export(ids, files, session, AbortSignal.timeout(15000));
  const black = await jpeg("black"), green = await jpeg("#00ff00");
  const trial = clips.remember(act(black, await jpeg("red")), 1)!;
  const first = clips.remember(act(black, green), 1)!;
  const second = clips.remember(act(green, await jpeg("blue", 241)), 1)!;
  await assert.rejects(publish(first, first));
  const video = await publish(second, first);
  assert.ok(video && video.clips === 2);
  assert.ok(video.durationSec >= 1.6 && video.durationSec < 3);
  const { data } = await verificationAttachment(files, session, video.url);
  await assert.rejects(verificationAttachment(files, { ...session, taskId: "other" }, video.url));
  await assert.rejects(verificationAttachment(files, session, video.url.replace("/media/", "/../media/")));
  const path = join(dir, "movie.mp4");
  await writeFile(path, data);
  const { stdout } = await promisify(execFile)(bins.ffmpeg, ["-v", "error", "-i", path, "-vf", "scale=1:1",
    "-pix_fmt", "rgb24", "-f", "rawvideo", "-"], { encoding: "buffer" });
  assert.ok(stdout[0] < 10 && stdout[1] < 10 && stdout[2] < 10);
  assert.ok(stdout.some((v, i) => i % 3 === 1 && v > 230), "first result retained");
  assert.ok(!stdout.some((v, i) => i % 3 === 0 && v > 100), "no red trial frames");
  for (let i = 1; i <= 18; i++) assert.ok((stdout.at(-3 * i + 2) ?? 0) > 220, "final hold");
  await assert.rejects(publish(first));
  const still = clips.remember(act(green, await jpeg("#01fe01")), 1)!;
  assert.equal(await publish(still), undefined);
  clips.clear();
  await assert.rejects(publish(trial));
});

test("a movie receipt is carried through both browser roles and never counts as verification by itself", () => {
  const url = "/api/files/employees/e/t/media/verification-" + "a".repeat(64) + ".mp4";
  const row = { role: "tool", name: "browser_video", text: JSON.stringify({ ok: true, video: { url } }) } as Message;
  assert.equal(isWorkReceipt(row), false);
  for (const role of ["browser_agent", "ui_polish_agent"] as const) {
    const result = extractPhaseEvidence(role, [row, row, { ...row, error: true, text: "encoding failed" }]);
    assert.equal(result.hasHardError, false);
    assert.deepEqual("videos" in result.evidence && result.evidence.videos, [{ url }]);
    assert.ok(!("visualVerified" in result.evidence && result.evidence.visualVerified));
    assert.ok(!("videos" in extractPhaseEvidence(role, [{ ...row, name: "browser_eval" }]).evidence));
  }
});
