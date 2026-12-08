// Procedural A+B Hybrid Oversized 3D Office Floorplate & Full-Bleed Exterior Builder.
//
// Renders a continuous ~80m x 68m modern creative-HQ floorplate surrounding the active
// L-shaped Vega Studio so the camera NEVER exposes bare skyDome void at any allowed
// zoom/pan/orbit/aspect ratio, while keeping NPCs and raycasting strictly inside the
// active inner studio.
//
// Visual & Performance Guarantees:
//   - 3 deterministic A+B modes (`interior`, `north_edge`, `nw_corner`) from `office-outer-plan.js`
//   - Strict foreground occlusion cap (`y <= 1.15m`) across South, East & SE L-notch wings
//   - Zero floating plinth: seamless floorplate joined by flush brushed-brass perimeter seam
//   - Outer floor & decor use `castShadow = false`, `receiveShadow = false` + batched contact shadows
//     so `sunLight`'s crisp 1024x1024 active shadow frustum never clips across an ugly seam
//   - 0 extra PointLights: cozy night depth via dimmed instanced screens + warmGlowTex radial pools
//   - ~8-14 total draw calls (InstancedMesh + vertex-color batcher); 100% disposed via `room.bag`.

import * as THREE from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

export const OUTER_WORLD_BOUNDS = Object.freeze({
  // Continuous rendered indoor floorplate extent (80m x 68m)
  renderMinX: -40.0,
  renderMaxX: 40.0,
  renderMinZ: -38.0,
  renderMaxZ: 30.0,
  // Strict camera ground-frustum clamp bounds (72m x 60m, 4m safety skirt inside rendered shell)
  clampMinX: -36.0,
  clampMaxX: 36.0,
  clampMinZ: -34.0,
  clampMaxZ: 26.0,
  // Inner active target focus box (keeps user anchored to active main + east annex; leaves +0.65m drawer offset room)
  panMinX: -7.5,
  panMaxX: 11.5,
  panMinZ: -4.0,
  panMaxZ: 4.0,
  panMinY: 0.42,
  panMaxY: 0.92,
});

// ============================================================================
// Pure Math, Color & Geometry Utilities (Self-Contained, Zero Side Effects)
// ============================================================================

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function makeRng(seed) {
  let s = (seed >>> 0) || 1337;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hexToRgb(hex, fallback = { r: 210, g: 196, b: 175 }) {
  if (typeof hex !== "string" || !/^#[0-9a-fA-F]{6}$/.test(hex)) return fallback;
  const n = parseInt(hex.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function rgbHex(r, g, b) {
  const cr = clamp(Math.round(r), 0, 255).toString(16).padStart(2, "0");
  const cg = clamp(Math.round(g), 0, 255).toString(16).padStart(2, "0");
  const cb = clamp(Math.round(b), 0, 255).toString(16).padStart(2, "0");
  return `#${cr}${cg}${cb}`;
}

/** Gently soften outer-wing material colors (~86% contrast/brightness) so the active core pops as hero. */
function toneOuterHex(hex, targetNeutral = "#c6beb2", mixAmt = 0.18, shadeMul = 0.92) {
  const a = hexToRgb(hex);
  const b = hexToRgb(targetNeutral);
  return rgbHex(
    lerp(a.r, b.r, mixAmt) * shadeMul,
    lerp(a.g, b.g, mixAmt) * shadeMul,
    lerp(a.b, b.b, mixAmt) * shadeMul,
  );
}

function freezeStatic(obj) {
  obj.updateMatrix();
  obj.matrixAutoUpdate = false;
  return obj;
}

function makeTrs(px = 0, py = 0, pz = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
  const m = new THREE.Matrix4();
  m.compose(
    new THREE.Vector3(px, py, pz),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz, "XYZ")),
    new THREE.Vector3(sx, sy, sz),
  );
  return m;
}

const _tmpCol = new THREE.Color();

function mergeNormalized(parts) {
  const prepared = [];
  for (const item of parts) {
    if (!item) continue;
    const raw = item.geo || item;
    const g = raw.index ? raw.toNonIndexed() : raw.clone();
    if (item.matrix) g.applyMatrix4(item.matrix);
    if (!g.attributes.normal) g.computeVertexNormals();
    if (!g.attributes.uv) {
      const count = g.attributes.position.count;
      g.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(count * 2), 2));
    }
    for (const key of Object.keys(g.attributes)) {
      if (key !== "position" && key !== "normal" && key !== "uv") g.deleteAttribute(key);
    }
    prepared.push(g);
  }
  if (!prepared.length) return null;
  const merged = mergeGeometries(prepared, false);
  for (const g of prepared) g.dispose();
  if (!merged) throw new Error("office-outer-3d: failed to merge normalized geometries");
  return merged;
}

function mergeColored(parts) {
  const prepared = [];
  for (const item of parts) {
    if (!item) continue;
    const raw = item.geo || item;
    const g = raw.index ? raw.toNonIndexed() : raw.clone();
    if (item.matrix) g.applyMatrix4(item.matrix);
    if (!g.attributes.normal) g.computeVertexNormals();
    const count = g.attributes.position.count;
    if (!g.attributes.uv) {
      g.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(count * 2), 2));
    }
    for (const key of Object.keys(g.attributes)) {
      if (key !== "position" && key !== "normal" && key !== "uv" && key !== "color") g.deleteAttribute(key);
    }
    const c = item.color?.isColor ? item.color : _tmpCol.set(item.color || "#ffffff");
    const colArr = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      colArr[i * 3] = c.r;
      colArr[i * 3 + 1] = c.g;
      colArr[i * 3 + 2] = c.b;
    }
    g.setAttribute("color", new THREE.BufferAttribute(colArr, 3));
    prepared.push(g);
  }
  if (!prepared.length) return null;
  const merged = mergeGeometries(prepared, false);
  for (const g of prepared) g.dispose();
  if (!merged) throw new Error("office-outer-3d: failed to merge colored geometries");
  return merged;
}

/** Build a world-UV planar quad on Y = planeY for crisp uniform floor/ground tiling across arbitrary rectangles. */
function makeWorldTiledQuad(x0, x1, z0, z1, planeY, tileMetersX = 6.0, tileMetersZ = 6.0) {
  const g = new THREE.BufferGeometry();
  const positions = new Float32Array([
    x0, planeY, z0,
    x0, planeY, z1,
    x1, planeY, z1,
    x0, planeY, z0,
    x1, planeY, z1,
    x1, planeY, z0,
  ]);
  const normals = new Float32Array([
    0, 1, 0,
    0, 1, 0,
    0, 1, 0,
    0, 1, 0,
    0, 1, 0,
    0, 1, 0,
  ]);
  const uvs = new Float32Array([
    x0 / tileMetersX, z0 / tileMetersZ,
    x0 / tileMetersX, z1 / tileMetersZ,
    x1 / tileMetersX, z1 / tileMetersZ,
    x0 / tileMetersX, z0 / tileMetersZ,
    x1 / tileMetersX, z1 / tileMetersZ,
    x1 / tileMetersX, z0 / tileMetersZ,
  ]);
  g.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  g.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  return g;
}

/**
 * Build a subdivided vertex-colored floor mesh with smooth radial distance dimming
 * away from the active L-shaped studio so the warm active workspace glows as the hero centerpiece.
 */
function makeRadialDimmedFloorGeo(rects, planeY, tileMeters, distToActive) {
  const parts = [];
  for (const [x0, x1, z0, z1] of rects) {
    const w = x1 - x0;
    const d = z1 - z0;
    if (w < 0.05 || d < 0.05) continue;
    const segX = Math.max(2, Math.min(14, Math.ceil(w / 4.5)));
    const segZ = Math.max(2, Math.min(14, Math.ceil(d / 4.5)));
    const triCount = segX * segZ * 2;
    const positions = new Float32Array(triCount * 9);
    const normals = new Float32Array(triCount * 9);
    const uvs = new Float32Array(triCount * 6);
    const colors = new Float32Array(triCount * 9);
    let pOff = 0;
    let uOff = 0;

    const pushVert = (vx, vz) => {
      positions[pOff] = vx;
      positions[pOff + 1] = planeY;
      positions[pOff + 2] = vz;
      normals[pOff] = 0;
      normals[pOff + 1] = 1;
      normals[pOff + 2] = 0;
      const dist = distToActive(vx, vz);
      const t = clamp(dist / 24.0, 0, 1);
      const s = t * t * (3 - 2 * t);
      const lum = lerp(0.97, 0.65, s);
      colors[pOff] = lum * lerp(1.0, 0.95, s);
      colors[pOff + 1] = lum * lerp(1.0, 0.98, s);
      colors[pOff + 2] = lum * lerp(1.0, 1.03, s);
      pOff += 3;
      uvs[uOff] = vx / tileMeters;
      uvs[uOff + 1] = vz / tileMeters;
      uOff += 2;
    };

    for (let iz = 0; iz < segZ; iz++) {
      const za = lerp(z0, z1, iz / segZ);
      const zb = lerp(z0, z1, (iz + 1) / segZ);
      for (let ix = 0; ix < segX; ix++) {
        const xa = lerp(x0, x1, ix / segX);
        const xb = lerp(x0, x1, (ix + 1) / segX);
        pushVert(xa, za);
        pushVert(xa, zb);
        pushVert(xb, zb);
        pushVert(xa, za);
        pushVert(xb, zb);
        pushVert(xb, za);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    g.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
    g.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
    g.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    parts.push(g);
  }
  if (!parts.length) return null;
  const merged = mergeGeometries(parts, false);
  for (const g of parts) g.dispose();
  return merged;
}

// ============================================================================
// Procedural Calm Cool-Stone Architectural Outer Floor Texture (Low-Contrast Backdrop)
// ============================================================================

function makeOuterFloorTexture(themeId, pal, tc, seed) {
  const S = 512;
  const c = document.createElement("canvas");
  c.width = S;
  c.height = S;
  const ctx = c.getContext("2d");

  // Calm desaturated cool-greige architectural honed limestone/micro-cement (~24% quieter than active oak!)
  const stoneHex =
    themeId === "coastal" ? "#99a4ad"
    : themeId === "kyoto" ? "#a2a198"
    : themeId === "loft" ? "#94979e"
    : "#a2a5ab";
  const base = hexToRgb(toneOuterHex(pal.floorBase || tc.floorBase || "#d1b182", stoneHex, 0.78, 0.86));
  const line = hexToRgb(toneOuterHex(stoneHex, "#6e737b", 0.45, 0.82));
  const rand = makeRng((seed ^ 0x51a7c3) >>> 0);

  ctx.fillStyle = rgbHex(base.r, base.g, base.b);
  ctx.fillRect(0, 0, S, S);

  // Calm large-format architectural stone tiles (4x4 slabs, ultra-low variance — zero busy wood planks!)
  const grid = 4;
  const step = S / grid;
  for (let r = 0; r < grid; r++) {
    for (let col = 0; col < grid; col++) {
      const tone = (rand() - 0.5) * 5.5;
      ctx.fillStyle = rgbHex(base.r + tone, base.g + tone, base.b + tone * 1.04);
      ctx.fillRect(col * step, r * step, step, step);
      ctx.strokeStyle = `rgba(${line.r},${line.g},${line.b},0.16)`;
      ctx.lineWidth = 1.1;
      ctx.strokeRect(col * step + 0.5, r * step + 0.5, step - 1, step - 1);
    }
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 4;
  return tex;
}

// ============================================================================
// Reusable Low-Poly Vertex-Colored Instanced Prop Geometries (Strict y <= 1.15m!)
// ============================================================================

function createOuterDeskPodGeo(pal, tc, neutralTone) {
  // Harmonized cool-muted architectural maquette tones (no stark dark monitor rectangles!)
  const deskTop = toneOuterHex(pal.deskTop, neutralTone, 0.56, 0.86);
  const deskEdge = toneOuterHex(pal.deskEdge, neutralTone, 0.60, 0.82);
  const legCol = toneOuterHex(pal.walnut, neutralTone, 0.68, 0.82);
  const drawer = toneOuterHex(pal.drawerBody, neutralTone, 0.60, 0.86);
  const matHex = toneOuterHex((pal.deskMats && pal.deskMats[0]) || "#737a84", neutralTone, 0.62, 0.86);
  const dividerHex = toneOuterHex(pal.rugBase || "#9a9ea4", neutralTone, 0.64, 0.88);
  const alum = "#9fa5ae";
  const softSlate = "#767d87"; // Soft tonal matte slate (barely darker than desk — never screams!)

  const topG = new RoundedBoxGeometry(1.36, 0.052, 0.56, 1, 0.016);
  const legG = new THREE.BoxGeometry(0.042, 0.72, 0.042);
  const strutG = new THREE.BoxGeometry(1.16, 0.032, 0.028);
  const pedG = new THREE.BoxGeometry(0.28, 0.50, 0.40);
  const matG = new THREE.BoxGeometry(0.68, 0.008, 0.28);
  const kbG = new THREE.BoxGeometry(0.34, 0.016, 0.12);
  const monBaseG = new THREE.BoxGeometry(0.22, 0.014, 0.14);
  const monNeckG = new THREE.BoxGeometry(0.055, 0.16, 0.028);
  // Monitor center y=0.96, h=0.31 -> top = 1.115m (strictly <= 1.15m!)
  const monBezelG = new THREE.BoxGeometry(0.64, 0.30, 0.024);
  // Low acoustic modesty panel at rear of desk: center y=0.90, h=0.30 -> top = 1.05m (<= 1.15m!)
  const divG = new THREE.BoxGeometry(1.32, 0.30, 0.024);

  const merged = mergeColored([
    { geo: topG, color: deskTop, matrix: makeTrs(0, 0.742, 0) },
    { geo: legG, color: legCol, matrix: makeTrs(-0.60, 0.36, -0.22) },
    { geo: legG, color: legCol, matrix: makeTrs(0.60, 0.36, -0.22) },
    { geo: legG, color: legCol, matrix: makeTrs(-0.60, 0.36, 0.22) },
    { geo: legG, color: legCol, matrix: makeTrs(0.60, 0.36, 0.22) },
    { geo: strutG, color: deskEdge, matrix: makeTrs(0, 0.58, -0.20) },
    { geo: pedG, color: drawer, matrix: makeTrs(0.41, 0.26, -0.02) },
    { geo: matG, color: matHex, matrix: makeTrs(-0.04, 0.772, 0.09) },
    { geo: kbG, color: softSlate, matrix: makeTrs(-0.05, 0.784, 0.095) },
    { geo: monBaseG, color: alum, matrix: makeTrs(-0.04, 0.775, -0.14) },
    { geo: monNeckG, color: alum, matrix: makeTrs(-0.04, 0.855, -0.16) },
    { geo: monBezelG, color: softSlate, matrix: makeTrs(-0.04, 0.960, -0.13) },
    { geo: divG, color: dividerHex, matrix: makeTrs(0, 0.90, -0.265) },
  ]);
  [topG, legG, strutG, pedG, matG, kbG, monBaseG, monNeckG, monBezelG, divG].forEach((g) => g.dispose());
  return merged;
}

function createOuterChairGeo(pal, tc, neutralTone) {
  const shell = toneOuterHex(pal.chairShell, neutralTone, 0.58, 0.86);
  const cush = toneOuterHex(pal.chairCushion, neutralTone, 0.62, 0.84);
  const metal = "#969da6";
  const softGraph = "#717882";

  const baseG = new THREE.CylinderGeometry(0.24, 0.26, 0.045, 8);
  const stemG = new THREE.CylinderGeometry(0.032, 0.036, 0.36, 8);
  const seatG = new RoundedBoxGeometry(0.46, 0.068, 0.44, 1, 0.02);
  const cushG = new THREE.BoxGeometry(0.40, 0.028, 0.38);
  // Backrest top ~0.87m (strictly <= 1.15m!)
  const backG = new RoundedBoxGeometry(0.40, 0.38, 0.055, 1, 0.02);
  const armG = new THREE.BoxGeometry(0.045, 0.034, 0.26);

  const merged = mergeColored([
    { geo: baseG, color: softGraph, matrix: makeTrs(0, 0.04, 0) },
    { geo: stemG, color: metal, matrix: makeTrs(0, 0.24, 0) },
    { geo: seatG, color: shell, matrix: makeTrs(0, 0.44, 0) },
    { geo: cushG, color: cush, matrix: makeTrs(0, 0.48, 0) },
    { geo: backG, color: shell, matrix: makeTrs(0, 0.68, -0.21, -0.09, 0, 0) },
    { geo: armG, color: softGraph, matrix: makeTrs(-0.23, 0.60, -0.02) },
    { geo: armG, color: softGraph, matrix: makeTrs(0.23, 0.60, -0.02) },
  ]);
  [baseG, stemG, seatG, cushG, backG, armG].forEach((g) => g.dispose());
  return merged;
}

function createLowPlantGeo(pal, neutralTone) {
  // Strictly <= 0.94m tall; calm desaturated sage/eucalyptus foliage in pale architectural stone pot
  const potCol = toneOuterHex("#a4a5a2", neutralTone, 0.55, 0.88);
  const rimCol = toneOuterHex("#b6b8b5", neutralTone, 0.50, 0.90);
  const leafA = toneOuterHex("#5f7465", neutralTone, 0.46, 0.88);
  const leafB = toneOuterHex("#728876", neutralTone, 0.46, 0.88);

  const potG = new THREE.CylinderGeometry(0.22, 0.19, 0.36, 10);
  const rimG = new THREE.CylinderGeometry(0.235, 0.235, 0.036, 10);
  const soilG = new THREE.CylinderGeometry(0.19, 0.19, 0.036, 8);
  const bushG = new THREE.DodecahedronGeometry(0.22, 1);

  const merged = mergeColored([
    { geo: potG, color: potCol, matrix: makeTrs(0, 0.18, 0) },
    { geo: rimG, color: rimCol, matrix: makeTrs(0, 0.36, 0) },
    { geo: soilG, color: "#64615c", matrix: makeTrs(0, 0.37, 0) },
    { geo: bushG, color: leafA, matrix: makeTrs(0, 0.56, 0, 0, 0, 0, 1.18, 0.84, 1.18) },
    { geo: bushG, color: leafB, matrix: makeTrs(-0.14, 0.64, 0.09, 0, 0.8, 0, 0.78, 0.72, 0.78) },
    { geo: bushG, color: leafB, matrix: makeTrs(0.14, 0.63, -0.08, 0, 2.1, 0, 0.74, 0.70, 0.74) },
    { geo: bushG, color: leafA, matrix: makeTrs(0.02, 0.72, 0.02, 0, 1.4, 0, 0.64, 0.62, 0.64) },
  ]);
  [potG, rimG, soilG, bushG].forEach((g) => g.dispose());
  return merged;
}

function createTallTreeGeo(pal, neutralTone) {
  // Muted architectural eucalyptus/olive tree (~2.05m) — desaturated sage foliage, never vivid neon!
  const potCol = toneOuterHex("#b0b2ae", neutralTone, 0.55, 0.88);
  const trunkCol = toneOuterHex("#75716b", neutralTone, 0.55, 0.86);
  const leafA = toneOuterHex("#5c7061", neutralTone, 0.44, 0.88);
  const leafB = toneOuterHex("#6f8474", neutralTone, 0.44, 0.88);
  const leafC = toneOuterHex("#7f9382", neutralTone, 0.44, 0.88);

  const potG = new THREE.CylinderGeometry(0.26, 0.22, 0.44, 10);
  const trunkG = new THREE.CylinderGeometry(0.032, 0.046, 1.10, 7);
  const crownG = new THREE.DodecahedronGeometry(0.32, 1);

  const merged = mergeColored([
    { geo: potG, color: potCol, matrix: makeTrs(0, 0.22, 0) },
    { geo: trunkG, color: trunkCol, matrix: makeTrs(0, 0.94, 0) },
    { geo: crownG, color: leafA, matrix: makeTrs(0, 1.54, 0, 0, 0.4, 0, 1.22, 0.96, 1.22) },
    { geo: crownG, color: leafB, matrix: makeTrs(-0.22, 1.42, 0.14, 0, 1.2, 0, 0.84, 0.78, 0.84) },
    { geo: crownG, color: leafB, matrix: makeTrs(0.22, 1.48, -0.14, 0, 2.3, 0, 0.84, 0.76, 0.84) },
    { geo: crownG, color: leafC, matrix: makeTrs(0.04, 1.84, 0.04, 0, 0.9, 0, 0.78, 0.70, 0.78) },
  ]);
  [potG, trunkG, crownG].forEach((g) => g.dispose());
  return merged;
}

// ============================================================================
// Animated Coastal Ocean Shader (1 Draw Call, Full-Bleed Horizon Reflection)
// ============================================================================

function createOceanShaderMaterial(bag) {
  const uniforms = {
    uTime: { value: 0.0 },
    uMotionScale: { value: 1.0 },
    uNightMix: { value: 0.0 },
    uDuskMix: { value: 0.0 },
    uTopColor: { value: new THREE.Color("#9ac2da") },
    uMidColor: { value: new THREE.Color("#dce9f1") },
    uGlowColor: { value: new THREE.Color("#fff2d8") },
    uShoreNorthZ: { value: -10.5 },
    uShoreWestX: { value: -14.0 },
    uHasWest: { value: 0.0 },
  };
  const mat = bag.mat(new THREE.ShaderMaterial({
    uniforms,
    vertexShader: `
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: `
      uniform float uTime;
      uniform float uMotionScale;
      uniform float uNightMix;
      uniform float uDuskMix;
      uniform vec3 uTopColor;
      uniform vec3 uMidColor;
      uniform vec3 uGlowColor;
      uniform float uShoreNorthZ;
      uniform float uShoreWestX;
      uniform float uHasWest;
      varying vec3 vWorldPos;

      float wave(vec2 p, float t) {
        float w1 = sin(p.x * 0.42 + p.y * 0.68 + t * 0.85);
        float w2 = sin(p.x * 0.88 - p.y * 0.52 - t * 0.62) * 0.55;
        float w3 = cos(p.x * 1.45 + p.y * 1.35 + t * 1.15) * 0.25;
        return (w1 + w2 + w3) / 1.8;
      }

      void main() {
        float t = uTime * uMotionScale;
        vec2 p = vWorldPos.xz;
        float w = wave(p * 0.48, t);
        float wFine = wave(p * 1.65 + vec2(3.1, 7.4), t * 1.25);

        // Distance outside building peninsula (x >= uShoreWestX && z >= uShoreNorthZ) for crisp coastline foam on both N & W!
        vec2 dOut = vec2(max(0.0, uShoreWestX - p.x), max(0.0, uShoreNorthZ - p.y));
        float coastDist = uHasWest > 0.5 ? length(dOut) : dOut.y;
        float depthT = smoothstep(0.0, 26.0, coastDist);

        vec3 dayShallow = vec3(0.36, 0.68, 0.74);
        vec3 dayDeep = vec3(0.14, 0.37, 0.54);
        vec3 nightShallow = vec3(0.08, 0.16, 0.27);
        vec3 nightDeep = vec3(0.04, 0.09, 0.19);
        vec3 duskTint = vec3(0.42, 0.31, 0.44);

        vec3 col = mix(mix(dayShallow, dayDeep, depthT), mix(nightShallow, nightDeep, depthT), uNightMix);
        col = mix(col, mix(col, duskTint, 0.42), uDuskMix * (1.0 - uNightMix * 0.6));

        // Gentle sky reflection toward far horizon
        float farFade = smoothstep(14.0, 72.0, length(p - vec2(-8.0, -8.0)));
        col = mix(col, mix(uMidColor, uTopColor, 0.45), farFade * 0.44);

        // Soft wave highlights & sunlit / moonlit shimmer ribbon
        float crest = smoothstep(0.25, 0.92, w * 0.6 + wFine * 0.4);
        vec3 glintCol = mix(uGlowColor, vec3(0.76, 0.86, 0.98), uNightMix * 0.72);
        col += glintCol * crest * mix(0.14, 0.09, uNightMix);

        // Shoreline gentle lapping foam
        float foamEdge = 1.0 - smoothstep(0.0, 2.2 + w * 0.45, coastDist);
        float foamLine = smoothstep(0.35, 0.85, sin(coastDist * 3.1 - t * 1.3 + w * 1.4)) * (1.0 - smoothstep(0.5, 4.8, coastDist));
        vec3 foamCol = mix(vec3(0.93, 0.96, 0.97), vec3(0.34, 0.44, 0.58), uNightMix * 0.82);
        col = mix(col, foamCol, clamp(foamEdge * 0.55 + foamLine * 0.22, 0.0, 0.68));

        gl_FragColor = vec4(col, 1.0);
        #include <colorspace_fragment>
      }
    `,
  }));
  return { mat, uniforms };
}

// ============================================================================
// Main Builder (`buildOuterOffice3D`)
// ============================================================================

export function buildOuterOffice3D(params) {
  const {
    layout,
    placement,
    wallStyle,
    pal,
    tc,
    bag,
    root,
    MAT,
    GEO,
    warmGlowTex,
    sunbeamTex,
    floorHalfW = 9.0,
    floorHalfD = 5.1,
    wallH = 4.25,
    annexRect3D = null,
  } = params;

  const outerGroup = new THREE.Group();
  outerGroup.name = "outer-office-3d";
  root.add(outerGroup);

  const seed = (placement?.seed ?? layout?.seedHash ?? 42) >>> 0;
  const rng = makeRng(seed ^ 0xa53c9e1);
  const variants = placement?.variants || { north: 0, west: 0, east: 0, south: 0, seNotch: 0 };
  const northExterior = Boolean(placement?.northExterior);
  const westExterior = Boolean(placement?.westExterior);
  const exteriorView = placement?.exteriorView || layout?.exteriorView || "city";
  const themeId = placement?.themeId || layout?.themeId || "nordic";

  // Cool-muted architectural neutral target for strong active-vs-outer hierarchy (~50% lower sat, ~22% quieter!)
  const neutralTone =
    themeId === "coastal" ? "#9aa5ae"
    : themeId === "kyoto" ? "#a3a299"
    : themeId === "loft" ? "#93969d"
    : "#9fa3a9";

  const B = OUTER_WORLD_BOUNDS;
  const annexX1 = annexRect3D ? annexRect3D.x1 : floorHalfW;
  const annexZ1 = annexRect3D ? annexRect3D.z1 : -floorHalfD;
  const indoorMinX = westExterior ? -floorHalfW : B.renderMinX;
  const indoorMaxX = B.renderMaxX;
  const indoorMinZ = northExterior ? -floorHalfD : B.renderMinZ;
  const indoorMaxZ = B.renderMaxZ;

  // --- Batched static outer vertex-colored geometry accumulators (3 draw calls total!) ---
  const satinParts = [];
  const matteParts = [];
  const foliageParts = [];
  const glassParts = [];
  const shadowParts = [];

  const unitBox = GEO.unitBox;
  const unitCyl = GEO.unitCyl;
  const unitPlane = GEO.unitPlane;

  function addStatic(bucket, geo, color, px, py, pz, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
    bucket.push({ geo, color, matrix: makeTrs(px, py, pz, rx, ry, rz, sx, sy, sz) });
  }
  function addSatin(geo, color, px, py, pz, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
    addStatic(satinParts, geo, color, px, py, pz, rx, ry, rz, sx, sy, sz);
  }
  function addMatte(geo, color, px, py, pz, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
    addStatic(matteParts, geo, color, px, py, pz, rx, ry, rz, sx, sy, sz);
  }
  function addGlass(px, py, pz, rx, ry, rz, sx, sy, sz) {
    glassParts.push({ geo: unitBox, matrix: makeTrs(px, py, pz, rx, ry, rz, sx, sy, sz) });
  }
  function addShadow(x, z, rx, rz, y = 0.008) {
    shadowParts.push({ geo: unitPlane, matrix: makeTrs(x, y, z, -Math.PI / 2, 0, 0, rx * 2, rz * 2, 1) });
  }

  // Harmonized cool-muted architectural palette (quieter & less saturated so active sunlit studio pops!)
  const colPlaster = toneOuterHex(pal.wallPlaster, neutralTone, 0.48, 0.88);
  const colLimestone = toneOuterHex("#bdbcb7", neutralTone, 0.45, 0.90);
  const colBaseboard = toneOuterHex(pal.baseboard, neutralTone, 0.56, 0.84);
  const colDeskTop = toneOuterHex(pal.deskTop, neutralTone, 0.56, 0.86);
  const colWalnut = toneOuterHex(pal.walnut, neutralTone, 0.66, 0.84);
  const colBrass = pal.cornice || tc.brass || "#cfa452";
  const colRevealDark = "#47433e"; // Crisp dark-bronze/charcoal threshold shadow channel around active studio
  const colGraphite = toneOuterHex(tc.glassMullion || "#2b313c", neutralTone, 0.16, 0.94); // Used on exterior curtain wall
  const colSoftMullion = "#878d96"; // Soft anodized pewter for outer indoor conference pods (never competes w/ active glass!)
  const colSofa = toneOuterHex(pal.sofaMain, neutralTone, 0.58, 0.86);
  const colSofaShade = toneOuterHex(pal.sofaShade, neutralTone, 0.60, 0.84);
  const colPillowA = toneOuterHex(pal.pillowA, neutralTone, 0.66, 0.86);
  const colPillowB = toneOuterHex(pal.pillowB, neutralTone, 0.66, 0.86);
  const colRug = toneOuterHex(pal.rugBase, neutralTone, 0.62, 0.86);
  const colRugInner = toneOuterHex(pal.rugInner, neutralTone, 0.58, 0.88);
  const colCorridorLine = toneOuterHex("#8b8f96", neutralTone, 0.50, 0.86);
  const colConfCarpet = toneOuterHex(pal.meetingFloor || "#8e9cab", neutralTone, 0.62, 0.86);

  // Instanced transform lists
  const deskInstances = [];     // { x, z, ry }
  const chairInstances = [];    // { x, z, ry }
  const lowPlantInstances = []; // { x, z, s, ry }
  const tallTreeInstances = []; // { x, z, s, ry }
  const screenInstances = [];   // { x, y, z, ry, sx, sy }
  const glowPoolInstances = []; // { x, y, z, sx, sz, weight }
  const skylightInstances = []; // { x, z, sx, sz, rz }

  function placeOuterDesk(x, z, ry, withChair = true, withGlow = false) {
    deskInstances.push({ x, z, ry });
    addShadow(x, z, 0.76, 0.38, 0.006);
    // Screen quad sits slightly in front of desk monitor bezel (`local (-0.04, 0.96, -0.112)`)
    const cos = Math.cos(ry);
    const sin = Math.sin(ry);
    const lx = -0.04;
    const lz = -0.112;
    screenInstances.push({
      x: x + lx * cos + lz * sin,
      y: 0.96,
      z: z - lx * sin + lz * cos,
      ry,
      sx: 0.60,
      sy: 0.26,
    });
    if (withChair) {
      const chDist = 0.56;
      const cx = x + chDist * sin;
      const cz = z + chDist * cos;
      chairInstances.push({ x: cx, z: cz, ry: ry + Math.PI + (rng() - 0.5) * 0.28 });
      addShadow(cx, cz, 0.34, 0.34, 0.006);
    }
    if (withGlow) {
      glowPoolInstances.push({ x, y: 0.014, z, sx: 2.3, sz: 1.9, weight: 0.72 });
    }
  }

  /** Place a neat 2xN back-to-back workstation cluster centered at (cx, cz). */
  function placeDeskCluster(cx, cz, cols = 2, rows = 2, rotate90 = false) {
    const spacingAlong = 1.62;
    const spacingBack = 1.24;
    for (let r = 0; r < rows; r++) {
      const sideSign = r % 2 === 0 ? -1 : 1;
      const rowOff = (r - (rows - 1) * 0.5) * spacingBack;
      for (let c = 0; c < cols; c++) {
        const colOff = (c - (cols - 1) * 0.5) * spacingAlong;
        const dx = rotate90 ? rowOff : colOff;
        const dz = rotate90 ? colOff : rowOff;
        const ry = rotate90
          ? (sideSign < 0 ? -Math.PI * 0.5 : Math.PI * 0.5)
          : (sideSign < 0 ? Math.PI : 0);
        const withGlow = (r + c) % 2 === 0;
        placeOuterDesk(cx + dx, cz + dz, ry, true, withGlow);
      }
    }
  }

  /** Place a calm, minimal tonal lounge pad (`y <= 0.76m`, low visual noise — ideal for SE notch & breathing pockets!). */
  function placeLowLoungeBay(cx, cz, w, d, variantIdx = 0) {
    addMatte(unitBox, colRug, cx, 0.005, cz, 0, 0, 0, w, 0.010, d);
    addMatte(unitBox, colRugInner, cx, 0.007, cz, 0, 0, 0, Math.max(0.4, w - 0.34), 0.008, Math.max(0.4, d - 0.34));
    glowPoolInstances.push({ x: cx, y: 0.015, z: cz, sx: Math.min(4.0, w * 0.90), sz: Math.min(4.0, d * 0.90), weight: 0.72 });

    if (variantIdx % 2 === 0) {
      // Calm single minimal architectural sofa + low round stone coffee table (quiet & uncluttered)
      const sofaLen = Math.min(2.15, w - 0.9);
      const sz = cz + Math.min(0.75, d * 0.22);
      const backZ = sz + 0.27;
      addShadow(cx, sz, sofaLen * 0.50, 0.40, 0.014);
      addMatte(unitBox, colSofa, cx, 0.23, sz, 0, 0, 0, sofaLen, 0.32, 0.68);
      addMatte(unitBox, colSofaShade, cx, 0.48, backZ, 0, 0, 0, sofaLen, 0.38, 0.16);
      addMatte(unitBox, colSofaShade, cx - sofaLen * 0.47, 0.38, sz, 0, 0, 0, 0.13, 0.24, 0.68);
      addMatte(unitBox, colSofaShade, cx + sofaLen * 0.47, 0.38, sz, 0, 0, 0, 0.13, 0.24, 0.68);
      addMatte(unitBox, colPillowA, cx - sofaLen * 0.28, 0.46, sz + 0.12, 0, 0.14, 0, 0.28, 0.20, 0.10);
      // Low matte round coffee table (h = 0.39m)
      const tz = cz - Math.min(0.55, d * 0.16);
      addShadow(cx, tz, 0.52, 0.52, 0.014);
      addSatin(unitCyl, colDeskTop, cx, 0.37, tz, 0, 0, 0, 0.96, 0.045, 0.96);
      addSatin(unitCyl, colWalnut, cx, 0.18, tz, 0, 0, 0, 0.22, 0.34, 0.22);
    } else {
      // Single serene tonal breakout round table + 2 quiet chairs (never cluttered!)
      addShadow(cx, cz, 0.58, 0.58, 0.014);
      addSatin(unitCyl, colDeskTop, cx, 0.72, cz, 0, 0, 0, 1.12, 0.048, 1.12);
      addSatin(unitCyl, colSoftMullion, cx, 0.36, cz, 0, 0, 0, 0.07, 0.70, 0.07);
      addSatin(unitCyl, colSoftMullion, cx, 0.025, cz, 0, 0, 0, 0.46, 0.03, 0.46);
      for (let k = 0; k < 2; k++) {
        const ang = k * Math.PI + 0.55;
        const chX = cx + Math.cos(ang) * 0.80;
        const chZ = cz + Math.sin(ang) * 0.80;
        chairInstances.push({ x: chX, z: chZ, ry: Math.atan2(cx - chX, cz - chZ) });
        addShadow(chX, chZ, 0.30, 0.30, 0.014);
      }
    }
  }

  /** Place a calm low-contrast tonal glass conference pod (`h = 3.1m`) — North/West INTERIOR backdrops only! */
  function placeGlassConferencePod(cx, cz, w, d) {
    const h = 3.05;
    const x0 = cx - w * 0.5;
    const x1 = cx + w * 0.5;
    const z0 = cz - d * 0.5;
    const z1 = cz + d * 0.5;

    // Quiet acoustic carpet inlay
    addMatte(unitBox, colConfCarpet, cx, 0.005, cz, 0, 0, 0, w - 0.36, 0.010, d - 0.36);
    glowPoolInstances.push({ x: cx, y: 0.015, z: cz, sx: w * 0.80, sz: d * 0.80, weight: 0.76 });

    // Soft anodized pewter frames (`colSoftMullion`) so outer meeting pods never compete w/ active strategy room!
    const addGlassWallX = (wx0, wx1, wz) => {
      const wl = wx1 - wx0;
      if (wl < 0.2) return;
      const wcx = (wx0 + wx1) * 0.5;
      addSatin(unitBox, colSoftMullion, wcx, 0.028, wz, 0, 0, 0, wl, 0.055, 0.06);
      addSatin(unitBox, colSoftMullion, wcx, h, wz, 0, 0, 0, wl, 0.06, 0.07);
      addGlass(wcx, h * 0.5, wz, 0, 0, 0, wl - 0.04, h - 0.08, 0.026);
      const posts = Math.max(1, Math.round(wl / 2.8));
      for (let i = 0; i <= posts; i++) {
        addSatin(unitBox, colSoftMullion, lerp(wx0, wx1, i / posts), h * 0.5, wz, 0, 0, 0, 0.05, h, 0.06);
      }
    };
    const addGlassWallZ = (wz0, wz1, wx) => {
      const wl = wz1 - wz0;
      if (wl < 0.2) return;
      const wcz = (wz0 + wz1) * 0.5;
      addSatin(unitBox, colSoftMullion, wx, 0.028, wcz, 0, 0, 0, 0.06, 0.055, wl);
      addSatin(unitBox, colSoftMullion, wx, h, wcz, 0, 0, 0, 0.07, 0.06, wl);
      addGlass(wx, h * 0.5, wcz, 0, 0, 0, 0.026, h - 0.08, wl - 0.04);
      const posts = Math.max(1, Math.round(wl / 2.8));
      for (let i = 0; i <= posts; i++) {
        addSatin(unitBox, colSoftMullion, wx, h * 0.5, lerp(wz0, wz1, i / posts), 0, 0, 0, 0.06, h, 0.05);
      }
    };

    // Calm pale architectural back wall with subtle tonal whiteboard panel (zero stark black TV rectangle!)
    addMatte(unitBox, colLimestone, cx, h * 0.5, z0, 0, 0, 0, w, h, 0.16);
    addSatin(unitBox, colBaseboard, cx, 0.055, z0 + 0.09, 0, 0, 0, w, 0.11, 0.026);
    addMatte(unitBox, colPlaster, cx, 1.78, z0 + 0.095, 0, 0, 0, Math.min(2.4, w * 0.42), 1.18, 0.03);

    addGlassWallZ(z0, z1, x0);
    addGlassWallZ(z0, z1, x1);
    const doorGap = 1.6;
    addGlassWallX(x0, cx - doorGap * 0.5, z1);
    addGlassWallX(cx + doorGap * 0.5, x1, z1);

    // Tonal conference table + calm ergonomic chairs
    const tw = Math.max(2.0, w - 2.8);
    const td = Math.min(1.45, d - 2.4);
    addShadow(cx, cz + 0.1, tw * 0.52, td * 0.52, 0.014);
    addSatin(unitBox, colDeskTop, cx, 0.74, cz + 0.1, 0, 0, 0, tw, 0.055, td);
    addSatin(unitBox, colWalnut, cx - tw * 0.34, 0.36, cz + 0.1, 0, 0, 0, 0.11, 0.72, td * 0.58);
    addSatin(unitBox, colWalnut, cx + tw * 0.34, 0.36, cz + 0.1, 0, 0, 0, 0.11, 0.72, td * 0.58);
    const seatCount = Math.max(2, Math.floor(tw / 1.15));
    for (let i = 0; i < seatCount; i++) {
      const sx = lerp(cx - tw * 0.36, cx + tw * 0.36, seatCount === 1 ? 0.5 : i / (seatCount - 1));
      chairInstances.push({ x: sx, z: cz + 0.1 - td * 0.5 - 0.44, ry: 0 });
      chairInstances.push({ x: sx, z: cz + 0.1 + td * 0.5 + 0.44, ry: Math.PI });
      addShadow(sx, cz + 0.1 - td * 0.5 - 0.44, 0.30, 0.30, 0.014);
      addShadow(sx, cz + 0.1 + td * 0.5 + 0.44, 0.30, 0.30, 0.014);
    }
  }

  /** Place a calm pale-limestone fluted architectural partition wall (`h = 2.65m`, replaces heavy dark bookshelf monolith!). */
  function placeArchitecturalFeatureWall(cx, cz, len, facingZ = true) {
    const h = 2.65;
    const depth = 0.28;
    const sx = facingZ ? len : depth;
    const sz = facingZ ? depth : len;
    addShadow(cx, cz, sx * 0.54, sz * 0.54, 0.008);
    addMatte(unitBox, colLimestone, cx, h * 0.5, cz, 0, 0, 0, sx, h, sz);
    addSatin(unitBox, colBaseboard, cx, 0.055, cz, 0, 0, 0, sx + 0.02, 0.11, sz + 0.02);
    // Subtle vertical pale limestone architectural ribs (calm sculptural depth, zero dark clutter!)
    const ribCount = Math.max(4, Math.floor(len / 0.42));
    for (let i = 0; i < ribCount; i++) {
      const off = lerp(-len * 0.44, len * 0.44, ribCount === 1 ? 0.5 : i / (ribCount - 1));
      if (facingZ) {
        addMatte(unitBox, colPlaster, cx + off, h * 0.5 + 0.04, cz + depth * 0.5 + 0.014, 0, 0, 0, 0.12, h - 0.22, 0.028);
      } else {
        addMatte(unitBox, colPlaster, cx + depth * 0.5 + 0.014, h * 0.5 + 0.04, cz + off, 0, 0, 0, 0.028, h - 0.22, 0.12);
      }
    }
  }

  /** Place a calm structural architectural column (`h = 4.15m`) — ONLY on North/West INTERIOR corridors! */
  function placeArchitecturalColumn(x, z) {
    const colH = wallH - 0.08;
    addShadow(x, z, 0.34, 0.34, 0.008);
    addMatte(unitBox, colLimestone, x, colH * 0.5, z, 0, 0, 0, 0.42, colH, 0.42);
    addSatin(unitBox, colBaseboard, x, 0.06, z, 0, 0, 0, 0.46, 0.12, 0.46);
    addSatin(unitBox, colSoftMullion, x, colH - 0.14, z, 0, 0, 0, 0.45, 0.024, 0.45);
  }

  // ============================================================================
  // 1. Continuous Cool-Stone Radial-Dimmed Outer Floorplate + Crisp Active Threshold Frame
  // ============================================================================
  {
    const floorRects = [];
    // South full-width indoor wing
    floorRects.push([indoorMinX, indoorMaxX, floorHalfD, indoorMaxZ]);
    // North full-width indoor wing (only when North is interior)
    if (!northExterior) {
      floorRects.push([indoorMinX, indoorMaxX, indoorMinZ, -floorHalfD]);
    }
    // West mid-band indoor wing (only when West is interior)
    if (!westExterior) {
      floorRects.push([indoorMinX, -floorHalfW, -floorHalfD, floorHalfD]);
    }
    // East mid-band indoor wing
    floorRects.push([annexX1, indoorMaxX, -floorHalfD, floorHalfD]);
    // SE L-notch (fills old empty corner cleanly between main east wall & annex south curb!)
    if (annexRect3D && annexX1 > floorHalfW + 0.05 && floorHalfD > annexZ1 + 0.05) {
      floorRects.push([floorHalfW, annexX1, annexZ1, floorHalfD]);
    }

    const distToActiveL = (vx, vz) => {
      const dxM = Math.max(0, -floorHalfW - vx, vx - floorHalfW);
      const dzM = Math.max(0, -floorHalfD - vz, vz - floorHalfD);
      const dMain = Math.hypot(dxM, dzM);
      if (!annexRect3D) return dMain;
      const dxA = Math.max(0, floorHalfW - vx, vx - annexX1);
      const dzA = Math.max(0, -floorHalfD - vz, vz - annexZ1);
      return Math.min(dMain, Math.hypot(dxA, dzA));
    };

    const outerFloorGeo = bag.geo(makeRadialDimmedFloorGeo(floorRects, -0.002, 5.2, distToActiveL));
    const outerFloorTex = bag.tex(makeOuterFloorTexture(themeId, pal, tc, seed));
    const outerFloorMat = bag.mat(new THREE.MeshStandardMaterial({
      map: outerFloorTex,
      vertexColors: true,
      roughness: 0.86,
      metalness: 0.01,
    }));
    const outerFloorMesh = freezeStatic(new THREE.Mesh(outerFloorGeo, outerFloorMat));
    outerFloorMesh.receiveShadow = false;
    outerFloorMesh.castShadow = false;
    outerGroup.add(outerFloorMesh);

    // Whisper-subtle architectural hairline floor joints defining the breathing gallery corridor (~3.2m clear band!)
    const addHairlineJoint = (x0, x1, z0, z1) => {
      const w = x1 - x0;
      const d = z1 - z0;
      if (w < 0.01 || d < 0.01) return;
      addMatte(unitBox, colCorridorLine, (x0 + x1) * 0.5, 0.0018, (z0 + z1) * 0.5, 0, 0, 0, w, 0.003, d);
    };
    addHairlineJoint(indoorMinX + 0.5, indoorMaxX - 0.5, floorHalfD + 3.15, floorHalfD + 3.21);
    addHairlineJoint(annexX1 + 3.15, annexX1 + 3.21, indoorMinZ + 0.5, floorHalfD + 3.18);
    if (!northExterior) {
      addHairlineJoint(indoorMinX + 0.5, indoorMaxX - 0.5, -floorHalfD - 3.21, -floorHalfD - 3.15);
    }
    if (!westExterior) {
      addHairlineJoint(-floorHalfW - 3.21, -floorHalfW - 3.15, -floorHalfD - 3.18, floorHalfD + 3.18);
    }

    // Crisp 3-Part Architectural Threshold Framing Active Studio:
    //   1) Inner brushed-brass inlay (`colBrass`, 0.055m)
    //   2) Outer dark-bronze/charcoal shadow reveal (`colRevealDark`, 0.085m)
    //   3) Soft outer contact-AO falloff strip (`MAT.contactShadow`) grounding the hero workspace!
    const brassT = 0.055;
    const revT = 0.085;
    const seamH = 0.010;
    const addThresholdX = (x0, x1, zEdge, outSignZ) => {
      const len = x1 - x0;
      const cx = (x0 + x1) * 0.5;
      addSatin(unitBox, colBrass, cx, 0.0052, zEdge - outSignZ * (brassT * 0.25), 0, 0, 0, len + brassT, seamH, brassT);
      addSatin(unitBox, colRevealDark, cx, 0.0044, zEdge + outSignZ * (brassT * 0.5 + revT * 0.45), 0, 0, 0, len + brassT + revT * 2, seamH * 0.85, revT);
      if (outSignZ > 0) {
        addShadow(cx, zEdge + 0.34, len * 0.52, 0.36, 0.003);
      }
    };
    const addThresholdZ = (z0, z1, xEdge, outSignX) => {
      const len = z1 - z0;
      const cz = (z0 + z1) * 0.5;
      addSatin(unitBox, colBrass, xEdge - outSignX * (brassT * 0.25), 0.0052, cz, 0, 0, 0, brassT, seamH, len + brassT);
      addSatin(unitBox, colRevealDark, xEdge + outSignX * (brassT * 0.5 + revT * 0.45), 0.0044, cz, 0, 0, 0, revT, seamH * 0.85, len + brassT + revT * 2);
      if (outSignX > 0) {
        addShadow(xEdge + 0.34, cz, 0.36, len * 0.52, 0.003);
      }
    };

    // South active edge
    addThresholdX(-floorHalfW, floorHalfW, floorHalfD, +1);
    // East active edges (L-shaped when annex exists)
    if (annexRect3D) {
      addThresholdZ(annexZ1, floorHalfD, floorHalfW, +1);
      addThresholdX(floorHalfW, annexX1, annexZ1, +1);
      addThresholdZ(-floorHalfD, annexZ1, annexX1, +1);
    } else {
      addThresholdZ(-floorHalfD, floorHalfD, floorHalfW, +1);
    }
    if (!northExterior) {
      addThresholdX(-floorHalfW, annexX1, -floorHalfD, -1);
    }
    if (!westExterior) {
      addThresholdZ(-floorHalfD, floorHalfD, -floorHalfW, -1);
    }
  }

  // ============================================================================
  // 2. SE L-Notch Foreground Bay (Calm Minimal Lounge Pad, Strictly y <= 1.15m!)
  // ============================================================================
  if (annexRect3D && annexX1 - floorHalfW >= 3.0 && floorHalfD - annexZ1 >= 3.0) {
    const nCx = (floorHalfW + annexX1) * 0.5 + 0.15;
    const nCz = (annexZ1 + floorHalfD) * 0.5 + 0.28;
    placeLowLoungeBay(nCx, nCz, 3.3, 3.4, variants.seNotch);
  }

  // ============================================================================
  // 3. East Foreground Interior Wing (Wide 3.4m Clear Gallery + Sparser Bays, y <= 1.15m!)
  // ============================================================================
  {
    // Leave `[annexX1, annexX1 + 3.5]` completely open as a serene breathing gallery walkway!
    const bayStartX = annexX1 + 6.6;
    const rotateEast = variants.east % 2 === 1;
    let bayIdx = 0;
    for (let bx = bayStartX; bx <= 35.5; bx += 9.2) {
      for (let bz = -1.6; bz <= 2.4; bz += 5.4) {
        const mod = (bayIdx + variants.east) % 3;
        if (mod === 1) {
          placeLowLoungeBay(bx, bz, 4.4, 3.4, bayIdx + variants.east);
        } else if (mod === 0) {
          placeDeskCluster(bx, bz, 2, 2, rotateEast);
        } else {
          // Intentional architectural negative space w/ a single calm muted stone planter
          lowPlantInstances.push({ x: bx, z: bz, s: 0.92, ry: bx * 0.4 });
          addShadow(bx, bz, 0.28, 0.28, 0.006);
        }
        bayIdx++;
      }
    }
  }

  // ============================================================================
  // 4. South Foreground Interior Wing (Wide 3.6m Clear Gallery + ~45% Sparser Bays, y <= 1.15m!)
  // ============================================================================
  {
    // Keep South breathing gallery (`z ∈ [5.1, 8.8]`) clean & uncluttered — only 2 distant flank planters!
    for (const px of [-20.0, 21.5]) {
      if (px > indoorMinX + 2.0 && px < indoorMaxX - 2.0) {
        lowPlantInstances.push({ x: px, z: floorHalfD + 2.2, s: 0.90, ry: px * 0.3 });
        addShadow(px, floorHalfD + 2.2, 0.28, 0.28, 0.006);
      }
    }

    // Calm, generously spaced outer bays (`z ∈ [11.6, 26.8]`, `9.4m × 7.4m` rhythm, strictly y <= 1.15m!)
    const startX = westExterior ? -4.8 : -32.0;
    const rotateSouth = variants.south % 2 === 1;
    let rowIdx = 0;
    for (let bz = floorHalfD + 6.5; bz <= 26.8; bz += 7.4) {
      let colIdx = 0;
      for (let bx = startX; bx <= 34.5; bx += 9.4) {
        const mod = (rowIdx + colIdx + variants.south) % 3;
        if (mod === 1) {
          placeLowLoungeBay(bx, bz, 4.6, 3.6, rowIdx + colIdx + variants.south);
        } else if (mod === 0) {
          placeDeskCluster(bx, bz, 2, 2, rotateSouth);
        } else {
          // Generous calm open breathing space w/ single quiet lounge table or muted planter
          if ((colIdx + rowIdx) % 2 === 0) {
            lowPlantInstances.push({ x: bx, z: bz, s: 0.92, ry: bx + bz });
            addShadow(bx, bz, 0.28, 0.28, 0.006);
          }
        }
        colIdx++;
      }
      rowIdx++;
    }
  }

  // ============================================================================
  // 5. North Wing — INTERIOR (Calm Airy Full Height) vs EXTERIOR (Extended Facade + World)
  // ============================================================================
  if (!northExterior) {
    // Generously spaced calm architectural columns & subtle skylight floor pools along North gallery (`z ≈ -8.6`)
    const nColMinX = westExterior ? -8.5 : -34.0;
    for (let cx = nColMinX; cx <= 35.0; cx += 9.8) {
      placeArchitecturalColumn(cx, -floorHalfD - 3.55);
      if (cx > -22 && cx < 26) {
        skylightInstances.push({ x: cx + 4.2, z: -floorHalfD - 1.80, sx: 4.8, sz: 2.2, rz: -0.18 });
      }
    }

    // Calm Immediate North Suite Row (`z ≈ -13.8`, wide `11.6m` bays — zero dark brown monoliths or packed desks!)
    const podStartX = westExterior ? -4.5 : -30.0;
    let slot = 0;
    for (let bx = podStartX; bx <= 32.0; bx += 11.6) {
      const kind = (slot + variants.north) % 4;
      if (kind === 0) {
        placeGlassConferencePod(bx, -13.8, 6.8, 5.2);
      } else if (kind === 1) {
        placeDeskCluster(bx, -13.2, 2, 2, false);
        placeArchitecturalFeatureWall(bx, -16.4, 4.6, true);
      } else if (kind === 2) {
        // Calm pale-limestone Elevator / Atrium architectural core (low-contrast stone & pewter doors!)
        const coreH = 3.75;
        addMatte(unitBox, colLimestone, bx, coreH * 0.5, -14.4, 0, 0, 0, 6.0, coreH, 2.0);
        addSatin(unitBox, colBaseboard, bx, 0.06, -13.38, 0, 0, 0, 6.02, 0.12, 0.036);
        [-1.30, 1.30].forEach((dx) => {
          addSatin(unitBox, colSoftMullion, bx + dx, 1.24, -13.36, 0, 0, 0, 1.44, 2.46, 0.05);
          addSatin(unitBox, colPlaster, bx + dx, 1.22, -13.33, 0, 0, 0, 1.30, 2.34, 0.028);
          addSatin(unitBox, colSoftMullion, bx + dx, 1.22, -13.31, 0, 0, 0, 0.026, 2.34, 0.032);
        });
        glowPoolInstances.push({ x: bx, y: 0.015, z: -12.1, sx: 4.6, sz: 2.2, weight: 0.65 });
      } else {
        placeLowLoungeBay(bx, -13.0, 5.0, 4.0, slot);
        placeArchitecturalFeatureWall(bx, -16.2, 4.4, true);
      }
      slot++;
    }

    // Far North Office Rows (`z = -23.0, -32.2`): sparse calm architectural blocks
    let farRow = 0;
    for (let bz = -23.0; bz >= -33.0; bz -= 9.2) {
      let farCol = 0;
      for (let bx = podStartX; bx <= 34.0; bx += 11.4) {
        const mod = (farRow + farCol + variants.north) % 3;
        if (mod === 0) {
          placeGlassConferencePod(bx, bz, 6.2, 4.6);
        } else if (mod === 1) {
          placeDeskCluster(bx, bz, 2, 2, (farCol + farRow) % 2 === 1);
        } else {
          placeLowLoungeBay(bx, bz, 4.6, 3.6, farCol + farRow);
        }
        if (farCol % 2 === 0) {
          placeArchitecturalColumn(bx - 5.2, bz - 3.6);
        }
        farCol++;
      }
      farRow++;
    }
  }

  // ============================================================================
  // 6. West Wing — INTERIOR (Calm Airy Full Height) when `!westExterior`
  // ============================================================================
  if (!westExterior) {
    // Generous West corridor structural columns & skylight pools (`x = -12.55`, strictly north of South edge `z <= 4.5`!)
    const wMinZ = northExterior ? -3.6 : -12.0;
    for (let cz = wMinZ; cz <= floorHalfD - 0.6; cz += 7.8) {
      placeArchitecturalColumn(-floorHalfW - 3.55, cz);
      if (cz > -5.5 && cz < 3.5) {
        skylightInstances.push({ x: -floorHalfW - 1.80, z: cz + 2.4, sx: 2.1, sz: 3.8, rz: 0.14 });
      }
    }

    // Sparse calm West neighboring bays (`x = -18.0, -28.0, -36.5`)
    let wSlot = 0;
    for (let bx = -18.0; bx >= -36.5; bx -= 9.6) {
      const kind = (wSlot + variants.west) % 3;
      if (kind === 0) {
        placeGlassConferencePod(bx, -0.2, 5.8, 6.2);
      } else if (kind === 1) {
        placeDeskCluster(bx, 0.0, 2, 2, true);
        placeArchitecturalFeatureWall(bx - 3.1, 0.0, 4.0, false);
      } else {
        placeLowLoungeBay(bx, 0.0, 4.6, 3.8, wSlot);
      }
      wSlot++;
    }
  }

  // ============================================================================
  // 7. Extended Exterior Curtain Wall(s) + Sky-Terrace + Full-Bleed Exterior World
  //    (ONLY when `northExterior` and/or `westExterior` is true!)
  // ============================================================================
  const extAnimRefs = {
    towerWinMat: null,
    lanternMat: null,
    oceanUniforms: null,
    horizonMat: null,
    horizonNightCol: new THREE.Color("#16213a"),
    horizonDayCol: new THREE.Color("#c5d7e8"),
    sailboatInst: null,
    sailboats: [],
  };

  if (northExterior || westExterior) {
    const nz = -floorHalfD + 0.06;
    const wx = -floorHalfW + 0.06;

    // Helper: extend the exact 4.25m modern curtain wall seamlessly past our active studio!
    const addExtendedCurtainSpanX = (x0, x1) => {
      const len = x1 - x0;
      if (len < 0.4) return;
      const cx = (x0 + x1) * 0.5;
      addMatte(unitBox, colPlaster, cx, 0.34, nz, 0, 0, 0, len, 0.68, 0.26);
      addSatin(unitBox, colDeskTop, cx, 0.70, nz + 0.05, 0, 0, 0, len, 0.07, 0.36);
      addMatte(unitBox, colPlaster, cx, wallH - 0.14, nz, 0, 0, 0, len, 0.28, 0.30);
      addSatin(unitBox, colBrass, cx, wallH - 0.27, nz + 0.155, 0, 0, 0, len, 0.032, 0.026);
      addSatin(unitBox, colGraphite, cx, 3.08, nz, 0, 0, 0, len, 0.07, 0.09);
      addGlass(cx, 2.34, nz, 0, 0, 0, len, 3.24, 0.03);
      const bays = Math.max(2, Math.round(len / 2.7));
      for (let i = 0; i <= bays; i++) {
        const mx = lerp(x0, x1, i / bays);
        const isPier = i % 3 === 0;
        addSatin(unitBox, isPier ? colPlaster : colGraphite, mx, (wallH - 0.12) * 0.5, nz, 0, 0, 0, isPier ? 0.28 : 0.10, wallH - 0.12, isPier ? 0.28 : 0.12);
      }
    };

    const addExtendedCurtainSpanZ = (z0, z1) => {
      const len = z1 - z0;
      if (len < 0.4) return;
      const cz = (z0 + z1) * 0.5;
      addMatte(unitBox, colPlaster, wx, 0.34, cz, 0, 0, 0, 0.26, 0.68, len);
      addSatin(unitBox, colDeskTop, wx + 0.05, 0.70, cz, 0, 0, 0, 0.36, 0.07, len);
      addMatte(unitBox, colPlaster, wx, wallH - 0.14, cz, 0, 0, 0, 0.30, 0.28, len);
      addSatin(unitBox, colBrass, wx + 0.155, wallH - 0.27, cz, 0, 0, 0, 0.026, 0.032, len);
      addSatin(unitBox, colGraphite, wx, 3.08, cz, 0, 0, 0, 0.09, 0.07, len);
      addGlass(wx, 2.34, cz, 0, 0, 0, 0.03, 3.24, len);
      const bays = Math.max(2, Math.round(len / 2.6));
      for (let i = 0; i <= bays; i++) {
        const mz = lerp(z0, z1, i / bays);
        const isPier = i % 3 === 0;
        addSatin(unitBox, isPier ? colPlaster : colGraphite, wx, (wallH - 0.12) * 0.5, mz, 0, 0, 0, isPier ? 0.28 : 0.11, wallH - 0.12, isPier ? 0.28 : 0.10);
      }
    };

    // Extend active North facade seamlessly eastward (past annex) & westward (when West is interior)
    if (northExterior) {
      addExtendedCurtainSpanX(annexX1 + 0.02, indoorMaxX);
      if (!westExterior) {
        addExtendedCurtainSpanX(indoorMinX, -floorHalfW - 0.02);
      }
    }
    // Extend active West facade seamlessly southward along South wing (when nw_corner)
    if (westExterior) {
      addExtendedCurtainSpanZ(floorHalfD + 0.02, indoorMaxZ);
    }

    // --- Cantilevered Architectural Sky-Terrace / Parapet Deck (`width 3.6m`, y = -0.06) ---
    const terraceW = 3.6;
    const deckCol =
      exteriorView === "bamboo" ? "#b8ab95"
      : exteriorView === "ocean" ? "#d6d0c4"
      : exteriorView === "twilight_city" ? "#989693"
      : "#c6bfb4";
    const deckTrimCol = toneOuterHex(pal.baseboard || "#9a8a78", neutralTone, 0.18, 0.85);
    const fasciaCol = "#6f747d";

    if (northExterior) {
      const tx0 = westExterior ? -floorHalfW - terraceW : -44.0;
      const tx1 = 46.0;
      const tLen = tx1 - tx0;
      const tCx = (tx0 + tx1) * 0.5;
      const tCz = -floorHalfD - terraceW * 0.5;
      const railZ = -floorHalfD - terraceW + 0.12;
      // Terrace slab + architectural fascia skirt dropping smoothly to exterior podium
      addMatte(unitBox, deckCol, tCx, -0.10, tCz, 0, 0, 0, tLen, 0.18, terraceW + 0.16);
      addMatte(unitBox, fasciaCol, tCx, -1.10, railZ - 0.06, 0, 0, 0, tLen, 1.95, 0.24);
      // Safety glass balustrade + brushed aluminum handrail & stanchions
      addGlass(tCx, 0.54, railZ, 0, 0, 0, tLen, 1.02, 0.032);
      addSatin(unitBox, colGraphite, tCx, 1.07, railZ, 0, 0, 0, tLen, 0.048, 0.068);
      addSatin(unitBox, deckTrimCol, tCx, 0.04, railZ, 0, 0, 0, tLen, 0.10, 0.14);
      for (let rx = tx0 + 1.5; rx <= tx1 - 1.0; rx += 3.6) {
        addSatin(unitBox, colGraphite, rx, 0.54, railZ, 0, 0, 0, 0.048, 1.04, 0.065);
        if (Math.abs(rx) < 34) {
          // Linear cedar/stone planter troughs + lush low shrubs along terrace parapet
          addSatin(unitBox, deckTrimCol, rx + 1.5, 0.20, railZ + 0.44, 0, 0, 0, 1.65, 0.42, 0.52);
          lowPlantInstances.push({ x: rx + 1.15, z: railZ + 0.44, s: 0.76, ry: rx * 0.5, yBase: 0.18 });
          lowPlantInstances.push({ x: rx + 1.85, z: railZ + 0.44, s: 0.70, ry: rx * 0.9 + 1.2, yBase: 0.18 });
          glowPoolInstances.push({ x: rx, y: 0.015, z: tCz, sx: 2.2, sz: 2.2, weight: 0.55 });
        }
      }
    }

    if (westExterior) {
      const tz0 = -floorHalfD;
      const tz1 = 36.0;
      const tLen = tz1 - tz0;
      const tCz = (tz0 + tz1) * 0.5;
      const tCx = -floorHalfW - terraceW * 0.5;
      const railX = -floorHalfW - terraceW + 0.12;
      const railZ0 = northExterior ? -floorHalfD - terraceW + 0.12 : tz0;
      const railLen = tz1 - railZ0;
      const railCz = (railZ0 + tz1) * 0.5;
      addMatte(unitBox, deckCol, tCx, -0.10, tCz, 0, 0, 0, terraceW + 0.16, 0.18, tLen);
      addMatte(unitBox, fasciaCol, railX - 0.06, -1.10, railCz, 0, 0, 0, 0.24, 1.95, railLen);
      addGlass(railX, 0.54, railCz, 0, 0, 0, 0.032, 1.02, railLen);
      addSatin(unitBox, colGraphite, railX, 1.07, railCz, 0, 0, 0, 0.068, 0.048, railLen);
      addSatin(unitBox, deckTrimCol, railX, 0.04, railCz, 0, 0, 0, 0.14, 0.10, railLen);
      for (let rz = railZ0 + 1.6; rz <= tz1 - 1.2; rz += 3.8) {
        addSatin(unitBox, colGraphite, railX, 0.54, rz, 0, 0, 0, 0.065, 1.04, 0.048);
        if (rz < 28 && rz > -floorHalfD) {
          addSatin(unitBox, deckTrimCol, railX + 0.44, 0.20, rz + 1.5, 0, 0, 0, 0.52, 0.42, 1.65);
          lowPlantInstances.push({ x: railX + 0.44, z: rz + 1.15, s: 0.76, ry: rz * 0.6, yBase: 0.18 });
          lowPlantInstances.push({ x: railX + 0.44, z: rz + 1.85, s: 0.70, ry: rz * 1.1, yBase: 0.18 });
          glowPoolInstances.push({ x: tCx, y: 0.015, z: rz, sx: 2.2, sz: 2.2, weight: 0.55 });
        }
      }
    }

    // --- Full-Bleed Deep Exterior World (Tailored to `exteriorView`, ZERO Bare SkyDome Drop-off!) ---
    const extGroundRects = [];
    const extY = exteriorView === "bamboo" ? -0.45 : -1.45;
    if (northExterior) {
      extGroundRects.push([-98, 98, -96, -floorHalfD - terraceW + 0.1]);
    }
    if (westExterior) {
      extGroundRects.push([-98, -floorHalfW - terraceW + 0.1, -floorHalfD - terraceW + 0.1, 44]);
    }

    if (exteriorView === "ocean") {
      // Coastal cliff esplanade strip hugging the sky-terrace (clean 90° peninsula corner in `nw_corner`!)
      const cliffCol = "#d9cfbe";
      const sandCol = "#e3d6be";
      if (northExterior) {
        const cx0 = westExterior ? -floorHalfW - terraceW - 2.3 : -62.0;
        const cx1 = 62.0;
        const sx0 = westExterior ? -floorHalfW - terraceW - 3.5 : -64.0;
        const sx1 = 64.0;
        addMatte(unitBox, cliffCol, (cx0 + cx1) * 0.5, -0.78, -floorHalfD - terraceW - 1.1, 0, 0, 0, cx1 - cx0, 1.35, 2.4);
        addMatte(unitBox, sandCol, (sx0 + sx1) * 0.5, -1.36, -floorHalfD - terraceW - 2.6, 0, 0, 0, sx1 - sx0, 0.24, 1.8);
      }
      if (westExterior) {
        const cz0 = northExterior ? -floorHalfD - terraceW - 2.3 : -20.0;
        const cz1 = 44.0;
        const sz0 = northExterior ? -floorHalfD - terraceW - 3.5 : -22.0;
        const sz1 = 46.0;
        addMatte(unitBox, cliffCol, -floorHalfW - terraceW - 1.1, -0.78, (cz0 + cz1) * 0.5, 0, 0, 0, 2.4, 1.35, cz1 - cz0);
        addMatte(unitBox, sandCol, -floorHalfW - terraceW - 2.6, -1.36, (sz0 + sz1) * 0.5, 0, 0, 0, 1.8, 0.24, sz1 - sz0);
      }

      // Expansive animated shimmering ocean plane (1 draw call, covers entire exterior frustum!)
      const oceanParts = extGroundRects.map(([x0, x1, z0, z1]) => makeWorldTiledQuad(x0, x1, z0, z1, extY, 10, 10));
      const oceanGeo = bag.geo(mergeNormalized(oceanParts));
      oceanParts.forEach((g) => g.dispose());
      const { mat: oceanMat, uniforms: oceanUniforms } = createOceanShaderMaterial(bag);
      oceanUniforms.uShoreNorthZ.value = -floorHalfD - terraceW - 2.4;
      oceanUniforms.uShoreWestX.value = -floorHalfW - terraceW - 2.4;
      oceanUniforms.uHasWest.value = westExterior ? 1.0 : 0.0;
      const oceanMesh = freezeStatic(new THREE.Mesh(oceanGeo, oceanMat));
      outerGroup.add(oceanMesh);
      extAnimRefs.oceanUniforms = oceanUniforms;

      // Sculpted distant coastal headlands / islands + coastal olive trees along bluff
      const islandParts = [];
      const islColA = "#7e9588";
      const islColB = "#99a79d";
      const coneG = new THREE.ConeGeometry(1, 1, 7);
      const headlands = [
        { x: -34, z: -38, rx: 14, h: 7.5, rz: 9, c: islColA },
        { x: -12, z: -48, rx: 18, h: 9.2, rz: 11, c: islColB },
        { x: 18, z: -42, rx: 16, h: 8.0, rz: 10, c: islColA },
        { x: 44, z: -36, rx: 15, h: 7.2, rz: 9, c: islColB },
      ];
      if (westExterior) {
        headlands.push(
          { x: -42, z: -12, rx: 11, h: 8.4, rz: 16, c: islColA },
          { x: -46, z: 16, rx: 12, h: 7.8, rz: 18, c: islColB },
        );
      }
      for (const hl of headlands) {
        islandParts.push({ geo: coneG, color: hl.c, matrix: makeTrs(hl.x, extY + hl.h * 0.42, hl.z, 0, hl.x * 0.2, 0, hl.rx, hl.h, hl.rz) });
      }
      coneG.dispose();
      if (islandParts.length) {
        const islGeo = bag.geo(mergeColored(islandParts));
        const islMat = bag.mat(new THREE.MeshStandardMaterial({ color: "#ffffff", vertexColors: true, roughness: 0.92 }));
        outerGroup.add(freezeStatic(new THREE.Mesh(islGeo, islMat)));
      }

      // Minimalist white sailboats gliding gently in the coastal bay (1 InstancedMesh!)
      const hullG = new THREE.BoxGeometry(0.95, 0.22, 0.36);
      const sailG = new THREE.ConeGeometry(0.42, 1.35, 3);
      const boatGeo = bag.geo(mergeColored([
        { geo: hullG, color: "#2d445c", matrix: makeTrs(0, 0.12, 0) },
        { geo: sailG, color: "#f6f8fa", matrix: makeTrs(0.05, 0.90, 0, 0, 0.2, 0, 1.0, 1.0, 0.22) },
      ]));
      hullG.dispose();
      sailG.dispose();
      const boatPositions = [
        { baseX: -18, z: -22, speed: 0.22, phase: 0.4, ry: 0.15 },
        { baseX: 8, z: -26, speed: -0.18, phase: 1.9, ry: Math.PI - 0.12 },
        { baseX: 28, z: -19, speed: 0.15, phase: 3.1, ry: 0.22 },
      ];
      if (westExterior) {
        boatPositions.push({ baseX: -26, z: 4, speed: 0.16, phase: 2.4, ry: Math.PI * 0.5 });
      }
      const boatInst = new THREE.InstancedMesh(boatGeo, bag.mat(new THREE.MeshStandardMaterial({ color: "#ffffff", vertexColors: true, roughness: 0.52 })), boatPositions.length);
      boatInst.frustumCulled = false;
      boatPositions.forEach((bp, i) => boatInst.setMatrixAt(i, makeTrs(bp.baseX, extY + 0.02, bp.z, 0, bp.ry, 0, 1.35, 1.35, 1.35)));
      boatInst.instanceMatrix.needsUpdate = true;
      bag.geo(boatInst);
      outerGroup.add(boatInst);
      extAnimRefs.sailboatInst = boatInst;
      extAnimRefs.sailboats = boatPositions;
    } else if (exteriorView === "bamboo") {
      // Expansive Kyoto stepped Zen garden ground (raked pale gravel, moss islands, reflecting pond)
      const gardenParts = extGroundRects.map(([x0, x1, z0, z1]) => makeWorldTiledQuad(x0, x1, z0, z1, extY, 8, 8));
      const gardenGeo = bag.geo(mergeNormalized(gardenParts));
      gardenParts.forEach((g) => g.dispose());
      const gardenMat = bag.mat(new THREE.MeshStandardMaterial({ color: "#d5ccb8", roughness: 0.94 }));
      outerGroup.add(freezeStatic(new THREE.Mesh(gardenGeo, gardenMat)));

      // Soft moss garden beds, stone pathways & dark tranquil reflecting pond
      const mossColA = "#6c8760";
      const mossColB = "#5a7652";
      const pondCol = "#2e4647";
      const stoneCol = "#9d9789";
      if (northExterior) {
        addMatte(unitBox, pondCol, -2, extY + 0.03, -15.5, 0, 0, 0, 22, 0.05, 6.2);
        addMatte(unitBox, mossColA, -22, extY + 0.06, -18, 0, 0.1, 0, 18, 0.12, 12);
        addMatte(unitBox, mossColB, 18, extY + 0.06, -17, 0, -0.08, 0, 22, 0.12, 11);
        addMatte(unitBox, mossColA, 0, extY + 0.08, -28, 0, 0, 0, 68, 0.16, 16);
        const stoneStartX = westExterior ? -12.0 : -18.0;
        for (let sx = stoneStartX; sx <= 24; sx += 2.6) {
          addMatte(unitCyl, stoneCol, sx, extY + 0.05, -10.8 + Math.sin(sx * 0.4) * 0.45, 0, 0, 0, 0.95, 0.08, 0.72);
        }
      }
      if (westExterior) {
        addMatte(unitBox, mossColA, -22, extY + 0.06, 6, 0, 0.06, 0, 14, 0.12, 34);
        addMatte(unitBox, pondCol, -16.5, extY + 0.03, 12, 0, 0, 0, 4.8, 0.05, 14);
      }

      // Dense Multi-Row Instanced Kyoto Bamboo Grove (1 InstancedMesh culms + canopies, rising 8m-16m!)
      const culmGeo = new THREE.CylinderGeometry(0.065, 0.085, 1.0, 6);
      const leafClumpGeo = new THREE.DodecahedronGeometry(0.45, 0);
      const bambooUnitGeo = bag.geo(mergeColored([
        { geo: culmGeo, color: "#5e8c4c", matrix: makeTrs(0, 0.50, 0) },
        { geo: leafClumpGeo, color: "#44733f", matrix: makeTrs(0.18, 0.72, 0.12, 0, 0.5, 0, 1.35, 0.45, 1.1) },
        { geo: leafClumpGeo, color: "#5c8c50", matrix: makeTrs(-0.20, 0.88, -0.14, 0, 1.7, 0, 1.45, 0.42, 1.2) },
        { geo: leafClumpGeo, color: "#709b5e", matrix: makeTrs(0.06, 1.02, 0.04, 0, 2.4, 0, 1.55, 0.40, 1.35) },
      ]));
      culmGeo.dispose();
      leafClumpGeo.dispose();

      const bambooItems = [];
      const lanternItems = [];
      if (northExterior) {
        for (let bx = -44; bx <= 46; bx += 2.3) {
          for (let row = 0; row < 4; row++) {
            const bz = -11.4 - row * 4.8 - rng() * 2.6;
            const bh = 8.2 + row * 1.9 + rng() * 3.8;
            bambooItems.push({ x: bx + (rng() - 0.5) * 1.4, z: bz, h: bh, ry: rng() * Math.PI * 2, s: 0.9 + rng() * 0.45 });
          }
        }
        for (let lx = -22; lx <= 26; lx += 8.0) {
          lanternItems.push({ x: lx, z: -10.4 });
        }
      }
      if (westExterior) {
        for (let bz = -8; bz <= 32; bz += 2.4) {
          for (let row = 0; row < 4; row++) {
            const bx = -14.8 - row * 4.8 - rng() * 2.4;
            const bh = 8.0 + row * 1.8 + rng() * 3.5;
            bambooItems.push({ x: bx, z: bz + (rng() - 0.5) * 1.4, h: bh, ry: rng() * Math.PI * 2, s: 0.9 + rng() * 0.45 });
          }
        }
        for (let lz = -2; lz <= 22; lz += 8.0) {
          lanternItems.push({ x: -13.8, z: lz });
        }
      }

      if (bambooItems.length) {
        const bInst = new THREE.InstancedMesh(
          bambooUnitGeo,
          bag.mat(new THREE.MeshStandardMaterial({ color: "#ffffff", vertexColors: true, roughness: 0.65 })),
          bambooItems.length,
        );
        bambooItems.forEach((b, i) => {
          bInst.setMatrixAt(i, makeTrs(b.x, extY, b.z, (rng() - 0.5) * 0.05, b.ry, (rng() - 0.5) * 0.05, b.s, b.h, b.s));
        });
        bInst.instanceMatrix.needsUpdate = true;
        freezeStatic(bInst);
        bag.geo(bInst);
        outerGroup.add(bInst);
      }

      // Traditional stone garden lanterns (warm glowing fireboxes at dusk/night!)
      if (lanternItems.length) {
        const lGlowParts = [];
        for (const lt of lanternItems) {
          addMatte(unitCyl, stoneCol, lt.x, extY + 0.42, lt.z, 0, 0, 0, 0.28, 0.84, 0.28);
          addMatte(unitBox, stoneCol, lt.x, extY + 1.08, lt.z, 0, 0, 0, 0.52, 0.14, 0.52);
          lGlowParts.push({ geo: unitBox, matrix: makeTrs(lt.x, extY + 0.92, lt.z, 0, 0, 0, 0.24, 0.22, 0.24) });
          glowPoolInstances.push({ x: lt.x, y: extY + 0.05, z: lt.z, sx: 2.8, sz: 2.8, weight: 0.95 });
        }
        const lanternMat = bag.mat(new THREE.MeshBasicMaterial({ color: "#ffcf78", transparent: true, opacity: 0.35 }));
        const lanternMesh = freezeStatic(new THREE.Mesh(bag.geo(mergeNormalized(lGlowParts)), lanternMat));
        outerGroup.add(lanternMesh);
        extAnimRefs.lanternMat = lanternMat;
      }

      // Soft misty distant Kyoto hills behind bamboo grove
      const hillParts = [];
      const hCone = new THREE.ConeGeometry(1, 1, 7);
      const hills = [
        { x: -38, z: -48, sx: 28, h: 16, sz: 18, c: "#6b8572" },
        { x: 0, z: -56, sx: 36, h: 19, sz: 20, c: "#789280" },
        { x: 38, z: -50, sx: 30, h: 17, sz: 18, c: "#6c8674" },
      ];
      if (westExterior) hills.push({ x: -54, z: 8, sx: 20, h: 17, sz: 34, c: "#6f8977" });
      for (const hl of hills) {
        hillParts.push({ geo: hCone, color: hl.c, matrix: makeTrs(hl.x, extY + hl.h * 0.44, hl.z, 0, 0.3, 0, hl.sx, hl.h, hl.sz) });
      }
      hCone.dispose();
      const hillGeo = bag.geo(mergeColored(hillParts));
      outerGroup.add(freezeStatic(new THREE.Mesh(hillGeo, bag.mat(new THREE.MeshStandardMaterial({ color: "#ffffff", vertexColors: true, roughness: 0.95 })))));
    } else {
      // `city` (Nordic) & `twilight_city` (Loft): Deep Urban Canyon / Rooftop Podium + Multi-Layered 3D Skyscrapers!
      const isTwilight = exteriorView === "twilight_city";
      const groundCol = isTwilight ? "#6f737d" : "#9aa4ad";
      const parkCol = isTwilight ? "#4b6152" : "#6c8c69";
      const avenueCol = isTwilight ? "#575b64" : "#7e8791";

      const cityFloorParts = extGroundRects.map(([x0, x1, z0, z1]) => makeWorldTiledQuad(x0, x1, z0, z1, extY, 12, 12));
      const cityFloorGeo = bag.geo(mergeNormalized(cityFloorParts));
      cityFloorParts.forEach((g) => g.dispose());
      outerGroup.add(freezeStatic(new THREE.Mesh(cityFloorGeo, bag.mat(new THREE.MeshStandardMaterial({ color: groundCol, roughness: 0.92 })))));

      // Urban landscaped park ribbons & sunlit boulevard stripes on podium level (clean intersection in `nw_corner`!)
      if (northExterior) {
        const avX0 = westExterior ? -20.8 : -60.0;
        const avX1 = 60.0;
        const pkX0 = westExterior ? -15.6 : -58.0;
        const pkX1 = 58.0;
        addMatte(unitBox, avenueCol, (avX0 + avX1) * 0.5, extY + 0.03, -14.2, 0, 0, 0, avX1 - avX0, 0.04, 5.2);
        addMatte(unitBox, parkCol, (pkX0 + pkX1) * 0.5, extY + 0.04, -10.5, 0, 0, 0, pkX1 - pkX0, 0.06, 2.2);
      }
      if (westExterior) {
        const avZ0 = northExterior ? -16.8 : -22.0;
        const avZ1 = 44.0;
        const pkZ0 = northExterior ? -11.6 : -20.0;
        const pkZ1 = 42.0;
        addMatte(unitBox, avenueCol, -18.2, extY + 0.03, (avZ0 + avZ1) * 0.5, 0, 0, 0, 5.2, 0.04, avZ1 - avZ0);
        addMatte(unitBox, parkCol, -14.5, extY + 0.04, (pkZ0 + pkZ1) * 0.5, 0, 0, 0, 2.2, 0.06, pkZ1 - pkZ0);
      }

      // Multi-layered 3D Instanced Architectural Skyscrapers rising 14m-42m with full-height curtain glazing & rooftop crowns!
      const towerPalette = isTwilight
        ? ["#6c7284", "#7b7f8e", "#5b6275", "#8a8584", "#636c7e"]
        : ["#aeb9c6", "#bec6ce", "#98a7b8", "#c9c4bc", "#9eb1c0"];
      const towerBodies = [];
      const towerGlassMatrices = [];
      const towerWinItems = []; // { matrix, col }

      const pushTower = (tx, tz, w, d, h) => {
        const col = towerPalette[Math.floor(rng() * towerPalette.length)];
        towerBodies.push({ x: tx, z: tz, w, d, h, col });
        // Full-height floor-by-floor architectural glazing + warm lit office bands ALL the way up to roof (`extY + h - 1.3`)!
        // Placed on BOTH visible `+Z` (south) and `+X` (east) facades facing our SE isometric camera!
        const winSpanW = w * 0.84;
        const winSpanD = d * 0.84;
        const showSouthFace = tz < -floorHalfD || tz < 22.0;
        const showEastFace = tx < -floorHalfW || tx < 26.0;
        const floorStep = 2.25;
        for (let wy = extY + 2.1; wy <= extY + h - 1.35; wy += floorStep) {
          if (showSouthFace) {
            towerGlassMatrices.push(makeTrs(tx, wy, tz + d * 0.5 + 0.025, 0, 0, 0, winSpanW, 0.92, 0.03));
          }
          if (showEastFace) {
            towerGlassMatrices.push(makeTrs(tx + w * 0.5 + 0.025, wy, tz, 0, 0, 0, 0.03, 0.92, winSpanD));
          }
          // Varied lit office segments on ~65% of floors (including upper floors visible at y=12..38m!)
          if (rng() < 0.66) {
            const litCol = rng() < 0.22 ? "#dbeafe" : (rng() < 0.5 ? "#ffe4ad" : "#ffd28a");
            if (showSouthFace) {
              const segW = winSpanW * (0.42 + rng() * 0.52);
              const offX = (rng() - 0.5) * (winSpanW - segW);
              towerWinItems.push({
                matrix: makeTrs(tx + offX, wy, tz + d * 0.5 + 0.048, 0, 0, 0, segW, 0.68, 0.025),
                col: litCol,
              });
            }
            if (showEastFace && rng() < 0.78) {
              const segD = winSpanD * (0.42 + rng() * 0.52);
              const offZ = (rng() - 0.5) * (winSpanD - segD);
              towerWinItems.push({
                matrix: makeTrs(tx + w * 0.5 + 0.048, wy, tz + offZ, 0, 0, 0, 0.025, 0.68, segD),
                col: litCol,
              });
            }
          }
        }
      };

      if (northExterior) {
        // Row 1 (mid-rise architectural neighbors across avenue, z ≈ -21)
        for (let tx = -42; tx <= 44; tx += 9.5) {
          const w = 5.4 + rng() * 2.8;
          const d = 5.2 + rng() * 2.6;
          const h = 13.5 + rng() * 10.5;
          pushTower(tx + (rng() - 0.5) * 1.4, -20.5 - rng() * 3.5, w, d, h);
        }
        // Row 2 (tall signature skyline towers, z ≈ -33)
        for (let tx = -48; tx <= 50; tx += 11.2) {
          const w = 6.2 + rng() * 3.8;
          const d = 6.0 + rng() * 3.2;
          const h = 20.0 + rng() * 15.0;
          pushTower(tx + (rng() - 0.5) * 2.0, -32.5 - rng() * 5.0, w, d, h);
        }
        // Row 3 (far silhouette towers, z ≈ -47)
        for (let tx = -54; tx <= 56; tx += 13.0) {
          const w = 7.4 + rng() * 4.0;
          const d = 6.5 + rng() * 3.4;
          const h = 24.0 + rng() * 18.0;
          pushTower(tx + (rng() - 0.5) * 2.4, -47.0 - rng() * 6.0, w, d, h);
        }
      }
      if (westExterior) {
        for (let tz = -12; tz <= 34; tz += 9.6) {
          const w = 5.4 + rng() * 2.6;
          const d = 5.4 + rng() * 2.8;
          const h = 14.0 + rng() * 12.0;
          pushTower(-24.5 - rng() * 3.2, tz + (rng() - 0.5) * 1.4, w, d, h);
        }
        for (let tz = -18; tz <= 38; tz += 11.5) {
          const w = 6.4 + rng() * 3.6;
          const d = 6.4 + rng() * 3.6;
          const h = 21.0 + rng() * 15.0;
          pushTower(-37.5 - rng() * 5.0, tz + (rng() - 0.5) * 2.0, w, d, h);
        }
      }

      if (towerBodies.length) {
        // Architectural skyscraper unit mesh: chamfered tower shaft + roof parapet trim + recessed mechanical penthouse (0 extra DC!)
        const shaftG = new THREE.BoxGeometry(1.0, 1.0, 1.0);
        const capG = new THREE.BoxGeometry(1.03, 0.022, 1.03);
        const roofDeckG = new THREE.BoxGeometry(0.88, 0.012, 0.88);
        const pentG = new THREE.BoxGeometry(0.54, 0.048, 0.54);
        const towerGeo = bag.geo(mergeColored([
          { geo: shaftG, color: "#ffffff", matrix: makeTrs(0, 0, 0) },
          { geo: capG, color: "#d6dce4", matrix: makeTrs(0, 0.494, 0) },
          { geo: roofDeckG, color: "#9ba3ae", matrix: makeTrs(0, 0.503, 0) },
          { geo: pentG, color: "#cfd6df", matrix: makeTrs(0.06, 0.526, -0.04) },
        ]));
        [shaftG, capG, roofDeckG, pentG].forEach((g) => g.dispose());

        const towerMat = bag.mat(new THREE.MeshStandardMaterial({
          color: "#ffffff",
          vertexColors: true,
          roughness: 0.72,
          metalness: 0.08,
        }));
        const towerInst = new THREE.InstancedMesh(towerGeo, towerMat, towerBodies.length);
        const colTmp = new THREE.Color();
        towerBodies.forEach((tb, i) => {
          towerInst.setMatrixAt(i, makeTrs(tb.x, extY + tb.h * 0.5, tb.z, 0, 0, 0, tb.w, tb.h, tb.d));
          towerInst.setColorAt(i, colTmp.set(tb.col));
        });
        towerInst.instanceMatrix.needsUpdate = true;
        if (towerInst.instanceColor) towerInst.instanceColor.needsUpdate = true;
        freezeStatic(towerInst);
        bag.geo(towerInst);
        outerGroup.add(towerInst);
      }

      // Daytime-visible architectural glass curtain bands spanning EVERY floor from base to roof!
      if (towerGlassMatrices.length) {
        const glassBandMat = bag.mat(new THREE.MeshStandardMaterial({
          color: isTwilight ? "#323c52" : "#4b647d",
          roughness: 0.24,
          metalness: 0.36,
        }));
        const glassBandInst = new THREE.InstancedMesh(unitBox, glassBandMat, towerGlassMatrices.length);
        towerGlassMatrices.forEach((m, i) => glassBandInst.setMatrixAt(i, m));
        glassBandInst.instanceMatrix.needsUpdate = true;
        freezeStatic(glassBandInst);
        bag.geo(glassBandInst);
        outerGroup.add(glassBandInst);
      }

      if (towerWinItems.length) {
        const winMat = bag.mat(new THREE.MeshBasicMaterial({
          color: "#ffffff",
          transparent: true,
          opacity: isTwilight ? 0.48 : 0.22,
        }));
        const winInst = new THREE.InstancedMesh(unitBox, winMat, towerWinItems.length);
        const wCol = new THREE.Color();
        towerWinItems.forEach((it, i) => {
          winInst.setMatrixAt(i, it.matrix);
          winInst.setColorAt(i, wCol.set(it.col));
        });
        winInst.instanceMatrix.needsUpdate = true;
        if (winInst.instanceColor) winInst.instanceColor.needsUpdate = true;
        freezeStatic(winInst);
        bag.geo(winInst);
        outerGroup.add(winInst);
        extAnimRefs.towerWinMat = winMat;
      }

      // Soft distant urban trees along podium park strip
      if (northExterior) {
        const treeStartX = westExterior ? -13.8 : -36.0;
        for (let tx = treeStartX; tx <= 38; tx += 5.5) {
          tallTreeInstances.push({ x: tx, z: -10.5, s: 1.15, ry: tx * 0.7, yBase: extY });
        }
      }
      if (westExterior) {
        for (let tz = -4; tz <= 28; tz += 5.8) {
          tallTreeInstances.push({ x: -14.5, z: tz, s: 1.15, ry: tz * 0.7, yBase: extY });
        }
      }
    }

    // Soft far atmospheric horizon curtain blending far exterior into sky color
    const horizonMat = bag.mat(new THREE.MeshBasicMaterial({
      color: "#c5d7e8",
      transparent: true,
      opacity: 0.36,
      depthWrite: false,
      side: THREE.DoubleSide,
    }));
    const hParts = [];
    if (northExterior) hParts.push({ geo: unitPlane, matrix: makeTrs(0, 14, -76, 0, 0, 0, 200, 38, 1) });
    if (westExterior) hParts.push({ geo: unitPlane, matrix: makeTrs(-76, 14, 0, 0, Math.PI / 2, 0, 180, 38, 1) });
    if (hParts.length) {
      outerGroup.add(freezeStatic(new THREE.Mesh(bag.geo(mergeNormalized(hParts)), horizonMat)));
      extAnimRefs.horizonMat = horizonMat;
    }
  }

  // ============================================================================
  // 8. Flush All Static Batches & Instanced Meshes (Minimal Draw Calls!)
  // ============================================================================
  let drawCallCount = 1; // outerFloorMesh

  if (satinParts.length) {
    const g = bag.geo(mergeColored(satinParts));
    const m = bag.mat(new THREE.MeshStandardMaterial({ color: "#ffffff", vertexColors: true, roughness: 0.58, metalness: 0.04 }));
    const mesh = freezeStatic(new THREE.Mesh(g, m));
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    outerGroup.add(mesh);
    drawCallCount++;
  }
  if (matteParts.length) {
    const g = bag.geo(mergeColored(matteParts));
    const m = bag.mat(new THREE.MeshStandardMaterial({ color: "#ffffff", vertexColors: true, roughness: 0.88, metalness: 0.0 }));
    const mesh = freezeStatic(new THREE.Mesh(g, m));
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    outerGroup.add(mesh);
    drawCallCount++;
  }
  if (foliageParts.length) {
    const g = bag.geo(mergeColored(foliageParts));
    const m = bag.mat(new THREE.MeshStandardMaterial({ color: "#ffffff", vertexColors: true, roughness: 0.54, side: THREE.DoubleSide }));
    const mesh = freezeStatic(new THREE.Mesh(g, m));
    outerGroup.add(mesh);
    drawCallCount++;
  }
  if (glassParts.length) {
    const g = bag.geo(mergeNormalized(glassParts));
    const mesh = freezeStatic(new THREE.Mesh(g, MAT.partitionGlass));
    outerGroup.add(mesh);
    drawCallCount++;
  }
  if (shadowParts.length) {
    const g = bag.geo(mergeNormalized(shadowParts));
    const mesh = freezeStatic(new THREE.Mesh(g, MAT.contactShadow));
    outerGroup.add(mesh);
    drawCallCount++;
  }

  // Shared outer VC InstancedMesh material (roughness 0.62, receiveShadow=false, castShadow=false)
  const instVcMat = bag.mat(new THREE.MeshStandardMaterial({
    color: "#ffffff",
    vertexColors: true,
    roughness: 0.62,
    metalness: 0.03,
  }));

  if (deskInstances.length) {
    const deskGeo = bag.geo(createOuterDeskPodGeo(pal, tc, neutralTone));
    const inst = new THREE.InstancedMesh(deskGeo, instVcMat, deskInstances.length);
    deskInstances.forEach((d, i) => inst.setMatrixAt(i, makeTrs(d.x, 0, d.z, 0, d.ry, 0)));
    inst.instanceMatrix.needsUpdate = true;
    freezeStatic(inst);
    bag.geo(inst);
    outerGroup.add(inst);
    drawCallCount++;
  }

  if (chairInstances.length) {
    const chairGeo = bag.geo(createOuterChairGeo(pal, tc, neutralTone));
    const inst = new THREE.InstancedMesh(chairGeo, instVcMat, chairInstances.length);
    chairInstances.forEach((c, i) => inst.setMatrixAt(i, makeTrs(c.x, 0, c.z, 0, c.ry, 0)));
    inst.instanceMatrix.needsUpdate = true;
    freezeStatic(inst);
    bag.geo(inst);
    outerGroup.add(inst);
    drawCallCount++;
  }

  if (lowPlantInstances.length) {
    const plantGeo = bag.geo(createLowPlantGeo(pal, neutralTone));
    const inst = new THREE.InstancedMesh(plantGeo, instVcMat, lowPlantInstances.length);
    lowPlantInstances.forEach((p, i) => inst.setMatrixAt(i, makeTrs(p.x, p.yBase || 0, p.z, 0, p.ry || 0, 0, p.s || 1, p.s || 1, p.s || 1)));
    inst.instanceMatrix.needsUpdate = true;
    freezeStatic(inst);
    bag.geo(inst);
    outerGroup.add(inst);
    drawCallCount++;
  }

  if (tallTreeInstances.length) {
    const treeGeo = bag.geo(createTallTreeGeo(pal, neutralTone));
    const inst = new THREE.InstancedMesh(treeGeo, instVcMat, tallTreeInstances.length);
    tallTreeInstances.forEach((p, i) => inst.setMatrixAt(i, makeTrs(p.x, p.yBase || 0, p.z, 0, p.ry || 0, 0, p.s || 1, p.s || 1, p.s || 1)));
    inst.instanceMatrix.needsUpdate = true;
    freezeStatic(inst);
    bag.geo(inst);
    outerGroup.add(inst);
    drawCallCount++;
  }

  // Whisper-subtle dimmed outer monitor quads (barely noticeable tonal sheen in day, soft cozy glow at night!)
  const outerScreenMat = bag.mat(new THREE.MeshBasicMaterial({
    color: "#9aa8ba",
    transparent: true,
    opacity: 0.10,
  }));
  let outerScreenInst = null;
  if (screenInstances.length) {
    outerScreenInst = new THREE.InstancedMesh(unitPlane, outerScreenMat, screenInstances.length);
    const scCol = new THREE.Color();
    const screenSwatches = ["#9aa9bc", "#9eb3b0", "#b3aca2", "#a2a8bc"];
    screenInstances.forEach((s, i) => {
      outerScreenInst.setMatrixAt(i, makeTrs(s.x, s.y, s.z, 0, s.ry, 0, s.sx, s.sy, 1));
      outerScreenInst.setColorAt(i, scCol.set(screenSwatches[i % screenSwatches.length]));
    });
    outerScreenInst.instanceMatrix.needsUpdate = true;
    if (outerScreenInst.instanceColor) outerScreenInst.instanceColor.needsUpdate = true;
    freezeStatic(outerScreenInst);
    bag.geo(outerScreenInst);
    outerGroup.add(outerScreenInst);
    drawCallCount++;
  }

  // Instanced warm radial floor glow pools (0 extra PointLights! Auto-hidden during bright daytime!)
  const outerGlowMat = bag.mat(new THREE.MeshBasicMaterial({
    map: warmGlowTex,
    color: "#ffc06a",
    transparent: true,
    opacity: 0.0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  }));
  let outerGlowInst = null;
  if (glowPoolInstances.length) {
    outerGlowInst = new THREE.InstancedMesh(unitPlane, outerGlowMat, glowPoolInstances.length);
    const gCol = new THREE.Color();
    glowPoolInstances.forEach((g, i) => {
      outerGlowInst.setMatrixAt(i, makeTrs(g.x, g.y, g.z, -Math.PI / 2, 0, 0, g.sx, g.sz, 1));
      const w = g.weight ?? 0.75;
      outerGlowInst.setColorAt(i, gCol.setRGB(w, w * 0.88, w * 0.68));
    });
    outerGlowInst.instanceMatrix.needsUpdate = true;
    if (outerGlowInst.instanceColor) outerGlowInst.instanceColor.needsUpdate = true;
    outerGlowInst.visible = false;
    freezeStatic(outerGlowInst);
    bag.geo(outerGlowInst);
    outerGroup.add(outerGlowInst);
    drawCallCount++;
  }

  // Interior corridor skylight daylight sun patches (auto-hidden at night!)
  const outerSkylightMat = bag.mat(new THREE.MeshBasicMaterial({
    map: sunbeamTex,
    color: "#fff3d6",
    transparent: true,
    opacity: 0.11,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  }));
  let outerSkylightInst = null;
  if (skylightInstances.length) {
    outerSkylightInst = new THREE.InstancedMesh(unitPlane, outerSkylightMat, skylightInstances.length);
    skylightInstances.forEach((s, i) => {
      outerSkylightInst.setMatrixAt(i, makeTrs(s.x, 0.009, s.z, -Math.PI / 2, 0, s.rz || 0, s.sx, s.sz, 1));
    });
    outerSkylightInst.instanceMatrix.needsUpdate = true;
    freezeStatic(outerSkylightInst);
    bag.geo(outerSkylightInst);
    outerGroup.add(outerSkylightInst);
    drawCallCount++;
  }

  // Zero-GC scratch objects for per-frame atmosphere updates
  const _boatM4 = new THREE.Matrix4();
  const _boatPos = new THREE.Vector3();
  const _boatQuat = new THREE.Quaternion();
  const _boatEuler = new THREE.Euler();
  const _boatScale = new THREE.Vector3(1.35, 1.35, 1.35);

  function updateAtmosphere(state) {
    const nightMix = clamp(state.nightMix ?? 0, 0, 1);
    const duskMix = clamp(state.duskMix ?? 0, 0, 1);
    const beamOp = clamp(state.beamOp ?? 0, 0, 1);
    const elapsedSec = state.elapsedSec ?? 0;
    const reducedMotion = Boolean(state.reducedMotion);

    // Whisper-subtle outer monitor glow (0.10 calm tonal in day -> 0.40 soft cozy glow at night!)
    if (outerScreenInst) {
      outerScreenMat.opacity = lerp(0.10, 0.40, Math.max(nightMix, duskMix * 0.55));
    }

    // Outer warm radial floor glow pools (0 draw calls in day, cozy 0.28 at night -> 0 extra PointLights!)
    if (outerGlowInst) {
      const glowOp = clamp(nightMix * 0.27 + duskMix * 0.14, 0, 0.30);
      outerGlowMat.opacity = glowOp;
      outerGlowInst.visible = glowOp > 0.008;
    }

    // Interior corridor skylight pools (fade softly in night/storm)
    if (outerSkylightInst) {
      const skOp = beamOp * (1.0 - nightMix * 0.78) * 0.42;
      if (state.beamColor) outerSkylightMat.color.copy(state.beamColor);
      outerSkylightMat.opacity = skOp;
      outerSkylightInst.visible = skOp > 0.008;
    }

    // Exterior city tower window lights (subtle sunlit sheen in day -> vivid warm glowing office grid at dusk/night)
    if (extAnimRefs.towerWinMat) {
      const baseOp = exteriorView === "twilight_city" ? 0.42 : 0.18;
      const winOp = clamp(baseOp + nightMix * 0.68 + duskMix * 0.42, 0, 0.88);
      extAnimRefs.towerWinMat.opacity = winOp;
      extAnimRefs.towerWinMat.visible = winOp > 0.02;
    }

    // Kyoto stone lantern firebox glow
    if (extAnimRefs.lanternMat) {
      extAnimRefs.lanternMat.opacity = clamp(0.18 + nightMix * 0.74 + duskMix * 0.46, 0, 0.92);
    }

    // Distant horizon veil color
    if (extAnimRefs.horizonMat && state.skyMid) {
      extAnimRefs.horizonMat.color.copy(state.skyMid);
      extAnimRefs.horizonMat.opacity = lerp(0.32, 0.48, nightMix);
    }

    // Animated coastal ocean shader & gliding sailboats
    if (extAnimRefs.oceanUniforms) {
      const ou = extAnimRefs.oceanUniforms;
      ou.uTime.value = elapsedSec;
      ou.uMotionScale.value = reducedMotion ? 0.0 : 1.0;
      ou.uNightMix.value = nightMix;
      ou.uDuskMix.value = duskMix;
      if (state.skyTop) ou.uTopColor.value.copy(state.skyTop);
      if (state.skyMid) ou.uMidColor.value.copy(state.skyMid);
      if (state.skyGlow) ou.uGlowColor.value.copy(state.skyGlow);
    }

    if (extAnimRefs.sailboatInst && !reducedMotion && extAnimRefs.sailboats.length) {
      const extY = -1.43;
      for (let i = 0; i < extAnimRefs.sailboats.length; i++) {
        const bp = extAnimRefs.sailboats[i];
        const drift = Math.sin(elapsedSec * 0.06 * Math.sign(bp.speed) + bp.phase) * 6.5;
        const bob = Math.sin(elapsedSec * 1.6 + bp.phase) * 0.05;
        _boatPos.set(bp.baseX + drift, extY + bob, bp.z);
        _boatEuler.set(bob * 0.4, bp.ry, Math.cos(elapsedSec * 1.3 + bp.phase) * 0.04);
        _boatQuat.setFromEuler(_boatEuler);
        _boatM4.compose(_boatPos, _boatQuat, _boatScale);
        extAnimRefs.sailboatInst.setMatrixAt(i, _boatM4);
      }
      extAnimRefs.sailboatInst.instanceMatrix.needsUpdate = true;
    }
  }

  return {
    placement,
    wallStyle,
    group: outerGroup,
    updateAtmosphere,
    drawCallCount,
  };
}
