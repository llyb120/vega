import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { computed, nextTick, reactive, ref, shallowRef, watch } from "vue";
import { createChatHistory, mergeMessages } from "../web/src/chat-history.js";
import { turnStats, formatTokens, formatDuration, employeeChatMessages, continuesPrevious, chatCardVisibility, hasChatArtifactTarget, messageTaskId, taskAccentColor, cleanTaskTitle, taskDisplayTitle } from "../web/src/conversation.js";
import { attachmentPayload, clearAttachments, isImage, useAttachmentInput } from "../web/src/attachments.js";
import { createOutboxStore, useOutbox } from "../web/src/use-outbox.js";
import { foldChatVersionCards } from "../shared/chat-version-cards";
import { useStickBottom } from "../web/src/use-stick-bottom.js";

test("TurnProcess tooltip displays net input and each cache bucket exactly once", () => {
  const src = readFileSync("web/src/TurnProcess.vue", "utf8");
  const stats = turnStats([{ usage: { input: 50, output: 4, cacheRead: 8000, cacheWrite: 100 } }, { usage: { input: 5, output: 3, totalTokens: 8 } }]);
  assert.equal(stats.totalTokens, 8162);
  const title = vm.runInNewContext(src.slice(src.indexOf("const stats ="), src.indexOf("</script>")) + "\ntokenTitle.value", {
    computed, turnStats: () => stats, props: {}, formatTokens, formatDuration,
  });
  assert.match(src, /:title="tokenTitle"/);
  assert.equal(title, "输入 55 / 输出 7 / 缓存输入 8.0k / 缓存写入 100 tokens");
});

const chat = readFileSync("web/src/EmployeeChat.vue", "utf8").replaceAll("\r\n", "\n");
const between = (start: string, end: string) => {
  const i = chat.indexOf(start), j = chat.indexOf(end, i >= 0 ? i : 0);
  if (i < 0 || j < 0) throw Error(`Missing slice markers: ${JSON.stringify(start)} -> ${JSON.stringify(end)}`);
  return chat.slice(i, j);
};
function mount(api: any = async () => ({ messages: [], running: false }), crypto: any = webcrypto) {
  const messages = shallowRef<any[]>([]), olderReferences = shallowRef<any[]>([]), running = ref(false), stopping = ref(false), waking = ref(false), hasMore = ref(false);
  const history = createChatHistory({ api, path: () => "/employees/fixture/chat", messages, running, hasMore });
  const outboxStore = createOutboxStore();
  const context: any = {
    console, ref, shallowRef, computed, watch, crypto, nextTick, setTimeout, clearTimeout, Float64Array,
    emit: () => {}, history, messages, olderReferences, running, stopping, waking, hasMore, error: ref(""), notice: ref(""),
    transcript: ref(null), listEl: ref(null), input: ref(null), busy: ref(false), uploading: ref(false), artifactSession: ref(""),
    props: { employeeId: "fixture", userId: "fixture-user", active: true, api, composer: reactive({ text: "", attachments: [], quote: undefined, taskRefs: [] }) },
    employeeChatMessages, continuesPrevious, chatCardVisibility, attachmentPayload, clearAttachments, isImage, mergeMessages,
    foldChatVersionCards, activeTag: ref(""), useOutbox, sharedOutboxStore: outboxStore, useStickBottom, seenSeq: () => 0, markSeen: () => {},
  };
  const methods = vm.runInNewContext([
    between("const draft = computed", "const visible ="),
    between("const visible =", "// 我发出的消息"),
    between("function confirmChatSession(session,", "async function loadTopic"),
    between("async function refresh(apply", "const {\n  uploading,"),
    between("async function send()", "async function stop()"),
    between("function handleEvent(event)", "let pendingRevisionRefresh"),
    "({ refresh, handleEvent, finishTurn, send, retry, outbox, outboxCtrl, stick, displayed, visible, typingContinued, _dispose: () => { disposed = true; stick.dispose(); } })",
  ].join("\n"), context);
  return {
    ...context,
    ...methods,
    dispose: () => methods._dispose(),
    clearAllOutboxes: () => outboxStore.clearAll(),
  };
}

test("连续讨论只隐藏较早的相同任务入口，保留每次独立步骤产物入口且不改原消息", () => {
  const task = { id: "t1", status: "running" }, other = { id: "t2", status: "running" };
  const first = { role: "assistant", text: "开始核对", tasks: [task, other], stepOutput: { step: 5, label: "构建核对", index: 0, at: 100 } };
  const extra = { ...first, tasks: [task], stepOutput: { step: 5, label: "另一项核对", index: 1, at: 200 } };
  const note = { role: "assistant", text: "继续核对", topicTaskId: task.id };
  const last = { ...first, text: "核对完成", tasks: [task], stepOutput: { step: 5, label: "构建核对", index: 2, at: 300 } };
  const rows = [first, extra, note], status = { t1: "running", t2: "running" };
  assert.equal(Boolean(chatCardVisibility(rows, status)[0]?.hideStepOutput), false, "步骤产物入口始终保留");
  const all = [...rows, last], original = structuredClone(all), cards = chatCardVisibility(all, status);
  assert.deepEqual([...cards[0].hiddenTaskIds], [task.id]);
  assert.equal(cards[0].hideStepOutput, false, "同名更新的较早版本产物入口仍保留可单独跳转");
  assert.equal(cards[1].hideStepOutput, false, "同序号不同标题的产物仍显示");
  assert.equal(cards[3], undefined, "保留实际携带入口的最后一条消息");
  assert.deepEqual(all, original, "原消息仍可用于引用和历史产物");

  const loadedTask = { id: "t1", stepOutputs: [{ step: 5, label: "构建核对", at: 100 }] };
  assert.equal(hasChatArtifactTarget(loadedTask, { taskId: "t1", step: 5, label: "构建核对", index: 0, at: 100 }), true);
  assert.equal(hasChatArtifactTarget(loadedTask, { taskId: "t1", step: 5, label: "构建核对", index: 2, at: 300 }), false, "新版产物尚未水合时触发重新拉取任务详情");
});

test("卡片去重不跨用户、作者或任务边界，且步骤产物入口始终可见", () => {
  const t1 = { id: "t1", status: "running" }, t2 = { id: "t2", status: "running" };
  const first = { role: "assistant", author: { kind: "employee", id: "a" }, tasks: [t1], stepOutput: { step: 1, label: "报告" } };
  const last = { ...first, text: "最新报告" }, status = { t1: "running", t2: "running" };
  for (const boundary of [{ ...first, author: { kind: "employee", id: "b" } }, { ...first, role: "user" }, { ...first, notice: true }, { ...first, tasks: [t2] }])
    assert.equal(chatCardVisibility([first, boundary, last], status)[0], undefined);
  assert.equal(Boolean(chatCardVisibility([first, last], { t1: "deleted" })[0]?.hideStepOutput), false);
  assert.equal(Boolean(chatCardVisibility([first, { ...last, stepOutput: { step: 2, label: "报告" } }], status)[0]?.hideStepOutput), false);
});

test("pasting an image feeds the attachment picker, but text paste keeps its native behavior", async () => {
  const image = new File(["pixels"], "screenshot.png", { type: "image/png" });
  const doc = new File(["words"], "notes.txt", { type: "text/plain" });
  const picked: File[][] = [];
  const { paste, upload, uploading } = useAttachmentInput(async (files: File[]) => { picked.push(files); });
  let prevented = 0;
  const event = (clipboardData: any) => ({ clipboardData, preventDefault: () => prevented++ });
  assert.equal(paste(event({ files: [doc], items: [{ kind: "string", type: "text/plain" }] })), undefined);
  assert.equal(prevented, 0);
  const pending = paste(event({ files: [image, doc], items: [{ kind: "file", type: "image/png", getAsFile: () => image }] }));
  assert.equal(uploading.value, true);
  await pending;
  assert.equal(uploading.value, false);
  await paste(event({ items: [{ kind: "file", type: "image/png", getAsFile: () => image }] }));
  const target = { value: "selected", files: [doc] };
  await upload({ target });
  assert.equal(target.value, "");
  assert.equal(prevented, 2);
  assert.deepEqual(picked, [[image], [image], [doc]], "clipboard PNGs and selected files share the same attachment reader");
});

test("employee sends leave older history immediately and reveal the sent message after refresh", async () => {
  let release!: () => void, latest = false;
  const response = new Promise<void>((resolve) => release = resolve);
  const state = mount(async (_path: string, method: string) => {
    if (method === "POST") { await response; return {}; }
    return { session: { id: "s" }, messages: [{ seq: latest ? 2 : 1, role: "user", text: "work" }], running: false };
  });
  await state.history.load();
  latest = true;
  const transcript = state.transcript.value = { scrollTop: 100, scrollHeight: 1800, clientHeight: 600 };
  const stop = watch(state.messages, () => { transcript.scrollHeight = 2400; }, { flush: "post" });
  state.props.composer.text = "new message";
  const sending = state.send();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const immediateTop = transcript.scrollTop;
  transcript.scrollTop = 100;
  release();
  await sending;
  stop();
  assert.equal(immediateTop, 1800, "scrolling does not wait for the send request");
  assert.equal(transcript.scrollTop, 2400, "sending bypasses the near-bottom restriction after rendering");
  assert.equal(state.props.composer.text, "");
  assert.equal(state.busy.value, false);
});

test("mobile HTTP contexts without randomUUID can send and retry with the same secure message ID", async () => {
  const calls: any[] = [];
  const state = mount(async (_path: string, method: string, body: any) => {
    if (method !== "POST") return { messages: [], running: true };
    calls.push(JSON.parse(JSON.stringify(body)));
    if (calls.length === 1) throw Error("offline");
    return {};
  }, { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) });
  state.props.composer.text = "手机消息";
  await state.send();
  const message = state.outbox.value[0];
  assert.equal(message.sendStatus, "failed");
  assert.match(message.clientMessageId, /^[a-zA-Z0-9_-]{16,80}$/);
  assert.equal(state.props.composer.text, "");
  await state.retry(message);
  assert.equal(message.sendStatus, "sent");
  assert.equal(calls[1].clientMessageId, calls[0].clientMessageId);
  state.props.composer.text = "下一条";
  await state.send();
  assert.notEqual(calls[2].clientMessageId, calls[0].clientMessageId);
});

test("incoming messages do not pull a reader away from older history", async () => {
  const state = mount(async () => ({ session: { id: "s" }, messages: [{ seq: 1, role: "assistant", text: "reply" }], running: false }));
  const transcript = state.transcript.value = { scrollTop: 100, scrollHeight: 1800, clientHeight: 600 };
  state.stick.unlock();
  await state.refresh();
  assert.equal(transcript.scrollTop, 100);
  assert.equal(state.stick.unreadCount.value, 1);
  assert.equal(state.stick.showJumpButton.value, true);
});

test("empty revision refreshes do not yank scroll position near the bottom, while new messages still follow", async () => {
  let rows = [{ seq: 1, role: "assistant", text: "first" }];
  const state = mount(async (path: string) => ({
    session: { id: "s" },
    messages: path.includes("after=1") ? rows.filter((m) => m.seq > 1) : rows,
    running: false,
  }));
  await state.refresh();
  // Reader is 40px above the bottom (< 80px nearBottom threshold).
  const transcript = state.transcript.value = { scrollTop: 1160, scrollHeight: 1800, clientHeight: 600 };
  await state.refresh();
  assert.equal(transcript.scrollTop, 1160, "no-op revision refresh must not jump scrollTop to scrollHeight");
  // When a new message actually arrives and expands scrollHeight, near-bottom reader follows it.
  const stop = watch(state.messages, () => { transcript.scrollHeight = 1900; }, { flush: "post" });
  rows = [...rows, { seq: 2, role: "assistant", text: "second" }];
  await state.refresh();
  stop();
  assert.equal(transcript.scrollTop, 1900, "new message scrolls to bottom when reader stayed near bottom");
});

test("employee chat uses conclusion bubbles and typing dots; process details remain available in execution/debug records", () => {
  assert(chat.includes('import ChatMessage from "./ChatMessage.vue"'));
  assert(!chat.includes("<ToolSteps") && !chat.includes("<TurnProcess") && !chat.includes("<ConversationTimeline"));
  assert(chat.includes("employeeChatMessages(messages.value)"));
  assert(chat.includes("正在输入中") && chat.includes("typing-dots") && chat.includes("prefers-reduced-motion"));
  const bubble = readFileSync("web/src/ChatMessage.vue", "utf8");
  assert(bubble.includes("<UserMessage") && bubble.includes("<MessageText") && bubble.includes("chat-quote") && bubble.includes("chat-task-link"));
  assert(bubble.includes("message.error ? 'alert'") && bubble.includes("data-message-seq"));
  for (const file of ["App", "EmployeeSessionView"]) assert(readFileSync(`web/src/${file}.vue`, "utf8").includes("<ConversationTimeline"));
  const timeline = readFileSync("web/src/ConversationTimeline.vue", "utf8");
  assert(timeline.includes("<TurnProcess") && timeline.includes("<ToolSteps"));
});

test("in-flight and persisted tool calls share a single entry in the detailed execution view", () => {
  const source = readFileSync("web/src/ToolSteps.vue", "utf8");
  const props = { items: [{ role: "tool", id: "pending", name: "write", pending: true }, { role: "tool", callId: "finished", name: "read", text: "ok" }], active: [{ id: "pending", name: "write" }, { id: "finished", name: "read" }, { id: "new", name: "bash" }] };
  const items = vm.runInNewContext(source.slice(source.indexOf("const allItems ="), source.indexOf("const summary =")) + "\nallItems.value", { computed, props });
  assert.equal(items.length, 3);
  assert.equal(items.filter((item: any) => item.active).length, 2);
});

const tick = async (n = 10) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
const texts = (state: any) => Array.from(state.displayed.value, (row: any) => row.message.text);

test("unscoped deltas, thinking and tool events never show in employee chat", async () => {
  const state = mount();
  state.handleEvent({ type: "started" });
  state.handleEvent({ type: "message_start" });
  for (const type of ["text_delta", "thinking_delta", "tool_start", "tool_end"]) state.handleEvent({ type, data: "process details" });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(texts(state), []);
  assert.equal(state.running.value, true);
  assert(!chat.includes("live-reply"));
});

test("a persisted private DM appears exactly once and never shows even legacy preview events", async () => {
  const state=mount(async()=>({session:{id:"dm"},messages:[{seq:1,role:"user",text:"问"}],running:true}));
  await state.refresh();
  const send=(type:string,data:string,session="dm")=>state.handleEvent({type,session,data,chatPreview:true});
  send("message_start","");
  send("text_delta","答");
  send("thinking_delta","hidden");
  send("text_delta","foreign","other");
  assert.deepEqual(texts(state),["问"]);
  assert.equal(state.running.value,true);
  send("message_start","");
  send("text_delta","新");
  send("text_delta","回答");
  assert.deepEqual(texts(state),["问"]);
  const committed={type:"message_end",session:"dm",chatRow:{seq:2,at:1,role:"assistant",text:"新回答"}};
  state.handleEvent(committed);
  await tick(40);
  assert.deepEqual(texts(state),["问","新回答"]);
  state.handleEvent(committed);
  send("text_delta","late");
  await tick(40);
  assert.deepEqual(texts(state),["问","新回答"]);
  assert(!chat.includes("reply-preview")&&!chat.includes("replyPreview"),"no transient text holder in the rendered DM");
  state.running.value=false;
  send("text_delta","old after completion");
  assert.equal(state.running.value,false,"retired preview cannot restart an ended turn");
  state.dispose();
});

test("message_end shows the persisted message (text with tool calls) once, while the turn keeps running", async () => {
  const persisted = { seq: 2, role: "assistant", text: "好的，我去安排", calls: [{ id: "c", name: "employee_task_create" }] };
  const api = async (path: string) => path.includes("after=") ? { session: { id: "s" }, messages: [persisted], running: true }
    : { session: { id: "s" }, messages: [{ seq: 1, role: "user", text: "work" }], running: true };
  const state = mount(api);
  await state.refresh();
  state.handleEvent({ type: "started" });
  state.handleEvent({ type: "message_start" });
  state.handleEvent({ type: "text_delta", data: "好的，我去安排" });
  assert.deepEqual(texts(state), ["work"]);
  state.handleEvent({ type: "message_end" });
  await tick(40);
  await nextTick();
  assert.deepEqual(texts(state), ["work", "好的，我去安排"]);
  assert.equal(state.displayed.value[1].message.seq, 2);
  assert.equal(state.running.value, true, "typing dots stay for the rest of the turn");
});


test("remote user message appears when the user event arrives (cross-tab / cross-device)", async () => {
  const remote = { seq: 2, role: "user", text: "我在另一台设备说的" };
  const api = async (path: string) => path.includes("after=")
    ? { session: { id: "s" }, messages: [remote], running: true }
    : { session: { id: "s" }, messages: [{ seq: 1, role: "user", text: "earlier" }], running: false };
  const state = mount(api);
  await state.refresh();
  assert.deepEqual(texts(state), ["earlier"]);
  state.handleEvent({ type: "started" });
  state.handleEvent({ type: "user" });
  await tick(40);
  await nextTick();
  assert.deepEqual(texts(state), ["earlier", "我在另一台设备说的"], "user event refreshes history before the reply");
  assert.equal(state.running.value, true, "typing dots stay while the turn continues");
});

test("a reply appears when the persisted message is merged", async () => {
  const state = mount(async () => ({ session: { id: "s" }, messages: [{ seq: 1, role: "assistant", text: "已核对" }], running: true }));
  state.handleEvent({ type: "started" });
  state.handleEvent({ type: "message_start" });
  assert.deepEqual(texts(state), []);
  state.handleEvent({ type: "message_end" });
  await tick(40);
  assert.deepEqual(texts(state), ["已核对"]);
  state.handleEvent({ type: "done" });
  await tick(40);
  assert.equal(state.running.value, false);
});

test("consecutive messages from the same sender only show avatar and name once; sender changes and notices break the block", async () => {
  const state = mount(async () => ({ session: { id: "s" }, running: false, messages: [
    { seq: 1, role: "user", text: "work" },
    { seq: 2, role: "user", text: "more detail" },
    { seq: 3, role: "assistant", text: "收到，先核对", calls: [{ id: "a", name: "employee_status" }] },
    { seq: 4, role: "tool", callId: "a", text: "{}" },
    { seq: 5, role: "assistant", text: "已安排" },
    { seq: 6, role: "assistant", text: "进展 1", progress: true },
    { seq: 7, role: "assistant", text: "**已交付**", delivery: true },
    { seq: 8, role: "assistant", notice: true, text: "已开启新任务" },
    { seq: 9, role: "assistant", text: "新进展", progress: true },
  ] }));
  await state.refresh();
  assert.deepEqual(Array.from(state.displayed.value, (row: any) => [row.message.seq, row.continued]), [
    [1, false], [2, true], [3, false], [5, true], [6, true], [7, true], [8, false], [9, false],
  ]);
  const e1 = { kind: "employee", id: "e1", name: "情报开发" }, e2 = { kind: "employee", id: "e2", name: "测试" };
  const u1 = { kind: "user", id: "u1", name: "张三" }, u2 = { kind: "user", id: "u2", name: "李四" };
  assert.equal(continuesPrevious({ role: "assistant", author: e1, progress: true }, { role: "assistant", author: e1, progress: true }), true);
  assert.equal(continuesPrevious({ role: "assistant", author: e1, progress: true }, { role: "assistant", author: e2, progress: true }), false);
  assert.equal(continuesPrevious({ role: "user", author: u1 }, { role: "user", author: u1 }), true);
  assert.equal(continuesPrevious({ role: "user", author: u1 }, { role: "user", author: u2 }), false);
  assert.equal(continuesPrevious({ role: "assistant", author: e1, topicTaskId: "t1" }, { role: "assistant", author: e1, topicTaskId: "t1" }), true, "same author and same task stay grouped");
  assert.equal(continuesPrevious({ role: "assistant", author: e1, topicTaskId: "t1" }, { role: "assistant", author: e1, topicTaskId: "t2" }), false, "switching tasks breaks the bubble group even for the same employee");
  assert.equal(continuesPrevious({ role: "assistant", author: e1, tasks: [{ id: "t1" }] }, { role: "assistant", author: e1, topicTaskId: "t1" }), true, "single-task card and topicTaskId progress belong to the same task block");
  assert.equal(continuesPrevious({ role: "assistant", author: e1 }, { role: "assistant", author: e1, topicTaskId: "t1" }), false, "entering a task from general chat starts a new block");
  assert.equal(messageTaskId({ role: "assistant", tasks: [{ id: "t1" }, { id: "t2" }] }), "", "multi-task message has no single topic owner");
  assert.equal(taskAccentColor("t1"), taskAccentColor("t1"));
  assert.match(taskAccentColor("t1"), /^#[0-9a-f]{6}$/i);
  assert.equal(cleanTaskTitle("检查 https://example.com/a/b/c Excel 下载问题"), "检查 Excel 下载问题");
  assert.equal(
    cleanTaskTitle("用户要求开发此 TAPD 需求：https://tapd.tencent.com/tapd_fe/20427644/story/detail/1020427644140527111。按当前工作原则完成 Databrain 情报子系统需求"),
    "开发此 TAPD 需求 #1020427644140527111。按当前工作原则完成 Databrain 情报子系统需求",
  );
  assert.equal(
    cleanTaskTitle("查看文档：https://doc.weixin.qq.com/sheet/e3_m_EUwZMEXWkqiH?scode=123。整理规范"),
    "查看文档 doc.weixin.qq.com/e3_m_EUwZMEXWkqiH。整理规范",
  );
  assert.equal(
    taskDisplayTitle({ id: "t1", title: "PC&Console 指标筛选埋点 (#1120427644140165979)", text: "长指令" }),
    "PC&Console 指标筛选埋点 (#1120427644140165979)",
  );
  assert.equal(
    taskDisplayTitle({ id: "t2", key: "tapd:1120427644140165979", text: "用户要求开发 Databrain 情报需求" }),
    "开发 Databrain 情报需求 #1120427644140165979",
  );
});

test("a delayed history response cannot clear a newer typing state", async () => {
  let finish!: (value: any) => void;
  const state = mount(() => new Promise((resolve) => finish = resolve));
  const pending = state.refresh();
  for (let i = 0; i < 10 && !finish; i++) await Promise.resolve();
  assert(finish, "the history request is in flight");
  state.handleEvent({ type: "thinking_delta", data: "still working" });
  finish({ session: { id: "s" }, messages: [{ seq: 1, role: "user", text: "work" }], running: false });
  await pending;
  assert.equal(state.running.value, true);
});

test("the typing row turns into the reply in one tick: reply merged, typing cleared and the reply avatar eases out of the typing glance", async () => {
  const replies: any[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => release = resolve);
  const reply = { session: { id: "s" }, messages: [{ seq: 2, role: "assistant", text: "答复" }], running: false };
  const api = async (path: string) => { replies.push(path); if (replies.length === 1) return { session: { id: "s" }, messages: [{ seq: 1, role: "user", text: "work" }], running: true, hasMore: false }; await gate; return reply; };
  const state = mount(api);
  await state.refresh();
  state.handleEvent({ type: "started" });
  const seen: Array<[boolean, number]> = [];

  watch(() => [state.running.value, state.visible.value.length], ([running, count]: any) => seen.push([running, count]), { flush: "sync" });
  // message_end and done arrive back to back; the typing row must stay until the reply is in hand.
  state.handleEvent({ type: "message_end" });
  state.handleEvent({ type: "done" });
  assert.equal(state.running.value, true, "typing stays visible while the reply is fetched");
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(state.running.value, true, "typing stays visible while the reply request is pending");
  release();
  for (let i = 0; i < 40 && state.running.value; i++) await Promise.resolve();
  assert.equal(state.running.value, false);
  assert.deepEqual(state.visible.value.map((message: any) => message.seq), [1, 2]);
  assert.equal(state.error.value, "");
  assert(!seen.some(([running, count]) => !running && count < 2), "no state where typing is gone but the reply is not shown: " + JSON.stringify(seen));
  assert(replies.slice(1).every((path) => /\?after=[12]$/.test(path)), "only messages after the newest known sequence are fetched: " + replies.join(", "));
});

test("chat history pages backwards and merges without duplicates", async () => {
  const all = Array.from({ length: 1000 }, (_, i) => ({ seq: i + 1, role: i % 2 ? "assistant" : "user", text: "m" + (i + 1) }));
  const paths: string[] = [];
  const api = async (path: string) => {
    paths.push(path);
    const query = new URLSearchParams(path.split("?")[1]);
    const before = Number(query.get("before") || Infinity), limit = Number(query.get("limit") || 60), after = query.get("after");
    if (after !== null) return { session: { id: "s" }, messages: all.filter((m) => m.seq > Number(after)), hasMore: true, running: false };
    const page = all.filter((m) => m.seq < before).slice(-limit);
    return { session: { id: "s" }, messages: page, hasMore: page[0]?.seq > 1, running: false };
  };
  const messages = ref<any[]>([]), running = ref(false), hasMore = ref(false);
  const history = createChatHistory({ api, path: () => "/chat", messages, running, hasMore, pageSize: 60 });
  await history.load();
  assert.equal(messages.value.length, 60);
  assert.equal(messages.value[0].seq, 941);
  assert.equal(hasMore.value, true);
  await history.older();
  assert.equal(messages.value.length, 120);
  assert.equal(messages.value[0].seq, 881);
  while (hasMore.value) await history.older();
  assert.deepEqual(messages.value.map((m: any) => m.seq), all.map((m) => m.seq));
  all.push({ seq: 1001, role: "assistant", text: "new" });
  await history.newer();
  assert.equal(messages.value.length, 1001);
  assert.deepEqual(mergeMessages([{ seq: 1 }, { seq: 3 }] as any, [{ seq: 2 }, { seq: 3, text: "x" }] as any), [{ seq: 1 }, { seq: 2 }, { seq: 3, text: "x" }]);
});

test("offline messages appear immediately; retry preserves ID, attachments and quote without touching the next draft", async () => {
  const calls: any[] = [];
  let fail = true, finish!: (value: any) => void;
  const state = mount(async (_path: string, method: string, body: any) => {
    if (method !== "POST") return { session: { id: "s" }, messages: [], running: true };
    calls.push(JSON.parse(JSON.stringify(body)));
    if (fail) throw Error("offline");
    return new Promise((resolve) => finish = resolve);
  });
  const composer = state.props.composer;
  composer.text = "explain this";
  composer.attachments = [{ name: "a.png", size: 1, mime: "image/png", data: "YQ==" }, { name: "notes.pdf", size: 1, mime: "application/pdf", data: "Yg==" }];
  composer.quote = { seq: 7, text: "source" };
  const sending = state.send();
  assert.equal(state.outbox.value[0].text, "explain this");
  assert.equal(state.outbox.value[0].sendStatus, "sending");
  assert.equal(composer.text, "");
  assert.equal(composer.attachments.length, 0);
  await sending;
  const message = state.outbox.value[0];
  assert.equal(message.sendStatus, "failed");
  assert.equal(state.error.value, "", "delivery failures stay on the message, not in a banner");
  assert.equal(calls[0].quoteSeq, 7);
  assert.deepEqual(calls[0].images, [{ mime: "image/png", data: "YQ==" }], "images still go as images");
  assert.deepEqual(calls[0].files, [{ name: "notes.pdf", size: 1, mime: "application/pdf", data: "Yg==" }], "any other type goes as a file");
  assert.equal(calls[0].quote, undefined);
  fail = false;
  const retry = state.retry(message);
  state.retry(message);
  composer.text = "next draft";
  composer.quote = { seq: 8, text: "new source" };
  await new Promise<void>((resolve) => setImmediate(resolve));
  finish({});
  await retry;
  assert.equal(calls.length, 2, "double-clicking retry sends only once");
  assert.deepEqual(calls[1], calls[0]);
  assert.equal(message.sendStatus, "sent");
  assert.equal(composer.quote.seq, 8);
  assert.equal(composer.text, "next draft");
  state.messages.value = [{ seq: 1, role: "user", clientMessageId: message.clientMessageId }];
  await nextTick();
  assert.equal(state.outbox.value.length, 0, "server echo replaces the local bubble");
});

test("new messages stay sendable and ordered while an earlier delivery is pending", async () => {
  const sent: string[] = [];
  let finish!: () => void;
  const state = mount(async (_path: string, method: string, body: any) => {
    if (method !== "POST") return { messages: [], running: false };
    sent.push(body.text);
    if (sent.length === 1) await new Promise<void>((resolve) => finish = resolve);
    return {};
  });
  state.props.composer.text = "first";
  const first = state.send();
  state.props.composer.text = "second";
  const second = state.send();
  assert.equal(state.outbox.value.length, 2);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, ["first"]);
  finish();
  await Promise.all([first, second]);
  assert.deepEqual(sent, ["first", "second"]);
});

test("lost history refresh does not turn an acknowledged send into failure", async () => {
  const state = mount(async (_path: string, method: string) => {
    if (method !== "POST") throw Object.assign(Error("offline"), { network: true });
    return {};
  });
  state.props.composer.text = "accepted";
  await state.send();
  assert.equal(state.outbox.value[0].sendStatus, "sent");
  assert.equal(state.error.value, "");
});

test("tab-switch unmount keeps queued outbox sends alive, while logout clearAllOutboxes cancels them before another login", async () => {
  let finish!: () => void, posts = 0;
  const state = mount(async (_path: string, method: string) => {
    if (method !== "POST") return { messages: [], running: false };
    posts++;
    if (posts === 1) await new Promise<void>((resolve) => finish = resolve);
    return {};
  });
  state.props.composer.text = "first";
  const first = state.send();
  state.props.composer.text = "second";
  const second = state.send();
  await new Promise<void>((resolve) => setImmediate(resolve));
  // Unmounting the chat tab does not abort in-flight or queued sends in sharedOutboxStore.
  state.dispose();
  finish();
  await Promise.all([first, second]);
  assert.equal(posts, 2);
  assert.equal(state.outbox.value[0].sendStatus, "sent");
  assert.equal(state.outbox.value[1].sendStatus, "sent");

  // Logout / account switch invalidates queued sends via clearAllOutboxes().
  let finish2!: () => void, posts2 = 0;
  const state2 = mount(async (_path: string, method: string) => {
    if (method !== "POST") return { messages: [], running: false };
    posts2++;
    await new Promise<void>((resolve) => finish2 = resolve);
    return {};
  });
  state2.props.composer.text = "before logout";
  const a = state2.send();
  state2.props.composer.text = "queued before logout";
  const b = state2.send();
  await new Promise<void>((resolve) => setImmediate(resolve));
  state2.clearAllOutboxes();
  finish2();
  await Promise.all([a, b]);
  assert.equal(posts2, 1);
  assert.equal(state2.outbox.value.length, 0);
});

test("server echoes keep pending bubbles in place and a late failed acknowledgement cannot recreate a delivered message", async () => {
  const rejectors: Array<(error: Error) => void> = [];
  const state = mount(async (_path: string, method: string) => {
    if (method !== "POST") return { messages: [], running: true };
    return new Promise((_resolve, reject) => rejectors.push(reject));
  });
  state.props.composer.text = "first";
  const first = state.send();
  state.props.composer.text = "second";
  const second = state.send();
  const firstId = state.outbox.value[0].clientMessageId;
  state.messages.value = [{ seq: 1, role: "user", text: "first", clientMessageId: firstId }];
  await nextTick();
  assert.deepEqual(Array.from(state.displayed.value, (row: any) => row.message.text), ["first", "second"]);
  assert.equal(state.outbox.value[0].afterSeq, 1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  rejectors.shift()!(Error("acknowledgement lost"));
  await first;
  await new Promise<void>((resolve) => setImmediate(resolve));
  rejectors.shift()!(Error("offline"));
  await second;
  assert.equal(state.outbox.value.length, 1);
  assert.equal(state.outbox.value[0].sendStatus, "failed");
});

test("failed earlier messages stay before later server messages, and interrupted queued messages become retryable", async () => {
  const state = mount(async () => { throw Error("offline"); });
  state.props.composer.text = "failed first";
  await state.send();
  state.props.composer.text = "later";
  await state.send();
  const later = state.outbox.value[1];
  state.messages.value = [{ seq: 1, role: "user", text: "later", clientMessageId: later.clientMessageId }];
  await nextTick();
  assert.deepEqual(Array.from(state.displayed.value, (row: any) => row.message.text), ["failed first", "later"]);
  const queued = state.outbox.value[0];
  queued.sendStatus = "sent";
  state.running.value = true;
  await nextTick();
  state.running.value = false;
  await nextTick();
  assert.equal(queued.sendStatus, "failed", "accepted but unprocessed messages can be resent after interruption");
});

test("chat avatars never animate; sidebar and header avatars animate only while a task is running", () => {
  const bubble = readFileSync("web/src/ChatMessage.vue", "utf8");
  assert(!/animate/.test(bubble) && !/<EmployeeAvatar[^>]*animate/.test(chat), "reply and typing avatars in the chat stay still");
  assert(!/<EmployeeAvatar[^>]*animate/.test(readFileSync("web/src/GroupChat.vue", "utf8")), "the group's 正在回复 avatars stay still too");
  assert(readFileSync("web/src/AppSidebar.vue", "utf8").includes(':animate="!entry.sleeping && !!entry.runningTasks"'));
  assert(readFileSync("web/src/EmployeeHeader.vue", "utf8").includes(':animate="working"'));
  const app = readFileSync("web/src/App.vue", "utf8");
  assert(app.includes(`:working="employeeWorkspaceActive && !employee.sleeping && activeTasks.some((task) => task.status === 'running')"`), "queued or waiting tasks do not count as running");
  assert(app.includes("runningTasks: event.data.runningTasks"), "the sidebar row follows live task changes");
  const route = readFileSync("server/routes/api/[...path].ts", "utf8");
  assert(route.includes('store.employeeTaskCountsByEmployees(employeeIds)'));
  assert.match(readFileSync('server/core/store.ts', 'utf8'), /status === "running".*counts\.runningTasks/);
  const avatar = readFileSync("web/src/PixelAvatar.vue", "utf8");
  assert(avatar.includes("IntersectionObserver"), "off-screen avatars pause");
});

test("task status helpers partition active, attention, waiting and ended states mutually exclusively", async () => {
  const { isEnded, needsAttention, isRunningTask, isWaitingTask, taskFilterOf } = await import("../web/src/task-status.js");
  const cases = [
    ["running", "active"],
    ["recovering", "active"],
    ["waiting", "attention"],
    ["approval", "attention"],
    ["queued", "waiting"],
    ["deferred", "waiting"],
    ["done", "history"],
    ["failed", "history"],
    ["cancelled", "history"],
    ["stopped", "history"],
    ["sealed", "history"],
  ];
  for (const [status, expected] of cases) {
    assert.equal(taskFilterOf(status), expected, `${status} belongs to ${expected}`);
    const buckets = [
      isRunningTask(status),
      needsAttention(status),
      isWaitingTask(status),
      isEnded(status),
    ].filter(Boolean);
    assert.equal(buckets.length, 1, `${status} matches exactly one mutually exclusive bucket`);
  }
});
