import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { evaluatePhaseVerification, buildPhaseExitSelfCheckNudge, checkCoverage } from "../server/core/agent-phase";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Context } from "../server/core/context";
import { buildCoverageSummary, mergeCoverage, type Coverage } from "../server/core/coverage";
import type { Task } from "../server/core/employee";
import { Engine } from "../server/core/engine";
import { loadTaskBrief, openPhaseCoverage, templateBriefKey } from "../server/core/phase-context";
import { Store, type Message } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { Tools } from "../server/core/tools";
import { Redactor } from "../server/core/util";

const empty = (): Coverage => ({ cycle: "one", since: 0, revision: 0, items: [] });
const checked = (id: string) => ({ id, status: "verified", evidence: id + "筛选" });
const obs: Message[] = [{ role: "tool", name: "browser_eval", seq: 2, text: "订单筛选，库存筛选" }];

test("coverage: atomic deltas, rediscovery, a new dimension and a fresh reverse check", () => {
  assert.deepEqual(checkCoverage(buildCoverageSummary(empty())), ["coverage_empty"]);
  const first = mergeCoverage(empty(), { items: [checked("订单"), { id: "库存" }] }, obs);
  assert.equal(first.items[0].seq, 2);
  assert.equal(mergeCoverage(first, { items: [{ id: "订单" }] }, []), first);
  assert.throws(() => mergeCoverage(first, { review: "未核实就结束" }, []), /待查/);
  assert.throws(() => mergeCoverage(first, { items: [checked("库存"), checked("虚构")] }, obs), /成功工具/);
  assert.equal(first.items[1].status, "pending");
  const done = mergeCoverage(first, { items: [checked("库存")] }, obs);
  assert.deepEqual(checkCoverage(buildCoverageSummary(done)), ["coverage_review"]);
  const reviewed = mergeCoverage(done, { review: "用菜单对照查询参数" }, []);
  assert.deepEqual(checkCoverage(buildCoverageSummary(reviewed)), []);
  const extra = mergeCoverage(reviewed, { items: [{ id: "订单/高级" }, { id: "库存", status: "pending" }] }, []);
  assert.equal(extra.review, undefined);
  assert.deepEqual(buildCoverageSummary(extra).next, ["库存", "订单/高级"]);
  assert.throws(() => mergeCoverage(first, { items: [{ id: "a" }, { id: "a" }] }, []), /重复/);
  assert.throws(() => mergeCoverage(first, { items: [{ id: "库存", status: "blocked" }] }, []), /evidence/);
  assert.throws(() => mergeCoverage(first, { items: Array(65).fill({ id: "同一批" }) }, []), /最多/);
});

test("coverage: old, synthetic, failed or sensitive records cannot satisfy the check", () => {
  for (const override of [{ seq: 1 }, { role: "assistant" }, { error: true }, { name: "task_brief" },
    { name: "vault_get" }, { privateResultRef: "secret" }, { text: JSON.stringify({ ok: false, error: "订单筛选" }) },
    { name: "bash", text: "订单筛选\n[exit code: 1]" }, { name: "bash_poll", text: "[job 5 running]\n订单筛选" }]) {
    assert.throws(() => mergeCoverage({ ...empty(), since: 1 }, { items: [checked("订单")] },
      [{ ...obs[0], ...override }]), /成功工具/);
  }
  const coverage = buildCoverageSummary(mergeCoverage(empty(), {
    items: [{ id: "财务", status: "blocked", evidence: "权限不足" }],
  }, []));
  const ev = { coverage, filesChanged: [], failedCommands: 0, commands: [] };
  const v = evaluatePhaseVerification("code_agent", ev);
  assert.deepEqual(v.unmetChecks, ["coverage_blocked"]);
  assert.equal(buildPhaseExitSelfCheckNudge("code_agent", v, coverage), null);
  assert.equal(buildPhaseExitSelfCheckNudge("browser_agent", evaluatePhaseVerification("browser_agent", ev), coverage), null);
  assert.deepEqual(evaluatePhaseVerification("code_agent", ev, { status: "paused_for_lock" }).unmetChecks, []);
  assert.deepEqual(evaluatePhaseVerification("code_agent", ev, { checkpointed: true }).unmetChecks,
    ["coverage_blocked", "phase_checkpointed"]);
});

async function fixture(t: TestContext) {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => { await engine.close(); await store.close(); });
  const config = {
    model: "p/light", scenes: { lightweight: ["p/light"], computer: ["p/vision"], coding: ["p/code"] },
    provider: { p: { api: "openai-completions", baseURL: "https://unused.test",
      models: Object.fromEntries(["light", "code", "vision"].map(id => [id, {
        modalities: { input: id === "vision" ? ["text", "image"] : ["text"] }, limit: { context: 128000, output: 8192 },
      }])) } },
  };
  await store.put("config", config);
  let views = 0;
  (engine as any).chromeFor = async () => ({ execute: async () => {
    const n = ++views, url = "https://test.invalid/dashboard";
    return { tabTag: "T1", url, pages: [{ url, visibleText: "模块" + n + "筛选" }] };
  } });
  return { engine, store, views: () => views };
}

const call = (id: string, name: string, args: object) => ({ role: "assistant", calls: [{ id, name, arguments: args }] });
const record = (id: string, items: object[], review?: string) => call(id, "task_brief", { op: "coverage", items, review });
const view = (i: number) => call("v" + i, "browser_view", { tab: "T1", screenshot: false });
const answer = { role: "assistant", text: "已完成本批核查。" };
const receipt = (rows: Message[], id: string) => {
  const r = rows.findLast(m => m.role === "tool" && m.callId === id);
  assert.ok(r && !r.error, r?.text);
  return JSON.parse(r.text!.replace(/^\[m\d+\]\s*/, ""));
};

test("ten views sharing one URL: one employee task, one stage and one bounded reminder for the missed view", async t => {
  const { engine, store, views } = await fixture(t);
  const employee = await engine.employee.for((await engine.employee.create({ name: "Coverage" }, "owner")).id);
  const items = Array.from({ length: 10 }, (_, i) => ({ id: "模块" + (i + 1) }));
  let parent = 0, turn = 0;
  engine.providers.chat = async (model, _system, rows, defs) => {
    if (model.selection === "p/light") {
      if (++parent === 1) {
        assert.equal(defs.find(d => d.name === "browser_agent")?.parameters.properties.coverage.type, "boolean");
        return call("inventory", "browser_agent", { task: "查全系统筛选器", coverage: true });
      }
      if (parent === 2) {
        const result = receipt(rows, "inventory");
        assert.equal(result.verificationStatus, "verified");
        assert.equal(result.evidence.visitedUrls.length, 1);
        assert.equal(result.evidence.coverage.verified, 10);
        assert.equal(result.evidence.coverage.reviewed, true);
        return call("plan", "task_progress", { message: "已核实", plan: [{ content: "清点入口", status: "completed" }] });
      }
      assert.equal(parent, 3);
      return call("finish", "task_complete", { evidence: "按入口检查 10 个视图并反查", summary: "核实 10 个视图", deliverableRefs: [] });
    }
    turn++;
    if (turn === 1) {
      assert.match(JSON.stringify(rows), /覆盖检查/);
      return record("list", items);
    }
    if (turn <= 10) return view(turn - 1);
    if (turn === 11) return record("batch", items.slice(0, 9).map(i => checked(i.id)));
    if (turn === 12) {
      assert.deepEqual(receipt(rows, "batch").next, ["模块10"]);
      return answer;
    }
    if (turn === 13) {
      assert.match(JSON.stringify(rows), /coverage_pending/);
      return view(10);
    }
    if (turn === 14) return record("last", [checked("模块10")], "对照导航及视图菜单，没有新增");
    assert.equal(turn, 15);
    return answer;
  };
  const { value } = await employee.execute("", { action: "add", kind: "todo", text: "调查所有筛选器" });
  await employee.update(s => { employee.task(s, value.id).status = "running"; });
  employee.busy.set(value.id, { computer: false, session: "" });
  await employee.run(employee.task(await employee.state(), value.id));
  const state = await employee.state(), task = employee.task(state, value.id);
  assert.equal(task.status, "done", JSON.stringify(task.recovery));
  assert.equal(state.tasks.length, 1);
  assert.equal(views(), 10);
  assert.equal(turn, 15);
  assert.equal((await store.sessionsByStageSource(task.workSession!)).length, 1);
});

for (const mode of ["normal", "incomplete", "contended", "blocked", "no-list", "no-review"] as const) {
  test("phase exit + resume: " + mode, async t => {
    const { engine, store, views } = await fixture(t);
    const parent = await store.newSession({ scene: "lightweight", model: "p/light" });
    let outer = 0, turns = 0, sid = "";
    if (mode === "contended") engine.employee.hasSlotContentionFor = () => true;
    const active = mode !== "normal";
    const remind = ["incomplete", "no-list", "no-review"].includes(mode);
    engine.providers.chat = async (model, _sys, rows, defs) => {
      if (model.selection === "p/light") {
        if (++outer === 1) return call("probe", "browser_agent", { task: "检查筛选器", ...(active && { coverage: true }) });
        const result = receipt(rows, outer === 2 ? "probe" : "again");
        if (outer === 2) {
          sid = result.phaseSession;
          if (!active) {
            assert.equal(result.verificationStatus, "verified");
            assert.equal(result.evidence.coverage, undefined);
          } else {
            assert.equal(result.verificationStatus, "unverified");
            const check = mode === "blocked" ? "coverage_blocked" : mode === "no-list" ? "coverage_empty" :
              mode === "no-review" ? "coverage_review" : "coverage_pending";
            assert.deepEqual(result.unmetChecks, [check]);
          }
          if (mode === "incomplete") return call("again", "browser_agent", { task: "继续", resumePhase: sid });
        } else {
          assert.equal(result.phaseSession, sid);
          assert.equal(result.verificationStatus, "verified");
          assert.equal(result.evidence.coverage.verified, 2);
        }
        return answer;
      }
      turns++;
      const op = defs.find(d => d.name === "task_brief")!.parameters.properties.op;
      assert.equal(op.enum.includes("coverage"), active);
      if (outer === 2) {
        if (turns === 5) {
          assert.match(JSON.stringify(rows), /本阶段已保存的清单摘要/);
          return view(2);
        }
        if (turns === 6) return record("fix", [checked("模块2")], "核查折叠面板");
        return answer;
      }
      if (turns === 1) return view(1);
      if (turns === 2 && active && mode !== "no-list") {
        return record("register", [checked("模块1"), ...(mode === "no-review" ? [] : [
          mode === "blocked" ? { id: "模块2", status: "blocked", evidence: "无权限" } : { id: "模块2" },
        ])]);
      }
      return answer;
    };
    await engine.run(parent.id, { role: "user", text: "检查" });
    assert.equal(turns, (active && mode !== "no-list" ? 3 : 2) + Number(remind) + (outer === 3 ? 3 : 0));
    assert.equal(views(), mode === "incomplete" ? 2 : 1);
    assert.equal((await store.sessionsByStageSource(parent.id)).length, 1);
    const summary = await loadTaskBrief(store, parent.id);
    assert.equal(summary.phases[0].verificationStatus, mode === "incomplete" || !active ? "verified" : "unverified");
    assert.equal((await loadTaskBrief(store, sid)).coverage !== undefined, active);
  });
}

test("same stage survives context compression, but sibling phases and the next cycle start clean", async t => {
  const { store } = await fixture(t);
  const parent = await store.newSession({ scene: "lightweight", model: "p/light", scheduleTemplateId: "repeat" });
  const stage = await store.phaseStage(parent, "browser_agent", "computer", "p/vision", 1);
  const sibling = await store.phaseStage(parent, "browser_agent", "computer", "p/vision", 1);
  const task = { runSeq: 1 } as Task;
  const run = (await openPhaseCoverage(store, stage, task, true, 0))!;
  for (let i = 0; i < 12; i++) {
    await store.append(stage.id, { role: "user", text: "检查页面" });
    await store.append(stage.id, { role: "assistant", calls: [{ id: "c" + i, name: "browser_view", arguments: {} }] });
    await store.append(stage.id, { role: "tool", name: "browser_view", callId: "c" + i, text: "订单筛选" + i + " ".repeat(200) });
    await store.append(stage.id, { role: "assistant", text: "检查结果".repeat(120) });
  }
  await run.update({ items: [checked("订单"), { id: "库存" }] });
  const ctx = await Context.open(store, stage.id);
  const folded = await ctx.compress([{ startRef: "m00001", endRef: "m00007", summary: "已登记相关对象，后续继续检查工作清单。".repeat(4) }]);
  assert.equal(folded.length, 1);
  const last = await store.lastSeq(stage.id);
  const restored = (await openPhaseCoverage(store, stage, task, false, last))!;
  assert.deepEqual(buildCoverageSummary(restored.state).next, ["库存"]);
  assert.equal(restored.state.items[0].status, "verified");
  assert.equal(await openPhaseCoverage(store, sibling, task, false, last), undefined);
  assert.equal((await loadTaskBrief(store, templateBriefKey("repeat"))).coverage, undefined);
  assert.deepEqual((await loadTaskBrief(store, parent.id)).notes, []);
  const next = (await openPhaseCoverage(store, stage, { runSeq: 2 } as Task, true, last))!;
  assert.equal(next.state.items.length, 0);
  await assert.rejects(next.update({ items: [checked("订单")] }), /成功工具/);
});

test("read-only code research can record host progress without granting writes or storing credentials", async t => {
  const { engine, store } = await fixture(t);
  const parent = await store.newSession({ scene: "lightweight", model: "p/light" });
  const stage = await store.phaseStage(parent, "code_agent", "coding", "p/code", 1);
  stage.readOnly = true;
  const config = await engine.config();
  const tools = await Tools.create(engine, stage, config, new AbortController().signal, () => {});
  const model = await engine.catalog.resolve(config, "p/code");
  const submit = (args: object) => tools.execute({ id: "test", name: "task_brief", arguments: args }, model);
  await assert.rejects(submit({ op: "coverage" }), /未开启/);
  tools.coverage = await openPhaseCoverage(store, stage, undefined, true, 0);
  const defs = await tools.definitions();
  assert.deepEqual(defs.find(d => d.name === "task_brief")!.parameters.properties.op.enum, ["read", "coverage"]);
  assert(!defs.some(d => ["write", "edit", "bash"].includes(d.name)));
  await assert.rejects(submit({ op: "set", key: "no", content: "no" }), /只读/);
  const redactor = new Redactor();
  redactor.add("not-for-the-brief");
  engine.redactors.set(parent.id, redactor);
  await assert.rejects(submit({ op: "coverage", items: [{ id: "not-for-the-brief" }] }), /凭据/);
  assert.equal(tools.coverage!.state.items.length, 0);
  await store.append(stage.id, { role: "tool", name: "read", callId: "read", text: "订单筛选" });
  const result = await submit({ op: "coverage", items: [checked("订单")], review: "反查引用" });
  assert.equal(result.value.verified, 1);
  assert.equal(result.value.items, undefined);
  assert.equal((await submit({ op: "coverage", offset: 0 })).value.items[0].id, "订单");
  assert.deepEqual((await loadTaskBrief(store, parent.id)).notes, []);
});

test("a new user instruction interrupts a pending inventory before any automatic follow-up", { timeout: 6000 }, async t => {
  const { engine, store, views } = await fixture(t);
  const parent = await store.newSession({ scene: "lightweight", model: "p/light" });
  let outer = 0, inner = 0;
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  engine.providers.chat = async (model, _s, rows, _defs, signal) => {
    if (model.selection === "p/light") {
      if (++outer === 1) return call("phase", "browser_agent", { task: "盘点", coverage: true });
      const res = receipt(rows, "phase");
      assert.equal(res.status, "interrupted_by_steer");
      assert.equal(res.evidence.coverage.pending, 1);
      return answer;
    }
    if (++inner === 1) return record("pending", [{ id: "订单" }]);
    entered();
    await new Promise<void>((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    return answer;
  };
  const running = engine.run(parent.id, { role: "user", text: "盘点所有页面" });
  await ready;
  engine.steer(parent.id, { role: "user", text: "先停止盘点，等我指示" });
  await running;
  assert.equal(outer, 2);
  assert.equal(inner, 2);
  assert.equal(views(), 0);
});

test("coverage is bounded in replies and removed with the owning session", async t => {
  const { store } = await fixture(t);
  const parent = await store.newSession({ scene: "lightweight", model: "p/light" });
  const stage = await store.phaseStage(parent, "browser_agent", "computer", "p/vision", 1);
  const state = (await openPhaseCoverage(store, stage, undefined, true, 0))!;
  for (let start = 0; start < 100; start += 50) {
    await state.update({ items: Array.from({ length: 50 }, (_, i) => ({ id: "视图" + (start + i) })) });
  }
  const summary = buildCoverageSummary(state.state);
  assert.equal(summary.total, 100);
  assert.equal(summary.next.length, 8);
  await store.deleteSession(parent.id);
  assert.equal((await loadTaskBrief(store, stage.id)).coverage, undefined);
});
