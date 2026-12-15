import { test } from "node:test";
import assert from "node:assert/strict";
import { IMAGE_RETRY_DELAYS_MS, buildRetryImageUrl, initImageRetry, isPermanentImageErrorStatus, retryableImageBase } from "../web/src/image-retry.js";

test("retryableImageBase accepts same-origin Vega image routes and rejects unsafe/non-retryable URLs", () => {
  const origin = "https://databrain-pre.intlgame.com";
  assert.equal(
    retryableImageBase("/api/files/employees/e1/t1/shot-som.jpg", origin),
    "/api/files/employees/e1/t1/shot-som.jpg",
  );
  assert.equal(
    retryableImageBase("/api/vega/files/employees/e1/t1/shot-som.jpg?_img_retry=2", origin),
    "/api/vega/files/employees/e1/t1/shot-som.jpg",
  );
  assert.equal(
    retryableImageBase("https://databrain-pre.intlgame.com/api/vega/blobs/abc123?_img_retry=1", origin),
    "https://databrain-pre.intlgame.com/api/vega/blobs/abc123",
  );
  assert.equal(
    retryableImageBase("/api/debug/files/groups/g1/attachments/att-1/image.png?_img_retry=1", origin),
    "/api/debug/files/groups/g1/attachments/att-1/image.png",
  );
  assert.equal(
    retryableImageBase("/api/vega/debug/files/employees/e1/t1/ui-cap-1.png?_img_retry=2", origin),
    "/api/vega/debug/files/employees/e1/t1/ui-cap-1.png",
  );
  assert.equal(
    retryableImageBase("/api/vega/debug/blobs/blob-123?_img_retry=1", origin),
    "/api/vega/debug/blobs/blob-123",
  );
  assert.equal(
    retryableImageBase("/api/workspace/file?path=%2Fa.png&inline=1&_img_retry=1", origin),
    "/api/workspace/file?path=%2Fa.png&inline=1",
  );
  // Reject non-image/non-same-origin/avatar URLs.
  assert.equal(retryableImageBase("data:image/png;base64,AAA", origin), "");
  assert.equal(retryableImageBase("blob:https://databrain-pre.intlgame.com/1", origin), "");
  assert.equal(retryableImageBase("https://evil.example/api/files/a.png", origin), "");
  assert.equal(retryableImageBase("/api/employees/e1/avatar/a1", origin), "");
  assert.equal(retryableImageBase("/api/users/u1/avatar/a1", origin), "");
});

test("buildRetryImageUrl preserves relative vs absolute format and updates retry query param", () => {
  const origin = "https://databrain-pre.intlgame.com";
  assert.equal(
    buildRetryImageUrl("/api/files/employees/e1/t1/shot.jpg", 1, origin),
    "/api/files/employees/e1/t1/shot.jpg?_img_retry=1",
  );
  assert.equal(
    buildRetryImageUrl("/api/workspace/file?path=a.png&inline=1", 2, origin),
    "/api/workspace/file?path=a.png&inline=1&_img_retry=2",
  );
  assert.equal(
    buildRetryImageUrl("https://databrain-pre.intlgame.com/api/vega/files/a.jpg", 3, origin),
    "https://databrain-pre.intlgame.com/api/vega/files/a.jpg?_img_retry=3",
  );
});

test("initImageRetry retries failed Vega images with backoff up to max attempts and stops on load", () => {
  const docListeners = new Map<string, Set<Function>>();
  const winListeners = new Map<string, Set<Function>>();
  const scheduled: { id: number; delay: number; fn: Function; cleared: boolean }[] = [];
  let nextId = 1;

  const doc: any = {
    addEventListener(type: string, fn: Function) {
      let set = docListeners.get(type);
      if (!set) docListeners.set(type, (set = new Set()));
      set.add(fn);
    },
  };
  const win: any = {
    location: { origin: "https://databrain-pre.intlgame.com" },
    navigator: { onLine: true },
    setTimeout(fn: Function, delay: number) {
      const entry = { id: nextId++, delay, fn, cleared: false };
      scheduled.push(entry);
      return entry.id;
    },
    clearTimeout(id: number) {
      const entry = scheduled.find((item) => item.id === id);
      if (entry) entry.cleared = true;
    },
    addEventListener(type: string, fn: Function) {
      let set = winListeners.get(type);
      if (!set) winListeners.set(type, (set = new Set()));
      set.add(fn);
    },
    removeEventListener(type: string, fn: Function) {
      winListeners.get(type)?.delete(fn);
    },
  };

  initImageRetry(doc, win);
  // Idempotent on the same document.
  initImageRetry(doc, win);
  assert.equal(docListeners.get("error")?.size, 1);

  const emitDoc = (type: string, target: any) => {
    for (const fn of docListeners.get(type) || []) fn({ target });
  };
  const makeImg = (src: string) => {
    const attrs = new Map<string, string>([["src", src]]);
    return {
      tagName: "IMG",
      isConnected: true,
      complete: false,
      naturalWidth: 0,
      hasAttribute: (k: string) => attrs.has(k),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => attrs.set(k, v),
    };
  };

  const img = makeImg("/api/vega/files/employees/e1/t1/shot-som.jpg");
  for (let i = 0; i < IMAGE_RETRY_DELAYS_MS.length; i++) {
    emitDoc("error", img);
    const task = scheduled.at(-1)!;
    assert.equal(task.delay, IMAGE_RETRY_DELAYS_MS[i]);
    task.fn();
    assert.equal(img.getAttribute("src"), `/api/vega/files/employees/e1/t1/shot-som.jpg?_img_retry=${i + 1}`);
  }
  // No further retry after exhausting IMAGE_RETRY_DELAYS_MS.
  const countBefore = scheduled.length;
  emitDoc("error", img);
  assert.equal(scheduled.length, countBefore);

  // Load event clears pending retry state, and offline waits for "online".
  const offlineImg = makeImg("/api/blobs/b1");
  win.navigator.onLine = false;
  emitDoc("error", offlineImg);
  assert.equal(winListeners.get("online")?.size, 1);
  win.navigator.onLine = true;
  for (const fn of [...(winListeners.get("online") || [])]) {
    winListeners.get("online")?.delete(fn);
    fn();
  }
  scheduled.at(-1)!.fn();
  assert.equal(offlineImg.getAttribute("src"), "/api/blobs/b1?_img_retry=1");
  emitDoc("load", offlineImg);
  // After load, a subsequent transient failure starts fresh from retry=1.
  emitDoc("error", offlineImg);
  scheduled.at(-1)!.fn();
  assert.equal(offlineImg.getAttribute("src"), "/api/blobs/b1?_img_retry=1");
});

test("isPermanentImageErrorStatus distinguishes permanent 4xx errors from transient failures", () => {
  for (const status of [400, 401, 403, 404, 410]) assert.equal(isPermanentImageErrorStatus(status), true);
  for (const status of [200, 304, 408, 429, 500, 502, 503, 504]) assert.equal(isPermanentImageErrorStatus(status), false);
});

test("initImageRetry probes off-DOM via fetch: stops on 404 without mutating img src, and only swaps src once a transient retry succeeds", async () => {
  const docListeners = new Map<string, Set<Function>>();
  const scheduled: { id: number; delay: number; fn: Function; cleared: boolean }[] = [];
  const fetched: string[] = [];
  let nextId = 1;
  let fetchHandler: (url: string) => Promise<any>;

  const doc: any = {
    addEventListener(type: string, fn: Function) {
      let set = docListeners.get(type);
      if (!set) docListeners.set(type, (set = new Set()));
      set.add(fn);
    },
  };
  const win: any = {
    location: { origin: "https://databrain-pre.intlgame.com" },
    navigator: { onLine: true },
    fetch(url: string) {
      fetched.push(url);
      return fetchHandler(url);
    },
    setTimeout(fn: Function, delay: number) {
      const entry = { id: nextId++, delay, fn, cleared: false };
      scheduled.push(entry);
      return entry.id;
    },
    clearTimeout(id: number) {
      const entry = scheduled.find((item) => item.id === id);
      if (entry) entry.cleared = true;
    },
    addEventListener() {},
    removeEventListener() {},
  };

  initImageRetry(doc, win);
  const emitDoc = (type: string, target: any) => {
    for (const fn of docListeners.get(type) || []) fn({ target });
  };
  const makeImg = (src: string) => {
    const attrs = new Map<string, string>([["src", src]]);
    const srcWrites: string[] = [];
    return {
      tagName: "IMG",
      isConnected: true,
      complete: false,
      naturalWidth: 0,
      srcWrites,
      hasAttribute: (k: string) => attrs.has(k),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => {
        attrs.set(k, v);
        if (k === "src") srcWrites.push(v);
      },
    };
  };
  const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

  // 1) Permanent 404: probes once off-DOM, never mutates live img src, never schedules attempt 2, and remembers URL.
  const missingImg = makeImg("/api/blobs/missing-blob");
  fetchHandler = async () => ({ ok: false, status: 404, body: { cancel: async () => {} } });
  emitDoc("error", missingImg);
  assert.equal(scheduled.length, 1);
  scheduled.at(-1)!.fn();
  await flush();
  assert.deepEqual(fetched, ["/api/blobs/missing-blob?_img_retry=1"]);
  assert.deepEqual(missingImg.srcWrites, [], "404 must not mutate live img src (prevents scrollHeight collapse/re-expand bounce)");
  assert.equal(scheduled.length, 1, "404 must stop retrying immediately");

  // A remounted img with the same missing blob URL is skipped immediately.
  const remountedMissing = makeImg("/api/blobs/missing-blob");
  emitDoc("error", remountedMissing);
  assert.equal(scheduled.length, 1, "known 404 base URL must not schedule another retry");

  // 2) Transient 502 then mid-stream abort then 200 OK: never touches live src until the 200 body finishes cleanly.
  const flakyImg = makeImg("/api/blobs/flaky-blob");
  let call = 0;
  fetchHandler = async () => {
    call++;
    if (call === 1) return { ok: false, status: 502, body: { cancel: async () => {} } };
    if (call === 2) return { ok: true, status: 200, arrayBuffer: async () => { throw Error("ERR_HTTP2_PING_FAILED"); } };
    return { ok: true, status: 200, headers: { get: () => "image/png" }, arrayBuffer: async () => new ArrayBuffer(8) };
  };
  emitDoc("error", flakyImg);
  assert.equal(scheduled.at(-1)!.delay, IMAGE_RETRY_DELAYS_MS[0]);
  scheduled.at(-1)!.fn();
  await flush();
  assert.deepEqual(flakyImg.srcWrites, [], "failed 502 probe must not touch live img src");
  assert.equal(scheduled.at(-1)!.delay, IMAGE_RETRY_DELAYS_MS[1]);

  scheduled.at(-1)!.fn();
  await flush();
  assert.deepEqual(flakyImg.srcWrites, [], "mid-stream body abort must not touch live img src");
  assert.equal(scheduled.at(-1)!.delay, IMAGE_RETRY_DELAYS_MS[2]);

  scheduled.at(-1)!.fn();
  await flush();
  assert.deepEqual(flakyImg.srcWrites, ["/api/blobs/flaky-blob?_img_retry=3"], "live img src updates only once the image response completes cleanly");
});
