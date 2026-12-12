import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Redactor, sleep } from "../server/core/util";
import {
  buildPhaseContextBrief,
  deleteTaskBriefNote,
  executePhaseContextTool,
  inspectTaskContext,
  loadTaskBrief,
  recallAcrossScope,
  recordPhaseInBrief,
  resolveContextRefs,
  searchAcrossScope,
  templateBriefKey,
  upsertTaskBriefNote,
} from "../server/core/phase-context";
import { phaseIndex } from "../web/src/agent-phases.js";
import { EMPLOYEE_SCENE_RULES } from "../server/core/prompt";
import { specialistSystemPrompt } from "../server/core/agent-phase";

const call = (id: string, name: string, args: Record<string, any>) => ({
  role: "assistant" as const,
  calls: [{ id, name, arguments: args }],
});

test("TaskBrief persists structured notes, blocks credentials, merges resumed phases, and builds bounded phase brief", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "vega-brief-unit-"));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const store = await Store.open(":memory:");
  try {
    const parent = await store.newSession({ cwd, title: "TAPD 埋点任务", scene: "lightweight" });
    await store.append(parent.id, { role: "user", text: "开发 TAPD 1120427 埋点需求" });
    await store.append(parent.id, { role: "assistant", calls: [{ id: "m1", name: "mcp", arguments: { op: "call", server: "tapd", tool: "stories_get" } }] });
    await store.append(parent.id, { role: "tool", callId: "m1", name: "mcp", text: JSON.stringify({ id: "1120427", name: "PC & Console 筛选器埋点", detail: "KPI Trends/Stats/Countries 全部筛选器" }) });
    await store.append(parent.id, { role: "assistant", calls: [{ id: "v1", name: "vault_get", arguments: { id: "ssh-key" } }] });
    await store.append(parent.id, { role: "tool", callId: "v1", name: "vault_get", text: JSON.stringify({ content: "TOP_SECRET_SSH_KEY_12345" }) });

    const redact = new Redactor();
    redact.add("TOP_SECRET_SSH_KEY_12345");

    // Credential rejection on task_brief writes
    await assert.rejects(
      () => upsertTaskBriefNote(store, parent.id, { key: "bad", content: "token is TOP_SECRET_SSH_KEY_12345" }, redact),
      /禁止将凭据/,
    );

    // Valid upsert + update + delete
    await upsertTaskBriefNote(store, parent.id, { key: "ogdb_rules", title: "OGDB 编号规范", content: "榜单 305205001-011；Stats 305208001-015", source: "browser_agent:b1" }, redact);
    await upsertTaskBriefNote(store, parent.id, { key: "temp_key", content: "to delete" }, redact);
    const del = await deleteTaskBriefNote(store, parent.id, "temp_key");
    assert.equal(del.removed, true);

    // Record phase and merge when resumed with same phaseSession
    await recordPhaseInBrief(store, parent.id, {
      phaseSession: "code-s1",
      role: "code_agent",
      seq: 10,
      status: "blocked",
      task: "实现埋点第一段",
      result: "[BLOCKED] 缺少 OGDB 编号",
      evidence: { filesChanged: ["/repo/a.ts"], commands: [], failedCommands: 0 },
      codeLedger: { filesChanged: [{ path: "/repo/a.ts", edits: 1 }], passedChecks: ["npm run check"], oomBlocked: ["go test ./all"], failedChecks: [] },
    }, redact);
    await recordPhaseInBrief(store, parent.id, {
      phaseSession: "code-s1",
      role: "code_agent",
      seq: 15,
      status: "completed",
      task: "补齐 OGDB 编号并提交",
      result: "已完成 a.ts 和 b.ts 改动",
      evidence: { filesChanged: ["/repo/b.ts"], commands: [], failedCommands: 0 },
      codeLedger: { filesChanged: [{ path: "/repo/a.ts", edits: 1 }, { path: "/repo/b.ts", edits: 1 }], passedChecks: ["npm test"], oomBlocked: [], failedChecks: [] },
    }, redact);

    const brief = await loadTaskBrief(store, parent.id);
    assert.equal(brief.notes.length, 1);
    assert.equal(brief.phases.length, 1, "resumed phaseSession must merge into one phase entry");
    assert.deepEqual(brief.phases[0].filesChanged, ["/repo/a.ts", "/repo/b.ts"]);
    assert.deepEqual(brief.phases[0].passedChecks, ["npm run check", "npm test"]);
    assert.deepEqual(brief.phases[0].oomBlocked, ["go test ./all"]);

    const rendered = await buildPhaseContextBrief(store, parent.id, {
      currentPhaseSession: "browser-s2",
      role: "browser_agent",
      task: {
        id: "t1",
        title: "PC & Console 埋点",
        text: "开发 TAPD 1120427 埋点需求",
        status: "running",
        createdAt: Date.now(),
        profile: "p",
        cwd: "/repo",
        owner: { token: "o", name: "owner" },
        plan: [{ content: "调研 OGDB", status: "completed" }, { content: "编码实现", status: "in_progress" }],
        stepOutputs: [{ step: 1, label: "调研报告", ref: 3, text: "已确认 305205007 复用规则" }],
      },
      redact,
    });

    assert(rendered.includes("PC & Console 埋点"));
    assert(rendered.includes("ogdb_rules"));
    assert(rendered.includes("305205001-011"));
    assert(rendered.includes("/repo/a.ts"));
    assert(rendered.includes("go test ./all"));
    assert(rendered.includes("code-s1"));
    assert(rendered.includes("mcp(tapd/stories_get)"));
    assert(rendered.includes("调研报告"));
    assert(!rendered.includes("TOP_SECRET_SSH_KEY_12345"), "vault secrets must never leak into phase brief");
  } finally {
    await store.close();
  }
});

test("cross-phase phase_context, search_context, recall, and contextRefs respect authorization and redact secrets", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "vega-phase-auth-"));
  const otherCwd = await mkdtemp(join(tmpdir(), "vega-phase-other-"));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  t.after(() => rm(otherCwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const store = await Store.open(":memory:");
  try {
    const parent = await store.newSession({ cwd, title: "Parent", scene: "lightweight" });
    const otherParent = await store.newSession({ cwd: otherCwd, title: "Other", scene: "lightweight" });

    const m1 = await store.append(parent.id, { role: "user", text: "原始需求：查询 OGDB 表格并编码" });
    const m2 = await store.append(parent.id, { role: "tool", callId: "mcp1", name: "mcp", text: "TAPD 正文：KPI Trends 筛选器 305205007 复用规则" });
    const mSecret = await store.append(parent.id, { role: "tool", callId: "v1", name: "vault_get", text: "SUPER_SECRET_PASSWORD_999" });

    const browserStage = await store.phaseStage(parent, "browser_agent", "computer", "p/vision", 5, "call-b1");
    await store.append(browserStage.id, { role: "user", text: "查看 OGDB 表格" });
    await store.append(browserStage.id, { role: "assistant", text: "OGDB 完整结果：组合榜单 305205001-011，Stats Segment 305208009-015" });

    const codeStage = await store.phaseStage(parent, "code_agent", "coding", "p/code", 7, "call-c1");
    const foreignStage = await store.phaseStage(otherParent, "browser_agent", "computer", "p/vision", 1, "call-f1");
    await store.append(foreignStage.id, { role: "assistant", text: "FOREIGN_PRIVATE_DATA" });

    await upsertTaskBriefNote(store, parent.id, { key: "spec", title: "定稿口径", content: "确认后仅报新增勾选单项，取消不报" });

    const redact = new Redactor();
    redact.add("SUPER_SECRET_PASSWORD_999");

    // 1. phase_context: read sibling browser phase result
    const readRes = await executePhaseContextTool(store, codeStage, {
      op: "read_phase",
      phaseSession: browserStage.id,
      section: "result",
    }, { redact });
    assert(readRes.text.includes("305208009-015"));

    // 2. phase_context: read parent MCP message & ensure vault_get is masked
    const readParent = await executePhaseContextTool(store, codeStage, {
      op: "read_parent",
      positions: [m2.seq!, mSecret.seq!],
    }, { redact });
    assert(readParent.text.includes("305205007 复用规则"));
    assert(readParent.text.includes("[vault_get result omitted for security]"));
    assert(!readParent.text.includes("SUPER_SECRET_PASSWORD_999"));

    // 3. Cross-session authorization check: cannot read foreign stage
    await assert.rejects(
      () => executePhaseContextTool(store, codeStage, { op: "read_phase", phaseSession: foreignStage.id }),
      /未找到属于当前任务的阶段会话/,
    );

    // 4. searchAcrossScope finds parent and sibling phase hits without leaking secrets
    const searchAll = await searchAcrossScope(store, codeStage, "305208009", "all", [], redact);
    assert(searchAll.hits.some((h) => String(h.block).includes(browserStage.id)));
    const searchSecret = await searchAcrossScope(store, codeStage, "SUPER_SECRET_PASSWORD_999", "all", [], redact);
    assert.equal(searchSecret.hits.length, 0);

    // 5. recallAcrossScope reads parent message by position and sibling phase by query
    const recalledParent = await recallAcrossScope(store, codeStage, { scope: "parent", positions: [m1.seq!, m2.seq!] }, redact);
    assert.equal((recalledParent.messages as any[]).length, 2);
    const recalledPhase = await recallAcrossScope(store, codeStage, { scope: "phase", phaseSession: browserStage.id, query: "305205001" }, redact);
    assert.equal((recalledPhase.messages as any[]).length, 1);

    // 6. resolveContextRefs mounts phase, msg, and brief verbatim
    const mounted = await resolveContextRefs(store, parent, [
      `phase:${browserStage.id}`,
      `msg:${m2.seq!}`,
      "brief:spec",
    ], { redact });
    assert(mounted.includes("305208009-015"));
    assert(mounted.includes("305205007 复用规则"));
    assert(mounted.includes("确认后仅报新增勾选单项"));
  } finally {
    await store.close();
  }
});

test("end-to-end: auto brief injection, cross-phase phase_context, task_brief, contextRefs, and resumePhase session reuse", { timeout: 15000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "vega-phase-ctx-"));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => {
    engine.employee.closed = true;
    await engine.close();
    await store.close();
  });

  await store.put("config", {
    model: "p/light",
    scenes: { lightweight: ["p/light"], coding: ["p/code"], computer: ["p/vision"] },
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: {
          light: { limit: { context: 128000, output: 8192 } },
          code: { limit: { context: 128000, output: 8192 } },
          vision: { limit: { context: 128000, output: 8192 }, supportsImages: true },
        },
      },
    },
  });

  const employee = await engine.employee.for((await engine.employee.create({ name: "Context Emp", cwd }, "owner")).id);
  const until = async (cond: () => unknown) => {
    for (let i = 0; i < 400; i++) {
      if (await cond()) return;
      await sleep(5);
    }
    throw Error("timed out waiting for task completion");
  };

  let browserStageId = "";
  let codeStageId = "";
  let coordinatorTurns = 0;
  let codeStageTurns = 0;
  let observedAutoBriefInCode = false;
  let observedMountedRefInResumedCode = false;
  let observedPriorTurnInResumedCode = false;
  let observedCrossPhaseRead = false;

  engine.providers.chat = async (model, _system, messages, definitions, _signal, _emit, sessionId) => {
    const session = await store.session(sessionId!);
    const defNames = new Set(definitions.map((d) => d.name));

    // Coordinator (lightweight)
    if (!session.phaseRole) {
      coordinatorTurns++;
      assert(defNames.has("phase_context"), "coordinator must have phase_context tool");
      assert(defNames.has("task_brief"), "coordinator must have task_brief tool");
      const codeTool = definitions.find((d) => d.name === "code_agent");
      assert(codeTool?.parameters?.properties?.resumePhase, "code_agent schema must expose resumePhase");
      assert(codeTool?.parameters?.properties?.contextRefs, "code_agent schema must expose contextRefs");

      if (coordinatorTurns === 1) {
        // Step 1: Write shared fact to task_brief + dispatch browser_agent in same turn (conflict rule orders write before phase)
        return {
          role: "assistant",
          calls: [
            { id: "tb1", name: "task_brief", arguments: { op: "set", key: "req_summary", title: "需求口径", content: "多选确认后仅报新增勾选，取消不报" } },
            { id: "br1", name: "browser_agent", arguments: { task: "查 OGDB 表格编号" } },
          ],
        };
      }
      if (coordinatorTurns === 2) {
        const brTool = messages.findLast((m) => m.role === "tool" && m.name === "browser_agent");
        const brReceipt = JSON.parse(brTool!.text!.replace(/^\[m\d+\]\s*/, ""));
        browserStageId = brReceipt.phaseSession;
        assert.equal(brReceipt.status, "completed");
        // Step 2: Dispatch code_agent with a short task — relies on auto-injected brief + phase_context
        return call("cd1", "code_agent", { task: "写第一段代码并核对 OGDB 编号" });
      }
      if (coordinatorTurns === 3) {
        const cdTool = messages.findLast((m) => m.role === "tool" && m.name === "code_agent");
        const cdReceipt = JSON.parse(cdTool!.text!.replace(/^\[m\d+\]\s*/, ""));
        codeStageId = cdReceipt.phaseSession;
        assert.equal(cdReceipt.status, "blocked");
        // Step 3: Resume the exact same code_agent phaseSession with contextRefs mounting browser phase + brief
        return call("cd2", "code_agent", {
          task: "基于已补充的 OGDB 编号继续写第二段代码并结束",
          resumePhase: codeStageId,
          contextRefs: [`phase:${browserStageId}`, "brief:req_summary"],
        });
      }
      if (coordinatorTurns === 4) {
        const cdTool2 = messages.findLast((m) => m.role === "tool" && m.name === "code_agent");
        const cdReceipt2 = JSON.parse(cdTool2!.text!.replace(/^\[m\d+\]\s*/, ""));
        assert.equal(cdReceipt2.phaseSession, codeStageId, "resumed phase must reuse the same phaseSession ID");
        assert.equal(cdReceipt2.resumed, true, "resumed receipt must indicate resumed=true");
        assert.equal(cdReceipt2.status, "completed");
        assert(cdReceipt2.result.includes("第二段已完成"), "resumed receipt must return only the new turn's final reply");
        assert(!cdReceipt2.result.includes("[BLOCKED]"), "resumed receipt must not return prior turn's blocked reply");
        assert.deepEqual(cdReceipt2.evidence.filesChanged, [join(cwd, "part2.ts")], "turn evidence must reflect current turn edits");
        assert(cdReceipt2.restorePoint.includes("已改 2 个文件"), "cumulative restorePoint must include both part1.ts and part2.ts");
        return {
          role: "assistant",
          text: "已复用阶段上下文完成两段编码。",
          calls: [{
            id: "done",
            name: "task_complete",
            arguments: {
              summary: "全部完成",
              evidence: "part1.ts 与 part2.ts 均已写入并核验",
              deliverableRefs: [],
            },
          }],
        };
      }
      if (coordinatorTurns === 5) {
        const prevComplete = messages.findLast((m) => m.role === "tool" && m.name === "task_complete");
        const parsed = JSON.parse(prevComplete!.text!.replace(/^\[m\d+\]\s*/, ""));
        assert.equal(parsed.code, "outline_review_required");
        assert(Array.isArray(parsed.phaseAuditAnomalies) && parsed.phaseAuditAnomalies.length >= 1);
        return {
          role: "assistant",
          calls: [{
            id: "done-reviewed",
            name: "task_complete",
            arguments: {
              summary: "全部完成",
              evidence: "part1.ts 与 part2.ts 均已写入并核验",
              deliverableRefs: [],
              outlineReview: parsed.changedSteps.map((requirement: string) => ({
                requirement,
                status: "not_applicable",
                evidence: "已在阶段边界确认未运行构建校验与模拟浏览说明。",
              })),
            },
          }],
        };
      }
      throw Error(`unexpected coordinator turn ${coordinatorTurns}`);
    }

    // Specialist: browser_agent
    if (session.phaseRole === "browser_agent") {
      assert(defNames.has("phase_context"));
      assert(defNames.has("task_brief"));
      const allDynamic = messages.filter((m) => m.runtime === "dynamic").map((m) => m.text || "").join("\n");
      assert(allDynamic.includes("多选确认后仅报新增勾选"), "browser_agent must inherit task_brief written in same coordinator batch");
      if (!messages.some((m) => m.role === "tool" && m.name === "task_brief")) {
        return call("btb", "task_brief", { op: "set", key: "ogdb_ids", title: "OGDB 编号", content: "新增编号 305208016-305208020" });
      }
      return { role: "assistant", text: "OGDB 核对完成：可用编号段 305208016-305208020。" };
    }

    // Specialist: code_agent (runs twice inside the SAME resumed phaseSession!)
    if (session.phaseRole === "code_agent") {
      codeStageTurns++;
      assert(defNames.has("phase_context"));
      assert(defNames.has("task_brief"));
      const allDynamic = messages.filter((m) => m.runtime === "dynamic").map((m) => m.text || "").join("\n");

      if (codeStageTurns === 1) {
        // Verify Scheme 1 + 4: auto-injected brief has both coordinator note and browser_agent's note + phase index
        if (allDynamic.includes("ogdb_ids") && allDynamic.includes(browserStageId) && allDynamic.includes("305208016-305208020")) {
          observedAutoBriefInCode = true;
        }
        // Verify Scheme 2: code_agent reads browser_agent's full result via phase_context
        return call("pc1", "phase_context", { op: "read_phase", phaseSession: browserStageId, section: "result" });
      }
      if (codeStageTurns === 2) {
        const pcTool = messages.findLast((m) => m.role === "tool" && m.name === "phase_context");
        if (pcTool?.text?.includes("可用编号段 305208016-305208020")) {
          observedCrossPhaseRead = true;
        }
        return call("w1", "write", { path: join(cwd, "part1.ts"), content: "export const part1 = 305208016;\n" });
      }
      if (codeStageTurns === 3) {
        return { role: "assistant", text: "[BLOCKED] part1 已写完，等待主控确认第二段范围。" };
      }
      if (codeStageTurns === 4) {
        // Now inside the RESUMED turn of the SAME session!
        const userMsgs = messages.filter((m) => m.role === "user" && m.runtime !== "dynamic");
        const lastUserText = userMsgs.at(-1)?.text || "";
        if (lastUserText.includes("[主控显式挂载的上下文原文") && lastUserText.includes("可用编号段 305208016-305208020") && lastUserText.includes("多选确认后仅报新增勾选")) {
          observedMountedRefInResumedCode = true;
        }
        // Must still see its own Turn 1 assistant reply & write history!
        if (messages.some((m) => m.role === "assistant" && m.text?.includes("part1 已写完"))) {
          observedPriorTurnInResumedCode = true;
        }
        return call("w2", "write", { path: join(cwd, "part2.ts"), content: "export const part2 = 305208017;\n" });
      }
      if (codeStageTurns === 5) {
        return { role: "assistant", text: "第二段已完成，part2.ts 已写入。" };
      }
      if (codeStageTurns === 6) {
        assert(messages.at(-1)?.text?.includes("[宿主收口自检]") && messages.at(-1)?.text?.includes("no_check_command_after_edit"));
        return { role: "assistant", text: "第二段已完成，part2.ts 已写入（未执行构建校验，已确认边界）。" };
      }
      throw Error(`unexpected code_agent turn ${codeStageTurns}`);
    }
    throw Error("unexpected role");
  };

  const created = await employee.execute("", { action: "add", kind: "todo", text: "端到端验证跨阶段上下文与续做" });
  const taskId = created.value.id;
  engine.employee.closed = false;
  await engine.employee.drain();
  await until(async () => employee.task(await employee.state(), taskId).status === "done");

  assert.equal(observedAutoBriefInCode, true, "code_agent must receive auto-injected task brief & prior phase digest");
  assert.equal(observedCrossPhaseRead, true, "code_agent must read sibling browser_agent output via phase_context");
  assert.equal(observedMountedRefInResumedCode, true, "resumed code_agent must receive mounted contextRefs");
  assert.equal(observedPriorTurnInResumedCode, true, "resumed code_agent must retain prior turn conversation history");

  // Verify web phaseIndex cleanly indexes both original and resumed code_agent calls sharing the same phaseSession
  const task = employee.task(await employee.state(), taskId);
  const parentMessages = await store.messages(task.workSession);
  const indexed = phaseIndex(parentMessages);
  assert.equal(indexed.length, 3, "browser + initial code + resumed code must produce 3 phase cards");
  assert.equal(indexed[1].phaseSession, codeStageId);
  assert.equal(indexed[1].status, "blocked");
  assert.equal(indexed[2].phaseSession, codeStageId);
  assert.equal(indexed[2].status, "returned");

  // Verify persisted phaseRuns preserves full chronological dispatch order across resumePhase
  const codeSession = await store.session(codeStageId);
  assert.equal(codeSession.phaseRuns?.length, 2, "resumed phaseSession must keep both initial and resumed runs");
  assert.equal(codeSession.phaseRuns![0].resumed, false);
  assert.equal(codeSession.phaseRuns![0].callId, "cd1");
  assert(codeSession.phaseRuns![0].taskSummary?.includes("写第一段代码"));
  assert.equal(codeSession.phaseRuns![0].startMsgSeq, 1);
  assert.equal(codeSession.phaseRuns![1].resumed, true);
  assert.equal(codeSession.phaseRuns![1].callId, "cd2");
  assert(codeSession.phaseRuns![1].taskSummary?.includes("继续写第二段代码"));
  assert(codeSession.phaseRuns![1].seq > codeSession.phaseRuns![0].seq, "resumed run seq must advance strictly after initial run");
  assert((codeSession.phaseRuns![1].startMsgSeq || 0) > 1, "resumed run must record its starting message seq for UI jump");

  // Verify prompt rules expose the new collaboration capabilities
  assert(EMPLOYEE_SCENE_RULES.includes("resumePhase"));
  assert(EMPLOYEE_SCENE_RULES.includes("contextRefs"));
  assert(EMPLOYEE_SCENE_RULES.includes("task_brief"));
  assert(specialistSystemPrompt("code_agent").includes("phase_context"));
  assert(specialistSystemPrompt("browser_agent").includes("phase_context"));
});

test("resumePhase rejects mismatched role/foreign session and legacy parent messages reconstruct phase digest", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "vega-phase-edge-"));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => {
    engine.employee.closed = true;
    await engine.close();
    await store.close();
  });

  await store.put("config", {
    model: "p/light",
    scenes: { lightweight: ["p/light"], coding: ["p/code"], computer: ["p/vision"] },
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: {
          light: { limit: { context: 128000, output: 8192 } },
          code: { limit: { context: 128000, output: 8192 } },
          vision: { limit: { context: 128000, output: 8192 }, supportsImages: true },
        },
      },
    },
  });

  // 1. Legacy session fallback: no TaskBrief saved, only parent tool receipt messages
  const legacyParent = await store.newSession({ cwd, title: "Legacy Session", scene: "lightweight" });
  await store.append(legacyParent.id, { role: "user", text: "老会话原始任务" });
  await store.append(legacyParent.id, { role: "assistant", calls: [{ id: "old-b1", name: "browser_agent", arguments: { task: "查旧页面" } }] });
  await store.append(legacyParent.id, {
    role: "tool",
    callId: "old-b1",
    name: "browser_agent",
    text: JSON.stringify({
      status: "completed",
      phaseSession: "legacy-b1",
      result: "已核实旧页面埋点 305205007",
      evidence: { visitedUrls: [{ url: "http://example.test/old" }], tabs: [], screenshots: [], documentPaths: [], errors: [] },
    }),
  });
  const legacyBrief = await buildPhaseContextBrief(store, legacyParent.id, { role: "code_agent" });
  assert(legacyBrief.includes("legacy-b1"), "legacy fallback must reconstruct prior phase index");
  assert(legacyBrief.includes("305205007"));

  // 2. Role mismatch & cross-session resumePhase rejection + search_context(scope='parent') inside code_agent
  const employee = await engine.employee.for((await engine.employee.create({ name: "Edge Emp", cwd }, "owner")).id);
  const until = async (cond: () => unknown) => {
    for (let i = 0; i < 400; i++) {
      if (await cond()) return;
      await sleep(5);
    }
    throw Error("timed out waiting for edge task");
  };

  let coordTurn = 0;
  let bStage = "";
  let badResumeErr = "";
  let searchHitParent = false;

  engine.providers.chat = async (_model, _system, messages, _definitions, _signal, _emit, sessionId) => {
    const session = await store.session(sessionId!);
    if (!session.phaseRole) {
      coordTurn++;
      if (coordTurn === 1) {
        return call("b1", "browser_agent", { task: "打开目标页" });
      }
      if (coordTurn === 2) {
        const bRes = JSON.parse(messages.findLast((m) => m.role === "tool" && m.name === "browser_agent")!.text!.replace(/^\[m\d+\]\s*/, ""));
        bStage = bRes.phaseSession;
        // Intentionally try to resume a browser_agent phaseSession via code_agent -> must error cleanly!
        return call("bad-resume", "code_agent", { task: "错误跨角色复用", resumePhase: bStage });
      }
      if (coordTurn === 3) {
        const badTool = messages.findLast((m) => m.role === "tool" && m.name === "code_agent");
        assert.equal(badTool?.error, true);
        badResumeErr = badTool?.text || "";
        return call("good-code", "code_agent", { task: "用 search_context 查父会话" });
      }
      const prevComplete = messages.findLast((m) => m.role === "tool" && m.name === "task_complete");
      if (prevComplete && !prevComplete.error && prevComplete.text?.includes("outline_review_required")) {
        const parsed = JSON.parse(prevComplete.text.replace(/^\[m\d+\]\s*/, ""));
        return {
          role: "assistant",
          calls: [{
            id: "done-reviewed",
            name: "task_complete",
            arguments: {
              summary: "边界验证通过",
              evidence: "ok",
              deliverableRefs: [],
              outlineReview: parsed.changedSteps.map((requirement: string) => ({
                requirement,
                status: "not_applicable",
                evidence: "仅用于跨阶段标记测试，无需浏览器截图。",
              })),
            },
          }],
        };
      }
      return {
        role: "assistant",
        text: "边界验证通过。",
        calls: [{ id: "done", name: "task_complete", arguments: { summary: "边界验证通过", evidence: "ok", deliverableRefs: [] } }],
      };
    }
    if (session.phaseRole === "browser_agent") {
      return { role: "assistant", text: "目标页特征字 UNIQUE_PAGE_MARKER_XYZ" };
    }
    // code_agent uses search_context(scope="all") to find UNIQUE_PAGE_MARKER_XYZ from sibling browser_agent
    if (!messages.some((m) => m.role === "tool" && m.name === "search_context")) {
      return call("sc1", "search_context", { query: "UNIQUE_PAGE_MARKER_XYZ", scope: "all" });
    }
    const scOut = messages.findLast((m) => m.role === "tool" && m.name === "search_context");
    if (scOut?.text?.includes("UNIQUE_PAGE_MARKER_XYZ")) searchHitParent = true;
    return { role: "assistant", text: "已通过 search_context 找到跨阶段标记。" };
  };

  const created = await employee.execute("", { action: "add", kind: "todo", text: "验证边界安全与跨阶段搜索" });
  engine.employee.closed = false;
  await engine.employee.drain();
  await until(async () => employee.task(await employee.state(), created.value.id).status === "done");

  assert.match(badResumeErr, /resumePhase 无效/);
  assert.equal(searchHitParent, true, "code_agent search_context(scope='all') must find sibling browser_agent output");
});

test("buildPhaseContextBrief preserves structured stepOutputs, signals truncation when contextRefs omitted, and suppresses reminder when mounted", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "vega-brief-stepout-"));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const store = await Store.open(":memory:");
  try {
    const parent = await store.newSession({ cwd, title: "Multi-step task", scene: "lightweight" });
    await store.append(parent.id, { role: "user", text: "按前序步骤产出清单逐项执行" });

    const conciseChecklist = [
      "- ITEM-1: 核对 A 维度默认状态与变更回执",
      "- ITEM-2: 核对 B 维度组合边界与空态",
      "- ITEM-3: 核对 C 维度导出字段与排序",
    ].join("\n");
    const longSpec = Array.from({ length: 120 }, (_, i) => `- SPEC-${i + 1}: 详细条目规则与预期输出校验条件 ${"x".repeat(25)}`).join("\n");

    const baseTask: any = {
      id: "t-step",
      title: "通用多步任务",
      text: "制定清单并逐项执行",
      status: "running",
      createdAt: Date.now(),
      profile: "p",
      cwd,
      owner: { token: "o", name: "owner" },
      plan: [
        { content: "梳理范围", status: "completed" },
        { content: "制定执行清单", status: "completed" },
        { content: "分批执行", status: "in_progress" },
      ],
    };

    // 1. Concise multi-line stepOutput is preserved verbatim (not flattened/chopped at 160 chars)
    const briefConcise = await buildPhaseContextBrief(store, parent.id, {
      role: "browser_agent",
      task: { ...baseTask, stepOutputs: [{ step: 2, label: "执行清单", ref: 4, text: conciseChecklist }] },
      hasMountedRefs: false,
    });
    assert(briefConcise.includes("- ITEM-1: 核对 A 维度默认状态与变更回执"));
    assert(briefConcise.includes("- ITEM-3: 核对 C 维度导出字段与排序"));
    assert(!briefConcise.includes("存在已截断内容"), "non-truncated stepOutput should not emit truncation warning");

    // 2. Oversized stepOutput truncates with exact step read hint + unmounted reminder
    const briefTruncated = await buildPhaseContextBrief(store, parent.id, {
      role: "browser_agent",
      task: { ...baseTask, stepOutputs: [{ step: 2, label: "完整清单", ref: 5, text: longSpec }] },
      hasMountedRefs: false,
    });
    assert(briefTruncated.includes('kind="step_outputs", step=2'), "must provide exact step read call on truncation");
    assert(briefTruncated.includes("本轮未显式挂载 contextRefs"), "must warn specialist to read full artifact when contextRefs omitted");

    // 3. When coordinator already mounted contextRefs, suppress redundant unmounted warning
    const briefMounted = await buildPhaseContextBrief(store, parent.id, {
      role: "browser_agent",
      task: { ...baseTask, stepOutputs: [{ step: 2, label: "完整清单", ref: 5, text: longSpec }] },
      hasMountedRefs: true,
    });
    assert(!briefMounted.includes("本轮未显式挂载 contextRefs"), "must not emit unmounted reminder when contextRefs were mounted");

    // 4. General delegation rules (domain-agnostic)
    assert(EMPLOYEE_SCENE_RULES.includes("禁止探路式地先派 1 个只做少量项"));
    assert(EMPLOYEE_SCENE_RULES.includes("必须通过 contextRefs"));
    assert(specialistSystemPrompt("browser_agent").includes("严格按既定条目编号与口径逐项执行和回报"));
    assert(specialistSystemPrompt("code_agent").includes("严格按既定条目与口径逐项落实"));
  } finally {
    await store.close();
  }
});

test("inspectTaskContext supports Option B schedule templates (overview/brief/deliverable delegation/search) and child run headers", async () => {
  const store = await Store.open(":memory:");
  try {
    assert.equal(templateBriefKey("tpl-99"), "schedule-template:tpl-99");
    await upsertTaskBriefNote(store, templateBriefKey("tpl-99"), {
      key: "notify_mode",
      title: "通知模式",
      content: "cls-rules.md 当前为测试模式，仅推两个测试群",
      taskId: "tpl-99",
    });

    const run2Session = await store.newSession({ cwd: ".", title: "run #2", scene: "lightweight" });
    await store.append(run2Session.id, { role: "assistant", text: "检测到 api-gateway 出现 12 次 timeout 异常" });

    const now = Date.now();
    const templateTask: any = {
      id: "tpl-99",
      title: "CLS 告警巡检",
      text: "每小时巡检 CLS 异常并按规则通知",
      status: "deferred",
      createdAt: now - 7200_000,
      profile: "lightweight",
      cwd: ".",
      owner: { token: "o", name: "owner" },
      schedule: { dueAt: now + 3600_000, repeat: { kind: "interval", everyMinutes: 60 }, request: "每 1 小时巡检 CLS" },
      scheduleStats: { totalRuns: 3, deliveredRuns: 1, silentRuns: 2, failedRuns: 0, latestRunId: "run-3", latestDeliveredRunId: "run-2" },
      scheduleSupplements: ["同步摘要到情报小分队"],
    };
    const run3Silent: any = {
      id: "run-3",
      scheduleTemplateId: "tpl-99",
      runSeq: 3,
      silent: true,
      title: "CLS 告警巡检 #3",
      text: templateTask.text,
      status: "done",
      createdAt: now - 600_000,
      finishedAt: now - 590_000,
      profile: "lightweight",
      cwd: ".",
      owner: templateTask.owner,
      summary: "无新告警",
    };
    const run2Delivered: any = {
      id: "run-2",
      scheduleTemplateId: "tpl-99",
      runSeq: 2,
      delivered: true,
      title: "CLS 告警巡检 #2",
      text: templateTask.text,
      status: "done",
      workSession: run2Session.id,
      createdAt: now - 4200_000,
      finishedAt: now - 4100_000,
      profile: "lightweight",
      cwd: ".",
      owner: templateTask.owner,
      deliverable: "## 巡检报告 #2\n发现 api-gateway 出现 12 次 timeout，已定位上游重试参数。",
      summary: "发现 api-gateway 12 次 timeout",
    };

    const tplBrief = await loadTaskBrief(store, templateBriefKey("tpl-99"));
    const scheduleRuns = { runs: [run3Silent, run2Delivered], stats: templateTask.scheduleStats, templateBrief: tplBrief };

    const overview = await inspectTaskContext(store, templateTask, { section: "overview" }, { scheduleRuns });
    assert.equal(overview.value.isScheduleTemplate, true);
    assert(overview.text.includes("定时任务模板"));
    assert(overview.text.includes("累计执行：3 次（交付 1 / 静默 2 / 失败 0）"));
    assert(overview.text.includes("同步摘要到情报小分队"));
    assert(overview.text.includes("cls-rules.md 当前为测试模式"));
    assert(overview.text.includes("最近一次交付正文（#2 run-2"));

    const briefRes = await inspectTaskContext(store, templateTask, { section: "brief" }, { scheduleRuns });
    assert.equal(briefRes.value.count, 1);
    assert(briefRes.text.includes("cls-rules.md 当前为测试模式"));

    const deliv = await inspectTaskContext(store, templateTask, { section: "deliverable" }, { scheduleRuns });
    assert.equal(deliv.value.delegatedFromTemplate, "tpl-99");
    assert.equal(deliv.value.runSeq, 2);
    assert(deliv.text.includes("来自定时模板 tpl-99 的第 #2 次执行 run-2"));
    assert(deliv.text.includes("api-gateway 出现 12 次 timeout"));

    const search = await inspectTaskContext(store, templateTask, { section: "search", query: "timeout" }, { scheduleRuns });
    assert(search.value.hits.length >= 1);
    assert(search.text.includes("run#2(run-2)"));

    const childOverview = await inspectTaskContext(store, run3Silent, { section: "overview" });
    assert.equal(childOverview.value.scheduleTemplateId, "tpl-99");
    assert.equal(childOverview.value.runSeq, 3);
    assert.equal(childOverview.value.silent, true);
    assert(childOverview.text.includes("所属定时模板：tpl-99（第 #3 次执行 · 静默无异常）"));

    // Migrated legacy template: still holds old pre-migration workSession/deliverable/stepOutputs,
    // but once Option B child runs exist, overview/deliverable/evidence/step_output/transcript must
    // prefer the latest Option B child run instead of stale legacy data.
    const legacySession = await store.newSession({ cwd: ".", title: "legacy monolithic session", scene: "lightweight" });
    await store.append(legacySession.id, { role: "assistant", text: "OLD_LEGACY_TRANSCRIPT_MARKER" });
    const migratedTemplate: any = {
      ...templateTask,
      workSession: legacySession.id,
      deliverable: "OLD_LEGACY_DELIVERABLE_FROM_LAST_MONTH",
      completion: "OLD_LEGACY_EVIDENCE",
      summary: "OLD_LEGACY_SUMMARY",
      stepOutputs: [{ step: 1, label: "旧步骤", text: "OLD_LEGACY_STEP" }],
    };
    const run2WithSteps: any = {
      ...run2Delivered,
      completion: "NEW_CHILD_EVIDENCE_VERIFIED",
      stepOutputs: [{ step: 1, label: "新步骤", text: "NEW_CHILD_STEP_OUTPUT" }],
    };
    const migratedRuns = { runs: [run3Silent, run2WithSteps], stats: templateTask.scheduleStats, templateBrief: tplBrief };

    const migOverview = await inspectTaskContext(store, migratedTemplate, { section: "overview" }, { scheduleRuns: migratedRuns });
    assert(migOverview.text.includes("api-gateway 出现 12 次 timeout"), "migrated template overview must show latest child deliverable");
    assert(!migOverview.text.includes("OLD_LEGACY_DELIVERABLE_FROM_LAST_MONTH"), "migrated template overview must not show stale legacy deliverable");

    const migDeliv = await inspectTaskContext(store, migratedTemplate, { section: "deliverable" }, { scheduleRuns: migratedRuns });
    assert.equal(migDeliv.value.delegatedFromTemplate, "tpl-99");
    assert(migDeliv.text.includes("api-gateway 出现 12 次 timeout"));
    assert(!migDeliv.text.includes("OLD_LEGACY_DELIVERABLE_FROM_LAST_MONTH"));

    const migEvid = await inspectTaskContext(store, migratedTemplate, { section: "evidence" }, { scheduleRuns: migratedRuns });
    assert.equal(migEvid.value.delegatedFromTemplate, "tpl-99");
    assert(migEvid.text.includes("NEW_CHILD_EVIDENCE_VERIFIED"));

    const migStep = await inspectTaskContext(store, migratedTemplate, { section: "step_output" }, { scheduleRuns: migratedRuns });
    assert.equal(migStep.value.delegatedFromTemplate, "tpl-99");
    assert(migStep.text.includes("NEW_CHILD_STEP_OUTPUT"));

    const migTx = await inspectTaskContext(store, migratedTemplate, { section: "transcript" }, { scheduleRuns: migratedRuns });
    assert.equal(migTx.value.delegatedFromTemplate, "tpl-99");
    assert(migTx.text.includes("检测到 api-gateway 出现 12 次 timeout"));
    assert(!migTx.text.includes("OLD_LEGACY_TRANSCRIPT_MARKER"));
  } finally {
    await store.close();
  }
});

test("recordPhaseInBrief handles checkpointed resume merging, paused_for_lock verification clearing, and status rendering in buildPhaseContextBrief", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "vega-brief-ckpt-"));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const store = await Store.open(":memory:");
  try {
    const parent = await store.newSession({ cwd, title: "Checkpoint & Lock Test", scene: "lightweight" });

    // 1. Checkpointed browser phase starts unverified(phase_checkpointed) and shows 状态=checkpointed in brief
    await recordPhaseInBrief(store, parent.id, {
      phaseSession: "br-ckpt-1",
      role: "browser_agent",
      seq: 10,
      status: "completed",
      checkpointed: true,
      checkpointTrigger: "duration",
      budgetStats: { elapsedMs: 1_200_000, effectiveTokens: 900_000, rawTotalTokens: 4_000_000, extensionsUsed: 1 },
      task: "巡检多语言页面",
      result: "已完成前半部分页面核对",
      evidence: {
        visitedUrls: [{ url: "https://app.test/en" }],
        tabs: [],
        screenshots: [{ url: "/api/files/s1.jpg" }],
        documentPaths: [],
        errors: [],
      },
    });
    // 2. Lock-paused code phase omits/clears verificationStatus & unmetChecks even if stale verification passed
    await recordPhaseInBrief(store, parent.id, {
      phaseSession: "cd-lock-1",
      role: "code_agent",
      seq: 12,
      status: "paused_for_lock",
      verification: { verificationStatus: "unverified", unmetChecks: ["no_check_command_after_edit"] },
      task: "修改配置文件",
      result: "等待工作区写锁",
      evidence: { filesChanged: ["/repo/cfg.ts"], commands: [], failedCommands: 0 },
    });

    let brief = await loadTaskBrief(store, parent.id);
    assert.equal(brief.phases[0].checkpointed, true);
    assert.equal(brief.phases[0].checkpointTrigger, "duration");
    assert.deepEqual(brief.phases[0].budgetStats, {
      elapsedMs: 1_200_000,
      effectiveTokens: 900_000,
      rawTotalTokens: 4_000_000,
      extensionsUsed: 1,
    });
    assert.equal(brief.phases[0].verificationStatus, "unverified");
    assert.deepEqual(brief.phases[0].unmetChecks, ["phase_checkpointed"]);

    assert.equal(brief.phases[1].status, "paused_for_lock");
    assert.equal(brief.phases[1].verificationStatus, undefined);
    assert.equal(brief.phases[1].unmetChecks, undefined);

    const renderedBeforeResume = await buildPhaseContextBrief(store, parent.id, {
      currentPhaseSession: "other-stage",
      role: "code_agent",
    });
    assert(renderedBeforeResume.includes("状态=checkpointed(duration)"));
    assert(renderedBeforeResume.includes("状态=paused_for_lock"));

    // 3. Resumed browser phase finishes cleanly -> clears checkpointed, merges evidence, re-evaluates to verified!
    await recordPhaseInBrief(store, parent.id, {
      phaseSession: "br-ckpt-1",
      role: "browser_agent",
      seq: 18,
      status: "completed",
      checkpointed: false,
      budgetStats: { elapsedMs: 1_500_000, effectiveTokens: 1_100_000, rawTotalTokens: 5_200_000, extensionsUsed: 2 },
      task: "完成剩余页面核对",
      result: "全部页面已核对完成",
      evidence: {
        visitedUrls: [{ url: "https://app.test/zh" }],
        tabs: [],
        screenshots: [{ url: "/api/files/s2.jpg" }],
        documentPaths: [],
        errors: [],
      },
    });
    // 4. Resumed code phase runs check command after prior edit -> merges filesChanged + passedChecks -> verified!
    await recordPhaseInBrief(store, parent.id, {
      phaseSession: "cd-lock-1",
      role: "code_agent",
      seq: 20,
      status: "completed",
      task: "续做并运行校验",
      result: "全部测试通过",
      evidence: { filesChanged: [], commands: [{ command: "npm test", exitCode: 0 }], failedCommands: 0, passedChecks: 1 },
      codeLedger: { filesChanged: [{ path: "/repo/cfg.ts", edits: 1 }], passedChecks: ["npm test"], oomBlocked: [], failedChecks: [] },
    });

    brief = await loadTaskBrief(store, parent.id);
    assert.equal(brief.phases[0].checkpointed, undefined);
    assert.equal(brief.phases[0].checkpointTrigger, undefined);
    assert.equal(brief.phases[0].verificationStatus, "verified");
    assert.equal(brief.phases[0].unmetChecks, undefined);
    assert.equal(brief.phases[0].visitedUrls?.length, 2);
    assert.equal(brief.phases[0].screenshots?.length, 2);
    assert.equal(brief.phases[0].budgetStats?.extensionsUsed, 2);

    assert.equal(brief.phases[1].status, "completed");
    assert.equal(brief.phases[1].verificationStatus, "verified");
    assert.equal(brief.phases[1].unmetChecks, undefined);
    assert.deepEqual(brief.phases[1].filesChanged, ["/repo/cfg.ts"]);
    assert.deepEqual(brief.phases[1].passedChecks, ["npm test"]);

    // 5. Resumed run that edits a NEW file with 0 fresh checks invalidates stale Run-1 passedChecks (no false-green "verified").
    await recordPhaseInBrief(store, parent.id, {
      phaseSession: "cd-lock-1",
      role: "code_agent",
      seq: 24,
      status: "completed",
      task: "再改一个文件但未跑校验",
      result: "已改 extra.ts",
      evidence: { filesChanged: ["/repo/extra.ts"], commands: [], failedCommands: 0 },
      // Even if cumulative codeLedger still carries Run-1's old "npm test", Run-2 itself ran 0 checks after editing!
      codeLedger: { filesChanged: [{ path: "/repo/cfg.ts", edits: 1 }, { path: "/repo/extra.ts", edits: 1 }], passedChecks: ["npm test"], oomBlocked: [], failedChecks: [] },
    });
    brief = await loadTaskBrief(store, parent.id);
    assert.equal(brief.phases[1].verificationStatus, "unverified");
    assert.deepEqual(brief.phases[1].unmetChecks, ["no_check_command_after_edit"]);
    assert.equal(brief.phases[1].passedChecks, undefined);
    assert.deepEqual(brief.phases[1].filesChanged, ["/repo/cfg.ts", "/repo/extra.ts"]);

    // Subsequent test-only resume run promotes accumulated edits back to verified.
    await recordPhaseInBrief(store, parent.id, {
      phaseSession: "cd-lock-1",
      role: "code_agent",
      seq: 26,
      status: "completed",
      task: "补跑校验",
      result: "校验通过",
      evidence: { filesChanged: [], commands: [{ command: "npm test", exitCode: 0 }], failedCommands: 0, passedChecks: 1 },
      codeLedger: { filesChanged: [{ path: "/repo/cfg.ts", edits: 1 }, { path: "/repo/extra.ts", edits: 1 }], passedChecks: ["npm test"], oomBlocked: [], failedChecks: [] },
    });
    brief = await loadTaskBrief(store, parent.id);
    assert.equal(brief.phases[1].verificationStatus, "verified");
    assert.equal(brief.phases[1].unmetChecks, undefined);
    assert.deepEqual(brief.phases[1].passedChecks, ["npm test"]);
  } finally {
    await store.close();
  }
});

test("resumed UI polish retains historical counts but never carries a previous verification over a failed recheck", async t => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  const parent = await store.newSession({ title: "visual", cwd: process.cwd() });
  const record = (seq: number, evidence: any) => recordPhaseInBrief(store, parent.id, {
    phaseSession: "ui-resume", role: "ui_polish_agent", seq, status: "completed", task: "polish", result: "done", evidence,
  });
  await record(1, { captures: [{ url: "/before.png" }] });
  await record(2, { specChecks: [{ passed: 0, total: 1, failed: 1 }] });
  const { phases } = await loadTaskBrief(store, parent.id);
  assert.equal(phases.length, 1);
  assert.equal(phases[0].captures, 1);
  assert.equal(phases[0].verificationStatus, "unverified");
  assert.deepEqual(phases[0].unmetChecks, ["ui_spec_unresolved"]);
});
