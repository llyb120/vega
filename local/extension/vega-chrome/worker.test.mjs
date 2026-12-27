import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';

const timers = new Set();
const setTimeout = (fn, ms, ...args) => {
  const timer = globalThis.setTimeout(fn, ms, ...args);
  timers.add(timer);
  return timer;
};
const clearTimeout = timer => {
  timers.delete(timer);
  globalThis.clearTimeout(timer);
};
const setInterval = (fn, ms, ...args) => {
  const timer = globalThis.setInterval(fn, ms, ...args);
  timers.add(timer);
  return timer;
};
const clearInterval = timer => {
  timers.delete(timer);
  globalThis.clearInterval(timer);
};
afterEach(async () => {
  await new Promise(resolve => setImmediate(resolve));
  for (const timer of timers) {
    globalThis.clearTimeout(timer);
    globalThis.clearInterval(timer);
  }
  timers.clear();
});

const settleProbe = params => String(params?.expression || '').includes("addEventListener('resize'");
const event = () => ({
  listeners: [],
  addListener(fn) { this.listeners.push(fn); },
  emit(...args) { for (const fn of this.listeners) fn(...args); },
});

function createHarness(overrides = {}) {
  const cdpCalls = [];
  let tab = { id: 11, windowId: 5, url: 'https://example.com', title: 'Example', active: true, status: 'complete', groupId: -1, incognito: false };
  let win = { id: 5, state: 'normal', incognito: false };
  const chrome = {
    downloads: { search: async () => [], ...overrides.downloads },
    extension: { isAllowedIncognitoAccess: async () => true },
    storage: { session: { get: async () => ({}), set: async () => {} }, local: { get: async () => ({}), set: async () => {} } },
    tabs: {
      query: async () => [tab],
      get: async () => ({ ...tab }),
      update: async (_id, props) => { Object.assign(tab, props); return { ...tab }; },
      create: async props => ({ ...tab, id: 12, url: props.url || 'about:blank' }),
      remove: async () => {},
      group: async () => 1,
      ungroup: async () => {},
      onRemoved: event(),
      onReplaced: event(),
      onUpdated: event(),
      ...overrides.tabs,
    },
    tabGroups: { query: async () => [], update: async () => {}, ...overrides.tabGroups },
    windows: {
      get: async () => ({ ...win }),
      getAll: async () => [{ ...win }],
      update: async (_id, props) => { win = { ...win, ...props }; return { ...win }; },
      create: async props => ({ id: 6, incognito: !!props.incognito, tabs: [{ ...tab, id: 13, url: props.url }] }),
      ...overrides.windows,
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (target, method, params) => {
        cdpCalls.push([method, params]);
        if (overrides.onCdp) {
          const out = await overrides.onCdp(method, params, chrome, target);
          if (out !== undefined) return out;
        }
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } };
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
        if (method === 'Page.captureScreenshot') return { data: 'jpegdata' };
        if (method === 'Runtime.evaluate') {
          const expr = String(params?.expression || '');
          if (expr.includes('__novaBrowser.resolve(')) return { result: { value: { x: 240, y: 120, rect: [200, 100, 80, 40], name: 'Search', editable: true } } };
          if (expr.includes('__novaBrowser.observe(')) return { result: { value: { url: tab.url, title: tab.title, readyState: 'complete', viewport: [1280, 800, 1], scroll: [0, 0, 1280, 800], cursor: [240, 120], items: [], text: 'hello', observeMs: 3 } } };
          if (expr.includes('document.readyState')) return { result: { value: 'complete' } };
          return { result: { value: true } };
        }
        return {};
      },
      onEvent: event(),
      onDetach: event(),
    },
    webNavigation: { onCreatedNavigationTarget: event() },
    runtime: {
      id: 'ext-id',
      getManifest: () => ({ version: '0.2.9' }),
      getPlatformInfo: async () => ({ os: 'win' }),
      reload: () => {},
      onMessage: event(),
      onInstalled: event(),
      onStartup: event(),
    },
    alarms: { onAlarm: event(), create: async () => {} },
  };
  class DummyWS {
    constructor() { this.readyState = 3; }
    close() {}
  }
  const scope = {
    chrome,
    crypto: webcrypto,
    URL,
    AbortController,
    AbortSignal,
    WebSocket: overrides.WebSocket || DummyWS,
    fetch: overrides.fetch || (async () => { throw Error('offline'); }),
    navigator: { userAgent: 'Mozilla/5.0 Chrome/130.0.0.0' },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  return { scope, chrome, cdpCalls, setTab: p => Object.assign(tab, p), setWin: p => Object.assign(win, p) };
}

test('recording stays inside a single act, acknowledges tab-local frames and stops before returning', async () => {
  const { scope, cdpCalls } = createHarness({
    onCdp(method, params, chrome) {
      if (method !== 'Page.startScreencast') return;
      const emit = (tabId, sessionId, data) => chrome.debugger.onEvent.emit({ tabId }, 'Page.screencastFrame', { sessionId, data });
      emit(42, 1, 'other-tab');
      emit(11, 2, 'before');
      emit(11, 3, 'before');
      setTimeout(() => emit(11, 4, 'after'), 90);
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  const tabTag = (await scope.__exec('tabs', {})).tabs[0].tag;
  const result = await scope.__exec('act', {
    tabTag, steps: [{ op: 'click', x: 40, y: 30 }], record: true, viewOpts: { screenshot: true },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(Array.from(result.recording.frames, f => f.data), ['before', 'after']);
  assert.deepEqual(cdpCalls.filter(([m]) => m === 'Page.screencastFrameAck').map(([, p]) => p.sessionId), [2, 3, 4]);
  assert.equal(cdpCalls.filter(([m]) => m === 'Page.stopScreencast').length, 1);
  assert.equal(cdpCalls.filter(([, p]) => p?.type === 'mousePressed').length, 1);
  assert.equal(runInNewContext('tabState.get(11).recording', scope), undefined);
});

test('blocked recording, secret fields and cross-origin hops never replay a click or expose frames', async () => {
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  for (const mode of ['unsupported', 'password', 'navigation']) {
    const { scope, cdpCalls } = createHarness({
      onCdp(method, params, chrome) {
        if (mode === 'password' && method === 'Runtime.evaluate' && params.expression.includes('!document.querySelector'))
          return { result: { value: false } };
        if (method === 'Page.startScreencast') {
          if (mode === 'unsupported') throw Error('not supported');
          chrome.debugger.onEvent.emit({ tabId: 11 }, 'Page.screencastFrame', { data: 'before', sessionId: 1 });
        }
        if (mode === 'navigation' && params?.type === 'mousePressed')
          chrome.debugger.onEvent.emit({ tabId: 11 }, 'Page.frameNavigated', { frame: { id: 'main-frame', url: 'https://other.example/' } });
      },
    });
    runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
    const tabTag = (await scope.__exec('tabs', {})).tabs[0].tag;
    const result = await scope.__exec('act', {
      tabTag, steps: [{ op: 'click', x: 40, y: 30 }], record: true, viewOpts: { screenshot: true },
    });
    assert.equal(result.ok, true);
    assert.equal(result.recording, undefined);
    assert.equal(cdpCalls.filter(([m]) => m === 'Page.startScreencast').length, mode === 'password' ? 0 : 1);
    assert.equal(cdpCalls.filter(([m]) => m === 'Page.stopScreencast').length, mode === 'password' ? 0 : 1);
    assert.equal(cdpCalls.filter(([, p]) => p?.type === 'mousePressed').length, 1);
  }
});

test('recording captures async transitions during wait, allows exact-origin nav, and retains partial progress', async () => {
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');

  // 1. Wait step throttles (250ms) instead of blinding capture after 350ms, and exact-origin URL without trailing slash stays valid.
  {
    const { scope } = createHarness({
      onCdp(method, params, chrome) {
        if (method !== 'Page.startScreencast') return;
        const emit = (sessionId, data) => chrome.debugger.onEvent.emit({ tabId: 11 }, 'Page.screencastFrame', { sessionId, data });
        emit(1, 'before-wait');
        setTimeout(() => chrome.debugger.onEvent.emit({ tabId: 11 }, 'Page.navigatedWithinDocument', { frameId: 'main-frame', url: 'https://example.com?tab=2' }), 80);
        setTimeout(() => emit(2, 'async-toast-at-500ms'), 500);
      },
    });
    runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
    const tabTag = (await scope.__exec('tabs', {})).tabs[0].tag;
    const result = await scope.__exec('act', {
      tabTag,
      steps: [{ op: 'click', x: 40, y: 30 }, { op: 'wait', ms: 650 }],
      record: true,
      viewOpts: { screenshot: true },
    });
    assert.equal(result.ok, true);
    assert.ok(result.recording, 'recording should survive exact-origin navigation');
    assert.ok(result.recording.frames.some(f => f.data === 'async-toast-at-500ms'), 'async update during wait >350ms must be captured');
  }

  // 2. Partial multi-step execution (step 1 succeeds, step 2 throws) keeps frames; 0-completed error omits recording.
  {
    const { scope } = createHarness({
      onCdp(method, params, chrome) {
        if (method !== 'Page.startScreencast') return;
        chrome.debugger.onEvent.emit({ tabId: 11 }, 'Page.screencastFrame', { sessionId: 1, data: 'step1-before' });
        setTimeout(() => chrome.debugger.onEvent.emit({ tabId: 11 }, 'Page.screencastFrame', { sessionId: 2, data: 'step1-after' }), 80);
      },
    });
    runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
    const tabTag = (await scope.__exec('tabs', {})).tabs[0].tag;
    const partial = await scope.__exec('act', {
      tabTag,
      steps: [{ op: 'click', x: 40, y: 30 }, { op: 'press', key: 'INVALID_KEY_XYZ' }],
      record: true,
      viewOpts: { screenshot: true },
    });
    assert.equal(partial.ok, false);
    assert.equal(partial.completed, 1);
    assert.ok(partial.recording && partial.recording.frames.length >= 1, 'partial multi-step recording should be kept');

    const zeroDone = await scope.__exec('act', {
      tabTag,
      steps: [{ op: 'press', key: 'INVALID_KEY_XYZ' }],
      record: true,
      viewOpts: { screenshot: true },
    });
    assert.equal(zeroDone.ok, false);
    assert.equal(zeroDone.completed, 0);
    assert.equal(zeroDone.recording, undefined, '0-completed failed act should still be omitted');
  }
});

test('worker executes pointer-driven click + type(focus, clear, submit) + JPEG view in one atomic command', async () => {
  const { scope, cdpCalls } = createHarness();
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  const { tabs } = await scope.__exec('tabs', {});
  const tag = tabs[0].tag;

  const res = await scope.__exec('act', {
    tabTag: tag,
    steps: [{ op: 'type', id: 1, text: 'vega', clear: true, submit: true }],
    viewOpts: { screenshot: true },
  });

  assert.equal(res.ok, true);
  assert.equal(res.completed, 1);
  assert.equal(res.view.screenshotB64, 'jpegdata');
  const methods = cdpCalls.map(([m, p]) => m === 'Input.dispatchMouseEvent' ? `${m}:${p.type}` : m === 'Input.dispatchKeyEvent' ? `${m}:${p.type}:${p.key}` : m);
  assert.ok(methods.includes('Input.dispatchMouseEvent:mouseMoved'), 'must move mouse pointer');
  assert.ok(methods.includes('Input.dispatchMouseEvent:mousePressed'), 'type with target must click to focus');
  assert.ok(methods.includes('Input.dispatchMouseEvent:mouseReleased'), 'must release click');
  assert.ok(methods.includes('Input.insertText'), 'must insert text');
  assert.ok(methods.includes('Input.dispatchKeyEvent:keyDown:Enter'), 'submit=true must press Enter');
  assert.ok(cdpCalls.some(([m, p]) => m === 'Page.captureScreenshot' && p.format === 'jpeg'), 'captures fast JPEG');
});

test('worker dismiss clicks safe blank outsidePoint and hides cursor cleanly on cursor_hide & screenshots', async () => {
  let overlayOpen = true;
  const { scope, cdpCalls } = createHarness({
    onCdp: async (method, params) => {
      if (method === 'Runtime.evaluate' && String(params?.expression || '').includes('__novaBrowser.overlayState()')) {
        const res = overlayOpen ? { open: true, kind: 'popover', outsidePoint: [420, 90] } : { open: false };
        return { result: { value: res } };
      }
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased' && params.x === 420 && params.y === 90) {
        overlayOpen = false;
      }
      return undefined;
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  const { tabs } = await scope.__exec('tabs', {});
  const tag = tabs[0].tag;

  const res = await scope.__exec('act', { tabTag: tag, steps: [{ op: 'dismiss' }], viewOpts: { screenshot: true } });
  assert.equal(res.ok, true);
  assert.equal(res.completed, 1);
  assert.equal(overlayOpen, false, 'dismiss must close overlay by clicking outsidePoint');
  assert.ok(cdpCalls.some(([m, p]) => m === 'Input.dispatchMouseEvent' && p.type === 'mousePressed' && p.x === 420 && p.y === 90));
  assert.ok(cdpCalls.some(([m, p]) => m === 'Runtime.evaluate' && String(p?.expression || '').includes('cursor?.show?.(')), 'cursor is shown continuously while session operates');
  assert.ok(!cdpCalls.some(([m, p]) => m === 'Runtime.evaluate' && String(p?.expression || '').includes('setShotHidden?.(true)')), 'cursor never blinks off during screenshots');

  await scope.__exec('cursor_hide', { tabTag: tag });
  assert.ok(cdpCalls.some(([m, p]) => m === 'Runtime.evaluate' && String(p?.expression || '').includes('cursor?.dismiss?.(false)')));

  cdpCalls.length = 0;
  await scope.__exec('view', { tabTag: tag, viewOpts: { screenshot: true, clean: true } });
  const evalExprs = cdpCalls.filter(([m]) => m === 'Runtime.evaluate').map(([, p]) => String(p?.expression || ''));
  assert.ok(evalExprs.some(e => e.includes('cursor?.dismiss?.(true)')), 'clean=true temporarily hides virtual cursor for evidence shot');
  assert.ok(evalExprs.some(e => e.includes('cursor?.show?.(')), 'clean=true restores virtual cursor after shot');
});

test('worker scroll targets SPA primary scroll container and verifies/falls back scroll delta', async () => {
  const { scope, cdpCalls } = createHarness({
    onCdp: async (method, params) => {
      const expr = String(params?.expression || '');
      if (method === 'Runtime.evaluate' && expr.includes('__novaBrowser.scrollTarget(')) {
        return { result: { value: { x: 897, y: 408, top: 0, left: 0, maxY: 1850 } } };
      }
      if (method === 'Runtime.evaluate' && expr.includes('__novaBrowser.verifyOrFallbackScroll(')) {
        return { result: { value: { beforeTop: 0, afterTop: 600, beforeLeft: 0, afterLeft: 0, maxY: 1850 } } };
      }
      return undefined;
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  const { tabs } = await scope.__exec('tabs', {});
  const res = await scope.__exec('act', {
    tabTag: tabs[0].tag,
    steps: [{ op: 'scroll', dy: 600 }],
    viewOpts: { screenshot: false },
  });
  assert.equal(res.ok, true);
  assert.equal(res.actions[0], 'scrolled y: 0 -> 600/1850');
  assert.ok(cdpCalls.some(([m, p]) => m === 'Input.dispatchMouseEvent' && p.type === 'mouseWheel' && p.x === 897 && p.y === 408 && p.deltaY === 600));
});

test('worker promotes iframe overlay & scrollInfo and routes dismiss/scroll into child iframe', async () => {
  let iframeOverlayOpen = true;
  const { scope, cdpCalls } = createHarness({
    onCdp: async (method, params) => {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main-frame' }, childFrames: [{ frame: { id: 'child-frame' } }] } };
      }
      if (method === 'Page.createIsolatedWorld') {
        return { executionContextId: params.frameId === 'child-frame' ? 9 : 7 };
      }
      if (method === 'DOM.getFrameOwner') return { backendNodeId: 55 };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'iframe-obj' } };
      if (method === 'Runtime.callFunctionOn') return { result: { value: [200, 100, 1, 1] } };
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression || '');
        const isChild = params?.contextId === 9;
        if (expr.includes('__novaBrowser.observe(')) {
          if (!isChild) {
            return { result: { value: { url: 'https://example.com', title: 'Host', readyState: 'complete', viewport: [1280, 800, 1], scroll: [0, 0, 1280, 800], scrollInfo: { y: 0, maxY: 0, viewH: 800, totalH: 800, moreBelow: 0 }, hasIframes: true, items: [], text: '' } } };
          }
          return { result: { value: { url: 'https://app.example.com', title: 'App', readyState: 'complete', viewport: [900, 600, 1], scroll: [0, 0, 900, 1800], scrollInfo: { y: 0, maxY: 1200, viewH: 600, totalH: 1800, moreBelow: 1200, containerId: 2 }, overlay: { kind: 'popover', rect: [100, 80, 300, 200], hasConfirm: false, outsidePoint: [50, 40] }, items: [{ id: 1, role: 'checkbox', name: 'US', x: 150, y: 120, rect: [140, 110, 20, 20], inView: true, inOverlay: true }], text: 'inside' } } };
        }
        if (expr.includes('__novaBrowser.overlayState()')) {
          if (!isChild) return { result: { value: { open: false } } };
          return { result: { value: iframeOverlayOpen ? { open: true, outsidePoint: [50, 40] } : { open: false } } };
        }
        if (expr.includes('__novaBrowser.scrollTarget(') && isChild) {
          return { result: { value: { x: 400, y: 300, top: 0, left: 0, maxY: 1200 } } };
        }
        if (expr.includes('__novaBrowser.verifyOrFallbackScroll(') && isChild) {
          return { result: { value: { beforeTop: 0, afterTop: 500, beforeLeft: 0, afterLeft: 0, maxY: 1200 } } };
        }
      }
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased' && params.x === 250 && params.y === 140) {
        iframeOverlayOpen = false;
      }
      return undefined;
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  const { tabs } = await scope.__exec('tabs', {});
  const tag = tabs[0].tag;

  const view = await scope.__exec('view', { tabTag: tag, viewOpts: { screenshot: false } });
  assert.equal(JSON.stringify(view.overlay.outsidePoint), JSON.stringify([250, 140]), 'iframe overlay outsidePoint transformed to top-level');
  assert.equal(view.scrollInfo.moreBelow, 1200, 'iframe scrollInfo promoted when top frame does not scroll');

  const act = await scope.__exec('act', { tabTag: tag, steps: [{ op: 'dismiss' }, { op: 'scroll', dy: 500 }], viewOpts: { screenshot: false } });
  assert.equal(act.ok, true);
  assert.equal(iframeOverlayOpen, false, 'dismiss clicked top-level transformed point (250,140) to close iframe overlay');
  assert.equal(act.actions[1], 'scrolled y: 0 -> 500/1200', 'scroll routed into child iframe');
  assert.ok(cdpCalls.some(([m, p]) => m === 'Input.dispatchMouseEvent' && p.type === 'mouseWheel' && p.x === 600 && p.y === 400 && p.deltaY === 500));
});

test('worker probes /health then /pair and only opens authenticated WebSocket to live Vega ports without duplicate probes', async () => {
  const probed = [];
  const paired = [];
  const wsUrls = [];
  class RecordingWS {
    constructor(url) {
      wsUrls.push(url);
      this.readyState = 1;
    }
    close() {}
  }
  const { scope } = createHarness({
    WebSocket: RecordingWS,
    fetch: async (url, opts) => {
      if (url.endsWith('/health')) {
        probed.push([url, opts.method]);
        if (url === 'http://127.0.0.1:47753/health') {
          if (opts.method === 'GET') return { ok: false, status: 403 };
          return { ok: true, json: async () => ({ ok: true, app: 'vega', version: '0.2.9' }) };
        }
        if (url === 'http://127.0.0.1:47754/health') {
          return { ok: true, json: async () => ({ ok: true, app: 'other-service' }) };
        }
        if (url === 'http://127.0.0.1:47755/health') return { ok: false, status: opts.method === 'GET' ? 403 : 405 };
        throw new TypeError('Failed to fetch');
      }
      if (url.endsWith('/pair')) {
        paired.push(url);
        return { ok: true, json: async () => ({ token: 't'.repeat(32), app: 'vega' }) };
      }
      throw Error('unexpected request');
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__loop = loop;', scope);
  scope.__loop();
  await new Promise(resolve => globalThis.setTimeout(resolve, 40));

  assert.equal(probed.filter(([, method]) => method === 'GET').length, 10);
  assert.deepEqual(probed.filter(([, method]) => method === 'POST').map(([url]) => url).sort(), ['http://127.0.0.1:47753/health', 'http://127.0.0.1:47755/health']);
  assert.deepEqual(paired, ['http://127.0.0.1:47753/pair'], 'only live Vega port pairs');
  assert.equal(wsUrls.length, 1, 'only live Vega port opens a WebSocket');
  assert.ok(wsUrls[0].startsWith('ws://127.0.0.1:47753/ws?clientId='));
  assert.ok(wsUrls[0].includes('token=' + 't'.repeat(32)));
});

test('native downloads expose progress, interruption and completion without tab guesses or replay', async () => {
  let query, calls = 0;
  let item = { id: 42, url: 'blob:https://example.com/export', filename: 'C:/Downloads/报告.csv', state: 'in_progress', bytesReceived: 0, totalBytes: -1, incognito: false };
  const chrome = {
    downloads: { search: async q => { query = q; calls++; return [item]; } },
    storage: { session: { get: async () => ({}), set: async () => {} } },
    tabs: { query: async () => [], onRemoved: event(), onReplaced: event(), onUpdated: event() },
    debugger: { onEvent: event(), onDetach: event() },
    runtime: { onMessage: event(), onInstalled: event(), onStartup: event() },
    alarms: { onAlarm: event() },
  };
  const scope = { chrome, crypto: webcrypto, URL, AbortSignal, AbortController, setTimeout, clearTimeout, fetch: async () => { throw Error('offline'); } };
  runInNewContext(await readFile(new URL('./worker.js', import.meta.url), 'utf8') + '\nglobalThis.run=args=>execute({operation:"downloads",args,expiresAt:Date.now()+3000});', scope);
  const first = await scope.run({ since: 0 });
  assert.equal(first.scope, 'browser');
  assert.equal(first.downloads[0].state, 'in_progress');
  assert.equal(first.downloads[0].totalBytes, -1);
  assert.equal(query.startedAfter, '1970-01-01T00:00:00.000Z');
  assert.equal(query.limit, 100);
  item = { ...item, state: 'interrupted', bytesReceived: 512, error: 'NETWORK_FAILED', canResume: true };
  const failed = await scope.run({ downloadId: '42', since: -1 });
  assert.equal(query.id, 42);
  assert.equal(query.startedAfter, undefined);
  assert.equal(failed.downloads[0].error, 'NETWORK_FAILED');
  item = { ...item, state: 'complete', bytesReceived: 1024, totalBytes: 1024, error: undefined, exists: true };
  const done = await scope.run({ downloadId: '42' });
  assert.equal(done.downloads[0].state, 'complete');
  assert.equal(done.downloads[0].path, item.filename);
  assert.equal(done.downloads[0].error, null);
  assert.equal((await scope.run({ incognito: true })).downloads.length, 0);
  for (const args of [{ since: -1 }, { since: '1' }, { since: 8640000000000001 }, { downloadId: 'oops' }, { downloadId: '9007199254740992' }, { incognito: 'true' }]) {
    await assert.rejects(scope.run(args));
  }
  assert.equal(calls, 4, 'invalid inputs must not query or trigger downloads');
  delete chrome.downloads;
  await assert.rejects(scope.run({}), /Vega Chrome/);
  assert.match(done.notice, /state=complete/);
});

test('screenshots reveal a minimized window or background tab instead of hanging', async () => {
  const calls = [];
  let win = { id: 5, state: 'minimized' };
  const tab = { id: 11, windowId: 5, url: 'https://example.com', active: false };
  const chrome = {
    storage: { session: { get: async () => ({}), set: async () => {} } },
    tabs: { query: async () => [tab], get: async () => ({ ...tab }), update: async (id, props) => { calls.push(['tab', id, props]); Object.assign(tab, props); }, onRemoved: event(), onReplaced: event(), onUpdated: event() },
    windows: { get: async () => ({ ...win }), update: async (id, props) => { calls.push(['window', id, props]); win = { ...win, ...props }; } },
    debugger: { attach: async () => {}, sendCommand: async (_t, method, params) => { if (settleProbe(params)) return {}; calls.push(['cdp', method]); return { data: 'png' }; }, onEvent: event(), onDetach: event() },
    runtime: { onMessage: event(), onInstalled: event(), onStartup: event() },
    alarms: { onAlarm: event() },
  };
  const scope = { chrome, crypto: webcrypto, URL, AbortSignal, AbortController, setTimeout, clearTimeout, fetch: async () => { throw Error('offline'); } };
  runInNewContext(await readFile(new URL('./worker.js', import.meta.url), 'utf8') +
    '\nglobalThis.run=async method=>execute({operation:"cdp",args:{tabTag:(await inventory())[0].tag,method},expiresAt:Date.now()+3000});', scope);
  assert.equal((await scope.run('Page.captureScreenshot')).data, 'png');
  assert.equal(
    JSON.stringify(calls.filter(([k, v]) => k !== 'cdp' || v === 'Page.captureScreenshot' || v === 'Runtime.evaluate')),
    JSON.stringify([['window', 5, { state: 'normal' }], ['tab', 11, { active: true }], ['cdp', 'Page.captureScreenshot']]),
  );
  calls.length = 0;
  await scope.run('Page.captureScreenshot');
  await scope.run('Runtime.evaluate');
  assert.equal(JSON.stringify(calls), JSON.stringify([['cdp', 'Page.captureScreenshot'], ['cdp', 'Runtime.evaluate']]), 'visible tabs and other commands are left alone');
});

test('devtools and debug record console replay, exceptions and network, filter, fetch bodies and reset on detach', async () => {
  const tab = { id: 11, windowId: 5, url: 'https://example.com', active: true };
  const sent = [];
  const chrome = {
    storage: { session: { get: async () => ({}), set: async () => {} } },
    tabs: { query: async () => [tab], get: async () => ({ ...tab }), onRemoved: event(), onReplaced: event(), onUpdated: event() },
    debugger: {
      attach: async () => {},
      sendCommand: async (_target, method) => {
        sent.push(method);
        const emit = (m, p) => chrome.debugger.onEvent.emit({ tabId: 11 }, m, p);
        if (method === 'Runtime.enable') emit('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: 'old' }, { type: 'object', preview: { properties: [{ name: 'a', value: '1' }] } }], timestamp: 1 });
        if (method === 'Network.getResponseBody') return { body: '{"ok":1}', base64Encoded: false };
        return {};
      },
      onEvent: event(),
      onDetach: event(),
    },
    runtime: { onMessage: event(), onInstalled: event(), onStartup: event() },
    alarms: { onAlarm: event() },
  };
  const scope = { chrome, crypto: webcrypto, URL, AbortSignal, AbortController, setTimeout, clearTimeout, fetch: async () => { throw Error('offline'); } };
  runInNewContext(await readFile(new URL('./worker.js', import.meta.url), 'utf8') +
    '\nglobalThis.run=async devtools=>execute({operation:"debug",args:{tabTag:(await inventory())[0].tag,...devtools},expiresAt:Date.now()+3000});', scope);
  const first = await scope.run();
  assert.equal(first.console.items[0].text, 'old {a: 1}', 'console history replayed by Runtime.enable');
  assert.equal(first.network.total, 0);
  const emit = (m, p, source = { tabId: 11 }) => chrome.debugger.onEvent.emit(source, m, p);
  emit('Runtime.exceptionThrown', { timestamp: 2, exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: x' }, url: 'https://example.com/a.js', lineNumber: 9 } });
  emit('Network.requestWillBeSent', { requestId: 'r1', request: { method: 'POST', url: 'https://example.com/api', postData: 'q=1' }, type: 'XHR', timestamp: 10, wallTime: 1000 });
  emit('Network.responseReceived', { requestId: 'r1', type: 'XHR', response: { status: 500, statusText: 'Err', mimeType: 'application/json' } });
  emit('Network.loadingFinished', { requestId: 'r1', timestamp: 10.25, encodedDataLength: 7 });
  emit('Network.requestWillBeSent', { requestId: 'r2', request: { method: 'GET', url: 'https://example.com/ok.png' }, type: 'Image', timestamp: 11, wallTime: 1001 });
  emit('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: 'iframe' }], timestamp: 3 }, { tabId: 11, sessionId: 'child' });
  const errors = await scope.run({ level: 'error' });
  assert.equal(errors.console.items.length, 1);
  assert.equal(errors.console.items[0].text, 'TypeError: x');
  assert.equal(errors.console.items[0].line, 10);
  assert.equal(errors.network.items.length, 1);
  assert.equal(errors.network.items[0].status, 500);
  assert.equal(errors.network.items[0].durationMs, 250);
  assert.equal(errors.network.items[0].postData, 'q=1');
  assert.equal((await scope.run({ kind: 'network', query: 'png' })).network.items[0].requestId, 'r2');
  assert.equal((await scope.run({ kind: 'network' })).console, undefined);
  assert.equal((await scope.run({ requestId: 'r1' })).body, '{"ok":1}');
  await assert.rejects(scope.run({ requestId: 'missing' }), /requestId/);
  for (const bad of [{ kind: 'dom' }, { limit: 0 }, { query: 1 }]) await assert.rejects(scope.run(bad));
  assert.equal(sent.filter(m => ['Runtime.enable', 'Log.enable', 'Network.enable'].includes(m)).length, 3, 'domains are enabled once per debugger session');
  assert.equal((await scope.run({ clear: true })).console.total, 2);
  assert.equal((await scope.run()).console.total, 0);
  chrome.debugger.onDetach.emit({ tabId: 11 });
  await scope.run();
  assert.equal(sent.filter(m => ['Runtime.enable', 'Log.enable', 'Network.enable'].includes(m)).length, 6, 're-enabled after detach');
});

test('a stuck debugger command times out, polling resumes and late results are not replayed', async () => {
  const replies = [];
  let polls = 0, calls = 0, finishCommand;
  const chrome = {
    extension: { isAllowedIncognitoAccess: async () => false },
    storage: { session: { get: async () => ({}), set: async () => {} } },
    tabs: { query: async () => [{ id: 11, url: 'https://example.com', active: true }], get: async () => ({ id: 11 }), onRemoved: event(), onReplaced: event(), onUpdated: event() },
    debugger: { attach: async () => {}, sendCommand: (_t, method, params) => { if (settleProbe(params) || method === 'Page.enable' || method === 'Page.getFrameTree') return Promise.resolve({}); calls++; return new Promise(resolve => { finishCommand = resolve; }); }, onDetach: event(), onEvent: event() },
    runtime: { id: 'test', onMessage: event(), onInstalled: event(), onStartup: event() },
    alarms: { onAlarm: event() },
  };
  const scope = {
    chrome, crypto: webcrypto, URL, AbortSignal, AbortController, setTimeout, clearTimeout,
    fetch: async (url, options) => {
      const endpoint = new URL(url);
      if (endpoint.port !== '47753') throw Error('offline');
      if (endpoint.pathname === '/health') return { ok: true, json: async () => ({ ok: true, app: 'vega' }) };
      if (endpoint.pathname === '/pair') return { ok: true, json: async () => ({ token: 't'.repeat(32), app: 'vega' }) };
      if (endpoint.pathname === '/reply') { replies.push(JSON.parse(options.body)); return { ok: true }; }
      if (polls++ >= 2) return new Promise(() => {});
      const [tab] = await scope.api.inventory();
      const command = polls === 1
        ? { id: 'stuck', operation: 'cdp', args: { tabTag: tab.tag, method: 'Runtime.evaluate' }, expiresAt: Date.now() + 50 }
        : { id: 'next', operation: 'tabs', args: {}, expiresAt: Date.now() + 3000 };
      return { ok: true, json: async () => ({ command }) };
    },
  };
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(source + '\nglobalThis.api={inventory,debuggerCall};', scope);
  for (let i = 0; i < 100 && replies.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(replies.length, 2);
  assert.match(replies[0].error, /响应超时.*不要重放/);
  assert.equal(replies[1].result.tabs.length, 1);
  finishCommand({ late: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal(replies.length, 2);
  let slowCalls = 0;
  assert.equal(await scope.api.debuggerCall({ expiresAt: Date.now() + 10000 }, async () => {
    slowCalls++; await new Promise(resolve => setTimeout(resolve, 100)); return 'ready';
  }), 'ready');
  assert.equal(slowCalls, 1);
});

test('navigation target events, multiple instances, reconnect, miniapps and attach settle', async () => {
  const tabs = [{ id: 11, windowId: 5, url: 'https://example.com/source', active: true }];
  const sent = [], delays = [], posts = [];
  const chrome = {
    extension: { isAllowedIncognitoAccess: async () => false },
    storage: { session: { get: async () => ({}), set: async () => {} }, local: { get: async () => ({}), set: async () => {} } },
    tabs: { query: async filter => structuredClone(filter?.active ? tabs.filter(t => t.active) : tabs), get: async id => tabs.find(t => t.id === id), onRemoved: event(), onReplaced: event(), onUpdated: event() },
    webNavigation: { onCreatedNavigationTarget: event() },
    debugger: { attach: async () => { sent.push('attach'); }, sendCommand: async (_t, method, params) => { sent.push(settleProbe(params) ? 'settle' : method); return {}; }, onEvent: event(), onDetach: event() },
    runtime: { id: 'test', getURL: p => p, onMessage: event(), onInstalled: event(), onStartup: event() },
    alarms: { onAlarm: event() },
  };
  const scope = {
    chrome, crypto: webcrypto, URL, AbortSignal, AbortController, clearTimeout,
    setTimeout: (fn, ms, ...args) => { delays.push(ms); return setTimeout(fn, ms, ...args); },
    fetch: async () => { throw Error('offline'); },
  };
  runInNewContext(await readFile(new URL('./worker.js', import.meta.url), 'utf8') + '\nglobalThis.api={inventory,execute,launchMiniapp,instances,globMatch,newer};', scope);

  const [source] = await scope.api.inventory();
  chrome.webNavigation.onCreatedNavigationTarget.emit({ tabId: 22, sourceTabId: 11, sourceFrameId: 0, url: 'https://example.com/child' });
  tabs.push({ id: 22, windowId: 5, url: 'https://example.com/child', active: false });
  const child = (await scope.api.inventory()).find(t => t.tag !== source.tag);
  assert.equal(child.openerTag, source.tag);

  scope.api.instances.set('fixture', async (path, body) => { posts.push({ path, body }); return { ok: true }; });
  await scope.api.launchMiniapp({ origin: 'fixture', appId: 'app', tabTag: child.tag }, tabs[0]);
  assert.equal(posts[0].path, '/miniapp/launch');
  assert.equal(posts[0].body.tabTag, source.tag);

  assert.ok(scope.api.globMatch('https://github.com/*/pull/*', 'https://github.com/a/b/pull/1?x=1'));
  assert.equal(scope.api.newer('0.2.9', '0.2.0'), true);
  assert.equal(scope.api.newer('0.1.9', '0.2.9'), false);

  await scope.api.execute({ operation: 'cdp', args: { tabTag: source.tag, method: 'Runtime.evaluate' }, expiresAt: Date.now() + 3000 });
  await scope.api.execute({ operation: 'cdp', args: { tabTag: source.tag, method: 'Input.dispatchMouseEvent' }, expiresAt: Date.now() + 3000 });
  assert.equal(JSON.stringify(sent.filter(s => s !== 'Page.enable' && s !== 'Page.getFrameTree')), JSON.stringify(['attach', 'settle', 'Runtime.evaluate', 'Input.dispatchMouseEvent']));
  assert.ok(delays.includes(300000), 'idle detach after five minutes');
});

test('attaching keeps a single Vega tab group, reuses it across detaches, merges duplicates, and skips cookies_export', async () => {
  const tabsList = [
    { id: 11, windowId: 5, url: 'https://example.com/1', title: 'One', active: true, status: 'complete', groupId: -1, incognito: false },
    { id: 12, windowId: 5, url: 'https://example.com/2', title: 'Two', active: false, status: 'complete', groupId: -1, incognito: false },
    { id: 13, windowId: 5, url: 'https://example.com/3', title: 'User', active: false, status: 'complete', groupId: 99, incognito: false },
  ];
  const groups = new Map([[99, { id: 99, windowId: 5, title: 'Work', color: 'green' }]]);
  let nextGroupId = 1;
  let createdGroups = 0;
  let ungrouped = 0;
  const { scope } = createHarness({
    tabs: {
      query: async (q = {}) => tabsList.filter(t =>
        (q.windowId === undefined || t.windowId === q.windowId)
        && (q.groupId === undefined || t.groupId === q.groupId)),
      get: async id => ({ ...tabsList.find(t => t.id === id) }),
      group: async ({ tabIds, groupId, createProperties }) => {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        let gid = groupId;
        if (gid === undefined) {
          gid = nextGroupId++;
          createdGroups++;
          groups.set(gid, { id: gid, windowId: createProperties.windowId, title: '', color: 'grey' });
        }
        for (const id of ids) {
          const t = tabsList.find(item => item.id === id);
          if (t) t.groupId = gid;
        }
        for (const [id] of [...groups]) {
          if (!tabsList.some(t => t.groupId === id)) groups.delete(id);
        }
        return gid;
      },
      ungroup: async () => { ungrouped++; },
    },
    tabGroups: {
      query: async (q = {}) => [...groups.values()].filter(g =>
        (q.windowId === undefined || g.windowId === q.windowId)
        && (q.title === undefined || g.title === q.title)),
      update: async (id, props) => {
        const g = groups.get(id);
        if (g) Object.assign(g, props);
        return g;
      },
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  await scope.__exec('cookies_export', {});
  assert.equal(createdGroups, 0, 'cookies_export must not group tabs');

  const { tabs } = await scope.__exec('tabs');
  const [t1, t2, t3] = tabs;

  for (let i = 0; i < 2; i++) {
    await scope.__exec('view', { tabTag: t1.tag, viewOpts: { screenshot: false } });
    await scope.__exec('stop', { tabTag: t1.tag });
  }
  await scope.__exec('view', { tabTag: t2.tag, viewOpts: { screenshot: false } });
  await scope.__exec('view', { tabTag: t3.tag, viewOpts: { screenshot: false } });

  assert.equal(createdGroups, 1, 'should create only one Vega tab group');
  assert.equal(ungrouped, 0, 'detaching should not ungroup and trigger group recreation');
  assert.equal(tabsList[0].groupId, 1);
  assert.equal(tabsList[1].groupId, 1);
  assert.equal(tabsList[2].groupId, 99, 'custom user tab group must remain untouched');

  groups.set(2, { id: 2, windowId: 5, title: 'Vega', color: 'blue' });
  tabsList[1].groupId = 2;
  await scope.__exec('stop', { tabTag: t2.tag });
  await scope.__exec('view', { tabTag: t2.tag, viewOpts: { screenshot: false } });
  assert.equal(tabsList[1].groupId, 1, 'duplicate Vega group tabs should merge into primary group');
  assert.equal(groups.has(2), false);
});

test('worker type handles native <select> via selectOption without insertText, and skips unchanged inventory writes', async () => {
  const selectCalls = [];
  let sessionSetCount = 0;
  let tabQueryCount = 0;
  const tab = { id: 11, windowId: 5, url: 'https://example.com', title: 'Example', active: true, status: 'complete', groupId: -1, incognito: false };
  const { scope, cdpCalls } = createHarness({
    tabs: {
      query: async () => { tabQueryCount += 1; return [tab]; },
    },
    onCdp: async (method, params) => {
      const expr = String(params?.expression || '');
      if (method === 'Runtime.evaluate' && expr.includes('__novaBrowser.resolve(4,"type")')) {
        return { result: { value: { x: 240, y: 120, rect: [200, 100, 80, 40], tag: 'select', role: 'select', name: 'Country', editable: false } } };
      }
      if (method === 'Runtime.evaluate' && expr.includes('__novaBrowser.selectOption(')) {
        selectCalls.push(expr);
        return { result: { value: { selected: 'United States', value: 'US' } } };
      }
      return undefined;
    },
  });
  scope.chrome.storage.session.set = async () => { sessionSetCount += 1; };
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);

  const first = await scope.__exec('tabs', {});
  assert.equal(sessionSetCount, 1);
  await scope.__exec('tabs', {});
  assert.equal(sessionSetCount, 1, 'unchanged inventory does not rewrite storage.session');

  const act = await scope.__exec('act', {
    tabTag: first.tabs[0].tag,
    steps: [{ op: 'type', id: 4, text: 'United States' }],
    viewOpts: { screenshot: false },
  });
  assert.equal(act.ok, true);
  assert.equal(selectCalls.length, 1);
  assert.ok(selectCalls[0].includes('selectOption(4,"United States")'));
  assert.equal(act.actions[0], 'selected "United States" in [4]');
  assert.equal(cdpCalls.some(([m]) => m === 'Input.insertText'), false, 'must not insertText into <select>');

  const queriesBeforeAct = tabQueryCount;
  await scope.__exec('act', {
    tabTag: first.tabs[0].tag,
    steps: [{ op: 'click', id: 1 }, { op: 'press', key: 'Tab' }, { op: 'press', key: 'Enter' }],
    viewOpts: { screenshot: false },
  });
  assert.equal(tabQueryCount, queriesBeforeAct + 2, 'mid-batch skips inventory() when no tab events fired');
});

test('worker iframeTransform clips out-of-bounds iframe items cleanly', async () => {
  const { scope } = createHarness({
    onCdp: async (method, params) => {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main-frame' }, childFrames: [{ frame: { id: 'child-frame' } }] } };
      }
      if (method === 'Page.createIsolatedWorld') {
        return { executionContextId: params.frameId === 'child-frame' ? 9 : 7 };
      }
      if (method === 'DOM.getFrameOwner') return { backendNodeId: 55 };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'iframe-obj' } };
      if (method === 'Runtime.callFunctionOn') return { result: { value: [200, 100, 1, 1, 300, 200] } };
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression || '');
        const isChild = params?.contextId === 9;
        if (expr.includes('__novaBrowser.observe(')) {
          if (!isChild) {
            return { result: { value: { url: 'https://example.com', title: 'Host', readyState: 'complete', viewport: [1280, 800, 1], scroll: [0, 0, 1280, 800], hasIframes: true, items: [], text: '' } } };
          }
          return {
            result: {
              value: {
                url: 'https://child.example.com',
                title: 'Child',
                readyState: 'complete',
                viewport: [300, 200, 1],
                scroll: [0, 0, 600, 200],
                items: [
                  { id: 1, role: 'button', name: 'VisibleBtn', x: 50, y: 50, rect: [30, 35, 40, 30], inView: true },
                  { id: 2, role: 'button', name: 'ClippedBtn', x: 350, y: 50, rect: [330, 35, 40, 30], inView: true },
                ],
                text: 'child',
              },
            },
          };
        }
      }
      return undefined;
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  const { tabs } = await scope.__exec('tabs', {});

  const view = await scope.__exec('view', { tabTag: tabs[0].tag, viewOpts: { screenshot: false } });
  assert.deepEqual(Array.from(view.items, i => i.name), ['VisibleBtn'], 'clipped out-of-bounds iframe item must be omitted');
  assert.equal(view.items[0].x, 250);
  assert.equal(view.items[0].y, 150);
});

test('open with viewOpts attaches before waitContent and forwards loadingState for skeleton pages', async () => {
  const evaluated = [];
  let currentTab = { id: 13, windowId: 5, url: 'https://spa.example.test/item/1', title: 'SPA', active: true, status: 'loading', groupId: -1, incognito: false };
  const { scope } = createHarness({
    tabs: {
      query: async () => [currentTab],
      get: async () => ({ ...currentTab }),
      create: async props => {
        currentTab = { ...currentTab, url: props.url, status: 'complete' };
        return { ...currentTab };
      },
    },
    onCdp: async (method, params) => {
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression || '');
        evaluated.push(expr);
        if (expr.includes('__novaBrowser.waitContent(')) {
          return { result: { value: { ready: false, stillLoading: true, skeleton: true } } };
        }
        if (expr.includes('__novaBrowser.observe(')) {
          return {
            result: {
              value: {
                url: currentTab.url,
                title: currentTab.title,
                readyState: 'complete',
                loadingState: { readyState: 'complete', skeleton: true, blank: true, textChars: 0, skeletonNodes: 6 },
                viewport: [1280, 800, 1],
                scroll: [0, 0, 1280, 800],
                items: [],
                text: '',
                observeMs: 4,
              },
            },
          };
        }
      }
      return undefined;
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  const opened = await scope.__exec('open', { url: 'https://spa.example.test/item/1', viewOpts: { screenshot: false } });
  assert.ok(evaluated.some(e => e.includes('__novaBrowser.waitContent(')), 'open must attach and invoke waitContent before final view');
  assert.deepEqual(opened.view.loadingState, { readyState: 'complete', skeleton: true, blank: true, textChars: 0, skeletonNodes: 6 });
});

test('eval bounds execution with CDP timeout and terminates wedged renderer scripts on timeout', async () => {
  let evalAttempt = 0;
  const terminated = [];
  const evalParams = [];
  const { scope } = createHarness({
    onCdp: async (method, params) => {
      if (method === 'Runtime.terminateExecution') {
        terminated.push(params);
        return {};
      }
      if (method === 'Runtime.evaluate' && String(params?.expression || '').includes('__novaBrowser.evalCode(')) {
        evalParams.push(params);
        evalAttempt++;
        if (evalAttempt === 1) {
          // Simulate a post-await backtracking regex wedging the renderer main thread until terminated.
          return new Promise(() => {});
        }
        if (evalAttempt === 2) {
          return { exceptionDetails: { text: 'Uncaught', exception: { description: 'Execution was terminated' } } };
        }
        return { result: { value: { ok: true, value: { recovered: true } } } };
      }
      return undefined;
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  const { tabs } = await scope.__exec('tabs', {});

  // 1) Hung eval hits tight deadline, invokes Runtime.terminateExecution, and does not leave the tab wedged.
  await assert.rejects(
    scope.__exec('eval', { tabTag: tabs[0].tag, code: '1+1' }, { expiresAt: Date.now() + 80 }),
    /脚本执行超时并已中止/,
  );
  assert.equal(terminated.length, 1, 'timed-out eval must send Runtime.terminateExecution to free the main thread');
  assert.ok(evalParams[0].timeout > 0 && evalParams[0].timeout <= 80, 'CDP Runtime.evaluate must carry a bounded timeout');
  assert.match(evalParams[0].expression, /__novaBrowser\.evalCode\("1\+1", \d+\)/);

  // 2) Synchronous V8 timeout surfaces a clear error without retrying.
  await assert.rejects(
    scope.__exec('eval', { tabTag: tabs[0].tag, code: 'while(true){}' }, { expiresAt: Date.now() + 6000 }),
    /脚本执行超时并已中止/,
  );
  assert.equal(evalParams[1].timeout <= 6000, true);

  // 3) Subsequent eval recovers immediately in a fresh isolated world.
  const ok = await scope.__exec('eval', { tabTag: tabs[0].tag, code: '({recovered:true})' }, { expiresAt: Date.now() + 6000 });
  assert.deepEqual(JSON.parse(JSON.stringify(ok)), { ok: true, value: { recovered: true } });
});

test('page_runtime evalCode times out hung async promises cleanly', async () => {
  const runtimeSrc = await readFile(new URL('../../../server/assets/browser/page_runtime.js', import.meta.url), 'utf8');
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    scrollX: 0,
    scrollY: 0,
    setTimeout,
    clearTimeout,
    document: { readyState: 'complete', documentElement: {}, body: null },
  };
  win.window = win;
  win.globalThis = win;
  runInNewContext(runtimeSrc, win);
  const timedOut = await win.__novaBrowser.evalCode('new Promise(() => {})', 40);
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error, /超时/);
  const ok = await win.__novaBrowser.evalCode('Promise.resolve({ n: 42 })', 500);
  assert.deepEqual(JSON.parse(JSON.stringify(ok)), { ok: true, value: { n: 42 } });
});

test('act retries transient read-only resolveElement timeout within grace period and succeeds without failing', async () => {
  let resolveAttempts = 0;
  const { scope, cdpCalls } = createHarness({
    onCdp: async (method, params) => {
      const expr = String(params?.expression || '');
      if (method === 'Runtime.evaluate' && expr.includes('__novaBrowser.resolve(9,"click")')) {
        resolveAttempts++;
        if (resolveAttempts === 1) {
          // Simulate main-thread busy stall exceeding Attempt 1 timeout.
          return new Promise(() => {});
        }
        return { result: { value: { x: 340, y: 322, rect: [300, 300, 80, 44], name: '指标 15', editable: false } } };
      }
      return undefined;
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  const { tabs } = await scope.__exec('tabs', {});

  const res = await scope.__exec(
    'act',
    { tabTag: tabs[0].tag, steps: [{ op: 'click', id: 9 }], viewOpts: { screenshot: false } },
    { expiresAt: Date.now() + 260 },
  );
  assert.equal(res.ok, true, 'grace retry should recover transparently once main thread unblocks');
  assert.equal(res.completed, 1);
  assert.equal(resolveAttempts, 2);
  assert.equal(res.actions[0], 'clicked [9] "指标 15"');
  assert.ok(cdpCalls.some(([m, p]) => m === 'Input.dispatchMouseEvent' && p.type === 'mouseReleased' && p.x === 340 && p.y === 322));
});

test('act distinguishes exhausted read-only resolve timeout (executed=false) from semantic errors and post-dispatch timeouts', async () => {
  let mode = 'timeout';
  let resolveCalls = 0;
  const { scope, cdpCalls } = createHarness({
    onCdp: async (method, params) => {
      const expr = String(params?.expression || '');
      if (method === 'Runtime.evaluate' && expr.includes('__novaBrowser.resolve(9,"click")')) {
        resolveCalls++;
        if (mode === 'timeout') return new Promise(() => {});
        if (mode === 'stale') {
          return { exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: 元素 [9] 已消失或页面已变化，请重新查看视图' } } };
        }
        return { result: { value: { x: 340, y: 322, rect: [300, 300, 80, 44], name: '指标 15', editable: false } } };
      }
      if (mode === 'post_dispatch' && method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
        throw Error('Chrome 调试命令响应超时；结果可能已执行，请先观察，不要重放动作 (Input.dispatchMouseEvent)');
      }
      return undefined;
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  const { tabs } = await scope.__exec('tabs', {});
  const tag = tabs[0].tag;

  // 1) Exhausted read-only resolve timeout -> reports executed=false, retries > 1, never dispatches click.
  const timedOut = await scope.__exec(
    'act',
    { tabTag: tag, steps: [{ op: 'click', id: 9 }], viewOpts: { screenshot: false } },
    { expiresAt: Date.now() + 220 },
  );
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.completed, 0);
  assert.equal(timedOut.executed, false);
  assert.ok(resolveCalls >= 2, `expected at least 2 resolve attempts, got ${resolveCalls}`);
  assert.match(timedOut.error, /动作尚未执行/);
  assert.match(timedOut.error, /已自动重试/);
  assert.ok(!timedOut.error.includes('结果可能已执行'), 'must not claim read-only lookup may have executed');
  assert.equal(cdpCalls.some(([m]) => m === 'Input.dispatchMouseEvent'), false);
  assert.ok(timedOut.view, 'still attaches fresh view after read-only timeout');

  // 2) Semantic stale-element error -> fails immediately without retrying.
  mode = 'stale';
  resolveCalls = 0;
  const stale = await scope.__exec(
    'act',
    { tabTag: tag, steps: [{ op: 'click', id: 9 }], viewOpts: { screenshot: false } },
    { expiresAt: Date.now() + 500 },
  );
  assert.equal(stale.ok, false);
  assert.equal(resolveCalls, 1, 'semantic stale-element error must not retry');
  assert.match(stale.error, /已消失或页面已变化/);

  // 3) Post-dispatch timeout -> preserves strict "may have executed" safety warning and never sets executed=false.
  mode = 'post_dispatch';
  const post = await scope.__exec(
    'act',
    { tabTag: tag, steps: [{ op: 'click', id: 9 }], viewOpts: { screenshot: false } },
    { expiresAt: Date.now() + 500 },
  );
  assert.equal(post.ok, false);
  assert.equal(post.executed, undefined);
  assert.match(post.error, /结果可能已执行，请先观察，不要重放动作/);
});

test('serial cursor animations are deducted from command timeout budget and notify onExtend', async () => {
  const extensions = [];
  const cursorOrder = [];
  const { scope } = createHarness({
    onCdp: async (method, params) => {
      const expr = String(params?.expression || '');
      if (method === 'Runtime.evaluate' && expr.includes('__novaBrowser.cursor.moveTo(')) {
        cursorOrder.push('moveTo:start');
        await new Promise(r => setTimeout(r, 90));
        cursorOrder.push('moveTo:end');
        return { result: { value: [240, 120] } };
      }
      if (method === 'Runtime.evaluate' && expr.includes('__novaBrowser.cursor.click(')) {
        cursorOrder.push('clickAnim:start');
        await new Promise(r => setTimeout(r, 60));
        cursorOrder.push('clickAnim:end');
        return { result: { value: true } };
      }
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') {
        cursorOrder.push('mousePressed');
      }
      if (method === 'Runtime.evaluate' && expr.includes('__novaBrowser.resolve(2,"click")')) {
        // Takes 70ms; without cursor credit (90+60=150ms already spent), a 180ms total budget would starve step 2.
        await new Promise(r => setTimeout(r, 70));
        return { result: { value: { x: 260, y: 140, rect: [220, 120, 80, 40], name: 'Next', editable: false } } };
      }
      return undefined;
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  const { tabs } = await scope.__exec('tabs', {});

  const res = await scope.__exec(
    'act',
    { tabTag: tabs[0].tag, steps: [{ op: 'click', id: 1 }, { op: 'click', id: 2 }], viewOpts: { screenshot: false } },
    { expiresAt: Date.now() + 260, onExtend: ms => extensions.push(ms) },
  );
  assert.equal(res.ok, true);
  assert.equal(res.completed, 2);
  assert.ok(res.cursorMs >= 130, `expected tracked cursorMs >= 130, got ${res.cursorMs}`);
  const totalExtended = extensions.reduce((a, b) => a + b, 0);
  assert.ok(totalExtended >= 130, `expected onExtend credit >= 130ms, got ${totalExtended}`);
  assert.ok(cursorOrder.indexOf('moveTo:end') < cursorOrder.indexOf('clickAnim:start'), 'cursor animations remain serial');
  assert.ok(cursorOrder.indexOf('clickAnim:end') < cursorOrder.indexOf('mousePressed'), 'cursor click animation completes before mousePressed');
});

test('concurrent view screenshots in the same window overlap DOM observe but serialize tab activation + captureScreenshot', async () => {
  const tabsList = [
    { id: 11, windowId: 5, url: 'https://a.example', title: 'A', active: true, status: 'complete', groupId: -1, incognito: false },
    { id: 12, windowId: 5, url: 'https://b.example', title: 'B', active: false, status: 'complete', groupId: -1, incognito: false },
  ];
  let activeObserves = 0, peakObserves = 0;
  let activeShots = 0, peakShots = 0;
  let releaseObserves;
  const bothObserving = new Promise(resolve => { releaseObserves = resolve; });
  const shotActiveMatches = [];

  const { scope } = createHarness({
    tabs: {
      query: async () => tabsList.map(t => ({ ...t })),
      get: async id => ({ ...tabsList.find(t => t.id === id) }),
      update: async (id, props) => {
        if (props.active) {
          for (const t of tabsList) t.active = t.id === id;
        }
        const target = tabsList.find(t => t.id === id);
        Object.assign(target, props);
        return { ...target };
      },
    },
    onCdp: async (method, params) => {
      const expr = String(params?.expression || '');
      if (method === 'Runtime.evaluate' && expr.includes('__novaBrowser.observe(')) {
        activeObserves++;
        peakObserves = Math.max(peakObserves, activeObserves);
        if (peakObserves >= 2) releaseObserves();
        await Promise.race([bothObserving, new Promise(r => setTimeout(r, 80))]);
        activeObserves--;
        return { result: { value: { url: 'https://example', title: 'T', readyState: 'complete', viewport: [1280, 800, 1], scroll: [0, 0, 1280, 800], items: [], text: 'ok', observeMs: 5 } } };
      }
      if (method === 'Page.captureScreenshot') {
        activeShots++;
        peakShots = Math.max(peakShots, activeShots);
        const activeTab = tabsList.find(t => t.active);
        const beforeActiveId = activeTab?.id;
        await new Promise(r => setTimeout(r, 40));
        const afterActiveId = tabsList.find(t => t.active)?.id;
        shotActiveMatches.push(beforeActiveId === afterActiveId);
        activeShots--;
        return { data: `shot-${beforeActiveId}` };
      }
      return undefined;
    },
  });

  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  const { tabs } = await scope.__exec('tabs', {});
  assert.equal(tabs.length, 2);

  const [viewA, viewB] = await Promise.all([
    scope.__exec('view', { tabTag: tabs[0].tag, viewOpts: { screenshot: true } }),
    scope.__exec('view', { tabTag: tabs[1].tag, viewOpts: { screenshot: true } }),
  ]);

  assert.equal(peakObserves, 2, 'DOM observe on different tabs must overlap in parallel');
  assert.equal(peakShots, 1, 'same-window screenshots must serialize so tabs do not steal active focus mid-capture');
  assert.deepEqual(shotActiveMatches, [true, true], 'active tab must stay unchanged throughout captureScreenshot');
  assert.equal(viewA.screenshotB64, 'shot-11');
  assert.equal(viewB.screenshotB64, 'shot-12');
});

test('download op uses chrome.downloads.download silently, waits via onChanged, and validates inputs', async () => {
  const started = [];
  const items = new Map();
  const onChanged = {
    listeners: [],
    addListener(fn) { this.listeners.push(fn); },
    removeListener(fn) { this.listeners = this.listeners.filter(f => f !== fn); },
    emit(...args) { for (const fn of [...this.listeners]) fn(...args); },
  };
  let nextId = 70;
  const { scope } = createHarness({
    downloads: {
      download: async opts => {
        const id = ++nextId;
        started.push(opts);
        const rec = {
          id,
          url: opts.url,
          finalUrl: opts.url,
          filename: `/tmp/downloads/${opts.filename || 'proto.jpg'}`,
          state: 'in_progress',
          bytesReceived: 128,
          totalBytes: 4096,
          startTime: new Date().toISOString(),
          endTime: '',
          error: '',
          paused: false,
          canResume: false,
          exists: true,
          danger: 'safe',
          mime: 'image/jpeg',
          incognito: false,
        };
        items.set(id, rec);
        if (!opts.url.includes('slow')) {
          setTimeout(() => {
            rec.state = 'complete';
            rec.bytesReceived = 4096;
            rec.endTime = new Date().toISOString();
            onChanged.emit({ id, state: { current: 'complete' } });
          }, 20);
        }
        return id;
      },
      search: async q => (q.id !== undefined ? (items.has(q.id) ? [{ ...items.get(q.id) }] : []) : [...items.values()]),
      onChanged,
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);

  const ok = await scope.__exec('download', { url: 'https://tapd.example/img/proto', filename: 'proto.jpg', waitMs: 2000 });
  assert.equal(ok.downloadId, '71');
  assert.equal(ok.download.state, 'complete');
  assert.equal(ok.download.path, '/tmp/downloads/proto.jpg');
  assert.equal(ok.downloads.length, 1);
  assert.equal(ok.timedOut, undefined);
  assert.deepEqual({ ...started[0] }, {
    url: 'https://tapd.example/img/proto',
    filename: 'proto.jpg',
    saveAs: false,
    conflictAction: 'uniquify',
  });
  assert.equal(onChanged.listeners.length, 0, 'onChanged listener cleaned up after completion');

  const slow = await scope.__exec('download', { url: 'https://tapd.example/img/slow', waitMs: 60 });
  assert.equal(slow.downloadId, '72');
  assert.equal(slow.download.state, 'in_progress');
  assert.equal(slow.timedOut, true);
  assert.match(slow.notice, /browser_debug/);
  assert.equal(onChanged.listeners.length, 0, 'onChanged listener cleaned up after timeout');

  await assert.rejects(scope.__exec('download', { url: 'file:///etc/passwd' }), /HTTP\(S\)/);
  await assert.rejects(scope.__exec('download', { url: 'https://tapd.example/a', filename: '../evil.jpg' }), /安全文件名/);
  await assert.rejects(scope.__exec('download', { url: 'https://tapd.example/a', filename: 'sub/a.jpg' }), /安全文件名/);
  await assert.rejects(scope.__exec('download', {}), /url 或 downloadId/);
  await assert.rejects(scope.__exec('download', { downloadId: 'bad-id' }), /正整数/);
});

test('download op auto-resumes recoverable interruptions with backoff and supports explicit downloadId resume', async () => {
  const items = new Map();
  const resumeCalls = [];
  const downloadCalls = [];
  const onChanged = {
    listeners: [],
    addListener(fn) { this.listeners.push(fn); },
    removeListener(fn) { this.listeners = this.listeners.filter(f => f !== fn); },
    emit(...args) { for (const fn of [...this.listeners]) fn(...args); },
  };
  let nextId = 100;
  const { scope } = createHarness({
    downloads: {
      download: async opts => {
        const id = ++nextId;
        downloadCalls.push(opts);
        const rec = {
          id,
          url: opts.url,
          finalUrl: opts.url,
          filename: `/tmp/downloads/${opts.filename || 'big.png'}`,
          state: 'in_progress',
          bytesReceived: 1024,
          totalBytes: 4096,
          error: '',
          paused: false,
          canResume: opts.url.includes('no-resume') ? false : true,
          exists: false,
          mime: 'image/png',
          incognito: false,
        };
        items.set(id, rec);
        setTimeout(() => {
          rec.state = 'interrupted';
          rec.error = 'NETWORK_FAILED';
          onChanged.emit({ id, state: { current: 'interrupted' } });
        }, 15);
        return id;
      },
      resume: async id => {
        resumeCalls.push(id);
        const rec = items.get(id);
        if (!rec) throw Error('missing');
        rec.state = 'in_progress';
        rec.error = '';
        const count = resumeCalls.filter(x => x === id).length;
        setTimeout(() => {
          if (count === 1 && rec.url.includes('flaky')) {
            // First resume fails again; second resume succeeds.
            rec.state = 'interrupted';
            rec.error = 'NETWORK_TIMEOUT';
            rec.bytesReceived = 2048;
            onChanged.emit({ id, state: { current: 'interrupted' } });
          } else {
            rec.state = 'complete';
            rec.bytesReceived = rec.totalBytes;
            rec.exists = true;
            onChanged.emit({ id, state: { current: 'complete' } });
          }
        }, 15);
      },
      search: async q => (q.id !== undefined ? (items.has(q.id) ? [{ ...items.get(q.id) }] : []) : [...items.values()]),
      onChanged,
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);

  // 1. Auto-resume recovers after 2 transient interruptions (NETWORK_FAILED -> NETWORK_TIMEOUT -> complete).
  const recovered = await scope.__exec('download', { url: 'https://tapd.example/flaky.png', waitMs: 5000 });
  assert.equal(recovered.download.state, 'complete');
  assert.equal(recovered.resumeAttempts, 2);
  assert.equal(resumeCalls.filter(x => x === 101).length, 2);

  // 2. Non-resumable interruption does NOT call resume and returns structured diagnostics.
  const nonResumable = await scope.__exec('download', { url: 'https://tapd.example/no-resume.png', waitMs: 1000 });
  assert.equal(nonResumable.download.state, 'interrupted');
  assert.equal(nonResumable.download.canResume, false);
  assert.equal(nonResumable.resumeAttempts, 0);
  assert.equal(resumeCalls.filter(x => x === 102).length, 0);

  // 3. Explicit downloadId resumes an existing interrupted download without calling chrome.downloads.download.
  items.set(555, {
    id: 555,
    url: 'https://tapd.example/manual.png',
    finalUrl: 'https://tapd.example/manual.png',
    filename: '/tmp/downloads/manual.png',
    state: 'interrupted',
    bytesReceived: 1500,
    totalBytes: 4096,
    error: 'NETWORK_DISCONNECTED',
    paused: false,
    canResume: true,
    exists: false,
    mime: 'image/png',
    incognito: false,
  });
  const beforeDownloads = downloadCalls.length;
  const resumed = await scope.__exec('download', { downloadId: '555', waitMs: 2000 });
  assert.equal(downloadCalls.length, beforeDownloads, 'explicit downloadId must not start a new download');
  assert.equal(resumed.downloadId, '555');
  assert.equal(resumed.download.state, 'complete');
  assert.equal(resumed.resumeAttempts, 1);
});

test('download_cancel cancels only an in-progress download and ignores already finished records', async () => {
  const items = new Map();
  const cancelCalls = [];
  items.set(501, { id: 501, url: 'https://tapd.example/big.xlsx', filename: '/tmp/downloads/big.xlsx', state: 'in_progress', bytesReceived: 10, totalBytes: 100, paused: false, canResume: true, exists: false, error: '', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', incognito: false, startTime: new Date().toISOString(), endTime: '' });
  items.set(502, { ...items.get(501), id: 502, state: 'complete', bytesReceived: 100, exists: true });
  const { scope } = createHarness({
    downloads: {
      search: async q => (q.id !== undefined ? (items.has(q.id) ? [{ ...items.get(q.id) }] : []) : [...items.values()]),
      cancel: async id => {
        cancelCalls.push(id);
        (scope.downloadCancelled ||= []).push(id);
      },
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);

  // The result crosses a vm realm boundary, so compare by value rather than by reference.
  const plain = value => JSON.parse(JSON.stringify(value));
  const running = plain(await scope.__exec('download_cancel', { downloadId: '501' }));
  assert.deepEqual(running, { ok: true, downloadId: '501', cancelled: true });
  assert.deepEqual(cancelCalls, [501]);

  // A finished download must never be cancelled, and unknown ids are reported as not cancelled.
  assert.deepEqual(plain(await scope.__exec('download_cancel', { downloadId: '502' })), { ok: true, downloadId: '502', cancelled: false });
  assert.deepEqual(plain(await scope.__exec('download_cancel', { downloadId: '999' })), { ok: true, downloadId: '999', cancelled: false });
  assert.deepEqual(cancelCalls, [501]);

  await assert.rejects(scope.__exec('download_cancel', { downloadId: 'bad-id' }), /正整数/);
  await assert.rejects(scope.__exec('download_cancel', {}), /正整数/);
});

test('ws transport executes different-tab commands and concurrent opens in parallel while serializing same-tab commands', async () => {
  const tabsList = [
    { id: 11, windowId: 5, url: 'https://a.example', title: 'A', active: true, status: 'complete', groupId: -1, incognito: false },
    { id: 12, windowId: 5, url: 'https://b.example', title: 'B', active: false, status: 'complete', groupId: -1, incognito: false },
  ];
  let nextTabId = 20;
  const createdActiveFlags = [];
  let activeObserves = 0, peakObserves = 0;
  let activeShots = 0, peakShots = 0;
  let releaseBothObserves;
  const bothObservesEntered = new Promise(resolve => { releaseBothObserves = resolve; });

  let activeOpenObserves = 0, peakOpenObserves = 0;
  let releaseBothOpenObserves;
  const bothOpenObservesEntered = new Promise(resolve => { releaseBothOpenObserves = resolve; });

  const sameTabEvents = [];

  const { scope } = createHarness({
    tabs: {
      query: async () => tabsList.map(t => ({ ...t })),
      get: async id => ({ ...tabsList.find(t => t.id === id) }),
      create: async props => {
        createdActiveFlags.push(props.active);
        const tab = {
          id: nextTabId++,
          windowId: props.windowId ?? 5,
          url: props.url || 'about:blank',
          title: props.url || '',
          active: props.active !== false,
          status: 'complete',
          groupId: -1,
          incognito: false,
        };
        if (tab.active) for (const t of tabsList) t.active = false;
        tabsList.push(tab);
        return { ...tab };
      },
      update: async (id, props) => {
        if (props.active) for (const t of tabsList) t.active = t.id === id;
        const target = tabsList.find(t => t.id === id);
        Object.assign(target, props);
        return { ...target };
      },
    },
    onCdp: async (method, params, _chrome, target) => {
      const expr = String(params?.expression || '');
      if (method === 'Runtime.evaluate' && expr.includes('__novaBrowser.observe(')) {
        if (target.tabId >= 20) {
          activeOpenObserves++;
          peakOpenObserves = Math.max(peakOpenObserves, activeOpenObserves);
          if (peakOpenObserves >= 2) releaseBothOpenObserves();
          await Promise.race([bothOpenObservesEntered, new Promise(r => setTimeout(r, 120))]);
          activeOpenObserves--;
        } else {
          activeObserves++;
          peakObserves = Math.max(peakObserves, activeObserves);
          if (peakObserves >= 2) releaseBothObserves();
          await Promise.race([bothObservesEntered, new Promise(r => setTimeout(r, 120))]);
          activeObserves--;
        }
        return { result: { value: { url: `https://tab-${target.tabId}.example`, title: 'T', readyState: 'complete', viewport: [1280, 800, 1], scroll: [0, 0, 1280, 800], items: [], text: 'ok', observeMs: 5 } } };
      }
      if (method === 'Runtime.evaluate' && expr.includes('__novaBrowser.evalCode(')) {
        const tag = expr.includes('first') ? '1' : '2';
        sameTabEvents.push(`start:${tag}`);
        await new Promise(r => setTimeout(r, tag === '1' ? 35 : 5));
        sameTabEvents.push(`end:${tag}`);
        return { result: { value: { ok: true, value: tag } } };
      }
      if (method === 'Page.captureScreenshot') {
        activeShots++;
        peakShots = Math.max(peakShots, activeShots);
        await new Promise(r => setTimeout(r, 25));
        activeShots--;
        return { data: `shot-${target.tabId}` };
      }
      return undefined;
    },
  });

  const sent = [];
  const replies = new Map();
  let fakeWs;
  class FakeWebSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 1;
      fakeWs = this;
      queueMicrotask(() => this.onopen?.());
    }
    send(raw) {
      const msg = JSON.parse(raw);
      sent.push(msg);
      if (msg.type === 'reply' && replies.has(msg.id)) {
        const { resolve, reject } = replies.get(msg.id);
        replies.delete(msg.id);
        if (msg.error) reject(Error(msg.error));
        else resolve(msg.result);
      }
    }
    close() {
      this.readyState = 3;
      this.onclose?.({ code: 1000 });
    }
  }
  scope.WebSocket = FakeWebSocket;
  scope.chrome.windows = {
    getAll: async () => [{ id: 5, incognito: false, state: 'normal' }],
    get: async () => ({ id: 5, state: 'normal' }),
    update: async () => ({}),
    create: async () => ({ id: 6, tabs: [] }),
  };

  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__runWs = runWsTransport; globalThis.__ready = ready;', scope);
  await scope.__ready();
  const transportDone = scope.__runWs('http://127.0.0.1:47753', 't'.repeat(32));
  await new Promise(r => setTimeout(r, 10));

  const sendCmd = (id, op, args) => new Promise((resolve, reject) => {
    replies.set(id, { resolve, reject });
    fakeWs.onmessage({ data: JSON.stringify({ type: 'cmd', id, op, args, expiresAt: Date.now() + 10000 }) });
  });

  const { tabs } = await sendCmd('tabs-1', 'tabs', {});
  assert.equal(tabs.length, 2);

  // 1) Different tabs over WebSocket run DOM observe in parallel, only screenshot serializes per window.
  const [vA, vB] = await Promise.all([
    sendCmd('view-a', 'view', { tabTag: tabs[0].tag, viewOpts: { screenshot: true } }),
    sendCmd('view-b', 'view', { tabTag: tabs[1].tag, viewOpts: { screenshot: true } }),
  ]);
  assert.equal(peakObserves, 2, 'WS commands for different tabs must overlap in parallel');
  assert.equal(peakShots, 1, 'same-window screenshots must still serialize');
  assert.equal(vA.screenshotB64, 'shot-11');
  assert.equal(vB.screenshotB64, 'shot-12');

  // 2) Same tab commands over WebSocket remain strictly FIFO serialized.
  const [e1, e2] = await Promise.all([
    sendCmd('eval-1', 'eval', { tabTag: tabs[0].tag, code: '"first"' }),
    sendCmd('eval-2', 'eval', { tabTag: tabs[0].tag, code: '"second"' }),
  ]);
  assert.equal(e1.value, '1');
  assert.equal(e2.value, '2');
  assert.deepEqual(sameTabEvents, ['start:1', 'end:1', 'start:2', 'end:2'], 'same-tab commands must not interleave');

  // 3) Concurrent open with viewOpts creates tabs with active:false and loads/observes both in parallel.
  const [o1, o2] = await Promise.all([
    sendCmd('open-1', 'open', { url: 'https://open-a.example', viewOpts: { screenshot: false } }),
    sendCmd('open-2', 'open', { url: 'https://open-b.example', viewOpts: { screenshot: false } }),
  ]);
  assert.notEqual(o1.tabTag, o2.tabTag);
  assert.deepEqual(createdActiveFlags, [false, false], 'background open must not steal active focus');
  assert.equal(peakOpenObserves, 2, 'concurrent open commands must observe in parallel after fast creation');

  fakeWs.close();
  await transportDone;
});

test('worker press Ctrl+C grants clipboard permissions and returns TSV text + htmlImages', async () => {
  const { scope, cdpCalls } = createHarness({
    onCdp: async (method, params) => {
      const expr = String(params?.expression || '');
      if (method === 'Browser.grantPermissions') {
        return {};
      }
      if (method === 'Runtime.evaluate' && expr.includes('readClipboardPayload')) {
        return {
          result: {
            value: {
              ok: true,
              text: '组件类型\t问题描述\t优先级\n可视化图表\thover态不统一\tP0',
              htmlImages: ['https://doc.weixin.qq.com/img/row18.png'],
            },
          },
        };
      }
      return undefined;
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  const { tabs } = await scope.__exec('tabs', {});
  const res = await scope.__exec('act', {
    tabTag: tabs[0].tag,
    steps: [{ op: 'press', key: 'Ctrl+C' }],
    viewOpts: { screenshot: false },
  });
  assert.equal(res.ok, true);
  assert.ok(
    cdpCalls.some(([m, p]) => m === 'Browser.grantPermissions' && p.permissions?.includes('clipboardReadWrite')),
    'Ctrl+C must grant clipboardReadWrite permission before reading clipboard',
  );
  assert.equal(res.clipboard?.text, '组件类型\t问题描述\t优先级\n可视化图表\thover态不统一\tP0');
  assert.deepEqual(res.clipboard?.htmlImages, ['https://doc.weixin.qq.com/img/row18.png']);
});

test('worker scroll reports canvasScroll guidance instead of misleading 0 -> 0/0 on canvas-dominated pages', async () => {
  const { scope, cdpCalls } = createHarness({
    onCdp: async (method, params) => {
      const expr = String(params?.expression || '');
      if (method === 'Runtime.evaluate' && expr.includes('__novaBrowser.scrollTarget(')) {
        return { result: { value: { x: 700, y: 450, top: 0, left: 0, maxY: 0, canvasScroll: true } } };
      }
      if (method === 'Runtime.evaluate' && expr.includes('__novaBrowser.verifyOrFallbackScroll(')) {
        return { result: { value: { beforeTop: 0, afterTop: 0, beforeLeft: 0, afterLeft: 0, maxY: 0, canvasScroll: true } } };
      }
      return undefined;
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  const { tabs } = await scope.__exec('tabs', {});
  const res = await scope.__exec('act', {
    tabTag: tabs[0].tag,
    steps: [{ op: 'scroll', dy: 480 }],
    viewOpts: { screenshot: false },
  });
  assert.equal(res.ok, true);
  assert.match(res.actions[0], /scrolled canvas dx=0 dy=480/);
  assert.ok(!res.actions[0].includes('0 -> 0/0'), 'must not report misleading DOM 0 -> 0/0 for canvas scroll');
  assert.ok(cdpCalls.some(([m, p]) => m === 'Input.dispatchMouseEvent' && p.type === 'mouseWheel' && p.x === 700 && p.y === 450 && p.deltaY === 480));
});

test('window activation/shot lock wait is excluded from command timeout budget via incremental lock extend', async () => {
  const tabsList = [
    { id: 11, windowId: 5, url: 'https://a.example', title: 'A', active: true, status: 'complete', groupId: -1, incognito: false },
    { id: 12, windowId: 5, url: 'https://b.example', title: 'B', active: false, status: 'complete', groupId: -1, incognito: false },
  ];
  let releaseShotA;
  const shotAHold = new Promise(resolve => { releaseShotA = resolve; });
  let shotAStarted;
  const shotAReady = new Promise(resolve => { shotAStarted = resolve; });

  const { scope } = createHarness({
    tabs: {
      query: async () => tabsList.map(t => ({ ...t })),
      get: async id => ({ ...tabsList.find(t => t.id === id) }),
      update: async (id, props) => {
        if (props.active) {
          for (const t of tabsList) t.active = t.id === id;
        }
        const target = tabsList.find(t => t.id === id);
        Object.assign(target, props);
        return { ...target };
      },
    },
    onCdp: async (method, params, _chrome, target) => {
      const tabId = target?.tabId;
      if (method === 'Page.captureScreenshot') {
        if (tabId === 11) {
          shotAStarted();
          await shotAHold;
          return { data: 'shot-11' };
        }
        await new Promise(r => setTimeout(r, 35));
        return { data: `shot-${tabId}` };
      }
      return undefined;
    },
  });

  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  const { tabs } = await scope.__exec('tabs', {});

  // Tab A holds the window shot/activation lock for 220ms.
  const shotA = scope.__exec('view', { tabTag: tabs[0].tag, viewOpts: { screenshot: true } });
  await shotAReady;

  // Tab B issues cdp Page.captureScreenshot with a tight 140ms budget (< 220ms lock wait).
  // Incremental lock-wait credits must keep its budget alive while waiting and allow post-lock capture to succeed.
  const lockExtensions = [];
  const startB = Date.now();
  const shotB = scope.__exec(
    'cdp',
    { tabTag: tabs[1].tag, method: 'Page.captureScreenshot', params: { format: 'png' } },
    {
      expiresAt: startB + 140,
      onExtend: (ms, reason) => lockExtensions.push({ ms, reason, at: Date.now() - startB }),
    },
  );

  await new Promise(r => setTimeout(r, 220));
  releaseShotA();

  const [resA, resB] = await Promise.all([shotA, shotB]);
  assert.equal(resA.screenshotB64, 'shot-11');
  assert.equal(resB.data, 'shot-12');
  assert.ok(lockExtensions.length >= 2, `expected incremental lock-wait heartbeat extensions, got ${JSON.stringify(lockExtensions)}`);
  assert.ok(lockExtensions.every(e => e.reason === 'lock'), `expected reason="lock", got ${JSON.stringify(lockExtensions)}`);
  const totalLockCredit = lockExtensions.reduce((s, e) => s + e.ms, 0);
  assert.ok(totalLockCredit >= 180, `expected >=180ms lock wait credit, got ${totalLockCredit}`);
});

test('frozen renderer: keepAlive/show stay bounded without fake cursor credit and act returns executed=false before expiresAt', async () => {
  const { scope } = createHarness({
    onCdp: async (method, params) => {
      const expr = String(params?.expression || '');
      if (method === 'Runtime.evaluate' && (
        expr.includes('__novaBrowser?.cursor?.keepAlive') ||
        expr.includes('__novaBrowser?.cursor?.show') ||
        expr.includes('__novaBrowser.observe(') ||
        expr.includes('__novaBrowser.resolve(')
      )) {
        // Simulate a completely hung renderer main thread.
        return new Promise(() => {});
      }
      return undefined;
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  const { tabs } = await scope.__exec('tabs', {});
  const tag = tabs[0].tag;

  // 1) wait step: keepAlive must be bounded to budget (not default 10s) and must NOT credit cursor time on timeout.
  const waitExtensions = [];
  const waitExp = Date.now() + 260;
  const waitRes = await scope.__exec(
    'act',
    { tabTag: tag, steps: [{ op: 'wait', ms: 30 }], viewOpts: { screenshot: false } },
    { expiresAt: waitExp, onExtend: (ms, reason) => waitExtensions.push({ ms, reason }) },
  );
  assert.equal(waitRes.ok, true);
  assert.equal(waitRes.completed, 1);
  assert.equal(waitRes.cursorMs, undefined, 'timed-out keepAlive must not be counted as cursor animation time');
  assert.equal(waitExtensions.filter(e => e.reason === 'cursor').length, 0, 'timed-out cursor calls must not send cursor extend');
  assert.ok(Date.now() < waitExp + 120, 'wait on frozen renderer must not stall for 10s keepAlive default timeout');

  // 2) click step with id: readOnlyTimeout must finish BEFORE expiresAt (skipping cosmetic cursor.show) and preserve executed=false.
  const clickExp = Date.now() + 300;
  const clickRes = await scope.__exec(
    'act',
    { tabTag: tag, steps: [{ op: 'click', id: 5 }], viewOpts: { screenshot: false } },
    { expiresAt: clickExp },
  );
  const finishedAt = Date.now();
  assert.equal(clickRes.ok, false);
  assert.equal(clickRes.executed, false);
  assert.match(clickRes.error, /动作尚未执行/);
  assert.ok(finishedAt <= clickExp + 40, `act must return before bridge hard timeout (overran by ${finishedAt - clickExp}ms)`);
});

test('open with newWindow=true creates dedicated sized windows so concurrent screenshots run without shotLocks contention or tab switching', async () => {
  const windowsList = [{ id: 5, state: 'normal', incognito: false, width: 1920, height: 1200 }];
  const tabsList = [
    { id: 11, windowId: 5, url: 'about:blank', title: '', active: true, status: 'complete', groupId: -1, incognito: false },
  ];
  let nextWinId = 10;
  let nextTabId = 20;
  const createdWindows = [];
  const activatedTabs = [];
  let activeShots = 0, peakShots = 0;
  let releaseBoth;
  const bothShooting = new Promise(r => { releaseBoth = r; });

  const { scope } = createHarness({
    windows: {
      get: async id => ({ ...windowsList.find(w => w.id === id) }),
      getAll: async () => windowsList.map(w => ({ ...w })),
      create: async opts => {
        createdWindows.push(opts);
        const wid = ++nextWinId;
        const tid = ++nextTabId;
        const t = { id: tid, windowId: wid, url: opts.url, title: opts.url, active: true, status: 'complete', groupId: -1, incognito: false };
        windowsList.push({ id: wid, state: 'normal', incognito: false, width: opts.width, height: opts.height });
        tabsList.push(t);
        return { id: wid, state: 'normal', incognito: false, tabs: [t] };
      },
    },
    tabs: {
      query: async () => tabsList.map(t => ({ ...t })),
      get: async id => ({ ...tabsList.find(t => t.id === id) }),
      update: async (id, props) => {
        if (props.active) activatedTabs.push(id);
        const t = tabsList.find(x => x.id === id);
        Object.assign(t, props);
        return { ...t };
      },
    },
    onCdp: async (method, _params, _chrome, target) => {
      if (method === 'Page.captureScreenshot') {
        activeShots++;
        peakShots = Math.max(peakShots, activeShots);
        if (peakShots >= 2) releaseBoth();
        await Promise.race([bothShooting, new Promise(r => setTimeout(r, 80))]);
        activeShots--;
        return { data: `shot-${target?.tabId}` };
      }
      return undefined;
    },
  });

  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);

  const openA = await scope.__exec('open', { url: 'https://a.example', newWindow: true });
  const openB = await scope.__exec('open', { url: 'https://b.example', newWindow: true });
  assert.equal(createdWindows.length, 2);
  assert.equal(createdWindows[0].width, 1920);
  assert.equal(createdWindows[0].height, 1200);
  assert.equal(createdWindows[0].focused, false);

  const [viewA, viewB] = await Promise.all([
    scope.__exec('view', { tabTag: openA.tabTag, viewOpts: { screenshot: true } }),
    scope.__exec('view', { tabTag: openB.tabTag, viewOpts: { screenshot: true } }),
  ]);
  assert.equal(peakShots, 2, 'tabs in distinct headless windows must capture screenshots concurrently without shotLocks serialization');
  assert.equal(activatedTabs.length, 0, 'tabs already active in their own windows must never trigger tabs.update(active=true)');
  assert.equal(viewA.screenshotB64, 'shot-21');
  assert.equal(viewB.screenshotB64, 'shot-22');
});

test('read-only observe and resolveElement forward native CDP timeout and treat Execution was terminated as retryable timeout', async () => {
  const timeoutsSeen = [];
  let resolveCalls = 0;
  const { scope } = createHarness({
    onCdp: async (method, params) => {
      const expr = String(params?.expression || '');
      if (method === 'Runtime.evaluate' && expr.includes('__novaBrowser.resolve(5,"click")')) {
        resolveCalls++;
        timeoutsSeen.push({ op: 'resolve', timeout: params.timeout });
        if (resolveCalls === 1) {
          return { exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: Execution was terminated' } } };
        }
        return { result: { value: { x: 100, y: 80, rect: [80, 60, 40, 40], name: 'Btn', editable: false } } };
      }
      if (method === 'Runtime.evaluate' && expr.includes('__novaBrowser.observe(')) {
        timeoutsSeen.push({ op: 'observe', timeout: params.timeout });
      }
      return undefined;
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  const { tabs } = await scope.__exec('tabs', {});

  const res = await scope.__exec(
    'act',
    { tabTag: tabs[0].tag, steps: [{ op: 'click', id: 5 }], viewOpts: { screenshot: false } },
    { expiresAt: Date.now() + 5000 },
  );
  assert.equal(res.ok, true);
  assert.equal(resolveCalls, 2, 'V8 Execution was terminated on read-only resolve must be retried by runReadOnlyWithGrace');
  assert.ok(timeoutsSeen.some(x => x.op === 'resolve' && Number.isFinite(x.timeout) && x.timeout > 0), 'resolve must pass native CDP timeout');
  assert.ok(timeoutsSeen.some(x => x.op === 'observe' && Number.isFinite(x.timeout) && x.timeout > 0), 'observe must pass native CDP timeout');
});

test('open surfaces viewError with contention hint when Page.createIsolatedWorld times out', async () => {
  const tabsList = [
    { id: 1, windowId: 1, url: 'about:blank', title: '', active: true, status: 'complete', groupId: -1, incognito: false },
  ];
  const { scope } = createHarness({
    tabs: {
      query: async () => tabsList.map(t => ({ ...t })),
      get: async id => ({ ...tabsList.find(t => t.id === id) }),
      create: async opts => {
        const t = { id: 2, windowId: opts.windowId || 1, url: opts.url, title: opts.url, active: true, status: 'complete', groupId: -1, incognito: false };
        tabsList.push(t);
        return { ...t };
      },
    },
    onCdp: async (method) => {
      if (method === 'Page.createIsolatedWorld') {
        throw Error('Chrome 调试命令响应超时；结果可能已执行，请先观察，不要重放动作 (Page.createIsolatedWorld)');
      }
      return undefined;
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  const res = await scope.__exec(
    'open',
    { url: 'https://heavy.example/charts', viewOpts: { screenshot: false } },
    { expiresAt: Date.now() + 5000 },
  );
  assert.ok(res.tabTag, 'open still returns created tabTag');
  assert.equal(res.view, undefined);
  assert.match(res.viewError || '', /Page\.createIsolatedWorld/);
  assert.match(res.viewError || '', /单标签串行/);
});

test('decorative cursor skips ensureWorld on uninitialized worlds and skips completely in headless mode', async () => {
  let createWorldCalls = 0;
  const evalExprs = [];
  const { scope } = createHarness({
    onCdp: async (method, params) => {
      if (method === 'Page.createIsolatedWorld') {
        createWorldCalls++;
        return { executionContextId: 10 + createWorldCalls };
      }
      if (method === 'Runtime.evaluate') {
        evalExprs.push(String(params?.expression || ''));
      }
      return undefined;
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand; globalThis.__setHeadless = v => { headlessMode = v; };', scope);
  const { tabs } = await scope.__exec('tabs', {});
  const tag = tabs[0].tag;

  // 1) Non-headless, uninitialized world: coordinate click & wait with skipView must NEVER call Page.createIsolatedWorld just for cursor!
  const coordClick = await scope.__exec('act', {
    tabTag: tag,
    steps: [{ op: 'click', x: 100, y: 120 }, { op: 'wait', ms: 10 }],
    view: false,
    skipView: true,
  });
  assert.equal(coordClick.ok, true);
  assert.equal(createWorldCalls, 0, 'coordinate click/wait must not trigger ensureWorld solely for decorative cursor');
  assert.ok(!evalExprs.some(e => e.includes('cursor.moveTo') || e.includes('cursor.click') || e.includes('cursor?.keepAlive')), 'uninitialized world skips cursor evals');

  // 2) First doView calls Page.createIsolatedWorld ONCE (for observe), never twice (cursor.show before observe skipped).
  await scope.__exec('view', { tabTag: tag, viewOpts: { screenshot: false } });
  assert.equal(createWorldCalls, 1, 'first view must create isolated world exactly once');

  // 3) Headless mode skips infobar resize settle and all decorative virtual cursor calls even when world exists.
  evalExprs.length = 0;
  scope.__setHeadless(true);
  await scope.__exec('stop', { tabTag: tag });
  await scope.__exec('view', { tabTag: tag, viewOpts: { screenshot: false } });
  await scope.__exec('act', { tabTag: tag, steps: [{ op: 'click', x: 50, y: 60 }, { op: 'press', key: 'Enter' }, { op: 'wait', ms: 5 }], viewOpts: { screenshot: false } });
  assert.ok(!evalExprs.some(e => e.includes("addEventListener('resize'")), 'headless attach must skip infobar resize settle wait');
  assert.ok(!evalExprs.some(e => e.includes('cursor.') || e.includes('cursor?.')), 'headless mode must skip all decorative cursor animations');
});

test('ensureWorld deduplicates concurrent calls per frame and probes __novaBrowser.v before re-evaluating 74KB runtime', async () => {
  let createCalls = 0;
  let fullRuntimeEvals = 0;
  let probeEvals = 0;
  let alreadyInjected = true;
  let releaseCreate;
  const createGate = new Promise(r => { releaseCreate = r; });
  const fakeRuntime = '(() => { if (globalThis.__novaBrowser?.v === 8) return; /* ' + 'x'.repeat(2000) + ' */ })();';

  const { scope } = createHarness({
    onCdp: async (method, params) => {
      if (method === 'Page.createIsolatedWorld') {
        createCalls++;
        await createGate;
        return { executionContextId: 77 };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression || '');
        if (expr === 'globalThis.__novaBrowser?.v === 8') {
          probeEvals++;
          return { result: { value: alreadyInjected } };
        }
        if (expr === fakeRuntime) {
          fullRuntimeEvals++;
          return { result: { value: undefined } };
        }
      }
      return undefined;
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__ensureWorld = ensureWorld; globalThis.__setRuntime = r => { pageRuntime = r; }; globalThis.__clearTab = id => clearContexts(getState(id));', scope);
  scope.__setRuntime(fakeRuntime);

  // Concurrent ensureWorld calls on the same frame must share one in-flight Page.createIsolatedWorld promise.
  const p1 = scope.__ensureWorld(11, null, 'main-frame', { timeoutMs: 3000 });
  const p2 = scope.__ensureWorld(11, null, 'main-frame', { timeoutMs: 3000 });
  const p3 = scope.__ensureWorld(11, null, 'main-frame', { timeoutMs: 3000 });
  await new Promise(r => setTimeout(r, 15));
  releaseCreate();
  const [c1, c2, c3] = await Promise.all([p1, p2, p3]);
  assert.deepEqual([c1, c2, c3], [77, 77, 77]);
  assert.equal(createCalls, 1, 'in-flight ensureWorld must deduplicate Page.createIsolatedWorld');
  assert.equal(probeEvals, 1, 'must probe globalThis.__novaBrowser?.v === 8 once');
  assert.equal(fullRuntimeEvals, 0, 'must skip re-evaluating full pageRuntime when addScriptToEvaluateOnNewDocument already injected it');

  // When probe returns false (pre-existing tab before attach), full pageRuntime is evaluated once.
  alreadyInjected = false;
  scope.__clearTab(11);
  const c4 = await scope.__ensureWorld(11, null, 'main-frame', { timeoutMs: 3000 });
  assert.equal(c4, 77);
  assert.equal(probeEvals, 2);
  assert.equal(fullRuntimeEvals, 1, 'must evaluate full pageRuntime when probe reports runtime absent');
});

test('doAct skips doView on wait-only view:false and surfaces viewError in doAct and eval', async () => {
  let observeAttempts = 0;
  let failObserve = true;
  const { scope } = createHarness({
    onCdp: async (method, params) => {
      const expr = String(params?.expression || '');
      if (method === 'Runtime.evaluate' && expr.includes('__novaBrowser.observe(')) {
        observeAttempts++;
        if (failObserve) throw Error('Chrome 调试命令响应超时 (Page.createIsolatedWorld)');
      }
      if (method === 'Runtime.evaluate' && expr.includes('__novaBrowser.evalCode(')) {
        return { result: { value: { ok: true, value: 42 } } };
      }
      return undefined;
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  const { tabs } = await scope.__exec('tabs', {});
  const tag = tabs[0].tag;

  // 1) Wait-only with view:false / skipView:true skips doView completely.
  const waited = await scope.__exec('act', { tabTag: tag, steps: [{ op: 'wait', ms: 15 }], view: false, skipView: true });
  assert.equal(waited.ok, true);
  assert.equal(waited.completed, 1);
  assert.equal(waited.view, null);
  assert.equal(waited.viewError, undefined);
  assert.equal(observeAttempts, 0, 'wait-only skipView must not invoke doView/observe');

  // 2) doAct with viewOpts surfaces viewError instead of silently swallowing doView timeout.
  const actWithFailView = await scope.__exec('act', { tabTag: tag, steps: [{ op: 'wait', ms: 5 }], viewOpts: { screenshot: false } });
  assert.equal(actWithFailView.ok, true);
  assert.equal(actWithFailView.view, null);
  assert.match(actWithFailView.viewError || '', /Page\.createIsolatedWorld/);

  // 3) eval with withView=true surfaces viewError instead of silently swallowing doView timeout.
  const evalWithFailView = await scope.__exec('eval', { tabTag: tag, code: '42', withView: true, viewOpts: { screenshot: false } });
  assert.equal(evalWithFailView.ok, true);
  assert.equal(evalWithFailView.value, 42);
  assert.equal(evalWithFailView.view, null);
  assert.match(evalWithFailView.viewError || '', /Page\.createIsolatedWorld/);
});

test('op=cdp and debuggerCall honor caller-specified timeoutMs clamped to [1000, 25000]', async () => {
  const { scope } = createHarness({
    onCdp: async (method) => {
      if (method === 'DOMSnapshot.captureSnapshot') return { documents: [] };
      return undefined;
    },
  });
  const delays = [];
  const origSetTimeout = scope.setTimeout;
  scope.setTimeout = (fn, ms, ...rest) => {
    delays.push(ms);
    return origSetTimeout(fn, ms, ...rest);
  };
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand; globalThis.__debuggerCall = debuggerCall;', scope);
  const { tabs } = await scope.__exec('tabs', {});
  const tag = tabs[0].tag;

  // Caller requests 18000ms with matching expiresAt -> timer uses ~18000ms (not hard-capped at 10000ms).
  delays.length = 0;
  await scope.__exec('cdp', { tabTag: tag, method: 'DOMSnapshot.captureSnapshot', timeoutMs: 18000 }, { expiresAt: Date.now() + 20000 });
  assert.ok(delays.some(d => d >= 17500 && d <= 18000), `expected ~18000ms CDP timeout, saw ${JSON.stringify(delays)}`);

  // Caller requests 90000ms -> clamped to 25000ms.
  delays.length = 0;
  await scope.__exec('cdp', { tabTag: tag, method: 'DOMSnapshot.captureSnapshot', timeoutMs: 90000 }, { expiresAt: Date.now() + 90000 });
  assert.ok(delays.some(d => d >= 24500 && d <= 25000), `expected clamped 25000ms CDP timeout, saw ${JSON.stringify(delays)}`);

  // Caller requests 100ms -> clamped up to 1000ms.
  delays.length = 0;
  await scope.__debuggerCall({ expiresAt: Date.now() + 5000, timeoutMs: 100 }, async () => 'ok');
  assert.ok(delays.some(d => d === 1000), `expected lower-clamped 1000ms timeout, saw ${JSON.stringify(delays)}`);
});

test('op=eval supports guarded world="main" omitting contextId while keeping isolated default', async () => {
  const evalCalls = [];
  let createWorldCalls = 0;
  const { scope } = createHarness({
    onCdp: async (method, params) => {
      if (method === 'Page.createIsolatedWorld') {
        createWorldCalls++;
        return { executionContextId: 44 };
      }
      if (method === 'Runtime.evaluate') {
        evalCalls.push(params);
        if (String(params?.expression || '').includes('__novaBrowser.evalCode(')) {
          return { result: { value: { ok: true, value: 'from-isolated' } } };
        }
        if (params?.contextId === undefined && String(params?.expression || '').includes('window.echarts')) {
          return { result: { value: { ok: true, value: { hasEcharts: true } } } };
        }
      }
      return undefined;
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__exec = executeCommand;', scope);
  const { tabs } = await scope.__exec('tabs', {});
  const tag = tabs[0].tag;

  // 1) world="main" executes via Runtime.evaluate omitting contextId and without Page.createIsolatedWorld.
  const mainRes = await scope.__exec('eval', { tabTag: tag, code: '({ hasEcharts: !!window.echarts })', world: 'main' });
  assert.equal(mainRes.ok, true);
  assert.deepEqual(mainRes.value, { hasEcharts: true });
  assert.equal(createWorldCalls, 0, 'world="main" must not create an isolated world');
  const mainCall = evalCalls.find(p => String(p?.expression || '').includes('window.echarts'));
  assert.ok(mainCall, 'expected MAIN-world Runtime.evaluate call');
  assert.equal(mainCall.contextId, undefined, 'MAIN-world eval must omit contextId');
  assert.equal(mainCall.returnByValue, true);
  assert.ok(mainCall.timeout > 0 && mainCall.timeout <= 6000, 'MAIN-world eval must be timeout-bounded');

  // 2) Default (omitted world) still uses isolated world + __novaBrowser.evalCode.
  const isoRes = await scope.__exec('eval', { tabTag: tag, code: '"from-isolated"' });
  assert.equal(isoRes.ok, true);
  assert.equal(isoRes.value, 'from-isolated');
  assert.equal(createWorldCalls, 1, 'default isolated eval creates isolated world');

  // 3) Invalid world throws explicitly.
  await assert.rejects(scope.__exec('eval', { tabTag: tag, code: '1', world: 'unsafe' }), /world/);
});

test('waitForLoad bounds readyState probe and waitContent with the command budget instead of defaulting to 10s', async () => {
  const evalParams = [];
  const { scope } = createHarness({
    onCdp: async (method, params) => {
      if (method === 'Runtime.evaluate') evalParams.push(params);
      return undefined;
    },
  });
  const delays = [];
  const origSetTimeout = scope.setTimeout;
  scope.setTimeout = (fn, ms, ...rest) => {
    delays.push(ms);
    return origSetTimeout(fn, ms, ...rest);
  };
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__attach = attach; globalThis.__waitForLoad = waitForLoad; globalThis.__budget = createCommandBudget;', scope);
  const tab = { id: 11, windowId: 5, url: 'https://example.com', title: 'Example', active: true, status: 'complete', groupId: -1, incognito: false };
  const budget = scope.__budget(Date.now() + 6000);
  await scope.__attach(tab, budget);

  evalParams.length = 0;
  delays.length = 0;
  await scope.__waitForLoad(11, 7000, budget);

  const probe = evalParams.find(p => String(p?.expression || '') === 'document.readyState');
  assert.ok(probe, 'readyState probe must run before the settle eval');
  assert.equal(probe.timeout, 1500, 'readyState probe must carry its own native CDP timeout');

  const settle = evalParams.find(p => String(p?.expression || '').includes('__novaBrowser.waitContent('));
  assert.ok(settle, 'attached tab must run the settle eval');
  assert.ok(Number.isFinite(settle.timeout) && settle.timeout > 0, 'settle eval must carry a native CDP timeout');
  assert.ok(!delays.some(d => d >= 9000), `settle eval must not fall back to the 10s default timer, saw ${JSON.stringify(delays)}`);
  // A tight expiry must shrink the settle eval instead of letting it run for the full default.
  const tight = scope.__budget(Date.now() + 1600);
  evalParams.length = 0;
  await scope.__waitForLoad(11, 7000, tight);
  const bounded = evalParams.find(p => String(p?.expression || '').includes('__novaBrowser.waitContent('));
  assert.ok(bounded && bounded.timeout < settle.timeout, `tight budget must shrink the settle timeout (${bounded?.timeout} vs ${settle.timeout})`);
});

test('doView read-only timeouts describe the real browser context instead of a replay warning', async () => {
  const tab = { id: 11, windowId: 5, url: 'https://heavy.example/charts', title: 'Heavy', active: true, groupId: -1, incognito: false };
  const run = async (tabsList, status) => {
    const { scope } = createHarness({
      tabs: {
        query: async () => tabsList.map(t => ({ ...t })),
        get: async id => ({ ...tabsList.find(t => t.id === id), status }),
      },
      onCdp: async (method) => {
        if (method === 'Runtime.evaluate') throw Error('Chrome 调试命令响应超时；结果可能已执行，请先观察，不要重放动作 (Runtime.evaluate)');
        return undefined;
      },
    });
    const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
    runInNewContext(src + '\nglobalThis.__doView = doView;', scope);
    try {
      await scope.__doView({ ...tab, status }, { screenshot: false }, { expiresAt: Date.now() + 5000 });
      assert.fail('doView must reject on observe timeout');
    } catch (err) {
      return String(err?.message || err);
    }
  };

  // 1) Single content tab, fully loaded: names the page itself as the likely blocker.
  const single = await run([tab], 'complete');
  assert.match(single, /当前仅此 1 个内容标签/);
  assert.match(single, /非多标签并发争抢/);
  assert.match(single, /只读观察未修改页面/);
  assert.match(single, /单标签串行/);
  assert.match(single, /\(Runtime\.evaluate\)/);
  assert.ok(!single.includes('不要重放动作'), 'read-only timeout must not warn about replaying actions');

  // 2) Single content tab still loading: says so instead of blaming the page scripts.
  const loading = await run([tab], 'loading');
  assert.match(loading, /当前仅此 1 个内容标签且仍处于加载中/);
  assert.match(loading, /非多标签并发争抢/);
  assert.match(loading, /\(Runtime\.evaluate\)/);

  // 3) Multiple content tabs: reports the real count and suggests closing the unrelated ones.
  const many = await run([
    tab,
    { ...tab, id: 12, url: 'https://a.example/one', title: 'A' },
    { ...tab, id: 13, url: 'https://b.example/two', title: 'B' },
    { ...tab, id: 14, url: 'about:blank', title: '' },
  ], 'complete');
  assert.match(many, /当前共有 3 个内容标签/);
  assert.match(many, /关闭无关标签/);
  assert.match(many, /单标签串行复测/);
  assert.match(many, /\(Runtime\.evaluate\)/);
});

test('doAct aborts an active wait step immediately when cancelled for human takeover and skips remaining steps', async () => {
  const tab = { id: 11, windowId: 5, url: 'https://example.test/', title: 'Test', active: true, status: 'complete', groupId: -1, incognito: false };
  const clicks = [];
  const { scope } = createHarness({
    tabs: {
      query: async () => [{ ...tab }],
      get: async () => ({ ...tab }),
    },
    onCdp: async (method, params) => {
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') clicks.push(params);
      if (method === 'Runtime.evaluate') return { result: { value: true } };
      return {};
    },
  });
  const src = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  runInNewContext(src + '\nglobalThis.__doAct = doAct;', scope);
  const ctrl = new AbortController();
  const startedAt = Date.now();
  const promise = scope.__doAct(
    tab,
    {
      tabTag: 'tab-1',
      steps: [
        { op: 'wait', ms: 5000 },
        { op: 'click', x: 50, y: 50 },
      ],
      view: false,
      skipView: true,
      skipCursor: true,
    },
    { expiresAt: Date.now() + 10000 },
    ctrl.signal,
  );
  setTimeout(() => ctrl.abort(Error('用户已接管浏览器，AI 操作已暂停')), 30);
  const res = JSON.parse(JSON.stringify(await promise));
  const elapsed = Date.now() - startedAt;
  assert.equal(res.ok, false);
  assert.equal(res.completed, 0);
  assert.equal(clicks.length, 0, 'subsequent click step must not run after abort');
  assert.ok(elapsed < 1500, `wait step should abort promptly instead of sleeping 5s (elapsed=${elapsed}ms)`);
});

test('Chrome fixture startup waits for a page after endpoint discovery', async t => {
  const { startWorkerFixturePage } = await import('../../../tests/worker-browser-startup.mjs');
  // Fake only the startup handshake; the adjacent real-browser regression uses
  // the actual Chrome executable and still exercises every worker/host check.
  for (const source of ['file', 'stderr']) await t.test(source, async t => {
    const program = `
      const http = require('node:http'), fs = require('node:fs');
      let requests = 0;
      const server = http.createServer((req, res) => {
        const address = '127.0.0.1:' + server.address().port;
        if (++requests === 1) { res.writeHead(503); return res.end(); }
        res.end(JSON.stringify(requests === 2 ? [] : [{ type: 'page', url: 'about:blank',
          webSocketDebuggerUrl: 'ws://' + address + '/devtools/page/fixture' }]));
      }).listen(0, '127.0.0.1', () => {
        const port = server.address().port;
        if (process.argv[1] === 'file') {
          const dir = process.argv.find(x => x.startsWith('--user-data-dir=')).split('=')[1];
          fs.writeFileSync(dir + '/DevToolsActivePort', port + '\\n/devtools/browser/fixture');
        } else process.stderr.write('DevTools listening on ws://127.0.0.1:' + port + '/devtools/browser/fixture');
      });
    `;
    assert.match(await startWorkerFixturePage(t, process.execPath, ['-e', program, '--', source]),
      /^ws:\/\/127\.0\.0\.1:\d+\/devtools\/page\/fixture$/);
  });
});

test('Chrome fixture startup fails on process exit and on a missing endpoint', async t => {
  const { startWorkerFixturePage } = await import('../../../tests/worker-browser-startup.mjs');
  await assert.rejects(startWorkerFixturePage(t, process.execPath,
    ['-e', 'console.error("fixture boot failed"); process.exitCode = 23', '--']), /exit 23[\s\S]*fixture boot failed/);
  await assert.rejects(startWorkerFixturePage(t, process.execPath,
    ['-e', 'setInterval(() => {}, 10000)', '--'], 300), /timed out after 300ms.*no DevTools endpoint/);
});

// The browser is real Chromium (CDP); only the extension service-worker host
// APIs are supplied by the existing harness.  The production worker and the
// server browser_view entry point both execute unchanged.
test('real browser_view keyword query searches rendered sources through native worker and host', {
  timeout: 90000, skip: process.env.VEGA_TEST_CHROME !== '1',
}, async t => {
  const { startWorkerFixturePage } = await import('../../../tests/worker-browser-startup.mjs');
  const { existsSync } = await import('node:fs');
  const { createServer } = await import('node:http');
  const { createHash } = await import('node:crypto');
  const { default: WS } = await import('ws');
  const { Chrome } = await import('../../../server/core/chrome.ts');
  const { Store } = await import('../../../server/core/store.ts');
  const { requirementExcerptSource, exactRequirementExcerpt } = await import('../../../server/core/task-requirements.ts');

  const runtime = await readFile(new URL('../../page_runtime.js', import.meta.url), 'utf8');
  assert.equal(runtime, await readFile(new URL('../../../server/assets/browser/page_runtime.js', import.meta.url), 'utf8'));
  const worker = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const binary = process.env.VEGA_CHROME_PATH || ['/usr/bin/google-chrome','/usr/bin/chromium'].find(existsSync);
  assert(binary, 'Set VEGA_CHROME_PATH');
  const server = createServer((req,res) => {
    res.setHeader('Content-Type','text/html;charset=utf-8');
    if(req.url==='/frame'){res.end('<p>Frame keyword [Δ价格] annual plan.</p>');return;}
    if(req.url==='/hidden'){res.end('<p>FRAME_PRIVATE_XYZ</p>');return;}
    if(req.url==='/partial'){res.end('<div style="height:90px">Exposed top</div><p>PARTIAL_FRAME_PRIVATE_XYZ</p>');return;}
    if(req.url==='/scroll'){res.end('<div style="height:90px">Scroll top</div><p>SCROLL_FRAME_OK</p>');return;}
    if(req.url==='/boundary'){
      res.end('<!DOCTYPE html><title>Frame clipping fixture</title>'+
        '<div style="width:480px;height:40px;overflow:hidden"><iframe src="/partial" width="460" height="200"></iframe></div>'+
        '<div style="width:480px;height:40px;overflow:auto"><iframe src="/scroll" width="460" height="200"></iframe></div>');
      return;
    }
    if(req.url==='/empty-nodes'){
      res.end('<div hidden>'+'<br><input>'.repeat(8050)+'</div><p>PAST_ELEMENT_CAP</p>');
      return;
    }
    if(req.url==='/many'){res.end('<div>'+Array.from({length:8100},(_,i)=>'<span>ordinary '+i+'</span>').join('')+'</div><p>PAST_SCAN_CAP</p>'); return;}
    res.end('<!DOCTYPE html><meta charset=utf-8><title>Keyword fixture</title><p>First rendered heading</p>'+
      '<iframe src="/frame" width="480" height="85"></iframe><iframe style="display:none" src="/hidden"></iframe>'+
      '<div style="width:200px"><input style="width:120px" type=password value="PASSWORD_PRIVATE_XYZ"><button style="width:30px" aria-label="clear">x</button></div><textarea hidden>TEXTAREA_PRIVATE_XYZ</textarea>'+
      '<div style="display:none"><p>HIDDEN_PRIVATE_XYZ</p></div><div style="opacity:0">OPACITY_PRIVATE_XYZ</div>'+
      '<div data-nova-ignore><p>IGNORED_PRIVATE_XYZ</p></div><div aria-hidden="true">ARIA_PRIVATE_XYZ</div>'+
      '<div style="height:1px; overflow:hidden"><p>CLIPPED_PRIVATE_XYZ</p></div>'+
      '<p style="pointer-events:none">Visible pointer-free keyword.</p><p><span>Split</span><span>Word</span> marker.</p>'+
      '<p><span>New</span> <span>York</span></p><p>Price:<span>12</span> <span>34</span> USD</p>'+
      '<p>Net<br>income</p><p>Left<span hidden>private</span>Right</p>'+
      '<span>Direct</span> <b>inline</b><i>Text</i><br>'+
      Array.from({length:60},(_,i)=>'<p>'+('Unrelated content '+i+' ').repeat(12)+'</p>').join('')+
      '<table><tr><td><span>[Δ价格] Basic</span></td><td>$8/month.</td></tr>'+
      '<tr><td>[Δ价格] Pro</td><td>$18/month.</td></tr></table><p>Literal a[b] tag.</p>'+
      '<div id="shadow"></div><script>document.querySelector("#shadow").attachShadow({mode:"open"}).innerHTML="<p>Shadow keyword [Δ价格].</p>";</script>');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const url='http://127.0.0.1:'+server.address().port+'/';
  const pause=ms=>new Promise(resolve=>globalThis.setTimeout(resolve,ms));
  const pageWs = await startWorkerFixturePage(t, binary, ['--headless=new','--no-first-run','--no-default-browser-check',
    '--no-sandbox','--disable-dev-shm-usage','--window-size=1000,700']);
  const ws=new WS(pageWs, { handshakeTimeout: 5000 });
  await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
  t.after(()=>ws.close());
  let seq=0, harness;
  const pending=new Map();
  ws.on('message',raw=>{
    const msg=JSON.parse(raw.toString());
    if(msg.id){
      const p=pending.get(msg.id);if(!p)return;
      pending.delete(msg.id);clearTimeout(p.timer);
      msg.error?p.reject(Error(msg.error.message)):p.resolve(msg.result);
    }else if(msg.method&&harness){
      harness.chrome.debugger.onEvent.emit({tabId:11,...(msg.sessionId?{sessionId:msg.sessionId}:{})},msg.method,msg.params);
    }
  });
  const send=(method,params={},target={})=>new Promise((resolve,reject)=>{
    const id=++seq,timer=setTimeout(()=>{pending.delete(id);reject(Error('CDP timeout '+method));},10000);
    pending.set(id,{resolve,reject,timer});
    ws.send(JSON.stringify({id,method,params,...(target.sessionId?{sessionId:target.sessionId}:{})}));
  });
  await send('Page.enable');
  await send('Runtime.enable');
  const navigate=async href=>{
    await send('Page.navigate',{url:href});
    for(let i=0;i<100;i++){
      const r=await send('Runtime.evaluate',{expression:'[location.href,document.readyState]',returnByValue:true});
      if(r.result?.value?.[0]===href&&r.result.value[1]==='complete')return;
      await pause(30);
    }
    assert.fail('Fixture navigation not complete');
  };
  await navigate(url);
  harness=createHarness({onCdp:(method,params,_chrome,target)=>send(method,params,target)});
  harness.setTab({url,title:'Keyword fixture'});
  // CDP drives the actual page; this harness does not install a content script.
  // Chrome's message API returns a rejected Promise when there is no receiver.
  // The production onUpdated handler deliberately tolerates that failure.
  const miniappMessages=[];
  harness.chrome.tabs.sendMessage=async(id,message)=>{
    miniappMessages.push({id,message:structuredClone(message)});
    throw Error('Could not establish connection. Receiving end does not exist.');
  };
  // The service-worker Chrome tabs API shim forwards the navigate operation
  // to the actual local browser, rather than preloading the target ourselves.
  const ordinaryUpdate=harness.chrome.tabs.update;
  harness.chrome.tabs.update=async(id,props)=>{
    if(props.url){
      harness.setTab({status:'loading'});
      await navigate(props.url);
      harness.setTab({url:props.url,status:'complete'});
      harness.chrome.tabs.onUpdated.emit(id,{status:'complete',url:props.url},await harness.chrome.tabs.get(id));
    }
    return ordinaryUpdate(id,props);
  };
  harness.scope.__runtimeFixture=runtime;
  runInNewContext(worker+'\npageRuntime=__runtimeFixture;headlessMode=true;globalThis.__exec=executeCommand;', harness.scope);
  const tab=(await harness.scope.__exec('tabs',{})).tabs[0].tag;
  const store=await Store.open(':memory:');
  t.after(()=>store.close());
  const root=await store.newSession({ownerId:'alice',employeeId:'default',taskId:'query-fixture',asyncCoordinator:true,scene:'lightweight',model:'p/m'});
  const bridgeCalls=[];
  const bridge={request:(op,args)=>{bridgeCalls.push({op,args:structuredClone(args)});return harness.scope.__exec(op,args);},hideCursor(){},close(){}};
  const host=new Chrome(store,bridge,'');
  // Real exclusive expert claim; a second owner must be rejected before CDP.
  await host.claimTab(root.id,tab,true);
  const view=(query,opts={})=>host.execute(root.id,'.',{operation:'browser_view',tab,screenshot:false,...(query===undefined?{}:{query}),...opts});
  const old=await view(undefined,{scope:'all',maxTextChars:140});
  assert.equal(old.queryText,undefined);
  assert(old.text.length>=140); // legacy adds child-frame excerpts after the main prefix
  assert.match(old.text,/^First rendered heading/);
  // Whitespace-only queries are not a new mode.
  const blank=await view('   ',{scope:'all',maxTextChars:140});
  assert.equal(blank.text,old.text);assert.equal(blank.queryText,undefined);
  // Updated runtime paired with an old worker keeps the legacy prefix; the
  // server must not mistake missing feature metadata for a definitive search.
  const ft=await send('Page.getFrameTree');
  const world=await send('Page.createIsolatedWorld',{frameId:ft.frameTree.frame.id,worldName:'vega'});
  const legacy=(await send('Runtime.evaluate',{contextId:world.executionContextId,expression:'__novaBrowser.observe({scope:"all",query:"[δ价格]",maxTextChars:140})',returnByValue:true})).result.value;
  assert.equal(legacy.queryText,undefined);assert(!legacy.text.includes('Basic'));
  const legacyHost=new Chrome(store,{request:async()=>legacy,hideCursor(){},close(){}},'');
  const legacyView=await legacyHost.execute(root.id,'.',{operation:'browser_view',tab,query:'[δ价格]',scope:'all',screenshot:false});
  assert.equal(legacyView.queryText.unsupported,true);assert.equal(legacyView.queryText.scanLimited,true);
  const filtered=await view('[δ价格]',{scope:'all',maxTextChars:3000});
  assert(filtered.snapshotId&&filtered.tab===tab&&filtered.url===url);
  assert.equal(filtered.queryText.matchedBlocks,4);
  assert.equal(filtered.queryText.returnedBlocks,4);
  assert.equal(filtered.queryText.outputLimited,false);
  assert.match(filtered.text,/\[Δ价格\] Basic \$8\/month\./);
  assert.match(filtered.text,/\[Δ价格\] Pro \$18\/month\./);
  assert.match(filtered.text,/Shadow keyword \[Δ价格\]/);
  assert.match(filtered.text,/Frame keyword \[Δ价格\] annual plan/);
  assert(!filtered.text.includes('Unrelated content'));
  // Exact persisted native source remains a real citation, not a generated
  // summary or a synthetic semantic pass.
  await store.append(root.id,{role:'assistant',calls:[{id:'native-query',name:'browser_view',arguments:{tab,query:'[δ价格]',scope:'all'}}]});
  const row=await store.append(root.id,{role:'tool',name:'browser_view',callId:'native-query',text:JSON.stringify(filtered)});
  const source=requirementExcerptSource(row,'page');
  const quote='[Δ价格] Basic $8/month.';
  assert.equal(exactRequirementExcerpt(source,{start:source.indexOf(quote),chars:quote.length,digest:createHash('sha256').update(JSON.stringify(quote)).digest('hex')}),quote);

  // Controlled actual navigation→native-view A/B. Browser context, observer,
  // URL, query and output budget are identical. Only the model-visible
  // operation count changes; wall-clock timing is deliberately not asserted.
  const hooks={inventory:true,exclusive:true,browserExpert:true,used:async()=>{},opened:async()=>{}};
  const goto=(query)=>host.execute(root.id,'.',{operation:'browser_tabs',action:'goto',tab,url,...(query?{query}:{})},undefined,[],hooks);
  bridgeCalls.length=0;
  const plainNavigation=await goto();
  assert(!plainNavigation.text.includes('Basic'));
  const baseline=await view('[δ价格]',{scope:'all'});
  assert.deepEqual(bridgeCalls.map(x=>x.op),['goto','view']);
  bridgeCalls.length=0;
  const navQuery=await goto('[δ价格]');
  assert.deepEqual(bridgeCalls.map(x=>x.op),['goto']);
  assert.equal(navQuery.text,baseline.text);
  assert.deepEqual(navQuery.queryText,baseline.queryText);
  assert.notEqual(navQuery.snapshotId,baseline.snapshotId);
  assert.equal(navQuery.url,url);assert.equal(navQuery.tab,tab);
  await store.append(root.id,{role:'assistant',calls:[{id:'native-nav-query',name:'browser_tabs',arguments:{action:'goto',tab,url,query:'[δ价格]'}}]});
  const navRow=await store.append(root.id,{role:'tool',name:'browser_tabs',callId:'native-nav-query',text:JSON.stringify(navQuery)});
  const navSource=requirementExcerptSource(navRow,'page');
  assert.equal(exactRequirementExcerpt(navSource,{start:navSource.indexOf(quote),chars:quote.length,digest:createHash('sha256').update(JSON.stringify(quote)).digest('hex')}),quote);
  const different=await goto('a[b]');
  assert.notEqual(different.snapshotId,navQuery.snapshotId);
  assert.equal(different.text,'Literal a[b] tag.');
  assert.equal(different.queryText.matchedBlocks,1);
  assert.deepEqual(miniappMessages,Array.from({length:3},()=>({id:11,message:{type:'miniapp-refresh'}})));
  const viewport=await view('[δ价格]',{scope:'viewport'});
  assert.match(viewport.text,/Frame keyword/);
  assert(!viewport.text.includes('Basic'));
  const literal=await view('a[b]',{scope:'all'});
  assert.equal(literal.text,'Literal a[b] tag.');
  assert.equal((await view('splitword',{scope:'all'})).text,'SplitWord marker.');
  assert.equal((await view('new york',{scope:'all'})).text,'New York');
  assert.equal((await view('12 34',{scope:'all'})).text,'Price:12 34 USD');
  assert.equal((await view('income',{scope:'all'})).text,'income');
  assert.equal((await view('direct inlinetext',{scope:'all'})).text,'Direct inlineText');
  for (const joined of ['NewYork','1234','Netincome','Net income','LeftRight','Left Right']) {
    assert.equal((await view(joined,{scope:'all'})).queryText.matchedBlocks,0,joined);
  }
  const pointer=await view('pointer-free',{scope:'all'});
  assert.equal(pointer.text,'Visible pointer-free keyword.');
  const missing=await view('DOES_NOT_EXIST_IN_FIXTURE',{scope:'all'});
  assert.equal(missing.text,'');assert.equal(missing.queryText.matchedBlocks,0);
  assert.equal(missing.queryText.outputLimited,false);assert.equal(missing.queryText.scanLimited,false);
  const limited=await view('[δ价格]',{scope:'all',maxTextChars:21});
  assert.equal(limited.queryText.matchedBlocks,4);
  assert.equal(limited.queryText.outputLimited,true);
  assert(limited.text.length<=21);assert(limited.queryText.returnedBlocks<4);
  const disabled=await view('[δ价格]',{scope:'all',maxTextChars:0});
  assert.equal(disabled.text,'');assert.equal(disabled.queryText.textDisabled,true);
  const privateText=await view('PRIVATE_XYZ',{scope:'all'});
  assert.equal(privateText.text,'');assert.equal(privateText.queryText.matchedBlocks,0);
  assert(!privateText.elements.includes('PASSWORD_PRIVATE_XYZ'));
  assert(!JSON.stringify(privateText).includes('FRAME_PRIVATE_XYZ'));
  const shot=await view('pointer-free',{scope:'all',screenshot:true,annotate:false});
  assert.equal(shot.text,pointer.text);assert(shot.images?.length===1);
  const visitor=await store.newSession({ownerId:'other',employeeId:'default',scene:'lightweight',model:'p/m'});
  await assert.rejects(host.execute(visitor.id,'.',{operation:'browser_view',tab,query:'[δ价格]',scope:'all',screenshot:false}),/另一个并行会话占用/);
  // A frame hidden by a non-scrollable parent is not equivalent to a loaded,
  // scrollable child page. Keep this separate from the complete no-match case.
  await navigate(url+'boundary');
  harness.setTab({url:url+'boundary'});
  const clippedAll=await view('PARTIAL_FRAME_PRIVATE_XYZ',{scope:'all'});
  assert.equal(clippedAll.text,'');assert.equal(clippedAll.queryText.matchedBlocks,0);
  assert(clippedAll.queryText.framesOmitted>=1);assert.equal(clippedAll.queryText.scanLimited,true);
  const clippedViewport=await view('PARTIAL_FRAME_PRIVATE_XYZ',{scope:'viewport'});
  assert.equal(clippedViewport.text,'');assert.equal(clippedViewport.queryText.matchedBlocks,0);
  const ordinaryScroll=await view('SCROLL_FRAME_OK',{scope:'all'});
  assert.equal(ordinaryScroll.text,'SCROLL_FRAME_OK');assert.equal(ordinaryScroll.queryText.matchedBlocks,1);
  // Large DOM reaches a disclosed bounded scan, never a definitive no-match.
  await navigate(url+'many');
  harness.setTab({url:url+'many'});
  const huge=await view('PAST_SCAN_CAP',{scope:'all'});
  assert.equal(huge.text,'');assert.equal(huge.queryText.scanLimited,true);
  assert.equal(huge.queryText.matchedBlocks,0);assert.equal(huge.queryText.scannedNodes,8000);
  await navigate(url+'empty-nodes');
  harness.setTab({url:url+'empty-nodes'});
  const emptyNodes = await view('PAST_ELEMENT_CAP',{scope:'all'});
  assert.equal(emptyNodes.text,'');
  assert.equal(emptyNodes.queryText.scanLimited,true);
  assert.equal(emptyNodes.queryText.scannedNodes,0);
});
