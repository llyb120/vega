import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createApp, toNodeListener } from "h3";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { EventsSocket, WORLD_EPHEMERAL } from "../server/core/events-socket";
import { SseChannel, wire } from "../server/core/sse";
import { initialize, handleLockLost } from "../server/core/application";
import { eventAllowed } from "../server/core/http-auth";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import { estimate } from "../server/core/context";
import { Redactor, sleep } from "../server/core/util";
import { GROUP_INTENT_SYSTEM } from "../server/core/group-dispatch";
import { ensureSoul, initEmployeeSoul, observeTaskOutcome } from "../server/core/soul";
import { beijingTimestamp } from "../shared/time";
import { generateOfficeLayout } from "../shared/office-layout";
import { createOfficeEngine25D } from "../web/src/office-engine-25d.js";
import { TOWN_RESIDENT_BY_ID, pickResidentLine } from "../shared/town-residents";
import {
  DEFAULT_VIVIDNESS_TIER,
  DEFAULT_WAKE_OVERRIDE_MS,
  MAX_WAKE_OVERRIDE_MS,
  MIN_WAKE_OVERRIDE_MS,
  TOWN_AMBIENT_WEATHERS,
  TOWN_DAY_CYCLE_MS,
  TOWN_NIGHT_SLEEP_END_HOUR,
  TOWN_NIGHT_SLEEP_START_HOUR,
  TOWN_NOON_NAP_END_HOUR,
  TOWN_NOON_NAP_START_HOUR,
  TOWN_WEATHERS,
  TOWN_WEATHER_LABELS,
  VIVIDNESS_DAILY_TOKEN_CAPS,
  computeTownClock,
  dayPhaseForHour,
  formatTownHour,
  isTownWeatherId,
  scheduledRestForHour,
  type NpcWorldState,
  type TownState,
} from "../shared/town-types";
import {
  EPISODIC_MAX_ENTRIES,
  LIFE_BEAT_MAX_CHARS,
  NPC_LIFE_KIND,
  NPC_WORLD_STATE_KIND,
  PERSONAL_LIFE_ARCS,
  TOWN_CHAT_INJECT_COOLDOWN_MS,
  TOWN_CHAT_MAX_TOKENS,
  advanceNpcLifeState,
  appendEpisodicEntry,
  buildTownChatContext,
  containsSensitiveSecret,
  detectChatWorldIntent,
  ensureNpcLifeState,
  extractSafeWorkFlavor,
  getEpisodicEntries,
  isSeriousWorkMessage,
  sanitizeTownText,
} from "../server/core/town-memory";
import {
  MAX_RUMOR_HOP,
  TIER_COOLDOWN_MS,
  TownBudgetGovernor,
  diceSimilarity,
  isClicheLine,
  loadNpcBond,
  loadRumorBoard,
  propagateTownRumor,
  seedTownRumor,
} from "../server/core/town-drama";
import {
  TOWN_SIDE_QUEST_KIND,
  TownSimulation,
  WEATHER_MAX_INTERVAL_MS,
  WEATHER_MIN_INTERVAL_MS,
  assignRestSlots,
  computeNextAmbientWeather,
  enforceLateNightAwakeGuardrail,
  nextWeatherIntervalMs,
  selectAutonomousIntent,
  slotBelongsToZone,
} from "../server/core/town-sim";

const u1 = { id: "u1", role: "operator" };
const u2 = { id: "u2", role: "operator" };
const uViewer = { id: "u3", role: "viewer" };

async function createTownFixture(opts?: { withModel?: boolean; now?: () => number }) {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(
    store,
    new Catalog(store, new Subscriptions(store, "")),
    new Chrome(store, new ChromeBridge(), ""),
  );
  engine.employee.closed = true;
  if (opts?.now) {
    engine.town.close();
    engine.town = new TownSimulation(engine, { now: opts.now, encounterCooldownMs: 0 });
  }
  if (opts?.withModel !== false) {
    await store.put("config", {
      scenes: {
        lightweight: ["fixture/model"],
        coding: ["fixture/model"],
        computer: ["fixture/model"],
      },
      provider: {
        fixture: {
          api: "openai-completions",
          baseURL: "https://unused.test",
          models: {
            model: {
              modalities: { input: ["text", "image"] },
              limit: { context: 128000, output: 8192 },
            },
          },
        },
      },
    });
  } else {
    await store.put("config", { scenes: {}, provider: {} });
  }
  for (const [id, name, role] of [
    ["u1", "alice", "operator"],
    ["u2", "bob", "operator"],
    ["u3", "carol", "viewer"],
  ]) {
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", id, name, "x", role, 0, Date.now(), 0);
  }
  const makeEmp = async (name: string, owner = "u1") => (await engine.employee.create({ name }, owner)).id as string;
  const close = async () => {
    await engine.close();
    await store.close();
  };
  return { store, engine, makeEmp, close };
}

test("real-world synchronized wall clock (Beijing local hours/minutes) & exact 5-phase boundaries", () => {
  assert.equal(TOWN_DAY_CYCLE_MS, 24 * 60 * 60 * 1000);

  const anchor = beijingTimestamp(2026, 11, 1, 9, 0); // 2026-12-01 09:00 CST

  // 1-arg signature computeTownClock(nowMs) & exact phase boundary checks
  const t0529 = computeTownClock(beijingTimestamp(2026, 11, 1, 5, 29));
  assert.equal(t0529.dayPhase, "night");
  assert.equal(formatTownHour(t0529.townHour), "05:29");

  const t0530 = computeTownClock(beijingTimestamp(2026, 11, 1, 5, 30));
  assert.equal(t0530.townHour, 5.5);
  assert.equal(t0530.dayPhase, "dawn");
  assert.equal(formatTownHour(t0530.townHour), "05:30");

  assert.equal(computeTownClock(beijingTimestamp(2026, 11, 1, 8, 29)).dayPhase, "dawn");
  const t0830 = computeTownClock(beijingTimestamp(2026, 11, 1, 8, 30));
  assert.equal(t0830.townHour, 8.5);
  assert.equal(t0830.dayPhase, "day");

  assert.equal(computeTownClock(beijingTimestamp(2026, 11, 1, 16, 59)).dayPhase, "day");
  assert.equal(computeTownClock(beijingTimestamp(2026, 11, 1, 17, 0)).dayPhase, "dusk");
  assert.equal(computeTownClock(beijingTimestamp(2026, 11, 1, 19, 29)).dayPhase, "dusk");
  assert.equal(computeTownClock(beijingTimestamp(2026, 11, 1, 19, 30)).dayPhase, "evening");
  assert.equal(computeTownClock(beijingTimestamp(2026, 11, 1, 21, 29)).dayPhase, "evening");
  const t2130 = computeTownClock(beijingTimestamp(2026, 11, 1, 21, 30));
  assert.equal(t2130.townHour, 21.5);
  assert.equal(t2130.dayPhase, "night");

  const t2359 = computeTownClock(anchor, beijingTimestamp(2026, 11, 1, 23, 59));
  assert.equal(t2359.townDay, 1);
  assert.equal(t2359.dayPhase, "night");
  assert.equal(formatTownHour(t2359.townHour), "23:59");

  // Crossing Beijing midnight advances townDay by 1 real calendar day
  const nextDay = computeTownClock(anchor, beijingTimestamp(2026, 11, 2, 0, 5));
  assert.equal(nextDay.townDay, 2);
  assert.equal(nextDay.dayPhase, "night");
  assert.equal(formatTownHour(nextDay.townHour), "00:05");

  assert.equal(dayPhaseForHour(2.5), "night");
  assert.equal(dayPhaseForHour(6.5), "dawn");
  assert.equal(dayPhaseForHour(14), "day");
  assert.equal(dayPhaseForHour(18.5), "dusk");
  assert.equal(dayPhaseForHour(20.5), "evening");
  assert.equal(dayPhaseForHour(21.5), "night");
});

test("cozy pre-bedtime late-night awake guardrail caps casual autonomous nap ratio at <= 25% when viewer is online", async () => {
  const preBedNight = beijingTimestamp(2026, 11, 6, 22, 0); // 22:00 CST (night phase 21:30+, before 22:30 bedtime)
  const { store, engine, makeEmp, close } = await createTownFixture({ withModel: false, now: () => preBedNight });
  try {
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) ids.push(await makeEmp(`夜班同事${i + 1}`, "u1"));
    const sleepingId = await makeEmp("休假同事", "u1");
    const sleeper = await engine.employee.for(sleepingId);
    await sleeper.update((st) => { st.sleeping = true; });

    const group = await engine.groups.create(u1, { name: "深夜暖灯工作室", employees: [...ids, sleepingId] });
    // Force all 8 awake NPCs into autonomous low-energy nap right before snapshot/tick
    for (let i = 0; i < ids.length; i++) {
      const world = await engine.town.ensureNpcWorld(group.id, ids[i], preBedNight);
      world.zone = "residence";
      world.activity = "nap";
      world.priority = "autonomous";
      world.needs.energy = 10 + i * 2;
      world.lastMovedAt = preBedNight;
      await store.save(NPC_WORLD_STATE_KIND, `g:${group.id}:${ids[i]}`, world);
    }

    // Active viewer opens snapshot at 22:00 (before 22:30 bedtime) -> at most floor(8 * 0.25) = 2 casual nappers!
    const snap = await engine.town.getSnapshot(u1, group.id);
    assert.equal(snap.town.scheduledRest, "none");
    const awakeNpcs = snap.npcs.filter((n) => !n.sleeping);
    const nappingCount = awakeNpcs.filter((n) => n.activity === "nap").length;
    assert.equal(awakeNpcs.length, 8);
    assert(nappingCount <= 2, `expected <= 25% (<=2/8) casual napping at 22:00 when viewer online, got ${nappingCount}`);
    const manualSleeper = snap.npcs.find((n) => n.employeeId === sleepingId);
    assert.equal(manualSleeper?.priority, "sleeping", "sleeping bot keeps hard sleeping priority");
    assert.equal(manualSleeper?.zone, "bedroom", "sleeping bot goes directly to bedroom");
    assert.equal(manualSleeper?.activity, "sleep", "sleeping bot directly sleeps in bed");
    assert.equal(manualSleeper?.restState, "sleep", "sleeping bot exposes restState='sleep' for bed rendering");
    assert.ok(manualSleeper?.bedId && /^bed_[1-4]$/.test(manualSleeper.bedId), "sleeping bot claims a bedroom bed");

    // Pure check: 3 awake NPCs -> 0 napping (floor(0.75) = 0 <= 25%); offline viewer -> guardrail skipped
    const mkWorld = (id: string, energy: number): NpcWorldState => ({
      version: 1,
      groupId: "g_test",
      employeeId: id,
      zone: "residence",
      activity: "nap",
      priority: "autonomous",
      needs: { energy, social: 50, focus: 50, curiosity: 50 },
      stateVersion: 1,
      lastMovedAt: preBedNight,
      lastEncounterAt: 0,
      lastBubbleAt: 0,
      updatedAt: preBedNight,
    });
    const offlineRows = [1, 2, 3].map((i) => ({ employeeId: `e${i}`, sleeping: false, world: mkWorld(`e${i}`, 20) }));
    assert.equal(enforceLateNightAwakeGuardrail(offlineRows, { townHour: 22.0, viewerOnline: false, now: preBedNight }).length, 0);
    const woken = enforceLateNightAwakeGuardrail(offlineRows, { townHour: 22.0, viewerOnline: true, now: preBedNight });
    assert.equal(woken.length, 3, "with 3 awake NPCs, floor(3*0.25)=0 may casually nap while viewer watches");
    assert.equal(offlineRows.filter((r) => r.world.activity === "nap").length, 0);
  } finally {
    await close();
  }
});

test("bedroom rest schedule (noon nap 12:00–13:30, night sleep 22:30–07:30), unique bed assignment + lounge overflow, busy immunity, auto-wake, zero LLM tokens & manual wake", async () => {
  // 1) Exact exported Beijing window boundaries
  assert.equal(TOWN_NOON_NAP_START_HOUR, 12);
  assert.equal(TOWN_NOON_NAP_END_HOUR, 13.5);
  assert.equal(TOWN_NIGHT_SLEEP_START_HOUR, 22.5);
  assert.equal(TOWN_NIGHT_SLEEP_END_HOUR, 7.5);
  assert.equal(scheduledRestForHour(7.49), "sleep");
  assert.equal(scheduledRestForHour(7.5), "none");
  assert.equal(scheduledRestForHour(10.0), "none");
  assert.equal(scheduledRestForHour(11.99), "none");
  assert.equal(scheduledRestForHour(12.0), "nap");
  assert.equal(scheduledRestForHour(13.0), "nap");
  assert.equal(scheduledRestForHour(13.49), "nap");
  assert.equal(scheduledRestForHour(13.5), "none");
  assert.equal(scheduledRestForHour(15.0), "none");
  assert.equal(scheduledRestForHour(22.49), "none");
  assert.equal(scheduledRestForHour(22.5), "sleep");
  assert.equal(scheduledRestForHour(23.99), "sleep");
  assert.equal(scheduledRestForHour(0.0), "sleep");

  let fakeNow = beijingTimestamp(2026, 11, 6, 10, 0); // 10:00 CST (normal work hour)
  const { store, engine, makeEmp, close } = await createTownFixture({ withModel: true, now: () => fakeNow });
  try {
    let llmCalls = 0;
    engine.providers.chat = (async () => {
      llmCalls++;
      return { role: "assistant", text: "ok" };
    }) as any;

    const empIds: string[] = [];
    for (let i = 0; i < 7; i++) empIds.push(await makeEmp(`小睡${i + 1}`, "u1"));
    const busyRunId = await makeEmp("卷王运行中", "u1");
    const busyWaitId = await makeEmp("等审批同事", "u1");
    const busyQueueId = await makeEmp("排队任务同事", "u1");
    const manualSleepId = await makeEmp("手动休眠同事", "u1");

    const wRun = await engine.employee.for(busyRunId);
    await wRun.update((st) => {
      st.tasks.push({
        id: "t_busy_run",
        text: "紧急重构主链路",
        status: "running",
        createdAt: fakeNow - 60_000,
        profile: busyRunId,
        cwd: ".",
        owner: { token: "", name: "alice" },
      });
    });
    const wWait = await engine.employee.for(busyWaitId);
    await wWait.update((st) => {
      st.tasks.push({
        id: "t_busy_wait",
        text: "等待审批上线",
        status: "approval",
        createdAt: fakeNow - 30_000,
        profile: busyWaitId,
        cwd: ".",
        owner: { token: "", name: "alice" },
      });
    });
    const wQueue = await engine.employee.for(busyQueueId);
    await wQueue.update((st) => {
      st.tasks.push({
        id: "t_busy_queue",
        text: "排队处理数据同步",
        status: "queued",
        createdAt: fakeNow - 20_000,
        profile: busyQueueId,
        cwd: ".",
        owner: { token: "", name: "alice" },
      });
    });
    // One idle bot has a future recurring cron task (status="deferred" with schedule) -> MUST still be allowed to rest!
    const wCron = await engine.employee.for(empIds[0]);
    await wCron.update((st) => {
      st.tasks.push({
        id: "t_future_cron",
        text: "明早九点巡检",
        status: "deferred",
        createdAt: fakeNow - 10_000,
        profile: empIds[0],
        cwd: ".",
        owner: { token: "", name: "alice" },
        schedule: { dueAt: fakeNow + 24 * 3_600_000, request: "每天 09:00" },
      });
    });
    const wManual = await engine.employee.for(manualSleepId);
    await wManual.update((st) => { st.sleeping = true; });

    const group = await engine.groups.create(u1, {
      name: "午休卧室测试组",
      employees: [...empIds, busyRunId, busyWaitId, busyQueueId, manualSleepId],
    });
    await engine.town.updateSettings(u1, group.id, { vividness: "vivid" });

    // 2) Normal work hours (10:00 CST): all 7 idle bots awake, restState="none", zero beds claimed;
    //    sleeping bot goes directly into a bedroom bed even during daytime!
    const snapWork = await engine.town.getSnapshot(u1, group.id);
    assert.equal(snapWork.town.scheduledRest, "none");
    for (const id of empIds) {
      const n = snapWork.npcs.find((x) => x.employeeId === id)!;
      assert.equal(n.priority, "autonomous");
      assert.equal(n.restState, "none");
      assert.equal(n.bedId, undefined);
    }
    const workManual = snapWork.npcs.find((x) => x.employeeId === manualSleepId)!;
    assert.equal(workManual.priority, "sleeping");
    assert.equal(workManual.zone, "bedroom");
    assert.equal(workManual.activity, "sleep");
    assert.equal(workManual.restState, "sleep");
    assert.ok(workManual.bedId && /^bed_[1-4]$/.test(workManual.bedId), "sleeping bot claims a bedroom bed during daytime");

    // 3) Noon nap (12:15 CST): sleeping bot keeps top-priority bed (1 bed), 7 idle bots nap — 3 take remaining beds, 4 overflow to lounge/residence!
    fakeNow = beijingTimestamp(2026, 11, 6, 12, 15);
    const snapNoon = await engine.town.getSnapshot(u1, group.id);
    assert.equal(snapNoon.town.scheduledRest, "nap");
    const noonIdle = empIds.map((id) => snapNoon.npcs.find((x) => x.employeeId === id)!);
    for (const n of noonIdle) {
      assert.equal(n.priority, "scheduled_rest", `${n.name} should enter scheduled_rest at 12:15`);
      assert.equal(n.activity, "nap");
      assert.equal(n.restState, "nap");
    }
    const nManual = snapNoon.npcs.find((x) => x.employeeId === manualSleepId)!;
    const noonBedHolders = [...noonIdle, nManual].filter((n) => n.bedId);
    const noonOverflow = noonIdle.filter((n) => !n.bedId);
    assert.equal(noonBedHolders.length, 4, "all 4 bedroom beds should be claimed (1 sleeping bot + 3 casual nappers)");
    assert.equal(new Set(noonBedHolders.map((n) => n.bedId)).size, 4, "all 4 bedIds must be strictly unique");
    for (const bh of noonBedHolders) {
      assert.equal(bh.zone, "bedroom");
      assert.equal(bh.slotId, `bedroom_${bh.bedId}`);
    }
    assert.equal(noonOverflow.length, 4, "excess 4 idle bots should overflow onto lounge/residence slots");
    assert.equal(new Set(noonOverflow.map((n) => n.slotId)).size, 4, "overflow rest slots must be distinct");
    for (const ov of noonOverflow) {
      assert.ok(ov.zone === "residence" || ov.zone === "plaza", `overflow zone must be residence/plaza, got ${ov.zone}`);
    }

    // Busy bots NEVER nap; sleeping bot stays in bedroom bed with hard sleeping priority!
    const nRun = snapNoon.npcs.find((x) => x.employeeId === busyRunId)!;
    const nWait = snapNoon.npcs.find((x) => x.employeeId === busyWaitId)!;
    const nQueue = snapNoon.npcs.find((x) => x.employeeId === busyQueueId)!;
    assert.equal(nRun.priority, "task_running");
    assert.equal(nRun.restState, "none");
    assert.equal(nRun.bedId, undefined);
    assert.equal(nWait.priority, "task_attention");
    assert.equal(nWait.restState, "none");
    assert.equal(nQueue.priority, "task_running");
    assert.equal(nQueue.restState, "none");
    assert.equal(nManual.priority, "sleeping");
    assert.equal(nManual.zone, "bedroom");
    assert.equal(nManual.activity, "sleep");
    assert.equal(nManual.restState, "sleep");
    assert.equal(nManual.bedId, workManual.bedId, "sleeping bot keeps its bed sticky across noon nap");

    // Sticky bed assignment on subsequent tick (no shuffling!) + 0 LLM drama tokens while resting
    const bedMapBefore = new Map(noonBedHolders.map((n) => [n.employeeId, n.bedId]));
    // Wait for background offline-return Studio Briefing from 10:00 -> 12:15 (>2h offline jump) before resetting counter
    await engine.town.waitForPendingChronicle(group.id);
    llmCalls = 0;
    fakeNow = beijingTimestamp(2026, 11, 6, 12, 20);
    await engine.town.tickGroup(group.id, fakeNow);
    for (const [eid, bid] of bedMapBefore) {
      const w = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${eid}`);
      assert.equal(w?.bedId, bid, "bed claim must remain sticky across ticks");
    }

    // Zero LLM drama tokens spent on ticks or direct bubble/encounter generation while resting!
    const townNoon = await engine.town.ensureTownState(group.id, fakeNow);
    const sleeperA = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${empIds[0]}`);
    const sleeperB = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${empIds[1]}`);
    assert(sleeperA && sleeperB);
    const noBubble = await engine.town.drama.generateStreetBubble({
      groupId: group.id,
      town: townNoon,
      townHour: 12.33,
      actor: { employeeId: empIds[0], name: "小睡1", soul: await ensureSoul(store, empIds[0], fakeNow), mood: "serene", world: sleeperA },
      paused: false,
      userId: "u1",
      verifyState: (exp) => engine.town.verifyStateVersions(group.id, exp),
      onTokensUsed: async () => {},
    });
    assert.equal(noBubble, undefined, "generateStreetBubble must skip resting NPCs");
    const noEnc = await engine.town.drama.generateEncounter({
      groupId: group.id,
      town: townNoon,
      townHour: 12.33,
      actorA: { employeeId: empIds[0], name: "小睡1", soul: await ensureSoul(store, empIds[0], fakeNow), mood: "serene", world: sleeperA },
      actorB: { employeeId: empIds[1], name: "小睡2", soul: await ensureSoul(store, empIds[1], fakeNow), mood: "serene", world: sleeperB },
      paused: false,
      userId: "u1",
      verifyState: (exp) => engine.town.verifyStateVersions(group.id, exp),
      onTokensUsed: async () => {},
    });
    assert.equal(noEnc, undefined, "generateEncounter must skip resting NPCs during rest window");
    await sleep(15);
    assert.equal(llmCalls, 0, "sleeping/napping bots must consume 0 LLM drama tokens");

    // 4) Leaving noon nap (13:30 CST): all idle bots wake up automatically and free all beds
    fakeNow = beijingTimestamp(2026, 11, 6, 13, 30);
    const snapAfternoon = await engine.town.getSnapshot(u1, group.id);
    assert.equal(snapAfternoon.town.scheduledRest, "none");
    for (const id of empIds) {
      const n = snapAfternoon.npcs.find((x) => x.employeeId === id)!;
      assert.equal(n.priority, "autonomous");
      assert.equal(n.restState, "none");
      assert.equal(n.bedId, undefined);
    }

    // 5) Night sleep (23:30 CST): idle bots enter activity="sleep", restState="sleep"
    fakeNow = beijingTimestamp(2026, 11, 6, 23, 30);
    const snapNight = await engine.town.getSnapshot(u1, group.id);
    assert.equal(snapNight.town.scheduledRest, "sleep");
    const nightIdle = empIds.map((id) => snapNight.npcs.find((x) => x.employeeId === id)!);
    const nightManual = snapNight.npcs.find((x) => x.employeeId === manualSleepId)!;
    assert.equal(nightIdle.filter((n) => n.activity === "sleep" && n.restState === "sleep").length, 7);
    assert.equal(new Set([...nightIdle, nightManual].filter((n) => n.bedId).map((n) => n.bedId)).size, 4);
    assert.ok(nightManual.bedId && /^bed_[1-4]$/.test(nightManual.bedId));
    assert.equal(snapNight.npcs.find((x) => x.employeeId === busyRunId)?.priority, "task_running");

    // Still 0 LLM drama calls at night while idle bots sleep!
    // Wait for background offline-return Studio Briefing from 13:30 -> 23:30 (>2h offline jump) before resetting counter
    await engine.town.waitForPendingChronicle(group.id);
    llmCalls = 0;
    await engine.town.tickGroup(group.id, fakeNow + 5_000);
    await sleep(15);
    assert.equal(llmCalls, 0, "night sleepers must consume 0 LLM drama tokens");

    const events: any[] = [];
    engine.events.on("event", (ev) => events.push(ev));

    // 6) Manual wakeNpc: wakes a bed holder, sets wakeOverrideUntil (default 60m), frees bed, emits npc_intent + wake bubble!
    const holderA = nightIdle.find((n) => n.bedId)!;
    const wakeRes = await engine.town.wakeNpc(u1, group.id, holderA.employeeId, { reason: "紧急发版" });
    assert.equal(wakeRes.ok, true);
    assert.equal(wakeRes.woken, true);
    assert.equal(wakeRes.alreadyAwake, false);
    assert.equal(wakeRes.manualSleeping, false);
    assert.equal(wakeRes.restState, "none");
    assert.equal(wakeRes.bedId, null);
    assert.equal(wakeRes.zone, "workshop");
    assert.equal(wakeRes.activity, "work_desk");
    assert.equal(wakeRes.wakeOverrideUntil, fakeNow + DEFAULT_WAKE_OVERRIDE_MS);
    assert.ok(wakeRes.bubble?.text && wakeRes.bubble.text.length > 0);
    assert.ok(
      events.some(
        (e) =>
          e.type === "npc_intent" &&
          e.data?.intents?.some((it: any) => it.employeeId === holderA.employeeId && it.bedId === null && it.restState === "none"),
      ),
      "manual wake must emit SSE npc_intent clearing bedId",
    );

    // Duration clamping & coffee destination cue
    const holderB = nightIdle.find((n) => n.bedId && n.employeeId !== holderA.employeeId)!;
    const coffeeWake = await engine.town.wakeNpc(u1, group.id, holderB.employeeId, {
      reason: "喝杯咖啡提神",
      durationMs: 1_000, // below min -> clamped to MIN_WAKE_OVERRIDE_MS
    });
    assert.equal(coffeeWake.zone, "tavern");
    assert.equal(coffeeWake.activity, "sit_coffee");
    assert.equal(coffeeWake.wakeOverrideUntil, fakeNow + MIN_WAKE_OVERRIDE_MS);
    const maxWake = await engine.town.wakeNpc(u1, group.id, holderB.employeeId, { durationMs: 999 * 3_600_000 });
    assert.equal(maxWake.alreadyAwake, true);
    assert.equal(maxWake.wakeOverrideUntil, fakeNow + MAX_WAKE_OVERRIDE_MS);

    // Manual sleeping employee is NOT mutated by wakeNpc and stays tucked in bed
    const manualWake = await engine.town.wakeNpc(u1, group.id, manualSleepId);
    assert.equal(manualWake.ok, true);
    assert.equal(manualWake.woken, false);
    assert.equal(manualWake.manualSleeping, true);
    assert.equal(manualWake.restState, "sleep");
    assert.ok(manualWake.bedId && /^bed_[1-4]$/.test(manualWake.bedId));
    assert.equal((await wManual.profile()).sleeping, true);

    // Freed beds are picked up on next tick by waiting overflow bots (keeping 4 beds full & unique)
    fakeNow += 10_000;
    const afterWakeSnap = await engine.town.getSnapshot(u1, group.id);
    assert.equal(afterWakeSnap.npcs.find((x) => x.employeeId === holderA.employeeId)?.restState, "none", "woken bot stays awake");
    const stillSleeping = empIds
      .filter((id) => id !== holderA.employeeId && id !== holderB.employeeId)
      .map((id) => afterWakeSnap.npcs.find((x) => x.employeeId === id)!);
    const afterWakeManual = afterWakeSnap.npcs.find((x) => x.employeeId === manualSleepId)!;
    assert.equal(
      [...stillSleeping, afterWakeManual].filter((n) => n.bedId).length,
      4,
      "overflow bots move into the freed beds while sleeping bot retains its bed",
    );

    // 7) Auto-wake on new task start (observeEmployeeChanged)
    const sleeperForTask = stillSleeping.find((n) => n.bedId)!;
    const wTaskTarget = await engine.employee.for(sleeperForTask.employeeId);
    await wTaskTarget.update((st) => {
      st.tasks.push({
        id: "t_auto_wake_1",
        text: "排查半夜告警",
        status: "running",
        createdAt: fakeNow,
        profile: sleeperForTask.employeeId,
        cwd: ".",
        owner: { token: "", name: "alice" },
      });
    });
    events.length = 0;
    await engine.town.observeEmployeeChanged(sleeperForTask.employeeId, fakeNow);
    const wAfterTask = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${sleeperForTask.employeeId}`);
    assert.equal(wAfterTask?.priority, "task_running");
    assert.equal(wAfterTask?.restState, "none");
    assert.equal(wAfterTask?.bedId, undefined);
    assert.ok((wAfterTask?.wakeOverrideUntil || 0) > fakeNow);
    assert.ok(events.some((e) => e.type === "npc_bubble" && e.data?.bubble?.actorId === sleeperForTask.employeeId));

    // 8) Auto-wake on board-post targeting ONLY the mentioned sleeping bot (leaves other sleeper undisturbed!)
    const remainingSleepers = stillSleeping.filter((n) => n.employeeId !== sleeperForTask.employeeId);
    const boardTarget = remainingSleepers[0];
    const untouchedSleeper = remainingSleepers[1];
    await engine.town.postToBoard(u1, group.id, { text: `@${boardTarget.name} 看一下线上指标` });
    const wBoardTarget = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${boardTarget.employeeId}`);
    const wUntouched = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${untouchedSleeper.employeeId}`);
    assert.equal(wBoardTarget?.restState, "none");
    assert.equal(wBoardTarget?.bedId, undefined);
    assert.equal(wUntouched?.restState, "sleep", "unmentioned sleeping bot must NOT be disturbed by board post");

    // 9) Auto-wake on private 1v1 chat start + returning to bed when user says "回去继续睡吧"
    await engine.town.observePrivateChatStart(untouchedSleeper.employeeId, fakeNow + 1000);
    let wChat = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${untouchedSleeper.employeeId}`);
    assert.equal(wChat?.priority, "talking_to_player");
    assert.equal(wChat?.restState, "none");
    assert.equal(wChat?.bedId, undefined);
    assert.notEqual(wChat?.zone, "bedroom");
    await engine.town.observePrivateChatEnd(untouchedSleeper.employeeId, "没事啦，你回去继续睡吧", fakeNow + 2000);
    wChat = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${untouchedSleeper.employeeId}`);
    assert.equal(wChat?.priority, "scheduled_rest");
    assert.equal(wChat?.activity, "sleep");
    assert.equal(wChat?.wakeOverrideUntil, undefined);

    // 10) Auto-wake on group chat turn (observeGroupMemberTurn)
    const groupTarget = remainingSleepers[2];
    engine.town.observeGroupMemberTurn(group.id, 999, groupTarget.employeeId);
    await sleep(20);
    const wGroup = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${groupTarget.employeeId}`);
    assert.equal(wGroup?.restState, "none");
    assert.equal(wGroup?.bedId, undefined);

    // 11) After wakeOverrideUntil expires during night window, holderA smoothly goes back to sleep; at 07:30 wakes up!
    fakeNow = beijingTimestamp(2026, 11, 7, 1, 0); // 01:00 CST (+90m > 60m override)
    const snapLate = await engine.town.getSnapshot(u1, group.id);
    assert.equal(snapLate.npcs.find((x) => x.employeeId === holderA.employeeId)?.restState, "sleep");

    // 12) wakeAllNpcs wakes all sleeping non-manual bots and skips manual sleeper
    const allWake = await engine.town.wakeAllNpcs(u1, group.id, { reason: "全员复盘" });
    assert.equal(allWake.ok, true);
    assert.ok(allWake.wokenIds.length >= 1);
    assert.deepEqual(allWake.skippedManualSleepingIds, [manualSleepId]);

    // 13) Morning wake-up at 07:30 CST (casual night sleepers wake; profile.sleeping bot stays tucked in bed!)
    fakeNow = beijingTimestamp(2026, 11, 7, 7, 30);
    const snapMorning = await engine.town.getSnapshot(u1, group.id);
    assert.equal(snapMorning.town.scheduledRest, "none");
    for (const id of empIds) {
      if (id === sleeperForTask.employeeId) continue;
      const n = snapMorning.npcs.find((x) => x.employeeId === id)!;
      assert.equal(n.restState, "none");
      assert.equal(n.bedId, undefined);
    }
    const morningManual = snapMorning.npcs.find((x) => x.employeeId === manualSleepId)!;
    assert.equal(morningManual.priority, "sleeping");
    assert.equal(morningManual.zone, "bedroom");
    assert.equal(morningManual.restState, "sleep");
    assert.ok(morningManual.bedId && /^bed_[1-4]$/.test(morningManual.bedId));
  } finally {
    await close();
  }
});

test("13 TownWeatherIds, 20–40 min Markov transitions (all 12 ambient reachable), mood bias & storm_fog outage exclusivity", () => {
  assert.deepEqual([...TOWN_WEATHERS], [
    "sparkle_sun",
    "sun",
    "partly_cloudy",
    "breeze",
    "cloudy",
    "overcast_mist",
    "drizzle",
    "rain",
    "thunder",
    "snow",
    "sakura_wind",
    "rainbow_clear",
    "storm_fog",
  ]);
  assert.equal(TOWN_AMBIENT_WEATHERS.length, 12);
  assert.equal(TOWN_WEATHERS.length, 13);
  for (const w of TOWN_WEATHERS) {
    assert.equal(isTownWeatherId(w), true);
    assert.ok(TOWN_WEATHER_LABELS[w] && TOWN_WEATHER_LABELS[w].length > 0);
  }
  assert.equal(isTownWeatherId("acid_rain"), false);

  // Weather cadence always falls cleanly in [20 min, 40 min]
  for (let i = 0; i < 60; i++) {
    const interval = nextWeatherIntervalMs(`grp_${i}`, i * 600_000);
    assert(interval >= WEATHER_MIN_INTERVAL_MS && interval <= WEATHER_MAX_INTERVAL_MS, `interval ${interval} out of 20–40m range`);
  }

  // Random walk across all ambient states must reach all 12 ambient weathers and NEVER storm_fog!
  const visited = new Set<string>();
  let cur: (typeof TOWN_WEATHERS)[number] = "sun";
  for (let step = 0; step < 1200; step++) {
    const hour = (step * 1.7) % 24;
    const moods = step % 3 === 0 ? (["sparkle_sun"] as const) : step % 3 === 1 ? (["rain", "cloudy"] as const) : (["partly_cloudy"] as const);
    cur = computeNextAmbientWeather({
      groupId: `walk_${step % 5}`,
      current: cur,
      moodWeathers: moods,
      activeEvent: null,
      townHour: hour,
      now: step * 1_800_000,
    });
    assert.notEqual(cur, "storm_fog", "storm_fog MUST be reserved exclusively for upstream API outages");
    visited.add(cur);
  }
  for (const w of TOWN_AMBIENT_WEATHERS) {
    assert.ok(visited.has(w), `ambient weather ${w} should be reachable via Markov transitions`);
  }

  // Spot-check iconic transitions: rain -> rainbow_clear, cloudy -> snow, breeze -> sakura_wind, dawn -> overcast_mist
  assert.equal(
    computeNextAmbientWeather({ groupId: "g", current: "rain", moodWeathers: ["sun"], activeEvent: null, townHour: 15, now: 0, roll: 0.05 }),
    "rainbow_clear",
  );
  assert.equal(
    computeNextAmbientWeather({ groupId: "g", current: "breeze", moodWeathers: ["sparkle_sun"], activeEvent: null, townHour: 14, now: 0, roll: 0.05 }),
    "sakura_wind",
  );
  assert.equal(
    computeNextAmbientWeather({ groupId: "g", current: "cloudy", moodWeathers: ["cloudy"], activeEvent: null, townHour: 23, now: 0, roll: 0.8 }),
    "snow",
  );
  // Recovering from storm_fog without activeEvent clears smoothly to a non-outage weather
  const recovered = computeNextAmbientWeather({ groupId: "g", current: "storm_fog", moodWeathers: ["sun"], activeEvent: null, townHour: 10, now: 0, roll: 0.1 });
  assert.notEqual(recovered, "storm_fog");
});

test("zero-token Personal Life Arc Engine (24+ arcs, <=36 chars, deterministic calendar rotation) & 100% modern office copy audit", async () => {
  assert(PERSONAL_LIFE_ARCS.length >= 24, `expected >= 24 curated arcs, got ${PERSONAL_LIFE_ARCS.length}`);
  const categories = new Set(PERSONAL_LIFE_ARCS.map((a) => a.category));
  assert.deepEqual([...categories].sort(), ["errand", "hobby", "pet", "warmth"]);
  for (const arc of PERSONAL_LIFE_ARCS) {
    assert(arc.chapters.length >= 3 && arc.chapters.length <= 4, `arc ${arc.id} must have 3–4 chapters`);
    for (const ch of arc.chapters) {
      assert([...ch].length <= LIFE_BEAT_MAX_CHARS, `chapter too long (${[...ch].length}>${LIFE_BEAT_MAX_CHARS}): ${ch}`);
    }
  }

  // Deterministic progression across calendar days + seamless rotation without back-to-back repeat
  const day0 = beijingTimestamp(2026, 11, 1, 10, 0);
  const { store, close } = await createTownFixture({ withModel: false, now: () => day0 });
  try {
    const s0 = await ensureNpcLifeState(store, "emp_life_1", { now: day0, personality: "rebellious_cat" });
    assert.equal(s0.chapterIndex, 0);
    assert([...s0.currentBeat].length <= LIFE_BEAT_MAX_CHARS);
    const stored = await store.object(NPC_LIFE_KIND, "emp_life_1");
    assert.ok(stored, "should persist inside objects(kind='npc-life', id=employeeId)");

    // Same calendar day stays on chapter 0 without mutating
    const sameDay = advanceNpcLifeState("emp_life_1", s0, { now: day0 + 5 * 3_600_000, personality: "rebellious_cat" });
    assert.equal(sameDay.changed, false);
    assert.equal(sameDay.state.chapterIndex, 0);

    // Advance day-by-day through 120 calendar days: rotates cleanly across arcs with ZERO back-to-back repeats
    let prev = s0;
    const seenArcs = new Set<string>([s0.activeArcId]);
    for (let d = 1; d <= 120; d++) {
      const next = await ensureNpcLifeState(store, "emp_life_1", {
        now: day0 + d * 86_400_000,
        personality: "rebellious_cat",
      });
      assert([...next.currentBeat].length <= LIFE_BEAT_MAX_CHARS);
      if (next.activeArcId !== prev.activeArcId) {
        assert.equal(next.chapterIndex, 0, "new arc starts at chapter 0");
        seenArcs.add(next.activeArcId);
      } else {
        assert.equal(next.chapterIndex, prev.chapterIndex + 1, "same arc advances 1 chapter per real calendar day");
      }
      prev = next;
    }
    assert(seenArcs.size >= 24, `expected rotation through many distinct arcs, saw ${seenArcs.size}`);
  } finally {
    await close();
  }

  // Resident renames & zero forbidden medieval/village strings across all 6 backend/shared files
  assert.equal(TOWN_RESIDENT_BY_ID["resident:tavern_keeper"].name, "驻店咖啡师·老麦");
  assert.equal(TOWN_RESIDENT_BY_ID["resident:guild_maid"].name, "行政·星璃");
  assert.equal(TOWN_RESIDENT_BY_ID["resident:postman"].name, "内勤·阿羽");
  assert.ok(pickResidentLine("resident:tavern_keeper", "greeting", { townHour: 23, weather: "snow", seed: 3 }).length > 0);

  const forbidden = /星辉酒馆|织星镇|织星佣兵镇|公会公告板|悬赏|金单|广场石板|镇邮差|酒馆老板|看板娘|镇史|飞艇港|史莱姆|镇长|冒险/;
  for (const file of [
    "shared/town-types.ts",
    "shared/town-residents.ts",
    "shared/office-layout.ts",
    "server/core/town-memory.ts",
    "server/core/town-sim.ts",
    "server/core/town-drama.ts",
  ]) {
    const content = readFileSync(file, "utf8");
    const match = content.match(forbidden);
    assert.equal(match, null, `${file} still contains forbidden medieval/village term: ${match?.[0]}`);
  }
});

test("hard task preemption (sleeping > attention > running > talking_to_player) & zero tile {x,y} coords in persistence", async () => {
  let fakeNow = Date.parse("2026-12-01T10:00:00Z");
  const { store, engine, makeEmp, close } = await createTownFixture({ now: () => fakeNow });
  try {
    const empA = await makeEmp("小铁", "u1");
    const empB = await makeEmp("阿星", "u1");
    const group = await engine.groups.create(u1, { name: "星辉佣兵团", employees: [empA, empB] });

    // Initial snapshot registers semantic-only world state with NO tile x/y coordinates
    const snap0 = await engine.town.getSnapshot(u1, group.id);
    assert.equal(snap0.npcs.length, 2);
    for (const npc of snap0.npcs) {
      assert.equal("x" in (npc as any), false, "snapshot NPC must never expose tile x");
      assert.equal("y" in (npc as any), false, "snapshot NPC must never expose tile y");
      assert.equal("tile" in (npc as any), false, "snapshot NPC must never expose tile object");
    }
    const rawWorld = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${empA}`);
    assert(rawWorld);
    assert.equal("x" in (rawWorld as any), false);
    assert.equal("y" in (rawWorld as any), false);
    assert.equal(typeof rawWorld.zone, "string");
    assert.equal(typeof rawWorld.activity, "string");

    // Verify DB Schema remains v6 untouched
    const versionRow = await store.one("SELECT value FROM settings WHERE name='schema'");
    assert.equal(Number(versionRow?.value), 6);

    // 1) Running task preempts autonomous state -> workshop / work_desk
    const workerA = await engine.employee.for(empA);
    await workerA.update((st) => {
      st.tasks.push({
        id: "t_run_1",
        text: "重构服务端核心模块",
        status: "running",
        createdAt: fakeNow - 60_000,
        profile: empA,
        cwd: ".",
        owner: { token: "", name: "alice" },
        group: { groupId: group.id, name: group.name, hop: 0, requester: { kind: "user", id: "u1", name: "alice" }, byOwner: true },
      });
    });
    await engine.town.tickGroup(group.id, fakeNow);
    let wA = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${empA}`);
    assert.equal(wA?.priority, "task_running");
    assert.equal(wA?.zone, "workshop");
    assert.equal(wA?.activity, "work_desk");

    // 2) Waiting/approval task preempts running -> plaza / alert_help
    await workerA.update((st) => {
      st.tasks.push({
        id: "t_wait_1",
        text: "等待审批发布",
        status: "approval",
        createdAt: fakeNow,
        profile: empA,
        cwd: ".",
        owner: { token: "", name: "alice" },
        group: { groupId: group.id, name: group.name, hop: 0, requester: { kind: "user", id: "u1", name: "alice" }, byOwner: true },
      });
    });
    await engine.town.tickGroup(group.id, fakeNow + 1000);
    wA = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${empA}`);
    assert.equal(wA?.priority, "task_attention");
    assert.equal(wA?.zone, "plaza");
    assert.equal(wA?.activity, "alert_help");

    // 3) Employee sleeping beats everything -> bedroom / sleep with assigned bed (hard-preempts tasks)
    await workerA.update((st) => {
      st.sleeping = true;
    });
    await engine.town.tickGroup(group.id, fakeNow + 2000);
    wA = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${empA}`);
    assert.equal(wA?.priority, "sleeping");
    assert.equal(wA?.zone, "bedroom");
    assert.equal(wA?.activity, "sleep");
    assert.equal(wA?.restState, "sleep");
    assert.ok(wA?.bedId && /^bed_[1-4]$/.test(wA.bedId));

    // 4) Private chat lock (`talking_to_player`) + zero-token Chat->World intent detector
    await engine.town.observePrivateChatStart(empB, fakeNow + 3000);
    let wB = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${empB}`);
    assert.equal(wB?.priority, "talking_to_player");
    assert.equal(wB?.activity, "talking_to_player");

    const detected = detectChatWorldIntent("辛苦啦，先去茶水间歇会儿喝杯咖啡吧");
    assert.equal(detected?.zone, "tavern");
    assert.equal(detected?.activity, "sit_coffee");
    assert.equal(detectChatWorldIntent("Error: ECONNREFUSED 排查报错代码去茶水间"), undefined, "serious debug messages must not trigger casual walk intent");

    await engine.town.observePrivateChatEnd(empB, "辛苦啦，先去茶水间歇会儿喝杯咖啡吧", fakeNow + 4000);
    wB = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${empB}`);
    assert.equal(wB?.zone, "tavern");
    assert.equal(wB?.activity, "sit_coffee");
    assert.equal(wB?.priority, "autonomous");

    // 5) Rain shelters outdoor NPCs into indoor zones in pure Utility AI
    const soulB = await ensureSoul(store, empB, fakeNow);
    const rainyPick = selectAutonomousIntent({
      employeeId: empB,
      soul: soulB,
      mood: "content",
      moodValence: 5,
      moodArousal: 0,
      needs: { energy: 70, social: 40, focus: 55, curiosity: 50 },
      townHour: 15,
      weather: "rain",
      activeEvent: null,
      hasTrophies: false,
    });
    assert(["tavern", "library", "workshop", "residence"].includes(rainyPick.zone), `rain should shelter NPC indoors, got ${rainyPick.zone}`);
  } finally {
    await close();
  }
});

test("Tier 1 episodic ring (16/24h), change-gated private chat injection (<=180 tokens), zero frozenSystem mutation & task/group isolation", async () => {
  let fakeNow = Date.parse("2026-12-01T12:00:00Z");
  const { store, engine, makeEmp, close } = await createTownFixture({ now: () => fakeNow });
  try {
    const empId = await makeEmp("小羽", "u1");
    const group = await engine.groups.create(u1, { name: "织星测试镇", employees: [empId] });
    await engine.town.getSnapshot(u1, group.id);

    // Push 20 entries: ring buffer must cap at 16 & expire old ones
    for (let i = 0; i < 20; i++) {
      await appendEpisodicEntry(
        store,
        empId,
        { groupId: group.id, kind: "activity", zone: "tavern", summary: `在星辉酒馆喝第 ${i + 1} 杯拿铁` },
        { now: fakeNow + i * 1000 },
      );
    }
    const entries = await getEpisodicEntries(store, empId, { now: fakeNow + 25_000, groupId: group.id });
    assert.equal(entries.length, EPISODIC_MAX_ENTRIES);
    assert.match(entries[0].summary, /第 20 杯/);

    // 1) First injection succeeds, includes active 1-line personal life beat, and stays <= 180 tokens
    const life = await ensureNpcLifeState(store, empId, { now: fakeNow + 30_000 });
    const first = await buildTownChatContext(store, {
      employeeId: empId,
      sessionId: "sess_private_1",
      userText: "最近工作室怎么样呀？",
      now: fakeNow + 30_000,
    });
    assert(first.length > 0, "first private turn should inject studio context");
    assert(first.includes(life.currentBeat), "private 1v1 chat context should inject 1-line personal life beat");
    assert(estimate(first) <= TOWN_CHAT_MAX_TOKENS, `token estimate ${estimate(first)} exceeded ${TOWN_CHAT_MAX_TOKENS}`);

    // 2) Rapid turn 1 minute later with NO zone/episodic/rumor/life change -> change-gated to empty!
    const rapid = await buildTownChatContext(store, {
      employeeId: empId,
      sessionId: "sess_private_1",
      userText: "那你晚点想喝啥？",
      now: fakeNow + 90_000,
    });
    assert.equal(rapid, "", "unchanged rapid turn within 15 min must be change-gated to empty string");

    // 3) New episodic event breaks change-gate immediately!
    await appendEpisodicEntry(
      store,
      empId,
      { groupId: group.id, kind: "encounter", zone: "plaza", summary: "在休息区偶遇同事聊起新需求" },
      { now: fakeNow + 100_000 },
    );
    const afterEvent = await buildTownChatContext(store, {
      employeeId: empId,
      sessionId: "sess_private_1",
      userText: "刚才干嘛去了？",
      now: fakeNow + 110_000,
    });
    assert(afterEvent.includes("休息区偶遇"), "new episodic entry should unlock change-gate");
    assert(estimate(afterEvent) <= TOWN_CHAT_MAX_TOKENS);

    // 4) After >=15 minutes cooldown, re-injects even without new entries
    const afterCooldown = await buildTownChatContext(store, {
      employeeId: empId,
      sessionId: "sess_private_1",
      userText: "回来啦",
      now: fakeNow + 110_000 + TOWN_CHAT_INJECT_COOLDOWN_MS + 1000,
    });
    assert(afterCooldown.length > 0, "should re-inject after 15-min cooldown");

    // 5) Serious work message thins studio context cleanly
    assert.equal(isSeriousWorkMessage("TypeError: Cannot read properties of undefined 帮我排查报错"), true);
    const seriousCtx = await buildTownChatContext(store, {
      employeeId: empId,
      sessionId: "sess_private_serious",
      userText: "线上 502 报错了，帮我排查一下日志",
      now: fakeNow + 120_000,
    });
    assert(seriousCtx.includes("不必主动扯工作室日常"), "serious work prompt should thin casual tone");

    // 6) Real Engine.submitChat integration: private 1v1 chat injects dynamically (never frozenSystem),
    // while group chat and task sessions NEVER receive studio context!
    const seenCalls: Array<{ sessionId: string; system: string; messages: any[] }> = [];
    engine.providers.chat = (async (_model: any, system: string, messages: any[], _tools: any, _sig: any, _emit: any, key: string) => {
      if (system === GROUP_INTENT_SYSTEM) {
        return { role: "assistant", calls: [{ id: "gi", name: "judge_intent", arguments: { intent: "work", teamwork: false, reason: "work" } }] };
      }
      seenCalls.push({ sessionId: key, system, messages: JSON.parse(JSON.stringify(messages)) });
      return { role: "assistant", model: "fixture/model", text: "嗯嗯，刚泡好一杯热的！" };
    }) as any;

    const worker = await engine.employee.for(empId);
    const privateSession = await worker.chat("u1");
    const privateSessionId = privateSession.id;
    await engine.submitChat(privateSessionId, { role: "user", text: "今天在工作室过得怎么样？", actorId: "u1" });
    for (let i = 0; i < 200 && engine.active.size > 0; i++) await sleep(5);

    const privCall = seenCalls.find((c) => c.sessionId === privateSessionId);
    assert(privCall, "private chat should invoke model");
    const privSessionAfter = await store.session(privateSessionId);
    assert(!privSessionAfter.frozenSystem?.includes("此刻工作室正值"), "studio context MUST NEVER touch frozenSystem");
    const privDynamicText = privCall.messages.filter((m) => m.runtime === "dynamic").map((m) => m.text).join("\n");
    assert(privDynamicText.includes("此刻工作室正值"), "private 1v1 chat dynamic tail should include studio context");
    assert(privDynamicText.includes("近况小事："), "private 1v1 chat dynamic tail should include personal life beat");

    // Task session MUST NOT receive studio context
    const taskSession = await store.newSession({
      title: "真实任务会话",
      ownerId: "u1",
      employeeId: empId,
      asyncCoordinator: true, taskId: "t_iso_1",
      scene: "lightweight",
    });
    await engine.submitChat(taskSession.id, { role: "user", text: "执行任务排查", actorId: "u1" });
    for (let i = 0; i < 200 && engine.active.size > 0; i++) await sleep(5);
    const taskCall = seenCalls.find((c) => c.sessionId === taskSession.id);
    assert(taskCall);
    const taskDynamicText = taskCall.messages.filter((m) => m.runtime === "dynamic").map((m) => m.text).join("\n");
    assert(!taskDynamicText.includes("此刻工作室正值"), "task session MUST NEVER receive studio context");

    // Group session MUST NOT receive studio context
    await engine.groups.send(u1, group.id, { text: "@小羽 大家看下这个问题" });
    for (let i = 0; i < 200 && seenCalls.length < 3; i++) await sleep(10);
    for (let i = 0; i < 200 && engine.active.size > 0; i++) await sleep(5);
    const groupCall = seenCalls.find((c) => c.sessionId !== privateSessionId && c.sessionId !== taskSession.id);
    assert(groupCall);
    const groupDynamicText = groupCall.messages.filter((m) => m.runtime === "dynamic").map((m) => m.text).join("\n");
    assert(!groupDynamicText.includes("此刻工作室正值"), "group session MUST NEVER receive private studio context");
  } finally {
    await close();
  }
});

test("asymmetric npc-bond, 1-call encounter drama, 3-hop rumor mutation cap, secret redaction & zero-number dossier", async () => {
  let fakeNow = Date.parse("2026-12-01T14:00:00Z");
  const { store, engine, makeEmp, close } = await createTownFixture({ now: () => fakeNow });
  try {
    const empA = await makeEmp("阿墨", "u1");
    const empB = await makeEmp("林夏", "u1");
    const empC = await makeEmp("顾青", "u1");
    const empD = await makeEmp("周舟", "u1");
    const empE = await makeEmp("苏苏", "u1");
    const group = await engine.groups.create(u1, { name: "八卦试验镇", employees: [empA, empB, empC, empD, empE] });
    await engine.town.getSnapshot(u1, group.id);

    // 1) Secret redaction guard on rumor seeding & sanitizeTownText
    const vaultRedactor = new Redactor();
    vaultRedactor.add("MY_SUPER_VAULT_SECRET_999");
    assert.equal(containsSensitiveSecret("token=sk-1234567890abcdef123456"), true);
    assert.equal(containsSensitiveSecret("Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc12345"), true);
    assert.equal(containsSensitiveSecret("验证码: 482910"), true);
    const cleaned = sanitizeTownText("刚用 MY_SUPER_VAULT_SECRET_999 和 api_key=sk-1234567890abcdef123456 跑测试", 100, vaultRedactor);
    assert(!cleaned.includes("MY_SUPER_VAULT_SECRET_999"));
    assert(!cleaned.includes("sk-1234567890abcdef123456"));

    const flavor = extractSafeWorkFlavor({
      title: "Fix 502 error using password=supersecret",
      text: "https://internal.corp/admin?token=sk-1234567890abcdef123456",
    });
    assert.equal(flavor.icon, "bug_jar");
    assert(!flavor.safeEvent.includes("supersecret"));
    assert(!flavor.safeEvent.includes("internal.corp"));

    // Seed rumor with secret payload -> raw secret MUST be stripped/replaced!
    const secretRumor = await seedTownRumor(store, {
      groupId: group.id,
      truthSeed: "阿墨用 password=topsecret123 和 sk-1234567890abcdef123456 修好了接口",
      flavorTag: "捉虫攻关",
      subjectEmployeeId: empA,
      now: fakeNow,
    });
    assert(secretRumor);
    assert(!secretRumor.truthSeed.includes("topsecret123"));
    assert(!secretRumor.truthSeed.includes("sk-1234567890"));
    assert.equal(secretRumor.holders[empA].hop, 0, "subject holds hop=0 truth");

    // 2) 3-hop rumor mutation cap: A(0) -> B(1) -> C(2) -> D(3) -> E(BLOCKED!)
    const p1 = await propagateTownRumor(store, {
      groupId: group.id,
      rumorId: secretRumor.id,
      fromEmployeeId: empA,
      toEmployeeId: empB,
      mutatedText: "听说阿墨在工坊三下五除二捉住了大怪虫",
      now: fakeNow + 1000,
    });
    assert.equal(p1?.hop, 1);

    const p2 = await propagateTownRumor(store, {
      groupId: group.id,
      rumorId: secretRumor.id,
      fromEmployeeId: empB,
      toEmployeeId: empC,
      mutatedText: "传到广场变成阿墨徒手驯服了一整窝电子怪虫",
      now: fakeNow + 2000,
    });
    assert.equal(p2?.hop, 2);

    const p3 = await propagateTownRumor(store, {
      groupId: group.id,
      rumorId: secretRumor.id,
      fromEmployeeId: empC,
      toEmployeeId: empD,
      mutatedText: "三手版本已经传成阿墨一招秒杀工坊机械巨龙",
      now: fakeNow + 3000,
    });
    assert.equal(p3?.hop, MAX_RUMOR_HOP);

    // Hop 4 MUST be rejected!
    const p4 = await propagateTownRumor(store, {
      groupId: group.id,
      rumorId: secretRumor.id,
      fromEmployeeId: empD,
      toEmployeeId: empE,
      mutatedText: "第四跳不应该发生",
      now: fakeNow + 4000,
    });
    assert.equal(p4, undefined, "rumor propagation MUST hard-cap at hop 3");

    // Subject A still keeps hop=0 truth!
    const board = await loadRumorBoard(store, group.id, fakeNow + 5000);
    const storedRumor = board.rumors.find((r) => r.id === secretRumor.id)!;
    assert.equal(storedRumor.maxHopReached, 3);
    assert.equal(storedRumor.holders[empA].hop, 0);
    assert.equal(storedRumor.holders[empA].versionText, storedRumor.truthSeed);

    // 3) 1-call LLM encounter injects actor personal life beats + produces asymmetric bond impressions
    let llmCalls = 0;
    let lastEncounterPrompt = "";
    engine.providers.chat = (async (_m: any, _sys: string, msgs: any[]) => {
      llmCalls++;
      lastEncounterPrompt = String(msgs?.[0]?.text || "");
      return {
        role: "assistant",
        calls: [
          {
            id: "c_enc",
            name: "emit_encounter",
            arguments: {
              lines: [
                { speakerId: empA, text: "林夏，咖啡吧刚换了水洗埃塞豆，来尝一口？", emote: "coffee" },
                { speakerId: empB, text: "嘴上嫌酸的人明明自己续了两杯吧！", emote: "sparkle" },
                { speakerId: empA, text: "咳，我那是帮老麦试一下萃取温度。", emote: "sweat" },
              ],
              deltaA: 4,
              deltaB: 7,
              impressionA: "嘴上爱揭我老底，其实挺靠谱",
              impressionB: "嘴硬心软的咖啡同好，超有意思",
              momentSummary: "在茶水间咖啡吧围绕新手冲豆互相拆台",
            },
          },
        ],
      };
    }) as any;

    const emitted: any[] = [];
    engine.events.on("event", (e) => emitted.push(e));

    const town = await engine.town.ensureTownState(group.id, fakeNow);
    const wA = await engine.town.ensureNpcWorld(group.id, empA, fakeNow);
    const wB = await engine.town.ensureNpcWorld(group.id, empB, fakeNow);
    const lifeA = await ensureNpcLifeState(store, empA, { now: fakeNow });
    const lifeB = await ensureNpcLifeState(store, empB, { now: fakeNow });
    wA.zone = "tavern";
    wB.zone = "tavern";
    await store.save(NPC_WORLD_STATE_KIND, `g:${group.id}:${empA}`, wA);
    await store.save(NPC_WORLD_STATE_KIND, `g:${group.id}:${empB}`, wB);

    const script = await engine.town.drama.generateEncounter({
      groupId: group.id,
      town,
      townHour: 15,
      actorA: { employeeId: empA, name: "阿墨", soul: await ensureSoul(store, empA, fakeNow), mood: "playful", world: wA, lifeBeat: lifeA.currentBeat, lifeArcId: lifeA.activeArcId },
      actorB: { employeeId: empB, name: "林夏", soul: await ensureSoul(store, empB, fakeNow), mood: "warm", world: wB, lifeBeat: lifeB.currentBeat, lifeArcId: lifeB.activeArcId },
      paused: false,
      userId: "u1",
      verifyState: (exp) => engine.town.verifyStateVersions(group.id, exp),
      onTokensUsed: async () => {},
    });
    assert.equal(llmCalls, 1, "encounter must be generated in 1 single lightweight LLM call");
    assert(lastEncounterPrompt.includes(lifeA.currentBeat), "encounter LLM prompt must include actorA life beat");
    assert(lastEncounterPrompt.includes(lifeB.currentBeat), "encounter LLM prompt must include actorB life beat");
    assert(script && script.source === "llm" && script.lines.length === 3);
    assert(emitted.some((e) => e.type === "npc_encounter_script" && e.data?.script?.id === script.id));

    // Verify asymmetric views persisted in objects("npc-bond")
    const bond = await loadNpcBond(store, group.id, empA, empB);
    assert(bond);
    assert.notEqual(bond.views[empA].affinity, bond.views[empB].affinity, "asymmetric bond affinities should differ");
    assert.equal(bond.views[empA].impression, "嘴上爱揭我老底，其实挺靠谱");
    assert.equal(bond.views[empB].impression, "嘴硬心软的咖啡同好，超有意思");

    // 4) Zero-number Co-op Journal & NPC Dossier (NO raw affinity/valence/arousal/personality IDs!)
    await initEmployeeSoul(store, empA, "u1", fakeNow - 5 * 86_400_000);
    await observeTaskOutcome(store, { employeeId: empA, ownerId: "u1", userId: "u1", outcome: "done", now: fakeNow });
    const dossier = await engine.town.getNpcDossier(u1, group.id, empA);
    const json = JSON.stringify(dossier);
    assert(!json.includes('"affinity"'), "dossier MUST NEVER leak raw affinity");
    assert(!json.includes('"valence"'), "dossier MUST NEVER leak raw valence");
    assert(!json.includes('"arousal"'), "dossier MUST NEVER leak raw arousal");
    assert(!json.includes('"personality"'), "dossier MUST NEVER leak raw personality enum");
    assert(dossier.coopJournal.length >= 2, "coopJournal should list event-driven milestones");
    assert.equal(dossier.npcRelations.length, 1);
    assert.equal(dossier.npcRelations[0].myImpression, "嘴上爱揭我老底，其实挺靠谱");
    assert.equal(dossier.npcRelations[0].theirImpression, "嘴硬心软的咖啡同好，超有意思");
    assert(dossier.episodicHighlights.length >= 1);
  } finally {
    await close();
  }
});

test("stateVersion optimistic lock drops stale in-flight drama without emitting or writing state", async () => {
  let fakeNow = Date.parse("2026-12-01T15:00:00Z");
  const { store, engine, makeEmp, close } = await createTownFixture({ now: () => fakeNow });
  try {
    const empA = await makeEmp("阿蓝", "u1");
    const empB = await makeEmp("阿橙", "u1");
    const group = await engine.groups.create(u1, { name: "并发防撕裂镇", employees: [empA, empB] });
    await engine.town.getSnapshot(u1, group.id);

    const town = await engine.town.ensureTownState(group.id, fakeNow);
    const wA = await engine.town.ensureNpcWorld(group.id, empA, fakeNow);
    const wB = await engine.town.ensureNpcWorld(group.id, empB, fakeNow);

    let releaseLlm!: () => void;
    const llmStarted = new Promise<void>((yes) => {
      engine.providers.chat = (async () => {
        yes();
        await new Promise<void>((r) => { releaseLlm = r; });
        return {
          role: "assistant",
          calls: [
            {
              id: "c_stale",
              name: "emit_encounter",
              arguments: {
                lines: [
                  { speakerId: empA, text: "喷泉边风景真不错，刚才那单挺顺手", emote: "sparkle" },
                  { speakerId: empB, text: "那是，咱俩配合从来没掉过链子", emote: "fire" },
                ],
                momentSummary: "过期剧场不应落库",
              },
            },
          ],
        };
      }) as any;
    });

    const emitted: any[] = [];
    engine.events.on("event", (e) => {
      if (e.type === "npc_encounter_script") emitted.push(e);
    });

    const pending = engine.town.drama.generateEncounter({
      groupId: group.id,
      town,
      townHour: 15,
      actorA: { employeeId: empA, name: "阿蓝", soul: await ensureSoul(store, empA, fakeNow), mood: "content", world: wA },
      actorB: { employeeId: empB, name: "阿橙", soul: await ensureSoul(store, empB, fakeNow), mood: "content", world: wB },
      paused: false,
      userId: "u1",
      verifyState: (exp) => engine.town.verifyStateVersions(group.id, exp),
      onTokensUsed: async () => {},
    });

    await llmStarted;
    // While LLM is in-flight, player opens 1v1 chat with empA -> bumps stateVersion + sets talking_to_player!
    await engine.town.observePrivateChatStart(empA, fakeNow + 500);
    releaseLlm();

    const result = await pending;
    assert.equal(result, undefined, "stale drama MUST be silently dropped on stateVersion mismatch");
    assert.equal(emitted.length, 0, "dropped drama MUST NOT emit SSE event");
    assert.equal(await loadNpcBond(store, group.id, empA, empB), undefined, "dropped drama MUST NOT write npc-bond");
    const epA = await getEpisodicEntries(store, empA, { now: fakeNow + 1000, groupId: group.id });
    assert(!epA.some((e) => e.summary.includes("过期剧场")), "dropped drama MUST NOT write npc-episodic");
  } finally {
    await close();
  }
});

test("LLM banter budget governor (standard 48K/day default, off/eco/standard/vivid), idle=0 tokens, anti-cliché, Dice dedup & 0-token fallback banter", async () => {
  let fakeNow = Date.parse("2026-12-01T16:00:00Z");
  const { store, engine, makeEmp, close } = await createTownFixture({ withModel: false, now: () => fakeNow });
  try {
    assert.equal(DEFAULT_VIVIDNESS_TIER, "standard");
    assert.deepEqual(VIVIDNESS_DAILY_TOKEN_CAPS, {
      off: 0,
      eco: 20_000,
      standard: 48_000,
      vivid: 100_000,
    });
    assert.equal(TIER_COOLDOWN_MS.eco, 210_000);
    assert.equal(TIER_COOLDOWN_MS.standard, 90_000);
    assert.equal(TIER_COOLDOWN_MS.vivid, 45_000);

    const empA = await makeEmp("小茶", "u1");
    const empB = await makeEmp("小咖", "u1");
    const group = await engine.groups.create(u1, { name: "闲聊预算测试工作室", employees: [empA, empB] });

    // Default vividness is standard (48K tokens/day) and residentMode is auto
    const snap = await engine.town.getSnapshot(u1, group.id);
    assert.equal(snap.town.vividness, "standard");
    assert.equal(snap.town.residentMode, "auto");
    assert.equal(snap.town.showResidents, true);
    assert.equal(snap.town.budget.dailyCap, 48_000);
    assert.equal(snap.town.budget.hasLightweightModel, false);
    assert.ok(snap.npcs[0].lifeBeat && [...snap.npcs[0].lifeBeat].length <= LIFE_BEAT_MAX_CHARS);

    // Budget governor unit assertions
    const gov = new TownBudgetGovernor();
    const mockTown: TownState = await engine.town.ensureTownState(group.id, fakeNow);
    assert.equal(gov.canSpend(mockTown, 500, { hasLightweightModel: true, paused: true, now: fakeNow }).ok, false, "paused/idle spends 0 tokens");
    assert.equal(gov.canSpend(mockTown, 500, { hasLightweightModel: false, paused: false, now: fakeNow }).ok, false, "no lightweight model -> fallback");
    assert.equal(gov.canSpend(mockTown, 500, { hasLightweightModel: true, paused: false, now: fakeNow }).ok, true);

    gov.recordUsage(mockTown, 47_800, fakeNow);
    assert.equal(gov.canSpend(mockTown, 500, { hasLightweightModel: true, paused: false, bypassCooldown: true, now: fakeNow }).ok, false, "48K daily cap enforced");

    // Switching tiers & residentMode (and backwards-compatible showResidents) updates cleanly
    const ecoView = await engine.town.updateSettings(u1, group.id, { vividness: "eco", showResidents: false });
    assert.equal(ecoView.vividness, "eco");
    assert.equal(ecoView.showResidents, false);
    assert.equal(ecoView.residentMode, "off");
    assert.equal(ecoView.budget.dailyCap, 20_000);

    const vividView = await engine.town.updateSettings(u1, group.id, { vividness: "vivid" });
    assert.equal(vividView.budget.dailyCap, 100_000);

    const allResView = await engine.town.updateSettings(u1, group.id, { residentMode: "all" });
    assert.equal(allResView.residentMode, "all");
    assert.equal(allResView.showResidents, true);
    const autoResView = await engine.town.updateSettings(u1, group.id, { residentMode: "auto" });
    assert.equal(autoResView.residentMode, "auto");
    assert.equal(autoResView.showResidents, true);

    // Viewport classic/hidden pauses simulation (0 tokens)
    const vpHidden = engine.town.reportViewport("u1", group.id, { hidden: true, mode: "town" });
    assert.equal(vpHidden.paused, true);
    const vpClassic = engine.town.reportViewport("u1", group.id, { hidden: false, mode: "classic" });
    assert.equal(vpClassic.paused, true);
    const vpActive = engine.town.reportViewport("u1", group.id, { hidden: false, mode: "town", visibleZones: ["tavern"] });
    assert.equal(vpActive.paused, false);
    assert.equal(engine.town.isActorInViewport(group.id, empA, "tavern", fakeNow), true);
    assert.equal(engine.town.isActorInViewport(group.id, empA, "altar", fakeNow), false);

    // Silent 0-token fallback to rich personal-life & weather banter templates!
    const soulA = await ensureSoul(store, empA, fakeNow);
    const soulB = await ensureSoul(store, empB, fakeNow);
    const wA = await engine.town.ensureNpcWorld(group.id, empA, fakeNow);
    const wB = await engine.town.ensureNpcWorld(group.id, empB, fakeNow);
    const lifeA = await ensureNpcLifeState(store, empA, { now: fakeNow, personality: soulA.personality });
    const lifeB = await ensureNpcLifeState(store, empB, { now: fakeNow, personality: soulB.personality });
    const zeroTokenEnc = await engine.town.drama.generateEncounter({
      groupId: group.id,
      town: mockTown,
      townHour: 15,
      actorA: { employeeId: empA, name: "小茶", soul: soulA, mood: "content", world: wA, lifeBeat: lifeA.currentBeat, lifeArcId: lifeA.activeArcId },
      actorB: { employeeId: empB, name: "小咖", soul: soulB, mood: "warm", world: wB, lifeBeat: lifeB.currentBeat, lifeArcId: lifeB.activeArcId },
      paused: false,
      userId: "u1",
      verifyState: (exp) => engine.town.verifyStateVersions(group.id, exp),
      onTokensUsed: async () => { throw new Error("must spend 0 tokens without lightweight model"); },
    });
    assert.equal(zeroTokenEnc?.source, "template");
    assert(zeroTokenEnc && zeroTokenEnc.lines.length >= 2);

    // Spot-check weather-aware 0-token solo bubble across special weathers
    const snowLines = [0, 1, 2, 3].map((off) =>
      engine.town.drama.templateStreetBubble(
        { employeeId: empA, name: "小茶", soul: soulA, mood: "warm", world: wA, lifeBeat: lifeA.currentBeat, lifeArcId: lifeA.activeArcId },
        "snow",
        15,
        null,
        off,
      ),
    );
    assert(snowLines.some((l) => l.includes("雪")), "0-token bubble variants should reflect snow weather");
    assert(snowLines.some((l) => l.includes(lifeA.currentBeat.slice(0, 8))), "0-token bubble variants should draw from active personal life beat");

    // Anti-cliché (including AI assistant phrases) & 2-gram Dice similarity checks
    assert.equal(isClicheLine("你好呀！"), true);
    assert.equal(isClicheLine("今天天气真好，一起加油吧"), true);
    assert.equal(isClicheLine("很高兴为您服务，请问还有什么可以帮您？"), true);
    assert.equal(isClicheLine("老麦今天这壶水洗豆香气飘到沙发边了"), false);
    assert(diceSimilarity("在茶水间喝一杯水洗手冲咖啡", "在茶水间喝一杯水洗手冲拿铁") >= 0.7);
    assert(diceSimilarity("在茶水间喝咖啡", "落地窗外飘着温柔的雪花") < 0.2);
  } finally {
    await close();
  }
});

test("disabled side quests (legacy rows ignored safely), trophies (real task anchor), offline briefing & world events", async () => {
  let fakeNow = Date.parse("2026-12-01T08:00:00Z");
  const { store, engine, makeEmp, close } = await createTownFixture({ withModel: false, now: () => fakeNow });
  try {
    const empA = await makeEmp("小橘", "u1");
    const empB = await makeEmp("小风", "u1");
    const group = await engine.groups.create(u1, { name: "全功能测试工作室", employees: [empA, empB] });

    // Seed a legacy side-quest SQLite row + legacy `priority: "side_quest"` NPC state -> MUST NOT crash or preempt!
    await store.save(TOWN_SIDE_QUEST_KIND, `g:${group.id}:sq_legacy`, {
      version: 1,
      id: "sq_legacy",
      groupId: group.id,
      title: "旧记录",
      premise: "旧记录",
      zone: "plaza",
      status: "awaiting_choice",
      assignedEmployeeIds: [empA],
      createdByUserId: "u1",
      createdAt: fakeNow,
      updatedAt: fakeNow,
    });
    const wLegacy = await engine.town.ensureNpcWorld(group.id, empA, fakeNow);
    wLegacy.priority = "side_quest";
    await store.save(NPC_WORLD_STATE_KIND, `g:${group.id}:${empA}`, wLegacy);

    const snap = await engine.town.getSnapshot(u1, group.id);
    assert.deepEqual(snap.sideQuests, [], "snapshots must always return empty sideQuests without crashing on legacy rows");
    assert.deepEqual(snap.tavernTopics, [], "snapshots must always return empty tavernTopics");
    const npcA = snap.npcs.find((n) => n.employeeId === empA);
    assert.notEqual(npcA?.priority, "side_quest", "legacy side_quest priority must auto-reset to autonomous");

    // Disabled service methods throw clean 410 disabled errors
    await assert.rejects(
      () => engine.town.createSideQuest(u1, group.id, { templateIndex: 0 }),
      (err: any) => err?.statusCode === 410 && err?.data?.disabled === true,
    );
    await assert.rejects(
      () => engine.town.chooseSideQuestOption(u1, group.id, "sq_legacy", "a"),
      (err: any) => err?.statusCode === 410 && err?.data?.disabled === true,
    );
    await assert.rejects(
      () => engine.town.startTavernTopic(u1, group.id, { random: true }),
      (err: any) => err?.statusCode === 410 && err?.data?.disabled === true,
    );

    // 2) Work-to-Town Trophy anchored to a real completed task (deduplicated by taskId)
    const workerA = await engine.employee.for(empA);
    await workerA.update((st) => {
      st.tasks.push({
        id: "t_real_web_1",
        title: "制作现代仪表盘网页",
        text: "制作前端 HTML 可视化仪表盘",
        status: "done",
        preview: { url: "/preview/demo" },
        createdAt: fakeNow - 20 * 60_000,
        finishedAt: fakeNow,
        profile: empA,
        cwd: ".",
        owner: { token: "", name: "alice" },
        group: { groupId: group.id, name: group.name, hop: 0, requester: { kind: "user", id: "u1", name: "alice" }, byOwner: true },
      });
    });
    const tr1 = await engine.town.claimTrophy(u1, group.id, { taskId: "t_real_web_1" });
    assert.equal(tr1.icon, "web_frame");
    assert.equal(tr1.taskId, "t_real_web_1");
    assert.equal(tr1.source, "real_task");
    const trDup = await engine.town.claimTrophy(u1, group.id, { taskId: "t_real_web_1" });
    assert.equal(trDup.id, tr1.id, "claiming trophy twice for same taskId should deduplicate");

    // 3) Offline fast-forward (>= 2h offline) dispatches 《工作室简报》 asynchronously in background,
    // emits `town_chronicle` SSE, and writes involved NPCs' episodic ring without blocking getSnapshot!
    fakeNow += 3 * 60 * 60_000; // jump 3 real hours
    const chronicleEvents: any[] = [];
    const onChronEv = (ev: any) => {
      if (ev.type === "town_chronicle") chronicleEvents.push(ev);
    };
    engine.events.on("event", onChronEv);
    const snapBack = await engine.town.getSnapshot(u1, group.id);
    assert.equal(snapBack.groupId, group.id);
    const publishedChronicle = await engine.town.waitForPendingChronicle(group.id);
    engine.events.off("event", onChronEv);
    assert(publishedChronicle, "returning after 3 real hours should publish a Studio Briefing in background");
    assert(
      chronicleEvents.some((e) => e.data?.groupId === group.id && e.data?.chronicle?.id === publishedChronicle.id),
      "background Studio Briefing must push town_chronicle SSE upon completion",
    );
    assert(publishedChronicle.title.includes("工作室简报"));
    assert(publishedChronicle.items.length >= 2);
    const snapAfterChronicle = await engine.town.getSnapshot(u1, group.id);
    assert.equal(snapAfterChronicle.latestChronicle?.id, publishedChronicle.id);
    assert.equal(snapAfterChronicle.unreadChronicle, true);
    const involvedId = publishedChronicle.items[0].involvedEmployeeIds[0];
    if (involvedId) {
      const ep = await getEpisodicEntries(store, involvedId, { now: fakeNow, groupId: group.id });
      assert(ep.some((e) => e.kind === "chronicle"), "briefing item must sync into involved NPC's episodic ring");
    }
    const unreadCheck = await engine.town.getChronicles(u1, group.id);
    assert(unreadCheck.chronicles.length >= 1);
    assert.equal(unreadCheck.unread, true);
    assert(Array.isArray(unreadCheck.moments) && unreadCheck.moments.length >= 1);
    assert(unreadCheck.moments.some((m) => m.kind === "digest" && m.id === `digest:${publishedChronicle.id}`));
    const readChronicles = await engine.town.getChronicles(u1, group.id, { markRead: true });
    assert(readChronicles.chronicles.length >= 1);
    assert.equal(readChronicles.unread, false);

    // 4) Upstream API outage storm -> mist_outage (`storm_fog`)
    engine.town.reportViewport("u1", group.id, { hidden: false, mode: "town" });
    assert.equal(await engine.town.observeUpstreamError({ status: 429, message: "rate limit" }, fakeNow), false);
    assert.equal(await engine.town.observeUpstreamError({ status: 503, message: "upstream unavailable" }, fakeNow + 10_000), true);
    const afterStorm = await engine.town.ensureTownState(group.id, fakeNow + 10_000);
    assert.equal(afterStorm.activeEvent?.kind, "mist_outage");
    assert.equal(afterStorm.weather, "storm_fog");

    // 5) 3 consecutive task completions -> Harvest Fireworks (`harvest_fireworks`)
    for (let i = 1; i <= 3; i++) {
      const tid = `t_combo_${i}`;
      await workerA.update((st) => {
        st.tasks.push({
          id: tid,
          title: `连捷金单 ${i}`,
          text: `修复第 ${i} 个问题`,
          status: "running",
          createdAt: fakeNow + i * 1000,
          profile: empA,
          cwd: ".",
          owner: { token: "", name: "alice" },
          group: { groupId: group.id, name: group.name, hop: 0, requester: { kind: "user", id: "u1", name: "alice" }, byOwner: true },
        });
      });
      await engine.town.observeEmployeeChanged(empA, fakeNow + i * 1000 + 100);
      await workerA.update((st) => {
        const t = st.tasks.find((x) => x.id === tid)!;
        t.status = "done";
        t.finishedAt = fakeNow + i * 1000 + 500;
      });
      await engine.town.observeEmployeeChanged(empA, fakeNow + i * 1000 + 500);
    }
    const afterCombo = await engine.town.ensureTownState(group.id, fakeNow + 5000);
    assert.equal(afterCombo.activeEvent?.kind, "harvest_fireworks");
    assert.equal(afterCombo.activeEvent?.effect, "fireworks");
  } finally {
    await close();
  }
});

test("SSE WORLD_EPHEMERAL skips replay log & respects town subscribe filter while reliable drama replays cleanly", async () => {
  assert(WORLD_EPHEMERAL.has("npc_intent"));
  assert(!WORLD_EPHEMERAL.has("npc_encounter_script"));

  const principals: Record<string, any> = {
    a: { hash: "h-a", user: { id: "u1", role: "operator" }, csrf: "c1" },
  };
  const auth = {
    events: new EventEmitter(),
    authenticate: (t: string) => principals[t] || null,
    resolveHash: (h: string) => Object.values(principals).find((p) => p.hash === h) || null,
  };
  const engine = { events: new EventEmitter() };
  const hub = new EventsSocket(engine as any, auth as any, () => true, { heartbeatMs: 3600000, coalesceMs: 5 });

  const openClient = async (query = "") => {
    const p = principals.a;
    const { ticket } = await hub.ticket(p);
    const request = {
      url: "http://local/api/events?ticket=" + ticket + query,
      headers: new Headers({ origin: "http://local", cookie: "vega_session=a" }),
    };
    await hub.authorize(request, true);
    const channel = new SseChannel({ lanes: 3 });
    const sent: any[] = [];
    const state = { buffered: 0 };
    const sink = () => ({
      write(chunk: string) {
        for (const block of chunk.split("\n\n")) {
          if (block.startsWith("data: ")) sent.push(JSON.parse(block.slice(6)));
        }
        return true;
      },
      end() {},
      buffered: () => state.buffered,
      onclose() {},
    });
    channel.attach(0, sink());
    const socket = wire(channel, request);
    await hub.open(socket, p);
    return { sent, state, channel };
  };

  try {
    const watchingTown = await openClient("&town=g1");
    const classicMode = await openClient("&town=none");

    // 1) Emit high-freq ephemeral npc_intent: must NOT enter hub.log or bump hub.seq!
    engine.events.emit("event", {
      type: "npc_intent",
      data: { groupId: "g1", townHour: 10, townDay: 1, dayPhase: "day", weather: "sun", intents: [] },
    });
    // Also emit for another group g2 (filtered out for watchingTown which subscribed to g1)
    engine.events.emit("event", {
      type: "npc_intent",
      data: { groupId: "g2", townHour: 10, townDay: 1, dayPhase: "day", weather: "sun", intents: [] },
    });
    await sleep(15);

    assert.equal(hub.seq, 0, "ephemeral npc_intent must NOT bump global seq");
    assert.equal(hub.log.length, 0, "ephemeral npc_intent must NOT occupy 5000-msg replay buffer");
    assert.equal(watchingTown.sent.filter((m) => m.type === "npc_intent").length, 1);
    assert.equal(watchingTown.sent.find((m) => m.type === "npc_intent").data.groupId, "g1");
    assert.equal(classicMode.sent.filter((m) => m.type === "npc_intent").length, 0, "classic mode (?town=none) skips high-freq npc_intent");

    // 2) Reliable drama event enters replay buffer AND reaches both clients even when buffered is 300KB (>256KB ephemeral line)
    watchingTown.state.buffered = 300 * 1024;
    engine.events.emit("event", {
      type: "npc_intent",
      data: { groupId: "g1", townHour: 11, townDay: 1, dayPhase: "day", weather: "sun", intents: [] },
    });
    engine.events.emit("event", {
      type: "npc_encounter_script",
      data: { groupId: "g1", script: { id: "enc_rel_1", lines: [] } },
    });
    await sleep(15);
    assert.equal(watchingTown.sent.filter((m) => m.type === "npc_intent").length, 1, "ephemeral intent sheds above 256KB");
    assert.equal(hub.seq, 1, "reliable encounter increments seq");
    assert.equal(hub.log.length, 1, "reliable encounter enters replay log");
    assert.equal(watchingTown.sent.filter((m) => m.type === "npc_encounter_script").length, 1, "reliable drama NEVER dropped at 300KB");
  } finally {
    hub.closeAll();
  }
});

test("HTTP /api/groups/:id/town/* auth, RBAC (operator vs viewer vs non-member), board-post, and handleLockLost", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vega-town-http-"));
  const dbPath = join(dir, "town.db");
  const token = randomBytes(32).toString("base64url");
  const savedEnv = {
    VEGA_DB: process.env.VEGA_DB,
    VEGA_TOKEN: process.env.VEGA_TOKEN,
    VEGA_CHROMIUM_EXTERNAL: process.env.VEGA_CHROMIUM_EXTERNAL,
    VEGA_CLOUD_ISOLATION: process.env.VEGA_CLOUD_ISOLATION,
    VEGA_PUBLIC_URL: process.env.VEGA_PUBLIC_URL,
  };
  process.env.VEGA_DB = dbPath;
  process.env.VEGA_TOKEN = token;
  process.env.VEGA_CHROMIUM_EXTERNAL = "1";
  delete process.env.VEGA_CLOUD_ISOLATION;
  delete process.env.VEGA_PUBLIC_URL;

  const application = await initialize("", "");
  application.engine.employee.closed = true;
  const h3App = createApp();
  h3App.use(authMiddleware);
  h3App.use("/api", apiHandler);
  const server = createServer(toNodeListener(h3App));
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((yes) => server.close(() => yes()));
    application.eventsSocket.closeAll();
    application.clientSockets.closeAll();
    await application.browserLive.close();
    await application.headless.close();
    await application.engine.close();
    await application.store.close();
    await rm(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const req = async (path: string, method = "GET", body?: unknown, auth?: { cookie: string; csrf: string }) => {
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: {
        Origin: base,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(auth ? { Cookie: auth.cookie, "X-CSRF-Token": auth.csrf } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, json, res };
  };

  // Setup admin, operator member, viewer member, and outsider operator
  const setup = await req("/auth/setup", "POST", { setupToken: token, username: "admin", password: "admin-password-123" });
  assert.equal(setup.status, 200);
  const admin = { cookie: setup.res.headers.get("set-cookie")!.split(";")[0], csrf: setup.json.csrfToken, id: setup.json.user.id };

  const mkUser = async (username: string, role: string) => {
    const created = await req("/users", "POST", { username, password: "user-password-123", role }, admin);
    assert.equal(created.status, 200);
    const login = await req("/auth/login", "POST", { username, password: "user-password-123" });
    assert.equal(login.status, 200);
    return { cookie: login.res.headers.get("set-cookie")!.split(";")[0], csrf: login.json.csrfToken, id: login.json.user.id };
  };

  const op = await mkUser("op_member", "operator");
  const viewer = await mkUser("viewer_member", "viewer");
  const outsider = await mkUser("outsider_op", "operator");

  // Operator creates employee & group with viewer invited
  const empRes = await req("/employees", "POST", { name: "星骑士" }, op);
  assert.equal(empRes.status, 200);
  const empId = empRes.json.id;

  const grpRes = await req("/groups", "POST", { name: "织星前哨镇", bulletin: "星骑士负责写代码", users: [viewer.id], employees: [empId] }, op);
  assert.equal(grpRes.status, 200);
  const gid = grpRes.json.id;

  // 1) Unauthenticated -> 401
  assert.equal((await req(`/groups/${gid}/town/snapshot`)).status, 401);

  // 2) Operator member -> full access (NEVER 403 Administrator permission required!)
  const opSnap = await req(`/groups/${gid}/town/snapshot`, "GET", undefined, op);
  assert.equal(opSnap.status, 200);
  assert.equal(opSnap.json.groupId, gid);
  assert.equal(opSnap.json.town.vividness, "standard");
  assert.equal(opSnap.json.town.budget.dailyCap, 48_000);
  assert.equal(opSnap.json.town.layoutSeed, 0);
  assert.deepEqual(opSnap.json.sideQuests, []);
  assert.deepEqual(opSnap.json.tavernTopics, []);
  assert.equal(opSnap.json.npcs.length, 1);
  assert.ok(typeof opSnap.json.npcs[0].lifeBeat === "string" && opSnap.json.npcs[0].lifeBeat.length > 0);

  const opSettings = await req(`/groups/${gid}/town/settings`, "POST", { vividness: "eco", layoutSeed: 123, randomizeLayout: true }, op);
  assert.equal(opSettings.status, 200);
  assert.equal(opSettings.json.vividness, "eco");
  assert.equal(opSettings.json.budget.dailyCap, 20_000);
  assert.equal(opSettings.json.layoutSeed, 0);

  const opVp = await req(`/groups/${gid}/town/viewport`, "POST", { visibleZones: ["plaza", "tavern"], hidden: false }, op);
  assert.equal(opVp.status, 200);
  assert.equal(opVp.json.ok, true);

  // Force NPC into scheduled_rest (before board-post triggers async group turns) to verify wake HTTP API & SSE delivery
  const rawNpcWorld = await application.store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${gid}:${empId}`);
  assert(rawNpcWorld);
  rawNpcWorld.zone = "bedroom";
  rawNpcWorld.slotId = "bedroom_bed_1";
  rawNpcWorld.activity = "sleep";
  rawNpcWorld.priority = "scheduled_rest";
  rawNpcWorld.restState = "sleep";
  rawNpcWorld.bedId = "bed_1";
  rawNpcWorld.wakeOverrideUntil = undefined;
  await application.store.save(NPC_WORLD_STATE_KIND, `g:${gid}:${empId}`, rawNpcWorld);

  const wakeEvents: any[] = [];
  const onWakeEv = (ev: any) => wakeEvents.push(ev);
  application.engine.events.on("event", onWakeEv);
  const opWake = await req(
    `/groups/${gid}/town/npcs/${empId}/wake`,
    "POST",
    { reason: "上线前检查", durationMs: 45 * 60_000 },
    op,
  );
  application.engine.events.off("event", onWakeEv);
  assert.equal(opWake.status, 200);
  assert.equal(opWake.json.ok, true);
  assert.equal(opWake.json.woken, true);
  assert.equal(opWake.json.employeeId, empId);
  assert.equal(opWake.json.restState, "none");
  assert.equal(opWake.json.bedId, null);
  assert.equal(opWake.json.zone, "workshop");
  assert.equal(opWake.json.activity, "work_desk");
  assert.ok(typeof opWake.json.wakeOverrideUntil === "number" && opWake.json.wakeOverrideUntil > Date.now());
  assert.ok(wakeEvents.some((e) => e.type === "npc_intent" && e.data?.groupId === gid));
  assert.ok(wakeEvents.some((e) => e.type === "npc_bubble" && e.data?.groupId === gid));

  const opWakeAll = await req(`/groups/${gid}/town/wake-all`, "POST", { reason: "早会" }, op);
  assert.equal(opWakeAll.status, 200);
  assert.equal(opWakeAll.json.ok, true);

  const opBoard = await req(`/groups/${gid}/town/board-post`, "POST", { text: "帮我看看今天有什么新活", targetEmployeeIds: [empId] }, op);
  assert.equal(opBoard.status, 200);
  assert.equal(opBoard.json.gatherReaction.phase, "gather");
  assert(opBoard.json.seq >= 1);

  const opDossier = await req(`/groups/${gid}/town/npcs/${empId}/dossier`, "GET", undefined, op);
  assert.equal(opDossier.status, 200);
  assert.equal(opDossier.json.employeeId, empId);
  assert.ok(typeof opDossier.json.restState === "string");
  assert.ok(typeof opDossier.json.lifeBeat === "string" && opDossier.json.lifeBeat.length > 0);
  assert(!JSON.stringify(opDossier.json).includes('"affinity"'));

  // Disabled endpoints: GET /side-quests -> [], POST /side-quests & /choose & /tavern-topic -> 410 Gone
  const opSqList = await req(`/groups/${gid}/town/side-quests`, "GET", undefined, op);
  assert.equal(opSqList.status, 200);
  assert.deepEqual(opSqList.json, []);
  const opSq = await req(`/groups/${gid}/town/side-quests`, "POST", { templateIndex: 1 }, op);
  assert.equal(opSq.status, 410);
  assert.equal(opSq.json?.data?.disabled, true);
  const opChoice = await req(`/groups/${gid}/town/side-quests/sq_legacy/choose`, "POST", { option: "a" }, op);
  assert.equal(opChoice.status, 410);
  assert.equal(opChoice.json?.data?.disabled, true);

  const opClaimTrophy = await req(`/groups/${gid}/town/trophies`, "POST", { title: "首单纪念", icon: "coffee_crown", employeeIds: [empId] }, op);
  assert.equal(opClaimTrophy.status, 200);
  const opTrophies = await req(`/groups/${gid}/town/trophies`, "GET", undefined, op);
  assert.equal(opTrophies.status, 200);
  assert(opTrophies.json.length >= 1);

  const opTopic = await req(`/groups/${gid}/town/tavern-topic`, "POST", { random: true }, op);
  assert.equal(opTopic.status, 410);
  assert.equal(opTopic.json?.data?.disabled, true);

  const opChron = await req(`/groups/${gid}/town/chronicles`, "GET", undefined, op);
  assert.equal(opChron.status, 200);
  assert(Array.isArray(opChron.json.chronicles));
  assert.equal(typeof opChron.json.unread, "boolean");
  assert(Array.isArray(opChron.json.moments));
  assert(Array.isArray(opChron.json.memberSummaries));
  assert.equal(opChron.json.memberSummaries.length, 1);
  assert.equal(typeof opChron.json.stats?.completedToday, "number");
  assert.equal(typeof opChron.json.stats?.dayKey, "string");
  assert(opChron.json.moments.some((m: any) => m.kind === "trophy"), "claimed trophy should surface in moments");

  const opChronFiltered = await req(`/groups/${gid}/town/chronicles?days=7&limit=10&employeeId=${empId}`, "GET", undefined, op);
  assert.equal(opChronFiltered.status, 200);
  assert(opChronFiltered.json.moments.length <= 10);
  assert.equal(opChronFiltered.json.memberSummaries.length, 1);

  // 3) Viewer member -> read & viewport ALLOWED, mutations DENIED (403)!
  assert.equal((await req(`/groups/${gid}/town/snapshot`, "GET", undefined, viewer)).status, 200);
  const viewerChron = await req(`/groups/${gid}/town/chronicles`, "GET", undefined, viewer);
  assert.equal(viewerChron.status, 200);
  assert(Array.isArray(viewerChron.json.moments));
  assert(Array.isArray(viewerChron.json.chronicles));
  assert.equal((await req(`/groups/${gid}/town/viewport`, "POST", { visibleZones: ["plaza"] }, viewer)).status, 200);
  assert.equal((await req(`/groups/${gid}/town/settings`, "POST", { vividness: "off" }, viewer)).status, 403);
  assert.equal((await req(`/groups/${gid}/town/board-post`, "POST", { text: "viewer post" }, viewer)).status, 403);
  assert.equal((await req(`/groups/${gid}/town/tavern-topic`, "POST", { random: true }, viewer)).status, 403);
  assert.equal((await req(`/groups/${gid}/town/side-quests`, "POST", {}, viewer)).status, 403);
  assert.equal((await req(`/groups/${gid}/town/npcs/${empId}/wake`, "POST", { reason: "viewer wake" }, viewer)).status, 403);
  assert.equal((await req(`/groups/${gid}/town/wake-all`, "POST", {}, viewer)).status, 403);

  // 4) Outsider non-member -> denied!
  const outSnap = await req(`/groups/${gid}/town/snapshot`, "GET", undefined, outsider);
  assert(outSnap.status >= 400, `non-member must be rejected, got ${outSnap.status}`);
  const outChron = await req(`/groups/${gid}/town/chronicles`, "GET", undefined, outsider);
  assert(outChron.status >= 400, `non-member chronicles must be rejected, got ${outChron.status}`);
  const outWake = await req(`/groups/${gid}/town/npcs/${empId}/wake`, "POST", {}, outsider);
  assert(outWake.status >= 400, `non-member wake must be rejected, got ${outWake.status}`);

  // 5) SSE eventAllowed checks group membership accurately
  assert.equal(await eventAllowed({ id: op.id, role: "operator" } as any, { type: "npc_intent", data: { groupId: gid } }), true);
  assert.equal(await eventAllowed({ id: viewer.id, role: "viewer" } as any, { type: "npc_encounter_script", data: { groupId: gid } }), true);
  assert.equal(await eventAllowed({ id: outsider.id, role: "operator" } as any, { type: "npc_intent", data: { groupId: gid } }), false);

  // 6) handleLockLost closes town simulation cleanly
  let townClosed = false;
  handleLockLost(
    {
      lockLost: false,
      engine: {
        employee: { close() {} },
        town: { close() { townClosed = true; } },
      },
    },
    "test lock lost",
  );
  assert.equal(townClosed, true);
});

test("chronicles returns zero-token Moments feed with task cards, recurring filtering, secret redaction, privacy isolation & empty group safety", async () => {
  // 2026-12-08 15:00 CST (07:00 UTC)
  const fakeNow = Date.parse("2026-12-08T07:00:00Z");
  const { store, engine, makeEmp, close } = await createTownFixture({
    withModel: true,
    now: () => fakeNow,
  });
  let llmCalls = 0;
  engine.providers.chat = (async () => {
    llmCalls += 1;
    return { role: "assistant", text: "ok" };
  }) as any;
  try {
    // 1) Empty group (0 employees, 0 tasks, 0 chronicles) -> clean empty payload, zero crashes
    const emptyGroup = await engine.groups.create(u1, { name: "空工作室", employees: [] });
    const emptyRes = await engine.town.getChronicles(u1, emptyGroup.id);
    assert.deepEqual(emptyRes.chronicles, []);
    assert.equal(emptyRes.unread, false);
    assert.deepEqual(emptyRes.moments, []);
    assert.deepEqual(emptyRes.memberSummaries, []);
    assert.deepEqual(emptyRes.stats, {
      completedToday: 0,
      runningCount: 0,
      attentionCount: 0,
      totalTasks: 0,
      totalMoments: 0,
      dayKey: "2026-12-08",
    });

    // 2) Active group + separate group for strict isolation checks
    const empA = await makeEmp("阿橙", "u1");
    const empB = await makeEmp("阿青", "u1");
    const empC = await makeEmp("阿休", "u1");
    const groupA = await engine.groups.create(u1, { name: "核心研发群", employees: [empA, empB, empC] });
    const groupB = await engine.groups.create(u1, { name: "保密外群", employees: [empA] });

    const reqMetaA = {
      groupId: groupA.id,
      name: groupA.name,
      hop: 0,
      requester: { kind: "user" as const, id: "u1", name: "alice" },
      byOwner: true,
    };
    const reqMetaB = {
      groupId: groupB.id,
      name: groupB.name,
      hop: 0,
      requester: { kind: "user" as const, id: "u1", name: "alice" },
      byOwner: true,
    };

    const workerA = await engine.employee.for(empA);
    const workerB = await engine.employee.for(empB);

    await workerA.update((st) => {
      st.tasks.push(
        // Completed today with markdown, deliverables (deduped with stepOutputs), and token-bearing URL + secret
        {
          id: "t_done_today",
          title: "整理 Q4 性能周报",
          text: "汇总接口耗时并输出周报",
          status: "done",
          summary: "## 结论\n**P99 降低 35%**，详情见 [周报](https://internal.example.com/r?token=TOPSECRET_URL) sk-liveSecretKey1234567890",
          deliverableFiles: [{ name: "report.pdf", blobId: "blob_1" }],
          preview: { title: "Q4 性能看板", url: "/p/1" },
          stepOutputs: [
            { step: 1, label: "导出图表", text: "生成 4 张对比图", files: [{ name: "report.pdf", blobId: "blob_1" }, { name: "chart.png", blobId: "blob_2" }], at: fakeNow - 25 * 60_000 },
          ],
          plan: [
            { title: "拉取指标", status: "completed" },
            { title: "生成图表", status: "completed" },
            { title: "撰写总结", status: "completed" },
          ],
          createdAt: fakeNow - 60 * 60_000,
          finishedAt: fakeNow - 10 * 60_000,
          profile: empA,
          cwd: ".",
          owner: { token: "", name: "alice" },
          group: reqMetaA,
        },
        // Completed yesterday (within 7 days, NOT completedToday)
        {
          id: "t_done_yesterday",
          title: "升级依赖包",
          text: "升级 Vite 到最新版本",
          status: "done",
          result: "已完成升级并通过全部单测",
          createdAt: fakeNow - 26 * 60 * 60_000,
          finishedAt: fakeNow - 25 * 60 * 60_000,
          profile: empA,
          cwd: ".",
          owner: { token: "", name: "alice" },
          group: reqMetaA,
        },
        // Completed 20 days ago (outside default 7-day window!)
        {
          id: "t_done_old",
          title: "陈年归档任务",
          text: "二十天前的任务",
          status: "done",
          createdAt: fakeNow - 21 * 86_400_000,
          finishedAt: fakeNow - 20 * 86_400_000,
          profile: empA,
          cwd: ".",
          owner: { token: "", name: "alice" },
          group: reqMetaA,
        },
        // Recurring schedule template shell (da5990d) -> MUST BE SKIPPED
        {
          id: "t_sched_tpl",
          title: "每日站点巡检模板",
          text: "每天定时检查站点状态",
          status: "deferred",
          schedule: { at: fakeNow + 3600_000, repeat: { every: "day" }, request: "每天检查" } as any,
          createdAt: fakeNow - 3 * 86_400_000,
          profile: empA,
          cwd: ".",
          owner: { token: "", name: "alice" },
          group: reqMetaA,
        },
        // Silent no-op recurring child run -> MUST BE SKIPPED
        {
          id: "t_sched_silent",
          title: "每日站点巡检",
          templateTitle: "每日站点巡检模板",
          text: "执行巡检",
          status: "done",
          scheduleTemplateId: "t_sched_tpl",
          runSeq: 4,
          silent: true,
          delivered: false,
          createdAt: fakeNow - 2 * 60 * 60_000,
          finishedAt: fakeNow - 110 * 60_000,
          profile: empA,
          cwd: ".",
          owner: { token: "", name: "alice" },
          group: reqMetaA,
        },
        // Delivered recurring child run -> MUST BE INCLUDED
        {
          id: "t_sched_delivered",
          title: "每日站点巡检",
          templateTitle: "每日站点巡检模板",
          text: "执行巡检",
          status: "done",
          summary: "发现 CDN 缓存命中率下降 8%，已生成告警简报",
          scheduleTemplateId: "t_sched_tpl",
          runSeq: 5,
          silent: false,
          delivered: true,
          scheduleFiredAt: fakeNow - 40 * 60_000,
          createdAt: fakeNow - 40 * 60_000,
          finishedAt: fakeNow - 35 * 60_000,
          profile: empA,
          cwd: ".",
          owner: { token: "", name: "alice" },
          group: reqMetaA,
        },
        // Other-group task -> MUST NEVER LEAK
        {
          id: "t_other_group",
          title: "SECRET_OTHER_GROUP_TASK",
          text: "保密外群机密任务内容",
          status: "done",
          summary: "LEAK_OTHER_GROUP",
          createdAt: fakeNow - 15 * 60_000,
          finishedAt: fakeNow - 12 * 60_000,
          profile: empA,
          cwd: ".",
          owner: { token: "", name: "alice" },
          group: reqMetaB,
        },
        // Private non-group task (no `group` field) -> MUST NEVER LEAK
        {
          id: "t_private_1v1",
          title: "SECRET_PRIVATE_TASK",
          text: "用户私聊布置的个人任务",
          status: "done",
          summary: "LEAK_PRIVATE_TASK",
          createdAt: fakeNow - 15 * 60_000,
          finishedAt: fakeNow - 11 * 60_000,
          profile: empA,
          cwd: ".",
          owner: { token: "", name: "alice" },
        },
      );
    });

    await workerB.update((st) => {
      st.tasks.push(
        // Running task with plan + progress array
        {
          id: "t_running_b",
          title: "重构消息检索索引",
          text: "优化中文分词查询",
          status: "running",
          plan: [
            { title: "梳理表结构", status: "completed" },
            { title: "写入倒排索引", status: "in_progress" },
            { title: "压测验证", status: "pending" },
          ],
          progress: [{ text: "正在批量构建历史索引分片", at: fakeNow - 3 * 60_000 }],
          createdAt: fakeNow - 30 * 60_000,
          profile: empB,
          cwd: ".",
          owner: { token: "", name: "alice" },
          group: reqMetaA,
        },
        // Attention task (approval) — even if created > 7 days ago, open tasks MUST remain visible!
        {
          id: "t_approval_b",
          title: "上线数据库索引变更",
          text: "申请在生产库执行迁移",
          status: "approval",
          approval: "确认在低峰期执行 CREATE INDEX password=hunter2",
          createdAt: fakeNow - 10 * 86_400_000,
          profile: empB,
          cwd: ".",
          owner: { token: "", name: "alice" },
          group: reqMetaA,
        },
        // Failed task with noisy stack trace -> stack trace must be stripped!
        {
          id: "t_failed_b",
          title: "同步外部财务账单",
          text: "拉取账单 CSV",
          status: "failed",
          error: "上游接口超时 504\n    at fetchBill (server/bill.ts:42:11)\n    at run (server/worker.ts:99:5)",
          createdAt: fakeNow - 90 * 60_000,
          finishedAt: fakeNow - 80 * 60_000,
          profile: empB,
          cwd: ".",
          owner: { token: "", name: "alice" },
          group: reqMetaA,
        },
      );
    });

    // Seed mirrored 2-person encounter -> should dedupe into 1 card with peer like + comment!
    await appendEpisodicEntry(
      store,
      empA,
      { groupId: groupA.id, kind: "encounter", zone: "tavern", summary: "和阿青在茶水间聊了聊索引分片思路", peers: [empB] },
      { now: fakeNow - 5 * 60_000 },
    );
    await appendEpisodicEntry(
      store,
      empB,
      { groupId: groupA.id, kind: "encounter", zone: "tavern", summary: "阿橙顺手分享了压测脚本模板，省了不少事", peers: [empA] },
      { now: fakeNow - 4 * 60_000 },
    );
    // Seed private 1v1 chat_note (no groupId AND with groupId) -> MUST NEVER LEAK!
    await appendEpisodicEntry(
      store,
      empA,
      { kind: "chat_note", summary: "SECRET_PRIVATE_CHAT_1V1_NOTE" },
      { now: fakeNow - 2 * 60_000 },
    );
    await appendEpisodicEntry(
      store,
      empA,
      { groupId: groupA.id, kind: "chat_note", summary: "SECRET_GROUP_TAGGED_CHAT_NOTE" },
      { now: fakeNow - 2 * 60_000 },
    );
    // Seed other-group episodic entry -> MUST NEVER LEAK!
    await appendEpisodicEntry(
      store,
      empA,
      { groupId: groupB.id, kind: "activity", zone: "plaza", summary: "SECRET_OTHER_GROUP_EPISODIC" },
      { now: fakeNow - 2 * 60_000 },
    );

    const res = await engine.town.getChronicles(u1, groupA.id);
    assert.equal(llmCalls, 0, "Moments synthesis MUST spend zero LLM tokens");

    // Chronological newest-first order
    for (let i = 1; i < res.moments.length; i++) {
      assert(res.moments[i - 1].ts >= res.moments[i].ts, "moments must be sorted newest-first");
    }

    // Privacy & redaction checks across entire serialized response
    const wire = JSON.stringify(res);
    assert(!wire.includes("SECRET_OTHER_GROUP_TASK"));
    assert(!wire.includes("LEAK_OTHER_GROUP"));
    assert(!wire.includes("SECRET_PRIVATE_TASK"));
    assert(!wire.includes("LEAK_PRIVATE_TASK"));
    assert(!wire.includes("SECRET_PRIVATE_CHAT_1V1_NOTE"));
    assert(!wire.includes("SECRET_GROUP_TAGGED_CHAT_NOTE"));
    assert(!wire.includes("SECRET_OTHER_GROUP_EPISODIC"));
    assert(!wire.includes("TOPSECRET_URL"));
    assert(!wire.includes("sk-liveSecretKey1234567890"));
    assert(!wire.includes("hunter2"));
    assert(!wire.includes("fetchBill (server/bill.ts"));
    assert(!/"(?:affinity|valence|arousal|personality)"\s*:/.test(wire), "never leak raw numeric soul/bond fields");

    // Excluded tasks: recurring template, silent child run, 20-day-old ended task
    const taskIds = new Set(res.moments.filter((m) => m.task).map((m) => m.task!.id));
    assert(!taskIds.has("t_sched_tpl"), "recurring template shell must be excluded");
    assert(!taskIds.has("t_sched_silent"), "silent recurring child run must be excluded");
    assert(!taskIds.has("t_done_old"), "ended task older than 7-day window must be excluded");

    // Included tasks: done today, done yesterday, delivered recurring run, running, old open approval, failed
    assert(taskIds.has("t_done_today"));
    assert(taskIds.has("t_done_yesterday"));
    assert(taskIds.has("t_sched_delivered"));
    assert(taskIds.has("t_running_b"));
    assert(taskIds.has("t_approval_b"), "open attention task older than 7 days must still stay visible");
    assert(taskIds.has("t_failed_b"));

    // Detailed card checks
    const doneToday = res.moments.find((m) => m.task?.id === "t_done_today")!;
    assert.equal(doneToday.kind, "task_done");
    assert.equal(doneToday.tag, "完成交付");
    assert.equal(doneToday.dayKey, "2026-12-08");
    assert.equal(doneToday.task!.statusLabel, "已完成");
    assert.equal(doneToday.task!.artifactCount, 3, "report.pdf deduped + chart.png + preview = 3");
    assert.equal(doneToday.task!.canOpen, true);
    assert(doneToday.task!.stepInfo?.includes("3/3"));
    assert(doneToday.task!.summary?.includes("P99 降低 35%"));
    assert(doneToday.task!.summary?.includes("周报"));
    assert(!doneToday.likes, "never fabricate likes on task cards");

    const schedDelivered = res.moments.find((m) => m.task?.id === "t_sched_delivered")!;
    assert.equal(schedDelivered.kind, "task_done");
    assert.equal(schedDelivered.tag, "定时交付");
    assert.equal(schedDelivered.task!.statusLabel, "已交付");
    assert.equal(schedDelivered.task!.scheduleTemplateId, "t_sched_tpl");
    assert.equal(schedDelivered.task!.runSeq, 5);
    assert(schedDelivered.text.includes("第 5 次"));

    const runningCard = res.moments.find((m) => m.task?.id === "t_running_b")!;
    assert.equal(runningCard.kind, "task_running");
    assert.equal(runningCard.tag, "推进中");
    assert(runningCard.task!.stepInfo?.includes("1/3"));

    const approvalCard = res.moments.find((m) => m.task?.id === "t_approval_b")!;
    assert.equal(approvalCard.kind, "task_attention");
    assert.equal(approvalCard.tag, "待确认");
    assert.equal(approvalCard.task!.statusLabel, "待你确认");

    const failedCard = res.moments.find((m) => m.task?.id === "t_failed_b")!;
    assert.equal(failedCard.kind, "task_failed");
    assert.equal(failedCard.tag, "异常中断");
    assert(failedCard.task!.summary?.includes("上游接口超时 504"));

    // Encounter pair deduplication + grounded peer like & comment
    const encMoments = res.moments.filter((m) => m.kind === "encounter");
    assert.equal(encMoments.length, 1, "mirrored pair encounter entries must deduplicate into 1 card");
    assert.equal(encMoments[0].participants?.length, 2);
    assert(encMoments[0].likes?.includes("阿青"));
    assert.equal(encMoments[0].comments?.length, 1);
    assert.equal(encMoments[0].comments![0].authorName, "阿青");

    // Stats & full-roster memberSummaries (including idle empC!)
    assert.equal(res.stats.dayKey, "2026-12-08");
    assert.equal(res.stats.completedToday, 2, "t_done_today + t_sched_delivered finished on 2026-12-08 CST");
    assert.equal(res.stats.runningCount, 1);
    assert.equal(res.stats.attentionCount, 1);
    assert.equal(res.stats.totalTasks, 6);
    assert.equal(res.stats.totalMoments, res.moments.length);

    assert.equal(res.memberSummaries.length, 3);
    const sumA = res.memberSummaries.find((s) => s.employeeId === empA)!;
    const sumB = res.memberSummaries.find((s) => s.employeeId === empB)!;
    const sumC = res.memberSummaries.find((s) => s.employeeId === empC)!;
    assert.equal(sumA.completedCount, 3);
    assert.equal(sumA.latestTaskTitle, "整理 Q4 性能周报");
    assert.equal(sumB.runningCount, 1);
    assert.equal(sumB.attentionCount, 1);
    assert.equal(sumB.failedCount, 1);
    assert.equal(sumB.latestTaskTitle, "重构消息检索索引");
    assert.equal(sumC.momentCount, 0);

    // Filtering by employeeId narrows moments while keeping full memberSummaries & stats
    const onlyB = await engine.town.getChronicles(u1, groupA.id, { employeeId: empB });
    assert.equal(onlyB.memberSummaries.length, 3);
    assert(onlyB.moments.some((m) => m.task?.id === "t_running_b"));
    assert(onlyB.moments.some((m) => m.kind === "encounter"), "encounters involving empB stay included");
    assert(!onlyB.moments.some((m) => m.task?.id === "t_done_today"));

    // Expanding days=30 reveals the 20-day-old ended task
    const wide = await engine.town.getChronicles(u1, groupA.id, { days: 30 });
    assert(wide.moments.some((m) => m.task?.id === "t_done_old"));
  } finally {
    await close();
  }
});

test("world.needs continuously persists across non-changing 5s ticks without bumping stateVersion or losing decay", async () => {
  let fakeNow = beijingTimestamp(2026, 11, 8, 14, 0); // 14:00 CST
  const { store, engine, makeEmp, close } = await createTownFixture({ withModel: false, now: () => fakeNow });
  try {
    const empWork = await makeEmp("专注工位君", "u1");
    const empCoffee = await makeEmp("咖啡常客君", "u1");
    const group = await engine.groups.create(u1, { name: "需求持久化组", employees: [empWork, empCoffee] });

    // Give empWork an active task so priority="task_running" & activity="work_desk" stays unchanged every 5s tick
    const worker = await engine.employee.for(empWork);
    await worker.update((st) => {
      st.tasks.push({
        id: "t_needs_steady",
        text: "持续打磨后台模块",
        status: "running",
        createdAt: fakeNow - 60_000,
        profile: empWork,
        cwd: ".",
        owner: { token: "", name: "alice" },
      });
    });

    await engine.town.getSnapshot(u1, group.id);
    // Lock empCoffee into tavern/sit_coffee via chatIntent so it stays unchanged for 25 min of 5s ticks
    const wWorkInit = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${empWork}`);
    const wCoffeeInit = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${empCoffee}`);
    assert(wWorkInit && wCoffeeInit);
    wWorkInit.needs = { energy: 75, social: 65, focus: 70, curiosity: 68 };
    await store.save(NPC_WORLD_STATE_KIND, `g:${group.id}:${empWork}`, wWorkInit);

    wCoffeeInit.zone = "tavern";
    wCoffeeInit.slotId = "tavern_seat_1";
    wCoffeeInit.activity = "sit_coffee";
    wCoffeeInit.priority = "autonomous";
    wCoffeeInit.chatIntent = { zone: "tavern", activity: "sit_coffee", until: fakeNow + 60 * 60_000 };
    wCoffeeInit.needs = { energy: 70, social: 60, focus: 60, curiosity: 68 };
    wCoffeeInit.lastBubbleAt = fakeNow + 60 * 60_000; // prevent bubble saves so ONLY tickGroup persists needs
    await store.save(NPC_WORLD_STATE_KIND, `g:${group.id}:${empCoffee}`, wCoffeeInit);

    const verWorkBefore = wWorkInit.stateVersion;
    const verCoffeeBefore = wCoffeeInit.stateVersion;

    // 1) Run 12 consecutive non-changing 5s ticks (= 1.0 real min): 100% of 1-min decay must persist!
    for (let i = 1; i <= 12; i++) {
      fakeNow += 5_000;
      const res = await engine.town.tickGroup(group.id, fakeNow);
      assert.equal(res?.intents.length ?? 0, 0, "no zone/activity change expected on steady tick");
    }

    const wWork1m = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${empWork}`);
    const wCoffee1m = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${empCoffee}`);
    assert(wWork1m && wCoffee1m);
    assert.equal(wWork1m.stateVersion, verWorkBefore, "needs-only persistence must NOT bump stateVersion");
    assert.equal(wCoffee1m.stateVersion, verCoffeeBefore, "needs-only persistence must NOT bump stateVersion");
    // Expected exact 1-min deltas: work_desk energy -1.8, social -1.1, focus -1.2, curiosity -0.9
    assert(Math.abs(wWork1m.needs.energy - (75 - 1.8)) < 0.05, `expected work energy ~73.2, got ${wWork1m.needs.energy}`);
    assert(Math.abs(wWork1m.needs.social - (65 - 1.1)) < 0.05, `expected work social ~63.9, got ${wWork1m.needs.social}`);
    assert(Math.abs(wCoffee1m.needs.curiosity - (68 - 0.9)) < 0.05, `expected coffee curiosity ~67.1, got ${wCoffee1m.needs.curiosity}`);

    // 2) Continue for 24 more minutes (total 25 min = 300 ticks of 5s): thresholds MUST genuinely cross!
    for (let i = 1; i <= 288; i++) {
      fakeNow += 5_000;
      if (i % 24 === 0) engine.town.reportViewport("u1", group.id, { hidden: false, mode: "town" });
      await engine.town.tickGroup(group.id, fakeNow);
    }

    const wWork25m = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${empWork}`);
    const wCoffee25m = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${empCoffee}`);
    assert(wWork25m && wCoffee25m);
    assert(wWork25m.needs.energy < 32, `work_desk energy must cross <32 over 25 min, got ${wWork25m.needs.energy}`);
    assert(wWork25m.needs.social < 45, `work_desk social must cross <45 over 25 min, got ${wWork25m.needs.social}`);
    assert(wCoffee25m.needs.curiosity < 50, `sit_coffee curiosity must cross <50 over 25 min, got ${wCoffee25m.needs.curiosity}`);
  } finally {
    await close();
  }
});

test("autonomous daily routine circulates idle awake NPCs across multiple studio zones and rotated slots over 15 min (never trapped in tavern)", async () => {
  // Dusk 18:30 CST (historically trapped NPCs 100% in tavern for 4.5 hours!)
  let fakeNow = beijingTimestamp(2026, 11, 8, 18, 30);
  const { store, engine, makeEmp, close } = await createTownFixture({ withModel: false, now: () => fakeNow });
  try {
    const empIds: string[] = [];
    for (const name of ["小蓝", "小红", "小绿", "小紫"]) {
      empIds.push(await makeEmp(name, "u1"));
    }
    const group = await engine.groups.create(u1, { name: "活态日常动线组", employees: empIds });
    const layout = generateOfficeLayout(group.id, 0, empIds.length);
    await engine.town.getSnapshot(u1, group.id);

    const visitedZones = new Map<string, Set<string>>();
    const visitedSlots = new Map<string, Set<string>>();
    for (const id of empIds) {
      const w = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${id}`);
      assert(w);
      visitedZones.set(id, new Set([w.zone]));
      visitedSlots.set(id, new Set(w.slotId ? [w.slotId] : []));
    }

    let autoIntentCount = 0;
    engine.events.on("event", (ev) => {
      if (ev.type !== "npc_intent" || ev.data?.groupId !== group.id) return;
      for (const it of ev.data.intents || []) {
        if (it.slotId) {
          assert.equal(slotBelongsToZone(it.slotId, it.zone), true, `slotId ${it.slotId} must belong to zone ${it.zone}`);
          const slotDef = layout.slots[it.slotId];
          assert(slotDef, `slotId ${it.slotId} must exist in generated office layout`);
          assert.equal(slotDef.zone, it.zone, `layout.slots[${it.slotId}].zone must equal intent zone ${it.zone}`);
        }
        if (it.priority === "autonomous") {
          autoIntentCount++;
          visitedZones.get(it.employeeId)?.add(it.zone);
          if (it.slotId) visitedSlots.get(it.employeeId)?.add(it.slotId);
        }
      }
    });

    // Simulate 15 real minutes (180 ticks of 5s) with active viewer keepalive
    for (let i = 1; i <= 180; i++) {
      fakeNow += 5_000;
      if (i % 12 === 0) engine.town.reportViewport("u1", group.id, { hidden: false, mode: "town" });
      await engine.town.tickGroup(group.id, fakeNow);
    }
    await sleep(25);

    assert(autoIntentCount >= 12, `expected lively autonomous moves across 4 NPCs over 15 min, got ${autoIntentCount}`);
    const totalDistinctZones = empIds.reduce((sum, id) => sum + (visitedZones.get(id)?.size || 0), 0);
    for (const id of empIds) {
      const zCount = visitedZones.get(id)?.size || 0;
      const sCount = visitedSlots.get(id)?.size || 0;
      assert(zCount >= 2, `NPC ${id} should circulate across >=2 zones over 15 min (not stuck in 1 zone), got ${zCount}`);
      assert(sCount >= 3, `NPC ${id} should rotate across >=3 slots over 15 min, got ${sCount}`);
    }
    assert(totalDistinctZones / empIds.length >= 3, `average visited zones per NPC should be >=3 over 15 min, got ${totalDistinctZones / empIds.length}`);

    // Pure Utility AI dwell fatigue check: prolonged stay in tavern must yield a different zone
    const soul0 = await ensureSoul(store, empIds[0], fakeNow);
    const fatiguedPick = selectAutonomousIntent({
      employeeId: empIds[0],
      soul: soul0,
      mood: "content",
      moodValence: 5,
      moodArousal: 0,
      needs: { energy: 80, social: 80, focus: 70, curiosity: 65 },
      townHour: 18.5,
      weather: "sun",
      activeEvent: null,
      hasTrophies: false,
      viewerOnline: true,
      now: fakeNow,
      currentZone: "tavern",
      dwellMs: 4 * 60_000,
    });
    assert.notEqual(fatiguedPick.zone, "tavern", "dwell fatigue must move NPC out of tavern after prolonged stay");
  } finally {
    await close();
  }
});

test("cross-zone encounter assigns valid target-zone slotId matching layout.slots & dramaInFlight prevents concurrent LLM races", async () => {
  let fakeNow = beijingTimestamp(2026, 11, 8, 15, 0); // 15:00 CST
  const { store, engine, makeEmp, close } = await createTownFixture({ withModel: true, now: () => fakeNow });
  try {
    const empHost = await makeEmp("咖啡主机", "u1");
    const empGuest = await makeEmp("书房来客", "u1");
    const group = await engine.groups.create(u1, { name: "跨区偶遇验证组", employees: [empHost, empGuest] });
    const layout = generateOfficeLayout(group.id, 0, 2);

    await engine.town.getSnapshot(u1, group.id);
    // Ensure guest sociability >= 0.45 so cross-zone invite triggers deterministically
    const guestSoul = await ensureSoul(store, empGuest, fakeNow);
    guestSoul.baseline.sociability = 0.85;
    await store.save("employee-soul", empGuest, guestSoul);

    // Place host in tavern and guest in library with fresh lastMovedAt so autonomous AI holds them until encounter fires
    const wHost = await engine.town.ensureNpcWorld(group.id, empHost, fakeNow);
    const wGuest = await engine.town.ensureNpcWorld(group.id, empGuest, fakeNow);
    wHost.zone = "tavern";
    wHost.slotId = "tavern_seat_1";
    wHost.activity = "sit_coffee";
    wHost.priority = "autonomous";
    wHost.lastMovedAt = fakeNow;
    wHost.lastEncounterAt = 0;
    await store.save(NPC_WORLD_STATE_KIND, `g:${group.id}:${empHost}`, wHost);

    wGuest.zone = "library";
    wGuest.slotId = "library_desk_2";
    wGuest.activity = "read_memory";
    wGuest.priority = "autonomous";
    wGuest.lastMovedAt = fakeNow;
    wGuest.lastEncounterAt = 0;
    await store.save(NPC_WORLD_STATE_KIND, `g:${group.id}:${empGuest}`, wGuest);

    let llmCalls = 0;
    let releaseLlm!: () => void;
    const llmStarted = new Promise<void>((yes) => {
      engine.providers.chat = (async () => {
        llmCalls++;
        if (llmCalls === 1) yes();
        await new Promise<void>((r) => { releaseLlm = r; });
        return {
          role: "assistant",
          calls: [
            {
              id: "c_cross_enc",
              name: "emit_encounter",
              arguments: {
                lines: [
                  { speakerId: empHost, text: "刚从白板区过来呀，来杯冰拿铁喘口气？", emote: "coffee" },
                  { speakerId: empGuest, text: "正好思路卡了一下，闻着咖啡香就溜达过来了", emote: "sparkle" },
                ],
                momentSummary: "在茶水间咖啡吧偶遇聊起灵感",
              },
            },
          ],
        };
      }) as any;
    });

    const encounterIntents: any[] = [];
    const scripts: any[] = [];
    engine.events.on("event", (ev) => {
      if (ev.type === "npc_intent" && ev.data?.groupId === group.id) {
        for (const it of ev.data.intents || []) {
          if (it.priority === "encounter") encounterIntents.push(it);
        }
      }
      if (ev.type === "npc_encounter_script" && ev.data?.groupId === group.id) {
        scripts.push(ev.data.script);
      }
    });

    // Tick 1 triggers cross-zone encounter (pulls empGuest from library -> tavern)
    fakeNow += 5_000;
    await engine.town.tickGroup(group.id, fakeNow);
    await llmStarted;

    assert.equal(encounterIntents.length, 2, "encounter must emit npc_intent for both host and guest");
    const hostIntent = encounterIntents.find((it) => it.employeeId === empHost);
    const guestIntent = encounterIntents.find((it) => it.employeeId === empGuest);
    assert(hostIntent && guestIntent);
    assert.equal(hostIntent.zone, "tavern");
    assert.equal(guestIntent.zone, "tavern");
    assert.notEqual(guestIntent.slotId, "library_desk_2", "cross-zone guest must NEVER emit stale old-zone slotId");
    assert.equal(slotBelongsToZone(hostIntent.slotId, "tavern"), true);
    assert.equal(slotBelongsToZone(guestIntent.slotId, "tavern"), true);
    assert.equal(layout.slots[hostIntent.slotId]?.zone, "tavern", "host encounter slotId must exist in tavern");
    assert.equal(layout.slots[guestIntent.slotId]?.zone, "tavern", "guest encounter slotId must exist in tavern");
    assert.notEqual(hostIntent.slotId, guestIntent.slotId, "encounter pair must occupy distinct slots");

    // Tick 2 while LLM is still in-flight: dramaInFlight lock must block overlapping LLM calls & preserve stateVersion!
    fakeNow += 5_000;
    const tick2 = await engine.town.tickGroup(group.id, fakeNow);
    assert.equal(tick2?.intents.length ?? 0, 0, "in-progress encounter must not spuriously bump slotId/stateVersion");
    await sleep(15);
    assert.equal(llmCalls, 1, "dramaInFlight lock must prevent overlapping LLM drama calls across 5s ticks");

    releaseLlm();
    for (let i = 0; i < 40 && scripts.length === 0; i++) await sleep(5);
    assert.equal(scripts.length, 1, "encounter script must emit cleanly once LLM resolves (stateVersion intact)");
  } finally {
    await close();
  }
});

test("getSnapshot and updateSettings clear sticky hidden/classic pause while hidden or expired viewers stay paused with 0 tokens", async () => {
  let fakeNow = beijingTimestamp(2026, 11, 8, 14, 0);
  const { engine, makeEmp, close } = await createTownFixture({ withModel: true, now: () => fakeNow });
  try {
    let llmCalls = 0;
    engine.providers.chat = (async () => {
      llmCalls++;
      return { role: "assistant", text: "ok" };
    }) as any;

    const empA = await makeEmp("小醒", "u1");
    const empB = await makeEmp("小休", "u1");
    const group = await engine.groups.create(u1, { name: "心跳恢复测试组", employees: [empA, empB] });

    // 1) Simulate unmount sending hidden/classic -> group is paused
    const pausedRes = engine.town.reportViewport("u1", group.id, { hidden: true, mode: "classic" });
    assert.equal(pausedRes.paused, true);
    assert.equal(engine.town.isGroupPaused(group.id, fakeNow), true);

    // 2) Re-opening snapshot clears sticky hidden/classic so theater immediately resumes!
    const snap = await engine.town.getSnapshot(u1, group.id);
    assert.equal(engine.town.isGroupPaused(group.id, fakeNow), false);
    assert.equal(snap.town.budget.paused, false);

    // 3) Explicitly hiding tab pauses immediately and spends 0 LLM tokens on tickAllActive
    const hiddenRes = engine.town.reportViewport("u1", group.id, { hidden: true, mode: "town" });
    assert.equal(hiddenRes.paused, true);
    fakeNow += 10_000;
    await engine.town.tickAllActive();
    await sleep(15);
    assert.equal(llmCalls, 0, "hidden viewer must spend 0 LLM tokens");

    // 4) Letting viewer expire past viewerIdleMs (5 min) keeps group paused with 0 tokens
    engine.town.reportViewport("u1", group.id, { hidden: false, mode: "town" });
    assert.equal(engine.town.isGroupPaused(group.id, fakeNow), false);
    fakeNow += 6 * 60_000; // > 5 min viewerIdleMs
    assert.equal(engine.town.isGroupPaused(group.id, fakeNow), true, "expired viewer must auto-pause");
    await engine.town.tickAllActive();
    await sleep(15);
    assert.equal(llmCalls, 0, "expired viewer must spend 0 LLM tokens");

    // 5) Toggling vividness via updateSettings refreshes viewer presence & immediately unpauses!
    const updated = await engine.town.updateSettings(u1, group.id, { vividness: "vivid" });
    assert.equal(engine.town.isGroupPaused(group.id, fakeNow), false, "updateSettings must refresh viewer presence");
    assert.equal(updated.budget.paused, false, "switching to vivid must report paused=false");

    // 6) Setting vividness to "off" still reports budget.paused=true (0 tokens)
    const offView = await engine.town.updateSettings(u1, group.id, { vividness: "off" });
    assert.equal(offView.budget.paused, true);
    assert.equal(offView.budget.dailyCap, 0);
  } finally {
    await close();
  }
});

test("Moments feed throttles frequent ambient chatter, deduplicates repeated encounters & parrot comments, and excludes older archive digests", async () => {
  let fakeNow = beijingTimestamp(2026, 11, 9, 10, 23); // 10:23 CST
  const { store, engine, makeEmp, close } = await createTownFixture({ withModel: false, now: () => fakeNow });
  try {
    const empA = await makeEmp("情报开发", "u1");
    const empB = await makeEmp("情报告警闭环员", "u1");
    const empC = await makeEmp("solo巡检员", "u1");
    const group = await engine.groups.create(u1, { name: "反刷屏测试群", employees: [empA, empB, empC] });

    // 1) Seed rapid burst mirroring user screenshot: 2 encounters + 2 street bubbles within 3 minutes
    await appendEpisodicEntry(
      store,
      empA,
      {
        groupId: group.id,
        kind: "encounter",
        zone: "tavern",
        peers: [empB],
        summary: "在茶水间咖啡吧遇到情报告警闭环员：上午专注时段，两人在咖啡吧交换换盆与换键帽的手酸心得。",
      },
      { now: fakeNow - 3 * 60_000 },
    );
    await appendEpisodicEntry(
      store,
      empB,
      {
        groupId: group.id,
        kind: "encounter",
        zone: "tavern",
        peers: [empA],
        summary: "在茶水间咖啡吧遇到情报开发：上午专注时段，两人在咖啡吧交换换盆与换键帽的手酸心得。",
      },
      { now: fakeNow - 3 * 60_000 },
    );
    await appendEpisodicEntry(
      store,
      empA,
      {
        groupId: group.id,
        kind: "activity",
        zone: "tavern",
        summary: "在茶水间咖啡吧随口念叨：「清晨光线清清爽爽的，先给工位绿植喷点水」",
      },
      { now: fakeNow - 2 * 60_000 },
    );
    await appendEpisodicEntry(
      store,
      empA,
      {
        groupId: group.id,
        kind: "encounter",
        zone: "tavern",
        peers: [empB],
        summary: "在茶水间咖啡吧遇到情报告警闭环员：在茶水间咖啡吧聊起情报开发的「给工位多肉换盆」近况",
      },
      { now: fakeNow - 1 * 60_000 },
    );
    await appendEpisodicEntry(
      store,
      empB,
      {
        groupId: group.id,
        kind: "encounter",
        zone: "tavern",
        peers: [empA],
        summary: "在茶水间咖啡吧遇到情报开发：在茶水间咖啡吧聊起情报开发的「给工位多肉换盆」近况",
      },
      { now: fakeNow - 1 * 60_000 },
    );
    await appendEpisodicEntry(
      store,
      empA,
      {
        groupId: group.id,
        kind: "activity",
        zone: "tavern",
        summary: "在茶水间咖啡吧随口念叨：「十点多的风从窗缝溜进来，热的捧着正好」",
      },
      { now: fakeNow - 50_000 },
    );

    // 2) Solo employee with 5 ambient bubbles in 10 minutes -> must collapse to at most 1 freshest ambient card today
    for (let i = 0; i < 5; i++) {
      await appendEpisodicEntry(
        store,
        empC,
        {
          groupId: group.id,
          kind: "activity",
          zone: "plaza",
          summary: `在休息区沙发随口念叨：「第 ${i + 1} 句日常念叨」`,
        },
        { now: fakeNow - (10 - i * 2) * 60_000 },
      );
    }

    // 3) Seed 3 chronicles: 2 older (>24h ago) + 1 fresh (2h ago) -> at most 1 recent digest card!
    await store.save("town-chronicle", `g:${group.id}:ch_old_2`, {
      version: 1,
      id: "ch_old_2",
      groupId: group.id,
      issueNumber: 1,
      townDay: 1,
      title: "往期第 1 期",
      subtitle: "两天前的旧简报",
      weatherSummary: "sun",
      items: [{ id: "i1", headline: "旧头条1", body: "旧正文1", zone: "plaza", involvedEmployeeIds: [empA], kind: "social" }],
      source: "template",
      createdAt: fakeNow - 48 * 60 * 60_000,
    });
    await store.save("town-chronicle", `g:${group.id}:ch_old_1`, {
      version: 1,
      id: "ch_old_1",
      groupId: group.id,
      issueNumber: 2,
      townDay: 2,
      title: "往期第 2 期",
      subtitle: "一天多前的旧简报",
      weatherSummary: "sun",
      items: [{ id: "i2", headline: "旧头条2", body: "旧正文2", zone: "plaza", involvedEmployeeIds: [empA], kind: "social" }],
      source: "template",
      createdAt: fakeNow - 26 * 60 * 60_000,
    });
    await store.save("town-chronicle", `g:${group.id}:ch_recent`, {
      version: 1,
      id: "ch_recent",
      groupId: group.id,
      issueNumber: 3,
      townDay: 3,
      title: "近期第 3 期",
      subtitle: "两小时前的新简报",
      weatherSummary: "sun",
      items: [{ id: "i3", headline: "最新头条", body: "最新正文", zone: "plaza", involvedEmployeeIds: [empA], kind: "social" }],
      source: "template",
      createdAt: fakeNow - 2 * 60 * 60_000,
    });

    const res = await engine.town.getChronicles(u1, group.id);
    const encForAB = res.moments.filter((m) => m.kind === "encounter");
    assert.equal(encForAB.length, 1, "repeated encounters for same pair within 2h must collapse to 1 newest card");
    assert(encForAB[0].text.includes("给工位多肉换盆"), "must keep the newest encounter");
    assert(!encForAB[0].text.includes("：在茶水间咖啡吧"), "must strip duplicated zone prefix from encounter summary");
    assert(encForAB[0].likes?.includes("情报告警闭环员"), "peer like must stay preserved");
    assert.equal(encForAB[0].comments?.length ?? 0, 0, "parrot-duplicate peer encounter summary must NOT render as a comment");

    const memForA = res.moments.filter((m) => m.kind === "memory" && m.authorId === empA);
    assert.equal(memForA.length, 0, "ambient street bubbles within 60m of an encounter by the same employee must be suppressed");

    const memForC = res.moments.filter((m) => m.kind === "memory" && m.authorId === empC);
    assert.equal(memForC.length, 1, "solo idle employee must surface at most 1 ambient card per day");
    assert(memForC[0].text.includes("第 5 句日常念叨"), "must keep the freshest ambient entry");

    const digests = res.moments.filter((m) => m.kind === "digest");
    assert.equal(digests.length, 1, "must surface at most 1 recent digest (excluding >24h historical chronicles)");
    assert.equal(digests[0].id, "digest:ch_recent");

    // 4) generateStreetBubble must throttle episodic persistence within 30 minutes while still emitting live canvas bubbles
    const town = await engine.town.ensureTownState(group.id, fakeNow);
    const worldC = await engine.town.ensureNpcWorld(group.id, empC, fakeNow);
    const soulC = await ensureSoul(store, empC, fakeNow);
    const beforeEp = await getEpisodicEntries(store, empC, { now: fakeNow, groupId: group.id });
    const bubble1 = await engine.town.drama.generateStreetBubble({
      groupId: group.id,
      town,
      townHour: 10.5,
      actor: { employeeId: empC, name: "solo巡检员", soul: soulC, mood: "serene", world: worldC },
      paused: false,
      verifyState: async () => true,
      onTokensUsed: async () => {},
    });
    assert.ok(bubble1, "live street bubble must still emit for canvas");
    const afterEp = await getEpisodicEntries(store, empC, { now: fakeNow, groupId: group.id });
    assert.equal(afterEp.length, beforeEp.length, "street bubble within 30m of recent activity must not spam episodic memory");
  } finally {
    await close();
  }
});

test("getSnapshot returns immediately without awaiting slow/hanging chronicle LLM, deduplicates concurrent runs, preserves SSE push & recovers from errors", async () => {
  let fakeNow = beijingTimestamp(2026, 11, 10, 10, 0); // 10:00 CST
  const { store, engine, makeEmp, close } = await createTownFixture({ withModel: true, now: () => fakeNow });
  try {
    const empIds: string[] = [];
    for (let i = 1; i <= 6; i++) {
      empIds.push(await makeEmp(`并发行者${i}`, "u1"));
    }
    const group = await engine.groups.create(u1, { name: "异步简报低延迟组", employees: empIds });

    // Initial snapshot seeds town & NPC worlds cleanly
    const initSnap = await engine.town.getSnapshot(u1, group.id);
    assert.deepEqual(
      initSnap.npcs.map((n) => n.employeeId),
      empIds,
      "parallelized getSnapshot must preserve exact deterministic employee ordering",
    );

    // Install a hanging LLM mock to prove getSnapshot() NEVER awaits chronicle LLM calls
    let llmCalls = 0;
    let releaseLlm!: () => void;
    let failNextLlm = false;
    const firstLlmStarted = new Promise<void>((yes) => {
      engine.providers.chat = (async () => {
        llmCalls += 1;
        if (failNextLlm) {
          throw new Error("simulated chronicle upstream timeout");
        }
        if (llmCalls === 1) yes();
        await new Promise<void>((resolve) => {
          releaseLlm = resolve;
        });
        return {
          role: "assistant",
          calls: [
            {
              id: "c_chronicle_async",
              name: "emit_chronicle",
              arguments: {
                title: "《工作室简报》第 1 期",
                subtitle: "离线三小时后的温暖播报",
                items: [
                  {
                    headline: "咖啡吧新品手冲试喝",
                    body: "大家在茶水间围着老麦尝了新到的埃塞水洗豆，气氛很轻松。",
                    zone: "tavern",
                    involvedEmployeeIds: [empIds[0], empIds[1]],
                    kind: "social",
                  },
                  {
                    headline: "战略室看板整理完毕",
                    body: "研发节奏稳步推进，午后任务看板条理清晰。",
                    zone: "guild_board",
                    involvedEmployeeIds: [empIds[2]],
                    kind: "work",
                  },
                ],
              },
            },
          ],
        };
      }) as any;
    });

    const chronicleEvents: any[] = [];
    engine.events.on("event", (ev) => {
      if (ev.type === "town_chronicle" && ev.data?.groupId === group.id) {
        chronicleEvents.push(ev.data.chronicle);
      }
    });

    // Jump 3 real hours offline (>= offlineThresholdMs) & fire TWO concurrent getSnapshot() requests
    fakeNow += 3 * 60 * 60_000;
    const t0 = Date.now();
    const [snap1, snap2] = await Promise.all([
      engine.town.getSnapshot(u1, group.id),
      engine.town.getSnapshot(u1, group.id),
    ]);
    const elapsedMs = Date.now() - t0;

    // Both snapshots must resolve immediately while the LLM promise is STILL hanging!
    assert.equal(snap1.npcs.length, 6);
    assert.deepEqual(snap1.npcs.map((n) => n.employeeId), empIds);
    assert.deepEqual(snap2.npcs.map((n) => n.employeeId), empIds);
    assert.equal(chronicleEvents.length, 0, "LLM is still hanging so chronicle has not completed yet");
    assert.equal(engine.town.isChronicleInFlight(group.id), true, "background chronicle lock must be active");
    assert(elapsedMs < 2_000, `getSnapshot should return promptly without blocking on LLM, took ${elapsedMs}ms`);

    await firstLlmStarted;
    assert.equal(llmCalls, 1, "concurrent getSnapshot calls must dedupe to a single background chronicle LLM request");

    // Even a rapid overlapping fastForwardOfflineIfNeeded call while LLM is in-flight must NOT fire a 2nd LLM call
    const rawGroup = (await engine.groups.get(group.id))!;
    const staleTown = await engine.town.ensureTownState(group.id, fakeNow);
    staleTown.lastActiveAt = fakeNow - 4 * 60 * 60_000;
    await engine.town.fastForwardOfflineIfNeeded(rawGroup, staleTown, fakeNow);
    await sleep(10);
    assert.equal(llmCalls, 1, "in-flight per-group dedupe Set must block overlapping background chronicle triggers");

    // Concurrent settings mutation while chronicle LLM is in-flight must NOT be clobbered when chronicle finishes!
    await engine.town.updateSettings(u1, group.id, { vividness: "vivid" });

    // Release hanging LLM and verify clean background completion + SSE push + metadata persistence
    releaseLlm();
    const published = await engine.town.waitForPendingChronicle(group.id);
    assert(published, "background chronicle should resolve cleanly once LLM finishes");
    assert.equal(published.source, "llm");
    assert.equal(engine.town.isChronicleInFlight(group.id), false, "dedupe lock must release in finally");
    assert.equal(chronicleEvents.length, 1, "background chronicle must preserve town_chronicle SSE push");
    assert.equal(chronicleEvents[0].id, published.id);

    const townAfter = await engine.town.ensureTownState(group.id, fakeNow);
    assert.equal(townAfter.vividness, "vivid", "background chronicle save must not clobber concurrent settings update");
    assert.equal(townAfter.latestChronicleId, published.id);

    const snapAfter = await engine.town.getSnapshot(u1, group.id);
    assert.equal(snapAfter.latestChronicle?.id, published.id);
    assert.equal(snapAfter.unreadChronicle, true);

    // Error resilience: if background LLM rejects, getSnapshot still succeeds & dedupe lock cleanly releases
    failNextLlm = true;
    fakeNow += 3 * 60 * 60_000;
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      const snapOnErr = await engine.town.getSnapshot(u1, group.id);
      assert.equal(snapOnErr.npcs.length, 6);
      await engine.town.waitForPendingChronicle(group.id);
      assert.equal(engine.town.isChronicleInFlight(group.id), false, "dedupe lock must release even after LLM error");
    } finally {
      console.warn = origWarn;
    }
  } finally {
    await close();
  }
});

test("in-group direct-to-bed sleeping: top bed priority over casual nappers, >4 sofa overflow, hard-sleep protections, paused observeEmployeeChanged npc_intent & sleep metadata", async () => {
  // 1) Pure assignRestSlots priority & >4 overflow verification
  const nowNoon = beijingTimestamp(2026, 11, 8, 12, 15);
  const mkRestWorld = (id: string, prio: "sleeping" | "scheduled_rest", bedId?: string): NpcWorldState => ({
    version: 1,
    groupId: "g_sleep_prio",
    employeeId: id,
    zone: "bedroom",
    slotId: bedId ? `bedroom_${bedId}` : "bedroom_bed_1",
    activity: prio === "sleeping" ? "sleep" : "nap",
    priority: prio,
    restState: prio === "sleeping" ? "sleep" : "nap",
    bedId,
    needs: { energy: 50, social: 50, focus: 50, curiosity: 50 },
    stateVersion: 1,
    lastMovedAt: nowNoon,
    lastEncounterAt: 0,
    lastBubbleAt: 0,
    updatedAt: nowNoon,
  });

  // 4 casual nappers already hold bed_1..bed_4; a 5th bot enters sleeping=true -> preempts a bed!
  const casualEntries = [1, 2, 3, 4].map((i) => ({
    employeeId: `nap_${i}`,
    sleeping: false,
    world: mkRestWorld(`nap_${i}`, "scheduled_rest", `bed_${i}`),
  }));
  const newSleeper = {
    employeeId: "hib_1",
    sleeping: true,
    world: mkRestWorld("hib_1", "sleeping"),
  };
  assignRestSlots([...casualEntries, newSleeper], { now: nowNoon });
  assert.equal(newSleeper.world.zone, "bedroom");
  assert.equal(newSleeper.world.restState, "sleep");
  assert.equal(newSleeper.world.activity, "sleep");
  assert.ok(newSleeper.world.bedId && /^bed_[1-4]$/.test(newSleeper.world.bedId), "sleeping bot must preempt a bed ahead of casual nappers");
  const bumpedCasuals = casualEntries.filter((c) => !c.world.bedId);
  assert.equal(bumpedCasuals.length, 1, "exactly 1 casual napper should overflow to lounge sofa");
  assert.equal(bumpedCasuals[0].world.zone, "residence");
  assert.ok(bumpedCasuals[0].world.slotId?.startsWith("residence_sleep_"));
  assert.equal(new Set([...casualEntries, newSleeper].filter((e) => e.world.bedId).map((e) => e.world.bedId)).size, 4);

  // 6 simultaneous sleeping bots -> 4 claim bed_1..bed_4 in bedroom, 2 overflow cleanly to residence_sleep_1..4 with restState="sleep"!
  const sixSleepers = [1, 2, 3, 4, 5, 6].map((i) => ({
    employeeId: `slp_${i}`,
    sleeping: true,
    world: mkRestWorld(`slp_${i}`, "sleeping"),
  }));
  assignRestSlots(sixSleepers, { now: nowNoon });
  const inBeds = sixSleepers.filter((s) => s.world.bedId);
  const onSofas = sixSleepers.filter((s) => !s.world.bedId);
  assert.equal(inBeds.length, 4);
  assert.equal(new Set(inBeds.map((s) => s.world.bedId)).size, 4);
  for (const s of inBeds) {
    assert.equal(s.world.zone, "bedroom");
    assert.equal(s.world.activity, "sleep");
    assert.equal(s.world.restState, "sleep");
    assert.equal(s.world.slotId, `bedroom_${s.world.bedId}`);
  }
  assert.equal(onSofas.length, 2);
  assert.equal(new Set(onSofas.map((s) => s.world.slotId)).size, 2);
  for (const s of onSofas) {
    assert.equal(s.world.zone, "residence");
    assert.equal(s.world.activity, "sleep");
    assert.equal(s.world.restState, "sleep");
    assert.ok(/^residence_sleep_[1-4]$/.test(s.world.slotId || ""), `expected residence_sleep_1..4, got ${s.world.slotId}`);
  }

  // 2) Full TownSimulation integration: paused observeEmployeeChanged, sleep metadata, hard-sleep protections & wake-out-of-bed
  let fakeNow = beijingTimestamp(2026, 11, 8, 14, 0); // 14:00 CST (normal daytime work hours)
  const { store, engine, makeEmp, close } = await createTownFixture({ withModel: false, now: () => fakeNow });
  try {
    const empIds: string[] = [];
    for (let i = 0; i < 6; i++) empIds.push(await makeEmp(`安睡员${i + 1}`, "u1"));
    const group = await engine.groups.create(u1, { name: "直接去睡觉测试群", employees: empIds });

    // Confirm group viewport is PAUSED (no active viewers reported yet!)
    assert.equal(engine.town.isGroupPaused(group.id, fakeNow), true);

    const events: any[] = [];
    engine.events.on("event", (ev) => events.push(ev));

    // Flip empIds[0] to sleeping=true with schedule metadata while group viewport is PAUSED -> MUST still emit npc_intent straight into bed!
    const emp0 = await engine.employee.for(empIds[0]);
    await emp0.update((st) => {
      st.sleeping = true;
      (st as any).sleepSource = "schedule";
      (st as any).sleepSchedule = { enabled: true, start: "23:00", end: "08:00" };
    });
    await engine.town.observeEmployeeChanged(empIds[0], fakeNow);

    const sleepIntentEv = events.find(
      (e) =>
        e.type === "npc_intent" &&
        e.data?.groupId === group.id &&
        e.data?.intents?.some((it: any) => it.employeeId === empIds[0]),
    );
    assert.ok(sleepIntentEv, "observeEmployeeChanged must emit npc_intent even when group viewport is paused");
    const sleepIntent = sleepIntentEv.data.intents.find((it: any) => it.employeeId === empIds[0]);
    assert.equal(sleepIntent.sleeping, true);
    assert.equal(sleepIntent.priority, "sleeping");
    assert.equal(sleepIntent.zone, "bedroom");
    assert.equal(sleepIntent.activity, "sleep");
    assert.equal(sleepIntent.restState, "sleep");
    assert.ok(sleepIntent.bedId && /^bed_[1-4]$/.test(sleepIntent.bedId));

    // Hard-sleep protections remain 100% intact:
    // - non-owner & owner wakeNpc refuse to wake profile.sleeping bot
    const wakeSingle = await engine.town.wakeNpc(u1, group.id, empIds[0]);
    assert.equal(wakeSingle.woken, false);
    assert.equal(wakeSingle.manualSleeping, true);
    assert.equal(wakeSingle.restState, "sleep");
    assert.equal(wakeSingle.bedId, sleepIntent.bedId);
    // - wakeAllNpcs skips profile.sleeping bot
    const wakeAll = await engine.town.wakeAllNpcs(u1, group.id);
    assert.deepEqual(wakeAll.skippedManualSleepingIds, [empIds[0]]);
    // - observeGroupMemberTurn (autoWakeEmployeeInGroup) refuses to wake sleeping bot
    engine.town.observeGroupMemberTurn(group.id, 1001, empIds[0]);
    await sleep(25);
    let w0 = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${empIds[0]}`);
    assert.equal(w0?.priority, "sleeping");
    assert.equal(w0?.bedId, sleepIntent.bedId);
    // - observePrivateChatStart refuses to pull sleeping bot out of bed
    await engine.town.observePrivateChatStart(empIds[0], fakeNow + 1000);
    w0 = await store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${group.id}:${empIds[0]}`);
    assert.equal(w0?.priority, "sleeping");
    assert.equal(w0?.zone, "bedroom");
    assert.equal(w0?.bedId, sleepIntent.bedId);

    // Put all 6 bots to sleep -> snapshot & dossier show 4 in bedroom beds + 2 on residence sofas + sleep metadata copied!
    for (let i = 1; i < empIds.length; i++) {
      const h = await engine.employee.for(empIds[i]);
      await h.update((st) => {
        st.sleeping = true;
        (st as any).sleepSource = "manual";
      });
    }
    const snapAllSleep = await engine.town.getSnapshot(u1, group.id);
    const snapInBeds = snapAllSleep.npcs.filter((n) => n.bedId);
    const snapOverflow = snapAllSleep.npcs.filter((n) => !n.bedId);
    assert.equal(snapInBeds.length, 4);
    assert.equal(new Set(snapInBeds.map((n) => n.bedId)).size, 4);
    assert.equal(snapOverflow.length, 2);
    for (const n of snapOverflow) {
      assert.equal(n.sleeping, true);
      assert.equal(n.priority, "sleeping");
      assert.equal(n.zone, "residence");
      assert.equal(n.activity, "sleep");
      assert.equal(n.restState, "sleep");
      assert.ok(/^residence_sleep_[1-4]$/.test(n.slotId || ""));
    }
    const snap0 = snapAllSleep.npcs.find((n) => n.employeeId === empIds[0])!;
    assert.equal(snap0.sleepSource, "schedule");
    assert.deepEqual(snap0.sleepSchedule, { enabled: true, start: "23:00", end: "08:00" });

    // Dossier copies sleep metadata, exposes bedId + restState="sleep", and uses cozy bedroom vs sofa copy
    const dossierBed = await engine.town.getNpcDossier(u1, group.id, empIds[0]);
    assert.equal(dossierBed.sleeping, true);
    assert.equal(dossierBed.restState, "sleep");
    assert.equal(dossierBed.bedId, snap0.bedId);
    assert.equal(dossierBed.sleepSource, "schedule");
    assert.deepEqual(dossierBed.sleepSchedule, { enabled: true, start: "23:00", end: "08:00" });
    assert.equal(dossierBed.activityLabel, "正在卧室安睡中");

    const dossierSofa = await engine.town.getNpcDossier(u1, group.id, snapOverflow[0].employeeId);
    assert.equal(dossierSofa.sleeping, true);
    assert.equal(dossierSofa.zone, "residence");
    assert.equal(dossierSofa.restState, "sleep");
    assert.equal(dossierSofa.bedId, undefined);
    assert.equal(dossierSofa.activityLabel, "正在安睡中");

    // Flip empIds[0] awake (sleeping: true -> false) DURING night rest window (23:30) while paused ->
    // MUST emit npc_intent waking them OUT of bed (not stuck in scheduled_rest!) and promote an overflow sleeper into the freed bed!
    fakeNow = beijingTimestamp(2026, 11, 8, 23, 30);
    engine.town.reportViewport(u1.id, group.id, { hidden: true, mode: "town" });
    assert.equal(engine.town.isGroupPaused(group.id, fakeNow), true);
    const wakeUntilTs = beijingTimestamp(2026, 11, 9, 8, 0);
    await emp0.update((st) => {
      st.sleeping = false;
      (st as any).sleepSource = undefined;
      (st as any).sleepWakeUntil = wakeUntilTs;
    });
    events.length = 0;
    await engine.town.observeEmployeeChanged(empIds[0], fakeNow);

    const wakeIntentEv = events.find(
      (e) =>
        e.type === "npc_intent" &&
        e.data?.groupId === group.id &&
        e.data?.intents?.some((it: any) => it.employeeId === empIds[0]),
    );
    assert.ok(wakeIntentEv, "waking from sleep must emit npc_intent even when viewport is paused");
    const wakeIntent = wakeIntentEv.data.intents.find((it: any) => it.employeeId === empIds[0]);
    assert.equal(wakeIntent.sleeping, false);
    assert.notEqual(wakeIntent.priority, "sleeping");
    assert.notEqual(wakeIntent.zone, "bedroom");
    assert.equal(wakeIntent.restState, "none");
    assert.equal(wakeIntent.bedId, null);
    assert.ok((wakeIntent.wakeOverrideUntil || 0) >= wakeUntilTs, "one-click wake override should keep bot out of bed through night window");

    // Snapshot after wake keeps empIds[0] awake with sleepWakeUntil intact while 4 of remaining 5 sleepers hold all 4 beds!
    const snapAfterWake = await engine.town.getSnapshot(u1, group.id);
    const woken0 = snapAfterWake.npcs.find((n) => n.employeeId === empIds[0])!;
    assert.equal(woken0.sleeping, false);
    assert.equal(woken0.restState, "none");
    assert.equal(woken0.bedId, undefined);
    assert.equal(woken0.sleepWakeUntil, wakeUntilTs);
    assert.equal(snapAfterWake.npcs.filter((n) => n.bedId).length, 4, "freed bed is claimed by an overflow sleeper");
  } finally {
    await close();
  }
});

test("2.5D & Pixel engines + GroupPixelTown render sleeping bots tucked in bedroom beds with Zzz and smoothly walk them out on wake", () => {
  const layout = generateOfficeLayout("sleep-bed-25d-test", 0, 6);
  let shadowBlurSets = 0;
  let gradientCalls = 0;
  const noop = () => {};
  const ctx: any = {
    fillStyle: "#000",
    strokeStyle: "#000",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    globalAlpha: 1,
    font: "12px sans-serif",
    textAlign: "left",
    textBaseline: "alphabetic",
    imageSmoothingEnabled: true,
    save: noop,
    restore: noop,
    scale: noop,
    translate: noop,
    rotate: noop,
    setTransform: noop,
    transform: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    quadraticCurveTo: noop,
    bezierCurveTo: noop,
    arc: noop,
    ellipse: noop,
    rect: noop,
    roundRect: noop,
    clip: noop,
    fill: noop,
    stroke: noop,
    fillRect: noop,
    strokeRect: noop,
    clearRect: noop,
    fillText: noop,
    strokeText: noop,
    drawImage: noop,
    setLineDash: noop,
    measureText: (t: string) => ({ width: String(t || "").length * 6 }),
    createPattern: () => null,
    createLinearGradient: () => {
      gradientCalls++;
      return { addColorStop: noop };
    },
    createRadialGradient: () => {
      gradientCalls++;
      return { addColorStop: noop };
    },
  };
  Object.defineProperty(ctx, "shadowBlur", {
    get: () => 0,
    set: (v: number) => {
      if (v && v > 0) shadowBlurSets++;
    },
  });

  const mockCanvas: any = {
    width: 1200,
    height: 700,
    style: { width: "", height: "", cursor: "default" },
    getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1200, height: 700 }),
    addEventListener: noop,
    removeEventListener: noop,
    setPointerCapture: noop,
    hasPointerCapture: () => false,
    releasePointerCapture: noop,
  };

  const rafHolder: { cb: ((t: number) => void) | null } = { cb: null };
  const origRaf = (globalThis as any).requestAnimationFrame;
  const origCancelRaf = (globalThis as any).cancelAnimationFrame;
  (globalThis as any).requestAnimationFrame = (cb: (t: number) => void) => {
    rafHolder.cb = cb;
    return 1;
  };
  (globalThis as any).cancelAnimationFrame = () => {
    rafHolder.cb = null;
  };

  try {
    let lastHover: any = null;
    const engine = createOfficeEngine25D(mockCanvas, { layout, showResidents: false });
    engine.setCallbacks({
      onHoverChange(h: any) {
        lastHover = h;
      },
    });

    engine.applySnapshot({
      groupId: "sleep-bed-25d-test",
      town: { layoutSeed: 0, townHour: 15, weather: "sun", residentMode: "off" },
      npcs: [
        {
          employeeId: "emp-bed-sleeper",
          name: "床睡bot",
          avatar: "pixel:coder:blue",
          sleeping: true,
          zone: "bedroom",
          slotId: "bedroom_bed_1",
          activity: "sleep",
          priority: "sleeping",
          restState: "sleep",
          bedId: "bed_1",
          stateVersion: 1,
        },
        {
          employeeId: "emp-sofa-sleeper",
          name: "沙发睡bot",
          avatar: "pixel:designer:amber",
          sleeping: true,
          zone: "residence",
          slotId: "residence_sleep_1",
          activity: "sleep",
          priority: "sleeping",
          restState: "sleep",
          stateVersion: 1,
        },
      ],
    });

    let simMs = 5000;
    if (rafHolder.cb) rafHolder.cb(simMs);

    // 1) Bed sleeper retains sleeping=true, restState="sleep", bedId="bed_1" and renders tucked in bed_1
    engine.setHoveredNpc("emp-bed-sleeper");
    assert.ok(lastHover && Number.isFinite(lastHover.clientX) && Number.isFinite(lastHover.clientY));
    const bedPick = engine.pickAt(lastHover.clientX, lastHover.clientY);
    assert.ok(bedPick && bedPick.id === "emp-bed-sleeper");
    assert.equal(bedPick.data.sleeping, true);
    assert.equal(bedPick.data.restState, "sleep");
    assert.equal(bedPick.data.bedId, "bed_1");
    assert.equal(bedPick.data.zone, "bedroom");
    assert.match(String(bedPick.subtitle || ""), /1号床 · 安睡中/);

    // 2) Overflow sofa sleeper retains sleeping=true, restState="sleep", bedId=null in residence
    engine.setHoveredNpc("emp-sofa-sleeper");
    const sofaPick = engine.pickAt(lastHover.clientX, lastHover.clientY);
    assert.ok(sofaPick && sofaPick.id === "emp-sofa-sleeper");
    assert.equal(sofaPick.data.sleeping, true);
    assert.equal(sofaPick.data.restState, "sleep");
    assert.equal(sofaPick.data.bedId, null);
    assert.equal(sofaPick.data.zone, "residence");
    assert.equal(sofaPick.subtitle, "正在休息区安睡");

    // 3) Wake transition (sleeping: true -> false via npc_intent) smoothly triggers exit-from-bed walk without freezing!
    const prevX = bedPick.data.x;
    const prevY = bedPick.data.y;
    engine.applyEvent({
      type: "npc_intent",
      data: {
        groupId: "sleep-bed-25d-test",
        townHour: 15,
        townDay: 1,
        dayPhase: "day",
        weather: "sun",
        intents: [
          {
            employeeId: "emp-bed-sleeper",
            sleeping: false,
            zone: "workshop",
            slotId: "workshop_desk_1",
            activity: "work_desk",
            priority: "autonomous",
            restState: "none",
            bedId: null,
            stateVersion: 2,
          },
        ],
      },
    });
    assert.equal(bedPick.data.sleeping, false);
    assert.equal(bedPick.data.restState, "none");
    assert.equal(bedPick.data.bedId, null);
    assert.ok(bedPick.data.wakeBounceTimer > 0, "waking from bed should trigger smooth wake bounce");
    assert.equal(bedPick.data.moving, true, "woken bot should smoothly start walking out of bedroom toward workshop");
    assert.ok(Math.hypot(bedPick.data.x - prevX, bedPick.data.y - prevY) < 32, "waking from bed must not teleport across the map");

    // Step a few frames and ensure zero shadowBlur and zero per-frame gradients
    for (let f = 0; f < 6; f++) {
      simMs += 16;
      if (rafHolder.cb) rafHolder.cb(simMs);
    }
    assert.equal(shadowBlurSets, 0, "2.5D engine must keep zero shadowBlur");
    assert.equal(gradientCalls, 0, "2.5D engine must keep zero per-frame gradients");
    engine.destroy();
  } finally {
    (globalThis as any).requestAnimationFrame = origRaf;
    (globalThis as any).cancelAnimationFrame = origCancelRaf;
  }

  // Static contract check for Pixel engine & GroupPixelTown.vue direct-to-bed behavior
  const pixelSrc = readFileSync("web/src/office-engine-pixel.js", "utf8");
  assert.doesNotMatch(pixelSrc, /if \(a\.kind !== "employee" \|\| a\.sleeping\) continue;/, "pixel bed loop must include sleeping employees");
  assert.doesNotMatch(pixelSrc, /if \(isResident \|\| actor\.sleeping\)\s*\{\s*nextRestState = "none";/, "pixel upsertActor must preserve restState & bedId for sleeping employees");

  const townVueSrc = readFileSync("web/src/GroupPixelTown.vue", "utf8");
  assert.match(townVueSrc, /intent\.sleeping !== undefined/, "GroupPixelTown mergeNpcIntents must sync intent.sleeping");
  assert.match(townVueSrc, /zone:\s*isSleeping \? "bedroom" : "plaza"/, "GroupPixelTown sleeping fallback must default to bedroom");
});
