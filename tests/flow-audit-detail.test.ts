import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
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
import { browserFixtureResult } from "./browser-fixture-result";

// The unprivileged flow index is metadata, not an audit material export.
// Assert its complete schema, values and synthetic private markers. Bare "8080"
// is not a secret identifier: legitimate timestamps and opaque IDs may include it.
function assertCleanAuditFlow(flow: Awaited<ReturnType<typeof readFlowCalls>>, lastSeq: number, privateDir: string) {
  const digestId = /^review-[0-9a-f]{64}$/;
  const callId = /^[0-9a-z]{11}-[0-9a-z]{8}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  assert.deepEqual(Object.keys(flow).sort(), ["calls","reviewGroups","truncated"]);
  assert.equal(flow.truncated, false);
  assert.equal(flow.calls.length, 3);
  const groupIds = new Set<string>();
  for (const call of flow.calls) {
    const keys = ["anchor","at","endedAt","id","reviewGroupId","reviewGroupKind","role","status"];
    if (call.retry !== undefined) { keys.push("retry"); assert.equal(call.retry,true); }
    assert.deepEqual(Object.keys(call).sort(), keys.sort(), "raw call metadata must not gain content-bearing or unapproved fields");
    assert.match(call.id,callId);
    assert.match(call.reviewGroupId || "",digestId);
    groupIds.add(call.reviewGroupId!);
    assert.equal(call.reviewGroupKind,"delivery");
    assert.equal(call.role,"audit");
    assert.equal(call.status,"returned");
    assert.ok(Number.isSafeInteger(call.anchor) && call.anchor >= 0 && call.anchor <= lastSeq);
    assert.ok(Number.isSafeInteger(call.at) && call.at > 0);
    assert.ok(Number.isSafeInteger(call.endedAt) && call.endedAt! >= call.at);
  }
  assert.equal(groupIds.size,2);
  assert.deepEqual(Object.keys(flow.reviewGroups!).sort(), [...groupIds].sort());
  for (const [id,group] of Object.entries(flow.reviewGroups!)) {
    assert.deepEqual(Object.keys(group).sort(), ["at","endedAt","id","kind","status","verdict"],
      "group metadata must not gain provider text, token, path or auth material");
    assert.equal(group.id,id);
    assert.match(id,digestId);
    assert.equal(group.kind,"delivery");
    assert.equal(group.status,"returned");
    assert.ok(group.verdict==="passed" || group.verdict==="gaps");
    assert.ok(Number.isSafeInteger(group.at) && group.at > 0);
    assert.ok(Number.isSafeInteger(group.endedAt) && group.endedAt! >= group.at);
  }
  const serialized = JSON.stringify(flow);
  for (const marker of ["secret-audit-judge","https://unused.test",privateDir,"config.json","port.json",
    "port=8080",'"port":8080',"监听端口","version=2.4.0","核对初稿","复核修订稿"])
    assert.ok(!serialized.includes(marker), "private model/URL/file/receipt or audit text must not enter the flow index: "+marker);
}

for (const collisionClock of [false,true]) test("Engine persists redacted delivery audit details across READ, refusal, and approval while keeping non-admin model redaction and clean flow-calls"+(collisionClock?" / harmless timestamp and opaque-ID digits":""), { timeout: 30000 }, async (t) => {
  if (collisionClock) {
    const nativeNow=Date.now, start=nativeNow();
    // Real Engine call timing, with a monotonic epoch shifted to contain 8080.
    // This reliably fails the old whole-JSON bare-substring assertion.
    t.mock.method(Date,"now",()=>1798080000000+nativeNow()-start);
  }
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
    await emp.updateProfile(p => { p.deliveryReviewEnabled = true; });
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
    const { readAuditInputManifest } = await import("../server/core/audit-input-archive");
    const auditRoot = await store.session(task.workSession);
    for (const call of flow.calls) {
      const manifest = await readAuditInputManifest(store, auditRoot, call.id);
      assert.ok(manifest?.state === "recorded", "real engine call archives visible inputs");
      assert.ok(manifest.components.some(c => c.source === "input"));
    }
    const lastSeq = await store.lastSeq(task.workSession);
    assertCleanAuditFlow(flow,lastSeq,dir);
    if (collisionClock) {
      assert.ok(flow.calls.some(c=>String(c.at).includes("8080")), "real metadata contains the formerly forbidden timestamp digits");
      assert.ok(JSON.stringify(flow).includes("8080"), "the old whole-JSON digit check would reject this valid index");
      // A cryptographic digest can also contain these four digits, independently of input content.
      const safe = structuredClone(flow);
      const oldGroup = safe.calls[0].reviewGroupId!;
      const collisionId = "review-"+"a".repeat(60)+"8080";
      const group = safe.reviewGroups![oldGroup];
      delete safe.reviewGroups![oldGroup];
      safe.reviewGroups![collisionId] = {...group,id:collisionId};
      for (const call of safe.calls) if (call.reviewGroupId===oldGroup) call.reviewGroupId=collisionId;
      assertCleanAuditFlow(safe,lastSeq,dir);
      // Negative controls: content leaked under a new field, disguised under an
      // allowed identity, as a raw numeric port, or inside a group is rejected.
      assert.throws(()=>assertCleanAuditFlow({...safe,port:8080} as typeof safe,lastSeq,dir));
      assert.throws(()=>assertCleanAuditFlow({...safe,calls:[{...safe.calls[0],id:"port=8080"},...safe.calls.slice(1)]},lastSeq,dir));
      assert.throws(()=>assertCleanAuditFlow({...safe,calls:[Object.assign({},safe.calls[0],{input:"secret-audit-judge"}),...safe.calls.slice(1)]},lastSeq,dir));
      assert.throws(()=>assertCleanAuditFlow({...safe,calls:[{...safe.calls[0],anchor:8080},...safe.calls.slice(1)]},lastSeq,dir));
      assert.throws(()=>assertCleanAuditFlow({...safe,reviewGroups:{...safe.reviewGroups,[collisionId]:Object.assign({},safe.reviewGroups![collisionId],{token:"https://unused.test:8080"})}},lastSeq,dir));
    }

    // 2. Summaries enrich StageFlowTree nodes with verdict preview & jumpSeq
    const rootSession = await store.session(task.workSession);
    const summaries = await buildFlowCallSummaries(store, rootSession, flow.calls);
    const stages = flowCallStages({ ...flow, summaries });
    assert.equal(stages.length, 2, "a refused submission and a new submission are two stages, not three transports");
    assert.equal(stages[0].callVerdict, "gaps");
    assert.equal(stages[1].callVerdict, "passed");
    assert.equal(stages[0].reviewMembers.length, 1);
    assert.equal(stages[1].reviewMembers.length, 2);
    assert.notEqual(flow.calls[0].reviewGroupId, flow.calls[1].reviewGroupId);
    assert.equal(flow.calls[1].reviewGroupId, flow.calls[2].reviewGroupId);
    assert.equal(flow.reviewGroups![flow.calls[1].reviewGroupId!].verdict, "passed");
    assert.match(stages[0].reviewMembers[0].preview, /1 项缺口/);
    assert.equal(stages[1].reviewMembers[0].callVerdict, "read_request");
    assert.match(stages[1].reviewMembers[0].preview, /只读补查 READ main#/);
    assert.equal(stages[1].reviewMembers[1].callVerdict, "passed");
    assert.match(stages[1].reviewMembers[1].preview, /审计通过/);
    assert.ok(Number.isFinite(stages[0].jumpSeq) && stages[1].jumpSeq > stages[0].jumpSeq);

    // 3. Non-admin owner reads full concrete audit content with opaque system model redacted
    const firstForMember = await readFlowCallDetail(store, rootSession, flow.calls[0].id, { id: "member1", role: "operator" });
    assert.ok(firstForMember && firstForMember.mode !== "advisor");
    assert.equal(firstForMember.verdict, "gaps");
    assert.equal(firstForMember.model, OPAQUE_ADMIN_MODEL_LABEL);
    assert.equal(firstForMember.attempt?.model, OPAQUE_ADMIN_MODEL_LABEL);
    assert.ok(!JSON.stringify(firstForMember).includes("secret-audit-judge"));
    assert.ok(firstForMember.submission.outcome?.verdict === "gaps");
    assert.equal(firstForMember.submission.outcome.missingCount, 1);
    assert.ok(firstForMember.submission.finalOutcome?.verdict === "gaps");
    assert.deepEqual(firstForMember.submission.finalOutcome.missing, ["尚未读取 port.json 核实监听端口号 8080，请补充读取后交付。"]);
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
    assert.ok(thirdForAdmin.submission.outcome?.verdict === "passed");
    assert.ok((thirdForAdmin.submission.outcome.refCount || 0) >= 1);
    assert.deepEqual(thirdForAdmin.submission.outcome?.refs, []);
    assert.ok(thirdForAdmin.submission.finalOutcome?.verdict === "passed");
    assert.equal(thirdForAdmin.submission.finalOutcome.refs?.[0].sessionId, task.workSession);
    assert.equal(thirdForAdmin.submission.finalOutcome.refs?.[0].tool, "read");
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

test("historical traces without exact attempt IDs retain their proposal, not guessed verdicts or citations", async () => {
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
    assert.equal(detail.verdict, "unknown");
    assert.equal(detail.jumpSeq, completeToolMsg.seq);
    assert.equal(detail.model, undefined);
    assert.equal(detail.transcript.historicalOnly, true);
    assert.equal(detail.submission.summary, "api-pod 运行正常");
    assert.match(detail.submission.deliverable || "", /部署核查报告/);
    assert.equal(detail.submission.outcome, undefined);
    assert.equal(detail.submission.finalOutcome, undefined);
    assert.equal(detail.attempt, undefined);
    assert.ok(!JSON.stringify(detail.submission.caveats).includes("[阶段审计"), "internal phase-audit tags are humanized");
  } finally {
    await store.close();
  }
});

test("same-anchor audit calls show only exact host decisions, never a model PASS or sibling's overall result", async t => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  const root = await store.newSession({ cwd: process.cwd() });
  const other = await store.newSession({ cwd: process.cwd() });
  await store.append(root.id, { role: "user", text: "fixture" });
  const receipt = await store.append(root.id, { role: "tool", name: "read", text: "fixture receipt" });
  const ref = "main#" + receipt.seq;
  const ids = ["early", "rejected", "reread", "accepted", "duplicate", "preview"];
  for (const [index, id] of ids.entries()) {
    await store.save("flow-call:" + root.id, id, { id, role: "audit", at: index + 1, anchor: 1, status: "returned" });
    const parsedReply = id === "reread" ? { kind: "read_request", command: "READ " + ref }
      : id === "preview" ? { kind: "preview", safe: true, facts: [{ text: "fixture fact", refs: [ref] }] }
      : { kind: "verdict", passed: true, basis: "receipts", refs: [ref], missing: [] };
    await store.save(flowAuditKind(root.id), id, { id, role: "audit", mode: id === "preview" ? "preview" : "review",
      at: index + 1, status: "returned", parsedReply });
  }
  const viewer = { id: "u", role: "operator" };
  const get = async (id: string) => {
    const d = await readFlowCallDetail(store, root, id, viewer);
    assert.ok(d && d.mode !== "advisor");
    return d;
  };
  assert.equal((await get("early"))?.verdict, "unknown");
  assert.equal((await get("early"))?.submission?.outcome, undefined);
  const base = { section: 1, retry: false, inputChars: 30, elapsedMs: 10, outcome: "received" } as const;
  const mark = (flowCallId: string, overrides: object = {}) => ({...base, flowCallId, ...overrides});
  const tries = [
    // The order deliberately differs from call creation/return order.
    mark("accepted", { verdict: "passed", hostDecision: { basis: "receipts", refCount: 1, missingCount: 0 } }),
    mark("duplicate", { verdict: "passed" }),
    mark("reread"), mark("rejected", { outcome: "failed", failure: "invalid_refs" }),
    mark("duplicate", { verdict: "gaps" }),
    { ...base, verdict: "passed" }, // Unlinked historical result is not a match.
  ];
  await store.append(root.id, { role: "tool", name: "task_complete", text: JSON.stringify({ ok: true, review: { basis: "receipts", refs: [ref] } }),
    diagnostics: { attempts: tries.length, deliveryReview: tries as any } });
  await store.append(other.id, { role: "tool", name: "task_complete", text: '{"ok":true}',
    diagnostics: { attempts: 1, deliveryReview: [mark("early", { verdict: "passed" })] as any } });
  const calls = (await readFlowCalls(store, root.id)).calls;
  const summaries = await buildFlowCallSummaries(store, root, calls);
  assert.equal(summaries.early.verdict, "unknown");
  assert.equal(summaries.rejected.verdict, "unavailable");
  assert.equal(summaries.reread.verdict, "read_request");
  assert.equal(summaries.accepted.verdict, "passed");
  assert.equal(summaries.duplicate.verdict, "unknown");
  assert.equal(summaries.preview.verdict, "preview");
  assert.match(summaries.preview.preview || "", /宿主验收未归档/);
  assert.equal((await get("early"))?.submission?.outcome, undefined);
  assert.equal((await get("early"))?.submission?.finalOutcome, undefined);
  const rejected = await get("rejected");
  assert.equal(rejected?.verdict, "unavailable");
  assert.equal(rejected?.transcript?.parsedReply?.kind, "verdict");
  assert.equal(rejected?.submission?.outcome?.verdict, "unavailable");
  assert.deepEqual(rejected?.submission?.outcome?.refs, []);
  assert.equal(rejected?.submission?.finalOutcome?.verdict, "passed"); // overall, not the rejected call
  assert.equal((await get("reread"))?.submission?.outcome, undefined);
  const accepted = await get("accepted");
  assert.ok(accepted.submission.outcome?.verdict === "passed");
  assert.equal(accepted.submission.outcome.refCount, 1);
  assert.deepEqual(accepted?.submission?.outcome?.refs, []);
  assert.ok(accepted.submission.finalOutcome?.verdict === "passed");
  assert.equal(accepted.submission.finalOutcome.refs?.[0]?.ref, ref);
  assert.equal(accepted?.attempt?.flowCallId, "flow:accepted");
  assert.equal((await get("duplicate"))?.attempt, undefined);
});

test("synthetic legacy receipt retains only its own explicit outcome, without borrowing overall references", async t => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  const root = await store.newSession({ cwd: process.cwd() });
  const receipt = await store.append(root.id, { role: "tool", name: "task_complete",
    text: JSON.stringify({ ok: true, review: { basis: "receipts", refs: ["main#1"] } }),
    diagnostics: { attempts: 2, deliveryReview: [
      { section: 1, retry: false, inputChars: 10, elapsedMs: 12, outcome: "received" },
      { section: 1, retry: false, inputChars: 11, elapsedMs: 13, outcome: "received", verdict: "passed" },
    ] } });
  const first = await readFlowCallDetail(store, root, "audit-receipt-" + receipt.seq + "-0", { id: "u", role: "operator" });
  const last = await readFlowCallDetail(store, root, "audit-receipt-" + receipt.seq + "-1", { id: "u", role: "operator" });
  assert.ok(first && first.mode !== "advisor" && last && last.mode !== "advisor");
  assert.equal(first.verdict, "unknown");
  assert.equal(first?.submission?.outcome, undefined);
  assert.equal(last?.verdict, "passed");
  assert.deepEqual(last?.submission?.outcome?.refs, []);
});

test("only exact legacy author+receipt can merge historical audit calls; pending is never an accepted submission", async t => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  const root = await store.newSession({ cwd: process.cwd() });
  const first = await store.append(root.id, { role: "assistant", calls: [{id:"legacy-author",name:"task_complete",arguments:{summary:"第一稿"}}] });
  for (const [i,id] of ["legacy-1","legacy-2","unknown-same-anchor","other-revision","preview"].entries()) {
    await store.save("flow-call:" + root.id,id,{id,role:"audit",at:i+10,anchor:first.seq,status:"returned"});
    if(id==="preview")await store.save(flowAuditKind(root.id),id,{id,role:"audit",mode:"preview",at:i+10,status:"returned"});
  }
  const attempt=(id:string)=>({section:1,retry:false,inputChars:10,elapsedMs:1,outcome:"received" as const,flowCallId:id});
  const receipt=await store.append(root.id,{role:"tool",name:"task_complete",callId:"legacy-author",
    text:JSON.stringify({ok:true,code:"delivery_review_pending"}),diagnostics:{attempts:3,deliveryReview:[attempt("legacy-1"),attempt("legacy-2"),attempt("preview")]}});
  await store.append(root.id,{role:"assistant",calls:[{id:"other-author",name:"task_complete",arguments:{summary:"第二稿"}}]});
  await store.append(root.id,{role:"tool",name:"task_complete",callId:"other-author",text:JSON.stringify({ok:false,code:"delivery_evidence_missing"}),
    diagnostics:{attempts:1,deliveryReview:[attempt("other-revision")]}});
  const flow=await readFlowCalls(store,root.id), summaries=await buildFlowCallSummaries(store,root,flow.calls);
  assert.equal(summaries["legacy-1"].reviewGroupId,"legacy-review-"+receipt.seq);
  assert.equal(summaries["legacy-2"].reviewGroupId,summaries["legacy-1"].reviewGroupId);
  assert.equal(summaries["unknown-same-anchor"].reviewGroupId,undefined);
  assert.equal(summaries.preview.reviewGroupId,undefined);
  assert.notEqual(summaries["other-revision"].reviewGroupId,summaries["legacy-1"].reviewGroupId);
  const stages=flowCallStages({...flow,summaries});
  assert.equal(stages.length,4);
  assert.equal(stages[0].reviewMembers.length,2);
  assert.equal(stages[0].callVerdict,"unknown");
  const detail=await readFlowCallDetail(store,root,"legacy-1",{id:"u",role:"operator"});
  assert.ok(detail && detail.mode!=="advisor");
  assert.equal(detail.submission.finalOutcome?.verdict,"pending");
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
        { id: "audit-2", role: "audit", at: 1735000030000, endedAt: 1735000035000, anchor: 6, status: "returned", retry: false },
        { id: "audit-3", role: "audit", at: 1735000031000, endedAt: 1735000032000, anchor: 6, status: "returned" }
      ],
      summaries: {
        "audit-1": { verdict: "gaps", jumpSeq: 4, preview: "退回补证 · 1 项缺口：缺少退款金额核对回执" },
        "audit-2": { verdict: "passed", jumpSeq: 7, preview: "审计通过 · 核实回执 1 条" },
        "audit-3": { verdict: "unknown", jumpSeq: 7, preview: "模型返回通过 · 无确切宿主判定" }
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
        input: "goal: 请核对支付与退款流水",
        inputArchiveAvailable: true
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
        outcome: { verdict: "passed", basis: "receipts", refCount: 1, refs: [], missing: [] },
        finalOutcome: {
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
    },
    "audit-3": {
      call: { id: "audit-3", flowCallId: "flow:audit-3", role: "audit", status: "returned", at: 1735000031000, anchor: 6 },
      rootSessionId: "s-main", mode: "review", verdict: "unknown",
      summaryText: "模型返回通过 · 无确切宿主判定",
      submission: {},
      transcript: { historicalOnly: false, parsedReply: { kind: "verdict", passed: true, basis: "receipts", refs: ["R1"], missing: [] },
        reply: "REVIEW\tPASS\nBASIS\treceipts\nREFS\tR1\nEND" }
    }
  };

  // One additional real logical review with two actual transport calls.
  // Its first transport is an incomplete READ, second returns a verdict.
  const groupId = "review-ui-fixture";
  sessionPayload.flow.calls.push(
    { id: "audit-4", role: "audit", at: 1735000040000, endedAt: 1735000040100, anchor: 8, status: "returned", reviewGroupId:groupId, reviewGroupKind:"delivery" },
    { id: "audit-5", role: "audit", at: 1735000040120, endedAt: 1735000041000, anchor: 8, status: "returned", reviewGroupId:groupId, reviewGroupKind:"delivery", retry:true }
  );
  sessionPayload.flow.reviewGroups = { [groupId]:{id:groupId,kind:"delivery",at:1735000040000,endedAt:1735000041000,status:"returned",verdict:"passed"} };
  sessionPayload.flow.summaries["audit-4"]={verdict:"read_request",readStep:1,preview:"第 1 次补读 · READ main#3"};
  sessionPayload.flow.summaries["audit-5"]={verdict:"passed",backup:true,preview:"备用模型 · 宿主接受判定"};
  auditDetails["audit-4"]={...auditDetails["audit-3"],call:{id:"audit-4",flowCallId:"flow:audit-4",role:"audit",status:"returned",anchor:8,
    at:1735000040000,endedAt:1735000040100},mode:"read_continuation",verdict:"read_request",summaryText:"内部补读 READ main#3",
    transcript:{historicalOnly:false,reply:"READ main#3",parsedReply:{kind:"read_request",command:"READ main#3"}}};
  auditDetails["audit-5"]={...auditDetails["audit-2"],call:{id:"audit-5",flowCallId:"flow:audit-5",role:"audit",status:"returned",
    anchor:8,at:1735000040120,endedAt:1735000041000},backup:true,summaryText:"独立复核组终态",submission:{},attempt:undefined,attempts:[],
    transcript:{historicalOnly:false,reply:"VISIBLE-GROUP-FINAL"}};

  async function api(path, method = "GET") {
    apiCalls.push(path);
    const u = new URL(path, "http://vega.local");
    const flowId = u.searchParams.get("flowCall");
    if (u.searchParams.get("auditInput")) {
      check(u.pathname === "/debug/sessions/s-main" && flowId === "audit-1", "archive must use exact debug root/call");
      if(u.searchParams.get("auditInput")==="manifest") return {state:"recorded",savedChars:123,originalChars:150,historyOmitted:1,components:[
        {index:1,source:"input",role:"user",pages:2,savedChars:123,originalChars:123},
        {index:2,source:"history",role:"assistant",pages:0,savedChars:0,originalChars:27,omitted:"sensitive_content"}
      ]};
      const page=Number(u.searchParams.get("page")), component=Number(u.searchParams.get("component"));
      return {component,page,pages:2,text:"archive fixture page "+page};
    }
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
      render: () => h(EmployeeSessionView, { api, sessionId: "s-main", revision: 1, admin:true })
    });
    app.use(vaporInteropPlugin);
    app.config.errorHandler = (err) => errors.push(String(err));
    app.mount(host);
    await settle();

    let aside = host.querySelector(".stage-flow-aside");
    check(aside, "StageFlowTree sidebar did not mount");
    const reopenFlow = async () => {
      if (innerWidth <= 960) {
        const toggle=host.querySelector('button[aria-label="切换执行流程树"]');
        if(toggle?.getAttribute("aria-pressed")==="false"){toggle.click();await settle();}
        aside=host.querySelector(".stage-flow-aside");
        check(aside, "mobile graph overlay did not reopen");
      }
    };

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
    const archiveBox=detailView.querySelector("[aria-label='完整送审入参归档']");
    check(archiveBox && !apiCalls.some(p=>p.includes("auditInput=")), "archive must not load eagerly");
    archiveBox.querySelector("button").click(); await settle();
    check(archiveBox.textContent.includes("含敏感字段") && archiveBox.textContent.includes("123 / 原始 150"),"missing archive loss/size metadata");
    [...archiveBox.querySelectorAll("button")].find(b=>b.textContent.includes("查看原文")).click(); await settle();
    check(archiveBox.querySelector("pre").textContent==="archive fixture page 0","first archive page");
    [...archiveBox.querySelectorAll("button")].find(b=>b.textContent==="下一页").click(); await settle();
    check(archiveBox.querySelector("pre").textContent==="archive fixture page 1" && !archiveBox.textContent.includes("archive fixture page 0"),"archive page should replace view without giant concatenation");

    // Toggle "全部展开" to verify thinking & input folds open cleanly
    const expandBtn = [...host.querySelectorAll("button")].find(b => b.textContent.trim() === "全部展开");
    check(expandBtn, "Expand all button missing");
    expandBtn.click();
    await settle();
    check(detailView.textContent.includes("检查 ledger.csv 回执发现 refund=50 未在初稿出现"), "Audit thinking did not expand");

    // 2) Switch StageFlowTree to 列表 mode and click the 2nd 交付审计 row (audit-2, passed)
    await reopenFlow();
    const listTab = [...aside.querySelectorAll("[role='tab']")].find(b => b.textContent.trim() === "列表");
    check(listTab, "List tab missing");
    listTab.click();
    await settle();

    const auditButtons = [...aside.querySelectorAll(".list-stage-btn.audit")];
    check(auditButtons.length === 4, "Three standalone + one logical review, got " + auditButtons.length);
    // Default newestFirst=true puts audit-2 first
    const secondAuditBtn = auditButtons.find(b => b.textContent.includes("审计通过")) || auditButtons[0];
    secondAuditBtn.click();
    await settle();

    check(apiCalls.some(p => p.includes("flowCall=audit-2")), "List click did not request flowCall=audit-2");
    if(innerWidth > 960) check(secondAuditBtn.classList.contains("current"), "Clicked 交付审计 row is not highlighted as current");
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

    // A parsed PASS with no linked host verdict must not render the pass card/ref chips.
    await reopenFlow();
    const unknown = [...aside.querySelectorAll(".list-stage-btn.audit")].find(b => b.textContent.includes("无确切宿主判定"));
    check(unknown, "Unlinked model PASS was not labelled unknown");
    unknown.click();
    await settle();
    const current = host.querySelector("[data-testid='flow-call-detail-view']");
    check(current && current.textContent.includes("模型原始判定：通过") && current.textContent.includes("无确切宿主判定"), "Unknown model PASS details missing");
    check(!current.querySelector(".audit-pass-box") && !current.querySelector(".ref-chip"), "Unlinked model PASS was presented as a verified pass");

    // 4) Group is one node but every real child is navigable, including READ.
    await reopenFlow();
    const grouped = [...aside.querySelectorAll(".list-stage-btn.audit")].find(b=>b.textContent.includes("2 次内部调用"));
    check(grouped,"Missing grouped audit list stage");
    grouped.click(); await settle();
    check(apiCalls.some(p=>p.includes("flowCall=audit-5")),"group opens actual latest child ID");
    const groupCard=host.querySelector("[data-testid='review-flow-group']");
    check(groupCard && groupCard.textContent.includes("同一复核阶段"),"Missing group overview");
    const groupMembers=groupCard.querySelector("details");
    check(groupMembers&&!groupMembers.open,"internal calls should be expandable");
    groupMembers.querySelector("summary").click();await settle();
    check(groupMembers.querySelectorAll("li").length===2,"exact group members were lost");
    groupMembers.querySelector("button").click();await settle();
    check(apiCalls.some(p=>p.includes("flowCall=audit-4")),"group child READ click did not resolve actual call");
    check(host.querySelector("[data-testid='flow-call-detail-view']").textContent.includes("内部补读 READ main#3"),"exact READ detail absent");
    check(!apiCalls.some(p=>p.includes("flowCall=flow-review")||p.includes("flowCall=review-ui-fixture")),"synthetic group ID sent as raw call");
    await reopenFlow();
    check([...aside.querySelectorAll(".list-stage-btn.audit")].some(b=>b.classList.contains("current")&&b.textContent.includes("2 次内部调用")),"child selection did not keep its logical group highlighted");
    check(document.documentElement.scrollWidth<=innerWidth+1,"mobile horizontal overflow");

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
    for (const width of [1280,390]) {
      const outcome = await browserFixtureResult(chromeBinary!, `http://127.0.0.1:${address.port}/`,
        join(dir,"profile-"+width), {width,height:860,timeoutMs:40000});
      assert.equal(outcome,"PASS","viewport "+width+": "+outcome);
    }
  } finally {
    if (server.listening) await new Promise<void>((r) => server.close(() => r()));
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
