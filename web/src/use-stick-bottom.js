import { computed, getCurrentScope, nextTick, onScopeDispose, ref, watch } from "vue";

/**
 * Explicit stick-to-bottom intent lock + unread new-message counter + rAF-batched scroll helper.
 *
 * - Listens passively to `scroll`, `wheel`, `touchstart`, `touchmove` on the scroll container.
 * - Immediately detaches (`stickToBottom = false`) on user upward wheel/touch/scroll intent so
 *   streaming tokens or async responses never yank the scrollbar back down.
 * - Re-attaches when scrolled within `reattachThreshold` (default 24px) of the bottom or on `jumpToBottom()`.
 * - Double-checks `stickToBottom` inside the rAF callback before writing `scrollTop`.
 */
export function useStickBottom(containerRef, options = {}) {
  const reattachThreshold = options.reattachThreshold ?? 24;
  const detachDelta = options.detachDelta ?? 4;
  const initialStick = options.initialStick !== false;

  const stickToBottom = ref(initialStick);
  const unreadCount = ref(0);
  const awayFromBottom = ref(false);
  const showJumpButton = computed(() => !stickToBottom.value && (awayFromBottom.value || unreadCount.value > 0));

  let boundEl = null;
  let lastScrollTop = 0;
  let anchorTop = 0;
  let lastViewportHeight = 0;
  let lastScrollHeight = 0;
  let minMaxTop = 0;
  let lastTouchY = null;
  let programmatic = false;
  let programmaticResetTimer = null;
  let smoothActive = false;
  let smoothTargetH = 0;
  let smoothResetTimer = null;
  let preserving = false;
  let anchorVersion = 0;
  // Detached readers need a message identity and an in-viewport offset, not
  // just a pixel scrollTop: narrowing a side panel reflows every prior row.
  // Keep only the current surface's actual DOM reference and geometry.
  let readingAnchor = null;

  function layoutGeometry(el) {
    return [el.clientWidth || 0, el.clientHeight || 0, el.scrollHeight || 0];
  }

  function changedGeometry(el, record = readingAnchor) {
    return !!record && record.el === el && layoutGeometry(el).some((v, i) => v !== record.geometry[i]);
  }

  function captureReadingAnchor(el, fresh = false) {
    const content = options.content?.value;
    if (!content?.querySelectorAll || !el?.getBoundingClientRect || stickToBottom.value || options.active?.() === false || !el.clientWidth || !el.clientHeight) {
      readingAnchor = null;
      return;
    }
    // Native clamp/resize scroll events may be delivered before the resize
    // callback. Do not replace the pre-resize reading position with the
    // now-wrong message. Explicit reader input invalidates it separately.
    if (!fresh && changedGeometry(el)) return;
    const top = el.getBoundingClientRect().top, bottom = top + el.clientHeight;
    const row = [...content.querySelectorAll("[data-message-seq]")].find(node => {
      const r = node.getBoundingClientRect();
      return r.bottom > top + 4 && r.top < bottom;
    });
    readingAnchor = row ? {el, content, row, seq: row.dataset.messageSeq, offset:row.getBoundingClientRect().top - top, geometry:layoutGeometry(el)} : null;
  }

  function restoreReadingAnchor(el, content) {
    const record = readingAnchor;
    if (!record || record.el !== el || record.content !== content || preserving || stickToBottom.value || options.active?.() === false || !el.clientWidth || !el.clientHeight) {
      captureReadingAnchor(el, true);
      return;
    }
    const row = content.contains?.(record.row) ? record.row : [...content.querySelectorAll("[data-message-seq]")].find(node => node.dataset.messageSeq === record.seq);
    if (row) {
      const r = row.getBoundingClientRect(), viewport = el.getBoundingClientRect();
      // If the anchored row itself becomes shorter, keep at least one line
      // within the viewport rather than retaining an impossible old offset.
      const offset = Math.max(1 - r.height, Math.min(record.offset, el.clientHeight - 1));
      const shift = r.top - viewport.top - offset;
      if (Math.abs(shift) > 1) {
        preserving = true;
        try {
          el.scrollTop += shift;
          lastScrollTop = anchorTop = el.scrollTop;
          lastScrollHeight = el.scrollHeight || 0;
          lastViewportHeight = el.clientHeight || 0;
          minMaxTop = Math.max(0, lastScrollHeight - lastViewportHeight);
          awayFromBottom.value = distanceFromBottom(el) > reattachThreshold;
        } finally { preserving = false; }
      }
    }
    captureReadingAnchor(el, true);
  }

  // A measured virtual row is already positioned by the real DOM. When
  // there is a live saved reader anchor, let that single mechanism restore
  // its offset after the virtual height cache updates, rather than also
  // applying an estimated above-row delta. If the anchor is absent, the
  // virtual list retains its previous fallback. Do not win over a new input.
  function preserveMeasuredAnchor() {
    const record = readingAnchor, el = containerRef?.value, content = options.content?.value;
    if (!record || record.el !== el || record.content !== content ||
        !content?.contains?.(record.row) || preserving || stickToBottom.value ||
        options.active?.() === false || !el.clientWidth || !el.clientHeight) return false;
    void nextTick(() => {
      if (readingAnchor === record && containerRef?.value === el && options.content?.value === content) {
        restoreReadingAnchor(el, content);
      }
    });
    return true;
  }

  // A fresh user gesture outranks any saved pre-reflow offset. Only treat a
  // pointer in the scroll-bar gutter as drag input; clicking a source card
  // to open a side panel should retain the reading position.
  function onReadingPointer(event) {
    const el = containerRef?.value;
    if (event?.pointerType === "touch" || (event?.target === el && el?.getBoundingClientRect &&
        event.clientX >= el.getBoundingClientRect().right - Math.max(16,(el.offsetWidth||0)-(el.clientWidth||0)))) readingAnchor=null;
  }
  function onReadingKey(event) {
    if (["ArrowUp","ArrowDown","PageUp","PageDown","Home","End"," "].includes(event?.key) && !event.target?.closest?.("button,a,input,textarea,select,[contenteditable]")) readingAnchor=null;
  }
  let rafId = 0;
  let pendingForce = false;
  let pendingBehavior = "instant";
  let pendingExplicitInstant = false;
  let pendingResolvers = [];

  function distanceFromBottom(el = containerRef?.value) {
    if (!el) return 0;
    return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
  }

  function isNearBottom(threshold = reattachThreshold) {
    return distanceFromBottom() <= threshold;
  }

  function clearSmooth() {
    smoothActive = false;
    smoothTargetH = 0;
    if (smoothResetTimer) {
      clearTimeout(smoothResetTimer);
      smoothResetTimer = null;
    }
  }

  function armSmoothWatchdog(ms = 220) {
    if (smoothResetTimer) clearTimeout(smoothResetTimer);
    smoothResetTimer = setTimeout(() => {
      smoothActive = false;
      smoothTargetH = 0;
      smoothResetTimer = null;
    }, ms);
  }

  function observeMaxTop(el = containerRef?.value) {
    if (!el) return;
    const curMax = Math.max(0, (el.scrollHeight || 0) - (el.clientHeight || 0));
    if (curMax < minMaxTop) minMaxTop = curMax;
  }

  function cancelPendingScroll(result = false) {
    if (rafId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
    rafId = 0;
    pendingForce = false;
    pendingBehavior = "instant";
    pendingExplicitInstant = false;
    if (pendingResolvers.length) {
      const resolvers = pendingResolvers;
      pendingResolvers = [];
      for (const resolve of resolvers) resolve(result);
    }
  }

  function detach() {
    const el = containerRef?.value;
    const wasSmooth = smoothActive;
    clearSmooth();
    if (wasSmooth && el && typeof el.scrollTo === "function") {
      el.scrollTo({ top: el.scrollTop, behavior: "instant" });
    }
    if (el) {
      lastScrollTop = el.scrollTop;
      anchorTop = lastScrollTop;
    }
    // Genuine input wins even in the frame of our last scroll write.
    if (options.content) { programmatic = false; clearTimeout(programmaticResetTimer); }
    if (stickToBottom.value) stickToBottom.value = false;
    if (distanceFromBottom(el) > reattachThreshold) awayFromBottom.value = true;
    cancelPendingScroll(false);
  }

  function onWheel(event) {
    if (!event) return;
    readingAnchor = null;
    if (event.deltaY < 0) {
      detach();
    } else if (event.deltaY > 0 && !stickToBottom.value && isNearBottom()) {
      stickToBottom.value = true;
      awayFromBottom.value = false;
      unreadCount.value = 0;
      anchorTop = containerRef?.value?.scrollTop ?? lastScrollTop;
    }
  }

  function onTouchStart(event) {
    readingAnchor = null;
    lastTouchY = event?.touches?.[0]?.clientY ?? null;
  }

  function onTouchMove(event) {
    readingAnchor = null;
    const y = event?.touches?.[0]?.clientY;
    if (lastTouchY != null && y != null && y - lastTouchY > 2) {
      // Finger dragging downward scrolls content upward toward older messages.
      detach();
    }
    if (y != null) lastTouchY = y;
  }

  function onScroll() {
    const el = containerRef?.value;
    if (!el) return;
    const top = el.scrollTop;
    const scrollH = el.scrollHeight || 0;
    const viewportHeight = el.clientHeight || 0;
    const maxTop = Math.max(0, scrollH - viewportHeight);
    const effectiveMinMaxTop = Math.min(minMaxTop, maxTop);
    const dist = Math.max(0, scrollH - top - viewportHeight);
    // Closing a soft keyboard increases the viewport, and confirming an outbox
    // row or trimming virtual rows can shrink scrollHeight before a new reply
    // grows it; in both cases the browser clamps scrollTop down to minMaxTop.
    const viewportGrowth = Math.max(0, viewportHeight - lastViewportHeight);
    const contentShrink = Math.max(0, lastScrollHeight - scrollH);
    const clampDrop = Math.max(viewportGrowth + contentShrink, lastScrollTop - effectiveMinMaxTop);
    const layoutClamp = options.content && stickToBottom.value
      && (dist <= 2 || (clampDrop > 0 && top >= lastScrollTop - clampDrop - 2));
    lastViewportHeight = viewportHeight;
    lastScrollHeight = scrollH;
    minMaxTop = maxTop;
    if (preserving) {
      lastScrollTop = top;
      anchorTop = top;
      return;
    }
    // Width/content reflow and its browser scroll clamp are not a genuine
    // upward/downward gesture and must not relock an old-history reader.
    if (!stickToBottom.value && changedGeometry(el)) {
      lastScrollTop = anchorTop = top;
      return;
    }
    if (smoothActive) {
      if (dist <= 2) clearSmooth();
      else if (top >= lastScrollTop - 2) armSmoothWatchdog(220);
    }
    const referenceTop = stickToBottom.value ? Math.max(lastScrollTop, anchorTop) : lastScrollTop;
    const movedUp = top < referenceTop - detachDelta;
    if ((programmatic || smoothActive) && !(options.content && movedUp && !layoutClamp)) {
      lastScrollTop = top;
      anchorTop = layoutClamp ? top : Math.max(anchorTop, top);
      if (dist <= reattachThreshold) awayFromBottom.value = false;
      captureReadingAnchor(el);
      return;
    }
    if (movedUp && !layoutClamp) {
      clearSmooth();
      stickToBottom.value = false;
      awayFromBottom.value = dist > reattachThreshold;
      cancelPendingScroll(false);
      anchorTop = top;
    } else if (dist <= reattachThreshold && (stickToBottom.value || top > lastScrollTop)) {
      stickToBottom.value = true;
      awayFromBottom.value = false;
      unreadCount.value = 0;
      anchorTop = layoutClamp ? top : Math.max(anchorTop, top);
    } else if (!stickToBottom.value) {
      awayFromBottom.value = dist > reattachThreshold;
      anchorTop = top;
    }
    lastScrollTop = top;
    captureReadingAnchor(el);
  }

  function bind(el) {
    if (boundEl === el) return;
    unbind();
    if (!el || typeof el.addEventListener !== "function") return;
    boundEl = el;
    lastScrollTop = el.scrollTop || 0;
    anchorTop = lastScrollTop;
    lastViewportHeight = el.clientHeight || 0;
    lastScrollHeight = el.scrollHeight || 0;
    minMaxTop = Math.max(0, lastScrollHeight - lastViewportHeight);
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    if (options.content) {
      el.addEventListener("pointerdown", onReadingPointer, { passive: true });
      el.addEventListener("keydown", onReadingKey, { passive: true });
    }
  }

  function unbind() {
    if (!boundEl) return;
    if (typeof boundEl.removeEventListener === "function") {
      boundEl.removeEventListener("scroll", onScroll);
      boundEl.removeEventListener("wheel", onWheel);
      boundEl.removeEventListener("touchstart", onTouchStart);
      boundEl.removeEventListener("touchmove", onTouchMove);
      if (options.content) {
        boundEl.removeEventListener("pointerdown", onReadingPointer);
        boundEl.removeEventListener("keydown", onReadingKey);
      }
    }
    boundEl = null;
    readingAnchor = null;
  }

  function performScroll(force, behavior) {
    const el = containerRef?.value;
    // Second-stage intent verification: if the user scrolled up while async work or rAF was pending, do not yank.
    if (!el || el.isConnected === false || options.active?.() === false || (!force && !stickToBottom.value)) return false;
    const scrollH = el.scrollHeight || 0;
    const clientH = el.clientHeight || 0;
    const curTop = el.scrollTop || 0;
    const targetTop = Math.max(0, scrollH - clientH);
    lastViewportHeight = clientH;
    lastScrollHeight = scrollH;
    minMaxTop = targetTop;
    programmatic = true;
    clearTimeout(programmaticResetTimer);
    if (behavior === "smooth" && typeof el.scrollTo === "function") {
      if (!smoothActive || Math.abs(scrollH - smoothTargetH) > 2) {
        el.scrollTo({ top: scrollH, behavior: "smooth" });
        smoothTargetH = scrollH;
      }
      smoothActive = true;
      armSmoothWatchdog(450);
      lastScrollTop = curTop;
      anchorTop = curTop;
    } else {
      const wasSmooth = smoothActive;
      clearSmooth();
      if (wasSmooth && typeof el.scrollTo === "function") {
        el.scrollTo({ top: scrollH, behavior: "instant" });
      } else if (curTop !== scrollH && Math.abs(curTop - targetTop) > 1) {
        // Avoid redundant scrollTop writes and a second synchronous layout read after writing.
        el.scrollTop = scrollH;
      }
      const actualTop = el.scrollTop ?? targetTop;
      const settledTop = Math.abs(actualTop - targetTop) <= 2 ? actualTop : targetTop;
      lastScrollTop = settledTop;
      anchorTop = settledTop;
    }
    awayFromBottom.value = false;
    programmaticResetTimer = setTimeout(() => { programmatic = false; }, behavior === "smooth" ? 450 : 0);
    return true;
  }

  /**
   * Batched scroll-to-bottom scheduled via rAF (with nextTick fallback when hidden/non-DOM).
   * Respects `stickToBottom` both at call time and at execution time unless `force: true`.
   */
  function scrollToBottom(opts = {}) {
    const force = Boolean(opts?.force);
    const explicitBehavior = opts?.behavior === "smooth" ? "smooth" : opts?.behavior === "instant" ? "instant" : "";
    const resetUnread = opts?.resetUnread !== false;
    observeMaxTop();
    if (force) {
      // A send/jump supersedes a reader anchor even if older() is still in flight.
      if (preserving) { anchorVersion++; preserving = false; }
      stickToBottom.value = true;
      awayFromBottom.value = false;
      if (resetUnread) unreadCount.value = 0;
    } else if (!stickToBottom.value) {
      return Promise.resolve(false);
    }

    // While a smooth jump-to-bottom is gliding and height has not changed, ignore redundant ResizeObserver nudges.
    if (!force && !explicitBehavior && smoothActive && !pendingExplicitInstant) {
      const curScrollH = containerRef?.value?.scrollHeight || 0;
      if (Math.abs(curScrollH - smoothTargetH) <= 2) {
        return Promise.resolve(true);
      }
    }

    pendingForce = pendingForce || force;
    if (explicitBehavior === "smooth") {
      pendingBehavior = "smooth";
      pendingExplicitInstant = false;
    } else if (explicitBehavior === "instant" || force) {
      pendingBehavior = "instant";
      pendingExplicitInstant = true;
    } else if (smoothActive && !pendingExplicitInstant) {
      pendingBehavior = "smooth";
    }

    return new Promise((resolve) => {
      pendingResolvers.push(resolve);
      if (rafId) return;
      const flush = () => {
        rafId = 0;
        const doForce = pendingForce;
        const doBehavior = pendingBehavior;
        const resolvers = pendingResolvers;
        pendingForce = false;
        pendingBehavior = "instant";
        pendingExplicitInstant = false;
        pendingResolvers = [];
        const scrolled = performScroll(doForce, doBehavior);
        for (const done of resolvers) done(scrolled);
      };
      const useRaf = typeof requestAnimationFrame === "function" && (typeof document === "undefined" || document.visibilityState !== "hidden");
      if (useRaf) {
        rafId = requestAnimationFrame(flush);
      } else {
        rafId = -1;
        void nextTick().then(() => {
          if (rafId === -1) flush();
        });
      }
    });
  }

  /** Re-lock stick-to-bottom, clear unread counter, and scroll smoothly to the bottom. */
  function jumpToBottom(behavior = "smooth") {
    return scrollToBottom({ force: true, behavior, resetUnread: true });
  }

  /** Record incoming messages: auto-follow if locked to bottom, else increment `unreadCount`. */
  function notifyNewMessages(count = 1) {
    const n = Math.max(1, Number(count) || 1);
    if (stickToBottom.value) {
      return scrollToBottom();
    }
    unreadCount.value += n;
    awayFromBottom.value = true;
    return Promise.resolve(false);
  }

  function lock() {
    readingAnchor = null;
    stickToBottom.value = true;
    awayFromBottom.value = false;
    unreadCount.value = 0;
  }

  function unlock() {
    readingAnchor = null;
    clearSmooth();
    stickToBottom.value = false;
    cancelPendingScroll(false);
  }

  function resetUnread() {
    unreadCount.value = 0;
  }

  /** Run an async prepend (e.g. `loadOlder`) while preserving the reader's visual scroll offset. */
  async function preservePosition(fn) {
    const el = containerRef?.value;
    if (!el) return await fn();
    const prevHeight = el.scrollHeight;
    const prevTop = el.scrollTop;
    const version = anchorVersion;
    readingAnchor = null;
    preserving = true;
    try {
      const res = await fn();
      await nextTick();
      if (version === anchorVersion && containerRef?.value === el) {
        el.scrollTop = prevTop + (el.scrollHeight - prevHeight);
        lastScrollTop = el.scrollTop;
        anchorTop = lastScrollTop;
        lastScrollHeight = el.scrollHeight || 0;
        lastViewportHeight = el.clientHeight || 0;
        minMaxTop = Math.max(0, lastScrollHeight - lastViewportHeight);
      }
      return res;
    } finally {
      if (version === anchorVersion) {
        preserving = false;
        captureReadingAnchor(el, true);
      }
    }
  }

  /** Snapshot current scroll state (`null` means pinned to bottom; number is pixel `scrollTop`). */
  function saveScrollPosition() {
    if (stickToBottom.value) return null;
    return containerRef?.value?.scrollTop ?? 0;
  }

  /** Restore a scroll snapshot captured by `saveScrollPosition()`. */
  async function restoreScrollPosition(savedTop) {
    if (savedTop == null) return scrollToBottom({ force: true });
    unlock();
    await nextTick();
    const el = containerRef?.value;
    if (!el) return false;
    preserving = true;
    try {
      el.scrollTop = savedTop;
      lastScrollTop = el.scrollTop;
      anchorTop = lastScrollTop;
      lastScrollHeight = el.scrollHeight || 0;
      lastViewportHeight = el.clientHeight || 0;
      minMaxTop = Math.max(0, lastScrollHeight - lastViewportHeight);
      awayFromBottom.value = distanceFromBottom(el) > reattachThreshold;
      if (!awayFromBottom.value) stickToBottom.value = true;
    } finally {
      preserving = false;
      captureReadingAnchor(el, true);
    }
    return true;
  }

  const stopWatch = watch(() => containerRef?.value, (el) => bind(el), { immediate: true });

  // Opt-in for chat surfaces whose content can grow after Vue's message update
  // (images, markdown, virtual rows). Both resize notifications share the
  // ordinary rAF scroll and recheck the reader's intent before writing.
  const stopResize = options.content && typeof ResizeObserver !== "undefined"
    ? watch([() => containerRef?.value, () => options.content.value, () => options.active?.() !== false],
        ([el, content, active], _, onCleanup) => {
          if (!active || !el || !content) return;
          captureReadingAnchor(el, true);
          const observer = new ResizeObserver(() => {
            observeMaxTop(el);
            if (!preserving && stickToBottom.value) {
              readingAnchor = null;
              if (!rafId) void scrollToBottom();
            } else if (!preserving) restoreReadingAnchor(el, content);
          });
          observer.observe(el);
          observer.observe(content);
          onCleanup(() => {observer.disconnect();readingAnchor=null;});
        }, { immediate: true, flush: "post" })
    : null;

  function dispose() {
    stopResize?.();
    stopWatch();
    unbind();
    cancelPendingScroll(false);
    clearSmooth();
    clearTimeout(programmaticResetTimer);
  }

  if (getCurrentScope()) {
    onScopeDispose(dispose);
  }

  return {
    stickToBottom,
    unreadCount,
    awayFromBottom,
    showJumpButton,
    distanceFromBottom,
    isNearBottom,
    isSmoothScrolling: () => smoothActive,
    scrollToBottom,
    jumpToBottom,
    notifyNewMessages,
    lock,
    unlock,
    resetUnread,
    preservePosition,
    preserveMeasuredAnchor,
    saveScrollPosition,
    restoreScrollPosition,
    dispose,
  };
}
