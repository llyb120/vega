import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeMemoryRulesFingerprint,
  proposeMemory,
  UNVERIFIED_MODEL_TTL_MS,
  type MemoryRecord,
} from "../server/core/memory";
import {
  applyAuditVerdicts,
  MemoryAuditor,
  type MemoryAuditDecision,
  type MemoryAuditEmployeeSnapshot,
  type MemoryAuditorDeps,
  type MemoryAuditModelRequest,
  type MemoryAuditSnapshot,
} from "../server/core/memory-audit";

function createHarness(initial: {
  employees: Record<string, MemoryAuditEmployeeSnapshot>;
  sharedPrinciples?: Record<string, string>;
  runModel: (req: MemoryAuditModelRequest) => Promise<any>;
  now?: () => number;
}) {
  const employees = initial.employees;
  const sharedPrinciples = initial.sharedPrinciples || {};
  const changedEvents: string[] = [];
  let txChain = Promise.resolve();

  const deps: MemoryAuditorDeps = {
    getEmployeeSnapshot: async (eid) => {
      const e = employees[eid];
      return e ? structuredClone(e) : undefined;
    },
    updateProfile: async (eid, fn) => {
      const run = async () => {
        const e = employees[eid];
        if (!e || e.deleting) return false;
        await fn(e);
        return true;
      };
      const next = txChain.then(run, run);
      txChain = next.then(() => undefined, () => undefined);
      return await next;
    },
    listOwnerEmployeeIds: async (ownerId) =>
      Object.values(employees)
        .filter((e) => e.ownerId === ownerId && !e.deleting)
        .map((e) => e.id),
    getEffectivePrinciples: async (ownerId, instruction) => {
      const pub = (sharedPrinciples[ownerId] || "").trim();
      const priv = (instruction || "").trim();
      return [pub, priv].filter(Boolean).join("\n\n");
    },
    runModel: initial.runModel,
    onChanged: (eid) => changedEvents.push(eid),
    now: initial.now,
  };

  return { deps, employees, sharedPrinciples, changedEvents };
}

function toolReply(name: string, args: Record<string, any>) {
  return {
    role: "assistant",
    calls: [{ id: "call-1", name, arguments: args }],
  };
}

test("applyAuditVerdicts archives high-confidence contradictions, quarantines workarounds, promotes clean pending drafts, and protects user/concurrent records", () => {
  const now = 1_750_000_000_000;
  const fp = computeMemoryRulesFingerprint("以主干基线建功能分支");
  const memories: MemoryRecord[] = [];

  const badProc = proposeMemory(memories, { claim: "合并冲突时直接放弃原基线改为在集成测试分支开发", kind: "procedure", origin: "model_chat" }, now);
  const workaround = proposeMemory(memories, { claim: "临时脚本失败时多跑两次即可跳过告警", kind: "procedure", origin: "model_chat" }, now);
  const cleanPending = proposeMemory(
    memories,
    { claim: "前端代码提交前先运行定向语法检查", kind: "procedure", origin: "model_task", hasWorkPrinciples: true },
    now,
  );
  const taintedPending = proposeMemory(
    memories,
    {
      claim: "后端服务需要等构建完成再验接口",
      kind: "procedure",
      origin: "model_task",
      hasWorkPrinciples: true,
      provenance: { tainted: ["outline_rewritten"] },
    },
    now,
  );
  const extractedDraft = proposeMemory(memories, { claim: "交付报告统一附截图", kind: "convention", source: "extract" }, now);
  const userPinned = proposeMemory(memories, { claim: "每周五发周报", kind: "preference", origin: "ui", pinned: true }, now);
  const concurrentMem = proposeMemory(memories, { claim: "旧地址是 a.internal", kind: "environment", origin: "model_chat" }, now);

  assert(badProc.ok && workaround.ok && cleanPending.ok && taintedPending.ok && extractedDraft.ok && userPinned.ok && concurrentMem.ok);
  assert.equal(cleanPending.memory.status, "draft");
  assert.equal(taintedPending.memory.status, "draft");

  const snapshots = new Map<string, MemoryAuditSnapshot>(
    memories.map((m) => [
      m.id,
      {
        id: m.id,
        claim: m.claim,
        updatedAt: m.updatedAt,
        pinned: Boolean(m.pinned),
        lastVerifiedAt: m.lastVerifiedAt,
        status: m.status,
        auditVerdict: m.audit?.verdict,
      },
    ]),
  );

  // Simulate user concurrently editing concurrentMem before verdicts commit.
  concurrentMem.memory.claim = "新地址是 b.internal";
  concurrentMem.memory.updatedAt = now + 500;

  const decisions: MemoryAuditDecision[] = [
    { id: badProc.memory.id, verdict: "contradicts_principles", confidence: "high", reason: "违背主干基线要求", matchedRule: "以主干基线建功能分支" },
    { id: workaround.memory.id, verdict: "overgeneralized_workaround", confidence: "medium", reason: "单次绕行经验泛化" },
    { id: cleanPending.memory.id, verdict: "ok", confidence: "high", reason: "符合工作原则" },
    { id: taintedPending.memory.id, verdict: "ok", confidence: "high", reason: "无明显冲突" },
    { id: extractedDraft.memory.id, verdict: "ok", confidence: "high", reason: "无冲突" },
    { id: userPinned.memory.id, verdict: "contradicts_principles", confidence: "high", reason: "与新原则时间冲突", matchedRule: "每周一发周报" },
    { id: concurrentMem.memory.id, verdict: "obsolete_or_nonsense", confidence: "high", reason: "旧地址过时" },
  ];

  const applied = applyAuditVerdicts(memories, snapshots, decisions, {
    rulesFingerprint: fp,
    now: now + 1000,
    promotePendingDrafts: true,
    principlesChangedTrigger: true,
  });

  assert.equal(applied.changed, true);
  assert.deepEqual(applied.archivedIds, [badProc.memory.id]);
  assert.equal(badProc.memory.status, "archived");
  assert.equal(badProc.memory.audit?.autoCleaned, true);
  assert.equal(badProc.memory.audit?.matchedRule, "以主干基线建功能分支");

  assert.deepEqual(applied.quarantinedIds, [workaround.memory.id]);
  assert.equal(workaround.memory.status, "draft");
  assert.equal(workaround.memory.audit?.autoCleaned, true);

  // Clean pending model_task draft auto-promotes to probationary 14d active; tainted & extract stay draft!
  assert.deepEqual(applied.promotedIds, [cleanPending.memory.id]);
  assert.equal(cleanPending.memory.status, "active");
  assert.equal(cleanPending.memory.ttl, now + 1000 + UNVERIFIED_MODEL_TTL_MS);
  assert.equal(cleanPending.memory.audit?.rulesFingerprint, fp);
  assert.equal(taintedPending.memory.status, "draft");
  assert.equal(extractedDraft.memory.status, "draft");

  // User-pinned memory is flagged conflict (never silently archived).
  assert.deepEqual(applied.flaggedConflictIds, [userPinned.memory.id]);
  assert.equal(userPinned.memory.status, "conflict");
  assert.equal(userPinned.memory.audit?.autoCleaned, false);

  // Concurrently edited memory is skipped untouched.
  assert.deepEqual(applied.skippedConcurrentIds, [concurrentMem.memory.id]);
  assert.equal(concurrentMem.memory.claim, "新地址是 b.internal");
  assert.equal(concurrentMem.memory.status, "active");
});

test("MemoryAuditor memoizes by rulesFingerprint (0 LLM calls on repeat) and re-audits automatically when principles change", async () => {
  let now = 1_750_000_000_000;
  let modelCalls = 0;
  const memories: MemoryRecord[] = [];
  const m1 = proposeMemory(memories, { claim: "查询生产表必须加 where 条件和 limit", kind: "procedure", origin: "model_chat" }, now);
  const m2 = proposeMemory(memories, { claim: "接口发版全部走周四窗口", kind: "convention", origin: "model_chat" }, now);
  assert(m1.ok && m2.ok);

  const harness = createHarness({
    employees: {
      emp1: { id: "emp1", ownerId: "u1", instruction: "所有发版走周四窗口", memories },
    },
    now: () => now,
    runModel: async (req) => {
      modelCalls++;
      const principles = String(req.payload["生效工作原则"] || "");
      const items = (req.payload["待审计记忆"] as any[]) || [];
      return toolReply("emit_memory_audit", {
        decisions: items.map((item) => {
          if (principles.includes("周二窗口") && item.claim.includes("周四窗口")) {
            return {
              id: item.id,
              verdict: "contradicts_principles",
              confidence: "high",
              reason: "工作原则已改为周二窗口",
              matchedRule: "所有发版改走周二窗口",
            };
          }
          return { id: item.id, verdict: "ok", confidence: "high", reason: "一致" };
        }),
      });
    },
  });

  const auditor = new MemoryAuditor(harness.deps, { cooldownMs: 0 });
  try {
    const first = await auditor.auditEmployeeNow("emp1");
    assert.equal(first?.audited, 2);
    assert.equal(modelCalls, 1);
    assert.equal(m1.memory.status, "active");
    assert.equal(m2.memory.status, "active");

    // Second run with unchanged principles makes ZERO LLM calls!
    const fp = computeMemoryRulesFingerprint("所有发版走周四窗口");
    assert.equal(auditor.needsAudit(harness.employees.emp1.memories, fp), false);
    const second = await auditor.auditEmployeeNow("emp1");
    assert.equal(second?.audited, 0);
    assert.equal(modelCalls, 1);

    // Owner updates work principles → fingerprint changes → m2 is auto-archived on next audit!
    now += 10_000;
    harness.employees.emp1.instruction = "所有发版改走周二窗口";
    const third = await auditor.auditEmployeeNow("emp1", { principlesChanged: true });
    assert.equal(modelCalls, 2);
    assert.deepEqual(third?.archivedIds, [m2.memory.id]);
    assert.equal(m2.memory.status, "archived");
    assert.equal(m2.memory.audit?.autoCleaned, true);
    assert.equal(m1.memory.status, "active");
  } finally {
    await auditor.close();
  }
});

test("MemoryAuditor discards stale verdicts and re-runs if principles change mid-flight, and preserves concurrent user edits", async () => {
  const now = 1_750_000_000_000;
  const memories: MemoryRecord[] = [];
  const m1 = proposeMemory(memories, { claim: "打包使用旧构建流 A", kind: "procedure", origin: "model_chat" }, now);
  const m2 = proposeMemory(memories, { claim: "日志目录位于 /var/log/app", kind: "environment", origin: "model_chat" }, now);
  assert(m1.ok && m2.ok);

  let callIndex = 0;
  let releaseFirstCall!: () => void;
  const firstCallStarted = new Promise<void>((resolve) => {
    // resolved inside runModel
    (releaseFirstCall as any) = resolve;
  });
  let continueFirstCall!: () => void;
  const gateFirstCall = new Promise<void>((resolve) => {
    continueFirstCall = resolve;
  });
  let notifyFirstStarted!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    notifyFirstStarted = resolve;
  });

  const harness = createHarness({
    employees: {
      emp1: { id: "emp1", ownerId: "u1", instruction: "构建流使用 A", memories },
    },
    now: () => now,
    runModel: async (req) => {
      callIndex++;
      const items = (req.payload["待审计记忆"] as any[]) || [];
      if (callIndex === 1) {
        notifyFirstStarted();
        await gateFirstCall;
        return toolReply("emit_memory_audit", {
          decisions: items.map((item) => ({ id: item.id, verdict: "ok", confidence: "high", reason: "旧原则下一致" })),
        });
      }
      return toolReply("emit_memory_audit", {
        decisions: items.map((item) =>
          item.id === m1.memory.id
            ? { id: item.id, verdict: "contradicts_principles", confidence: "high", reason: "原则已切换为构建流 B", matchedRule: "构建流使用 B" }
            : { id: item.id, verdict: "ok", confidence: "high", reason: "一致" },
        ),
      });
    },
  });

  const auditor = new MemoryAuditor(harness.deps, { cooldownMs: 0 });
  try {
    const firstRun = auditor.auditEmployeeNow("emp1");
    await startedPromise;

    // Mid-flight: owner updates principles AND pins m2 concurrently.
    harness.employees.emp1.instruction = "构建流使用 B";
    m2.memory.pinned = true;
    m2.memory.updatedAt = now + 500;
    continueFirstCall();

    const firstRes = await firstRun;
    assert.equal(firstRes?.staleDiscarded, true);

    // Wait briefly for the auto-queued rerun against the new principles to finish.
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(callIndex, 2);
    assert.equal(m1.memory.status, "archived");
    assert.equal(m1.memory.audit?.autoCleaned, true);
    assert.equal(m2.memory.pinned, true);
    assert.equal(m2.memory.status, "active");
  } finally {
    void firstCallStarted;
    await auditor.close();
  }
});

test("MemoryAuditor.auditAgainstCorrection auto-archives falsified unverified memories and leaves user-verified ones untouched", async () => {
  const now = 1_750_000_000_000;
  const memories: MemoryRecord[] = [];
  const bad = proposeMemory(memories, { claim: "遇到冲突应该直接把功能分支改基于集成测试分支", kind: "procedure", origin: "model_chat" }, now);
  const keep = proposeMemory(memories, { claim: "dev 环境静态资源需带 ?t= 刷新缓存", kind: "environment", origin: "model_chat" }, now);
  const userOwned = proposeMemory(memories, { claim: "始终输出中文验收报告", kind: "preference", origin: "ui" }, now);
  assert(bad.ok && keep.ok && userOwned.ok);

  const harness = createHarness({
    employees: {
      emp1: { id: "emp1", ownerId: "u1", instruction: "", memories },
    },
    now: () => now,
    runModel: async (req) => {
      assert.equal(req.kind, "correction");
      const candidates = (req.payload["候选记忆"] as any[]) || [];
      // User-owned memory must never even be sent for silent correction archival.
      assert(!candidates.some((c) => c.id === userOwned.memory.id));
      return toolReply("emit_correction_audit", {
        decisions: [
          { id: bad.memory.id, falsified: true, confidence: "high", reason: "用户明确要求功能分支必须基于正式基线" },
          { id: keep.memory.id, falsified: false, confidence: "high", reason: "与纠错无关" },
        ],
      });
    },
  });

  const auditor = new MemoryAuditor(harness.deps);
  try {
    const res = await auditor.auditAgainstCorrection(
      "emp1",
      "不对，功能分支绝不能重建到集成测试分支上，应该保持基于正式发版基线！",
      [bad.memory.id, keep.memory.id, userOwned.memory.id],
    );
    assert.deepEqual(res?.archivedIds, [bad.memory.id]);
    assert.equal(bad.memory.status, "archived");
    assert.equal(bad.memory.audit?.autoCleaned, true);
    assert.match(bad.memory.audit?.reason || "", /用户纠错证伪/);
    assert.equal(keep.memory.status, "active");
    assert.equal(userOwned.memory.status, "active");
  } finally {
    await auditor.close();
  }
});

test("MemoryAuditor batches >batchSize memories and aborts cleanly on close()", async () => {
  const now = 1_750_000_000_000;
  const memories: MemoryRecord[] = [];
  const claims = [
    "告警聚合网关地址为 https://alert-hub.internal",
    "财务月度对账表存放在 COS billing-archive 桶",
    "Android 客户端构建需使用 JDK 17 环境",
    "客服工单系统通过太湖 SSO 登录并跳转 /desk",
    "离线数仓每日凌晨三点完成分区刷新",
  ];
  for (const claim of claims) {
    const r = proposeMemory(memories, { claim, kind: "environment", origin: "model_chat" }, now);
    assert(r.ok);
  }
  assert.equal(memories.length, 5);

  let batchCalls = 0;
  const harness = createHarness({
    employees: { emp1: { id: "emp1", ownerId: "u1", instruction: "规则1", memories } },
    now: () => now,
    runModel: async (req) => {
      batchCalls++;
      const items = (req.payload["待审计记忆"] as any[]) || [];
      return toolReply("emit_memory_audit", {
        decisions: items.map((item) => ({ id: item.id, verdict: "ok", confidence: "high", reason: "ok" })),
      });
    },
  });

  const auditor = new MemoryAuditor(harness.deps, { batchSize: 2, cooldownMs: 0 });
  const res = await auditor.auditEmployeeNow("emp1");
  assert.equal(batchCalls, 3); // 2 + 2 + 1
  assert.equal(res?.audited, 5);
  await auditor.close();

  // Verify close() aborts an in-flight call cleanly.
  let aborted = false;
  const slowHarness = createHarness({
    employees: { emp2: { id: "emp2", ownerId: "u1", instruction: "规则2", memories: [structuredClone(memories[0])] } },
    now: () => now,
    runModel: async (req) =>
      await new Promise((_resolve, reject) => {
        req.signal.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      }),
  });
  // Clear rulesFingerprint so it actually calls runModel.
  delete slowHarness.employees.emp2.memories[0].audit;
  const slowAuditor = new MemoryAuditor(slowHarness.deps, { cooldownMs: 0 });
  const pending = slowAuditor.auditEmployeeNow("emp2");
  await new Promise((r) => setTimeout(r, 15));
  await slowAuditor.close();
  await pending;
  assert.equal(aborted, true);
});

test("MemoryAuditor debounces and coalesces scheduleEmployeeAudit calls and cancels pending timers on close()", async () => {
  const now = 1_750_000_000_000;
  const mems1: MemoryRecord[] = [];
  const a = proposeMemory(mems1, { claim: "测试网关日志目录固定为 /data/gateway-logs", kind: "environment", origin: "model_chat" }, now);
  const b = proposeMemory(mems1, { claim: "接口回归默认附带 curl 响应头摘要", kind: "convention", origin: "model_chat" }, now);
  assert(a.ok && b.ok);

  const mems2: MemoryRecord[] = [];
  const c = proposeMemory(mems2, { claim: "本地调试服务监听 9091 端口", kind: "environment", origin: "model_chat" }, now);
  assert(c.ok);

  const auditedBatches: Array<{ employeeId: string; ids: string[] }> = [];
  const harness = createHarness({
    employees: {
      emp1: { id: "emp1", ownerId: "u1", instruction: "原则V1", memories: mems1 },
      emp2: { id: "emp2", ownerId: "u1", instruction: "原则V1", memories: mems2 },
    },
    now: () => now,
    runModel: async (req) => {
      const items = (req.payload["待审计记忆"] as any[]) || [];
      auditedBatches.push({ employeeId: req.employeeId, ids: items.map((x) => x.id) });
      return toolReply("emit_memory_audit", {
        decisions: items.map((item) => ({ id: item.id, verdict: "ok", confidence: "high", reason: "一致" })),
      });
    },
  });

  const auditor = new MemoryAuditor(harness.deps, { cooldownMs: 0, debounceMs: 80 });
  try {
    // Rapid back-to-back calls inside a single tool batch coalesce into ONE debounced LLM audit.
    auditor.scheduleEmployeeAudit("emp1", { memoryIds: [a.memory.id] });
    auditor.scheduleEmployeeAudit("emp1", { memoryIds: [b.memory.id] });
    assert.equal(auditedBatches.length, 0, "scheduleEmployeeAudit must debounce instead of firing mid-batch");

    await new Promise((r) => setTimeout(r, 150));
    assert.equal(auditedBatches.length, 1, "coalesced debounce must trigger exactly 1 model call");
    assert.deepEqual(auditedBatches[0].ids.sort(), [a.memory.id, b.memory.id].sort());

    // Scheduling and closing before debounce expires must cancel the timer with 0 LLM calls.
    auditor.scheduleEmployeeAudit("emp2", { force: true });
    await new Promise((r) => setTimeout(r, 15));
    await auditor.close();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(auditedBatches.length, 1, "close() must clear pending debounce timers without firing");
  } finally {
    await auditor.close();
  }
});

test("memory audits bound model concurrency and cancel same-tick corrections during snapshot and FIFO wait", async () => {
  const now = 1_750_000_000_000;
  const memories: MemoryRecord[] = [];
  const memory = proposeMemory(memories, { claim: "网关日志位于 /data/old", kind: "environment", origin: "model_chat" }, now);
  assert(memory.ok);
  const employees = Object.fromEntries(["a", "b", "c", "d"].map(id => [id, { id, ownerId: "u", instruction: "", memories: structuredClone(memories) }]));
  const started: string[] = [];
  const signals: AbortSignal[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const harness = createHarness({ now: () => now, employees, runModel: async req => {
    started.push(req.employeeId);
    signals.push(req.signal);
    await gate;
    return undefined;
  } });
  const auditor = new MemoryAuditor(harness.deps);
  const correct = (id: string) => auditor.auditAgainstCorrection(id, "路径不对", [memory.memory.id]);
  try {
    const early = correct("d");
    auditor.cancelEmployee("d");
    await early;
    assert.deepEqual(started, []);
    const pending = [correct("a"), correct("a"), correct("b"), correct("c")];
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(started, ["a", "a"]);
    auditor.cancelEmployee("a");
    auditor.cancelEmployee("b");
    assert.ok(signals.every(s => s.aborted));
    release();
    await Promise.all(pending);
    assert.deepEqual(started, ["a", "a", "c"]);
  } finally {
    release();
    await auditor.close();
  }
});

test("repeated audit events merge ids without sliding the deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 1_750_000_000_000;
  const harness = createHarness({ employees: {}, now: () => now, runModel: async () => undefined });
  const auditor = new MemoryAuditor(harness.deps, { debounceMs: 100 });
  const batches: string[][] = [];
  auditor.auditEmployeeNow = async (_id, opts) => { batches.push(opts?.memoryIds || []); return undefined; };
  auditor.scheduleEmployeeAudit("a", { memoryIds: ["first"] });
  now += 80;
  t.mock.timers.tick(80);
  auditor.scheduleEmployeeAudit("a", { memoryIds: ["last"] });
  t.mock.timers.tick(20);
  assert.deepEqual(batches, [["first", "last"]]);
  await auditor.close();
});
