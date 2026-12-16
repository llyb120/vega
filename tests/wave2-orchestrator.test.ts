import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Vault } from "../server/core/vault";
import { Employee, activeBlockingGate, type EmployeeRuntime, type Task } from "../server/core/employee";
import { EMPLOYEE_DECISION_RULES, EMPLOYEE_SCENE_RULES, EMPLOYEE_TASK_RULES } from "../server/core/prompt";
import { employeeTools, toInternal } from "../server/core/public-tools";
import { loadTaskBrief, recordPhaseInBrief } from "../server/core/phase-context";
import { Redactor, sleep } from "../server/core/util";
import { DeliveryReview } from "../server/core/delivery-review";
import {
  formatUserFacingPhaseAuditStep,
  sanitizeTaskForDisplay,
  sanitizeUserFacingPhaseAuditText,
} from "../shared/phase-audit-display";

const parseToolJson = (text: string) => JSON.parse(text.replace(/^\[m\d+\]\s*/, ""));

async function employeeFixture() {
  const store = await Store.open(":memory:");
  const runtime: EmployeeRuntime = {
    run: async () => {},
    cancel() {},
    isRunning: () => false,
    emit() {},
    config: () => ({ scenes: { lightweight: ["f/m"], coding: ["f/m"], computer: ["f/m"] } }),
    isolated: true,
  };
  const employee = new Employee(store, new Vault(store), runtime);
  employee.closed = true;
  const created = await employee.execute("", { action: "add", kind: "todo", text: "明确要求先等待外部回应再实施开发并验证" });
  const id = created.value.id as string;
  const session = await store.newSession({ cwd: process.cwd(), employeeId: employee.employeeId, taskId: id, scene: "lightweight" });
  await employee.update((s) => {
    const t = employee.task(s, id);
    t.workSession = session.id;
    t.status = "running";
  });
  employee.busy.set(id, { computer: false, session: session.id });
  return { store, runtime, employee, id, session };
}

async function engineFixture(cwd: string, extraConfig: Record<string, any> = {}) {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(
    store,
    new Catalog(store, new Subscriptions(store, "")),
    new Chrome(store, new ChromeBridge(), ""),
  );
  engine.employee.closed = true;
  await store.put("config", {
    model: "p/light",
    scenes: { lightweight: ["p/light"], coding: ["p/code"], computer: ["p/vision"], ui_polish: ["p/vision"] },
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: {
          light: { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
          code: { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
          vision: { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } },
        },
      },
    },
    ...extraConfig,
  });
  const employee = await engine.employee.for((await engine.employee.create({ name: "Wave2 Emp", cwd }, "owner")).id);
  const add = async (text: string, profile = "lightweight") => {
    const created = await employee.execute("", { action: "add", kind: "todo", text, profile });
    return employee.task(await employee.state(), created.value.id);
  };
  const segment = async (job: Task) => {
    await employee.update((s) => { employee.task(s, job.id).status = "running"; });
    const current = employee.task(await employee.state(), job.id);
    employee.busy.set(job.id, { computer: current.side === "computer", session: "" });
    await employee.run(current);
    return employee.task(await employee.state(), job.id);
  };
  return { store, engine, employee, add, segment };
}

test("public-tools & prompts expose Wave 2 plan gates, forStep, caveats, and lock-pause precedence rules", () => {
  const defs = employeeTools({ kind: "task" });
  const progressDef = defs.find((d) => d.name === "task_progress")!;
  const planProps = progressDef.parameters.properties.plan.items.properties;
  assert.ok(planProps.dependsOn, "task_progress plan items must expose dependsOn");
  assert.deepEqual(planProps.gate.enum, ["external_wait", "user_confirm"]);

  const waitDef = defs.find((d) => d.name === "task_wait")!;
  assert.ok(waitDef.parameters.properties.forStep, "task_wait must expose optional forStep");
  const mappedWait = toInternal("task_wait", { checkpoint: "waiting", forStep: 2 }, { kind: "task" });
  assert.equal(mappedWait.args.action, "defer");
  assert.equal(mappedWait.args.forStep, 2);

  const completeDef = defs.find((d) => d.name === "task_complete")!;
  assert.ok(completeDef.parameters.properties.caveats, "task_complete must expose optional caveats");
  const mappedComplete = toInternal("task_complete", {
    summary: "done with caveats",
    evidence: "verified partial",
    caveats: ["local build skipped due to missing SDK"],
  }, { kind: "task" });
  assert.deepEqual(mappedComplete.args.caveats, ["local build skipped due to missing SDK"]);

  assert.match(EMPLOYEE_DECISION_RULES, /始终高于“合理默认值直接推进 \/ 减少打扰”/);
  assert.match(EMPLOYEE_DECISION_RULES, /gate.*dependsOn/);
  assert.match(EMPLOYEE_TASK_RULES, /始终优先于“合理默认值直接推进 \/ 减少打扰”/);
  assert.match(EMPLOYEE_TASK_RULES, /task_wait\(forStep=/);
  assert.match(EMPLOYEE_SCENE_RULES, /paused_for_lock.*同步退出暂停.*并未在后台运行.*resumePhase/);
});

test("Plan DAG validation: rejects out-of-range, self-dep, cycles, premature downstream progress, and snapshots gate/deps in baselinePlan", async () => {
  const { store, employee, id } = await employeeFixture();
  try {
    // Out-of-range dependsOn
    await assert.rejects(
      employee.execute(id, {
        action: "progress",
        text: "bad range",
        plan: [
          { content: "step 1", status: "completed" },
          { content: "step 2", status: "pending", dependsOn: [3] },
        ],
      }),
      /dependsOn.*越界/,
    );
    // Self-dependency
    await assert.rejects(
      employee.execute(id, {
        action: "progress",
        text: "self dep",
        plan: [{ content: "step 1", status: "pending", dependsOn: [1] }],
      }),
      /不能依赖自身/,
    );
    // 3-node cycle
    await assert.rejects(
      employee.execute(id, {
        action: "progress",
        text: "cycle",
        plan: [
          { content: "a", status: "pending", dependsOn: [3] },
          { content: "b", status: "pending", dependsOn: [1] },
          { content: "c", status: "pending", dependsOn: [2] },
        ],
      }),
      /循环依赖/,
    );
    // Premature downstream step advancement
    await assert.rejects(
      employee.execute(id, {
        action: "progress",
        text: "skip prereq",
        plan: [
          { content: "gather requirements", status: "completed" },
          { content: "wait for external response", status: "pending", gate: "external_wait", dependsOn: [1] },
          { content: "implement changes", status: "in_progress", dependsOn: [2] },
        ],
      }),
      /依赖的前置步骤.*尚未结束/,
    );

    // Valid DAG plan snapshots gate & dependsOn in baselinePlan
    await employee.execute(id, {
      action: "progress",
      text: "valid dag",
      plan: [
        { content: "gather requirements", status: "completed" },
        { content: "wait for external response", status: "pending", gate: "external_wait", dependsOn: [1] },
        { content: "implement changes", status: "pending", dependsOn: [2] },
      ],
    });
    const afterDag = employee.task(await employee.state(), id);
    assert.equal(afterDag.outlineReviewRequired, undefined);
    assert.deepEqual(afterDag.baselinePlan, [
      "gather requirements",
      { content: "wait for external response", gate: "external_wait", dependsOn: [1] },
      { content: "implement changes", dependsOn: [2] },
    ]);

    // Removing the gate or dependency from an existing baseline triggers outlineReviewRequired
    const downgraded = await employee.execute(id, {
      action: "progress",
      text: "drop gate",
      plan: [
        { content: "gather requirements", status: "completed" },
        { content: "wait for external response", status: "pending", dependsOn: [1] },
        { content: "implement changes", status: "pending", dependsOn: [2] },
      ],
    });
    assert.equal(downgraded.value.outlineReviewRequired, undefined); // still unresolved steps, flag stored on task
    assert.equal(employee.task(await employee.state(), id).outlineReviewRequired, true);
  } finally {
    employee.close();
    await store.close();
  }
});

test("activeBlockingGate & external_wait / user_confirm gate settling (fast-reply, task_wait, approval, answer, cancelled)", async () => {
  const { store, employee, id, session } = await employeeFixture();
  try {
    // 1. Gate whose own prerequisite is still pending is NOT yet blocking
    assert.equal(
      activeBlockingGate({
        plan: [
          { content: "read ticket", status: "in_progress" },
          { content: "wait for reply", status: "pending", gate: "external_wait", dependsOn: [1] },
          { content: "code fix", status: "pending", dependsOn: [2] },
        ],
      }),
      null,
    );

    // 2. Once prereq is completed, even a `pending` gate with downstream dependent IS blocking!
    const pendingGatePlan = [
      { content: "read ticket and post question", status: "completed" },
      { content: "wait for reply", status: "pending", gate: "external_wait", dependsOn: [1] },
      { content: "code fix", status: "pending", dependsOn: [2] },
    ];
    const active = activeBlockingGate({ plan: pendingGatePlan });
    assert.ok(active);
    assert.equal(active!.step, 2);
    assert.equal(active!.gate, "external_wait");
    assert.equal(active!.status, "pending");
    assert.deepEqual(active!.downstreamSteps, [3]);

    // Arm the plan in task
    await store.append(session.id, { role: "user", text: "start" });
    await store.append(session.id, {
      role: "assistant",
      calls: [
        { id: "c-check-0", name: "bash", arguments: { command: "echo post question" } },
        { id: "c-prog-0", name: "task_progress", arguments: { message: "arm gate" } },
      ],
    });
    await store.append(session.id, { role: "tool", callId: "c-check-0", name: "bash", text: "posted" });
    await employee.execute(id, { action: "progress", text: "arm gate", plan: pendingGatePlan });

    // Instant self-certification MUST be rejected (same-batch tool call cannot self-certify arming)
    await assert.rejects(
      employee.execute(id, {
        action: "progress",
        text: "instant complete",
        plan: [
          pendingGatePlan[0],
          { ...pendingGatePlan[1], status: "completed" },
          pendingGatePlan[2],
        ],
      }),
      /external_wait 门禁.*禁止直接自证/,
    );

    const strict = new DeliveryReview(store, session, new AbortController().signal, async () => assert.fail("no review"), new Redactor());
    // An accepted handoff, a status lookup and an unsuccessful check are not an external response.
    for (const name of ["delegate", "send_message", "task_brief", "bash"]) {
      await store.append(session.id, { role: "tool", callId: "meta-" + name, name,
        text: name === "bash" ? '{"exitCode":1}' : '{"status":"accepted"}' });
    }
    await assert.rejects(employee.execute(id, { action: "progress", text: "unverified", plan: [
      pendingGatePlan[0], { ...pendingGatePlan[1], status: "completed" }, pendingGatePlan[2],
    ] }, undefined, undefined, [], undefined, { deliveryReview: strict }), /external_wait 门禁/);

    // Fast-reply path: a subsequent substantive external-check tool call settles external_wait without dummy sleep
    await store.append(session.id, {
      role: "assistant",
      calls: [{ id: "c-check-1", name: "bash", arguments: { command: "echo check reply" } }],
    });
    await store.append(session.id, { role: "tool", callId: "c-check-1", name: "bash", text: "reply received" });
    await employee.execute(id, {
      action: "progress",
      text: "fast reply confirmed",
      plan: [
        pendingGatePlan[0],
        { ...pendingGatePlan[1], status: "completed" },
        { ...pendingGatePlan[2], status: "in_progress" },
      ],
    });
    assert.equal(activeBlockingGate(employee.task(await employee.state(), id)), null);

    // 3. task_wait path: explicit forStep binding + post-wake check enforcement
    const waitPlan = [
      { content: "submit external job", status: "completed" },
      { content: "wait external job finish", status: "in_progress", gate: "external_wait", dependsOn: [1] },
      { content: "deploy artifact", status: "pending", dependsOn: [2] },
    ];
    await employee.execute(id, { action: "progress", text: "new external wait", plan: waitPlan });
    const waited = await employee.execute(id, { action: "defer", text: "waiting for CI", forStep: 2 });
    assert.equal(waited.value.ok, true);
    assert.equal(waited.value.forStep, 2);
    // Simulate wake
    await employee.update((s) => { employee.task(s, id).status = "running"; });
    employee.busy.set(id, { computer: false, session: session.id });
    // Completing after wake WITHOUT a post-wake check tool must be rejected
    await assert.rejects(
      employee.execute(id, {
        action: "progress",
        text: "lazy post-wake complete",
        plan: [waitPlan[0], { ...waitPlan[1], status: "completed" }, waitPlan[2]],
      }),
      /唤醒后须先执行实质性外部检查工具/,
    );
    // After post-wake check tool runs, completing succeeds
    await store.append(session.id, {
      role: "assistant",
      calls: [{ id: "c-wake-check", name: "browser_agent", arguments: { task: "check CI status" } }],
    });
    await store.append(session.id, { role: "tool", callId: "c-wake-check", name: "browser_agent", text: '{"status":"completed"}' });
    await employee.execute(id, {
      action: "progress",
      text: "post-wake verified",
      plan: [waitPlan[0], { ...waitPlan[1], status: "completed" }, waitPlan[2]],
    });

    // 4. user_confirm gate: blocks self-certification, settles on plain approval OR answer
    const confirmPlan = [
      { content: "draft proposal", status: "completed" },
      { content: "get user confirmation", status: "in_progress", gate: "user_confirm", dependsOn: [1] },
      { content: "apply proposal", status: "pending", dependsOn: [2] },
    ];
    await employee.execute(id, { action: "progress", text: "confirm gate", plan: confirmPlan });
    await assert.rejects(
      employee.execute(id, {
        action: "progress",
        text: "self-approve",
        plan: [confirmPlan[0], { ...confirmPlan[1], status: "completed" }, confirmPlan[2]],
      }),
      /user_confirm 门禁.*禁止自行标为 completed/,
    );
    await employee.execute(id, { action: "ask", text: "确认执行该方案吗？" });
    employee.busy.delete(id);
    await employee.control({ action: "approve", id, approved: true });
    await employee.update((s) => { employee.task(s, id).status = "running"; });
    employee.busy.set(id, { computer: false, session: session.id });
    await employee.execute(id, {
      action: "progress",
      text: "user approved",
      plan: [confirmPlan[0], { ...confirmPlan[1], status: "completed" }, { ...confirmPlan[2], status: "completed" }],
    });
    assert.equal(activeBlockingGate(employee.task(await employee.state(), id)), null);

    // 5. Conditional untriggered gate marked `cancelled` unlocks downstream & requires outlineReview on complete
    const condPlan = [
      { content: "inspect diff", status: "completed" },
      { content: "ask user if ambiguous", status: "pending", gate: "user_confirm", dependsOn: [1] },
      { content: "ship update", status: "pending", dependsOn: [2] },
    ];
    await employee.execute(id, { action: "progress", text: "cond plan", plan: condPlan });
    await employee.execute(id, {
      action: "progress",
      text: "no ambiguity found",
      plan: [
        condPlan[0],
        { ...condPlan[1], status: "cancelled" },
        { ...condPlan[2], status: "completed" },
      ],
    });
    assert.equal(activeBlockingGate(employee.task(await employee.state(), id)), null);
    const comp = await employee.execute(id, { action: "complete", text: "all clear", summary: "ok", deliverableRef: [] });
    assert.equal(comp.value.code, "outline_review_required");
    assert(comp.value.changedSteps.includes("ask user if ambiguous"));
  } finally {
    employee.close();
    await store.close();
  }
});

test("Runtime plan_gate_blocked enforces gate on edit/repo-write/git-bash/writable-code_agent/ui_polish_agent while allowing read-only probes, scratch, and readOnly code_agent", { timeout: 15000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "vega-gate-rt-"));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  await writeFile(join(cwd, "app.js"), "export const v = 1;\n");
  const { store, engine, add, segment } = await engineFixture(cwd);
  t.after(async () => { await engine.close(); await store.close(); });

  let coordTurn = 0;
  let readOnlyCodeDefs: string[] = [];
  engine.providers.chat = async (model, _sys, messages, defs) => {
    if (model.selection === "p/light") {
      coordTurn++;
      if (coordTurn === 1) {
        // Gate step is intentionally left `pending` to verify pending-gate bypass prevention!
        return {
          role: "assistant",
          calls: [{
            id: "plan-1",
            name: "task_progress",
            arguments: {
              message: "登记含门禁计划",
              plan: [
                { content: "阅读需求并提问", status: "completed" },
                { content: "等待外部确认口径", status: "pending", gate: "external_wait", dependsOn: [1] },
                { content: "修改业务代码并验证", status: "pending", dependsOn: [2] },
              ],
            },
          }],
        };
      }
      if (coordTurn === 2) {
        // Fire blocked repo mutations + unblocked read/scratch/read-only probes in parallel
        return {
          role: "assistant",
          calls: [
            { id: "blk-edit", name: "edit", arguments: { path: join(cwd, "app.js"), edits: [{ oldText: "v = 1", newText: "v = 2" }] } },
            { id: "blk-write", name: "write", arguments: { path: join(cwd, "new.js"), content: "export const n = 1;\n" } },
            { id: "blk-git", name: "bash", arguments: { command: "git checkout -b feat-bypass" } },
            { id: "ok-read", name: "read", arguments: { path: join(cwd, "app.js") } },
            { id: "ok-scratch", name: "write", arguments: { path: join(cwd, ".tmp", "notes.txt"), content: "scratch ok" } },
            { id: "ok-probe", name: "bash", arguments: { command: "node -e \"console.log('probe-ok')\"" } },
          ],
        };
      }
      if (coordTurn === 3) {
        for (const blockedId of ["blk-edit", "blk-write", "blk-git"]) {
          const msg = messages.findLast((m) => m.role === "tool" && m.callId === blockedId)!;
          assert.equal(msg.error, true, `${blockedId} must be blocked under active pending gate`);
          const parsed = parseToolJson(msg.text!);
          assert.equal(parsed.code, "plan_gate_blocked");
          assert.equal(parsed.gateStep, 2);
          assert.equal(parsed.gateType, "external_wait");
        }
        assert.ok(!messages.findLast((m) => m.role === "tool" && m.callId === "ok-read")!.error);
        assert.ok(!messages.findLast((m) => m.role === "tool" && m.callId === "ok-scratch")!.error);
        assert.ok(!messages.findLast((m) => m.role === "tool" && m.callId === "ok-probe")!.error);

        // Now test specialist phases under active gate: writable code_agent & ui_polish_agent blocked, readOnly code_agent allowed
        return {
          role: "assistant",
          calls: [
            { id: "blk-code", name: "code_agent", arguments: { task: "直接修改 app.ts" } },
            { id: "blk-ui", name: "ui_polish_agent", arguments: { task: "调整页面样式" } },
            { id: "ok-ro-code", name: "code_agent", arguments: { task: "只读分析 app.ts", readOnly: true } },
          ],
        };
      }
      if (coordTurn === 4) {
        for (const blockedId of ["blk-code", "blk-ui"]) {
          const msg = messages.findLast((m) => m.role === "tool" && m.callId === blockedId)!;
          assert.equal(msg.error, true, `${blockedId} must be blocked under active pending gate`);
          const parsed = parseToolJson(msg.text!);
          assert.equal(parsed.code, "plan_gate_blocked");
          assert.equal(parsed.gateStep, 2);
        }
        const roMsg = messages.findLast((m) => m.role === "tool" && m.callId === "ok-ro-code")!;
        assert.ok(!roMsg.error, "code_agent(readOnly=true) must succeed under active gate");
        assert.match(roMsg.text!, /只读分析结论/);
        // Now suspend via task_wait bound to step 2
        return {
          role: "assistant",
          calls: [{ id: "wait-1", name: "task_wait", arguments: { checkpoint: "等待外部回复", forStep: 2 } }],
        };
      }
      throw Error(`unexpected coordinator turn ${coordTurn}; last tool=${messages.findLast((m) => m.role === "tool")?.text}`);
    }
    // Inside readOnly code_agent
    readOnlyCodeDefs = defs.map((d) => d.name);
    return { role: "assistant", text: "只读分析结论：app.ts 仅导出常量 v=1。" };
  };

  const job = await segment(await add("明确等待外部口径后再改代码"));
  assert.equal(job.status, "deferred", `expected deferred, got ${job.status}: ${job.result}`);
  assert.equal(await readFile(join(cwd, "app.js"), "utf8"), "export const v = 1;\n", "blocked edit must not modify repo file");
  assert.equal(await readFile(join(cwd, ".tmp", "notes.txt"), "utf8"), "scratch ok", "scratch write must succeed under active gate");
  assert(readOnlyCodeDefs.includes("read"), "readOnly code_agent keeps read tool");
  assert(!readOnlyCodeDefs.includes("write") && !readOnlyCodeDefs.includes("edit") && !readOnlyCodeDefs.includes("bash"), "readOnly code_agent must strip mutating tools");
});

test("Lock-release wake injects paused_for_lock resumePhase notice, clears verification in receipt/brief, and 1-shot idle reminder avoids fault recovery", { timeout: 15000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "vega-lock-idle-"));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const { store, engine, employee, add } = await engineFixture(cwd);
  t.after(async () => {
    engine.employee.closed = true;
    await engine.close();
    await store.close();
  });

  // 1. Holder acquires workspace lock on cwd
  const holder = await add("持锁任务");
  await employee.update((s) => { employee.task(s, holder.id).status = "running"; });
  const holderSession = await store.newSession({ cwd, scene: "coding", employeeId: employee.employeeId, taskId: holder.id });
  employee.busy.set(holder.id, { computer: false, session: holderSession.id });
  assert.equal(await employee.claimWorkspace(holderSession, true, cwd), true);

  const waiter = await add("等待锁释放后显式续做并测试空转提醒");
  let pausedStageId = "";
  let sawLockWakeNotice = false;
  let sawIdleReminder = false;
  let coordTurn = 0;

  engine.providers.chat = async (model, _sys, messages, _defs, _sig, _emit, sessionId) => {
    const session = await store.session(sessionId!);
    if (!session.phaseRole) {
      coordTurn++;
      const userTexts = messages.filter((m) => m.role === "user").map((m) => m.text || "").join("\n");
      if (userTexts.includes("[工作区锁已释放 · 请显式续做]") && pausedStageId && userTexts.includes(`resumePhase="${pausedStageId}"`)) {
        sawLockWakeNotice = true;
      }
      if (userTexts.includes("[继续执行提醒]") && pausedStageId && userTexts.includes(`resumePhase="${pausedStageId}"`)) {
        sawIdleReminder = true;
      }
      if (coordTurn === 1) {
        return {
          role: "assistant",
          calls: [
            {
              id: "p1",
              name: "task_progress",
              arguments: {
                message: "开始编码",
                plan: [{ content: "修改文件并校验", status: "in_progress" }],
              },
            },
            { id: "c1", name: "code_agent", arguments: { task: "写入 target.txt" } },
          ],
        };
      }
      if (coordTurn === 2) {
        // Woken after lock release: simulate a coordinator that mistakenly replies with prose instead of calling resumePhase!
        // Must trigger 1-shot non-fault idle reminder WITHOUT entering recover().
        return { role: "assistant", text: "好的，锁已经释放，我接下来会继续处理。" };
      }
      if (coordTurn === 3) {
        // Woken by 1-shot non-fault idle reminder: now explicitly resumePhase!
        return {
          role: "assistant",
          calls: [{ id: "c2", name: "code_agent", arguments: { task: "继续写入 target.txt 并验证", resumePhase: pausedStageId } }],
        };
      }
      if (coordTurn === 4) {
        return {
          role: "assistant",
          calls: [
            { id: "p2", name: "task_progress", arguments: { message: "完成", plan: [{ content: "修改文件并校验", status: "completed" }] } },
            { id: "done", name: "task_complete", arguments: { summary: "完成", evidence: "target.txt 已写入并通过校验", deliverableRefs: [] } },
          ],
        };
      }
      throw Error(`unexpected coordinator turn ${coordTurn}; last tool=${messages.findLast((m) => m.role === "tool")?.text}`);
    }
    // Inside code_agent
    const hasWrite = messages.some((m) => m.role === "tool" && m.name === "write" && !m.error);
    if (!hasWrite) {
      return { role: "assistant", calls: [{ id: "w1", name: "write", arguments: { path: join(cwd, "target.txt"), content: "ok" } }] };
    }
    const hasCheck = messages.some((m) => m.role === "tool" && m.name === "bash" && !m.error);
    if (!hasCheck) {
      return { role: "assistant", calls: [{ id: "chk1", name: "bash", arguments: { command: `node --test-name-pattern=ok -e "0"` } }] };
    }
    return { role: "assistant", text: "target.txt 已写入且校验通过。" };
  };

  const until = async (cond: () => unknown, label: string) => {
    for (let i = 0; i < 600; i++) {
      if (await cond()) return;
      await sleep(5);
    }
    throw Error("timeout: " + label);
  };

  engine.employee.closed = false;
  await engine.employee.drain();
  await until(async () => {
    const cur = await employee.findTask(waiter.id);
    return cur?.workspaceWait && !employee.busy.has(waiter.id);
  }, "waiter hits workspace lock");

  // Inspect paused_for_lock receipt and TaskBrief BEFORE lock release
  const parked = (await employee.findTask(waiter.id))!;
  const parentMsgs = await store.messages(parked.workSession!);
  const lockToolMsg = parentMsgs.find((m) => m.role === "tool" && m.name === "code_agent")!;
  const lockReceipt = parseToolJson(lockToolMsg.text!);
  pausedStageId = lockReceipt.phaseSession;
  assert.equal(lockReceipt.status, "paused_for_lock");
  assert.equal(lockReceipt.autoResumesPhase, false);
  assert.equal(lockReceipt.result, undefined, "paused_for_lock receipt must omit result");
  assert.equal(lockReceipt.verificationStatus, undefined, "paused_for_lock receipt must omit verificationStatus");
  assert.equal(lockReceipt.unmetChecks, undefined, "paused_for_lock receipt must omit unmetChecks");
  assert.match(lockReceipt.next, /resumePhase=/);

  const briefWhileLocked = await loadTaskBrief(store, parked.workSession!);
  const pausedBriefEntry = briefWhileLocked?.phases.find((p) => p.phaseSession === pausedStageId);
  assert.equal(pausedBriefEntry?.status, "paused_for_lock");
  assert.equal(pausedBriefEntry?.verificationStatus, undefined, "TaskBrief must clear verificationStatus on paused_for_lock");

  // Release workspace lock -> triggers wake notice -> prose exit -> 1-shot idle reminder -> explicit resumePhase -> done!
  await employee.update((s) => { employee.task(s, holder.id).status = "done"; });
  employee.busy.delete(holder.id);
  employee.releaseWorkspace(holder.id);
  await until(async () => {
    const cur = await employee.findTask(waiter.id);
    if (cur?.status === "recovering" || cur?.status === "failed") {
      throw Error(`waiter unexpectedly entered ${cur.status}: ${cur.result}`);
    }
    return cur?.status === "done" && !employee.busy.has(waiter.id);
  }, "waiter completes after lock wake & idle reminder");

  const finished = (await employee.findTask(waiter.id))!;
  assert.equal(sawLockWakeNotice, true, "lock-release wake must inject paused_for_lock resumePhase notice");
  assert.equal(sawIdleReminder, true, "prose exit with unresolved plan must emit 1-shot non-fault idle reminder");
  assert.equal(finished.hadRecovery, undefined, "1-shot idle reminder must NOT enter recovery");
  assert.equal(finished.recovery, undefined);
  assert.equal(finished.deliveryQuality, "full");
  assert.equal(await readFile(join(cwd, "target.txt"), "utf8"), "ok");

  // The next two turns are driven manually. A real drain could claim the
  // requeued task before we inspect its first idle reminder.
  engine.employee.closed = true;
  // Verify 2nd consecutive idle prose exit falls through to recover()
  const idle2 = await add("连续两次空转测试");
  await employee.update((s) => {
    const tk = employee.task(s, idle2.id);
    tk.plan = [{ content: "未完结步骤", status: "in_progress" }];
    tk.planRevision = 0;
  });
  engine.providers.chat = async () => ({ role: "assistant", text: "我稍后继续。" });
  await employee.update((s) => { employee.task(s, idle2.id).status = "running"; });
  employee.busy.set(idle2.id, { computer: false, session: "" });
  await employee.run(employee.task(await employee.state(), idle2.id));
  const after1stIdle = (await employee.findTask(idle2.id))!;
  assert.equal(after1stIdle.status, "queued", "1st idle prose exit queues via non-fault reminder");
  assert.equal(after1stIdle.idleTurnNudges, 1);
  assert.equal(after1stIdle.recovery, undefined);

  await employee.update((s) => { employee.task(s, idle2.id).status = "running"; });
  employee.busy.set(idle2.id, { computer: false, session: "" });
  await employee.run(employee.task(await employee.state(), idle2.id));
  const after2ndIdle = (await employee.findTask(idle2.id))!;
  assert.equal(after2ndIdle.status, "recovering", "2nd consecutive idle exit must fall through to recover()");
  assert.equal(after2ndIdle.recovery?.attempts, 1);
});

test("a supplement arriving during an independent review prevents stale delivery", async () => {
  const { store, employee, id, session } = await employeeFixture();
  try {
    await employee.execute(id, { action: "progress", text: "已整理", plan: [{ content: "整理", status: "completed" }] });
    const deliveryReview = new DeliveryReview(store, session, new AbortController().signal, async () => {
      await employee.update(s => {
        const task = employee.task(s, id);
        task.revision = (task.revision || 0) + 1;
        task.answer = "还需覆盖历史订单";
        task.supplementPending = true;
      });
      return JSON.stringify({ passed: true, basis: "answer", refs: [], missing: [] });
    }, new Redactor());
    const res = await employee.execute(id, {
      action: "complete", text: "已整理", summary: "已整理", deliverableRef: [],
    }, undefined, undefined, [], undefined, { deliveryReview });
    assert.equal(res.value.ok, false);
    assert.equal(res.value.supplement, "还需覆盖历史订单");
    assert.equal(employee.task(await employee.state(), id).status, "running");
  } finally { await store.close(); }
});

test("collectTaskPhaseAudit, phase_audit_contradiction, caveats, and deliveryQuality (full vs partial)", async () => {
  const { store, employee, id, session } = await employeeFixture();
  try {
    await store.append(session.id, { role: "user", text: "implement and verify" });
    const phaseCallMsg = await store.append(session.id, {
      role: "assistant",
      calls: [{ id: "call-bad-phase", name: "code_agent", arguments: { task: "implement feature" } }],
    });
    await store.append(session.id, {
      role: "tool",
      callId: "call-bad-phase",
      name: "code_agent",
      text: JSON.stringify({ status: "paused_for_lock", phaseSession: "stage-paused-1" }),
      error: true,
    });
    await recordPhaseInBrief(store, session.id, {
      taskId: id,
      phaseSession: "stage-paused-1",
      role: "code_agent",
      seq: phaseCallMsg.seq!,
      callId: "call-bad-phase",
      status: "paused_for_lock",
      task: "implement feature",
      result: "",
    });
    // Also record a prior-cycle anomaly (seq <= cycleBoundarySeq) to verify cycleBoundarySeq filtering
    await employee.execute(id, {
      action: "progress",
      text: "done",
      plan: [{ content: "implement feature", status: "completed" }],
    });

    // 1. Completing without outlineReview is caught by host phase audit
    const firstTry = await employee.execute(id, {
      action: "complete",
      text: "done",
      summary: "完成",
      deliverableRef: [],
    });
    assert.equal(firstTry.value.ok, false);
    assert.equal(firstTry.value.code, "outline_review_required");
    assert.equal(firstTry.value.phaseAuditAnomalies.length, 1);
    const descriptor = firstTry.value.phaseAuditAnomalies[0].descriptor as string;
    assert(firstTry.value.changedSteps.includes(descriptor));

    // On the trial path a lone phase gap goes straight back to the existing work ID.
    await store.append(session.id, { role: "user", phaseWork: {
      stage: "stage-paused-1", phase: { name: "code_agent", seq: phaseCallMsg.seq! },
      id: "w1", readOnly: false, coverage: false,
    } });
    const noCharge = new DeliveryReview(store, session, new AbortController().signal,
      async () => assert.fail("unresolved phase must block before review"), new Redactor());
    const gap = await employee.execute(id, { action: "complete", text: "done", summary: "完成", deliverableRef: [] },
      undefined, undefined, [], undefined, { deliveryReview: noCharge });
    assert.equal(gap.value.code, "delivery_evidence_missing");
    assert.equal(gap.value.missing[0].workId, "w1");
    assert.equal(gap.value.changedSteps[gap.value.missing[0].changedStep - 1], descriptor);

    await store.append(session.id, { role: "tool", callId: "noop", name: "delegate", text: '{"status":"accepted"}' });
    await store.append(session.id, { role: "tool", callId: "msg", name: "send_message", text: '{"status":"queued_message"}' });
    await store.append(session.id, { role: "tool", callId: "poll", name: "bash_poll", text: '{"running":true}' });
    // 2. Claiming `met` WITHOUT a subsequent substantive tool call fails with phase_audit_contradiction
    const contradiction = await employee.execute(id, {
      action: "complete",
      text: "done",
      summary: "完成",
      deliverableRef: [],
      outlineReview: [{ requirement: descriptor, status: "met", evidence: "already finished" }],
    }, undefined, undefined, [], undefined, { deliveryReview: noCharge });
    assert.equal(contradiction.value.ok, false);
    assert.equal(contradiction.value.code, "phase_audit_contradiction");

    // 3. Marking `unmet` flows into partialDelivery approval -> after approval completes with deliveryQuality: "partial"
    const partialApproval = await employee.execute(id, {
      action: "complete",
      text: "partial done",
      summary: "部分完成",
      deliverableRef: [],
      outlineReview: [{ requirement: descriptor, status: "unmet", evidence: "编码阶段因锁暂停未续做" }],
    });
    assert.equal(partialApproval.value.ok, true);
    assert.equal(partialApproval.value.status, "approval");
    const pendingApprovalTask = employee.task(await employee.state(), id);
    assert(!pendingApprovalTask.approval?.includes("[阶段审计"), "user-facing approval must not expose raw [阶段审计 ...] tags");
    assert(!pendingApprovalTask.approval?.includes("code_agent"), "user-facing approval must not expose internal role names");
    assert(!pendingApprovalTask.approval?.includes("stage-paused-1"), "user-facing approval must not expose internal phaseSession IDs");
    assert(pendingApprovalTask.approval?.includes("implement feature（代码处理：等待工作区释放、尚未续做）"), pendingApprovalTask.approval);
    assert(pendingApprovalTask.partialDelivery?.includes(descriptor), "internal partialDelivery key retains exact descriptor for audit matching");
    employee.busy.delete(id);

    await employee.control({ action: "approve", id, approved: true });
    await employee.update((s) => { employee.task(s, id).status = "running"; });
    employee.busy.set(id, { computer: false, session: session.id });
    const deliveryReview = new DeliveryReview(store, session, new AbortController().signal, async input => {
      assert.deepEqual(JSON.parse(input).waived, [descriptor]);
      assert.deepEqual(JSON.parse(input).proposal.waivedStages, ["stage-paused-1"]);
      return JSON.stringify({ passed: true, basis: "answer", refs: [], missing: [] });
    }, new Redactor());
    const partialComplete = await employee.execute(id, {
      action: "complete",
      text: "partial done",
      summary: "部分完成",
      deliverableRef: [],
      caveats: ["编码阶段未在本地运行完整构建"],
      outlineReview: [{ requirement: descriptor, status: "unmet", evidence: "用户已确认接受部分交付" }],
    }, undefined, undefined, [], undefined, { deliveryReview });
    assert.equal(partialComplete.value.ok, true);
    assert.equal(partialComplete.value.review.basis, "answer");
    assert.equal(partialComplete.value.deliveryQuality, "partial");
    assert.match(partialComplete.value.next, /Task delivered as partial/);
    const taskAfterPartial = employee.task(await employee.state(), id);
    assert.equal(taskAfterPartial.deliveryQuality, "partial");
    assert.deepEqual(taskAfterPartial.caveats, ["编码阶段未在本地运行完整构建"]);
    assert.match(taskAfterPartial.completion || "", /\[注意事项 \/ 未验证项\]/);

    const listed = await employee.execute("", { action: "list" });
    const summaryRow = listed.value.tasks.find((x: any) => x.id === id);
    assert.equal(summaryRow.deliveryQuality, "partial");

    // 4. Subsequent substantive tool call allows `met` and yields `deliveryQuality: "full"` when no caveats
    const created2 = await employee.execute("", { action: "add", kind: "todo", text: "verify post-anomaly check" });
    const id2 = created2.value.id as string;
    const sess2 = await store.newSession({ cwd: process.cwd(), employeeId: employee.employeeId, taskId: id2, scene: "lightweight" });
    await employee.update((s) => {
      const tk = employee.task(s, id2);
      tk.workSession = sess2.id;
      tk.status = "running";
    });
    employee.busy.set(id2, { computer: false, session: sess2.id });
    await store.append(sess2.id, { role: "user", text: "go" });
    const c1 = await store.append(sess2.id, {
      role: "assistant",
      calls: [{ id: "bad-1", name: "code_agent", arguments: { task: "first try" } }],
    });
    await store.append(sess2.id, { role: "tool", callId: "bad-1", name: "code_agent", text: '{"status":"error"}', error: true });
    await recordPhaseInBrief(store, sess2.id, {
      taskId: id2,
      phaseSession: "stage-err-1",
      role: "code_agent",
      seq: c1.seq!,
      callId: "bad-1",
      status: "error",
      task: "first try",
      result: "failed",
    });
    // Subsequent substantive tool check after c1.seq
    await store.append(sess2.id, {
      role: "assistant",
      calls: [{ id: "fix-2", name: "bash", arguments: { command: "npm test" } }],
    });
    await store.append(sess2.id, { role: "tool", callId: "fix-2", name: "bash", text: '{"exitCode":0}' });
    const desc2 = (await employee.execute(id2, { action: "complete", text: "verified", summary: "ok", deliverableRef: [] }))
      .value.phaseAuditAnomalies[0].descriptor;
    const fullOk = await employee.execute(id2, {
      action: "complete",
      text: "verified after rerun",
      summary: "ok",
      deliverableRef: [],
      outlineReview: [{ requirement: desc2, status: "met", evidence: "后续已通过 npm test 全量验证" }],
    });
    assert.equal(fullOk.value.ok, true);
    assert.equal(fullOk.value.deliveryQuality, "full");
    assert.match(fullOk.value.next, /Task verified;/);
  } finally {
    employee.close();
    await store.close();
  }
});

test("phase audit display sanitizer hides internal agent/session tags in approvals, waiting cards, caveats and historical reads", async () => {
  const rawHost =
    "[阶段审计 · browser_agent 6f9c12f17d124295ac7e87fea48bb442] status=blocked / unverified(coverage_blocked) — 海外聚合补漏";
  assert.equal(formatUserFacingPhaseAuditStep(rawHost), "海外聚合补漏（网页核查：执行受阻、存在受阻项）");

  const modelEchoed =
    "[阶段审计 · browser_agent 6f9c12f17d124295ac7e87fea48bb442] 海外聚合补漏（groq_console_docs_models 现场 403 SERVER_FORBIDDEN，不进入交付）";
  assert.equal(
    formatUserFacingPhaseAuditStep(modelEchoed),
    "海外聚合补漏（groq_console_docs_models 现场 403 SERVER_FORBIDDEN，不进入交付）",
  );

  const multiLine = [
    "未完成步骤：",
    `7. 普通计划步骤`,
    `8. ${modelEchoed}`,
    "```txt",
    rawHost,
    "```",
  ].join("\n");
  const cleaned = sanitizeUserFacingPhaseAuditText(multiLine);
  assert(cleaned.includes("7. 普通计划步骤"));
  assert(cleaned.includes("8. 海外聚合补漏（groq_console_docs_models 现场 403 SERVER_FORBIDDEN，不进入交付）"));
  assert(!cleaned.split("```")[0].includes("[阶段审计"));
  assert(cleaned.includes("```txt\n" + rawHost + "\n```"), "fenced code blocks stay intact");

  const historical = {
    id: "t-old",
    approval: `任务大纲仍有未完成要求\n未完成步骤：\n1. ${rawHost}\n`,
    waiting: `请确认：\n8. ${modelEchoed}`,
    caveats: [rawHost, "正常说明"],
  };
  const view = sanitizeTaskForDisplay(historical);
  assert.notEqual(view, historical);
  assert(!view.approval.includes("[阶段审计") && !view.approval.includes("6f9c12f17d124295ac7e87fea48bb442"));
  assert(!view.waiting.includes("[阶段审计") && !view.waiting.includes("browser_agent"));
  assert.deepEqual(view.caveats, ["海外聚合补漏（网页核查：执行受阻、存在受阻项）", "正常说明"]);
  assert(historical.approval.includes("[阶段审计"), "sanitizeTaskForDisplay must not mutate original task object");

  // End-to-end: task_ask_user with raw phase audit descriptor in waiveSteps sanitizes t.waiting AND still accepts partialDelivery answer.
  const { store, employee, id } = await employeeFixture();
  try {
    await employee.execute(id, {
      action: "help",
      text: `部分接口 403，是否按现有结果交付？\n1. ${modelEchoed}`,
      assist: {
        kind: "decision",
        options: [
          { label: "继续重试", value: "retry" },
          { label: "接受现有结果交付", value: "accept_partial", partialDelivery: true, waiveSteps: [rawHost] },
        ],
      },
    });
    const waitingTask = employee.task(await employee.state(), id);
    assert(!waitingTask.waiting?.includes("[阶段审计"), waitingTask.waiting);
    assert(!waitingTask.waiting?.includes("browser_agent"), waitingTask.waiting);
    assert(waitingTask.waiting?.includes("海外聚合补漏（网页核查：执行受阻、存在受阻项）"), waitingTask.waiting);

    employee.busy.delete(id);
    await employee.control({ action: "answer", id, text: "accept_partial" });
    const afterAnswer = employee.task(await employee.state(), id);
    assert.equal(afterAnswer.settlePreferred, true);
    assert(afterAnswer.approvedPartial?.includes(rawHost), "waiveSteps partial approval must still match raw descriptor");
  } finally {
    employee.close();
    await store.close();
  }
});

test("Engine Phase A watchdog: phaseBudgets extend uninterruptedly with cache-weighted usage, checkpoints cleanly, and persists snapshots across resumePhase", { timeout: 15000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "vega-watchdog-w2-"));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  await mkdir(cwd, { recursive: true });
  const { store, engine, add, segment } = await engineFixture(cwd, {
    phaseBudgets: {
      roles: {
        code_agent: {
          checkpointDurationMs: 0,
          checkpointEffectiveTokens: 1000,
          uncachedCheckpointTokens: 0,
          extendEffectiveTokens: 1000,
          maxExtensions: 1,
          stagnantEffectiveTokens: 10_000_000,
          minHealthyMilestoneRate: 0.25,
          cacheReadWeight: 0.1,
        },
      },
    },
  });
  t.after(async () => { await engine.close(); await store.close(); });

  const phaseProgressEvents: any[] = [];
  engine.events.on("event", (ev: any) => {
    if (ev?.type === "phase_progress") phaseProgressEvents.push(ev.data);
  });

  let coordTurn = 0;
  let codeTurn = 0;
  let stageId = "";
  let wrapSchema = "";
  let firstReceipt: any;
  let secondReceipt: any;

  engine.providers.chat = async (model, _sys, messages, defs) => {
    if (model.selection === "p/light") {
      coordTurn++;
      if (coordTurn === 1) {
        return { role: "assistant", calls: [{ id: "cd1", name: "code_agent", arguments: { task: "分步写入并验证文件" } }] };
      }
      if (coordTurn === 2) {
        firstReceipt = parseToolJson(messages.findLast((m) => m.role === "tool" && m.callId === "cd1")!.text!);
        stageId = firstReceipt.phaseSession;
        // Resume the exact same checkpointed phaseSession to verify WatchdogSnapshot & LoopGuardSnapshot persistence!
        return { role: "assistant", calls: [{ id: "cd2", name: "code_agent", arguments: { task: "继续完成最后校验", resumePhase: stageId } }] };
      }
      if (coordTurn === 3) {
        secondReceipt = parseToolJson(messages.findLast((m) => m.role === "tool" && m.callId === "cd2")!.text!);
        return {
          role: "assistant",
          calls: [
            { id: "p1", name: "task_progress", arguments: { message: "全部完成", plan: [{ content: "分步写入并验证", status: "completed" }] } },
            { id: "done", name: "task_complete", arguments: { summary: "完成", evidence: "已通过校验", deliverableRefs: [] } },
          ],
        };
      }
      throw Error(`unexpected coord turn ${coordTurn}`);
    }

    // Inside code_agent:
    // Each turn reports usage: input=500, output=100, cacheRead=5000 -> effective = 500 + 100 + 500 = 1100, raw = 5600!
    // Turn 1: writes f1.ts (healthy milestone -> eff=1100 >= 1000 -> EXTEND! extensionsUsed becomes 1, nextEffectiveTokens=2100)
    // Turn 2: writes f2.ts (healthy milestone -> eff=2200 >= 2100, maxExtensions=1 exhausted -> CHECKPOINT!)
    // Turn 3: forced checkpoint wrap-up keeps the schema but never executes calls.
    // --- Resumed via resumePhase (same stageId!) ---
    // Turn 4: runs passing check (eff=3300 < advanced next slice 3200? wait: snapshot advanced next slice by +1000 -> 3200, or test completes cleanly!)
    codeTurn++;
    const cacheUsage = { input: 500, output: 100, cacheRead: 5000, cacheWrite: 0 };
    if (codeTurn === 1) {
      return {
        role: "assistant",
        usage: cacheUsage,
        calls: [{ id: "w1", name: "write", arguments: { path: join(cwd, "f1.ts"), content: "export const a = 1;\n" } }],
      };
    }
    if (codeTurn === 2) {
      wrapSchema = JSON.stringify(defs);
      assert(defs.length > 0, "verdict.action=extend must NOT disable tools or trigger wrap-up");
      return {
        role: "assistant",
        usage: cacheUsage,
        calls: [{ id: "w2", name: "write", arguments: { path: join(cwd, "f2.ts"), content: "export const b = 2;\n" } }],
      };
    }
    if (codeTurn === 3) {
      assert.equal(JSON.stringify(defs), wrapSchema);
      return { role: "assistant", text: "已完成 f1.ts 与 f2.ts，等待 resumePhase 继续验证。", calls: [{ id: "must-not-run", name: "write", arguments: { path: join(cwd, "no.txt"), content: "no" } }] };
    }
    if (codeTurn === 4) {
      return {
        role: "assistant",
        usage: { input: 200, output: 50, cacheRead: 1000, cacheWrite: 0 }, // eff +350, stays well within resumed slice!
        calls: [{ id: "chk", name: "bash", arguments: { command: `node --test-name-pattern=ok -e "0"` } }],
      };
    }
    return { role: "assistant", text: "续做校验通过，全部完成。" };
  };

  const job = await segment(await add("分步编码并测试自适应扩展与检查点续做"));
  assert.equal(job.status, "done");
  assert.equal(job.deliveryQuality, "full");

  assert.ok(!JSON.stringify(await store.messages(stageId)).includes("must-not-run"), "never store or execute wrap-up calls");
  // Verify healthy auto-extension telemetry fired without interruption
  const extendEvents = phaseProgressEvents.filter((e) => e.action === "extend");
  assert.equal(extendEvents.length, 1, "must emit phase_progress extend telemetry event");
  assert.equal(extendEvents[0].extensionsUsed, 1);

  // Verify Run 1 checkpoint receipt & cache-weighted effectiveTokens (< rawTotalTokens)
  assert.equal(firstReceipt.checkpointed, true);
  assert.equal(firstReceipt.checkpointTrigger, "tokens");
  assert.equal(firstReceipt.verificationStatus, "unverified");
  assert(firstReceipt.unmetChecks.includes("phase_checkpointed"));
  assert.equal(firstReceipt.budgetStats.extensionsUsed, 1);
  assert.equal(firstReceipt.budgetStats.effectiveTokens, 2200, "cache-weighted effectiveTokens = 2 * (500 + 100 + 5000*0.1)");
  assert.equal(firstReceipt.budgetStats.rawTotalTokens, 11200, "rawTotalTokens = 2 * (500 + 100 + 5000)");
  assert(firstReceipt.budgetStats.effectiveTokens < firstReceipt.budgetStats.rawTotalTokens);

  // Verify Run 2 (resumePhase) restored persisted WatchdogSnapshot & LoopGuardSnapshot from store across runStates.delete
  assert.equal(secondReceipt.phaseSession, stageId);
  assert.equal(secondReceipt.resumed, true);
  assert.equal(secondReceipt.checkpointed, undefined, "cleanly completed resumed run clears checkpointed");
  assert.equal(secondReceipt.verificationStatus, "not_applicable", "Run 2 itself only ran checks (0 edits in turn), while TaskBrief merges Run 1 edits + Run 2 checks -> verified");
  assert.equal(secondReceipt.budgetStats.extensionsUsed, 1, "cumulative extensionsUsed preserved across resumePhase");
  assert.equal(secondReceipt.budgetStats.effectiveTokens, 2550, "cumulative effectiveTokens preserved across resumePhase (2200 + 350)");

  // Verify persisted snapshot exists in store keyed by stageId
  const persisted = await store.object<any>("phase-watchdog", stageId);
  assert.ok(persisted?.watchdog && persisted?.loopGuard, "WatchdogSnapshot and LoopGuardSnapshot must persist in store keyed by stage.id");
  assert.equal(persisted.watchdog.version, 1);
  assert.equal(persisted.loopGuard.version, 1);

  // Verify TaskBrief merged checkpointed -> verified cleanly
  const brief = await loadTaskBrief(store, job.workSession!);
  const entry = brief?.phases.find((p) => p.phaseSession === stageId);
  assert.equal(entry?.status, "completed");
  assert.equal(entry?.checkpointed, undefined);
  assert.equal(entry?.verificationStatus, "verified");
  assert.equal(entry?.budgetStats?.effectiveTokens, 2550);
});

test("Edge cases: task_wait auto-binding unique external_wait gate, task_ask_user settling user_confirm, code_agent readOnly schema, and cycleBoundarySeq scoping", async () => {
  const { store, employee, id, session } = await employeeFixture();
  try {
    // 1. Auto-binding task_wait (no forStep) binds unique active external_wait gate
    const plan = [
      { content: "send external request", status: "completed" },
      { content: "await external reply", status: "in_progress", gate: "external_wait", dependsOn: [1] },
      { content: "proceed with build", status: "pending", dependsOn: [2] },
    ];
    await employee.execute(id, { action: "progress", text: "arm auto-bind", plan });
    const waited = await employee.execute(id, { action: "defer", text: "waiting for partner" });
    assert.equal(waited.value.ok, true);
    assert.equal(waited.value.forStep, 2, "task_wait without forStep must auto-bind unique active external_wait gate");

    // 2. user_confirm settles via task_ask_user answer
    await employee.update((s) => { employee.task(s, id).status = "running"; });
    employee.busy.set(id, { computer: false, session: session.id });
    const askPlan = [
      { content: "prepare diff", status: "completed" },
      { content: "user confirm scope", status: "in_progress", gate: "user_confirm", dependsOn: [1] },
      { content: "apply diff", status: "pending", dependsOn: [2] },
    ];
    await employee.execute(id, { action: "progress", text: "arm ask", plan: askPlan });
    await employee.execute(id, { action: "help", text: "请确认是否按该范围改动？" });
    employee.busy.delete(id);
    await employee.control({ action: "answer", id, text: "确认，请继续" });
    await employee.update((s) => { employee.task(s, id).status = "running"; });
    employee.busy.set(id, { computer: false, session: session.id });
    await employee.execute(id, {
      action: "progress",
      text: "confirmed by user answer",
      plan: [askPlan[0], { ...askPlan[1], status: "completed" }, { ...askPlan[2], status: "completed" }],
    });
    assert.equal(activeBlockingGate(employee.task(await employee.state(), id)), null);

    // 3. cycleBoundarySeq scoping: prior-cycle anomalous phases (seq <= cycleBoundarySeq) are NOT flagged
    await recordPhaseInBrief(store, session.id, {
      taskId: id,
      phaseSession: "stage-old-cycle",
      role: "code_agent",
      seq: 3,
      callId: "old-call",
      status: "error",
      task: "old cycle failure",
      result: "boom",
    });
    await employee.update((s) => {
      const tk = employee.task(s, id);
      tk.cycleBoundarySeq = 5;
      tk.outlineReviewRequired = undefined;
      tk.outlineReferences = undefined;
      tk.baselinePlan = askPlan.map((p) => p.content);
      tk.plan = askPlan.map((p) => ({ content: p.content, status: "completed" }));
    });
    const cleanDone = await employee.execute(id, {
      action: "complete",
      text: "new cycle verified cleanly",
      summary: "新周期完成",
      deliverableRef: [],
    });
    assert.equal(cleanDone.value.ok, true, "anomalies at seq <= cycleBoundarySeq must not block new cycle completion");
    assert.equal(cleanDone.value.deliveryQuality, "full");
  } finally {
    employee.close();
    await store.close();
  }

  // 4. Verify code_agent tool schema exposes optional readOnly boolean
  const cwd = await mkdtemp(join(tmpdir(), "vega-ro-schema-"));
  const { store: s2, engine, add, segment } = await engineFixture(cwd);
  let codeAgentProps: Record<string, any> | undefined;
  engine.providers.chat = async (_model, _sys, _msgs, defs) => {
    codeAgentProps = defs.find((d) => d.name === "code_agent")?.parameters?.properties;
    return {
      role: "assistant",
      calls: [{ id: "done", name: "task_complete", arguments: { summary: "ok", evidence: "ok", deliverableRefs: [] } }],
    };
  };
  try {
    const job = await segment(await add("check schema"));
    assert.equal(job.status, "done");
    assert.equal(codeAgentProps?.readOnly?.type, "boolean", "code_agent schema must expose optional readOnly boolean");
  } finally {
    await engine.close();
    await s2.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("Anti-bypass: earlier step tools and earlier task_ask_user/approve cannot bypass a future pending external_wait or user_confirm gate", async () => {
  const { store, employee, id, session } = await employeeFixture();
  try {
    await store.append(session.id, { role: "user", text: "multi-step gated task" });
    const plan = [
      { content: "Step 1: login and gather info", status: "in_progress" },
      { content: "Step 2: wait external response", status: "pending", gate: "external_wait", dependsOn: [1] },
      { content: "Step 3: get user confirm before ship", status: "pending", gate: "user_confirm", dependsOn: [2] },
      { content: "Step 4: ship changes", status: "pending", dependsOn: [3] },
    ];
    await employee.execute(id, { action: "progress", text: "register 4-step gated plan", plan });

    // task_wait(forStep=2) while Step 1 (prereq) is still in_progress must be rejected
    await assert.rejects(
      employee.execute(id, { action: "defer", text: "premature wait", forStep: 2 }),
      /前置依赖尚未结束/,
    );

    // Earlier Step 1 executes normal substantive tools
    await store.append(session.id, {
      role: "assistant",
      calls: [{ id: "step1-tool", name: "bash", arguments: { command: "echo inspect" } }],
    });
    await store.append(session.id, { role: "tool", callId: "step1-tool", name: "bash", text: "inspected" });

    // Earlier Step 1 also asks user for an unrelated login OTP (bumps t.revision) and requests a plain approval
    await employee.execute(id, { action: "help", text: "请提供 Step 1 登录验证码" });
    employee.busy.delete(id);
    await employee.control({ action: "answer", id, text: "123456" });
    await employee.update((s) => { employee.task(s, id).status = "running"; });
    employee.busy.set(id, { computer: false, session: session.id });

    await employee.execute(id, { action: "ask", text: "确认允许 Step 1 拉取临时凭据？" });
    employee.busy.delete(id);
    await employee.control({ action: "approve", id, approved: true });
    await employee.update((s) => { employee.task(s, id).status = "running"; });
    employee.busy.set(id, { computer: false, session: session.id });

    // 1. Same-call jump: completing Step 1 AND Step 2 (external_wait) together MUST be rejected
    await assert.rejects(
      employee.execute(id, {
        action: "progress",
        text: "try same-call bypass of external_wait",
        plan: [
          { ...plan[0], status: "completed" },
          { ...plan[1], status: "completed" },
          plan[2],
          plan[3],
        ],
      }),
      /external_wait 门禁.*禁止直接自证/,
    );

    // 2. Completing Step 1 alone transitions Step 2 from unsettled -> settled and freshly arms Step 2 NOW
    await employee.execute(id, {
      action: "progress",
      text: "step 1 done",
      plan: [
        { ...plan[0], status: "completed" },
        { ...plan[1], status: "in_progress" },
        plan[2],
        plan[3],
      ],
    });
    // Still CANNOT mark Step 2 completed using Step 1's earlier tool or earlier user answer!
    await assert.rejects(
      employee.execute(id, {
        action: "progress",
        text: "try stale bypass of external_wait",
        plan: [
          { ...plan[0], status: "completed" },
          { ...plan[1], status: "completed" },
          plan[2],
          plan[3],
        ],
      }),
      /external_wait 门禁.*禁止直接自证/,
    );

    // 3. After a genuine post-arm check settles Step 2, Step 3 (user_confirm) STILL cannot be bypassed by Step 1's answer/approval
    await store.append(session.id, {
      role: "assistant",
      calls: [{ id: "step2-check", name: "bash", arguments: { command: "echo check reply" } }],
    });
    await store.append(session.id, { role: "tool", callId: "step2-check", name: "bash", text: "external ok" });

    // Same-call jump completing Step 2 + Step 3 (user_confirm) MUST fail
    await assert.rejects(
      employee.execute(id, {
        action: "progress",
        text: "try same-call bypass of user_confirm",
        plan: [
          { ...plan[0], status: "completed" },
          { ...plan[1], status: "completed" },
          { ...plan[2], status: "completed" },
          plan[3],
        ],
      }),
      /user_confirm 门禁.*禁止自行标为 completed/,
    );

    // Settle Step 2 alone, then try Step 3 completed without fresh user confirmation -> MUST fail
    await employee.execute(id, {
      action: "progress",
      text: "step 2 done, enter step 3",
      plan: [
        { ...plan[0], status: "completed" },
        { ...plan[1], status: "completed" },
        { ...plan[2], status: "in_progress" },
        plan[3],
      ],
    });
    await assert.rejects(
      employee.execute(id, {
        action: "progress",
        text: "try stale bypass of user_confirm",
        plan: [
          { ...plan[0], status: "completed" },
          { ...plan[1], status: "completed" },
          { ...plan[2], status: "completed" },
          plan[3],
        ],
      }),
      /user_confirm 门禁.*禁止自行标为 completed/,
    );

    // 4. Even when a future pending user_confirm step has NO dependsOn, an earlier in_progress Step 1's answer/approval cannot unlock it
    const noDepPlan = [
      { content: "Step A: inspect", status: "in_progress" },
      { content: "Step B: final user confirm", status: "pending", gate: "user_confirm" },
    ];
    await employee.execute(id, { action: "progress", text: "no-dep future gate", plan: noDepPlan });
    await employee.execute(id, { action: "help", text: "Step A 验证码" });
    employee.busy.delete(id);
    await employee.control({ action: "answer", id, text: "999999" });
    await employee.update((s) => { employee.task(s, id).status = "running"; });
    employee.busy.set(id, { computer: false, session: session.id });
    await assert.rejects(
      employee.execute(id, {
        action: "progress",
        text: "try unlock no-dep future user_confirm from earlier answer",
        plan: [
          { ...noDepPlan[0], status: "completed" },
          { ...noDepPlan[1], status: "completed" },
        ],
      }),
      /user_confirm 门禁.*禁止自行标为 completed/,
    );
  } finally {
    employee.close();
    await store.close();
  }
});

test("resumePhase after circuitBroken resets per-run break latches and survives Run 2 Turn 1 orientation tool call", { timeout: 15000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "vega-resume-latch-"));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  await writeFile(join(cwd, "info.js"), "export const x = 1;\n");
  await writeFile(join(cwd, "info2.js"), "export const y = 1;\n");
  await writeFile(join(cwd, "info3.js"), "export const z = 1;\n");
  const { store, engine, add, segment } = await engineFixture(cwd);
  t.after(async () => { await engine.close(); await store.close(); });

  // Small watchdog thresholds so Run 1 reliably triggers progressWatchdog circuit break on repeated no-progress reads.
  engine.phaseWatchdogOptions = {
    nudgeAfter: 3,
    breakAfterNudge: 2,
    checkpointDurationMs: 0,
    checkpointEffectiveTokens: 0,
  };

  let coordTurn = 0;
  let codeTurn = 0;
  let stageId = "";
  let firstReceipt: any;
  let secondReceipt: any;
  let run2Turn2HadTools = false;

  engine.providers.chat = async (model, _sys, messages, defs) => {
    if (model.selection === "p/light") {
      coordTurn++;
      if (coordTurn === 1) {
        return { role: "assistant", calls: [{ id: "cd-brk", name: "code_agent", arguments: { task: "排查并修复 info.js" } }] };
      }
      if (coordTurn === 2) {
        firstReceipt = parseToolJson(messages.findLast((m) => m.role === "tool" && m.callId === "cd-brk")!.text!);
        stageId = firstReceipt.phaseSession;
        return {
          role: "assistant",
          calls: [{ id: "cd-res", name: "code_agent", arguments: { task: "按新思路先看一眼 info.js 再直接修复并校验", resumePhase: stageId } }],
        };
      }
      if (coordTurn === 3) {
        secondReceipt = parseToolJson(messages.findLast((m) => m.role === "tool" && m.callId === "cd-res")!.text!);
        return {
          role: "assistant",
          calls: [
            { id: "p1", name: "task_progress", arguments: { message: "完成", plan: [{ content: "修复 info.js", status: "completed" }] } },
            { id: "done", name: "task_complete", arguments: { summary: "修复完成", evidence: "info.js 已更新并校验通过", deliverableRefs: [] } },
          ],
        };
      }
      throw Error(`unexpected coord turn ${coordTurn}`);
    }

    codeTurn++;
    // Run 1: Turns 1-3 discover info.js/info2.js/info3.js; Turns 4-8 re-read them (already in seenTargets, 0 novel discovery)
    // reaching noProgressTurns = nudgeAfter(3) + breakAfterNudge(2) = 5 (<3 period-3 cycles so loopGuard stays quiet and progressWatchdog breaks!).
    const files = ["info.js", "info2.js", "info3.js"];
    if (codeTurn >= 1 && codeTurn <= 8) {
      const target = files[(codeTurn - 1) % 3];
      return { role: "assistant", calls: [{ id: "rd-" + codeTurn, name: "read", arguments: { path: join(cwd, target) } }] };
    }
    if (codeTurn === 9) {
      // Forced wrap-up from Run 1 watchdog break
      assert(defs.some(d => d.name === "read"), "wrap-up keeps the ordinary tool schema");
      return { role: "assistant", text: "[BLOCKED] Run 1 无进展触发宿主熔断，等待主控新指导。" };
    }
    // --- Run 2 (resumed via resumePhase) ---
    if (codeTurn === 10) {
      // Run 2 Turn 1: harmless orientation tool call re-reading info.js (already in seenTargets!)
      assert(defs.some((d) => d.name === "read"), "Run 2 Turn 1 must start with full tools enabled");
      return { role: "assistant", calls: [{ id: "orient-1", name: "read", arguments: { path: join(cwd, "info.js") } }] };
    }
    if (codeTurn === 11) {
      // Must NOT immediately re-break after Run 2 Turn 1's orientation call!
      run2Turn2HadTools = defs.some((d) => d.name === "write");
      return {
        role: "assistant",
        calls: [{ id: "fix-w", name: "write", arguments: { path: join(cwd, "info.js"), content: "export const x = 2;\n" } }],
      };
    }
    if (codeTurn === 12) {
      return {
        role: "assistant",
        calls: [{ id: "fix-chk", name: "bash", arguments: { command: `node --test-name-pattern=ok -e "0"` } }],
      };
    }
    return { role: "assistant", text: "续做已修改 info.js 并通过校验。" };
  };

  const job = await segment(await add("熔断后 resumePhase 恢复测试"));
  assert.equal(job.status, "done");
  assert.equal(firstReceipt.status, "blocked");
  assert.equal(firstReceipt.circuitBroken, true);
  assert.equal(run2Turn2HadTools, true, "Run 2 Turn 1 orientation call must NOT immediately re-trigger Run 1's break latch");
  assert.equal(secondReceipt.phaseSession, stageId);
  assert.equal(secondReceipt.resumed, true);
  assert.equal(secondReceipt.status, "completed");
  assert.equal(secondReceipt.circuitBroken, undefined);
  assert.equal(secondReceipt.verificationStatus, "verified");
  assert.equal(await readFile(join(cwd, "info.js"), "utf8"), "export const x = 2;\n");

  // Verify persisted snapshot keeps cross-resume seenTargets while resetting per-run break latches
  const persisted = await store.object<any>("phase-watchdog", stageId);
  assert.equal(persisted.watchdog.noProgressTurns, 0);
  assert.equal(persisted.watchdog.nudgedAt, 0);
  assert.equal(persisted.watchdog.stallNudged, false);
  assert.equal(persisted.watchdog.turnsSinceStallNudge, 0);
  assert.equal(persisted.watchdog.effTokensSinceStallNudge, 0);
  assert.equal(persisted.watchdog.readOnlyStreak, 0);
  assert.equal(persisted.watchdog.readOnlyNudged, false);
  assert.equal(persisted.loopGuard.consecutiveWaitOnly, 0);
  assert.equal(persisted.loopGuard.consecutiveBashPollOnly, 0);
  assert(Array.isArray(persisted.watchdog.seenTargets) && persisted.watchdog.seenTargets.length > 0, "cross-resume seenTargets preserved");
});

test("reviewed work without a plan accepts supplements, a pending gate still blocks delivery before any charge", async () => {
  const { store, employee, id, session } = await employeeFixture();
  let calls = 0;
  const deliveryReview = new DeliveryReview(store, session, new AbortController().signal, async input => {
    calls++;
    assert.match(JSON.parse(input).supplement, /历史订单/);
    return JSON.stringify({ passed: true, basis: "receipts", refs: ["main#1"], missing: [] });
  }, new Redactor());
  const complete = () => employee.execute(id,
    { action: "complete", text: "查阅结果", summary: "已核实历史订单", deliverableRef: [] },
    undefined, undefined, [], undefined, { deliveryReview });
  try {
    await employee.update(s => {
      const task = employee.task(s, id);
      task.revision = 2;
      task.answer = "一并核实历史订单";
      task.hadRecovery = true;
      task.plan = [{ content: "等待确认", status: "pending", gate: "user_confirm" }];
      task.planRevision = 2;
    });
    await assert.rejects(complete(), /settled plan/);
    assert.equal(calls, 0);
    await employee.update(s => {
      const task = employee.task(s, id);
      delete task.plan;
      delete task.planRevision;
    });
    await store.append(session.id, { role: "tool", name: "read", text: "历史订单" });
    const res = await complete();
    assert.equal(res.value.ok, true);
    assert.equal(calls, 1);
    assert.equal(res.stop, true);
    assert.deepEqual(res.value.review.refs, ["main#1"]);
    assert.equal(employee.task(await employee.state(), id).completion, "查阅结果");
  } finally { await store.close(); }
});

test("reviewed delivery uses the authenticated scope change even after a nudge and a late interrupted result", async () => {
  const { store, employee, id, session } = await employeeFixture();
  try {
    const stage = await store.phaseStage(session, "browser_agent", "computer", "p/vision", 1);
    await store.append(session.id, { role: "assistant", text: "开始核查" });
    const quote = "只查订单，取消海外核查";
    const answer = "\n用户补充：" + quote;
    await store.append(session.id, { role: "user", text: quote, taskInput: { answer } });
    await store.append(session.id, { role: "user", text: "interrupted", phaseWork: {
      id: "w1", stage: stage.id, coverage: true, readOnly: false, scope: "海外",
      phase: { name: "browser_agent", seq: 1 },
    } });
    await recordPhaseInBrief(store, session.id, {
      taskId: id, phaseSession: stage.id, role: "browser_agent", seq: 1,
      status: "blocked", task: "海外", result: "超时", verificationStatus: "unverified",
    });
    const proof = await store.append(session.id, { role: "tool", name: "read", text: "订单列表已核对" });
    await employee.update(s => Object.assign(employee.task(s, id), {
      revision: 1, lastSupplement: quote, answer: answer + "\n请提交已保存的正文",
    }));
    const deliveryReview = new DeliveryReview(store, session, new AbortController().signal, async input => {
      const request = JSON.parse(input);
      assert.equal(request.latestInstruction, quote);
      assert.deepEqual(request.scopeReview.map((g: any) => g.id), ["w1"]);
      return JSON.stringify({ passed: true, basis: "receipts", refs: ["main#" + proof.seq],
        excluded: [{ id: "w1", quote }], missing: [] });
    }, new Redactor());
    const result = await employee.execute(id, { action: "complete", text: "订单已核查", summary: "订单已核查", deliverableRef: [] },
      undefined, undefined, [], undefined, { deliveryReview });
    assert.equal(result.value.ok, true, JSON.stringify(result.value));
    assert.equal(result.value.deliveryQuality, "full");
    assert.deepEqual(result.value.review.excluded, [{ id: "w1", quote }]);
    assert.equal((await loadTaskBrief(store, session.id)).phases[0].status, "blocked");
  } finally { await store.close(); }
});

test("a coordinated task cannot turn a delivery error into an empty partial approval", async () => {
  const { store, employee, id, session } = await employeeFixture();
  try {
    session.asyncCoordinator = true;
    const deliveryReview = new DeliveryReview(store, session, new AbortController().signal, async () => {
      assert.fail("asking does not run a delivery review");
    }, new Redactor());
    await employee.execute(id, { action: "progress", text: "核查完成", plan: [{ content: "核查", status: "completed" }] });
    const help = (options: object[]) => employee.execute(id, { action: "help", text: "按当前成果收尾？",
      assist: { kind: "choice", options } }, undefined, undefined, [], undefined, { deliveryReview });
    const settle = { label: "按当前成果收尾交付", partialDelivery: true };
    const result = await help([settle, { label: "先挂起" }]);
    assert.equal(result.value.code, "partial_scope_missing");
    assert.equal(result.stop, false);
    const task = (await employee.findTask(id))!;
    assert.equal(task.status, "running");
    assert.equal(task.waitingAssist, undefined);
    assert(!task.approvedPartial);
    assert.equal((await help([{ label: "中文" }, { label: "英文" }])).stop, true);
    assert.equal((await employee.findTask(id))?.status, "waiting");
  } finally { await store.close(); }
});

test("partial delivery shows the draft, reuses explicit consent, and never asks twice about a subset", async () => {
  const { store, employee, id, session } = await employeeFixture();
  try {
    const report = "## 当前报告\n\n" + "订单已核对，海外及附录暂未核实。".repeat(26);
    const body = await store.append(session.id, { role: "assistant", model: "p/test", text: report });
    await store.append(session.id, { role: "tool", name: "read", text: "internal" });
    const plan = ["订单", "海外", "附录"].map((content, i) => ({ content, status: i ? "cancelled" : "completed" }));
    await employee.execute(id, { action: "progress", text: "部分", plan });
    const ask = (waiveSteps: string[]) => employee.execute(id, { action: "help", text: "接受现有结果？", assist: {
      kind: "choice", options: [{ label: "接受", value: "partial_delivery", partialDelivery: true, waiveSteps }],
    } });
    await ask(["海外", "附录"]);
    assert.deepEqual((await employee.taskDetail(id, { stepSummaries: true }))?.partialReport, { text: report, refs: [body.seq] });
    assert.equal((await employee.findTask(id))?.partialReport, undefined);
    employee.busy.delete(id);
    await employee.control({ action: "answer", id, text: "partial_delivery" });
    await employee.update(s => { employee.task(s, id).status = "running"; });
    employee.busy.set(id, { computer: false, session: session.id });
    const second = await ask(["海外"]);
    assert.equal(second.value.code, "partial_already_approved");
    assert.equal(second.stop, false);
    assert.equal((await employee.findTask(id))?.status, "running");
    assert.equal((await employee.taskDetail(id))?.partialReport, undefined);
    const result = await employee.execute(id, { action: "complete", text: "附录已核实，海外未核查",
      summary: "订单已核查", deliverableRef: [body.seq], outlineReview: [
        { requirement: "海外", status: "unmet", evidence: "用户接受未覆盖" },
        { requirement: "附录", status: "not_applicable", evidence: "本轮无附录" },
      ] });
    assert.equal(result.value.deliveryQuality, "partial", JSON.stringify(result.value));
    assert.equal((await employee.findTask(id))?.deliverable, report);
  } finally { await store.close(); }
});

test("approval preview uses cited short report only, and is unavailable after rejection", async () => {
  const { store, employee, id, session } = await employeeFixture();
  try {
    const body = await store.append(session.id, { role: "assistant", model: "p/test", text: "短报告" });
    await employee.execute(id, { action: "progress", text: "部分", plan: [{ content: "附录", status: "cancelled" }] });
    const r = await employee.execute(id, { action: "complete", text: "已核对", deliverableRef: [body.seq],
      outlineReview: [{ requirement: "附录", status: "unmet", evidence: "未完成" }] });
    assert.equal(r.value.status, "approval");
    assert.deepEqual((await employee.taskDetail(id))?.partialReport, { text: "短报告", refs: [body.seq] });
    employee.busy.delete(id);
    await employee.control({ action: "approve", id, approved: false });
    assert.equal((await employee.taskDetail(id))?.partialReport, undefined);
  } finally { await store.close(); }
});

test("accepted partial choice binds the exact displayed phase and still requires proof for remaining work", async () => {
  const { store, employee, id, session } = await employeeFixture();
  try {
    const stage = await store.phaseStage(session, "browser_agent", "computer", "p/vision", 1);
    const body = await store.append(session.id, { role: "assistant", model: "p/test", text: "核查订单，海外未覆盖。" });
    await store.append(session.id, { role: "user", text: "阻塞", phaseWork: {
      id: "w1", stage: stage.id, coverage: true, readOnly: false, scope: "海外",
      phase: { name: "browser_agent", seq: 1 },
    } });
    await recordPhaseInBrief(store, session.id, { taskId: id, phaseSession: stage.id, role: "browser_agent", seq: 1,
      status: "blocked", task: "海外核查", result: "页面不可用", verificationStatus: "unverified" });
    const proof = await store.append(session.id, { role: "tool", name: "read", text: "订单列表" });
    const waive = "[阶段审计 · browser_agent " + stage.id + "] 海外取证失败";
    await employee.execute(id, { action: "help", text: "接受正文 #" + body.seq + " 吗？", assist: { kind: "choice",
      options: [{ label: "部分交付", value: "partial_delivery", partialDelivery: true, waiveSteps: [waive] }] } });
    const shown = await employee.taskDetail(id);
    assert.match(shown!.waiting, /海外核查（网页核查：执行受阻/);
    assert(!shown!.waiting.includes("[阶段审计"), shown!.waiting);
    assert(shown!.waitingAssist?.options?.[0]?.waiveSteps?.[0]?.includes("status=blocked"));
    assert.equal(shown?.partialReport.text, body.text);
    employee.busy.delete(id);
    await employee.control({ action: "answer", id, text: "partial_delivery" });
    await employee.update(s => { employee.task(s, id).status = "running"; });
    employee.busy.set(id, { computer: false, session: session.id });
    const deliveryReview = new DeliveryReview(store, session, new AbortController().signal, async input => {
      assert.deepEqual(JSON.parse(input).proposal.waivedStages, [stage.id]);
      return JSON.stringify({ passed: true, basis: "receipts", refs: ["main#" + proof.seq], missing: [] });
    }, new Redactor());
    const result = await employee.execute(id, { action: "complete", text: "已核对订单，海外未覆盖",
      summary: "已核对订单", deliverableRef: [body.seq] }, undefined, undefined, [], undefined, { deliveryReview });
    assert.equal(result.value.deliveryQuality, "partial", JSON.stringify(result.value));
  } finally { await store.close(); }
});
