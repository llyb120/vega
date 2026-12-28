import {
  PIXEL_AVATAR_COLORS,
  PIXEL_AVATAR_ROLES,
  resolvePixelAvatar,
} from "../../shared/employee-avatars";
import { RECOVERED_AVATAR_SERIES } from "../../shared/employee-avatar-series-data";

/**
 * Genshin-inspired 5-star wish timeline (milliseconds).
 * Act 1  (0..1280):    3D cloud sea rush + blue-cyan meteor shower formation.
 * Act 1b (1280..1520): Brief electric violet 4-star tease flicker building suspense.
 * Act 2  (1520..2680): Iconic "TURNING GOLD!" ignition, golden cloud sea & meteor camera-dive.
 * Act 3  (2680..3120): Blinding 4-point Primogem starburst & prismatic shockwave flash.
 * Act 4a (3120..3560): Dramatic silhouette slam with diagonal light slashes & star crest.
 * Act 4b (3560+):      Full luminous pixel-citizen reveal & 5-star cascade.
 */
export const SUMMON_TIMELINE = Object.freeze({
  TEASE_START: 1280,
  GOLD_START: 1520,
  IMPACT_AT: 2680,
  SILHOUETTE_AT: 3120,
  REVEAL_AT: 3560,
  STAR_STEP_MS: 95,
});

export const ROLE_SUMMON_META = Object.freeze({
  coder: {
    epithet: "星码织梦",
    constellation: "织码座",
    quote: "代码与逻辑已上线，随时可以开始攻克难题。",
  },
  doctor: {
    epithet: "仁心妙手",
    constellation: "悬壶座",
    quote: "脉象清晰、思路稳健，疑难杂症交给我来诊断。",
  },
  chef: {
    epithet: "烈焰食神",
    constellation: "赤焰座",
    quote: "火候已到、灵感满锅，马上为你端出好结果！",
  },
  artist: {
    epithet: "虹彩绘星",
    constellation: "彩翼座",
    quote: "星尘作墨、想象成画，一起勾勒最出彩的方案。",
  },
  scientist: {
    epithet: "真理探微",
    constellation: "格物座",
    quote: "假设成立、仪器就位，让我们用验证推进每一步。",
  },
  astronaut: {
    epithet: "逐星行者",
    constellation: "天航座",
    quote: "轨道校准完毕，跨越未知的探索任务现在启航。",
  },
  barista: {
    epithet: "醇香唤醒",
    constellation: "醇香座",
    quote: "特调灵感已萃取完毕，保持清醒与高效节奏。",
  },
  detective: {
    epithet: "破雾寻真",
    constellation: "明察座",
    quote: "蛛丝马迹尽收眼底，真相与根因绝不会溜走。",
  },
  musician: {
    epithet: "天籁律动",
    constellation: "天籁座",
    quote: "节拍已合上星辉，让复杂任务奏出流畅乐章。",
  },
  firefighter: {
    epithet: "逆火先锋",
    constellation: "烈勋座",
    quote: "再棘手的紧急状况也能稳住阵脚，立刻冲锋！",
  },
  teacher: {
    epithet: "明灯引路",
    constellation: "启明座",
    quote: "要点清晰拆解，一步一步带你把目标稳稳落地。",
  },
  gardener: {
    epithet: "繁花守望",
    constellation: "青岚座",
    quote: "悉心耕耘每个细节，静待好成果破土盛放。",
  },
  photographer: {
    epithet: "光影定格",
    constellation: "浮光座",
    quote: "焦点锁定关键瞬间，绝不错过任何重要细节。",
  },
  courier: {
    epithet: "疾风必达",
    constellation: "疾风座",
    quote: "风驰电掣、使命必达，你的托付马上送达终点！",
  },
  wizard: {
    epithet: "星辉秘术",
    constellation: "秘星座",
    quote: "织女星阵响应召唤，化繁为简的魔法已经就绪。",
  },
  athlete: {
    epithet: "燃焰破风",
    constellation: "燃锋座",
    quote: "状态拉满、全力冲刺，今天也要刷新最佳纪录！",
  },
  pilot: {
    epithet: "云霄领航",
    constellation: "凌霄座",
    quote: "航线清晰、仪表全绿，准备带你平稳穿越云海。",
  },
  mechanic: {
    epithet: "巧械匠心",
    constellation: "天工座",
    quote: "工具齐备、齿轮咬合，卡壳的环节交给我修好。",
  },
  baker: {
    epithet: "蜜语烘光",
    constellation: "蜜糖座",
    quote: "温暖出炉、香气四溢，细致打磨每一份交付。",
  },
  ninja: {
    epithet: "疾影无踪",
    constellation: "暗月座",
    quote: "悄然潜行、利落收工，眨眼间把杂事一扫而空。",
  },
  // The delivered Atlas has the original epithets and quotes, but no separate
  // constellation names for these series. Display their actual series instead.
  ...Object.fromEntries(RECOVERED_AVATAR_SERIES.flatMap(series =>
    series.roles.map(role => [role.id, { epithet: role.epithet, quote: role.quote, seriesName: series.name }])
  )),
});

/** Determine the current animation phase from elapsed ms. */
export function summonPhaseAt(elapsedMs, reducedMotion = false) {
  if (reducedMotion) return "reveal";
  const t = Math.max(0, Number(elapsedMs) || 0);
  if (t < SUMMON_TIMELINE.TEASE_START) return "descent";
  if (t < SUMMON_TIMELINE.GOLD_START) return "tease";
  if (t < SUMMON_TIMELINE.IMPACT_AT) return "gold";
  if (t < SUMMON_TIMELINE.SILHOUETTE_AT) return "impact";
  if (t < SUMMON_TIMELINE.REVEAL_AT) return "silhouette";
  return "reveal";
}

/** Resolve all display & visual metadata for a newly summoned citizen. */
export function resolveSummonProfile(employee) {
  const id = employee?.id || "";
  const name = (employee?.name || "热心市民").trim() || "热心市民";
  const avatar = employee?.avatar || "";
  const pixel = resolvePixelAvatar(avatar, id || name);
  const roleMeta = PIXEL_AVATAR_ROLES.find((r) => r.id === pixel.role) || PIXEL_AVATAR_ROLES[0];
  const colorMeta = PIXEL_AVATAR_COLORS.find((c) => c.id === pixel.color) || PIXEL_AVATAR_COLORS[0];
  const summonMeta = ROLE_SUMMON_META[roleMeta.id] || {
    epithet: "织星同行",
    constellation: "织女星座",
    quote: "已响应你的召唤，随时可以开始协作。",
  };
  const rawInstruction = typeof employee?.instruction === "string" ? employee.instruction.trim() : "";
  const instructionPreview = rawInstruction.length > 96
    ? `${rawInstruction.slice(0, 95).trimEnd()}…`
    : rawInstruction;

  return {
    id,
    name,
    avatar,
    pixel,
    roleId: roleMeta.id,
    roleName: roleMeta.name,
    genderLabel: roleMeta.gender === "female" ? "女" : "男",
    actions: [...roleMeta.actions],
    colorId: colorMeta.id,
    colorName: colorMeta.name,
    accentHex: pixel.hex,
    epithet: summonMeta.epithet,
    constellation: summonMeta.constellation,
    ...(summonMeta.seriesName && { seriesName: summonMeta.seriesName }),
    quote: summonMeta.quote,
    instructionPreview,
    stars: 5,
  };
}

/**
 * Build a synthetic lush stereo hall impulse response for celestial reverb (zero external audio files).
 */
function buildCelestialImpulse(audioCtx, seconds = 2.1, decay = 2.8) {
  const rate = audioCtx.sampleRate;
  const length = Math.max(1, Math.floor(rate * seconds));
  const buffer = audioCtx.createBuffer(2, length, rate);
  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < length; i++) {
      const progress = i / length;
      const env = Math.pow(1 - progress, decay);
      // Gentle pre-delay + smooth warm tail damping
      const pre = i < rate * 0.018 ? (i / (rate * 0.018)) * 0.35 : 1;
      const white = Math.random() * 2 - 1;
      lp = lp * 0.62 + white * 0.38;
      data[i] = lp * env * pre;
    }
  }
  return buffer;
}

/**
 * Multi-layered orchestral-celestial Web Audio synthesizer for the Genshin-inspired wish animation.
 * Layers: stereo hall reverb bus, warm Lydian choir/string pads, FM crystal bells, stereo-panned
 * harp glissandos, 3D cloud-wind whooshes, pre-impact riser, cinema sub-boom, and 5-star fanfare.
 */
export function createSummonAudio() {
  let ctx = null;
  let master = null;
  let dryBus = null;
  let wetBus = null;
  let compressor = null;
  let noiseBuf = null;
  let muted = false;
  const activeNodes = new Set();

  function ensureContext() {
    if (muted || typeof window === "undefined") return null;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    try {
      if (!ctx) {
        ctx = new AudioCtx();
        compressor = ctx.createDynamicsCompressor();
        compressor.threshold.value = -14;
        compressor.knee.value = 18;
        compressor.ratio.value = 4;
        compressor.attack.value = 0.006;
        compressor.release.value = 0.22;

        master = ctx.createGain();
        master.gain.value = 0.42;

        dryBus = ctx.createGain();
        dryBus.gain.value = 0.78;
        dryBus.connect(compressor);

        wetBus = ctx.createGain();
        wetBus.gain.value = 0.56;
        try {
          const convolver = ctx.createConvolver();
          convolver.buffer = buildCelestialImpulse(ctx, 2.1, 2.6);
          const wetFilter = ctx.createBiquadFilter();
          wetFilter.type = "highpass";
          wetFilter.frequency.value = 190;
          wetBus.connect(convolver);
          convolver.connect(wetFilter);
          wetFilter.connect(compressor);
        } catch {
          wetBus.connect(compressor);
        }

        compressor.connect(master);
        master.connect(ctx.destination);

        // Shared 2.5s white-noise buffer for wind/risers/cymbals
        const len = Math.floor(ctx.sampleRate * 2.5);
        noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
        const ch = noiseBuf.getChannelData(0);
        for (let i = 0; i < len; i++) ch[i] = Math.random() * 2 - 1;
      }
      if (ctx.state === "suspended") {
        void ctx.resume().catch(() => {});
      }
      return ctx;
    } catch {
      return null;
    }
  }

  function track(node) {
    activeNodes.add(node);
    if (typeof node.onended !== "undefined") {
      const prev = node.onended;
      node.onended = () => {
        activeNodes.delete(node);
        if (typeof prev === "function") prev();
      };
    }
    return node;
  }

  function makePanner(audioCtx, pan = 0, wet = 0.5) {
    const out = audioCtx.createGain();
    let dest = out;
    if (typeof audioCtx.createStereoPanner === "function") {
      const panner = audioCtx.createStereoPanner();
      panner.pan.value = Math.max(-1, Math.min(1, pan));
      panner.connect(out);
      dest = panner;
    }
    out.connect(dryBus);
    if (wet > 0) {
      const send = audioCtx.createGain();
      send.gain.value = wet;
      out.connect(send);
      send.connect(wetBus);
    }
    return { input: dest, panNode: dest !== out ? dest : null };
  }

  /** Rich FM crystal celesta / glass harp pluck with sparkling harmonic shimmer. */
  function bell(audioCtx, { freq, start = 0, duration = 0.9, gain = 0.12, pan = 0, modRatio = 3, modIndex = 1.6, wet = 0.8 }) {
    const now = audioCtx.currentTime + start;
    const carrier = track(audioCtx.createOscillator());
    const mod = track(audioCtx.createOscillator());
    const modGain = audioCtx.createGain();
    const env = audioCtx.createGain();

    carrier.type = "sine";
    carrier.frequency.setValueAtTime(freq, now);

    mod.type = "sine";
    mod.frequency.setValueAtTime(freq * modRatio, now);
    modGain.gain.setValueAtTime(freq * modIndex * 0.45, now);
    modGain.gain.exponentialRampToValueAtTime(0.01, now + Math.min(0.28, duration * 0.55));

    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(gain, now + 0.008);
    env.gain.exponentialRampToValueAtTime(gain * 0.28, now + duration * 0.25);
    env.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    const { input } = makePanner(audioCtx, pan, wet);
    mod.connect(modGain);
    modGain.connect(carrier.frequency);
    carrier.connect(env);
    env.connect(input);

    carrier.start(now);
    mod.start(now);
    carrier.stop(now + duration + 0.04);
    mod.stop(now + duration + 0.04);
  }

  /** Warm lush detuned orchestral string/choir pad voice through a sweeping low-pass filter. */
  function padVoice(audioCtx, { freq, endFreq, start = 0, duration = 1.4, gain = 0.06, pan = 0, cutoffStart = 700, cutoffEnd = 2400, attack = 0.25, wet = 0.85 }) {
    const now = audioCtx.currentTime + start;
    const oscA = track(audioCtx.createOscillator());
    const oscB = track(audioCtx.createOscillator());
    const filter = audioCtx.createBiquadFilter();
    const env = audioCtx.createGain();

    oscA.type = "sawtooth";
    oscB.type = "triangle";
    oscA.frequency.setValueAtTime(freq * 0.996, now);
    oscB.frequency.setValueAtTime(freq * 1.004, now);
    if (endFreq && endFreq !== freq) {
      oscA.frequency.exponentialRampToValueAtTime(endFreq * 0.996, now + duration);
      oscB.frequency.exponentialRampToValueAtTime(endFreq * 1.004, now + duration);
    }

    filter.type = "lowpass";
    filter.Q.value = 1.4;
    filter.frequency.setValueAtTime(cutoffStart, now);
    filter.frequency.exponentialRampToValueAtTime(Math.max(120, cutoffEnd), now + duration * 0.72);

    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(gain, now + Math.min(attack, duration * 0.5));
    env.gain.setValueAtTime(gain * 0.92, now + Math.max(attack, duration * 0.65));
    env.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    const { input } = makePanner(audioCtx, pan, wet);
    oscA.connect(filter);
    oscB.connect(filter);
    filter.connect(env);
    env.connect(input);

    oscA.start(now);
    oscB.start(now);
    oscA.stop(now + duration + 0.04);
    oscB.stop(now + duration + 0.04);
  }

  /** Filtered stereo noise sweep for cloud-rush wind, golden comet roar, risers & cymbal wash. */
  function noiseSweep(audioCtx, { start = 0, duration = 1.1, freqStart = 320, freqEnd = 2200, gain = 0.12, q = 1.5, filterType = "bandpass", panStart = -0.5, panEnd = 0.5, peakAt = 0.5, wet = 0.55 }) {
    if (!noiseBuf) return;
    const now = audioCtx.currentTime + start;
    const src = track(audioCtx.createBufferSource());
    src.buffer = noiseBuf;
    src.loop = true;

    const filter = audioCtx.createBiquadFilter();
    filter.type = filterType;
    filter.Q.value = q;
    filter.frequency.setValueAtTime(Math.max(40, freqStart), now);
    filter.frequency.exponentialRampToValueAtTime(Math.max(40, freqEnd), now + duration);

    const env = audioCtx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(gain, now + duration * peakAt);
    env.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    const { input, panNode } = makePanner(audioCtx, panStart, wet);
    if (panNode) {
      panNode.pan.setValueAtTime(panStart, now);
      panNode.pan.linearRampToValueAtTime(panEnd, now + duration);
    }

    src.connect(filter);
    filter.connect(env);
    env.connect(input);
    src.start(now);
    src.stop(now + duration + 0.04);
  }

  /** Punchy cinema sub-bass impact drop. */
  function subDrop(audioCtx, { freqStart = 128, freqEnd = 36, start = 0, duration = 0.85, gain = 0.34 }) {
    const now = audioCtx.currentTime + start;
    const osc = track(audioCtx.createOscillator());
    const env = audioCtx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(freqStart, now);
    osc.frequency.exponentialRampToValueAtTime(freqEnd, now + duration * 0.72);

    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(gain, now + 0.01);
    env.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(env);
    env.connect(dryBus);
    osc.start(now);
    osc.stop(now + duration + 0.04);
  }

  return {
    isMuted() {
      return muted;
    },
    setMuted(next) {
      muted = !!next;
      if (master && ctx) {
        try {
          master.gain.setTargetAtTime(muted ? 0 : 0.42, ctx.currentTime, 0.02);
        } catch {
          // ignore
        }
      }
    },
    /** Act 1: Starry cloud-rush wind + dreamy Lydian pad + ascending crystal harp motif. */
    playDescent() {
      const audioCtx = ensureContext();
      if (!audioCtx) return;
      // Wide stereo cloud-rush wind sweeping left -> right
      noiseSweep(audioCtx, { duration: 1.35, freqStart: 240, freqEnd: 1500, gain: 0.14, q: 1.8, panStart: -0.75, panEnd: 0.45, peakAt: 0.6 });
      // Ethereal G Lydian / D major celestial string-choir pad
      [293.66, 440.0, 554.37, 659.25].forEach((freq, idx) => {
        padVoice(audioCtx, {
          freq,
          start: idx * 0.04,
          duration: 1.5,
          gain: 0.042,
          pan: (idx - 1.5) * 0.35,
          cutoffStart: 500,
          cutoffEnd: 1900,
          attack: 0.32,
        });
      });
      // Sparkling ascending glass-harp meteor shower notes
      const notes = [587.33, 739.99, 880.0, 1108.73, 1174.66, 1479.98, 1760.0];
      notes.forEach((freq, i) => {
        bell(audioCtx, {
          freq,
          start: 0.06 + i * 0.145,
          duration: 0.72,
          gain: 0.068,
          pan: -0.65 + (i / (notes.length - 1)) * 1.3,
          modRatio: 2,
          modIndex: 1.2,
        });
      });
    },
    /** Act 1b: Brief electric violet suspense flicker right before turning gold! */
    playTease() {
      const audioCtx = ensureContext();
      if (!audioCtx) return;
      noiseSweep(audioCtx, { duration: 0.28, freqStart: 950, freqEnd: 2900, gain: 0.14, q: 2.2, panStart: -0.2, panEnd: 0.2, peakAt: 0.85 });
      bell(audioCtx, { freq: 1108.73, start: 0, duration: 0.42, gain: 0.095, pan: -0.25, modRatio: 3.5, modIndex: 2.4 });
      bell(audioCtx, { freq: 1318.51, start: 0.08, duration: 0.42, gain: 0.105, pan: 0.25, modRatio: 3.5, modIndex: 2.4 });
    },
    /** Act 2: Iconic GOLDEN IGNITION + soaring 5-star harmonic swell + pre-impact dive riser! */
    playTurnGold() {
      const audioCtx = ensureContext();
      if (!audioCtx) return;
      // Crisp golden ignition punch & crystal flash
      subDrop(audioCtx, { freqStart: 120, freqEnd: 48, duration: 0.42, gain: 0.25 });
      bell(audioCtx, { freq: 1174.66, start: 0, duration: 0.95, gain: 0.14, pan: -0.35, modRatio: 3, modIndex: 2.8 });
      bell(audioCtx, { freq: 1760.0, start: 0.02, duration: 1.05, gain: 0.13, pan: 0.35, modRatio: 2, modIndex: 2.1 });
      bell(audioCtx, { freq: 2349.32, start: 0.06, duration: 0.9, gain: 0.09, pan: 0, modRatio: 4, modIndex: 1.8 });

      // Heroic rising golden orchestral swell (D major 9 ascending!)
      const swellNotes = [
        [293.66, 587.33, -0.55],
        [440.0, 739.99, -0.18],
        [587.33, 880.0, 0.18],
        [739.99, 1174.66, 0.55],
      ];
      swellNotes.forEach(([f0, f1, pan]) => {
        padVoice(audioCtx, {
          freq: f0,
          endFreq: f1,
          start: 0.02,
          duration: 1.15,
          gain: 0.056,
          pan,
          cutoffStart: 900,
          cutoffEnd: 4600,
          attack: 0.16,
          wet: 0.9,
        });
      });

      // Cascading golden sparkles swirling L <-> R during the dive
      const cascade = [1174.66, 1318.51, 1479.98, 1760.0, 1975.53, 2349.32, 2637.02, 2959.96];
      cascade.forEach((freq, i) => {
        bell(audioCtx, {
          freq,
          start: 0.12 + i * 0.11,
          duration: 0.55,
          gain: 0.058 + i * 0.004,
          pan: Math.sin(i * 1.15) * 0.72,
          modRatio: 2,
          modIndex: 1.5,
        });
      });

      // Dramatic reverse-cymbal / comet roar riser peaking right at impact!
      noiseSweep(audioCtx, {
        start: 0.18,
        duration: 0.98,
        freqStart: 480,
        freqEnd: 5200,
        gain: 0.22,
        q: 1.1,
        panStart: 0.3,
        panEnd: 0,
        peakAt: 0.95,
        wet: 0.7,
      });
    },
    /** Act 3: Blinding impact boom + shimmering cymbal wash + sweeping 12-note golden harp glissando! */
    playImpact() {
      const audioCtx = ensureContext();
      if (!audioCtx) return;
      // Deep theatrical sub-boom + shimmering airy cymbal bloom
      subDrop(audioCtx, { freqStart: 145, freqEnd: 34, duration: 0.95, gain: 0.36 });
      noiseSweep(audioCtx, { duration: 0.85, freqStart: 3800, freqEnd: 900, gain: 0.16, q: 0.7, filterType: "highpass", panStart: -0.2, panEnd: 0.2, peakAt: 0.05, wet: 0.95 });

      // Lush radiant 5-star celestial choir bloom (Dmaj9)
      [293.66, 440.0, 554.37, 659.25, 739.99].forEach((freq, i) => {
        padVoice(audioCtx, {
          freq,
          start: 0.03,
          duration: 2.0,
          gain: 0.044,
          pan: (i - 2) * 0.34,
          cutoffStart: 2800,
          cutoffEnd: 1100,
          attack: 0.08,
          wet: 1.0,
        });
      });

      // Sweeping 12-note golden harp glissando across the stereo field!
      const gliss = [587.33, 659.25, 739.99, 880.0, 987.77, 1174.66, 1318.51, 1479.98, 1760.0, 1975.53, 2349.32, 2959.96];
      gliss.forEach((freq, i) => {
        bell(audioCtx, {
          freq,
          start: 0.02 + i * 0.034,
          duration: 1.45 - i * 0.05,
          gain: 0.075 - i * 0.0025,
          pan: -0.78 + (i / (gliss.length - 1)) * 1.56,
          modRatio: 2,
          modIndex: 1.4,
          wet: 0.95,
        });
      });
    },
    /** Act 4a->4b: Crisp crystalline flash as silhouette snaps into vibrant pixel citizen. */
    playRevealSnap() {
      const audioCtx = ensureContext();
      if (!audioCtx) return;
      noiseSweep(audioCtx, { duration: 0.32, freqStart: 2400, freqEnd: 800, gain: 0.09, q: 1.2, panStart: 0, panEnd: 0, peakAt: 0.08, wet: 0.7 });
      [880.0, 1174.66, 1479.98, 1760.0].forEach((freq, i) => {
        bell(audioCtx, { freq, start: i * 0.018, duration: 0.75, gain: 0.072, pan: (i - 1.5) * 0.32, modRatio: 3, modIndex: 1.9 });
      });
    },
    /** Act 4b: Five-star cascade musical chime motif panning L -> R with golden finale on star 5. */
    playStarTick(index = 0) {
      const audioCtx = ensureContext();
      if (!audioCtx) return;
      const scale = [1174.66, 1318.51, 1479.98, 1760.0, 2349.32];
      const clamped = Math.min(scale.length - 1, Math.max(0, index));
      const freq = scale[clamped];
      const pan = -0.5 + (clamped / 4) * 1.0;
      bell(audioCtx, { freq, duration: clamped === 4 ? 1.15 : 0.48, gain: clamped === 4 ? 0.11 : 0.078, pan, modRatio: 2, modIndex: 1.5 });
      if (clamped === 4) {
        // Triumphant golden 5th-star octave & fifth sparkle chord
        bell(audioCtx, { freq: 1174.66, start: 0.015, duration: 1.1, gain: 0.075, pan: -0.25, modRatio: 3, modIndex: 1.2 });
        bell(audioCtx, { freq: 1760.0, start: 0.03, duration: 1.05, gain: 0.068, pan: 0.25, modRatio: 2, modIndex: 1.3 });
      }
    },
    /** Crisp subtle chime when previewing a signature action clip. */
    playClipTap() {
      const audioCtx = ensureContext();
      if (!audioCtx) return;
      bell(audioCtx, { freq: 1479.98, duration: 0.28, gain: 0.055, pan: 0, modRatio: 2, modIndex: 1.1, wet: 0.55 });
    },
    stop() {
      for (const node of activeNodes) {
        try {
          node.stop();
        } catch {
          // ignore
        }
      }
      activeNodes.clear();
    },
    dispose() {
      this.stop();
      if (ctx) {
        try {
          void ctx.close();
        } catch {
          // ignore
        }
        ctx = null;
        master = null;
        dryBus = null;
        wetBus = null;
        compressor = null;
        noiseBuf = null;
      }
    },
  };
}
