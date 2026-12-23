import { test } from "node:test";
import sharp from "sharp";
import { Tools } from "../server/core/tools";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { annotationDocument, DELIVERY } from "../shared/artifact-annotations";
import { annotationContext, readRelatedReviews } from "../server/core/artifact-annotations";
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
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "u1", "u1", "unused", "operator", 0, Date.now(), 0);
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
  const review = { mode: "save", target: DELIVERY, version: 0, notes: [note] };
  const submit = (changes = {}, taskId = id) => employee.control({ action: "annotate", id: taskId, review: { ...review, ...changes } }, undefined, true, undefined, audit);
  async function runPrompt(taskId: string) {
    let prompt = "";
    engine.providers.chat = async (_model, _system, messages) => {
      prompt ||= messages.find(m => m.role === "user")?.text || "";
      return { role: "assistant", model: "fixture/model", text: "", calls: [{ id: "ask", name: "task_ask_user", arguments: { question: "请核对年份" } }] };
    };
    await employee.updateTask(taskId, task => { task.status = "running"; });
    employee.busy.set(taskId, { computer: false, session: "" });
    await employee.run((await employee.findTask(taskId))!);
    return prompt;
  }
  return { store, engine, employee, chat, id, note, review, submit, runPrompt };
}

test("结论报告可直接按批注开同链任务，排队期间修改批注后只重读最新版及对应原文", async t => {
  const { employee, runPrompt, id, note, submit } = await fixture(t);
  assert.ok(note.start > 4000);
  const child = await submit({ mode: "follow_up" });
  assert.equal(child.parentId, id);
  assert.equal(child.edgeKind, "follow_up");
  assert.match((await employee.findTask(child.id))!.text, /最终结论报告.*最新批注/);
  const parent = (await employee.findTask(id))!;
  assert.equal(parent.result, report);
  assert.equal(parent.status, "done");
  assert.equal(parent.artifactReviews![0].notes[0].start, note.start);
  const latest = "使用已复核的同比数据";
  const saved = await submit({ version: 1, notes: [{ ...note, comment: latest }] });
  assert.equal(saved.quoteTask, undefined);
  assert.equal((await employee.state()).tasks.length, 2);
  const prompt = await runPrompt(child.id);
  assert.ok(prompt.includes(latest) && !prompt.includes(comment));
  assert.ok(prompt.includes("此处为第二季度") && prompt.includes(quote));
});

test("仅保存不触发任务、调度或对话，隔代开任务读取最后一次编辑并保留原报告", async t => {
  const { employee, store, chat, id, submit, note, runPrompt } = await fixture(t);
  const original = await employee.findTask(id);
  const lastSeq = await store.lastSeq(chat.id);
  const schedule = t.mock.method(employee, "schedule", () => {});
  const saved = await submit();
  assert.deepEqual(Object.keys(saved).sort(), ["ok", "review"]);
  assert.equal(schedule.mock.callCount(), 0);
  assert.equal(await store.lastSeq(chat.id), lastSeq);
  assert.equal((await employee.state()).tasks.length, 1);
  const { artifactReviews, ...unchanged } = (await employee.findTask(id))!;
  assert.deepEqual(unchanged, original);
  assert.equal(artifactReviews![0].version, 1);
  const second = (await employee.execute("", { action: "add", kind: "todo", text: "整理口径", parentTaskId: id, relation: "follow_up" })).value.id;
  await employee.updateTask(second, task => { task.status = "done"; task.result = "口径已整理"; });
  await submit({ version: 1, notes: [{ ...note, comment: "统一换成季度同比" }] });
  const third = (await employee.execute("", { action: "add", kind: "todo", text: "继续做趋势图", parentTaskId: second, relation: "follow_up" })).value.id;
  const prompt = await runPrompt(third);
  assert.ok(prompt.includes("统一换成季度同比") && !prompt.includes(comment));
  assert.ok(prompt.includes("此处为第二季度") && prompt.includes("最终结论报告 · v2"));
});

test("从同链其他节点续开也能引用报告，不带入旁支步骤批注，恢复和子阶段仍限定范围", async t => {
  const { employee, store, id, submit, note, runPrompt } = await fixture(t);
  const open = async (text: string) => (await employee.execute("", { action: "add", kind: "todo", text, parentTaskId: id, relation: "follow_up" })).value.id;
  const sibling = await open("分支调查");
  await employee.updateTask(sibling, task => {
    task.status = "done";
    task.result = report;
    task.stepOutputs = [{ step: 1, label: "草稿", text: report }];
  });
  await submit({ mode: "continue", target: 0, notes: [{ ...note, comment: "旁支草稿修改" }] }, sibling);
  await submit({}, sibling);
  const next = await open("继续分析");
  const prompt = await runPrompt(next);
  assert.ok(prompt.includes(comment) && !prompt.includes("旁支草稿修改"));
  const task = (await employee.findTask(next))!;
  const first = await readRelatedReviews(store, employee.employeeId, task, { chain: [(await employee.findTask(sibling))!] });
  await submit({ version: 1, notes: [{ ...note, comment: "分支报告新意见" }] }, sibling);
  for (const replay of [false, true]) {
    const context = await readRelatedReviews(store, employee.employeeId, task, { previous: first.versions, replay });
    assert.ok(context.text.includes("分支报告新意见") && !context.text.includes("旁支草稿修改"));
  }
  const other = { ...task, chainId: "another" };
  assert.equal((await readRelatedReviews(store, employee.employeeId, other, { previous: first.versions })).text, "");
});

test("清空最后一条报告批注后不再引用，旧编辑器不能把旧批注写回来", async t => {
  const { employee, id, store, submit } = await fixture(t);
  await submit();
  const next = { ...(await employee.findTask(id))!, id: "next", parentId: id, artifactReviews: undefined };
  const first = await readRelatedReviews(store, employee.employeeId, next);
  await assert.rejects(submit({ mode: "follow_up", notes: [], version: 1 }));
  await submit({ notes: [], version: 1 });
  assert.equal((await readRelatedReviews(store, employee.employeeId, next)).text, "");
  const resumed = await readRelatedReviews(store, employee.employeeId, next, { previous: first.versions });
  assert.match(resumed.text, /批注已清空/);
  assert.ok(!resumed.text.includes(comment));
  await assert.rejects(submit({ version: 1 }), /批注已更新/);
  assert.equal((await employee.state()).tasks.length, 1);
});

test("带批注继续新任务、引用附件，检查冲突、无效选区和授权，原子保存", async t => {
  const { employee, id, submit, note, review, store } = await fixture(t);
  await assert.rejects(employee.control({ action: "annotate", id, review }), /用户界面/);
  for (const changes of [{ target: 8 }, { mode: "continue" }, { mode: "regenerate" }, { target: 1 }, { target: 1, mode: "follow_up" }, { next: "不应误开" }, { notes: [] }, { notes: [{ ...note, start: 50 }] },
    { notes: [{ ...note, quote: "伪造原文" }] }, { notes: [{ ...note, asset: 0 }] },
    { notes: [{ ...note, comment: " " }] }, { mode: "follow_up", next: "a".repeat(4001) }]) await assert.rejects(submit(changes));
  assert.equal((await employee.findTask(id))!.artifactReviews, undefined);
  const asset = { asset: 0, quote: "季度表.xlsx", comment: "增加汇总行" };
  const child = await submit({ mode: "follow_up", notes: [note, asset], next: "据此制作 PPT" });
  assert.equal(child.parentId, id);
  assert.match((await employee.findTask(child.id))!.text, /最新批注.*保留原报告[\s\S]*据此制作 PPT/);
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

test("旧报告没有合并结果时，正文、摘要和验证证据均可选中并校验", async t => {
  const { employee, id, submit } = await fixture(t);
  await employee.updateTask(id, task => {
    delete task.result;
    task.summary = "季度结论";
    task.deliverable = "完整**正文**";
    task.completion = "验证记录";
  });
  const { plain } = annotationDocument((await employee.findTask(id))!, DELIVERY, employee.employeeId);
  const notes = ["季度结论", "完整正文", "验证记录"].map(quote => ({ quote, start: plain.indexOf(quote), comment }));
  const saved = await submit({ notes });
  assert.deepEqual(saved.review.notes, notes);
});

test("同一步不同版本的选区精确定位，执行中补充保护交付，阶段引用和显式查看重读最新批注", async t => {
  const { employee, submit, id, store, chat } = await fixture(t);
  await employee.updateTask(id, task => { task.status = "running"; });
  await submit({ target: 1, mode: "continue" });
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
  for (const u of [guest, other]) await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", u.id, u.id, "unused", u.role, 0, Date.now(), 0);
  const group = await engine.groups.create(owner, { name: "批注测试群", employees: [employee.employeeId], users: [guest.id, other.id] });
  await employee.updateTask(id, task => {
    task.group = { groupId: group.id, name: group.name, requester: { kind: "user", id: guest.id, name: "u2" }, hop: 0, byOwner: false };
  });
  const act = (who: typeof owner, changes = {}) => engine.groups.controlTask(who, group.id, employee.employeeId, id, { action: "annotate", review: { ...review, ...changes } });
  await assert.rejects(act(other), /发起人/);
  await assert.rejects(act({ ...guest, role: "viewer" }));
  const saved = await act(guest);
  assert.equal(saved.id, undefined);
  assert.equal((await employee.state()).tasks.length, 1);
  const child = await act(guest, { mode: "follow_up", version: 1 });
  assert.equal((await employee.findTask(child.id))!.group?.groupId, group.id);
  const view = await engine.groups.task(guest, group.id, employee.employeeId, id);
  assert.ok(view.artifactReviews[0].notes[0].comment === comment);
});

test("引用其他任务和恢复执行时重查持久化批注，不重发旧版或混入无关分支", async t => {
  const { employee, submit, id, note, store } = await fixture(t);
  await submit();
  const task = (await employee.findTask(id))!;
  const child = { ...task, id: "new", parentId: id, artifactReviews: undefined };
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

test("图片选区绑定原图和步骤版本，防止越界、错图、伪造来源，批注文字不影响原文定位", async t => {
  const { employee, id, submit, store } = await fixture(t);
  const url = "https://example.test/design.png?a=1&b=2";
  const text = `图前 ![图 & 表](${url}) 图后\n\n\`![代码](https://example.test/ignore.png)\``;
  await employee.updateTask(id, task => {
    task.stepOutputs![0].text = text;
    task.stepOutputs![0].files = [{ name: "图表.png", mime: "image/png", size: 42, blobId: "blob-image" }];
  });
  const source = (await employee.findTask(id))!;
  const doc = annotationDocument(source, 0, employee.employeeId);
  assert.deepEqual(doc.images.map(i => [i.label, i.url]), [["图 & 表", url], ["图表.png", "/api/blobs/blob-image"]]);
  const region = { image: 0, key: doc.images[0].key, imageWidth: 80, imageHeight: 40, x: 10, y: 5, width: 70, height: 35 };
  const payload = { mode: "continue", target: 0 };
  for (const invalid of [{ x: -1 }, { y: 6 }, { image: 1 }, { image: -1 }, { width: 0 }, { width: 71 }, { x: 1.5 },
    { key: "old" }, { imageWidth: -1 }, { imageHeight: 1e20 }, { height: "10" }]) {
    await assert.rejects(submit({ ...payload, notes: [{ region: { ...region, ...invalid }, comment }] }), /图片/);
  }
  await assert.rejects(submit({ ...payload, notes: [{ region, comment, asset: 0 }] }), /不能混用/);
  const saved = await submit({ ...payload, notes: [
    { region: { ...region, url: "file:///not-part-of-the-report" }, comment: "去掉图例", quote: "伪造图片" },
    { start: doc.plain.indexOf("图后"), quote: "图后", comment: "增加说明" },
  ] });
  assert.deepEqual(saved.review.notes[0], { region, quote: "图 & 表", start: 0, comment: "去掉图例" });
  const task = (await employee.findTask(id))!;
  const inspected = await inspectTaskContext(store, task, { section: "step_output", step: 1 });
  assert.ok(inspected.text.includes("去掉图例") && inspected.text.includes("增加说明") && inspected.text.includes(url));
  task.stepOutputs![0].text = text.replace("design.png", "changed.png");
  assert.match(annotationContext(task), /原图已变化/);
});

test("同链任务按最新批注重读图片真实像素，支持存档、内嵌和附件，旧版和无权访问的引用不可用", async t => {
  const { employee, engine, store, chat, id, submit, runPrompt } = await fixture(t);
  const data = await sharp({ create: { width: 100, height: 60, channels: 3, background: "#ff0000" } })
    .composite([{ input: { create: { width: 30, height: 15, channels: 3, background: "#1234ab" } }, left: 50, top: 20 }]).png().toBuffer();
  const blobId = await store.blob("image/png", data), denied = await store.blob("image/png", data);
  await store.grantBlob(blobId, chat.id);
  const url = store.files.url(await store.files.write(chat, "evidence.png", data));
  const inline = "data:image/png;base64," + data.toString("base64");
  // EXIF 6 displays a stored 60×100 photo rotated clockwise to 100×60.
  const rotated = await sharp(data).rotate(270).withMetadata({ orientation: 6 }).jpeg({ quality: 100 }).toBuffer();
  const portrait = store.files.url(await store.files.write(chat, "portrait.jpg", rotated));
  await employee.updateTask(id, task => {
    task.result = `![存档](${url})\n\n![内嵌](${inline})\n\n![外链](https://example.test/x.png)\n\n![未授权](/api/blobs/${denied})`;
    delete task.deliverable;
    task.deliverableFiles = [
      { name: "chart.png", mime: "image/png", size: data.length, blobId },
      { name: "portrait.jpg", mime: "image/jpeg", size: rotated.length, url: portrait },
    ];
  });
  const doc = annotationDocument((await employee.findTask(id))!, DELIVERY, employee.employeeId);
  assert.equal(doc.images.length, 6);
  const crop = { x: 50, y: 20, width: 30, height: 15 };
  const notes = doc.images.map((img, image) => ({
    region: { key: img.key, image, imageWidth: 100, imageHeight: 60, ...crop }, comment: "把这个蓝色区块改成绿色",
  }));
  const child = await submit({ mode: "follow_up", notes });
  const prompt = await runPrompt(child.id);
  assert.ok(prompt.includes("把这个蓝色区块改成绿色") && prompt.includes("-1:1:1"));
  assert.ok(!annotationContext((await employee.findTask(id))!).includes("base64,"));
  const cfg = await engine.config(), model = await engine.catalog.resolve(cfg, "fixture/model");
  const childTask = (await employee.findTask(child.id))!;
  const tools = await Tools.create(engine, await store.session(childTask.workSession!), cfg, new AbortController().signal, () => {});
  const inspect = (region: string) => tools.execute({ id: "crop", name: "employee_task_inspect",
    arguments: { taskId: id, section: "annotations", region } }, model);
  try {
    for (const ref of ["-1:1:1", "-1:1:2", "-1:1:5"]) {
      const out = await inspect(ref);
      assert.deepEqual(out.value.crop, crop);
      const file = await store.readArchiveFile(out.images![0]);
      const { data: pixels, info } = await sharp(file!.data).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      assert.deepEqual([info.width, info.height], [30, 15]);
      assert.ok(pixels.every((v, i) => v === [18, 52, 171][i % 3]));
    }
    const photo = await inspect("-1:1:6");
    const part = await store.readArchiveFile(photo.images![0]);
    const center = await sharp(part!.data).extract({ left: 10, top: 4, width: 1, height: 1 }).raw().toBuffer();
    assert.ok(center[2] > 140 && center[0] < 50, "框选方向应与浏览器显示的照片一致");
    await assert.rejects(inspect("-1:1:3"), /存档图片/);
    await assert.rejects(inspect("-1:1:4"), /无权访问/);
    await submit({ version: 1, notes: [{ ...notes[0], region: { ...notes[0].region, imageWidth: 101 } }] });
    await assert.rejects(inspect("-1:1:1"), /已变化/);
    await assert.rejects(inspect("-1:2:1"), /尺寸已变化/);
  } finally { await tools.close(); }
});
