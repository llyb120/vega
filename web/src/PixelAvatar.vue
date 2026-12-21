<script>
import { ref as createModuleRef } from "vue";
import { initMangaAvatarAssets } from "./pixel-avatar.js";

// Track the most recently chosen clip per role across instances so different employees with the same role vary too.
const lastClipByRole = new Map();

// Single site-wide IntersectionObserver shared only by animated (animate === true) PixelAvatar instances.
let sharedObserver = null;
const visibilityCallbacks = new WeakMap();

function observeVisibility(el, cb) {
  if (typeof IntersectionObserver !== "function" || !el) return false;
  if (!sharedObserver) {
    sharedObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const listener = visibilityCallbacks.get(entry.target);
        if (listener) listener(entry.isIntersecting);
      }
    });
  }
  visibilityCallbacks.set(el, cb);
  sharedObserver.observe(el);
  return true;
}

function unobserveVisibility(el) {
  if (!el) return;
  visibilityCallbacks.delete(el);
  sharedObserver?.unobserve(el);
}

// Single shared theme tracker so cached static <img> & animated <canvas> backgrounds stay in sync with light / ink-dark switches.
const readDocumentTheme = () =>
  typeof document !== "undefined" && document.documentElement?.getAttribute("data-theme") === "ink-dark"
    ? "ink-dark"
    : "light";
const activeTheme = createModuleRef(readDocumentTheme());
let themeObserver = null;

function ensureThemeObserver() {
  if (themeObserver || typeof MutationObserver !== "function" || typeof document === "undefined" || !document.documentElement) return;
  activeTheme.value = readDocumentTheme();
  themeObserver = new MutationObserver(() => {
    const next = readDocumentTheme();
    if (activeTheme.value !== next) activeTheme.value = next;
  });
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
}

// Single shared reactive ticker bumped whenever manga portrait/anim WebPs finish decoding.
const mangaAssetVersion = createModuleRef(0);
let mangaAssetsSubscribed = false;

function ensureMangaAssets() {
  if (mangaAssetsSubscribed) return;
  mangaAssetsSubscribed = true;
  initMangaAvatarAssets(() => {
    mangaAssetVersion.value++;
  });
}

const BLEND_MS = 120;
const MANGA_CLIP_PLAYBACK_SCALE = 0.52;
const AVATAR_REVEAL_MS = 180;
const IDLE_LITE_POSE = Object.freeze({ isIdle: true });
const COMPACT_FRAME_MS = 67;  // ~15fps for small sidebar/header avatars (<=56px CSS)
const LARGE_FRAME_MS = 42;    // ~24fps for larger avatar showcase/picker canvases

// Shared page-visibility state + single module-level throttled ticker for all animated PixelAvatar instances.
const pageHidden = createModuleRef(typeof document !== "undefined" ? Boolean(document.hidden) : false);
let visibilityListenerAttached = false;
const activeAnimators = new Set(); // Set<{ step: (now: number) => void, minIntervalMs: number, lastPaintMs: number }>
let sharedTimerId = 0;
let sharedRafId = 0;
let sharedLastFlushMs = 0;

function ensureVisibilityListener() {
  if (visibilityListenerAttached || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  visibilityListenerAttached = true;
  pageHidden.value = Boolean(document.hidden);
  document.addEventListener("visibilitychange", () => {
    pageHidden.value = Boolean(document.hidden);
    if (pageHidden.value) {
      cancelSharedSchedule();
    } else if (activeAnimators.size > 0) {
      scheduleSharedTick(0);
    }
  });
}

function cancelSharedSchedule() {
  if (sharedTimerId) {
    clearTimeout(sharedTimerId);
    sharedTimerId = 0;
  }
  if (sharedRafId && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(sharedRafId);
    sharedRafId = 0;
  }
}

function flushSharedFrame(now) {
  sharedRafId = 0;
  if (pageHidden.value || activeAnimators.size === 0) return;
  sharedLastFlushMs = now;
  let nextDelay = Infinity;
  for (const entry of activeAnimators) {
    const due = entry.lastPaintMs + entry.minIntervalMs;
    // Coalesce entries due within ~1 display frame so multiple running avatars share one synchronized wake-up.
    if (now + 18 >= due) {
      entry.lastPaintMs = now;
      entry.step(now);
      if (entry.minIntervalMs < nextDelay) nextDelay = entry.minIntervalMs;
    } else {
      const rem = due - now;
      if (rem < nextDelay) nextDelay = rem;
    }
  }
  if (activeAnimators.size > 0 && !pageHidden.value) {
    scheduleSharedTick(Number.isFinite(nextDelay) ? Math.max(16, Math.round(nextDelay)) : COMPACT_FRAME_MS);
  }
}

function scheduleSharedTick(delayMs) {
  if (sharedTimerId || sharedRafId || pageHidden.value || activeAnimators.size === 0) return;
  const triggerRaf = () => {
    sharedTimerId = 0;
    if (pageHidden.value || activeAnimators.size === 0) return;
    if (typeof requestAnimationFrame === "function") {
      sharedRafId = requestAnimationFrame(flushSharedFrame);
    } else {
      flushSharedFrame(Date.now());
    }
  };
  if (delayMs <= 0) {
    triggerRaf();
  } else {
    sharedTimerId = setTimeout(triggerRaf, delayMs);
  }
}

function registerAnimator(entry) {
  if (sharedLastFlushMs > 0 && activeAnimators.size > 0) {
    entry.lastPaintMs = sharedLastFlushMs;
  }
  activeAnimators.add(entry);
  scheduleSharedTick(entry.minIntervalMs);
}

function unregisterAnimator(entry) {
  activeAnimators.delete(entry);
  if (activeAnimators.size === 0) cancelSharedSchedule();
}
</script>
<script setup vapor>
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  drawMangaAvatarBackdrop,
  getMangaAvatarBackdropCss,
  getMangaAvatarLoadState,
  hasMangaAvatarReady,
} from "./avatar-assets.js";
import {
  DEFAULT_POSE,
  blendFluidPoses,
  drawMangaAvatarCanvas,
  evaluateFluidClip,
  evaluateFluidIdle,
  evaluateMangaClipLite,
  getAvatarBadgeColors,
  getPixelAvatarImageUrl,
  getPixelSprite,
  hasMangaAnimReady,
  pickRandomAnimation,
  preloadMangaRole,
} from "./pixel-avatar.js";

const props = defineProps({ role: String, hex: String, animate: Boolean, clip: String });
const emit = defineEmits(["clip"]);
const isBrowser = typeof Image !== "undefined";
const sprite = computed(() => getPixelSprite(props.role));
const badgeColors = computed(() => getAvatarBadgeColors(props.hex || "#3878fb"));
const color = computed(() => badgeColors.value.color);
const activeClipId = ref("idle");
const frameIndex = ref(0);
const revealedFromShimmer = ref(false);
let sawShimmerForRole = false;
let canvasRevealStart = 0;

if (isBrowser) {
  ensureMangaAssets();
  preloadMangaRole(sprite.value.id, !!props.animate);
}

const loadState = computed(() => {
  void mangaAssetVersion.value;
  if (!isBrowser) return { ready: false, loading: false, failed: false };
  const roleId = sprite.value.id;
  if (hasMangaAvatarReady(roleId) || (props.animate && hasMangaAnimReady(roleId))) {
    return { ready: true, loading: false, failed: false };
  }
  return getMangaAvatarLoadState(roleId);
});

const showShimmer = computed(() => {
  if (!isBrowser) return false;
  return !loadState.value.ready && !loadState.value.failed;
});

if (showShimmer.value) {
  sawShimmerForRole = true;
}

const placeholderStyle = computed(() => ({
  background: getMangaAvatarBackdropCss(color.value, activeTheme.value),
}));

const staticSrc = computed(() => {
  if (props.animate || !loadState.value.ready) return "";
  void mangaAssetVersion.value;
  return getPixelAvatarImageUrl(sprite.value.id, color.value, activeTheme.value);
});
const root = ref(null);
const playing = ref(false);
const reduced = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

let onScreen = true;
let observedEl = null;
let resizeObserver = null;
let observedCanvas = null;
let lastOwnClipId = "";
let canvasBackingPx = 64;
let lastCssSize = 40;
const animatorEntry = {
  minIntervalMs: COMPACT_FRAME_MS,
  lastPaintMs: 0,
  step: tick,
};

// Continuous 60fps manga animation state machine:
// mode: "idle" | "blend_in" | "clip" | "blend_out"
let mode = "idle";
let phaseStart = 0;
let idleRestDuration = 1500;
let activeClipObj = null;
let blendFromPose = null;
let blendToPose = null;
let lastRenderedPose = null;
let lastRenderedMeta = { timeSec: 0, clipId: "idle", clipProgress: 0 };

function nowMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

function measureCanvasResolution(canvas) {
  if (!canvas) return 64;
  const rect = typeof canvas.getBoundingClientRect === "function" ? canvas.getBoundingClientRect() : null;
  const cssSize = rect && rect.width > 0 ? Math.max(rect.width, rect.height) : 40;
  lastCssSize = cssSize;
  animatorEntry.minIntervalMs = cssSize <= 56 ? COMPACT_FRAME_MS : LARGE_FRAME_MS;
  const dpr = typeof window !== "undefined" && window.devicePixelRatio ? Math.min(window.devicePixelRatio, 2) : 1;
  // Match actual rendered pixels (48px–256px) instead of forcing 192×192 on 28px sidebar icons.
  return Math.max(48, Math.min(256, Math.ceil(cssSize * dpr)));
}

function syncCanvasBacking(canvas) {
  if (!canvas) return false;
  const px = measureCanvasResolution(canvas);
  canvasBackingPx = px;
  if (canvas.width !== px || canvas.height !== px) {
    canvas.width = px;
    canvas.height = px;
    return true;
  }
  return false;
}

function paintPose(pose, timeSec = nowMs() / 1000, clipId = activeClipId.value, clipProgress = 0) {
  const canvas = root.value;
  if (!canvas || !pose) return;
  lastRenderedPose = pose;
  lastRenderedMeta = { timeSec, clipId, clipProgress };
  if (canvas.width !== canvasBackingPx || canvas.height !== canvasBackingPx) {
    canvas.width = canvasBackingPx;
    canvas.height = canvasBackingPx;
  }
  const ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
  if (!ctx) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.imageSmoothingEnabled = true;
  if ("imageSmoothingQuality" in ctx) ctx.imageSmoothingQuality = canvasBackingPx <= 96 ? "medium" : "high";

  if (showShimmer.value) {
    sawShimmerForRole = true;
    drawMangaAvatarBackdrop(ctx, canvasBackingPx, color.value, activeTheme.value);
    if (!reduced()) {
      const phase = ((timeSec * 0.72) % 1 + 1) % 1;
      const sweepX = (phase * 2.2 - 0.6) * canvasBackingPx;
      const bandW = canvasBackingPx * 0.42;
      const grad = ctx.createLinearGradient(sweepX - bandW, 0, sweepX + bandW, canvasBackingPx);
      const peakAlpha = activeTheme.value === "ink-dark" ? 0.11 : 0.36;
      grad.addColorStop(0, "rgba(255, 255, 255, 0)");
      grad.addColorStop(0.5, `rgba(255, 255, 255, ${peakAlpha})`);
      grad.addColorStop(1, "rgba(255, 255, 255, 0)");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, canvasBackingPx, canvasBackingPx);
    }
    return;
  }

  const mangaFrame = drawMangaAvatarCanvas(ctx, sprite.value, color.value, pose, activeTheme.value, {
    size: canvasBackingPx,
    timeSec,
    clipId,
    clipProgress,
  });
  if (playing.value && canvasRevealStart > 0 && !reduced()) {
    const elapsedReveal = nowMs() - canvasRevealStart;
    if (elapsedReveal < AVATAR_REVEAL_MS) {
      const t = Math.max(0, Math.min(1, elapsedReveal / AVATAR_REVEAL_MS));
      const eased = 1 - Math.pow(1 - t, 3);
      ctx.save();
      ctx.globalAlpha = 1 - eased;
      ctx.fillStyle = getMangaAvatarBackdropCss(color.value, activeTheme.value);
      ctx.fillRect(0, 0, canvasBackingPx, canvasBackingPx);
      ctx.restore();
    } else {
      canvasRevealStart = 0;
    }
  } else if (canvasRevealStart > 0 && (!playing.value || reduced())) {
    canvasRevealStart = 0;
  }
  if (hasMangaAnimReady(sprite.value.id) && frameIndex.value !== mangaFrame) {
    frameIndex.value = mangaFrame;
  }
}

function chooseClip() {
  const clips = sprite.value.animations;
  if (props.clip) {
    const forced = clips.find((item) => item.id === props.clip);
    if (forced) return forced;
  }
  const peerClip = lastClipByRole.get(sprite.value.id);
  const filtered = clips.filter((item) => item.id !== lastOwnClipId && item.id !== peerClip);
  const picked = filtered.length
    ? filtered[Math.floor(Math.random() * filtered.length)]
    : pickRandomAnimation(sprite.value.id, lastOwnClipId);
  lastOwnClipId = picked.id;
  lastClipByRole.set(sprite.value.id, picked.id);
  return picked;
}

function evalClipPose(clipObj, elapsedMs, timeSec) {
  return hasMangaAnimReady(sprite.value.id)
    ? evaluateMangaClipLite(clipObj, elapsedMs)
    : evaluateFluidClip(clipObj, elapsedMs, timeSec);
}

function evalIdlePose(elapsedMs) {
  return hasMangaAnimReady(sprite.value.id)
    ? IDLE_LITE_POSE
    : evaluateFluidIdle(sprite.value.idlePose || DEFAULT_POSE, elapsedMs);
}

function beginClip(clipObj, now, immediate = false) {
  activeClipObj = clipObj;
  activeClipId.value = clipObj.id;
  frameIndex.value = 0;
  emit("clip", { id: clipObj.id, name: clipObj.name });

  const timeSec = now / 1000;
  if (immediate || !lastRenderedPose) {
    mode = "clip";
    phaseStart = now;
    const pose = evalClipPose(clipObj, 0, timeSec);
    paintPose(pose, timeSec, clipObj.id, 0);
    return;
  }

  blendFromPose = lastRenderedPose;
  blendToPose = evalClipPose(clipObj, 0, timeSec);
  mode = "blend_in";
  phaseStart = now;
  paintPose(blendFromPose, timeSec, clipObj.id, 0);
}

function beginIdleRest(now, shortRest = false) {
  activeClipObj = null;
  activeClipId.value = "idle";
  frameIndex.value = 0;
  // Brisk, alert 1.3–1.9s breathing + blinking rest between clips (450ms when looping a forced preview clip).
  idleRestDuration = shortRest ? 450 : (1300 + Math.round(Math.random() * 600));
  mode = "idle";
  phaseStart = now;
}

function tick(now) {
  if (!playing.value) {
    unregisterAnimator(animatorEntry);
    return;
  }
  const elapsed = Math.max(0, now - phaseStart);
  const timeSec = now / 1000;
  const mangaReady = hasMangaAnimReady(sprite.value.id);

  if (mode === "blend_in") {
    if (elapsed >= BLEND_MS) {
      mode = "clip";
      phaseStart = now;
      const pose = evalClipPose(activeClipObj, 0, timeSec);
      if (!mangaReady && frameIndex.value !== pose.frameIndex) {
        frameIndex.value = pose.frameIndex;
      }
      paintPose(pose, timeSec, activeClipObj.id, 0);
    } else {
      const pose = mangaReady ? blendToPose : blendFluidPoses(blendFromPose, blendToPose, elapsed / BLEND_MS);
      paintPose(pose, timeSec, activeClipObj.id, 0);
    }
  } else if (mode === "clip") {
    const rawTotalMs = activeClipObj.totalMs || 8000;
    const effectiveTotalMs = mangaReady
      ? Math.max(3600, Math.round(rawTotalMs * MANGA_CLIP_PLAYBACK_SCALE))
      : rawTotalMs;
    if (elapsed >= effectiveTotalMs) {
      blendFromPose = evalClipPose(activeClipObj, rawTotalMs, timeSec);
      blendToPose = evalIdlePose(0);
      mode = "blend_out";
      phaseStart = now;
      paintPose(blendFromPose, timeSec, activeClipObj.id, 1);
    } else {
      const progress = elapsed / effectiveTotalMs;
      const mappedMs = progress * rawTotalMs;
      const pose = evalClipPose(activeClipObj, mappedMs, timeSec);
      if (!mangaReady && frameIndex.value !== pose.frameIndex) {
        frameIndex.value = pose.frameIndex;
      }
      paintPose(pose, timeSec, activeClipObj.id, progress);
    }
  } else if (mode === "blend_out") {
    if (elapsed >= BLEND_MS) {
      beginIdleRest(now, !!props.clip);
      paintPose(evalIdlePose(0), timeSec, "idle", 0);
    } else {
      const pose = mangaReady ? IDLE_LITE_POSE : blendFluidPoses(blendFromPose, blendToPose, elapsed / BLEND_MS);
      paintPose(pose, timeSec, "idle", 0);
    }
  } else {
    if (elapsed >= idleRestDuration) {
      beginClip(chooseClip(), now, false);
    } else {
      paintPose(evalIdlePose(elapsed), timeSec, "idle", 0);
    }
  }
}

function stopLoop() {
  unregisterAnimator(animatorEntry);
  playing.value = false;
  activeClipObj = null;
  activeClipId.value = "idle";
  frameIndex.value = 0;
  mode = "idle";
}

function detachObservers() {
  if (observedEl) {
    unobserveVisibility(observedEl);
    observedEl = null;
  }
  if (resizeObserver && observedCanvas) {
    resizeObserver.unobserve(observedCanvas);
    observedCanvas = null;
  }
}

function attachObservers() {
  const el = props.animate ? root.value : null;
  if (el === observedEl) return;
  detachObservers();
  if (!el) {
    onScreen = true;
    return;
  }
  observedEl = el;
  syncCanvasBacking(el);
  observeVisibility(el, (visible) => {
    onScreen = visible;
    sync();
  });
  if (typeof ResizeObserver === "function") {
    if (!resizeObserver) {
      resizeObserver = new ResizeObserver(() => {
        if (root.value && syncCanvasBacking(root.value) && lastRenderedPose) {
          paintPose(lastRenderedPose, lastRenderedMeta.timeSec, lastRenderedMeta.clipId, lastRenderedMeta.clipProgress);
        }
      });
    }
    observedCanvas = el;
    resizeObserver.observe(el);
  }
}

function sync() {
  const play = !!props.animate && onScreen && !pageHidden.value && !reduced();
  if (!props.animate) {
    stopLoop();
    return;
  }
  preloadMangaRole(sprite.value.id, true);
  if (root.value) syncCanvasBacking(root.value);
  if (!play) {
    stopLoop();
    paintPose(evalIdlePose(0), nowMs() / 1000, "idle", 0);
    return;
  }
  if (playing.value) return;
  playing.value = true;
  const start = nowMs();
  animatorEntry.lastPaintMs = start;
  // Immediately start playing at t = 0 with zero lag when mounted or switched!
  beginClip(chooseClip(), start, true);
  registerAnimator(animatorEntry);
}

watch([() => props.animate, root, pageHidden], () => {
  attachObservers();
  sync();
}, { flush: "post" });

watch(() => props.clip, () => {
  if (playing.value) beginClip(chooseClip(), nowMs(), true);
});

watch(() => sprite.value.id, (nextRole) => {
  lastOwnClipId = "";
  lastRenderedPose = null;
  sawShimmerForRole = false;
  revealedFromShimmer.value = false;
  canvasRevealStart = 0;
  preloadMangaRole(nextRole, !!props.animate);
  if (playing.value) beginClip(chooseClip(), nowMs(), true);
  else if (props.animate) paintPose(evaluateFluidIdle(sprite.value.idlePose || DEFAULT_POSE, 0), nowMs() / 1000, "idle", 0);
});

watch(showShimmer, (loading, prevLoading) => {
  if (loading) {
    sawShimmerForRole = true;
  } else if (prevLoading && sawShimmerForRole) {
    if (loadState.value.ready) {
      revealedFromShimmer.value = true;
      canvasRevealStart = playing.value ? nowMs() : 0;
    }
    if (props.animate && !playing.value && lastRenderedPose) {
      paintPose(lastRenderedPose, lastRenderedMeta.timeSec, lastRenderedMeta.clipId, lastRenderedMeta.clipProgress);
    }
  }
});

watch([color, activeTheme], () => {
  if (props.animate && lastRenderedPose) {
    paintPose(lastRenderedPose, lastRenderedMeta.timeSec, lastRenderedMeta.clipId, lastRenderedMeta.clipProgress);
  }
});

watch(mangaAssetVersion, () => {
  if (props.animate && !playing.value && lastRenderedPose) {
    paintPose(lastRenderedPose, lastRenderedMeta.timeSec, lastRenderedMeta.clipId, lastRenderedMeta.clipProgress);
  }
});

onMounted(() => {
  ensureVisibilityListener();
  ensureThemeObserver();
  ensureMangaAssets();
  preloadMangaRole(sprite.value.id, !!props.animate);
  attachObservers();
  sync();
});

onBeforeUnmount(() => {
  stopLoop();
  detachObservers();
  resizeObserver?.disconnect();
  resizeObserver = null;
});
</script>
<template>
  <span
    v-if="!animate && !staticSrc"
    :class="['pixel-avatar', showShimmer ? 'pixel-avatar-shimmer' : 'pixel-avatar-placeholder']"
    :style="placeholderStyle"
    :data-avatar-theme="activeTheme"
    :data-role="sprite.id"
    :data-gender="sprite.gender"
    data-clip="idle"
    data-frame="0"
    :data-color="color"
    :data-loading="showShimmer ? '1' : undefined"
    :data-failed="loadState.failed ? '1' : undefined"
    aria-hidden="true"
  ></span>
  <img
    v-else-if="!animate"
    :class="['pixel-avatar', { 'is-revealed': revealedFromShimmer }]"
    :src="staticSrc"
    :data-role="sprite.id"
    :data-gender="sprite.gender"
    data-clip="idle"
    data-frame="0"
    :data-color="color"
    alt=""
    loading="lazy"
    decoding="async"
    draggable="false"
    aria-hidden="true"
  />
  <canvas
    v-else
    ref="root"
    :class="['pixel-avatar', { animate: playing }]"
    :style="{ '--pixel-hex': color }"
    :data-playing="playing ? '' : undefined"
    :data-role="sprite.id"
    :data-gender="sprite.gender"
    :data-clip="activeClipId"
    :data-frame="frameIndex"
    :data-color="color"
    width="64"
    height="64"
    role="img"
    aria-hidden="true"
  ></canvas>
</template>
<style scoped>
.pixel-avatar {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: inherit;
  object-fit: cover;
}
.pixel-avatar.is-revealed {
  animation: pixelAvatarReveal 180ms ease-out both;
}
.pixel-avatar-shimmer {
  position: relative;
  overflow: hidden;
}
.pixel-avatar-shimmer::after {
  content: "";
  position: absolute;
  inset: 0;
  background: linear-gradient(
    115deg,
    transparent 20%,
    rgba(255, 255, 255, 0.44) 50%,
    transparent 80%
  );
  transform: translateX(-100%);
  animation: pixelAvatarShimmer 1.15s ease-in-out infinite;
}
.pixel-avatar-shimmer[data-avatar-theme="ink-dark"]::after {
  background: linear-gradient(
    115deg,
    transparent 20%,
    rgba(255, 255, 255, 0.14) 50%,
    transparent 80%
  );
}
@keyframes pixelAvatarShimmer {
  0% {
    transform: translateX(-100%);
  }
  100% {
    transform: translateX(100%);
  }
}
@keyframes pixelAvatarReveal {
  from {
    opacity: 0.25;
  }
  to {
    opacity: 1;
  }
}
@media (prefers-reduced-motion: reduce) {
  .pixel-avatar.is-revealed,
  .pixel-avatar-shimmer::after {
    animation: none;
  }
}
</style>
