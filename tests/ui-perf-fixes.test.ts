import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { nextTick, reactive, ref } from "vue";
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

test("useStickBottom does not yank back against small-delta upward wheel scrolls and only re-attaches on downward scroll", async () => {
  const listeners = new Map<string, Function>();
  let scrollTopVal = 600;
  let scrollWrites = 0;
  const el: any = {
    isConnected: true,
    scrollHeight: 1000,
    clientHeight: 400,
    get scrollTop() { return scrollTopVal; },
    set scrollTop(v: number) {
      scrollWrites++;
      scrollTopVal = Math.max(0, Math.min(v, el.scrollHeight - el.clientHeight));
    },
    addEventListener(type: string, fn: Function) { listeners.set(type, fn); },
    removeEventListener(type: string) { listeners.delete(type); },
  };
  const content = ref<any>({});
  const container = ref<any>(el);
  const stick = useStickBottom(container, { content });

  // Smooth upward wheel: -3px frames within the 24px reattach zone must NOT re-lock stickToBottom.
  listeners.get("wheel")!({ deltaY: -3 });
  assert.equal(stick.stickToBottom.value, false);
  scrollTopVal = 597;
  listeners.get("scroll")!();
  assert.equal(stick.stickToBottom.value, false, "3px upward frame after wheel detach must not re-attach");

  // Content growth while user is edging upward must not yank scrollTop back down.
  el.scrollHeight = 1040;
  const autoFollow = await stick.scrollToBottom();
  assert.equal(autoFollow, false);
  assert.equal(scrollWrites, 0);
  assert.equal(scrollTopVal, 597);

  // Scrolling downward back into the reattach threshold re-locks stickToBottom.
  scrollTopVal = 625;
  listeners.get("scroll")!();
  assert.equal(stick.stickToBottom.value, true, "downward scroll into threshold re-attaches");

  // Cumulative slow upward scrollbar drag (2px per event without wheel) detaches once total drop exceeds detachDelta (4px).
  el.scrollHeight = 1040;
  scrollTopVal = 640;
  listeners.get("scroll")!();
  for (const nextTop of [637.5, 636, 634.5]) {
    scrollTopVal = nextTop;
    listeners.get("scroll")!();
  }
  assert.equal(stick.stickToBottom.value, false, "cumulative slow upward scroll detaches");
  stick.dispose();
});

test("useStickBottom preserves stickToBottom across shrink-clamp + same-frame reply growth and coordinates smooth vs instant scrolls", async () => {
  const listeners = new Map<string, Function>();
  const scrollToCalls: Array<{ top: number; behavior: string }> = [];
  let scrollTopVal = 529.2; // Fractional-DPI bottom (529.2 vs integer 1051 - 522 = 529 / dist ~ 1.6)
  const el: any = {
    isConnected: true,
    scrollHeight: 1051,
    clientHeight: 522,
    get scrollTop() { return scrollTopVal; },
    set scrollTop(v: number) {
      scrollTopVal = Math.max(0, Math.min(v, el.scrollHeight - el.clientHeight));
    },
    scrollTo(opts: { top: number; behavior: string }) {
      scrollToCalls.push(opts);
      if (opts.behavior === "instant") {
        scrollTopVal = Math.max(0, Math.min(opts.top, el.scrollHeight - el.clientHeight));
      }
    },
    addEventListener(type: string, fn: Function) { listeners.set(type, fn); },
    removeEventListener(type: string) { listeners.delete(type); },
  };
  const content = ref<any>({});
  const stick = useStickBottom(ref<any>(el), { content });
  await stick.scrollToBottom({ force: true });

  // Outbox status shrinks scrollHeight by 20px (browser clamps scrollTop to 509),
  // observeMaxTop sees the dip via scrollToBottom/resize, then typing indicator adds 83px before passive scroll fires.
  el.scrollHeight = 1031;
  scrollTopVal = 509;
  void stick.scrollToBottom();
  el.scrollHeight = 1114;
  listeners.get("scroll")!();
  assert.equal(stick.stickToBottom.value, true, "shrink-clamp followed by bottom growth must not falsely detach");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(scrollTopVal, 592);

  // Smooth jumpToBottom ignores redundant unchanged-height auto-follow calls, and force instant send cancels smooth scroll.
  stick.unlock();
  scrollTopVal = 120;
  await stick.jumpToBottom("smooth");
  assert.equal(stick.isSmoothScrolling(), true);
  assert.equal(scrollToCalls.length, 1);
  assert.equal(scrollToCalls[0].behavior, "smooth");

  await stick.scrollToBottom(); // Redundant ResizeObserver nudge with unchanged scrollHeight
  assert.equal(scrollToCalls.length, 1, "unchanged height must not clobber or restart smooth scroll");

  el.scrollHeight = 1200;
  await stick.scrollToBottom({ force: true }); // Explicit send supersedes smooth scroll immediately
  assert.equal(stick.isSmoothScrolling(), false);
  assert.equal(scrollToCalls.at(-1)?.behavior, "instant");
  assert.equal(scrollTopVal, 678);
  stick.dispose();
});

test("detached chat preserves exact visible message during real geometry changes; user scroll and pinned tail still win", async () => {
  const previous=globalThis.ResizeObserver, listeners=new Map<string,Function>();
  let resize:Function|undefined, rowHeight=100, width=800, rowsCount=24, top=750, writes=0;
  const nodes=Array.from({length:30},(_,i)=>({dataset:{messageSeq:String(i+1)},getBoundingClientRect(){const y=i*rowHeight-top;return {top:y,bottom:y+rowHeight,height:rowHeight};}}));
  const el:any={isConnected:true,clientHeight:400,get clientWidth(){return width;},get scrollHeight(){return rowsCount*rowHeight;},
    get scrollTop(){return top;},set scrollTop(v:number){writes++;top=Math.max(0,Math.min(v,this.scrollHeight-this.clientHeight));},getBoundingClientRect(){return {top:0,right:width};},
    addEventListener(n:string,fn:Function){listeners.set(n,fn);},removeEventListener(n:string){listeners.delete(n);}};
  const content:any={querySelectorAll(){return nodes.slice(0,rowsCount);},contains(row:any){return nodes.includes(row);}};
  class FixtureObserver {constructor(callback:Function){resize=callback;}observe(){}disconnect(){}}
  globalThis.ResizeObserver=FixtureObserver as any;
  try {
    const stick=useStickBottom(ref<any>(el),{content:ref<any>(content),initialStick:false});
    listeners.get("scroll")!(); // seq8 partially visible, offset -50
    width=400;rowHeight=180;
    listeners.get("scroll")!(); // a layout clamp notification is not an intentional scroll
    resize!();
    assert.equal(top,7*180+50,"same real seq8 and reading offset after width reflow");
    assert.equal(stick.stickToBottom.value,false);
    assert.equal(stick.preserveMeasuredAnchor(),true,"virtual measurement delegates to one real reader anchor");
    const beforeMeasureWrites=writes;
    resize!(); // width observer may already have restored the same anchor
    await nextTick();
    assert.equal(top,7*180+50);
    assert.equal(writes,beforeMeasureWrites,"a second virtual measurement cannot add an estimated delta");
    const after=top, beforeWrites=writes;
    rowsCount++;
    resize!();
    assert.equal(top,after,"append at bottom must not move old reading offset");assert.equal(writes,beforeWrites);
    assert.equal(stick.preserveMeasuredAnchor(),true);
    listeners.get("wheel")!({deltaY:-100}); // explicit reader motion wins during another resize
    assert.equal(stick.preserveMeasuredAnchor(),false,"fresh gesture clears anchor; old virtual fallback is available");
    width=650;rowHeight=140;top=240;listeners.get("scroll")!();resize!();
    assert.equal(top,240,"a newer actual user scroll must not be snapped back to the prior message");
    stick.lock();assert.equal(stick.preserveMeasuredAnchor(),false);await stick.scrollToBottom({force:true});
    rowsCount++;resize!();await new Promise(r=>setTimeout(r,10));
    assert.equal(top,rowsCount*rowHeight-el.clientHeight,"ordinary pinned follow remains active");
    stick.dispose();
  } finally { if(previous)globalThis.ResizeObserver=previous;else delete (globalThis as any).ResizeObserver; }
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
});
