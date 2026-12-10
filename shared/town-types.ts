import type { MoodWeatherId } from "./mood-weather";
import { beijingParts } from "./time";

/**
 * Shared types & pure helpers for 「现代创意工作室 (Vega Studio)」.
 *
 * Strictly zero Node-only imports so both Nitro backend and Vite/Vue Vapor frontend can import cleanly.
 * Coordinate rule: backend ONLY stores and emits semantic `(zone, slotId, activity)` — NEVER tile `{x, y}` coordinates!
 */

/** Real-world 24-hour wall-clock cycle (synchronized to Beijing local time). */
export const TOWN_DAY_CYCLE_MS = 24 * 60 * 60 * 1000;

export const TOWN_ZONES = [
  "guild_board",
  "tavern",
  "plaza",
  "workshop",
  "library",
  "gate",
  "altar",
  "residence",
  "bedroom",
  "trophy_shelf",
] as const;
export type TownZoneId = (typeof TOWN_ZONES)[number];

export const TOWN_ZONE_LABELS: Record<TownZoneId, string> = {
  guild_board: "任务看板",
  tavern: "茶水间咖啡吧",
  plaza: "休息区沙发",
  workshop: "开放工位",
  library: "白板区",
  gate: "迎宾走廊",
  altar: "落地窗",
  residence: "静谧休憩角",
  bedroom: "卧室",
  trophy_shelf: "荣誉架",
};

export const TOWN_TROPHY_ICONS = [
  "all_nighter_lamp",
  "bug_jar",
  "web_frame",
  "golden_scroll",
  "coffee_crown",
  "star_compass",
  "cat_plush",
  "firework_box",
] as const;
export type TownTrophyIcon = (typeof TOWN_TROPHY_ICONS)[number];

export const TOWN_TROPHY_ICON_LABELS: Record<TownTrophyIcon, string> = {
  all_nighter_lamp: "深夜台灯",
  bug_jar: "排障纪念瓶",
  web_frame: "作品展示框",
  golden_scroll: "项目纪念册",
  coffee_crown: "手冲纪念杯",
  star_compass: "巡检罗盘",
  cat_plush: "橘猫小摆件",
  firework_box: "庆功礼花盒",
};

export const NPC_ACTIVITIES = [
  "idle",
  "stroll",
  "work_desk",
  "sit_coffee",
  "nap",
  "sleep",
  "sleeping_mode",
  "carry_depart",
  "alert_help",
  "cheer_deliver",
  "chat_pair",
  "inspect_board",
  "read_memory",
  "talking_to_player",
] as const;
export type NpcActivity = (typeof NPC_ACTIVITIES)[number];

export const NPC_ACTIVITY_LABELS: Record<NpcActivity, string> = {
  idle: "正在歇脚放空",
  stroll: "在工作室溜达透气",
  work_desk: "在开放工位专注推进",
  sit_coffee: "在咖啡吧喝杯热的",
  nap: "正在午休小憩",
  sleep: "正在卧室安睡",
  sleeping_mode: "在休憩角暂休中",
  carry_depart: "拿着资料走向工位",
  alert_help: "在休息区等你确认",
  cheer_deliver: "刚顺利交付正开心",
  chat_pair: "正和同事碰头闲聊",
  inspect_board: "在任务看板前看动态",
  read_memory: "在白板区翻看笔记",
  talking_to_player: "正专注和你聊天",
};

/** Scheduled/active rest state (distinct from manual employee `profile.sleeping` mode). */
export const NPC_REST_STATES = ["none", "nap", "sleep"] as const;
export type NpcRestState = (typeof NPC_REST_STATES)[number];

/** Real-world Beijing scheduled rest windows (24h fractional hours). */
export const TOWN_NOON_NAP_START_HOUR = 12; // 12:00 CST (inclusive)
export const TOWN_NOON_NAP_END_HOUR = 13.5; // 13:30 CST (exclusive)
export const TOWN_NIGHT_SLEEP_START_HOUR = 22.5; // 22:30 CST (inclusive)
export const TOWN_NIGHT_SLEEP_END_HOUR = 7.5; // 07:30 CST (exclusive, wraps midnight)

/** Manual and auto wake-up override timing constants (milliseconds). */
export const DEFAULT_WAKE_OVERRIDE_MS = 60 * 60_000; // 60 minutes
export const MIN_WAKE_OVERRIDE_MS = 5 * 60_000; // 5 minutes
export const MAX_WAKE_OVERRIDE_MS = 12 * 60 * 60_000; // 12 hours
export const TASK_DONE_WAKE_GRACE_MS = 30 * 60_000; // 30 minutes grace after task completes

/** Hard preemption priority order (higher wins, never overridden by autonomous Utility AI). */
export type NpcPriority =
  | "sleeping"
  | "task_attention"
  | "task_running"
  | "talking_to_player"
  | "board_watch"
  | "side_quest"
  | "encounter"
  | "scheduled_rest"
  | "autonomous";

export const VIVIDNESS_TIERS = ["off", "eco", "standard", "vivid"] as const;
export type VividnessTier = (typeof VIVIDNESS_TIERS)[number];

export const DEFAULT_VIVIDNESS_TIER: VividnessTier = "standard";

export const RESIDENT_MODES = ["auto", "all", "off"] as const;
export type TownResidentMode = (typeof RESIDENT_MODES)[number];

export const VIVIDNESS_DAILY_TOKEN_CAPS: Record<VividnessTier, number> = {
  off: 0,
  eco: 20_000,
  standard: 48_000,
  vivid: 100_000,
};

export type TownDayPhase = "dawn" | "day" | "dusk" | "evening" | "night";

/** 12 ambient dynamic weathers for Markov transitions (`storm_fog` is reserved exclusively for API outages). */
export const TOWN_AMBIENT_WEATHERS = [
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
] as const;

export const TOWN_WEATHERS = [
  ...TOWN_AMBIENT_WEATHERS,
  "storm_fog",
] as const;

export type TownAmbientWeatherId = (typeof TOWN_AMBIENT_WEATHERS)[number];

export type TownWeatherId =
  | MoodWeatherId
  | "overcast_mist"
  | "snow"
  | "sakura_wind"
  | "rainbow_clear"
  | "storm_fog";

export const TOWN_WEATHER_LABELS: Record<TownWeatherId, string> = {
  sparkle_sun: "晴空万里",
  sun: "晴朗暖阳",
  partly_cloudy: "多云转晴",
  breeze: "微风习习",
  cloudy: "多云偏阴",
  overcast_mist: "薄雾轻岚",
  drizzle: "毛毛细雨",
  rain: "窗外小雨",
  thunder: "雷阵雨",
  snow: "飘雪微凉",
  sakura_wind: "樱风拂窗",
  rainbow_clear: "雨后彩虹",
  storm_fog: "信号迷雾",
};

export type TownEmoteId =
  | "heart"
  | "alert"
  | "question"
  | "idea"
  | "coffee"
  | "zzz"
  | "fire"
  | "sparkle"
  | "music"
  | "sweat";

export type TownBubbleStyle = "speech" | "thought" | "emote" | "shout";

export type TownWorldEventKind =
  | "mist_outage"
  | "harvest_fireworks"
  | "wandering_merchant"
  | "rainstorm_hearth"
  | "coffee_shortage"
  | "tavern_celebration";

export type TownWorldEvent = {
  id: string;
  kind: TownWorldEventKind;
  title: string;
  description: string;
  weatherOverride?: TownWeatherId;
  effect?: "fireworks" | "confetti" | "fog" | "warm_lights";
  startedAt: number;
  endsAt: number;
  announcement?: string;
};

export type TownBudgetLedger = {
  date: string; // YYYY-MM-DD (Beijing date)
  usedTokens: number;
  calls: number;
  lastCallAt: number;
  tier: VividnessTier;
};

/** Persisted in `objects(kind="town-state", id="g:<groupId>")`. */
export type TownState = {
  version: 1;
  groupId: string;
  /** Real epoch ms when the studio state was created (used for calendar day count relative to creation). */
  clockAnchorMs: number;
  dayCycleMs: number;
  weather: TownWeatherId;
  weatherUpdatedAt: number;
  vividness: VividnessTier;
  showResidents: boolean;
  residentMode?: TownResidentMode;
  /** Immutable per-group Modern Office layout seed (always locked to 0; derived purely from groupId). */
  layoutSeed?: number;
  activeEvent: TownWorldEvent | null;
  /** Consecutive completed real tasks inside a rolling window to trigger Harvest Fireworks at 3. */
  recentCompletions: number[];
  /** Last real ms when the town simulation ran a live tick or offline catch-up. */
  lastActiveAt: number;
  /** Last real ms when any Chronicle issue was published. */
  lastChronicleAt: number;
  /** Last townDay for which a Chronicle was generated. */
  lastChronicleTownDay: number;
  /** Latest chronicle issue id for quick lookup. */
  latestChronicleId?: string;
  budget: TownBudgetLedger;
  updatedAt: number;
};

export type NpcLifeCategory = "pet" | "hobby" | "errand" | "warmth";

/** Persisted in `objects(kind="npc-life", id="<empId>")` — zero-token deterministic personal life arc. */
export type NpcLifeState = {
  version: 1;
  employeeId: string;
  activeArcId: string;
  arcTitle: string;
  category: NpcLifeCategory;
  chapterIndex: number;
  /** Concise 1-line life beat (strictly ≤ 36 chars). */
  currentBeat: string;
  /** Beijing calendar date (YYYY-MM-DD) when the active arc started. */
  startedDate: string;
  /** Beijing calendar date (YYYY-MM-DD) when `chapterIndex` was last advanced. */
  lastAdvancedDate: string;
  /** Previously completed arc IDs so arcs rotate cleanly without repeating back-to-back. */
  completedArcIds: string[];
  updatedAt: number;
};

export type NpcNeeds = {
  energy: number; // 0..100
  social: number; // 0..100
  focus: number; // 0..100
  curiosity: number; // 0..100
};

/** Persisted in `objects(kind="npc-world-state", id="g:<groupId>:<empId>")`. Semantic only — NEVER tile {x,y}! */
export type NpcWorldState = {
  version: 1;
  groupId: string;
  employeeId: string;
  zone: TownZoneId;
  slotId?: string;
  activity: NpcActivity;
  priority: NpcPriority;
  /** Scheduled/active rest state (`"none" | "nap" | "sleep"`), separate from manual `profile.sleeping`. */
  restState?: NpcRestState;
  /** Claimed bedroom bed ID (`"bed_1".."bed_4"`) while resting in `bedroom`; omitted when awake or overflowing to lounge. */
  bedId?: string;
  /** Epoch ms until which scheduled noon nap / night sleep is suppressed after manual or automatic wake-up. */
  wakeOverrideUntil?: number;
  needs: NpcNeeds;
  /** Optimistic concurrency token incremented on every state transition; stale Layer 2 drama is dropped on mismatch. */
  stateVersion: number;
  companionId?: string;
  /** Optional temporary intent bias created from private 1v1 chat ("先去茶水间歇会儿"). */
  chatIntent?: {
    zone: TownZoneId;
    activity: NpcActivity;
    until: number;
    reason?: string;
  };
  /** Tracks last active real task snapshot observed for preemption & transition celebrations. */
  activeTaskId?: string;
  activeTaskStatus?: string;
  lastMovedAt: number;
  lastEncounterAt: number;
  lastBubbleAt: number;
  updatedAt: number;
};

export type NpcEpisodicKind =
  | "encounter"
  | "board_reaction"
  | "task_milestone"
  | "world_event"
  | "chronicle"
  | "side_quest"
  | "tavern_topic"
  | "chat_note"
  | "rumor_heard"
  | "activity";

export type NpcEpisodicEntry = {
  id: string;
  groupId?: string;
  kind: NpcEpisodicKind;
  zone?: TownZoneId;
  /** Safe, redacted, human-readable 1-line summary (no secrets, no code dumps, no raw numeric scores). */
  summary: string;
  peers?: string[];
  rumorId?: string;
  at: number;
  expiresAt: number;
};

/** Persisted in `objects(kind="npc-episodic", id="<empId>")` (ring buffer max 16 entries / 24h TTL). */
export type NpcEpisodicStore = {
  version: 1;
  employeeId: string;
  entries: NpcEpisodicEntry[];
  /** Change-gate state per private chat session so rapid turns do not re-inject unchanged town context. */
  lastInjectedBySession?: Record<
    string,
    {
      at: number;
      fingerprint: string;
      zone?: TownZoneId;
      latestEntryId?: string;
      latestRumorId?: string;
      latestLifeKey?: string;
    }
  >;
  updatedAt: number;
};

export type NpcBondStage = "strangers" | "nodding" | "familiar" | "close" | "inseparable";

export type NpcBondTag =
  | "最佳拍档"
  | "欢喜冤家"
  | "咖啡搭子"
  | "前辈带新人"
  | "默契同行"
  | "夜猫搭子"
  | "茶水间聊友"
  | "点头之交";

export type NpcBondSideView = {
  /** Internal only — NEVER returned in public API responses. */
  affinity: number;
  stage: NpcBondStage;
  /** Subjective ≤30-char impression written in this NPC's voice. */
  impression: string;
  updatedAt: number;
};

/** Persisted in `objects(kind="npc-bond", id="g:<groupId>:<minId>:<maxId>")`. */
export type NpcBond = {
  version: 1;
  groupId: string;
  pair: [string, string]; // sorted [minId, maxId]
  /** Asymmetric two-sided perspectives keyed by employeeId. */
  views: Record<string, NpcBondSideView>;
  tag: NpcBondTag;
  sharedHistory: Array<{
    summary: string;
    at: number;
  }>;
  interactions: number;
  updatedAt: number;
};

export type TownRumorHolder = {
  employeeId: string;
  hop: number; // 0 = original witness/subject (knows truth), max 3
  versionText: string;
  heardAt: number;
  fromEmployeeId?: string;
};

export type TownRumor = {
  id: string;
  groupId: string;
  /** Sanitized domain-flavor truth seed (hop 0); NEVER contains secrets, credentials, private chat secrets, or code. */
  truthSeed: string;
  /** Safe domain flavor tag (e.g. "通宵攻关" / "捉虫大战" / "网页新作"). */
  flavorTag: string;
  subjectEmployeeId?: string;
  currentText: string;
  maxHopReached: number; // capped at 3
  holders: Record<string, TownRumorHolder>;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
};

/** Persisted in `objects(kind="town-rumors", id="g:<groupId>")` (max 8 active rumors). */
export type TownRumorBoard = {
  version: 1;
  groupId: string;
  rumors: TownRumor[];
  updatedAt: number;
};

export type TownChronicleItem = {
  id: string;
  headline: string;
  body: string;
  zone: TownZoneId;
  involvedEmployeeIds: string[];
  kind: "work" | "social" | "event" | "quirk" | "side_quest";
  /** Click-to-fly-and-chat opening hint. */
  chatPromptHint?: string;
};

/** Persisted in `objects(kind="town-chronicle", id="g:<groupId>:<issueId>")`. */
export type TownChronicle = {
  version: 1;
  id: string;
  groupId: string;
  issueNumber: number;
  townDay: number;
  title: string;
  subtitle: string;
  weatherSummary: string;
  items: TownChronicleItem[];
  source: "llm" | "template";
  createdAt: number;
  /** Real hours elapsed offline if generated on return. */
  offlineHours?: number;
};

export const TOWN_MOMENT_KINDS = [
  "task_done",
  "task_running",
  "task_attention",
  "task_failed",
  "task_created",
  "trophy",
  "encounter",
  "memory",
  "digest",
] as const;
export type TownMomentKind = (typeof TOWN_MOMENT_KINDS)[number];

export type TownMomentTaskCard = {
  id: string;
  title: string;
  status: string;
  statusLabel: string;
  summary?: string;
  stepInfo?: string;
  artifactCount?: number;
  employeeId: string;
  canOpen: boolean;
  /** Present when spawned as an independent child run of a recurring schedule template. */
  scheduleTemplateId?: string;
  /** 1-based run sequence number under `scheduleTemplateId`. */
  runSeq?: number;
};

export type TownMomentComment = {
  authorId?: string;
  authorName: string;
  text: string;
  ts?: number;
};

export type TownMomentParticipant = {
  id: string;
  name: string;
  avatar?: string;
};

export type TownMomentItem = {
  /** Stable deterministic id for deduplication and UI list keys. */
  id: string;
  /** Beijing time `YYYY-MM-DD` date key (`Asia/Shanghai`). */
  dayKey: string;
  /** Milliseconds epoch timestamp (sorted newest-first). */
  ts: number;
  /** `employeeId`, or `"system"` for group-wide milestones/digests. */
  authorId: string;
  authorName: string;
  authorAvatar: string;
  kind: TownMomentKind;
  /** Short crisp Chinese pill (e.g. "完成交付", "推进中", "待确认", "需协助", "异常中断", "解锁荣誉", "同事互动", "办公动态", "每日速览"). */
  tag: string;
  /** Concise, sanitized 1–2 line summary of what happened (no secrets, code blocks, or raw stack traces). */
  text: string;
  /** Compact modern office location label (e.g. "开放工位", "茶水间咖啡吧", "荣誉架", "卧室"). */
  location?: string;
  /** Optional brief mood label/emoji for recent items (NEVER raw numeric mood/bond scores). */
  mood?: string;
  zone?: TownZoneId;
  /** Populated for all `task_*` moments from real group tasks. */
  task?: TownMomentTaskCard;
  /** Factual coworker names from real encounter or joint-trophy records (never fabricated task endorsements). */
  likes?: string[];
  /** Grounded companion lines from real encounter, rumor, or chronicle records. */
  comments?: TownMomentComment[];
  /** Multi-bot participants for encounters, joint trophies, or group digests. */
  participants?: TownMomentParticipant[];
};

export type TownMomentMemberSummary = {
  employeeId: string;
  name: string;
  avatar: string;
  completedCount: number;
  runningCount: number;
  attentionCount: number;
  failedCount: number;
  momentCount: number;
  latestTaskTitle?: string;
  latestActivity?: string;
  restState?: NpcRestState;
  sleeping?: boolean;
};

export type TownMomentsStats = {
  completedToday: number;
  runningCount: number;
  attentionCount: number;
  totalTasks: number;
  totalMoments: number;
  /** Today's Beijing `YYYY-MM-DD` date key (`Asia/Shanghai`). */
  dayKey: string;
};

export type TownChroniclesOptions = {
  markRead?: boolean;
  /** Lookback window in days for ended tasks & recent items (default 3, clamped 1..30). Open tasks are always kept. */
  days?: number;
  /** Max moments returned (default 30, clamped 1..60). */
  limit?: number;
  /** Optional filter returning only moments authored by or involving this employee; `memberSummaries` and `stats` stay full-group. */
  employeeId?: string;
};

/** Response payload for `GET /api/groups/:id/town/chronicles`. */
export type TownChroniclesResponse = {
  /** Legacy chronicle archive issues (newest first, up to 16). */
  chronicles: TownChronicle[];
  /** True when viewer has not yet read the latest chronicle issue (false after `markRead=1`). */
  unread: boolean;
  /** WeChat Moments (`朋友圈`) style feed synthesized zero-token from factual records (newest first). */
  moments: TownMomentItem[];
  /** One summary entry per employee in the group (full roster even when filtered by `employeeId`). */
  memberSummaries: TownMomentMemberSummary[];
  /** Group-level summary counts for the feed header. */
  stats: TownMomentsStats;
};

/** Persisted inside `objects(kind="town-trophies", id="g:<groupId>")`. */
export type TownTrophy = {
  id: string;
  groupId: string;
  icon: TownTrophyIcon;
  title: string;
  subtitle: string;
  source: "real_task" | "side_quest" | "world_event";
  /** Anchors directly back to a real task for one-click history review. */
  taskId?: string;
  sideQuestId?: string;
  employeeIds: string[];
  flavorTag?: string;
  earnedAt: number;
  slotIndex: number; // 0..15 display shelf position
};

export type TownTrophyShelf = {
  version: 1;
  groupId: string;
  trophies: TownTrophy[];
  updatedAt: number;
};

export type TownSideQuestStatus = "open" | "awaiting_choice" | "completed";

export type TownSideQuestOption = {
  id: "a" | "b";
  label: string;
  hint: string;
};

/** Persisted in `objects(kind="town-side-quest", id="g:<groupId>:<qid>")`. */
export type TownSideQuest = {
  version: 1;
  id: string;
  groupId: string;
  title: string;
  premise: string;
  zone: TownZoneId;
  status: TownSideQuestStatus;
  assignedEmployeeIds: string[];
  dilemma?: {
    prompt: string;
    options: [TownSideQuestOption, TownSideQuestOption];
  };
  chosenOption?: "a" | "b";
  outcome?: {
    story: string;
    bondSummary?: string;
    trophyId?: string;
    trophyIcon?: TownTrophyIcon;
    trophyTitle?: string;
  };
  createdByUserId: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
};

export type TavernTopicTurn = {
  employeeId: string;
  employeeName: string;
  text: string;
  emote?: TownEmoteId;
  delayMs: number;
};

export type TavernTopic = {
  id: string;
  groupId: string;
  prompt: string;
  participantIds: string[];
  turns: TavernTopicTurn[];
  consensusHint?: string;
  source: "llm" | "template";
  createdByUserId: string;
  createdAt: number;
};

export type TavernTopicStore = {
  version: 1;
  groupId: string;
  topics: TavernTopic[];
  updatedAt: number;
};

// ---------------------------------------------------------------------------
// Wire Payloads: Snapshot, Dossier, Viewport & SSE Contract
// ---------------------------------------------------------------------------

export type TownTaskSummary = {
  taskId: string;
  status: string;
  title: string;
  needsAttention: boolean;
  progressText?: string;
  updatedAt: number;
};

export type TownBubblePayload = {
  id: string;
  /** Group employee id or resident id (`resident:tavern_keeper`, etc.). */
  actorId: string;
  actorKind: "employee" | "resident";
  style: TownBubbleStyle;
  text?: string;
  emote?: TownEmoteId;
  zone: TownZoneId;
  durationMs: number;
  stateVersion?: number;
  createdAt: number;
};

export type TownNpcSleepSource = "manual" | "schedule";

export type TownNpcSleepSchedule = {
  enabled: boolean;
  start: string;
  end: string;
};

export type TownNpcSnapshot = {
  employeeId: string;
  name: string;
  avatar: string;
  ownerId: string;
  mine: boolean;
  sleeping: boolean;
  /** Origin of current employee hibernation (`"manual"` toggle vs `"schedule"` sleep window). */
  sleepSource?: TownNpcSleepSource;
  /** Configured daily employee sleep window (HH:MM Beijing time), if any. */
  sleepSchedule?: TownNpcSleepSchedule;
  /** Epoch ms until which scheduled auto-sleep is suppressed after one-click manual wake-up. */
  sleepWakeUntil?: number;
  moodWeather: MoodWeatherId;
  zone: TownZoneId;
  slotId?: string;
  activity: NpcActivity;
  priority: NpcPriority;
  /** Active rest/sleep visual state (`"none" | "nap" | "sleep"`), used for both scheduled rest and employee hibernation. */
  restState?: NpcRestState;
  /** Claimed bedroom bed ID (`"bed_1".."bed_4"`) when occupying a bed in `bedroom`. */
  bedId?: string;
  /** Epoch ms until which scheduled rest is suppressed (manual or auto wake-up). */
  wakeOverrideUntil?: number;
  stateVersion: number;
  companionId?: string;
  task?: TownTaskSummary;
  activeBubble?: TownBubblePayload;
  /** Concise 1-line active personal life beat (≤ 36 chars, zero-token deterministic). */
  lifeBeat?: string;
  lifeArcTitle?: string;
};

export type TownBondView = {
  pair: [string, string];
  tag: NpcBondTag;
  impressions: Record<string, string>; // employeeId -> ≤30 char qualitative impression (NO numeric affinity!)
  recentMoment?: string;
  updatedAt: number;
};

export type TownRumorView = {
  id: string;
  flavorTag: string;
  currentText: string;
  hop: number;
  subjectEmployeeId?: string;
  holderIds: string[];
  updatedAt: number;
};

export type TownBudgetStatus = {
  tier: VividnessTier;
  usedTokens: number;
  dailyCap: number;
  remainingTokens: number;
  hasLightweightModel: boolean;
  paused: boolean;
};

export type TownSettingsPatch = {
  vividness?: VividnessTier;
  showResidents?: boolean;
  residentMode?: TownResidentMode;
  layoutSeed?: number;
  randomizeLayout?: boolean;
};

export type TownStateView = {
  groupId: string;
  townHour: number; // 0..23.99
  townDay: number;
  dayPhase: TownDayPhase;
  /** Current real-world Beijing scheduled rest window (`"none" | "nap" | "sleep"`). */
  scheduledRest: NpcRestState;
  dayCycleMs: number;
  weather: TownWeatherId;
  vividness: VividnessTier;
  showResidents: boolean;
  residentMode: TownResidentMode;
  layoutSeed?: number;
  activeEvent: TownWorldEvent | null;
  budget: TownBudgetStatus;
};

export type TownSnapshot = {
  groupId: string;
  groupName: string;
  serverTime: number;
  town: TownStateView;
  npcs: TownNpcSnapshot[];
  bonds: TownBondView[];
  rumors: TownRumorView[];
  trophies: TownTrophy[];
  sideQuests: TownSideQuest[];
  tavernTopics: TavernTopic[];
  latestChronicle: TownChronicle | null;
  unreadChronicle: boolean;
};

/** Sent by frontend (debounced ~2s) so backend only spends LLM drama tokens on visible zones/NPCs and pauses when tab hidden. */
export type TownViewportSummary = {
  visibleZones?: TownZoneId[];
  visibleNpcIds?: string[];
  focusedNpcId?: string | null;
  hidden?: boolean;
  mode?: "town" | "strip" | "classic";
};

export type NpcIntentUpdate = {
  employeeId: string;
  /** Employee hibernation state (`profile.sleeping`), emitted so live group stages immediately reflect sleep/wake flips. */
  sleeping?: boolean;
  zone: TownZoneId;
  slotId?: string;
  activity: NpcActivity;
  priority: NpcPriority;
  /** Active rest/sleep visual state (`"none" | "nap" | "sleep"`), used for both scheduled rest and employee hibernation. */
  restState?: NpcRestState;
  /** Claimed bedroom bed ID (`"bed_1".."bed_4"`), or `null` when explicitly cleared. */
  bedId?: string | null;
  /** Epoch ms until which scheduled rest is suppressed, or `null` when cleared. */
  wakeOverrideUntil?: number | null;
  stateVersion: number;
  companionId?: string;
  moodWeather?: MoodWeatherId;
  task?: TownTaskSummary | null;
};

export type TownWakeNpcResponse = {
  ok: true;
  employeeId: string;
  /** True when the NPC was actively napping/sleeping and was woken now. */
  woken: boolean;
  /** True when the NPC was already awake (override timer still refreshed if not manual sleeping). */
  alreadyAwake: boolean;
  /** True when manual employee `profile.sleeping === true` prevented waking (must toggle in employee settings). */
  manualSleeping: boolean;
  message?: string;
  zone: TownZoneId;
  slotId?: string;
  activity: NpcActivity;
  priority: NpcPriority;
  restState: NpcRestState;
  bedId: string | null;
  wakeOverrideUntil: number | null;
  stateVersion: number;
  intent?: NpcIntentUpdate;
  bubble?: TownBubblePayload;
};

export type TownWakeAllResponse = {
  ok: true;
  wokenIds: string[];
  alreadyAwakeIds: string[];
  skippedManualSleepingIds: string[];
  wakeOverrideUntil: number;
  intents: NpcIntentUpdate[];
  bubbles: TownBubblePayload[];
};

export type NpcEncounterLine = {
  speakerId: string;
  speakerName: string;
  text: string;
  emote?: TownEmoteId;
  delayMs: number;
};

export type NpcEncounterScript = {
  id: string;
  groupId: string;
  zone: TownZoneId;
  participantIds: string[];
  /** Optimistic concurrency snapshot per participant at generation start. */
  stateVersions: Record<string, number>;
  lines: NpcEncounterLine[];
  bondTag?: NpcBondTag;
  rumorSpread?: {
    rumorId: string;
    hop: number;
    text: string;
  };
  source: "llm" | "template";
  createdAt: number;
};

export type BoardReactionItem = {
  employeeId: string;
  employeeName: string;
  picked: boolean;
  emote: TownEmoteId;
  comment?: string;
  zone: TownZoneId;
  delayMs: number;
  stateVersion: number;
};

export type BoardReactionPayload = {
  id: string;
  groupId: string;
  messageSeq?: number;
  promptExcerpt: string;
  phase: "gather" | "routed";
  items: BoardReactionItem[];
  createdAt: number;
};

/** Discriminated SSE payload types emitted onto `engine.events` & delivered over `/api/events`. */
export type TownSseEvent =
  | {
      type: "npc_intent";
      data: {
        groupId: string;
        townHour: number;
        townDay: number;
        dayPhase: TownDayPhase;
        weather: TownWeatherId;
        intents: NpcIntentUpdate[];
      };
    }
  | {
      type: "npc_bubble";
      data: {
        groupId: string;
        bubble: TownBubblePayload;
      };
    }
  | {
      type: "npc_encounter_script";
      data: {
        groupId: string;
        script: NpcEncounterScript;
      };
    }
  | {
      type: "board_reactions";
      data: {
        groupId: string;
        reactions: BoardReactionPayload;
      };
    }
  | {
      type: "town_event";
      data: {
        groupId: string;
        event: TownWorldEvent | null;
        weather: TownWeatherId;
        townHour: number;
        townDay: number;
        dayPhase: TownDayPhase;
        layoutSeed?: number;
      };
    }
  | {
      type: "town_chronicle";
      data: {
        groupId: string;
        chronicle: TownChronicle;
      };
    }
  | {
      type: "town_side_quest";
      data: {
        groupId: string;
        quest: TownSideQuest;
      };
    }
  | {
      type: "town_trophy";
      data: {
        groupId: string;
        trophy: TownTrophy;
      };
    };

export type TownSseEventType = TownSseEvent["type"];

/** High-frequency movement/intent events skip the 5000-msg replay buffer and shed first on slow links. */
export const TOWN_EPHEMERAL_EVENTS: ReadonlySet<string> = new Set(["npc_intent"]);

/** Low-frequency high-value drama & world events travel on the reliable control stream. */
export const TOWN_RELIABLE_EVENTS: ReadonlySet<string> = new Set([
  "npc_bubble",
  "npc_encounter_script",
  "board_reactions",
  "town_event",
  "town_chronicle",
  "town_side_quest",
  "town_trophy",
]);

export function isTownEventType(type: unknown): type is TownSseEventType {
  return typeof type === "string" && (TOWN_EPHEMERAL_EVENTS.has(type) || TOWN_RELIABLE_EVENTS.has(type));
}

// ---------------------------------------------------------------------------
// Zero-Number Co-op Journal & NPC Dossier API View
// ---------------------------------------------------------------------------

export type CoopJournalEntry = {
  id: string;
  title: string;
  detail: string;
  at?: number;
};

export type NpcRelationDossierItem = {
  peerId: string;
  peerName: string;
  peerAvatar: string;
  tag: NpcBondTag;
  myImpression: string;
  theirImpression: string;
  sharedMoments: string[];
};

export type TownNpcDossier = {
  groupId: string;
  employeeId: string;
  name: string;
  avatar: string;
  mine: boolean;
  sleeping: boolean;
  sleepSource?: TownNpcSleepSource;
  sleepSchedule?: TownNpcSleepSchedule;
  sleepWakeUntil?: number;
  moodWeather: MoodWeatherId;
  moodLabel: string;
  zone: TownZoneId;
  zoneLabel: string;
  slotId?: string;
  activity: NpcActivity;
  activityLabel: string;
  restState: NpcRestState;
  bedId?: string;
  wakeOverrideUntil?: number;
  relationshipTitle: string; // Qualitative only (e.g. "老搭档", "初相识"), NEVER raw affinity numbers!
  coopJournal: CoopJournalEntry[];
  npcRelations: NpcRelationDossierItem[];
  episodicHighlights: Array<{
    id: string;
    kind: NpcEpisodicKind;
    summary: string;
    zone?: TownZoneId;
    at: number;
  }>;
  trophies: TownTrophy[];
  /** Active zero-token personal life beat (≤ 36 chars) for natural colleague warmth. */
  lifeBeat?: string;
  lifeArcTitle?: string;
};

// ---------------------------------------------------------------------------
// Pure Clock & Validation Helpers
// ---------------------------------------------------------------------------

export function isTownZoneId(value: unknown): value is TownZoneId {
  return typeof value === "string" && (TOWN_ZONES as readonly string[]).includes(value);
}

export function isTownWeatherId(value: unknown): value is TownWeatherId {
  return typeof value === "string" && (TOWN_WEATHERS as readonly string[]).includes(value);
}

export function isTownTrophyIcon(value: unknown): value is TownTrophyIcon {
  return typeof value === "string" && (TOWN_TROPHY_ICONS as readonly string[]).includes(value);
}

export function isVividnessTier(value: unknown): value is VividnessTier {
  return typeof value === "string" && (VIVIDNESS_TIERS as readonly string[]).includes(value);
}

export function isResidentMode(value: unknown): value is TownResidentMode {
  return typeof value === "string" && (RESIDENT_MODES as readonly string[]).includes(value);
}

export function isNpcActivity(value: unknown): value is NpcActivity {
  return typeof value === "string" && (NPC_ACTIVITIES as readonly string[]).includes(value);
}

export function isNpcRestState(value: unknown): value is NpcRestState {
  return typeof value === "string" && (NPC_REST_STATES as readonly string[]).includes(value);
}

/**
 * Pure real-world Beijing scheduled rest window lookup:
 * - `12:00–13:29` (`[12.0, 13.5)`) → `"nap"` (午休)
 * - `22:30–07:29` (`>= 22.5 || < 7.5`) → `"sleep"` (夜间睡眠)
 * - Otherwise → `"none"` (正常办公/活动时段)
 */
export function scheduledRestForHour(townHour: number): NpcRestState {
  const h = ((townHour % 24) + 24) % 24;
  if (h >= TOWN_NOON_NAP_START_HOUR && h < TOWN_NOON_NAP_END_HOUR) return "nap";
  if (h >= TOWN_NIGHT_SLEEP_START_HOUR || h < TOWN_NIGHT_SLEEP_END_HOUR) return "sleep";
  return "none";
}

/**
 * 5-phase real-world day/night classification:
 * - `05:30–08:29` → `dawn`
 * - `08:30–16:59` → `day`
 * - `17:00–19:29` → `dusk`
 * - `19:30–21:29` → `evening`
 * - `21:30–05:29` → `night`
 */
export function dayPhaseForHour(townHour: number): TownDayPhase {
  const h = ((townHour % 24) + 24) % 24;
  if (h >= 5.5 && h < 8.5) return "dawn";
  if (h >= 8.5 && h < 17) return "day";
  if (h >= 17 && h < 19.5) return "dusk";
  if (h >= 19.5 && h < 21.5) return "evening";
  return "night";
}

/**
 * Real-world synchronized studio wall clock (Beijing local hours & minutes via `beijingParts`).
 * Accepts either `computeTownClock(nowMs)` or backwards-compatible `computeTownClock(clockAnchorMs, nowMs, dayCycleMs?)`.
 */
export function computeTownClock(nowMs: number): { townHour: number; townDay: number; dayPhase: TownDayPhase };
export function computeTownClock(
  clockAnchorMs: number,
  nowMs: number,
  dayCycleMs?: number,
): { townHour: number; townDay: number; dayPhase: TownDayPhase };
export function computeTownClock(
  firstMs: number,
  secondMs?: number,
  _dayCycleMs = TOWN_DAY_CYCLE_MS,
): { townHour: number; townDay: number; dayPhase: TownDayPhase } {
  const safeFirst = Number.isFinite(firstMs) ? firstMs : Date.now();
  const nowMs = secondMs === undefined ? safeFirst : (Number.isFinite(secondMs) ? secondMs : safeFirst);
  const anchorMs = safeFirst;

  const nowParts = beijingParts(nowMs);
  const rawHour = nowParts.hour + nowParts.minute / 60;
  const rounded = Math.round(rawHour * 10_000) / 10_000;
  const townHour = rounded >= 24 ? 0 : rounded;

  const anchorParts = beijingParts(anchorMs);
  const nowDayUtc = Date.UTC(nowParts.year, nowParts.month, nowParts.day);
  const anchorDayUtc = Date.UTC(anchorParts.year, anchorParts.month, anchorParts.day);
  const townDay = Math.max(1, Math.floor((nowDayUtc - anchorDayUtc) / 86_400_000) + 1);

  return {
    townHour,
    townDay,
    dayPhase: dayPhaseForHour(townHour),
  };
}

export function formatTownHour(townHour: number): string {
  const normalized = ((townHour % 24) + 24) % 24;
  const totalMin = Math.round(normalized * 60) % (24 * 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}
