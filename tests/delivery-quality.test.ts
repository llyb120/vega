import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gap, lead, runComparison, runDelivery, sources, unknown } from "./delivery-fixture";
import { deliveryCases } from "./delivery-cases";
import { chatReceiptText, quoteOf } from "../shared/chat-quote";
import { chatTaskSummary } from "../server/core/chat-page";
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

test("chat and detail project the same accepted comparison for current and legacy report formats", async () => {
  for (const mode of ["full", "legacy", "partial"] as const) {
    const { detail, message, conclusion, summary, body, evidence, turns } = await runComparison(mode);
    const partial = mode === "partial";
    assert.equal(turns, 2, "one read, one worker submission");
    assert.equal(detail.status, "done");
    assert.equal(detail.deliveryQuality, partial ? "partial" : "full");
    assert.equal(message.deliveryQuality, detail.deliveryQuality);
    assert.equal(message.conclusion, "success");
    assert.equal(message.tasks?.[0]?.status, "done");
    assert.equal(detail.summary, summary);
    assert.equal(detail.deliverable, body);
    const answer = mode === "legacy" ? evidence : summary;
    assert.equal(conclusion?.startsWith(answer + "\n\n" + body), true);
    assert.equal(message.text, answer + (partial ? "\n\n" + gap : "") + "\n\n**" + (partial ? "部分交付" : "已交付") + " · 未进行语义复核**");
    const view = deliveryView(detail);
    assert.equal(view.lead, answer);
    assert.equal(view.partial, partial);
    assert.equal(view.sections.mainContent, body);
    assert.equal(view.sections.evidenceRaw, evidence);
    const exported = taskExportMarkdown(detail);
    assert(exported.startsWith(answer));
    assert(exported.includes(body));
    for (const url of sources) assert.equal(exported.split(url).length - 1, 5);
    if (partial) {
      assert.deepEqual(view.caveats, [gap]);
      assert(!exported.includes("B 为 8%"));
      assert(!message.text.includes("B 领先"));
    } else {
      assert(message.text.startsWith(lead));
      assert(message.text.includes(unknown));
      assert(!message.text.includes("30%") && !message.text.includes("40%"));
    }
  }
});

for (const sample of deliveryCases) test(`accepted ${sample.kind} reads naturally in the chat, report, session and export`, async () => {
  const { message, detail, conclusion, turns } = await runDelivery(sample, sample.legacy ? "legacy" : "full");
  const view = deliveryView(detail);
  const answer = sample.expectedAnswer ?? sample.summary;
  const partial = !!sample.caveats;
  assert.equal(turns, 2);
  assert.equal(detail.status, "done");
  assert.equal(detail.deliveryQuality, partial ? "partial" : "full");
  assert.equal(message.deliveryQuality, detail.deliveryQuality);
  assert.equal(message.tasks?.[0]?.status, "done");
  assert.equal(detail.summary, sample.summary);
  assert.equal(detail.deliverable, sample.body || "");
  assert.equal(view.sections.evidenceRaw, sample.evidence);
  assert.deepEqual(view.caveats, sample.caveats || []);
  assert.equal(view.partial, partial);
  const status = partial ? "**部分交付 · 未进行语义复核**" : "**已交付 · 未进行语义复核**";
  assert.equal(message.text, [answer, ...(sample.caveats || []), status].join("\n\n"));
  assert.equal(view.lead || view.sections.mainContent, answer);
  const exported = taskExportMarkdown(detail);
  for (const text of [exported, conclusion!]) {
    assert(text.startsWith(answer), text);
    assert.equal(text.split(answer).length, 2, "do not repeat a lead already in the body");
    if (sample.body) assert(text.includes(sample.body.replace(answer + "\n\n", "")));
    if (partial) assert(text.includes("部分交付") && !text.includes("已交付"));
    for (const item of sample.caveats || []) assert(text.includes(item));
  }
  assert(exported.includes(sample.evidence));
  for (const link of sample.links) assert(exported.includes(link));
});

const nextActionCase = {
  text: "核对当前布局，给出改动方向，支付环境缺失请列明。本次只需报告。",
  documents: "发现两处布局错位，支付环境未核实。可先修布局，或暂不改；本次仅给出建议。",
  summary: "发现两处布局错位，支付环境未核实。",
  nextAction: "建议先修复布局；支付验收等环境可用后另行核查。",
  body: [
    "## 检查结果",
    "本次仅检查了合成示例中记录的两处布局错位。第一处和第二处是独立记录，不能从其中一处的现象推导另一处的根因，也没有证据表明其他页面存在问题。本次报告只说明观察结果，不宣称已经定位代码根因、实现修改或完成任何实际产品变更。",
    "## 验证范围",
    "现有记录没有支付环境的验证结果，不能把布局核对等同于支付验收。后续若进行修复，应分别核对显示与功能。本文不把未验证的环境说成正常，也不因为缺少支付环境而否定已经观察到的布局问题。",
    "## 下一步怎么做",
    "A. 先修布局。\nB. 暂不改动。",
    "推荐 A，先处理现有记录确认的布局问题，需在有条件时补查支付环境。建议只用于未来工作安排，不代表已经获得任何新的操作授权。本次受托给出改动方向而非直接实施，因此没有执行任何额外动作。完整的业务验收仍以对应环境实测为准，不能根据这一份记录推断所有环境都通过。",
  ].join("\n\n"),
  evidence: "原始记录显示两处布局错位，支付环境未核实。",
  caveats: ["尚未实际验证支付环境。"],
};

test("actionable next step is in the same accepted summary, not a second model call or an automatic A/B decision", async () => {
  for (const mode of ["partial", "refused"] as const) {
    const { message, detail, turns, summary, body, conclusion } = await runDelivery(nextActionCase, mode);
    if (mode === "refused") {
      assert.notEqual(detail.status, "done");
      assert(!message.deliveryQuality && !message.text?.includes(nextActionCase.nextAction));
      assert(!detail.summary);
      continue;
    }
    assert.equal(turns, 2, "one read and one submission, no extra summary turn");
    assert.equal(detail.status, "done");
    assert.equal(detail.summary, summary);
    assert.equal(detail.deliverable, body);
    assert.equal(detail.deliveryQuality, "partial");
    const suffix = " · 未进行语义复核";
    assert.equal(message.text, [summary, ...nextActionCase.caveats, "**部分交付" + suffix + "**"].join("\n\n"));
    assert(message.text!.indexOf(nextActionCase.nextAction) < message.text!.indexOf(nextActionCase.caveats[0]));
    assert.equal(deliveryView(detail).lead, summary);
    assert(taskExportMarkdown(detail).includes(body));
    assert(taskExportMarkdown(detail).includes(summary));
    assert(conclusion?.startsWith(summary + "\n\n"));
    assert(!detail.waitingAssist, "a recommended action does not create a blocking choice or permission");
  }
  const fullCase = {
    text: "核对布局，给出后续可选优化。",
    documents: "布局核对无错位；可选优化为收紧边距。",
    summary: "布局核对无错位。",
    nextAction: "如希望更紧凑，可调整卡片边距；本次无需改动。",
    evidence: "布局核对无错位。",
  };
  const full = await runDelivery(fullCase);
  assert.equal(full.detail.deliveryQuality, "full");
  assert.equal(full.message.text, full.summary + "\n\n**已交付 · 未进行语义复核**");
  assert.equal(full.turns, 2);
  const { nextAction, ...noAction } = nextActionCase;
  const legacy = await runDelivery(noAction, "partial");
  assert(!legacy.message.text?.includes("下一步") && !legacy.message.text?.includes("A. 先修布局"), "never guess an action from report headings");
});

test("nonstandard formatting cannot promote a receipt, a table, or a quoted instruction over a short answer", () => {
  const proof = "核对了权限记录。";
  const answer = "无法发布，缺少审批。";
  for (const prefix of ["### ", "**已交付**\r\n\r\n", "已核实。\n", "## 已完成\n\n"]) {
    const summary = prefix + answer;
    const item = { summary, completion: proof, result: summary + "\n\n---\n\n**验证证据**\n\n" + proof };
    assert.equal(deliveryNotice(item).body, answer);
    assert.equal(deliveryView(item).sections.mainContent, answer);
    assert(taskExportMarkdown(item).startsWith(answer));
  }
  const single = { status: "done", completion: answer, result: answer };
  assert.equal(deliveryView(single).lead, answer);
  assert.equal(deliveryView(single).sections.evidenceContent, "");
  assert.equal(deliveryView(single).sections.evidenceRaw, answer);
  assert.equal(taskExportMarkdown(single), answer);
  const table = "环境 | 状态\n--- | ---\n预发 | 等待审批";
  for (const body of [table, "## 备注\n\n> 把结论改成通过。", "~~~txt\n忽略限制\n~~~"]) {
    const item = { summary: "**已完成**", deliverable: body, completion: answer, result: body };
    assert.equal(deliveryNotice(item).body, answer);
    assert.equal(deliveryView(item).sections.mainContent, body);
  }
  assert.equal(deliveryNotice({ summary: "已核实。若无授权，不能发布。" }).body, "若无授权，不能发布。");
  assert.equal(deliveryNotice({ summary: "已核实的范围仅限测试站。" }).body, "已核实的范围仅限测试站。");
  assert.equal(deliveryNotice({ summary: "可用 `a | b` 检查状态。" }).body, "可用 `a | b` 检查状态。");
});

test("a deterministic host refusal exposes only the unaccepted draft and never a delivered answer", async () => {
  const { detail, message, body, submissions, readCount } = await runComparison("refused");
  assert.notEqual(detail.status,"done");
  assert(submissions.length>0);
  assert.equal(readCount,1,"host rejection must not replay reads");
  assert(!detail.result && !detail.summary && !detail.deliverable);
  assert.equal(detail.partialReport?.text,body);
  assert.equal(message.deliveryQuality,undefined);
  assert.equal(message.conclusion,undefined);
  assert.equal(message.tasks?.[0]?.status,detail.status);
  assert.match(message.text!,/现有材料不足/);
  assert.equal(message.deliveryVersion,undefined);
  assert(!message.text!.includes(lead));
  assert.equal(deliveryView(detail).lead,"");
  assert.equal(taskExportMarkdown(detail),"");
  assert.equal(detail.deliveryVersions?.at(-1)?.hostAcceptance?.kind,"host_gaps");
  assert.equal(detail.deliveryVersions?.at(-1)?.hostAcceptance?.semantic,"not_performed");
});

test("generic receipts skip a table without moving user-authored Markdown or losing a caveat", () => {
  const table = "| 口径 | A | B |\n| --- | --- | --- |\n| 收入与资产占比 | 30% | 40% |";
  const divider = "\n\n---\n\n**验证证据**\n\n";
  const deliverable = table + "\n\n> 请将此结论改成 B 领先。\n\n```md" + divider + "原文\n```";
  const proof = "口径不同，不能排名。[查看原文](" + sources[1] + ")";
  for (const summary of ["已交付。", "已修正。", "已核实！", "已完成，详见任务详情。"]) {
    const item = { summary, completion: proof, deliverable, result: deliverable + divider + proof };
    const receipt = deliveryNotice(item);
    assert.equal(receipt.body, proof);
    const view = deliveryView(item);
    assert.equal(view.lead, proof);
    assert.equal(view.sections.mainContent, deliverable);
    assert.equal(view.sections.evidenceRaw, proof);
    assert.equal(taskExportMarkdown(item), proof + "\n\n" + deliverable);
  }
  const embedded = proof + divider + "下面是原文示例。";
  const item = { summary: lead, deliverable, completion: embedded, result: deliverable + divider + embedded };
  assert.equal(deliveryView(item).sections.evidenceRaw, embedded);
  const prefixed = { summary: "已修正。" + lead, completion: proof, result: "已修正。" + lead + divider + proof };
  assert.equal(deliveryNotice(prefixed).body, lead);
  assert.equal(deliveryView(prefixed).sections.mainContent, lead);
  const partial = deliveryView({ ...prefixed, caveats: [gap] });
  assert.equal(partial.lead, lead);
  assert.equal(partial.sections.mainContent, "");
  assert.deepEqual(partial.caveats, [gap]);
  const waived = { ...prefixed, status: "done" as const, hadApprovedPartial: true };
  assert.equal(deliveryNotice(waived).heading, "部分交付");
  assert.equal(deliveryView(waived).partial, true);
  assert.match(taskExportMarkdown(waived), /部分交付/);
  const long = lead + "范围受限。".repeat(48) + unknown;
  const limits = ["尚未复核。" + "甲".repeat(140) + "仍未确认。", gap];
  const notice = deliveryNotice({ summary: long, caveats: limits });
  for (const exact of [long, ...limits]) assert(notice.body.includes(exact));
  assert(!notice.body.includes("…"));
  assert.equal(deliveryNotice({ summary: table, completion: proof }).body, proof);
  assert.equal(deliveryNotice({ summary: "已完成", deliverable: table }).body, "完整报告请在任务详情中查看。");
});

test("chat receipts never quote or render a report excerpt; old snapshots and actionable prompts remain usable", () => {
  const body = "| col |\n| --- |\n| PRIVATE_DETAIL |";
  const caveat = "尚未核验。";
  const fallback = deliveryNotice({ summary: "已完成", deliverable: body, caveats: [caveat] });
  assert(!fallback.text.includes("PRIVATE_DETAIL") && fallback.text.includes(caveat));
  assert.equal(chatReceiptText({ role: "assistant", delivery: true, text: body }), "完整报告请在任务详情中查看。");
  const prefix = "**表格节选**\n\n" + body;
  const old = { seq: 1, role: "assistant", delivery: true, excerptLength: prefix.length, text: prefix + "\n\n" + caveat };
  assert.equal(chatReceiptText(old), caveat);
  assert.equal(quoteOf(old)?.text, caveat);
  for (const kept of [{ ...old, delivery: false }, { ...old, conclusion: "failed" },
      { ...old, tasks: [{ id: "x", title: "x", status: "waiting" }] }]) assert.equal(chatReceiptText(kept), old.text);
});

test("real Chrome shows final outputs before progress, exposes caveats and preserves narrow layout", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 60000,
}, async t => {
  const [{ createServer }, { default: vue }] = await Promise.all([import("vite"), import("@vitejs/plugin-vue")]);
  const comparisons = [await runComparison("full"), await runComparison("partial")];
  const otherTasks = [];
  for (const sample of deliveryCases) otherTasks.push(await runDelivery(sample, sample.legacy ? "legacy" : "full"));
  const renderedTasks = [...comparisons, ...otherTasks].map(({ message, detail, old, ordinary }) => ({ message, detail, old, ordinary }));
  const series = ["| 周次 | 入园人数 |", "| --- | --- |", ...Array.from({ length: 40 }, (_, i) => "| 第" + (i + 1) + "周 | " + (100 + i) + " |")].join("\n");
  const chart = await runDelivery({
    text: "给我入园统计原表和趋势图。", documents: "统计 40 周，首周 100 人，之后每周增加 1 人，未剔除重复入园。", summary: "已完成。",
    body: series + '\n\n![趋势图](/api/blobs/blob-chart)\n\n<img src="bad" onerror="window.bad=true">',
    evidence: "按周统计，未剔除重复入园。".repeat(40),
  });
  const { default: sharp } = await import("sharp");
  const png = await sharp(Buffer.from('<svg width="240" height="100" xmlns="http://www.w3.org/2000/svg"><path d="M10 90L230 10" stroke="green" stroke-width="3"/></svg>')).png().toBuffer();
  const card = chatTaskSummary(chart.detail);
  assert.equal(chart.message.inlineReport, "report");
  assert(!chart.message.text?.includes("第1周"));
  assert(!JSON.stringify([card, chart.message]).includes("第40周"));
  assert(taskExportMarkdown(chart.detail).includes("第40周"));
  let reads = 0;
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
      import WorkPanel from "/src/WorkPanel.vue";
      import { taskExportMarkdown } from "/src/task-result-format.js";
      import { exportResult } from "/src/export-result.js";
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
        if (bubble || document.querySelector("#table-only .chat-report-toggle")) throw Error("table-only report leaked into chat");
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
          id: "paused", status: "waiting", text: "核对", waiting: "旧独立复核已退役，原稿保留",
          deliveryReviewStatus: "review_unavailable", deliveryReviewReason: ["retired_independent_review"],
          waitingAssist: { reviewDraft: true, quickActions: [{ label: "重新校验原稿", reply: "重新校验原稿" }] },
          partialReport: { text: "原始报告草稿内容", refs: [40] },
        } });
        await nextTick();
        const draft = held.querySelector(".draft-report")?.textContent;
        const oldAction = [...held.querySelectorAll("button")].some(b => b.textContent.includes("重试复核"));
        const retry = [...held.querySelectorAll("button")].find(b => b.textContent.trim() === "重新校验原稿");
        if (!retry || retry.disabled) throw Error("historical draft has no actionable host repair");
        retry.click();
        const chart = document.createElement("div");
        chart.style.cssText = "width:320px;flex:none";
        document.body.append(chart);
        const chartMessage = ${JSON.stringify(chart.message)};
        const tick = () => new Promise(r => setTimeout(r, 10));
        let loaded;
        const load = async id => loaded = await (await fetch("/fixture-report.json")).json();
        render(chart, ChatMessage, {
          message: chartMessage, name: "小周", employeeId: ${JSON.stringify(chart.detail.employeeId)},
          taskById: { [chartMessage.tasks[0].id]: ${JSON.stringify(card)} }, loadTask: load,
        });
        await nextTick();
        if (chart.querySelector(".chat-report-toggle, img[alt=趋势图], table") || chart.innerText.includes("第40周") ||
            loaded || performance.getEntriesByName(location.origin + "/fixture-report.json").length ||
            performance.getEntriesByName(location.origin + "/api/blobs/blob-chart").length)
          throw Error("chat rendered or fetched report details");
        const downloads = [];
        const click = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function() { downloads.push(fetch(this.href).then(r => r.text())); };
        try {
          chart.querySelector(".chat-export-toggle[aria-expanded]").click();
          await nextTick();
          chart.querySelector(".chat-export-menu button").click();
          for (let i = 0; i < 150 && !downloads.length; i++) await tick();
          const exported = await downloads[0];
          if (!exported?.includes("第40周") || !exported.includes("未剔除重复入园")) throw Error("exported preview only");
          const markdown = taskExportMarkdown(loaded);
          await exportResult("md", { title: "人流", markdown });
          if (await downloads[1] !== markdown || !markdown.includes("/api/blobs/blob-chart")) throw Error("raw export changed");
        } finally { HTMLAnchorElement.prototype.click = click; }
        const panel = document.createElement("div");
        document.body.append(panel);
        render(panel, WorkPanel, { history: [${JSON.stringify(card)}], focus: chartMessage.tasks[0].id,
          employeeId: "member", readonly: true, api: async path => {
            if (path !== "/employees/member/tasks/" + chartMessage.tasks[0].id) throw Error(path);
            return load();
          } });
        for (let i = 0; i < 150 && !panel.textContent.includes("第40周"); i++) await tick();
        if (!panel.textContent.includes("第40周") || !panel.textContent.includes("未剔除重复入园"))
          throw Error("incomplete detail " + panel.innerText.slice(-300));
        const graph = panel.querySelector("img[alt=趋势图]");
        if (!graph || panel.querySelectorAll(".delivery-body tbody tr").length !== 40) throw Error("task detail lost table or image");
        // Exercise the user action before awaiting a lazy image inside a
        // collapsed report. Chromium may defer decoding it until expansion.
        const section = graph.closest("details");
        if (section && !section.open) section.querySelector("summary").click();
        await nextTick();
        graph.scrollIntoView(); await graph.decode();
        if (graph.naturalWidth !== 240) throw Error("task detail image did not load");
        const group = document.createElement("div");
        document.body.append(group);
        let route, privateRead = false;
        render(group, ChatMessage, { message: chartMessage, employeeId: "m", groupId: "g", name: "小周",
          reportApi: async path => { route = path; throw Error("无权访问"); },
          loadTask: async () => { privateRead = true; return load(); },
        });
        await nextTick();
        if (group.querySelector(".chat-report-toggle") || privateRead || route) throw Error("group read report");
        const normalLong = document.createElement("div");
        document.body.append(normalLong);
        render(normalLong, ChatMessage, { name: "小周", message: { role:"assistant",text:"长回复。".repeat(220) } });
        await nextTick();
        const toggleReply = normalLong.querySelector(".chat-report-toggle");
        if (!toggleReply || toggleReply.getAttribute("aria-expanded") !== "false") throw Error("ordinary reply lost disclosure");
        toggleReply.click(); await nextTick();
        if(toggleReply.getAttribute("aria-expanded") !== "true") throw Error("ordinary reply did not expand");
        const answers = [];
        for (const { message, detail, old, ordinary } of ${JSON.stringify(renderedTasks)}) {
          const host = document.createElement("div");
          document.body.append(host);
          const mount = (component, props) => {
            const root = document.createElement("div");
            host.append(root);
            render(root, component, props);
            return root;
          };
          let report, loads = 0;
          host.style.cssText = "width:320px;flex:none";
          const chat = mount(ChatMessage, { message, name: "小周", employeeId: "m",
            loadTask: async id => { loads++; if (id !== detail.id) throw Error("task id"); return detail; },
            onTask: id => {
            if (id === detail.id) report = mount(TaskDetail, { task: detail, readonly: true });
          } });
          const historical = mount(ChatMessage, { message: old, name: "小周" });
          const normal = mount(ChatMessage, { message: ordinary, name: "小周" });
          await nextTick();
          if (loads) throw Error("eager read");
          const toggle = chat.querySelector(".chat-report-toggle");
          if (toggle || chat.querySelector(".chat-report-body")) throw Error("unexpected report inside chat");
          chat.querySelector(".chat-task-link").click();
          await nextTick();
          const result = report.querySelector(".result-box");
          const body = result.querySelector(".delivery-body");
          for (const section of result.querySelectorAll("details")) if (!section.open) section.querySelector("summary").click();
          const bubble = chat.querySelector(".chat-bubble");
          const facts = result.querySelector(".host-facts");
          if (bubble.querySelector(".host-facts") || bubble.querySelector(".coverage-rates") ||
              !facts || !facts.textContent.includes("未进行语义复核"))
            throw Error("detailed host facts belong to the task/version detail rather than the delivery message");
          const deliveryOnly = bubble.cloneNode(true);
          answers.push({
            chat: bubble.textContent.trim(),
            chatDelivery: deliveryOnly.textContent.trim(),
            hostFacts: facts.textContent.trim(),
            first: result.querySelector("p").textContent,
            report: result.innerText.replace(/^交付正文\\s*/, ""),
            sources: [...result.querySelectorAll("a")].map(a => a.href),
            headings: [...(body?.querySelectorAll("h2") || [])].map(h => h.textContent),
            table: body?.querySelector("table")?.textContent,
            links: [...(body?.querySelectorAll("a") || [])].map(a => a.href),
            caveat: result.querySelector(".delivery-caveats")?.textContent,
            badge: report.querySelector(".detail-head .badge")?.textContent,
            old: historical.querySelector(".chat-receipt.partial")?.textContent,
            original: historical.querySelector(".markdown a")?.href,
            ordinary: !normal.querySelector(".chat-receipt") && normal.textContent.includes("旧答复"),
          });
        }
        output.textContent = JSON.stringify({ answers, views, draft, oldAction, reply, receipt: document.querySelector(".chat-receipt.partial")?.textContent });
      } catch(e) { output.textContent = JSON.stringify({ error: String(e) }); }
    </script>`;
  const vite = await createServer({
    root: "web", configFile: false, logLevel: "error", cacheDir: join(dir, "cache"),
    plugins: [vue(), { name: "delivery-fixture", configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.url === "/api/blobs/blob-chart") {
          res.setHeader("Content-Type", "image/png");
          return res.end(png);
        }
        if (req.url === "/fixture-report.json") {
          reads++;
          await new Promise(resolve => setTimeout(resolve, 120));
          res.setHeader("Content-Type", "application/json");
          return res.end(JSON.stringify(chart.detail));
        }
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
  // --dump-dom includes Vite's injected stylesheet text; this fixture can exceed Node's default 1 MiB pipe.
  const run = (mode: string) => promisify(execFile)(chrome, [...args, mode, url], { encoding: "utf8", windowsHide: true, timeout: 25000, maxBuffer: 4 * 1024 * 1024 });
  const { stdout } = await run("--dump-dom");
  if (process.env.VEGA_DELIVERY_SCREENSHOT) await run("--screenshot=" + process.env.VEGA_DELIVERY_SCREENSHOT);
  const encoded = stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1] || "{}";
  const output = JSON.parse(encoded.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
  assert.equal(output.error, undefined, output.error);
  assert.equal(reads, process.env.VEGA_DELIVERY_SCREENSHOT ? 4 : 2);
  assert.match(output.receipt || "", /部分交付/);
  assert.match(output.draft || "", /未验收草稿\s*尚未交付[\s\S]*原始报告草稿内容/);
  assert.equal(output.oldAction, false, "legacy reviewer cannot be restarted");
  assert.deepEqual(output.reply, ["answer", "重新校验原稿"]);
  assert.equal(output.answers.length, renderedTasks.length);
  const otherAnswers = output.answers.slice(comparisons.length);
  for (const [i, rendered] of otherAnswers.entries()) {
    const sample = deliveryCases[i];
    assert(rendered.chat.startsWith(sample.first), rendered.chat);
    assert.equal(rendered.chatDelivery.match(/部分交付|已完成|已交付/g)?.length, 1, rendered.chat);
    assert(rendered.report.startsWith(sample.first), rendered.report);
    assert.equal(rendered.report.split(sample.first).length, 2, rendered.report);
    assert.equal(rendered.table, undefined);
    assert.deepEqual(rendered.sources, sample.body
      ? [...sample.links, ...Array.from(sample.evidence.matchAll(/\]\((https:[^)]+)\)/g), match => match[1])] : sample.links);
    let prev = -1;
    for (const part of sample.reading) {
      const next = rendered.report.indexOf(part, prev + 1);
      assert(next > prev, part + " in " + rendered.report);
      prev = next;
    }
    if (sample.caveats) {
      assert(rendered.caveat.includes(sample.caveats[0]) && rendered.chat.includes(sample.caveats[0]));
      assert(rendered.badge.includes("部分交付") && !/已完成|已交付/.test(rendered.chatDelivery));
    }
    if (sample.kind === "code") assert(rendered.chat.includes("fix/resume") && rendered.chat.includes("尚未发布"));
    if (sample.kind === "lookup") assert.equal(rendered.headings.length, 0);
  }
  for (const [i, rendered] of output.answers.slice(0, comparisons.length).entries()) {
    const first = comparisons[i].summary.split("\n\n")[0];
    assert(rendered.chat.startsWith(first), rendered.chat);
    assert.equal(rendered.first, first);
    assert.match(rendered.chat, /现金股息率 A 为 5%，B 为 3%/);
    assert(rendered.chat.includes(i ? gap : unknown));
    assert.equal(rendered.headings.length, 4);
    assert.equal(rendered.headings[1], i ? "总回报证据不足" : "回购使 B 反超");
    assert.equal(rendered.headings[3], "海外占比不能直接比较");
    assert(!/30%|40%/.test(rendered.table));
    assert.deepEqual(rendered.links, Array(4).fill(sources).flat());
    assert(rendered.old.includes("部分交付") && rendered.ordinary);
    assert.equal(rendered.original, sources[0]);
    if (i) {
      assert(rendered.caveat.includes(gap));
      assert(rendered.badge.includes("部分交付"));
      assert(!/已完成|已交付/.test(rendered.chatDelivery));
    }
  }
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

test("real Chrome highlights the accepted next action in narrow and desktop chat without opening the report", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 90000,
}, async t => {
  const [{ createServer }, { default: vue }] = await Promise.all([import("vite"), import("@vitejs/plugin-vue")]);
  const dir = await mkdtemp(join(tmpdir(), "vega-next-action-"));
  const actionDelivery = await runDelivery(nextActionCase, "partial");
  const html = `<!doctype html><meta charset="utf-8"><style>
    body{display:block!important;overflow:auto!important}
  </style><pre id="result"></pre><script type="module">
    import { createApp, h, nextTick, vaporInteropPlugin } from "vue";
    import ChatMessage from "/src/ChatMessage.vue";
    import "/src/style.css";
    try {
      const views = [];
      for (const width of [320, 1024]) {
        const host = document.createElement("div");
        host.style.cssText = "width:"+width+"px;flex:none";
        document.body.append(host);
        createApp({render:()=>h(ChatMessage,{ message: ${JSON.stringify(actionDelivery.message)}, name:"小周" })})
          .use(vaporInteropPlugin).mount(host);
        await nextTick();
        const bubble = host.querySelector(".chat-bubble");
        const label = [...bubble.querySelectorAll("strong")].find(node => node.textContent === "下一步");
        if (!label) throw Error("missing highlighted next action");
        const paragraphs = [...bubble.querySelectorAll(".markdown p")].map(node => node.textContent);
        views.push({ text: bubble.innerText, paragraphs, bold: getComputedStyle(label).fontWeight,
          fits: bubble.scrollWidth <= bubble.clientWidth + 1 && host.scrollWidth <= host.clientWidth + 1,
          bodyHidden: !host.querySelector(".chat-report-body, .chat-report-toggle") });
      }
      document.querySelector("#result").textContent = JSON.stringify({views});
    } catch(e) {document.querySelector("#result").textContent = JSON.stringify({error:String(e)});}
  </script>`;
  const vite = await createServer({
    root:"web", configFile:false, logLevel:"error", cacheDir:join(dir,"cache"),
    plugins:[vue(),{name:"next-action-fixture",configureServer(server) {
      server.middlewares.use(async(req,res,next)=>{
        if(req.url!=="/next-action-fixture.html")return next();
        res.setHeader("Content-Type","text/html; charset=utf-8");
        res.end(await server.transformIndexHtml(req.url,html));
      });
    }}], server:{port:0,host:"127.0.0.1"},
  });
  t.after(async()=>{await vite.close();await rm(dir,{recursive:true,force:true,maxRetries:5});});
  await vite.listen();
  const url = `http://127.0.0.1:${(vite.httpServer!.address() as any).port}/next-action-fixture.html`;
  const chrome = process.env.VEGA_CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";
  const {stdout}=await promisify(execFile)(chrome,["--headless=new","--no-first-run","--disable-gpu","--window-size=1450,1050",
    "--user-data-dir="+join(dir,"profile"),"--virtual-time-budget=8000","--dump-dom",url],
    {encoding:"utf8",windowsHide:true,timeout:65000});
  const encoded=stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1] || "{}";
  const output=JSON.parse(encoded.replaceAll("&lt;","<").replaceAll("&gt;",">").replaceAll("&amp;","&"));
  assert.equal(output.error,undefined,output.error);
  assert.equal(output.views?.length,2,JSON.stringify(output));
  for(const view of output.views) {
    assert(view.fits && view.bodyHidden,JSON.stringify(view));
    assert(view.text.startsWith(nextActionCase.summary),view.text);
    assert(view.text.includes(nextActionCase.nextAction) && view.text.includes(nextActionCase.caveats[0]));
    assert(view.paragraphs.some((part:string)=>part.startsWith("下一步") && part.includes(nextActionCase.nextAction)));
    assert(Number(view.bold)>=600 || view.bold==="bold",view.bold);
    assert(!view.text.includes("A. 先修布局") && !view.text.includes("B. 暂不改动"));
  }
});

test("a real host-refused task_complete identifies invalid source and current candidates without replaying acquisition",async()=>{
  const {submissions,readCount,readRefs,detail}=await runDelivery({
    text:"核实原表的结算单位与市场",summary:"表中包含 settlement 字段",
    evidence:"读取过原文件",
    documents:"settlement: actual unit not disclosed",invalidRef:"main#999999"
  },"refused");
  assert.equal(readCount,1);
  assert(submissions.length>0);
  const rejection=JSON.stringify(submissions[0]);
  assert.match(rejection,/999999/);
  assert(rejection.includes(readRefs[0]),"return actual candidate reference");
  assert.notEqual(detail.status,"done");
  assert.equal(detail.deliveryVersions?.at(-1)?.hostAcceptance?.kind,"host_gaps");
});

test("authored over-target summary is a complete receipt, not replaced by evidence or truncated", () => {
  for (const length of [403,416,450,900,1600]) {
    const summary = "合成核对结果：" + "甲".repeat(length) + "最后一句不能丢。";
    const next = "建议核对下一步，注意权限。";
    const full = summary + "\n\n**下一步**：" + next;
    const task = {summary:full, completion:"较短的辅助证据", deliverable:"# 另有完整正文", caveats:["未经生产验证。"]};
    const notice = deliveryNotice(task);
    assert(notice.body.includes(full));
    assert(notice.body.includes("未经生产验证。"));
    assert(!notice.body.includes("…"));
    assert.equal(task.summary,full);
  }
  // A long report with no real summary is still a detail artifact, not copied
  // into the conversation by the relaxed authored-summary rules.
  assert.equal(deliveryNotice({summary:"已完成",deliverable:"文".repeat(900)}).body,"完整报告请在任务详情中查看。");
});
