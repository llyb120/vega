import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { deliveryNotice } from "../server/core/employee";
import { deliveryView, taskExportMarkdown } from "../web/src/task-result-format.js";

const caveat = "尚未验证移动端付款。";
const completion = "检查 12 个订单；金额合计一致\n[注意事项 / 未验证项]\n1. " + caveat;
const task = {
  id: "demo", status: "done", deliveryQuality: "partial" as const, createdAt: Date.now(),
  title: "月度订单核对", text: "核对本月订单并输出差异表。", summary: "12 笔订单已核对，发现 2 笔日期差异，金额一致。",
  result: "两笔跨日订单应按结算日归档，具体记录见附件。\n\n---\n\n**验证证据**\n\n" + completion,
  completion, caveats: [caveat], progress: [{ text: "开始核对订单" }],
  plan: [{ content: "导出差异", status: "completed" }],
  preview: { url: "/preview/demo", title: "订单差异明细", fileCount: 3 },
  deliverableFiles: [
    { name: "差异明细.xlsx", size: 4352, url: "/api/files/a" },
    { name: "差异明细.xlsx", size: 4352, url: "/api/files/a" },
    { name: "月度订单核对报告-华东区域汇总及跨日差异明细-2026年12月复核版.pdf", size: 51000, url: "/api/files/b" },
  ],
};

test("delivery shows the actual finding and flags partial work in the chat receipt, report and export", () => {
  const receipt = deliveryNotice(task);
  assert.equal(receipt.heading, "部分交付");
  assert.ok(receipt.body.includes(task.summary) && receipt.body.includes(caveat));
  const view = deliveryView(task);
  assert.equal(view.lead, task.summary);
  assert.equal(view.partial, true);
  assert.deepEqual(view.caveats, [caveat]);
  assert.equal(view.sections.evidenceCount, 2);
  const md = taskExportMarkdown(task);
  for (const part of [task.summary, caveat, "金额合计一致", "两笔跨日订单", "部分交付"]) assert.equal(md.split(part).length, 2, part);
  assert.ok(md.indexOf(caveat) < md.indexOf("验证证据"));
  const base = { result: "核对完成。", summary: "核对完成。" };
  assert.equal(taskExportMarkdown(base), base.result);
  assert.equal(deliveryNotice({ summary: "已完成。", completion: "回复 3 人，1 人未读" }).body, "回复 3 人，1 人未读");
  assert.equal(taskExportMarkdown({ ...task, status: "failed", result: "连接失败" }), "连接失败");
  assert.equal(taskExportMarkdown({ summary: "摘要不是全文" }), "");
});

test("status-only summaries expose the real outcome, even for older structured deliveries", () => {
  const evidence = "核对 12 笔订单，发现 2 笔日期差异。";
  for (const summary of ["任务已完成。", "已经全部交付！", "Done."]) {
    const item = { summary, completion: evidence, result: summary + "\n\n---\n\n**验证证据**\n\n" + evidence };
    assert.equal(deliveryNotice(item).body, evidence);
    assert.equal(deliveryView(item).sections.mainContent, "");
    assert.equal(taskExportMarkdown(item), evidence);
    assert.equal(taskExportMarkdown({ ...item, result: evidence }), evidence);
  }
  const report = taskExportMarkdown({ ...task, result: "", deliverable: "订单复核报告" });
  for (const value of [task.summary, caveat, "订单复核报告", "金额合计一致"]) assert.equal(report.split(value).length, 2);
  assert.ok(taskExportMarkdown({ ...task, result: task.result + "仍需重试" }).includes(caveat + "仍需重试"));
});

test("real Chrome shows final outputs before progress, exposes caveats and preserves narrow layout", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 60000,
}, async t => {
  const [{ createServer }, { default: vue }] = await Promise.all([import("vite"), import("@vitejs/plugin-vue")]);
  const dir = await mkdtemp(join(tmpdir(), "vega-delivery-"));
  const receipt = deliveryNotice(task);
  const source = "https://www.example.test/catalog/regions/2026/volume-pricing?group=2&date=latest";
  const report = [
    "| 单位 | 用量区间 | 费率 | 来源 |", "| --- | --- | --- | --- |",
    `| 件 | 0–1,000;1,000–100,000;100,000–20,000,000;>20,000,000 | 4%;3%;2%;1% | ${source} |`,
    "", task.result,
  ].join("\n");
  const message = { role: "assistant", delivery: true, text: "**" + receipt.heading + "**\n\n" + receipt.body, files: [task.deliverableFiles[0]], preview: task.preview };
  const html = `<!doctype html><meta charset="utf-8"><style>body{display:flex!important;align-items:flex-start;gap:18px;overflow:auto!important;padding:12px}main{background:var(--surface);height:auto!important;flex:none}#chat{width:340px}#result{display:none}</style>
    <main id="wide" style="width:680px"></main><main id="mobile" style="width:320px"></main><main id="chat"><div id="receipt"></div><div id="table-only"></div></main><pre id="result"></pre>
    <script type="module">
      import { createApp, h, nextTick, vaporInteropPlugin } from "vue";
      import TaskDetail from "/src/TaskDetail.vue";
      import ChatMessage from "/src/ChatMessage.vue";
      import "/src/style.css";
      const output = document.querySelector("#result");
      try {
        const render = (id, component, props) => createApp({render: () => h(component, props)}).use(vaporInteropPlugin).mount(id);
        for (const id of ["#wide", "#mobile"]) render(id, TaskDetail, { task: ${JSON.stringify({ ...task, result: report })}, readonly: true });
        render("#receipt", ChatMessage, { message: ${JSON.stringify(message)}, name: "小周" });
        render("#table-only", ChatMessage, { message: { role: "assistant", delivery: true, text: ${JSON.stringify(report.split("\n\n")[0])} }, name: "小周" });
        await nextTick();
        const bubble = document.querySelector("#table-only .markdown-table");
        if (!bubble || bubble.clientWidth < 180 || bubble.scrollWidth > bubble.clientWidth + 1) throw Error("table-only receipt collapsed or overflowed");
        const views = [...document.querySelectorAll(".task-detail")].map(root => {
          const panel = root.querySelector(".delivery-panel");
          const details = panel.querySelector("details");
          const table = panel.querySelector(".delivery-body .markdown-table");
          const source = table.querySelector("a");
          const before = details.open;
          details.querySelector("summary").click();
          return {
            first: panel.getBoundingClientRect().top < root.querySelector(".progress-latest").getBoundingClientRect().top,
            files: panel.querySelectorAll("a.file-card").length,
            preview: panel.querySelector("a.preview-card")?.getAttribute("href"),
            caveats: panel.querySelector(".delivery-caveats").textContent,
            expanded: !before && details.open,
            rows: table.querySelectorAll("tbody tr").length,
            source: source.textContent === "example.test" && source.href === ${JSON.stringify(source)} && source.title === source.href,
            fits: [root, panel, panel.querySelector(".result-box"), table, ...table.querySelectorAll("td")].every(e => e.scrollWidth <= e.clientWidth + 1),
          };
        });
        const held = document.createElement("main");
        held.id = "held";
        document.body.append(held);
        let reply;
        render("#held", TaskDetail, { act: (action, text) => { reply = [action, text]; }, task: {
          id: "paused", status: "waiting", text: "核对", waiting: "复核暂停",
          waitingAssist: { reviewDraft: true, quickActions: [{ label: "重试复核", reply: "重试复核" }] },
          partialReport: { text: "原始报告草稿内容", refs: [40] },
        } });
        await nextTick();
        const draft = held.querySelector(".draft-report")?.textContent;
        held.querySelector(".assist-quick-actions button")?.click();
        output.textContent = JSON.stringify({ views, draft, reply, receipt: document.querySelector(".chat-receipt.partial")?.textContent });
      } catch(e) { output.textContent = JSON.stringify({ error: String(e) }); }
    </script>`;
  const vite = await createServer({
    root: "web", configFile: false, logLevel: "error", cacheDir: join(dir, "cache"),
    plugins: [vue(), { name: "delivery-fixture", configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.url !== "/delivery-fixture.html") return next();
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(await server.transformIndexHtml(req.url, html));
      });
    } }], server: { port: 0, host: "127.0.0.1" },
  });
  t.after(async () => { await vite.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  await vite.listen();
  const url = `http://127.0.0.1:${(vite.httpServer!.address() as any).port}/delivery-fixture.html`;
  const chrome = process.env.VEGA_CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";
  const args = ["--headless=new", "--no-first-run", "--disable-gpu", "--window-size=1450,1050",
    "--user-data-dir=" + join(dir, "profile"), "--virtual-time-budget=6000"];
  const run = (mode: string) => promisify(execFile)(chrome, [...args, mode, url], { encoding: "utf8", windowsHide: true, timeout: 25000 });
  const { stdout } = await run("--dump-dom");
  if (process.env.VEGA_DELIVERY_SCREENSHOT) await run("--screenshot=" + process.env.VEGA_DELIVERY_SCREENSHOT);
  const output = JSON.parse(stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1] || "{}");
  assert.equal(output.error, undefined, output.error);
  assert.match(output.receipt || "", /部分交付/);
  assert.match(output.draft || "", /复核未完成的报告草稿[\s\S]*原始报告草稿内容/);
  assert.deepEqual(output.reply, ["answer", "重试复核"]);
  assert.equal(output.views.length, 2);
  for (const view of output.views) {
    assert.equal(view.rows, 4);
    assert.equal(view.source, true);
    assert.equal(view.files, 2);
    assert.equal(view.preview, task.preview.url);
    assert.ok(view.caveats.includes(caveat));
    assert.ok(view.first && view.expanded && view.fits, JSON.stringify(view));
  }
});
