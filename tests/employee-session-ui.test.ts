import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { computed, nextTick, reactive, ref } from "vue";
import { liveRead } from "../web/src/live-read.js";
import { CHAT_PAGE_SIZE, mergeMessages } from "../web/src/chat-history.js";
import { conversationTurns } from "../web/src/conversation.js";
import { filesArchiveBase } from "../web/src/markdown.js";
import {
  HORIZONTAL_THRESHOLD,
  buildStageList,
  computeStageTooltipTop,
  expandPhaseRuns,
  filterStages,
  hitTestStageNode,
  layoutStageFlow,
  resolveFlowDirection,
  stageSummaryText,
} from "../web/src/stage-flow.js";

const source = readFileSync("web/src/EmployeeSessionView.vue", "utf8");
function mount(api: any) {
  const props = { api, sessionId: "fixture", revision: 0, debug: false };
  let dispose = () => {};
  const state = vm.runInNewContext(source.slice(source.indexOf("const props ="), source.indexOf("</script>")) +
    "\n({ refresh, loadOlder, onScroll, messages, transcript, record, hasMore, loadingOlder, running, busy, error, archiveBase, reviewTiming })", {
    ref, computed, nextTick, liveRead, CHAT_PAGE_SIZE, mergeMessages, filesArchiveBase, encodeURIComponent,
    defineProps: () => props, defineEmits: () => () => {}, watch: () => {}, onBeforeUnmount: (fn: any) => { dispose = fn; },
  });
  return { ...state, props, dispose: () => dispose() };
}

test("review timing distinguishes a transport reply, an actual check, stale results and a backup switch", () => {
  const { reviewTiming, dispose } = mount(async () => ({}));
  const row = { section: 1, precheck: true, outcome: "received", inputChars: 30, elapsedMs: 1000 };
  assert.doesNotMatch(reviewTiming(row), /已核实/);
  const format = reviewTiming({ ...row, read: 3, formatRound: 2,
    formatIssue: { field: "REFS", line: 3, reason: "changed", action: "stopped" } });
  assert.match(format, /判定纠错停止.*第 3 行 REFS.*原判定或依据被改写.*第 2 轮判定纠错/);
  assert.doesNotMatch(format, /次补读/);
  assert.match(reviewTiming({ ...row, precheckResult: "checked", verifiedReceipts: 2 }), /核实回执 2 条/);
  assert.match(reviewTiming({ ...row, precheckResult: "gaps" }), /发现缺口/);
  assert.match(reviewTiming({ ...row, precheckResult: "superseded" }), /结果已过期/);
  assert.match(reviewTiming({ ...row, precheck: false, outcome: "handoff" }), /备用模型/);
  assert.match(reviewTiming({ ...row, precheck: false, retry: true, backup: true, finishReason: "stop", outputTokens: 0 }),
    /备用模型.*上游结束原因 stop.*实际输出 0 tokens/);
  const corrected = reviewTiming({ ...row, precheck: false, read: 1, readCorrection: "read_duplicate", verdict: "passed" });
  assert.match(corrected, /补读纠错.*重复补读.*本段通过/);
  assert.doesNotMatch(corrected, /第 1 次补读/);
  assert.match(reviewTiming({ ...row, outcome: "failed", readCorrection: "read_target", failure: "read_target" }), /编号不可用.*连续三次补读无效/);
  assert.match(reviewTiming({ ...row, outcome: "failed", failure: "read_offset" }), /补读偏移量越界/);
  assert.match(reviewTiming({ ...row, outcome: "failed", failure: "read_limit" }), /补读重复、超限或材料无效/);
  dispose();
});
const rows = (count: number) => Array.from({ length: count }, (_, i) => ({ seq: i + 1, role: ["user", "assistant", "tool"][i % 3], text: `message ${i + 1}` }));
function server(messages: any[]) {
  const paths: string[] = [];
  return { paths, api: async (path: string) => {
    paths.push(path);
    const query = new URLSearchParams(path.split("?")[1]);
    const before = Number(query.get("before") || Infinity), after = query.get("after");
    const page = after === null ? messages.filter((m) => m.seq < before).slice(-Number(query.get("limit") || 60)) : messages.filter((m) => m.seq > Number(after));
    return { session: { id: path.split("/")[2].split("?")[0], taskId: "task" }, messages: page, hasMore: page[0]?.seq > 1, lastSeq: messages.at(-1)?.seq ?? 0, running: true };
  } };
}
function viewport(state: any, compact = false) {
  state.transcript.value = { scrollTop: 0, clientHeight: 600,
    get scrollHeight() { return compact && state.messages.value.every((m: any) => m.role === "tool") ? 100 : state.messages.value.length * 30; },
  };
  return state.transcript.value;
}
const settled = async () => { for (let i = 0; i < 20; i++) await nextTick(); };

test("execution history opens the last page of all roles and refresh preserves older pages and the reader's position", async () => {
  const messages = rows(180), mock = server(messages), state = mount(mock.api), el = viewport(state);
  await state.refresh();
  assert.equal(state.messages.value.length, 60);
  assert.equal(state.messages.value[0].seq, 121);
  assert.deepEqual([...new Set(state.messages.value.map((m: any) => m.role))].sort(), ["assistant", "tool", "user"]);
  assert.equal(el.scrollTop, el.scrollHeight);
  el.scrollTop = 100;
  await state.loadOlder();
  const oldest = state.messages.value[0];
  assert.equal(oldest.seq, 61);
  el.scrollTop = 200;
  messages.push({ seq: 181, role: "tool", text: "new result" });
  await state.refresh();
  assert.equal(state.messages.value[0], oldest);
  assert.equal(state.messages.value.length, 121);
  assert.equal(state.hasMore.value, true);
  assert.equal(el.scrollTop, 200);
  assert.equal(mock.paths.at(-1), "/sessions/fixture?after=180");
  await state.refresh();
  assert.equal(state.messages.value.length, 121, "refresh does not duplicate or discard loaded messages");
});

test("a tool-only compact page silently fetches older pages until ordinary messages make the viewport scrollable", async () => {
  const messages = rows(122).map((m, i) => ({ ...m, role: i === 0 ? "user" : i === 1 ? "assistant" : "tool" }));
  const mock = server(messages), state = mount(mock.api);
  viewport(state, true);
  await state.refresh();
  assert.equal(state.messages.value[0].role, "user");
  assert.equal(state.messages.value[1].role, "assistant");
  assert.equal(state.messages.value.length, 122);
  assert.deepEqual(mock.paths, ["/sessions/fixture?limit=60", "/sessions/fixture?before=63&limit=60", "/sessions/fixture?before=3&limit=60"]);
  assert.equal(state.hasMore.value, false);
});

test("scrolling up automatically prepends history without pulling the viewport to the newest records", async () => {
  const mock = server(rows(180)), state = mount(mock.api), el = viewport(state);
  await state.refresh();
  el.scrollTop = 90;
  state.onScroll();
  state.onScroll();
  await settled();
  assert.equal(state.messages.value[0].seq, 61);
  assert.equal(el.scrollTop, 1890);
  assert.equal(mock.paths.length, 2, "repeated scroll events share the in-flight older page");
});

test("an older page survives a simultaneous tool refresh and anchors to the position at response time", async () => {
  const messages = rows(180), mock = server(messages);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const state = mount(async (path: string) => { if (path.includes("before=")) await gate; return mock.api(path); }), el = viewport(state);
  await state.refresh();
  el.scrollTop = 100;
  const older = state.loadOlder();
  messages.push({ seq: 181, role: "tool", text: "completed" });
  await state.refresh();
  el.scrollTop = 150;
  release();
  await older;
  assert.equal(state.messages.value.length, 121);
  assert.equal(state.messages.value[0].seq, 61);
  assert.equal(state.messages.value.at(-1).seq, 181);
  assert.equal(el.scrollTop, 1950, "append height and user scrolling during the request are not counted as prepended height");
  assert.equal(state.loadingOlder.value, false);
});

test("a delayed refresh does not follow the tail after the reader has scrolled away", async () => {
  const messages = rows(180), mock = server(messages);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const state = mount(async (path: string) => { if (path.includes("after=")) await gate; return mock.api(path); }), el = viewport(state);
  await state.refresh();
  messages.push({ seq: 181, role: "tool", text: "completed" });
  const refresh = state.refresh();
  el.scrollTop = 100;
  release();
  await refresh;
  assert.equal(el.scrollTop, 100);
});

test("switching sessions discards an old pending page and resets its loading state", async () => {
  const mock = server(rows(180));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const state = mount(async (path: string) => { if (path.includes("before=")) await gate; return mock.api(path); });
  viewport(state);
  await state.refresh();
  const older = state.loadOlder();
  state.props.sessionId = "other";
  await state.refresh();
  release();
  await older;
  assert.equal(state.record.value.session.id, "other");
  assert.equal(state.messages.value[0].seq, 121);
  assert.equal(state.loadingOlder.value, false);
  state.dispose();
});

test("a failed background refresh leaves loaded history available and can be retried incrementally", async () => {
  const mock = server(rows(180));
  let fail = false;
  const state = mount(async (path: string) => { if (fail) throw Error("temporary failure"); return mock.api(path); });
  viewport(state);
  await state.refresh();
  await state.loadOlder();
  fail = true;
  await state.refresh();
  assert.equal(state.messages.value[0].seq, 61);
  assert.equal(state.error.value, "temporary failure");
  assert.equal(state.busy.value, false);
  fail = false;
  await state.refresh();
  assert.equal(state.messages.value[0].seq, 61);
  assert.equal(mock.paths.at(-1), "/sessions/fixture?after=180");
});

test("a server history rollback reloads the latest window rather than keeping deleted messages", async () => {
  const messages = rows(180), mock = server(messages), state = mount(mock.api);
  viewport(state);
  await state.refresh();
  messages.splice(120);
  await state.refresh();
  assert.equal(state.messages.value.at(-1).seq, 120);
  assert.equal(state.messages.value[0].seq, 61);
  assert.equal(state.busy.value, false);
  assert.deepEqual(mock.paths.slice(-2), ["/sessions/fixture?after=180", "/sessions/fixture?limit=60"]);
});

test("revoked access clears visible history and invalidates a pending older page", async () => {
  const mock = server(rows(180));
  let denied = false, release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const state = mount(async (path: string) => {
    if (path.includes("before=")) { const response = await mock.api(path); await gate; return response; }
    if (denied) throw Object.assign(Error("forbidden"), { status: 403 });
    return mock.api(path);
  });
  viewport(state);
  await state.refresh();
  const older = state.loadOlder();
  denied = true;
  await state.refresh();
  release();
  await older;
  assert.equal(state.messages.value.length, 0);
  assert.equal(state.record.value, null);
  assert.equal(state.hasMore.value, false);
  assert.equal(state.loadingOlder.value, false);
  assert.equal(state.busy.value, false);
});

test("turn and process keys preserve mounted folds through refresh, tool completion, and prepending across a turn boundary", () => {
  const messages = [
    { seq: 1, role: "user", text: "earlier turn" },
    { seq: 2, role: "assistant", text: "done" },
    { seq: 3, role: "user", text: "current turn" },
    { seq: 4, role: "assistant", text: "checking" },
    { seq: 5, role: "tool", callId: "first", name: "read", text: "one" },
    { seq: 6, role: "tool", callId: "second", name: "read", text: "two" },
    { seq: 7, role: "assistant", text: "writing", calls: [{ id: "write", name: "write" }] },
    { seq: 8, role: "tool", callId: "write", name: "write", text: "done" },
  ];
  const props = reactive({ messages: messages.slice(5, 7), running: true, live: "", thinking: "" });
  const timeline = readFileSync("web/src/ConversationTimeline.vue", "utf8");
  const turns = vm.runInNewContext(timeline.slice(timeline.indexOf("const turns ="), timeline.indexOf("</script>")) + "\nturns", { computed, ref, watch: () => {}, conversationTurns, props });
  const initial = turns.value[0], firstKey = initial.process[0].key, pendingKey = initial.process.at(-1).key;
  props.messages = messages.slice(5);
  const completed = turns.value[0];
  assert.equal(completed.key, initial.key);
  assert.equal(completed.process.at(-1).key, pendingKey);
  assert.equal(completed.process[0].key, firstKey);
  props.messages = messages;
  const prepended = turns.value[1];
  assert.equal(prepended.key, initial.key, "revealing the missing user does not remount the turn");
  assert.equal(prepended.process[1].key, firstKey, "extending a tool group backwards does not remount it");
  assert.equal(prepended.process.at(-1).key, pendingKey);
  assert.equal(new Set(turns.value.map((turn: any) => turn.key)).size, 2);
  assert(timeline.includes(':key="turn.key"'));
  assert(timeline.includes(':archive-base="archiveBase"'));
  assert(source.includes(':archive-base="archiveBase"'));
  assert(readFileSync("web/src/AgentPhaseDetails.vue", "utf8").includes(':archive-base="archiveBase"'));
  assert(readFileSync("web/src/ToolSteps.vue", "utf8").includes("m.callId || m.id || m.seq"));
});

test("stage flow tree adapts left-to-right vs top-to-bottom and groups concurrent stages with fork/merge edges", () => {
  assert.equal(resolveFlowDirection(320, 900, "auto"), "vertical");
  assert.equal(resolveFlowDirection(560, 900, "auto"), "vertical", "tall right sidebar stays vertical");
  assert.equal(resolveFlowDirection(HORIZONTAL_THRESHOLD, 420, "auto"), "horizontal");
  assert.equal(resolveFlowDirection(320, 900, "horizontal"), "horizontal");
  assert.equal(resolveFlowDirection(700, 420, "vertical"), "vertical");

  const stages = [
    { id: "main", title: "主控任务", kind: "main", status: "running", current: false },
    { id: "b8", title: "浏览器 #8", kind: "browser_agent", phaseSeq: 8, status: "idle", updated: 1000 },
    { id: "b29", title: "浏览器 #29", kind: "browser_agent", phaseSeq: 29, status: "idle", updated: 2000 },
    { id: "c29", title: "编码 #29", kind: "code_agent", phaseSeq: 29, status: "running", updated: 2001, current: true },
    { id: "b84", title: "浏览器 #84", kind: "browser_agent", phaseSeq: 84, status: "idle", updated: 3000 },
  ];

  // Narrow width -> top-to-bottom vertical layout with side-by-side concurrent cards.
  const vert = layoutStageFlow(stages, { width: 320, height: 500, direction: "auto" });
  assert.equal(vert.direction, "vertical");
  assert.equal(vert.nodes.length, 5);
  assert.equal(vert.parallelGroups.length, 1);
  assert.equal(vert.parallelGroups[0].count, 2);
  assert.equal(vert.parallelGroups[0].seq, 29);
  const vB29 = vert.nodes.find((n: any) => n.id === "b29")!;
  const vC29 = vert.nodes.find((n: any) => n.id === "c29")!;
  assert.equal(vB29.y, vC29.y, "vertical mode places concurrent stages side-by-side");
  assert(vC29.x > vB29.x, "second concurrent branch is to the right of the first");
  assert(vert.edges.some((e: any) => e.type === "fork") && vert.edges.some((e: any) => e.type === "merge"));
  assert.equal(hitTestStageNode(vert, vC29.x + 10, vC29.y + 10)?.id, "c29");
  assert.equal(hitTestStageNode(vert, 0, 0), null);

  // Wide width -> left-to-right horizontal layout with vertically stacked concurrent lanes.
  const horiz = layoutStageFlow(stages, { width: 600, height: 420, direction: "auto" });
  assert.equal(horiz.direction, "horizontal");
  assert.equal(horiz.parallelGroups.length, 1);
  const hMain = horiz.nodes.find((n: any) => n.id === "main")!;
  const hB8 = horiz.nodes.find((n: any) => n.id === "b8")!;
  const hB29 = horiz.nodes.find((n: any) => n.id === "b29")!;
  const hC29 = horiz.nodes.find((n: any) => n.id === "c29")!;
  const hB84 = horiz.nodes.find((n: any) => n.id === "b84")!;
  assert(hMain.x < hB8.x && hB8.x < hB29.x && hB29.x < hB84.x, "waves progress strictly left-to-right");
  assert.equal(hB29.x, hC29.x, "horizontal mode stacks concurrent stages in the same column");
  assert(hC29.y > hB29.y, "second concurrent branch sits below the first");
  assert.equal(horiz.currentNode?.id, "c29");
  assert.equal(horiz.hasRunning, true);
  assert(source.includes("<StageFlowTree"));
});

test("stage flow filtering, history folding, compact density, list view, and static rendering handle large sessions cleanly", () => {
  const manyStages: any[] = [
    { id: "root", title: "大型发布核查任务", kind: "main", status: "idle", current: false, updated: 1000 },
  ];
  for (let i = 1; i <= 40; i++) {
    const seq = 900 + i * 2;
    const isCode = i % 3 === 0;
    manyStages.push({
      id: `s-${i}`,
      title: `${isCode ? "编码" : "浏览器"} #${seq}`,
      fullTitle: `[${isCode ? "编码阶段" : "浏览器阶段"}] 大型发布核查任务`,
      taskSummary: isCode ? `修复模块 ${i} 的单测失败` : `检查页面 ${i} 登录态与数据渲染`,
      resultSummary: i === 25 ? "已定位到接口超时根因" : "",
      kind: isCode ? "code_agent" : "browser_agent",
      phaseSeq: seq,
      status: i === 40 ? "running" : "idle",
      updated: 1_700_000_000_000 + i * 60_000,
      current: i === 40,
    });
  }
  // Add a concurrent sibling on #930 (i = 15)
  manyStages.push({
    id: "s-15-par",
    title: "浏览器 #930",
    taskSummary: "并发抓包核对控制台报错",
    kind: "browser_agent",
    phaseSeq: 930,
    status: "idle",
    updated: 1_700_000_000_000 + 15 * 60_000 + 500,
  });

  // 1) Real filtering by role, seq, keyword, parallel, and running
  const onlyCode = filterStages(manyStages, { kind: "code_agent" });
  assert(onlyCode.some((s: any) => s.id === "root"), "root stays anchored");
  assert(onlyCode.filter((s: any) => s.id !== "root").every((s: any) => s.kind === "code_agent"));

  const bySeq = filterStages(manyStages, { query: "#950" });
  assert.deepEqual(bySeq.map((s: any) => s.id), ["root", "s-25"]);

  const byResult = filterStages(manyStages, { query: "接口超时" });
  assert.deepEqual(byResult.map((s: any) => s.id), ["root", "s-25"]);

  const parOnly = filterStages(manyStages, { onlyParallel: true });
  assert.deepEqual(parOnly.map((s: any) => s.id), ["root", "s-15", "s-15-par"]);

  const runOnly = filterStages(manyStages, { onlyRunning: true });
  assert.deepEqual(runOnly.map((s: any) => s.id), ["root", "s-40"]);

  // 2) History folding + selective chunk expansion + compact density dramatically reduce height
  const fullVert = layoutStageFlow(manyStages, { width: 320, height: 600, direction: "vertical", collapseHistory: false, compact: false });
  const compactVert = layoutStageFlow(manyStages, { width: 320, height: 600, direction: "vertical", collapseHistory: false, compact: true });
  const foldedVert = layoutStageFlow(manyStages, { width: 320, height: 600, direction: "vertical", collapseHistory: true, compact: true });

  assert(compactVert.height < fullVert.height, "compact layout reduces total canvas height");
  assert(foldedVert.height < compactVert.height * 0.45, "folding historical waves dramatically eliminates endless scrolling");
  assert(foldedVert.collapsedStageCount >= 25, "older historical stages are folded");
  const collapsedNodes = foldedVert.nodes.filter((n: any) => n.kind === "collapsed");
  assert(collapsedNodes.length >= 2, "large history splits into manageable chunks");
  assert(foldedVert.nodes.some((n: any) => n.id === "s-40"), "running/tail stage stays visible");

  // Expanding a single collapsed chunk reveals its stages while leaving other chunks folded
  const firstChunk: any = collapsedNodes[0];
  const partiallyExpanded = layoutStageFlow(manyStages, {
    width: 320,
    height: 600,
    direction: "vertical",
    collapseHistory: true,
    expandedChunks: new Set([firstChunk.chunkKey]),
    compact: true,
  });
  assert(partiallyExpanded.collapsedStageCount < foldedVert.collapsedStageCount);
  assert(partiallyExpanded.collapsedStageCount > 0, "remaining history chunks stay folded");

  // 3) Directory/list view supports newest-first ordering and history folding
  const listView = buildStageList(manyStages, { newestFirst: true, collapseHistory: true });
  assert.equal(listView.root?.id, "root");
  assert.equal(listView.waves[0].collapsed, false);
  assert.equal(listView.waves[0].items[0].id, "s-40", "newestFirst puts the latest/running stage at the very top");
  assert(listView.waves.some((w: any) => w.collapsed), "list view also folds historical chunks");
  assert.equal(stageSummaryText(manyStages[1], "大型发布核查任务"), "检查页面 1 登录态与数据渲染");

  // 4) StageFlowTree.vue is purely static (no animation loops/pulses) and exposes large-session controls
  const treeSource = readFileSync("web/src/StageFlowTree.vue", "utf8");
  assert(!treeSource.includes("ensureLoop"), "no continuous animation loop");
  assert(!treeSource.includes("Math.sin"), "no pulsing glow animation");
  assert(!treeSource.includes("flowT"), "no moving edge-particle animation");
  assert(!treeSource.includes("animScrollTarget"), "no animated scroll easing loop");
  assert(treeSource.includes("buildStageList") && treeSource.includes("filterStages"));
  assert(treeSource.includes("collapseHistory") && treeSource.includes("newestFirst"));
  assert(treeSource.includes("expandPhaseRuns") && treeSource.includes("onlyResumed"));
});

test("resumed stages preserve chronological dispatch interleaving, resume lineage, and peer-session selection", () => {
  const rawStages = [
    { id: "root", title: "主控任务", kind: "main", status: "idle", current: false, updated: 1000 },
    {
      id: "code-A",
      title: "编码 #30",
      kind: "code_agent",
      phaseSeq: 30,
      status: "running",
      current: true,
      updated: 2000,
      phaseRuns: [
        { seq: 10, callId: "c1", taskSummary: "实现后端接口", startedAt: 2000, resumed: false, startMsgSeq: 1 },
        { seq: 22, callId: "c2", taskSummary: "修复单测并补充边界", startedAt: 4000, resumed: true, startMsgSeq: 19 },
        { seq: 30, callId: "c3", taskSummary: "通过最终构建核验", startedAt: 6000, resumed: true, startMsgSeq: 35 },
      ],
    },
    {
      id: "browser-B",
      title: "浏览器 #15",
      kind: "browser_agent",
      phaseSeq: 15,
      taskSummary: "页面回归抓包",
      status: "idle",
      current: false,
      updated: 3000,
      phaseRuns: [
        { seq: 15, callId: "b1", taskSummary: "页面回归抓包", startedAt: 3000, resumed: false, startMsgSeq: 1 },
      ],
    },
  ];

  // Expand without explicit selectedRunId -> latest run (#30) is active & running, earlier runs are completed peers
  const expanded = expandPhaseRuns(rawStages);
  const vert = layoutStageFlow(expanded, { width: 320, height: 600, direction: "vertical", collapseHistory: false });
  const childNodes = vert.nodes.filter((n: any) => n.kind !== "main");
  assert.deepEqual(childNodes.map((n: any) => n.seq), [10, 15, 22, 30], "interleaved dispatch order #10 -> #15 -> #22 -> #30 is preserved");
  assert.deepEqual(childNodes.map((n: any) => n.sessionId), ["code-A", "browser-B", "code-A", "code-A"]);

  const run1 = childNodes[0] as any;
  const run2 = childNodes[2] as any;
  const run3 = childNodes[3] as any;
  assert.equal(run1.resumed, false);
  assert.equal(run1.runIndex, 1);
  assert.equal(run1.runCount, 3);
  assert.equal(run1.running, false, "completed earlier run must not show running");
  assert.equal(run1.current, false);
  assert.equal(run1.sameSession, true);
  assert.equal(run1.summary, "实现后端接口");

  assert.equal(run2.resumed, true);
  assert.equal(run2.resumedFromSeq, 10);
  assert.equal(run2.runIndex, 2);
  assert.equal(run2.startMsgSeq, 19);
  assert.equal(run2.summary, "修复单测并补充边界");

  assert.equal(run3.resumed, true);
  assert.equal(run3.resumedFromSeq, 22);
  assert.equal(run3.runIndex, 3);
  assert.equal(run3.current, true);
  assert.equal(run3.running, true);
  assert.deepEqual(run3.runSeqs, [10, 22, 30]);

  // Explicit selectedRunId lets the user focus an earlier run (#22) of the same session
  const focusedRun2 = expandPhaseRuns(rawStages, { selectedRunId: "code-A::run:1" });
  const activeRun = focusedRun2.find((s: any) => s.current) as any;
  assert.equal(activeRun.id, "code-A::run:1");
  assert.equal(activeRun.phaseSeq, 22);
  assert.equal(activeRun.startMsgSeq, 19);

  // onlyResumed keeps the entire resume lineage (#10, #22, #30) and hides non-resumed stages (#15)
  const resumedOnly = filterStages(expanded, { onlyResumed: true });
  assert.deepEqual(resumedOnly.filter((s: any) => s.kind !== "main").map((s: any) => s.phaseSeq), [10, 22, 30]);

  // Searching #10 matches run 1 cleanly without losing its original summary
  const searchFirst = filterStages(expanded, { query: "#10" });
  assert.deepEqual(searchFirst.filter((s: any) => s.kind !== "main").map((s: any) => s.phaseSeq), [10]);
});

test("stage flow tooltip flips below near the top edge and stays unclipped across viewport heights", () => {
  // 1) Near top of canvas (e.g. second node right under toolbar): cannot fit above inside canvas -> flips below cleanly
  const nearTop = computeStageTooltipTop({
    nodeTop: 88,
    nodeBottom: 132,
    canvasTop: 148,
    canvasHeight: 480,
    containerHeight: 628,
    tooltipHeight: 156,
  });
  assert.equal(nearTop.placement, "below");
  assert.equal(nearTop.top, 148 + 132 + 8);
  assert(nearTop.top >= 148 + 8 && nearTop.top + 156 <= 628 - 8);

  // 2) Near bottom of canvas: fits cleanly above the hovered node inside canvas
  const nearBottom = computeStageTooltipTop({
    nodeTop: 400,
    nodeBottom: 444,
    canvasTop: 148,
    canvasHeight: 480,
    containerHeight: 628,
    tooltipHeight: 156,
  });
  assert.equal(nearBottom.placement, "above");
  assert.equal(nearBottom.top, 148 + 400 - 8 - 156);
  assert(nearBottom.top >= 148 + 8);

  // 3) Short canvas where neither above nor below fits inside canvas alone, but panel header space fits above without clipping
  const shortCanvas = computeStageTooltipTop({
    nodeTop: 90,
    nodeBottom: 134,
    canvasTop: 148,
    canvasHeight: 240,
    containerHeight: 388,
    tooltipHeight: 220,
  });
  assert.equal(shortCanvas.placement, "above");
  assert.equal(shortCanvas.top, 148 + 90 - 8 - 220);
  assert(shortCanvas.top >= 8 && shortCanvas.top + 220 <= 388 - 8);

  // 4) Extreme tiny container where tooltip exceeds remaining side space -> clamped inside panel bounds
  const tinyPanel = computeStageTooltipTop({
    nodeTop: 10,
    nodeBottom: 54,
    canvasTop: 148,
    canvasHeight: 112,
    containerHeight: 260,
    tooltipHeight: 200,
  });
  assert(tinyPanel.top >= 8, "never clipped above panel top");
  assert(tinyPanel.top + 200 <= 260 - 8, "never clipped below panel bottom");

  // 5) StageFlowTree.vue renders tooltip outside overflow:hidden canvas wrap and uses computeStageTooltipTop
  const treeSource = readFileSync("web/src/StageFlowTree.vue", "utf8");
  assert(treeSource.includes("computeStageTooltipTop"));
  const canvasWrapIdx = treeSource.indexOf('class="flow-canvas-wrap"');
  const tooltipIdx = treeSource.indexOf('class="flow-tooltip"');
  const listWrapIdx = treeSource.indexOf('class="flow-list-wrap"');
  assert(canvasWrapIdx > 0 && tooltipIdx > canvasWrapIdx && tooltipIdx < listWrapIdx);
  const betweenCanvasAndTooltip = treeSource.slice(canvasWrapIdx, tooltipIdx);
  assert(betweenCanvasAndTooltip.includes("</div>\n\n    <div") || betweenCanvasAndTooltip.includes("</div>\r\n\r\n    <div"));
  assert(!treeSource.includes("transform: translateY(-100%)"));
});

test("shared planner/verifier child session expands into per-role clickable stages and StageFlowTree supports legacy call jump", () => {
  const rawStages = [
    { id: "root", title: "主控任务", kind: "main", status: "idle", current: false, updated: 1000 },
    {
      id: "adv-1",
      title: "[规划与验证] 热梗多分类",
      kind: "planner",
      phaseSeq: 20,
      status: "idle",
      current: true,
      updated: 5000,
      phaseRuns: [
        { seq: 8, role: "planner", taskSummary: "规划：热梗多分类", resultSummary: "实现方案 v1", status: "completed", startedAt: 2000, resumed: false, startMsgSeq: 1 },
        { seq: 20, role: "verifier", taskSummary: "验证：核查改动", resultSummary: "D1 对齐", status: "completed", startedAt: 5000, resumed: true, startMsgSeq: 11 },
      ],
    },
  ];
  const expanded = expandPhaseRuns(rawStages, { selectedRunId: "adv-1" });
  const runs = expanded.filter((s: any) => s.kind !== "main");
  assert.deepEqual(runs.map((r: any) => r.kind), ["planner", "verifier"]);
  assert.deepEqual(runs.map((r: any) => r.sessionId), ["adv-1", "adv-1"]);
  assert.deepEqual(runs.map((r: any) => r.startMsgSeq), [1, 11]);
  assert.equal(runs[0].current, true);
  assert.equal(runs[1].current, false);
  assert.equal(runs[1].sameSession, true);
  assert.equal(runs[0].title, "规划器 #8");
  assert.equal(runs[1].title, "验证器 #20");
  assert.equal(filterStages(expanded, { kind: "planner" }).filter((s: any) => s.kind !== "main").length, 1);
  assert.equal(filterStages(expanded, { kind: "verifier" }).filter((s: any) => s.kind !== "main").length, 1);
  const treeSource = readFileSync("web/src/StageFlowTree.vue", "utf8");
  assert(treeSource.includes("jumpToCallDetail"));
  assert(treeSource.includes("定位到主控记录"));
});
