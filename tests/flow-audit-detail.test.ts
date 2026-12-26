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

test("historical stored audit attempts retain grouping and model redaction; scope metadata never leaks material",async t=>{
  const store=await Store.open(":memory:");t.after(()=>store.close());
  const root=await store.newSession({ownerId:"member1",employeeId:"e1",taskId:"t",asyncCoordinator:true});
  await store.save("employee","e1",{ownerId:"member1"});
  const at=1798080000000;
  const groups=["review-"+"a".repeat(60)+"8080","review-"+"b".repeat(64)];
  const ids=[1,2,3].map(i=>"0000000000"+i+"-0000000"+i+"-00000000-0000-4000-8000-00000000000"+i);
  const one=await store.append(root.id,{role:"assistant",calls:[{id:"first",name:"task_complete",arguments:{summary:"核对初稿"}}]});
  const fail=await store.append(root.id,{role:"tool",name:"task_complete",callId:"first",text:JSON.stringify({ok:false,code:"delivery_evidence_missing",missing:["缺少监听端口"]}),diagnostics:{attempts:1,deliveryReview:[{flowCallId:ids[0],section:1,retry:false,elapsedMs:20,inputChars:50,model:"p/secret-audit-judge",outcome:"received",verdict:"gaps",hostDecision:{basis:"receipts",refCount:0,missingCount:1}}]}});
  const read=await store.append(root.id,{role:"tool",name:"read",text:"port=8080"});
  const two=await store.append(root.id,{role:"assistant",calls:[{id:"second",name:"task_complete",arguments:{summary:"核对修订稿"}}]});
  const final=await store.append(root.id,{role:"tool",name:"task_complete",callId:"second",text:JSON.stringify({ok:true,review:{basis:"receipts",refs:["main#"+read.seq]}}),diagnostics:{attempts:2,deliveryReview:[
    {flowCallId:ids[1],section:1,retry:false,elapsedMs:10,inputChars:50,model:"p/secret-audit-judge",outcome:"received"},
    {flowCallId:ids[2],section:1,retry:false,elapsedMs:20,inputChars:51,model:"p/secret-audit-judge",outcome:"received",verdict:"passed",hostDecision:{basis:"receipts",refCount:1,missingCount:0}}]}});
  for(const [i,id] of ids.entries()){
    const group=groups[i?1:0];
    await store.save("flow-call:"+root.id,id,{id,role:"audit",at:at+i,endedAt:at+i+20,anchor:i?two.seq:one.seq,status:"returned",reviewGroupId:group,reviewGroupKind:"delivery"});
    await store.save(flowAuditKind(root.id),id,{id,role:"audit",mode:i===2?"read_continuation":"review",at:at+i,endedAt:at+i+20,status:"returned",model:"p/secret-audit-judge",providerScope:"system",input:"Synthetic historical input port=8080",thinking:"Historical only",parsedReply:i===1?{kind:"read_request",command:"READ main#"+read.seq}:{kind:"verdict",passed:i===2,basis:"receipts",refs:i===2?["main#"+read.seq]:[],missing:i?[]:["缺少监听端口"]}});
  }
  for(const [i,id] of groups.entries())await store.save("flow-review:"+root.id,id,{id,kind:"delivery",at:at+i,endedAt:at+i+100,status:"returned",verdict:i?"passed":"gaps",token:"historical-host-token"});
  const flow=await readFlowCalls(store,root.id),last=await store.lastSeq(root.id);
  assertCleanAuditFlow(flow,last,"/private/historical");
  assert(JSON.stringify(flow).includes("8080"),"legitimate timestamp/digest digits are not a leaked port");
  assert.throws(()=>assertCleanAuditFlow({...flow,calls:[Object.assign({},flow.calls[0],{input:"secret-audit-judge"}),...flow.calls.slice(1)]},last,"/private/historical"));
  assert.throws(()=>assertCleanAuditFlow({...flow,calls:[{...flow.calls[0],anchor:8080},...flow.calls.slice(1)]},last,"/private/historical"));
  const summaries=await buildFlowCallSummaries(store,root,flow.calls);
  assert.equal(summaries[ids[0]].verdict,"gaps");
  assert.equal(summaries[ids[1]].verdict,"read_request");
  assert.equal(summaries[ids[2]].verdict,"passed");
  const stages=flowCallStages({...flow,summaries});
  assert.equal(stages.length,2);assert.equal(stages[1].reviewMembers.length,2);
  const member=await readFlowCallDetail(store,root,ids[0],{id:"member1",role:"operator"});
  assert(member&&member.mode!=="advisor");
  assert(!JSON.stringify(member).includes("secret-audit-judge"));
  assert.equal(member.jumpSeq,fail.seq);
  const admin=await readFlowCallDetail(store,root,ids[2],{id:"admin",role:"admin"});
  assert(admin&&admin.mode!=="advisor");assert.equal(admin.model,"p/secret-audit-judge");assert.equal(admin.jumpSeq,final.seq);
  assert(admin.submission.finalOutcome && "refs" in admin.submission.finalOutcome);
  assert.equal(admin.submission.finalOutcome.refs?.[0]?.sessionId,root.id);
  await store.clearSessionHistory(root.id);
  assert.deepEqual(await store.objects(flowAuditKind(root.id)),[]);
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
