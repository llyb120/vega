import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { ProviderError } from "../server/core/provider";
import { TOOL_OUTPUT_CONTEXT_MAX_BYTES } from "../server/core/history";
import { loadTaskBrief } from "../server/core/phase-context";
import { createSessionExportStream } from "../server/core/session-export";

const execFileAsync = promisify(execFile);

async function createPhaseTestEngine() {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(
    store,
    new Catalog(store, new Subscriptions(store, "")),
    new Chrome(store, new ChromeBridge(), ""),
  );
  engine.employee.closed = true;
  const config: any = {
    model: "",
    scenes: {
      lightweight: ["p/light"],
      coding: ["p/code"],
      planner: ["p/light"], verifier: ["p/light"],
      computer: ["p/vision"],
      ui_polish: ["p/vision"],
    },
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: {
          light: {
            modalities: { input: ["text"] },
            limit: { context: 128000, output: 8192 },
          },
          code: {
            reasoning: true,
            modalities: { input: ["text"] },
            options: { reasoningEffort: "high" },
            limit: { context: 128000, output: 8192 },
          },
          vision: {
            reasoning: true,
            modalities: { input: ["text", "image"] },
            options: { reasoningEffort: "high" },
            limit: { context: 128000, output: 8192 },
          },
        },
      },
    },
  };
  await store.put("config", config);
  return { engine, store, config };
}

test("disabling coding during a run retains its offered schema but refuses to dispatch the frozen tool", async t => {
  const {engine, store, config} = await createPhaseTestEngine();
  t.after(async () => { await engine.close(); await store.close(); });
  const parent = await store.newSession({scene:"lightweight", model:"p/light"});
  let calls = 0;
  engine.providers.chat = async (_m, _s, rows, tools, _sig, _emit, key) => {
    assert.equal(key, parent.id); assert(tools.some(t => t.name === "code_agent"));
    if (++calls === 1) {
      await store.put("config", {...config, scenes:{...config.scenes, coding:[]}});
      return {role:"assistant", calls:[{id:"inspect",name:"context_budget",arguments:{}}]};
    }
    if (calls === 2) return {role:"assistant",calls:[{id:"removed",name:"code_agent",arguments:{task:"run after removal"}}]};
    const result = rows.findLast(r => r.callId === "removed");
    assert(result?.error); assert.match(result.text || "", /未配置/);
    return {role:"assistant",text:"stage disabled"};
  };
  await engine.run(parent.id,{role:"user",text:"inspect"});
  assert.equal(calls,3); assert.deepEqual(await store.sessionsByStageSource(parent.id), []);
});

test("resumePhase cannot silently change a stage's read-only mode", async t => {
  const { engine, store } = await createPhaseTestEngine();
  t.after(async () => { await engine.close(); await store.close(); });
  const parent = await store.newSession({scene: "lightweight", model: "p/light"});
  const stage = await store.phaseStage(parent, "code_agent", "coding", "p/code", 1);
  stage.readOnly = true; await store.saveSession(stage);
  let turns = 0;
  engine.providers.chat = async (_m, _s, rows, _d, _sig, _emit, sessionId) => {
    assert.equal(sessionId, parent.id);
    if (++turns === 1) return { role:"assistant", calls:[{id:"resume", name:"code_agent", arguments:{resumePhase:stage.id, task:"write a change"}}] };
    const result = rows.findLast(m => m.callId === "resume");
    assert(result?.error); assert.match(result.text || "", /只读模式.*开启新阶段/);
    return {role:"assistant", text:"new stage required"};
  };
  await engine.run(parent.id, {role:"user", text:"continue"});
  assert.equal(turns, 2); assert.equal((await store.session(stage.id)).readOnly, true);
});

async function runEmployeeTask(engine: Engine, store: Store, cwd: string, text: string, workKind: "coding" | "general" = "general") {
  const createdEmp = await engine.employee.create({ name: "Phase Recovery Emp", cwd }, "owner");
  const emp = await engine.employee.for(createdEmp.id);
  const created = await emp.execute("", {
    action: "add",
    kind: "todo",
    text,
    profile: "lightweight", workKind,
  });
  const job = emp.task(await emp.state(), created.value.id);
  await emp.update((state) => {
    emp.task(state, job.id).status = "running";
  });
  emp.busy.set(job.id, { computer: false, session: "" });
  const provider = engine.providers.chat;
  engine.providers.chat = (...args) => args[10] === "planner" ? Promise.resolve({role:"assistant",text:JSON.stringify({approach:"Exercise the existing phase machinery.",criteria:[{decision:"Reuse the assigned phase.",acceptance:"Inspect its real work."}]})}) :
    args[10] === "verifier" ? Promise.resolve({role:"assistant",text:JSON.stringify({findings:[{id:"D1",status:"unverified",note:"Fixture does not assert implementation conformance.",refs:[]}]})}) : provider.apply(engine.providers, args);
  try { await emp.run(emp.task(await emp.state(), job.id)); } finally { engine.providers.chat = provider; }
  const updated = emp.task(await emp.state(), job.id);
  const parentSession = await store.session(updated.workSession!);
  const parentMsgs = await store.messages(updated.workSession!);
  const allSessions = await store.sessions();
  const stageSessions = allSessions.filter((s) => s.phaseParent === updated.workSession);
  return { emp, job, updated, parentSession: parentSession!, parentMsgs, stageSessions };
}

async function exportSessionJson(engine: Engine, session: any): Promise<any> {
  const { stream } = createSessionExportStream(engine, session);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

test("P0-1: empty retries (up to 2x) in phaseRole preserve thinking & system cache, inject tool-first tail hint, and persist redacted diagnostics", async () => {
  const { engine, store, config } = await createPhaseTestEngine();
  const dir = await mkdtemp(join(tmpdir(), "vega-phase-p01-"));
  let coordStep = 0;
  let phaseAttempts = 0;
  let baselinePhaseSystem = "";
  const phaseEfforts: string[] = [];
  const seenTailHints: string[] = [];
  let sawBrowserDynamicLine = false;

  engine.providers.chat = async (model, system, messages, _tools, _sig, _emit, sessionKey) => {
    const sess = sessionKey ? await store.session(sessionKey) : undefined;
    if (!sess?.phaseRole) {
      coordStep++;
      if (coordStep === 1) {
        return {
          role: "assistant",
          calls: [{ id: "call-ui-empty", name: "ui_polish_agent", arguments: { task: "核验并调优面板样式" } }],
        };
      }
      return { role: "assistant", finishReason: "stop", text: "主控已收到阻塞回执。" };
    }

    phaseAttempts++;
    phaseEfforts.push(model.options.reasoningEffort);
    if (!baselinePhaseSystem) baselinePhaseSystem = system;
    assert.equal(system, baselinePhaseSystem, "empty retry must not mutate phase system prompt");
    if (messages.some((m) => m.runtime === "dynamic" && m.text?.includes("当前浏览器："))) {
      sawBrowserDynamicLine = true;
    }

    if (phaseAttempts === 1) {
      throw new ProviderError("silent thinking", 0, "empty", {
        emptyKind: "silent_thinking",
        outputTokens: 512,
      });
    }
    const tail = messages.at(-1);
    assert.equal(tail?.role, "user", "retry attempt must append transient user tail hint");
    seenTailHints.push(tail?.text || "");
    if (phaseAttempts === 2) {
      throw new ProviderError("zero output", 0, "empty", {
        emptyKind: "zero_output",
        outputTokens: 0,
      });
    }
    return {
      role: "assistant",
      finishReason: "stop",
      text: "[BLOCKED] 缺少目标页面地址，无法打开页面。",
    };
  };

  try {
    const { parentMsgs, stageSessions } = await runEmployeeTask(engine, store, dir, "调优面板样式", "coding");
    assert.equal(phaseAttempts, 3, "initial + 2 empty retries should succeed on 3rd attempt");
    assert.deepEqual(phaseEfforts, ["high", "high", "high"], "thinking effort must never downgrade");
    assert.equal(config.provider.p.models.vision.options.reasoningEffort, "high");
    assert.equal(sawBrowserDynamicLine, true, "ui_polish_agent dynamic prompt should reflect hasBrowserTools=true");
    assert.equal(seenTailHints.length, 2);
    for (const hint of seenTailHints) {
      assert.match(hint, /请继续执行本阶段委派任务中尚未完成的必要工具调用与核验/);
      assert.match(hint, /不得重放/);
    }

    assert.equal(stageSessions.length, 1);
    const stageMsgs = await store.messages(stageSessions[0].id);
    assert.ok(
      !stageMsgs.some((m) => m.role === "user" && m.text?.includes("上一段生成未返回正文或工具调用")),
      "transient empty recovery hint must never be persisted in stage transcript",
    );
    const finalStageAssistant = stageMsgs.findLast((m) => m.role === "assistant");
    assert.ok(finalStageAssistant, "stage assistant message must exist");
    assert.equal(finalStageAssistant!.finishReason, "stop");
    assert.equal(finalStageAssistant!.diagnostics?.attempts, 3);
    assert.equal(finalStageAssistant!.diagnostics?.emptyRetries, 2);
    assert.equal(finalStageAssistant!.diagnostics?.emptyKind, "zero_output");
    assert.equal(typeof finalStageAssistant!.diagnostics?.retryLatencyMs, "number");
    assert.equal(finalStageAssistant!.diagnostics?.finishReason, "stop");

    const receiptMsg = parentMsgs.find((m) => m.role === "tool" && m.name === "ui_polish_agent");
    assert.ok(receiptMsg, "phase receipt must be persisted on parent session");
    const receipt = JSON.parse(receiptMsg!.text || "{}");
    assert.equal(receipt.status, "blocked");
    assert.deepEqual(receipt.diagnostics?.emptyRetries, 2);
    assert.equal(typeof receipt.diagnostics?.totalRetryLatencyMs, "number");
    assert.deepEqual(receipt.diagnostics?.emptyKinds, ["silent_thinking", "zero_output"]);
    // Redaction check: never leak upstream URLs or internal error strings in diagnostics
    const diagJson = JSON.stringify(receipt.diagnostics);
    assert.ok(!/https?:\/\//i.test(diagJson));
    assert.ok(!/silent thinking/i.test(diagJson));
  } finally {
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("P0-1: length and thinking_limit errors never downgrade thinking effort, and 3 consecutive empty errors stop after 2 retries", async () => {
  const { engine, store, config } = await createPhaseTestEngine();
  const dir = await mkdtemp(join(tmpdir(), "vega-phase-limits-"));
  try {
    for (const kind of ["length", "thinking_limit"] as const) {
      const sess = await store.newSession({ cwd: dir, scene: "coding", model: "p/code" });
      const efforts: string[] = [];
      engine.providers.chat = async (model) => {
        efforts.push(model.options.reasoningEffort);
        throw new ProviderError(`${kind} error`, 0, kind);
      };
      await assert.rejects(
        engine.run(sess.id, { role: "user", text: `trigger ${kind}` }),
        new RegExp(kind),
      );
      assert.deepEqual(efforts, ["high"], `${kind} must not retry with downgraded thinking`);
      assert.equal(config.provider.p.models.code.options.reasoningEffort, "high");
    }

    // 3 consecutive empty failures -> stops after initial + 2 retries without downgrading thinking
    const emptySess = await store.newSession({ cwd: dir, scene: "coding", model: "p/code" });
    const emptyEfforts: string[] = [];
    engine.providers.chat = async (model) => {
      emptyEfforts.push(model.options.reasoningEffort);
      throw new ProviderError("empty reply", 0, "empty", { emptyKind: "silent_thinking", outputTokens: 100 });
    };
    await assert.rejects(
      engine.run(emptySess.id, { role: "user", text: "trigger repeated empty" }),
      /empty reply/,
    );
    assert.deepEqual(emptyEfforts, ["high", "high", "high"]);
  } finally {
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("P0-2: ui_polish_agent with 0 browser/ui_* calls is nudged at most once, returns post-nudge final reply, and records unverified receipt", async () => {
  const { engine, store } = await createPhaseTestEngine();
  const dir = await mkdtemp(join(tmpdir(), "vega-phase-p02-ui-"));
  let coordStep = 0;
  let uiTurns = 0;

  engine.providers.chat = async (_model, _system, messages, _tools, _sig, _emit, sessionKey) => {
    const sess = sessionKey ? await store.session(sessionKey) : undefined;
    if (!sess?.phaseRole) {
      coordStep++;
      if (coordStep === 1) {
        return {
          role: "assistant",
          calls: [{ id: "call-ui-nudge", name: "ui_polish_agent", arguments: { task: "核验并调优页面样式" } }],
        };
      }
      return { role: "assistant", finishReason: "stop", text: "主控已收到未验证回执并记录。" };
    }

    uiTurns++;
    if (uiTurns === 1) {
      // Unverified exit attempt: 0 browser/ui_* tool calls
      return { role: "assistant", finishReason: "stop", text: "初稿：已完成样式分析。" };
    }
    if (uiTurns === 2) {
      const tail = messages.at(-1);
      assert.equal(tail?.role, "user", "exit self-check nudge must appear as trailing user notice");
      assert.match(tail?.text || "", /\[宿主收口自检\]/);
      assert.match(tail?.text || "", /no_browser_or_ui_tool_used/);
      // Confirm unverified boundary without looping
      return {
        role: "assistant",
        finishReason: "stop",
        text: "最终确认：当前仅做静态说明，未调用浏览器或 UI 量化工具核验。",
      };
    }
    throw new Error(`ui_polish_agent must not loop beyond 1 self-check nudge (unexpected turn ${uiTurns})`);
  };

  try {
    const { updated, parentMsgs } = await runEmployeeTask(engine, store, dir, "检查样式", "coding");
    assert.equal(uiTurns, 2, "must nudge exactly once and exit cleanly on turn 2");
    const receiptMsg = parentMsgs.find((m) => m.role === "tool" && m.name === "ui_polish_agent");
    assert.ok(receiptMsg);
    const receipt = JSON.parse(receiptMsg!.text || "{}");
    assert.equal(receipt.status, "completed");
    assert.equal(receipt.verificationStatus, "unverified");
    assert.deepEqual(receipt.unmetChecks, ["no_browser_or_ui_tool_used"]);
    assert.equal(
      receipt.result,
      "最终确认：当前仅做静态说明，未调用浏览器或 UI 量化工具核验。",
      "extractFinalPhaseText must return the final post-nudge reply, not the nudged draft",
    );
    assert.match(receipt.next || "", /no_browser_or_ui_tool_used/);

    const brief = await loadTaskBrief(store, updated.workSession!);
    assert.equal(brief.phases.length, 1);
    assert.equal(brief.phases[0].verificationStatus, "unverified");
    assert.deepEqual(brief.phases[0].unmetChecks, ["no_browser_or_ui_tool_used"]);
  } finally {
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("P0-2 + P0-3: code_agent bash-edited file in git repo populates git-diff filesChanged, nudges once on 0 checks, then exits verified", async () => {
  const { engine, store } = await createPhaseTestEngine();
  const dir = await mkdtemp(join(tmpdir(), "vega-phase-git-"));
  const targetFile = join(dir, "app.ts");
  await writeFile(targetFile, "export const version = 1;\n", "utf8");
  await execFileAsync("git", ["init"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Test"], { cwd: dir });
  await execFileAsync("git", ["add", "app.ts"], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: dir });

  let coordStep = 0;
  let codeTurns = 0;
  let sawBrowserLineInCodeDynamic = false;

  engine.providers.chat = async (_model, _system, messages, _tools, _sig, _emit, sessionKey) => {
    const sess = sessionKey ? await store.session(sessionKey) : undefined;
    if (!sess?.phaseRole) {
      coordStep++;
      if (coordStep === 1) {
        return {
          role: "assistant",
          calls: [{ id: "call-code-git", name: "code_agent", arguments: { task: "更新 app.ts 版本号并校验", cwd: dir } }],
        };
      }
      return { role: "assistant", finishReason: "stop", text: "主控已完成编码阶段收尾。" };
    }

    codeTurns++;
    if (codeTurns === 1) assert(messages.some(m => m.role === "user" &&
      m.text?.includes("实现方案 v1") && m.text.includes("Reuse the assigned phase.")),
      "a native coding specialist receives the durable design, even with separate model history");
    if (messages.some((m) => m.runtime === "dynamic" && m.text?.includes("当前浏览器："))) {
      sawBrowserLineInCodeDynamic = true;
    }

    if (codeTurns === 1) {
      // Modify app.ts via bash (bypassing edit/write) so only git worktree diff catches it
      const cmd = process.platform === "win32"
        ? `Set-Content -LiteralPath '${targetFile.replace(/'/g, "''")}' -Value 'export const version = 2;'`
        : `printf 'export const version = 2;\n' > ${JSON.stringify(targetFile)}`;
      return {
        role: "assistant",
        calls: [{ id: "bash-edit", name: "bash", arguments: { command: cmd } }],
      };
    }
    if (codeTurns === 2) {
      // Try to exit without running any check command
      return { role: "assistant", finishReason: "stop", text: "已修改 app.ts。" };
    }
    if (codeTurns === 3) {
      const tail = messages.at(-1);
      assert.equal(tail?.role, "user");
      assert.match(tail?.text || "", /\[宿主收口自检\]/);
      assert.match(tail?.text || "", /no_check_command_after_edit/);
      // Run a passing check command matching CHECK_COMMAND_RE
      const checkCmd = process.platform === "win32"
        ? `cd '${dir.replace(/'/g, "''")}'; git diff --check`
        : `cd ${JSON.stringify(dir)} && git diff --check`;
      return {
        role: "assistant",
        calls: [{ id: "bash-check", name: "bash", arguments: { command: checkCmd } }],
      };
    }
    if (codeTurns === 4) {
      return { role: "assistant", finishReason: "stop", text: "已更新 app.ts 并通过 git diff --check。" };
    }
    throw new Error(`unexpected code_agent turn ${codeTurns}`);
  };

  try {
    const { updated, parentMsgs } = await runEmployeeTask(engine, store, dir, "升级 app.ts 版本", "coding");
    assert.equal(codeTurns, 4);
    assert.equal(sawBrowserLineInCodeDynamic, false, "code_agent dynamic prompt must not claim browser tools");

    const receiptMsg = parentMsgs.find((m) => m.role === "tool" && m.name === "code_agent");
    assert.ok(receiptMsg);
    const receipt = JSON.parse(receiptMsg!.text || "{}");
    assert.equal(receipt.status, "completed");
    assert.equal(receipt.verificationStatus, "verified");
    assert.deepEqual(receipt.unmetChecks, []);
    assert.ok(
      Array.isArray(receipt.evidence?.filesChanged) &&
        receipt.evidence.filesChanged.some((f: string) => f.replace(/\\/g, "/").endsWith("/app.ts")),
      `expected git-diffed app.ts in filesChanged, got ${JSON.stringify(receipt.evidence?.filesChanged)}`,
    );
    assert.ok((receipt.evidence?.passedChecks || 0) >= 1, "expected passedChecks >= 1");

    const brief = await loadTaskBrief(store, updated.workSession!);
    assert.equal(brief.phases[0].verificationStatus, "verified");
    assert.equal(brief.phases[0].unmetChecks, undefined);
  } finally {
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("P0-2 guard rails: [BLOCKED] reply and read-only code_agent (0 files changed) exit in 1 turn without self-check nudge", async () => {
  const { engine, store } = await createPhaseTestEngine();
  const dir = await mkdtemp(join(tmpdir(), "vega-phase-guards-"));
  let coordStep = 0;
  let uiTurns = 0;
  let codeTurns = 0;

  engine.providers.chat = async (_model, _system, _messages, _tools, _sig, _emit, sessionKey) => {
    const sess = sessionKey ? await store.session(sessionKey) : undefined;
    if (!sess?.phaseRole) {
      coordStep++;
      if (coordStep === 1) {
        return {
          role: "assistant",
          calls: [{ id: "call-ui-blocked", name: "ui_polish_agent", arguments: { task: "打开受保护页面" } }],
        };
      }
      if (coordStep === 2) {
        return {
          role: "assistant",
          calls: [{ id: "call-code-readonly", name: "code_agent", arguments: { task: "只读梳理架构" } }],
        };
      }
      return { role: "assistant", finishReason: "stop", text: "完成汇总。" };
    }
    if (sess.phaseRole === "ui_polish_agent") {
      uiTurns++;
      return { role: "assistant", finishReason: "stop", text: "[BLOCKED] 页面要求人工扫码登录。" };
    }
    codeTurns++;
    return { role: "assistant", finishReason: "stop", text: "只读分析完成，未修改任何文件。" };
  };

  try {
    const { parentMsgs } = await runEmployeeTask(engine, store, dir, "先看受保护页面再梳理代码", "coding");
    assert.equal(uiTurns, 1, "[BLOCKED] reply must not trigger exit self-check nudge");
    assert.equal(codeTurns, 1, "code_agent with 0 filesChanged must not trigger exit self-check nudge");

    const uiReceipt = JSON.parse(parentMsgs.find((m) => m.role === "tool" && m.name === "ui_polish_agent")!.text || "{}");
    assert.equal(uiReceipt.status, "blocked");
    const codeReceipt = JSON.parse(parentMsgs.find((m) => m.role === "tool" && m.name === "code_agent")!.text || "{}");
    assert.equal(codeReceipt.status, "completed");
    assert.equal(codeReceipt.verificationStatus, "not_applicable");
    assert.deepEqual(codeReceipt.unmetChecks, []);
  } finally {
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("P1-2 + session-export: oversized (>32 KiB) phase receipt compacts via compactPhaseResult and exports cleanly with verificationStatus, diagnostics, and phaseTranscripts", async () => {
  const { engine, store } = await createPhaseTestEngine();
  const dir = await mkdtemp(join(tmpdir(), "vega-phase-compact-"));
  let coordStep = 0;
  let phaseAttempts = 0;
  const bigReport = "[BLOCKED] " + "详".repeat(14_000); // >42 KiB UTF-8, exceeds TOOL_OUTPUT_CONTEXT_MAX_BYTES (32 KiB)

  engine.providers.chat = async (_model, _system, _messages, _tools, _sig, _emit, sessionKey) => {
    const sess = sessionKey ? await store.session(sessionKey) : undefined;
    if (!sess?.phaseRole) {
      coordStep++;
      if (coordStep === 1) {
        return {
          role: "assistant",
          calls: [{ id: "call-ui-huge", name: "ui_polish_agent", arguments: { task: "生成超长阶段排查报告" } }],
        };
      }
      return { role: "assistant", finishReason: "stop", text: "主控已接收归档回执。" };
    }
    phaseAttempts++;
    if (phaseAttempts === 1) {
      throw new ProviderError("silent thinking", 0, "empty", {
        emptyKind: "silent_thinking",
        outputTokens: 320,
      });
    }
    return {
      role: "assistant",
      finishReason: "stop",
      text: bigReport,
    };
  };

  try {
    const { parentSession, parentMsgs, stageSessions } = await runEmployeeTask(engine, store, dir, "生成超长报告", "coding");
    assert.equal(stageSessions.length, 1);
    const stageId = stageSessions[0].id;

    const receiptMsg = parentMsgs.find((m) => m.role === "tool" && m.name === "ui_polish_agent");
    assert.ok(receiptMsg?.text, "phase receipt must exist");
    assert.ok(
      Buffer.byteLength(receiptMsg!.text!, "utf8") <= TOOL_OUTPUT_CONTEXT_MAX_BYTES,
      `compacted receipt must fit within ${TOOL_OUTPUT_CONTEXT_MAX_BYTES} bytes, got ${Buffer.byteLength(receiptMsg!.text!, "utf8")}`,
    );

    const receipt = JSON.parse(receiptMsg!.text!);
    assert.equal(receipt.phaseSession, stageId);
    assert.equal(receipt.status, "blocked");
    assert.equal(receipt.executor, "model/p/vision");
    assert.equal(receipt.verificationStatus, "unverified");
    assert.deepEqual(receipt.unmetChecks, ["no_browser_or_ui_tool_used", "phase_incomplete"]);
    assert.equal(receipt.diagnostics?.emptyRetries, 1);
    assert.deepEqual(receipt.diagnostics?.emptyKinds, ["silent_thinking"]);
    assert.equal(receipt.resultArchived, true);
    assert.equal(receipt.truncated, true);
    assert.equal(typeof receipt.resultArchivePath, "string");
    assert.ok(receipt.resultArchivePath.length > 0);
    assert.ok(receipt.evidence && typeof receipt.evidence === "object");

    // Full uncompacted archive exists on disk
    const archivedRaw = JSON.parse(await readFile(receipt.resultArchivePath, "utf8"));
    assert.equal(archivedRaw.phaseSession, stageId);
    assert.equal(archivedRaw.result, bigReport);

    // Session export preserves all P0-3 / P1-1 / P1-2 fields & phaseTranscripts diagnostics
    const exported = await exportSessionJson(engine, parentSession);
    assert.equal(exported.agentPhases.length, 1);
    const phaseEntry = exported.agentPhases[0];
    assert.equal(phaseEntry.phaseSession, stageId);
    assert.equal(phaseEntry.verificationStatus, "unverified");
    assert.deepEqual(phaseEntry.unmetChecks, ["no_browser_or_ui_tool_used", "phase_incomplete"]);
    assert.equal(phaseEntry.diagnostics?.emptyRetries, 1);
    assert.deepEqual(phaseEntry.diagnostics?.emptyKinds, ["silent_thinking"]);
    assert.equal(phaseEntry.resultArchived, true);
    assert.equal(phaseEntry.resultArchivePath, receipt.resultArchivePath);

    const transcript = exported.phaseTranscripts?.[stageId];
    assert.ok(Array.isArray(transcript) && transcript.length > 0, "phaseTranscripts must include stage transcript");
    const exportedAssistant = transcript.findLast((m: any) => m.role === "assistant");
    assert.equal(exportedAssistant?.finishReason, "stop");
    assert.equal(exportedAssistant?.diagnostics?.attempts, 2);
    assert.equal(exportedAssistant?.diagnostics?.emptyRetries, 1);
    assert.equal(exportedAssistant?.diagnostics?.emptyKind, "silent_thinking");
    assert.equal(exportedAssistant?.diagnostics?.finishReason, "stop");
  } finally {
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("P0-2 + P0-3 readOnly guard: read-only code_agent skips git worktree diff so concurrent sibling edits never trigger false filesChanged or self-check nudge", async () => {
  const { engine, store } = await createPhaseTestEngine();
  const dir = await mkdtemp(join(tmpdir(), "vega-phase-readonly-git-"));
  const siblingFile = join(dir, "sibling.ts");
  await writeFile(siblingFile, "export const v = 1;\n", "utf8");
  await execFileAsync("git", ["init"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Test"], { cwd: dir });
  await execFileAsync("git", ["add", "sibling.ts"], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: dir });

  const parentSession = await store.newSession({ cwd: dir, scene: "lightweight", model: "p/light", readOnly: true });
  let coordStep = 0;
  let codeTurns = 0;

  engine.providers.chat = async (_model, _system, _messages, _tools, _sig, _emit, sessionKey) => {
    const sess = sessionKey ? await store.session(sessionKey) : undefined;
    if (!sess?.phaseRole) {
      coordStep++;
      if (coordStep === 1) {
        return {
          role: "assistant",
          calls: [{ id: "call-ro-code", name: "code_agent", arguments: { task: "只读审查架构", cwd: dir } }],
        };
      }
      return { role: "assistant", finishReason: "stop", text: "只读审查已完成。" };
    }
    codeTurns++;
    assert.equal(sess.readOnly, true, "child stage session must inherit readOnly=true");
    // Simulate a concurrent sibling writer mutating the same git worktree while this readOnly code_agent runs
    await writeFile(siblingFile, "export const v = 2;\n", "utf8");
    return { role: "assistant", finishReason: "stop", text: "只读审查完成，无改动。" };
  };

  try {
    await engine.run(parentSession.id, { role: "user", text: "只读分析代码" });
    assert.equal(codeTurns, 1, "readOnly code_agent must exit in 1 turn without spurious self-check nudge");
    const parentMsgs = await store.messages(parentSession.id);
    const receiptMsg = parentMsgs.find((m) => m.role === "tool" && m.name === "code_agent");
    assert.ok(receiptMsg?.text);
    const receipt = JSON.parse(receiptMsg!.text!);
    assert.equal(receipt.status, "completed");
    assert.equal(receipt.verificationStatus, "not_applicable");
    assert.deepEqual(receipt.unmetChecks, []);
    assert.deepEqual(receipt.evidence?.filesChanged, []);
  } finally {
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
