// CDP-native UI polish engine for `ui_polish_agent`:
// - P0 `ui_capture_element`: lossless 2x PNG capture via CDP DOM.getBoxModel + Page.captureScreenshot clip
// - P1 `ui_style_patch`: SCSS/CSS local compile + live CDP stylesheet / style-tag hot injection + safe auto-rollback
// - P1 `ui_inspect_styles`: CDP DOM/CSS cascade attribution (INLINE_STYLE_BLOCKED) + bounded container health audit
// - P2 `ui_spec_check`: Figma -> Design Spec JSON assertion & pre-flight hard-wall detector
import { createHash } from "node:crypto";
import { dirname, extname } from "node:path";
import sharp from "sharp";
import type { Chrome, TabHooks } from "./chrome";
import type { Session } from "./store";
import {
  evaluateDesignSpec,
  parseCssColor,
  parseFigmaToDesignSpec,
  toKebabCase,
  type DesignSpec,
  type ObservedElementSpecData,
  type SpecEvaluationResult,
} from "./ui-spec";
import { assert, clip, id, type Obj } from "./util";

export const DEFAULT_INSPECT_PROPERTIES = [
  "display",
  "position",
  "box-sizing",
  "width",
  "height",
  "min-width",
  "max-width",
  "min-height",
  "max-height",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-left-width",
  "border-top-color",
  "border-radius",
  "background-color",
  "background-image",
  "color",
  "font-family",
  "font-size",
  "font-weight",
  "line-height",
  "letter-spacing",
  "text-align",
  "box-shadow",
  "opacity",
  "overflow",
  "overflow-x",
  "overflow-y",
  "z-index",
  "transform",
  "filter",
  "gap",
  "flex-direction",
  "align-items",
  "justify-content",
  "visibility",
] as const;

export type UiTabRef = {
  tabTag: string;
  url: string;
  title: string;
};

/** Resolve and claim the target Chrome tab for `ui_*` tools. */
export async function withUiTab<T>(chrome: Chrome, tag: string, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  for (;;) {
    signal.throwIfAborted();
    if (chrome.isHumanControlling?.(tag)) {
      await chrome.waitForHumanRelease?.(tag, signal);
      continue;
    }
    const localControl = new AbortController();
    const combined = AbortSignal.any([localControl.signal, signal]);
    const untrack = chrome.trackAiTabCall?.(tag, "ui-polish", localControl) || (() => {});
    const gate = chrome.tabGate?.(tag);
    try {
      return await (gate ? gate.run(async () => {
        combined.throwIfAborted();
        return await run();
      }, combined) : run());
    } catch (error: any) {
      if (
        !signal.aborted &&
        (error?.humanControlPause || (localControl.signal.reason as any)?.humanControlPause)
      ) {
        await chrome.waitForHumanRelease?.(tag, signal);
        continue;
      }
      throw error;
    } finally {
      untrack();
    }
  }
}

export async function resolveUiTab(
  chrome: Chrome,
  owner: string,
  tabArg: unknown,
  signal: AbortSignal,
  hooks?: TabHooks,
): Promise<UiTabRef> {
  let tag = typeof tabArg === "string" && tabArg.trim() ? tabArg.trim() : chrome.activeTabs.get(owner) || "";
  let url = "";
  let title = "";

  signal.throwIfAborted();
  const tabList = await chrome.bridge.request("tabs", {}, AbortSignal.any([AbortSignal.timeout(8000), signal]));
  signal.throwIfAborted();
  const tabs: Obj[] = Array.isArray(tabList?.tabs) ? tabList.tabs : [];

  if (tag) {
    const found = tabs.find((t) => t?.tag === tag);
    assert(found && found.controllable !== false, `标签页 ${tag} 已关闭或不可操作，请重新选择目标页面。`);
    url = String(found.url || "");
    title = String(found.title || "");
  } else {
    const blocked = hooks?.blockedTags
      ? await hooks.blockedTags(tabs.map((t) => String(t?.tag || "")).filter(Boolean))
      : new Set<string>();
    const visible = tabs.filter((t) => {
      const tTag = String(t?.tag || "");
      if (!tTag || blocked.has(tTag)) return false;
      const holder = chrome.tabOwners.get(tTag);
      return !holder || holder === owner;
    });
    const picked = visible.find((t) => t?.active && t?.controllable !== false) || visible.find((t) => t?.controllable !== false);
    assert(picked?.tag, "当前没有可用的浏览器标签页；请先用 browser_tabs(action=\"open\") 打开目标页面。");
    tag = String(picked.tag);
    url = String(picked.url || "");
    title = String(picked.title || "");
  }

  signal.throwIfAborted();
  await chrome.claimTab(owner, tag, hooks?.exclusive, hooks);
  signal.throwIfAborted();
  chrome.activeTabs.set(owner, tag);
  await hooks?.used(tag).catch(() => {});

  if (!url) {
    const snap = chrome.snapshots.get(`${owner}:${tag}`);
    if (snap) {
      url = snap.url || "";
      title = snap.title || "";
    }
  }
  return { tabTag: tag, url, title };
}

function quadToRect(quad: unknown): { x: number; y: number; width: number; height: number } | undefined {
  if (!Array.isArray(quad) || quad.length < 8) return undefined;
  const xs = [quad[0], quad[2], quad[4], quad[6]].map(Number);
  const ys = [quad[1], quad[3], quad[5], quad[7]].map(Number);
  if (!xs.every(Number.isFinite) || !ys.every(Number.isFinite)) return undefined;
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return {
    x: Math.round(minX * 100) / 100,
    y: Math.round(minY * 100) / 100,
    width: Math.round(Math.max(0, maxX - minX) * 100) / 100,
    height: Math.round(Math.max(0, maxY - minY) * 100) / 100,
  };
}

/** Send a CDP command while honoring optional caller-specified timeoutMs (clamped [1000, 25000]) via Chrome.cdp. */
export async function sendCdp(
  chrome: Chrome,
  tabTag: string,
  method: string,
  params: Obj,
  signal: AbortSignal,
  timeoutMs?: number,
): Promise<any> {
  if (timeoutMs !== undefined) {
    const clamped = Math.max(1000, Math.min(25000, Math.round(timeoutMs)));
    return await chrome.cdp(tabTag, method, params, undefined, signal, clamped);
  }
  return await chrome.cdp(tabTag, method, params, undefined, signal);
}

export type EvalBoundedOptions = {
  timeoutMs?: number;
  awaitPromise?: boolean;
  graceMs?: number;
};

/** Bounded Runtime.evaluate helper supporting configurable timeouts up to 25s without prematurely cutting off extended calls. */
export async function evalBounded<T = any>(
  chrome: Chrome,
  tabTag: string,
  expression: string,
  signal: AbortSignal,
  timeoutOrOpts: number | EvalBoundedOptions = 4000,
): Promise<T> {
  const opts = typeof timeoutOrOpts === "number" ? { timeoutMs: timeoutOrOpts } : timeoutOrOpts || {};
  const rawTimeout = opts.timeoutMs === undefined ? 4000 : Number(opts.timeoutMs);
  const timeoutMs = Math.max(500, Math.min(25000, Number.isFinite(rawTimeout) ? Math.round(rawTimeout) : 4000));
  const awaitPromise = Boolean(opts.awaitPromise);
  const defaultGrace = Math.min(2000, Math.max(500, Math.round(timeoutMs * 0.15)));
  const graceMs = opts.graceMs === undefined
    ? defaultGrace
    : Math.max(250, Math.min(5000, Math.round(Number(opts.graceMs) || defaultGrace)));
  const bridgeTimeoutMs = Math.min(25000, timeoutMs + graceMs);
  const localAbortMs = Math.max(timeoutMs + graceMs, bridgeTimeoutMs + 500);

  const local = new AbortController();
  const active = AbortSignal.any([signal, local.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const req = sendCdp(
      chrome,
      tabTag,
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise,
        timeout: timeoutMs,
      },
      active,
      timeoutMs > 8500 ? bridgeTimeoutMs : undefined,
    );
    const res = await Promise.race([
      req,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          local.abort();
          reject(Error(`轻量页面探测超过 ${timeoutMs}ms 超时（重页面主线程繁忙，建议用 ui_snapshot_sandbox 抓离线快照后再调样式）`));
        }, localAbortMs);
      }),
    ]);
    assert(!res?.exceptionDetails, res?.exceptionDetails?.exception?.description || res?.exceptionDetails?.text || "Runtime.evaluate failed");
    return res?.result?.value as T;
  } finally {
    clearTimeout(timer);
  }
}

const CDP_TIMEOUT_RE = /响应超时|response timeout|timed out|超时/i;

export function isCdpTimeoutError(err: unknown): boolean {
  return CDP_TIMEOUT_RE.test(String((err as any)?.message || err || ""));
}

function enhanceCdpTimeoutError(err: unknown, context: string): Error {
  const msg = String((err as any)?.message || err || "");
  if (isCdpTimeoutError(err)) {
    return Error(`${context}（${msg}）。页面渲染主线程繁忙或已阻塞，已快速失败以免连续卡顿；建议改用 ui_snapshot_sandbox 抓离线快照后再测量/调样式，或先确认页面是否仍响应。`);
  }
  return err instanceof Error ? err : Error(msg);
}

/** Enable a CDP domain without swallowing timeout or abort errors (only ignores benign idempotency errors). */
async function enableCdpDomain(
  chrome: Chrome,
  tabTag: string,
  method: "DOM.enable" | "CSS.enable",
  signal: AbortSignal,
): Promise<void> {
  try {
    await chrome.cdp(tabTag, method, {}, undefined, signal);
  } catch (err) {
    if (signal.aborted || isCdpTimeoutError(err)) {
      throw enhanceCdpTimeoutError(err, method);
    }
    // Non-timeout errors (e.g., domain already enabled or unsupported in mock) are safe to ignore.
  }
}

/**
 * Disable DOM/CSS CDP domains promptly after inspection to stop heavy-page mutation event storms.
 * Note: In Chromium Blink, `CSS.disable()` clears inspector stylesheets created via
 * `CSS.createStyleSheet()`, so `CSS.disable` is skipped ONLY while a `cdp_stylesheet` patch is
 * active on that tab. `DOM.disable()` is always safe to call immediately to halt DOM mutation
 * event streaming while preserving active inspector stylesheets.
 */
async function cleanupCdpDomains(
  chrome: Chrome,
  tabTag: string,
  opts: { css?: boolean; dom?: boolean; skip?: boolean; preserveCssForPatch?: boolean },
  signal: AbortSignal,
): Promise<void> {
  if (opts.skip || signal.aborted) return;
  if (opts.css && !opts.preserveCssForPatch) {
    await chrome.cdp(tabTag, "CSS.disable", {}, undefined, signal).catch(() => {});
  }
  if (opts.dom) {
    await chrome.cdp(tabTag, "DOM.disable", {}, undefined, signal).catch(() => {});
  }
}

/** Query matching DOM nodeIds via pure CDP DOM domain (uses querySelectorAll with fallback to querySelector). */
async function cdpQueryNodes(
  chrome: Chrome,
  tabTag: string,
  selector: string,
  signal: AbortSignal,
  opts: { skipEnable?: boolean; rootNodeId?: number } = {},
): Promise<{ rootNodeId: number; nodeIds: number[] }> {
  if (!opts.skipEnable) {
    await enableCdpDomain(chrome, tabTag, "DOM.enable", signal);
  }
  let rootNodeId = Number(opts.rootNodeId || 0);
  if (!(rootNodeId > 0)) {
    let doc: any;
    try {
      doc = await chrome.cdp(tabTag, "DOM.getDocument", { depth: 0, pierce: false }, undefined, signal);
    } catch (err) {
      throw enhanceCdpTimeoutError(err, "DOM.getDocument");
    }
    rootNodeId = Number(doc?.root?.nodeId || 0);
    assert(rootNodeId > 0, "无法获取页面 DOM 根节点");
  }
  let allFound: any;
  try {
    allFound = await chrome.cdp(tabTag, "DOM.querySelectorAll", { nodeId: rootNodeId, selector }, undefined, signal);
  } catch (err) {
    if (signal.aborted || isCdpTimeoutError(err)) {
      throw enhanceCdpTimeoutError(err, "DOM.querySelectorAll");
    }
    allFound = undefined;
  }
  if (Array.isArray(allFound?.nodeIds)) {
    return {
      rootNodeId,
      nodeIds: allFound.nodeIds.map(Number).filter((n: number) => Number.isFinite(n) && n > 0),
    };
  }
  let found: any;
  try {
    found = await chrome.cdp(tabTag, "DOM.querySelector", { nodeId: rootNodeId, selector }, undefined, signal);
  } catch (err) {
    throw enhanceCdpTimeoutError(err, "DOM.querySelector");
  }
  const single = Number(found?.nodeId || 0);
  return { rootNodeId, nodeIds: single > 0 ? [single] : [] };
}

type ResolvedCaptureElement = {
  cssRect: { x: number; y: number; width: number; height: number };
  docX: number;
  docY: number;
  matchCount: number;
  matchedIndex: number;
};

/** Resolve an element's CSS & document rect with visible-element fallback (`querySelectorAll` + `width > 0 && height > 0`). */
async function resolveElementRectForCapture(
  chrome: Chrome,
  tabTag: string,
  selector: string,
  opts: {
    index: number;
    visibleOnly: boolean;
    scrollIntoView: boolean;
    metrics: any;
    vp: any;
    scrollX: number;
    scrollY: number;
    vpW: number;
    vpH: number;
  },
  signal: AbortSignal,
): Promise<ResolvedCaptureElement> {
  if (selector === "viewport") {
    return {
      cssRect: { x: 0, y: 0, width: opts.vpW, height: opts.vpH },
      docX: opts.scrollX,
      docY: opts.scrollY,
      matchCount: 1,
      matchedIndex: 0,
    };
  }

  let cssRect: { x: number; y: number; width: number; height: number } | undefined;
  let docX = 0;
  let docY = 0;
  let matchCount = 0;
  let matchedIndex = 0;

  // Primary path: pure CDP DOM.querySelectorAll + DOM.getBoxModel (resilient on heavy pages).
  let domEnabled = false;
  let timedOut = false;
  try {
    let nodeIds: number[] = [];
    try {
      await enableCdpDomain(chrome, tabTag, "DOM.enable", signal);
      domEnabled = true;
      ({ nodeIds } = await cdpQueryNodes(chrome, tabTag, selector, signal, { skipEnable: true }));
    } catch (err) {
      if (signal.aborted || isCdpTimeoutError(err)) {
        timedOut = true;
        throw enhanceCdpTimeoutError(err, `定位元素 "${selector}" 失败`);
      }
      nodeIds = [];
    }

    matchCount = nodeIds.length;
    if (nodeIds.length > 0) {
      let chosenNodeId = 0;
      let chosenIdx = -1;
      let chosenBorderRect: { x: number; y: number; width: number; height: number } | undefined;
      let scrolledDuringPick = false;

      if (!opts.visibleOnly) {
        if (opts.index < nodeIds.length) {
          chosenNodeId = nodeIds[opts.index];
          chosenIdx = opts.index;
        }
      } else {
        // Check full CSS visibility (display / visibility / opacity / non-zero box) when Runtime.evaluate is available.
        let jsVisibleIndices: number[] | undefined;
        try {
          const visProbe = await chrome.cdp(
            tabTag,
            "Runtime.evaluate",
            {
              expression: `(() => {
                const list = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
                const out = [];
                for (let i = 0; i < list.length; i++) {
                  const el = list[i];
                  const r = el.getBoundingClientRect();
                  if (!(r.width > 0 && r.height > 0)) continue;
                  const cs = getComputedStyle(el);
                  if (cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity || "1") > 0) out.push(i);
                }
                return out;
              })()`,
              returnByValue: true,
              timeout: 2500,
            },
            undefined,
            signal,
          );
          if (Array.isArray(visProbe?.result?.value)) {
            jsVisibleIndices = visProbe.result.value.map(Number).filter((n: number) => Number.isInteger(n) && n >= 0);
          }
        } catch {
          jsVisibleIndices = undefined;
        }

        if (jsVisibleIndices !== undefined) {
          const pickedDomIdx = jsVisibleIndices[opts.index];
          if (pickedDomIdx !== undefined && pickedDomIdx < nodeIds.length) {
            chosenNodeId = nodeIds[pickedDomIdx];
            chosenIdx = pickedDomIdx;
          }
        } else if (nodeIds.length === 1 && opts.index === 0) {
          chosenNodeId = nodeIds[0];
          chosenIdx = 0;
          if (opts.scrollIntoView) {
            await chrome.cdp(tabTag, "DOM.scrollIntoViewIfNeeded", { nodeId: chosenNodeId }, undefined, signal).catch(() => {});
            scrolledDuringPick = true;
          }
          const boxRes = await chrome.cdp(tabTag, "DOM.getBoxModel", { nodeId: chosenNodeId }, undefined, signal).catch(() => undefined);
          chosenBorderRect = quadToRect(boxRes?.model?.border || boxRes?.model?.content);
          if (!chosenBorderRect || chosenBorderRect.width <= 0 || chosenBorderRect.height <= 0) {
            chosenNodeId = 0;
            chosenBorderRect = undefined;
          }
        } else {
          const cap = Math.min(nodeIds.length, 30);
          let visibleFound = 0;
          for (let i = 0; i < cap; i++) {
            const nid = nodeIds[i];
            const boxRes = await chrome.cdp(tabTag, "DOM.getBoxModel", { nodeId: nid }, undefined, signal).catch(() => undefined);
            const rect = quadToRect(boxRes?.model?.border || boxRes?.model?.content);
            if (rect && rect.width > 0 && rect.height > 0) {
              if (visibleFound === opts.index) {
                chosenNodeId = nid;
                chosenIdx = i;
                chosenBorderRect = rect;
                break;
              }
              visibleFound++;
            }
          }
        }
      }

      if (chosenNodeId > 0) {
        let borderRect = chosenBorderRect;
        let freshMetrics = opts.metrics;
        if (opts.scrollIntoView && !scrolledDuringPick) {
          await chrome.cdp(tabTag, "DOM.scrollIntoViewIfNeeded", { nodeId: chosenNodeId }, undefined, signal).catch(() => {});
          const [boxRes, updatedMetrics] = await Promise.all([
            chrome.cdp(tabTag, "DOM.getBoxModel", { nodeId: chosenNodeId }, undefined, signal).catch(() => undefined),
            chrome.cdp(tabTag, "Page.getLayoutMetrics", {}, undefined, signal).catch(() => opts.metrics),
          ]);
          borderRect = quadToRect(boxRes?.model?.border || boxRes?.model?.content) || borderRect;
          freshMetrics = updatedMetrics;
        } else if (!borderRect || scrolledDuringPick) {
          const [boxRes, updatedMetrics] = await Promise.all([
            borderRect ? Promise.resolve(undefined) : chrome.cdp(tabTag, "DOM.getBoxModel", { nodeId: chosenNodeId }, undefined, signal).catch(() => undefined),
            chrome.cdp(tabTag, "Page.getLayoutMetrics", {}, undefined, signal).catch(() => opts.metrics),
          ]);
          if (boxRes) borderRect = quadToRect(boxRes?.model?.border || boxRes?.model?.content);
          freshMetrics = updatedMetrics;
        }

        if (borderRect && borderRect.width > 0 && borderRect.height > 0) {
          const freshVp = freshMetrics?.cssVisualViewport || freshMetrics?.visualViewport || freshMetrics?.cssLayoutViewport || opts.vp;
          const fx = Number(freshVp.pageX ?? opts.scrollX) || 0;
          const fy = Number(freshVp.pageY ?? opts.scrollY) || 0;
          // CDP DOM.getBoxModel quads are already in page/document coordinates (including scroll offset).
          docX = borderRect.x;
          docY = borderRect.y;
          cssRect = {
            x: Math.round((borderRect.x - fx) * 100) / 100,
            y: Math.round((borderRect.y - fy) * 100) / 100,
            width: borderRect.width,
            height: borderRect.height,
          };
          matchedIndex = chosenIdx >= 0 ? chosenIdx : 0;
        }
      }
    }
  } finally {
    if (domEnabled) {
      // DOM.disable() is always safe even when a cdp_stylesheet patch is active, halting mutation event storms.
      await cleanupCdpDomains(chrome, tabTag, { dom: true, skip: timedOut }, signal);
    }
  }

  // Fallback path for shadow DOM / hidden-first matches / pseudo-complex selectors when CDP DOM lookup found no visible box.
  if (!cssRect) {
    const evalRect = await evalBounded<{
      found: boolean;
      matchCount: number;
      visibleCount: number;
      matchedIndex?: number;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      scrollX?: number;
      scrollY?: number;
    } | null>(
      chrome,
      tabTag,
      `(() => {
        const list = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
        const visibleOnly = ${opts.visibleOnly ? "true" : "false"};
        const index = ${opts.index};
        const candidates = visibleOnly
          ? list.map((el, idx) => ({ el, idx })).filter(({ el }) => {
              const r = el.getBoundingClientRect();
              if (!(r.width > 0 && r.height > 0)) return false;
              const cs = getComputedStyle(el);
              return cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity || "1") > 0;
            })
          : list.map((el, idx) => ({ el, idx }));
        const picked = candidates[index];
        if (!picked) return { found: false, matchCount: list.length, visibleCount: candidates.length };
        const el = picked.el;
        ${opts.scrollIntoView ? 'try { el.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch {}' : ""}
        const r = el.getBoundingClientRect();
        return {
          found: true,
          matchCount: list.length,
          visibleCount: candidates.length,
          matchedIndex: picked.idx,
          x: r.left,
          y: r.top,
          width: r.width,
          height: r.height,
          scrollX: window.scrollX || 0,
          scrollY: window.scrollY || 0,
        };
      })()`,
      signal,
      4000,
    );
    if (!evalRect?.found || !(Number(evalRect.width) > 0 && Number(evalRect.height) > 0)) {
      const total = Number(evalRect?.matchCount ?? matchCount) || 0;
      const vis = Number(evalRect?.visibleCount ?? 0) || 0;
      if (total > 0 && opts.visibleOnly && vis === 0) {
        assert(false, `匹配到 ${total} 个元素 "${selector}"，但均不可见或尺寸为 0`);
      }
      if (opts.index > 0 && (opts.visibleOnly ? vis : total) <= opts.index) {
        assert(false, `仅找到 ${opts.visibleOnly ? vis : total} 个${opts.visibleOnly ? "可见" : ""}元素 "${selector}"，index=${opts.index} 越界`);
      }
      assert(false, `未找到可见元素或尺寸为 0：${selector}`);
    }
    cssRect = {
      x: Math.round(Number(evalRect.x) * 100) / 100,
      y: Math.round(Number(evalRect.y) * 100) / 100,
      width: Math.round(Number(evalRect.width) * 100) / 100,
      height: Math.round(Number(evalRect.height) * 100) / 100,
    };
    docX = Number(evalRect.x) + Number(evalRect.scrollX || 0);
    docY = Number(evalRect.y) + Number(evalRect.scrollY || 0);
    matchCount = Number(evalRect.matchCount) || 1;
    matchedIndex = Number(evalRect.matchedIndex) || 0;
  }

  assert(cssRect && cssRect.width > 0 && cssRect.height > 0, `目标元素 ${selector} 宽高为 0，无法截图`);
  return { cssRect, docX, docY, matchCount, matchedIndex };
}

// ---------- P0: ui_capture_element (Lossless 2x PNG via CDP clip) ----------

export type CaptureElementResult = {
  tabTag: string;
  selector: string;
  pageUrl: string;
  pageTitle: string;
  matchCount?: number;
  matchedIndex?: number;
  cssRect: { x: number; y: number; width: number; height: number };
  clipRect: { x: number; y: number; width: number; height: number; scale: number };
  scale: number;
  pixelWidth: number;
  pixelHeight: number;
  format: "png";
  lossless: true;
  path: string;
  url: string;
  images: { mime: string; path: string; url: string; width: number; height: number }[];
  notice?: string;
};

/** Limit the tab and browser critical section to the live capture. PNG processing and disk I/O run off-lock. */
async function captureLivePng(
  chrome: Chrome, session: Session, args: Obj, selector: string, scaleRaw: number, signal: AbortSignal, hooks?: TabHooks,
) {
  const scale = Math.round(scaleRaw * 100) / 100;
  const padding = args.padding === undefined ? 0 : Math.max(0, Math.min(200, Math.round(Number(args.padding) || 0)));
  const index = args.index === undefined ? 0 : Math.max(0, Math.round(Number(args.index) || 0));
  const visibleOnly = args.visibleOnly !== false;
  const hideCursor = args.hideCursor !== false;
  const scrollIntoView = args.scrollIntoView !== false;
  const captureBeyondViewport = args.captureBeyondViewport !== false;

  const tab = await resolveUiTab(chrome, session.id, args.tab, signal, hooks);

  return await withUiTab(chrome, tab.tabTag, signal, () => chrome.visualGate.run(async () => {
    signal.throwIfAborted();
    if (hideCursor) {
      chrome.bridge.hideCursor();
    }

    const metrics = await chrome.cdp(tab.tabTag, "Page.getLayoutMetrics", {}, undefined, signal);
    const vp = metrics?.cssVisualViewport || metrics?.visualViewport || metrics?.cssLayoutViewport || metrics?.layoutViewport || {};
    const scrollX = Number(vp.pageX ?? metrics?.layoutViewport?.pageX ?? 0) || 0;
    const scrollY = Number(vp.pageY ?? metrics?.layoutViewport?.pageY ?? 0) || 0;
    const vpW = Number(vp.clientWidth ?? metrics?.cssLayoutViewport?.clientWidth ?? 1280) || 1280;
    const vpH = Number(vp.clientHeight ?? metrics?.cssLayoutViewport?.clientHeight ?? 800) || 800;

    const resolved = await resolveElementRectForCapture(
      chrome,
      tab.tabTag,
      selector,
      { index, visibleOnly, scrollIntoView, metrics, vp, scrollX, scrollY, vpW, vpH },
      signal,
    );
    const { cssRect, docX, docY, matchCount, matchedIndex } = resolved;

    // Page.captureScreenshot clip uses document coordinates when captureBeyondViewport=true,
    // and viewport-relative CSS coordinates when captureBeyondViewport=false.
    const baseX = captureBeyondViewport ? docX : cssRect.x;
    const baseY = captureBeyondViewport ? docY : cssRect.y;
    const clipX = Math.max(0, Math.floor(baseX - padding));
    const clipY = Math.max(0, Math.floor(baseY - padding));
    const clipW = Math.max(1, Math.ceil(cssRect.width + padding * 2));
    const clipH = Math.max(1, Math.ceil(cssRect.height + padding * 2));

    // Clamp effective scale so Chrome Skia never overflows 8192px texture limit.
    const maxEdge = Math.max(clipW, clipH);
    const effectiveScale = maxEdge * scale > 8192 ? Math.max(1, Math.floor((8192 / maxEdge) * 100) / 100) : scale;

    const clipRect = {
      x: clipX,
      y: clipY,
      width: clipW,
      height: clipH,
      scale: effectiveScale,
    };

    signal.throwIfAborted();
    const shot = await chrome.cdp(
      tab.tabTag,
      "Page.captureScreenshot",
      {
        format: "png",
        fromSurface: true,
        captureBeyondViewport,
        clip: clipRect,
      },
      undefined,
      signal,
    );
    assert(typeof shot?.data === "string" && shot.data.length > 0, "Page.captureScreenshot 未返回图像数据");
    return { tab, matchCount, matchedIndex, cssRect, clipRect, scale, effectiveScale, data: shot.data as string };
  }, signal));
}

export async function captureElement(
  chrome: Chrome,
  session: Session,
  args: Obj,
  signal: AbortSignal,
  hooks?: TabHooks,
  _opts?: { hasActiveCdpPatch?: (tabTag: string) => boolean },
): Promise<{ value: CaptureElementResult; images: { mime: string; path: string; url: string }[] }> {
  const selector = String(args.selector || "").trim();
  assert(selector, "selector 不能为空（可填 CSS 选择器或 \"viewport\"）");
  const scaleRaw = args.scale === undefined ? 2 : Number(args.scale);
  assert(Number.isFinite(scaleRaw) && scaleRaw >= 1 && scaleRaw <= 3, "scale 必须在 1 到 3 之间（默认 2，对应 Figma 2x）");
  const { tab, matchCount, matchedIndex, cssRect, clipRect, scale, effectiveScale, data } =
    await captureLivePng(chrome, session, args, selector, scaleRaw, signal, hooks);
  signal.throwIfAborted();
  const pngBuffer = Buffer.from(data, "base64");
  const meta = await sharp(pngBuffer, { limitInputPixels: 64_000_000 }).metadata();
  const pixelWidth = Number(meta.width) || Math.round(clipRect.width * effectiveScale);
  const pixelHeight = Number(meta.height) || Math.round(clipRect.height * effectiveScale);

  signal.throwIfAborted();
  const fileName = `ui-cap-${id()}.png`;
  const filePath = await chrome.store.files.write(session, fileName, pngBuffer);
  const fileUrl = chrome.store.files.url(filePath);

  const result: CaptureElementResult = {
    tabTag: tab.tabTag,
    selector,
    pageUrl: tab.url,
    pageTitle: tab.title,
    ...(matchCount > 1 || matchedIndex > 0 ? { matchCount, matchedIndex } : {}),
    cssRect,
    clipRect,
    scale: effectiveScale,
    pixelWidth,
    pixelHeight,
    format: "png",
    lossless: true,
    path: filePath,
    url: fileUrl,
    images: [{ mime: "image/png", path: filePath, url: fileUrl, width: pixelWidth, height: pixelHeight }],
    ...(effectiveScale < scale ? { notice: `目标区域较大，scale 自动从 ${scale} 调整为 ${effectiveScale} 以满足 8192px 安全上限` } : {}),
  };

  return {
    value: result,
    images: [{ mime: "image/png", path: filePath, url: fileUrl }],
  };
}

// ---------- P1: ui_sample_pixels (Host-side lossless pixel/color/palette sampling via sharp) ----------

export type SamplePointInput = {
  x: number;
  y: number;
  label?: string;
};

export type SampleRectInput = {
  x: number;
  y: number;
  width: number;
  height: number;
  label?: string;
  backgroundHex?: string;
};

export type SamplePixelsOptions = {
  points?: SamplePointInput[];
  rects?: SampleRectInput[];
  coordinateSpace?: "auto" | "css" | "pixel" | "normalized";
  cssWidth?: number;
  cssHeight?: number;
  topK?: number;
  quantizeStep?: number;
  backgroundHex?: string;
  backgroundTolerance?: number;
};

export type DominantColorEntry = {
  hex: string;
  rgb: { r: number; g: number; b: number };
  ratio: number;
  count: number;
};

export type SampledPointResult = {
  label?: string;
  input: { x: number; y: number };
  pixel: { x: number; y: number };
  r: number;
  g: number;
  b: number;
  a: number;
  hex: string;
};

export type SampledRegionStats = {
  pixelCount: number;
  meanRgb: { r: number; g: number; b: number; a: number };
  meanHex: string;
  dominantColors: DominantColorEntry[];
  backgroundHex: string;
  backgroundSource: "explicit" | "corner_median";
  nonBackgroundRatio: number;
};

export type SampledRectResult = SampledRegionStats & {
  label?: string;
  rect: { x: number; y: number; width: number; height: number };
};

export type SamplePixelsBufferResult = {
  width: number;
  height: number;
  summary: SampledRegionStats;
  points?: SampledPointResult[];
  rects?: SampledRectResult[];
};

export type SampleElementPixelsResult = SamplePixelsBufferResult & {
  tabTag: string;
  selector: string;
  pageUrl: string;
  pageTitle: string;
  matchCount?: number;
  matchedIndex?: number;
  cssRect: { x: number; y: number; width: number; height: number };
  clipRect: { x: number; y: number; width: number; height: number; scale: number };
  scale: number;
  path?: string;
  url?: string;
  images?: { mime: string; path: string; url: string; width: number; height: number }[];
  notice?: string;
};

function clampInt(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Math.round(v)));
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function rgbToHex(r: number, g: number, b: number): string {
  const hex2 = (v: number) => clampInt(v, 0, 255).toString(16).padStart(2, "0");
  return `#${hex2(r)}${hex2(g)}${hex2(b)}`;
}

function medianSorted(arr: number[]): number {
  if (!arr.length) return 0;
  arr.sort((a, b) => a - b);
  const mid = arr.length >> 1;
  return arr.length % 2 === 1 ? arr[mid] : Math.round((arr[mid - 1] + arr[mid]) / 2);
}

function estimateCornerMedianRgba(rgba: Uint8Array, w: number, h: number): { r: number; g: number; b: number; a: number } {
  const patch = Math.min(4, Math.max(1, Math.floor(Math.min(w, h) / 4)));
  const corners: [number, number][] = [
    [0, 0],
    [Math.max(0, w - patch), 0],
    [0, Math.max(0, h - patch)],
    [Math.max(0, w - patch), Math.max(0, h - patch)],
  ];
  const seen = new Set<number>();
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const as: number[] = [];
  for (const [cx, cy] of corners) {
    for (let dy = 0; dy < patch && cy + dy < h; dy++) {
      for (let dx = 0; dx < patch && cx + dx < w; dx++) {
        const px = (cy + dy) * w + (cx + dx);
        if (seen.has(px)) continue;
        seen.add(px);
        const off = px * 4;
        rs.push(rgba[off]);
        gs.push(rgba[off + 1]);
        bs.push(rgba[off + 2]);
        as.push(rgba[off + 3]);
      }
    }
  }
  return {
    r: medianSorted(rs),
    g: medianSorted(gs),
    b: medianSorted(bs),
    a: medianSorted(as),
  };
}

function parseBackgroundColor(raw: string): { r: number; g: number; b: number; a: number; hex: string } {
  const parsed = parseCssColor(raw);
  assert(parsed, `无效的 backgroundHex 颜色格式：${raw}（示例：#ffffff 或 rgb(255, 255, 255)）`);
  return {
    r: parsed.r,
    g: parsed.g,
    b: parsed.b,
    a: clampInt(parsed.a * 255, 0, 255),
    hex: rgbToHex(parsed.r, parsed.g, parsed.b),
  };
}

function analyzeRgbaRegion(
  rgba: Uint8Array,
  w: number,
  h: number,
  x0: number,
  y0: number,
  rw: number,
  rh: number,
  opts: {
    topK: number;
    quantizeStep: number;
    bg: { r: number; g: number; b: number; a: number; hex: string };
    backgroundSource: "explicit" | "corner_median";
    backgroundTolerance: number;
  },
): SampledRegionStats {
  const left = clampInt(x0, 0, Math.max(0, w - 1));
  const top = clampInt(y0, 0, Math.max(0, h - 1));
  const width = Math.max(1, Math.min(Math.round(rw), w - left));
  const height = Math.max(1, Math.min(Math.round(rh), h - top));
  const totalPixels = width * height;
  // Cap per-region work to ~1M sampled pixels for sub-30ms host latency on huge captures.
  const stride = totalPixels > 1_000_000 ? Math.max(1, Math.ceil(Math.sqrt(totalPixels / 1_000_000))) : 1;

  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumA = 0;
  let sampled = 0;
  let nonBg = 0;
  const step = opts.quantizeStep;
  const tol = opts.backgroundTolerance;
  const bg = opts.bg;
  const bins = new Map<number, { count: number; sumR: number; sumG: number; sumB: number }>();

  for (let y = top; y < top + height; y += stride) {
    const rowOff = y * w;
    for (let x = left; x < left + width; x += stride) {
      const off = (rowOff + x) * 4;
      const r = rgba[off];
      const g = rgba[off + 1];
      const b = rgba[off + 2];
      const a = rgba[off + 3];
      sumR += r;
      sumG += g;
      sumB += b;
      sumA += a;
      sampled++;

      const diff = Math.max(
        Math.abs(r - bg.r),
        Math.abs(g - bg.g),
        Math.abs(b - bg.b),
        Math.abs(a - bg.a),
      );
      if (diff > tol) nonBg++;

      const key = (Math.floor(r / step) << 16) | (Math.floor(g / step) << 8) | Math.floor(b / step);
      const bucket = bins.get(key);
      if (bucket) {
        bucket.count++;
        bucket.sumR += r;
        bucket.sumG += g;
        bucket.sumB += b;
      } else {
        bins.set(key, { count: 1, sumR: r, sumG: g, sumB: b });
      }
    }
  }

  const denom = Math.max(1, sampled);
  const meanR = Math.round(sumR / denom);
  const meanG = Math.round(sumG / denom);
  const meanB = Math.round(sumB / denom);
  const meanA = Math.round(sumA / denom);

  const dominantColors: DominantColorEntry[] = [...bins.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, opts.topK)
    .map((bucket) => {
      const r = Math.round(bucket.sumR / bucket.count);
      const g = Math.round(bucket.sumG / bucket.count);
      const b = Math.round(bucket.sumB / bucket.count);
      return {
        hex: rgbToHex(r, g, b),
        rgb: { r, g, b },
        ratio: round4(bucket.count / denom),
        count: stride === 1 ? bucket.count : Math.round((bucket.count / denom) * totalPixels),
      };
    });

  return {
    pixelCount: totalPixels,
    meanRgb: { r: meanR, g: meanG, b: meanB, a: meanA },
    meanHex: rgbToHex(meanR, meanG, meanB),
    dominantColors,
    backgroundHex: bg.hex,
    backgroundSource: opts.backgroundSource,
    nonBackgroundRatio: round4(nonBg / denom),
  };
}

/** Sample exact pixel colors, region palettes, and non-background ratios from any PNG/JPEG/WebP buffer using sharp. */
export async function samplePixelsFromBuffer(
  buffer: Buffer,
  options: SamplePixelsOptions = {},
): Promise<SamplePixelsBufferResult> {
  const { data, info } = await sharp(buffer, { limitInputPixels: 64_000_000 })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const w = Number(info.width) || 0;
  const h = Number(info.height) || 0;
  assert(w > 0 && h > 0, "图片尺寸无效或无法解码");

  const coordinateSpace = options.coordinateSpace || "auto";
  const topK = Math.max(1, Math.min(20, Math.round(Number(options.topK ?? 8) || 8)));
  const quantizeStep = Math.max(1, Math.min(64, Math.round(Number(options.quantizeStep ?? 8) || 8)));
  const backgroundTolerance = Math.max(0, Math.min(128, Math.round(Number(options.backgroundTolerance ?? 18))));

  const scaleX = options.cssWidth && options.cssWidth > 0 ? w / options.cssWidth : 1;
  const scaleY = options.cssHeight && options.cssHeight > 0 ? h / options.cssHeight : 1;

  const cornerRgba = estimateCornerMedianRgba(data, w, h);
  const cornerBg = { ...cornerRgba, hex: rgbToHex(cornerRgba.r, cornerRgba.g, cornerRgba.b) };
  const defaultBg = options.backgroundHex ? parseBackgroundColor(options.backgroundHex) : cornerBg;
  const defaultBgSource: "explicit" | "corner_median" = options.backgroundHex ? "explicit" : "corner_median";

  const summary = analyzeRgbaRegion(data, w, h, 0, 0, w, h, {
    topK,
    quantizeStep,
    bg: defaultBg,
    backgroundSource: defaultBgSource,
    backgroundTolerance,
  });

  let points: SampledPointResult[] | undefined;
  if (Array.isArray(options.points) && options.points.length > 0) {
    points = options.points.slice(0, 64).map((pt) => {
      const ix = Number(pt.x);
      const iy = Number(pt.y);
      assert(Number.isFinite(ix) && Number.isFinite(iy) && ix >= 0 && iy >= 0, "采样点坐标必须为非负有限数值");
      const isNormalized =
        coordinateSpace === "normalized" ||
        (coordinateSpace === "auto" && ix <= 1 && iy <= 1 && (!Number.isInteger(ix) || !Number.isInteger(iy)));
      let px: number;
      let py: number;
      if (isNormalized) {
        px = clampInt(ix * Math.max(0, w - 1), 0, w - 1);
        py = clampInt(iy * Math.max(0, h - 1), 0, h - 1);
      } else if (coordinateSpace === "pixel") {
        px = clampInt(ix, 0, w - 1);
        py = clampInt(iy, 0, h - 1);
      } else {
        // css or auto integer coordinates map cleanly via scaleX/scaleY (1:1 when scale === 1 or image ref)
        px = clampInt(ix * scaleX, 0, w - 1);
        py = clampInt(iy * scaleY, 0, h - 1);
      }
      const off = (py * w + px) * 4;
      const r = data[off];
      const g = data[off + 1];
      const b = data[off + 2];
      const a = data[off + 3];
      return {
        ...(pt.label ? { label: String(pt.label) } : {}),
        input: { x: ix, y: iy },
        pixel: { x: px, y: py },
        r,
        g,
        b,
        a,
        hex: rgbToHex(r, g, b),
      };
    });
  }

  let rects: SampledRectResult[] | undefined;
  if (Array.isArray(options.rects) && options.rects.length > 0) {
    rects = options.rects.slice(0, 32).map((reg) => {
      const rx = Number(reg.x);
      const ry = Number(reg.y);
      const rw = Number(reg.width);
      const rh = Number(reg.height);
      assert(
        Number.isFinite(rx) && Number.isFinite(ry) && Number.isFinite(rw) && Number.isFinite(rh) &&
        rx >= 0 && ry >= 0 && rw > 0 && rh > 0,
        "采样区域坐标必须有效且宽高大于 0",
      );
      const isNormalized =
        coordinateSpace === "normalized" ||
        (coordinateSpace === "auto" &&
          rx <= 1 &&
          ry <= 1 &&
          rw <= 1 &&
          rh <= 1 &&
          (rw < 1 || rh < 1 || !Number.isInteger(rx) || !Number.isInteger(ry) || (w > 2 && h > 2 && rx === 0 && ry === 0 && rw === 1 && rh === 1)));
      let px: number;
      let py: number;
      let pw: number;
      let ph: number;
      if (isNormalized) {
        px = clampInt(rx * w, 0, w - 1);
        py = clampInt(ry * h, 0, h - 1);
        pw = Math.max(1, Math.min(Math.round(rw * w), w - px));
        ph = Math.max(1, Math.min(Math.round(rh * h), h - py));
      } else if (coordinateSpace === "pixel") {
        px = clampInt(rx, 0, w - 1);
        py = clampInt(ry, 0, h - 1);
        pw = Math.max(1, Math.min(Math.round(rw), w - px));
        ph = Math.max(1, Math.min(Math.round(rh), h - py));
      } else {
        px = clampInt(rx * scaleX, 0, w - 1);
        py = clampInt(ry * scaleY, 0, h - 1);
        pw = Math.max(1, Math.min(Math.round(rw * scaleX), w - px));
        ph = Math.max(1, Math.min(Math.round(rh * scaleY), h - py));
      }

      const rectBg = reg.backgroundHex ? parseBackgroundColor(reg.backgroundHex) : defaultBg;
      const rectBgSource: "explicit" | "corner_median" = reg.backgroundHex ? "explicit" : defaultBgSource;
      const stats = analyzeRgbaRegion(data, w, h, px, py, pw, ph, {
        topK,
        quantizeStep,
        bg: rectBg,
        backgroundSource: rectBgSource,
        backgroundTolerance,
      });
      return {
        ...(reg.label ? { label: String(reg.label) } : {}),
        rect: { x: px, y: py, width: pw, height: ph },
        ...stats,
      };
    });
  }

  return {
    width: w,
    height: h,
    summary,
    ...(points ? { points } : {}),
    ...(rects ? { rects } : {}),
  };
}

/** Capture an element (including cross-origin canvases) via CDP Page.captureScreenshot and sample lossless pixels on host. */
export async function sampleElementPixels(
  chrome: Chrome,
  session: Session,
  args: Obj,
  signal: AbortSignal,
  hooks?: TabHooks,
): Promise<{ value: SampleElementPixelsResult; images?: { mime: string; path: string; url: string }[] }> {
  const selector = String(args.selector || "").trim();
  assert(selector, "selector 不能为空（可填 CSS 选择器或 \"viewport\"，或改传已有图片引用 image）");
  const scaleRaw = args.scale === undefined ? 1 : Number(args.scale);
  assert(Number.isFinite(scaleRaw) && scaleRaw >= 1 && scaleRaw <= 3, "scale 必须在 1 到 3 之间（默认 1）");
  const { tab, matchCount, matchedIndex, cssRect, clipRect, scale, effectiveScale, data } =
    await captureLivePng(chrome, session, args, selector, scaleRaw, signal, hooks);
  signal.throwIfAborted();
  const pngBuffer = Buffer.from(data, "base64");

  const sampled = await samplePixelsFromBuffer(pngBuffer, {
    points: Array.isArray(args.points) ? args.points : undefined,
    rects: Array.isArray(args.rects) ? args.rects : undefined,
    coordinateSpace: args.coordinateSpace,
    cssWidth: clipRect.width,
    cssHeight: clipRect.height,
    topK: args.topK,
    quantizeStep: args.quantizeStep,
    backgroundHex: typeof args.backgroundHex === "string" ? args.backgroundHex : undefined,
    backgroundTolerance: args.backgroundTolerance,
  });

  let saved: { path: string; url: string } | undefined;
  signal.throwIfAborted();
  if (args.saveCapture) {
    const fileName = `ui-sample-${id()}.png`;
    const filePath = await chrome.store.files.write(session, fileName, pngBuffer);
    saved = { path: filePath, url: chrome.store.files.url(filePath) };
  }

  const result: SampleElementPixelsResult = {
    tabTag: tab.tabTag,
    selector,
    pageUrl: tab.url,
    pageTitle: tab.title,
    ...(matchCount > 1 || matchedIndex > 0 ? { matchCount, matchedIndex } : {}),
    cssRect,
    clipRect,
    scale: effectiveScale,
    ...sampled,
    ...(saved
      ? {
          path: saved.path,
          url: saved.url,
          images: [{ mime: "image/png", path: saved.path, url: saved.url, width: sampled.width, height: sampled.height }],
        }
      : {}),
    ...(effectiveScale < scale ? { notice: `目标区域较大，scale 自动从 ${scale} 调整为 ${effectiveScale} 以满足 8192px 安全上限` } : {}),
  };

  return {
    value: result,
    ...(saved ? { images: [{ mime: "image/png", path: saved.path, url: saved.url }] } : {}),
  };
}

// ---------- P1: ui_style_patch (SCSS compile + Live CDP hot injection + auto-rollback) ----------

export type StylePatchCompileEnv = {
  cwd: string;
  isWindows: boolean;
  readText: (filePath: string) => Promise<string>;
  runCommand: (command: string, timeoutSecs?: number) => Promise<{ output: string; exitCode: number; error?: string }>;
};

export type ActiveStylePatch = {
  sessionId: string;
  tabTag: string;
  patchId: string;
  mode: "cdp_stylesheet" | "style_tag";
  styleSheetId?: string;
  scssPath?: string;
  cssBytes: number;
  cssHash: string;
  appliedAt: number;
  chrome: Chrome;
};

/** Build a safe cross-platform shell command to compile an SCSS/SASS file via local or global sass. */
export function buildSassCompileCommand(
  scssPath: string,
  loadPaths: string[],
  isWindows: boolean,
): string {
  const lpFlags = loadPaths.filter(Boolean);
  if (isWindows) {
    const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;
    const loadArgs = lpFlags.map((p) => `--load-path=${psQuote(p)}`).join(" ");
    const fileDir = dirname(scssPath);
    return [
      `$ErrorActionPreference = 'Stop'`,
      `$dir = ${psQuote(fileDir)}`,
      `$bin = $null`,
      `for ($i = 0; $i -lt 8 -and $dir; $i++) {`,
      `  $cand = Join-Path $dir 'node_modules\\.bin\\sass.cmd'`,
      `  if (Test-Path $cand) { $bin = $cand; break }`,
      `  $parent = Split-Path $dir -Parent`,
      `  if ($parent -eq $dir) { break }`,
      `  $dir = $parent`,
      `}`,
      `if ($bin) { & $bin --no-source-map --style=expanded ${loadArgs} ${psQuote(scssPath)} }`,
      `elseif (Get-Command sass -ErrorAction SilentlyContinue) { & sass --no-source-map --style=expanded ${loadArgs} ${psQuote(scssPath)} }`,
      `else { & npx --no-install sass --no-source-map --style=expanded ${loadArgs} ${psQuote(scssPath)} }`,
    ].join("; ");
  }
  const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const loadArgs = lpFlags.map((p) => `--load-path=${shQuote(p)}`).join(" ");
  const fileDir = dirname(scssPath);
  return [
    `d=${shQuote(fileDir)}; bin=""`,
    `for i in 1 2 3 4 5 6 7 8; do`,
    `  if [ -x "$d/node_modules/.bin/sass" ]; then bin="$d/node_modules/.bin/sass"; break; fi`,
    `  if [ -f "$d/node_modules/sass/sass.js" ]; then bin="node $d/node_modules/sass/sass.js"; break; fi`,
    `  p=$(dirname "$d"); [ "$p" = "$d" ] && break; d="$p"`,
    `done`,
    `if [ -n "$bin" ]; then $bin --no-source-map --style=expanded ${loadArgs} ${shQuote(scssPath)};`,
    `elif command -v sass >/dev/null 2>&1; then sass --no-source-map --style=expanded ${loadArgs} ${shQuote(scssPath)};`,
    `else npx --no-install sass --no-source-map --style=expanded ${loadArgs} ${shQuote(scssPath)}; fi`,
  ].join(" ");
}

/** Compile a local `.scss`/`.sass`/`.css` file into CSS text using the execution environment's sass compiler. */
export async function compileStylesheetFile(
  filePath: string,
  env: StylePatchCompileEnv,
  extraLoadPaths: string[] = [],
): Promise<{ css: string; compiledFrom: "css" | "sass"; durationMs: number }> {
  const started = Date.now();
  const ext = extname(filePath).toLowerCase();
  if (ext === ".css") {
    const css = await env.readText(filePath);
    return { css, compiledFrom: "css", durationMs: Date.now() - started };
  }
  assert(ext === ".scss" || ext === ".sass", `不支持的样式文件扩展名：${ext || "(无)"}（支持 .css、.scss、.sass）`);

  const fileDir = dirname(filePath);
  const loadPaths = [...new Set([fileDir, env.cwd, ...extraLoadPaths].filter(Boolean))];
  const cmd = buildSassCompileCommand(filePath, loadPaths, env.isWindows);
  const res = await env.runCommand(cmd, 45);
  if (res.exitCode !== 0 || res.error) {
    const detail = clip(String(res.output || res.error || "sass 编译失败").trim(), 2000);
    if (/not found|ENOENT|could not determine executable|command not found|not recognized/i.test(detail)) {
      throw Error(`未在项目 node_modules 或 PATH 中找到 sass 编译器，无法编译 ${filePath}（可直接传入编译后的 css 字符串，或在项目安装 sass 后重试）。原始输出：${detail}`);
    }
    throw Error(`SCSS 编译失败（${filePath}）：\n${detail}`);
  }
  return { css: res.output, compiledFrom: "sass", durationMs: Date.now() - started };
}

/** Session-scoped tracker for live CSS patches with guaranteed exit cleanup to prevent false positives. */
export class UiPatchRegistry {
  private patches = new Map<string, ActiveStylePatch>();

  private key(sessionId: string, tabTag: string, patchId: string) {
    return `${sessionId}::${tabTag}::${patchId}`;
  }

  list(sessionId: string, tabTag?: string): ActiveStylePatch[] {
    const out: ActiveStylePatch[] = [];
    for (const p of this.patches.values()) {
      if (p.sessionId !== sessionId) continue;
      if (tabTag && p.tabTag !== tabTag) continue;
      out.push(p);
    }
    return out;
  }

  activeCount(sessionId: string): number {
    let n = 0;
    for (const p of this.patches.values()) {
      if (p.sessionId === sessionId) n++;
    }
    return n;
  }

  hasCdpPatch(sessionId: string, tabTag: string): boolean {
    for (const p of this.patches.values()) {
      if (p.sessionId === sessionId && p.tabTag === tabTag && p.mode === "cdp_stylesheet") return true;
    }
    return false;
  }

  async apply(opts: {
    sessionId: string;
    chrome: Chrome;
    tabTag: string;
    patchId: string;
    css: string;
    scssPath?: string;
    preferredMode?: "cdp_stylesheet" | "style_tag";
    signal: AbortSignal;
  }): Promise<ActiveStylePatch> {
    const safeId = opts.patchId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "default";
    const k = this.key(opts.sessionId, opts.tabTag, safeId);
    opts.signal.throwIfAborted();
    let existing = this.patches.get(k);
    const cssHash = createHash("sha1").update(opts.css).digest("hex").slice(0, 12);
    const cssBytes = Buffer.byteLength(opts.css, "utf8");
    const preferred = opts.preferredMode || "cdp_stylesheet";

    let usedMode: "cdp_stylesheet" | "style_tag" = preferred;
    let styleSheetId: string | undefined;

    if (existing && existing.mode !== preferred) {
      // Switching modes must never leave two overrides under a single registry key.
      await this.removePatch(existing, opts.signal);
      this.patches.delete(k);
      existing = undefined;
    }

    // Remember the rollback handle before sending an operation whose acknowledgement may be lost.
    const remember = () => {
      const record: ActiveStylePatch = {
        sessionId: opts.sessionId, tabTag: opts.tabTag, patchId: safeId, mode: usedMode,
        ...(styleSheetId ? { styleSheetId } : {}),
        ...(opts.scssPath ? { scssPath: opts.scssPath } : {}),
        cssBytes, cssHash, appliedAt: Date.now(), chrome: opts.chrome,
      };
      this.patches.set(k, record);
      return record;
    };
    if (preferred === "cdp_stylesheet") {
      try {
        await enableCdpDomain(opts.chrome, opts.tabTag, "DOM.enable", opts.signal);
        await enableCdpDomain(opts.chrome, opts.tabTag, "CSS.enable", opts.signal);
        styleSheetId = existing?.styleSheetId;
        if (!styleSheetId) {
          const tree = await opts.chrome.cdp(opts.tabTag, "Page.getFrameTree", {}, undefined, opts.signal);
          const frameId = tree?.frameTree?.frame?.id;
          assert(frameId, "Missing main frameId for CSS.createStyleSheet");
          const created = await opts.chrome.cdp(opts.tabTag, "CSS.createStyleSheet", { frameId }, undefined, opts.signal);
          styleSheetId = String(created?.styleSheetId || "");
          assert(styleSheetId, "CSS.createStyleSheet returned empty styleSheetId");
        }
        opts.signal.throwIfAborted();
        const record = remember();
        await opts.chrome.cdp(opts.tabTag, "CSS.setStyleSheetText", { styleSheetId, text: opts.css }, undefined, opts.signal);
        return record;
      } catch (error) {
        if (opts.signal.aborted || isCdpTimeoutError(error) || existing || styleSheetId) throw error;
        usedMode = "style_tag";
      } finally {
        await cleanupCdpDomains(opts.chrome, opts.tabTag, {
          css: true, dom: true, preserveCssForPatch: this.hasCdpPatch(opts.sessionId, opts.tabTag),
        }, opts.signal);
      }
    }

    opts.signal.throwIfAborted();
    const record = remember();
    await evalBounded(
      opts.chrome,
      opts.tabTag,
      `(() => {
        const id = ${JSON.stringify("vega-ui-patch-" + safeId)};
        let el = document.getElementById(id);
        if (!el) {
          el = document.createElement("style");
          el.id = id;
          el.setAttribute("data-vega-ui-patch", ${JSON.stringify(safeId)});
          (document.head || document.documentElement).appendChild(el);
        }
        el.textContent = ${JSON.stringify(opts.css)};
        return true;
      })()`,
      opts.signal,
      4000,
    );
    return record;
  }

  private async removePatch(p: ActiveStylePatch, signal: AbortSignal) {
    signal.throwIfAborted();
    if (p.mode === "style_tag") return this.removeStyleTag(p.chrome, p.tabTag, p.patchId, signal);
    assert(p.styleSheetId, "Missing stylesheet id");
    await p.chrome.cdp(p.tabTag, "CSS.setStyleSheetText", { styleSheetId: p.styleSheetId, text: "" }, undefined, signal);
  }

  private async removeStyleTag(chrome: Chrome, tabTag: string, patchId: string | undefined, signal: AbortSignal) {
    const expr = patchId
      ? `(() => {
          const el = document.querySelector('style[data-vega-ui-patch=' + JSON.stringify(${JSON.stringify(patchId)}) + ']');
          if (el) { el.remove(); return 1; }
          return 0;
        })()`
      : `(() => {
          const els = document.querySelectorAll('style[data-vega-ui-patch]');
          els.forEach((e) => e.remove());
          return els.length;
        })()`;
    await evalBounded(chrome, tabTag, expr, signal, 3000);
  }

  async clear(opts: {
    sessionId: string;
    chrome?: Chrome;
    tabTag?: string;
    patchId?: string;
    signal?: AbortSignal;
  }): Promise<{ cleared: string[]; failed: string[]; remaining: number }> {
    const safeId = opts.patchId ? opts.patchId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) : undefined;
    const targets = this.list(opts.sessionId, opts.tabTag).filter((p) => !safeId || p.patchId === safeId);
    const cleared: string[] = [];
    const sig = opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(4000)]) : AbortSignal.timeout(4000);

    const failed: string[] = [];
    for (const p of targets) {
      const key = this.key(p.sessionId, p.tabTag, p.patchId);
      try {
        await withUiTab(p.chrome, p.tabTag, sig, async () => {
          if (this.patches.get(key) !== p) return;
          await this.removePatch(p, sig);
          this.patches.delete(key);
          cleared.push(`${p.tabTag}:${p.patchId}`);
          if (p.mode === "cdp_stylesheet" && !this.hasCdpPatch(opts.sessionId, p.tabTag)) {
            await cleanupCdpDomains(p.chrome, p.tabTag, { css: true, dom: true }, sig);
          }
        });
      } catch {
        failed.push(`${p.tabTag}:${p.patchId}`);
      }
    }

    // Even if registry had no record (e.g., after reload/resume), still sweep DOM style tags on specified tab.
    if (opts.chrome && opts.tabTag && targets.length === 0) {
      const { chrome, tabTag } = opts;
      await withUiTab(chrome, tabTag, sig, () => this.removeStyleTag(chrome, tabTag, safeId, sig))
        .catch(() => failed.push(`${tabTag}:${safeId || "*"}`));
    }

    return { cleared, failed, remaining: this.activeCount(opts.sessionId) };
  }

  /** Best-effort cleanup called when a `ui_polish_agent` session exits or aborts. */
  async clearSession(sessionId: string): Promise<number> {
    if (!this.activeCount(sessionId)) return 0;
    const res = await this.clear({ sessionId });
    if (res.remaining) {
      // Leave failed handles available to the exit retry, without retaining closed sessions forever.
      const unresolved = this.list(sessionId);
      setTimeout(() => {
        for (const p of unresolved) {
          const key = this.key(sessionId, p.tabTag, p.patchId);
          if (this.patches.get(key) === p) this.patches.delete(key);
        }
      }, 300_000).unref();
    }
    return res.cleared.length;
  }
}

export async function runStylePatch(
  registry: UiPatchRegistry,
  chrome: Chrome,
  session: Session,
  args: Obj,
  compileEnv: StylePatchCompileEnv,
  signal: AbortSignal,
  hooks?: TabHooks,
) {
  const op = String(args.op || "apply").trim();
  const patchId = typeof args.patchId === "string" && args.patchId.trim() ? args.patchId.trim() : "default";

  if (op === "list") {
    const active = registry.list(session.id, typeof args.tab === "string" && args.tab.trim() ? args.tab.trim() : undefined);
    return {
      op: "list",
      activeCount: active.length,
      sessionActiveCount: registry.activeCount(session.id),
      patches: active.map((p) => ({
        patchId: p.patchId,
        tabTag: p.tabTag,
        mode: p.mode,
        ...(p.scssPath ? { scssPath: p.scssPath } : {}),
        cssBytes: p.cssBytes,
        cssHash: p.cssHash,
        appliedAt: p.appliedAt,
      })),
      ...(active.length > 0
        ? { warning: `当前仍有 ${active.length} 个活跃的热注入补丁；真包构建验收前请务必调用 ui_style_patch(op="clear") 清理，避免假阳性！` }
        : {}),
    };
  }

  if (op === "clear") {
    const tabTag = typeof args.tab === "string" && args.tab.trim() ? args.tab.trim() : undefined;
    const specificPatch = typeof args.patchId === "string" && args.patchId.trim() ? args.patchId.trim() : undefined;
    const res = await registry.clear({
      sessionId: session.id,
      chrome,
      tabTag,
      patchId: specificPatch,
      signal,
    });
    return {
      op: "clear",
      cleared: res.cleared,
      activeCount: res.remaining,
      failed: res.failed,
      ok: res.failed.length === 0,
    };
  }

  assert(op === "apply", `不支持的 ui_style_patch op：${op}（支持 apply、clear、list）`);
  const hasCss = typeof args.css === "string" && args.css.length > 0;
  const hasScssPath = typeof args.scssPath === "string" && args.scssPath.trim().length > 0;
  assert(hasCss || hasScssPath, "op=\"apply\" 需要传入 css 字符串或 scssPath 本地样式文件路径");

  let compiledCss = "";
  let compiledFrom: "inline" | "css" | "sass" = "inline";
  let compileDurationMs = 0;
  let scssPath: string | undefined;

  if (hasScssPath) {
    scssPath = String(args.scssPath).trim();
    const extraLoadPaths = Array.isArray(args.loadPaths) ? args.loadPaths.map(String) : [];
    const compiled = await compileStylesheetFile(scssPath, compileEnv, extraLoadPaths);
    compiledCss = compiled.css;
    compiledFrom = compiled.compiledFrom;
    compileDurationMs = compiled.durationMs;
    if (hasCss) compiledCss += "\n" + String(args.css);
  } else {
    compiledCss = String(args.css);
  }

  assert(Buffer.byteLength(compiledCss, "utf8") <= 2 << 20, "注入的 CSS 超过 2MiB 上限");

  const tab = await resolveUiTab(chrome, session.id, args.tab, signal, hooks);
  const preferredMode = args.mode === "style_tag" ? "style_tag" : "cdp_stylesheet";
  const applied = await withUiTab(chrome, tab.tabTag, signal, () => registry.apply({
    sessionId: session.id,
    chrome,
    tabTag: tab.tabTag,
    patchId,
    css: compiledCss,
    scssPath,
    preferredMode,
    signal,
  }));

  // Engineering guardrail warning when overrides grow large or use fragile SVG filter hacks.
  const lineCount = compiledCss.split(/\r?\n/).length;
  const warnings: string[] = [];
  if (lineCount > 200) {
    warnings.push(`当前补丁样式已达 ${lineCount} 行（超过 150~200 行工程护栏阈值）；建议评估是否应给原组件暴露 CSS 变量或皮肤 Props 替代外层硬覆盖。`);
  }
  if (/filter\s*:\s*[^;]*brightness\s*\(\s*0\s*\)\s*invert/i.test(compiledCss)) {
    warnings.push("检测到 filter: brightness(0) invert(...) 改色 hack；若用于内联 SVG 图标，优先建议组件暴露 currentColor/CSS 变量。");
  }

  return {
    op: "apply",
    ok: true,
    tabTag: tab.tabTag,
    patchId: applied.patchId,
    mode: applied.mode,
    compiledFrom,
    compileDurationMs,
    ...(scssPath ? { scssPath } : {}),
    cssBytes: applied.cssBytes,
    cssLines: lineCount,
    cssHash: applied.cssHash,
    activeCount: registry.activeCount(session.id),
    ...(warnings.length ? { warnings } : {}),
    reminder: "热注入仅作用于当前浏览器内存，不会修改线上真包；视觉调齐并落盘源码后，真包验收前须调用 ui_style_patch(op=\"clear\") 清理。",
  };
}

// ---------- P1: ui_inspect_styles (CDP Cascade Attribution + Layout Health Audit) ----------

export type CascadeRuleAttribution = {
  property: string;
  computedValue: string;
  winnerSource: "inline" | "author" | "injected" | "user-agent" | "inherited" | "default";
  winnerValue?: string;
  selector?: string;
  important?: boolean;
  sourceUrl?: string;
  line?: number;
  blockedByInline?: boolean;
  overriddenCount?: number;
};

export type LayoutHealthAudit = {
  occlusions: {
    selector: string;
    tag: string;
    coveredBy: string;
    coveredByZIndex: string;
    occludedRatio: number;
    rect: { x: number; y: number; width: number; height: number };
  }[];
  overflows: {
    selector: string;
    axis: "x" | "y" | "both";
    scrollWidth: number;
    clientWidth: number;
    scrollHeight: number;
    clientHeight: number;
    overflowX: string;
    overflowY: string;
  }[];
  ancestors: {
    selector: string;
    flags: string[];
    rect: { x: number; y: number; width: number; height: number };
  }[];
  hardWalls: {
    kind: "INLINE_STYLE_BLOCKED" | "INLINE_SVG_COLOR" | "BODY_PORTAL_OVERLAY" | "VIRTUALIZED_LIST_INLINE";
    selector: string;
    property?: string;
    detail: string;
    recommendation: string;
  }[];
  skippedReason?: string;
};

/** Compute standard CSS selector specificity (id * 1_000_000 + class/attr/pseudo-class * 1_000 + tag/pseudo-element). */
function computeSelectorSpecificity(rawSelector: string): number {
  let sel = String(rawSelector || "").trim();
  if (!sel) return 0;
  // :where(...) has zero specificity.
  sel = sel.replace(/:where\([^()]*\)/gi, "");
  // Unwrap :is(...), :not(...), :has(...) by picking the highest-specificity inner branch.
  let guard = 0;
  while (/:(?:is|not|has)\([^()]*\)/i.test(sel) && guard++ < 8) {
    sel = sel.replace(/:(?:is|not|has)\(([^()]*)\)/gi, (_m, inner: string) => {
      const branches = inner.split(",").map((b) => b.trim()).filter(Boolean);
      if (!branches.length) return "";
      let best = branches[0];
      let bestScore = -1;
      for (const b of branches) {
        const sc = computeSelectorSpecificity(b);
        if (sc > bestScore) {
          bestScore = sc;
          best = b;
        }
      }
      return " " + best + " ";
    });
  }
  let ids = 0;
  let classes = 0;
  let tags = 0;
  // Count attribute selectors and strip them so inner tokens aren't double-counted.
  sel = sel.replace(/\[[^\]]*\]/g, () => {
    classes++;
    return " ";
  });
  // Count double-colon and legacy single-colon pseudo-elements.
  sel = sel.replace(/::[a-zA-Z_-][\w-]*|:(?:before|after|first-line|first-letter)\b/gi, () => {
    tags++;
    return " ";
  });
  // Strip functional pseudo-class parens after counting the pseudo-class itself.
  sel = sel.replace(/:[a-zA-Z_-][\w-]*(?:\([^()]*\))?/g, () => {
    classes++;
    return " ";
  });
  for (const idMatch of sel.matchAll(/#[a-zA-Z_-][\w-]*/g)) {
    if (idMatch[0]) ids++;
  }
  sel = sel.replace(/#[a-zA-Z_-][\w-]*/g, " ");
  for (const clsMatch of sel.matchAll(/\.[a-zA-Z_-][\w-]*/g)) {
    if (clsMatch[0]) classes++;
  }
  sel = sel.replace(/\.[a-zA-Z_-][\w-]*/g, " ");
  // Remaining type selectors (excluding combinators and universal `*`).
  for (const tok of sel.split(/[\s>+~|]+/)) {
    const clean = tok.trim();
    if (clean && clean !== "*" && /^[a-zA-Z][\w-]*$/.test(clean)) tags++;
  }
  return ids * 1_000_000 + classes * 1_000 + tags;
}

function pickMatchedRuleSelector(match: Obj): { selector?: string; specificity: number } {
  const rule = match?.rule;
  const selectors: any[] = Array.isArray(rule?.selectorList?.selectors) ? rule.selectorList.selectors : [];
  const indices: number[] = Array.isArray(match?.matchingSelectors) ? match.matchingSelectors : [];
  if (selectors.length && indices.length) {
    let bestSel: string | undefined;
    let bestSpec = -1;
    for (const idx of indices) {
      const text = typeof selectors[idx]?.text === "string" ? selectors[idx].text.trim() : "";
      if (!text) continue;
      const spec = computeSelectorSpecificity(text);
      if (spec >= bestSpec) {
        bestSpec = spec;
        bestSel = text;
      }
    }
    if (bestSel) return { selector: bestSel, specificity: bestSpec };
  }
  const full = String(rule?.selectorList?.text || "").trim() || undefined;
  if (!full) return { selector: undefined, specificity: 0 };
  const parts = full.split(",").map((s) => s.trim()).filter(Boolean);
  let bestSpec = -1;
  for (const p of parts) {
    const sc = computeSelectorSpecificity(p);
    if (sc >= bestSpec) bestSpec = sc;
  }
  return { selector: full, specificity: Math.max(0, bestSpec) };
}

/** Parse CDP CSS.getMatchedStylesForNode output into clean per-property cascade winners. */
export function buildCascadeAttribution(
  matched: Obj | undefined,
  computedMap: Record<string, string>,
  properties: readonly string[],
  styleSheetUrls: ReadonlyMap<string, string>,
): {
  inlineStyles: Record<string, string>;
  cascade: Record<string, CascadeRuleAttribution>;
} {
  const inlineStyles: Record<string, string> = {};
  const inlineImportant = new Set<string>();
  for (const prop of matched?.inlineStyle?.cssProperties || []) {
    if (!prop?.name || prop.disabled || prop.parsedOk === false) continue;
    const name = String(prop.name).toLowerCase();
    inlineStyles[name] = String(prop.value ?? "").trim();
    if (prop.important) inlineImportant.add(name);
  }

  type Candidate = {
    source: CascadeRuleAttribution["winnerSource"];
    value: string;
    selector?: string;
    important: boolean;
    specificity: number;
    sourceUrl?: string;
    line?: number;
    order: number;
  };
  const byProp = new Map<string, Candidate[]>();
  const addCandidate = (propName: string, cand: Candidate) => {
    const list = byProp.get(propName) || [];
    list.push(cand);
    byProp.set(propName, list);
  };

  let order = 0;
  for (const match of matched?.matchedCSSRules || []) {
    const rule = match?.rule;
    if (!rule?.style?.cssProperties) continue;
    const origin = String(rule.origin || "regular");
    const source: CascadeRuleAttribution["winnerSource"] =
      origin === "user-agent" ? "user-agent" : origin === "inspector" || origin === "injected" ? "injected" : "author";
    const { selector, specificity } = pickMatchedRuleSelector(match);
    const sheetId = rule.styleSheetId ? String(rule.styleSheetId) : "";
    const sourceUrl = sheetId ? styleSheetUrls.get(sheetId) || (origin === "inspector" ? "<live-patch>" : undefined) : undefined;
    const line = typeof rule.selectorList?.range?.startLine === "number" ? rule.selectorList.range.startLine + 1 : undefined;

    for (const p of rule.style.cssProperties) {
      if (!p?.name || p.disabled || p.parsedOk === false) continue;
      // Only skip synthetic longhands without range when an explicit declaration already exists on this rule.
      const name = String(p.name).toLowerCase();
      if (!p.range && rule.style.cssProperties.some((other: any) => other !== p && other?.range && String(other.name).toLowerCase() === name)) {
        continue;
      }
      addCandidate(name, {
        source,
        value: String(p.value ?? "").trim(),
        selector,
        important: Boolean(p.important),
        specificity,
        sourceUrl,
        line,
        order: ++order,
      });
    }
  }

  // Inline style overrides regular author rules unless overridden by an author `!important`.
  for (const [name, value] of Object.entries(inlineStyles)) {
    addCandidate(name, {
      source: "inline",
      value,
      selector: "element.style (inline)",
      important: inlineImportant.has(name),
      specificity: 10_000_000,
      order: ++order,
    });
  }

  // Inherited rules (lowest priority; closest ancestor wins, respecting specificity within the same ancestor depth).
  const inheritedEntries = Array.isArray(matched?.inherited) ? matched.inherited : [];
  for (let depth = 0; depth < inheritedEntries.length; depth++) {
    const inh = inheritedEntries[depth];
    let inhOrder = 0;
    for (const match of inh?.matchedCSSRules || []) {
      const rule = match?.rule;
      if (!rule?.style?.cssProperties) continue;
      const { selector, specificity } = pickMatchedRuleSelector(match);
      const label = selector || `ancestor[${depth + 1}]`;
      for (const p of rule.style.cssProperties) {
        if (!p?.name || p.disabled || p.parsedOk === false) continue;
        const name = String(p.name).toLowerCase();
        addCandidate(name, {
          source: "inherited",
          value: String(p.value ?? "").trim(),
          selector: `inherited from ${label}`,
          important: Boolean(p.important),
          specificity,
          order: -(depth + 1) * 100_000_000 + (p.important ? 50_000_000 : 0) + specificity * 100 + (++inhOrder),
        });
      }
    }
    for (const p of inh?.inlineStyle?.cssProperties || []) {
      if (!p?.name || p.disabled || p.parsedOk === false) continue;
      const name = String(p.name).toLowerCase();
      addCandidate(name, {
        source: "inherited",
        value: String(p.value ?? "").trim(),
        selector: `ancestor[${depth + 1}] inline style`,
        important: Boolean(p.important),
        specificity: 10_000_000,
        order: -(depth + 1) * 100_000_000 + (p.important ? 60_000_000 : 40_000_000) + (++inhOrder),
      });
    }
  }

  const rankOf = (c: Candidate) => {
    if (c.source === "inherited") return c.order;
    // Author and inspector/injected stylesheets share the author cascade tier so higher-specificity rules win accurately.
    const originTier = c.source === "inline" ? 400_000_000_000 : c.source === "author" || c.source === "injected" ? 200_000_000_000 : 100_000_000_000;
    return (c.important ? 1_000_000_000_000 : 0) + originTier + c.specificity * 10_000 + c.order;
  };

  const cascade: Record<string, CascadeRuleAttribution> = {};
  for (const rawProp of properties) {
    const prop = toKebabCase(rawProp);
    const computedValue = computedMap[prop] ?? "";
    const candidates = byProp.get(prop) || [];
    if (!candidates.length) {
      cascade[prop] = { property: prop, computedValue, winnerSource: "default" };
      continue;
    }
    const sorted = [...candidates].sort((a, b) => rankOf(b) - rankOf(a));
    const win = sorted[0];
    cascade[prop] = {
      property: prop,
      computedValue,
      winnerSource: win.source,
      winnerValue: win.value,
      ...(win.selector ? { selector: win.selector } : {}),
      ...(win.important ? { important: true } : {}),
      ...(win.sourceUrl ? { sourceUrl: win.sourceUrl } : {}),
      ...(win.line ? { line: win.line } : {}),
      ...(win.source === "inline" ? { blockedByInline: true } : {}),
      ...(sorted.length > 1 ? { overriddenCount: sorted.length - 1 } : {}),
    };
  }

  return { inlineStyles, cascade };
}

/** Batched container-scoped read-only health audit JS expression (1 round-trip, at most 1 stylesheet scan across all targets). */
export function buildBatchHealthAuditExpression(
  targets: readonly { selector: string; maxChildren: number; matchedIndex?: number }[],
  relativeTo?: string,
  includeSelectorSources = false,
): string {
  return `(() => {
    const isElementVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return false;
      const cs = getComputedStyle(el);
      return cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity || "1") > 0;
    };
    const pickTarget = (selector, preferredIndex) => {
      let list = [];
      try { list = Array.from(document.querySelectorAll(selector)); } catch { return { el: null, matchCount: 0, matchedIndex: -1, visible: false }; }
      if (!list.length) return { el: null, matchCount: 0, matchedIndex: -1, visible: false };
      if (typeof preferredIndex === "number" && preferredIndex >= 0 && preferredIndex < list.length) {
        const chosen = list[preferredIndex];
        return { el: chosen, matchCount: list.length, matchedIndex: preferredIndex, visible: isElementVisible(chosen) };
      }
      for (let i = 0; i < list.length; i++) {
        if (isElementVisible(list[i])) return { el: list[i], matchCount: list.length, matchedIndex: i, visible: true };
      }
      return { el: list[0], matchCount: list.length, matchedIndex: 0, visible: false };
    };
    const relPicked = ${relativeTo ? `pickTarget(${JSON.stringify(relativeTo)})` : "null"};
    const relEl = relPicked ? relPicked.el : null;
    const relRect = relEl ? relEl.getBoundingClientRect() : null;
    const relativeToFound = ${relativeTo ? "Boolean(relEl)" : "true"};
    const cssPath = (el) => {
      if (!el || el.nodeType !== 1) return "";
      const tag = el.tagName.toLowerCase();
      if (el.id) return tag + "#" + el.id;
      const cls = typeof el.className === "string"
        ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).map((c) => "." + c).join("")
        : "";
      return tag + cls;
    };
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const targets = ${JSON.stringify(targets)};
    const resolvedRoots = targets.map((t) => pickTarget(t.selector, t.matchedIndex));

    // Single bounded stylesheet source scan shared across all matched roots in this batch.
    const selectorSourcesByIdx = targets.map(() => ({}));
    if (${includeSelectorSources ? "true" : "false"}) {
      try {
        const activeRoots = resolvedRoots.map((r, idx) => (r.el ? { el: r.el, idx } : null)).filter(Boolean);
        if (activeRoots.length) {
          const sheets = Array.from(document.styleSheets || []);
          let inspectedRules = 0;
          for (const sheet of sheets) {
            if (inspectedRules > 4000) break;
            const ownerNode = sheet.ownerNode;
            const href = sheet.href || (ownerNode && ownerNode.getAttribute && ownerNode.getAttribute("data-vega-ui-patch") ? "<live-patch:" + ownerNode.getAttribute("data-vega-ui-patch") + ">" : "<inline-style>");
            let rules;
            try { rules = sheet.cssRules; } catch { continue; }
            if (!rules) continue;
            const walkRules = (list) => {
              for (const rule of list) {
                if (++inspectedRules > 4000) return;
                if (rule.selectorText) {
                  const norm = rule.selectorText.replace(/\\s+/g, " ").trim();
                  for (const item of activeRoots) {
                    try {
                      if (item.el.matches(rule.selectorText)) selectorSourcesByIdx[item.idx][norm] = href;
                    } catch {}
                  }
                } else if (rule.cssRules) {
                  walkRules(rule.cssRules);
                }
              }
            };
            walkRules(rules);
          }
        }
      } catch {}
    }

    return targets.map((t, idx) => {
      const picked = resolvedRoots[idx];
      const root = picked.el;
      if (!root) return { found: false, matchCount: 0, relativeToFound };
      const r0 = root.getBoundingClientRect();
      const cs0 = getComputedStyle(root);
      const visible = picked.visible;

      // 1. Ancestor impact chain up to <html>
      const ancestors = [];
      let cur = root.parentElement;
      let depth = 0;
      while (cur && depth < 25) {
        const cs = getComputedStyle(cur);
        const flags = [];
        if (cs.transform && cs.transform !== "none") flags.push("transform:" + cs.transform);
        if (cs.zoom && cs.zoom !== "1" && cs.zoom !== "normal") flags.push("zoom:" + cs.zoom);
        if (cs.filter && cs.filter !== "none") flags.push("filter:" + cs.filter);
        if (cs.backdropFilter && cs.backdropFilter !== "none") flags.push("backdrop-filter:" + cs.backdropFilter);
        if (["hidden", "clip", "scroll", "auto"].includes(cs.overflow) || ["hidden", "clip"].includes(cs.overflowX) || ["hidden", "clip"].includes(cs.overflowY)) {
          flags.push("overflow:" + cs.overflowX + "/" + cs.overflowY);
        }
        if (cs.willChange && cs.willChange !== "auto") flags.push("will-change:" + cs.willChange);
        if (cs.contain && cs.contain !== "none") flags.push("contain:" + cs.contain);
        if (["fixed", "sticky", "absolute", "relative"].includes(cs.position) && (cs.zIndex !== "auto" || cs.position === "fixed" || cs.position === "sticky")) {
          flags.push("position:" + cs.position + (cs.zIndex !== "auto" ? "(z=" + cs.zIndex + ")" : ""));
        }
        if (parseFloat(cs.opacity || "1") < 1) flags.push("opacity:" + cs.opacity);
        if (flags.length) {
          const ar = cur.getBoundingClientRect();
          ancestors.push({
            selector: cssPath(cur),
            flags,
            rect: { x: Math.round(ar.left * 10) / 10, y: Math.round(ar.top * 10) / 10, width: Math.round(ar.width * 10) / 10, height: Math.round(ar.height * 10) / 10 },
          });
        }
        cur = cur.parentElement;
        depth++;
      }

      // 2. Bounded descendant scan for overflows, occlusions, and hard walls
      const occlusions = [];
      const overflows = [];
      const hardWalls = [];
      const checkOverflow = (el) => {
        if (overflows.length >= 20) return;
        const cs = getComputedStyle(el);
        const ox = el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0;
        const oy = el.scrollHeight > el.clientHeight + 2 && el.clientHeight > 0 && (cs.overflowY === "hidden" || cs.overflowY === "clip");
        if (ox || oy) {
          overflows.push({
            selector: cssPath(el),
            axis: ox && oy ? "both" : ox ? "x" : "y",
            scrollWidth: Math.round(el.scrollWidth),
            clientWidth: Math.round(el.clientWidth),
            scrollHeight: Math.round(el.scrollHeight),
            clientHeight: Math.round(el.clientHeight),
            overflowX: cs.overflowX,
            overflowY: cs.overflowY,
          });
        }
      };
      checkOverflow(root);

      const maxScan = Math.max(10, Math.min(120, (t.maxChildren || 40) * 2));
      const nodes = [root, ...Array.from(root.querySelectorAll("input, button, a, img, svg, [role], td, th, li, h1, h2, h3, h4, span, div")).slice(0, maxScan)];
      const seenOcc = new Set();
      let svgHardcodedCount = 0;
      let virtualizedRowCount = 0;
      let rootOcclusionSampled = false;
      let rootOcclusionSkipReason = "";
      let rootOccludedRatio = 0;
      let rootOccludedBy = undefined;

      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        if (i > 0) checkOverflow(el);
        const tag = el.tagName.toLowerCase();

        if (tag === "svg" && svgHardcodedCount < 3) {
          const painted = el.querySelectorAll("[fill], [stroke]");
          for (const p of painted) {
            const f = (p.getAttribute("fill") || "").trim();
            const s = (p.getAttribute("stroke") || "").trim();
            const isHardHex = (v) => /^#[0-9a-f]{3,8}$/i.test(v) || /^rgba?\\(/i.test(v);
            if (isHardHex(f) || isHardHex(s)) {
              svgHardcodedCount++;
              hardWalls.push({
                kind: "INLINE_SVG_COLOR",
                selector: cssPath(el),
                property: isHardHex(f) ? "fill" : "stroke",
                detail: "内联 SVG 硬编码颜色（" + (isHardHex(f) ? "fill=" + f : "stroke=" + s) + "），外层 CSS color 无法直接改色",
                recommendation: "建议将组件 SVG 改为 fill=currentColor 或暴露 CSS 变量，避免使用脆弱的 filter: brightness(0) invert(...) hack",
              });
              break;
            }
          }
        }

        if (el.style && el.style.height && el.style.position === "absolute" && (el.style.top || el.style.transform)) {
          virtualizedRowCount++;
        }

        if ((occlusions.length < 15 && ["input", "button", "a", "img", "svg"].includes(tag)) || i === 0) {
          const r = el.getBoundingClientRect();
          const vx0 = Math.max(0, r.left), vy0 = Math.max(0, r.top);
          const vx1 = Math.min(vw, r.right), vy1 = Math.min(vh, r.bottom);
          const inViewport = r.width >= 4 && r.height >= 4 && (vx1 - vx0) >= 2 && (vy1 - vy0) >= 2;
          if (!inViewport) {
            if (i === 0) rootOcclusionSkipReason = "目标元素当前位于视口外或可见采样尺寸不足，未执行真实遮挡采样";
          } else {
            const cx = (vx0 + vx1) / 2;
            const cy = (vy0 + vy1) / 2;
            const hit = document.elementFromPoint(cx, cy);
            if (!hit) {
              if (i === 0) rootOcclusionSkipReason = "elementFromPoint 未返回有效命中节点，遮挡状态未确认";
            } else {
              if (i === 0) rootOcclusionSampled = true;
              if (hit !== el && !el.contains(hit) && !hit.contains(el)) {
                const hr = hit.getBoundingClientRect();
                const ix0 = Math.max(r.left, hr.left), iy0 = Math.max(r.top, hr.top);
                const ix1 = Math.min(r.right, hr.right), iy1 = Math.min(r.bottom, hr.bottom);
                const inter = Math.max(0, ix1 - ix0) * Math.max(0, iy1 - iy0);
                const area = Math.max(1, r.width * r.height);
                const ratio = Math.min(1, inter / area);
                const roundedRatio = Math.round(ratio * 100) / 100;
                const coveredSelector = cssPath(hit);
                if (i === 0 && ratio >= 0.15) {
                  rootOccludedRatio = roundedRatio;
                  rootOccludedBy = coveredSelector;
                }
                const key = cssPath(el) + "<-" + coveredSelector;
                if (occlusions.length < 15 && ratio >= 0.15 && !seenOcc.has(key)) {
                  seenOcc.add(key);
                  occlusions.push({
                    selector: cssPath(el),
                    tag,
                    coveredBy: coveredSelector,
                    coveredByZIndex: getComputedStyle(hit).zIndex,
                    occludedRatio: roundedRatio,
                    rect: { x: Math.round(r.left * 10) / 10, y: Math.round(r.top * 10) / 10, width: Math.round(r.width * 10) / 10, height: Math.round(r.height * 10) / 10 },
                  });
                }
              }
            }
          }
        }
      }

      if (virtualizedRowCount >= 2) {
        hardWalls.push({
          kind: "VIRTUALIZED_LIST_INLINE",
          selector: cssPath(root),
          property: "height",
          detail: "检测到 " + virtualizedRowCount + " 个带内联 position:absolute + height/top 的虚拟列表项（如 react-window），外层 CSS 改行高会导致重叠或截断",
          recommendation: "须在组件层修改 itemHeight / itemSize 属性（或暴露 prop），勿用纯外层 CSS 强改虚拟列表行高",
        });
      }

      if (root.parentElement === document.body) {
        hardWalls.push({
          kind: "BODY_PORTAL_OVERLAY",
          selector: cssPath(root),
          detail: "目标元素直接挂载在 document.body 下（Portal 浮层），组件局部作用域 SCSS 选择器无法命中",
          recommendation: "需确认浮层是否提供 popupClassName / getPopupContainer，避免给 body 挂全局类污染其他页面",
        });
      }

      const rootOvf = {
        overflowX: { overflow: root.scrollWidth > root.clientWidth + 1 && root.clientWidth > 0, scrollWidth: Math.round(root.scrollWidth), clientWidth: Math.round(root.clientWidth) },
        overflowY: { overflow: root.scrollHeight > root.clientHeight + 2 && root.clientHeight > 0 && (cs0.overflowY === "hidden" || cs0.overflowY === "clip"), scrollHeight: Math.round(root.scrollHeight), clientHeight: Math.round(root.clientHeight) },
      };

      return {
        found: true,
        matchCount: picked.matchCount,
        matchedIndex: picked.matchedIndex,
        visible,
        relativeToFound,
        rect: { x: Math.round(r0.left * 10) / 10, y: Math.round(r0.top * 10) / 10, width: Math.round(r0.width * 10) / 10, height: Math.round(r0.height * 10) / 10 },
        ...(relRect ? { relativeRect: { x: Math.round((r0.left - relRect.left) * 10) / 10, y: Math.round((r0.top - relRect.top) * 10) / 10, width: Math.round(r0.width * 10) / 10, height: Math.round(r0.height * 10) / 10 } } : {}),
        ...(rootOcclusionSampled ? { rootOccludedRatio } : {}),
        ...(rootOccludedBy ? { rootOccludedBy } : {}),
        ...(rootOcclusionSkipReason ? { rootOcclusionUnverified: rootOcclusionSkipReason } : {}),
        ...rootOvf,
        selectorSources: selectorSourcesByIdx[idx],
        healthAudit: { occlusions, overflows, ancestors, hardWalls },
      };
    });
  })()`;
}

export type InspectStylesResult = {
  tabTag: string;
  selector: string;
  found: boolean;
  matchCount: number;
  matchedIndex?: number;
  visible: boolean;
  rect?: { x: number; y: number; width: number; height: number };
  relativeRect?: { x: number; y: number; width: number; height: number };
  relativeToFound?: boolean;
  boxModel?: {
    content?: { x: number; y: number; width: number; height: number };
    padding?: { x: number; y: number; width: number; height: number };
    border?: { x: number; y: number; width: number; height: number };
    margin?: { x: number; y: number; width: number; height: number };
  };
  computedStyles: Record<string, string>;
  inlineStyles: Record<string, string>;
  inlineBlockedProperties: string[];
  cascade?: Record<string, CascadeRuleAttribution>;
  rootOccludedRatio?: number;
  rootOccludedBy?: string;
  rootOcclusionUnverified?: string;
  rootOverflowX?: { overflow: boolean; scrollWidth: number; clientWidth: number };
  rootOverflowY?: { overflow: boolean; scrollHeight: number; clientHeight: number };
  healthAudit?: LayoutHealthAudit;
  healthSummary: {
    pass: boolean;
    occlusionCount: number;
    overflowCount: number;
    hardWallCount: number;
    ancestorRiskCount: number;
  };
};

export type InspectStylesBatchResult = {
  tabTag: string;
  items: InspectStylesResult[];
};

type InspectTarget = {
  selector: string;
  properties: string[];
  includeCascade: boolean;
  includeHealthAudit: boolean;
  maxChildren: number;
};

/** Zero-CDP-domain lightweight batch probe (1 Runtime.evaluate round-trip, visible-first matching, full CSSOM shorthands). */
function buildLightStyleProbeExpression(
  targets: readonly { selector: string; properties: readonly string[] }[],
  relativeTo?: string,
): string {
  return `(() => {
    const isElementVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return false;
      const cs = getComputedStyle(el);
      return cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity || "1") > 0;
    };
    const pickTarget = (selector) => {
      let list = [];
      try { list = Array.from(document.querySelectorAll(selector)); } catch { return { el: null, matchCount: 0, matchedIndex: -1, visible: false }; }
      if (!list.length) return { el: null, matchCount: 0, matchedIndex: -1, visible: false };
      for (let i = 0; i < list.length; i++) {
        if (isElementVisible(list[i])) return { el: list[i], matchCount: list.length, matchedIndex: i, visible: true };
      }
      return { el: list[0], matchCount: list.length, matchedIndex: 0, visible: false };
    };
    const relPicked = ${relativeTo ? `pickTarget(${JSON.stringify(relativeTo)})` : "null"};
    const relEl = relPicked ? relPicked.el : null;
    const relRect = relEl ? relEl.getBoundingClientRect() : null;
    const relativeToFound = ${relativeTo ? "Boolean(relEl)" : "true"};
    const round1 = (v) => Math.round(v * 10) / 10;
    const num = (v) => { const n = parseFloat(v || "0"); return Number.isFinite(n) ? n : 0; };
    const targets = ${JSON.stringify(targets)};
    return targets.map((t) => {
      const picked = pickTarget(t.selector);
      const el = picked.el;
      if (!el) return { found: false, matchCount: 0, relativeToFound };
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const computedStyles = {};
      for (const prop of t.properties) {
        const v = cs.getPropertyValue(prop);
        if (v !== undefined && v !== null) computedStyles[prop] = String(v).trim();
      }
      const inlineStyles = {};
      if (el.style) {
        for (let i = 0; i < el.style.length; i++) {
          const name = String(el.style[i] || "").toLowerCase();
          if (name) inlineStyles[name] = String(el.style.getPropertyValue(name) || "").trim();
        }
      }
      const bl = num(cs.borderLeftWidth), br = num(cs.borderRightWidth), bt = num(cs.borderTopWidth), bb = num(cs.borderBottomWidth);
      const pl = num(cs.paddingLeft), pr = num(cs.paddingRight), pt = num(cs.paddingTop), pb = num(cs.paddingBottom);
      const ml = num(cs.marginLeft), mr = num(cs.marginRight), mt = num(cs.marginTop), mb = num(cs.marginBottom);
      const rect = { x: round1(r.left), y: round1(r.top), width: round1(r.width), height: round1(r.height) };
      const border = rect;
      const padding = { x: round1(r.left + bl), y: round1(r.top + bt), width: round1(Math.max(0, r.width - bl - br)), height: round1(Math.max(0, r.height - bt - bb)) };
      const content = { x: round1(r.left + bl + pl), y: round1(r.top + bt + pt), width: round1(Math.max(0, r.width - bl - br - pl - pr)), height: round1(Math.max(0, r.height - bt - bb - pt - pb)) };
      const margin = { x: round1(r.left - ml), y: round1(r.top - mt), width: round1(r.width + ml + mr), height: round1(r.height + mt + mb) };
      return {
        found: true,
        matchCount: picked.matchCount,
        matchedIndex: picked.matchedIndex,
        visible: picked.visible,
        relativeToFound,
        rect,
        ...(relRect ? { relativeRect: { x: round1(r.left - relRect.left), y: round1(r.top - relRect.top), width: round1(r.width), height: round1(r.height) } } : {}),
        boxModel: { content, padding, border, margin },
        computedStyles,
        inlineStyles,
      };
    });
  })()`;
}

function emptyInspectResult(tabTag: string, selector: string, relativeToFound?: boolean): InspectStylesResult {
  return {
    tabTag,
    selector,
    found: false,
    matchCount: 0,
    visible: false,
    ...(relativeToFound !== undefined ? { relativeToFound } : {}),
    computedStyles: {},
    inlineStyles: {},
    inlineBlockedProperties: [],
    healthSummary: { pass: false, occlusionCount: 0, overflowCount: 0, hardWallCount: 0, ancestorRiskCount: 0 },
  };
}

function isInlineValueOverridden(inlineVal: string, computedVal: string | undefined): boolean {
  if (!computedVal) return false;
  const normIn = inlineVal.replace(/\s+/g, " ").trim().toLowerCase();
  const normComp = computedVal.replace(/\s+/g, " ").trim().toLowerCase();
  if (normIn === normComp) return false;
  const inColor = parseCssColor(normIn);
  const compColor = parseCssColor(normComp);
  if (inColor && compColor) {
    return (
      Math.max(Math.abs(inColor.r - compColor.r), Math.abs(inColor.g - compColor.g), Math.abs(inColor.b - compColor.b)) > 2 ||
      Math.abs(inColor.a - compColor.a) > 0.04
    );
  }
  const inNum = parseFloat(normIn);
  const compNum = parseFloat(normComp);
  if (/^-?\d+(?:\.\d+)?(?:px)?$/.test(normIn) && /^-?\d+(?:\.\d+)?(?:px)?$/.test(normComp) && Number.isFinite(inNum) && Number.isFinite(compNum)) {
    return Math.abs(inNum - compNum) > 0.5;
  }
  return true;
}

/** Shared batch inspector: uses zero-domain lightweight probe when cascade is off, or single shared DOM+CSS session with CSSOM measurement & guaranteed cleanup when cascade is on. */
async function inspectTargets(
  chrome: Chrome,
  tabTag: string,
  targets: readonly InspectTarget[],
  opts: { relativeTo?: string; hasActiveCdpPatch?: boolean },
  signal: AbortSignal,
): Promise<InspectStylesResult[]> {
  const needCascade = targets.some((t) => t.includeCascade);
  const needHealthAudit = targets.some((t) => t.includeHealthAudit);
  const relativeTo = opts.relativeTo;

  const runBatchHealthAudit = async (
    matchedIndices: readonly (number | undefined)[],
    collectSources: boolean,
  ): Promise<{ audits?: any[]; skippedReason?: string }> => {
    if (!needHealthAudit) return {};
    try {
      const raw = await evalBounded<any>(
        chrome,
        tabTag,
        buildBatchHealthAuditExpression(
          targets.map((t, idx) => ({ selector: t.selector, maxChildren: t.maxChildren, matchedIndex: matchedIndices[idx] })),
          relativeTo,
          collectSources,
        ),
        signal,
        Math.min(10000, 3500 + targets.length * 120),
      );
      if (Array.isArray(raw)) return { audits: raw };
      if (raw && typeof raw === "object") return { audits: targets.map(() => raw) };
      return {};
    } catch (e: any) {
      return {
        skippedReason: String(e?.message || "主线程繁忙，已跳过动态布局体检（基础计算样式已返回）"),
      };
    }
  };

  // Fast path: when no target asks for CDP cascade attribution, avoid DOM.enable/CSS.enable completely!
  if (!needCascade) {
    let probes: any[];
    try {
      probes = await evalBounded<any[]>(
        chrome,
        tabTag,
        buildLightStyleProbeExpression(targets.map((t) => ({ selector: t.selector, properties: t.properties })), relativeTo),
        signal,
        4000,
      );
    } catch (err) {
      throw enhanceCdpTimeoutError(err, "轻量样式测量失败");
    }

    const matchedIndices = targets.map((_, i) => {
      const p = Array.isArray(probes) ? probes[i] : undefined;
      return typeof p?.matchedIndex === "number" ? p.matchedIndex : undefined;
    });
    const { audits, skippedReason } = await runBatchHealthAudit(matchedIndices, false);

    const results: InspectStylesResult[] = [];
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      const base = Array.isArray(probes) ? probes[i] : undefined;
      const relFound = typeof base?.relativeToFound === "boolean"
        ? base.relativeToFound
        : relativeTo
          ? Boolean(base?.relativeRect)
          : true;
      if (!base?.found) {
        results.push(emptyInspectResult(tabTag, target.selector, relFound));
        continue;
      }
      const computedStyles: Record<string, string> = base.computedStyles || {};
      const inlineStyles: Record<string, string> = base.inlineStyles || {};
      const inlineBlockedProperties = target.properties.filter(
        (p) => p in inlineStyles && !isInlineValueOverridden(inlineStyles[p], computedStyles[p]),
      );
      let healthAudit: LayoutHealthAudit = { occlusions: [], overflows: [], ancestors: [], hardWalls: [] };
      let matchCount = Number(base.matchCount) || 1;
      const matchedIndex = typeof base.matchedIndex === "number" ? base.matchedIndex : undefined;
      let visible = Boolean(base.visible);
      let rect = base.rect;
      let relativeRect = base.relativeRect;
      let rootOccludedRatio: number | undefined;
      let rootOccludedBy: string | undefined;
      let rootOcclusionUnverified: string | undefined;
      let rootOverflowX: { overflow: boolean; scrollWidth: number; clientWidth: number } | undefined;
      let rootOverflowY: { overflow: boolean; scrollHeight: number; clientHeight: number } | undefined;

      if (target.includeHealthAudit) {
        if (skippedReason) {
          healthAudit.skippedReason = skippedReason;
        } else {
          const audit = audits?.[i];
          if (audit?.found) {
            matchCount = Number(audit.matchCount) || matchCount;
            visible = Boolean(audit.visible);
            if (audit.rect) rect = audit.rect;
            if (audit.relativeRect) relativeRect = audit.relativeRect;
            if (typeof audit.rootOccludedRatio === "number") rootOccludedRatio = audit.rootOccludedRatio;
            if (typeof audit.rootOccludedBy === "string") rootOccludedBy = audit.rootOccludedBy;
            if (typeof audit.rootOcclusionUnverified === "string") rootOcclusionUnverified = audit.rootOcclusionUnverified;
            if (audit.overflowX) rootOverflowX = audit.overflowX;
            if (audit.overflowY) rootOverflowY = audit.overflowY;
            if (audit.healthAudit) healthAudit = audit.healthAudit;
          }
        }
      }

      for (const prop of inlineBlockedProperties) {
        if (["width", "height", "top", "left", "transform", "color", "background-color", "font-size", "line-height"].includes(prop)) {
          healthAudit.hardWalls.push({
            kind: "INLINE_STYLE_BLOCKED",
            selector: target.selector,
            property: prop,
            detail: `内联样式写死 ${prop}: ${inlineStyles[prop]}（高于普通外层 CSS 选择器）`,
            recommendation: "核实是否为 JS/组件内联写死；若外层无法覆盖或覆盖风险高，建议改组件 props / 暴露 CSS 变量",
          });
        }
      }

      const healthSummary = {
        pass: healthAudit.occlusions.length === 0 && healthAudit.overflows.length === 0 && !healthAudit.skippedReason,
        occlusionCount: healthAudit.occlusions.length,
        overflowCount: healthAudit.overflows.length,
        hardWallCount: healthAudit.hardWalls.length,
        ancestorRiskCount: healthAudit.ancestors.length,
      };

      results.push({
        tabTag,
        selector: target.selector,
        found: true,
        matchCount,
        ...(matchedIndex !== undefined && (matchCount > 1 || matchedIndex > 0) ? { matchedIndex } : {}),
        visible,
        relativeToFound: relFound,
        ...(rect ? { rect } : {}),
        ...(relativeRect ? { relativeRect } : {}),
        ...(base.boxModel ? { boxModel: base.boxModel } : {}),
        computedStyles,
        inlineStyles,
        inlineBlockedProperties,
        ...(rootOccludedRatio !== undefined ? { rootOccludedRatio } : {}),
        ...(rootOccludedBy ? { rootOccludedBy } : {}),
        ...(rootOcclusionUnverified ? { rootOcclusionUnverified } : {}),
        ...(rootOverflowX ? { rootOverflowX } : {}),
        ...(rootOverflowY ? { rootOverflowY } : {}),
        ...(target.includeHealthAudit ? { healthAudit } : {}),
        healthSummary,
      });
    }
    return results;
  }

  // Cascade path: enable DOM + CSS ONCE, collect unified CSSOM computed values & batch health audit, then fetch CDP matched rules on exact matched nodes.
  let domEnabled = false;
  let cssEnabled = false;
  let timedOut = false;
  try {
    await enableCdpDomain(chrome, tabTag, "DOM.enable", signal);
    domEnabled = true;
    await enableCdpDomain(chrome, tabTag, "CSS.enable", signal);
    cssEnabled = true;

    let doc: any;
    try {
      doc = await chrome.cdp(tabTag, "DOM.getDocument", { depth: 0, pierce: false }, undefined, signal);
    } catch (err) {
      throw enhanceCdpTimeoutError(err, "DOM.getDocument");
    }
    const rootNodeId = Number(doc?.root?.nodeId || 0);
    assert(rootNodeId > 0, "无法获取页面 DOM 根节点");

    // Collect authoritative CSSOM computedStyles (including shorthands) + visible-first matchedIndex + viewport rects in 1 round-trip when Runtime.evaluate is available.
    let cssomProbes: any[] | undefined;
    try {
      const rawProbes = await evalBounded<any>(
        chrome,
        tabTag,
        buildLightStyleProbeExpression(targets.map((t) => ({ selector: t.selector, properties: t.properties })), relativeTo),
        signal,
        4000,
      );
      if (Array.isArray(rawProbes)) cssomProbes = rawProbes;
    } catch {
      cssomProbes = undefined;
    }

    const matchedIndices = targets.map((_, i) => {
      const p = cssomProbes?.[i];
      return typeof p?.matchedIndex === "number" ? p.matchedIndex : undefined;
    });
    const { audits, skippedReason } = await runBatchHealthAudit(matchedIndices, true);

    // Fallback viewport scroll offset & relativeTo rect when Runtime.evaluate is mocked/unavailable.
    let scrollX = 0;
    let scrollY = 0;
    if (!cssomProbes) {
      const metrics = await chrome.cdp(tabTag, "Page.getLayoutMetrics", {}, undefined, signal).catch(() => undefined);
      const vp = metrics?.cssVisualViewport || metrics?.visualViewport || metrics?.cssLayoutViewport || metrics?.layoutViewport || {};
      scrollX = Number(vp.pageX ?? 0) || 0;
      scrollY = Number(vp.pageY ?? 0) || 0;
    }

    let relBorderRect: { x: number; y: number; width: number; height: number } | undefined;
    let cdpRelFound = true;
    if (relativeTo && !cssomProbes) {
      const { nodeIds: relIds } = await cdpQueryNodes(chrome, tabTag, relativeTo, signal, { skipEnable: true, rootNodeId }).catch((err) => {
        if (signal.aborted || isCdpTimeoutError(err)) throw enhanceCdpTimeoutError(err, "DOM.querySelector");
        return { rootNodeId, nodeIds: [] as number[] };
      });
      cdpRelFound = relIds.length > 0;
      for (const relId of relIds.slice(0, 30)) {
        const relBoxRes = await chrome.cdp(tabTag, "DOM.getBoxModel", { nodeId: relId }, undefined, signal).catch((err) => {
          if (signal.aborted || isCdpTimeoutError(err)) throw enhanceCdpTimeoutError(err, "DOM.getBoxModel");
          return undefined;
        });
        const candidateRect = quadToRect(relBoxRes?.model?.border || relBoxRes?.model?.content);
        if (candidateRect && (relIds.length === 1 || (candidateRect.width > 0 && candidateRect.height > 0))) {
          relBorderRect = candidateRect;
          break;
        }
      }
    }

    const toViewportRect = (r: { x: number; y: number; width: number; height: number } | undefined) =>
      r
        ? {
            x: Math.round((r.x - scrollX) * 10) / 10,
            y: Math.round((r.y - scrollY) * 10) / 10,
            width: r.width,
            height: r.height,
          }
        : undefined;

    const results: InspectStylesResult[] = [];
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      const probe = cssomProbes?.[i];
      const audit = !skippedReason ? audits?.[i] : undefined;
      const relFound = typeof probe?.relativeToFound === "boolean"
        ? probe.relativeToFound
        : typeof audit?.relativeToFound === "boolean"
          ? audit.relativeToFound
          : relativeTo
            ? cdpRelFound
            : true;

      let nodeIds: number[] = [];
      try {
        ({ nodeIds } = await cdpQueryNodes(chrome, tabTag, target.selector, signal, { skipEnable: true, rootNodeId }));
      } catch (err) {
        if (signal.aborted || isCdpTimeoutError(err)) throw enhanceCdpTimeoutError(err, "DOM.querySelector");
        nodeIds = [];
      }

      let preferredIdx = typeof probe?.matchedIndex === "number" && probe.matchedIndex >= 0
        ? probe.matchedIndex
        : typeof audit?.matchedIndex === "number" && audit.matchedIndex >= 0
          ? audit.matchedIndex
          : -1;
      let preBoxRes: any;
      if (preferredIdx < 0 && nodeIds.length > 1) {
        const cap = Math.min(nodeIds.length, 30);
        for (let k = 0; k < cap; k++) {
          const candBox = await chrome.cdp(tabTag, "DOM.getBoxModel", { nodeId: nodeIds[k] }, undefined, signal).catch((err) => {
            if (signal.aborted || isCdpTimeoutError(err)) throw enhanceCdpTimeoutError(err, "DOM.getBoxModel");
            return undefined;
          });
          const candRect = quadToRect(candBox?.model?.border || candBox?.model?.content);
          if (candRect && candRect.width > 0 && candRect.height > 0) {
            preferredIdx = k;
            preBoxRes = candBox;
            break;
          }
        }
      }
      if (preferredIdx < 0) preferredIdx = 0;
      const nodeId = nodeIds[preferredIdx] || nodeIds[0] || 0;
      if (!nodeId && !probe?.found) {
        results.push(emptyInspectResult(tabTag, target.selector, relFound));
        continue;
      }

      const [boxRes, compRes, matchedRes] = nodeId
        ? await Promise.all([
            preBoxRes
              ? Promise.resolve(preBoxRes)
              : chrome.cdp(tabTag, "DOM.getBoxModel", { nodeId }, undefined, signal).catch((err) => {
                  if (signal.aborted || isCdpTimeoutError(err)) throw enhanceCdpTimeoutError(err, "DOM.getBoxModel");
                  return undefined;
                }),
            probe?.computedStyles
              ? Promise.resolve(undefined)
              : chrome.cdp(tabTag, "CSS.getComputedStyleForNode", { nodeId }, undefined, signal).catch((err) => {
                  if (signal.aborted || isCdpTimeoutError(err)) throw enhanceCdpTimeoutError(err, "CSS.getComputedStyleForNode");
                  return undefined;
                }),
            target.includeCascade
              ? chrome.cdp(tabTag, "CSS.getMatchedStylesForNode", { nodeId }, undefined, signal).catch((err) => {
                  if (signal.aborted || isCdpTimeoutError(err)) throw enhanceCdpTimeoutError(err, "CSS.getMatchedStylesForNode");
                  return undefined;
                })
              : Promise.resolve(undefined),
          ])
        : [undefined, undefined, undefined];

      const allComputed: Record<string, string> = {};
      for (const row of compRes?.computedStyle || []) {
        if (row?.name) allComputed[String(row.name).toLowerCase()] = String(row.value ?? "");
      }
      if (probe?.computedStyles && typeof probe.computedStyles === "object") {
        for (const [k, v] of Object.entries(probe.computedStyles)) {
          if (typeof v === "string" && v) allComputed[k.toLowerCase()] = v;
        }
      }
      const computedStyles: Record<string, string> = {};
      for (const prop of target.properties) {
        if (prop in allComputed && allComputed[prop] !== "") computedStyles[prop] = allComputed[prop];
      }

      const styleSheetUrls = new Map<string, string>();
      for (const match of matchedRes?.matchedCSSRules || []) {
        const sid = match?.rule?.styleSheetId ? String(match.rule.styleSheetId) : "";
        const url = match?.rule?.origin === "inspector" ? "<live-patch>" : undefined;
        if (sid && url) styleSheetUrls.set(sid, url);
      }

      const { inlineStyles: cdpInline, cascade } = buildCascadeAttribution(matchedRes, allComputed, target.properties, styleSheetUrls);
      const inlineStyles = Object.keys(cdpInline).length ? cdpInline : (probe?.inlineStyles || {});
      const inlineBlockedProperties = target.includeCascade
        ? Object.values(cascade)
            .filter((c) => c.blockedByInline)
            .map((c) => c.property)
        : target.properties.filter((p) => p in inlineStyles && !isInlineValueOverridden(inlineStyles[p], computedStyles[p]));

      const rawBorderRect = quadToRect(boxRes?.model?.border || boxRes?.model?.content);
      const vpBorderRect = toViewportRect(rawBorderRect);
      const cdpRelativeRect =
        rawBorderRect && relBorderRect
          ? {
              x: Math.round((rawBorderRect.x - relBorderRect.x) * 10) / 10,
              y: Math.round((rawBorderRect.y - relBorderRect.y) * 10) / 10,
              width: rawBorderRect.width,
              height: rawBorderRect.height,
            }
          : undefined;

      let healthAudit: LayoutHealthAudit = { occlusions: [], overflows: [], ancestors: [], hardWalls: [] };
      let matchCount = Number(probe?.matchCount ?? nodeIds.length) || 1;
      let visible = typeof probe?.visible === "boolean"
        ? probe.visible
        : Boolean(rawBorderRect && rawBorderRect.width > 0 && rawBorderRect.height > 0 && allComputed.display !== "none" && allComputed.visibility !== "hidden");
      let rect = probe?.rect || vpBorderRect;
      let relativeRect = probe?.relativeRect || cdpRelativeRect;
      let rootOccludedRatio: number | undefined;
      let rootOccludedBy: string | undefined;
      let rootOcclusionUnverified: string | undefined;
      let rootOverflowX: { overflow: boolean; scrollWidth: number; clientWidth: number } | undefined;
      let rootOverflowY: { overflow: boolean; scrollHeight: number; clientHeight: number } | undefined;

      if (target.includeHealthAudit) {
        if (skippedReason) {
          healthAudit.skippedReason = skippedReason;
        } else if (audit?.found) {
          matchCount = Number(audit.matchCount) || matchCount;
          visible = Boolean(audit.visible);
          if (audit.rect) rect = audit.rect;
          if (audit.relativeRect) relativeRect = audit.relativeRect;
          if (typeof audit.rootOccludedRatio === "number") rootOccludedRatio = audit.rootOccludedRatio;
          if (typeof audit.rootOccludedBy === "string") rootOccludedBy = audit.rootOccludedBy;
          if (typeof audit.rootOcclusionUnverified === "string") rootOcclusionUnverified = audit.rootOcclusionUnverified;
          if (audit.overflowX) rootOverflowX = audit.overflowX;
          if (audit.overflowY) rootOverflowY = audit.overflowY;
          if (audit.healthAudit) healthAudit = audit.healthAudit;
          if (audit.selectorSources && typeof audit.selectorSources === "object") {
            for (const attr of Object.values(cascade)) {
              if (!attr.sourceUrl && attr.winnerSource === "author" && attr.selector) {
                const norm = attr.selector.replace(/\s+/g, " ").trim();
                const found = audit.selectorSources[norm];
                if (typeof found === "string" && found) attr.sourceUrl = found;
              }
            }
          }
        }
      }

      for (const prop of inlineBlockedProperties) {
        if (["width", "height", "top", "left", "transform", "color", "background-color", "font-size", "line-height"].includes(prop)) {
          healthAudit.hardWalls.push({
            kind: "INLINE_STYLE_BLOCKED",
            selector: target.selector,
            property: prop,
            detail: `CDP 级联归因发现内联样式写死 ${prop}: ${inlineStyles[prop]}（高于普通外层 CSS 选择器）`,
            recommendation: "核实是否为 JS/组件内联写死；若外层无法覆盖或覆盖风险高，建议改组件 props / 暴露 CSS 变量",
          });
        }
      }

      const healthSummary = {
        pass: healthAudit.occlusions.length === 0 && healthAudit.overflows.length === 0 && !healthAudit.skippedReason,
        occlusionCount: healthAudit.occlusions.length,
        overflowCount: healthAudit.overflows.length,
        hardWallCount: healthAudit.hardWalls.length,
        ancestorRiskCount: healthAudit.ancestors.length,
      };

      const boxModel = probe?.boxModel || (boxRes?.model
        ? {
            content: toViewportRect(quadToRect(boxRes.model.content)),
            padding: toViewportRect(quadToRect(boxRes.model.padding)),
            border: toViewportRect(quadToRect(boxRes.model.border)),
            margin: toViewportRect(quadToRect(boxRes.model.margin)),
          }
        : undefined);

      results.push({
        tabTag,
        selector: target.selector,
        found: true,
        matchCount,
        ...(preferredIdx > 0 || matchCount > 1 ? { matchedIndex: preferredIdx } : {}),
        visible,
        relativeToFound: relFound,
        ...(rect ? { rect } : {}),
        ...(relativeRect ? { relativeRect } : {}),
        ...(boxModel ? { boxModel } : {}),
        computedStyles,
        inlineStyles,
        inlineBlockedProperties,
        ...(target.includeCascade ? { cascade } : {}),
        ...(rootOccludedRatio !== undefined ? { rootOccludedRatio } : {}),
        ...(rootOccludedBy ? { rootOccludedBy } : {}),
        ...(rootOcclusionUnverified ? { rootOcclusionUnverified } : {}),
        ...(rootOverflowX ? { rootOverflowX } : {}),
        ...(rootOverflowY ? { rootOverflowY } : {}),
        ...(target.includeHealthAudit ? { healthAudit } : {}),
        healthSummary,
      });
    }
    return results;
  } catch (err) {
    if (isCdpTimeoutError(err)) timedOut = true;
    throw err;
  } finally {
    await cleanupCdpDomains(
      chrome,
      tabTag,
      { css: cssEnabled, dom: domEnabled, skip: timedOut, preserveCssForPatch: !!opts.hasActiveCdpPatch },
      signal,
    );
  }
}

export async function inspectStyles(
  chrome: Chrome,
  session: Session,
  args: Obj,
  signal: AbortSignal,
  hooks?: TabHooks,
  opts?: { hasActiveCdpPatch?: (tabTag: string) => boolean },
): Promise<(InspectStylesResult | InspectStylesBatchResult) & { pageUrl: string }> {
  const rawSelectors = Array.isArray(args.selectors)
    ? args.selectors.map((s: unknown) => String(s || "").trim()).filter(Boolean)
    : [];
  const singleSelector = typeof args.selector === "string" ? args.selector.trim() : "";
  const isBatch = rawSelectors.length > 0;
  const selectorList = isBatch ? rawSelectors.slice(0, 20) : singleSelector ? [singleSelector] : [];
  assert(selectorList.length > 0, "selector 或 selectors 不能为空");

  const relativeTo = typeof args.relativeTo === "string" && args.relativeTo.trim() ? args.relativeTo.trim() : undefined;
  // Default includeCascade to false for multi-selector batches to avoid DOM/CSS domain storms on heavy pages;
  // single-element inspection keeps deep cascade attribution enabled by default (explicit boolean always honored).
  const includeCascade = args.includeCascade !== undefined ? Boolean(args.includeCascade) : !isBatch;
  const includeHealthAudit = args.includeHealthAudit !== false;
  const maxChildren = Math.max(1, Math.min(100, Math.round(Number(args.maxChildren ?? 40) || 40)));
  const properties: string[] = Array.isArray(args.properties) && args.properties.length
    ? [...new Set(args.properties.map((p: unknown) => toKebabCase(String(p || ""))))]
    : [...DEFAULT_INSPECT_PROPERTIES];

  const tab = await resolveUiTab(chrome, session.id, args.tab, signal, hooks);
  const targets: InspectTarget[] = selectorList.map((selector) => ({
    selector,
    properties,
    includeCascade,
    includeHealthAudit,
    maxChildren,
  }));
  const items = await withUiTab(chrome, tab.tabTag, signal, () => inspectTargets(
    chrome,
    tab.tabTag,
    targets,
    { relativeTo, hasActiveCdpPatch: !!opts?.hasActiveCdpPatch?.(tab.tabTag) },
    signal,
  ));
  return { ...(isBatch ? { tabTag: tab.tabTag, items } : items[0]), pageUrl: tab.url };
}

// ---------- P2: ui_spec_check (Figma -> Spec JSON assertions + Pre-flight hard-wall scan) ----------

export async function runSpecCheck(
  chrome: Chrome,
  session: Session,
  args: Obj,
  signal: AbortSignal,
  hooks?: TabHooks,
  opts?: { hasActiveCdpPatch?: (tabTag: string) => boolean },
): Promise<SpecEvaluationResult & { pageUrl: string; tabTag: string; spec: DesignSpec; figmaWarnings?: string[] }> {
  const mode = args.mode === "preflight" ? "preflight" : "assert";
  let spec: DesignSpec;
  let figmaWarnings: string[] = [];

  if (args.spec && typeof args.spec === "object") {
    spec = args.spec as DesignSpec;
    assert(Array.isArray(spec.items) && spec.items.length > 0, "spec.items 必须为非空数组");
  } else if (args.figmaNodes && typeof args.figmaNodes === "object") {
    const parsed = parseFigmaToDesignSpec(args.figmaNodes as Obj, {
      selectorMap: args.selectorMap && typeof args.selectorMap === "object" ? (args.selectorMap as Record<string, string>) : undefined,
      rootSelector: typeof args.rootSelector === "string" ? args.rootSelector : undefined,
      tolerancePx: typeof args.tolerancePx === "number" ? args.tolerancePx : undefined,
    });
    spec = parsed.spec;
    figmaWarnings = parsed.warnings;
    assert(spec.items.length > 0, figmaWarnings[0] || "未通过 selectorMap 匹配到任何可校验的 Figma 节点");
  } else {
    assert(false, "ui_spec_check 需要提供 spec（结构化设计契约 JSON）或 figmaNodes（Figma 节点树 JSON）");
  }

  // Validate unique item IDs upfront at external input boundary before hitting CDP.
  const seenSpecIds = new Set<string>();
  for (const item of spec.items) {
    const itemId = typeof item?.id === "string" ? item.id.trim() : "";
    assert(itemId, "spec.items 中的 item.id 不能为空");
    assert(!seenSpecIds.has(itemId), `spec.items 中存在重复的 item.id: "${itemId}"`);
    seenSpecIds.add(itemId);
  }

  const rootSelector = typeof args.rootSelector === "string" && args.rootSelector.trim()
    ? args.rootSelector.trim()
    : spec.rootSelector;
  const tab = await resolveUiTab(chrome, session.id, args.tab, signal, hooks);

  const specItems = spec.items.slice(0, 40);
  const targets: InspectTarget[] = specItems.map((item) => ({
    selector: item.selector,
    properties: [
      ...new Set([
        ...Object.keys(item.styles || {}).map(toKebabCase),
        "display",
        "visibility",
        "opacity",
        "width",
        "height",
        "overflow-x",
        "overflow-y",
      ]),
    ],
    includeCascade: mode === "preflight" || Boolean(item.box) || Boolean(item.styles && Object.keys(item.styles).length > 0),
    includeHealthAudit: true,
    maxChildren: 20,
  }));

  const inspectedList = await withUiTab(chrome, tab.tabTag, signal, () => inspectTargets(
    chrome,
    tab.tabTag,
    targets,
    { relativeTo: rootSelector, hasActiveCdpPatch: !!opts?.hasActiveCdpPatch?.(tab.tabTag) },
    signal,
  ));

  const observed = new Map<string, ObservedElementSpecData>();
  for (let i = 0; i < specItems.length; i++) {
    const item = specItems[i];
    const inspected = inspectedList[i];
    const cascadeWinners: ObservedElementSpecData["cascadeWinners"] = {};
    for (const [k, v] of Object.entries(inspected.cascade || {})) {
      cascadeWinners[k] = {
        source: v.winnerSource,
        selector: v.selector,
        important: v.important,
        blockedByInline: v.blockedByInline,
        sourceUrl: v.sourceUrl,
      };
    }

    observed.set(item.id, {
      found: inspected.found,
      matchCount: inspected.matchCount,
      matchedIndex: inspected.matchedIndex,
      rect: inspected.rect,
      relativeRect: inspected.relativeRect,
      relativeToFound: inspected.relativeToFound,
      computedStyles: inspected.computedStyles,
      inlineStyles: inspected.inlineStyles,
      cascadeWinners,
      visible: inspected.visible,
      occludedRatio: inspected.rootOccludedRatio,
      occludedBy: inspected.rootOccludedBy,
      occlusionUnverifiedReason: inspected.rootOcclusionUnverified,
      overflowX: inspected.rootOverflowX,
      overflowY: inspected.rootOverflowY,
      healthAuditSkipped: inspected.healthAudit?.skippedReason,
      hardWalls: inspected.healthAudit?.hardWalls,
    });
  }

  const evaluated = evaluateDesignSpec(spec, observed, { mode, figmaWarnings, rootSelector });
  return {
    tabTag: tab.tabTag,
    pageUrl: tab.url,
    spec,
    ...(figmaWarnings.length ? { figmaWarnings } : {}),
    ...evaluated,
  };
}
