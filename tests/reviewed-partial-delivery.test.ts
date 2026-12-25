import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Engine } from "../server/core/engine";
import { REVIEW_MEMORY_KIND, Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { DeliveryReview } from "../server/core/delivery-review";
import { completionSummary, employeeTools, checkArgs, toInternal } from "../server/core/public-tools";
import { PARTIAL_OFFER_KIND, UNVERIFIED_DRAFT_KIND, type ReviewedPartial, type UnverifiedDraftOffer } from "../server/core/partial-delivery";
import { loadRevisionBase,readDeliveryVersion,restoreRevisionMaterial } from "../server/core/delivery-versions";
import { Redactor } from "../server/core/util";

const retained = "第一份样本中有 7 个可用项目。";
const omit = "核实第二份样本数量";
const caveat = "第二份样本未验证。";
const actor = {source:"ui_control" as const,actorId:"owner"};
const context = "独立核对两份样本；第一份以原始记录为准。";
async function fixture(partial = true, asyncCoordinator = true) {
  const dir = await mkdtemp(join(tmpdir(),"vega-partial-review-"));
  const store = await Store.open(join(dir,"test.sqlite"));
  await store.put("models.dev",{at:Date.now(),data:{}});
  const engine = await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed = true;
  await store.put("config",{model:"p/t",scenes:{lightweight:["p/t"],coding:["p/t"],computer:["p/t"]},
    provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{t:{limit:{context:128000,output:8192}}}}}});
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
  const employeeId=(await engine.employee.create({name:"审核版"}, "owner")).id;
  const emp=await engine.employee.for(employeeId);
  await emp.updateProfile(p => { p.deliveryReviewEnabled = true; });
  const chat=await emp.chat("owner");
  const id=(await emp.execute("",{action:"add",kind:"todo",text:context})).value.id;
  const session=await store.newSession({taskId:id,employeeId,ownerId:"owner",asyncCoordinator});
  await emp.update(s=>{
    const task=emp.task(s,id); task.status="running"; task.workSession=session.id;
    if(partial) {
      task.plan=[{content:"检查第一份样本",status:"completed"},{content:omit,status:"cancelled"}];
      task.planRevision=task.revision || 0;
    }
  });
  emp.busy.set(id,{session:session.id,computer:false});
  const row=await store.append(session.id,{role:"tool",name:"read",text:retained});
  const ref=(await store.append(session.id,{role:"assistant",model:"p/t",text:retained+"\n\n"+caveat})).seq!;
  const submit = (review?: DeliveryReview, files: {name:string;data:Buffer}[] = [], summary = retained, overrides: Record<string,unknown> = {}) => emp.execute(id,{
    action:"complete", text:"原始回执 main#"+row.seq, summary, deliverableRef:[ref], caveats:[caveat],
    ...(partial && {outlineReview:[{requirement:omit,status:"unmet",evidence:"未取得访问权限，限制已披露"}]}),
    ...overrides,
  },undefined,undefined,files,undefined,review?{deliveryReview:review}:undefined);
  let asks:any[]=[];
  const reviewer=(respond:(input:any)=>string)=>new DeliveryReview(store,session,new AbortController().signal,
    async raw=>{const input=JSON.parse(raw); asks.push(input); return respond(input);},new Redactor());
  const allow=reviewer(input=>JSON.stringify({passed:true,basis:"receipts",refs:input.receipts.filter((r:any)=>r.ok).map((r:any)=>r.ref),missing:[]}));
  const task=async()=> (await emp.findTask(id))!;
  const control=(a:any,who=actor)=>emp.control({id,...a},undefined,true,undefined,who);
  const cleanup=async()=>{emp.busy.delete(id);await engine.close(); await store.close();await rm(dir,{recursive:true,force:true});};
  return {store,engine,emp,task,control,cleanup,session,id,employeeId,chat,asks,reviewer,submit,allow,ref};
}
test("partial confirmation freezes, accepts exactly once, preserves body plus attachment, and never invokes a provider on click", async t=>{
  const f=await fixture(); t.after(f.cleanup);
  const summary = completionSummary({ summary: retained, nextAction: "第二份样本可用后再补充核查。" })!;
  const proposal=await f.submit(f.allow,[{name:"retained.txt",data:Buffer.from(retained)}],summary);
  assert.equal(proposal.value.status,"approval");
  assert.equal(f.asks.length,1);
  assert.equal(f.asks[0].prospectivePartial,true);
  assert.deepEqual(f.asks[0].waived,[omit]);
  assert.deepEqual(f.asks[0].proposal.caveats,[caveat,"未完成："+omit]);
  const pending=await f.task(), version=pending.partialOfferVersion;
  assert(version);
  const saved=(await f.store.object<ReviewedPartial>(PARTIAL_OFFER_KIND,pending.id))!;
  assert.equal(saved.version,version);
  assert.equal(saved.summary, summary);
  assert.equal(f.asks[0].proposal.summary, summary);
  const details=await f.emp.taskDetail(f.id);
  assert.equal(details?.partialReport.version,version);
  assert.deepEqual(details?.partialReport.caveats,[caveat,"未完成："+omit]);
  assert.match(details?.partialReport.text,/7 个/);
  f.emp.busy.delete(f.id); // The worker ended before the user saw the attention card.
  await assert.rejects(f.control({action:"approve",approved:true}),/指定的已复核版本/);
  await assert.rejects(f.control({action:"accept_partial",text:version+"bad"}),/过期/);
  await assert.rejects(f.control({action:"accept_partial",text:version},{...actor,actorId:"not-owner"}),/发起人/);
  await assert.rejects(f.control({action:"accept_partial",text:version},{source:"model_chat",actorId:"owner"} as any),/发起人/);
  f.emp.busy.delete(f.id); // A fresh control after the worker ended: only the durable snapshot remains.
  assert.equal((await f.control({action:"accept_partial",text:version})).status,"done");
  assert.equal((await f.control({action:"accept_partial",text:version})).duplicate,true);
  const done=await f.task();
  assert.equal(f.asks.length,1); assert.equal(done.status,"done");
  assert.equal(done.deliveryQuality,"partial");assert.equal(done.summary,summary);
  assert.match(done.deliverable,/7 个/);assert.deepEqual(done.caveats,[caveat,"未完成："+omit]);
  assert.equal(done.deliverableFiles[0].name,"retained.txt");
  const final=(await f.store.messages(f.chat.id)).filter(m=>m.deliveryQuality==="partial");
  assert.equal(done.deliveryVersions?.length, 1);
  assert.equal(done.deliveryVersions?.[0].status, "accepted");
  assert.equal(final[0].deliveryVersion?.id, pending.deliveryVersions?.[0].id);
  assert.notEqual(final[0].deliveryVersion?.id, version);
  assert.equal(final.length,1);assert.equal(final[0].files?.[0].name,"retained.txt");
  assert(final[0].text?.includes(summary));
  assert.equal(await f.store.object(PARTIAL_OFFER_KIND,f.id),undefined);
});
for (const change of ["proof","execution","body","group-route"] as const) test("reject a stale or misrouted partial version: "+change,async t=>{
  const f=await fixture();t.after(f.cleanup);
  await f.submit(f.allow);
  const version=(await f.task()).partialOfferVersion;
  assert(version);
  if(change==="proof") await f.store.append(f.session.id,{role:"tool",name:"read",text:"起初的 7 项后来已变更"});
  if(change==="body") await f.store.clearSessionHistory(f.session.id);
  if(change==="execution") await f.emp.update(s=>{f.emp.task(s,f.id).execution={localAgent:true,clientId:"different"} as any;});
  if(change==="group-route") await f.emp.update(s=>{f.emp.task(s,f.id).group={groupId:"other",requester:{kind:"user",id:"owner",name:"Owner"},byOwner:true,hop:0,name:"other"};});
  await assert.rejects(f.control({action:"accept_partial",text:version}),/过期|原群聊/);
  assert.equal((await f.task()).status,"approval");assert.equal(f.asks.length,1);
});
test("invalid prospective verdict never creates a confirmable card; keep exact earlier draft with a safe reason",async t=>{
  const f=await fixture(); t.after(f.cleanup);
  const bad=f.reviewer(()=>JSON.stringify({passed:true,basis:"receipts",refs:["main#999999"],missing:[]}));
  const result=await f.submit(bad);
  assert.equal(result.value.code,"delivery_review_unavailable");
  assert.match(result.value.missing[0],/无效的回执编号/);
  const detail=await f.emp.taskDetail(f.id);
  assert.equal(detail?.status,"waiting");assert.equal(detail.partialOfferVersion,undefined);
  assert.equal(detail.partialReport.kind,"draft");
  assert.match(detail.partialReport.text,/7 个/);
  f.emp.busy.delete(f.id);
  await f.control({action:"answer",text:"重试复核"});
  const resumed=await f.emp.taskDetail(f.id);
  assert.equal(resumed?.status,"queued");
  assert.match(resumed?.partialReport.text,/7 个/);
  assert.equal(f.asks.length,1);
});
test("technical failure doesn't erase an earlier independently reviewed same-frame excerpt", async t=>{
  const f=await fixture(false); t.after(f.cleanup);
  const first=f.reviewer(input=> {
    const ref=input.receipts.find((p:any)=>p.ok).ref;
    return JSON.stringify({passed:false,basis:"receipts",refs:[ref],missing:[omit],
      interim:{facts:[{text:retained,refs:[ref]}],limits:[{index:1,text:caveat}]}});
  });
  await f.submit(first);
  const stage=(await f.task()).interimDelivery;
  assert(stage);
  const invalid=f.reviewer(()=>"not JSON / raw secret not shown");
  await f.submit(invalid);
  const detail=await f.emp.taskDetail(f.id);
  assert.equal(detail?.status,"waiting");assert.equal(detail.interimDelivery?.version,stage.version);
  assert.equal(detail.interimDelivery?.retainedAfterFailure,true);
  assert.equal(detail.interimDelivery?.previewOnly,true);
  assert.match(detail.waiting,/可读取的 JSON 判定/);
  assert(!detail.waiting.includes("raw secret"));
  await assert.rejects(f.control({action:"accept_interim",text:stage.version}));
  assert.equal(detail.partialReport.kind,"draft");
  await f.store.append(f.session.id,{role:"tool",name:"read",text:"previous fact replaced"});
  assert.equal((await f.emp.taskDetail(f.id))?.interimDelivery,undefined);
});
test("unverified old cards on a frozen new scheduler cannot deliver; frozen legacy remains unchanged",async t=>{
  for(const modern of [true,false]){
    const f=await fixture(true,modern); t.after(f.cleanup);
    await f.submit();
    f.emp.busy.delete(f.id);
    const before=await f.task();
    assert.equal(before.status,"approval");assert.equal(before.partialOfferVersion,undefined);
    if(modern){
      assert.equal((await f.emp.taskDetail(f.id))?.partialReviewRequired,true);
      await assert.rejects(f.control({action:"approve",approved:true}),/尚未独立复核/);
      assert.equal((await f.task()).status,"approval");
    } else {
      await f.control({action:"approve",approved:true});
      assert.equal((await f.task()).status,"queued");
      assert.ok((await f.task()).approvedPartial);
    }
  }
});

test("review pause stages a fenced unverified draft that an authorized UI user can deliver once with unverified caveat and no memory promotion", async t => {
  const f = await fixture(false); t.after(f.cleanup);
  const bad = f.reviewer(() => "not JSON / raw secret not shown");
  await f.emp.execute(f.id, { action: "memory_propose", claim: "未复核草稿不得自动沉淀记忆", memoryKind: "environment", evidence: retained },
    undefined, undefined, [], undefined, { deliveryReview: bad });
  assert.ok(await f.store.object(REVIEW_MEMORY_KIND, f.session.id));
  const summary = completionSummary({ summary: retained, nextAction: "第二份样本可用后再补充核查。" })!;
  const paused = await f.submit(bad, [{ name: "draft.txt", data: Buffer.from(retained) }], summary);
  assert.equal(paused.value.code, "delivery_review_unavailable");
  const held = await f.task();
  const version = held.unverifiedDraftVersion;
  assert.equal(held.status, "waiting");
  assert(version && version.startsWith("draft-"));
  const saved = (await f.store.object<UnverifiedDraftOffer>(UNVERIFIED_DRAFT_KIND, f.id))!;
  assert.equal(saved.version, version);
  assert.equal(saved.summary, summary);
  const detail = await f.emp.taskDetail(f.id);
  assert.equal(detail?.partialReport.kind, "draft");
  assert.equal(detail?.partialReport.unverifiedVersion, version);
  assert.match(detail?.partialReport.text, /7 个/);
  assert.equal(detail?.partialReport.files?.[0]?.name, "draft.txt");
  assert(detail?.partialReport.caveats?.some((c: string) => /未经独立复核/.test(c)));

  f.emp.busy.delete(f.id);
  // Unauthorized, non-UI, wrong version, or plain text reply must never deliver the unverified draft.
  await assert.rejects(f.control({ action: "accept_unverified_draft", text: version + "bad" }), /过期/);
  await assert.rejects(f.control({ action: "accept_unverified_draft", text: version }, { ...actor, actorId: "other-user" }), /发起人/);
  await assert.rejects(f.control({ action: "accept_unverified_draft", text: version }, { source: "model_chat", actorId: "owner" } as any), /发起人/);
  const delivered = await f.control({ action: "accept_unverified_draft", text: version });
  assert.equal(delivered.status, "done");
  assert.equal(delivered.deliveryQuality, "partial");
  // Idempotent duplicate click returns duplicate without re-running anything.
  assert.equal((await f.control({ action: "accept_unverified_draft", text: version })).duplicate, true);
  assert.equal(f.asks.length, 1);

  const done = await f.task();
  assert.equal(done.status, "done");
  assert.equal(done.deliveryQuality, "partial");
  assert.equal(done.unverifiedDraftVersion, undefined);
  assert.equal(done.acceptedUnverifiedDraft, version);
  assert.equal(done.summary, summary);
  assert.match(done.deliverable, /7 个/);
  assert.equal(done.deliverableFiles?.[0]?.name, "draft.txt");
  assert(done.caveats?.some((c: string) => /未经独立复核/.test(c)));
  assert.equal(await f.store.object(UNVERIFIED_DRAFT_KIND, f.id), undefined);
  assert.equal(await f.store.object(REVIEW_MEMORY_KIND, f.session.id), undefined);
  assert.equal((await f.emp.state()).memories.length, 0);
  const chatDeliveries = (await f.store.messages(f.chat.id)).filter(m => m.deliveryQuality === "partial");
  assert.equal(done.deliveryVersions?.length, 1);
  assert.equal(done.deliveryVersions?.[0].status, "unverified");
  assert.equal(chatDeliveries[0].deliveryVersion?.id, held.deliveryVersions?.[0].id);
  assert.notEqual(chatDeliveries[0].deliveryVersion?.id, version);
  assert.equal(chatDeliveries.length, 1);
  assert(chatDeliveries[0].text?.includes(summary));
  assert.equal(chatDeliveries[0].files?.[0]?.name, "draft.txt");
});

for (const change of ["proof", "execution", "body", "group-route"] as const) {
  test("reject stale or misrouted unverified draft: " + change, async t => {
    const f = await fixture(false); t.after(f.cleanup);
    await f.submit(f.reviewer(() => "not json"));
    const version = (await f.task()).unverifiedDraftVersion!;
    assert(version);
    f.emp.busy.delete(f.id);
    if (change === "proof") await f.store.append(f.session.id, { role: "tool", name: "read", text: "新观测覆盖旧事实" });
    if (change === "body") await f.store.clearSessionHistory(f.session.id);
    if (change === "execution") await f.emp.update(s => { f.emp.task(s, f.id).execution = { localAgent: true, clientId: "other" } as any; });
    if (change === "group-route") await f.emp.update(s => { f.emp.task(s, f.id).group = { groupId: "other", requester: { kind: "user", id: "owner", name: "Owner" }, byOwner: true, hop: 0, name: "other" }; });
    await assert.rejects(f.control({ action: "accept_unverified_draft", text: version }), /过期|原群聊/);
    if (change !== "group-route") {
      assert.equal((await f.emp.taskDetail(f.id))?.partialReport?.unverifiedVersion, undefined);
    }
    assert.equal((await f.task()).status, "waiting");
  });
}

test("retrying or supplementing a held review cleans up the unverified draft offer, and blocked tasks never stage one", async t => {
  const f = await fixture(false); t.after(f.cleanup);
  await f.submit(f.reviewer(() => "not json"));
  const version = (await f.task()).unverifiedDraftVersion!;
  assert(version);
  f.emp.busy.delete(f.id);
  await f.control({ action: "answer", text: "重试复核" });
  assert.equal((await f.task()).unverifiedDraftVersion, undefined);
  assert.equal(await f.store.object(UNVERIFIED_DRAFT_KIND, f.id), undefined);
  await assert.rejects(f.control({ action: "accept_unverified_draft", text: version }), /过期/);

  // Blocked high-risk actions must not stage an unverified draft offer.
  const f2 = await fixture(false); t.after(f2.cleanup);
  await f2.emp.update(s => { (f2.emp.task(s, f2.id) as any).blockedActions = { push: { at: Date.now() } }; });
  await f2.submit(f2.reviewer(() => "not json"));
  assert.equal((await f2.task()).status, "waiting");
  assert.equal((await f2.task()).unverifiedDraftVersion, undefined);
  assert.equal(await f2.store.object(UNVERIFIED_DRAFT_KIND, f2.id), undefined);
});

test("adjacent retries reuse a version, edited files get a new reply, rollback to A remains a third draft", async t => {
  const f = await fixture(false);
  t.after(f.cleanup);
  const reject = f.reviewer(input => JSON.stringify({ passed: false, basis: "receipts",
    refs: [input.receipts.find((p: any) => p.ok).ref], missing: [omit] }));
  const submit = (value: string) => f.submit(reject, [{ name: "草稿.md", data: Buffer.from(value) }]);
  const one = "表格第一版", two = "表格第二版";
  await submit(one);
  await submit(one);
  assert.equal((await f.task()).deliveryVersions?.length, 1);
  await submit(two);
  await f.store.append(f.session.id, { role: "tool", name: "read", text: "继续补证，确认原表" });
  await submit(one);
  const versions = (await f.task()).deliveryVersions!;
  assert.deepEqual(versions.map(v => v.number), [1, 2, 3]);
  assert.equal(new Set(versions.map(v => v.id)).size, 3);
  assert(!JSON.stringify(versions).includes(one));
  const messages = (await f.store.messages(f.chat.id)).filter(m => m.deliveryVersion);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].deliveryVersion?.id, versions[2].id);
  assert.deepEqual(messages[0].deliveryVersionHistory?.map(v => v.id), versions.map(v => v.id));
  assert(messages.every(m => m.topicTaskId === f.id && !m.delivery && !m.files && !JSON.stringify(m).includes("表格第")));
  assert.equal(messages[0].deliveryVersionHistory?.[0].number, 1);
  assert.equal(messages[0].deliveryVersionHistory?.[1].number, 2);
  assert.match(messages[0].text!, /修订稿/);
  assert.equal(await f.emp.deliveryVersion(f.id, "unknown"), undefined);
  for (const [i, v] of versions.entries()) {
    const detail = await f.emp.deliveryVersion(f.id, v.id);
    assert(detail && !detail.download && detail.text.includes(i === 1 ? two : one));
    assert.deepEqual(detail.files, [{ name: "草稿.md", size: Buffer.byteLength(one) }]);
    assert(!JSON.stringify(detail).includes("blob-"));
    const file = await f.emp.deliveryVersion(f.id, v.id, "0");
    assert.equal(file?.download?.source.size, Buffer.byteLength(one));
    assert.equal(await f.emp.deliveryVersion(f.id, v.id, "-1"), undefined);
  }
  const blobs = await f.store.all("SELECT id FROM blobs");
  assert.equal(blobs.length, 3);
  const { removeDeliveryVersions } = await import("../server/core/delivery-versions");
  await assert.rejects(f.store.transaction(async () => {
    await removeDeliveryVersions(f.store, await f.task());
    throw Error("rollback");
  }), /rollback/);
  assert((await f.emp.deliveryVersion(f.id, versions[0].id, "0"))?.download);
  f.emp.busy.delete(f.id);
  await f.control({action: "stop"});
  await f.control({action: "remove"});
  assert.deepEqual(await f.store.all("SELECT id FROM blobs"), []);
  for (const v of versions) assert.equal(await f.store.object("delivery-version", v.id), undefined);
});

test("a stale delivery proposal cannot republish a retired source even on reviewer outage", async t => {
  const f = await fixture(false);
  t.after(f.cleanup);
  const review = { assertActive() {}, files() { return []; }, async check() {
    await f.store.save("retired-session-context", f.session.id, { generation: "withdrawn", ids: [], sources: [f.ref] });
    return { passed: false, unavailable: true, missing: ["复核超时"] };
  }} as unknown as DeliveryReview;
  await f.submit(review, [{ name: "secret.txt", data: Buffer.from("withdrawn") }]);
  const task = await f.task();
  assert(!task.deliveryVersions && !task.unverifiedReport && !task.unverifiedDraftVersion);
  assert.deepEqual(await f.store.all("SELECT id FROM blobs"), []);
  assert.equal((await f.store.messages(f.chat.id)).filter(m => m.deliveryVersion).length, 0);
});

test("answering a clarification preserves early constraints and the entire answer but not host retry reminders", async t => {
  const f = await fixture(false);
  t.after(f.cleanup);
  const { addReviewReminder } = await import("../server/core/delivery-review");
  const earlier = "\n用户补充：仅限只读，不得发布";
  const response = "补充内容".repeat(2100) + "末尾约束仍须保留";
  await f.emp.update(s => {
    const task = f.emp.task(s, f.id);
    task.status = "waiting";
    task.waiting = "需要哪些条件？";
    task.answer = earlier;
    addReviewReminder(task, "宿主重试提示");
  });
  f.emp.busy.delete(f.id);
  await f.control({ action: "answer", text: response });
  const answer = (await f.task()).answer!;
  assert(answer.startsWith(earlier));
  assert(answer.endsWith(response));
  assert(!answer.includes("宿主重试提示"));
});

for (const action of ["accept_partial", "accept_unverified_draft"] as const) {
  for (const authorized of ["owner", "requester"]) test("group final delivery is versioned and actor-scoped: " + action + " / " + authorized, async t => {
    const reviewed = action === "accept_partial";
    const f = await fixture(reviewed); t.after(f.cleanup);
    const actor = (id: string) => ({ id, role: id === "reader" ? "viewer" : "operator" });
    for (const id of ["requester", "writer", "reader"])
      await f.store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", id, id, "unused", actor(id).role, 0, Date.now(), 0);
    const group = await f.engine.groups.create(actor("owner"), { name: "origin", users: ["requester", "writer", "reader"] });
    const other = await f.engine.groups.create(actor("owner"), { name: "other", users: ["requester", "writer", "reader"] });
    for (const g of [group, other]) await f.engine.groups.addEmployee(actor("owner"), g.id, f.employeeId);
    await f.emp.update(s => { f.emp.task(s, f.id).group = { groupId: group.id, name: group.name, hop: 0,
      requester: { kind: "user", id: "requester", name: "requester" }, byOwner: false }; });
    await f.submit(reviewed ? f.allow : f.reviewer(() => "invalid verdict"));
    f.emp.busy.delete(f.id);
    const pending = await f.task(), version = reviewed ? pending.partialOfferVersion : pending.unverifiedDraftVersion;
    assert.ok(version);
    const control = (id: string, text = version, groupId = group.id) =>
      f.engine.groups.controlTask(actor(id), groupId, f.employeeId, f.id, { action, text });
    await assert.rejects(control("writer"), { statusCode: 403 });
    await assert.rejects(control("reader"), { statusCode: 403 });
    await assert.rejects(control(authorized, version, other.id), { statusCode: 404 });
    await assert.rejects(control(authorized, version + "-wrong"), /过期/);
    assert.equal((await f.task()).status, pending.status);
    assert.equal((await control(authorized)).status, "done");
    assert.equal((await control(authorized)).duplicate, true);
    assert.equal((await f.task()).deliveryQuality, "partial");
  });
}

test("evidence-only retries keep the original public draft and each actual revision gets one message", async t => {
  const f = await fixture(false);
  t.after(f.cleanup);
  const reject = f.reviewer(input => JSON.stringify({ passed: false, basis: "receipts", refs: [input.receipts[0].ref],
    missing: ["还差第二页"] }));
  await f.submit(reject, [], "最初的摘要");
  const first = (await f.task()).deliveryVersions![0];
  const retry = (ref: number, summary: string) => f.emp.execute(f.id, {
    action: "complete", text: "更新核对记录", summary, deliverableRef: [ref], caveats: ["第二页有待核查。"],
  }, undefined, undefined, [], undefined, { deliveryReview: reject });
  await f.store.append(f.session.id, { role: "tool", name: "read", text: "补充页码" });
  await retry(f.ref, "对第一版摘要的改写");
  assert.equal((await f.task()).deliveryVersions!.length, 1);
  const original = await f.emp.deliveryVersion(f.id, first.id);
  assert(original && !original.download && original.text.includes("最初的摘要"));
  assert(!original.text.includes("改写"));
  await f.store.append(f.session.id, { role: "tool", name: "read", text: "新的统计" });
  const revised = await f.store.append(f.session.id, { role: "assistant", model: "p/t", text: "已修正第一份样本，实际有 8 个项目。" });
  await retry(revised.seq!, "修订后的摘要");
  const drafts = (await f.task()).deliveryVersions!;
  assert.deepEqual(drafts.map(v => v.number), [1, 2]);
  const messages = (await f.store.messages(f.chat.id)).filter(m => m.deliveryVersion);
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].deliveryVersionHistory?.map(v => v.id), drafts.map(v => v.id));
});

test("audit directs optional prose corrections and mandatory observation gaps separately, without disclosing quotes", async t => {
  const f = await fixture(false);
  t.after(f.cleanup);
  const extra = "额外的推断成立";
  const review = f.reviewer(() => JSON.stringify({ passed:false, basis:"receipts", refs:[],
    missing:["推断缺少依据", "第二份样本仍缺实测"],
    repairs:[{ index:1, quote:extra }, { index:2, quote:"没有出现在报告里的文字" }] }));
  const result = await f.submit(review, [], retained + extra);
  assert.equal(result.value.code, "delivery_evidence_missing");
  assert.match(result.value.next, /第 1 项涉及额外断言/);
  assert.match(result.value.next, /先查已有原始结果/);
  assert.doesNotMatch(result.value.next, /第 2 项|额外的推断成立|没有出现在报告里的文字/);
  assert.equal((await f.task()).status,"running");
  assert.equal(f.asks.length,1);
});

test("unrelated fresh reads cannot reset the same unresolved issue forever", async t => {
  const f = await fixture(false);
  t.after(f.cleanup);
  const review = f.reviewer(input => JSON.stringify({ passed: false, basis: "receipts", refs: [input.receipts[0].ref],
    missing: ["还缺目标页面的实测回执 " + input.receipts[0].ref] }));
  for (let i = 0; i < 3; i++) {
    await f.store.append(f.session.id, { role: "tool", name: "read", text: "另一项记录 " + i });
    await f.submit(review, [], "更新摘要 " + i);
    assert.equal((await f.task()).status, i === 2 ? "review_paused" : "running");
  }
  assert.equal(f.asks.length, 3);
  const task = await f.task();
  assert.equal(task.deliveryVersions?.length, 1);
  assert(!task.approvedPartial);
  assert.match(task.waiting!, /无需回复/);
  f.emp.busy.delete(f.id);
  await f.control({ action:"resume", text:"新线索在附件里，请重新检查" });
  const resumed = await f.task();
  assert.equal(resumed.status,"queued");
  assert.match(resumed.answer!,/新线索/);
  assert(!resumed.reviewHold && !resumed.approvedPartial && !resumed.deliverable);
});

test("clarifications remain answerable alongside an evidence hold and the reply cannot waive it", async t => {
  const f = await fixture(false);
  t.after(f.cleanup);
  const report = "这里是需要核实的原始结果。\n## 四、待澄清清单\n\n**A（必须拍板）旧选项放在哪里？** 原文解释。\n\n" +
    "**B（范围确认）哪些界面要同步？** 可能的选择。\n\n下一段普通说明。";
  const body = await f.store.append(f.session.id, { role: "assistant", model: "p/t", text: report });
  const review = f.reviewer(() => JSON.stringify({ passed: false, basis: "receipts", refs: [], missing: ["还缺一张图"] }));
  for (let i = 0; i < 3; i++) await f.emp.execute(f.id, {
    action: "complete", text: "检查了样本", summary: "待核实", deliverableRef: [body.seq],
  }, undefined, undefined, [], undefined, { deliveryReview: review });
  const held = await f.task();
  assert.equal(held.status, "waiting");
  assert.match(held.waiting!, /优先确认 A/);
  assert(!held.waitingAssist?.quickActions, "ask for the actual decisions only");
  assert.match(held.waiting!, /还缺一张图/);
  assert(!held.waiting!.includes("原文解释"));
  assert.deepEqual(held.waitingAssist?.fields?.map(x => x.key), ["question-A", "question-B"]);
  const notices = (await f.store.messages(f.chat.id)).filter(m => m.deliveryVersion);
  assert.equal(notices.length, 1);
  assert.match(notices[0].text!, /2 项待确认/);
  const { formatAssistAnswer } = await import("../shared/task-assist");
  const answer = formatAssistAnswer(held.waitingAssist, { fieldValues: { "question-A": "放最后" } });
  assert(answer.ok);
  f.emp.busy.delete(f.id);
  await f.control({ action: "answer", text: answer.text });
  const resumed = await f.task();
  assert.equal(resumed.status, "queued");
  assert.match(resumed.answer!, /旧选项放在哪里.*放最后/);
  assert(!resumed.approvedPartial && !resumed.partialOfferVersion && !resumed.deliverable && !resumed.reviewHold);
});

test("a delivered clarification list prompts for answers without treating examples or credentials as questions", async () => {
  const { deliveryNotice } = await import("../server/core/employee");
  const report = "## 待澄清清单（按重要程度排序）\n**A（必须拍板）选哪种布局？** 依据见图。\nB（范围确认）移动端也做吗？\n" +
    "C（范围确认）密码是什么？\n\n## 附录\nD. 其他示例？";
  const message = deliveryNotice({ summary: "已核对当前界面。", deliverable: report }).text;
  assert.match(message, /有 2 项待你确认/);
  assert.match(message, /选哪种布局？/);
  assert.match(message, /移动端也做吗？/);
  assert.doesNotMatch(message, /密码|其他示例|依据见图/);
  assert.doesNotMatch(deliveryNotice({ summary: "示例。", deliverable: "~~~\n"+report+"\n~~~" }).text, /项待你确认/);
});

const proseDecision = "已核对两个页面。\n\n## 需要你定的一件事\n\n共享组件的缺陷要不要一起修？两种做法：\n\n" +
  "1. **保持现状**：仅记录限制。\n2. **修改组件**：调整 `Picker` 的判断，会影响其他页面。\n\n不说的话按 1 交付。";

test("a paused evidence gap can be reviewed by the user, keeping the complete gap list and no automatic pass", async t => {
  const f = await fixture(false);
  t.after(f.cleanup);
  const missing = ["仍缺第二份样本", "未能核实版本"];
  const reject = f.reviewer(input => JSON.stringify({ passed:false, basis:"receipts", refs:[input.receipts[0].ref], missing }));
  for (let i = 0; i < 3; i++) {
    await f.store.append(f.session.id, { role:"tool", name:"read", text:"记录 " + i });
    await f.submit(reject, [], "已核对第一份样本 " + i);
  }
  const held = await f.task(), version = held.unverifiedDraftVersion;
  assert.equal(held.status, "review_paused");
  assert(version);
  const detail = await f.emp.taskDetail(f.id);
  assert.equal(detail?.partialReport.unverifiedVersion, version);
  assert(missing.every(gap => detail?.partialReport.caveats.includes(gap)));
  f.emp.busy.delete(f.id);
  const before = f.asks.length;
  await assert.rejects(f.control({action:"accept_unverified_draft",text:"wrong"}), /过期/);
  await f.control({action:"accept_unverified_draft",text:version});
  const done = await f.task();
  assert.equal(done.status,"done");
  assert.equal(done.deliveryQuality,"partial");
  assert.equal(done.deliveryVersions?.at(-1)?.status,"unverified");
  assert.match(done.completion!, /人工审核/);
  assert(missing.every(gap => done.caveats?.includes(gap)));
  assert.equal(f.asks.length,before);
});

test("a host-prevented Git operation is not a pending approval, and newer state invalidates the offer", async t => {
  const f = await fixture(false);
  t.after(f.cleanup);
  const blocked = await f.emp.recordBlockedAction(f.id, {kind:"destructive_reset",fingerprints:["blocked-1"],
    command:"git reset --hard",summary:"refused",safeAlternative:"leave unchanged"});
  const {actionId, kind, fingerprints} = blocked;
  await f.store.append(f.session.id, {role:"tool",name:"bash",error:true,commandReceipt:{},
    text:JSON.stringify({code:"git_approval_required",actionId,kind,fingerprints})});
  await f.submit(f.reviewer(() => "not json"));
  const held = await f.task();
  assert(held.unverifiedDraftVersion);
  const detail = await f.emp.taskDetail(f.id);
  assert(detail?.partialReport.caveats.some((line:string) => line.includes("被拦截")));
  f.emp.busy.delete(f.id);
  await f.emp.recordBlockedAction(f.id, {...blocked, fingerprints:["another"]});
  await assert.rejects(f.control({action:"accept_unverified_draft",text:held.unverifiedDraftVersion}), /过期/);
  assert.equal((await f.task()).status,"waiting");
});

test("a plain decision at turn end pauses before recovery, notifies once and resumes with the selected scope", async t => {
  const f = await fixture(false);
  t.after(f.cleanup);
  f.emp.runtime.run = async session => {
    await f.store.append(session, { role: "assistant", model: "p/t", text: "检查结果。".repeat(70) + "\n" + proseDecision });
  };
  await f.emp.run(await f.task());
  const held = await f.task();
  assert.equal(held.status, "waiting", held.result);
  assert.equal(held.waiting, "共享组件的缺陷要不要一起修？");
  assert(!held.recovery && !held.completion && !held.unverifiedDraftVersion);
  assert.equal(held.waitingAssist?.kind, "choice");
  assert.deepEqual(held.waitingAssist?.options, [
    { label: "1. 保持现状", description: "仅记录限制。" },
    { label: "2. 修改组件", description: "调整 Picker 的判断，会影响其他页面。" },
  ]);
  const notices = (await f.store.messages(f.chat.id)).filter(m => m.deliveryVersion);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].deliveryVersion?.id, held.reviewHold?.versionId);
  assert.match(notices[0].text!, /要不要一起修/);
  assert.match(notices[0].text!, /修改组件.*影响其他页面/);
  assert.equal(notices[0].decisionSeq, held.attentionSeq);
  assert(held.attentionSeq);
  assert.doesNotMatch(notices[0].text!, /不说的话|重试复核|继续补证/);
  const { assistChoicePayload } = await import("../shared/task-assist");
  const assistChoice = assistChoicePayload(held, { selectedOptions: [1] });
  await f.control({ action: "answer", text: "2", assistChoice });
  const resumed = await f.task();
  assert.equal(resumed.status, "queued");
  assert.match(resumed.answer!, /会影响其他页面。\n.*答：2. 修改组件/);
  assert(!resumed.reviewHold && !resumed.approvedPartial && !resumed.deliverable && !resumed.completion);
});

test("a decision sent directly for review is held before the judge, with no duplicate prompt on stale resubmission", async t => {
  const f = await fixture(false);
  t.after(f.cleanup);
  const row = await f.store.append(f.session.id, { role: "assistant", model: "p/t", text: proseDecision });
  const submit = () => f.emp.execute(f.id, { action: "complete", text: "核对过页面", deliverableRef: [row.seq] },
    undefined, undefined, [], undefined, { deliveryReview: f.allow });
  assert.equal((await submit()).value.code, "delivery_decision_required");
  assert.equal((await f.task()).waitingAssist?.kind, "choice");
  f.emp.busy.delete(f.id);
  await f.control({ action: "answer", text: "只修第一个页面" });
  await f.emp.update(s => { f.emp.task(s, f.id).status = "running"; });
  f.emp.busy.set(f.id, { session: f.session.id, computer: false });
  assert.equal((await submit()).value.code, "delivery_decision_answered");
  assert.equal(f.asks.length, 0);
  assert.equal((await f.task()).deliveryVersions?.length, 1);
});

test("ordinary comparisons, examples, credentials and partial approvals never become inferred choices", async () => {
  const { deliveryChoice } = await import("../server/core/delivery-questions");
  const short = deliveryChoice("**请你拍板**\n需要调整吗？ 有两个方案：\n方案 A：是\n方案 B：否");
  assert.deepEqual(short?.assist.options?.map(o => o.label), ["A. 是", "B. 否"]);
  for (const report of [proseDecision.replace("需要你定的一件事", "可选方案"), "~~~\n" + proseDecision + "\n~~~",
    proseDecision.replace(/^/gm, "> "), proseDecision.replace("保持现状", "提供验证码"),
    proseDecision.replace("修改组件", "接受部分交付"), proseDecision.replace("2. ", "3. ")])
    assert.equal(deliveryChoice(report), undefined);
});

test("an unavailable judge still exposes the report's clarification fields and the correct retry action", async t => {
  const f = await fixture(false);
  t.after(f.cleanup);
  const row = await f.store.append(f.session.id, { role: "assistant", model: "p/t", text: "## 待澄清清单\nA. 哪些页面需要修改？" });
  await f.emp.execute(f.id, { action: "complete", text: "核对过页面", deliverableRef: [row.seq] },
    undefined, undefined, [], undefined, { deliveryReview: f.reviewer(() =>
      JSON.stringify({ passed: true, basis: "receipts", refs: ["main#99999"], missing: [] })) });
  const held = await f.task();
  assert.equal(held.waitingAssist?.kind, "form");
  assert.match(held.waiting!, /哪些页面需要修改/);
  assert.equal(held.waitingAssist?.quickActions?.[0].reply, "重试复核");
});

test("the first complete report is readable during review and all gaps settle on that same version", async t => {
  const f = await fixture(false);
  t.after(f.cleanup);
  const missing = Array.from({length: 15}, (_, i) => "样本 " + (i+2) + " 尚未核实");
  let id: string | undefined, calls = 0;
  const review = new DeliveryReview(f.store, f.session, new AbortController().signal, async raw => {
    calls++;
    const live = await f.task();
    const first = live.deliveryVersions?.[0];
    if (first?.status === "reviewing" && first.number === 1 && live.status === "running" &&
        !live.unverifiedDraftVersion && !live.partialOfferVersion) {
      const report = await f.emp.deliveryVersion(f.id, first.id);
      const file = await f.emp.deliveryVersion(f.id, first.id, "0");
      if (report && !report.download && report.text.includes(retained) && report.text.includes(caveat) && file?.download) id = first.id;
    }
    const ref = JSON.parse(raw).receipts.find((p: any) => p.ok).ref;
    return JSON.stringify({ passed:false, basis:"receipts", refs:[ref], missing, interim: {
      facts:[{text:retained, refs:[ref]}], limits:missing.map((text,i)=>({index:i+1,text})),
    } });
  },new Redactor());
  await f.submit(review, [{name:"results.txt",data:Buffer.from("first sample")}]);
  assert(id, "the review provider must see a fully staged version before it responds");
  const draft = await f.task();
  assert.equal(calls, 1);
  assert.deepEqual(draft.deliveryVersions?.map(v => [v.id,v.status]), [[id,"gaps"]]);
  const saved = await f.emp.deliveryVersion(f.id,id);
  assert(saved && !saved.download);
  assert.deepEqual(saved.missing, missing);
  assert.deepEqual(draft.interimDelivery?.limits,missing);
  assert.equal((await f.store.messages(f.chat.id)).filter(m=>m.deliveryVersion).length,1);
});

test("an intercepted command allows a read-only report only with matching host evidence", async t => {
  for (const prevented of [true,false]) {
    const f = await fixture(false);
    t.after(f.cleanup);
    const {actionId,kind,fingerprints} = await f.emp.recordBlockedAction(f.id, {kind:"destructive_reset",fingerprints:["blocked-1"],
      command:"git reset --hard",summary:"refused",safeAlternative:"leave unchanged"});
    await f.store.append(f.session.id, {role:"tool",name:"bash",error:true,commandReceipt:prevented ? {} : {exit:1},
      text:JSON.stringify({code:"git_approval_required",actionId,kind,fingerprints})});
    await f.submit(f.reviewer(input => {
      const ref = input.receipts.find((p:any)=>p.ok).ref;
      return JSON.stringify({passed:false,basis:"receipts",refs:[ref],missing:[caveat],
        interim:{facts:[{text:retained,refs:[ref]}],limits:[{index:1,text:caveat}]}});
    }));
    const task = await f.task();
    assert.equal(task.deliveryVersions?.length || 0, prevented ? 1 : 0);
    assert.equal(!!task.interimDelivery?.previewOnly, prevented);
    assert(task.blockedActions?.[actionId]);
    assert.equal(task.status,"running");
  }
});

test("the coding verifier and delivery judge share one report without an extra preview audit", async t => {
  for (const ready of [true, false]) {
    const f = await fixture(false);
    t.after(f.cleanup);
    const task = await f.task();
    const args = { summary: retained, nextAction: "建议在第二份样本可用后补充核查。", evidence: "main#1", deliverableRefs: [f.ref], caveats: [caveat] };
    const summary = completionSummary(args)!;
    const finish = await f.emp.beginCodingReport(task,args,f.allow);
    assert(finish);
    const live = (await f.task()).deliveryVersions![0];
    assert.equal(live.status,"reviewing");
    assert.equal(f.asks.length,0);
    await finish({value:{code:ready ? "coding_review_ready" : "coding_verifier_gaps"}});
    if (ready) {
      await f.submit(f.allow, [], summary);
      assert.equal(f.asks.length,1);
      assert.equal(f.asks[0].proposal.summary, summary);
    }
    const versions = (await f.task()).deliveryVersions!;
    assert.deepEqual(versions.map(v=>v.id),[live.id]);
    const saved = await f.emp.deliveryVersion(f.id, live.id);
    assert(saved && "text" in saved && saved.text?.includes(summary));
    assert.equal(versions[0].status,ready ? "draft" : "gaps");
    assert.equal((await f.store.messages(f.chat.id)).filter(m=>m.deliveryVersion).length,ready ? 0 : 1);
  }
});

async function setDeliveryReview(f: Awaited<ReturnType<typeof fixture>>, enabled: boolean) {
  await f.emp.control({action:"settings",deliveryReviewEnabled:enabled},undefined,true,undefined,actor);
}

test("disabled delivery review performs local checks, never calls the provider or promotes a memory", async t => {
  const f = await fixture(false); t.after(f.cleanup);
  await setDeliveryReview(f,false);
  const freshRef = (await f.store.append(f.session.id,{role:"assistant",model:"p/t",text:retained})).seq!;
  await f.emp.execute(f.id, {action:"memory_propose",claim:"未复核的执行结果不是已验收的记忆",memoryKind:"environment",evidence:retained},
    undefined,undefined,[],undefined,{deliveryReview:f.allow});
  assert(await f.store.object(REVIEW_MEMORY_KIND,f.session.id));
  const res = await f.submit(f.allow,[],retained,{deliverableRef:[freshRef],caveats:undefined});
  assert.equal(res.value.ok,true,JSON.stringify(res.value));
  assert.equal(res.value.deliveryQuality,"full");
  assert.deepEqual(res.value.review,{status:"skipped_by_setting",reasons:["manual_off"]});
  assert.equal(f.asks.length,0);
  const done = await f.task();
  assert.equal(done.deliveryReviewStatus,"skipped_by_setting");
  assert.equal((await f.emp.state()).memories.length,0);
  assert(!done.deliveryVersions?.some(v=>v.status==="reviewing"||v.status==="final"));
});

test("disabled delivery review offers exact unreviewed partial version for deliberate acceptance only", async t => {
  const f = await fixture(); t.after(f.cleanup);
  await setDeliveryReview(f,false);
  const result = await f.submit(f.allow,[{name:"partial.txt",data:Buffer.from(retained)}]);
  assert.equal(result.value.ok,true,JSON.stringify(result.value));
  assert.equal(result.value.status,"waiting");
  assert.equal(result.value.requiresAcceptance,true);
  assert.notEqual(result.value.partialReviewed,true);
  assert.equal(f.asks.length,0);
  const pending = await f.task(), version=pending.unverifiedDraftVersion!;
  assert.ok(version);
  assert.equal(pending.partialOfferVersion,undefined);
  const draft=(await f.store.object<UnverifiedDraftOffer>(UNVERIFIED_DRAFT_KIND,f.id))!;
  assert.equal(draft.skippedBySetting,true);
  const detail=await f.emp.taskDetail(f.id);
  assert.equal(detail?.partialReport.unverifiedVersion,version);
  assert.match(detail?.partialReport.text,/7 个/);
  assert(detail?.partialReport.caveats.includes("未完成："+omit));
  f.emp.busy.delete(f.id);
  await assert.rejects(f.control({action:"accept_unverified_draft",text:version+"bad"}),/过期/);
  await assert.rejects(f.control({action:"accept_unverified_draft",text:version},{...actor,actorId:"not-owner"}),/发起人/);
  assert.equal((await f.control({action:"accept_unverified_draft",text:version})).status,"done");
  assert.equal((await f.control({action:"accept_unverified_draft",text:version})).duplicate,true);
  const done=await f.task();
  assert.equal(done.deliveryQuality,"partial");
  assert.equal(done.deliveryReviewStatus,"skipped_by_setting");
  assert.equal(done.deliveryVersions?.at(-1)?.status,"skipped_by_setting");
  assert.equal(done.deliverableFiles?.[0]?.name,"partial.txt");
  assert.equal(f.asks.length,0);
  const messages=(await f.store.messages(f.chat.id)).filter(m=>m.deliveryQuality==="partial");
  assert.equal(messages.length,1);
  assert.match(messages[0].text!,/未复核/);
});

test("disabled delivery review keeps stale unreviewed partial acceptance fenced", async t => {
  const f=await fixture(); t.after(f.cleanup);
  await setDeliveryReview(f,false);
  await f.submit(f.allow);
  const version=(await f.task()).unverifiedDraftVersion!;
  assert.ok(version);
  f.emp.busy.delete(f.id);
  await f.store.append(f.session.id,{role:"tool",name:"read",text:"更新观测，原有版本已过期"});
  await assert.rejects(f.control({action:"accept_unverified_draft",text:version}),/过期/);
  assert.equal((await f.task()).status,"waiting");
  assert.equal(f.asks.length,0);
});

test("disabled delivery review cannot silently waive a substantive earlier reviewer objection", async t => {
  const f=await fixture(false); t.after(f.cleanup);
  const reject=f.reviewer(input=>JSON.stringify({passed:false,basis:"receipts",refs:[input.receipts.find((p:any)=>p.ok).ref],missing:[omit]}));
  const failed=await f.submit(reject);
  assert.equal(failed.value.code,"delivery_evidence_missing");
  const objection=(await f.task()).deliveryObjection;
  assert.ok(objection?.missing.includes(omit));
  const previous=(await f.task()).deliveryVersions?.at(-1);
  assert.equal(previous?.status,"gaps");
  assert.equal(f.asks.length,1);
  await setDeliveryReview(f,false);
  const skipped=await f.submit(f.allow);
  assert.equal(skipped.value.status,"waiting",JSON.stringify(skipped.value));
  assert.equal(skipped.value.requiresAcceptance,true);
  assert.equal(f.asks.length,1);
  const pending=await f.task();
  assert.equal(pending.deliveryVersions?.find(v=>v.id===previous?.id)?.status,"gaps");
  const offer=(await f.store.object<UnverifiedDraftOffer>(UNVERIFIED_DRAFT_KIND,f.id))!;
  assert(offer.missing?.includes(omit));
  assert(offer.caveats.includes(omit));
  assert.equal(pending.deliveryReviewStatus,undefined);
  f.emp.busy.delete(f.id);
  await f.control({action:"accept_unverified_draft",text:offer.version});
  assert.equal((await f.task()).deliveryReviewStatus,"skipped_by_setting");
  assert.equal((await f.task()).deliveryVersions?.find(v=>v.id===previous?.id)?.status,"gaps");
  assert.equal(f.asks.length,1);
});

test("disabled delivery review does not authorize nonexistent report references or invalid evidence receipts", async t=>{
  const f=await fixture(false); t.after(f.cleanup);
  await setDeliveryReview(f,false);
  await assert.rejects(f.submit(f.allow,[],retained,{deliverableRef:[999999]}),/不是正文/);
  assert.equal((await f.task()).deliveryReviewStatus,undefined);
  const bad=await f.submit(f.allow,[],retained,{text:"原始回执 main#999999"});
  assert.equal(bad.value.code,"delivery_evidence_missing",JSON.stringify(bad.value));
  assert(bad.value.missing.some((reason:string)=>reason.includes("main#999999")));
  assert.equal((await f.task()).deliveryReviewStatus,undefined);
  assert.equal(f.asks.length,0);
});


test("report revision preserves immutable binary and unedited text and fences cross-cycle reads", async t=>{
  const f=await fixture(false);t.after(f.cleanup);
  const bytes=Buffer.from([0,1,2,3,255]),first=await f.submit(undefined,[{name:"sample.bin",data:bytes}]);
  assert.equal(first.value.ok,true);
  let task=await f.task(),baseline=await loadRevisionBase(f.store,f.employeeId,task);
  assert(baseline);assert.match(baseline.body,/7 个/);
  assert.equal(baseline.fileNames[0],"sample.bin");
  const restore=await restoreRevisionMaterial(f.store,baseline,["sample.bin"],false);
  assert.deepEqual(restore.files[0].data,bytes);
  // Same work session, same execution cycle, but a new requirement.
  await f.emp.update(s=>{const t=f.emp.task(s,f.id);t.status="running";t.revision=(t.revision||0)+1;t.plan=[{content:"验证变更",status:"completed"}];t.planRevision=t.revision;});
  const read=await f.emp.execute(f.id,{action:"progress",readReport:{offset:0}},undefined,undefined,[],undefined,{sessionId:f.session.id});
  assert.equal(read.value.base,baseline.id);
  const next=await f.submit(undefined,[],retained,{deliverableRef:undefined,revision:{base:baseline.id,edits:[{old:"7 个",new:"8 个"}]}});
  assert.equal(next.value.ok,true,JSON.stringify(next.value));
  task=await f.task();const edited=await loadRevisionBase(f.store,f.employeeId,task);
  assert(edited);assert.match(edited.body,/8 个/);assert.match(edited.body,/第二份样本未验证/);
  assert.deepEqual((await restoreRevisionMaterial(f.store,edited,["sample.bin"],false)).files[0].data,bytes);
  const historical=await readDeliveryVersion(f.store,f.employeeId,task,baseline.id);
  assert(historical&&"text" in historical);assert.match(historical.text,/7 个/);
  await f.emp.update(s=>{const t=f.emp.task(s,f.id);t.cycleBoundarySeq=(t.cycleBoundarySeq||0)+100;});
  assert.equal(await loadRevisionBase(f.store,f.employeeId,await f.task()),undefined);
});

test("review and publication use the entire revised report, not merely the changed sentence; loss and stale base are fenced",async t=>{
  const f=await fixture(false);t.after(f.cleanup);
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlKc9sAAAAASUVORK5CYII=","base64");
  const imagePath=await f.store.files.write(f.session,"revision.png",png),image=f.store.files.url(imagePath);
  const original=retained+"\n\n## 保留章节\n第一份样本已经查看实际原始记录，以下保留现场图片以供用户核对完整报告。\n\n![]("+image+")";
  const row=await f.store.append(f.session.id,{role:"assistant",model:"p/t",text:original});
  assert.equal((await f.submit(undefined,[{name:"record.bin",data:Buffer.from([1,2,3])}],retained,{deliverableRef:[row.seq]})).value.ok,true);
  await f.emp.update(s=>{const t=f.emp.task(s,f.id);t.status="running";t.revision=(t.revision||0)+1;t.plan=[{content:"验证修订",status:"completed"}];t.planRevision=t.revision;});
  const baseline=await loadRevisionBase(f.store,f.employeeId,await f.task());assert(baseline);
  const short=await f.store.append(f.session.id,{role:"assistant",model:"p/t",text:"简要结论"});
  await assert.rejects(f.submit(f.allow,[],"简要结论",{deliverableRef:[short.seq]}),/少了 1 处图片引用/);
  assert.equal(f.asks.length,0,"guard must not call independent reviewer yet");
  await f.emp.updateProfile(p=>{p.deliveryReviewMode="auto";p.deliveryReviewEnabled=true;});
  const receipt=await f.store.append(f.session.id,{role:"tool",name:"read",text:"更新核对：第一份样本现有8个项目。"});
  const applied=await f.submit(f.allow,[],"第一份样本中有 8 个可用项目。",{text:"更新核对，原始回执 main#"+receipt.seq,deliverableRef:undefined,revision:{base:baseline.id,edits:[{old:"7 个",new:"8 个"}]}});
  assert.equal(applied.value.ok,true,JSON.stringify(applied.value));assert.equal(f.asks.length,1);
  assert.match(f.asks[0].proposal.body,/保留章节/);assert(f.asks[0].proposal.body.includes(image));
  const done=await f.task(),head=await loadRevisionBase(f.store,f.employeeId,done);assert(head);assert.equal(done.deliverable,head.body);assert.match(head.body,/8 个/);assert(head.body.includes(image));
  assert.deepEqual((await restoreRevisionMaterial(f.store,head,["record.bin"],false)).files[0].data,Buffer.from([1,2,3]));
  assert.equal(f.asks[0].receipts.some((r:any)=>r.ref==="main#"+receipt.seq),true);
  await f.emp.update(s=>{f.emp.task(s,f.id).status="running";});
  await assert.rejects(f.submit(undefined,[],"另修",{deliverableRef:undefined,revision:{base:baseline.id,edits:[{old:"7 个",new:"9 个"}]}}),/基线已变化/);
});

test("an older in-flight review cannot commit a superseded report or failure after a different revision",async t=>{
  const f=await fixture(false);t.after(f.cleanup);
  assert.equal((await f.submit()).value.ok,true);
  await f.emp.update(s=>{const t=f.emp.task(s,f.id);t.status="running";t.revision=(t.revision||0)+1;t.plan=[{content:"验证修订",status:"completed"}];t.planRevision=t.revision;});
  const base=await loadRevisionBase(f.store,f.employeeId,await f.task());assert(base);
  let entered!:()=>void,release!:()=>void;
  const inReview=new Promise<void>(r=>entered=r),wait=new Promise<void>(r=>release=r);
  const slow=new DeliveryReview(f.store,f.session,new AbortController().signal,
    async(raw:string)=>{entered();await wait;return JSON.stringify({passed:true,basis:"receipts",refs:JSON.parse(raw).receipts.filter((r:any)=>r.ok).map((r:any)=>r.ref),missing:[]});},new Redactor());
  const first=f.submit(slow,[],"第一份样本中有 8 个可用项目。",{deliverableRef:undefined,revision:{base:base.id,edits:[{old:"7 个",new:"8 个"}]}});
  try{
    await inReview;
    const reviewing=await loadRevisionBase(f.store,f.employeeId,await f.task());assert(reviewing);assert.match(reviewing.body,/8 个/);
    assert.equal((await f.submit(undefined,[],"第一份样本中有 9 个可用项目。",{deliverableRef:undefined,revision:{base:reviewing.id,edits:[{old:"8 个",new:"9 个"}]}})).value.ok,true);
  } finally { release(); }
  await assert.rejects(first,/Task is no longer running|修订基线|已变化|latest task/);
  const task=await f.task();assert.match(task.deliverable,/9 个/);
  const head=await loadRevisionBase(f.store,f.employeeId,task);assert.match(head!.body,/9 个/);
});

// Integration regression for the three independently approved changes.  A new
// review-off Bot must still preserve an exact revised report, archived image and
// binary attachment.  Its user-facing next action must match the actual new
// revision and bypass neither the host checks nor the revision guard.
test("review-off revision preserves assets with an answer-first next action", async t => {
  const f = await fixture(false); t.after(f.cleanup);
  await setDeliveryReview(f, false);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlKc9sAAAAASUVORK5CYII=", "base64");
  const image = f.store.files.url(await f.store.files.write(f.session, "revision.png", png));
  const original = retained + "\n\n## 保留章节\n原始记录已经核对，可按附件和现场截图复查。\n\n![](" + image + ")";
  const originalRef = (await f.store.append(f.session.id,{role:"assistant",model:"p/t",text:original})).seq!;
  const bytes = Buffer.from([0,1,2,255]);
  const initial = await f.submit(f.allow, [{name:"record.bin",data:bytes}], retained, {deliverableRef:[originalRef],caveats:undefined});
  assert.equal(initial.value.ok, true, JSON.stringify(initial.value));
  assert.equal(initial.value.review.status, "skipped_by_setting");
  await f.emp.update(s => { const task=f.emp.task(s,f.id); task.status="running"; task.revision=(task.revision||0)+1; task.plan=[{content:"验证修订",status:"completed"}]; task.planRevision=task.revision; });
  const base = await loadRevisionBase(f.store, f.employeeId, await f.task()); assert(base);
  const read = await f.store.append(f.session.id,{role:"tool",name:"read",text:"再次核对确认8个项目。"});
  const ctx = {kind:"task" as const};
  const schema = employeeTools(ctx).find(x => x.name === "task_complete")!.parameters;
  const invalid = (await f.store.append(f.session.id,{role:"assistant",model:"p/t",text:"项目8个"})).seq!;
  await assert.rejects(f.submit(f.allow,[],"第一份样本已确认8个项目。",{deliverableRef:[invalid],caveats:undefined}), /少了 1 处图片引用/);
  const args = {evidence:"本轮记录 main#"+read.seq,summary:"复核原始记录后确认8个项目。",nextAction:"建议用保留附件核对项目明细。",revision:{base:base.id,edits:[{old:"7 个",new:"8 个"}]}};
  const mapped = toInternal("task_complete", checkArgs(schema,args), ctx).args;
  assert.deepEqual(mapped.revision,args.revision);
  const completed = await f.emp.execute(f.id,mapped,undefined,undefined,[],undefined,{deliveryReview:f.allow});
  assert.equal(completed.value.ok,true,JSON.stringify(completed.value));
  assert.equal(completed.value.review.status,"skipped_by_setting");
  assert.equal(f.asks.length,0);
  const done = await f.task();
  assert.equal(done.summary,completionSummary(args));
  assert.equal(done.deliveryReviewStatus,"skipped_by_setting");
  const current = await loadRevisionBase(f.store,f.employeeId,done);assert(current);
  assert.match(current.body,/8 个/);
  assert.match(current.body,/保留章节/);
  assert(current.body.includes(image));
  assert.deepEqual((await restoreRevisionMaterial(f.store,current,["record.bin"],false)).files[0].data,bytes);
  const archived=await readDeliveryVersion(f.store,f.employeeId,done,base.id);
  assert(archived&&"text" in archived&&archived.text?.includes(retained));
});
