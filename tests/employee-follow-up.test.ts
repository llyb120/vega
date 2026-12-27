import { withReviewer } from "./worker-fixture";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { canChainFrom, type Task } from "../server/core/employee";
import { annotationDocument } from "../shared/artifact-annotations";
import { setWorkPrinciples } from "../server/core/work-principles";
import { chromeCall, employeeCall } from "./public-call";

async function fixture() {
  const store = await Store.open(":memory:");
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "operator", 0, Date.now(), 0);
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.put("config", { model: "p/code", scenes: { lightweight: ["p/light"], coding: ["p/code"], computer: ["p/vision"] }, provider: { p: { api: "openai-completions", baseURL: "https://unused.test", models: Object.fromEntries(["light", "code", "vision"].map(id => [id, { modalities: { input: id === "vision" ? ["text", "image"] : ["text"] }, limit: { context: 128000, output: 8192 } }])) } } });
  const employee = await engine.employee.for((await engine.employee.create({ name: "Follow-up employee" }, "owner")).id);
  const chat = await employee.chat("owner");
  const add = async (text: string, extra: Record<string, unknown> = {}) => {
    const created = await employee.execute("", { action: "add", kind: "todo", text, ...extra });
    return employee.task(await employee.state(), created.value.id);
  };
  const segment = async (job: Task) => {
    await employee.update(state => { employee.task(state, job.id).status = "running"; });
    const current = employee.task(await employee.state(), job.id);
    employee.busy.set(job.id, { computer: false, session: "" });
    const chat = engine.providers.chat;
    engine.providers.chat = withReviewer(chat);
    try { await employee.run(current); } finally { engine.providers.chat = chat; }
    return employee.task(await employee.state(), job.id);
  };
  const deliveries = async () => (await store.messages(chat.id)).filter(m => m.delivery);
  return { store, engine, employee, chat, add, segment, deliveries };
}
const legacy = (name: string, args: any) => name === "employee" ? employeeCall(args) : name === "chrome" ? chromeCall(args) : { name, arguments: args };
const call = (id: string, name: string, args: any) => ({ role: "assistant", calls: [{ id, ...legacy(name, args) }] });
const progress = (id: string, plan: { content: string; status: string }[]) => call(id, "employee", { action: "progress", text: "进度", plan });
const complete = (id: string, summary: string, extra: Record<string, unknown> = {}) => call(id, "employee", { action: "complete", deliverableRef: [], text: summary + "（证据）", summary, ...extra });
const SEARCH = { content: "在百度搜索「你好」并核实结果页", status: "completed" };

/** Keep the first delivery independent of browser timing and tool selection. */
async function delivered(f: Awaited<ReturnType<typeof fixture>>) {
  let phase = 0;
  f.engine.providers.chat = async () => phase++ === 0
    ? progress("p1", [SEARCH])
    : complete("c1", "已搜索你好，结果页首条为百度百科");
  const job = await f.segment(await f.add("在服务端浏览器百度搜索「你好」"));
  assert.equal(job.status, "done");
  return job;
}

test("delivered tasks are frozen and cannot be resumed; follow-up creates a linked child task with inherited context", async () => {
  const f = await fixture();
  try {
    const first = await delivered(f);
    const work = first.workSession;
    const blobId = await f.store.blob("text/plain", Buffer.from("deliverable file"));
    await f.employee.update(state => {
      const task = f.employee.task(state, first.id);
      task.finishedAt = Date.now() - 90 * 24 * 60 * 60_000;
      task.deliverableFiles = [{ name: "report.txt", mime: "text/plain", size: 16, blobId }];
    });
    assert.equal((await f.deliveries()).length, 1);

    await assert.rejects(
      f.employee.control({ action: "resume", id: first.id, text: "在同一结果页点击第一条自然结果" }),
      /已完成并交付的任务不可重新启动/,
    );
    await assert.rejects(
      f.employee.control({ action: "resume", id: first.id }),
      /Only stopped\/failed tasks may continue/,
    );
    assert.equal(f.employee.task(await f.employee.state(), first.id).status, "done", "done task stays frozen");

    const created = await f.employee.execute("", {
      action: "add",
      kind: "todo",
      text: "在同一结果页点击第一条自然结果",
      parentTaskId: first.id,
      relation: "follow_up",
    });
    assert.ok(created.value.id && created.value.id !== first.id);
    assert.equal(created.value.parentId, first.id);
    assert.equal(created.value.edgeKind, "follow_up");
    assert.equal(created.value.chainSeq, 2);

    const stateAfterCreate = await f.employee.state();
    const frozenParent = f.employee.task(stateAfterCreate, first.id);
    assert.equal(frozenParent.status, "done");
    assert.equal(frozenParent.chainId, created.value.chainId);
    assert.equal(frozenParent.chainSeq, 1);

    let child = f.employee.task(stateAfterCreate, created.value.id);
    let phase = 0;
    f.engine.providers.chat = async (model, _system, messages) => {
      if (phase++ === 0) {
        assert.equal(model.selection, "p/light");
        const latest = messages.filter(m => m.role === "user" && m.runtime !== "dynamic").at(-1)!.text!;
        assert.match(latest, /\[上次交付\]/);
        assert.match(latest, /不得改动其历史交付物/);
        assert.match(JSON.stringify(messages), /已搜索你好，结果页首条为百度百科/);
        assert.match(JSON.stringify(messages), /report\.txt/);
        return progress("p2", [{ content: "点击第一条自然结果并核实", status: "completed" }]);
      }
      return complete("c2", "已点击首条结果，打开百度百科词条页");
    };
    child = await f.segment(child);
    assert.equal(child.status, "done", child.result);
    assert.notEqual(child.workSession, work, "follow-up gets its own clean work session");
    assert.ok(await f.store.one("SELECT 1 FROM blob_access WHERE blob_id=? AND session=?", blobId, child.workSession), "parent deliverable blobs are granted to child session");
    assert.equal(f.employee.task(await f.employee.state(), first.id).summary, "已搜索你好，结果页首条为百度百科", "parent summary untouched");
    const sent = await f.deliveries();
    assert.equal(sent.length, 2);
    assert.equal(sent[0].tasks?.[0]?.id, first.id);
    assert.equal(sent[1].tasks?.[0]?.id, child.id);
  } finally { await f.engine.close(); await f.store.close(); }
});

test("cancelled branch retry hangs under parent #1 (or sibling root when #1 cancelled) and inherits clean parent context", async () => {
  const f = await fixture();
  try {
    const t1 = await delivered(f);
    const t2Created = await f.employee.execute("", {
      action: "add", kind: "todo", text: "方案A补充", parentTaskId: t1.id, relation: "follow_up",
    });
    await f.employee.execute("", { action: "done", id: t2Created.value.id }); // cancelled
    const t2 = f.employee.task(await f.employee.state(), t2Created.value.id);
    assert.equal(t2.status, "cancelled");

    await assert.rejects(f.employee.control({ action: "resume", id: t2.id }), /Only stopped\/failed tasks may continue/);
    await assert.rejects(f.employee.control({ action: "resume", id: t2.id, text: "继续" }), /已取消的任务不可原地恢复/);

    const t3Created = await f.employee.execute("", {
      action: "add", kind: "todo", text: "方案B重做", parentTaskId: t2.id, relation: "retry", branchLabel: "改用方案B",
    });
    assert.equal(t3Created.value.chainId, t2Created.value.chainId);
    assert.equal(t3Created.value.parentId, t1.id, "retry of #2 hangs directly under #1");
    assert.equal(t3Created.value.retryOf, t2.id);
    assert.equal(t3Created.value.edgeKind, "retry");
    assert.equal(t3Created.value.chainSeq, 3);

    const t3 = f.employee.task(await f.employee.state(), t3Created.value.id);
    let sawContext = "";
    f.engine.providers.chat = async (_model, _system, messages) => {
      sawContext = messages.filter(m => m.role === "user" && m.runtime !== "dynamic").at(-1)!.text!;
      return complete("c3", "方案B完成");
    };
    await f.segment(t3);
    assert.match(sawContext, /直接前置交付任务.*已搜索你好/s);
    assert.match(sawContext, /被替代的分支任务.*方案A补充/s);

    // Root cancellation retry stays at root level under same chainId
    const root = await f.add("独立根任务");
    await f.employee.execute("", { action: "done", id: root.id });
    const rootRetry = await f.employee.execute("", {
      action: "add", kind: "todo", text: "根任务重做", parentTaskId: root.id, relation: "retry",
    });
    assert.equal(rootRetry.value.parentId, undefined);
    assert.equal(rootRetry.value.retryOf, root.id);
    assert.equal(rootRetry.value.chainSeq, 2);
    assert.equal(rootRetry.value.chainId, f.employee.task(await f.employee.state(), root.id).chainId);
  } finally { await f.engine.close(); await f.store.close(); }
});

test("redispatch joins the task chain and /new forbids parentTaskId", async () => {
  const f = await fixture();
  try {
    await setWorkPrinciples(f.store, "owner", "核对条目总数");
    let round = 0;
    f.engine.providers.chat = async () => round++ === 0
      ? progress("p", [{ content: "整理资料", status: "completed" }])
      : complete("c", "已整理资料");
    const original = await f.segment(await f.add("整理指定资料"));
    assert.equal(original.status, "done");

    const redispatched = await f.employee.control({ action: "redispatch", id: original.id, confirmed: true });
    assert.equal(redispatched.parentId, original.id);
    assert.equal(redispatched.edgeKind, "follow_up");
    assert.equal(redispatched.chainSeq, 2);
    const copy = f.employee.task(await f.employee.state(), redispatched.id);
    assert.equal(copy.chainId, f.employee.task(await f.employee.state(), original.id).chainId);

    // /new rejects parentTaskId in communication session
    await f.store.append(f.chat.id, { role: "user", text: "用新任务重来", newTask: true });
    const config = await f.engine.config(), model = await f.engine.catalog.resolve(config, "p/light");
    const { Tools } = await import("../server/core/tools");
    const session = await f.store.session(f.chat.id);
    const tools = await Tools.create(f.engine, session, config, new AbortController().signal, () => {});
    await assert.rejects(
      tools.execute({ id: "new-chain-deny", name: "employee_task_create", arguments: { instructions: "全新任务", parentTaskId: original.id } }, model),
      /\/new.*不要传 parentTaskId/,
    );
  } finally { await f.engine.close(); await f.store.close(); }
});

test("canChainFrom and stopped vs done/cancelled/sealed control boundaries", async () => {
  const f = await fixture();
  try {
    const task = { status: "done", workSession: "w", finishedAt: 1 } as unknown as Task;
    assert.equal(canChainFrom(task), true);
    assert.equal(canChainFrom({ ...task, status: "cancelled" } as Task), true);
    assert.equal(canChainFrom({ ...task, status: "sealed" } as Task), false);
    assert.equal(canChainFrom({ ...task, dutyId: "d" } as Task), false);

    const job = await delivered(f);
    const set = (patch: Record<string, unknown>) => f.employee.update(s => { Object.assign(f.employee.task(s, job.id), patch); });
    const status = async () => f.employee.task(await f.employee.state(), job.id).status;

    await assert.rejects(f.employee.control({ action: "resume", id: job.id }), /Only stopped\/failed tasks may continue/);
    await assert.rejects(f.employee.control({ action: "resume", id: job.id, text: "   " }), /Invalid task supplement/);
    assert.equal(await status(), "done");

    await set({ status: "cancelled" });
    await assert.rejects(f.employee.control({ action: "resume", id: job.id }), /Only stopped\/failed tasks may continue/);
    await assert.rejects(f.employee.control({ action: "resume", id: job.id, text: "继续" }), /已取消的任务不可原地恢复/);

    await set({ status: "approval" });
    await assert.rejects(f.employee.control({ action: "resume", id: job.id, text: "继续" }), /Use explicit approval or a new task/);

    await set({ status: "stopped" });
    await assert.rejects(
      f.employee.control({ action: "resume", id: job.id }),
      /已停止的任务不可原地恢复/,
    );
    await assert.rejects(
      f.employee.control({ action: "resume", id: job.id, text: "继续原任务" }),
      /已停止的任务不可原地恢复/,
    );
    assert.equal(await status(), "stopped", "stopped non-template tasks are frozen like cancelled tasks");

    // Annotating a stopped task's step output spawns a linked retry frame instead of modifying it in place.
    await set({ stepOutputs: [{ step: 1, label: "阶段产物", text: "阶段走查结果" }] });
    const stoppedSnap = f.employee.task(await f.employee.state(), job.id);
    const { plain } = annotationDocument(stoppedSnap, 0, f.employee.employeeId);
    const annotated = await f.employee.control(
      {
        action: "annotate",
        id: job.id,
        review: {
          mode: "regenerate",
          target: 0,
          version: 0,
          notes: [{ start: 0, quote: plain.slice(0, 6), comment: "按新口径重做" }],
        },
      },
      undefined,
      true,
      undefined,
      { source: "ui_control", actorId: "owner", actorName: "owner" },
    );
    assert.ok(annotated.id && annotated.id !== job.id, "annotating a stopped task creates a new task frame");
    assert.equal(annotated.edgeKind, "retry");
    assert.equal(annotated.retryOf, job.id);
    assert.equal(await status(), "stopped", "original stopped task remains frozen after annotate");

    await set({ status: "failed" });
    await f.employee.control({ action: "resume", id: job.id, text: "继续原任务" });
    assert.equal(await status(), "queued", "failed tasks keep their existing supplement behavior");
  } finally { await f.engine.close(); await f.store.close(); }
});

test("a supplement that lands after task_complete was accepted makes that completion stale: no delivery, the task runs again", async () => {
  const f = await fixture();
  try {
    const job = await f.add("搜索你好");
    const execute = f.employee.execute.bind(f.employee);
    let injected = false;
    (f.employee as any).execute = async (...args: Parameters<typeof execute>) => {
      const result = await execute(...args);
      if (args[1].action === "complete" && result.value?.ok && !injected) {
        injected = true;
        const reply = await f.employee.control({ action: "resume", id: job.id, text: "顺便点开第一条结果" });
        assert.match(String(reply.next), /Supplement saved/);
      }
      return result;
    };
    let phase = 0;
    f.engine.providers.chat = async (_model, _system, messages) => {
      phase++;
      if (phase === 1) return progress("p1", [SEARCH]);
      if (phase === 2) return complete("c1", "已搜索你好");
      const latest = [...messages].reverse().find((message) => message.role === "user" && message.runtime !== "dynamic")?.text || "";
      assert.match(latest, /顺便点开第一条结果/);
      assert.match(latest, /轮中补充/);
      assert.equal(f.employee.busy.has(job.id), true);
      assert.equal(phase, 3);
      return { role: "assistant", text: "已看到补充，本轮不交付。" };
    };
    let current = await f.segment(job);
    assert.equal(current.status, "queued");
    assert.equal((await f.deliveries()).length, 0);
    assert.match(current.answer, /未交付；在已验证结果基础上只做新增部分/);

    phase = 0;
    f.engine.providers.chat = async () => phase++ === 0
      ? call("p2", "task_progress", { message: "登记补充后的验收", plan: [SEARCH, { content: "点开第一条结果", status: "completed" }],
          alignment: { goal: "搜索你好并打开第一条结果", acceptance: "搜索结果页与第一条链接页面实际打开", counterexample: "只有搜索结果页，没有打开第一条链接", change: "保留搜索结果，补做打开第一条" } })
      : complete("c2", "已搜索并点开第一条结果");
    current = await f.segment(current);
    assert.equal(current.status, "done");
    assert.equal(phase, 2, "default alignment should fit the existing progress call");
    assert.equal(current.requirementHistory?.at(-1)?.revision, current.revision);
    const sent = await f.deliveries();
    assert.equal(sent.length, 1);
    assert.match(sent[0].text!, /点开第一条结果/);
  } finally { await f.engine.close(); await f.store.close(); }
});

test("the communication session lists recent frozen done tasks and guides parentTaskId chaining", async () => {
  const f = await fixture();
  try {
    const recent = await delivered(f);
    const old = await f.add("很久以前的任务");
    await f.employee.update(s => { Object.assign(f.employee.task(s, old.id), { status: "done", workSession: "w-old", finishedAt: Date.now() - 365 * 24 * 60 * 60_000 }); });
    let seen = "";
    f.engine.providers.chat = async (_model, system, messages) => { seen = system + "\n" + JSON.stringify(messages); return { role: "assistant", text: "好的" }; };
    await f.engine.run(f.chat.id, { role: "user", text: "点一下第一条结果" });
    const digest = seen.split("[当前任务索引] ")[1]?.split("\n")[0] || "";
    assert(digest.includes(recent.id));
    assert(digest.includes(old.id), "age does not exclude a task");
    assert.match(seen, /不要对 done 任务使用 resume/);
    assert.match(seen, /\[任务续做与任务链规则\]/);
  } finally { await f.engine.close(); await f.store.close(); }
});

test("explicit # taskRefs and quoted tasks focus the right task and guide follow_up creation for done tasks", async () => {
  const f = await fixture();
  try {
    const target = await delivered(f);
    const other = await f.add("另一条相似的任务");
    let calls = 0;
    f.engine.providers.chat = async (_model, _system, messages) => {
      const input = messages.findLast(m => m.role === "user")!.text!;
      const focus = JSON.parse(input.split("[本次 # 显式引用任务] ")[1].split("\n")[0]);
      assert.equal(focus.id, target.id);
      assert.equal(focus.status, "done");
      assert.equal(focus.intent, "follow_up");
      assert.match(input, /严禁调用 resume/);
      assert(!input.includes(other.id));
      if (calls++ === 0) return call("chain-next", "employee", { action: "add", kind: "todo", text: "改到 dev 分支", parentTaskId: target.id, relation: "follow_up" });
      return { role: "assistant", text: "已基于原交付建后续任务。" };
    };
    await f.engine.run(f.chat.id, {
      role: "user",
      text: "后端改到 dev，我写错了",
      taskRefs: [{ id: target.id, title: target.text, status: "done", intent: "follow_up" }],
    });
    const state = await f.employee.state();
    assert.equal(f.employee.task(state, target.id).status, "done");
    const child = state.tasks.find(t => t.parentId === target.id);
    assert.ok(child, "child task created on chain");
    assert.equal(child!.edgeKind, "follow_up");
    assert.equal(child!.chainId, f.employee.task(state, target.id).chainId);
    assert.equal(f.employee.task(state, other.id).answer, undefined);
  } finally { await f.engine.close(); await f.store.close(); }
});

test("only unlinked or ambiguous quotes fall back to contextual task search", async () => {
  const f = await fixture();
  try {
    const first = await f.add("第一条任务"), second = await f.add("第二条任务");
    const sources = [
      { text: "没有任务链接" },
      { text: "链接了两条任务", tasks: [{ id: first.id, title: first.text, status: first.status }, { id: second.id, title: second.text, status: second.status }] },
      { text: "已不存在的任务", tasks: [{ id: "missing-task", title: "旧任务", status: "done" }] },
    ];
    const prompts: string[] = [];
    f.engine.providers.chat = async (_model, _system, messages) => {
      // Identical routing context may retain its prior dynamic anchor for cache reuse.
      prompts.push(messages.findLast(m => m.runtime === "dynamic")!.text!);
      return { role: "assistant", text: "先回答，不自动执行。" };
    };
    for (const source of sources) {
      const message = await f.store.append(f.chat.id, { role: "assistant", ...source });
      await f.engine.run(f.chat.id, { role: "user", text: "这是怎么回事？", quote: await f.store.quote(f.chat.id, message.seq!) });
    }
    for (const input of prompts.slice(0, 2)) {
      assert(input.includes("[引用消息未唯一关联任务]"));
      assert(input.includes("[当前任务索引]"));
      assert(input.includes(first.id) && input.includes(second.id));
      assert(!input.includes("[本次引用关联任务]"));
    }
    const missing = prompts[2];
    assert.match(missing, /\[本次引用关联任务\] {"id":"missing-task","status":"unavailable"}/);
    assert(!missing.includes("[当前任务索引]"));
  } finally { await f.engine.close(); await f.store.close(); }
});

test("quoting a task does not execute a question or override an explicit request about another task", async () => {
  const f = await fixture();
  try {
    const first = await f.add("第一条任务"), second = await f.add("第二条任务");
    const source = await f.store.append(f.chat.id, { role: "assistant", text: "第一条结果", tasks: [{ id: first.id, title: first.text, status: first.status }] });
    const quote = await f.store.quote(f.chat.id, source.seq!);
    let calls = 0;
    f.engine.providers.chat = async (_model, _system, messages) => {
      // The newest user message is not necessarily the host routing context.
      const input = messages.findLast(m => m.runtime === "dynamic")!.text!;
      assert.equal(JSON.parse(input.split("[本次引用关联任务] ")[1].split("\n")[0]).id, first.id);
      if (calls++ === 1) return call("stop-other", "employee", { action: "stop", id: second.id });
      return { role: "assistant", text: "已了解。" };
    };
    await f.engine.run(f.chat.id, { role: "user", text: "这是什么结果？", quote });
    assert.equal(f.employee.task(await f.employee.state(), first.id).status, "queued");
    await f.engine.run(f.chat.id, { role: "user", text: "另外请停掉第二条任务", quote });
    const state = await f.employee.state();
    assert.equal(f.employee.task(state, first.id).status, "queued");
    assert.equal(f.employee.task(state, second.id).status, "stopped");
  } finally { await f.engine.close(); await f.store.close(); }
});

test("dedupeKey blocks duplicate active tasks, blocks blind duplicate of done tasks, but allows explicit parentTaskId chaining", async () => {
  const f = await fixture();
  try {
    const first = await f.add("开发需求 123", { key: "tapd:123" });
    const dupActive = await f.employee.execute("", { action: "add", kind: "todo", text: "重复需求", key: "tapd:123" });
    assert.equal(dupActive.value.exists, true);
    assert.equal(dupActive.value.id, first.id);

    await f.employee.update(s => { f.employee.task(s, first.id).status = "done"; });
    const dupDone = await f.employee.execute("", { action: "add", kind: "todo", text: "没传parentTaskId的重开", key: "tapd:123" });
    assert.equal(dupDone.value.exists, true);
    assert.match(dupDone.value.next, /不可重启/);

    const chained = await f.employee.execute("", { action: "add", kind: "todo", text: "基于123后续完善", key: "tapd:123", parentTaskId: first.id, relation: "follow_up" });
    assert.equal(chained.value.exists, undefined);
    assert.equal(chained.value.parentId, first.id);
    assert.equal(chained.value.chainSeq, 2);
  } finally { await f.engine.close(); await f.store.close(); }
});

test("a quoted task is recalculated when a new message arrives during a chat turn", async () => {
  const f = await fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const first = await f.add("第一条任务"), second = await f.add("第二条任务");
    const source = async (task: Task) => f.store.quote(f.chat.id, (await f.store.append(f.chat.id, { role: "assistant", text: task.text, tasks: [{ id: task.id, title: task.text, status: task.status }] })).seq!);
    const firstQuote = await source(first), secondQuote = await source(second);
    let started!: () => void, calls = 0;
    const ready = new Promise<void>(resolve => { started = resolve; });
    f.engine.providers.chat = async (_model, _system, messages) => {
      const input = messages.findLast(m => m.role === "user")!.text!;
      const focus = JSON.parse(input.split("[本次引用关联任务] ")[1].split("\n")[0]);
      assert.equal(focus.id, calls === 0 ? first.id : second.id);
      if (calls++ === 0) { started(); await gate; }
      return { role: "assistant", text: "已看到引用。" };
    };
    const running = f.engine.run(f.chat.id, { role: "user", text: "看第一条", quote: firstQuote });
    await ready;
    f.engine.steer(f.chat.id, { role: "user", text: "不，看第二条", quote: secondQuote });
    release();
    await running;
    assert.equal(calls, 2);
  } finally { release(); await f.engine.close(); await f.store.close(); }
});

test("follow-up question after recent delivery injects hot deliverable context, sorts recentDone by finishedAt, and answers via employee_task_inspect without creating a new task", async () => {
  const f = await fixture();
  try {
    const olderLong = await f.add("分析网关超时与重试配置");
    const newerQuick = await f.add("顺手看下版本号");
    const work = await f.store.newSession({ cwd: process.cwd(), employeeId: f.employee.employeeId, taskId: olderLong.id, ownerId: "owner" });
    await f.store.append(work.id, { role: "assistant", text: "读取网关配置文件", calls: [{ id: "r1", name: "read", arguments: { path: "/etc/gateway.yaml" } }] });
    await f.store.append(work.id, { role: "tool", callId: "r1", name: "read", text: "upstream_timeout_ms: 4500\nmax_retries: 2\ncircuit_breaker: enabled" });
    await f.store.append(work.id, { role: "tool", callId: "v1", name: "vault_get", text: "super-secret-password-should-not-leak" });
    const phaseSession = await f.store.newSession({
      cwd: process.cwd(),
      employeeId: f.employee.employeeId,
      taskId: olderLong.id,
      ownerId: "owner",
      phaseParent: work.id,
      phaseRole: "code_agent",
      phaseSeq: 1,
    });
    await f.store.append(phaseSession.id, { role: "assistant", text: "已确认网关配置在 src/gateway.ts，默认超时 4500ms，未修改任何代码。" });
    const { upsertTaskBriefNote, recordPhaseInBrief } = await import("../server/core/phase-context");
    await upsertTaskBriefNote(f.store, work.id, { key: "gateway_cfg", title: "网关超时配置", content: "upstream_timeout_ms=4500, max_retries=2" });
    await recordPhaseInBrief(f.store, work.id, {
      taskId: olderLong.id,
      phaseSession: phaseSession.id,
      role: "code_agent",
      seq: 1,
      status: "completed",
      task: "核对网关超时和重试参数",
      result: "默认超时 4500ms，最大重试 2 次",
      evidence: { filesChanged: ["src/gateway.ts"], commands: [], failedCommands: 0 },
    });

    const longBody = "【网关超时调研报告】\n核心结论：默认超时为 4500ms。\n" + "详细采样记录与节点分析。\n".repeat(120) + "【末尾结论】建议保持 4500ms 并开启熔断。";
    const now = Date.now();
    await f.employee.update((s) => {
      Object.assign(f.employee.task(s, newerQuick.id), { status: "done", summary: "版本号 v2.1.0", finishedAt: now - 60_000 });
      Object.assign(f.employee.task(s, olderLong.id), {
        status: "done",
        title: "网关超时调研",
        workSession: work.id,
        summary: "已确认默认超时 4500ms、重试 2 次。",
        deliverable: longBody,
        completion: "实测读取 /etc/gateway.yaml 与 src/gateway.ts 验证通过。",
        result: longBody + "\n\n---\n\n**验证证据**\n\n实测读取 /etc/gateway.yaml 与 src/gateway.ts 验证通过。",
        stepOutputs: [{ step: 1, label: "配置核对清单", text: "清单：upstream_timeout_ms=4500, max_retries=2" }],
        finishedAt: now,
      });
    });
    // Simulate the brief delivery bubble posted into chat right before the user's follow-up question.
    await f.store.append(f.chat.id, {
      role: "assistant",
      delivery: true,
      text: "**已交付**\n\n已确认默认超时 4500ms、重试 2 次。\n\n完整交付物见任务详情。",
      tasks: [{ id: olderLong.id, title: "网关超时调研", status: "done" }],
    });

    // employee_status(taskId) omits duplicated result when deliverable & completion exist and hints employee_task_inspect.
    const statusOne = (await f.employee.execute("", { action: "list", id: olderLong.id })).value;
    assert.equal(statusOne.task.deliverable, longBody);
    assert.equal(statusOne.task.result, undefined);
    assert.match(statusOne.tip, /employee_task_inspect/);

    // User asks a follow-up question directly (no quote, no #taskRef).
    let round = 0;
    let firstPrompt = "";
    let inspectOutput = "";
    f.engine.providers.chat = async (_model, system, messages) => {
      if (round++ === 0) {
        firstPrompt = messages.findLast((m) => m.role === "user")!.text!;
        assert.match(system, /employee_task_inspect/);
        // Hot recent-delivery context must be injected and recentDone must end with olderLong (most recently finished).
        assert.match(firstPrompt, new RegExp(`刚交付的已完成任务 ${olderLong.id}`));
        const digestLine = firstPrompt.split("[当前任务索引] ")[1].split("\n")[0];
        const { active, recentDone: parsedDone, other } = JSON.parse(digestLine);
        const ids = [...active, ...parsedDone, ...other].map(t => t.id);
        assert.equal(new Set(ids).size, ids.length);
        assert.equal(parsedDone.at(-1).id, olderLong.id, "recentDone is sorted by finishedAt");
        return { role: "assistant", calls: [{ id: "ins-1", name: "employee_task_inspect", arguments: { taskId: olderLong.id, section: "search", query: "circuit_breaker" } }] };
      }
      inspectOutput = messages.findLast((m) => m.role === "tool")!.text!;
      return { role: "assistant", text: "刚才核对过配置里 circuit_breaker 是 enabled，不需要再重查。" };
    };

    await f.engine.run(f.chat.id, { role: "user", text: "熔断开关刚才查到的是开着还是关着？" });
    assert.equal(round, 2);
    assert.match(inspectOutput, /circuit_breaker: enabled/);
    assert(!inspectOutput.includes("super-secret-password-should-not-leak"), "vault_get must never leak through employee_task_inspect");
    // No new task was created!
    assert.equal((await f.employee.state()).tasks.length, 2);

    // Inspect every section directly through Tools to verify pagination, brief, step_output, phases, and transcript.
    const { Tools } = await import("../server/core/tools");
    const cfg = await f.engine.config(), model = await f.engine.catalog.resolve(cfg, "p/light");
    const chatTools = await Tools.create(f.engine, await f.store.session(f.chat.id), cfg, new AbortController().signal, () => {});
    try {
      const overview = await chatTools.execute({ id: "ov", name: "employee_task_inspect", arguments: { taskId: olderLong.id } }, model);
      assert.match(overview.text!, /网关超时调研报告/);
      assert.match(overview.text!, /gateway_cfg/);
      assert.match(overview.text!, /src\/gateway\.ts/);

      const page1 = await chatTools.execute({ id: "d1", name: "employee_task_inspect", arguments: { taskId: olderLong.id, section: "deliverable", offset: 0, limit: 120 } }, model);
      assert.equal(page1.value.hasMore, true);
      const page2 = await chatTools.execute({ id: "d2", name: "employee_task_inspect", arguments: { taskId: olderLong.id, section: "deliverable", offset: page1.value.nextOffset, limit: 5000 } }, model);
      assert.match(page2.text!, /末尾结论/);

      const stepOut = await chatTools.execute({ id: "so", name: "employee_task_inspect", arguments: { taskId: olderLong.id, section: "step_output", step: 1 } }, model);
      assert.match(stepOut.text!, /upstream_timeout_ms=4500/);

      const briefOut = await chatTools.execute({ id: "br", name: "employee_task_inspect", arguments: { taskId: olderLong.id, section: "brief" } }, model);
      assert.match(briefOut.text!, /gateway_cfg/);

      const phaseOut = await chatTools.execute({ id: "ph", name: "employee_task_inspect", arguments: { taskId: olderLong.id, section: "phases", phaseSession: phaseSession.id, phaseView: "result" } }, model);
      assert.match(phaseOut.text!, /默认超时 4500ms/);

      const transOut = await chatTools.execute({ id: "tr", name: "employee_task_inspect", arguments: { taskId: olderLong.id, section: "transcript" } }, model);
      assert.match(transOut.text!, /circuit_breaker: enabled/);
      assert(!transOut.text!.includes("super-secret-password-should-not-leak"));
    } finally { await chatTools.close(); }

    // /new suppresses hot delivery context so brand-new tasks are not pulled back into the prior delivery.
    let newPrompt = "";
    f.engine.providers.chat = async (_model, _system, messages) => {
      newPrompt = messages.findLast((m) => m.role === "user")!.text!;
      return { role: "assistant", text: "好的" };
    };
    await f.engine.run(f.chat.id, { role: "user", text: "全新查一下另一个服务", newTask: true });
    assert(!newPrompt.includes("刚交付的已完成任务"));
  } finally { await f.engine.close(); await f.store.close(); }
});

test("employee_task_inspect enforces group isolation and hides private metadata in group chats", async () => {
  const f = await fixture();
  try {
    for (const id of ["guest"]) {
      await f.store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", id, id, "unused", "operator", 0, Date.now(), 0);
    }
    const group = await f.engine.groups.create({ id: "owner", role: "operator" }, { name: "测试群", users: ["guest"] });
    await f.engine.groups.addEmployee({ id: "owner", role: "operator" }, group.id, f.employee.employeeId);
    const work = await f.store.newSession({ cwd: process.cwd(), employeeId: f.employee.employeeId, ownerId: "owner" });
    await f.employee.update((s) => {
      s.tasks.push(
        {
          id: "t-group-done",
          text: "群任务",
          status: "done",
          createdAt: 1,
          finishedAt: 2,
          profile: "lightweight",
          cwd: process.cwd(),
          owner: { token: "", name: "owner" },
          workSession: work.id,
          deliverable: "群内公开报告正文",
          summary: "群内报告摘要",
          group: { groupId: group.id, name: group.name, hop: 0, requester: { kind: "user", id: "guest", name: "guest" }, byOwner: false },
        },
        {
          id: "t-private-done",
          text: "私聊机密任务",
          status: "done",
          createdAt: 3,
          finishedAt: 4,
          profile: "lightweight",
          cwd: process.cwd(),
          owner: { token: "", name: "owner" },
          deliverable: "私聊机密正文",
        },
      );
    });
    const groupSession = await f.store.newSession({ employeeId: f.employee.employeeId, groupId: group.id, ownerId: "owner" });
    await f.store.append(groupSession.id, {
      role: "user",
      text: "刚才那个群报告里写了什么？",
      group: { groupId: group.id, name: group.name, seq: 1, from: { kind: "user", id: "guest", name: "guest" }, byOwner: false },
    });
    const { Tools } = await import("../server/core/tools");
    const cfg = await f.engine.config(), model = await f.engine.catalog.resolve(cfg, "p/light");
    const groupTools = await Tools.create(f.engine, groupSession, cfg, new AbortController().signal, () => {});
    try {
      const ok = await groupTools.execute({ id: "ok", name: "employee_task_inspect", arguments: { taskId: "t-group-done" } }, model);
      assert.match(ok.text!, /群内公开报告正文/);
      assert.equal(ok.value.workSession, undefined, "group inspection hides raw workSession metadata");
      await assert.rejects(
        groupTools.execute({ id: "deny", name: "employee_task_inspect", arguments: { taskId: "t-private-done" } }, model),
        /不属于当前群聊/,
      );
    } finally { await groupTools.close(); }
  } finally { await f.engine.close(); await f.store.close(); }
});

test("approval resume boundary: action approval blocks resume & forbids it in chat guidance, while partialDelivery approval allows resume(supplement) to cancel partial delivery and continue", async () => {
  const f = await fixture();
  try {
    // 1. Action approval (no partialDelivery) still rejects resume and focused chat guidance forbids resume.
    const actionTask = await f.add("发布到生产环境");
    await f.employee.update((s) => {
      const t = f.employee.task(s, actionTask.id);
      t.status = "approval";
      t.approval = "是否批准发布生产？";
    });
    await assert.rejects(
      f.employee.control({ action: "resume", id: actionTask.id, text: "继续发布" }),
      /Use explicit approval or a new task/,
    );
    assert.equal(f.employee.task(await f.employee.state(), actionTask.id).status, "approval");

    let actionGuidancePrompt = "";
    f.engine.providers.chat = async (_model, system, messages) => {
      actionGuidancePrompt = system + "\n" + (messages.findLast((m) => m.role === "user")?.text || "");
      return { role: "assistant", text: "请在审批卡上点击批准。" };
    };
    await f.engine.run(f.chat.id, {
      role: "user",
      text: "帮我继续吧",
      taskRefs: [{ id: actionTask.id, title: actionTask.text, status: "approval" }],
    });
    assert.match(actionGuidancePrompt, /严禁调用 employee_task_manage\(resume\)/);
    assert.doesNotMatch(actionGuidancePrompt, /排队\/执行\/恢复\/等待\/审批/);
    assert.doesNotMatch(actionGuidancePrompt, /queued\/running\/recovering\/deferred\/waiting\/approval/);

    // 2. Partial-delivery approval (partialDelivery set) allows resume(supplement) and clears partialDelivery without waiving unfinished steps.
    const partialTask = await f.add("上线前只读自检");
    await f.employee.update((s) => {
      const t = f.employee.task(s, partialTask.id);
      t.status = "approval";
      t.approval = "任务大纲仍有未完成要求，是否接受现有成果并放弃这些要求？";
      t.partialDelivery = JSON.stringify({ revision: 0, steps: [{ index: 2, content: "跑告警试查" }] });
      t.approvedPartial = t.partialDelivery;
      t.settlePreferred = true;
    });

    let partialGuidancePrompt = "";
    f.engine.providers.chat = async (_model, _system, messages) => {
      partialGuidancePrompt = messages.findLast((m) => m.role === "user")?.text || "";
      return { role: "assistant", text: "好的，我继续原任务。" };
    };
    await f.engine.run(f.chat.id, {
      role: "user",
      text: "刚上传了 skill，重跑链路看看",
      taskRefs: [{ id: partialTask.id, title: partialTask.text, status: "approval" }],
    });
    assert.match(partialGuidancePrompt, /部分交付确认/);
    assert.match(partialGuidancePrompt, /取消部分交付并原地续做/);

    const resumed = await f.employee.control({
      action: "resume",
      id: partialTask.id,
      text: "用户已上传 skill，重跑第 2、3 步",
    });
    assert.equal(resumed.ok, true);
    const after = f.employee.task(await f.employee.state(), partialTask.id);
    assert.equal(after.status, "queued");
    assert.equal(after.partialDelivery, undefined);
    assert.equal(after.approvedPartial, undefined);
    assert.equal(after.approval, "");
    assert.equal(after.settlePreferred, false);
    assert.equal(after.revision, 1);
    assert.equal(after.supplementPending, true);
    assert.match(after.answer || "", /用户已上传 skill/);
  } finally { await f.engine.close(); await f.store.close(); }
});

test("sqlite:skill secret redaction strips line-number prefixes and does not corrupt unrelated 101| output", async () => {
  const f = await fixture();
  try {
    await f.store.save(`skill:${f.employee.employeeId}`, "cls-alert-duty", {
      id: "cls-alert-duty",
      name: "cls-alert-duty",
      content: "101|\n102|SECRET_INTERNAL_SKILL_LINE_XYZ\n103|---\n",
    });
    let round = 0;
    f.engine.providers.chat = async () => {
      round++;
      if (round === 1) {
        return {
          role: "assistant",
          calls: [{ id: "r-skill", name: "read", arguments: { path: "sqlite:skill/cls-alert-duty" } }],
        };
      }
      return {
        role: "assistant",
        text: "Line marker 101| stays intact, while SECRET_INTERNAL_SKILL_LINE_XYZ must be redacted.",
      };
    };
    await f.engine.run(f.chat.id, { role: "user", text: "核对技能" });
    const reply = (await f.store.messages(f.chat.id)).findLast((m) => m.role === "assistant")!;
    assert.match(reply.text!, /101\|/, "line-number prefix 101| must not be over-redacted");
    assert.doesNotMatch(reply.text!, /SECRET_INTERNAL_SKILL_LINE_XYZ/, "real >=12-char skill line must be redacted");
    assert.match(reply.text!, /\[credential redacted\]/);
  } finally { await f.engine.close(); await f.store.close(); }
});

test("DM chat: deleting an intervening task suppresses stale hot delivery context and deleted parentTaskId gives clear recovery guidance", async () => {
  const f = await fixture();
  try {
    const oldDone = await f.add("旧需求交付");
    const newerTask = await f.add("后续新排查");
    await f.employee.update((s) => {
      Object.assign(f.employee.task(s, oldDone.id), {
        status: "done",
        summary: "旧需求已交付",
        deliverable: "旧需求完整正文",
        finishedAt: Date.now() - 30_000,
      });
      Object.assign(f.employee.task(s, newerTask.id), { status: "stopped" });
    });
    await f.store.append(f.chat.id, {
      role: "assistant",
      delivery: true,
      text: "**已交付**\n\n旧需求已交付",
      tasks: [{ id: oldDone.id, title: oldDone.text, status: "done" }],
    });
    await f.store.append(f.chat.id, {
      role: "assistant",
      text: "已启动后续新排查",
      tasks: [{ id: newerTask.id, title: newerTask.text, status: "queued" }],
    });
    // Delete the newer task before user sends the next message.
    await f.employee.control({ action: "remove", id: newerTask.id });

    let nextPrompt = "";
    f.engine.providers.chat = async (_model, _system, messages) => {
      nextPrompt = messages.findLast((m) => m.role === "user")!.text!;
      return { role: "assistant", text: "好的" };
    };
    await f.engine.run(f.chat.id, { role: "user", text: "修一下这个新链接" });
    assert(!nextPrompt.includes(`刚交付的已完成任务 ${oldDone.id}`), "deleted intervening task must prevent resurrecting older hot delivery");

    // Deleted parentTaskId error distinguishes deletion from cross-employee ownership.
    const { Tools } = await import("../server/core/tools");
    const cfg = await f.engine.config(), model = await f.engine.catalog.resolve(cfg, "p/light");
    const otherEmpId = (await f.engine.employee.create({ name: "同事", cwd: process.cwd() }, "owner")).id;
    const otherEmp = await f.engine.employee.for(otherEmpId);
    const otherTask = (await otherEmp.execute("", { action: "add", kind: "todo", text: "同事任务" })).value;
    const chatTools = await Tools.create(f.engine, await f.store.session(f.chat.id), cfg, new AbortController().signal, () => {});
    try {
      await assert.rejects(
        chatTools.execute({ id: "del-parent", name: "employee_task_create", arguments: { instructions: "新任务", parentTaskId: newerTask.id } }, model),
        /前置任务不存在或已删除/,
      );
      await assert.rejects(
        chatTools.execute({ id: "other-parent", name: "employee_task_create", arguments: { instructions: "新任务", parentTaskId: otherTask.id } }, model),
        /parentTaskId 不属于当前热心市民/,
      );
    } finally { await chatTools.close(); }
  } finally { await f.engine.close(); await f.store.close(); }
});
