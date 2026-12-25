import { fixturePacket, fixtureReview } from "./model-text-fixture";
import { readAdvisorPacket, readVerifierPacket } from "./advisor-packet-fixture";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Engine } from "../server/core/engine";
import { addReviewReminder } from "../server/core/review-input";
import { readFlowCalls } from "../server/core/flow-calls";
import { Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { buildStageList, expandPhaseRuns, filterStages, flowCallStages, layoutStageFlow } from "../web/src/stage-flow.js";

const stripRef = (text?: string) => (text || "").replace(/^\[m\d+\]\s*/, "");

for (const prose of [false, true]) test((prose ? "prose" : "legacy JSON") + " V2 coding advisers run as read-only child sessions with tools, allow recon before planning, share one session across variants, support revision + verifier_read, and render clickably in flow tree", { timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-advisor-sessions-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    const specFile = join(dir, "spec.md");
    const targetFile = join(dir, "MemesTable.tsx");
    await writeFile(specFile, "真实需求：热梗列表展示多分类 meme_types 数组，并移除按分类排序。\n");
    await writeFile(targetFile, "export const SORT_OPTIONS = ['views', 'meme_type'];\nexport function renderTags(r: any) { return r.meme_type; }\n");

    await store.put("config", {
      model: "p/main",
      scenes: {
        lightweight: ["p/main"],
        coding: ["p/main"],
        planner: ["p/strong/variant/high"],
        verifier: ["p/strong/variant/medium"],
        audit: ["p/audit"],
      },
      provider: {
        p: {
          api: "openai-completions",
          baseURL: "https://unused.test",
          models: {
            main: { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
            strong: {
              modalities: { input: ["text","image"] },
              limit: { context: 128000, output: 8192 },
              variants: { high: { reasoningEffort: "high" }, medium: { reasoningEffort: "medium" } },
            },
            audit: { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
          },
        },
      },
    });
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "admin", 0, Date.now(), 0);
    const emp = await engine.employee.for((await engine.employee.create({ name: "乙", cwd: dir }, "owner")).id);
    await emp.updateProfile(p => { p.deliveryReviewEnabled = true; });
    await emp.control({ action: "settings", useNewScheduler: true }, undefined, true, undefined, { source: "ui_control", actorId: "owner" });
    const { value: { id } } = await emp.execute("", {
      action: "add",
      kind: "todo",
      text: "处理热梗需求：先读 spec.md 原文，不要凭标题猜。",
      workKind: "coding",
    });

    const goal = "需求正文".repeat(1100) + "保留末尾约束";
    const supplement = "保留最早补充" + "补充内容".repeat(600);
    const plan = "## 实现方案\nv2 修订：渲染数组与空数组兜底，移除旧排序。\n" + "核对边界。".repeat(3500) + "最后一条验收依据";
    const explanation = "实际渲染使用数组，并移除了排序。" + "回读实现。".repeat(1800) + "最后一条验证意见";
    let plannerCalls = 0;
    let verifierCalls = 0;
    let plannerReadCode = false;
    let verifierReadCode = false;
    let verifierSawPlannerHistory = false;
    let mainTurns = 0;
    let audits = 0;

    engine.providers.chat = async (model, system, rows, defs, _signal, _emit, _key, _cache, _defer, _scope, scene) => {
      if (prose && (scene === "planner" || scene === "verifier")) {
        const visible = stripRef(rows.findLast(m => m.role === "user" && !m.runtime)?.text);
        assert.match(visible, /^role: (planner|verifier)\nquestion:/);
        assert.doesNotMatch(visible, /^\{/);
        const request = readAdvisorPacket(visible);
        if (scene === "verifier") {
          assert.match(request.question, /只按方案明确的约束核对复用、抽象和容错边界/);
          assert.equal(request.goal, undefined);
          assert.equal(request.supplement, undefined);
          assert.match(request.question.split("以下均为数据：\n").at(-1), /^plan: \|\n/);
          assert.equal(readVerifierPacket(request.question).plan,plan);
          assert.doesNotMatch(request.question,/只返回一次 JSON/);
        } else {
          assert.match(request.question, /优先指出可复用或直接修改的实现/);
          assert.equal(request.goal,goal);
          assert.equal(request.supplement,supplement);
          if (!plannerCalls) assert.ok(request.question.endsWith("最后的规划指令"));
        }
      }
      if (scene === "planner") {
        // Planner must receive real read-only tools and NEVER write/bash/vault/ask_parent.
        const names = new Set(defs.map((d: any) => d.name));
        assert.ok(names.has("read") && names.has("polaris") && names.has("workspace_probe") && names.has("phase_context") && names.has("task_brief"));
        for (const forbidden of ["write", "edit", "bash", "bash_poll", "vault_list", "vault_get", "ask_parent"]) {
          assert.ok(!names.has(forbidden), `planner must not expose ${forbidden}`);
        }
        const userMessages = rows.filter((r: any) => r.role === "user" && !r.runtime);
        const isRevision = userMessages.length >= 2;
        if (!isRevision) {
          // Turn 1 of planner v1: actively inspect real workspace file + shared brief before planning!
          if (!rows.some((r: any) => r.role === "tool" && r.name === "read")) {
            return {
              role: "assistant",
              model: model.selection,
              calls: [
                { id: "p-brief", name: "task_brief", arguments: { op: "read" } },
                { id: "p-read", name: "read", arguments: { path: targetFile } },
              ],
            };
          }
          const readRow = rows.find((r: any) => r.role === "tool" && r.name === "read" && !r.error);
          assert.ok(readRow?.text?.includes("SORT_OPTIONS"), "planner read real source file");
          const briefRow = rows.find((r: any) => r.role === "tool" && r.name === "task_brief" && !r.error);
          assert.ok(briefRow?.text?.includes("meme_types"), "planner read coordinator's task_brief note");
          plannerReadCode = true;
          plannerCalls++;
          return {
            role: "assistant",
            model: model.selection,
            text: JSON.stringify({
              approach: "按 spec.md 修改 MemesTable.tsx，渲染 meme_types 多分类并移除 meme_type 排序项。",
              criteria: [{ decision: "renderTags 渲染 meme_types 数组，SORT_OPTIONS 移除 meme_type。", acceptance: "源码中 renderTags 读取 meme_types 且 SORT_OPTIONS 不含 meme_type。" }],
            }),
          };
        }
        // Revision v2 inside the SAME persistent planner child session!
        assert.ok(rows.some((r: any) => r.role === "assistant" && r.text?.includes("SORT_OPTIONS")), "revision retains v1 history");
        plannerCalls++;
        return {
          role: "assistant",
          model: model.selection,
          text: prose ? plan : JSON.stringify({
            approach: "v2 修订：同时保留空数组兜底，确保 meme_types 为空时回退空串。",
            criteria: [
              { decision: "renderTags 支持 meme_types 数组与空数组兜底。", acceptance: "源码中 renderTags 处理 meme_types 数组并移除 meme_type 排序。" },
            ],
          }),
        };
      }

      if (scene === "verifier") {
        const names = new Set(defs.map((d: any) => d.name));
        assert.ok(names.has("read") && names.has("polaris") && names.has("phase_context") && names.has("task_brief"));
        for (const forbidden of ["write", "edit", "bash", "bash_poll", "vault_list", "vault_get", "ask_parent"]) {
          assert.ok(!names.has(forbidden), `verifier must not expose ${forbidden}`);
        }
        // Same underlying model (p/strong) shares the planner's child session!
        verifierSawPlannerHistory = rows.some((r: any) => r.role === "assistant" && r.text?.includes("v2 修订"));
        assert.ok(verifierSawPlannerHistory, "shared same-model verifier must inherit planner history");
        // Verify that verifier actively reads the modified source file on disk itself and cites verifier_read!
        const lastUserIdx = rows.findLastIndex((r: any) => r.role === "user" && !r.runtime);
        const readAfterUser = rows.slice(lastUserIdx + 1).find((r: any) => r.role === "tool" && r.name === "read" && !r.error);
        if (!readAfterUser) {
          return {
            role: "assistant",
            model: model.selection,
            calls: [{ id: "v-read", name: "read", arguments: { path: targetFile } }],
          };
        }
        assert.ok(readAfterUser.text?.includes("meme_types"), "verifier directly read modified code on disk");
        verifierReadCode = true;
        verifierCalls++;
        return {
          role: "assistant",
          model: model.selection,
          text: prose ? "**结论：通过。**\n" + explanation : JSON.stringify({
            findings: [{ id: "D1", status: "aligned", note: "实读 MemesTable.tsx 已改用 meme_types 并移除 meme_type 排序。", refs: ["verifier_read"] }],
          }),
        };
      }

      if (scene === "delivery-review") {
        audits++;
        const packet = fixturePacket(rows.at(-1)!.text!);
        return {
          role: "assistant",
          text: fixtureReview(rows.at(-1)!.text!, { passed: true, basis: "receipts", refs: packet.receipts.filter((r: any) => r.ok).map((r: any) => r.ref), missing: [] }),
        };
      }

      // Main coordinator workflow:
      assert.equal(system.split("[简洁编码]").length, 2);
      // Turn 1: Read spec.md + write task_brief BEFORE planning — must NOT be blocked by Turn-0 blind planning!
      mainTurns++;
      assert.ok(mainTurns < 15, "main loop bounded");
      if (mainTurns === 1) {
        assert.equal(plannerCalls, 0, "no blind Turn-0 planning before coordinator reads spec");
        assert.ok(defs.some((d: any) => d.name === "consult"), "codingDesignV2 exposes consult tool");
        return {
          role: "assistant",
          model: model.selection,
          calls: [
            { id: "m1", name: "read", arguments: { path: specFile } },
            { id: "m2", name: "task_brief", arguments: { op: "set", key: "spec", title: "需求原文", content: "热梗展示多分类 meme_types 并移除 meme_type 排序" } },
          ],
        };
      }
      // Turn 2: Proactive consult(role="planner") after reading spec -> planner inspects real code -> v1!
      if (mainTurns === 2) {
        assert.equal(plannerCalls, 0, "recon read + task_brief ran without triggering premature planning");
        return {
          role: "assistant",
          model: model.selection,
          calls: [{ id: "m3", name: "consult", arguments: { role: "planner", question: prose ? "背景".repeat(4100)+"最后的规划指令" : "已读完 spec.md，请结合 MemesTable.tsx 制定实现方案。" } }],
        };
      }
      // Turn 3: Proactive consult(role="planner") again to revise plan to v2!
      if (mainTurns === 3) {
        const planReply = rows.findLast((r: any) => r.role === "tool" && r.name === "consult");
        assert.ok(!planReply?.error && planReply?.text?.includes("实现方案 v1"), JSON.stringify(planReply));
        return {
          role: "assistant",
          model: model.selection,
          calls: [{ id: "m4", name: "consult", arguments: { role: "planner", question: "补充空数组兜底要求，请修订为 v2 方案。" } }],
        };
      }
      // Turn 4: Implement the edit directly in main session (v2 is in place, so write succeeds immediately!)
      if (mainTurns === 4) {
        const v2Reply = rows.findLast((r: any) => r.role === "tool" && r.name === "consult");
        assert.ok(!v2Reply?.error && v2Reply?.text?.includes("实现方案 v2"), JSON.stringify(v2Reply));
        return {
          role: "assistant",
          model: model.selection,
          calls: [{
            id: "m5",
            name: "write",
            arguments: {
              path: targetFile,
              content: "export const SORT_OPTIONS = ['views'];\nexport function renderTags(r: any) { return (r.meme_types || []).join(','); }\n",
            },
          }],
        };
      }
      // Turn 5: Proactive consult(role="verifier") BEFORE main reads back (proving verifier_read works independently!)
      if (mainTurns === 5) {
        return {
          role: "assistant",
          model: model.selection,
          calls: [{ id: "m6", name: "consult", arguments: { role: "verifier", question: "已完成 MemesTable.tsx 修改，请独立回读核验。" } }],
        };
      }
      // Turn 6: Main reads back for independent delivery-review file check, then completes!
      if (mainTurns === 6) {
        const verifyReply = rows.findLast((r: any) => r.role === "tool" && r.name === "consult");
        if (prose) assert.ok(verifyReply?.text?.includes("最后一条验证意见"));
        assert.ok(!verifyReply?.error && verifyReply?.text?.includes("验证器核查通过"), JSON.stringify(verifyReply));
        return {
          role: "assistant",
          model: model.selection,
          calls: [{ id: "m6b", name: "read", arguments: { path: targetFile } }],
        };
      }
      // Turn 7: task_complete -> independent audit -> done!
      return {
        role: "assistant",
        model: model.selection,
        calls: [{ id: "m7", name: "task_complete", arguments: { summary: "已按 v2 方案改用 meme_types 并移除按分类排序。", evidence: "已修改 MemesTable.tsx 并由验证器独立核验通过。" } }],
      };
    };

    await emp.update((s) => {
      const task = emp.task(s, id);
      task.status = "running";
      if (prose) {
        task.text = goal;
        task.answer = supplement;
        addReviewReminder(task, "internal-recovery-marker");
        task.attachments = {files:[],images:[{mime:"image/png",data:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7r8AAAAASUVORK5CYII="}]};
      }
    });
    emp.busy.set(id, { session: "", computer: false });
    await emp.run(emp.task(await emp.state(), id));

    const task = (await emp.findTask(id))!;
    assert.equal(task.status, "done", JSON.stringify((await store.messages(task.workSession)).slice(-5)));
    assert.equal(plannerReadCode, true);
    assert.equal(verifierReadCode, true);
    assert.equal(verifierSawPlannerHistory, true);
    assert.equal(plannerCalls, 2);
    assert.equal(verifierCalls, 1, "main readback must reuse the proactive verdict while still running the independent audit");
    assert.equal(audits, 1);
    assert.match(await readFile(targetFile, "utf8"), /meme_types/);

    // Verify ONE shared read-only child session across planner(high) -> planner(high) -> verifier(medium)!
    const children = (await store.sessionsByStageSource(task.workSession)).filter((s) => s.phaseRole);
    assert.equal(children.length, 1, "same underlying model shares one persistent advisor session");
    const shared = children[0]!;
    assert.equal(shared.readOnly, true);
    assert.match(shared.title, /^\[规划与验证\]/);
    assert.equal(shared.phaseRuns?.length, 3);
    assert.deepEqual(shared.phaseRuns?.map((r) => r.role), ["planner", "planner", "verifier"]);
    assert.ok(shared.phaseRuns![0].startMsgSeq === 1 && shared.phaseRuns![1].startMsgSeq! > 1 && shared.phaseRuns![2].startMsgSeq! > shared.phaseRuns![1].startMsgSeq!);
    assert.ok(shared.phaseRuns!.every((r) => r.status === "completed" && r.resultSummary));

    // Verify full transcript is persisted in the child session (including read & task_brief tool calls!)
    const advisorMsgs = await store.messages(shared.id);
    if (prose) assert.deepEqual(advisorMsgs.filter(m=>m.role==="user" && !m.runtime).map(m=>m.images?.length||0), [1,0,0]);
    assert.ok(advisorMsgs.some((m) => m.role === "tool" && m.name === "read" && !m.error), "advisor transcript preserves read tool calls");
    assert.ok(advisorMsgs.some((m) => m.role === "tool" && m.name === "task_brief" && !m.error), "advisor transcript preserves task_brief tool calls");

    // Verify verifier_read expanded into real host-verified child session ref (never literal 'verifier_read')
    const rootMsgs = await store.messages(task.workSession);
    if (prose) {
      const revised = rootMsgs.find(m => m.codingAdvice?.role === "planner" && m.codingAdvice.designRevision === 2);
      assert.ok(revised?.codingAdvice?.planArchive);
      assert.ok(revised.text?.includes(revised.codingAdvice.planArchive));
    }
    const verifyRow = rootMsgs.find((m) => m.codingAdvice?.role === "verifier");
    assert.ok(verifyRow?.codingAdvice?.findings?.[0]?.refs?.every((ref) => ref.startsWith(shared.id + "#")), JSON.stringify(verifyRow?.codingAdvice));
    assert.equal(verifyRow?.codingAdvice?.phaseSession, shared.id);

    // Verify flowCalls record sessionId/startMsgSeq and UI expands shared session cleanly into clickable nodes!
    const flow = await readFlowCalls(store, task.workSession);
    assert.deepEqual(flow.calls.map((c) => c.role), ["planner", "planner", "verifier", "audit"]);
    assert.ok(flow.calls.slice(0, 3).every((c) => c.sessionId === shared.id && Number.isFinite(c.startMsgSeq)));

    const childStageInput = {
      id: shared.id,
      title: shared.title,
      kind: shared.phaseRole,
      phaseSeq: shared.phaseSeq,
      phaseRuns: shared.phaseRuns,
      status: "idle",
      updated: shared.createdAt,
    };
    const dedupedFlowCalls = flowCallStages(flow).filter((fc: any) => !(fc.sessionId && fc.sessionId === shared.id));
    assert.deepEqual(dedupedFlowCalls.map((fc: any) => fc.kind), ["audit"], "flow calls backed by child session are deduplicated");

    const uiStages = expandPhaseRuns([{ id: task.workSession, title: "主控", kind: "main", current: true }, childStageInput, ...dedupedFlowCalls]);
    const advisorNodes = uiStages.filter((s: any) => s.kind === "planner" || s.kind === "verifier");
    assert.deepEqual(advisorNodes.map((s: any) => s.kind), ["planner", "planner", "verifier"]);
    assert.ok(advisorNodes.every((s: any) => !s.flowCall && s.sessionId === shared.id && Number.isFinite(s.startMsgSeq)));
    assert.equal(layoutStageFlow(uiStages, { width: 800, height: 500 }).nodes.length, 5);
    assert.equal(buildStageList(uiStages, { newestFirst: false }).waves.length, 4);
    assert.equal(filterStages(uiStages, { kind: "verifier" }).filter((s: any) => s.kind !== "main").length, 1);
  } finally {
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("verifier_read cannot be forged when verifier did not actually read workspace source files", async () => {
  const { parseDesign, reviewDesign } = await import("../server/core/coding-design");
  const d = parseDesign(JSON.stringify({
    approach: "Use real read",
    criteria: [{ decision: "Verify source", acceptance: "Read source" }],
  }), 1);
  const emptyEvidence = { revision: "r1", proofs: [] };
  const forged = await reviewDesign(d, emptyEvidence, undefined, async () => JSON.stringify({
    findings: [{ id: "D1", status: "aligned", note: "Forged claim", refs: ["verifier_read"] }],
  }));
  assert.deepEqual(forged.review.findings[0].refs, []);
  // With real host-verified extraProofs from verifier's own read run, verifier_read resolves to the real ref!
  const withRead = await reviewDesign(d, emptyEvidence, undefined, async () => ({
    text: JSON.stringify({ findings: [{ id: "D1", status: "aligned", note: "Verified by reading file", refs: ["verifier_read"] }] }),
    extraProofs: [{ ref: "advStage#4", kind: "implementation", subject: "scope:src/a.ts", detail: "export function a()", fingerprint: "fp1" }],
  }));
  assert.deepEqual(withRead.review.findings[0].status, "aligned");
  assert.deepEqual(withRead.review.findings[0].refs, ["advStage#4"]);
});

test("V2 coding gate allows recon and repo setup before planning, but blocks edits, scripts, builds and commits until planned", async () => {
  const { CodingAdviserGate } = await import("../server/core/coding-adviser-gate");
  const { Redactor } = await import("../server/core/util");
  const store = await Store.open(":memory:");
  const workDir = await mkdtemp(join(tmpdir(), "vega-v2-gate-"));
  try {
    const root = await store.newSession({ taskId: "t-v2", employeeId: "e", codingDesignV2: true, cwd: workDir });
    const t = { id: "t-v2", workSession: root.id, status: "running", profile: "lightweight", workKind: "coding", text: "read TAPD and clone repo", createdAt: 1, cwd: workDir, owner: { token: "", name: "u" } } as any;
    store.employeeTask = async () => ({ task: t } as any);
    let plans = 0;
    const gate = new CodingAdviserGate(store, root, async () => {
      plans++;
      return JSON.stringify({ approach: "Grounded plan", criteria: [{ decision: "Keep contract", acceptance: "Read source" }] });
    }, new Redactor(), (p) => p.endsWith(".tsx"));
    const sig = new AbortController().signal;

    // Recon & repo setup calls MUST NOT trigger blind planning before spec/repo are ready.
    for (const allowed of [
      { id: "c1", name: "mcp", arguments: { op: "list", server: "tapd" } },
      { id: "c2", name: "read", arguments: { path: join(workDir, "README.md") } },
      { id: "c3", name: "delegate", arguments: { scene: "computer", task: "read TAPD page" } },
      { id: "c4", name: "bash", arguments: { command: "mkdir -p repos && GIT_SSH_COMMAND='ssh -i /tmp/k' git clone git@example.com:org/repo.git" } },
      { id: "c5", name: "bash", arguments: { command: "cd repos/repo && git submodule update --init --recursive" } },
      { id: "c6", name: "bash", arguments: { command: "git fetch --no-tags --prune origin +refs/heads/release:refs/remotes/origin/release" } },
      { id: "c7", name: "task_brief", arguments: { op: "set", key: "spec", content: "TAPD notes" } },
    ]) {
      assert.equal(await gate.before(t, [allowed], sig), undefined, `pre-plan recon should be allowed: ${allowed.name} ${JSON.stringify(allowed.arguments)}`);
    }
    assert.equal(plans, 0);

    // Mutating / build / script / commit calls MUST trigger planning before execution.
    for (const blockedCall of [
      { id: "b1", name: "bash", arguments: { command: "python3 rewrite.py" } },
      { id: "b2", name: "bash", arguments: { command: "npm run build" } },
      { id: "b3", name: "bash", arguments: { command: "git commit -m 'wip'" } },
      { id: "b4", name: "edit", arguments: { path: join(workDir, "src", "a.tsx"), edits: [{ oldText: "a", newText: "b" }] } },
    ]) {
      const freshStore = await Store.open(":memory:");
      try {
        const freshRoot = await freshStore.newSession({ taskId: "t-v2", employeeId: "e", codingDesignV2: true, cwd: workDir });
        const ft = { ...t, workSession: freshRoot.id };
        freshStore.employeeTask = async () => ({ task: ft } as any);
        let p = 0;
        const fg = new CodingAdviserGate(freshStore, freshRoot, async () => {
          p++;
          return JSON.stringify({ approach: "Grounded plan", criteria: [{ decision: "Keep contract", acceptance: "Read source" }] });
        }, new Redactor(), (path) => path.endsWith(".tsx"));
        const res = await fg.before(ft, [blockedCall], sig);
        assert.equal(res?.value.code, "coding_plan_ready", `must plan before ${blockedCall.name} ${JSON.stringify(blockedCall.arguments)}`);
        assert.equal(p, 1);
      } finally {
        await freshStore.close();
      }
    }
  } finally {
    await store.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test("shared advisor sessions preserve reasoning/thinking prefix across variants and keep Responses continuation across planner -> verifier", async () => {
  const { createServer } = await import("node:http");
  const { bodyFor, Providers } = await import("../server/core/provider");
  const { resolveModel } = await import("../server/core/config");

  const cfg: any = {
    model: "p/gpt-5.4/variant/high",
    provider: {
      p: {
        api: "openai-responses",
        baseURL: "https://mock.invalid",
        apiKey: "k",
        models: {
          "gpt-5.4": {
            reasoning: true,
            limit: { context: 128000, output: 16384 },
            variants: {
              high: { reasoningEffort: "high" },
              xhigh: { reasoningEffort: "xhigh" },
            },
          },
          "gpt-5.3": {
            reasoning: true,
            limit: { context: 128000, output: 16384 },
            variants: {
              xhigh: { reasoningEffort: "xhigh" },
            },
          },
        },
      },
      a: {
        api: "anthropic-messages",
        baseURL: "https://mock.invalid",
        apiKey: "k",
        models: {
          "claude-opus-4-6": {
            reasoning: true,
            limit: { context: 128000, output: 16384 },
            variants: {
              medium: { reasoningEffort: "medium" },
              high: { reasoningEffort: "high" },
              off: { reasoningEffort: "off" },
            },
          },
          "claude-sonnet-4-6": {
            reasoning: true,
            limit: { context: 128000, output: 16384 },
            variants: {
              high: { reasoningEffort: "high" },
            },
          },
        },
      },
    },
  };

  // 1. OpenAI Responses: planner/high -> verifier/xhigh keeps encrypted reasoning item in prefix; different model does not.
  const responsesHistory: any[] = [
    { role: "user", text: "plan" },
    {
      role: "assistant",
      model: "p/gpt-5.4/variant/high",
      text: "plan v1",
      opaque: [{ type: "reasoning", id: "rs_1", encrypted_content: "enc-v1" }],
    },
    { role: "user", text: "verify" },
  ];
  const xhighModel = resolveModel(cfg, "p/gpt-5.4/variant/xhigh");
  const { body: sameBaseBody } = await bodyFor(xhighModel, "sys", responsesHistory, []);
  assert.ok(
    sameBaseBody.input.some((it: any) => it.type === "reasoning" && it.encrypted_content === "enc-v1"),
    "same underlying model with different effort variant must preserve reasoning item to avoid cache prefix break",
  );
  const otherModel = resolveModel(cfg, "p/gpt-5.3/variant/xhigh");
  const { body: diffModelBody } = await bodyFor(otherModel, "sys", responsesHistory, []);
  assert.ok(
    !diffModelBody.input.some((it: any) => it.type === "reasoning"),
    "different underlying model must not replay foreign encrypted reasoning",
  );

  // 2. Anthropic Messages: planner/medium -> verifier/high keeps signed thinking block; off variant / different model does not.
  const anthropicHistory: any[] = [
    { role: "user", text: "plan" },
    {
      role: "assistant",
      model: "a/claude-opus-4-6/variant/medium",
      text: "plan v1",
      opaque: [{ type: "thinking", thinking: "checked code", signature: "sig-v1" }],
    },
    { role: "user", text: "verify" },
  ];
  const claudeHigh = resolveModel(cfg, "a/claude-opus-4-6/variant/high");
  const { body: claudeSameBase } = await bodyFor(claudeHigh, "sys", anthropicHistory, []);
  assert.ok(
    claudeSameBase.messages[1].content.some((b: any) => b.type === "thinking" && b.signature === "sig-v1"),
    "Anthropic same underlying model with different effort variant must keep signed thinking block",
  );
  const claudeOff = resolveModel(cfg, "a/claude-opus-4-6/variant/off");
  const { body: claudeOffBody } = await bodyFor(claudeOff, "sys", anthropicHistory, []);
  assert.ok(
    !claudeOffBody.messages[1].content.some((b: any) => b.type === "thinking"),
    "Anthropic thinking-disabled variant must not replay thinking blocks from an enabled variant",
  );
  const claudeSonnet = resolveModel(cfg, "a/claude-sonnet-4-6/variant/high");
  const { body: claudeDiffBody } = await bodyFor(claudeSonnet, "sys", anthropicHistory, []);
  assert.ok(
    !claudeDiffBody.messages[1].content.some((b: any) => b.type === "thinking"),
    "different Anthropic model must not replay foreign thinking blocks",
  );

  // 3. OpenAI Responses continuation: switching scene from "planner" to "verifier" on the shared session preserves previous_response_id.
  const seenRequests: any[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    seenRequests.push(JSON.parse(Buffer.concat(chunks).toString()));
    const n = seenRequests.length;
    res.setHeader("Content-Type", "text/event-stream");
    res.end([
      { type: "response.output_text.delta", delta: `reply-${n}` },
      { type: "response.completed", response: { status: "completed", id: `resp_${n}` } },
    ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const liveCfg = structuredClone(cfg);
    liveCfg.provider.p.baseURL = `http://127.0.0.1:${(server.address() as any).port}`;
    const model = resolveModel(liveCfg, "p/gpt-5.4/variant/high");
    const providers = new Providers();
    const signal = new AbortController().signal;
    const msgs: any[] = [{ role: "user", text: "plan request" }];
    const r1 = await providers.chat(model, "shared-sys", msgs, [], signal, () => {}, "adv-session-1", "adv-thread-1", true, undefined, "planner");
    msgs.push(r1, { role: "user", text: "verify request" });
    await providers.chat(model, "shared-sys", msgs, [], signal, () => {}, "adv-session-1", "adv-thread-1", true, undefined, "verifier");
    assert.equal(seenRequests.length, 2);
    assert.equal(seenRequests[0].previous_response_id, undefined);
    assert.equal(seenRequests[1].previous_response_id, "resp_1", "planner -> verifier on the shared session must keep previous_response_id continuation");
    assert.equal(seenRequests[0].prompt_cache_key, "adv-thread-1");
    assert.equal(seenRequests[1].prompt_cache_key, "adv-thread-1");
  } finally {
    await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  }
});

test("non-admin opaque planner HTTP 400 preserves status in CodingAdviserGate, logs structured metadata, and surfaces error status via phase_context", { timeout: 30000 }, async () => {
  const { ProviderError } = await import("../server/core/provider");
  const { executePhaseContextTool } = await import("../server/core/phase-context");
  const dir = await mkdtemp(join(tmpdir(), "vega-advisor-400-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  const warns: any[][] = [];
  const origWarn = console.warn;
  console.warn = (...args: any[]) => { warns.push(args); };
  try {
    await store.put("config", {
      model: "p/main",
      scenes: {
        lightweight: ["p/main"],
        coding: ["p/main"],
        planner: ["p/strong/variant/xhigh"],
        verifier: ["p/strong/variant/xhigh"],
      },
      provider: {
        p: {
          api: "openai-completions",
          baseURL: "https://unused.test",
          models: {
            main: { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
            strong: {
              modalities: { input: ["text"] },
              limit: { context: 128000, output: 8192 },
              variants: { xhigh: { reasoningEffort: "xhigh" } },
            },
          },
        },
      },
    });
    // Non-admin user triggers opaque system-provider error sanitization in Engine.run().
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "member1", "member1", "unused", "operator", 0, Date.now(), 0);
    const emp = await engine.employee.for((await engine.employee.create({ name: "乙", cwd: dir }, "member1")).id);
    await emp.updateProfile(p => { p.deliveryReviewEnabled = true; });
    await emp.control({ action: "settings", useNewScheduler: true }, undefined, true, undefined, { source: "ui_control", actorId: "member1" });
    const { value: { id } } = await emp.execute("", {
      action: "add",
      kind: "todo",
      text: "更新数据源页面",
      workKind: "coding",
    });

    let plannerAttempts = 0;
    engine.providers.chat = async (_model, _sys, _rows, _defs, _signal, _emit, _key, _cache, _defer, _scope, scene) => {
      if (scene === "planner") {
        plannerAttempts++;
        throw new ProviderError(
          '{"error":{"message":"secret-upstream-detail-must-not-leak"}} HTTP 400',
          400,
          undefined,
          { providerScope: "system", provider: "p", modelSelection: "p/strong/variant/xhigh", requestId: "req-400-trace" },
        );
      }
      return {
        role: "assistant",
        model: "p/main",
        calls: [{ id: "w1", name: "write", arguments: { path: join(dir, "src", "a.ts"), content: "export const x = 1;\n" } }],
      };
    };

    await emp.update((s) => { emp.task(s, id).status = "running"; });
    emp.busy.set(id, { session: "", computer: false });
    await emp.run(emp.task(await emp.state(), id));

    const task = (await emp.findTask(id))!;
    assert.equal(task.status, "failed");
    assert.equal(plannerAttempts, 1, "HTTP 400 is non-retryable and must not retry");

    // 1. User-visible failure reports HTTP 400 clearly without leaking upstream body or saying 'cannot determine reason'.
    const rootMsgs = await store.messages(task.workSession);
    const gateRow = rootMsgs.find((m) => m.codingGate && m.codingAdvice?.role === "planner");
    assert.ok(gateRow?.text?.includes("HTTP 400"), JSON.stringify(gateRow));
    assert.ok(!gateRow?.text?.includes("现有记录不足以确定原因"), JSON.stringify(gateRow));
    assert.ok(!gateRow?.text?.includes("secret-upstream-detail-must-not-leak"), JSON.stringify(gateRow));
    assert.match(String(task.result || ""), /HTTP 400/);
    assert.doesNotMatch(String(task.result || ""), /secret-upstream-detail-must-not-leak|现有记录不足以确定原因/);

    // 2. Server-side structured warning log includes provider/model/scene/status/requestId/session/taskId + raw message.
    const warnHit = warns.find((w) => w[0] === "[Vega] Opaque admin-config provider error:");
    assert.ok(warnHit, "expected structured opaque provider error log");
    const meta = warnHit![1];
    assert.equal(meta.provider, "p");
    assert.equal(meta.model, "p/strong/variant/xhigh");
    assert.equal(meta.scene, "planner");
    assert.equal(meta.phaseRole, "planner");
    assert.equal(meta.status, 400);
    assert.equal(meta.requestId, "req-400-trace");
    assert.equal(meta.taskId, id);
    assert.match(String(meta.message), /secret-upstream-detail-must-not-leak/);

    // 3. phase_context(op="list" & "read_phase") surfaces real status ("error") and sanitized abort detail (never "unknown").
    const rootSession = await store.session(task.workSession);
    const advisorStage = (await store.sessionsByStageSource(task.workSession)).find((s) => s.phaseRole === "planner");
    assert.ok(advisorStage, "planner child session persisted");
    const listRes = await executePhaseContextTool(store, rootSession, { op: "list" });
    const listedPlanner = (listRes.value.phases as any[]).find((p) => p.phaseSession === advisorStage!.id);
    assert.equal(listedPlanner?.status, "error", JSON.stringify(listedPlanner));

    const readRes = await executePhaseContextTool(store, rootSession, {
      op: "read_phase",
      phaseSession: advisorStage!.id,
      section: "result",
    });
    assert.equal(readRes.value.status, "error", JSON.stringify(readRes.value));
    assert.match(String(readRes.value.result), /管理员配置的模型服务调用失败/);
    assert.doesNotMatch(String(readRes.value.result), /secret-upstream-detail-must-not-leak/);
  } finally {
    console.warn = origWarn;
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("advisor child sessions perform bounded retries on transient errors and fall back to backup candidate", { timeout: 30000 }, async () => {
  const { ProviderError } = await import("../server/core/provider");
  const dir = await mkdtemp(join(tmpdir(), "vega-advisor-retry-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    await store.put("config", {
      model: "p/main",
      scenes: {
        lightweight: ["p/main"],
        coding: ["p/main"],
        planner: ["p/primary", "p/backup"],
        verifier: ["p/backup"],
      },
      provider: {
        p: {
          api: "openai-completions",
          baseURL: "https://unused.test",
          models: {
            main: { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
            primary: { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
            backup: { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
          },
        },
      },
    });
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "admin", 0, Date.now(), 0);
    const emp = await engine.employee.for((await engine.employee.create({ name: "乙", cwd: dir }, "owner")).id);
    await emp.updateProfile(p => { p.deliveryReviewEnabled = true; });
    await emp.control({ action: "settings", useNewScheduler: true }, undefined, true, undefined, { source: "ui_control", actorId: "owner" });
    const { value: { id } } = await emp.execute("", { action: "add", kind: "todo", text: "重试测试", workKind: "coding" });

    const seenModels: string[] = [];
    let backupAttempts = 0;
    let mainTurns = 0;
    engine.providers.chat = async (model, _sys, _rows, _defs, _signal, _emit, _key, _cache, _defer, _scope, scene) => {
      if (scene === "planner") {
        seenModels.push(model.id);
        if (model.id === "primary") {
          throw new ProviderError("upstream gateway 502", 502);
        }
        backupAttempts++;
        if (backupAttempts === 1) {
          throw new ProviderError("transient 503 on backup", 503);
        }
        return {
          role: "assistant",
          model: model.selection,
          text: JSON.stringify({
            approach: "使用备选模型经瞬态重试后制定方案。",
            criteria: [{ decision: "保持最小修改。", acceptance: "回读确认文件存在。" }],
          }),
        };
      }
      mainTurns++;
      if (mainTurns === 1) {
        return {
          role: "assistant",
          model: model.selection,
          calls: [{ id: "c1", name: "consult", arguments: { role: "planner", question: "请制定方案。" } }],
        };
      }
      return {
        role: "assistant",
        model: model.selection,
        calls: [{ id: "ask1", name: "task_ask_user", arguments: { question: "确认是否继续？", kind: "choice", options: [{ label: "继续", value: "go" }] } }],
      };
    };

    await emp.update((s) => { emp.task(s, id).status = "running"; });
    emp.busy.set(id, { session: "", computer: false });
    await emp.run(emp.task(await emp.state(), id));

    const task = (await emp.findTask(id))!;
    assert.equal(task.status, "waiting");
    // Primary has a fallback candidate so it retries once (2 attempts), then backup (last candidate) retries transient 503 and succeeds on attempt 2.
    assert.deepEqual(seenModels, ["primary", "primary", "backup", "backup"]);
  } finally {
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("V2 coding gate allows pre-plan attachment downloads/extraction into temp dirs and read-only pipes, while blocking repo writes and unsafe requests", async () => {
  const { CodingAdviserGate } = await import("../server/core/coding-adviser-gate");
  const { Redactor } = await import("../server/core/util");
  const store = await Store.open(":memory:");
  const workDir = await mkdtemp(join(tmpdir(), "vega-v2-preplan-tmp-"));
  try {
    const root = await store.newSession({ taskId: "t-v2-tmp", employeeId: "e", codingDesignV2: true, cwd: workDir });
    const t = { id: "t-v2-tmp", workSession: root.id, status: "running", profile: "lightweight", workKind: "coding", text: "download icon zip and clone repo", createdAt: 1, cwd: workDir, owner: { token: "", name: "u" } } as any;
    store.employeeTask = async () => ({ task: t } as any);
    let plans = 0;
    const gate = new CodingAdviserGate(store, root, async () => {
      plans++;
      return JSON.stringify({ approach: "Grounded plan", criteria: [{ decision: "Keep contract", acceptance: "Read source" }] });
    }, new Redactor(), (p) => p.endsWith(".ts"));
    const sig = new AbortController().signal;

    // Real-world parallel batch: git clone + download & unzip TAPD attachment into .tmp/icons + pipe to sort
    const batchRes = await gate.before(t, [
      { id: "c1", name: "bash", arguments: { command: `cd ${workDir} && export GIT_SSH_COMMAND="ssh -i '/tmp/key' -o IdentitiesOnly=yes" && git clone --no-single-branch git@example.com:org/repo.git 2>&1 | tail -20 && cd repo && git branch -r | head -30 && cat .gitmodules` } },
      { id: "c2", name: "bash", arguments: { command: `cd ${workDir} && mkdir -p .tmp/icons && curl -sSL -o .tmp/ICON.zip "https://tapd.example.com/tmp/ICON.zip" && ls -la .tmp/ICON.zip && file .tmp/ICON.zip && cd .tmp/icons && unzip -o ../ICON.zip 2>&1 | tail -40 && find . -type f | sort` } },
    ], sig);
    assert.equal(batchRes, undefined, "parallel clone + temp attachment download/unzip + sort must pass before planning");

    for (const cmd of [
      'curl -sSL "https://example.com/spec.md" | head -50',
      "unzip -l .tmp/ICON.zip",
      "tar -tf .tmp/icons.tar.gz",
      "tar -xzf .tmp/icons.tar.gz -C .tmp/extracted",
      'wget -q -O "$TMPDIR/spec.zip" "https://example.com/spec.zip"',
      "cd .tmp/icons && curl -sSLO https://example.com/a.png",
      `git -C ${workDir} grep -n --recurse-submodules -E "OpinionsSources|DataMap"`,
      `git -C ${workDir} ls-tree HEAD`,
      `git -C ${workDir} worktree list`,
    ]) {
      assert.equal(await gate.before(t, [{ id: "ok", name: "bash", arguments: { command: cmd } }], sig), undefined, `should allow pre-plan cmd: ${cmd}`);
    }
    assert.equal(plans, 0);

    // While background recon (e.g. git clone) is still pending, planner consult and mutating gate both wait with coding_plan_pending instead of running a blind planner turn.
    const pendingConsult = await gate.before(t, [{ id: "p-wait", name: "consult", arguments: { role: "planner", question: "制定方案" } }], sig, true);
    assert.equal(pendingConsult?.value.code, "coding_plan_pending");
    const pendingWrite = await gate.before(t, [{ id: "w-wait", name: "write", arguments: { path: join(workDir, "src", "a.ts"), content: "export const a = 1;\n" } }], sig, true);
    assert.equal(pendingWrite?.value.code, "coding_plan_pending");
    assert.equal(plans, 0, "pending background recon must not waste a planner invocation");

    for (const unsafeCmd of [
      'curl -sSL -o src/app.ts "https://example.com/app.ts"',
      'cd .tmp/icons && curl -sSL -o ../../src/app.ts "https://example.com/app.ts"',
      'curl -X POST "https://api.example.com/deploy"',
      'curl -d "payload=1" "https://api.example.com/hook"',
      "unzip -o .tmp/ICON.zip",
      "cd .tmp/icons && unzip -o ../ICON.zip -d ../../src",
      "tar -xf .tmp/a.tar --to-command=sh -C .tmp/out",
      "tar -czf .tmp/out.tar.gz src",
      "sort -o src/sorted.txt .tmp/list.txt",
      'wget -q -O src/file.ts "https://example.com/file.ts"',
    ]) {
      const freshStore = await Store.open(":memory:");
      try {
        const freshRoot = await freshStore.newSession({ taskId: "t-v2-tmp", employeeId: "e", codingDesignV2: true, cwd: workDir });
        const ft = { ...t, workSession: freshRoot.id };
        freshStore.employeeTask = async () => ({ task: ft } as any);
        const fg = new CodingAdviserGate(freshStore, freshRoot, async () =>
          JSON.stringify({ approach: "Grounded plan", criteria: [{ decision: "Keep contract", acceptance: "Read source" }] }),
          new Redactor(), (p) => p.endsWith(".ts"));
        const res = await fg.before(ft, [{ id: "bad", name: "bash", arguments: { command: unsafeCmd } }], sig);
        assert.equal(res?.value.code, "coding_plan_ready", `must block pre-plan cmd until planned: ${unsafeCmd}`);
      } finally {
        await freshStore.close();
      }
    }
  } finally {
    await store.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test("planner needs_recon defers design locking until repo/spec is ready, keeps write gate active, and produces revision v1 once grounded", { timeout: 30000 }, async () => {
  const { PLAN_REQUEST, parsePlannerOutput } = await import("../server/core/coding-design");
  const { savedCodingDesign } = await import("../server/core/coding-adviser-gate");

  assert.match(PLAN_REQUEST, /待探查/);
  assert.match(PLAN_REQUEST, /新建项目不要求已有仓库/);
  assert.match(PLAN_REQUEST, /命令验收.*浏览器验收.*提交验收/);
  const waiting = parsePlannerOutput("## 待探查\n先取回原始规格，再核对入口",1);
  assert.equal(waiting.kind,"needs_recon");
  assert.throws(()=>parsePlannerOutput("无法获取源码。",1));
  const parsedRecon = parsePlannerOutput(JSON.stringify({
    status: "needs_recon",
    missing: "工作区尚无仓库源码与 ICON.zip 附件",
    nextRecon: "先 clone 仓库并下载解压 ICON.zip，再回传组件路径",
  }), 1);
  assert.equal(parsedRecon.kind, "needs_recon");
  assert.equal(parsedRecon.recon.missing, "工作区尚无仓库源码与 ICON.zip 附件");
  assert.throws(() => parsePlannerOutput(JSON.stringify({ status: "needs_recon", missing: "", nextRecon: "clone" }), 1));

  // 2. End-to-end: premature consult & premature write both hit needs_recon without locking s.design; once repo exists, v1 locks cleanly.
  const dir = await mkdtemp(join(tmpdir(), "vega-advisor-needs-recon-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    const repoFile = join(dir, "OpinionsSources.tsx");
    await store.put("config", {
      model: "p/main",
      scenes: {
        lightweight: ["p/main"],
        coding: ["p/main"],
        planner: ["p/strong"],
        verifier: ["p/strong"],
        audit: ["p/audit"],
      },
      provider: {
        p: {
          api: "openai-completions",
          baseURL: "https://unused.test",
          models: {
            main: { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
            strong: { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
            audit: { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
          },
        },
      },
    });
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "admin", 0, Date.now(), 0);
    const emp = await engine.employee.for((await engine.employee.create({ name: "乙", cwd: dir }, "owner")).id);
    await emp.updateProfile(p => { p.deliveryReviewEnabled = true; });
    await emp.control({ action: "settings", useNewScheduler: true }, undefined, true, undefined, { source: "ui_control", actorId: "owner" });
    const { value: { id } } = await emp.execute("", {
      action: "add",
      kind: "todo",
      text: "新增数据源列表项",
      workKind: "coding",
    });

    let plannerTurns = 0;
    let mainTurns = 0;
    let sawSavedAfterRecon: string | undefined = "sentinel";
    engine.providers.chat = async (model, _sys, rows, _defs, _signal, _emit, _key, _cache, _defer, _scope, scene) => {
      if (scene === "planner") {
        plannerTurns++;
        if (plannerTurns <= 2) {
          return {
            role: "assistant",
            model: model.selection,
            text: JSON.stringify({
              status: "needs_recon",
              missing: "工作区尚无 OpinionsSources.tsx，无法确认字段结构。",
              nextRecon: "先拉取仓库并核实 OpinionsSources.tsx 路径后再规划。",
            }),
          };
        }
        return {
          role: "assistant",
          model: model.selection,
          text: JSON.stringify({
            approach: "已读到真实源码 OpinionsSources.tsx，沿用 SOURCES 常量追加条目。",
            criteria: [{
              decision: "SOURCES 数组中保留原条目并追加新条目。",
              acceptance: "源码 SOURCES 含原有条目与新增的 Xbox 条目。",
              basis: "implementation",
            }],
          }),
        };
      }
      if (scene === "verifier") {
        const q = readAdvisorPacket(rows.findLast((r: any) => r.role === "user" && !r.runtime)!.text!).question;
        const packet = readVerifierPacket(q);
        const proof = packet.sources.findLast((r: any) => r.kind === "implementation");
        return {
          role: "assistant",
          model: model.selection,
          text: JSON.stringify({
            findings: [{ id: "D1", status: "aligned", note: "源码已追加 Xbox 条目。", refs: [proof.ref] }],
          }),
        };
      }
      if (scene === "delivery-review") {
        const packet = fixturePacket(rows.at(-1)!.text!);
        return {
          role: "assistant",
          text: fixtureReview(rows.at(-1)!.text!, { passed: true, basis: "receipts", refs: packet.receipts.filter((r: any) => r.ok).map((r: any) => r.ref), missing: [] }),
        };
      }

      mainTurns++;
      assert.ok(mainTurns < 15);
      // Turn 1: Proactive consult(planner) before repo exists -> needs_recon (must NOT lock design!).
      if (mainTurns === 1) {
        return {
          role: "assistant",
          model: model.selection,
          calls: [{ id: "m1", name: "consult", arguments: { role: "planner", question: "先看看方案" } }],
        };
      }
      // Turn 2: Attempt to write source file anyway without planning -> gate MUST still block and call planner again!
      if (mainTurns === 2) {
        const c1 = rows.findLast((r: any) => r.role === "tool" && r.name === "consult");
        assert.equal(c1?.codingAdvice?.status, "needs_recon", JSON.stringify(c1));
        const taskNow = (await emp.findTask(id))!;
        sawSavedAfterRecon = await savedCodingDesign(store, await store.session(taskNow.workSession), taskNow);
        return {
          role: "assistant",
          model: model.selection,
          calls: [{ id: "m2", name: "write", arguments: { path: repoFile, content: "export const SOURCES = ['Xbox'];\n" } }],
        };
      }
      // Turn 3: Gate returned coding_plan_needs_recon and did NOT execute the write! Now simulate repo clone/setup and re-consult planner.
      if (mainTurns === 3) {
        const wBlocked = rows.findLast((r: any) => r.role === "tool" && r.name === "write");
        assert.ok(wBlocked?.codingGate && wBlocked.text?.includes("coding_plan_needs_recon"), JSON.stringify(wBlocked));
        assert.equal(wBlocked?.codingAdvice?.status, "needs_recon");
        await assert.rejects(readFile(repoFile), "blocked write must not create source file");
        await writeFile(repoFile, "export const SOURCES = ['Steam'];\n");
        return {
          role: "assistant",
          model: model.selection,
          calls: [{ id: "m3", name: "consult", arguments: { role: "planner", question: "仓库已就位，OpinionsSources.tsx 已存在，请制定正式方案。" } }],
        };
      }
      // Turn 4: Real v1 design is now locked -> write succeeds!
      if (mainTurns === 4) {
        const c2 = rows.findLast((r: any) => r.role === "tool" && r.name === "consult");
        assert.equal(c2?.codingAdvice?.status, "planned");
        assert.equal(c2?.codingAdvice?.designRevision, 1, "first real design after needs_recon must still be revision v1");
        return {
          role: "assistant",
          model: model.selection,
          calls: [{ id: "m4", name: "write", arguments: { path: repoFile, content: "export const SOURCES = ['Steam', 'Xbox'];\n" } }],
        };
      }
      // Turn 5: Read back for verifier & delivery review.
      if (mainTurns === 5) {
        return {
          role: "assistant",
          model: model.selection,
          calls: [{ id: "m5", name: "read", arguments: { path: repoFile } }],
        };
      }
      return {
        role: "assistant",
        model: model.selection,
        calls: [{ id: "m6", name: "task_complete", arguments: { summary: "已按 v1 方案在 OpinionsSources.tsx 中追加 Xbox 条目。", evidence: "已写入并回读 OpinionsSources.tsx，验证通过。" } }],
      };
    };

    await emp.update((s) => { emp.task(s, id).status = "running"; });
    emp.busy.set(id, { session: "", computer: false });
    await emp.run(emp.task(await emp.state(), id));

    const task = (await emp.findTask(id))!;
    assert.equal(task.status, "done", JSON.stringify((await store.messages(task.workSession)).slice(-5)));
    assert.equal(sawSavedAfterRecon, undefined, "needs_recon must not persist any design into gate state");
    assert.equal(plannerTurns, 3);
    assert.match(await readFile(repoFile, "utf8"), /Xbox/);
  } finally {
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("V2 engine workflows: (1) coding research-stage change plan via stepOutput.ref reuses planner into implementation, and legacy V2 frozenSystem upgrades once; (2) plan-only task runs planner+audit without verifier or future check gaps even when verifier has no model", async () => {
  const { FROZEN_SYSTEM_VERSION } = await import("../server/core/prompt");

  // --- Workflow 1: Coding task with research report -> blocked change plan -> planner -> stepOutput.ref -> implementation -> verifier -> audit ---
  {
    const store = await Store.open(":memory:");
    const dir = await mkdtemp(join(tmpdir(), "vega-research-plan-coding-"));
    const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
    engine.employee.closed = true;
    try {
      await store.put("config", {
        model: "p/main",
        scenes: { lightweight: ["p/main"], coding: ["p/main"], planner: ["p/planner"], verifier: ["p/verifier"], audit: ["p/audit"] },
        provider: {
          p: {
            api: "openai-completions",
            baseURL: "https://unused.test",
            models: Object.fromEntries(
              ["main", "planner", "verifier", "audit"].map((k) => [k, { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } }]),
            ),
          },
        },
      });
      await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "admin", 0, Date.now(), 0);
      const emp = await engine.employee.for((await engine.employee.create({ name: "研发全流程", cwd: dir }, "owner")).id);
      await emp.updateProfile(p => { p.deliveryReviewEnabled = true; });
      const targetFile = join(dir, "src", "FilterBar.tsx");
      await mkdir(join(dir, "src"), { recursive: true });
      await writeFile(targetFile, "export const MIN_DATE = '2025-12-24';\n");

      const { value: { id } } = await emp.execute("", { action: "add", kind: "todo", text: "调研 FilterBar.tsx 输出调研报告和详版改动方案后放开日期下限到 2024-10-11", workKind: "coding" });
      // Pre-create a V2 task session stamped with legacy frozenSystemVersion=6 to verify one-time upgrade to FROZEN_SYSTEM_VERSION (7).
      const preRoot = await store.newSession({
        taskId: id,
        ownerId: "owner",
        employeeId: emp.employeeId,
        cwd: dir,
        scene: "lightweight",
        model: "p/main",
        asyncCoordinator: true,
        codingAdvisersV1: true,
        codingDesignV2: true,
        modelTextV1: true,
        advisorRolesFrozen: ["planner", "verifier"],
        phaseToolsFrozen: ["browser_agent", "ui_polish_agent"],
        frozenSystem: "stale-v6-system-without-research-plan-rule",
        frozenPrefixLayout: 1,
        frozenSystemVersion: 6,
      });
      await emp.update((s) => {
        const t = emp.task(s, id);
        t.workSession = preRoot.id;
        t.status = "running";
      });

      const observedSystems: string[] = [];
      let mainTurns = 0;
      const planSteps = [
        { content: "调研源码并输出调研报告与改动方案", status: "in_progress" },
        { content: "按方案修改 FilterBar.tsx", status: "pending" },
      ];
      const changePlanBody = "# 详版改动方案（定稿）\n\n1. 修改 `src/FilterBar.tsx` 中的 `MIN_DATE` 常量为 `'2024-10-11'`。\n2. 保持其余筛选逻辑不变。";

      engine.providers.chat = async (model, system, rows, defs, _sig, _emit, _key, _cache, _defer, _scope, scene) => {
        if (scene === "planner") {
          const lastUserIdx = rows.findLastIndex((r: any) => r.role === "user");
          const readRow = rows.slice(lastUserIdx + 1).find((r: any) => r.role === "tool" && r.name === "read" && !r.error);
          if (!readRow) {
            return { role: "assistant", model: model.selection, calls: [{ id: "p-r1", name: "read", arguments: { path: targetFile } }] };
          }
          assert.ok(readRow.text?.includes("2025-12-24"));
          return {
            role: "assistant",
            model: model.selection,
            text: "## 实现方案\n直接将 `src/FilterBar.tsx` 的 `MIN_DATE` 更新为 `'2024-10-11'`，不新增多余包装。",
          };
        }
        if (scene === "verifier") {
          const lastUserIdx = rows.findLastIndex((r: any) => r.role === "user");
          const readRow = rows.slice(lastUserIdx + 1).find((r: any) => r.role === "tool" && r.name === "read" && !r.error);
          if (!readRow) {
            return { role: "assistant", model: model.selection, calls: [{ id: "v-r1", name: "read", arguments: { path: targetFile } }] };
          }
          assert.ok(readRow.text?.includes("2024-10-11"));
          return { role: "assistant", model: model.selection, text: "**结论：通过。**\n`src/FilterBar.tsx` 已按方案更新 `MIN_DATE` 为 `'2024-10-11'`。" };
        }
        if (scene === "delivery-review") {
          const packet = fixturePacket(rows.at(-1)!.text!);
          return {
            role: "assistant",
            text: fixtureReview(rows.at(-1)!.text!, { passed: true, basis: "receipts", refs: packet.receipts.filter((r: any) => r.ok).map((r: any) => r.ref), missing: [] }),
          };
        }

        observedSystems.push(system);
        mainTurns++;
        assert.ok(mainTurns < 12);
        assert.ok(defs.some((d: any) => d.name === "consult"));
        if (mainTurns === 1) {
          return {
            role: "assistant",
            model: model.selection,
            calls: [
              { id: "t1-read", name: "read", arguments: { path: targetFile } },
              { id: "t1-plan", name: "task_progress", arguments: { message: "登记计划", plan: planSteps } },
            ],
          };
        }
        if (mainTurns === 2) {
          // Pure research report passes without planner!
          return {
            role: "assistant",
            model: model.selection,
            calls: [{
              id: "t2-report",
              name: "task_progress",
              arguments: {
                message: "输出详版调研报告",
                stepOutput: {
                  step: 1,
                  label: "详版调研报告",
                  text: "# 详版调研报告\n\n现状：`src/FilterBar.tsx` 中 `MIN_DATE` 为 `'2025-12-24'`。",
                },
              },
            }],
          };
        }
        if (mainTurns === 3) {
          // Author the change plan in assistant text and attempt to publish via stepOutput.text BEFORE consulting planner -> MUST BE BLOCKED!
          return {
            role: "assistant",
            model: model.selection,
            text: changePlanBody,
            calls: [{
              id: "t3-plan-out",
              name: "task_progress",
              arguments: {
                message: "尝试直接输出改动方案",
                stepOutput: { step: 1, label: "详版改动方案", text: changePlanBody },
              },
            }],
          };
        }
        if (mainTurns === 4) {
          const blockedOut = rows.findLast((r: any) => r.role === "tool" && r.name === "task_progress");
          assert.ok(blockedOut?.codingGate && blockedOut.text?.includes("coding_plan_needed"), JSON.stringify(blockedOut));
          const liveTask = (await emp.findTask(id))!;
          assert.equal((liveTask.stepOutputs || []).filter((o: any) => o.label === "详版改动方案").length, 0, "blocked stepOutput must not be saved");
          return {
            role: "assistant",
            model: model.selection,
            calls: [{ id: "t4-consult", name: "consult", arguments: { role: "planner", question: "已确认 src/FilterBar.tsx 现状，请制定改动方案。" } }],
          };
        }
        if (mainTurns === 5) {
          // Now publish the change plan using stepOutput.ref pointing to the authored assistant message from Turn 3!
          const authoredTurn = rows.find((r: any) => r.role === "assistant" && r.text === changePlanBody);
          assert.ok(authoredTurn?.seq, "found authored change plan message seq");
          return {
            role: "assistant",
            model: model.selection,
            calls: [{
              id: "t5-plan-ref",
              name: "task_progress",
              arguments: {
                message: "基于规划器方案定稿改动方案",
                plan: [
                  { content: "调研源码并输出调研报告与改动方案", status: "completed" },
                  { content: "按方案修改 FilterBar.tsx", status: "in_progress" },
                ],
                stepOutput: { step: 1, label: "详版改动方案", ref: authoredTurn.seq },
              },
            }],
          };
        }
        if (mainTurns === 6) {
          // Enter implementation directly — existing design v1 is reused without calling planner again!
          return {
            role: "assistant",
            model: model.selection,
            calls: [{ id: "t6-write", name: "write", arguments: { path: targetFile, content: "export const MIN_DATE = '2024-10-11';\n" } }],
          };
        }
        if (mainTurns === 7) {
          return {
            role: "assistant",
            model: model.selection,
            calls: [
              { id: "t7-read", name: "read", arguments: { path: targetFile } },
              {
                id: "t7-done-plan",
                name: "task_progress",
                arguments: {
                  message: "代码修改完成",
                  plan: [
                    { content: "调研源码并输出调研报告与改动方案", status: "completed" },
                    { content: "按方案修改 FilterBar.tsx", status: "completed" },
                  ],
                },
              },
            ],
          };
        }
        return {
          role: "assistant",
          model: model.selection,
          calls: [{ id: "t8-complete", name: "task_complete", arguments: { summary: "已完成调研方案与 FilterBar.tsx 日期下限修改。", evidence: "已写入并回读 src/FilterBar.tsx。" } }],
        };
      };

      emp.busy.set(id, { session: preRoot.id, computer: false });
      await emp.run(emp.task(await emp.state(), id));

      const done = (await emp.findTask(id))!;
      assert.equal(done.status, "done", JSON.stringify((await store.messages(preRoot.id)).slice(-6)));
      assert.equal((done.stepOutputs || []).length, 2);
      assert.deepEqual((done.stepOutputs || []).map((o: any) => o.label), ["详版调研报告", "详版改动方案"]);
      const graph = await readFlowCalls(store, preRoot.id);
      assert.deepEqual(graph.calls.map((c) => c.role), ["planner", "verifier", "audit"], "planner runs once before change-plan output and is reused for coding");

      const upgradedSession = await store.session(preRoot.id);
      assert.equal(upgradedSession.frozenSystemVersion, FROZEN_SYSTEM_VERSION);
      assert.doesNotMatch(observedSystems[0], /stale-v6-system/);
      assert.match(observedSystems[0], /调研阶段/);
      assert.ok(observedSystems.every((s) => s === observedSystems[0]), "upgraded frozenSystem stays byte-identical across subsequent turns");
    } finally {
      await engine.close();
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  // --- Workflow 2: Plan-only task (general) with NO verifier model configured + auto-picked deliverable body (deliverableRefs omitted) ---
  {
    const store = await Store.open(":memory:");
    const dir = await mkdtemp(join(tmpdir(), "vega-research-plan-only-"));
    const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
    engine.employee.closed = true;
    try {
      // Configure lightweight + planner + audit; leave verifier explicitly unconfigured ([]).
      await store.put("config", {
        model: "p/main",
        scenes: { lightweight: ["p/main"], coding: ["p/main"], planner: ["p/planner"], verifier: [], audit: ["p/audit"] },
        provider: {
          p: {
            api: "openai-completions",
            baseURL: "https://unused.test",
            models: Object.fromEntries(
              ["main", "planner", "audit"].map((k) => [k, { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } }]),
            ),
          },
        },
      });
      await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "admin", 0, Date.now(), 0);
      const emp = await engine.employee.for((await engine.employee.create({ name: "纯调研方案", cwd: dir }, "owner")).id);
      await emp.updateProfile(p => { p.deliveryReviewEnabled = true; });
      const targetFile = join(dir, "src", "export.ts");
      await mkdir(join(dir, "src"), { recursive: true });
      const originalSource = "export function writeExcel(rows: string[][]) { return rows; }\n";
      await writeFile(targetFile, originalSource);

      const { value: { id } } = await emp.execute("", {
        action: "add",
        kind: "todo",
        text: "调研 src/export.ts 日期导出惊叹号原因并交付代码改动方案，不要修改代码",
        profile: "coding",
        workKind: "general",
      });
      const planOnlyRoot = await store.newSession({
        taskId: id,
        ownerId: "owner",
        employeeId: emp.employeeId,
        cwd: dir,
        scene: "lightweight",
        model: "p/main",
        asyncCoordinator: true,
        codingAdvisersV1: true,
        codingDesignV2: true,
        modelTextV1: true,
        advisorRolesFrozen: ["planner"],
        phaseToolsFrozen: ["browser_agent", "ui_polish_agent"],
      });
      await emp.update((s) => {
        const t = emp.task(s, id);
        t.workSession = planOnlyRoot.id;
        t.status = "running";
      });

      let mainTurns = 0;
      const longPlanReport =
        "# 导出日期惊叹号调研与代码改动方案\n\n" +
        "## 一、根因定位\n`src/export.ts` 中的 `writeExcel(rows)` 直接把日期作为字符串写入单元格，导致 Excel 提示文本日期警告。\n\n" +
        "## 二、代码改动方案\n" +
        "1. 修改 `src/export.ts` 的 `writeExcel()`：识别 `YYYY-MM-DD` 日期字符串，使用 `new Date(Date.UTC(y, m - 1, d))` 转换后写入工作表，并为对应单元格设置 `numFmt = 'yyyy-mm-dd'`。\n" +
        "2. 对区间日期字符串（如 `2026-12-01~2026-12-07`）维持原字符串类型，避免影响汇总行和其他非日期列。\n" +
        "3. 回滚与风险边界：仅在四个 Roblox 导出配置启用的日期列生效，不改动公共表格其他列格式。\n" +
        "补充核对说明：".repeat(25);

      engine.providers.chat = async (model, _sys, rows, _defs, _sig, _emit, _key, _cache, _defer, _scope, scene) => {
        assert.notEqual(scene, "verifier", "plan-only general task must never invoke verifier");
        if (scene === "planner") {
          const lastUserIdx = rows.findLastIndex((r: any) => r.role === "user");
          const readRow = rows.slice(lastUserIdx + 1).find((r: any) => r.role === "tool" && r.name === "read" && !r.error);
          if (!readRow) {
            return { role: "assistant", model: model.selection, calls: [{ id: "po-r1", name: "read", arguments: { path: targetFile } }] };
          }
          // Include future 命令验收 and 浏览器验收 criteria to prove DeliveryReview does NOT enforce them on a plan-only general task!
          return {
            role: "assistant",
            model: model.selection,
            text: "## 实现方案\n在 `src/export.ts` 的 `writeExcel()` 中对单日字符串转 UTC Date 并设置 `yyyy-mm-dd` 格式。\n- 命令验收：npm test\n- 浏览器验收：导出 Excel 检查无惊叹号",
          };
        }
        if (scene === "delivery-review") {
          const rawReviewInput = rows.at(-1)!.text!;
          assert.doesNotMatch(rawReviewInput, /plannedChecks/, "plan-only task must not inject future implementation plannedChecks into DeliveryReview");
          const packet = fixturePacket(rawReviewInput);
          return {
            role: "assistant",
            text: fixtureReview(rawReviewInput, { passed: true, basis: "receipts", refs: packet.receipts.filter((r: any) => r.ok).map((r: any) => r.ref), missing: [] }),
          };
        }

        mainTurns++;
        assert.ok(mainTurns < 10);
        if (mainTurns === 1) {
          return {
            role: "assistant",
            model: model.selection,
            calls: [{ id: "po-m1", name: "read", arguments: { path: targetFile, _workKind: "general" } }],
          };
        }
        if (mainTurns === 2) {
          // Attempt to complete with auto-picked change-plan body (deliverableRefs omitted) BEFORE consulting planner -> MUST BE BLOCKED!
          return {
            role: "assistant",
            model: model.selection,
            text: longPlanReport,
            calls: [{
              id: "po-m2-complete",
              name: "task_complete",
              arguments: {
                summary: "已调研 src/export.ts 并交付代码改动方案（未修改源码）。",
                evidence: "已读取 src/export.ts 确认 writeExcel 直接写入字符串。",
              },
            }],
          };
        }
        if (mainTurns === 3) {
          const blockedComplete = rows.findLast((r: any) => r.role === "tool" && r.name === "task_complete");
          assert.ok(blockedComplete?.codingGate && blockedComplete.text?.includes("coding_plan_needed"), JSON.stringify(blockedComplete));
          return {
            role: "assistant",
            model: model.selection,
            calls: [{ id: "po-m3-consult", name: "consult", arguments: { role: "planner", question: "已读 src/export.ts，请给出导出日期改动方案。" } }],
          };
        }
        // Turn 4: Complete again omitting deliverableRefs (auto-picks saved longPlanReport) -> succeeds via audit without verifier!
        const consultReply = rows.findLast((r: any) => r.role === "tool" && r.name === "consult");
        assert.ok(!consultReply?.error && consultReply?.codingAdvice?.status === "planned", JSON.stringify(consultReply));
        return {
          role: "assistant",
          model: model.selection,
          calls: [{
            id: "po-m4-complete",
            name: "task_complete",
            arguments: {
              summary: "已结合规划器意见完成 src/export.ts 调研与代码改动方案交付（未修改源码）。",
              evidence: "已读取 src/export.ts 并经规划器核实实现方案。",
            },
          }],
        };
      };

      emp.busy.set(id, { session: planOnlyRoot.id, computer: false });
      await emp.run(emp.task(await emp.state(), id));

      const done = (await emp.findTask(id))!;
      assert.equal(done.status, "done", JSON.stringify((await store.messages(done.workSession)).slice(-6)));
      assert.equal(await readFile(targetFile, "utf8"), originalSource, "source file untouched in plan-only task");
      assert.match(done.deliverable || "", /代码改动方案/);
      const graph = await readFlowCalls(store, done.workSession);
      assert.deepEqual(graph.calls.map((c) => c.role), ["planner", "audit"], "plan-only task runs planner and audit, never verifier");
    } finally {
      await engine.close();
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  // --- Workflow 3: UNCLASSIFIED task (no workKind) -> planner (with future checks) -> write docs/export-change-plan.md -> task_complete -> audit -> done ---
  {
    const store = await Store.open(":memory:");
    const dir = await mkdtemp(join(tmpdir(), "vega-unclassified-plan-doc-"));
    const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
    engine.employee.closed = true;
    try {
      await store.put("config", {
        model: "p/main",
        scenes: { lightweight: ["p/main"], planner: ["p/planner"], verifier: ["p/verifier"], audit: ["p/audit"] },
        provider: {
          p: {
            api: "openai-completions",
            baseURL: "https://unused.test",
            models: Object.fromEntries(
              ["main", "planner", "verifier", "audit"].map((k) => [k, { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } }]),
            ),
          },
        },
      });
      await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "admin", 0, Date.now(), 0);
      const emp = await engine.employee.for((await engine.employee.create({ name: "未分类方案落盘", cwd: dir }, "owner")).id);
      await emp.updateProfile(p => { p.deliveryReviewEnabled = true; });
      const targetFile = join(dir, "src", "export.ts");
      const planDocFile = join(dir, "docs", "export-change-plan.md");
      await mkdir(join(dir, "src"), { recursive: true });
      await mkdir(join(dir, "docs"), { recursive: true });
      const originalSource = "export function writeExcel(rows: string[][]) { return rows; }\n";
      await writeFile(targetFile, originalSource);

      // Notice: NO workKind passed on task creation AND no _workKind passed on any tool call!
      const { value: { id } } = await emp.execute("", {
        action: "add",
        kind: "todo",
        text: "调研 src/export.ts 并把代码改动方案写入 docs/export-change-plan.md，不改源码",
      });

      let mainTurns = 0;
      const planDocContent = "# 代码改动方案\n\n修改前端导出组件与 `src/export.ts` 中的 `writeExcel()`，将单日日期转为 UTC Date 并设置 `yyyy-mm-dd` 格式。\n";

      engine.providers.chat = async (model, _sys, rows, _defs, _sig, _emit, _key, _cache, _defer, _scope, scene) => {
        assert.notEqual(scene, "verifier", "unclassified plan-doc-only task must never invoke verifier");
        if (scene === "planner") {
          const lastUserIdx = rows.findLastIndex((r: any) => r.role === "user");
          const readRow = rows.slice(lastUserIdx + 1).find((r: any) => r.role === "tool" && r.name === "read" && !r.error);
          if (!readRow) {
            return { role: "assistant", model: model.selection, calls: [{ id: "u-pr1", name: "read", arguments: { path: targetFile } }] };
          }
          return {
            role: "assistant",
            model: model.selection,
            text: "## 实现方案\n在 `src/export.ts` 中对日期字符串转换为 UTC Date。\n- 命令验收：npm test\n- 浏览器验收：导出检查无惊叹号",
          };
        }
        if (scene === "delivery-review") {
          const rawReviewInput = rows.at(-1)!.text!;
          assert.doesNotMatch(rawReviewInput, /plannedChecks/, "writing docs/export-change-plan.md must not trigger implementation plannedChecks in DeliveryReview");
          const packet = fixturePacket(rawReviewInput);
          return {
            role: "assistant",
            text: fixtureReview(rawReviewInput, { passed: true, basis: "receipts", refs: packet.receipts.filter((r: any) => r.ok).map((r: any) => r.ref), missing: [] }),
          };
        }

        mainTurns++;
        assert.ok(mainTurns < 10);
        if (mainTurns === 1) {
          return { role: "assistant", model: model.selection, calls: [{ id: "u-m1", name: "read", arguments: { path: targetFile } }] };
        }
        if (mainTurns === 2) {
          // Unplanned write of docs/export-change-plan.md -> blocked by coding_plan_needed!
          return { role: "assistant", model: model.selection, calls: [{ id: "u-m2", name: "write", arguments: { path: planDocFile, content: planDocContent } }] };
        }
        if (mainTurns === 3) {
          const blockedWrite = rows.findLast((r: any) => r.role === "tool" && r.name === "write");
          assert.ok(blockedWrite?.codingGate && blockedWrite.text?.includes("coding_plan_needed"), JSON.stringify(blockedWrite));
          return { role: "assistant", model: model.selection, calls: [{ id: "u-m3", name: "consult", arguments: { role: "planner", question: "请结合 src/export.ts 给出改动方案。" } }] };
        }
        if (mainTurns === 4) {
          return { role: "assistant", model: model.selection, calls: [{ id: "u-m4", name: "write", arguments: { path: planDocFile, content: planDocContent } }] };
        }
        if (mainTurns === 5) {
          return { role: "assistant", model: model.selection, calls: [{ id: "u-m5", name: "read", arguments: { path: planDocFile } }] };
        }
        return {
          role: "assistant",
          model: model.selection,
          calls: [{ id: "u-m6", name: "task_complete", arguments: { summary: "已将代码改动方案写入 docs/export-change-plan.md。", evidence: "已写入并回读 docs/export-change-plan.md，源码未修改。" } }],
        };
      };

      await emp.update((s) => { emp.task(s, id).status = "running"; });
      emp.busy.set(id, { session: "", computer: false });
      await emp.run(emp.task(await emp.state(), id));

      const done = (await emp.findTask(id))!;
      assert.equal(done.status, "done", JSON.stringify((await store.messages(done.workSession)).slice(-6)));
      assert.equal(await readFile(targetFile, "utf8"), originalSource, "source file untouched");
      assert.equal(await readFile(planDocFile, "utf8"), planDocContent, "plan markdown written");
      const graph = await readFlowCalls(store, done.workSession);
      assert.deepEqual(graph.calls.map((c) => c.role), ["planner", "audit"], "unclassified plan-doc task runs planner + audit only");
    } finally {
      await engine.close();
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  }
});
