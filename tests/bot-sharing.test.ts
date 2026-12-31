import {taskNoticeId} from "../server/core/task-notice-id";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, toNodeListener } from "h3";
import { zipSync, strToU8 } from "fflate";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { HeadlessBrowser } from "../server/core/headless";
import { Catalog } from "../server/core/catalog";
import { initialize, createShutdownLifecycle } from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import { buildHostProofSummary } from "../server/core/host-proof";
import { saveDeliveryVersion } from "../server/core/delivery-versions";
import { partialDigest } from "../server/core/partial-delivery";
import { Redactor, sleep } from "../server/core/util";
import { HostDeliveryGate } from "../server/core/host-delivery-gate";
import { ensureBond } from "../server/core/soul";
import { BOT_ARCHIVE, migrateBotGroups, getShare, changeShare, dialogRow, sharedTask, botTagCatalog, registerBotTag, dropBotTag } from "../server/core/bot-sharing";
import { BOT_RESTORED, botMigration, rollbackBotGroups } from "../server/core/bot-group-migration";
import { eventAllowed } from "../server/core/http-auth";
import { archivePage, dialogTimeline, dialogMessage } from "../web/src/dialog-timeline.js";
import { tagGroups, sortedTaskTags } from "../web/src/task-tags.js";
import { Store } from "../server/core/store";

test("tag sections partition mixed chains and retain the original untagged layout", () => {
  const first = { id: "1", chainId: "x", tag: "十一月", tagOrder: 1, tagCreatedAt: 100 };
  const next = { id: "2", chainId: "x", tag: "十二月", tagOrder: 2, tagCreatedAt: 200 };
  const plain = { id: "3" };
  const build = (items: any[], source: any[]) => [{ items, source }];
  assert.deepEqual(tagGroups([plain], [plain], build), [{ items: [plain], source: [plain] }]);
  const groups = tagGroups([next, first, plain], [first, next, plain], build);
  assert.deepEqual(groups.map((g: any) => g.tag), ["十二月", "十一月", ""]);
  assert.deepEqual(groups[0].source, [next]);
});

test("tag sections and filter options use label creation, not open work or latest task activity", () => {
  const build = (items: any[]) => items.map((task) => ({ kind: "single", task }));
  const olderAttention = { id: "t-1225-5", tag: "情报迭代1225", tagOrder: 1, tagCreatedAt: 50, status: "waiting", createdAt: 1_000, progress: [{ at: 1_500, text: "待补充" }] };
  const olderDone = { id: "t-1225-1", tag: "情报迭代1225", tagOrder: 1, tagCreatedAt: 50, status: "done", createdAt: 500, finishedAt: 800 };
  const newerDeferred = { id: "t-2701-1", tag: "情报迭代2701018", tagOrder: 2, tagCreatedAt: 100, status: "deferred", createdAt: 1_200, progress: [{ at: 2_000, text: "等待外部结果" }] };
  const endedNewerTag = { id: "t-1220-1", tag: "情报迭代1220", tagOrder: 3, tagCreatedAt: 100, status: "done", createdAt: 2_500, finishedAt: 3_000 };
  const endedUntagged = { id: "t-plain-1", status: "done", createdAt: 3_500, finishedAt: 4_000 };
  const idleScheduleTpl = { id: "t-sched", tag: "日常巡检", tagOrder: 4, status: "deferred", createdAt: 100, schedule: { dueAt: 9_000, repeat: { kind: "daily" } } };

  // WorkPanel concatenates [...attention, ...running, ...waiting, ...history], placing olderAttention ahead of newerDeferred.
  const visible = [olderAttention, newerDeferred, idleScheduleTpl, endedUntagged, endedNewerTag, olderDone];
  const groups = tagGroups(visible, visible, build);
  const tagOrder = [...new Set(groups.map((g: any) => g.tag))];
  assert.deepEqual(tagOrder, ["情报迭代1220", "情报迭代2701018", "情报迭代1225", "日常巡检", ""]);
  assert.deepEqual(sortedTaskTags(visible), tagOrder);
  olderAttention.progress.push({at: 100_000, text: "new work"});
  assert.deepEqual(sortedTaskTags([...visible].reverse()), tagOrder);
  assert.deepEqual([...new Set(tagGroups([olderDone, endedNewerTag],visible,build).map((g:any)=>g.tag))], ["情报迭代1220", "情报迭代1225"]);
  // Within 情报迭代1225, original intra-tag order (attention first, history after) is preserved.
  const in1225 = groups.filter((g: any) => g.tag === "情报迭代1225").map((g: any) => g.task.id);
  assert.deepEqual(in1225, ["t-1225-5", "t-1225-1"]);
});

test("BOT tag catalog persists first creation and stable legacy order, including empty and reused labels", async t => {
  const dir=await mkdtemp(join(tmpdir(),"vega-tag-order-"));
  const file=join(dir,"tags.sqlite");
  let store=await Store.open(file);
  // Windows cannot remove the SQLite files until the reopened worker has closed.
  t.after(async()=>{
    try { await store.close(); }
    finally { await rm(dir,{recursive:true,force:true,maxRetries:3}); }
  });
  const bot={id:"bot",ownerId:"alice"}, sibling={id:"sibling",ownerId:"alice"};
  const put=(id:string, tag:string, at:number, owner=bot)=>store.putEmployeeTask(owner.id,id,false,at,JSON.stringify({id,tag,createdAt:at,status:"done",finishedAt:at+1}));
  await put("old-1","Legacy",10);await put("old-2","Other old",20);
  await put("recent-legacy","Legacy",100_000);
  await put("unrelated","Outside",1,sibling);
  // Clearing a pre-migration active label with no tasks must not turn
  // selecting it again into a fresh creation.
  const activeOnly={id:"active-only",ownerId:"alice"};
  await store.save("bot-active-tag",JSON.stringify([activeOnly.ownerId,activeOnly.id]),{tag:"Just active"});
  await registerBotTag(store,activeOnly,"",undefined,["Just active"]);
  await store.save("bot-active-tag",JSON.stringify([activeOnly.ownerId,activeOnly.id]),{tag:""});
  await registerBotTag(store,activeOnly,"Just active");
  assert.equal((await botTagCatalog(store,activeOnly)).get("Just active")?.createdAt,undefined);
  const legacy=await botTagCatalog(store,bot);
  assert.equal(legacy.size,2);
  assert.deepEqual([...legacy.values()].map(e=>[e.tag,e.createdAt,e.order]),[["Legacy",undefined,1],["Other old",undefined,2]]);
  await registerBotTag(store,bot,"Legacy"); // Re-selecting legacy is not its creation.
  await registerBotTag(store,bot,"Brand new");
  const original=(await botTagCatalog(store,bot)).get("Brand new")!;
  assert(Number.isFinite(original.createdAt));
  await registerBotTag(store,bot,"Second new");
  await put("new-work","Legacy",200_000);
  await registerBotTag(store,bot,"Brand new");
  assert.deepEqual((await botTagCatalog(store,bot)).get("Brand new"),original);
  assert.equal((await botTagCatalog(store,bot)).get("Legacy")?.createdAt,undefined);
  assert.equal((await botTagCatalog(store,sibling)).has("Brand new"),false);
  assert.equal((await botTagCatalog(store,bot)).has("Outside"),false);
  await store.deleteEmployeeTask("old-1");await store.deleteEmployeeTask("recent-legacy");
  await store.close();
  store=await Store.open(file);
  assert.deepEqual((await botTagCatalog(store,bot)).get("Brand new"),original);
  assert.equal((await botTagCatalog(store,bot)).get("Legacy")?.order,1);
  await dropBotTag(store,bot);
  assert.notEqual((await botTagCatalog(store,bot)).get("Brand new"),original);
  assert.equal((await botTagCatalog(store,sibling)).has("Outside"),true);
});

test("read-only dialog previews retain presentation fields without paths or action payloads", () => {
  const preview = { id: "page", title: "页面", entry: "private", url: "/preview/page/", fileCount: 1, totalBytes: 512, createdAt: 0 };
  const [card] = dialogRow({ role: "assistant", text: "已完成", delivery: true, preview,
    sticker: { role: "chef", kind: "thanks" },
    stepOutput: { step: 2, label: "核对", text: "**内容**", preview },
    quickActions: [{ command: "private", label: "执行" }] });
  assert.deepEqual(card.preview, { title: "页面", url: "/preview/page/", fileCount: 1, totalBytes: 512 });
  assert.deepEqual(card.stepPreview, card.preview);
  assert.deepEqual(dialogMessage(card).sticker, { role: "chef", kind: "thanks" });
  assert.equal(card.stepNumber, 2);
  assert.ok(!JSON.stringify(card).includes("private"));
});

test("read-only dialog retains the exact new sticker variant without unsafe metadata", () => {
  const [card] = dialogRow({role:"assistant",text:"抱抱",sticker:{role:"chef",kind:"thanks",variant:"hug",url:"https://other.invalid"} as any});
  assert.deepEqual(dialogMessage(card).sticker, {role:"chef",kind:"thanks",variant:"hug"});
  const [bad] = dialogRow({role:"assistant",text:"抱抱",sticker:{role:"chef",kind:"thanks",variant:"../outside"} as any});
  assert.deepEqual(dialogMessage(bad).sticker, {role:"chef",kind:"thanks"});
});
test("archived turns interleave by time and keep live message identities and source ties", () => {
  const live = [{ seq: 1, at: 5 }, { seq: 2, at: 15 }, { seq: 3, at: 30 }, { clientMessageId: "pending" }];
  const same = { role: "user", text: "same", seq: 1, at: 10 };
  const recent = archivePage([{ ...same, origin: "a" }, { ...same, origin: "b" }, { ...same, at: 20 }], 0);
  const earlier = archivePage([{ ...same, at: 3 }], recent.length);
  const all = dialogTimeline(live, earlier.concat(recent), 0, false);
  assert.deepEqual(all.map(m => m.at), [3, 5, 10, 10, 15, 20, 30, undefined]);
  assert.equal(all[1], live[0]);
  assert.equal(new Set(all.filter(m => m.archiveRow).map(m => m.archiveKey)).size, 4);
  assert.equal(all.filter(m => m.seq).length, 3);
  assert.deepEqual(dialogTimeline(live.slice(1), recent, 15, false).map(m => m.at), [15, 20, 30, undefined]);
  assert.equal(dialogTimeline(live, recent, 0, true, [live[0]])[0], live[0], "quote targets stay visible across page boundaries");
  assert.deepEqual(dialogTimeline(live, recent, 0, true).map(m => m.at), [10, 10, 15, 20, 30, undefined]);
});

test("manual review never exposes an expired or unmatched preview", () => {
  const task = { status: "review_paused", unverifiedDraftVersion: "current",
    partialReport: { kind: "draft", text: "模拟草稿", unverifiedVersion: "current" } };
  assert.equal(sharedTask(task, true).partialReport?.text, task.partialReport.text);
  assert.equal(sharedTask(task, false).partialReport, undefined);
  assert.equal(sharedTask({ ...task, status: "failed" }, true).partialReport, undefined);
  for (const unverifiedVersion of [undefined, "previous"]) {
    const partialReport = { ...task.partialReport, unverifiedVersion };
    assert.equal(sharedTask({ ...task, partialReport }, true).partialReport, undefined);
  }
});

test("shared BOT permissions, migration, private chat, task routing and tags over HTTP", async t => {
  const dir = await mkdtemp(join(tmpdir(), "vega-room-http-"));
  const app = createApp().use(authMiddleware).use("/api", apiHandler);
  const server = createServer(toNodeListener(app));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const setupToken = "fictional-fixture-token";
  const env = {
    DB_TYPE: "sqlite", VEGA_DB: join(dir, "test.db"), VEGA_TOKEN: setupToken, VEGA_WORKSPACE_ROOT: dir,
    VEGA_PUBLIC_URL: origin, VEGA_CLOUD_ISOLATION: "0",
  };
  const previous = new Map(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  let shutdown: (() => Promise<void>) | undefined;
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await shutdown?.();
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(dir, { recursive: true, force: true });
  });
  t.mock.method(Catalog.prototype, "modelMetadata", async () => ({ data: {}, at: Date.now() }));
  t.mock.method(ChromeBridge.prototype, "start", async () => {});
  t.mock.method(HeadlessBrowser.prototype, "start", async () => {});
  const instance = await initialize("", "");
  const { engine, store } = instance;
  engine.employee.closed = true;
  shutdown = createShutdownLifecycle(instance, { disabled: true }).closeAll;
  await store.put("config", { scenes: { lightweight: ["fixture/model"] }, provider: { fixture: {
    api: "openai-completions", baseURL: origin, models: { model: { limit: { context: 128000, output: 8192 } } },
  } } });
  let headers: Record<string, string> = { Origin: origin, "Content-Type": "application/json" };
  const post = async (path: string, body: object, expected = 200) => {
    const result = await fetch(origin + "/api" + path, { method: "POST", headers, body: JSON.stringify(body) });
    const json = await result.json() as any;
    assert.equal(result.status, expected, JSON.stringify(json));
    if (path === "/auth/setup" || path === "/auth/login") headers = { ...headers, Cookie: result.headers.get("set-cookie")!.split(";")[0], "X-CSRF-Token": json.csrfToken };
    return json;
  };
  const { user } = await post("/auth/setup", { setupToken, username: "demo", password: "fixture-password-0123" });
  const bot = await post("/employees", { name: "山茶", cwd: dir });
  const password = "fixture-password-0123";
  const [alice, bob, observer] = await Promise.all(["alice", "bob", "observer"].map(username =>
    instance.auth.add({ username, role: username === "observer" ? "viewer" : "operator", password })));
  const owner = headers;
  const login = async (username: string) => {
    headers = { Origin: origin, "Content-Type": "application/json" };
    await post("/auth/login", { username, password });
    return headers;
  };
  const get = async (path: string, expected = 200) => {
    const response = await fetch(origin + "/api" + path, { headers });
    const json = await response.json() as any;
    assert.equal(response.status, expected, path + " " + JSON.stringify(json).slice(0, 300));
    return json;
  };
  const employee = await engine.employee.for(bot.id), base = "/employees/" + bot.id;
  const myChat = (await get(base + "/chat")).session.id;
  assert.deepEqual(await get(base + "/chat?tail=1"), {session:{id:myChat},lastSeq:0,updateRev:0,running:false});
  await store.append(myChat, { role: "user", actorId: user.id, text: "原主人私聊" });
  assert.deepEqual(await get(base + "/chat?tail=1"), {session:{id:myChat},lastSeq:1,updateRev:0,running:false});
  assert.deepEqual((await get(base + "/experience?userId=" + user.id)).messages.map((m: any) => m.text), ["原主人私聊"]);
  const old = await post("/groups", { name: "旧项目", employees: [bot.id], users: [alice.id, bob.id, observer.id] });
  const other = await post("/groups", { name: "另一个群", employees: [bot.id], users: [alice.id] });
  const archive = (await engine.groups.get(old.id))!.session;
  const attachment = "/api/files/groups/" + old.id + "/attachments/abc/notes.txt";
  const picture = "/api/files/groups/" + old.id + "/attachments/abc/image.png";
  const first = await store.append(archive, { role: "user", actorId: alice.id, text: "@山茶 核对公告",
    images: [{ mime: "image/png", path: "private-path", url: picture }], files: [{ name: "notes.txt", url: attachment, size: 8, mime: "text/plain" }],
    author: { kind: "user", id: alice.id, name: "alice" } });
  await store.append(archive, { role: "user", actorId: bob.id, text: "归属不明确",
    author: { kind: "user", id: bob.id, name: "bob" } });
  await store.append(archive, { role: "assistant", text: "已核对", author: { kind: "employee", id: bot.id, name: "山茶" }, replyToSeq: first.seq });
  const oldId = (await employee.execute("", { action: "add", kind: "todo", text: "旧任务" })).value.id;
  await employee.updateTask(oldId, task => {
    delete task.creatorId;
    delete task.tag;
    task.group = { groupId: old.id, name: old.name, hop: 0, sourceSeqs: [first.seq!], byOwner: false,
      requester: { kind: "user", id: alice.id, name: "alice" } };
  });
  const before = await store.messages(archive), oldRow = await store.employeeTask(oldId);
  await migrateBotGroups(store);
  await migrateBotGroups(store);
  assert.deepEqual(await get("/groups"), []);
  await get("/groups/" + old.id, 404);
  const share = (await getShare(store, await employee.profile()))!;
  assert.deepEqual(share.sources.sort(), [old.id, other.id].sort());
  assert.equal(share.members.length, 3);
  assert.equal(share.members.find(m => m.userId === observer.id)?.access, "read");
  const grant = (userId: string, access: string, settings = false, status = 200) =>
    post(base + "/sharing", { userId, access, settings }, status);
  await grant(observer.id, "use", true, 403);
  const aliceHeaders = await login("alice");
  const mine = (await get("/employees")).find((e: any) => e.id === bot.id);
  assert.equal(mine.mine, false);
  assert.equal(mine.chatSession, "");
  const al = await get(base + "/chat");
  assert.deepEqual(al.messages, []);
  assert.notEqual(al.session.id, myChat);
  assert.deepEqual(await get(base + "/chat?tail=1&session=" + myChat), {session:{id:al.session.id},lastSeq:0,updateRev:0,running:false},
    "head probe uses the authenticated member's separate DM; never an arbitrary requested session");
  assert.equal(await eventAllowed(alice, { session: myChat }), false);
  assert.equal(await eventAllowed(user, { session: al.session.id }), false);
  assert.equal(await eventAllowed(alice, { session: al.session.id }), true);
  assert.deepEqual((await get(base + "/legacy?userId=" + bob.id)).messages.map((m: any) => m.text), ["@山茶 核对公告", "已核对"]);
  const inline = await get(base + "/legacy?timeline=1&userId=" + bob.id);
  assert.deepEqual(inline.messages, (await get(base + "/legacy")).messages);
  assert.equal(inline.hasMore, false);
  assert.deepEqual(inline.messages[0].images, [{ mime: "image/png", url: picture }]);
  assert.deepEqual(inline.messages[0].files, [{ mime: "text/plain", url: attachment, size: 8, name: "notes.txt" }]);
  for (const viewer of [user, alice, bob, observer])
    assert.equal(await instance.auth.canFile(viewer, picture.split("/").slice(3)), viewer === user || viewer === alice);
  assert.deepEqual((await get(base + "/experience?userId=" + alice.id)).messages, inline.messages);
  await get(base + "/experience?userId=" + user.id, 403);
  await get(base + "/experience?userId=" + bob.id, 403);
  assert.deepEqual((await get(base + "/chat")).messages, []);
  const fileParts = attachment.split("/").slice(3);
  assert.ok(await instance.auth.canFile(alice, fileParts));
  assert.ok(await instance.auth.canFile(user, fileParts));
  assert.ok(!await instance.auth.canFile(bob, fileParts));
  assert.ok(!await instance.auth.canFile(observer, fileParts));
  const firstView = await get(base);
  assert.equal(firstView.tasks[0].tag, "旧项目");
  assert.equal(firstView.tasks[0].creatorId, alice.id);
  assert.equal(firstView.tasks[0].group, undefined);
  assert.equal(firstView.tasks[0].owner, undefined);
  assert.equal(firstView.chatSession, al.session.id);
  await get(base + "/experience", 403);
  await get(base + "/sharing", 403);
  await get("/sessions/" + myChat, 404);
  await get("/sessions/" + al.session.id, 404);
  await post(base + "/control", { action: "settings", instruction: "禁止" }, 403);
  await post(base + "/delete", {}, 403);
  let calls = 0;
  engine.providers.chat = async () => !calls++ ? { role: "assistant", calls: [
    { id: "create", name: "employee_task_create", arguments: { instructions: "核对日历" } },
  ] } : { role: "assistant", text: "收到日历" };
  const command = { text: "/tag 12迭代", clientMessageId: "client-tag-id-123456" };
  await store.save("bot-tag", myChat, { tag: "旧主人标签" });
  await store.save("bot-tag", al.session.id, { tag: "旧成员标签" });
  assert.equal((await get(base + "/chat")).taskTag, "旧主人标签");
  assert.equal((await get(base)).taskTag, "旧主人标签");
  await post(base + "/messages", command, 403);
  await post(base + "/messages", { text: "/tag clear" }, 403);
  assert.equal((await store.messages(al.session.id)).length, 0);
  headers = owner;
  const tagChanges: any[] = [];
  const onTagChange = (event: any) => { if (event.type === "employee_changed" && event.data?.employeeId === bot.id) tagChanges.push(event); };
  engine.events.on("event", onTagChange);
  assert.equal((await post(base + "/messages", command)).tag, "12迭代");
  await post(base + "/messages", command);
  engine.events.off("event", onTagChange);
  const tagEvent = tagChanges.find(e => !e.session && Object.keys(e.data).length === 1)!;
  assert.ok(tagEvent);
  for (const viewer of [user, alice, bob, observer]) assert.equal(await eventAllowed(viewer, tagEvent), true);
  assert.equal((await store.messages(myChat)).filter(m => m.tagCommand === "12迭代").length, 1);
  await post(base + "/messages", { ...command, text: "/tag 另一迭代" }, 409);
  assert.equal((await get(base + "/tasks/" + oldId)).tag, "旧项目");
  headers = aliceHeaders;
  assert.equal((await get("/employees")).find((e: any) => e.id === bot.id).taskTag, "12迭代");
  assert.equal((await post(base + "/messages", { text: "/tag" })).tag, "12迭代");
  assert.equal((await store.messages(al.session.id)).length, 1);
  await post(base + "/messages", { text: "错误引用", quoteSeq: 1, quote: { session: myChat } }, 400);
  await post(base + "/messages", { ...command, text: "/tag 另一迭代" }, 403);
  assert.equal(calls, 0);
  await post(base + "/messages", { text: "请核对日历", actorId: user.id, taskTag: "伪造", creatorId: bob.id, clientMessageId: "client-direct-id-1234" });
  for (let i = 0; i < 300 && (calls < 2 || engine.active.size); i++) await sleep(10);
  const task = (await employee.state()).tasks.find(t => t.id !== oldId);
  assert.ok(task, JSON.stringify((await store.messages(al.session.id)).slice(-4)));
  assert.equal(task.creatorId, alice.id);
  assert.equal(task.tag, "12迭代");
  await post(base + "/messages", { text: "/tag clear" }, 403);
  headers = owner;
  assert.equal((await post(base + "/messages", { text: "/tag clear" })).tag, "");
  assert.equal((await post(base + "/messages", command)).tag, "");
  assert.equal((await employee.findTask(task.id))!.tag, "12迭代");
  headers = aliceHeaders;
  assert.equal((await get(base + "/chat")).taskTag, "");
  const personal = (await get(base + "/experience?userId=" + alice.id)).messages.map((m: any) => m.text);
  assert.ok(personal.includes("请核对日历") && personal.includes("已核对") && !personal.includes("原主人私聊"));
  const bobHeaders = await login("bob");
  const bo = await get(base + "/chat");
  assert.equal(bo.taskTag, "");
  assert.deepEqual(bo.messages, []);
  assert.deepEqual((await get(base + "/legacy")).messages, []);
  assert.equal(await eventAllowed(bob, { session: al.session.id }), false);
  await get(base + "/chat?topicTaskId=" + task.id).then(r => assert.deepEqual(r.messages, []));
  headers = owner;
  const read = await store.object("read", alice.id + "/" + al.session.id);
  const log = await get(base + "/experience?userId=" + alice.id + "&q=日历");
  assert.ok(log.messages.some((m: any) => m.text === "请核对日历"));
  assert.equal(JSON.stringify(log).includes(al.session.id), false);
  assert.deepEqual(await store.object("read", alice.id + "/" + al.session.id), read);
  await get("/debug/sessions/" + al.session.id, 404);
  const changes: any[] = [];
  const collectGrant = (event: any) => { if (event.type === "bot_share_changed") changes.push(event); };
  engine.events.on("event", collectGrant);
  await grant(bob.id, "use", true);
  engine.events.off("event", collectGrant);
  assert.deepEqual(changes.map(({ targetUser, data }) => [targetUser, data]), [
    [user.id, {
      employeeId: bot.id,
      member: {
        id: bob.id,
        username: "bob",
        role: "operator",
        disabled: false,
        access: "use",
        settings: true,
        principles: true,
        skills: false,
        mcp: false,
        browser: false,
      },
    }],
    [bob.id, { employeeId: bot.id }],
  ]);
  assert.equal(await eventAllowed(bob, changes[0]), false);
  assert.equal(await eventAllowed(user, changes[1]), false);
  headers = bobHeaders;
  await post(base + "/control", { action: "settings", instruction: "授权设置" });
  assert.equal((await employee.profile()).instruction, "授权设置");
  await post(base + "/control", { action: "settings", useNewScheduler: true }, 403);
  assert.equal((await get(base)).canEditSettings, true);
  // Neither shared settings managers nor the owner can revive retired review
  // settings. Mixed saves reject atomically while ordinary profile editing remains.
  const retiredFields = ["deliveryReviewEnabled","deliveryReviewMode","experimentalCausalChain"];
  const noRetiredSettings = async () => {const view=await get(base);assert.ok(retiredFields.every(key=>!(key in view)));};
  await noRetiredSettings();
  const beforeRetiredSave = await employee.profile();
  for (const payload of [{deliveryReviewEnabled:true},{deliveryReviewMode:"auto"},{experimentalCausalChain:true}]) {
    await post(base+"/control",{action:"settings",...payload},403);
    await post(base+"/control",{action:"settings",name:"越权修改",...payload},403);
  }
  headers=owner;
  await noRetiredSettings();
  for (const payload of [{deliveryReviewEnabled:true},{deliveryReviewMode:"strict"},{deliveryReviewMode:"off"},{experimentalCausalChain:true}]) {
    await post(base+"/control",{action:"settings",name:"禁止恢复旧设置",...payload},410);
  }
  const cleanView=await get(base);
  assert.ok(retiredFields.every(key=>!(key in cleanView)));
  assert(!Object.hasOwn(cleanView,"experimentalProgressiveQuery"));
  assert.equal((await employee.profile()).name,beforeRetiredSave.name);
  headers=bobHeaders;
  await grant(alice.id, "revoked", false, 403);
  await post(base + "/messages", { text: "/tag 越权" }, 403);
  await post(base + "/tags", { ids: [task.id], tag: "校对" }, 403);
  assert.equal((await employee.findTask(task.id))!.tag, "12迭代");
  headers = owner;
  await post(base + "/tags", { ids: [task.id], tag: "校对" });
  assert.equal((await employee.findTask(task.id))!.tag, "校对");
  await employee.toChat(myChat, oldRow!.task.group, {
    role: "assistant", delivery: true, text: "历史任务需要确认", taskNoticeId: "old-request",
    tasks: [{ id: oldId, title: "旧任务", status: "approval" }],
  }, true);
  for (const session of [al.session.id, bo.session.id, myChat]) assert.equal((await store.lastMessage(session))!.text, "历史任务需要确认");
  await grant(bob.id, "read", true);
  assert.equal(await eventAllowed(bob, { session: bo.session.id }), false);
  const replay = { type: "task_notice", targetUser: bob.id, data: { employeeId: bot.id } };
  assert.equal(await eventAllowed(bob, replay), true);
  await assert.rejects(engine.submitChat(bo.session.id, { role: "user", actorId: bob.id, text: "已失效发送" }), /共享权限/);
  const topics = [{ id: task.id, status: "running", title: task.text }];
  const emitProgress = () => employee.toChat(myChat, undefined, { role: "assistant", text: "仅创建人", progress: true, taskNoticeId: "progress", tasks: topics }, false);
  await Promise.all([emitProgress(), emitProgress()]);
  const count = async (session: string, text: string) => (await store.messages(session)).filter(m => m.text === text).length;
  assert.equal(await count(al.session.id, "仅创建人"), 1);
  assert.equal(await count(myChat, "仅创建人"), 0);
  assert.equal(await count(bo.session.id, "仅创建人"), 0);
  // Exercise a real current host waiting notice (rather than a running
  // task with a made-up question identifier) through the actual publisher.
  await employee.updateTask(task.id,t=>{t.status="waiting";t.waiting="需要协助";});
  const awaiting=(await employee.findTask(task.id))!;
  const ask = () => employee.publishCurrentAttentionNotice(myChat, undefined, { role: "assistant", text: "需要协助", delivery: true,
    taskNoticeId: taskNoticeId(employee.employeeId,awaiting,"waiting"), decisionSeq:awaiting.attentionSeq,
    tasks: [{ ...topics[0], status: "waiting" }], quote: { seq: 1, text: "私聊内容", role: "user" } }, false);
  await ask(); await ask();
  assert.equal(await count(al.session.id, "需要协助"), 1);
  assert.equal(await count(myChat, "需要协助"), 1);
  assert.equal((await store.lastMessage(myChat))?.quote, undefined);
  assert.equal(await count(bo.session.id, "需要协助"), 0);
  headers = bobHeaders;
  const ro = await get(base);
  assert.ok(ro.readOnly && !ro.canEditSettings && !ro.chatSession && !ro.memories);
  assert.equal(ro.alerts.length, 1);
  assert.equal(ro.alerts[0].text, "需要协助");
  await get(base + "/tasks/" + task.id);
  await get(base + "/chat", 403);
  await get(base + "/chat?tail=1", 403);
  await get(base + "/legacy", 403);
  await get(base + "/legacy?timeline=1", 403);
  for (const [suffix, body] of [["/messages", command], ["/chat/read", {}], ["/cancel", {}], ["/control", { action: "stop", id: task.id }],
    ["/tags", { ids: [task.id], tag: "越权" }], ["/schedules", {}], ["", { action: "add", kind: "todo", text: "越权" }]] as const)
    await post(base + suffix, body, 403);
  await post(base + "/alerts", { id: ro.alerts[0].id, at: ro.alerts[0].at });
  assert.equal((await get(base)).alerts[0].read, true);
  headers = owner;
  await grant(bob.id, "revoked");
  assert.equal(await eventAllowed(bob, replay), false);
  await migrateBotGroups(store);
  headers = bobHeaders;
  await get(base, 404);
  await get(base + "/chat?tail=1", 404);
  assert.ok(!(await get("/employees")).some((e: any) => e.id === bot.id));
  headers = aliceHeaders;
  employee.runtime.run = async sessionId => {
    headers = owner;
    await grant(alice.id, "read");
    await employee.execute(task.id, { action: "progress", text: "仅只读创建人" });
    headers = aliceHeaders;
    assert.equal((await get(base)).alerts[0].text, "仅只读创建人");
    assert.equal(await count(al.session.id, "仅只读创建人"), 0);
    assert.equal(await count(myChat, "仅只读创建人"), 0);
    headers = owner;
    await grant(alice.id, "use", true);
    headers = aliceHeaders;
    await employee.execute(task.id, { action: "progress", text: "开始处理" });
    assert.equal(await count(al.session.id, "开始处理"), 1);
    for (let i = 0; i < 2; i++) await employee.execute(task.id, { action: "progress", tellUser: true, text: "进度只给创建人" });
    await employee.execute(task.id, { action: "complete", summary: "最终答复", text: "已核对日历。" },undefined,undefined,[],undefined,{hostDeliveryGate:new HostDeliveryGate(store,await store.session(sessionId),new AbortController().signal,new Redactor())});
  };
  await employee.update(s => { employee.task(s, task.id).status = "running"; });
  employee.busy.set(task.id, { computer: false, session: "" });
  const ownerBefore = await ensureBond(store, bot.id, user.id, true);
  const aliceBefore = await ensureBond(store, bot.id, alice.id, false);
  await employee.run(employee.task(await employee.state(), task.id));
  assert.equal((await ensureBond(store, bot.id, user.id, true)).tasksDone, ownerBefore.tasksDone);
  assert.equal((await ensureBond(store, bot.id, alice.id, false)).tasksDone, aliceBefore.tasksDone + 1);
  assert.equal(await count(al.session.id, "开始处理"), 0);
  assert.equal(await count(al.session.id, "进度只给创建人"), 1);
  assert.equal(await count(myChat, "进度只给创建人"), 0);
  assert.equal(await count(bo.session.id, "进度只给创建人"), 0);
  for (const id of [myChat, al.session.id]) {
    const answer = (await store.messages(id)).filter(m => m.delivery && m.text?.includes("最终答复"));
    assert.equal(answer.length, 1, id);
  }
  await login("observer");
  await get(base + "/experience?userId=" + observer.id, 403);
  assert.equal((await get(base)).alerts.filter((a: any) => a.text.includes("最终答复")).length, 1);
  await get(base + "/chat", 403);
  assert.deepEqual(await store.messages(archive), before);
  assert.deepEqual(await store.employeeTask(oldId), oldRow);
  assert.equal(await store.clientMessage(myChat, alice.id, command.clientMessageId), undefined);

  await t.test("shared reviewers can open and accept a current host-only draft, including a scheduled run", async () => {
    await employee.updateProfile(p => { p.deliveryReviewEnabled = true; });
    const viewerHeaders = headers;
    for (const scheduled of [false, true]) {
      headers = owner;
      const template = scheduled ? await employee.createSchedule({
        title:"例行核对", text:"核对清单", repeat:{ kind:"interval", everyMinutes:60 },
      }, { name:"demo" }, Date.now()) : undefined;
      const id = (await employee.execute("", { action:"add", kind:"todo", text:"核对清单" })).value.id;
      const session = await store.newSession({ taskId:id, employeeId:bot.id, ownerId:user.id, asyncCoordinator:true });
      await employee.updateTask(id, row => {
        row.status = "running";
        row.workSession = session.id;
        if (template) { row.scheduleTemplateId = template.id; row.runSeq = 1; }
      });
      const body = "已核对第一项，第二项待确认。";
      await store.append(session.id, { role:"tool", name:"read", text:"模拟记录" });
      const ref = (await store.append(session.id, { role:"assistant", model:"fixture/model", text:body })).seq!;
      const review = new HostDeliveryGate(store, session, new AbortController().signal, new Redactor());
      await employee.updateTask(id,row=>{row.deliveryObjection={session:session.id,revision:row.revision||0,cycle:row.cycleBoundarySeq||0,missing:["第二项待确认"]};});
      employee.busy.set(id, { session:session.id, computer:false });
      try {
        const held = await employee.execute(id, { action:"complete", summary:"核对结果",
          text:"见本轮记录", deliverableRef:[ref] }, undefined, undefined,
          [{ name:"check.txt", data:Buffer.from(body) }], undefined, { hostDeliveryGate:review });
        assert.equal(held.value.status,"waiting");
        assert.equal(held.value.hostAcceptance?.semantic,"not_performed");
      } finally { employee.busy.delete(id); }

      const path = base + "/tasks/" + id + "?stepSummaries=1";
      const detail = await get(path);
      const version = detail.unverifiedDraftVersion;
      assert.ok(version && detail.partialReport?.unverifiedVersion === version);
      const action = { action:"accept_unverified_draft", id, text:version };
      headers = viewerHeaders;
      assert.equal((await get(path)).partialReport, undefined);
      await post(base + "/control", action, 403);
      headers = aliceHeaders;
      assert.equal((await get(base)).tasks.find((row:any) => row.id === id)?.partialReport, undefined);
      const shared = await get(path);
      assert.equal(shared.partialReport?.text, body);
      assert.equal(shared.partialReport.unverifiedVersion, shared.unverifiedDraftVersion);
      assert.equal(shared.partialReport.summary, "核对结果");
      assert.deepEqual(shared.partialReport.caveats, detail.partialReport.caveats);
      assert.equal(shared.partialReport.files[0].name, "check.txt");
      assert.ok(shared.partialReport.files[0].url);
      assert.equal(shared.partialReport.files[0].path, undefined);
      assert.equal(shared.workSession, undefined);
      assert.equal(shared.reviewHold, undefined);
      assert.equal((await post(base + "/control", action)).deliveryQuality, "partial");
      assert.equal((await get(path)).status, "done");
      assert.equal((await post(base + "/control", action)).duplicate, true);
      if (template) assert.equal((await employee.findTask(template.id))!.scheduleStats?.deliveredRuns, 1);
    }
    headers = viewerHeaders;
  });

  await t.test("a personal room keeps its sole BOT private, including old messages and in-flight work", async () => {
    headers = owner;
    const solo = await post("/employees", { name: "云杉", cwd: dir });
    const route = "/employees/" + solo.id;
    const worker = await engine.employee.for(solo.id);
    const room = await post("/groups", { name: "个人项目", employees: [solo.id] });
    const session = (await engine.groups.get(room.id))!.session;
    const author = { kind: "user" as const, id: user.id, name: "demo" };
    const speaker = { kind: "employee" as const, id: solo.id, name: "云杉" };
    const url = "/api/files/groups/" + room.id + "/attachments/solo/plan.txt";
    await store.append(session, { role: "user", author, actorId: user.id, text: "未点名的问题",
      files: [{ name: "plan.txt", url, size: 8, mime: "text/plain" }] });
    await store.append(session, { role: "assistant", author: speaker, text: "未引用的回复" });
    await store.append(session, { role: "user", actorId: user.id, text: "后来补充" });
    for (let i = 0; i < 65; i++) {
      await store.append(session, { role: "user", author, actorId: user.id, text: "对话 " + i });
      if (i === 42) await store.append(session, { role: "assistant", author: speaker, backgroundReceipt: true, text: "内部回执" });
    }
    const id = (await worker.execute("", { action: "add", kind: "todo", text: "个人任务" })).value.id;
    await worker.updateTask(id, task => {
      delete task.creatorId;
      task.status = "running";
      task.group = { groupId: room.id, name: room.name, hop: 0, byOwner: true, requester: author };
    });
    const original = await store.messages(session);
    const taskBefore = await store.employeeTask(id);
    assert.ok(!(await worker.profile()).chatSession);
    await migrateBotGroups(store);
    const ownerDM = (await worker.profile()).chatSession;
    assert.ok(ownerDM);
    assert.equal((await store.session(ownerDM)).botMigrationId, (await botMigration(store))!.id);
    await migrateBotGroups(store);
    assert.equal((await worker.profile()).chatSession, ownerDM);
    assert.equal((await employee.profile()).chatSession, myChat);
    assert.deepEqual(await store.employeeTask(id), taskBefore);
    assert.deepEqual((await getShare(store, await worker.profile()))?.members, []);
    assert.deepEqual((await get(route + "/experience")).users, []);
    assert.equal((await get(route + "/experience?userId=" + user.id + "&q=后来补充")).total, 1);
    assert.equal((await get("/employees")).filter((e: any) => e.id === solo.id && e.mine).length, 1);
    const originalRows = (await get(route + "/legacy")).messages;
    assert.deepEqual(originalRows.map((m: any) => m.text),
      ["未点名的问题", "未引用的回复", "后来补充", ...Array.from({length: 65}, (_, i) => "对话 " + i)]);
    const latest = await get(route + "/legacy?timeline=1");
    assert.equal(latest.messages.length, 60);
    assert.equal(latest.hasMore, true);
    const previous = await get(route + "/legacy?timeline=1&offset=60");
    assert.equal(previous.hasMore, false);
    assert.deepEqual(previous.messages.concat(latest.messages), originalRows);
    const oldTask = (await get(route)).tasks.find((t: any) => t.id === id);
    assert.equal(oldTask.tag, room.name);
    assert.equal(oldTask.creatorId, user.id);
    assert.equal(oldTask.group, undefined);
    const parts = url.split("/").slice(3);
    assert.ok(await instance.auth.canFile(user, parts));
    assert.ok(!await instance.auth.canFile(alice, parts));
    headers = aliceHeaders;
    await get(route, 404);
    assert.ok(!(await get("/employees")).some((e: any) => e.id === solo.id));
    headers = owner;
    // A chain title saves the entire profile. It must not lose the new DM pointer.
    worker.busy.set(id, { computer: false, session: "" });
    await worker.execute(id, { action: "progress", text: "个人进度", chainTitle: "个人项目" });
    worker.busy.delete(id);
    const dm = (await get(route + "/chat")).session.id;
    assert.equal(dm, ownerDM);
    assert.equal(await count(dm, "个人进度"), 1);
    const request = { role: "assistant", text: "个人协助", delivery: true, taskNoticeId: "solo-ask",
      tasks: [{ id, title: "个人任务", status: "waiting" }] };
    for (let i = 0; i < 2; i++) await worker.toChat(dm, taskBefore!.task.group, request, false);
    assert.equal(await count(dm, "个人协助"), 1);
    const done = { ...request, taskNoticeId: "solo-done", text: "个人结论", tasks: [{ id, title: "个人任务", status: "done" }] };
    for (let i = 0; i < 2; i++) await worker.toChat(dm, taskBefore!.task.group, done, false);
    assert.equal(await count(dm, "个人结论"), 1);
    assert.equal(await count(myChat, "个人协助"), 0);
    assert.equal(await count(al.session.id, "个人协助"), 0);
    assert.deepEqual(await store.messages(session), original);

    // Multiple BOTs can have the same owner. Only an identified recipient gets a human message.
    const pair = await post("/groups", { name: "个人协作", employees: [solo.id, bot.id] });
    const pairSession = (await engine.groups.get(pair.id))!.session;
    await store.append(pairSession, { role: "user", author, text: "不知道发给谁" });
    await store.append(pairSession, { role: "user", author, text: "@山茶 单独核对" });
    await store.append(pairSession, { role: "assistant", author: speaker, text: "云杉的进展" });
    await store.append(pairSession, { role: "assistant", author: { kind: "employee", id: bot.id, name: "山茶" }, text: "山茶的进展" });
    // Repair a marker from the initial migration without changing existing grants.
    await store.save(BOT_ARCHIVE, pair.id, { session: pairSession, name: pair.name, through: await store.lastSeq(pairSession) });
    const membersBefore = (await getShare(store, await employee.profile()))!.members;
    await migrateBotGroups(store);
    assert.deepEqual((await getShare(store, await employee.profile()))!.members, membersBefore);
    const history = async (path: string) => (await get(path + "/legacy")).messages
      .filter((m: any) => m.origin === pair.name).map((m: any) => m.text);
    assert.deepEqual(await history(route), ["云杉的进展"]);
    assert.deepEqual(await history(base), ["@山茶 单独核对", "山茶的进展"]);
    assert.deepEqual((await getShare(store, await worker.profile()))?.members, []);

    // A room that only became personal after someone left needs explicit attribution.
    const changed = await post("/groups", { name: "曾经多人", employees: [solo.id], users: [alice.id] });
    const priorSession = (await engine.groups.get(changed.id))!.session;
    await store.append(priorSession, { role: "user", author: { kind: "user", id: alice.id, name: "alice" }, text: "成员的请求" });
    await store.append(priorSession, { role: "assistant", author: speaker, text: "给成员的答复" });
    await store.append(priorSession, { role: "user", author, text: "@云杉 我的请求" });
    await engine.groups.removeUser(user, changed.id, alice.id);
    await migrateBotGroups(store);
    const mine = (await get(route + "/legacy")).messages.filter((m: any) => m.origin === changed.name);
    assert.deepEqual(mine.map((m: any) => m.text), ["@云杉 我的请求"]);
    assert.equal((await worker.profile()).chatSession, dm);
    headers = aliceHeaders;
    assert.deepEqual(await history(base), []);
    await get(route, 404);
  });

  await t.test("identical participants across rooms reuse one DM and keep distinct messages, tasks and permissions", async () => {
    headers = owner;
    const existing = (await getShare(store, await employee.profile()))!;
    const rooms: { id: string; session: string; seq?: number; messages: Awaited<ReturnType<typeof store.messages>> }[] = [];
    for (const name of ["迭代", "迭代", "迭代（2）"]) {
      const group = await post("/groups", { name, employees: [bot.id], users: [alice.id, bob.id, observer.id] });
      const session = (await engine.groups.get(group.id))!.session;
      const author = { kind: "user" as const, id: alice.id, name: "alice" };
      const first = await store.append(session, { role: "user", author, actorId: alice.id, text: "@山茶 同一条请求" });
      await store.append(session, { role: "assistant", author: { kind: "employee", id: bot.id, name: "山茶" },
        text: "分群回复", replyToSeq: first.seq });
      const id = (await employee.execute("", { action: "add", kind: "todo", key: group.id, text: "相同的任务" })).value.id;
      await employee.updateTask(id, task => {
        delete task.creatorId;
        // This fixture represents a pre-sharing group row without an explicit tag.
        delete task.tag;
        task.group = { groupId: group.id, name, hop: 0, byOwner: false, requester: author, sourceSeqs: [first.seq!] };
      });
      rooms.push({ id, session, seq: first.seq, messages: await store.messages(session) });
    }
    assert.equal(new Set(rooms.map(r => r.seq)).size, 1);
    await migrateBotGroups(store);
    await migrateBotGroups(store);
    const merged = (await getShare(store, await employee.profile()))!;
    const grants = (members: typeof merged.members) => members.map(({ migration, ...grant }) => grant);
    assert.deepEqual(grants(merged.members), grants(existing.members));
    const automatic = merged.members.find(m => m.userId === observer.id)!.migration!;
    assert.equal(new Set(automatic.groups).size, rooms.length + 1);
    assert.deepEqual(new Set(automatic.groups), new Set([old.id, ...merged.sources.filter(id => !existing.sources.includes(id))]));
    assert.equal(merged.members.find(m => m.userId === alice.id)?.migration, undefined);
    assert.equal(merged.members.find(m => m.userId === bob.id)?.migration, undefined);
    assert.equal(merged.sources.length, existing.sources.length + rooms.length);
    assert.equal((await get(base + "/experience")).users.filter((u: any) => u.id === alice.id).length, 1);
    const experience = await get(base + "/experience?userId=" + alice.id + "&q=同一条请求");
    assert.equal(experience.total, rooms.length);
    headers = aliceHeaders;
    assert.equal((await get("/employees")).filter((e: any) => e.id === bot.id).length, 1);
    assert.equal((await get(base + "/chat")).session.id, al.session.id);
    const history = await get(base + "/legacy?q=同一条请求");
    assert.deepEqual(history, experience);
    const inline = await get(base + "/legacy?timeline=1");
    assert.deepEqual(inline.messages.filter((m: any) => m.text.includes("同一条请求")), history.messages);
    assert.deepEqual((await get(base + "/legacy?timeline=1&offset=3")).messages, inline.messages.slice(0, -3));
    const origins = history.messages.map((m: any) => m.origin);
    assert.deepEqual(new Set(origins), new Set(["迭代", "迭代（2）", "迭代（3）"]));
    const list = (await get(base)).tasks.filter((t: any) => t.text === "相同的任务");
    assert.deepEqual(new Set(list.map((t: any) => t.id)), new Set(rooms.map(r => r.id)));
    assert.deepEqual(new Set(list.map((t: any) => t.tag)), new Set(origins));
    assert.ok(list.every((t: any) => t.creatorId === alice.id));
    await post(base + "/tags", { ids: [rooms[0].id], tag: "自行归类" }, 403);
    headers = owner;
    await post(base + "/tags", { ids: [rooms[0].id], tag: "自行归类" });
    headers = aliceHeaders;
    await migrateBotGroups(store);
    assert.equal((await get(base + "/tasks/" + rooms[0].id)).tag, "自行归类");
    assert.deepEqual(await get(base + "/legacy?q=同一条请求"), history);
    for (const { id, session, messages } of rooms) {
      const source = (await employee.findTask(id))!.group;
      for (const [status, label] of [["running", "进度"], ["waiting", "协助"], ["done", "结论"]]) {
        const text = label + id, progress = status === "running";
        const msg = { role: "assistant", text, progress, delivery: !progress, taskNoticeId: text,
          tasks: [{ id, title: "相同的任务", status }] };
        for (let attempt = 0; attempt < 2; attempt++) await employee.toChat(myChat, source, msg, false);
        assert.equal(await count(al.session.id, text), 1);
        assert.equal(await count(myChat, text), progress ? 0 : 1);
        assert.equal(await count(bo.session.id, text), 0);
      }
      assert.deepEqual(await store.messages(session), messages);
    }
    headers = bobHeaders;
    await get(base, 404);
    await login("observer");
    const alerts = (await get(base)).alerts;
    for (const { id } of rooms)
      assert.deepEqual(alerts.filter((a: any) => a.taskId === id).map((a: any) => a.text), ["结论" + id, "协助" + id]);
  });

  await t.test("preview and undo one tagged migration, keeping manual decisions and subsequent work", async () => {
    headers = owner;
    const batch = (await botMigration(store))!;
    assert.ok(batch.id && batch.startedAt);
    assert.equal((await get("/bootstrap")).legacyGroups, false);
    const marker = await store.object(BOT_ARCHIVE, old.id);
    assert.equal(marker.migration.id, batch.id);
    assert.equal(marker.through, before.at(-1)!.seq);
    assert.deepEqual(marker.migration.taskIds, [oldId]);
    assert.ok(marker.migration.bots[0].grants.some((g: any) => g.userId === bob.id && g.access === "use"));
    assert.equal((await store.object("bot-group-media", old.id)).migrationId, batch.id);
    assert.equal((await store.object("bot-dialog-source", [old.id, bot.id, alice.id].join(":"))).migrationId, batch.id);
    assert.equal((await store.session(myChat)).botMigrationId, undefined);

    const temporary = await instance.auth.add({ username: "temp", role: "operator", password });
    const rooms = [];
    for (const name of ["共享A", "共享B"]) {
      rooms.push(await post("/groups", { name, employees: [bot.id], users: [temporary.id] }));
    }
    await migrateBotGroups(store);
    const tempHeaders = await login("temp");
    const newDM = (await get(base + "/chat")).session.id;
    await post(base + "/messages", { text: "/tag 新工作" }, 403);
    headers = owner;
    await post(base + "/messages", { text: "/tag 新工作" });
    headers = tempHeaders;
    assert.equal((await post(base + "/messages", { text: "/tag" })).tag, "新工作");
    const later = await store.messages(newDM);
    assert.ok(later.length);
    headers = owner;
    const current = (await getShare(store, await employee.profile()))!;
    const auto = current.members.find(m => m.userId === temporary.id)!;
    assert.equal(auto.migration?.id, batch.id);
    assert.deepEqual(new Set(auto.migration?.groups), new Set(rooms.map(r => r.id)));
    await grant(observer.id, "read"); // Explicitly reaffirming the same level must also win.
    const after = (await getShare(store, await employee.profile()))!;
    const snapshot = await store.employeeTask(task.id);
    const preview = await rollbackBotGroups(store);
    assert.equal(preview.status, "preview");
    assert.equal(preview.batchId, batch.id);
    assert.equal(preview.automaticGrants, 1);
    assert.equal(preview.unmarkedGroups, 1);
    assert.equal(preview.conflicts, 0);
    assert.ok(preview.originalTasks >= 1 && preview.ownerDialogs >= 1 && preview.historyIndexes >= 1);
    await assert.rejects(rollbackBotGroups(store, "wrong-batch"), /exact batch/);
    assert.deepEqual(await getShare(store, await employee.profile()), after);
    assert.deepEqual(await get("/groups"), []);

    // A partial backup or changed source must not lead to a partial undo.
    await assert.rejects(store.transaction(async () => {
      await store.remove(BOT_ARCHIVE, old.id);
      assert.ok((await rollbackBotGroups(store)).conflicts > 0);
      await assert.rejects(rollbackBotGroups(store, batch.id), /No changes applied/);
      throw new Error("end conflict test");
    }), /end conflict test/);

    // Simulate a failed write after the entire operation. The outer transaction
    // must leave the boot guard, ownership and archive fully intact.
    await assert.rejects(store.transaction(async () => {
      await rollbackBotGroups(store, batch.id);
      throw new Error("rollback interrupted");
    }), /rollback interrupted/);
    assert.deepEqual(await getShare(store, await employee.profile()), after);
    assert.deepEqual(await store.object(BOT_ARCHIVE, old.id), marker);
    assert.ok(!(await botMigration(store))!.rolledBackAt);

    assert.equal((await rollbackBotGroups(store, batch.id)).status, "rolled-back");
    await migrateBotGroups(store);
    assert.equal((await rollbackBotGroups(store, batch.id)).status, "already-rolled-back");
    assert.equal((await get("/bootstrap")).legacyGroups, true);
    assert.ok((await get("/groups")).some((g: any) => g.id === old.id));
    assert.equal((await get("/groups/" + old.id)).id, old.id);
    assert.deepEqual((await store.object(BOT_RESTORED, old.id)).migration, marker.migration);
    assert.equal(await store.object(BOT_ARCHIVE, old.id), undefined);
    assert.deepEqual(await store.messages(archive), before);
    assert.deepEqual(await store.employeeTask(oldId), oldRow);
    assert.deepEqual(await store.employeeTask(task.id), snapshot);
    assert.deepEqual(await store.messages(newDM), later);
    const retained = (await getShare(store, await employee.profile()))!;
    assert.ok(!retained.sources.includes(old.id));
    assert.ok(!retained.sourceLabels?.[old.id]);
    assert.equal(retained.members.find(m => m.userId === temporary.id)?.access, "revoked");
    for (const uid of [alice.id, bob.id, observer.id])
      assert.deepEqual(retained.members.find(m => m.userId === uid), after.members.find(m => m.userId === uid));
    headers = aliceHeaders;
    assert.equal((await get(base + "/chat")).session.id, al.session.id);
    assert.equal((await get(base + "/legacy?q=核对公告")).total, 0);
    assert.deepEqual(await get(base + "/legacy?timeline=1"), { messages: [], hasMore: false });
    headers = tempHeaders;
    await get(base, 404);
    assert.equal(await eventAllowed(temporary, { session: newDM }), false);
    headers = owner;
    await grant(temporary.id, "use");
    headers = tempHeaders;
    const restored = await get(base + "/chat");
    assert.equal(restored.session.id, newDM);
    assert.equal(restored.taskTag, "新工作");
  });

  await t.test("shared BOT intent preserves visible requirement versions and current alignment state without exposing private task context", async () => {
    const { addUnderstanding } = await import("../server/core/requirement-alignment");
    headers = owner;
    const intentBot = await post("/employees", { name: "共享意图回归", cwd: dir });
    const route = "/employees/" + intentBot.id;
    const worker = await engine.employee.for(intentBot.id);
    await post(route + "/control", { action: "settings", experimentalAlignment: true });
    await post(route + "/sharing", { userId: alice.id, access: "use" });
    await post(route + "/sharing", { userId: bob.id, access: "read" });
    await post(route + "/sharing", { userId: observer.id, access: "read" });
    const observerHeaders = await login("observer");

    const id = (await worker.execute("", { action: "add", kind: "todo", text: "验证任务意图" })).value.id;
    const emptyId = (await worker.execute("", { action: "add", kind: "todo", text: "普通任务没有意图历史" })).value.id;
    await worker.updateTask(id, task => {
      task.revision = 3;
      addUnderstanding(task, {
        goal: "共享成员可读本任务意图", acceptance: "移动端可看到意图页", counterexample: "仍然找不到意图页",
        constraints: "仅查看本任务", finding: "记录来自任务的理解版本",
      });
      task.revision = 4;
      const second = addUnderstanding(task, {
        goal: "可查看修订前后意图", acceptance: "展示 V1、V2 和对比", counterexample: "只看到最新版本",
        constraints: "仅查看本任务", assumptions: "用户尚未确认", preview: "先展示最新理解", change: "补充版本对比",
      }, "是否继续调整？")!;
      // Hidden legacy metadata must not be forwarded by a broad allowlist.
      Object.assign(second, { privateSource: "fixture-raw-source", hiddenExpert: "fixture-expert-transcript" });
      task.answer = "fixture-private-answer";
      task.chatSource = { session: "fixture-private-chat", seq: 100 };
      task.workSession = "fixture-private-worker";
      task.supplementPending = true;
    });
    const stored = (await worker.findTask(id))!;
    const expected = stored.requirementHistory!.map(({ version, revision, at, goal, finding, constraints, assumptions, acceptance, counterexample, preview, change, question }) =>
      JSON.parse(JSON.stringify({ version, revision, at, goal, finding, constraints, assumptions, acceptance, counterexample, preview, change, question })));
    const compact = "?stepSummaries=1&chatSummaries=1";
    const checkProjection = (task: any, canControl: boolean, oldVersions: boolean) => {
      assert.deepEqual(task.requirementHistory, oldVersions ? expected : expected.slice(-1));
      assert.equal(task.revision, 4);
      assert.equal(task.supplementPending, true);
      assert.equal(task.canControl, canControl);
      assert.equal(task.canSubmitCredential, false);
      for (const key of ["answer", "chatSource", "workSession", "privateSource", "hiddenExpert"])
        assert.equal(task[key], undefined, key + " escaped the shared projection");
      assert.doesNotMatch(JSON.stringify(task.requirementHistory), /fixture-(?:raw-source|expert-transcript|private)/);
    };
    for (const [header, writable] of [[aliceHeaders, true], [bobHeaders, false], [observerHeaders, false]] as const) {
      headers = header;
      checkProjection(await get(route + "/tasks/" + id), writable, true);
      checkProjection((await get(route + compact)).tasks.find((t: any) => t.id === id), writable, false);
      // The full task-list page itself renders detail, so the non-compact
      // list retains the same authorized versions as the owner's task page.
      checkProjection((await get(route)).tasks.find((t: any) => t.id === id), writable, true);
      assert.equal((await get(route + "/tasks/" + emptyId)).requirementHistory, undefined);
      if (!writable) await post(route + "/control", { id, action: "resume", text: "只读成员不能纠正意图" }, 403);
    }
    headers = owner;
    const fullOwner = await get(route + "/tasks/" + id);
    assert.equal(fullOwner.requirementHistory.length, 2);
    assert.equal(fullOwner.revision, 4);
    assert.equal((await get(route + compact)).tasks.find((t: any) => t.id === id).requirementHistory.length, 1);
    const outsider = await instance.auth.add({ username: "intent-outsider", role: "operator", password });
    assert.ok(outsider.id);
    await login("intent-outsider");
    await get(route + compact, 404);
    await get(route + "/tasks/" + id, 404);

    // Read-only requests cannot alter anything, and hiding the experiment only
    // affects presentation. Previously saved versions appear again when enabled.
    const afterRead = (await worker.findTask(id))!;
    assert.equal(afterRead.answer, stored.answer);
    assert.equal(afterRead.revision, stored.revision);
    assert.deepEqual(afterRead.requirementHistory, stored.requirementHistory);
    await worker.updateTask(id, task => { task.supplementPending = false; });
    headers = aliceHeaders;
    const settled = await get(route + "/tasks/" + id);
    assert.equal(settled.supplementPending, undefined);
    assert.equal(settled.revision, settled.requirementHistory.at(-1).revision);
    headers = owner;
    await post(route + "/control", { action: "settings", experimentalAlignment: false });
    for (const header of [owner, aliceHeaders, bobHeaders, observerHeaders]) {
      headers = header;
      assert.equal((await get(route + "/tasks/" + id)).requirementHistory, undefined);
      assert.equal((await get(route + compact)).tasks.find((t: any) => t.id === id).requirementHistory, undefined);
    }
    assert.equal((await worker.findTask(id))!.requirementHistory!.length, 2);
    headers = owner;
    await post(route + "/control", { action: "settings", experimentalAlignment: true });
    // The writable member can use the existing correction path on the same
    // task. It advances the real revision, not the model's interpretation.
    await worker.updateTask(id, task => { delete task.workSession; });
    headers = aliceHeaders;
    await post(route + "/control", { id, action: "resume", text: "补充共享意图" });
    const corrected = await get(route + "/tasks/" + id);
    assert.equal(corrected.revision, 5);
    assert.equal(corrected.supplementPending, true);
    assert.deepEqual(corrected.requirementHistory, expected);
    headers = owner;
    await post(route + "/sharing", { userId: alice.id, access: "revoked" });
    headers = aliceHeaders;
    await get(route + "/tasks/" + id, 404);
    headers = bobHeaders;
    assert.deepEqual((await get(route + "/tasks/" + id)).requirementHistory, expected);
  });
  await t.test("active-only sharing roster, search-to-add, granular skill/mcp/principles/browser checkboxes, and blocked schedules/memories", async () => {
    headers = owner;
    const fresh = await post("/employees", { name: "青松", instruction: "初始原则", cwd: dir });
    const freshWorker = await engine.employee.for(fresh.id);
    await freshWorker.execute("", { action: "remember", text: "私有记忆不得暴露给共享成员" });
    const freshTask = (await freshWorker.execute("", { action: "add", kind: "todo", text: "验证任务" })).value;
    const route = "/employees/" + fresh.id;

    // 1. Initially no active shared members: GET /sharing does NOT dump all users.
    assert.deepEqual((await get(route + "/sharing")).users, []);

    // 2. Search-to-add via ?q= returns matching unshared candidates (excluding owner).
    const hitAlice = (await get(route + "/sharing?q=ali")).users;
    assert.deepEqual(hitAlice.map((u: any) => u.id), [alice.id]);
    assert.equal((await get(route + "/sharing?q=demo")).users.length, 0);

    // 3. Add alice as "use" (default checkboxes all false) and observer as "read".
    await post(route + "/sharing", { userId: alice.id, access: "use" });
    await post(route + "/sharing", { userId: observer.id, access: "read" });
    const activeRoster = (await get(route + "/sharing")).users;
    assert.deepEqual(activeRoster.map((u: any) => [u.id, u.access]), [[alice.id, "use"], [observer.id, "read"]]);
    // Already-active alice is excluded from add-search results.
    assert.deepEqual((await get(route + "/sharing?q=ali")).users, []);

    // 4. Neither "use" nor "read" exposes memories or schedules, nor ungranted capabilities/browser/settings.
    headers = aliceHeaders;
    const aliceInitial = await get(route);
    assert.equal(aliceInitial.memories, undefined);
    assert.equal(aliceInitial.instruction, undefined);
    assert.equal(aliceInitial.canEditSettings, false);
    assert.equal(aliceInitial.canEditPrinciples, false);
    assert.equal(aliceInitial.canEditSkills, false);
    assert.equal(aliceInitial.canEditMcp, false);
    assert.equal(aliceInitial.canAccessBrowser, false);
    assert.equal(aliceInitial.tasks.find((item: any) => item.id === freshTask.id)?.canViewBrowser, false);
    await get(route + "/schedules/summary?month=2026-12", 403);
    await post(route + "/schedules", { title: "禁止", text: "禁止", repeat: { kind: "interval", everyMinutes: 30 } }, 403);
    for (const action of ["memory_search", "memory_propose", "remember", "forget"]) {
      await post(route, { action, text: "越权记忆", claim: "越权记忆" }, 403);
    }
    await get(route + "/capabilities", 403);
    await get(route + "/chrome", 403);
    await post(route + "/control", { action: "settings", instruction: "未授权原则" }, 403);

    await login("observer");
    const observerInitial = await get(route);
    assert.equal(observerInitial.memories, undefined);
    await get(route + "/schedules/summary?month=2026-12", 403);
    await post(route, { action: "memory_search" }, 403);

    // 5. Grant ONLY principles + skills + browser to alice (leaving mcp=false, settings=false).
    headers = owner;
    await post(route + "/sharing", {
      userId: alice.id,
      access: "use",
      settings: false,
      principles: true,
      skills: true,
      mcp: false,
      browser: true,
    });
    const savedAlice = (await get(route + "/sharing")).users.find((u: any) => u.id === alice.id);
    assert.deepEqual(
      [savedAlice.settings, savedAlice.principles, savedAlice.skills, savedAlice.mcp, savedAlice.browser],
      [false, true, true, false, true],
    );

    headers = aliceHeaders;
    const aliceGranted = await get(route);
    assert.equal(aliceGranted.instruction, "初始原则");
    assert.equal(aliceGranted.canEditSettings, false);
    assert.equal(aliceGranted.canEditPrinciples, true);
    assert.equal(aliceGranted.canEditSkills, true);
    assert.equal(aliceGranted.canEditMcp, false);
    assert.equal(aliceGranted.canAccessBrowser, true);
    const sharedTaskView = aliceGranted.tasks.find((item: any) => item.id === freshTask.id);
    assert.equal(sharedTaskView.canViewBrowser, true);
    assert.equal(sharedTaskView.canOperateBrowser, true);

    // Principles allowed, basic settings (name/sleeping) still blocked!
    await post(route + "/control", { action: "settings", instruction: "协作更新的工作原则" });
    assert.equal((await freshWorker.profile()).instruction, "协作更新的工作原则");
    await post(route + "/control", { action: "settings", name: "越权改名" }, 403);
    await post(route + "/control", { action: "settings", sleeping: true }, 403);

    // Skills allowed, MCP still blocked!
    const zipBytes = zipSync({ "SKILL.md": strToU8("---\nname: demo-skill\ndescription: shared skill\n---\nRun demo\n") });
    await post(route + "/skills/upload", {
      filename: "demo-skill.zip",
      content: Buffer.from(zipBytes).toString("base64"),
      replace: true,
    });
    const capsSkillsOnly = await get(route + "/capabilities");
    assert.equal(capsSkillsOnly.canEditSkills, true);
    assert.equal(capsSkillsOnly.canEditMcp, false);
    assert.equal(capsSkillsOnly.skills.length, 1);
    assert.equal(capsSkillsOnly.skills[0].name, "demo-skill");
    await post(route + "/mcp", { mcp: { demo: { url: "https://example.com/mcp" } } }, 403);

    // 6. Flip to mcp=true, skills=false, settings=true, principles=false, browser=false.
    headers = owner;
    await post(route + "/sharing", {
      userId: alice.id,
      access: "use",
      settings: true,
      principles: false,
      skills: false,
      mcp: true,
      browser: false,
    });

    headers = aliceHeaders;
    await post(route + "/mcp", { mcp: { demo: { url: "https://example.com/mcp" } } });
    const capsMcpOnly = await get(route + "/capabilities");
    assert.equal(capsMcpOnly.canEditSkills, false);
    assert.equal(capsMcpOnly.canEditMcp, true);
    assert.equal(capsMcpOnly.mcp[0].name, "demo");
    assert.equal(capsMcpOnly.skills[0].description, undefined);
    await get(route + "/skills/demo-skill", 403);
    await post(route + "/skills/demo-skill/delete", {}, 403);
    await post(route + "/control", { action: "settings", name: "青松协作版" });
    assert.equal((await freshWorker.profile()).name, "青松协作版");
    await post(route + "/control", { action: "settings", instruction: "越权改原则" }, 403);
    await get(route + "/chrome", 403);

    // 7. Remove alice -> disappears from active roster and re-appears in search candidates.
    headers = owner;
    await post(route + "/sharing", { userId: alice.id, access: "revoked" });
    assert.deepEqual((await get(route + "/sharing")).users.map((u: any) => u.id), [observer.id]);
    assert.deepEqual((await get(route + "/sharing?q=ali")).users.map((u: any) => u.id), [alice.id]);

    // 8. Recipient self-return (leave share) across use, read, viewer accounts + privilege boundaries & SSE events.
    const outsider = await instance.auth.add({ username: "outsider", role: "operator", password });
    await post(route + "/sharing", {
      userId: alice.id,
      access: "use",
      settings: true,
      principles: true,
      skills: true,
      mcp: true,
      browser: true,
    });
    await post(route + "/sharing", { userId: bob.id, access: "read" });

    // Open Alice's DM session and inject an alert for Bob so we can verify cleanup & cancellation.
    headers = aliceHeaders;
    const aliceDm = (await get(route + "/chat")).session.id;
    await store.save("bot-alerts", fresh.id + ":" + bob.id, [
      { id: "a1", taskId: freshTask.id, at: Date.now(), title: "提醒", text: "测试提醒", status: "waiting" },
    ]);

    // Alice (shared member) cannot list sharing, escalate/downgrade herself, edit own flags, or revoke another member.
    await get(route + "/sharing", 403);
    await get(route + "/sharing?q=bob", 403);
    await post(route + "/sharing", { userId: alice.id, access: "use", settings: false }, 403);
    await post(route + "/sharing", { userId: alice.id, access: "read" }, 403);
    await post(route + "/sharing", { userId: bob.id, access: "revoked" }, 403);
    await post(route + "/sharing", { userId: user.id, access: "revoked" }, 403);

    // Unshared outsider cannot view or return share.
    await login("outsider");
    await post(route + "/sharing", { userId: outsider.id, access: "revoked" }, 404);
    await assert.rejects(changeShare(freshWorker, outsider, { userId: outsider.id, access: "revoked" }), /没有此共享成员/);

    // Alice actively returns her "use" share -> cancels active DM turn, revokes all permissions, emits SSE to owner & Alice.
    headers = aliceHeaders;
    const cancelledSessions: string[] = [];
    const origCancel = engine.cancel.bind(engine);
    engine.cancel = (sid: string) => { cancelledSessions.push(sid); return origCancel(sid); };
    const leaveEvents: any[] = [];
    const onLeaveEvent = (ev: any) => { if (ev.type === "bot_share_changed") leaveEvents.push(ev); };
    engine.events.on("event", onLeaveEvent);
    try {
      await post(route + "/sharing", { userId: alice.id, access: "revoked", settings: true });
    } finally {
      engine.events.off("event", onLeaveEvent);
      engine.cancel = origCancel;
    }
    assert.deepEqual(cancelledSessions, [aliceDm]);
    assert.deepEqual(leaveEvents.map(({ targetUser, data }) => [targetUser, data]), [
      [user.id, {
        employeeId: fresh.id,
        member: {
          id: alice.id,
          username: "alice",
          role: "operator",
          disabled: false,
          access: "revoked",
          settings: false,
          principles: false,
          skills: false,
          mcp: false,
          browser: false,
        },
      }],
      [alice.id, { employeeId: fresh.id }],
    ]);
    assert.equal(await eventAllowed(alice, { session: aliceDm }), false);
    await get(route, 404);
    assert.ok(!(await get("/employees")).some((e: any) => e.id === fresh.id));
    // Returning again after already revoked returns 404.
    await post(route + "/sharing", { userId: alice.id, access: "revoked" }, 404);
    await assert.rejects(changeShare(freshWorker, alice, { userId: alice.id, access: "revoked" }), /没有此共享成员/);

    // Owner's bot & remaining members (bob, observer) are untouched; owner roster no longer lists alice.
    headers = owner;
    assert.equal((await get(route)).name, "青松协作版");
    assert.deepEqual((await get(route + "/sharing")).users.map((u: any) => [u.id, u.access]), [
      [observer.id, "read"],
      [bob.id, "read"],
    ]);
    const persistedAfterAliceLeft = (await getShare(store, await freshWorker.profile()))!;
    const aliceRecord = persistedAfterAliceLeft.members.find((m) => m.userId === alice.id)!;
    assert.equal(aliceRecord.access, "revoked");
    assert.equal(aliceRecord.migration, undefined);
    assert.deepEqual(
      [aliceRecord.settings, aliceRecord.principles, aliceRecord.skills, aliceRecord.mcp, aliceRecord.browser],
      [false, false, false, false, false],
    );

    // Bob ("read" member) returns share -> clears alerts and drops access.
    headers = bobHeaders;
    assert.equal((await get(route)).alerts.length, 1);
    await post(route + "/sharing", { userId: bob.id, access: "revoked" });
    await get(route, 404);
    assert.equal(await store.object("bot-alerts", fresh.id + ":" + bob.id), undefined);

    // Observer ("viewer" role account with "read" share) can also return share despite viewer write restrictions.
    await login("observer");
    await post(route + "/sharing", { userId: observer.id, access: "use" }, 403);
    await post(route + "/sharing", { userId: observer.id, access: "revoked" });
    await get(route, 404);
    assert.ok(!(await get("/employees")).some((e: any) => e.id === fresh.id));

    // Owner sees empty active roster and can re-share to Alice normally.
    headers = owner;
    assert.deepEqual((await get(route + "/sharing")).users, []);
    await post(route + "/sharing", { userId: alice.id, access: "use", principles: true });
    headers = aliceHeaders;
    const reshared = await get(route);
    assert.equal(reshared.mine, false);
    assert.equal(reshared.canEditPrinciples, true);
    assert.equal(reshared.canEditSettings, false);
  });
  await t.test("owner tag applies to shared task creation across entry points; scope and send-time snapshot stay fenced", async () => {
    headers = owner;
    const tagged = await post("/employees", { name: "共享标签专用", cwd: dir });
    const sibling = await post("/employees", { name: "隔离标签", cwd: dir });
    const route = "/employees/" + tagged.id, siblingRoute = "/employees/" + sibling.id;
    const worker = await engine.employee.for(tagged.id), otherWorker = await engine.employee.for(sibling.id);
    const ownerSession = (await get(route + "/chat")).session.id;
    const siblingTask = (await otherWorker.execute("", { action: "add", kind: "todo", text: "另一个 Bot" })).value.id;
    const historical = (await worker.execute("", { action: "add", kind: "todo", text: "新标签之前" })).value.id;
    await post(route + "/messages", { text: "/tag 第一轮" });
    await post(siblingRoute + "/messages", { text: "/tag 独立" });
    await post(route + "/sharing", { userId: alice.id, access: "use", settings: true });
    await post(route + "/sharing", { userId: observer.id, access: "read" });
    headers = aliceHeaders;
    assert.equal((await get("/employees")).find((e: any) => e.id === tagged.id).taskTag, "第一轮");
    assert.equal((await get(route)).taskTag, "第一轮");
    assert.equal((await get(route)).chatSession || "", "", "tag does not require opening member DM");
    const memberTask = (await post(route, { action: "add", kind: "todo", text: "共享待办", tag: "伪造", taskTag: "伪造" })).id;
    assert.equal((await worker.findTask(memberTask))!.tag, "第一轮");
    assert.equal((await worker.findTask(memberTask))!.creatorId, alice.id);
    const firstTagView = await get(route + "/tasks/" + memberTask);
    assert(Number.isFinite(firstTagView.tagCreatedAt));
    assert(Number.isSafeInteger(firstTagView.tagOrder));
    await get(siblingRoute, 404);
    await post(route + "/tags", { ids: [memberTask], tag: "越权" }, 403);
    const memberSession = (await get(route + "/chat")).session.id;
    assert.notEqual(memberSession, ownerSession);
    await post(route + "/messages", { text: "/tag 越权", ownerId: user.id, actorId: user.id }, 403);
    headers = owner;
    await post(route + "/tags", { ids: [memberTask, siblingTask], tag: "不允许" }, 404);
    assert.equal((await worker.findTask(memberTask))!.tag, "第一轮");
    assert.equal((await otherWorker.findTask(siblingTask))!.tag, undefined);
    assert.equal((await worker.findTask(historical))!.tag, undefined);
    assert.equal((await get(siblingRoute)).taskTag, "独立");
    await post(route + "/messages", { text: "/tag 第二轮" });
    const scheduled = await worker.createSchedule({ text: "测试日程", dueAt: Date.now() + 3600000 }, { actorId: user.id });
    assert.equal((await worker.findTask(scheduled.id))!.tag, "第二轮");
    const secondTagView = await get(route + "/tasks/" + scheduled.id);
    assert(secondTagView.tagCreatedAt >= firstTagView.tagCreatedAt);
    assert(secondTagView.tagOrder > firstTagView.tagOrder);
    await post(route + "/messages", { text: "/tag 第一轮" });
    await post(route + "/messages", { text: "/tag 第二轮" });
    assert.equal((await get(route + "/tasks/" + memberTask)).tagCreatedAt, firstTagView.tagCreatedAt);
    assert.equal((await get(route + "/tasks/" + scheduled.id)).tagOrder, secondTagView.tagOrder);
    const intake = await worker.intake({ id: "fixture-nova", item: { kind: "assignment", id: "fixture-nova" },
      at: Date.now(), kind: "assignment", text: "外部派单", userInitiated: true });
    assert.equal((await worker.findTask(intake.taskId!))!.tag, "第二轮");
    // Device credentials are synthetic; exercise the actual client-chat HTTP handler.
    const authorize = instance.clientSockets.authorize;
    let deviceActor = alice.id;
    instance.clientSockets.authorize = async () => ({ userId: deviceActor, clientId: "fixture-local-agent" } as any);
    try {
      const device = (op: string, data: object, expected = 200) => post("/local-agent/chat/" + op, { thread: "employee:" + tagged.id, ...data }, expected);
      headers = aliceHeaders;
      assert.equal((await device("messages", {})).taskTag, "第二轮");
      await device("send", { text: "/tag 设备伪造", actorId: user.id }, 403);
      assert.equal((await device("send", { text: "/tag" })).tag, "第二轮");
      deviceActor = user.id;
      headers = owner;
      assert.equal((await device("send", { text: "/tag 第三轮" })).tag, "第三轮");
      assert.equal((await device("threads", {})).employees.find((e: any) => e.id === tagged.id).taskTag, "第三轮");
    } finally { instance.clientSockets.authorize = authorize; }
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const prevProvider = engine.providers.chat;
    let dmCalls = 0, deadline: ReturnType<typeof setTimeout> | undefined;
    engine.providers.chat = async () => {
      if (++dmCalls === 1) {
        entered(); await gate;
        return { role: "assistant", calls: [{ id: "shared-tag-create", name: "employee_task_create", arguments: { instructions: "异步共享任务" } }] };
      }
      return { role: "assistant", text: "已派单" };
    };
    try {
      headers = aliceHeaders;
      await post(route + "/messages", { text: "异步创建调查任务", taskTag: "用户伪造", clientMessageId: "tag-snapshot-msg-001" });
      await Promise.race([started, new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(Error("DM did not start")), 5000);
      })]);
      headers = owner;
      await post(route + "/messages", { text: "/tag 第四轮" });
      release();
      for (let i = 0; i < 400 && (dmCalls < 2 || engine.active.has(memberSession)); i++) await sleep(10);
      const created = (await worker.state()).tasks.find(t => t.text === "异步共享任务");
      assert.equal(created?.creatorId, alice.id);
      assert.equal(created?.tag, "第三轮");
      assert.equal((await get(route)).taskTag, "第四轮");
      assert.equal((await worker.findTask(memberTask))!.tag, "第一轮");
      await post(route + "/tags", { ids: [memberTask], tag: "主人整理历史" });
      headers = aliceHeaders;
      assert.equal((await get(route + "/tasks/" + memberTask)).tag, "主人整理历史");
      const retagged = await get(route + "/tasks/" + memberTask);
      assert(retagged.tagOrder > secondTagView.tagOrder);
      assert(retagged.tagCreatedAt >= secondTagView.tagCreatedAt);
      const lists = await get(route);
      assert.equal(lists.tasks.find((t:any)=>t.id===memberTask).tagOrder,retagged.tagOrder);
    } finally { if (deadline) clearTimeout(deadline); release(); engine.providers.chat = prevProvider; }
    await login("observer");
    assert.equal((await get(route)).taskTag, "第四轮");
    assert.equal((await get("/employees")).find((e: any) => e.id === tagged.id).taskTag, "第四轮");
    headers = owner;
    await post(route + "/sharing", { userId: alice.id, access: "revoked" });
    headers = aliceHeaders;
    await get(route, 404);
    assert.ok(!(await get("/employees")).some((e: any) => e.id === tagged.id));
    assert.equal(await eventAllowed(alice, { type: "employee_changed", data: { employeeId: tagged.id } }), false);
  });

  await t.test("inline structured questions are fenced across private and shared HTTP controls", async () => {
    const { taskNoticeId } = await import("../server/core/employee");
    const { assistChoicePayload, assistPromptKey } = await import("../shared/task-assist");
    headers = owner;
    const askBot = await post("/employees", { name: "问答回归", cwd: dir });
    const url = "/employees/" + askBot.id;
    const worker = await engine.employee.for(askBot.id);
    const ownerChat = (await get(url + "/chat")).session.id;
    await post(url + "/sharing", { userId: alice.id, access: "use" });
    await post(url + "/sharing", { userId: bob.id, access: "read" });
    const id = (await worker.execute("", { action: "add", kind: "todo", text: "问答回归" })).value.id;
    const wait = async (stamp: number, fields = false) => {
      await worker.updateTask(id, t => {
        t.status = "waiting";
        t.waiting = "请选择前端构建口径";
        t.waitingAssist = fields ? { kind: "form", capturedAt: stamp, fields: [{ key: "branch", label: "分支", required: true, type: "select", options: ["master", "release"] }] }
          : { kind: "choice", capturedAt: stamp, options: [
            { label: "只看 develop", value: "develop" }, { label: "消费别的分支", value: "other", needsDetail: true },
          ] };
      });
      return (await worker.findTask(id))!;
    };
    const task = await wait(200);
    const notice = taskNoticeId(worker.employeeId, task, "waiting");
    // Simulate the old computer/non-choice notice without decisionSeq. API
    // uses current task identity rather than rewriting historical messages.
    await worker.toChat(ownerChat, undefined, { role: "assistant", text: task.waiting, delivery: true,
      taskNoticeId: notice, tasks: [{ id, title: task.text, status: "waiting" }] }, true);
    const ownerView = (await get(url + "?chatSummaries=1&stepSummaries=1")).tasks.find((t: any) => t.id === id);
    assert.equal(ownerView.waitingNoticeId, notice);
    assert.equal(ownerView.waitingAssist.options[1].needsDetail, true);
    headers = aliceHeaders;
    const sharedView = (await get(url + "?chatSummaries=1&stepSummaries=1")).tasks.find((t: any) => t.id === id);
    assert.equal(sharedView.waitingNoticeId, notice);
    assert.equal(sharedView.canApprove, true);
    assert.equal(sharedView.canSubmitCredential, false);
    assert.equal((await get(url + "/tasks/" + id)).waitingNoticeId, notice);
    const control = { id, action: "answer", text: "伪造", expectedPrompt: assistPromptKey(task),
      assistChoice: assistChoicePayload(task, { selectedOptions: [1], customText: "release" }) };
    headers = bobHeaders;
    assert.equal((await get(url)).tasks.find((t: any) => t.id === id).canApprove, false);
    await post(url + "/control", control, 403);
    const send = (header: Record<string, string>, payload: object) => fetch(origin + "/api" + url + "/control",
      { method: "POST", headers: header, body: JSON.stringify(payload) });
    const replies = await Promise.all([send(owner, control), send(aliceHeaders, control)]);
    assert.equal(replies.filter(r => r.status === 200).length, 1);
    const resumed = (await worker.findTask(id))!;
    assert.equal(resumed.lastAssistChoice!.options[0].label, "消费别的分支");
    assert.match(resumed.answer!, /补充说明：release/);
    const newer = await wait(201, true);
    headers = owner;
    const newerView = (await get(url)).tasks.find((t: any) => t.id === id);
    assert.notEqual(newerView.waitingNoticeId, notice);
    const stale = await send(owner, { id, action: "answer", text: "分支：stale", expectedPrompt: assistPromptKey(task) });
    assert.notEqual(stale.status, 200);
    assert.equal((await worker.findTask(id))!.status, "waiting");
    const form = { id, action: "answer", text: "伪造", expectedPrompt: assistPromptKey(newer),
      assistChoice: assistChoicePayload(newer, { fieldValues: { branch: "new 自定义" } }, true) };
    const invalidForm = await send(owner, { ...form, assistChoice: { ...form.assistChoice, fieldValues: { branch: "" } } });
    assert.notEqual(invalidForm.status, 200);
    assert.equal((await worker.findTask(id))!.status, "waiting");
    await worker.updateTask(id, t => { t.waiting = "分支及构建口径已变化"; });
    const replaced = (await worker.findTask(id))!;
    assert.notEqual(taskNoticeId(worker.employeeId, replaced, "waiting"), newerView.waitingNoticeId);
    assert.notEqual((await send(owner, form)).status, 200);
    await post(url + "/control", { ...form, expectedPrompt: assistPromptKey(replaced),
      assistChoice: assistChoicePayload(replaced, { fieldValues: { branch: "new 自定义" } }, true) });
    assert.match((await worker.findTask(id))!.answer!, /分支：new 自定义/);
    assert.doesNotMatch((await worker.findTask(id))!.answer!, /伪造/);
  });

  await t.test("published original evidence API is exact-version and current-creator scoped; retired settings cannot revive",async()=>{
    headers=owner;
    const config=(await get("/bootstrap")).config;
    const saved=await post("/config",{...config,scenes:{...config.scenes,audit:["retired/missing"],audit_backup:["retired/old"]}});
    assert.ok(!("audit" in (saved.scenes||{})) && !("audit_backup" in (await get("/bootstrap")).config.scenes));
    const created=await post("/employees",{name:"宿主证据权限合成测试",cwd:dir,deliveryReviewMode:"strict",deliveryReviewEnabled:true,experimentalCausalChain:true});
    const url="/employees/"+created.id;
    assert.ok(!("deliveryReviewMode" in await get(url)));
    await post(url+"/sharing",{userId:alice.id,access:"use",settings:false});
    await post(url+"/sharing",{userId:bob.id,access:"use",settings:true});
    await post(url+"/sharing",{userId:observer.id,access:"read",settings:false});
    const worker=await engine.employee.for(created.id);
    const id=(await worker.execute("",{action:"add",kind:"todo",text:"合成原始回执权限"})).value.id;
    const rootSession=await store.newSession({employeeId:created.id,taskId:id,ownerId:user.id,botUserId:alice.id,cwd:dir,asyncCoordinator:true,scene:"lightweight"});
    await worker.updateTask(id,task=>{task.creatorId=alice.id;task.workSession=rootSession.id;task.status="running";});
    const body="Synthetic report.\nNo semantic review."
    async function publishObservation(callId:string,raw:string) {
      await store.append(rootSession.id,{role:"assistant",calls:[{id:callId,name:"read",arguments:{path:"/fixture/synthetic.txt"}}]});
      const row=await store.append(rootSession.id,{role:"tool",callId,name:"read",text:raw});
      const task=(await worker.findTask(id))!;
      const {emptyHostRequirementCounts}=await import("../shared/host-delivery-proof");
      const counts=emptyHostRequirementCounts();counts.observed=1;counts.unknown=1;
      const refKey="main#"+row.seq;
      const proof=await buildHostProofSummary(store,rootSession,task,{disposition:"host_checked",bodyDigest:partialDigest(body),
        requirements:{scope:"registered",requiredCount:2,counts,revision:task.revision||0,digest:partialDigest([callId,"registered fixture"]),
          facts:[{id:"registered-item",label:"Synthetic registered requirement",state:"observed",requirementId:"registered-item",requirementSource:"model_registered",evidenceState:"linked",investigated:true},
            {id:"unknown-item",label:"Synthetic missing result",state:"unknown",requirementId:"unknown-item",requirementSource:"model_registered",evidenceState:"unconfirmed",investigated:true}],
          coverage:{version:1,denominator:2,evidenceCount:0,programVerifiedCount:0,sourceAssociationCount:1,toolOutputAssociationCount:0,investigatedCount:2,notDisclosedCount:0}},
        reportEvidence:{"registered-item":[refKey]},reportEvidenceKinds:{"registered-item":{[refKey]:"native_observation"}},
        ...(callId==="proof-second"?{reportAssertions:["Synthetic report.","No semantic review."].map(claim=>({id:"registered-item",claim,kind:"native_observation" as const,pointer:{ref:refKey,format:"read" as const,start:0,chars:raw.length,digest:partialDigest(raw)}}))}:
          {reportClaims:{"registered-item":"Synthetic report.","unknown-item":"No semantic review."},reportClaimRefs:{"registered-item":[refKey]}}),reportBody:body,reportExcerpts:{"registered-item":[{ref:refKey,format:"read",start:0,chars:raw.length,digest:partialDigest(raw)}]},sources:[{session:rootSession,rows:await store.messages(rootSession.id),after:0}],proofs:[{ref:refKey,tool:"read",ok:true,result:raw}]},new Redactor(),new AbortController().signal);
      assert.ok(proof);
      const result=await saveDeliveryVersion(store,created.id,task,body,"host_checked",undefined,body,undefined,false,undefined,undefined,undefined,proof);
      assert.ok(result);
      await worker.updateTask(id,t=>{t.deliveryVersions=task.deliveryVersions;t.hostAcceptance=proof.acceptance;});
      const ref=proof.acceptance.facts[0]!.proofRef; assert.ok(ref);
      return {id:result.version.id, ref};
    }
    const first=await publishObservation("proof-first","ORIGINAL_FIXTURE_ONE");
    const second=await publishObservation("proof-second","ORIGINAL_FIXTURE_TWO");
    assert.notEqual(first.id,second.id);
    const versionPath=(v:string)=>url+"/tasks/"+id+"/delivery-versions/"+v;
    const page=(v:string,ref:string,offset=0)=>versionPath(v)+"/proof?ref="+encodeURIComponent(ref)+"&offset="+offset;
    headers=aliceHeaders;
    const old=await get(page(first.id,first.ref));
    assert.equal(old.result,"ORIGINAL_FIXTURE_ONE");
    assert.equal(old.requirementExcerpts?.[0]?.text,"ORIGINAL_FIXTURE_ONE");
    assert.equal((await get(page(second.id,second.ref))).result,"ORIGINAL_FIXTURE_TWO");
    await get(page(second.id,first.ref),404);
    await get(page(first.id,"pr-"+"0".repeat(64)),404);
    await get(page(first.id,"../outside"),400);
    await get(page(first.id,first.ref,-1),400);
    const response=await fetch(origin+"/api"+page(first.id,first.ref),{headers});
    assert.equal(response.headers.get("cache-control"),"no-store");
    headers=bobHeaders;await get(page(first.id,first.ref),404);
    headers=owner;
    // Owner of a shared Bot is still not the creator of this private task source.
    await get(page(first.id,first.ref),404);
    const publicDetail=await get(versionPath(first.id));
    assert.ok(publicDetail.hostAcceptance);
    assert.equal(publicDetail.hostAcceptance.coverage.evidenceCount,0);assert.equal(publicDetail.hostAcceptance.coverage.programVerifiedCount,0);
    assert.equal(publicDetail.hostAcceptance.coverage.sourceAssociationCount,1);
    assert.deepEqual(publicDetail.hostRequirementClaims?.map((c:any)=>[c.text,c.citationState]),[["Synthetic report.","native_observation"],["No semantic review.","unlinked"]]);
    assert.ok(!JSON.stringify(publicDetail.hostRequirementClaims).includes("ORIGINAL_FIXTURE_ONE"));
    assert.equal(publicDetail.hostAcceptance.facts[0].requirementSource,"model_registered");
    assert.ok(!JSON.stringify(publicDetail.hostAcceptance).includes("ORIGINAL_FIXTURE_ONE"));
    assert.equal(publicDetail.hostRequirementSources?.[0]?.hasExcerpt,true);
    assert.equal(publicDetail.hostRequirementSources?.[0]?.citationState,"native_observation");
    assert.equal(publicDetail.hostRequirementSources?.[0]?.evidenceText,undefined);
    assert.ok(!JSON.stringify(publicDetail.hostRequirementSources).includes("ORIGINAL_FIXTURE_ONE"));
    const issues=publicDetail.hostCoverageIssues;
    assert.equal(issues.total,1);assert.equal(issues.items[0].reason,"ambiguous_result");
    assert.equal(publicDetail.hostCausalIndex,undefined);
    assert.ok(!JSON.stringify(publicDetail.hostAcceptance).includes(rootSession.id));
    const newer=await get(versionPath(second.id));
    assert.notEqual(newer.hostAcceptance.digest,publicDetail.hostAcceptance.digest);
    assert.deepEqual(newer.hostRequirementAssertions?.items.map((x:any)=>[x.text,x.proofRef]),[["Synthetic report.",second.ref],["No semantic review.",second.ref]]);
    assert(!JSON.stringify(newer.hostRequirementAssertions).includes("ORIGINAL_FIXTURE_TWO"));assert.equal(publicDetail.hostRequirementAssertions,undefined);
    assert.deepEqual((await get(versionPath(first.id))).hostAcceptance,publicDetail.hostAcceptance);
    headers=aliceHeaders;assert.deepEqual((await get(versionPath(first.id))).hostAcceptance,publicDetail.hostAcceptance);
    headers=bobHeaders;assert.deepEqual((await get(versionPath(first.id))).hostAcceptance,publicDetail.hostAcceptance);
    await get(page(first.id,first.ref),404);
    headers=await login("observer");const readOnlyDetail=await get(versionPath(first.id));assert.deepEqual(readOnlyDetail.hostAcceptance,publicDetail.hostAcceptance);assert.deepEqual(readOnlyDetail.hostCoverageIssues,issues);assert.deepEqual(readOnlyDetail.hostRequirementSources,publicDetail.hostRequirementSources);assert.deepEqual(readOnlyDetail.hostRequirementClaims,publicDetail.hostRequirementClaims);
    assert.deepEqual((await get(versionPath(second.id))).hostRequirementAssertions,newer.hostRequirementAssertions);
    await get(page(second.id,second.ref),404);
    await get(page(first.id,first.ref),404);
    headers=owner;await post(url+"/sharing",{userId:alice.id,access:"revoked"});
    headers=aliceHeaders;await get(page(first.id,first.ref),404);
    const revoked=await fetch(origin+"/api"+versionPath(first.id),{headers});assert.notEqual(revoked.status,200);
    headers=owner;
  });

  await t.test("shared communication debug shows visible errors only to the bot admin-owner or admin-speaker", async () => {
    const previous = headers;
    try {
      headers = owner;
      const example = await post("/employees", {name:"Debug example",cwd:dir});
      const url = "/employees/" + example.id;
      const shareWith = (userId:string,access="use") => post(url+"/sharing",{userId,access});
      const auditor = await instance.auth.add({username:"debugguest",role:"admin",password});
      const ownerChat = (await get(url+"/chat")).session.id;
      await shareWith(alice.id);
      await shareWith(auditor.id);
      headers = aliceHeaders;
      const source = (await get(url+"/chat")).session.id;
      const adminSpeaker = await login(auditor.username);
      const peer = (await get(url+"/chat")).session.id;
      await store.append(ownerChat,{role:"user",text:"OWNER-ONLY"});
      await store.append(peer,{role:"user",text:"PEER-ONLY"});
      await store.append(source,{role:"user",text:"Visible question"});
      await store.append(source,{role:"assistant",thinking:"HIDDEN-THOUGHT",calls:[{id:"test",name:"read",arguments:{path:"HIDDEN-PATH"}}]});
      await store.append(source,{role:"tool",name:"read",callId:"test",text:"HIDDEN-RESULT"});
      await store.append(source,{role:"assistant",text:"长段机械重复",error:true,thinking:"HIDDEN-THOUGHT"});
      const receiptKey = alice.id+"/"+source;
      const readBefore = await store.object("read",receiptKey);
      headers = owner;
      const list = await get("/debug/sessions");
      const cards = list.filter((s:any)=>s.employeeId===example.id && s.sharedDialog);
      assert.equal(cards.length,2);
      assert(list.some((s:any)=>s.id===ownerChat && s.kind==="chat"));
      const row = cards.find((s:any)=>s.speakerName===alice.username);
      assert(row && row.id.startsWith("shared-") && row.kind==="chat" && row.ownerName===user.username);
      assert(!JSON.stringify(cards).includes(source));
      const route = "/debug/sessions/"+row.id;
      const page = await get(route+"?limit=1");
      assert(page.hasMore && !page.canWrite && page.session.sharedDialog);
      assert(page.messages[0].error);
      assert.equal(page.messages[0].text,"长段机械重复");
      const before = await get(route+"?limit=1&before="+page.messages[0].seq);
      assert.deepEqual(before.messages.map((m:any)=>m.text),["Visible question"]);
      assert.equal(before.hasMore,false);
      const after = await get(route+"?after=1");
      assert.equal(after.messages.length,1);
      for(const secret of [source,peer,"HIDDEN-THOUGHT","HIDDEN-PATH","HIDDEN-RESULT","OWNER-ONLY","PEER-ONLY","frozenSystem","botUserId","cwd"])
        assert(!JSON.stringify({page,before,after}).includes(secret),secret);
      assert.deepEqual(await store.object("read",receiptKey),readBefore);
      await get("/debug/sessions/"+source,404);
      await get("/debug/sessions/"+source+"/export?check=1",404);
      for(const suffix of ["/export?check=1","/export?diagnostics=include","?flowCall=x","?auditInput=manifest"])
        await get(route+suffix,404);
      headers=aliceHeaders; await get(route,403);
      headers=adminSpeaker; await get(route,404);
      const own = (await get("/debug/sessions")).filter((s:any)=>s.employeeId===example.id);
      assert.equal(own.length,1);
      assert.equal(own[0].speakerName,auditor.username);
      assert.equal((await get("/debug/sessions/"+own[0].id)).messages[0].text,"PEER-ONLY");
      headers=owner; await shareWith(alice.id,"revoked");
      await get(route+"?after=1",404);
      const seen = new Set<string>();
      for (let offset=0;offset<100;) {
        const p = await get("/debug/sessions?limit=1&offset="+offset);
        for(const card of p.sessions) { assert(!seen.has(card.id)); seen.add(card.id); }
        if(!p.hasMore)break;
        assert(p.nextOffset>offset); offset=p.nextOffset;
      }
      assert(!seen.has(row.id) && seen.has(ownerChat) && seen.has(own[0].id));
      await shareWith(alice.id);
      await get(route,404);
      assert((await get("/debug/sessions")).some((s:any)=>s.employeeId===example.id && s.speakerName===alice.username && s.id!==row.id));
    } finally {
      headers = previous;
    }
  });

});
