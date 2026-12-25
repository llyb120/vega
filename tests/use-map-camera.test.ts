import { test } from "node:test";
import assert from "node:assert/strict";
import { createMapCamera } from "../web/src/use-map-camera.js";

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

    camera.flyTo(178, 194, 0.1, { instant: true });
    assert.ok(camera.cam.scale >= expectedCover - 1e-9, `${vp.name}: flyTo violated cover minScale`);
    assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, `${vp.name} after flyTo(0.1)`);

    camera.zoomBy(0.05);
    assert.ok(camera.cam.scale >= expectedCover - 1e-9, `${vp.name}: zoomBy violated cover minScale`);
    assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, `${vp.name} after zoomBy(0.05)`);

    camera.setScale(0.2);
    assert.ok(camera.cam.scale >= expectedCover - 1e-9, `${vp.name}: setScale violated cover minScale`);
    assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, `${vp.name} after setScale(0.2)`);

    el.dispatch("wheel", {
      clientX: vp.w * 0.25,
      clientY: vp.h * 0.25,
      deltaY: 120,
      preventDefault() {},
    });
    assert.ok(camera.cam.scale >= expectedCover - 1e-9, `${vp.name}: wheel violated cover minScale`);
    assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, `${vp.name} after wheel`);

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

  camera.flyTo(178, 194, 0.5, { instant: true });
  assert.ok(Math.abs(camera.cam.scale - 0.5) < 1e-6);

  el.setSize(2100, 900);
  camera.measureViewportRect();
  camera.clampToBounds();

  const expected = 2100 / 1840;
  assert.ok(camera.cam.scale >= expected - 1e-6, `scale (${camera.cam.scale}) must clamp up to ${expected}`);
  assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, "after resize widening to 2100x900");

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

    camera.flyTo(195, 200, 2.2, { instant: true });
    assert.ok(Math.abs(camera.cam.scale - 2.2) < 1e-6);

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

    camera.flyTo(FOCUS_RECT.minX, FOCUS_RECT.minY, 2.2, { instant: true });
    const clampedAtCorner = { x: camera.cam.x, y: camera.cam.y };
    el.dispatch("pointerdown", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 600, clientY: 360 });
    mockWin.dispatch("pointermove", { pointerId: 1, pointerType: "mouse", clientX: 2600, clientY: 2360 });
    assert.ok(
      Math.abs(camera.cam.x - clampedAtCorner.x) < 1e-6 && Math.abs(camera.cam.y - clampedAtCorner.y) < 1e-6,
      `elasticGive: 0 must not allow rubber-band overshoot (got ${camera.cam.x},${camera.cam.y} vs ${clampedAtCorner.x},${clampedAtCorner.y})`,
    );
    mockWin.dispatch("pointerup", { pointerId: 1, pointerType: "mouse", clientX: 2600, clientY: 2360 });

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

    const cameraConflict = createMapCamera({
      minScale: 0.42,
      maxScale: 3.4,
      elasticGive: 0,
      enforceCoverMinScale: true,
      getWorldBounds: () => OUTER_RECT,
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

test("createMapCamera preserves 100% backward compatibility when new options are omitted", () => {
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

    assert.equal(camera.getEffectiveMinScale(), 0.5);

    camera.flyTo(368, 192, 0.75, { instant: true });
    assert.ok(Math.abs(camera.cam.scale - 0.75) < 1e-6);

    el.setSize(1920, 1080);
    camera.measureViewportRect();
    camera.clampToBounds();
    assert.ok(Math.abs(camera.cam.scale - 0.75) < 1e-6, "legacy clampToBounds must not alter scale");

    camera.flyTo(368, 192, 3.0, { instant: true });
    camera.flyTo(0, 0, 3.0, { instant: true });
    const hardEdgeX = camera.cam.x;
    el.dispatch("pointerdown", { pointerId: 2, pointerType: "mouse", button: 0, clientX: 500, clientY: 300 });
    mockWin.dispatch("pointermove", { pointerId: 2, pointerType: "mouse", clientX: 900, clientY: 300 });
    assert.ok(camera.cam.x > hardEdgeX + 10, "default elasticGive > 0 must still allow rubber-band during drag");
    mockWin.dispatch("pointerup", { pointerId: 2, pointerType: "mouse", clientX: 900, clientY: 300 });

    let compactMode = false;
    const dyn = createMapCamera({
      minScale: 0.42,
      maxScale: 3.4,
      elasticGive: () => (compactMode ? 72 : 0),
      enforceCoverMinScale: () => !compactMode,
      getWorldBounds: () => OUTER_RECT,
      getFocusBounds: () => (compactMode ? null : FOCUS_RECT),
    });
    dyn.attach(el as any);
    dyn.measureViewportRect();
    const coverFull = dyn.getEffectiveMinScale();
    assert.ok(coverFull > 1.0);
    compactMode = true;
    assert.equal(dyn.getEffectiveMinScale(), 0.42, "disabling enforceCoverMinScale dynamically restores minScale");

    camera.destroy();
    dyn.destroy();
  } finally {
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
  }
});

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

    camera.flyTo(180, 190, 2.0, { instant: true });
    const startCam = { x: camera.cam.x, y: camera.cam.y, scale: camera.cam.scale };
    gestureStarts.length = 0;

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

    el.dispatch("pointerdown", { pointerId: 2, pointerType: "mouse", button: 0, clientX: 640, clientY: 360 });
    mockWin.dispatch("pointerup", { pointerId: 2, pointerType: "mouse", clientX: 642, clientY: 361 });
    assert.equal(tapEvents.length, 1, "single-pointer click must fire onTap when enablePan:false");
    assert.equal(camera.isClickSuppressed(), false, "single-pointer click must not suppress DOM click");

    const beforeWheelScale = camera.cam.scale;
    el.dispatch("wheel", { clientX: 640, clientY: 360, deltaY: -120, preventDefault() {} });
    assert.ok(camera.cam.scale > beforeWheelScale, "wheel zoom-in must still work when enablePan:false");
    assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, "enablePan:false wheel zoom-in");

    const zoomedInScale = camera.cam.scale;
    el.dispatch("wheel", { clientX: 640, clientY: 360, deltaY: 120, preventDefault() {} });
    assert.ok(camera.cam.scale < zoomedInScale, "wheel zoom-out must still work when enablePan:false");
    assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, "enablePan:false wheel zoom-out");

    camera.flyTo(180, 190, 1.8, { instant: true });
    const prePinch = { x: camera.cam.x, y: camera.cam.y, scale: camera.cam.scale };
    el.dispatch("pointerdown", { pointerId: 10, pointerType: "touch", clientX: 540, clientY: 360 });
    el.dispatch("pointerdown", { pointerId: 11, pointerType: "touch", clientX: 740, clientY: 360 });
    mockWin.dispatch("pointermove", { pointerId: 10, pointerType: "touch", clientX: 660, clientY: 360 });
    mockWin.dispatch("pointermove", { pointerId: 11, pointerType: "touch", clientX: 860, clientY: 360 });
    assert.ok(Math.abs(camera.cam.scale - prePinch.scale) < 1e-6, "parallel 2-finger slide keeps scale unchanged");
    assert.ok(Math.abs(camera.cam.x - prePinch.x) < 1e-6, "parallel 2-finger slide must NOT pan X when enablePan:false");
    assert.ok(Math.abs(camera.cam.y - prePinch.y) < 1e-6, "parallel 2-finger slide must NOT pan Y when enablePan:false");
    mockWin.dispatch("pointermove", { pointerId: 10, pointerType: "touch", clientX: 610, clientY: 360 });
    mockWin.dispatch("pointermove", { pointerId: 11, pointerType: "touch", clientX: 910, clientY: 360 });
    assert.ok(camera.cam.scale > prePinch.scale * 1.4, "pinch spread must zoom in when enablePan:false");
    assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, "enablePan:false pinch zoom");
    mockWin.dispatch("pointerup", { pointerId: 11, pointerType: "touch", clientX: 910, clientY: 360 });
    mockWin.dispatch("pointerup", { pointerId: 10, pointerType: "touch", clientX: 610, clientY: 360 });
    assert.equal(draggingEvents.includes(true), false, "pinch with enablePan:false must not set dragging=true");

    panEnabled = true;
    camera.flyTo(180, 190, 2.0, { instant: true });
    const prePan = { x: camera.cam.x, y: camera.cam.y };
    el.dispatch("pointerdown", { pointerId: 20, pointerType: "mouse", button: 0, clientX: 640, clientY: 360 });
    mockWin.dispatch("pointermove", { pointerId: 20, pointerType: "mouse", clientX: 740, clientY: 410 });
    assert.ok(camera.cam.x > prePan.x + 50 && camera.cam.y > prePan.y + 20, "enablePan:true must pan cam.x/y");
    assert.equal(draggingEvents.at(-1), true, "enablePan:true drag must set dragging=true");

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

test("createMapCamera getViewportInsets centers vertically above bottom inset and preserves cover zero void", () => {
  const el = createMockViewport(390, 844);
  let insets = { top: 52, right: 0, bottom: 490, left: 0 };
  const cam = createMapCamera({
    minScale: 0.45,
    maxScale: 3.6,
    flyMinScale: 0.45,
    flyMaxScale: 3.6,
    elasticGive: 68,
    getViewportInsets: () => insets,
    getWorldBounds: () => ({ width: 736, height: 384, padX: 48, padY: 44 }),
  });
  cam.attach(el as any);
  cam.measureViewportRect();

  cam.flyTo(368, 192, 0.6, { instant: true });
  const scrMidSmall = cam.worldToScreen(368, 192);
  assert.ok(
    Math.abs(scrMidSmall.y - 203) < 0.5,
    `sh <= effH must center world midpoint at 203px above sheet, got ${scrMidSmall.y}`,
  );

  cam.flyTo(368, 326, 1.85, { centerY: 209, instant: true });
  const scrTarget = cam.worldToScreen(368, 326);
  assert.ok(
    Math.abs(scrTarget.y - 209) < 0.5,
    `zoomed flyTo must hold target at centerY=209px, got ${scrTarget.y}`,
  );

  insets = { top: 0, right: 0, bottom: 0, left: 0 };
  cam.flyTo(368, 192, 0.6, { instant: true });
  const scrMidReset = cam.worldToScreen(368, 192);
  assert.ok(
    Math.abs(scrMidReset.y - 422) < 0.5,
    `Clearing insets must restore vertical center 422px, got ${scrMidReset.y}`,
  );
  cam.destroy();

  const elCover = createMockViewport(390, 844);
  const insetsCover = { top: 52, right: 0, bottom: 490, left: 0 };
  const camCover = createMapCamera({
    minScale: 0.42,
    maxScale: 3.4,
    flyMinScale: 0.42,
    flyMaxScale: 3.4,
    elasticGive: 0,
    enforceCoverMinScale: true,
    getViewportInsets: () => insetsCover,
    getWorldBounds: () => OUTER_RECT,
    getFocusBounds: () => FOCUS_RECT,
  });
  camCover.attach(elCover as any);
  camCover.measureViewportRect();

  const coverScale = camCover.getEffectiveMinScale();
  for (const s of [coverScale, 1.2, 2.0]) {
    for (const [tx, ty] of [
      [-1000, -1000],
      [1200, 900],
      [178, 340],
      [-340, 480],
    ]) {
      camCover.flyTo(tx, ty, s, { centerY: 209, instant: true });
      assertZeroVoid(camCover.getVisibleWorldBounds(), OUTER_RECT, `cover insets (${tx},${ty},s=${s})`);
    }
  }
  camCover.destroy();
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

    const preJitter = { x: camera.cam.x, y: camera.cam.y };
    el.dispatch("pointerdown", { pointerId: 1, pointerType: "touch", clientX: 200, clientY: 400 });
    mockWin.dispatch("pointermove", { pointerId: 1, pointerType: "touch", clientX: 209, clientY: 400 });
    mockWin.dispatch("pointerup", { pointerId: 1, pointerType: "touch", clientX: 209, clientY: 400 });
    assert.equal(camera.cam.x, preJitter.x, "9px touch jitter must not start pan");
    assert.equal(taps.length, 1, "9px touch jitter must count as tap");

    el.dispatch("pointerdown", { pointerId: 2, pointerType: "touch", clientX: 215, clientY: 404 });
    mockWin.dispatch("pointerup", { pointerId: 2, pointerType: "touch", clientX: 215, clientY: 404 });
    assert.equal(doubleTaps.length, 1, "rapid 2nd empty-floor tap must trigger onDoubleTap");
    assert.equal(camera.isClickSuppressed(), true, "double-tap must suppress stray DOM click");

    consumeTap = true;
    el.dispatch("pointerdown", { pointerId: 3, pointerType: "touch", clientX: 120, clientY: 300 });
    mockWin.dispatch("pointerup", { pointerId: 3, pointerType: "touch", clientX: 120, clientY: 300 });
    el.dispatch("pointerdown", { pointerId: 4, pointerType: "touch", clientX: 122, clientY: 302 });
    mockWin.dispatch("pointerup", { pointerId: 4, pointerType: "touch", clientX: 122, clientY: 302 });
    assert.equal(doubleTaps.length, 1, "interactive taps consumed by onTap must not trigger onDoubleTap");
    consumeTap = false;

    const preDragX = camera.cam.x;
    el.dispatch("pointerdown", { pointerId: 5, pointerType: "touch", clientX: 200, clientY: 400 });
    mockWin.dispatch("pointermove", { pointerId: 5, pointerType: "touch", clientX: 225, clientY: 400 });
    assert.ok(camera.cam.x > preDragX + 10, "14px+ touch move must pan");

    const tapsBeforeCancel = taps.length;
    rafQueue.length = 0;
    mockWin.dispatch("pointercancel", { pointerId: 5, pointerType: "touch", type: "pointercancel", clientX: 260, clientY: 400 });
    assert.equal(camera.activePointers.size, 0, "pointercancel must clear activePointers");
    assert.equal(camera.isInteracting(), false, "pointercancel must clear interacting state");
    assert.equal(rafQueue.length, 0, "pointercancel must not schedule inertia glide");
    assert.equal(taps.length, tapsBeforeCancel, "pointercancel must never fire onTap");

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
    const INNER_W = 1189.32;
    const INNER_H = 681.24;
    const el = createMockViewport(1440, 900);
    const camera = createMapCamera({
      minScale: 0.42,
      maxScale: 3.4,
      elasticGive: 0,
      enforceCoverMinScale: true,
      enablePan: () => {
        const vis = camera.getVisibleWorldBounds();
        return vis.width < INNER_W - 4 || vis.height < INNER_H - 4;
      },
      getWorldBounds: () => OUTER_RECT,
      getFocusBounds: () => FOCUS_RECT,
    });
    camera.attach(el as any);
    camera.measureViewportRect();

    camera.flyTo(178.5, 193.86, 1.1745, { instant: true });
    assert.equal(camera.isPanEnabled(), false, "desktop overview where full content fits must stay pan-locked");
    const desktopCamX = camera.cam.x;
    el.dispatch("pointerdown", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 700, clientY: 450 });
    mockWin.dispatch("pointermove", { pointerId: 1, pointerType: "mouse", clientX: 900, clientY: 450 });
    mockWin.dispatch("pointerup", { pointerId: 1, pointerType: "mouse", clientX: 900, clientY: 450 });
    assert.equal(camera.cam.x, desktopCamX, "desktop overview drag must remain locked");

    camera.flyTo(178.5, 193.86, 1.8, { instant: true });
    assert.equal(camera.isPanEnabled(), true, "desktop zoomed view must auto-unlock pan");
    const zoomedCamX = camera.cam.x;
    el.dispatch("pointerdown", { pointerId: 2, pointerType: "mouse", button: 0, clientX: 700, clientY: 450 });
    mockWin.dispatch("pointermove", { pointerId: 2, pointerType: "mouse", clientX: 860, clientY: 450 });
    mockWin.dispatch("pointerup", { pointerId: 2, pointerType: "mouse", clientX: 860, clientY: 450 });
    assert.ok(camera.cam.x > zoomedCamX + 80, "zoomed desktop drag must pan smoothly");
    assertZeroVoid(camera.getVisibleWorldBounds(), OUTER_RECT, "desktop zoomed adaptive pan");

    el.setSize(390, 844);
    camera.measureViewportRect();
    const coverMin = camera.getEffectiveMinScale();
    camera.flyTo(178.5, 193.86, coverMin, { instant: true });
    assert.equal(camera.isPanEnabled(), true, "portrait overview where content overflows width must auto-unlock pan");
    const portraitStartX = camera.cam.x;
    el.dispatch("pointerdown", { pointerId: 3, pointerType: "touch", clientX: 300, clientY: 420 });
    mockWin.dispatch("pointermove", { pointerId: 3, pointerType: "touch", clientX: 40, clientY: 420 });
    mockWin.dispatch("pointerup", { pointerId: 3, pointerType: "touch", clientX: 40, clientY: 420 });
    assert.ok(camera.cam.x < portraitStartX - 150, "portrait touch drag must pan east");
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
