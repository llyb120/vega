import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import sharp from "sharp";
import {
  PIXEL_AVATAR_COLORS,
  PIXEL_AVATAR_ROLES,
  BASE_PIXEL_AVATAR_ROLES,
} from "../shared/employee-avatars";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const PUBLIC_DIR = resolve(REPO_ROOT, "web", "public");
const MANGA_MANIFEST_PATH = resolve(PUBLIC_DIR, "avatars", "manga", "manifest.json");

function resolveMangaPath(entry: unknown, label: string): string {
  const src = typeof entry === "string" ? entry : (entry as any)?.src;
  assert.equal(typeof src, "string", `${label}: expected string path or { src }`);
  assert.ok(
    src.startsWith("/avatars/manga/") && src.endsWith(".webp"),
    `${label}: path must be under /avatars/manga/ and end with .webp, got "${src}"`,
  );
  return resolve(PUBLIC_DIR, src.replace(/^\/+/, ""));
}

function loadJson(filePath: string): Record<string, any> {
  assert.equal(existsSync(filePath), true, `Expected manifest at ${filePath}`);
  const parsed = JSON.parse(readFileSync(filePath, "utf8"));
  assert.equal(typeof parsed, "object");
  assert.ok(parsed !== null);
  return parsed;
}

function relLum(rgb: readonly [number, number, number]): number {
  return (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
}

function rgbDist(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  const dr = a[0] - b[0];
  const dg = a[1] - b[1];
  const db = a[2] - b[2];
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

test("manga avatar manifest.json and bundled MANGA_AVATAR_MANIFEST cover all 80 roles with portrait, anim, and mask paths", async () => {
  const manifest = loadJson(MANGA_MANIFEST_PATH);
  const { MANGA_AVATAR_MANIFEST } = await import("../web/src/manga-avatar-manifest.js");
  assert.deepEqual(
    MANGA_AVATAR_MANIFEST,
    manifest,
    "bundled web/src/manga-avatar-manifest.js must match web/public/avatars/manga/manifest.json exactly",
  );
  assert.ok(Number.isInteger(manifest.version) && manifest.version >= 1, `Invalid manifest version: ${manifest.version}`);
  assert.equal(manifest.portraitSize, 256, `portraitSize must be 256, got ${manifest.portraitSize}`);
  assert.equal(manifest.animCols, 4, `animCols must be 4, got ${manifest.animCols}`);
  assert.equal(manifest.animRows, 3, `animRows must be 3, got ${manifest.animRows}`);
  assert.equal(manifest.cellSize, 192, `cellSize must be 192, got ${manifest.cellSize}`);
  assert.equal(typeof manifest.roles, "object", "manifest.roles missing");

  const expectedRoleIds = PIXEL_AVATAR_ROLES.map((r) => r.id);
  const manifestRoleIds = Object.keys(manifest.roles);
  assert.deepEqual(
    [...manifestRoleIds].sort(),
    [...expectedRoleIds].sort(),
    "manifest.roles must match the 80 canonical PIXEL_AVATAR_ROLES exactly",
  );

  const version = createHash("sha256");
  for (const roleId of manifestRoleIds) {
    const entry = manifest.roles[roleId];
    assert.ok(entry, `manifest.roles.${roleId} missing`);
    for (const key of ["portrait", "portraitMask", "anim", "animMask"]) {
      const path = resolveMangaPath(entry[key], `${roleId}.${key}`);
      version.update(basename(path) + "\0").update(readFileSync(path));
    }
  }
  assert.equal(manifest.assetVersion, version.digest("hex").slice(0, 8), "regenerate the avatar manifest when art or masks change");
});

test("all 20 manga roles' portrait/anim WebPs and masks exist on disk with valid dimensions, clean alpha, non-blank cells, non-empty garment masks, and zero #FF00FF magenta leaks", async () => {
  const manifest = loadJson(MANGA_MANIFEST_PATH);
  const portraitSize: number = manifest.portraitSize;
  const animCols: number = manifest.animCols;
  const animRows: number = manifest.animRows;
  const cellSize: number = manifest.cellSize;
  const animW = animCols * cellSize;
  const animH = animRows * cellSize;

  for (const role of BASE_PIXEL_AVATAR_ROLES) {
    const entry = manifest.roles[role.id];
    const portraitPath = resolveMangaPath(entry.portrait, `${role.id}.portrait`);
    const portraitMaskPath = resolveMangaPath(entry.portraitMask, `${role.id}.portraitMask`);
    const animPath = resolveMangaPath(entry.anim, `${role.id}.anim`);
    const animMaskPath = resolveMangaPath(entry.animMask, `${role.id}.animMask`);

    for (const [tag, filePath] of [
      ["portrait", portraitPath],
      ["portraitMask", portraitMaskPath],
      ["anim", animPath],
      ["animMask", animMaskPath],
    ] as const) {
      assert.equal(existsSync(filePath), true, `${role.id}:${tag} missing at ${filePath}`);
      const st = statSync(filePath);
      assert.ok(st.size > 128, `${role.id}:${tag} unexpectedly tiny (${st.size} bytes)`);
    }

    // 1. Validate portrait + portraitMask (256x256)
    const pMeta = await sharp(portraitPath).metadata();
    const pmMeta = await sharp(portraitMaskPath).metadata();
    assert.equal(pMeta.format, "webp", `${role.id}:portrait must be webp`);
    assert.equal(pmMeta.format, "webp", `${role.id}:portraitMask must be webp`);
    assert.equal(pMeta.width, portraitSize, `${role.id}:portrait width mismatch`);
    assert.equal(pMeta.height, portraitSize, `${role.id}:portrait height mismatch`);
    assert.equal(pMeta.hasAlpha, true, `${role.id}:portrait must have alpha channel`);
    assert.equal(pmMeta.width, portraitSize, `${role.id}:portraitMask width mismatch`);
    assert.equal(pmMeta.height, portraitSize, `${role.id}:portraitMask height mismatch`);

    const pBuf = await sharp(portraitPath).ensureAlpha().raw().toBuffer();
    const pmBuf = await sharp(portraitMaskPath).ensureAlpha().raw().toBuffer();
    const pTotal = portraitSize * portraitSize;

    let pTransparent = 0;
    let pOpaque = 0;
    let pMagentaLeak = 0;
    let pMaskedOpaque = 0;
    let pResidualCyanInMask = 0;
    let pDarkInkOpaque = 0;
    let pDarkInkMasked = 0;

    for (let i = 0; i < pBuf.length; i += 4) {
      const r = pBuf[i];
      const g = pBuf[i + 1];
      const b = pBuf[i + 2];
      const a = pBuf[i + 3];
      const m = Math.max(pmBuf[i], pmBuf[i + 1]);
      if (a < 20) pTransparent++;
      if (a >= 180) {
        pOpaque++;
        if (r >= 225 && g <= 45 && b >= 225) pMagentaLeak++;
        const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
        if (lum < 0.16) {
          pDarkInkOpaque++;
          if (m >= 160) pDarkInkMasked++;
        }
        if (m >= 128) {
          pMaskedOpaque++;
          // Verify masked fabric pixels were neutralized (no vivid cyan chroma left behind)
          const maxC = Math.max(r, g, b);
          const minC = Math.min(r, g, b);
          if (maxC - minC > 55 && g > r + 40 && b > r + 40) {
            pResidualCyanInMask++;
          }
        }
      }
    }

    assert.ok(pOpaque > pTotal * 0.08, `${role.id}:portrait looks blank/empty (${pOpaque}/${pTotal} opaque)`);
    assert.ok(pTransparent > pTotal * 0.05, `${role.id}:portrait missing transparent background (${pTransparent}/${pTotal})`);
    assert.ok(
      pMagentaLeak <= 8 || pMagentaLeak / Math.max(1, pOpaque) < 0.001,
      `${role.id}:portrait has ${pMagentaLeak} opaque #FF00FF magenta leak pixels`,
    );

    const pMaskRatio = pMaskedOpaque / Math.max(1, pOpaque);
    assert.ok(
      pMaskRatio >= 0.015,
      `${role.id}:portraitMask coverage too low (${(pMaskRatio * 100).toFixed(2)}% of opaque pixels)`,
    );
    assert.ok(
      pMaskRatio <= 0.85,
      `${role.id}:portraitMask coverage suspiciously high (${(pMaskRatio * 100).toFixed(2)}% — may include skin/hair)`,
    );
    assert.ok(
      pResidualCyanInMask / Math.max(1, pMaskedOpaque) < 0.02,
      `${role.id}:portrait still has ${pResidualCyanInMask}/${pMaskedOpaque} un-neutralized cyan pixels inside mask`,
    );
    if (pDarkInkOpaque >= 50) {
      const inkMaskLeak = pDarkInkMasked / pDarkInkOpaque;
      assert.ok(
        inkMaskLeak < 0.12,
        `${role.id}:portraitMask leaks heavily onto dark ink outlines (${(inkMaskLeak * 100).toFixed(1)}%)`,
      );
    }

    // 2. Validate 4x3 anim + animMask (768x576)
    const aMeta = await sharp(animPath).metadata();
    const amMeta = await sharp(animMaskPath).metadata();
    assert.equal(aMeta.format, "webp", `${role.id}:anim must be webp`);
    assert.equal(amMeta.format, "webp", `${role.id}:animMask must be webp`);
    assert.equal(aMeta.width, animW, `${role.id}:anim width mismatch (${aMeta.width} !== ${animW})`);
    assert.equal(aMeta.height, animH, `${role.id}:anim height mismatch (${aMeta.height} !== ${animH})`);
    assert.equal(aMeta.hasAlpha, true, `${role.id}:anim must have alpha channel`);
    assert.equal(amMeta.width, animW, `${role.id}:animMask width mismatch`);
    assert.equal(amMeta.height, animH, `${role.id}:animMask height mismatch`);

    const aBuf = await sharp(animPath).ensureAlpha().raw().toBuffer();
    const amBuf = await sharp(animMaskPath).ensureAlpha().raw().toBuffer();
    const cellPixels = cellSize * cellSize;
    let aOpaqueTotal = 0;
    let aMagentaTotal = 0;

    for (let row = 0; row < animRows; row++) {
      for (let col = 0; col < animCols; col++) {
        let cellOpaque = 0;
        let cellMasked = 0;
        const x0 = col * cellSize;
        const y0 = row * cellSize;
        for (let dy = 0; dy < cellSize; dy++) {
          const rowOff = ((y0 + dy) * animW + x0) * 4;
          for (let dx = 0; dx < cellSize; dx++) {
            const idx = rowOff + dx * 4;
            const r = aBuf[idx];
            const g = aBuf[idx + 1];
            const b = aBuf[idx + 2];
            const a = aBuf[idx + 3];
            if (a >= 128) {
              cellOpaque++;
              aOpaqueTotal++;
              if (r >= 225 && g <= 45 && b >= 225) aMagentaTotal++;
              if (Math.max(amBuf[idx], amBuf[idx + 1]) >= 96) cellMasked++;
            }
          }
        }
        assert.ok(
          cellOpaque >= cellPixels * 0.03,
          `${role.id}:anim cell (${col},${row}) appears blank (${cellOpaque}/${cellPixels} opaque)`,
        );
        assert.ok(
          cellMasked >= Math.max(20, cellOpaque * 0.008),
          `${role.id}:animMask cell (${col},${row}) has empty garment mask (${cellMasked}/${cellOpaque})`,
        );
      }
    }

    assert.ok(
      aMagentaTotal <= 24 || aMagentaTotal / Math.max(1, aOpaqueTotal) < 0.001,
      `${role.id}:anim has ${aMagentaTotal} opaque #FF00FF magenta leak pixels`,
    );
  }
});

test("all 60 recovered citizens retain original portraits and real 192px cells / 256px masks with the production recolorer",async()=>{
  const manifest=loadJson(MANGA_MANIFEST_PATH);
  const {recolorImageDataWithMask}=await import("../web/src/avatar-recolor.js");
  for(const role of PIXEL_AVATAR_ROLES.slice(BASE_PIXEL_AVATAR_ROLES.length)){
    const entry=manifest.roles[role.id];
    const cellSize=192,maskSize=256,animWidth=cellSize*4,animHeight=cellSize*3;
    assert.equal(entry.cellSize,cellSize);
    assert.equal(entry.portraitMaskSize,maskSize);
    const images=Object.fromEntries(["portrait","portraitMask","anim","animMask"].map(key=>[key,resolveMangaPath(entry[key],role.id+"."+key)]));
    for(const [key,w,h] of [["portrait",256,256],["portraitMask",maskSize,maskSize],["anim",animWidth,animHeight],["animMask",animWidth,animHeight]] as const){
      const meta=await sharp(images[key]).metadata();
      assert.deepEqual([meta.format,meta.width,meta.height],["webp",w,h],role.id+":"+key);
      if(key==="portrait" || key==="anim") assert.equal(meta.hasAlpha,true);
    }
    const portrait=new Uint8ClampedArray(await sharp(images.portrait).ensureAlpha().raw().toBuffer());
    const pm=new Uint8ClampedArray(await sharp(images.portraitMask).ensureAlpha().raw().toBuffer());
    let opaque=0,transparent=0,mask=0,ink=0,inkMasked=0;
    for(let i=0;i<portrait.length;i+=4){
      if(portrait[i+3]<20) transparent++;
      if(portrait[i+3]<180) continue;
      opaque++;
      const isMasked=Math.max(pm[i],pm[i+1])>=128;
      if(isMasked) mask++;
      const dark=(0.2126*portrait[i]+0.7152*portrait[i+1]+0.0722*portrait[i+2])/255<0.16;
      if(dark){ink++;if(isMasked) inkMasked++;}
      assert(!(portrait[i]>=225&&portrait[i+1]<=45&&portrait[i+2]>=225),role.id+" portrait magenta leak");
    }
    assert(opaque>=256*256*0.08 && transparent>=256*256*0.05, role.id+" portrait not blank and alpha intact");
    assert(mask/opaque>=0.015 && mask/opaque<=0.85,role.id+" meaningful garment mask");
    if(ink>=50) assert(inkMasked/ink<0.12,role.id+" preserve dark ink");
    // The recovered full portrait is already colored, not a fabricated neutral master.
    // Apply the real recolorer and confirm all 12 distinguishable colors, untouched
    // alpha and unmasked pixels; do not label a preview mask as a 256px original.
    const colors=new Set<string>();
    for(const color of PIXEL_AVATAR_COLORS){
      const copy=recolorImageDataWithMask(portrait,pm,color.hex);
      for(let i=0;i<copy.length;i+=4){
        assert.equal(copy[i+3],portrait[i+3]);
        if(Math.max(pm[i],pm[i+1])===0){
          assert(copy[i]===portrait[i]&&copy[i+1]===portrait[i+1]&&copy[i+2]===portrait[i+2],role.id+" unmasked stays exact");
        }
      }
      colors.add(createHash("sha256").update(copy).digest("hex"));
    }
    assert.equal(colors.size,12,role.id+" actual 12 colors distinct");
    const anim=await sharp(images.anim).ensureAlpha().raw().toBuffer();
    const am=await sharp(images.animMask).ensureAlpha().raw().toBuffer();
    for(let y=0;y<animHeight;y+=cellSize) for(let x=0;x<animWidth;x+=cellSize){
      let visible=0,garment=0;
      for(let yy=y;yy<y+cellSize;yy++) for(let xx=x;xx<x+cellSize;xx++){
        const n=(yy*animWidth+xx)*4;
        if(anim[n+3]<128)continue;
        visible++;
        if(Math.max(am[n],am[n+1])>=96)garment++;
        assert(!(anim[n]>=225&&anim[n+1]<=45&&anim[n+2]>=225),role.id+" frame magenta leak");
      }
      assert(visible>=cellSize*cellSize*.03 && garment>=Math.max(20, visible*.008),role.id+" frame and garment are present "+x+","+y);
    }
  }
});

test("avatar-recolor.js cel-ramp math preserves skin, #2d2226 ink, and alpha bit-exact while producing 12 distinct outfit colors", async () => {
  const recolorMod = await import("../web/src/avatar-recolor.js");
  assert.equal(typeof recolorMod.buildAnimeColorRamp, "function");
  assert.equal(typeof recolorMod.recolorImageDataWithMask, "function");
  assert.equal(typeof recolorMod.recolorCanvasWithMask, "function");

  // 1. Validate 3-stop anime color ramps for all 12 canonical colors
  for (const color of PIXEL_AVATAR_COLORS) {
    const ramp = recolorMod.buildAnimeColorRamp(color.hex);
    assert.ok(ramp && Array.isArray(ramp.shadow) && Array.isArray(ramp.mid) && Array.isArray(ramp.hi), `${color.id} ramp shape`);
    for (const stop of [ramp.shadow, ramp.mid, ramp.hi]) {
      assert.equal(stop.length, 3);
      for (const ch of stop) {
        assert.ok(Number.isFinite(ch) && ch >= 0 && ch <= 255, `${color.id} channel out of bounds: ${ch}`);
      }
    }
    assert.ok(
      relLum(ramp.shadow) < relLum(ramp.mid) && relLum(ramp.mid) < relLum(ramp.hi),
      `${color.id} cel ramp must strictly ascend in luminance (shadow < mid < hi)`,
    );
    if (color.id === "black") {
      // Near-black must stay visibly above #2d2226 ink in mid/highlight so folds don't crush!
      assert.ok(relLum(ramp.mid) > 0.04 && relLum(ramp.hi) > 0.10, "black ramp must lift mid/hi so cel folds remain readable");
    }
  }

  // 2. Synthetic 7-pixel RGBA test buffer:
  //   0: warm skin (#ffe0c4, a=255) -> mask=0
  //   1: dark espresso ink (#2d2226, a=255) -> mask=0
  //   2: transparent bg (0,0,0, a=0) -> mask=0
  //   3: white shirt (#fbf8f3, a=255) -> mask=0
  //   4: garment shadow (88,88,88, a=255) -> mask=255
  //   5: garment midtone (158,158,158, a=255) -> mask=255
  //   6: garment highlight (224,224,224, a=255) -> mask=255
  const baseTemplate = new Uint8ClampedArray([
    255, 224, 196, 255,
    45, 34, 38, 255,
    0, 0, 0, 0,
    251, 248, 243, 255,
    88, 88, 88, 255,
    158, 158, 158, 255,
    224, 224, 224, 255,
  ]);
  const maskPixels = new Uint8ClampedArray([
    0, 0, 0, 255,
    0, 0, 0, 255,
    0, 0, 0, 255,
    0, 0, 0, 255,
    255, 255, 255, 255,
    255, 255, 255, 255,
    255, 255, 255, 255,
  ]);

  const midOutputs: Array<{ id: string; rgb: [number, number, number] }> = [];

  for (const color of PIXEL_AVATAR_COLORS) {
    const baseCopy = new Uint8ClampedArray(baseTemplate);
    const returned = recolorMod.recolorImageDataWithMask(baseCopy, maskPixels, color.hex);
    const out: Uint8ClampedArray = returned instanceof Uint8ClampedArray ? returned : baseCopy;

    // Unmasked pixels 0..3 MUST be bit-exact untouched!
    for (let px = 0; px < 4; px++) {
      const o = px * 4;
      assert.deepEqual(
        [out[o], out[o + 1], out[o + 2], out[o + 3]],
        [baseTemplate[o], baseTemplate[o + 1], baseTemplate[o + 2], baseTemplate[o + 3]],
        `${color.id}: unmasked pixel #${px} was mutated`,
      );
    }

    // Alpha untouched for masked pixels too
    for (let px = 4; px < 7; px++) {
      assert.equal(out[px * 4 + 3], 255, `${color.id}: alpha mutated on pixel #${px}`);
    }

    const sh: [number, number, number] = [out[16], out[17], out[18]];
    const md: [number, number, number] = [out[20], out[21], out[22]];
    const hi: [number, number, number] = [out[24], out[25], out[26]];
    assert.ok(
      relLum(sh) < relLum(md) && relLum(md) < relLum(hi),
      `${color.id}: cel fold luminance hierarchy broken (${sh} -> ${md} -> ${hi})`,
    );
    midOutputs.push({ id: color.id, rgb: md });
  }

  // Verify ALL 12 colors are clearly visually distinct from every other color
  for (let i = 0; i < midOutputs.length; i++) {
    for (let j = i + 1; j < midOutputs.length; j++) {
      const d = rgbDist(midOutputs[i].rgb, midOutputs[j].rgb);
      assert.ok(
        d >= 18,
        `Recolored outfits for "${midOutputs[i].id}" (${midOutputs[i].rgb}) and "${midOutputs[j].id}" (${midOutputs[j].rgb}) are too similar (dist=${d.toFixed(1)})`,
      );
    }
  }

  // 3. Real asset recolor check on coder portrait across all 12 colors
  const manifest = loadJson(MANGA_MANIFEST_PATH);
  const coderBase = await sharp(resolveMangaPath(manifest.roles.coder.portrait, "coder.portrait")).ensureAlpha().raw().toBuffer();
  const coderMask = await sharp(resolveMangaPath(manifest.roles.coder.portraitMask, "coder.portraitMask")).ensureAlpha().raw().toBuffer();
  const realAvgs: Array<{ id: string; rgb: [number, number, number] }> = [];

  for (const color of PIXEL_AVATAR_COLORS) {
    const work = new Uint8ClampedArray(coderBase);
    const mask = new Uint8ClampedArray(coderMask);
    const res = recolorMod.recolorImageDataWithMask(work, mask, color.hex);
    const out: Uint8ClampedArray = res instanceof Uint8ClampedArray ? res : work;

    let sumR = 0, sumG = 0, sumB = 0, cnt = 0;
    for (let i = 0; i < out.length; i += 4) {
      const m = Math.max(mask[i], mask[i + 1]);
      if (m === 0) {
        assert.equal(out[i], coderBase[i], `coder:${color.id} unmasked R changed`);
        assert.equal(out[i + 1], coderBase[i + 1], `coder:${color.id} unmasked G changed`);
        assert.equal(out[i + 2], coderBase[i + 2], `coder:${color.id} unmasked B changed`);
        assert.equal(out[i + 3], coderBase[i + 3], `coder:${color.id} unmasked A changed`);
      } else if (m >= 200 && coderBase[i + 3] >= 200) {
        sumR += out[i];
        sumG += out[i + 1];
        sumB += out[i + 2];
        cnt++;
      }
    }
    assert.ok(cnt > 100, `coder:${color.id} expected >100 solid masked pixels, got ${cnt}`);
    realAvgs.push({ id: color.id, rgb: [sumR / cnt, sumG / cnt, sumB / cnt] });
  }
  for (let i = 0; i < realAvgs.length; i++) {
    for (let j = i + 1; j < realAvgs.length; j++) {
      const d = rgbDist(realAvgs[i].rgb, realAvgs[j].rgb);
      assert.ok(
        d >= 16,
        `Real coder portrait recolor "${realAvgs[i].id}" vs "${realAvgs[j].id}" too close (dist=${d.toFixed(1)})`,
      );
    }
  }
});

test("avatar-assets.js loads safely in Node without DOM/Image and exposes expected API", async () => {
  const mod = await import("../web/src/avatar-assets.js");
  assert.equal(typeof mod.initMangaAvatarAssets, "function");
  assert.equal(typeof mod.getMangaAvatarManifest, "function");
  assert.equal(typeof mod.getMangaPortraitPair, "function");
  assert.equal(typeof mod.getMangaAnimPair, "function");
  assert.equal(typeof mod.getTintedMangaPortraitCanvas, "function");
  assert.equal(typeof mod.getTintedMangaPortraitUrl, "function");
  assert.equal(typeof mod.getTintedMangaAnimCanvas, "function");
  assert.equal(typeof mod.hasMangaAvatarReady, "function");

  const unsub = mod.initMangaAvatarAssets(() => {});
  if (typeof unsub === "function") unsub();
  assert.ok(mod.getMangaAvatarManifest()?.roles?.coder, "inlined MANGA_AVATAR_MANIFEST is synchronously available");
  assert.equal(mod.getMangaPortraitPair("coder"), null);
  assert.equal(mod.getMangaAnimPair("coder"), null);
  assert.equal(mod.hasMangaAvatarReady("coder"), false);
  assert.equal(mod.hasMangaAnimReady("coder"), false);
});

test("avatar-assets.js eliminates the 81-file preload storm: zero manifest fetch, zero eager portraits/anims, strictly on-demand loading", async () => {
  const mod = await import("../web/src/avatar-assets.js");
  const origImage = (globalThis as any).Image;
  const origFetch = (globalThis as any).fetch;
  let fetchCalls = 0;

  const requestedUrls: string[] = [];
  const pending: Array<{ src: string; resolve: () => void }> = [];

  class FakeAvatarImage {
    _src = "";
    decoding = "auto";
    fetchPriority = "auto";
    naturalWidth = 0;
    naturalHeight = 0;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    get src() { return this._src; }
    set src(val: string) {
      this._src = val;
      requestedUrls.push(val);
      pending.push({
        src: val,
        resolve: () => {
          this.naturalWidth = val.includes("_anim") ? 768 : 256;
          this.naturalHeight = val.includes("_anim") ? 576 : 256;
          this.onload?.();
        },
      });
    }
  }

  try {
    mod._resetMangaAvatarAssetsForTests();
    (globalThis as any).Image = FakeAvatarImage;
    (globalThis as any).fetch = () => {
      fetchCalls++;
      throw new Error("manifest.json fetch must never be called");
    };

    const unsub = mod.initMangaAvatarAssets(() => {});
    // Wait past the old +120ms kickRemainingAnims timer
    await new Promise((r) => setTimeout(r, 180));

    assert.equal(fetchCalls, 0, "initMangaAvatarAssets must not fetch manifest.json");
    assert.equal(
      requestedUrls.length,
      0,
      `initMangaAvatarAssets must NOT eagerly fetch portraits or anim sheets, got ${requestedUrls.length}: ${requestedUrls.join(", ")}`,
    );

    // Pure readiness checks must NOT trigger network loads
    assert.equal(mod.hasMangaAvatarReady("coder"), false);
    assert.equal(mod.hasMangaAnimReady("coder"), false);
    assert.equal(requestedUrls.length, 0);

    // Requesting a single role's portrait loads ONLY that role's portrait + portrait_mask (no anim, no other roles!)
    mod.preloadMangaRole("coder", false);
    const version = mod.getMangaAvatarManifest().assetVersion;
    assert.ok(version, "avatar images and their masks need a shared cache version");
    const suffix = `?v=${encodeURIComponent(version)}`;
    assert.deepEqual(
      [...requestedUrls].sort(),
      ["/avatars/manga/coder_portrait.webp" + suffix, "/avatars/manga/coder_portrait_mask.webp" + suffix],
      "preloadMangaRole(role, false) must fetch ONLY that role's portrait and mask",
    );

    // Shimmer loading state preserved while in-flight
    const loadingState = mod.getMangaAvatarLoadState("coder");
    assert.equal(loadingState.loading, true);
    assert.equal(loadingState.ready, false);

    // Resolve portrait + portraitMask
    for (const item of pending.splice(0)) item.resolve();
    const readyState = mod.getMangaAvatarLoadState("coder");
    assert.equal(readyState.ready, true);
    assert.equal(readyState.loading, false);
    assert.equal(mod.hasMangaAvatarReady("coder"), true);
    assert.equal(mod.hasMangaAnimReady("coder"), false);
    assert.equal(requestedUrls.some((u) => u.includes("_anim")), false, "no anim sheets loaded before requested");

    // Requesting animated clip loads ONLY that role's anim + anim_mask strictly on demand
    assert.equal(mod.getMangaAnimPair("coder"), null);
    assert.equal(requestedUrls.length, 4);
    assert.ok(requestedUrls.includes("/avatars/manga/coder_anim.webp" + suffix));
    assert.ok(requestedUrls.includes("/avatars/manga/coder_anim_mask.webp" + suffix));
    for (const item of pending.splice(0)) item.resolve();
    assert.equal(mod.hasMangaAnimReady("coder"), true);
    assert.ok(mod.getMangaAnimPair("coder")?.baseImg);

    unsub();
  } finally {
    mod._resetMangaAvatarAssetsForTests();
    (globalThis as any).Image = origImage;
    (globalThis as any).fetch = origFetch;
  }
});

test("avatar-assets.js weak-network queue caps concurrency <= 6, prioritizes active role, never times out shimmer, and auto-retries transient errors", async () => {
  const mod = await import("../web/src/avatar-assets.js");
  const origImage = (globalThis as any).Image;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;

  const pending: Array<{ src: string; resolve: () => void; reject: () => void }> = [];
  const requestedUrls: string[] = [];
  const scheduledRetries: Array<() => void> = [];
  let maxInFlight = 0;

  class SlowFakeImage {
    _src = "";
    decoding = "auto";
    fetchPriority = "auto";
    naturalWidth = 0;
    naturalHeight = 0;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    get src() { return this._src; }
    set src(val: string) {
      this._src = val;
      requestedUrls.push(val);
      const entry = {
        src: val,
        resolve: () => {
          const idx = pending.indexOf(entry);
          if (idx >= 0) pending.splice(idx, 1);
          this.naturalWidth = val.includes("_anim") ? 768 : 256;
          this.naturalHeight = val.includes("_anim") ? 576 : 256;
          this.onload?.();
        },
        reject: () => {
          const idx = pending.indexOf(entry);
          if (idx >= 0) pending.splice(idx, 1);
          this.onerror?.();
        },
      };
      pending.push(entry);
      if (pending.length > maxInFlight) maxInFlight = pending.length;
    }
  }

  try {
    mod._resetMangaAvatarAssetsForTests();
    (globalThis as any).Image = SlowFakeImage;
    (globalThis as any).setTimeout = ((fn: () => void) => {
      scheduledRetries.push(fn);
      return scheduledRetries.length;
    }) as any;
    (globalThis as any).clearTimeout = (() => {}) as any;

    // 1) Mounting all 20 picker roles at once caps concurrent fetches <= 6 (3 portrait+mask pairs)
    for (const role of PIXEL_AVATAR_ROLES) {
      mod.preloadMangaRole(role.id, false);
    }
    assert.ok(maxInFlight <= 6 && maxInFlight > 0, `in-flight image fetches must cap at <= 6 (got ${maxInFlight})`);

    // Promoting an unstarted role (e.g. clicking ninja while queued) jumps it ahead of remaining queued roles
    mod.preloadMangaRole("ninja", true);
    const firstItem = pending[0];
    assert.ok(firstItem, "at least one request in flight");

    // 2) Transient failure on slow network keeps loading=true, failed=false, timedOut=false and retries with _r=1
    const failingRole = firstItem.src.split("/").pop()!.split("_")[0];
    firstItem.reject();
    const midRetryState = mod.getMangaAvatarLoadState(failingRole);
    assert.equal(midRetryState.loading, true, "transient error must stay in loading/shimmer state during retry");
    assert.equal(midRetryState.failed, false);
    assert.equal(midRetryState.timedOut, false);
    assert.equal(scheduledRetries.length, 1, "transient failure schedules automatic retry");

    // Pump next slot -> promoted ninja starts immediately ahead of unpromoted roles!
    assert.ok(
      requestedUrls.some((u) => u.includes("ninja_portrait.webp")),
      "promoted ninja role must jump ahead of queued grid cards",
    );

    // Trigger scheduled retry and let it succeed
    const retryFn = scheduledRetries.shift()!;
    retryFn();
    // Drain all pending items until queue clears
    let safety = 0;
    while ((pending.length > 0 || scheduledRetries.length > 0) && safety++ < 200) {
      while (scheduledRetries.length > 0) scheduledRetries.shift()!();
      while (pending.length > 0) pending[0].resolve();
    }
    assert.ok(
      requestedUrls.some((u) => u.includes("_r=1")),
      "retry request appends _r=1 cache-buster",
    );
    assert.equal(mod.hasMangaAvatarReady(failingRole), true, "retried role recovers cleanly once retry succeeds");
    assert.equal(mod.hasMangaAvatarReady("ninja"), true);
    assert.equal(mod.hasMangaAnimReady("ninja"), true);
    assert.ok(maxInFlight <= 6, `max concurrent fetches never exceeded 6 (got ${maxInFlight})`);

    // 3) Exhausting all retries marks failed=true, and re-calling preloadMangaRole recovers cleanly
    mod._resetMangaAvatarAssetsForTests();
    requestedUrls.length = 0;
    pending.length = 0;
    scheduledRetries.length = 0;
    mod.preloadMangaRole("doctor", false);
    // Fail initial attempt + all 3 retries for doctor_portrait.webp
    for (let attempt = 0; attempt < 4; attempt++) {
      const target = pending.find((p) => p.src.includes("doctor_portrait.webp"));
      assert.ok(target, `doctor_portrait attempt ${attempt} should be queued`);
      target.reject();
      while (scheduledRetries.length > 0) scheduledRetries.shift()!();
    }
    const exhaustedState = mod.getMangaAvatarLoadState("doctor");
    assert.equal(exhaustedState.failed, true, "exhausted retries report failed=true");
    assert.equal(exhaustedState.loading, false);

    // Re-requesting doctor resets failed state and succeeds when network returns
    mod.preloadMangaRole("doctor", false);
    assert.equal(mod.getMangaAvatarLoadState("doctor").loading, true, "re-preloading failed role re-enters loading state");
    while (pending.length > 0) pending[0].resolve();
    assert.equal(mod.hasMangaAvatarReady("doctor"), true, "role recovers after subsequent preload");
  } finally {
    mod._resetMangaAvatarAssetsForTests();
    (globalThis as any).Image = origImage;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});
