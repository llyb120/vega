import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import vue from "@vitejs/plugin-vue";
import { createApp as createH3App, toNodeListener } from "h3";
import { createServer } from "vite";
import { createShutdownLifecycle, initialize } from "../server/core/application";
import { dialogRow } from "../server/core/bot-sharing";
import { Catalog } from "../server/core/catalog";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { HeadlessBrowser } from "../server/core/headless";
import { sleep } from "../server/core/util";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";

test("dialogRow preserves read-only Markdown, media and step-output metadata while stripping private paths and write tokens", () => {
  const rows = dialogRow({
    seq: 42,
    at: 1700000000000,
    role: "assistant",
    text: "前置摘录**已交付**\n\n## 结论\n\n- 已完成",
    excerptLength: 4,
    delivery: true,
    deliveryQuality: "partial",
    conclusion: "success",
    topicTaskId: "task-1",
    thinking: "internal reasoning",
    model: "secret-model",
    decisionSeq: 3,
    taskNoticeId: "notice-3",
    interimVersion: "iv-1",
    quickActions: [{ label: "继续执行", command: "continue" }],
    calls: [{ id: "c1", name: "bash", arguments: { cmd: "pwd" } }],
    quote: { seq: 10, role: "user", text: "请检查图片", taskId: "task-1", author: { kind: "user", id: "u1", name: "alice" } },
    taskRefs: [{ id: "task-0", title: "前置任务", status: "done", chainSeq: 1 }],
    tasks: [{ id: "task-1", title: "检查任务", status: "done" }],
    images: [
      { mime: "image/webp", path: "/secret/disk/shot.webp", url: "/api/files/employees/e1/task-1/shot.webp" },
      { mime: "image/png", path: "/secret/disk/b.png", blobId: "blob-" + "a".repeat(32) },
      { mime: "image/gif", data: "R0lGODlhAQABAAAAACw=" },
    ],
    files: [{ name: "report.pdf", mime: "application/pdf", size: 4096, path: "/secret/disk/report.pdf", url: "/api/files/employees/e1/task-1/report.pdf" }],
    preview: { id: "pv-1", title: "看板预览", entry: "index.html", url: "/preview/pv-1/", fileCount: 2, totalBytes: 1024, createdAt: 1700000000000 },
    stepOutput: {
      step: 2,
      label: "数据校验",
      text: "### 校验结果\n\n| 指标 | 值 |\n| --- | --- |\n| 通过率 | 100% |",
      files: [{ name: "step.csv", mime: "text/csv", size: 128, path: "/secret/disk/step.csv", url: "/api/files/employees/e1/task-1/step.csv" }],
    },
  } as any, "旧项目");

  assert.equal(rows.length, 1);
  const out = rows[0]!;
  const serialized = JSON.stringify(out);
  assert.equal(serialized.includes("/secret/disk"), false);
  assert.equal(serialized.includes("internal reasoning"), false);
  assert.equal(serialized.includes("secret-model"), false);
  assert.equal("decisionSeq" in out || "taskNoticeId" in out || "interimVersion" in out || "quickActions" in out, false);
  assert.equal(out.delivery, true);
  assert.equal(out.deliveryQuality, "partial");
  assert.equal(out.excerptLength, 4);
  assert.equal(out.topicTaskId, "task-1");
  assert.deepEqual(out.images, [
    { url: "/api/files/employees/e1/task-1/shot.webp", mime: "image/webp" },
    { blobId: "blob-" + "a".repeat(32), mime: "image/png" },
    { mime: "image/gif", data: "R0lGODlhAQABAAAAACw=" },
  ]);
  assert.deepEqual(out.files, [{ name: "report.pdf", url: "/api/files/employees/e1/task-1/report.pdf", size: 4096, mime: "application/pdf" }]);
  assert.deepEqual(out.tasks, [{ id: "task-1", title: "检查任务", status: "done" }]);
  assert.equal(out.preview?.url, "/preview/pv-1/");
  assert.equal(typeof out.stepOutput, "object");
  if (typeof out.stepOutput === "object") {
    assert.equal(out.stepOutput.step, 2);
    assert.equal(out.stepOutput.label, "数据校验");
    assert.deepEqual(out.stepOutput.files, [{ name: "step.csv", url: "/api/files/employees/e1/task-1/step.csv", size: 128, mime: "text/csv" }]);
  }
});

test("BotExperience reuses ChatMessage Markdown, image lightbox, FileCard and StepOutput while remaining strictly read-only", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 60000,
}, async () => {
  const root = process.cwd(), temp = join(root, ".tmp");
  await mkdir(temp, { recursive: true });
  const dir = await mkdtemp(join(temp, "bot-exp-ro-"));
  const server = await createServer({
    configFile: false, root, plugins: [vue()], logLevel: "error",
    server: { host: "127.0.0.1", port: 0, watch: null },
  });
  try {
    await writeFile(join(dir, "index.html"), `<!doctype html><meta charset="utf-8">
      <div id="fixture" style="width:320px;height:560px;overflow:auto"></div>
      <pre id="result">pending</pre><script type="module" src="./fixture.js"></script>`);
    await writeFile(join(dir, "fixture.js"), `
      import { createApp, h, nextTick, vaporInteropPlugin } from 'vue';
      import BotExperience from '/web/src/BotExperience.vue';
      import '/web/src/style.css';
      const root = document.querySelector('#fixture'), result = document.querySelector('#result');
      const fixture = (component, props) => createApp({ render: () => h(component, props) }).use(vaporInteropPlugin);
      const check = (v, why) => { if (!v) throw Error(why); };
      const settle = async () => { await new Promise(r => setTimeout(r, 0)); await nextTick(); };
      const find = (s, el = root) => el.querySelector(s);
      const input = (el, value) => { el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); };
      const change = (el, value) => { el.value = value; el.dispatchEvent(new Event('change', { bubbles: true })); };
      const users = Array.from({ length: 4 }, (_, i) => ({
        id: String(i), username: 'member-' + i, role: 'operator', access: 'use',
      }));
      try {
        // 1. Paging, member switching, reading-position stability and legacy mode
        let stale, last;
        const message = (text, origin) => ({ text, role: 'user', files: [], seq: 1, at: 1000, origin });
        const history = fixture(BotExperience, { employeeId: 'b', name: 'bot', api: async path => {
          if (!path.includes('?')) return { users };
          last = new URLSearchParams(path.split('?')[1]);
          if (last.get('userId') === '0') return new Promise(r => { stale = r; });
          if (last.get('q')) return { messages: [], total: 0 };
          if (last.get('offset') === '12') return { messages: [message('same', 'first'), message('same', 'second')], total: 14 };
          return { messages: Array.from({ length: 12 }, (_, i) => message('recent-' + i, '')), total: 14 };
        }});
        history.mount(root);
        await settle();
        change(find('select'), '2');
        await settle();
        stale({ messages: [message('wrong-member', '')], total: 1 });
        await settle();
        check(!root.textContent.includes('wrong-member') && root.textContent.includes('recent-11'), 'late response cannot replace a different conversation');
        const log = find('.chat-log'), anchor = find('article');
        log.scrollTop = 0;
        const top = anchor.getBoundingClientRect().top;
        input(find('form input[type=search]'), 'draft');
        find('.earlier').click();
        await settle();
        check(last.get('q') === '' && log.querySelectorAll('article').length === 14, 'preserve query and both source groups');
        check(anchor.isConnected && Math.abs(anchor.getBoundingClientRect().top - top) <= 1, 'older messages preserve reading position');
        change(find('input[type=date]'), '2026-12-23');
        await settle();
        check(last.get('q') === 'draft' && last.has('from') && last.has('to') && !find('article'), 'combined search and date filter');
        check(root.scrollWidth === root.clientWidth && find('form').scrollWidth === find('form').clientWidth, 'narrow filters overflow');
        history.unmount();

        let request;
        const legacy = fixture(BotExperience, { employeeId: 'b', legacy: true, name: 'bot', api: async path => {
          request = path;
          return { messages: [message('my history', 'group')], total: 1 };
        }});
        legacy.mount(root);
        await settle();
        check(request.startsWith('/employees/b/legacy?') && !find('select') && find('article').textContent.includes('my history'), 'personal history stays separate');
        legacy.unmount();

        // 2. Rich Markdown, inline & attached images, lightbox, FileCard, PreviewCard, StepOutput, and strict read-only checks
        const pixelGif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
        const shotName = 'a'.repeat(32) + '.webp';
        const tick = String.fromCharCode(96), fence = tick.repeat(3);
        const longCode = Array.from({ length: 20 }, (_, idx) => 'const line' + idx + ' = ' + idx + ';').join('\\n');
        const richMessages = [
          {
            seq: 1, at: 1700000000000, role: 'user', origin: '旧项目',
            text: '请帮我核对这张图和附件',
            quote: { seq: 9, role: 'assistant', text: '上一条回复' },
            taskRefs: [{ id: 't0', title: '关联前置任务', status: 'done' }],
            images: [{ url: pixelGif, mime: 'image/gif' }],
            files: [{ name: 'spec.pdf', url: '/api/files/employees/b/s1/spec.pdf', size: 2048, mime: 'application/pdf' }],
            sendStatus: 'failed', sendError: '网络超时',
          },
          {
            seq: 2, at: 1700000060000, role: 'assistant', origin: '旧项目',
            delivery: true, deliveryQuality: 'full', topicTaskId: 'task-99',
            tasks: [{ id: 'task-99', title: '核对架构图', status: 'done' }],
            preview: { id: 'pv-1', title: '预览站点', entry: 'index.html', url: '/preview/pv-1/', fileCount: 3, totalBytes: 4096, createdAt: 1700000060000 },
            quickActions: [{ label: '继续追问', command: 'follow' }],
            decisionSeq: 1, taskNoticeId: 'n1', interimVersion: 'v1',
            groupChoice: { requesterId: '0', bodyEnd: 10, options: [{ key: 'A', label: '选项A' }] },
            text: '## 核对结论\\n\\n- 列表项 **加粗** 与 ' + tick + '行内代码' + tick + '\\n- [参考链接](https://example.com/docs)\\n\\n| 模块 | 结果 |\\n| --- | --- |\\n| 经历页 | 已对齐 |\\n\\n![内联图](' + pixelGif + ')\\n\\n![](' + shotName + ')\\n\\n' + fence + 'js\\n' + longCode + '\\n' + fence,
          },
          {
            seq: 3, at: 1700000120000, role: 'assistant',
            stepOutput: {
              step: 2, label: '阶段校验产物',
              text: '### 阶段小结\\n\\n1. 第一步通过',
              files: [{ name: 'step.csv', url: '/api/files/employees/b/task-99/step.csv', size: 512, mime: 'text/csv' }],
            },
          },
          {
            seq: 4, at: 1700000180000, role: 'assistant',
            delivery: true,
            text: '**部分交付**\\n\\n| 历史项 | 状态 |\\n| --- | --- |\\n| 旧版交付报告 | 保留完整表格 |',
          },
        ];
        const rich = fixture(BotExperience, {
          employeeId: 'b', name: 'bot',
          api: async (path) => (!path.includes('?') ? { users: [users[0]] } : { messages: richMessages, total: richMessages.length }),
        });
        rich.mount(root);
        await settle();
        const richLog = find('.chat-log');
        check(!!find('.chat-receipt.partial', richLog) && find('.chat-receipt.partial', richLog).textContent.includes('部分交付'), 'renders delivery receipt header');
        check(!!find('.markdown-body h2', richLog) && find('.markdown-body h2', richLog).textContent === '核对结论', 'renders Markdown headings');
        check(!!find('.markdown-body ul li strong', richLog) && !!find('.markdown-body code', richLog), 'renders Markdown lists, emphasis and inline code');
        check(!!find('.markdown-table table', richLog), 'renders Markdown tables');
        check(!!find('details.code-fold .code-block pre code', richLog), 'renders collapsible fenced code blocks');
        const extLink = find('.markdown-body a[href="https://example.com/docs"]', richLog);
        check(!!extLink && extLink.getAttribute('target') === '_blank', 'renders safe external Markdown links');
        const imgs = [...richLog.querySelectorAll('.chat-bubble img')];
        check(imgs.length === 3, 'renders attached image, inline Markdown image and task-scoped screenshot image');
        check(imgs.some((img) => img.getAttribute('src') === '/api/files/employees/b/task-99/' + shotName), 'resolves bare task screenshot via archiveBase');
        const fileCard = find('a.file-card', richLog);
        check(!!fileCard && fileCard.textContent.includes('spec.pdf') && fileCard.textContent.includes('2.0 KB'), 'renders FileCard with formatted size');
        const previewCard = find('a.preview-card', richLog);
        check(!!previewCard && previewCard.textContent.includes('预览站点'), 'renders PreviewCard');
        const stepDetails = find('.step-output details', richLog);
        check(!!stepDetails && !find('.step-output-export', richLog), 'renders StepOutput without write/export toolbar');
        stepDetails.open = true;
        stepDetails.dispatchEvent(new Event('toggle'));
        await settle();
        check(!!find('.step-output .markdown-body h3', richLog), 'renders Markdown inside expanded StepOutput');
        // Click attached image -> opens read-only lightbox without annotation action
        imgs[0].click();
        await settle();
        const lightbox = document.querySelector('.vega-lightbox');
        check(!!lightbox && !lightbox.querySelector('.vega-lightbox-annotate'), 'opens read-only image lightbox without annotate button');
        lightbox.querySelector('.vega-lightbox-close').click();
        await settle();
        check(!document.querySelector('.vega-lightbox'), 'closes image lightbox');
        // Strict read-only checks: no write, mutation, retry, choice, export or dead navigation buttons
        const buttonLabels = [...richLog.querySelectorAll('button')].map((b) => (b.getAttribute('aria-label') || b.textContent || '').trim());
        for (const forbidden of ['重新编辑', '引用', '回复', '记住', '重发', '批注', 'HTML 预览', '导出完整结果', '继续追问', '选项A', '人工审核']) {
          check(!buttonLabels.some((label) => label.includes(forbidden)), 'must not render write/action button: ' + forbidden);
        }
        check(!find('button.chat-quote, button.chat-task-ref, button.chat-task-link, .chat-decision, .chat-quick-action, .chat-export', richLog),
          'quote, task refs and task links render as static read-only elements');
        check(root.scrollWidth === root.clientWidth, 'rich messages do not overflow narrow container');
        rich.unmount();

        result.textContent = 'ok';
      } catch (e) { result.textContent = e.stack || String(e); }
    `);
    await server.listen();
    const address = server.httpServer!.address();
    assert(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/.tmp/${basename(dir)}/index.html`;
    const { stdout } = await promisify(execFile)(process.env.VEGA_CHROME_PATH || "google-chrome",
      ["--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--user-data-dir=" + join(dir, "profile"),
        "--window-size=360,900", "--virtual-time-budget=10000", "--dump-dom", url],
      { timeout: 45000, maxBuffer: 4 << 20, windowsHide: true });
    const report = stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
    assert.equal(report, "ok", report || "no result from browser");
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("live HTTP end-to-end: shared member DM uploaded images and Markdown replies render identically in owner BotExperience with real /api/files auth and zero write controls", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 60000,
}, async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "vega-exp-live-"));
  const root = process.cwd(), temp = join(root, ".tmp");
  await mkdir(temp, { recursive: true });
  const pageDir = await mkdtemp(join(temp, "bot-exp-live-"));
  const h3App = createH3App().use(authMiddleware).use("/api", apiHandler);
  const apiServer = createHttpServer(toNodeListener(h3App));
  await new Promise<void>((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  const apiOrigin = "http://127.0.0.1:" + (apiServer.address() as AddressInfo).port;
  const setupToken = "fictional-exp-live-token";
  const env: Record<string, string> = {
    DB_TYPE: "sqlite", VEGA_DB: join(dataDir, "test.db"), VEGA_TOKEN: setupToken,
    VEGA_WORKSPACE_ROOT: dataDir, VEGA_PUBLIC_URL: apiOrigin, VEGA_CLOUD_ISOLATION: "0",
  };
  const prevEnv = new Map(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  let shutdown: (() => Promise<void>) | undefined;
  let viteServer: Awaited<ReturnType<typeof createServer>> | undefined;
  t.after(async () => {
    await viteServer?.close();
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    await shutdown?.();
    for (const [k, v] of prevEnv) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await rm(pageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  t.mock.method(Catalog.prototype, "modelMetadata", async () => ({ data: {}, at: Date.now() }));
  t.mock.method(ChromeBridge.prototype, "start", async () => {});
  t.mock.method(HeadlessBrowser.prototype, "start", async () => {});

  const instance = await initialize("", "");
  const { engine, store } = instance;
  engine.employee.closed = true;
  shutdown = createShutdownLifecycle(instance, { disabled: true }).closeAll;
  await store.put("config", {
    scenes: { lightweight: ["fixture/model"] },
    provider: {
      fixture: {
        api: "openai-completions",
        baseURL: apiOrigin,
        models: { model: { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } } },
      },
    },
  });

  let cookie = "", csrf = "";
  const callApi = async (path: string, method = "GET", body?: object, expected = 200) => {
    const headers: Record<string, string> = { Origin: apiOrigin };
    if (cookie) headers.Cookie = cookie;
    if (csrf) headers["X-CSRF-Token"] = csrf;
    if (body) headers["Content-Type"] = "application/json";
    const res = await fetch(apiOrigin + "/api" + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const json = await res.json() as any;
    assert.equal(res.status, expected, `${method} ${path} -> ${JSON.stringify(json)}`);
    if (path === "/auth/setup" || path === "/auth/login") {
      cookie = res.headers.get("set-cookie")!.split(";")[0]!;
      csrf = json.csrfToken;
    }
    return json;
  };

  const password = "fixture-password-0123";
  await callApi("/auth/setup", "POST", { setupToken, username: "owner", password });
  const ownerCookie = cookie, ownerCsrf = csrf;
  const bot = await callApi("/employees", "POST", { name: "山茶", cwd: dataDir });
  const alice = await instance.auth.add({ username: "alice", role: "operator", password });
  await callApi(`/employees/${bot.id}/sharing`, "POST", { userId: alice.id, access: "use", settings: false });

  // Alice logs in and sends a DM with a real PNG attachment + text file attachment
  cookie = ""; csrf = "";
  await callApi("/auth/login", "POST", { username: "alice", password });
  const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const fileBase64 = Buffer.from("hello experience").toString("base64");
  let uploadedImgUrl = "";
  engine.providers.chat = async () => ({
    role: "assistant",
    text: `### 巡检结论\n\n- **图片已接收**\n- \`状态正常\`\n\n| 检查项 | 结果 |\n| --- | --- |\n| 图片渲染 | 通过 |\n\n![回传截图](${uploadedImgUrl})\n\n\`\`\`ts\nconst ok = true;\n\`\`\``,
  });
  await callApi(`/employees/${bot.id}/messages`, "POST", {
    text: "请查看这张截图和说明文件",
    images: [{ mime: "image/png", data: pngBase64 }],
    files: [{ name: "notes.txt", mime: "text/plain", data: fileBase64 }],
    clientMessageId: "alice-live-msg-1",
  });
  // Read Alice's stored image URL from her DM so the assistant Markdown reply also embeds an authenticated /api/files/... image
  const dmBefore = await callApi(`/employees/${bot.id}/chat`);
  const userRow = dmBefore.messages.find((m: any) => m.role === "user");
  assert.ok(userRow?.images?.[0]?.url, "Alice DM stored pure-file image URL");
  uploadedImgUrl = userRow.images[0].url;
  for (let i = 0; i < 300 && engine.active.size; i++) await sleep(10);
  // Send a second turn so the assistant reply embeds the real /api/files/... URL in Markdown
  await callApi(`/employees/${bot.id}/messages`, "POST", {
    text: "请按 Markdown 输出完整巡检表",
    clientMessageId: "alice-live-msg-2",
  });
  for (let i = 0; i < 300 && engine.active.size; i++) await sleep(10);
  const aliceDm = await callApi(`/employees/${bot.id}/chat`);

  // Switch back to owner and verify /experience HTTP payload + real Chrome rendering via same-origin proxy
  cookie = ownerCookie; csrf = ownerCsrf;
  const expData = await callApi(`/employees/${bot.id}/experience?userId=${alice.id}`);
  assert.equal(expData.total >= 3, true);
  assert.equal(expData.messages.some((m: any) => m.images?.[0]?.url === uploadedImgUrl), true);
  assert.equal(expData.messages.some((m: any) => m.files?.[0]?.name === "notes.txt" && m.files?.[0]?.size === 16), true);

  viteServer = await createServer({
    configFile: false, root, plugins: [vue()], logLevel: "error",
    server: {
      host: "127.0.0.1", port: 0, watch: null,
      proxy: {
        "/api": {
          target: apiOrigin,
          configure: (proxy) => {
            proxy.on("proxyReq", (proxyReq) => {
              proxyReq.setHeader("Cookie", ownerCookie);
              proxyReq.setHeader("Origin", apiOrigin);
            });
          },
        },
      },
    },
  });
  await viteServer.listen();
  const viteAddr = viteServer.httpServer!.address() as AddressInfo;

  await writeFile(join(pageDir, "index.html"), `<!doctype html><meta charset="utf-8">
    <div id="dm" style="width:720px"></div>
    <div id="exp" style="width:920px;height:640px"></div>
    <pre id="result">pending</pre><script type="module" src="./live.js"></script>`);
  await writeFile(join(pageDir, "live.js"), `
    import { createApp, h, nextTick, vaporInteropPlugin } from 'vue';
    import ChatMessage from '/web/src/ChatMessage.vue';
    import BotExperience from '/web/src/BotExperience.vue';
    import '/web/src/style.css';
    const dmRoot = document.querySelector('#dm'), expRoot = document.querySelector('#exp'), result = document.querySelector('#result');
    const check = (v, why) => { if (!v) throw Error(why); };
    const wait = async (fn, ms = 8000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (await fn()) return;
        await new Promise((r) => setTimeout(r, 40));
        await nextTick();
      }
      throw Error('Timed out waiting for condition');
    };
    const dmMessages = ${JSON.stringify(aliceDm.messages)};
    try {
      const api = async (path) => {
        const r = await fetch('/api' + path, { credentials: 'same-origin' });
        if (!r.ok) throw Error('HTTP ' + r.status);
        return r.json();
      };
      // Mount private chat messages (EmployeeChat's ChatMessage list) alongside owner's BotExperience
      const dmApp = createApp({
        render: () => h('div', dmMessages.filter((m) => !m.notice).map((m) => h(ChatMessage, {
          key: m.seq, message: m, employeeId: ${JSON.stringify(bot.id)}, name: '山茶', quotable: true,
        }))),
      }).use(vaporInteropPlugin);
      const expApp = createApp({
        render: () => h(BotExperience, { api, employeeId: ${JSON.stringify(bot.id)}, name: '山茶' }),
      }).use(vaporInteropPlugin);
      dmApp.mount(dmRoot);
      expApp.mount(expRoot);

      await wait(() => expRoot.querySelectorAll('.chat-message').length >= 4);
      // Wait for real /api/files/... images in BotExperience to decode over authenticated HTTP
      const expImgs = [...expRoot.querySelectorAll('.chat-bubble img')];
      check(expImgs.length >= 2, 'BotExperience renders both attached image and inline Markdown image');
      for (const img of expImgs) img.loading = 'eager';
      await wait(() => expImgs.every((img) => img.complete && img.naturalWidth === 1));

      // Verify Markdown parity with private chat
      const dmMd = dmRoot.querySelectorAll('.markdown-body');
      const expMd = expRoot.querySelectorAll('.markdown-body');
      check(dmMd.length === expMd.length && expMd.length >= 1, 'same count of rendered Markdown assistant bodies as private chat');
      const lastDm = dmMd[dmMd.length - 1], lastExp = expMd[expMd.length - 1];
      check(lastExp.querySelector('h3')?.textContent === '巡检结论' && lastDm.querySelector('h3')?.textContent === '巡检结论', 'matching h3 heading');
      check(!!lastExp.querySelector('table') && !!lastDm.querySelector('table'), 'matching Markdown table');
      check(!!lastExp.querySelector('.code-block pre code') && !!lastDm.querySelector('.code-block pre code'), 'matching fenced code block');
      check(!!expRoot.querySelector('a.file-card') && expRoot.querySelector('a.file-card').textContent.includes('notes.txt'), 'matching FileCard');

      // Verify private chat has write controls (quote/refill) while BotExperience has zero write controls or composer
      check(dmRoot.querySelectorAll('button.chat-reply').length > expRoot.querySelectorAll('button.chat-reply').length, 'private chat shows quote/refill buttons while experience only keeps read-only copy');
      check(!expRoot.querySelector('textarea'), 'BotExperience has no message composer textarea');
      const expButtons = [...expRoot.querySelectorAll('.chat-log button')].map((b) => (b.getAttribute('aria-label') || b.textContent || '').trim());
      check(expButtons.every((label) => label === '复制消息' || label === '复制' || label.includes('查看更早')), 'only read-only copy / code-copy / load-earlier buttons exist in experience chat-log: ' + JSON.stringify(expButtons));

      result.textContent = 'ok';
    } catch (e) {
      result.textContent = e.stack || String(e);
    }
  `);

  const liveUrl = `http://127.0.0.1:${viteAddr.port}/.tmp/${basename(pageDir)}/index.html`;
  const { stdout } = await promisify(execFile)(process.env.VEGA_CHROME_PATH || "google-chrome",
    ["--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--user-data-dir=" + join(pageDir, "profile"),
      "--window-size=1024,900", "--virtual-time-budget=12000", "--dump-dom", liveUrl],
    { timeout: 45000, maxBuffer: 4 << 20, windowsHide: true });
  const report = stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
  assert.equal(report, "ok", report || "no result from live browser");
});
