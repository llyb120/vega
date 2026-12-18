import { randomBytes } from "node:crypto";
import type { Engine } from "./engine";
import type { Group } from "./groups";
import { parseMentions } from "./names";
import { requestText } from "./group-dispatch";
import type { Task } from "./employee";
import type { Store } from "./store";
import {
  BOND_KIND,
  bondStorageId,
  employeeMoodWeathers,
  ensureSoul,
  moodToWeather,
  peerKeyForUser,
  resolveEffectiveMood,
  type EmployeeBond,
  type EmployeeSoul,
  type MoodId,
  type RelationshipStage,
} from "./soul";
import type { MoodWeatherId } from "../../shared/mood-weather";
import { beijingParts } from "../../shared/time";
import {
  DEFAULT_VIVIDNESS_TIER,
  DEFAULT_WAKE_OVERRIDE_MS,
  MAX_WAKE_OVERRIDE_MS,
  MIN_WAKE_OVERRIDE_MS,
  NPC_ACTIVITY_LABELS,
  TASK_DONE_WAKE_GRACE_MS,
  TOWN_DAY_CYCLE_MS,
  TOWN_NIGHT_SLEEP_END_HOUR,
  TOWN_NIGHT_SLEEP_START_HOUR,
  TOWN_NOON_NAP_END_HOUR,
  TOWN_NOON_NAP_START_HOUR,
  TOWN_TROPHY_ICONS,
  TOWN_ZONES,
  TOWN_ZONE_LABELS,
  computeTownClock,
  dayPhaseForHour,
  isResidentMode,
  isTownTrophyIcon,
  isTownWeatherId,
  isTownZoneId,
  isVividnessTier,
  scheduledRestForHour,
  type BoardReactionItem,
  type BoardReactionPayload,
  type CoopJournalEntry,
  type NpcActivity,
  type NpcIntentUpdate,
  type NpcLifeState,
  type NpcNeeds,
  type NpcPriority,
  type NpcRelationDossierItem,
  type NpcRestState,
  type NpcWorldState,
  type TavernTopic,
  type TownAmbientWeatherId,
  type TownBondView,
  type TownBubblePayload,
  type TownChronicle,
  type TownChroniclesOptions,
  type TownChroniclesResponse,
  type TownMomentComment,
  type TownMomentItem,
  type TownMomentKind,
  type TownMomentMemberSummary,
  type TownMomentParticipant,
  type TownMomentTaskCard,
  type TownNpcDossier,
  type TownNpcSleepSchedule,
  type TownNpcSleepSource,
  type TownNpcSnapshot,
  type TownRumorView,
  type TownSettingsPatch,
  type TownSideQuest,
  type TownSnapshot,
  type TownState,
  type TownTaskSummary,
  type TownTrophy,
  type TownTrophyIcon,
  type TownTrophyShelf,
  type TownViewportSummary,
  type TownWakeAllResponse,
  type TownWakeNpcResponse,
  type TownWeatherId,
  type TownWorldEvent,
  type TownWorldEventKind,
  type TownZoneId,
} from "../../shared/town-types";
import { OFFICE_BEDROOM_BED_COUNT, OFFICE_BEDROOM_BED_IDS } from "../../shared/office-layout";
import {
  NPC_WORLD_STATE_KIND,
  TOWN_STATE_KIND,
  appendEpisodicEntry,
  detectChatWorldIntent,
  ensureNpcLifeState,
  extractSafeWorkFlavor,
  getEpisodicEntries,
  isSeriousWorkMessage,
  recordPrivateChatEpisodic,
  sanitizeTownText,
} from "./town-memory";
import {
  TownDramaEngine,
  buildDramaActorInfo,
  listChronicles,
  listGroupNpcBonds,
  loadRumorBoard,
  normalizeBudgetLedger,
  pickWakeUpLine,
  seedTownRumor,
} from "./town-drama";
import { assert } from "./util";

/**
 * Layer 1 Deterministic Living-World Simulation Engine for 「现代创意工作室 (Vega Studio)」.
 *
 * - Runs a 5-second zero-token simulation tick ONLY for groups with active viewers (idle = 0 CPU / 0 tokens).
 * - Strict semantic-only state `(zone, slotId, activity)` — NEVER stores or emits tile `{x, y}` coordinates!
 * - Synchronized to real-world Beijing wall clock with a cozy late-night awake guardrail (`nap <= 25%`).
 * - Immutable per-group layout (`layoutSeed` locked to `0`, derived purely from `groupId`).
 * - All state persists inside `objects(kind, id, data)` keyed by `g:<groupId>` — ZERO DB Schema v6 changes.
 */

export const TOWN_TROPHIES_KIND = "town-trophies";
export const TOWN_SIDE_QUEST_KIND = "town-side-quest";
export const TOWN_CHRONICLE_READ_KIND = "town-chronicle-read";

export type TownSimOptions = {
  tickIntervalMs?: number;
  dayCycleMs?: number;
  viewerIdleMs?: number;
  offlineThresholdMs?: number;
  chronicleMinIntervalMs?: number;
  encounterCooldownMs?: number;
  now?: () => number;
};

type Viewer = { id: string; role: string };

type ActiveViewerEntry = {
  userId: string;
  updatedAt: number;
  hidden: boolean;
  mode: "town" | "strip" | "classic";
  visibleZones: Set<TownZoneId>;
  visibleNpcIds: Set<string>;
  focusedNpcId?: string | null;
};

type PendingBoardWatch = {
  groupId: string;
  messageSeq?: number;
  promptText: string;
  userId: string;
  pickedIds: Set<string>;
  bystanderIds: string[];
  timer?: ReturnType<typeof setTimeout>;
  createdAt: number;
};

const DEFAULT_OPTS = {
  tickIntervalMs: 5_000,
  dayCycleMs: TOWN_DAY_CYCLE_MS,
  viewerIdleMs: 5 * 60_000,
  offlineThresholdMs: 2 * 60 * 60_000,
  chronicleMinIntervalMs: 4 * 60 * 60_000,
  encounterCooldownMs: 5 * 60_000,
};

export const WEATHER_MIN_INTERVAL_MS = 20 * 60_000;
export const WEATHER_MAX_INTERVAL_MS = 40 * 60_000;
export const NIGHT_MAX_NAP_RATIO = 0.25;

export {
  TOWN_NOON_NAP_START_HOUR,
  TOWN_NOON_NAP_END_HOUR,
  TOWN_NIGHT_SLEEP_START_HOUR,
  TOWN_NIGHT_SLEEP_END_HOUR,
  DEFAULT_WAKE_OVERRIDE_MS,
  MIN_WAKE_OVERRIDE_MS,
  MAX_WAKE_OVERRIDE_MS,
  TASK_DONE_WAKE_GRACE_MS,
  scheduledRestForHour,
};

const REST_OVERFLOW_SLOTS: ReadonlyArray<{ zone: TownZoneId; slotId: string }> = Object.freeze([
  { zone: "residence", slotId: "residence_sleep_1" },
  { zone: "residence", slotId: "residence_sleep_2" },
  { zone: "residence", slotId: "residence_sleep_3" },
  { zone: "residence", slotId: "residence_sleep_4" },
  { zone: "plaza", slotId: "plaza_spot_1" },
  { zone: "plaza", slotId: "plaza_spot_2" },
  { zone: "plaza", slotId: "plaza_spot_3" },
  { zone: "plaza", slotId: "plaza_spot_4" },
  { zone: "residence", slotId: "residence_porch_1" },
  { zone: "residence", slotId: "residence_porch_2" },
  { zone: "residence", slotId: "residence_porch_3" },
  { zone: "residence", slotId: "residence_porch_4" },
]);

const BACK_TO_BED_RE = /(?:回|去)(?:卧室|床上)?(?:继续)?(?:睡(?:觉|一?会儿?)?|午休|补觉|躺(?:一?会儿?|一下)?)|继续睡(?:吧|会儿)?|去卧室打个盹/;
const WAKE_COFFEE_RE = /咖啡|茶水间|喝杯|美式|拿铁|提神|续杯/;

export function resolveRestState(world: Pick<NpcWorldState, "activity" | "priority">): NpcRestState {
  if (world.priority === "sleeping" || world.activity === "sleeping_mode" || world.activity === "sleep") return "sleep";
  if (world.activity === "nap") return "nap";
  return "none";
}

function isRestingWorld(world: Pick<NpcWorldState, "activity" | "priority">): boolean {
  return (
    world.priority === "sleeping" ||
    world.priority === "scheduled_rest" ||
    world.activity === "sleeping_mode" ||
    world.activity === "nap" ||
    world.activity === "sleep"
  );
}

function isWakeOverrideActive(world: Pick<NpcWorldState, "wakeOverrideUntil">, now: number): boolean {
  return typeof world.wakeOverrideUntil === "number" && Number.isFinite(world.wakeOverrideUntil) && world.wakeOverrideUntil > now;
}

function clampWakeDurationMs(raw?: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_WAKE_OVERRIDE_MS;
  return Math.round(clamp(num, MIN_WAKE_OVERRIDE_MS, MAX_WAKE_OVERRIDE_MS));
}

function isTaskAttention(task: Task): boolean {
  return task.status === "waiting" || task.status === "approval";
}

function isTaskActiveOrPending(task: Task): boolean {
  if (
    task.status === "running" ||
    task.status === "recovering" ||
    task.status === "queued" ||
    task.status === "pending" ||
    task.status === "background_wait"
  ) {
    return true;
  }
  // Future recurring/one-shot scheduled tasks sit in "deferred" until due; only treat non-scheduled or queuedFire as busy.
  if (task.status === "deferred" && (!task.schedule || Boolean(task.schedule.queuedFire))) {
    return true;
  }
  return false;
}

/**
 * Deterministic, sticky, strictly conflict-free bedroom bed allocation with graceful lounge overflow.
 * - Guarantees at most 1 NPC per bed (`bed_1`..`bed_<bedCount>`).
 * - Gives `entry.sleeping === true` bots (manual or scheduled hibernation) top priority for bedroom beds
 *   ahead of casual town nappers (`scheduled_rest` / `nap` / night `sleep`).
 * - Immediately releases `bedId` for any awake or working NPC.
 * - Excess sleeping/resting NPCs beyond `bedCount` overflow onto distinct `residence_sleep_1..4` & lounge slots.
 */
export function assignRestSlots(
  entries: ReadonlyArray<{ employeeId: string; sleeping: boolean; world: NpcWorldState }>,
  opts: { now: number; bedCount?: number },
): string[] {
  const maxBeds = Math.max(0, Math.min(OFFICE_BEDROOM_BED_IDS.length, opts.bedCount ?? OFFICE_BEDROOM_BED_COUNT));
  const validBeds = OFFICE_BEDROOM_BED_IDS.slice(0, maxBeds);
  const validBedSet = new Set<string>(validBeds);
  const changedIds: string[] = [];

  const resters: Array<{ employeeId: string; sleeping: boolean; world: NpcWorldState }> = [];
  for (const entry of entries) {
    const { world } = entry;
    const isHardSleeping = Boolean(entry.sleeping || world.priority === "sleeping");
    const expectedRest: NpcRestState = isHardSleeping ? "sleep" : resolveRestState(world);
    const wantsBed =
      isHardSleeping ||
      world.priority === "scheduled_rest" ||
      (world.zone === "bedroom" && (world.activity === "nap" || world.activity === "sleep"));
    if (!wantsBed) {
      let dirty = false;
      if (world.bedId !== undefined) {
        world.bedId = undefined;
        dirty = true;
      }
      if (world.restState !== expectedRest) {
        world.restState = expectedRest;
        dirty = true;
      }
      if (dirty) {
        world.stateVersion += 1;
        world.updatedAt = opts.now;
        changedIds.push(entry.employeeId);
      }
      continue;
    }
    resters.push({ employeeId: entry.employeeId, sleeping: isHardSleeping, world });
  }

  if (!resters.length) return changedIds;

  const usedBeds = new Set<string>();
  const usedOverflow = new Set<string>();
  const assigned = new Map<string, { zone: TownZoneId; slotId: string; bedId?: string }>();

  const sleepingResters = resters.filter((r) => r.sleeping);
  const casualResters = resters.filter((r) => !r.sleeping);
  const casualHeldBeds = new Set<string>();
  for (const c of casualResters) {
    if (c.world.bedId && validBedSet.has(c.world.bedId)) casualHeldBeds.add(c.world.bedId);
  }

  const sortBedHolders = (list: typeof resters) =>
    list
      .filter((r) => r.world.bedId && validBedSet.has(r.world.bedId))
      .sort((a, b) => {
        const bi = validBeds.indexOf(a.world.bedId as any) - validBeds.indexOf(b.world.bedId as any);
        if (bi !== 0) return bi;
        const hd = stableHash(a.employeeId) - stableHash(b.employeeId);
        return hd !== 0 ? hd : a.employeeId.localeCompare(b.employeeId);
      });

  const sortUnassigned = (list: typeof resters) =>
    list
      .filter((r) => !assigned.has(r.employeeId))
      .sort((a, b) => {
        const diff = (a.world.needs.energy ?? 50) - (b.world.needs.energy ?? 50);
        if (Math.abs(diff) > 0.001) return diff;
        const hd = stableHash(a.employeeId) - stableHash(b.employeeId);
        return hd !== 0 ? hd : a.employeeId.localeCompare(b.employeeId);
      });

  const stillNeedOverflow: typeof resters = [];

  // Tier 1 (Top Priority): `sleeping === true` bots keep existing bed claims first, then claim empty beds
  // before preempting casual nappers when all 4 beds are full; >4 sleepers overflow to `residence_sleep_1..4`.
  for (const h of sortBedHolders(sleepingResters)) {
    const bid = h.world.bedId!;
    if (usedBeds.has(bid)) continue;
    usedBeds.add(bid);
    assigned.set(h.employeeId, { zone: "bedroom", slotId: `bedroom_${bid}`, bedId: bid });
  }
  for (const item of sortUnassigned(sleepingResters)) {
    const freeBed =
      validBeds.find((bid) => !usedBeds.has(bid) && !casualHeldBeds.has(bid)) ||
      validBeds.find((bid) => !usedBeds.has(bid));
    if (freeBed) {
      usedBeds.add(freeBed);
      assigned.set(item.employeeId, { zone: "bedroom", slotId: `bedroom_${freeBed}`, bedId: freeBed });
    } else {
      const existingOverflow = REST_OVERFLOW_SLOTS.find(
        (s) => s.slotId === item.world.slotId && s.zone === item.world.zone && !usedOverflow.has(s.slotId),
      );
      if (existingOverflow) {
        usedOverflow.add(existingOverflow.slotId);
        assigned.set(item.employeeId, { zone: existingOverflow.zone, slotId: existingOverflow.slotId, bedId: undefined });
      } else {
        stillNeedOverflow.push(item);
      }
    }
  }

  // Tier 2: Casual scheduled/autonomous resters keep surviving valid bed claims, then take remaining free beds.
  for (const h of sortBedHolders(casualResters)) {
    const bid = h.world.bedId!;
    if (usedBeds.has(bid)) continue;
    usedBeds.add(bid);
    assigned.set(h.employeeId, { zone: "bedroom", slotId: `bedroom_${bid}`, bedId: bid });
  }
  for (const item of sortUnassigned(casualResters)) {
    const freeBed = validBeds.find((bid) => !usedBeds.has(bid));
    if (freeBed) {
      usedBeds.add(freeBed);
      assigned.set(item.employeeId, { zone: "bedroom", slotId: `bedroom_${freeBed}`, bedId: freeBed });
    } else {
      const existingOverflow = REST_OVERFLOW_SLOTS.find(
        (s) => s.slotId === item.world.slotId && s.zone === item.world.zone && !usedOverflow.has(s.slotId),
      );
      if (existingOverflow) {
        usedOverflow.add(existingOverflow.slotId);
        assigned.set(item.employeeId, { zone: existingOverflow.zone, slotId: existingOverflow.slotId, bedId: undefined });
      } else {
        stillNeedOverflow.push(item);
      }
    }
  }

  let overflowCursor = 0;
  for (const item of stillNeedOverflow) {
    const freeSlot = REST_OVERFLOW_SLOTS.find((s) => !usedOverflow.has(s.slotId));
    const chosen = freeSlot || REST_OVERFLOW_SLOTS[overflowCursor % REST_OVERFLOW_SLOTS.length];
    overflowCursor++;
    usedOverflow.add(chosen.slotId);
    assigned.set(item.employeeId, { zone: chosen.zone, slotId: chosen.slotId, bedId: undefined });
  }

  for (const item of resters) {
    const target = assigned.get(item.employeeId)!;
    const expectedRest: NpcRestState = item.sleeping ? "sleep" : resolveRestState(item.world);
    const nextAct: NpcActivity = item.sleeping ? "sleep" : item.world.activity;
    const prevZone = item.world.zone;
    const prevSlot = item.world.slotId;
    const prevBed = item.world.bedId;
    const prevRest = item.world.restState;
    const prevAct = item.world.activity;
    if (
      prevZone !== target.zone ||
      prevSlot !== target.slotId ||
      prevBed !== target.bedId ||
      prevRest !== expectedRest ||
      prevAct !== nextAct
    ) {
      item.world.zone = target.zone;
      item.world.slotId = target.slotId;
      item.world.bedId = target.bedId;
      item.world.restState = expectedRest;
      item.world.activity = nextAct;
      item.world.stateVersion += 1;
      item.world.lastMovedAt = opts.now;
      item.world.updatedAt = opts.now;
      changedIds.push(item.employeeId);
    }
  }

  return changedIds;
}

const HARD_PREEMPTED_PRIORITIES = new Set<NpcPriority>([
  "sleeping",
  "task_attention",
  "task_running",
  "talking_to_player",
]);

const STAGE_TITLES: Record<RelationshipStage, string> = {
  hostile: "保持距离的同事",
  wary: "尚在磨合的新同事",
  stranger: "刚入组的同行伙伴",
  acquaintance: "常碰面的熟识同事",
  friendly: "并肩推进的融洽伙伴",
  trusted: "心照不宣的资深拍档",
  soulmate: "默契十足的核心搭档",
};

const MOOD_FRIENDLY_LABELS: Record<MoodId, string> = {
  excited: "精神抖擞、兴致高涨",
  proud: "顺利交付后有点小得意",
  playful: "心情轻快、爱开玩笑",
  curious: "眼冒好奇小星星",
  content: "惬意舒坦、节奏松弛",
  warm: "心里暖洋洋的",
  focused: "思路清亮、节奏稳当",
  serene: "平静安然、不急不躁",
  annoyed: "略有点小脾气",
  stressed: "弦绷得有点紧",
  flustered: "有点小害羞或手忙脚乱",
  defensive: "偏谨慎慢热",
  tired: "微微犯困、需要充电",
  deflated: "刚碰壁有点小失落",
  lonely: "好久没找你聊有点惦记",
  bored: "闲得想找点新鲜事干",
};

const MOOD_WEATHER_SCORE: Record<MoodWeatherId, number> = {
  sparkle_sun: 0,
  sun: 1,
  partly_cloudy: 2,
  breeze: 3,
  cloudy: 4,
  drizzle: 5,
  rain: 6,
  thunder: 7,
};

const BRIGHT_WEATHERS = new Set<TownAmbientWeatherId>([
  "sparkle_sun",
  "sun",
  "breeze",
  "sakura_wind",
  "rainbow_clear",
]);

const COZY_GLOOM_WEATHERS = new Set<TownAmbientWeatherId>([
  "cloudy",
  "overcast_mist",
  "drizzle",
  "rain",
  "snow",
]);

/** Natural Markov transition weights across all 12 ambient weathers (`storm_fog` is outage-only!). */
export const WEATHER_MARKOV_TRANSITIONS: Readonly<
  Record<TownAmbientWeatherId, ReadonlyArray<readonly [TownAmbientWeatherId, number]>>
> = Object.freeze({
  sparkle_sun: [["sun", 35], ["breeze", 25], ["partly_cloudy", 22], ["sakura_wind", 18]],
  sun: [["partly_cloudy", 28], ["breeze", 26], ["sparkle_sun", 24], ["sakura_wind", 22]],
  partly_cloudy: [["sun", 26], ["breeze", 24], ["cloudy", 26], ["overcast_mist", 12], ["sakura_wind", 12]],
  breeze: [["sakura_wind", 30], ["partly_cloudy", 26], ["sun", 24], ["sparkle_sun", 12], ["cloudy", 8]],
  cloudy: [["drizzle", 28], ["overcast_mist", 24], ["partly_cloudy", 22], ["snow", 16], ["rain", 10]],
  overcast_mist: [["partly_cloudy", 30], ["drizzle", 24], ["cloudy", 22], ["sun", 14], ["snow", 10]],
  drizzle: [["rain", 32], ["cloudy", 24], ["rainbow_clear", 24], ["overcast_mist", 12], ["snow", 8]],
  rain: [["rainbow_clear", 36], ["thunder", 22], ["drizzle", 24], ["cloudy", 18]],
  thunder: [["rain", 44], ["rainbow_clear", 32], ["cloudy", 16], ["overcast_mist", 8]],
  snow: [["partly_cloudy", 28], ["cloudy", 24], ["overcast_mist", 22], ["sparkle_sun", 16], ["breeze", 10]],
  sakura_wind: [["sun", 30], ["sparkle_sun", 26], ["breeze", 26], ["partly_cloudy", 18]],
  rainbow_clear: [["sun", 38], ["sparkle_sun", 34], ["breeze", 18], ["partly_cloudy", 10]],
});

const INITIAL_WEATHER_POOL: readonly TownAmbientWeatherId[] = [
  "partly_cloudy",
  "sun",
  "breeze",
  "sparkle_sun",
  "sakura_wind",
  "overcast_mist",
];

function newId(prefix: string) {
  return `${prefix}_${randomBytes(5).toString("hex")}`;
}

function clamp(v: number, min: number, max: number) {
  return Math.max(min, Math.min(max, v));
}

function stableHash(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 16777619) >>> 0;
  }
  return h;
}

function disabledFeatureError(message: string, feature: string): Error & { statusCode: number; data: { disabled: true; feature: string } } {
  return Object.assign(new Error(message), {
    statusCode: 410,
    data: { disabled: true as const, feature },
  });
}

/** Deterministic 20–40 min cadence between noticeable ambient weather transitions. */
export function nextWeatherIntervalMs(groupId: string, weatherUpdatedAt: number): number {
  const bucket = Math.floor(Math.max(0, weatherUpdatedAt) / 600_000);
  const spanMin = (WEATHER_MAX_INTERVAL_MS - WEATHER_MIN_INTERVAL_MS) / 60_000; // 20
  const offsetMin = stableHash(`${groupId}:wint:${bucket}`) % (spanMin + 1); // 0..20
  return WEATHER_MIN_INTERVAL_MS + offsetMin * 60_000;
}

export function pickInitialWeather(groupId: string, townHour: number): TownAmbientWeatherId {
  const phase = dayPhaseForHour(townHour);
  const idx = stableHash(`${groupId}:winit`) % INITIAL_WEATHER_POOL.length;
  if (phase === "dawn" && idx % 3 === 0) return "overcast_mist";
  return INITIAL_WEATHER_POOL[idx];
}

/**
 * Smooth natural Markov weather transitions across all 12 ambient weathers,
 * gently nudged by time-of-day and team mood. NEVER returns `storm_fog` unless overridden by `activeEvent`.
 */
export function computeNextAmbientWeather(input: {
  groupId: string;
  current: TownWeatherId;
  moodWeathers: readonly MoodWeatherId[];
  activeEvent: TownWorldEvent | null;
  townHour: number;
  now: number;
  /** Optional deterministic roll in `[0, 1)` for testing specific branches. */
  roll?: number;
}): TownWeatherId {
  if (input.activeEvent?.weatherOverride) return input.activeEvent.weatherOverride;

  // Recover smoothly from outage `storm_fog` once `mist_outage` finishes.
  const baseCurrent: TownAmbientWeatherId =
    input.current === "storm_fog" || !(input.current in WEATHER_MARKOV_TRANSITIONS)
      ? "overcast_mist"
      : (input.current as TownAmbientWeatherId);

  const phase = dayPhaseForHour(input.townHour);
  const avgMoodScore = input.moodWeathers.length
    ? input.moodWeathers.reduce((sum, w) => sum + (MOOD_WEATHER_SCORE[w] ?? 2), 0) / input.moodWeathers.length
    : 2.2;

  const baseEdges = WEATHER_MARKOV_TRANSITIONS[baseCurrent];
  const weightMap = new Map<TownAmbientWeatherId, number>();
  for (const [target, w] of baseEdges) weightMap.set(target, w);

  // Subtle time-of-day atmospheric nudges (e.g. dawn → overcast_mist, dusk → breeze/rainbow)
  if (phase === "dawn" && baseCurrent !== "overcast_mist") {
    weightMap.set("overcast_mist", (weightMap.get("overcast_mist") ?? 0) + 18);
    if (baseCurrent !== "breeze") weightMap.set("breeze", (weightMap.get("breeze") ?? 0) + 6);
  } else if (phase === "dusk") {
    if (baseCurrent !== "breeze") weightMap.set("breeze", (weightMap.get("breeze") ?? 0) + 10);
    if (baseCurrent === "rain" || baseCurrent === "drizzle") {
      weightMap.set("rainbow_clear", (weightMap.get("rainbow_clear") ?? 0) + 10);
    }
  } else if (phase === "night") {
    if (baseCurrent === "cloudy" || baseCurrent === "overcast_mist" || baseCurrent === "drizzle") {
      weightMap.set("snow", (weightMap.get("snow") ?? 0) + 8);
    }
    if (baseCurrent !== "overcast_mist") {
      weightMap.set("overcast_mist", (weightMap.get("overcast_mist") ?? 0) + 6);
    }
  }

  // Gentle team mood influence (never overwhelms natural transitions)
  const candidates: Array<[TownAmbientWeatherId, number]> = [];
  let total = 0;
  for (const [target, rawWeight] of weightMap.entries()) {
    let w = rawWeight;
    if (avgMoodScore < 2.5 && BRIGHT_WEATHERS.has(target)) {
      w *= 1.35;
    } else if (avgMoodScore > 4.2 && COZY_GLOOM_WEATHERS.has(target)) {
      w *= 1.35;
    } else if (avgMoodScore > 5.2 && target === "thunder") {
      w *= 1.25;
    }
    candidates.push([target, w]);
    total += w;
  }

  const r =
    typeof input.roll === "number" && Number.isFinite(input.roll)
      ? clamp(input.roll, 0, 0.999999)
      : (stableHash(`${input.groupId}:wroll:${Math.floor(input.now / 60_000)}:${baseCurrent}`) % 10_000) / 10_000;
  let threshold = r * total;
  for (const [target, w] of candidates) {
    threshold -= w;
    if (threshold <= 0) return target;
  }
  return candidates[0]?.[0] ?? "partly_cloudy";
}

const COZY_NIGHT_SPOTS: ReadonlyArray<{ zone: TownZoneId; activity: NpcActivity }> = [
  { zone: "tavern", activity: "sit_coffee" },
  { zone: "library", activity: "read_memory" },
  { zone: "altar", activity: "idle" },
  { zone: "plaza", activity: "stroll" },
  { zone: "workshop", activity: "idle" },
];

/**
 * Cozy late-night awake guardrail:
 * When a human viewer is actively online during `night` (`21:30–05:29`), caps non-sleeping NPC
 * casual `nap` ratio at `<= 25%` (`Math.floor(awakeCount * 0.25)`) so the studio stays warm and alive.
 * Returns the employeeIds that were gently woken to cozy lamp-lit spots.
 */
export function enforceLateNightAwakeGuardrail(
  entries: ReadonlyArray<{ employeeId: string; sleeping: boolean; world: NpcWorldState }>,
  opts: { townHour: number; viewerOnline: boolean; now: number },
): string[] {
  if (!opts.viewerOnline || dayPhaseForHour(opts.townHour) !== "night") return [];
  const awake = entries.filter((e) => !e.sleeping && e.world.priority !== "sleeping");
  if (!awake.length) return [];

  const maxNappers = Math.floor(awake.length * NIGHT_MAX_NAP_RATIO);
  const nappers = awake.filter((e) => e.world.priority === "autonomous" && e.world.activity === "nap");
  if (nappers.length <= maxNappers) return [];

  // Keep the tiredest `maxNappers` napping; wake the rest into warm lamp-lit studio corners.
  const sorted = [...nappers].sort((a, b) => {
    const diff = (a.world.needs.energy ?? 50) - (b.world.needs.energy ?? 50);
    if (Math.abs(diff) > 0.001) return diff;
    return stableHash(a.employeeId) - stableHash(b.employeeId);
  });

  const wokenIds: string[] = [];
  const toWake = sorted.slice(maxNappers);
  for (let i = 0; i < toWake.length; i++) {
    const item = toWake[i];
    const spot = COZY_NIGHT_SPOTS[(stableHash(item.employeeId) + i) % COZY_NIGHT_SPOTS.length];
    item.world.zone = spot.zone;
    item.world.activity = spot.activity;
    item.world.slotId = semanticSlotId(spot.zone, spot.activity, item.employeeId, i);
    item.world.restState = "none";
    item.world.bedId = undefined;
    item.world.stateVersion += 1;
    item.world.lastMovedAt = opts.now;
    item.world.updatedAt = opts.now;
    wokenIds.push(item.employeeId);
  }
  return wokenIds;
}

export const AUTONOMOUS_ROUTINE_STEP_MS = 120_000; // 2-minute staggered rolling routine rhythm
const AUTONOMOUS_ZONES: readonly TownZoneId[] = TOWN_ZONES.filter((z) => z !== "bedroom");

export function slotBelongsToZone(slotId: string | undefined, zone: TownZoneId): boolean {
  if (!slotId) return false;
  switch (zone) {
    case "tavern": return slotId.startsWith("tavern_");
    case "guild_board": return slotId.startsWith("board_") || slotId.startsWith("meeting_");
    case "workshop": return slotId.startsWith("workshop_");
    case "library": return slotId.startsWith("library_");
    case "residence": return slotId.startsWith("residence_");
    case "bedroom": return slotId.startsWith("bedroom_");
    case "plaza": return slotId.startsWith("plaza_");
    case "gate": return slotId.startsWith("gate_");
    case "altar": return slotId.startsWith("altar_");
    case "trophy_shelf": return slotId.startsWith("trophy_");
  }
}

function semanticSlotId(zone: TownZoneId, activity: NpcActivity, employeeId: string, indexHint?: number): string {
  const baseIdx = (indexHint ?? stableHash(employeeId)) >>> 0;
  const idx = (baseIdx % 4) + 1;
  switch (zone) {
    case "tavern": return activity === "sit_coffee" ? `tavern_seat_${idx}` : `tavern_lounge_${idx}`;
    case "guild_board": return `board_watch_${idx}`;
    case "workshop": return `workshop_desk_${idx}`;
    case "library": return `library_desk_${idx}`;
    case "residence": return activity === "sleeping_mode" || activity === "sleep" || activity === "nap" ? `residence_sleep_${idx}` : `residence_porch_${idx}`;
    case "bedroom": return activity === "sleep" || activity === "nap" ? `bedroom_bed_${idx}` : `bedroom_idle_${(baseIdx % 2) + 1}`;
    case "plaza": return activity === "alert_help" ? `plaza_alert_${idx}` : `plaza_spot_${idx}`;
    case "gate": return `gate_dock_${idx}`;
    case "altar": return `altar_stone_${idx}`;
    case "trophy_shelf": return `trophy_view_${idx}`;
  }
}

// ---------------------------------------------------------------------------
// Layer 1 Pure Utility AI (Soul 18 Personalities × 12 Traits × 2D Mood × Real Clock)
// ---------------------------------------------------------------------------

export type UtilityContext = {
  employeeId: string;
  soul: EmployeeSoul;
  mood: MoodId;
  moodValence: number;
  moodArousal: number;
  needs: NpcNeeds;
  townHour: number;
  weather: TownWeatherId;
  activeEvent: TownWorldEvent | null;
  hasTrophies: boolean;
  viewerOnline?: boolean;
  wakeOverrideActive?: boolean;
  seed?: number;
  /** Real epoch ms for brisk staggered ~2 min routine rhythm (falls back to townHour bucket when omitted). */
  now?: number;
  /** Current zone occupied by the NPC (enables smooth dwell fatigue so static bonuses never trap NPCs). */
  currentZone?: TownZoneId;
  /** Recently visited zones (newest first) to avoid monotonous A↔B ping-pong. */
  recentZones?: readonly TownZoneId[];
  /** How long (ms) the NPC has dwelled in `currentZone` since `lastMovedAt`. */
  dwellMs?: number;
};

export function selectAutonomousIntent(ctx: UtilityContext): {
  zone: TownZoneId;
  activity: NpcActivity;
  slotId: string;
} {
  const h = ((ctx.townHour % 24) + 24) % 24;
  const phase = dayPhaseForHour(h);
  const isRain = ctx.weather === "rain" || ctx.weather === "drizzle" || ctx.weather === "thunder" || ctx.weather === "storm_fog";
  const isScenic = ctx.weather === "snow" || ctx.weather === "sakura_wind" || ctx.weather === "rainbow_clear" || ctx.weather === "overcast_mist";
  const isNight = phase === "night";
  const isDawn = phase === "dawn";
  const isMorning = h >= 8.5 && h < 13;
  const isAfternoon = h >= 13 && h < 17;
  const isDusk = phase === "dusk" || phase === "evening";

  const isNightOwl = ctx.soul.traits.includes("night_owl");
  const isEarlyBird = ctx.soul.traits.includes("early_bird");
  const isShy = ctx.soul.traits.includes("group_shy");
  const isLively = ctx.soul.traits.includes("group_lively");
  const p = ctx.soul.personality;

  const scores: Record<TownZoneId, number> = {
    plaza: 22,
    tavern: 23,
    guild_board: 20,
    workshop: 21,
    library: 20,
    gate: 15,
    altar: 15,
    residence: 12,
    bedroom: -999,
    trophy_shelf: ctx.hasTrophies ? 18 : 8,
  };

  // Needs drive core utility
  if (ctx.needs.energy < 32 && !ctx.wakeOverrideActive) {
    scores.residence += ctx.viewerOnline && isNight ? 18 : 34;
    scores.tavern += 20;
  } else if (ctx.needs.energy < 32 && ctx.wakeOverrideActive) {
    scores.tavern += 32;
  }
  if (ctx.needs.social < 45) {
    scores.tavern += 24;
    scores.plaza += 18;
  }
  if (ctx.needs.focus > 68) {
    scores.workshop += 14;
    scores.library += 14;
  }
  if (ctx.needs.curiosity < 50) {
    scores.guild_board += 18;
    scores.gate += 15;
    scores.library += 14;
  }

  // Real-world wall-clock circadian atmosphere (balanced across studio zones so no single zone traps NPCs)
  if (isDawn) {
    scores.guild_board += isEarlyBird ? 26 : 12;
    scores.workshop += 10;
    scores.plaza += isEarlyBird ? 14 : 6;
    scores.tavern += 14;
    if (isNightOwl) scores.residence += 20;
  } else if (isMorning) {
    scores.workshop += 14;
    scores.library += 12;
    scores.guild_board += 10;
    scores.tavern += 10;
    scores.plaza += 8;
  } else if (isAfternoon) {
    scores.tavern += 14;
    scores.plaza += 12;
    scores.workshop += 12;
    scores.library += 10;
    scores.guild_board += 10;
  } else if (isDusk) {
    scores.tavern += 16;
    scores.plaza += 14;
    scores.altar += 12;
    scores.library += 8;
    scores.workshop += 6;
    scores.trophy_shelf += ctx.hasTrophies ? 12 : 0;
  } else if (isNight) {
    if (isNightOwl) {
      scores.tavern += 18;
      scores.altar += 18;
      scores.library += 16;
      scores.workshop += 10;
    } else if (ctx.viewerOnline) {
      // Warm lamp-lit late-night studio ambiance while a human is watching
      scores.tavern += 16;
      scores.library += 14;
      scores.altar += 14;
      scores.plaza += 12;
      scores.workshop += 10;
      scores.residence += 10;
    } else {
      scores.residence += 26;
      scores.tavern += 14;
    }
  }

  // Weather shelter: rain/storm pulls wanderers indoors to coffee bar / whiteboard / desk
  if (isRain) {
    scores.tavern += 28;
    scores.library += 22;
    scores.workshop += 16;
    scores.residence += 10;
    scores.plaza -= 18;
    scores.gate -= 20;
    scores.altar -= 16;
  } else if (isScenic) {
    // Snow / sakura_wind / rainbow_clear / overcast_mist draw glances to the floor-to-ceiling window & hot coffee
    scores.altar += 16;
    scores.tavern += 10;
  }

  // World event attraction
  if (ctx.activeEvent) {
    if (ctx.activeEvent.kind === "harvest_fireworks" || ctx.activeEvent.kind === "wandering_merchant") {
      scores.plaza += 32;
    } else if (
      ctx.activeEvent.kind === "mist_outage" ||
      ctx.activeEvent.kind === "rainstorm_hearth" ||
      ctx.activeEvent.kind === "coffee_shortage" ||
      ctx.activeEvent.kind === "tavern_celebration"
    ) {
      scores.tavern += 34;
    }
  }

  // Personality × Trait × 2D Mood flavor
  if (p === "scholarly_nerd" || p === "perfectionist" || p === "calm_mentor") {
    scores.library += 14;
    scores.workshop += 10;
  }
  if (p === "workaholic_ace") {
    scores.guild_board += 16;
    scores.workshop += 16;
  }
  if (p === "sunshine" || p === "cheerful_joker" || p === "sly_fox" || isLively) {
    scores.tavern += 12;
    scores.plaza += 12;
  }
  if (p === "poetic_dreamer" || p === "zen_chill") {
    scores.altar += 14;
    scores.gate += 12;
  }
  if (p === "rebellious_cat" || p === "minimalist_cool" || isShy) {
    scores.library += 12;
    scores.residence += 10;
    scores.tavern -= 6;
  }
  if (p === "curious_spark" || p === "dramatic_soul") {
    scores.gate += 14;
    scores.guild_board += 12;
  }
  if (ctx.moodValence < -15) {
    scores.tavern += 12;
    scores.residence += 10;
  }
  if (ctx.moodArousal > 20) {
    scores.plaza += 10;
    scores.guild_board += 10;
  }

  // Smooth dwell fatigue: staying in the same zone past ~1 min progressively nudges the NPC to circulate
  if (ctx.currentZone && typeof ctx.dwellMs === "number" && Number.isFinite(ctx.dwellMs) && ctx.dwellMs > 0) {
    const dwellMin = ctx.dwellMs / 60_000;
    if (dwellMin >= 0.85) {
      const fatigue = Math.min(62, (dwellMin - 0.85) * 26 + 8);
      scores[ctx.currentZone] -= fatigue;
    }
  }
  // Gentle recency cooldown on recently visited zones so NPCs tour 3–5 studio zones instead of A↔B ping-pong
  if (ctx.recentZones?.length) {
    const prev1 = ctx.recentZones[0];
    const prev2 = ctx.recentZones[1];
    if (prev1 && prev1 !== ctx.currentZone) scores[prev1] -= 16;
    if (prev2 && prev2 !== ctx.currentZone && prev2 !== prev1) scores[prev2] -= 8;
  }

  // Staggered rolling routine bucket (~2 min per NPC when live `now` is supplied; falls back to townHour for pure calls)
  const hasLiveNow = typeof ctx.now === "number" && Number.isFinite(ctx.now);
  const empOffsetMs = stableHash(`${ctx.employeeId}:roff`) % AUTONOMOUS_ROUTINE_STEP_MS;
  const bucket = hasLiveNow
    ? Math.floor((ctx.now! + empOffsetMs) / AUTONOMOUS_ROUTINE_STEP_MS)
    : Math.floor(ctx.townHour * 2);
  const jitterSpan = hasLiveNow ? 20 : 9;
  let bestZone: TownZoneId = "plaza";
  let bestScore = -Infinity;
  for (const zone of AUTONOMOUS_ZONES) {
    const jitter = ((stableHash(`${ctx.employeeId}:${zone}:${bucket}:${ctx.seed ?? 0}`) % 100) / 100) * jitterSpan;
    const total = scores[zone] + jitter;
    if (total > bestScore) {
      bestScore = total;
      bestZone = zone;
    }
  }

  let activity: NpcActivity = "stroll";
  switch (bestZone) {
    case "tavern":
      activity = "sit_coffee";
      break;
    case "guild_board":
      activity = "inspect_board";
      break;
    case "library":
      activity = "read_memory";
      break;
    case "workshop":
      activity = "idle";
      break;
    case "residence":
      activity = !ctx.wakeOverrideActive && (ctx.needs.energy < 42 || (isNight && !isNightOwl)) ? "nap" : "idle";
      break;
    case "bedroom":
      activity = ctx.wakeOverrideActive ? "idle" : "nap";
      break;
    case "plaza":
      activity = !ctx.wakeOverrideActive && ctx.needs.energy < 35 ? "nap" : "stroll";
      break;
    case "gate":
      activity = "stroll";
      break;
    case "altar":
    case "trophy_shelf":
      activity = "idle";
      break;
  }

  const slotHint = hasLiveNow ? ((stableHash(ctx.employeeId) + bucket) >>> 0) : undefined;
  return {
    zone: bestZone,
    activity,
    slotId: semanticSlotId(bestZone, activity, ctx.employeeId, slotHint),
  };
}

// ---------------------------------------------------------------------------
// TownSimulation Coordinator (Layer 1 + Persistence + Game Loops + Bridges)
// ---------------------------------------------------------------------------

export class TownSimulation {
  readonly opts: Required<Omit<TownSimOptions, "now">>;
  readonly drama: TownDramaEngine;
  private readonly clock: () => number;
  private tickTimer?: ReturnType<typeof setInterval>;
  private ticking = false;
  closed = false;

  /** Active viewers per groupId (updated via POST /viewport & GET /snapshot). */
  private viewers = new Map<string, Map<string, ActiveViewerEntry>>();
  /** Private 1v1 chat locks (`employeeId -> untilMs`) so NPCs never walk away during chat. */
  private talkingLocks = new Map<string, number>();
  /** Active group chat turn locks (`groupId:employeeId -> untilMs`) so busy group-chat bots never rest. */
  private groupTurnLocks = new Map<string, number>();
  /** Temporary board watch locks (`groupId:employeeId -> untilMs`). */
  private boardWatchLocks = new Map<string, number>();
  /** Temporary encounter locks (`groupId:employeeId -> { until, companionId, zone }`). */
  private encounterLocks = new Map<string, { until: number; companionId: string; zone: TownZoneId }>();
  /** Temporary delivery celebration locks (`employeeId -> untilMs`). */
  private cheerLocks = new Map<string, number>();
  /** Last observed real task statuses (`taskId -> status`) for transition hooks. */
  private observedTaskStatus = new Map<string, string>();
  /** Pending board-post routing watchers (`groupId:seq -> PendingBoardWatch`). */
  private pendingBoardWatches = new Map<string, PendingBoardWatch>();
  /** Recent upstream LLM outage timestamps to trigger `mist_outage` storm. */
  private recentUpstreamErrors: number[] = [];
  /** Per-group in-flight guard so overlapping 5s ticks never race concurrent LLM drama calls. */
  private dramaInFlight = new Set<string>();
  /** Per-group in-flight guard so concurrent snapshots/ticks never fire duplicate chronicle LLM calls. */
  private chronicleInFlight = new Set<string>();
  /** Active background chronicle promises per groupId (awaitable via `waitForPendingChronicle`). */
  private chroniclePromises = new Map<string, Promise<TownChronicle | undefined>>();
  /** Short in-memory trail of last 2 visited zones per `groupId:employeeId` to prevent A↔B ping-pong. */
  private recentZoneTrail = new Map<string, TownZoneId[]>();
  /** Epoch ms when an NPC entered its current zone (survives same-zone slot rotation & encounters). */
  private zoneEnteredAt = new Map<string, number>();
  /** Optional external predicate supplied by application.ts to know if SSE channels exist. */
  hasActiveSseClients?: () => boolean;

  constructor(private engine: Engine, options: TownSimOptions = {}) {
    this.opts = {
      tickIntervalMs: options.tickIntervalMs ?? DEFAULT_OPTS.tickIntervalMs,
      dayCycleMs: options.dayCycleMs ?? DEFAULT_OPTS.dayCycleMs,
      viewerIdleMs: options.viewerIdleMs ?? DEFAULT_OPTS.viewerIdleMs,
      offlineThresholdMs: options.offlineThresholdMs ?? DEFAULT_OPTS.offlineThresholdMs,
      chronicleMinIntervalMs: options.chronicleMinIntervalMs ?? DEFAULT_OPTS.chronicleMinIntervalMs,
      encounterCooldownMs: options.encounterCooldownMs ?? DEFAULT_OPTS.encounterCooldownMs,
    };
    this.clock = options.now ?? (() => Date.now());
    this.drama = new TownDramaEngine({
      store: engine.store,
      catalog: engine.catalog,
      providers: engine.providers,
      config: (userId?: string) => (userId ? engine.configForUser(userId) : engine.systemConfig()),
      emit: (e) => engine.emit(e),
      now: this.clock,
    });
  }

  private get store(): Store {
    return this.engine.store;
  }

  private now(): number {
    return this.clock();
  }

  async start(): Promise<void> {
    this.closed = false;
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      void this.tickAllActive().catch((err) => {
        if (!this.closed) console.warn("[TownSim] tickAllActive error:", err);
      });
    }, this.opts.tickIntervalMs);
    this.tickTimer.unref?.();
  }

  close(): void {
    this.closed = true;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = undefined;
    }
    for (const watch of this.pendingBoardWatches.values()) {
      if (watch.timer) clearTimeout(watch.timer);
    }
    this.pendingBoardWatches.clear();
    this.viewers.clear();
    this.groupTurnLocks.clear();
    this.dramaInFlight.clear();
    this.chronicleInFlight.clear();
    this.chroniclePromises.clear();
    this.recentZoneTrail.clear();
    this.zoneEnteredAt.clear();
  }

  // -------------------------------------------------------------------------
  // State Storage (`objects` keyed by `g:<groupId>`, ZERO Schema v6 changes)
  // -------------------------------------------------------------------------

  private defaultTownState(groupId: string, now: number): TownState {
    const initialClock = computeTownClock(now);
    return {
      version: 1,
      groupId,
      clockAnchorMs: now,
      dayCycleMs: TOWN_DAY_CYCLE_MS,
      weather: pickInitialWeather(groupId, initialClock.townHour),
      weatherUpdatedAt: now,
      vividness: DEFAULT_VIVIDNESS_TIER,
      showResidents: true,
      residentMode: "auto",
      layoutSeed: 0,
      activeEvent: null,
      recentCompletions: [],
      lastActiveAt: now,
      lastChronicleAt: 0,
      lastChronicleTownDay: 0,
      budget: normalizeBudgetLedger(undefined, DEFAULT_VIVIDNESS_TIER, now),
      updatedAt: now,
    };
  }

  async ensureTownState(groupId: string, now = this.now()): Promise<TownState> {
    const key = `g:${groupId}`;
    const raw = await this.store.object<TownState>(TOWN_STATE_KIND, key);
    if (raw && raw.version === 1 && raw.groupId === groupId) {
      raw.dayCycleMs = TOWN_DAY_CYCLE_MS;
      raw.weather = isTownWeatherId(raw.weather) ? raw.weather : "partly_cloudy";
      raw.vividness = isVividnessTier(raw.vividness) ? raw.vividness : DEFAULT_VIVIDNESS_TIER;
      if (!isResidentMode(raw.residentMode)) {
        raw.residentMode = raw.showResidents === false ? "off" : "auto";
      }
      raw.showResidents = raw.residentMode !== "off";
      // Immutable per-group layout: always locked to 0 (derived purely from groupId)
      raw.layoutSeed = 0;
      raw.budget = normalizeBudgetLedger(raw.budget, raw.vividness, now);
      if (raw.activeEvent && raw.activeEvent.endsAt <= now) {
        raw.activeEvent = null;
      }
      return raw;
    }
    const created = this.defaultTownState(groupId, now);
    await this.store.save(TOWN_STATE_KIND, key, created);
    return created;
  }

  private defaultNpcWorld(groupId: string, employeeId: string, now: number): NpcWorldState {
    const startZones: TownZoneId[] = ["plaza", "tavern", "guild_board", "workshop", "library"];
    const zone = startZones[stableHash(employeeId) % startZones.length];
    const activity: NpcActivity = zone === "tavern" ? "sit_coffee" : zone === "guild_board" ? "inspect_board" : "stroll";
    const initialStaggerMs = stableHash(`${employeeId}:init`) % 55_000;
    return {
      version: 1,
      groupId,
      employeeId,
      zone,
      slotId: semanticSlotId(zone, activity, employeeId),
      activity,
      priority: "autonomous",
      restState: "none",
      needs: {
        energy: 72 + (stableHash(employeeId + ":e") % 20),
        social: 55 + (stableHash(employeeId + ":s") % 25),
        focus: 60 + (stableHash(employeeId + ":f") % 25),
        curiosity: 58 + (stableHash(employeeId + ":c") % 25),
      },
      stateVersion: 1,
      lastMovedAt: now - initialStaggerMs,
      lastEncounterAt: 0,
      lastBubbleAt: 0,
      updatedAt: now,
    };
  }

  async ensureNpcWorld(groupId: string, employeeId: string, now = this.now()): Promise<NpcWorldState> {
    const key = `g:${groupId}:${employeeId}`;
    const raw = await this.store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, key);
    if (raw && raw.version === 1 && raw.groupId === groupId && raw.employeeId === employeeId) {
      return raw;
    }
    const created = this.defaultNpcWorld(groupId, employeeId, now);
    await this.store.save(NPC_WORLD_STATE_KIND, key, created);
    return created;
  }

  private async saveNpcWorld(world: NpcWorldState): Promise<void> {
    await this.store.save(NPC_WORLD_STATE_KIND, `g:${world.groupId}:${world.employeeId}`, world);
  }

  private toIntentUpdate(
    world: NpcWorldState,
    now: number,
    extra: Partial<Pick<NpcIntentUpdate, "sleeping" | "moodWeather" | "task">> = {},
  ): NpcIntentUpdate {
    const sleeping = extra.sleeping !== undefined ? extra.sleeping : world.priority === "sleeping";
    const restState = sleeping ? "sleep" : resolveRestState(world);
    const wakeUntil = !sleeping && isWakeOverrideActive(world, now) ? world.wakeOverrideUntil! : null;
    return {
      employeeId: world.employeeId,
      sleeping,
      zone: world.zone,
      slotId: world.slotId,
      activity: world.activity,
      priority: world.priority,
      restState,
      bedId: world.bedId ?? null,
      wakeOverrideUntil: wakeUntil,
      stateVersion: world.stateVersion,
      ...(world.companionId ? { companionId: world.companionId } : {}),
      ...extra,
    };
  }

  private emitWakeBubble(
    groupId: string,
    world: NpcWorldState,
    opts: {
      prevRest: NpcRestState;
      source: "manual" | "task" | "chat" | "board" | "group";
      toCoffee?: boolean;
      reason?: string;
      now: number;
    },
  ): TownBubblePayload {
    const text = pickWakeUpLine({
      employeeId: world.employeeId,
      prevRest: opts.prevRest,
      source: opts.source,
      toCoffee: opts.toCoffee,
      reason: opts.reason,
      now: opts.now,
    });
    const bubble: TownBubblePayload = {
      id: newId("wb"),
      actorId: world.employeeId,
      actorKind: "employee",
      style: "speech",
      text,
      emote: opts.toCoffee ? "coffee" : "sparkle",
      zone: world.zone,
      durationMs: 5_500,
      stateVersion: world.stateVersion,
      createdAt: opts.now,
    };
    this.engine.emit({ type: "npc_bubble", data: { groupId, bubble } });
    return bubble;
  }

  private async recordDramaTokens(groupId: string, tokens: number): Promise<void> {
    if (this.closed) return;
    const now = this.now();
    await this.store.transaction(async () => {
      const town = await this.ensureTownState(groupId, now);
      this.drama.governor.recordUsage(town, tokens, now);
      town.updatedAt = now;
      await this.store.save(TOWN_STATE_KIND, `g:${groupId}`, town);
    });
  }

  // -------------------------------------------------------------------------
  // Active Viewer & Viewport Throttling (Idle / Classic / Hidden = 0 Tokens!)
  // -------------------------------------------------------------------------

  reportViewport(userId: string, groupId: string, summary: TownViewportSummary): { activeViewers: number; paused: boolean } {
    const now = this.now();
    let map = this.viewers.get(groupId);
    if (!map) {
      map = new Map();
      this.viewers.set(groupId, map);
    }
    const visibleZones = new Set<TownZoneId>(
      Array.isArray(summary.visibleZones) ? summary.visibleZones.filter(isTownZoneId) : [],
    );
    const visibleNpcIds = new Set<string>(
      Array.isArray(summary.visibleNpcIds)
        ? summary.visibleNpcIds.filter((id): id is string => typeof id === "string" && id.length > 0).slice(0, 32)
        : [],
    );
    const mode = summary.mode === "strip" || summary.mode === "classic" ? summary.mode : "town";
    map.set(userId, {
      userId,
      updatedAt: now,
      hidden: Boolean(summary.hidden),
      mode,
      visibleZones,
      visibleNpcIds,
      focusedNpcId: typeof summary.focusedNpcId === "string" ? summary.focusedNpcId : null,
    });
    const active = this.activeViewersFor(groupId, now);
    return { activeViewers: active.length, paused: this.isGroupPaused(groupId, now) };
  }

  private touchActiveViewer(userId: string, groupId: string, now: number): void {
    const existingViewer = this.viewers.get(groupId)?.get(userId);
    if (!existingViewer) {
      this.reportViewport(userId, groupId, { mode: "town", hidden: false });
      return;
    }
    existingViewer.updatedAt = now;
    existingViewer.hidden = false;
    if (existingViewer.mode === "classic") {
      existingViewer.mode = "town";
    }
  }

  private activeViewersFor(groupId: string, now = this.now()): ActiveViewerEntry[] {
    const map = this.viewers.get(groupId);
    if (!map) return [];
    const active: ActiveViewerEntry[] = [];
    for (const [uid, v] of map) {
      if (now - v.updatedAt > this.opts.viewerIdleMs) {
        map.delete(uid);
        continue;
      }
      if (!v.hidden && v.mode !== "classic") {
        active.push(v);
      }
    }
    if (map.size === 0) this.viewers.delete(groupId);
    return active;
  }

  isGroupPaused(groupId: string, now = this.now()): boolean {
    if (this.hasActiveSseClients && !this.hasActiveSseClients()) {
      // Only enforce SSE gate if at least one viewer didn't explicitly ping in test/local mode
      const active = this.activeViewersFor(groupId, now);
      if (active.length === 0) return true;
    }
    return this.activeViewersFor(groupId, now).length === 0;
  }

  /** Checks if an NPC or zone is inside at least one active viewer's viewport (never burn tokens off-screen). */
  isActorInViewport(groupId: string, employeeId: string, zone: TownZoneId, now = this.now()): boolean {
    const active = this.activeViewersFor(groupId, now);
    if (!active.length) return false;
    for (const v of active) {
      // If viewer didn't send zone/npc filters yet (initial snapshot load), allow full town.
      if (v.visibleZones.size === 0 && v.visibleNpcIds.size === 0) return true;
      if (v.visibleNpcIds.has(employeeId) || v.visibleZones.has(zone)) return true;
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Real Task Collector (Read-Only Bridge)
  // -------------------------------------------------------------------------

  private extractSleepMeta(raw: unknown): {
    sleepSource?: TownNpcSleepSource;
    sleepSchedule?: TownNpcSleepSchedule;
    sleepWakeUntil?: number;
  } {
    if (!raw || typeof raw !== "object") return {};
    const rec = raw as Record<string, unknown>;
    const out: {
      sleepSource?: TownNpcSleepSource;
      sleepSchedule?: TownNpcSleepSchedule;
      sleepWakeUntil?: number;
    } = {};
    if (rec.sleepSource === "manual" || rec.sleepSource === "schedule") {
      out.sleepSource = rec.sleepSource;
    }
    if (rec.sleepSchedule && typeof rec.sleepSchedule === "object") {
      const sc = rec.sleepSchedule as Record<string, unknown>;
      if (typeof sc.enabled === "boolean" && typeof sc.start === "string" && typeof sc.end === "string") {
        out.sleepSchedule = { enabled: sc.enabled, start: sc.start, end: sc.end };
      }
    }
    if (typeof rec.sleepWakeUntil === "number" && Number.isFinite(rec.sleepWakeUntil)) {
      out.sleepWakeUntil = rec.sleepWakeUntil;
    }
    return out;
  }

  private async collectEmployeeTasks(
    groupId: string,
    employeeIds: string[],
  ): Promise<
    Map<
      string,
      {
        active?: Task;
        attention?: Task;
        recentDone?: Task;
        sleepMeta: {
          sleepSource?: TownNpcSleepSource;
          sleepSchedule?: TownNpcSleepSchedule;
          sleepWakeUntil?: number;
        };
      }
    >
  > {
    const out = new Map<
      string,
      {
        active?: Task;
        attention?: Task;
        recentDone?: Task;
        sleepMeta: {
          sleepSource?: TownNpcSleepSource;
          sleepSchedule?: TownNpcSleepSchedule;
          sleepWakeUntil?: number;
        };
      }
    >();
    if (!employeeIds.length) return out;
    const allEmployees = await this.engine.employee.all();
    const byId = new Map(allEmployees.filter((e) => !e.deleting && !e.deleted).map((e) => [e.employeeId, e]));

    await Promise.all(
      employeeIds.map(async (empId) => {
        const emp = byId.get(empId);
        if (!emp) return;
        const state = await emp.state({ runs: false }).catch(() => undefined);
        if (!state) return;
        // Prefer tasks initiated in this group, but also reflect any live task of this employee so visuals never lie.
        const tasks = [...(state.tasks || [])].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        const inGroup = tasks.filter((t) => t.group?.groupId === groupId);
        const pool = inGroup.length ? [...inGroup, ...tasks.filter((t) => t.group?.groupId !== groupId)] : tasks;
        const attention = pool.find(isTaskAttention);
        const active = pool.find(isTaskActiveOrPending);
        const recentDone = pool.find((t) => t.status === "done");
        out.set(empId, { active, attention, recentDone, sleepMeta: this.extractSleepMeta(state) });
      }),
    );
    return out;
  }

  private toTaskSummary(task: Task | undefined): TownTaskSummary | undefined {
    if (!task) return undefined;
    const rawTitle = String(task.title || task.text || "").replace(/\s+/g, " ").trim();
    const title = sanitizeTownText(rawTitle, 42) || "团队任务";
    return {
      taskId: task.id,
      status: task.status,
      title,
      needsAttention: task.status === "waiting" || task.status === "approval",
      ...(typeof task.progress?.summary === "string" ? { progressText: sanitizeTownText(task.progress.summary, 48) } : {}),
      updatedAt: Number(task.finishedAt || task.createdAt || Date.now()),
    };
  }

  // -------------------------------------------------------------------------
  // Layer 1 Deterministic Evaluation (Hard Preemption > Utility AI)
  // -------------------------------------------------------------------------

  private computeNextWeather(
    groupId: string,
    current: TownWeatherId,
    moodWeathers: MoodWeatherId[],
    activeEvent: TownWorldEvent | null,
    townHour: number,
    now: number,
  ): TownWeatherId {
    return computeNextAmbientWeather({
      groupId,
      current,
      moodWeathers,
      activeEvent,
      townHour,
      now,
    });
  }

  private async evaluateNpcStep(input: {
    groupId: string;
    town: TownState;
    townHour: number;
    employeeId: string;
    sleeping: boolean;
    sleepWakeUntil?: number;
    soul: EmployeeSoul;
    mood: { id: MoodId; valence: number; arousal: number };
    world: NpcWorldState;
    tasks?: { active?: Task; attention?: Task; recentDone?: Task };
    hasTrophies: boolean;
    viewerOnline: boolean;
    dtMs: number;
    now: number;
  }): Promise<{
    changed: boolean;
    needsDirty: boolean;
    world: NpcWorldState;
    autoWoken?: { prevRest: NpcRestState; source: "task" | "chat" | "group" };
  }> {
    const { world, now, dtMs } = input;
    const prevZone = world.zone;
    const prevSlot = world.slotId;
    const prevAct = world.activity;
    const prevPrio = world.priority;
    const prevCompanion = world.companionId;
    const prevRest = resolveRestState(world);
    const prevBedId = world.bedId;
    const prevWakeUntil = world.wakeOverrideUntil;

    // Evolve 4 needs smoothly (scaled to real elapsed time) and track dirty state so 100% of drift persists
    const prevNeeds = { ...world.needs };
    const dtMin = Math.min(60, Math.max(0, dtMs / 60_000));
    const n = world.needs;
    if (dtMin > 0) {
      if (world.activity === "nap" || world.activity === "sleep" || world.activity === "sleeping_mode") {
        n.energy = clamp(n.energy + dtMin * 4.5, 0, 100);
        n.focus = clamp(n.focus + dtMin * 1.0, 0, 100);
      } else if (world.activity === "work_desk") {
        n.energy = clamp(n.energy - dtMin * 1.8, 0, 100);
        n.focus = clamp(n.focus - dtMin * 1.2, 0, 100);
      } else {
        n.energy = clamp(n.energy - dtMin * 0.85, 0, 100);
        n.focus = clamp(n.focus + dtMin * 0.6, 0, 100);
      }
      if (world.activity === "sit_coffee" || world.activity === "chat_pair") {
        n.social = clamp(n.social + dtMin * 4.2, 0, 100);
        n.energy = clamp(n.energy + dtMin * 1.4, 0, 100);
      } else {
        n.social = clamp(n.social - dtMin * 1.1, 0, 100);
      }
      if (world.activity === "read_memory" || world.activity === "inspect_board") {
        n.curiosity = clamp(n.curiosity + dtMin * 3.6, 0, 100);
        n.focus = clamp(n.focus + dtMin * 1.2, 0, 100);
      } else {
        n.curiosity = clamp(n.curiosity - dtMin * 0.9, 0, 100);
      }
    }
    const needsDirty =
      Math.abs(n.energy - prevNeeds.energy) > 1e-6 ||
      Math.abs(n.social - prevNeeds.social) > 1e-6 ||
      Math.abs(n.focus - prevNeeds.focus) > 1e-6 ||
      Math.abs(n.curiosity - prevNeeds.curiosity) > 1e-6;

    // Expire temporary locks & expired wake overrides
    const talkUntil = this.talkingLocks.get(input.employeeId) || 0;
    if (talkUntil > 0 && talkUntil <= now) this.talkingLocks.delete(input.employeeId);
    const watchKey = `${input.groupId}:${input.employeeId}`;
    const groupTurnUntil = this.groupTurnLocks.get(watchKey) || 0;
    if (groupTurnUntil > 0 && groupTurnUntil <= now) this.groupTurnLocks.delete(watchKey);
    const watchUntil = this.boardWatchLocks.get(watchKey) || 0;
    if (watchUntil > 0 && watchUntil <= now) this.boardWatchLocks.delete(watchKey);
    const encLock = this.encounterLocks.get(watchKey);
    if (encLock && encLock.until <= now) this.encounterLocks.delete(watchKey);
    const cheerUntil = this.cheerLocks.get(input.employeeId) || 0;
    if (cheerUntil > 0 && cheerUntil <= now) this.cheerLocks.delete(input.employeeId);
    if (world.chatIntent && world.chatIntent.until <= now) world.chatIntent = undefined;
    if (world.wakeOverrideUntil !== undefined && world.wakeOverrideUntil <= now) {
      world.wakeOverrideUntil = undefined;
    }

    const scheduledRest = scheduledRestForHour(input.townHour);
    const hasActiveSleepWakeUntil =
      typeof input.sleepWakeUntil === "number" && Number.isFinite(input.sleepWakeUntil) && input.sleepWakeUntil > now;
    if (prevPrio === "sleeping" && !input.sleeping && scheduledRest !== "none") {
      // When an employee wakes from manual/scheduled hibernation during a town rest window,
      // grant a wake override so they immediately get out of bed in the studio instead of staying tucked in.
      const wakeTarget = hasActiveSleepWakeUntil ? input.sleepWakeUntil! : now + DEFAULT_WAKE_OVERRIDE_MS;
      world.wakeOverrideUntil = Math.max(world.wakeOverrideUntil || 0, wakeTarget);
    }
    const wakeActive = isWakeOverrideActive(world, now) || hasActiveSleepWakeUntil;

    let nextZone: TownZoneId = world.zone;
    let nextAct: NpcActivity = world.activity;
    let nextPrio: NpcPriority = "autonomous";
    let nextSlot: string | undefined = world.slotId;
    let nextCompanion: string | undefined = undefined;
    let nextBedId: string | undefined = undefined;
    let autoWoken: { prevRest: NpcRestState; source: "task" | "chat" | "group" } | undefined;

    // --- HARD PREEMPTION HIERARCHY (NEVER overridden by Utility AI or scheduled rest) ---
    if (input.sleeping) {
      // Employee hibernation (manual or scheduled sleep window): go straight to bedroom beds with top priority,
      // overflowing gracefully to `residence_sleep_1..4` sofas via `assignRestSlots` when >4 bots sleep.
      nextPrio = "sleeping";
      nextAct = "sleep";
      if (world.bedId) {
        nextZone = "bedroom";
        nextSlot = `bedroom_${world.bedId}`;
        nextBedId = world.bedId;
      } else if (
        prevPrio === "sleeping" &&
        REST_OVERFLOW_SLOTS.some((s) => s.zone === world.zone && s.slotId === world.slotId)
      ) {
        nextZone = world.zone;
        nextSlot = world.slotId;
        nextBedId = undefined;
      } else {
        nextZone = "bedroom";
        nextSlot = semanticSlotId("bedroom", "sleep", input.employeeId);
        nextBedId = undefined;
      }
    } else if (input.tasks?.attention) {
      nextPrio = "task_attention";
      nextZone = "plaza";
      nextAct = "alert_help";
      nextSlot = semanticSlotId("plaza", "alert_help", input.employeeId);
      if (prevRest !== "none") {
        world.wakeOverrideUntil = Math.max(world.wakeOverrideUntil || 0, now + DEFAULT_WAKE_OVERRIDE_MS);
        autoWoken = { prevRest, source: "task" };
      }
    } else if (input.tasks?.active) {
      nextPrio = "task_running";
      const isExpedition = /browser|网页|抓取|巡检|站点/i.test(input.tasks.active.text || "");
      nextZone = isExpedition ? "gate" : "workshop";
      const justStarted = world.activeTaskId !== input.tasks.active.id && now - (input.tasks.active.createdAt || 0) < 15_000;
      nextAct = justStarted ? "carry_depart" : "work_desk";
      nextSlot = semanticSlotId(nextZone, nextAct, input.employeeId);
      if (prevRest !== "none") {
        world.wakeOverrideUntil = Math.max(world.wakeOverrideUntil || 0, now + DEFAULT_WAKE_OVERRIDE_MS);
        autoWoken = { prevRest, source: "task" };
      }
    } else if (talkUntil > now || groupTurnUntil > now) {
      nextPrio = "talking_to_player";
      nextZone = world.zone === "bedroom" ? "plaza" : world.zone;
      nextAct = "talking_to_player";
      nextSlot =
        world.zone === "bedroom" || !slotBelongsToZone(world.slotId, nextZone)
          ? semanticSlotId(nextZone, "stroll", input.employeeId)
          : world.slotId;
      if (prevRest !== "none") {
        world.wakeOverrideUntil = Math.max(world.wakeOverrideUntil || 0, now + DEFAULT_WAKE_OVERRIDE_MS);
        autoWoken = { prevRest, source: talkUntil > now ? "chat" : "group" };
      }
    } else if (cheerUntil > now) {
      nextPrio = "autonomous";
      nextZone = "plaza";
      nextAct = "cheer_deliver";
      nextSlot = semanticSlotId("plaza", "cheer_deliver", input.employeeId);
    } else if (watchUntil > now) {
      nextPrio = "board_watch";
      nextZone = "guild_board";
      nextAct = "inspect_board";
      nextSlot =
        prevPrio === "board_watch" && slotBelongsToZone(world.slotId, "guild_board")
          ? world.slotId
          : semanticSlotId("guild_board", "inspect_board", input.employeeId);
    } else if (encLock && encLock.until > now) {
      nextPrio = "encounter";
      nextZone = encLock.zone;
      nextAct = "chat_pair";
      nextCompanion = encLock.companionId;
      nextSlot =
        world.zone === encLock.zone && slotBelongsToZone(world.slotId, encLock.zone)
          ? world.slotId
          : semanticSlotId(nextZone, "chat_pair", input.employeeId);
    } else if (world.chatIntent && world.chatIntent.until > now) {
      nextPrio = "autonomous";
      nextZone = world.chatIntent.zone;
      nextAct = world.chatIntent.activity;
      nextSlot =
        nextZone === "bedroom" && world.bedId
          ? `bedroom_${world.bedId}`
          : world.zone === nextZone && world.activity === nextAct && slotBelongsToZone(world.slotId, nextZone)
            ? world.slotId
            : semanticSlotId(nextZone, nextAct, input.employeeId);
      nextBedId = nextZone === "bedroom" && (nextAct === "nap" || nextAct === "sleep") ? world.bedId : undefined;
    } else if (scheduledRest !== "none" && !wakeActive) {
      // Scheduled real-world Beijing noon nap (12:00–13:30) or night sleep (22:30–07:30) for idle bots.
      // Exact bed vs lounge overflow slot is finalized conflict-free by `assignRestSlots`.
      nextPrio = "scheduled_rest";
      nextAct = scheduledRest === "sleep" ? "sleep" : "nap";
      if (world.bedId) {
        nextZone = "bedroom";
        nextSlot = `bedroom_${world.bedId}`;
        nextBedId = world.bedId;
      } else if (
        prevPrio === "scheduled_rest" &&
        REST_OVERFLOW_SLOTS.some((s) => s.zone === world.zone && s.slotId === world.slotId)
      ) {
        nextZone = world.zone;
        nextSlot = world.slotId;
        nextBedId = undefined;
      } else {
        nextZone = "bedroom";
        nextSlot = semanticSlotId("bedroom", nextAct, input.employeeId);
        nextBedId = undefined;
      }
    } else {
      // Autonomous Utility AI: staggered per-NPC ~75–150s routine cadence + zone dwell fatigue + recency cooldown + slot rotation
      if (!this.zoneEnteredAt.has(watchKey)) {
        this.zoneEnteredAt.set(watchKey, world.lastMovedAt);
      }
      const dwellPhase = Math.floor(now / 180_000);
      const minDwellMs = 75_000 + (stableHash(`${input.employeeId}:dwell:${dwellPhase}`) % 75_000);
      const shouldReeval = prevPrio !== "autonomous" || now - world.lastMovedAt >= minDwellMs;
      if (shouldReeval) {
        const rawZoneDwellMs = Math.max(0, now - (this.zoneEnteredAt.get(watchKey) ?? world.lastMovedAt));
        const useZoneFatigue = prevPrio === "autonomous" || prevPrio === "encounter";
        const effectiveDwellMs = prevPrio === "encounter" ? Math.max(95_000, rawZoneDwellMs) : rawZoneDwellMs;
        const picked = selectAutonomousIntent({
          employeeId: input.employeeId,
          soul: input.soul,
          mood: input.mood.id,
          moodValence: input.mood.valence,
          moodArousal: input.mood.arousal,
          needs: world.needs,
          townHour: input.townHour,
          weather: input.town.weather,
          activeEvent: input.town.activeEvent,
          hasTrophies: input.hasTrophies,
          viewerOnline: input.viewerOnline,
          wakeOverrideActive: wakeActive,
          now,
          currentZone: useZoneFatigue ? world.zone : undefined,
          recentZones: this.recentZoneTrail.get(watchKey),
          dwellMs: useZoneFatigue ? effectiveDwellMs : 0,
        });
        nextZone = picked.zone;
        nextAct = picked.activity;
        nextSlot = picked.slotId;
      } else {
        nextZone = world.zone;
        nextAct = world.activity;
        nextSlot = slotBelongsToZone(world.slotId, nextZone)
          ? world.slotId
          : semanticSlotId(nextZone, nextAct, input.employeeId);
        if (wakeActive && (nextAct === "nap" || nextAct === "sleep")) {
          nextZone = "tavern";
          nextAct = "sit_coffee";
          nextSlot = semanticSlotId("tavern", "sit_coffee", input.employeeId);
        }
      }
    }

    const nextRest = input.sleeping ? "sleep" : resolveRestState({ activity: nextAct, priority: nextPrio });
    const currentTask = input.tasks?.attention || input.tasks?.active;
    world.activeTaskId = currentTask?.id;
    world.activeTaskStatus = currentTask?.status;

    const changed =
      nextZone !== prevZone ||
      nextSlot !== prevSlot ||
      nextAct !== prevAct ||
      nextPrio !== prevPrio ||
      nextCompanion !== prevCompanion ||
      nextRest !== prevRest ||
      nextBedId !== prevBedId ||
      world.wakeOverrideUntil !== prevWakeUntil;

    if (changed) {
      if (nextZone !== prevZone) {
        const prevTrail = this.recentZoneTrail.get(watchKey) || [];
        const updatedTrail = [prevZone, ...prevTrail.filter((z) => z !== prevZone)].slice(0, 2);
        this.recentZoneTrail.set(watchKey, updatedTrail);
        this.zoneEnteredAt.set(watchKey, now);
      }
      world.zone = nextZone;
      world.activity = nextAct;
      world.priority = nextPrio;
      world.slotId = nextSlot;
      world.companionId = nextCompanion;
      world.restState = nextRest;
      world.bedId = nextBedId;
      world.stateVersion += 1;
      world.lastMovedAt = now;
    } else if (world.restState !== nextRest) {
      world.restState = nextRest;
    }
    world.updatedAt = now;
    return { changed, needsDirty, world, ...(autoWoken ? { autoWoken } : {}) };
  }

  // -------------------------------------------------------------------------
  // Main 5-Second Tick Loop (Active Groups Only)
  // -------------------------------------------------------------------------

  async tickAllActive(): Promise<void> {
    if (this.closed || this.ticking) return;
    this.ticking = true;
    try {
      const now = this.now();
      const groupIds = [...this.viewers.keys()];
      for (const groupId of groupIds) {
        if (this.closed) break;
        if (this.isGroupPaused(groupId, now)) continue;
        await this.tickGroup(groupId, now).catch((err) => {
          if (!this.closed) console.warn(`[TownSim] tickGroup failed for group=${groupId}:`, err);
        });
      }
    } finally {
      this.ticking = false;
    }
  }

  async tickGroup(groupId: string, now = this.now()): Promise<{ intents: NpcIntentUpdate[]; town: TownState } | undefined> {
    const group = await this.engine.groups.get(groupId);
    if (!group || !group.employees.length) return undefined;

    const town = await this.ensureTownState(groupId, now);
    const dtMs = Math.max(0, Math.min(60_000, now - (town.lastActiveAt || now)));
    const clock = computeTownClock(town.clockAnchorMs, now, town.dayCycleMs);

    // Expire finished world event
    let eventChanged = false;
    if (town.activeEvent && town.activeEvent.endsAt <= now) {
      town.activeEvent = null;
      eventChanged = true;
    }

    const people = await this.engine.groups.people(group);
    const employees = people.filter((p) => p.kind === "employee");
    const empIds = employees.map((e) => e.id);

    const [taskMap, trophies] = await Promise.all([
      this.collectEmployeeTasks(groupId, empIds),
      this.loadTrophyShelf(groupId),
    ]);

    const viewerOnline = !this.isGroupPaused(groupId, now);
    const worlds: Array<{
      emp: (typeof employees)[number];
      soul: EmployeeSoul;
      mood: ReturnType<typeof resolveEffectiveMood>;
      moodWeather: MoodWeatherId;
      life: NpcLifeState;
      world: NpcWorldState;
      changed: boolean;
      needsDirty: boolean;
      autoWoken?: { prevRest: NpcRestState; source: "task" | "chat" | "group" };
    }> = [];
    const moodWeathers: MoodWeatherId[] = [];
    const intents: NpcIntentUpdate[] = [];

    for (const emp of employees) {
      const [soul, world] = await Promise.all([
        ensureSoul(this.store, emp.id, now),
        this.ensureNpcWorld(groupId, emp.id, now),
      ]);
      const life = await ensureNpcLifeState(this.store, emp.id, {
        now,
        personality: soul.personality,
        traits: soul.traits,
      });
      const mood = resolveEffectiveMood(soul, undefined, now);
      const weather = moodToWeather(mood.id);
      if (!emp.sleeping) moodWeathers.push(weather);

      const empTaskInfo = taskMap.get(emp.id);
      const res = await this.evaluateNpcStep({
        groupId,
        town,
        townHour: clock.townHour,
        employeeId: emp.id,
        sleeping: Boolean(emp.sleeping),
        sleepWakeUntil: empTaskInfo?.sleepMeta?.sleepWakeUntil,
        soul,
        mood,
        world,
        tasks: empTaskInfo,
        hasTrophies: trophies.trophies.length > 0,
        viewerOnline,
        dtMs,
        now,
      });

      worlds.push({
        emp,
        soul,
        mood,
        moodWeather: weather,
        life,
        world: res.world,
        changed: res.changed,
        needsDirty: res.needsDirty,
        autoWoken: res.autoWoken,
      });
    }

    // Deterministic conflict-free bedroom bed assignment (overflows excess idle bots onto lounge/residence sofa slots)
    const bedChangedIds = new Set(
      assignRestSlots(
        worlds.map((w) => ({ employeeId: w.emp.id, sleeping: Boolean(w.emp.sleeping), world: w.world })),
        { now },
      ),
    );
    // Cozy pre-bedtime late-night guardrail: caps casual autonomous naps at <= 25% outside scheduled sleep window
    const wokenIds = new Set(
      enforceLateNightAwakeGuardrail(
        worlds.map((w) => ({ employeeId: w.emp.id, sleeping: Boolean(w.emp.sleeping), world: w.world })),
        { townHour: clock.townHour, viewerOnline, now },
      ),
    );
    const needsOnlySaves: NpcWorldState[] = [];
    for (const entry of worlds) {
      if (bedChangedIds.has(entry.emp.id) || wokenIds.has(entry.emp.id)) entry.changed = true;
      if (entry.changed) {
        await this.saveNpcWorld(entry.world);
        const taskInfo = taskMap.get(entry.emp.id);
        intents.push(
          this.toIntentUpdate(entry.world, now, {
            sleeping: Boolean(entry.emp.sleeping),
            moodWeather: entry.moodWeather,
            task: this.toTaskSummary(taskInfo?.attention || taskInfo?.active) ?? null,
          }),
        );
      } else if (entry.needsDirty) {
        needsOnlySaves.push(entry.world);
      }
    }
    if (needsOnlySaves.length > 0) {
      // Persist continuous 4-need evolution in 1 batched transaction without bumping stateVersion or clobbering concurrent moves
      await this.store.transaction(async () => {
        for (const world of needsOnlySaves) {
          const key = `g:${world.groupId}:${world.employeeId}`;
          const current = await this.store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, key);
          if (!current || current.stateVersion !== world.stateVersion) continue;
          current.needs = { ...world.needs };
          current.updatedAt = now;
          await this.store.save(NPC_WORLD_STATE_KIND, key, current);
        }
      });
    }

    // Smooth Markov weather transition every 20–40 minutes (or immediately when a world event ends)
    const prevWeather = town.weather;
    const weatherCadence = nextWeatherIntervalMs(groupId, town.weatherUpdatedAt || now);
    if (now - town.weatherUpdatedAt >= weatherCadence || eventChanged) {
      town.weather = this.computeNextWeather(groupId, town.weather, moodWeathers, town.activeEvent, clock.townHour, now);
      town.weatherUpdatedAt = now;
    }

    town.layoutSeed = 0;
    town.lastActiveAt = now;
    town.updatedAt = now;
    await this.store.save(TOWN_STATE_KIND, `g:${groupId}`, town);

    if (eventChanged || town.weather !== prevWeather) {
      this.engine.emit({
        type: "town_event",
        data: {
          groupId,
          event: town.activeEvent,
          weather: town.weather,
          townHour: clock.townHour,
          townDay: clock.townDay,
          dayPhase: clock.dayPhase,
          layoutSeed: 0,
        },
      });
    }

    if (intents.length > 0) {
      this.engine.emit({
        type: "npc_intent",
        data: {
          groupId,
          townHour: clock.townHour,
          townDay: clock.townDay,
          dayPhase: clock.dayPhase,
          weather: town.weather,
          intents,
        },
      });
    }

    // Emit friendly zero-token wake-up bubbles for any NPC auto-woken by task/chat this tick
    for (const entry of worlds) {
      if (entry.autoWoken) {
        this.emitWakeBubble(groupId, entry.world, {
          prevRest: entry.autoWoken.prevRest,
          source: entry.autoWoken.source,
          now,
        });
      }
    }

    // Layer 2 Trigger: Encounter Matcher & Ambient Bubbles (ONLY if viewer active and NOT paused!)
    if (viewerOnline) {
      if (!this.dramaInFlight.has(groupId)) {
        this.dramaInFlight.add(groupId);
        void this.maybeTriggerSpontaneousDrama(group, town, clock.townHour, worlds, now)
          .catch((err) => {
            if (!this.closed) console.warn(`[TownSim] spontaneous drama failed for group=${groupId}:`, err);
          })
          .finally(() => {
            this.dramaInFlight.delete(groupId);
          });
      }
      // Online full-day Briefing check (>= 4 real hours since last briefing & new real calendar day)
      if (
        clock.townDay > town.lastChronicleTownDay &&
        town.lastChronicleAt > 0 &&
        now - town.lastChronicleAt >= this.opts.chronicleMinIntervalMs &&
        worlds.some((w) => !w.emp.sleeping)
      ) {
        void this.scheduleChronicleGeneration(group, town, clock.townDay, undefined, now);
      }
    }

    return { intents, town };
  }

  private async maybeTriggerSpontaneousDrama(
    group: Group,
    town: TownState,
    townHour: number,
    worlds: Array<{
      emp: { id: string; name: string; sleeping?: boolean };
      soul: EmployeeSoul;
      mood: { id: MoodId };
      life: NpcLifeState;
      world: NpcWorldState;
    }>,
    now: number,
  ): Promise<void> {
    const free = worlds.filter(
      (w) =>
        !w.emp.sleeping &&
        w.world.priority === "autonomous" &&
        w.world.activity !== "nap" &&
        w.world.activity !== "sleep" &&
        w.world.activity !== "sleeping_mode" &&
        resolveRestState(w.world) === "none" &&
        w.world.zone !== "bedroom" &&
        this.isActorInViewport(group.id, w.emp.id, w.world.zone, now),
    );
    if (!free.length) return;

    // 1) Try Encounter Matcher: 2 free NPCs in the same zone (or pull a sociable peer into tavern/plaza)
    const eligibleForEncounter = free.filter((w) => now - w.world.lastEncounterAt >= this.opts.encounterCooldownMs);
    if (eligibleForEncounter.length >= 2) {
      let pair: [typeof eligibleForEncounter[number], typeof eligibleForEncounter[number]] | undefined;
      for (let i = 0; i < eligibleForEncounter.length && !pair; i++) {
        for (let j = i + 1; j < eligibleForEncounter.length; j++) {
          if (eligibleForEncounter[i].world.zone === eligibleForEncounter[j].world.zone) {
            pair = [eligibleForEncounter[i], eligibleForEncounter[j]];
            break;
          }
        }
      }
      // If none share a zone yet, gently invite a sociable peer to join someone at tavern/plaza
      if (!pair) {
        const host = eligibleForEncounter.find((w) => w.world.zone === "tavern" || w.world.zone === "plaza");
        const guest = host && eligibleForEncounter.find((w) => w.emp.id !== host.emp.id && w.soul.baseline.sociability >= 0.45);
        if (host && guest) {
          guest.world.zone = host.world.zone;
          pair = [host, guest];
        }
      }

      if (pair) {
        const [a, b] = pair;
        const zone = a.world.zone;
        const lockUntil = now + 22_000;
        this.encounterLocks.set(`${group.id}:${a.emp.id}`, { until: lockUntil, companionId: b.emp.id, zone });
        this.encounterLocks.set(`${group.id}:${b.emp.id}`, { until: lockUntil, companionId: a.emp.id, zone });

        const rotBase = Math.floor(now / 60_000);
        const slotIdxA = (stableHash(a.emp.id) + rotBase) >>> 0;
        let slotIdxB = (stableHash(b.emp.id) + rotBase) >>> 0;
        if ((slotIdxB % 4) === (slotIdxA % 4)) slotIdxB = (slotIdxA + 1) >>> 0;

        a.world.zone = zone;
        a.world.slotId = semanticSlotId(zone, "chat_pair", a.emp.id, slotIdxA);
        a.world.activity = "chat_pair";
        a.world.priority = "encounter";
        a.world.companionId = b.emp.id;
        a.world.stateVersion += 1;
        a.world.lastMovedAt = now;
        a.world.lastEncounterAt = now;
        a.world.updatedAt = now;

        b.world.zone = zone;
        b.world.slotId = semanticSlotId(zone, "chat_pair", b.emp.id, slotIdxB);
        b.world.activity = "chat_pair";
        b.world.priority = "encounter";
        b.world.companionId = a.emp.id;
        b.world.stateVersion += 1;
        b.world.lastMovedAt = now;
        b.world.lastEncounterAt = now;
        b.world.updatedAt = now;

        await Promise.all([this.saveNpcWorld(a.world), this.saveNpcWorld(b.world)]);

        const clock = computeTownClock(town.clockAnchorMs, now, town.dayCycleMs);
        this.engine.emit({
          type: "npc_intent",
          data: {
            groupId: group.id,
            townHour: clock.townHour,
            townDay: clock.townDay,
            dayPhase: clock.dayPhase,
            weather: town.weather,
            intents: [
              this.toIntentUpdate(a.world, now),
              this.toIntentUpdate(b.world, now),
            ],
          },
        });

        const [epA, epB] = await Promise.all([
          getEpisodicEntries(this.store, a.emp.id, { now, groupId: group.id, limit: 1 }),
          getEpisodicEntries(this.store, b.emp.id, { now, groupId: group.id, limit: 1 }),
        ]);

        await this.drama.generateEncounter({
          groupId: group.id,
          town,
          townHour,
          actorA: {
            employeeId: a.emp.id,
            name: a.emp.name,
            soul: a.soul,
            mood: a.mood.id,
            world: a.world,
            recentNote: epA[0]?.summary,
            lifeBeat: a.life.currentBeat,
            lifeArcId: a.life.activeArcId,
            lifeArcTitle: a.life.arcTitle,
          },
          actorB: {
            employeeId: b.emp.id,
            name: b.emp.name,
            soul: b.soul,
            mood: b.mood.id,
            world: b.world,
            recentNote: epB[0]?.summary,
            lifeBeat: b.life.currentBeat,
            lifeArcId: b.life.activeArcId,
            lifeArcTitle: b.life.arcTitle,
          },
          paused: this.isGroupPaused(group.id, now),
          userId: group.creatorId,
          verifyState: (expected) => this.verifyStateVersions(group.id, expected),
          onTokensUsed: (tokens) => this.recordDramaTokens(group.id, tokens),
        });
        return;
      }
    }

    // 2) Otherwise trigger a solo ambient bubble for an eligible visible NPC
    const speaker = free.find((w) => now - w.world.lastBubbleAt >= 90_000);
    if (!speaker) return;
    speaker.world.lastBubbleAt = now;
    await this.saveNpcWorld(speaker.world);
    const recent = await getEpisodicEntries(this.store, speaker.emp.id, { now, groupId: group.id, limit: 1 });
    await this.drama.generateStreetBubble({
      groupId: group.id,
      town,
      townHour,
      actor: {
        employeeId: speaker.emp.id,
        name: speaker.emp.name,
        soul: speaker.soul,
        mood: speaker.mood.id,
        world: speaker.world,
        recentNote: recent[0]?.summary,
        lifeBeat: speaker.life.currentBeat,
        lifeArcId: speaker.life.activeArcId,
        lifeArcTitle: speaker.life.arcTitle,
      },
      paused: this.isGroupPaused(group.id, now),
      userId: group.creatorId,
      verifyState: (expected) => this.verifyStateVersions(group.id, expected),
      onTokensUsed: (tokens) => this.recordDramaTokens(group.id, tokens),
    });
  }

  /** Optimistic concurrency check: returns false if ANY participant changed stateVersion or entered hard preemption. */
  async verifyStateVersions(groupId: string, expected: Record<string, number>): Promise<boolean> {
    for (const [empId, expectedVer] of Object.entries(expected)) {
      const current = await this.store.object<NpcWorldState>(NPC_WORLD_STATE_KIND, `g:${groupId}:${empId}`);
      if (!current) return false;
      if (current.stateVersion !== expectedVer) return false;
      if (HARD_PREEMPTED_PRIORITIES.has(current.priority)) return false;
      if (this.talkingLocks.has(empId) && (this.talkingLocks.get(empId) || 0) > this.now()) return false;
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // Offline Fast-Forward Catch-Up (<20ms) + Async 《工作室简报》 Dispatch
  // -------------------------------------------------------------------------

  isChronicleInFlight(groupId: string): boolean {
    return this.chronicleInFlight.has(groupId);
  }

  /** Wait for any background chronicle generation (for one group, or all groups) to settle. */
  async waitForPendingChronicle(groupId?: string): Promise<TownChronicle | undefined> {
    if (groupId !== undefined) {
      const pending = this.chroniclePromises.get(groupId);
      return pending ? await pending : undefined;
    }
    if (!this.chroniclePromises.size) return undefined;
    const settled = await Promise.all([...this.chroniclePromises.values()]);
    return settled.at(-1);
  }

  private scheduleChronicleGeneration(
    group: Group,
    town: TownState,
    townDay: number,
    offlineHours?: number,
    now = this.now(),
  ): Promise<TownChronicle | undefined> | undefined {
    const groupId = group.id;
    if (this.closed) return undefined;
    if (this.chronicleInFlight.has(groupId)) {
      return this.chroniclePromises.get(groupId);
    }
    this.chronicleInFlight.add(groupId);
    const townCopy: TownState = {
      ...town,
      budget: { ...town.budget },
      recentCompletions: [...town.recentCompletions],
    };
    const promise = this.generateChronicleForGroup(group, townCopy, townDay, offlineHours, now)
      .catch((err) => {
        if (!this.closed) console.warn(`[TownSim] chronicle generation failed for group=${groupId}:`, err);
        return undefined;
      })
      .finally(() => {
        this.chronicleInFlight.delete(groupId);
        if (this.chroniclePromises.get(groupId) === promise) {
          this.chroniclePromises.delete(groupId);
        }
      });
    this.chroniclePromises.set(groupId, promise);
    return promise;
  }

  async fastForwardOfflineIfNeeded(
    group: Group,
    town: TownState,
    now = this.now(),
    prefetchedPeople?: Awaited<ReturnType<Engine["groups"]["people"]>>,
  ): Promise<TownChronicle | undefined> {
    const offlineMs = now - (town.lastActiveAt || now);
    if (offlineMs < this.opts.offlineThresholdMs) return undefined;
    const offlineHours = offlineMs / 3_600_000;
    const clock = computeTownClock(town.clockAnchorMs, now, town.dayCycleMs);

    const people = prefetchedPeople ?? (await this.engine.groups.people(group));
    const employees = people.filter((p) => p.kind === "employee");
    const viewerOnline = !this.isGroupPaused(group.id, now);

    // Deterministic <20ms fast-forward of all NPC needs, personal life arcs & realistic positions
    const empIds = employees.map((e) => e.id);
    const [trophies, taskMap] = await Promise.all([
      this.loadTrophyShelf(group.id),
      this.collectEmployeeTasks(group.id, empIds),
    ]);
    const scheduledRest = scheduledRestForHour(clock.townHour);
    const updatedWorlds = await Promise.all(
      employees.map(async (emp) => {
        const [soul, world] = await Promise.all([
          ensureSoul(this.store, emp.id, now),
          this.ensureNpcWorld(group.id, emp.id, now),
        ]);
        await ensureNpcLifeState(this.store, emp.id, {
          now,
          personality: soul.personality,
          traits: soul.traits,
        });
        const mood = resolveEffectiveMood(soul, undefined, now);
        if (world.wakeOverrideUntil !== undefined && world.wakeOverrideUntil <= now) {
          world.wakeOverrideUntil = undefined;
        }
        const empTasks = taskMap.get(emp.id);
        const sleepWakeActive =
          typeof empTasks?.sleepMeta?.sleepWakeUntil === "number" && empTasks.sleepMeta.sleepWakeUntil > now;
        if (emp.sleeping) {
          world.zone = "bedroom";
          world.activity = "sleep";
          world.slotId = world.bedId ? `bedroom_${world.bedId}` : semanticSlotId("bedroom", "sleep", emp.id);
          world.priority = "sleeping";
          world.restState = "sleep";
        } else if (empTasks?.attention) {
          world.zone = "plaza";
          world.activity = "alert_help";
          world.slotId = semanticSlotId("plaza", "alert_help", emp.id);
          world.priority = "task_attention";
          world.restState = "none";
          world.bedId = undefined;
        } else if (empTasks?.active) {
          const isExpedition = /browser|网页|抓取|巡检|站点/i.test(empTasks.active.text || "");
          world.zone = isExpedition ? "gate" : "workshop";
          world.activity = "work_desk";
          world.slotId = semanticSlotId(world.zone, "work_desk", emp.id);
          world.priority = "task_running";
          world.restState = "none";
          world.bedId = undefined;
        } else {
          world.needs = {
            energy: clamp(65 + (stableHash(`${emp.id}:${clock.townDay}:e`) % 28), 30, 98),
            social: clamp(45 + (stableHash(`${emp.id}:${clock.townDay}:s`) % 40), 20, 95),
            focus: clamp(55 + (stableHash(`${emp.id}:${clock.townDay}:f`) % 35), 25, 95),
            curiosity: clamp(50 + (stableHash(`${emp.id}:${clock.townDay}:c`) % 40), 25, 95),
          };
          if (scheduledRest !== "none" && !isWakeOverrideActive(world, now) && !sleepWakeActive) {
            world.zone = "bedroom";
            world.activity = scheduledRest === "sleep" ? "sleep" : "nap";
            world.priority = "scheduled_rest";
            world.restState = scheduledRest;
            world.slotId = semanticSlotId("bedroom", world.activity, emp.id);
          } else {
            const picked = selectAutonomousIntent({
              employeeId: emp.id,
              soul,
              mood: mood.id,
              moodValence: mood.valence,
              moodArousal: mood.arousal,
              needs: world.needs,
              townHour: clock.townHour,
              weather: town.weather,
              activeEvent: town.activeEvent,
              hasTrophies: trophies.trophies.length > 0,
              viewerOnline,
              wakeOverrideActive: isWakeOverrideActive(world, now),
              seed: clock.townDay,
            });
            world.zone = picked.zone;
            world.activity = picked.activity;
            world.slotId = picked.slotId;
            world.priority = "autonomous";
            world.restState = resolveRestState(world);
            world.bedId = undefined;
          }
        }
        world.stateVersion += 1;
        world.lastMovedAt = now;
        world.updatedAt = now;
        return { employeeId: emp.id, sleeping: Boolean(emp.sleeping), world };
      }),
    );

    assignRestSlots(updatedWorlds, { now });
    enforceLateNightAwakeGuardrail(updatedWorlds, { townHour: clock.townHour, viewerOnline, now });
    await Promise.all(updatedWorlds.map((u) => this.saveNpcWorld(u.world)));

    // Also advance weather smoothly if offline exceeded weather interval
    if (now - town.weatherUpdatedAt >= nextWeatherIntervalMs(group.id, town.weatherUpdatedAt || now)) {
      town.weather = this.computeNextWeather(group.id, town.weather, [], town.activeEvent, clock.townHour, now);
      town.weatherUpdatedAt = now;
    }

    town.layoutSeed = 0;
    town.lastActiveAt = now;
    await this.store.save(TOWN_STATE_KIND, `g:${group.id}`, town);

    // Decouple LLM chronicle generation from GET /town/snapshot: dispatch asynchronously with per-group dedupe lock
    // and deliver via existing `town_chronicle` SSE push when ready. Skip when all employees in the group are sleeping.
    if (now - town.lastChronicleAt >= 60_000 && employees.some((e) => !e.sleeping)) {
      void this.scheduleChronicleGeneration(group, town, clock.townDay, offlineHours, now);
    }
    return undefined;
  }

  async generateChronicleForGroup(
    group: Group,
    town: TownState,
    townDay: number,
    offlineHours?: number,
    now = this.now(),
  ): Promise<TownChronicle | undefined> {
    const people = await this.engine.groups.people(group);
    const employees = people.filter((p) => p.kind === "employee" && !p.sleeping);
    if (employees.length === 0) return undefined;
    const [existingChronicles, rumors, trophies] = await Promise.all([
      listChronicles(this.store, group.id, 30),
      loadRumorBoard(this.store, group.id, now),
      this.loadTrophyShelf(group.id),
    ]);
    const issueNumber = (existingChronicles[0]?.issueNumber || 0) + 1;
    const nameById = new Map(employees.map((e) => [e.id, e.name]));

    const skeletons: Array<{
      kind: "work" | "social" | "event" | "quirk";
      zone: TownZoneId;
      involvedEmployeeIds: string[];
      involvedNames: string[];
      fact: string;
    }> = [];

    // 1) Recent work trophies
    for (const tr of trophies.trophies.slice(-2)) {
      const ids = tr.employeeIds.filter((id) => nameById.has(id));
      const pickedIds = ids.length ? ids : employees.slice(0, 1).map((e) => e.id);
      skeletons.push({
        kind: "work",
        zone: "trophy_shelf",
        involvedEmployeeIds: pickedIds,
        involvedNames: pickedIds.map((id) => nameById.get(id) || "同事"),
        fact: `把新纪念物「${tr.title}」摆上了荣誉架`,
      });
    }

    // 2) Active rumors
    for (const rm of rumors.rumors.slice(-2)) {
      const holderIds = Object.keys(rm.holders).filter((id) => nameById.has(id)).slice(0, 2);
      const ids = holderIds.length ? holderIds : employees.slice(0, 2).map((e) => e.id);
      skeletons.push({
        kind: "social",
        zone: "tavern",
        involvedEmployeeIds: ids,
        involvedNames: ids.map((id) => nameById.get(id) || "同事"),
        fact: `在茶水间咖啡吧聊起近况趣闻：「${rm.currentText}」`,
      });
    }

    // 3) Grounded Personal Life Arc beats (zero tokens!)
    for (const emp of employees.slice(0, 3)) {
      if (skeletons.length >= 4) break;
      const soul = await ensureSoul(this.store, emp.id, now);
      const life = await ensureNpcLifeState(this.store, emp.id, {
        now,
        personality: soul.personality,
        traits: soul.traits,
      });
      skeletons.push({
        kind: "quirk",
        zone: life.category === "warmth" ? "tavern" : "plaza",
        involvedEmployeeIds: [emp.id],
        involvedNames: [emp.name],
        fact: `分享了生活小事：${life.currentBeat}`,
      });
    }

    // 4) Pad up to 3 lively studio daily items if needed
    const fallbackScenes: Array<{ zone: TownZoneId; fact: string; kind: "social" | "quirk" }> = [
      { zone: "tavern", fact: "在咖啡吧围绕水洗埃塞手冲和燕麦拿铁聊得热火朝天", kind: "social" },
      { zone: "guild_board", fact: "早早来到玻璃会议室把任务看板便签重新理了一遍", kind: "quirk" },
      { zone: "altar", fact: "站在落地窗前看云顺手记下了一串新灵感", kind: "quirk" },
    ];
    let padIdx = 0;
    while (skeletons.length < 3 && employees.length > 0) {
      const pickA = employees[padIdx % employees.length];
      const pickB = employees.length > 1 ? employees[(padIdx + 1) % employees.length] : undefined;
      const sc = fallbackScenes[padIdx % fallbackScenes.length];
      const ids = pickB ? [pickA.id, pickB.id] : [pickA.id];
      skeletons.push({
        kind: sc.kind,
        zone: sc.zone,
        involvedEmployeeIds: ids,
        involvedNames: ids.map((id) => nameById.get(id) || "同事"),
        fact: sc.fact,
      });
      padIdx++;
    }

    const chronicle = await this.drama.generateChronicle({
      groupId: group.id,
      groupName: group.name,
      town,
      issueNumber,
      townDay,
      offlineHours,
      skeletons: skeletons.slice(0, 5),
      paused: false,
      userId: group.creatorId,
      onTokensUsed: (tokens) => this.recordDramaTokens(group.id, tokens),
    });

    if (this.closed) return chronicle;

    // Merge chronicle metadata inside a transaction so background completion never clobbers concurrent town edits.
    await this.store.transaction(async () => {
      const latest = await this.ensureTownState(group.id, now);
      latest.lastChronicleAt = Math.max(latest.lastChronicleAt || 0, now);
      latest.lastChronicleTownDay = Math.max(latest.lastChronicleTownDay || 0, townDay);
      latest.latestChronicleId = chronicle.id;
      latest.updatedAt = Math.max(latest.updatedAt || 0, now);
      await this.store.save(TOWN_STATE_KIND, `g:${group.id}`, latest);
    });
    town.lastChronicleAt = Math.max(town.lastChronicleAt || 0, now);
    town.lastChronicleTownDay = Math.max(town.lastChronicleTownDay || 0, townDay);
    town.latestChronicleId = chronicle.id;
    town.updatedAt = Math.max(town.updatedAt || 0, now);
    return chronicle;
  }

  // -------------------------------------------------------------------------
  // Public REST API Actions
  // -------------------------------------------------------------------------

  async getSnapshot(viewer: Viewer, groupId: string): Promise<TownSnapshot> {
    const now = this.now();
    const group = await this.engine.groups.mine(viewer, groupId);
    // Register active town presence on snapshot open (clearing stale hidden/classic state from prior unmount)
    this.touchActiveViewer(viewer.id, groupId, now);

    const [town, people] = await Promise.all([
      this.ensureTownState(groupId, now),
      this.engine.groups.people(group),
    ]);
    await this.fastForwardOfflineIfNeeded(group, town, now, people).catch(() => {});

    const clock = computeTownClock(town.clockAnchorMs, now, town.dayCycleMs);
    const employees = people.filter((p) => p.kind === "employee");
    const empIds = employees.map((e) => e.id);

    const [weathers, taskMap, bonds, rumorBoard, trophyShelf, chronicles, readMark, hasModel, worlds] =
      await Promise.all([
        employeeMoodWeathers(this.store, employees, viewer.id, now).catch(() => new Map<string, MoodWeatherId>()),
        this.collectEmployeeTasks(groupId, empIds),
        listGroupNpcBonds(this.store, groupId),
        loadRumorBoard(this.store, groupId, now),
        this.loadTrophyShelf(groupId),
        listChronicles(this.store, groupId, 1),
        this.store.object<{ issueId: string }>(TOWN_CHRONICLE_READ_KIND, `${viewer.id}:${groupId}`),
        this.drama.hasLightweightModel(),
        Promise.all(employees.map((emp) => this.ensureNpcWorld(groupId, emp.id, now))),
      ]);

    const viewerOnline = !this.isGroupPaused(groupId, now);
    // Parallel per-employee soul + life-arc reads (runs after `employeeMoodWeathers` to avoid SOUL_KIND init race,
    // while strictly preserving deterministic `employees` ordering).
    const employeeStates = await Promise.all(
      employees.map(async (emp, idx) => {
        const soul = await ensureSoul(this.store, emp.id, now);
        const life = await ensureNpcLifeState(this.store, emp.id, {
          now,
          personality: soul.personality,
          traits: soul.traits,
        });
        const mood = resolveEffectiveMood(soul, undefined, now);
        return { emp, soul, mood, life, world: worlds[idx] };
      }),
    );

    const stepEntries = await Promise.all(
      employeeStates.map(async ({ emp, soul, mood, life, world }) => {
        const empTaskInfo = taskMap.get(emp.id);
        const step = await this.evaluateNpcStep({
          groupId,
          town,
          townHour: clock.townHour,
          employeeId: emp.id,
          sleeping: Boolean(emp.sleeping),
          sleepWakeUntil: empTaskInfo?.sleepMeta?.sleepWakeUntil,
          soul,
          mood,
          world,
          tasks: empTaskInfo,
          hasTrophies: trophyShelf.trophies.length > 0,
          viewerOnline,
          dtMs: 0,
          now,
        });
        return { emp, mood, life, world: step.world, changed: step.changed };
      }),
    );

    // Deterministic conflict-free bedroom bed assignment (overflows excess idle bots to lounge sofa slots)
    const bedChangedIds = new Set(
      assignRestSlots(
        stepEntries.map((s) => ({ employeeId: s.emp.id, sleeping: Boolean(s.emp.sleeping), world: s.world })),
        { now },
      ),
    );
    // Enforce cozy pre-bedtime awake guardrail (casual autonomous nap <= 25% when viewer is online)
    const wokenIds = new Set(
      enforceLateNightAwakeGuardrail(
        stepEntries.map((s) => ({ employeeId: s.emp.id, sleeping: Boolean(s.emp.sleeping), world: s.world })),
        { townHour: clock.townHour, viewerOnline, now },
      ),
    );

    const dirtyEntries = stepEntries.filter(
      (entry) => entry.changed || bedChangedIds.has(entry.emp.id) || wokenIds.has(entry.emp.id),
    );
    if (dirtyEntries.length > 0) {
      await Promise.all(dirtyEntries.map((entry) => this.saveNpcWorld(entry.world)));
    }

    const npcs: TownNpcSnapshot[] = [];
    for (const entry of stepEntries) {
      const tasks = taskMap.get(entry.emp.id);
      const taskSummary = this.toTaskSummary(tasks?.attention || tasks?.active);
      const sleepMeta = tasks?.sleepMeta;
      const restState = entry.emp.sleeping ? "sleep" : resolveRestState(entry.world);
      const wakeUntil = !entry.emp.sleeping && isWakeOverrideActive(entry.world, now) ? entry.world.wakeOverrideUntil : undefined;

      npcs.push({
        employeeId: entry.emp.id,
        name: entry.emp.name,
        avatar: entry.emp.avatar,
        ownerId: entry.emp.ownerId || "",
        mine: entry.emp.ownerId === viewer.id,
        sleeping: Boolean(entry.emp.sleeping),
        ...(sleepMeta?.sleepSource ? { sleepSource: sleepMeta.sleepSource } : {}),
        ...(sleepMeta?.sleepSchedule ? { sleepSchedule: sleepMeta.sleepSchedule } : {}),
        ...(sleepMeta?.sleepWakeUntil ? { sleepWakeUntil: sleepMeta.sleepWakeUntil } : {}),
        moodWeather: weathers.get(entry.emp.id) || moodToWeather(entry.mood.id),
        zone: entry.world.zone,
        slotId: entry.world.slotId,
        activity: entry.world.activity,
        priority: entry.world.priority,
        restState,
        ...(entry.world.bedId ? { bedId: entry.world.bedId } : {}),
        ...(wakeUntil ? { wakeOverrideUntil: wakeUntil } : {}),
        stateVersion: entry.world.stateVersion,
        ...(entry.world.companionId ? { companionId: entry.world.companionId } : {}),
        ...(taskSummary ? { task: taskSummary } : {}),
        lifeBeat: entry.life.currentBeat,
        lifeArcTitle: entry.life.arcTitle,
      });
    }

    // Zero-number public bond summaries!
    const bondViews: TownBondView[] = bonds.map((b) => ({
      pair: b.pair,
      tag: b.tag,
      impressions: Object.fromEntries(Object.entries(b.views).map(([eid, v]) => [eid, v.impression])),
      recentMoment: b.sharedHistory.at(-1)?.summary,
      updatedAt: b.updatedAt,
    }));

    const rumorViews: TownRumorView[] = rumorBoard.rumors
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((r) => ({
        id: r.id,
        flavorTag: r.flavorTag,
        currentText: r.currentText,
        hop: r.maxHopReached,
        ...(r.subjectEmployeeId ? { subjectEmployeeId: r.subjectEmployeeId } : {}),
        holderIds: Object.keys(r.holders),
        updatedAt: r.updatedAt,
      }));

    const latestChronicle = chronicles[0] || null;
    const unreadChronicle = !!latestChronicle && readMark?.issueId !== latestChronicle.id;
    const paused = !viewerOnline;

    return {
      groupId: group.id,
      groupName: group.name,
      serverTime: now,
      town: {
        groupId: group.id,
        townHour: clock.townHour,
        townDay: clock.townDay,
        dayPhase: clock.dayPhase,
        scheduledRest: scheduledRestForHour(clock.townHour),
        dayCycleMs: TOWN_DAY_CYCLE_MS,
        weather: town.weather,
        vividness: town.vividness,
        showResidents: town.showResidents,
        residentMode: town.residentMode || (town.showResidents ? "auto" : "off"),
        layoutSeed: 0,
        activeEvent: town.activeEvent,
        budget: this.drama.governor.budgetStatus(town, { hasLightweightModel: hasModel, paused, now }),
      },
      npcs,
      bonds: bondViews,
      rumors: rumorViews,
      trophies: trophyShelf.trophies,
      // Side quests & roundtable topics are disabled (existing SQLite rows ignored safely)
      sideQuests: [],
      tavernTopics: [],
      latestChronicle,
      unreadChronicle,
    };
  }

  async updateSettings(
    viewer: Viewer,
    groupId: string,
    patch: Partial<Record<keyof TownSettingsPatch, unknown>>,
  ): Promise<TownSnapshot["town"]> {
    const now = this.now();
    await this.engine.groups.mine(viewer, groupId);
    assert(viewer.role !== "viewer", "只读账号不能修改工作室设置");
    // Refresh active viewer presence so toggling vividness/settings immediately unpauses the theater
    this.touchActiveViewer(viewer.id, groupId, now);
    // Immutable per-group layout: ignore/strip `layoutSeed` & `randomizeLayout` (always locked to 0).
    const town = await this.store.transaction(async () => {
      const current = await this.ensureTownState(groupId, now);
      if (patch.vividness !== undefined) {
        assert(isVividnessTier(patch.vividness), "不支持的鲜活度档位（需为 off / eco / standard / vivid）");
        current.vividness = patch.vividness;
        current.budget = normalizeBudgetLedger(current.budget, current.vividness, now);
      }
      if (patch.residentMode !== undefined) {
        assert(isResidentMode(patch.residentMode), "不支持的驻店成员模式（需为 auto / all / off）");
        current.residentMode = patch.residentMode;
        current.showResidents = patch.residentMode !== "off";
      } else if (patch.showResidents !== undefined) {
        current.showResidents = Boolean(patch.showResidents);
        current.residentMode = current.showResidents ? (current.residentMode === "all" ? "all" : "auto") : "off";
      }
      current.layoutSeed = 0;
      current.updatedAt = now;
      await this.store.save(TOWN_STATE_KIND, `g:${groupId}`, current);
      return current;
    });
    const clock = computeTownClock(town.clockAnchorMs, now, town.dayCycleMs);
    const hasModel = await this.drama.hasLightweightModel();
    return {
      groupId,
      townHour: clock.townHour,
      townDay: clock.townDay,
      dayPhase: clock.dayPhase,
      scheduledRest: scheduledRestForHour(clock.townHour),
      dayCycleMs: TOWN_DAY_CYCLE_MS,
      weather: town.weather,
      vividness: town.vividness,
      showResidents: town.showResidents,
      residentMode: town.residentMode || (town.showResidents ? "auto" : "off"),
      layoutSeed: 0,
      activeEvent: town.activeEvent,
      budget: this.drama.governor.budgetStatus(town, {
        hasLightweightModel: hasModel,
        paused: this.isGroupPaused(groupId, now),
        now,
      }),
    };
  }

  /**
   * Guild Notice Board post:
   * - 0ms gather reaction (`board_reactions` phase="gather") for nearby idle NPCs
   * - Delegates 100% to existing `engine.groups.send` (so `narrator.ts` auto-routing or `@` direct assign works natively!)
   * - Triggers `board_reactions` (phase="routed") once routing settles.
   */
  async postToBoard(
    viewer: Viewer,
    groupId: string,
    input: {
      text: string;
      targetEmployeeIds?: string[];
      images?: any[];
      files?: any[];
      quote?: any;
      clientMessageId?: string;
    },
  ): Promise<{ seq?: number; duplicate?: boolean; targetEmployeeIds: string[]; gatherReaction: BoardReactionPayload }> {
    const now = this.now();
    const group = await this.engine.groups.mine(viewer, groupId);
    assert(viewer.role !== "viewer", "只读账号不能在任务看板发布任务");

    const rawText = String(input.text || "").trim();
    assert(rawText.length > 0 || input.images?.length || input.files?.length, "任务内容不能为空");

    const people = await this.engine.groups.people(group);
    const employees = people.filter((p) => p.kind === "employee" && !p.sleeping);
    const empById = new Map(employees.map((e) => [e.id, e]));

    const explicitSet = new Set<string>(
      Array.isArray(input.targetEmployeeIds)
        ? input.targetEmployeeIds.filter((id): id is string => typeof id === "string" && empById.has(id))
        : [],
    );
    // Also detect inline @Name mentions so directly addressed sleeping bots wake immediately!
    const mentioned = new Set(parseMentions(requestText(rawText), people).map(m => m.id));
    for (const emp of employees) if (mentioned.has(emp.id)) explicitSet.add(emp.id);
    const explicitIds = [...explicitSet];

    // Prefix @mentions if user dragged/picked direct targets and didn't already write @Name
    let finalText = rawText;
    if (explicitIds.length > 0) {
      const missingPrefixes = explicitIds
        .filter(eid => !mentioned.has(eid))
        .map((eid) => empById.get(eid)!.name)
        .map((name) => `@${name}`);
      if (missingPrefixes.length) {
        finalText = `${missingPrefixes.join(" ")} ${finalText}`.trim();
      }
    }

    // 0ms immediate gather reaction (ZERO LLM tokens!)
    // Direct targets (@mention / targetEmployeeIds) wake immediately from scheduled nap/sleep;
    // unmentioned resting bots are left peacefully asleep unless narrator routes to them later.
    const town = await this.ensureTownState(groupId, now);
    const clock = computeTownClock(town.clockAnchorMs, now, town.dayCycleMs);
    const orderedCandidates = [
      ...explicitIds.map((eid) => empById.get(eid)!),
      ...employees.filter((e) => !explicitSet.has(e.id)),
    ].slice(0, 5);
    const gatherItems: BoardReactionItem[] = [];
    const gatherIntents: NpcIntentUpdate[] = [];
    const wokenForBoard: Array<{ world: NpcWorldState; prevRest: NpcRestState }> = [];
    const quickEmotes: Array<BoardReactionItem["emote"]> = ["fire", "idea", "question", "sparkle"];

    for (let i = 0; i < orderedCandidates.length; i++) {
      const emp = orderedCandidates[i];
      const world = await this.ensureNpcWorld(groupId, emp.id, now);
      const isDirect = explicitSet.has(emp.id);
      const wasResting = isRestingWorld(world);
      const prevRest = resolveRestState(world);
      if (wasResting && !isDirect) {
        // Keep unmentioned resting colleagues asleep during broad board posts
        continue;
      }
      if (!HARD_PREEMPTED_PRIORITIES.has(world.priority)) {
        this.boardWatchLocks.set(`${groupId}:${emp.id}`, now + 18_000);
        world.zone = "guild_board";
        world.activity = isDirect ? "carry_depart" : "inspect_board";
        world.priority = "board_watch";
        world.slotId = semanticSlotId("guild_board", world.activity, emp.id, i);
        world.restState = "none";
        world.bedId = undefined;
        if (wasResting || (isDirect && scheduledRestForHour(clock.townHour) !== "none")) {
          world.wakeOverrideUntil = Math.max(world.wakeOverrideUntil || 0, now + DEFAULT_WAKE_OVERRIDE_MS);
        }
        world.stateVersion += 1;
        world.lastMovedAt = now;
        world.updatedAt = now;
        await this.saveNpcWorld(world);
        gatherIntents.push(this.toIntentUpdate(world, now));
        if (wasResting && isDirect) {
          wokenForBoard.push({ world, prevRest });
        }
      }
      gatherItems.push({
        employeeId: emp.id,
        employeeName: emp.name,
        picked: isDirect,
        emote: isDirect ? "fire" : quickEmotes[i % quickEmotes.length],
        zone: "guild_board",
        delayMs: gatherItems.length * 160,
        stateVersion: world.stateVersion,
      });
    }

    if (gatherIntents.length) {
      this.engine.emit({
        type: "npc_intent",
        data: {
          groupId,
          townHour: clock.townHour,
          townDay: clock.townDay,
          dayPhase: clock.dayPhase,
          weather: town.weather,
          intents: gatherIntents,
        },
      });
    }
    for (const woken of wokenForBoard) {
      this.emitWakeBubble(groupId, woken.world, { prevRest: woken.prevRest, source: "board", now });
    }

    const gatherCandidates = orderedCandidates.filter((e) => gatherItems.some((item) => item.employeeId === e.id));

    const gatherReaction: BoardReactionPayload = {
      id: newId("brg"),
      groupId,
      promptExcerpt: sanitizeTownText(rawText, 48) || "新团队任务",
      phase: "gather",
      items: gatherItems,
      createdAt: now,
    };
    this.engine.emit({ type: "board_reactions", data: { groupId, reactions: gatherReaction } });

    // Delegate to existing group chat send (reuses groups.ts + narrator.ts seamlessly!)
    const sent = await this.engine.groups.send(viewer, groupId, {
      text: finalText,
      images: input.images,
      files: input.files,
      quote: input.quote,
      clientMessageId: input.clientMessageId,
    });

    if (!sent.duplicate && sent.seq) {
      const watchKey = `${groupId}:${sent.seq}`;
      const watch: PendingBoardWatch = {
        groupId,
        messageSeq: sent.seq,
        promptText: rawText,
        userId: viewer.id,
        pickedIds: new Set(explicitIds),
        bystanderIds: gatherCandidates.map((e) => e.id),
        createdAt: now,
      };
      this.pendingBoardWatches.set(watchKey, watch);
      if (explicitIds.length > 0) {
        // Explicit @ assignment: fire routed reactions shortly after send
        watch.timer = setTimeout(() => void this.flushBoardWatch(watchKey).catch(() => {}), 350);
        watch.timer.unref?.();
      } else {
        // Narrator auto-routing: wait for observeGroupMemberTurn or fallback after 12s
        watch.timer = setTimeout(() => void this.flushBoardWatch(watchKey).catch(() => {}), 12_000);
        watch.timer.unref?.();
      }
    }

    return { ...sent, targetEmployeeIds: explicitIds, gatherReaction };
  }

  // -------------------------------------------------------------------------
  // Manual "叫醒干活" (Wake Up) API & Internal Auto-Wake Helper
  // -------------------------------------------------------------------------

  /**
   * Manually wake a single resting/sleeping employee to work (or proactively extend their wake override).
   * - Respects group membership & non-viewer RBAC.
   * - Does NOT conflate with or mutate manual employee `profile.sleeping` mode (returns `manualSleeping: true`).
   * - Frees claimed `bedId`, sets `wakeOverrideUntil` (default 60 min), moves out to desk (or coffee bar),
   *   and broadcasts SSE `npc_intent` + zero-token `npc_bubble`.
   */
  async wakeNpc(
    viewer: Viewer,
    groupId: string,
    employeeId: string,
    input: { reason?: string; durationMs?: number; destination?: "desk" | "coffee" } = {},
  ): Promise<TownWakeNpcResponse> {
    const now = this.now();
    const group = await this.engine.groups.mine(viewer, groupId);
    assert(viewer.role !== "viewer", "只读账号不能叫醒成员");

    const people = await this.engine.groups.people(group);
    const target = people.find((p) => p.kind === "employee" && p.id === employeeId);
    assert(target, "这位同事不在当前工作群中");

    const world = await this.ensureNpcWorld(groupId, employeeId, now);
    if (target.sleeping) {
      return {
        ok: true,
        employeeId,
        woken: false,
        alreadyAwake: false,
        manualSleeping: true,
        message: "该成员已开启手动睡眠模式，请在员工设置中关闭后再叫醒",
        zone: world.zone,
        slotId: world.slotId,
        activity: world.activity,
        priority: world.priority,
        restState: resolveRestState(world),
        bedId: world.bedId ?? null,
        wakeOverrideUntil: null,
        stateVersion: world.stateVersion,
      };
    }

    const durationMs = clampWakeDurationMs(input.durationMs);
    const wakeOverrideUntil = now + durationMs;
    const prevRest = resolveRestState(world);
    const wasResting = isRestingWorld(world) || prevRest !== "none";
    const reason = typeof input.reason === "string" ? sanitizeTownText(input.reason, 60).trim() : "";
    const toCoffee = input.destination === "coffee" || (input.destination !== "desk" && Boolean(reason && WAKE_COFFEE_RE.test(reason)));

    const taskMap = await this.collectEmployeeTasks(groupId, [employeeId]);
    const tasks = taskMap.get(employeeId);
    const busyWithTask = Boolean(tasks?.attention || tasks?.active);
    const talking = (this.talkingLocks.get(employeeId) || 0) > now || (this.groupTurnLocks.get(`${groupId}:${employeeId}`) || 0) > now;

    world.wakeOverrideUntil = wakeOverrideUntil;
    world.restState = "none";
    world.bedId = undefined;

    if (!busyWithTask && !talking) {
      const nextZone: TownZoneId = toCoffee ? "tavern" : "workshop";
      const nextAct: NpcActivity = toCoffee ? "sit_coffee" : "work_desk";
      const memberIdx = Math.max(0, group.employees.findIndex((m) => m.id === employeeId));
      world.zone = nextZone;
      world.activity = nextAct;
      world.priority = "autonomous";
      world.companionId = undefined;
      world.slotId = toCoffee
        ? semanticSlotId("tavern", "sit_coffee", employeeId, memberIdx)
        : `workshop_desk_${(memberIdx % 12) + 1}`;
      world.chatIntent = {
        zone: nextZone,
        activity: nextAct,
        until: now + Math.min(durationMs, 12 * 60_000),
        reason: reason || (toCoffee ? "刚被叫醒去咖啡吧提神" : "被叫醒回工位准备干活"),
      };
      world.lastMovedAt = now;
    } else if (world.zone === "bedroom") {
      world.zone = tasks?.attention ? "plaza" : "workshop";
      world.slotId = semanticSlotId(world.zone, world.activity, employeeId);
      world.lastMovedAt = now;
    }

    world.stateVersion += 1;
    world.updatedAt = now;
    await this.saveNpcWorld(world);

    const town = await this.ensureTownState(groupId, now);
    const clock = computeTownClock(town.clockAnchorMs, now, town.dayCycleMs);
    const intent = this.toIntentUpdate(world, now, {
      task: this.toTaskSummary(tasks?.attention || tasks?.active) ?? null,
    });
    this.engine.emit({
      type: "npc_intent",
      data: {
        groupId,
        townHour: clock.townHour,
        townDay: clock.townDay,
        dayPhase: clock.dayPhase,
        weather: town.weather,
        intents: [intent],
      },
    });

    const bubble = this.emitWakeBubble(groupId, world, {
      prevRest: wasResting ? (prevRest === "none" ? "sleep" : prevRest) : "none",
      source: "manual",
      toCoffee,
      reason: reason || undefined,
      now,
    });

    if (wasResting) {
      await appendEpisodicEntry(
        this.store,
        employeeId,
        {
          groupId,
          kind: "activity",
          zone: world.zone,
          summary: reason ? `被叫醒起身处理「${sanitizeTownText(reason, 24)}」` : "被叫醒伸了个懒腰，起身准备干活",
        },
        { now },
      ).catch(() => {});
    }

    return {
      ok: true,
      employeeId,
      woken: wasResting,
      alreadyAwake: !wasResting,
      manualSleeping: false,
      zone: world.zone,
      slotId: world.slotId,
      activity: world.activity,
      priority: world.priority,
      restState: "none",
      bedId: null,
      wakeOverrideUntil,
      stateVersion: world.stateVersion,
      intent,
      bubble,
    };
  }

  /** Batch-wake all resting non-manual-sleeping employees in a group (single SSE `npc_intent` emission). */
  async wakeAllNpcs(
    viewer: Viewer,
    groupId: string,
    input: { reason?: string; durationMs?: number; destination?: "desk" | "coffee" } = {},
  ): Promise<TownWakeAllResponse> {
    const now = this.now();
    const group = await this.engine.groups.mine(viewer, groupId);
    assert(viewer.role !== "viewer", "只读账号不能叫醒成员");

    const people = await this.engine.groups.people(group);
    const employees = people.filter((p) => p.kind === "employee");
    const durationMs = clampWakeDurationMs(input.durationMs);
    const wakeOverrideUntil = now + durationMs;
    const reason = typeof input.reason === "string" ? sanitizeTownText(input.reason, 60).trim() : "";
    const toCoffee = input.destination === "coffee" || (input.destination !== "desk" && Boolean(reason && WAKE_COFFEE_RE.test(reason)));
    const taskMap = await this.collectEmployeeTasks(groupId, employees.map((e) => e.id));

    const wokenIds: string[] = [];
    const alreadyAwakeIds: string[] = [];
    const skippedManualSleepingIds: string[] = [];
    const intents: NpcIntentUpdate[] = [];
    const bubbles: TownBubblePayload[] = [];

    for (let i = 0; i < employees.length; i++) {
      const emp = employees[i];
      if (emp.sleeping) {
        skippedManualSleepingIds.push(emp.id);
        continue;
      }
      const world = await this.ensureNpcWorld(groupId, emp.id, now);
      const prevRest = resolveRestState(world);
      const wasResting = isRestingWorld(world) || prevRest !== "none";
      const tasks = taskMap.get(emp.id);
      const busyWithTask = Boolean(tasks?.attention || tasks?.active);
      const talking = (this.talkingLocks.get(emp.id) || 0) > now || (this.groupTurnLocks.get(`${groupId}:${emp.id}`) || 0) > now;

      world.wakeOverrideUntil = wakeOverrideUntil;
      world.restState = "none";
      world.bedId = undefined;

      if (wasResting && !busyWithTask && !talking) {
        const nextZone: TownZoneId = toCoffee ? "tavern" : "workshop";
        const nextAct: NpcActivity = toCoffee ? "sit_coffee" : "work_desk";
        world.zone = nextZone;
        world.activity = nextAct;
        world.priority = "autonomous";
        world.companionId = undefined;
        world.slotId = toCoffee
          ? semanticSlotId("tavern", "sit_coffee", emp.id, i)
          : `workshop_desk_${(i % 12) + 1}`;
        world.chatIntent = {
          zone: nextZone,
          activity: nextAct,
          until: now + Math.min(durationMs, 12 * 60_000),
          reason: reason || (toCoffee ? "一起被叫醒去咖啡吧提神" : "一起被叫醒回工位开工"),
        };
        world.lastMovedAt = now;
      }
      world.stateVersion += 1;
      world.updatedAt = now;
      await this.saveNpcWorld(world);

      intents.push(
        this.toIntentUpdate(world, now, {
          task: this.toTaskSummary(tasks?.attention || tasks?.active) ?? null,
        }),
      );
      if (wasResting) {
        wokenIds.push(emp.id);
        bubbles.push(
          this.emitWakeBubble(groupId, world, {
            prevRest: prevRest === "none" ? "sleep" : prevRest,
            source: "manual",
            toCoffee,
            reason: reason || undefined,
            now,
          }),
        );
      } else {
        alreadyAwakeIds.push(emp.id);
      }
    }

    if (intents.length > 0) {
      const town = await this.ensureTownState(groupId, now);
      const clock = computeTownClock(town.clockAnchorMs, now, town.dayCycleMs);
      this.engine.emit({
        type: "npc_intent",
        data: {
          groupId,
          townHour: clock.townHour,
          townDay: clock.townDay,
          dayPhase: clock.dayPhase,
          weather: town.weather,
          intents,
        },
      });
    }

    return {
      ok: true,
      wokenIds,
      alreadyAwakeIds,
      skippedManualSleepingIds,
      wakeOverrideUntil,
      intents,
      bubbles,
    };
  }

  /** Internal auto-wake triggered by group chat turn / narrator routing / @mention. */
  private async autoWakeEmployeeInGroup(
    groupId: string,
    employeeId: string,
    source: "group" | "board" | "task",
    now = this.now(),
  ): Promise<boolean> {
    const world = await this.ensureNpcWorld(groupId, employeeId, now);
    if (world.priority === "sleeping" || world.activity === "sleeping_mode") return false;
    const empHandle = await this.engine.employee.for(employeeId).catch(() => undefined);
    const empProfile = empHandle ? await empHandle.profile().catch(() => undefined) : undefined;
    if (empProfile?.sleeping) return false;
    const town = await this.ensureTownState(groupId, now);
    const clock = computeTownClock(town.clockAnchorMs, now, town.dayCycleMs);
    const prevRest = resolveRestState(world);
    const wasResting = isRestingWorld(world) || prevRest !== "none";
    const inRestWindow = scheduledRestForHour(clock.townHour) !== "none";
    if (!wasResting && !inRestWindow) return false;

    world.wakeOverrideUntil = Math.max(world.wakeOverrideUntil || 0, now + DEFAULT_WAKE_OVERRIDE_MS);
    if (!wasResting) {
      world.updatedAt = now;
      await this.saveNpcWorld(world);
      return false;
    }

    if (world.priority !== "task_attention" && world.priority !== "task_running") {
      world.zone = source === "group" ? "guild_board" : "workshop";
      world.activity = source === "group" ? "talking_to_player" : "work_desk";
      world.priority = source === "group" ? "talking_to_player" : "task_running";
      world.slotId = semanticSlotId(world.zone, world.activity, employeeId);
      world.lastMovedAt = now;
    }
    world.restState = "none";
    world.bedId = undefined;
    world.stateVersion += 1;
    world.updatedAt = now;
    await this.saveNpcWorld(world);

    this.engine.emit({
      type: "npc_intent",
      data: {
        groupId,
        townHour: clock.townHour,
        townDay: clock.townDay,
        dayPhase: clock.dayPhase,
        weather: town.weather,
        intents: [this.toIntentUpdate(world, now)],
      },
    });
    this.emitWakeBubble(groupId, world, {
      prevRest: prevRest === "none" ? "sleep" : prevRest,
      source,
      now,
    });
    return true;
  }

  /** Called from engine.ts when a group member starts a turn triggered by group message `seq`. */
  observeGroupMemberTurn(groupId: string, messageSeq: number | undefined, employeeId: string): void {
    if (!groupId || !employeeId) return;
    const now = this.now();
    this.groupTurnLocks.set(`${groupId}:${employeeId}`, now + 60_000);
    // Immediately auto-wake a sleeping/napping colleague whenever addressed or routed in group chat!
    void this.autoWakeEmployeeInGroup(groupId, employeeId, "group", now).catch(() => {});

    if (!messageSeq) return;
    const watchKey = `${groupId}:${messageSeq}`;
    const watch = this.pendingBoardWatches.get(watchKey);
    if (!watch) return;
    watch.pickedIds.add(employeeId);
    // Debounce 450ms to bundle multi-member narrator routing into a single board_reactions call
    if (watch.timer) clearTimeout(watch.timer);
    watch.timer = setTimeout(() => void this.flushBoardWatch(watchKey).catch(() => {}), 450);
    watch.timer.unref?.();
  }

  private async flushBoardWatch(watchKey: string): Promise<void> {
    const watch = this.pendingBoardWatches.get(watchKey);
    if (!watch) return;
    this.pendingBoardWatches.delete(watchKey);
    if (watch.timer) clearTimeout(watch.timer);

    const now = this.now();
    const group = await this.engine.groups.get(watch.groupId);
    if (!group) return;
    const town = await this.ensureTownState(watch.groupId, now);
    const people = await this.engine.groups.people(group);
    const empById = new Map(people.filter((p) => p.kind === "employee").map((e) => [e.id, e]));

    const pickedActors = [];
    for (const eid of watch.pickedIds) {
      const emp = empById.get(eid);
      if (!emp) continue;
      const world = await this.ensureNpcWorld(watch.groupId, eid, now);
      pickedActors.push(await buildDramaActorInfo(this.store, { employeeId: eid, name: emp.name, world, now }));
    }
    const bystanderActors = [];
    for (const eid of watch.bystanderIds) {
      if (watch.pickedIds.has(eid)) continue;
      const emp = empById.get(eid);
      if (!emp) continue;
      const world = await this.ensureNpcWorld(watch.groupId, eid, now);
      bystanderActors.push(await buildDramaActorInfo(this.store, { employeeId: eid, name: emp.name, world, now }));
    }

    if (!pickedActors.length && !bystanderActors.length) return;
    await this.drama.generateBoardReactions({
      groupId: watch.groupId,
      town,
      messageSeq: watch.messageSeq,
      promptText: watch.promptText,
      pickedActors,
      bystanderActors,
      paused: false,
      userId: watch.userId,
      onTokensUsed: (tokens) => this.recordDramaTokens(watch.groupId, tokens),
    });
  }

  // -------------------------------------------------------------------------
  // Disabled Features: Roundtable Topics & Side Quests (zero token waste)
  // -------------------------------------------------------------------------

  async startTavernTopic(
    viewer: Viewer,
    groupId: string,
    _input: { prompt?: string; participantIds?: string[]; random?: boolean },
  ): Promise<TavernTopic> {
    await this.engine.groups.mine(viewer, groupId);
    assert(viewer.role !== "viewer", "只读账号不能执行该操作");
    throw disabledFeatureError("茶水间话题圆桌功能已停用", "tavern_topic");
  }

  /** Safely returns empty list without crashing on any legacy SQLite rows. */
  async loadGroupSideQuests(_groupId: string): Promise<TownSideQuest[]> {
    return [];
  }

  async listSideQuests(viewer: Viewer, groupId: string): Promise<TownSideQuest[]> {
    await this.engine.groups.mine(viewer, groupId);
    return [];
  }

  async createSideQuest(
    viewer: Viewer,
    groupId: string,
    _input: { title?: string; premise?: string; zone?: unknown; assignedEmployeeIds?: string[]; templateIndex?: number },
  ): Promise<TownSideQuest> {
    await this.engine.groups.mine(viewer, groupId);
    assert(viewer.role !== "viewer", "只读账号不能执行该操作");
    throw disabledFeatureError("趣味支线功能已停用", "side_quest");
  }

  async chooseSideQuestOption(
    viewer: Viewer,
    groupId: string,
    _questId: string,
    _option: unknown,
  ): Promise<{ quest: TownSideQuest; trophy?: TownTrophy }> {
    await this.engine.groups.mine(viewer, groupId);
    assert(viewer.role !== "viewer", "只读账号不能执行该操作");
    throw disabledFeatureError("趣味支线功能已停用", "side_quest");
  }

  // -------------------------------------------------------------------------
  // Work-to-Town Trophies (`objects("town-trophies", "g:<groupId>")`)
  // -------------------------------------------------------------------------

  async loadTrophyShelf(groupId: string): Promise<TownTrophyShelf> {
    const raw = await this.store.object<TownTrophyShelf>(TOWN_TROPHIES_KIND, `g:${groupId}`);
    if (raw && raw.version === 1 && raw.groupId === groupId && Array.isArray(raw.trophies)) {
      return raw;
    }
    return { version: 1, groupId, trophies: [], updatedAt: this.now() };
  }

  async listTrophies(viewer: Viewer, groupId: string): Promise<TownTrophy[]> {
    await this.engine.groups.mine(viewer, groupId);
    return (await this.loadTrophyShelf(groupId)).trophies;
  }

  private async addTrophyInternal(
    groupId: string,
    input: {
      icon: TownTrophyIcon;
      title: string;
      subtitle: string;
      source: TownTrophy["source"];
      taskId?: string;
      sideQuestId?: string;
      employeeIds: string[];
      flavorTag?: string;
      now?: number;
    },
  ): Promise<TownTrophy> {
    const now = input.now ?? this.now();
    const trophy = await this.store.transaction(async () => {
      const shelf = await this.loadTrophyShelf(groupId);
      if (input.taskId) {
        const dup = shelf.trophies.find((t) => t.taskId === input.taskId);
        if (dup) return dup;
      }
      const created: TownTrophy = {
        id: newId("tr"),
        groupId,
        icon: input.icon,
        title: sanitizeTownText(input.title, 28) || "工作室纪念物",
        subtitle: sanitizeTownText(input.subtitle, 64) || "珍藏的团队协作回忆",
        source: input.source,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.sideQuestId ? { sideQuestId: input.sideQuestId } : {}),
        employeeIds: [...new Set(input.employeeIds)].slice(0, 6),
        ...(input.flavorTag ? { flavorTag: input.flavorTag } : {}),
        earnedAt: now,
        slotIndex: shelf.trophies.length % 8,
      };
      shelf.trophies = [...shelf.trophies, created].slice(-32);
      shelf.updatedAt = now;
      await this.store.save(TOWN_TROPHIES_KIND, `g:${groupId}`, shelf);
      return created;
    });
    this.engine.emit({ type: "town_trophy", data: { groupId, trophy } });
    return trophy;
  }

  async claimTrophy(
    viewer: Viewer,
    groupId: string,
    input: { taskId?: string; title?: string; subtitle?: string; icon?: unknown; employeeIds?: string[] },
  ): Promise<TownTrophy> {
    const now = this.now();
    const group = await this.engine.groups.mine(viewer, groupId);
    assert(viewer.role !== "viewer", "只读账号不能摆放纪念物");

    let icon: TownTrophyIcon = isTownTrophyIcon(input.icon) ? input.icon : "golden_scroll";
    let title = typeof input.title === "string" && input.title.trim() ? sanitizeTownText(input.title, 28) : "";
    let subtitle = typeof input.subtitle === "string" && input.subtitle.trim() ? sanitizeTownText(input.subtitle, 64) : "";
    let employeeIds: string[] = Array.isArray(input.employeeIds)
      ? input.employeeIds.filter((eid): eid is string => typeof eid === "string" && group.employees.some((m) => m.id === eid))
      : [];
    let flavorTag = "团队纪念";
    let taskId: string | undefined;

    if (typeof input.taskId === "string" && input.taskId.trim()) {
      const found = await this.store.employeeTask(input.taskId.trim());
      assert(found && group.employees.some((m) => m.id === found.employee), "找不到该工作群成员关联的真实任务");
      const task = found.task as Task;
      taskId = task.id;
      const durationMs = task.finishedAt && task.createdAt ? Math.max(0, task.finishedAt - task.createdAt) : 0;
      const flavor = extractSafeWorkFlavor({
        title: task.title,
        text: task.text,
        durationMs,
        hasPreview: Boolean(task.preview),
        hasFiles: Boolean(task.deliverableFiles?.length),
        finishedAt: task.finishedAt,
        status: task.status,
      });
      if (!isTownTrophyIcon(input.icon)) icon = flavor.icon;
      if (!title) title = flavor.trophyTitle;
      if (!subtitle) subtitle = sanitizeTownText(String(task.title || task.text || flavor.safeEvent), 54) || flavor.safeEvent;
      if (!employeeIds.includes(found.employee)) employeeIds.unshift(found.employee);
      flavorTag = flavor.flavorTag;
    }

    if (!title) title = TOWN_TROPHY_ICONS.includes(icon) ? "工作室纪念摆件" : "项目纪念册";
    if (!subtitle) subtitle = "记录团队并肩交付的珍贵时刻";

    const trophy = await this.addTrophyInternal(groupId, {
      icon,
      title,
      subtitle,
      source: taskId ? "real_task" : "world_event",
      taskId,
      employeeIds,
      flavorTag,
      now,
    });

    await Promise.all(
      employeeIds.map((eid) =>
        appendEpisodicEntry(
          this.store,
          eid,
          {
            groupId,
            kind: "task_milestone",
            zone: "trophy_shelf",
            summary: `把「${trophy.title}」摆上了荣誉架留念`,
          },
          { now },
        ),
      ),
    );
    return trophy;
  }

  // -------------------------------------------------------------------------
  // Chronicles & WeChat Moments (`朋友圈`) Feed API (Zero LLM tokens!)
  // -------------------------------------------------------------------------

  async getChronicles(
    viewer: Viewer,
    groupId: string,
    opts?: TownChroniclesOptions,
  ): Promise<TownChroniclesResponse> {
    const now = this.now();
    const group = await this.engine.groups.mine(viewer, groupId);
    const days = clampInt(opts?.days, DEFAULT_MOMENT_DAYS, 1, MAX_MOMENT_DAYS);
    const limit = clampInt(opts?.limit, DEFAULT_MOMENT_LIMIT, 1, MAX_MOMENT_LIMIT);
    const filterEmployeeId = typeof opts?.employeeId === "string" ? opts.employeeId.trim() : "";
    const cutoffMs = now - days * 86_400_000;
    const todayDayKey = beijingDayKey(now);

    const [people, groupTaskRows, chronicles, readMark, trophyShelf, rumorBoard] = await Promise.all([
      this.engine.groups.people(group),
      this.store.employeeGroupTasks(group.id),
      listChronicles(this.store, groupId, 16),
      this.store.object<{ issueId: string }>(TOWN_CHRONICLE_READ_KIND, `${viewer.id}:${groupId}`),
      this.loadTrophyShelf(groupId),
      loadRumorBoard(this.store, groupId, now),
    ]);

    const latestChronicle = chronicles[0] || null;
    let unread = !!latestChronicle && readMark?.issueId !== latestChronicle.id;
    if (opts?.markRead && latestChronicle) {
      await this.store.save(TOWN_CHRONICLE_READ_KIND, `${viewer.id}:${groupId}`, {
        issueId: latestChronicle.id,
        readAt: now,
      });
      unread = false;
    }

    const employees = people.filter((p) => p.kind === "employee");
    const empIds = employees.map((e) => e.id);
    const empMap = new Map(employees.map((e) => [e.id, e]));
    const rosterIndex = new Map(employees.map((e, i) => [e.id, i]));

    const [weathers, worldMap, episodicLists] = empIds.length
      ? await Promise.all([
          employeeMoodWeathers(this.store, employees, viewer.id, now).catch(() => new Map<string, MoodWeatherId>()),
          this.store.objectsByIds<NpcWorldState>(
            NPC_WORLD_STATE_KIND,
            empIds.map((eid) => `g:${groupId}:${eid}`),
          ),
          Promise.all(empIds.map((eid) => getEpisodicEntries(this.store, eid, { now, groupId, limit: 16 }))),
        ])
      : [new Map<string, MoodWeatherId>(), new Map<string, NpcWorldState>(), []];

    const moodFor = (employeeId: string, ts: number): string | undefined => {
      if (now - ts > 24 * 60 * 60_000) return undefined;
      const w = weathers.get(employeeId);
      return w ? MOMENT_MOOD_LABELS[w] : undefined;
    };

    const momentMap = new Map<string, TownMomentItem>();
    const addOrKeepMoment = (item: TownMomentItem) => {
      if (!momentMap.has(item.id)) momentMap.set(item.id, item);
    };

    // Per-employee accumulators for memberSummaries
    const taskCounts = new Map<
      string,
      {
        completedCount: number;
        runningCount: number;
        attentionCount: number;
        failedCount: number;
        latestActiveTs: number;
        latestActiveTitle?: string;
        latestAnyTs: number;
        latestAnyTitle?: string;
        doneTimestamps: number[];
      }
    >();
    const ensureCounts = (eid: string) => {
      let c = taskCounts.get(eid);
      if (!c) {
        c = {
          completedCount: 0,
          runningCount: 0,
          attentionCount: 0,
          failedCount: 0,
          latestActiveTs: -1,
          latestAnyTs: -1,
          doneTimestamps: [],
        };
        taskCounts.set(eid, c);
      }
      return c;
    };

    let completedToday = 0;
    let runningCount = 0;
    let attentionCount = 0;
    let totalTasks = 0;

    // 1) Real group tasks (task-first, strictly scoped to task.group?.groupId === group.id & current roster)
    for (const row of groupTaskRows) {
      const emp = empMap.get(row.employee);
      if (!emp) continue;
      let task: Task;
      try {
        task = JSON.parse(row.data) as Task;
      } catch {
        continue;
      }
      if (!task || typeof task.id !== "string" || !task.id) continue;
      if (task.group?.groupId !== group.id) continue;
      if (task.status === "deleted") continue;
      // Skip recurring schedule template shells (Option B in da5990d) — concrete executions live on child runs.
      if (task.schedule?.repeat && !task.scheduleTemplateId) continue;
      // Skip silent no-op completed child runs to avoid polling noise in the feed.
      if (task.scheduleTemplateId && task.silent === true && task.status === "done") continue;

      const meta = classifyMomentTaskStatus(task);
      const ts = resolveMomentTaskTimestamp(task, meta.kind, now);
      if (!meta.isOpen && ts < cutoffMs) continue;

      const dayKey = beijingDayKey(ts);
      const built = buildMomentTaskPayload(task, emp.id, meta);
      const mood = moodFor(emp.id, ts);

      addOrKeepMoment({
        id: `task:${emp.id}:${task.id}`,
        dayKey,
        ts,
        authorId: emp.id,
        authorName: emp.name,
        authorAvatar: emp.avatar || "",
        kind: meta.kind,
        tag: meta.tag,
        text: built.caption,
        location: meta.location,
        ...(mood ? { mood } : {}),
        zone: meta.zone,
        task: built.card,
      });

      totalTasks += 1;
      const c = ensureCounts(emp.id);
      if (meta.kind === "task_done") {
        c.completedCount += 1;
        c.doneTimestamps.push(ts);
        if (dayKey === todayDayKey) completedToday += 1;
      } else if (meta.kind === "task_running") {
        c.runningCount += 1;
        runningCount += 1;
      } else if (meta.kind === "task_attention") {
        c.attentionCount += 1;
        attentionCount += 1;
      } else if (meta.kind === "task_failed") {
        c.failedCount += 1;
      }

      if ((meta.kind === "task_attention" || meta.kind === "task_running") && ts >= c.latestActiveTs) {
        c.latestActiveTs = ts;
        c.latestActiveTitle = built.card.title;
      }
      if (ts >= c.latestAnyTs) {
        c.latestAnyTs = ts;
        c.latestAnyTitle = built.card.title;
      }
    }

    // 2) Trophies unlocked within lookback window
    const trophyTimestampsByEmp = new Map<string, number[]>();
    for (const tr of trophyShelf.trophies) {
      const ts = positiveTs(tr.earnedAt) || now;
      if (ts < cutoffMs) continue;
      const involved = (tr.employeeIds || [])
        .map((eid) => empMap.get(eid))
        .filter((e): e is NonNullable<typeof e> => Boolean(e));
      const lead = involved[0];
      const title = cleanMomentText(tr.title, 48) || "新荣誉";
      const subtitle = cleanMomentText(tr.subtitle, 96);
      const text = cleanMomentText(
        subtitle && subtitle !== title
          ? `把「${title}」摆上了荣誉架：${subtitle}`
          : `解锁了「${title}」，摆上荣誉架留念。`,
        140,
      );
      if (!text) continue;
      for (const p of involved) {
        const arr = trophyTimestampsByEmp.get(p.id) || [];
        arr.push(ts);
        trophyTimestampsByEmp.set(p.id, arr);
      }
      const participants: TownMomentParticipant[] | undefined =
        involved.length > 1
          ? involved.map((p) => ({ id: p.id, name: p.name, ...(p.avatar ? { avatar: p.avatar } : {}) }))
          : undefined;
      const likes = involved.length > 1 ? involved.slice(1).map((p) => p.name) : undefined;
      const mood = lead ? moodFor(lead.id, ts) : undefined;

      addOrKeepMoment({
        id: `trophy:${tr.id}`,
        dayKey: beijingDayKey(ts),
        ts,
        authorId: lead ? lead.id : "system",
        authorName: lead ? lead.name : "工作室动态",
        authorAvatar: lead ? lead.avatar || "" : "",
        kind: "trophy",
        tag: "解锁荣誉",
        text,
        location: TOWN_ZONE_LABELS.trophy_shelf,
        ...(mood ? { mood } : {}),
        zone: "trophy_shelf",
        ...(likes?.length ? { likes } : {}),
        ...(participants ? { participants } : {}),
      });
    }

    // 3) Group-scoped episodic memories & encounters (STRICT privacy + anti-spam curation!)
    const rumorById = new Map(rumorBoard.rumors.map((r) => [r.id, r]));
    type RawEncounterEntry = {
      emp: (typeof employees)[number];
      peers: Array<(typeof employees)[number]>;
      participantIds: string[];
      pairKey: string;
      ts: number;
      text: string;
      zone?: TownZoneId;
      location: string;
      rumorId?: string;
    };
    type RawMemoryEntry = {
      emp: (typeof employees)[number];
      entry: (typeof episodicLists)[number][number];
      ts: number;
      text: string;
      zone?: TownZoneId;
      location: string;
    };
    const rawEncountersByPair = new Map<string, RawEncounterEntry[]>();
    const rawMemories: RawMemoryEntry[] = [];

    for (let i = 0; i < employees.length; i++) {
      const emp = employees[i];
      const entries = episodicLists[i] || [];
      const empCounts = taskCounts.get(emp.id);
      const empTrophyTs = trophyTimestampsByEmp.get(emp.id) || [];

      for (const entry of entries) {
        // CRITICAL: getEpisodicEntries includes entries without groupId for private chat context;
        // for the shared group feed we MUST require exact groupId match AND exclude chat_note!
        if (entry.groupId !== groupId) continue;
        if (entry.kind === "chat_note") continue;
        if (entry.kind === "chronicle") continue;
        const ts = positiveTs(entry.at);
        if (!ts || ts < cutoffMs) continue;

        const zone: TownZoneId | undefined = entry.zone && isTownZoneId(entry.zone) ? entry.zone : undefined;
        const location = zone ? TOWN_ZONE_LABELS[zone] : "工作室";
        const rawText = cleanMomentText(entry.summary, 130);
        if (!rawText) continue;

        if (entry.kind === "task_milestone") {
          const nearTaskDone = empCounts?.doneTimestamps.some((t) => Math.abs(t - ts) <= 10 * 60_000);
          const nearTrophy = empTrophyTs.some((t) => Math.abs(t - ts) <= 10 * 60_000);
          if (nearTaskDone || nearTrophy) continue;
        }

        if (entry.kind === "encounter") {
          const text = dedupeEncounterZonePrefix(rawText, zone ? TOWN_ZONE_LABELS[zone] : undefined);
          const peers = (entry.peers || [])
            .filter((pid) => pid !== emp.id)
            .map((pid) => empMap.get(pid))
            .filter((p): p is NonNullable<typeof p> => Boolean(p));
          const participantIds = [emp.id, ...peers.map((p) => p.id)].sort();
          const pairKey = participantIds.join("+");
          const list = rawEncountersByPair.get(pairKey) || [];
          list.push({
            emp,
            peers,
            participantIds,
            pairKey,
            ts,
            text,
            zone,
            location,
            rumorId: entry.rumorId,
          });
          rawEncountersByPair.set(pairKey, list);
          continue;
        }

        rawMemories.push({ emp, entry, ts, text: rawText, zone, location });
      }
    }

    // 3a) Cluster mirrored pair perspectives (different authors within ENCOUNTER_MERGE_WINDOW_MS),
    // then rate-limit encounters newest-first so repetitive pair/member chatter never floods the feed.
    type EncounterCluster = {
      pairKey: string;
      participantIds: string[];
      firstTs: number;
      latestTs: number;
      entries: RawEncounterEntry[];
      authorIds: Set<string>;
    };
    const encounterClusters: EncounterCluster[] = [];
    for (const [pairKey, list] of rawEncountersByPair.entries()) {
      list.sort((a, b) => a.ts - b.ts || (rosterIndex.get(a.emp.id) ?? 0) - (rosterIndex.get(b.emp.id) ?? 0));
      for (const item of list) {
        const last = encounterClusters.at(-1);
        if (
          last &&
          last.pairKey === pairKey &&
          item.ts - last.firstTs <= ENCOUNTER_MERGE_WINDOW_MS &&
          !last.authorIds.has(item.emp.id)
        ) {
          last.entries.push(item);
          last.authorIds.add(item.emp.id);
          if (item.ts > last.latestTs) last.latestTs = item.ts;
        } else {
          encounterClusters.push({
            pairKey,
            participantIds: item.participantIds,
            firstTs: item.ts,
            latestTs: item.ts,
            entries: [item],
            authorIds: new Set([item.emp.id]),
          });
        }
      }
    }
    encounterClusters.sort((a, b) => b.latestTs - a.latestTs || a.pairKey.localeCompare(b.pairKey));

    const acceptedPairTs = new Map<string, number[]>();
    const acceptedEmpEncounterTs = new Map<string, number[]>();
    const acceptedEncounterRumorIds = new Set<string>();

    for (const cluster of encounterClusters) {
      const ts = cluster.latestTs;
      const pairPrev = acceptedPairTs.get(cluster.pairKey) || [];
      if (pairPrev.some((t) => Math.abs(t - ts) < ENCOUNTER_PAIR_COOLDOWN_MS)) continue;
      const empBlocked = cluster.participantIds.some((eid) => {
        const prev = acceptedEmpEncounterTs.get(eid) || [];
        return prev.length >= MAX_ENCOUNTERS_PER_EMP || prev.some((t) => Math.abs(t - ts) < ENCOUNTER_EMP_COOLDOWN_MS);
      });
      if (empBlocked) continue;

      const lead = cluster.entries[0];
      const participantMap = new Map<string, TownMomentParticipant>();
      participantMap.set(lead.emp.id, {
        id: lead.emp.id,
        name: lead.emp.name,
        ...(lead.emp.avatar ? { avatar: lead.emp.avatar } : {}),
      });
      for (const peer of lead.peers) {
        if (!participantMap.has(peer.id)) {
          participantMap.set(peer.id, {
            id: peer.id,
            name: peer.name,
            ...(peer.avatar ? { avatar: peer.avatar } : {}),
          });
        }
      }
      const likesSet = new Set<string>(lead.peers.map((p) => p.name));
      const comments: TownMomentComment[] = [];

      for (const other of cluster.entries.slice(1)) {
        if (!participantMap.has(other.emp.id)) {
          participantMap.set(other.emp.id, {
            id: other.emp.id,
            name: other.emp.name,
            ...(other.emp.avatar ? { avatar: other.emp.avatar } : {}),
          });
        }
        if (other.emp.id !== lead.emp.id) {
          likesSet.add(other.emp.name);
          if (
            comments.length < 2 &&
            !comments.some((c) => c.authorId === other.emp.id) &&
            !isRedundantEncounterComment(lead.text, other.text)
          ) {
            comments.push({
              authorId: other.emp.id,
              authorName: other.emp.name,
              text: other.text,
              ts: other.ts,
            });
          }
        }
      }

      const participants = participantMap.size > 1 ? [...participantMap.values()] : undefined;
      const likes = likesSet.size > 0 ? [...likesSet] : undefined;
      const mood = moodFor(lead.emp.id, ts);
      const dedupeId = `enc:${cluster.pairKey}:${Math.floor(cluster.firstTs / ENCOUNTER_MERGE_WINDOW_MS)}`;
      addOrKeepMoment({
        id: dedupeId,
        dayKey: beijingDayKey(ts),
        ts,
        authorId: lead.emp.id,
        authorName: lead.emp.name,
        authorAvatar: lead.emp.avatar || "",
        kind: "encounter",
        tag: "同事互动",
        text: lead.text,
        location: lead.location,
        ...(mood ? { mood } : {}),
        ...(lead.zone ? { zone: lead.zone } : {}),
        ...(likes?.length ? { likes } : {}),
        ...(comments.length ? { comments } : {}),
        ...(participants ? { participants } : {}),
      });

      pairPrev.push(ts);
      acceptedPairTs.set(cluster.pairKey, pairPrev);
      for (const eid of cluster.participantIds) {
        const list = acceptedEmpEncounterTs.get(eid) || [];
        list.push(ts);
        acceptedEmpEncounterTs.set(eid, list);
      }
      for (const item of cluster.entries) {
        if (item.rumorId) acceptedEncounterRumorIds.add(item.rumorId);
      }
    }

    // 3b) Curate remaining group episodic entries newest-first with strict anti-spam spacing for ambient chatter.
    rawMemories.sort((a, b) => b.ts - a.ts || a.entry.id.localeCompare(b.entry.id));
    const acceptedBoardReactionTs = new Map<string, number[]>();
    const acceptedAmbientTs = new Map<string, number[]>();
    const acceptedAmbientDays = new Map<string, Set<string>>();

    for (const { emp, entry, ts, text, zone, location } of rawMemories) {
      const dayKey = beijingDayKey(ts);
      if (entry.kind === "board_reaction") {
        const prev = acceptedBoardReactionTs.get(emp.id) || [];
        if (prev.some((t) => Math.abs(t - ts) < BOARD_REACTION_COOLDOWN_MS)) continue;
        prev.push(ts);
        acceptedBoardReactionTs.set(emp.id, prev);
      } else if (entry.kind !== "world_event" && entry.kind !== "task_milestone") {
        // Casual ambient chatter (`activity` / `rumor_heard` / etc.): strictly capped & spaced.
        if (entry.kind === "rumor_heard" && entry.rumorId && acceptedEncounterRumorIds.has(entry.rumorId)) {
          continue;
        }
        const prevAmbient = acceptedAmbientTs.get(emp.id) || [];
        const prevDays = acceptedAmbientDays.get(emp.id) || new Set<string>();
        const prevEncounters = acceptedEmpEncounterTs.get(emp.id) || [];
        if (prevAmbient.length >= MAX_AMBIENT_PER_EMP_TOTAL) continue;
        if (prevDays.has(dayKey)) continue;
        if (prevAmbient.some((t) => Math.abs(t - ts) < AMBIENT_MOMENT_COOLDOWN_MS)) continue;
        if (prevEncounters.some((t) => Math.abs(t - ts) < CHATTER_MIX_COOLDOWN_MS)) continue;
        prevAmbient.push(ts);
        acceptedAmbientTs.set(emp.id, prevAmbient);
        prevDays.add(dayKey);
        acceptedAmbientDays.set(emp.id, prevDays);
      }

      const tag =
        entry.kind === "world_event"
          ? "工作室动态"
          : entry.kind === "board_reaction"
            ? "看板回应"
            : "办公动态";
      const comments: TownMomentComment[] = [];
      if (entry.rumorId) {
        const rumor = rumorById.get(entry.rumorId);
        if (rumor) {
          const hops = Object.values(rumor.holders || {})
            .filter((h) => h.employeeId !== emp.id && h.hop > 0 && empMap.has(h.employeeId))
            .sort((a, b) => a.heardAt - b.heardAt);
          for (const h of hops) {
            const peer = empMap.get(h.employeeId)!;
            const hopText = cleanMomentText(h.versionText, 88);
            if (hopText && normalizeForCompare(hopText) !== normalizeForCompare(text)) {
              comments.push({ authorId: peer.id, authorName: peer.name, text: hopText, ts: h.heardAt });
              if (comments.length >= 2) break;
            }
          }
        }
      }
      const mood = moodFor(emp.id, ts);
      addOrKeepMoment({
        id: `mem:${emp.id}:${entry.id}`,
        dayKey,
        ts,
        authorId: emp.id,
        authorName: emp.name,
        authorAvatar: emp.avatar || "",
        kind: "memory",
        tag,
        text,
        location,
        ...(mood ? { mood } : {}),
        ...(zone ? { zone } : {}),
        ...(comments.length ? { comments } : {}),
      });
    }

    // 4) At most 1 latest chronicle issue as a compact group digest card ONLY when recent (within 24h & lookback window)
    const digestCutoffMs = Math.max(cutoffMs, now - DIGEST_RECENT_WINDOW_MS);
    let digestsAdded = 0;
    for (const ch of chronicles) {
      if (digestsAdded >= 1) break;
      const ts = positiveTs(ch.createdAt);
      if (!ts || ts < digestCutoffMs) continue;
      const headlines = (ch.items || [])
        .map((it) => cleanMomentText(it.headline, 44))
        .filter(Boolean)
        .slice(0, 3);
      const digestTitle = cleanMomentText(ch.title, 44);
      const digestSubtitle = cleanMomentText(ch.subtitle, 100);
      const text = cleanMomentText(
        headlines.length
          ? `${digestTitle ? `${digestTitle}：` : ""}${headlines.join(" · ")}`
          : digestSubtitle || digestTitle,
        140,
      );
      if (!text) continue;

      const participantMap = new Map<string, TownMomentParticipant>();
      const comments: TownMomentComment[] = [];
      for (const it of (ch.items || []).slice(0, 3)) {
        const involvedLive = (it.involvedEmployeeIds || [])
          .map((eid) => empMap.get(eid))
          .filter((e): e is NonNullable<typeof e> => Boolean(e));
        for (const p of involvedLive) {
          if (participantMap.size < 6 && !participantMap.has(p.id)) {
            participantMap.set(p.id, { id: p.id, name: p.name, ...(p.avatar ? { avatar: p.avatar } : {}) });
          }
        }
        const body = cleanMomentText(it.body || it.headline, 84);
        if (body) {
          const lead = involvedLive[0];
          comments.push({
            ...(lead ? { authorId: lead.id } : {}),
            authorName: lead ? lead.name : "简报摘录",
            text: body,
            ts,
          });
        }
      }
      const participants = participantMap.size ? [...participantMap.values()] : undefined;

      addOrKeepMoment({
        id: `digest:${ch.id}`,
        dayKey: beijingDayKey(ts),
        ts,
        authorId: "system",
        authorName: "工作室简报",
        authorAvatar: "",
        kind: "digest",
        tag: "每日速览",
        text,
        location: "工作室",
        ...(comments.length ? { comments } : {}),
        ...(participants ? { participants } : {}),
      });
      digestsAdded += 1;
    }

    const allMoments = [...momentMap.values()].sort((a, b) => b.ts - a.ts || a.id.localeCompare(b.id));

    // Per-member summary counts across allMoments (always full roster for top avatar filter strip)
    const memberMomentCount = new Map<string, number>();
    for (const m of allMoments) {
      const seen = new Set<string>();
      if (empMap.has(m.authorId)) seen.add(m.authorId);
      if (m.task?.employeeId && empMap.has(m.task.employeeId)) seen.add(m.task.employeeId);
      for (const p of m.participants || []) {
        if (empMap.has(p.id)) seen.add(p.id);
      }
      for (const eid of seen) {
        memberMomentCount.set(eid, (memberMomentCount.get(eid) || 0) + 1);
      }
    }

    const memberSummaries: TownMomentMemberSummary[] = employees
      .map((emp) => {
        const c = taskCounts.get(emp.id);
        const world = worldMap.get(`g:${groupId}:${emp.id}`);
        const latestTaskTitle = c?.latestActiveTitle || c?.latestAnyTitle;
        const latestActivity = emp.sleeping
          ? (world?.zone === "bedroom" || world?.bedId ? "正在卧室安睡中" : "正在安睡中")
          : world?.activity
            ? NPC_ACTIVITY_LABELS[world.activity]
            : undefined;
        const restState: NpcRestState = emp.sleeping ? "sleep" : (world?.restState ?? "none");
        return {
          employeeId: emp.id,
          name: emp.name,
          avatar: emp.avatar || "",
          completedCount: c?.completedCount || 0,
          runningCount: c?.runningCount || 0,
          attentionCount: c?.attentionCount || 0,
          failedCount: c?.failedCount || 0,
          momentCount: memberMomentCount.get(emp.id) || 0,
          ...(latestTaskTitle ? { latestTaskTitle } : {}),
          ...(latestActivity ? { latestActivity } : {}),
          restState,
          sleeping: Boolean(emp.sleeping),
        };
      })
      .sort((a, b) => {
        const rank = (s: TownMomentMemberSummary) =>
          s.attentionCount > 0 ? 3 : s.runningCount > 0 ? 2 : s.momentCount > 0 ? 1 : 0;
        return (
          rank(b) - rank(a) ||
          b.completedCount - a.completedCount ||
          b.momentCount - a.momentCount ||
          (rosterIndex.get(a.employeeId) ?? 0) - (rosterIndex.get(b.employeeId) ?? 0)
        );
      });

    const filteredMoments = filterEmployeeId
      ? allMoments.filter(
          (m) =>
            m.authorId === filterEmployeeId ||
            m.task?.employeeId === filterEmployeeId ||
            m.participants?.some((p) => p.id === filterEmployeeId),
        )
      : allMoments;

    const moments = filteredMoments.slice(0, limit);

    return {
      chronicles,
      unread,
      moments,
      memberSummaries,
      stats: {
        completedToday,
        runningCount,
        attentionCount,
        totalTasks,
        totalMoments: allMoments.length,
        dayKey: todayDayKey,
      },
    };
  }

  // -------------------------------------------------------------------------
  // Zero-Number Co-op Journal & NPC Dossier (`GET /npcs/:empId/dossier`)
  // -------------------------------------------------------------------------

  async getNpcDossier(viewer: Viewer, groupId: string, employeeId: string): Promise<TownNpcDossier> {
    const now = this.now();
    const group = await this.engine.groups.mine(viewer, groupId);
    const people = await this.engine.groups.people(group);
    const target = people.find((p) => p.kind === "employee" && p.id === employeeId);
    assert(target, "这位同事不在当前工作群中");

    const peerMap = new Map(people.filter((p) => p.kind === "employee").map((e) => [e.id, e]));
    const [soul, userBond, world, groupBonds, episodic, trophyShelf, empState] = await Promise.all([
      ensureSoul(this.store, employeeId, now),
      this.store.object<EmployeeBond>(BOND_KIND, bondStorageId(employeeId, peerKeyForUser(viewer.id))),
      this.ensureNpcWorld(groupId, employeeId, now),
      listGroupNpcBonds(this.store, groupId),
      getEpisodicEntries(this.store, employeeId, { now, groupId, limit: 10 }),
      this.loadTrophyShelf(groupId),
      this.engine.employee
        .for(employeeId)
        .then((e) => e.state({ runs: false }))
        .catch(() => undefined),
    ]);
    const sleepMeta = this.extractSleepMeta(empState);
    const life = await ensureNpcLifeState(this.store, employeeId, {
      now,
      personality: soul.personality,
      traits: soul.traits,
    });

    const mood = resolveEffectiveMood(soul, userBond?.version === 1 ? userBond : undefined, now);
    const stage: RelationshipStage = userBond?.version === 1 ? userBond.stage : target.ownerId === viewer.id ? "acquaintance" : "stranger";

    // Build zero-number event-driven 《共事手记》!
    const coopJournal: CoopJournalEntry[] = [];
    if (userBond?.firstMetAt) {
      coopJournal.push({
        id: "first_met",
        title: "初入工作室",
        detail: `${target.name}正式加入团队，在开放工位安顿好了自己的第一台显示器。`,
        at: userBond.firstMetAt,
      });
    }
    if ((userBond?.tasksDone || 0) >= 1) {
      const doneMilestone =
        (userBond?.tasksDone || 0) >= 10
          ? "默契拉满的核心老搭档，多次一起稳稳收尾重磅项目。"
          : (userBond?.tasksDone || 0) >= 3
            ? "已经并肩完成好几项关键需求，配合节奏越来越顺手。"
            : "一起漂亮交付了最初的团队任务，默契悄然发芽。";
      coopJournal.push({
        id: "tasks_milestone",
        title: "并肩交付印记",
        detail: doneMilestone,
        at: userBond?.lastInteractAt,
      });
    }
    if ((userBond?.streakDays || 0) >= 3) {
      coopJournal.push({
        id: "streak_milestone",
        title: "连日并肩",
        detail: "这几天总在工作室和茶水间打照面，早已成了最熟悉的搭档。",
        at: userBond?.lastInteractAt,
      });
    }
    const npcTrophies = trophyShelf.trophies.filter((t) => t.employeeIds.includes(employeeId));
    for (const tr of npcTrophies.slice(-3).reverse()) {
      coopJournal.push({
        id: `trophy_${tr.id}`,
        title: `荣誉留念 · ${tr.title}`,
        detail: tr.subtitle,
        at: tr.earnedAt,
      });
    }

    // Asymmetric NPC↔NPC relations (ZERO raw affinity numbers!)
    const npcRelations: NpcRelationDossierItem[] = [];
    for (const bond of groupBonds) {
      if (!bond.pair.includes(employeeId)) continue;
      const peerId = bond.pair[0] === employeeId ? bond.pair[1] : bond.pair[0];
      const peer = peerMap.get(peerId);
      if (!peer) continue;
      npcRelations.push({
        peerId,
        peerName: peer.name,
        peerAvatar: peer.avatar,
        tag: bond.tag,
        myImpression: bond.views[employeeId]?.impression || `常在工作室碰面的${peer.name}`,
        theirImpression: bond.views[peerId]?.impression || "熟识的同组搭档",
        sharedMoments: bond.sharedHistory.slice(-3).map((h) => h.summary),
      });
    }

    return {
      groupId,
      employeeId,
      name: target.name,
      avatar: target.avatar,
      mine: target.ownerId === viewer.id,
      sleeping: Boolean(target.sleeping),
      ...(sleepMeta.sleepSource ? { sleepSource: sleepMeta.sleepSource } : {}),
      ...(sleepMeta.sleepSchedule ? { sleepSchedule: sleepMeta.sleepSchedule } : {}),
      ...(sleepMeta.sleepWakeUntil ? { sleepWakeUntil: sleepMeta.sleepWakeUntil } : {}),
      moodWeather: moodToWeather(mood.id),
      moodLabel: MOOD_FRIENDLY_LABELS[mood.id] || "状态平稳",
      zone: world.zone,
      zoneLabel: TOWN_ZONE_LABELS[world.zone],
      slotId: world.slotId,
      activity: world.activity,
      activityLabel: target.sleeping
        ? (world.zone === "bedroom" || world.bedId ? "正在卧室安睡中" : "正在安睡中")
        : NPC_ACTIVITY_LABELS[world.activity],
      restState: target.sleeping ? "sleep" : resolveRestState(world),
      ...(world.bedId ? { bedId: world.bedId } : {}),
      ...(isWakeOverrideActive(world, now) && !target.sleeping ? { wakeOverrideUntil: world.wakeOverrideUntil } : {}),
      relationshipTitle: STAGE_TITLES[stage] || "同组伙伴",
      coopJournal,
      npcRelations,
      episodicHighlights: episodic.map((e) => ({
        id: e.id,
        kind: e.kind,
        summary: e.summary,
        ...(e.zone ? { zone: e.zone } : {}),
        at: e.at,
      })),
      trophies: npcTrophies,
      lifeBeat: life.currentBeat,
      lifeArcTitle: life.arcTitle,
    };
  }

  // -------------------------------------------------------------------------
  // Real-World Event Bridges (Tasks, Private Chat, Upstream Outages)
  // -------------------------------------------------------------------------

  /** Called when private 1v1 chat begins so NPC stops & faces player and NEVER walks off. */
  async observePrivateChatStart(employeeId: string, now = this.now()): Promise<void> {
    if (!employeeId) return;
    this.talkingLocks.set(employeeId, now + 90_000);
    const rows = (await this.store.all(
      "SELECT id, data FROM objects WHERE kind=? AND id LIKE ?",
      NPC_WORLD_STATE_KIND,
      `g:%:${employeeId}`,
    )) as Array<{ id: string; data: string }>;
    for (const row of rows) {
      let world: NpcWorldState;
      try { world = JSON.parse(row.data); } catch { continue; }
      if (!world || world.employeeId !== employeeId) continue;
      if (world.priority === "sleeping" || world.priority === "task_attention" || world.priority === "task_running") continue;
      const town = await this.ensureTownState(world.groupId, now);
      const clock = computeTownClock(town.clockAnchorMs, now, town.dayCycleMs);
      const prevRest = resolveRestState(world);
      const wasResting = isRestingWorld(world) || prevRest !== "none";
      if (wasResting || scheduledRestForHour(clock.townHour) !== "none") {
        world.wakeOverrideUntil = Math.max(world.wakeOverrideUntil || 0, now + DEFAULT_WAKE_OVERRIDE_MS);
      }
      if (world.zone === "bedroom") {
        world.zone = "plaza";
        world.slotId = semanticSlotId("plaza", "stroll", employeeId);
        world.lastMovedAt = now;
      }
      world.restState = "none";
      world.bedId = undefined;
      world.activity = "talking_to_player";
      world.priority = "talking_to_player";
      world.stateVersion += 1;
      world.updatedAt = now;
      await this.saveNpcWorld(world);
      this.engine.emit({
        type: "npc_intent",
        data: {
          groupId: world.groupId,
          townHour: clock.townHour,
          townDay: clock.townDay,
          dayPhase: clock.dayPhase,
          weather: town.weather,
          intents: [this.toIntentUpdate(world, now)],
        },
      });
      if (wasResting) {
        this.emitWakeBubble(world.groupId, world, {
          prevRest: prevRest === "none" ? "sleep" : prevRest,
          source: "chat",
          now,
        });
      }
    }
  }

  /** Called when private 1v1 chat turn ends: runs 0-token Chat→World intent detector & writes safe episodic note. */
  async observePrivateChatEnd(employeeId: string, userText: string, now = this.now()): Promise<void> {
    if (!employeeId) return;
    this.talkingLocks.delete(employeeId);
    const intent = detectChatWorldIntent(userText);
    const wantsBackToBed =
      typeof userText === "string" &&
      userText.trim().length > 0 &&
      userText.trim().length <= 240 &&
      !isSeriousWorkMessage(userText) &&
      BACK_TO_BED_RE.test(userText);
    const rows = (await this.store.all(
      "SELECT id, data FROM objects WHERE kind=? AND id LIKE ?",
      NPC_WORLD_STATE_KIND,
      `g:%:${employeeId}`,
    )) as Array<{ id: string; data: string }>;

    let latestGroupId: string | undefined;
    let latestZone: TownZoneId | undefined;
    for (const row of rows) {
      let world: NpcWorldState;
      try { world = JSON.parse(row.data); } catch { continue; }
      if (!world || world.employeeId !== employeeId) continue;
      latestGroupId = world.groupId;
      latestZone = world.zone;
      const canApplyChatMove = !HARD_PREEMPTED_PRIORITIES.has(world.priority) || world.priority === "talking_to_player";
      if (wantsBackToBed && canApplyChatMove) {
        const town = await this.ensureTownState(world.groupId, now);
        const clock = computeTownClock(town.clockAnchorMs, now, town.dayCycleMs);
        const sched = scheduledRestForHour(clock.townHour);
        const restAct: NpcActivity = sched === "sleep" ? "sleep" : "nap";
        world.wakeOverrideUntil = undefined;
        world.zone = "bedroom";
        world.activity = restAct;
        world.priority = sched !== "none" ? "scheduled_rest" : "autonomous";
        world.restState = restAct;
        world.chatIntent =
          sched === "none"
            ? { zone: "bedroom", activity: restAct, until: now + 15 * 60_000, reason: "去卧室小憩一会儿" }
            : undefined;
        world.slotId = semanticSlotId("bedroom", restAct, employeeId);
        world.stateVersion += 1;
        world.lastMovedAt = now;
        world.updatedAt = now;
        const grp = await this.engine.groups.get(world.groupId);
        if (grp) {
          const peerWorlds = await Promise.all(
            grp.employees.map(async (m) => ({
              employeeId: m.id,
              sleeping: false,
              world: m.id === employeeId ? world : await this.ensureNpcWorld(world.groupId, m.id, now),
            })),
          );
          assignRestSlots(peerWorlds, { now });
        }
        await this.saveNpcWorld(world);
        latestZone = world.zone;
        this.engine.emit({
          type: "npc_intent",
          data: {
            groupId: world.groupId,
            townHour: clock.townHour,
            townDay: clock.townDay,
            dayPhase: clock.dayPhase,
            weather: town.weather,
            intents: [this.toIntentUpdate(world, now)],
          },
        });
      } else if (intent && canApplyChatMove) {
        const targetZone: TownZoneId = intent.activity === "nap" ? "bedroom" : intent.zone;
        world.chatIntent = {
          zone: targetZone,
          activity: intent.activity,
          until: now + intent.durationMs,
          reason: intent.reason,
        };
        if (intent.activity === "nap") world.wakeOverrideUntil = undefined;
        world.zone = targetZone;
        world.activity = intent.activity;
        world.priority = "autonomous";
        world.restState = resolveRestState(world);
        if (targetZone !== "bedroom") world.bedId = undefined;
        world.slotId = semanticSlotId(targetZone, intent.activity, employeeId);
        world.stateVersion += 1;
        world.lastMovedAt = now;
        world.updatedAt = now;
        await this.saveNpcWorld(world);
        latestZone = targetZone;

        const town = await this.ensureTownState(world.groupId, now);
        const clock = computeTownClock(town.clockAnchorMs, now, town.dayCycleMs);
        this.engine.emit({
          type: "npc_intent",
          data: {
            groupId: world.groupId,
            townHour: clock.townHour,
            townDay: clock.townDay,
            dayPhase: clock.dayPhase,
            weather: town.weather,
            intents: [this.toIntentUpdate(world, now)],
          },
        });
      } else if (world.priority === "talking_to_player") {
        world.priority = "autonomous";
        world.activity = "idle";
        world.restState = "none";
        world.bedId = undefined;
        world.stateVersion += 1;
        world.updatedAt = now;
        await this.saveNpcWorld(world);
      }
    }

    await recordPrivateChatEpisodic(this.store, {
      employeeId,
      groupId: latestGroupId,
      zone: latestZone,
      userText,
      intent,
      now,
    });
  }

  /** Observes `employee_changed` transitions (task start, waiting/approval alert, task done fireworks & rumor seed, sleep). */
  async observeEmployeeChanged(employeeId: string, now = this.now()): Promise<void> {
    if (this.closed || !employeeId) return;
    const emp = await this.engine.employee.for(employeeId).catch(() => undefined);
    if (!emp || emp.deleting || emp.deleted) return;
    const state = await emp.state({ runs: false }).catch(() => undefined);
    if (!state) return;

    const groups = (await this.engine.groups.all()).filter((g) => g.employees.some((m) => m.id === employeeId));
    if (!groups.length) return;

    // Detect newly completed real tasks to seed safe redacted rumors & trigger Harvest Fireworks at 3 completions!
    const newlyDone: Task[] = [];
    for (const task of state.tasks || []) {
      const prev = this.observedTaskStatus.get(task.id);
      this.observedTaskStatus.set(task.id, task.status);
      if (prev && prev !== "done" && task.status === "done") {
        newlyDone.push(task);
      }
    }
    if (this.observedTaskStatus.size > 500) {
      const keep = [...this.observedTaskStatus.entries()].slice(-250);
      this.observedTaskStatus = new Map(keep);
    }

    const hasAttentionTask = (state.tasks || []).some(isTaskAttention);
    const activeTask = (state.tasks || []).find(isTaskActiveOrPending);
    const attentionTask = (state.tasks || []).find(isTaskAttention);

    for (const group of groups) {
      const town = await this.ensureTownState(group.id, now);
      const clock = computeTownClock(town.clockAnchorMs, now, town.dayCycleMs);
      let completedInGroup = false;
      for (const doneTask of newlyDone) {
        if (doneTask.group?.groupId && doneTask.group.groupId !== group.id) continue;
        completedInGroup = true;
        this.cheerLocks.set(employeeId, now + 12_000);
        const flavor = extractSafeWorkFlavor({
          title: doneTask.title,
          text: doneTask.text,
          durationMs: doneTask.finishedAt && doneTask.createdAt ? doneTask.finishedAt - doneTask.createdAt : 0,
          hasPreview: Boolean(doneTask.preview),
          hasFiles: Boolean(doneTask.deliverableFiles?.length),
          finishedAt: doneTask.finishedAt,
          status: "done",
        });

        await seedTownRumor(this.store, {
          groupId: group.id,
          truthSeed: `${state.name}${flavor.safeEvent}`,
          flavorTag: flavor.flavorTag,
          subjectEmployeeId: employeeId,
          now,
        });
        await appendEpisodicEntry(
          this.store,
          employeeId,
          {
            groupId: group.id,
            kind: "task_milestone",
            zone: "plaza",
            summary: flavor.safeEvent,
          },
          { now },
        );

        // Track rolling 2h completions: 3 consecutive deliveries trigger Harvest Fireworks!
        const twoHoursAgo = now - 2 * 60 * 60_000;
        town.recentCompletions = [...(town.recentCompletions || []).filter((t) => t >= twoHoursAgo), now];
        if (town.recentCompletions.length >= 3 && town.activeEvent?.kind !== "harvest_fireworks") {
          town.recentCompletions = [];
          await this.triggerWorldEvent(group.id, "harvest_fireworks", now);
        } else {
          await this.store.save(TOWN_STATE_KIND, `g:${group.id}`, town);
        }
      }

      // Grant a 30-min post-task wake grace period when finishing a task during a scheduled rest window
      if (completedInGroup && !state.sleeping && scheduledRestForHour(clock.townHour) !== "none") {
        const world = await this.ensureNpcWorld(group.id, employeeId, now);
        world.wakeOverrideUntil = Math.max(world.wakeOverrideUntil || 0, now + TASK_DONE_WAKE_GRACE_MS);
        world.updatedAt = now;
        await this.saveNpcWorld(world);
      }

      // Immediately refresh this group's live intent if anyone is watching;
      // even when paused, immediately emit `npc_intent` when `sleeping` flips (walk straight to/from bed!)
      // and clear bed & wake persisted state when an active/attention task starts!
      const empSleepMeta = this.extractSleepMeta(state);
      if (!this.isGroupPaused(group.id, now)) {
        await this.tickGroup(group.id, now).catch(() => {});
      } else {
        const world = await this.ensureNpcWorld(group.id, employeeId, now);
        const targetSleeping = Boolean(state.sleeping);
        const needsSleepSync =
          targetSleeping !== (world.priority === "sleeping") ||
          (targetSleeping && (world.activity !== "sleep" || world.restState !== "sleep"));

        if (needsSleepSync) {
          const people = await this.engine.groups.people(group);
          const groupEmps = people.filter((p) => p.kind === "employee");
          const peerEntries = await Promise.all(
            groupEmps.map(async (member) => ({
              employeeId: member.id,
              sleeping: member.id === employeeId ? targetSleeping : Boolean(member.sleeping),
              world: member.id === employeeId ? world : await this.ensureNpcWorld(group.id, member.id, now),
            })),
          );
          if (targetSleeping) {
            world.priority = "sleeping";
            world.activity = "sleep";
            world.restState = "sleep";
            world.zone = "bedroom";
            world.slotId = world.bedId ? `bedroom_${world.bedId}` : semanticSlotId("bedroom", "sleep", employeeId);
            world.companionId = undefined;
            world.wakeOverrideUntil = undefined;
            world.stateVersion += 1;
            world.lastMovedAt = now;
            world.updatedAt = now;
          } else {
            const task = attentionTask || activeTask;
            if (attentionTask) {
              world.priority = "task_attention";
              world.zone = "plaza";
              world.activity = "alert_help";
              world.activeTaskId = attentionTask.id;
              world.activeTaskStatus = attentionTask.status;
            } else if (activeTask) {
              const isExpedition = /browser|网页|抓取|巡检|站点/i.test(activeTask.text || "");
              world.priority = "task_running";
              world.zone = isExpedition ? "gate" : "workshop";
              world.activity = "work_desk";
              world.activeTaskId = activeTask.id;
              world.activeTaskStatus = activeTask.status;
            } else {
              const [soul, trophies] = await Promise.all([
                ensureSoul(this.store, employeeId, now),
                this.loadTrophyShelf(group.id),
              ]);
              const mood = resolveEffectiveMood(soul, undefined, now);
              const picked = selectAutonomousIntent({
                employeeId,
                soul,
                mood: mood.id,
                moodValence: mood.valence,
                moodArousal: mood.arousal,
                needs: world.needs,
                townHour: clock.townHour,
                weather: town.weather,
                activeEvent: town.activeEvent,
                hasTrophies: trophies.trophies.length > 0,
                viewerOnline: false,
                wakeOverrideActive: true,
                now,
              });
              world.priority = "autonomous";
              world.zone = picked.zone;
              world.activity = picked.activity;
              world.slotId = picked.slotId;
              world.activeTaskId = undefined;
              world.activeTaskStatus = undefined;
            }
            if (!world.slotId || !slotBelongsToZone(world.slotId, world.zone)) {
              world.slotId = semanticSlotId(world.zone, world.activity, employeeId);
            }
            world.companionId = undefined;
            world.restState = "none";
            world.bedId = undefined;
            const hasSleepWake =
              typeof empSleepMeta.sleepWakeUntil === "number" && empSleepMeta.sleepWakeUntil > now;
            if (scheduledRestForHour(clock.townHour) !== "none" || hasSleepWake) {
              world.wakeOverrideUntil = Math.max(
                world.wakeOverrideUntil || 0,
                hasSleepWake ? empSleepMeta.sleepWakeUntil! : now + DEFAULT_WAKE_OVERRIDE_MS,
              );
            }
            if (task) {
              world.activeTaskId = task.id;
              world.activeTaskStatus = task.status;
            }
            world.stateVersion += 1;
            world.lastMovedAt = now;
            world.updatedAt = now;
          }

          const bedChangedIds = new Set(assignRestSlots(peerEntries, { now }));
          const changedPeers = peerEntries.filter(
            (entry) => entry.employeeId === employeeId || bedChangedIds.has(entry.employeeId),
          );
          await Promise.all(changedPeers.map((entry) => this.saveNpcWorld(entry.world)));
          const activeOrAttnTask = attentionTask || activeTask;
          this.engine.emit({
            type: "npc_intent",
            data: {
              groupId: group.id,
              townHour: clock.townHour,
              townDay: clock.townDay,
              dayPhase: clock.dayPhase,
              weather: town.weather,
              intents: changedPeers.map((entry) =>
                this.toIntentUpdate(entry.world, now, {
                  sleeping: entry.sleeping,
                  ...(entry.employeeId === employeeId
                    ? { task: this.toTaskSummary(activeOrAttnTask) ?? null }
                    : {}),
                }),
              ),
            },
          });
        } else if (!targetSleeping && (hasAttentionTask || activeTask)) {
          if (isRestingWorld(world) || world.bedId) {
            const prevRest = resolveRestState(world);
            const task = attentionTask || activeTask!;
            if (attentionTask) {
              world.priority = "task_attention";
              world.zone = "plaza";
              world.activity = "alert_help";
            } else {
              const isExpedition = /browser|网页|抓取|巡检|站点/i.test(task.text || "");
              world.priority = "task_running";
              world.zone = isExpedition ? "gate" : "workshop";
              world.activity = "work_desk";
            }
            world.slotId = semanticSlotId(world.zone, world.activity, employeeId);
            world.restState = "none";
            world.bedId = undefined;
            world.wakeOverrideUntil = Math.max(world.wakeOverrideUntil || 0, now + DEFAULT_WAKE_OVERRIDE_MS);
            world.activeTaskId = task.id;
            world.activeTaskStatus = task.status;
            world.stateVersion += 1;
            world.lastMovedAt = now;
            world.updatedAt = now;
            await this.saveNpcWorld(world);
            this.engine.emit({
              type: "npc_intent",
              data: {
                groupId: group.id,
                townHour: clock.townHour,
                townDay: clock.townDay,
                dayPhase: clock.dayPhase,
                weather: town.weather,
                intents: [this.toIntentUpdate(world, now, { sleeping: false, task: this.toTaskSummary(task) ?? null })],
              },
            });
            this.emitWakeBubble(group.id, world, {
              prevRest: prevRest === "none" ? "sleep" : prevRest,
              source: "task",
              now,
            });
          }
        }
      }
    }
  }

  /** Translates upstream API outage / 429 / 5xx bursts into 「信号迷雾波动」 (`mist_outage` → `storm_fog`). */
  async observeUpstreamError(error: any, now = this.now()): Promise<boolean> {
    if (this.closed) return false;
    const status = Number(error?.status ?? error?.statusCode ?? 0);
    const msg = String(error?.message || error || "");
    const isOutage =
      status === 429 ||
      (status >= 500 && status <= 599) ||
      /\b(?:429|502|503|504|ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|rate\s*limit)\b/i.test(msg);
    if (!isOutage) return false;

    const twoMinsAgo = now - 120_000;
    this.recentUpstreamErrors = [...this.recentUpstreamErrors.filter((t) => t >= twoMinsAgo), now];
    if (this.recentUpstreamErrors.length < 2) return false;
    this.recentUpstreamErrors = [];

    let triggered = false;
    for (const groupId of [...this.viewers.keys()]) {
      if (this.isGroupPaused(groupId, now)) continue;
      const ev = await this.triggerWorldEvent(groupId, "mist_outage", now);
      if (ev) triggered = true;
    }
    return triggered;
  }

  async triggerWorldEvent(groupId: string, kind: TownWorldEventKind, now = this.now()): Promise<TownWorldEvent | undefined> {
    const town = await this.ensureTownState(groupId, now);
    const event = this.drama.createWorldEvent(kind, now);
    town.activeEvent = event;
    if (event.weatherOverride) town.weather = event.weatherOverride;
    town.weatherUpdatedAt = now;
    town.updatedAt = now;
    await this.store.save(TOWN_STATE_KIND, `g:${groupId}`, town);

    const clock = computeTownClock(town.clockAnchorMs, now, town.dayCycleMs);
    this.engine.emit({
      type: "town_event",
      data: {
        groupId,
        event,
        weather: town.weather,
        townHour: clock.townHour,
        townDay: clock.townDay,
        dayPhase: clock.dayPhase,
        layoutSeed: town.layoutSeed ?? 0,
      },
    });
    return event;
  }
}

// ---------------------------------------------------------------------------
// Zero-Token Moments (`朋友圈`) Helpers
// ---------------------------------------------------------------------------

const DEFAULT_MOMENT_DAYS = 3;
const MAX_MOMENT_DAYS = 30;
const DEFAULT_MOMENT_LIMIT = 30;
const MAX_MOMENT_LIMIT = 60;

// Curation & anti-spam spacing for social/ambient Moments (factual tasks & trophies are never throttled)
const ENCOUNTER_MERGE_WINDOW_MS = 90_000;
const ENCOUNTER_PAIR_COOLDOWN_MS = 2 * 60 * 60_000;
const ENCOUNTER_EMP_COOLDOWN_MS = 60 * 60_000;
const MAX_ENCOUNTERS_PER_EMP = 2;
const AMBIENT_MOMENT_COOLDOWN_MS = 3 * 60 * 60_000;
const CHATTER_MIX_COOLDOWN_MS = 60 * 60_000;
const MAX_AMBIENT_PER_EMP_TOTAL = 2;
const BOARD_REACTION_COOLDOWN_MS = 30 * 60_000;
const DIGEST_RECENT_WINDOW_MS = 24 * 60 * 60_000;

const MOMENT_MOOD_LABELS: Record<MoodWeatherId, string> = {
  sparkle_sun: "✨ 晴空万里",
  sun: "☀️ 心情晴朗",
  partly_cloudy: "⛅ 多云转晴",
  breeze: "🍃 微风惬意",
  cloudy: "☁️ 平静专注",
  drizzle: "🌦️ 略微疲惫",
  rain: "🌧️ 稍微低落",
  thunder: "⚡ 压力偏大",
};

const MOMENT_TASK_STATUS_LABELS: Record<string, string> = {
  queued: "排队中",
  running: "执行中",
  recovering: "自动恢复中",
  background_wait: "后台等待中",
  deferred: "等待触发",
  waiting: "待补充信息",
  approval: "待你确认",
  done: "已完成",
  failed: "失败",
  stopped: "已停止",
  cancelled: "已取消",
  incomplete: "未完成",
  sealed: "已封存",
  pending: "待执行",
  in_progress: "进行中",
  completed: "已完成",
  blocked: "受阻",
};

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function positiveTs(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function beijingDayKey(ts: number): string {
  const p = beijingParts(Number.isFinite(ts) ? ts : Date.now());
  return `${p.year}-${String(p.month + 1).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

function normalizeForCompare(text: string): string {
  return text.replace(/[\s，。！？、；：,.!?;:「」『』""''（）()]/g, "").toLowerCase();
}

function dedupeEncounterZonePrefix(text: string, zoneName?: string): string {
  if (!zoneName) return text;
  const dup = `：在${zoneName}`;
  const idx = text.indexOf(dup);
  if (idx > 0 && text.startsWith(`在${zoneName}遇到`) && idx + dup.length < text.length) {
    return `${text.slice(0, idx + 1)}${text.slice(idx + dup.length)}`;
  }
  return text;
}

function encounterBodyForCompare(text: string): string {
  const stripped = text.replace(/^在[^：:\s]{1,24}遇到[^：:\s]{1,32}[：:]\s*/, "");
  return normalizeForCompare(stripped || text);
}

function isRedundantEncounterComment(leadText: string, peerText: string): boolean {
  const leadNorm = normalizeForCompare(leadText);
  const peerNorm = normalizeForCompare(peerText);
  if (!peerNorm || peerNorm === leadNorm) return true;
  const leadBody = encounterBodyForCompare(leadText);
  const peerBody = encounterBodyForCompare(peerText);
  if (!peerBody || peerBody === leadBody) return true;
  if (leadBody.length >= 8 && peerBody.length >= 8 && (leadBody.includes(peerBody) || peerBody.includes(leadBody))) {
    return true;
  }
  return false;
}

function extractTextField(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    for (const key of ["summary", "text", "question", "reason", "message", "title"]) {
      if (typeof rec[key] === "string" && rec[key].trim()) return rec[key];
    }
  }
  return "";
}

function cleanMomentText(raw: unknown, maxChars: number): string {
  let s = extractTextField(raw);
  if (!s || !s.trim()) return "";

  // Drop noisy multi-line stack traces before clipping.
  s = s
    .replace(/\r?\n\s*Traceback \(most recent call last\):[\s\S]*/i, "")
    .replace(/^Traceback \(most recent call last\):[\s\S]*?\r?\n([^\s].*)$/i, "$1")
    .replace(/\r?\n\s*at\s+\S+\s+\([^)]+\)[\s\S]*/g, "")
    .replace(/\s+at\s+[A-Za-z0-9_$.<>]+\s+\([^)\s]+:\d+:\d+\).*$/g, "");

  // Extra secret redaction for bare OTPs & relative-path query tokens before markdown stripping.
  s = s
    .replace(/(验证码|otp|one[-\s]?time|2fa|mfa)\s*[:：]?\s*\d{4,8}/gi, "$1[已脱敏]")
    .replace(/([?&](?:token|access_token|api[_-]?key|secret|sig|signature|auth|key|password)=)[^&\s"'）)\]]+/gi, "$1[已脱敏]")
    .replace(/```[\s\S]*?```/g, "[代码片段]")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/gi, "$1")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/(?:^|\r?\n)\s{0,3}#{1,6}\s+/g, " ")
    .replace(/(?:^|\r?\n)\s*>\s*/g, " ")
    .replace(/(?:^|\r?\n)\s*[-*•]\s+/g, " ")
    .replace(/`([^`\r\n]+)`/g, "$1")
    .replace(/(\*\*|__|~~)/g, "");

  return sanitizeTownText(s, maxChars);
}

type MomentTaskMeta = {
  kind: Extract<TownMomentKind, "task_done" | "task_running" | "task_attention" | "task_failed" | "task_created">;
  tag: string;
  statusLabel: string;
  isOpen: boolean;
  zone: TownZoneId;
  location: string;
};

function classifyMomentTaskStatus(task: Task): MomentTaskMeta {
  const status = String(task.status || "queued");
  if (status === "done" || status === "sealed" || status === "completed") {
    const isRecurring = Boolean(task.scheduleTemplateId);
    return {
      kind: "task_done",
      tag: isRecurring ? "定时交付" : "完成交付",
      statusLabel: isRecurring && task.delivered ? "已交付" : (MOMENT_TASK_STATUS_LABELS[status] || "已完成"),
      isOpen: false,
      zone: "workshop",
      location: TOWN_ZONE_LABELS.workshop,
    };
  }
  if (status === "running" || status === "recovering" || status === "in_progress" || status === "background_wait") {
    return {
      kind: "task_running",
      tag: "推进中",
      statusLabel: MOMENT_TASK_STATUS_LABELS[status] || "执行中",
      isOpen: true,
      zone: "workshop",
      location: TOWN_ZONE_LABELS.workshop,
    };
  }
  if (status === "waiting" || status === "approval" || status === "blocked") {
    return {
      kind: "task_attention",
      tag: status === "approval" ? "待确认" : "需协助",
      statusLabel: MOMENT_TASK_STATUS_LABELS[status] || "待处理",
      isOpen: true,
      zone: "plaza",
      location: "休息区",
    };
  }
  if (status === "failed" || status === "stopped" || status === "cancelled" || status === "incomplete") {
    return {
      kind: "task_failed",
      tag: status === "cancelled" ? "已取消" : status === "stopped" ? "已停止" : "异常中断",
      statusLabel: MOMENT_TASK_STATUS_LABELS[status] || "失败",
      isOpen: false,
      zone: "workshop",
      location: TOWN_ZONE_LABELS.workshop,
    };
  }
  return {
    kind: "task_created",
    tag: status === "deferred" ? "待触发" : "新接任务",
    statusLabel: MOMENT_TASK_STATUS_LABELS[status] || "排队中",
    isOpen: true,
    zone: "guild_board",
    location: TOWN_ZONE_LABELS.guild_board,
  };
}

function latestProgressEntry(task: Task): { text: string; at: number } {
  const prog = task.progress as unknown;
  if (Array.isArray(prog) && prog.length) {
    let bestText = "";
    let bestAt = 0;
    for (const p of prog) {
      if (!p || typeof p !== "object") continue;
      const rec = p as Record<string, unknown>;
      const t = extractTextField(rec.text ?? rec.summary);
      if (t) bestText = t;
      const at = positiveTs(rec.at);
      if (at > bestAt) bestAt = at;
    }
    return { text: bestText, at: bestAt };
  }
  if (prog && typeof prog === "object") {
    const rec = prog as Record<string, unknown>;
    return {
      text: extractTextField(rec.summary ?? rec.text),
      at: positiveTs(rec.at),
    };
  }
  return { text: "", at: 0 };
}

function latestStepOutputEntry(task: Task): { label: string; text: string; at: number } {
  const steps = task.stepOutputs as unknown;
  if (!Array.isArray(steps) || !steps.length) return { label: "", text: "", at: 0 };
  let label = "";
  let text = "";
  let bestAt = 0;
  for (const s of steps) {
    if (!s || typeof s !== "object") continue;
    const rec = s as Record<string, unknown>;
    const l = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : "";
    const t = typeof rec.text === "string" && rec.text.trim() ? rec.text.trim() : "";
    if (l) label = l;
    if (t) text = t;
    const at = positiveTs(rec.at);
    if (at > bestAt) bestAt = at;
  }
  return { label, text, at: bestAt };
}

function resolveMomentTaskTimestamp(task: Task, kind: MomentTaskMeta["kind"], fallbackNow: number): number {
  const finishedAt = positiveTs(task.finishedAt);
  const createdAt = positiveTs(task.createdAt);
  const firedAt = positiveTs(task.scheduleFiredAt);
  const stepAt = latestStepOutputEntry(task).at;
  const progAt = latestProgressEntry(task).at;
  if (kind === "task_done" || kind === "task_failed") {
    return finishedAt || Math.max(stepAt, progAt, firedAt, createdAt) || fallbackNow;
  }
  if (kind === "task_running" || kind === "task_attention") {
    return Math.max(progAt, stepAt, firedAt, createdAt) || fallbackNow;
  }
  return firedAt || createdAt || fallbackNow;
}

function countTaskArtifacts(task: Task): number {
  const keys = new Set<string>();
  const addFile = (f: unknown, idx: number, prefix: string) => {
    if (!f) return;
    if (typeof f === "string") {
      if (f.trim()) keys.add(`s:${f.trim()}`);
      return;
    }
    if (typeof f === "object") {
      const rec = f as Record<string, unknown>;
      const id =
        (typeof rec.blobId === "string" && rec.blobId) ||
        (typeof rec.name === "string" && rec.name) ||
        (typeof rec.path === "string" && rec.path) ||
        `${prefix}_${idx}`;
      keys.add(`f:${id}`);
    }
  };
  if (Array.isArray(task.deliverableFiles)) {
    task.deliverableFiles.forEach((f, i) => addFile(f, i, "deliv"));
  }
  if (task.preview) keys.add("preview:root");
  if (Array.isArray(task.stepOutputs)) {
    task.stepOutputs.forEach((s: unknown, si: number) => {
      if (!s || typeof s !== "object") return;
      const rec = s as Record<string, unknown>;
      if (Array.isArray(rec.files)) {
        rec.files.forEach((f, fi) => addFile(f, fi, `step${si}`));
      }
      if (rec.preview && !task.preview) {
        const pRec = rec.preview as Record<string, unknown>;
        const pKey = typeof pRec.title === "string" && pRec.title ? pRec.title : `step${si}`;
        keys.add(`preview:${pKey}`);
      }
    });
  }
  return keys.size;
}

function buildTaskStepInfo(
  task: Task,
  kind: MomentTaskMeta["kind"],
  stepOut: { label: string },
  prog: { text: string },
): string | undefined {
  if (Array.isArray(task.plan) && task.plan.length > 0) {
    const plan = task.plan as Array<Record<string, unknown>>;
    const done = plan.filter((s) => s?.status === "completed").length;
    const focus =
      plan.find((s) => s?.status === "in_progress") ||
      [...plan].reverse().find((s) => s?.status === "completed") ||
      plan[0];
    const focusTitle = cleanMomentText(focus?.title ?? focus?.text, 28);
    const base = `已完成 ${done}/${plan.length} 步`;
    return cleanMomentText(focusTitle ? `${base} · ${focusTitle}` : base, 56) || undefined;
  }
  if (stepOut.label) {
    return cleanMomentText(`步骤 · ${stepOut.label}`, 56) || undefined;
  }
  if (kind === "task_running" && prog.text) {
    return cleanMomentText(prog.text, 56) || undefined;
  }
  return undefined;
}

function buildMomentTaskPayload(
  task: Task,
  employeeId: string,
  meta: MomentTaskMeta,
): { card: TownMomentTaskCard; caption: string } {
  const title = cleanMomentText(task.title || task.templateTitle || task.text || task.id, 64) || "未命名任务";
  const stepOut = latestStepOutputEntry(task);
  const prog = latestProgressEntry(task);
  const stepInfo = buildTaskStepInfo(task, meta.kind, stepOut, prog);
  const artifactCount = countTaskArtifacts(task);

  const rawBodyFallback = task.text && task.text !== task.title ? task.text : "";
  const status = String(task.status || "queued");
  let rawSummary: unknown = "";
  if (meta.kind === "task_done") {
    rawSummary = task.summary || task.completion || task.result || stepOut.text || rawBodyFallback;
  } else if (meta.kind === "task_running") {
    rawSummary = prog.text || stepOut.text || task.checkpoint || rawBodyFallback;
  } else if (meta.kind === "task_attention") {
    rawSummary =
      (status === "approval" ? task.approval : task.waiting) ||
      task.waiting ||
      task.approval ||
      task.waitingAssist ||
      task.checkpoint ||
      prog.text;
  } else if (meta.kind === "task_failed") {
    rawSummary = task.error || task.summary || task.result || task.checkpoint || prog.text;
  } else {
    rawSummary = task.queueReason || rawBodyFallback;
  }

  let summary = cleanMomentText(rawSummary, 110);
  if (summary && normalizeForCompare(summary) === normalizeForCompare(title)) {
    summary = "";
  }

  const runSuffix =
    task.scheduleTemplateId && typeof task.runSeq === "number" && task.runSeq > 0
      ? `（第 ${task.runSeq} 次）`
      : "";

  let rawCaption = "";
  if (meta.kind === "task_done") {
    rawCaption = summary
      ? `完成了「${title}」${runSuffix}：${summary}`
      : artifactCount > 0
        ? `完成了「${title}」${runSuffix}，共交付 ${artifactCount} 份产出。`
        : `顺利完成了「${title}」${runSuffix}。`;
  } else if (meta.kind === "task_running") {
    rawCaption =
      summary && (!stepInfo || normalizeForCompare(summary) !== normalizeForCompare(stepInfo))
        ? `正在推进「${title}」${runSuffix}：${summary}`
        : stepInfo
          ? `正在推进「${title}」${runSuffix}（${stepInfo}）。`
          : `正在专注推进「${title}」${runSuffix}。`;
  } else if (meta.kind === "task_attention") {
    const prompt = status === "approval" ? "需要你确认" : "需要补充信息";
    rawCaption = summary ? `「${title}」${runSuffix}${prompt}：${summary}` : `「${title}」${runSuffix}${prompt}。`;
  } else if (meta.kind === "task_failed") {
    if (status === "cancelled") {
      rawCaption = summary ? `取消了「${title}」${runSuffix}：${summary}` : `取消了「${title}」${runSuffix}。`;
    } else if (status === "stopped") {
      rawCaption = summary ? `暂停了「${title}」${runSuffix}：${summary}` : `暂停了「${title}」${runSuffix}。`;
    } else {
      rawCaption = summary ? `推进「${title}」${runSuffix}时遇到异常：${summary}` : `推进「${title}」${runSuffix}时异常中断。`;
    }
  } else {
    rawCaption =
      status === "deferred"
        ? summary
          ? `已排期「${title}」：${summary}`
          : `已排期「${title}」，等待触发。`
        : summary
          ? `新接了任务「${title}」：${summary}`
          : `新接了任务「${title}」，准备开始。`;
  }

  const card: TownMomentTaskCard = {
    id: task.id,
    title,
    status,
    statusLabel: meta.statusLabel,
    ...(summary ? { summary } : {}),
    ...(stepInfo ? { stepInfo } : {}),
    ...(artifactCount > 0 ? { artifactCount } : {}),
    employeeId,
    canOpen: true,
    ...(task.scheduleTemplateId ? { scheduleTemplateId: task.scheduleTemplateId } : {}),
    ...(typeof task.runSeq === "number" ? { runSeq: task.runSeq } : {}),
  };

  return {
    card,
    caption: cleanMomentText(rawCaption, 140) || `「${title}」`,
  };
}
