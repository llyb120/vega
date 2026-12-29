import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { liveRead } from "../web/src/live-read.js";
import { webcrypto } from "node:crypto";
import { computed, nextTick, reactive, ref, shallowRef, watch } from "vue";
import { parse, compileScript, compileTemplate, compileStyle } from "vue/compiler-sfc";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { chatHistory } from "../server/core/chat-page";
import { NEW_TASK_NOTICE } from "../server/core/new-session";
import { employeeCall } from "./public-call";
import { createChatHistory, mergeMessages } from "../web/src/chat-history.js";
import {
  employeeChatMessages,
  continuesPrevious,
  chatCardVisibility,
  messageTaskId,
  taskAccentColor,
  taskDisplayTitle,
} from "../web/src/conversation.js";
import { foldChatVersionCards } from "../shared/chat-version-cards";
import { attachmentPayload, clearAttachments, isImage } from "../web/src/attachments.js";
import { createOutboxStore, useOutbox } from "../web/src/use-outbox.js";
import { useStickBottom } from "../web/src/use-stick-bottom.js";

async function fixture() {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(
    store,
    new Catalog(store, new Subscriptions(store, "")),
    new Chrome(store, new ChromeBridge(), ""),
  );
  engine.employee.closed = true;
  await store.put("config", {
    scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] },
    provider: {
      fixture: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: { model: { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } } },
      },
    },
  });
  const created = await engine.employee.create({ name: "Topic Bot" }, "owner");
  const employee = await engine.employee.for(created.id);
  const chat = await employee.chat("owner");
  const close = async () => {
    await engine.close();
    await store.close();
  };
  return { store, engine, employee, chat, close };
}

test("DM topicMessages collects kickoff, progress, deliveries, echoes, chains, and topic follow-ups while excluding unrelated chatter and tool rows", async () => {
  const { store, engine, employee, chat, close } = await fixture();
  try {
    // 1. Kickoff turn via Engine.run creating task A with a tool call + conversational reply.
    let callIdx = 0;
    const replies = [
      {
        role: "assistant",
        text: "收到，我先去排查灰度日志。",
        calls: [{ id: "c_add_a", ...employeeCall({ action: "add", kind: "todo", title: "排查灰度日志", text: "排查灰度日志异常" }) }],
      },
      { role: "assistant", text: "已经建好任务开始查了。" },
    ];
    engine.providers.chat = async () => replies[callIdx++] as any;
    await engine.run(chat.id, { role: "user", text: "帮我查一下灰度日志异常" });

    const tasksAfterA = (await employee.state()).tasks;
    assert.equal(tasksAfterA.length, 1);
    const taskA = tasksAfterA[0];
    assert.ok(taskA.chatSource?.seq === 1, "chatSource points at kickoff user turn");
    assert.deepEqual(taskA.chatSourceSeqs, [1], "chatSourceSeqs preserves kickoff seq");

    // 2. Unrelated DM chatter & a second independent task B.
    const chatter = await store.append(chat.id, { role: "user", text: "今天天气怎么样？" });
    const chatterReply = await store.append(chat.id, { role: "assistant", text: "今天晴朗。", replyToSeq: chatter.seq });
    const createdB = await employee.execute("", { action: "add", kind: "todo", title: "核对账单", text: "核对月度账单" });
    const taskBId = createdB.value.id as string;
    const bUser = await store.append(chat.id, { role: "user", text: "顺便看下账单", topicTaskId: taskBId });
    const bReply = await store.append(chat.id, { role: "assistant", text: "账单正在核对中。", topicTaskId: taskBId, replyToSeq: bUser.seq });
    await employee.toChat(chat.id, undefined, {
      role: "assistant",
      text: "**已交付**\n\n账单核对完毕。",
      delivery: true,
      tasks: [{ id: taskBId, title: "核对账单", status: "done" }],
    }, false);
    const mainNewNotice = await store.append(chat.id, { role: "assistant", notice: true, newTask: true, text: NEW_TASK_NOTICE });
    const bNewNotice = await store.append(chat.id, { role: "assistant", notice: true, newTask: true, text: NEW_TASK_NOTICE, topicTaskId: taskBId });

    // 3. Task A progress milestone via tellUser (auto-tagged with topicTaskId, no tasks card).
    employee.busy.set(taskA.id, { computer: false, session: "" });
    await employee.update((s) => {
      employee.task(s, taskA.id).status = "running";
    });
    const prog = await employee.execute(taskA.id, { action: "progress", text: "已定位到网关超时", tellUser: true });
    assert.equal(prog.value.toldUser, false);
    assert.equal((await employee.findTask(taskA.id))!.progress.at(-1).text, "已定位到网关超时");

    // 4. Task A delivery + echoed user reply via appendChatReply (both auto-tagged with topicTaskId).
    await employee.toChat(chat.id, undefined, {
      role: "assistant",
      text: "**需要你处理**\n\n确认是否回滚灰度？",
      delivery: true,
      tasks: [{ id: taskA.id, title: "排查灰度日志", status: "waiting" }],
    }, false);
    const deliveryMsg = (await store.messages(chat.id)).at(-1)!;
    assert.equal(deliveryMsg.topicTaskId, taskA.id, "single-task DM toChat auto-derives topicTaskId");

    await employee.appendChatReply(chat.id, deliveryMsg, "先不要回滚，继续抓包");
    const echoMsg = (await store.messages(chat.id)).at(-1)!;
    assert.equal(echoMsg.topicTaskId, taskA.id, "appendChatReply inherits topicTaskId");

    // 5. Chain sibling task A2 sharing chainId with task A.
    const chainId = taskA.chainId || "chain_alpha";
    await employee.update((s) => {
      employee.task(s, taskA.id).chainId = chainId;
      employee.task(s, taskA.id).chainSeq = 1;
    });
    const createdA2 = await employee.execute("", { action: "add", kind: "todo", title: "灰度修复跟进", text: "修复网关超时" });
    const taskA2Id = createdA2.value.id as string;
    await employee.update((s) => {
      const t2 = employee.task(s, taskA2Id);
      t2.chainId = chainId;
      t2.chainSeq = 2;
      t2.parentId = taskA.id;
    });
    const a2Msg = await store.append(chat.id, { role: "user", text: "后续修复也一并跟进", topicTaskId: taskA2Id });

    // 6. Topic-scoped /new notice + explicit topic follow-up through Engine.run.
    const topicNewNotice = await store.append(chat.id, {
      role: "assistant",
      notice: true,
      newTask: true,
      text: NEW_TASK_NOTICE,
      topicTaskId: taskA.id,
    });
    let capturedPrompt = "";
    engine.providers.chat = async (_model, system, messages) => {
      capturedPrompt = system + "\n" + messages.map((m: any) => m.text || "").join("\n");
      return { role: "assistant", text: "好的，已按最新规则补充抓包。" } as any;
    };
    await engine.run(chat.id, { role: "user", text: "只抓 5xx 响应头", topicTaskId: taskA.id });
    assert.match(capturedPrompt, /本次话题关联任务/, "DM topic turn focuses the topic task in prompt");

    const allRows = await store.messages(chat.id);
    const topicReply = allRows.at(-1)!;
    assert.equal(topicReply.topicTaskId, taskA.id, "DM topic assistant reply persists topicTaskId");
    assert.equal(topicReply.tasks, undefined, "DM topic assistant reply does not attach a tasks card");
    assert.ok(topicReply.replyToSeq && topicReply.replyToSeq > 0, "DM topic assistant reply records replyToSeq");

    // 7. Collect topic messages for taskA and verify exact inclusion & exclusion.
    const scoped = await employee.topicMessages(taskA.id);
    const texts = scoped.map((m) => m.text);
    assert.deepEqual(texts, [
      "帮我查一下灰度日志异常",
      "已经建好任务开始查了。",
      "**需要你处理**\n\n确认是否回滚灰度？",
      "先不要回滚，继续抓包",
      "后续修复也一并跟进",
      NEW_TASK_NOTICE,
      "只抓 5xx 响应头",
      "好的，已按最新规则补充抓包。",
    ]);
    assert.ok(!scoped.some((m) => m.role === "tool"), "hidden tool rows are stripped");
    assert.ok(!scoped.some((m) => m.seq === chatter.seq || m.seq === chatterReply.seq), "unrelated DM chatter excluded");
    assert.ok(!scoped.some((m) => m.seq === bUser.seq || m.seq === bReply.seq), "other task topic messages excluded");
    assert.ok(!scoped.some((m) => m.seq === mainNewNotice.seq || m.seq === bNewNotice.seq), "non-matching /new notices excluded");
    assert.ok(scoped.some((m) => m.seq === topicNewNotice.seq), "topic-scoped /new notice included");
    assert.ok(scoped.some((m) => m.seq === a2Msg.seq), "same-chain sibling task message included");

    // 8. Non-contiguous pagination via chatHistory(..., scoped).
    const tailPage = await chatHistory(store, chat.id, new URLSearchParams("limit=2"), scoped);
    assert.equal(tailPage.hasMore, true);
    assert.deepEqual(tailPage.messages.map((m) => m.text), ["只抓 5xx 响应头", "好的，已按最新规则补充抓包。"]);
    const firstTailSeq = tailPage.messages[0].seq!;
    const olderPage = await chatHistory(store, chat.id, new URLSearchParams(`before=${firstTailSeq}&limit=3`), scoped);
    assert.equal(olderPage.hasMore, true);
    assert.deepEqual(olderPage.messages.map((m) => m.text), ["先不要回滚，继续抓包", "后续修复也一并跟进", NEW_TASK_NOTICE]);
    const afterPage = await chatHistory(store, chat.id, new URLSearchParams(`after=${firstTailSeq}`), scoped);
    assert.deepEqual(afterPage.messages.map((m) => m.text), ["好的，已按最新规则补充抓包。"]);
    assert.equal(afterPage.lastSeq, topicReply.seq);

    // 9. taskInfoMap returns live status + compact metadata in one pass.
    await employee.update((s) => {
      employee.task(s, taskA.id).title = "排查灰度日志";
    });
    const info = await employee.taskInfoMap([taskA.id, taskBId, "nonexistent-task"]);
    assert.equal(info.taskStatus[taskA.id], "running");
    assert.equal(info.taskStatus[taskBId], "queued");
    assert.equal("nonexistent-task" in info.taskStatus, false);
    assert.equal(info.taskMeta[taskA.id].title, "排查灰度日志");
    assert.equal(info.taskMeta[taskBId].title, "核对账单");
    assert.equal(info.taskMeta[taskA.id].chainId, chainId);
    assert.equal(info.taskMeta[taskA.id].chainSeq, 1);

    // 10. Validation errors: 400 on blank/invalid ID, 404 on unknown or foreign employee's task.
    await assert.rejects(employee.topicMessages(""), { statusCode: 400 });
    await assert.rejects(employee.topicMessages("x".repeat(129)), { statusCode: 400 });
    await assert.rejects(employee.topicMessages("missing-task-id"), { statusCode: 404 });

    const otherBot = await engine.employee.for((await engine.employee.create({ name: "Other Bot" }, "owner")).id);
    const foreignTask = await otherBot.execute("", { action: "add", kind: "todo", text: "Foreign work" });
    await assert.rejects(employee.topicMessages(foreignTask.value.id), { statusCode: 404 });
  } finally {
    await close();
  }
});

test("DM task-state evidence distinguishes deletion from filtered, unresolved and foreign links", async () => {
  const { engine, employee, close } = await fixture();
  try {
    const add = async (e: typeof employee, title: string) => String((await e.execute("", {action:"add",kind:"todo",text:title})).value.id);
    const live = await add(employee,"正在处理的定时子任务"), retired = await add(employee,"敏感归档名不可回显");
    const other = await engine.employee.for((await engine.employee.create({name:"另一个独立 Bot"},"other")).id);
    const foreign = await add(other,"其他 BOT 的任务");
    for (const [e,id] of [[employee,retired],[other,foreign]] as const) {
      await e.updateTask(id,t=>{t.status="done";t.finishedAt=Date.now();});
      await e.control({action:"remove",id});
    }
    const before = await employee.findTask(live); assert(before);
    const owner = await employee.taskInfoMap([live,retired,foreign,"missing"],true);
    assert.equal(owner.taskStatus[live],before.status);
    assert.equal(owner.taskStatus[retired],"deleted", "a real same-bot tombstone");
    assert.equal(owner.taskStatus[foreign],undefined);
    assert.equal(owner.taskStatus.missing,undefined);
    assert.equal(owner.taskMeta[retired],undefined,"no archived title or payload");
    const viewer=await employee.taskInfoMap([retired,foreign],false);
    assert.deepEqual(viewer,{taskStatus:{},taskMeta:{}},"no private tombstone oracle");
  } finally { await close(); }
});

test("DM topicMessages restores legacy kickoff when chatSource moved and attaches topicTaskId on error replies", async () => {
  const { store, engine, employee, chat, close } = await fixture();
  try {
    // Legacy task created via tool call without chatSourceSeqs, whose chatSource later moved to a follow-up seq.
    let step = 0;
    engine.providers.chat = async () =>
      (step++ === 0
        ? {
            role: "assistant",
            text: "马上创建旧任务。",
            calls: [{ id: "legacy_c1", ...employeeCall({ action: "add", kind: "todo", title: "历史迁移任务", text: "迁移历史数据" }) }],
          }
        : { role: "assistant", text: "历史迁移任务已建好。" }) as any;
    await engine.run(chat.id, { role: "user", text: "帮我迁移历史数据" });
    const legacyTask = (await employee.state()).tasks[0];
    const unrelated = await store.append(chat.id, { role: "user", text: "中间闲聊一句" });
    const laterSource = await store.append(chat.id, { role: "user", text: "顺便加一个过滤条件" });

    // Simulate legacy record: clear chatSourceSeqs and move chatSource to laterSource.
    await employee.update((s) => {
      const t = employee.task(s, legacyTask.id);
      delete t.chatSourceSeqs;
      t.chatSource = { session: chat.id, seq: laterSource.seq! };
      t.status = "done";
      t.finishedAt = Date.now();
    });

    const recovered = await employee.topicMessages(legacyTask.id);
    assert.deepEqual(
      recovered.map((m) => m.text),
      ["帮我迁移历史数据", "历史迁移任务已建好。", "顺便加一个过滤条件"],
      "tool creation receipt recovers the original kickoff even after chatSource moved and without chatSourceSeqs",
    );
    assert.ok(!recovered.some((m) => m.seq === unrelated.seq));

    // When a DM topic turn fails with a provider error, the error bubble still carries topicTaskId + replyToSeq.
    engine.providers.chat = async () => {
      throw Error("provider transient failure");
    };
    await assert.rejects(
      engine.run(chat.id, { role: "user", text: "追问一下历史迁移结果", topicTaskId: legacyTask.id }),
      /provider transient failure/,
    );
    const allAfterErr = await store.messages(chat.id);
    const errBubble = allAfterErr.findLast((m) => m.role === "assistant" && m.error);
    assert.ok(errBubble, "assistant error bubble was persisted");
    assert.equal(errBubble.topicTaskId, legacyTask.id, "DM error reply stays inside the task topic");
    assert.ok(errBubble.replyToSeq && errBubble.replyToSeq > 0);
    const afterErr = await employee.topicMessages(legacyTask.id);
    assert.ok(afterErr.some((m) => m.seq === errBubble.seq), "error reply appears inside topicMessages");
    assert.ok(!afterErr.some((m) => m.role === "system"), "hidden system turn_aborted markers are stripped from topicMessages");
  } finally {
    await close();
  }
});

test("EmployeeChat.vue, WorkPanel.vue, and App.vue compile cleanly as Vue Vapor SFCs and wire DM task topics", () => {
  for (const file of ["web/src/EmployeeChat.vue", "web/src/WorkPanel.vue", "web/src/App.vue"]) {
    const source = readFileSync(file, "utf8");
    const { descriptor, errors } = parse(source, { filename: file });
    assert.deepEqual(errors, [], `${file} parses cleanly`);
    const script = compileScript(descriptor, { id: "topic-test" });
    assert.ok(script.content.length > 0, `${file} script compiles`);
    if (descriptor.template) {
      const tpl = compileTemplate({
        source: descriptor.template.content,
        filename: file,
        id: "topic-test",
        compilerOptions: { bindingMetadata: script.bindings },
      });
      assert.deepEqual(tpl.errors, [], `${file} template compiles`);
    }
    for (const style of descriptor.styles) {
      const css = compileStyle({ source: style.content, filename: file, id: "data-v-topic", scoped: Boolean(style.scoped) });
      assert.deepEqual(css.errors, [], `${file} CSS compiles`);
    }
  }

  // Verify API route contract in server/routes/api/[...path].ts
  const route = readFileSync("server/routes/api/[...path].ts", "utf8");
  assert.ok(route.includes('query.has("topicTaskId")'));
  assert.ok(route.includes("employee.topicMessages(rawTopicTaskId, session.id)"));
  assert.ok(route.includes("...(rawTopicTaskId ? [rawTopicTaskId] : [])"));
  assert.ok(route.includes("employee.taskInfoMap(referencedTaskIds, access.mine)"));
  assert.ok(route.includes("taskMeta,"));
  assert.ok(route.includes("topicTaskId ?? null"));

  // Verify App.vue & WorkPanel.vue wiring
  const app = readFileSync("web/src/App.vue", "utf8");
  assert.ok(app.includes(':selected-task="selectedChatTopic"'));
  assert.ok(app.includes('@task="openChatTaskTopic"'));
  assert.ok(app.includes(`@exit-topic="setChatTopic('')"`));
  assert.ok(!app.includes("<WorkPanel"),"chat has no duplicate work panel");
  assert.ok(app.includes(':artifact-target="employeeTaskArtifactFocus"'),"exact original references survive in the secondary task detail");

  const panel = readFileSync("web/src/WorkPanel.vue", "utf8");
  assert.ok(panel.includes('focus: { type: String, default: "" }'));
  assert.ok(panel.includes('"select"'));
  assert.ok(panel.includes('if (id !== (props.focus || "")) emit("select", id)'));
});

test("EmployeeChat topic mode isolates drafts, outbox, sends topicTaskId, toggles main/topic, and exits on 404", async () => {
  const src = readFileSync("web/src/EmployeeChat.vue", "utf8").replaceAll("\r\n", "\n");
  const slice = (start: string, end: string) => {
    const i = src.indexOf(start);
    const j = src.indexOf(end, i >= 0 ? i : 0);
    assert.ok(i >= 0 && j > i, `missing slice ${start} -> ${end}`);
    return src.slice(i, j);
  };

  const posts: any[] = [];
  const gets: string[] = [];
  const emitted: any[] = [];
  let topicRows: any[] = [
    { seq: 2, role: "user", text: "查一下灰度", topicTaskId: "t1" },
    { seq: 5, role: "assistant", text: "正在排查灰度日志", topicTaskId: "t1" },
  ];
  let failTopic404 = false, dialogId = "s1", updateRev = 3;

  const api = async (path: string, method = "GET", body?: any) => {
    if (method === "POST") {
      posts.push({ path, body: JSON.parse(JSON.stringify(body)) });
      const nextSeq = (topicRows.at(-1)?.seq || 5) + 1;
      if (body.topicTaskId === "t1") {
        topicRows = [...topicRows, { seq: nextSeq, role: "user", text: body.text, topicTaskId: body.topicTaskId, clientMessageId: body.clientMessageId }];
      }
      return {};
    }
    gets.push(path);
    if (path.includes("topicTaskId=t-missing") || failTopic404) {
      throw Object.assign(Error("任务话题不存在"), { status: 404 });
    }
    if (path.includes("topicTaskId=t1")) {
      const q = new URLSearchParams(path.split("?")[1]);
      const after = q.get("after");
      const rows = after !== null ? topicRows.filter((m) => m.seq > Number(after)) : topicRows;
      return {
        session: { id: dialogId },
        updateRev, messages: rows,
        hasMore: false,
        lastSeq: topicRows.at(-1)?.seq || 0,
        running: false,
        taskStatus: { t1: "running" },
        taskMeta: { t1: { id: "t1", title: "排查灰度日志", status: "running" } },
      };
    }
    return {
      session: { id: dialogId },
      updateRev,
      messages: [
        { seq: 1, role: "user", text: "无关闲聊" },
        ...topicRows,
      ],
      hasMore: false,
      running: false,
      taskStatus: { t1: "running" },
      taskMeta: { t1: { id: "t1", title: "排查灰度日志", status: "running" } },
    };
  };

  const messages = shallowRef<any[]>([]);
  const olderReferences = shallowRef<any[]>([]);
  const running = ref(false);
  const stopping = ref(false);
  const waking = ref(false);
  const hasMore = ref(false);
  const loadingOlder = ref(false);
  const hydrated = ref(false);
  const moodWeather = ref("");
  const props: any = reactive({
    employeeId: "emp1",
    userId: "u1",
    api,
    readonly: false,
    tasks: [{ id: "t1", title: "排查灰度日志", status: "running" }],
    selectedTask: null,
    composer: reactive({ text: "", attachments: [], quote: undefined, taskRefs: [] }),
  });
  const history = createChatHistory({ api, path: () => "/employees/emp1/chat", messages, running, hasMore });
  const outboxStore = createOutboxStore();
  const scrollMem = new Map<string, any>();

  const context: any = {
    liveRead,
    console,
    ref,
    shallowRef,
    computed,
    watch,
    crypto: webcrypto,
    nextTick,
    setTimeout,
    clearTimeout,
    Float64Array,
    Map,
    Set,
    encodeURIComponent,
    history,
    messages,
    olderReferences,
    running,
    stopping,
    waking,
    hasMore,
    loadingOlder,
    hydrated,
    moodWeather,
    error: ref(""),
    notice: ref(""),
    transcript: ref({ scrollTop: 0, scrollHeight: 1000, clientHeight: 500 }),
    listEl: ref(null),
    input: ref(null),
    uploading: ref(false),
    artifactSession: ref(""),
    props,
    emit: (name: string, ...args: any[]) => emitted.push({ name, args }),
    employeeChatMessages,
    foldChatVersionCards,
    continuesPrevious,
    chatCardVisibility,
    messageTaskId,
    taskAccentColor,
    taskDisplayTitle,
    attachmentPayload,
    clearAttachments,
    isImage,
    mergeMessages,
    useOutbox,
    sharedOutboxStore: outboxStore,
    useStickBottom,
    seenSeq: () => 0,
    markSeen: () => {},
    saveEmployeeScroll: (k: string, v: any) => scrollMem.set(k, v),
    getEmployeeScroll: (k: string) => scrollMem.get(k),
    ready: true,
    fillViewport: async () => {},
    clearArchive: () => {},
  };

  const ctrl = vm.runInNewContext(
    [
      slice("const draft = computed", "const visible ="),
      slice("const visible =", "// 我发出的消息"),
      slice("function mergeServerTaskStatus", "const history = createChatHistory"),
      slice("async function refresh(apply", "const {\n  uploading,"),
      slice("async function send()", "async function stop()"),
      slice("watch(\n  [() => props.selectedTask?.taskId", "// `message_end` and `done`"),
      "({ draft, viewMode, inTopic, activeTopicId, selectedTopicTitle, topicState, visible, displayed, chooseView, loadTopic, refresh, send, openMessageTask, exitTopic, _dispose: () => { disposed = true; stick.dispose(); } })",
    ].join("\n"),
    context,
  );

  try {
    // 1. Load main DM chat: shows all messages and attaches topicContext stripe for task t1 messages.
    await history.load();
    await nextTick();
    assert.deepEqual(ctrl.displayed.value.map((r: any) => r.message.text), ["无关闲聊", "查一下灰度", "正在排查灰度日志"]);
    assert.equal(ctrl.displayed.value[0].topicContext, undefined);
    assert.equal(ctrl.displayed.value[1].topicContext?.id, "t1");
    assert.equal(ctrl.displayed.value[1].topicContext?.title, "排查灰度日志");

    // 2. Keep a draft in main chat, then enter task t1 topic via selectedTask watcher.
    ctrl.draft.value = "主对话草稿";
    props.selectedTask = { taskId: "t1", title: "排查灰度日志", openTick: 1 };
    await nextTick();
    await new Promise((r) => setTimeout(r, 10));
    await nextTick();

    assert.equal(ctrl.inTopic.value, true);
    assert.equal(ctrl.selectedTopicTitle.value, "排查灰度日志");
    assert.deepEqual(ctrl.displayed.value.map((r: any) => r.message.text), ["查一下灰度", "正在排查灰度日志"], "only task-related messages shown in topic");
    assert.equal(ctrl.displayed.value[0].topicContext, undefined, "no redundant topic stripe inside topic view");
    assert.equal(ctrl.draft.value, "", "topic has its own isolated draft");

    // 3. Send a reply inside topic: POST includes topicTaskId: "t1" and main draft stays untouched.
    ctrl.draft.value = "请重点看 502 日志";
    await ctrl.send();
    await nextTick();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body.topicTaskId, "t1");
    assert.equal(posts[0].body.text, "请重点看 502 日志");
    assert.ok(ctrl.displayed.value.some((r: any) => r.message.text === "请重点看 502 日志"));

    // 4. Switch back to 全部对话: restores main draft and refreshes to include the new topic message.
    await ctrl.chooseView("main");
    await nextTick();
    assert.equal(ctrl.inTopic.value, false);
    assert.equal(ctrl.draft.value, "主对话草稿", "main draft preserved across topic switch");
    assert.ok(ctrl.displayed.value.some((r: any) => r.message.text === "无关闲聊"));
    assert.ok(ctrl.displayed.value.some((r: any) => r.message.text === "请重点看 502 日志"));

    // 4b. Passive task/panel updates while WorkPanel remains open on t1 must NOT pull viewMode back to topic!
    // App.vue's selectedChatTopic computed returns a fresh object reference whenever employeeTaskById updates.
    props.tasks = [{ id: "t1", title: "排查灰度日志（进度更新 2/5）", status: "running" }];
    props.selectedTask = { taskId: "t1", title: "排查灰度日志（进度更新 2/5）", openTick: 1 };
    await nextTick();
    await ctrl.refresh();
    await nextTick();
    assert.equal(ctrl.viewMode.value, "main", "passive selectedTask recomputation must keep main view");
    assert.equal(ctrl.inTopic.value, false, "must stay in 全部对话 across task progress & chat refresh");
    assert.equal(ctrl.selectedTopicTitle.value, "排查灰度日志（进度更新 2/5）", "topic bar title still updates live");

    props.tasks = [{ id: "t1", title: "排查灰度日志（等待补充）", status: "waiting" }];
    props.selectedTask = { taskId: "t1", title: "排查灰度日志（等待补充）", openTick: 1 };
    await nextTick();
    assert.equal(ctrl.viewMode.value, "main", "status transition to waiting must not pull back to topic");
    assert.equal(ctrl.inTopic.value, false);

    // 5. Clicking the same task card from main view re-enters topic without emitting redundant task event.
    emitted.length = 0;
    ctrl.openMessageTask("t1");
    await nextTick();
    assert.equal(ctrl.viewMode.value, "topic");
    assert.equal(emitted.length, 0);

    // 5b. Switch back to 全部对话 again, then simulate an explicit openChatTaskTopic / WorkPanel re-select (openTick increments).
    await ctrl.chooseView("main");
    await nextTick();
    assert.equal(ctrl.inTopic.value, false);
    props.selectedTask = { taskId: "t1", title: "排查灰度日志（等待补充）", openTick: 2 };
    await nextTick();
    await new Promise((r) => setTimeout(r, 10));
    await nextTick();
    assert.equal(ctrl.viewMode.value, "topic", "explicit openTick increment re-enters topic");
    assert.equal(ctrl.inTopic.value, true);

    // 6. The replacement DM has *higher* seqs but a lower update revision.
    // The old topic's incremental read must never merge the new session into it.
    dialogId = "s2"; updateRev = 1;
    topicRows = [
      { seq: 4, role: "user", text: "新会话较早的行", topicTaskId: "t1" },
      { seq: 12, role: "assistant", text: "新会话最后一行", topicTaskId: "t1" },
    ];
    await ctrl.refresh(); await nextTick();
    assert.equal(ctrl.topicState.value.session, "s2");
    assert.equal(ctrl.topicState.value.updateRev, 1);
    assert.deepEqual(ctrl.displayed.value.map((r: any) => r.message.text), ["新会话较早的行", "新会话最后一行"]);
    assert.equal(history.verified, false, "old main history is invalidated immediately");
    assert.deepEqual(messages.value, []);
    assert.ok(gets.at(-1)?.includes("limit=") && !gets.at(-1)?.includes("after="), "range must be reloaded on a new identity");
    await ctrl.chooseView("main"); await nextTick();
    assert.equal(history.session, "s2");
    assert.ok(!ctrl.displayed.value.some((r: any) => r.message.text === "正在排查灰度日志"), "old scope cannot reappear on main view");

    // 7. 404 on deleted/missing task gracefully exits topic mode and emits exit-topic.
    props.selectedTask = { taskId: "t-missing", title: "已删除任务", openTick: 3 };
    await nextTick();
    await new Promise((r) => setTimeout(r, 10));
    await nextTick();
    assert.equal(ctrl.viewMode.value, "main");
    assert.ok(emitted.some((e) => e.name === "exit-topic"), "404 emits exit-topic");
  } finally {
    ctrl._dispose();
    outboxStore.clearAll();
  }
});

test("WorkPanel search re-select and GroupChat passive selectedTask refresh respect manual main-view switch", async () => {
  const panelSrc = readFileSync("web/src/WorkPanel.vue", "utf8").replaceAll("\r\n", "\n");
  const sStart = panelSrc.indexOf("function selectFromSearch(");
  const sEnd = panelSrc.indexOf("\nfunction onAnswerKeydown(", sStart);
  assert.ok(sStart >= 0 && sEnd > sStart);
  const panelEmits: string[] = [];
  const selectedId = ref("t1");
  const { selectFromSearch } = vm.runInNewContext(
    `${panelSrc.slice(sStart, sEnd)}\n({ selectFromSearch })`,
    {
      selectedId,
      selectTask: (id: string) => { selectedId.value = id; },
      emit: (ev: string, id: string) => { if (ev === "select") panelEmits.push(id); },
    },
  );
  selectFromSearch({ taskId: "t1" });
  assert.deepEqual(panelEmits, ["t1"], "re-picking the already-open task in WorkPanel search emits select to re-focus topic");

  const groupSrc = readFileSync("web/src/GroupChat.vue", "utf8").replaceAll("\r\n", "\n");
  assert.ok(
    groupSrc.includes("if (selection && prev && selection.taskId === prev.taskId && selection.employeeId === prev.employeeId) return;"),
    "GroupChat skips showTask when selectedTask object refreshes without changing taskId/employeeId",
  );
});
