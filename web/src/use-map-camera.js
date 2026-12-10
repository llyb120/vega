// Shared multi-pointer pan / inertia / pinch-zoom / wheel-zoom / flyTo camera controller.
// Used by both `GroupTerritoryMap.vue` (SVG overscan layer) and `town-engine.js` (Pure Canvas 2D pixel town).
// Zero Vue dependency so imperative Canvas engines and Vapor SFCs share the exact same camera ergonomics.

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function rubberBand(overshoot, limit) {
  if (overshoot <= 0 || limit <= 0) return 0;
  return (overshoot * limit) / (overshoot + limit);
}

function prefersReducedMotion() {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function normalizeBounds(raw) {
  if (!raw) return null;
  const padX = Number.isFinite(raw.padX) ? raw.padX : 0;
  const padY = Number.isFinite(raw.padY) ? raw.padY : 0;
  if (Number.isFinite(raw.minX) && Number.isFinite(raw.maxX) && Number.isFinite(raw.minY) && Number.isFinite(raw.maxY)) {
    return {
      minX: raw.minX - padX,
      maxX: raw.maxX + padX,
      minY: raw.minY - padY,
      maxY: raw.maxY + padY,
    };
  }
  if (Number.isFinite(raw.width) && Number.isFinite(raw.height)) {
    return {
      minX: -padX,
      maxX: raw.width + padX,
      minY: -padY,
      maxY: raw.height + padY,
    };
  }
  return null;
}

/**
 * Create a reusable 2D map camera with multi-pointer inertia pan, 2-finger pinch-zoom,
 * cursor-anchored wheel zoom, smooth `flyTo(x, y, scale)`, optional elastic world bounds,
 * and optional device-pixel snapping at rest.
 */
export function createMapCamera(options = {}) {
  const {
    minScale = 0.35,
    maxScale = 2.4,
    flyMinScale = minScale,
    flyMaxScale = maxScale,
    wheelMode = "step", // "step" (1.1 / 0.9) | "smooth"
    wheelCommitDelay = 110,
    inertiaPointers = "touch", // "touch" | "all"
    inertiaDecay = 0.915,
    maxInertiaSpeed = 2.6,
    elasticGive = 72, // number | (() => number)
    snapToDevicePixel = false,
    enforceCoverMinScale = false, // boolean | (() => boolean)
    enablePan = true, // boolean | (() => boolean)
    enableZoom = true, // boolean | (() => boolean)
    isActive = () => true,
    getWorldBounds = null, // () => { width, height, padX?, padY? } | { minX, minY, maxX, maxY, padX?, padY? } | null
    getFocusBounds = null, // () => { minX, minY, maxX, maxY, padX?, padY? } | { width, height, padX?, padY? } | null
    getViewportInsets = null, // () => { top?, right?, bottom?, left? } | null
    canStartDrag = null, // (pointerDownEvent) => boolean
    onGesture = null,
    onCommit = null,
    onGestureStart = null,
    onInteractingChange = null,
    onDraggingChange = null,
    onTouch = null,
    onTap = null,
    onDoubleTap = null,
  } = options;

  const cam = { x: 0, y: 0, scale: 1 };
  const activePointers = new Map(); // pointerId -> { x, y, type }

  let viewportEl = null;
  let cachedViewportRect = null; // { left, top, width, height }
  let viewportRectDirty = true;

  let dragMoved = false;
  let dragPointerId = null;
  let dragPointerType = "mouse";
  let dragStart = { x: 0, y: 0, camX: 0, camY: 0 };
  let pinchStart = null; // { dist, midX, midY, camX, camY, scale, left, top }
  let velocity = { vx: 0, vy: 0, lastX: 0, lastY: 0, lastT: 0 };

  let suppressClickUntil = 0;
  let lastTouchAt = 0;
  let lastTap = null; // { x, y, t, pointerType } for clean double-tap detection

  let inertiaRaf = 0;
  let cameraAnimRaf = 0;
  let cameraAnimTimer = 0;
  let wheelCommitTimer = 0;

  let pointerInteracting = false;
  let inertiaInteracting = false;
  let cameraAnimInteracting = false;
  let wheelInteracting = false;
  let lastInteracting = false;
  let lastDragging = false;
  let attached = false;

  let currentMinScale = minScale;
  let currentMaxScale = maxScale;

  function resolveElasticGive() {
    const raw = typeof elasticGive === "function" ? elasticGive() : elasticGive;
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  }

  function isCoverMinScaleEnforced() {
    return typeof enforceCoverMinScale === "function"
      ? Boolean(enforceCoverMinScale())
      : Boolean(enforceCoverMinScale);
  }

  function isPanEnabled() {
    return typeof enablePan === "function" ? Boolean(enablePan()) : Boolean(enablePan);
  }

  function isZoomEnabled() {
    return typeof enableZoom === "function" ? Boolean(enableZoom()) : Boolean(enableZoom);
  }

  function getEffectiveMinScale(rectOverride = null) {
    let lo = currentMinScale;
    if (isCoverMinScaleEnforced() && getWorldBounds) {
      const rect = rectOverride || getViewportRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        const b = normalizeBounds(getWorldBounds());
        if (b) {
          const outerW = b.maxX - b.minX;
          const outerH = b.maxY - b.minY;
          const coverX = outerW > 0 ? rect.width / outerW : 0;
          const coverY = outerH > 0 ? rect.height / outerH : 0;
          const cover = Math.max(coverX, coverY);
          if (cover > lo) lo = cover;
        }
      }
    }
    return lo;
  }

  function clampScaleToCoverIfNeeded(rect) {
    if (!rect || !isCoverMinScaleEnforced()) return;
    const effMin = getEffectiveMinScale(rect);
    if (Number.isFinite(cam.scale) && cam.scale < effMin) {
      const ratio = effMin / (cam.scale || 1);
      const cx = rect.width * 0.5;
      const cy = rect.height * 0.5;
      cam.x = cx - (cx - cam.x) * ratio;
      cam.y = cy - (cy - cam.y) * ratio;
      cam.scale = effMin;
    }
  }

  function isClickSuppressed() {
    return performance.now() < suppressClickUntil;
  }

  function emitInteracting() {
    const any = pointerInteracting || inertiaInteracting || wheelInteracting || cameraAnimInteracting;
    if (any !== lastInteracting) {
      lastInteracting = any;
      onInteractingChange?.(any, {
        pointer: pointerInteracting,
        inertia: inertiaInteracting,
        wheel: wheelInteracting,
        anim: cameraAnimInteracting,
      });
    }
  }

  function setPointerInteracting(active) {
    pointerInteracting = active;
    emitInteracting();
  }

  function setDragging(active) {
    if (active === lastDragging) return;
    lastDragging = active;
    onDraggingChange?.(active);
  }

  function measureViewportRect() {
    const vp = viewportEl;
    if (!vp) return null;
    const r = vp.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      cachedViewportRect = { left: r.left, top: r.top, width: r.width, height: r.height };
      viewportRectDirty = false;
      return cachedViewportRect;
    }
    return null;
  }

  function getViewportRect(force = false) {
    if (!force && !viewportRectDirty && cachedViewportRect && cachedViewportRect.width > 0 && cachedViewportRect.height > 0) {
      return cachedViewportRect;
    }
    return measureViewportRect() || cachedViewportRect;
  }

  function markViewportRectDirty() {
    viewportRectDirty = true;
  }

  function resolveViewportInsets(rect) {
    if (!getViewportInsets || !rect) {
      return { top: 0, right: 0, bottom: 0, left: 0 };
    }
    const raw = getViewportInsets();
    if (!raw || typeof raw !== "object") {
      return { top: 0, right: 0, bottom: 0, left: 0 };
    }
    const maxW = Math.max(0, rect.width - 1);
    const maxH = Math.max(0, rect.height - 1);
    const left = clamp(Number.isFinite(raw.left) ? raw.left : 0, 0, maxW);
    const right = clamp(Number.isFinite(raw.right) ? raw.right : 0, 0, Math.max(0, maxW - left));
    const top = clamp(Number.isFinite(raw.top) ? raw.top : 0, 0, maxH);
    const bottom = clamp(Number.isFinite(raw.bottom) ? raw.bottom : 0, 0, Math.max(0, maxH - top));
    return { top, right, bottom, left };
  }

  function getClampRange(scale, rect) {
    if (!getWorldBounds || !rect) return null;
    const b = normalizeBounds(getWorldBounds());
    if (!b) return null;
    const insets = resolveViewportInsets(rect);
    const effLeft = insets.left;
    const effRight = rect.width - insets.right;
    const effTop = insets.top;
    const effBottom = rect.height - insets.bottom;
    const effW = Math.max(1, effRight - effLeft);
    const effH = Math.max(1, effBottom - effTop);
    const effCx = effLeft + effW * 0.5;
    const effCy = effTop + effH * 0.5;
    const hasHorizInsets = insets.left > 0 || insets.right > 0;
    const hasVertInsets = insets.top > 0 || insets.bottom > 0;

    const coverEnforced = isCoverMinScaleEnforced();
    const sw = (b.maxX - b.minX) * scale;
    const sh = (b.maxY - b.minY) * scale;
    let edgeMinX, edgeMaxX;
    if (sw <= rect.width) {
      if (!coverEnforced && hasHorizInsets && sw <= effW) {
        const cx = effLeft + (effW - (b.minX + b.maxX) * scale) * 0.5;
        edgeMinX = cx;
        edgeMaxX = cx;
      } else if (!coverEnforced && hasHorizInsets) {
        edgeMinX = effRight - b.maxX * scale;
        edgeMaxX = effLeft - b.minX * scale;
      } else {
        const cx = (rect.width - sw) * 0.5 - b.minX * scale;
        edgeMinX = cx;
        edgeMaxX = cx;
      }
    } else if (!coverEnforced && hasHorizInsets) {
      edgeMinX = Math.min(rect.width - b.maxX * scale, effRight - b.maxX * scale);
      edgeMaxX = Math.max(-b.minX * scale, effLeft - b.minX * scale);
    } else {
      edgeMinX = rect.width - b.maxX * scale;
      edgeMaxX = -b.minX * scale;
    }

    let edgeMinY, edgeMaxY;
    if (sh <= rect.height) {
      if (!coverEnforced && hasVertInsets) {
        if (sh <= effH) {
          // Center vertically inside the clear band [effTop, effBottom] so bottom sheets never hide the scene
          const cy = effTop + (effH - (b.minY + b.maxY) * scale) * 0.5;
          edgeMinY = cy;
          edgeMaxY = cy;
        } else {
          // World taller than clear band yet shorter than full viewport: allow shifting within [effTop, effBottom]
          edgeMinY = effBottom - b.maxY * scale;
          edgeMaxY = effTop - b.minY * scale;
        }
      } else {
        const cy = (rect.height - sh) * 0.5 - b.minY * scale;
        edgeMinY = cy;
        edgeMaxY = cy;
      }
    } else if (!coverEnforced && hasVertInsets) {
      edgeMinY = Math.min(rect.height - b.maxY * scale, effBottom - b.maxY * scale);
      edgeMaxY = Math.max(-b.minY * scale, effTop - b.minY * scale);
    } else {
      edgeMinY = rect.height - b.maxY * scale;
      edgeMaxY = -b.minY * scale;
    }

    let minCamX = edgeMinX;
    let maxCamX = edgeMaxX;
    let minCamY = edgeMinY;
    let maxCamY = edgeMaxY;

    if (getFocusBounds) {
      const focus = normalizeBounds(getFocusBounds());
      if (focus) {
        const fMinX = Math.min(focus.minX, focus.maxX);
        const fMaxX = Math.max(focus.minX, focus.maxX);
        const focusMinX = effCx - fMaxX * scale;
        const focusMaxX = effCx - fMinX * scale;
        minCamX = Math.max(edgeMinX, focusMinX);
        maxCamX = Math.min(edgeMaxX, focusMaxX);
        if (minCamX > maxCamX) {
          const focusMidX = effCx - (fMinX + fMaxX) * 0.5 * scale;
          const safeX = clamp(focusMidX, edgeMinX, edgeMaxX);
          minCamX = safeX;
          maxCamX = safeX;
        }

        const fMinY = Math.min(focus.minY, focus.maxY);
        const fMaxY = Math.max(focus.minY, focus.maxY);
        const focusMinY = effCy - fMaxY * scale;
        const focusMaxY = effCy - fMinY * scale;
        minCamY = Math.max(edgeMinY, focusMinY);
        maxCamY = Math.min(edgeMaxY, focusMaxY);
        if (minCamY > maxCamY) {
          const focusMidY = effCy - (fMinY + fMaxY) * 0.5 * scale;
          const safeY = clamp(focusMidY, edgeMinY, edgeMaxY);
          minCamY = safeY;
          maxCamY = safeY;
        }
      }
    }

    return { minCamX, maxCamX, minCamY, maxCamY };
  }

  function clampPosition(x, y, scale, rect) {
    const range = getClampRange(scale, rect);
    if (!range) return { x, y };
    return {
      x: clamp(x, range.minCamX, range.maxCamX),
      y: clamp(y, range.minCamY, range.maxCamY),
    };
  }

  function applyElasticPosition(rawX, rawY, scale, rect) {
    const range = getClampRange(scale, rect);
    if (!range) return { x: rawX, y: rawY };
    const give = resolveElasticGive();
    if (give <= 0) {
      return {
        x: clamp(rawX, range.minCamX, range.maxCamX),
        y: clamp(rawY, range.minCamY, range.maxCamY),
      };
    }
    let x = rawX;
    let y = rawY;
    if (x < range.minCamX) x = range.minCamX - rubberBand(range.minCamX - x, give);
    else if (x > range.maxCamX) x = range.maxCamX + rubberBand(x - range.maxCamX, give);
    if (y < range.minCamY) y = range.minCamY - rubberBand(range.minCamY - y, give);
    else if (y > range.maxCamY) y = range.maxCamY + rubberBand(y - range.maxCamY, give);
    return { x, y };
  }

  function snapCamToDevicePixel() {
    if (!snapToDevicePixel) return;
    const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
    cam.x = Math.round(cam.x * dpr) / dpr;
    cam.y = Math.round(cam.y * dpr) / dpr;
  }

  function emitGesture() {
    onGesture?.(cam);
  }

  function emitCommit(clampHard = true) {
    if (clampHard) {
      const rect = getViewportRect();
      if (rect) {
        clampScaleToCoverIfNeeded(rect);
        const clamped = clampPosition(cam.x, cam.y, cam.scale, rect);
        cam.x = clamped.x;
        cam.y = clamped.y;
      }
    }
    snapCamToDevicePixel();
    onCommit?.(cam);
  }

  function stopCameraAnim() {
    if (cameraAnimRaf) {
      cancelAnimationFrame(cameraAnimRaf);
      cameraAnimRaf = 0;
    }
    if (cameraAnimTimer) {
      clearTimeout(cameraAnimTimer);
      cameraAnimTimer = 0;
    }
    if (cameraAnimInteracting) {
      cameraAnimInteracting = false;
      emitInteracting();
    }
  }

  function stopInertia() {
    stopCameraAnim();
    if (inertiaRaf) {
      cancelAnimationFrame(inertiaRaf);
      inertiaRaf = 0;
    }
    if (inertiaInteracting) {
      inertiaInteracting = false;
      emitInteracting();
    }
  }

  function clearWheelCommitTimer() {
    if (wheelCommitTimer) {
      clearTimeout(wheelCommitTimer);
      wheelCommitTimer = 0;
    }
    if (wheelInteracting) {
      wheelInteracting = false;
      emitInteracting();
    }
  }

  function isOutOfBounds(rect) {
    const range = getClampRange(cam.scale, rect);
    if (!range) return false;
    return (
      cam.x < range.minCamX - 0.5 ||
      cam.x > range.maxCamX + 0.5 ||
      cam.y < range.minCamY - 0.5 ||
      cam.y > range.maxCamY + 0.5
    );
  }

  function startInertia({ allowGlide = true } = {}) {
    stopInertia();
    const rect = getViewportRect();
    const outOfBounds = isOutOfBounds(rect);
    const speed = allowGlide ? Math.hypot(velocity.vx, velocity.vy) : 0;

    if (speed < 0.16 && !outOfBounds) {
      setPointerInteracting(false);
      emitCommit(true);
      return;
    }
    if (prefersReducedMotion() || typeof requestAnimationFrame === "undefined") {
      setPointerInteracting(false);
      emitCommit(true);
      return;
    }

    pointerInteracting = false;
    inertiaInteracting = true;
    emitInteracting();

    let vx = allowGlide ? clamp(velocity.vx, -maxInertiaSpeed, maxInertiaSpeed) : 0;
    let vy = allowGlide ? clamp(velocity.vy, -maxInertiaSpeed, maxInertiaSpeed) : 0;
    let prev = performance.now();

    const step = (now) => {
      if (!isActive()) {
        stopInertia();
        return;
      }
      if (!isPanEnabled()) {
        stopInertia();
        emitCommit(true);
        return;
      }
      const dt = clamp(now - prev, 4, 32);
      prev = now;

      cam.x += vx * dt;
      cam.y += vy * dt;

      const decay = Math.pow(inertiaDecay, dt / 16);
      vx *= decay;
      vy *= decay;

      const curRect = getViewportRect();
      const range = getClampRange(cam.scale, curRect);
      let stillOut = false;

      if (range) {
        const give = resolveElasticGive();
        if (give <= 0) {
          if (cam.x < range.minCamX) {
            cam.x = range.minCamX;
            vx = 0;
          } else if (cam.x > range.maxCamX) {
            cam.x = range.maxCamX;
            vx = 0;
          }
          if (cam.y < range.minCamY) {
            cam.y = range.minCamY;
            vy = 0;
          } else if (cam.y > range.maxCamY) {
            cam.y = range.maxCamY;
            vy = 0;
          }
        } else {
          const pull = 1 - Math.pow(0.76, dt / 16);
          if (cam.x < range.minCamX) {
            cam.x += (range.minCamX - cam.x) * pull;
            vx *= 0.65;
            if (range.minCamX - cam.x > 0.35) stillOut = true;
            else cam.x = range.minCamX;
          } else if (cam.x > range.maxCamX) {
            cam.x += (range.maxCamX - cam.x) * pull;
            vx *= 0.65;
            if (cam.x - range.maxCamX > 0.35) stillOut = true;
            else cam.x = range.maxCamX;
          }
          if (cam.y < range.minCamY) {
            cam.y += (range.minCamY - cam.y) * pull;
            vy *= 0.65;
            if (range.minCamY - cam.y > 0.35) stillOut = true;
            else cam.y = range.minCamY;
          } else if (cam.y > range.maxCamY) {
            cam.y += (range.maxCamY - cam.y) * pull;
            vy *= 0.65;
            if (cam.y - range.maxCamY > 0.35) stillOut = true;
            else cam.y = range.maxCamY;
          }
        }
      }

      emitGesture();

      if (Math.hypot(vx, vy) < 0.04 && !stillOut) {
        inertiaRaf = 0;
        inertiaInteracting = false;
        emitInteracting();
        emitCommit(true);
        return;
      }
      inertiaRaf = requestAnimationFrame(step);
    };
    inertiaRaf = requestAnimationFrame(step);
  }

  function startPinch() {
    if (!isZoomEnabled() && !isPanEnabled()) return;
    const pts = [...activePointers.values()];
    if (pts.length < 2) return;
    const rect = getViewportRect(true);
    if (!rect) return;
    const [a, b] = pts;
    pinchStart = {
      dist: Math.max(12, Math.hypot(b.x - a.x, b.y - a.y)),
      midX: (a.x + b.x) / 2 - rect.left,
      midY: (a.y + b.y) / 2 - rect.top,
      camX: cam.x,
      camY: cam.y,
      scale: cam.scale,
      left: rect.left,
      top: rect.top,
    };
    dragMoved = true;
    lastTap = null;
    onGestureStart?.("pinch");
    stopInertia();
    setPointerInteracting(true);
    if (isPanEnabled()) setDragging(true);
  }

  function onPointerDown(e) {
    if (!isActive()) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (canStartDrag && !canStartDrag(e)) return;
    if (e.pointerType === "touch") {
      lastTouchAt = performance.now();
      onTouch?.(e);
    }
    stopInertia();
    if (activePointers.size === 0) {
      suppressClickUntil = 0;
      if (viewportRectDirty) getViewportRect(true);
    }
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType || "mouse" });

    if (activePointers.size === 1) {
      pinchStart = null;
      dragPointerId = e.pointerId;
      dragPointerType = e.pointerType || "mouse";
      dragMoved = false;
      dragStart = { x: e.clientX, y: e.clientY, camX: cam.x, camY: cam.y };
      velocity = { vx: 0, vy: 0, lastX: e.clientX, lastY: e.clientY, lastT: performance.now() };
    } else if (activePointers.size === 2) {
      startPinch();
    }
  }

  function onPointerMove(e) {
    if (!activePointers.has(e.pointerId)) return;
    if (e.pointerType === "touch") lastTouchAt = performance.now();
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType || "mouse" });

    // Two-finger pinch-to-zoom (+ pan only when pan is enabled)
    if (activePointers.size >= 2 && pinchStart) {
      const zoomAllowed = isZoomEnabled();
      const panAllowed = isPanEnabled();
      if (!zoomAllowed && !panAllowed) {
        pinchStart = null;
        setDragging(false);
        setPointerInteracting(false);
        return;
      }
      const [a, b] = [...activePointers.values()];
      const curDist = Math.max(12, Math.hypot(b.x - a.x, b.y - a.y));
      const curMidX = (a.x + b.x) / 2 - pinchStart.left;
      const curMidY = (a.y + b.y) / 2 - pinchStart.top;
      const rect = getViewportRect();
      const minS = getEffectiveMinScale(rect);
      const maxS = Math.max(minS, currentMaxScale);
      const nextScale = zoomAllowed
        ? clamp(pinchStart.scale * (curDist / pinchStart.dist), minS, maxS)
        : pinchStart.scale;
      const ratio = nextScale / pinchStart.scale;
      const anchorX = panAllowed ? curMidX : pinchStart.midX;
      const anchorY = panAllowed ? curMidY : pinchStart.midY;
      const rawX = anchorX - (pinchStart.midX - pinchStart.camX) * ratio;
      const rawY = anchorY - (pinchStart.midY - pinchStart.camY) * ratio;
      const pos = applyElasticPosition(rawX, rawY, nextScale, rect);
      cam.scale = nextScale;
      cam.x = pos.x;
      cam.y = pos.y;
      emitGesture();
      return;
    }

    // Single-finger / mouse pan
    if (e.pointerId !== dragPointerId) return;
    if (!isPanEnabled()) {
      if (dragMoved || lastDragging || pointerInteracting || inertiaInteracting) {
        stopInertia();
        dragMoved = false;
        setDragging(false);
        setPointerInteracting(false);
        try {
          if (viewportEl?.hasPointerCapture?.(e.pointerId)) {
            viewportEl.releasePointerCapture(e.pointerId);
          }
        } catch {}
      }
      return;
    }
    const dx = e.clientX - dragStart.x;
    const dy = e.clientY - dragStart.y;
    const threshold = dragPointerType === "touch" ? 11 : 6;
    if (!dragMoved && Math.hypot(dx, dy) > threshold) {
      dragMoved = true;
      lastTap = null;
      onGestureStart?.("drag");
      setPointerInteracting(true);
      setDragging(true);
      try {
        viewportEl?.setPointerCapture?.(e.pointerId);
      } catch {}
    }
    if (dragMoved) {
      const now = performance.now();
      const dt = now - velocity.lastT;
      if (dt > 0) {
        const ivx = (e.clientX - velocity.lastX) / dt;
        const ivy = (e.clientY - velocity.lastY) / dt;
        velocity.vx = velocity.vx * 0.45 + ivx * 0.55;
        velocity.vy = velocity.vy * 0.45 + ivy * 0.55;
        velocity.lastX = e.clientX;
        velocity.lastY = e.clientY;
        velocity.lastT = now;
      }
      const rawX = dragStart.camX + dx;
      const rawY = dragStart.camY + dy;
      const rect = getViewportRect();
      const pos = applyElasticPosition(rawX, rawY, cam.scale, rect);
      cam.x = pos.x;
      cam.y = pos.y;
      emitGesture();
    }
  }

  function onPointerUp(e) {
    const isCancel = e.type === "pointercancel";
    if (isCancel) lastTap = null;
    if (!activePointers.has(e.pointerId)) {
      if (isCancel && activePointers.size > 0) {
        // Defensive cleanup if OS cancelled touch interaction without matching pointerId
        for (const pid of activePointers.keys()) {
          try {
            if (viewportEl?.hasPointerCapture?.(pid)) {
              viewportEl.releasePointerCapture(pid);
            }
          } catch {}
        }
        resetInteraction();
        emitCommit(true);
      }
      return;
    }
    const pointerRec = activePointers.get(e.pointerId);
    const wasTouch = pointerRec?.type === "touch";
    if (wasTouch) lastTouchAt = performance.now();
    try {
      if (viewportEl?.hasPointerCapture?.(e.pointerId)) {
        viewportEl.releasePointerCapture(e.pointerId);
      }
    } catch {}
    activePointers.delete(e.pointerId);

    if (activePointers.size >= 2) {
      startPinch();
      return;
    }

    // Seamless handoff from 2-finger pinch back to 1-finger pan without jumping
    if (activePointers.size === 1) {
      const hadPinch = !!pinchStart;
      pinchStart = null;
      const [[remId, rem]] = [...activePointers.entries()];
      dragPointerId = remId;
      dragPointerType = rem.type;
      dragStart = { x: rem.x, y: rem.y, camX: cam.x, camY: cam.y };
      velocity = { vx: 0, vy: 0, lastX: rem.x, lastY: rem.y, lastT: performance.now() };
      if (isCancel || !isPanEnabled()) {
        dragMoved = false;
        setDragging(false);
        setPointerInteracting(false);
        if (hadPinch || isCancel) suppressClickUntil = performance.now() + 140;
        emitCommit(true);
      } else {
        emitCommit(false);
      }
      return;
    }

    const wasPinch = !!pinchStart;
    const wasDragging = dragMoved;
    const tapPointerType = pointerRec?.type || dragPointerType || "mouse";
    const movedDist = e.pointerId === dragPointerId && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)
      ? Math.hypot(e.clientX - dragStart.x, e.clientY - dragStart.y)
      : 0;
    const tapThreshold = tapPointerType === "touch" ? 11 : 6;
    pinchStart = null;
    dragPointerId = null;
    dragMoved = false;
    setDragging(false);

    const panAllowed = isPanEnabled();
    if (wasDragging || wasPinch) {
      lastTap = null;
      suppressClickUntil = performance.now() + 140;
      const freshVelocity = !isCancel && performance.now() - velocity.lastT < 90;
      const wantsGlide = panAllowed && !wasPinch && freshVelocity && (inertiaPointers === "all" || wasTouch);
      const rect = getViewportRect();
      if (!isCancel && panAllowed && (wantsGlide || isOutOfBounds(rect))) {
        startInertia({ allowGlide: wantsGlide });
      } else {
        setPointerInteracting(false);
        emitCommit(true);
      }
    } else {
      setPointerInteracting(false);
      if (isCancel) {
        suppressClickUntil = performance.now() + 140;
      } else if (!panAllowed && movedDist > tapThreshold) {
        lastTap = null;
        suppressClickUntil = performance.now() + 140;
      } else if (movedDist <= tapThreshold && !isClickSuppressed()) {
        const consumed = Boolean(onTap?.(e));
        if (consumed) {
          lastTap = null;
        } else if (onDoubleTap && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
          const now = performance.now();
          if (
            lastTap &&
            now - lastTap.t <= 300 &&
            Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) <= 28 &&
            lastTap.pointerType === tapPointerType
          ) {
            lastTap = null;
            suppressClickUntil = now + 220;
            onDoubleTap(e.clientX, e.clientY, e);
          } else {
            lastTap = { x: e.clientX, y: e.clientY, t: now, pointerType: tapPointerType };
          }
        }
      }
    }
  }

  function onWheel(e) {
    if (!isActive() || !isZoomEnabled()) return;
    e.preventDefault();
    lastTap = null;
    onGestureStart?.("wheel");
    stopInertia();
    const rect = getViewportRect(!wheelInteracting && viewportRectDirty);
    if (!rect) return;
    if (!wheelInteracting) {
      wheelInteracting = true;
      emitInteracting();
    }
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const minS = getEffectiveMinScale(rect);
    const maxS = Math.max(minS, currentMaxScale);
    let next;
    if (wheelMode === "smooth") {
      const delta = clamp(e.deltaY, -120, 120);
      next = clamp(cam.scale * Math.exp(-delta * 0.0018), minS, maxS);
    } else {
      next = clamp(cam.scale * (e.deltaY < 0 ? 1.1 : 0.9), minS, maxS);
    }
    const ratio = next / (cam.scale || 1);
    const rawX = mx - (mx - cam.x) * ratio;
    const rawY = my - (my - cam.y) * ratio;
    const clamped = clampPosition(rawX, rawY, next, rect);
    cam.x = clamped.x;
    cam.y = clamped.y;
    cam.scale = next;
    emitGesture();
    clearTimeout(wheelCommitTimer);
    wheelCommitTimer = setTimeout(() => {
      wheelCommitTimer = 0;
      wheelInteracting = false;
      emitInteracting();
      emitCommit(true);
    }, wheelCommitDelay);
  }

  function onGestureStartDom(e) {
    e.preventDefault();
  }

  function onTouchMoveDom(e) {
    // Safeguard for mobile WebViews that may ignore CSS touch-action on children.
    if (activePointers.size > 0 || e.touches.length >= 2) e.preventDefault();
  }

  /**
   * Smoothly (or instantly) fly camera to center `(targetWorldX, targetWorldY)` at `targetScale`.
   */
  function flyTo(targetWorldX, targetWorldY, targetScale = cam.scale, opts = {}) {
    const rect = getViewportRect();
    if (!rect) return;
    const {
      centerX,
      centerY,
      duration = 280,
      instant = false,
      minScale: lo = flyMinScale,
      maxScale: hi = flyMaxScale,
    } = opts;

    onGestureStart?.("flyTo");
    stopInertia();

    const coverEnforced = isCoverMinScaleEnforced();
    const effLo = coverEnforced ? Math.max(lo, getEffectiveMinScale(rect)) : lo;
    const effHi = Math.max(effLo, hi);
    const endScale = clamp(targetScale, effLo, effHi);
    const cxVp = Number.isFinite(centerX) ? centerX : rect.width / 2;
    const cyVp = Number.isFinite(centerY) ? centerY : rect.height / 2;
    const endClamped = clampPosition(cxVp - targetWorldX * endScale, cyVp - targetWorldY * endScale, endScale, rect);
    const endCamX = endClamped.x;
    const endCamY = endClamped.y;

    if (instant || prefersReducedMotion() || duration <= 0 || typeof requestAnimationFrame === "undefined" || !isActive()) {
      cam.scale = endScale;
      cam.x = endCamX;
      cam.y = endCamY;
      emitCommit(true);
      return;
    }

    const startScale = cam.scale || 1;
    const startWorldX = (cxVp - cam.x) / startScale;
    const startWorldY = (cyVp - cam.y) / startScale;
    const clampedTargetWorldX = (cxVp - endCamX) / endScale;
    const clampedTargetWorldY = (cyVp - endCamY) / endScale;
    const scaleRatio = endScale / startScale;

    if (Math.hypot(endCamX - cam.x, endCamY - cam.y) < 1 && Math.abs(scaleRatio - 1) < 0.005) {
      cam.scale = endScale;
      cam.x = endCamX;
      cam.y = endCamY;
      emitCommit(true);
      return;
    }

    cameraAnimInteracting = true;
    emitInteracting();
    let startAt = 0;
    let finished = false;

    const finish = () => {
      if (finished) return;
      finished = true;
      if (cameraAnimRaf) {
        cancelAnimationFrame(cameraAnimRaf);
        cameraAnimRaf = 0;
      }
      if (cameraAnimTimer) {
        clearTimeout(cameraAnimTimer);
        cameraAnimTimer = 0;
      }
      cameraAnimInteracting = false;
      emitInteracting();
      if (!isActive()) return;
      cam.scale = endScale;
      cam.x = endCamX;
      cam.y = endCamY;
      emitCommit(true);
    };

    const step = (now) => {
      if (finished) return;
      if (!isActive()) {
        stopCameraAnim();
        return;
      }
      if (!startAt) startAt = now;
      const rawT = clamp((now - startAt) / duration, 0, 1);
      if (rawT >= 1) {
        finish();
        return;
      }
      const ease = 1 - Math.pow(1 - rawT, 3);
      const curScale = startScale * Math.pow(scaleRatio, ease);
      const curWorldX = startWorldX + (clampedTargetWorldX - startWorldX) * ease;
      const curWorldY = startWorldY + (clampedTargetWorldY - startWorldY) * ease;
      cam.scale = coverEnforced ? Math.max(effLo, curScale) : curScale;
      cam.x = cxVp - curWorldX * cam.scale;
      cam.y = cyVp - curWorldY * cam.scale;
      if (coverEnforced) {
        const stepPos = clampPosition(cam.x, cam.y, cam.scale, rect);
        cam.x = stepPos.x;
        cam.y = stepPos.y;
      }
      emitGesture();
      cameraAnimRaf = requestAnimationFrame(step);
    };

    cameraAnimTimer = setTimeout(finish, duration + 40);
    cameraAnimRaf = requestAnimationFrame(step);
  }

  function zoomBy(factor, opts = {}) {
    onGestureStart?.("zoom");
    stopInertia();
    const rect = getViewportRect();
    if (!rect) return;
    const mx = Number.isFinite(opts.centerX) ? opts.centerX : rect.width / 2;
    const my = Number.isFinite(opts.centerY) ? opts.centerY : rect.height / 2;
    const minS = getEffectiveMinScale(rect);
    const maxS = Math.max(minS, currentMaxScale);
    const next = clamp(cam.scale * factor, minS, maxS);
    if (opts.animate) {
      const worldX = (mx - cam.x) / (cam.scale || 1);
      const worldY = (my - cam.y) / (cam.scale || 1);
      flyTo(worldX, worldY, next, {
        centerX: mx,
        centerY: my,
        duration: opts.duration ?? 180,
        minScale: minS,
        maxScale: maxS,
      });
      return;
    }
    const rawX = mx - (mx - cam.x) * (next / (cam.scale || 1));
    const rawY = my - (my - cam.y) * (next / (cam.scale || 1));
    const clamped = clampPosition(rawX, rawY, next, rect);
    cam.x = clamped.x;
    cam.y = clamped.y;
    cam.scale = next;
    emitCommit(true);
  }

  function setScale(nextScale, opts = {}) {
    if (!Number.isFinite(nextScale) || nextScale <= 0) return cam.scale;
    stopInertia();
    const rect = getViewportRect();
    const minS = getEffectiveMinScale(rect);
    const maxS = Math.max(minS, currentMaxScale);
    const clampedScale = clamp(nextScale, minS, maxS);
    if (rect && rect.width > 0 && rect.height > 0) {
      const mx = Number.isFinite(opts.centerX) ? opts.centerX : rect.width * 0.5;
      const my = Number.isFinite(opts.centerY) ? opts.centerY : rect.height * 0.5;
      const ratio = clampedScale / (cam.scale || 1);
      const rawX = mx - (mx - cam.x) * ratio;
      const rawY = my - (my - cam.y) * ratio;
      const clamped = clampPosition(rawX, rawY, clampedScale, rect);
      cam.x = clamped.x;
      cam.y = clamped.y;
    }
    cam.scale = clampedScale;
    if (opts.silent) {
      snapCamToDevicePixel();
    } else {
      emitCommit(true);
    }
    return cam.scale;
  }

  function setTransform(x, y, scale = cam.scale, opts = {}) {
    stopInertia();
    const rect = getViewportRect();
    const minS = getEffectiveMinScale(rect);
    const maxS = Math.max(minS, currentMaxScale);
    const nextScale = Number.isFinite(scale) && scale > 0
      ? clamp(scale, minS, maxS)
      : clamp(cam.scale || 1, minS, maxS);
    let nextX = Number.isFinite(x) ? x : cam.x;
    let nextY = Number.isFinite(y) ? y : cam.y;
    if (rect && rect.width > 0 && rect.height > 0) {
      const clamped = clampPosition(nextX, nextY, nextScale, rect);
      nextX = clamped.x;
      nextY = clamped.y;
    }
    cam.scale = nextScale;
    cam.x = nextX;
    cam.y = nextY;
    if (opts.silent) {
      snapCamToDevicePixel();
    } else {
      emitCommit(true);
    }
    return cam;
  }

  function fitWorld(rawBounds, opts = {}) {
    const b = normalizeBounds(rawBounds || getWorldBounds?.());
    const rect = getViewportRect(true);
    if (!b || !rect || rect.width < 20 || rect.height < 20) return false;
    const {
      padLeft = 0,
      padRight = 0,
      padTop = 0,
      padBottom = 0,
      minScale: lo = currentMinScale,
      maxScale: hi = currentMaxScale,
      mode = "contain", // "contain" | "cover"
      animate = false,
      duration = 280,
    } = opts;
    const availW = Math.max(40, rect.width - padLeft - padRight);
    const availH = Math.max(40, rect.height - padTop - padBottom);
    const w = Math.max(1, b.maxX - b.minX);
    const h = Math.max(1, b.maxY - b.minY);
    const rawScale = mode === "cover" ? Math.max(availW / w, availH / h) : Math.min(availW / w, availH / h);
    const effLo = isCoverMinScaleEnforced() ? Math.max(lo, getEffectiveMinScale(rect)) : lo;
    const effHi = Math.max(effLo, hi);
    const scale = clamp(rawScale, effLo, effHi);
    const worldCx = (b.minX + b.maxX) * 0.5;
    const worldCy = (b.minY + b.maxY) * 0.5;
    const centerX = padLeft + availW * 0.5;
    const centerY = padTop + availH * 0.5;
    if (animate) {
      flyTo(worldCx, worldCy, scale, { centerX, centerY, duration, minScale: effLo, maxScale: effHi });
    } else {
      stopInertia();
      cam.scale = scale;
      cam.x = centerX - worldCx * scale;
      cam.y = centerY - worldCy * scale;
      emitCommit(true);
    }
    return true;
  }

  function screenToWorld(clientX, clientY) {
    const rect = getViewportRect();
    if (!rect) return { x: 0, y: 0, localX: 0, localY: 0 };
    const localX = clientX - rect.left;
    const localY = clientY - rect.top;
    const s = cam.scale || 1;
    return {
      x: (localX - cam.x) / s,
      y: (localY - cam.y) / s,
      localX,
      localY,
    };
  }

  function worldToScreen(worldX, worldY) {
    const s = cam.scale || 1;
    return {
      x: cam.x + worldX * s,
      y: cam.y + worldY * s,
    };
  }

  function getVisibleWorldBounds() {
    const rect = getViewportRect();
    const w = rect?.width || 1200;
    const h = rect?.height || 800;
    const s = cam.scale || 1;
    return {
      minX: -cam.x / s,
      minY: -cam.y / s,
      maxX: (w - cam.x) / s,
      maxY: (h - cam.y) / s,
      width: w / s,
      height: h / s,
      viewportWidth: w,
      viewportHeight: h,
    };
  }

  function setScaleLimits(lo, hi) {
    if (Number.isFinite(lo)) currentMinScale = lo;
    if (Number.isFinite(hi)) currentMaxScale = hi;
  }

  function resetInteraction() {
    stopInertia();
    clearWheelCommitTimer();
    pointerInteracting = false;
    inertiaInteracting = false;
    cameraAnimInteracting = false;
    wheelInteracting = false;
    emitInteracting();
    activePointers.clear();
    pinchStart = null;
    dragPointerId = null;
    dragMoved = false;
    lastTap = null;
    setDragging(false);
  }

  function attach(el) {
    if (attached) detach();
    viewportEl = el || null;
    if (!viewportEl) return;
    attached = true;
    viewportEl.addEventListener("pointerdown", onPointerDown);
    viewportEl.addEventListener("wheel", onWheel, { passive: false });
    viewportEl.addEventListener("touchmove", onTouchMoveDom, { passive: false });
    viewportEl.addEventListener("gesturestart", onGestureStartDom, { passive: false });
    if (typeof window !== "undefined") {
      window.addEventListener("pointermove", onPointerMove, { passive: true });
      window.addEventListener("pointerup", onPointerUp);
      window.addEventListener("pointercancel", onPointerUp);
      window.addEventListener("resize", markViewportRectDirty, { passive: true });
    }
  }

  function detach() {
    resetInteraction();
    if (viewportEl && attached) {
      viewportEl.removeEventListener("pointerdown", onPointerDown);
      viewportEl.removeEventListener("wheel", onWheel);
      viewportEl.removeEventListener("touchmove", onTouchMoveDom);
      viewportEl.removeEventListener("gesturestart", onGestureStartDom);
    }
    if (attached && typeof window !== "undefined") {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      window.removeEventListener("resize", markViewportRectDirty);
    }
    attached = false;
    viewportEl = null;
  }

  return {
    cam,
    activePointers,
    attach,
    detach,
    destroy: detach,
    measureViewportRect,
    getViewportRect,
    markViewportRectDirty,
    flyTo,
    zoomBy,
    setScale,
    setTransform,
    fitWorld,
    screenToWorld,
    worldToScreen,
    getVisibleWorldBounds,
    getEffectiveMinScale,
    setScaleLimits,
    stopCameraAnim,
    stopInertia,
    clearWheelCommitTimer,
    resetInteraction,
    clampToBounds() {
      const rect = getViewportRect();
      if (!rect) return;
      clampScaleToCoverIfNeeded(rect);
      const pos = clampPosition(cam.x, cam.y, cam.scale, rect);
      cam.x = pos.x;
      cam.y = pos.y;
      snapCamToDevicePixel();
    },
    isClickSuppressed,
    isPanEnabled,
    isZoomEnabled,
    getLastTouchAt() {
      return lastTouchAt;
    },
    isWheelInteracting() {
      return wheelInteracting;
    },
    isInteracting() {
      return lastInteracting;
    },
  };
}

export const useMapCamera = createMapCamera;
