import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import vm from "node:vm";
import { ref } from "vue";
import { BASE_PIXEL_AVATAR_ROLES, PIXEL_AVATAR_SERIES, PIXEL_AVATAR_COLORS } from "../shared/employee-avatars";
import {
  ROLE_SUMMON_META,
  SUMMON_TIMELINE,
  createSummonAudio,
  resolveSummonProfile,
  summonPhaseAt,
} from "../web/src/summon-fx.js";

test("every base pixel citizen role defines unique summon epithet, constellation and arrival quote", () => {
  const epithets = new Set<string>();
  const constellations = new Set<string>();
  for (const role of BASE_PIXEL_AVATAR_ROLES) {
    const meta = (ROLE_SUMMON_META as Record<string, { epithet: string; constellation: string; quote: string }>)[role.id];
    assert(meta, `missing summon meta for role ${role.id}`);
    assert(meta.epithet.length >= 2, `epithet required for ${role.id}`);
    assert(meta.constellation.endsWith("座"), `constellation name for ${role.id}`);
    assert(meta.quote.length >= 6, `quote required for ${role.id}`);
    epithets.add(meta.epithet);
    constellations.add(meta.constellation);
  }
  assert.equal(epithets.size, BASE_PIXEL_AVATAR_ROLES.length, "role epithets are unique");
  assert.equal(constellations.size, BASE_PIXEL_AVATAR_ROLES.length, "role constellations are unique");
});

test("new series summon retains the original atlas epithets and quotes without fabricated constellations", () => {
  for(const series of PIXEL_AVATAR_SERIES.slice(1)) for(const role of series.roles) {
    // Every new role is sourced from the approved atlas; constellation metadata was not present.
    const meta=(ROLE_SUMMON_META as Record<string,any>)[role.id];
    assert.equal(meta.seriesName,series.name);
    assert.equal(meta.epithet,(role as any).epithet);
    assert.equal(meta.quote,(role as any).quote);
    assert.equal(meta.constellation,undefined);
    const profile=resolveSummonProfile({id:role.id,name:role.name,avatar:`pixel:${role.id}:${role.defaultColor}`});
    assert.equal(profile.roleId,role.id);
    assert.equal(profile.seriesName,series.name);
    assert.equal(profile.epithet,(role as any).epithet);
    assert.equal(profile.quote,(role as any).quote);
    assert.deepEqual(profile.actions,[...role.actions]);
  }
});

test("summonPhaseAt progresses through Genshin wish phases and short-circuits for reduced motion", () => {
  assert.equal(summonPhaseAt(0), "descent");
  assert.equal(summonPhaseAt(SUMMON_TIMELINE.TEASE_START - 1), "descent");
  assert.equal(summonPhaseAt(SUMMON_TIMELINE.TEASE_START), "tease");
  assert.equal(summonPhaseAt(SUMMON_TIMELINE.GOLD_START - 1), "tease");
  assert.equal(summonPhaseAt(SUMMON_TIMELINE.GOLD_START), "gold");
  assert.equal(summonPhaseAt(SUMMON_TIMELINE.IMPACT_AT - 1), "gold");
  assert.equal(summonPhaseAt(SUMMON_TIMELINE.IMPACT_AT), "impact");
  assert.equal(summonPhaseAt(SUMMON_TIMELINE.SILHOUETTE_AT), "silhouette");
  assert.equal(summonPhaseAt(SUMMON_TIMELINE.REVEAL_AT), "reveal");
  assert.equal(summonPhaseAt(9999), "reveal");
  assert.equal(summonPhaseAt(0, true), "reveal");
  assert.equal(summonPhaseAt(500, true), "reveal");
});

test("resolveSummonProfile maps pixel presets, colors, actions and instruction preview cleanly", () => {
  const longInstruction = "负责全栈架构评审与自动化测试验证，".repeat(10);
  const profile = resolveSummonProfile({
    id: "emp-wizard-1",
    name: "星轨助手",
    avatar: "pixel:wizard:purple",
    instruction: longInstruction,
  });
  assert.equal(profile.id, "emp-wizard-1");
  assert.equal(profile.name, "星轨助手");
  assert.equal(profile.roleId, "wizard");
  assert.equal(profile.roleName, "魔法师");
  assert.equal(profile.genderLabel, "女");
  assert.equal(profile.colorId, "purple");
  assert.equal(profile.colorName, PIXEL_AVATAR_COLORS.find((c) => c.id === "purple")?.name);
  assert.equal(profile.accentHex, "#9b4ff0");
  assert.equal(profile.epithet, "星辉秘术");
  assert.equal(profile.constellation, "秘星座");
  assert.equal(profile.stars, 5);
  assert.equal(profile.actions.length, 5);
  assert(profile.instructionPreview.endsWith("…"));
  assert(profile.instructionPreview.length <= 96);

  const fallback = resolveSummonProfile({ id: "emp-default", name: "  " });
  assert.equal(fallback.name, "热心市民");
  assert.equal(fallback.instructionPreview, "");
  assert.equal(fallback.stars, 5);
});

test("createSummonAudio degrades safely without Web Audio and honors mute state", () => {
  const audio = createSummonAudio();
  assert.equal(audio.isMuted(), false);
  audio.setMuted(true);
  assert.equal(audio.isMuted(), true);
  assert.doesNotThrow(() => {
    audio.playDescent();
    audio.playTease();
    audio.playTurnGold();
    audio.playImpact();
    audio.playRevealSnap();
    audio.playStarTick(0);
    audio.playStarTick(4);
    audio.playClipTap();
    audio.stop();
    audio.dispose();
  });
});

test("createEmployee triggers the summon overlay and finishSummon optionally opens settings", async () => {
  const source = readFileSync("web/src/App.vue", "utf8");
  const start = source.indexOf("async function createEmployee(");
  const end = source.indexOf("async function deleteEmployee(");
  assert(start > 0 && end > start);

  const chosen: string[] = [];
  const context: any = {
    employeeSaving: ref(false),
    newEmployeeName: ref("研发搭档"),
    newEmployeeInstruction: ref(["先读代码再改"]),
    project: ref("/repo"),
    summonedEmployee: ref(null),
    selectedEmployee: ref(""),
    employee: ref({ id: "", canManage: true }),
    employeeTab: ref("chat"),
    employeeError: ref(""),
    error: ref(""),
    botCreation: ref(null),
    background: () => {},
    bootstrapSoon: () => {},
    attempt: async (fn: () => Promise<void>) => await fn(),
    api: async () => ({ id: "e-new", name: "研发搭档", avatar: "pixel:coder:blue", instruction: "先读代码再改" }),
    chooseEmployee: async (id: string) => {
      chosen.push(id);
      context.selectedEmployee.value = id;
      context.employee.value = { id, canManage: true };
    },
  };
  const { createEmployee, finishSummon } = vm.runInNewContext(
    source.slice(start, end) + "\n({ createEmployee, finishSummon })",
    context,
  );

  await createEmployee();
  assert.equal(context.newEmployeeName.value, "");
  assert.deepEqual(Array.from(context.newEmployeeInstruction.value), []);
  assert.deepEqual(chosen, ["e-new"]);
  assert.equal(context.summonedEmployee.value?.id, "e-new");
  assert.equal(context.summonedEmployee.value?.avatar, "pixel:coder:blue");

  finishSummon(true);
  assert.equal(context.summonedEmployee.value, null);
  assert.equal(context.employeeTab.value, "settings");
});

test("EmployeeSummonOverlay mounts in pure Vue Vapor, skips to 5-star reveal, previews actions, replays and closes", { skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 45000 }, async () => {
  const [{ createServer }, { default: vue }] = await Promise.all([import("vite"), import("@vitejs/plugin-vue")]);
  const dir = await mkdtemp(join(tmpdir(), "vega-summon-vapor-"));
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <div id="app"></div><pre id="result"></pre>
    <script type="module">
      import { createApp, h, nextTick, vaporInteropPlugin } from 'vue';
      import EmployeeSummonOverlay from '/src/EmployeeSummonOverlay.vue';
      import '/src/style.css';
      const events = [];
      const host = document.querySelector('#app');
      createApp({
        render: () => h(EmployeeSummonOverlay, {
          employee: { id: 'e-test', name: '织星研发', avatar: 'pixel:wizard:purple', instruction: '负责自动化验证' },
          onClose: () => events.push('close'),
          onCustomize: () => events.push('customize'),
        }),
      }).use(vaporInteropPlugin).mount(host);
      try {
        await nextTick();
        const overlay = host.querySelector('.summon-overlay');
        const initialPhase = overlay?.className || '';
        const hasCanvas = !!host.querySelector('.summon-canvas');
        const skipBtn = host.querySelector('.skip-btn');
        skipBtn?.click();
        await nextTick();
        const revealedPhase = overlay?.className || '';
        const starCount = host.querySelectorAll('.wish-star').length;
        const heroName = host.querySelector('.hero-name')?.textContent || '';
        const epithet = host.querySelector('.hero-epithet')?.textContent || '';
        const clipBtns = [...host.querySelectorAll('.wish-clip-pill')];
        clipBtns[1]?.click();
        await nextTick();
        const selectedClipPressed = clipBtns[1]?.getAttribute('aria-pressed');
        const replayBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('再看一遍'));
        replayBtn?.click();
        await nextTick();
        const replayedPhase = overlay?.className || '';
        host.querySelector('.skip-btn')?.click();
        await nextTick();
        host.querySelector('.wish-primary-btn')?.click();
        await new Promise((r) => setTimeout(r, 280));
        document.querySelector('#result').textContent = JSON.stringify({
          initialPhase, hasCanvas, revealedPhase, starCount, heroName, epithet,
          clipCount: clipBtns.length, selectedClipPressed, replayedPhase, events,
        });
      } catch (error) {
        document.querySelector('#result').textContent = JSON.stringify({ error: String(error?.stack || error) });
      }
    </script>`;

  const vite = await createServer({
    configFile: false,
    root: "web",
    plugins: [vue(), {
      name: "summon-fixture",
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (req.url !== "/summon-fixture.html") { next(); return; }
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(await server.transformIndexHtml(req.url, html));
        });
      },
    }],
    server: { port: 0, host: "127.0.0.1" },
    logLevel: "silent",
  });
  try {
    await vite.listen();
    const address = vite.httpServer!.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const url = `http://127.0.0.1:${port}/summon-fixture.html`;
    const { stdout: output } = await promisify(execFile)(
      process.env.VEGA_CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe",
      ["--headless=new", "--no-first-run", "--no-default-browser-check", "--no-sandbox", "--disable-gpu", "--user-data-dir=" + join(dir, "profile"), "--virtual-time-budget=5000", "--dump-dom", url],
      { encoding: "utf8", timeout: 30000, windowsHide: true },
    );
    const result = JSON.parse(output.match(/<pre id="result">([\s\S]*?)<\/pre>/)![1]);
    assert.equal(result.error, undefined, result.error);
    assert.equal(result.hasCanvas, true);
    assert(result.initialPhase.includes("phase-descent"), result.initialPhase);
    assert(result.revealedPhase.includes("phase-reveal"), result.revealedPhase);
    assert.equal(result.starCount, 5);
    assert.equal(result.heroName, "织星研发");
    assert(result.epithet.includes("星辉秘术"), result.epithet);
    assert.equal(result.clipCount, 5);
    assert.equal(result.selectedClipPressed, "true");
    assert(result.replayedPhase.includes("phase-descent"), result.replayedPhase);
    assert.deepEqual(result.events, ["close"]);
  } finally {
    await vite.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
