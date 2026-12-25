import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import vue from "@vitejs/plugin-vue";
import { build } from "vite";
import {
  deliveryVersionFamilyKey,
  foldDeliveryVersionMessages,
  isFinalDeliveryVersionMessage,
  isHistoryDeliveryVersionMessage,
} from "../shared/delivery-version-history";
import { Catalog } from "../server/core/catalog";
import { chatHistory } from "../server/core/chat-page";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { DeliveryReview } from "../server/core/delivery-review";
import { Engine } from "../server/core/engine";
import { Store, type Message } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { Redactor } from "../server/core/util";

test("version family rules isolate tasks, employees, and deliverables while folding 5 historical versions + standalone final", () => {
  const mkDraft = (seq: number, taskId: string, num: number, opts: {
    id?: string;
    status?: "gaps" | "preview" | "draft" | "unavailable" | "partial";
    author?: { kind: "employee"; id: string; name: string };
    deliverableId?: string;
    text?: string;
  } = {}): Message => ({
    seq,
    role: "assistant",
    at: 1000 + seq * 1000,
    topicTaskId: taskId,
    ...(opts.author ? { author: opts.author } : {}),
    progress: true,
    text: `**第 ${num} 版 · ${num === 1 ? "初稿" : "修订稿"} · 待补证**\n\n${opts.text || `第 ${num} 版草稿说明`}`,
    deliveryVersion: {
      id: opts.id || `${taskId}-v${num}`,
      number: num,
      status: opts.status || "gaps",
      ...(opts.deliverableId ? { deliverableId: opts.deliverableId } : {}),
    },
    tasks: [{ id: taskId, title: `任务 ${taskId}`, status: "running" }],
  });

  const mkFinal = (seq: number, taskId: string, num: number, opts: {
    id?: string;
    status?: "final" | "accepted" | "unverified";
    author?: { kind: "employee"; id: string; name: string };
    deliverableId?: string;
    text?: string;
  } = {}): Message => ({
    seq,
    role: "assistant",
    at: 1000 + seq * 1000,
    topicTaskId: taskId,
    ...(opts.author ? { author: opts.author } : {}),
    delivery: true,
    deliveryQuality: opts.status === "final" || !opts.status ? "full" : "partial",
    conclusion: "success",
    text: opts.text || `**第 ${num} 版 · 最终稿**\n\n最终结论正文`,
    deliveryVersion: {
      id: opts.id || `${taskId}-v${num}`,
      number: num,
      status: opts.status || "final",
      ...(opts.deliverableId ? { deliverableId: opts.deliverableId } : {}),
    },
    tasks: [{ id: taskId, title: `任务 ${taskId}`, status: "done" }],
  });

  // Same task, different deliverableId -> distinct families.
  assert.notEqual(
    deliveryVersionFamilyKey(mkDraft(1, "t1", 1, { deliverableId: "report-a" })),
    deliveryVersionFamilyKey(mkDraft(2, "t1", 1, { deliverableId: "report-b" })),
  );
  // Different tasks -> distinct families.
  assert.notEqual(
    deliveryVersionFamilyKey(mkDraft(1, "t1", 1)),
    deliveryVersionFamilyKey(mkDraft(2, "t2", 1)),
  );
  // Different employees in a group -> distinct families.
  assert.notEqual(
    deliveryVersionFamilyKey(mkDraft(1, "t1", 1, { author: { kind: "employee", id: "e1", name: "甲" } })),
    deliveryVersionFamilyKey(mkDraft(2, "t1", 1, { author: { kind: "employee", id: "e2", name: "乙" } })),
  );

  // Screenshot-like 5 drafts + intervening user message + separate task + final delivery + updated final delivery.
  const userMsg: Message = { seq: 4, role: "user", text: "好的继续补证", at: 4000 };
  const normalReply: Message = { seq: 8, role: "assistant", text: "普通回复不受影响", at: 8000 };
  const raw: Message[] = [
    mkDraft(1, "t1", 1),
    mkDraft(2, "t1", 2),
    mkDraft(3, "t2", 1, { text: "另一任务初稿" }),
    userMsg,
    mkDraft(5, "t1", 3),
    mkDraft(6, "t1", 4),
    mkDraft(7, "t2", 2, { text: "另一任务修订稿" }),
    normalReply,
    mkDraft(9, "t1", 5),
    mkDraft(10, "t1", 1, { deliverableId: "appendix", text: "同任务独立交付物初稿" }),
    mkFinal(11, "t1", 6, { text: "初版最终交付" }),
    mkFinal(12, "t1", 6, { id: "t1-v6", text: "更新后的最终交付" }),
  ];

  const folded = foldDeliveryVersionMessages(raw, {
    taskStatus: { t1: "done", t2: "running" },
  });

  // Expected rows:
  // 1) t1 history card (anchored at seq 1, V1..V5, settled)
  // 2) t2 history card (anchored at seq 3, V1..V2, running/unsettled)
  // 3) userMsg (seq 4)
  // 4) normalReply (seq 8)
  // 5) t1 appendix history card (seq 10, 1 version, independent deliverableId)
  // 6) t1 final delivery card (1 standalone row updated in place to seq 12)
  assert.equal(folded.length, 6);
  const t1History = folded[0] as any;
  assert.equal(isHistoryDeliveryVersionMessage(t1History), true);
  assert.equal(t1History.seq, 1);
  assert.deepEqual(t1History.foldedSeqs, [1, 2, 5, 6, 9]);
  assert.deepEqual(t1History.deliveryVersionHistory.map((v: any) => v.number), [1, 2, 3, 4, 5]);
  assert.equal(t1History.deliveryVersionSettled, true);
  assert(t1History.deliveryVersionHistory.every((v: any) => v.settled === true));

  const t2History = folded[1] as any;
  assert.equal(t2History.seq, 3);
  assert.deepEqual(t2History.deliveryVersionHistory.map((v: any) => v.number), [1, 2]);
  assert.equal(t2History.deliveryVersionSettled, undefined);

  assert.strictEqual(folded[2], userMsg);
  assert.strictEqual(folded[3], normalReply);

  const appendixHistory = folded[4] as any;
  assert.equal(appendixHistory.seq, 10);
  assert.equal(appendixHistory.deliveryVersion?.deliverableId, "appendix");
  assert.equal(appendixHistory.deliveryVersionHistory.length, 1);

  const t1Final = folded[5] as any;
  assert.equal(isFinalDeliveryVersionMessage(t1Final), true);
  assert.equal(t1Final.text, "更新后的最终交付");
  assert.deepEqual(t1Final.foldedSeqs, [11, 12]);
});

test("server upserts 5 historical drafts in place, tracks updatedAfter sync across intervening messages, settles in place, and persists across restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vega-version-fold-srv-"));
  const dbPath = join(dir, "test.sqlite");
  let store = await Store.open(dbPath);
  await store.put("models.dev",{at:Date.now(),data:{}});
  let engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => {
    await engine?.close().catch(() => {});
    await store?.close().catch(() => {});
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  await store.put("config", {
    model: "p/t",
    scenes: { lightweight: ["p/t"], coding: ["p/t"], computer: ["p/t"] },
    provider: { p: { api: "openai-completions", baseURL: "https://unused.test", models: { t: { limit: { context: 128000, output: 8192 } } } } },
  });
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "admin", 0, Date.now(), 0);
  const employeeId = (await engine.employee.create({ name: "乙" }, "owner")).id;
  const emp = await engine.employee.for(employeeId);
  await emp.updateProfile(p => { p.deliveryReviewEnabled = true; });
  const chat = await emp.chat("owner");

  const mkTask = async (title: string) => {
    const taskId = (await emp.execute("", { action: "add", kind: "todo", text: title })).value.id;
    const session = await store.newSession({ taskId, employeeId, ownerId: "owner", asyncCoordinator: true });
    await emp.update((s) => {
      const task = emp.task(s, taskId);
      task.status = "running";
      task.workSession = session.id;
    });
    emp.busy.set(taskId, { session: session.id, computer: false });
    const row = await store.append(session.id, { role: "tool", name: "read", text: `${title} 原始回执` });
    const ref = (await store.append(session.id, { role: "assistant", model: "p/t", text: `${title} 正文` })).seq!;
    return { taskId, session, row, ref };
  };

  const t1 = await mkTask("舆情数据源页面更新");
  const t2 = await mkTask("另一独立任务");
  const makeReviewer = (session: any, pass: boolean) =>
    new DeliveryReview(
      store,
      session,
      new AbortController().signal,
      async (raw) => {
        const input = JSON.parse(raw);
        const okRef = input.receipts.find((r: any) => r.ok)?.ref;
        return JSON.stringify(pass
          ? { passed: true, basis: "receipts", refs: okRef ? [okRef] : [], missing: [] }
          : { passed: false, basis: "receipts", refs: okRef ? [okRef] : [], missing: ["继续补证"] });
      },
      new Redactor(),
    );

  // Produce 5 distinct gap drafts for t1 (with new tool receipt each time so reviewFailures resets and never holds).
  for (let i = 1; i <= 5; i++) {
    const toolRow = await store.append(t1.session.id, { role: "tool", name: "read", text: `第 ${i} 轮补证观测` });
    const bodyRef = (await store.append(t1.session.id, { role: "assistant", model: "p/t", text: `草稿第 ${i} 版内容` })).seq!;
    await emp.execute(
      t1.taskId,
      { action: "complete", text: `原始回执 main#${toolRow.seq}`, summary: `第 ${i} 版摘要`, deliverableRef: [bodyRef] },
      undefined,
      undefined,
      [{ name: "report.md", data: Buffer.from(`v${i}-body`) }],
      undefined,
      { deliveryReview: makeReviewer(t1.session, false) },
    );
    if (i === 2) {
      // User sends an unrelated chat message and t2 posts its own V1 draft in between!
      await store.append(chat.id, { role: "user", text: "中间插入的用户消息" });
      await emp.execute(
        t2.taskId,
        { action: "complete", text: `原始回执 main#${t2.row.seq}`, summary: "t2 摘要", deliverableRef: [t2.ref] },
        undefined,
        undefined,
        [{ name: "other.md", data: Buffer.from("t2-v1") }],
        undefined,
        { deliveryReview: makeReviewer(t2.session, false) },
      );
    }
  }

  const beforeSettle = await store.messages(chat.id);
  const t1Msgs = beforeSettle.filter((m) => m.topicTaskId === t1.taskId && m.deliveryVersion);
  const t2Msgs = beforeSettle.filter((m) => m.topicTaskId === t2.taskId && m.deliveryVersion);
  assert.equal(t1Msgs.length, 1, "5 drafts of t1 must stay folded in 1 DB message row");
  assert.equal(t2Msgs.length, 1, "t2 must keep its own separate DB message row");
  assert.equal(t1Msgs[0].deliveryVersionHistory?.length, 5);
  assert.deepEqual(t1Msgs[0].deliveryVersionHistory?.map((v) => v.number), [1, 2, 3, 4, 5]);
  assert.equal(t1Msgs[0].deliveryVersion?.number, 5);
  assert.equal(t1Msgs[0].deliveryVersionSettled, false);
  const family=t1Msgs[0].deliveryVersion?.revisionFamily;
  if(family){assert.ok(t1Msgs[0].deliveryVersionHistory?.every(v=>v.revisionFamily===family));assert.notEqual(t2Msgs[0].deliveryVersion?.revisionFamily,family);}

  // Incremental sync with ?after=lastSeq&updatedAfter=0 MUST return the updated t1 row (seq 1 <= lastSeq 3)!
  const tailSeq = beforeSettle.at(-1)!.seq!;
  assert.ok(tailSeq > t1Msgs[0].seq!, "intervening messages must sit after t1 history seq");
  const sync1 = await chatHistory(store, chat.id, new URLSearchParams(`after=${tailSeq}&updatedAfter=0`));
  assert.equal(sync1.messages.length, 1);
  assert.equal(sync1.messages[0].seq, t1Msgs[0].seq);
  assert.equal(sync1.messages[0].deliveryVersionHistory?.length, 5);
  assert.ok((sync1.updateRev || 0) > 0);

  // Once client catches up to updateRev, ?after=tailSeq&updatedAfter=rev returns 0 rows.
  const sync2 = await chatHistory(store, chat.id, new URLSearchParams(`after=${tailSeq}&updatedAfter=${sync1.updateRev}`));
  assert.equal(sync2.messages.length, 0);

  // Now settle t1 with final delivery (V6) via accept_partial / final delivery path.
  const finalTool = await store.append(t1.session.id, { role: "tool", name: "read", text: "最终验证全部通过" });
  const finalRef = (await store.append(t1.session.id, { role: "assistant", model: "p/t", text: "最终完整报告" })).seq!;
  const res = await emp.execute(
    t1.taskId,
    { action: "complete", text: `原始回执 main#${finalTool.seq}`, summary: "最终交付结论", deliverableRef: [finalRef] },
    undefined,
    undefined,
    [{ name: "report.md", data: Buffer.from("v6-final") }],
    undefined,
    { deliveryReview: makeReviewer(t1.session, true) },
  );
  assert.equal(res.value.ok, true);
  // Finalize version status + publish standalone final delivery (mirrors scheduler end-of-turn settlement).
  await emp.update(async (s) => {
    const task = emp.task(s, t1.taskId);
    task.status = "done";
    task.finishedAt = Date.now();
    task.result = "最终完整报告";
    const latest = task.deliveryVersions?.at(-1);
    if (latest?.status === "draft") latest.status = "final";
    await (emp as any).publishFinalDeliveryToChat(chat.id, task, {
      role: "assistant",
      text: "**第 6 版 · 最终稿**\n\n最终交付结论\n\n**已交付**",
      delivery: true,
      deliveryQuality: "full",
      conclusion: "success",
      deliveryVersion: { id: latest!.id, number: latest!.number, status: "final" },
      tasks: [{ id: task.id, title: task.title || task.text, status: "done" }],
    }, false);
    // Re-publish an updated final delivery for the same family -> must update in place (still 1 final message).
    await (emp as any).publishFinalDeliveryToChat(chat.id, task, {
      role: "assistant",
      text: "**第 6 版 · 最终稿**\n\n最终交付结论（修订说明）\n\n**已交付**",
      delivery: true,
      deliveryQuality: "full",
      conclusion: "success",
      deliveryVersion: { id: latest!.id, number: latest!.number, status: "final" },
      tasks: [{ id: task.id, title: task.title || task.text, status: "done" }],
    }, false);
  });

  // Incremental sync picks up BOTH the settled history card update (seq 1) AND the new final delivery (seq 4).
  const syncAfterSettle = await chatHistory(store, chat.id, new URLSearchParams(`after=${tailSeq}&updatedAfter=${sync1.updateRev}`));
  assert.equal(syncAfterSettle.messages.length, 2);
  assert.equal(syncAfterSettle.messages[0].seq, t1Msgs[0].seq);
  assert.equal(syncAfterSettle.messages[0].deliveryVersionSettled, true);
  assert.match(syncAfterSettle.messages[0].text!, /已结算/);
  assert.equal(syncAfterSettle.messages[1].delivery, true);
  if(family)assert.equal(syncAfterSettle.messages[1].deliveryVersion?.revisionFamily,family);
  assert.match(syncAfterSettle.messages[1].text!, /修订说明/);

  // Simulate full restart: close store + engine and reopen SQLite from disk.
  emp.busy.delete(t1.taskId);
  emp.busy.delete(t2.taskId);
  await engine.close();
  await store.close();

  store = await Store.open(dbPath);
  engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;

  const reloaded = await store.messages(chat.id);
  const t1After = reloaded.filter((m) => m.topicTaskId === t1.taskId && m.deliveryVersion);
  assert.equal(t1After.length, 2, "after restart: exactly 1 history message + 1 final delivery message");
  assert.equal(t1After[0].deliveryVersionHistory?.length, 5);
  assert.equal(t1After[0].deliveryVersionSettled, true);
  assert.equal(t1After[1].delivery, true);
  assert.equal(t1After[1].deliveryVersion?.status, "final");
  assert.match(t1After[1].text!, /修订说明/);
});

test("group chat upserts delivery version history in place with messageUpdated=true, unreadDelta=0, and scoped topic sync", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vega-version-fold-grp-"));
  const store = await Store.open(join(dir, "test.sqlite"));
  await store.put("models.dev",{at:Date.now(),data:{}});
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => {
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  await store.put("config", {
    model: "p/t",
    scenes: { lightweight: ["p/t"], coding: ["p/t"], computer: ["p/t"] },
    provider: { p: { api: "openai-completions", baseURL: "https://unused.test", models: { t: { limit: { context: 128000, output: 8192 } } } } },
  });
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "admin", 0, Date.now(), 0);
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "member", "member", "unused", "operator", 0, Date.now(), 0);
  const owner = { id: "owner", username: "owner", role: "admin" as const };
  const employeeId = (await engine.employee.create({ name: "群乙" }, "owner")).id;
  const emp = await engine.employee.for(employeeId);
  await emp.updateProfile(p => { p.deliveryReviewEnabled = true; });
  const created = await engine.groups.create(owner, { name: "交付测试群", users: ["member"], employees: [employeeId] });
  const group = (await engine.groups.get(created.id))!;

  const groupEvents: any[] = [];
  engine.events.on("event", (e: any) => {
    if (e?.type === "group_changed" && e.data?.groupId === group.id && e.targetUser === "member") {
      groupEvents.push(e.data);
    }
  });

  const taskId = (await emp.execute("", { action: "add", kind: "todo", text: "群内多版交付" })).value.id;
  const workSession = await store.newSession({ taskId, employeeId, ownerId: "owner", asyncCoordinator: true, taskGroupId: group.id });
  await emp.update((s) => {
    const task = emp.task(s, taskId);
    task.status = "running";
    task.workSession = workSession.id;
    task.group = { groupId: group.id, name: group.name, requester: { kind: "user", id: "owner", name: "owner" }, byOwner: true, hop: 0 };
  });
  emp.busy.set(taskId, { session: workSession.id, computer: false });

  const reject = () => new DeliveryReview(
    store,
    workSession,
    new AbortController().signal,
    async (raw) => {
      const input = JSON.parse(raw);
      const okRef = input.receipts.find((r: any) => r.ok)?.ref;
      return JSON.stringify({ passed: false, basis: "receipts", refs: okRef ? [okRef] : [], missing: ["补证"] });
    },
    new Redactor(),
  );

  for (let i = 1; i <= 3; i++) {
    const toolRow = await store.append(workSession.id, { role: "tool", name: "read", text: `群观测 ${i}` });
    const bodyRef = (await store.append(workSession.id, { role: "assistant", model: "p/t", text: `群草稿 ${i}` })).seq!;
    await emp.execute(
      taskId,
      { action: "complete", text: `回执 main#${toolRow.seq}`, summary: `摘要 ${i}`, deliverableRef: [bodyRef] },
      undefined,
      undefined,
      [{ name: "g.md", data: Buffer.from(`gv-${i}`) }],
      undefined,
      { deliveryReview: reject() },
    );
    if (i === 1) {
      await store.append(group.session, { role: "user", text: "群里穿插的讨论消息", author: { kind: "user", id: "member", name: "member" }, hop: 0 });
    }
  }

  const groupMsgs = await store.messages(group.session);
  const versionMsgs = groupMsgs.filter((m) => m.deliveryVersion);
  assert.equal(versionMsgs.length, 1, "group chat must merge 3 drafts into 1 row");
  assert.deepEqual(versionMsgs[0].deliveryVersionHistory?.map((v) => v.number), [1, 2, 3]);
  // First draft emits unreadDelta=1, subsequent in-place updates emit messageUpdated=true & unreadDelta=0.
  const firstEvent = groupEvents.find((e) => e.messageSeq === versionMsgs[0].seq && !e.messageUpdated);
  const updatedEvents = groupEvents.filter((e) => e.messageSeq === versionMsgs[0].seq && e.messageUpdated === true);
  assert.ok(firstEvent, "initial group history card must emit normal event");
  assert.equal(updatedEvents.length, 2, "V2 and V3 must emit messageUpdated=true");
  assert(updatedEvents.every((e) => e.unreadDelta === 0), "in-place updates must not bump group unread");

  // Topic-scoped incremental fetch with updatedAfter=0 also picks up the updated history row!
  const scoped = await engine.groups.topicMessages(group, taskId);
  const tailSeq = groupMsgs.at(-1)!.seq!;
  const scopedSync = await chatHistory(store, group.session, new URLSearchParams(`after=${tailSeq}&updatedAfter=0`), scoped);
  assert.equal(scopedSync.messages.length, 1);
  assert.equal(scopedSync.messages[0].seq, versionMsgs[0].seq);
  assert.equal(scopedSync.messages[0].deliveryVersionHistory?.length, 3);
  emp.busy.delete(taskId);
});

const browserFixture = String.raw`
  import { createApp, h, nextTick, reactive, ref, vaporInteropPlugin } from "vue";
  import ChatMessage from "../web/src/ChatMessage.vue";
  import { foldDeliveryVersionMessages } from "../shared/delivery-version-history";
  import "../web/src/style.css";

  const host = document.getElementById("app");
  const result = window.parent.document.getElementById("result");
  const check = (ok, msg) => { if (!ok) throw Error(msg); };
  const errors = [];

  window.addEventListener("error", (ev) => { result.textContent = "WINERR: " + (ev.error?.stack || ev.message); });
  window.addEventListener("unhandledrejection", (ev) => { result.textContent = "REJ: " + (ev.reason?.stack || ev.reason); });

  async function settle() {
    await new Promise((r) => setTimeout(r, 0));
    await nextTick();
    check(!errors.length, errors.join("\n"));
  }

  function fitsInViewport(el) {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.left >= -1 && rect.right <= document.documentElement.clientWidth + 1 &&
      el.scrollWidth <= el.clientWidth + 1;
  }

  async function run() {
    const taskId = "t-tapd";
    const otherTaskId = "t-other";
    const opened = [];
    const scrollerRef = ref(null);
    const state = reactive({
      taskStatus: { [taskId]: "running", [otherTaskId]: "running" },
      messages: [
        // Top filler messages to make the chat container genuinely scrollable.
        ...Array.from({ length: 14 }, (_, i) => ({
          seq: i + 1,
          role: i % 2 === 0 ? "user" : "assistant",
          at: 1000 + i * 1000,
          text: "前置历史消息 #" + (i + 1) + "，用于拉高聊天流并验证切换版本时不触发自动滚到底。",
        })),
        // 5 legacy separate draft rows (exact screenshot scenario) -> must fold into 1 switchable card!
        {
          seq: 20, role: "assistant", at: 20000, topicTaskId: taskId, progress: true,
          text: "**第 1 版 · 初稿 · 待补证**\n\n已保存报告草稿，正在继续补证。可在产物里查看这一版。",
          deliveryVersion: { id: "dv-1", number: 1, status: "gaps" },
          tasks: [{ id: taskId, title: "舆情数据源页面更新（TAPD 1020427644140993325）", status: "running" }],
        },
        {
          seq: 21, role: "assistant", at: 21000, topicTaskId: taskId, progress: true,
          text: "**第 2 版 · 修订稿 · 待补证**\n\n" + Array.from({ length: 10 }, (_, k) => "- 第 2 版阶段事实条目 " + (k + 1) + "：高度显著高于其他版本以验证滚动锚点稳定性。").join("\n"),
          deliveryVersion: { id: "dv-2", number: 2, status: "gaps" },
          tasks: [{ id: taskId, title: "舆情数据源页面更新（TAPD 1020427644140993325）", status: "running" }],
        },
        {
          seq: 22, role: "assistant", at: 22000, topicTaskId: taskId, progress: true,
          text: "**第 3 版 · 修订稿 · 待补证**\n\n已保存报告草稿，正在继续补证。可在产物里查看这一版。",
          deliveryVersion: { id: "dv-3", number: 3, status: "gaps" },
          tasks: [{ id: taskId, title: "舆情数据源页面更新（TAPD 1020427644140993325）", status: "running" }],
        },
        {
          seq: 23, role: "assistant", at: 23000, topicTaskId: taskId, progress: true,
          text: "**第 4 版 · 修订稿 · 待补证**\n\n已保存报告草稿，正在继续补证。可在产物里查看这一版。",
          deliveryVersion: { id: "dv-4", number: 4, status: "gaps" },
          tasks: [{ id: taskId, title: "舆情数据源页面更新（TAPD 1020427644140993325）", status: "running" }],
        },
        {
          seq: 24, role: "assistant", at: 24000, topicTaskId: taskId, progress: true,
          text: "**第 5 版 · 修订稿 · 待补证**\n\n已保存报告草稿，正在继续补证。可在产物里查看这一版。",
          deliveryVersion: { id: "dv-5", number: 5, status: "gaps" },
          tasks: [{ id: taskId, title: "舆情数据源页面更新（TAPD 1020427644140993325）", status: "running" }],
        },
        // Separate task's draft must NOT merge with taskId!
        {
          seq: 25, role: "assistant", at: 25000, topicTaskId: otherTaskId, progress: true,
          text: "**第 1 版 · 初稿 · 待补证**\n\n另一个任务的独立草稿。",
          deliveryVersion: { id: "other-v1", number: 1, status: "gaps" },
          tasks: [{ id: otherTaskId, title: "独立任务 B", status: "running" }],
        },
        // Bottom filler messages so the history card sits mid-scroll (away from bottom).
        ...Array.from({ length: 12 }, (_, i) => ({
          seq: 30 + i,
          role: i % 2 === 0 ? "user" : "assistant",
          at: 30000 + i * 1000,
          text: "后续普通对话消息 #" + (i + 1) + "，确保历史卡片不在最底部。",
        })),
      ],
    });

    const app = createApp({
      setup() {
        return () => {
          const folded = foldDeliveryVersionMessages(state.messages, { taskStatus: state.taskStatus });
          return h("div", {
            ref: scrollerRef,
            class: "chat-scroll",
            style: "height:600px;overflow-y:auto;padding:12px;box-sizing:border-box;",
          }, folded.map((m) =>
            h(ChatMessage, {
              key: m.seq,
              message: m,
              name: "乙",
              employeeId: "emp-1",
              taskStatus: state.taskStatus,
              topicContext: m.topicTaskId ? { id: m.topicTaskId, title: m.tasks?.[0]?.title || "", status: state.taskStatus[m.topicTaskId], color: "#7c4dff" } : undefined,
              onTask: (id, target) => opened.push({ id, target }),
            }),
          ));
        };
      },
    });
    app.use(vaporInteropPlugin);
    app.config.errorHandler = (err) => errors.push(String(err));
    app.mount(host);
    await settle();

    // 1. Verify exact folding: 1 card for taskId (5 versions) + 1 card for otherTaskId (1 version).
    const cards = () => [...host.querySelectorAll(".chat-version-card")];
    check(cards().length === 2, "Expected exactly 2 version cards (taskId + otherTaskId), got " + cards().length);
    const mainCard = cards()[0];
    check(mainCard.querySelector(".chat-vh-title")?.textContent?.trim() === "第 5 版 · 修订稿", "Expected V5 selected initially");
    check(mainCard.querySelector(".chat-vh-status")?.textContent?.trim() === "待补证", "Expected 待补证 status");
    check(mainCard.querySelector(".chat-vh-count")?.textContent?.trim() === "5/5", "Expected 5/5 counter");
    check(mainCard.closest(".chat-bubble")?.querySelector(".chat-version-link")?.textContent?.trim() === "查看第 5 版", "Expected 查看第 5 版 link");
    // Other task card has only 1 version -> no switcher nav buttons.
    check(!cards()[1].querySelector(".chat-vh-nav"), "Single-version history card should not show prev/next nav");

    // 2. Mobile / narrow viewport (360px) overflow check.
    check(innerWidth === 360, "Expected 360px narrow viewport, got " + innerWidth);
    const barControls = [
      mainCard,
      mainCard.querySelector(".chat-vh-bar"),
      mainCard.querySelector(".chat-vh-meta"),
      mainCard.querySelector(".chat-vh-status"),
      mainCard.querySelector(".chat-vh-nav"),
      ...mainCard.querySelectorAll(".chat-vh-btn"),
      mainCard.closest(".chat-bubble")?.querySelector(".chat-version-link"),
    ].filter(Boolean);
    check(barControls.every(fitsInViewport), "History version controls overflowed narrow mobile viewport");

    // 3. Scroll midway so mainCard sits visibly inside viewport, NOT at bottom; verify switching keeps scroll stable!
    const scroller = scrollerRef.value;
    const mainRow = mainCard.closest(".chat-message");
    scroller.scrollTop = Math.max(0, mainRow.offsetTop - 100);
    await settle();
    const maxScrollBefore = scroller.scrollHeight - scroller.clientHeight;
    check(maxScrollBefore - scroller.scrollTop > 120, "Test setup must keep scroller away from bottom");
    const topBeforeSwitch = mainRow.getBoundingClientRect().top;

    // Click Prev 3 times: V5 -> V4 -> V3 -> V2 (tall multi-line body).
    const prevBtn = () => mainCard.querySelector('button[aria-label="上一版"]');
    const nextBtn = () => mainCard.querySelector('button[aria-label="下一版"]');
    prevBtn().click(); await settle();
    check(mainCard.querySelector(".chat-vh-title")?.textContent?.trim() === "第 4 版 · 修订稿", "Expected V4");
    prevBtn().click(); await settle();
    check(mainCard.querySelector(".chat-vh-title")?.textContent?.trim() === "第 3 版 · 修订稿", "Expected V3");
    prevBtn().click(); await settle();
    check(mainCard.querySelector(".chat-vh-title")?.textContent?.trim() === "第 2 版 · 修订稿", "Expected V2");
    check(mainCard.querySelector(".chat-vh-body")?.textContent?.includes("第 2 版阶段事实条目 10"), "Expected V2 body");
    check(mainCard.closest(".chat-bubble")?.querySelector(".chat-version-link")?.textContent?.trim() === "查看第 2 版", "Expected 查看第 2 版");
    const topAtV2 = mainRow.getBoundingClientRect().top;
    check(Math.abs(topAtV2 - topBeforeSwitch) <= 2, "Card top jumped when switching to taller V2: " + topBeforeSwitch + " -> " + topAtV2);
    check(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop > 120, "Switching versions must NOT auto-scroll chat to bottom");

    // Click 查看第 2 版 -> verifies artifact link passes versionId="dv-2".
    mainCard.closest(".chat-bubble").querySelector(".chat-version-link").click();
    await settle();
    check(opened.length === 1 && opened[0].id === taskId && opened[0].target?.versionId === "dv-2", "查看第 2 版 did not emit dv-2 target");

    // While user is pinned on V2, a new V6 draft arrives -> card updates in place (count 2/6, stays on V2, no duplicate card!).
    state.messages.push({
      seq: 26, role: "assistant", at: 26000, topicTaskId: taskId, progress: true,
      text: "**第 6 版 · 修订稿 · 待补证**\n\n第 6 版补充草稿。",
      deliveryVersion: { id: "dv-6", number: 6, status: "gaps" },
      tasks: [{ id: taskId, title: "舆情数据源页面更新（TAPD 1020427644140993325）", status: "running" }],
    });
    await settle();
    check(cards().length === 2, "Adding V6 draft must NOT create a duplicate history card");
    check(mainCard.querySelector(".chat-vh-count")?.textContent?.trim() === "2/6", "Expected counter 2/6 while pinned on V2");
    check(mainCard.querySelector(".chat-vh-title")?.textContent?.trim() === "第 2 版 · 修订稿", "Must keep user on V2 when new draft arrives");

    // Step back to V1 -> verify 初稿 label and disabled prev button.
    prevBtn().click(); await settle();
    check(mainCard.querySelector(".chat-vh-title")?.textContent?.trim() === "第 1 版 · 初稿", "Expected V1 初稿");
    check(prevBtn().disabled === true, "Prev button must be disabled on V1");

    // Step forward all the way to V6 (latest) -> next button disabled.
    for (let i = 0; i < 5; i++) { nextBtn().click(); await settle(); }
    check(mainCard.querySelector(".chat-vh-title")?.textContent?.trim() === "第 6 版 · 修订稿", "Expected V6");
    check(nextBtn().disabled === true, "Next button must be disabled on latest version");

    // Final delivery V7 arrives and task settles -> 1 history card (updated in place to 已结算) + 1 standalone final delivery card!
    state.taskStatus[taskId] = "done";
    state.messages.push({
      seq: 50, role: "assistant", at: 50000, topicTaskId: taskId, delivery: true, deliveryQuality: "full", conclusion: "success",
      text: "**第 7 版 · 最终稿**\n\n最终交付结论已核验完成。\n\n**已交付**",
      deliveryVersion: { id: "dv-7", number: 7, status: "final" },
      tasks: [{ id: taskId, title: "舆情数据源页面更新（TAPD 1020427644140993325）", status: "done" }],
    });
    await settle();
    check(cards().length === 2, "Final delivery must NOT merge into history card; still 2 history cards (taskId + otherTaskId)");
    check(mainCard.querySelector(".chat-vh-status")?.textContent?.trim() === "已结算", "History card status must update in place to 已结算");
    const allVersionLinks = [...host.querySelectorAll(".chat-version-link")].map((el) => el.textContent.trim());
    check(JSON.stringify(allVersionLinks) === JSON.stringify(["查看第 6 版", "查看第 1 版", "查看第 7 版"]), "Unexpected version links: " + JSON.stringify(allVersionLinks));

    app.unmount();
  }

  run().then(() => { result.textContent = "PASS"; }, (err) => { result.textContent = "FAIL: " + (err?.stack || err); });
`;

test("browser UI: 5-version switcher, in-place live update, scroll stability, and 360px mobile non-overflow", {
  skip: process.env.VEGA_TEST_CHROME !== "1",
  timeout: 90_000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-version-fold-ui-"));
  const entry = resolve("tests/__delivery_version_fold_fixture__.js");
  const assets = new Map<string, { body: Buffer | string; type: string }>();
  const server = createServer((req, res) => {
    const asset = assets.get(req.url || "/");
    res.writeHead(asset ? 200 : 404, { "Content-Type": asset?.type || "text/plain" });
    res.end(asset?.body);
  });
  try {
    await build({
      configFile: false,
      logLevel: "silent",
      define: { "process.env.NODE_ENV": '"production"', __VEGA_BUILD_VERSION__: '"fixture"', __VEGA_BUILD_TIME__: '"fixture"' },
      plugins: [vue(), {
        name: "delivery-version-fold-fixture",
        resolveId(id) { if (id === entry) return id; },
        load(id) { if (id === entry) return browserFixture; },
      }],
      build: {
        lib: { entry, name: "FoldFixture", formats: ["iife"], fileName: () => "fixture.js", cssFileName: "fixture" },
        rollupOptions: { output: { inlineDynamicImports: true } },
        outDir: dir,
      },
    });
    assets.set("/fixture.js", { type: "text/javascript", body: await readFile(join(dir, "fixture.js")) });
    assets.set("/fixture.css", { type: "text/css", body: await readFile(join(dir, "fixture.css")) });
    assets.set("/", {
      type: "text/html; charset=utf-8",
      body: `<!doctype html><meta charset="utf-8"><output id="result">pending</output><iframe width="360" height="780" src="/mobile"></iframe>`,
    });
    assets.set("/mobile", {
      type: "text/html; charset=utf-8",
      body: `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="fixture.css"><main id="app"></main><script src="fixture.js"></script></html>`,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert(address && typeof address !== "string");
    const chrome = process.env.VEGA_CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";
    const { stdout } = await promisify(execFile)(chrome, [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      "--window-size=1024,960",
      "--virtual-time-budget=8000",
      "--user-data-dir=" + join(dir, "profile"),
      "--dump-dom",
      `http://127.0.0.1:${address.port}/`,
    ], { maxBuffer: 4 * 1024 * 1024, timeout: 45_000, windowsHide: true });
    assert.equal(stdout.match(/<output id="result">([^<]*)<\/output>/)?.[1], "PASS");
  } finally {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("a live review is scoped to the current audience, updates in place and disappears on settlement", () => {
  const task:any = {id:"a",title:"report",status:"running",chatSource:{session:"mine"},
    deliveryVersions:[{id:"v1",number:1,status:"reviewing",at:100}]};
  const taskById=new Map([["a",task]]);
  const show = (reviewing:any, history:any[]=[]) => foldDeliveryVersionMessages(history,{taskById,reviewing});
  assert.equal(show({session:"other"}).length,0);
  assert.equal(show({session:"mine",topic:"b"}).length,0);
  const [first]=show({session:"mine"});
  assert.equal(first.deliveryVersion.status,"reviewing");
  const history=[{...first,seq:2,deliveryVersion:{...first.deliveryVersion,status:"gaps"},deliveryVersionHistory:undefined,interimVersion:"old"}];
  const updated=show({session:"mine"},history);
  assert.equal(updated.length,1);
  assert.equal(updated[0].interimVersion,undefined);
  task.creatorId="alice";
  assert.equal(show({session:"mine",userId:"bob"}).length,0);
  assert.equal(show({session:"mine",userId:"alice"}).length,1);
  task.group={groupId:"g"};
  task.employeeId="e";
  assert.equal(show({session:"mine"}).length,0);
  assert.equal(show({group:true,botId:"other"}).length,0);
  assert.equal(show({group:true,botId:"e"})[0].author.id,"e");
  task.deliveryVersions[0].status="final";
  assert.equal(show({group:true}).length,0);
});
