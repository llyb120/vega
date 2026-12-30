import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Employee, type Task } from "../server/core/employee";
import { HostDeliveryGate } from "../server/core/host-delivery-gate";
import {pollWatch,watchRequest,type WatchRequest} from "../server/core/rsi-watch";
import {projectScope,projectFor,projectWorkspace,rsiProgress,githubProxyInfo,shellProgress} from "../server/core/rsi-project";
import { Store } from "../server/core/store";
import { Redactor } from "../server/core/util";
import { Vault } from "../server/core/vault";

const instruction = "持续从测试项目的待办清单找活，独立处理每项";
const actor = { source: "ui_control" as const, actorId: "owner" };
const item = (key: string) => ({ action: "add", kind: "todo", text: "整理测试项目的记录 " + key, key });

// Exercise the real settings, scheduler, persisted task transitions and delivery gate.
// Only model turns and wall time are simulated. tick() is the only source of wakeups.
async function fixture(t: TestContext, direction=instruction) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 27, 2) });
  const store = await Store.open(":memory:");
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "operator", 0, Date.now(), 0);
  const runs: Task[] = [];
  const failures: unknown[] = [];
  let turn: (task: Task, prompt: string) => Promise<void> = async () => {};
  function open() {
    const bot = new Employee(store, new Vault(store), {
      run: async (sid, prompt) => {
        try {
          const session = await store.session(sid);
          const task = await bot.findTask(session.taskId!);
          assert.ok(task);
          runs.push(task);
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
  const chat = await bot.chat("owner");
  t.after(async () => {
    bot.close();
    await store.close();
  });
  async function plan() {
    const plans = (await bot.state()).tasks.filter(task => task.rsi?.kind === "plan");
    assert.equal(plans.length, 1, "a single plan for the same instruction");
    return plans[0];
  }
  return {
    get bot() { return bot; },
    runs,
    store,
    onTurn(fn: typeof turn) { turn = fn; },
    restart() { bot.close(); bot = open(); },
    toggle: (rsiEnabled: boolean) => bot.control({ action: "settings", rsiEnabled, instruction:direction }, undefined, true, undefined, actor),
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
    async complete(task: Task) {
      const session = await store.session(task.workSession!);
      const hostDeliveryGate = new HostDeliveryGate(store, session, new AbortController().signal, new Redactor());
      const text = "已整理记录，索引为 " + task.id;
      const result = await bot.execute(task.id, { action: "complete", text, summary: text, deliverableRef: [] },
        undefined, undefined, [], undefined, { hostDeliveryGate });
      assert.equal(result.value.ok, true, JSON.stringify(result.value));
    },
    deliveries: async () => (await store.messages(chat.id)).filter(m => m.delivery),
  };
}

test("RSI turns an untimed instruction into one recurring search, dispatches once per key and accepts each result separately", async t => {
  const f = await fixture(t);
  await f.toggle(true);
  const initial = await f.plan();
  await f.toggle(true);
  assert.equal((await f.plan()).id, initial.id);
  const ids: string[] = [];
  f.onTurn(async (task, prompt) => {
    if (task.rsi?.kind === "scan") {
      assert.ok(prompt.includes(instruction));
      await assert.rejects(f.bot.execute(task.id, { action: "add", kind: "todo", text: "无去重键" }), /去重|dedupeKey/);
      await assert.rejects(f.bot.execute(task.id, { ...item("later"), nextCheckInMinutes: 5 }));
      await assert.rejects(f.bot.execute(task.id, { action: "defer", text: "等待下一个周期" }));
      for (const key of ["A", "B"]) {
        const { value } = await f.bot.execute(task.id, item(key));
        assert.ok(value.id);
        const duplicate = await f.bot.execute(task.id, item(key));
        assert.equal(duplicate.value.exists, true);
        assert.equal(duplicate.value.id, value.id);
        ids.push(value.id);
      }
    } else {
      assert.equal(task.rsi?.kind, "work");
      await assert.rejects(f.bot.execute(task.id, item("recursive")));
      await f.complete(task);
    }
  });
  await f.tick(await f.due());
  assert.deepEqual(f.runs.map(task => task.rsi?.kind), ["scan"]);
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
  assert.equal((await f.bot.findTask(f.runs[0].id))?.silent, true);
  assert.equal((await f.deliveries()).length, 0);
  const fallback = await f.due();
  await f.tick();
  assert.ok(await f.due() < fallback, "completion should advance discovery before its fallback timer");
  assert.deepEqual(f.runs.slice(1).map(task => task.id).sort(), [...ids].sort());
  for (const id of ids) {
    const task = await f.bot.findTask(id);
    assert.equal(task?.status, "done");
    assert.ok(task?.deliveryVersions?.at(-1)?.hostAcceptance);
  }
  f.restart();
  f.onTurn(async task => {
    assert.equal(task.rsi?.kind, "scan");
    const again = await f.bot.execute(task.id, item("A"));
    assert.equal(again.value.exists, true);
    assert.equal(again.value.id, ids[0]);
  });
  await f.tick(await f.due());
  assert.equal(f.runs.length, 4);
  assert.equal((await f.bot.state()).tasks.filter(task => task.rsi?.kind === "work").length, 2);
});

test("RSI empty searches back off silently, survive restart and never fire before the recorded wakeup", async t => {
  const f = await fixture(t);
  await f.toggle(true);
  const first = await f.due();
  await f.tick(first);
  assert.equal((await f.plan()).rsi?.lastCheck?.outcome,"unknown","no checkpoint cannot prove that a source was empty");
  const second = await f.due();
  assert.ok(second > first);
  f.restart();
  assert.equal(await f.due(), second);
  await f.tick(second - 1);
  assert.equal(f.runs.length, 1);
  await f.tick(second);
  const third = await f.due();
  assert.ok(third - second > second - first);
  assert.deepEqual(f.runs.map(task => task.rsi?.kind), ["scan", "scan"]);
  assert.notEqual(f.runs[0].workSession, f.runs[1].workSession);
  assert.equal((await f.deliveries()).length, 0);
});

test("disabling RSI before the next tick prevents queued work and future scans but leaves ordinary tasks runnable", async t => {
  const f = await fixture(t);
  await f.toggle(true);
  f.onTurn(async task => { await f.bot.execute(task.id, item("queued")); });
  await f.tick(await f.due());
  assert.ok((await f.bot.state()).tasks.some(task => task.rsi?.kind === "work" && task.status === "queued"));
  await f.toggle(false);
  f.restart();
  const ordinary = await f.bot.execute("", item("ordinary"));
  f.onTurn(async task => {
    assert.equal(task.id, ordinary.value.id);
    assert.equal(task.rsi, undefined);
    await f.complete(task);
  });
  await f.tick();
  await f.tick(Date.now() + 86_400_000);
  assert.deepEqual(f.runs.map(task => task.rsi?.kind), ["scan", undefined]);
  assert.equal((await f.bot.findTask(ordinary.value.id))?.status, "done");
});

test("two RSI workers release slots for a shared build, resume after restart and verify both results independently", async t => {
  const f = await fixture(t);
  await f.toggle(true);
  f.onTurn(async task => {
    for (const key of ["A", "B"]) await f.bot.execute(task.id, {
      ...item(key), sharedStep: {key:"project/build", etaSeconds:30, costSeconds:480},
    });
    assert.equal((await f.bot.execute(task.id, {action:"list", key:"B"})).value.taskCount, 1);
  });
  await f.tick(await f.due());

  // The scan preannounced both tasks. A can park before B runs a single tool.
  let releaseB = () => {};
  const readyA = new Promise<void>(resolve => { releaseB = resolve; });
  f.onTurn(async task => {
    const a = task.rsi?.item === "A";
    const req = { version: task.id, input: "commit-" + task.id };
    if (!a) {
      await readyA;
      t.mock.timers.setTime(Date.now() + 1000);
    }
    const ready = await f.bot.rsiBatch(task.id, task.workSession!, { ...req, op: "ready" }).finally(releaseB);
    assert.equal(ready.stop, true);
    assert.equal(ready.value.phase, a ? "ready" : "member");
  });
  await f.tick();
  const workers = async () => (await f.bot.state()).tasks.filter(task => task.rsi?.kind === "work");
  assert.deepEqual((await workers()).map(task => task.rsiBatch?.phase).sort(), ["leader", "member"]);
  assert.equal(f.bot.busy.size, 0);
  f.restart();
  let builds = 0;
  f.onTurn(async task => {
    const batch = task.rsiBatch!;
    if (batch.phase === "leader") {
      assert.equal(batch.members?.length, 2);
      const sid = task.workSession!;
      const command = "npm run build # " + batch.batchId;
      await f.store.append(sid, { role: "assistant", calls: [{ id: "build", name: "bash", arguments: { command } }] });
      const receipt = await f.store.append(sid, { role: "tool", name: "bash", callId: "build", text: "ok", commandReceipt: { exit: 0 } });
      const done = await f.bot.rsiBatch(task.id, sid, { op: "finish", batchId: batch.batchId, ref: receipt.seq });
      assert.equal(done.value.ok, true);
      builds++;
    } else {
      assert.equal(batch.phase, "result");
      assert.equal(batch.ok, true);
    }
    await f.complete(task);
  });
  await f.tick();
  assert.equal(builds, 1);
  assert.equal((await workers()).filter(task => task.status === "done").length, 1);
  await f.tick();
  assert.equal(builds, 1);
  for (const task of await workers()) {
    assert.equal(task.status, "done");
    assert.equal(task.deliveryVersions?.length, 1);
  }
});

test("a running search loses dispatch permission immediately on switch-off and resumes once on re-enable", async t => {
  const f = await fixture(t);
  await f.toggle(true);
  const cancelled: string[] = [];
  f.bot.runtime.cancel = sid => { cancelled.push(sid); };
  f.onTurn(async task => {
    await f.toggle(false);
    await assert.rejects(f.bot.execute(task.id, item("too-late")));
  });
  await f.tick(await f.due());
  assert.ok(cancelled.includes(f.runs[0].workSession!));
  await f.tick(Date.now() + 86_400_000);
  assert.equal(f.runs.length, 1);
  assert.ok(!(await f.bot.state()).tasks.some(task => task.rsi?.kind === "work"));

  f.onTurn(async task => {
    assert.equal(task.rsi?.kind, "scan");
    await f.bot.execute(task.id, item("fresh"));
  });
  await f.toggle(true);
  await f.tick();
  assert.equal(f.runs.length, 2);
  assert.equal((await f.bot.state()).tasks.filter(task => task.rsi?.kind === "work").length, 1);
  assert.ok(await f.due() > Date.now());
});

test("ordinary work gets the first slot and four short tasks never spawn a new batch while a fifth awaits the owner", async t => {
  const f = await fixture(t);
  await f.toggle(true);
  let scans = 0;
  f.onTurn(async task => {
    if (task.rsi?.kind === "scan") {
      if (++scans === 1) {
        for (const key of ["A", "B", "C", "D", "E"]) await f.bot.execute(task.id, item(key));
        await assert.rejects(f.bot.execute(task.id, item("overflow")));
      }
    } else if (task.rsi?.item === "E") {
      await f.bot.execute(task.id, { action: "help", text: "最后一条记录缺少来源，请提供原文。" });
    } else {
      await f.complete(task);
    }
  });
  await f.tick(await f.due());
  const fallback = await f.due();
  const direct = await f.bot.execute("", item("foreground"));
  await f.tick(Date.now(), 1);
  assert.equal(f.runs[1].id, direct.value.id);
  await f.tick();
  await f.tick();
  const work = (await f.bot.state()).tasks.filter(task => task.rsi?.kind === "work");
  assert.equal(work.filter(task => task.status === "done").length, 4);
  assert.equal(work.find(task => task.rsi?.item === "E")?.status, "waiting");
  assert.equal(await f.due(),fallback);
  await f.tick(fallback);
  f.restart();
  await f.tick(await f.due());
  assert.equal(scans,1);
  assert.equal(f.runs.length,7);
});

test("an instruction changed while paused cannot resurrect queued work from the old project", async t => {
  const f = await fixture(t);
  await f.toggle(true);
  f.onTurn(async task => { await f.bot.execute(task.id, item("old-project")); });
  await f.tick(await f.due());
  await f.toggle(false);
  const replacement = "持续检查另一个项目的文档待办";
  await f.bot.control({ action: "settings", instruction: replacement }, undefined, true, undefined, actor);
  await f.bot.control({ action: "settings", rsiEnabled: true }, undefined, true, undefined, actor);
  const active = (await f.bot.state()).tasks.filter(task => task.rsi && ["queued", "deferred"].includes(task.status));
  assert.deepEqual(active.map(task => task.text), [replacement]);
  f.onTurn(async task => { assert.equal(task.rsi?.kind, "scan"); });
  await f.tick();
  assert.equal(f.runs.length, 2);
});

test("stopping one initiative before restart fences its independently queued work, not an ordinary task", async t => {
  const f = await fixture(t);
  await f.toggle(true);
  f.onTurn(async scan => { await f.bot.execute(scan.id, item("owned")); });
  await f.tick(await f.due());
  const plan = await f.plan(), work = (await f.bot.state()).tasks.find(t => t.rsi?.kind === "work")!;
  assert.equal(work.status, "queued");
  const stop = await f.bot.control({ action: "stop", id: plan.id }, undefined, true, undefined, actor);
  assert.equal(stop.executionStopped, true);
  f.restart();
  const ordinary = await f.bot.execute("", item("ordinary"));
  f.onTurn(async task => { await f.complete(task); });
  await f.tick(Date.now() + 86_400_000);
  assert.deepEqual(f.runs.map(t => t.id), [f.runs[0].id, ordinary.value.id]);
  assert.equal((await f.bot.findTask(work.id))?.status, "stopped");
  assert.equal((await f.bot.findTask(work.id))?.deliveryVersions?.length || 0, 0);
  await assert.rejects(f.bot.control({ action: "resume", id: plan.id }, undefined, true, undefined, actor), /停止/);
  await f.toggle(false); await f.toggle(true);
  await f.tick(Date.now() + 86_400_000);
  assert.equal(f.runs.length, 2);
});

test("legacy queued, parked, recovering and pending-approval children cannot outlive a missing or stopped grant", async t => {
  const f = await fixture(t);
  await f.toggle(true);
  f.onTurn(async scan => {
    for (const key of ["queued","parked","recovering","approval"]) await f.bot.execute(scan.id, item(key));
  });
  await f.tick(await f.due());
  const p = await f.plan();
  await f.bot.update(s => {
    // Emulate pre-upgrade records where the stop never reached independent children.
    s.tasks.find(t => t.id === p.id)!.status = "stopped";
    for (const t of s.tasks.filter(t => t.rsi?.kind === "work")) {
      const kind = t.rsi?.item;
      if (kind === "parked") {
        t.status = "deferred"; t.rsiParked = true; t.nextCheckAt = Date.now() + 300_000;
        t.rsiBatch = {phase:"ready", key:"set", input:"frozen", version:"v1", revision:0, deadlineAt:t.nextCheckAt};
      }
      if (kind === "recovering") { t.status = "recovering"; t.rsi!.planId = "missing"; }
      if (kind === "approval") { t.status = "approval"; t.partialDelivery = "draft-ref"; }
      t.result = "已取得的资料"; t.checkpoint = "已写入，不重试";
    }
  });
  f.restart();
  f.onTurn(async task => assert.fail("old work must not execute " + task.id));
  await f.tick(Date.now() + 86_400_000);
  const work = (await f.bot.state()).tasks.filter(t => t.rsi?.kind === "work");
  assert.equal(work.length, 4);
  for (const t of work) {
    assert.equal(t.status, "stopped"); assert.equal(t.checkpoint, "已写入，不重试"); assert.equal(t.result,"已取得的资料");
    assert.equal(t.deliveryVersions?.length || 0, 0);
  }
  assert.equal(work.find(t => t.rsi?.item === "approval")!.partialDelivery, "draft-ref");
  assert.equal(f.runs.length, 1);
});

test("only the owner can retire an initiative; deleting it preserves work history and a fresh grant does not revive old work", async t => {
  const f = await fixture(t);
  const chat = await f.bot.chat("owner");
  await f.bot.control({action:"settings", rsiEnabled:true}, undefined, true, undefined, actor);
  const text = "持续整理样例项目的文档";
  const start = async (text: string) => {
    const msg = await f.store.append(chat.id, {role:"user", text, actorId:"owner"});
    return {plan:await f.bot.startRsi("owner", text, chat.id, msg.seq!), seq:msg.seq!};
  };
  const {plan, seq} = await start(text), other = (await start("持续检查另一个项目的待办")).plan;
  f.onTurn(async scan => { await f.bot.execute(scan.id, item(scan.rsi!.planId)); });
  await f.tick();
  const children = (await f.bot.state()).tasks.filter(t => t.rsi?.kind === "work");
  assert.equal(children.length, 2);
  const a = children.find(t => t.rsi!.planId === plan.id)!, b = children.find(t => t.rsi!.planId === other.id)!;
  for (const user of ["shared-use", "shared-viewer"]) {
    await assert.rejects(f.bot.control({action:"stop",id:plan.id}, undefined,true,undefined,{...actor,actorId:user}), /归属者/);
    await assert.rejects(f.bot.deleteSchedule(plan.id,{source:"ui_schedule",actorId:user}), /归属者/);
  }
  await assert.rejects(f.bot.control({action:"stop",id:plan.id}, undefined,false,undefined,
    {source:"model_chat",actorId:"owner",sessionId:chat.id}), /原始指令/);
  // Existing plans issued before this release have no per-turn binding yet.
  await f.store.run("DELETE FROM objects WHERE kind=?", "rsi-owner-turn");
  await f.bot.deleteSchedule(plan.id,{source:"ui_schedule",actorId:"owner"});
  assert.equal(await f.bot.findTask(plan.id), undefined);
  assert.equal((await f.bot.findTask(a.id))?.status, "stopped");
  assert.equal((await f.bot.findTask(a.origin!))?.status, "done");
  await assert.rejects(f.bot.startRsi("owner",text,chat.id,seq), /新.*委托/);
  const fresh = await start(text);
  assert.notEqual(fresh.plan.id,plan.id);
  f.restart();
  f.onTurn(async task => { if (task.rsi?.kind === "work") await f.complete(task); });
  await f.tick();
  assert.equal((await f.bot.findTask(b.id))?.status,"done");
  assert.equal((await f.bot.findTask(a.id))?.status,"stopped");
  assert.equal(f.runs.filter(t => t.id === a.id).length,0);
});

test("an in-flight worker retains its real receipt but cannot finish or issue another operation after stop", async t => {
  const f = await fixture(t);
  await f.toggle(true);
  f.onTurn(async scan => { await f.bot.execute(scan.id,item("operation")); });
  await f.tick(await f.due());
  const plan = await f.plan();
  const latch = () => {
    let resolve!: () => void;
    const promise = new Promise<void>(r => { resolve = r; });
    return {resolve, promise};
  };
  const started = latch(), cancelled = latch();
  let receipt = 0, lateCall = false;
  f.bot.runtime.cancel = () => cancelled.resolve();
  f.onTurn(async task => {
    const sid = task.workSession!;
    await f.bot.assertRsiDispatch(task.id,sid,"owner",plan.id);
    await assert.rejects(f.bot.assertRsiDispatch(task.id,sid,"owner","old-generation"));
    receipt = (await f.store.append(sid,{role:"tool",name:"fixture",text:"receipt: job #9 already submitted"})).seq!;
    started.resolve(); await cancelled.promise;
    await assert.rejects(f.bot.assertRsiDispatch(task.id,sid,"owner"));
    await assert.rejects(f.complete(task));
    const progress={action:"progress",text:"迟到工作结果",plan:[{content:"迟到步骤",status:"completed"}],
      stepOutput:{step:1,text:"停止后不得发布的阶段资料"}};
    await f.store.append(sid,{role:"assistant",model:"fixture/model",calls:[{id:"late-rsi-step",name:"task_progress",arguments:{
      message:progress.text,plan:progress.plan,stepOutput:progress.stepOutput,
    }}]});
    await assert.rejects(f.bot.execute(task.id,progress));
    lateCall = true;
  });
  await f.bot.tick(Date.now(),{maxClaim:1}); await started.promise;
  // Real-time stop grace is independent of the simulated scheduler clock.
  const stop = f.bot.control({action:"stop",id:plan.id},undefined,true,undefined,actor);
  await cancelled.promise;
  t.mock.timers.tick(300);
  await stop;
  for(let i=0; i<100 && !await f.bot.waitIdle(0); i++) await sleep(10);
  const work = f.runs[1];
  assert.ok(lateCall);
  assert.equal((await f.store.message(work.workSession!,receipt))?.text,"receipt: job #9 already submitted");
  assert.equal((await f.bot.findTask(work.id))?.status,"stopped");
  assert.equal((await f.bot.findTask(work.id))?.deliveryVersions?.length || 0,0);
  assert.equal((await f.bot.findTask(work.id))?.stepOutputs?.length || 0,0);
  const {readMatterFeed}=await import("../server/core/matter-outcomes");
  const ended=(await f.bot.findTask(plan.id))!;
  const feed=await readMatterFeed(f.store,f.bot.employeeId,"owner",ended,{user:"owner",mine:true,writable:true,alignment:true},"timeline",20);
  assert(feed&&"cards" in feed);assert.equal(feed.cards.length,0);
  f.restart(); await f.tick(Date.now()+86_400_000); assert.equal(f.runs.length,2);
});

test("RSI carries decisions across restart, backs off inaccessible sources and reacts to a real delivery", async t => {
  const f = await fixture(t);
  await f.toggle(true);
  const checkpoint = (task: Task, state: "waiting"|"blocked"|"idle"|"review", next: string, afterMinutes?:number) =>
    f.bot.recordRsiCheckpoint(task.id,task.workSession!,{state,observation:"核对文档索引",next,afterMinutes});
  f.onTurn(async task => {
    await assert.rejects(checkpoint(task,"waiting","越界等待",1));
    await checkpoint(task,"waiting","等构建 B 完成",8);
  });
  await f.tick(await f.due());
  assert.equal(await f.due(),Date.now()+8*60_000);
  assert.equal((await f.plan()).rsi?.lastCheck?.outcome,"waiting");
  f.restart();
  f.onTurn(async (task,prompt) => {
    assert.match(prompt,/等构建 B 完成/);
    await checkpoint(task,"blocked","核实文档服务是否恢复");
  });
  for(const n of [3,6]){
    await f.tick(await f.due());
    assert.equal(await f.due(),Date.now()+n*60_000);
    assert.equal((await f.plan()).rsi?.lastCheck?.outcome,"blocked");
  }
  assert.equal((await f.deliveries()).length,0);
  f.onTurn(async (task,prompt)=>{
    assert.match(prompt,/核实文档服务是否恢复/);
    await f.bot.execute(task.id,item("docs/B"));
    await checkpoint(task,"review","核对新索引 B");
  });
  await f.tick(await f.due());
  assert.equal((await f.plan()).rsi?.lastCheck?.count,1);
  f.onTurn(async task=>{
    await assert.rejects(checkpoint(task,"idle","工作项不能控制巡查"));
    await f.complete(task);
  });
  await f.tick();
  assert.equal(await f.due(),Date.now());
  f.restart();
  f.onTurn(async (task,prompt)=>{
    assert.match(prompt,/核对新索引 B/);
    assert.match(prompt,/已整理记录/);
    await checkpoint(task,"idle","检查后续差异");
  });
  await f.tick(await f.due());
  const r=(await f.plan()).rsi!;
  assert.equal(r.journal?.length,3);
  assert.equal(r.lastCheck?.outcome,"empty");
  assert.equal(r.retries,0);
  assert.equal((await f.deliveries()).length,1);
});

test("RSI prioritizes ready work, serializes writers and restores accepted dependencies after restart", async t=>{
  const f=await fixture(t);
  await f.toggle(true);
  const spec={acceptance:"索引可以查到",reason:"索引缺失",lane:"index"};
  const work:string[]=[];
  f.onTurn(async(task,prompt)=>{
    if(task.rsi?.kind==="scan"){
      await assert.rejects(f.bot.execute(task.id,{...item("bad"),objective:{...spec,dependsOn:[task.id]}}),/依赖/);
      const a=(await f.bot.execute(task.id,{...item("A"),objective:{...spec,priority:3}})).value.id;
      await f.bot.execute(task.id,{...item("B"),objective:{...spec,priority:1,dependsOn:[a]}});
      await f.bot.execute(task.id,{...item("C"),objective:{...spec,priority:2}});
      await f.bot.execute(task.id,{...item("D"),objective:{...spec,priority:1,lane:"other"}});
      await f.bot.recordRsiCheckpoint(task.id,task.workSession!,{state:"review",observation:"发现缺失",next:"检查索引",focus:"确保记录都能查到"});
      return;
    }
    assert.match(prompt,/索引可以查到/);
    work.push(task.rsi!.item!);
    if(task.rsi?.item==="B")assert.match(prompt,/已整理记录/);
    await f.complete(task);
  });
  await f.tick();
  await f.tick(Date.now(),1);
  assert.deepEqual(work,["D"]);
  assert.equal((await f.plan()).rsi?.focus,"确保记录都能查到");
  await f.tick();
  assert.deepEqual(work,["D","C"]);
  await f.tick();
  f.restart();
  await f.tick();
  assert.deepEqual(work,["D","C","A","B"]);
});

test("RSI never executes a dependent on partial delivery, and wakes the controller",async t=>{
  const f=await fixture(t);
  await f.toggle(true);
  let id="",child="";
  f.onTurn(async task=>{
    if(task.rsi?.kind==="scan"){
      id=(await f.bot.execute(task.id,item("A"))).value.id;
      child=(await f.bot.execute(task.id,{...item("B"),objective:{reason:"前置",acceptance:"结果",dependsOn:[id]}})).value.id;
    } else await f.complete(task);
  });
  await f.tick();
  await f.tick();
  await f.bot.updateTask(id,t=>{t.deliveryQuality="partial";});
  await f.tick();
  assert.equal((await f.bot.findTask(child))?.status,"failed");
  assert.equal(f.runs.length,2);
  assert.ok(await f.due()<=Date.now()+15000);
});

const sha="a".repeat(40),tree="b".repeat(40),merge="c".repeat(40);
const request:WatchRequest={pr:"https://github.com/demo/app/pull/12",base:"main",phase:"checks",commit:sha};
const pr={number:12,base:{repo:{full_name:"demo/app"},ref:"main",sha:tree},head:{sha},merged:false,state:"open",mergeable:true,draft:false,mergeable_state:"clean"};
const checks=(conclusion:string|null)=>({total_count:1,check_runs:[{head_sha:sha,status:conclusion?"completed":"in_progress",conclusion}]});
const statuses={sha,state:"pending",total_count:0,statuses:[]};
const gitReceipt={role:"tool" as const,name:"bash",callId:"git",commandReceipt:{exit:0,git:{commit:sha,tree,workspace:"ws"}}};
test("RSI pins remote observations to owner scope and host git evidence, separates checks, merge and deployment",async()=>{
  const rows=[{role:"assistant" as const,seq:2,calls:[{name:"bash",id:"git",arguments:{command:"git rev-parse HEAD"}}]},
    {...gitReceipt,seq:3}];
  const scope="持续改进 https://github.com/demo/app";
  for(const invalid of ["demo/application","fork/app","other/demo/app",""])assert.throws(()=>watchRequest(request,invalid,rows,0,"s",0));
  assert.throws(()=>watchRequest(request,scope,rows,3,"s",0));
  assert.throws(()=>watchRequest(request,scope,[rows[0],{...gitReceipt,seq:3,historicalRead:true}],0,"s",0));
  const w=watchRequest(request,scope,rows,0,"s",0);
  assert.equal(w.tree,tree);
  assert.throws(()=>watchRequest({...request,phase:"merge"},scope,rows,0,"s",0,{...w,status:"failed"}));
  assert.throws(()=>watchRequest({...request,pr:request.pr+"3"},scope,rows,0,"s",0,w));
  const observe=(runs:any,second=pr,combined=statuses)=>{
    let n=0;
    return pollWatch(w,async path=>path.includes("pulls/")?(n++?second:pr):path.includes("check-runs")?runs:combined);
  };
  assert.equal((await observe(checks("success"))).status,"passed");
  assert.equal((await observe(checks("neutral"))).status,"pending");
  assert.equal((await observe({total_count:0,check_runs:[]})).status,"pending");
  assert.equal((await observe(checks("success"),{...pr,head:{sha:merge}})).status,"changed");
  assert.equal((await observe(checks("success"),{...pr,base:{...pr.base,sha:merge}})).status,"changed");
  assert.equal((await observe(checks("success"),pr,{...statuses,state:"failure"})).status,"failed");
  const merged={...pr,merged:true,merge_commit_sha:merge,state:"closed"};
  const confirmed=await pollWatch({...w,phase:"merge"},async()=>merged);
  assert.equal(confirmed.merge,merge);
  assert.match(confirmed.note,/发布待核实/);
  const deploy=(head_sha:string)=>pollWatch({...confirmed,phase:"deploy",workflow:"deploy.yml"},async path=>
    path.includes("pulls/")?merged:{total_count:1,workflow_runs:[{head_sha,event:"push",head_branch:"main",id:1,
      path:".github/workflows/deploy.yml",status:"completed",conclusion:"success"}]});
  assert.equal((await deploy(sha)).status,"pending");
  assert.equal((await deploy(merge)).status,"passed");
  assert.match((await deploy(merge)).note,/仍须核对/);
  assert.equal((await pollWatch({...w,errors:2},async()=>{throw Error("rate limit");})).status,"unavailable");
});

test("RSI polls without a model after restart and hands failed CI back to the original session",async t=>{
  const f=await fixture(t,"持续从 demo/app 的待办清单找活，独立处理每项");
  await f.toggle(true);
  let id="",sid="",outcome:string|null=null;
  const hits:string[]=[];
  t.mock.method(globalThis,"fetch",async(input:string,init:RequestInit)=>{
    assert.ok(input.startsWith("https://api.github.com/repos/demo/app/"));
    assert.equal(init.redirect,"error");
    hits.push(input);
    return Response.json(input.includes("pulls/")?pr:input.includes("check-runs")?checks(outcome):statuses);
  });
  f.onTurn(async task=>{
    if(task.rsi?.kind==="scan"){
      id=(await f.bot.execute(task.id,item("test-ci"))).value.id;
      await f.bot.recordRsiCheckpoint(task.id,task.workSession!,{state:"waiting",observation:"已有工作在跟进",next:"复查清单",afterMinutes:30});
      return;
    }
    sid=task.workSession!;
    await f.store.append(sid,{role:"assistant",calls:[{name:"bash",id:"git",arguments:{command:"git rev-parse HEAD"}}]});
    await f.store.append(sid,gitReceipt);
    assert.ok((await f.bot.rsiWatch(id,sid,request)).stop);
  });
  await f.tick();
  await f.tick();
  const next=async()=>(await f.bot.findTask(id))!.nextCheckAt!;
  assert.equal((await f.bot.findTask(id))?.status,"deferred");
  f.restart();
  await f.tick(await next());
  assert.equal(hits.length,4);
  assert.deepEqual(f.runs.map(t=>t.rsi?.kind),["scan","work"]);
  await f.toggle(false);
  await f.tick(await next());
  assert.equal(hits.length,4);
  await f.toggle(true);
  await f.tick();
  assert.equal(hits.length,8);
  // Re-enabling wakes the watcher, never a competing batch.
  assert.deepEqual(f.runs.map(t=>t.rsi?.kind),["scan","work"]);
  assert.equal(f.bot.busy.size,0);
  outcome="failure";
  f.onTurn(async(task,prompt)=>{
    assert.equal(task.workSession,sid);
    assert.match(prompt,/CI 未通过/);
    await assert.rejects(f.complete(task),/有效通过回执/);
    await f.bot.rsiWatch(id,sid,request);
  });
  await f.tick(await next());
  assert.equal(f.runs.length,3);
  outcome="success";
  f.onTurn(async (task,prompt)=>{
    assert.equal(task.workSession,sid);
    assert.match(prompt,/当前可见检查通过/);
    await f.complete(task);
  });
  await f.tick(await next());
  assert.equal((await f.bot.findTask(id))?.status,"done");
});

test("owner repository identity persists across scans and serializes separate lanes without conflating grants",async t=>{
  const f=await fixture(t,"从github.com/Example/App拉取代码，持续改进");
  await f.toggle(true);
  const plan=await f.plan();
  assert.deepEqual(projectScope(plan),["example/app"]);
  assert.equal(projectFor(plan,"https://github.com/example/other",true),undefined);
  assert.equal(projectFor(plan,"读一下文档",false),undefined);
  assert.equal(projectFor({...plan,text:plan.text+" 和 github.com/example/lib"},"修改",true),undefined);
  assert.equal(projectFor(plan,"更新 https://github.com/example/app.git",false),"example/app");
  const workspace=projectWorkspace(plan.id,"example/app");
  assert.notEqual(workspace,projectWorkspace("different","example/app"));
  const seen:string[]=[];
  f.onTurn(async(task,prompt)=>{
    if(task.rsi?.kind==="scan"){
      const first=await f.bot.execute(task.id,{...item(seen.length?"C":"A"),workKind:"coding",objective:{priority:1,reason:"更新",acceptance:"可运行",lane:"A"}});
      if(!seen.length)await f.bot.execute(task.id,{...item("B"),workKind:"coding",objective:{priority:2,reason:"核对索引",acceptance:"索引可查",lane:"B",dependsOn:[first.value.id]}});
      return;
    }
    assert.equal(task.rsi?.project,"example/app");
    assert.match(prompt,/优先复用工作目录/);
    assert.match(prompt,/workspace_probe/);
    assert.equal(projectWorkspace(task.rsi.planId,task.rsi.project),workspace);
    seen.push(task.rsi.item!);
    const sid=task.workSession!;
    await f.store.append(sid,{role:"tool",name:"bash",text:"private-output",commandReceipt:{exit:128},error:true});
    await f.store.append(sid,{role:"tool",name:"bash",codingGate:true,text:"not executed",commandReceipt:{exit:0}});
    await f.store.append(sid,{role:"tool",name:"bash",historicalRead:true,text:"historical",commandReceipt:{exit:0}});
    const status=await rsiProgress(f.store,f.bot.employeeId,"owner",plan);
    const receipt=status?.work.find(w=>w.id===task.id)?.receipt;
    assert.equal(receipt?.exit,128);
    assert.equal(receipt?.command,"命令已执行");
    assert.doesNotMatch(JSON.stringify(status),/private-output/);
    assert.equal(await rsiProgress(f.store,f.bot.employeeId,"guest",plan),undefined);
    await f.store.append(sid,{role:"tool",name:"bash",commandReceipt:{running:true,job:1}});
    assert.match((await rsiProgress(f.store,f.bot.employeeId,"owner",plan))!.work.find(w=>w.id===task.id)!.receipt!.command,/后台/);
    await f.complete(task);
  });
  await f.tick();
  await f.tick();
  assert.deepEqual(seen,["A"]);
  f.restart();
  await f.tick();
  assert.deepEqual(seen,["A","B"]);
  await f.tick(await f.due());
  await f.tick();
  assert.deepEqual(seen,["A","B","C"]);
});

test("RSI host distinguishes an explicit relay from fallback, missing or disabled Git proxy without exposing values",async()=>{
  const git=async()=>({ok:true,stdout:"https://private:secret@example.test:1234",exitCode:0});
  const relay={route:async()=>undefined,enabled:async()=>true};
  const fallback=await githubProxyInfo(relay,"owner",true,git);
  assert.equal(fallback.route,"none");
  assert.equal(fallback.relayAvailable,true);
  assert.equal(fallback.gitProxy,"configured");
  assert.equal(fallback.environment,false);
  assert.doesNotMatch(JSON.stringify(fallback),/secret|example\.test/);
  const offline=await githubProxyInfo({...relay,route:async()=>{throw Error("secret");}},"owner",true,
    async()=>({ok:false,stdout:"",exitCode:1}));
  assert.equal(offline.route,"blocked");
  assert.equal(offline.gitProxy,"none");
  assert.doesNotMatch(JSON.stringify(offline),/secret/);
  assert.equal((await githubProxyInfo(undefined,"",true,async()=>({ok:true,stdout:"",exitCode:0}))).gitProxy,"disabled");
});

test("RSI distinguishes an active remote lookup from a completed job without copying commands into chat",()=>{
  const rows=[
    {seq:2,role:"assistant" as const,calls:[{id:"lookup",name:"bash",arguments:{command:"GIT_TERMINAL_PROMPT=0 timeout 120 git ls-remote --heads private-url"}}]},
    {seq:3,role:"tool" as const,name:"bash",callId:"lookup",commandReceipt:{identity:"boot:job",job:1,running:true as const}},
    {seq:4,role:"user" as const,backgroundJobs:[{id:1,identity:"other-boot",exit:0}]}
  ];
  const pending=shellProgress(rows,0);
  assert.equal(pending?.activity,"查询远端分支");
  assert.match(pending!.command,/尚未确认/);
  assert.doesNotMatch(JSON.stringify(pending),/private-url/);
  const result={seq:5,role:"user" as const,backgroundJobs:[{id:1,identity:"boot:job",exit:128}]};
  assert.equal(shellProgress([...rows,result],0)?.exit,128);
  assert.equal(shellProgress([...rows,result],3),undefined);
});

test("RSI deduplicates renamed work and holds the next scan through queued work, a restart and missed finish notification",async t=>{
  const f=await fixture(t,"持续改进 github.com/example/app");
  await f.toggle(true);
  let id="",scans=0;
  f.onTurn(async task=>{
    assert.equal(task.rsi?.kind,"scan");
    if(++scans===1){
      const request={...item("sync"),workKind:"coding",text:"同步分支并完成本地验收"};
      id=(await f.bot.execute(task.id,request)).value.id;
      const same=await f.bot.execute(task.id,{...request,key:"changed-key"});
      assert.equal(same.value.id,id);
      for(const key of ["重建副本并同步","在已有副本验收合并结果"]){
        const other=await f.bot.execute(task.id,{...item(key),workKind:"coding",objective:{reason:key,acceptance:key,lane:key}});
        assert.equal(other.value.code,"rsi_project_pending");
      }
    }
    await f.bot.recordRsiCheckpoint(task.id,task.workSession!,{state:scans===1?"review":"idle",observation:"核查实际进展",next:"等待新变化"});
  });
  await f.tick();
  const fallback=await f.due();
  await f.bot.updateTask(id,x=>{x.nextCheckAt=fallback+86400000;});
  f.restart();
  for(let i=0;i<3;i++)await f.tick(await f.due());
  assert.equal(scans,1);
  assert.equal((await f.bot.state()).tasks.filter(x=>x.rsi?.kind==="work").length,1);
  // Simulate a committed terminal row with both afterCommit and deadline wake lost.
  await f.bot.updateTask(id,x=>{x.status="done";x.finishedAt=Date.now();},{schedule:false,notify:false});
  assert.ok(await f.due()>Date.now());
  f.restart();
  const poll=()=>(f.bot as any).pollRsiFallback();
  await Promise.all([poll(),poll()]);
  for(let i=0;i<500&&!await f.bot.waitIdle(0);i++)await sleep(10);
  assert.equal(scans,2,"the poll alone recovers a lost notification");
  await f.tick();
  assert.equal(scans,2);
  assert.equal((await f.plan()).rsi?.lastCheck?.outcome,"empty");
  await poll();
  assert.equal(scans,2,"idle backoff survives a redundant poll");
});

test("RSI retains one worker on an unverified result and requires fresh evidence before closure",async t=>{
  const f=await fixture(t);
  await f.toggle(true);
  let id="",sid="",attempts=0;
  f.onTurn(async(task,prompt)=>{
    if(task.rsi?.kind==="scan"){
      assert.equal(id,"");
      id=(await f.bot.execute(task.id,item("check"))).value.id;
      return;
    }
    assert.equal(task.id,id);
    if(!sid)sid=task.workSession!;
    assert.equal(task.workSession,sid);
    if(++attempts===2)assert.match(prompt,/未核对索引/);
    const gate=new HostDeliveryGate(f.store,await f.store.session(sid),new AbortController().signal,new Redactor());
    const result=await f.bot.execute(id,{action:"complete",text:"已整理记录",summary:"已整理记录",deliverableRef:[],
      ...(attempts===1&&{caveats:["未核对索引"]})},undefined,undefined,[],undefined,{hostDeliveryGate:gate});
    assert.equal(result.value.code,attempts===1?"rsi_repair":"rsi_blocked",JSON.stringify(result.value));
    assert.ok(result.stop);
  });
  await f.tick();
  await f.tick();
  assert.equal((await f.bot.findTask(id))?.status,"queued");
  f.restart();
  await f.tick();
  assert.equal((await f.bot.findTask(id))?.status,"waiting");
  const notices=await f.deliveries();
  assert.equal(notices.length,1);
  assert.match(notices[0].text||"",/未核对索引/);
  assert.equal(notices[0].deliveryQuality,undefined);
  assert.equal((await f.bot.findTask(id))?.deliveryVersions?.length||0,0);
  await f.tick(await f.due());
  assert.equal((await f.deliveries()).length,1);
  assert.equal(f.runs.length,3);
});

test("RSI repairs a partial in place, then a single completed-batch event triggers discovery before the fallback",async t=>{
  const f=await fixture(t);
  await f.toggle(true);
  let id="",sid="",scans=0;
  f.onTurn(async task=>{
    if(task.rsi?.kind==="scan"){
      if(++scans===1)id=(await f.bot.execute(task.id,item("index"))).value.id;
      return;
    }
    assert.equal(task.id,id);
    if(!sid){
      sid=task.workSession!;
      const gate=new HostDeliveryGate(f.store,await f.store.session(sid),new AbortController().signal,new Redactor());
      const result=await f.bot.execute(id,{action:"complete",text:"已整理记录",summary:"已整理记录",deliverableRef:[],caveats:["尚未检查索引"]},
        undefined,undefined,[],undefined,{hostDeliveryGate:gate});
      assert.equal(result.value.code,"rsi_repair");
      return;
    }
    assert.equal(task.workSession,sid);
    await f.store.append(sid,{role:"tool",callId:"verify",name:"read",text:"索引记录 "+id});
    await f.complete(task);
  });
  await f.tick();
  const fallback=await f.due();
  await f.tick();
  assert.equal((await f.deliveries()).length,0);
  f.restart();
  await f.tick();
  assert.equal((await f.bot.findTask(id))?.status,"done");
  assert.equal((await f.deliveries()).length,1);
  assert.equal((await f.bot.findTask(id))?.rsi?.repair,undefined);
  assert.equal(await f.due(),Date.now());
  assert.ok(Date.now()<fallback);
  await f.tick();
  assert.equal(scans,2);
  await f.tick();
  assert.equal(scans,2);
});

test("real post-commit wake advances a batch with no polling or clock advancement",async t=>{
  const f=await fixture(t);
  await f.toggle(true);
  let scans=0;
  f.onTurn(async task=>{
    if(task.rsi?.kind==="scan"){
      if(++scans===1)await f.bot.execute(task.id,item("event"));
      await f.bot.recordRsiCheckpoint(task.id,task.workSession!,{state:scans===1?"review":"idle",observation:"检查索引",next:"复查变化"});
    }else await f.complete(task);
  });
  await f.tick();
  const before=Date.now();
  // No start() and no heartbeat. Restore only the real event path.
  f.bot.wake=Employee.prototype.wake;
  f.bot.schedule();
  for(let i=0;i<600 && (scans<2 || !await f.bot.waitIdle(0));i++)await sleep(10);
  assert.equal(Date.now(),before);
  assert.deepEqual(f.runs.map(x=>x.rsi?.kind),["scan","work","scan"]);
  assert.equal((await f.plan()).rsi?.lastCheck?.outcome,"empty");
  assert.ok(await f.due()>Date.now());
});

test("queued work checks what finished on its resource while waiting, even across restart",async t=>{
  const f=await fixture(t);
  await f.toggle(true);
  let first="";
  f.onTurn(async(task,prompt)=>{
    if(task.rsi?.kind==="scan"){
      for(const key of ["prior","later"])await f.bot.execute(task.id,{...item(key),objective:{reason:"需要更新",acceptance:key,lane:"shared"}});
      return;
    }
    if(!first)first=task.id;
    else{
      assert.match(prompt,/排队期间同一委托已有工作结束/);
      assert.ok(prompt.includes(first));
    }
    await f.complete(task);
  });
  await f.tick();
  await f.tick();
  f.restart();
  await f.tick();
  assert.equal(f.runs.length,3);
});

test("owner skips a blocked RSI recheck once without replanning or claiming full acceptance",async t=>{
  const f=await fixture(t);
  await f.toggle(true);
  let id="",attempts=0;
  const limits=["未完成全量测试","旧日志已移除"];
  f.onTurn(async(task,prompt)=>{
    if(task.rsi?.kind==="scan"){
      id=(await f.bot.execute(task.id,item("skip"))).value.id;
      return;
    }
    attempts++;
    if(attempts===3){
      assert.match(prompt,/归属者已停止补验/);
      assert.doesNotMatch(prompt,/上次交付仍有缺口/);
      // Even if the model omits caveats, the host must keep them.
      await f.complete(task);
      return;
    }
    const gate=new HostDeliveryGate(f.store,await f.store.session(task.workSession!),new AbortController().signal,new Redactor());
    const result=await f.bot.execute(id,{action:"complete",text:"整理结果",summary:"整理结果",deliverableRef:[],caveats:limits},
      undefined,undefined,[],undefined,{hostDeliveryGate:gate});
    assert.equal(result.value.code,attempts===1?"rsi_repair":"rsi_blocked");
  });
  await f.tick(); await f.tick(); await f.tick();
  const before=(await f.bot.findTask(id))!;
  assert.equal(before.status,"waiting");
  await f.bot.control({action:"answer",id,text:"跳过"},undefined,true,undefined,actor);
  f.restart();
  await f.tick();
  const task=(await f.bot.findTask(id))!;
  assert.equal(task.revision,before.revision);
  assert.equal(task.workSession,before.workSession);
  assert.equal(attempts,3);
  assert.equal(task.status,"done");
  assert.equal(task.deliveryQuality,"partial");
  assert.deepEqual(task.caveats,limits);
  assert.equal(task.rsi?.repair,undefined);
  assert.equal(task.hadApprovedPartial,undefined);
});

test("a changed request at a blocked repair remains a revision, not a skip",async t=>{
  const f=await fixture(t);
  await f.toggle(true);
  let id="";
  f.onTurn(async task=>{
    if(task.rsi?.kind==="scan"){
      id=(await f.bot.execute(task.id,item("amend"))).value.id;
      return;
    }
    const gate=new HostDeliveryGate(f.store,await f.store.session(task.workSession!),new AbortController().signal,new Redactor());
    await f.bot.execute(id,{action:"complete",text:"整理结果",summary:"整理结果",deliverableRef:[],caveats:["还未核对索引"]},
      undefined,undefined,[],undefined,{hostDeliveryGate:gate});
  });
  await f.tick(); await f.tick(); await f.tick();
  const before=(await f.bot.findTask(id))!;
  assert.equal(before.status,"waiting");
  await f.bot.control({action:"answer",id,text:"不要跳过，改用新的索引重新验证"},undefined,true,undefined,actor);
  const after=(await f.bot.findTask(id))!;
  assert.equal(after.revision,(before.revision||0)+1);
  assert.equal(after.rsi?.repair?.closeout,undefined);
});
