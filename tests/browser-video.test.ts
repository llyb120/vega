import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import sharp from "sharp";
import { extractPhaseEvidence } from "../server/core/agent-phase";
import {
  BrowserClips,
  canRecord,
  DEFAULT_VIDEO_TRIM_CONFIG,
  diffScreen,
  planVideoTimeline,
  resolveVideoTrimConfig,
  verificationAttachment,
} from "../server/core/browser-video";
import { isWorkReceipt } from "../server/core/delivery-review";
import { Files } from "../server/core/files";
import { findFfmpegBinaries } from "../server/core/media";
import type { Message, Session } from "../server/core/store";

const view = { url: "https://example.org/orders", items: [] };
const click = [{ op: "click", x: 30, y: 50 }];
const jpeg = async (background: string, width = 240, height = 120) => (await sharp({
  create: { width, height, channels: 3, background },
}).jpeg().toBuffer()).toString("base64");

async function jpegWithBox(
  background: string,
  box: { left: number; top: number; width: number; height: number; color: string },
  width = 1440,
  height = 900,
) {
  const patch = await sharp({
    create: { width: box.width, height: box.height, channels: 3, background: box.color },
  }).png().toBuffer();
  return (await sharp({
    create: { width, height, channels: 3, background },
  }).composite([{ input: patch, left: box.left, top: box.top }]).jpeg({ quality: 82 }).toBuffer()).toString("base64");
}

function act(first: string, last: string, extra: Record<string, any> = {}) {
  return {
    ok: true, completed: 1, view: { ...view, screenshotB64: last },
    recording: { frames: [{ data: first, ms: 0 }, { data: last, ms: 5000 }], endMs: 9000 },
    ...extra,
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

test("gentle ingestion keeps 1-frame fast clicks, partial multi-step progress and thinned long clips", async () => {
  const white = await jpeg("white");
  const gray = await jpeg("#808080");
  const black = await jpeg("black");
  const clips = new BrowserClips({ maxClipFrames: 20 });

  // Fast single click: only 1 screencast frame before action + post-act view screenshot = 2 distinct frames.
  const fastId = clips.remember({
    ok: true,
    completed: 1,
    view: { ...view, screenshotB64: black },
    recording: { frames: [{ data: white, ms: 0 }], endMs: 140 },
  }, 1);
  assert.ok(fastId, "1 screencast frame + distinct final screenshot should be retained");

  // Multi-step batch where steps 1-2 succeeded and step 3 errored: keep context clip by default.
  const partialId = clips.remember({
    ok: false,
    completed: 2,
    error: "提交按钮被禁用",
    view: { ...view, screenshotB64: black },
    recording: { frames: [{ data: white, ms: 0 }, { data: gray, ms: 200 }], endMs: 450 },
  }, 3, { trail: ['click "新建"', 'type "订单A"'] });
  assert.ok(partialId, "partial multi-step clip with completed > 0 should be retained");
  const partialClip = clips.list().find(c => c.id === partialId)!;
  assert.equal(partialClip.partial, true);
  assert.equal(partialClip.completed, 2);
  assert.equal(partialClip.totalSteps, 3);
  assert.equal(partialClip.error, "提交按钮被禁用");

  // Strict opt-out config still rejects partial clips.
  const strictClips = new BrowserClips({ allowPartialClips: false });
  assert.equal(strictClips.remember({
    ok: false,
    completed: 2,
    error: "err",
    view: { ...view, screenshotB64: black },
    recording: { frames: [{ data: white, ms: 0 }, { data: gray, ms: 200 }], endMs: 450 },
  }, 3), undefined);

  // Oversized frame stream (> maxClipFrames) is thinned instead of discarded, keeping first & final frames.
  const manyFrames = Array.from({ length: 40 }, (_, i) => ({
    data: i % 2 === 0 ? white : gray,
    ms: i * 100,
  }));
  const longId = clips.remember({
    ok: true,
    completed: 1,
    view: { ...view, screenshotB64: black },
    recording: { frames: manyFrames, endMs: 4100 },
  }, 1);
  assert.ok(longId, "long clip above maxClipFrames should thin rather than discard");
  const longClip = clips.list().find(c => c.id === longId)!;
  assert.ok(longClip.frames.length <= 20 && longClip.frames.length >= 2);
  assert.equal(longClip.frames[0].ms, 0);
  assert.equal(longClip.frames.at(-1)!.ms, 4100);
});

test("higher-resolution screen diff preserves virtual cursor and inline error badges while ignoring JPEG noise", async () => {
  const base = await jpeg("#f8fafc", 1440, 900);
  const withCursor = await jpegWithBox("#f8fafc", { left: 420, top: 310, width: 24, height: 26, color: "#0b101d" });
  const withBadge = await jpegWithBox("#f8fafc", { left: 520, top: 240, width: 52, height: 18, color: "#dc2626" });
  const green = await jpeg("#00ff00", 1440, 900);
  const greenNoise = await jpeg("#01fe01", 1440, 900);

  const sample = async (b64: string, w: number, h: number) =>
    sharp(Buffer.from(b64, "base64")).resize(w, h, { fit: "fill" }).toColourspace("srgb").removeAlpha().raw().toBuffer();

  // New gentle defaults (320x180, channel>12, pixels>=4): detects cursor & error badge, ignores #00ff00 vs #01fe01.
  const gentleBase = await sample(base, DEFAULT_VIDEO_TRIM_CONFIG.diffWidth, DEFAULT_VIDEO_TRIM_CONFIG.diffHeight);
  const gentleCursor = await sample(withCursor, DEFAULT_VIDEO_TRIM_CONFIG.diffWidth, DEFAULT_VIDEO_TRIM_CONFIG.diffHeight);
  const gentleBadge = await sample(withBadge, DEFAULT_VIDEO_TRIM_CONFIG.diffWidth, DEFAULT_VIDEO_TRIM_CONFIG.diffHeight);
  assert.equal(diffScreen(gentleBase, gentleCursor, DEFAULT_VIDEO_TRIM_CONFIG).same, false, "virtual cursor movement must be preserved");
  assert.equal(diffScreen(gentleBase, gentleBadge, DEFAULT_VIDEO_TRIM_CONFIG).same, false, "small inline error badge must be preserved");

  const gentleGreen = await sample(green, DEFAULT_VIDEO_TRIM_CONFIG.diffWidth, DEFAULT_VIDEO_TRIM_CONFIG.diffHeight);
  const gentleGreenNoise = await sample(greenNoise, DEFAULT_VIDEO_TRIM_CONFIG.diffWidth, DEFAULT_VIDEO_TRIM_CONFIG.diffHeight);
  assert.equal(diffScreen(gentleGreen, gentleGreenNoise, DEFAULT_VIDEO_TRIM_CONFIG).same, true, "JPEG noise stays deduplicated");

  // Legacy aggressive config (160x90, channel>18, pixels>=5) used to drop small cursor movements.
  const legacyCfg = { diffWidth: 160, diffHeight: 90, diffChannelThreshold: 18, diffMinPixels: 5 };
  const legacyBase = await sample(base, legacyCfg.diffWidth, legacyCfg.diffHeight);
  const legacyCursor = await sample(withCursor, legacyCfg.diffWidth, legacyCfg.diffHeight);
  assert.ok(
    diffScreen(gentleBase, gentleCursor, DEFAULT_VIDEO_TRIM_CONFIG).changedPixels >
    diffScreen(legacyBase, legacyCursor, legacyCfg).changedPixels,
    "320x180 diff captures more cursor signal than 160x90",
  );
});

test("gentle timeline preserves context -> error -> fix -> result while trimming duplicate retries and long waits", async () => {
  const home = await jpeg("#f1f5f9", 1440, 900);
  const homeCursor = await jpegWithBox("#f1f5f9", { left: 300, top: 200, width: 24, height: 26, color: "#0b101d" });
  const modal = await jpeg("#e2e8f0", 1440, 900);
  const modalError = await jpegWithBox("#e2e8f0", { left: 480, top: 320, width: 120, height: 28, color: "#dc2626" });
  const modalErrorCursor = await jpegWithBox("#e2e8f0", { left: 480, top: 320, width: 120, height: 28, color: "#dc2626" });
  // Small cursor click wiggle on the error screen (still same end state)
  const retryWiggle = await sharp(Buffer.from(modalError, "base64"))
    .composite([{
      input: await sharp({ create: { width: 24, height: 26, channels: 3, background: "#0b101d" } }).png().toBuffer(),
      left: 700,
      top: 500,
    }])
    .jpeg({ quality: 82 })
    .toBuffer()
    .then(b => b.toString("base64"));
  const fixPage = await jpeg("#dbeafe", 1440, 900); // scene cut to fixed view
  const success = await jpeg("#dcfce7", 1440, 900);

  const clips = new BrowserClips();
  const c1 = clips.remember({
    ok: true, completed: 1, view: { ...view, screenshotB64: modal },
    recording: { frames: [{ data: home, ms: 0 }, { data: homeCursor, ms: 100 }, { data: modal, ms: 400 }], endMs: 650 },
  }, 1, { trail: ['click "新建订单"'] })!;
  const c2 = clips.remember({
    ok: false, completed: 1, error: "手机号格式校验失败", view: { ...view, screenshotB64: modalError },
    recording: { frames: [{ data: modal, ms: 0 }, { data: modalError, ms: 3000 }], endMs: 3200 },
  }, 2, { trail: ['click "提交"'] })!;
  // Two consecutive identical failed retries on the exact same error screen
  const c3 = clips.remember({
    ok: false, completed: 1, error: "手机号格式校验失败", view: { ...view, screenshotB64: modalErrorCursor },
    recording: { frames: [{ data: modalError, ms: 0 }, { data: retryWiggle, ms: 120 }, { data: modalErrorCursor, ms: 300 }], endMs: 400 },
  }, 2, { trail: ['click "提交"'] })!;
  const c4 = clips.remember({
    ok: false, completed: 1, error: "手机号格式校验失败", view: { ...view, screenshotB64: modalErrorCursor },
    recording: { frames: [{ data: modalError, ms: 0 }, { data: retryWiggle, ms: 120 }, { data: modalErrorCursor, ms: 300 }], endMs: 400 },
  }, 2, { trail: ['click "提交"'] })!;
  // Scene cut to fix + final success
  const c5 = clips.remember({
    ok: true, completed: 1, view: { ...view, screenshotB64: success },
    recording: { frames: [{ data: fixPage, ms: 0 }, { data: success, ms: 150 }], endMs: 300 },
  }, 1, { trail: ['click "保存并确认"'] })!;

  const selected = [c1, c2, c3, c4, c5];
  const gentlePlan = await clips.plan(selected, AbortSignal.timeout(15000));

  assert.equal(gentlePlan.stats.keptClips, 3, "keep open (c1), first error (c2), and fix->success (c5)");
  assert.equal(gentlePlan.stats.droppedDuplicateClips, 2, "drop consecutive duplicate retries c3 & c4");
  assert.equal(gentlePlan.stats.sceneCuts, 1, "detect scene cut into c5");
  assert.deepEqual(
    gentlePlan.stats.clips.map(c => [c.clipId, c.status]),
    [[c1, "kept"], [c2, "kept"], [c3, "dropped_duplicate_retry"], [c4, "dropped_duplicate_retry"], [c5, "kept"]],
  );
  // Opening context holds >= 0.8s (12 frames)
  assert.ok(gentlePlan.timeline[0].count >= 12, `opening hold too short: ${gentlePlan.timeline[0].count}`);
  // Scene-cut opening frame (fixPage) holds >= 0.6s (9 frames) instead of flashing 2 frames (0.13s)
  const sceneCutFrame = gentlePlan.timeline.find(t => t.clipId === c5)!;
  assert.ok(sceneCutFrame.count >= 9, `scene cut start hold too short: ${sceneCutFrame.count}`);
  // Final success holds 1.6s (24 frames)
  assert.equal(gentlePlan.timeline.at(-1)!.count, 24);

  // Compare with legacy aggressive parameters on the same retained clips: gentle retains cursor & readable holds.
  const legacyPlan = await planVideoTimeline(
    clips.list().filter(c => [c1, c2, c5].includes(c.id)),
    {
      diffWidth: 160,
      diffHeight: 90,
      diffChannelThreshold: 18,
      diffMinPixels: 5,
      startHoldMs: 400,
      minStateHoldMs: 0,
      continuousMotionMs: 0,
      maxIntraClipGapMs: 333,
      clipBoundaryHoldMs: 667,
      sceneCutStartHoldMs: 0,
      endHoldMs: 1200,
    },
  );
  assert.ok(gentlePlan.stats.durationSec > legacyPlan.stats.durationSec, "gentle pacing gives readable holds vs rushed legacy cuts");
  assert.ok(
    gentlePlan.timeline.filter(t => t.clipId === c1).length >= legacyPlan.timeline.filter(t => t.clipId === c1).length,
    "gentle diff preserves cursor motion inside c1",
  );

  // Config override can also retain duplicate retries when requested.
  const keepRetriesPlan = await clips.plan(selected, AbortSignal.timeout(15000), { maxConsecutiveDuplicateRetries: 2 });
  assert.equal(keepRetriesPlan.stats.droppedDuplicateClips, 0);
  assert.equal(keepRetriesPlan.stats.keptClips, 5);
});

test("resolveVideoTrimConfig reads VEGA_VIDEO_* env vars and clamps bounds safely", () => {
  const prevGap = process.env.VEGA_VIDEO_MAX_GAP_MS;
  const prevPartial = process.env.VEGA_VIDEO_ALLOW_PARTIAL;
  const prevEnd = process.env.VEGA_VIDEO_END_HOLD_MS;
  try {
    process.env.VEGA_VIDEO_MAX_GAP_MS = "1500";
    process.env.VEGA_VIDEO_ALLOW_PARTIAL = "false";
    process.env.VEGA_VIDEO_END_HOLD_MS = "999999";
    const cfg = resolveVideoTrimConfig({ startHoldMs: 1200 });
    assert.equal(cfg.maxIntraClipGapMs, 1500);
    assert.equal(cfg.allowPartialClips, false);
    assert.equal(cfg.endHoldMs, 10_000, "clamped to safe upper bound");
    assert.equal(cfg.startHoldMs, 1200, "explicit override takes precedence");
  } finally {
    if (prevGap === undefined) delete process.env.VEGA_VIDEO_MAX_GAP_MS; else process.env.VEGA_VIDEO_MAX_GAP_MS = prevGap;
    if (prevPartial === undefined) delete process.env.VEGA_VIDEO_ALLOW_PARTIAL; else process.env.VEGA_VIDEO_ALLOW_PARTIAL = prevPartial;
    if (prevEnd === undefined) delete process.env.VEGA_VIDEO_END_HOLD_MS; else process.env.VEGA_VIDEO_END_HOLD_MS = prevEnd;
  }
});

test("only selected successful acts are exported in execution order, with still gaps gently trimmed", async t => {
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
  assert.ok(video.durationSec >= 2.5 && video.durationSec < 5);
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

test("caption text omits raw inputs, credentials and URLs; bilingual layout stays bounded",async()=>{
  const {captureClipCaption,safeCaptionText,wrapCaption}=await import("../server/core/browser-video-caption");
  const metadata=captureClipCaption([{op:"click"},{op:"type",text:"private-typed-fixture"},{op:"scroll"}],
    "已填写 private-typed-fixture","出现筛选后的结果列表",[]);
  assert.deepEqual(metadata,{expectation:"出现筛选后的结果列表"},"operations and raw entered value omitted");
  for(const unsafe of [
    "打开 https://example.invalid/?password=fixture",
    "验证 user@example.invalid", "验证码 123456","手机 13800138000",
    "凭据 fixtureVaultSecret","选择 fixtureRuntimeSecret", "身份证 123456789012345678",
    "Authorization: Bearer private-token", "打开 example.invalid/private-orders", "查看 internal.service", "检查内部路径 reports/orders", "检查 /restricted-dir", "核实「张三」", "张三", "查看客户 林测试", "查看 林测试 的记录", "查看订单 A123", "筛选关联项目 XYZ", "查看客户记录",
  ])assert.equal(safeCaptionText(unsafe,[{site:"https://example.invalid",values:["fixtureVaultSecret"]}],v=>v.replace("fixtureRuntimeSecret","[hidden]")),undefined);
  assert.equal(safeCaptionText("核对中文筛选结果 / Filter results"),"核对中文筛选结果 / Filter results");
  const genericUi=["打开筛选面板","确认筛选条件已生效","打开下拉菜单","切换页签","检查弹出窗口","提交表单","Open filter panel","Open dropdown menu","Switch tab","Check popup","Submit form"];
  for(const phrase of genericUi){
    assert.equal(safeCaptionText(phrase),phrase);
    assert.equal(safeCaptionText(phrase,[],()=>"[hidden]"),undefined,"public words may still equal a known secret");
    assert.equal(safeCaptionText(phrase+" 林测试"),undefined);
  }
  const wrapped=wrapCaption("这是一段需要换行的中文描述 and this English phrase should remain readable with very long content",16,2);
  assert.equal(wrapped.length,2);assert(wrapped[1].endsWith("…"));
});

test("captions explain the check, omit operational prose and keep only independently safe fields",async()=>{
  const {captureClipCaption}=await import("../server/core/browser-video-caption");
  const capture=(notes?:string,expected?:string)=>captureClipCaption(click,notes,expected,[]);
  const question="标签筛选是否生效",expectation="列表只显示符合所选标签的项目";
  assert.deepEqual(capture(question,expectation),{question,expectation});
  assert.deepEqual(capture("翻页后是否保留筛选条件","筛选项保持选中"),
    {question:"翻页后是否保留筛选条件",expectation:"筛选项保持选中"});
  assert.deepEqual(capture("点击筛选按钮",expectation),{expectation});
  assert.deepEqual(capture(question,"显示客户姓名"),{question});
  assert.deepEqual(capture("查看客户姓名",expectation),{expectation});
  assert.deepEqual(capture("筛选结果是否更新","筛选结果是否更新"),{question:"筛选结果是否更新"});
  assert.equal(capture("打开筛选面板","点击保存按钮"),undefined);
  assert.equal(capture("点击、填写、滚动"),undefined);
  assert.equal(capture("操作已完成"),undefined);
  assert.equal(capture("验证通过","操作已完成"),undefined);
  assert.equal(capture("验证成功","点击已完成按钮"),undefined);
  assert.equal(capture(),undefined);
  assert.equal(captureClipCaption([{op:"type",text:"标签"}],question,expectation,[]),undefined);
});

test("caption cues follow the exact compacted clip timeline; a static first failure is shown, duplicate failures not mislabeled or replayed",async()=>{
  const {captureClipCaption,captionTimeline}=await import("../server/core/browser-video-caption");
  const clips=new BrowserClips();
  const black=await jpeg("black"),green=await jpeg("#00ff00"),same=await jpeg("#01ff00"),same2=await jpeg("#00fe01"),blue=await jpeg("blue");
  const meta=(intent:string)=>({trail:["click-1"],caption:captureClipCaption([{op:"click"}],intent,"显示对应状态",[])});
  const start=clips.remember(act(black,green),1,meta("列表是否可见"))!;
  const firstFailure=clips.remember(act(green,same,{ok:false,error:"private-raw-error-do-not-show",completed:1}),2,meta("保存后状态是否更新"))!;
  const duplicate=clips.remember(act(same,same2,{ok:false,error:"private-raw-error-do-not-show",completed:1}),2,meta("保存后状态是否更新"))!;
  const fixed=clips.remember(act(same2,blue),1,meta("刷新后是否保留已选状态"))!;
  assert(start&&firstFailure&&duplicate&&fixed);
  const selected=clips.list();
  const trimmed=await planVideoTimeline(selected,undefined,undefined,true);
  const {frames,cues,totalFrames}=captionTimeline(trimmed.timeline,selected,trimmed.stats.fps);
  assert.deepEqual(cues.map(c=>c.clipId),[start,firstFailure,fixed]);
  assert(!cues.some(c=>c.clipId===duplicate));
  assert.deepEqual(cues[1].rows.map(r=>r.text),["验证　保存后状态是否更新","预期　显示对应状态","验证中断"]);
  assert.deepEqual(cues[2].rows.map(r=>r.text),["验证　刷新后是否保留已选状态","预期　显示对应状态"]);
  assert.doesNotMatch(JSON.stringify(cues),/private-raw-error|点击|执行结果|实际观察|首尾画面|业务结果|已执行|通过/);
  assert.deepEqual(frames.at(-1)?.cue?.rows,cues[2].rows);
  const mixed=captionTimeline(trimmed.timeline,selected.map(c=>c.id===fixed?{...c,caption:undefined}:c),trimmed.stats.fps);
  assert(mixed.frames.filter(f=>f.clipId===fixed).every(f=>!f.cue),"never carry another clip's objective forward");
  let cursor=0;
  for(const frame of frames){
    const cue=cues.find(c=>c.startFrame<=cursor&&cursor<c.endFrame);
    assert.equal(cue?.clipId,frame.cue?.clipId);
    if(cue){assert.equal(frame.clipId,cue.clipId);assert(cursor+frame.count<=cue.endFrame);}
    cursor+=frame.count;
  }
  assert.equal(cursor,totalFrames);
  assert(totalFrames<trimmed.stats.totalOutputFrames+Math.round(4*3.5*trimmed.stats.fps),"no old wall clock wait inserted");
  const redacted=selected.map(c=>({...c,caption:undefined}));
  const preserved=await planVideoTimeline(redacted,undefined,undefined,true);
  assert(preserved.timeline.some(f=>f.clipId===firstFailure));
  assert.equal(captionTimeline(preserved.timeline,redacted,trimmed.stats.fps).cues.length,0);
  const plain=await planVideoTimeline(selected);
  assert(!plain.timeline.some(f=>f.clipId===firstFailure),"opt-out retains prior static clip trimming");
});

test("real H264 captioned MP4 keeps full page unobscured, Chinese/English glyphs visible and opt-out plain in landscape and portrait",async t=>{
  const bins=await findFfmpegBinaries();if(!bins)return t.skip("FFmpeg unavailable");
  const dir=await mkdtemp(join(tmpdir(),"vega-caption-video-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const files=new Files(dir), session={id:"s",taskId:"caption-video-fixture",employeeId:"e"} as Session;
  const ff=promisify(execFile);
  const {captureClipCaption}=await import("../server/core/browser-video-caption");
  for(const [width,height] of [[640,360],[320,640]] as const){
    const first=await jpeg("#20aa50",width,height),last=await jpeg("#2955ee",width,height);
    const meta={caption:captureClipCaption([{op:"click"}],"核对筛选结果 / Filter results","列表只显示匹配记录",[])};
    const encode=async(captions:boolean)=>{
      const clips=new BrowserClips();const clipId=clips.remember(act(first,last),1,meta)!;
      const movie=await clips.export([clipId],files,session,AbortSignal.timeout(30000),undefined,captions);
      assert(movie);assert.equal(movie.captioned,captions);
      const path=join(dir,`movie-${width}-${captions}.mp4`);
      await writeFile(path,(await verificationAttachment(files,session,movie.url)).data);
      const probe=JSON.parse((await ff(bins.ffprobe,["-v","error","-show_streams","-of","json",path])).stdout).streams[0];
      assert.equal(probe.codec_name,"h264");assert.equal(probe.width,width);
      assert(captions?probe.height>height:probe.height===height,"caption canvas should preserve full un-cropped screenshot");
      const decoded=async(second:string)=>{
        const {stdout}=await ff(bins.ffmpeg,["-v","error","-ss",second,"-i",path,"-frames:v","1","-f","image2pipe","-c:v","png","-"],{encoding:"buffer",maxBuffer:4<<20});
        return sharp(stdout).removeAlpha().raw().toBuffer();
      };
      if(captions){
        const begin=await decoded("0.2"),end=await decoded(String(Math.max(0.1,movie.durationSec-0.2)));
        const center=((height>>1)*width+(width>>1))*3;
        assert(begin[center+1]>130&&begin[center+1]>begin[center+2]+70,"original green screenshot remains unchanged");
        assert(end[center+2]>180&&end[center+2]>end[center+1]+70,"original final blue screenshot remains unchanged");
        const footerStart=width*height*3;
        let bright=0,changed=0;
        for(let i=footerStart;i<begin.length;i+=3){
          if(begin[i]>135&&begin[i+1]>135&&begin[i+2]>135)bright++;
          if(Math.max(Math.abs(begin[i]-end[i]),Math.abs(begin[i+1]-end[i+1]),Math.abs(begin[i+2]-end[i+2]))>28)changed++;
        }
        assert(bright>30,"Chinese/English text pixels must be visible");
        assert(changed<bright*0.1,"the same check stays visible on the final frame");
      }
      return movie;
    };
    const annotated=await encode(true),plain=await encode(false);
    assert(annotated.durationSec>=plain.durationSec);
    assert(annotated.durationSec<=plain.durationSec+3,"only short readable opening/result holds are added");
  }
});


test("caption guard covers current worker, phase root and historically retrieved vault entries, including unavailable guard fail-closed",async()=>{
  const {guardedCaptionRedactor,safeCaptionText,captureClipCaption}=await import("../server/core/browser-video-caption");
  const {Redactor}=await import("../server/core/util");
  const {Tools}=await import("../server/core/tools");
  const root=new Redactor(),own=new Redactor(),rootValue="打开预览",ownValue="查看附件",oldValue="检查状态";
  root.add(rootValue);own.add(ownValue);
  const reads:string[]=[];let protectedKeys:string[]=[];
  // Exercise the real historic vault guard against only the two synthetic
  // session IDs holding previously retrieved credential IDs.
  const tool={session:{id:"child",phaseParent:"root",employeeId:"employee"},
    engine:{store:{messages:async(id:string)=>{reads.push(id);return [{role:"assistant",calls:[{name:"vault_get",arguments:{credentialId:id+"-key"}}]}];}},
      employeeFor:async()=>({vault:{redactionContents:async(ids:Set<string>)=>{protectedKeys=[...ids];return [oldValue,"筛选条件"];}}})}};
  const vault=await (Tools.prototype as any).sessionVaultRedactor.call(tool,true);
  assert.deepEqual(reads,["child","root"]);assert.deepEqual(protectedKeys,["child-key","root-key"]);
  const guards=guardedCaptionRedactor(()=>[own,root,vault]);
  for(const value of [rootValue,ownValue,oldValue,"筛选条件"]){
    assert.equal(safeCaptionText("核对结果 "+value),"核对结果 "+value,"otherwise-safe text must be rejected specifically by the secret guard");
    assert.equal(safeCaptionText("核对结果 "+value,[],guards),undefined);
  }
  assert.equal(safeCaptionText("核对筛选结果",[],guards),"核对筛选结果");
  const missing={...tool,engine:{...tool.engine,employeeFor:async()=>({vault:{redactionContents:async()=>[oldValue]}})}};
  await assert.rejects((Tools.prototype as any).sessionVaultRedactor.call(missing,true),/历史凭据保护/);
  const blocked=guardedCaptionRedactor(()=>[own,root],false);
  assert.equal(captureClipCaption([{op:"click"}],"核对筛选","列表显示",[],blocked),undefined);
  assert.equal(safeCaptionText("核对筛选结果",[],guardedCaptionRedactor(()=>{throw Error("unavailable");})),undefined);
});
