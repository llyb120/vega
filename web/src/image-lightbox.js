const blobUrls = [];
const MAX_BLOB_URLS = 16;

function dataUrlToBlobUrl(dataUrl) {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/i.exec(String(dataUrl || ""));
  if (!match) return "";
  try {
    const raw = atob(match[2]);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([bytes], { type: match[1] }));
    blobUrls.push(url);
    if (blobUrls.length > MAX_BLOB_URLS) {
      try { URL.revokeObjectURL(blobUrls.shift()); } catch {}
    }
    return url;
  } catch {
    return "";
  }
}

export function openImageInNewTab(src, open = (...args) => window.open(...args)) {
  if (!src) return;
  const targetUrl = /^data:/i.test(src) ? (dataUrlToBlobUrl(src) || src) : src;
  const win = open(targetUrl, "_blank", "noopener,noreferrer");
  if (win) {
    try { win.opener = null; } catch {}
  }
}

let active = null;

function createLightboxDom() {
  const root = document.createElement("div");
  root.className = "vega-lightbox";
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", "查看大图");
  root.tabIndex = -1;

  const bar = document.createElement("div");
  bar.className = "vega-lightbox-bar";

  const meta = document.createElement("div");
  meta.className = "vega-lightbox-meta";
  const count = document.createElement("span");
  count.className = "vega-lightbox-count";
  const caption = document.createElement("span");
  caption.className = "vega-lightbox-caption";
  meta.append(count, caption);

  const actions = document.createElement("div");
  actions.className = "vega-lightbox-actions";

  const zoomBtn = document.createElement("button");
  zoomBtn.type = "button";
  zoomBtn.className = "vega-lightbox-btn";
  zoomBtn.textContent = "原始尺寸";

  const openBtn = document.createElement("button");
  openBtn.type = "button";
  openBtn.className = "vega-lightbox-btn";
  openBtn.textContent = "新窗口打开";

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "vega-lightbox-btn vega-lightbox-close";
  closeBtn.setAttribute("aria-label", "关闭大图预览");
  closeBtn.title = "关闭 (Esc)";
  closeBtn.textContent = "×";

  actions.append(zoomBtn, openBtn, closeBtn);
  bar.append(meta, actions);

  const stage = document.createElement("div");
  stage.className = "vega-lightbox-stage";

  const img = document.createElement("img");
  img.className = "vega-lightbox-img";
  img.alt = "";
  img.referrerPolicy = "no-referrer";
  stage.append(img);

  const prevBtn = document.createElement("button");
  prevBtn.type = "button";
  prevBtn.className = "vega-lightbox-nav prev";
  prevBtn.setAttribute("aria-label", "上一张图片");
  prevBtn.title = "上一张 (←)";
  prevBtn.textContent = "‹";

  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "vega-lightbox-nav next";
  nextBtn.setAttribute("aria-label", "下一张图片");
  nextBtn.title = "下一张 (→)";
  nextBtn.textContent = "›";

  root.append(bar, stage, prevBtn, nextBtn);
  return { root, count, caption, zoomBtn, openBtn, closeBtn, stage, img, prevBtn, nextBtn };
}

export function closeImageLightbox() {
  if (!active) return;
  const state = active;
  active = null;
  window.removeEventListener("keydown", state.onKeyDown, true);
  state.dom.root.remove();
  document.body.style.overflow = state.prevOverflow;
  if (state.trigger && typeof state.trigger.focus === "function" && state.trigger.isConnected) {
    try { state.trigger.focus(); } catch {}
  }
}

export function openImageLightbox({ src, alt = "", items, index = 0, trigger, annotateImage } = {}) {
  const list = Array.isArray(items) && items.length
    ? items.filter((item) => item && item.src)
    : src ? [{ src, alt }] : [];
  if (!list.length) return false;

  if (active) closeImageLightbox();

  const dom = createLightboxDom();
  const prevOverflow = document.body.style.overflow;
  let current = Math.max(0, Math.min(index, list.length - 1));
  let zoomed = false;

  const setZoom = (next) => {
    zoomed = Boolean(next);
    dom.stage.classList.toggle("zoomed", zoomed);
    dom.img.classList.toggle("zoomed", zoomed);
    dom.zoomBtn.textContent = zoomed ? "适应屏幕" : "原始尺寸";
    dom.zoomBtn.setAttribute("aria-pressed", String(zoomed));
  };

  const render = () => {
    const item = list[current];
    dom.img.src = item.src;
    dom.img.alt = item.alt || "查看大图";
    dom.caption.textContent = item.alt || "";
    dom.caption.hidden = !item.alt;
    const multi = list.length > 1;
    dom.count.textContent = multi ? `${current + 1} / ${list.length}` : "";
    dom.count.hidden = !multi;
    dom.prevBtn.hidden = !multi;
    dom.nextBtn.hidden = !multi;
    setZoom(false);
    dom.stage.scrollTop = 0;
    dom.stage.scrollLeft = 0;
  };

  const step = (delta) => {
    if (list.length <= 1) return;
    current = (current + delta + list.length) % list.length;
    render();
  };

  const onKeyDown = (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeImageLightbox();
    } else if (event.key === "ArrowLeft" && list.length > 1) {
      event.preventDefault();
      step(-1);
    } else if (event.key === "ArrowRight" && list.length > 1) {
      event.preventDefault();
      step(1);
    }
  };

  if (annotateImage) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "vega-lightbox-btn vega-lightbox-annotate";
    button.textContent = "框选批注";
    button.addEventListener("click", () => {
      const item = list[current];
      closeImageLightbox();
      annotateImage({ url: item.source || item.src, label: item.alt });
    });
    dom.zoomBtn.before(button);
  }
  dom.closeBtn.addEventListener("click", closeImageLightbox);
  dom.zoomBtn.addEventListener("click", () => setZoom(!zoomed));
  dom.openBtn.addEventListener("click", () => openImageInNewTab(list[current]?.src));
  dom.prevBtn.addEventListener("click", () => step(-1));
  dom.nextBtn.addEventListener("click", () => step(1));
  dom.img.addEventListener("click", () => setZoom(!zoomed));
  dom.stage.addEventListener("click", (event) => {
    if (event.target === dom.stage) closeImageLightbox();
  });
  dom.root.addEventListener("click", (event) => {
    if (event.target === dom.root) closeImageLightbox();
  });

  active = { dom, prevOverflow, onKeyDown, trigger: trigger || document.activeElement };
  render();
  document.body.style.overflow = "hidden";
  document.body.appendChild(dom.root);
  window.addEventListener("keydown", onKeyDown, true);
  try { dom.closeBtn.focus(); } catch {}
  return true;
}

export function openImageFromEvent(event, container, annotateImage) {
  const img = event?.target?.closest?.("img");
  if (!img || img.closest("a")) return false;
  const src = img.currentSrc || img.getAttribute("src");
  if (!src) return false;
  const scope = container || img.closest(".markdown-body, .chat-bubble") || img.parentElement;
  const nodes = scope
    ? [...scope.querySelectorAll("img")].filter((node) => !node.closest("a") && (node.currentSrc || node.getAttribute("src")))
    : [img];
  const items = nodes.map((node) => ({
    src: node.currentSrc || node.getAttribute("src"),
    source: node.getAttribute("src"),
    alt: node.getAttribute("alt") || "",
  }));
  const index = Math.max(0, nodes.indexOf(img));
  return openImageLightbox({ src, alt: img.getAttribute("alt") || "", items, index, trigger: img, annotateImage });
}
