// Shared 3-Stop Anime Cel-Ramp Mask Recolorer
// Used by BOTH 2D illustrated manga avatars (`avatar-assets.js` / `pixel-avatar.js`)
// AND 2.5D office characters (`office-assets-25d.js` / `office-colleague-25d.js`).
//
// Guarantees:
// - 100% Node-testable pure pixel math (`buildAnimeColorRamp`, `recolorImageDataWithMask`).
// - Harmonizes all 12 `PIXEL_AVATAR_COLORS`: near-black (`#1d1d21`) lifts cleanly to
//   slate-navy `#363a4c / #222433 / #565d78` so fabric folds never crush into `#2d2226` ink;
//   standard/vivid colors receive cool plum-slate manga shadows (`#442e48`) and warm NW
//   cream highlights (`#fff9ee`).
// - Unmasked pixels (skin, hair, eyes, `#2d2226` ink, props) and alpha are copied bit-exact untouched.

export const DEFAULT_AVATAR_HEX = "#3878fb";
export const CEL_LUMINANCE_MID = 0.62;
const CEL_LUMINANCE_SHADOW = 0.26;
const CEL_LUMINANCE_HI = 0.90;

const PLUM_SHADOW_RGB = Object.freeze([68, 46, 72]);    // #442e48 — cool manga cel shadow
const WARM_CREAM_HI_RGB = Object.freeze([255, 249, 238]); // #fff9ee — NW warm studio highlight

// Harmonized near-black ramp so folds stay legible above #2d2226 espresso ink outlines.
const BLACK_RAMP_SHADOW = Object.freeze([34, 36, 51]);   // #222433
const BLACK_RAMP_MID = Object.freeze([54, 58, 76]);      // #363a4c
const BLACK_RAMP_HI = Object.freeze([86, 93, 120]);      // #565d78

// Reusable scratch canvas for mask readback (never retained per-call).
let scratchCanvas = null;
let scratchCtx = null;

// WeakMap pixel cache for immutable decoded HTMLImageElements so rapid 12-color switching
// avoids repeated GPU->CPU getImageData readbacks on the same source asset.
const imagePixelCache = typeof WeakMap === "function" ? new WeakMap() : null;

function clampByte(v) {
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  return Math.round(v);
}

/** Normalize any `#rgb` / `#rrggbb` string to lowercase `#rrggbb`, defaulting to `#3878fb`. */
export function normalizeAvatarHex(hex) {
  if (typeof hex !== "string") return DEFAULT_AVATAR_HEX;
  const trimmed = hex.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const r = trimmed[1];
    const g = trimmed[2];
    const b = trimmed[3];
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return DEFAULT_AVATAR_HEX;
}

/**
 * Parse a normalized hex color into `[r, g, b]` in `0..255`.
 * @param {string} hex
 * @returns {[number, number, number]}
 */
export function hexToRgb(hex) {
  const clean = normalizeAvatarHex(hex);
  const n = Number.parseInt(clean.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * @param {readonly [number, number, number]} a
 * @param {readonly [number, number, number]} b
 * @param {number} weightB
 * @returns {[number, number, number]}
 */
function mixRgb(a, b, weightB) {
  const wa = 1 - weightB;
  return [
    clampByte(a[0] * wa + b[0] * weightB),
    clampByte(a[1] * wa + b[1] * weightB),
    clampByte(a[2] * wa + b[2] * weightB),
  ];
}

/**
 * Build a 3-stop anime cel-shading color ramp `{ shadow: [r,g,b], mid: [r,g,b], hi: [r,g,b] }`.
 * - Near-black (`#1d1d21`, perceived luminance < 0.16) lifts cleanly to `#222433 / #363a4c / #565d78`
 *   so hand-drawn clothing folds stay crisp against `#2d2226` espresso ink lines.
 * - Standard & vivid colors get cool plum-slate shadows (`mix(target, #442e48, 0.34)`) and
 *   warm NW cream highlights (`mix(target, #fff9ee, 0.32)`).
 *
 * @param {string} hex
 * @returns {{ shadow: [number, number, number], mid: [number, number, number], hi: [number, number, number] }}
 */
export function buildAnimeColorRamp(hex) {
  const target = hexToRgb(hex);
  const [r, g, b] = target;
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;

  if (lum < 0.16) {
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    if (chroma <= 16) {
      return {
        shadow: [BLACK_RAMP_SHADOW[0], BLACK_RAMP_SHADOW[1], BLACK_RAMP_SHADOW[2]],
        mid: [BLACK_RAMP_MID[0], BLACK_RAMP_MID[1], BLACK_RAMP_MID[2]],
        hi: [BLACK_RAMP_HI[0], BLACK_RAMP_HI[1], BLACK_RAMP_HI[2]],
      };
    }
    // Deep chromatic dark colors: lift gently toward slate floor so shadow folds never crush.
    /** @type {[number, number, number]} */
    const liftedMid = [
      clampByte(Math.max(r, BLACK_RAMP_MID[0] * 0.72 + r * 0.45)),
      clampByte(Math.max(g, BLACK_RAMP_MID[1] * 0.72 + g * 0.45)),
      clampByte(Math.max(b, BLACK_RAMP_MID[2] * 0.72 + b * 0.45)),
    ];
    return {
      shadow: mixRgb(liftedMid, BLACK_RAMP_SHADOW, 0.45),
      mid: liftedMid,
      hi: mixRgb(liftedMid, WARM_CREAM_HI_RGB, 0.28),
    };
  }

  return {
    shadow: mixRgb(target, PLUM_SHADOW_RGB, 0.34),
    mid: [r, g, b],
    hi: mixRgb(target, WARM_CREAM_HI_RGB, 0.32),
  };
}

/**
 * Pure pixel-buffer cel-ramp mask recolorer (100% Node-testable, zero DOM dependencies).
 *
 * @param {Uint8ClampedArray|Uint8Array} basePixels RGBA pixel buffer (length = width * height * 4)
 * @param {Uint8ClampedArray|Uint8Array|null|undefined} maskPixels RGBA buffer (same length) OR 1-channel grayscale buffer (length / 4)
 * @param {string} hex Target avatar hex color
 * @param {Uint8ClampedArray} [outPixels] Optional destination buffer (may alias `basePixels` for in-place speed)
 * @returns {Uint8ClampedArray}
 */
export function recolorImageDataWithMask(basePixels, maskPixels, hex, outPixels) {
  if (!basePixels || typeof basePixels.length !== "number") {
    return new Uint8ClampedArray(0);
  }
  const len = basePixels.length;
  const out = outPixels && outPixels.length === len
    ? outPixels
    : new Uint8ClampedArray(len);

  const pixelCount = len >>> 2;
  const isRgbaMask = !!maskPixels && maskPixels.length === len;
  const isGrayMask = !!maskPixels && maskPixels.length === pixelCount;

  if (!isRgbaMask && !isGrayMask) {
    if (out !== basePixels) out.set(basePixels);
    return out;
  }

  const { shadow, mid, hi } = buildAnimeColorRamp(hex);
  const sr = shadow[0], sg = shadow[1], sb = shadow[2];
  const mr = mid[0], mg = mid[1], mb = mid[2];
  const hr = hi[0], hg = hi[1], hb = hi[2];

  const spanLow = CEL_LUMINANCE_MID - CEL_LUMINANCE_SHADOW;
  const spanHigh = CEL_LUMINANCE_HI - CEL_LUMINANCE_MID;
  const spanSpecular = 1 - CEL_LUMINANCE_HI;

  for (let i = 0, p = 0; i < len; i += 4, p++) {
    const br = basePixels[i];
    const bg = basePixels[i + 1];
    const bb = basePixels[i + 2];
    const ba = basePixels[i + 3];

    let mVal;
    if (isRgbaMask) {
      const ma = maskPixels[i + 3];
      if (ma === 0) {
        mVal = 0;
      } else {
        const ch = maskPixels[i] >= maskPixels[i + 1] ? maskPixels[i] : maskPixels[i + 1];
        mVal = ma === 255 ? ch : (ch * ma) / 255;
      }
    } else {
      mVal = maskPixels[p];
    }

    // Unmasked or transparent pixels: copy bit-exact untouched!
    if (mVal <= 0 || ba === 0) {
      if (out !== basePixels) {
        out[i] = br;
        out[i + 1] = bg;
        out[i + 2] = bb;
        out[i + 3] = ba;
      }
      continue;
    }

    // Perceived luminance of the neutralized cel-shaded base fabric pixel.
    const L = (0.299 * br + 0.587 * bg + 0.114 * bb) / 255;

    let rr, rg, rb;
    if (L <= CEL_LUMINANCE_SHADOW) {
      const deep = 0.76 + 0.24 * (L / CEL_LUMINANCE_SHADOW);
      rr = sr * deep;
      rg = sg * deep;
      rb = sb * deep;
    } else if (L <= CEL_LUMINANCE_MID) {
      const t = (L - CEL_LUMINANCE_SHADOW) / spanLow;
      rr = sr + (mr - sr) * t;
      rg = sg + (mg - sg) * t;
      rb = sb + (mb - sb) * t;
    } else if (L <= CEL_LUMINANCE_HI) {
      const t = (L - CEL_LUMINANCE_MID) / spanHigh;
      rr = mr + (hr - mr) * t;
      rg = mg + (hg - mg) * t;
      rb = mb + (hb - mb) * t;
    } else {
      const t = Math.min(1, (L - CEL_LUMINANCE_HI) / spanSpecular) * 0.24;
      rr = hr + (255 - hr) * t;
      rg = hg + (252 - hg) * t;
      rb = hb + (244 - hb) * t;
    }

    if (mVal >= 254.5) {
      out[i] = clampByte(rr);
      out[i + 1] = clampByte(rg);
      out[i + 2] = clampByte(rb);
    } else {
      const m = mVal / 255;
      const inv = 1 - m;
      out[i] = clampByte(br * inv + rr * m);
      out[i + 1] = clampByte(bg * inv + rg * m);
      out[i + 2] = clampByte(bb * inv + rb * m);
    }
    out[i + 3] = ba;
  }

  return out;
}

function getScratchContext(w, h) {
  if (typeof document === "undefined") return null;
  if (!scratchCanvas) {
    scratchCanvas = document.createElement("canvas");
  }
  if (scratchCanvas.width !== w || scratchCanvas.height !== h) {
    scratchCanvas.width = w;
    scratchCanvas.height = h;
    scratchCtx = null;
  }
  if (!scratchCtx) {
    scratchCtx = scratchCanvas.getContext("2d", { willReadFrequently: true }) || scratchCanvas.getContext("2d");
  }
  return scratchCtx;
}

function isImmutableDecodedImage(img, w, h) {
  return (
    !!imagePixelCache &&
    typeof HTMLImageElement !== "undefined" &&
    img instanceof HTMLImageElement &&
    img.complete &&
    img.naturalWidth === w &&
    img.naturalHeight === h
  );
}

function readImagePixels(img, w, h) {
  const canCache = isImmutableDecodedImage(img, w, h);
  if (canCache) {
    const cached = imagePixelCache.get(img);
    if (cached && cached.w === w && cached.h === h) {
      return cached.data;
    }
  }
  const sctx = getScratchContext(w, h);
  if (!sctx) return null;
  sctx.clearRect(0, 0, w, h);
  sctx.imageSmoothingEnabled = false;
  sctx.drawImage(img, 0, 0, w, h);
  const data = sctx.getImageData(0, 0, w, h).data;
  if (canCache) {
    // Store an independent copy so scratch canvas reuse never touches it.
    imagePixelCache.set(img, { w, h, data: new Uint8ClampedArray(data) });
  }
  return data;
}

/**
 * Browser offscreen `<canvas>` composer: draws `baseImg`, applies `recolorImageDataWithMask`
 * using `maskImg` and `hex`, preserving unmasked skin/hair/eyes/ink/alpha 100% untouched.
 * Safe no-op returning `null` in Node environments without `document`.
 *
 * @param {HTMLImageElement|HTMLCanvasElement|ImageBitmap} baseImg
 * @param {HTMLImageElement|HTMLCanvasElement|ImageBitmap|null|undefined} maskImg
 * @param {string} hex
 * @param {HTMLCanvasElement} [outCanvas]
 * @returns {HTMLCanvasElement|null}
 */
export function recolorCanvasWithMask(baseImg, maskImg, hex, outCanvas) {
  if (!baseImg) return null;
  const w = baseImg.naturalWidth || baseImg.width || 0;
  const h = baseImg.naturalHeight || baseImg.height || 0;
  if (w <= 0 || h <= 0) return null;

  const canvas = outCanvas || (typeof document !== "undefined" ? document.createElement("canvas") : null);
  if (!canvas) return null;

  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  // Output canvases are written once (putImageData/drawImage) and repeatedly blitted to screen;
  // avoid `willReadFrequently: true` so browsers keep the cached sprite sheets GPU-accelerated.
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const maskW = maskImg ? (maskImg.naturalWidth || maskImg.width || 0) : 0;
  const maskH = maskImg ? (maskImg.naturalHeight || maskImg.height || 0) : 0;

  if (!maskImg || maskW <= 0 || maskH <= 0) {
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(baseImg, 0, 0, w, h);
    return canvas;
  }

  const basePixels = readImagePixels(baseImg, w, h);
  const maskPixels = readImagePixels(maskImg, w, h);
  if (!basePixels || !maskPixels) {
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(baseImg, 0, 0, w, h);
    return canvas;
  }

  const imgData = ctx.createImageData(w, h);
  recolorImageDataWithMask(basePixels, maskPixels, hex, imgData.data);
  ctx.putImageData(imgData, 0, 0);
  return canvas;
}
