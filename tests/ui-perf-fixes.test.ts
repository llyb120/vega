import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { reactive, ref } from "vue";
import { patchVaporRawSlotsLeak } from "../web/vapor-leak-plugin.js";
import {
  MANGA_ANIM_FRAMES,
  PIXEL_ROLE_IDS,
  getRoleClips,
  evaluateMangaClipLite,
  selectMangaFrameForPose,
  drawMangaAvatarCanvas,
} from "../web/src/pixel-avatar.js";
import { useStickBottom } from "../web/src/use-stick-bottom.js";
import { createChatCache } from "../web/src/chat-cache.js";

test("patchVaporRawSlotsLeak patches real @vue/runtime-vapor source so EMPTY_OBJ never pins unmounted instances", () => {
  const vaporSrc = readFileSync("node_modules/@vue/runtime-vapor/dist/runtime-vapor.esm-bundler.js", "utf8");
  const patched = patchVaporRawSlotsLeak(vaporSrc);
  assert.notEqual(patched, vaporSrc, "must patch @vue/runtime-vapor source");
  assert.match(patched, /if \(!rawSlots \|\| rawSlots === EMPTY_OBJ\) return rawSlots;/);
  assert.match(patched, /rawSlots = parent\.rawSlots === EMPTY_OBJ \? void 0 : parent\.rawSlots\)/);
  // Idempotent on already-patched output and untouched on unrelated files.
  assert.equal(patchVaporRawSlotsLeak(patched), patched);
  assert.equal(patchVaporRawSlotsLeak("export const x = 1;"), "export const x = 1;");
});

test("evaluateMangaClipLite produces valid lightweight manga poses across all 20 roles and 100 clips", () => {
  for (const roleId of PIXEL_ROLE_IDS) {
    const clips = getRoleClips(roleId);
    assert.equal(clips.length, 5);
    const frames = new Set<number>();
    for (const clip of clips) {
      const sequence = new Set<number>();
      for (const prog of [0, 0.25, 0.5, 0.75, 1]) {
        const pose: any = evaluateMangaClipLite(clip, prog * clip.totalMs);
        assert.equal(pose.isIdle, false);
        assert.equal(Number.isFinite(pose.fxIntensity), true);
        assert.equal(Number.isFinite(pose.fx2Intensity), true);
        assert.equal(Number.isFinite(pose.petrify), true);
        const frame = selectMangaFrameForPose(pose, prog * 5, clip.id, prog);
        assert.ok(Number.isInteger(frame) && frame >= 0 && frame < MANGA_ANIM_FRAMES.length);
        frames.add(frame);
        sequence.add(frame);
      }
      assert.equal(sequence.size, 4, roleId + "/" + clip.id + " must have four distinct poses");
    }
    assert.equal(frames.size, MANGA_ANIM_FRAMES.length, roleId + " must use every pose");
  }
  const fillCalls: number[] = [];
  const mockCtx = {
    fillStyle: "",
    fillRect(x: number, y: number, w: number, h: number) { fillCalls.push(x, y, w, h); },
    createRadialGradient() { return { addColorStop() {} }; },
    save() {},
    restore() {},
  };
  assert.equal(drawMangaAvatarCanvas(mockCtx as any, "coder", "#3878fb", null, "light", { size: 64 }), 0);
  assert.ok(fillCalls.length >= 4);
});

test("useStickBottom skips detached containers and avoids redundant scrollTop writes when already at bottom", async () => {
  let scrollWrites = 0;
  let scrollTopVal = 600;
  const detachedEl: any = {
    isConnected: false,
    scrollHeight: 1000,
    clientHeight: 400,
    get scrollTop() { return scrollTopVal; },
    set scrollTop(v: number) { scrollWrites++; scrollTopVal = v; },
    addEventListener() {},
    removeEventListener() {},
  };
  const container = ref<any>(detachedEl);
  const stick = useStickBottom(container);
  const detachedResult = await stick.scrollToBottom({ force: true });
  assert.equal(detachedResult, false);
  assert.equal(scrollWrites, 0);

  // Connected and already pinned at bottom (scrollTop=600, target=1000-400=600) -> no redundant write.
  detachedEl.isConnected = true;
  const alreadyBottomResult = await stick.scrollToBottom({ force: true });
  assert.equal(alreadyBottomResult, true);
  assert.equal(scrollWrites, 0);

  // Not at bottom -> writes scrollTop once.
  scrollTopVal = 120;
  const scrolledResult = await stick.scrollToBottom({ force: true });
  assert.equal(scrolledResult, true);
  assert.equal(scrollWrites, 1);
  assert.equal(scrollTopVal, 1000);
});

test("chat-cache put handles reactive Vue proxies cleanly without JSON stringify/parse", async () => {
  const cache = createChatCache("u1", "group:g1");
  const msg = reactive({
    seq: 1,
    role: "assistant",
    text: "hello",
    nested: { tags: ["a", "b"], created: new Date("2026-01-01T00:00:00.000Z") },
    ignoredFn: () => {},
  });
  // In Node without IndexedDB, put degrades gracefully after cloning reactive inputs.
  await cache.put("group:g1", [msg], false, reactive({ extra: 1 }) as any);
});

test("UI performance contracts stay wired across App, GroupChat, GroupWork, GroupStarMap, PixelAvatar, and Office engines", () => {
  const app = readFileSync("web/src/App.vue", "utf8");
  assert.match(app, /v-if="groupWorkspaceMounted"\s+v-show="groupWorkspaceActive"/);
  assert.match(app, /v-if="employeeWorkspaceMounted"\s+v-show="employeeWorkspaceActive"/);
  assert.match(app, /:active="groupWorkspaceActive"/);
  assert.match(app, /:working="employeeWorkspaceActive &&/);

  const groupWork = readFileSync("web/src/GroupWork.vue", "utf8");
  assert.match(groupWork, /props\.active === false \|\| event\.defaultPrevented/);
  assert.match(groupWork, /:active="active && !selectedKey && mapKind === 'territory'"/);
  assert.match(groupWork, /:active="active && !selectedKey && mapKind === 'star'"/);

  const starMap = readFileSync("web/src/GroupStarMap.vue", "utf8");
  assert.match(starMap, /disposeSpaceLayers\(spaceLayers\)/);
  assert.match(starMap, /spaceCanvasEl\.value\.width = 0/);

  const pixelAvatar = readFileSync("web/src/PixelAvatar.vue", "utf8");
  assert.match(pixelAvatar, /COMPACT_FRAME_MS/);
  assert.match(pixelAvatar, /evaluateMangaClipLite/);
  assert.match(pixelAvatar, /visibilitychange/);
  assert.doesNotMatch(pixelAvatar, /Math\.max\(192,/);

  const recolor = readFileSync("web/src/avatar-recolor.js", "utf8");
  const recolorTail = recolor.slice(recolor.indexOf("export function recolorCanvasWithMask"));
  assert.doesNotMatch(recolorTail, /getContext\([^)]*willReadFrequently/);

  const strip = readFileSync("web/src/TownStreetStrip.vue", "utf8");
  assert.doesNotMatch(strip, /backdrop-filter:\s*blur\(14px\)/);

  for (const enginePath of ["web/src/office-engine-25d.js", "web/src/office-engine-pixel.js"]) {
    const src = readFileSync(enginePath, "utf8");
    assert.match(src, /scheduleNextTick/);
    assert.match(src, /isMobilePerf \|\| stripMode \? 1\.5 : 2/);
  }
});
