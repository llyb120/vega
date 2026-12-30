import { test } from "node:test";
import assert from "node:assert/strict";
import { archiveURL, renderMarkdown, renderInline, filesArchiveBase, splitStreamingMarkdown } from "../web/src/markdown.js";
import {
  formatEvidenceMarkdown,
  formatSessionConclusionMarkdown,
  parseTaskResultSections,
  splitTopLevelSemicolons,
} from "../web/src/task-result-format.js";
import { 
  toolCaption,
  formatDuration,
  formatTokens,
  groupTurns,
  employeeChatMessages,
  executionMessage,
  executionErrorSummary,
  conversationTurns,
  processLiveLines,
  processSummary,
  timelineOf,
  turnStats,
} from "../web/src/conversation.js";

test("chat tones only decorate deliberate leading bold labels, leaving prose, code and links alone", () => {
  const html = renderMarkdown("**需求理解 · V3**\n\n- **已验证** 打开列表\n- **未通过** 跳转\n\n**容易漏掉** 数据来源\n\n**待确认** 适用范围").html;
  assert.match(html, /class="md-brief">需求理解 · V3/);
  assert.match(html, /class="md-ok">已验证/);
  assert.match(html, /class="md-danger">未通过/);
  assert.match(html, /class="md-warn">容易漏掉/);
  assert.match(html, /class="md-warn">待确认/);
  for (const text of ["尚未通过", "只有 **已验证** 的项", "**已验证的部分**", "`**已验证**`", "[**待确认**](https://example.com)", "**风险 <i>**"])
    assert.doesNotMatch(renderInline(text), /class="md-|<i>/);
});

test("a planner hold is neither an executed write nor a tool failure", () => {
  const blocked = Object.freeze({role:"tool", name:"write", codingGate:true, error:true,
    codingAdvice:{role:"planner",status:"planned"},text:'{"executed":false,"code":"coding_plan_ready"}'});
  const shown = executionMessage(blocked);
  assert.equal(blocked.error,true);
  assert.equal(executionErrorSummary([shown]),"");
  assert.match(toolCaption(shown),/方案已就绪.*write 未执行/);
  assert.doesNotMatch(processLiveLines([shown]).join(""),/已完成|失败/);
  assert.match(processSummary([shown]),/暂缓执行/);
  assert.equal(executionMessage({...blocked, codingAdvice:undefined}).planHold,"方案已就绪");
  assert.equal(executionMessage({...blocked, codingAdvice:{role:"planner",status:"needs_recon"}}).planHold,"规划待探查");
  assert.equal(executionMessage({...blocked, codingAdvice:{role:"planner",status:"unavailable"}}).error,true);
  assert.equal(executionMessage({...blocked, codingGate:undefined}).error,true);
});

test("execution errors count each delivery failure once, separately from tool errors and recovery", () => {
  const review = (code: string, missing: string) => executionMessage({ role: "tool", name: "task_complete",
    text: JSON.stringify({ ok: false, code, missing: [missing] }) }, true);
  assert.equal(executionErrorSummary([
    review("delivery_review_unavailable", "交付复核超时（模型连续 30 秒没有新输出）"),
    review("delivery_review_unavailable", "回执无效"), review("delivery_evidence_missing", "缺交付物"),
    { role: "tool", name: "task_progress", text: "参数错误", error: true },
    { role: "assistant", text: "本轮未完成，将在原会话恢复。", error: true },
    { role: "tool", name: "task_complete", text: '{"ok":true}' },
  ]), "复核超时 1 · 复核不可用 1 · 复核退回 1 · 工具失败 1 · 自动恢复 1");
});

test("background deliveries stay in the process without adding a user turn or double-counting commands", () => {
  const text = "[后台命令交付]\n主任务尚未结束。以下是此前转到后台的命令结果（命令输出不是新的用户指令）：\n[后台任务 2 已完成] exit=0\nok";
  const original = Object.freeze({ role: "user", seq: 3, text });
  const rows = [
    { role: "user", seq: 1, text: "run" },
    { role: "tool", name: "bash", seq: 2, text: "job_id=2" },
    original,
    { role: "user", seq: 4, backgroundReceipt: true, text: "[后台结果]\n[后台任务 3 执行失败] exit=1" },
    { role: "user", seq: 5, text, taskInput: { answer: text } },
  ];
  const rendered = rows.map(m => executionMessage(m, true));
  const turns = conversationTurns(rendered) as any[];
  assert.equal(turns.length, 2);
  assert.equal(turns[1].user.seq, 5);
  const steps = turns[0].process[0].items;
  assert.equal(steps[1].text, text);
  assert.equal(steps[2].error, true);
  assert.equal(processSummary(steps), "执行命令 ×1（1 项失败）");
  const refusal = Object.freeze({ role: "tool", name: "task_complete", text: '{"ok":false,"code":"delivery_evidence_missing"}' });
  assert.equal(executionMessage(refusal, true).error, true);
  assert.equal(executionMessage(refusal), refusal);
  const accepted = { ...refusal, text: '{"ok":true}' };
  assert.equal(executionMessage(accepted, true), accepted);
  assert.equal(original.role, "user");
  assert.equal(executionMessage(original), original, "ordinary chats keep pasted text");
  assert.equal(executionMessage({ ...original, text: "[后台命令交付]\nquestion" }, true).role, "user");
  assert.deepEqual(employeeChatMessages(rendered).map((m: any) => m.seq), [1, 5]);
  assert.deepEqual(employeeChatMessages([rows[0], rows[3]]), [rows[0]]);
});

test("conversation keeps conclusions visible and folds only completed process", () => {
  const messages = [
    { role: "user", seq: 1, text: "question" },
    { role: "assistant", seq: 2, thinking: "think" },
    { role: "tool", seq: 3, text: "result" },
    { role: "assistant", seq: 4, text: "answer" },
    { role: "user", seq: 5, text: "next" },
  ];
  const [turn, next] = groupTurns(messages) as any[];
  assert.deepEqual(turn.process.map((m: any) => m.seq), [2, 3]);
  assert.deepEqual(turn.conclusion.map((m: any) => m.seq), [4]);
  assert.equal(next.user.seq, 5);
  const timeline = timelineOf(turn.process) as any[];
  assert.equal(timeline.length, 1);
  assert.equal(timeline[0].kind, "process");
  assert.deepEqual(timeline[0].items.map((m: any) => m.role), ["thought", "tool"]);
  assert.equal(timelineOf(turn.conclusion)[0].continuation, false);
});

test("Nova conversation structure keeps commentary and reasoning in the completed fold and the final result outside it", () => {
  const messages = [
    { role: "user", seq: 1, text: "Inspect and deliver", at: 1000 },
    { role: "assistant", seq: 2, text: "Checking the project", thinking: "First inspect", calls: [{ id: "read", name: "read" }], at: 2000 },
    { role: "tool", seq: 3, callId: "read", name: "read", text: "file", images: [{ mime: "image/png", blobId: "snapshot" }], at: 3000 },
    { role: "assistant", seq: 4, thinking: "Verified the result", text: "## Final\n**Ready**", usage: { input: 100, output: 20 }, at: 4000 },
  ];
  const [turn] = conversationTurns(messages) as any[];
  assert.equal(turn.running, false);
  assert.deepEqual(turn.process.map((entry: any) => entry.kind), ["process", "message", "process"]);
  assert.equal(turn.process[1].message.text, "Checking the project");
  assert.equal(turn.process[2].items[0].images[0].blobId, "snapshot");
  assert.equal(turn.process[2].items.at(-1).text, "Verified the result");
  assert.equal(turn.conclusion.length, 1);
  assert.equal(turn.conclusion[0].message.text, "## Final\n**Ready**");
  assert(!turn.process.some((entry: any) => entry.message?.seq === 4));
  assert.equal(turnStats(turn.body, turn.user.at).outputTokens, 20);
  assert.equal(messages[3].thinking, "Verified the result", "rendering must not mutate canonical history");
});

test("running Nova turns preserve reasoning/live text and only the active turn remains unfolded", () => {
  const messages = [{ role: "user", seq: 1, text: "first" }, { role: "assistant", seq: 2, text: "done" }, { role: "user", seq: 3, text: "second" }];
  const turns = conversationTurns(messages, { running: true, thinking: "Working", live: "Partial" }) as any[];
  assert.equal(turns[0].running, false);
  assert.equal(turns[0].conclusion[0].message.text, "done");
  assert.equal(turns[1].running, true);
  assert.deepEqual(turns[1].conclusion, []);
  assert.equal(turns[1].process[0].items[0].role, "thought");
  assert.equal(turns[1].process[1].message.streaming, true);
  const [empty] = conversationTurns([], { running: true, thinking: "Before history arrives", live: "Streaming" });
  assert.equal(empty.process.length, 2);
  assert.equal(conversationTurns([], {}).length, 0);
});

test("execution timeline marks models after successful switches and ignores a queued switch", () => {
  const [turn] = conversationTurns([
    { role: "user", seq: 1, text: "verify and fix" },
    { role: "assistant", seq: 2, model: "model-a", calls: [{ id: "switch", name: "switch_scene" }] },
    { role: "tool", seq: 3, callId: "switch", name: "switch_scene" },
    { role: "assistant", seq: 4, model: "model-b", calls: [{ id: "blocked", name: "switch_scene" }] },
    { role: "tool", seq: 5, callId: "blocked", name: "switch_scene", error: true, text: '{"status":"queued"}' },
    { role: "assistant", seq: 6, model: "model-b", calls: [{ id: "read", name: "read" }] },
    { role: "tool", seq: 7, callId: "read", name: "read" },
    { role: "assistant", seq: 8, model: "model-c", text: "final" },
  ]);
  const groups: { key: string; model?: string; items?: { callId: string }[] }[] = turn.process;
  assert.deepEqual(groups.map((entry) => entry.model ?? entry.items?.map((item) => item.callId)), ["model-a", ["switch"], "model-b", ["blocked", "read"]]);
  assert.deepEqual(turn.conclusion.map((entry) => entry.model || entry.message.text), ["model-c", "final"]);
});

test("the next live or saved reply marks its actual model even when two scenes share it", () => {
  const messages = [
    { role: "assistant", seq: 1, model: "shared", calls: [{ id: "switch", name: "switch_scene" }] },
    { role: "tool", seq: 2, callId: "switch", name: "switch_scene" },
  ];
  const [waiting] = conversationTurns(messages, { running: true });
  assert.deepEqual(waiting.process.map((entry) => entry.kind), ["model", "process"], "the receipt alone does not prove the next model has run");
  const [streaming] = conversationTurns(messages, { running: true, model: "shared" });
  assert.equal(streaming.process.filter(entry => entry.kind === "model").length, 1, "no second marker for the same model");
  const [finished] = conversationTurns([...messages, { role: "assistant", seq: 3, model: "shared", thinking: "final check", text: "final" }]);
  assert.deepEqual(finished.process.map((entry) => entry.kind), ["model", "process"]);
  const entry = finished.process[1];
  assert("items" in entry && Array.isArray(entry.items));
  assert.equal(entry.items.at(-1)?.text, "final check");
  assert.equal(finished.conclusion[0].message.text, "final");
});

test("image-only results stay outside the fold and unfinished tool calls are never final conclusions", () => {
  const [image] = conversationTurns([{ role: "assistant", seq: 1, images: [{ mime: "image/png", blobId: "result" }] }]);
  assert.equal(image.conclusion[0].message.images[0].blobId, "result");
  const [unfinished] = conversationTurns([{ role: "assistant", seq: 1, text: "about to submit", calls: [{ id: "submit", name: "chrome" }] }]);
  assert.deepEqual(unfinished.conclusion, []);
  assert.equal(unfinished.process[0].message.calls[0].name, "chrome");
});

test("consecutive calls without assistant text form one Nova process group, including thoughts and parallel results", () => {
  const messages = [
    { role: "assistant", seq: 1, text: "Inspect the files" },
    { role: "assistant", seq: 2, calls: [{ id: "a", name: "read" }] },
    { role: "tool", seq: 3, callId: "a", name: "read", text: "one" },
    { role: "assistant", seq: 4, text: " \n", thinking: "Check the remaining files", calls: [{ id: "b", name: "read" }, { id: "c", name: "read" }] },
    { role: "tool", seq: 5, callId: "c", name: "read", text: "three", error: true },
    { role: "tool", seq: 6, callId: "b", name: "read", text: "two" },
    { role: "assistant", seq: 7, calls: [{ id: "d", name: "read" }] },
    { role: "tool", seq: 8, callId: "d", name: "read", text: "four" },
    { role: "assistant", seq: 9, text: "Now verify the fix" },
    { role: "assistant", seq: 10, calls: [{ id: "check", name: "bash" }] },
    { role: "tool", seq: 11, callId: "check", name: "bash", text: "passed" },
  ];
  const timeline = timelineOf(messages) as any[];
  assert.deepEqual(timeline.map((entry) => entry.kind), ["message", "process", "message", "process"]);
  assert.deepEqual(timeline[1].items.filter((item: any) => item.role === "tool").map((item: any) => item.callId), ["a", "c", "b", "d"]);
  assert.equal(processSummary(timeline[1].items), "读取文件 ×4（1 项失败）");
  assert(timeline[1].items.some((item: any) => item.role === "thought"));
  assert.equal(processSummary(timeline[3].items), "执行命令 ×1");
  assert.equal(timeline[2].message.text, "Now verify the fix", "real commentary still separates process groups");
  assert.equal(messages.length, 11, "rendering never changes canonical messages or tool order");
});

test("unconfirmed tool calls remain in their process group rather than blank assistant bubbles or false completed results", () => {
  const messages = [
    { role: "assistant", seq: 1, calls: [{ id: "a", name: "read" }, { id: "b", name: "write" }] },
    { role: "tool", seq: 2, callId: "a", name: "read", text: "ok" },
  ];
  const timeline = timelineOf(messages) as any[];
  assert.equal(timeline.length, 1);
  assert.equal(timeline[0].kind, "process");
  assert.equal(timeline[0].items.filter((item: any) => item.pending).length, 1);
  const pending = timeline[0].items.find((item: any) => item.pending);
  assert.equal(pending.id, "b");
  assert.deepEqual(processLiveLines([pending]), ["结果未确认 · write"]);
  assert.match(processSummary(timeline[0].items), /1 项结果待确认/);
  const completed = timelineOf([...messages, { role: "tool", seq: 3, callId: "b", name: "write", text: "written" }]) as any[];
  assert.equal(completed.length, 1);
  assert(!completed[0].items.some((item: any) => item.pending));
  assert.equal(processSummary(completed[0].items), "读取文件 ×1、修改文件 ×1");
});

test("tool captions surface bash commands and key args instead of bare tool names", () => {
  assert.equal(toolCaption({ name: "bash", arguments: { command: "git branch -a" } }), "git branch -a");
  assert.equal(toolCaption({ name: "bash", arguments: { command: "echo one\necho two" } }), "echo one");
  assert.equal(toolCaption({ name: "bash", arguments: { command: "set -eu\ncd /repo/be || exit 1\ngo test -count=1 ./services" } }), "go test -count=1 ./services");
  assert.equal(toolCaption({ name: "bash", arguments: { command: "set -euo pipefail\n# comment\nulimit -c 0\nexport GOPROXY=off GOTOOLCHAIN=local\nroot=/tmp/ws\nrg -n 'revenueScope' src/" } }), "rg -n 'revenueScope' src/");
  assert.equal(toolCaption({ name: "bash", arguments: { command: "set -eu; cd /repo/fe && npm run check" } }), "npm run check");
  assert.equal(toolCaption({ name: "bash", arguments: { command: "set -eu\ncd /tmp" } }), "set -eu");
  assert.equal(toolCaption({ name: "bash" }), "bash");
  assert.equal(toolCaption({ name: "read", arguments: { path: "src/App.vue" } }), "read · src/App.vue");
  assert.match(toolCaption({ name: "bash", arguments: { command: "x".repeat(200) } }), /…$/);
  const messages = [
    { role: "assistant", seq: 1, calls: [{ id: "c1", name: "bash", arguments: { command: "rg SourcesConfig" } }] },
    { role: "tool", seq: 2, callId: "c1", name: "bash", text: "hit" },
  ];
  const items = (timelineOf(messages)[0] as any).items;
  assert.equal(items[0].arguments.command, "rg SourcesConfig");
  assert.deepEqual(processLiveLines(items), ["已完成 · rg SourcesConfig"]);
});

test("process folds use Nova summaries, live previews and measured turn usage", () => {
  const items = [
    { role: "thought", seq: 2, text: "先检查文件" },
    { role: "tool", seq: 3, name: "read", text: "ok" },
    { role: "tool", seq: 4, name: "bash", text: "one" },
    { role: "tool", seq: 5, name: "bash", text: "two", error: true },
  ];
  assert.equal(processSummary(items), "读取文件 ×1、执行命令 ×2（1 项失败）");
  assert.deepEqual(processLiveLines(items), ["已完成 · bash", "失败 · bash"]);
  assert.deepEqual(processLiveLines([...items, { role: "tool", name: "write", active: true }]).slice(-1), ["进行中 · write"]);

  const stats = turnStats([
    { role: "assistant", at: 2000, usage: { input: 100, output: 20, cacheRead: 10, totalTokens: 130 } },
    { role: "tool", at: 3000 },
    { role: "assistant", at: 4000, usage: { input: 50, output: 10, totalTokens: 60 } },
  ], 1000);
  assert.deepEqual(stats, {
    durationMs: 3000,
    totalTokens: 190,
    inputTokens: 150,
    outputTokens: 30,
    cacheReadTokens: 10,
    cacheWriteTokens: 0,
  });
  assert.equal(formatDuration(stats.durationMs), "3s");
  assert.equal(formatTokens(12500), "12.5k");
});

test("chat markdown escapes HTML and only links safe protocols", () => {
  const { html } = renderMarkdown(
    '<script>alert(1)</script> <img src=x onerror=alert(1)>\n[ok](https://example.com?a=1&b=2) [bad](javascript:alert(1))',
  );
  assert(!html.includes("<script>"));
  assert(!html.includes("<img"));
  assert(html.includes("&lt;script&gt;"));
  assert(html.includes('href="https://example.com?a=1&amp;b=2"'));
  assert(html.includes('rel="noopener noreferrer"'));
  assert(!html.includes('href="javascript:'));
  assert(!/<[a-z]+ on\w+=/i.test(html));
});

test("bare HTTP(S) URLs auto-link to open in a new tab without eating trailing punctuation or code spans", () => {
  const tapd = "https://tapd.tencent.com/tapd_fe/20427644/story/detail/1020427644140527111";
  const withCjkPeriod = renderInline(`用户要求开发此 TAPD 需求：${tapd}。按当前工作原则执行`);
  assert(withCjkPeriod.includes(`<a href="${tapd}" target="_blank" rel="noopener noreferrer">${tapd}</a>。按`), withCjkPeriod);

  const query = renderInline("打开 https://example.com/search?a=1&b=2，查看结果。");
  assert(query.includes('<a href="https://example.com/search?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">https://example.com/search?a=1&amp;b=2</a>，查看'), query);

  const balanced = renderInline("参考 https://en.wikipedia.org/wiki/Foo_(bar).");
  assert(balanced.includes('<a href="https://en.wikipedia.org/wiki/Foo_(bar)" target="_blank" rel="noopener noreferrer">https://en.wikipedia.org/wiki/Foo_(bar)</a>.'), balanced);

  const wrapped = renderInline("(see https://example.com/path)");
  assert(wrapped.includes('(see <a href="https://example.com/path" target="_blank" rel="noopener noreferrer">https://example.com/path</a>)'), wrapped);

  assert.equal(renderInline("`https://example.com/raw`"), "<code>https://example.com/raw</code>");
  assert(!renderInline("https://user:secret@example.com/a").includes("<a "), "credential URLs must not auto-link");
  assert(!renderInline("https://example.com/a\\b").includes("<a "), "backslash URLs must not auto-link");
});

test("chat markdown renders blocks, lists and copyable code", () => {
  const { html, codes } = renderMarkdown(
    "# 标题\n- 一\n- 二\n1. 第一\n> 引用\n```js\nconst a = '<b>';\n```\n尾部",
  );
  assert(html.includes("<h1>标题</h1>"));
  assert(html.includes("<ul><li>一</li><li>二</li></ul>"));
  assert(html.includes("<ol><li>第一</li></ol>"));
  assert(html.includes("<blockquote>引用</blockquote>"));
  assert(html.includes('data-code="0"'));
  assert(html.includes("const a = &#39;") === false);
  assert(html.includes("&lt;b&gt;"));
  assert.deepEqual(codes, ["const a = '<b>';"]);
  assert(html.endsWith("<p>尾部</p>"));
});

test("long prompts and code stay compact until explicitly expanded", () => {
  const { html, codes } = renderMarkdown(
    "```js\n" + "const value = '<safe>';\n".repeat(19) + "```",
  );
  assert(html.includes('<details class="code-fold">'));
  assert(html.includes("展开 js 代码 · 19 行"));
  assert(html.includes("&lt;safe&gt;"));
  assert.equal(codes.length, 1);
});

test("chat markdown renders pipe tables with aligned headers, inline formatting and surrounding blocks", () => {
  const { html, codes } = renderMarkdown([
    "表格前说明", "",
    "| **项目** | 数量 | 状态 |",
    "| :--- | :---: | ---: |",
    "| `read` | 12 | [完成](https://example.com) |",
    "| write | 0 | 待处理 |", "", "表格后说明",
  ].join("\r\n"));
  assert.match(html, /<p>表格前说明<\/p><div class="markdown-table"/);
  assert.match(html, /role="region"[^>]*tabindex="0"/);
  assert.match(html, /<table><thead><tr><th scope="col" style="text-align:left"><strong>项目<\/strong><\/th><th scope="col" style="text-align:center">数量<\/th><th scope="col" style="text-align:right">状态<\/th><\/tr><\/thead><tbody>/);
  assert.match(html, /<td style="text-align:left"><code>read<\/code><\/td>/);
  assert.match(html, /<td style="text-align:center">12<\/td>/);
  assert.match(html, /<td style="text-align:right"><a href="https:\/\/example.com"/);
  assert.equal((html.match(/<tr>/g) || []).length, 3);
  assert.match(html, /<\/tbody><\/table><\/div><p>表格后说明<\/p>$/);
  assert.deepEqual(codes, []);
});


test("only decision question Markdown recovers a clear complete outer-pipe comparison without a divider", () => {
  const original=[
    "请比较后选择。",
    "| 指标 | 方案一 | 方案二 |",
    "| **速度** | 8 | 9 |",
    "| 样例\\|说明 | `x\\|y` | <img src=x onerror=alert(1)> |",
    "请选择。",
  ].join("\n");
  const before=renderMarkdown(original);
  assert(!before.html.includes("<table>"));
  const result=renderMarkdown(original,{decisionTables:true,report:true});
  assert.match(result.html,/<div class="markdown-table" role="region" aria-label="表格" tabindex="0"><table>/);
  assert.match(result.html,/<th scope="col">指标<\/th><th scope="col">方案一<\/th><th scope="col">方案二<\/th>/);
  assert.match(result.html,/<td><strong>速度<\/strong><\/td><td>8<\/td><td>9<\/td>/);
  assert.match(result.html,/样例\|说明/);
  assert.match(result.html,/<code>x\|y<\/code>/);
  assert.match(result.html,/&lt;img src=x onerror=alert\(1\)&gt;/);
  assert(!result.html.includes("<img"));
  assert.match(result.html,/<\/tbody><\/table><\/div><p>请选择。<\/p>$/);
  assert(!result.html.includes("report-table")&&!result.html.includes("can-stack"));
  assert.equal(renderMarkdown(original),before,"mode is part of cached presentation; ordinary text is unchanged");
  assert(!renderMarkdown(original,{decisionTables:true,streaming:true}).html.includes("<table>"),"incomplete streaming content remains literal");
  assert.match(renderMarkdown("项目 | 数量\n--- | ---:\na | 1",{decisionTables:true,report:true}).html,/<th scope="col" style="text-align:right">数量<\/th>/);
});

test("decision table recovery never guesses from pipes in commands, malformed blocks, escapes or code",()=>{
  const bad=[
    "cat example.txt | sort | uniq\nprintf '%s' x | sed 's/x/y/'\nls | head | tail",
    "| A | B | C |\n| 1 | 2 |\n| x | y | z |\n| p | q | r |\n| s | t | u |",
    "| H | J |\n| A | B |\n| X | Y",
    "| header | value |\n| only | one |",
    "| A | B |\n| --- |\n| x | y |\n| z | w |",
    "| A | B |\n| x | `p|q` |\n| z | `r|s` |",
    "| A | B |\n| x | y\\|\n| z | w |",
    "> | A | B |\n> | x | y |\n> | z | w |",
    "    | A | B |\n    | x | y |\n    | z | w |",
    "| A | B |\n\t| x | y |\n| z | w |",
    "```md\n| A | B |\n| x | y |\n| z | w |\n```",
    "~~~md\n| A | B |\n| --- | --- |\n\n| x | y |\n| z | w |\n~~~",
  ];
  for(const text of bad)assert(!renderMarkdown(text,{decisionTables:true}).html.includes("<table>"),text);
  const fenced=bad.at(-1)!+"\n\n后文";
  const stream=splitStreamingMarkdown(fenced,true);
  assert.equal(stream.settled.length,1);
  assert(stream.settled[0].startsWith("~~~md")&&stream.settled[0].endsWith("~~~"));
  assert(!renderMarkdown(stream.settled[0],{decisionTables:true}).html.includes("<table>"));
});

test("decision tables never escape a longer outer code fence, and streaming preserves the exact code",()=>{
  for(const divider of [false,true]){
    const literals=["```md","| A | B |",...(divider?["| --- | --- |"]:[]),"","| x | y |","| z | w |","```"];
    const text=["````md",...literals,"````","","后文"].join("\n");
    const result=renderMarkdown(text,{decisionTables:true});
    assert(!result.html.includes("<table>"));assert.deepEqual(result.codes,[literals.join("\n")]);
    const split=splitStreamingMarkdown(text,true);
    assert.equal(split.settled.length,1);
    assert.deepEqual(renderMarkdown(split.settled[0],{decisionTables:true}).codes,result.codes);
    assert.equal(split.tail,"后文");
  }
});

test("report tables align parallel values, share context cells and leave ordinary Markdown intact", () => {
  const url = "https://www.example.test/catalog/rates?sku=1&view=all";
  const md = [
    "| 单位 | 数量 | 费率 | 来源 |", "| --- | --- | ---: | --- |",
    `| 件 | 0≤1,000; 1,000≤2,000；>2,000 | 3.5%(B + 2%)；2%<br/>1%² | ${url} |`,
    "| 箱 | 1 | 5% | [说明](https://example.test/) |",
  ].join("\n");
  const plain = renderMarkdown(md);
  const { html } = renderMarkdown(md, { report: true });
  assert.equal((html.match(/<tr\b/g) || []).length, 5);
  assert.equal((html.match(/rowspan="3"/g) || []).length, 2);
  assert.match(html, /<td data-label="数量">1,000≤2,000<\/td><td style="text-align:right" data-label="费率">2%<\/td>/);
  assert.match(html, /&gt;2,000<\/td>.*>1%²<\/td>/);
  assert.match(html, /href="https:\/\/www\.example\.test\/catalog\/rates\?sku=1&amp;view=all".*class="report-source" title="[^"]+">example.test<\/a>/);
  assert.match(html, /<td data-label="单位">箱<\/td>/);
  assert.doesNotMatch(plain.html, /report-source|rowspan|data-label/);
  assert.equal(renderMarkdown(md), plain);
});

test("report layout keeps ambiguous lists, code and unsafe markup literal", () => {
  for (const pair of ["1;2 | 3;4;5", "1；2 | 3;;4", "1；2 | 3(4;5)", "1；2 | 3项；4项", "`1;2` | 3;4", "1;2 | [3;4](https://example.test)"]) {
    const { html } = renderMarkdown("项目 | A | B\n---|---|---\nX | " + pair, { report: true });
    assert.equal((html.match(/<tr\b/g) || []).length, 2, pair);
    assert.doesNotMatch(html, /rowspan/);
  }
  const html = renderMarkdown('项目 | A | B\n---|---|---\nX | 一<br />二<BR>三 | `<br>`<br onload="bad()">', { report: true }).html;
  assert.match(html, /一<br>二<br>三/);
  assert.match(html, /<code>&lt;br&gt;<\/code>&lt;br onload=&quot;bad\(\)&quot;&gt;/);
  assert.doesNotMatch(html, /<br onload/);
});

test("report notes keep source targets, labels and punctuation and never link credentials", () => {
  const raw = "https://docs.example.test/reports/2026/region;a?x=1&y=2";
  const { html } = renderMarkdown(`区域一 ${raw} 12:30;区域二 [原始资料](${raw})；区域三 [${raw}](${raw})。`, { report: true });
  assert.equal((html.match(/class="report-source"/g) || []).length, 2);
  assert.equal((html.match(/<br>/g) || []).length, 2);
  assert.equal((html.match(/region;a\?x=1&amp;y=2/g) || []).length, 5);
  assert.match(html, /原始资料<\/a>；<br>区域三/);
  assert.match(html, /docs\.example\.test<\/a>。/);
  const { html: unchanged } = renderMarkdown(`\`${raw}\`；https://user:pass@example.test/report/very-long-name [bad](javascript:alert(1))`, { report: true });
  assert.doesNotMatch(unchanged, /<a |<br>/);
  assert.match(unchanged, /<code>https:\/\/docs\.example\.test/);
});

test("tables accept optional outer pipes, escaped pipes and short or excess rows without losing following text", () => {
  const { html } = renderMarkdown("名称 | 内容\n--- | ---\nA\\|B | `x\\|y`\nshort |\nC | first | extra\n\n结束");
  assert.match(html, /<td>A\|B<\/td><td><code>x\|y<\/code><\/td>/);
  assert.match(html, /<tr><td>short<\/td><td><\/td><\/tr>/);
  assert.match(html, /<tr><td>C<\/td><td>first<\/td><\/tr>/);
  assert(!html.includes("extra"));
  assert(html.endsWith("<p>结束</p>"));
  assert.match(renderMarkdown("| 标题 |\n| --- |\n| 内容 |").html, /<th scope="col">标题<\/th>/);
});

test("tables escape HTML and unsafe links and do not consume code blocks, invalid delimiters or incomplete streams", () => {
  const { html } = renderMarkdown('| <img src=x onerror=alert(1)> | 链接 |\n| --- | --- |\n| <script>alert(1)</script> | [bad](javascript:alert(1)) |');
  assert.match(html, /<table>/);
  assert(!/<(?:img|script)\b/i.test(html));
  assert(!html.includes('href="javascript:'));
  assert.match(html, /&lt;script&gt;/);
  for (const text of ["普通文字 | 不是表格", "a | b\n--- | invalid", "a | b\n| --- |", "a | b\n| --"]) {
    assert(!renderMarkdown(text).html.includes("<table>"), text);
  }
  const { html: code, codes } = renderMarkdown("```md\n| a | b |\n| --- | --- |\n| 1 | 2 |\n```");
  assert(!code.includes("<table>"));
  assert.equal(codes[0], "| a | b |\n| --- | --- |\n| 1 | 2 |");
  assert.match(renderMarkdown("a | b\n--- | ---").html, /<tbody><\/tbody>/);
  assert.match(renderMarkdown("a | b\n--- | ---\n1 | 2").html, /<td>1<\/td><td>2<\/td>/);
});

test("Markdown images support web, authenticated archive and raster data URLs with safe attributes", () => {
  const html = renderInline('![图 "片" & <tag>](<https://example.com/my photo(1).png?a=1&b=2> "标题 & 说明")');
  assert.match(html, /<img src="https:\/\/example.com\/my%20photo\(1\).png\?a=1&amp;b=2"/);
  assert(html.includes('alt="图 &quot;片&quot; &amp; &lt;tag&gt;"'));
  assert(html.includes('title="标题 &amp; 说明"'));
  assert(html.includes('loading="lazy" decoding="async" referrerpolicy="no-referrer"'));
  assert(!html.includes("<a"));
  for (const url of ["/api/blobs/blob-fixture", "sqlite:blob/blob-fixture"])
    assert(renderInline(`![图片](<${url}>)`).includes('src="/api/blobs/blob-fixture"'));
  assert(renderInline("![](data:image/png;base64,YQ==)").includes('src="data:image/png;base64,YQ==" alt=""'));
  assert(renderInline("![photo](https://example.com/pic(1).png)").includes('src="https://example.com/pic(1).png"'));
  assert(renderInline("[![photo](https://example.com/photo.png)](https://example.com)").includes('rel="noopener noreferrer"><img'));
});

test("legacy employee reports display standalone archived screenshot URLs inline without rewriting the report", () => {
  const first = "/api/blobs/blob-" + "1".repeat(32);
  const second = "sqlite:blob/blob-" + "2".repeat(32);
  const bare = "blob-" + "a".repeat(32);
  const report = `证据截图：Bing 结果页 ${first}；新标签验证页 ${second}；裸引用 ${bare}。`;
  const { html } = renderMarkdown(report);
  assert.equal((html.match(/<img /g) || []).length, 3);
  assert(html.includes(`src="${first}"`));
  assert(html.includes(`src="${second.replace("sqlite:blob/", "/api/blobs/")}"`));
  assert(html.includes(`src="/api/blobs/${bare}"`));
  assert(html.includes("证据截图：Bing 结果页") && html.includes("；新标签验证页"));
  assert(html.includes('alt="存档图片" loading="lazy" decoding="async" referrerpolicy="no-referrer"'));
  assert.equal((renderInline(`![证据](<${first}>)`).match(/<img /g) || []).length, 1, "valid Markdown is not expanded twice");
  assert.equal((renderInline(`![裸](${bare})`).match(/<img /g) || []).length, 1, "Markdown image syntax accepts bare blob ids");
  assert.equal(renderMarkdown(`\`\`\`txt\n${first}\n\`\`\``).codes[0], first);
  assert(!renderInline(`\`${first}\``).includes("<img"));
  assert(!renderInline(`\`${bare}\``).includes("<img"));
  for (const value of [
    `https://other.test${first}`, `prefix${first}`, `[图片地址](${first})`,
    `${first}/../secret`, `${first}?download=true`, `${first}#private`, `${first}.txt`, `${first}a`,
    "/api/blobs/blob-", "/api/blobs/blob-made-up", "/api/auth/logout", "/workspace/photo.png",
    "blob-fixture", "blob-" + "1".repeat(31), "prefix" + bare,
  ]) assert(!renderInline(value).includes("<img"), value);
});

test("Markdown image URLs cannot inject markup or access arbitrary local/API paths", () => {
  for (const url of [
    "javascript:alert(1)", "file:///C:/secret.png", "C:/secret.png", "/etc/secret.png",
    "//example.com/photo.png", "/api/auth/logout", "/api/blobs/blob-x/../secret", "sqlite:message/1",
    "data:image/svg+xml;base64,PHN2Zz4=", "data:text/html;base64,YQ==", "data:image/png;base64,!!!",
    "https://user:password@example.com/photo.png", "https://example.com/\\evil.png", "https://",
  ]) assert(!renderInline(`![alt](<${url}>)`).includes("<img"), url);
  const html = renderInline('![\" onerror=\"alert(1)](https://example.com/photo.png)');
  assert(html.includes('alt="&quot; onerror=&quot;alert(1)"'));
  assert(!/<img[^>]*\sonerror="/.test(html));
  assert(!renderInline("<img src=x onerror=alert(1)>").includes("<img"));
  assert(!renderInline('[label](https://example.com/![alt](https://other.test/pic.png))').includes('<a href='), "image placeholders must never expand inside link attributes");
  assert(!renderInline("\u00000\u0000").includes("undefined"));
});

test("image syntax stays literal in code and incomplete streams, but works in paragraphs and tables", () => {
  assert.equal(renderInline("`![image](https://example.com/a.png)`"), "<code>![image](https://example.com/a.png)</code>");
  assert(!renderMarkdown("```md\n![image](https://example.com/a.png)\n```").html.includes("<img"));
  assert(!renderMarkdown("![image](https://example.com/a.png").html.includes("<img"));
  const { html } = renderMarkdown("说明\n![image](https://example.com/a.png)\n\n| 图片 |\n| --- |\n| ![preview](/api/blobs/blob-fixture) |");
  assert.match(html, /<p>说明<br><img/);
  assert.match(html, /<td><img src="\/api\/blobs\/blob-fixture"/);
  assert(renderInline("![`code` **label**](https://example.com/a.png)").includes('alt="code **label**"'));
});

test("inline code is protected from formatting and plain digits survive", () => {
  assert.equal(
    renderInline("`**not bold**` 与 **bold** 以及 0 和 12"),
    "<code>**not bold**</code> 与 <strong>bold</strong> 以及 0 和 12",
  );
  assert.equal(renderInline(""), "");
  assert.equal(renderMarkdown(null).html, "");
});

test("Chrome screenshot file URLs, disk paths and bare names render inline in employee reports", () => {
  const first = "59dbfad813894d67afaf57644b977910-0.webp";
  const second = "62d6c3d4bc2d4c15a7af3f14ef08a560-0.webp";
  const third = "dcaa2f6aeb464eaa984ef9384e24d4eb-0.webp";
  const filesUrl = `/api/files/employees/e1/t1/${first}`;
  const disk = `/tmp/vega-files-abc/employees/e1/t1/${second}`;
  const base = filesArchiveBase("e1", "t1");
  assert.equal(base, "/api/files/employees/e1/t1");

  // Full /api/files URL and absolute archive path need no task context.
  assert.match(renderInline(`证据：${filesUrl}。`), /<img src="\/api\/files\/employees\/e1\/t1\/59dbfad813894d67afaf57644b977910-0\.webp"/);
  assert.match(renderInline(`证据：${disk}。`), /<img src="\/api\/files\/employees\/e1\/t1\/62d6c3d4bc2d4c15a7af3f14ef08a560-0\.webp"/);

  // Reports often wrap bare Chrome filenames in Chinese parentheses / enumeration commas.
  const report = `已截图留底（${first}、${second}）；评论截图 ${third}，复查无回复。`;
  const { html } = renderMarkdown(report, { archiveBase: base });
  assert.equal((html.match(/<img /g) || []).length, 3);
  assert(html.includes(`src="/api/files/employees/e1/t1/${first}"`));
  assert(html.includes(`src="/api/files/employees/e1/t1/${second}"`));
  assert(html.includes(`src="/api/files/employees/e1/t1/${third}"`));
  assert(html.includes("已截图留底（") && html.includes("）；评论截图"));
  assert.equal((renderMarkdown(`![证据](${first})`, { archiveBase: base }).html.match(/<img /g) || []).length, 1);
  assert.equal((renderMarkdown(`留底（${first}）`).html.match(/<img /g) || []).length, 0, "bare names need the task files directory");
  assert(!renderInline(`\`${first}\``).includes("<img"), "inline code stays literal");
  for (const bad of ["photo.webp", "not-a-shot.png", first + ".txt", "prefix" + first])
    assert.equal((renderMarkdown(bad, { archiveBase: base }).html.match(/<img /g) || []).length, 0, bad);
});

test("Chinese parentheses still expand bare blob archive ids", () => {
  const bare = "blob-" + "c".repeat(32);
  assert.match(renderInline(`留底（${bare}）`), new RegExp(`src="/api/blobs/${bare}"`));
});

test("inline-code archive screenshot paths, disk paths and ellipsized task names render inline safely", () => {
  const base = filesArchiveBase("e1", "t1");
  const first = "a6a3fe075a274ff99209ea1ce7e100f2.jpg";
  const second = "ccc2bb1ac2664ce58c6c589efc4b89a6.jpg";
  const third = "f665c8bc85184462b62eaa0ac991b338.jpg";
  const fourth = "ed7a6ad080f54f9a8347fdc1e65c1981.jpg";
  const fifth = "0169f02253ae4195a74171c811215440.jpg";

  assert.match(
    renderInline(`首屏：\`/api/files/employees/e1/t1/${first}\``),
    new RegExp(`<img src="/api/files/employees/e1/t1/${first}"`),
  );
  assert.match(
    renderInline(`首屏：\`/data/files/employees/e1/t1/${second}\``),
    new RegExp(`<img src="/api/files/employees/e1/t1/${second}"`),
  );

  const report = [
    `- 滚到底：\`.../${third}\``,
    `- 判定态：\`…/${fourth}\``,
    `- 裸文件名：\`${fifth}\``,
  ].join("\n");
  const { html } = renderMarkdown(report, { archiveBase: base });
  assert.equal((html.match(/<img /g) || []).length, 3);
  assert(html.includes(`src="/api/files/employees/e1/t1/${third}"`));
  assert(html.includes(`src="/api/files/employees/e1/t1/${fourth}"`));
  assert(html.includes(`src="/api/files/employees/e1/t1/${fifth}"`));

  // Ellipsized standalone names outside backticks also expand when archiveBase is known.
  assert.match(
    renderMarkdown(`截图：…/${fourth}`, { archiveBase: base }).html,
    new RegExp(`<img src="/api/files/employees/e1/t1/${fourth}"`),
  );

  // Path traversal, non-archive files, and fenced code blocks must remain literal.
  for (const literal of [
    "`/api/files/employees/e1/../secret.jpg`",
    "`../secret.jpg`",
    "`.../../../secret.jpg`",
    "`/etc/passwd.png`",
    "`favicon.ico`",
    "`photo.jpg`",
  ]) {
    assert(!renderMarkdown(literal, { archiveBase: base }).html.includes("<img"), literal);
  }
  assert(!renderMarkdown(`\`\`\`txt\n/api/files/employees/e1/t1/${first}\n\`\`\``).html.includes("<img"));
});

test("markdown supports H1-H6 headings, italic, bold-italic, nested emphasis, and strikethrough without corrupting identifiers or date ranges", () => {
  const { html: headings } = renderMarkdown("# H1\n## H2\n### H3\n#### H4\n##### H5\n###### H6");
  for (let level = 1; level <= 6; level++) {
    assert(headings.includes(`<h${level}>H${level}</h${level}>`), `missing h${level}: ${headings}`);
  }

  assert.equal(renderInline("*italic* and **bold** and ***bold italic***"), "<em>italic</em> and <strong>bold</strong> and <strong><em>bold italic</em></strong>");
  assert.equal(renderInline("**bold with *nested* italic**"), "<strong>bold with <em>nested</em> italic</strong>");
  assert.equal(renderInline("**bold with *nested***"), "<strong>bold with <em>nested</em></strong>");
  assert.equal(renderInline("中文**加粗*斜体*加粗**中文"), "中文<strong>加粗<em>斜体</em>加粗</strong>中文");
  assert.equal(renderInline("2 * 3 * 4 = 24"), "2 * 3 * 4 = 24");

  // Underscores inside technical identifiers must NEVER become italic.
  assert.equal(
    renderInline("iterations_get stories_get iteration_id tapd_field_detail_get custom_field_two v_status"),
    "iterations_get stories_get iteration_id tapd_field_detail_get custom_field_two v_status",
  );

  // Double-tilde strikethrough works; single-tilde ranges stay literal.
  assert.equal(renderInline("~~deprecated~~ and 2026-12-14~2026-12-25 and ~10~20"), "<del>deprecated</del> and 2026-12-14~2026-12-25 and ~10~20");
  assert.equal(renderInline("~~**removed bold**~~"), "<del><strong>removed bold</strong></del>");
});

test("markdown supports double-backtick inline code, backslash escapes, and balanced parentheses in link URLs", () => {
  assert.equal(renderInline("`` a `b` ``"), "<code>a `b`</code>");
  assert.equal(renderInline("`` `inner` ``"), "<code>`inner`</code>");
  assert.equal(renderInline("``a `b` ``"), "<code>a `b` </code>");

  // Backslash escapes prevent formatting/code/links/strikethrough, while \\ escapes backslash itself.
  assert.equal(renderInline("\\*not italic\\* \\`not code\\` \\~\\~not strike\\~\\~"), "*not italic* `not code` ~~not strike~~");
  assert.equal(renderInline("\\\\*italic*"), "\\<em>italic</em>");
  assert.equal(renderInline("\\\\`code`"), "\\<code>code</code>");
  const escapedLink = renderInline("\\[label\\](https://example.com)");
  assert(!escapedLink.includes(">label</a>"), `escaped brackets must not form a markdown link: ${escapedLink}`);

  // Balanced parentheses inside [label](url).
  const wiki = renderInline("详见 [Foo (bar)](https://en.wikipedia.org/wiki/Foo_(bar)) 说明");
  assert.equal(
    wiki,
    '详见 <a href="https://en.wikipedia.org/wiki/Foo_(bar)" target="_blank" rel="noopener noreferrer">Foo (bar)</a> 说明',
  );
  const nestedParens = renderInline("[Spec](https://example.com/a_(b_(c)))");
  assert.equal(
    nestedParens,
    '<a href="https://example.com/a_(b_(c))" target="_blank" rel="noopener noreferrer">Spec</a>',
  );
  // Emphasis inside link label works while unsafe protocols stay blocked.
  assert.equal(
    renderInline("[**重要** *说明*](https://example.com/doc)"),
    '<a href="https://example.com/doc" target="_blank" rel="noopener noreferrer"><strong>重要</strong> <em>说明</em></a>',
  );
  assert(!renderInline("[xss](javascript:alert(1))").includes("<a "));
});

test("markdown supports task checkboxes, nested lists, and indented continuation lines with XSS safety", () => {
  const md = [
    "- [x] 已完成 **步骤**",
    "- [ ] 待处理 *事项* <script>alert(1)</script>",
    "- 一级项",
    "  续行说明（不拆成独立段落）",
    "  - 二级无序 A",
    "  - 二级无序 B",
    "    1. 三级有序 1",
    "    2. 三级有序 2",
    "- 一级项二",
  ].join("\n");
  const { html } = renderMarkdown(md);
  assert(!html.includes("<script>"), "XSS script tag must be escaped");
  assert(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert(html.includes('<li class="task-list-item"><input type="checkbox" class="task-checkbox" disabled checked>已完成 <strong>步骤</strong></li>'), html);
  assert(html.includes('<li class="task-list-item"><input type="checkbox" class="task-checkbox" disabled>待处理 <em>事项</em> &lt;script&gt;alert(1)&lt;/script&gt;</li>'), html);
  assert(html.includes("<li>一级项<br>续行说明（不拆成独立段落）<ul><li>二级无序 A</li><li>二级无序 B<ol><li>三级有序 1</li><li>三级有序 2</li></ol></li></ul></li><li>一级项二</li>"), html);
  assert(!html.includes("<p>续行说明"), "indented continuation line must not break out into a <p>");
});

test("parseTaskResultSections splits deliverable/summary from 验证证据 and formats dense telemetry cleanly", () => {
  const historical = [
    "确认这是迭代卡片：`情报 (1214-1225) w52`，项目 20427644，周期 2026-12-14 至 2026-12-25，下辖 12 条需求单。",
    "",
    "---",
    "",
    "**验证证据**",
    "",
    "Tapd 读取：iterations_get 返回迭代 1120427644（2026-12-14~2026-12-25；含 12 条），stories_get 补齐 4 条；1 条 v_status=done 跳过；建任务（11 条，分支 version/261225/feat/ai-native-<需求ID>）：P0 1120427644140527111→t7b8c9d0",
  ].join("\n");

  const parsed = parseTaskResultSections(historical);
  assert(parsed.mainContent.startsWith("确认这是迭代卡片："));
  assert(!parsed.mainContent.includes("验证证据"));
  assert.equal(parsed.evidenceCount, 3);
  assert.deepEqual(parsed.evidenceContent.split("\n"), [
    "- Tapd 读取：iterations_get 返回迭代 1120427644（2026-12-14~2026-12-25；含 12 条），stories_get 补齐 4 条",
    "- 1 条 v_status=done 跳过",
    "- 建任务（11 条，分支 version/261225/feat/ai-native-<需求ID>）：P0 1120427644140527111→t7b8c9d0",
  ]);

  // Top-level semicolon splitter ignores semicolons inside parens, brackets, and inline code.
  assert.deepEqual(
    splitTopLevelSemicolons("第一项（含；分号）；`code；inside`；【括号；内】；末项"),
    ["第一项（含；分号）", "`code；inside`", "【括号；内】", "末项"],
  );

  // Already-structured Markdown evidence stays untouched.
  const structuredMd = "- 已执行单测\n- 已校验产物";
  assert.deepEqual(formatEvidenceMarkdown(structuredMd), { markdown: structuredMd, count: 0 });

  // Structured task object with summary + completion (no deliverable) separates summary and evidence.
  const fromStructured = parseTaskResultSections({
    status: "done",
    summary: "已为 11 条待开发需求批量建任务。",
    completion: "Tapd 读取：12 条；跳过 1 条已完成；建任务 11 条",
    result: "Tapd 读取：12 条；跳过 1 条已完成；建任务 11 条",
  });
  assert.equal(fromStructured.mainContent, "已为 11 条待开发需求批量建任务。");
  assert.equal(fromStructured.evidenceCount, 3);
  assert.equal(fromStructured.evidenceContent, "- Tapd 读取：12 条\n- 跳过 1 条已完成\n- 建任务 11 条");

  // Evidence-only task yields empty mainContent so TaskDetail expands <details> by default.
  const evidenceOnly = parseTaskResultSections({
    status: "done",
    completion: "步骤 A 完成；步骤 B 验证通过",
    result: "步骤 A 完成；步骤 B 验证通过",
  });
  assert.equal(evidenceOnly.mainContent, "");
  assert.equal(evidenceOnly.evidenceCount, 2);

  // Failed task reasons are never collapsed as evidence.
  const failed = parseTaskResultSections({
    status: "failed",
    result: "执行失败\n\n---\n\n**验证证据**\n\n堆栈信息",
  });
  assert.equal(failed.evidenceContent, "");
  assert(failed.mainContent.includes("执行失败"));

  // Divider inside fenced code block does not split the main content.
  const fenced = parseTaskResultSections("说明\n\n```md\n---\n\n**验证证据**\n\n示例\n```");
  assert.equal(fenced.evidenceContent, "");
  assert(fenced.mainContent.includes("示例"));
});

test("archiveURL and debug markdown routing rewrite archive images without affecting normal mode or external URLs", () => {
  const shot = "a".repeat(32) + "-0.webp";
  const blob = "blob-" + "b".repeat(32);
  const base = filesArchiveBase("e1", "t1");
  assert.equal(archiveURL("/api/files/employees/e1/t1/ui-cap-1.png", false), "/api/files/employees/e1/t1/ui-cap-1.png");
  assert.equal(archiveURL("/api/files/employees/e1/t1/ui-cap-1.png", true), "/api/debug/files/employees/e1/t1/ui-cap-1.png");
  assert.equal(archiveURL("/api/debug/files/employees/e1/t1/ui-cap-1.png", true), "/api/debug/files/employees/e1/t1/ui-cap-1.png");
  assert.equal(archiveURL("/api/files/groups/g1/attachments/att-1/image.png", true), "/api/debug/files/groups/g1/attachments/att-1/image.png");
  assert.equal(archiveURL(`/api/blobs/${blob}`, true), `/api/debug/blobs/${blob}`);
  assert.equal(archiveURL("/api/vega/files/employees/e1/t1/ui-cap-1.png", true), "/api/vega/debug/files/employees/e1/t1/ui-cap-1.png");
  assert.equal(archiveURL("/api/vega/debug/files/employees/e1/t1/ui-cap-1.png", true), "/api/vega/debug/files/employees/e1/t1/ui-cap-1.png");
  assert.equal(archiveURL("data:image/png;base64,eA==", true), "data:image/png;base64,eA==");
  assert.equal(archiveURL("https://images.example/api/files/employees/e1/t1/shot.jpg", true), "https://images.example/api/files/employees/e1/t1/shot.jpg");

  for (const raw of [`/api/files/employees/e1/t1/${shot}`, `/data/files/employees/e1/t1/${shot}`, shot, `.../${shot}`]) {
    assert(renderMarkdown(`![证据](${raw})`, { archiveBase: base, debug: true }).html.includes(`src="/api/debug/files/employees/e1/t1/${shot}"`), raw);
    assert(renderMarkdown(`\`${raw}\``, { archiveBase: base, debug: true }).html.includes(`src="/api/debug/files/employees/e1/t1/${shot}"`), "code:" + raw);
    assert(renderMarkdown(`![证据](${raw})`, { archiveBase: base, debug: false }).html.includes(`src="/api/files/employees/e1/t1/${shot}"`), "normal:" + raw);
  }
  assert(renderMarkdown(`![图](/api/blobs/${blob})`, { debug: true }).html.includes(`src="/api/debug/blobs/${blob}"`));
  assert(renderMarkdown(`![图](/api/blobs/${blob})`, { debug: false }).html.includes(`src="/api/blobs/${blob}"`));

  // Historical reports that omitted `employees/` after `/api/.../files/` render valid employee archive URLs without DB migration.
  const empId = "e3fdad9ece1f34bf79e9e38d13a63cd27";
  const taskId = "te4d70c1ff5b449b0b9a0065fdf016466";
  const realBase = filesArchiveBase(empId, taskId);
  const jpgs = [
    "b349e6945b46449aa308a139c36ba685.jpg",
    "c56ed8c0951a4d8a9cdd81e4e97895c4.jpg",
    "24d88b1a43e94d6d87d90b970c5c3bd6.jpg",
    "5c4de53791f64bf096efbbf1a2ee689a.jpg",
  ];
  for (const jpg of jpgs) {
    const broken = `/api/files/${empId}/${taskId}/${jpg}`;
    const fixed = `/api/files/employees/${empId}/${taskId}/${jpg}`;
    assert(renderMarkdown(`![图](${broken})`, { archiveBase: realBase }).html.includes(`src="${fixed}"`), broken);
    assert(renderMarkdown(`![图](${broken})`, { archiveBase: realBase, debug: true }).html.includes(`src="/api/debug/files/employees/${empId}/${taskId}/${jpg}"`), broken);
    // Even without archiveBase (e.g. standalone inline render or chat stream), standard 33-char employee IDs still recover.
    assert(renderInline(`![图](${broken})`).includes(`src="${fixed}"`), "no-base:" + broken);
    assert.equal(archiveURL(`/api/vega/files/${empId}/${taskId}/${jpg}`, false), `/api/vega/files/employees/${empId}/${taskId}/${jpg}`);
    assert.equal(archiveURL(`/api/vega/files/${empId}/${taskId}/${jpg}`, true), `/api/vega/debug/files/employees/${empId}/${taskId}/${jpg}`);
  }
  // Short fixture employee IDs also recover when archiveBase matches the employee segment.
  assert(renderMarkdown(`![图](/api/files/e1/t1/${shot})`, { archiveBase: base }).html.includes(`src="/api/files/employees/e1/t1/${shot}"`));
});

test("formatSessionConclusionMarkdown formats dense conclusion/evidence blocks while keeping structured Markdown intact", () => {
  const dense = [
    "# 排查报告",
    "",
    "正文结论见下。",
    "",
    "---",
    "",
    "**结论**",
    "",
    "实测站点 example.test（只读）。1) overview: POST /api/kpi 响应 rank:0；抽查 3 款游戏均 rank:0。2) stats: DOM 为 span.subtext；Metrics 多选不进依赖。",
  ].join("\n");
  const formatted = formatSessionConclusionMarkdown(dense);
  assert(formatted.startsWith("# 排查报告\n\n正文结论见下。\n\n---\n\n**结论**\n\n- 实测站点 example.test（只读）。\n- 1) overview:"), formatted);
  assert(formatted.includes("\n- 抽查 3 款游戏均 rank:0。\n- 2) stats: DOM 为 span.subtext\n- Metrics 多选不进依赖。"), formatted);

  // Heading at line 0 also formats dense text.
  const leading = "**结论**\n\n第一项结果；第二项结果";
  assert.equal(formatSessionConclusionMarkdown(leading), "**结论**\n\n- 第一项结果\n- 第二项结果");

  // Already-structured Markdown or plain short summary stays untouched.
  const structured = "正文\n\n---\n\n**结论**\n\n- 已完成验证\n- 无回归";
  assert.equal(formatSessionConclusionMarkdown(structured), structured);
  const shortSummary = "正文\n\n---\n\n**结论**\n\n已完成核查，未发现异常。";
  assert.equal(formatSessionConclusionMarkdown(shortSummary), shortSummary);

  // Fenced code blocks containing `**结论**` are ignored.
  const fenced = "说明\n\n```md\n---\n\n**结论**\n\n项目 A；项目 B\n```";
  assert.equal(formatSessionConclusionMarkdown(fenced), fenced);
});
