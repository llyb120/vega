import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { sampleElementPixels, samplePixelsFromBuffer } from "../server/core/ui-polish";
import { UI_POLISH_READONLY_TOOLS, UI_POLISH_TOOL_DEFINITIONS } from "../server/core/ui-polish-tools";
import { CHROME_TOOL_DEFINITIONS, checkArgs, toInternal } from "../server/core/public-tools";
import { CHROME_RULES, EMPLOYEE_SCENE_RULES } from "../server/core/prompt";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools } from "../server/core/tools";

async function makePng(width: number, height: number, draw: (rgba: Buffer, w: number, h: number) => void): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 4, 255);
  draw(raw, width, height);
  return await sharp(raw, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

function fillRect(
  rgba: Buffer,
  w: number,
  h: number,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  color: [number, number, number, number],
) {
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

test("samplePixelsFromBuffer: exact point RGBA/hex, rect mean/palette/nonBackgroundRatio, and normalized/CSS coordinate spaces", async () => {
  // 200x100 chart image: white background (#ffffff), left red bar (#dc2626), right blue bar (#1e40af)
  const chartPng = await makePng(200, 100, (buf, w, h) => {
    fillRect(buf, w, h, 0, 0, w, h, [255, 255, 255, 255]);
    fillRect(buf, w, h, 20, 20, 60, 60, [220, 38, 38, 255]);
    fillRect(buf, w, h, 120, 20, 60, 60, [30, 64, 175, 255]);
  });

  const res = await samplePixelsFromBuffer(chartPng, {
    points: [
      { label: "bg", x: 5, y: 5 },
      { label: "red-bar", x: 40, y: 50 },
      { label: "blue-bar-norm", x: 0.75, y: 0.5 },
    ],
    rects: [
      { label: "red-region", x: 20, y: 20, width: 60, height: 60 },
      { label: "left-half", x: 0, y: 0, width: 0.5, height: 1 },
      { label: "custom-bg", x: 20, y: 20, width: 60, height: 60, backgroundHex: "#dc2626" },
    ],
    topK: 4,
  });

  assert.equal(res.width, 200);
  assert.equal(res.height, 100);
  assert.equal(res.summary.backgroundHex, "#ffffff");
  assert.equal(res.summary.backgroundSource, "corner_median");
  // Two 60x60 bars = 7200 / 20000 = 0.36 non-background ratio
  assert.equal(res.summary.nonBackgroundRatio, 0.36);
  assert.equal(res.summary.dominantColors[0].hex, "#ffffff");
  assert.equal(res.summary.dominantColors[0].ratio, 0.64);
  const barHexes = res.summary.dominantColors.slice(1, 3).map((c) => c.hex).sort();
  assert.deepEqual(barHexes, ["#1e40af", "#dc2626"]);

  // Points
  assert.equal(res.points?.length, 3);
  assert.deepEqual(
    { r: res.points![0].r, g: res.points![0].g, b: res.points![0].b, a: res.points![0].a, hex: res.points![0].hex },
    { r: 255, g: 255, b: 255, a: 255, hex: "#ffffff" },
  );
  assert.deepEqual(
    { r: res.points![1].r, g: res.points![1].g, b: res.points![1].b, a: res.points![1].a, hex: res.points![1].hex },
    { r: 220, g: 38, b: 38, a: 255, hex: "#dc2626" },
  );
  assert.equal(res.points![2].hex, "#1e40af");

  // Rects
  const redRegion = res.rects![0];
  assert.equal(redRegion.meanHex, "#dc2626");
  assert.equal(redRegion.nonBackgroundRatio, 1);
  assert.equal(redRegion.dominantColors[0].hex, "#dc2626");
  assert.equal(redRegion.dominantColors[0].ratio, 1);

  const leftHalf = res.rects![1];
  assert.deepEqual(leftHalf.rect, { x: 0, y: 0, width: 100, height: 100 });
  // 3600 red pixels out of 10000 = 0.36
  assert.equal(leftHalf.nonBackgroundRatio, 0.36);

  const customBg = res.rects![2];
  assert.equal(customBg.backgroundSource, "explicit");
  assert.equal(customBg.nonBackgroundRatio, 0);

  // CSS coordinate space mapping with 2x scale (200x100 image representing 100x50 CSS box)
  const scaled = await samplePixelsFromBuffer(chartPng, {
    coordinateSpace: "css",
    cssWidth: 100,
    cssHeight: 50,
    points: [{ x: 25, y: 25 }], // maps to pixel (50, 50) inside red bar
  });
  assert.deepEqual(scaled.points![0].pixel, { x: 50, y: 50 });
  assert.equal(scaled.points![0].hex, "#dc2626");
});

test("sampleElementPixels: captures cross-origin chart via CDP clip with visible fallback and optional saveCapture", async () => {
  const png = await makePng(160, 80, (buf, w, h) => {
    fillRect(buf, w, h, 0, 0, w, h, [17, 24, 39, 255]); // dark chart bg #111827
    fillRect(buf, w, h, 40, 20, 80, 40, [16, 185, 129, 255]); // emerald series #10b981
  });
  const cdpCalls: { method: string; params: any }[] = [];
  const written: string[] = [];

  const mockChrome: any = {
    activeTabs: new Map([["s-px", "T1"]]),
    tabOwners: new Map(),
    snapshots: new Map(),
    visualGate: { run: async (fn: () => Promise<any>) => await fn() },
    claimTab: async () => {},
    bridge: {
      hideCursor: () => {},
      request: async (op: string) =>
        op === "tabs" ? { tabs: [{ tag: "T1", url: "https://dev.example.com/topCharts", title: "TopCharts", active: true }] } : {},
    },
    cdp: async (_tab: string, method: string, params: any) => {
      cdpCalls.push({ method, params });
      if (method === "Page.getLayoutMetrics") {
        return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1440, clientHeight: 900 } };
      }
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelectorAll") return { nodeIds: [10, 11] };
      if (method === "DOM.getBoxModel") {
        if (params.nodeId === 10) return { model: { border: [0, 0, 0, 0, 0, 0, 0, 0] } }; // hidden 0x0 chart
        return { model: { border: [100, 200, 260, 200, 260, 280, 100, 280] } }; // 160x80 visible chart
      }
      if (method === "Page.captureScreenshot") return { data: png.toString("base64") };
      return {};
    },
    store: {
      files: {
        write: async (_session: any, name: string) => {
          written.push(name);
          return `/data/files/${name}`;
        },
        url: (p: string) => `/api/files${p}`,
      },
    },
  };

  const session: any = { id: "s-px", ownerId: "u1" };

  // Default saveCapture=false: no file written, returns exact pixel/palette summary
  const res = await sampleElementPixels(
    mockChrome,
    session,
    { selector: "[_echarts_instance_]", points: [{ x: 80, y: 40 }] },
    new AbortController().signal,
  );
  assert.equal(written.length, 0);
  assert.equal(res.images, undefined);
  assert.equal(res.value.matchedIndex, 1);
  assert.equal(res.value.summary.backgroundHex, "#111827");
  assert.equal(res.value.summary.nonBackgroundRatio, 0.25); // 80x40 / 160x80 = 0.25
  assert.equal(res.value.points![0].hex, "#10b981");
  const shot = cdpCalls.find((c) => c.method === "Page.captureScreenshot");
  assert.equal(shot?.params.format, "png");
  assert.equal(shot?.params.fromSurface, true);

  // saveCapture=true persists PNG archive and attaches image ref
  const resSaved = await sampleElementPixels(
    mockChrome,
    session,
    { selector: "[_echarts_instance_]", saveCapture: true },
    new AbortController().signal,
  );
  assert.equal(written.length, 1);
  assert.equal(resSaved.images?.length, 1);
  assert.match(resSaved.value.url || "", /\/api\/files\/.*ui-sample-/);
});

test("Tools exposure: browser_agent gets read-only ui_capture_element + ui_sample_pixels (not mutating tools), ui_polish_agent gets all 7", async (t) => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => {
    await engine.close();
    await store.close();
  });

  const cfg: any = {
    model: "",
    scenes: { lightweight: ["p/l"], coding: ["p/c"], computer: ["p/v"], ui_polish: ["p/v"] },
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: {
          l: { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
          c: { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
          v: { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } },
        },
      },
    },
  };
  await store.put("config", cfg);

  const browserSession = await store.newSession({
    cwd: process.cwd(),
    scene: "computer",
    employeeId: "e1",
    taskId: "t1",
    phaseRole: "browser_agent",
  });
  const uiSession = await store.newSession({
    cwd: process.cwd(),
    scene: "ui_polish",
    employeeId: "e1",
    taskId: "t1",
    phaseRole: "ui_polish_agent",
  });
  const coordSession = await store.newSession({
    asyncCoordinator: true,
    cwd: process.cwd(),
    scene: "lightweight",
    employeeId: "e1",
    taskId: "t1",
  });

  const browserTools = await Tools.create(engine, browserSession, cfg, new AbortController().signal, () => {});
  const uiTools = await Tools.create(engine, uiSession, cfg, new AbortController().signal, () => {});
  const coordTools = await Tools.create(engine, coordSession, cfg, new AbortController().signal, () => {});

  const browserNames = (await browserTools.definitions()).map((d) => d.name);
  const uiNames = (await uiTools.definitions()).map((d) => d.name);
  const coordNames = (await coordTools.definitions()).map((d) => d.name);

  // browser_agent gets read-only ui_capture_element + ui_sample_pixels, NEVER mutating/polish-only tools
  assert.ok(browserNames.includes("ui_capture_element"));
  assert.ok(browserNames.includes("ui_sample_pixels"));
  assert.ok(!browserNames.includes("ui_style_patch"));
  assert.ok(!browserNames.includes("ui_snapshot_sandbox"));
  assert.ok(!browserNames.includes("ui_visual_diff"));
  assert.ok(!browserNames.includes("ui_inspect_styles"));
  assert.ok(!browserNames.includes("ui_spec_check"));

  // ui_polish_agent gets all 7 ui_* tools
  assert.equal(UI_POLISH_TOOL_DEFINITIONS.length, 7);
  for (const def of UI_POLISH_TOOL_DEFINITIONS) {
    assert.ok(uiNames.includes(def.name), `ui_polish_agent must include ${def.name}`);
  }
  assert.deepEqual([...UI_POLISH_READONLY_TOOLS].sort(), ["ui_capture_element", "ui_sample_pixels"]);

  // The coordinator can delegate UI inspection without receiving the UI tools directly.
  assert.ok(!coordNames.includes("ui_capture_element"));
  assert.ok(!coordNames.includes("ui_sample_pixels"));
  const uiAgentDef = (await coordTools.definitions()).find((d) => d.name === "delegate");
  assert.ok(uiAgentDef?.parameters.properties.scene.enum.includes("ui_polish"));

  // browser_agent can run ui_sample_pixels(image=...) on an archived task image without opening Chrome
  const png = await makePng(40, 40, (buf, w, h) => {
    fillRect(buf, w, h, 0, 0, w, h, [240, 240, 240, 255]);
    fillRect(buf, w, h, 10, 10, 20, 20, [79, 70, 229, 255]);
  });
  const savedPath = await store.files.write(browserSession, "chart-probe.png", png);
  const savedUrl = store.files.url(savedPath);

  const outcome = await browserTools.execute(
    {
      id: "call-sample-1",
      name: "ui_sample_pixels",
      arguments: { image: savedUrl, points: [{ x: 15, y: 15 }] },
    },
    {} as any,
  );
  assert.equal(outcome.error, undefined);
  assert.equal(outcome.value.width, 40);
  assert.equal(outcome.value.points[0].hex, "#4f46e5");
  assert.equal(outcome.value.summary.nonBackgroundRatio, 0.25);

  // browser_agent cannot invoke mutating ui_style_patch
  await assert.rejects(
    browserTools.execute({ id: "call-bad", name: "ui_style_patch", arguments: { op: "list" } }, {} as any),
    /Tool unavailable/,
  );
});

test("browser-tools.json & prompt.ts: world option on browser_eval, hygiene rules, and $TMPDIR guidance", () => {
  const evalDef = CHROME_TOOL_DEFINITIONS.find((d) => d.name === "browser_eval")!;
  const tabsDef = CHROME_TOOL_DEFINITIONS.find((d) => d.name === "browser_tabs")!;

  assert.deepEqual((evalDef.parameters as any).properties.world.enum, ["isolated", "main"]);
  assert.match(evalDef.description, /window\.echarts/);
  assert.match(evalDef.description, /setTimeout/);
  assert.match(evalDef.description, /getImageData/);
  assert.match(evalDef.description, /ui_sample_pixels/);
  assert.match(tabsDef.description, /action="close"/);

  // checkArgs + toInternal cleanly validate and pass world through
  const validMain = checkArgs(evalDef.parameters as any, { code: "Boolean(window.echarts)", world: "main" });
  assert.equal(validMain.world, "main");
  assert.deepEqual(
    toInternal("browser_eval", validMain, { kind: "task" }),
    { tool: "chrome", args: { operation: "browser_eval", code: "Boolean(window.echarts)", world: "main" } },
  );
  assert.throws(() => checkArgs(evalDef.parameters as any, { code: "1", world: "page" }), /isolated.*main/);

  // prompt.ts CHROME_RULES & EMPLOYEE_SCENE_RULES
  assert.ok(EMPLOYEE_SCENE_RULES.includes("$TMPDIR"));
  assert.ok(CHROME_RULES.includes('world="main"'));
  assert.ok(CHROME_RULES.includes("setTimeout"));
  assert.ok(CHROME_RULES.includes("getImageData"));
  assert.ok(CHROME_RULES.includes("ui_sample_pixels"));
  assert.ok(CHROME_RULES.includes('action="close"'));
});
