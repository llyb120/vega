import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { compileScript, compileStyle, compileTemplate, parse } from "@vue/compiler-sfc";
import {
  DEFAULT_CHAT_CONTEXT_BUDGET,
  MIN_CHAT_CONTEXT_BUDGET,
  formatContextTokens,
  parseContextTokens,
  resolveChatContextBudget,
  validateChatContextBudget,
} from "../shared/context-rules";
import { Auth } from "../server/core/auth";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { validateConfig, type Config } from "../server/core/config";
import { Context, estimate } from "../server/core/context";
import { Engine } from "../server/core/engine";
import { Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import {
  getUserConfigView,
  saveUserConfig,
} from "../server/core/user-config";

function makeBaseConfig(overrides: Partial<Config> = {}): Config {
  return {
    model: "",
    contextMode: "acp",
    scenes: {
      lightweight: ["p/m1m"],
      coding: ["p/m1m"],
      computer: ["p/m1m"],
    },
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "https://unused.test/v1",
        apiKey: "sk-test",
        models: {
          m1m: { supportsImages: true, limit: { context: 1_000_000, output: 32_000 } },
          m64k: { supportsImages: true, limit: { context: 64_000, output: 16_000 } },
        },
      },
    },
    ...overrides,
  };
}

async function createTestEngine() {
  const store = await Store.open(":memory:");
  const auth = new Subscriptions(store, "");
  const engine = await Engine.create(
    store,
    new Catalog(store, auth),
    new Chrome(store, new ChromeBridge(), ""),
  );
  engine.employee.closed = true;
  return { store, engine };
}

test("chatContextBudget parsing, validation, persistence, and admin/personal inheritance", async () => {
  assert.equal(DEFAULT_CHAT_CONTEXT_BUDGET, 128_000);
  assert.equal(MIN_CHAT_CONTEXT_BUDGET, 16_000);
  assert.equal(resolveChatContextBudget(undefined), 128_000);
  assert.equal(resolveChatContextBudget({}), 128_000);
  assert.equal(parseContextTokens("128K"), 128_000);
  assert.equal(parseContextTokens("128k"), 128_000);
  assert.equal(parseContextTokens("128000"), 128_000);
  assert.equal(formatContextTokens(128_000), "128K");
  assert.equal(formatContextTokens(64_000), "64K");
  assert.equal(formatContextTokens(128_500), "128500");

  for (const bad of [0, -1, 15_999, 16_000.5, "128000", "128K", NaN, Infinity, null]) {
    assert.throws(() => validateChatContextBudget(bad), /16000/);
    assert.throws(
      () => validateConfig(makeBaseConfig({ chatContextBudget: bad as any })),
      /16000/,
    );
  }
  assert.equal(validateChatContextBudget(undefined), undefined);
  assert.equal(validateChatContextBudget(16_000), 16_000);
  assert.equal(validateChatContextBudget(128_000), 128_000);

  const { store, engine } = await createTestEngine();
  try {
    const auth = new Auth(store, "setup-token-1234567890");
    await auth.setup({ setupToken: "setup-token-1234567890", username: "admin", password: "password123456" });
    const alice = await auth.add({ username: "alice", password: "password123456", role: "operator" });

    // Legacy config without chatContextBudget defaults to 128K
    await engine.saveConfig(makeBaseConfig());
    let sysCfg = await engine.systemConfig();
    assert.equal(sysCfg.chatContextBudget, undefined);
    assert.equal(resolveChatContextBudget(sysCfg), 128_000);

    let view = await getUserConfigView(store, sysCfg, alice.id);
    assert.equal(view.adminChatContextBudget, 128_000);
    assert.equal(view.chatContextBudget, undefined);

    // Admin saves 64K; partial save omitting chatContextBudget keeps 64K
    const saved64 = await engine.saveConfig(makeBaseConfig({ chatContextBudget: 64_000 }));
    assert.equal(saved64.chatContextBudget, 64_000);
    const savedPartial = await engine.saveConfig(makeBaseConfig());
    assert.equal(savedPartial.chatContextBudget, 64_000);

    // Reject invalid values on saveConfig and saveUserConfig
    await assert.rejects(() => engine.saveConfig(makeBaseConfig({ chatContextBudget: 8_000 })), /16000/);
    await assert.rejects(() => saveUserConfig(store, alice.id, { chatContextBudget: 0 }), /16000/);
    await assert.rejects(() => saveUserConfig(store, alice.id, { chatContextBudget: 15_999 }), /16000/);

    sysCfg = await engine.systemConfig();
    view = await getUserConfigView(store, sysCfg, alice.id);
    assert.equal(view.adminChatContextBudget, 64_000);
    assert.equal(view.chatContextBudget, undefined);
    assert.equal(resolveChatContextBudget(await engine.config({ id: "s", title: "", cwd: "", ownerId: alice.id } as any)), 64_000);

    // Personal user overrides only chatContextBudget (96K) while keeping all scenes inherited
    view = await engine.saveUserConfig(alice.id, {
      reuseAdmin: false,
      chatContextBudget: 96_000,
      scenes: {
        lightweight: { mode: "inherit", models: [] },
        computer: { mode: "inherit", models: [] },
      },
    });
    assert.equal(view.reuseAdmin, false);
    assert.equal(view.chatContextBudget, 96_000);
    assert.equal(view.adminChatContextBudget, 64_000);
    assert.equal(
      resolveChatContextBudget(await engine.config({ id: "s", title: "", cwd: "", ownerId: alice.id } as any)),
      96_000,
    );

    // Partial personal save without chatContextBudget preserves 96K; admin update to 80K does not overwrite personal 96K
    await engine.saveUserConfig(alice.id, { inheritCodingExecutor: true });
    await engine.saveConfig(makeBaseConfig({ chatContextBudget: 80_000 }));
    view = await engine.userConfigView(alice.id);
    assert.equal(view.adminChatContextBudget, 80_000);
    assert.equal(view.chatContextBudget, 96_000);
    assert.equal(
      resolveChatContextBudget(await engine.config({ id: "s", title: "", cwd: "", ownerId: alice.id } as any)),
      96_000,
    );

    // Personal user with reuseAdmin: true uses admin's 80K even if personal override existed before
    await engine.saveUserConfig(alice.id, { reuseAdmin: true });
    assert.equal(
      resolveChatContextBudget(await engine.config({ id: "s", title: "", cwd: "", ownerId: alice.id } as any)),
      80_000,
    );

    // Personal user switches back to custom and clears override with null -> inherits admin's 80K
    view = await engine.saveUserConfig(alice.id, { reuseAdmin: false, chatContextBudget: null });
    assert.equal(view.chatContextBudget, undefined);
    assert.equal(
      resolveChatContextBudget(await engine.config({ id: "s", title: "", cwd: "", ownerId: alice.id } as any)),
      80_000,
    );

    // Admin clears system chatContextBudget with null -> falls back to default 128K
    const clearedAdmin = await engine.saveConfig(makeBaseConfig({ chatContextBudget: null as any }));
    assert.equal(clearedAdmin.chatContextBudget, undefined);
    assert.equal(
      resolveChatContextBudget(await engine.config({ id: "s", title: "", cwd: "", ownerId: alice.id } as any)),
      128_000,
    );
  } finally {
    await engine.close();
    await store.close();
  }
});

test("SceneSettings.vue compiles cleanly and wires chatContextBudget under lightweight card without breaking .cli-option", async () => {
  const source = readFileSync("web/src/SceneSettings.vue", "utf8");
  const { descriptor, errors } = parse(source, { filename: "SceneSettings.vue" });
  assert.equal(errors.length, 0, "SFC parse errors");
  const script = compileScript(descriptor, { id: "scene-settings-test" });
  assert(script.content.includes("parseValidChatBudget"));
  const tpl = compileTemplate({
    source: descriptor.template!.content,
    filename: "SceneSettings.vue",
    id: "scene-settings-test",
    compilerOptions: { bindingMetadata: script.bindings },
  });
  assert.equal(tpl.errors.length, 0, `Template compile errors: ${tpl.errors.map(String).join("; ")}`);
  for (const [idx, styleBlock] of descriptor.styles.entries()) {
    const style = compileStyle({
      source: styleBlock.content,
      filename: "SceneSettings.vue",
      id: `scene-settings-test-${idx}`,
      scoped: styleBlock.scoped,
    });
    assert.equal(style.errors.length, 0, `Style compile errors: ${style.errors.map(String).join("; ")}`);
  }
  assert.match(source, /v-if="key === 'lightweight'"\s+class="chat-budget-option"/);
  assert.match(source, /v-if="key === 'scheduler_main'"\s+class="cli-option"/);
  assert.match(source, /沟通会话压缩预算/);
  assert.match(source, /跟随管理员（当前 \{\{ adminChatBudgetLabel \}\}）/);

  // Behavioral check on SceneSettings.vue watch + save logic in admin and personal modes
  const watchStart = source.indexOf("const adminChatBudget = computed(");
  const saveEnd = source.indexOf("</script>", watchStart);
  assert(watchStart > 0 && saveEnd > watchStart);
  const makeRef = (v: any) => ({ value: v });
  const runSceneVm = (personal: boolean, initialConfig: any) => {
    const events: Array<[string, any]> = [];
    const calls: Array<{ path: string; method: string; body: any }> = [];
    let watchCb: (() => void) | undefined;
    const props = {
      personal,
      config: initialConfig,
      models: [{ id: "p/m", name: "Model", supportsImages: true }],
      api: async (path: string, method: string, body: any) => {
        calls.push({ path, method, body: structuredClone(body) });
        return body;
      },
    };
    const sandbox: any = {
      props,
      emit: (type: string, payload?: any) => events.push([type, payload]),
      busy: makeRef(false),
      executor: makeRef("model"),
      inheritCli: makeRef(true),
      reuseAdmin: makeRef(true),
      chatBudgetInput: makeRef("128K"),
      inheritChatBudget: makeRef(true),
      sceneModes: makeRef({
        lightweight: "inherit",
        computer: "inherit",
        ui_polish: "inherit",
        scheduler_main: "override",
        planner: "override",
        verifier: "override",
        audit: "override",
      }),
      choices: makeRef({
        lightweight: [{ model: "p/m" }],
        computer: [{ model: "p/m" }],
        ui_polish: [],
        scheduler_main: [],
        planner: [],
        verifier: [],
        audit: [],
      }),
      scenes: {
        value: [
          ["lightweight", "沟通与任务起步"],
          ["computer", "浏览器操作"],
          ["ui_polish", "UI 视觉精调"],
          ["scheduler_main", "主执行模型"],
          ["planner", "规划器"],
          ["verifier", "验证器"],
          ["audit", "交付审计"],
        ],
      },
      schedulerRoles: { scheduler_main: [], planner: [], verifier: [], audit: [] },
      incomplete: { value: [] },
      entries: { value: [{ id: "p/m" }] },
      rawSceneList: (raw: any) => (raw && !Array.isArray(raw) ? raw.models || [] : Array.isArray(raw) ? raw : []),
      asRow: (item: any) => (typeof item === "string" ? { model: item } : { model: item?.model || "" }),
      buildAuditChoices: () => [],
      auditSceneModels: () => ({ audit: [], audit_backup: [] }),
      isInheriting: (key: string) => personal && (sandbox.reuseAdmin.value || sandbox.sceneModes.value[key] !== "override"),
      computed: (fn: () => any) => ({ get value() { return fn(); } }),
      watch: (_src: any, cb: () => void, opts?: { immediate?: boolean }) => {
        watchCb = cb;
        if (opts?.immediate) cb();
      },
      DEFAULT_CHAT_CONTEXT_BUDGET,
      MIN_CHAT_CONTEXT_BUDGET,
      formatContextTokens,
      parseContextTokens,
      Set,
      Object,
      JSON,
      Number,
      String,
      Array,
    };
    const api = vm.runInNewContext(
      source.slice(watchStart, saveEnd) +
        "\n({ save, normalizeChatBudgetInput, toggleInheritChatBudget, parseValidChatBudget })",
      sandbox,
    );
    return { sandbox, props, events, calls, reload: () => watchCb?.(), ...api };
  };

  // Admin UI: default 128K, 64K and 64000 save identically, <16K blocked
  const adminVm = runSceneVm(false, { scenes: { lightweight: ["p/m"], computer: ["p/m"] } });
  assert.equal(adminVm.sandbox.chatBudgetInput.value, "128K");
  adminVm.sandbox.chatBudgetInput.value = "8K";
  await adminVm.save();
  assert.equal(adminVm.calls.length, 0);
  assert.match(String(adminVm.events.at(-1)?.[1]), /16K/);

  adminVm.sandbox.chatBudgetInput.value = "64k";
  adminVm.normalizeChatBudgetInput();
  assert.equal(adminVm.sandbox.chatBudgetInput.value, "64K");
  await adminVm.save();
  assert.equal(adminVm.calls.at(-1)?.body.chatContextBudget, 64_000);

  adminVm.sandbox.chatBudgetInput.value = "64000";
  await adminVm.save();
  assert.equal(adminVm.calls.at(-1)?.body.chatContextBudget, 64_000);

  // Personal UI: defaults to inheriting admin (64K), overriding keeps reuseAdmin=false even when all scenes inherit, restoring clears with null
  const personalVm = runSceneVm(true, {
    reuseAdmin: false,
    inheritCodingExecutor: true,
    adminChatContextBudget: 64_000,
    scenes: {
      lightweight: { mode: "inherit", models: [] },
      computer: { mode: "inherit", models: [] },
      ui_polish: { mode: "inherit", models: [] },
      scheduler_main: { mode: "inherit", models: [] },
      planner: { mode: "inherit", models: [] },
      verifier: { mode: "inherit", models: [] },
      audit: { mode: "inherit", models: [] },
    },
  });
  assert.equal(personalVm.sandbox.inheritChatBudget.value, true);
  assert.equal(personalVm.sandbox.chatBudgetInput.value, "64K");

  personalVm.toggleInheritChatBudget(false);
  personalVm.sandbox.chatBudgetInput.value = "96K";
  await personalVm.save();
  assert.equal(personalVm.calls.at(-1)?.body.reuseAdmin, false);
  assert.equal(personalVm.calls.at(-1)?.body.chatContextBudget, 96_000);

  // Reload persisted personal override
  personalVm.props.config = {
    ...personalVm.props.config,
    chatContextBudget: 96_000,
  };
  personalVm.reload();
  assert.equal(personalVm.sandbox.inheritChatBudget.value, false);
  assert.equal(personalVm.sandbox.chatBudgetInput.value, "96K");

  // Restore inherit -> resets display to admin's 64K and sends chatContextBudget: null
  personalVm.toggleInheritChatBudget(true);
  assert.equal(personalVm.sandbox.chatBudgetInput.value, "64K");
  await personalVm.save();
  assert.equal(personalVm.calls.at(-1)?.body.chatContextBudget, null);
  assert.equal(personalVm.calls.at(-1)?.body.reuseAdmin, true);
});

test("chatContextBudget scopes strictly to employee private/group chat sessions and leaves task, phase, and standalone sessions on full model window", async () => {
  const { store, engine } = await createTestEngine();
  try {
    await store.put("config", makeBaseConfig());
    const emp = await engine.employee.for("default");
    const profile = await emp.profile();
    const seenModelWindows: number[] = [];
    engine.providers.chat = async (model) => {
      seenModelWindows.push(model.contextWindow);
      return { role: "assistant", text: "ok" };
    };

    // 1. Employee private chat (1M model, default budget -> 128K ACP window; model.contextWindow stays 1M)
    const dmSession = await emp.chat(profile.ownerId || "");
    await engine.run(dmSession.id, { role: "user", text: "hi" });
    assert.equal((await (await Context.open(store, dmSession.id)).status()).window, 128_000);
    assert.equal(seenModelWindows.at(-1), 1_000_000);

    // 2. Employee group chat (1M model, configured 64K budget -> 64K ACP window)
    await engine.saveConfig(makeBaseConfig({ chatContextBudget: 64_000 }));
    const groupEmpSession = await store.newSession({
      title: "群聊：研发群",
      cwd: profile.cwd,
      ownerId: profile.ownerId,
      employeeId: "default",
      groupId: "g-1",
    });
    await engine.run(groupEmpSession.id, { role: "user", text: "群里问一下" });
    assert.equal((await (await Context.open(store, groupEmpSession.id)).status()).window, 64_000);

    // 3. Employee private chat when model window (64K) < configured budget (128K) -> capped at 64K
    await engine.saveConfig(
      makeBaseConfig({
        chatContextBudget: 128_000,
        scenes: { lightweight: ["p/m64k"], coding: ["p/m1m"], computer: ["p/m1m"] },
      }),
    );
    const smallModelDm = await store.newSession({
      title: "小窗口私聊",
      cwd: profile.cwd,
      ownerId: profile.ownerId,
      employeeId: "default",
    });
    await engine.run(smallModelDm.id, { role: "user", text: "hello" });
    assert.equal((await (await Context.open(store, smallModelDm.id)).status()).window, 64_000);

    // Restore 1M lightweight model with 128K chatContextBudget
    await engine.saveConfig(makeBaseConfig({ chatContextBudget: 128_000 }));

    // 4. Task coordinator session (has taskId) -> keeps full 1,000,000 window
    const taskId = "task-scope-check";
    await emp.update((state) => {
      state.tasks.push({
        id: taskId,
        employee: "default",
        text: "检查任务窗口不受沟通预算限制",
        status: "running",
        createdAt: Date.now(),
      } as any);
    });
    const taskSession = await store.newSession({
      title: "任务主控",
      cwd: profile.cwd,
      ownerId: profile.ownerId,
      employeeId: "default",
      taskId,
      asyncCoordinator: true,
      scene: "lightweight",
    });
    await engine.run(taskSession.id, { role: "user", text: "开始执行任务", taskInput: {} });
    assert.equal((await (await Context.open(store, taskSession.id)).status()).window, 1_000_000);

    // 5. Specialist phase session (has phaseRole) -> keeps full 1,000,000 window
    const phaseSession = await store.newSession({
      title: "编码阶段",
      cwd: profile.cwd,
      ownerId: profile.ownerId,
      employeeId: "default",
      taskId,
      asyncCoordinator: true,
      phaseRole: "code_agent",
      phaseParent: taskSession.id,
      stageSource: taskSession.id,
      scene: "coding",
    });
    await engine.run(phaseSession.id, { role: "user", text: "执行子阶段" });
    assert.equal((await (await Context.open(store, phaseSession.id)).status()).window, 1_000_000);

    // 6. Standalone / debug chat session (no employeeId) -> keeps full 1,000,000 window
    const standaloneSession = await store.newSession({
      title: "独立调试对话",
      cwd: profile.cwd,
    });
    await engine.run(standaloneSession.id, { role: "user", text: "普通会话提问" });
    assert.equal((await (await Context.open(store, standaloneSession.id)).status()).window, 1_000_000);

    // 7. Personal user override (48K) applies to that user's employee chat without affecting admin's 128K
    const auth = new Auth(store, "setup-token-1234567890");
    await auth.setup({ setupToken: "setup-token-1234567890", username: "admin", password: "password123456" });
    const alice = await auth.add({ username: "alice", password: "password123456", role: "operator" });
    await engine.saveUserConfig(alice.id, {
      reuseAdmin: false,
      chatContextBudget: 48_000,
      scenes: { lightweight: { mode: "inherit", models: [] }, computer: { mode: "inherit", models: [] } },
    });
    const aliceDm = await store.newSession({
      title: "Alice 私聊",
      cwd: profile.cwd,
      ownerId: alice.id,
      employeeId: "default",
    });
    await engine.run(aliceDm.id, { role: "user", text: "hi from alice" });
    assert.equal((await (await Context.open(store, aliceDm.id)).status()).window, 48_000);
    await engine.run(dmSession.id, { role: "user", text: "hi again from admin" });
    assert.equal((await (await Context.open(store, dmSession.id)).status()).window, 128_000);
  } finally {
    await engine.close();
    await store.close();
  }
});

async function seedOversizedChatHistory(
  store: Store,
  sessionId: string,
  spans: Array<{ turns: number; charsPerTurn: number }>,
) {
  let idx = 0;
  for (const [spanIdx, span] of spans.entries()) {
    for (let t = 0; t < span.turns; t++) {
      idx++;
      const callId = `inspect_${spanIdx}_${t}`;
      await store.append(sessionId, {
        role: "user",
        text: `第 ${idx} 轮历史追问：之前那个模块进展如何？`,
      });
      await store.append(sessionId, {
        role: "assistant",
        calls: [{ id: callId, name: "employee_task_inspect", arguments: { taskId: `t-${idx}` } }],
      });
      await store.append(sessionId, {
        role: "tool",
        callId,
        name: "employee_task_inspect",
        text: `任务 t-${idx} 历史交付详情：${"核查记录与产物摘要内容。".repeat(Math.ceil(span.charsPerTurn / 12))}`,
      });
      await store.append(sessionId, {
        role: "assistant",
        text: `第 ${idx} 轮回复：${"这是历史回复正文，记录了当时的讨论细节与说明。".repeat(80)}`,
      });
    }
  }
}

test("existing ~420K employee chat sessions auto-compact before main model request on both normal and phaseNotice paths, including multi-island history", async () => {
  const { store, engine } = await createTestEngine();
  try {
    await store.put("config", makeBaseConfig()); // default 128K chat budget on 1M model
    const emp = await engine.employee.for("default");
    const profile = await emp.profile();

    // Case A: ~420K continuous history, normal turn (!combinedPhaseNotice)
    const dmA = await store.newSession({
      title: "存量420K私聊A",
      cwd: profile.cwd,
      ownerId: profile.ownerId,
      employeeId: "default",
    });
    // ~28 turns * ~15,000 tokens/turn ≈ 420,000 tokens (including assistant prose so tool sketch alone isn't enough)
    await seedOversizedChatHistory(store, dmA.id, [{ turns: 28, charsPerTurn: 13_000 }]);
    const beforeMessagesA = await store.messages(dmA.id);
    const beforeTokensA = estimate(beforeMessagesA);
    assert(beforeTokensA >= 400_000, `expected >=400K seeded tokens, got ${beforeTokensA}`);

    let mainCallsA = 0;
    let summaryCallsA = 0;
    let sentTokensA = 0;
    let sentHasFoldBlockA = false;
    engine.providers.chat = async (_model, _system, messages, _tools, _signal, _emit, _session, _cacheKey, _defer, _scope, scene) => {
      if (scene === "acp-emergency") {
        summaryCallsA++;
        return {
          role: "assistant",
          text: "Emergency summary of completed historical employee chat inspections, decisions, deliverables, and user follow-ups.",
        };
      }
      mainCallsA++;
      sentTokensA = estimate(messages);
      sentHasFoldBlockA = messages.some((m) => m.text?.includes("<acp-block "));
      return { role: "assistant", text: "嗨，回来了！" };
    };

    await engine.run(dmA.id, { role: "user", text: "hi" });
    assert.equal(mainCallsA, 1);
    assert(summaryCallsA >= 1, "emergency summarizer ran before main model call");
    assert(sentHasFoldBlockA, "main model received compacted <acp-block> view");
    assert(sentTokensA < 110_000, `expected compacted view <110K tokens, got ${sentTokensA}`);
    // Canonical SQLite messages remain intact (no history deletion)
    const afterMessagesA = await store.messages(dmA.id);
    assert.equal(afterMessagesA.length, beforeMessagesA.length + 2);
    assert.deepEqual(afterMessagesA.slice(0, beforeMessagesA.length), beforeMessagesA);

    // Case B: combinedPhaseNotice non-empty path + multi-segment assistant delivery history split by an existing <acp-block>
    const dmB = await store.newSession({
      title: "存量多段私聊B",
      cwd: profile.cwd,
      ownerId: profile.ownerId,
      employeeId: "default",
    });
    const appendAssistantDeliverySpan = async (count: number, label: string) => {
      for (let i = 1; i <= count; i++) {
        await store.append(dmB.id, {
          role: "user",
          text: `${label} 用户提问 #${i}：请汇报本阶段结果`,
        });
        await store.append(dmB.id, {
          role: "assistant",
          text: `${label} 阶段交付报告 #${i}：\n${"详细的阶段核查结论、关键配置差异对比与后续处理建议。".repeat(600)}`,
        });
      }
    };
    // Island 1 (~180K assistant prose) + middle span (~30K -> folded into b1) + Island 2 (~180K assistant prose)
    await appendAssistantDeliverySpan(12, "第一段");
    const afterIsland1Seq = (await store.messages(dmB.id)).at(-1)!.seq!;
    await appendAssistantDeliverySpan(2, "中间段");
    const afterMiddleSeq = (await store.messages(dmB.id)).at(-1)!.seq!;
    await appendAssistantDeliverySpan(13, "第二段");

    // Pre-create an active ACP block covering the middle span so uncovered history is split into two disjoint stretches
    const ctxB = await Context.open(store, dmB.id);
    await ctxB.compress([
      {
        startRef: `m${String(afterIsland1Seq + 1).padStart(5, "0")}`,
        endRef: `m${String(afterMiddleSeq - 1).padStart(5, "0")}`,
        summary: "Earlier compressed middle milestone block preserving verified task IDs and outcomes.",
      },
    ]);
    assert.equal((await ctxB.live()).length, 1);
    const preTokensB = await ctxB.promptTokens();
    assert(preTokensB >= 320_000, `expected >=320K projected tokens across disjoint islands, got ${preTokensB}`);

    let mainCallsB = 0;
    let summaryCallsB = 0;
    let sentTokensB = 0;
    let sentFoldCountB = 0;
    const compactedEvents: any[] = [];
    const onEvent = (ev: any) => {
      if (ev.type === "compacted" && ev.session === dmB.id) compactedEvents.push(ev.data);
    };
    engine.events.on("event", onEvent);
    try {
      engine.providers.chat = async (_model, _system, messages, _tools, _signal, _emit, _session, _cacheKey, _defer, _scope, scene) => {
        if (scene === "acp-emergency") {
          summaryCallsB++;
          return {
            role: "assistant",
            text: `Multi-segment emergency summary #${summaryCallsB} preserving user requests, task references, and outcomes.`,
          };
        }
        mainCallsB++;
        sentTokensB = estimate(messages);
        sentFoldCountB = messages.filter((m) => m.text?.includes("<acp-block ")).length;
        return { role: "assistant", text: "收到提醒并已秒回。" };
      };

      // Pass phaseOpts.notice so combinedPhaseNotice is non-empty (exercises the else branch + initialCanonicalView invalidation)
      await engine.run(
        dmB.id,
        { role: "user", text: "hi" },
        undefined,
        undefined,
        false,
        { notice: "[测试阶段提示] 验证 combinedPhaseNotice 分支快照刷新" },
      );
      assert.equal(mainCallsB, 1);
      assert(summaryCallsB >= 2 && summaryCallsB <= 4, `expected 2..4 bounded emergency passes across disjoint islands, got ${summaryCallsB}`);
      assert(sentFoldCountB >= 3, `expected existing block + 2 new emergency blocks in sent view, got ${sentFoldCountB}`);
      assert(sentTokensB < 110_000, `expected compacted view <110K tokens on combinedPhaseNotice path, got ${sentTokensB}`);
      assert.equal(compactedEvents.length, 1);
      assert.equal(compactedEvents[0].status, "applied");
      assert(compactedEvents[0].savedTokens > 200_000);
    } finally {
      engine.events.off("event", onEvent);
    }

    // Case C: protected recent tail itself exceeds emergency threshold -> Pass 1 folds older span, Pass 2 sees no further savings ("rejected"), loop exits early without clobbering applied receipt
    const dmC = await store.newSession({
      title: "尾部超大私聊C",
      cwd: profile.cwd,
      ownerId: profile.ownerId,
      employeeId: "default",
    });
    // Older compressible span (~140K) + protected recent unit (~115K > 95,744 emergency threshold)
    for (let i = 1; i <= 10; i++) {
      await store.append(dmC.id, { role: "user", text: `早期提问 #${i}` });
      await store.append(dmC.id, { role: "assistant", text: `早期长回复 #${i}：${"历史阶段记录说明。".repeat(1600)}` });
    }
    await store.append(dmC.id, { role: "user", text: "倒数第二轮大文本消息" });
    await store.append(dmC.id, { role: "assistant", text: `倒数第二轮超长回复：${"受保护尾部大段原文内容。".repeat(9500)}` });

    let summaryCallsC = 0;
    let sentHasFoldC = false;
    const compactedC: any[] = [];
    const onEventC = (ev: any) => {
      if (ev.type === "compacted" && ev.session === dmC.id) compactedC.push(ev.data);
    };
    engine.events.on("event", onEventC);
    try {
      engine.providers.chat = async (_model, _system, messages, _tools, _signal, _emit, _session, _cacheKey, _defer, _scope, scene) => {
        if (scene === "acp-emergency") {
          summaryCallsC++;
          return {
            role: "assistant",
            text: "Summary of older turns while recent protected tail remains over threshold.",
          };
        }
        sentHasFoldC = messages.some((m) => m.text?.includes("<acp-block "));
        return { role: "assistant", text: "ok" };
      };
      await engine.run(dmC.id, { role: "user", text: "最新一轮消息" });
      // Pass 1 summarizes & applies fold; Pass 2 immediately rejects (no uncovered units before protectedStart) and breaks without calling summarize again
      assert.equal(summaryCallsC, 1);
      assert(sentHasFoldC, "Pass 1 fold survived Pass 2 rejection and reached main model");
      assert.equal(compactedC.length, 1);
      assert.equal(compactedC[0].status, "applied");
      assert(compactedC[0].savedTokens > 80_000);
    } finally {
      engine.events.off("event", onEventC);
    }
  } finally {
    await engine.close();
    await store.close();
  }
});
