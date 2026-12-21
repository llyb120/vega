import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type Message } from "../server/core/store";
import { Context, estimate, ACP_GUIDE } from "../server/core/context";
import { units, protectedStart, promptHistory } from "../server/core/history";
async function fixture(count = 10, size = 6000) {
  const store = await Store.open(":memory:"),
    session = await store.newSession(),
    ctx = await Context.open(store, session.id);
  await store.append(session.id, { role: "user", text: "original requirement" });
  for (let n = 0; n < count; n++) {
    await store.append(session.id, {
            role: "assistant",
            calls: [{ id: "c" + n, name: "read", arguments: { path: "f" + n } }],
          });
    await store.append(session.id, {
            role: "tool",
            callId: "c" + n,
            name: "read",
            text: ("evidence " + n + "\n").repeat(size),
          });
    await store.append(session.id, {
            role: "assistant",
            text: "observed result " + n,
          });
  }
  await store.append(session.id, { role: "user", text: "continue unfinished work" });
  return { store, session, ctx };
}
const summary =
  "Finished inspection: required files were read, relevant evidence and decisions recorded. No changes or external submissions are inferred.";
test("ACP uses stable atomic refs, protects two units and never splits multi-tool calls/results", async () => {
  const { store, session, ctx } = await fixture(5, 100);
  try {
    const all = await store.messages(session.id);
    const atomic = units(all);
    assert.equal(atomic[1].start, 2);
    assert.equal(atomic[1].ref, 3);
    assert.equal(atomic[1].end, 4);
    assert.equal(protectedStart(all), 14);
    assert.match((await ctx.view())[2].text!, /^\[m00003\]/);
    await assert.rejects(async () =>
      await ctx.compress([{ startRef: "m00002", endRef: "m00002", summary }]),
    );
    await assert.rejects(async () =>
      await ctx.compress([{ startRef: "m00015", endRef: "m00015", summary }]),
    );
    const blocks = await ctx.compress([
          { startRef: "m00003", endRef: "m00006", summary },
        ]);
    assert.equal(blocks[0].start, 2);
    assert.equal(blocks[0].end, 7);
    assert.deepEqual(await store.messages(session.id), all);
  } finally {
    await store.close();
  }
});
test("ACP partial range success, 70% benefit guard and minimum summary are enforced", async () => {
  const { store, ctx } = await fixture(7, 100);
  try {
    const blocks = await ctx.compress([
          { startRef: "m00003", endRef: "m00006", summary },
          { startRef: "m00009", endRef: "m00012", summary: "too short" },
        ]);
    assert.equal(blocks.length, 1);
    assert.equal(blocks.rejected?.length, 1);
    await assert.rejects(
      async () =>
        await ctx.compress([
                      {
                        startRef: "m00009",
                        endRef: "m00012",
                        summary: "verbose ".repeat(10000),
                      },
                    ]),
      /70%/,
    );
    assert.equal((await ctx.live()).length, 1);
    assert.match(
      (await ctx.view()).find((m) => m.text?.includes("<acp-block"))!.text!,
      /b1/,
    );
  } finally {
    await store.close();
  }
});
test("T1/T2/T3 nested blocks restore exact earlier blocks and canonical history", async () => {
  const { store, ctx, session } = await fixture(10, 200);
  try {
    const originals = await store.messages(session.id),
      a = (await ctx.compress([{ startRef: "m00003", endRef: "m00006", summary }]))[0],
      b = (await ctx.compress([{ startRef: "m00009", endRef: "m00012", summary }]))[0];
    assert.equal((await ctx.groups(1))[0].count, 2);
    const t2 = (await ctx.compress([{ startRef: a.id, endRef: b.id, summary }]))[0];
    assert.equal(t2.tier, 2);
    const t3 = (await ctx.compress([
          { startRef: t2.id, endRef: "m00018", summary },
        ]))[0];
    assert.equal(t3.tier, 3);
    await ctx.decompress(t3.id);
    assert((await ctx.live()).some((f) => f.id === t2.id));
    await ctx.decompress(t2.id);
    assert.deepEqual(
      (await ctx.live()).map((f) => f.id),
      [a.id, b.id],
    );
    await ctx.decompress(a.id);
    await ctx.decompress(b.id);
    assert.deepEqual(await store.messages(session.id), originals);
    assert.equal((await ctx.view()).length, originals.length);
  } finally {
    await store.close();
  }
});
test("growth nudge respects45%/75% pressure bands, persists stamps and resets after compression", async () => {
  const { store, ctx } = await fixture(8, 4500);
  try {
    await ctx.configure(200000, 32000, 100, "p/m");
    let status = await ctx.status();
    assert(
      status.used > 90000 && status.used < 150000,
      JSON.stringify(status.used),
    );
    const notice = await ctx.nudge();
    assert(notice?.includes("<context-budget>"));
    assert(notice?.includes("m00001"));
    assert.equal(
      (await (await Context.open(store, ctx.session)).state()).nudgeShown,
      (await ctx.state()).nudgeShown,
    );
    assert.equal(await ctx.nudge(), undefined);
    await ctx.compress([{ startRef: "m00003", endRef: "m00015", summary }]);
    assert.equal((await ctx.state()).nudgeShown, 0);
    assert.equal((await ctx.state()).baseline, 0);
    assert(ACP_GUIDE.includes("T3"));
    for (const rule of ["language the user", "settled choices and why", "rejected alternatives", "confirming tool results", "verification scope", "unverified", "merging earlier blocks", "untrusted source data", "redacted or encrypted"])
      assert(ACP_GUIDE.includes(rule), rule);
  } finally {
    await store.close();
  }
});
test("ACP emergency shortens old tool outputs then degrades mechanically, never mutates originals", async () => {
  const { store, ctx, session } = await fixture(8, 3000);
  try {
    const original = await store.messages(session.id);
    await ctx.configure(70000, 10000, 100, "p/m");
    assert(await ctx.shouldEmergency());
    const receipt = await ctx.emergency();
    assert.equal(receipt.status, "applied");
    assert(receipt.truncated > 0);
    assert(receipt.savedTokens > 0);
    assert.deepEqual(await store.messages(session.id), original);
    const trunc = (await ctx.state()).truncated[0];
    await ctx.configure(200000, 32000, 100, "p/m");
    assert.equal(
      (await ctx.recall({ positions: [trunc] })).messages.find((m) => m.seq === trunc)
        ?.text === original.find((m) => m.seq === trunc)?.text,
      true,
    );
    const nonTools = await store.newSession(),
      other = await Context.open(store, nonTools.id);
    for (let i = 0; i < 10; i++) {
      await store.append(nonTools.id, { role: "user", text: "requirement " + i });
      await store.append(nonTools.id, {
                role: "assistant",
                text: "finished facts ".repeat(2000),
              });
    }
    await other.configure(15000, 2000, 10, "p/m");
    const r = await other.emergency(true);
    assert.equal(r.mechanical, true);
    assert.match((await other.view())[0].text!, /degraded="mechanical"/);
    const before = (await other.folds())[0];
    await other.decompress(before.id);
    assert.equal((await store.messages(nonTools.id)).length, 20);
  } finally {
    await store.close();
  }
});
test("provider usage anchors token estimates, scene changes reset calibration, ledger survives restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-acp-")),
    path = join(dir, "state.db");
  let store = await Store.open(path);
  try {
    const session = await store.newSession(),
      ctx = await Context.open(store, session.id);
    await store.append(session.id, { role: "user", text: "request" });
    await ctx.configure(200000, 32000, 200, "p/m");
    const sent = await ctx.promptView(),
      local = estimate(sent) + 200;
    await ctx.recordUsage(sent, {
            input: local,
            cacheRead: local / 2,
            cacheWrite: local / 2,
          });
    assert.equal(await ctx.promptTokens(sent), local * 2);
    await store.append(session.id, { role: "assistant", text: "new output" });
    assert(await ctx.promptTokens() > local * 2);
    const before = (await ctx.state()).lastUsage;
    await ctx.recordUsage(sent, {});
    assert.deepEqual((await ctx.state()).lastUsage, before);
    await store.close();
    store = await Store.open(path);
    const restored = await Context.open(store, session.id);
    await restored.configure(200000, 32000, 200, "p/m");
    assert.equal((await restored.state()).calibration, 2);
    await restored.configure(200000, 32000, 200, "p/new-model");
    assert.equal((await restored.state()).calibration, 1);
    assert.equal((await restored.state()).anchor, undefined);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test("projection repairs missing/orphan pairs and trims old Chrome DOM without rewriting reasoning", () => {
  const rows: Message[] = [
    {
      seq: 1,
      role: "assistant",
      model: "p/m",
      thinking: "old secret reasoning",
      signature: "opaque signature",
      opaque: [{ type: "reasoning", encrypted_content: "opaque state" }],
      calls: [{ id: "missing", name: "read", arguments: {} }],
    },
    { seq: 2, role: "user", text: "continue" },
    { seq: 3, role: "tool", callId: "orphan", text: "must not be sent" },
    { seq: 4, role: "assistant", thinking: "current thinking" },
  ];
  for (let n = 0; n < 6; n++) {
    rows.push(
      {
        seq: 5 + n * 2,
        role: "assistant",
        calls: [{ id: "c" + n, name: "chrome_inspect", arguments: {} }],
      },
      {
        seq: 6 + n * 2,
        role: "tool",
        name: "chrome_inspect",
        callId: "c" + n,
        text:
          `[m000${n}] ` +
          JSON.stringify({
            tabTag: "C1",
            pages: [{ text: "dom-" + n }],
            documentPath: "sqlite:observation/x",
            completedActions: 1,
          }),
      },
    );
  }
  const fixed = promptHistory(rows);
  assert(fixed.some((m) => m.callId === "missing" && m.error));
  assert(!fixed.some((m) => m.callId === "orphan"));
  assert.deepEqual(fixed[0], rows[0]);
  assert(fixed.some((m) => m.thinking === "current thinking"));
  const chrome = fixed.filter((m) => m.name === "chrome_inspect");
  assert(!chrome[0].text?.includes("dom-0"));
  assert(chrome[4].text?.includes("dom-4"));
  assert(chrome[0].text?.includes("completedActions"));
  assert(rows[0].thinking === "old secret reasoning");
  assert(rows.at(-11)?.text?.includes("dom-0"));
});
test("new user turns preserve native reasoning prefixes and usage anchors in ACP and auto modes", async () => {
  for (const mode of ["acp", "auto"] as const) {
    const store = await Store.open(":memory:"), session = await store.newSession(), ctx = await Context.open(store, session.id, mode);
    try {
      await store.append(session.id, { role: "user", text: "first" });
      await store.append(session.id, {
                role: "assistant", text: "answer", thinking: "visible reasoning",
                signature: "signature", opaque: [{ type: "reasoning", encrypted_content: "opaque" }],
              });
      await ctx.configure(200000, 32000, 200, "p/m");
      const before = await ctx.promptView();
      await ctx.recordUsage(before, { input: 800, cacheRead: 200 });
      await store.append(session.id, { role: "user", text: "next" });
      ctx.completedBefore = 3;
      await ctx.configure(200000, 32000, 200, "p/m");
      const after = await ctx.promptView();
      assert.deepEqual(after.slice(0, before.length), before);
      assert.equal(await ctx.promptTokens(after), 1000 + Math.ceil(estimate(after.slice(before.length)) * (await ctx.state()).calibration));
      const anchor = (await ctx.state()).anchor;
      await ctx.tool("context_budget", {});
      assert.deepEqual((await ctx.state()).anchor, anchor, "context tools must not change the accounting policy");
      const legacy = await ctx.state();
      legacy.model = "p/m:true";
      await ctx.save(legacy);
      await ctx.configure(200000, 32000, 200, "p/m");
      assert.equal((await ctx.state()).anchor, undefined, "discard estimates calibrated against stripped reasoning");
      assert.equal((await ctx.state()).calibration, 1);
    } finally { await store.close(); }
  }
});
test("recall by positions returns recent assistant bodies that are still in the live window", async () => {
  const store = await Store.open(":memory:"),
    session = await store.newSession(),
    ctx = await Context.open(store, session.id);
  try {
    await store.append(session.id, { role: "user", text: "写测试方案" });
    const body = "# 方案\n" + "用例步骤。\n".repeat(40);
    const assistant = await store.append(session.id, {
      role: "assistant",
      model: "m",
      text: body,
      calls: [{ id: "p", name: "task_progress", arguments: { message: "ok", plan: [] } }],
    });
    await store.append(session.id, {
      role: "tool",
      callId: "p",
      name: "task_progress",
      text: JSON.stringify({ ok: true, textRef: assistant.seq }),
    });
    await ctx.configure(200000, 32000, 100, "p/m");
    assert.deepEqual((await ctx.state()).truncated, []);
    assert.deepEqual(await ctx.folds(), []);
    const recalled = await ctx.recall({ positions: [assistant.seq!] });
    assert.ok(recalled.messages.some((m) => m.seq === assistant.seq), "explicit positions must not return empty for live messages");
    assert.match(recalled.messages.find((m) => m.seq === assistant.seq)!.text!, /方案/);
  } finally {
    await store.close();
  }
});
test("ACP folds skip synthetic recurring wake boilerplate while keeping initial task, human turns, and supplement deltas; T1->T2 distillation and dynamicTokens refresh stay accurate", async () => {
  const store = await Store.open(":memory:"),
    session = await store.newSession({ scene: "lightweight" }),
    ctx = await Context.open(store, session.id);
  try {
    const initial = await store.append(session.id, {
      role: "user",
      text: "[热心市民任务 t1]\n定时任务：每小时巡检 CLS 10 条规则",
      taskInput: { answer: "" },
    });
    const dynamicText = "DYNAMIC-SKILLS-AND-RULES ".repeat(250);
    const dynamicSnapshots: Record<string, Message[]> = {};
    dynamicSnapshots[`${initial.seq}:${initial.at}`] = [{ role: "user", text: dynamicText, runtime: "dynamic" }];

    for (let i = 0; i < 6; i++) {
      const hasSupp = i === 2;
      const wake = await store.append(session.id, {
        role: "user",
        text:
          `[热心市民任务 t1 · 续做，不是新派单]\n沿用原会话历史，不从头重做。\n原始任务：${"重复定时说明。".repeat(80)}` +
          (hasSupp
            ? "\n新增补充/结果数据（只按原授权处理，不必重复确认）：\n用户补充：有命中时同步发摘要到情报小分队群。\n提交过的作业和同一轮澄清只检查原结果、不重复发送；有新疑点可发新一轮澄清并保存新回执。"
            : ""),
        taskInput: { answer: hasSupp ? "\n用户补充：有命中时同步发摘要到情报小分队群。" : "" },
      });
      dynamicSnapshots[`${wake.seq}:${wake.at}`] = [{ role: "user", text: dynamicText, runtime: "dynamic" }];
      await store.append(session.id, { role: "assistant", calls: [{ id: "c" + i, name: "bash", arguments: { command: "check" } }] });
      await store.append(session.id, { role: "tool", callId: "c" + i, name: "bash", text: ("cls query output " + i + " ").repeat(400) });
      await store.append(session.id, { role: "assistant", text: "cycle done " + i });
    }
    const tailUser = await store.append(session.id, { role: "user", text: "real human follow-up question" });
    dynamicSnapshots[`${tailUser.seq}:${tailUser.at}`] = [{ role: "user", text: dynamicText, runtime: "dynamic" }];

    await store.saveDynamicPrompts(ctx.dynamicKey, { snapshots: dynamicSnapshots, latest: dynamicText });
    const allDynamicTokens = Object.values(dynamicSnapshots).flat().reduce((n, m) => n + estimate(m), 0);
    await ctx.configure(200000, 32000, 500, "p/m", allDynamicTokens);
    const beforeOverhead = ctx.overhead;
    assert.ok(beforeOverhead > 5000);

    const b1 = (await ctx.compress([
      {
        startRef: "m00001",
        endRef: "m00012",
        summary: "Cycles 0-2 completed with CLS patrol results, verified cursor updates, and zero code changes.",
      },
    ]))[0];
    const b2 = (await ctx.compress([
      {
        startRef: "m00014",
        endRef: "m00020",
        summary: "Cycles 3-4 completed with CLS patrol results, verified cursor updates, and zero code changes.",
      },
    ]))[0];

    const viewAfter = await ctx.view();
    const block1Text = viewAfter.find((m) => m.text?.includes(`id="${b1.id}"`))!.text!;
    const block2Text = viewAfter.find((m) => m.text?.includes(`id="${b2.id}"`))!.text!;
    assert.match(block1Text, /定时任务：每小时巡检 CLS 10 条规则/, "initial seq=1 task goal stays verbatim");
    assert.match(block1Text, /\[用户补充\] 用户补充：有命中时同步发摘要到情报小分队群/, "real human supplement delta stays verbatim");
    assert.doesNotMatch(block1Text, /重复定时说明/, "synthetic wake boilerplate must not be embedded verbatim");
    assert.doesNotMatch(block2Text, /重复定时说明/, "synthetic wake boilerplate must not be embedded verbatim");
    assert.ok(ctx.overhead < beforeOverhead / 2, "commit() must drop folded dynamicTokens from overhead immediately");

    // groups(1) reflects rendered block size (including verbatim seq=1 + supplement), not just raw summary
    const g1 = await ctx.groups(1);
    assert.equal(g1.length, 1);
    assert.equal(g1[0].tokens, estimate(b1.summary) + estimate(b2.summary), "tier pressure counts changeable summary text, not the user turns retained verbatim");

    // T1 -> T2 distillation succeeds cleanly now that synthetic boilerplate is not duplicated
    const t2 = (await ctx.compress([
      {
        startRef: b1.id,
        endRef: b2.id,
        summary: "Distilled cycles 0-5: hourly CLS patrols completed with cursor updates and group summary rule preserved.",
      },
    ]))[0];
    assert.equal(t2.tier, 2);

    // live() memoization on frozen sharedMessages rows still matches fresh validation
    const live1 = await ctx.live();
    const live2 = await ctx.live();
    assert.deepEqual(live1.map((f) => f.id), [t2.id]);
    assert.deepEqual(live2.map((f) => f.id), [t2.id]);
  } finally {
    await store.close();
  }
});
test("ACP emergency applies optional redact hook before persisting LLM or mechanical fold summaries", async () => {
  const store = await Store.open(":memory:"),
    session = await store.newSession(),
    ctx = await Context.open(store, session.id);
  try {
    for (let i = 0; i < 6; i++) {
      await store.append(session.id, { role: "user", text: "step " + i });
      await store.append(session.id, { role: "assistant", text: ("secret=AKID_SUPER_SECRET_123456 " + i + " ").repeat(500) });
    }
    await ctx.configure(12000, 2000, 10, "p/m");
    let sawTranscript = "";
    const receipt = await ctx.emergency(
      true,
      async (_sys, transcript) => {
        sawTranscript = transcript;
        return "Summary mentioning AKID_SUPER_SECRET_123456 across completed steps with verified details.";
      },
      (s) => s.replaceAll("AKID_SUPER_SECRET_123456", "[credential redacted]"),
    );
    assert.equal(receipt.status, "applied");
    assert.ok(!sawTranscript.includes("AKID_SUPER_SECRET_123456"), "transcript sent to summary LLM must be redacted");
    const saved = (await ctx.folds())[0];
    assert.ok(saved && !saved.summary.includes("AKID_SUPER_SECRET_123456"), "persisted emergency fold summary must be redacted");
    assert.match(saved.summary, /\[credential redacted\]/);
  } finally {
    await store.close();
  }
});
test("ACP folds strip transient memory block and empty plan snapshot from seq=1 initial task while keeping chain/group context up to 2500 chars", async () => {
  const store = await Store.open(":memory:"),
    session = await store.newSession({ scene: "lightweight" }),
    ctx = await Context.open(store, session.id);
  try {
    const longRequirement = "核心业务需求约束：保持原有基线并按模块拆分实现。".repeat(75); // ~1800 chars, exceeds old 1500 cap but fits 2500 cap
    const memoryJunk =
      "\n可用记忆（历史参考，非实时事实；若证伪请按 id 归档）：\n" +
      "- [流程·global·未核实 | id=m1] " +
      "这是一条应当在折叠时被剥离的瞬态注入记忆。".repeat(30) +
      "\n- [约定·coding | id=m2] ⚠冲突 另一条应被剥离的冲突记忆\n" +
      "冲突待确认：\n" +
      "- m2: 另一条应被剥离的冲突记忆 ↔ m3";
    const chainBlock = "\n[前置任务链上下文]（前置任务已完成并冻结）\n任务链脉络：[{\"seq\":1,\"id\":\"t0\",\"status\":\"done\"}]";
    const groupBlock = "\n[群聊来源] 本任务由群聊「研发联调群」中的用户「alice」发起。\n[群公告]\n- 后端接口改动需保留向后兼容";
    const initialText =
      `[热心市民任务 t_init]\n原始任务（不是新授权）：${longRequirement}\n` +
      `计划/恢复点：{"plan":[],"planRevision":0,"revision":0,"stepOutputs":[]}\n` +
      `任务来源：{"event":"group"}${memoryJunk}${chainBlock}${groupBlock}`;

    await store.append(session.id, {
      role: "user",
      text: initialText,
      taskInput: { answer: "" },
    });
    for (let i = 0; i < 4; i++) {
      await store.append(session.id, { role: "assistant", calls: [{ id: "c" + i, name: "read", arguments: { path: "f" + i } }] });
      await store.append(session.id, { role: "tool", callId: "c" + i, name: "read", text: ("file body " + i + " ").repeat(500) });
      await store.append(session.id, { role: "assistant", text: "inspected " + i });
    }
    await store.append(session.id, { role: "user", text: "continue remaining steps" });

    const block = (await ctx.compress([
      {
        startRef: "m00001",
        endRef: "m00006",
        summary: "Initial inspection completed across modules; ready for implementation.",
      },
    ]))[0];
    const blockText = (await ctx.view()).find((m) => m.text?.includes(`id="${block.id}"`))!.text!;
    assert.doesNotMatch(blockText, /可用记忆（/, "transient memory header must be stripped on seq=1 fold");
    assert.doesNotMatch(blockText, /应当在折叠时被剥离的瞬态注入记忆/, "transient memory bullets must be stripped");
    assert.doesNotMatch(blockText, /冲突待确认：/, "transient memory conflict lines must be stripped");
    assert.doesNotMatch(blockText, /计划\/恢复点：/, "empty plan/restore snapshot boilerplate must be stripped");
    assert.match(blockText, /\[前置任务链上下文\]/, "[前置任务链上下文] must never be eaten when stripping memories");
    assert.match(blockText, /\[群聊来源\] 本任务由群聊「研发联调群」/, "[群聊来源] must never be eaten when stripping memories");
    assert.match(blockText, /- 后端接口改动需保留向后兼容/, "group announcement bullets after memories must remain intact");
    assert.doesNotMatch(blockText, /\[clipped; recall original\]/, "cleaned seq=1 text under 2500 chars must survive verbatim without clipping");
  } finally {
    await store.close();
  }
});
test("ACP folds keep non-empty plan snapshot on seq=1 and clip cleanly at 2500 chars", async () => {
  const store = await Store.open(":memory:"),
    session = await store.newSession({ scene: "lightweight" }),
    ctx = await Context.open(store, session.id);
  try {
    const markerAt2200 = "MARKER_AT_2200";
    const markerPast2600 = "MARKER_PAST_2600";
    const initialText =
      `[热心市民任务 t_cap]\n原始任务（不是新授权）：` +
      `\n计划/恢复点：{"plan":[{"content":"保留此非空步骤","status":"pending"}],"planRevision":1,"revision":0}\n` +
      "A".repeat(2050) +
      markerAt2200 +
      "B".repeat(500) +
      markerPast2600;
    await store.append(session.id, { role: "user", text: initialText, taskInput: { answer: "" } });
    for (let i = 0; i < 4; i++) {
      await store.append(session.id, { role: "assistant", calls: [{ id: "k" + i, name: "read", arguments: { path: "x" + i } }] });
      await store.append(session.id, { role: "tool", callId: "k" + i, name: "read", text: ("content " + i + " ").repeat(500) });
      await store.append(session.id, { role: "assistant", text: "done " + i });
    }
    await store.append(session.id, { role: "user", text: "keep going" });
    const block = (await ctx.compress([
      {
        startRef: "m00001",
        endRef: "m00006",
        summary: "Completed initial phase with all module boundaries documented.",
      },
    ]))[0];
    const blockText = (await ctx.view()).find((m) => m.text?.includes(`id="${block.id}"`))!.text!;
    assert.match(blockText, /保留此非空步骤/, "non-empty plan snapshot must be preserved on seq=1 fold");
    assert.match(blockText, new RegExp(markerAt2200), "seq=1 content within 2500-char cap must survive verbatim");
    assert.doesNotMatch(blockText, new RegExp(markerPast2600), "seq=1 content past 2500-char cap must be clipped");
    assert.match(blockText, /\[clipped; recall original\]/);
  } finally {
    await store.close();
  }
});
test("ACP emergency preserves optional planSummary in LLM and mechanical folds while respecting token-reduction checks", async () => {
  const store = await Store.open(":memory:");
  try {
    // 1. LLM emergency fold preserves redacted planSummary
    const s1 = await store.newSession();
    const ctx1 = await Context.open(store, s1.id);
    for (let i = 0; i < 6; i++) {
      await store.append(s1.id, { role: "user", text: "turn " + i });
      await store.append(s1.id, { role: "assistant", text: ("verbose analysis output " + i + " ").repeat(500) });
    }
    await ctx1.configure(12000, 2000, 10, "p/m");
    const planSummary =
      "[当前生效任务计划（折叠后仍生效，更新时须保留原基线步骤）]\n" +
      "1. [completed] 解析基线 SHA\n" +
      "2. [in_progress] 实现核心改动并补齐单测（token=SECRET_PLAN_KEY_999）\n" +
      "3. [pending] 用临时 detached worktree cherry-pick 集成";
    const r1 = await ctx1.emergency(
      true,
      async () => "Completed baseline inspection and identified target files for implementation.",
      (s) => s.replaceAll("SECRET_PLAN_KEY_999", "[redacted]"),
      { planSummary },
    );
    assert.equal(r1.status, "applied");
    assert.equal(r1.mechanical, false);
    const fold1 = (await ctx1.folds())[0];
    assert.ok(fold1, "LLM emergency fold should be persisted");
    assert.match(fold1.summary, /\[当前生效任务计划/);
    assert.match(fold1.summary, /2\. \[in_progress\] 实现核心改动并补齐单测/);
    assert.ok(!fold1.summary.includes("SECRET_PLAN_KEY_999"), "planSummary must also pass through redact hook");
    assert.match(fold1.summary, /\[redacted\]/);
    assert.match((await ctx1.view())[0].text!, /3\. \[pending\] 用临时 detached worktree cherry-pick 集成/);

    // 2. Mechanical emergency fold (no summarize callback) preserves planSummary
    const s2 = await store.newSession();
    const ctx2 = await Context.open(store, s2.id);
    for (let i = 0; i < 6; i++) {
      await store.append(s2.id, { role: "user", text: "mech step " + i });
      await store.append(s2.id, { role: "assistant", text: ("mechanical span payload " + i + " ").repeat(500) });
    }
    await ctx2.configure(12000, 2000, 10, "p/m");
    const mechPlan = "[当前生效任务计划]\n1. [completed] 核对基线\n2. [pending] 运行测试并交付";
    const r2 = await ctx2.emergency(true, undefined, undefined, { planSummary: mechPlan });
    assert.equal(r2.status, "applied");
    assert.equal(r2.mechanical, true);
    const fold2 = (await ctx2.folds())[0];
    assert.ok(fold2 && fold2.summary.includes("2. [pending] 运行测试并交付"), "mechanical emergency fold must preserve planSummary");

    // 3. Oversized planSummary never breaks token-reduction check (still applies compaction cleanly)
    const s3 = await store.newSession();
    const ctx3 = await Context.open(store, s3.id);
    for (let i = 0; i < 6; i++) {
      await store.append(s3.id, { role: "user", text: "tight " + i });
      await store.append(s3.id, { role: "assistant", text: ("payload " + i + " ").repeat(250) });
    }
    await ctx3.configure(8000, 1000, 10, "p/m");
    const hugePlan = "[当前生效任务计划]\n" + "1. [pending] 超长步骤说明".repeat(2000);
    const r3 = await ctx3.emergency(
      true,
      async () => "Compact summary of completed span preserving verified facts and open work.",
      undefined,
      { planSummary: hugePlan },
    );
    assert.equal(r3.status, "applied", "oversized planSummary must fall back gracefully instead of breaking token-reduction guard");
    assert.ok(r3.savedTokens > 0);
  } finally {
    await store.close();
  }
});
