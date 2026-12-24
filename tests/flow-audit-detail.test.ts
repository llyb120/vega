import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import vue from "@vitejs/plugin-vue";
import { build } from "vite";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Engine } from "../server/core/engine";
import { buildFlowCallSummaries, flowAuditKind, readFlowCallDetail } from "../server/core/flow-audit";
import { readFlowCalls } from "../server/core/flow-calls";
import { Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { OPAQUE_ADMIN_MODEL_LABEL } from "../shared/user-config";
import { flowCallStages } from "../web/src/stage-flow.js";
import { fixturePacket, fixtureReview } from "./model-text-fixture";

test("Engine persists redacted delivery audit details across READ, refusal, and approval while keeping non-admin model redaction and clean flow-calls", { timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-flow-audit-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    const sampleFile = join(dir, "config.json");
    const portFile = join(dir, "port.json");
    await writeFile(sampleFile, '{"version":"2.4.0","pad":"' + "x".repeat(8300) + '"}\n');
    await writeFile(portFile, '{"port":8080,"pad":"' + "y".repeat(8300) + '"}\n');

    await store.put("config", {
      model: "p/main",
      scenes: {
        lightweight: ["p/main"],
        audit: ["p/secret-audit-judge"],
      },
      provider: {
        p: {
          api: "openai-completions",
          baseURL: "https://unused.test",
          models: {
            main: { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
            "secret-audit-judge": { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
          },
        },
      },
    });
    // Non-admin task owner to verify opaque admin audit model redaction
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "member1", "member1", "unused", "operator", 0, Date.now(), 0);
    const emp = await engine.employee.for((await engine.employee.create({ name: "审计员", cwd: dir }, "member1")).id);
    await emp.control({ action: "settings", useNewScheduler: true }, undefined, true, undefined, { source: "ui_control", actorId: "member1" });
    const { value: { id } } = await emp.execute("", {
      action: "add",
      kind: "todo",
      text: "读取 config.json 并汇报版本号与端口。",
    });

    let mainTurn = 0;
    let auditCallCount = 0;
    engine.providers.chat = async (model, _sys, rows, _defs, _signal, _emit, _key, _cache, _defer, _scope, scene) => {
      if (scene === "delivery-review") {
        auditCallCount++;
        const rawInput = rows.at(-1)!.text!;
        const packet = fixturePacket(rawInput);
        if (auditCallCount === 1) {
          // 1st submission: refuse with explicit gap
          return {
            role: "assistant",
            model: model.selection,
            thinking: "核对初稿：只读取了版本号 2.4.0，尚未核查 port.json 端口号。",
            text: fixtureReview(rawInput, {
              passed: false,
              basis: "receipts",
              refs: [],
              missing: ["尚未读取 port.json 核实监听端口号 8080，请补充读取后交付。"],
            }),
            usage: { input: 420, output: 68, totalTokens: 488 },
          };
        }
        if (auditCallCount === 2) {
          // 2nd submission turn 1: issue read-only session READ command on oversized config.json receipt!
          const firstRef = packet.receipts.find((r: any) => r.ok)?.ref;
          return {
            role: "assistant",
            model: model.selection,
            thinking: "先用只读会话补读首条长回执确认完整版本号上下文。",
            text: `READ ${firstRef} 0`,
            usage: { input: 440, output: 18, totalTokens: 458 },
          };
        }
        // 2nd submission turn 2: pass citing the new port.json read receipt
        const packetText = rows.find((r) => r.role === "user" && r.text?.includes("receipts"))?.text || rawInput;
        const priorPacket = fixturePacket(packetText);
        const validRefs = priorPacket.receipts.filter((r: any) => r.ok).map((r: any) => r.ref);
        return {
          role: "assistant",
          model: model.selection,
          thinking: "复核修订稿：版本号 2.4.0 与端口 8080 均与 read 回执一致。",
          text: fixtureReview(packetText, {
            passed: true,
            basis: "receipts",
            refs: validRefs,
            missing: [],
          }),
          usage: { input: 460, output: 52, totalTokens: 512 },
        };
      }

      mainTurn++;
      if (mainTurn === 1) {
        return {
          role: "assistant",
          model: model.selection,
          calls: [{ id: "c-read", name: "read", arguments: { path: sampleFile } }],
        };
      }
      if (mainTurn === 2) {
        return {
          role: "assistant",
          model: model.selection,
          text: "## 配置核对初稿\n\n当前版本号为 `2.4.0`。",
          calls: [{
            id: "c-done-1",
            name: "task_complete",
            arguments: {
              summary: "已读取 config.json 版本号。",
              evidence: "已通过 read 读取 config.json。",
            },
          }],
        };
      }
      if (mainTurn === 3) {
        return {
          role: "assistant",
          model: model.selection,
          calls: [{ id: "c-read-port", name: "read", arguments: { path: portFile } }],
        };
      }
      return {
        role: "assistant",
        model: model.selection,
        text: "## 配置核对终稿\n\n当前版本号为 `2.4.0`，监听端口为 `8080`。",
        calls: [{
          id: "c-done-2",
          name: "task_complete",
          arguments: {
            summary: "已核实版本号 2.4.0 与端口 8080。",
            evidence: "实读 config.json 与 port.json 确认 version=2.4.0、port=8080。",
          },
        }],
      };
    };

    await emp.update((s) => { emp.task(s, id).status = "running"; });
    emp.busy.set(id, { session: "", computer: false });
    await emp.run(emp.task(await emp.state(), id));

    const task = (await emp.findTask(id))!;
    assert.equal(task.status, "done");
    assert.equal(auditCallCount, 3);

    // 1. Audit never creates extra child sessions in sessionsByStageSource and never leaks text into readFlowCalls
    assert.equal((await store.sessionsByStageSource(task.workSession)).length, 0);
    const flow = await readFlowCalls(store, task.workSession);
    assert.deepEqual(flow.calls.map((c) => c.role), ["audit", "audit", "audit"]);
    assert.ok(!JSON.stringify(flow).includes("secret-audit-judge"));
    assert.ok(!JSON.stringify(flow).includes("8080"));

    // 2. Summaries enrich StageFlowTree nodes with verdict preview & jumpSeq
    const rootSession = await store.session(task.workSession);
    const summaries = await buildFlowCallSummaries(store, rootSession, flow.calls);
    const stages = flowCallStages({ ...flow, summaries });
    assert.equal(stages.length, 3);
    assert.equal(stages[0].callVerdict, "gaps");
    assert.match(stages[0].preview, /缺口.*8080/);
    assert.equal(stages[1].callVerdict, "read_request");
    assert.match(stages[1].preview, /只读补查 READ main#/);
    assert.equal(stages[2].callVerdict, "passed");
    assert.match(stages[2].preview, /审计通过/);
    assert.ok(Number.isFinite(stages[0].jumpSeq) && stages[2].jumpSeq > stages[0].jumpSeq);

    // 3. Non-admin owner reads full concrete audit content with opaque system model redacted
    const firstForMember = await readFlowCallDetail(store, rootSession, flow.calls[0].id, { id: "member1", role: "operator" });
    assert.ok(firstForMember && firstForMember.mode !== "advisor");
    assert.equal(firstForMember.verdict, "gaps");
    assert.equal(firstForMember.model, OPAQUE_ADMIN_MODEL_LABEL);
    assert.equal(firstForMember.attempt?.model, OPAQUE_ADMIN_MODEL_LABEL);
    assert.ok(!JSON.stringify(firstForMember).includes("secret-audit-judge"));
    assert.deepEqual(firstForMember.submission.outcome?.missing, ["尚未读取 port.json 核实监听端口号 8080，请补充读取后交付。"]);
    assert.equal(firstForMember.submission.summary, "已读取 config.json 版本号。");
    assert.match(firstForMember.submission.deliverable || "", /配置核对初稿/);
    assert.match(firstForMember.transcript.thinking || "", /尚未核查 port\.json/);
    assert.ok(firstForMember.transcript.reply);
    assert.ok(firstForMember.transcript.input);
    assert.equal(firstForMember.transcript.historicalOnly, false);

    // 3b. Read-only READ call detail shows exact READ command
    const readCallDetail = await readFlowCallDetail(store, rootSession, flow.calls[1].id, { id: "member1", role: "operator" });
    assert.ok(readCallDetail && readCallDetail.mode !== "advisor");
    assert.equal(readCallDetail.verdict, "read_request");
    assert.equal(readCallDetail.transcript.parsedReply?.kind, "read_request");

    // 4. Admin viewer sees exact audit model ID + READ history + clickable verified receipt refs on passed call
    const thirdForAdmin = await readFlowCallDetail(store, rootSession, "flow:" + flow.calls[2].id, { id: "admin", role: "admin" });
    assert.ok(thirdForAdmin && thirdForAdmin.mode !== "advisor");
    assert.equal(thirdForAdmin.verdict, "passed");
    assert.equal(thirdForAdmin.mode, "read_continuation");
    assert.equal(thirdForAdmin.readStep, 1);
    assert.equal(thirdForAdmin.model, "p/secret-audit-judge");
    assert.equal(thirdForAdmin.submission.outcome?.verdict, "passed");
    assert.equal(thirdForAdmin.submission.outcome?.basis, "receipts");
    assert.ok((thirdForAdmin.submission.outcome?.refs?.length || 0) >= 1);
    assert.equal(thirdForAdmin.submission.outcome?.refs?.[0].sessionId, task.workSession);
    assert.equal(thirdForAdmin.submission.outcome?.refs?.[0].tool, "read");
    assert.match(thirdForAdmin.submission.deliverable || "", /监听端口为 `8080`/);
    assert.match(thirdForAdmin.transcript.thinking || "", /均与 read 回执一致/);
    assert.ok((thirdForAdmin.transcript.history?.length || 0) >= 2, "persists ReviewWindow READ turn history");

    // 5. clearSessionHistory & deleteSession remove flow-audit objects cleanly
    assert.equal((await store.objects(flowAuditKind(task.workSession))).length, 3);
    await store.clearSessionHistory(task.workSession);
    assert.deepEqual(await store.objects(flowAuditKind(task.workSession)), []);
  } finally {
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("historical sessions without flow-audit records reconstruct audit verdict, deliverableRef body, missing gaps, and receipt citations", async () => {
  const store = await Store.open(":memory:");
  try {
    const root = await store.newSession({ ownerId: "u1", employeeId: "e1", taskId: "t-hist", asyncCoordinator: true });
    await store.append(root.id, { role: "user", text: "检查部署状态" }); // seq 1
    await store.append(root.id, { role: "assistant", calls: [{ id: "r1", name: "bash", arguments: { command: "kubectl get pods" } }] }); // seq 2
    await store.append(root.id, { role: "tool", callId: "r1", name: "bash", text: "api-pod Running" }); // seq 3
    const reportMsg = await store.append(root.id, { role: "assistant", text: "### 部署核查报告\n\n`api-pod` 处于 Running 状态。" }); // seq 4
    const submitCallMsg = await store.append(root.id, {
      role: "assistant",
      calls: [{
        id: "tc-1",
        name: "task_complete",
        arguments: {
          summary: "api-pod 运行正常",
          evidence: "kubectl get pods 显示 Running",
          deliverableRef: [reportMsg.seq],
          caveats: ["[阶段审计 · browser_agent s9] unverified(no_browser_evidence) — 跳过外网控制台截图"],
        },
      }],
    }); // seq 5
    // Traced flow-call saved BEFORE flow-audit existed
    await store.save("flow-call:" + root.id, "legacy-call-1", {
      id: "legacy-call-1",
      role: "audit",
      at: 1735000000000,
      endedAt: 1735000004200,
      anchor: submitCallMsg.seq,
      status: "returned",
    });
    const completeToolMsg = await store.append(root.id, {
      role: "tool",
      callId: "tc-1",
      name: "task_complete",
      text: JSON.stringify({
        ok: true,
        deliveryQuality: "partial",
        review: { basis: "receipts", refs: ["main#3"] },
        caveats: ["[阶段审计 · browser_agent s9] unverified(no_browser_evidence) — 跳过外网控制台截图"],
      }),
      diagnostics: {
        attempts: 1,
        deliveryReview: [{
          section: 1,
          retry: false,
          model: "sys/judge",
          inputChars: 2400,
          outputTokens: 45,
          elapsedMs: 4200,
          verdict: "passed",
          outcome: "received",
        }],
      },
    }); // seq 6

    const detail = await readFlowCallDetail(store, root, "legacy-call-1", { id: "u1", role: "operator" });
    assert.ok(detail && detail.mode !== "advisor");
    assert.equal(detail.verdict, "passed");
    assert.equal(detail.jumpSeq, completeToolMsg.seq);
    assert.equal(detail.model, OPAQUE_ADMIN_MODEL_LABEL);
    assert.equal(detail.transcript.historicalOnly, true);
    assert.equal(detail.submission.summary, "api-pod 运行正常");
    assert.match(detail.submission.deliverable || "", /部署核查报告/);
    assert.equal(detail.submission.outcome?.refs?.[0].seq, 3);
    assert.equal(detail.submission.outcome?.refs?.[0].tool, "bash");
    assert.ok(!JSON.stringify(detail.submission.caveats).includes("[阶段审计"), "internal phase-audit tags are humanized");
  } finally {
    await store.close();
  }
});

const chromeBinary =
  process.env.VEGA_CHROME_PATH ||
  [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].find(existsSync);

const browserFixture = String.raw`
  import { createApp, h, nextTick, ref, vaporInteropPlugin } from "vue";
  import EmployeeSessionView from "../web/src/EmployeeSessionView.vue";
  import "../web/src/style.css";

  const host = document.getElementById("app");
  const out = document.getElementById("result");
  const check = (ok, msg) => { if (!ok) throw Error(msg); };
  const errors = [];
  const apiCalls = [];

  const sessionPayload = {
    session: { id: "s-main", title: "支付对账核验任务", employeeId: "emp-1", taskId: "task-1", asyncCoordinator: true },
    agentSessions: [],
    flow: {
      truncated: false,
      calls: [
        { id: "audit-1", role: "audit", at: 1735000010000, endedAt: 1735000016000, anchor: 3, status: "returned" },
        { id: "audit-2", role: "audit", at: 1735000030000, endedAt: 1735000035000, anchor: 6, status: "returned", retry: false }
      ],
      summaries: {
        "audit-1": { verdict: "gaps", jumpSeq: 4, preview: "退回补证 · 1 项缺口：缺少退款金额核对回执" },
        "audit-2": { verdict: "passed", jumpSeq: 7, preview: "审计通过 · 核实回执 1 条" }
      }
    },
    hasMore: false,
    lastSeq: 7,
    running: false,
    messages: [
      { seq: 1, role: "user", text: "请核对支付与退款流水并生成报告。", at: 1735000001000 },
      { seq: 2, role: "assistant", calls: [{ id: "c1", name: "read", arguments: { path: "ledger.csv" } }], at: 1735000002000 },
      { seq: 3, role: "tool", callId: "c1", name: "read", text: "pay=1000, refund=50", at: 1735000003000 },
      {
        seq: 4, role: "tool", callId: "tc1", name: "task_complete", error: true,
        text: JSON.stringify({ ok: false, code: "delivery_evidence_missing", missing: ["缺少退款金额 50 元的核对说明与回执引用。"] }),
        at: 1735000016000
      },
      { seq: 5, role: "assistant", text: "## 对账终稿\n\n实收 \x601000\x60 元，退款 \x6050\x60 元。", calls: [{ id: "tc2", name: "task_complete", arguments: { summary: "完成收退款核对", evidence: "实读 ledger.csv" } }], at: 1735000029000 },
      { seq: 6, role: "assistant", text: "补充提交说明", at: 1735000029500 },
      {
        seq: 7, role: "tool", callId: "tc2", name: "task_complete",
        text: JSON.stringify({ ok: true, deliveryQuality: "full", review: { basis: "receipts", refs: ["main#3"] } }),
        at: 1735000035000
      }
    ]
  };

  const auditDetails = {
    "audit-1": {
      call: { id: "audit-1", flowCallId: "flow:audit-1", role: "audit", status: "returned", at: 1735000010000, endedAt: 1735000016000, anchor: 3, retry: false, receipt: false, section: 1 },
      rootSessionId: "s-main",
      mode: "review",
      verdict: "gaps",
      summaryText: "第 1 段 · 发现 1 项缺口：缺少退款金额 50 元的核对说明与回执引用。",
      model: "管理员配置",
      backup: false,
      emptyRecovery: false,
      jumpSeq: 4,
      submission: {
        callSeq: 3,
        resultSeq: 4,
        summary: "初稿：支付流水 1000 元",
        evidence: "读取 ledger.csv",
        deliverable: "## 对账初稿\n\n仅统计了实收 \x601000\x60 元。",
        outcome: {
          verdict: "gaps",
          missing: ["缺少退款金额 50 元的核对说明与回执引用。"],
          refs: [],
          next: "请核对 ledger.csv 中的 refund 字段并补充说明。"
        }
      },
      attempt: { section: 1, retry: false, model: "管理员配置", outcome: "received", verdict: "gaps", inputChars: 1850, outputTokens: 64, elapsedMs: 6000 },
      attempts: [{ section: 1, retry: false, model: "管理员配置", outcome: "received", verdict: "gaps", inputChars: 1850, outputTokens: 64, elapsedMs: 6000, flowCallId: "flow:audit-1" }],
      transcript: {
        historicalOnly: false,
        thinking: "检查 ledger.csv 回执发现 refund=50 未在初稿出现。",
        reply: "REVIEW\tFAIL\nBASIS\treceipts\nREFS\nMISSING\t缺少退款金额 50 元的核对说明与回执引用。\nEND",
        input: "goal: 请核对支付与退款流水"
      }
    },
    "audit-2": {
      call: { id: "audit-2", flowCallId: "flow:audit-2", role: "audit", status: "returned", at: 1735000030000, endedAt: 1735000035000, anchor: 6, retry: false, receipt: false, section: 1 },
      rootSessionId: "s-main",
      mode: "review",
      verdict: "passed",
      summaryText: "第 1 段 · 审计通过 · 核实回执 1 条",
      model: "管理员配置",
      backup: false,
      emptyRecovery: false,
      jumpSeq: 7,
      submission: {
        callSeq: 5,
        resultSeq: 7,
        summary: "完成收退款核对",
        evidence: "实读 ledger.csv 确认 pay=1000, refund=50",
        deliverable: "## 对账终稿\n\n实收 \x601000\x60 元，退款 \x6050\x60 元。",
        outcome: {
          verdict: "passed",
          deliveryQuality: "full",
          basis: "receipts",
          refs: [{ ref: "main#3", sessionId: "s-main", seq: 3, label: "主控 #3", tool: "read" }],
          missing: []
        }
      },
      attempt: { section: 1, retry: false, model: "管理员配置", outcome: "received", verdict: "passed", inputChars: 2100, outputTokens: 48, elapsedMs: 5000 },
      attempts: [{ section: 1, retry: false, model: "管理员配置", outcome: "received", verdict: "passed", inputChars: 2100, outputTokens: 48, elapsedMs: 5000, flowCallId: "flow:audit-2" }],
      transcript: {
        historicalOnly: false,
        thinking: "终稿实收 1000 与退款 50 均与 main#3 一致。",
        reply: "REVIEW\tPASS\nBASIS\treceipts\nREFS\tR1\nEND",
        input: "goal: 请核对支付与退款流水"
      }
    }
  };

  async function api(path, method = "GET") {
    apiCalls.push(path);
    const u = new URL(path, "http://vega.local");
    const flowId = u.searchParams.get("flowCall");
    if (flowId) {
      check(auditDetails[flowId], "Unknown flowCall " + flowId);
      return auditDetails[flowId];
    }
    return sessionPayload;
  }

  async function settle() {
    for (let i = 0; i < 4; i++) {
      await new Promise(r => setTimeout(r, 15));
      await nextTick();
    }
    check(!errors.length, errors.join("\n"));
  }

  async function run() {
    const app = createApp({
      render: () => h(EmployeeSessionView, { api, sessionId: "s-main", revision: 1 })
    });
    app.use(vaporInteropPlugin);
    app.config.errorHandler = (err) => errors.push(String(err));
    app.mount(host);
    await settle();

    const aside = host.querySelector(".stage-flow-aside");
    check(aside, "StageFlowTree sidebar did not mount");

    // 1) Click the first 交付审计 node via StageFlowTree canvas pointerdown/pointerup!
    const canvas = aside.querySelector("canvas.flow-canvas");
    check(canvas, "Flow canvas missing");
    const rect = canvas.getBoundingClientRect();
    check(rect.width > 100 && rect.height > 100, "Canvas lacks layout dimensions: " + rect.width + "x" + rect.height);
    // Vertical layout: root card at y=16..66, waveGap=22 -> first audit node at y=88..132, x=62..rect.width-16
    const clickX = rect.left + Math.min(140, rect.width * 0.5);
    const clickY = rect.top + 110;
    canvas.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1, clientX: clickX, clientY: clickY }));
    canvas.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 1, clientX: clickX, clientY: clickY }));
    await settle();

    check(apiCalls.some(p => p.includes("flowCall=audit-1")), "Canvas click did not request flowCall=audit-1: " + JSON.stringify(apiCalls));
    const detailView = host.querySelector("[data-testid='flow-call-detail-view']");
    check(detailView, "FlowCallDetailView did not open after clicking 交付审计 on canvas");
    check(detailView.textContent.includes("退回补证") && detailView.textContent.includes("缺少退款金额 50 元的核对说明与回执引用"),
      "Audit refusal gap content missing: " + detailView.textContent);
    check(detailView.textContent.includes("对账初稿") && detailView.textContent.includes("1000"),
      "Audited proposal markdown missing");
    check(detailView.textContent.includes("REVIEW\tFAIL"), "Raw audit model reply missing");

    // Toggle "全部展开" to verify thinking & input folds open cleanly
    const expandBtn = [...host.querySelectorAll("button")].find(b => b.textContent.trim() === "全部展开");
    check(expandBtn, "Expand all button missing");
    expandBtn.click();
    await settle();
    check(detailView.textContent.includes("检查 ledger.csv 回执发现 refund=50 未在初稿出现"), "Audit thinking did not expand");

    // 2) Switch StageFlowTree to 列表 mode and click the 2nd 交付审计 row (audit-2, passed)
    const listTab = [...aside.querySelectorAll("[role='tab']")].find(b => b.textContent.trim() === "列表");
    check(listTab, "List tab missing");
    listTab.click();
    await settle();

    const auditButtons = [...aside.querySelectorAll(".list-stage-btn.audit")];
    check(auditButtons.length === 2, "Expected 2 交付审计 buttons in list view, got " + auditButtons.length);
    // Default newestFirst=true puts audit-2 first
    const secondAuditBtn = auditButtons.find(b => b.textContent.includes("审计通过")) || auditButtons[0];
    secondAuditBtn.click();
    await settle();

    check(apiCalls.some(p => p.includes("flowCall=audit-2")), "List click did not request flowCall=audit-2");
    check(secondAuditBtn.classList.contains("current"), "Clicked 交付审计 row is not highlighted as current");
    check(detailView.textContent.includes("审计通过") && detailView.textContent.includes("对账终稿"),
      "Passed audit detail did not render");

    // 3) Click verified receipt ref chip "主控 #3" -> returns to main transcript and unfolds TurnProcess + ToolSteps + #3 read!
    const refChip = [...detailView.querySelectorAll(".ref-chip.clickable")].find(b => b.textContent.includes("主控 #3"));
    check(refChip, "Clickable verified receipt chip 主控 #3 missing");
    refChip.click();
    await settle();

    check(!host.querySelector("[data-testid='flow-call-detail-view']"), "Detail view did not close when jumping to main receipt");
    const step3 = host.querySelector("details.tool-step[data-msg-seq='3']");
    check(step3 && step3.open, "Jumping to 主控 #3 did not auto-unfold TurnProcess/ToolSteps and open tool-step #3");
    check(step3.textContent.includes("pay=1000, refund=50"), "Opened tool-step #3 does not display receipt content");

    app.unmount();
  }

  run().then(() => { out.textContent = "PASS"; }, (err) => { out.textContent = "FAIL: " + (err?.stack || err); });
`;

test("clicking 交付审计 in StageFlowTree canvas and list opens concrete audit content and jumps into unfolded main receipts", {
  skip: process.env.VEGA_TEST_CHROME !== "1" || !chromeBinary,
  timeout: 90_000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-flow-audit-browser-"));
  const entry = resolve("tests/__flow_audit_browser_fixture__.js");
  const assets = new Map<string, { body: Buffer | string; type: string }>();
  const server = createServer((req, res) => {
    const asset = assets.get(req.url || "/");
    res.writeHead(asset ? 200 : 404, { "Content-Type": asset?.type || "text/plain" });
    res.end(asset?.body);
  });
  try {
    await build({
      configFile: false,
      logLevel: "silent",
      define: {
        "process.env.NODE_ENV": '"production"',
        __VEGA_BUILD_VERSION__: '"fixture"',
        __VEGA_BUILD_TIME__: '"fixture"',
      },
      plugins: [
        vue(),
        {
          name: "flow-audit-browser-fixture",
          resolveId(id) { if (id === entry) return id; },
          load(id) { if (id === entry) return browserFixture; },
        },
      ],
      build: {
        lib: { entry, name: "FlowAuditFixture", formats: ["iife"], fileName: () => "fixture.js", cssFileName: "fixture" },
        rollupOptions: { output: { inlineDynamicImports: true } },
        outDir: dir,
      },
    });
    assets.set("/fixture.js", { type: "text/javascript", body: await readFile(join(dir, "fixture.js")) });
    assets.set("/fixture.css", { type: "text/css", body: await readFile(join(dir, "fixture.css")) });
    assets.set("/", {
      type: "text/html; charset=utf-8",
      body: `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
        <link rel="stylesheet" href="/fixture.css">
        <style>html,body,#app{margin:0;height:100vh;width:100vw;display:flex;flex-direction:column;overflow:hidden}</style>
        <output id="result">pending</output>
        <div id="app"></div>
        <script src="/fixture.js"></script></html>`,
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const address = server.address();
    assert(address && typeof address !== "string");
    const { stdout } = await promisify(execFile)(
      chromeBinary!,
      [
        "--headless=new",
        "--no-sandbox",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--disable-background-networking",
        "--window-size=1280,860",
        "--virtual-time-budget=5000",
        "--user-data-dir=" + join(dir, "profile"),
        "--dump-dom",
        `http://127.0.0.1:${address.port}/`,
      ],
      { maxBuffer: 4 * 1024 * 1024, timeout: 45_000, windowsHide: true },
    );
    const outcome = stdout.match(/<output id="result">([\s\S]*?)<\/output>/)?.[1]?.trim();
    assert.equal(outcome, "PASS", outcome || stdout.slice(0, 1200));
  } finally {
    if (server.listening) await new Promise<void>((r) => server.close(() => r()));
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
