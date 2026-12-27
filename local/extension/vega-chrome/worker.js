// Vega Chrome Extension v0.2.11 — Persistent WebSocket + HTTP Bridge + Atomic Pointer-Driven CDP Executor.
// Receives page_runtime.js from Vega on WS hello (single source of truth).
let model, loading;
const sockets = new Map(); // origin -> { origin, ws, open, callHost }
const loops = new Set(), connections = new Set(), reconnects = new Map();
const instances = new Map(); // origin -> authenticated HTTP post (fallback / miniapp)
const commandQueues = new Map(); // laneKey -> Promise (serializes per-tab or scoped global ops without blocking other tabs)
const activeTabSignals = new Map(); // tabTag -> Set<AbortController> for in-flight AI ops cancellable on human takeover
let pageRuntime = '';
let headlessMode = false;
// Enabled only after a private host requests its first capacity census. A notification
// is only a wakeup: the host never treats it as proof that a page has closed.
let watchCapacity = false;
function capacityChanged() {
  if (watchCapacity) for (const conn of sockets.values()) {
    try { if (conn.ws?.readyState === 1) conn.ws.send('{"type":"capacity_changed"}'); } catch {}
  }
}

function isHeadlessRuntime() {
  return headlessMode || /HeadlessChrome/i.test(globalThis.navigator?.userAgent || '');
}

function runtimeVersion(source) {
  const m = /__novaBrowser\?\.v\s*===\s*(\d+)/.exec(String(source || ''));
  return m ? Number(m[1]) : 8;
}

function clampCdpTimeout(value, fallback = 10000) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1000, Math.min(25000, Math.round(n)));
}

function enqueueLane(lane, fn, budget = null) {
  const prev = commandQueues.get(lane) || Promise.resolve();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const tail = prev.then(() => gate);
  commandQueues.set(lane, tail);
  return (async () => {
    if (budget && typeof budget.trackLockWait === 'function') {
      await budget.trackLockWait(() => prev);
    } else {
      await prev;
    }
    try {
      return await fn();
    } finally {
      release();
      if (commandQueues.get(lane) === tail) commandQueues.delete(lane);
    }
  })();
}

function commandLane(op, args = {}) {
  if (typeof args?.tabTag === 'string' && args.tabTag) return `tab:${args.tabTag}`;
  if (op === 'cookies_export' || op === 'cookies_import' || op === 'set_proxy' || op === 'reload_ext') return 'global:browser';
  return null;
}

const CANCELLABLE_AI_OPS = new Set(['act', 'view', 'goto', 'back', 'forward', 'reload', 'eval']);

function dispatchCommand(op, args = {}, meta = {}) {
  if (meta?.expiresAt && Date.now() > meta.expiresAt) {
    return Promise.reject(Error('命令已过期，未执行'));
  }
  const budget = meta?.budget || createCommandBudget(meta?.expiresAt, meta?.onExtend);
  const tag = typeof args?.tabTag === 'string' ? args.tabTag : '';
  const ctrl = tag && CANCELLABLE_AI_OPS.has(op) && typeof AbortController === 'function' ? new AbortController() : null;
  const nextMeta = { ...meta, budget, ...(ctrl ? { signal: ctrl.signal } : {}) };
  const lane = commandLane(op, args);
  const run = async () => {
    if (ctrl?.signal.aborted) throw ctrl.signal.reason || Error('用户已接管浏览器，AI 操作已暂停');
    return await executeCommand(op, args || {}, nextMeta);
  };
  let set;
  if (ctrl) {
    set = activeTabSignals.get(tag);
    if (!set) activeTabSignals.set(tag, (set = new Set()));
    set.add(ctrl);
  }
  const task = lane ? enqueueLane(lane, run, budget) : run();
  if (!ctrl) return task;
  return task.finally(() => {
    set.delete(ctrl);
    if (set.size === 0) activeTabSignals.delete(tag);
  });
}

const attached = new Set();
const tabState = new Map(); // tabId -> { mainFrameId, contexts: Map, loading, loadWaiters: [], cursor, cursorActive, childFrames: Map, frameRoutes: Map, overlayFrame, scrollFrame, devtools }
const navigationOpeners = new Map();
const groupLocks = new Map(); // windowId -> Promise
const shotLocks = new Map(); // windowId -> Promise (serializes active-tab switch + Page.captureScreenshot per window)
const idleTimers = new Map();
let tabMutationSeq = 0;
const IDLE_DETACH_MS = 300000;
const DEVTOOLS_LIMIT = 500;

const ready = () => (loading ??= chrome.storage.session.get('model').then(({ model: saved }) => {
  model = saved ?? {
    clientId: crypto.randomUUID(),
    next: 1,
    tabs: {},
  };
  return model;
}));
const save = () => chrome.storage.session.set({ model });
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason || Error('操作已取消')); return; }
  const timer = setTimeout(() => {
    signal?.removeEventListener?.('abort', onAbort);
    resolve();
  }, ms);
  function onAbort() {
    clearTimeout(timer);
    reject(signal?.reason || Error('操作已取消'));
  }
  signal?.addEventListener?.('abort', onAbort, { once: true });
});
const permittedUrl = url => /^https?:\/\//i.test(url || '') || url === 'about:blank';
const clip = (text, max = 2000) => { text = String(text ?? ''); return text.length > max ? text.slice(0, max) + `…(+${text.length - max})` : text; };
const preview = p => p?.properties && (p.subtype === 'array' ? `[${p.properties.map(x => x.value).join(', ')}${p.overflow ? ', …' : ''}]` : `{${p.properties.map(x => `${x.name}: ${x.value}`).join(', ')}${p.overflow ? ', …' : ''}}`);
const remoteText = arg => arg.type === 'string' ? arg.value : arg.unserializableValue ?? preview(arg.preview) ?? arg.description ?? (arg.value === undefined ? arg.type : JSON.stringify(arg.value));
const frameAt = trace => { const f = trace?.callFrames?.[0]; return f ? { url: clip(f.url, 2048), line: f.lineNumber + 1 } : {}; };

function getState(tabId) {
  let st = tabState.get(tabId);
  if (!st) {
    st = {
      mainFrameId: '',
      contexts: new Map(),
      worldPromises: new Map(),
      worldGen: 0,
      loading: false,
      loadWaiters: [],
      cursor: null,
      cursorActive: false,
      childFrames: new Map(), // targetId -> { targetInfo, sessionId }
      frameRoutes: new Map(), // elementId -> { frameId, sessionId, chain }
      overlayFrame: null,
      scrollFrame: null,
      devtools: null,
    };
    tabState.set(tabId, st);
  }
  return st;
}

function clearContexts(st, frameId = null) {
  if (!st) return;
  st.worldGen = (st.worldGen || 0) + 1;
  if (!frameId) {
    st.contexts.clear();
    st.worldPromises.clear();
    return;
  }
  for (const k of [...st.contexts.keys()]) if (k.endsWith(`:${frameId}`)) st.contexts.delete(k);
  for (const k of [...st.worldPromises.keys()]) if (k.endsWith(`:${frameId}`)) st.worldPromises.delete(k);
}

function notifyLoad(tabId) {
  const st = tabState.get(tabId);
  if (!st) return;
  const waiters = st.loadWaiters.splice(0);
  for (const fn of waiters) fn();
}

async function inventory() {
  await ready();
  const tabs = await chrome.tabs.query({});
  const ids = new Set(tabs.map(t => String(t.id)));
  let dirty = false;
  for (const id of Object.keys(model.tabs)) {
    if (!ids.has(id)) {
      delete model.tabs[id];
      dirty = true;
    }
  }
  const tagById = new Map();
  for (const tab of tabs) {
    if (!model.tabs[tab.id]) {
      model.tabs[tab.id] = { tag: `C${model.next++}-${model.clientId.replaceAll('-', '').slice(0, 8)}` };
      dirty = true;
    }
    tagById.set(tab.id, model.tabs[tab.id].tag);
  }
  if (dirty) await save();
  return tabs.map(tab => {
    const openerId = navigationOpeners.get(tab.id) ?? tab.openerTabId;
    const url = tab.url || tab.pendingUrl || '';
    return {
      tag: tagById.get(tab.id),
      title: tab.title || '',
      url,
      active: Boolean(tab.active),
      incognito: Boolean(tab.incognito),
      windowId: tab.windowId,
      allowed: true,
      controllable: permittedUrl(url),
      openerTag: tagById.get(openerId) ?? model.tabs[openerId]?.tag ?? null,
      status: tab.status || 'unknown',
      loading: tab.status !== 'complete' || Boolean(tab.pendingUrl),
    };
  });
}

async function resolveTag(tag) {
  await ready();
  if (typeof tag !== 'string' || !tag) throw Error('缺少明确的 tabTag，请先用 browser_tabs 获取标签；不会使用当前激活页');
  const entry = Object.entries(model.tabs).find(([, v]) => v.tag === tag);
  if (!entry) throw Error(`tabTag ${tag} 不存在或已失效，请重新用 browser_tabs 获取`);
  return chrome.tabs.get(Number(entry[0]));
}

function checkUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw Error('只允许不含凭据的 HTTP(S) 地址');
  }
  return url.href;
}

const RECOVERABLE_DOWNLOAD_ERRORS = new Set([
  'NETWORK_FAILED',
  'NETWORK_TIMEOUT',
  'NETWORK_DISCONNECTED',
  'NETWORK_SERVER_DOWN',
  'SERVER_FAILED',
]);
const DOWNLOAD_RESUME_BACKOFF_MS = [500, 1500, 3000];

function checkDownloadId(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
    throw Error('downloadId 必须为正整数字符串');
  }
  return Number(value);
}

function checkDownloadFilename(value) {
  if (typeof value !== 'string') throw Error('filename 必须为字符串');
  const name = value.trim();
  if (!name || name.length > 180) throw Error('filename 长度须在 1–180 个字符之间');
  if (name === '.' || name === '..' || name.includes('..') || /[\\/:*?"<>|\x00-\x1f\x7f]/.test(name)) {
    throw Error('filename 只能为单个安全文件名，不能包含路径分隔符、.. 或特殊控制字符');
  }
  return name;
}

function mapDownloadItem(d) {
  return {
    id: String(d.id),
    url: d.url?.slice(0, 4096),
    finalUrl: d.finalUrl?.slice(0, 4096),
    urlTruncated: (d.url?.length || 0) > 4096 || (d.finalUrl?.length || 0) > 4096,
    path: d.filename,
    state: d.state,
    bytesReceived: d.bytesReceived,
    totalBytes: d.totalBytes,
    startTime: d.startTime,
    endTime: d.endTime,
    error: d.error || null,
    paused: d.paused,
    canResume: d.canResume,
    exists: d.exists,
    danger: d.danger,
    mime: d.mime,
    incognito: d.incognito,
  };
}

async function waitDownloadDone(downloadId, waitMs) {
  const queryOne = async () => {
    const items = await chrome.downloads.search({ id: downloadId });
    return items?.[0] || null;
  };
  let item = await queryOne();
  if (!waitMs || waitMs <= 0 || item?.state === 'complete' || item?.state === 'interrupted') {
    return { item, timedOut: item?.state !== 'complete' && item?.state !== 'interrupted' };
  }
  return await new Promise(resolve => {
    let settled = false;
    let timer = null;
    let poll = null;
    const finish = async (timedOut = false) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (poll) clearInterval(poll);
      try { chrome.downloads.onChanged?.removeListener?.(onChanged); } catch {}
      try {
        const latest = await queryOne();
        resolve({ item: latest, timedOut: timedOut && latest?.state !== 'complete' && latest?.state !== 'interrupted' });
      } catch {
        resolve({ item, timedOut });
      }
    };
    const onChanged = delta => {
      if (!delta || delta.id !== downloadId) return;
      const nextState = delta.state?.current;
      if (nextState === 'complete' || nextState === 'interrupted') {
        void finish(false);
      }
    };
    try { chrome.downloads.onChanged?.addListener?.(onChanged); } catch {}
    poll = setInterval(async () => {
      if (settled) return;
      try {
        const cur = await queryOne();
        if (cur) item = cur;
        if (cur?.state === 'complete' || cur?.state === 'interrupted') {
          void finish(false);
        }
      } catch {}
    }, 250);
    timer = setTimeout(() => { void finish(true); }, waitMs);
  });
}

const MAX_CURSOR_CREDIT_MS = 10000;
const MAX_LOCK_WAIT_CREDIT_MS = 60000;

function createCommandBudget(expiresAt, onExtend = null) {
  let effectiveExpiresAt = expiresAt || 0;
  let cursorMs = 0;
  let creditedMs = 0;
  let lockWaitMs = 0;
  let lockCreditedMs = 0;
  const grantCredit = (ms, reason = 'cursor') => {
    const dt = Math.max(0, Math.round(ms));
    if (dt <= 0) return 0;
    const grant = reason === 'lock'
      ? Math.min(dt, Math.max(0, MAX_LOCK_WAIT_CREDIT_MS - lockCreditedMs))
      : Math.min(dt, Math.max(0, MAX_CURSOR_CREDIT_MS - creditedMs));
    if (grant <= 0) return 0;
    if (reason === 'lock') lockCreditedMs += grant;
    else creditedMs += grant;
    if (effectiveExpiresAt) effectiveExpiresAt += grant;
    onExtend?.(grant, reason);
    return grant;
  };
  return {
    get expiresAt() { return effectiveExpiresAt; },
    get cursorMs() { return cursorMs; },
    get creditedMs() { return creditedMs; },
    get lockWaitMs() { return lockWaitMs; },
    get lockCreditedMs() { return lockCreditedMs; },
    remaining(fallbackMs = 10000, reserveMs = 0) {
      if (!effectiveExpiresAt) return fallbackMs;
      return Math.max(1, Math.min(fallbackMs, effectiveExpiresAt - Date.now() - reserveMs));
    },
    async trackCursor(fn) {
      const t0 = Date.now();
      const result = await fn();
      const dt = Math.max(0, Date.now() - t0);
      if (dt > 0) {
        cursorMs += dt;
        grantCredit(dt, 'cursor');
      }
      return result;
    },
    async trackLockWait(fn) {
      let lastFlushedAt = Date.now();
      let done = false;
      let timer = null;
      const flush = () => {
        const now = Date.now();
        const dt = Math.max(0, now - lastFlushedAt);
        if (dt > 0) {
          lastFlushedAt = now;
          lockWaitMs += dt;
          grantCredit(dt, 'lock');
        }
      };
      const schedule = () => {
        if (done || lockCreditedMs >= MAX_LOCK_WAIT_CREDIT_MS) return;
        const left = effectiveExpiresAt ? (effectiveExpiresAt - Date.now()) : 2000;
        const delay = Math.max(25, Math.min(2000, Math.floor(Math.max(50, left) * 0.4)));
        timer = setTimeout(() => {
          if (done) return;
          flush();
          schedule();
        }, delay);
      };
      schedule();
      try {
        return await fn();
      } finally {
        done = true;
        clearTimeout(timer);
        flush();
      }
    },
  };
}

function scaledReserve(budgetOrExpiresAt, reserveMs = 250) {
  const exp = typeof budgetOrExpiresAt === 'object' ? budgetOrExpiresAt?.expiresAt : budgetOrExpiresAt;
  if (!exp) return 0;
  const rawLeft = Math.max(0, exp - Date.now());
  return Math.min(reserveMs, Math.floor(rawLeft * 0.25));
}

function cursorTimeout(budget, fallbackMs = 1500, reserveMs = 200) {
  if (!budget || typeof budget.remaining !== 'function') return fallbackMs;
  return budget.remaining(fallbackMs, scaledReserve(budget, reserveMs));
}

function asBudget(budgetOrExpiresAt) {
  if (budgetOrExpiresAt && typeof budgetOrExpiresAt === 'object' && typeof budgetOrExpiresAt.remaining === 'function') {
    return budgetOrExpiresAt;
  }
  return createCommandBudget(typeof budgetOrExpiresAt === 'number' ? budgetOrExpiresAt : 0);
}

function deadlineRemaining(budgetOrExpiresAt, fallbackMs = 10000, reserveMs = 0) {
  if (budgetOrExpiresAt && typeof budgetOrExpiresAt === 'object' && typeof budgetOrExpiresAt.remaining === 'function') {
    return budgetOrExpiresAt.remaining(fallbackMs, reserveMs);
  }
  const exp = typeof budgetOrExpiresAt === 'object' ? budgetOrExpiresAt?.expiresAt : budgetOrExpiresAt;
  if (!exp) return fallbackMs;
  return Math.max(1, Math.min(fallbackMs, exp - Date.now() - reserveMs));
}

function isTransientReadOnlyError(err) {
  const msg = String(err?.message || err);
  return /响应超时|timeout|Cannot find context|Execution context was destroyed/i.test(msg);
}

function extractTimeoutMethod(err) {
  const msg = String(err?.message || err);
  const m = /\(([^()]+)\)\s*$/.exec(msg);
  return m ? m[1] : '';
}

async function runReadOnlyWithGrace(budget, run, { reserveMs = 0, maxAttempts = 3 } = {}) {
  const b = asBudget(budget);
  let lastErr = null;
  let attempts = 0;

  while (attempts < maxAttempts) {
    attempts++;
    const rawLeft = b.expiresAt ? (b.expiresAt - Date.now()) : 18000;
    const effectiveReserve = b.expiresAt ? Math.min(reserveMs, Math.max(0, Math.floor(rawLeft * 0.25))) : 0;
    const usable = b.expiresAt ? Math.max(25, rawLeft - effectiveReserve) : 18000;

    let attemptTimeout;
    if (attempts === 1 && maxAttempts > 1) {
      attemptTimeout = usable >= 12000 ? 10000 : Math.max(25, Math.floor(usable * 0.55));
    } else {
      attemptTimeout = Math.min(10000, usable);
    }

    try {
      return await run(attemptTimeout);
    } catch (err) {
      lastErr = err;
      if (!isTransientReadOnlyError(err)) throw err;
      if (attempts >= maxAttempts) break;
      const afterLeft = b.expiresAt ? (b.expiresAt - Date.now() - effectiveReserve) : 8000;
      if (afterLeft <= 30) break;
      const backoff = Math.min(350, Math.max(15, Math.floor(afterLeft * 0.15)));
      await sleep(backoff);
    }
  }

  const msg = String(lastErr?.message || lastErr);
  if (/响应超时|timeout/i.test(msg)) {
    throw Object.assign(Error(msg), {
      readOnlyTimeout: true,
      method: extractTimeoutMethod(lastErr) || 'Runtime.evaluate',
      attempts,
    });
  }
  throw lastErr;
}

async function cdp(tabId, method, params = {}, sessionId = null, timeoutMs = 10000) {
  const target = sessionId ? { tabId, sessionId } : { tabId };
  let timer;
  try {
    return await Promise.race([
      chrome.debugger.sendCommand(target, method, params),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(`Chrome 调试命令响应超时；结果可能已执行，请先观察，不要重放动作 (${method})`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function debuggerCall(command, invoke, maxMs) {
  const requested = maxMs !== undefined ? maxMs : command?.timeoutMs;
  const cap = requested !== undefined ? clampCdpTimeout(requested, 10000) : 10000;
  const remaining = deadlineRemaining(command, cap);
  let timer;
  try {
    return await Promise.race([
      invoke(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Chrome 调试命令响应超时；结果可能已执行，请先观察，不要重放动作')), remaining);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function forget(tabId) {
  attached.delete(tabId);
  tabState.delete(tabId);
  clearTimeout(idleTimers.get(tabId));
  idleTimers.delete(tabId);
}

async function evalCursor(tabId, expression, opts = {}) {
  const st = tabState.get(tabId);
  if (opts.skipCursor || (isHeadlessRuntime() && !st?.recording)) return null;
  if (!st || !st.mainFrameId || !attached.has(tabId)) return null;
  const key = `:${st.mainFrameId}`;
  const ctx = st.contexts.get(key);
  // Never trigger ensureWorld / Page.createIsolatedWorld solely for decorative virtual cursor calls.
  if (!ctx) return null;
  const timeoutMs = opts.timeoutMs ?? 1500;
  const run = async () => {
    const res = await cdp(tabId, 'Runtime.evaluate', {
      expression,
      contextId: ctx,
      returnByValue: true,
      awaitPromise: true,
      timeout: timeoutMs,
    }, null, timeoutMs);
    if (res?.exceptionDetails) return null;
    return res?.result?.value;
  };
  return await (opts.budget ? opts.budget.trackCursor(run) : run()).catch(() => null);
}

async function dismissTabCursor(tabId, immediate = false) {
  const st = tabState.get(tabId);
  if (!st) return;
  st.cursorActive = false;
  if (!st.mainFrameId || !attached.has(tabId)) return;
  await evalCursor(tabId, `__novaBrowser?.cursor?.dismiss?.(${immediate ? 'true' : 'false'})`, { timeoutMs: 1500 });
}

async function detach(tabId) {
  const was = attached.has(tabId);
  if (was) await dismissTabCursor(tabId, true);
  forget(tabId);
  if (was) await chrome.debugger.detach({ tabId }).catch(() => {});
}

async function ensureVegaGroup(windowId) {
  const groups = (await chrome.tabGroups?.query?.({ windowId, title: 'Vega' })) || [];
  if (!groups.length) return null;
  const [primary, ...duplicates] = groups;
  for (const dup of duplicates) {
    const dupTabs = await chrome.tabs.query({ windowId, groupId: dup.id }).catch(() => []);
    const tabIds = dupTabs.map(t => t.id).filter(Number.isInteger);
    if (tabIds.length) {
      await chrome.tabs.group({ tabIds, groupId: primary.id }).catch(() => {});
    }
  }
  return primary;
}

// Visible marker: tabs under control sit in a blue "Vega" tab group; idle tabs detach after 5 minutes unless DevTools logging is active.
async function markTab(tab, budget = null) {
  if (!tab?.id || !chrome.tabGroups?.query) return;
  const initial = await chrome.tabs.get(tab.id).catch(() => tab);
  const windowId = initial?.windowId;
  if (!initial?.id || windowId === undefined) return;
  const run = async () => {
    const primary = await ensureVegaGroup(windowId);
    const fresh = await chrome.tabs.get(initial.id).catch(() => initial);
    if (!fresh?.id || fresh.windowId !== windowId) return;
    if (fresh.groupId !== undefined && fresh.groupId !== -1) return;
    if (primary) {
      await chrome.tabs.group({ tabIds: fresh.id, groupId: primary.id });
    } else {
      const groupId = await chrome.tabs.group({ tabIds: fresh.id, createProperties: { windowId } });
      await chrome.tabGroups.update(groupId, { title: 'Vega', color: 'blue' });
    }
  };
  const prev = groupLocks.get(windowId) || Promise.resolve();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const next = prev.then(() => gate);
  groupLocks.set(windowId, next);
  try {
    if (budget && typeof budget.trackLockWait === 'function') {
      await budget.trackLockWait(() => prev);
    } else {
      await prev;
    }
    await run().catch(() => {});
  } finally {
    release();
    if (groupLocks.get(windowId) === next) groupLocks.delete(windowId);
  }
}

async function attach(tab, expiresAt, shouldMark = true) {
  clearTimeout(idleTimers.get(tab.id));
  idleTimers.set(tab.id, setTimeout(() => {
    if (!tabState.get(tab.id)?.devtools) void detach(tab.id);
  }, IDLE_DETACH_MS));
  if (attached.has(tab.id)) return getState(tab.id);

  const budgetObj = typeof expiresAt === 'object' ? expiresAt : null;
  const budget = deadlineRemaining(expiresAt, 10000);
  await Promise.race([
    chrome.debugger.attach({ tabId: tab.id }, '1.3'),
    sleep(budget).then(() => { throw Error('Chrome 调试命令响应超时；结果可能已执行，请先观察，不要重放动作'); }),
  ]);
  attached.add(tab.id);
  const st = getState(tab.id);
  if (shouldMark) await markTab(tab, budgetObj);

  await cdp(tab.id, 'Page.enable', {}, null, Math.min(4000, budget)).catch(() => {});
  if (pageRuntime) {
    await cdp(tab.id, 'Page.addScriptToEvaluateOnNewDocument', { source: pageRuntime, worldName: 'vega' }).catch(() => {});
  }
  const tree = await cdp(tab.id, 'Page.getFrameTree', {}, null, Math.min(4000, budget)).catch(() => null);
  st.mainFrameId = tree?.frameTree?.frame?.id || '';

  // Bounded fast settle for Chrome's debugging infobar resize (max 220ms), skipped on headless (--silent-debugger-extension-api) or tight budget.
  if (!isHeadlessRuntime()) {
    const exp = typeof expiresAt === 'object' ? expiresAt?.expiresAt : expiresAt;
    const left = exp ? exp - Date.now() : 1000;
    if (left > 280) {
      const resizeExpr = `new Promise(done=>{if(outerHeight===innerHeight&&outerWidth===innerWidth)return done(1);let t;const fin=()=>{clearTimeout(t);clearTimeout(c);removeEventListener('resize',onR);done(1)};` +
        `const onR=()=>{clearTimeout(t);t=setTimeout(fin,80)};const c=setTimeout(fin,220);addEventListener('resize',onR);t=setTimeout(fin,140)})`;
      await cdp(tab.id, 'Runtime.evaluate', { expression: resizeExpr, awaitPromise: true, silent: true }, null, Math.min(500, left)).catch(() => {});
    }
  }
  return st;
}

async function ensureWorld(tabId, cdpSessionId, frameId, opts = {}) {
  const st = getState(tabId);
  const key = `${cdpSessionId || ''}:${frameId}`;
  if (st.contexts.has(key)) return st.contexts.get(key);
  const inflight = st.worldPromises.get(key);
  if (inflight) {
    const waitMs = opts.timeoutMs;
    if (Number.isFinite(waitMs) && waitMs > 0) {
      let timer;
      try {
        return await Promise.race([
          inflight,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(Error('Chrome 调试命令响应超时（页面渲染主线程繁忙或并发标签过多）；结果可能已执行，请先观察、关闭多余标签或改为单标签串行，不要重放动作 (Page.createIsolatedWorld)')), waitMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    return await inflight;
  }
  const worldTimeout = opts.timeoutMs ?? 10000;
  const gen = st.worldGen;
  const promise = (async () => {
    let created;
    try {
      created = await cdp(tabId, 'Page.createIsolatedWorld', { frameId, worldName: 'vega' }, cdpSessionId, worldTimeout);
    } catch (err) {
      const msg = String(err?.message || err);
      if (/响应超时/.test(msg)) {
        throw Error('Chrome 调试命令响应超时（页面渲染主线程繁忙或并发标签过多）；结果可能已执行，请先观察、关闭多余标签或改为单标签串行，不要重放动作 (Page.createIsolatedWorld)');
      }
      throw err;
    }
    const ctx = created?.executionContextId;
    if (!ctx) throw Error('无法创建页面隔离上下文');
    if (pageRuntime) {
      const expectedVer = runtimeVersion(pageRuntime);
      const probe = await cdp(
        tabId,
        'Runtime.evaluate',
        { expression: `globalThis.__novaBrowser?.v === ${expectedVer}`, contextId: ctx, returnByValue: true, silent: true },
        cdpSessionId,
        Math.min(worldTimeout, 2000),
      ).catch(() => null);
      if (probe?.result?.value !== true) {
        await cdp(tabId, 'Runtime.evaluate', { expression: pageRuntime, contextId: ctx, returnByValue: false }, cdpSessionId, worldTimeout);
      }
    }
    if (!opts.skipCursor && !isHeadlessRuntime() && !cdpSessionId && frameId === st.mainFrameId && (st.cursorActive || st.cursor)) {
      const expr = st.cursorActive
        ? (st.cursor ? `__novaBrowser.cursor.show(${st.cursor[0]},${st.cursor[1]})` : '__novaBrowser.cursor.show()')
        : `__novaBrowser.cursor.sync(${st.cursor[0]},${st.cursor[1]})`;
      const runCursor = () => cdp(tabId, 'Runtime.evaluate', { expression: expr, contextId: ctx }, null, cursorTimeout(opts.budget, 1500));
      await (opts.budget ? opts.budget.trackCursor(runCursor) : runCursor()).catch(() => {});
    }
    if (tabState.get(tabId) === st && st.worldGen === gen) {
      st.contexts.set(key, ctx);
    }
    return ctx;
  })();
  promise.catch(() => {});
  st.worldPromises.set(key, promise);
  try {
    return await promise;
  } finally {
    if (st.worldPromises.get(key) === promise) st.worldPromises.delete(key);
  }
}

async function evalMainWorld(tabId, code, evalBudget, timeoutMs) {
  const limit = Number.isFinite(evalBudget) && evalBudget > 0 ? Math.min(evalBudget, 6000) : 6000;
  const wrapped = `(async () => {
    let __vegaTimer;
    try {
      const __raw = (0, eval)(${JSON.stringify(String(code ?? ''))});
      const __value = __raw && typeof __raw.then === 'function'
        ? await Promise.race([
            __raw,
            new Promise((_, __reject) => {
              __vegaTimer = setTimeout(() => __reject(Error('脚本执行超过 ' + Math.ceil(${limit} / 1000) + ' 秒超时；请精简脚本或缩小抓取范围')), ${limit});
            }),
          ])
        : __raw;
      const __encoded = JSON.stringify(__value ?? null);
      if (__encoded === undefined) return { ok: true, value: null };
      if (__encoded.length > 65536) return { ok: false, error: '脚本返回值超过 64K 字符，请精简返回 JSON' };
      return { ok: true, value: JSON.parse(__encoded) };
    } catch (__err) {
      return { ok: false, error: String(__err?.stack || __err).slice(0, 3000) };
    } finally {
      clearTimeout(__vegaTimer);
    }
  })()`;
  try {
    const res = await cdp(tabId, 'Runtime.evaluate', {
      expression: wrapped,
      returnByValue: true,
      awaitPromise: true,
      allowUnsafeEvalBlockedByCSP: true,
      timeout: limit,
    }, null, timeoutMs);
    if (res?.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || '页面脚本错误';
      if (/Execution was terminated/i.test(desc)) {
        throw Error('脚本执行超时并已中止（可能是死循环、大文件扫描或正则回溯阻塞了页面主线程）；请精简脚本或缩小范围后重试');
      }
      return { ok: false, error: String(desc).slice(0, 3000) };
    }
    const val = res?.result?.value;
    if (val && typeof val === 'object' && 'ok' in val) return val;
    return { ok: true, value: val ?? null };
  } catch (err) {
    const msg = String(err?.message || err);
    if (msg.includes('响应超时')) {
      await cdp(tabId, 'Runtime.terminateExecution', {}, null, 1500).catch(() => {});
      throw Error('脚本执行超时并已中止（可能是异步等待过久、死循环或正则回溯阻塞了页面主线程）；结果可能已部分执行，请精简脚本后先观察再继续');
    }
    throw err;
  }
}

async function evalFrame(tabId, cdpSessionId, frameId, expression, opts = {}) {
  const st = getState(tabId);
  const key = `${cdpSessionId || ''}:${frameId}`;
  const timeoutMs = opts.timeoutMs ?? 10000;
  const cdpTimeoutMs = opts.cdpTimeoutMs;
  const terminateOnTimeout = Boolean(opts.terminateOnTimeout);
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctx = await ensureWorld(tabId, cdpSessionId, frameId, { budget: opts.budget, timeoutMs, skipCursor: opts.skipCursor });
    try {
      const res = await cdp(tabId, 'Runtime.evaluate', {
        expression,
        contextId: ctx,
        returnByValue: true,
        awaitPromise: true,
        ...(cdpTimeoutMs ? { timeout: cdpTimeoutMs } : {}),
      }, cdpSessionId, timeoutMs);
      if (res?.exceptionDetails) {
        const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || '页面脚本错误';
        if (/Execution was terminated/i.test(desc)) {
          if (terminateOnTimeout) {
            throw Error('脚本执行超时并已中止（可能是死循环、大文件扫描或正则回溯阻塞了页面主线程）；请精简脚本或缩小范围后重试');
          }
          throw Error('Chrome 调试命令响应超时；结果可能已执行，请先观察，不要重放动作 (Runtime.evaluate)');
        }
        if (attempt === 0 && (desc.includes('__novaBrowser') || desc.includes('Cannot find context'))) {
          st.contexts.delete(key);
          continue;
        }
        throw Error(desc);
      }
      return res?.result?.value;
    } catch (err) {
      const msg = String(err?.message || err);
      if (terminateOnTimeout && msg.includes('响应超时')) {
        // Out-of-band V8 interrupt: unblocks the renderer main thread if a post-await microtask/regex hung.
        await cdp(tabId, 'Runtime.terminateExecution', {}, cdpSessionId, 1500).catch(() => {});
        st.contexts.delete(key);
        throw Error('脚本执行超时并已中止（可能是异步等待过久、死循环或正则回溯阻塞了页面主线程）；结果可能已部分执行，请精简脚本后先观察再继续');
      }
      if (attempt === 0 && (msg.includes('Cannot find context') || msg.includes('Execution context was destroyed'))) {
        st.contexts.delete(key);
        continue;
      }
      throw err;
    }
  }
  throw Error('页面上下文重建失败');
}

async function waitForLoad(tabId, budgetMs = 7000, expiresAt) {
  const st = getState(tabId);
  const budget = asBudget(expiresAt);
  const exp = budget.expiresAt;
  const hardCap = exp ? Math.max(Date.now() + 500, exp - 5000) : Date.now() + budgetMs;
  const deadline = Math.min(Date.now() + budgetMs, hardCap);
  const navDeadline = Math.min(deadline, Date.now() + Math.max(1500, Math.floor(budgetMs * 0.65)));
  while (Date.now() < navDeadline) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return;
    const tabLoading = tab.status !== 'complete' || Boolean(tab.pendingUrl);
    if (!st.loading && !tabLoading) {
      if (!attached.has(tabId) && tab.url && permittedUrl(tab.url) && tab.url !== 'about:blank') {
        await attach(tab, expiresAt).catch(() => null);
      }
      if (!attached.has(tabId)) break;
      // Native timeout keeps a wedged renderer from leaving an unbounded evaluation queued behind the probe.
      const rs = await cdp(tabId, 'Runtime.evaluate', { expression: 'document.readyState', returnByValue: true, silent: true, timeout: 1500 }, null, 1500)
        .then(r => r?.result?.value).catch(() => 'complete');
      if (rs === 'complete') break;
    }
    const left = Math.max(20, Math.min(120, navDeadline - Date.now()));
    await new Promise(resolve => {
      const timer = setTimeout(resolve, left);
      st.loadWaiters.push(() => { clearTimeout(timer); resolve(); });
    });
  }
  if (attached.has(tabId)) {
    if (!st.mainFrameId) {
      const tree = await cdp(tabId, 'Page.getFrameTree', {}, null, Math.min(1500, Math.max(300, deadline - Date.now()))).catch(() => null);
      st.mainFrameId = tree?.frameTree?.frame?.id || '';
    }
    if (st.mainFrameId) {
      const left = deadline - Date.now();
      if (left > 80) {
        const remain = Math.max(220, Math.min(4500, left));
        const evalCap = Math.max(400, Math.min(remain + 1200, budget.remaining(remain + 1200, scaledReserve(budget, 500))));
        const cdpCap = Math.max(300, Math.min(remain + 600, evalCap));
        // Budget-bound the settle probe; omitting these opts fell back to a 10s eval with no CDP timeout.
        await evalFrame(tabId, null, st.mainFrameId, `typeof __novaBrowser.waitContent === 'function' ? __novaBrowser.waitContent(${remain}) : __novaBrowser.waitQuiet(80, 220)`, { timeoutMs: evalCap, cdpTimeoutMs: cdpCap, budget, skipCursor: true }).catch(() => {});
      }
    }
  }
}

async function iframeTransform(tabId, chain, queryScope) {
  let ox = 0, oy = 0, sx = 1, sy = 1;
  let clip = [0, 0, Infinity, Infinity];
  let hasClip = false;
  let queryClip;
  for (const { childFrameId, parentSessionId } of chain) {
    const owner = await cdp(tabId, 'DOM.getFrameOwner', { frameId: childFrameId }, parentSessionId);
    const resolved = await cdp(tabId, 'DOM.resolveNode', { backendNodeId: owner.backendNodeId }, parentSessionId);
    const objectId = resolved?.object?.objectId;
    if (!objectId) throw Error('框架元素不可访问');
    try {
      const rectRes = await cdp(tabId, 'Runtime.callFunctionOn', {
        objectId,
        returnByValue: true,
        functionDeclaration: queryScope ? `function(){
          const r=this.getBoundingClientRect(),cs=getComputedStyle(this);
          const sx=this.offsetWidth?r.width/this.offsetWidth:1,sy=this.offsetHeight?r.height/this.offsetHeight:1;
          const pl=parseFloat(cs.paddingLeft)||0,pt=parseFloat(cs.paddingTop)||0,pr=parseFloat(cs.paddingRight)||0,pb=parseFloat(cs.paddingBottom)||0;
          const fx=r.x+((this.clientLeft||0)+pl)*sx,fy=r.y+((this.clientTop||0)+pt)*sy,w=Math.max(0,(this.clientWidth-pl-pr)*sx),h=Math.max(0,(this.clientHeight-pt-pb)*sy);
          let bounds=[fx,fy,fx+w,fy+h];
          const viewport=${queryScope === 'viewport'};
          if(viewport) bounds=[Math.max(0,bounds[0]),Math.max(0,bounds[1]),Math.min(innerWidth,bounds[2]),Math.min(innerHeight,bounds[3])];
          for(let n=this;n;n=n.assignedSlot||n.parentElement||n.getRootNode()?.host){
            const st=getComputedStyle(n);
            if(n.hidden||n.inert||n.hasAttribute('data-nova-ignore')||n.getAttribute('aria-hidden')==='true'||st.display==='none'||st.visibility==='hidden'||st.visibility==='collapse'||parseFloat(st.opacity)<=0.01||st.contentVisibility==='hidden'||/inset\\(\\s*100%|inset\\(\\s*50%/.test(st.clipPath||'')){bounds=null;break;}
            if(n===this||n===document.body||n===document.documentElement)continue;
            const x=viewport?/hidden|clip|scroll|auto/.test(st.overflowX):/hidden|clip/.test(st.overflowX);
            const y=viewport?/hidden|clip|scroll|auto/.test(st.overflowY):/hidden|clip/.test(st.overflowY);
            if(x||y){const q=n.getBoundingClientRect();bounds=[x?Math.max(bounds[0],q.left):bounds[0],y?Math.max(bounds[1],q.top):bounds[1],x?Math.min(bounds[2],q.right):bounds[2],y?Math.min(bounds[3],q.bottom):bounds[3]];}
          }
          if(bounds&&(bounds[0]>=bounds[2]||bounds[1]>=bounds[3]))bounds=null;
          return [fx,fy,sx,sy,w,h,bounds];
        }` : 'function(){const r=this.getBoundingClientRect();const cs=getComputedStyle(this);const sx=this.offsetWidth?r.width/this.offsetWidth:1;const sy=this.offsetHeight?r.height/this.offsetHeight:1;const pl=parseFloat(cs.paddingLeft)||0,pt=parseFloat(cs.paddingTop)||0,pr=parseFloat(cs.paddingRight)||0,pb=parseFloat(cs.paddingBottom)||0;const bl=this.clientLeft||0,bt=this.clientTop||0;return [r.x+(bl+pl)*sx,r.y+(bt+pt)*sy,sx,sy,Math.max(0,(this.clientWidth-pl-pr)*sx),Math.max(0,(this.clientHeight-pt-pb)*sy)];}',
      }, parentSessionId);
      const arr = rectRes?.result?.value || [0, 0, 1, 1];
      const fx = arr[0] ?? 0, fy = arr[1] ?? 0, fsx = arr[2] ?? 1, fsy = arr[3] ?? 1;
      const fcw = arr[4] ?? Infinity, fch = arr[5] ?? Infinity;
      if (hasClip) {
        clip = [
          Math.max(fx, fx + clip[0] * fsx),
          Math.max(fy, fy + clip[1] * fsy),
          Math.min(fx + fcw, fx + clip[2] * fsx),
          Math.min(fy + fch, fy + clip[3] * fsy),
        ];
      } else {
        clip = [fx, fy, fx + fcw, fy + fch];
        hasClip = true;
      }
      if (queryScope) {
        const bounds = arr[6];
        if (bounds === undefined) throw Error('框架可见范围不可访问');
        // In all-page mode a non-scrollable parent clip may hide a portion of
        // the frame permanently. Do not search the whole child in that case.
        if (queryScope === 'all' && bounds && (bounds[0] > fx + 1 || bounds[1] > fy + 1
            || bounds[2] < fx + fcw - 1 || bounds[3] < fy + fch - 1)) throw Error('框架仅部分可见');
        queryClip = !bounds || queryClip === null ? null : queryClip
          ? [Math.max(bounds[0], fx + queryClip[0] * fsx), Math.max(bounds[1], fy + queryClip[1] * fsy),
            Math.min(bounds[2], fx + queryClip[2] * fsx), Math.min(bounds[3], fy + queryClip[3] * fsy)]
          : bounds;
      }
      ox = fx + ox * fsx;
      oy = fy + oy * fsy;
      sx *= fsx;
      sy *= fsy;
    } finally {
      await cdp(tabId, 'Runtime.releaseObject', { objectId }, parentSessionId).catch(() => {});
    }
  }
  return [ox, oy, sx, sy, clip, queryClip];
}

function collectChildFrames(node, cdpSid, parentChain, out) {
  for (const child of node?.childFrames || []) {
    const fid = child?.frame?.id;
    if (!fid) continue;
    const chain = [{ childFrameId: fid, parentSessionId: cdpSid }, ...parentChain];
    out.push({ frameId: fid, sessionId: cdpSid, chain });
    collectChildFrames(child, cdpSid, chain, out);
  }
}

async function resolveElement(tabId, id, actionKind = '', opts = {}) {
  const st = getState(tabId);
  const route = st.frameRoutes.get(Number(id));
  const expr = `__novaBrowser.resolve(${Number(id)},${JSON.stringify(actionKind)})`;
  if (route) {
    const val = await evalFrame(tabId, route.sessionId, route.frameId, expr, opts);
    const [ox, oy, sx, sy] = await iframeTransform(tabId, route.chain);
    val.x = ox + val.x * sx;
    val.y = oy + val.y * sy;
    if (Array.isArray(val.rect) && val.rect.length === 4) {
      val.rect = [ox + val.rect[0] * sx, oy + val.rect[1] * sy, val.rect[2] * sx, val.rect[3] * sy];
    }
    return val;
  }
  return evalFrame(tabId, null, st.mainFrameId, expr, opts);
}

async function ensureVisibleForShot(tab) {
  const fresh = await chrome.tabs.get(tab.id);
  const win = await chrome.windows.get(fresh.windowId);
  if (win.state === 'minimized') await chrome.windows.update(fresh.windowId, { state: 'normal' });
  if (!fresh.active) await chrome.tabs.update(fresh.id, { active: true });
}

async function runWindowShot(tab, fn, budget = null) {
  const key = tab?.windowId ?? (await chrome.tabs.get(tab.id).catch(() => null))?.windowId ?? 0;
  const prev = shotLocks.get(key) || Promise.resolve();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const tail = prev.then(() => gate);
  shotLocks.set(key, tail);
  if (budget && typeof budget.trackLockWait === 'function') {
    await budget.trackLockWait(() => prev);
  } else {
    await prev;
  }
  try {
    return await fn();
  } finally {
    release();
    if (shotLocks.get(key) === tail) shotLocks.delete(key);
  }
}

// Read-only observe timeouts are not action hazards: classify the real browser context (single content tab? still loading?) instead of warning about replay.
async function formatReadOnlyViewTimeout(tab, err, fallbackMethod = '') {
  const method = extractTimeoutMethod(err) || fallbackMethod;
  const suffix = method ? ` (${method})` : '';
  const freshTab = await Promise.resolve(chrome.tabs?.get?.(tab?.id)).catch(() => null);
  const allTabs = await Promise.resolve(chrome.tabs?.query?.({})).catch(() => null);
  const contentTabs = Array.isArray(allTabs)
    ? allTabs.filter(t => {
        const u = String(t?.url || t?.pendingUrl || '').trim();
        return u && u !== 'about:blank' && permittedUrl(u);
      }).length
    : null;
  const targetTab = freshTab || tab;
  const tabLoading = Boolean(targetTab && ((targetTab.status && targetTab.status !== 'complete') || targetTab.pendingUrl));
  if (contentTabs !== null && contentTabs <= 1) {
    if (tabLoading) {
      return `Chrome 调试命令响应超时（当前仅此 1 个内容标签且仍处于加载中，非多标签并发争抢；页面脚本初始化阻塞主线程或资源加载卡住）；只读观察未修改页面，若已是单标签串行仍超时，请优先排查目标页面加载或脚本状态${suffix}`;
    }
    return `Chrome 调试命令响应超时（当前仅此 1 个内容标签，非多标签并发争抢；目标页面渲染主线程持续无响应，常见于脚本死循环、持续重渲染或重型同步计算）；只读观察未修改页面，单标签串行下复现请优先排查目标页面自身或近期前端代码变更${suffix}`;
  }
  const stateParts = [];
  if (tabLoading) stateParts.push('标签仍在加载中');
  if (contentTabs !== null && contentTabs > 1) stateParts.push(`当前共有 ${contentTabs} 个内容标签`);
  const detail = stateParts.length ? `（${stateParts.join('，')}）` : '';
  return `Chrome 调试命令响应超时${detail}（页面渲染主线程无响应，可能是目标页面脚本阻塞主线程，或并发/同源标签过多导致争抢）；只读观察未修改页面，可先关闭无关标签并改为单标签串行复测，若单标签仍超时则属于目标页面自身主线程阻塞${suffix}`;
}

async function tryView(tab, viewOpts, budget) {
  try {
    const view = await doView(tab, viewOpts, budget);
    return view !== null ? { view } : {};
  } catch (err) {
    const msg = String(err?.message || err);
    return msg ? { viewError: msg } : {};
  }
}

async function doView(tab, opts = {}, budgetOrExpiresAt) {
  const budget = asBudget(budgetOrExpiresAt);
  // Only read-only timeout failures get the context-aware copy; everything else propagates unchanged.
  const readOnlyTimeout = async (err, fallbackMethod = '') => (/响应超时|timeout/i.test(String(err?.message || err))
    ? Error(await formatReadOnlyViewTimeout(tab, err, fallbackMethod))
    : err);
  let st;
  try {
    st = await attach(tab, budget);
  } catch (err) {
    throw await readOnlyTimeout(err);
  }
  const skipCursor = Boolean(opts.skipCursor) || isHeadlessRuntime();
  if (!skipCursor) st.cursorActive = true;
  if (!st.mainFrameId) {
    try {
      const tree = await cdp(tab.id, 'Page.getFrameTree', {}, null, budget.remaining(4000, scaledReserve(budget, 200)));
      st.mainFrameId = tree?.frameTree?.frame?.id || '';
    } catch (err) {
      throw await readOnlyTimeout(err, 'Page.getFrameTree');
    }
  }
  if (!skipCursor) {
    await evalCursor(
      tab.id,
      st.cursor ? `__novaBrowser?.cursor?.show?.(${st.cursor[0]},${st.cursor[1]})` : '__novaBrowser?.cursor?.show?.()',
      { timeoutMs: cursorTimeout(budget, 1500), budget, skipCursor },
    );
  }

  let zoomCss = opts.zoomRect || null;
  if (opts.zoomId !== undefined && opts.zoomId !== null) {
    try {
      const zoomTimeout = budget.remaining(10000, scaledReserve(budget, 300));
      const r = await resolveElement(tab.id, opts.zoomId, '', { timeoutMs: zoomTimeout, cdpTimeoutMs: zoomTimeout, budget, skipCursor });
      if (Array.isArray(r?.rect) && r.rect.length === 4) zoomCss = r.rect;
    } catch {}
  }

  const obsArg = JSON.stringify({
    scope: opts.scope || 'viewport',
    query: opts.query || '',
    ...(String(opts.query || '').trim() ? { queryTextVersion: 1 } : {}),
    maxItems: opts.maxItems || 100,
    maxTextChars: opts.maxTextChars ?? 3000,
    idOffset: 0,
  });
  const obsTimeout = budget.remaining(10000, scaledReserve(budget, 300));
  let mainVal;
  try {
    mainVal = await evalFrame(tab.id, null, st.mainFrameId, `__novaBrowser.observe(${obsArg})`, {
      timeoutMs: obsTimeout,
      cdpTimeoutMs: obsTimeout,
      budget,
      skipCursor,
    });
  } catch (err) {
    throw await readOnlyTimeout(err, 'Runtime.evaluate');
  }
  const items = Array.isArray(mainVal?.items) ? [...mainVal.items] : [];
  let text = mainVal?.text || '';
  const queryScope = String(opts.query || '').trim() ? (opts.scope === 'all' ? 'all' : 'viewport') : '';
  const rawMax = Number(opts.maxTextChars ?? 3000);
  const queryMax = Number.isFinite(rawMax) ? Math.max(0, Math.min(20000, rawMax)) : 3000;
  const queryText = queryScope ? (mainVal?.queryText
    ? { ...mainVal.queryText, framesQueried: 1, framesOmitted: 0 }
    : { scope: queryScope, unsupported: true, scanLimited: true, framesQueried: 0, framesOmitted: 1 })
    : null;
  let overlay = mainVal?.overlay ?? null;
  let scrollInfo = mainVal?.scrollInfo ?? null;
  st.frameRoutes.clear();
  st.overlayFrame = null;
  st.scrollFrame = null;

  if (mainVal?.hasIframes) {
    await cdp(tab.id, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
    const tree = await cdp(tab.id, 'Page.getFrameTree', {}).catch(() => null);
    const children = [];
    collectChildFrames(tree?.frameTree, null, [], children);
    for (const child of st.childFrames.values()) {
      const ctree = await cdp(tab.id, 'Page.getFrameTree', {}, child.sessionId).catch(() => null);
      const fid = ctree?.frameTree?.frame?.id;
      if (fid && !children.some(c => c.frameId === fid)) {
        children.push({ frameId: fid, sessionId: child.sessionId, chain: [{ childFrameId: fid, parentSessionId: null }] });
      } else if (!fid && queryText) queryText.framesOmitted++;

    }
    const baseOffset = items.reduce((m, it) => Math.max(m, Number(it.id) || 0), 0);
    const topVw = (mainVal?.viewport && mainVal.viewport[0]) || 1280;
    const topVh = (mainVal?.viewport && mainVal.viewport[1]) || 800;
    if (queryText) {
      if (!tree?.frameTree || children.length === 0) queryText.framesOmitted++;
      queryText.framesOmitted += Math.max(0, children.length - 6);
    }
    const childResults = await Promise.all(children.slice(0, 6).map(async (child, idx) => {
      try {
        const [ox, oy, sx, sy, clip, queryClip] = await iframeTransform(tab.id, child.chain, queryScope);
        if (queryText && (!queryClip || queryClip[0] >= queryClip[2] || queryClip[1] >= queryClip[3] || sx <= 0 || sy <= 0)) return { outsideScope: true };
        const fArg = JSON.stringify({
          scope: opts.scope || 'viewport',
          query: opts.query || '',
          ...(queryText ? { queryTextVersion: 1 } : {}),
          maxItems: 40,
          maxTextChars: queryText ? queryMax : 1000,
          ...(queryText && queryScope === 'viewport' ? { queryTextClip: [
            (queryClip[0]-ox)/sx, (queryClip[1]-oy)/sy, (queryClip[2]-ox)/sx, (queryClip[3]-oy)/sy,
          ] } : {}),
          idOffset: baseOffset + idx * 64,
        });
        const childTimeout = budget.remaining(6000, scaledReserve(budget, 300));
        const fval = await evalFrame(tab.id, child.sessionId, child.frameId, `__novaBrowser.observe(${fArg})`, {
          timeoutMs: childTimeout,
          cdpTimeoutMs: childTimeout,
          budget,
        });
        return { child, ox, oy, sx, sy, clip, fval };
      } catch {
        return null;
      }
    }));
    for (const entry of childResults) {
      if (!entry) {
        if (queryText) queryText.framesOmitted++;
        continue;
      }
      if (entry.outsideScope) continue;
      const { child, ox, oy, sx, sy, clip, fval } = entry;
      for (const it of fval?.items || []) {
        const tx = ox + it.x * sx;
        const ty = oy + it.y * sy;
        if (tx < clip[0] || tx > clip[2] || ty < clip[1] || ty > clip[3]
            || tx < 0 || tx > topVw || ty < 0 || ty > topVh) {
          continue;
        }
        it.x = Math.round(tx);
        it.y = Math.round(ty);
        if (Array.isArray(it.rect) && it.rect.length === 4) {
          it.rect = [
            Math.round(ox + it.rect[0] * sx),
            Math.round(oy + it.rect[1] * sy),
            Math.round(it.rect[2] * sx),
            Math.round(it.rect[3] * sy),
          ];
        }
        st.frameRoutes.set(Number(it.id), child);
        items.push(it);
      }
      // Promote active iframe overlay (dropdown/modal inside embedded iframe) to top-level coordinates.
      if (!overlay && fval?.overlay) {
        const fov = { ...fval.overlay };
        if (Array.isArray(fov.rect) && fov.rect.length === 4) {
          fov.rect = [Math.round(ox + fov.rect[0] * sx), Math.round(oy + fov.rect[1] * sy), Math.round(fov.rect[2] * sx), Math.round(fov.rect[3] * sy)];
        }
        if (Array.isArray(fov.outsidePoint) && fov.outsidePoint.length === 2) {
          fov.outsidePoint = [Math.round(ox + fov.outsidePoint[0] * sx), Math.round(oy + fov.outsidePoint[1] * sy)];
        }
        overlay = fov;
        st.overlayFrame = child;
      }
      // Promote large scrollable iframe as primary scrollInfo when top frame itself doesn't scroll.
      const fvp = fval?.viewport || [0, 0];
      const fMore = Number(fval?.scrollInfo?.moreBelow || 0);
      const curMore = Number(scrollInfo?.moreBelow || 0);
      if (curMore <= 80 && fMore > 80 && fvp[0] * sx >= 300 && fvp[1] * sy >= 200) {
        if (!st.scrollFrame || fMore > curMore) {
          scrollInfo = fval.scrollInfo;
          st.scrollFrame = child;
        }
      }
      if (queryText && !queryText.unsupported) {
        const childText = fval?.queryText;
        if (!childText) {
          queryText.framesOmitted++;
          queryText.scanLimited = true;
        } else {
          queryText.framesQueried++;
          queryText.scannedNodes += childText.scannedNodes || 0;
          queryText.matchedBlocks += childText.matchedBlocks || 0;
          queryText.scanLimited ||= childText.scanLimited === true;
          queryText.outputLimited ||= childText.outputLimited === true;
          // Each returned block is a complete line; retain it without slicing.
          for (const line of String(fval?.text || '').split('\n').filter(Boolean)) {
            if (text.length + (text ? 1 : 0) + line.length > queryMax) {
              queryText.outputLimited = true;
              continue;
            }
            text = text ? `${text}\n${line}` : line;
            queryText.returnedBlocks++;
          }
        }
      } else if (fval?.text) text = text ? `${text}\n${fval.text}` : fval.text;
    }
  }
  if (queryText?.framesOmitted) queryText.scanLimited = true;

  let screenshotB64 = null, screenshotError = null;
  if (opts.screenshot !== false) {
    const hideCursor = opts.clean === true && st.cursorActive && !skipCursor;
    try {
      if (hideCursor) {
        await evalCursor(tab.id, '__novaBrowser?.cursor?.dismiss?.(true)', { timeoutMs: cursorTimeout(budget, 1500), budget, skipCursor });
      }
      try {
        screenshotB64 = await runWindowShot(tab, async () => {
          await ensureVisibleForShot(tab);
          const shot = await cdp(
            tab.id,
            'Page.captureScreenshot',
            { format: 'jpeg', quality: 85, fromSurface: true },
            null,
            budget.remaining(10000, scaledReserve(budget, 200)),
          );
          return shot?.data || null;
        }, budget);
      } finally {
        if (hideCursor && st.cursorActive) {
          await evalCursor(
            tab.id,
            st.cursor ? `__novaBrowser?.cursor?.show?.(${st.cursor[0]},${st.cursor[1]})` : '__novaBrowser?.cursor?.show?.()',
            { timeoutMs: cursorTimeout(budget, 1500), budget, skipCursor },
          );
        }
      }
    } catch (err) {
      screenshotError = String(err?.message || err);
    }
  }

  return {
    url: mainVal?.url || tab.url || '',
    title: mainVal?.title || tab.title || '',
    readyState: mainVal?.readyState || 'complete',
    ...(mainVal?.loadingState ? { loadingState: mainVal.loadingState } : {}),
    viewport: mainVal?.viewport || [1280, 800, 1],
    scroll: mainVal?.scroll || [0, 0, 1280, 800],
    scrollInfo,
    cursor: mainVal?.cursor || st.cursor,
    focused: mainVal?.focused ?? null,
    overlay,
    items,
    text,
    ...(queryText ? { queryText } : {}),
    observeMs: mainVal?.observeMs || 0,
    screenshotB64,
    screenshotError,
    zoomCss,
    visualViewport: mainVal?.visualViewport || null,
  };
}

function parseKeySpec(name) {
  const parts = String(name || '').split('+').map(s => s.trim());
  const base = parts.pop();
  if (!base) return null;
  let modifiers = 0;
  for (const m of parts) {
    if (m === 'Alt' || m === 'Option') modifiers |= 1;
    else if (m === 'Control' || m === 'Ctrl') modifiers |= 2;
    else if (m === 'Meta' || m === 'Cmd' || m === 'Command') modifiers |= 4;
    else if (m === 'Shift') modifiers |= 8;
    else return null;
  }
  const named = {
    Enter: ['Enter', 'Enter', 13], Return: ['Enter', 'Enter', 13],
    Tab: ['Tab', 'Tab', 9], Escape: ['Escape', 'Escape', 27], Esc: ['Escape', 'Escape', 27],
    Backspace: ['Backspace', 'Backspace', 8], Delete: ['Delete', 'Delete', 46], Del: ['Delete', 'Delete', 46],
    Home: ['Home', 'Home', 36], End: ['End', 'End', 35],
    PageUp: ['PageUp', 'PageUp', 33], PageDown: ['PageDown', 'PageDown', 34],
    ArrowLeft: ['ArrowLeft', 'ArrowLeft', 37], Left: ['ArrowLeft', 'ArrowLeft', 37],
    ArrowUp: ['ArrowUp', 'ArrowUp', 38], Up: ['ArrowUp', 'ArrowUp', 38],
    ArrowRight: ['ArrowRight', 'ArrowRight', 39], Right: ['ArrowRight', 'ArrowRight', 39],
    ArrowDown: ['ArrowDown', 'ArrowDown', 40], Down: ['ArrowDown', 'ArrowDown', 40],
    Space: [' ', 'Space', 32], ' ': [' ', 'Space', 32],
  };
  let spec = named[base];
  if (!spec && /^F([1-9]|1[0-2])$/.test(base)) {
    const n = Number(base.slice(1));
    spec = [base, base, 111 + n];
  }
  if (!spec && base.length === 1 && /^[a-zA-Z0-9]$/.test(base) && (modifiers & 7)) {
    const up = base.toUpperCase();
    const key = (modifiers & 8) ? up : base.toLowerCase();
    const code = /^\d$/.test(up) ? `Digit${up}` : `Key${up}`;
    spec = [key, code, up.charCodeAt(0)];
  }
  if (!spec) return null;
  const [key, code, vk] = spec;
  let command = null;
  if (modifiers === 2 || modifiers === 4) {
    if (vk === 65) command = 'selectAll';
    else if (vk === 67) command = 'copy';
    else if (vk === 88) command = 'cut';
    else if (vk === 86) command = 'paste';
  }
  return { key, code, vk, modifiers, command };
}

async function moveCursor(tabId, x, y, durationMs, budget, skipCursor = false) {
  const st = getState(tabId);
  if (!skipCursor && (!isHeadlessRuntime() || st.recording)) {
    st.cursorActive = true;
    await evalCursor(
      tabId,
      `__novaBrowser.cursor.moveTo(${x.toFixed(1)},${y.toFixed(1)},${durationMs})`,
      { timeoutMs: cursorTimeout(budget, Math.max(1500, durationMs + 1000)), budget, skipCursor },
    );
  }
  st.cursor = [x, y];
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
}

async function clickPoint(tabId, x, y, button = 'left', clicks = 1, budget, skipCursor = false) {
  await evalCursor(
    tabId,
    `__novaBrowser.cursor.click(${x.toFixed(1)},${y.toFixed(1)})`,
    { timeoutMs: cursorTimeout(budget, 1500), budget, skipCursor },
  );
  const count = Math.max(1, Math.min(2, clicks));
  for (let n = 1; n <= count; n++) {
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: n });
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: n });
  }
}

async function pressKey(tabId, keyName, showBadge = true, budget, skipCursor = false) {
  const spec = parseKeySpec(keyName);
  if (!spec) throw Error(`不支持的按键：${keyName}`);
  const st = getState(tabId);
  if (showBadge && st.mainFrameId) {
    await evalCursor(
      tabId,
      `__novaBrowser.cursor.badge(${JSON.stringify(keyName)})`,
      { timeoutMs: cursorTimeout(budget, 1500), budget, skipCursor },
    );
  }
  const down = { type: 'keyDown', key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.vk, modifiers: spec.modifiers };
  if (spec.command) down.commands = [spec.command];
  const up = { type: 'keyUp', key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.vk, modifiers: spec.modifiers };
  await cdp(tabId, 'Input.dispatchKeyEvent', down);
  await cdp(tabId, 'Input.dispatchKeyEvent', up);
}

// The tab lane is serial. Capture here, inside the single real act, never by replaying it.
// Keep only bounded, tab-local frames. No extension storage, desktop capture or audio.
async function recordedAct(tab, args, budget, signal) {
  const st = await attach(tab, budget);
  const safePage = () => evalFrame(tab.id, null, st.mainFrameId,
    '!document.querySelector(\'input[type=password],input[autocomplete="one-time-code"],input[autocomplete^="cc-"]\')',
    { timeoutMs: 600, budget }).catch(() => false);
  if (!await safePage()) return doAct(tab, args, budget, signal);
  const MAX_RECORD_FRAMES = 160;
  const MAX_RECORD_BYTES = 12 << 20;
  const frames = [];
  let bytes = 0, invalid = false, started = false, ready;
  const firstFrame = new Promise(resolve => { ready = resolve; });
  if (!/^https?:\/\//i.test(tab.url) || !URL.canParse(tab.url)) return doAct(tab, args, budget, signal);
  const origin = new URL(tab.url).origin;
  let start, timer, stopping, inWait = false;
  const stop = () => stopping ??= cdp(tab.id, 'Page.stopScreencast', {}, null, 800).catch(() => {});
  const discard = () => {
    invalid = true;
    frames.length = 0;
    bytes = 0;
    void stop();
  };
  const thinFrames = () => {
    if (frames.length <= 2) return false;
    const kept = [frames[0]];
    for (let i = 1; i < frames.length - 1; i += 2) kept.push(frames[i]);
    kept.push(frames[frames.length - 1]);
    if (kept.length >= frames.length) return false;
    frames.length = 0;
    bytes = 0;
    for (const f of kept) {
      frames.push(f);
      bytes += f.data.length;
    }
    return true;
  };
  st.recording = {
    frame(data) {
      const ms = Date.now() - start;
      const minInterval = inWait ? 250 : 60;
      if (invalid || stopping || !data || data === frames.at(-1)?.data || ms - (frames.at(-1)?.ms ?? -minInterval) < minInterval) return;
      while ((frames.length >= MAX_RECORD_FRAMES || bytes + data.length > MAX_RECORD_BYTES) && thinFrames()) {}
      if (frames.length >= MAX_RECORD_FRAMES || bytes + data.length > MAX_RECORD_BYTES) return;
      bytes += data.length;
      frames.push({ ms, data });
      ready();
    },
    wait(active) { inWait = Boolean(active); },
    navigate(url) {
      let sameOrigin = false;
      try { sameOrigin = !!url && new URL(url).origin === origin; } catch {}
      if (!sameOrigin || /login|sign[-_]?in|oauth|captcha|password|[?&]token=/i.test(url)) discard();
    },
  };
  try {
    try {
      await runWindowShot(tab, async () => {
        await ensureVisibleForShot(tab);
        start = Date.now();
        timer = setTimeout(() => { void stop(); }, 30000);
        await cdp(tab.id, 'Page.startScreencast', {
          format: 'jpeg', quality: 80, maxWidth: 1440, maxHeight: 1080, everyNthFrame: 1,
        }, null, 800);
        await Promise.race([firstFrame, sleep(500)]);
        started = frames.length > 0;
      }, budget);
    } catch { discard(); }
    if (!started || invalid) {
      discard();
      delete st.recording;
      return doAct(tab, args, budget, signal);
    }
    const result = await doAct(tab, args, budget, signal);
    const endMs = Date.now() - start;
    await stop();
    if (!invalid && (result.ok || result.completed > 0) && result.executed !== false &&
        !result.openedTabs.length && result.view?.screenshotB64 && await safePage() && !invalid) {
      result.recording = { frames, endMs };
    }
    return result;
  } finally {
    clearTimeout(timer);
    await stop();
    if (started && isHeadlessRuntime() && st.cursorActive) await dismissTabCursor(tab.id, true).catch(() => {});
    delete st.recording;
  }
}

async function doAct(tab, args, budgetOrExpiresAt, signal) {
  const started = Date.now();
  const budget = asBudget(budgetOrExpiresAt);
  const steps = Array.isArray(args.steps) ? args.steps : [];
  const shouldView = Boolean(args.viewOpts) && args.view !== false && args.skipView !== true && args.viewOpts?.skipView !== true;
  const skipCursor = Boolean(args.skipCursor || args.viewOpts?.skipCursor) || (isHeadlessRuntime() && !tabState.get(tab.id)?.recording);
  const waitOnlyNoView = !shouldView && steps.length > 0 && steps.every(s => s.op === 'wait');
  const st = waitOnlyNoView ? getState(tab.id) : await attach(tab, budget);
  let seenMutationSeq = tabMutationSeq;
  const beforeTabs = await inventory();
  const beforeTags = new Set(beforeTabs.map(t => t.tag));
  const sourceTag = args.tabTag;
  const isMac = navigator.userAgent.includes('Macintosh');
  const glideMs = st.recording ? 220 : (steps.length > 2 ? 90 : 140);
  const viewReserveMs = shouldView ? 4500 : 500;

  const actions = [];
  let completed = 0;
  let error = null;
  let mayNavigate = false;
  let anyDispatched = false;
  let executed;
  let clipboard;

  for (const step of steps) {
    if (signal?.aborted) {
      error = String(signal.reason?.message || '用户已接管浏览器，AI 操作已暂停');
      break;
    }
    let stepDispatched = false;
    try {
      if (step.op === 'click') {
        mayNavigate = true;
        let x = step.x, y = step.y, desc = 'target';
        if (step.id !== undefined && step.id !== null) {
          const r = await runReadOnlyWithGrace(
            budget,
            timeoutMs => resolveElement(tab.id, step.id, 'click', { timeoutMs, cdpTimeoutMs: timeoutMs, budget }),
            { reserveMs: viewReserveMs },
          );
          x = r.x; y = r.y;
          desc = `[${step.id}] "${r.name || ''}"`;
        }
        stepDispatched = true; anyDispatched = true;
        await moveCursor(tab.id, x, y, glideMs, budget, skipCursor);
        await clickPoint(tab.id, x, y, step.button || 'left', step.clicks || 1, budget, skipCursor);
        actions.push(`clicked ${desc}`);
      } else if (step.op === 'type') {
        let targetDesc = 'focused';
        let isSelect = false;
        const route = (step.id !== undefined && step.id !== null) ? st.frameRoutes.get(Number(step.id)) : null;
        const targetSid = route ? route.sessionId : null;
        const targetFid = route ? route.frameId : st.mainFrameId;
        if (step.id !== undefined && step.id !== null) {
          const r = await runReadOnlyWithGrace(
            budget,
            timeoutMs => resolveElement(tab.id, step.id, 'type', { timeoutMs, cdpTimeoutMs: timeoutMs, budget }),
            { reserveMs: viewReserveMs },
          );
          isSelect = r?.tag === 'select';
          stepDispatched = true; anyDispatched = true;
          await moveCursor(tab.id, r.x, r.y, glideMs, budget, skipCursor);
          if (!isSelect) {
            await clickPoint(tab.id, r.x, r.y, 'left', 1, budget, skipCursor);
            await sleep(15);
            await evalFrame(tab.id, targetSid, targetFid, `__novaBrowser.focusEditableTarget(${Number(step.id)})`, { budget }).catch(() => {});
          }
          targetDesc = `[${step.id}]`;
        } else if (typeof step.x === 'number' && typeof step.y === 'number') {
          stepDispatched = true; anyDispatched = true;
          await moveCursor(tab.id, step.x, step.y, glideMs, budget, skipCursor);
          await clickPoint(tab.id, step.x, step.y, 'left', 1, budget, skipCursor);
          await sleep(15);
          targetDesc = 'target';
        }
        stepDispatched = true; anyDispatched = true;
        if (isSelect) {
          const sel = await evalFrame(tab.id, targetSid, targetFid, `__novaBrowser.selectOption(${Number(step.id)},${JSON.stringify(step.text || '')})`, { budget });
          actions.push(`selected "${sel?.selected || step.text || ''}" in ${targetDesc}`);
        } else {
          if (step.clear !== false) {
            await pressKey(tab.id, isMac ? 'Meta+A' : 'Ctrl+A', false, budget, skipCursor);
            await pressKey(tab.id, 'Backspace', false, budget, skipCursor);
            await evalFrame(tab.id, targetSid, targetFid, '__novaBrowser.ensureCleared()', { budget }).catch(() => {});
          }
          if (step.text) {
            await cdp(tab.id, 'Input.insertText', { text: step.text });
          }
          if (step.submit === true) {
            mayNavigate = true;
            await sleep(15);
            await pressKey(tab.id, 'Enter', true, budget, skipCursor);
          }
          actions.push(`typed "${String(step.text || '').slice(0, 40)}" into ${targetDesc}${step.submit ? ' + Enter' : ''}`);
        }
      } else if (step.op === 'hover') {
        let x = step.x, y = step.y, desc = 'target';
        if (step.id !== undefined && step.id !== null) {
          const r = await runReadOnlyWithGrace(
            budget,
            timeoutMs => resolveElement(tab.id, step.id, 'hover', { timeoutMs, cdpTimeoutMs: timeoutMs, budget }),
            { reserveMs: viewReserveMs },
          );
          x = r.x; y = r.y; desc = `[${step.id}]`;
        }
        stepDispatched = true; anyDispatched = true;
        await moveCursor(tab.id, x, y, glideMs, budget, skipCursor);
        actions.push(`hovered ${desc}`);
      } else if (step.op === 'drag') {
        const dur = Math.max(80, Math.min(1500, step.durationMs || 240));
        const segs = Math.max(6, Math.min(28, Math.round(dur / 16)));
        stepDispatched = true; anyDispatched = true;
        await moveCursor(tab.id, step.x1, step.y1, glideMs, budget, skipCursor);
        await evalCursor(tab.id, `__novaBrowser.cursor.drag('start',${step.x1.toFixed(1)},${step.y1.toFixed(1)})`, { timeoutMs: cursorTimeout(budget, 1500), budget, skipCursor });
        await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: step.x1, y: step.y1, button: 'left', buttons: 1, clickCount: 1 });
        for (let i = 1; i <= segs; i++) {
          if (signal?.aborted) break;
          const t = i / segs;
          const ease = t * t * (3 - 2 * t);
          const nx = step.x1 + (step.x2 - step.x1) * ease;
          const ny = step.y1 + (step.y2 - step.y1) * ease;
          await evalCursor(tab.id, `__novaBrowser.cursor.drag('move',${nx.toFixed(1)},${ny.toFixed(1)})`, { timeoutMs: cursorTimeout(budget, 1500), budget, skipCursor });
          await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: nx, y: ny, button: 'left', buttons: 1 });
          await sleep(Math.round(dur / segs), signal).catch(() => {});
        }
        await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: step.x2, y: step.y2, button: 'left', clickCount: 1 });
        await evalCursor(tab.id, `__novaBrowser.cursor.drag('end',${step.x2.toFixed(1)},${step.y2.toFixed(1)})`, { timeoutMs: cursorTimeout(budget, 1500), budget, skipCursor });
        st.cursor = [step.x2, step.y2];
        actions.push('dragged');
      } else if (step.op === 'scroll') {
        const dx = Number(step.dx) || 0;
        const dy = Number(step.dy) || 0;
        const targetId = step.id !== undefined && step.id !== null ? Number(step.id) : null;
        const route = targetId !== null
          ? st.frameRoutes.get(targetId) || null
          : (typeof step.x !== 'number' && typeof step.y !== 'number' ? st.scrollFrame : null);
        const targetSid = route ? route.sessionId : null;
        const targetFid = route ? route.frameId : st.mainFrameId;
        const info = await runReadOnlyWithGrace(
          budget,
          timeoutMs => evalFrame(tab.id, targetSid, targetFid, `__novaBrowser.scrollTarget(${targetId === null ? 'null' : targetId})`, { timeoutMs, cdpTimeoutMs: timeoutMs, budget }),
          { reserveMs: viewReserveMs },
        ).catch(() => null);
        let x = typeof step.x === 'number' ? step.x : (info?.x ?? 640);
        let y = typeof step.y === 'number' ? step.y : (info?.y ?? 400);
        if (route && info && typeof step.x !== 'number' && typeof step.y !== 'number') {
          const [ox, oy, sx, sy] = await iframeTransform(tab.id, route.chain).catch(() => [0, 0, 1, 1]);
          x = ox + x * sx;
          y = oy + y * sy;
        } else if (targetId !== null && !info) {
          const r = await runReadOnlyWithGrace(
            budget,
            timeoutMs => resolveElement(tab.id, targetId, '', { timeoutMs, cdpTimeoutMs: timeoutMs, budget }),
            { reserveMs: viewReserveMs },
          );
          x = r.x; y = r.y;
        }
        const beforeTop = Number(info?.top ?? 0);
        const beforeLeft = Number(info?.left ?? 0);
        stepDispatched = true; anyDispatched = true;
        await moveCursor(tab.id, x, y, 60, budget, skipCursor);
        await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: dx, deltaY: dy });
        await sleep(60);
        const after = await evalFrame(tab.id, targetSid, targetFid,
          `__novaBrowser.verifyOrFallbackScroll(${targetId === null ? 'null' : targetId},${dx},${dy},${beforeTop},${beforeLeft})`, { budget }).catch(() => null);
        if ((after?.canvasScroll || info?.canvasScroll) && Number(after?.maxY ?? info?.maxY ?? 0) === 0) {
          actions.push(`scrolled canvas dx=${dx} dy=${dy} (canvas manages viewport; check screenshot or use export/name-box/PageDown)`);
        } else if (after && Number.isFinite(after.afterTop)) {
          actions.push(`scrolled y: ${after.beforeTop} -> ${after.afterTop}/${after.maxY}`);
        } else {
          actions.push(`scrolled dx=${dx} dy=${dy}`);
        }
      } else if (step.op === 'press') {
        if (String(step.key || '').toLowerCase() === 'enter') mayNavigate = true;
        const isCopy = /^(Ctrl|Control|Meta|Cmd)\+C$/i.test(String(step.key || '').trim());
        if (isCopy) {
          let origin;
          try {
            const u = new URL(tab.url || '');
            if (u.protocol === 'http:' || u.protocol === 'https:') origin = u.origin;
          } catch {}
          if (origin) {
            await cdp(tab.id, 'Browser.grantPermissions', {
              permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
              origin,
            }).catch(() => {});
          }
        }
        stepDispatched = true; anyDispatched = true;
        await pressKey(tab.id, step.key, true, budget, skipCursor);
        actions.push(`pressed ${step.key}`);
        if (isCopy && st.mainFrameId) {
          await sleep(120);
          const clipVal = await evalFrame(
            tab.id,
            null,
            st.mainFrameId,
            '__novaBrowser.readClipboardPayload ? __novaBrowser.readClipboardPayload() : navigator.clipboard.readText().then(text => ({ ok: true, text })).catch(e => ({ ok: false, error: String(e?.message || e) }))',
            { timeoutMs: Math.min(2000, budget.remaining(2000, viewReserveMs)), budget },
          ).catch(err => ({ ok: false, error: String(err?.message || err) }));
          if (clipVal && clipVal.ok) {
            clipboard = {
              text: typeof clipVal.text === 'string' ? clipVal.text : '',
              ...(clipVal.truncated ? { truncated: true, totalChars: clipVal.totalChars } : {}),
              ...(Array.isArray(clipVal.htmlImages) && clipVal.htmlImages.length ? { htmlImages: clipVal.htmlImages } : {}),
            };
          } else {
            clipboard = {
              unavailable: true,
              notice: `剪贴板读取失败（${clipVal?.error || 'permission denied'}）；若为在线表格且含图片，请通过菜单导出为 .xlsx（勿导出 .csv，CSV 会丢图）后用 read(path="...xlsx", sheet=...) 按页签读取`,
            };
          }
        }
      } else if (step.op === 'dismiss') {
        mayNavigate = true;
        let ovRoute = null;
        let ov = await runReadOnlyWithGrace(
          budget,
          timeoutMs => evalFrame(tab.id, null, st.mainFrameId, '__novaBrowser.overlayState()', { timeoutMs, cdpTimeoutMs: timeoutMs, budget }),
          { reserveMs: viewReserveMs, maxAttempts: 2 },
        ).catch(() => ({ open: false }));
        if (!ov?.open && st.overlayFrame) {
          const fov = await runReadOnlyWithGrace(
            budget,
            timeoutMs => evalFrame(tab.id, st.overlayFrame.sessionId, st.overlayFrame.frameId, '__novaBrowser.overlayState()', { timeoutMs, cdpTimeoutMs: timeoutMs, budget }),
            { reserveMs: viewReserveMs, maxAttempts: 2 },
          ).catch(() => null);
          if (fov?.open) {
            ovRoute = st.overlayFrame;
            const [ox, oy, sx, sy] = await iframeTransform(tab.id, ovRoute.chain).catch(() => [0, 0, 1, 1]);
            ov = { ...fov };
            if (Array.isArray(ov.outsidePoint) && ov.outsidePoint.length === 2) {
              ov.outsidePoint = [ox + ov.outsidePoint[0] * sx, oy + ov.outsidePoint[1] * sy];
            }
          }
        }
        const pt = (ov?.open && Array.isArray(ov.outsidePoint) && ov.outsidePoint.length === 2)
          ? ov.outsidePoint
          : (Array.isArray(ov?.safeBlankPoint) && ov.safeBlankPoint.length === 2 ? ov.safeBlankPoint : null);
        stepDispatched = true; anyDispatched = true;
        if (pt) {
          const [ox, oy] = pt;
          await moveCursor(tab.id, ox, oy, glideMs, budget, skipCursor);
          await clickPoint(tab.id, ox, oy, 'left', 1, budget, skipCursor);
          await sleep(140);
          const checkSid = ovRoute ? ovRoute.sessionId : null;
          const checkFid = ovRoute ? ovRoute.frameId : st.mainFrameId;
          const after = await evalFrame(tab.id, checkSid, checkFid, '__novaBrowser.overlayState()', { timeoutMs: budget.remaining(10000, viewReserveMs), budget }).catch(() => ({ open: false }));
          if (ov?.open && after?.open) {
            await pressKey(tab.id, 'Escape', true, budget, skipCursor);
            await sleep(80);
            actions.push('dismissed overlay (clicked blank space + Escape)');
          } else {
            actions.push('dismissed overlay by clicking blank space');
          }
        } else {
          await pressKey(tab.id, 'Escape', true, budget, skipCursor);
          await sleep(80);
          actions.push('pressed Escape to dismiss overlay');
        }
      } else if (step.op === 'wait') {
        await evalCursor(tab.id, '__novaBrowser?.cursor?.keepAlive?.()', { timeoutMs: cursorTimeout(budget, 1500), budget, skipCursor });
        st.recording?.wait(true);
        try {
          await sleep(Math.min(10000, Math.max(0, Number(step.ms) || 250)), signal);
        } finally {
          st.recording?.wait(false);
        }
        actions.push(`waited ${step.ms || 250}ms`);
      } else if (step.op === 'upload') {
        const expr = `(()=>{const ns=document.querySelectorAll(${JSON.stringify(step.selector)});if(ns.length!==1)throw Error('selector必须唯一匹配file input');const el=ns[0];if(!(el instanceof HTMLInputElement)||el.type!=='file'||el.disabled)throw Error('目标不是可用的file input');return el;})()`;
        const rep = await runReadOnlyWithGrace(
          budget,
          async timeoutMs => {
            const ctx = await ensureWorld(tab.id, null, st.mainFrameId, { budget, timeoutMs });
            return cdp(tab.id, 'Runtime.evaluate', { expression: expr, contextId: ctx, returnByValue: false }, null, timeoutMs);
          },
          { reserveMs: viewReserveMs },
        );
        if (rep?.exceptionDetails) throw Error(rep.exceptionDetails.exception?.description || '上传校验失败');
        const objectId = rep?.result?.objectId;
        if (!objectId) throw Error('未取得 file input');
        stepDispatched = true; anyDispatched = true;
        try {
          await cdp(tab.id, 'DOM.setFileInputFiles', { objectId, files: step.files });
        } finally {
          await cdp(tab.id, 'Runtime.releaseObject', { objectId }).catch(() => {});
        }
        actions.push(`uploaded ${step.files.length} file(s)`);
      } else {
        throw Error(`未知动作：${step.op}`);
      }
      completed++;
    } catch (err) {
      if (!stepDispatched && err?.readOnlyTimeout) {
        const suffix = err.method ? ` (${err.method})` : '';
        const retryNote = err.attempts > 1 ? `，已自动重试 ${err.attempts - 1} 次` : '';
        if (completed === 0 && !anyDispatched) {
          executed = false;
          error = `页面主线程繁忙，定位目标超时（动作尚未执行${retryNote}）；请根据最新视图继续${suffix}`;
        } else {
          error = `页面主线程繁忙，定位第 ${completed + 1} 步目标超时（当前步骤尚未执行${retryNote}）；请先核对前 ${completed} 步结果与最新视图${suffix}`;
        }
      } else {
        error = String(err?.message || err);
      }
      break;
    }
    if (completed < steps.length && seenMutationSeq !== tabMutationSeq) {
      seenMutationSeq = tabMutationSeq;
      const curTabs = await inventory();
      const openedNow = curTabs.filter(t => !beforeTags.has(t.tag) && t.openerTag === sourceTag);
      if (openedNow.length) break;
    }
  }

  if (signal?.aborted) {
    return {
      ok: false,
      completed,
      ...(executed === false ? { executed: false } : {}),
      error: error || String(signal.reason?.message || '用户已接管浏览器，AI 操作已暂停'),
      actions,
      openedTabs: [],
      view: null,
      actionMs: Date.now() - started,
    };
  }

  if (!error) {
    if (mayNavigate) {
      await sleep(30);
      const freshTab = await chrome.tabs.get(tab.id).catch(() => null);
      if (st.loading || freshTab?.status !== 'complete' || freshTab?.pendingUrl) {
        await waitForLoad(tab.id, 4500, budget);
      } else if (st.mainFrameId && (shouldView || st.contexts.has(`:${st.mainFrameId}`))) {
        await evalFrame(tab.id, null, st.mainFrameId, '__novaBrowser.waitQuiet(80, 600)', { timeoutMs: budget.remaining(4500, viewReserveMs), budget, skipCursor }).catch(() => {});
      }
    } else {
      await sleep(15);
    }
  }

  const afterTabs = await inventory();
  const openedTabs = afterTabs.filter(t => !beforeTags.has(t.tag) && t.openerTag === sourceTag);
  let targetTab = tab;
  if (openedTabs.length === 1 && openedTabs[0].controllable) {
    try {
      targetTab = await resolveTag(openedTabs[0].tag);
      await waitForLoad(targetTab.id, 4500, budget);
    } catch {}
  }

  let viewPart = {};
  if (shouldView) {
    if (!error && st.recording) await sleep(300);
    const viewOpts = error ? { ...args.viewOpts, skipCursor: true } : args.viewOpts;
    viewPart = await tryView(targetTab, viewOpts, budget);
  }
  return {
    ok: !error,
    completed,
    ...(executed === false ? { executed: false } : {}),
    error,
    actions,
    openedTabs,
    view: viewPart.view ?? null,
    ...(viewPart.viewError ? { viewError: viewPart.viewError } : {}),
    ...(clipboard !== undefined ? { clipboard } : {}),
    actionMs: Date.now() - started,
    ...(budget.cursorMs > 0 ? { cursorMs: budget.cursorMs } : {}),
    ...(budget.lockWaitMs > 0 ? { lockWaitMs: budget.lockWaitMs } : {}),
  };
}

// -------------------- DevTools Ring Buffer --------------------
function recordDevtools(tabId, method, params) {
  const log = tabState.get(tabId)?.devtools;
  if (!log) return;
  const push = entry => { log.console.push(entry); if (log.console.length > DEVTOOLS_LIMIT) log.console.shift(); };
  if (method === 'Runtime.consoleAPICalled') {
    push({ source: 'console', level: params.type, text: clip((params.args || []).map(remoteText).join(' ')), time: params.timestamp, ...frameAt(params.stackTrace) });
  } else if (method === 'Runtime.exceptionThrown') {
    const d = params.exceptionDetails || {};
    push({ source: 'exception', level: 'error', text: clip(d.exception?.description || d.text), time: params.timestamp, url: clip(d.url, 2048), line: d.lineNumber + 1 });
  } else if (method === 'Log.entryAdded') {
    const e = params.entry || {};
    push({ source: e.source, level: e.level, text: clip(e.text), time: e.timestamp, url: clip(e.url, 2048), line: e.lineNumber === undefined ? undefined : e.lineNumber + 1 });
  } else if (method === 'Network.requestWillBeSent') {
    log.network.delete(params.requestId);
    log.network.set(params.requestId, {
      requestId: params.requestId,
      method: params.request?.method,
      url: clip(params.request?.url, 2048),
      type: params.type,
      startedAt: Math.round((params.wallTime || 0) * 1000),
      start: params.timestamp,
      ...(params.request?.postData ? { postData: clip(params.request.postData) } : {}),
    });
    if (log.network.size > DEVTOOLS_LIMIT) log.network.delete(log.network.keys().next().value);
  } else {
    const req = log.network.get(params.requestId);
    if (!req) return;
    if (method === 'Network.responseReceived') Object.assign(req, { status: params.response?.status, statusText: params.response?.statusText, mimeType: params.response?.mimeType, type: params.type || req.type });
    else if (method === 'Network.loadingFinished') Object.assign(req, { finished: true, encodedBytes: params.encodedDataLength, durationMs: req.start !== undefined ? Math.round((params.timestamp - req.start) * 1000) : undefined });
    else if (method === 'Network.loadingFailed') Object.assign(req, { failed: true, errorText: params.errorText, canceled: params.canceled, blockedReason: params.blockedReason, durationMs: req.start !== undefined ? Math.round((params.timestamp - req.start) * 1000) : undefined });
  }
}

async function doDebug(tab, args, expiresAt) {
  const options = args?.devtools ?? args ?? {};
  if (typeof options !== 'object' || Array.isArray(options)) throw Error('devtools 必须为对象');
  const kind = options.kind ?? 'all';
  if (!['all', 'console', 'network'].includes(kind)) throw Error('devtools.kind 必须为 all/console/network');
  const limit = options.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > DEVTOOLS_LIMIT) throw Error(`devtools.limit 必须为 1–${DEVTOOLS_LIMIT} 的整数`);
  for (const key of ['query', 'level', 'requestId']) {
    if (options[key] !== undefined && typeof options[key] !== 'string') throw Error(`devtools.${key} 必须为字符串`);
  }
  const st = await attach(tab, expiresAt);
  if (!st.devtools) {
    st.devtools = { since: Date.now(), console: [], network: new Map() };
    try {
      for (const m of ['Runtime.enable', 'Log.enable', 'Network.enable']) {
        await cdp(tab.id, m, {}, null, deadlineRemaining(expiresAt, 10000));
      }
    } catch (err) {
      st.devtools = null;
      throw err;
    }
  }
  if (options.requestId) {
    if (!st.devtools.network.has(options.requestId)) throw Error('requestId 不在已记录的网络请求中，请重新用 browser_debug 查询');
    const { body, base64Encoded } = await cdp(tab.id, 'Network.getResponseBody', { requestId: options.requestId }, null, deadlineRemaining(expiresAt, 10000));
    return { tab: args.tabTag, tabTag: args.tabTag, requestId: options.requestId, base64Encoded, bodyLength: body.length, body: clip(body, 65536) };
  }
  const q = options.query ? String(options.query).toLowerCase() : '';
  const lvl = options.level || '';
  const keep = e => (!q || [e.text, e.url].some(v => v?.toLowerCase().includes(q)))
    && (!lvl || e.level === lvl || (lvl === 'error' && (e.failed || e.status >= 400)));
  const pick = list => {
    const matched = list.filter(keep);
    return { total: matched.length, items: matched.slice(-limit).map(({ start, ...entry }) => entry) };
  };
  const res = {
    tab: args.tabTag,
    tabTag: args.tabTag,
    recordingSince: st.devtools.since,
    notice: 'console 含启用前 V8 已缓存的日志；网络只记录 recordingSince 之后的请求，需完整记录可先 browser_debug 再用 browser_tabs reload 刷新。每类最多保留最新 500 条，不含跨进程 iframe。',
  };
  if (kind !== 'network') res.console = pick(st.devtools.console);
  if (kind !== 'console') {
    const allNet = [...st.devtools.network.values()];
    res.network = pick(allNet);
    if (q && res.network.total === 0 && allNet.length > 0) {
      res.network.unfilteredTotal = allNet.length;
      res.network.sampleUrls = allNet
        .filter(e => e.type === 'Fetch' || e.type === 'XHR')
        .slice(-6)
        .map(({ url }) => url);
    }
  }
  if (options.clear === true) { st.devtools.console = []; st.devtools.network.clear(); }
  return res;
}

// -------------------- Command Router --------------------
async function executeCommand(op, args = {}, meta = {}) {
  const budget = meta?.budget || createCommandBudget(meta?.expiresAt, meta?.onExtend);
  if (budget.expiresAt && Date.now() > budget.expiresAt) throw Error('命令已过期，未执行');

  if (op === 'status') {
    return {
      version: chrome.runtime.getManifest?.().version || '0.2.11',
      incognitoAllowed: await chrome.extension.isAllowedIncognitoAccess(),
    };
  }
  if (op === 'reload_ext' || (op === 'reload' && args.extension === true)) {
    setTimeout(() => chrome.runtime.reload(), 300);
    return { reloading: true };
  }
  if (op === 'cursor_hide') {
    if (args.tabTag) {
      try {
        const t = await resolveTag(args.tabTag);
        await dismissTabCursor(t.id, Boolean(args.immediate));
      } catch {}
    } else {
      for (const tabId of [...attached]) {
        await dismissTabCursor(tabId, Boolean(args.immediate));
      }
    }
    return { hidden: true };
  }
  if (op === 'set_proxy') {
    if (!chrome.proxy?.settings) return { supported: false, mode: 'direct' };
    let value = { mode: 'direct' };
    if (args.proxy) {
      if (typeof args.proxy.host !== 'string' || !args.proxy.host || !Number.isInteger(args.proxy.port) || args.proxy.port < 1 || args.proxy.port > 65535) {
        throw Error('Invalid proxy configuration');
      }
      value = {
        mode: 'fixed_servers',
        rules: {
          singleProxy: { scheme: args.proxy.scheme || 'socks5', host: args.proxy.host, port: args.proxy.port },
          bypassList: Array.isArray(args.proxy.bypassList) && args.proxy.bypassList.length ? args.proxy.bypassList : ['127.0.0.1', 'localhost', '[::1]'],
        },
      };
    }
    await new Promise((resolve, reject) => chrome.proxy.settings.set({ value, scope: 'regular' }, () => {
      const error = chrome.runtime.lastError;
      if (error) reject(Error(error.message));
      else resolve();
    }));
    return { supported: true, mode: value.mode, ...(args.proxy ? { host: args.proxy.host, port: args.proxy.port } : {}) };
  }
  if (op === 'host_capacity_inventory') {
    watchCapacity = true;
    return { tags: (await inventory()).map(tab => tab.tag) };
  }
  if (op === 'tabs') {
    const tabs = await inventory();
    const filtered = args.incognito == null ? tabs : tabs.filter(t => t.incognito === args.incognito);
    return { tabs: filtered, incognitoAllowed: await chrome.extension.isAllowedIncognitoAccess() };
  }
  if (op === 'downloads') {
    if (!chrome.downloads) throw Error('下载查询需要 Vega Chrome，请更新并重新加载扩展');
    const query = { orderBy: ['-startTime'], limit: 100 };
    if (args.downloadId !== undefined) {
      if (typeof args.downloadId !== 'string' || !/^\d+$/.test(args.downloadId) || !Number.isSafeInteger(Number(args.downloadId))) {
        throw Error('downloadId 必须为下载查询返回的 ID');
      }
      query.id = Number(args.downloadId);
    } else {
      const since = args.since ?? Date.now() - 600000;
      if (!Number.isSafeInteger(since) || since < 0 || since > 8640000000000000) {
        throw Error('since 必须为有效的 Unix 毫秒时间戳');
      }
      query.startedAfter = new Date(since).toISOString();
    }
    if (args.incognito !== undefined && typeof args.incognito !== 'boolean') throw Error('incognito必须为boolean');
    const items = await chrome.downloads.search(query);
    return {
      scope: 'browser',
      queriedAt: Date.now(),
      limit: 100,
      downloads: items
        .filter(d => args.incognito === undefined || d.incognito === args.incognito)
        .map(mapDownloadItem),
      notice: 'Chrome 下载记录为浏览器范围，不能按 tabTag 归属；按时间、URL、文件名确认目标。空列表不代表导出失败，网页可能尚在生成文件。只有 state=complete 才表示下载完成。',
    };
  }
  if (op === 'download') {
    if (!chrome.downloads?.download) throw Error('主动下载需要 Vega Chrome，请更新并重新加载扩展');
    const hasDownloadId = args.downloadId !== undefined && args.downloadId !== null && args.downloadId !== '';
    const hasUrl = typeof args.url === 'string' && args.url.trim().length > 0;
    if (!hasDownloadId && !hasUrl) throw Error('download 需要提供 url 或 downloadId');
    const requestedWait = args.waitMs === undefined || args.waitMs === null ? 15000 : Number(args.waitMs);
    if (!Number.isFinite(requestedWait) || requestedWait < 0 || requestedWait > 20000) {
      throw Error('waitMs 须为 0–20000 之间的数字');
    }
    const effectiveWait = requestedWait === 0
      ? 0
      : Math.min(Math.round(requestedWait), Math.max(0, budget.remaining(Math.round(requestedWait), 1500)));
    const waitDeadline = Date.now() + effectiveWait;

    let downloadId;
    let resumeAttempts = 0;
    let skipWait = false;
    let currentItem = null;

    if (hasDownloadId) {
      downloadId = checkDownloadId(args.downloadId);
      const found = await chrome.downloads.search({ id: downloadId });
      currentItem = found?.[0] || null;
      if (!currentItem) throw Error(`未找到下载记录：${downloadId}`);
      if (currentItem.state === 'complete') {
        skipWait = true;
      } else if (currentItem.state === 'interrupted' || currentItem.paused) {
        if (currentItem.canResume && typeof chrome.downloads.resume === 'function') {
          await chrome.downloads.resume(downloadId);
          resumeAttempts++;
        } else {
          skipWait = true;
        }
      }
    } else {
      const url = checkUrl(args.url);
      const options = { url, saveAs: false, conflictAction: 'uniquify' };
      if (args.filename !== undefined && args.filename !== null && args.filename !== '') {
        options.filename = checkDownloadFilename(args.filename);
      }
      downloadId = await chrome.downloads.download(options);
      if (!Number.isSafeInteger(downloadId)) throw Error('Chrome 未返回有效的下载 ID');
    }

    let timedOut = false;
    if (!skipWait) {
      const firstWait = await waitDownloadDone(downloadId, Math.max(0, waitDeadline - Date.now()));
      currentItem = firstWait.item;
      timedOut = firstWait.timedOut;

      let autoResumes = 0;
      while (
        currentItem?.state === 'interrupted' &&
        currentItem?.canResume === true &&
        RECOVERABLE_DOWNLOAD_ERRORS.has(currentItem.error) &&
        typeof chrome.downloads.resume === 'function' &&
        autoResumes < DOWNLOAD_RESUME_BACKOFF_MS.length
      ) {
        const remainingMs = waitDeadline - Date.now();
        if (remainingMs <= 80) break;
        const delayMs = Math.min(DOWNLOAD_RESUME_BACKOFF_MS[autoResumes], Math.max(0, remainingMs - 50));
        if (delayMs > 0) await sleep(delayMs);
        autoResumes++;
        resumeAttempts++;
        try {
          await chrome.downloads.resume(downloadId);
        } catch {
          const latest = await chrome.downloads.search({ id: downloadId }).catch(() => []);
          if (latest?.[0]) currentItem = latest[0];
          break;
        }
        const nextWait = await waitDownloadDone(downloadId, Math.max(0, waitDeadline - Date.now()));
        currentItem = nextWait.item;
        timedOut = nextWait.timedOut;
      }
    }

    const mapped = currentItem ? mapDownloadItem(currentItem) : null;
    const notice = mapped?.state === 'complete'
      ? '下载已完成，可直接用 read 读取保存路径。'
      : mapped?.state === 'interrupted'
        ? `下载中断：${mapped.error || '未知错误'}（已接收 ${mapped.bytesReceived ?? 0}/${mapped.totalBytes ?? -1} 字节，canResume=${Boolean(mapped.canResume)}，已自动续传 ${resumeAttempts} 次）`
        : '下载仍在进行中；请稍后用 browser_debug(kind="downloads", downloadId=...) 查询进度，不要重复发起下载。';
    return {
      scope: 'browser',
      queriedAt: Date.now(),
      downloadId: String(downloadId),
      download: mapped,
      downloads: mapped ? [mapped] : [],
      resumeAttempts,
      ...(timedOut ? { timedOut: true } : {}),
      notice,
    };
  }
  if (op === 'download_cancel') {
    const downloadId = checkDownloadId(args.downloadId);
    let cancelled = false;
    if (chrome.downloads?.cancel) {
      const found = await chrome.downloads.search({ id: downloadId }).catch(() => []);
      const item = found?.[0];
      // Only in-flight jobs are cancelled; an already finished/cancelled record is reported as-is.
      if (item?.state === 'in_progress') {
        try {
          await chrome.downloads.cancel(downloadId);
          cancelled = true;
        } catch {}
      }
    }
    return { ok: true, downloadId: String(downloadId), cancelled };
  }
  if (op === 'open' || op === 'new_tab') {
    if (args.incognito !== undefined && typeof args.incognito !== 'boolean') throw Error('incognito必须为boolean');
    const url = args.url ? checkUrl(args.url) : 'about:blank';
    const { tab, tabTag, tabs: initialTabs } = await enqueueLane('global:open', async () => {
      let created;
      if (args.incognito === true) {
        if (!await chrome.extension.isAllowedIncognitoAccess()) {
          throw Error('请在 chrome://extensions 中打开 Vega Chrome 详情，开启“允许在无痕模式下运行”，然后重试；未创建普通窗口');
        }
        const win = await chrome.windows.create({ url, incognito: true });
        [created] = win.tabs || await chrome.tabs.query({ windowId: win.id });
      } else if (args.newWindow === true) {
        const normalWindows = (await chrome.windows.getAll({ windowTypes: ['normal'] })).filter(w => !w.incognito);
        const refWin = normalWindows[0];
        const createOpts = { url, incognito: false, focused: args.focus === true };
        if (Number.isInteger(refWin?.width) && refWin.width > 0) createOpts.width = refWin.width;
        if (Number.isInteger(refWin?.height) && refWin.height > 0) createOpts.height = refWin.height;
        const win = await chrome.windows.create(createOpts);
        [created] = win.tabs || await chrome.tabs.query({ windowId: win.id });
      } else {
        const normalWindows = (await chrome.windows.getAll({ windowTypes: ['normal'] })).filter(w => !w.incognito);
        let normal = normalWindows[0];
        if (normalWindows.length > 1 && chrome.tabGroups?.query) {
          const vegaGroups = await chrome.tabGroups.query({ title: 'Vega' }).catch(() => []);
          const groupedWin = normalWindows.find(w => vegaGroups.some(g => g.windowId === w.id));
          if (groupedWin) normal = groupedWin;
        }
        if (normal) created = await chrome.tabs.create({ url, windowId: normal.id, active: args.focus === true });
        else { const win = await chrome.windows.create({ url, incognito: false }); [created] = win.tabs || await chrome.tabs.query({ windowId: win.id }); }
      }
      if (!created) throw Error('窗口已创建但未取得标签，请用 browser_tabs 观察，不要重复创建');
      if (args.focus === true) {
        await runWindowShot(created, async () => {
          await chrome.tabs.update(created.id, { active: true });
          await chrome.windows.update(created.windowId, { focused: true });
        }, budget);
      }
      const tabs = await inventory();
      const tag = model.tabs[created.id]?.tag;
      return { tab: created, tabTag: tag, tabs };
    }, budget);
    if (!args.viewOpts) return { tabTag, tabs: initialTabs };
    const finishOpen = async () => {
      if (url !== 'about:blank') await waitForLoad(tab.id, 7000, budget);
      const tabs = await inventory();
      const viewPart = await tryView(tab, args.viewOpts, budget);
      return { tabTag, tabs, ...viewPart };
    };
    return tabTag ? await enqueueLane(`tab:${tabTag}`, finishOpen, budget) : await finishOpen();
  }
  if (op === 'cookies_export') {
    const tabs = await chrome.tabs.query({});
    let tab = tabs.find(t => permittedUrl(t.url) && t.active) || tabs.find(t => permittedUrl(t.url));
    if (!tab && typeof VEGA_MANAGED_TAB_POOL !== 'undefined' && VEGA_MANAGED_TAB_POOL) return { needsRootCookieStore: true };
    if (!tab) tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    await attach(tab, budget, false);
    await cdp(tab.id, 'Network.enable', {}).catch(() => {});
    const res = await cdp(tab.id, 'Network.getAllCookies', {});
    return { cookies: res?.cookies || [] };
  }
  if (op === 'cookies_import') {
    const tabs = await chrome.tabs.query({});
    let tab = tabs.find(t => permittedUrl(t.url) && t.active) || tabs.find(t => permittedUrl(t.url));
    if (!tab && typeof VEGA_MANAGED_TAB_POOL !== 'undefined' && VEGA_MANAGED_TAB_POOL) return { needsRootCookieStore: true };
    if (!tab) tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    await attach(tab, budget, false);
    await cdp(tab.id, 'Network.enable', {}).catch(() => {});
    const cookies = Array.isArray(args.cookies) ? args.cookies : [];
    for (let i = 0; i < cookies.length; i += 500) {
      await cdp(tab.id, 'Network.setCookies', { cookies: cookies.slice(i, i + 500) });
    }
    return { count: cookies.length };
  }

  const tab = await resolveTag(args.tabTag);
  if (op === 'select_tab') {
    await runWindowShot(tab, async () => {
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
    }, budget);
    const viewPart = args.viewOpts ? await tryView(tab, args.viewOpts, budget) : {};
    return { tabTag: args.tabTag, tabs: await inventory(), ...viewPart };
  }
  if (op === 'close_tab') {
    await detach(tab.id);
    await chrome.tabs.remove(tab.id);
    delete model.tabs[tab.id];
    await save();
    return { tabTag: args.tabTag, tabs: await inventory() };
  }
  if (op === 'goto') {
    const st = getState(tab.id);
    st.loading = true; clearContexts(st);
    await chrome.tabs.update(tab.id, { url: checkUrl(args.url) });
    if (args.viewOpts) await waitForLoad(tab.id, 7000, budget);
    const viewPart = args.viewOpts ? await tryView(tab, args.viewOpts, budget) : {};
    return { tabTag: args.tabTag, tabs: await inventory(), ...viewPart };
  }
  if (op === 'back' || op === 'forward' || op === 'reload') {
    const st = getState(tab.id);
    st.loading = true; clearContexts(st);
    if (op === 'back') await chrome.tabs.goBack(tab.id);
    else if (op === 'forward') await chrome.tabs.goForward(tab.id);
    else await chrome.tabs.reload(tab.id);
    if (args.viewOpts) await waitForLoad(tab.id, 7000, budget);
    const viewPart = args.viewOpts ? await tryView(tab, args.viewOpts, budget) : {};
    return { tabTag: args.tabTag, tabs: await inventory(), ...viewPart };
  }
  if (op === 'stop') {
    await detach(tab.id);
    return { tabTag: args.tabTag, tabs: await inventory(), stopped: true };
  }
  if (op === 'view') return doView(tab, args.viewOpts || {}, budget);
  if (op === 'act') return args.record ? recordedAct(tab, args, budget, meta?.signal) : doAct(tab, args, budget, meta?.signal);
  if (op === 'eval') {
    const world = args.world ?? meta?.world ?? 'isolated';
    if (world !== 'isolated' && world !== 'main') {
      throw Error('world 仅支持 "isolated" 或 "main"');
    }
    const st = await attach(tab, budget);
    const evalBudget = Math.min(6000, budget.remaining(6000));
    const evalTimeout = Math.min(evalBudget + 1500, budget.remaining(7500));
    const res = world === 'main'
      ? await evalMainWorld(tab.id, args.code, evalBudget, evalTimeout)
      : await evalFrame(
          tab.id,
          null,
          st.mainFrameId,
          `__novaBrowser.evalCode(${JSON.stringify(args.code)}, ${evalBudget})`,
          {
            timeoutMs: evalTimeout,
            cdpTimeoutMs: evalBudget,
            terminateOnTimeout: true,
            budget,
          },
        );
    const out = res?.ok ? { ok: true, value: res.value } : { ok: false, error: res?.error || '脚本执行失败' };
    if (args.withView) {
      const viewPart = await tryView(tab, args.viewOpts || {}, budget);
      out.view = viewPart.view ?? null;
      if (viewPart.viewError) out.viewError = viewPart.viewError;
    }
    return out;
  }
  if (op === 'debug' || op === 'devtools') return doDebug(tab, args, budget);
  if (op === 'apply_storage') {
    await waitForLoad(tab.id, 6000, budget);
    await attach(tab, budget);
    const items = JSON.stringify(args.pairs || []);
    const expr = `(()=>{const items=${items};for(const [k,v] of items){try{localStorage.setItem(k,v)}catch(e){}}return items.length})()`;
    const r = await cdp(tab.id, 'Runtime.evaluate', { expression: expr, returnByValue: true });
    await chrome.tabs.reload(tab.id);
    return { count: r?.result?.value || 0 };
  }
  if (op === 'cdp') {
    const rawCdpTimeout = args.timeoutMs !== undefined ? args.timeoutMs : meta?.timeoutMs;
    const cdpMaxMs = rawCdpTimeout !== undefined ? clampCdpTimeout(rawCdpTimeout, 10000) : 10000;
    await attach(tab, budget);
    await resolveTag(args.tabTag);
    const st = getState(tab.id);
    if (args.method === 'Target.getTargets') {
      const params = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true };
      await debuggerCall(budget, () => chrome.debugger.sendCommand({ tabId: tab.id }, 'Target.setAutoAttach', params), cdpMaxMs);
      const visited = new Set();
      for (;;) {
        const child = [...st.childFrames.values()].find(value => !visited.has(value.sessionId));
        if (!child || visited.size >= 12) break;
        visited.add(child.sessionId);
        await debuggerCall(budget, () => chrome.debugger.sendCommand({ tabId: tab.id, sessionId: child.sessionId }, 'Target.setAutoAttach', params), cdpMaxMs);
      }
      return { targetInfos: [...st.childFrames.values()].map(value => value.targetInfo) };
    }
    if (args.method === 'Target.attachToTarget') {
      const child = st.childFrames.get(args.params?.targetId);
      if (!child) throw Error('子框架已变化，请重新观察');
      return { sessionId: child.sessionId };
    }
    const sendCdp = () => debuggerCall(budget, () => chrome.debugger.sendCommand(
      { tabId: tab.id, ...(args.sessionId ? { sessionId: args.sessionId } : {}) },
      args.method,
      args.params || {},
    ), cdpMaxMs);
    try {
      if (args.method === 'Page.captureScreenshot') {
        return await runWindowShot(tab, async () => {
          await ensureVisibleForShot(tab);
          return await sendCdp();
        }, budget);
      }
      return await sendCdp();
    } catch (error) {
      throw Error(`${args.method}: ${error?.message || error}`);
    }
  }
  throw Error(`未知 Chrome 操作：${op}`);
}

const execute = command => executeCommand(command.operation, command.args || {}, { expiresAt: command.expiresAt });

// -------------------- Dual Transport (WS v0.2.11 + HTTP Fallback) (Ports 47753-47762) --------------------
const newer = (a, b) => {
  const [x, y] = [a, b].map(v => String(v || '0').split('.').map(Number));
  for (let i = 0; i < 4; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};

async function maybeReloadForVersion(version) {
  const myVer = chrome.runtime.getManifest?.().version;
  if (!version || !myVer || !newer(version, myVer)) return;
  const stored = await chrome.storage.local.get('reloadedFor').catch(() => ({}));
  if (stored.reloadedFor !== version) {
    await chrome.storage.local.set({ reloadedFor: version }).catch(() => {});
    chrome.runtime.reload();
  }
}

async function probeHealth(origin, method) {
  if (typeof fetch !== 'function') return 'legacy';
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 1200) : null;
  try {
    const probe = verb => fetch(`${origin}/health`, { method: verb, cache: 'no-store', signal: controller?.signal });
    let res = await probe(method);
    if (method === 'GET' && res.status === 403) {
      // Chromium may omit Origin on GET. Pair only if the POST positively identifies a Vega bridge.
      res = await probe('POST');
    } else if (res.status === 404 || res.status === 405) return 'legacy';
    if (!res.ok) return 'foreign';
    const data = await res.json().catch(() => null);
    return data?.ok === true && data?.app === 'vega' ? 'vega' : 'foreign';
  } catch {
    return 'offline';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function runWsTransport(origin, token) {
  if (typeof WebSocket !== 'function') return Promise.resolve('unavailable');
  const port = new URL(origin).port;
  const wsUrl = `ws://127.0.0.1:${port}/ws?clientId=${encodeURIComponent(model.clientId)}&token=${encodeURIComponent(token)}`;
  let ws;
  try {
    ws = new WebSocket(wsUrl);
  } catch {
    return Promise.resolve('unavailable');
  }
  // Dummy WebSocket stubs that immediately sit in CLOSED state fall back to HTTP /poll.
  if (ws.readyState === 3) return Promise.resolve('unavailable');

  return new Promise((resolve, reject) => {
    const pendingOut = new Map();
    let nextOut = 1;
    let pingTimer = null;
    let settled = false;
    const conn = {
      origin,
      ws,
      open: false,
      callHost(type, payload = {}) {
        return new Promise((res, rej) => {
          if (!conn.open) { rej(Error('Vega 未连接')); return; }
          const id = `ext-${nextOut++}`;
          const t = setTimeout(() => { pendingOut.delete(id); rej(Error('Vega 响应超时')); }, 5000);
          pendingOut.set(id, { resolve: v => { clearTimeout(t); res(v); }, reject: e => { clearTimeout(t); rej(e); } });
          ws.send(JSON.stringify({ type, id, ...payload }));
        });
      },
    };
    sockets.set(origin, conn);

    ws.onopen = () => {
      conn.open = true;
      connections.add(origin);
      pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          void chrome.runtime.getPlatformInfo?.().catch(() => {});
          ws.send('{"type":"ping"}');
        }
      }, 20000);
    };

    ws.onmessage = async event => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.type === 'pong') return;
      if (msg.type === 'cancel' && typeof msg.tabTag === 'string' && msg.tabTag) {
        const controllers = activeTabSignals.get(msg.tabTag);
        if (controllers) {
          const reason = Object.assign(Error('用户已接管浏览器，AI 操作已暂停'), { humanCancelled: true });
          for (const ctrl of [...controllers]) {
            try { ctrl.abort(reason); } catch {}
          }
        }
        return;
      }
      if (msg.type === 'hello') {
        if (typeof msg.headless === 'boolean') headlessMode = msg.headless;
        if (typeof msg.runtime === 'string' && msg.runtime) {
          if (pageRuntime !== msg.runtime) {
            pageRuntime = msg.runtime;
            for (const st of tabState.values()) clearContexts(st);
          }
        }
        await maybeReloadForVersion(msg.version);
        return;
      }
      if (msg.type === 'host_reply' && msg.id && pendingOut.has(msg.id)) {
        const p = pendingOut.get(msg.id);
        pendingOut.delete(msg.id);
        if (msg.error) p.reject(Error(msg.error)); else p.resolve(msg.result);
        return;
      }
      if (msg.type === 'cmd' && msg.id) {
        const onExtend = (ms, reason = 'cursor') => {
          if (ws.readyState === WebSocket.OPEN && ms > 0) {
            try { ws.send(JSON.stringify({ type: 'extend', id: msg.id, ms, reason })); } catch {}
          }
        };
        const task = dispatchCommand(msg.op, msg.args || {}, {
          expiresAt: msg.expiresAt,
          timeoutMs: msg.timeoutMs,
          world: msg.world,
          onExtend,
        });
        let reply;
        try { reply = { type: 'reply', id: msg.id, result: await task }; }
        catch (err) { reply = { type: 'reply', id: msg.id, error: String(err?.message || err) }; }
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(reply));
      }
    };

    const finish = (outcome, err) => {
      if (settled) return;
      settled = true;
      clearInterval(pingTimer);
      const wasOpen = conn.open;
      conn.open = false;
      connections.delete(origin);
      for (const p of pendingOut.values()) p.reject(Error('连接已断开'));
      pendingOut.clear();
      if (sockets.get(origin) === conn) sockets.delete(origin);
      if (wasOpen && ![...sockets.values()].some(c => c.open) && !connections.size) {
        for (const tabId of [...attached]) void dismissTabCursor(tabId, false);
      }
      if (err) reject(err); else resolve(outcome);
    };

    ws.onclose = ev => {
      if (!conn.open) {
        if (ev?.code === 4409 || ev?.code === 1008) finish('conflict', Object.assign(Error('连接冲突或被拒绝'), { conflict: ev.code === 4409 }));
        else finish('unavailable');
        return;
      }
      finish('closed');
    };
    ws.onerror = () => { try { ws.close(); } catch {} finish('unavailable'); };
  });
}

// Vega 自己的回环端口段：Nova 的扩展只找 47653–47662，两边互不发现、互不共用。
function loop() {
  for (let port=47753; port<=47762; port++) void connect(`http://127.0.0.1:${port}`);
}
const discover = loop;

async function connect(origin, attempt = 0, healthMethod = 'GET') {
  if (healthMethod === 'POST') headlessMode = true;
  if (loops.has(origin) || sockets.has(origin)) return;
  clearTimeout(reconnects.get(origin));
  reconnects.delete(origin);
  loops.add(origin);
  let conflict = false;
  try {
    await ready();
    await inventory();
    const health = await probeHealth(origin, healthMethod);
    if (health === 'offline' || health === 'foreign') return;
    const paired=await fetch(`${origin}/pair`,{method:'POST',signal:AbortSignal.timeout(3000)});
    if(!paired.ok)throw Error(`Vega 连接失败 HTTP ${paired.status}`);
    const {token,app}=await paired.json();
    // 只接自己的客户端：没声明 app=vega 的端口不搭话，避免被别的本机程序冒充成 Vega 桥接。
    if(app!=='vega')throw Error('这个端口不是 Vega 客户端（未声明 app=vega），已忽略');
    if(typeof token!=='string' || token.length<32)throw Error('无效的本机连接令牌');
    const post = (path, body) => fetch(`${origin}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ ...body, clientId: model.clientId }),
      signal: AbortSignal.timeout(25000),
    });
    instances.set(origin, post);

    const wsStatus = await runWsTransport(origin, token);
    if (wsStatus === 'closed') {
      attempt = 0;
      return;
    }

    // Legacy HTTP /poll + /reply fallback (for compatibility with HTTP-only bridges / test harnesses).
    for (;;) {
      await Promise.resolve(chrome.runtime.getPlatformInfo?.()).catch(() => {});
      const response = await post('/poll', {});
      if (!response.ok) throw Object.assign(Error(`连接被拒绝 HTTP ${response.status}；检查是否连接了另一个 Chrome 实例`), { conflict: response.status === 409 });
      connections.add(origin);
      const { command, version } = await response.json();
      attempt = 0;
      await maybeReloadForVersion(version);
      if (!command) continue;
      let reply;
      let deadline;
      let deadlineAt = (command.expiresAt || Date.now() + 25000) + 500;
      let rejectDeadline = null;
      const armDeadline = () => {
        clearTimeout(deadline);
        deadline = setTimeout(() => rejectDeadline?.(Error('Chrome 未在时限内完成该命令（页面可能卡在加载或无响应）；结果可能已执行，请先用 browser_tabs 观察再决定，不要直接重放')), Math.max(0, deadlineAt - Date.now()));
      };
      const onExtend = ms => {
        if (ms > 0) {
          deadlineAt += ms;
          armDeadline();
        }
      };
      const result = Promise.race([
        dispatchCommand(command.operation, command.args || {}, { expiresAt: command.expiresAt, onExtend }),
        new Promise((_, reject) => {
          rejectDeadline = reject;
          armDeadline();
        }),
      ]).finally(() => { rejectDeadline = null; clearTimeout(deadline); });
      try { reply = { id: command.id, result: await result }; }
      catch (error) { reply = { id: command.id, error: String(error?.message || error) }; }
      const delivered = await post('/reply', reply);
      if (!delivered.ok) throw Error(`结果回传失败 HTTP ${delivered.status}；不重放操作`);
    }
  } catch (error) {
    conflict = Boolean(error?.conflict);
  } finally {
    connections.delete(origin);
    instances.delete(origin);
    loops.delete(origin);
    if (!sockets.has(origin)) {
      reconnects.set(origin, setTimeout(
        () => void connect(origin, attempt + 1, healthMethod),
        conflict ? 5000 : Math.min(500 * Math.pow(2, Math.min(attempt, 4)), 5000),
      ));
    }
  }
}

// -------------------- Miniapp Launchers & Popup Support --------------------
const escapeRegExp = text => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
// `*` is the only wildcard; the whole URL (including query) must match.
const globMatch = (pattern, url) => new RegExp('^' + pattern.split('*').map(escapeRegExp).join('.*') + '$').test(url);

async function miniappMatches(url) {
  if (!/^https?:\/\//i.test(url || '')) return [];
  if (!instances.size && ![...sockets.values()].some(c => c.open)) {
    void loop();
    for (let i = 0; i < 15 && !instances.size && ![...sockets.values()].some(c => c.open); i++) {
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
  const found = [];
  const openConns = [...sockets.values()].filter(c => c.open);
  const queriedOrigins = new Set(openConns.map(c => c.origin));
  await Promise.all([
    ...openConns.map(async conn => {
      try {
        const res = await conn.callHost('miniapp_triggers');
        for (const trigger of Array.isArray(res?.triggers) ? res.triggers : []) {
          if (typeof trigger?.appId === 'string' && Array.isArray(trigger.match) && trigger.match.some(pattern => typeof pattern === 'string' && globMatch(pattern, url))) {
            found.push({ origin: conn.origin, appId: trigger.appId, name: String(trigger.name || '') });
          }
        }
      } catch {}
    }),
    ...[...instances].filter(([origin]) => !queriedOrigins.has(origin)).map(async ([origin, post]) => {
      try {
        const response = await post('/miniapp/triggers', {});
        if (!response.ok) return;
        const { triggers } = await response.json();
        for (const trigger of Array.isArray(triggers) ? triggers : []) {
          if (typeof trigger?.appId === 'string' && Array.isArray(trigger.match) && trigger.match.some(pattern => typeof pattern === 'string' && globMatch(pattern, url))) {
            found.push({ origin, appId: trigger.appId, name: String(trigger.name || '') });
          }
        }
      } catch {}
    }),
  ]);
  return found;
}

async function launchMiniapp(message, tab) {
  const conn = sockets.get(message.origin);
  const post = instances.get(message.origin);
  if ((!conn?.open && !post) || !tab) throw Error('Vega 未连接');
  await inventory();
  const tabTag = model.tabs[tab.id]?.tag;
  if (!tabTag) throw Error('启动应用的标签页已关闭，请重新打开页面');
  if (conn?.open) {
    await conn.callHost('miniapp_launch', { appId: message.appId, url: tab.url, title: tab.title || '', tabTag });
    return { ok: true };
  }
  const response = await post('/miniapp/launch', { appId: message.appId, url: tab.url, title: tab.title || '', tabTag });
  if (!response.ok) throw Error((await response.json().catch(() => ({}))).error || `HTTP ${response.status}`);
  return { ok: true };
}

// -------------------- Chrome Event Listeners --------------------
chrome.debugger.onEvent.addListener((source, method, params) => {
  const st = tabState.get(source.tabId);
  if (method === 'Page.screencastFrame' && !source.sessionId) {
    if (st?.recording) {
      void cdp(source.tabId, 'Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
      st.recording.frame(params.data);
    }
    return;
  }
  if (!source.sessionId) recordDevtools(source.tabId, method, params);
  if (method === 'Target.attachedToTarget' && params.targetInfo?.type === 'iframe') {
    getState(source.tabId).childFrames.set(params.targetInfo.targetId, { targetInfo: params.targetInfo, sessionId: params.sessionId });
  } else if (method === 'Target.detachedFromTarget' && st) {
    for (const [id, frame] of st.childFrames) if (frame.sessionId === params.sessionId) st.childFrames.delete(id);
  } else if (st) {
    if (method === 'Page.frameStartedLoading' && params.frameId === st.mainFrameId) {
      st.loading = true;
    } else if (method === 'Page.navigatedWithinDocument' && !source.sessionId && params.frameId === st.mainFrameId) {
      st.recording?.navigate(params.url);
    } else if (method === 'Page.frameNavigated') {
      if (!source.sessionId && !params.frame?.parentId) st.recording?.navigate(params.frame?.url);
      if (params.frame?.id === st.mainFrameId) clearContexts(st);
      else clearContexts(st, params.frame?.id);
    } else if (method === 'Page.domContentEventFired' || method === 'Page.loadEventFired' || (method === 'Page.frameStoppedLoading' && params.frameId === st.mainFrameId)) {
      st.loading = false;
      notifyLoad(source.tabId);
    }
  }
});

chrome.debugger.onDetach.addListener(source => forget(source.tabId));
chrome.webNavigation?.onCreatedNavigationTarget.addListener(({ tabId, sourceTabId }) => {
  navigationOpeners.set(tabId, sourceTabId);
  tabMutationSeq++;
});
chrome.tabs.onCreated?.addListener(() => { tabMutationSeq++; capacityChanged(); });
chrome.tabs.onRemoved.addListener(id => {
  capacityChanged();
  tabMutationSeq++;
  navigationOpeners.delete(id);
  forget(id);
  void ready().then(async () => { delete model.tabs[id]; await save(); });
});
chrome.tabs.onReplaced.addListener((added, removed) => {
  tabMutationSeq++;
  void ready().then(async () => {
    const opener = navigationOpeners.get(removed);
    if (opener !== undefined) { navigationOpeners.set(added, opener); navigationOpeners.delete(removed); }
    if (model.tabs[removed]) { model.tabs[added] = model.tabs[removed]; delete model.tabs[removed]; await save(); }
    forget(removed);
  });
});
chrome.tabs.onUpdated.addListener((id, change) => {
  if (change.url) void chrome.tabs.sendMessage(id, { type: 'miniapp-refresh' }).catch(() => {});
  if (change.status === 'complete') notifyLoad(id);
});
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;
  const task = async () => {
    await ready();
    if (message.type === 'miniapp-match') return { apps: await miniappMatches(sender.tab?.url) };
    if (message.type === 'miniapp-launch') return launchMiniapp(message, sender.tab);
    if (message.type !== 'status' && message.type !== 'reconnect') throw Error('未知请求');
    void loop();
    const tabs = await inventory();
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return {
      tab: active ? tabs.find(tab => tab.tag === model.tabs[active.id]?.tag) : null,
      connection: { connected: connections.size > 0, count: connections.size },
    };
  };
  task().then(reply, error => reply({ error: String(error?.message || error) }));
  return true;
});
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'vega-reconnect') void loop(); });
chrome.runtime.onInstalled.addListener(() => { void chrome.alarms.create('vega-reconnect', { periodInMinutes: 0.5 }); void loop(); });
chrome.runtime.onStartup.addListener(() => void loop());
void loop();
