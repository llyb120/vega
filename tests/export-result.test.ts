import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { unzipSync, strFromU8 } from "fflate";
import {
  buildDocxBytes,
  buildResultHtmlDocument,
  buildXlsxBytes,
  canPreviewHtml,
  exportBasename,
  exportTitleOf,
  fetchArchivedImages,
  previewHtml,
  setPreviewCsrf,
} from "../web/src/export-result.js";

test("export basename keeps a readable title fragment and timestamp", () => {
  const name = exportBasename("三、测试用例清单 / Casual", Date.UTC(2026, 10, 3, 4, 52));
  assert.match(name, /^三、测试用例清单_Casual_/);
  assert.match(name, /2026/);
});

test("HTML export renders tables and absolute blob images", () => {
  const bare = "blob-" + "a".repeat(32);
  const markdown = [
    "## 用例",
    "",
    "| 用例号 | 步骤 |",
    "| --- | --- |",
    "| TC-01 | 刷新 |",
    "",
    `截图 ${bare}`,
  ].join("\n");
  const html = buildResultHtmlDocument({ title: "测试结果", markdown, origin: "https://vega.test" });
  assert.match(html, /<table>/);
  assert.match(html, /TC-01/);
  assert.match(html, new RegExp(`src="https://vega\.test/api/blobs/${bare}"`));
  assert.match(html, /<h1 class="doc-title">测试结果<\/h1>/);
});

test("report previews use the readable layout while request text and spreadsheet cells retain raw values", () => {
  const url = "https://docs.example.test/catalog/2026/volume-pricing";
  const markdown = `单位 | 用量 | 单价 | 来源\n--- | --- | --- | ---\n件 | 1;2;3 | 9;8;7 | ${url}`;
  const html = buildResultHtmlDocument({ request: url, markdown });
  assert.ok(html.includes(`>${url}</a></p></section>`));
  assert.ok(html.includes(`title="${url}">docs.example.test</a>`));
  assert.equal((html.match(/rowspan="3"/g) || []).length, 2);
  const sheet = strFromU8(unzipSync(buildXlsxBytes(markdown))["xl/worksheets/sheet1.xml"]);
  for (const value of ["1;2;3", "9;8;7", url]) assert.ok(sheet.includes(value));
});

test("XLSX export prefers markdown tables and falls back to plain lines", () => {
  const table = buildXlsxBytes("| 用例号 | 优先级 |\n| --- | --- |\n| TC-01 | P0 |");
  const files = unzipSync(table);
  const sheet = strFromU8(files["xl/worksheets/sheet1.xml"]);
  assert.match(sheet, /TC-01/);
  assert.match(sheet, /P0/);
  const plain = buildXlsxBytes("只有一行说明");
  const draft = buildXlsxBytes("| 用例号 | 优先级 |\n| --- | --- |\n| TC-01 | P0 |", undefined, "V1 草稿 · 未验收");
  const xml = strFromU8(unzipSync(draft)["xl/worksheets/sheet1.xml"]);
  assert.match(xml, /V1 草稿 · 未验收/);
  assert.match(xml, /TC-01/);
  assert.match(strFromU8(unzipSync(plain)["xl/worksheets/sheet1.xml"]), /只有一行说明/);
});

test("DOCX export keeps title and turns bare blob ids into absolute links", () => {
  const bare = "blob-" + "b".repeat(32);
  // location is undefined in node tests; links stay relative-ish via empty origin prefix
  const bytes = buildDocxBytes({ title: "结论", markdown: `见图 ${bare}\n\n![首屏](</api/files/employees/e1/t1/shot.jpg>)` });
  const doc = strFromU8(unzipSync(bytes)["word/document.xml"]);
  assert.match(doc, /结论/);
  assert.match(doc, new RegExp(`/api/blobs/${bare}`));
  assert.match(doc, /首屏（\/api\/files\/employees\/e1\/t1\/shot\.jpg）/);
  assert(!doc.includes("&lt;/api/files/"));
});

test("HTML export embeds archived images and marks unavailable ones instead of dropping them", async () => {
  const ok = "blob-" + "c".repeat(32), gone = "blob-" + "d".repeat(32), notImage = "blob-" + "e".repeat(32);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVKkAAAAASUVORK5CYII=", "base64");
  const asked: string[] = [];
  const fetcher = async (url: string, init: any) => {
    asked.push(url);
    assert.equal(init.credentials, "same-origin", "uses the signed-in page session");
    if (url.endsWith(ok)) return new Response(png, { headers: { "Content-Type": "image/png" } });
    if (url.endsWith(notImage)) return new Response("<html>login</html>", { headers: { "Content-Type": "text/html" } });
    return new Response("", { status: 404 });
  };
  const markdown = `![首屏](</api/blobs/${ok}>)\n\n再看一次 ${ok}\n\n![访问码步骤](</api/blobs/${gone}>)\n\n![登录页](sqlite:blob/${notImage})\n\n![外链](https://example.com/a.png)`;
  const images = await fetchArchivedImages(markdown, fetcher as any);
  assert.equal(asked.length, 3, "each archived image fetched once");
  const html = buildResultHtmlDocument({ title: "结论", markdown, origin: "https://vega.test", images });
  assert.equal((html.match(new RegExp(`src="data:image/png;base64,${png.toString("base64").replace(/[+/]/g, "\\$&")}"`, "g")) || []).length, 2);
  assert.doesNotMatch(html, /src="\/api\/blobs|src="https:\/\/vega\.test\/api\/blobs/);
  assert.match(html, new RegExp(`\\[图片无法导出：访问码步骤；原地址 https://vega\\.test/api/blobs/${gone}\\]`));
  assert.match(html, new RegExp(`\\[图片无法导出：登录页；原地址 https://vega\\.test/api/blobs/${notImage}\\]`));
  assert.match(html, /src="https:\/\/example\.com\/a\.png"/, "external images stay links");
  assert.doesNotMatch(html.replace(/https:\/\/example[^>]+>/, ""), /<img[^>]*loading="lazy"/, "embedded images are not lazy");
});

test("HTML export shows the request as a structured quoted block under a short title, not one bold run-on heading", () => {
  const request = [
    "目标：针对 TAPD 需求单设计测试用例。",
    "需求单地址：https://tapd.test/1",
    "（TAPD 地址 https://tapd.test）",
    "",
    "要做的事：",
    "1. 打开并完整阅读需求单。",
    "2. 定位到对应页面。",
    "3. 设计测试用例，要求：",
    "- 按功能点分组；",
    "- 截图要求：关键步骤各配一张。",
    "4. 交付：结构化测试用例清单。",
    "",
    "约束：",
    "- 只做只读查看。",
  ].join("\n");
  const title = exportTitleOf(request);
  assert.equal(title, "目标：针对 TAPD 需求单设计测试用例。");
  assert.equal(exportTitleOf("## **很长**" + "字".repeat(80)).length, 61);
  const markdown = "## 测试用例文档\n\n> 说明\n\n```js\n" + "x\n".repeat(20) + "```";
  const html = buildResultHtmlDocument({ title, request, markdown, origin: "https://vega.test" });
  assert.match(html, /<h1 class="doc-title">目标：针对 TAPD 需求单设计测试用例。<\/h1>/);
  const block = /<section class="request markdown-body">(.*?)<\/section>/.exec(html)?.[1] || "";
  assert.match(block, /^<div class="request-label">原始要求<\/div><p>目标：.*<br>需求单地址：.*<br>（TAPD 地址.*<\/p><p>要做的事：<\/p>/);
  assert.match(block, /<ol><li>打开并完整阅读需求单。<\/li><li>定位到对应页面。<\/li><li>设计测试用例，要求：<\/li><\/ol><ul><li>按功能点分组；<\/li><li>截图要求：关键步骤各配一张。<\/li><\/ul><ol start="4"><li>交付：结构化测试用例清单。<\/li><\/ol>/);
  assert.match(block, /<p>约束：<\/p><ul><li>只做只读查看。<\/li><\/ul>$/);
  assert.match(html, /<main class="markdown-body"><h2>测试用例文档<\/h2><blockquote>说明<\/blockquote>/);
  assert.match(html, /<details class="code-fold" open>/, "long code is expanded for print");
  assert.match(html, /\.code-copy\{display:none\}/);
  const doc = strFromU8(unzipSync(buildDocxBytes({ title, request, markdown: "结论" }))["word/document.xml"]);
  assert.match(doc, /原始要求：.*1\. 打开并完整阅读需求单。.*结论/);
});

test("HTML preview publishes to a shareable server URL without blob: and handles popup blocking", async () => {
  assert.equal(canPreviewHtml(""), false);
  assert.equal(canPreviewHtml("   \n\t "), false);
  assert.equal(canPreviewHtml("## 结论"), true);

  let blobCreateCalled = false;
  const origCreate = URL.createObjectURL;
  URL.createObjectURL = () => {
    blobCreateCalled = true;
    return "blob:should-not-be-used";
  };
  setPreviewCsrf("csrf-token-preview");
  try {
    const events: string[] = [];
    let written = "";
    let replacedUrl = "";
    let postedUrl = "";
    let postedInit: any = null;
    const fakeWin = {
      closed: false,
      opener: {} as unknown,
      document: {
        open() { events.push("doc.open"); },
        write(html: string) { written = html; events.push("doc.write"); },
        close() { events.push("doc.close"); },
      },
      location: {
        replace(url: string) { replacedUrl = url; events.push("location.replace"); },
      },
      focus() { events.push("focus"); },
      close() { events.push("close"); },
    };
    const shareUrl = "/preview/html/hp-" + "1".repeat(32);
    const fetcher = async (url: string, init: any) => {
      events.push("fetch");
      postedUrl = url;
      postedInit = init;
      return new Response(JSON.stringify({ id: "hp-" + "1".repeat(32), url: shareUrl }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const ok = "blob-" + "f".repeat(32);
    const url = await previewHtml(
      {
        title: "阶段产物",
        markdown: `## 总结\n\n- 完成\n\n![截图](/api/blobs/${ok})`,
        origin: "https://vega.test",
        employeeId: "emp-1",
        taskId: "task-1",
        groupId: "grp-1",
      },
      {
        open: ((u: string, target: string) => {
          events.push(`open:${u}:${target}`);
          return fakeWin;
        }) as any,
        fetcher: fetcher as any,
      },
    );
    assert.equal(blobCreateCalled, false, "HTML preview must not create blob: URLs");
    assert.equal(events[0], "open::_blank", "must open popup synchronously before awaiting fetch");
    assert(events.indexOf("open::_blank") < events.indexOf("fetch"));
    assert.match(written, /正在生成 HTML 预览/);
    assert.equal(postedUrl, "/api/previews/html");
    assert.equal(postedInit.method, "POST");
    assert.equal(postedInit.credentials, "same-origin");
    assert.equal(postedInit.headers["X-CSRF-Token"], "csrf-token-preview");
    const payload = JSON.parse(postedInit.body);
    assert.equal(payload.title, "阶段产物");
    assert.equal(payload.employeeId, "emp-1");
    assert.equal(payload.taskId, "task-1");
    assert.equal(payload.groupId, "grp-1");
    assert.match(payload.html, /<h1 class="doc-title">阶段产物<\/h1>/);
    assert.match(payload.html, /<h2>总结<\/h2><ul><li>完成<\/li><\/ul>/);
    assert.match(payload.html, new RegExp(`src="/api/blobs/${ok}"`), "keeps relative /api/ archive paths for server resolution");
    assert.equal(url, shareUrl);
    assert.equal(replacedUrl, shareUrl);
    assert.equal(fakeWin.opener, null);
    assert.match(written, /<meta name="viewport" content="width=device-width,initial-scale=1">/);
    assert(events.indexOf("location.replace") >= 0);

    // Native form submission path (used by default in real browsers so mobile foreground tabs handle POST -> 303 directly).
    const formCalls: { fields: Record<string, string>; opts: any }[] = [];
    const formReturn = await previewHtml(
      {
        title: "手机预览报告",
        request: "目标：给出本机 Windows 信息",
        markdown: `## 摘要\n\n![图](/api/blobs/${ok})`,
        employeeId: "emp-1",
        taskId: "task-1",
        groupId: "grp-1",
      },
      {
        submitForm: (fields: Record<string, string>, opts: any) => {
          formCalls.push({ fields, opts });
        },
      },
    );
    assert.equal(formReturn, "/api/previews/html");
    assert.equal(formCalls.length, 1);
    assert.equal(formCalls[0].opts.action, "/api/previews/html");
    assert.equal(formCalls[0].opts.target, "_blank");
    assert.equal(formCalls[0].fields._csrf, "csrf-token-preview");
    assert.equal(formCalls[0].fields.title, "手机预览报告");
    assert.equal(formCalls[0].fields.employeeId, "emp-1");
    assert.equal(formCalls[0].fields.taskId, "task-1");
    assert.equal(formCalls[0].fields.groupId, "grp-1");
    assert.match(formCalls[0].fields.html, /<meta name="viewport" content="width=device-width,initial-scale=1">/);
    assert.match(formCalls[0].fields.html, new RegExp(`src="/api/blobs/${ok}"`));

    await assert.rejects(
      () => previewHtml({ title: "被拦截", markdown: "内容" }, { open: () => null }),
      /拦截了预览窗口/,
    );

    let closedOnError = false;
    let errorWritten = "";
    const errorOrder: string[] = [];
    await assert.rejects(
      () => previewHtml(
        { title: "失败", markdown: "内容" },
        {
          open: (() => ({
            closed: false,
            document: {
              open() {},
              write(html: string) { errorWritten = html; errorOrder.push("write"); },
              close() {},
            },
            close() { closedOnError = true; errorOrder.push("close"); },
          })) as any,
          fetcher: (async () => new Response(JSON.stringify({ statusMessage: "无权限" }), { status: 403 })) as any,
        },
      ),
      /无权限/,
    );
    assert.equal(closedOnError, true, "closes blank preview tab when server publish fails");
    assert.match(errorWritten, /无权限/, "writes error text into preview tab before close in case mobile blocks win.close()");
    assert.equal(errorOrder.at(-2), "write");
    assert.equal(errorOrder.at(-1), "close");

    // Timeout aborts hanging fetch and surfaces timeout error instead of hanging forever.
    let timeoutWritten = "";
    await assert.rejects(
      () => previewHtml(
        { title: "超时", markdown: "内容" },
        {
          timeoutMs: 25,
          open: (() => ({
            closed: false,
            document: { open() {}, write(html: string) { timeoutWritten = html; }, close() {} },
            close() {},
          })) as any,
          fetcher: ((_u: string, init: any) => new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => {
              const err = Error("aborted");
              err.name = "AbortError";
              reject(err);
            });
          })) as any,
        },
      ),
      /超时/,
    );
    assert.match(timeoutWritten, /超时/);
  } finally {
    setPreviewCsrf("");
    URL.createObjectURL = origCreate;
  }
});

test("artifact export components expose HTML preview button wired to synchronous previewHtml", async () => {
  for (const file of ["web/src/StepOutput.vue", "web/src/TaskDetail.vue", "web/src/ChatMessage.vue"]) {
    const source = await readFile(file, "utf8");
    assert.match(source, /import\s*\{[^}]*\bpreviewHtml\b[^}]*\}\s*from\s*["']\.\/html-preview\.js["']/, `${file} should statically import previewHtml so first mobile tap preserves user gesture`);
    assert.match(source, /canPreviewHtml/, `${file} should guard preview button with canPreviewHtml`);
    const label = file.endsWith("TaskDetail.vue") ? "报告预览" : "HTML 预览";
    assert.match(source, new RegExp(`title="在新窗口打开 HTML 预览"[^>]*@click="runPreview"[^>]*>.*${label}`), `${file} should render an HTML preview button`);
  }
  const msgSource = await readFile("web/src/MessageText.vue", "utf8");
  assert.match(msgSource, /openImageFromEvent/, "MessageText should open lightbox on image click");
  const chatSource = await readFile("web/src/ChatMessage.vue", "utf8");
  assert.match(chatSource, /openImageFromEvent/, "ChatMessage should open lightbox on attached image click");
});

test("exported and previewed HTML embed responsive viewport and click-to-zoom image lightbox hidden on print", () => {
  const html = buildResultHtmlDocument({
    title: "带图报告",
    markdown: "![首屏](https://example.com/1.png)\n\n![次屏](https://example.com/2.png)",
    origin: "https://vega.test",
  });
  assert.match(html, /<meta name="viewport" content="width=device-width,initial-scale=1">/);
  assert.match(html, /@media \(max-width:640px\)/);
  assert.match(html, /\.markdown-body img\{cursor:zoom-in/);
  assert.match(html, /@media print\{[^\n]*\.img-lightbox\{display:none!important\}/);
  assert.match(html, /<script>\(function\(\)\{[\s\S]*img-lightbox[\s\S]*<\/script><\/body><\/html>$/);
});

test("in-page artifact images and exported/previewed HTML images open lightbox on click in Chrome", { skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 60000 }, async () => {
  const [{ createServer }, { default: vue }, image] = await Promise.all([
    import("vite"),
    import("@vitejs/plugin-vue"),
    readFile("web/public/avatars/zodiac/leo.webp"),
  ]);
  const dir = await mkdtemp(join(tmpdir(), "vega-lightbox-"));
  const url1 = "/api/blobs/blob-" + "1".repeat(32);
  const url2 = "/api/blobs/blob-" + "2".repeat(32);
  const task = {
    id: "lightbox-fixture",
    status: "done",
    createdAt: Date.now(),
    text: "生成验收截图报告",
    stepOutputs: [{ step: 1, label: "页面截图", text: `![步骤图A](${url1})\n\n![步骤图B](${url2})` }],
    result: `## 交付结果\n\n![结果图1](${url1})\n\n![结果图2](${url2})`,
  };
  let done = false, release: (() => void) | undefined;
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <div id="app"></div><iframe id="exported-frame" style="width:800px;height:600px"></iframe><pre id="result"></pre><img src="/__hold" hidden>
    <script>
      addEventListener('error', (e) => { document.querySelector('#result').textContent = JSON.stringify({ error: String(e.error?.stack || e.message || 'script error') }); void fetch('/__done'); }, true);
      addEventListener('unhandledrejection', (e) => { document.querySelector('#result').textContent = JSON.stringify({ error: String(e.reason?.stack || e.reason) }); void fetch('/__done'); });
    </script>
    <script type="module">
      import { createVaporApp, nextTick, reactive } from 'vue';
      import TaskDetail from '/src/TaskDetail.vue';
      import { buildResultHtmlDocument } from '/src/export-result.js';
      import '/src/style.css';
      const host = document.querySelector('#app');
      const task = reactive(${JSON.stringify(task)});
      createVaporApp(TaskDetail, { task, act: async () => true }).mount(host);
      try {
        await nextTick();
        const resultImgs = [...host.querySelectorAll('.result-box img')];
        await Promise.all(resultImgs.map((img) => { img.loading = 'eager'; return img.decode(); }));
        const out = {};

        // 1. Clicking an in-page rendered artifact image opens the lightbox
        resultImgs[0].click();
        const lb = document.querySelector('.vega-lightbox');
        const lbImg = lb?.querySelector('.vega-lightbox-img');
        out.inPageOpened = !!lb && !!lbImg && lbImg.getAttribute('src')?.endsWith(${JSON.stringify(url1)}) && lb.querySelector('.vega-lightbox-count')?.textContent === '1 / 2';
        lbImg?.click();
        out.inPageZoomed = !!lbImg?.classList.contains('zoomed');
        lb?.querySelector('.vega-lightbox-nav.next')?.click();
        out.inPageNext = lbImg?.getAttribute('src')?.endsWith(${JSON.stringify(url2)}) && lb?.querySelector('.vega-lightbox-count')?.textContent === '2 / 2';
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        out.inPageClosed = !document.querySelector('.vega-lightbox');

        // 2. Clicking HTML preview button synchronously submits a _blank POST form with CSRF + rendered HTML
        let submittedForm = null;
        const origSubmit = HTMLFormElement.prototype.submit;
        HTMLFormElement.prototype.submit = function () {
          const fields = Object.fromEntries([...this.querySelectorAll('input[name]')].map((el) => [el.name, el.value]));
          submittedForm = {
            method: this.method.toUpperCase(),
            action: this.getAttribute('action'),
            target: this.getAttribute('target'),
            rel: this.getAttribute('rel'),
            fields,
          };
        };
        host.querySelector('.result-preview')?.click();
        HTMLFormElement.prototype.submit = origSubmit;
        out.previewTriggered = !!submittedForm
          && submittedForm.method === 'POST'
          && submittedForm.action === '/api/previews/html'
          && submittedForm.target === '_blank'
          && submittedForm.rel === 'noopener'
          && submittedForm.fields.taskId === 'lightbox-fixture'
          && submittedForm.fields.html?.includes('<meta name="viewport" content="width=device-width,initial-scale=1">');

        // 3. Exported / previewed HTML lightbox works inside the standalone HTML document
        const dataUri = 'data:image/webp;base64,' + ${JSON.stringify(image.toString("base64"))};
        const images = new Map([[${JSON.stringify(url1)}, dataUri], [${JSON.stringify(url2)}, dataUri]]);
        const docHtml = buildResultHtmlDocument({ title: '交付报告', request: task.text, markdown: task.result, images });
        const frame = document.querySelector('#exported-frame');
        const loaded = new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }));
        frame.srcdoc = docHtml;
        await loaded;
        const fdoc = frame.contentDocument;
        const fImgs = [...fdoc.querySelectorAll('.markdown-body img')];
        fImgs[0].click();
        const flb = fdoc.querySelector('.img-lightbox');
        const flbImg = flb?.querySelector('.img-lightbox-img');
        out.exportOpened = !!flb && !flb.hidden && flbImg?.src === dataUri && flb.querySelector('.img-lightbox-count')?.textContent === '1 / 2';
        flbImg?.click();
        out.exportZoomed = !!flbImg?.classList.contains('zoomed');
        flb?.querySelector('.img-lightbox-nav.next')?.click();
        out.exportNext = flb?.querySelector('.img-lightbox-count')?.textContent === '2 / 2' && flb?.querySelector('.img-lightbox-caption')?.textContent === '结果图2';
        fdoc.dispatchEvent(new frame.contentWindow.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        out.exportClosed = !!flb?.hidden;

        document.querySelector('#result').textContent = JSON.stringify(out);
      } catch (error) {
        document.querySelector('#result').textContent = JSON.stringify({ error: String(error?.stack || error) });
      } finally {
        void fetch('/__done');
      }
    </script>`;
  const server = await createServer({
    configFile: false,
    root: "web",
    cacheDir: join(dir, "vite-cache"),
    logLevel: "error",
    plugins: [vue(), {
      name: "lightbox-fixture",
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (req.url === "/__hold") {
            const finish = () => {
              res.setHeader("Content-Type", "image/gif");
              res.end(Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64"));
            };
            if (done) finish(); else release = finish;
            return;
          }
          if (req.url === "/__done") {
            done = true;
            release?.();
            res.end("ok");
            return;
          }
          if (req.url === "/api/previews/html" && req.method === "POST") {
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ id: "hp-" + "a".repeat(32), url: "/preview/html/hp-" + "a".repeat(32) }));
            return;
          }
          if (req.url === url1 || req.url === url2) {
            res.setHeader("Content-Type", "image/webp");
            res.end(image);
            return;
          }
          if (req.url !== "/lightbox-fixture.html") { next(); return; }
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(await server.transformIndexHtml(req.url, html));
        });
      },
    }],
    server: { host: "127.0.0.1", port: 0 },
  });
  const profileDir = join(dir, "profile");
  try {
    await server.listen();
    const address = server.httpServer!.address() as { port: number };
    const { stdout } = await promisify(execFile)(process.env.VEGA_CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe", [
      "--headless=new", "--no-first-run", "--no-default-browser-check", "--no-sandbox", "--disable-gpu",
      "--user-data-dir=" + profileDir, "--virtual-time-budget=12000", "--dump-dom", `http://127.0.0.1:${address.port}/lightbox-fixture.html`,
    ], { encoding: "utf8", timeout: 40000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
    const match = stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/);
    assert(match?.[1], "fixture must render and report results");
    const result = JSON.parse(match[1]);
    assert(!result.error, result.error);
    for (const key of [
      "inPageOpened",
      "inPageZoomed",
      "inPageNext",
      "inPageClosed",
      "previewTriggered",
      "exportOpened",
      "exportZoomed",
      "exportNext",
      "exportClosed",
    ]) {
      assert.equal(result[key], true, `${key} failed: ${JSON.stringify(result)}`);
    }
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("exportResult is statically imported to avoid stale dynamic-chunk failures and chunk recovery reloads once cleanly", async () => {
  for (const file of ["web/src/StepOutput.vue", "web/src/TaskDetail.vue", "web/src/ChatMessage.vue"]) {
    const source = await readFile(file, "utf8");
    assert.match(
      source,
      /import\s*\{[^}]*\bexportResult\b[^}]*\}\s*from\s*["']\.\/export-result\.js["']/,
      `${file} should statically import exportResult so exports never fail on stale dynamic chunk hashes`,
    );
    assert.doesNotMatch(source, /import\(["']\.\/export-result\.js["']\)/, `${file} must not dynamically import export-result.js`);
  }
  const exportSource = await readFile("web/src/export-result.js", "utf8");
  assert.match(exportSource, /withSuppressedChunkReload\(/, "optional fflate import should suppress full-page reload and fall back to zipStoreSync");
  const mainSource = await readFile("web/src/main.js", "utf8");
  assert.match(mainSource, /initChunkRecovery\(\)/, "main.js should register global Vite preload/chunk recovery");

  const {
    formatChunkLoadError,
    initChunkRecovery,
    isChunkLoadError,
    tryReloadForChunkError,
    withSuppressedChunkReload,
  } = await import("../web/src/chunk-recovery.js");

  assert.equal(isChunkLoadError(new TypeError("Failed to fetch dynamically imported module: https://example.com/vega/assets/export-result-B9mWe5w7.js")), true);
  assert.equal(isChunkLoadError(new Error("Importing a module script failed.")), true);
  assert.equal(isChunkLoadError(new Error("Unable to preload CSS for /assets/View-abc.css")), true);
  assert.equal(isChunkLoadError(new Error("普通业务报错")), false);
  assert.match(formatChunkLoadError(new TypeError("Failed to fetch dynamically imported module: https://x/a.js")), /请刷新页面后重试/);
  assert.equal(formatChunkLoadError(new Error("权限不足")), "权限不足");

  // Loop-safe one-shot reload with cooldown
  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, v); },
  };
  let reloads = 0;
  let now = 100_000;
  const opts = { storage, reload: () => { reloads++; }, now: () => now, cooldownMs: 15_000 };
  assert.equal(tryReloadForChunkError(opts), true);
  assert.equal(reloads, 1);
  // Rapid retry inside cooldown must NOT loop-reload
  now += 2_000;
  assert.equal(tryReloadForChunkError(opts), false);
  assert.equal(reloads, 1);
  // After cooldown passes, another stale-chunk error can reload again
  now += 20_000;
  assert.equal(tryReloadForChunkError(opts), true);
  assert.equal(reloads, 2);

  // initChunkRecovery handles vite:preloadError, and respects withSuppressedChunkReload
  const listeners = new Map<string, Set<(ev: any) => void>>();
  const fakeTarget = {
    addEventListener(type: string, fn: (ev: any) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (ev: any) => void) {
      listeners.get(type)?.delete(fn);
    },
  };
  const dispatch = (type: string, ev: any) => {
    for (const fn of listeners.get(type) || []) fn(ev);
  };
  now += 20_000;
  const dispose = initChunkRecovery(fakeTarget, opts);
  try {
    // During suppressed optional import (e.g. fflate), must neither reload nor preventDefault
    let preventedDuringSuppress = false;
    await withSuppressedChunkReload(async () => {
      dispatch("vite:preloadError", { preventDefault: () => { preventedDuringSuppress = true; } });
    });
    assert.equal(preventedDuringSuppress, false);
    assert.equal(reloads, 2);

    // Normal vite:preloadError reloads once and calls preventDefault()
    let preventedNormal = false;
    dispatch("vite:preloadError", { preventDefault: () => { preventedNormal = true; } });
    assert.equal(preventedNormal, true);
    assert.equal(reloads, 3);
  } finally {
    dispose();
  }
});
