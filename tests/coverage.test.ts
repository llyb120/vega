import { fixturePacket, fixtureReview } from "./model-text-fixture";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { extractFinalPhaseText, evaluatePhaseVerification, buildPhaseExitSelfCheckNudge, checkCoverage } from "../server/core/agent-phase";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Context } from "../server/core/context";
import { buildCoverageSummary, coverageAnchors, mergeCoverage, receiptDigest, EVIDENCE_LIMIT, type Coverage, type CoverageIssue } from "../server/core/coverage";
import type { Task } from "../server/core/employee";
import { Engine } from "../server/core/engine";
import { BrowserCheckPool, mainCoverage, executePhaseContextTool, loadTaskBrief, openPhaseCoverage, recordPhaseInBrief, templateBriefKey } from "../server/core/phase-context";
import { Store, type Message } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { Tools } from "../server/core/tools";
import { Redactor } from "../server/core/util";
import { ensureTaskRequirementSet } from "../server/core/task-requirements";
import { SOURCE_QUESTIONS_PROMPT, SOURCE_QUESTIONS_URLS } from "./source-question-fixture";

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
  return fixturePacket(r.text!.replace(/^\[m\d+\]\s*/, ""));
};

test("ten views sharing one URL: one lightweight session, one stage and one bounded reminder for the missed view", async t => {
  const { engine, store, views } = await fixture(t);
  const session = await store.newSession({scene:"lightweight", model:"p/light"});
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
        return {role:"assistant",text:"核实 10 个视图"};
      }
      throw Error("unexpected extra turn");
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
  await engine.run(session.id, {role:"user",text:"调查所有筛选器"});
  assert.equal(parent, 2);
  assert.equal(views(), 10);
  assert.equal(turn, 15);
  assert.equal((await store.sessionsByStageSource(session.id)).length, 1);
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
  const legacy=defs.find(d=>d.name==="task_brief")!.parameters.properties;
  assert.deepEqual(legacy.op.enum,["read","coverage"]);
  assert.equal(legacy.items.description,"op=coverage 本阶段增量。先批量登记稳定 id，后续只传变化。verified 引用本阶段已返回工具的短原文或截图 URL，blocked 写原因。省略 items 和 review 可分页读。");
  assert.deepEqual(legacy.items.items.properties.evidence,{type:"string",maxLength:240});
  assert.equal(legacy.items.items.properties.sources,undefined);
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
  assert.deepEqual(result.value.matchedSources,[{id:"订单",ref:stage.id+"#"+tools.coverage!.state.items[0].seq}]);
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

for (const interrupted of [false, true]) {
  test("async research checks ten views in one inventory, " + (interrupted ? "resumes the missing view" : "returns with the last batch"), { timeout: 15000 }, async t => {
    const { engine, store, views } = await fixture(t);
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "admin", 0, Date.now(), 0);
    const employee = await engine.employee.for((await engine.employee.create({ name: "Inventory" }, "owner")).id);
    await employee.updateProfile(p => { p.deliveryReviewEnabled = true; });
    await employee.control({ action: "settings", useNewScheduler: true }, undefined, true, undefined, { source: "ui_control", actorId: "owner" });
    const items = Array.from({ length: 10 }, (_, i) => ({ id: "模块" + (i + 1) }));
    const result = "十个视图均已核实，模块10还支持按状态筛选。";
    const reverse = "对照导航与面板入口，未发现其他视图";
    let main = 0, specialist = 0, reviews = 0, stage = "";
    const events: any[] = [];
    const snapshots: any[] = [];
    if (interrupted) engine.employee.hasSlotContentionFor = () => true;
    engine.providers.chat = async (model, system, rows, defs, _signal, _emit, _key, _cache, _defer, _scope, scene) => {
      if (scene === "delivery-review") { throw Error("retired independent model audit invoked"); }
      if (model.selection === "p/light") {
        if (++main === 1) {
          assert.match(system, /同一范围只派一个/);
          assert.doesNotMatch(system + JSON.stringify(rows), /多步骤、复杂或/);
          return call("inventory", "delegate", { scene: "computer", scope: "app", task: "查全所有筛选器", coverage: true });
        }
        const row = rows.findLast(m => m.text?.includes("[专家回执"));
        const packet = row!.text!.slice(row!.text!.indexOf("\n") + 1);
        assert(!packet.startsWith("{"), "new scheduler must transmit the expert receipt as model text");
        const event = fixturePacket(packet);
        events.push(event);
        if (interrupted && main === 2) {
          stage = event.phaseSession;
          return call("resume", "send_message", { target: event.workId, message: "只补查模块10并反查" });
        }
        if (main > 3) throw Error("unexpected coordinator call");
        return call("done", "task_complete", { summary: result, evidence: result, deliverableRefs: [] });
      }
      specialist++;
      const schema = defs.find(d => d.name === "task_brief")?.parameters.properties;
      assert(schema?.result);
      if (specialist === 1) return record("scope", items);
      if (views() < 9) return view(views() + 1);
      if (interrupted && specialist === 11) return record("partial", items.slice(0, 9).map(i => checked(i.id)));
      if (interrupted && specialist === 12) return answer;
      if (views() === 9) return view(10);
      if (specialist > (interrupted ? 14 : 12)) throw Error("unnecessary summary turn");
      return call("last", "task_brief", { op: "coverage", items: items.slice(interrupted ? 9 : 0).map(i => checked(i.id)),
        review: reverse, result });
    };
    const { value } = await employee.execute("", { action: "add", kind: "todo", text: "调查整个系统中所有的筛选器" });
    await employee.update(s => { employee.task(s, value.id).status = "running"; });
    employee.busy.set(value.id, { computer: false, session: "" });
    await employee.run(employee.task(await employee.state(), value.id));
    const state = await employee.state(), task = employee.task(state, value.id);
    const root = await store.session(task.workSession!);
    const log = await store.messages(root.id);
    assert.equal(task.status, "done", JSON.stringify([task.recovery, log.slice(-3).map(m => m.text?.slice(-220))]));
    assert.equal(state.tasks.length, 1);
    assert.equal((await store.sessionsByStageSource(root.id)).length, 1);
    assert(!log.some(m => m.name === "task_progress"));
    assert.equal(views(), 10);
    assert.equal(main, interrupted ? 3 : 2);
    assert.equal(specialist, interrupted ? 14 : 12);
    assert.equal(reviews, 0);
    const final = events.at(-1);
    if (interrupted) {
      assert.equal(events[0].verificationStatus, "unverified");
      assert.deepEqual(events[0].evidence.coverage.next, ["模块10"]);
      assert.equal(final.phaseSession, stage);
      assert.equal(final.workId, events[0].workId);
    }
    assert.equal(final.result, result);
    assert.equal(final.evidence.coverage.verified, 10);
    assert.equal(final.evidence.coverage.reviewed, true);
    assert.equal(final.evidence.coverage.items, undefined);
    const brief=await loadTaskBrief(store,final.phaseSession);
    assert.equal(brief.coverage?.review,reverse);
    assert.equal(brief.coverage?.items.filter(item=>item.status==="verified").length,10);
    const read = (section: string) => executePhaseContextTool(store, root, { op: "read_phase", phaseSession: final.phaseSession, section });
    assert.equal((await read("result")).value.result, result);
    assert.equal((await read("evidence")).value.evidence.coverage.verified, 10);
  });
}

test("actual async specialist handoff links an exact long browser value in one main completion without extra rounds", {timeout:30000}, async t=>{
  const {engine,store}=await fixture(t);
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
  const employee=await engine.employee.for((await engine.employee.create({name:"Claim handoff"},"owner")).id);
  await employee.control({action:"settings",useNewScheduler:true},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
  const url="https://example.invalid/prices",nativeQuote="价目页：基础档月付8元、年付80元。",toolQuote="示例模型倍率0.6×";
  const claim1="基础档月付8元、年付80元。",claim2="示例模型倍率0.6×（仅工具输出，未独立核对）。";
  let views=0,main=0,specialist=0,projection="",nativeRef="",toolRef="";
  // A real Engine/Store/task/coordinator fixture; only browser/provider
  // inputs are synthetic, no remote access and no actual model request.
  (engine as any).chromeFor=async()=>({execute:async(_session:string,_cwd:string,a:any)=>{
    views++;
    if(a.operation==="browser_view")return {tab:"T1",snapshotId:"native-s1",url,text:nativeQuote,
      queryText:{scope:"all",scannedNodes:8000,matchedBlocks:2,returnedBlocks:1,scanLimited:true,outputLimited:true,framesQueried:1,framesOmitted:1}};
    assert.equal(a.operation,"browser_eval");
    return {tab:"T1",pageUrl:url,value:["a".repeat(2055)+toolQuote]};
  }});
  engine.providers.chat=async(model,system,rows,defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
    assert(!/delivery-(?:review|preview)|^audit:/.test(scene||""));
    if(model.selection==="p/light"){
      if(++main===1){
        const completion=defs.find(d=>d.name==="task_complete")?.parameters.properties?.coverage as any;
        assert.ok(completion?.items?.properties?.claim);
        assert.match(system+" "+JSON.stringify(rows),/<本版 summary 或正文逐字完整短句>/,"claim example must reach the actual main task before dispatch");
        return call("delegate","delegate",{scene:"computer",scope:"prices",task:"查两个已知主题：套餐价格、模型倍率",coverage:true});
      }
      assert.equal(main,2);
      const host=rows.findLast(m=>m.role==="user"&&m.text?.includes("专家回执，仅供核验"))!;
      projection=host.text!;
      // The model sees the actual exact references and the concrete same-call
      // format. Read the raw synthetic row only to extract references robustly;
      // assert they are both present in the real model-facing projection.
      const actual=await store.session(host.phaseWork!.stage!);
      const stage=actual.id;
      const stageRows=await store.messages(stage);
      nativeRef=stage+"#"+stageRows.find(r=>r.name==="browser_view"&&r.role==="tool")!.seq;
      toolRef=stage+"#"+stageRows.find(r=>r.name==="browser_eval"&&r.role==="tool")!.seq;
      for(const marker of [nativeRef,toolRef,"native_page_candidate","tool_output","queryLimits","scope: all","scanLimited: true","outputLimited: true","实际返回的完整短句仍可引用",nativeQuote,"task_complete.coverage","<本版 summary 或正文逐字完整短句>","不为此新增调用"])assert(projection.includes(marker),marker+" absent from actual main context");
      return call("done","task_complete",{summary:claim1+claim2,deliverableRefs:[],
        evidence:"套餐："+nativeRef+"；倍率（仅工具输出）："+toolRef,
        coverage:[{id:"套餐价格",claim:claim1,ref:nativeRef,evidence:nativeQuote},
          {id:"模型倍率",claim:claim2,ref:toolRef,evidence:toolQuote}]});
    }
    specialist++;
    if(specialist===1){
      assert.match(JSON.stringify(rows),/browser_view\(query=实际关键词,scope=all,screenshot=false\)/);
      assert.match(JSON.stringify(rows),/未命中或扫描\/输出受限不代表不存在/);
      assert(!system.includes("scope=all,screenshot=false"),"native research preference must remain in dynamic model input");
      return record("scope",[{id:"套餐价格"},{id:"模型倍率"}]);
    }
    if(specialist===2)return call("native","browser_view",{tab:"T1",query:"价目页",screenshot:false});
    if(specialist===3)return call("tool","browser_eval",{tab:"T1",code:"String('示例模型倍率0.6×')"});
    assert.equal(specialist,4);
    return call("finish","task_brief",{op:"coverage",items:[
      {id:"套餐价格",status:"verified",evidence:nativeQuote},
      {id:"模型倍率",status:"verified",evidence:toolQuote}
    ],review:"按指定两项范围与实际工具回执反向核对",result:claim1+claim2});
  };
  const {value}=await employee.execute("",{action:"add",kind:"todo",text:"调查套餐价格与模型倍率"});
  await employee.update(s=>{employee.task(s,value.id).status="running";});
  employee.busy.set(value.id,{computer:false,session:""});
  await employee.run(employee.task(await employee.state(),value.id));
  const task=employee.task(await employee.state(),value.id),root=await store.session(task.workSession!);
  assert.equal(task.status,"done",JSON.stringify(task.waiting||task.result));assert.equal(main,2);assert.equal(specialist,4);assert.equal(views,2);
  assert(!root.frozenSystem?.includes("本版 summary 或正文逐字完整短句"),"dynamic guidance unexpectedly changed permanent system prefix");
  const {readDeliveryVersion}=await import("../server/core/delivery-versions");
  const selected=await readDeliveryVersion(store,employee.employeeId,task,task.deliveryVersions!.at(-1)!.id);
  assert.ok(selected&&"text" in selected&&selected.hostAcceptance);
  const {readTaskPerformance}=await import("../server/core/task-performance");
  const perf=await readTaskPerformance(store,employee.employeeId,"owner",task,{id:"owner"});
  assert.equal(perf.completionAssociations?.matchStatus,"matched");
  assert.deepEqual(perf.completionAssociations?.matchedSubmission,{coverageItems:2,claimFields:2,nonemptyStringClaimFields:2});
  assert.deepEqual(perf.completionAssociations?.frozenVersion,{claimCount:2,pairedClaimCount:2});

  assert.equal(selected.hostAcceptance.coverage?.sourceAssociationCount,1);
  assert.equal(selected.hostAcceptance.coverage?.toolOutputAssociationCount,1);
  assert.equal(selected.hostAcceptance.coverage?.programVerifiedCount,0);
  assert.equal(selected.hostAcceptance.coverage?.evidenceCount,0,"open-topic citation is not mechanical result proof");
  const claims=selected.hostRequirementClaims||[];
  assert.deepEqual(claims.map(c=>[c.text,c.citationState]).sort(),[[claim1,"native_observation"],[claim2,"tool_output"]].sort());
});

test("frozen matched delivery diagnostics recognize repeated literals without upgrading proof", {timeout:30000}, async t=>{
  const {engine,store}=await fixture(t);
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
  const employee=await engine.employee.for((await engine.employee.create({name:"Claim diagnostics"},"owner")).id);
  await employee.control({action:"settings",useNewScheduler:true},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
  const url="https://example.invalid/prices",nativeQuote="价目页：基础档月付8元、年付80元。",toolQuote="示例模型倍率0.6×";
  const claim1="基础档月付8元、年付80元。",claim2="示例模型倍率0.6×（仅工具输出，未独立核对）。";
  let views=0,main=0,specialist=0,projection="",nativeRef="",toolRef="";
  // A real Engine/Store/task/coordinator fixture; only browser/provider
  // inputs are synthetic, no remote access and no actual model request.
  (engine as any).chromeFor=async()=>({execute:async(_session:string,_cwd:string,a:any)=>{
    views++;
    if(a.operation==="browser_view")return {tab:"T1",snapshotId:"native-s1",url,text:nativeQuote,
      queryText:{scope:"all",scannedNodes:8000,matchedBlocks:2,returnedBlocks:1,scanLimited:true,outputLimited:true,framesQueried:1,framesOmitted:1}};
    assert.equal(a.operation,"browser_eval");
    return {tab:"T1",pageUrl:url,value:["a".repeat(2055)+toolQuote,toolQuote]};
  }});
  engine.providers.chat=async(model,system,rows,defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
    assert(!/delivery-(?:review|preview)|^audit:/.test(scene||""));
    if(model.selection==="p/light"){
      if(++main===1){
        const completion=defs.find(d=>d.name==="task_complete")?.parameters.properties?.coverage as any;
        assert.ok(completion?.items?.properties?.claim);
        assert.match(system+" "+JSON.stringify(rows),/<本版 summary 或正文逐字完整短句>/,"claim example must reach the actual main task before dispatch");
        return call("delegate","delegate",{scene:"computer",scope:"prices",task:"查两个已知主题：套餐价格、模型倍率",coverage:true});
      }
      assert.equal(main,2);
      const host=rows.findLast(m=>m.role==="user"&&m.text?.includes("专家回执，仅供核验"))!;
      projection=host.text!;
      // The model sees the actual exact references and the concrete same-call
      // format. Read the raw synthetic row only to extract references robustly;
      // assert they are both present in the real model-facing projection.
      const actual=await store.session(host.phaseWork!.stage!);
      const stage=actual.id;
      const stageRows=await store.messages(stage);
      nativeRef=stage+"#"+stageRows.find(r=>r.name==="browser_view"&&r.role==="tool")!.seq;
      toolRef=stage+"#"+stageRows.find(r=>r.name==="browser_eval"&&r.role==="tool")!.seq;
      for(const marker of [nativeRef,toolRef,"native_page_candidate","tool_output","queryLimits","scope: all","scanLimited: true","outputLimited: true","实际返回的完整短句仍可引用",nativeQuote,"task_complete.coverage","<本版 summary 或正文逐字完整短句>","不为此新增调用"])assert(projection.includes(marker),marker+" absent from actual main context");
      return call("done","task_complete",{summary:claim1+claim2,deliverableRefs:[],
        evidence:"套餐："+nativeRef+"；倍率（仅工具输出）："+toolRef,
        coverage:[{id:"套餐价格",claim:claim1,ref:nativeRef,evidence:nativeQuote},
          {id:"模型倍率",claim:claim2,ref:toolRef,evidence:toolQuote}]});
    }
    specialist++;
    if(specialist===1){
      assert.match(JSON.stringify(rows),/browser_view\(query=实际关键词,scope=all,screenshot=false\)/);
      assert.match(JSON.stringify(rows),/未命中或扫描\/输出受限不代表不存在/);
      assert(!system.includes("scope=all,screenshot=false"),"native research preference must remain in dynamic model input");
      return record("scope",[{id:"套餐价格"},{id:"模型倍率"}]);
    }
    if(specialist===2)return call("native","browser_view",{tab:"T1",query:"价目页",screenshot:false});
    if(specialist===3)return call("tool","browser_eval",{tab:"T1",code:"String('示例模型倍率0.6×')"});
    assert.equal(specialist,4);
    return call("finish","task_brief",{op:"coverage",items:[
      {id:"套餐价格",status:"verified",evidence:nativeQuote},
      {id:"模型倍率",status:"verified",evidence:toolQuote}
    ],review:"按指定两项范围与实际工具回执反向核对",result:claim1+claim2});
  };
  const {value}=await employee.execute("",{action:"add",kind:"todo",text:"调查套餐价格与模型倍率"});
  await employee.update(s=>{employee.task(s,value.id).status="running";});
  employee.busy.set(value.id,{computer:false,session:""});
  await employee.run(employee.task(await employee.state(),value.id));
  const task=employee.task(await employee.state(),value.id),root=await store.session(task.workSession!);
  assert.equal(task.status,"done",JSON.stringify(task.waiting||task.result));assert.equal(main,2);assert.equal(specialist,4);assert.equal(views,2);
  assert(!root.frozenSystem?.includes("本版 summary 或正文逐字完整短句"),"dynamic guidance unexpectedly changed permanent system prefix");
  const {readDeliveryVersion}=await import("../server/core/delivery-versions");
  const selected=await readDeliveryVersion(store,employee.employeeId,task,task.deliveryVersions!.at(-1)!.id);
  assert.ok(selected&&"text" in selected&&selected.hostAcceptance);
  const {readTaskPerformance}=await import("../server/core/task-performance");
  const perf=await readTaskPerformance(store,employee.employeeId,"owner",task,{id:"owner"});
  assert.equal(perf.completionAssociations?.matchStatus,"matched");
  assert.deepEqual(perf.completionAssociations?.matchedSubmission,{coverageItems:2,claimFields:2,nonemptyStringClaimFields:2});
  assert.deepEqual(perf.completionAssociations?.frozenVersion,{claimCount:2,pairedClaimCount:1});
  let authorizations=0;
  const diagnostic=await readTaskPerformance(store,employee.employeeId,"owner",task,{id:"owner",
    authorizeAssociationDiagnostics:async()=>{authorizations++;return true;}});
  assert.ok(authorizations>0);
  assert.deepEqual(diagnostic.completionAssociations?.citationDiagnostics,[{claimOrdinal:2,sourceStatus:"quote_repeated"}]);
  assert.doesNotMatch(JSON.stringify(diagnostic),/示例模型倍率0.6|aaaaaaaaaa|native-s1/);
  const denied=await readTaskPerformance(store,employee.employeeId,"owner",task,{id:"owner",authorizeAssociationDiagnostics:async()=>false});
  assert.equal(denied.completionAssociations?.citationDiagnostics,null);
  const otherViewer=await readTaskPerformance(store,employee.employeeId,"owner",task,{id:"another",authorizeAssociationDiagnostics:async()=>true});
  assert.equal(otherViewer.completionAssociations?.citationDiagnostics,null);
  const split=toolRef.lastIndexOf("#"),stageId=toolRef.slice(0,split),seq=Number(toolRef.slice(split+1));
  const original=(await store.message(stageId,seq))!;
  const liveGuard=new Redactor();liveGuard.add(toolQuote);
  for(const blockedSession of [root.id,stageId]){
    const hidden=await readTaskPerformance(store,employee.employeeId,"owner",task,{id:"owner",
      authorizeAssociationDiagnostics:async()=>true,sourceRedactor:sid=>sid===blockedSession?liveGuard:undefined});
    assert.deepEqual(hidden.completionAssociations?.citationDiagnostics,[{claimOrdinal:2,sourceStatus:"source_unavailable"}]);
    assert.doesNotMatch(JSON.stringify(hidden),/示例模型倍率0.6/);
  }
  // Substitution with the same current URL/quote cannot explain the old
  // frozen version: even changed payload that would link now stays unknown.
  await store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify({...original,text:JSON.stringify({ok:true,value:toolQuote})}),stageId,seq);
  const changed=await readTaskPerformance(store,employee.employeeId,"owner",task,{id:"owner",authorizeAssociationDiagnostics:async()=>true});
  assert.deepEqual(changed.completionAssociations?.citationDiagnostics,[{claimOrdinal:2,sourceStatus:"source_unavailable"}]);
  await store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify(original),stageId,seq);
  // If a saved submission changes while diagnostics are being computed,
  // suppress the result rather than reporting a mixed version.
  const savedCoverage=store.performanceCompletionCoverage.bind(store);let reads=0;
  store.performanceCompletionCoverage=async(...args:Parameters<typeof savedCoverage>)=>{
    const result=await savedCoverage(...args);
    if(++reads===2&&result)return result.slice(0,1);
    return result;
  };
  try{
    const inconsistent=await readTaskPerformance(store,employee.employeeId,"owner",task,{id:"owner",authorizeAssociationDiagnostics:async()=>true});
    assert.equal(inconsistent.completionAssociations?.citationDiagnostics,null);
  }finally{store.performanceCompletionCoverage=savedCoverage;}
  assert.equal(main,2);assert.equal(specialist,4);assert.equal(views,2);

  assert.equal(selected.hostAcceptance.coverage?.sourceAssociationCount,1);
  assert.equal(selected.hostAcceptance.coverage?.toolOutputAssociationCount,0);
  assert.equal(selected.hostAcceptance.coverage?.programVerifiedCount,0);
  assert.equal(selected.hostAcceptance.coverage?.evidenceCount,0,"open-topic citation is not mechanical result proof");
  const claims=selected.hostRequirementClaims||[];
  assert.deepEqual(claims.map(c=>[c.text,c.citationState]).sort(),[[claim1,"native_observation"],[claim2,"unlinked"]].sort());
});

test("only a complete and verified inventory may return with a report", async t => {
  const { engine, store } = await fixture(t);
  const parent = await store.newSession({ scene: "lightweight", model: "p/light", asyncCoordinator: true });
  const stage = await store.phaseStage(parent, "code_agent", "coding", "p/code", 1);
  stage.readOnly = true;
  const config = await engine.config();
  const tools = await Tools.create(engine, stage, config, new AbortController().signal, () => {});
  tools.coverage = await openPhaseCoverage(store, stage, undefined, true, 0);
  const model = await engine.catalog.resolve(config, "p/code");
  const finish = (fields: object) => tools.execute({ id: "c", name: "task_brief",
    arguments: { op: "coverage", result: "核对结果", ...fields } }, model);
  await assert.rejects(finish({ items: [checked("订单")] }), /查漏依据/);
  await assert.rejects(finish({ items: [checked("订单")], review: "反查" }), /成功工具/);
  await assert.rejects(finish({ items: [{ id: "库存" }], review: "反查" }), /待查/);
  assert(!(await finish({ items: [{ id: "库存", status: "blocked", evidence: "权限不足" }], review: "反查" })).stop);
  await store.append(stage.id, { role: "tool", name: "read", text: "库存筛选" });
  tools.batchCalls = [{ id: "a", name: "read", arguments: {} }, { id: "c", name: "task_brief", arguments: {} }];
  await assert.rejects(finish({ items: [checked("库存")], review: "反查" }), /单独提交/);
  tools.batchCalls = undefined;
  const result = await finish({ items: [checked("库存")], review: "反查" });
  assert(result.stop && result.value.coverageFinished);
  assert(!JSON.stringify((await loadTaskBrief(store, stage.id)).coverage).includes("核对结果"));
  const writable = await store.phaseStage(parent, "code_agent", "coding", "p/code", 2);
  const code = await Tools.create(engine, writable, config, new AbortController().signal, () => {});
  code.coverage = await openPhaseCoverage(store, writable, undefined, true, 0);
  assert.equal((await code.definitions(model)).find(d => d.name === "task_brief")?.parameters.properties.result, undefined);
  await assert.rejects(code.execute({ id: "bad", name: "task_brief",
    arguments: { op: "coverage", items: [], review: "反查", result: "尝试跳过验证" } }, model));
});

test("general acceptance coverage can cite edits, test batches and UI checks only on the new scheduler", () => {
  const items = ["变更文件", "登录流程", "登出流程", "页面对比"].map(id => ({ id, evidence: id, status: "verified" }));
  const rows: Message[] = [
    { role: "tool", name: "edit", seq: 1, text: "变更文件" },
    { role: "tool", name: "bash", seq: 2, text: JSON.stringify({ exitCode: 0, stdout: "登录流程、登出流程" }) },
    { role: "tool", name: "ui_spec_check", seq: 3, text: JSON.stringify({ failed: 0, checked: "页面对比" }) },
  ];
  const delta = { items, review: "对照验收条件、测试列表和视觉规范" };
  assert.throws(() => mergeCoverage(empty(), delta, rows));
  assert.deepEqual(mergeCoverage(empty(), delta, rows, true).items.map(i => i.seq), [1, 2, 2, 3]);
  rows[2].text = JSON.stringify({ failed: 1, checked: "页面对比" });
  const partial = mergeCoverage(empty(), delta, rows, true);
  assert.deepEqual(partial.items.map(i => i.seq), [1, 2, 2, undefined]);
  assert.deepEqual(buildCoverageSummary(partial).next, ["页面对比"]);
  assert.equal(partial.review, undefined);
});

test("mixed citations retain only literal anchors and never turn a failed batch item into evidence", () => {
  const rows: Message[] = [
    { role: "tool", name: "browser_view", seq: 1, text: "版本号 2026-12-14", images: [{ mime: "image/png", url: "/api/files/one.png" }] },
    { role: "tool", name: "browser_view", seq: 2, text: "不可验证的历史旧版本", error: true },
  ];
  const partial = mergeCoverage(empty(), { items: [
    { id: "说明", status: "verified", evidence: "推断「版本号 2026-12-14」" },
    { id: "截图", status: "verified", evidence: "截图 /api/files/one.png" },
    { id: "旧版本", status: "verified", evidence: "据称「不可验证的历史旧版本」" },
  ], review: "检查过", result: "试图结束" }, rows, true);
  assert.equal(partial.review, undefined);
  assert.deepEqual(partial.items.map(i => i.evidence), ["版本号 2026-12-14", "/api/files/one.png", undefined]);
  assert.deepEqual(buildCoverageSummary(partial).next, ["旧版本"]);
  const review = "对照导航反查".repeat(70);
  const blocked = mergeCoverage(partial, { items: [{ id: "旧版本", status: "blocked", evidence: "超时" }], review }, rows, true);
  assert.equal(blocked.review, review);
  assert.deepEqual(checkCoverage(buildCoverageSummary(blocked)), ["coverage_blocked"]);
  assert.throws(() => mergeCoverage(partial, { review }, rows), /300/);
});

test("final coverage may share a batch with independent cleanup, only successful acknowledgement closes", async t => {
  const { engine, store } = await fixture(t);
  const parent = await store.newSession({ scene: "lightweight", model: "p/light", asyncCoordinator: true });
  const stage = await store.phaseStage(parent, "browser_agent", "computer", "p/vision", 1);
  const config = await engine.config();
  const tools = await Tools.create(engine, stage, config, new AbortController().signal, () => {});
  tools.coverage = await openPhaseCoverage(store, stage, undefined, true, 0);
  await store.append(stage.id, { role: "tool", name: "browser_view", text: "订单筛选" });
  const model = await engine.catalog.resolve(config, "p/vision");
  const calls = [
    { id: "a", name: "task_brief", arguments: { op: "coverage", items: [checked("订单")], review: "核对导航", result: "报告" } },
    { id: "b", name: "browser_tabs", arguments: { action: "close", tab: "T1" } },
  ];
  const offered = new Set(calls.map(c => c.name));
  const order: number[] = [];
  const outcomes = await engine.batch(tools, calls, model, offered, i => order.push(i));
  assert.deepEqual(order, [1, 0], JSON.stringify(outcomes));
  assert.equal(outcomes[0].value.coverageFinished, true);
  const log: Message[] = [{ role: "assistant", calls }, ...calls.map((c, i) => ({
    role: "tool" as const, name: c.name, callId: c.id, text: JSON.stringify(outcomes[i].value),
  }))];
  assert.equal(extractFinalPhaseText(log), "报告");
  log[2].error = true;
  assert.notEqual(extractFinalPhaseText(log), "报告");
  (engine as any).chromeFor = async () => ({ execute: async () => { throw Error("close failed"); } });
  const failed = await engine.batch(tools, calls, model, offered);
  assert(failed[0].error && !failed[0].stop);
});

test("private coverage experts share one bridge and limit opens while allowing navigation and explicit screenshots", async t => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  const bridge = new ChromeBridge(true);
  const chrome = new Chrome(store, bridge, "");
  chrome.maxHeadlessTabs = 4;
  const requests: any[] = [];
  const tabs: any[] = [];
  bridge.request = async (op: any, args: any) => {
    requests.push({ op, ...args });
    if (op === "open") tabs.push({ tag: "T" + requests.filter(r => r.op === "open").length, url: args.url });
    if (op === "close_tab") tabs.splice(tabs.findIndex(tab => tab.tag === args.tabTag), 1);
    return { tabTag: args.tabTag ?? tabs.at(-1)?.tag, tabs: [...tabs] };
  };
  const run = (owner: string, args: object, inventory = true) => chrome.execute(owner, process.cwd(),
    { operation: "browser_tabs", url: "https://test.example/", action: "open", ...args }, undefined, [],
    { exclusive: true, inventory, opened: async () => {}, used: async () => {} });
  await run("a", { action: "goto" });
  assert.equal(requests[0].op, "open");
  assert.equal(requests[0].viewOpts.screenshot, false);
  await run("a", { view: true });
  assert.equal(requests[1].viewOpts.screenshot, true);
  await run("a", {});
  assert.equal((await run("a", {})).reason, "tab_budget");
  await run("b", {});
  assert.equal((await run("b", {})).reason, "tab_budget");
  assert.equal(requests.length, 4);
  await run("a", { action: "goto", tab: "T1" });
  assert.equal(requests[4].op, "goto");
  assert.equal(requests[4].viewOpts.screenshot, false);
  await run("b", { action: "goto", tab: "T4" }, false);
  assert.equal(requests[5].viewOpts.screenshot, true);
  assert(!requests.some(r => r.op === "close_tab"));
  assert(!chrome.tabOwners.has("T5"));
  await assert.rejects(chrome.claimTab("a", "T5", true, { browserExpert: true, used: async () => {}, opened: async () => {} }), /最多/);
  await run("a", { action: "close", tab: "T2" });
  assert((await run("a", {})).tab);
});

test("task browser experts can use a second slot without coverage; UI isolation and resource ceilings remain", async t => {
  const { engine } = await fixture(t);
  const { availableParallelism } = await import("node:os");
  const env = ["VEGA_MAX_HEADLESS_TABS", "VEGA_MAX_BROWSER_CONCURRENT"];
  for (const key of env) {
    const old = process.env[key];
    delete process.env[key];
    t.after(() => { if (old != null) process.env[key] = old; else delete process.env[key]; });
  }
  const session = { id: "main", taskId: "task", ownerId: "user", asyncCoordinator: true };
  const check = { id: "inspect", name: "browser_agent", arguments: { coverage: true } };
  assert.equal(engine.resolveMaxBrowserConcurrent(session, 4, [check, check]), availableParallelism() > 1 ? 2 : 1);
  assert.equal(engine.resolveMaxBrowserConcurrent({ ...session, asyncCoordinator: false }, 4, [check, check]), availableParallelism() > 1 ? 2 : 1);
  assert.equal(engine.resolveMaxBrowserConcurrent(session, 4, [check, { ...check, name: "ui_polish_agent" }]), 1);
  process.env.VEGA_MAX_BROWSER_CONCURRENT = "6";
  process.env.VEGA_MAX_HEADLESS_TABS = "6";
  for (const taskId of ["a", "b"]) assert.equal(engine.resolveMaxBrowserConcurrent({ ...session, taskId }, 6, [check]), 2);
  if (availableParallelism() >= 4) {
    const admissions: number[] = [];
    (engine as any).browserCapacity.set("user", { enter: async (max: number) => { admissions.push(max); return () => {}; } });
    for (const taskId of ["a", "a", "b", "b"]) {
      const release = await (engine as any).admitBrowser({ ...session, taskId }, 6, check, new AbortController().signal);
      release();
    }
    assert.deepEqual(admissions, Array(4).fill(Math.min(6, availableParallelism())), "the shared pool is not a two-expert owner quota");
  }
  process.env.VEGA_MAX_HEADLESS_TABS = "1";
  assert.equal(engine.resolveMaxBrowserConcurrent(session, 4, [check, check]), 1);
});

test("extended coverage prefers the same quoted label with matching row values", () => {
  const rows: Message[] = [
    { role: "tool", seq: 1, name: "browser_eval", text: "Example Standard $20 / $50" },
    { role: "tool", seq: 2, name: "browser_view", text: "Example Standard $2 / $5" },
    { role: "tool", seq: 3, name: "browser_eval", text: "Example Standard $20 / $50", error: true },
  ];
  const delta = { items: [{ id: "标准", status: "verified", evidence: "价格表 “Example Standard” $20 / $50" }] };
  const item = mergeCoverage(empty(), delta, rows, true).items[0];
  assert.equal(item.seq, 1);
  assert.equal(item.evidence, "Example Standard");
  assert.throws(() => mergeCoverage(empty(), delta, rows), /成功工具/);
});

test("only optional, investigated general research may remain inconclusive", () => {
  const research = { research: true };
  const optional = { id: "后台筛选", optional: true };
  const unknown = { ...optional, status: "unconfirmed", evidence: "订单筛选", reason: "只查了公开的订单页" };
  const update = (state: Coverage, item: object, rows = obs) =>
    mergeCoverage(state, { items: [item] }, rows, true, research);
  const required = update(empty(), { id: optional.id });
  assert.throws(() => update(required, unknown), /降低已有要求/);
  assert.throws(() => update(required, { ...unknown, optional: undefined }), /非必要问题/);
  assert.throws(() => update(empty(), { ...unknown, reason: "" }), /reason/);
  assert.throws(() => update(empty(), unknown, [{ ...obs[0], error: true }]), /成功工具/);
  assert.throws(() => mergeCoverage(empty(), { items: [unknown] }, obs));
  assert.throws(() => mergeCoverage(empty(), { items: [unknown] }, obs, true));
  const state = update(update(empty(), optional), { ...unknown, optional: undefined });
  const summary = buildCoverageSummary(state);
  assert.equal(summary.verified, 0);
  assert.equal(summary.unconfirmed, 1);
  assert.deepEqual(checkCoverage(summary), ["coverage_review"]);
  assert.deepEqual(checkCoverage(buildCoverageSummary({ ...state, review: "交叉核对查询范围" })), []);
  const resolved = update(state, { ...checked("订单"), id: optional.id });
  assert.equal(buildCoverageSummary(resolved).verified, 1);
  assert.equal(buildCoverageSummary(resolved).unconfirmed, undefined);
  assert.throws(() => update(resolved, unknown), /非必要问题/);
});

test("shared browser checks use the next free worker, release interrupted work and stop on scope change", async t => {
  const { store } = await fixture(t);
  const root = await store.newSession({ taskId: "task", employeeId: "bot", ownerId: "alice", asyncCoordinator: true });
  const task: Task = { id: "task", workSession: root.id, status: "running", revision: 1, text: "检查筛选项",
    profile: "lightweight", createdAt: 1, cwd: root.cwd, owner: { name: "alice", token: "alice" } };
  const save = (data: Task) => store.putEmployeeTask("bot", data.id, true, 1, JSON.stringify(data));
  await save(task);
  await store.append(root.id, { role: "tool", name: "read", text: "模块0筛选" });
  await mainCoverage(store, root, task, { items: [{ ...checked("模块0"), lookup: "旧项" }, { id: "不要分配" },
    ...[1, 2, 3, 4].map(i => ({ id: "模块" + i, lookup: "核对模块" + i }))] });
  const pool = new BrowserCheckPool(store, root);
  const [a, b] = await Promise.all([pool.join(task), pool.join(task)]);
  assert(a && b);
  assert.deepEqual(new Set([a.current!.id, b.current!.id]), new Set(["模块1", "模块2"]));
  const child = await store.phaseStage(root, "browser_agent", "computer", "p/vision", 1);
  const coverage = (await openPhaseCoverage(store, child, task, true, 0, a))!;
  const first = a.current!.id;
  await assert.rejects(coverage.update({ items: [checked(first)] }));
  assert.equal(a.current!.id, first);
  await store.append(child.id, { role: "tool", name: "browser_eval", text: first + "筛选，模块3筛选，模块4筛选" });
  await coverage.update({ items: [checked(first)], review: "按导航核查", result: "初步结论" });
  assert.equal(a.current!.id, "模块3");
  assert.equal(coverage.state.review, undefined);
  await coverage.update({ items: [checked("模块3")] });
  assert.equal(a.current!.id, "模块4");
  assert.equal(await pool.join(task), undefined);
  b.release();
  const retry = await pool.join(task);
  assert.equal(retry?.current?.id, b.current!.id);
  retry!.release();
  await save({ ...task, revision: 2 });
  await coverage.update({ items: [checked("模块4")] });
  assert.equal(a.current, undefined);
  assert.equal(await pool.join(task), undefined);
  a.release();
});

test("shared assignment host closure keeps evidence identity, lease, owner, frame and old review gate", async t => {
  const { store } = await fixture(t);
  const root = await store.newSession({ taskId:"shared-close", employeeId:"bot", ownerId:"alice", asyncCoordinator:true });
  const task:Task={id:"shared-close",workSession:root.id,status:"running",revision:1,text:"查两个独立模块",profile:"lightweight",
    createdAt:1,cwd:root.cwd,owner:{name:"Alice",token:"fixture"},creatorId:"bob"};
  const save=(data:Task)=>store.putEmployeeTask("bot",data.id,true,1,JSON.stringify(data));
  const {BOT_SHARE}=await import("../server/core/bot-sharing");
  const share=(access:"use"|"read"|"revoked")=>store.save(BOT_SHARE,"bot",{ownerId:"alice",employeeId:"bot",members:[{userId:"bob",access,browser:true}],sources:[]});
  await save(task);await share("use");
  await mainCoverage(store,root,task,{items:[{id:"模块1",lookup:"查询模块一"}, {id:"模块2",lookup:"查询模块二"}]});
  const pool=new BrowserCheckPool(store,root);
  const a=await pool.join(task),b=await pool.join(task);
  assert(a&&b);
  const child=await store.phaseStage(root,"browser_agent","computer","p/vision",1,"real-browser");
  const run=(await openPhaseCoverage(store,child,task,true,0,a))!;
  const first=a.current!.id, other=b.current!.id;
  assert.notEqual(first,other);
  const row=await store.append(child.id,{role:"tool",name:"browser_view",text:JSON.stringify({url:"https://fixture.test",text:first+"筛选"})});
  const ignored=await run.update({items:[checked(first),{id:other,status:"pending"},{id:"模型额外范围",status:"pending"}]});
  assert.deepEqual(ignored,[other,"模型额外范围"]);
  assert.equal(a.current,undefined); // the other worker has the remaining lease
  assert.deepEqual(run.state.items.map(i=>i.id),[first]);
  assert.equal(run.state.review,undefined);
  assert.equal((await run.summary()).assignedItemsSettled,true);
  assert.deepEqual(checkCoverage(await run.summary()),[]);
  assert.deepEqual(checkCoverage(buildCoverageSummary(run.state)),["coverage_review"]);
  // A new late source error or private/mutated original can't close the lease.
  const replace=async(data:Message)=>store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify(data),child.id,row.seq);
  for(const altered of [{...row,error:true},{...row,privateResultRef:"fixture"},{...row,text:"changed"}]){
    await replace(altered);
    assert.equal((await run.summary()).assignedItemsSettled,undefined);
  }
  await replace(row);
  // Even an internally corrupted coverage item with the real row digest
  // cannot invent a quote that is absent from that exact persisted row.
  const originalState=run.state,savedBrief=await loadTaskBrief(store,child.id);
  const {TASK_BRIEF_KIND}=await import("../server/core/phase-context");
  run.state={...originalState,items:originalState.items.map(i=>({...i,evidence:"fabricated quote"}))};
  await store.save(TASK_BRIEF_KIND,child.id,{...savedBrief,coverage:run.state});
  assert.equal((await run.summary()).assignedItemsSettled,undefined);
  run.state=originalState;await store.save(TASK_BRIEF_KIND,child.id,savedBrief);
  assert.equal((await run.summary()).assignedItemsSettled,true);
  await share("revoked");assert.equal((await run.summary()).assignedItemsSettled,undefined);
  await share("use");
  await save({...task,revision:2});assert.equal((await run.summary()).assignedItemsSettled,undefined);
  await save(task);
  const moved={...child,ownerId:"different-owner"};await store.saveSession(moved);
  assert.equal((await run.summary()).assignedItemsSettled,undefined);
  await store.saveSession(child);
  assert.equal((await run.summary()).assignedItemsSettled,true);
  const cert=await run.assignmentClosure();
  assert(cert);
  await recordPhaseInBrief(store,root.id,{phaseSession:child.id,role:"browser_agent",seq:child.phaseSeq!,callId:child.phaseCallId,
    status:"completed",verificationStatus:"verified",task:"shared",result:"actual",assignedClosure:cert});
  await a.publish(child.id,run.state);
  const brief=await loadTaskBrief(store,root.id), phase=brief.phases.find(p=>p.phaseSession===child.id)!;
  const {assignmentClosureCurrent}=await import("../server/core/phase-context");
  const current=()=>assignmentClosureCurrent(store,root,task,child,phase,run.state,brief.coverage);
  assert.equal(await current(),true,"exact published root receipt proves the same closure");
  await share("revoked");assert.equal(await current(),false);
  await share("use");
  await replace({...row,error:true});assert.equal(await current(),false);
  await replace(row);
  for(const changed of [{...task,revision:2},{...task,planRevision:2},{...task,supplementPending:true}]){
    await save(changed);assert.equal(await current(),false);
  }
  await save(task);
  assert.equal(await current(),true);
  a.release();assert.equal((await run.summary()).assignedItemsSettled,undefined);
  b.release();
});

test("one shared browser phase drains two lookups, publishes both original receipts and makes the index searchable", { timeout: 15000 }, async t => {
  const { engine, store, views } = await fixture(t);
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "admin", 0, Date.now(), 0);
  const employee = await engine.employee.for((await engine.employee.create({ name: "Pool" }, "owner")).id);
  await employee.updateProfile(p => { p.deliveryReviewEnabled = true; });
  await employee.control({ action: "settings", useNewScheduler: true }, undefined, true, undefined, { source: "ui_control", actorId: "owner" });
  let main = 0, specialist = 0;
  const result = "已实查两个模块的筛选项";
  const snapshots: any[] = [];
  engine.providers.chat = async (model, _system, rows, _defs, _signal, _emit, _key, _cache, _defer, _scope, scene) => {
    if (scene === "delivery-review") { throw Error("retired independent model audit invoked"); }
    if (model.selection === "p/light") {
      switch (++main) {
        case 1: return record("plan", [1, 2].map(i => ({ id: "模块" + i, lookup: "检查模块" + i })));
        case 2: return call("pool", "delegate", { scene: "computer", task: "依照分配检查筛选项", sharedChecks: true });
        case 3: return call("sources", "task_brief", { op: "evidence", query: "模块2" });
        case 4:
          assert.match(rows.find(m => m.callId === "sources" && m.role === "tool")!.text!, /items:\n/);
          assert.equal(receipt(rows, "sources").items[0].checks[0].id, "模块2");
          return record("review", [], "对照导航中的两个模块");
        case 5:
          assert.equal(receipt(rows, "review").verified, 2);
          return call("done", "task_complete", { summary: result, evidence: result, deliverableRefs: [] });
        default: throw Error("unexpected coordinator call");
      }
    }
    switch (++specialist) {
      case 1: {
        const notice = rows.map(m => m.text || "").join("\n");
        const assignment = notice.slice(notice.indexOf("当前分配（数据）"));
        assert.match(notice,/无需精确计字/);
        assert.doesNotMatch(notice,/evidence 最多 640/);
        const def=_defs.find(d=>d.name==="task_brief")!;
        assert.equal(def.parameters.properties.items.items.properties.evidence.maxLength,EVIDENCE_LIMIT);
        assert(def.parameters.properties.items.items.properties.sources);
        assert.match(assignment, /当前分配（数据）/);
        assert.match(assignment, /id: 模块1/);
        assert.match(assignment, /lookup: 检查模块1/);
        assert(!assignment.includes('"lookup":"检查模块1"'));
        return view(1);
      }
      case 2: return record("one", [checked("模块1")]);
      case 3:
        assert.match(rows.find(m => m.callId === "one" && m.role === "tool")!.text!, /assignment:\n/);
        assert.equal(receipt(rows, "one").assignment.lookup, "检查模块2");
        return view(2);
      case 4: return call("two", "task_brief", { op: "coverage", items: [checked("模块2")], review: "核对导航", result });
      default: throw Error("unexpected specialist call");
    }
  };
  const { value } = await employee.execute("", { action: "add", kind: "todo", text: "查看两个模块的筛选项" });
  await employee.update(s => { employee.task(s, value.id).status = "running"; });
  employee.busy.set(value.id, { computer: false, session: "" });
  await employee.run(employee.task(await employee.state(), value.id));
  const task = employee.task(await employee.state(), value.id);
  const log = await store.messages(task.workSession!);
  assert.equal(task.status, "done", JSON.stringify(log.slice(-5).map(m => m.text?.slice(-380))));
  assert.equal(views(), 2);
  const inventory = (await loadTaskBrief(store, task.workSession!)).coverage!;
  assert.equal(inventory.items.length, 2);
  assert.equal(inventory.items.filter(item=>item.status==="verified").length,2);
  for (const { ref } of inventory.items) assert(ref);
});

test("host-closed shared browser phase submits last exact lookups and report without narrative review or extra model call", { timeout: 15000 }, async t => {
  const { engine, store, views } = await fixture(t);
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "admin", 0, Date.now(), 0);
  const employee = await engine.employee.for((await engine.employee.create({ name: "Pool" }, "owner")).id);
  await employee.updateProfile(p => { p.deliveryReviewEnabled = true; });
  await employee.control({ action: "settings", useNewScheduler: true }, undefined, true, undefined, { source: "ui_control", actorId: "owner" });
  let main = 0, specialist = 0;
  const result = "已实查两个模块的筛选项";
  const snapshots: any[] = [];
  engine.providers.chat = async (model, _system, rows, _defs, _signal, _emit, _key, _cache, _defer, _scope, scene) => {
    if (scene === "delivery-review") { throw Error("retired independent model audit invoked"); }
    if (model.selection === "p/light") {
      switch (++main) {
        case 1: return record("plan", [1, 2].map(i => ({ id: "模块" + i, lookup: "检查模块" + i })));
        case 2: return call("pool", "delegate", { scene: "computer", task: "依照分配检查筛选项", sharedChecks: true });
        case 3: return call("sources", "task_brief", { op: "evidence", query: "模块2" });
        case 4:
          assert.match(rows.find(m => m.callId === "sources" && m.role === "tool")!.text!, /items:\n/);
          assert.equal(receipt(rows, "sources").items[0].checks[0].id, "模块2");
          return record("review", [], "对照导航中的两个模块");
        case 5:
          assert.equal(receipt(rows, "review").verified, 2);
          return call("done", "task_complete", { summary: result, evidence: result, deliverableRefs: [] });
        default: throw Error("unexpected coordinator call");
      }
    }
    switch (++specialist) {
      case 1: {
        const notice = rows.map(m => m.text || "").join("\n");
        const assignment = notice.slice(notice.indexOf("当前分配（数据）"));
        assert.match(notice,/无需精确计字/);
        assert.doesNotMatch(notice,/evidence 最多 640/);
        const def=_defs.find(d=>d.name==="task_brief")!;
        assert.equal(def.parameters.properties.items.items.properties.evidence.maxLength,EVIDENCE_LIMIT);
        assert(def.parameters.properties.items.items.properties.sources);
        assert.match(assignment, /当前分配（数据）/);
        assert.match(assignment, /id: 模块1/);
        assert.match(assignment, /lookup: 检查模块1/);
        assert(!assignment.includes('"lookup":"检查模块1"'));
        return view(1);
      }
      case 2: return record("one", [checked("模块1")]);
      case 3:
        assert.match(rows.find(m => m.callId === "one" && m.role === "tool")!.text!, /assignment:\n/);
        assert.equal(receipt(rows, "one").assignment.lookup, "检查模块2");
        return view(2);
      case 4: return call("two", "task_brief", { op: "coverage", items: [checked("模块2"),{id:"未分配旁支",status:"pending"}], result });
      default: throw Error("unexpected specialist call");
    }
  };
  const { value } = await employee.execute("", { action: "add", kind: "todo", text: "查看两个模块的筛选项" });
  await employee.update(s => { employee.task(s, value.id).status = "running"; });
  employee.busy.set(value.id, { computer: false, session: "" });
  await employee.run(employee.task(await employee.state(), value.id));
  const task = employee.task(await employee.state(), value.id);
  const log = await store.messages(task.workSession!);
  assert.equal(task.status, "done", JSON.stringify(log.slice(-5).map(m => m.text?.slice(-380))));
  assert.equal(views(), 2);
  assert.equal(specialist,4,"no invented review or follow-up model call");
  const [stage]=await store.sessionsByStageSource(task.workSession!);
  const raw=await store.messages(stage.id);
  const finished=receipt(raw,"two");
  assert.equal(finished.assignedItemsSettled,true);
  assert.equal(finished.reviewed,false);
  assert.equal(finished.coverageFinished,true);
  assert.deepEqual(finished.ignoredAssignments,["未分配旁支"]);
  assert.equal((await loadTaskBrief(store,stage.id)).coverage?.review,undefined);
  const inventory = (await loadTaskBrief(store, task.workSession!)).coverage!;
  assert.equal(inventory.items.length, 2);
  assert.equal(inventory.items.filter(item=>item.status==="verified").length,2);
  for (const { ref } of inventory.items) assert(ref);
});

test("one same-frame expert batch reuses current browser/UI/main originals and survives restart without redispatch", async t=>{
  const {engine,store}=await fixture(t);
  const {AsyncCoordinator}=await import("../server/core/async-coordinator");
  const {receipts}=await import("../server/core/delivery-review");
  const {HostDeliveryGate}=await import("../server/core/host-delivery-gate");
  const {recordPhaseInBrief}=await import("../server/core/phase-context");
  const {locateGaps}=await import("../server/core/review-gaps");
  await store.save("employee","bot",{ownerId:"alice"});
  const root=await store.newSession({taskId:"evidence-v2",employeeId:"bot",ownerId:"alice",asyncCoordinator:true,
    phaseToolsFrozen:["browser_agent","ui_polish_agent"],scene:"lightweight",model:"p/light"});
  const task:Task={id:root.taskId!,workSession:root.id,status:"running",revision:1,text:"核实结算单位和布局条件",
    profile:"lightweight",createdAt:1,cwd:root.cwd,owner:{name:"alice",token:"alice"}};
  const save=()=>store.putEmployeeTask("bot",task.id,true,1,JSON.stringify(task));
  await save();
  (engine as any).employeeFor=async()=>({findTask:async()=>task});
  const signal=new AbortController().signal;
  const executions:any[]=[];
  const make=()=>new AsyncCoordinator(root,2,async call=>{
    executions.push(call.arguments);
    return {outcome:{value:{status:"completed",result:"原始回执中尚缺单位"}},stageId:call.arguments.resumePhase};
  },assert.fail,s=>s);
  const original=make();original.seq=10;
  const w=original.accept({id:"browser-initial",name:"delegate",arguments:{scene:"computer",task:"核对原表",scope:"settlement"}}).phaseWork!;
  const browser=await store.phaseStage(root,"browser_agent","computer","p/vision",10,"browser-initial");
  const ui=await store.phaseStage(root,"ui_polish_agent","ui_polish","p/vision",11,"ui-initial");
  for(const stage of [browser,ui]) await recordPhaseInBrief(store,root.id,{phaseSession:stage.id,role:stage.phaseRole!,
    seq:stage.phaseSeq!,callId:stage.phaseCallId,status:"completed",task:"核对",result:"已阅读"});
  const mk=async(stage:string,name:string,text:string)=>await store.append(stage,{role:"tool",name,text});
  const b=await mk(browser.id,"browser_eval",JSON.stringify({url:"https://example.test/settle",text:"settlement currency label and settlement effective date"}));
  const u=await mk(ui.id,"ui_inspect_styles",JSON.stringify({url:"https://example.test/layout",text:"layout content width 640px"}));
  const m=await mk(root.id,"read","original ledger footer");
  const hidden=await store.append(browser.id,{role:"tool",name:"browser_eval",text:"private footer",privateResultRef:"private"});
  await mk(browser.id,"task_complete","summary not original");
  await store.append(root.id,{role:"user",phaseWork:{...w,stage:browser.id},phaseObservation:true as any,text:"结果"});
  const co=make();await co.restore(store);
  const tools=await Tools.create(engine,root,await engine.config(),signal,()=>{});
  tools.coordinator=co;
  const model=await engine.catalog.resolve(await engine.config(),"p/light");
  const exec=(id:string,name:string,args:Record<string,any>)=>tools.execute({id,name,arguments:args},model);
  const indexed=(await exec("evidence","task_brief",{op:"evidence"})).value.items;
  const browserRef=browser.id+"#"+b.seq,uiRef=ui.id+"#"+u.seq,mainRef="main#"+m.seq;
  assert(indexed.some((p:any)=>p.ref===browserRef));
  assert(indexed.some((p:any)=>p.ref===uiRef));
  assert(indexed.some((p:any)=>p.ref===mainRef));
  assert(!indexed.some((p:any)=>p.ref===browser.id+"#"+hidden.seq));
  await assert.rejects(mainCoverage(store,root,task,{items:[{id:"foreign",status:"verified",ref:"another#2",evidence:"layout content width 640px"}]}));
  const coverage=await mainCoverage(store,root,task,{items:[
    {id:"unit",status:"verified",evidence:"settlement currency label",ref:browserRef},
    {id:"layout",status:"verified",evidence:"layout content width 640px",ref:uiRef},
    {id:"footer",status:"verified",evidence:"original ledger footer",ref:mainRef}
  ],review:"核对当前要求"});
  assert(coverage.items.every(item=>item.ref&&item.receiptDigest));
  const review=new HostDeliveryGate(store, root, signal, new Redactor());
  const outcome=await review.check(task,await store.messages(root.id),{body:"核实原表、布局和页脚",summary:"已查原表",evidence:[browserRef,uiRef,mainRef].join(" "),files:[],waived:[]});
  assert("hostChecked" in outcome,JSON.stringify(outcome));
  const raw=new Map(),proof=receipts(await store.messages(browser.id),browser.id,0,raw,[]).filter(p=>p.ref===browserRef);
  const gaps=["核实「settlement currency label」的单位","核实「settlement effective date」的日期"];
  const list=locateGaps(root.id,gaps,gaps.join("\n"),proof,raw,new Redactor(),[],new Map([[browser.id,w.id]]));
  // One receipt can anchor multiple independent missing facts. Explicit
  // candidates must be bound to the live refusal and the current task version.
  const batch=list.batches[0]; assert(batch && batch.workId===w.id);
  task.reviewFailures={scope:"fixture",count:1,trackedGaps:list.items.map(i=>({id:i.id,status:i.status})),
    gapRevision:1,gapCycle:0};
  await save();
  await store.append(root.id,{role:"tool",name:"task_complete",text:JSON.stringify({code:"delivery_evidence_missing",missing:gaps,gapList:list})});
  const bad={target:w.id,gapBatch:batch.id,message:"arbitrary operation"};
  await assert.rejects(exec("bad","send_message",bad));
  const send=await exec("batch","send_message",{target:w.id,gapBatch:batch.id});
  assert.equal(send.value.status,"accepted");assert.equal(send.phaseWork!.stage,browser.id);
  assert.equal((await exec("same","send_message",{target:w.id,gapBatch:batch.id})).value.status,"already_requested");
  await store.append(root.id,{role:"tool",name:"send_message",phaseWork:send.phaseWork,text:"accepted"});
  co.launch();
  await co.wait({steer:[]},signal); await co.flush(store,()=>{});
  assert.equal(executions.length,1);assert.equal(executions[0].resumePhase,browser.id);
  assert.equal(executions[0].hostGapReview,true);
  assert(executions[0].task.includes("仅阅读和核对") && executions[0].task.includes("settlement"));
  const after=make();await after.restore(store);tools.coordinator=after;
  assert.equal((await exec("restart","send_message",{target:w.id,gapBatch:batch.id})).value.status,"already_requested");
  task.revision=2; await save();
  await assert.rejects(exec("stale","send_message",{target:w.id,gapBatch:batch.id}));
  assert.equal(executions.length,1);
  assert.equal((await store.sessionsByStageSource(root.id)).length,2);
  // A process restart may enter Tools.create without a phaseOpts object.
  // The durable phase-run marker must suppress MCP initialization as well.
  ui.phaseRuns!.at(-1)!.gapReviewOnly=true;await store.saveSession(ui);
  const formerMcp=engine.mcpFor;let mcpCalls=0;
  engine.mcpFor=async(...args:Parameters<typeof formerMcp>)=>{mcpCalls++;return formerMcp.apply(engine,args);};
  const readonlyTools=await Tools.create(engine,await store.session(ui.id),await engine.config(),signal,()=>{});
  assert(readonlyTools.gapReviewOnly);assert.equal(mcpCalls,0);
  assert(!(await readonlyTools.definitions()).some(d=>["browser_act","browser_eval","write","bash","delegate","send_message"].includes(d.name)));
  for(const name of ["browser_act","browser_eval","write","bash","delegate","send_message"])
    await assert.rejects(readonlyTools.execute({id:"blocked",name,arguments:{}},model),/只读已有/);
  await assert.rejects(readonlyTools.execute({id:"blocked",name:"task_brief",arguments:{op:"set",key:"unexpected",content:"unexpected"}},model),/只读已有/);
  await assert.rejects(readonlyTools.execute({id:"blocked",name:"recall",arguments:{scope:"parent"}},model),/只读已有/);
  await assert.rejects(readonlyTools.execute({id:"blocked",name:"phase_context",arguments:{op:"read_phase",phaseSession:browser.id}},model),/只读已有/);
});

test("frame evidence rejects same-owner same-task experts from another viewer, group or source, before model review",async t=>{
  const {engine,store}=await fixture(t);
  const {frameEvidenceSources,recordPhaseInBrief}=await import("../server/core/phase-context");
  const {HostDeliveryGate}=await import("../server/core/host-delivery-gate");
  await store.save("employee","shared-bot",{ownerId:"alice"});
  const root=await store.newSession({ownerId:"alice",employeeId:"shared-bot",taskId:"shared-task",
    groupId:"room",taskGroupId:"room-thread",botUserId:"viewer-a",asyncCoordinator:true});
  const task:Task={id:root.taskId!,workSession:root.id,status:"running",createdAt:1,cwd:root.cwd,
    profile:"lightweight",text:"核对原始证据",owner:{name:"alice",token:"alice"}};
  await store.putEmployeeTask(root.employeeId!,task.id,true,1,JSON.stringify(task));
  const sources=[];
  for(const [i,override] of [{},{groupId:"other-room"},{taskGroupId:"other-thread"},{botUserId:"viewer-b"},
    {stageSource:"other-root"},{stageSource:undefined},{botUserId:undefined}].entries()){
    const child=await store.phaseStage(root,i%2?"browser_agent":"ui_polish_agent",i%2?"computer":"ui_polish","p/vision",i+1,"call-"+i);
    assert.equal(child.botUserId,root.botUserId);
    Object.assign(child,override);await store.saveSession(child);
    await store.append(child.id,{role:"tool",name:"browser_eval",text:"private synthetic observation "+i});
    await recordPhaseInBrief(store,root.id,{phaseSession:child.id,role:child.phaseRole!,seq:i+1,callId:"call-"+i,
      status:"completed",task:"read",result:"complete"});
    sources.push(child.id);
  }
  assert.deepEqual((await frameEvidenceSources(store,root,task)).map(s=>s.id).sort(),["main",sources[0]].sort());
  await assert.rejects(frameEvidenceSources(store,{...root,botUserId:"viewer-b"},task));
  (engine as any).employeeFor=async()=>({findTask:async()=>task});
  for(const id of sources.slice(1)){
    const tools=await Tools.create(engine,await store.session(id),await engine.config(),new AbortController().signal,()=>{});
    await assert.rejects(tools.execute({id:"foreign",name:"task_brief",arguments:{op:"evidence"}},await engine.catalog.resolve(await engine.config(),"p/vision")),/任务会话已变化/);
  }
  for(const ref of sources.slice(1).map(id=>id+"#1"))
    await assert.rejects(mainCoverage(store,root,task,{items:[{id:"blocked",status:"verified",ref,evidence:"private synthetic observation"}]}));
  await mainCoverage(store,root,task,{items:[{id:"allowed",status:"verified",ref:sources[0]+"#1",evidence:"private synthetic observation 0"}],review:"检查"});
  const review=new HostDeliveryGate(store, root, new AbortController().signal, new Redactor());
  const result=await review.check(task,await store.messages(root.id),{summary:"已查",body:"已查",evidence:sources[1]+"#1",files:[],waived:[]});
  assert("missing" in result);assert.match(result.missing.join(" "),/缺少可核实的本轮专家会话/);
  // Genuine old unshared records with phaseParent and legacy brief metadata remain usable.
  const legacy=await store.newSession({ownerId:"alice",employeeId:"private-bot",taskId:"legacy-task",asyncCoordinator:true});
  const child=await store.newSession({ownerId:legacy.ownerId,employeeId:legacy.employeeId,taskId:legacy.taskId,
    phaseParent:legacy.id,phaseRole:"browser_agent",phaseSeq:1});
  await recordPhaseInBrief(store,legacy.id,{phaseSession:child.id,role:"browser_agent",seq:1,status:"completed",task:"旧检查",result:"已读"});
  assert((await frameEvidenceSources(store,legacy,{...task,id:legacy.taskId!,workSession:legacy.id})).some(s=>s.id===child.id));
});


// Synthetic receipts reproduce the reported 1267→965→919→890 candidate
// lengths without embedding the user's private report or observed site data.
const quoteA = "Synthetic monthly price $8 with exact renewal $10";
const quoteB = "Synthetic annual price $84 with exact renewal $120";
const quoteC = "Synthetic campaign duration up to 365 days";
const reviewLong = "反向核对全部合成条目。".repeat(180);
const sourceRows: Message[] = [quoteA,quoteB,quoteC].map((q,i)=>({role:"tool",name:"browser_eval",seq:i+1,text:JSON.stringify({ok:true,value:q})}));
function compositePricing(length:number) {
  const start = `合成报价汇总：“${quoteA}”；“${quoteB}”；“${quoteC}”；未经核对的额度 $99999 和错误续费数 $8765。`;
  return start + "其他未经核实的说明".repeat(length).slice(0,length-start.length);
}
test("coverage soft input: all four reported oversized lengths use exact proof path, never first-quote completion",()=>{
  let state=mergeCoverage(empty(),{items:[{id:"pricing",status:"verified",evidence:quoteA}],review:"已有旧结果"},sourceRows,true);
  const stable={id:"other",status:"verified",evidence:quoteB};
  for(const length of [1267,965,919,890,817,714,653]){
    const input=compositePricing(length);assert.equal(input.length,length);
    const issues:CoverageIssue[]=[];
    state=mergeCoverage(state,{items:[{id:"pricing",status:"verified",evidence:input},stable],review:"尚未核对",result:"未验证报告"},sourceRows,true,{issues});
    assert.equal(state.items.find(i=>i.id==="pricing")?.status,"pending");
    assert.equal(state.items.find(i=>i.id==="pricing")?.seq,undefined);
    assert.equal(state.items.find(i=>i.id==="other")?.status,"verified");
    assert.equal(state.review,undefined);
    assert.equal(issues[0].code,"candidate_not_exact");
    assert.deepEqual(new Set(issues[0].matches?.map(a=>a.seq)),new Set([1,2,3]));
    assert(issues[0].matches?.every(a=>sourceRows[a.seq-1].text!.includes(a.evidence!)));
  }
  const done=mergeCoverage(state,{items:[{id:"pricing",status:"verified",sources:[quoteA,quoteB,quoteC].map(evidence=>({evidence}))}],review:reviewLong},sourceRows,true);
  assert.equal(done.review,reviewLong);
  assert.deepEqual(coverageAnchors(done.items[0]).map(a=>a.seq),[1,2,3]);
  assert.deepEqual(coverageAnchors(done.items[0]).map(a=>a.receiptDigest),sourceRows.map(receiptDigest));
  assert.deepEqual(checkCoverage(buildCoverageSummary(done)),[]);
});
test("coverage soft input: complete long exact multiline, escaped, images and explicit multiple originals; malformed candidates fail closed",()=>{
  const multiline=("核对的完整原文包含真实换行\r\n以及转义引号 \"真实\" 🙂\t").repeat(50);
  const rows:Message[]=[...sourceRows,{seq:4,role:"tool",name:"browser_eval",text:JSON.stringify({ok:true,value:multiline})},
    {seq:5,role:"tool",name:"browser_view",text:"真实图像",images:[{url:"/api/files/synthetic/image.png"}] as any}];
  assert(multiline.length>640);
  const exact=mergeCoverage(empty(),{items:[{id:"full",status:"verified",evidence:multiline},
    {id:"lines",status:"verified",evidence:quoteA+"\n"+quoteB},
    {id:"image",status:"verified",evidence:"/api/files/synthetic/image.png"}]},rows,true);
  assert.equal(exact.items[0].evidence,multiline);
  assert.equal(exact.items[0].seq,4);
  assert.deepEqual(coverageAnchors(exact.items[1]).map(a=>a.seq),[1,2]);
  assert.equal(exact.items[2].seq,5);
  const unicode="字".repeat(639)+"𠮷"+"每份单位 EUR";
  const original:Message={seq:20,role:"tool",name:"browser_eval",text:unicode};
  const altered:Message={...original,seq:21,text:unicode.replace("EUR","USD")};
  const explicit=new Map([["phase#20",original],["phase#21",altered]]);
  const uni=mergeCoverage(empty(),{items:[{id:"unit",status:"verified",ref:"phase#20",evidence:unicode}]},[original,altered],true,{shared:explicit});
  assert.equal(uni.items[0].evidence,unicode);assert.equal(uni.items[0].seq,20);
  assert.equal(uni.items[0].receiptDigest,receiptDigest(original));
  const wrongRef=mergeCoverage(empty(),{items:[{id:"wrong",status:"verified",ref:"phase#21",evidence:unicode}]},[original,altered],true,{shared:explicit});
  assert.equal(wrongRef.items[0].status,"pending");assert.equal(wrongRef.items[0].ref,undefined);
  const falseLong=quoteA+"\n"+quoteB+"\n"+("虚构事实 $999999 ").repeat(60);
  const issue:CoverageIssue[]=[];
  const pending=mergeCoverage(exact,{items:[{id:"full",status:"verified",evidence:falseLong},
    {id:"lines",status:"verified",sources:[{evidence:quoteA},{evidence:"不存在的另一条证据"}]}],review:reviewLong},rows,true,{issues:issue});
  assert.equal(pending.items[0].status,"pending");assert.equal(pending.items[1].status,"pending");
  assert.equal(pending.review,undefined);assert.equal(issue.length,2);
  const huge=mergeCoverage(empty(),{items:[{id:"large",status:"verified",evidence:"a".repeat(EVIDENCE_LIMIT+1)},
    {id:"valid",status:"verified",evidence:quoteC}]},rows,true);
  assert.deepEqual(huge.items.map(i=>i.status),["pending","verified"]);
  for(const field of ["retiredContextReceipt","privateResultRef","historicalRead","skillReplayHash","codingGate","error"]){
    const invalid={...rows[3],[field]:true};
    assert.equal(mergeCoverage(empty(),{items:[{id:"bad",status:"verified",evidence:multiline}]},[invalid],true).items[0].status,"pending");
  }
  assert.equal(mergeCoverage({...empty(),since:4},{items:[{id:"old",status:"verified",evidence:multiline}]},rows,true).items[0].status,"pending");
  const foreignIssues:CoverageIssue[]=[];
  const foreign=mergeCoverage(empty(),{items:[{id:"foreign",status:"verified",sources:[{ref:"foreign#4",evidence:multiline}]},
    {id:"safe",status:"verified",evidence:quoteA}],review:"不能伪造查漏"},rows,true,{issues:foreignIssues});
  assert.deepEqual(foreign.items.map(i=>i.status),["pending","verified"]);
  assert.equal(foreignIssues[0].code,"reference_unavailable");
  assert.equal(foreignIssues[0].matches,undefined,"foreign ref must never fall back to local identical raw bytes");
  assert.equal(foreign.review,undefined);
  assert.throws(()=>mergeCoverage(empty(),{items:[{id:"unconfirmed",status:"unconfirmed",evidence:quoteA,sources:[{evidence:quoteB}],optional:true,reason:"合成未确认"}]},rows,true,{research:true}),/sources/);
  const blocked=mergeCoverage(empty(),{items:[{id:"blocked",status:"blocked",evidence:multiline}]},[],true);
  assert.equal(blocked.items[0].status,"blocked");assert.equal(blocked.items[0].evidence,multiline.trim());
  assert.equal(blocked.items[0].seq,undefined);
});
test("actual Tools, SQLite and shared browser publication preserve multiple exact originals and reject a changed second digest",async t=>{
  const {engine,store}=await fixture(t);
  const {checkInventory,receipts}=await import("../server/core/delivery-review");
  const root=await store.newSession({taskId:"soft-coverage",employeeId:"bot",ownerId:"alice",asyncCoordinator:true,scene:"lightweight",model:"p/light"});
  const task:Task={id:"soft-coverage",workSession:root.id,status:"running",revision:1,text:"核对合成价格",profile:"lightweight",createdAt:1,cwd:root.cwd,owner:{name:"alice",token:"alice"}};
  await store.putEmployeeTask("bot",task.id,true,1,JSON.stringify(task));
  await mainCoverage(store,root,task,{items:[{id:"pricing",lookup:"核对合成月付年付和规则"}]});
  const pool=new BrowserCheckPool(store,root), checks=(await pool.join(task))!;
  const child=await store.phaseStage(root,"browser_agent","computer","p/vision",1,"soft-check");
  const coverage=(await openPhaseCoverage(store,child,task,true,0,checks))!;
  const cfg=await engine.config(), tools=await Tools.create(engine,child,cfg,new AbortController().signal,()=>{});tools.coverage=coverage;
  const model=await engine.catalog.resolve(cfg,"p/vision");
  const submit=(args:Record<string,any>)=>tools.execute({id:"coverage-fixture",name:"task_brief",arguments:{op:"coverage",...args}},model);
  const actualRows:Message[]=[];
  for(const row of sourceRows) actualRows.push(await store.append(child.id,{role:"tool",name:row.name,text:row.text}));
  const secret=new Redactor();secret.add("do-not-store-synthetic-credential");engine.redactors.set(root.id,secret);
  await assert.rejects(submit({items:[{id:"pricing",status:"verified",sources:[{evidence:quoteA},{evidence:"do-not-store-synthetic-credential"}]}]}),/凭据/);
  const initial=await submit({items:[{id:"pricing",status:"verified",evidence:compositePricing(1267)}]});
  assert.equal(initial.value.pending,1);assert.equal(initial.value.matchedSources,undefined);
  assert.equal(checks.current?.id,"pricing");assert.equal(initial.value.evidenceIssues[0].code,"candidate_not_exact");
  assert.equal(initial.value.evidenceIssues[0].matches.length,3);
  const former=coverage.update.bind(coverage);
  coverage.update=async (...args:Parameters<typeof coverage.update>)=>{
    const result=await former(...args);
    const late=new Redactor();late.add(quoteC);engine.redactors.set(root.id,late);return result;
  };
  const late=await submit({items:[{id:"pricing",status:"verified",evidence:compositePricing(965)}]});
  assert(!JSON.stringify(late.value.evidenceIssues).includes(quoteC),"late redactor must protect issue hints");
  engine.redactors.set(root.id,secret);coverage.update=former;
  const success=await submit({items:[{id:"pricing",status:"verified",sources:[quoteA,quoteB,quoteC].map(evidence=>({evidence}))}],review:reviewLong});
  assert.equal(success.value.verified,1);
  assert.equal(success.value.matchedSources.length,3);
  assert.equal(checks.current,undefined);
  assert.equal((await store.messages(child.id)).filter(m=>m.role==="tool").length,3,"no extra browser/model execution");
  // Publish only the host's completed current phase, exactly as worker finish.
  await recordPhaseInBrief(store,root.id,{phaseSession:child.id,role:"browser_agent",seq:1,callId:child.phaseCallId,status:"completed",task:"核对合成",result:"已核对"});
  // A second anchor changed after local completion but still contains the
  // old phrase. This is not the original host observation; publish none.
  await store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify({...actualRows[1],text:JSON.stringify({ok:true,value:quoteB+" changed"})}),child.id,actualRows[1].seq);
  await checks.publish(child.id,coverage.state);
  assert.equal((await loadTaskBrief(store,root.id)).coverage!.items[0].status,"pending");
  // The old content digest alone does not bind a row's evidence eligibility.
  // In-place metadata changes with unchanged name/text/images must also fail.
  for(const change of [{error:true},{privateResultRef:"synthetic-private"},{retiredContextReceipt:true},
    {historicalRead:true},{skillReplayHash:"synthetic"},{codingGate:true}] as const){
    const invalid={...actualRows[1],...change};
    assert.equal(receiptDigest(invalid),receiptDigest(actualRows[1]));
    await store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify(invalid),child.id,actualRows[1].seq);
    await checks.publish(child.id,coverage.state);
    assert.equal((await loadTaskBrief(store,root.id)).coverage!.items[0].status,"pending",Object.keys(change)[0]);
  }
  await store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify(actualRows[1]),child.id,actualRows[1].seq);
  await checks.publish(child.id,coverage.state);checks.release();
  const imported=(await loadTaskBrief(store,root.id)).coverage!;
  assert.equal(imported.items[0].status,"verified");
  const all=coverageAnchors(imported.items[0]);assert.equal(all.length,3);
  assert.deepEqual(all.map(a=>a.ref),actualRows.map(row=>child.id+"#"+row.seq));
  const shared=new Map(all.map((a,i)=>[a.ref!,actualRows[i]]));
  const proof=()=>receipts(actualRows,child.id,0,new Map(),[]);
  const gaps:string[]=[];const proofs=proof();
  checkInventory({...imported,review:reviewLong},"main","合成核查",proofs,gaps,[],shared);
  assert.deepEqual(gaps,[]);
  assert.equal(proofs.filter(p=>p.covers?.some(c=>c.id==="pricing")).length,3);
  const wrong=new Map(shared);wrong.set(all[1].ref!,{...actualRows[1],text:"different"});
  const stale:string[]=[],newProofs=proof();
  checkInventory({...imported,review:reviewLong},"main","合成核查",newProofs,stale,[],wrong);
  assert(stale.some(g=>g.includes("pricing")));
  assert(!newProofs.some(p=>p.covers?.some(c=>c.id==="pricing")));
});


test("actual browser coverage accepts one complete Unicode long original on its first tool call",async t=>{
  const {engine,store}=await fixture(t);
  const root=await store.newSession({scene:"lightweight",model:"p/light",asyncCoordinator:true});
  const child=await store.phaseStage(root,"browser_agent","computer","p/vision",1);
  const cfg=await engine.config(),tools=await Tools.create(engine,child,cfg,new AbortController().signal,()=>{});
  tools.coverage=await openPhaseCoverage(store,child,undefined,true,0);
  const original="原".repeat(639)+"𠮷 真实单位 EUR / 月";
  const row=await store.append(child.id,{role:"tool",name:"browser_eval",text:JSON.stringify({ok:true,value:original})});
  const model=await engine.catalog.resolve(cfg,"p/vision");
  const result=await tools.execute({id:"first-and-only",name:"task_brief",arguments:{op:"coverage",
    items:[{id:"whole",status:"verified",evidence:original}],review:reviewLong,result:"合成原文核查结论"}},model);
  assert.equal(result.value.coverageFinished,true);
  assert.deepEqual(result.value.matchedSources,[{id:"whole",ref:child.id+"#"+row.seq}]);
  const saved=(await loadTaskBrief(store,child.id)).coverage!;
  assert.equal(saved.items[0].evidence,original);
  assert.equal(saved.items[0].receiptDigest,receiptDigest(row));
  assert.equal(saved.review,reviewLong);
  assert.equal((await store.messages(child.id)).length,1,"no new observation, replay or model turn");
});

test("canonical main shell references round trip through actual coverage and read-only evidence without granting shared/final authority",async t=>{
  const {engine,store}=await fixture(t);
  const {AsyncCoordinator}=await import("../server/core/async-coordinator");
  const {checkInventory,receipts}=await import("../server/core/delivery-review");
  const {frameEvidenceSources}=await import("../server/core/phase-context");
  const {frameReceiptItems,indexedReceipt}=await import("../server/core/frame-receipt-index");
  const root=await store.newSession({ownerId:"alice",employeeId:"bot",taskId:"main-ref",asyncCoordinator:true,scene:"lightweight",model:"p/light"});
  const task:Task={id:root.taskId!,workSession:root.id,status:"running",revision:1,text:"核对合成主会话回执",profile:"lightweight",createdAt:1,cwd:root.cwd,owner:{name:"alice",token:"alice"}};
  const save=()=>store.putEmployeeTask("bot",task.id,true,1,JSON.stringify(task));await save();
  (engine as any).employeeFor=async()=>({findTask:async()=>task});
  let unexpected=0;
  engine.providers.chat=async()=>{unexpected++;throw Error("no extra model turn");};
  const signal=new AbortController().signal;
  const config=await engine.config(),tools=await Tools.create(engine,root,config,signal,()=>{});
  tools.coordinator=new AsyncCoordinator(root,2,async()=>{throw Error("no redispatch");},assert.fail,s=>s);
  const model=await engine.catalog.resolve(config,"p/light");
  const submit=(args:Record<string,any>)=>tools.execute({id:"main-fix",name:"task_brief",arguments:args},model);
  const cover=(id:string,evidence:string,ref?:string)=>submit({op:"coverage",items:[{id,status:"verified",evidence,...(ref&&{ref})}]});
  const literal="Synthetic original plan price 108 USD";
  await store.append(root.id,{role:"assistant",calls:[{id:"shell-1",name:"bash",arguments:{command:"fixture private-command-argument"}}]});
  const first=await store.append(root.id,{role:"tool",name:"bash",callId:"shell-1",text:literal+"\n[exit code: 0]"});
  const other=await store.append(root.id,{role:"tool",name:"bash_poll",text:"Synthetic other exact result 219 USD\n[exit code: 0]"},19);
  const firstRef="main#"+first.seq,otherRef="main#"+other.seq;
  assert(!indexedReceipt(first),"do not expand the global original browser/read receipt whitelist");
  const pre=await submit({op:"evidence",query:firstRef});
  assert.deepEqual(pre.value.items.map((x:any)=>x.ref),[firstRef]);assert.equal(pre.value.items[0].localReferenceOnly,true);
  assert.match(pre.value.observationGuide,/不新增最终证明资格/);
  assert(!JSON.stringify(pre.value).includes("private-command-argument"));
  const implicit=await cover("price",literal);
  assert.deepEqual(implicit.value.matchedSources,[{id:"price",ref:firstRef}]);
  const prior=(await loadTaskBrief(store,root.id)).coverage!;
  assert.equal(prior.items[0].ref,undefined);
  const explicit=await cover("price",literal,firstRef);
  assert.deepEqual(explicit.value.matchedSources,implicit.value.matchedSources);
  const again=(await loadTaskBrief(store,root.id)).coverage!;
  assert.deepEqual(again,prior,"canonical exact main reference has same local identity and no unnecessary state revision");
  const generic=await submit({op:"evidence",query:"synthetic original plan price"});
  assert.deepEqual(generic.value.items.map((i:any)=>i.ref),[firstRef]);
  const multi=await submit({op:"coverage",items:[{id:"combined",status:"verified",
    sources:[{ref:firstRef,evidence:literal},{ref:otherRef,evidence:"Synthetic other exact result 219 USD"}]}],review:"核对合成数据"});
  assert.equal(multi.value.verified,2);
  const inventory=(await loadTaskBrief(store,root.id)).coverage!;
  assert.deepEqual(coverageAnchors(inventory.items[1]).map(a=>a.seq),[first.seq,other.seq]);
  assert(coverageAnchors(inventory.items[1]).every(a=>!a.ref&&a.receiptDigest));
  const proof=receipts(await store.messages(root.id),"main",0,new Map(),[]);
  const gaps:string[]=[];checkInventory(inventory,"main","local",proof,gaps,await store.messages(root.id));
  assert.deepEqual(gaps,[],"same local coverage/final preflight rules, no new shared proof");
  const ordinary=await frameEvidenceSources(store,root,task);
  assert(!frameReceiptItems(ordinary[0].rows,"main",ordinary[0].items,firstRef,undefined).items.length);
  await assert.rejects(cover("wrong",literal,otherRef),/成功工具/);
  await assert.rejects(cover("bad",literal,"main#0"+first.seq),/有效任务范围/);
  await assert.rejects(cover("cross",literal,"other-root#"+first.seq),/有效任务范围/);
  for(const invalid of [
    {text:"[job 3 running]\n"+literal},
    {text:literal+"\n[exit code: 2]"},
    {text:"[job 3 killed; exit code: -9]\n"+literal},
    {text:literal,commandReceipt:{running:true as const}},
    {text:literal,privateResultRef:"private"},
    {text:literal,retiredContextReceipt:true as const},
    {text:literal,historicalRead:true as const},
    {text:literal,skillReplayHash:"synthetic"},
    {text:literal,codingGate:true as const},
    {text:literal,error:true as const},
  ]){
    const row=await store.append(root.id,{role:"tool",name:"bash",...invalid});
    await assert.rejects(cover("invalid-"+row.seq,literal,"main#"+row.seq),/有效任务范围/);
    const query=await submit({op:"evidence",query:"main#"+row.seq});
    assert.equal(query.value.items.length,0);
  }
  // A previously stored root row changes metadata but not content; cached
  // old model history cannot confer an explicit canonical reference.
  await store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify({...first,error:true}),root.id,first.seq);
  await assert.rejects(cover("stale",literal,firstRef),/有效任务范围/);
  assert.equal((await submit({op:"evidence",query:firstRef})).value.items.length,0);
  await store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify(first),root.id,first.seq);
  const empty=await submit({op:"evidence",query:firstRef,offset:1});
  assert.equal(empty.value.items.length,0);assert.equal(empty.value.total,1);
  // Revoke the exact matching local receipt after its initial PK read. An
  // off-page match must not expose even the stale count to the model.
  const readExact=store.messagesBySeqs.bind(store);
  let revoked=false;
  store.messagesBySeqs=async (key,seqs)=>{
    const actual=await readExact(key,seqs);
    if(!revoked&&key===root.id&&seqs.includes(first.seq!)){
      revoked=true;
      await store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify({...first,privateResultRef:"revoked-root-fixture"}),root.id,first.seq);
    }
    return actual;
  };
  try{
    const staleEmpty=await submit({op:"evidence",query:firstRef,offset:1});
    assert.equal(revoked,true);assert.equal(staleEmpty.value.refreshRequired,true);
    assert.equal(staleEmpty.value.items.length,0);assert.equal(staleEmpty.value.total,0);
  }finally{
    store.messagesBySeqs=readExact;
    await store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify(first),root.id,first.seq);
  }
  // Coding does not gain a shared root proof; the exact local shell identity
  // that the implicit coding coverage path already accepts remains usable.
  task.workKind="coding";await save();
  assert.equal((await cover("coding",literal,firstRef)).value.verified,3);
  assert.equal((await loadTaskBrief(store,root.id)).coverage!.items.find(i=>i.id==="coding")!.ref,undefined);
  task.cycleBoundarySeq=first.seq;task.runSeq=2;await save();
  await assert.rejects(cover("old-frame",literal,firstRef),/有效任务范围/);
  assert.equal((await submit({op:"evidence",query:firstRef})).value.items.length,0);
  // A stale caller cannot re-create coverage after the durable task row is
  // deleted, even when the session and an otherwise current shell row remain.
  await store.deleteEmployeeTask(task.id);
  const beforeDeletion=(await loadTaskBrief(store,root.id)).coverage;
  await assert.rejects(cover("deleted-task","Synthetic other exact result 219 USD",otherRef),/有效任务范围/);
  assert.deepEqual((await loadTaskBrief(store,root.id)).coverage,beforeDeletion);
  assert.equal(unexpected,0);
});

test("actual stopped-browser recovery index is read-only, scoped, redacted, exact and not an accepted coverage source",async t=>{
  const {engine,store}=await fixture(t);
  const {frameEvidenceSources}=await import("../server/core/phase-context");
  const {AsyncCoordinator}=await import("../server/core/async-coordinator");
  const root=await store.newSession({ownerId:"alice",employeeId:"bot",taskId:"recovery-task",groupId:"room",taskGroupId:"thread",botUserId:"viewer",asyncCoordinator:true,scene:"lightweight",model:"p/light"});
  const task:Task={id:root.taskId!,workSession:root.id,status:"running",revision:1,text:"核对合成浏览器数据",profile:"lightweight",createdAt:1,cwd:root.cwd,owner:{name:"alice",token:"alice"}};
  const save=()=>store.putEmployeeTask("bot",task.id,true,1,JSON.stringify(task));await save();
  const historicSecret="fixture-historic-account-secret-123";
  const sourceSecret="fixture-live-source-secret-456";
  let staleOnRead: (()=>Promise<void>)|undefined;
  (engine as any).employeeFor=async()=>({findTask:async()=>task,vault:{redactionContents:async(ids:Set<string>)=>{
    if(ids.has("historical-credential")&&staleOnRead){const run=staleOnRead;staleOnRead=undefined;await run();}
    return [...ids].flatMap(id=>id==="historical-credential"?[historicSecret]:[]);
  }}});
  engine.providers.chat=async()=>{throw Error("recovery is host read-only");};
  const signal=new AbortController().signal,config=await engine.config(),tools=await Tools.create(engine,root,config,signal,()=>{});
  tools.coordinator=new AsyncCoordinator(root,2,async()=>{throw Error("no redispatch");},assert.fail,s=>s);
  const model=await engine.catalog.resolve(config,"p/light");
  const submit=(args:Record<string,any>)=>tools.execute({id:"candidate",name:"task_brief",arguments:args},model);
  const make = async(seq:number,status:string,verificationStatus:"verified"|"unverified",over:Record<string,any>={},checkpointed=false)=>{
    const stage=await store.phaseStage(root,"browser_agent","computer","p/vision",seq,"phase-"+seq);
    Object.assign(stage,over);await store.saveSession(stage);
    const row=await store.append(stage.id,{role:"tool",name:"browser_eval",text:JSON.stringify({ok:true,url:"https://example.test/sample",value:"synthetic observation "+seq})});
    await recordPhaseInBrief(store,root.id,{phaseSession:stage.id,role:"browser_agent",seq,callId:"phase-"+seq,status,verificationStatus,checkpointed,
      unmetChecks:verificationStatus==="unverified"?["coverage_pending"]:[],task:"合成核对",result:"untrusted self asserted complete"});
    return {stage,row};
  };
  const accepted=await make(2,"completed","verified");
  const blocked=await make(3,"blocked","unverified");
  const incomplete=await make(4,"completed","unverified");
  const crashed=await make(5,"error","unverified");
  const active=await make(6,"blocked","unverified",{turnInProgress:true});
  const checkpoint=await make(7,"blocked","unverified",{},true);
  const foreign=await make(8,"blocked","unverified",{botUserId:"other-viewer"});
  const retired=await make(9,"blocked","unverified");
  await store.save("retired-session-context",retired.stage.id,{generation:"removed-fixture",whole:true,ids:[task.id],sources:[]});
  const missingVault=await make(10,"blocked","unverified");
  await store.append(missingVault.stage.id,{role:"assistant",calls:[{id:"unknown-vault",name:"vault_get",arguments:{credentialId:"unavailable-fixture"}}]});
  const pending=await openPhaseCoverage(store,blocked.stage,task,true,0);await pending!.update({items:[{id:"remaining-fact"}]});
  await store.append(blocked.stage.id,{role:"assistant",calls:[{id:"vault",name:"vault_get",arguments:{credentialId:"historical-credential"}}]});
  const redactor=new Redactor();redactor.add(sourceSecret);engine.redactors.set(blocked.stage.id,redactor);
  const secretObs=await store.append(blocked.stage.id,{role:"tool",name:"browser_eval",text:JSON.stringify({ok:true,value:"safe observation "+historicSecret+" "+sourceSecret})});
  const badRows:Message[]=[];
  for(const change of [{error:true},{privateResultRef:"private"},{historicalRead:true as const},{retiredContextReceipt:true as const},
    {skillReplayHash:"synthetic"},{codingGate:true as const},{text:JSON.stringify({ok:false,value:"failed private fixture"})},
    {text:JSON.stringify({ok:true,url:"https://example.test/ui-sandbox/sb-xyz",value:"sandbox fixture"})},
    {text:JSON.stringify({ok:true,value:"password: unknown-synthetic-password"})},
    {text:JSON.stringify({ok:true,url:"https://example.test/path?token=unknown-auth",value:"auth fixture"})}]){
    badRows.push(await store.append(blocked.stage.id,{role:"tool",name:"browser_eval",text:"bad observation",...change}));
  }
  await store.append(blocked.stage.id,{role:"assistant",text:"untrusted self asserted complete"});
  assert.deepEqual((await frameEvidenceSources(store,root,task)).map(s=>s.id),["main",accepted.stage.id]);
  await mainCoverage(store,root,task,{items:[{id:"remaining-fact"}]});
  const all=await submit({op:"evidence"});
  const refs=all.value.items.map((i:any)=>i.ref);
  const refOf=(f:typeof accepted)=>f.stage.id+"#"+f.row.seq;
  assert(refs.includes(refOf(accepted)));
  for(const f of [blocked,incomplete,crashed]) {
    const found=all.value.items.find((i:any)=>i.ref===refOf(f));
    assert(found&&found.candidateOnly,JSON.stringify(all.value));
    assert.deepEqual(found.checks,[]);
    assert.equal(found.verificationStatus,"unverified");
  }
  assert.equal(all.value.items.find((i:any)=>i.ref===refOf(accepted)).candidateOnly,undefined);
  for(const f of [active,checkpoint,foreign,retired,missingVault]) assert(!refs.includes(refOf(f)));
  for(const row of badRows) assert(!refs.includes(blocked.stage.id+"#"+row.seq));
  assert(!JSON.stringify(all.value).includes("untrusted self asserted complete"));
  assert.match(all.value.observationGuide,/不能把候选直接登记 verified/);
  assert.deepEqual(all.value.items.find((i:any)=>i.ref===refOf(blocked)).pendingIds,["remaining-fact"]);
  const secretRef=blocked.stage.id+"#"+secretObs.seq;
  const safe=await submit({op:"evidence",query:secretRef});
  assert.deepEqual(safe.value.items.map((i:any)=>i.ref),[secretRef]);
  assert.match(safe.value.items[0].excerpt,/\[credential redacted\]/);
  assert(!JSON.stringify(safe.value).includes(historicSecret));assert(!JSON.stringify(safe.value).includes(sourceSecret));
  assert.equal((await submit({op:"evidence",query:historicSecret})).value.total,0);
  assert.equal((await submit({op:"evidence",query:sourceSecret})).value.total,0);
  // A recovery observation is only discoverable: it still cannot be imported
  // into the main verified coverage item or close the outstanding phase.
  await assert.rejects(mainCoverage(store,root,task,{items:[{id:"remaining-fact",status:"verified",ref:refOf(blocked),evidence:"synthetic observation 3"}]}),/有效任务范围/);
  const rootInventory=(await loadTaskBrief(store,root.id)).coverage!;
  assert.equal(rootInventory.items[0].status,"pending");
  assert(checkCoverage(buildCoverageSummary(rootInventory)).includes("coverage_pending"));
  assert.equal((await loadTaskBrief(store,root.id)).phases.find(p=>p.phaseSession===blocked.stage.id)?.status,"blocked");
  assert.equal((await store.messages(root.id)).length,0,"reading candidates never appends a host proof/phase alias or model operation");
  // After a fresh snapshot, a persisted row is changed during historical
  // credential retrieval. Never return a stale candidate or match count.
  staleOnRead=()=>store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify({...blocked.row,error:true}),blocked.stage.id,blocked.row.seq).then(()=>{});
  const stale=await submit({op:"evidence",query:refOf(blocked)});
  assert.equal(stale.value.refreshRequired,true);assert.equal(stale.value.items.length,0);assert.equal(stale.value.total,0);
  await store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify(blocked.row),blocked.stage.id,blocked.row.seq);
  assert.equal((await submit({op:"evidence",query:refOf(blocked)})).value.items.length,1);
  const empty=await submit({op:"evidence",query:refOf(blocked),offset:1});
  assert.equal(empty.value.total,1);assert.equal(empty.value.items.length,0);
  // Even a match outside the page must be revalidated before its presence
  // contributes to total. The original text and seq remain unchanged.
  staleOnRead=()=>store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify({...blocked.row,privateResultRef:"revoked-fixture"}),blocked.stage.id,blocked.row.seq).then(()=>{});
  const staleEmpty=await submit({op:"evidence",query:refOf(blocked),offset:1});
  assert.equal(staleEmpty.value.refreshRequired,true);assert.equal(staleEmpty.value.total,0);assert.equal(staleEmpty.value.items.length,0);
  await store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify(blocked.row),blocked.stage.id,blocked.row.seq);
  // A fresh task frame excludes the old stopped expert observations.
  task.cycleBoundarySeq=4;task.runSeq=2;await save();
  assert.equal((await submit({op:"evidence",query:refOf(blocked)})).value.items.length,0);
  assert.equal((await submit({op:"evidence",query:refOf(incomplete)})).value.items.length,0);
});

test("controlled actual Engine A/B: explicit original quotes in ordinary expert handoff avoid one additional read batch before exact final association",{timeout:30000},async t=>{
  const run=async(paired:boolean)=>{
    const {engine,store}=await fixture(t);
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
    const employee=await engine.employee.for((await engine.employee.create({name:"Paired handoff fixture"},"owner")).id);
    await employee.control({action:"settings",useNewScheduler:true},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
    const added=await employee.execute("",{action:"add",kind:"todo",text:SOURCE_QUESTIONS_PROMPT,workKind:"general"},undefined,undefined,[],undefined,{origin:"ui",actorId:"owner",auditSource:"ui_control"});
    const job=added.value.id,quotes=["The connection is not automatically closed; use closing to close it.",
      "Only specified keys are removed; missing keys are ignored.",
      "A cycle raises CycleError; unblocked nodes remain available."];
    const claims=["连接不会自动关闭；使用closing。","清除指定键，不存在的键会被忽略。","环触发CycleError；仍可获得不受阻塞节点。"];
    let main=0,expert=0,actualReads=0,stageId="",fixedIds:string[]=[],refs:string[]=[];
    const mainSystems=new Set<string>(),expertSystems=new Set<string>();
    (engine as any).chromeFor=async()=>({execute:async(_session:string,_cwd:string,a:any)=>{
      assert.equal(a.operation,"browser_tabs");assert.equal(a.action,"open");
      const i=SOURCE_QUESTIONS_URLS.indexOf(a.url);assert(i>=0);actualReads++;
      return {tab:"T"+i,snapshotId:"long-result-"+i,url:a.url,text:"Background.\n".repeat(2300)+quotes[i]+"\nRest."};
    }});
    engine.providers.chat=async(model,system,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      assert(!/delivery-(?:review|preview)|^audit:/.test(scene||""));
      if(model.selection==="p/light"){
        mainSystems.add(system);
        if(++main===1){
          const task=(await employee.findTask(job))!,root=await store.session(task.workSession!);
          const set=(await ensureTaskRequirementSet(store,root,task))!;
          assert.equal(set.items.length,3);fixedIds=set.items.map(i=>i.id);
          return call("delegate","delegate",{scene:"computer",scope:"docs",coverage:false,task:SOURCE_QUESTIONS_PROMPT+"\nIDs: "+fixedIds.join(",")});
        }
        const host=rows.findLast(m=>m.role==="user"&&m.phaseWork?.stage&&m.text?.includes("专家回执，仅供核验"))!;
        assert.ok(host?.phaseWork?.stage);
        stageId=host.phaseWork.stage!;
        const task=(await employee.findTask(job))!;
        const savedHost=(await store.messages(task.workSession!)).findLast(r=>r.role==="user"&&r.phaseWork?.stage===stageId&&r.text?.includes("专家回执，仅供核验"))!;
        const event=JSON.parse(savedHost.text!.slice(savedHost.text!.indexOf("\n")+1));
        const original=await store.messages(stageId);
        refs=SOURCE_QUESTIONS_URLS.map(url=>stageId+"#"+original.find(r=>r.role==="tool"&&r.name==="browser_tabs"&&r.text?.includes(url))!.seq);
        if(main===2){
          // A scripted cautious coordinator requires the observed excerpt,
          // not mere guesswork from a specialist's adjacent report prose.
          const linked=refs.map((ref,i)=>event.observations?.find((o:any)=>o.ref===ref)?.excerpt?.includes(quotes[i]));
          assert.deepEqual(linked,paired?[true,true,true]:[false,false,false]);
          if(paired)for(let i=0;i<quotes.length;i++)assert(host.text?.includes(refs[i])&&host.text?.includes(quotes[i]),"actual model projection retains source reference and literal");
          if(!paired)return {role:"assistant",calls:quotes.map((q,i)=>({id:"read-original-"+i,name:"task_brief",arguments:{op:"evidence",query:q}}))};
        }else{
          assert.equal(main,3);assert(!paired);
          for(let i=0;i<quotes.length;i++){
            const found=rows.findLast(r=>r.role==="tool"&&r.name==="task_brief"&&r.text?.includes(refs[i])&&r.text?.includes(quotes[i]));
            assert.ok(found,"baseline extra evidence read recovers same original quote");
          }
        }
        return call("done","task_complete",{summary:claims.join("\n"),evidence:refs.join("；"),deliverableRefs:[],
          coverage:fixedIds.map((id,i)=>({id,claim:claims[i],ref:refs[i],evidence:quotes[i]}))});
      }
      expertSystems.add(system);
      assert(!system.includes("m00042 原文：“实际返回的连续短句”"));
      assert(rows.some(r=>r.text?.includes('m00042 原文：“实际返回的连续短句”')));
      if(++expert===1)return {role:"assistant",calls:SOURCE_QUESTIONS_URLS.map((url,i)=>({id:"open-"+i,name:"browser_tabs",arguments:{action:"open",url}}))};
      assert.equal(expert,2);
      const lines=SOURCE_QUESTIONS_URLS.map((url,i)=>{
        const observed=rows.find(r=>r.role==="tool"&&r.name==="browser_tabs"&&r.text?.includes(url));
        assert(observed?.seq);
        return paired?"m"+String(observed.seq).padStart(5,"0")+" 原文：“"+quotes[i]+"”":"Source quote: “"+quotes[i]+"”";
      });
      return {role:"assistant",text:lines.join("\n")};
    };
    await employee.update(s=>{employee.task(s,job).status="running";});
    employee.busy.set(job,{computer:false,session:""});
    await employee.run(employee.task(await employee.state(),job));
    const done=employee.task(await employee.state(),job);
    assert.equal(done.status,"done",JSON.stringify(done.waiting||done.result));
    assert.equal(expert,2);assert.equal(actualReads,3);assert.equal(main,paired?2:3);
    assert.equal(mainSystems.size,1);assert.equal(expertSystems.size,1);
    const rootRows=await store.messages(done.workSession!);
    assert.equal(rootRows.filter(r=>r.role==="tool"&&r.name==="delegate").length,1);
    assert.equal(rootRows.filter(r=>r.role==="tool"&&r.name==="task_brief").length,paired?0:3);
    const {readDeliveryVersion}=await import("../server/core/delivery-versions");
    const selected=await readDeliveryVersion(store,employee.employeeId,done,done.deliveryVersions!.at(-1)!.id);
    assert.ok(selected&&"text" in selected&&selected.hostAcceptance);
    assert.equal(selected.hostAcceptance.requiredCount,3);
    assert.equal(selected.hostAcceptance.coverage?.sourceAssociationCount,3);
    assert.equal(selected.hostAcceptance.coverage?.programVerifiedCount,0);
    assert.equal(selected.hostAcceptance.semantic,"not_performed");
    assert.equal(selected.hostRequirementClaims?.length,3);
    assert(selected.hostRequirementClaims?.every(c=>c.citationState==="native_observation"));
    return {rounds:main+expert,reads:actualReads,associated:selected.hostAcceptance.coverage?.sourceAssociationCount};
  };
  const before=await run(false),after=await run(true);
  assert.deepEqual(before,{rounds:5,reads:3,associated:3});
  assert.deepEqual(after,{rounds:4,reads:3,associated:3});
});

test("controlled Engine source-only citation refusal preserves exact prior evidence and can close by repairing only the citation",{timeout:30000},async t=>{
  const {engine,store}=await fixture(t);
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
  const employee=await engine.employee.for((await engine.employee.create({name:"Citation repair fixture"},"owner")).id);
  await employee.control({action:"settings",useNewScheduler:true},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
  const urls=["https://example.test/docs/alpha","https://example.test/docs/beta","https://example.test/docs/gamma"];
  const prompt="仅查以下三个官方文档网页，给出三个独立结论：\n1. "+urls[0]+" ：Alpha 功能的默认状态是什么？\n2. "+urls[1]+" ：Beta 功能的默认状态是什么？\n3. "+urls[2]+" ：Gamma 功能的默认状态是什么？\n每项一条中文结论和对应原文短引。只限这三个问题，依据实际打开的网页可见正文，不运行代码、不登录、不查询其他网站。";
  const added=await employee.execute("",{action:"add",kind:"todo",text:prompt,workKind:"general"},undefined,undefined,[],undefined,{origin:"ui",actorId:"owner",auditSource:"ui_control"});
  const job=added.value.id;
  const quotes=["Alpha is enabled by default.","Beta is disabled by default.","Gamma is enabled by default."];
  const claims=["Alpha 默认启用。","Beta 默认关闭。","Gamma 默认启用。"];
  let main=0,expert=0,reads=0,ids:string[]=[],refs:string[]=[];
  let diagnostic:any;
  (engine as any).chromeFor=async()=>({execute:async(_s:string,_c:string,a:any)=>{
    assert.equal(a.operation,"browser_tabs");assert.equal(a.action,"open");
    const i=urls.indexOf(a.url);assert(i>=0);reads++;
    return {tab:"T"+i,snapshotId:"snapshot-"+i,url:a.url,text:quotes[i]};
  }});
  engine.providers.chat=async(model,_system,rows)=>{
    if(model.selection==="p/light"){
      if(++main===1){
        const task=(await employee.findTask(job))!,root=await store.session(task.workSession!);
        const set=(await ensureTaskRequirementSet(store,root,task))!;
        assert.equal(set.items.length,3);ids=set.items.map(i=>i.id);
        return call("delegate","delegate",{scene:"computer",scope:"docs",coverage:false,task:prompt});
      }
      const host=rows.findLast(r=>r.role==="user"&&r.phaseWork?.stage&&r.text?.includes("专家回执，仅供核验"));
      assert(host?.phaseWork?.stage);
      const stage=host.phaseWork.stage, originals=await store.messages(stage);
      refs=urls.map(url=>stage+"#"+originals.find(r=>r.role==="tool"&&r.name==="browser_tabs"&&r.text?.includes(url))!.seq);
      if(main===2){
        const task=(await employee.findTask(job))!,root=await store.session(task.workSession!);
        const rootRows=await store.messages(root.id);
        const {HostDeliveryGate}=await import("../server/core/host-delivery-gate");
        const {TASK_BRIEF_KIND}=await import("../server/core/store");
        const {coverageCycle}=await import("../server/core/phase-context");
        const gate=new HostDeliveryGate(store,root,new AbortController().signal,new Redactor());
        const coverage=ids.map((id,i)=>({id,claim:claims[i],ref:refs[i],evidence:quotes[i]}));
        const proposal={summary:claims.join("\n"),evidence:"m99999",body:"",files:[],waived:[],coverage};
        const wrong=await gate.check(task,rootRows,{...proposal,coverage:coverage.map(x=>({...x,ref:"f".repeat(32)+"#999"}))});
        assert("missing" in wrong&&!wrong.citationRepair,"fabricated foreign refs cannot qualify for citation-only guidance");
        assert(wrong.citationCandidates?.every(ref=>!ref.startsWith("f".repeat(32))));
        const badQuote=await gate.check(task,rootRows,{...proposal,coverage:coverage.map(x=>({...x,evidence:"Not in any original page."}))});
        assert("missing" in badQuote&&!badQuote.citationRepair,"incorrect original quote does not produce verified pairs");
        const untrustedToken=await gate.check(task,rootRows,{...proposal,evidence:"untrusted-prefix-"+"z".repeat(100)+"#99999"});
        assert("missing" in untrustedToken&&!untrustedToken.citationRepair,"arbitrary long prefix cannot be copied into specialized error fields");
        const manyInvalid=await gate.check(task,rootRows,{...proposal,evidence:Array.from({length:12},(_,i)=>"a".repeat(32)+"#"+(i+1)).join(" ")+" untrusted-prefix-"+"z".repeat(100)+"#987"});
        assert("missing" in manyInvalid&&!manyInvalid.citationRepair,"truncated invalid references disable specialized repair");
        assert(manyInvalid.missing.some(m=>m.includes("未逐一显示")));
        const brief=await loadTaskBrief(store,root.id);
        try{
          await store.save(TASK_BRIEF_KIND,root.id,{...brief,coverage:{cycle:coverageCycle(root.taskId,task),since:0,revision:1,items:[{id:"unsettled",status:"pending",optional:false}]}});
          const mixed=await gate.check(task,rootRows,proposal);
          assert("missing" in mixed&&!mixed.citationRepair,"a genuine inventory gap must retain ordinary repair flow");
          assert(mixed.missing.length>1);
        }finally{await store.save(TASK_BRIEF_KIND,root.id,brief);}
      }
      if(main===3){
        const task=(await employee.findTask(job))!;
        const rejection=(await store.messages(task.workSession!)).findLast(r=>r.role==="tool"&&r.name==="task_complete")!;
        diagnostic=JSON.parse(rejection.text!);
        assert.equal(diagnostic.code,"delivery_evidence_missing");
        assert(diagnostic.missing.some((x:string)=>x.includes("99999")));
        assert.equal(diagnostic.missing.length,1,"one wrong reference is one error, not its candidate hint and repeated description");
        assert.deepEqual(diagnostic.citationRepair.invalid,[{ref:"m99999",fields:["evidence","summary"]},{ref:"main#99999",fields:["evidence"]}]);
        assert.deepEqual(diagnostic.citationRepair.existingPairs.map((p:any)=>p.refs[0]).sort(),[...refs].sort());
        assert.match(diagnostic.next,/仅重新提交 task_complete/);
        const visible=rows.findLast(r=>r.role==="tool"&&r.name==="task_complete")?.text||"";
        assert(visible.includes("citationRepair")&&visible.includes("existingPairs")&&refs.every(ref=>visible.includes(ref)));
        assert(!diagnostic.citationCandidates,"do not bury exact valid pairs among broad fallback candidates");
      }
      assert(main<=3,"must not obtain new observations");
      return call("complete-"+main,"task_complete",{summary:claims.join("\n")+(main===2?"\n回执 m99999":""),evidence:main===2?"m99999 / main#99999":refs.join("；"),deliverableRefs:[],
        coverage:ids.map((id,i)=>({id,claim:claims[i],ref:refs[i],evidence:quotes[i]}))});
    }
    if(++expert===1)return {role:"assistant",calls:urls.map((url,i)=>({id:"open-"+i,name:"browser_tabs",arguments:{action:"open",url}}))};
    assert.equal(expert,2);
    return {role:"assistant",text:urls.map((url,i)=>{
      const observed=rows.find(r=>r.role==="tool"&&r.name==="browser_tabs"&&r.text?.includes(url))!;
      return "m"+String(observed.seq).padStart(5,"0")+" 原文：“"+quotes[i]+"”";
    }).join("\n")};
  };
  await employee.update(s=>{employee.task(s,job).status="running";});
  employee.busy.set(job,{computer:false,session:""});
  await employee.run(employee.task(await employee.state(),job));
  const done=employee.task(await employee.state(),job);
  assert.equal(done.status,"done",JSON.stringify(done.waiting||done.result));
  assert.equal(main,3);assert.equal(expert,2);assert.equal(reads,3);
  assert(diagnostic);
  assert.equal(diagnostic.missing.length,1);
  const rootRows=await store.messages(done.workSession!);
  assert.equal(rootRows.filter(r=>r.role==="tool"&&r.name==="delegate").length,1);
  assert.equal(rootRows.filter(r=>r.role==="tool"&&r.name==="send_message").length,0);
  console.log("SYNTHETIC_CITATION_REFUSAL missingCount="+diagnostic.missing.length+" exactPairs="+diagnostic.citationRepair.existingPairs.length);
  const {readDeliveryVersion}=await import("../server/core/delivery-versions");
  const selected=await readDeliveryVersion(store,employee.employeeId,done,done.deliveryVersions!.at(-1)!.id);
  assert.ok(selected&&"text" in selected&&selected.hostAcceptance);
  assert.equal(selected.hostAcceptance.coverage?.sourceAssociationCount,3);
  assert.equal(selected.hostAcceptance.semantic,"not_performed");
  assert(selected.hostRequirementClaims?.every(c=>c.citationState==="native_observation"));
});
