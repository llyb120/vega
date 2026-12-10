import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  agentPhases,
  messageDiagnosticsLabel,
  phaseDiagnosticsSummary,
  phaseIndex,
  phaseStatusLabel,
  phaseVerificationInfo,
  unmetCheckLabel,
  unmetCheckLabels,
} from "../web/src/agent-phases.js";

test("unmetCheckLabel maps known verification codes to Chinese labels and falls back to raw code", () => {
  assert.equal(unmetCheckLabel("no_browser_or_ui_tool_used"), "未视觉验证");
  assert.equal(unmetCheckLabel("no_browser_evidence"), "未浏览器取证");
  assert.equal(unmetCheckLabel("no_check_command_after_edit"), "未运行校验");
  assert.equal(unmetCheckLabel("phase_checkpointed"), "检查点未跑完");
  assert.equal(unmetCheckLabel("phase_incomplete"), "阶段未完成");
  assert.equal(unmetCheckLabel("future_custom_check"), "future_custom_check");
  assert.equal(unmetCheckLabel("  "), "");
  assert.equal(unmetCheckLabel(null), "");
  assert.deepEqual(
    unmetCheckLabels(["no_browser_or_ui_tool_used", "no_browser_or_ui_tool_used", "custom_check"]),
    ["未视觉验证", "custom_check"],
  );
});

test("agentPhases & phaseIndex extract verificationStatus, unmetChecks, diagnostics, and resultArchived while preserving legacy backward compatibility", () => {
  const messages = [
    {
      seq: 1,
      role: "assistant",
      toolScene: "lightweight",
      calls: [
        { id: "ui1", name: "ui_polish_agent", arguments: { task: "微调图表样式" } },
        { id: "c1", name: "code_agent", arguments: { task: "只读排查" } },
        { id: "c2", name: "code_agent", arguments: { task: "旧版本回执" } },
      ],
    },
    {
      seq: 2,
      role: "tool",
      callId: "ui1",
      name: "ui_polish_agent",
      agentPhase: { seq: 1, name: "ui_polish_agent", callId: "ui1" },
      text: JSON.stringify({
        status: "completed",
        executor: "model/p/sonnet",
        phaseSession: "phase-ui-1",
        result: "截取预览...",
        verificationStatus: "unverified",
        unmetChecks: ["no_browser_or_ui_tool_used"],
        diagnostics: {
          emptyRetries: 2,
          totalRetryLatencyMs: 61330,
          emptyKinds: ["silent_thinking"],
        },
        resultArchived: true,
        resultArchivePath: "/api/files/employees/e/t/output-ui1.json",
        evidence: { filesChanged: ["/repo/a.ts"] },
      }),
    },
    {
      seq: 3,
      role: "tool",
      callId: "c1",
      name: "code_agent",
      agentPhase: { seq: 1, name: "code_agent", callId: "c1" },
      text: JSON.stringify({
        status: "completed",
        executor: "model/p/sonnet",
        phaseSession: "phase-c-1",
        result: "只读核查完成",
        verificationStatus: "not_applicable",
        unmetChecks: [],
      }),
    },
    {
      seq: 4,
      role: "tool",
      callId: "c2",
      name: "code_agent",
      agentPhase: { seq: 1, name: "code_agent", callId: "c2" },
      text: JSON.stringify({
        status: "completed",
        executor: "model/p/sonnet",
        phaseSession: "phase-c-legacy",
        result: "legacy ok",
      }),
    },
  ];

  const phases = agentPhases(messages);
  assert.equal(phases.length, 3);

  const [uiPhase, roPhase, legacyPhase] = phases;
  assert.equal(uiPhase.verificationStatus, "unverified");
  assert.deepEqual(uiPhase.unmetChecks, ["no_browser_or_ui_tool_used"]);
  assert.deepEqual(uiPhase.diagnostics, {
    emptyRetries: 2,
    totalRetryLatencyMs: 61330,
    emptyKinds: ["silent_thinking"],
  });
  assert.equal(uiPhase.resultArchived, true);
  assert.equal(uiPhase.resultArchivePath, "/api/files/employees/e/t/output-ui1.json");
  assert.equal(uiPhase.resultSeq, 2);

  // not_applicable with empty unmetChecks omits noisy unmetChecks key
  assert.equal(roPhase.verificationStatus, "not_applicable");
  assert.equal("unmetChecks" in roPhase, false);
  assert.equal(phaseVerificationInfo(roPhase), null);

  // legacy phase has none of the new optional properties attached
  for (const key of ["verificationStatus", "unmetChecks", "diagnostics", "resultArchived", "resultArchivePath"]) {
    assert.equal(key in legacyPhase, false, `legacy phase must not define ${key}`);
  }
  assert.equal(phaseVerificationInfo(legacyPhase), null);
  assert.equal(phaseDiagnosticsSummary(legacyPhase), null);

  // phaseIndex preserves the extracted fields identically
  const [uiIndexed] = phaseIndex(messages);
  assert.equal(uiIndexed.verificationStatus, "unverified");
  assert.deepEqual(uiIndexed.unmetChecks, ["no_browser_or_ui_tool_used"]);
  assert.equal(uiIndexed.resultArchived, true);
  assert.equal(uiIndexed.resultArchivePath, "/api/files/employees/e/t/output-ui1.json");
});

test("phaseVerificationInfo & phaseDiagnosticsSummary handle verified, unverified, exported phase objects, and assistant row diagnostics", () => {
  const unverified = phaseVerificationInfo({
    verificationStatus: "unverified",
    unmetChecks: ["no_check_command_after_edit"],
  });
  assert.equal(unverified?.tone, "warn");
  assert.equal(unverified?.label, "未运行校验");

  const unverifiedNoCodes = phaseVerificationInfo({ verificationStatus: "unverified" });
  assert.equal(unverifiedNoCodes?.tone, "warn");
  assert.equal(unverifiedNoCodes?.label, "未验证");

  const verified = phaseVerificationInfo({ verificationStatus: "verified", unmetChecks: [] });
  assert.equal(verified?.tone, "ok");
  assert.equal(verified?.label, "已验证");

  assert.equal(phaseVerificationInfo({ verificationStatus: "not_applicable" }), null);
  assert.equal(phaseVerificationInfo({}), null);

  // Phase-level diagnostics from receipt or exported agentPhases[]
  const phaseDiag = phaseDiagnosticsSummary({
    diagnostics: { emptyRetries: 1, totalRetryLatencyMs: 54200, emptyKinds: ["silent_thinking"] },
  });
  assert.equal(phaseDiag?.label, "含 1 次空回复重试");
  assert.match(phaseDiag?.title || "", /静默思考无输出/);
  assert.match(phaseDiag?.title || "", /54\.2s/);

  // Fallback aggregation from assistant rows when phase-level diagnostics is absent
  const rowDiag = phaseDiagnosticsSummary({
    rows: [
      { seq: 2, role: "assistant", diagnostics: { attempts: 2, emptyRetries: 1, emptyKind: "zero_output", retryLatencyMs: 12000 } },
      { seq: 4, role: "assistant", diagnostics: { attempts: 1, finishReason: "stop" } },
    ],
  });
  assert.equal(rowDiag?.label, "含 1 次空回复重试");
  assert.match(rowDiag?.title || "", /零输出/);
  assert.match(rowDiag?.title || "", /12\.0s/);

  // Assistant-message-level helper ignores normal 1-attempt turns
  assert.equal(messageDiagnosticsLabel({ attempts: 1, finishReason: "stop" }), null);
  const msgDiag = messageDiagnosticsLabel({
    attempts: 3,
    emptyRetries: 2,
    emptyKind: "silent_thinking",
    retryLatencyMs: 61330,
    finishReason: "end_turn",
  });
  assert.equal(msgDiag?.label, "含 2 次空回复重试");
  assert.match(msgDiag?.title || "", /共 3 次尝试/);
});

test("AgentPhaseDetails.vue renders verification badges, diagnostics pill, and archived result notice cleanly", () => {
  const src = readFileSync("web/src/AgentPhaseDetails.vue", "utf8");
  assert.match(src, /phaseVerificationInfo/);
  assert.match(src, /phaseDiagnosticsSummary/);
  assert.match(src, /messageDiagnosticsLabel/);
  assert.match(src, /完整正文已归档/);
  assert.match(src, /phase\.resultArchivePath/);
  assert.match(src, /loading="lazy"/);
  assert.match(src, /decoding="async"/);
  assert.match(src, /:archive-base="archiveBase"/);
  assert.match(src, /phaseStatusLabel/);
  assert.match(src, /resumedBySeq/);
  assert.match(src, /phase\.checkpointed/);
});

test("phaseStatusLabel and phaseVerificationInfo render paused_for_lock, resumedBySeq, and checkpoint/incomplete badges", () => {
  assert.equal(phaseStatusLabel({ status: "paused_for_lock" }), "锁暂停");
  assert.equal(phaseStatusLabel({ status: "queued" }), "锁暂停");
  assert.equal(phaseStatusLabel({ status: "paused_for_lock", resumedBySeq: 14 }), "已暂停→已续做");
  assert.equal(phaseStatusLabel({ status: "queued", resumedBySeq: 18 }), "已暂停→已续做");
  assert.equal(phaseStatusLabel({ status: "returned" }), "已交回");

  assert.equal(
    phaseVerificationInfo({ status: "paused_for_lock", verificationStatus: "unverified", unmetChecks: ["phase_incomplete"] }),
    null,
  );
  const ckptInfo = phaseVerificationInfo({
    status: "returned",
    verificationStatus: "unverified",
    unmetChecks: ["phase_checkpointed"],
  });
  assert.equal(ckptInfo?.tone, "warn");
  assert.equal(ckptInfo?.label, "检查点未跑完");

  const incInfo = phaseVerificationInfo({
    status: "blocked",
    verificationStatus: "unverified",
    unmetChecks: ["phase_incomplete"],
  });
  assert.equal(incInfo?.label, "阶段未完成");
});
