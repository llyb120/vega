// Host-side lossless image alignment & content-resilient visual diff engine built on sharp.
// Produces side-by-side, 50% onion-skin overlay, and hotspot diff heatmap PNGs plus
// edge/structural/color/shift metrics that tolerate differing copy/data between Figma and dev pages.
import sharp from "sharp";
import { assert } from "./util";

export type VisualDiffCrop = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type VisualDiffRegionSpec = {
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type VisualDiffAlignMode =
  | "resize_design_to_actual"
  | "resize_actual_to_design"
  | "pad_top_left"
  | "exact";

export type VisualDiffOutputKind = "sideBySide" | "onionSkin" | "diffHeatmap";

export type VisualDiffOptions = {
  designCrop?: VisualDiffCrop;
  actualCrop?: VisualDiffCrop;
  alignMode?: VisualDiffAlignMode;
  pixelThreshold?: number;
  gridCols?: number;
  gridRows?: number;
  topK?: number;
  regions?: VisualDiffRegionSpec[];
  outputs?: VisualDiffOutputKind[];
};

export type VisualDiffHotspot = {
  rank: number;
  rect: { x: number; y: number; width: number; height: number };
  pixelDiffRatio: number;
  edgeSimilarity: number;
  colorDelta: number;
  estimatedShift: { dx: number; dy: number };
  severity: number;
  diagnosis: string;
};

export type VisualDiffRegionMetric = {
  name: string;
  rect: { x: number; y: number; width: number; height: number };
  pixelDiffRatio: number;
  edgeSimilarity: number;
  structuralSimilarity: number;
  colorDelta: number;
  estimatedShift: { dx: number; dy: number };
};

export type VisualDiffMetrics = {
  width: number;
  height: number;
  designOriginal: { width: number; height: number };
  actualOriginal: { width: number; height: number };
  designCompared: { width: number; height: number };
  actualCompared: { width: number; height: number };
  scaleFactor: { x: number; y: number };
  aspectRatioDelta: number;
  aspectRatioMismatch?: boolean;
  coordinateSpace: "aligned_canvas_px";
  canvasToActualPx: { x: number; y: number };
  alignMode: VisualDiffAlignMode;
  pixelDiffRatio: number;
  meanChannelDiff: number;
  edgeSimilarity: number;
  structuralSimilarity: number;
  colorDelta: number;
  estimatedShift: { dx: number; dy: number; confidence: number };
  verdict: "match" | "minor_diff" | "noticeable_diff" | "major_diff";
};

export type VisualDiffComputation = {
  metrics: VisualDiffMetrics;
  hotspots: VisualDiffHotspot[];
  regionMetrics: VisualDiffRegionMetric[];
  diagnosis: string[];
  buffers: Partial<Record<VisualDiffOutputKind, Buffer>>;
};

const MAX_INPUT_PIXELS = 64_000_000;
const MAX_WORK_EDGE = 3200;

function round4(n: number) {
  return Math.round(n * 10000) / 10000;
}

function clamp(v: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, v));
}

async function decodeImage(
  buffer: Buffer,
  crop: VisualDiffCrop | undefined,
  label: string,
): Promise<{
  data: Buffer;
  width: number;
  height: number;
  croppedWidth: number;
  croppedHeight: number;
  origWidth: number;
  origHeight: number;
}> {
  const meta = await sharp(buffer, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
  const origWidth = Number(meta.width) || 0;
  const origHeight = Number(meta.height) || 0;
  assert(origWidth > 0 && origHeight > 0, `${label} 图片尺寸无效或无法解码`);

  let pipeline = sharp(buffer, { limitInputPixels: MAX_INPUT_PIXELS }).ensureAlpha();
  let curW = origWidth;
  let curH = origHeight;

  if (crop) {
    assert(
      Number.isFinite(crop.x) && Number.isFinite(crop.y) && Number.isFinite(crop.width) && Number.isFinite(crop.height) &&
      crop.x >= 0 && crop.y >= 0 && crop.width >= 1 && crop.height >= 1,
      `${label} 裁切区域无效`,
    );
    const left = Math.min(Math.max(0, Math.round(crop.x)), origWidth - 1);
    const top = Math.min(Math.max(0, Math.round(crop.y)), origHeight - 1);
    const width = Math.min(Math.max(1, Math.round(crop.width)), origWidth - left);
    const height = Math.min(Math.max(1, Math.round(crop.height)), origHeight - top);
    pipeline = pipeline.extract({ left, top, width, height });
    curW = width;
    curH = height;
  }

  const croppedWidth = curW;
  const croppedHeight = curH;
  const maxDim = Math.max(curW, curH);
  if (maxDim > MAX_WORK_EDGE) {
    const ratio = MAX_WORK_EDGE / maxDim;
    curW = Math.max(1, Math.round(curW * ratio));
    curH = Math.max(1, Math.round(curH * ratio));
    pipeline = pipeline.resize(curW, curH, { fit: "fill", kernel: "lanczos3" });
  }

  const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, croppedWidth, croppedHeight, origWidth, origHeight };
}

async function resizeRaw(raw: Buffer, srcW: number, srcH: number, dstW: number, dstH: number): Promise<Buffer> {
  if (srcW === dstW && srcH === dstH) return raw;
  return sharp(raw, { raw: { width: srcW, height: srcH, channels: 4 } })
    .resize(dstW, dstH, { fit: "fill", kernel: "lanczos3" })
    .raw()
    .toBuffer();
}

function padRawTopLeft(raw: Buffer, srcW: number, srcH: number, dstW: number, dstH: number): Buffer {
  if (srcW === dstW && srcH === dstH) return raw;
  const out = Buffer.alloc(dstW * dstH * 4);
  // Fill padded background with opaque neutral light gray so missing regions are visible.
  for (let i = 0; i < out.length; i += 4) {
    out[i] = 240;
    out[i + 1] = 240;
    out[i + 2] = 240;
    out[i + 3] = 255;
  }
  const copyW = Math.min(srcW, dstW);
  const copyH = Math.min(srcH, dstH);
  for (let y = 0; y < copyH; y++) {
    raw.copy(out, y * dstW * 4, y * srcW * 4, y * srcW * 4 + copyW * 4);
  }
  return out;
}

/** Composite RGBA onto white so transparent PNG regions compare deterministically. */
function flattenToRgb(rgba: Uint8Array): Uint8Array {
  const n = rgba.length >> 2;
  const rgb = new Uint8Array(n * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    const a = rgba[i + 3];
    if (a === 255) {
      rgb[j] = rgba[i];
      rgb[j + 1] = rgba[i + 1];
      rgb[j + 2] = rgba[i + 2];
    } else if (a === 0) {
      rgb[j] = 255;
      rgb[j + 1] = 255;
      rgb[j + 2] = 255;
    } else {
      const inv = 255 - a;
      rgb[j] = (rgba[i] * a + 255 * inv) / 255;
      rgb[j + 1] = (rgba[i + 1] * a + 255 * inv) / 255;
      rgb[j + 2] = (rgba[i + 2] * a + 255 * inv) / 255;
    }
  }
  return rgb;
}

function rgbToLuma(rgb: Uint8Array, w: number, h: number): Float32Array {
  const luma = new Float32Array(w * h);
  for (let p = 0, j = 0; p < luma.length; p++, j += 3) {
    luma[p] = 0.299 * rgb[j] + 0.587 * rgb[j + 1] + 0.114 * rgb[j + 2];
  }
  return luma;
}

/** 3x3 Sobel gradient magnitude map. */
function sobelMagnitude(luma: Float32Array, w: number, h: number): Float32Array {
  const out = new Float32Array(w * h);
  if (w < 3 || h < 3) return out;
  for (let y = 1; y < h - 1; y++) {
    const rowPrev = (y - 1) * w;
    const rowCur = y * w;
    const rowNext = (y + 1) * w;
    for (let x = 1; x < w - 1; x++) {
      const tl = luma[rowPrev + x - 1], tc = luma[rowPrev + x], tr = luma[rowPrev + x + 1];
      const ml = luma[rowCur + x - 1], mr = luma[rowCur + x + 1];
      const bl = luma[rowNext + x - 1], bc = luma[rowNext + x], br = luma[rowNext + x + 1];
      const gx = -tl + tr - 2 * ml + 2 * mr - bl + br;
      const gy = -tl - 2 * tc - tr + bl + 2 * bc + br;
      out[rowCur + x] = Math.min(255, Math.hypot(gx, gy) * 0.25);
    }
  }
  return out;
}

/**
 * 2x2 block-pooled Sobel edge cosine similarity inside [x0, y0, rw, rh].
 * Pooling 2x2 absorbs 1px font hinting/subpixel anti-aliasing while staying sensitive to layout shifts.
 */
function regionEdgeSimilarity(
  edgeA: Float32Array,
  edgeB: Float32Array,
  w: number,
  x0: number,
  y0: number,
  rw: number,
  rh: number,
): number {
  const bw = Math.floor(rw / 2);
  const bh = Math.floor(rh / 2);
  if (bw <= 0 || bh <= 0) return 1;
  let dot = 0, normA = 0, normB = 0;
  for (let by = 0; by < bh; by++) {
    const y = y0 + by * 2;
    const r0 = y * w;
    const r1 = (y + 1) * w;
    for (let bx = 0; bx < bw; bx++) {
      const x = x0 + bx * 2;
      const va = (edgeA[r0 + x] + edgeA[r0 + x + 1] + edgeA[r1 + x] + edgeA[r1 + x + 1]) * 0.25;
      const vb = (edgeB[r0 + x] + edgeB[r0 + x + 1] + edgeB[r1 + x] + edgeB[r1 + x + 1]) * 0.25;
      dot += va * vb;
      normA += va * va;
      normB += vb * vb;
    }
  }
  if (normA < 1e-4 && normB < 1e-4) return 1;
  if (normA < 1e-4 || normB < 1e-4) return 0;
  return clamp(dot / Math.sqrt(normA * normB), 0, 1);
}

/** Block-windowed SSIM on 8x8 tiles inside [x0, y0, rw, rh]. */
function regionStructuralSimilarity(
  lumaA: Float32Array,
  lumaB: Float32Array,
  w: number,
  x0: number,
  y0: number,
  rw: number,
  rh: number,
): number {
  const step = Math.max(4, Math.min(8, Math.floor(Math.min(rw, rh) / 2) || 4));
  const c1 = (0.01 * 255) ** 2;
  const c2 = (0.03 * 255) ** 2;
  let sum = 0;
  let count = 0;
  for (let y = y0; y < y0 + rh; y += step) {
    const bh = Math.min(step, y0 + rh - y);
    for (let x = x0; x < x0 + rw; x += step) {
      const bw = Math.min(step, x0 + rw - x);
      const n = bw * bh;
      if (n < 4) continue;
      let meanA = 0, meanB = 0;
      for (let dy = 0; dy < bh; dy++) {
        const row = (y + dy) * w + x;
        for (let dx = 0; dx < bw; dx++) {
          meanA += lumaA[row + dx];
          meanB += lumaB[row + dx];
        }
      }
      meanA /= n;
      meanB /= n;
      let varA = 0, varB = 0, cov = 0;
      for (let dy = 0; dy < bh; dy++) {
        const row = (y + dy) * w + x;
        for (let dx = 0; dx < bw; dx++) {
          const da = lumaA[row + dx] - meanA;
          const db = lumaB[row + dx] - meanB;
          varA += da * da;
          varB += db * db;
          cov += da * db;
        }
      }
      varA /= n;
      varB /= n;
      cov /= n;
      const num = (2 * meanA * meanB + c1) * (2 * cov + c2);
      const den = (meanA * meanA + meanB * meanB + c1) * (varA + varB + c2);
      sum += den > 0 ? clamp(num / den, 0, 1) : 1;
      count++;
    }
  }
  return count > 0 ? sum / count : 1;
}

/** Quantized 4x4x4 (64-bin) RGB histogram normalized L1 distance (0 = identical palette, 1 = completely disjoint). */
function regionColorDelta(
  rgbA: Uint8Array,
  rgbB: Uint8Array,
  w: number,
  x0: number,
  y0: number,
  rw: number,
  rh: number,
): number {
  const histA = new Float64Array(64);
  const histB = new Float64Array(64);
  const stride = rw * rh > 200_000 ? 2 : 1;
  let total = 0;
  for (let y = y0; y < y0 + rh; y += stride) {
    for (let x = x0; x < x0 + rw; x += stride) {
      const idx = (y * w + x) * 3;
      const binA = ((rgbA[idx] >> 6) << 4) | ((rgbA[idx + 1] >> 6) << 2) | (rgbA[idx + 2] >> 6);
      const binB = ((rgbB[idx] >> 6) << 4) | ((rgbB[idx + 1] >> 6) << 2) | (rgbB[idx + 2] >> 6);
      histA[binA]++;
      histB[binB]++;
      total++;
    }
  }
  if (!total) return 0;
  let l1 = 0;
  for (let i = 0; i < 64; i++) {
    l1 += Math.abs(histA[i] - histB[i]);
  }
  return clamp(l1 / (2 * total), 0, 1);
}

/**
 * Estimate 2D translation shift (actual relative to design) via 1D cross-correlation
 * of horizontal and vertical Sobel edge projections over [-maxLag, +maxLag].
 * Positive dy means actual content is shifted DOWN relative to design; negative means UP.
 */
function estimateEdgeShift(
  edgeA: Float32Array,
  edgeB: Float32Array,
  w: number,
  x0: number,
  y0: number,
  rw: number,
  rh: number,
  maxLag = 24,
): { dx: number; dy: number; confidence: number } {
  const lagY = Math.min(maxLag, Math.floor(rh / 4));
  const lagX = Math.min(maxLag, Math.floor(rw / 4));
  const rowA = new Float64Array(rh);
  const rowB = new Float64Array(rh);
  const colA = new Float64Array(rw);
  const colB = new Float64Array(rw);

  for (let dy = 0; dy < rh; dy++) {
    const off = (y0 + dy) * w + x0;
    let sa = 0, sb = 0;
    for (let dx = 0; dx < rw; dx++) {
      const ea = edgeA[off + dx];
      const eb = edgeB[off + dx];
      sa += ea;
      sb += eb;
      colA[dx] += ea;
      colB[dx] += eb;
    }
    rowA[dy] = sa;
    rowB[dy] = sb;
  }

  const bestLag = (a: Float64Array, b: Float64Array, limit: number) => {
    if (limit < 1 || a.length < 4) return { shift: 0, gain: 0 };
    const scoreAt = (shift: number) => {
      let dot = 0, na = 0, nb = 0;
      const start = Math.max(0, -shift);
      const end = Math.min(a.length, a.length - shift);
      for (let i = start; i < end; i++) {
        const va = a[i];
        const vb = b[i + shift];
        dot += va * vb;
        na += va * va;
        nb += vb * vb;
      }
      if (na < 1e-6 || nb < 1e-6) return 0;
      return dot / Math.sqrt(na * nb);
    };
    const zeroScore = scoreAt(0);
    let bestShift = 0;
    let bestScore = zeroScore;
    for (let s = -limit; s <= limit; s++) {
      if (s === 0) continue;
      const sc = scoreAt(s);
      // Slight preference for smaller shifts unless correlation clearly improves.
      if (sc > bestScore + 0.008) {
        bestScore = sc;
        bestShift = s;
      }
    }
    return { shift: bestShift, gain: Math.max(0, bestScore - zeroScore) };
  };

  const yRes = bestLag(rowA, rowB, lagY);
  const xRes = bestLag(colA, colB, lagX);
  return {
    dx: xRes.shift,
    dy: yRes.shift,
    confidence: round4(clamp((xRes.gain + yRes.gain) * 4, 0, 1)),
  };
}

function drawBoxOutlineRgb(
  rgb: Uint8Array,
  w: number,
  h: number,
  rect: { x: number; y: number; width: number; height: number },
  color: [number, number, number],
  thickness = 2,
) {
  const x0 = clamp(Math.round(rect.x), 0, w - 1);
  const y0 = clamp(Math.round(rect.y), 0, h - 1);
  const x1 = clamp(Math.round(rect.x + rect.width - 1), 0, w - 1);
  const y1 = clamp(Math.round(rect.y + rect.height - 1), 0, h - 1);
  const setPx = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const off = (y * w + x) * 3;
    rgb[off] = color[0];
    rgb[off + 1] = color[1];
    rgb[off + 2] = color[2];
  };
  for (let t = 0; t < thickness; t++) {
    for (let x = x0; x <= x1; x++) {
      setPx(x, y0 + t);
      setPx(x, y1 - t);
    }
    for (let y = y0; y <= y1; y++) {
      setPx(x0 + t, y);
      setPx(x1 - t, y);
    }
  }
}

function classifyHotspot(cell: {
  edgeSimilarity: number;
  colorDelta: number;
  pixelDiffRatio: number;
  estimatedShift: { dx: number; dy: number };
}): string {
  const parts: string[] = [];
  const { dx, dy } = cell.estimatedShift;
  if (Math.abs(dy) >= 2 || Math.abs(dx) >= 2) {
    const shiftParts: string[] = [];
    if (Math.abs(dx) >= 2) shiftParts.push(`dx=${dx > 0 ? "+" : ""}${dx}px`);
    if (Math.abs(dy) >= 2) shiftParts.push(`dy=${dy > 0 ? "+" : ""}${dy}px`);
    parts.push(`layout_shift(${shiftParts.join(", ")})`);
  }
  if (cell.colorDelta >= 0.08) {
    parts.push(`color_mismatch(delta=${(cell.colorDelta * 100).toFixed(1)}%)`);
  }
  if (cell.edgeSimilarity < 0.72) {
    parts.push(`structure_or_spacing_diff(edge=${(cell.edgeSimilarity * 100).toFixed(0)}%)`);
  }
  if (!parts.length) {
    parts.push(`content_or_detail_diff(pixels=${(cell.pixelDiffRatio * 100).toFixed(1)}%)`);
  }
  return parts.join("; ");
}

export async function computeVisualDiff(
  designBuffer: Buffer,
  actualBuffer: Buffer,
  options: VisualDiffOptions = {},
): Promise<VisualDiffComputation> {
  const alignMode: VisualDiffAlignMode = options.alignMode || "resize_design_to_actual";
  const pixelThreshold = clamp(Math.round(options.pixelThreshold ?? 16), 1, 128);
  const gridCols = clamp(Math.round(options.gridCols ?? 6), 2, 16);
  const gridRows = clamp(Math.round(options.gridRows ?? 6), 2, 16);
  const topK = clamp(Math.round(options.topK ?? 5), 1, 12);
  const requestedOutputs: VisualDiffOutputKind[] = options.outputs?.length
    ? [...new Set(options.outputs)]
    : ["sideBySide", "onionSkin", "diffHeatmap"];

  const [designDec, actualDec] = await Promise.all([
    decodeImage(designBuffer, options.designCrop, "设计稿"),
    decodeImage(actualBuffer, options.actualCrop, "实测截图"),
  ]);

  let w: number;
  let h: number;
  let designAligned: Buffer;
  let actualAligned: Buffer;

  if (alignMode === "exact") {
    assert(
      designDec.width === actualDec.width && designDec.height === actualDec.height,
      `exact 模式下尺寸必须一致：设计稿 ${designDec.width}x${designDec.height} vs 实测 ${actualDec.width}x${actualDec.height}`,
    );
    w = actualDec.width;
    h = actualDec.height;
    designAligned = designDec.data;
    actualAligned = actualDec.data;
  } else if (alignMode === "resize_actual_to_design") {
    w = designDec.width;
    h = designDec.height;
    designAligned = designDec.data;
    actualAligned = await resizeRaw(actualDec.data, actualDec.width, actualDec.height, w, h);
  } else if (alignMode === "pad_top_left") {
    w = Math.max(designDec.width, actualDec.width);
    h = Math.max(designDec.height, actualDec.height);
    designAligned = padRawTopLeft(designDec.data, designDec.width, designDec.height, w, h);
    actualAligned = padRawTopLeft(actualDec.data, actualDec.width, actualDec.height, w, h);
  } else {
    // Default: resize_design_to_actual — preserves actual browser pixel coordinates 1:1.
    w = actualDec.width;
    h = actualDec.height;
    designAligned = await resizeRaw(designDec.data, designDec.width, designDec.height, w, h);
    actualAligned = actualDec.data;
  }

  const rgbA = flattenToRgb(designAligned);
  const rgbB = flattenToRgb(actualAligned);
  const totalPixels = w * h;

  const diffMask = new Uint8Array(totalPixels);
  let diffPixels = 0;
  let sumChannelDiff = 0;

  for (let p = 0, j = 0; p < totalPixels; p++, j += 3) {
    const dr = Math.abs(rgbA[j] - rgbB[j]);
    const dg = Math.abs(rgbA[j + 1] - rgbB[j + 1]);
    const db = Math.abs(rgbA[j + 2] - rgbB[j + 2]);
    const maxD = Math.max(dr, dg, db);
    sumChannelDiff += (dr + dg + db) / 3;
    if (maxD > pixelThreshold) {
      diffPixels++;
      diffMask[p] = clamp(Math.round(((maxD - pixelThreshold) / (255 - pixelThreshold)) * 255), 1, 255);
    }
  }

  const pixelDiffRatio = diffPixels / Math.max(1, totalPixels);
  const meanChannelDiff = sumChannelDiff / Math.max(1, totalPixels);

  const lumaA = rgbToLuma(rgbA, w, h);
  const lumaB = rgbToLuma(rgbB, w, h);
  const edgeA = sobelMagnitude(lumaA, w, h);
  const edgeB = sobelMagnitude(lumaB, w, h);

  const edgeSimilarity = regionEdgeSimilarity(edgeA, edgeB, w, 0, 0, w, h);
  const structuralSimilarity = regionStructuralSimilarity(lumaA, lumaB, w, 0, 0, w, h);
  const colorDelta = regionColorDelta(rgbA, rgbB, w, 0, 0, w, h);
  const estimatedShift = estimateEdgeShift(edgeA, edgeB, w, 0, 0, w, h, 24);

  const scaleFactor = {
    x: round4(actualDec.croppedWidth / Math.max(1, designDec.croppedWidth)),
    y: round4(actualDec.croppedHeight / Math.max(1, designDec.croppedHeight)),
  };
  const designAspect = designDec.croppedWidth / Math.max(1, designDec.croppedHeight);
  const actualAspect = actualDec.croppedWidth / Math.max(1, actualDec.croppedHeight);
  const aspectRatioDelta = round4(Math.abs(actualAspect - designAspect) / Math.max(1e-6, designAspect));
  const aspectRatioMismatch = aspectRatioDelta >= 0.08;
  // In pad_top_left mode, images are padded rather than stretched to (w, h); preserve only work-edge downsampling.
  const canvasToActualPx = alignMode === "pad_top_left"
    ? {
        x: round4(actualDec.croppedWidth / Math.max(1, actualDec.width)),
        y: round4(actualDec.croppedHeight / Math.max(1, actualDec.height)),
      }
    : {
        x: round4(actualDec.croppedWidth / Math.max(1, w)),
        y: round4(actualDec.croppedHeight / Math.max(1, h)),
      };

  // Verdict uses structural, color & aspect-ratio metrics so differing text copy doesn't scream "major_diff",
  // while non-uniform stretching cannot mask collapsed height/width as an unconditional "match".
  let verdict: VisualDiffMetrics["verdict"] = "match";
  if (
    edgeSimilarity < 0.72 ||
    structuralSimilarity < 0.75 ||
    colorDelta > 0.14 ||
    Math.abs(estimatedShift.dy) >= 6 ||
    Math.abs(estimatedShift.dx) >= 6 ||
    aspectRatioDelta >= 0.2
  ) {
    verdict = "major_diff";
  } else if (
    edgeSimilarity < 0.86 ||
    structuralSimilarity < 0.87 ||
    colorDelta > 0.06 ||
    Math.abs(estimatedShift.dy) >= 2 ||
    Math.abs(estimatedShift.dx) >= 2 ||
    aspectRatioMismatch
  ) {
    verdict = "noticeable_diff";
  } else if (pixelDiffRatio > 0.02 || edgeSimilarity < 0.95 || colorDelta > 0.02 || aspectRatioDelta >= 0.03) {
    verdict = "minor_diff";
  }

  const metrics: VisualDiffMetrics = {
    width: w,
    height: h,
    designOriginal: { width: designDec.origWidth, height: designDec.origHeight },
    actualOriginal: { width: actualDec.origWidth, height: actualDec.origHeight },
    designCompared: { width: designDec.croppedWidth, height: designDec.croppedHeight },
    actualCompared: { width: actualDec.croppedWidth, height: actualDec.croppedHeight },
    scaleFactor,
    aspectRatioDelta,
    ...(aspectRatioMismatch ? { aspectRatioMismatch: true } : {}),
    coordinateSpace: "aligned_canvas_px",
    canvasToActualPx,
    alignMode,
    pixelDiffRatio: round4(pixelDiffRatio),
    meanChannelDiff: Math.round(meanChannelDiff * 100) / 100,
    edgeSimilarity: round4(edgeSimilarity),
    structuralSimilarity: round4(structuralSimilarity),
    colorDelta: round4(colorDelta),
    estimatedShift,
    verdict,
  };

  // Grid-based hotspot detection + connected-component clustering.
  type GridCell = {
    gx: number;
    gy: number;
    x: number;
    y: number;
    width: number;
    height: number;
    diffRatio: number;
    edgeSim: number;
    colorDelta: number;
    severity: number;
  };
  const grid: GridCell[][] = Array.from({ length: gridRows }, () => []);
  for (let gy = 0; gy < gridRows; gy++) {
    const cy0 = Math.floor((gy * h) / gridRows);
    const cy1 = Math.floor(((gy + 1) * h) / gridRows);
    const ch = Math.max(1, cy1 - cy0);
    for (let gx = 0; gx < gridCols; gx++) {
      const cx0 = Math.floor((gx * w) / gridCols);
      const cx1 = Math.floor(((gx + 1) * w) / gridCols);
      const cw = Math.max(1, cx1 - cx0);
      let cellDiff = 0;
      for (let y = cy0; y < cy1; y++) {
        const off = y * w;
        for (let x = cx0; x < cx1; x++) {
          if (diffMask[off + x] > 0) cellDiff++;
        }
      }
      const diffRatio = cellDiff / Math.max(1, cw * ch);
      const cellEdge = regionEdgeSimilarity(edgeA, edgeB, w, cx0, cy0, cw, ch);
      const cellColor = regionColorDelta(rgbA, rgbB, w, cx0, cy0, cw, ch);
      // Severity combines structural edge mismatch + color mismatch + pixel diff.
      const severity = (1 - cellEdge) * 0.5 + cellColor * 1.4 + diffRatio * 0.35;
      grid[gy][gx] = { gx, gy, x: cx0, y: cy0, width: cw, height: ch, diffRatio, edgeSim: cellEdge, colorDelta: cellColor, severity };
    }
  }

  const visited = Array.from({ length: gridRows }, () => new Uint8Array(gridCols));
  const clusters: { x0: number; y0: number; x1: number; y1: number; maxSeverity: number }[] = [];
  const activeThreshold = 0.08;

  for (let gy = 0; gy < gridRows; gy++) {
    for (let gx = 0; gx < gridCols; gx++) {
      if (visited[gy][gx] || grid[gy][gx].severity < activeThreshold) continue;
      const queue: [number, number][] = [[gx, gy]];
      visited[gy][gx] = 1;
      let minX = w, minY = h, maxX = 0, maxY = 0, maxSev = 0;
      while (queue.length) {
        const [cx, cy] = queue.shift()!;
        const c = grid[cy][cx];
        minX = Math.min(minX, c.x);
        minY = Math.min(minY, c.y);
        maxX = Math.max(maxX, c.x + c.width);
        maxY = Math.max(maxY, c.y + c.height);
        maxSev = Math.max(maxSev, c.severity);
        for (const [nx, ny] of [[cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]]) {
          if (nx >= 0 && nx < gridCols && ny >= 0 && ny < gridRows && !visited[ny][nx] && grid[ny][nx].severity >= activeThreshold) {
            visited[ny][nx] = 1;
            queue.push([nx, ny]);
          }
        }
      }
      clusters.push({ x0: minX, y0: minY, x1: maxX, y1: maxY, maxSeverity: maxSev });
    }
  }

  clusters.sort((a, b) => b.maxSeverity - a.maxSeverity);
  const hotspots: VisualDiffHotspot[] = clusters.slice(0, topK).map((cl, idx) => {
    const rw = Math.max(1, cl.x1 - cl.x0);
    const rh = Math.max(1, cl.y1 - cl.y0);
    let cDiff = 0;
    for (let y = cl.y0; y < cl.y1; y++) {
      const off = y * w;
      for (let x = cl.x0; x < cl.x1; x++) {
        if (diffMask[off + x] > 0) cDiff++;
      }
    }
    const rDiff = cDiff / Math.max(1, rw * rh);
    const rEdge = regionEdgeSimilarity(edgeA, edgeB, w, cl.x0, cl.y0, rw, rh);
    const rColor = regionColorDelta(rgbA, rgbB, w, cl.x0, cl.y0, rw, rh);
    const rShift = estimateEdgeShift(edgeA, edgeB, w, cl.x0, cl.y0, rw, rh, 16);
    const cellStats = {
      edgeSimilarity: round4(rEdge),
      colorDelta: round4(rColor),
      pixelDiffRatio: round4(rDiff),
      estimatedShift: { dx: rShift.dx, dy: rShift.dy },
    };
    return {
      rank: idx + 1,
      rect: { x: cl.x0, y: cl.y0, width: rw, height: rh },
      ...cellStats,
      severity: round4(cl.maxSeverity),
      diagnosis: classifyHotspot(cellStats),
    };
  });

  // Named sub-region metrics (supports either pixel coords or 0..1 normalized coords).
  const regionMetrics: VisualDiffRegionMetric[] = [];
  for (const reg of options.regions || []) {
    const normalized = reg.width <= 1 && reg.height <= 1 && reg.x <= 1 && reg.y <= 1;
    const rx = clamp(Math.round(normalized ? reg.x * w : reg.x), 0, w - 1);
    const ry = clamp(Math.round(normalized ? reg.y * h : reg.y), 0, h - 1);
    const rw = clamp(Math.round(normalized ? reg.width * w : reg.width), 1, w - rx);
    const rh = clamp(Math.round(normalized ? reg.height * h : reg.height), 1, h - ry);
    let rDiffCount = 0;
    for (let y = ry; y < ry + rh; y++) {
      const off = y * w;
      for (let x = rx; x < rx + rw; x++) {
        if (diffMask[off + x] > 0) rDiffCount++;
      }
    }
    const rShift = estimateEdgeShift(edgeA, edgeB, w, rx, ry, rw, rh, 16);
    regionMetrics.push({
      name: reg.name,
      rect: { x: rx, y: ry, width: rw, height: rh },
      pixelDiffRatio: round4(rDiffCount / Math.max(1, rw * rh)),
      edgeSimilarity: round4(regionEdgeSimilarity(edgeA, edgeB, w, rx, ry, rw, rh)),
      structuralSimilarity: round4(regionStructuralSimilarity(lumaA, lumaB, w, rx, ry, rw, rh)),
      colorDelta: round4(regionColorDelta(rgbA, rgbB, w, rx, ry, rw, rh)),
      estimatedShift: { dx: rShift.dx, dy: rShift.dy },
    });
  }

  // Generate requested output PNG buffers.
  const buffers: Partial<Record<VisualDiffOutputKind, Buffer>> = {};

  if (requestedOutputs.includes("sideBySide")) {
    const gap = 4;
    const outW = w * 2 + gap;
    const outRgb = Buffer.alloc(outW * h * 3);
    for (let y = 0; y < h; y++) {
      const srcOff = y * w * 3;
      const dstOff = y * outW * 3;
      // Left: design
      outRgb.set(rgbA.subarray(srcOff, srcOff + w * 3), dstOff);
      // Divider: crisp indigo bar
      for (let g = 0; g < gap; g++) {
        const d = dstOff + (w + g) * 3;
        outRgb[d] = 79;
        outRgb[d + 1] = 70;
        outRgb[d + 2] = 229;
      }
      // Right: actual
      outRgb.set(rgbB.subarray(srcOff, srcOff + w * 3), dstOff + (w + gap) * 3);
    }
    buffers.sideBySide = await sharp(outRgb, { raw: { width: outW, height: h, channels: 3 } })
      .png({ compressionLevel: 6 })
      .toBuffer();
  }

  if (requestedOutputs.includes("onionSkin")) {
    const outRgb = Buffer.alloc(w * h * 3);
    for (let i = 0; i < outRgb.length; i++) {
      outRgb[i] = (rgbA[i] + rgbB[i]) >> 1;
    }
    buffers.onionSkin = await sharp(outRgb, { raw: { width: w, height: h, channels: 3 } })
      .png({ compressionLevel: 6 })
      .toBuffer();
  }

  if (requestedOutputs.includes("diffHeatmap")) {
    const outRgb = Buffer.alloc(w * h * 3);
    for (let p = 0, j = 0; p < totalPixels; p++, j += 3) {
      const intensity = diffMask[p];
      if (intensity === 0) {
        const base = Math.round(lumaB[p] * 0.35);
        outRgb[j] = base;
        outRgb[j + 1] = base;
        outRgb[j + 2] = base;
      } else {
        // Heat ramp: yellow (low diff) -> orange -> bright crimson (high diff)
        const t = intensity / 255;
        outRgb[j] = 255;
        outRgb[j + 1] = Math.round(220 * (1 - t * 0.85));
        outRgb[j + 2] = Math.round(40 * (1 - t));
      }
    }
    for (const hs of hotspots) {
      drawBoxOutlineRgb(outRgb, w, h, hs.rect, [0, 230, 255], 2);
    }
    buffers.diffHeatmap = await sharp(outRgb, { raw: { width: w, height: h, channels: 3 } })
      .png({ compressionLevel: 6 })
      .toBuffer();
  }

  const diagnosis: string[] = [
    `[${verdict.toUpperCase()}] aligned=${w}x${h} (${alignMode}, coords=aligned_canvas_px, canvasToActual=${canvasToActualPx.x}x/${canvasToActualPx.y}x), edgeSimilarity=${(edgeSimilarity * 100).toFixed(1)}%, structuralSimilarity=${(structuralSimilarity * 100).toFixed(1)}%, colorDelta=${(colorDelta * 100).toFixed(1)}%, pixelDiff=${(pixelDiffRatio * 100).toFixed(1)}%`,
  ];
  if (aspectRatioMismatch) {
    diagnosis.push(
      `aspect_ratio_mismatch: design=${designDec.croppedWidth}x${designDec.croppedHeight} vs actual=${actualDec.croppedWidth}x${actualDec.croppedHeight} (scaleX=${scaleFactor.x}x, scaleY=${scaleFactor.y}x, aspectDelta=${(aspectRatioDelta * 100).toFixed(1)}%) — 宽高比不一致，请核查容器宽高塌陷/裁切范围或改用 pad_top_left 对齐`,
    );
  } else if (aspectRatioDelta >= 0.03) {
    diagnosis.push(
      `aspect_ratio_drift: design=${designDec.croppedWidth}x${designDec.croppedHeight} vs actual=${actualDec.croppedWidth}x${actualDec.croppedHeight} (scaleX=${scaleFactor.x}x, scaleY=${scaleFactor.y}x, aspectDelta=${(aspectRatioDelta * 100).toFixed(1)}%) — 存在轻度宽高比偏差（≥3%），已降级避免拉伸假匹配`,
    );
  }
  if (Math.abs(estimatedShift.dx) >= 2 || Math.abs(estimatedShift.dy) >= 2) {
    diagnosis.push(`global_shift: dx=${estimatedShift.dx > 0 ? "+" : ""}${estimatedShift.dx}px, dy=${estimatedShift.dy > 0 ? "+" : ""}${estimatedShift.dy}px (confidence=${estimatedShift.confidence})`);
  }
  for (const hs of hotspots) {
    diagnosis.push(`hotspot#${hs.rank} @(${hs.rect.x},${hs.rect.y} ${hs.rect.width}x${hs.rect.height}): ${hs.diagnosis}`);
  }
  for (const rm of regionMetrics) {
    diagnosis.push(`region[${rm.name}] @(${rm.rect.x},${rm.rect.y} ${rm.rect.width}x${rm.rect.height}): edge=${(rm.edgeSimilarity * 100).toFixed(1)}%, ssim=${(rm.structuralSimilarity * 100).toFixed(1)}%, colorDelta=${(rm.colorDelta * 100).toFixed(1)}%, shift=(${rm.estimatedShift.dx},${rm.estimatedShift.dy})`);
  }

  return { metrics, hotspots, regionMetrics, diagnosis, buffers };
}
