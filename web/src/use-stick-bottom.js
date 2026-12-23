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
  let lastViewportHeight = 0;
  let lastTouchY = null;
  let programmatic = false;
  let programmaticResetTimer = null;
  let preserving = false;
  let anchorVersion = 0;
  let rafId = 0;
  let pendingForce = false;
  let pendingBehavior = "instant";
  let pendingResolvers = [];

  function distanceFromBottom(el = containerRef?.value) {
    if (!el) return 0;
    return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
  }

  function isNearBottom(threshold = reattachThreshold) {
    return distanceFromBottom() <= threshold;
  }

  function cancelPendingScroll(result = false) {
    if (rafId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
    rafId = 0;
    pendingForce = false;
    pendingBehavior = "instant";
    if (pendingResolvers.length) {
      const resolvers = pendingResolvers;
      pendingResolvers = [];
      for (const resolve of resolvers) resolve(result);
    }
  }

  function detach() {
    const el = containerRef?.value;
    if (el) lastScrollTop = el.scrollTop;
    // Genuine input wins even in the frame of our last scroll write.
    if (options.content) { programmatic = false; clearTimeout(programmaticResetTimer); }
    if (stickToBottom.value) stickToBottom.value = false;
    if (distanceFromBottom(el) > reattachThreshold) awayFromBottom.value = true;
    cancelPendingScroll(false);
  }

  function onWheel(event) {
    if (event && event.deltaY < 0) detach();
  }

  function onTouchStart(event) {
    lastTouchY = event?.touches?.[0]?.clientY ?? null;
  }

  function onTouchMove(event) {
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
    const viewportHeight = el.clientHeight;
    const dist = Math.max(0, el.scrollHeight - top - viewportHeight);
    // Closing a soft keyboard increases the viewport; the browser reduces
    // scrollTop to its new maximum. That is not a request to read history.
    // A reply can also grow the column before the clamp event is delivered.
    const viewportGrowth = Math.max(0, viewportHeight - lastViewportHeight);
    const layoutClamp = options.content && stickToBottom.value
      && (dist <= 1 || (viewportGrowth > 0 && top >= lastScrollTop - viewportGrowth - 1));
    lastViewportHeight = viewportHeight;
    if (preserving) {
      lastScrollTop = top;
      return;
    }
    const movedUp = top < lastScrollTop - detachDelta;
    if (programmatic && !(options.content && movedUp && !layoutClamp)) {
      lastScrollTop = top;
      if (dist <= reattachThreshold) awayFromBottom.value = false;
      return;
    }
    if (movedUp && !layoutClamp) {
      stickToBottom.value = false;
      awayFromBottom.value = dist > reattachThreshold;
      cancelPendingScroll(false);
    } else if (dist <= reattachThreshold) {
      stickToBottom.value = true;
      awayFromBottom.value = false;
      unreadCount.value = 0;
    } else if (!stickToBottom.value) {
      awayFromBottom.value = true;
    }
    lastScrollTop = top;
  }

  function bind(el) {
    if (boundEl === el) return;
    unbind();
    if (!el || typeof el.addEventListener !== "function") return;
    boundEl = el;
    lastScrollTop = el.scrollTop || 0;
    lastViewportHeight = el.clientHeight;
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
  }

  function unbind() {
    if (!boundEl) return;
    if (typeof boundEl.removeEventListener === "function") {
      boundEl.removeEventListener("scroll", onScroll);
      boundEl.removeEventListener("wheel", onWheel);
      boundEl.removeEventListener("touchstart", onTouchStart);
      boundEl.removeEventListener("touchmove", onTouchMove);
    }
    boundEl = null;
  }

  function performScroll(force, behavior) {
    const el = containerRef?.value;
    // Second-stage intent verification: if the user scrolled up while async work or rAF was pending, do not yank.
    if (!el || el.isConnected === false || options.active?.() === false || (!force && !stickToBottom.value)) return false;
    const scrollH = el.scrollHeight || 0;
    const clientH = el.clientHeight || 0;
    const curTop = el.scrollTop || 0;
    lastViewportHeight = clientH;
    programmatic = true;
    clearTimeout(programmaticResetTimer);
    if (behavior === "smooth" && typeof el.scrollTo === "function") {
      el.scrollTo({ top: scrollH, behavior: "smooth" });
      lastScrollTop = curTop;
    } else {
      const targetTop = Math.max(0, scrollH - clientH);
      // Avoid redundant scrollTop writes and a second synchronous layout read after writing.
      if (curTop !== scrollH && Math.abs(curTop - targetTop) > 1) {
        el.scrollTop = scrollH;
      }
      lastScrollTop = targetTop;
    }
    awayFromBottom.value = false;
    programmaticResetTimer = setTimeout(() => { programmatic = false; }, behavior === "smooth" ? 350 : 0);
    return true;
  }

  /**
   * Batched scroll-to-bottom scheduled via rAF (with nextTick fallback when hidden/non-DOM).
   * Respects `stickToBottom` both at call time and at execution time unless `force: true`.
   */
  function scrollToBottom(opts = {}) {
    const force = Boolean(opts?.force);
    const behavior = opts?.behavior === "smooth" ? "smooth" : "instant";
    const resetUnread = opts?.resetUnread !== false;
    if (force) {
      // A send/jump supersedes a reader anchor even if older() is still in flight.
      if (options.content && preserving) { anchorVersion++; preserving = false; }
      stickToBottom.value = true;
      awayFromBottom.value = false;
      if (resetUnread) unreadCount.value = 0;
    } else if (!stickToBottom.value) {
      return Promise.resolve(false);
    }
    pendingForce = pendingForce || force;
    if (behavior === "smooth") pendingBehavior = "smooth";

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
    stickToBottom.value = true;
    awayFromBottom.value = false;
    unreadCount.value = 0;
  }

  function unlock() {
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
    preserving = true;
    try {
      const res = await fn();
      await nextTick();
      if (version === anchorVersion && containerRef?.value === el) {
        el.scrollTop = prevTop + (el.scrollHeight - prevHeight);
        lastScrollTop = el.scrollTop;
      }
      return res;
    } finally {
      if (version === anchorVersion) preserving = false;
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
      awayFromBottom.value = distanceFromBottom(el) > reattachThreshold;
      if (!awayFromBottom.value) stickToBottom.value = true;
    } finally {
      preserving = false;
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
          const observer = new ResizeObserver(() => {
            if (!preserving && stickToBottom.value && !rafId) void scrollToBottom();
          });
          observer.observe(el);
          observer.observe(content);
          onCleanup(() => observer.disconnect());
        }, { immediate: true, flush: "post" })
    : null;

  function dispose() {
    stopResize?.();
    stopWatch();
    unbind();
    cancelPendingScroll(false);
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
    scrollToBottom,
    jumpToBottom,
    notifyNewMessages,
    lock,
    unlock,
    resetUnread,
    preservePosition,
    saveScrollPosition,
    restoreScrollPosition,
    dispose,
  };
}
