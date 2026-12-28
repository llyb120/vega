import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import {
  ZODIAC_AVATARS,
  BOT_AVATAR_SHAPES,
  BOT_AVATAR_COLORS,
  PIXEL_AVATAR_ROLES,
  BASE_PIXEL_AVATAR_ROLES,
  PIXEL_AVATAR_SERIES,
  PIXEL_AVATAR_COLORS,
  PIXEL_AVATAR_GENDERS,
  isAvatarPreset,
  employeeAvatarURL,
  userAvatarURL,
  parseBotAvatar,
  parsePixelAvatar,
  defaultBotAvatar,
  defaultPixelAvatar,
  resolvePixelAvatar,
  botAvatarPreset,
  pixelAvatarPreset,
  bubbleTint,
  avatarBubble,
} from "../shared/employee-avatars";
import {
  PIXEL_GRID_SIZE,
  RIG_PARTS,
  RIG_ANGLES,
  HEAD_EXPRESSIONS,
  NUMERIC_CHANNELS,
  PIXEL_SPRITES,
  PIXEL_ROLE_IDS,
  MANGA_ANIM_FRAMES,
  getRoleClips,
  selectMangaFrameForPose,
  evaluateFluidClip,
  evaluateFluidIdle,
  blendFluidPoses,
  computeFluidAirborneCamera,
  evaluateClipAt,
  evaluateIdleAt,
  blendStates,
  computeAirborneCamera,
  pickRandomAnimation,
  getPixelSprite,
  getPixelAvatarImageUrl,
  drawMangaAvatarCanvas,
  shade,
  shadePaletteForAngle,
} from "../web/src/pixel-avatar.js";
import { updateEmployeeAvatar, updateUserAvatar } from "../server/core/employee-avatar";
import { Employee, type EmployeeRuntime } from "../server/core/employee";
import { saveBotPolicy } from "../server/core/bot-policy";
import { Store } from "../server/core/store";
import { Vault } from "../server/core/vault";

async function fixture() {
  const store = await Store.open(":memory:");
  const runtime: EmployeeRuntime = { run: async () => {}, cancel() {}, isRunning: () => false, emit() {}, config: () => ({ scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] }, model: "fixture/model" }) };
  const root = new Employee(store, new Vault(store), runtime); root.closed = true;
  const employee = await root.for((await root.create({ name: "Avatar employee", avatar: "zodiac:aries" }, "owner")).id);
  return { store, root, employee };
}

test("all 12 zodiac presets are real square WebP assets and avatar URLs never accept arbitrary paths or remote tracking URLs", async () => {
  assert.equal(ZODIAC_AVATARS.length, 12);
  assert.equal(new Set(ZODIAC_AVATARS.map(avatar => avatar.id)).size, 12);
  for (const avatar of ZODIAC_AVATARS) {
    const value = "zodiac:" + avatar.id;
    assert(isAvatarPreset(value));
    assert.equal(employeeAvatarURL("employee", value), `/avatars/zodiac/${avatar.id}.webp`);
    const metadata = await sharp(`web/public/avatars/zodiac/${avatar.id}.webp`).metadata();
    assert.equal(metadata.format, "webp");
    assert.equal(metadata.width, 512); assert.equal(metadata.height, 512);
  }
  assert.equal(employeeAvatarURL("employee", ""), "");
  const blob = "blob-" + "1".repeat(32);
  assert.equal(employeeAvatarURL("employee", blob), `/api/employees/employee/avatar?v=${blob}`);
  for (const value of ["https://tracker.example/avatar", "javascript:alert(1)", "data:image/svg+xml,...", "zodiac:../secret", "/api/blobs/" + blob, "zodiac:unknown"]) {
    assert.equal(isAvatarPreset(value), false);
    assert.equal(employeeAvatarURL("employee", value), "");
  }
});

test("illustrated manga citizens expose 80 roles, 400 expressive clips and retain the original 100, 12-frame manga choreography, smooth high-DPI rendering, theme-aware caching, and fast cold init", () => {
  assert.equal(PIXEL_GRID_SIZE, 64, "64×64 logical coordinate space for fallback SVG & FX scaling");
  assert.deepEqual([...RIG_PARTS], ["head", "torso", "armL", "armR", "legL", "legR", "prop"]);
  assert.deepEqual([...RIG_ANGLES], ["front", "side", "back"]);
  assert.deepEqual([...MANGA_ANIM_FRAMES], [
    "idle_neutral",
    "idle_blink",
    "talk_smile",
    "work_focus",
    "action_windup",
    "action_peak",
    "shock_panic",
    "celebrate_star",
    "special_1",
    "special_2",
    "special_3",
    "special_4",
  ]);
  assert(HEAD_EXPRESSIONS.length >= 15, "exposes 15+ distinct facial expressions");
  assert(PIXEL_AVATAR_ROLES.length >= 20 && PIXEL_AVATAR_COLORS.length >= 12);
  assert.equal(new Set(PIXEL_AVATAR_ROLES.map(role => role.id)).size, PIXEL_AVATAR_ROLES.length);
  const females = PIXEL_AVATAR_ROLES.filter(role => role.gender === "female");
  const males = PIXEL_AVATAR_ROLES.filter(role => role.gender === "male");
  assert(females.length >= 8 && males.length >= 8, "both genders are well represented");
  assert.deepEqual(PIXEL_AVATAR_GENDERS.map(g => g.id), ["all", "female", "male"]);
  assert.deepEqual(PIXEL_ROLE_IDS, PIXEL_AVATAR_ROLES.map(role => role.id));

  // 0. Source invariants: legacy procedural pixel-avatar renderer is completely removed;
  //    smooth high-DPI manga Canvas/<img> rendering only, zero timed fallback to old pixel art, optimistic picker UI
  assert.equal(existsSync("web/src/chibi-renderer.js"), false, "legacy chibi-renderer.js must be removed");
  assert.equal(existsSync("web/src/chibi-props.js"), false, "legacy chibi-props.js must be removed");
  for (const file of [
    "web/src/chibi-timeline.js",
    "web/src/pixel-avatar.js",
    "web/src/PixelAvatar.vue",
  ]) {
    const src = readFileSync(file, "utf8");
    assert.equal(/\bturnScaleX\s*[:=]/.test(src), false, `${file} must never squash characters with paper-flat turnScaleX`);
  }
  const avatarVueSrc = readFileSync("web/src/PixelAvatar.vue", "utf8");
  assert(avatarVueSrc.includes("imageSmoothingEnabled = true"), "PixelAvatar.vue enables high-quality canvas smoothing for illustrated manga art");
  assert.equal(avatarVueSrc.includes("image-rendering: pixelated"), false, "PixelAvatar.vue must not force pixelated CSS rendering on manga portraits");
  assert.equal(avatarVueSrc.includes("AVATAR_LOAD_GRACE_MS"), false, "PixelAvatar.vue must not time out shimmer into old pixel fallback on slow networks");
  assert(avatarVueSrc.includes("initMangaAvatarAssets"), "PixelAvatar.vue wires manga avatar asset preloading");
  assert(avatarVueSrc.includes("drawMangaAvatarCanvas"), "PixelAvatar.vue renders animated manga canvas frames");
  assert(avatarVueSrc.includes("IntersectionObserver"), "PixelAvatar.vue pauses off-screen animated avatars");
  assert(avatarVueSrc.includes("prefers-reduced-motion"), "PixelAvatar.vue honors prefers-reduced-motion");
  assert(avatarVueSrc.includes("ink-dark"), "PixelAvatar.vue tracks ink-dark theme switches");

  const avatarJsSrc = readFileSync("web/src/pixel-avatar.js", "utf8");
  assert.equal(avatarJsSrc.includes("chibi-renderer"), false, "pixel-avatar.js must not import removed legacy chibi-renderer");
  assert.equal(avatarJsSrc.includes("drawProceduralChibiCanvas"), false, "pixel-avatar.js must not draw legacy procedural pixel avatars");
  assert.equal(avatarJsSrc.includes("renderChibiToSvgPaths"), false, "pixel-avatar.js must not export legacy pixel SVG fallback");
  assert(avatarJsSrc.includes("getTintedMangaPortraitUrl"), "pixel-avatar.js serves cached 12-color tinted manga portrait URLs");
  assert(avatarJsSrc.includes("getTintedMangaAnimCanvas"), "pixel-avatar.js blits cached 12-color tinted 4x3 manga anim sheets");
  assert(avatarJsSrc.includes("drawMangaComicFx"), "pixel-avatar.js renders crisp manga comic FX overlays");

  const avatarAssetsSrc = readFileSync("web/src/avatar-assets.js", "utf8");
  assert(avatarAssetsSrc.includes("MANGA_AVATAR_MANIFEST"), "avatar-assets.js bundles MANGA_AVATAR_MANIFEST inline (zero manifest RTT)");
  assert.equal(avatarAssetsSrc.includes("kickRemainingAnims"), false, "avatar-assets.js must not eagerly preload all 20 anim sheets on startup");
  assert.equal(avatarAssetsSrc.includes("fetch(DEFAULT_MANIFEST_URL)"), false, "avatar-assets.js must not fetch manifest.json over HTTP");

  const pickerSrc = readFileSync("web/src/EmployeeAvatarPicker.vue", "utf8");
  assert(pickerSrc.includes("optimisticAvatar"), "EmployeeAvatarPicker uses optimistic UI for instant switching");

  // 1. Cold init across all 20 roles is instant and NEVER synthesizes legacy pixel SVG URLs before manga decode
  const coldStart = performance.now();
  for (const role of PIXEL_AVATAR_ROLES) {
    const sp = getPixelSprite(role.id);
    assert.equal(sp.id, role.id);
    const url = getPixelAvatarImageUrl(role.id, "#3878fb", "light");
    assert.equal(url, "", `${role.id} returns empty string before manga portrait decodes (no legacy pixel SVG fallback)`);
  }
  const coldTotalMs = performance.now() - coldStart;
  assert(coldTotalMs < 250, `cold init across all 80 roles must be fast (< 250ms, got ${coldTotalMs.toFixed(2)}ms)`);
  assert.equal(getPixelAvatarImageUrl("coder", "#3878fb", "ink-dark"), "");
  assert.equal(getPixelAvatarImageUrl("unknown", "#3878fb", "light"), "");

  // Headless drawMangaAvatarCanvas paints theme backdrop cleanly without throwing or invoking legacy pixel art
  const fillRectCalls: number[] = [];
  const mockCtx = {
    fillStyle: "",
    fillRect(x: number, y: number, w: number, h: number) { fillRectCalls.push(x, y, w, h); },
    createRadialGradient() { return { addColorStop() {} }; },
    save() {},
    restore() {},
  };
  assert.equal(drawMangaAvatarCanvas(mockCtx as any, "coder", "#3878fb", null, "light", { size: 128 }), 0);
  assert(fillRectCalls.length >= 4, "headless drawMangaAvatarCanvas renders clean manga studio backdrop");

  const allClipSignatures = new Set<string>();
  const usedMangaFrames = new Set<number>();
  let totalClips = 0;
  let baseClips = 0;
  let clipsUsingYawRight = 0;
  let clipsUsingYawLeft = 0;
  let clipsUsingBack = 0;
  let clipsTurningMultiAxis = 0;
  let clipsUsingSnap = 0;
  let clipsUsingVibe = 0;

  // Verify idle blink choreography cycles cleanly between neutral (0) and blink (1)
  const idleFramesSeen = new Set<number>();
  for (let t = 0; t < 3.6; t += 0.05) {
    const f = selectMangaFrameForPose({ isIdle: true }, t, "idle", 0);
    assert(f === 0 || f === 1, `idle frame must be 0 or 1, got ${f}`);
    idleFramesSeen.add(f);
  }
  assert(idleFramesSeen.has(0) && idleFramesSeen.has(1), "idle choreography must include both neutral (0) and blink (1)");

  for (const role of PIXEL_AVATAR_ROLES) {
    const isBase = BASE_PIXEL_AVATAR_ROLES.some(item => item.id === role.id);
    const sprite = (PIXEL_SPRITES as Record<string, any>)[role.id];
    assert.equal(sprite.id, role.id);
    assert.equal(sprite.name, role.name, role.id);
    assert.equal(sprite.gender, role.gender, role.id);
    assert(sprite.spec && typeof sprite.spec.coat === "string" && typeof sprite.spec.hairStyle === "string", `${role.id} defines declarative chibi spec`);
    assert(role.actions.length >= 5, `${role.id} defines >= 5 actions in shared metadata`);
    assert.equal(sprite.animations.length, 5, `${role.id} has 5 independent fluid animations`);
    assert.deepEqual(getRoleClips(role.id), sprite.animations, `${role.id} getRoleClips matches sprite.animations`);
    assert.deepEqual(sprite.actions, [...role.actions], `${role.id} sprite actions match shared metadata 100%`);
    assert.equal(new Set(sprite.animations.map((c: any) => c.id)).size, 5, `${role.id} clip ids are unique`);
    assert.equal(new Set(sprite.animations.map((c: any) => c.name)).size, 5, `${role.id} clip names are unique`);

    // Verify volumetric palette shading
    const basePal = sprite.palette("#3878fb");
    const sidePal = shadePaletteForAngle(basePal, "side");
    const backPal = shadePaletteForAngle(basePal, "back");
    assert.notEqual(sidePal.A, basePal.A);
    assert.notEqual(backPal.A, sidePal.A);

    // Verify 60fps idle breathing & untouched airborne camera at rest
    const idleBreath = evaluateFluidIdle(sprite.idlePose, 600);
    assert(idleBreath.isIdle === true && Number.isFinite(idleBreath.y), `${role.id} evaluates 60fps living idle`);
    const idleCam = computeFluidAirborneCamera(idleBreath);
    assert.deepEqual(idleCam, { y: 0, scale: 1 }, `${role.id} idle breathing stays untouched at scale 1.0`);
    const legacyIdle = evaluateIdleAt(sprite, 600);
    assert(legacyIdle && legacyIdle.head && legacyIdle.body);
    assert.deepEqual(computeAirborneCamera(role.id, legacyIdle, 58), { y: 0, scale: 1 });

    // Verify all 5 occupation Round-3 snappy-long fluidClip stories
    const roleClipSignatures = new Set<string>();
    for (const clipObj of sprite.animations) {
      totalClips++;
      if (isBase) baseClips++;
      assert.equal(clipObj.isFluidClip, true, `${role.id}:${clipObj.id} is authored with fluidClip`);
      assert(clipObj.beatCount >= 18, `${role.id}:${clipObj.id} has >= 18 dense snappy control points (got ${clipObj.beatCount})`);
      assert(clipObj.totalMs >= 9800 && clipObj.totalMs <= 12200, `${role.id}:${clipObj.id} duration ${clipObj.totalMs}ms within Round-3 9.8-12.2s target`);
      assert.equal(clipObj.durations.reduce((a: number, b: number) => a + b, 0), clipObj.totalMs);

      if (isBase && clipObj.points.some((pt: any) => (pt.snap ?? 0) > 0.1)) clipsUsingSnap++;
      if (isBase && clipObj.points.some((pt: any) => pt.pose.vibe && (pt.pose.vibeAmp ?? 0) > 0.1)) clipsUsingVibe++;

      const SAMPLES = 60;
      let movingTransitions = 0;
      let prevPose: any = null;
      let maxYaw = -2;
      let minYaw = 2;
      let maxBack = 0;
      const sampleSig: string[] = [];

      for (let i = 0; i <= SAMPLES; i++) {
        const ms = (i / SAMPLES) * clipObj.totalMs;
        const pose = evaluateFluidClip(clipObj, ms, ms / 1000);
        const mangaFrame = selectMangaFrameForPose(pose, ms / 1000, clipObj.id, i / SAMPLES);
        assert(Number.isInteger(mangaFrame) && mangaFrame >= 0 && mangaFrame < MANGA_ANIM_FRAMES.length, `${role.id}:${clipObj.id} valid manga frame index ${mangaFrame}`);
        if (isBase) usedMangaFrames.add(mangaFrame);
        for (const ch of NUMERIC_CHANNELS) {
          assert(Number.isFinite((pose as any)[ch]), `${role.id}:${clipObj.id}@${ms.toFixed(0)}ms channel ${ch} is finite`);
        }
        const cam = computeFluidAirborneCamera(pose);
        assert(cam.scale >= 0.72 && cam.scale <= 1.0, `${role.id}:${clipObj.id}@${ms.toFixed(0)}ms airborne cam.scale=${cam.scale}`);

        if (pose.yaw > maxYaw) maxYaw = pose.yaw;
        if (pose.yaw < minYaw) minYaw = pose.yaw;
        if (pose.back > maxBack) maxBack = pose.back;

        if (prevPose) {
          const delta =
            Math.abs(pose.yaw - prevPose.yaw) * 8 +
            Math.abs(pose.back - prevPose.back) * 8 +
            Math.abs(pose.x - prevPose.x) +
            Math.abs(pose.y - prevPose.y) +
            Math.abs(pose.lean - prevPose.lean) * 0.25 +
            Math.abs(pose.headTilt - prevPose.headTilt) * 0.25 +
            Math.abs(pose.armL - prevPose.armL) * 0.08 +
            Math.abs(pose.armR - prevPose.armR) * 0.08 +
            Math.abs(pose.legL - prevPose.legL) * 0.08 +
            Math.abs(pose.legR - prevPose.legR) * 0.08 +
            Math.abs(pose.propX - prevPose.propX) * 0.4 +
            Math.abs(pose.propY - prevPose.propY) * 0.4 +
            Math.abs(pose.propRot - prevPose.propRot) * 0.05 +
            Math.abs(pose.pupilX - prevPose.pupilX) * 2 +
            Math.abs(pose.squashY - prevPose.squashY) * 15;
          if (delta > 0.015) movingTransitions++;
        }
        prevPose = pose;
        if (i % 6 === 0) {
          sampleSig.push(`${Math.round(pose.yaw * 20)},${Math.round(pose.back * 20)},${Math.round(pose.y * 5)},${Math.round(pose.armR)},${pose.expr},${pose.prop},${pose.fx}`);
        }
      }

      // Continuous alive high-energy motion: >= 90% moving frames (zero dead statues!)
      const movingPct = movingTransitions / SAMPLES;
      assert(movingPct >= 0.9, `${role.id}:${clipObj.id} must maintain >=90% continuous living motion (got ${(movingPct * 100).toFixed(1)}%)`);

      // Smooth settle back to front neutral + vibeAmp: 0 at t = totalMs
      const startPose = evaluateFluidClip(clipObj, 0, 0);
      const endPose = evaluateFluidClip(clipObj, clipObj.totalMs, clipObj.totalMs / 1000);
      assert(Math.abs(endPose.yaw) < 0.05 && Math.abs(endPose.back) < 0.05, `${role.id}:${clipObj.id} settles cleanly back to front (yaw=${endPose.yaw}, back=${endPose.back})`);
      assert(Math.abs(endPose.x) < 0.5 && Math.abs(endPose.y) < 0.5, `${role.id}:${clipObj.id} settles near neutral center`);
      assert(Math.abs(endPose.vibeAmp) <= 0.02, `${role.id}:${clipObj.id} fades vibeAmp cleanly to 0 at t=1 (got ${endPose.vibeAmp})`);

      // Smooth idle-to-clip blend + legacy wrapper check
      const blended = blendFluidPoses(idleBreath, startPose, 0.5);
      assert(Number.isFinite(blended.yaw) && Number.isFinite(blended.armR));
      const legacyStart = evaluateClipAt(clipObj, 0);
      const legacyBlend = blendStates(legacyIdle, legacyStart, 0.5);
      assert(legacyBlend && legacyBlend.head && legacyBlend.body);

      if (isBase && maxYaw >= 0.4) clipsUsingYawRight++;
      if (isBase && minYaw <= -0.4) clipsUsingYawLeft++;
      if (isBase && maxBack >= 0.6) clipsUsingBack++;
      if (isBase && ((maxYaw >= 0.4 && minYaw <= -0.35) || maxBack >= 0.6)) clipsTurningMultiAxis++;

      const sig = sampleSig.join("|");
      roleClipSignatures.add(sig);
      allClipSignatures.add(`${role.id}:${sig}`);
    }
    assert.equal(roleClipSignatures.size, 5, `${role.id} all 5 clips are visually distinct`);

    // Verify random picker avoids immediate repeats and visits diverse clips
    const chosen = new Set<string>();
    let prev = "";
    for (let i = 0; i < 40; i++) {
      const next = pickRandomAnimation(role.id, prev);
      assert(next.id !== prev, `${role.id} avoids repeating the same clip immediately`);
      assert(sprite.animations.some((c: any) => c.id === next.id));
      chosen.add(next.id);
      prev = next.id;
    }
    assert(chosen.size >= 4, `${role.id} random picker visits diverse occupation animations`);

    for (const color of PIXEL_AVATAR_COLORS) {
      const value = pixelAvatarPreset(role.id, color.id);
      assert(isAvatarPreset(value), value);
      assert.deepEqual(parsePixelAvatar(value), { role: role.id, color: color.id, hex: color.hex, gender: role.gender });
      assert.equal(employeeAvatarURL("employee", value), "", "pixel avatars render inline, never as a URL");
    }
  }

  assert.equal(baseClips, 100, "retain all original base clips and quality thresholds");
  assert.equal(totalClips, 400, "80 citizens × 5 occupation animations = 400 total clips");
  assert.equal(allClipSignatures.size, totalClips, "every single occupation animation clip across all 80 roles is unique");
  assert.equal(usedMangaFrames.size, MANGA_ANIM_FRAMES.length, `all 12 illustrated manga frames (0..11) are actively choreographed across clips (used: ${[...usedMangaFrames].sort().join(",")})`);
  assert(clipsUsingSnap >= 90, `expected broad punchy snap usage across 100 clips (got ${clipsUsingSnap})`);
  assert(clipsUsingVibe >= 90, `expected broad high-energy vibe flurry usage across 100 clips (got ${clipsUsingVibe})`);
  assert(clipsUsingYawRight >= 45, `expected rich volumetric right-3/4 turns across 100 clips (got ${clipsUsingYawRight})`);
  assert(clipsUsingYawLeft >= 35, `expected rich volumetric left-3/4 turns across 100 clips (got ${clipsUsingYawLeft})`);
  assert(clipsUsingBack >= 12, `expected rich volumetric back-view turns across 100 clips (got ${clipsUsingBack})`);
  assert(clipsTurningMultiAxis >= 35, `expected multi-axis 2.5D turns across clips (got ${clipsTurningMultiAxis})`);

  // Verify flagship volumetric 2.5D storytelling clips
  const sampleClip = (roleId: string, clipId: string) => {
    const clip = getPixelSprite(roleId).animations.find((c: any) => c.id === clipId)!;
    assert(clip, `${roleId}:${clipId} exists`);
    return Array.from({ length: 81 }, (_, i) => evaluateFluidClip(clip, (i / 80) * clip.totalMs, ((i / 80) * clip.totalMs) / 1000));
  };

  const astroFloat = sampleClip("astronaut", "float");
  assert(
    astroFloat.some((p) => p.yaw > 0.65) && astroFloat.some((p) => p.back > 0.7) && astroFloat.some((p) => p.yaw < -0.65),
    "astronaut:float performs a full volumetric 360° zero-G somersault",
  );
  const ninjaStep = sampleClip("ninja", "shadowstep");
  assert(
    ninjaStep.some((p) => p.yaw < -0.5) && ninjaStep.some((p) => p.yaw > 0.5) && ninjaStep.some((p) => p.back > 0.7) && ninjaStep.some((p) => p.afterimage > 0.5),
    "ninja:shadowstep cycles volumetric headings with afterimage trails",
  );
  const coderTyping = sampleClip("coder", "typing");
  assert(
    coderTyping.some((p) => Math.abs(p.yaw) >= 0.4) && coderTyping.some((p) => p.prop === "laptopFire") && coderTyping.some((p) => p.prop === "extinguisher" || p.prop2 === "extinguisher"),
    "coder:typing features volumetric turn, burning laptop, and extinguisher aftermath",
  );
  const chefWok = sampleClip("chef", "wok");
  assert(
    chefWok.some((p) => Math.abs(p.yaw) >= 0.4) && chefWok.some((p) => p.prop === "wok") && chefWok.some((p) => p.prop === "plate" || p.prop2 === "plate"),
    "chef:wok showcases volumetric wok toss + golden plating finish",
  );

  for (const value of [
    "pixel:", "pixel:coder", "pixel:coder:", "pixel:unknown:red", "pixel:coder:unknown",
    "pixel:coder:red:extra", "pixel:coder:#ff0000", "pixel:../x:red", "PIXEL:coder:red",
    "bot:", "bot:round", "bot:unknown:red", "bot:round:#ff0000",
  ]) assert.equal(isAvatarPreset(value), false, value);

  for (const shape of BOT_AVATAR_SHAPES) {
    const legacy = botAvatarPreset(shape.id, "teal");
    assert(isAvatarPreset(legacy), legacy);
    assert.deepEqual(parseBotAvatar(legacy), { shape: shape.id, color: "teal", hex: "#0fb4a3" });
    const resolved = resolvePixelAvatar(legacy, "seed");
    assert.equal(resolved.color, "teal");
    assert.equal(resolved.hex, "#0fb4a3");
    assert(PIXEL_AVATAR_ROLES.some(r => r.id === resolved.role));
  }

  assert.deepEqual(defaultPixelAvatar("employee-a"), defaultPixelAvatar("employee-a"), "the default pixel citizen is stable per employee");
  assert(new Set(["a", "b", "c", "d", "e", "f", "g", "h"].map(seed => JSON.stringify(defaultPixelAvatar(seed)))).size > 4, "default citizens vary across employees");
  assert.deepEqual(defaultBotAvatar("employee-a"), defaultBotAvatar("employee-a"));
  assert.equal(shade("#000000", 0.5), "#808080");
  assert.equal(shade("#ffffff", -1), "#000000");
});

test("collections are exact, and legacy default resolution is unchanged for old unconfigured citizens", () => {
  assert.deepEqual(PIXEL_AVATAR_SERIES.map(({id,name,roles}) => [id,name,roles.length]), [
    ["base","基础系列",20],["travel","世界终末旅行团",20],["lab","不正常动物研究所",20],["summer","童年时光",20],
  ]);
  assert.deepEqual(PIXEL_AVATAR_ROLES.slice(0,20), BASE_PIXEL_AVATAR_ROLES);
  for (const series of PIXEL_AVATAR_SERIES) {
    assert.equal(series.roles.filter(r=>r.gender==="female").length,10);
    assert.equal(series.roles.filter(r=>r.gender==="male").length,10);
  }
  for (let i=0;i<200;i++) {
    const seed="prior-bot-"+i;
    let hash=2166136261;
    for(const c of seed) hash=Math.imul(hash^c.charCodeAt(0),16777619)>>>0;
    const role=BASE_PIXEL_AVATAR_ROLES[hash%20], color=PIXEL_AVATAR_COLORS[(hash>>>8)%PIXEL_AVATAR_COLORS.length];
    assert.deepEqual(defaultPixelAvatar(seed),{role:role.id,gender:role.gender,color:color.id,hex:color.hex});
  }
});

test("preset selection, clearing and reopening preserve the employee's own avatar without accepting an arbitrary blob reference", async () => {
  const { store, root, employee } = await fixture();
  try {
    assert.equal((await employee.state()).avatar, "zodiac:aries");
    await updateEmployeeAvatar(employee, { preset: "zodiac:pisces" });
    const reopened = new Employee(store, root.vault, root.runtime);
    assert.equal((await (await reopened.for(employee.employeeId)).state()).avatar, "zodiac:pisces");
    await assert.rejects(employee.control({ action: "settings", avatar: "blob-" + "1".repeat(32) }), /avatar/);
    assert.equal((await employee.state()).avatar, "zodiac:pisces");
    await updateEmployeeAvatar(employee, { preset: "pixel:doctor:teal" });
    assert.equal((await employee.state()).avatar, "pixel:doctor:teal");
    await updateEmployeeAvatar(employee, { preset: "bot:cloud:teal" });
    assert.equal((await employee.state()).avatar, "bot:cloud:teal");
    await assert.rejects(updateEmployeeAvatar(employee, { preset: "pixel:doctor:#00ffaa" }));
    assert.equal((await employee.state()).avatar, "bot:cloud:teal");
    await updateEmployeeAvatar(employee, { preset: "" });
    assert.equal((await employee.state()).avatar, "");
    await assert.rejects(async () => await root.create({ name: "Bad", avatar: "https://tracker.example/pixel" }, "owner"), /avatar/);
  } finally { root.close(); await store.close(); }
});

test("new employees automatically get diverse unused pixel citizens without changing existing avatars", async () => {
  const { store, root } = await fixture();
  try {
    const selected = await root.create({ name: "Selected", avatar: "pixel:doctor:teal" }, "owner");
    const legacy = await root.create({ name: "Legacy" }, "owner");
    await (await root.for(legacy.id)).update((state) => { state.avatar = ""; });
    const before = await Promise.all((await root.all()).map(async (employee) => await employee.state()));
    const used = new Set(before.filter((state) => state.ownerId === "owner").map((state) => {
      const pixel = resolvePixelAvatar(state.avatar, state.id);
      return pixelAvatarPreset(pixel.role, pixel.color);
    }));
    const created = [];
    while ((await root.all()).length < 50) {
      const state = await root.create({ name: `Automatic ${created.length}`, ...(created.length % 2 ? { avatar: "" } : {}) }, "owner");
      assert(parsePixelAvatar(state.avatar), "persist an explicit pixel preset, not a hash-only default");
      assert(!used.has(state.avatar!), state.avatar);
      used.add(state.avatar!);
      created.push(state);
    }
    const createdRoles = new Set(created.map(s => parsePixelAvatar(s.avatar)!.role));
    assert(createdRoles.size >= 15, "auto-assignment spreads across diverse professions before repeating");
    for (const state of before) assert.equal((await (await root.for(state.id)).state()).avatar, state.avatar);
    const reopened = new Employee(store, root.vault, root.runtime);
    for (const state of created) assert.equal((await (await reopened.for(state.id)).state()).avatar, state.avatar);
    assert.equal((await (await reopened.for(selected.id)).state()).avatar, "pixel:doctor:teal");
    // Hardcoded 50-bot limit was replaced by configurable bot-policy globalMaxBots.
    const extra = await root.create({ name: "FiftyFirst" }, "owner");
    assert(parsePixelAvatar(extra.avatar));
    await saveBotPolicy(store, { globalMaxBots: (await store.countEmployeeMeta()) });
    await assert.rejects(async () => await root.create({ name: "Full" }, "owner"), /上限/);
  } finally { root.close(); await store.close(); }
});

test("custom avatar uploads are normalized, metadata-free and stored separately from employee state", async () => {
  const { store, root, employee } = await fixture();
  try {
    const input = await sharp({ create: { width: 300, height: 180, channels: 4, background: "#6699dd" } }).withMetadata({ orientation: 6 }).png().toBuffer();
    const result = await updateEmployeeAvatar(employee, { mime: "image/png", data: input.toString("base64") });
    assert.equal(result.employeeId, employee.employeeId);
    assert.match(result.avatar, /^avatar-[a-f\d]{32}$/);
    assert.equal((await employee.state()).avatar, result.avatar);
    assert.equal(Number((await store.one("SELECT COUNT(*) count FROM blobs") as any).count), 0, "custom avatars do not write to DB blobs table");
    const image = (await store.files.readAvatar("employees", employee.employeeId, result.avatar))!;
    const metadata = await sharp(image).metadata();
    assert.equal(metadata.format, "webp");
    assert.equal(metadata.width, 512); assert.equal(metadata.height, 512);
    assert.equal(metadata.exif, undefined); assert.equal(metadata.orientation, undefined);
    assert(!JSON.stringify(await employee.state()).includes(input.toString("base64")));
    assert.equal((await root.state()).avatar, undefined, "another employee's avatar is unchanged");
  } finally { root.close(); await store.close(); }
});

test("invalid, oversized and disguised image uploads leave the current avatar and blob store unchanged", async () => {
  const { store, root, employee } = await fixture();
  try {
    const before = (await store.one("SELECT COUNT(*) count FROM blobs") as any).count;
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>').toString("base64");
    const jpeg = await sharp({ create: { width: 10, height: 10, channels: 3, background: "white" } }).jpeg().toBuffer();
    for (const input of [
      { preset: "zodiac:unknown" }, { preset: "javascript:alert(1)" },
      { mime: "image/svg+xml", data: svg }, { mime: "image/png", data: svg },
      { mime: "image/png", data: jpeg.toString("base64") }, { mime: "image/png", data: "not base64!" },
      { mime: "__proto__", data: "YQ==" }, { mime: "image/png", data: "A".repeat(7 * 1024 * 1024 + 1) },
    ]) await assert.rejects(updateEmployeeAvatar(employee, input));
    assert.equal((await employee.state()).avatar, "zodiac:aries");
    assert.equal((await store.one("SELECT COUNT(*) count FROM blobs") as any).count, before);
  } finally { root.close(); await store.close(); }
});

test("my own message bubbles take the color of the employee I am talking to, one color per employee", () => {
  assert.equal(bubbleTint("#1d1d21").fill, "#1d1d21", "deep fills keep their exact color");
  assert.notEqual(bubbleTint("#ffa424").fill, "#ffa424");
  assert.equal(bubbleTint("#ffa424").ink, "#fff");
  const luminance = (hex: string) => {
    const full = hex.length === 4 ? "#" + hex.slice(1).replace(/./g, (digit) => digit + digit) : hex;
    const [r, g, b] = [1, 3, 5].map(at => Number.parseInt(full.slice(at, at + 2), 16) / 255)
      .map(value => value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  for (const color of BOT_AVATAR_COLORS) {
    const { fill, ink } = bubbleTint(color.hex);
    assert.equal(ink, "#fff", color.id);
    const [light, dark] = [luminance(fill), luminance(ink)].sort((a, b) => b - a);
    assert((light + 0.05) / (dark + 0.05) >= 4.5, `${color.id} bubble text is below WCAG AA`);
  }
  assert.deepEqual(avatarBubble("pixel:doctor:teal", "any"), bubbleTint("#0fb4a3"));
  assert.deepEqual(avatarBubble("bot:cloud:teal", "any"), bubbleTint("#0fb4a3"));
  assert.deepEqual(avatarBubble("pixel:doctor:teal", "another"), avatarBubble("pixel:doctor:teal", "any"));
  for (const seed of ["e1", "e2", "e3"]) assert.deepEqual(avatarBubble("", seed), bubbleTint(defaultPixelAvatar(seed).hex));
  assert.notDeepEqual(avatarBubble("pixel:doctor:teal", "e1"), avatarBubble("pixel:coder:red", "e1"));
  assert(new Set(Array.from({ length: 8 }, (_, n) => avatarBubble("", "employee-" + n).fill)).size > 1, "two employees do not share one color");
});

test("updating employee or user avatars emits live sidebar metadata, generates fresh cache-busting versioned URLs on repeat uploads, and syncs App.vue sidebar lists immediately", async () => {
  const events: Array<{ type: string; data: any }> = [];
  const store = await Store.open(":memory:");
  const runtime: EmployeeRuntime = {
    run: async () => {},
    cancel() {},
    isRunning: () => false,
    emit(type, data) {
      events.push({ type, data });
    },
    config: () => ({
      scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] },
      model: "fixture/model",
    }),
  };
  const root = new Employee(store, new Vault(store), runtime);
  root.closed = true;
  try {
    const created = await root.create({ name: "SidebarBot", avatar: "pixel:coder:blue" }, "owner");
    const employee = await root.for(created.id);
    events.length = 0;

    const waitForAvatarEvent = async (expectedAvatar: string) => {
      for (let i = 0; i < 40; i++) {
        const hit = events.findLast((e) => e.type === "employee_changed" && e.data?.employeeId === created.id && e.data?.avatar === expectedAvatar);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 5));
      }
      return undefined;
    };

    // 1. Preset change emits employee_changed carrying both activeTasks counts AND the new avatar/name
    const presetRes = await updateEmployeeAvatar(employee, { preset: "pixel:doctor:teal" });
    assert.deepEqual(presetRes, { employeeId: created.id, avatar: "pixel:doctor:teal" });
    const presetEvt = await waitForAvatarEvent("pixel:doctor:teal");
    assert.ok(presetEvt, "preset avatar update emits employee_changed");
    assert.equal(presetEvt.data.avatar, "pixel:doctor:teal");
    assert.equal(presetEvt.data.name, "SidebarBot");
    assert.equal(typeof presetEvt.data.activeTasks, "number");

    // 2. Uploading the exact same image bytes twice produces distinct versioned URLs (?v=avatar-...) so browser image cache never serves stale pixels
    const pngBytes = await sharp({ create: { width: 64, height: 64, channels: 4, background: "#3388ee" } }).png().toBuffer();
    const b64 = pngBytes.toString("base64");
    events.length = 0;
    const upload1 = await updateEmployeeAvatar(employee, { mime: "image/png", data: b64 });
    const upload2 = await updateEmployeeAvatar(employee, { mime: "image/png", data: b64 });
    assert.notEqual(upload1.avatar, upload2.avatar, "re-uploading same image generates a fresh avatar ID");
    assert.notEqual(
      employeeAvatarURL(created.id, upload1.avatar),
      employeeAvatarURL(created.id, upload2.avatar),
      "employeeAvatarURL changes query ?v= on every upload",
    );
    const uploadEvt = await waitForAvatarEvent(upload2.avatar);
    assert.ok(uploadEvt, "custom avatar upload emits employee_changed");
    assert.equal(uploadEvt.data.avatar, upload2.avatar);

    // 3. User avatar repeat uploads also generate fresh versioned URLs and clear cleanly
    const userUp1 = await updateUserAvatar(store, "user-1", { mime: "image/png", data: b64 });
    const userUp2 = await updateUserAvatar(store, "user-1", { mime: "image/png", data: b64 });
    assert.match(userUp1.avatar, /^avatar-[a-f\d]{32}$/);
    assert.match(userUp2.avatar, /^avatar-[a-f\d]{32}$/);
    assert.notEqual(userUp1.avatar, userUp2.avatar);
    assert.notEqual(userAvatarURL("user-1", userUp1.avatar), userAvatarURL("user-1", userUp2.avatar));
    const userCleared = await updateUserAvatar(store, "user-1", { clear: true });
    assert.equal(userCleared.avatar, "");
    assert.equal(userAvatarURL("user-1", userCleared.avatar), "");

    // 4. Verify App.vue & Accounts.vue wire immediate sidebar avatar synchronization and compile cleanly under Vue 3.6 Vapor
    const { parse, compileScript, compileTemplate } = await import("vue/compiler-sfc");
    const appSrc = readFileSync("web/src/App.vue", "utf8");
    const accountsSrc = readFileSync("web/src/Accounts.vue", "utf8");
    for (const [filename, src] of [["App.vue", appSrc], ["Accounts.vue", accountsSrc]] as const) {
      const { descriptor, errors } = parse(src, { filename });
      assert.deepEqual(errors, [], `${filename} parses without errors`);
      const script = compileScript(descriptor, { id: `avatar-sync-${filename}` });
      const tpl = compileTemplate({
        source: descriptor.template!.content,
        filename,
        id: `avatar-sync-${filename}`,
        vapor: true,
        compilerOptions: { bindingMetadata: script.bindings },
      });
      assert.deepEqual(tpl.errors, [], `${filename} compiles cleanly in Vapor mode`);
    }
    assert.match(appSrc, /@avatar="onEmployeeAvatarChanged"/, "EmployeeSettings @avatar updates both detail and sidebar list");
    assert.match(appSrc, /@avatar="onUserAvatarChanged"/, "Accounts @avatar updates sidebar user avatar immediately");
    assert.match(appSrc, /patchEmployeeMetaInLists\(id,\s*\{\s*avatar:\s*payload\.avatar\s*\}\)/);
    assert.match(appSrc, /patchEmployeeMetaInLists\(id,\s*\{\s*name:\s*data\.name,\s*avatar:\s*data\.avatar\s*\|\|\s*""\s*\}\)/);
    assert.match(accountsSrc, /emit\("avatar",\s*res\.avatar\)/);
  } finally {
    root.close();
    await store.close();
  }
});
