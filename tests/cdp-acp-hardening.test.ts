import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveContextMode, type Model } from "../server/core/config";
import { Context, estimate } from "../server/core/context";
import { outputBudget } from "../server/core/provider";
import { Store, type Message } from "../server/core/store";
import { Engine, classifyBrowserCdpTimeout, detectCdpContentionReason } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools } from "../server/core/tools";
import { createProgressWatchdog, extractPhaseEvidence } from "../server/core/agent-phase";

test("resolveContextMode defaults to acp when omitted and normalizes the retired auto mode", async () => {
  assert.equal(resolveContextMode(undefined), "acp");
  assert.equal(resolveContextMode({}), "acp");
  assert.equal(resolveContextMode({ contextMode: "" }), "acp");
  assert.equal(resolveContextMode({ contextMode: "acp" }), "acp");
  assert.equal(resolveContextMode({ contextMode: "auto" }), "acp");

  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    await store.put("config", {
      model: "p/m",
      provider: { p: { api: "openai-completions", baseURL: "https://unused.test", models: { m: { limit: { context: 128000, output: 8192 } } } } },
    });
    const session = await store.newSession({ cwd: process.cwd(), scene: "lightweight", model: "p/m", title: "ACP default" });
    const cfg = await engine.config(session);
    const tools = await Tools.create(engine, session, cfg, new AbortController().signal, () => {});
    assert.equal(tools.context.mode, "acp", "Tools.create must default to acp when contextMode is unset");
    await tools.close();
  } finally {
    await engine.close();
    await store.close();
  }
});

test("outputBudget and estimate ignore encrypted opaque ciphertext and signature blobs", () => {
  const model: Model = {
    selection: "p/sol",
    provider: "p",
    id: "sol",
    api: "openai-responses",
    baseURL: "https://unused.test",
    apiKey: "",
    headers: {},
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    supportsImages: true,
    options: {},
  };

  // Reproduce a 240-turn session with >3MB of base64 encrypted_content in opaque reasoning blocks.
  const rows: Message[] = [
    { seq: 1, role: "user", text: "Audit chart styles" },
  ];
  const cipher = "A".repeat(14_000);
  for (let i = 0; i < 240; i++) {
    rows.push({
      seq: i * 2 + 2,
      role: "assistant",
      text: "Checking item " + i,
      signature: "S".repeat(2048),
      opaque: [
        { id: `rs_${i}`, type: "reasoning", encrypted_content: cipher, summary: [{ type: "summary_text", text: "short summary" }] },
        { type: "redacted_thinking", data: "R".repeat(4096) },
      ],
    });
    rows.push({
      seq: i * 2 + 3,
      role: "tool",
      callId: `c_${i}`,
      name: "read",
      text: "ok",
    });
  }

  const budget = outputBudget(model, "system prompt", rows, []);
  assert.equal(budget, 128_000, "3MB+ encrypted_content ciphertext must not trigger false outputBudget exhaustion");

  const withCipher = estimate(rows[1]);
  const withoutCipher = estimate({
    ...rows[1],
    signature: undefined,
    opaque: [{ id: "rs_0", type: "reasoning", summary: [{ type: "summary_text", text: "short summary" }] }],
  });
  assert(Math.abs(withCipher - withoutCipher) < 50, `estimate should ignore encrypted_content/signature/redacted data (got ${withCipher} vs ${withoutCipher})`);
});

test("explicit auto-mode forced compact returns positive savedTokens so overflow recovery succeeds", async () => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    await store.put("config", {
      model: "p/m",
      contextMode: "auto",
      provider: { p: { api: "openai-completions", baseURL: "https://unused.test", models: { m: { limit: { context: 128000, output: 8192 } } } } },
    });
    const session = await store.newSession({ cwd: process.cwd(), scene: "lightweight", model: "p/m", title: "auto compact" });
    await store.append(session.id, { role: "user", text: "Do work" });
    for (let i = 0; i < 6; i++) {
      await store.append(session.id, { role: "assistant", calls: [{ id: `c${i}`, name: "read", arguments: { path: `/tmp/f${i}.txt` } }] });
      await store.append(session.id, { role: "tool", callId: `c${i}`, name: "read", text: "x".repeat(4000) });
    }
    await store.append(session.id, { role: "assistant", text: "done batch" });

    engine.providers.chat = async () => ({ role: "assistant", text: "Compact checkpoint summary." });
    const cfg = await engine.config(session);
    const model = await engine.catalog.resolve(cfg, "p/m");
    const tools = await Tools.create(engine, session, cfg, new AbortController().signal, () => {});
    try {
      const receipt = await engine.compact(tools, model, "system", true);
      assert.equal(receipt?.status, "applied");
      assert(typeof receipt?.savedTokens === "number" && receipt.savedTokens > 0, `expected positive savedTokens, got ${JSON.stringify(receipt)}`);
    } finally {
      await tools.close();
    }
  } finally {
    await engine.close();
    await store.close();
  }
});

test("Chrome headless idle-tab LRU eviction closes oldest unowned tabs without touching owned, human, or blank tabs, and forwards viewError", async () => {
  const store = await Store.open(":memory:");
  const bridge = new ChromeBridge() as any;
  bridge.privateInstance = true;
  const closedTags: string[] = [];
  const liveTabs: any[] = [
    { tag: "C1-h", url: "about:blank", title: "", active: true, controllable: true },
    { tag: "C2-h", url: "http://heavy.test/a", title: "A", active: true, controllable: true },
    { tag: "C3-h", url: "http://heavy.test/b", title: "B", active: true, controllable: true },
    { tag: "C4-h", url: "http://heavy.test/c", title: "C", active: true, controllable: true },
    { tag: "C5-h", url: "http://heavy.test/human", title: "Human", active: true, controllable: true },
  ];
  bridge.request = async (op: string, payload: any) => {
    if (op === "tabs") return { tabs: [...liveTabs] };
    if (op === "close_tab") {
      closedTags.push(payload.tabTag);
      const idx = liveTabs.findIndex((t) => t.tag === payload.tabTag);
      if (idx >= 0) liveTabs.splice(idx, 1);
      return { tabTag: payload.tabTag, tabs: [...liveTabs] };
    }
    if (op === "open") {
      const tag = "C6-h";
      liveTabs.push({ tag, url: payload.url, title: "New", active: true, controllable: true });
      return { tabTag: tag, tabs: [...liveTabs], viewError: "Chrome 调试命令响应超时 (Page.createIsolatedWorld)" };
    }
    throw Error("unexpected op " + op);
  };

  const chrome = new Chrome(store, bridge, "");
  chrome.maxHeadlessTabs = 3;
  try {
    // Seed known tabs + ownership + human touch
    await chrome.execute("s-init", process.cwd(), { operation: "browser_tabs", action: "list" }, new AbortController().signal);
    await chrome.claimTab("s-active", "C3-h", true);
    await chrome.claimTab("browser-view:user1", "C5-h", false);

    // Open a new tab from s-new: C2-h and C4-h are unowned idle tabs -> C2-h (and C4-h if over limit) should be evicted,
    // while C1-h (about:blank), C3-h (owned by s-active), C5-h (human-touched), and C6-h (newly opened) must remain.
    const opened = await chrome.execute(
      "s-new",
      process.cwd(),
      { operation: "browser_tabs", action: "open", url: "http://heavy.test/new" },
      new AbortController().signal,
      undefined,
      { exclusive: true, used: async () => {}, opened: async () => {} },
    );

    assert(closedTags.includes("C2-h"), `oldest unowned tab C2-h should be evicted; closed=${JSON.stringify(closedTags)}`);
    assert(closedTags.includes("C4-h"), `second unowned tab C4-h should be evicted to respect maxHeadlessTabs=3; closed=${JSON.stringify(closedTags)}`);
    assert(!closedTags.includes("C1-h"), "about:blank must not be evicted");
    assert(!closedTags.includes("C3-h"), "actively owned tab C3-h must not be evicted");
    assert(!closedTags.includes("C5-h"), "human-touched tab C5-h must not be evicted");
    assert(!closedTags.includes("C6-h"), "newly opened tab C6-h must not be evicted");
    assert.match(String(opened.viewError || ""), /Page\.createIsolatedWorld/, "open must surface viewError when initial doView fails");
  } finally {
    await store.close();
  }
});

test("Engine CDP contention detection and adaptive serial throttling cooldown", async () => {
  assert.ok(detectCdpContentionReason({ errors: ["Chrome 调试命令响应超时 (Page.createIsolatedWorld)"] }, ""));
  assert.ok(detectCdpContentionReason({ errors: [] }, "页面主线程繁忙，定位目标超时"));
  assert.ok(detectCdpContentionReason({ errors: ['{"code":-32603,"message":"Internal error"}'] }, ""));
  assert.equal(detectCdpContentionReason({ errors: ["404 Not Found"] }, "ok"), undefined);

  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    const scope = "owner-1";
    const t0 = 1_700_000_000_000;
    assert.equal(engine.isBrowserSerialThrottled(scope, t0), false);
    // Single serial hit does not immediately throttle; second serial hit within 120s does.
    assert.equal(engine.recordBrowserCdpContention(scope, false, "timeout 1", t0), false);
    assert.equal(engine.isBrowserSerialThrottled(scope, t0 + 1000), false);
    assert.equal(engine.recordBrowserCdpContention(scope, false, "timeout 2", t0 + 5000), true);
    assert.equal(engine.isBrowserSerialThrottled(scope, t0 + 10_000), true);
    assert.equal(engine.isBrowserSerialThrottled(scope, t0 + 5000 + Engine.BROWSER_SERIAL_COOLDOWN_MS + 1), false);

    // Concurrent batch hit throttles immediately on first hit.
    const scope2 = "owner-2";
    assert.equal(engine.recordBrowserCdpContention(scope2, true, "Page.createIsolatedWorld", t0), true);
    assert.equal(engine.isBrowserSerialThrottled(scope2, t0 + 1000), true);
  } finally {
    await engine.close();
    await store.close();
  }
});

test("ui_polish_agent progress watchdog does not reset on repeated identical ui_visual_diff metrics with random filenames", () => {
  const wd = createProgressWatchdog({ role: "ui_polish_agent", nudgeAfter: 3, breakAfterNudge: 2 });
  const call = { id: "d1", name: "ui_visual_diff", arguments: { design: "/tmp/design.png", actual: "/tmp/actual.png" } };
  const makeOutcome = (idx: number) => ({
    value: {
      metrics: { width: 32, height: 1, pixelDiffRatio: 0, edgeSimilarity: 1, structuralSimilarity: 1 },
      sideBySide: `/api/files/diff-${idx}.png`,
    },
  });

  // First unique diff counts as substantive progress.
  assert.equal(wd.observe([call], [makeOutcome(1)]).action, "ok");
  // Subsequent identical metric diffs (even with unique sideBySide filenames) must NOT count as progress.
  assert.equal(wd.observe([call], [makeOutcome(2)]).action, "ok");
  assert.equal(wd.observe([call], [makeOutcome(3)]).action, "ok");
  assert.equal(wd.observe([call], [makeOutcome(4)]).action, "nudge");
  assert.equal(wd.observe([call], [makeOutcome(5)]).action, "ok");
  assert.equal(wd.observe([call], [makeOutcome(6)]).action, "break");
});

test("classifyBrowserCdpTimeout splits contention / single-tab hang / ambiguous and ignores prose method mentions", () => {
  const singleTabError = "Chrome 调试命令响应超时（当前仅此 1 个内容标签，非多标签并发争抢；目标页面渲染主线程持续无响应）；只读观察未修改页面 (Runtime.evaluate)";

  // 1) Concurrent batches are real contention even when the payload looks single-tab.
  assert.deepEqual(
    classifyBrowserCdpTimeout({ errors: [singleTabError] }, "", { concurrentBrowser: true }),
    { kind: "contention", reason: singleTabError },
  );

  // 2) Extension-confirmed single content tab -> page hang, not channel contention.
  assert.equal(classifyBrowserCdpTimeout({ errors: [singleTabError] }, "")?.kind, "single_tab_hang");
  assert.equal(classifyBrowserCdpTimeout({ errors: [] }, "Chrome 调试命令响应超时（当前仅此 1 个内容标签）")?.kind, "single_tab_hang");

  // 3) Unproven context keeps serial throttling.
  assert.equal(classifyBrowserCdpTimeout({ errors: ["Chrome 调试命令响应超时 (Page.createIsolatedWorld)"] }, "")?.kind, "ambiguous");
  assert.equal(classifyBrowserCdpTimeout({ errors: ["404 Not Found"] }, "ok"), undefined);

  // 4) Prose that merely names a CDP method must not look like a timeout.
  assert.equal(detectCdpContentionReason({ errors: [] }, "我用 Runtime.evaluate 读取了 window.echarts，页面正常。"), undefined);
  assert.equal(detectCdpContentionReason({ errors: [] }, "Page.createIsolatedWorld 已创建隔离上下文"), undefined);
  assert.equal(detectCdpContentionReason({ errors: [] }, "Runtime.evaluate 读取失败：超时")?.includes("Runtime.evaluate"), true);
  assert.ok(detectCdpContentionReason({ errors: [] }, "Chrome 调试命令响应超时 (Runtime.evaluate)"));
});

test("extractPhaseEvidence records unrecovered viewError per tab and clears it after a real observe", () => {
  const rows: any[] = [
    { seq: 1, role: "assistant", calls: [{ id: "o1", name: "browser_tabs", arguments: { action: "open", url: "https://heavy.example/charts" } }] },
    { seq: 2, role: "tool", callId: "o1", name: "browser_tabs", text: JSON.stringify({
      tabTag: "C1-x",
      tabs: [{ tag: "C1-x", url: "https://heavy.example/charts", title: "Charts", active: true }],
      viewError: "Chrome 调试命令响应超时（当前仅此 1 个内容标签，非多标签并发争抢）(Runtime.evaluate)",
    }) },
    // browser_tabs(list) carries no view payload: it must not clear the pending view error.
    { seq: 3, role: "assistant", calls: [{ id: "o2", name: "browser_tabs", arguments: { action: "list" } }] },
    { seq: 4, role: "tool", callId: "o2", name: "browser_tabs", text: JSON.stringify({ tabTag: "C1-x", tabs: [{ tag: "C1-x", url: "https://heavy.example/charts", active: true }] }) },
  ];
  const pending = extractPhaseEvidence("browser_agent", rows as any);
  assert.ok((pending.evidence as any).errors.some((e: string) => /browser_tabs: .*响应超时/.test(e)), `viewError must surface in evidence.errors, got ${JSON.stringify((pending.evidence as any).errors)}`);
  assert.equal(pending.hasHardError, true);

  // A real observation on the same tab proves the timeout was transient.
  const recovered = extractPhaseEvidence("browser_agent", [...rows,
    { seq: 5, role: "assistant", calls: [{ id: "v1", name: "browser_view", arguments: { tab: "C1-x" } }] },
    { seq: 6, role: "tool", callId: "v1", name: "browser_view", text: JSON.stringify({ tabTag: "C1-x", url: "https://heavy.example/charts", snapshotId: "s1", observeMs: 4, items: [], text: "ok" }) },
  ] as any);
  assert.deepEqual((recovered.evidence as any).errors, [], "successful observe must clear the same-tab view error");
  assert.equal(recovered.hasHardError, false);

  // An error without a tabTag has nowhere to recover from, so it stays global.
  const global = extractPhaseEvidence("browser_agent", [
    { seq: 1, role: "assistant", calls: [{ id: "g1", name: "browser_act", arguments: { actions: [] } }] },
    { seq: 2, role: "tool", callId: "g1", name: "browser_act", text: JSON.stringify({ viewError: "Chrome 调试命令响应超时 (Page.createIsolatedWorld)" }) },
  ] as any);
  assert.ok((global.evidence as any).errors.some((e: string) => /browser_act: Chrome 调试命令响应超时/.test(e)));
});
