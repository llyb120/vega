import { test } from "node:test";
import assert from "node:assert/strict";
import {
  nextStepOutputAt,
  resolveStepOutputIndex,
  stepOutputTimeline,
  stepOutputTitle,
  stepSummary,
} from "../shared/step-output.js";
import { artifactLabel, DELIVERY } from "../shared/artifact-annotations";

const sharedPlanStepLabel = "输出详版调研报告、详版测试用例、详版改动方案三份独立产物";

const historicalFiveOutputs = [
  {
    step: 5,
    label: sharedPlanStepLabel,
    at: 1798104601250,
    text: "# 详版调研报告｜【PC情报】【优化】对roblox页面做优化\n\n- 需求单：1120427644141328767\n\n---\n\n正文小节分隔线不应拆分单条产物。",
  },
  {
    step: 5,
    label: sharedPlanStepLabel,
    at: 1798164242882,
    text: "# 详版调研报告（修订版 v2）｜【PC情报】【优化】对roblox页面做优化\n\n修订内容 v2。",
  },
  {
    step: 5,
    label: sharedPlanStepLabel,
    at: 1798165437609,
    text: "# 详版测试用例（定稿）｜【PC情报】【优化】对roblox页面做优化\n\nTC-01 ~ TC-20。",
  },
  {
    step: 5,
    label: sharedPlanStepLabel,
    at: 1798165474387,
    text: "# 详版改动方案（定稿）｜【PC情报】【优化】对roblox页面做优化\n\n改动范围与回滚方案。",
  },
  {
    step: 5,
    label: sharedPlanStepLabel,
    at: 1798165497290,
    text: "# 详版调研报告（定稿 v3）｜【PC情报】【优化】对roblox页面做优化\n\n跨度口径 B 定稿。",
  },
];

test("stepOutputTimeline splits historical same-step records into newest-first independent nodes using H1 titles without mutating input or guessing diffs", () => {
  const snapshot = structuredClone(historicalFiveOutputs);
  const entries = stepOutputTimeline(historicalFiveOutputs, "tc0052405719d443891db919e306a36af");

  assert.deepEqual(historicalFiveOutputs, snapshot, "source array must never be mutated or reversed in place");
  assert.equal(entries.length, 5);
  assert.deepEqual(
    entries.map((e) => [e.index, e.number, e.title]),
    [
      [4, 5, "详版调研报告（定稿 v3）｜【PC情报】【优化】对roblox页面做优化"],
      [3, 4, "详版改动方案（定稿）｜【PC情报】【优化】对roblox页面做优化"],
      [2, 3, "详版测试用例（定稿）｜【PC情报】【优化】对roblox页面做优化"],
      [1, 2, "详版调研报告（修订版 v2）｜【PC情报】【优化】对roblox页面做优化"],
      [0, 1, "详版调研报告｜【PC情报】【优化】对roblox页面做优化"],
    ],
  );
  // Historical unlabeled records must not guess version links against adjacent unrelated documents.
  assert.ok(entries.every((e) => e.previous === null && e.canDiff === false));
  // Markdown horizontal rule inside entry 0 remains intact inside that single record.
  assert.ok(entries[4].output.text.includes("---\n\n正文小节分隔线不应拆分单条产物。"));
  assert.ok(!entries[0].output.text.includes("TC-01"));

  // Annotations use 0-based raw indices and show distinct resolved titles.
  const task = { id: "tc0052405719d443891db919e306a36af", stepOutputs: historicalFiveOutputs };
  assert.equal(artifactLabel(task, DELIVERY), "最终结论报告");
  assert.equal(
    artifactLabel(task, 2),
    "第 5 步 · 详版测试用例（定稿）｜【PC情报】【优化】对roblox页面做优化（产物 3）",
  );
});

test("stepOutputTimeline pairs same-step explicitLabel updates across interleaved independent artifacts", () => {
  const outputs = [
    { step: 5, label: "详版调研报告", explicitLabel: true, revisionFamily:"fixture-frame", at: 1000, text: "# 详版调研报告\n初稿 A" },
    { step: 5, label: "详版调研报告", explicitLabel: true, revisionFamily:"fixture-frame", at: 1000, text: "# 详版调研报告（v2）\n修订 B" },
    { step: 5, label: "详版测试用例", explicitLabel: true, revisionFamily:"fixture-frame", at: 2000, text: "# 详版测试用例\n用例 C" },
    { step: 5, label: "详版改动方案", explicitLabel: true, revisionFamily:"fixture-frame", at: 3000, text: "# 详版改动方案\n方案 D" },
    { step: 5, label: "详版调研报告", explicitLabel: true, revisionFamily:"fixture-frame", at: 4000, text: "# 详版调研报告（v3）\n定稿 E" },
  ];

  const entries = stepOutputTimeline(outputs, "t-explicit");
  assert.deepEqual(entries.map((e) => e.index), [4, 3, 2, 1, 0], "identical timestamps still keep deterministic reverse append order");
  assert.deepEqual(entries.map((e) => e.title), [
    "详版调研报告",
    "详版改动方案",
    "详版测试用例",
    "详版调研报告",
    "详版调研报告",
  ]);
  // Entry index 4 (产物 5) links back to index 1 (产物 2), skipping index 2 & 3.
  assert.equal(entries[0].canDiff, true);
  assert.equal(entries[0].previous?.index, 1);
  assert.equal(entries[0].previous?.number, 2);

  // Entry index 3 & 2 have no prior version.
  assert.equal(entries[1].canDiff, false);
  assert.equal(entries[1].previous, null);
  assert.equal(entries[2].canDiff, false);
  assert.equal(entries[2].previous, null);

  // Entry index 1 (产物 2) links back to index 0 (产物 1).
  assert.equal(entries[3].canDiff, true);
  assert.equal(entries[3].previous?.index, 0);
  assert.equal(entries[3].previous?.number, 1);

  // Entry index 0 (产物 1) has no prior version.
  assert.equal(entries[4].canDiff, false);
  assert.equal(entries[4].previous, null);
});

test("stepOutputTitle handles subheadings, code fences, preview-only and file-only outputs cleanly", () => {
  assert.equal(
    stepOutputTitle({ step: 3, label: "产出详版调研报告", text: "### 调研基线\n\n内容" }),
    "产出详版调研报告",
    "H3 subheading must not override step label",
  );
  assert.equal(
    stepOutputTitle({ step: 2, label: "脚本校验", text: "```sh\n# shell comment\necho ok\n```" }),
    "脚本校验",
    "# comment inside a fenced code block is not a first-line H1 heading",
  );
  assert.equal(
    stepOutputTitle({ step: 4, label: "阶段原型", preview: { title: "Roblox 筛选器交互原型", url: "/preview/p1" } }),
    "Roblox 筛选器交互原型",
  );
  assert.equal(
    stepOutputTitle({ step: 4, label: "", files: [{ name: "测试用例.xlsx" }] }),
    "测试用例.xlsx",
  );
});

test("resolveStepOutputIndex and stepSummary preserve index 0, handle recurring truncation via at, and refuse ambiguous jumps", () => {
  const outputs = [
    { step: 1, label: "调研报告", explicitLabel: true, at: 100, text: "v1" },
    { step: 1, label: "调研报告", explicitLabel: true, at: 200, text: "v2" },
    { step: 2, label: "唯一产物", at: 300, text: "body" },
  ];

  // Index 0 must not be treated as falsy.
  assert.equal(resolveStepOutputIndex(outputs, { view: "artifacts", step: 1, label: "调研报告", index: 0, at: 100 }), 0);
  assert.equal(resolveStepOutputIndex(outputs, { view: "artifacts", step: 1, label: "调研报告", index: 1, at: 200 }), 1);

  // Simulated recurring-task rolling splice: index 0 was dropped, former index 1 shifted to 0.
  const truncated = outputs.slice(1);
  assert.equal(
    resolveStepOutputIndex(truncated, { view: "artifacts", step: 1, label: "调研报告", index: 0, at: 100 }),
    -1,
    "spliced-out target must not mis-jump to the newer same-named version",
  );
  assert.equal(
    resolveStepOutputIndex(truncated, { view: "artifacts", step: 1, label: "调研报告", index: 1, at: 200 }),
    0,
    "surviving target relocated via matching timestamp",
  );

  // Legacy messages without index/at: unique match resolves, duplicate step+label refuses to guess.
  assert.equal(resolveStepOutputIndex(outputs, { view: "artifacts", step: 2, label: "唯一产物" }), 2);
  assert.equal(resolveStepOutputIndex(outputs, { view: "artifacts", step: 1, label: "调研报告" }), -1);
  assert.equal(resolveStepOutputIndex(outputs, { view: "artifacts", versionId: "v1", step: 2, label: "唯一产物" }), -1);

  // stepSummary keeps index 0 and at while omitting text, files, preview and private fields.
  const summarized = stepSummary({
    seq: 9,
    role: "assistant",
    text: "已提交初版",
    stepOutput: {
      step: 1,
      label: "调研报告",
      explicitLabel: true,
      index: 0,
      at: 100,
      text: "SECRET_LONG_BODY",
      files: [{ name: "a.zip", url: "/api/files/a" }],
      session: "priv-session",
      ref: 12,
    },
  });
  assert.deepEqual(summarized.stepOutput, {
    step: 1,
    label: "调研报告",
    index: 0,
    at: 100,
    omitted: true,
  });

  // Same-millisecond + same-step + same-label + recurring truncation:
  // monotonic per-task timestamps prevent evicted records from mis-jumping to surviving updates.
  const wallNow = 1798165000000;
  const atFirst = nextStepOutputAt(wallNow, 0);
  const atSecond = nextStepOutputAt(wallNow, atFirst);
  assert.equal(atFirst, 1798165000000);
  assert.equal(atSecond, 1798165000001);
  const sameMsOutputs = [
    { step: 5, label: "详版调研报告", explicitLabel: true, at: atFirst, text: "初稿 A" },
    { step: 5, label: "详版调研报告", explicitLabel: true, at: atSecond, text: "修订 B" },
  ];
  const evictedFirstTarget = { view: "artifacts", step: 5, label: "详版调研报告", index: 0, at: atFirst };
  const survivingSecondTarget = { view: "artifacts", step: 5, label: "详版调研报告", index: 1, at: atSecond };
  assert.equal(resolveStepOutputIndex(sameMsOutputs, evictedFirstTarget), 0);
  assert.equal(resolveStepOutputIndex(sameMsOutputs, survivingSecondTarget), 1);

  const afterRollingSplice = sameMsOutputs.slice(1);
  assert.equal(
    resolveStepOutputIndex(afterRollingSplice, evictedFirstTarget),
    -1,
    "evicted same-millisecond target must return -1 instead of highlighting 修订 B at shifted index 0",
  );
  assert.equal(
    resolveStepOutputIndex(afterRollingSplice, survivingSecondTarget),
    0,
    "surviving same-millisecond update still resolves cleanly after index shift",
  );
  assert.equal(
    nextStepOutputAt(wallNow, atSecond),
    1798165000002,
    "subsequent same-millisecond or clock-skew write never reuses evicted timestamps",
  );
});

test("trusted step families keep mixed publications separate and never pair unbound legacy",()=>{
  const step=(n:number,revisionFamily?:string)=>({step:2,label:"设计",explicitLabel:true,text:"设计"+n,at:n,revisionFamily});
  const outputs=[step(1,"a"),step(2,"b"),step(3,"a"),step(4),step(5)];
  const rows=stepOutputTimeline(outputs,"task");
  assert.deepEqual(rows.map(r=>[r.number,r.previous?.number,r.revision,r.latestRevision]),[[5,undefined,0,0],[4,undefined,0,0],[3,1,2,2],[2,undefined,0,0],[1,undefined,1,2]]);
  assert.equal(resolveStepOutputIndex(outputs,{step:2,label:"设计",at:3,revisionFamily:"b"}),-1);
  assert.equal(stepSummary({stepOutput:{...outputs[0],index:0}}).stepOutput.revisionFamily,"a");
  const legacy=[{...step(1),legacyRevisionScope:"session-a"},{...step(2),legacyRevisionScope:"session-b"},{...step(3),legacyRevisionScope:"session-a"}];
  assert.equal(stepOutputTimeline(legacy,"t")[0].previous?.number,1);
  const raw=[{...step(1),session:"reused"},{...step(2),session:"reused"}];
  assert.equal(stepOutputTimeline(raw,"t",{cycleBoundaryAt:100})[0].previous,null);
});
