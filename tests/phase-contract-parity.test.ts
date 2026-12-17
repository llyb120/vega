import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildPhaseExitSelfCheckNudge,
  diffGitWorktreeFiles,
  evaluatePhaseVerification,
  extractPhaseEvidence,
  mergeEvidenceFilesChanged,
  phaseReceiptNext,
  snapshotGitWorktree,
  specialistSystemPrompt,
  UI_POLISH_TOOLS,
  UNMET_CHECK_LABELS,
  type BrowserPhaseEvidence,
  type CodePhaseEvidence,
  type UiPolishPhaseEvidence,
} from "../server/core/agent-phase";
import { CHROME_RULES, chromeRules, phaseDynamicPrompt } from "../server/core/prompt";
import {
  buildPhaseContextBrief,
  executePhaseContextTool,
  loadTaskBrief,
  recordPhaseInBrief,
} from "../server/core/phase-context";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools } from "../server/core/tools";
import { Redactor } from "../server/core/util";

test("chromeRules(names) filters advertised tools dynamically while keeping CHROME_RULES backward-compatible", () => {
  // Default export preserves all legacy browser + readonly ui_* rules
  assert.equal(CHROME_RULES, chromeRules());
  assert.ok(CHROME_RULES.includes("browser_eval"));
  assert.ok(CHROME_RULES.includes("browser_download"));
  assert.ok(CHROME_RULES.includes("browser_experience"));
  assert.ok(CHROME_RULES.includes('world="main"'));
  assert.ok(CHROME_RULES.includes("ui_capture_element / ui_sample_pixels"));

  // ui_polish_agent whitelist excludes browser_eval / browser_download / browser_experience
  const uiPolishSet = new Set([
    "browser_tabs",
    "browser_view",
    "browser_act",
    "browser_debug",
    "browser_video",
    ...UI_POLISH_TOOLS,
  ]);
  const uiRules = chromeRules(uiPolishSet);
  assert.ok(uiRules.includes("browser_video(clips="));
  assert.ok(!uiRules.includes("browser_eval"), "ui_polish chromeRules must not advertise browser_eval");
  assert.ok(!uiRules.includes("browser_download"), "ui_polish chromeRules must not advertise browser_download");
  assert.ok(!uiRules.includes("browser_experience"), "ui_polish chromeRules must not advertise browser_experience");
  assert.ok(uiRules.includes("browser_tabs / browser_view / browser_act / browser_debug"));
  assert.ok(uiRules.includes("ui_style_patch"));
  assert.ok(uiRules.includes("ui_visual_diff"));
  assert.ok(uiRules.includes('browser_act(steps=[{op:"wait", ms:...}])'));
  assert.ok(uiRules.includes('browser_debug(kind="all")'));

  // browser_agent whitelist keeps browser_eval/download/experience + readonly ui_* only
  const browserAgentSet = new Set([
    "browser_tabs",
    "browser_view",
    "browser_act",
    "browser_eval",
    "browser_download",
    "browser_debug",
    "browser_experience",
    "browser_video",
    "ui_capture_element",
    "ui_sample_pixels",
  ]);
  const browserRules = chromeRules(browserAgentSet);
  assert.ok(browserRules.includes("browser_act(record=true)"));
  assert.ok(browserRules.includes("browser_eval"));
  assert.ok(browserRules.includes("browser_experience"));
  assert.ok(browserRules.includes("只读视觉/像素采样工具 ui_capture_element / ui_sample_pixels"));
  assert.ok(!browserRules.includes("ui_style_patch"));

  // Minimal set without debug/eval/ui_* omits all absent tool mentions
  const minimal = chromeRules(new Set(["browser_tabs", "browser_view", "browser_act"]));
  assert.ok(!minimal.includes("browser_video"));
  assert.ok(!minimal.includes("browser_eval"));
  assert.ok(!minimal.includes("browser_debug"));
  assert.ok(!minimal.includes("browser_experience"));
  assert.ok(!minimal.includes("ui_sample_pixels"));
  assert.ok(!minimal.includes("ui_capture_element"));
});

test("phaseDynamicPrompt drives browser status line by capability and supports ui_polish_agent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-phase-dyn-"));
  try {
    const uiCloud = await phaseDynamicPrompt({
      id: "s-ui-cloud",
      phaseRole: "ui_polish_agent",
      cwd: dir,
      localAgent: false,
      localBrowser: false,
    } as any);
    assert.ok(uiCloud.includes("当前浏览器：服务端私有 Chrome。"), "ui_polish_agent must receive cloud browser status");

    const uiLocal = await phaseDynamicPrompt({
      id: "s-ui-local",
      phaseRole: "ui_polish_agent",
      cwd: dir,
      localAgent: true,
      localBrowser: true,
      clientName: "dev-mac",
    } as any);
    assert.ok(uiLocal.includes("当前浏览器：本机客户端 Chrome。"), "ui_polish_agent must receive client browser status");

    const codeDefault = await phaseDynamicPrompt({
      id: "s-code",
      phaseRole: "code_agent",
      cwd: dir,
      localAgent: false,
      localBrowser: false,
    } as any);
    assert.ok(!codeDefault.includes("当前浏览器："), "code_agent without browser capability should not get browser status");

    const codeWithBrowserCapability = await phaseDynamicPrompt(
      {
        id: "s-code-cap",
        phaseRole: "code_agent",
        cwd: dir,
        localAgent: false,
        localBrowser: false,
      } as any,
      "",
      { hasBrowserTools: true },
    );
    assert.ok(
      codeWithBrowserCapability.includes("当前浏览器：服务端私有 Chrome。"),
      "explicit hasBrowserTools capability must inject browser status regardless of role",
    );

    const browserWithoutCapability = await phaseDynamicPrompt(
      {
        id: "s-browser-nocap",
        phaseRole: "browser_agent",
        cwd: dir,
        localAgent: false,
        localBrowser: false,
      } as any,
      "",
      { hasBrowserTools: false },
    );
    assert.ok(!browserWithoutCapability.includes("当前浏览器："));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("specialistSystemPrompt('ui_polish_agent') and Tools definitions/rules keep prompt/whitelist parity", async () => {
  const prompt = specialistSystemPrompt("ui_polish_agent");
  assert.ok(!prompt.includes("browser_eval"), "ui_polish_agent system prompt must not instruct unavailable browser_eval");
  assert.ok(prompt.includes("ui_inspect_styles"));
  assert.ok(prompt.includes("ui_capture_element"));
  assert.ok(prompt.includes("browser_debug"));
  assert.ok(prompt.includes("browser_view"));
  assert.ok(prompt.includes("_after"), "ui_polish_agent prompt should include parallel batching / _after guidance");
  assert.ok(prompt.includes("phase_context"), "ui_polish_agent prompt should include phase_context truncation recovery");
  assert.ok(prompt.includes("task_brief"), "ui_polish_agent prompt should include task_brief truncation recovery");

  const dir = await mkdtemp(join(tmpdir(), "vega-tools-parity-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    const config: any = {
      model: "",
      scenes: { lightweight: ["p/v"], coding: ["p/v"], computer: ["p/v"], ui_polish: ["p/v"] },
      provider: {
        p: {
          api: "openai-completions",
          baseURL: "https://unused.test",
          models: {
            v: { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } },
          },
        },
      },
    };
    await store.put("config", config);
    const session = await store.newSession({
      cwd: dir,
      title: "UI Polish",
      scene: "ui_polish",
      employeeId: "e1",
      taskId: "t1",
      phaseRole: "ui_polish_agent",
    });
    const tools = await Tools.create(engine, session, config, new AbortController().signal, () => {});
    const defs = await tools.definitions();
    const names = new Set(defs.map((d) => d.name));
    assert.ok(!names.has("browser_eval"));
    assert.ok(!names.has("browser_download"));
    assert.ok(!names.has("browser_experience"));

    const searchDef = defs.find((d) => d.name === "search_context");
    const phaseCtxDef = defs.find((d) => d.name === "phase_context");
    const briefDef = defs.find((d) => d.name === "task_brief");
    assert.ok(searchDef?.description.includes("ui_polish_agent"));
    assert.ok(phaseCtxDef?.description.includes("ui_polish_agent"));
    assert.ok(briefDef?.description.includes("ui_polish_agent"));

    const rules = await tools.rules();
    assert.ok(rules.includes("[Chrome 规则]"));
    assert.ok(!rules.includes("browser_eval"), "ui_polish_agent dynamic tools.rules() must not mention browser_eval");
    assert.ok(!rules.includes("browser_download"), "ui_polish_agent dynamic tools.rules() must not mention browser_download");
    assert.ok(!rules.includes("browser_experience"), "ui_polish_agent dynamic tools.rules() must not mention browser_experience");
  } finally {
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("snapshotGitWorktree, diffGitWorktreeFiles, and mergeEvidenceFilesChanged catch bash/committed edits safely", async () => {
  const nonGitDir = await mkdtemp(join(tmpdir(), "vega-nongit-"));
  const repoDir = await mkdtemp(join(tmpdir(), "vega-git-snap-"));
  try {
    // Non-git directory returns null / [] silently
    const nonGitSnap = await snapshotGitWorktree(nonGitDir);
    assert.equal(nonGitSnap, null);
    assert.deepEqual(await diffGitWorktreeFiles(nonGitSnap, nonGitDir), []);
    assert.deepEqual(await diffGitWorktreeFiles(null, repoDir), []);

    // Initialize temp git repo with tracked files
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repoDir, ...args], { stdio: "pipe", windowsHide: true });
    git("init");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test User");
    await writeFile(join(repoDir, "tracked.ts"), "export const v = 1;\n", "utf8");
    await writeFile(join(repoDir, "pre-dirty.ts"), "export const d = 1;\n", "utf8");
    await writeFile(join(repoDir, "touched-again.ts"), "export const t = 1;\n", "utf8");
    git("add", ".");
    git("commit", "-m", "init");

    // Pre-existing dirty files BEFORE phase starts
    await writeFile(join(repoDir, "pre-dirty.ts"), "export const d = 2;\n", "utf8");
    await writeFile(join(repoDir, "touched-again.ts"), "export const t = 2;\n", "utf8");

    const before = await snapshotGitWorktree(repoDir);
    assert.ok(before instanceof Map);

    // Simulate bash/heredoc edits bypassing edit/write tools:
    // 1) modify tracked file; 2) add untracked file; 3) re-edit already-dirty file with different size
    await writeFile(join(repoDir, "tracked.ts"), "export const v = 2;\n", "utf8");
    await writeFile(join(repoDir, "new-file.ts"), "export const n = 1;\n", "utf8");
    await writeFile(join(repoDir, "touched-again.ts"), "export const t = 222222;\n", "utf8");

    const changed = await diffGitWorktreeFiles(before, repoDir);
    const norm = (p: string) => resolve(p).replace(/\\/g, "/").toLowerCase();
    const changedNorm = new Set(changed.map(norm));
    assert.ok(changedNorm.has(norm(join(repoDir, "tracked.ts"))));
    assert.ok(changedNorm.has(norm(join(repoDir, "new-file.ts"))));
    assert.ok(changedNorm.has(norm(join(repoDir, "touched-again.ts"))));
    assert.ok(!changedNorm.has(norm(join(repoDir, "pre-dirty.ts"))), "untouched pre-existing dirty file must not be falsely reported");

    // Also catch files committed inside the phase (HEAD advances, worktree clean for committed file)
    git("add", "tracked.ts");
    git("commit", "-m", "edit tracked");
    const afterCommitChanged = await diffGitWorktreeFiles(before, repoDir);
    assert.ok(
      afterCommitChanged.map(norm).includes(norm(join(repoDir, "tracked.ts"))),
      "committed bash edits must still be detected via HEAD diff",
    );

    // mergeEvidenceFilesChanged deduplicates and enforces 40-file cap
    const codeEv: CodePhaseEvidence = {
      filesChanged: [join(repoDir, "tracked.ts").replace(/\\/g, "/")],
      commands: [],
      failedCommands: 0,
    };
    const many = [
      join(repoDir, "tracked.ts"), // duplicate with native separator
      join(repoDir, "new-file.ts"),
      ...Array.from({ length: 50 }, (_, i) => `/repo/extra-${i}.ts`),
    ];
    mergeEvidenceFilesChanged(codeEv, many);
    assert.equal(codeEv.filesChanged.length, 40, "filesChanged must respect the 40-file cap");
    assert.equal(
      codeEv.filesChanged.filter((f) => norm(f) === norm(join(repoDir, "tracked.ts"))).length,
      1,
      "duplicate paths must be deduplicated",
    );

    // No-op on browser_agent evidence without filesChanged
    const browserEv: BrowserPhaseEvidence = {
      visitedUrls: [],
      tabs: [],
      screenshots: [],
      documentPaths: [],
      errors: [],
    };
    mergeEvidenceFilesChanged(browserEv, [join(repoDir, "new-file.ts")]);
    assert.equal("filesChanged" in browserEv, false);
  } finally {
    await rm(nonGitDir, { recursive: true, force: true });
    await rm(repoDir, { recursive: true, force: true });
  }
});

test("extractPhaseEvidence check counts, evaluatePhaseVerification, buildPhaseExitSelfCheckNudge, and phaseReceiptNext cover all 3 roles", () => {
  // 1. code_agent read-only research -> not_applicable
  const readOnlyCode = extractPhaseEvidence("code_agent", [
    { seq: 1, role: "assistant", thinking: "", opaque: [], calls: [{ id: "r1", name: "read", arguments: { path: "/repo/a.ts" } }] },
    { seq: 2, role: "tool", callId: "r1", name: "read", text: "1|export const x = 1;" },
  ]);
  const vReadOnly = evaluatePhaseVerification("code_agent", readOnlyCode.evidence);
  assert.deepEqual(vReadOnly, { verificationStatus: "not_applicable", unmetChecks: [] });
  assert.equal(buildPhaseExitSelfCheckNudge("code_agent", vReadOnly), null);

  // 2. code_agent bash-edited file with 0 passing checks (only failed lint) -> unverified
  const bashEditedCode = extractPhaseEvidence("code_agent", [
    { seq: 1, role: "assistant", thinking: "", opaque: [], calls: [
      { id: "b1", name: "bash", arguments: { command: "python3 -c 'open(\"/repo/a.ts\",\"w\").write(\"x\")'" } },
      { id: "b2", name: "bash", arguments: { command: "npm run lint" } },
    ] },
    { seq: 2, role: "tool", callId: "b1", name: "bash", text: JSON.stringify({ exitCode: 0, output: "" }) },
    { seq: 3, role: "tool", callId: "b2", name: "bash", error: true, text: JSON.stringify({ exitCode: 1, error: "lint err" }) },
  ]);
  mergeEvidenceFilesChanged(bashEditedCode.evidence, ["/repo/a.ts"]);
  const bashCodeEv = bashEditedCode.evidence as CodePhaseEvidence;
  assert.equal(bashCodeEv.passedChecks, undefined);
  assert.equal(bashCodeEv.failedChecks, 1);
  const vCodeUnverified = evaluatePhaseVerification("code_agent", bashCodeEv);
  assert.deepEqual(vCodeUnverified, { verificationStatus: "unverified", unmetChecks: ["no_check_command_after_edit"] });
  const codeNudge = buildPhaseExitSelfCheckNudge("code_agent", vCodeUnverified);
  assert.ok(codeNudge && codeNudge.includes("no_check_command_after_edit") && !codeNudge.includes("thinking"));
  const codeNext = phaseReceiptNext("code_agent", "completed", { phaseSession: "s-code", verification: vCodeUnverified });
  assert.ok(codeNext.includes("unverified") && codeNext.includes("no_check_command_after_edit") && codeNext.includes('resumePhase="s-code"'));

  // 3. code_agent edited + passing background check via bash_poll -> verified (even with empty thinking: "")
  const passedCode = extractPhaseEvidence("code_agent", [
    { seq: 1, role: "assistant", thinking: "", opaque: [], calls: [
      { id: "e1", name: "edit", arguments: { path: "/repo/a.ts" } },
      { id: "b1", name: "bash", arguments: { command: "npm run check" } },
    ] },
    { seq: 2, role: "tool", callId: "e1", name: "edit", text: JSON.stringify({ path: "/repo/a.ts" }) },
    { seq: 3, role: "tool", callId: "b1", name: "bash", text: "已转到后台运行，job_id=7" },
    { seq: 4, role: "assistant", thinking: "", opaque: [], calls: [{ id: "bp1", name: "bash_poll", arguments: { job_id: 7 } }] },
    { seq: 5, role: "tool", callId: "bp1", name: "bash_poll", text: JSON.stringify({ jobId: 7, exitCode: 0, output: "ok" }) },
  ]);
  assert.equal((passedCode.evidence as CodePhaseEvidence).passedChecks, 1);
  const vCodeVerified = evaluatePhaseVerification("code_agent", passedCode.evidence);
  assert.deepEqual(vCodeVerified, { verificationStatus: "verified", unmetChecks: [] });
  assert.equal(buildPhaseExitSelfCheckNudge("code_agent", vCodeVerified), null);

  // 4. ui_polish_agent edited file with 0 browser / ui_* calls -> unverified
  const uiUnverifiedEv: UiPolishPhaseEvidence = {
    filesChanged: ["/repo/utils/echartsUtils.ts"],
    commands: [],
    failedCommands: 0,
    visitedUrls: [],
    tabs: [],
    screenshots: [],
    documentPaths: [],
    errors: [],
    captures: [],
    diffs: [],
    specChecks: [],
    patchesApplied: 0,
    patchesActive: 0,
    snapshots: [],
  };
  const vUiUnverified = evaluatePhaseVerification("ui_polish_agent", uiUnverifiedEv);
  assert.deepEqual(vUiUnverified, { verificationStatus: "unverified", unmetChecks: ["no_browser_or_ui_tool_used"] });
  const uiNudge = buildPhaseExitSelfCheckNudge("ui_polish_agent", vUiUnverified);
  assert.ok(uiNudge && uiNudge.includes("no_browser_or_ui_tool_used"));
  const uiNext = phaseReceiptNext("ui_polish_agent", "completed", { phaseSession: "s-ui", verification: vUiUnverified });
  assert.ok(uiNext.includes("unverified") && uiNext.includes("no_browser_or_ui_tool_used"));

  // ui_polish_agent with capture evidence -> verified
  const uiVerifiedEv: UiPolishPhaseEvidence = {
    ...uiUnverifiedEv,
    captures: [{ selector: ".panel", url: "/api/files/cap.png" }],
  };
  assert.deepEqual(evaluatePhaseVerification("ui_polish_agent", uiVerifiedEv), {
    verificationStatus: "verified",
    unmetChecks: [],
  });

  // 5. browser_agent with no URLs / screenshots -> unverified; with visitedUrl -> verified
  const brUnverified = evaluatePhaseVerification("browser_agent", {
    visitedUrls: [],
    tabs: [],
    screenshots: [],
    documentPaths: [],
    errors: [],
  });
  assert.deepEqual(brUnverified, { verificationStatus: "unverified", unmetChecks: ["no_browser_evidence"] });
  assert.ok(buildPhaseExitSelfCheckNudge("browser_agent", brUnverified)?.includes("no_browser_evidence"));
  assert.deepEqual(
    evaluatePhaseVerification("browser_agent", {
      visitedUrls: [{ url: "https://example.com" }],
      tabs: [],
      screenshots: [],
      documentPaths: [],
      errors: [],
    }),
    { verificationStatus: "verified", unmetChecks: [] },
  );
});

test("recordPhaseInBrief persists verificationStatus, unmetChecks, and ui_polish evidence metrics across resumes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-brief-parity-"));
  const store = await Store.open(":memory:");
  try {
    const parent = await store.newSession({ cwd: dir, title: "main", scene: "lightweight" });
    const redact = new Redactor();

    // First run: unverified ui_polish_agent
    await recordPhaseInBrief(
      store,
      parent.id,
      {
        phaseSession: "ui-stage-1",
        role: "ui_polish_agent",
        seq: 148,
        status: "completed",
        verification: { verificationStatus: "unverified", unmetChecks: ["no_browser_or_ui_tool_used"] },
        task: "调整饼图标签样式",
        result: "已改源码，尚未视觉验证",
        evidence: {
          filesChanged: ["/repo/utils/echartsUtils.ts"],
          commands: [],
          failedCommands: 0,
          visitedUrls: [],
          tabs: [],
          screenshots: [],
          documentPaths: [],
          errors: [],
          captures: [],
          diffs: [],
          specChecks: [],
          patchesApplied: 0,
          patchesActive: 0,
          snapshots: [],
        },
      },
      redact,
    );

    let brief = await loadTaskBrief(store, parent.id);
    assert.equal(brief.phases.length, 1);
    assert.equal(brief.phases[0].verificationStatus, "unverified");
    assert.deepEqual(brief.phases[0].unmetChecks, ["no_browser_or_ui_tool_used"]);

    const renderedUnverified = await buildPhaseContextBrief(store, parent.id, {
      currentPhaseSession: "next-stage",
      role: "code_agent",
      redact,
    });
    assert.ok(renderedUnverified.includes("unverified(no_browser_or_ui_tool_used)"));

    // Resumed run: completes visual verification with captures/diffs/specChecks/patches/snapshots
    await recordPhaseInBrief(
      store,
      parent.id,
      {
        phaseSession: "ui-stage-1",
        role: "ui_polish_agent",
        seq: 160,
        status: "completed",
        verification: { verificationStatus: "verified", unmetChecks: [] },
        task: "补齐视觉对比验证",
        result: "已完成截图与 diff 核验",
        evidence: {
          filesChanged: ["/repo/utils/echartsUtils.ts"],
          commands: [],
          failedCommands: 0,
          visitedUrls: [{ url: "https://dev.example.test/chart" }],
          tabs: [],
          screenshots: [{ url: "/api/files/shot.png" }],
          documentPaths: [],
          errors: [],
          captures: [{ selector: ".chart", url: "/api/files/cap.png" }],
          diffs: [{ url: "/api/files/diff.png", kind: "sideBySide" }, { url: "/api/files/onion.png", kind: "onionSkin" }],
          specChecks: [{ passed: 5, failed: 0, blocked: 0, total: 5 }],
          patchesApplied: 2,
          patchesActive: 0,
          snapshots: [{ id: "sb-1", url: "http://127.0.0.1/ui-sandbox/sb-1" }],
        },
      },
      redact,
    );

    brief = await loadTaskBrief(store, parent.id);
    assert.equal(brief.phases.length, 1);
    assert.equal(brief.phases[0].verificationStatus, "verified");
    assert.equal(brief.phases[0].unmetChecks, undefined, "stale unmetChecks must be cleared once resumed phase verifies");
    assert.equal(brief.phases[0].captures, 1);
    assert.equal(brief.phases[0].diffs, 2);
    assert.equal(brief.phases[0].specChecks, 1);
    assert.equal(brief.phases[0].patchesApplied, 2);
    assert.equal(brief.phases[0].snapshots, 1);

    const renderedVerified = await buildPhaseContextBrief(store, parent.id, {
      currentPhaseSession: "next-stage",
      role: "code_agent",
      redact,
    });
    assert.ok(renderedVerified.includes("抓图=1"));
    assert.ok(renderedVerified.includes("对比=2"));
    assert.ok(renderedVerified.includes("断言=1"));
    assert.ok(renderedVerified.includes("热注入=2"));
    assert.ok(renderedVerified.includes("沙箱=1"));

    const listed = await executePhaseContextTool(store, parent, { op: "list" }, { redact });
    assert.equal(listed.value.phases[0].verificationStatus, "verified");
    assert.equal(listed.value.phases[0].captures, 1);
    assert.equal(listed.value.phases[0].diffs, 2);
    assert.equal(listed.value.phases[0].specChecks, 1);
    assert.equal(listed.value.phases[0].patchesApplied, 2);
    assert.equal(listed.value.phases[0].snapshots, 1);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("evaluatePhaseVerification enforces honest unverified status on checkpointed & incomplete phases and clears lock-paused", () => {
  assert.equal(UNMET_CHECK_LABELS.phase_checkpointed, "检查点未跑完");
  assert.equal(UNMET_CHECK_LABELS.phase_incomplete, "阶段未完成");

  const verifiedCodeEv: CodePhaseEvidence = {
    filesChanged: ["/repo/a.ts"],
    commands: [{ command: "npm test", exitCode: 0 }],
    failedCommands: 0,
    passedChecks: 1,
  };
  const verifiedBrowserEv: BrowserPhaseEvidence = {
    visitedUrls: [{ url: "https://example.test/page" }],
    tabs: [],
    screenshots: [],
    documentPaths: [],
    errors: [],
  };

  // Omitted opts keeps exact legacy behavior
  assert.deepEqual(evaluatePhaseVerification("code_agent", verifiedCodeEv), {
    verificationStatus: "verified",
    unmetChecks: [],
  });

  // checkpointed: true must NEVER return false-green "verified"
  assert.deepEqual(
    evaluatePhaseVerification("code_agent", verifiedCodeEv, { checkpointed: true, status: "completed" }),
    { verificationStatus: "unverified", unmetChecks: ["phase_checkpointed"] },
  );
  assert.deepEqual(
    evaluatePhaseVerification("browser_agent", verifiedBrowserEv, { checkpointed: true }),
    { verificationStatus: "unverified", unmetChecks: ["phase_checkpointed"] },
  );
  // Combines missing evidence checks with phase_checkpointed
  assert.deepEqual(
    evaluatePhaseVerification(
      "code_agent",
      { filesChanged: ["/repo/a.ts"], commands: [], failedCommands: 0 },
      { checkpointed: true, status: "completed" },
    ),
    { verificationStatus: "unverified", unmetChecks: ["no_check_command_after_edit", "phase_checkpointed"] },
  );

  // Incomplete statuses (blocked / error / interrupted_by_steer) must return unverified with phase_incomplete
  for (const status of ["blocked", "error", "interrupted_by_steer"] as const) {
    assert.deepEqual(
      evaluatePhaseVerification("browser_agent", verifiedBrowserEv, { status }),
      { verificationStatus: "unverified", unmetChecks: ["phase_incomplete"] },
    );
  }

  // paused_for_lock & legacy queued return not_applicable (no false-green or false-unverified)
  assert.deepEqual(
    evaluatePhaseVerification("code_agent", verifiedCodeEv, { status: "paused_for_lock" }),
    { verificationStatus: "not_applicable", unmetChecks: [] },
  );
  assert.deepEqual(
    evaluatePhaseVerification("code_agent", verifiedCodeEv, { status: "queued" }),
    { verificationStatus: "not_applicable", unmetChecks: [] },
  );

  const pausedNext = phaseReceiptNext("code_agent", "paused_for_lock", { phaseSession: "ps-1" });
  assert.match(pausedNext, /已同步退出暂停/);
  assert.match(pausedNext, /并未在后台运行/);
  assert.match(pausedNext, /必须显式传 resumePhase="ps-1"/);
});
