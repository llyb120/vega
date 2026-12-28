<script setup vapor>
import Icon from "./Icon.vue";
import { generateClientMessageId } from "./use-outbox.js";
import { SseSocket } from "./sse-socket.js";
import { computed, ref, watch, onMounted, onActivated, onDeactivated, onBeforeUnmount, onUnmounted } from "vue";
const props = defineProps({ api: Function, employeeId: String, taskId: String, csrf: String, targetTab: Object, compact: Boolean, defaultOpenUrl: String, active: { type: Boolean, default: true }, canOperate: { type: Boolean, default: true }, onReturnTask: Function, onCompleteAssist: Function, onDismissTarget: Function, onOpenAllTabs: Function }); defineExpose({ disconnect });
const status = ref(null),
  tabs = ref([]),
  selected = ref(""),
  screenshot = ref(null),
  busy = ref(false),
  error = ref(""),
  info = ref(""),
  text = ref(""),
  address = ref(""),
  imageReady = ref(false),
  liveState = ref("offline"),
  inputBusy = ref(false),
  operating = ref(false),
  serverCanControl = ref(null),
  zoom = ref(1),
  panX = ref(0),
  panY = ref(0),
  stageEl = ref(null),
  imgEl = ref(null);
const effectiveCanOperate = computed(() => props.canOperate !== false && serverCanControl.value !== false);
const remote = computed(() => operating.value && liveState.value === "control");
const stateLabel = computed(
  () =>
    ({
      offline: "已断开",
      view: "查看中",
      connecting: "连接中",
      waiting: "等待控制权…",
      control: inputBusy.value ? "同步中…" : "操作中",
    })[liveState.value] || "实时画面",
);
const inputDisabled = computed(
  () => !remote.value || busy.value || inputBusy.value || !imageReady.value,
);
const DRAG_PX = 6;
let socket = null,
  sequence = 0,
  inflight = 0,
  outbox = [],
  remoteDrag = null,
  afterInput = 0,
  connectTimer = null,
  retryTimer = null,
  liveRetries = 0,
  resumeTab = null,
  gesture = null,
  touchGesture = null,
  lastTouchAt = 0,
  suppressClick = false;
let imageURL = "",
  previousImageURL = "",
  shownFrame = null,
  frameDecodeSeq = 0,
  lastImageWidth = 0,
  lastImageHeight = 0,
  deactivated = false,
  everLoaded = false,
  stageResizeObserver = null;
function resetInput() {
  clearTimeout(remoteDrag?.timer);
  remoteDrag = null;
  afterInput = 0;
  inputBusy.value = false;
  outbox = [];
  gesture = null;
  touchGesture = null;
  suppressClick = false;
  finishViewTransform();
}
function disconnect() {
  version++;
  frameDecodeSeq++;
  operating.value = false;
  resetInput();
  clearTimeout(connectTimer);
  connectTimer = null;
  clearTimeout(retryTimer);
  retryTimer = null;
  socket?.close();
  socket = null;
  inflight = 0;
  inputBusy.value = false;
  liveState.value = "offline";
}
function resetView() {
  zoom.value = 1;
  panX.value = 0;
  panY.value = 0;
  scheduleViewTransform(true);
}
let cachedImgEl = null,
  cachedBaseRect = null,
  transformRaf = 0,
  transformDirty = false,
  willChangeTimer = null;
function formatViewTransform() {
  return `translate3d(${panX.value}px, ${panY.value}px, 0) scale(${zoom.value})`;
}
function flushViewTransform() {
  if (!cachedImgEl?.style) return;
  cachedImgEl.style.transform = formatViewTransform();
}
function setWillChange(active, releaseMs = 0) {
  clearTimeout(willChangeTimer);
  willChangeTimer = null;
  if (!cachedImgEl?.style) return;
  if (active) {
    if (cachedImgEl.style.willChange !== "transform") cachedImgEl.style.willChange = "transform";
    if (releaseMs > 0) {
      willChangeTimer = setTimeout(() => {
        willChangeTimer = null;
        if (cachedImgEl?.style && !gesture?.view && !touchGesture?.view) cachedImgEl.style.willChange = "";
      }, releaseMs);
    }
  } else if (cachedImgEl.style.willChange) {
    cachedImgEl.style.willChange = "";
  }
}
function scheduleViewTransform(immediate = false, releaseMs = 0) {
  if (!cachedImgEl?.style) return;
  if (immediate || typeof requestAnimationFrame !== "function") {
    if (transformRaf && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(transformRaf);
      transformRaf = 0;
    }
    transformDirty = false;
    flushViewTransform();
    setWillChange(releaseMs > 0, releaseMs);
    return;
  }
  setWillChange(true, releaseMs);
  if (!transformRaf) {
    flushViewTransform();
    transformRaf = requestAnimationFrame(() => {
      transformRaf = 0;
      if (transformDirty) {
        transformDirty = false;
        flushViewTransform();
      }
    });
  } else {
    transformDirty = true;
  }
}
function finishViewTransform() {
  if (transformRaf && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(transformRaf);
    transformRaf = 0;
  }
  if (transformDirty) {
    transformDirty = false;
    flushViewTransform();
  }
  setWillChange(false);
}
function bindCachedImage(el) {
  if (cachedImgEl !== el) {
    if (cachedImgEl?.style) cachedImgEl.style.willChange = "";
    cachedImgEl = el || null;
    cachedBaseRect = null;
    if (cachedImgEl?.style) flushViewTransform();
  }
}
function invalidateImageRect() {
  cachedBaseRect = null;
}
function resolveImageEl(event) {
  if (cachedImgEl && cachedImgEl.isConnected !== false) return cachedImgEl;
  const el = event?.currentTarget?.querySelector?.("img") || null;
  if (el) {
    cachedImgEl = el;
    cachedBaseRect = null;
  }
  return el;
}
function rectFromBase() {
  if (!cachedBaseRect) return null;
  const z = zoom.value || 1;
  return {
    left: cachedBaseRect.left + panX.value,
    top: cachedBaseRect.top + panY.value,
    width: cachedBaseRect.width * z,
    height: cachedBaseRect.height * z,
  };
}
function zoomView(event, factor) {
  const next = Math.max(0.1, Math.min(4, zoom.value * factor)),
    ratio = next / zoom.value,
    rect = imageRect(event),
    x = event.clientX ?? rect.left + rect.width / 2,
    y = event.clientY ?? rect.top + rect.height / 2;
  panX.value += (x - rect.left) * (1 - ratio);
  panY.value += (y - rect.top) * (1 - ratio);
  zoom.value = next;
  scheduleViewTransform(false, 180);
}
function requestControl() {
  if (typeof effectiveCanOperate !== "undefined" && !effectiveCanOperate.value) return;
  if (liveState.value !== "view" || !imageReady.value || socket?.readyState !== SseSocket.OPEN) return;
  resetInput();
  operating.value = true;
  liveState.value = "waiting";
  socket.send(JSON.stringify({ type: "mode", mode: "control" }));
}
function releaseControl() {
  operating.value = false;
  resetInput();
  if (socket?.readyState === SseSocket.OPEN) {
    liveState.value = "view";
    socket.send(JSON.stringify({ type: "mode", mode: "view" }));
  }
}
function revokeFrameURL(url) {
  if (url && typeof url === "string" && url.startsWith("blob:") && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    URL.revokeObjectURL(url);
  }
}
async function decodeFrameURL(base64) {
  if (typeof Uint8Array.fromBase64 === "function") {
    const bytes = Uint8Array.fromBase64(base64);
    return URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }));
  }
  const dataUrl = "data:image/jpeg;base64," + base64;
  if (typeof fetch === "function") {
    try {
      const response = await fetch(dataUrl);
      if (response.ok) return URL.createObjectURL(await response.blob());
    } catch {
      // Safe fallback to direct data URL; Image.decode() still validates JPEG integrity.
    }
  }
  return dataUrl;
}
function canStream() {
  return !disposed && !deactivated && props.active !== false && !document.hidden;
}
function suspendLive(reasonText) {
  if (socket || retryTimer || busy.value) {
    resumeTab = tabs.value.find((tab) => tab.tag === selected.value) || resumeTab || null;
  }
  disconnect();
  busy.value = false;
  imageReady.value = false;
  if (reasonText) info.value = reasonText;
}
function resumeLive() {
  if (!canStream() || socket || busy.value) return;
  if (resumeTab) {
    const tab = resumeTab;
    resumeTab = null;
    void capture(tab, true);
  } else if (!everLoaded) {
    void refresh();
  }
}
function loadedImage() {
  if (previousImageURL) {
    revokeFrameURL(previousImageURL);
    previousImageURL = "";
  }
  if (imgEl.value && imgEl.value !== cachedImgEl) bindCachedImage(imgEl.value);
  const w = screenshot.value?.image?.width || 0;
  const h = screenshot.value?.image?.height || 0;
  if (w !== lastImageWidth || h !== lastImageHeight) {
    lastImageWidth = w;
    lastImageHeight = h;
    invalidateImageRect();
  }
  imageFailStreak = 0;
  if (!screenshot.value || socket?.readyState !== SseSocket.OPEN) return;
  imageReady.value = true;
  shownFrame = screenshot.value;
  if (/画面已过期|网页或视口已变化/.test(error.value) || /画面已过期|网页或视口已变化|请等待实时画面/.test(info.value)) {
    error.value = "";
    info.value = "";
  }
  socket.send(
    JSON.stringify({ type: "frame_ack", frameId: screenshot.value.frameId }),
  );
  flushInput();
}
function hidden() {
  if (document.hidden) {
    suspendLive("页面已隐藏，实时连接已释放；回到页面后自动重连。");
  } else {
    resumeLive();
  }
}
const keys = [
  ["Tab", "Tab"],
  ["Shift+Tab", "上一个输入框"],
  ["Escape", "Esc"],
  ["Backspace", "退格"],
  ["Ctrl+A", "全选"],
  ["ArrowLeft", "←"],
  ["ArrowRight", "→"],
  ["ArrowUp", "↑"],
  ["ArrowDown", "↓"],
];
let version = 0,
  disposed = false;
const pageURL = computed(
  () =>
    screenshot.value?.url ||
    tabs.value.find((tab) => tab.tag === selected.value)?.url ||
    "",
);
function siteName(url) {
  try {
    const parsed = new URL(url);
    return parsed.host || parsed.href;
  } catch {
    return "网页地址";
  }
}
const viewable = (tab) =>
  tab?.controllable === true && /^(https?:\/\/|about:blank$)/i.test(tab.url);
/** `resume` reconnects the same tab quietly: the last picture and zoom stay until a fresh frame arrives. */
async function capture(tab, resume = false) {
  if (busy.value || !viewable(tab) || !canStream()) return;
  disconnect();
  const request = ++version;
  if (!resume) {
    liveRetries = 0;
    resetView();
    screenshot.value = null;
  }
  if (selected.value !== tab.tag) text.value = "";
  imageReady.value = false;
  imageFailStreak = 0;
  selected.value = tab.tag;
  error.value = "";
  info.value = "";
  busy.value = true;
  liveState.value = "connecting";
  try {
    const ticketRes = await props.api("/chrome/live", "POST", {
      tabTag: tab.tag,
    });
    const { ticket } = ticketRes;
    if (typeof ticketRes?.canControl === "boolean") serverCanControl.value = ticketRes.canControl;
    if (disposed || request !== version || !canStream()) return;
    const url = new URL("/api/chrome/live", window.location.href);
    url.searchParams.set("ticket", ticket);
    if (props.employeeId) url.searchParams.set("employeeId", props.employeeId);
    // 浏览器实时画面的上行是另一个路径；同一通道的上行按到达顺序交给 LiveSession.message()。
    const input = new URL("/api/chrome/live/input", window.location.href);
    if (props.employeeId) input.searchParams.set("employeeId", props.employeeId);
    const ws = new SseSocket(url, { csrf: props.csrf, uplink: input });
    socket = ws;
    let serverError = false;
    const fail = (reason) => {
      if (disposed || request !== version || socket !== ws) return;
      disconnect();
      imageReady.value = false;
      busy.value = false;
      error.value = reason;
    };
    // Don't reclaim a stream deliberately closed by the server, e.g. because another window took over.
    const lost = ({ code, reason }) => {
      if (disposed || request !== version || socket !== ws) return;
      if (!inflight && !remoteDrag && !serverError && ![1000, 4401, 4403].includes(code) && liveRetries < 3 && canStream()) {
        const delay = 1000 * 2 ** liveRetries++;
        disconnect();
        const retryVersion = version;
        busy.value = false;
        imageReady.value = false;
        info.value = "实时连接中断，正在自动重连…";
        retryTimer = setTimeout(() => {
          if (!disposed && retryVersion === version && canStream()) void capture(tab, true);
        }, delay);
        return;
      }
      fail(
        inflight || remoteDrag
          ? "连接中断，操作可能已执行，请核对网页，不要重复提交"
          : error.value || (code === 4401
            ? "Nova 登录已失效，请重新登录后再连接"
            : `${reason || "实时连接已断开"}，点击刷新截图重新连接`),
      );
    };
    // Headers alone don't mean the server is delivering SSE events.
    connectTimer = setTimeout(
      () => lost({ code: 1006, reason: "等待实时通道就绪超时" }),
      30000,
    );
    ws.onclose = lost;
    ws.onmessage = async (event) => {
      if (disposed || request !== version || socket !== ws) return;
      const value = event.value;
      if (!value) {
        fail("实时画面格式无效，请重新连接");
        return;
      }
      try {
        if (value.type === "frame" && value.same === true) {
          frameDecodeSeq++;
          // The picture did not change: keep the shown image, take the fresh frame state, acknowledge at once.
          const image = imageReady.value && screenshot.value?.image;
          if (!image) {
            ws.send(JSON.stringify({ type: "frame_ack", frameId: value.frameId, resend: true }));
            return;
          }
          const { same, ...frame } = value;
          acceptScreenshot({ ...frame, snapshotId: "live-" + value.frameId, image });
          loadedImage();
          busy.value = false;
        } else if (value.type === "frame") {
          if (typeof value.data !== "string" || value.data.length > 6000000)
            throw Error("画面过大");
          const decodeToken = ++frameDecodeSeq;
          let nextURL;
          try {
            nextURL = await decodeFrameURL(value.data);
          } catch {
            if (disposed || request !== version || socket !== ws || decodeToken !== frameDecodeSeq) return;
            imageFailStreak++;
            info.value = "收到损坏画面帧，已跳过";
            if (value.frameId && ws.readyState === SseSocket.OPEN)
              ws.send(JSON.stringify({ type: "frame_ack", frameId: value.frameId, resend: true }));
            return;
          }
          if (disposed || request !== version || socket !== ws || decodeToken !== frameDecodeSeq) {
            revokeFrameURL(nextURL);
            return;
          }
          const preview = new Image();
          preview.src = nextURL;
          try {
            await preview.decode();
          } catch {
            revokeFrameURL(nextURL);
            if (disposed || request !== version || socket !== ws || decodeToken !== frameDecodeSeq) return;
            imageFailStreak++;
            info.value = "画面帧无法解码，已跳过";
            if (value.frameId && ws.readyState === SseSocket.OPEN)
              ws.send(JSON.stringify({ type: "frame_ack", frameId: value.frameId, resend: true }));
            return;
          }
          if (disposed || request !== version || socket !== ws || decodeToken !== frameDecodeSeq) {
            revokeFrameURL(nextURL);
            return;
          }
          if (previousImageURL) revokeFrameURL(previousImageURL);
          previousImageURL = imageURL;
          imageURL = nextURL;
          imageFailStreak = 0;
          const { data, ...frame } = value;
          liveRetries = 0;
          if (info.value.startsWith("实时连接中断")) info.value = "";
          acceptScreenshot({
            ...frame,
            snapshotId: "live-" + value.frameId,
            image: {
              url: imageURL,
              width: value.width,
              height: value.height,
            },
          });
          busy.value = false;
        } else if (value.type === "ready") {
          clearTimeout(connectTimer);
          if (typeof value.canControl === "boolean") serverCanControl.value = value.canControl;
          liveState.value = "view";
        } else if (value.type === "mode") {
          if (typeof value.canControl === "boolean") serverCanControl.value = value.canControl;
          if (value.mode === "control" && !operating.value) {
            releaseControl();
            return;
          }
          liveState.value = value.mode;
          if (value.mode !== "control" && value.mode !== "waiting") {
            operating.value = false;
            resetInput();
          }
          info.value = value.reason || "";
        } else if (value.type === "input_result" || value.type === "pointer_result") {
          inputResult(value);
        } else if (value.type === "error") {
          serverError = true;
          error.value = value.reason;
        }
      } catch {
        fail("实时画面格式无效，请重新连接");
      }
    };
  } catch (e) {
    if (!disposed && request === version) {
      disconnect();
      busy.value = false;
      error.value = e.message;
    }
  }
}
async function stopBrowser() {
  if (busy.value) return;
  everLoaded = true;
  resumeTab = null;
  busy.value = true;
  disconnect();
  try {
    await props.api("/chrome", "POST", { operation: "close" });
    tabs.value = []; status.value = null; screenshot.value = null;
    info.value = "实例已停止，登录态保留；刷新标签页可重新启动。";
  } catch (e) { error.value = e.message; }
  finally { busy.value = false; }
}
async function openNewTab(url = "") {
  if (busy.value || !effectiveCanOperate.value) return;
  const request = ++version;
  busy.value = true;
  error.value = "";
  info.value = "";
  let createdTag = "";
  try {
    const payload = { requestId: generateClientMessageId(), ...(url ? { url } : {}) };
    const opened = await props.api("/chrome/open", "POST", payload);
    if (disposed || request !== version) return;
    createdTag = opened?.tabTag || "";
    if (createdTag) selected.value = createdTag;
  } catch (e) {
    if (!disposed && request === version) error.value = e.message;
  } finally {
    if (!disposed && request === version) busy.value = false;
  }
  if (!disposed && request === version && createdTag) await refresh();
}
function pickTargetTab(list) {
  const hint = props.targetTab;
  if (hint) {
    const byTag = hint.tabTag ? list.find((t) => t.tag === hint.tabTag && viewable(t)) : null;
    if (byTag) return { tab: byTag, matched: true };
    if (hint.url) {
      const exact = list.find((t) => t.url === hint.url && viewable(t));
      if (exact) return { tab: exact, matched: true };
      try {
        const want = new URL(hint.url);
        const byPath = list.find((t) => {
          if (!viewable(t)) return false;
          try { const u = new URL(t.url); return u.origin === want.origin && u.pathname === want.pathname; } catch { return false; }
        });
        if (byPath) return { tab: byPath, matched: true };
        const byOrigin = list.find((t) => {
          if (!viewable(t)) return false;
          try { return new URL(t.url).origin === want.origin; } catch { return false; }
        });
        if (byOrigin) return { tab: byOrigin, matched: true };
      } catch {}
    }
  }
  const fallback =
    list.find((t) => t.tag === selected.value && viewable(t)) ||
    list.find((t) => t.active && viewable(t)) ||
    list.find(viewable);
  return { tab: fallback, matched: !hint };
}
function completeAssist() {
  if (!props.targetTab?.taskId || busy.value) return;
  const reply = props.targetTab.kind === "qr_login"
    ? "我已完成扫码登录，请继续原任务"
    : "我已在浏览器中完成操作，请继续原任务";
  props.onCompleteAssist?.({ taskId: props.targetTab.taskId, reply });
}
async function refresh() {
  if (busy.value) return;
  everLoaded = true;
  const request = ++version;
  busy.value = true;
  error.value = "";
  let target;
  let matched = true;
  try {
    const result = await props.api("/chrome/tabs");
    if (disposed || request !== version) return;
    if (typeof result?.canControl === "boolean") serverCanControl.value = result.canControl;
    status.value = result;
    tabs.value = result.tabs || [];
    const picked = pickTargetTab(tabs.value);
    target = picked.tab;
    matched = picked.matched;
    if (!target) {
      selected.value = "";
      screenshot.value = null;
    }
  } catch (e) {
    if (!disposed && request === version) {
      error.value = e.message;
      status.value = null;
      tabs.value = [];
      selected.value = "";
      screenshot.value = null;
    }
  } finally {
    if (!disposed && request === version) busy.value = false;
  }
  if (!disposed && request === version && target && canStream()) {
    await capture(target);
    if (!matched && !info.value) info.value = "未精确匹配到原标签页，已为你打开可用标签页，可手动切换。";
  }
}
if (typeof watch === "function") {
  watch(() => props.targetTab?.seq, (seq) => {
    if (seq && status.value && !busy.value && canStream()) void refresh();
  });
  watch(() => props.active, (next, prev) => {
    if (next === false) {
      suspendLive("浏览器视图已隐藏，实时连接已释放；返回后自动重连。");
    } else if (prev === false && next !== false) {
      resumeLive();
    }
  });
  watch([stageEl, imgEl], ([stage, img]) => {
    bindCachedImage(img);
    if (stageResizeObserver) {
      stageResizeObserver.disconnect();
      stageResizeObserver = null;
    }
    if (typeof ResizeObserver === "function" && (stage || img)) {
      stageResizeObserver = new ResizeObserver(() => {
        invalidateImageRect();
      });
      if (stage) stageResizeObserver.observe(stage);
      if (img) stageResizeObserver.observe(img);
    }
  });
}
function keyboard(event) {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const controls = [
      ...event.currentTarget.parentElement.querySelectorAll(
        "button[role=tab]:not(:disabled)",
      ),
    ],
    at = controls.indexOf(event.currentTarget);
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? controls.length - 1
        : (at + (event.key === "ArrowRight" ? 1 : -1) + controls.length) %
          controls.length;
  controls[next]?.focus();
  controls[next]?.click();
}
function acceptScreenshot(result) {
  const changed = result.url !== screenshot.value?.url;
  screenshot.value = result.image ? result : null;
  selected.value = result.tabTag || selected.value;
  if (changed) address.value = result.url || "";
  const existing = tabs.value.find((tab) => tab.tag === selected.value);
  if (existing) {
    existing.title = result.title;
    existing.url = result.url;
  }
  for (const tab of result.openedTabs || [])
    if (!tabs.value.some((t) => t.tag === tab.tag)) tabs.value.push(tab);
  if (
    !existing &&
    result.image &&
    !tabs.value.some((t) => t.tag === result.tabTag)
  )
    tabs.value.push({
      tag: result.tabTag,
      title: result.title,
      url: result.url,
      controllable: true,
    });
}
function flushInput() {
  if (afterInput && shownFrame?.inputSeq >= afterInput) afterInput = 0;
  inputBusy.value = !!(inflight || remoteDrag || afterInput || outbox.length);
  if (inflight || remoteDrag || afterInput || !imageReady.value) return;
  const next = outbox.shift();
  if (next) void control(next.action, next.frameId);
}
function inputResult(value) {
  const stream = value.type === "pointer_result",
    drag = remoteDrag;
  if (stream) {
    if (!drag || value.dragSeq !== drag.seq || !drag.sent.includes(value.seq)) return;
    drag.sent = drag.sent.filter((seq) => seq > value.seq);
  } else {
    if (value.seq !== inflight) return;
    inflight = 0;
  }
  if (value.status !== "executed") {
    const soft = /画面已过期|网页或视口已变化/.test(value.reason || "");
    resetInput();
    if (soft) {
      // Transient freshness: keep control, soft notice, force a full next frame so the user can retry.
      error.value = "";
      info.value = value.reason || "请等待实时画面更新";
      if (socket?.readyState === SseSocket.OPEN)
        socket.send(JSON.stringify({ type: "frame_ack", frameId: shownFrame?.frameId || 0, resend: true }));
      return;
    }
    error.value = (value.status === "needs_review" ? "结果不确定，不要重复提交：" : "未执行：") + (value.reason || "请核对网页");
    if (stream || drag) releaseControl();
    return;
  }
  if (stream && value.seq === drag.release) {
    clearTimeout(drag.timer);
    remoteDrag = null;
    afterInput = value.seq;
  } else if (drag && (stream || value.seq === drag.seq)) {
    drag.ready = true;
    schedulePointer();
  }
  flushInput();
}
function schedulePointer() {
  const drag = remoteDrag;
  if (!drag?.ready || !drag.pending || drag.release) return;
  if (drag.pending.phase === "up") {
    clearTimeout(drag.timer);
    drag.timer = null;
    sendPointer();
  } else if (!drag.timer && drag.sent.length < 4) {
    // Keep only the latest sample, with at most four moves awaiting cumulative confirmation.
    drag.timer = setTimeout(() => {
      if (remoteDrag !== drag) return;
      drag.timer = null;
      sendPointer();
    }, 40);
  }
}
function sendPointer() {
  const drag = remoteDrag;
  if (!drag?.ready || !drag.pending || drag.release || !remote.value || socket?.readyState !== SseSocket.OPEN) return;
  if (drag.pending.phase !== "up" && drag.sent.length >= 4) return;
  if (socket.bufferedAmount > 65536) {
    disconnect();
    error.value = "网络拥堵，已停止操作；请核对网页，不要重复提交。";
    return;
  }
  const action = drag.pending, seq = ++sequence;
  drag.pending = null;
  drag.sent.push(seq);
  if (action.phase === "up") drag.release = seq;
  socket.send(JSON.stringify({ type: "pointer", seq, dragSeq: drag.seq, frameId: drag.frameId, action }));
}
function control(action, frameId = shownFrame?.frameId) {
  if (!remote.value || !screenshot.value || socket?.readyState !== SseSocket.OPEN)
    return;
  if (action.action === "pointer" && action.phase !== "down") {
    if (!remoteDrag || remoteDrag.frameId !== frameId || remoteDrag.release) return;
    remoteDrag.pending = action;
    schedulePointer();
    return;
  }
  if (remoteDrag || afterInput) return;
  if (action.action === "pointer" && (inflight || !imageReady.value || outbox.length)) return;
  if (inflight || !imageReady.value) {
    if (outbox.length >= 64) {
      error.value = "操作过快，请等待网页响应";
      return;
    }
    outbox.push({ action, frameId });
    return;
  }
  if (socket.bufferedAmount > 65536) {
    disconnect();
    error.value = "网络拥堵，已停止操作；请核对网页，不要重复提交。";
    return;
  }
  error.value = "";
  inflight = ++sequence;
  if (action.action === "pointer")
    remoteDrag = { seq: inflight, frameId, ready: false, pending: null, sent: [], release: 0, timer: null };
  inputBusy.value = true;
  socket.send(
    JSON.stringify({
      type: "input",
      seq: inflight,
      frameId,
      action,
    }),
  );
}
function imageRect(event, refreshRect = false) {
  const el = resolveImageEl(event);
  if (!el) return { left: 0, top: 0, width: 0, height: 0 };
  if (!refreshRect && cachedBaseRect) {
    const derived = rectFromBase();
    if (derived && derived.width && derived.height) return derived;
  }
  const r = el.getBoundingClientRect();
  const z = zoom.value || 1;
  if (r && r.width && r.height) {
    cachedBaseRect = {
      left: r.left - panX.value,
      top: r.top - panY.value,
      width: r.width / z,
      height: r.height / z,
    };
  }
  return r;
}
function imagePoint(event, clamp = false, rectOverride = null) {
  const image = shownFrame?.image,
    r = rectOverride || imageRect(event);
  if (!image || !r.width || !r.height) return;
  let x = ((event.clientX - r.left) * image.width) / r.width,
    y = ((event.clientY - r.top) * image.height) / r.height;
  if (clamp) {
    x = Math.max(0, Math.min(image.width - 1, x));
    y = Math.max(0, Math.min(image.height - 1, y));
  } else if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
  return {
    x: Math.min(image.width - 1, Math.floor(x)),
    y: Math.min(image.height - 1, Math.floor(y)),
  };
}
function clickImage(event) {
  if (!remote.value || Date.now() - lastTouchAt < 1000) return;
  if (suppressClick) {
    suppressClick = false;
    return;
  }
  const point = imagePoint(event, false, imageRect(event, true));
  if (!point || event.detail > 2) return;
  const action = {
    action: "click_at",
    ...point,
    button: "left",
    click_count: event.detail === 2 ? 2 : 1,
  };
  void control(action);
}
function contextImage(event) {
  event.preventDefault();
  if (!remote.value || event.pointerType === "touch" || event.sourceCapabilities?.firesTouchEvents || Date.now() - lastTouchAt < 1000) return;
  const point = imagePoint(event, false, imageRect(event, true));
  if (point)
    void control({ action: "click_at", ...point, button: "right", click_count: 1 });
}
function pointerDown(event) {
  if (event.pointerType === "touch") return;
  lastTouchAt = 0;
  suppressClick = false;
  if (event.button !== 0) return;
  const rect = imageRect(event, true);
  const point = imagePoint(event, false, rect);
  if (!point) return;
  if (liveState.value === "waiting" || (remote.value && inputBusy.value)) return;
  event.currentTarget.setPointerCapture(event.pointerId);
  gesture = {
    view: !remote.value,
    panX: panX.value,
    panY: panY.value,
    rect,
    id: event.pointerId,
    x: event.clientX,
    y: event.clientY,
    frameId: shownFrame?.frameId,
    start: point,
    last: point,
    dragging: false,
  };
}
function pointerMove(event) {
  if (!gesture || gesture.id !== event.pointerId) return;
  if (gesture.view) {
    if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) < DRAG_PX && !gesture.dragging) return;
    gesture.dragging = true;
    panX.value = gesture.panX + event.clientX - gesture.x;
    panY.value = gesture.panY + event.clientY - gesture.y;
    scheduleViewTransform(false);
    return;
  }
  const point = imagePoint(event, true, gesture.rect);
  if (!point) return;
  if (!gesture.dragging) {
    if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) < DRAG_PX)
      return;
    gesture.dragging = true;
    void control({ action: "pointer", phase: "down", ...gesture.start }, gesture.frameId);
  }
  gesture.last = point;
  void control({ action: "pointer", phase: "move", ...point }, gesture.frameId);
}
function pointerUp(event) {
  if (!gesture || gesture.id !== event.pointerId) return;
  const { dragging, last, view, frameId, rect } = gesture;
  gesture = null;
  if (view) finishViewTransform();
  if (!dragging) return;
  suppressClick = true;
  if (view) return;
  void control({
    action: "pointer",
    phase: "up",
    ...(imagePoint(event, true, rect) || last),
  }, frameId);
}
function pointerCancel(event) {
  if (!gesture || gesture.id !== event.pointerId) return;
  const { dragging, last, view, frameId } = gesture;
  gesture = null;
  if (view) finishViewTransform();
  if (dragging) suppressClick = true;
  if (dragging && !view) void control({ action: "pointer", phase: "up", ...last }, frameId);
}
function touchStart(event) {
  lastTouchAt = Date.now();
  const previous = touchGesture;
  if (previous?.dragging) touchCancel();
  if (operating.value && (!remote.value || inputBusy.value)) {
    touchGesture = null;
    return;
  }
  const points = [...event.touches].slice(0, 2);
  if (!points.length) return;
  const x = points.reduce((sum, p) => sum + p.clientX, 0) / points.length,
    y = points.reduce((sum, p) => sum + p.clientY, 0) / points.length,
    rect = imageRect(event, !previous);
  touchGesture = {
    x, y, zoom: zoom.value, panX: panX.value, panY: panY.value,
    rect,
    distance: points.length === 2 ? Math.hypot(points[0].clientX - points[1].clientX, points[0].clientY - points[1].clientY) : 0,
    view: !operating.value,
    multiple: points.length > 1 || !!previous?.multiple,
    moved: !!previous?.moved,
    blocked: !!previous?.blocked,
    at: previous?.at || Date.now(),
    frameId: shownFrame?.frameId,
    point: imagePoint({ currentTarget: event.currentTarget, clientX: x, clientY: y }, false, rect),
  };
}
function touchMove(event) {
  lastTouchAt = Date.now();
  if (!touchGesture || !event.touches.length) return;
  const points = [...event.touches].slice(0, 2),
    x = points.reduce((sum, p) => sum + p.clientX, 0) / points.length,
    y = points.reduce((sum, p) => sum + p.clientY, 0) / points.length,
    g = touchGesture;
  if (Math.hypot(x - g.x, y - g.y) >= DRAG_PX || points.length > 1) g.moved = true;
  if (!g.view) {
    if (points.length > 1) {
      touchStart(event);
      return;
    }
    if (!remote.value || g.multiple || !g.moved || !g.point || g.blocked) return;
    if (!g.dragging && Date.now() - g.at < 500) {
      g.blocked = true;
      return;
    }
    const point = imagePoint({ currentTarget: event.currentTarget, clientX: x, clientY: y }, true, g.rect);
    if (!point) return;
    if (!g.dragging) {
      g.dragging = true;
      void control({ action: "pointer", phase: "down", ...g.point }, g.frameId);
    }
    g.last = point;
    void control({ action: "pointer", phase: "move", ...point }, g.frameId);
    return;
  }
  if (!g.moved) return;
  const distance = points.length === 2 ? Math.hypot(points[0].clientX - points[1].clientX, points[0].clientY - points[1].clientY) : 0,
    next = Math.max(0.1, Math.min(4, g.zoom * (g.distance && distance ? distance / g.distance : 1))),
    ratio = next / g.zoom;
  panX.value = g.panX + x - g.x + (g.x - g.rect.left) * (1 - ratio);
  panY.value = g.panY + y - g.y + (g.y - g.rect.top) * (1 - ratio);
  zoom.value = next;
  scheduleViewTransform(false);
}
function touchEnd(event) {
  lastTouchAt = Date.now();
  const g = touchGesture;
  if (!g) return;
  if (g.dragging) {
    const ended = event.changedTouches?.[0],
      point = ended && imagePoint({ currentTarget: event.currentTarget, clientX: ended.clientX, clientY: ended.clientY }, true, g.rect);
    g.last = point || g.last;
    touchCancel();
    return;
  }
  if (event.touches.length) {
    touchStart(event);
    return;
  }
  touchGesture = null;
  if (g.view) finishViewTransform();
  if (g.view || !remote.value || g.multiple || g.moved || Date.now() - g.at >= 500 || !g.point) return;
  void control({ action: "click_at", ...g.point, button: "left", click_count: 1 }, g.frameId);
}
function touchCancel() {
  lastTouchAt = Date.now();
  const g = touchGesture;
  touchGesture = null;
  if (g?.view) finishViewTransform();
  if (g?.dragging) {
    suppressClick = true;
    void control({ action: "pointer", phase: "up", ...g.last }, g.frameId);
  }
}
function imageKey(event) {
  if (!remote.value) {
    if (event.ctrlKey || event.metaKey || event.altKey || operating.value) return;
    if (["+", "=", "-", "0", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault();
      if (event.key === "0") resetView();
      else if (["+", "=", "-"].includes(event.key)) zoomView(event, event.key === "-" ? 1 / 1.2 : 1.2);
      else {
        if (event.key === "ArrowLeft") panX.value += 40;
        else if (event.key === "ArrowRight") panX.value -= 40;
        else if (event.key === "ArrowUp") panY.value += 40;
        else panY.value -= 40;
        scheduleViewTransform(false, 180);
      }
    }
    return;
  }
  if (
    event.isComposing ||
    event.keyCode === 229 ||
    event.metaKey ||
    event.altKey
  )
    return;
  if (event.key === " " && screenshot.value?.editable && !event.ctrlKey) {
    event.preventDefault();
    void control({ action: "type", text: " " });
    return;
  }
  const key =
    (event.ctrlKey ? "Ctrl+" : "") +
    (event.shiftKey && event.key === "Tab" ? "Shift+" : "") +
    (event.key === " "
      ? "Space"
      : event.key.length === 1 && event.ctrlKey
        ? event.key.toUpperCase()
        : event.key);
  if (
    [
      "Enter",
      "Tab",
      "Shift+Tab",
      "Escape",
      "Backspace",
      "Delete",
      "ArrowLeft",
      "ArrowRight",
      "ArrowUp",
      "ArrowDown",
      "Home",
      "End",
      "PageUp",
      "PageDown",
      "Space",
      "Ctrl+A",
      "Ctrl+Z",
      "Ctrl+Y",
    ].includes(key)
  ) {
    event.preventDefault();
    void control({ action: "press", key });
  } else if (event.key.length === 1 && !event.ctrlKey) {
    event.preventDefault();
    void control({ action: "type", text: event.key });
  }
}
function scrollRemote(delta, delta_x = 0) {
  if (!screenshot.value) return;
  void control({
    action: "scroll_at",
    x: Math.floor(screenshot.value.image.width / 2),
    y: Math.floor(screenshot.value.image.height / 2),
    delta,
    delta_x,
  });
}
function wheelImage(event) {
  event.preventDefault();
  const amount = event.deltaY * (event.deltaMode === 1 ? 24 : event.deltaMode === 2 ? 600 : 1),
    delta = Math.round(Math.max(-1200, Math.min(1200, amount))),
    delta_x = Math.round(Math.max(-1200, Math.min(1200, event.deltaX)));
  if (!remote.value) {
    if (!operating.value) zoomView(event, Math.exp(-Math.max(-1200, Math.min(1200, amount)) / 600));
    return;
  }
  const point = imagePoint(event);
  if (!point || (!delta && !delta_x) || busy.value || inputBusy.value) return;
  void control({ action: "scroll_at", ...point, delta, delta_x });
}
function sendText() {
  const value = text.value;
  if (!remote.value || !screenshot.value?.editable || !value || inputBusy.value || inflight || !imageReady.value) return;
  text.value = "";
  void control({ action: "type", text: value });
}
let imageFailStreak = 0;
function failedImage(event) {
  // Stale blob URLs and single corrupt JPEGs are common during tab switches;
  // only tear down after repeated failures on the currently shown frame.
  const src = event?.target?.currentSrc || event?.target?.src;
  if (src && screenshot.value?.image?.url && src !== screenshot.value.image.url) return;
  imageFailStreak++;
  imageReady.value = false;
  if (imageFailStreak < 3 && socket?.readyState === SseSocket.OPEN) {
    error.value = "";
    info.value = "画面帧解码失败，正在等待下一帧…";
    return;
  }
  screenshot.value = null;
  disconnect();
  error.value = "实时画面加载失败，请刷新截图重新连接。";
}
function teardown() {
  disposed = true;
  disconnect();
  if (stageResizeObserver) {
    stageResizeObserver.disconnect();
    stageResizeObserver = null;
  }
  bindCachedImage(null);
  revokeFrameURL(imageURL);
  imageURL = "";
  revokeFrameURL(previousImageURL);
  previousImageURL = "";
  document.removeEventListener("visibilitychange", hidden);
  window.removeEventListener("resize", invalidateImageRect);
  window.removeEventListener("scroll", invalidateImageRect, true);
}
onMounted(() => {
  document.addEventListener("visibilitychange", hidden);
  window.addEventListener("resize", invalidateImageRect, { passive: true });
  window.addEventListener("scroll", invalidateImageRect, { passive: true, capture: true });
  if (canStream()) void refresh();
});
if (typeof onActivated === "function") {
  onActivated(() => {
    deactivated = false;
    resumeLive();
  });
}
if (typeof onDeactivated === "function") {
  onDeactivated(() => {
    deactivated = true;
    suspendLive("已切换离开浏览器视图，实时连接已释放；返回后自动重连。");
  });
}
onBeforeUnmount(teardown);
if (typeof onUnmounted === "function") {
  onUnmounted(teardown);
}
</script>

<template>
  <section class="browser-view" :class="{ standalone: !employeeId, compact: compact || !!taskId }" :aria-busy="busy">
    <header class="browser-toolbar">
      <h2 v-if="!employeeId" class="browser-heading">浏览器</h2>
      <div v-if="tabs.length" class="browser-tabstrip" role="tablist" aria-label="浏览器标签页">
        <button
          v-for="tab in tabs"
          :key="tab.tag"
          type="button"
          role="tab"
          :aria-selected="selected === tab.tag"
          aria-controls="browser-screenshot-panel"
          :tabindex="selected === tab.tag ? 0 : -1"
          :class="['browser-tab', { selected: selected === tab.tag }]"
          :title="viewable(tab) ? (tab.title || '未命名标签页') + '\n' + tab.url : '此浏览器页面不可截图：' + tab.url"
          :disabled="busy || !viewable(tab)"
          @click="capture(tab)"
          @keydown="keyboard"
        >
          <Icon name="globe" :size="14" /><span class="browser-tab-title">{{ tab.title || siteName(tab.url) }}</span><small v-if="tab.incognito">无痕</small><small v-if="!viewable(tab)">不可查看</small>
        </button>
      </div>
      <span v-else class="browser-tabstrip-empty">{{ status?.localBrowser ? '本机浏览器' : status?.connected ? (taskId ? '本任务暂无标签页' : '没有标签页') : '' }}</span>
      <div class="browser-status">
        <span :class="['conn', status?.connected ? 'ok' : '']" :title="status?.localBrowser ? '本机浏览器' : status?.connected ? (status.browser || '浏览器') + ' 已连接' : '未连接'"><span :class="['dot', status?.connected ? 'ok' : '']" aria-hidden="true"></span><span class="conn-label">{{ status?.localBrowser ? '本机浏览器' : status?.connected ? (status.browser || "浏览器") + " 已连接" : "未连接" }}</span></span>
        <button v-if="taskId && !status?.localBrowser && effectiveCanOperate" type="button" class="sm" :disabled="busy" title="为本任务新建标签页" @click="openNewTab()"><Icon name="plus" :size="14" /><span class="btn-label">新建标签页</span></button>
        <button type="button" class="sm" :disabled="busy" title="刷新标签页" @click="refresh"><Icon name="refresh" :size="14" /><span class="btn-label">刷新标签页</span></button>
        <button v-if="employeeId && !taskId" type="button" class="sm ghost" :disabled="busy" title="停止实例" @click="stopBrowser"><Icon name="stop" :size="13" /><span class="btn-label">停止实例</span></button>
      </div>
    </header>
    <div v-if="targetTab?.taskId" class="assist-browser-banner" role="region" aria-label="任务协助引导">
      <div class="assist-banner-text">
        <Icon name="hand" :size="15" />
        <span><strong>正在协助任务：</strong>{{ targetTab.taskTitle || '当前任务' }}</span>
        <small>{{ effectiveCanOperate ? '点下方「开始操作」即可点击或扫码，完成后点右侧按钮继续任务。' : '当前为只读观看模式（任务发起人、热心市民归属用户、群主或管理员可操作网页）。' }}</small>
      </div>
      <div class="assist-banner-actions">
        <button v-if="props.onCompleteAssist" type="button" class="primary sm" :disabled="busy" @click="completeAssist"><Icon name="check" :size="14" />操作完成，继续任务</button>
        <button type="button" class="sm" :disabled="busy" @click="props.onReturnTask?.(targetTab.taskId)">{{ taskId ? '返回详情' : '返回任务' }}</button>
        <button type="button" class="icon sm" aria-label="收起提示" @click="props.onDismissTarget?.()"><Icon name="close" :size="14" /></button>
      </div>
    </div>
    <p v-if="error" class="banner error" role="alert"><span>{{ error }}</span></p>
    <p v-if="info" class="banner notice remote-notice" role="status"><span>{{ info }}</span></p>
    <div id="browser-screenshot-panel" class="browser-panel" role="tabpanel" aria-label="所选标签页截图">
      <div v-if="selected" class="browser-address">
        <div class="address-text">
          <strong class="truncate">{{ screenshot?.title || tabs.find((t) => t.tag === selected)?.title || siteName(pageURL) }}</strong>
          <details :key="selected" class="browser-url">
            <summary :title="pageURL"><Icon name="lock" :size="11" />{{ siteName(pageURL) }}<span class="url-more">· 查看地址</span></summary>
            <p>{{ pageURL }}</p>
          </details>
        </div>
        <div class="address-actions">
          <span :class="['badge', liveState === 'offline' ? '' : liveState === 'control' ? 'info' : 'ok']">{{ stateLabel }}</span>
          <button v-if="screenshot" type="button" class="sm ghost zoom-reset" :disabled="operating" title="恢复原始缩放和位置（快捷键 0）" @click="resetView"><Icon name="maximize" :size="14" /><span>{{ Math.round(zoom * 100) }}%</span></button>
          <a v-if="!!screenshot" :href="screenshot.image.url" target="_blank" rel="noopener noreferrer" class="button-link icon-link" title="查看大图" aria-label="查看大图"><Icon name="external" :size="15" /></a>
          <button type="button" class="icon sm" :disabled="busy" title="刷新截图" aria-label="刷新截图" @click="capture(tabs.find((t) => t.tag === selected))"><Icon name="refresh" :size="15" /></button>
          <button v-if="effectiveCanOperate" type="button" class="sm remote-toggle" :class="operating ? 'primary' : ''" :disabled="busy || (!operating && (liveState !== 'view' || !imageReady))" @click="operating ? releaseControl() : requestControl()"><Icon :name="operating ? 'close' : 'hand'" :size="14" />{{ operating ? '退出操作' : '开始操作' }}</button>
        </div>
      </div>
      <div class="browser-stage">
        <div v-if="busy" class="browser-placeholder" role="status"><span class="spinner"></span>正在读取浏览器…</div>
        <figure v-else-if="!!screenshot" class="browser-capture">
          <div
            ref="stageEl"
            class="browser-image"
            role="region"
            :class="{ 'remote-active': remote }"
            :tabindex="liveState === 'offline' ? -1 : 0"
            aria-label="浏览器画面：查看时双指缩放、单指拖动，操作时短按点击、长按后拖动网页"
            @keydown="imageKey"
            @click="clickImage"
            @pointerdown="pointerDown"
            @pointermove="pointerMove"
            @pointerup="pointerUp"
            @pointercancel="pointerCancel"
            @lostpointercapture="pointerCancel"
            @touchstart.prevent="touchStart"
            @touchmove.prevent="touchMove"
            @touchend.prevent="touchEnd"
            @touchcancel.prevent="touchCancel"
            @wheel.prevent="wheelImage"
            @contextmenu.prevent.stop="contextImage"
            @dragstart.prevent
          >
            <img
              ref="imgEl"
              :src="screenshot.image.url"
              :width="screenshot.image.width"
              :height="screenshot.image.height"
              :alt="'标签页当前截图：' + screenshot.title"
              draggable="false"
              @load="loadedImage"
              @error="failedImage"
            />
          </div>
          <figcaption>
            <span :class="['dot', remote ? 'info pulse' : 'ok']" aria-hidden="true"></span>实时画面 · {{ new Date(screenshot.capturedAt).toLocaleTimeString() }}{{ remote ? ' · 操作模式' : ' · 查看模式' }}<span class="caption-tip" :style="{ visibility: operating ? 'hidden' : 'visible' }"> · 双指缩放、单指拖动；鼠标滚轮缩放</span>
          </figcaption>
        </figure>
        <div v-else-if="status?.localBrowser && !error" class="browser-placeholder">
          <Icon name="laptop" :size="32" />
          <strong>此任务使用本机浏览器</strong>
          <p>页面位于本机浏览器（{{ status.clientName || '已绑定设备' }}），请切换至本机 Chrome 对应标签页查看和操作。</p>
          <div v-if="defaultOpenUrl" class="browser-placeholder-actions">
            <a :href="defaultOpenUrl" target="_blank" rel="noopener noreferrer" class="button-link sm"><Icon name="external" :size="14" />在新标签打开关联网址</a>
          </div>
        </div>
        <div v-else-if="!status?.connected && !error" class="browser-placeholder">
          <Icon name="globe" :size="32" />
          <strong>{{ taskId ? '本任务尚未打开浏览器页面' : employeeId ? '热心市民的浏览器尚未启动' : '浏览器扩展尚未连接' }}</strong>
          <p v-if="taskId">浏览器尚未启动，或当前任务暂未访问网页。可直接为本任务新建标签页，或在任务访问网页后刷新。</p>
          <p v-else-if="employeeId">点击「刷新标签页」即可启动这位热心市民的浏览器。登录数据会保留，无需手动安装扩展。</p>
          <p v-else>Windows：在本机 Chrome 加载项目 local/extension/vega-chrome。Docker：等待容器 Chromium 和扩展自动连接，然后刷新标签页。</p>
          <div v-if="taskId" class="browser-placeholder-actions">
            <button v-if="defaultOpenUrl && effectiveCanOperate" type="button" class="primary sm" :disabled="busy" @click="openNewTab(defaultOpenUrl)"><Icon name="globe" :size="14" />打开关联网页</button>
            <button v-if="effectiveCanOperate" type="button" :class="defaultOpenUrl ? 'sm' : 'primary sm'" :disabled="busy" @click="openNewTab()"><Icon name="plus" :size="14" />新建标签页</button>
            <button type="button" class="sm" :disabled="busy" @click="refresh"><Icon name="refresh" :size="14" />刷新标签页</button>
          </div>
          <button v-else type="button" class="primary sm" :disabled="busy" @click="refresh"><Icon name="refresh" :size="14" />刷新标签页</button>
        </div>
        <div v-else-if="!selected && !error" class="browser-placeholder">
          <Icon name="layers" :size="32" />
          <strong>{{ taskId ? (tabs.length ? '当前任务没有可截图的标签页' : '当前任务暂无关联标签页') : (tabs.length ? '当前没有可截图的标签页' : '当前没有标签页') }}</strong>
          <p v-if="taskId">本任务打开或操作的网页会自动显示在这里；如果任务已结束，其独占标签页可能已自动关闭。</p>
          <p v-else>请在服务端浏览器打开 HTTP(S) 网页，再刷新标签页列表。</p>
          <div v-if="taskId" class="browser-placeholder-actions">
            <button v-if="defaultOpenUrl && effectiveCanOperate" type="button" class="primary sm" :disabled="busy" @click="openNewTab(defaultOpenUrl)"><Icon name="globe" :size="14" />打开关联网页</button>
            <button v-if="effectiveCanOperate" type="button" :class="defaultOpenUrl ? 'sm' : 'primary sm'" :disabled="busy" @click="openNewTab()"><Icon name="plus" :size="14" />新建标签页</button>
            <button type="button" class="sm" :disabled="busy" @click="refresh"><Icon name="refresh" :size="14" />刷新标签页</button>
            <button v-if="onOpenAllTabs && status?.totalTabs" type="button" class="sm ghost" :disabled="busy" @click="onOpenAllTabs()"><Icon name="external" :size="14" />查看全部标签页（{{ status.totalTabs }}）</button>
          </div>
        </div>
        <div v-else-if="error" class="browser-placeholder">未显示旧截图，请刷新标签页或重新选择。</div>
      </div>
      <div v-if="selected && !operating && effectiveCanOperate" class="remote-idle hint"><Icon name="hand" :size="14" />点「开始操作」后，可以直接点击、拖动、滚动网页（若 AI 正在操作将自动暂停），并使用辅助输入与按键。</div>
      <div v-else-if="selected && !operating" class="remote-idle hint"><Icon name="lock" :size="14" />当前为只读观看模式；任务发起人、热心市民归属用户、群主或管理员可操作此任务浏览器。</div>
      <div v-if="selected && operating" class="remote-controls">
        <div class="remote-row">
          <div class="remote-toolbar">
            <button type="button" class="sm" :disabled="inputDisabled" title="网页上滚" @click="scrollRemote(-600)"><Icon name="down" :size="14" class="flip" /><span>网页上滚</span></button>
            <button type="button" class="sm" :disabled="inputDisabled" title="网页下滚" @click="scrollRemote(600)"><Icon name="down" :size="14" /><span>网页下滚</span></button>
          </div>
          <form class="remote-text" @submit.prevent="sendText">
            <textarea v-model="text" rows="1" maxlength="16000" aria-label="远程输入文字" autocomplete="off" autocapitalize="none" spellcheck="false" :disabled="!remote" :placeholder="screenshot?.editable ? '辅助输入：输入后点“发送文字”' : '先点击画面中的网页输入框，再在此输入'"></textarea>
            <button class="sm" :disabled="inputDisabled || !screenshot?.editable || !text">发送文字</button>
            <button type="button" class="sm" :disabled="inputDisabled" aria-label="远程按键 回车" @click="control({ action: 'press', key: 'Enter' })">回车</button>
          </form>
        </div>
        <details class="remote-input">
          <summary><Icon name="keyboard" :size="14" />更多按键与网址</summary>
          <div class="remote-more">
            <div class="remote-keys">
              <button v-for="[key, label] in keys" :key="key" type="button" class="sm" :disabled="inputDisabled" :aria-label="'远程按键 ' + label" @click="control({ action: 'press', key })">{{ label }}</button>
            </div>
            <div class="remote-keys">
              <button type="button" class="sm" :disabled="inputDisabled" @click="control({ action: 'back' })">网页后退</button><button type="button" class="sm" :disabled="inputDisabled" @click="control({ action: 'forward' })">网页前进</button><button type="button" class="sm" :disabled="inputDisabled" @click="control({ action: 'reload' })">重载网页</button>
            </div>
            <form class="remote-url" @submit.prevent="control({ action: 'goto', url: address })">
              <input v-model="address" type="url" required aria-label="远程网页地址" :disabled="!remote" placeholder="https://example.com" autocapitalize="none" spellcheck="false" /><button class="sm" :disabled="inputDisabled">前往</button>
            </form>
          </div>
        </details>
        <p class="hint remote-text-hint" role="status">先点选网页输入框，再用辅助输入；发送文字仅输入、不提交，提交请点“回车”。</p>
        <p class="hint remote-mode-hint">点击、滚轮和鼠标拖动会直接同步到网页；触屏短按点击，按住约半秒再移动可像鼠标按住拖动。松手后等待“同步中…”结束再开始下一次；翻页请用上滚/下滚。</p>
      </div>
    </div>
  </section>
</template>

<style scoped>
.browser-view { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; background: var(--page-bg, var(--bg)); }
.browser-toolbar { display: flex; align-items: center; gap: 8px; flex: none; min-height: 44px; padding: 6px 12px; border-bottom: 1px solid var(--border); background: var(--titlebar-bg, var(--surface)); }
.browser-heading { flex: none; margin-right: 8px; font-size: 15px; }
.browser-tabstrip { display: flex; flex: 1; gap: 4px; min-width: 0; overflow-x: auto; scrollbar-width: none; }
.browser-tabstrip::-webkit-scrollbar { display: none; }
.browser-tabstrip-empty { flex: 1; color: var(--muted); font-size: 12px; }
.browser-tab { flex: none; gap: 6px; max-width: 220px; min-height: 30px; padding: 0 10px; border-color: transparent; border-radius: var(--r-md); background: transparent; color: var(--text-2); font-weight: 400; font-size: 12px; }
.browser-tab:hover:not(:disabled) { background: var(--surface-2); }
.browser-tab.selected { border-color: var(--border); background: var(--surface-2); color: var(--text); font-weight: 500; }
.browser-tab .icon-svg { flex: none; color: var(--muted); }
.browser-tab.selected .icon-svg { color: var(--accent); }
.browser-tab-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.browser-tab small { flex: none; padding: 0 4px; border-radius: 4px; background: var(--surface-3); color: var(--muted); font-size: 10px; }
.browser-status { display: flex; align-items: center; gap: 6px; flex: none; margin-left: auto; }
.conn { display: inline-flex; align-items: center; gap: 6px; padding: 0 6px; color: var(--muted); font-size: 12px; white-space: nowrap; }
.conn.ok { color: var(--ok); }
.browser-view > .banner { flex: none; }
.assist-browser-banner { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; flex: none; padding: 8px 12px; border-bottom: 1px solid var(--warn-border); background: var(--warn-soft); }
.assist-banner-text { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; color: var(--text); font-size: 12.5px; }
.assist-banner-text .icon-svg { color: var(--warn); }
.assist-banner-text strong { color: var(--warn); }
.assist-banner-text small { color: var(--text-2); font-size: 11.5px; }
.assist-banner-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-left: auto; }
.browser-panel { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.browser-address { display: flex; align-items: center; gap: 12px; flex: none; min-height: 48px; padding: 6px 12px; border-bottom: 1px solid var(--border); background: var(--titlebar-bg, var(--surface)); }
.address-text { display: grid; flex: 1; min-width: 0; }
.address-text strong { font-size: 13px; font-weight: 600; }
.browser-url summary { display: inline-flex; align-items: center; gap: 4px; max-width: 100%; color: var(--muted); font-size: 11px; cursor: pointer; list-style: none; }
.browser-url summary::-webkit-details-marker { display: none; }
.browser-url summary:hover { color: var(--accent-text); }
.browser-url p { margin: 4px 0 2px; padding: 6px 8px; border-radius: var(--r-sm); background: var(--surface-2); color: var(--text-2); font-family: var(--mono); font-size: 11px; overflow-wrap: anywhere; user-select: all; }
.address-actions { display: flex; align-items: center; gap: 4px; flex: none; }
.icon-link { display: inline-grid; place-items: center; width: 30px; height: 30px; border-radius: var(--r-md); color: var(--text-2); }
.icon-link:hover { background: var(--surface-3); }
.browser-stage { position: relative; display: flex; flex: 1; min-height: 0; }
.browser-capture { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; margin: 0; }
.browser-image { position: relative; flex: 1; min-height: 0; overflow: hidden; background: var(--browser-canvas-bg, #e9ebf0); touch-action: none; -webkit-touch-callout: none; -webkit-user-select: none; user-select: none; cursor: grab; }
.browser-image:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.browser-image img { position: absolute; inset: 12px; display: block; max-width: calc(100% - 24px); max-height: calc(100% - 24px); width: auto; height: auto; margin: auto; border-radius: 6px; background: var(--browser-frame-bg, #fff); box-shadow: var(--browser-frame-shadow, 0 1px 2px rgb(16 24 40 / 8%), 0 8px 24px rgb(16 24 40 / 10%)); -webkit-touch-callout: none; -webkit-user-select: none; user-select: none; transform-origin: 0 0; pointer-events: none; -webkit-user-drag: none; }
.browser-image:active { cursor: grabbing; }
.browser-image.remote-active { cursor: crosshair; box-shadow: inset 0 0 0 2px var(--accent); }
.browser-capture figcaption { display: flex; align-items: center; gap: 6px; flex: none; padding: 5px 12px; border-top: 1px solid var(--border); background: var(--titlebar-bg, var(--surface)); color: var(--muted); font-size: 11px; white-space: nowrap; overflow: hidden; }
.browser-placeholder { display: grid; align-content: center; justify-items: center; gap: 8px; flex: 1; padding: 32px 20px; color: var(--muted); text-align: center; font-size: 13px; }
.browser-placeholder strong { color: var(--text); font-size: 15px; }
.browser-placeholder p { max-width: 420px; line-height: 1.6; }
.browser-placeholder .icon-svg { color: var(--faint); }
.browser-placeholder-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 8px; margin-top: 4px; }
.browser-view.compact .browser-toolbar { flex-wrap: wrap; gap: 6px; padding: 6px 10px; }
.browser-view.compact .browser-address { flex-wrap: wrap; gap: 6px; padding: 6px 10px; }
.browser-view.compact .address-text { min-width: 160px; }
.browser-view.compact .remote-row { flex-wrap: wrap; }
.browser-view.compact .remote-text { flex: 1 1 220px; }
.browser-view.compact .conn-label { display: none; }
.remote-idle { display: flex; align-items: center; gap: 6px; flex: none; padding: 8px 12px; border-top: 1px solid var(--border); background: var(--titlebar-bg, var(--surface)); }
.remote-controls { display: grid; gap: 6px; flex: none; padding: 8px 12px max(8px, env(safe-area-inset-bottom, 0px)); border-top: 1px solid var(--border); background: var(--titlebar-bg, var(--surface)); }
.remote-row { display: flex; align-items: center; gap: 8px; }
.remote-toolbar { display: flex; gap: 4px; flex: none; }
.flip { transform: rotate(180deg); }
.remote-text { display: flex; align-items: center; gap: 4px; flex: 1; min-width: 0; }
.remote-text textarea { flex: 1; min-width: 0; min-height: 30px; height: 30px; padding: 5px 8px; resize: none; font-size: 13px; }
.remote-input summary { display: inline-flex; align-items: center; gap: 6px; color: var(--text-2); font-size: 12px; cursor: pointer; list-style: none; }
.remote-input summary::-webkit-details-marker { display: none; }
.remote-more { display: grid; gap: 6px; margin-top: 6px; }
.remote-keys { display: flex; flex-wrap: wrap; gap: 4px; }
.remote-url { display: flex; gap: 4px; }
.remote-url input { flex: 1; min-width: 0; height: 30px; }
.remote-text-hint, .remote-mode-hint { font-size: 11px; }
@media (max-width: 767px) {
  .browser-toolbar { padding: 4px 8px; gap: 4px; }
  .browser-heading { display: none; }
  .browser-tab { max-width: 160px; }
  .conn-label, .btn-label { display: none; }
  .browser-status { margin-left: auto; }
  .browser-status button { width: 36px; padding: 0; }
  .browser-address { gap: 6px; padding: 6px 8px; }
  .address-actions .badge, .url-more, .address-actions .ghost span { display: none; }
  .browser-image img { inset: 6px 6px auto; max-width: calc(100% - 12px); max-height: calc(100% - 12px); }
  .caption-tip, .remote-mode-hint { display: none; }
  .remote-controls { padding: 6px 8px max(6px, env(safe-area-inset-bottom, 0px)); }
  .remote-row { flex-wrap: wrap; }
  .remote-toolbar span { display: none; }
  .remote-text { flex: 1 1 100%; order: -1; }
  .remote-text textarea { height: 36px; font-size: 16px; }
}
@media (max-height: 560px) and (max-width: 1024px) {
  .remote-text-hint, .remote-mode-hint, .browser-capture figcaption { display: none; }
}

/* The desktop tool may occupy a narrow, adjustable right pane. */
@container employee-auxiliary (max-width: 767px) {
  .browser-toolbar { padding: 4px 8px; gap: 4px; }
  .browser-heading { display: none; }
  .browser-tab { max-width: 160px; }
  .conn-label, .btn-label { display: none; }
  .browser-status { margin-left: auto; }
  .browser-status button { width: 36px; padding: 0; }
  .browser-address { gap: 6px; padding: 6px 8px; }
  .address-actions .badge, .url-more, .address-actions .ghost span { display: none; }
  .browser-image img { inset: 6px 6px auto; max-width: calc(100% - 12px); max-height: calc(100% - 12px); }
  .caption-tip, .remote-mode-hint { display: none; }
  .remote-controls { padding: 6px 8px max(6px, env(safe-area-inset-bottom, 0px)); }
  .remote-row { flex-wrap: wrap; }
  .remote-toolbar span { display: none; }
  .remote-text { flex: 1 1 100%; order: -1; }
  .remote-text textarea { height: 36px; font-size: 16px; }
}
</style>
