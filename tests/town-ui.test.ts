import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DEFAULT_GROUP_STAGE_MODE,
  DEFAULT_OFFICE_STYLE,
  GROUP_STAGE_PREF_PREFIX,
  OFFICE_STYLES,
  OFFICE_STYLE_PREF_PREFIX,
  createGroupStageModeController,
  createOfficeStyleController,
  loadGroupStageMode,
  loadOfficeStyle,
  loadTownPinnedIds,
  loadTownStripCollapsed,
  normalizeGroupStageMode,
  normalizeOfficeStyle,
  saveGroupStageMode,
  saveOfficeStyle,
  saveTownPinnedIds,
  saveTownStripCollapsed,
} from "../web/src/town-stage-pref.js";
import {
  CHRONICLE_KIND_META,
  OFFICE_CAMERA_PRESETS,
  RESIDENT_MODE_OPTIONS,
  REST_STATE_META,
  TOWN_SNAPSHOT_CACHE_MAX,
  TOWN_WEATHER_META,
  VIVIDNESS_OPTIONS,
  buildGroupEmployeesSignature,
  createTownSnapshotCache,
  formatChronicleWeather,
  formatNpcRestBadge,
  formatOfficeFloorplanLabel,
  formatScheduledRestBadge,
  formatTownEntryLoadingText,
  getActivityLabel,
  getBedLabel,
  getDayPhaseInfo,
  getOfficeArchetypeShortLabel,
  getRestStateMeta,
  getRoleTitle,
  getWeatherInfo,
  getZoneLabel,
  isSeriousContextText,
  resolveGroupDisplayName,
  shouldRefetchSnapshotForEmployees,
  trophySpriteStyle,
} from "../web/src/town-ui.js";
import { generateOfficeLayout } from "../shared/office-layout";
import { TOWN_MAP } from "../shared/town-map";
import { TOWN_WEATHERS, TOWN_ZONES } from "../shared/town-types";

function createMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

test("town-stage-pref defaults to 'town', isolates per user, and persists strip/pinned state", () => {
  const storage = createMemoryStorage();
  assert.equal(DEFAULT_GROUP_STAGE_MODE, "town");
  assert.equal(normalizeGroupStageMode("town"), "town");
  assert.equal(normalizeGroupStageMode("classic"), "classic");
  assert.equal(normalizeGroupStageMode("invalid"), "town");

  const ctrl = createGroupStageModeController({ id: "u1" }, { storage });
  assert.equal(ctrl.getMode(), "town");
  assert.equal(ctrl.selectMode("classic", { id: "u1" }), "classic");
  assert.equal(storage.getItem(`${GROUP_STAGE_PREF_PREFIX}u1`), "classic");

  // Other user defaults to full-screen town without inheriting u1's classic preference
  assert.equal(ctrl.syncUser({ id: "u2" }), "town");
  assert.equal(loadGroupStageMode({ id: "u2" }, storage), "town");
  assert.equal(saveGroupStageMode({ id: "u2" }, "town", storage), true);
  assert.equal(ctrl.syncUser({ id: "u1" }), "classic");
  assert.equal(ctrl.syncGroup({ id: "u1" }), "classic");

  // Street strip collapse preference & pinned NPCs per group
  assert.equal(loadTownStripCollapsed({ id: "u1" }, storage), false);
  assert.equal(saveTownStripCollapsed({ id: "u1" }, true, storage), true);
  assert.equal(loadTownStripCollapsed({ id: "u1" }, storage), true);
  assert.equal(loadTownStripCollapsed({ id: "u2" }, storage), false);

  assert.deepEqual(loadTownPinnedIds({ id: "u1" }, "g1", storage), []);
  assert.equal(saveTownPinnedIds({ id: "u1" }, "g1", ["e1", "e2", "e1"], storage), true);
  assert.deepEqual(loadTownPinnedIds({ id: "u1" }, "g1", storage), ["e1", "e2"]);
  assert.deepEqual(loadTownPinnedIds({ id: "u1" }, "g2", storage), []);
});

test("town-stage-pref officeStyle defaults to '25d', validates 25d|pixel, migrates legacy '3d', and isolates per user", () => {
  const storage = createMemoryStorage();
  assert.equal(DEFAULT_OFFICE_STYLE, "25d");
  assert.deepEqual([...OFFICE_STYLES], ["25d", "pixel"]);
  assert.equal(normalizeOfficeStyle("25d"), "25d");
  assert.equal(normalizeOfficeStyle("pixel"), "pixel");
  assert.equal(normalizeOfficeStyle("3d"), "25d");
  assert.equal(normalizeOfficeStyle("3d", null), null);
  assert.equal(normalizeOfficeStyle("iso"), "25d");
  assert.equal(normalizeOfficeStyle("iso", null), null);

  // Legacy saved "3d" preference transparently migrates to default "25d"
  storage.setItem(`${OFFICE_STYLE_PREF_PREFIX}u_legacy`, "3d");
  assert.equal(loadOfficeStyle({ id: "u_legacy" }, storage), "25d");

  // Anonymous selection flushes cleanly when user logs in
  const anonCtrl = createOfficeStyleController(null, { storage });
  assert.equal(anonCtrl.getStyle(), "25d");
  assert.equal(anonCtrl.selectStyle("pixel"), "pixel");
  assert.equal(anonCtrl.syncUser({ id: "u1" }), "pixel");
  assert.equal(storage.getItem(`${OFFICE_STYLE_PREF_PREFIX}u1`), "pixel");

  // Other user defaults to 25d without inheriting u1's pixel style
  assert.equal(anonCtrl.syncUser({ id: "u2" }), "25d");
  assert.equal(loadOfficeStyle({ id: "u2" }, storage), "25d");
  assert.equal(saveOfficeStyle({ id: "u2" }, "pixel", storage), true);
  assert.equal(loadOfficeStyle({ id: "u2" }, storage), "pixel");
  assert.equal(saveOfficeStyle({ id: "u2" }, "3d", storage), false);
  assert.equal(saveOfficeStyle({ id: "u2" }, "bogus", storage), false);
  assert.equal(anonCtrl.syncGroup({ id: "u2" }), "pixel");
  assert.equal(saveOfficeStyle({ id: "u2" }, "25d", storage), true);
  assert.equal(anonCtrl.syncGroup({ id: "u2" }), "25d");
  assert.equal(anonCtrl.syncUser({ id: "u1" }), "pixel");
});

test("town-ui helpers format modern office labels, floorplan titles, serious-work lock, and trophy sprites", () => {
  assert.equal(getZoneLabel("guild_board"), "玻璃战略室");
  assert.equal(getZoneLabel("tavern"), "意式咖啡吧");
  assert.equal(getZoneLabel("workshop"), "研发工位区");
  assert.equal(getZoneLabel("library"), "星空白板区");
  assert.equal(getZoneLabel("trophy_shelf"), "工作室纪念架");
  assert.equal(getZoneLabel("bedroom"), "温馨卧室");
  assert.equal(getZoneLabel(""), "办公区");
  assert.equal(getZoneLabel("unknown_zone"), "办公区");
  assert.equal(resolveGroupDisplayName({ name: "研发讨论群" }, { groupName: "旧群名" }), "研发讨论群");
  assert.equal(resolveGroupDisplayName(null, { groupName: "产品设计组" }), "产品设计组");
  assert.equal(resolveGroupDisplayName(null, null), "");
  assert.equal(resolveGroupDisplayName({ name: "  运营联调群  " }, null), "运营联调群");
  assert.equal(formatTownEntryLoadingText("研发讨论群"), "正在进入 研发讨论群…");
  assert.equal(formatTownEntryLoadingText(""), "正在进入…");
  assert.equal(formatTownEntryLoadingText(null), "正在进入…");
  assert.equal(getActivityLabel("sit_coffee"), "在咖啡吧品尝手冲");
  assert.equal(getActivityLabel("sleep"), "正在卧室安睡");
  assert.equal(getActivityLabel("nap"), "正在午休小憩");
  assert.equal(REST_STATE_META.sleep.label, "安睡中");
  assert.equal(REST_STATE_META.nap.label, "午休中");
  assert.equal(getRestStateMeta("sleep")?.icon, "🌙");
  assert.equal(getRestStateMeta("none"), null);
  assert.equal(getBedLabel("bed_1"), "1号床");
  assert.equal(getBedLabel("bed_4"), "4号床");
  assert.equal(getBedLabel(null), "");
  assert.equal(formatNpcRestBadge({ restState: "sleep", bedId: "bed_1" }), "🌙 正在卧室安睡（1号床）");
  assert.equal(formatNpcRestBadge({ restState: "nap", bedId: "bed_2" }), "😴 正在午休小憩（2号床）");
  assert.equal(formatNpcRestBadge({ restState: "nap", bedId: null }), "😴 正在休闲区小憩");
  assert.equal(formatNpcRestBadge({ sleeping: true, restState: "sleep", bedId: "bed_1" }), "");
  assert.equal(formatScheduledRestBadge("nap"), "😴 午休时段");
  assert.equal(formatScheduledRestBadge("sleep"), "🌙 夜间休息");
  assert.equal(formatScheduledRestBadge("none"), "");
  assert.equal(getDayPhaseInfo("dusk").label, "黄昏");
  // All 13 dynamic weather IDs must have distinct labels, shorts & icons
  assert.equal(TOWN_WEATHERS.length, 13);
  for (const wid of TOWN_WEATHERS) {
    assert.ok((TOWN_WEATHER_META as Record<string, any>)[wid], `missing TOWN_WEATHER_META entry for ${wid}`);
    const info = getWeatherInfo(wid);
    assert.ok(info.label && info.short && info.icon, `weather ${wid} must define label/short/icon`);
  }
  assert.equal(getWeatherInfo("storm_fog").label, "信号迷雾");
  assert.equal(getWeatherInfo("snow").icon, "❄️");
  assert.equal(getWeatherInfo("sakura_wind").icon, "🌸");
  assert.equal(getWeatherInfo("rainbow_clear").icon, "🌈");
  assert.equal(getWeatherInfo("overcast_mist").label, "薄雾轻岚");
  assert.equal(formatChronicleWeather("partly_cloudy"), "⛅ 多云转晴");
  assert.equal(formatChronicleWeather("今日天气 partly_cloudy 微风"), "今日天气 ⛅ 多云转晴 微风");
  assert.equal(formatChronicleWeather("sparkle_sun"), "✨ 晴空万里");
  assert.equal(getRoleTitle("pixel:barista:amber", "e1"), "咖啡师");
  assert.equal(getRoleTitle("pixel:coder:blue", "e2"), "程序员");
  // Richer LLM banter budget tiers: off=0, eco=20K, standard=48K (default/recommended), vivid=100K
  assert.equal(VIVIDNESS_OPTIONS[0].id, "standard");
  const capById = Object.fromEntries(VIVIDNESS_OPTIONS.map((o) => [o.id, o.cap]));
  assert.deepEqual(capById, { off: 0, eco: 20_000, standard: 48_000, vivid: 100_000 });
  assert.equal(CHRONICLE_KIND_META.side_quest.label, "工作室花絮");
  assert.deepEqual(RESIDENT_MODE_OPTIONS.map((o) => o.id), ["auto", "all", "off"]);
  assert.deepEqual(OFFICE_CAMERA_PRESETS.map((p) => p.id), ["overview", "desks", "strategy", "coffee", "bedroom"]);
  assert.equal(OFFICE_CAMERA_PRESETS.find((p) => p.id === "bedroom")?.label, "卧室");
  assert.equal(getOfficeArchetypeShortLabel("classic"), "经典型");
  assert.equal(getOfficeArchetypeShortLabel("mirrored"), "镜像工坊");
  assert.equal(getOfficeArchetypeShortLabel("atrium"), "中庭双廊");
  assert.equal(getOfficeArchetypeShortLabel("panoramic"), "全景窗台");

  const sampleLayout = generateOfficeLayout("grp-alpha", 0, 4);
  const fpLabel = formatOfficeFloorplanLabel(sampleLayout);
  assert.ok(fpLabel.includes(sampleLayout.theme.label));
  assert.ok(fpLabel.includes(" · "));

  assert.equal(getWeatherInfo("partly_cloudy").short, "多云");

  assert.equal(isSeriousContextText("帮我排查一下生产环境 502 报错堆栈"), true);
  assert.equal(isSeriousContextText("TypeError: stack trace in build"), true);
  assert.equal(isSeriousContextText("刚在晨报看到你在咖啡吧喝拿铁，今天开心吗"), false);

  const atlas = JSON.parse(readFileSync("web/public/town/town-atlas.json", "utf8"));
  const style = trophySpriteStyle(atlas, "all_nighter_lamp", 48);
  assert.ok(style, "all_nighter_lamp sprite rect should resolve from town-atlas.json");
  assert.equal(style.width, "48px");
  assert.equal(style.height, "48px");
  assert.equal(style.imageRendering, "pixelated");
});

test("Decluttered TOWN_MAP layout keeps all 9 zones & slots BFS-reachable with trimmed structures and props", () => {
  const m = TOWN_MAP;
  assert.ok(m.buildings.length <= 9, `expected trimmed landmarks, got ${m.buildings.length}`);
  assert.ok(!m.buildings.some((b) => b.id === "summon_altar"), "summon_altar clutter should be removed");
  assert.ok(!m.buildings.some((b) => b.id === "cottage_sage"), "duplicate cottage_sage should be removed");
  assert.ok(m.props.length <= 24, `expected >50% prop reduction (<=24), got ${m.props.length}`);
  assert.equal(m.buildings.find((b) => b.id === "guild_hall")?.action, "open_territory");
  assert.equal(m.buildings.find((b) => b.id === "library")?.action, "open_star_map");

  const start = 14 * m.cols + 19;
  const seen = new Set<number>([start]);
  const queue = [start];
  while (queue.length) {
    const cur = queue.shift()!;
    const cx = cur % m.cols;
    const cy = (cur / m.cols) | 0;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || nx >= m.cols || ny < 0 || ny >= m.rows) continue;
      const ni = ny * m.cols + nx;
      if (m.collision[ni] === 0 && !seen.has(ni)) {
        seen.add(ni);
        queue.push(ni);
      }
    }
  }
  for (const z of TOWN_ZONES) {
    assert.ok(m.zones[z], `zone ${z} must exist`);
    assert.ok(m.zones[z].slotIds.length > 0, `zone ${z} must have walkable slots`);
  }
  for (const [id, slot] of Object.entries(m.slots)) {
    const i = slot.ty * m.cols + slot.tx;
    assert.equal(m.collision[i], 0, `slot ${id} must be walkable`);
    assert.ok(seen.has(i), `slot ${id} must be BFS-reachable from plaza`);
  }
  for (const b of m.buildings) {
    const i = b.doorTile.ty * m.cols + b.doorTile.tx;
    assert.ok(seen.has(i), `building ${b.id} doorTile must be BFS-reachable`);
  }
  for (const r of m.residentAnchors) {
    const i = r.ty * m.cols + r.tx;
    assert.ok(seen.has(i), `resident ${r.residentId} home must be BFS-reachable`);
  }
});

test("Unified 2-Engine Office Vue 3.6 Vapor components, lazy imports, layoutSeed, and modern glass contracts", () => {
  const components = [
    "web/src/GroupPixelTown.vue",
    "web/src/TownMapModal.vue",
    "web/src/TownNpcDrawer.vue",
    "web/src/TownBoardModal.vue",
    "web/src/TownTavernModal.vue",
    "web/src/TownChronicleModal.vue",
    "web/src/TownTrophyModal.vue",
    "web/src/TownStreetStrip.vue",
  ];
  const legacyCopyRx = /星辉酒馆|织星镇|佣兵|公会公告板|悬赏|金单|镇长|镇史|镇邮差|酒馆老板|看板娘|史莱姆|冒险|奇遇|圆桌话题|圆桌|飞艇|酒馆|信使/;
  for (const path of [...components, "web/src/town-ui.js", "web/src/GroupChat.vue"]) {
    const src = readFileSync(path, "utf8");
    assert.doesNotMatch(src, legacyCopyRx, `${path} must contain 100% modern office copy (zero legacy medieval/village/side-quest/roundtable words)`);
  }
  for (const path of components) {
    const src = readFileSync(path, "utf8");
    assert.match(src, /^<script setup vapor>/m, `${path} must use Vue 3.6 Vapor <script setup vapor>`);
    assert.match(src, /data-town-theme/, `${path} must bind reactive data-town-theme for dark mode`);
    assert.doesNotMatch(src, /:global\(:root\[data-theme="ink-dark"\]\)/, `${path} must not use broken Vue 3.6 :global(:root[data-theme]) selector`);
    assert.doesNotMatch(src, /border:\s*[23]px\s+solid\s+#2a1d28/i, `${path} must not retain retro thick cartoon #2a1d28 borders`);
    assert.doesNotMatch(src, /box-shadow:[^;]*0\s+(?:3|4|6|10|12)px\s+0\s+#(?:2a1d28|78472b|c78f52|d9c2a0)/i, `${path} must not retain flat retro cartoon shadows`);
    // Compositor perf: no heavy backdrop-filter blur (>= 18px) on modals/overlays
    assert.doesNotMatch(src, /backdrop-filter:\s*blur\((?:1[89]|[2-9]\d)px\)/, `${path} must keep backdrop-filter blur modest (<= 16px)`);
  }

  const pixelTown = readFileSync("web/src/GroupPixelTown.vue", "utf8");
  // Unified 2-engine lazy dynamic imports (3D WebGL engine completely removed)
  assert.doesNotMatch(pixelTown, /office-engine-3d/, "must not reference removed 3D WebGL engine");
  assert.doesNotMatch(pixelTown, /isWebGLAvailable|stageHost3d|view3dLocked/, "must not retain 3D host or WebGL fallback state");
  assert.match(pixelTown, /await import\("\.\/office-engine-25d\.js"\)/, "must lazy-load 2.5D vector engine");
  assert.match(pixelTown, /await import\("\.\/office-engine-pixel\.js"\)/, "must lazy-load flat pixel engine");
  assert.doesNotMatch(pixelTown, /createTownEngine\(/, "old medieval town-engine.js must be replaced");
  // Dedicated 2.5D/pixel canvas + monotonic async mount token
  assert.match(pixelTown, /ref="stageCanvas"/, "must mount 2.5D and pixel engines on dedicated canvas");
  assert.match(pixelTown, /const token = \+\+mountToken;/, "must cancel stale async engine mounts via monotonic token");
  // Immutable deterministic per-group layout (seed locked to 0, zero reroll button!)
  assert.match(pixelTown, /generateOfficeLayout\([^)]*,\s*0,/, "must lock generateOfficeLayout seed to 0");
  assert.doesNotMatch(pixelTown, /randomizeLayout/, "must not expose layout reroll PATCH");
  assert.doesNotMatch(pixelTown, /🎲/, "must not show clickable dice layout reroll button");
  assert.doesNotMatch(pixelTown, /floorplan-pill/, "must remove clickable floorplan reroll pill");
  assert.match(pixelTown, /engine\.setLayout\(/, "must call engine.setLayout on group/member change");
  assert.match(pixelTown, /flyToPreset\(/, "must wire camera preset pills to engine.flyToPreset");
  // Pre-focus camera save & smooth restore on drawer close (including empty canvas click!)
  assert.match(pixelTown, /let preFocusCamera = null;/, "preFocusCamera must be plain non-reactive variable");
  assert.match(pixelTown, /const wasClosed = !selectedNpcId\.value;/, "must keep original preFocusCamera when switching NPC A -> B");
  assert.match(pixelTown, /preFocusCamera = engine\.getCamera\(\)/, "must snapshot camera before flyToNpc");
  assert.match(pixelTown, /engine\?\.restoreCamera\?\.\(cam\)/, "must restore preFocusCamera when closing drawer");
  assert.match(pixelTown, /onSelectEmpty\(\)/, "must close drawer & restore camera on empty canvas click");
  // Real-world wall clock sync
  assert.match(pixelTown, /computeTownClock\(Date\.now\(\)\)/, "must sync live clock directly from computeTownClock(Date.now())");
  // Pause engine when ANY full modal or TaskDetail opens
  assert.match(pixelTown, /anyModalOpen = computed\(\(\) => Boolean\(activeModal\.value\) \|\| Boolean\(props\.taskDetailOpen\)\)/);
  assert.match(pixelTown, /\[(?:\(\) => props\.active),\s*anyModalOpen\]/, "must pause background engine during all full modals");
  // No side-quest badge dots; clean group chat log micro-chip
  assert.doesNotMatch(pixelTown, /awaitingSideQuestCount/, "must remove side-quest badge counter");
  assert.doesNotMatch(pixelTown, /micro-dot/, "must remove side-quest badge dot");
  assert.match(pixelTown, /群聊记录/, "bottom micro-chip must label coffee bar as 群聊记录");
  // Async modals & zone callbacks
  assert.match(pixelTown, /defineVaporAsyncComponent\(\(\) => import\("\.\/TownMapModal\.vue"\)\)/);
  assert.match(pixelTown, /defineVaporAsyncComponent\(\(\) => import\("\.\/TownNpcDrawer\.vue"\)\)/);
  assert.match(pixelTown, /defineVaporAsyncComponent\(\(\) => import\("\.\/TownBoardModal\.vue"\)\)/);
  assert.match(pixelTown, /defineVaporAsyncComponent\(\(\) => import\("\.\/TownTavernModal\.vue"\)\)/);
  assert.match(pixelTown, /defineVaporAsyncComponent\(\(\) => import\("\.\/TownChronicleModal\.vue"\)\)/);
  assert.match(pixelTown, /defineVaporAsyncComponent\(\(\) => import\("\.\/TownTrophyModal\.vue"\)\)/);
  assert.match(pixelTown, /\/town\/snapshot/);
  assert.match(pixelTown, /\/town\/viewport/);
  assert.match(pixelTown, /\/town\/board-post/);
  assert.match(pixelTown, /\/town\/settings/);
  assert.match(pixelTown, /case "territory_map":/);
  assert.match(pixelTown, /case "star_map":/);
  assert.match(pixelTown, /case "tavern":/);
  assert.match(pixelTown, /case "board":/);
  assert.match(pixelTown, /case "desks":/);
  assert.match(pixelTown, /case "trophies":/);
  assert.match(pixelTown, /case "bedroom":/);
  assert.match(pixelTown, /\/town\/wake-all/, "must wire wake-all resting endpoint");
  assert.match(pixelTown, /\/town\/npcs\/\$\{encodeURIComponent\(empId\)\}\/wake/, "must wire single-NPC wake endpoint");
  assert.match(pixelTown, /v-if="restingCount > 0 && !readonly"/, "wake-all pill must only show when scheduled resting > 0 and non-readonly");
  assert.match(pixelTown, /@wake-npc="handleWakeNpc"/, "must handle @wake-npc from TownNpcDrawer");
  assert.match(pixelTown, /intent\.bedId !== undefined/, "npc_intent handler must honor bedId: null to free beds");
  assert.match(pixelTown, /openTownMap\("territory"\)/);
  assert.match(pixelTown, /openTownMap\("star"\)/);
  assert.match(pixelTown, /v-if="urgentItems\.length > 0"/, "red urgent button must only render when real urgent tasks > 0");
  assert.match(pixelTown, /quick-dispatch-bar/, "must render bottom-center Quick-Dispatch Bar");
  assert.match(pixelTown, /切换传统分栏视图/, "legacy split view escape hatch must be tucked inside settings popover");
  assert.doesNotMatch(pixelTown, /dock-shell/, "redundant bottom-left Citizen Dock must be removed");
  assert.doesNotMatch(pixelTown, /zoom-rack/, "permanent floating zoom box must be removed");
  assert.doesNotMatch(pixelTown, /classic-btn/, "top-bar Classic Chat clutter button must be removed");
  assert.match(pixelTown, /playEncounterScript/);
  assert.match(pixelTown, /triggerBoardReactions/);
  assert.match(pixelTown, /triggerFireworks/);
  assert.match(pixelTown, /triggerConfetti/);

  // Classic Street Strip renders shared office layout (immutable seed=0) & real-world clock via Pixel or 2.5D
  const streetStrip = readFileSync("web/src/TownStreetStrip.vue", "utf8");
  assert.match(streetStrip, /generateOfficeLayout\([^)]*,\s*0,/);
  assert.match(streetStrip, /computeTownClock\(Date\.now\(\)\)/);
  assert.match(streetStrip, /import\("\.\/office-engine-pixel\.js"\)/);
  assert.match(streetStrip, /import\("\.\/office-engine-25d\.js"\)/);
  assert.doesNotMatch(streetStrip, /office-engine-3d/, "TownStreetStrip must stay lightweight without WebGL");
  assert.match(streetStrip, /stripMode:\s*true/);
  assert.doesNotMatch(streetStrip, /ev\.data\.layoutSeed/, "TownStreetStrip must keep layout immutable (seed=0)");

  const mapModal = readFileSync("web/src/TownMapModal.vue", "utf8");
  assert.match(mapModal, /defineVaporAsyncComponent\(\(\) => import\("\.\/GroupTerritoryMap\.vue"\)\)/);
  assert.match(mapModal, /defineVaporAsyncComponent\(\(\) => import\("\.\/GroupStarMap\.vue"\)\)/);
  assert.match(mapModal, /starComp\?\.pause\?\.\(\)/, "TownMapModal must pause hidden Star Map");
  assert.match(mapModal, /territoryComp\?\.pause\?\.\(\)/, "TownMapModal must pause hidden Territory Map");
  assert.match(mapModal, /玻璃战略室 · 疆域图/);
  assert.match(mapModal, /磨砂白板 · 群星星图/);
  assert.match(mapModal, /map-loading-veil/, "TownMapModal must show loading veil while async maps mount");
  assert.match(mapModal, /:deep\(\.hud-actions\)/, "TownMapModal must hide duplicate inner territory toolbar controls");
  assert.match(mapModal, /:deep\(\.star-hud-actions\)/, "TownMapModal must hide duplicate inner star map toolbar controls");
  assert.match(mapModal, /@select-task=/);
  assert.match(mapModal, /@select-bot=/);

  for (const ep of ["web/src/office-engine-25d.js", "web/src/office-engine-pixel.js"]) {
    const esrc = readFileSync(ep, "utf8");
    assert.match(esrc, /restoreCamera\s*\(/, `${ep} must expose restoreCamera`);
    assert.match(esrc, /onSelectEmpty\?\.\(\)/, `${ep} must emit onSelectEmpty on empty floor click`);
  }

  // Requirement #1: strictly 3 tabs (对话 | 委托 | 手记与关系), NO private EmployeeChat or memory/settings/capabilities; chat always posts to group with @mention!
  const drawer = readFileSync("web/src/TownNpcDrawer.vue", "utf8");
  assert.doesNotMatch(drawer, /EmployeeChat/, "TownNpcDrawer must NOT mount private EmployeeChat inside group chat");
  assert.doesNotMatch(drawer, /\/employees\/[^/]+\/messages/, "TownNpcDrawer must never send to private employee DM endpoint");
  assert.match(drawer, /\/groups\/\$\{encodeURIComponent\([^)]+\)\}\/messages/, "TownNpcDrawer must read and send via group messages API");
  assert.match(drawer, /commandTextForBot\(/, "TownNpcDrawer must auto-@ the colleague when sending in group chat");
  assert.doesNotMatch(drawer, /EmployeeMemories/, "TownNpcDrawer must NOT include EmployeeMemories inside group chat");
  assert.doesNotMatch(drawer, /EmployeeCapabilities/, "TownNpcDrawer must NOT include EmployeeCapabilities inside group chat");
  assert.doesNotMatch(drawer, /EmployeeSettings/, "TownNpcDrawer must NOT include EmployeeSettings inside group chat");
  assert.doesNotMatch(drawer, /open-employee/, "TownNpcDrawer must remove header button opening employee settings/memory");
  assert.match(drawer, /label:\s*"对话"/);
  assert.match(drawer, /label:\s*"委托"/);
  assert.match(drawer, /label:\s*"手记与关系"/);
  assert.match(drawer, /近期生活：\{\{\s*activeLifeBeat\s*\}\}/, "TownNpcDrawer 手记与关系 must render active personal life beat");
  assert.match(drawer, /\/town\/npcs\/\$\{encodeURIComponent\(id\)\}\/dossier/);
  assert.doesNotMatch(drawer, /\baffinity\b/, "TownNpcDrawer must never expose raw numeric affinity");
  assert.match(drawer, /"wake-npc"/, "TownNpcDrawer must emit wake-npc");
  assert.match(drawer, /叫醒干活/, "TownNpcDrawer must render primary scheduled-rest wake button");
  assert.match(drawer, /叫醒喝杯咖啡/, "TownNpcDrawer must render secondary coffee wake button");
  assert.match(drawer, /formatNpcRestBadge/, "TownNpcDrawer must format bed/overflow rest badge");
  assert.match(drawer, /!props\.readonly && !isSleeping\.value && isScheduledResting\.value/, "wake actions must stay hidden for readonly and manual hibernation");

  // Requirement #3: Board has NO side quests; Tavern is pure group chat log; Trophy removes side-quest filter pill
  const boardModal = readFileSync("web/src/TownBoardModal.vue", "utf8");
  assert.match(boardModal, /真实任务看板/);
  assert.doesNotMatch(boardModal, /side-quests|SIDE_QUEST_PRESETS|dilemma|awaiting_choice/, "TownBoardModal must remove all B-track side-quest UI");

  const tavernModal = readFileSync("web/src/TownTavernModal.vue", "utf8");
  assert.match(tavernModal, /茶水间 · 群聊记录/);
  assert.doesNotMatch(tavernModal, /tavern-topic|TAVERN_TOPIC_CHIPS|随机抽卡|roundtable/, "TownTavernModal must remove all roundtable topic UI");

  const trophyModal = readFileSync("web/src/TownTrophyModal.vue", "utf8");
  assert.doesNotMatch(trophyModal, /filterSource\s*=\s*['"]side_quest['"]/, "TownTrophyModal must remove side-quest filter pill");
  assert.match(trophyModal, /source === "side_quest".*团队纪念/, "TownTrophyModal must gracefully render legacy side_quest trophies");

  const appVue = readFileSync("web/src/App.vue", "utf8");
  for (const evType of [
    "town_snapshot",
    "npc_intent",
    "npc_bubble",
    "npc_encounter_script",
    "board_reactions",
    "town_event",
    "town_chronicle",
    "town_side_quest",
    "town_trophy",
  ]) {
    assert.ok(appVue.includes(`"${evType}"`), `App.vue must forward town SSE event ${evType}`);
  }
  assert.match(appVue, /:town-event="townEvent"/);
  assert.match(appVue, /@town-subscribe="setTownSubscribe"/);

  const groupChat = readFileSync("web/src/GroupChat.vue", "utf8");
  assert.match(groupChat, /defineVaporAsyncComponent\(\(\) => import\("\.\/GroupPixelTown\.vue"\)\)/);
  assert.match(groupChat, /defineVaporAsyncComponent\(\(\) => import\("\.\/TownStreetStrip\.vue"\)\)/);
  assert.match(groupChat, /createOfficeStyleController/);
  assert.match(groupChat, /:office-style="officeStyle"/);
  assert.match(groupChat, /:task-detail-open="Boolean\(townTaskKey\)"/);
  assert.match(groupChat, /event\.altKey[\s\S]{0,100}=== "w"/);
  assert.match(groupChat, /emit\("town-subscribe"/);

  const viteConfig = readFileSync("web/vite.config.js", "utf8");
  assert.doesNotMatch(viteConfig, /office-3d/);
  assert.match(viteConfig, /return "pixel-town";/);
});

test("Bottom dock unread bot shortcuts & TownChronicleModal event contracts", () => {
  const groupChat = readFileSync("web/src/GroupChat.vue", "utf8");
  assert.match(groupChat, /:my-employees="myEmployees"/, "GroupChat must forward live reactive myEmployees to GroupPixelTown");
  assert.match(groupChat, /@open-employee="openGroupMemberChat\(\$event\)"/, "GroupChat must keep group-member chat in-group");
  assert.match(groupChat, /@open-private-employee="emit\('open-employee', \$event\)"/, "GroupChat must forward 1v1 unread bot shortcut to private employee chat");

  const pixelTown = readFileSync("web/src/GroupPixelTown.vue", "utf8");
  assert.match(pixelTown, /import EmployeeAvatar from "\.\/EmployeeAvatar\.vue";/, "GroupPixelTown must reuse EmployeeAvatar");
  assert.match(pixelTown, /myEmployees:\s*\{\s*type:\s*Array/, "GroupPixelTown must declare myEmployees prop");
  assert.match(pixelTown, /const unreadChatBots = computed\(/, "must compute live unreadChatBots from owned roster");
  assert.match(pixelTown, /count > 99 \? "99\+" : String\(count\)/, "unread badge must cap at 99+");
  assert.match(pixelTown, /!e\?\.id \|\| !e\.mine/, "unreadChatBots must restrict to viewer-owned employees");
  assert.match(pixelTown, /function openUnreadEmployee\(employeeId\)[\s\S]*?emit\("open-private-employee", employeeId\)/, "unread 1v1 bot chips must open the owned bot's 1v1 private chat");
  assert.match(pixelTown, /function onChronicleOpenChat\(payload\)[\s\S]*?if \(currentGroupEmployeeIds\.value\.has\(employeeId\)\)[\s\S]*?openNpcDrawer\(employeeId/, "Moments colleague chat must open in-group @-chat drawer for current group members");
  assert.match(pixelTown, /:class="\{\s*'has-unread':\s*unreadChatBots\.length > 0\s*\}"/, "bottom dock must toggle .has-unread when unread bots exist");
  assert.match(pixelTown, /\.hud-bc\.has-unread\s*\{[\s\S]*?width:\s*min\(820px/, "bottom dock must smoothly widen to 820px when unread bots exist");
  assert.match(pixelTown, /class="dock-divider"/, "desktop dock must separate static pills and unread bot chips with a divider");
  assert.match(pixelTown, /class="unread-bot-strip"[\s\S]*?v-for="bot in unreadChatBots"/, "must render scrollable unread bot shortcut strip");
  assert.match(pixelTown, /overflow-x:\s*auto;/, "unread bot strip must horizontally scroll instead of stacking tall rows");
  assert.match(pixelTown, /@open-task="onChronicleOpenTask"/, "TownChronicleModal must wire @open-task");
  assert.match(pixelTown, /@open-chat="onChronicleOpenChat"/, "TownChronicleModal must wire @open-chat");
  assert.match(pixelTown, /@focus-npc="onChronicleFocusNpc"/, "TownChronicleModal must wire @focus-npc");
  assert.doesNotMatch(pixelTown, /micro-dot/, "must never reintroduce forbidden micro-dot class");
});

test("TownChronicleModal Moments feed UI, recent-only filters, legacy fallback, emits, and theme/mobile contracts", () => {
  const chronicle = readFileSync("web/src/TownChronicleModal.vue", "utf8");
  assert.match(chronicle, /^<script setup vapor>/m, "must use Vue 3.6 Vapor");
  assert.match(chronicle, /import EmployeeAvatar from "\.\/EmployeeAvatar\.vue";/, "must render member avatars with EmployeeAvatar");
  // Emits aligned with GroupPixelTown host contract
  for (const ev of ["close", "open-task", "open-chat", "focus-npc", "marked-read"]) {
    assert.match(chronicle, new RegExp(`["']${ev}["']`), `TownChronicleModal must declare/emit ${ev}`);
  }
  // Consumes locked TownChroniclesResponse + defensive bare-array legacy fallback
  assert.match(chronicle, /\/town\/chronicles\?/, "must fetch GET /town/chronicles with query params");
  assert.match(chronicle, /params\.set\("markRead",\s*"1"\)/, "must pass viewer-safe markRead=1");
  assert.match(chronicle, /params\.set\("days",\s*String\(meta\.days\)\)/, "must forward lookback days query param");
  assert.match(chronicle, /params\.set\("employeeId",\s*selectedEmployeeId\.value\)/, "must forward employeeId query param");
  assert.match(chronicle, /Array\.isArray\(res\)/, "must retain defensive bare-array legacy fallback");
  assert.match(chronicle, /res\.moments/, "must read response moments");
  assert.match(chronicle, /res\.memberSummaries/, "must read response memberSummaries");
  assert.match(chronicle, /res\.stats/, "must read response stats");
  // Required recent-only Moments UX surfaces & labels (archive/往期 UI removed)
  assert.match(chronicle, /晨报 · 团队朋友圈/, "header badge must identify Moments morning brief");
  assert.match(chronicle, /今日完成/, "header must display completedToday stat");
  assert.match(chronicle, /进行中/, "header must display runningCount stat");
  assert.match(chronicle, /待关注/, "header must display attentionCount stat");
  assert.doesNotMatch(chronicle, /往期简报/, "must not show 往期简报 archive tab or view");
  assert.doesNotMatch(chronicle, /editorial-callout/, "must not show archive editorial callout");
  assert.doesNotMatch(chronicle, /近14天|近7天/, "must only expose compact recent lookback windows");
  assert.match(chronicle, /全部动态/, "must offer 全部动态 filter");
  assert.match(chronicle, /仅看任务/, "must offer 仅看任务 toggle");
  assert.match(chronicle, /今天/, "must offer 今天 lookback option");
  assert.match(chronicle, /近3天/, "must offer 近3天 recent lookback option");
  assert.match(chronicle, /每个人做了什么/, "must include collapsible per-person glance in 全部 mode");
  assert.match(chronicle, /class="member-focus-card"/, "must show focused member summary card when filtered");
  assert.match(chronicle, /moment-task-card is-clickable/, "openable tasks must render interactive task card button");
  assert.match(chronicle, /moment-task-card is-readonly/, "non-openable tasks must render muted non-interactive task card");
  assert.match(chronicle, /scheduleTemplateId && moment\.task\.runSeq != null/, "recurring runs must display subtle #runSeq badge");
  assert.match(chronicle, /个产物/, "task card must render artifactCount badge when present");
  assert.match(chronicle, /class="moment-social"/, "must render Moments likes & comments callout box");
  assert.match(chronicle, /class="social-divider"/, "must render hairline divider when both likes and comments exist");
  assert.match(chronicle, /查看全部/, "filtered empty state must include reset action");
  // Theme, mobile, and naming safety
  assert.match(chronicle, /\[data-town-theme="dark"\]/, "must style dark glass theme via data-town-theme");
  assert.match(chronicle, /@media\s*\(max-width:\s*640px\)/, "must include narrow/mobile 390px responsive styles");
  assert.doesNotMatch(chronicle, /micro-dot/, "must never use forbidden micro-dot class");
});

test("Real group name propagation on frame 0 with zero hardcoded '织星工作室' fallbacks", () => {
  const townFiles = [
    "web/src/GroupPixelTown.vue",
    "web/src/TownStreetStrip.vue",
    "web/src/TownChronicleModal.vue",
    "web/src/TownNpcDrawer.vue",
    "web/src/TownTavernModal.vue",
    "web/src/TownMapModal.vue",
    "web/src/TownBoardModal.vue",
    "web/src/TownTrophyModal.vue",
    "web/src/GroupChat.vue",
    "web/src/town-ui.js",
    "web/src/office-engine-25d.js",
    "web/src/office-engine-pixel.js",
  ];
  for (const file of townFiles) {
    const src = readFileSync(file, "utf8");
    assert.doesNotMatch(src, /织星工作室/, `${file} must never hardcode or fall back to '织星工作室'`);
  }

  const appVue = readFileSync("web/src/App.vue", "utf8");
  assert.match(appVue, /selectedGroupSummary = computed\(/, "App.vue must derive selectedGroupSummary from loaded groups");
  assert.match(appVue, /:group-summary="selectedGroupSummary"/, "App.vue must pass selectedGroupSummary to GroupChat on frame 0");
  assert.match(appVue, /@created="groupCreated"/, "App.vue must seed newly created group into groups list immediately");

  const groupChat = readFileSync("web/src/GroupChat.vue", "utf8");
  assert.match(groupChat, /groupSummary:\s*Object/, "GroupChat must accept groupSummary prop");
  assert.match(groupChat, /displayGroup = computed\(\(\) => group\.value \|\| matchedGroupSummary\.value\)/, "GroupChat must seed displayGroup from matched groupSummary before GET /groups/:id resolves");
  assert.match(groupChat, /:group="displayGroup"/, "GroupChat must pass displayGroup to GroupPixelTown");
  assert.match(groupChat, /:group-name="groupDisplayName"/, "GroupChat must pass real groupDisplayName to TownStreetStrip");

  const pixelTown = readFileSync("web/src/GroupPixelTown.vue", "utf8");
  assert.match(pixelTown, /const groupName = computed\(\(\) => resolveGroupDisplayName\(props\.group, snapshot\.value\)\);/, "GroupPixelTown must compute groupName via resolveGroupDisplayName without studio fallback");
  assert.match(pixelTown, /const entryLoadingText = computed\(\(\) => formatTownEntryLoadingText\(groupName\.value\)\);/, "GroupPixelTown must format loading pill with exact groupName or generic loading copy");
  assert.match(pixelTown, /:aria-label="groupName \? `\$\{groupName\} 多视角实时空间` : '多视角实时空间'"/, "GroupPixelTown aria-label must reflect real groupName");
  assert.match(pixelTown, /groupName:\s*groupName\.value/, "GroupPixelTown must pass groupName to office engine on mount");
  assert.match(pixelTown, /engine\?\.setGroupName\?\.\(nextName\)/, "GroupPixelTown must sync live groupName changes to active office engine");
  assert.match(pixelTown, /<TownNpcDrawer[\s\S]*?:group-name="groupName"/, "GroupPixelTown must pass groupName to TownNpcDrawer");
  assert.match(pixelTown, /<TownChronicleModal[\s\S]*?:group-name="groupName"/, "GroupPixelTown must pass groupName to TownChronicleModal");
  assert.match(pixelTown, /<TownTavernModal[\s\S]*?:group-name="groupName"/, "GroupPixelTown must pass groupName to TownTavernModal");

  const streetStrip = readFileSync("web/src/TownStreetStrip.vue", "utf8");
  assert.match(streetStrip, /groupName:\s*\{\s*type:\s*String/, "TownStreetStrip must accept groupName prop");
  assert.doesNotMatch(streetStrip, /<span class="strip-badge">✦ 工作室<\/span>/, "TownStreetStrip must render real group name instead of hardcoded '✦ 工作室'");
  assert.match(streetStrip, /✦ \{\{ displayGroupName \|\| "空间" \}\}/, "TownStreetStrip badge must display real group name");

  const chronicle = readFileSync("web/src/TownChronicleModal.vue", "utf8");
  assert.match(chronicle, /<h1>\{\{\s*groupName\s*\}\}<\/h1>/, "TownChronicleModal heading must display groupName directly");

  const drawer = readFileSync("web/src/TownNpcDrawer.vue", "utf8");
  assert.match(drawer, /groupName:\s*\{\s*type:\s*String/, "TownNpcDrawer must accept groupName prop");
  assert.match(drawer, /props\.groupName \|\| props\.group\?\.name \|\| "办公区"/, "TownNpcDrawer activeZoneLabel must fall back to groupName or '办公区'");

  for (const ep of ["web/src/office-engine-25d.js", "web/src/office-engine-pixel.js"]) {
    const esrc = readFileSync(ep, "utf8");
    assert.doesNotMatch(esrc, /groupName:\s*"(?:现代工作室|织星工作室|工作室)"/, `${ep} must not hardcode studio fallback in townState.groupName`);
    assert.match(esrc, /setGroupName\s*\(/, `${ep} must expose setGroupName(name)`);
  }
});

test("Opening TaskDetail from Town modals preserves underlying modal, shows explicit back button, and isolates Escape", () => {
  const pixelTown = readFileSync("web/src/GroupPixelTown.vue", "utf8");
  // Must NOT clear activeModal when opening a task from Board, Tavern, Chronicle, or Trophy modals
  assert.doesNotMatch(pixelTown, /@open-task="activeModal = '';/, "Town modals must stay mounted behind TaskDetail so closing returns directly");
  const chronicleOpenTaskMatch = pixelTown.match(/function onChronicleOpenTask\([^)]*\)\s*\{[\s\S]*?\r?\n\}/);
  assert.ok(chronicleOpenTaskMatch, "onChronicleOpenTask must exist");
  assert.doesNotMatch(chronicleOpenTaskMatch[0], /activeModal\.value\s*=\s*""/, "onChronicleOpenTask must keep TownChronicleModal mounted underneath");
  assert.match(pixelTown, /<TownBoardModal[\s\S]*?returnLabel:\s*'返回任务看板'/, "TownBoardModal must pass 返回任务看板 returnLabel");
  assert.match(pixelTown, /<TownTavernModal[\s\S]*?returnLabel:\s*'返回群聊记录'/, "TownTavernModal must pass 返回群聊记录 returnLabel");
  assert.match(pixelTown, /<TownTrophyModal[\s\S]*?returnLabel:\s*'返回荣誉架'/, "TownTrophyModal must pass 返回荣誉架 returnLabel");
  assert.match(chronicleOpenTaskMatch[0], /returnLabel:\s*"返回晨报"/, "TownChronicleModal must pass 返回晨报 returnLabel");
  // Underlying overlays must hide via v-show="!taskDetailOpen" while mounted so there is never a stacked modal or double backdrop blur
  assert.match(pixelTown, /<div v-show="!taskDetailOpen" class="town-overlays-layer">/, "GroupPixelTown must hide underlying overlays while TaskDetail is open");
  assert.match(pixelTown, /\.town-overlays-layer\s*\{\s*display:\s*contents;\s*\}/, "town-overlays-layer must stay layout-transparent when visible");
  assert.match(pixelTown, /<TownMapModal[\s\S]*?:suspended="taskDetailOpen"/, "TownMapModal must suspend hidden maps while TaskDetail is open");

  const mapModal = readFileSync("web/src/TownMapModal.vue", "utf8");
  assert.match(mapModal, /suspended:\s*\{\s*type:\s*Boolean/, "TownMapModal must accept suspended prop");
  assert.match(mapModal, /if \(suspended\)\s*\{\s*territoryComp\?\.pause\?\.\(\);\s*starComp\?\.pause\?\.\(\);/, "TownMapModal must pause both maps while suspended");

  const groupChat = readFileSync("web/src/GroupChat.vue", "utf8");
  assert.match(groupChat, /class="town-task-backdrop"\s+:data-town-theme=/, "town-task-backdrop must bind reactive dark theme");
  assert.match(groupChat, /class="sm ghost town-task-back-btn"/, "TaskDetail header must render explicit return button when returnLabel is set");
  assert.match(groupChat, /v-if="townTaskKey\.returnLabel"/, "back button must render conditionally from townTaskKey.returnLabel");
  assert.match(groupChat, /preserveReturn:\s*true/, "navigating within task chain or redispatch must preserve returnLabel");
  assert.match(groupChat, /event\.stopImmediatePropagation\(\)/, "Escape closing TaskDetail must not bubble to sibling window listeners");

  for (const modalPath of [
    "web/src/TownBoardModal.vue",
    "web/src/TownTavernModal.vue",
    "web/src/TownChronicleModal.vue",
    "web/src/TownTrophyModal.vue",
    "web/src/TownMapModal.vue",
    "web/src/TownNpcDrawer.vue",
  ]) {
    const src = readFileSync(modalPath, "utf8");
    assert.match(src, /\.town-task-backdrop/, `${modalPath} Escape handler must yield when TaskDetail overlay is open`);
  }
});

test("Classic mode keeps office thumbnail strip in chat column and adds traditional task panel toggle", () => {
  const groupChat = readFileSync("web/src/GroupChat.vue", "utf8");
  assert.match(
    groupChat,
    /@click="toggleTaskPanel"><Icon name="tasks" :size="15" \/><span class="hide-mobile">任务面板<\/span><\/button>/,
    "GroupChat classic header must expose traditional 任务面板 button alongside 疆域图 & 星空图",
  );
  // TownStreetStrip stays inside .group-chat (classic left chat column) without .classic-right-pane wrapper
  const chatSectionMatch = groupChat.match(/<section[\s\S]*?class="group-chat"[\s\S]*?<\/section>/);
  assert.ok(chatSectionMatch, "GroupChat must render .group-chat section");
  assert.match(chatSectionMatch[0], /<TownStreetStrip/, "TownStreetStrip must stay inside .group-chat");
  assert.doesNotMatch(groupChat, /classic-right-pane/, "GroupChat must not wrap right pane in .classic-right-pane");

  const groupWork = readFileSync("web/src/GroupWork.vue", "utf8");
  assert.match(groupWork, /import GroupTaskListPanel from "\.\/GroupTaskListPanel\.vue";/);
  assert.match(groupWork, /<GroupTaskListPanel[\s\S]*?v-if="!selectedKey && mapKind === 'list'"/);
  assert.doesNotMatch(groupWork, /\.group-work\.list-mode\s*\{[^}]*width:/, "Task list must use the same panel width as task detail");
});

test("Town viewport reporting enforces request timeout, single guarded network retry, and timer cleanup", () => {
  for (const path of ["web/src/GroupPixelTown.vue", "web/src/TownStreetStrip.vue"]) {
    const src = readFileSync(path, "utf8");
    assert.match(src, /const VIEWPORT_REQUEST_TIMEOUT_MS = 12_000;/, `${path} must define 12s viewport request timeout`);
    assert.match(src, /\{\s*timeout:\s*VIEWPORT_REQUEST_TIMEOUT_MS\s*\}/, `${path} must pass timeout option to /town/viewport POST`);
    assert.match(src, /err\?\.network && !err\?\.aborted/, `${path} must retry only on transient network errors`);
    assert.match(src, /isRetry:\s*true/, `${path} must cap viewport retry to a single retry`);
    assert.match(src, /onBeforeUnmount\(\(\) => \{[\s\S]*?clearViewportRetry\(\)/, `${path} must clear pending viewport retry timer on unmount`);
  }
});

test("Client SWR town snapshot LRU cache (hit/update/patch/eviction) and duplicate-fetch suppression", () => {
  assert.equal(TOWN_SNAPSHOT_CACHE_MAX, 24);
  const cache = createTownSnapshotCache(3);

  // Ignores empty keys and non-object values cleanly
  assert.equal(cache.get(""), null);
  assert.equal(cache.set("", { groupId: "g1" }), null);
  assert.equal(cache.set("g1", null as any), null);
  assert.equal(cache.size, 0);

  // Fill to capacity (3), touch g1 so g2 becomes LRU oldest, then insert g4 -> evicts g2!
  const snap1 = { groupId: "g1", npcs: [{ employeeId: "e1", sleeping: false }], town: { weather: "sun" } };
  const snap2 = { groupId: "g2", npcs: [{ employeeId: "e2", sleeping: false }], town: { weather: "rain" } };
  const snap3 = { groupId: "g3", npcs: [{ employeeId: "e3", sleeping: false }], town: { weather: "snow" } };
  const snap4 = { groupId: "g4", npcs: [{ employeeId: "e4", sleeping: false }], town: { weather: "breeze" } };

  cache.set("g1", snap1);
  cache.set("g2", snap2);
  cache.set("g3", snap3);
  assert.equal(cache.size, 3);
  assert.deepEqual(cache.keys(), ["g1", "g2", "g3"]);

  // Reading g1 refreshes its LRU recency
  assert.equal(cache.get("g1"), snap1);
  assert.deepEqual(cache.keys(), ["g2", "g3", "g1"]);

  // Adding g4 evicts g2 (least recently used), keeping g3, g1, g4
  cache.set("g4", snap4);
  assert.equal(cache.size, 3);
  assert.equal(cache.has("g2"), false);
  assert.equal(cache.get("g2"), null);
  assert.deepEqual(cache.keys(), ["g3", "g1", "g4"]);

  // Patch updates cached snapshot in place & bumps LRU recency
  const patched = cache.patch("g3", (cur: any) => ({ ...cur, unreadChronicle: true }));
  assert.equal(patched?.unreadChronicle, true);
  assert.equal(cache.get("g3")?.unreadChronicle, true);
  assert.deepEqual(cache.keys(), ["g1", "g4", "g3"]);

  // Default bounded capacity caps cleanly at 24 groups
  const bounded24 = createTownSnapshotCache();
  for (let i = 1; i <= 30; i++) {
    bounded24.set(`grp_${i}`, { groupId: `grp_${i}`, npcs: [] });
  }
  assert.equal(bounded24.size, 24);
  assert.equal(bounded24.has("grp_1"), false);
  assert.equal(bounded24.has("grp_6"), false);
  assert.equal(bounded24.has("grp_7"), true);
  assert.equal(bounded24.has("grp_30"), true);

  bounded24.delete("grp_30");
  assert.equal(bounded24.size, 23);
  bounded24.clear();
  assert.equal(bounded24.size, 0);

  // Stable order-independent employee roster signature
  assert.equal(buildGroupEmployeesSignature(null, "g1"), null);
  assert.equal(buildGroupEmployeesSignature({ id: "g1", name: "Summary Only" }, "g1"), null);
  assert.equal(buildGroupEmployeesSignature({ id: "g_other", employees: [{ id: "e1", sleeping: false }] }, "g1"), null);
  assert.equal(buildGroupEmployeesSignature({ id: "g1", employees: [] }, "g1"), "");
  assert.equal(
    buildGroupEmployeesSignature(
      { id: "g1", employees: [{ id: "e2", sleeping: false }, { id: "e1", sleeping: true }] },
      "g1",
    ),
    "e1:1,e2:0",
  );
  assert.equal(
    buildGroupEmployeesSignature(
      { id: "g1", employees: [{ id: "e1", sleeping: true }, { id: "e2", sleeping: false }] },
      "g1",
    ),
    "e1:1,e2:0",
  );

  // Duplicate-fetch suppression on initial `null -> initial group` hydration
  assert.equal(
    shouldRefetchSnapshotForEmployees({
      groupId: "g1",
      prevSig: null,
      nextSig: "e1:0,e2:0",
      snapshotInFlight: true,
      snapshotSig: null,
    }),
    false,
    "must NOT discard an already in-flight initial fetch when props.group hydrates from null",
  );
  assert.equal(
    shouldRefetchSnapshotForEmployees({
      groupId: "g1",
      prevSig: null,
      nextSig: "e1:0,e2:0",
      snapshotInFlight: false,
      snapshotSig: "e1:0,e2:0",
    }),
    false,
    "must NOT refetch when initial hydration matches the already-loaded snapshot roster",
  );
  assert.equal(
    shouldRefetchSnapshotForEmployees({
      groupId: "g1",
      prevSig: null,
      nextSig: "e1:0,e2:0",
      snapshotInFlight: false,
      snapshotSig: "e1:0",
    }),
    true,
    "should refetch if settled snapshot roster differs from initial hydrated group roster",
  );
  assert.equal(
    shouldRefetchSnapshotForEmployees({
      groupId: "g1",
      prevSig: "e1:0,e2:0",
      nextSig: null,
      snapshotInFlight: false,
      snapshotSig: "e1:0,e2:0",
    }),
    false,
    "must NOT refetch during transitional null/unhydrated group state",
  );
  assert.equal(
    shouldRefetchSnapshotForEmployees({
      groupId: "g1",
      prevSig: "e1:0,e2:0",
      nextSig: "e1:0,e2:0",
      snapshotInFlight: false,
      snapshotSig: "e1:0,e2:0",
    }),
    false,
    "must NOT refetch when employee roster & sleeping flags are unchanged",
  );
  assert.equal(
    shouldRefetchSnapshotForEmployees({
      groupId: "g1",
      prevSig: "e1:0,e2:0",
      nextSig: "e1:1,e2:0",
      snapshotInFlight: false,
      snapshotSig: "e1:0,e2:0",
    }),
    true,
    "must refetch when an employee sleeping state meaningfully changes",
  );
  assert.equal(
    shouldRefetchSnapshotForEmployees({
      groupId: "g1",
      prevSig: "",
      nextSig: "e1:0",
      snapshotInFlight: false,
      snapshotSig: "",
    }),
    true,
    "must refetch when an employee is added to a previously hydrated empty group",
  );

  // Verify GroupPixelTown.vue wiring for SWR hydration, cache updates, user-switch clear, and duplicate-fetch guard
  const pixelTown = readFileSync("web/src/GroupPixelTown.vue", "utf8");
  assert.match(pixelTown, /townSnapshotCache/, "GroupPixelTown must use module-level townSnapshotCache");
  assert.match(pixelTown, /const initialCachedSnapshot = props\.groupId \? townSnapshotCache\.get\(props\.groupId\) : null;/);
  assert.match(pixelTown, /const loading = ref\(!initialCachedSnapshot\);/, "cached mount must start with loading=false (no entry pill)");
  assert.match(pixelTown, /const cached = gid \? townSnapshotCache\.get\(gid\) : null;[\s\S]*?loading\.value = false;[\s\S]*?applySnapshotData\(cached, \{ persistCache: false \}\);/, "group switch cache hit must hydrate immediately with loading=false");
  assert.match(pixelTown, /townSnapshotCache\.clear\(\)/, "user switch must clear SWR snapshot cache");
  assert.match(pixelTown, /buildGroupEmployeesSignature\(props\.group, props\.groupId\)/, "employee watcher must compute sorted stable signature");
  assert.match(pixelTown, /shouldRefetchSnapshotForEmployees\(/, "employee watcher must guard against duplicate initial/transitional fetches");
});
