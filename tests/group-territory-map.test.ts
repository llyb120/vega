import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { createServer } from "vite";
import vue from "@vitejs/plugin-vue";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import type { Task } from "../server/core/employee";
import {
  DETAIL_ZOOM_ENTER,
  DETAIL_ZOOM_EXIT,
  bannerCounterScale,
  buildJunColorMap,
  buildProvinces,
  capitalNodeId,
  capitalSeedsForCount,
  computeGroupRealmLayout,
  computeJunAreas,
  computeProvinceBannerAnchors,
  fitCartographicText,
  groupSeedOffset,
  hexDist,
  junIdOf,
  junLabelCounterScale,
  mapEdgeLabel,
  mapStateOf,
  mapStateLabel,
  resolveZoomLod,
  wrapCartographicLabel,
} from "../web/src/group-map-engine.js";
import { pickHeadTask } from "../shared/task-chain";

test("group-map-engine: every bot gets a dedicated 治所 capital at mutual distance >= 2 and tasks grow around core", () => {
  const seeds3 = capitalSeedsForCount(3);
  assert.equal(seeds3.length, 3);
  for (let i = 0; i < seeds3.length; i++) {
    for (let j = i + 1; j < seeds3.length; j++) {
      assert.ok(hexDist(seeds3[i], seeds3[j]) >= 2, `capitals ${i} and ${j} should keep room for core rings`);
    }
  }

  const provinces = buildProvinces(
    [
      { id: "bot-a", name: "情报开发测试", tasks: [] },
      { id: "bot-b", name: "回归验收助手", tasks: [] },
      { id: "bot-c", name: "发布运维助手", tasks: [] },
    ],
    [
      { id: "bot-a", name: "情报开发测试", mine: true },
      { id: "bot-b", name: "回归验收助手", mine: false },
      { id: "bot-c", name: "发布运维助手", mine: false },
    ],
    ["bot-a"],
  );
  assert.equal(provinces.length, 3);
  assert.equal(provinces[0].running, true);

  // Even with 0 tasks, every bot's capital exists on the map
  const emptyLayout = computeGroupRealmLayout({ provinces, tasks: [] });
  for (const p of provinces) {
    const cap = emptyLayout.coords.get(capitalNodeId(p.id));
    assert.ok(cap, `capital missing for ${p.id}`);
    assert.equal(cap.kind, "capital");
  }

  // Add tasks for bot-a and cross-bot delegated task for bot-b
  const tasks = [
    { id: "t1", provinceId: "bot-a", status: "done", createdAt: 100, chainId: "ch1", chainSeq: 1 },
    { id: "t2", provinceId: "bot-a", status: "running", createdAt: 200, chainId: "ch1", chainSeq: 2, parentId: "t1", edgeKind: "follow_up" },
    { id: "t3", provinceId: "bot-a", status: "stopped", createdAt: 300 },
    { id: "t4", provinceId: "bot-b", status: "waiting", createdAt: 400, requester: { kind: "employee", id: "bot-a", name: "情报开发测试" } },
  ];
  const layout1 = computeGroupRealmLayout({ provinces, tasks, previousCells: emptyLayout.cellAssignments });
  const capA = layout1.coords.get(capitalNodeId("bot-a"))!;
  const t1Pos = layout1.coords.get("t1")!;
  assert.equal(hexDist(capA, t1Pos), 1, "first task should hug its bot capital core");
  assert.equal(layout1.relays.length, 1, "cross-bot delegation produces a real relay road");
  assert.equal(layout1.relays[0].fromId, capitalNodeId("bot-a"));
  assert.equal(layout1.relays[0].toId, "t4");

  // Adding a new task (开疆拓土) preserves existing cities' coordinates
  const tasksExpanded = [...tasks, { id: "t5", provinceId: "bot-a", status: "queued", createdAt: 500 }];
  const layout2 = computeGroupRealmLayout({ provinces, tasks: tasksExpanded, previousCells: layout1.cellAssignments });
  for (const id of ["t1", "t2", "t3", "t4"]) {
    assert.equal(layout2.coords.get(id)?.key, layout1.coords.get(id)?.key, `existing task ${id} should not jump on expansion`);
  }
  assert.ok(layout2.coords.has("t5"), "new task claims a new territory cell");

  // Deleting a task (退疆还雾) removes only that cell while keeping siblings anchored
  const tasksShrunk = tasksExpanded.filter((t) => t.id !== "t3");
  const layout3 = computeGroupRealmLayout({ provinces, tasks: tasksShrunk, previousCells: layout2.cellAssignments });
  assert.equal(layout3.coords.has("t3"), false, "deleted task should vanish into fog");
  for (const id of ["t1", "t2", "t4", "t5"]) {
    assert.equal(layout3.coords.get(id)?.key, layout2.coords.get(id)?.key, `remaining task ${id} should stay anchored after deletion`);
  }
});

test("group-map-engine: task lifecycle statuses map to distinct territory states", () => {
  assert.equal(mapStateOf("waiting"), "beacon");
  assert.equal(mapStateOf("approval"), "beacon");
  assert.equal(mapStateOf("running"), "marching");
  assert.equal(mapStateOf("recovering"), "marching");
  assert.equal(mapStateOf("deferred"), "marching", "waiting for external result remains in attacking/marching state");
  assert.equal(mapStateOf("done"), "captured");
  assert.equal(mapStateOf("stopped"), "stopped");
  assert.equal(mapStateOf("cancelled"), "cancelled");
  assert.equal(mapStateOf("sealed"), "sealed");
  assert.equal(mapStateOf("failed"), "failed");
  assert.equal(mapStateOf("queued"), "camped");
  assert.equal(mapStateLabel("sealed"), "已封存");
  assert.equal(mapStateLabel("stopped"), "已停止");
  assert.equal(mapStateLabel("cancelled"), "已取消");
  assert.equal(mapStateLabel("waiting"), "待补充信息");
  assert.equal(mapStateLabel("approval"), "待你确认");
  assert.equal(mapStateLabel("running"), "执行中");
  assert.equal(mapStateLabel("deferred"), "等待外部结果");
  assert.equal(mapStateLabel("done"), "已完成");
});

test("group-map-engine: same-chain tasks share color while distinct independent tasks get clearly different hues", () => {
  const hexDistRgb = (a: string, b: string) => {
    const p = (h: string) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
    const [r1, g1, b1] = p(a);
    const [r2, g2, b2] = p(b);
    return Math.hypot(r1 - r2, g1 - g2, b1 - b2);
  };
  const provinces = buildProvinces(
    [{ id: "bot-pink", name: "热心市民小陈", tasks: [] }],
    [{ id: "bot-pink", name: "热心市民小陈", mine: true, avatar: "pixel:coder:pink" }],
    [],
  );
  const t1 = { id: "t1", provinceId: "bot-pink", status: "done", createdAt: 100, chainId: "ch-a", chainSeq: 1 };
  const t2 = { id: "t2", provinceId: "bot-pink", status: "done", createdAt: 200, chainId: "ch-a", chainSeq: 2 };
  const t3 = { id: "t3", provinceId: "bot-pink", status: "done", createdAt: 300 };
  const t4 = { id: "t4", provinceId: "bot-pink", status: "done", createdAt: 400 };
  const colors = buildJunColorMap([t3, t1, t2], provinces);
  assert.equal(colors.get(junIdOf(t1))!.light.fill, colors.get(junIdOf(t2))!.light.fill, "same-chain tasks share exact fill");
  const dist13 = hexDistRgb(colors.get(junIdOf(t1))!.light.fill, colors.get(junIdOf(t3))!.light.fill);
  assert.ok(dist13 >= 35, `distinct tasks should have clearly different colors (rgb dist=${dist13.toFixed(1)})`);
  const colorsExpanded = buildJunColorMap([t4, t3, t1, t2], provinces);
  assert.equal(colorsExpanded.get(junIdOf(t1))!.light.fill, colors.get(junIdOf(t1))!.light.fill, "adding new task preserves existing task colors");
  assert.equal(colorsExpanded.get(junIdOf(t3))!.light.fill, colors.get(junIdOf(t3))!.light.fill, "adding new task preserves existing independent task color");
});

test("group-map-engine: Paradox-style semantic zoom LOD hysteresis, jun area anchors, and CJK label wrapping", () => {
  assert.equal(resolveZoomLod(0.6, "overview"), "overview");
  assert.equal(resolveZoomLod(0.95, "overview"), "overview", "mid-zoom stays in overview until detail text is large enough to read crisply");
  assert.equal(resolveZoomLod(DETAIL_ZOOM_ENTER, "overview"), "detail");
  assert.equal(resolveZoomLod((DETAIL_ZOOM_ENTER + DETAIL_ZOOM_EXIT) / 2, "detail"), "detail", "hysteresis avoids flicker between exit and enter thresholds");
  assert.equal(resolveZoomLod(DETAIL_ZOOM_EXIT - 0.01, "detail"), "overview");
  assert.equal(resolveZoomLod(0.5, "overview", true), "detail", "focused chain forces detail mode");

  const wrapped = wrapCartographicLabel("PC情报详情页筛选器与埋点改造", 9, 2);
  assert.equal(wrapped.length, 2);
  assert.ok(wrapped[0].length > 0 && wrapped[1].length > 0);
  assert.deepEqual(wrapCartographicLabel("短需求", 9, 2), ["短需求"]);
  const noDanglingParen = wrapCartographicLabel("查 Cursor 改名情况（官网及公开渠道）", 6.8, 2);
  assert.ok(!/[（(\[【][^）)\]】]*…$/.test(noDanglingParen.at(-1) || ""), "truncation never leaves a dangling unclosed bracket: " + JSON.stringify(noDanglingParen));
  const noChoppedWord = wrapCartographicLabel("合并 Release 审批", 6.8, 2);
  assert.ok(noChoppedWord.some((line) => line.includes("Release")), "English words are not chopped across lines: " + JSON.stringify(noChoppedWord));

  assert.equal(Number((bannerCounterScale(0.4) * 0.4).toFixed(4)), 1, "province banner counter-scale preserves 1:1 screen size");
  assert.ok(junLabelCounterScale(0.45) > 1.4 && junLabelCounterScale(0.92) === 1, "overview labels counter-scale cleanly at zoom-out to keep text readable");

  const provinces = buildProvinces([{ id: "bot-a", name: "情报开发测试", tasks: [] }], [{ id: "bot-a", name: "情报开发测试", mine: true }], []);
  const tasks = [
    { id: "c1", provinceId: "bot-a", status: "done", createdAt: 100, chainId: "ch1", chainSeq: 1, chainTitle: "Compare 游戏对比改造" },
    { id: "c2", provinceId: "bot-a", status: "waiting", createdAt: 200, chainId: "ch1", chainSeq: 2, parentId: "c1", chainTitle: "Compare 游戏对比改造" },
    { id: "c3", provinceId: "bot-a", status: "running", createdAt: 300, chainId: "ch1", chainSeq: 3, parentId: "c2", chainTitle: "Compare 游戏对比改造" },
    { id: "solo", provinceId: "bot-a", status: "done", createdAt: 400 },
    { id: "ext", provinceId: "bot-a", status: "deferred", createdAt: 450 },
  ];
  const layout = computeGroupRealmLayout({ provinces, tasks });
  const areas = computeJunAreas(layout, tasks);
  const ch1 = areas.get("ch1")!;
  const capPos = layout.coords.get(capitalNodeId("bot-a"))!;
  assert.ok(ch1, "multi-task chain produces a unified jun area");
  assert.equal(ch1.isChain, true);
  assert.equal(ch1.cellCount, 3);
  assert.equal(ch1.counts.beacon, 1);
  assert.equal(ch1.counts.marching, 1);
  assert.equal(ch1.dominantState, "beacon", "urgent beacon surfaces on chain overview");
  const extArea = areas.get("jun:ext")!;
  assert.equal(extArea.counts.marching, 1, "deferred task counts as marching in jun overview");
  assert.equal(extArea.dominantState, "marching", "deferred task keeps marching dominant state");
  assert.ok(ch1.fontSize > areas.get("jun:solo")!.fontSize, "larger multi-city chains get larger Paradox-style typography");
  assert.ok(Math.hypot(ch1.cx - capPos.cx, ch1.cy - capPos.cy) > 110, "chain label avoids colliding with bot capital");
  const fitted = fitCartographicText("智谱 GLM 改名情况核查", areas.get("jun:solo")!, false);
  assert.ok(fitted.lines.length >= 1 && fitted.fontSize >= 13 && fitted.fontSize <= 16, "fitCartographicText adapts font size to cavity");

  const banners = computeProvinceBannerAnchors(layout, provinces);
  assert.ok(banners.has("bot-a"), "single province banner gets a clean exterior anchor");
  assert.equal(banners.get("bot-a")!.oy, -24, "single top-open province keeps classic top-center banner");
});

test("group-map-engine: deterministic layout across clean refresh, incremental adds, and server status-order shuffles", () => {
  assert.equal(groupSeedOffset("g-determinism"), groupSeedOffset("g-determinism"));
  assert.ok(groupSeedOffset("g-determinism") >= 29 && groupSeedOffset("g-determinism") <= 996);
  assert.equal(groupSeedOffset(""), 29);

  // pickHeadTask prioritizes waiting/approval -> running -> queued -> done, tie-breaking by seq/time/id
  const head = pickHeadTask(
    [
      { id: "a1", status: "done", createdAt: 100, chainSeq: 1 },
      { id: "a2", status: "waiting", createdAt: 200, chainSeq: 2 },
      { id: "a3", status: "running", createdAt: 300, chainSeq: 3 },
    ],
    [
      { id: "a1", status: "done", createdAt: 100, chainSeq: 1 },
      { id: "a2", status: "waiting", createdAt: 200, chainSeq: 2 },
      { id: "a3", status: "running", createdAt: 300, chainSeq: 3 },
    ],
  );
  assert.equal(head.id, "a2", "pickHeadTask prioritizes waiting/attention task");

  const provinces = buildProvinces(
    [
      { id: "bot-chen", name: "热心市民小陈", tasks: [] },
      { id: "bot-qa", name: "回归验收助手", tasks: [] },
    ],
    [
      { id: "bot-chen", name: "热心市民小陈", mine: true, avatar: "pixel:coder:blue" },
      { id: "bot-qa", name: "回归验收助手", mine: false, avatar: "pixel:doctor:green" },
    ],
    [],
  );
  const seedOffset = groupSeedOffset("g-det-check");
  const chronologicalTasks = [
    { id: "cur-1", provinceId: "bot-chen", status: "done", createdAt: 100 },
    { id: "glm-1", provinceId: "bot-chen", status: "done", createdAt: 200, chainId: "ch-glm", chainSeq: 1, chainTitle: "智谱 GLM 改名情况核查" },
    { id: "glm-2", provinceId: "bot-chen", status: "waiting", createdAt: 300, chainId: "ch-glm", chainSeq: 2, parentId: "glm-1", edgeKind: "follow_up", chainTitle: "智谱 GLM 改名情况核查" },
    { id: "qa-1", provinceId: "bot-qa", status: "running", createdAt: 350, requester: { kind: "employee", id: "bot-chen", name: "热心市民小陈" } },
    { id: "qa-2", provinceId: "bot-qa", status: "done", createdAt: 400 },
  ];

  // 1. Live incremental chronological placement
  let incremental = computeGroupRealmLayout({ provinces, tasks: [], seedOffset });
  for (let i = 0; i < chronologicalTasks.length; i++) {
    incremental = computeGroupRealmLayout({
      provinces,
      tasks: chronologicalTasks.slice(0, i + 1),
      seedOffset,
      previousCells: incremental.cellAssignments,
    });
  }

  // 2. Clean-browser refresh with volatile server status-ranked task order (no previousCells)
  const serverOrdered = [
    chronologicalTasks[2], // waiting first
    chronologicalTasks[3], // running next
    chronologicalTasks[4], // newest done
    chronologicalTasks[1], // older done
    chronologicalTasks[0], // oldest done
  ];
  const freshShuffled = computeGroupRealmLayout({ provinces, tasks: serverOrdered, seedOffset });

  const serialize = (layout: ReturnType<typeof computeGroupRealmLayout>, tasksInput: typeof chronologicalTasks) => {
    const coords = [...layout.coords.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, c]) => [id, c.key, c.cx.toFixed(2), c.cy.toFixed(2), c.d]);
    const areas = [...computeJunAreas(layout, tasksInput).entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, a]) => [id, a.cx.toFixed(2), a.cy.toFixed(2), a.angleDeg, a.fontSize]);
    const bannersOut = [...computeProvinceBannerAnchors(layout, provinces).entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, b]) => [id, b.x.toFixed(2), b.y.toFixed(2), b.ox, b.oy]);
    return JSON.stringify({ coords, areas, bannersOut, interstate: layout.borders.interstate, junBorders: layout.borders.junBorders });
  };

  assert.equal(
    serialize(freshShuffled, serverOrdered),
    serialize(incremental, chronologicalTasks),
    "fresh shuffled-order layout matches incremental chronological layout byte-for-byte",
  );
});

test("group-map-engine (Req 1): compact, horizontally text-friendly shapes and centered overview/detail labels across 1..8+ task chains", () => {
  const provinces = buildProvinces(
    [{ id: "chen", name: "热心市民小陈", tasks: [] }],
    [{ id: "chen", name: "热心市民小陈", mine: true, avatar: "pixel:coder:blue" }],
    [],
  );

  // 1. Exact real-world 2-task chain scenario ("智谱 GLM 改名情况核查" + single sibling task)
  const screenshotSeed = groupSeedOffset("g0ff2c019f4924839a3e94c3d3d8a181c");
  const screenshotTasks = [
    { id: "cursor-1", provinceId: "chen", status: "done", createdAt: 100, text: "查 Cursor 改名情况（官网及公开渠道）" },
    { id: "glm-1", provinceId: "chen", status: "done", createdAt: 200, chainId: "ch-glm", chainSeq: 1, chainTitle: "智谱 GLM 改名情况核查" },
    { id: "glm-2", provinceId: "chen", status: "done", createdAt: 300, chainId: "ch-glm", chainSeq: 2, parentId: "glm-1", edgeKind: "follow_up", chainTitle: "智谱 GLM 改名情况核查" },
  ];
  const shotLayout = computeGroupRealmLayout({ provinces, tasks: screenshotTasks, seedOffset: screenshotSeed });
  assert.equal(shotLayout.insertions.length, 0, "normal 3-task layout uses zero tile insertions");
  const glm1 = shotLayout.coords.get("glm-1")!;
  const glm2 = shotLayout.coords.get("glm-2")!;
  assert.equal(hexDist(glm1, glm2), 1, "2-task chain stays contiguous");
  assert.equal(glm1.r, glm2.r, "2-task chain expands into a balanced horizontal pair instead of a slanted L-lobe");

  const shotAreas = computeJunAreas(shotLayout, screenshotTasks);
  const glmArea = shotAreas.get("ch-glm")!;
  const curArea = shotAreas.get("jun:cursor-1")!;
  assert.ok(glmArea.centeringScore >= 0.9, `2-task chain label stays strongly centered (score=${glmArea.centeringScore})`);
  assert.ok(curArea.centeringScore >= 0.9, `1-task territory label stays strongly centered (score=${curArea.centeringScore})`);
  assert.equal(glmArea.angleDeg, 0, "horizontal 2-task chain renders crisp level text");
  assert.ok(glmArea.inscribedW >= 220, `horizontal 2-task chain exposes wide text cavity (${glmArea.inscribedW.toFixed(1)})`);
  const glmAsymX = Math.abs(glmArea.cavity.right - glmArea.cavity.left) / Math.max(1, glmArea.cavity.spanW);
  assert.ok(glmAsymX <= 0.12, `2-task chain overview anchor is horizontally symmetric (asymX=${glmAsymX.toFixed(3)})`);

  // Zoomed-in individual cell visual centers remain centered inside their fractal silhouettes
  for (const id of ["capital:chen", "cursor-1", "glm-1", "glm-2"]) {
    const cell = shotLayout.coords.get(id)!;
    assert.ok(Number.isFinite(cell.centroidX) && Number.isFinite(cell.centroidY), `${id} exposes fractal centroid`);
    assert.ok(Math.hypot(cell.cx - cell.centroidX, cell.cy - cell.centroidY) <= 18, `${id} visual center stays near fractal centroid`);
    assert.ok(cell.inscribedW >= 110 && cell.inscribedH >= 110, `${id} detail cell keeps generous nameplate cavity (${cell.inscribedW.toFixed(0)}x${cell.inscribedH.toFixed(0)})`);
  }

  // 2. Systematic sweep across chain lengths 1..8 and 10 distinct seeds
  for (let n = 1; n <= 8; n++) {
    for (let s = 0; s < 10; s++) {
      const seedOffset = groupSeedOffset(`center-sweep-${s}`);
      const chainTasks = Array.from({ length: n }, (_, idx) => ({
        id: `t-${idx + 1}`,
        provinceId: "chen",
        status: idx === n - 1 ? "running" : "done",
        createdAt: (idx + 1) * 100,
        chainId: n > 1 ? "ch-sweep" : undefined,
        chainSeq: n > 1 ? idx + 1 : undefined,
        parentId: idx > 0 ? `t-${idx}` : undefined,
        chainTitle: "跨渠道核心功能全景改造",
      }));
      const lay = computeGroupRealmLayout({ provinces, tasks: chainTasks, seedOffset });
      assert.equal(lay.insertions.length, 0, `normal n=${n} seed=${s} should trigger 0 tile insertions`);
      const areas = computeJunAreas(lay, chainTasks);
      const area = [...areas.values()][0]!;
      assert.equal(area.cellCount, n, `all ${n} cells belong to the jun`);
      assert.ok(area.centeringScore >= 0.78, `n=${n} seed=${s} overview label well-centered (${area.centeringScore})`);
      assert.ok(area.compactness >= 0.48, `n=${n} seed=${s} maintains compact territory mass (${area.compactness})`);
      const asymX = Math.abs(area.cavity.right - area.cavity.left) / Math.max(1, area.cavity.spanW);
      assert.ok(asymX <= 0.25, `n=${n} seed=${s} avoids lopsided lobe placement (asymX=${asymX.toFixed(3)})`);

      // Verify contiguity via BFS on placed cells
      const placed = chainTasks.map((t) => lay.coords.get(t.id)!);
      const seen = new Set([0]);
      const queue = [0];
      while (queue.length) {
        const cur = queue.shift()!;
        for (let j = 0; j < placed.length; j++) {
          if (!seen.has(j) && hexDist(placed[cur], placed[j]) === 1) {
            seen.add(j);
            queue.push(j);
          }
        }
      }
      assert.equal(seen.size, n, `n=${n} seed=${s} forms a single contiguous territory`);

      // Zoomed-in cell visual centers stay inside generous cavities
      for (const cell of placed) {
        assert.ok(cell.inscribedW >= 95 && cell.inscribedH >= 75, `n=${n} seed=${s} cell ${cell.key} keeps roomy detail cavity`);
      }

      // Fit check for both overview (with badge) and single-task labels
      const fit = fitCartographicText("跨渠道核心功能全景改造", area, area.isChain);
      assert.ok(fit.lines.length >= 1 && fit.lines.length <= 2, `n=${n} seed=${s} wraps cleanly to 1-2 lines`);
    }
  }
});

test("group-map-engine (Req 5): mapEdgeLabel produces concise, meaningful action/outcome labels without overpowering node titles", () => {
  const visualUnits = (str: string) =>
    [...str].reduce((sum, ch) => {
      const code = ch.codePointAt(0) || 0;
      if (code <= 0x20) return sum + 0.38;
      if (code <= 0x7e) return sum + (/[A-ZMW]/.test(ch) ? 0.66 : 0.54);
      return sum + 1;
    }, 0);

  // Backwards-compatible 1-arg calls remain intact
  assert.equal(mapEdgeLabel("follow_up"), "后续");
  assert.equal(mapEdgeLabel("fork"), "分支");
  assert.equal(mapEdgeLabel("retry"), "重做");
  assert.equal(mapEdgeLabel("subtask"), "子任务");
  assert.equal(mapEdgeLabel("unknown"), "推进");

  // Running / attacking tasks summarize current active work from real server { content, status } or { text, status } plan steps
  const activePlanContent = mapEdgeLabel("fork", {
    task: {
      status: "running",
      fullTitle: "SvgIcon 与切换埋点",
      plan: [
        { content: "接入图标", status: "completed" },
        { content: "补全埋点", status: "in_progress" },
      ],
    },
  });
  assert.equal(activePlanContent, "补全埋点", "extracts real Vega server plan { content, status } active step");

  const activePlanText = mapEdgeLabel("fork", {
    task: {
      status: "running",
      fullTitle: "SvgIcon 与切换埋点",
      plan: [
        { text: "接入图标", status: "completed" },
        { text: "核对埋点", status: "in_progress" },
      ],
    },
  });
  assert.equal(activePlanText, "核对埋点", "remains compatible with { text, status } plan steps");

  const donePlanContent = mapEdgeLabel("follow_up", {
    task: {
      status: "done",
      plan: [
        { content: "梳理接口", status: "completed" },
        { content: "落地回归验证", status: "completed" },
      ],
    },
  });
  assert.equal(donePlanContent, "落地回归验证", "completed task falls back to last completed { content, status } plan step");

  const activeProgress = mapEdgeLabel("follow_up", {
    task: {
      status: "running",
      progress: [{ text: "正在抓取 CommonCrawl 官网历史存档并比对" }],
    },
  });
  assert.notEqual(activeProgress, "后续");
  assert.ok(activeProgress.includes("抓取"), `running progress highlights active work: ${activeProgress}`);
  assert.ok(visualUnits(activeProgress) <= 7.0, `running edge label stays concise: ${activeProgress}`);

  // Waiting / approval tasks surface concise blocker without chopping English words awkwardly
  const waitingLabel = mapEdgeLabel("follow_up", {
    task: { status: "waiting", waiting: "Figma 链接 403，请补充截图" },
  });
  assert.ok(waitingLabel.includes("Figma"), `waiting edge surfaces blocker: ${waitingLabel}`);
  assert.ok(visualUnits(waitingLabel) <= 7.0);

  const approvalLabel = mapEdgeLabel("attack", {
    task: { status: "approval", approval: "批准合入 release/12.03？" },
  });
  assert.equal(approvalLabel, "批准合入…", "cleanly avoids chopping ASCII words like 'release' into 're…'");

  // Completed tasks summarize outcome from summary/completion or delta from parent/chain title
  const doneSummary = mapEdgeLabel("follow_up", {
    task: { status: "done", summary: "经核查，确认未改名，国内主打智谱" },
  });
  assert.equal(doneSummary, "确认未改名");

  const doneDelta = mapEdgeLabel("follow_up", {
    task: {
      status: "done",
      fullTitle: "智谱 GLM 改名情况核查 · 核对官网存档",
      chainTitle: "智谱 GLM 改名情况核查",
    },
    parentTask: { fullTitle: "智谱 GLM 改名情况核查" },
  });
  assert.equal(doneDelta, "核对官网存档");

  // Verbatim repeat of parent/chain title with no summary avoids redundant title echo and generic "后续"
  const sameTitleDone = mapEdgeLabel("follow_up", {
    task: { status: "done", fullTitle: "智谱 GLM 改名情况核查", chainTitle: "智谱 GLM 改名情况核查" },
    parentTask: { fullTitle: "智谱 GLM 改名情况核查" },
  });
  assert.equal(sameTitleDone, "已完成");

  const sameTitleRunning = mapEdgeLabel("retry", {
    task: { status: "running", fullTitle: "智谱 GLM 改名情况核查", chainTitle: "智谱 GLM 改名情况核查" },
    parentTask: { fullTitle: "智谱 GLM 改名情况核查" },
  });
  assert.equal(sameTitleRunning, "重做中");

  // Failed task shows concise error reason
  const failedLabel = mapEdgeLabel("follow_up", {
    task: { status: "failed", error: "测试环境超时" },
  });
  assert.equal(failedLabel, "测试环境超时");

  // Generic boilerplate intel is ignored in favor of clean status fallback
  const noiseDone = mapEdgeLabel("follow_up", {
    task: { status: "done", intel: "点击进入任务话题" },
  });
  assert.equal(noiseDone, "已完成");

  // Deferred (waiting external result) stays marching: surfaces active progress or falls back cleanly to 待外部
  const deferredProgress = mapEdgeLabel("attack", {
    task: {
      status: "deferred",
      progress: [{ text: "dev 环境按配置刷新中" }],
    },
  });
  assert.ok(deferredProgress.includes("dev"), `deferred marching edge surfaces progress: ${deferredProgress}`);
  const deferredFallback = mapEdgeLabel("attack", {
    task: { status: "deferred", intel: "等待外部结果" },
  });
  assert.equal(deferredFallback, "待外部", "deferred task with boilerplate intel falls back to 待外部");
});

test("group-map-engine (Req 8): rare enclosed-territory tile insertion only triggers when truly boxed-in and stays deterministic", () => {
  // 1. Typical multi-bot, multi-chain layouts must trigger ZERO tile insertions
  const multiProvs = buildProvinces(
    [
      { id: "dev", name: "开发助手", tasks: [] },
      { id: "qa", name: "测试助手", tasks: [] },
      { id: "ops", name: "运维助手", tasks: [] },
    ],
    [
      { id: "dev", name: "开发助手", mine: true },
      { id: "qa", name: "测试助手", mine: false },
      { id: "ops", name: "运维助手", mine: false },
    ],
    [],
  );
  const normalTasks = [
    { id: "d1", provinceId: "dev", status: "done", createdAt: 100, chainId: "c1", chainSeq: 1, chainTitle: "核心列表" },
    { id: "d2", provinceId: "dev", status: "done", createdAt: 200, chainId: "c1", chainSeq: 2, parentId: "d1", chainTitle: "核心列表" },
    { id: "d3", provinceId: "dev", status: "running", createdAt: 300, chainId: "c1", chainSeq: 3, parentId: "d2", chainTitle: "核心列表" },
    { id: "d4", provinceId: "dev", status: "done", createdAt: 350 },
    { id: "q1", provinceId: "qa", status: "done", createdAt: 400, chainId: "c2", chainSeq: 1, chainTitle: "回归验收" },
    { id: "q2", provinceId: "qa", status: "waiting", createdAt: 450, chainId: "c2", chainSeq: 2, parentId: "q1", chainTitle: "回归验收" },
    { id: "o1", provinceId: "ops", status: "done", createdAt: 500, chainId: "c3", chainSeq: 1, chainTitle: "发布流水线" },
    { id: "o2", provinceId: "ops", status: "done", createdAt: 550, chainId: "c3", chainSeq: 2, parentId: "o1", chainTitle: "发布流水线" },
  ];
  const normalLayout = computeGroupRealmLayout({ provinces: multiProvs, tasks: normalTasks, seedOffset: 728 });
  assert.equal(normalLayout.insertions.length, 0, "normal multi-bot layout triggers 0 tile insertions");

  // 2. Enclosed chain surrounded by multi-cell sibling chains triggers surgical insertion preserving every chain's contiguity
  const singleProv = buildProvinces([{ id: "a", name: "甲州", tasks: [] }], [{ id: "a", name: "甲州", mine: true }], []);
  const boxedPrev = new Map([
    ["capital:a", { q: 0, r: 0 }],
    ["core-1", { q: 1, r: 0 }],
    ["b1", { q: 2, r: 0 }],
    ["b2", { q: 2, r: -1 }],
    ["c1", { q: 1, r: -1 }],
    ["c2", { q: 0, r: -1 }],
    ["d1", { q: 1, r: 1 }],
    ["d2", { q: 0, r: 1 }],
  ]);
  const boxedTasks = [
    { id: "core-1", provinceId: "a", status: "done", createdAt: 100, chainId: "ch-core", chainSeq: 1, chainTitle: "核心链路" },
    { id: "b1", provinceId: "a", status: "done", createdAt: 110, chainId: "ch-b", chainSeq: 1 },
    { id: "b2", provinceId: "a", status: "done", createdAt: 120, chainId: "ch-b", chainSeq: 2, parentId: "b1" },
    { id: "c1", provinceId: "a", status: "done", createdAt: 130, chainId: "ch-c", chainSeq: 1 },
    { id: "c2", provinceId: "a", status: "done", createdAt: 140, chainId: "ch-c", chainSeq: 2, parentId: "c1" },
    { id: "d1", provinceId: "a", status: "done", createdAt: 150, chainId: "ch-d", chainSeq: 1 },
    { id: "d2", provinceId: "a", status: "done", createdAt: 160, chainId: "ch-d", chainSeq: 2, parentId: "d1" },
    { id: "core-2", provinceId: "a", status: "running", createdAt: 200, chainId: "ch-core", chainSeq: 2, parentId: "core-1", chainTitle: "核心链路" },
  ];
  const boxedLayout = computeGroupRealmLayout({ provinces: singleProv, tasks: boxedTasks, seedOffset: 728, previousCells: boxedPrev });
  assert.equal(boxedLayout.insertions.length, 1, "boxed-in chain triggers exactly 1 tile insertion");
  assert.equal(boxedLayout.insertions[0].reason, "enclosed-chain");
  assert.equal(new Set([...boxedLayout.coords.values()].map((c) => c.key)).size, boxedLayout.coords.size, "zero tile overlaps after insertion");
  for (const [idA, idB] of [
    ["core-1", "core-2"],
    ["b1", "b2"],
    ["c1", "c2"],
    ["d1", "d2"],
  ]) {
    assert.equal(hexDist(boxedLayout.coords.get(idA)!, boxedLayout.coords.get(idB)!), 1, `chain ${idA}-${idB} stays contiguous after insertion`);
  }
  const boxedAreas = computeJunAreas(boxedLayout, boxedTasks);
  assert.ok(boxedAreas.get("ch-core")!.centeringScore >= 0.9, "inserted chain territory keeps centered overview label");
  assert.ok(boxedLayout.borders.junBorders.length > 0, "valid shared jun borders built after insertion");

  // 3. 360-degree single-chain donut wraparound falls back to strict collision-free half-plane shift
  const donutPrev = new Map([
    ["capital:a", { q: -3, r: 0 }],
    ["core-1", { q: 0, r: 0 }],
    ["r1", { q: 1, r: 0 }],
    ["r2", { q: 1, r: -1 }],
    ["r3", { q: 0, r: -1 }],
    ["r4", { q: -1, r: 0 }],
    ["r5", { q: -1, r: 1 }],
    ["r6", { q: 0, r: 1 }],
  ]);
  const donutTasks = [
    { id: "core-1", provinceId: "a", status: "done", createdAt: 100, chainId: "ch-core", chainSeq: 1 },
    { id: "r1", provinceId: "a", status: "done", createdAt: 110, chainId: "ch-ring", chainSeq: 1 },
    { id: "r2", provinceId: "a", status: "done", createdAt: 120, chainId: "ch-ring", chainSeq: 2, parentId: "r1" },
    { id: "r3", provinceId: "a", status: "done", createdAt: 130, chainId: "ch-ring", chainSeq: 3, parentId: "r2" },
    { id: "r4", provinceId: "a", status: "done", createdAt: 140, chainId: "ch-ring", chainSeq: 4, parentId: "r3" },
    { id: "r5", provinceId: "a", status: "done", createdAt: 150, chainId: "ch-ring", chainSeq: 5, parentId: "r4" },
    { id: "r6", provinceId: "a", status: "done", createdAt: 160, chainId: "ch-ring", chainSeq: 6, parentId: "r5" },
    { id: "core-2", provinceId: "a", status: "running", createdAt: 200, chainId: "ch-core", chainSeq: 2, parentId: "core-1" },
  ];
  const donutLayout = computeGroupRealmLayout({ provinces: singleProv, tasks: donutTasks, seedOffset: 728, previousCells: donutPrev });
  assert.equal(donutLayout.insertions.length, 1);
  assert.equal(new Set([...donutLayout.coords.values()].map((c) => c.key)).size, donutLayout.coords.size, "zero overlaps in 360-degree wraparound fallback");
  assert.equal(hexDist(donutLayout.coords.get("core-1")!, donutLayout.coords.get("core-2")!), 1, "expanded chain stays contiguous even inside 360-degree ring");

  // 4. Enclosed province surrounded by rival province inserts cleanly adjacent to its own capital
  const twoProvs = buildProvinces(
    [
      { id: "a", name: "甲州", tasks: [] },
      { id: "b", name: "乙州", tasks: [] },
    ],
    [
      { id: "a", name: "甲州", mine: true },
      { id: "b", name: "乙州", mine: false },
    ],
    [],
  );
  const encProvPrev = new Map([
    ["capital:a", { q: 0, r: 0 }],
    ["capital:b", { q: 2, r: 0 }],
    ["b1", { q: 1, r: 0 }],
    ["b2", { q: 1, r: -1 }],
    ["b3", { q: 0, r: -1 }],
    ["b4", { q: -1, r: 0 }],
    ["b5", { q: -1, r: 1 }],
    ["b6", { q: 0, r: 1 }],
  ]);
  const encProvTasks = [
    { id: "b1", provinceId: "b", status: "done", createdAt: 110 },
    { id: "b2", provinceId: "b", status: "done", createdAt: 120 },
    { id: "b3", provinceId: "b", status: "done", createdAt: 130 },
    { id: "b4", provinceId: "b", status: "done", createdAt: 140 },
    { id: "b5", provinceId: "b", status: "done", createdAt: 150 },
    { id: "b6", provinceId: "b", status: "done", createdAt: 160 },
    { id: "a1", provinceId: "a", status: "running", createdAt: 200 },
  ];
  const encProvLayout = computeGroupRealmLayout({ provinces: twoProvs, tasks: encProvTasks, seedOffset: 728, previousCells: encProvPrev });
  assert.equal(encProvLayout.insertions.length, 1);
  assert.equal(encProvLayout.insertions[0].reason, "enclosed-province");
  assert.equal(hexDist(encProvLayout.coords.get("capital:a")!, encProvLayout.coords.get("a1")!), 1, "inserted task stays directly attached to enclosed province capital");
  assert.equal(new Set([...encProvLayout.coords.values()].map((c) => c.key)).size, encProvLayout.coords.size, "zero overlaps after province insertion");

  // 5. Determinism on refresh: organic enclosed chain matches byte-for-byte between incremental adds and shuffled clean refresh
  const naturalTasks = [
    { id: "t1", provinceId: "a", status: "done", createdAt: 100, chainId: "ch-nat", chainSeq: 1, chainTitle: "内围任务链" },
    ...Array.from({ length: 15 }, (_, idx) => ({
      id: `t${idx + 2}`,
      provinceId: "a",
      status: "done",
      createdAt: (idx + 2) * 100,
    })),
    { id: "t1-next", provinceId: "a", status: "running", createdAt: 2000, chainId: "ch-nat", chainSeq: 2, parentId: "t1", chainTitle: "内围任务链" },
  ];
  let inc = computeGroupRealmLayout({ provinces: singleProv, tasks: [], seedOffset: 728 });
  for (let i = 0; i < naturalTasks.length; i++) {
    inc = computeGroupRealmLayout({
      provinces: singleProv,
      tasks: naturalTasks.slice(0, i + 1),
      seedOffset: 728,
      previousCells: inc.cellAssignments,
    });
  }
  const shuffled = [...naturalTasks].reverse();
  const fresh = computeGroupRealmLayout({ provinces: singleProv, tasks: shuffled, seedOffset: 728 });
  assert.equal(fresh.insertions.length, 1, "naturally surrounded ring-1 chain triggers exactly 1 insertion");
  assert.equal(hexDist(fresh.coords.get("t1")!, fresh.coords.get("t1-next")!), 1, "naturally enclosed chain stays contiguous");
  const snapOf = (lay: ReturnType<typeof computeGroupRealmLayout>, list: typeof naturalTasks) =>
    JSON.stringify({
      coords: [...lay.coords.entries()].sort(([x], [y]) => x.localeCompare(y)).map(([id, c]) => [id, c.key, c.cx.toFixed(2), c.cy.toFixed(2), c.d]),
      areas: [...computeJunAreas(lay, list).entries()].sort(([x], [y]) => x.localeCompare(y)).map(([id, a]) => [id, a.cx.toFixed(2), a.cy.toFixed(2), a.centeringScore]),
    });
  assert.equal(snapOf(fresh, shuffled), snapOf(inc, naturalTasks), "enclosed-territory insertion is 100% deterministic across refresh & incremental adds");
});

test("groups.employeeMessages filters all messages related to a bot and excludes unrelated chatter", async () => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    const owner = { id: "u1", role: "operator" };
    const peer = { id: "u2", role: "operator" };
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", owner.id, "youbin", "unused", owner.role, 0, Date.now(), 0);
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", peer.id, "colleague", "unused", peer.role, 0, Date.now(), 0);
    const botA = await engine.employee.for((await engine.employee.create({ name: "开发助手" }, owner.id)).id);
    const botB = await engine.employee.for((await engine.employee.create({ name: "测试助手" }, owner.id)).id);
    const groupView = await engine.groups.create(owner, { name: "疆域研发群", users: [peer.id], employees: [botA.employeeId, botB.employeeId] });
    const group = (await engine.groups.get(groupView.id))!;

    const taskA: Task = {
      id: "task-a1",
      text: "实现疆域图",
      status: "running",
      createdAt: 100,
      profile: "lightweight",
      cwd: process.cwd(),
      owner: { token: "", name: "youbin" },
      group: { groupId: group.id, name: group.name, hop: 0, requester: { kind: "user", id: owner.id, name: "youbin" }, byOwner: true },
    };
    await botA.update((s) => { s.tasks.push(taskA); });

    // Append mixed group messages
    const m1 = await store.append(group.session, { role: "user", text: "今天天气不错", author: { kind: "user", id: peer.id, name: "colleague" } });
    const m2 = await store.append(group.session, { role: "user", text: "@开发助手 请开始实现疆域图", author: { kind: "user", id: owner.id, name: "youbin" } });
    const m3 = await store.append(group.session, { role: "assistant", text: "收到，马上推进", replyToSeq: m2.seq, topicTaskId: taskA.id, author: { kind: "employee", id: botA.employeeId, name: "开发助手" }, tasks: [{ id: taskA.id, title: taskA.text, status: "running" }] });
    const m4 = await store.append(group.session, { role: "user", text: "@测试助手 准备一下回归环境", author: { kind: "user", id: peer.id, name: "colleague" } });
    const m5 = await store.append(group.session, { role: "assistant", text: "回归环境已就绪", replyToSeq: m4.seq, author: { kind: "employee", id: botB.employeeId, name: "测试助手" } });
    const m6 = await store.append(group.session, { role: "user", text: "补充一个边界条件", author: { kind: "user", id: owner.id, name: "youbin" }, quote: { seq: m3.seq!, role: "assistant", text: "收到，马上推进", author: { kind: "employee", id: botA.employeeId, name: "开发助手" } } });
    // Narrator-routed prompt without @mention, answered by botA with replyToSeq
    const m7 = await store.append(group.session, { role: "user", text: "顺便检查下打包体积", author: { kind: "user", id: owner.id, name: "youbin" } });
    const m8 = await store.append(group.session, { role: "assistant", text: "打包体积正常", replyToSeq: m7.seq, author: { kind: "employee", id: botA.employeeId, name: "开发助手" } });

    const filteredA = await engine.groups.employeeMessages(group, botA.employeeId);
    const seqsA = new Set(filteredA.map((m) => m.seq));
    assert.equal(seqsA.has(m1.seq), false, "unrelated user chatter excluded");
    assert.equal(seqsA.has(m2.seq), true, "@mention to botA included");
    assert.equal(seqsA.has(m3.seq), true, "botA reply & task card included");
    assert.equal(seqsA.has(m4.seq), false, "@mention to botB excluded");
    assert.equal(seqsA.has(m5.seq), false, "botB reply excluded");
    assert.equal(seqsA.has(m6.seq), true, "user quoting botA included");
    assert.equal(seqsA.has(m7.seq), true, "narrator-routed prompt replied to by botA included");
    assert.equal(seqsA.has(m8.seq), true, "botA reply to narrator prompt included");

    await assert.rejects(engine.groups.employeeMessages(group, "non-member"), { statusCode: 404 });
  } finally {
    await engine.close();
    await store.close();
  }
});

const execFileAsync = promisify(execFile);

test("GroupChat territory map browser E2E: capitals, fullscreen, bot filter command, existing task topic, lifecycle states", { skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 180000 }, async () => {
  const root = process.cwd(), temp = join(root, ".tmp");
  const shotDir = process.env.VEGA_TERRITORY_MAP_SCREENSHOT_DIR || temp;
  await mkdir(temp, { recursive: true });
  await mkdir(shotDir, { recursive: true });
  const dir = await mkdtemp(join(temp, "group-map-e2e-"));
  const server = await createServer({ configFile: false, root, plugins: [vue()], server: { host: "127.0.0.1", port: 0, watch: null }, logLevel: "error" });
  try {
      await writeFile(
        join(dir, "index.html"),
        '<!doctype html><html lang="zh-CN" data-theme="ink-light"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;height:100%}#app{display:flex;height:100vh;min-width:0}#result,#snapshot{display:none}</style><div id="app"></div><pre id="result">pending</pre><pre id="snapshot"></pre><script type="module" src="./fixture.js"></script></html>',
      );
    await writeFile(join(dir, "fixture.js"), `
      import { createApp, h, nextTick, reactive, vaporInteropPlugin } from 'vue';
      import GroupChat from '/web/src/GroupChat.vue';
      import { setTheme } from '/web/src/theme.js';
      import '/web/src/style.css';
      const check = (ok, msg) => { if (!ok) throw Error(msg); };
      const flush = async (n = 10) => { for (let i = 0; i < n; i++) await nextTick(); await new Promise(r => setTimeout(r, 80)); };
      const input = (el, value) => { el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); };
      const state = reactive({ selectedTask: null, revision: 0, user: { id: 'u1', role: 'operator' } });
      const group = {
        id: 'g-map', name: 'Databrain 情报研发群', bulletin: '开发负责编码，测试负责回归，运维负责发布。',
        users: [{ id: 'u1', name: 'youbin' }],
        employees: [
          { id: 'bot-dev', name: '情报开发测试', mine: true, avatar: 'pixel:coder:blue' },
          { id: 'bot-qa', name: '回归验收助手', mine: false, ownerName: 'chen', avatar: 'pixel:doctor:green' },
          { id: 'bot-ops', name: '发布运维助手', mine: false, ownerName: 'ops', avatar: 'pixel:wizard:purple' },
        ],
        running: ['bot-dev'],
      };
      const membersData = [
        {
          id: 'bot-dev', name: '情报开发测试', mine: true, tasks: [
            { id: 'c1', text: 'My Following 导入初版', chainTitle: 'My Following 关注列表改造', status: 'done', createdAt: 100, chainId: 'ch1', chainSeq: 1, requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
            { id: 'c2', text: '修 Game Selection Bug', chainTitle: 'My Following 关注列表改造', status: 'waiting', waiting: 'Figma 链接 403，请补充截图', createdAt: 200, chainId: 'ch1', chainSeq: 2, parentId: 'c1', edgeKind: 'follow_up', requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
            { id: 'c3', text: 'SvgIcon 与切换埋点', chainTitle: 'My Following 关注列表改造', status: 'running', createdAt: 300, chainId: 'ch1', chainSeq: 3, parentId: 'c2', edgeKind: 'fork', plan: [{ content: '接入图标', status: 'completed' }, { content: '补全埋点', status: 'in_progress' }], requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
            { id: 'c4', text: '旧版导入脚本（已封存）', status: 'sealed', createdAt: 350, requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
            { id: 'c5', text: '临时压测（已停止）', status: 'stopped', createdAt: 360, requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
          ],
        },
        {
          id: 'bot-qa', name: '回归验收助手', mine: false, tasks: [
            { id: 'q1', text: '指标配置全量回归', status: 'done', createdAt: 400, requester: { kind: 'employee', id: 'bot-dev', name: '情报开发测试' }, canControl: false },
            { id: 'q2', text: '手游文案热修验收', status: 'failed', error: '测试环境超时', createdAt: 450, parentId: 'q1', chainId: 'ch2', chainSeq: 2, edgeKind: 'follow_up', requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
            { id: 'q3', text: '接口冒烟回归', status: 'running', createdAt: 470, requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
            { id: 'q4', text: 'PC情报数据源补全验证', status: 'deferred', createdAt: 485, plan: [{ content: '核对字段映射', status: 'completed' }, { content: 'dev 环境按配置刷新', status: 'in_progress' }], requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
          ],
        },
        {
          id: 'bot-ops', name: '发布运维助手', mine: false, tasks: [
            { id: 'o1', text: '合并 Release 审批', status: 'approval', approval: '批准合入 release/12.03？', createdAt: 500, requester: { kind: 'employee', id: 'bot-qa', name: '回归验收助手' }, canControl: true },
            { id: 'o2', text: '废弃灰度任务', status: 'cancelled', createdAt: 550, requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true },
          ],
        },
      ];
      const allMessages = [
        { seq: 1, role: 'user', text: '今天先同步一下进度', author: { kind: 'user', id: 'u1', name: 'youbin' } },
        { seq: 2, role: 'user', text: '@情报开发测试 开始做 My Following', author: { kind: 'user', id: 'u1', name: 'youbin' }, topicTaskId: 'c2' },
        { seq: 3, role: 'assistant', text: '收到，Figma 链接 403 请补充', author: { kind: 'employee', id: 'bot-dev', name: '情报开发测试' }, topicTaskId: 'c2', tasks: [{ id: 'c2', title: '修 Game Selection Bug', status: 'waiting' }] },
        { seq: 4, role: 'assistant', text: '回归环境已就绪', author: { kind: 'employee', id: 'bot-qa', name: '回归验收助手' } },
      ];
      const sentPayloads = [];
      const mode = new URLSearchParams(location.search).get('mode') || 'verify';
      const delayTasksMs = mode === 'verify-determinism-delayed' ? 220 : 0;
      const shuffleTasks = mode === 'verify-determinism-delayed';
      const api = async (path, method = 'GET', body) => {
        if (path.includes('/messages?')) {
          const q = new URLSearchParams(path.split('?')[1]);
          const topicTaskId = q.get('topicTaskId');
          const employeeId = q.get('employeeId');
          const scoped = topicTaskId
            ? allMessages.filter(m => m.topicTaskId === topicTaskId)
            : employeeId
              ? allMessages.filter(m => m.author?.id === employeeId || (m.text || '').includes('@情报开发测试'))
              : allMessages;
          return { group, messages: scoped, hasMore: false, lastSeq: scoped.at(-1)?.seq || 0, taskStatus: { c2: 'waiting' }, taskMeta: { c2: { id: 'c2', title: '修 Game Selection Bug', status: 'waiting', employeeId: 'bot-dev' } } };
        }
        if (path.endsWith('/messages') && method === 'POST') {
          sentPayloads.push(body);
          allMessages.push({ seq: allMessages.length + 1, role: 'user', text: body.text, topicTaskId: body.topicTaskId, author: { kind: 'user', id: 'u1', name: 'youbin' } });
          return {};
        }
        if (path.endsWith('/read')) return {};
        if (path.startsWith('/groups/g-map/tasks?')) {
          if (delayTasksMs) await new Promise(r => setTimeout(r, delayTasksMs));
          return { members: membersData.map(m => ({ ...m, tasks: shuffleTasks ? [...m.tasks].reverse() : [...m.tasks] })) };
        }
        if (path.startsWith('/groups/g-map/tasks/')) {
          const taskId = path.split('/').at(-1);
          if (method === 'POST' && body?.action === 'rename_chain') {
            const target = membersData.flatMap(m => m.tasks).find(t => t.id === taskId);
            if (target?.chainId) {
              for (const m of membersData) for (const t of m.tasks) if (t.chainId === target.chainId) t.chainTitle = body.chainTitle;
            } else if (target) {
              target.chainTitle = body.chainTitle;
            }
            return { ok: true, chainTitle: body.chainTitle };
          }
          const found = membersData.flatMap(m => m.tasks).find(t => t.id === taskId);
          return found || { id: taskId, text: '未知任务', status: 'done', canControl: true };
        }
        return {};
      };
      const app = createApp({
        render: () => h(GroupChat, {
          api, user: state.user, groupId: 'g-map', myEmployees: [], revision: state.revision,
          selectedTask: state.selectedTask,
          onTaskChange: (t) => { state.selectedTask = t; },
        }),
      }).use(vaporInteropPlugin);
      try {
        if (mode === 'verify-determinism-delayed') {
          // Pre-seed a realistic cell assignment marker before delayed mount to verify loading=true does NOT wipe localStorage
          localStorage.setItem('vega:group-map-cells:g-map', JSON.stringify({ '__sentinel__': { q: 9, r: -9 } }));
        }
        app.mount('#app');
        await flush(6);
        if (mode === 'verify-determinism-delayed') {
          // Mid-load (while /tasks is still pending for 220ms), persisted cells must still be intact (not wiped to capitals-only!)
          const midStorage = JSON.parse(localStorage.getItem('vega:group-map-cells:g-map') || '{}');
          check(!!midStorage['__sentinel__'], 'loading=true empty-members frame must NOT wipe localStorage cells: ' + JSON.stringify(midStorage));
        }
        for (let i = 0; i < 60 && document.querySelectorAll('.world-svg .city-hit').length < 11; i++) await new Promise(r => setTimeout(r, 50));
        for (let i = 0; i < 30 && document.querySelector('.jigsaw-entrance-canvas'); i++) await new Promise(r => setTimeout(r, 40));
        await flush(6);
        const chatEl = document.querySelector('.group-chat');
        const mapEl = document.querySelector('.group-work');
        const svg = document.querySelector('.world-svg');
        if (mode === 'verify-determinism-clean' || mode === 'verify-determinism-delayed') {
          const snap = {
            rootTransform: svg.querySelector('#worldRoot')?.getAttribute('transform'),
            cities: [...svg.querySelectorAll('.city-hit')].map(el => [el.getAttribute('data-map-task-id'), el.getAttribute('transform')]).sort((a, b) => a[0].localeCompare(b[0])),
            tiles: [...svg.querySelectorAll('.region-tile')].map(el => [el.getAttribute('data-hit-id'), el.getAttribute('d')]).sort((a, b) => a[0].localeCompare(b[0])),
            juns: [...svg.querySelectorAll('.jun-label-hit')].map(el => [el.getAttribute('data-map-jun-id'), el.getAttribute('transform')]).sort((a, b) => a[0].localeCompare(b[0])),
            banners: [...svg.querySelectorAll('.province-banner')].map(el => [el.getAttribute('data-province-banner-id') || el.textContent.trim(), el.getAttribute('transform')]).sort((a, b) => a[0].localeCompare(b[0])),
            persisted: JSON.parse(localStorage.getItem('vega:group-map-cells:g-map') || '{}'),
          };
          check(snap.cities.length === 11 && Object.keys(snap.persisted).length >= 14, 'determinism snapshot captured all cities & persisted cells');
          document.querySelector('#snapshot').textContent = JSON.stringify(snap);
          document.querySelector('#result').textContent = 'ok';
          throw '__STOP__';
        }
        check(!!svg && svg.querySelectorAll('.capital-hit').length === 3, 'all 3 bot capitals render on map');
        check(svg.querySelectorAll('.capital-pixel-glyph image[href]').length === 3, 'capitals render each bot manga portrait image instead of a castle');
        check(svg.querySelectorAll('.city-hit').length === 11, 'all 11 task cities render on map');
        check(svg.querySelectorAll('.march-road.active').length >= 3, 'active running + deferred root & chain tasks show animated attacking dashed roads');
        check(svg.querySelectorAll('.marching-ring').length === 3, 'running + deferred tasks render pulsing attacking city rings');
        check(svg.querySelectorAll('.marching-bar-track').length === 3, 'running + deferred tasks render static progress bars');
        check(svg.querySelectorAll('.marching-bar-slide').length === 0, 'progress bar has no sliding animation');
        // Deferred task (q4: 等待外部结果) MUST stay in full attacking visual state (not downgraded to camped war tent!)
        const q4Tile = svg.querySelector('.region-tile[data-hit-id="q4"]');
        const q4City = svg.querySelector('.city-hit[data-map-task-id="q4"]');
        const q4Jun = svg.querySelector('[data-map-jun-id="jun:q4"]');
        check(!!q4Tile && q4Tile.classList.contains('tile-marching'), 'deferred task tile stays tile-marching');
        check(!!q4City && !!q4City.querySelector('.marching-ring') && !!q4City.querySelector('.marching-bar-fill') && q4City.textContent.includes('攻'), 'deferred task city renders pulsing attacking ring, real progress fill, and 攻 emblem');
        check(!!q4Jun && q4Jun.textContent.includes('⚔ 等待外部'), 'deferred task overview label keeps attacking ⚔ badge with 等待外部: ' + (q4Jun?.textContent || 'missing'));
        check(svg.querySelectorAll('.jun-label-hit').length >= 7, 'Paradox-style requirement labels render for each jun');
        const ch1Label = svg.querySelector('[data-map-chain-id="ch1"]');
        check(!!ch1Label && ch1Label.textContent.includes('My Following'), 'chain label renders unified chainTitle');
        const stage = document.querySelector('.realm-stage');
        const settleTransition = async () => {
          await flush(2);
          void stage.offsetHeight;
          const probe = svg.querySelector('[data-map-task-id="c1"]');
          if (probe) void getComputedStyle(probe).opacity;
          for (const anim of document.getAnimations?.() || []) {
            if (anim.effect?.getTiming?.().iterations === 1) anim.finish();
          }
          await flush(2);
        };
        // Zoom out via minus button to guarantee overview LOD, verify tasks hide & requirement labels show
        const bannerRectBefore = svg.querySelector('.province-banner rect').getBoundingClientRect();
        const minusBtn = document.querySelector('.zoom-box button[title="缩小"]');
        for (let z = 0; z < 4; z++) minusBtn.click();
        await settleTransition();
        const bannerRectAfter = svg.querySelector('.province-banner rect').getBoundingClientRect();
        check(Math.abs(bannerRectAfter.height - bannerRectBefore.height) <= 2 && bannerRectAfter.height >= 26, 'province banner stays constant readable screen size when zoomed out: ' + bannerRectBefore.height.toFixed(1) + ' -> ' + bannerRectAfter.height.toFixed(1));
        check(stage.getAttribute('data-zoom-lod') === 'overview', 'zooming out enters overview LOD');
        check(getComputedStyle(svg.querySelector('[data-map-task-id="c1"]')).opacity === '0', 'overview LOD hides individual city details');
        check(getComputedStyle(svg.querySelector('.capital-plate-wrap')).opacity === '0', 'overview LOD hides small capital nameplate to avoid tiny text');
        check(getComputedStyle(ch1Label).opacity === '1', 'overview LOD displays unified chain requirement labels');
        if (mode === 'screenshot-overview') { document.querySelector('#result').textContent = 'ok'; throw '__STOP__'; }
        // Hovering the multi-task chain in overview LOD shows zoom-in hint (Req 2)
        const ch1Box = ch1Label.getBoundingClientRect();
        ch1Label.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: ch1Box.left + ch1Box.width / 2, clientY: ch1Box.top + ch1Box.height / 2 }));
        await flush(3);
        const overviewTip = document.querySelector('.intel-tooltip');
        check(overviewTip.classList.contains('show') && overviewTip.textContent.includes('点击放大查看 3 个任务') && !overviewTip.textContent.includes('点击打开任务话题'), 'overview multi-task chain tooltip promises zoom-in: ' + overviewTip.textContent);
        svg.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
        await flush(2);
        // Clicking the multi-task chain label in overview LOD zooms into detail LOD instead of opening TaskDetail directly
        ch1Label.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await new Promise(r => setTimeout(r, 380));
        await settleTransition();
        check(!document.querySelector('.task-detail'), 'clicking multi-task chain overview label does NOT open TaskDetail directly');
        check(stage.getAttribute('data-zoom-lod') === 'detail', 'clicking multi-task chain overview label zooms cleanly into detail LOD');
        // Return to overview via .lod-toggle-btn and verify clicking a multi-task chain polygon tile ALSO zooms in
        const lodToggleBtn = document.querySelector('.zoom-box .lod-toggle-btn');
        check(!!lodToggleBtn, 'overview/detail LOD toggle button exists');
        lodToggleBtn.click();
        await settleTransition();
        check(stage.getAttribute('data-zoom-lod') === 'overview', 'LOD toggle returns cleanly to overview LOD');
        const c1Tile = svg.querySelector('.region-tile[data-hit-id="c1"]');
        check(!!c1Tile, 'chain tile c1 exists');
        c1Tile.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await new Promise(r => setTimeout(r, 380));
        await settleTransition();
        check(!document.querySelector('.task-detail') && stage.getAttribute('data-zoom-lod') === 'detail', 'clicking multi-task chain tile in overview zooms into detail LOD instead of opening TaskDetail');
        // Return to overview and verify single-task jun DOES open TaskDetail directly
        lodToggleBtn.click();
        await settleTransition();
        const soloLabel = svg.querySelector('[data-map-jun-id="jun:c4"]');
        check(!!soloLabel, 'single-task jun label c4 exists');
        soloLabel.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await flush(10);
        check(!!document.querySelector('.task-detail') && document.querySelector('.task-detail').textContent.includes('旧版导入脚本'), 'clicking single-task jun in overview LOD opens TaskDetail directly');
        document.querySelector('[aria-label="返回任务列表"]').click();
        await flush(8);
        check(stage.getAttribute('data-zoom-lod') === 'overview', 'returning from direct-opened single task preserves overview LOD');
        // Toggle detail LOD via .lod-toggle-btn and verify cities & capital nameplate reveal cleanly
        lodToggleBtn.click();
        await settleTransition();
        check(stage.getAttribute('data-zoom-lod') === 'detail', 'LOD toggle switches cleanly to detail LOD');
        const c1El = svg.querySelector('[data-map-task-id="c1"]');
        const c1Op = getComputedStyle(c1El).opacity;
        check(parseFloat(c1Op) > 0.9, 'detail LOD reveals individual task cities: op=' + c1Op + ' cls=' + c1El.getAttribute('class') + ' lod=' + stage.getAttribute('data-zoom-lod'));
        check(parseFloat(getComputedStyle(svg.querySelector('.capital-plate-wrap')).opacity) > 0.9, 'detail LOD reveals crisp capital nameplate');
        const c3RoadPill = svg.querySelector('.road-pill[data-hit-task-id="c3"]');
        check(!!c3RoadPill && c3RoadPill.textContent.includes('补全埋点'), 'detail road pill renders real { content, status } active plan step: ' + (c3RoadPill?.textContent || 'missing'));
        // Test inline chain rename from overview label edit button
        lodToggleBtn.click();
        await settleTransition();
        const renameBtn = svg.querySelector('[data-rename-jun-id="ch1"]');
        check(!!renameBtn, 'controllable chain exposes rename trigger');
        renameBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await flush(4);
        const renameInput = document.querySelector('.rename-chain-card input');
        check(!!renameInput, 'rename chain modal opens');
        input(renameInput, '关注列表全链路升级');
        await flush(2);
        document.querySelector('.rename-chain-card button[type="submit"]').click();
        await flush(8);
        check(svg.querySelector('[data-map-chain-id="ch1"]').textContent.includes('关注列表全链路升级'), 'renaming chain updates unified requirement label live');
        // Restore fit before continuing existing assertions
        document.querySelector('.zoom-box button[title="重置视角"]').click();
        await flush(4);
        check(!document.querySelector('.hud-actions').textContent.includes('暗夜') && !document.querySelector('.hud-actions').textContent.includes('浅色'), 'map HUD has no standalone theme toggle and follows global system theme');
        // Wait for initial jigsaw drop-in entrance animation to finish cleanly
        for (let i = 0; i < 30 && document.querySelector('.jigsaw-entrance-canvas'); i++) await new Promise(r => setTimeout(r, 40));
        check(!document.querySelector('.jigsaw-entrance-canvas') && getComputedStyle(svg).visibility === 'visible', 'initial jigsaw entrance completes cleanly');
        const unchangedRoot = svg.querySelector('#worldRoot');
        state.revision++; await flush(6);
        check(svg.querySelector('#worldRoot') === unchangedRoot, 'an unchanged task refresh preserves the live map and its animations');
        check(!document.querySelector('.jigsaw-entrance-ground'), 'entrance releases its static canvas');
        // Verify map follows Vega global theme
        setTheme('ink-dark'); await flush(4);
        check(document.querySelector('.realm-stage').getAttribute('data-map-mode') === 'dark', 'map switches to dark automatically when Vega global theme is ink-dark');
        setTheme('ink-light'); await flush(4);
        check(document.querySelector('.realm-stage').getAttribute('data-map-mode') === 'light', 'map returns to light automatically when Vega global theme is ink-light');
        const mapWidth = Math.round(mapEl.getBoundingClientRect().width);
        const chatWidth = Math.round(chatEl.getBoundingClientRect().width);
        check(chatWidth >= 440 && chatWidth <= 540 && mapWidth >= 900 && mapWidth <= 1000, 'chat is slimmed and territory map is generously wide: chat=' + chatWidth + ' map=' + mapWidth);
        // Hovering a city changes tile & castle color without transform bounce
        const cityHit = svg.querySelector('[data-map-task-id="c1"]');
        const cityCastle = cityHit.querySelector('.city-castle');
        const cityGlyph = cityHit.querySelector('.city-glyph');
        const fillBefore = getComputedStyle(cityCastle).fill;
        cityHit.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, clientX: 800, clientY: 400 }));
        await flush(2);
        const fillAfter = getComputedStyle(cityCastle).fill;
        check(cityHit.classList.contains('is-hovered'), 'hovering city adds synchronized is-hovered class');
        check(fillAfter !== fillBefore, 'hovering city changes castle fill color: ' + fillBefore + ' -> ' + fillAfter);
        check(getComputedStyle(cityGlyph).transform === 'none' || !getComputedStyle(cityGlyph).transform.includes('1.1'), 'hovering city does not scale/bounce glyph: ' + getComputedStyle(cityGlyph).transform);
        cityHit.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
        await flush(2);
        if (mode === 'screenshot-main') { document.querySelector('#result').textContent = 'ok'; throw '__STOP__'; }

        // Touch pan & two-finger pinch-to-zoom verification (GPU-composited .pan-layer during drag -> #worldRoot commit on release)
        const vp = document.querySelector('.map-viewport');
        const panLayer = document.querySelector('.pan-layer');
        const rootBefore = document.querySelector('#worldRoot').getAttribute('transform');
        check(getComputedStyle(vp).touchAction === 'none', 'map viewport disables browser scroll hijack via touch-action: none');
        vp.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 11, pointerType: 'touch', clientX: 600, clientY: 400 }));
        window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 11, pointerType: 'touch', clientX: 720, clientY: 460 }));
        await flush(4);
        const layerAfterPan = panLayer.style.transform;
        check(layerAfterPan.includes('translate3d(') && layerAfterPan.includes('120px') && layerAfterPan.includes('60px'), 'single-finger touch drag translates GPU pan-layer without SVG re-raster: ' + layerAfterPan);
        check(document.querySelector('#worldRoot').getAttribute('transform') === rootBefore, 'SVG #worldRoot is untouched mid-pan for 60fps GPU compositing');
        // Second finger joins for pinch-to-zoom (realistic 1.4x pinch stays 100% GPU-composited)
        vp.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 12, pointerType: 'touch', clientX: 820, clientY: 460 }));
        window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 12, pointerType: 'touch', clientX: 860, clientY: 460 }));
        await flush(4);
        const layerAfterPinch = panLayer.style.transform;
        check(layerAfterPinch.includes('scale(') && layerAfterPinch !== layerAfterPan, 'two-finger pinch scales GPU pan-layer smoothly: ' + layerAfterPinch);
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 12, pointerType: 'touch', clientX: 860, clientY: 460 }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 11, pointerType: 'touch', clientX: 720, clientY: 460 }));
        await flush(4);
        check(document.querySelector('#worldRoot').getAttribute('transform') !== rootBefore, 'releasing touch commits crisp vector transform into #worldRoot');

        // Fullscreen toggle collapses chat and expands map to full width
        const fsBtn = document.querySelector('.primary-toggle');
        fsBtn.click(); await flush(8);
        check(getComputedStyle(chatEl).display === 'none', 'fullscreen collapses group chat');
        check(mapEl.getBoundingClientRect().width >= 1400, 'fullscreen expands map to fill viewport');
        if (mode === 'screenshot-fullscreen') { document.querySelector('#result').textContent = 'ok'; throw '__STOP__'; }

        // Clicking a bot capital exits fullscreen, filters chat to that bot, and auto-@s on send
        document.querySelector('[data-bot-id="bot-dev"]').click(); await flush(10);
        check(getComputedStyle(chatEl).display !== 'none', 'clicking capital restores chat');
        const chatText = document.querySelector('.chat-scroll').textContent;
        check(chatText.includes('Figma 链接 403') && !chatText.includes('回归环境已就绪'), 'chat filters to bot-dev messages only');
        input(document.querySelector('.chat-composer textarea'), '检查一下埋点上报'); await flush(4);
        document.querySelector('.chat-composer .send').click(); await flush(8);
        check(sentPayloads.length === 1 && sentPayloads[0].text === '@情报开发测试 检查一下埋点上报', 'sending in capital view auto-prefixes @bot: ' + JSON.stringify(sentPayloads));

        // Customize map zoom, pan, and filter before opening a task so we can assert returning preserves the exact view
        const zoomInBtn = document.querySelector('.zoom-box button[title="放大"]');
        zoomInBtn.click(); zoomInBtn.click(); await flush(4);
        vp.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 21, pointerType: 'mouse', button: 0, clientX: 620, clientY: 420 }));
        window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 21, pointerType: 'mouse', clientX: 700, clientY: 470 }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 21, pointerType: 'mouse', clientX: 700, clientY: 470 }));
        await new Promise(r => setTimeout(r, 180));
        await flush(4);
        document.querySelectorAll('.filter-bar .filter-btn')[1].click();
        await flush(4);
        const transformBeforeTask = document.querySelector('#worldRoot').getAttribute('transform');
        const lodBeforeTask = document.querySelector('.realm-stage').getAttribute('data-zoom-lod');
        const activeFilterBeforeTask = document.querySelector('.filter-bar .filter-btn.active')?.textContent.trim();

        // Clicking a city opens existing topic chat + TaskDetail with identical panel width as territory map
        document.querySelector('[data-task-id="c2"]').click(); await flush(10);
        check(!document.querySelector('.city-modal'), 'prototype html modal is absent');
        check(!!document.querySelector('.task-detail') && document.querySelector('.group-chat-tabs').textContent.includes('话题'), 'clicking city opens existing topic chat and TaskDetail');
        const detailWidth = Math.round(mapEl.getBoundingClientRect().width);
        check(Math.abs(detailWidth - mapWidth) <= 1, 'task detail and territory map have identical width: detail=' + detailWidth + ' map=' + mapWidth);
        if (mode === 'screenshot-detail') { document.querySelector('#result').textContent = 'ok'; throw '__STOP__'; }

        // Returning from TaskDetail MUST preserve exact camera transform, zoom LOD, and filter without resetting or replaying entrance
        document.querySelector('[aria-label="返回任务列表"]').click();
        await flush(8);
        check(!document.querySelector('.jigsaw-entrance-canvas'), 'returning from task detail does not replay jigsaw entrance reset animation');
        check(!!document.querySelector('.world-svg'), 'back button returns to territory map');
        const transformAfterReturn = document.querySelector('#worldRoot').getAttribute('transform');
        const lodAfterReturn = document.querySelector('.realm-stage').getAttribute('data-zoom-lod');
        const activeFilterAfterReturn = document.querySelector('.filter-bar .filter-btn.active')?.textContent.trim();
        check(transformAfterReturn === transformBeforeTask, 'returning from task detail preserves exact map pan & zoom: ' + transformBeforeTask + ' -> ' + transformAfterReturn);
        check(lodAfterReturn === lodBeforeTask, 'returning from task detail preserves zoom LOD: ' + lodBeforeTask + ' -> ' + lodAfterReturn);
        check(activeFilterAfterReturn === activeFilterBeforeTask, 'returning from task detail preserves active filter: ' + activeFilterBeforeTask + ' -> ' + activeFilterAfterReturn);

        // Entering a task from fullscreen and returning restores fullscreen and exact map view without resetting
        document.querySelector('.primary-toggle').click(); await flush(8);
        check(getComputedStyle(chatEl).display === 'none', 're-entering fullscreen collapses chat');
        document.querySelector('.zoom-box button[title="放大"]').click(); await flush(4);
        const fsTransformBeforeTask = document.querySelector('#worldRoot').getAttribute('transform');
        const fsLodBeforeTask = document.querySelector('.realm-stage').getAttribute('data-zoom-lod');
        document.querySelector('[data-task-id="c2"]').click(); await flush(10);
        check(getComputedStyle(chatEl).display !== 'none' && !!document.querySelector('.task-detail'), 'opening task from fullscreen opens topic chat + TaskDetail');
        document.querySelector('[aria-label="返回任务列表"]').click(); await flush(10);
        check(getComputedStyle(chatEl).display === 'none' && mapEl.getBoundingClientRect().width >= 1400, 'returning from task restores fullscreen mode');
        check(document.querySelector('#worldRoot').getAttribute('transform') === fsTransformBeforeTask, 'returning from task to fullscreen preserves exact camera transform: ' + fsTransformBeforeTask + ' -> ' + document.querySelector('#worldRoot').getAttribute('transform'));
        check(document.querySelector('.realm-stage').getAttribute('data-zoom-lod') === fsLodBeforeTask, 'returning from task to fullscreen preserves zoom LOD');
        document.querySelector('.primary-toggle').click(); await flush(8);
        document.querySelectorAll('.filter-bar .filter-btn')[0].click(); await flush(4);

        // Lifecycle: adding, status-changing (seal), and deleting tasks all trigger jigsaw tile-flip animation
        const waitFlipCanvas = async () => {
          for (let i = 0; i < 30; i++) {
            if (document.querySelector('.jigsaw-flip-canvas')) return true;
            await new Promise(r => setTimeout(r, 40));
          }
          return false;
        };
        const waitCityCount = async (expected) => {
          for (let i = 0; i < 30; i++) {
            if (document.querySelectorAll('.world-svg .city-hit').length === expected) return true;
            await new Promise(r => setTimeout(r, 40));
          }
          return false;
        };
        membersData[0].tasks.push({ id: 'c-new', text: '新增拓土任务', status: 'running', createdAt: 999, requester: { kind: 'user', id: 'u1', name: 'youbin' }, canControl: true });
        state.revision++; await flush(6);
        check(await waitCityCount(12), 'new task adds new city tile');
        check(await waitFlipCanvas(), 'new task triggers jigsaw tile-flip animation');

        // Transitioning running -> deferred keeps full attacking visual state
        await new Promise(r => setTimeout(r, 520));
        membersData[0].tasks = membersData[0].tasks.map(t => t.id === 'c-new' ? { ...t, status: 'deferred' } : t);
        state.revision++; await flush(6);
        const cNewDeferredCity = document.querySelector('.world-svg .city-hit[data-map-task-id="c-new"]');
        const cNewDeferredTile = document.querySelector('.world-svg .region-tile[data-hit-id="c-new"]');
        check(!!cNewDeferredTile && cNewDeferredTile.classList.contains('tile-marching') && !!cNewDeferredCity?.querySelector('.marching-ring') && cNewDeferredCity.textContent.includes('攻'), 'live running -> deferred transition preserves attacking state');

        // Sealing a task triggers jigsaw tile-flip animation
        await new Promise(r => setTimeout(r, 520));
        membersData[0].tasks = membersData[0].tasks.map(t => t.id === 'c-new' ? { ...t, status: 'sealed' } : t);
        state.revision++; await flush(6);
        check(await waitFlipCanvas(), 'sealing task triggers jigsaw tile-flip animation');

        // Deleting a task triggers jigsaw tile-flip animation and returns that tile to fog
        await new Promise(r => setTimeout(r, 520));
        membersData[0].tasks = membersData[0].tasks.filter(t => t.id !== 'c5');
        state.revision++; await flush(6);
        check(await waitCityCount(11), 'deleted task removes city tile back to fog');
        check(await waitFlipCanvas(), 'deleting task triggers jigsaw tile-flip animation');

        document.querySelector('#result').textContent = 'ok';
      } catch (err) {
        if (err !== '__STOP__') document.querySelector('#result').textContent = err.stack || String(err);
      }
    `);
    await server.listen();
    const address = server.httpServer!.address();
    assert(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}/.tmp/${basename(dir)}/index.html`;
    const browser = process.env.VEGA_CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";
    const snapshots: Record<string, string> = {};
    for (const [mode, shot] of [
      ["verify", "group-map-verify.png"],
      ["verify-determinism-clean", "group-map-det-clean.png"],
      ["verify-determinism-delayed", "group-map-det-delayed.png"],
      ["screenshot-overview", "group-map-overview.png"],
      ["screenshot-main", "group-map-main.png"],
      ["screenshot-detail", "group-map-detail.png"],
      ["screenshot-fullscreen", "group-map-fullscreen.png"],
    ] as const) {
      const { stdout } = await execFileAsync(
        browser,
        ["--headless=new", "--no-first-run", "--no-default-browser-check", "--no-sandbox", "--disable-gpu", "--window-size=1440,900", "--user-data-dir=" + join(dir, "profile-" + mode), "--virtual-time-budget=16000", "--screenshot=" + join(shotDir, shot), "--dump-dom", `${baseUrl}?mode=${mode}`],
        { timeout: 60000, maxBuffer: 6 << 20, windowsHide: true },
      );
      const report = stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
      assert.equal(report, "ok", `${mode}: ${report || "no report"}`);
      const snap = stdout.match(/<pre id="snapshot">([\s\S]*?)<\/pre>/)?.[1];
      if (snap) snapshots[mode] = snap;
    }
    assert.ok(snapshots["verify-determinism-clean"] && snapshots["verify-determinism-delayed"], "both determinism snapshots captured");
    assert.equal(
      snapshots["verify-determinism-delayed"],
      snapshots["verify-determinism-clean"],
      "delayed-load shuffled refresh produces byte-for-byte identical Territory Map layout, labels, camera, and persisted cells",
    );
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
