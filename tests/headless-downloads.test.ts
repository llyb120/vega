import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { prepareHeadlessDownloads } from "../shared/headless-downloads.mjs";
import { privateDownloadReceipt } from "../server/core/private-downloads";
import { createHttpRangeByteSource, rangeDownload } from "../server/core/range-download";
import { configureHeadlessDownloadBehavior, exportCopyScript, HeadlessBrowser } from "../server/core/headless";
import { readPath } from "../server/core/file-read";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Store } from "../server/core/store";
import { Tools } from "../server/core/tools";
import { Vault } from "../server/core/vault";
import { sleep } from "../server/core/util";
import sharp from "sharp";

test("automatic downloads preserve existing preferences, fail closed on corruption and verify only the selected private file", async t => {
  const root = await mkdtemp(join(tmpdir(), "vega-dl-")), dir = join(root, "downloads"), profile = join(root, "profile");
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(profile, "Default"), { recursive: true });
  const prefs = join(profile, "Default", "Preferences");
  await writeFile(prefs, JSON.stringify({ profile: { name: "keep" }, download: { prompt_for_download: true, extra: 2 } }));
  await prepareHeadlessDownloads(profile, dir);
  assert.deepEqual(JSON.parse(await readFile(prefs, "utf8")), { profile: { name: "keep" }, download: { extra: 2, prompt_for_download: false, default_directory: dir, directory_upgrade: true } });
  await writeFile(prefs, "broken");
  await assert.rejects(prepareHeadlessDownloads(profile, dir));
  assert.equal(await readFile(prefs, "utf8"), "broken");
  const path = join(dir, "report.csv");
  await writeFile(path, "ok");
  const record = { downloads: [{ id: "13", state: "complete", path }] };
  const check = (data: any, id?: string) => privateDownloadReceipt(data, id, dir) as Promise<any>;
  assert.equal((await check(record)).saved, undefined);
  assert.equal((await check(record, "13")).savedPath, path);
  record.downloads[0].state = "interrupted";
  assert.equal((await check(record, "13")).saved, undefined);
  record.downloads[0].state = "complete";
  await rm(path);
  assert.equal((await check(record, "13")).saved, false);
  record.downloads[0].path = prefs;
  assert.equal((await check(record, "13")).saved, false);
  assert.match((await check({ downloads: [] })).notice, /未检测到/);
});

test("browser_debug downloads drops empty downloadId placeholder before reaching the extension bridge", async () => {
  const seen: any[] = [];
  const bridge = {
    request: async (op: string, args: any) => {
      seen.push({ op, args });
      return { downloads: [] };
    },
  } as any;
  const chrome = new Chrome({} as any, bridge, "");
  await chrome.execute("s1", "/tmp", { operation: "browser_debug", kind: "downloads", downloadId: "", since: 0 });
  await chrome.execute("s1", "/tmp", { operation: "browser_debug", kind: "downloads", downloadId: "42" });
  assert.deepEqual(seen, [
    { op: "downloads", args: { since: 0 } },
    { op: "downloads", args: { downloadId: "42" } },
  ]);
});

test("browser_download triggers extension download, verifies private receipt, and media loadingHint guides using browser_download", async t => {
  const root = await mkdtemp(join(tmpdir(), "vega-dl-active-")), dir = join(root, "downloads");
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(dir, { recursive: true });
  const saved = join(dir, "proto.jpg");
  await writeFile(saved, "imgbytes");

  const seen: any[] = [];
  const bridge = {
    request: async (op: string, args: any) => {
      seen.push({ op, args });
      if (op === "download") {
        return {
          downloadId: "99",
          download: { id: "99", state: "complete", path: saved, mime: "image/jpeg" },
          downloads: [{ id: "99", state: "complete", path: saved, mime: "image/jpeg" }],
        };
      }
      if (op === "open") {
        return {
          tabTag: "C1-abc",
          tabs: [{ tag: "C1-abc", url: args.url, title: "", active: true, loading: true }],
          view: {
            url: args.url,
            title: "",
            viewport: [1280, 800, 1],
            scroll: [0, 0, 1280, 800],
            items: [],
            text: "",
            loadingState: { readyState: "loading", media: true, contentType: "image/jpeg", blank: true, stillLoading: true },
          },
        };
      }
      return {};
    },
  } as any;
  const chrome = new Chrome({} as any, bridge, "");
  chrome.downloadReceipt = (result, id) => privateDownloadReceipt(result, id, dir);

  const opened = await chrome.execute("s1", root, { operation: "browser_tabs", action: "open", url: "https://tapd.example/proto.jpg", view: true });
  assert.match(opened.loadingHint, /browser_download/);
  assert.match(opened.loadingHint, /read\.crop/);
  assert.doesNotMatch(opened.loadingHint, /交由主控用 bash/);

  const res = await chrome.execute("s1", root, { operation: "browser_download", url: "https://tapd.example/proto.jpg", filename: "proto.jpg", waitMs: 8000 });
  assert.equal(res.saved, true);
  assert.equal(res.savedPath, saved);
  assert.deepEqual(seen.find(s => s.op === "download"), {
    op: "download",
    args: { url: "https://tapd.example/proto.jpg", filename: "proto.jpg", waitMs: 8000 },
  });

  await assert.rejects(
    chrome.execute("s1", root, { operation: "browser_download", url: "https://tapd.example/proto.jpg", filename: "../escape.jpg" }),
    /安全文件名/,
  );
  await assert.rejects(
    chrome.execute("s1", root, { operation: "browser_download", url: "file:///etc/passwd" }),
    /HTTP/,
  );
});

test("read supports image dimensions, crop tiling (with right/bottom clamping), and extensionless downloaded images", async t => {
  const root = await mkdtemp(join(tmpdir(), "vega-read-crop-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const imgPath = join(root, "prototype.png");
  const rawPath = join(root, "tmp_down_url_abc123");
  const txtPath = join(root, "notes.txt");
  const png = await sharp({
    create: { width: 400, height: 200, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 1 } },
  }).png().toBuffer();
  await writeFile(imgPath, png);
  await writeFile(rawPath, png);
  await writeFile(txtPath, "hello\nworld\n");

  const store = await Store.open(":memory:");
  t.after(async () => await store.close());
  const session = await store.newSession({ cwd: root, scene: "computer" });
  const engine = { store, vault: new Vault(store), mcpFor: () => ({}) } as any;
  const tools = await Tools.create(engine, session, { model: "", provider: {} } as any, new AbortController().signal, () => {});

  const full = await tools.read({ path: imgPath });
  assert.equal(full.value.width, 400);
  assert.equal(full.value.height, 200);
  assert.equal(full.images?.length, 1);

  // Crop region with right/bottom overshoot clamps cleanly to image bounds.
  const cropped = await tools.read({ path: imgPath, crop: { x: 250, y: 120, width: 300, height: 200 } });
  assert.equal(cropped.value.width, 400);
  assert.equal(cropped.value.height, 200);
  assert.deepEqual(cropped.value.crop, { x: 250, y: 120, width: 150, height: 80 });
  const cropFile = await store.readArchiveFile(cropped.images![0]);
  const meta = await sharp(cropFile!.data).metadata();
  assert.equal(meta.width, 150);
  assert.equal(meta.height, 80);

  // Extensionless downloaded image is detected via magic bytes and supports crop too.
  const sniffed = await tools.read({ path: rawPath, crop: { x: 0, y: 0, width: 100, height: 100 } });
  assert.deepEqual(sniffed.value.crop, { x: 0, y: 0, width: 100, height: 100 });
  assert.equal(sniffed.images?.length, 1);

  // Real images retain strict crop validation; an otherwise valid crop is irrelevant to text.
  await assert.rejects(tools.read({ path: imgPath, crop: { x: 400, y: 0, width: 50, height: 50 } }), /exceeds image bounds/);
  await assert.rejects(tools.read({ path: imgPath, crop: { x: 0, y: 0, width: -1, height: 50 } }), /crop requires integer/);
  const text = await tools.read({ path: txtPath });
  const recovered = await tools.read({ path: txtPath, crop: { x: 0, y: 0, width: 50, height: 50 } });
  assert.deepEqual(recovered.value, text.value);
  assert.match(recovered.text!, /已忽略 crop：这里按文本读取，没有进行像素裁剪/);
  assert.match(recovered.text!, /1\|hello\n2\|world/);
  assert(!recovered.images?.length);
});

test("privateDownloadReceipt surfaces structured interruption diagnostics and actionable guidance", async t => {
  const root = await mkdtemp(join(tmpdir(), "vega-dl-diag-")), dir = join(root, "downloads");
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(dir, { recursive: true });
  const resumable = await privateDownloadReceipt(
    {
      downloadId: "17",
      resumeAttempts: 3,
      downloads: [{ id: "17", state: "interrupted", error: "NETWORK_FAILED", bytesReceived: 4096, totalBytes: 10240, canResume: true }],
    },
    "17",
    dir,
  );
  assert.equal(resumable.saved, undefined);
  assert.equal(resumable.error, "NETWORK_FAILED");
  assert.equal(resumable.bytesReceived, 4096);
  assert.equal(resumable.totalBytes, 10240);
  assert.equal(resumable.canResume, true);
  assert.equal(resumable.resumeAttempts, 3);
  assert.match(resumable.notice, /downloadId="17"/);

  const nonResumable = await privateDownloadReceipt(
    {
      downloadId: "18",
      resumeAttempts: 0,
      rangeFallbackError: "HTTP 403",
      downloads: [{ id: "18", state: "interrupted", error: "SERVER_FORBIDDEN", bytesReceived: 0, totalBytes: -1, canResume: false }],
    },
    "18",
    dir,
  );
  assert.equal(nonResumable.canResume, false);
  assert.match(nonResumable.notice, /登录态|权限/);
  assert.match(nonResumable.notice, /HTTP 403/);
});

test("privateDownloadReceipt masks unfinalized in_progress paths, flags crdownload, and guides models away from target=client", async t => {
  const root = await mkdtemp(join(tmpdir(), "vega-dl-inprog-")), dir = join(root, "downloads");
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(dir, { recursive: true });
  const planned = join(dir, "following_company.xlsx.xlsx");
  await writeFile(planned + ".crdownload", "partial");

  // List query (without downloadId): must move unfinalized path -> pendingPath, set exists=false & readable=false.
  const listRes = await privateDownloadReceipt(
    {
      downloads: [
        {
          id: "13",
          state: "in_progress",
          path: planned,
          bytesReceived: 15622,
          totalBytes: 15622,
          exists: true,
        },
      ],
      notice: "Chrome base notice.",
    },
    undefined,
    dir,
  );
  assert.equal(listRes.downloads[0].path, undefined);
  assert.equal(listRes.downloads[0].pendingPath, planned);
  assert.equal(listRes.downloads[0].exists, false);
  assert.equal(listRes.downloads[0].readable, false);
  assert.equal(listRes.downloads[0].hasPartialFile, true);
  assert.match(listRes.notice, /readable=false/);
  assert.match(listRes.notice, /严禁切换 target="client"/);

  // Exact downloadId query while stalled at 100% bytes in_progress: clear diagnostic notice.
  const oneRes = await privateDownloadReceipt(
    {
      downloads: [
        {
          id: "13",
          state: "in_progress",
          path: planned,
          bytesReceived: 15622,
          totalBytes: 15622,
          exists: true,
        },
      ],
    },
    "13",
    dir,
  );
  assert.equal(oneRes.downloads[0].path, undefined);
  assert.equal(oneRes.downloads[0].pendingPath, planned);
  assert.equal(oneRes.downloads[0].readable, false);
  assert.match(oneRes.notice, /15622\/15622/);
  assert.match(oneRes.notice, /\.crdownload/);
  assert.match(oneRes.notice, /target="client"/);

  // readPath also surfaces the in-progress .crdownload hint instead of bare File not found.
  await assert.rejects(
    readPath(dir, planned),
    /File not found \(download still in progress: .*\.crdownload exists/,
  );

  // configureHeadlessDownloadBehavior sends Browser.setDownloadBehavior over the CDP pipe.
  const written: string[] = [];
  let resumed = false;
  const fakeChild: any = {
    stdio: [
      null,
      null,
      null,
      { writable: true, destroyed: false, write: (chunk: string) => { written.push(chunk); } },
      { resume: () => { resumed = true; } },
    ],
  };
  assert.equal(configureHeadlessDownloadBehavior(fakeChild, dir), true);
  assert.equal(resumed, true);
  assert.equal(written.length, 1);
  const sent = JSON.parse(written[0].replace(/\0$/, ""));
  assert.equal(sent.method, "Browser.setDownloadBehavior");
  assert.deepEqual(sent.params, { behavior: "allow", downloadPath: dir, eventsEnabled: false });
});

test("rangeDownload recovers from mid-chunk TCP drops and 302 signed URL expiration with exact byte hash", async t => {
  const root = await mkdtemp(join(tmpdir(), "vega-range-dl-")), dir = join(root, "downloads");
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(dir, { recursive: true });

  const payload = randomBytes(2.5 * 1024 * 1024); // 2.5 MiB (> 2 default 1 MiB Range chunks)
  const expectedSha = createHash("sha256").update(payload).digest("hex");

  let tokenVersion = 1;
  let droppedAt30 = false;
  let droppedAt70 = false;
  let expiredOnce = false;
  const seenAuth: { cookie?: string; referer?: string; path?: string }[] = [];

  const server = createServer((req, res) => {
    const url = req.url || "/";
    seenAuth.push({ cookie: req.headers.cookie, referer: req.headers.referer, path: url });

    // TAPD attachment endpoint: requires Cookie + Referer, redirects to short-lived signed COS URL.
    if (url === "/tapd/attachment/proto.png") {
      if (req.headers.cookie !== "tapd_sid=secret-cookie" || req.headers.referer !== "https://tapd.example/story/123") {
        res.writeHead(403);
        res.end("forbidden");
        return;
      }
      res.writeHead(302, { Location: `/cos/signed/proto.png?sig=v${tokenVersion}` });
      res.end();
      return;
    }

    if (url.startsWith("/cos/signed/proto.png")) {
      const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ""));
      if (!m) {
        res.writeHead(400);
        res.end("range required");
        return;
      }
      const start = Number(m[1]);
      const end = Math.min(payload.length - 1, Number(m[2]));
      const slice = payload.subarray(start, end + 1);

      // Simulate TCP drop at ~30% progress (mid-chunk premature socket destroy).
      if (!droppedAt30 && start >= Math.floor(payload.length * 0.25)) {
        droppedAt30 = true;
        res.writeHead(206, {
          "Content-Type": "image/png",
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${start}-${end}/${payload.length}`,
          "Content-Length": String(slice.length),
        });
        res.write(slice.subarray(0, Math.floor(slice.length / 2)));
        res.socket?.destroy();
        return;
      }

      // Simulate temporary signed URL expiring with 403 at ~60% progress -> requires 302 refresh to v2!
      if (!expiredOnce && url.includes("sig=v1") && start >= Math.floor(payload.length * 0.5)) {
        expiredOnce = true;
        tokenVersion = 2;
        res.writeHead(403);
        res.end("signature expired");
        return;
      }

      // Simulate another TCP drop at ~75% progress.
      if (!droppedAt70 && start >= Math.floor(payload.length * 0.7)) {
        droppedAt70 = true;
        res.writeHead(503);
        res.end("transient upstream error");
        return;
      }

      res.writeHead(206, {
        "Content-Type": "image/png",
        "Accept-Ranges": "bytes",
        "Content-Disposition": 'attachment; filename="prototype-full.png"',
        "Content-Range": `bytes ${start}-${end}/${payload.length}`,
        "Content-Length": String(slice.length),
      });
      res.end(slice);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>(yes => server.listen(0, "127.0.0.1", yes));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const result = await rangeDownload({
    url: `${origin}/tapd/attachment/proto.png`,
    directory: dir,
    cookies: [{ name: "tapd_sid", value: "secret-cookie", domain: "127.0.0.1", path: "/tapd" }],
    referer: "https://tapd.example/story/123",
    chunkBytes: 32 * 1024,
    retryBaseMs: 10,
  });

  assert.equal(result.usedRange, true);
  assert.equal(result.bytesReceived, payload.length);
  assert.equal(result.totalBytes, payload.length);
  assert.equal(result.urlRefreshes, 1, "must refresh 302 signed URL once on 403");
  assert.ok(result.chunkRetries >= 2, "must retry dropped chunks");
  assert.ok(result.savedPath.endsWith("prototype-full.png"));
  const actualBytes = await readFile(result.savedPath);
  assert.equal(createHash("sha256").update(actualBytes).digest("hex"), expectedSha);

  // Also test Chrome.execute("browser_download") automatic fallback when Chrome reports canResume=false interruption.
  tokenVersion = 1;
  droppedAt30 = false;
  droppedAt70 = false;
  expiredOnce = false;
  const bridge = {
    request: async (op: string, args: any) => {
      if (op === "download") {
        return {
          downloadId: "301",
          resumeAttempts: 0,
          download: { id: "301", url: args.url, state: "interrupted", error: "SERVER_CONTENT_LENGTH_MISMATCH", canResume: false, bytesReceived: 12000, totalBytes: payload.length },
          downloads: [{ id: "301", url: args.url, state: "interrupted", error: "SERVER_CONTENT_LENGTH_MISMATCH", canResume: false, bytesReceived: 12000, totalBytes: payload.length }],
        };
      }
      if (op === "cookies_export") {
        return { cookies: [{ name: "tapd_sid", value: "secret-cookie", domain: "127.0.0.1", path: "/tapd" }] };
      }
      if (op === "tabs") {
        return { tabs: [{ tag: "C1-tapd", url: "https://tapd.example/story/123" }] };
      }
      return {};
    },
  } as any;
  const chrome = new Chrome({} as any, bridge, "");
  chrome.downloadReceipt = (res, id) => privateDownloadReceipt(res, id, dir);
  chrome.downloadTarget = { directory: dir };

  const fallbackRes = await chrome.execute("s1", root, {
    operation: "browser_download",
    url: `${origin}/tapd/attachment/proto.png`,
    tab: "C1-tapd",
    filename: "fallback-proto.png",
  });
  assert.equal(fallbackRes.saved, true);
  assert.equal(fallbackRes.downloadMode, "range_fallback");
  assert.equal(fallbackRes.urlRefreshes, 1);
  assert.equal(createHash("sha256").update(await readFile(fallbackRes.savedPath)).digest("hex"), expectedSha);
});

test("read gracefully degrades oversized >25MiB or >128M-pixel prototype images to overview + full-res crop", async t => {
  const root = await mkdtemp(join(tmpdir(), "vega-read-huge-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const store = await Store.open(":memory:");
  t.after(async () => await store.close());
  const session = await store.newSession({ cwd: root, scene: "computer" });
  const engine = { store, vault: new Vault(store), mcpFor: () => ({}) } as any;
  const tools = await Tools.create(engine, session, { model: "", provider: {} } as any, new AbortController().signal, () => {});

  // 1. Image exceeding 128M pixels (16000 x 8500 = 136,000,000 pixels) with a distinct red marker patch at (15000, 8000).
  const hugePixelPath = join(root, "huge-pixels.png");
  const redPatch = await sharp({
    create: { width: 200, height: 200, channels: 3, background: { r: 220, g: 20, b: 20 } },
  }).png().toBuffer();
  await sharp({
    create: { width: 16000, height: 8500, channels: 3, background: { r: 240, g: 240, b: 240 } },
    limitInputPixels: 512_000_000,
  })
    .composite([{ input: redPatch, left: 15000, top: 8000 }])
    .png({ compressionLevel: 1 })
    .toFile(hugePixelPath);

  const overview = await tools.read({ path: hugePixelPath });
  assert.equal(overview.value.overview, true);
  assert.equal(overview.value.width, 16000);
  assert.equal(overview.value.height, 8500);
  assert.ok(overview.value.overviewWidth <= 2048 && overview.value.overviewHeight <= 2048);
  assert.match(overview.text || "", /crop=/);
  assert.equal(overview.images?.length, 1);

  const cropped = await tools.read({ path: hugePixelPath, crop: { x: 15000, y: 8000, width: 200, height: 200 } });
  assert.equal(cropped.value.width, 16000);
  assert.equal(cropped.value.height, 8500);
  assert.deepEqual(cropped.value.crop, { x: 15000, y: 8000, width: 200, height: 200 });
  const cropFile = await store.readArchiveFile(cropped.images![0]);
  const stats = await sharp(cropFile!.data).stats();
  assert.ok(stats.channels[0].mean > 200 && stats.channels[1].mean < 40, "cropped region must preserve exact red patch pixels");

  // 2. Image file exceeding 25 MiB on disk (>26 MiB uncompressed PNG) also degrades cleanly without failing.
  const hugeFilePath = join(root, "huge-bytes.png");
  const noise = randomBytes(3200 * 3000 * 3); // ~28.8 MiB raw RGB, incompressible
  await sharp(noise, { raw: { width: 3200, height: 3000, channels: 3 } })
    .png({ compressionLevel: 0 })
    .toFile(hugeFilePath);
  const fileOverview = await tools.read({ path: hugeFilePath });
  assert.equal(fileOverview.value.overview, true);
  assert.equal(fileOverview.value.width, 3200);
  assert.equal(fileOverview.value.height, 3000);
  assert.ok(fileOverview.value.fileBytes > 25 << 20);
  const fileCrop = await tools.read({ path: hugeFilePath, crop: { x: 100, y: 100, width: 256, height: 256 } });
  assert.deepEqual(fileCrop.value.crop, { x: 100, y: 100, width: 256, height: 256 });
});

test("picker compatibility is off by default and scoped to exact trusted origins including port", () => {
  assert.equal(exportCopyScript(), undefined);
  const entry = exportCopyScript("https://a.example:8443/,https://a.example:8443")!;
  assert.deepEqual(entry.matches, ["https://a.example/*"]);
  assert.deepEqual(entry.include_globs, ["https://a.example:8443/*"]);
  for (const bad of ["http://a.example", "https://*.example", "https://a.example/path", "https://x@a.example", "file:///tmp/example"]) assert.throws(() => exportCopyScript(bad));
});

test("private headless Chrome saves both a native attachment and a picker export with the original bytes", { skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "vega-dl-live-")), profile = join(root, "profile");
  const server = createServer((req, res) => {
    if (req.url === "/file") { res.writeHead(200, { "Content-Disposition": 'attachment; filename="native.txt"', "Content-Type": "text/plain" }); res.end("native"); }
    else { res.writeHead(200, { "Content-Type": "text/html" }); res.end('<a id="attachment" href="/file">native</a>'); }
  });
  const bridge = new ChromeBridge(true), browser = new HeadlessBrowser();
  const prior = process.env.VEGA_HEADLESS_EXPORT_ORIGINS;
  t.after(async () => {
    if (prior === undefined) delete process.env.VEGA_HEADLESS_EXPORT_ORIGINS; else process.env.VEGA_HEADLESS_EXPORT_ORIGINS = prior;
    await browser.close(); bridge.close(); server.closeAllConnections(); server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  });
  await new Promise<void>(yes => server.listen(0, "127.0.0.1", yes));
  const origin = "http://127.0.0.1:" + (server.address() as {port: number}).port;
  process.env.VEGA_HEADLESS_EXPORT_ORIGINS = origin;
  await bridge.start();
  const probes = new Set<string>();
  bridge.server!.on('request', (req, res) => { if (req.url === '/health' || req.url === '/pair') res.on('finish', () => probes.add(`${req.method} ${req.url} ${res.statusCode} origin=${req.headers.origin || '(absent)'}`)); });
  await browser.start(join(root, "vega.db"), { profile, port: bridge.port, token: bridge.token });
  const deadline = Date.now() + 12000;
  while (!bridge.status().connected && Date.now() < deadline) await sleep(100);
  assert(bridge.status().connected, "private extension did not pair: " + [...probes].join('; '));
  const openFixture = async () => (await bridge.request("open", { url: origin, viewOpts: { screenshot: false } })).tabTag;
  let tabTag = await openFixture();
  const evaluate = async (expression: string, userGesture = true) => {
    const r = await bridge.request("cdp", { tabTag, method: "Runtime.evaluate", params: { expression, userGesture, awaitPromise: true, returnByValue: true } });
    assert(!r.exceptionDetails, r.exceptionDetails?.exception?.description); return r.result.value;
  };
  const verify = async (name: string, content: string) => {
    for (const end = Date.now() + 6000; Date.now() < end;) {
      const r = await bridge.request("downloads", {}), item = r.downloads.find((d: any) => d.path?.endsWith(name));
      if (item?.state === "interrupted") assert.fail(item.error);
      if (item?.state === "complete") {
        assert.equal(item.path, join(profile, "Downloads", name));
        assert.equal(await readFile(item.path, "utf8"), content); return;
      }
      await sleep(100);
    }
    const { downloads } = await bridge.request("downloads", {});
    assert.fail(`no completed download: ${name}; records: ${JSON.stringify(downloads.map((d: any) => [d.path, d.state, d.error, d.danger]))}`);
  };
  await evaluate("document.querySelector('#attachment').click()");
  await verify("native.txt", "native");
  // Separate export actions, not a multiple-automatic-downloads permission test.
  tabTag = await openFixture();
  await evaluate(`(async () => {const h = await showSaveFilePicker({suggestedName:'copy.txt'}); const w = await h.createWritable(); await w.write('abc'); await w.seek(1); await w.write('X'); await w.close()})()`);
  await verify("copy.txt", "aXc");
  assert.deepEqual(await evaluate(`(async () => {const w = await (await showSaveFilePicker()).createWritable(); await w.write('partial'); await w.abort(); return Array.fromAsync((await navigator.storage.getDirectory()).keys());})()`), []);
});

test("concurrent rangeDownload (concurrency 4) survives TCP drops, one shared 403 signature refresh and 503 retries with an exact byte hash", async t => {
  const root = await mkdtemp(join(tmpdir(), "vega-range-conc-")), dir = join(root, "downloads");
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(dir, { recursive: true });

  const payload = randomBytes(3 * 1024 * 1024);
  const expectedSha = createHash("sha256").update(payload).digest("hex");
  let token = 1;
  let expired = false;
  let served = 0;
  let dropped = false;
  let flaked = false;
  let inFlight = 0;
  let peakInFlight = 0;

  const server = createServer((req, res) => {
    const url = req.url || "/";
    if (url === "/attach/big.xlsx") {
      res.writeHead(302, { Location: `/signed/big.xlsx?sig=v${token}` });
      res.end();
      return;
    }
    if (!url.startsWith("/signed/big.xlsx")) { res.writeHead(404); res.end(); return; }
    const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ""));
    if (!m) { res.writeHead(400); res.end("range required"); return; }
    // The first signed URL expires; a freshly re-resolved one must be accepted (the refresh is shared).
    if (url.includes("sig=v1") && expired) {
      res.writeHead(403);
      res.end("expired");
      return;
    }
    const start = Number(m[1]);
    const end = Math.min(payload.length - 1, Number(m[2]));
    const slice = payload.subarray(start, end + 1);

    // Mid-chunk TCP drop once.
    if (!dropped && start >= Math.floor(payload.length * 0.1)) {
      dropped = true;
      res.writeHead(206, {
        "Content-Type": "application/octet-stream",
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${payload.length}`,
        "Content-Length": String(slice.length),
      });
      res.write(slice.subarray(0, Math.floor(slice.length / 2)));
      res.socket?.destroy();
      return;
    }
    // Transient 503 once.
    if (!flaked && start >= Math.floor(payload.length * 0.6)) {
      flaked = true;
      res.writeHead(503);
      res.end("try later");
      return;
    }

    inFlight++;
    peakInFlight = Math.max(peakInFlight, inFlight);
    const finish = () => {
      inFlight--;
      // Let a few chunks through so the multi-worker overlap is observable, then expire the signature.
      if (!expired && served >= 10) {
        expired = true;
        token = 2;
      }
      served++;
      res.writeHead(206, {
        "Content-Type": "application/octet-stream",
        "Accept-Ranges": "bytes",
        "Content-Disposition": 'attachment; filename="big-with-charts.xlsx"',
        "Content-Range": `bytes ${start}-${end}/${payload.length}`,
        "Content-Length": String(slice.length),
      });
      res.end(slice);
    };
    // A small delay keeps parallel workers genuinely overlapping so concurrency is measurable.
    setTimeout(finish, 20);
  });
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const result = await rangeDownload({
    url: `${origin}/attach/big.xlsx`,
    directory: dir,
    chunkBytes: 64 * 1024,
    concurrency: 4,
    retryBaseMs: 10,
  });
  assert.equal(result.usedRange, true);
  assert.equal(result.bytesReceived, payload.length);
  assert.equal(result.totalBytes, payload.length);
  assert.equal(result.urlRefreshes, 1, "a 403 signature expiry must be refreshed exactly once across concurrent workers");
  assert.ok(result.chunkRetries >= 2, `dropped and flaky chunks must be retried (got ${result.chunkRetries})`);
  assert.ok(peakInFlight >= 2, `chunks must download concurrently, peak in flight was ${peakInFlight}`);
  assert.ok(result.savedPath.endsWith("big-with-charts.xlsx"));
  assert.equal(createHash("sha256").update(await readFile(result.savedPath)).digest("hex"), expectedSha);

  // Default maxBytes must accept far more than the old 128 MiB cutoff (it is now 512 MiB).
  const oversized = createServer((_req, res) => {
    res.writeHead(206, {
      "Accept-Ranges": "bytes",
      "Content-Range": `bytes 0-0/${192 << 20}`,
      "Content-Length": "1",
    });
    res.end(Buffer.from([0]));
  });
  await new Promise<void>((yes) => oversized.listen(0, "127.0.0.1", yes));
  t.after(() => { oversized.closeAllConnections(); oversized.close(); });
  const oversizedOrigin = `http://127.0.0.1:${(oversized.address() as { port: number }).port}`;
  // The probe passes the size guard; the download then fails on its first real chunk instead of a 128 MiB cap.
  await assert.rejects(
    rangeDownload({ url: `${oversizedOrigin}/huge.xlsx`, directory: dir, retryBaseMs: 5 }),
    (err: Error) => !/exceeds maximum downloadable size/.test(err.message),
  );
});
test("browser_download accelerate=true and a slow in_progress takeover both switch to concurrent HTTP Range and cancel the Chrome stream", async t => {
  const root = await mkdtemp(join(tmpdir(), "vega-dl-accel-")), dir = join(root, "downloads");
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(dir, { recursive: true });
  const payload = randomBytes(512 * 1024);
  const expectedSha = createHash("sha256").update(payload).digest("hex");

  const server = createServer((req, res) => {
    const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ""));
    if (!m) { res.writeHead(400); res.end(); return; }
    const start = Number(m[1]);
    const end = Math.min(payload.length - 1, Number(m[2]));
    const slice = payload.subarray(start, end + 1);
    res.writeHead(206, {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Accept-Ranges": "bytes",
      "Content-Range": `bytes ${start}-${end}/${payload.length}`,
      "Content-Length": String(slice.length),
    });
    res.end(slice);
  });
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const fileUrl = `${origin}/export/big.xlsx`;

  const cancelled: string[] = [];
  const ops: string[] = [];
  const makeBridge = (state: string, startTime: string, totalBytes: number, bytesReceived: number) => ({
    request: async (op: string) => {
      ops.push(op);
      if (op === "download") {
        return {
          downloadId: "900",
          download: { id: "900", url: fileUrl, finalUrl: fileUrl, state, canResume: false, bytesReceived, totalBytes, startTime, error: state === "interrupted" ? "NETWORK_FAILED" : null },
          downloads: [],
        };
      }
      if (op === "cookies_export") return { cookies: [] };
      if (op === "tabs") return { tabs: [] };
      if (op === "download_cancel") { cancelled.push("bridge"); return { ok: true, cancelled: true }; }
      if (op === "downloads") {
        return { downloads: [{ id: "900", url: fileUrl, finalUrl: fileUrl, state, canResume: false, bytesReceived, totalBytes, startTime, path: join(dir, "big.xlsx") }] };
      }
      return {};
    },
  }) as any;

  const run = async (bridge: any, args: any) => {
    const chrome = new Chrome({} as any, bridge, "");
    chrome.downloadReceipt = (res, id) => privateDownloadReceipt(res, id, dir);
    chrome.downloadTarget = { directory: dir };
    chrome.cancelDownloadBestEffort = async (id: string) => { cancelled.push(id); };
    return chrome.execute("s1", root, { operation: "browser_download", url: fileUrl, ...args });
  };

  try {
    // 1) Explicit accelerate=true on an in-progress download -> range_accelerated, without ever starting Chrome's
    //    own transfer (no `download` op = no waiting window, no second competing stream).
    cancelled.length = 0;
    ops.length = 0;
    const accelerated = await run(makeBridge("in_progress", new Date().toISOString(), 96 << 20, 4096), { accelerate: true, waitMs: 15000 });
    assert.equal(accelerated.downloadMode, "range_accelerated");
    assert.equal(accelerated.saved, true);
    assert.equal(createHash("sha256").update(await readFile(accelerated.savedPath)).digest("hex"), expectedSha);
    assert.ok(!ops.includes("download"), `accelerate=true must not start a Chrome download (ops: ${ops.join(",")})`);

    // 1b) accelerate=true with only a url (no downloadId) also skips Chrome entirely.
    cancelled.length = 0;
    ops.length = 0;
    const urlBridge = {
      request: async (op: string) => {
        ops.push(op);
        if (op === "cookies_export") return { cookies: [] };
        if (op === "tabs") return { tabs: [] };
        return {};
      },
    } as any;
    const chromeUrl = new Chrome({} as any, urlBridge, "");
    chromeUrl.downloadReceipt = (res, id) => privateDownloadReceipt(res, id, dir);
    chromeUrl.downloadTarget = { directory: dir };
    chromeUrl.cancelDownloadBestEffort = async (id: string) => { cancelled.push(id); };
    const urlAccelerated = await chromeUrl.execute("s1", root, { operation: "browser_download", url: fileUrl, accelerate: true, waitMs: 15000 });
    assert.equal(urlAccelerated.downloadMode, "range_accelerated");
    assert.equal(createHash("sha256").update(await readFile(urlAccelerated.savedPath)).digest("hex"), expectedSha);
    assert.ok(!ops.includes("download"), `url+accelerate must not start a Chrome download (ops: ${ops.join(",")})`);
    // No downloadId was involved, so there is no browser stream to release.
    assert.deepEqual(cancelled, []);

    // 2) Slow big in_progress download is taken over automatically (no accelerate flag needed).
    cancelled.length = 0;
    const slow = await run(makeBridge("in_progress", new Date(Date.now() - 120_000).toISOString(), 96 << 20, 1024 * 1024), { waitMs: 15000 });
    assert.equal(slow.downloadMode, "range_accelerated");
    assert.deepEqual(cancelled, ["900"]);

    // 3) A Range-less server leaves the original in_progress receipt untouched (never cancels).
    const plain = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(payload.length) });
      res.end(Buffer.from(payload));
    });
    await new Promise<void>((yes) => plain.listen(0, "127.0.0.1", yes));
    t.after(() => { plain.closeAllConnections(); plain.close(); });
    const plainOrigin = `http://127.0.0.1:${(plain.address() as { port: number }).port}`;
    const plainUrl = `${plainOrigin}/export/slow.bin`;
    const plainBridge = {
      request: async (op: string) => {
        if (op === "download") {
          return {
            downloadId: "901",
            download: { id: "901", url: plainUrl, finalUrl: plainUrl, state: "in_progress", canResume: true, bytesReceived: 1024, totalBytes: 96 << 20, startTime: new Date(Date.now() - 120_000).toISOString() },
            downloads: [{ id: "901", url: plainUrl, finalUrl: plainUrl, state: "in_progress", canResume: true, bytesReceived: 1024, totalBytes: 96 << 20, path: join(dir, "slow.bin") }],
          };
        }
        if (op === "cookies_export") return { cookies: [] };
        if (op === "tabs") return { tabs: [] };
        if (op === "downloads") return { downloads: [{ id: "901", url: plainUrl, finalUrl: plainUrl, state: "in_progress", canResume: true, bytesReceived: 1024, totalBytes: 96 << 20, path: join(dir, "slow.bin") }] };
        return {};
      },
    } as any;
    cancelled.length = 0;
    const chrome = new Chrome({} as any, plainBridge, "");
    chrome.downloadReceipt = (res, id) => privateDownloadReceipt(res, id, dir);
    chrome.downloadTarget = { directory: dir };
    const kept = await chrome.execute("s1", root, { operation: "browser_download", url: plainUrl, waitMs: 15000 });
    assert.equal(kept.downloadMode, undefined, "no-range servers must not report accelerated mode");
    assert.match(String(kept.notice || ""), /in_progress/);
    assert.match(String(kept.rangeFallbackError || ""), /Range|range/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("privateDownloadReceipt steers a slow in-progress .xlsx to browser_download(sheet=…) and other big files to accelerate=true", async t => {
  const root = await mkdtemp(join(tmpdir(), "vega-dl-hint-")), dir = join(root, "downloads");
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(dir, { recursive: true });

  const xlsx = await privateDownloadReceipt(
    {
      downloads: [{
        id: "31",
        state: "in_progress",
        mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        path: join(dir, "walkthrough.xlsx"),
        bytesReceived: 5 << 20,
        totalBytes: 64 << 20,
      }],
    },
    "31",
    dir,
  );
  assert.match(xlsx.notice, /readable=false/);
  assert.match(xlsx.notice, /browser_download\(downloadId="31", sheet="目标页签名"\)/);
  assert.match(xlsx.notice, /sheet="\*"/);

  const listHint = await privateDownloadReceipt(
    {
      downloads: [{
        id: "32",
        state: "in_progress",
        url: "https://example.test/export/records.zip",
        bytesReceived: 1 << 20,
        totalBytes: 40 << 20,
      }],
    },
    undefined,
    dir,
  );
  assert.match(listHint.notice, /browser_download\(downloadId="32", accelerate=true\)/);

  // A stalled record (all bytes received, stuck in in_progress) must not advise another transfer.
  const stalled = await privateDownloadReceipt(
    {
      downloads: [{
        id: "34",
        state: "in_progress",
        mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        path: join(dir, "stalled.xlsx"),
        bytesReceived: 40 << 20,
        totalBytes: 40 << 20,
      }],
    },
    "34",
    dir,
  );
  assert.match(stalled.notice, /已接收全部字节/);
  assert.doesNotMatch(stalled.notice, /sheet=|accelerate=true/);

  // Small downloads keep the old wording only.
  const small = await privateDownloadReceipt(
    { downloads: [{ id: "33", state: "in_progress", path: join(dir, "tiny.txt"), bytesReceived: 10, totalBytes: 100 }] },
    "33",
    dir,
  );
  assert.doesNotMatch(small.notice, /sheet=|accelerate=true/);
});

test("browser_act Ctrl+C falls back to the full clipboard reader (not readText) and persists imageBlobs as savedImages without base64", async t => {
  const root = await mkdtemp(join(tmpdir(), "vega-clip-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = await Store.open(":memory:");
  t.after(async () => await store.close());
  const session = await store.newSession({ cwd: root, scene: "computer" });

  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 10, g: 200, b: 10 } } }).png().toBuffer();
  const base64 = png.toString("base64");
  const evalCodes: string[] = [];
  const bridge = {
    request: async (op: string, args: any) => {
      if (op === "act") {
        // Extension returns no clipboard of its own, so the server must read it back itself.
        return { ok: true, completed: 1, actions: [{ action: "press" }], tabTag: "C1-x" };
      }
      if (op === "eval") {
        evalCodes.push(String(args.code));
        return {
          ok: true,
          value: {
            text: "a\tb",
            htmlImages: ["https://example.test/shot.png"],
            imageBlobs: [{ mime: "image/png", base64 }],
          },
        };
      }
      if (op === "cdp") return {};
      return {};
    },
  } as any;
  const chrome = new Chrome(store, bridge, "");
  // browser_act needs an explicit tab, as it would have from a preceding browser_view.
  const out = await chrome.execute(session.id, root, {
    operation: "browser_act",
    tab: "C1-clip",
    steps: [{ op: "press", key: "Ctrl+C" }],
  });
  assert.ok(evalCodes.length >= 1, "clipboard must be read back through eval");
  assert.ok(
    evalCodes.some((code) => code.includes("readClipboardPayload") && code.includes("imageBlobs")),
    "the fallback must use the full clipboard reader, not navigator.clipboard.readText()",
  );
  assert.deepEqual(out.clipboard.htmlImages, ["https://example.test/shot.png"]);
  assert.equal(out.clipboard.imageBlobs, undefined, "raw base64 must never reach the model context");
  assert.equal(out.clipboard.savedImages.length, 1);
  assert.match(out.clipboard.savedImages[0].url, /^\/api\/files\/.*\.png$/);
  const saved = await store.files.read(out.clipboard.savedImages[0].path);
  assert.equal(saved.length, png.length);

  // A failed clipboard read must report unavailable, never an empty text payload or a bare { ok: false }.
  for (const failure of [
    { evalReply: { ok: false, error: "clipboard blocked" } },
    { evalReply: { ok: true, value: { ok: false, error: "clipboard unavailable" } } },
  ]) {
    const failBridge = {
      request: async (op: string) => {
        if (op === "act") return { ok: true, completed: 1, actions: [{ action: "press" }], tabTag: "C1-x" };
        if (op === "eval") return failure.evalReply;
        if (op === "cdp") return {};
        return {};
      },
    } as any;
    const failChrome = new Chrome(store, failBridge, "");
    const failed = await failChrome.execute(session.id, root, {
      operation: "browser_act",
      tab: "C1-clip",
      steps: [{ op: "press", key: "Ctrl+C" }],
    });
    assert.equal(failed.clipboard.unavailable, true, `expected unavailable for ${JSON.stringify(failure)}`);
    assert.equal(failed.clipboard.text, undefined);
    assert.match(String(failed.clipboard.notice), /剪贴板读取失败/);
  }
});
test("rangeDownload refuses a redirect loop in one chunk instead of following it forever", async t => {
  const root = await mkdtemp(join(tmpdir(), "vega-range-loop-")), dir = join(root, "downloads");
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(dir, { recursive: true });
  const payload = randomBytes(64 * 1024);
  let ringHits = 0;

  const server = createServer((req, res) => {
    const url = req.url || "/";
    const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ""));
    // The 0-0 probe must succeed so the guard under test is the per-chunk one inside fetchChunk.
    if (m && Number(m[1]) === 0) {
      const end = Math.min(payload.length - 1, Number(m[2]));
      const slice = payload.subarray(0, end + 1);
      res.writeHead(206, {
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes 0-${end}/${payload.length}`,
        "Content-Length": String(slice.length),
      });
      res.end(slice);
      return;
    }
    // Every real chunk request is redirected into a ring that always points at itself with a fresh nonce.
    if (m) {
      ringHits++;
      res.writeHead(302, { Location: `/ring?n=${ringHits}` });
      res.end();
      return;
    }
    res.writeHead(400);
    res.end("range required");
  });
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  await assert.rejects(
    rangeDownload({ url: `${origin}/start.bin`, directory: dir, chunkBytes: 4096, retryBaseMs: 5 }),
    /Too many redirects during range request/,
  );
  // The ring must be cut by the per-chunk budget, and must never be retried round after round.
  assert.ok(ringHits > 0, "the chunk path must have been exercised");
  assert.ok(ringHits < 60, `redirect loop should be bounded, got ${ringHits} hops`);
});

test("createHttpRangeByteSource bounds concurrent reads by the total fetch budget and reports a failed signature refresh", async t => {
  const payload = randomBytes(1024 * 1024);
  let expired = false;
  let simultaneous = 0;
  let peakSimultaneous = 0;

  const server = createServer((req, res) => {
    const url = req.url || "/";
    if (url === "/signed.xlsx") {
      res.writeHead(302, { Location: "/data.xlsx" });
      res.end();
      return;
    }
    const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ""));
    if (!m) { res.writeHead(400); res.end(); return; }
    if (expired) { res.writeHead(403); res.end("expired"); return; }
    const start = Number(m[1]);
    const end = Math.min(payload.length - 1, Number(m[2]));
    const slice = payload.subarray(start, end + 1);
    simultaneous++;
    peakSimultaneous = Math.max(peakSimultaneous, simultaneous);
    setTimeout(() => {
      simultaneous--;
      res.writeHead(206, {
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${payload.length}`,
        "Content-Length": String(slice.length),
      });
      res.end(slice);
    }, 10);
  });
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  // 1) A budget smaller than 4 concurrent reads must reject the extra reservations up front.
  const squeezed = await createHttpRangeByteSource({
    url: `${origin}/signed.xlsx`,
    chunkBytes: 64 * 1024,
    concurrency: 4,
    maxTotalFetchedBytes: 128 * 1024,
  });
  assert.equal(squeezed.usedRange, true);
  await assert.rejects(squeezed.source.read(0, 512 * 1024), /budget exceeded/);
  // The budget guard must fire before the wire: peak concurrency stays inside the configured limit.
  assert.ok(peakSimultaneous <= 4, `concurrency must stay bounded, peaked at ${peakSimultaneous}`);

  // 2) A failing signature refresh reports the real HTTP status instead of retrying a dead URL.
  const refreshed = await createHttpRangeByteSource({ url: `${origin}/signed.xlsx`, chunkBytes: 64 * 1024 });
  await refreshed.source.read(0, 4096);
  expired = true;
  await assert.rejects(refreshed.source.read(8192, 4096), /refresh failed with HTTP 403|HTTP 403/);
});