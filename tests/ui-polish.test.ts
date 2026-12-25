import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import sharp from "sharp";
import {
  SCENE_KEYS,
  isVisionRequiredScene,
  sceneAvailable,
  uiPolishCandidateModels,
  uiPolishPrimaryModel,
  validateConfig,
  type Config,
} from "../server/core/config";
import {
  UI_POLISH_TOOLS,
  extractPhaseEvidence,
  evaluatePhaseVerification,
  specialistSystemPrompt,
} from "../server/core/agent-phase";
import { EMPLOYEE_DECISION_RULES, EMPLOYEE_SCENE_RULES } from "../server/core/prompt";
import { boundSceneModel, Engine } from "../server/core/engine";
import { Store } from "../server/core/store";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { PhaseIndexTracker } from "../server/core/session-export";
import {
  UiPatchRegistry,
  buildCascadeAttribution,
  buildSassCompileCommand,
  captureElement,
  evalBounded,
  inspectStyles,
  runSpecCheck,
  runStylePatch,
  withUiTab,
  resolveUiTab,
} from "../server/core/ui-polish";
import { computeVisualDiff } from "../server/core/ui-visual-diff";
import {
  evaluateDesignSpec,
  parseCssColor,
  parseFigmaToDesignSpec,
  type DesignSpec,
  type ObservedElementSpecData,
} from "../server/core/ui-spec";
import {
  UiSnapshotManager,
  buildSnapshotCaptureExpression,
  materializeSnapshotBundle,
  rewriteCssUrls,
  rewriteHtmlAssetUrls,
  runSnapshotSandbox,
} from "../server/core/ui-snapshot-sandbox";
import { Mutex, Redactor } from "../server/core/util";
import { agentPhases, phaseIndex } from "../web/src/agent-phases.js";
import { expandPhaseRuns, filterStages } from "../web/src/stage-flow.js";

async function makeTestPng(width: number, height: number, draw: (rgba: Buffer, w: number, h: number) => void): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 4, 255);
  draw(raw, width, height);
  return await sharp(raw, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

function fillRect(rgba: Buffer, w: number, h: number, rx: number, ry: number, rw: number, rh: number, color: [number, number, number, number]) {
  for (let y = Math.max(0, ry); y < Math.min(h, ry + rh); y++) {
    for (let x = Math.max(0, rx); x < Math.min(w, rx + rw); x++) {
      const idx = (y * w + x) * 4;
      rgba[idx] = color[0];
      rgba[idx + 1] = color[1];
      rgba[idx + 2] = color[2];
      rgba[idx + 3] = color[3];
    }
  }
}

function makeConfig(scenes: Config["scenes"]): Config {
  return {
    model: "",
    provider: {
      p1: {
        api: "openai-completions",
        baseURL: "https://example.com/v1",
        apiKey: "k",
        models: {
          "text-only": { name: "Text Only", supportsImages: false },
          "vision-code": { name: "Vision Code", supportsImages: true },
          "vision-comp": { name: "Vision Comp", supportsImages: true },
          "vision-ui": { name: "Vision UI", supportsImages: true },
        },
      },
    },
    scenes,
  };
}

// ---------- P0: Host-side Visual Diff Engine ----------

test("P0 ui-visual-diff: identical PNGs score ~100% similarity and emit sideBySide/onionSkin/diffHeatmap PNGs", async () => {
  const img = await makeTestPng(120, 80, (buf, w, h) => {
    fillRect(buf, w, h, 0, 0, w, h, [245, 247, 250, 255]);
    fillRect(buf, w, h, 10, 12, 100, 20, [30, 64, 175, 255]);
    fillRect(buf, w, h, 10, 44, 48, 24, [16, 185, 129, 255]);
  });

  const diff = await computeVisualDiff(img, img);
  assert.equal(diff.metrics.pixelDiffRatio, 0);
  assert.ok(diff.metrics.edgeSimilarity >= 0.99, `expected edgeSimilarity >= 0.99, got ${diff.metrics.edgeSimilarity}`);
  assert.equal(diff.hotspots.length, 0);
  assert.ok(diff.buffers.sideBySide && diff.buffers.sideBySide.length > 0);
  assert.ok(diff.buffers.onionSkin && diff.buffers.onionSkin.length > 0);
  assert.ok(diff.buffers.diffHeatmap && diff.buffers.diffHeatmap.length > 0);

  const sideMeta = await sharp(diff.buffers.sideBySide!).metadata();
  assert.equal(sideMeta.format, "png");
  assert.ok((sideMeta.width || 0) >= 240, "sideBySide must place both images side-by-side");
});

test("P0 ui-visual-diff: shifted block produces localized hotspots, regionMetrics and crop support", async () => {
  const design = await makeTestPng(160, 120, (buf, w, h) => {
    fillRect(buf, w, h, 0, 0, w, h, [255, 255, 255, 255]);
    fillRect(buf, w, h, 20, 20, 120, 24, [15, 23, 42, 255]);
    fillRect(buf, w, h, 20, 60, 120, 36, [37, 99, 235, 255]);
  });
  const actual = await makeTestPng(160, 120, (buf, w, h) => {
    fillRect(buf, w, h, 0, 0, w, h, [255, 255, 255, 255]);
    fillRect(buf, w, h, 20, 20, 120, 24, [15, 23, 42, 255]);
    // Shifted down and recolored in bottom region
    fillRect(buf, w, h, 20, 72, 120, 36, [220, 38, 38, 255]);
  });

  const diff = await computeVisualDiff(design, actual, {
    regions: [
      { name: "header", x: 0, y: 0, width: 160, height: 50 },
      { name: "body", x: 0, y: 50, width: 160, height: 70 },
    ],
  });
  assert.ok(diff.metrics.pixelDiffRatio > 0.1);
  assert.ok(diff.hotspots.length >= 1, "must report at least one hotspot");
  assert.equal(diff.regionMetrics.length, 2);
  const header = diff.regionMetrics.find((r) => r.name === "header")!;
  const body = diff.regionMetrics.find((r) => r.name === "body")!;
  assert.equal(header.pixelDiffRatio, 0);
  assert.ok(body.pixelDiffRatio > 0.2);
});

// ---------- P0/P1: ui_capture_element, UiPatchRegistry, Cascade Attribution ----------

test("P0 ui_capture_element: captures lossless 2x PNG via CDP clip without JPEG downsampling", async () => {
  const png2x = await makeTestPng(200, 100, (buf, w, h) => fillRect(buf, w, h, 0, 0, w, h, [12, 34, 56, 255]));
  const cdpCalls: { method: string; params: any }[] = [];
  const writtenFiles: { name: string; buf: Buffer }[] = [];

  const mockChrome: any = {
    activeTabs: new Map([["s1", "T1"]]),
    tabOwners: new Map(),
    snapshots: new Map(),
    visualGate: { run: async (fn: () => Promise<any>) => await fn() },
    bridge: {
      hideCursor: () => {},
      request: async (op: string) => {
        if (op === "tabs") return { tabs: [{ tag: "T1", url: "https://dev.example.com/panel", title: "Panel", active: true }] };
        return {};
      },
    },
    claimTab: async () => {},
    cdp: async (_tab: string, method: string, params: any) => {
      cdpCalls.push({ method, params });
      if (method === "Page.getLayoutMetrics") {
        // Simulate a scrolled page (scrollY = 300) to verify DOM.getBoxModel coords are NOT double-offset
        return { cssVisualViewport: { pageX: 0, pageY: 300, clientWidth: 1440, clientHeight: 900 } };
      }
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 42 };
      if (method === "DOM.getBoxModel") {
        // CDP DOM.getBoxModel border quad is ALREADY in document coordinates: docY = 380 -> viewport y = 80
        return { model: { border: [40, 380, 140, 380, 140, 430, 40, 430] } };
      }
      if (method === "Page.captureScreenshot") {
        return { data: png2x.toString("base64") };
      }
      return {};
    },
    store: {
      files: {
        write: async (_session: any, name: string, buf: Buffer) => {
          writtenFiles.push({ name, buf });
          return `/data/files/${name}`;
        },
        url: (p: string) => `/api/files${p}`,
      },
    },
  };

  const session: any = { id: "s1", ownerId: "u1" };
  const res = await captureElement(
    mockChrome,
    session,
    { selector: ".game-panel", scale: 2, padding: 4 },
    new AbortController().signal,
  );

  const shotCall = cdpCalls.find((c) => c.method === "Page.captureScreenshot");
  assert.ok(shotCall, "must invoke Page.captureScreenshot");
  assert.equal(shotCall!.params.format, "png");
  assert.equal(shotCall!.params.clip.scale, 2);
  // captureBeyondViewport=true uses document y (380 - padding 4 = 376), NOT double-scrolled 676
  assert.equal(shotCall!.params.clip.y, 376);
  assert.equal(shotCall!.params.clip.width, 108);
  assert.equal(shotCall!.params.clip.height, 58);
  assert.equal(res.value.cssRect.y, 80);

  // captureBeyondViewport=false uses viewport-relative y (80 - padding 4 = 76)
  cdpCalls.length = 0;
  await captureElement(
    mockChrome,
    session,
    { selector: ".game-panel", scale: 2, padding: 4, captureBeyondViewport: false },
    new AbortController().signal,
  );
  const vpShotCall = cdpCalls.find((c) => c.method === "Page.captureScreenshot");
  assert.equal(vpShotCall!.params.clip.y, 76);

  assert.equal(writtenFiles.length, 2);
  assert.match(writtenFiles[0].name, /\.png$/);
  assert.equal(res.images[0].mime, "image/png");
  assert.equal(res.value.scale, 2);
  assert.equal(res.value.pixelWidth, 200);
  assert.equal(res.value.pixelHeight, 100);
});

test("P1 UiPatchRegistry & runStylePatch: live CDP apply, guardrail warnings, list, and clearSession cleanup", async () => {
  const cdpLog: { method: string; params: any }[] = [];
  let createdSheetCount = 0;

  const mockChrome: any = {
    activeTabs: new Map([["s-patch", "T9"]]),
    tabOwners: new Map(),
    snapshots: new Map(),
    bridge: {
      request: async (op: string) =>
        op === "tabs" ? { tabs: [{ tag: "T9", url: "https://dev.example.com", title: "Dev", active: true }] } : {},
    },
    claimTab: async () => {},
    cdp: async (_tab: string, method: string, params: any) => {
      cdpLog.push({ method, params });
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame-root" } } };
      if (method === "CSS.createStyleSheet") return { styleSheetId: `sheet-${++createdSheetCount}` };
      if (method === "CSS.setStyleSheetText") return {};
      return {};
    },
  };

  const registry = new UiPatchRegistry();
  const session: any = { id: "s-patch" };
  const compileEnv: any = {
    platform: "linux",
    readText: async () => "",
    exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };

  const bigCss = Array.from({ length: 205 }, (_, i) => `.r${i} { padding: 1px; }`).join("\n") +
    "\n.icon { filter: brightness(0) invert(1); }";

  const applied: any = await runStylePatch(
    registry,
    mockChrome,
    session,
    { op: "apply", patchId: "main", css: bigCss },
    compileEnv,
    new AbortController().signal,
  );
  assert.equal(applied.ok, true);
  assert.equal(applied.mode, "cdp_stylesheet");
  assert.equal(applied.activeCount, 1);
  assert.ok(Array.isArray(applied.warnings) && applied.warnings.length >= 2, "must warn on >200 lines and brightness/invert hack");

  // Re-applying same patchId reuses existing styleSheetId instead of leaking a second sheet
  await runStylePatch(
    registry,
    mockChrome,
    session,
    { op: "apply", patchId: "main", css: ".panel { width: 800px; }" },
    compileEnv,
    new AbortController().signal,
  );
  assert.equal(createdSheetCount, 1);

  const listed: any = await runStylePatch(registry, mockChrome, session, { op: "list" }, compileEnv, new AbortController().signal);
  assert.equal(listed.activeCount, 1);
  assert.ok(listed.warning, "list must warn when active patches remain");

  // Phase-exit auto cleanup clears all patches for this session
  const clearedCount = await registry.clearSession("s-patch");
  assert.equal(clearedCount, 1);
  assert.equal(registry.activeCount("s-patch"), 0);
  const lastSetText = cdpLog.filter((c) => c.method === "CSS.setStyleSheetText").at(-1);
  assert.equal(lastSetText?.params.text, "", "clearing a CDP stylesheet empties its text");

  // Sass command helper quotes paths cleanly
  const cmd = buildSassCompileCommand("/repo/styles/panel.scss", ["/repo/styles"], false);
  assert.match(cmd, /panel\.scss/);
  assert.match(cmd, /--load-path=/);
});

test("P1 buildCascadeAttribution: detects winning author rule and INLINE_STYLE_BLOCKED", () => {
  const matched = {
    inlineStyle: {
      cssProperties: [
        { name: "height", value: "58px", important: false },
      ],
    },
    matchedCSSRules: [
      {
        rule: {
          origin: "regular",
          styleSheetId: "ss-1",
          selectorList: { text: ".game-row", range: { startLine: 40 } },
          style: {
            cssProperties: [
              { name: "height", value: "62px", important: false, range: { startLine: 41, startColumn: 2, endLine: 41, endColumn: 15 } },
              { name: "font-size", value: "14px", important: false, range: { startLine: 42, startColumn: 2, endLine: 42, endColumn: 18 } },
            ],
          },
        },
      },
    ],
  };

  const result = buildCascadeAttribution(
    matched,
    { height: "58px", "font-size": "14px" },
    ["height", "font-size"],
    new Map([["ss-1", "https://cdn.example.com/main.css"]]),
  );

  assert.equal(result.inlineStyles.height, "58px");
  assert.equal(result.cascade.height.winnerSource, "inline");
  assert.equal(result.cascade.height.blockedByInline, true);
  assert.equal(result.cascade["font-size"].winnerSource, "author");
  assert.equal(result.cascade["font-size"].selector, ".game-row");
  assert.equal(result.cascade["font-size"].sourceUrl, "https://cdn.example.com/main.css");
});

// ---------- P2: Figma -> Design Spec JSON & Pre-flight Hard Wall Detection ----------

test("P2 ui-spec: parses Figma node tree and evaluates PASS / FAIL / BLOCKED_BY_INLINE_STYLE & hard walls", () => {
  assert.deepEqual(parseCssColor("#1a2b3c"), { r: 26, g: 43, b: 60, a: 1 });

  const figmaTree = {
    document: {
      id: "1:1",
      name: "Panel",
      type: "FRAME",
      absoluteBoundingBox: { x: 100, y: 200, width: 800, height: 560 },
      fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1, a: 1 } }],
      cornerRadius: 8,
      children: [
        {
          id: "1:2",
          name: "HiddenDraft",
          type: "FRAME",
          visible: false,
          absoluteBoundingBox: { x: 100, y: 200, width: 100, height: 40 },
        },
        {
          id: "1:3",
          name: "LeftRow",
          type: "FRAME",
          absoluteBoundingBox: { x: 116, y: 264, width: 360, height: 62 },
        },
      ],
    },
  };

  const { spec, warnings } = parseFigmaToDesignSpec(figmaTree, {
    rootSelector: ".game-panel",
    selectorMap: { LeftRow: ".left-row" },
  });
  assert.equal(warnings.length, 1, "must warn about skipped hidden Figma layer");
  assert.equal(spec.items.length, 2);

  const rowItem = spec.items.find((it) => it.selector === ".left-row")!;
  assert.equal(rowItem.box?.height, 62);
  assert.equal(rowItem.box?.x, 16);
  assert.equal(rowItem.box?.y, 64);

  const customSpec: DesignSpec = {
    name: "GameSelector",
    tolerancePx: 1,
    items: [
      { id: "panel", selector: ".game-panel", box: { width: 800, height: 560 } },
      { id: "row", selector: ".left-row", box: { height: 62 }, count: 7 },
    ],
  };

  const observed = new Map<string, ObservedElementSpecData>([
    [
      "panel",
      {
        found: true,
        matchCount: 1,
        rect: { x: 0, y: 0, width: 800, height: 560 },
        computedStyles: {},
        inlineStyles: {},
      },
    ],
    [
      "row",
      {
        found: true,
        matchCount: 8,
        rect: { x: 16, y: 64, width: 360, height: 58 },
        computedStyles: { height: "58px" },
        inlineStyles: { height: "58px" },
        hardWalls: [
          {
            kind: "VIRTUALIZED_LIST_INLINE",
            property: "height",
            detail: "react-window inline height: 58px",
            recommendation: "暴露 itemHeight prop 或 CSS 变量",
          },
        ],
      },
    ],
  ]);

  const evalRes = evaluateDesignSpec(customSpec, observed, { mode: "preflight" });
  assert.equal(evalRes.mode, "preflight");
  assert.ok(evalRes.assertions.some((a) => a.itemId === "panel" && a.property === "width" && a.status === "PASS"));
  assert.ok(
    evalRes.assertions.some((a) => a.itemId === "row" && a.property === "height" && a.status === "BLOCKED_BY_INLINE_STYLE"),
    "inline-locked height mismatch must be marked BLOCKED_BY_INLINE_STYLE",
  );
  assert.ok(evalRes.assertions.some((a) => a.itemId === "row" && a.property === "count" && a.status === "FAIL"));
  assert.ok((evalRes.preflight?.hardWalls.length || 0) >= 1);
  assert.match(evalRes.lines.join("\n"), /\[PASS\]/);
  assert.match(evalRes.lines.join("\n"), /\[BLOCKED_BY_INLINE_STYLE\]/);
  assert.match(evalRes.markdown, /\*\*PASS\*\*/);
  assert.match(evalRes.markdown, /\*\*BLOCKED_BY_INLINE_STYLE\*\*/);
});

// ---------- P2: Offline DOM Snapshot Sandbox ----------

test("P2 ui-snapshot-sandbox: rewrites asset URLs, materializes offline bundle, serves over route & loopback with token check", async () => {
  const rewrittenCss = rewriteCssUrls(
    'body { background: url("/img/bg.png"); font: url("data:font/woff2;base64,AAA"); }',
    "https://app.example.com/page/index.html",
    (abs) => (abs === "https://app.example.com/img/bg.png" ? "../assets/bg.png" : undefined),
  );
  assert.match(rewrittenCss, /url\("\.\.\/assets\/bg\.png"\)/);
  assert.match(rewrittenCss, /data:font\/woff2;base64,AAA/);

  const rewrittenHtml = rewriteHtmlAssetUrls(
    '<img src="/img/logo.png"><a href="/other">Link</a>',
    "https://app.example.com/page/",
    new Map([["https://app.example.com/img/logo.png", "./assets/logo.png"]]),
  );
  assert.match(rewrittenHtml, /src="\.\/assets\/logo\.png"/);
  assert.match(rewrittenHtml, /href="\/other"/, "navigation links must not be rewritten");

  const tempDir = await mkdtemp(join(tmpdir(), "vega-ui-sandbox-test-"));
  const manager = new UiSnapshotManager();
  try {
    const bundleDir = join(tempDir, "sb-abcdef0123456789");
    const { stats } = await materializeSnapshotBundle(
      bundleDir,
      {
        url: "https://app.example.com/compare",
        title: "Compare Heavy Page",
        charset: "utf-8",
        htmlAttrs: { lang: "en" },
        bodyAttrs: { class: "dark" },
        rootCssVars: "",
        viewport: { width: 1440, height: 900, dpr: 2 },
        bodyHtml: '<div class="panel"><h1>Offline Snapshot</h1></div>',
        sheets: [{ kind: "inline", href: "", text: ".panel { width: 800px; color: #111; }" }],
        assetUrls: [],
        scriptsStripped: 14,
        canvasesFrozen: 3,
        warnings: [],
      },
      { cookies: [], referer: "https://app.example.com/compare" },
    );

    assert.equal(stats.scriptsStripped, 14);
    assert.equal(stats.canvasesFrozen, 3);
    assert.equal(stats.stylesheets, 1);

    const htmlOnDisk = await readFile(join(bundleDir, "index.html"), "utf8");
    assert.match(htmlOnDisk, /vega-sandbox-patch-link/);
    assert.match(htmlOnDisk, /Offline Snapshot/);

    const snapshotId = "sb-abcdef0123456789";
    const token = "secret-token-123456";
    const port = await manager.ensureLoopbackServer();
    manager.register({
      id: snapshotId,
      token,
      sessionId: "s1",
      scopeKey: "session:s1",
      name: "Compare",
      sourceUrl: "https://app.example.com/compare",
      sourceTitle: "Compare Heavy Page",
      viewport: { width: 1440, height: 900, dpr: 2 },
      dir: bundleDir,
      localUrl: `http://127.0.0.1:${port}/s/${snapshotId}/${token}/index.html`,
      serverPath: `/ui-sandbox/${snapshotId}/_t/${token}/index.html`,
      stats,
      warnings: [],
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });

    // Server route handler: valid token succeeds, wrong token and traversal fail
    const okRoute = await manager.handleServerRoute({
      method: "GET",
      pathname: `/ui-sandbox/${snapshotId}/_t/${token}/index.html`,
    });
    assert.equal(okRoute.status, 200);
    assert.match(okRoute.body.toString("utf8"), /Offline Snapshot/);

    const badToken = await manager.handleServerRoute({
      method: "GET",
      pathname: `/ui-sandbox/${snapshotId}/_t/wrong-token/index.html`,
    });
    assert.equal(badToken.status, 404);

    const traversal = await manager.handleServerRoute({
      method: "GET",
      pathname: `/ui-sandbox/${snapshotId}/_t/${token}/../secret.txt`,
    });
    assert.equal(traversal.status, 403);

    // Loopback HTTP server serves index.html cleanly
    const httpRes = await fetch(`http://127.0.0.1:${port}/s/${snapshotId}/${token}/index.html`);
    assert.equal(httpRes.status, 200);
    assert.match(await httpRes.text(), /Offline Snapshot/);

    // Delete removes record and directory
    assert.equal(await manager.delete(snapshotId, "session:s1"), true);
    assert.equal(manager.get(snapshotId), undefined);
  } finally {
    await manager.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

// ---------- Config, Fallback Routing, Evidence & Frontend Integration ----------

test("ui_polish scene config: vision-only validation, no spawn, and explicit -> image-capable main/lightweight -> computer fallback", () => {
  assert.ok(SCENE_KEYS.includes("ui_polish"));
  assert.equal(isVisionRequiredScene("ui_polish"), true);

  // Rejects text-only model in ui_polish
  assert.throws(
    () =>
      validateConfig(
        makeConfig({
          lightweight: ["p1/text-only"],
          coding: ["p1/text-only"],
          computer: ["p1/vision-comp"],
          ui_polish: ["p1/text-only"],
        }),
      ),
    /must support images/i,
  );

  // Priority 1: explicit scenes.ui_polish wins
  const cfgExplicit = makeConfig({
    lightweight: ["p1/text-only"],
    coding: ["p1/vision-code"],
    computer: ["p1/vision-comp"],
    ui_polish: ["p1/vision-ui"],
  });
  validateConfig(cfgExplicit);
  assert.equal(uiPolishPrimaryModel(cfgExplicit), "p1/vision-ui");
  assert.equal(boundSceneModel(cfgExplicit, { scene: "ui_polish" }), "p1/vision-ui");

  // Priority 2: when scenes.ui_polish is empty, prefer image-capable main model over computer
  const cfgVisionCoding = makeConfig({
    lightweight: ["p1/text-only"],
    scheduler_main: ["p1/text-only", "p1/vision-code"],
    coding: ["p1/vision-ui"],
    computer: ["p1/vision-comp"],
    ui_polish: [],
  });
  assert.equal(sceneAvailable(cfgVisionCoding, "ui_polish"), true);
  assert.equal(uiPolishPrimaryModel(cfgVisionCoding), "p1/vision-code");
  assert.equal(boundSceneModel(cfgVisionCoding, { scene: "ui_polish" }), "p1/vision-code");
  assert.deepEqual(uiPolishCandidateModels(cfgVisionCoding), ["p1/text-only", "p1/vision-code", "p1/vision-comp"]);
  const viaLight = makeConfig({ scheduler_main: ["p1/text-only"], lightweight: ["p1/vision-ui"], coding: ["p1/vision-code"], computer: ["p1/vision-comp"] });
  assert.equal(uiPolishPrimaryModel(viaLight), "p1/vision-ui");
  const archivedOnly = makeConfig({ scheduler_main: ["p1/text-only"], lightweight: [], coding: ["p1/vision-code"], computer: [] });
  assert.equal(sceneAvailable(archivedOnly, "ui_polish"), false);

  // Priority 3: when main/lightweight have no vision models, fall back to computer
  const cfgComputerFallback = makeConfig({
    lightweight: ["p1/text-only"],
    coding: ["p1/text-only"],
    computer: ["p1/vision-comp"],
    ui_polish: [],
  });
  cfgComputerFallback.scenes!.coding = ["p1/vision-ui"]; // Archived list is intentionally ignored.
  assert.equal(sceneAvailable(cfgComputerFallback, "ui_polish"), true);
  assert.equal(uiPolishPrimaryModel(cfgComputerFallback), "p1/vision-comp");
  assert.equal(boundSceneModel(cfgComputerFallback, { scene: "ui_polish" }), "p1/vision-comp");
});

test("ui_polish_agent: prompt, dual evidence extraction, session-export tracker, and web UI helpers", async () => {
  const prompt = specialistSystemPrompt("ui_polish_agent");
  for (const toolName of UI_POLISH_TOOLS) {
    assert.ok(prompt.includes(toolName), `ui_polish_agent prompt must mention ${toolName}`);
  }
  // Coordinator routing rules must broadly cover general UI/CSS/layout tasks (not narrowed to "1:1") and exclude browser_agent overlap
  assert.ok(EMPLOYEE_SCENE_RULES.includes("不用于前端样式/CSS 排查"));
  assert.ok(EMPLOYEE_SCENE_RULES.includes("与主控共享同一工作区、任务文件目录及 $TMPDIR"));
  assert.ok(!EMPLOYEE_SCENE_RULES.includes("1:1"), "routing rule should stay general-purpose without narrowing to 1:1 wording");
  assert.ok(EMPLOYEE_DECISION_RULES.includes("ui_polish_agent"));

  const redact = new Redactor();
  const stageRows: any[] = [
    {
      seq: 1,
      role: "assistant",
      calls: [
        { id: "c1", name: "edit", arguments: { path: "/repo/src/panel.scss" } },
        { id: "c2", name: "ui_style_patch", arguments: { op: "apply", scssPath: "/repo/src/panel.scss" } },
        { id: "c3", name: "ui_capture_element", arguments: { selector: ".panel" } },
        { id: "c4", name: "ui_visual_diff", arguments: { design: "/repo/figma.png", actual: "/api/files/shot.png" } },
        { id: "c5", name: "ui_spec_check", arguments: { mode: "assert" } },
        { id: "c6", name: "ui_style_patch", arguments: { op: "clear" } },
      ],
    },
    { seq: 2, role: "tool", callId: "c1", name: "edit", text: JSON.stringify({ path: "/repo/src/panel.scss", bytes: 420 }) },
    { seq: 3, role: "tool", callId: "c2", name: "ui_style_patch", text: JSON.stringify({ op: "apply", patchId: "default", activeCount: 1 }) },
    { seq: 4, role: "tool", callId: "c3", name: "ui_capture_element", text: JSON.stringify({ selector: ".panel", url: "/api/files/cap.png", pixelWidth: 1600, pixelHeight: 1120, scale: 2 }) },
    { seq: 5, role: "tool", callId: "c4", name: "ui_visual_diff", text: JSON.stringify({ metrics: { edgeSimilarity: 0.96, pixelDiffRatio: 0.02 }, outputs: { sideBySide: { url: "/api/files/diff-side.png" } } }) },
    { seq: 6, role: "tool", callId: "c5", name: "ui_spec_check", text: JSON.stringify({ mode: "assert", summary: { passed: 12, failed: 0, blocked: 0, total: 12 } }) },
    { seq: 7, role: "tool", callId: "c6", name: "ui_style_patch", text: JSON.stringify({ op: "clear", activeCount: 0 }) },
  ];

  const { evidence } = extractPhaseEvidence("ui_polish_agent", stageRows, redact);
  const ev = evidence as any;
  assert.deepEqual(ev.filesChanged, ["/repo/src/panel.scss"]);
  assert.equal(ev.captures.length, 1);
  assert.equal(ev.diffs.length, 1);
  assert.equal(ev.specChecks[0].passed, 12);
  assert.equal(ev.patchesApplied, 1);
  assert.equal(ev.patchesActive, 0);
  assert.equal(evaluatePhaseVerification("ui_polish_agent", ev).verificationStatus, "unverified");

  // Frontend agent-phases.js & server session-export.ts both index ui_polish_agent
  const parentRows = [
    { seq: 1, role: "assistant", toolScene: "lightweight", calls: [{ id: "u1", name: "ui_polish_agent", arguments: { task: "1:1 还原面板样式" } }] },
    { seq: 2, role: "tool", callId: "u1", name: "ui_polish_agent", agentPhase: { seq: 1, name: "ui_polish_agent" }, text: JSON.stringify({ status: "completed", executor: "model/p1/vision-ui", phaseSession: "stage-ui-1", evidence: ev, result: "done" }) },
  ];
  const webPhases = phaseIndex(parentRows);
  assert.equal(webPhases.length, 1);
  assert.equal(webPhases[0].name, "ui_polish_agent");
  assert.equal(webPhases[0].status, "returned");
  assert.equal(agentPhases(parentRows)[0].phaseSession, "stage-ui-1");

  const tracker = new PhaseIndexTracker();
  for (const row of parentRows) tracker.push(row as any, row.seq);
  const exportedPhases = tracker.finish();
  assert.equal(exportedPhases.length, 1);
  assert.equal(exportedPhases[0].name, "ui_polish_agent");
  assert.equal(exportedPhases[0].status, "returned");

  // Frontend stage-flow.js handles ui_polish_agent filtering & expansion cleanly
  const stages = [
    { id: "main-1", kind: "main", title: "主会话" },
    {
      id: "ui-1",
      kind: "ui_polish_agent",
      phaseRole: "ui_polish_agent",
      phaseSeq: 3,
      phaseRuns: [
        { seq: 3, taskSummary: "首轮调优", startedAt: 1000 },
        { seq: 6, taskSummary: "二次复测", startedAt: 2000, resumed: true },
      ],
    },
  ];
  const expanded = expandPhaseRuns(stages);
  assert.equal(expanded.filter((s: any) => s.kind === "ui_polish_agent").length, 2);
  assert.equal(expanded[1].title, "UI 精调 #3");
  assert.equal(expanded[2].title, "UI 精调 #6");
  assert.equal(filterStages(stages, { kind: "ui_polish_agent" }).length, 3); // root + 2 runs
  assert.equal(filterStages(stages, { kind: "code_agent" }).length, 1); // root only; ui_polish_agent not misclassified as code_agent

  // SceneSettings.vue filters ui_polish to vision-only models and keeps it optional
  const sceneSettingsSrc = await readFile("web/src/SceneSettings.vue", "utf8");
  assert.match(sceneSettingsSrc, /\["ui_polish",\s*"UI 视觉精调"\]/);
  const start = sceneSettingsSrc.indexOf("function matchingEntries(");
  const end = sceneSettingsSrc.indexOf("const incomplete =", start);
  const entries = {
    value: [
      { id: "a/text", name: "Text", images: false },
      { id: "b/vision", name: "Vision", images: true },
    ],
  };
  const { matchingEntries, selectedLabel } = vm.runInNewContext(
    sceneSettingsSrc.slice(start, end) + "\n({ matchingEntries, selectedLabel })",
    { entries, props: { personal: false }, stripUserPrefix: (s: string) => s.replace(/^user:/, "") },
  );
  assert.deepEqual(
    Array.from(matchingEntries("ui_polish", ""), (r: any) => r.id),
    ["b/vision"],
  );
  assert.equal(selectedLabel("ui_polish", "a/text"), "a/text（暂不可用）");
});

test("end-to-end Engine: coordinator dispatches ui_polish_agent with fallback vision model, isolated ui_* tools, and auto patch cleanup on exit", async () => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.put("config", {
    model: "",
    scenes: {
      lightweight: ["p/light"],
      coding: ["p/code"],
      computer: ["p/vision"],
      ui_polish: [],
    },
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: {
          light: { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
          code: { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
          vision: { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } },
        },
      },
    },
  });

  const seenToolNames: { model: string; names: string[] }[] = [];
  let leakedStageId = "";
  let clearedViaCdp = false;
  let step = 0;

  engine.providers.chat = async (model, _system, _messages, tools) => {
    step++;
    const names = (tools || []).map((t) => t.name);
    seenToolNames.push({ model: model.selection, names });

    if (step === 1) {
      // Coordinator sees ui_polish_agent, does NOT see ui_* tools directly
      assert.ok(names.includes("ui_polish_agent"), "coordinator must be offered ui_polish_agent");
      assert.ok(!names.includes("ui_capture_element"), "coordinator must not receive ui_* tools directly");
      return {
        role: "assistant",
        calls: [{ id: "call-ui-1", name: "ui_polish_agent", arguments: { task: "1:1 还原游戏选择面板样式" } }],
      };
    }
    if (step === 2) {
      // Inside ui_polish_agent: verify fallback vision model & exact isolated toolset
      assert.equal(model.selection, "p/vision");
      for (const uiTool of UI_POLISH_TOOLS) {
        assert.ok(names.includes(uiTool), `ui_polish_agent must have ${uiTool}`);
      }
      assert.ok(names.includes("edit") && names.includes("bash") && names.includes("browser_view"));
      assert.ok(!names.includes("task_complete"), "ui_polish_agent must not receive coordinator task_complete");

      // Register a synthetic active live CSS patch on the stage session to verify auto-cleanup on exit
      const allSessions = await store.sessions();
      const stageSession = allSessions.find((s) => s.phaseRole === "ui_polish_agent");
      assert.ok(stageSession, "isolated ui_polish_agent stage session must exist");
      leakedStageId = stageSession!.id;
      const fakeChrome: any = {
        cdp: async (_tab: string, method: string, params: any) => {
          if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "root" } } };
          if (method === "CSS.createStyleSheet") return { styleSheetId: "sheet-leak" };
          if (method === "CSS.setStyleSheetText" && params?.text === "") clearedViaCdp = true;
          return {};
        },
      };
      await engine.uiPatches.apply({
        sessionId: leakedStageId,
        chrome: fakeChrome,
        tabTag: "T1",
        patchId: "leak-check",
        css: ".panel { width: 800px; }",
        preferredMode: "cdp_stylesheet",
        signal: new AbortController().signal,
      });
      assert.equal(engine.uiPatches.activeCount(leakedStageId), 1);

      return { role: "assistant", text: "样式已按设计稿 1:1 对齐并核验通过。" };
    }
    if (step === 3) {
      // Bounded 1-shot P0-2 host exit self-check nudge (0 browser/ui_* tool calls recorded)
      assert.equal(model.selection, "p/vision");
      assert.ok(
        _messages.some((m) => m.runtime === "dynamic" && m.text?.includes("[宿主收口自检]") && m.text?.includes("no_browser_or_ui_tool_used")),
        "unverified ui_polish_agent exit must receive bounded host self-check nudge",
      );
      return { role: "assistant", text: "样式已按设计稿 1:1 对齐（未调用浏览器工具，已确认边界）。" };
    }
    // Step 4: coordinator receives ui_polish_agent receipt and wraps up
    return { role: "assistant", text: "UI 精调阶段已完成，面板样式已还原。" };
  };

  try {
    const parent = await store.newSession({ cwd:process.cwd(), scene:"lightweight", model:"p/light" });
    await engine.run(parent.id, {role:"user",text:"调整游戏选择面板样式"});

    assert.equal(step, 4, "expected coordinator -> ui_polish_agent (with 1-shot exit self-check) -> coordinator flow");
    assert.ok(leakedStageId, "stage session id should have been recorded");
    assert.equal(engine.uiPatches.activeCount(leakedStageId), 0, "engine must auto-clear active live CSS patches when ui_polish_agent exits");
    assert.equal(clearedViaCdp, true, "CDP stylesheet must have been emptied on auto-cleanup");

    const parentMsgs = await store.messages(parent.id);
    const receiptMsg = parentMsgs.find((m) => m.role === "tool" && m.name === "ui_polish_agent");
    assert.ok(receiptMsg, "coordinator must persist ui_polish_agent tool receipt");
    const parsed = JSON.parse(receiptMsg!.text || "{}");
    assert.equal(parsed.status, "completed");
    assert.equal(parsed.verificationStatus, "unverified");
    assert.deepEqual(parsed.unmetChecks, ["no_browser_or_ui_tool_used"]);
    assert.equal(parsed.phaseSession, leakedStageId);
    assert.equal(parsed.executor, "model/p/vision");
  } finally {
    await engine.close();
    await store.close();
  }
});

test("P1 ui_inspect_styles & ui_spec_check: zero-domain light batch path, single-session CDP cleanup, patch preservation, and timeout fail-fast", async () => {
  const session: any = { id: "s-inspect", ownerId: "u1" };
  const makeChrome = (handler: (method: string, params: any) => any) => {
    const calls: { method: string; params: any }[] = [];
    const chrome: any = {
      activeTabs: new Map([["s-inspect", "T1"]]),
      tabOwners: new Map(),
      snapshots: new Map(),
      bridge: {
        request: async (op: string) =>
          op === "tabs" ? { tabs: [{ tag: "T1", url: "https://dev.example.com/panel", title: "Panel", active: true }] } : {},
      },
      claimTab: async () => {},
      cdp: async (_tab: string, method: string, params: any) => {
        calls.push({ method, params });
        return await handler(method, params);
      },
    };
    return { chrome, calls };
  };

  // 1. includeCascade=false with batch selectors -> ZERO DOM.enable / CSS.enable / DOM.getDocument, 1 Runtime.evaluate!
  {
    const { chrome, calls } = makeChrome((method) => {
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: [
              {
                found: true,
                matchCount: 1,
                visible: true,
                rect: { x: 10, y: 20, width: 360, height: 58 },
                relativeRect: { x: 0, y: 0, width: 360, height: 58 },
                computedStyles: { height: "58px", top: "0px" },
                inlineStyles: { height: "58px" },
              },
              {
                found: true,
                matchCount: 1,
                visible: true,
                rect: { x: 10, y: 78, width: 360, height: 58 },
                relativeRect: { x: 0, y: 58, width: 360, height: 58 },
                computedStyles: { height: "58px", top: "58px" },
                inlineStyles: { height: "58px" },
              },
            ],
          },
        };
      }
      return {};
    });
    const res: any = await inspectStyles(
      chrome,
      session,
      {
        selectors: ["tbody tr:nth-child(1)", "tbody tr:nth-child(2)"],
        relativeTo: ".panel",
        properties: ["height", "top"],
        includeCascade: false,
        includeHealthAudit: false,
      },
      new AbortController().signal,
    );
    assert.equal(res.tabTag, "T1");
    assert.equal(res.items.length, 2);
    assert.equal(res.items[0].computedStyles.height, "58px");
    assert.equal(res.items[1].relativeRect.y, 58);
    assert.deepEqual(res.items[0].inlineBlockedProperties, ["height"]);
    assert.deepEqual(calls.map((c) => c.method), ["Runtime.evaluate"], "lightweight inspect must NOT enable DOM/CSS CDP domains");
  }

  // 2. includeCascade=true with batch selectors / runSpecCheck -> DOM.enable, CSS.enable, DOM.getDocument ONCE + CSS.disable & DOM.disable cleanup
  {
    const { chrome, calls } = makeChrome((method, params) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") {
        if (params.selector === ".panel") return { nodeId: 10 };
        if (params.selector === ".row-a") return { nodeId: 11 };
        if (params.selector === ".row-b") return { nodeId: 12 };
        return { nodeId: 0 };
      }
      if (method === "DOM.getBoxModel") return { model: { border: [0, 0, 100, 0, 100, 50, 0, 50] } };
      if (method === "CSS.getComputedStyleForNode") return { computedStyle: [{ name: "height", value: "50px" }, { name: "display", value: "block" }] };
      if (method === "CSS.getMatchedStylesForNode") return { inlineStyle: { cssProperties: [] }, matchedCSSRules: [] };
      if (method === "Runtime.evaluate") return { result: { value: { found: true, matchCount: 1, visible: true } } };
      return {};
    });
    const batchRes: any = await inspectStyles(
      chrome,
      session,
      { selectors: [".row-a", ".row-b"], relativeTo: ".panel", properties: ["height"], includeCascade: true, includeHealthAudit: false },
      new AbortController().signal,
      undefined,
      { hasActiveCdpPatch: () => false },
    );
    assert.equal(batchRes.items.length, 2);
    assert.equal(calls.filter((c) => c.method === "DOM.enable").length, 1);
    assert.equal(calls.filter((c) => c.method === "CSS.enable").length, 1);
    assert.equal(calls.filter((c) => c.method === "DOM.getDocument").length, 1);
    assert.equal(calls.filter((c) => c.method === "CSS.disable").length, 1, "must disable CSS domain when no CDP patch is active");
    assert.equal(calls.filter((c) => c.method === "DOM.disable").length, 1, "must disable DOM domain when no CDP patch is active");

    // When a CDP live stylesheet patch IS active, CSS.disable must be skipped so Blink's CSS.createStyleSheet patch survives,
    // while DOM.disable MUST still run immediately to stop DOM mutation event storms on heavy pages.
    calls.length = 0;
    await runSpecCheck(
      chrome,
      session,
      {
        rootSelector: ".panel",
        spec: {
          name: "two-rows",
          items: [
            { id: "a", selector: ".row-a", styles: { height: "50px" } },
            { id: "b", selector: ".row-b", styles: { height: "50px" } },
          ],
        },
      },
      new AbortController().signal,
      undefined,
      { hasActiveCdpPatch: () => true },
    );
    assert.equal(calls.filter((c) => c.method === "DOM.enable").length, 1, "multi-item spec check shares one DOM.enable");
    assert.equal(calls.filter((c) => c.method === "CSS.enable").length, 1, "multi-item spec check shares one CSS.enable");
    assert.equal(calls.filter((c) => c.method === "DOM.getDocument").length, 1, "multi-item spec check shares one DOM.getDocument");
    assert.equal(calls.filter((c) => c.method === "CSS.disable").length, 0, "must preserve CSS domain when CDP patch is active");
    assert.equal(calls.filter((c) => c.method === "DOM.disable").length, 1, "must disable DOM domain even when CDP patch is active to halt mutation event storms");
  }

  // 3. Batch selectors default includeCascade=false (zero DOM/CSS domains) while single selector defaults includeCascade=true
  {
    const { chrome, calls } = makeChrome((method) => {
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: [
              { found: true, matchCount: 1, visible: true, rect: { x: 0, y: 0, width: 100, height: 40 }, computedStyles: { height: "40px" }, inlineStyles: {} },
              { found: true, matchCount: 1, visible: true, rect: { x: 0, y: 40, width: 100, height: 40 }, computedStyles: { height: "40px" }, inlineStyles: {} },
            ],
          },
        };
      }
      return {};
    });
    const batchDefault: any = await inspectStyles(
      chrome,
      session,
      { selectors: [".row-a", ".row-b"], includeHealthAudit: false },
      new AbortController().signal,
    );
    assert.equal(batchDefault.items.length, 2);
    assert.deepEqual(calls.map((c) => c.method), ["Runtime.evaluate"], "batch selectors must default includeCascade=false");
  }

  // 4. CDP timeout fails fast on the very first call (never swallows DOM.enable/CSS.enable timeouts into 4x10s=40s)
  {
    const { chrome, calls } = makeChrome((method) => {
      throw Error(`${method}: Chrome 调试命令响应超时；结果可能已执行，请先观察，不要重放动作`);
    });
    await assert.rejects(
      inspectStyles(chrome, session, { selector: ".row-a", includeCascade: true, includeHealthAudit: false }, new AbortController().signal),
      (err: any) => {
        assert.match(err.message, /DOM\.enable/);
        assert.match(err.message, /ui_snapshot_sandbox/);
        return true;
      },
    );
    assert.deepEqual(
      calls.map((c) => c.method),
      ["DOM.enable"],
      "timeout on DOM.enable must fail immediately without cascading into CSS.enable / DOM.getDocument / disable",
    );
  }
});

test("ui_capture_element: visible-element querySelectorAll fallback skips 0x0 hidden charts, honors index/visibleOnly, and disables DOM domain", async () => {
  const pngChart = await makeTestPng(300, 120, (buf, w, h) => fillRect(buf, w, h, 0, 0, w, h, [37, 99, 235, 255]));
  const cdpCalls: { method: string; params: any }[] = [];

  const mockChrome: any = {
    activeTabs: new Map([["s-vis", "T1"]]),
    tabOwners: new Map(),
    snapshots: new Map(),
    visualGate: { run: async (fn: () => Promise<any>) => await fn() },
    bridge: {
      hideCursor: () => {},
      request: async (op: string) =>
        op === "tabs" ? { tabs: [{ tag: "T1", url: "https://dev.example.com/charts", title: "Charts", active: true }] } : {},
    },
    claimTab: async () => {},
    cdp: async (_tab: string, method: string, params: any) => {
      cdpCalls.push({ method, params });
      if (method === "Page.getLayoutMetrics") {
        return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1440, clientHeight: 900 } };
      }
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelectorAll") return { nodeIds: [101, 102, 103] };
      if (method === "DOM.getBoxModel") {
        if (params.nodeId === 101) throw Error("Could not compute box model."); // display:none hidden tab
        if (params.nodeId === 102) return { model: { border: [20, 40, 320, 40, 320, 160, 20, 160] } }; // 300x120 visible #0
        if (params.nodeId === 103) return { model: { border: [20, 200, 320, 200, 320, 320, 20, 320] } }; // 300x120 visible #1
      }
      if (method === "Page.captureScreenshot") return { data: pngChart.toString("base64") };
      return {};
    },
    store: {
      files: {
        write: async (_session: any, name: string) => `/data/files/${name}`,
        url: (p: string) => `/api/files${p}`,
      },
    },
  };

  const session: any = { id: "s-vis", ownerId: "u1" };
  // Default index=0, visibleOnly=true skips hidden nodeId 101 and picks nodeId 102 (DOM index 1)
  const firstVis = await captureElement(
    mockChrome,
    session,
    { selector: "[_echarts_instance_]", scale: 1 },
    new AbortController().signal,
    undefined,
    { hasActiveCdpPatch: () => true },
  );
  assert.equal(firstVis.value.cssRect.y, 40);
  assert.equal(firstVis.value.matchCount, 3);
  assert.equal(firstVis.value.matchedIndex, 1);
  assert.equal(cdpCalls.filter((c) => c.method === "DOM.disable").length, 1, "DOM.disable must run even with active CDP patch");

  // index=1 picks the second visible chart (nodeId 103, DOM index 2)
  cdpCalls.length = 0;
  const secondVis = await captureElement(
    mockChrome,
    session,
    { selector: "[_echarts_instance_]", index: 1, scale: 1 },
    new AbortController().signal,
  );
  assert.equal(secondVis.value.cssRect.y, 200);
  assert.equal(secondVis.value.matchedIndex, 2);
});

test("evalBounded forwards extended timeoutMs cleanly and UiPatchRegistry disables DOM on apply & CSS on clear", async () => {
  const cdpCalls: { method: string; params: any; timeoutMs?: number }[] = [];
  const mockChrome: any = {
    cdp: async (_tab: string, method: string, params: any, _sid: any, _sig: any, timeoutMs?: number) => {
      cdpCalls.push({ method, params, timeoutMs });
      if (method === "Runtime.evaluate") return { result: { value: { ok: true } } };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f1" } } };
      if (method === "CSS.createStyleSheet") return { styleSheetId: "ss-1" };
      return {};
    },
  };

  const val = await evalBounded(mockChrome, "T1", "({ ok: true })", new AbortController().signal, 15000);
  assert.deepEqual(val, { ok: true });
  assert.equal(cdpCalls[0].params.timeout, 15000);
  assert.ok((cdpCalls[0].timeoutMs ?? 0) >= 15000 && (cdpCalls[0].timeoutMs ?? 0) <= 25000);

  cdpCalls.length = 0;
  const reg = new UiPatchRegistry();
  await reg.apply({
    sessionId: "s-dom-clean",
    chrome: mockChrome,
    tabTag: "T1",
    patchId: "p1",
    css: ".x { color: red; }",
    signal: new AbortController().signal,
  });
  assert.equal(cdpCalls.filter((c) => c.method === "DOM.disable").length, 1, "apply must disable DOM immediately after creating CDP stylesheet");
  assert.equal(cdpCalls.filter((c) => c.method === "CSS.disable").length, 0, "apply must keep CSS enabled while patch is active");

  cdpCalls.length = 0;
  await reg.clear({ sessionId: "s-dom-clean", tabTag: "T1" });
  assert.equal(cdpCalls.filter((c) => c.method === "CSS.disable").length, 1, "clear must disable CSS once no CDP patches remain on tab");
});

test("ui_snapshot_sandbox: uses 'open' op, passes timeoutMs=15000, and replaces tainted canvases via host CDP captureScreenshot", async () => {
  const canvasPng = await makeTestPng(200, 100, (buf, w, h) => {
    fillRect(buf, w, h, 0, 0, w, h, [255, 255, 255, 255]);
    fillRect(buf, w, h, 20, 20, 160, 60, [220, 38, 38, 255]);
  });

  // Verify generated capture expression records tainted canvases metadata
  const captureExpr = buildSnapshotCaptureExpression({ freezeCanvases: true });
  assert.match(captureExpr, /data-vega-tainted-id/);
  assert.match(captureExpr, /taintedCanvases/);

  const tempDir = await mkdtemp(join(tmpdir(), "vega-tainted-sandbox-"));
  const manager = new UiSnapshotManager();
  const bridgeOps: { op: string; args: any }[] = [];
  const cdpCalls: { method: string; params: any; timeoutMs?: number }[] = [];

  const mockChrome: any = {
    activeTabs: new Map([["s-sb", "T1"]]),
    tabOwners: new Map(),
    snapshots: new Map(),
    visualGate: { run: async (fn: () => Promise<any>) => await fn() },
    claimTab: async () => {},
    bridge: {
      hideCursor: () => {},
      request: async (op: string, args: any) => {
        bridgeOps.push({ op, args });
        if (op === "tabs") return { tabs: [{ tag: "T1", url: "https://dev.example.com/chart", title: "Chart", active: true }] };
        if (op === "open") return { tabTag: "T-SANDBOX" };
        if (op === "cookies_export") return { cookies: [] };
        throw Error("unexpected bridge op: " + op);
      },
    },
    cdp: async (_tab: string, method: string, params: any, _sid: any, _sig: any, timeoutMs?: number) => {
      cdpCalls.push({ method, params, timeoutMs });
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: {
              url: "https://dev.example.com/chart",
              title: "Chart",
              charset: "utf-8",
              viewport: { width: 1280, height: 800, dpr: 2 },
              htmlAttrs: { lang: "en" },
              bodyAttrs: {},
              rootCssVars: "",
              bodyHtml: '<div class="chart-wrap"><canvas class="echarts-canvas" data-vega-canvas-tainted="1" data-vega-tainted-id="vega-tc-0"></canvas></div>',
              sheets: [{ kind: "inline", href: "", text: ".chart-wrap { padding: 8px; }" }],
              assetUrls: [],
              canvasesFrozen: 0,
              taintedCanvases: [
                {
                  id: "vega-tc-0",
                  index: 0,
                  selector: "canvas.echarts-canvas[0]",
                  rect: { x: 40, y: 120, width: 200, height: 100 },
                  docRect: { x: 40, y: 320, width: 200, height: 100 },
                  className: "echarts-canvas",
                  style: "border-radius: 4px;",
                  display: "block",
                },
              ],
              scriptsStripped: 2,
              warnings: [],
            },
          },
        };
      }
      if (method === "Page.captureScreenshot") {
        return { data: canvasPng.toString("base64") };
      }
      return {};
    },
    store: {
      files: {
        dir: () => tempDir,
      },
    },
  };

  try {
    const res: any = await runSnapshotSandbox(
      manager,
      mockChrome,
      { id: "s-sb", ownerId: "u1" } as any,
      { op: "capture", open: true },
      { cwd: tempDir, isWindows: false, readText: async () => "", runCommand: async () => ({ output: "", exitCode: 0 }) },
      new AbortController().signal,
    );

    assert.equal(res.ok, true);
    assert.equal(res.sandboxTabTag, "T-SANDBOX");
    assert.equal(res.stats.canvasesFrozen, 1, "tainted canvas captured via CDP must count as frozen");
    assert.ok(bridgeOps.some((b) => b.op === "open"), "must use 'open' bridge op, not broken 'open_tab'");
    assert.ok(!bridgeOps.some((b) => b.op === "open_tab"), "must never call 'open_tab'");

    const evalCall = cdpCalls.find((c) => c.method === "Runtime.evaluate");
    assert.equal(evalCall?.timeoutMs, 15000, "snapshot capture must pass timeoutMs=15000");

    const shotCall = cdpCalls.find((c) => c.method === "Page.captureScreenshot");
    assert.ok(shotCall, "must capture tainted canvas via CDP Page.captureScreenshot");
    assert.equal(shotCall!.params.format, "png");
    assert.equal(shotCall!.params.fromSurface, true);
    assert.equal(shotCall!.params.clip.x, 40);
    assert.equal(shotCall!.params.clip.y, 320);
    assert.equal(shotCall!.params.clip.width, 200);
    assert.equal(shotCall!.params.clip.height, 100);

    const html = await readFile(join(res.dir, "index.html"), "utf8");
    assert.match(html, /src="\.\/assets\/vega-tc-0\.png"/, "index.html must embed captured tainted canvas PNG");
    assert.match(html, /data-vega-frozen-canvas="1"/);
    assert.doesNotMatch(html, /data-vega-canvas-tainted="1"/, "blank tainted canvas must be replaced with frozen img");

    const savedPng = await readFile(join(res.dir, "assets", "vega-tc-0.png"));
    assert.deepEqual(savedPng, canvasPng);
  } finally {
    await manager.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("UI polish requires live post-edit, post-rollback evidence and successful assertions", () => {
  const tool = (name: string, value: unknown) => ({ role: "tool" as const, name, text: JSON.stringify(value) });
  const verify = (...rows: ReturnType<typeof tool>[]) =>
    evaluatePhaseVerification("ui_polish_agent", extractPhaseEvidence("ui_polish_agent", rows).evidence);
  const live = tool("ui_capture_element", { url: "/cap.png", pageUrl: "https://dev.example.com" });
  const sandbox = tool("ui_capture_element", { url: "/cap.png", pageUrl: "http://127.0.0.1/s/sb-123/token/index.html" });
  const edit = tool("edit", { path: "panel.css" });
  const patch = tool("ui_style_patch", { op: "apply", activeCount: 1 });
  const clear = tool("ui_style_patch", { op: "clear", activeCount: 0, ok: true });
  const failedClear = tool("ui_style_patch", { op: "clear", activeCount: 1, ok: false });
  const diff = tool("ui_visual_diff", { outputs: { diff: { url: "/diff.png" } } });
  const spec = (property: string, status: string) => tool("ui_spec_check", {
    mode: "assert",
    summary: { passed: Number(status === "PASS"), missing: Number(status === "MISSING"), total: 1 },
    assertions: [{ selector: ".panel", property, status }],
  });
  const pass = spec("width", "PASS");
  for (const row of [sandbox, tool("browser_view", { url: "https://dev.example.com" }),
    tool("ui_snapshot_sandbox", { snapshotId: "sb-1", url: "/s/sb-1/" }),
    tool("ui_spec_check", { mode: "preflight", summary: { passed: 1, total: 1 } }),
    tool("ui_spec_check", { mode: "assert", summary: { passed: 0, total: 0 } })]) {
    assert.equal(verify(row).verificationStatus, "unverified");
  }
  assert.deepEqual(verify(live, edit, diff).unmetChecks, ["ui_visual_recheck"]);
  assert.deepEqual(verify(patch, live, failedClear, live).unmetChecks, ["ui_patches_active"]);
  assert.deepEqual(verify(patch, live, clear, sandbox, diff).unmetChecks, ["ui_visual_recheck"]);
  assert.equal(verify(patch, live, clear, live).verificationStatus, "verified");
  assert.equal(verify(edit, tool("ui_inspect_styles", { found: true })).verificationStatus, "verified");
  for (const status of ["FAIL", "BLOCKED_BY_INLINE_STYLE", "MISSING"]) {
    const fail = spec("width", status);
    assert.deepEqual(verify(...Array(25).fill(pass), fail, live, spec("height", "PASS")).unmetChecks, ["ui_spec_unresolved"]);
    assert.equal(verify(fail, patch, pass, clear, live).verificationStatus, "unverified");
    assert.equal(verify(fail, patch, pass, clear, pass).verificationStatus, "verified");
  }
});

test("UI style rollback keeps failed handles and uncertain CDP writes never double inject", async () => {
  const registry = new UiPatchRegistry();
  const signal = new AbortController().signal;
  const log: string[] = [];
  let fail = true;
  const chrome: any = {
    cdp: async (_tag: string, method: string) => {
      log.push(method);
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f" } } };
      if (method === "CSS.createStyleSheet") return { styleSheetId: "sheet" };
      if (method === "CSS.setStyleSheetText" && fail) throw Error("response timeout");
      return {};
    },
  };
  await assert.rejects(registry.apply({ sessionId: "s", chrome, tabTag: "A", patchId: "p", css: "a{}", signal }), /timeout/);
  assert.equal(registry.activeCount("s"), 1);
  const clear = () => runStylePatch(registry, chrome, { id: "s" } as any, { op: "clear" }, {} as any, signal);
  assert.deepEqual(await clear(), { op: "clear", ok: false, failed: ["A:p"], cleared: [], activeCount: 1 });
  fail = false;
  assert.deepEqual(await clear(), { op: "clear", ok: true, failed: [], cleared: ["A:p"], activeCount: 0 });
  assert.ok(!log.includes("Runtime.evaluate"));
});

test("cancelled tab waiters yield immediately without overtaking manual control or claiming a stale tab", async () => {
  const gate = new Mutex();
  const control = new AbortController();
  let claimed = false;
  const chrome: any = { tabGate: () => gate, claimTab: async () => { claimed = true; },
    bridge: { request: async () => ({ tabs: [{ tag: "B", active: true }] }) } };
  let release!: () => void;
  const held = gate.run(() => new Promise<void>(resolve => { release = resolve; }));
  const queued = withUiTab(chrome, "A", control.signal, async () => assert.fail("stale turn executed"));
  const next = gate.run(async () => { claimed = true; });
  control.abort(Error("new instructions"));
  await assert.rejects(queued, /new instructions/);
  await assert.rejects(resolveUiTab(chrome, "s", "A", new AbortController().signal), /标签页/);
  assert.equal(claimed, false);
  release();
  await Promise.all([held, next]);
  assert.equal(claimed, true);
});

test("offline snapshot fetches CSS once, preserves cascade order, bounds assets and stops dequeuing on abort", async t => {
  const dir = await mkdtemp(join(tmpdir(), "vega-snapshot-queue-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const payload: any = {
    url: "https://example.com/", title: "Test", bodyHtml: "<main></main>", viewport: { width: 100, height: 100, dpr: 1 },
    sheets: ["a", "b", "a"].map(name => ({ kind: "external", href: "https://example.com/" + name })),
  };
  let active = 0, peak = 0;
  const urls: string[] = [];
  await materializeSnapshotBundle(dir, payload, { fetcher: async url => {
    urls.push(url);
    peak = Math.max(peak, ++active);
    if (url.endsWith("a")) await new Promise(resolve => setImmediate(resolve));
    active--;
    return new Response("." + url.at(-1) + "{}");
  } });
  assert.equal(peak, 2);
  assert.equal(urls.length, 2);
  assert.match(await readFile(join(dir, "styles.css"), "utf8"), /[.]a\{\}.*[.]b\{\}.*[.]a\{\}/s);
  const assets = { ...payload, sheets: [], assetUrls: Array.from({ length: 12 }, (_, i) => payload.url + i + ".png") };
  const buf = new Uint8Array(5 << 20);
  const { stats } = await materializeSnapshotBundle(dir, assets, { fetcher: async () => new Response(buf) });
  assert.equal(stats.assetsInlined, 6);
  const controller = new AbortController();
  let count = 0;
  await assert.rejects(materializeSnapshotBundle(join(dir, "cancel"), assets, {
    signal: controller.signal, fetcher: async () => {
      count++;
      controller.abort(Error("cancel snapshot"));
      return new Response("unused");
    },
  }), /cancel snapshot/);
  assert.equal(count, 1);
  await assert.rejects(readFile(join(dir, "cancel", "index.html")), /ENOENT/);
  const manager = new UiSnapshotManager();
  await Promise.all([manager.ensureLoopbackServer(), manager.close()]);
  await assert.rejects(manager.ensureLoopbackServer(), /closed/);
});
