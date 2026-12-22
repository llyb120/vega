import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Engine } from "../server/core/engine";
import { readFlowCalls } from "../server/core/flow-calls";
import { Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { buildStageList, expandPhaseRuns, filterStages, flowCallStages, layoutStageFlow } from "../web/src/stage-flow.js";

const stripRef = (text?: string) => (text || "").replace(/^\[m\d+\]\s*/, "");

test("V2 coding advisers run as read-only child sessions with tools, allow recon before planning, share one session across variants, support revision + verifier_read, and render clickably in flow tree", { timeout: 30000 }, async () => {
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
              modalities: { input: ["text"] },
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
    await emp.control({ action: "settings", useNewScheduler: true }, undefined, true, undefined, { source: "ui_control", actorId: "owner" });
    const { value: { id } } = await emp.execute("", {
      action: "add",
      kind: "todo",
      text: "处理热梗需求：先读 spec.md 原文，不要凭标题猜。",
      workKind: "coding",
    });

    let plannerCalls = 0;
    let verifierCalls = 0;
    let plannerReadCode = false;
    let verifierReadCode = false;
    let verifierSawPlannerHistory = false;
    let mainTurns = 0;
    let audits = 0;

    engine.providers.chat = async (model, _sys, rows, defs, _signal, _emit, _key, _cache, _defer, _scope, scene) => {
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
          text: JSON.stringify({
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
          text: JSON.stringify({
            findings: [{ id: "D1", status: "aligned", note: "实读 MemesTable.tsx 已改用 meme_types 并移除 meme_type 排序。", refs: ["verifier_read"] }],
          }),
        };
      }

      if (scene === "delivery-review") {
        audits++;
        const packet = JSON.parse(rows.at(-1)!.text!);
        return {
          role: "assistant",
          text: JSON.stringify({ passed: true, basis: "receipts", refs: packet.receipts.filter((r: any) => r.ok).map((r: any) => r.ref), missing: [] }),
        };
      }

      // Main coordinator workflow:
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
          calls: [{ id: "m3", name: "consult", arguments: { role: "planner", question: "已读完 spec.md，请结合 MemesTable.tsx 制定实现方案。" } }],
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

    await emp.update((s) => { emp.task(s, id).status = "running"; });
    emp.busy.set(id, { session: "", computer: false });
    await emp.run(emp.task(await emp.state(), id));

    const task = (await emp.findTask(id))!;
    assert.equal(task.status, "done", JSON.stringify((await store.messages(task.workSession)).slice(-5)));
    assert.equal(plannerReadCode, true);
    assert.equal(verifierReadCode, true);
    assert.equal(verifierSawPlannerHistory, true);
    assert.equal(plannerCalls, 2);
    assert.equal(verifierCalls, 2, "verifier runs on proactive consult and re-checks cleanly after main readback");
    assert.equal(audits, 1);
    assert.match(await readFile(targetFile, "utf8"), /meme_types/);

    // Verify ONE shared read-only child session across planner(high) -> planner(high) -> verifier(medium)!
    const children = (await store.sessionsByStageSource(task.workSession)).filter((s) => s.phaseRole);
    assert.equal(children.length, 1, "same underlying model shares one persistent advisor session");
    const shared = children[0]!;
    assert.equal(shared.readOnly, true);
    assert.match(shared.title, /^\[规划与验证\]/);
    assert.equal(shared.phaseRuns?.length, 4);
    assert.deepEqual(shared.phaseRuns?.map((r) => r.role), ["planner", "planner", "verifier", "verifier"]);
    assert.ok(shared.phaseRuns![0].startMsgSeq === 1 && shared.phaseRuns![1].startMsgSeq! > 1 && shared.phaseRuns![2].startMsgSeq! > shared.phaseRuns![1].startMsgSeq!);
    assert.ok(shared.phaseRuns!.every((r) => r.status === "completed" && r.resultSummary));

    // Verify full transcript is persisted in the child session (including read & task_brief tool calls!)
    const advisorMsgs = await store.messages(shared.id);
    assert.ok(advisorMsgs.some((m) => m.role === "tool" && m.name === "read" && !m.error), "advisor transcript preserves read tool calls");
    assert.ok(advisorMsgs.some((m) => m.role === "tool" && m.name === "task_brief" && !m.error), "advisor transcript preserves task_brief tool calls");

    // Verify verifier_read expanded into real host-verified child session ref (never literal 'verifier_read')
    const rootMsgs = await store.messages(task.workSession);
    const verifyRow = rootMsgs.find((m) => m.codingAdvice?.role === "verifier");
    assert.ok(verifyRow?.codingAdvice?.findings?.[0]?.refs?.every((ref) => ref.startsWith(shared.id + "#")), JSON.stringify(verifyRow?.codingAdvice));
    assert.equal(verifyRow?.codingAdvice?.phaseSession, shared.id);

    // Verify flowCalls record sessionId/startMsgSeq and UI expands shared session cleanly into clickable nodes!
    const flow = await readFlowCalls(store, task.workSession);
    assert.deepEqual(flow.calls.map((c) => c.role), ["planner", "planner", "verifier", "verifier", "audit"]);
    assert.ok(flow.calls.slice(0, 4).every((c) => c.sessionId === shared.id && Number.isFinite(c.startMsgSeq)));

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
    assert.deepEqual(advisorNodes.map((s: any) => s.kind), ["planner", "planner", "verifier", "verifier"]);
    assert.ok(advisorNodes.every((s: any) => !s.flowCall && s.sessionId === shared.id && Number.isFinite(s.startMsgSeq)));
    assert.equal(layoutStageFlow(uiStages, { width: 800, height: 500 }).nodes.length, 6);
    assert.equal(buildStageList(uiStages, { newestFirst: false }).waves.length, 5);
    assert.equal(filterStages(uiStages, { kind: "verifier" }).filter((s: any) => s.kind !== "main").length, 2);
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
