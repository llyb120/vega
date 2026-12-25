import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { conversationArtifacts } from "../server/core/conversation-artifacts";
import { Store } from "../server/core/store";

async function setup(t: TestContext) {
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  const add = async (id: string, n: number, fields: Record<string, unknown> = {}, bot = "bot") => {
    const data = { id, text: id, continuousDelivery: true, chainId: "line", chainSeq: n, status: "done", owner: { token: "owner" },
      result: "private body " + id, createdAt: n, ...fields };
    await store.putEmployeeTask(bot, id, false, n, JSON.stringify(data));
  };
  return { store, add, index: (id: string) => conversationArtifacts(store, "bot", id) };
}
const link = (parentId: string) => ({ parentId, edgeKind: "follow_up" });

test("the stage index follows storage beyond the loaded page, with publication provenance and lazy bodies", async t => {
  const { add, index } = await setup(t);
  const file = { name: "v.csv", blobId: "same", size: 30, path: "/private/path" };
  await add("start", 1, { deliverableFiles: [file, file], preview: { url: "/preview/p", title: "网页" },
    stepOutputs: [{ step: 3, label: "检索", text: "private body", session: "internal", files: [file] }],
    attachments: { files: [{ name: "input.zip" }] } });
  let previous = "start";
  for (let n = 2; n < 30; n++) {
    await add(String(n), n, link(previous));
    previous = String(n);
  }
  await add("end", 30, { ...link(previous), deliveryQuality: "partial", deliverableFiles: [file] });
  const all = (await index("15"))!;
  assert.deepEqual(await index("end"), all);
  assert.equal(all.stages.length, 30);
  const first = all.stages[0], last = all.stages.at(-1)!;
  assert.equal(first.files.length, 1);
  assert.equal(first.preview?.url, "/preview/p");
  assert.deepEqual([first.steps[0].step, first.steps[0].label, first.steps[0].body], [3, "检索", true]);
  assert.equal(first.steps[0].files[0].blobId, last.files[0].blobId);
  assert.equal(last.partial, true);
  assert.ok(all.stages.every(s => s.report));
  assert.doesNotMatch(JSON.stringify(all), /private body|internal|input.zip|private\/path|token/);
});

test("a fork offers directions at the common stage and never mixes siblings, draft reports or other scopes", async t => {
  const { add, index } = await setup(t);
  await add("start", 1);
  await add("left", 2, link("start"));
  await add("right", 3, { ...link("start"), edgeKind: "fork", status: "waiting", stepOutputs: [
    { label: "草图", step: 2, preview: { url: "/preview/sketch" } }], deliverableFiles: [{ blobId: "draft" }] });
  await add("group", 4, { ...link("start"), group: { groupId: "g" } });
  await add("other", 5, { ...link("start"), owner: { token: "else" } });
  await add("scheduled", 6, { ...link("start"), scheduleTemplateId: "tpl" });
  await add("foreign", 7, link("start"), "other-bot");
  const split = (await index("start"))!;
  assert.deepEqual(split.stages.map(s => s.id), ["start"]);
  assert.deepEqual(split.choices.map(s => s.id), ["left", "right"]);
  assert.deepEqual((await index("left"))!.stages.map(s => s.id), ["start", "left"]);
  const right = (await index("right"))!;
  assert.deepEqual(right.stages.map(s => s.id), ["start", "right"]);
  assert.equal(right.stages[1].report, false);
  assert.equal(right.stages[1].files.length, 0);
  assert.equal(right.stages[1].steps[0].preview?.url, "/preview/sketch");
  for (const id of ["foreign", "group", "scheduled", "missing"]) assert.equal(await index(id), undefined);
});

test("missing ancestors and cycles stop at the known boundary without changing stage numbers", async t => {
  const { add, index } = await setup(t);
  await add("tail", 8, link("missing"));
  const tail = (await index("tail"))!;
  assert.equal(tail.incomplete, true);
  assert.equal(tail.stages[0].number, 8);
  await add("a", 9, link("b"));
  await add("b", 10, link("a"));
  const cycle = (await index("b"))!;
  assert.ok(cycle.incomplete);
  assert.deepEqual(cycle.stages.map(s => s.id), ["a", "b"]);
});

test("stage scope is opaque and old output with missing frame is not guessed",async t=>{
 const {add,index}=await setup(t);
 await add("x",1,{cycleBoundaryAt:100,stepOutputs:[
   {step:1,label:"报告",explicitLabel:true,text:"旧稿",session:"private-session"},
   {step:1,label:"报告",explicitLabel:true,text:"修订",revisionFamily:"known-family"},
   {step:1,label:"报告",explicitLabel:true,text:"旧稿2",session:"private-session",cycleBoundaryAt:30},
 ]});
 const stage=(await index("x"))!.stages[0];
 assert.equal(stage.steps[0].legacyRevisionScope,undefined);
 assert.equal(stage.steps[1].revisionFamily,"known-family");
 assert.match(stage.steps[2].legacyRevisionScope||"",/^[0-9a-f]{64}$/);
 assert.equal(stage.steps[1].bodyChars,2);
 assert.doesNotMatch(JSON.stringify(stage),/private-session|旧稿|修订/);
});
