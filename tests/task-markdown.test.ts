import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const fields = [
  "task.text",
  "draft?.reviewMessage || task.waiting",
  "task.progress.at(-1).text",
  "item.text",
  "task.checkpoint",
  "activeChildCheckpoint",
  "task.handoffState?.error || task.handoffState.note",
];

test("task descriptions, requests and progress use the shared Markdown renderer", async () => {
  const source = await readFile("web/src/TaskDetail.vue", "utf8");
  for (const field of fields)
    assert(source.includes(`:text="${field}"`), `${field} must render Markdown and images, not plain interpolation`);
  assert.match(source, /<MessageText :text="task\.partialReviewRequired \? [^"]+ : task\.approval"/);
  const history = await readFile("web/src/RequirementHistory.vue", "utf8");
  assert(history.includes('<MessageText :text="snapshot[field[0]]"'), "understanding fields support structured Markdown");
  assert(source.includes('<MessageText class="caveat-item" :text="item"'), "partial-delivery caveats must render Markdown");
  assert(!source.includes("<h2>{{ task.text }}</h2>"), "the whole description must not inherit heading weight");
  const output = await readFile("web/src/StepOutput.vue", "utf8");
  assert(output.includes(':text="output.text"'), "step output uses the same safe Markdown renderer");
  const schedule = await readFile("web/src/EmployeeSchedule.vue", "utf8");
  assert(schedule.includes(':text="item.activeRunCheckpoint"'), "schedule agenda checkpoint must render Markdown");
  const timeline = await readFile("web/src/ConversationTimeline.vue", "utf8");
  assert(timeline.includes("formatSessionConclusionMarkdown"), "session timeline formats dense conclusion blocks");
});

test("task Markdown and archived images render inside desktop and narrow detail panes", { skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 60000 }, async () => {
  const [{ createServer }, { default: vue }, image] = await Promise.all([
    import("vite"), import("@vitejs/plugin-vue"), readFile("web/public/avatars/zodiac/leo.webp"),
  ]);
  const url = "/api/blobs/blob-" + "1".repeat(32);
  const task = {
    id: "markdown-fixture", status: "waiting", createdAt: Date.now(),
    requirementHistory: [{ version: 1, at: Date.now(), goal: "核对详情", acceptance: "- **页面** 打开后可读" }],
    text: `# 修复图片显示\n\n正文 **重点** 与 \`/api/blobs/示例\`。\n\n1. 检查 Markdown\n2. 检查图片\n\n证据截图：Bing 结果页 ${url}；新标签验证页 ${url}。`,
    waiting: `**补充信息**\n![补充截图](${url})`,
    approval: `**确认操作**\n![确认截图](${url})`,
    progress: [{ text: `**历史进展**\n![历史截图](${url})` }, { text: `**当前进展**\n![最新截图](${url})` }],
    stepOutputs: [{ step: 1, label: "设计测试用例", text: `**步骤产物**\n\n1. 正常场景\n2. 边界场景\n\n![步骤截图](${url})` }],
    result: `**验证结果**\n![结果截图](${url})`,
    checkpoint: `**恢复点摘要**，检查 \`curl -s "http://example.test/?t=1"\` 与 \`?t=时间戳\`\n![恢复截图](${url})`,
    handoffState: { note: '**交接还原点**：核对 `git status` 与工作区文件' },
    caveats: ['**移动端** `checkout` 流程尚未实测'],
  };
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <div id="app"></div><div id="group-app"></div><div id="chat-app"></div><div id="legacy-app"></div><pre id="result"></pre>
    <script type="module">
      import { createApp, createVaporApp, h, nextTick, reactive, vaporInteropPlugin } from 'vue';
      import TaskDetail from '/src/TaskDetail.vue';
      import GroupWork from '/src/GroupWork.vue';
      import ChatMessage from '/src/ChatMessage.vue';
      import '/src/style.css';
      const task = reactive(${JSON.stringify(task)}), host = document.querySelector('#app');
      createVaporApp(TaskDetail, { task, act: async () => true }).mount(host);
      try {
        document.querySelectorAll('details').forEach(element => { element.open = true; element.dispatchEvent(new Event('toggle')); });
        document.querySelectorAll('.step-toggle-body[aria-expanded="false"]').forEach(btn => btn.click());
        await nextTick();
        const images = [...host.querySelectorAll('img')];
        await Promise.all(images.map(image => { image.loading = 'eager'; return image.decode(); }));
        const result = {
          heading: !!host.querySelector('.detail-head .markdown h1'),
          bodyWeight: getComputedStyle(host.querySelector('.detail-head .markdown p')).fontWeight,
          list: host.querySelectorAll('.detail-head .markdown ol li').length,
          requests: !!host.querySelector('.attention-block .markdown strong'),
          latest: !!host.querySelector('.progress-latest .markdown-body strong'),
          history: !!host.querySelector('.progress-history .markdown strong'),
          understanding: host.querySelector('.requirements dd li strong')?.textContent === '页面',
          output: !!host.querySelector('.step-output .markdown strong') && host.querySelectorAll('.step-output .markdown ol li').length === 2,
          result: !!host.querySelector('.detail-section > .result-box .markdown strong'),
          checkpoint: !!host.querySelector('.meta-checkpoint .markdown strong') && host.querySelectorAll('.meta-checkpoint .markdown code').length === 2,
          handoffNote: !!host.querySelector('.handoff-note .markdown strong') && !!host.querySelector('.handoff-note .markdown code'),
          caveats: !!host.querySelector('.delivery-caveats .caveat-item strong') && !!host.querySelector('.delivery-caveats .caveat-item code'),
          images: images.map(image => ({ path: new URL(image.src).pathname, width: image.naturalWidth })),
          layouts: [],
        };
        for (const width of [320, 390, 1440]) {
          host.style.width = width + 'px';
          const detail = host.querySelector('.task-detail'), bounds = detail.getBoundingClientRect();
          result.layouts.push({ width, overflow: [...host.querySelectorAll('.detail-head,.attention-block,.detail-section,.markdown,img')].filter(element => {
            const rect = element.getBoundingClientRect();
            return element.scrollWidth > element.clientWidth + 1 || rect.left < bounds.left - 1 || rect.right > bounds.right + 1;
          }).map(element => element.className || element.tagName) });
        }
        const groupTask = { id: 'group-task', text: '设计用例', status: 'running', createdAt: Date.now() };
        const groupProps = reactive({ members: [{ id: 'other', name: '同事', mine: false, tasks: [groupTask] }], loading: false, focus: null });
        const groupHost = document.querySelector('#group-app');
        const api = async () => ({ ...groupProps.members[0].tasks[0], canControl: false });
        const onSelect = ({ employeeId, taskId }) => { groupProps.focus = { member: employeeId, task: taskId }; };
        createApp({ render: () => h(GroupWork, { ...groupProps, mapKind: 'list', groupId: 'test-group', api, onSelect }) }).use(vaporInteropPlugin).mount(groupHost);
        groupHost.querySelector('.task-row').click();
        await nextTick(); await nextTick();
        groupProps.members = [{ id: 'other', name: '同事', mine: false, tasks: [{ ...groupTask, stepOutputs: [{ step: 1, label: '设计用例', text: '**新增步骤产物**' }] }] }];
        await nextTick(); await nextTick();
        const unfoldOutput = async (root) => {
          const toggleBtn = root.querySelector('.step-toggle-body');
          if (toggleBtn) {
            if (toggleBtn.getAttribute('aria-expanded') !== 'true') toggleBtn.click();
          } else {
            const details = root.querySelector('.step-output-content');
            details.open = true;
            details.dispatchEvent(new Event('toggle'));
          }
          await nextTick();
        };
        // Shared tasks show their step outputs in the artifacts tab.
        groupHost.querySelectorAll('.task-view-tabs [role=tab]')[1].click();
        await nextTick();
        await unfoldOutput(groupHost);
        result.liveGroupOutput = groupHost.querySelector('.step-output .markdown strong')?.textContent === '新增步骤产物';
        result.groupDebug = { detail: !!groupHost.querySelector('.task-detail'), output: groupHost.querySelector('.step-output')?.textContent || '', html: groupHost.innerHTML.slice(0, 1200) };
        const chatHost = document.querySelector('#chat-app');
        const output = { step: 1, label: '独立方案', text: '**独立产物内容**', files: [{ name: 'app.zip', size: 3, mime: 'application/octet-stream', blobId: 'blob-' + '2'.repeat(32) }] };
        createVaporApp(ChatMessage, { message: { role: 'assistant', text: '继续处理', stepOutput: output }, name: '热心市民小周' }).mount(chatHost);
        await nextTick();
        await unfoldOutput(chatHost);
        const bubble = chatHost.querySelector('.chat-bubble');
        result.separateOutput = bubble?.textContent.includes('继续处理') && !bubble.textContent.includes('独立产物内容') && !!chatHost.querySelector('.step-output .markdown strong');
        result.fileLink = chatHost.querySelector('.step-output .file-card')?.getAttribute('href')?.includes(output.files[0].blobId);
        const legacyHost = document.querySelector('#legacy-app');
        createVaporApp(ChatMessage, { message: { role: 'assistant', stepOutput: true, text: '**步骤产物（任务未完成）**\\n\\n旧方案\\n\\n旧的完整内容' }, name: '热心市民小周' }).mount(legacyHost);
        await nextTick();
        await unfoldOutput(legacyHost);
        result.legacyOutput = !legacyHost.querySelector('.chat-bubble')?.textContent.includes('旧的完整内容') && legacyHost.querySelector('.step-output')?.textContent.includes('旧的完整内容');
        let exported;
        URL.createObjectURL = (blob) => { exported = blob; return 'blob:fixture'; };
        HTMLAnchorElement.prototype.click = function () {};
        chatHost.querySelector('.step-output-export button[aria-expanded]').click();
        await nextTick();
        chatHost.querySelector('.step-output-menu button').click();
        await new Promise(resolve => setTimeout(resolve, 100));
        const exportedText = exported && await exported.text();
        result.exportOnlyOutput = !!exportedText && exported.type.startsWith('text/html') && exportedText.includes('独立产物内容') && !exportedText.includes('继续处理');
        chatHost.querySelector('.step-output-export button[aria-expanded]').click();
        await nextTick();
        [...chatHost.querySelectorAll('.step-output-menu button')].find(button => button.textContent === 'Markdown').click();
        await new Promise(resolve => setTimeout(resolve, 100));
        result.exportMarkdown = exported && exported.type.startsWith('text/markdown') && await exported.text() === output.text;
        const first = task.stepOutputs[0], file = output.files[0], otherFile = { ...file, blobId: 'blob-' + '3'.repeat(32) };
        first.files = [file];
        const supplement = { step: first.step, label: first.label, explicitLabel: true, text: '**同标题的新产物**\\n\\n![追加截图](' + ${JSON.stringify(url)} + ')', files: [file, otherFile] };
        task.stepOutputs.push(supplement, { ...supplement }, { step: first.step, label: '同序号的不同标题', explicitLabel: true, text: '独立保留' });
        await nextTick();
        const cards = host.querySelectorAll('.step-outputs .step-output'), newest = cards[0], updated = cards[1], oldest = cards[3];
        await unfoldOutput(updated);
        await unfoldOutput(oldest);
        result.mergedOutput = cards.length === 4 && newest.textContent.includes('同序号的不同标题') && !updated.textContent.includes('边界场景') && !!updated.querySelector('img[alt="追加截图"]') && oldest.textContent.includes('边界场景');
        const links = [...updated.querySelectorAll('.file-card')].map((node) => node.getAttribute('href'));
        const oldestLinks = [...oldest.querySelectorAll('.file-card')].map((node) => node.getAttribute('href'));
        result.mergedFiles = links.length === 2 && oldestLinks.length === 1 && [file, otherFile].every((item) => links.some((link) => link?.includes(item.blobId)));
        exported = undefined;
        updated.querySelector('.step-output-export button[aria-expanded]').click();
        await nextTick();
        [...updated.querySelectorAll('.step-output-menu button')].find(button => button.textContent === 'Markdown').click();
        await new Promise(resolve => setTimeout(resolve, 100));
        result.mergedExport = exported?.type.startsWith('text/markdown') && await exported.text() === supplement.text;
        task.status = 'approval';
        await nextTick();
        result.approval = host.querySelector('.attention-block .markdown strong')?.textContent === '确认操作';
        const approvalImage = host.querySelector('.attention-block img');
        approvalImage.loading = 'eager';
        await approvalImage.decode();
        result.approvalImage = approvalImage.naturalWidth;
        document.querySelector('#result').textContent = JSON.stringify(result);
      } catch (error) { document.querySelector('#result').textContent = JSON.stringify({ error: String(error) }); }
    </script>`;
  const server = await createServer({
    configFile: false, root: "web", plugins: [vue(), {
      name: "task-markdown-fixture",
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (req.url === url) { res.setHeader("Content-Type", "image/webp"); res.end(image); return; }
          if (req.url !== "/task-markdown-fixture.html") { next(); return; }
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(await server.transformIndexHtml(req.url, html));
        });
      },
    }], server: { host: "127.0.0.1", port: 0 },
  });
  const dir = await mkdtemp(join(tmpdir(), "vega-task-markdown-"));
  try {
    await server.listen();
    const address = server.httpServer!.address() as { port: number };
    const { stdout } = await promisify(execFile)(process.env.VEGA_CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe", [
      "--headless=new", "--no-first-run", "--no-default-browser-check", "--no-sandbox", "--disable-gpu",
      "--user-data-dir=" + dir, "--virtual-time-budget=5000", "--dump-dom", `http://127.0.0.1:${address.port}/task-markdown-fixture.html`,
    ], { encoding: "utf8", timeout: 40000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
    const match = stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/);
    assert(match?.[1], "the actual TaskDetail component must finish rendering");
    const result = JSON.parse(match[1]);
    assert(!result.error, result.error);
    assert.equal(result.understanding, true);
    for (const field of ["heading", "requests", "latest", "history", "output", "result", "checkpoint", "handoffNote", "caveats", "approval", "liveGroupOutput", "separateOutput", "legacyOutput", "fileLink", "exportOnlyOutput", "exportMarkdown", "mergedOutput", "mergedFiles", "mergedExport"]) assert.equal(result[field], true, field + (field === "liveGroupOutput" ? ": " + JSON.stringify(result.groupDebug) : ""));
    assert.equal(result.approvalImage, 512);
    assert.equal(result.bodyWeight, "400");
    assert.equal(result.list, 2);
    assert.equal(result.images.length, 9);
    assert(result.images.every((image: { path: string; width: number }) => image.path === url && image.width === 512));
    for (const layout of result.layouts) assert.deepEqual(layout.overflow, [], JSON.stringify(layout));
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
