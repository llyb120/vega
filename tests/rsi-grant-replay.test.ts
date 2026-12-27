import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Employee, type Task } from "../server/core/employee";
import { HostDeliveryGate } from "../server/core/host-delivery-gate";
import { Redactor } from "../server/core/util";
import { Store } from "../server/core/store";
import { Vault } from "../server/core/vault";

const instruction = "持续从测试项目的待办清单找活，独立处理每项";
const actor = { source: "ui_control" as const, actorId: "owner" };
const item = (key: string) => ({ action: "add", kind: "todo", text: "整理测试项目的记录 " + key, key });

// Exercise the real settings, scheduler and persisted task/authorization transitions.
// Only model turns and wall time are simulated. tick() is the only source of wakeups.
async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 27, 2) });
  const dir = await mkdtemp(join(tmpdir(), "vega-rsi-replay-"));
  const db = join(dir, "synthetic.sqlite");
  let store = await Store.open(db);
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "operator", 0, Date.now(), 0);
  const failures: unknown[] = [];
  let turn: (task: Task, prompt: string) => Promise<void> = async () => {};
  function open() {
    const bot = new Employee(store, new Vault(store), {
      run: async (sid, prompt) => {
        try {
          const session = await store.session(sid);
          const task = await bot.findTask(session.taskId!);
          assert.ok(task);
          await turn(task, prompt);
        } catch (err) {
          // Employee.run converts runtime failures to persisted task errors.
          failures.push(err);
          throw err;
        }
      },
      cancel: () => {},
      isRunning: () => false,
      emit: () => {},
      config: () => ({
        scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] },
        model: "p/m",
        scheduler: { globalSlots: 4, perEmployeeSlots: 4 },
      }),
    });
    bot.wake = () => {};
    return bot;
  }
  let bot = open();
  await bot.update(s => { s.ownerId = "owner"; });
  await bot.chat("owner");
  t.after(async () => {
    bot.close();
    await store.close();
    await rm(dir, {recursive: true, force: true});
  });
  async function plan() {
    const plans = (await bot.state()).tasks.filter(task => task.rsi?.kind === "plan");
    assert.equal(plans.length, 1, "a single plan for the same instruction");
    return plans[0];
  }
  return {
    get bot() { return bot; },
    get store() { return store; },
    onTurn(fn: typeof turn) { turn = fn; },
    async restart() { bot.close(); await store.close(); store = await Store.open(db); bot = open(); },
    toggle: (rsiEnabled: boolean) => bot.control({ action: "settings", rsiEnabled, instruction }, undefined, true, undefined, actor),
    plan,
    async due() {
      const p = await plan();
      const due = p.schedule?.dueAt ?? p.nextCheckAt;
      assert.ok(due && Number.isFinite(due), "the plan must have an automatic wakeup");
      return due;
    },
    async tick(now = Date.now(), maxClaim?: number) {
      assert.ok(now >= Date.now());
      t.mock.timers.setTime(now);
      await bot.tick(now, { maxClaim });
      // waitIdle(timeout) uses Date.now(), which is frozen during a turn.
      for (let i = 0; i < 1000 && !(await bot.waitIdle(0)); i++) await sleep(10);
      assert.ok(await bot.waitIdle(0), "task turns did not settle");
      if (failures.length) throw failures[0];
    },
  };
}


test("disk restart retains approval text, event and receipt without executable permission", async t => {
  const f = await fixture(t);
  await f.toggle(true);
  f.onTurn(async scan => { await f.bot.execute(scan.id, item("proof-a")); });
  await f.tick(await f.due());
  const target = (await f.bot.state()).tasks.find(t => t.rsi?.kind === "work")!;
  const grant = await f.plan();
  let seq = 0;
  const marker = "只申请确认 fixture-A；没有执行";
  f.onTurn(async task => {
    assert.equal(task.id, target.id);
    const row = await f.store.append(task.workSession!, {role: "tool", name: "fixture", text: "既有回执 131"});
    seq = row.seq!;
    const rec = await f.bot.recordBlockedAction(task.id, {kind: "branch_divergence_conflict", fingerprints: ["fixture-fp"], command: "example synthetic op", summary: "合成操作，不执行", safeAlternative: "仅保留草稿，不执行"});
    await f.bot.execute(task.id, {action: "ask", text: marker, actionId: rec.actionId});
  });
  await f.tick();
  const before = await f.bot.state();
  const pre = before.tasks.find(t => t.id === target.id)!;
  assert.equal(pre.status, "approval");
  assert.ok(pre.pendingActionApproval);
  assert.ok(pre.approval?.includes(marker));
  const notes = before.runs.filter(r => r.taskId === target.id).flatMap(r => r.notes || []).filter(n => n.kind === "confirm");
  assert.ok(notes.length);
  assert.ok(notes.some(n => n.text.includes(marker)));
  await f.bot.control({action: "stop", id: grant.id}, undefined, true, undefined, actor);
  await f.restart();
  const after = await f.bot.state();
  const child = after.tasks.find(t => t.id === target.id)!;
  assert.equal(child.status, "stopped");
  assert.equal(child.approval, pre.approval);
  assert.deepEqual(after.runs.filter(r => r.taskId === target.id).flatMap(r => r.notes || []).filter(n => n.kind === "confirm"), notes);
  assert.equal((await f.store.message(child.workSession!, seq))?.text, "既有回执 131");
  assert.equal(child.pendingActionApproval, undefined);
  assert.equal(child.approvedActions, undefined);
  assert.equal(await f.bot.consumeApprovedActions(child.id, ["fixture-fp"]), false);
  await assert.rejects(f.bot.control({action: "approve", id: child.id, approved: true}, undefined, true, undefined, actor));
  f.onTurn(async () => assert.fail("stale task reopened"));
  await f.tick(Date.now() + 86400000);
  assert.equal((await f.bot.findTask(child.id))?.deliveryVersions?.length || 0, 0);
});

test("original pre-upgrade turn remains closed after a new, same-text grant", async t => {
  const f = await fixture(t);
  const chat = await f.bot.chat("owner");
  await f.bot.control({action: "settings", rsiEnabled: true}, undefined, true, undefined, actor);
  const text = "持续整理样例项目的文档";
  const start = async () => {
    const m = await f.store.append(chat.id, {role: "user", actorId: "owner", text});
    return {seq: m.seq!, task: await f.bot.startRsi("owner", text, chat.id, m.seq!)};
  };
  const a = await start();
  // Emulate a grant created before the original-turn index was introduced.
  await f.store.run("DELETE FROM objects WHERE kind=?", "rsi-owner-turn");
  await f.bot.control({action: "stop", id: a.task.id}, undefined, true, undefined, actor);
  const b = await start();
  assert.notEqual(b.task.id, a.task.id);
  await f.restart();
  await assert.rejects(f.bot.startRsi("owner", text, chat.id, a.seq), /新.*委托/);
  assert.equal((await f.bot.startRsi("owner", text, chat.id, b.seq)).id, b.task.id);
  assert.equal((await f.bot.state()).tasks.filter(t => t.rsi?.kind === "plan").length, 2);
  await f.restart();
  await assert.rejects(f.bot.startRsi("owner", text, chat.id, a.seq), /新.*委托/);
});

test("identical principles and owner DM replay one live grant without duplicate scans", async t => {
  const f = await fixture(t);
  await f.toggle(true);
  const chat = await f.bot.chat("owner");
  const principle = await f.plan();
  const turn = await f.store.append(chat.id, {role: "user", actorId: "owner", text: instruction});
  const first = await f.bot.startRsi("owner", instruction, chat.id, turn.seq!);
  assert.equal(first.id, principle.id);
  await f.tick(await f.due());
  assert.equal((await f.bot.state()).tasks.filter(t => t.rsi?.kind === "scan").length, 1);
  await f.restart();
  assert.equal((await f.bot.startRsi("owner", instruction, chat.id, turn.seq!)).id, first.id);
  const fresh = await f.store.append(chat.id, {role: "user", actorId: "owner", text: instruction});
  assert.equal((await f.bot.startRsi("owner", instruction, chat.id, fresh.seq!)).id, principle.id);
  assert.equal((await f.bot.state()).tasks.filter(t => t.rsi?.kind === "plan").length, 1);
  await f.tick();
  assert.equal((await f.bot.state()).tasks.filter(t => t.rsi?.kind === "scan").length, 1);
  await f.bot.control({action: "stop", id: principle.id}, undefined, true, undefined, actor);
  const newTurn = await f.store.append(chat.id, {role: "user", actorId: "owner", text: instruction});
  const replacement = await f.bot.startRsi("owner", instruction, chat.id, newTurn.seq!);
  assert.notEqual(replacement.id, principle.id);
  await f.restart();
  await assert.rejects(f.bot.startRsi("owner", instruction, chat.id, turn.seq!), /新.*委托/);
  await assert.rejects(f.bot.startRsi("owner", instruction, chat.id, fresh.seq!), /新.*委托/);
  assert.equal((await f.bot.startRsi("owner", instruction, chat.id, newTurn.seq!)).id, replacement.id);
});

// A scoped stop must not become a global disable. Use programmatic controls;
// conversational classification and a separate pause UI are outside this gate.
test("stopping a queued integration plan leaves an independent evidence plan running after disk restart", async t => {
  const f = await fixture(t);
  await f.toggle(true);
  const integration = await f.plan();
  const chat = await f.bot.chat("owner");
  const text = "持续检查其他样例项目的证据结果";
  const source = await f.store.append(chat.id, {role: "user", actorId: "owner", text});
  const evidence = await f.bot.startRsi("owner", text, chat.id, source.seq!);
  f.onTurn(async scan => {
    assert.equal(scan.rsi?.kind, "scan");
    await f.bot.execute(scan.id, item(scan.rsi?.planId === integration.id ? "queued-release" : "evidence-check"));
  });
  await f.tick();
  const children = (await f.bot.state()).tasks.filter(t => t.rsi?.kind === "work");
  assert.equal(children.length, 2);
  const stopped = children.find(t => t.rsi?.planId === integration.id)!;
  const active = children.find(t => t.rsi?.planId === evidence.id)!;
  assert.equal(stopped.status, "queued");
  assert.equal(active.status, "queued");
  await f.bot.control({action: "stop", id: integration.id}, undefined, true, undefined, actor);
  await f.restart();
  const dispatched: string[] = [];
  f.onTurn(async task => {
    dispatched.push(task.id);
    assert.equal(task.id, active.id);
    const session = await f.store.session(task.workSession!);
    const hostDeliveryGate = new HostDeliveryGate(f.store, session, new AbortController().signal, new Redactor());
    const text = "已整理测试记录，索引 " + task.id;
    const result = await f.bot.execute(task.id, {action: "complete", text, summary: text, deliverableRef: []},
      undefined, undefined, [], undefined, {hostDeliveryGate});
    assert.equal(result.value.ok, true);
  });
  await f.tick();
  assert.deepEqual(dispatched, [active.id]);
  assert.equal((await f.bot.findTask(active.id))?.status, "done");
  assert.equal((await f.bot.findTask(stopped.id))?.status, "stopped");
  assert.equal((await f.bot.findTask(stopped.id))?.deliveryVersions?.length || 0, 0);
  assert.ok((await f.bot.state()).rsiEnabled);
});


// The scheduler creates separate executions, but the original owner grant
// needs one result history. Start with real work dispatch/completion, not a
// manufactured event object, in a temporary persisted SQLite database.
test("two actual RSI work results belong to the original owner grant's matter", async t=>{
  const f=await fixture(t);
  await f.toggle(true);const plan=await f.plan();
  f.onTurn(async scan=>{
    await f.bot.execute(scan.id,item("first-published"));
    await f.bot.execute(scan.id,item("second-published"));
  });
  await f.tick(await f.due());
  const children=(await f.bot.state()).tasks.filter(t=>t.rsi?.kind==="work");
  assert.equal(children.length,2);
  // Existing separate task/matter identity must not be rewritten.
  assert.equal(new Set([plan.matterId,...children.map(c=>c.matterId)]).size,3);
  f.onTurn(async task=>{
    const session=await f.store.session(task.workSession!);
    const gate=new HostDeliveryGate(f.store,session,new AbortController().signal,new Redactor());
    const text="原始委托发布结果 "+task.rsi?.item;
    const result=await f.bot.execute(task.id,{action:"complete",text,summary:text,deliverableRef:[]},undefined,undefined,[],undefined,{hostDeliveryGate:gate});
    assert.equal(result.value.ok,true);
  });
  await f.tick();
  const {readMatterFeed,listRegisteredMatters}=await import("../server/core/matter-outcomes");
  const current=(await f.bot.findTask(plan.id))!;
  const mine={user:"owner",mine:true,writable:true,alignment:true};
  const release=await readMatterFeed(f.store,f.bot.employeeId,"owner",current,mine,"outcomes",20);
  assert.ok(release && "cards" in release,"original authorized RSI matter must be readable");
  // The unified history response also contains intent cards, where
  // internal task identity is purposely omitted. Narrow to real reports.
  const isReport=(value:unknown):value is {kind:"report";key:string;at:number;title:string;task:string;version:string}=>{
    const c=value as Record<string,unknown>|undefined;
    return !!c&&c.kind==="report"&&typeof c.key==="string"&&typeof c.at==="number"&&typeof c.title==="string"&&typeof c.task==="string"&&typeof c.version==="string";
  };
  const reportCards=release.cards.filter(isReport);
  assert.equal(reportCards.length,2);
  assert.ok(reportCards.every(c=>children.some(t=>t.id===c.task)));
  assert.ok((await listRegisteredMatters(f.store,f.bot.employeeId,"owner",30,undefined,undefined,"owner")).items.some(x=>x.id===current.matterId));
  const exact=reportCards[0];
  const memberView={user:"other",mine:false,writable:true,alignment:true};
  assert.equal(await readMatterFeed(f.store,f.bot.employeeId,"owner",current,memberView,"outcomes",20),undefined);
  assert.equal(await readMatterFeed(f.store,f.bot.employeeId,"owner",current,{...memberView,mine:true},"outcomes",20,undefined,exact.key),undefined);
  assert.ok(!(await listRegisteredMatters(f.store,f.bot.employeeId,"owner",30,undefined,current.matterId,"other")).focused);
  const original=await f.store.object<any>("rsi-matter-work",exact.task!);
  assert.ok(original);
  await f.store.save("rsi-matter-work",exact.task!,{...original,grantBinding:"stale-binding"});
  const bad=await readMatterFeed(f.store,f.bot.employeeId,"owner",current,mine,"outcomes",20);
  assert.ok(bad&&"cards" in bad);assert.equal(bad.cards.length,1);
  assert.ok(isReport(bad.cards[0]));assert.notEqual(bad.cards[0].task,exact.task);
  await f.store.save("rsi-matter-work",exact.task!,original);

  // Stop only future work. Preserve the originally published reports after
  // disk restart; a late final publish cannot create another result.
  await f.bot.control({action:"stop",id:plan.id},undefined,true,undefined,actor);
  await f.restart();
  const stopped=(await f.bot.findTask(plan.id))!;
  const after=await readMatterFeed(f.store,f.bot.employeeId,"owner",stopped,mine,"outcomes",20);
  assert.ok(after&&"cards" in after);assert.deepEqual(after.cards,release.cards);
  const originalTask=(await f.bot.findTask(exact.task!))!;
  const previousVersion=originalTask.deliveryVersions!.find(v=>v.id===exact.version)!;
  const {saveDeliveryVersion}=await import("../server/core/delivery-versions");
  let lateVersion="";
  await f.bot.updateTask(originalTask.id,async task=>{
    const text="停止后才尝试发布的新结果";
    task.summary=text;const v=await saveDeliveryVersion(f.store,f.bot.employeeId,task,text,"final",undefined,text);assert.ok(v);lateVersion=v.version.id;
    const chat=await f.bot.chat("owner");await (f.bot as any).publishFinalDeliveryToChat(chat.id,task,{role:"assistant",delivery:true,conclusion:"success",text,deliveryVersion:v.version,tasks:[{id:task.id,title:"late publication",status:"done"}]},false);
  });
  assert.notEqual(lateVersion,previousVersion.id);
  const late=await readMatterFeed(f.store,f.bot.employeeId,"owner",stopped,mine,"outcomes",20);
  assert.ok(late&&"cards" in late);assert.deepEqual(late.cards,release.cards);
  const oldDetail=await readMatterFeed(f.store,f.bot.employeeId,"owner",stopped,mine,"outcomes",20,undefined,exact.key);
  assert.ok(oldDetail&&"card" in oldDetail&&isReport(oldDetail.card));assert.equal(oldDetail.card.version,previousVersion.id);

  const chat=await f.bot.chat("owner");
  const newTurn=await f.store.append(chat.id,{role:"user",actorId:"owner",text:instruction});
  const again=await f.bot.startRsi("owner",instruction,chat.id,newTurn.seq!);
  assert.notEqual(again.id,plan.id);
  const fresh=(await f.bot.findTask(again.id))!;
  assert.notEqual(fresh.matterId,stopped.matterId);
  const empty=await readMatterFeed(f.store,f.bot.employeeId,"owner",fresh,mine,"outcomes",20);
  assert.ok(empty&&"cards" in empty);assert.equal(empty.cards.length,0);
  assert.equal(await readMatterFeed(f.store,f.bot.employeeId,"owner",fresh,mine,"outcomes",20,undefined,exact.key),undefined);
  // A missing legacy edge cannot be reconstructed by same text, replay or UI read.
  await f.store.remove("rsi-matter-grant",fresh.id);
  await f.bot.startRsi("owner",instruction,chat.id,newTurn.seq!);
  assert.equal(await readMatterFeed(f.store,f.bot.employeeId,"owner",fresh,mine,"outcomes",20),undefined);
  assert.equal(await f.store.object("rsi-matter-grant",fresh.id),undefined);

});
