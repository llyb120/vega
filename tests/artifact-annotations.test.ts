import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { annotationDocument, DELIVERY } from "../shared/artifact-annotations";
import { annotationContext } from "../server/core/artifact-annotations";
import { buildPhaseContextBrief, formatHotDeliveryContext, inspectTaskContext, resolveContextRefs } from "../server/core/phase-context";
import { withoutStepOutputs } from "../server/core/chat-page";
import { Redactor } from "../server/core/util";

const audit = { source: "ui_control" as const, actorId: "u1", actorName: "owner" };
const oldText = "华南**增长** 16%";
const quote = "增长 16%";
const comment = "只针对第二处，改用同比口径";
const report = oldText + "\n\n" + "阶段数据。".repeat(1100) + "\n\n" + oldText + "，此处为第二季度";
async function fixture(t: import("node:test").TestContext) {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  t.after(async () => { await engine.close(); await store.close(); });
  engine.employee.closed = true;
  await store.put("config", { scenes: { lightweight: ["fixture/model"] }, provider: { fixture: { api: "openai-completions", baseURL: "https://unused.test", models: { model: { limit: { context: 128000, output: 8192 } } } } } });
  const employee = await engine.employee.for((await engine.employee.create({ name: "产物测试" }, "u1")).id);
  const chat = await employee.chat("u1");
  const created = await employee.execute("", { action: "add", kind: "todo", text: "调研增长率" });
  const id = created.value.id;
  await employee.updateTask(id, task => {
    task.status = "done";
    task.result = report;
    task.deliverable = report;
    task.deliverableFiles = [{ name: "季度表.xlsx", url: "/api/files/table" }];
    task.stepOutputs = [{ step: 1, label: "原始数据", text: oldText }, { step: 1, label: "原始数据", text: report }];
  });
  const { plain } = annotationDocument((await employee.findTask(id))!, DELIVERY, employee.employeeId);
  const note = { start: plain.lastIndexOf(quote), quote, comment };
  const review = { mode: "continue", target: DELIVERY, version: 0, notes: [note] };
  const submit = (changes = {}) => employee.control({ action: "annotate", id, review: { ...review, ...changes } }, undefined, true, undefined, audit);
  return { store, engine, employee, chat, id, note, review, submit };
}

test("交还生成保留原版，新任务从数据库重新读到 4000 字以外的最新批注和原文", async t => {
  const { employee, engine, id, note, submit } = await fixture(t);
  assert.ok(note.start > 4000);
  const child = await submit({ mode: "regenerate" });
  assert.equal(child.parentId, id);
  assert.equal(child.edgeKind, "follow_up");
  assert.match((await employee.findTask(child.id))!.text, /逐条修订/);
  const parent = (await employee.findTask(id))!;
  assert.equal(parent.result, report);
  assert.equal(parent.status, "done");
  assert.equal(parent.artifactReviews![0].notes[0].start, note.start);
  const latest = "使用已复核的同比数据";
  const saved = await submit({ version: 1, notes: [{ ...note, comment: latest }] });
  assert.equal(saved.quoteTask, true);
  assert.equal((await employee.state()).tasks.length, 2, "未填下一项任务时只保存并在对话中引用");
  let prompt = "";
  engine.providers.chat = async (_model, _system, messages) => {
    prompt ||= messages.find(m => m.role === "user")?.text || "";
    return { role: "assistant", model: "fixture/model", text: "", calls: [{ id: "ask", name: "task_ask_user", arguments: { question: "请核对年份" } }] };
  };
  await employee.updateTask(child.id, task => { task.status = "running"; });
  employee.busy.set(child.id, { computer: false, session: "" });
  await employee.run((await employee.findTask(child.id))!);
  assert.ok(prompt.includes(latest) && !prompt.includes(comment));
  assert.ok(prompt.includes("此处为第二季度") && prompt.includes(quote));
});

test("带批注继续新任务、引用附件，检查冲突、无效选区和授权，原子保存", async t => {
  const { employee, id, submit, note, review, store } = await fixture(t);
  await assert.rejects(employee.control({ action: "annotate", id, review }), /任务详情/);
  for (const changes of [{ target: 8 }, { notes: [] }, { notes: [{ ...note, start: 50 }] },
    { notes: [{ ...note, quote: "伪造原文" }] }, { notes: [{ ...note, asset: 0 }] },
    { notes: [{ ...note, comment: " " }] }, { next: "a".repeat(4001) }]) await assert.rejects(submit(changes));
  assert.equal((await employee.findTask(id))!.artifactReviews, undefined);
  const asset = { asset: 0, quote: "季度表.xlsx", comment: "增加汇总行" };
  const child = await submit({ notes: [note, asset], next: "据此制作 PPT" });
  assert.equal(child.parentId, id);
  assert.match((await employee.findTask(child.id))!.text, /保留原产物.*继续后续工作[\s\S]*据此制作 PPT/);
  await assert.rejects(submit(), /批注已更新/);
  assert.equal((await employee.state()).tasks.length, 2);
  const source = (await employee.findTask(id))!;
  assert.ok(!JSON.stringify(withoutStepOutputs(source)).includes("增加汇总行"));
  const ctx = annotationContext(source);
  assert.match(ctx, /季度表.xlsx.*增加汇总行/);
  assert.match(formatHotDeliveryContext(source, "focused"), /增加汇总行/);
  const redact = new Redactor();
  redact.add("第二处");
  for (const section of ["overview", "annotations", "deliverable"]) {
    const inspected = await inspectTaskContext(store, source, { section }, { redact });
    assert.ok(inspected.text.includes("增加汇总行") && !inspected.text.includes("第二处"));
  }
  const first = await inspectTaskContext(store, source, { section: "annotations", limit: 80 });
  assert.equal(first.value.hasMore, true);
  const second = await inspectTaskContext(store, source, { section: "annotations", offset: first.value.nextOffset });
  assert.ok(second.text.includes("增加汇总行"));
});

test("同一步不同版本的选区精确定位，执行中补充保护交付，阶段引用和显式查看重读最新批注", async t => {
  const { employee, submit, id, store, chat } = await fixture(t);
  await employee.updateTask(id, task => { task.status = "running"; });
  await submit({ target: 1 });
  const source = (await employee.findTask(id))!;
  assert.ok(source.supplementPending && source.answer.includes(comment));
  assert.equal(source.revision, 1);
  assert.equal(source.stepOutputs[1].text, report);
  assert.equal((await employee.state()).tasks.length, 1);
  const inspect = await inspectTaskContext(store, source, { section: "step_output", step: 1 });
  assert.ok(inspect.text.includes(comment));
  assert.ok(!(await inspectTaskContext(store, source, { section: "deliverable" })).text.includes(comment));
  assert.ok((await resolveContextRefs(store, chat, ["step:1"], { task: source })).includes(comment));
  assert.ok((await buildPhaseContextBrief(store, chat.id, { task: source, role: "code_agent" })).includes(comment));
  await submit({ target: 1, mode: "regenerate", version: 1 });
  assert.match((await employee.findTask(id))!.answer, /交付新版/);
  await employee.updateTask(id, task => { task.status = "approval"; });
  await assert.rejects(submit({ target: 1, version: 2 }), /待审批/);
  assert.equal((await employee.findTask(id))!.status, "approval");
});

test("群任务批注仅限发起人和归属用户，后续任务保留群范围", async t => {
  const { employee, engine, id, store, review } = await fixture(t);
  const owner = { id: "u1", role: "operator" }, guest = { id: "u2", role: "operator" }, other = { id: "u3", role: "operator" };
  for (const u of [owner, guest, other]) await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", u.id, u.id, "unused", u.role, 0, Date.now(), 0);
  const group = await engine.groups.create(owner, { name: "批注测试群", employees: [employee.employeeId], users: [guest.id, other.id] });
  await employee.updateTask(id, task => {
    task.group = { groupId: group.id, name: group.name, requester: { kind: "user", id: guest.id, name: "u2" }, hop: 0, byOwner: false };
  });
  const act = (who: typeof owner) => engine.groups.controlTask(who, group.id, employee.employeeId, id, { action: "annotate", review: { ...review, mode: "regenerate" } });
  await assert.rejects(act(other), /发起人/);
  await assert.rejects(act({ ...guest, role: "viewer" }));
  const child = await act(guest);
  assert.equal((await employee.findTask(child.id))!.group?.groupId, group.id);
  const view = await engine.groups.task(guest, group.id, employee.employeeId, id);
  assert.ok(view.artifactReviews[0].notes[0].comment === comment);
});

test("引用其他任务和恢复执行时重查持久化批注，不重发旧版或混入无关分支", async t => {
  const { employee, submit, id, note, store } = await fixture(t);
  await submit();
  const task = (await employee.findTask(id))!;
  const child = { ...task, id: "new", parentId: id, artifactReviews: undefined };
  const { readRelatedReviews } = await import("../server/core/artifact-annotations");
  const first = await readRelatedReviews(store, employee.employeeId, child);
  assert.ok(first.text.includes(comment));
  assert.equal((await readRelatedReviews(store, employee.employeeId, child, { previous: first.versions })).text, "");
  await submit({ version: 1, notes: [{ ...note, comment: "改为年度汇总" }] });
  const latest = await readRelatedReviews(store, employee.employeeId, child, { previous: first.versions });
  assert.ok(latest.text.includes("改为年度汇总") && !latest.text.includes(comment));
  const sibling = { ...child, parentId: undefined, origin: "" };
  assert.equal((await readRelatedReviews(store, employee.employeeId, sibling)).text, "");
  assert.ok((await readRelatedReviews(store, employee.employeeId, { ...sibling, artifactSourceIds: [id] })).text.includes("改为年度汇总"));
  assert.equal((await readRelatedReviews(store, "other", child)).text, "");
  const group = { groupId: "another", name: "其他群", hop: 0, requester: { id: "u1", name: "u1", kind: "user" as const }, byOwner: true };
  assert.equal((await readRelatedReviews(store, employee.employeeId, { ...child, group })).text, "");
  assert.ok((await buildPhaseContextBrief(store, "parent", { task: child, role: "code_agent" })).includes("改为年度汇总"));
});
