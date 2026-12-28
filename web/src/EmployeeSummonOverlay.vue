<script setup vapor>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import PixelAvatar from "./PixelAvatar.vue";
import { getPixelSprite } from "./pixel-avatar.js";
import {
  SUMMON_TIMELINE,
  createSummonAudio,
  resolveSummonProfile,
  summonPhaseAt,
} from "./summon-fx.js";
import { createSummonCanvas } from "./summon-canvas.js";

const props = defineProps({
  employee: { type: Object, required: true },
});
const emit = defineEmits(["close", "customize"]);

const STARS = [0, 1, 2, 3, 4];
const canvasRef = ref(null);
const enterBtn = ref(null);
const phase = ref("descent");
const closing = ref(false);
const muted = ref(false);
const selectedClip = ref("");
const playingAction = ref("");
const replaySeq = ref(0);

const profile = computed(() => resolveSummonProfile(props.employee));
const roleClips = computed(() => getPixelSprite(profile.value.roleId).animations);
const isCinematic = computed(() => ["descent", "tease", "gold", "impact"].includes(phase.value));
const showStage = computed(() => phase.value === "silhouette" || phase.value === "reveal");
const reducedMotion = () => typeof window !== "undefined" && typeof window.matchMedia === "function"
  && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const REVEAL_SETTLE_MS = SUMMON_TIMELINE.REVEAL_AT + 2600;
let renderer = null;
let audio = null;
let rafId = 0;
let startTime = 0;
let displayedElapsed = 0;
let canvasSettled = false;
let settledElapsed = 0;
let audioCues = { descent: false, tease: false, gold: false, impact: false, snap: false, stars: false };
const starTimers = [];
let closeTimer = 0;

function clearStarTimers() {
  while (starTimers.length) clearTimeout(starTimers.pop());
}

function scheduleStarTicks() {
  clearStarTimers();
  if (!audio || muted.value || reducedMotion()) return;
  for (let i = 0; i < STARS.length; i++) {
    starTimers.push(setTimeout(() => {
      audio?.playStarTick(i);
    }, 90 + i * SUMMON_TIMELINE.STAR_STEP_MS));
  }
}

function focusEnter() {
  void nextTick(() => {
    enterBtn.value?.focus?.();
  });
}

function tick(now) {
  // Every callback in one RAF batch receives the same frame timestamp. A
  // skip clicked after a slow earlier callback may already have rendered
  // the reveal with a newer performance.now(). Never rewind that reveal
  // (or unmount its live, selected avatar) using the earlier timestamp.
  const elapsed = Math.max(displayedElapsed, now - startTime, 0);
  displayedElapsed = elapsed;
  const nextPhase = summonPhaseAt(elapsed, false);

  if (nextPhase !== phase.value) {
    phase.value = nextPhase;
    if (nextPhase === "tease" && !audioCues.tease) {
      audioCues.tease = true;
      audio?.playTease();
    } else if (nextPhase === "gold" && !audioCues.gold) {
      audioCues.gold = true;
      audio?.playTurnGold();
    } else if (nextPhase === "impact" && !audioCues.impact) {
      audioCues.impact = true;
      audio?.playImpact();
    } else if (nextPhase === "reveal") {
      if (!audioCues.snap) {
        audioCues.snap = true;
        audio?.playRevealSnap();
      }
      if (!audioCues.stars) {
        audioCues.stars = true;
        scheduleStarTicks();
      }
      focusEnter();
    }
  }

  renderer?.render(elapsed);
  if (nextPhase === "reveal" && elapsed >= REVEAL_SETTLE_MS) {
    canvasSettled = true;
    settledElapsed = elapsed;
    rafId = 0;
    return;
  }
  rafId = requestAnimationFrame(tick);
}

function startCinematic() {
  cancelAnimationFrame(rafId);
  rafId = 0;
  canvasSettled = false;
  settledElapsed = 0;
  displayedElapsed = 0;
  clearStarTimers();
  audio?.stop();
  selectedClip.value = "";
  playingAction.value = "";
  audioCues = { descent: false, tease: false, gold: false, impact: false, snap: false, stars: false };

  const reduced = reducedMotion();
  renderer?.reset();

  if (reduced) {
    phase.value = "reveal";
    canvasSettled = true;
    settledElapsed = SUMMON_TIMELINE.REVEAL_AT + 400;
    displayedElapsed = settledElapsed;
    renderer?.render(settledElapsed);
    focusEnter();
    return;
  }

  phase.value = "descent";
  startTime = performance.now();
  audioCues.descent = true;
  audio?.playDescent();
  rafId = requestAnimationFrame(tick);
}

function skipToReveal() {
  if (closing.value || phase.value === "reveal") return;
  const reduced = reducedMotion();
  audio?.stop();
  clearStarTimers();
  phase.value = "reveal";
  audioCues = { descent: true, tease: true, gold: true, impact: true, snap: true, stars: true };
  if (!reduced) {
    canvasSettled = false;
    displayedElapsed = Math.max(displayedElapsed, SUMMON_TIMELINE.REVEAL_AT + 120);
    startTime = performance.now() - displayedElapsed;
    renderer?.triggerBurst();
    audio?.playImpact();
    scheduleStarTicks();
    if (!rafId) rafId = requestAnimationFrame(tick);
  } else {
    canvasSettled = true;
    settledElapsed = SUMMON_TIMELINE.REVEAL_AT + 400;
    displayedElapsed = settledElapsed;
    renderer?.render(settledElapsed);
  }
  focusEnter();
}

function replay() {
  if (closing.value) return;
  replaySeq.value++;
  startCinematic();
}

function toggleMute() {
  muted.value = !muted.value;
  audio?.setMuted(muted.value);
}

function toggleClip(id) {
  selectedClip.value = selectedClip.value === id ? "" : id;
  audio?.playClipTap();
}

function finish(eventName) {
  if (closing.value) return;
  closing.value = true;
  clearStarTimers();
  audio?.stop();
  closeTimer = setTimeout(() => {
    emit(eventName);
  }, reducedMotion() ? 20 : 210);
}

function onStageBackdropClick() {
  if (isCinematic.value) skipToReveal();
}

function onKeydown(event) {
  if (closing.value) return;
  if (event.key === "Escape") {
    event.preventDefault();
    if (phase.value !== "reveal") skipToReveal();
    else finish("close");
    return;
  }
  if (event.key === " " && isCinematic.value) {
    event.preventDefault();
    skipToReveal();
  }
}

function onResize() {
  renderer?.resize();
  if (reducedMotion()) renderer?.render(SUMMON_TIMELINE.REVEAL_AT + 400);
  else if (canvasSettled) renderer?.render(settledElapsed);
}

function onVisibilityChange() {
  if (document.hidden) {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  } else if (!canvasSettled && !reducedMotion() && !rafId && renderer) {
    rafId = requestAnimationFrame(tick);
  }
}

watch(() => props.employee?.id, () => {
  if (renderer) startCinematic();
});

onMounted(() => {
  audio = createSummonAudio();
  audio.setMuted(muted.value);
  if (canvasRef.value) {
    renderer = createSummonCanvas(canvasRef.value, {
      accentHex: profile.value.accentHex,
      reducedMotion: reducedMotion(),
    });
  }
  window.addEventListener("resize", onResize);
  window.addEventListener("keydown", onKeydown);
  document.addEventListener("visibilitychange", onVisibilityChange);
  startCinematic();
});

onBeforeUnmount(() => {
  cancelAnimationFrame(rafId);
  rafId = 0;
  clearStarTimers();
  clearTimeout(closeTimer);
  window.removeEventListener("resize", onResize);
  window.removeEventListener("keydown", onKeydown);
  document.removeEventListener("visibilitychange", onVisibilityChange);
  renderer?.dispose();
  audio?.dispose();
});
</script>

<template>
  <div
    class="summon-overlay"
    :class="[`phase-${phase}`, { closing }]"
    :style="{ '--summon-accent': profile.accentHex }"
    role="dialog"
    aria-modal="true"
    :aria-label="`召唤热心市民：${profile.name}`"
    @click="onStageBackdropClick"
  >
    <canvas ref="canvasRef" class="summon-canvas" aria-hidden="true"></canvas>

    <!-- Subtle widescreen letterbox bars during the opening cutscene -->
    <div :class="['letterbox top', { open: !isCinematic }]" aria-hidden="true"></div>
    <div :class="['letterbox bottom', { open: !isCinematic }]" aria-hidden="true"></div>

    <!-- Brief violet tease rim glow & golden ignition flash -->
    <div v-if="phase === 'tease'" class="tease-rim" aria-hidden="true"></div>
    <div v-if="phase === 'gold'" class="gold-ignition-flash" aria-hidden="true"></div>

    <!-- Full-screen blinding golden-white flash on impact -->
    <div v-if="phase === 'impact' || phase === 'silhouette'" class="summon-flash" aria-hidden="true"></div>

    <!-- Top HUD -->
    <header class="summon-hud" @click.stop>
      <div class="summon-brand">
        <span class="brand-star" aria-hidden="true">✦</span>
        <span>VEGA · 织女星祈愿</span>
      </div>
      <div class="summon-hud-actions">
        <button
          type="button"
          class="hud-btn"
          :aria-pressed="muted"
          :title="muted ? '开启召唤音效' : '静音'"
          @click="toggleMute"
        >
          <svg class="hud-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path v-if="!muted" d="M11 5 6 9H3v6h3l5 4V5ZM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13" />
            <path v-else d="M11 5 6 9H3v6h3l5 4V5ZM22 9l-6 6M16 9l6 6" />
          </svg>
          <span>{{ muted ? "已静音" : "音效" }}</span>
        </button>
        <button
          v-if="phase !== 'reveal'"
          type="button"
          class="hud-btn skip-btn"
          @click="skipToReveal"
        >
          <span>跳过</span>
          <svg class="hud-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M5 5l9 7-9 7V5ZM19 5v14" />
          </svg>
        </button>
        <button
          v-else
          type="button"
          class="hud-btn"
          aria-label="关闭召唤展示"
          @click="finish('close')"
        >
          <svg class="hud-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
      </div>
    </header>

    <!-- Cinematic captions during meteor flight -->
    <div v-if="phase === 'descent' || phase === 'tease' || phase === 'gold'" class="cinematic-caption" aria-live="polite">
      <p v-if="phase === 'descent'" class="caption-main">星芒划破云海，正在回应你的召唤…</p>
      <p v-else-if="phase === 'tease'" class="caption-main violet">✦ 紫芒震荡 · 命星异变 ✦</p>
      <p v-else class="caption-main gold">✦ 星辉转金 · 五星热心市民降临 ✦</p>
      <span class="caption-hint">点击任意处或按 Esc 跳过</span>
    </div>

    <!-- Hero Reveal Stage -->
    <main v-if="showStage" :key="replaySeq" class="reveal-stage" @click.stop>
      <!-- Left: Celestial Astrolabe + Animated 64x64 Pixel Citizen -->
      <section class="hero-visual" aria-label="热心市民形象">
        <div class="astrolabe-wrap" aria-hidden="true">
          <svg class="astrolabe-ring outer" viewBox="0 0 320 320">
            <circle cx="160" cy="160" r="146" fill="none" stroke="rgba(255, 226, 138, 0.34)" stroke-width="1" stroke-dasharray="4 6" />
            <circle cx="160" cy="160" r="128" fill="none" stroke="rgba(255, 226, 138, 0.55)" stroke-width="1.2" />
            <path d="M160 4 L165 20 L160 28 L155 20 Z M160 316 L165 300 L160 292 L155 300 Z M4 160 L20 155 L28 160 L20 165 Z M316 160 L300 155 L292 160 L300 165 Z" fill="#ffe79e" opacity="0.88" />
          </svg>
          <svg class="astrolabe-ring inner" viewBox="0 0 320 320">
            <polygon points="160,36 268,222 52,222" fill="none" stroke="rgba(255, 232, 160, 0.25)" stroke-width="1" />
            <polygon points="160,284 268,98 52,98" fill="none" stroke="rgba(255, 232, 160, 0.25)" stroke-width="1" />
            <circle cx="160" cy="160" r="98" fill="none" stroke="rgba(255, 245, 205, 0.36)" stroke-width="1" stroke-dasharray="2 8" />
          </svg>
          <div class="hero-aura"></div>
          <div v-if="phase === 'reveal'" class="reveal-shockring"></div>
        </div>

        <div class="avatar-pedestal" :class="{ silhouette: phase === 'silhouette', revealed: phase === 'reveal' }">
          <div class="avatar-frame">
            <PixelAvatar
              :role="profile.roleId"
              :hex="profile.accentHex"
              :animate="phase === 'reveal'"
              :clip="selectedClip"
              @clip="playingAction = $event.name"
            />
          </div>
          <span class="corner-star tl" aria-hidden="true">✦</span>
          <span class="corner-star br" aria-hidden="true">✦</span>
        </div>

        <div v-if="phase === 'reveal'" class="live-action-pill">
          <span class="live-dot" aria-hidden="true"></span>
          <span>招牌动作 · {{ playingAction || profile.actions[0] }}</span>
        </div>
      </section>

      <!-- Right: Genshin-style 5-Star Nameplate & Actions -->
      <section class="hero-info" :class="{ revealed: phase === 'reveal' }">
        <div class="info-eyebrow">
          <span class="new-badge">NEW</span>
          <span v-if="profile.constellation || profile.seriesName" class="constellation-tag">✦ {{ profile.constellation || profile.seriesName }}</span>
          <span class="role-chip">
            <span class="role-swatch" aria-hidden="true"></span>
            {{ profile.roleName }} · {{ profile.genderLabel }} · {{ profile.colorName }}
          </span>
        </div>

        <p class="hero-epithet">「{{ profile.epithet }}」</p>
        <h1 class="hero-name">{{ profile.name }}</h1>

        <div class="genshin-divider" aria-hidden="true">
          <span class="line"></span>
          <span class="diamond">✦</span>
          <span class="line"></span>
        </div>

        <div class="star-row" aria-label="五星伙伴">
          <svg
            v-for="idx in STARS"
            :key="idx"
            class="wish-star"
            :style="{ '--star-delay': `${idx * SUMMON_TIMELINE.STAR_STEP_MS}ms` }"
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <path d="M12 2.2l2.9 6.2 6.8.8-5.1 4.6 1.4 6.7L12 17.1 6 20.5l1.4-6.7-5.1-4.6 6.8-.8Z" />
          </svg>
        </div>

        <p class="hero-quote">
          <span v-if="profile.instructionPreview" class="quote-label">工作方向</span>
          {{ profile.instructionPreview || profile.quote }}
        </p>

        <div class="clip-strip" role="group" aria-label="点击预览热心市民的招牌动作">
          <span class="clip-strip-label">点击试看动作</span>
          <div class="clip-strip-list">
            <button
              v-for="clip in roleClips"
              :key="clip.id"
              type="button"
              :class="['wish-clip-pill', { active: selectedClip === clip.id }]"
              :aria-pressed="selectedClip === clip.id"
              @click="toggleClip(clip.id)"
            >
              {{ clip.name }}
            </button>
          </div>
        </div>

        <div class="reveal-actions">
          <button
            ref="enterBtn"
            type="button"
            class="wish-primary-btn"
            @click="finish('close')"
          >
            <span aria-hidden="true">✦</span>
            <span>开启协作</span>
          </button>
          <button
            type="button"
            class="wish-secondary-btn"
            @click="finish('customize')"
          >
            调整形象
          </button>
          <button
            type="button"
            class="wish-ghost-btn"
            @click="replay"
          >
            再看一遍
          </button>
        </div>
      </section>
    </main>
  </div>
</template>

<style scoped>
.summon-overlay {
  position: fixed;
  inset: 0;
  z-index: 120;
  display: grid;
  place-items: center;
  overflow: hidden;
  background: #050a18;
  color: #f8f5eb;
  user-select: none;
  animation: overlay-in .22s ease-out both;
}
.summon-overlay.closing {
  opacity: 0;
  transition: opacity .21s ease-in;
  pointer-events: none;
}

.summon-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
}

/* Cinematic letterbox bars during opening */
.letterbox {
  position: absolute;
  left: 0;
  right: 0;
  z-index: 5;
  height: 28px;
  background: linear-gradient(180deg, rgba(2, 5, 14, 0.92), rgba(2, 5, 14, 0.72));
  pointer-events: none;
  transition: transform .55s cubic-bezier(.16, 1, .3, 1), opacity .45s ease;
}
.letterbox.top { top: 0; }
.letterbox.bottom { bottom: 0; background: linear-gradient(0deg, rgba(2, 5, 14, 0.92), rgba(2, 5, 14, 0.72)); }
.letterbox.top.open { transform: translateY(-100%); opacity: 0; }
.letterbox.bottom.open { transform: translateY(100%); opacity: 0; }

/* Electric violet tease vignette & golden ignition screen bloom */
.tease-rim {
  position: absolute;
  inset: 0;
  z-index: 3;
  pointer-events: none;
  background: radial-gradient(circle at 68% 24%, rgba(212, 122, 255, 0.34) 0%, rgba(132, 58, 255, 0.14) 38%, rgba(40, 12, 92, 0.32) 100%);
  animation: tease-pulse .24s ease-out both;
}
.gold-ignition-flash {
  position: absolute;
  inset: 0;
  z-index: 4;
  pointer-events: none;
  background: radial-gradient(circle at 70% 26%, rgba(255, 252, 224, 0.92) 0%, rgba(255, 210, 82, 0.48) 32%, rgba(255, 142, 26, 0) 72%);
  animation: gold-ignition .56s cubic-bezier(.16, 1, .3, 1) forwards;
}

/* Blinding white-gold impact flash */
.summon-flash {
  position: absolute;
  inset: 0;
  z-index: 6;
  pointer-events: none;
  background: radial-gradient(circle at 50% 48%, #ffffff 0%, #fff7d4 28%, rgba(255, 206, 86, 0.76) 58%, rgba(255, 168, 42, 0) 100%);
  animation: impact-flash .68s cubic-bezier(.16, 1, .3, 1) forwards;
}

/* Top HUD */
.summon-hud {
  position: absolute;
  top: max(16px, env(safe-area-inset-top));
  left: max(20px, env(safe-area-inset-left));
  right: max(20px, env(safe-area-inset-right));
  z-index: 10;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  pointer-events: none;
}
.summon-brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: rgba(255, 244, 212, 0.76);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.14em;
  text-shadow: 0 1px 10px rgba(0, 0, 0, 0.45);
}
.brand-star {
  color: #ffd76a;
  font-size: 14px;
}
.summon-hud-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  pointer-events: auto;
}
.hud-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 34px;
  padding: 0 14px;
  border: 1px solid rgba(255, 238, 194, 0.28);
  border-radius: 999px;
  background: rgba(11, 18, 36, 0.78);
  color: #f9f3e3;
  font-size: 12px;
  font-weight: 500;
  transition: background .16s ease, border-color .16s ease, transform .14s ease;
}
.hud-btn:hover:not(:disabled) {
  background: rgba(255, 224, 140, 0.2);
  border-color: rgba(255, 224, 140, 0.65);
  color: #fff;
}
.hud-btn.skip-btn {
  padding: 0 16px;
  border-color: rgba(255, 226, 138, 0.5);
  background: rgba(20, 28, 52, 0.62);
}
.hud-icon {
  width: 15px;
  height: 15px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.9;
  stroke-linecap: round;
  stroke-linejoin: round;
}

/* Meteor flight bottom caption */
.cinematic-caption {
  position: absolute;
  bottom: max(36px, env(safe-area-inset-bottom));
  left: 50%;
  z-index: 6;
  transform: translateX(-50%);
  display: grid;
  justify-items: center;
  gap: 6px;
  width: min(92vw, 560px);
  text-align: center;
  pointer-events: none;
}
.caption-main {
  font-size: 15px;
  font-weight: 500;
  letter-spacing: 0.08em;
  color: rgba(226, 240, 255, 0.92);
  text-shadow: 0 2px 16px rgba(34, 118, 255, 0.65);
  animation: caption-rise .45s ease-out both;
}
.caption-main.violet {
  font-size: 16px;
  font-weight: 600;
  color: #f0c8ff;
  text-shadow: 0 0 18px rgba(198, 108, 255, 0.92), 0 0 32px rgba(132, 56, 255, 0.7);
  animation: gold-caption-pop .22s ease-out both;
}
.caption-main.gold {
  font-size: 18px;
  font-weight: 700;
  color: #fff0b4;
  text-shadow: 0 0 20px rgba(255, 204, 68, 0.96), 0 0 42px rgba(255, 144, 24, 0.75);
  animation: gold-caption-pop .42s cubic-bezier(.16, 1, .3, 1) both;
}
.caption-hint {
  font-size: 11px;
  letter-spacing: 0.06em;
  color: rgba(255, 255, 255, 0.48);
}

/* Reveal main layout */
.reveal-stage {
  position: relative;
  z-index: 8;
  display: grid;
  grid-template-columns: minmax(260px, 340px) minmax(0, 1fr);
  align-items: center;
  gap: 28px 44px;
  width: min(920px, calc(100vw - 40px));
  max-height: calc(100dvh - 104px);
  padding: 20px 12px;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-width: none;
}
.reveal-stage::-webkit-scrollbar {
  display: none;
}

/* Hero visual column */
.hero-visual {
  position: relative;
  display: grid;
  justify-items: center;
  align-items: center;
  gap: 10px;
  padding: 8px 0;
}
.astrolabe-wrap {
  position: relative;
  display: grid;
  place-items: center;
  width: 310px;
  height: 310px;
  grid-area: 1 / 1;
  pointer-events: none;
}
.astrolabe-ring {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}
.astrolabe-ring.outer {
  animation: slow-spin 36s linear infinite;
}
.astrolabe-ring.inner {
  animation: slow-spin-rev 26s linear infinite;
}
.hero-aura {
  position: absolute;
  width: 240px;
  height: 240px;
  border-radius: 50%;
  background: radial-gradient(circle, color-mix(in srgb, var(--summon-accent) 48%, #ffd76a) 0%, color-mix(in srgb, var(--summon-accent) 18%, transparent) 58%, transparent 76%);
  filter: blur(18px);
  opacity: 0.85;
  animation: aura-breathe 3.6s ease-in-out infinite;
}
.reveal-shockring {
  position: absolute;
  width: 196px;
  height: 196px;
  border-radius: 50%;
  border: 2px solid #ffebb0;
  box-shadow: 0 0 24px rgba(255, 214, 102, 0.9), inset 0 0 18px rgba(255, 214, 102, 0.5);
  animation: shockring-expand .75s cubic-bezier(.16, 1, .3, 1) forwards;
}

.avatar-pedestal {
  position: relative;
  grid-area: 1 / 1;
  width: 196px;
  height: 196px;
  padding: 8px;
  border-radius: 34px;
  background: linear-gradient(145deg, rgba(255, 240, 190, 0.85), rgba(255, 192, 72, 0.32) 48%, color-mix(in srgb, var(--summon-accent) 65%, #fff) 100%);
  box-shadow:
    0 18px 50px rgba(0, 0, 0, 0.55),
    0 0 42px rgba(255, 206, 92, 0.45),
    0 0 70px color-mix(in srgb, var(--summon-accent) 34%, transparent);
  transition: filter .36s cubic-bezier(.16, 1, .3, 1), transform .42s cubic-bezier(.16, 1, .3, 1);
}
.avatar-pedestal.silhouette {
  transform: scale(1.22);
  filter: brightness(0) contrast(1.4) drop-shadow(0 0 28px var(--summon-accent));
  animation: silhouette-slam .34s cubic-bezier(.16, 1, .3, 1) both;
}
.avatar-pedestal.revealed {
  transform: scale(1);
  filter: none;
  animation: pedestal-settle .55s cubic-bezier(.16, 1, .3, 1) both;
}
.avatar-frame {
  width: 100%;
  height: 100%;
  border-radius: 26px;
  overflow: hidden;
  background: #0d152c;
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.35);
}
.corner-star {
  position: absolute;
  color: #fff2be;
  font-size: 20px;
  line-height: 1;
  text-shadow: 0 0 14px rgba(255, 210, 92, 0.95);
  pointer-events: none;
  animation: star-twinkle 2.4s ease-in-out infinite;
}
.corner-star.tl { top: -10px; left: -10px; }
.corner-star.br { bottom: -10px; right: -10px; animation-delay: 1.2s; }

.live-action-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 14px;
  border: 1px solid rgba(255, 232, 170, 0.32);
  border-radius: 999px;
  background: rgba(12, 20, 42, 0.84);
  color: rgba(255, 244, 214, 0.9);
  font-size: 12px;
  font-weight: 500;
  animation: fade-rise .45s .22s ease-out both;
}
.live-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--summon-accent);
  box-shadow: 0 0 10px var(--summon-accent);
}

/* Hero info column */
.hero-info {
  display: grid;
  min-width: 0;
  gap: 12px;
  opacity: 0;
  transform: translateX(22px);
  transition: opacity .42s ease-out, transform .46s cubic-bezier(.16, 1, .3, 1);
}
.hero-info.revealed {
  opacity: 1;
  transform: none;
}

.info-eyebrow {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.new-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  border-radius: 4px;
  background: linear-gradient(135deg, #fff1b8 0%, #ffb938 100%);
  color: #3b2200;
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.1em;
  box-shadow: 0 0 16px rgba(255, 198, 66, 0.65);
}
.constellation-tag {
  color: #ffe29a;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.08em;
}
.role-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 10px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.08);
  color: rgba(244, 247, 255, 0.9);
  font-size: 12px;
  font-weight: 500;
}
.role-swatch {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--summon-accent);
  box-shadow: 0 0 8px var(--summon-accent);
}

.hero-epithet {
  color: #ffd875;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: 0.14em;
  text-shadow: 0 2px 14px rgba(255, 185, 48, 0.42);
}
.hero-name {
  margin: -4px 0 0;
  font-size: clamp(30px, 4.4vw, 46px);
  font-weight: 700;
  line-height: 1.15;
  letter-spacing: 0.02em;
  color: #ffffff;
  text-shadow: 0 4px 24px rgba(0, 0, 0, 0.55), 0 0 28px rgba(255, 215, 118, 0.34);
  overflow-wrap: anywhere;
}

.genshin-divider {
  display: flex;
  align-items: center;
  gap: 10px;
  max-width: 360px;
}
.genshin-divider .line {
  flex: 1;
  height: 1px;
  background: linear-gradient(90deg, rgba(255, 224, 134, 0.85), rgba(255, 224, 134, 0.12));
}
.genshin-divider .line:first-child {
  background: linear-gradient(90deg, rgba(255, 224, 134, 0.12), rgba(255, 224, 134, 0.85));
}
.genshin-divider .diamond {
  color: #ffe394;
  font-size: 12px;
  text-shadow: 0 0 10px rgba(255, 212, 92, 0.9);
}

/* 5-Star Rating Cascade */
.star-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
}
.wish-star {
  width: 24px;
  height: 24px;
  fill: #ffd866;
  filter: drop-shadow(0 0 8px rgba(255, 198, 56, 0.88));
  opacity: 0;
  transform: scale(2.1) rotate(-22deg);
  animation: star-slam .38s cubic-bezier(.18, .92, .32, 1.12) var(--star-delay, 0ms) forwards;
}

.hero-quote {
  margin: 4px 0 0;
  padding: 12px 15px;
  border-left: 3px solid #ffd56b;
  border-radius: 4px 12px 12px 4px;
  background: rgba(14, 24, 48, 0.78);
  color: rgba(245, 241, 228, 0.92);
  font-size: 13px;
  line-height: 1.65;
  overflow-wrap: anywhere;
}
.quote-label {
  display: inline-block;
  margin-right: 8px;
  padding: 1px 6px;
  border-radius: 4px;
  background: rgba(255, 213, 107, 0.18);
  color: #ffe18f;
  font-size: 11px;
  font-weight: 600;
}

/* Interactive signature actions strip */
.clip-strip {
  display: grid;
  gap: 7px;
  margin-top: 2px;
}
.clip-strip-label {
  color: rgba(255, 241, 206, 0.62);
  font-size: 11px;
  letter-spacing: 0.06em;
}
.clip-strip-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.wish-clip-pill {
  min-height: 28px;
  padding: 0 11px;
  border: 1px solid rgba(255, 232, 174, 0.24);
  border-radius: 999px;
  background: rgba(15, 25, 50, 0.54);
  color: rgba(244, 240, 226, 0.86);
  font-size: 12px;
  font-weight: 500;
  transition: background .15s, border-color .15s, color .15s, transform .14s;
}
.wish-clip-pill:hover:not(:disabled) {
  border-color: rgba(255, 218, 120, 0.72);
  background: rgba(255, 215, 112, 0.16);
  color: #fff;
  transform: translateY(-1px);
}
.wish-clip-pill.active {
  border-color: #ffd76a;
  background: linear-gradient(135deg, rgba(255, 218, 118, 0.34), color-mix(in srgb, var(--summon-accent) 34%, transparent));
  color: #fff8de;
  box-shadow: 0 0 14px rgba(255, 204, 82, 0.35);
}

/* Bottom CTAs */
.reveal-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 8px;
}
.wish-primary-btn {
  position: relative;
  overflow: hidden;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 42px;
  padding: 0 26px;
  border: 1px solid #fff2be;
  border-radius: 999px;
  background: linear-gradient(135deg, #fff0b4 0%, #f7be42 52%, #e8941c 100%);
  color: #2e1800;
  font-size: 14px;
  font-weight: 700;
  letter-spacing: 0.04em;
  box-shadow: 0 8px 28px rgba(247, 178, 42, 0.42), inset 0 1px 0 rgba(255, 255, 255, 0.75);
  transition: transform .15s ease, box-shadow .16s ease, filter .15s ease;
}
.wish-primary-btn::after {
  content: "";
  position: absolute;
  inset: 0;
  background: linear-gradient(110deg, transparent 22%, rgba(255, 255, 255, 0.55) 48%, transparent 74%);
  transform: translateX(-130%);
  animation: btn-sheen 3.2s ease-in-out 0.8s infinite;
  pointer-events: none;
}
.wish-primary-btn:hover:not(:disabled) {
  background: linear-gradient(135deg, #fff5cb 0%, #ffc954 52%, #f19e22 100%);
  transform: translateY(-1px);
  box-shadow: 0 12px 34px rgba(255, 192, 62, 0.58), inset 0 1px 0 rgba(255, 255, 255, 0.9);
}
.wish-primary-btn:active:not(:disabled) {
  transform: translateY(0);
}
.wish-primary-btn:focus-visible,
.wish-secondary-btn:focus-visible,
.wish-ghost-btn:focus-visible,
.wish-clip-pill:focus-visible,
.hud-btn:focus-visible {
  outline: 2px solid #fff0b4;
  outline-offset: 2px;
}
.wish-secondary-btn,
.wish-ghost-btn {
  min-height: 40px;
  padding: 0 18px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 500;
  transition: background .15s, border-color .15s, color .15s;
}
.wish-secondary-btn {
  border: 1px solid rgba(255, 232, 174, 0.42);
  background: rgba(16, 26, 52, 0.8);
  color: #fbf4df;
}
.wish-secondary-btn:hover:not(:disabled) {
  border-color: rgba(255, 224, 138, 0.85);
  background: rgba(255, 224, 138, 0.16);
  color: #fff;
}
.wish-ghost-btn {
  border: 1px solid transparent;
  background: transparent;
  color: rgba(255, 241, 206, 0.72);
}
.wish-ghost-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.08);
  color: #fff;
}

/* Keyframes */
@keyframes overlay-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
@keyframes tease-pulse {
  0% { opacity: 0; }
  55% { opacity: 1; }
  100% { opacity: 0.72; }
}
@keyframes gold-ignition {
  0% { opacity: 0; transform: scale(0.8); }
  18% { opacity: 1; transform: scale(1.02); }
  100% { opacity: 0; transform: scale(1.16); }
}
@keyframes btn-sheen {
  0%, 72%, 100% { transform: translateX(-130%); }
  45% { transform: translateX(130%); }
}
@keyframes impact-flash {
  0% { opacity: 0; transform: scale(0.75); }
  22% { opacity: 1; transform: scale(1.04); }
  100% { opacity: 0; transform: scale(1.18); }
}
@keyframes caption-rise {
  from { opacity: 0; transform: translateY(8px); }
  to { opacity: 1; transform: translateY(0); }
}
@keyframes gold-caption-pop {
  0% { opacity: 0; transform: scale(0.86); }
  60% { opacity: 1; transform: scale(1.06); }
  100% { opacity: 1; transform: scale(1); }
}
@keyframes silhouette-slam {
  from { opacity: 0; transform: scale(1.48); }
  to { opacity: 1; transform: scale(1.22); }
}
@keyframes pedestal-settle {
  0% { transform: scale(1.12); }
  55% { transform: scale(0.97); }
  100% { transform: scale(1); }
}
@keyframes shockring-expand {
  0% { opacity: 0.95; transform: scale(0.82); }
  100% { opacity: 0; transform: scale(1.95); }
}
@keyframes star-slam {
  0% { opacity: 0; transform: scale(2.3) rotate(-26deg); }
  65% { opacity: 1; transform: scale(0.92) rotate(4deg); }
  100% { opacity: 1; transform: scale(1) rotate(0deg); }
}
@keyframes slow-spin {
  to { transform: rotate(360deg); }
}
@keyframes slow-spin-rev {
  to { transform: rotate(-360deg); }
}
@keyframes aura-breathe {
  0%, 100% { opacity: 0.75; transform: scale(0.96); }
  50% { opacity: 1; transform: scale(1.06); }
}
@keyframes star-twinkle {
  0%, 100% { opacity: 0.72; transform: scale(0.9); }
  50% { opacity: 1; transform: scale(1.16); }
}
@keyframes fade-rise {
  from { opacity: 0; transform: translateY(8px); }
  to { opacity: 1; transform: translateY(0); }
}

@media (max-width: 767px) {
  .summon-hud {
    top: max(12px, env(safe-area-inset-top));
    left: max(12px, env(safe-area-inset-left));
    right: max(12px, env(safe-area-inset-right));
  }
  .reveal-stage {
    grid-template-columns: minmax(0, 1fr);
    justify-items: center;
    gap: 14px;
    width: 100%;
    max-width: 100vw;
    max-height: 100dvh;
    padding: 58px 16px 24px;
    text-align: center;
  }
  .astrolabe-wrap {
    width: 210px;
    height: 210px;
  }
  .avatar-pedestal {
    width: 140px;
    height: 140px;
    border-radius: 26px;
  }
  .avatar-frame {
    border-radius: 20px;
  }
  .hero-info {
    width: 100%;
    min-width: 0;
    justify-items: center;
    transform: translateY(16px);
  }
  .info-eyebrow,
  .star-row,
  .clip-strip-list,
  .reveal-actions {
    justify-content: center;
  }
  .genshin-divider {
    width: 220px;
  }
  .hero-quote {
    width: 100%;
    text-align: left;
  }
  .summon-brand span:last-child {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .summon-overlay,
  .astrolabe-ring,
  .hero-aura,
  .corner-star,
  .wish-star,
  .avatar-pedestal,
  .hero-info,
  .live-action-pill {
    animation: none !important;
    transition: none !important;
  }
  .wish-star {
    opacity: 1;
    transform: none;
  }
  .hero-info.revealed {
    opacity: 1;
    transform: none;
  }
}
</style>
