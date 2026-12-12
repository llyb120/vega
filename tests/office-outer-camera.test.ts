import { test } from "node:test";
import assert from "node:assert/strict";
import {
  OFFICE_ARCHETYPE_IDS,
  OFFICE_THEME_IDS,
  generateOfficeLayout,
} from "../shared/office-layout";
import {
  OUTER_PLACEMENT_MODES,
  getOuterWallStyle,
  resolveOuterPlacement,
} from "../web/src/office-outer-plan.js";
import { createMapCamera } from "../web/src/use-map-camera.js";
import {
  CORE_FOCUS_RECT,
  DIORAMA_BOUNDS,
  OUTER_RENDER_RECT,
  WORLD_H,
  WORLD_W,
  gridToWorld25D,
  worldToGrid25D,
} from "../web/src/office-outer-25d.js";
import { createOfficeEngine25D } from "../web/src/office-engine-25d.js";
import { createOfficeEnginePixel } from "../web/src/office-engine-pixel.js";

const OUTER_RECT = { minX: -742, maxX: 1098, minY: -406, maxY: 794 }; // 1840 x 1200
const FOCUS_RECT = { minX: -340, maxX: 730, minY: -80, maxY: 480 };

interface ListenerMap {
  [type: string]: Array<(ev: any) => void>;
}

function createMockTarget() {
  const listeners: ListenerMap = {};
  return {
    addEventListener(type: string, fn: (ev: any) => void) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    },
    removeEventListener(type: string, fn: (ev: any) => void) {
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter((cb) => cb !== fn);
    },
    dispatch(type: string, ev: any = {}) {
      for (const fn of [...(listeners[type] || [])]) fn(ev);
    },
  };
}

function createMockViewport(width: number, height: number) {
  let w = width;
  let h = height;
  const target = createMockTarget();
  return {
    ...target,
    setSize(nextW: number, nextH: number) {
      w = nextW;
      h = nextH;
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: w, height: h };
    },
    setPointerCapture() {},
    hasPointerCapture() {
      return false;
    },
    releasePointerCapture() {},
  };
}

function assertZeroVoid(
  vis: { minX: number; maxX: number; minY: number; maxY: number },
  outer: { minX: number; maxX: number; minY: number; maxY: number },
  label: string,
) {
  const eps = 1e-4;
  assert.ok(vis.minX >= outer.minX - eps, `${label}: vis.minX (${vis.minX}) < outer.minX (${outer.minX})`);
  assert.ok(vis.maxX <= outer.maxX + eps, `${label}: vis.maxX (${vis.maxX}) > outer.maxX (${outer.maxX})`);
  assert.ok(vis.minY >= outer.minY - eps, `${label}: vis.minY (${vis.minY}) < outer.minY (${outer.minY})`);
  assert.ok(vis.maxY <= outer.maxY + eps, `${label}: vis.maxY (${vis.maxY}) > outer.maxY (${outer.maxY})`);
}

// ---------------------------------------------------------------------------
// 1. office-outer-plan.js tests
// ---------------------------------------------------------------------------

test("resolveOuterPlacement determinism, frozen return, labels, and wall styles", () => {
  assert.deepEqual([...OUTER_PLACEMENT_MODES], ["interior", "north_edge", "nw_corner"]);
  assert.equal(Object.isFrozen(OUTER_PLACEMENT_MODES), true);

  const layout = generateOfficeLayout("grp_outer_det", 0, 6);
  const p1 = resolveOuterPlacement(layout);
  const p2 = resolveOuterPlacement(layout);
  assert.deepEqual(p1, p2, "resolveOuterPlacement must be 100% deterministic");
  assert.equal(Object.isFrozen(p1), true, "placement object must be frozen");
  assert.equal(Object.isFrozen(p1.variants), true, "variants object must be frozen");
  assert.equal(p1.seed, layout.seedHash >>> 0);
  assert.equal(p1.themeId, layout.themeId);
  assert.equal(p1.exteriorView, layout.exteriorView);
  assert.equal(p1.eastInterior, true);
  assert.equal(p1.southInterior, true);

  for (const key of ["north", "west", "east", "south", "seNotch"] as const) {
    const v = p1.variants[key];
    assert.ok(Number.isInteger(v) && v >= 0 && v <= 3, `variant.${key} must be in 0..3, got ${v}`);
  }

  // Fallback hashing when seedHash is omitted
  const fb1 = resolveOuterPlacement({ groupId: "fallback_grp", layoutSeed: 0 });
  const fb2 = resolveOuterPlacement({ groupId: "fallback_grp", layoutSeed: 0 });
  assert.deepEqual(fb1, fb2);
  assert.equal(fb1.themeId, "nordic");
  assert.equal(fb1.exteriorView, "city");
  assert.ok(OUTER_PLACEMENT_MODES.includes(fb1.mode));

  // Verify exact flags, labels & getOuterWallStyle for every placement mode
  const expected: Record<
    string,
    {
      label: string;
      northExterior: boolean;
      westExterior: boolean;
      wallNorth: string;
      wallWest: string;
    }
  > = {
    interior: {
      label: "中庭大平层",
      northExterior: false,
      westExterior: false,
      wallNorth: "interior_partition",
      wallWest: "interior_partition",
    },
    north_edge: {
      label: "北向临窗翼",
      northExterior: true,
      westExterior: false,
      wallNorth: "exterior",
      wallWest: "interior_partition",
    },
    nw_corner: {
      label: "西北转角套件",
      northExterior: true,
      westExterior: true,
      wallNorth: "exterior",
      wallWest: "exterior",
    },
  };

  for (const mode of OUTER_PLACEMENT_MODES) {
    const p = resolveOuterPlacement({ ...layout, outerPlacementMode: mode });
    const exp = expected[mode];
    assert.equal(p.mode, mode);
    assert.equal(p.label, exp.label);
    assert.equal(p.northExterior, exp.northExterior);
    assert.equal(p.westExterior, exp.westExterior);
    assert.equal(p.eastInterior, true);
    assert.equal(p.southInterior, true);
    assert.deepEqual(p.variants, p1.variants, "override mode should keep deterministic variants");

    const ws = getOuterWallStyle(p);
    assert.deepEqual(ws, {
      north: exp.wallNorth,
      west: exp.wallWest,
      allowNorthWeather: exp.northExterior,
      allowWestWeather: exp.westExterior,
    });
  }
});

test("resolveOuterPlacement distributes across all 3 modes for all 4 themes & 4 archetypes independently", () => {
  const byTheme = new Map<string, Set<string>>();
  const byArchetype = new Map<string, Set<string>>();
  const modeCounts: Record<string, number> = { interior: 0, north_edge: 0, nw_corner: 0 };

  for (let i = 0; i < 600; i++) {
    const layout = generateOfficeLayout(`dist_group_${i}`, 0, 4);
    const p = resolveOuterPlacement(layout);
    modeCounts[p.mode]++;
    if (!byTheme.has(layout.themeId)) byTheme.set(layout.themeId, new Set());
    byTheme.get(layout.themeId)!.add(p.mode);
    if (!byArchetype.has(layout.archetypeId)) byArchetype.set(layout.archetypeId, new Set());
    byArchetype.get(layout.archetypeId)!.add(p.mode);
  }

  for (const mode of OUTER_PLACEMENT_MODES) {
    assert.ok(modeCounts[mode] > 120, `mode ${mode} should occur broadly across 600 groups, got ${modeCounts[mode]}`);
  }
  for (const theme of OFFICE_THEME_IDS) {
    assert.equal(byTheme.get(theme)?.size, 3, `theme ${theme} must reach all 3 outer placement modes`);
  }
  for (const arch of OFFICE_ARCHETYPE_IDS) {
    assert.equal(byArchetype.get(arch)?.size, 3, `archetype ${arch} must reach all 3 outer placement modes`);
  }
});

test("resolveOuterPlacement respects layout.outerPlacementMode and globalThis.__VEGA_OUTER_MODE__ override precedence", () => {
  const g = globalThis as Record<string, unknown>;
  const prev = g.__VEGA_OUTER_MODE__;
  try {
    const layout = generateOfficeLayout("override_grp", 0, 4);
    const natural = resolveOuterPlacement(layout);

    // Invalid global override is ignored
    g.__VEGA_OUTER_MODE__ = "invalid_mode";
    assert.equal(resolveOuterPlacement(layout).mode, natural.mode);

    // Valid global override takes effect
    g.__VEGA_OUTER_MODE__ = "nw_corner";
    assert.equal(resolveOuterPlacement(layout).mode, "nw_corner");
    assert.equal(resolveOuterPlacement(layout).westExterior, true);

    // Explicit layout.outerPlacementMode overrides globalThis.__VEGA_OUTER_MODE__
    const explicit = resolveOuterPlacement({ ...layout, outerPlacementMode: "interior" });
    assert.equal(explicit.mode, "interior");
    assert.equal(explicit.northExterior, false);
    assert.equal(explicit.westExterior, false);
  } finally {
    if (prev === undefined) delete g.__VEGA_OUTER_MODE__;
    else g.__VEGA_OUTER_MODE__ = prev;
  }
});

// ---------------------------------------------------------------------------
// 2. use-map-camera.js dual-bounds + cover-minScale + elasticGive: 0 tests
// ---------------------------------------------------------------------------

test("createMapCamera with enforceCoverMinScale + getFocusBounds guarantees zero void across all aspect ratios", () => {
  const viewports: Array<{ name: string; w: number; h: number }> = [
    { name: "16:9", w: 1440, h: 810 },
    { name: "21:9", w: 1680, h: 720 },
    { name: "4:3", w: 1024, h: 768 },
    { name: "1:1", w: 800, h: 800 },
    { name: "portrait", w: 390, h: 844 },
  ];

  const outerW = OUTER_RECT.maxX - OUTER_RECT.minX;
  const outerH = OUTER_RECT.maxY - OUTER_RECT.minY;

  for (const vp of viewports) {
    const el = createMockViewport(vp.w, vp.h);
    const camera = createMapCamera({
      minScale: 0.42,
      maxScale: 3.4,
      flyMinScale: 0.42,
      flyMaxScale: 3.4,
      elasticGive: 0,
      enforceCoverMinScale: true,
      getWorldBounds: () => OUTER_RECT,
      getFocusBounds: () => FOCUS_RECT,
    });
    camera.attach(el as any);
    camera.measureViewportRect();

    const expectedCover = Math.max(0.42, vp.w / outerW, vp.h / outerH);
    assert.ok(
      Math.abs(camera.getEffectiveMinScale() - expectedCover) < 1e-9,
      `${vp.name}: getEffectiveMinScale mismatch`,
    );

    // Extreme zoom-out attempts via flyTo, zoomBy, setScale, setTransform, wheel
    camera.flyTo(178, 194, 0.1, { instant: true });
    assert.ok(camera.cam.scale >= expectedCover - 1e-9, `${vp.name}: flyTo violated cover minScale`);
    assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, `${vp.name} after flyTo(0.1)`);

    camera.zoomBy(0.05);
    assert.ok(camera.cam.scale >= expectedCover - 1e-9, `${vp.name}: zoomBy violated cover minScale`);
    assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, `${vp.name} after zoomBy(0.05)`);

    camera.setScale(0.2);
    assert.ok(camera.cam.scale >= expectedCover - 1e-9, `${vp.name}: setScale violated cover minScale`);
    assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, `${vp.name} after setScale(0.2)`);

    // Wheel zoom-out attempt
    el.dispatch("wheel", {
      clientX: vp.w * 0.25,
      clientY: vp.h * 0.25,
      deltaY: 120,
      preventDefault() {},
    });
    assert.ok(camera.cam.scale >= expectedCover - 1e-9, `${vp.name}: wheel violated cover minScale`);
    assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, `${vp.name} after wheel`);

    // Extreme pan attempts at both minScale and zoomed-in scale
    for (const s of [expectedCover, Math.max(expectedCover * 1.4, 1.8), 2.8]) {
      for (const [tx, ty] of [
        [-5000, -5000],
        [5000, -5000],
        [-5000, 5000],
        [5000, 5000],
      ]) {
        camera.flyTo(tx, ty, s, { instant: true });
        assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, `${vp.name} flyTo(${tx},${ty},s=${s})`);
      }
      camera.setTransform(99999, 99999, s);
      assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, `${vp.name} setTransform(+inf,s=${s})`);
      camera.setTransform(-99999, -99999, s);
      assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, `${vp.name} setTransform(-inf,s=${s})`);
    }

    camera.destroy();
  }
});

test("createMapCamera resize widening clamps scale upward and preserves zero void", () => {
  const el = createMockViewport(800, 600);
  const camera = createMapCamera({
    minScale: 0.42,
    maxScale: 3.4,
    elasticGive: 0,
    enforceCoverMinScale: true,
    getWorldBounds: () => OUTER_RECT,
    getFocusBounds: () => FOCUS_RECT,
  });
  camera.attach(el as any);
  camera.measureViewportRect();

  // At 800x600, cover scale is max(800/1840, 600/1200) = 0.5
  camera.flyTo(178, 194, 0.5, { instant: true });
  assert.ok(Math.abs(camera.cam.scale - 0.5) < 1e-6);

  // Enlarge viewport to 21:9 ultrawide (2100x900) -> new cover scale is 2100/1840 = 1.1413...
  el.setSize(2100, 900);
  camera.measureViewportRect();
  camera.clampToBounds();

  const expected = 2100 / 1840;
  assert.ok(camera.cam.scale >= expected - 1e-6, `scale (${camera.cam.scale}) must clamp up to ${expected}`);
  assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, "after resize widening to 2100x900");

  // Enlarge height past outerH (1200x1600) -> new cover scale is 1600/1200 = 1.3333...
  el.setSize(1200, 1600);
  camera.measureViewportRect();
  camera.clampToBounds();

  const expectedTall = 1600 / 1200;
  assert.ok(camera.cam.scale >= expectedTall - 1e-6, `scale (${camera.cam.scale}) must clamp up to ${expectedTall}`);
  assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, "after resize heightening to 1200x1600");

  camera.destroy();
});

test("createMapCamera blocks panning viewport center outside focusBounds when zoomed in & enforces zero elastic overshoot", () => {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const mockWin = createMockTarget();
  g.window = mockWin;

  try {
    const el = createMockViewport(1280, 720);
    const camera = createMapCamera({
      minScale: 0.42,
      maxScale: 3.4,
      elasticGive: () => 0,
      enforceCoverMinScale: () => true,
      getWorldBounds: () => OUTER_RECT,
      getFocusBounds: () => FOCUS_RECT,
    });
    camera.attach(el as any);
    camera.measureViewportRect();

    // Zoom in to 2.2 so viewport is 582x327 world units (well inside outer 1840x1200)
    camera.flyTo(195, 200, 2.2, { instant: true });
    assert.ok(Math.abs(camera.cam.scale - 2.2) < 1e-6);

    // Attempt to fly far west/north/east/south into decorative outer wings
    for (const [wx, wy] of [
      [-700, 200],
      [1050, 200],
      [195, -380],
      [195, 760],
    ]) {
      camera.flyTo(wx, wy, 2.2, { instant: true });
      const centerX = (1280 * 0.5 - camera.cam.x) / camera.cam.scale;
      const centerY = (720 * 0.5 - camera.cam.y) / camera.cam.scale;
      assert.ok(
        centerX >= FOCUS_RECT.minX - 1e-4 && centerX <= FOCUS_RECT.maxX + 1e-4,
        `centerX (${centerX}) escaped focusBounds [${FOCUS_RECT.minX}, ${FOCUS_RECT.maxX}]`,
      );
      assert.ok(
        centerY >= FOCUS_RECT.minY - 1e-4 && centerY <= FOCUS_RECT.maxY + 1e-4,
        `centerY (${centerY}) escaped focusBounds [${FOCUS_RECT.minY}, ${FOCUS_RECT.maxY}]`,
      );
      assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, `focus clamp (${wx},${wy})`);
    }

    // Drag furiously past West/North focus limit -> elasticGive: 0 must produce ZERO overshoot mid-drag!
    camera.flyTo(FOCUS_RECT.minX, FOCUS_RECT.minY, 2.2, { instant: true });
    const clampedAtCorner = { x: camera.cam.x, y: camera.cam.y };
    el.dispatch("pointerdown", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 600, clientY: 360 });
    mockWin.dispatch("pointermove", { pointerId: 1, pointerType: "mouse", clientX: 2600, clientY: 2360 });
    assert.ok(
      Math.abs(camera.cam.x - clampedAtCorner.x) < 1e-6 && Math.abs(camera.cam.y - clampedAtCorner.y) < 1e-6,
      `elasticGive: 0 must not allow rubber-band overshoot (got ${camera.cam.x},${camera.cam.y} vs ${clampedAtCorner.x},${clampedAtCorner.y})`,
    );
    mockWin.dispatch("pointerup", { pointerId: 1, pointerType: "mouse", clientX: 2600, clientY: 2360 });

    // Test momentum inertia fling toward West/North edge with elasticGive: 0 -> ZERO overshoot on every RAF step!
    const prevRaf = g.requestAnimationFrame;
    const prevCaf = g.cancelAnimationFrame;
    const rafQueue: Array<(now: number) => void> = [];
    g.requestAnimationFrame = (cb: (now: number) => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    g.cancelAnimationFrame = () => {};
    try {
      const cameraInertia = createMapCamera({
        minScale: 0.42,
        maxScale: 3.4,
        inertiaPointers: "all",
        elasticGive: () => 0,
        enforceCoverMinScale: () => true,
        getWorldBounds: () => OUTER_RECT,
        getFocusBounds: () => FOCUS_RECT,
      });
      cameraInertia.attach(el as any);
      cameraInertia.measureViewportRect();
      cameraInertia.flyTo(FOCUS_RECT.minX + 10, FOCUS_RECT.minY + 10, 2.2, { instant: true });
      el.dispatch("pointerdown", { pointerId: 9, pointerType: "mouse", button: 0, clientX: 400, clientY: 300 });
      // Two moves to generate strong +X/+Y fling velocity past West/North boundary
      mockWin.dispatch("pointermove", { pointerId: 9, pointerType: "mouse", clientX: 460, clientY: 360 });
      mockWin.dispatch("pointermove", { pointerId: 9, pointerType: "mouse", clientX: 700, clientY: 600 });
      mockWin.dispatch("pointerup", { pointerId: 9, pointerType: "mouse", clientX: 700, clientY: 600 });

      let t = performance.now() + 16;
      for (let step = 0; step < 30 && rafQueue.length > 0; step++) {
        const fn = rafQueue.shift()!;
        fn(t);
        t += 16;
        const cx = (1280 * 0.5 - cameraInertia.cam.x) / cameraInertia.cam.scale;
        const cy = (720 * 0.5 - cameraInertia.cam.y) / cameraInertia.cam.scale;
        assert.ok(cx >= FOCUS_RECT.minX - 1e-4 && cx <= FOCUS_RECT.maxX + 1e-4, `inertia step ${step}: cx=${cx} escaped focus`);
        assert.ok(cy >= FOCUS_RECT.minY - 1e-4 && cy <= FOCUS_RECT.maxY + 1e-4, `inertia step ${step}: cy=${cy} escaped focus`);
        assertZeroVoid(cameraInertia.getVisibleWorldBounds(), OUTER_RECT, `inertia step ${step}`);
      }
      cameraInertia.destroy();
    } finally {
      if (prevRaf === undefined) delete g.requestAnimationFrame;
      else g.requestAnimationFrame = prevRaf;
      if (prevCaf === undefined) delete g.cancelAnimationFrame;
      else g.cancelAnimationFrame = prevCaf;
    }

    // Safety invariant: when focusBounds conflicts with outer containment (off-center focus), outer wins!
    const cameraConflict = createMapCamera({
      minScale: 0.42,
      maxScale: 3.4,
      elasticGive: 0,
      enforceCoverMinScale: true,
      getWorldBounds: () => OUTER_RECT,
      // Extreme focus pinned to far-right outer edge where centering would expose void at cover scale
      getFocusBounds: () => ({ minX: 1050, maxX: 1090, minY: 750, maxY: 790 }),
    });
    cameraConflict.attach(el as any);
    cameraConflict.measureViewportRect();
    cameraConflict.flyTo(1070, 770, cameraConflict.getEffectiveMinScale(), { instant: true });
    assertZeroVoid(cameraConflict.getVisibleWorldBounds(), OUTER_RECT, "outer wins over conflicting focusBounds");

    camera.destroy();
    cameraConflict.destroy();
  } finally {
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
  }
});

test("createMapCamera preserves 100% backward compatibility when new options are omitted (pixel / territory / stripMode)", () => {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const mockWin = createMockTarget();
  g.window = mockWin;

  try {
    const el = createMockViewport(1280, 720);
    const camera = createMapCamera({
      minScale: 0.5,
      maxScale: 3.0,
      elasticGive: 68,
      getWorldBounds: () => ({ width: 736, height: 384, padX: 48, padY: 44 }),
    });
    camera.attach(el as any);
    camera.measureViewportRect();

    // Without enforceCoverMinScale, getEffectiveMinScale equals currentMinScale (NOT cover scale ~1.7)
    assert.equal(camera.getEffectiveMinScale(), 0.5);

    // Zooming out below cover scale works and centers world inside viewport
    camera.flyTo(368, 192, 0.75, { instant: true });
    assert.ok(Math.abs(camera.cam.scale - 0.75) < 1e-6);

    // clampToBounds does NOT force scale up when enforceCoverMinScale is false
    el.setSize(1920, 1080);
    camera.measureViewportRect();
    camera.clampToBounds();
    assert.ok(Math.abs(camera.cam.scale - 0.75) < 1e-6, "legacy clampToBounds must not alter scale");

    // Elastic rubber-band still yields smoothly past bounds during drag
    camera.flyTo(368, 192, 3.0, { instant: true });
    camera.flyTo(0, 0, 3.0, { instant: true });
    const hardEdgeX = camera.cam.x;
    el.dispatch("pointerdown", { pointerId: 2, pointerType: "mouse", button: 0, clientX: 500, clientY: 300 });
    mockWin.dispatch("pointermove", { pointerId: 2, pointerType: "mouse", clientX: 900, clientY: 300 });
    assert.ok(camera.cam.x > hardEdgeX + 10, "default elasticGive > 0 must still allow rubber-band during drag");
    mockWin.dispatch("pointerup", { pointerId: 2, pointerType: "mouse", clientX: 900, clientY: 300 });

    // Dynamic toggle (stripMode vs full-screen town) works cleanly
    let stripMode = false;
    const dyn = createMapCamera({
      minScale: 0.42,
      maxScale: 3.4,
      elasticGive: () => (stripMode ? 72 : 0),
      enforceCoverMinScale: () => !stripMode,
      getWorldBounds: () => OUTER_RECT,
      getFocusBounds: () => (stripMode ? null : FOCUS_RECT),
    });
    dyn.attach(el as any);
    dyn.measureViewportRect();
    const coverFull = dyn.getEffectiveMinScale();
    assert.ok(coverFull > 1.0);
    stripMode = true;
    assert.equal(dyn.getEffectiveMinScale(), 0.42, "disabling enforceCoverMinScale dynamically restores minScale");

    camera.destroy();
    dyn.destroy();
  } finally {
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
  }
});

// ---------------------------------------------------------------------------
// 3. enablePan: false (drag disabled, click/onTap & wheel/pinch zoom enabled)
// ---------------------------------------------------------------------------

test("createMapCamera enablePan: false blocks drag & inertia while preserving onTap, wheel zoom, pinch zoom, and dynamic toggle", () => {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const prevRaf = g.requestAnimationFrame;
  const prevCaf = g.cancelAnimationFrame;
  const mockWin = createMockTarget();
  g.window = mockWin;

  const rafQueue: Array<(now: number) => void> = [];
  g.requestAnimationFrame = (cb: (now: number) => void) => {
    rafQueue.push(cb);
    return rafQueue.length;
  };
  g.cancelAnimationFrame = () => {};

  try {
    const el = createMockViewport(1280, 720);
    let panEnabled = false;
    const draggingEvents: boolean[] = [];
    const gestureStarts: string[] = [];
    const tapEvents: any[] = [];

    const camera = createMapCamera({
      minScale: 0.42,
      maxScale: 3.4,
      inertiaPointers: "all",
      elasticGive: 0,
      enforceCoverMinScale: true,
      enablePan: () => panEnabled,
      getWorldBounds: () => OUTER_RECT,
      getFocusBounds: () => FOCUS_RECT,
      onDraggingChange: (active: boolean) => draggingEvents.push(active),
      onGestureStart: (kind: string) => gestureStarts.push(kind),
      onTap: (ev: any) => tapEvents.push(ev),
    });
    camera.attach(el as any);
    camera.measureViewportRect();

    // Zoom in so panning would normally have ample room inside FOCUS_RECT
    camera.flyTo(180, 190, 2.0, { instant: true });
    const startCam = { x: camera.cam.x, y: camera.cam.y, scale: camera.cam.scale };
    gestureStarts.length = 0;

    // 1) Single-pointer drag MUST NOT pan, MUST NOT set dragging=true, MUST NOT start inertia
    el.dispatch("pointerdown", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 500, clientY: 320 });
    mockWin.dispatch("pointermove", { pointerId: 1, pointerType: "mouse", clientX: 760, clientY: 480 });
    mockWin.dispatch("pointermove", { pointerId: 1, pointerType: "mouse", clientX: 900, clientY: 540 });
    mockWin.dispatch("pointerup", { pointerId: 1, pointerType: "mouse", clientX: 900, clientY: 540 });

    assert.equal(camera.cam.x, startCam.x, "drag with enablePan:false must not change cam.x");
    assert.equal(camera.cam.y, startCam.y, "drag with enablePan:false must not change cam.y");
    assert.equal(draggingEvents.includes(true), false, "drag with enablePan:false must never set dragging=true");
    assert.equal(gestureStarts.includes("drag"), false, "drag with enablePan:false must not emit drag gestureStart");
    assert.equal(rafQueue.length, 0, "drag with enablePan:false must not schedule inertia RAF");
    assert.equal(tapEvents.length, 0, "200px drag must not fire onTap");

    // 2) Single-pointer click immediately after drag MUST fire onTap & NOT suppress click
    el.dispatch("pointerdown", { pointerId: 2, pointerType: "mouse", button: 0, clientX: 640, clientY: 360 });
    mockWin.dispatch("pointerup", { pointerId: 2, pointerType: "mouse", clientX: 642, clientY: 361 });
    assert.equal(tapEvents.length, 1, "single-pointer click must fire onTap when enablePan:false");
    assert.equal(camera.isClickSuppressed(), false, "single-pointer click must not suppress DOM click");

    // 3) Wheel zoom STILL works smoothly (zoom in and zoom back out with 0 void)
    const beforeWheelScale = camera.cam.scale;
    el.dispatch("wheel", { clientX: 640, clientY: 360, deltaY: -120, preventDefault() {} });
    assert.ok(camera.cam.scale > beforeWheelScale, "wheel zoom-in must still work when enablePan:false");
    assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, "enablePan:false wheel zoom-in");

    const zoomedInScale = camera.cam.scale;
    el.dispatch("wheel", { clientX: 640, clientY: 360, deltaY: 120, preventDefault() {} });
    assert.ok(camera.cam.scale < zoomedInScale, "wheel zoom-out must still work when enablePan:false");
    assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, "enablePan:false wheel zoom-out");

    // 4) Two-finger pinch zooms cleanly WITHOUT letting two-finger parallel slide pan freely
    camera.flyTo(180, 190, 1.8, { instant: true });
    const prePinch = { x: camera.cam.x, y: camera.cam.y, scale: camera.cam.scale };
    el.dispatch("pointerdown", { pointerId: 10, pointerType: "touch", clientX: 540, clientY: 360 });
    el.dispatch("pointerdown", { pointerId: 11, pointerType: "touch", clientX: 740, clientY: 360 });
    // Parallel slide +120px right with SAME distance (200px) -> ZERO pan!
    mockWin.dispatch("pointermove", { pointerId: 10, pointerType: "touch", clientX: 660, clientY: 360 });
    mockWin.dispatch("pointermove", { pointerId: 11, pointerType: "touch", clientX: 860, clientY: 360 });
    assert.ok(Math.abs(camera.cam.scale - prePinch.scale) < 1e-6, "parallel 2-finger slide keeps scale unchanged");
    assert.ok(Math.abs(camera.cam.x - prePinch.x) < 1e-6, "parallel 2-finger slide must NOT pan X when enablePan:false");
    assert.ok(Math.abs(camera.cam.y - prePinch.y) < 1e-6, "parallel 2-finger slide must NOT pan Y when enablePan:false");
    // Spread fingers wider (distance 200 -> 300) -> DOES zoom in cleanly with 0 void!
    mockWin.dispatch("pointermove", { pointerId: 10, pointerType: "touch", clientX: 610, clientY: 360 });
    mockWin.dispatch("pointermove", { pointerId: 11, pointerType: "touch", clientX: 910, clientY: 360 });
    assert.ok(camera.cam.scale > prePinch.scale * 1.4, "pinch spread must zoom in when enablePan:false");
    assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, "enablePan:false pinch zoom");
    mockWin.dispatch("pointerup", { pointerId: 11, pointerType: "touch", clientX: 910, clientY: 360 });
    mockWin.dispatch("pointerup", { pointerId: 10, pointerType: "touch", clientX: 610, clientY: 360 });
    assert.equal(draggingEvents.includes(true), false, "pinch with enablePan:false must not set dragging=true");

    // 5) enablePan: true STILL pans normally, and disabling mid-drag cancels cleanly
    panEnabled = true;
    camera.flyTo(180, 190, 2.0, { instant: true });
    const prePan = { x: camera.cam.x, y: camera.cam.y };
    el.dispatch("pointerdown", { pointerId: 20, pointerType: "mouse", button: 0, clientX: 640, clientY: 360 });
    mockWin.dispatch("pointermove", { pointerId: 20, pointerType: "mouse", clientX: 740, clientY: 410 });
    assert.ok(camera.cam.x > prePan.x + 50 && camera.cam.y > prePan.y + 20, "enablePan:true must pan cam.x/y");
    assert.equal(draggingEvents.at(-1), true, "enablePan:true drag must set dragging=true");

    // Disable pan mid-drag -> cancels drag immediately & freezes cam
    const midDrag = { x: camera.cam.x, y: camera.cam.y };
    panEnabled = false;
    mockWin.dispatch("pointermove", { pointerId: 20, pointerType: "mouse", clientX: 920, clientY: 520 });
    assert.equal(camera.cam.x, midDrag.x, "disabling enablePan mid-drag must immediately stop panning X");
    assert.equal(camera.cam.y, midDrag.y, "disabling enablePan mid-drag must immediately stop panning Y");
    assert.equal(draggingEvents.at(-1), false, "disabling enablePan mid-drag must clear dragging=false");
    mockWin.dispatch("pointerup", { pointerId: 20, pointerType: "mouse", clientX: 920, clientY: 520 });

    camera.destroy();
  } finally {
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
    if (prevRaf === undefined) delete g.requestAnimationFrame;
    else g.requestAnimationFrame = prevRaf;
    if (prevCaf === undefined) delete g.cancelAnimationFrame;
    else g.cancelAnimationFrame = prevCaf;
  }
});

// ---------------------------------------------------------------------------
// 4. Mobile viewport insets, touch threshold / pointercancel, double-tap & adaptive pan
// ---------------------------------------------------------------------------

test("createMapCamera getViewportInsets centers Pixel vertically above bottom sheet and preserves 2.5D zero void", () => {
  // A) Pixel mode (736x384 + padX:48, padY:44 -> worldY in [-44, 428], worldH = 472)
  const el = createMockViewport(390, 844);
  let insets = { top: 52, right: 0, bottom: 490, left: 0 };
  const pixelCam = createMapCamera({
    minScale: 0.45,
    maxScale: 3.6,
    flyMinScale: 0.45,
    flyMaxScale: 3.6,
    elasticGive: 68,
    getViewportInsets: () => insets,
    getWorldBounds: () => ({ width: 736, height: 384, padX: 48, padY: 44 }),
  });
  pixelCam.attach(el as any);
  pixelCam.measureViewportRect();

  // Case 1: sh <= effH (scale = 0.6 -> sh = 283.2 <= effH = 302) centers world midpoint (y=192) at effTop + effH*0.5 = 203px
  pixelCam.flyTo(368, 192, 0.6, { instant: true });
  const scrMidSmall = pixelCam.worldToScreen(368, 192);
  assert.ok(
    Math.abs(scrMidSmall.y - 203) < 0.5,
    `Pixel sh <= effH must center world midpoint at 203px above sheet, got ${scrMidSmall.y}`,
  );

  // Case 2: zoomed-in flyToNpc on southern NPC (y=326, scale=1.85) with centerY=209 stays cleanly above bottom sheet (y < 354)
  pixelCam.flyTo(368, 326, 1.85, { centerY: 209, instant: true });
  const scrNpc = pixelCam.worldToScreen(368, 326);
  assert.ok(
    Math.abs(scrNpc.y - 209) < 0.5,
    `Pixel zoomed flyToNpc must hold southern NPC at centerY=209px, got ${scrNpc.y}`,
  );

  // Case 3: clearing insets restores standard full-viewport vertical centering (422px)
  insets = { top: 0, right: 0, bottom: 0, left: 0 };
  pixelCam.flyTo(368, 192, 0.6, { instant: true });
  const scrMidReset = pixelCam.worldToScreen(368, 192);
  assert.ok(
    Math.abs(scrMidReset.y - 422) < 0.5,
    `Clearing insets must restore vertical center 422px, got ${scrMidReset.y}`,
  );
  pixelCam.destroy();

  // B) 2.5D mode (enforceCoverMinScale: true): outer zero-void containment ALWAYS wins even with large bottom insets
  const el25d = createMockViewport(390, 844);
  const insets25d = { top: 52, right: 0, bottom: 490, left: 0 };
  const cam25d = createMapCamera({
    minScale: 0.42,
    maxScale: 3.4,
    flyMinScale: 0.42,
    flyMaxScale: 3.4,
    elasticGive: 0,
    enforceCoverMinScale: true,
    getViewportInsets: () => insets25d,
    getWorldBounds: () => OUTER_RECT,
    getFocusBounds: () => FOCUS_RECT,
  });
  cam25d.attach(el25d as any);
  cam25d.measureViewportRect();

  const coverScale = cam25d.getEffectiveMinScale();
  for (const s of [coverScale, 1.2, 2.0]) {
    for (const [tx, ty] of [
      [-1000, -1000],
      [1200, 900],
      [178, 340],
      [-340, 480],
    ]) {
      cam25d.flyTo(tx, ty, s, { centerY: 209, instant: true });
      assertZeroVoid(cam25d.getVisibleWorldBounds(), OUTER_RECT, `2.5D insets (${tx},${ty},s=${s})`);
    }
  }
  cam25d.destroy();
});

test("createMapCamera enforces 11px touch / 6px mouse thresholds, clean pointercancel, and double-tap suppression on interactive hits", () => {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const prevRaf = g.requestAnimationFrame;
  const prevCaf = g.cancelAnimationFrame;
  const mockWin = createMockTarget();
  g.window = mockWin;

  const rafQueue: Array<(now: number) => void> = [];
  g.requestAnimationFrame = (cb: (now: number) => void) => {
    rafQueue.push(cb);
    return rafQueue.length;
  };
  g.cancelAnimationFrame = () => {};

  try {
    const el = createMockViewport(390, 844);
    let consumeTap = false;
    const taps: any[] = [];
    const doubleTaps: Array<{ x: number; y: number }> = [];

    const camera = createMapCamera({
      minScale: 0.42,
      maxScale: 3.4,
      inertiaPointers: "all",
      elasticGive: 0,
      enforceCoverMinScale: true,
      enablePan: true,
      getWorldBounds: () => OUTER_RECT,
      getFocusBounds: () => FOCUS_RECT,
      onTap: (ev: any) => {
        taps.push(ev);
        return consumeTap;
      },
      onDoubleTap: (x: number, y: number) => {
        doubleTaps.push({ x, y });
      },
    });
    camera.attach(el as any);
    camera.measureViewportRect();
    camera.flyTo(178, 194, 1.5, { instant: true });

    // 1) Touch jitter of 9px (<= 11px) must NOT drag and MUST fire onTap
    const preJitter = { x: camera.cam.x, y: camera.cam.y };
    el.dispatch("pointerdown", { pointerId: 1, pointerType: "touch", clientX: 200, clientY: 400 });
    mockWin.dispatch("pointermove", { pointerId: 1, pointerType: "touch", clientX: 209, clientY: 400 });
    mockWin.dispatch("pointerup", { pointerId: 1, pointerType: "touch", clientX: 209, clientY: 400 });
    assert.equal(camera.cam.x, preJitter.x, "9px touch jitter must not start pan");
    assert.equal(taps.length, 1, "9px touch jitter must count as tap");

    // 2) Second empty-floor touch tap within <= 300ms & <= 28px triggers onDoubleTap and suppresses click
    el.dispatch("pointerdown", { pointerId: 2, pointerType: "touch", clientX: 215, clientY: 404 });
    mockWin.dispatch("pointerup", { pointerId: 2, pointerType: "touch", clientX: 215, clientY: 404 });
    assert.equal(doubleTaps.length, 1, "rapid 2nd empty-floor tap must trigger onDoubleTap");
    assert.equal(camera.isClickSuppressed(), true, "double-tap must suppress stray DOM click");

    // 3) Interactive tap (onTap returns true) must NOT trigger onDoubleTap
    consumeTap = true;
    el.dispatch("pointerdown", { pointerId: 3, pointerType: "touch", clientX: 120, clientY: 300 });
    mockWin.dispatch("pointerup", { pointerId: 3, pointerType: "touch", clientX: 120, clientY: 300 });
    el.dispatch("pointerdown", { pointerId: 4, pointerType: "touch", clientX: 122, clientY: 302 });
    mockWin.dispatch("pointerup", { pointerId: 4, pointerType: "touch", clientX: 122, clientY: 302 });
    assert.equal(doubleTaps.length, 1, "interactive taps consumed by onTap must not trigger onDoubleTap");
    consumeTap = false;

    // 4) Touch drag of 14px (> 11px) MUST pan
    const preDragX = camera.cam.x;
    el.dispatch("pointerdown", { pointerId: 5, pointerType: "touch", clientX: 200, clientY: 400 });
    mockWin.dispatch("pointermove", { pointerId: 5, pointerType: "touch", clientX: 225, clientY: 400 });
    assert.ok(camera.cam.x > preDragX + 10, "14px+ touch move must pan");

    // 5) pointercancel mid-drag must clear activePointers cleanly, schedule ZERO inertia, and emit NO tap/doubleTap
    const tapsBeforeCancel = taps.length;
    rafQueue.length = 0;
    mockWin.dispatch("pointercancel", { pointerId: 5, pointerType: "touch", type: "pointercancel", clientX: 260, clientY: 400 });
    assert.equal(camera.activePointers.size, 0, "pointercancel must clear activePointers");
    assert.equal(camera.isInteracting(), false, "pointercancel must clear interacting state");
    assert.equal(rafQueue.length, 0, "pointercancel must not schedule inertia glide");
    assert.equal(taps.length, tapsBeforeCancel, "pointercancel must never fire onTap");

    // 6) Mouse threshold: 5px (<= 6px) taps, 8px (> 6px) pans
    const preMouseX = camera.cam.x;
    el.dispatch("pointerdown", { pointerId: 6, pointerType: "mouse", button: 0, clientX: 200, clientY: 400 });
    mockWin.dispatch("pointermove", { pointerId: 6, pointerType: "mouse", clientX: 205, clientY: 400 });
    mockWin.dispatch("pointerup", { pointerId: 6, pointerType: "mouse", clientX: 205, clientY: 400 });
    assert.equal(camera.cam.x, preMouseX, "5px mouse jitter must not pan");
    assert.equal(taps.length, tapsBeforeCancel + 1, "5px mouse click must fire onTap");

    el.dispatch("pointerdown", { pointerId: 7, pointerType: "mouse", button: 0, clientX: 200, clientY: 400 });
    mockWin.dispatch("pointermove", { pointerId: 7, pointerType: "mouse", clientX: 218, clientY: 400 });
    mockWin.dispatch("pointerup", { pointerId: 7, pointerType: "mouse", clientX: 218, clientY: 400 });
    assert.ok(camera.cam.x > preMouseX + 10, "8px+ mouse drag must pan");

    camera.destroy();
  } finally {
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
    if (prevRaf === undefined) delete g.requestAnimationFrame;
    else g.requestAnimationFrame = prevRaf;
    if (prevCaf === undefined) delete g.cancelAnimationFrame;
    else g.cancelAnimationFrame = prevCaf;
  }
});

test("overflow-aware adaptive enablePan stays locked on desktop overview and unlocks on portrait & zoomed views with zero void", () => {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const mockWin = createMockTarget();
  g.window = mockWin;

  try {
    const STUDIO_W = 1189.32;
    const STUDIO_H = 681.24;
    const el = createMockViewport(1440, 900);
    const camera = createMapCamera({
      minScale: 0.42,
      maxScale: 3.4,
      elasticGive: 0,
      enforceCoverMinScale: true,
      enablePan: () => {
        const vis = camera.getVisibleWorldBounds();
        return vis.width < STUDIO_W - 4 || vis.height < STUDIO_H - 4;
      },
      getWorldBounds: () => OUTER_RECT,
      getFocusBounds: () => FOCUS_RECT,
    });
    camera.attach(el as any);
    camera.measureViewportRect();

    // 1) Desktop 1440x900 overview (fitScale = 1.1745 -> vis = 1226x766 >= studio) -> pan LOCKED
    camera.flyTo(178.5, 193.86, 1.1745, { instant: true });
    assert.equal(camera.isPanEnabled(), false, "desktop overview where full studio fits must stay pan-locked");
    const desktopCamX = camera.cam.x;
    el.dispatch("pointerdown", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 700, clientY: 450 });
    mockWin.dispatch("pointermove", { pointerId: 1, pointerType: "mouse", clientX: 900, clientY: 450 });
    mockWin.dispatch("pointerup", { pointerId: 1, pointerType: "mouse", clientX: 900, clientY: 450 });
    assert.equal(camera.cam.x, desktopCamX, "desktop overview drag must remain locked");

    // 2) Desktop zoomed in (scale = 1.8 -> vis = 800x500 < studio) -> pan AUTO-UNLOCKS with 0 void
    camera.flyTo(178.5, 193.86, 1.8, { instant: true });
    assert.equal(camera.isPanEnabled(), true, "desktop zoomed view must auto-unlock pan");
    const zoomedCamX = camera.cam.x;
    el.dispatch("pointerdown", { pointerId: 2, pointerType: "mouse", button: 0, clientX: 700, clientY: 450 });
    mockWin.dispatch("pointermove", { pointerId: 2, pointerType: "mouse", clientX: 860, clientY: 450 });
    mockWin.dispatch("pointerup", { pointerId: 2, pointerType: "mouse", clientX: 860, clientY: 450 });
    assert.ok(camera.cam.x > zoomedCamX + 80, "zoomed desktop drag must pan smoothly");
    assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, "desktop zoomed adaptive pan");

    // 3) Portrait phone 390x844 overview (coverMin = 0.7033 -> vis = 554.5x1200 < studio width) -> pan AUTO-UNLOCKS with 0 void
    el.setSize(390, 844);
    camera.measureViewportRect();
    const coverMin = camera.getEffectiveMinScale();
    camera.flyTo(178.5, 193.86, coverMin, { instant: true });
    assert.equal(camera.isPanEnabled(), true, "portrait overview where studio overflows width must auto-unlock pan");
    const portraitStartX = camera.cam.x;
    el.dispatch("pointerdown", { pointerId: 3, pointerType: "touch", clientX: 300, clientY: 420 });
    mockWin.dispatch("pointermove", { pointerId: 3, pointerType: "touch", clientX: 40, clientY: 420 });
    mockWin.dispatch("pointerup", { pointerId: 3, pointerType: "touch", clientX: 40, clientY: 420 });
    assert.ok(camera.cam.x < portraitStartX - 150, "portrait touch drag must pan east toward bedroom");
    assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, "portrait overview adaptive pan east");

    el.dispatch("pointerdown", { pointerId: 4, pointerType: "touch", clientX: 40, clientY: 420 });
    mockWin.dispatch("pointermove", { pointerId: 4, pointerType: "touch", clientX: 380, clientY: 420 });
    mockWin.dispatch("pointerup", { pointerId: 4, pointerType: "touch", clientX: 380, clientY: 420 });
    assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, "portrait overview adaptive pan west");

    camera.destroy();
  } finally {
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
  }
});

test("Pixel overview fits between the live controls without resetting a selected camera preset", () => {
  const canvas = { ...createMockViewport(1280, 720), getContext: () => ({}) };
  const office = createOfficeEnginePixel(canvas as unknown as HTMLCanvasElement, { groupId: "hud-fit" });
  const assertClear = (top: number, bottom: number) => {
    const { width, height } = canvas.getBoundingClientRect();
    const { x, y, scale } = office.getCamera();
    // Exclude the transparent canvas border and the shadow under the floor.
    const roof = y + 10 * scale;
    const floor = y + 368 * scale;
    assert.ok(roof >= top - 1 && floor <= height - bottom + 1, "walls must clear both rows");
    assert.ok(Math.abs(roof + floor - (height + top - bottom)) <= 2, "center in visible area");
    if (width >= height) {
      assert.ok(Math.abs(x + 368 * scale - width / 2) <= 1, "keep horizontal center");
      assert.ok(x + 6 * scale >= 11 && x + 730 * scale <= width - 11, "include the whole east wing");
      assert.ok(x + 6 * scale <= 13 || roof <= top + 1, "use the available width or height");
    } else {
      assert.ok(roof <= top + 1 && floor >= height - bottom - 1, "fill the portrait viewport vertically");
    }
  };
  try {
    office.setHudInsets({ top: 54, bottom: 62 });
    for (const [w, h] of [[1280, 720], [1440, 900], [2560, 1440], [3840, 2160], [1024, 768]]) {
      canvas.setSize(w, h);
      office.resize();
      assertClear(54, 62);
    }
    canvas.setSize(940, 600);
    office.resize();
    office.setHudInsets({ top: 106, bottom: 110 });
    assertClear(106, 110);

    const overview = office.getCamera().scale;
    office.flyToPreset("desks");
    const desks = office.getCamera().scale;
    assert.ok(desks > overview);
    office.setHudInsets({ top: 106, bottom: 157 });
    assert.equal(office.getCamera().scale, desks, "a new unread row must preserve desk zoom");
    office.resetCamera();
    assertClear(106, 157);

    // On a window resize the toolbar observer can fire before the canvas observer.
    canvas.setSize(844, 390);
    office.setHudInsets({ top: 80, bottom: 50 });
    office.resize();
    assertClear(80, 50);
    canvas.setSize(390, 844);
    office.resize();
    office.setHudInsets({ top: 106, bottom: 157 });
    assertClear(106, 157);
    office.setHudInsets({ top: 108, bottom: 110 });
    assertClear(108, 110);
    // Classic, mirrored, atrium and panoramic desk arrangements.
    for (const id of ["d0", "d2", "d6", "d8"]) {
      const layout = generateOfficeLayout(id, 0, 6);
      const hasVisibleDesk = () => {
        const { x, scale } = office.getCamera();
        return layout.desks.some((desk) =>
          x + desk.gx * 16 * scale >= 0 && x + (desk.gx + desk.gw) * 16 * scale <= 390);
      };
      office.setLayout(layout);
      assertClear(108, 110);
      assert.ok(hasVisibleDesk(), "portrait opens on a full workstation, even in split layouts");
      office.flyToPreset("desks");
      assert.ok(hasVisibleDesk(), "the desk preset must not zoom into an aisle");
      office.resetCamera();
    }
    office.zoomBy(0.1, { animate: false });
    assert.ok(office.getCamera().scale * 736 <= 390, "can still zoom out to see the full width");
  } finally {
    office.destroy();
  }
});

test("2.5D & Pixel engines expose setViewportInsets and apply portrait scale & mobile DPR caps cleanly", () => {
  function createMockCanvas(width: number, height: number) {
    const target = createMockTarget();
    const noopCtx: Record<string, any> = {
      imageSmoothingEnabled: false,
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      lineJoin: "miter",
      globalAlpha: 1,
      globalCompositeOperation: "source-over",
      font: "12px sans-serif",
      textAlign: "left",
      textBaseline: "alphabetic",
      clearRect() {},
      fillRect() {},
      strokeRect() {},
      drawImage() {},
      save() {},
      restore() {},
      beginPath() {},
      closePath() {},
      moveTo() {},
      lineTo() {},
      arcTo() {},
      quadraticCurveTo() {},
      bezierCurveTo() {},
      arc() {},
      ellipse() {},
      rect() {},
      clip() {},
      fill() {},
      stroke() {},
      setLineDash() {},
      setTransform() {},
      translate() {},
      scale() {},
      rotate() {},
      fillText() {},
      measureText(str: string) {
        return { width: String(str || "").length * 7 };
      },
      createLinearGradient() {
        return { addColorStop() {} };
      },
      createRadialGradient() {
        return { addColorStop() {} };
      },
    };
    return {
      ...target,
      width,
      height,
      clientWidth: width,
      clientHeight: height,
      style: { cursor: "" },
      getContext() {
        return noopCtx;
      },
      getBoundingClientRect() {
        return { left: 0, top: 0, width, height };
      },
      setPointerCapture() {},
      hasPointerCapture() {
        return false;
      },
      releasePointerCapture() {},
    };
  }

  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const mockWin = {
    ...createMockTarget(),
    innerWidth: 390,
    innerHeight: 844,
    devicePixelRatio: 3,
    matchMedia: (q: string) => ({ matches: q.includes("coarse"), addEventListener() {}, removeEventListener() {} }),
  };
  g.window = mockWin;

  try {
    const layout = generateOfficeLayout("mobile_portrait_test", 0, 4);

    // 1) Pixel engine on portrait 390x844 mobile (DPR=3 -> capped <= 1.5; portrait baseScale ~1.209)
    const pixelCanvas = createMockCanvas(390, 844);
    const pixelEngine = createOfficeEnginePixel(pixelCanvas as any, { layout });
    assert.equal(typeof (pixelEngine as any).setViewportInsets, "function", "Pixel engine must expose setViewportInsets");
    assert.equal(pixelCanvas.width, Math.round(390 * 1.5), "Pixel mobile DPR must cap at 1.5");
    const pixelCam = pixelEngine.getCamera();
    assert.ok(
      pixelCam.scale >= 1.15 && pixelCam.scale <= 1.25,
      `Pixel 390x844 portrait baseScale should be ~1.21 (got ${pixelCam.scale})`,
    );
    (pixelEngine as any).setViewportInsets({ top: 52, right: 0, bottom: 490, left: 0 });
    (pixelEngine as any).setViewportInsets({ top: 0, right: 0, bottom: 0, left: 0 });
    pixelEngine.destroy();

    // 2) 2.5D engine on portrait 390x844 mobile (DPR=3 -> capped <= 1.5) + south-side NPC bottom-sheet flyToNpc framing
    const canvas25d = createMockCanvas(390, 844);
    const engine25d = createOfficeEngine25D(canvas25d as any, { layout });
    assert.equal(typeof (engine25d as any).setViewportInsets, "function", "2.5D engine must expose setViewportInsets");
    assert.equal(canvas25d.width, Math.round(390 * 1.5), "2.5D mobile DPR must cap at 1.5");
    engine25d.applySnapshot({
      groupId: layout.groupId,
      groupName: "测试工作室",
      town: { townHour: 11, townDay: 1, dayPhase: "day", weather: "sun" },
      npcs: [
        {
          employeeId: "emp-south",
          name: "南区同事",
          zone: "gate",
          slotId: "gate_dock_1",
          activity: "idle",
        },
      ],
      trophies: [],
    } as any);
    (engine25d as any).setViewportInsets({ top: 96, right: 0, bottom: 490, left: 0 });
    engine25d.flyToNpc("emp-south");
    const cam25d = engine25d.getCamera();
    // South-side NPC must zoom enough so bottom zero-void holds AND NPC sits cleanly above drawerTop=354px!
    assert.ok(cam25d.scale >= 1.35, `2.5D bottom-sheet flyToNpc scale must be >= 1.35 (got ${cam25d.scale})`);
    const vis25d = {
      minX: -cam25d.x / cam25d.scale,
      maxX: (390 - cam25d.x) / cam25d.scale,
      minY: -cam25d.y / cam25d.scale,
      maxY: (844 - cam25d.y) / cam25d.scale,
    };
    assertZeroVoid(vis25d, OUTER_RENDER_RECT, "2.5D south NPC bottom-sheet flyToNpc");
    // Compute exact 3/4 world Y of gate_dock_1 and verify it projects cleanly at centerY (~230px, well above drawerTop=354px)
    const gateSlot = layout.slots.gate_dock_1;
    const gateWp = gridToWorld25D(gateSlot.gx + 0.5, gateSlot.gy + 0.5, 0.9);
    const southScrY = cam25d.y + gateWp.y * cam25d.scale;
    assert.ok(
      southScrY >= 96 && southScrY <= 260,
      `2.5D south NPC (wp.y=${gateWp.y.toFixed(1)}) must project cleanly above 58dvh drawer top (354px), got ${southScrY.toFixed(1)}`,
    );
    (engine25d as any).setViewportInsets({ top: 0, right: 0, bottom: 0, left: 0 });
    engine25d.destroy();
  } finally {
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
  }
});

test("3/4 manga diorama OUTER_RENDER_RECT (2048x1152), gridToWorld25D/worldToGrid25D round-trip, and zero-void framing", () => {
  assert.equal(WORLD_W, 2048);
  assert.equal(WORLD_H, 1152);
  assert.deepEqual(
    { minX: OUTER_RENDER_RECT.minX, maxX: OUTER_RENDER_RECT.maxX, minY: OUTER_RENDER_RECT.minY, maxY: OUTER_RENDER_RECT.maxY },
    { minX: 0, maxX: 2048, minY: 0, maxY: 1152 },
  );
  assert.ok(DIORAMA_BOUNDS.minX > OUTER_RENDER_RECT.minX && DIORAMA_BOUNDS.maxX < OUTER_RENDER_RECT.maxX);
  assert.ok(DIORAMA_BOUNDS.minY > OUTER_RENDER_RECT.minY && DIORAMA_BOUNDS.maxY < OUTER_RENDER_RECT.maxY);
  assert.ok(CORE_FOCUS_RECT.minX >= DIORAMA_BOUNDS.minX && CORE_FOCUS_RECT.maxX <= DIORAMA_BOUNDS.maxX);

  // Exact gridToWorld25D / worldToGrid25D round-trip across main floor & east bedroom annex
  for (const [gx, gy] of [
    [1, 5],
    [18.5, 13.5],
    [36, 21],
    [41.5, 8.5],
    [45, 12],
  ]) {
    const wp = gridToWorld25D(gx, gy, 0);
    const back = worldToGrid25D(wp.x, wp.y);
    assert.ok(Math.abs(back.gx - gx) < 1e-9, `gx round-trip mismatch for (${gx},${gy})`);
    assert.ok(Math.abs(back.gy - gy) < 1e-9, `gy round-trip mismatch for (${gx},${gy})`);
    const wpElev = gridToWorld25D(gx, gy, 1);
    assert.equal(wpElev.x, wp.x, "3/4 elevation must shift strictly along Y");
    assert.ok(wpElev.y < wp.y, "positive elevation must lift upward (-Y)");
  }

  // Zero-void invariant using the live 2048x1152 OUTER_RENDER_RECT & CORE_FOCUS_RECT across aspect ratios
  for (const [w, h] of [
    [1440, 900],
    [1680, 720],
    [1024, 768],
    [390, 844],
  ]) {
    const el = createMockViewport(w, h);
    const camera = createMapCamera({
      minScale: 0.42,
      maxScale: 3.4,
      elasticGive: 0,
      enforceCoverMinScale: true,
      getWorldBounds: () => OUTER_RENDER_RECT,
      getFocusBounds: () => CORE_FOCUS_RECT,
    });
    camera.attach(el as any);
    camera.measureViewportRect();
    const minS = camera.getEffectiveMinScale();
    for (const s of [minS, Math.max(minS * 1.5, 1.4), 2.4]) {
      for (const [tx, ty] of [
        [-2000, -2000],
        [4000, -2000],
        [-2000, 4000],
        [4000, 4000],
      ]) {
        camera.flyTo(tx, ty, s, { instant: true });
        assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RENDER_RECT, `3/4 ${w}x${h} s=${s}`);
      }
    }
    camera.destroy();
  }
});

test("2.5D (Option A cover) and Pixel lock PC desktop pan/zoom while unlocking mobile pan, pinch-zoom, double-tap, and orientation flips", () => {
  function createInteractiveMockCanvas(initialW: number, initialH: number) {
    const target = createMockTarget();
    let cssW = initialW;
    let cssH = initialH;
    let backingW = initialW;
    let backingH = initialH;
    const noopCtx: Record<string, any> = {
      imageSmoothingEnabled: false,
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      lineJoin: "miter",
      globalAlpha: 1,
      globalCompositeOperation: "source-over",
      font: "12px sans-serif",
      textAlign: "left",
      textBaseline: "alphabetic",
      clearRect() {},
      fillRect() {},
      strokeRect() {},
      drawImage() {},
      save() {},
      restore() {},
      beginPath() {},
      closePath() {},
      moveTo() {},
      lineTo() {},
      arcTo() {},
      quadraticCurveTo() {},
      bezierCurveTo() {},
      arc() {},
      ellipse() {},
      rect() {},
      clip() {},
      fill() {},
      stroke() {},
      setLineDash() {},
      setTransform() {},
      translate() {},
      scale() {},
      rotate() {},
      fillText() {},
      measureText(str: string) {
        return { width: String(str || "").length * 7 };
      },
      createLinearGradient() {
        return { addColorStop() {} };
      },
      createRadialGradient() {
        return { addColorStop() {} };
      },
    };
    return {
      ...target,
      get width() { return backingW; },
      set width(v: number) { backingW = v; },
      get height() { return backingH; },
      set height(v: number) { backingH = v; },
      get clientWidth() { return cssW; },
      get clientHeight() { return cssH; },
      style: { cursor: "" },
      setViewport(nextW: number, nextH: number) {
        cssW = nextW;
        cssH = nextH;
      },
      getContext() {
        return noopCtx;
      },
      getBoundingClientRect() {
        return { left: 0, top: 0, width: cssW, height: cssH };
      },
      setPointerCapture() {},
      hasPointerCapture() {
        return false;
      },
      releasePointerCapture() {},
    };
  }

  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;

  function makeMockWin(innerWidth: number, innerHeight: number, coarse: boolean) {
    return {
      ...createMockTarget(),
      innerWidth,
      innerHeight,
      devicePixelRatio: coarse ? 2 : 1,
      matchMedia: (q: string) => ({
        matches: coarse && q.includes("coarse"),
        addEventListener() {},
        removeEventListener() {},
      }),
    };
  }

  try {
    const layout = generateOfficeLayout("mobile_camera_compat_test", 0, 4);

    // --- 1) PC Desktop (1440x900, pointer: fine): BOTH 2.5D and Pixel keep pan & zoom strictly LOCKED ---
    const pcWin = makeMockWin(1440, 900, false);
    g.window = pcWin;

    for (const [label, factory] of [
      ["2.5D", createOfficeEngine25D],
      ["Pixel", createOfficeEnginePixel],
    ] as const) {
      const c = createInteractiveMockCanvas(1440, 900);
      const eng = factory(c as any, { layout });
      const before = eng.getCamera();

      // Mouse drag must NOT move camera on PC
      c.dispatch("pointerdown", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 700, clientY: 450 });
      pcWin.dispatch("pointermove", { pointerId: 1, pointerType: "mouse", clientX: 900, clientY: 450 });
      pcWin.dispatch("pointerup", { pointerId: 1, pointerType: "mouse", clientX: 900, clientY: 450 });
      assert.equal(eng.getCamera().x, before.x, `${label} PC mouse drag must remain locked`);

      // Mouse wheel must NOT zoom on PC
      let wheelPrevented = false;
      c.dispatch("wheel", {
        clientX: 720,
        clientY: 450,
        deltaY: -120,
        preventDefault() { wheelPrevented = true; },
      });
      assert.equal(wheelPrevented, false, `${label} PC wheel must stay ignored`);
      assert.equal(eng.getCamera().scale, before.scale, `${label} PC wheel must not zoom`);

      // Double-click must NOT zoom on PC
      c.dispatch("pointerdown", { pointerId: 2, pointerType: "mouse", button: 0, clientX: 40, clientY: 40 });
      pcWin.dispatch("pointerup", { pointerId: 2, pointerType: "mouse", clientX: 40, clientY: 40 });
      c.dispatch("pointerdown", { pointerId: 3, pointerType: "mouse", button: 0, clientX: 40, clientY: 40 });
      pcWin.dispatch("pointerup", { pointerId: 3, pointerType: "mouse", clientX: 40, clientY: 40 });
      assert.equal(eng.getCamera().scale, before.scale, `${label} PC double-click must not zoom`);

      eng.destroy();
    }

    // --- 2) Mobile Portrait (390x844, pointer: coarse): 2.5D Option A (cover min, pan + pinch-in + zero void) ---
    const mobWin = makeMockWin(390, 844, true);
    g.window = mobWin;

    const c25 = createInteractiveMockCanvas(390, 844);
    const eng25 = createOfficeEngine25D(c25 as any, { layout });
    const start25 = eng25.getCamera();
    const expectedCoverMin = 844 / 1152;
    assert.ok(
      Math.abs(start25.scale - expectedCoverMin) < 0.01,
      `2.5D portrait starts at coverMin (~${expectedCoverMin.toFixed(3)}, got ${start25.scale.toFixed(3)})`,
    );

    // 2a) Single-finger touch drag smoothly pans east toward bedroom with zero void
    c25.dispatch("pointerdown", { pointerId: 10, pointerType: "touch", clientX: 330, clientY: 420 });
    mobWin.dispatch("pointermove", { pointerId: 10, pointerType: "touch", clientX: 40, clientY: 420 });
    mobWin.dispatch("pointerup", { pointerId: 10, pointerType: "touch", clientX: 40, clientY: 420 });
    const afterPan25 = eng25.getCamera();
    assert.ok(afterPan25.x < start25.x - 180, `2.5D portrait touch pan must scroll east (from ${start25.x} to ${afterPan25.x})`);
    assertZeroVoid(
      {
        minX: -afterPan25.x / afterPan25.scale,
        maxX: (390 - afterPan25.x) / afterPan25.scale,
        minY: -afterPan25.y / afterPan25.scale,
        maxY: (844 - afterPan25.y) / afterPan25.scale,
      },
      OUTER_RENDER_RECT,
      "2.5D portrait single-finger pan",
    );

    // 2b) Two-finger pinch-in zooms IN smoothly (> coverMin) while preserving zero void
    c25.dispatch("pointerdown", { pointerId: 11, pointerType: "touch", clientX: 160, clientY: 420 });
    c25.dispatch("pointerdown", { pointerId: 12, pointerType: "touch", clientX: 230, clientY: 420 });
    mobWin.dispatch("pointermove", { pointerId: 11, pointerType: "touch", clientX: 90, clientY: 420 });
    mobWin.dispatch("pointermove", { pointerId: 12, pointerType: "touch", clientX: 300, clientY: 420 });
    mobWin.dispatch("pointerup", { pointerId: 11, pointerType: "touch", clientX: 90, clientY: 420 });
    mobWin.dispatch("pointerup", { pointerId: 12, pointerType: "touch", clientX: 300, clientY: 420 });
    const afterZoomIn25 = eng25.getCamera();
    assert.ok(
      afterZoomIn25.scale > start25.scale * 1.8,
      `2.5D portrait pinch-out must zoom in smoothly (got ${afterZoomIn25.scale.toFixed(3)} vs ${start25.scale.toFixed(3)})`,
    );
    assertZeroVoid(
      {
        minX: -afterZoomIn25.x / afterZoomIn25.scale,
        maxX: (390 - afterZoomIn25.x) / afterZoomIn25.scale,
        minY: -afterZoomIn25.y / afterZoomIn25.scale,
        maxY: (844 - afterZoomIn25.y) / afterZoomIn25.scale,
      },
      OUTER_RENDER_RECT,
      "2.5D portrait pinch zoom-in",
    );

    // 2c) Two-finger pinch-out clamps strictly at coverMin (Option A: NEVER exposes black bars/void!)
    c25.dispatch("pointerdown", { pointerId: 13, pointerType: "touch", clientX: 40, clientY: 420 });
    c25.dispatch("pointerdown", { pointerId: 14, pointerType: "touch", clientX: 350, clientY: 420 });
    mobWin.dispatch("pointermove", { pointerId: 13, pointerType: "touch", clientX: 185, clientY: 420 });
    mobWin.dispatch("pointermove", { pointerId: 14, pointerType: "touch", clientX: 205, clientY: 420 });
    mobWin.dispatch("pointerup", { pointerId: 13, pointerType: "touch", clientX: 185, clientY: 420 });
    mobWin.dispatch("pointerup", { pointerId: 14, pointerType: "touch", clientX: 205, clientY: 420 });
    const afterZoomOut25 = eng25.getCamera();
    assert.ok(
      afterZoomOut25.scale >= expectedCoverMin - 0.002,
      `2.5D Option A pinch zoom-out must clamp at coverMin >= ${expectedCoverMin.toFixed(3)} (got ${afterZoomOut25.scale.toFixed(3)})`,
    );
    assertZeroVoid(
      {
        minX: -afterZoomOut25.x / afterZoomOut25.scale,
        maxX: (390 - afterZoomOut25.x) / afterZoomOut25.scale,
        minY: -afterZoomOut25.y / afterZoomOut25.scale,
        maxY: (844 - afterZoomOut25.y) / afterZoomOut25.scale,
      },
      OUTER_RENDER_RECT,
      "2.5D portrait Option A pinch zoom-out",
    );

    // 2d) Virtual keyboard shrink (390x844 -> 390x360, width unchanged) must NOT reset orientation,
    //     while real rotation (390x360 -> 844x390, width changed >= 80) resets to landscape overview cleanly!
    eng25.zoomBy(1.6, { animate: false });
    const zoomedBeforeKb = eng25.getCamera().scale;
    c25.setViewport(390, 360);
    mobWin.innerWidth = 390;
    mobWin.innerHeight = 360;
    eng25.resize();
    assert.ok(
      Math.abs(eng25.getCamera().scale - zoomedBeforeKb) < 0.01,
      "2.5D virtual keyboard resize must preserve current zoom",
    );
    c25.setViewport(844, 390);
    mobWin.innerWidth = 844;
    mobWin.innerHeight = 390;
    eng25.resize();
    const landscape25 = eng25.getCamera();
    assert.ok(
      landscape25.scale < 0.55,
      `2.5D real orientation flip to 844x390 must re-fit landscape overview (got ${landscape25.scale.toFixed(3)})`,
    );
    eng25.destroy();

    // --- 3) Mobile Portrait (390x844, pointer: coarse): Pixel unlocks pan + pinch zoom-out to 100% full width ---
    const pixWin = makeMockWin(390, 844, true);
    g.window = pixWin;

    const cPix = createInteractiveMockCanvas(390, 844);
    const engPix = createOfficeEnginePixel(cPix as any, { layout });
    const startPix = engPix.getCamera();
    assert.ok(startPix.scale >= 1.15 && startPix.scale <= 1.25, `Pixel portrait baseScale ~1.21 (got ${startPix.scale})`);

    // 3a) Single-finger touch drag pans left/right smoothly
    cPix.dispatch("pointerdown", { pointerId: 20, pointerType: "touch", clientX: 320, clientY: 420 });
    pixWin.dispatch("pointermove", { pointerId: 20, pointerType: "touch", clientX: 60, clientY: 420 });
    pixWin.dispatch("pointerup", { pointerId: 20, pointerType: "touch", clientX: 60, clientY: 420 });
    assert.ok(engPix.getCamera().x < startPix.x - 150, "Pixel portrait touch drag must pan smoothly");

    // 3b) Two-finger pinch-out reveals 100% studio width (~0.51)
    cPix.dispatch("pointerdown", { pointerId: 21, pointerType: "touch", clientX: 50, clientY: 420 });
    cPix.dispatch("pointerdown", { pointerId: 22, pointerType: "touch", clientX: 340, clientY: 420 });
    pixWin.dispatch("pointermove", { pointerId: 21, pointerType: "touch", clientX: 165, clientY: 420 });
    pixWin.dispatch("pointermove", { pointerId: 22, pointerType: "touch", clientX: 225, clientY: 420 });
    pixWin.dispatch("pointerup", { pointerId: 21, pointerType: "touch", clientX: 165, clientY: 420 });
    pixWin.dispatch("pointerup", { pointerId: 22, pointerType: "touch", clientX: 225, clientY: 420 });
    const zoomedOutPix = engPix.getCamera();
    assert.ok(
      zoomedOutPix.scale < 0.65 && zoomedOutPix.scale >= 0.48,
      `Pixel portrait pinch-out must reveal full studio width ~0.51 (got ${zoomedOutPix.scale.toFixed(3)})`,
    );

    // 3c) Two-finger pinch-in zooms in smoothly for detail
    cPix.dispatch("pointerdown", { pointerId: 23, pointerType: "touch", clientX: 160, clientY: 420 });
    cPix.dispatch("pointerdown", { pointerId: 24, pointerType: "touch", clientX: 230, clientY: 420 });
    pixWin.dispatch("pointermove", { pointerId: 23, pointerType: "touch", clientX: 60, clientY: 420 });
    pixWin.dispatch("pointermove", { pointerId: 24, pointerType: "touch", clientX: 330, clientY: 420 });
    pixWin.dispatch("pointerup", { pointerId: 23, pointerType: "touch", clientX: 60, clientY: 420 });
    pixWin.dispatch("pointerup", { pointerId: 24, pointerType: "touch", clientX: 330, clientY: 420 });
    assert.ok(
      engPix.getCamera().scale > 1.5,
      `Pixel portrait pinch-in must zoom in smoothly (got ${engPix.getCamera().scale.toFixed(3)})`,
    );

    // 3d) Resizing from narrow/mobile zoomed-in back to desktop PC landscape resets cleanly and locks
    cPix.setViewport(1440, 900);
    g.window = makeMockWin(1440, 900, false);
    engPix.resize();
    const afterPcPix = engPix.getCamera();
    assert.ok(
      afterPcPix.scale > 1.5 && afterPcPix.scale < 2.2,
      `Pixel resize back to PC 1440x900 must reset cleanly to desktop overview (got ${afterPcPix.scale.toFixed(3)})`,
    );
    engPix.destroy();
  } finally {
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
  }
});
