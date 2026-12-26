import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Employee, type Task } from "../server/core/employee";
import { HostDeliveryGate } from "../server/core/host-delivery-gate";
import { Store } from "../server/core/store";
import { Redactor } from "../server/core/util";
import { Vault } from "../server/core/vault";

const instruction = "持续从测试项目的待办清单找活，独立处理每项";
const actor = { source: "ui_control" as const, actorId: "owner" };
const item = (key: string) => ({ action: "add", kind: "todo", text: "整理测试项目的记录 " + key, key });

// Exercise the real settings, scheduler, persisted task transitions and delivery gate.
// Only model turns and wall time are simulated. tick() is the only source of wakeups.
async function fixture(t: TestContext) {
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
    for (const key of ["A", "B"]) await f.bot.execute(task.id, item(key));
  });
  await f.tick(await f.due());

  // Let B prepare before A becomes ready. A goes first and must be resumed as
  // the leader even when the process restarts before it executes the build.
  let releaseA = () => {}, releaseB = () => {};
  const preparedB = new Promise<void>(resolve => { releaseA = resolve; });
  const readyA = new Promise<void>(resolve => { releaseB = resolve; });
  f.onTurn(async task => {
    const a = task.rsi?.item === "A";
    const req = { key: "project/build", version: task.id, input: "commit-" + task.id, costSeconds: 480 };
    if (a) await preparedB;
    else {
      try { await f.bot.rsiBatch(task.id, task.workSession!, { ...req, op: "prepare", etaSeconds: 30 }); }
      finally { releaseA(); }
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

test("ordinary work gets the first slot and four short tasks can trigger another search while a fifth is blocked", async t => {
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
  const early = await f.due();
  assert.ok(early < fallback);
  await f.tick(early);
  assert.equal(scans, 2);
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
