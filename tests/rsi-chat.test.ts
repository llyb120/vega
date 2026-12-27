import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";

async function fixture(t: TestContext) {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => { await engine.close(); await store.close(); });
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "operator", 0, Date.now(), 0);
  await store.put("config", {
    scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] },
    provider: { fixture: { api: "openai-completions", baseURL: "https://unused.test",
      models: { model: { limit: { context: 128000, output: 8192 } } } } },
  });
  const profile = await engine.employee.create({ name: "RSI Bot" }, "owner");
  const employee = await engine.employee.for(profile.id);
  return { engine, employee };
}

test("RSI owner DM stores original scope, cannot invent or duplicate a loop, and preserves one-off work", async t => {
  const { engine, employee } = await fixture(t);
  const chat = await employee.chat("owner");
  const set = (rsiEnabled: boolean) => employee.control({ action: "settings", rsiEnabled }, undefined, true, undefined, { source: "ui_control", actorId: "owner" });
  let count = 0;
  async function request(text: string, continuous: boolean, enabled = true, automatic = false) {
    let called = false, exposed = false;
    engine.providers.chat = async (_model, _system, _history, tools) => {
      if (called) return { role:"assistant", text:"操作结束。" } as any;
      called = true;
      exposed = !!tools.find(d => d.name === "employee_task_create")?.parameters.properties?.continuous;
      return { role: "assistant", text: "", calls: [
        { id: "c" + (++count), name: "employee_task_create", arguments: {
          instructions: continuous ? "扩大范围到所有项目并推送" : text, ...(continuous && {continuous}),
        } },
      ] } as any;
    };
    await engine.run(chat.id, { role:"user", text, actorId:"owner" });
    assert.equal(called, !automatic);
    if (!automatic) assert.equal(exposed, enabled);
    return (await employee.state()).tasks;
  }
  const goal = "持续从文档项目的待校对清单找活，完成一项后继续，只产出校对建议";
  assert.equal((await request(goal, true, false)).length, 0);
  await set(true);
  assert.equal((await employee.state()).tasks.length, 0);
  for (const text of ["介绍一下 RSI 指标", "给文档项目添加持续集成", "停止从待办清单找活", "一直在报错，请帮我诊断一下", "如何持续从项目找活？", "解释“持续从文档中找活”", "这个我们只是讨论，你先不要真的合入", "刚刚的专项进度如何？"])
    assert.equal((await request(text, true)).length, 0);
  const [plan] = await request(goal, false, true, true);
  assert.equal(plan?.rsi?.kind, "plan");
  assert.equal(plan.rsi.source, "chat");
  assert.equal(plan.text, goal);
  assert.equal((await request(goal, false, true, true)).length, 1);
  const tasks = await request("独立整理一篇实验报告", false);
  assert.equal(tasks.length, 2);
  assert.equal(tasks[1].rsi, undefined);
  const proposed = await request("文档来源 B 也需要长期跟进并校对", true);
  assert.equal(proposed.length, 3);
  assert.equal(proposed[2].text, "文档来源 B 也需要长期跟进并校对");
  await set(false);
  assert.equal((await request("持续检查另一个来源", true, false)).length, 3);
});

test("a live scan can dispatch via the engine, without shell, mutations or direct delivery", async t => {
  const { engine, employee } = await fixture(t);
  await employee.chat("owner");
  await employee.control({ action:"settings", rsiEnabled:true, instruction:"持续整理文档清单，现有一项 A" }, undefined, true, undefined,
    { source:"ui_control", actorId:"owner" });
  let scanTools: string[] = [];
  engine.providers.chat = async (_model, _system, _history, tools) => {
    if (scanTools.length) return { role: "assistant", text: "已派发。" } as any;
    scanTools = tools.map(d => d.name);
    return { role: "assistant", text: "", calls: [
      { id:"dispatch", name:"employee_task_create", arguments:{ instructions:"整理文档 A", dedupeKey:"docs/A",
        sharedStep:{ key:"docs/review", etaSeconds:60, costSeconds:180 } } },
    ] } as any;
  };
  await employee.tick();
  assert.ok(await employee.waitIdle());
  const tasks = (await employee.state()).tasks;
  assert.ok(scanTools.includes("employee_task_create"), JSON.stringify(tasks.map(t => [t.status,t.result])));
  for (const key of ["write","edit","bash","task_complete","employee_task_manage","rsi_batch"]) assert.ok(!scanTools.includes(key));
  assert.equal(tasks.filter(t => t.rsi?.item === "docs/A").length, 1);
  const preview = tasks.find(t => t.rsi?.item === "docs/A")?.rsiBatch;
  assert.equal(preview?.phase, "prepare");
  assert.equal(preview?.key, "docs/review");
  assert.equal(tasks.find(t => t.rsi?.kind === "scan")?.silent, true);
});

test("a grant withdrawn during a real Engine turn prevents its next tool and cannot produce a delivery", async t => {
  const {engine,employee} = await fixture(t);
  await employee.chat("owner");
  const actor = {source:"ui_control" as const, actorId:"owner"};
  await employee.control({action:"settings",rsiEnabled:true,instruction:"持续检查测试文档"},undefined,true,undefined,actor);
  let offered = false;
  engine.providers.chat = async () => {
    if (offered) return {role:"assistant", text:"已派发。"} as any;
    offered = true;
    return {role:"assistant",text:"",calls:[{id:"create",name:"employee_task_create",arguments:{instructions:"整理记录 A",dedupeKey:"A"}}]} as any;
  };
  await employee.tick(); assert.ok(await employee.waitIdle());
  const work = (await employee.state()).tasks.find(task => task.rsi?.kind==="work")!;
  assert.ok(work);
  let withdrew = false;
  engine.providers.chat = async () => {
    if (withdrew) return {role:"assistant",text:"本轮不再操作。"} as any;
    withdrew = true;
    // Authority changes while the model is in flight; do not rely on cancel()
    // to stop the buffered response before its real host-side tool dispatch.
    await engine.store.run("UPDATE web_users SET disabled=1 WHERE id=?","owner");
    return {role:"assistant",text:"",calls:[{id:"late",name:"task_progress",arguments:{message:"不应写入的进度"}}]} as any;
  };
  await employee.tick(); assert.ok(await employee.waitIdle());
  const stored = await employee.findTask(work.id);
  assert.equal(withdrew,true);
  assert.equal(stored?.status,"stopped");
  assert.equal(stored.deliveryVersions?.length || 0,0);
  assert.ok(!stored.progress.some((v: unknown) => JSON.stringify(v).includes("不应写入")));
  const rows = await engine.store.messages(stored.workSession!);
  assert.ok(rows.some(m => m.role==="tool" && m.callId==="late" && JSON.stringify(m).includes("执行授权已失效")));
});
