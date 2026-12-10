// Shared pure UI helpers, visual metadata, and cached atlas loader for 「Vega 群聊空间 · Modern Office」.

import {
  TOWN_TROPHY_ICONS,
  TOWN_TROPHY_ICON_LABELS,
  TOWN_ZONE_LABELS,
  NPC_ACTIVITY_LABELS,
  VIVIDNESS_DAILY_TOKEN_CAPS,
  formatTownHour,
} from "../../shared/town-types";
import {
  OFFICE_ENGINE_STYLES,
  OFFICE_ENGINE_STYLE_META,
  OFFICE_ZONE_LABELS,
} from "../../shared/office-layout";
import { getPixelSprite } from "./pixel-avatar.js";
import { resolvePixelAvatar } from "../../shared/employee-avatars";
import { formatSleepScheduleRange } from "../../shared/sleep-schedule";

export {
  TOWN_TROPHY_ICONS,
  TOWN_TROPHY_ICON_LABELS,
  TOWN_ZONE_LABELS,
  OFFICE_ZONE_LABELS,
  OFFICE_ENGINE_STYLES,
  OFFICE_ENGINE_STYLE_META,
  NPC_ACTIVITY_LABELS,
  formatTownHour,
};

export const OFFICE_ARCHETYPE_SHORT_LABELS = Object.freeze({
  classic: "经典型",
  mirrored: "镜像工坊",
  atrium: "中庭双廊",
  panoramic: "全景窗台",
});

export const OFFICE_CAMERA_PRESETS = Object.freeze([
  { id: "overview", label: "全景", title: "工作室全景视角" },
  { id: "desks", label: "工位", title: "聚焦研发工位区" },
  { id: "strategy", label: "会议室", title: "聚焦玻璃战略室" },
  { id: "coffee", label: "咖啡吧", title: "聚焦意式咖啡吧" },
  { id: "bedroom", label: "卧室", title: "聚焦温馨卧室" },
]);

export const REST_STATE_META = Object.freeze({
  sleep: { label: "安睡中", shortLabel: "夜间安睡", icon: "🌙", longLabel: "正在卧室安睡", overflowLabel: "正在休闲区安睡" },
  nap: { label: "午休中", shortLabel: "午休小憩", icon: "😴", longLabel: "正在午休小憩", overflowLabel: "正在休闲区小憩" },
});

export function getBedLabel(bedId) {
  const s = String(bedId || "").trim();
  const m = s.match(/^bed_(\d+)$/);
  return m ? `${m[1]}号床` : "";
}

export function getRestStateMeta(restState) {
  return REST_STATE_META[restState] || null;
}

export function formatScheduledRestBadge(scheduledRest) {
  if (scheduledRest === "nap") return "😴 午休时段";
  if (scheduledRest === "sleep") return "🌙 夜间休息";
  return "";
}

export function formatNpcRestBadge(npc) {
  if (!npc || npc.sleeping) return "";
  const meta = getRestStateMeta(npc.restState);
  if (!meta) return "";
  const bedLabel = getBedLabel(npc.bedId);
  if (bedLabel) {
    return `${meta.icon} ${meta.longLabel}（${bedLabel}）`;
  }
  return `${meta.icon} ${meta.overflowLabel}`;
}

export function formatNpcSleepStatus(npc) {
  if (!npc || !npc.sleeping) return "";
  const bedLabel = getBedLabel(npc.bedId);
  const base = bedLabel
    ? `🌙 正在卧室安睡（${bedLabel}）`
    : npc.zone === "residence"
      ? "🌙 正在休闲区安睡"
      : "🌙 正在卧室安睡";
  if (npc.sleepSource === "schedule") {
    const range = formatSleepScheduleRange(npc.sleepSchedule);
    return range ? `${base} · 定时睡眠 ${range}` : `${base} · 定时睡眠中`;
  }
  return base;
}

export function formatNpcSleepPill(npc) {
  if (!npc || !npc.sleeping) return "";
  if (npc.sleepSource === "schedule") {
    const range = formatSleepScheduleRange(npc.sleepSchedule);
    return range ? `定时睡眠 ${range}` : "定时睡眠中";
  }
  return "睡眠中";
}

export function getOfficeArchetypeShortLabel(archetypeId) {
  return OFFICE_ARCHETYPE_SHORT_LABELS[archetypeId] || "经典型";
}

export function formatOfficeFloorplanLabel(layout) {
  if (!layout) return "北欧原木 · 经典型";
  const themeLabel = layout.theme?.label || "北欧原木";
  const archShort = getOfficeArchetypeShortLabel(layout.archetypeId);
  return `${themeLabel} · ${archShort}`;
}

export const TOWN_DAY_PHASES = Object.freeze({
  dawn: { label: "拂晓", icon: "🌅", tint: "#f0a341" },
  day: { label: "白昼", icon: "☀️", tint: "#2860e1" },
  dusk: { label: "黄昏", icon: "🌇", tint: "#d97706" },
  evening: { label: "暮色", icon: "🌆", tint: "#7c5ce6" },
  night: { label: "星夜", icon: "🌙", tint: "#4f6db8" },
});

export const TOWN_WEATHER_META = Object.freeze({
  sparkle_sun: { label: "晴空万里", short: "晴空", icon: "✨" },
  sun: { label: "晴朗暖阳", short: "暖阳", icon: "☀️" },
  partly_cloudy: { label: "多云转晴", short: "多云", icon: "⛅" },
  breeze: { label: "微风习习", short: "微风", icon: "🍃" },
  cloudy: { label: "多云偏阴", short: "阴云", icon: "☁️" },
  overcast_mist: { label: "薄雾轻岚", short: "薄雾", icon: "🌫️" },
  drizzle: { label: "毛毛细雨", short: "细雨", icon: "🌦️" },
  rain: { label: "窗外小雨", short: "小雨", icon: "🌧️" },
  thunder: { label: "雷阵雨", short: "雷雨", icon: "⛈️" },
  snow: { label: "飘雪微凉", short: "飘雪", icon: "❄️" },
  sakura_wind: { label: "樱风拂窗", short: "樱风", icon: "🌸" },
  rainbow_clear: { label: "雨后彩虹", short: "彩虹", icon: "🌈" },
  storm_fog: { label: "信号迷雾", short: "迷雾", icon: "🌫️" },
});

const WEATHER_REPLACE_ENTRIES = Object.freeze(
  Object.entries(TOWN_WEATHER_META).sort(([a], [b]) => b.length - a.length),
);

export const RESIDENT_MODE_OPTIONS = Object.freeze([
  { id: "auto", label: "智能", desc: "<3 成员显示全部常驻角色，≥3 仅留咖啡师值守吧台" },
  { id: "all", label: "全部", desc: "常驻显示咖啡师老麦、行政星璃与内勤阿羽" },
  { id: "off", label: "隐藏", desc: "仅显示你的团队成员" },
]);

export const TOWN_EMOTE_GLYPHS = Object.freeze({
  heart: "❤️",
  alert: "❗",
  question: "❓",
  idea: "💡",
  coffee: "☕",
  zzz: "💤",
  fire: "🔥",
  sparkle: "✨",
  music: "🎵",
  sweat: "💦",
});

export const VIVIDNESS_OPTIONS = Object.freeze([
  {
    id: "standard",
    label: "标准日常",
    badge: "推荐",
    cap: VIVIDNESS_DAILY_TOKEN_CAPS.standard,
    capLabel: "48K/日（推荐）",
    desc: "优先轻量模型生成自然生活闲聊与偶遇对戏（48K/日，离屏自动 0 Token）",
  },
  {
    id: "vivid",
    label: "高活态剧场",
    badge: "",
    cap: VIVIDNESS_DAILY_TOKEN_CAPS.vivid,
    capLabel: "100K/日",
    desc: "高频多轮 AI 茶水间闲聊、生活互怼与工作室简报（100K/日，离屏 0 Token）",
  },
  {
    id: "eco",
    label: "轻省微动",
    badge: "",
    cap: VIVIDNESS_DAILY_TOKEN_CAPS.eco,
    capLabel: "20K/日",
    desc: "低频点缀式 AI 短互动，其余走本地生活模板（20K/日）",
  },
  {
    id: "off",
    label: "纯零 Token",
    badge: "0 消耗",
    cap: 0,
    capLabel: "0 消耗",
    desc: "仅跑零 Token 空间漫游、28 组个人生活剧集与常驻角色问候",
  },
]);

export const CHRONICLE_KIND_META = Object.freeze({
  work: { label: "团队交付", icon: "📋", tone: "blue" },
  social: { label: "茶水间趣闻", icon: "☕", tone: "rose" },
  event: { label: "工作室动态", icon: "✨", tone: "amber" },
  quirk: { label: "日常瞬间", icon: "💡", tone: "teal" },
  side_quest: { label: "工作室花絮", icon: "📝", tone: "sage" },
});

const STUDIO_ACTIVITY_LABELS = Object.freeze({
  sit_coffee: "在咖啡吧品尝手冲",
  browse_board: "在玻璃战略室浏览看板",
  chat_pair: "在茶水间结伴闲聊",
  watch_fireworks: "在全景窗台欣赏烟火",
  sleep: "正在卧室安睡",
  nap: "正在午休小憩",
});

export function resolveGroupDisplayName(group, snapshot) {
  return String(group?.name || snapshot?.groupName || "").trim();
}

export function formatTownEntryLoadingText(groupName) {
  const name = String(groupName || "").trim();
  return name ? `正在进入 ${name}…` : "正在进入…";
}

export function getZoneLabel(zone) {
  return OFFICE_ZONE_LABELS[zone] || TOWN_ZONE_LABELS[zone] || "办公区";
}

export function getActivityLabel(activity) {
  return STUDIO_ACTIVITY_LABELS[activity] || NPC_ACTIVITY_LABELS[activity] || "正在空间漫步";
}

export function getWeatherInfo(weather) {
  return TOWN_WEATHER_META[weather] || TOWN_WEATHER_META.sun;
}

/** Human-friendly weather summary for Morning Chronicle (replaces raw weather enum IDs like "partly_cloudy"). */
export function formatChronicleWeather(raw) {
  const text = String(raw || "").trim();
  if (!text) return `${TOWN_WEATHER_META.sun.icon} ${TOWN_WEATHER_META.sun.label}`;
  if (TOWN_WEATHER_META[text]) {
    const info = TOWN_WEATHER_META[text];
    return `${info.icon} ${info.label}`;
  }
  let replaced = text;
  for (const [id, info] of WEATHER_REPLACE_ENTRIES) {
    if (replaced.includes(id)) {
      replaced = replaced.replaceAll(id, `${info.icon} ${info.label}`);
    }
  }
  return replaced;
}

export function getDayPhaseInfo(phase) {
  return TOWN_DAY_PHASES[phase] || TOWN_DAY_PHASES.day;
}

export function getRoleTitle(avatar, employeeId) {
  const resolved = resolvePixelAvatar(avatar, employeeId || "");
  const sprite = getPixelSprite(resolved.role);
  return sprite?.name || sprite?.label || "团队成员";
}

export function getPixelPropsForAvatar(avatar, employeeId) {
  const resolved = resolvePixelAvatar(avatar, employeeId || "");
  return { role: resolved.role, hex: resolved.hex };
}

export function formatShortTownDate(ts) {
  if (!ts) return "";
  try {
    const d = new Date(ts);
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    const h = String(d.getHours()).padStart(2, "0");
    const min = String(d.getMinutes()).padStart(2, "0");
    return `${m}-${day} ${h}:${min}`;
  } catch {
    return "";
  }
}

export function formatRelativeAge(ts) {
  if (!ts) return "";
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "刚刚";
  if (mins < 60) return `${mins} 分钟前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} 小时前`;
  const days = Math.floor(hrs / 24);
  return `${days} 天前`;
}

/** Detect serious work/error context so 3x portrait locks into calm listening mode. */
export function isSeriousContextText(text) {
  const s = String(text || "");
  if (!s) return false;
  return /报错|异常|崩溃|故障|事故|紧急|线上|生产环境|回滚|修复|error|exception|stack\s*trace|traceback|50[0234]|40[134]|bug|fix|panic|segfault|```/i.test(s);
}

// Shared module-level cache for `/town/town-atlas.json` + `/town/town-atlas.png` (used by Trophy modal 16px icons)
let atlasPromise = null;
let cachedAtlas = null;

export function loadTownAtlas() {
  if (cachedAtlas) return Promise.resolve(cachedAtlas);
  if (atlasPromise) return atlasPromise;
  atlasPromise = (async () => {
    try {
      const resp = await fetch("/town/town-atlas.json", { cache: "force-cache" });
      if (!resp.ok) throw Error(`Atlas HTTP ${resp.status}`);
      const data = await resp.json();
      const imageUrl = data?.image || "/town/town-atlas.png";
      let image = null;
      if (typeof Image !== "undefined") {
        image = await new Promise((resolve) => {
          const img = new Image();
          img.decoding = "async";
          img.onload = () => resolve(img);
          img.onerror = () => resolve(null);
          img.src = imageUrl;
        });
      }
      cachedAtlas = { data, image, url: imageUrl };
      return cachedAtlas;
    } catch {
      atlasPromise = null;
      return { data: null, image: null, url: "/town/town-atlas.png" };
    }
  })();
  return atlasPromise;
}

/** Compute crisp CSS sprite-sheet styles for a 16x16 trophy icon scaled to `size` px. */
export function trophySpriteStyle(atlasData, iconId, size = 48) {
  const rect = atlasData?.trophies?.[iconId];
  const sheetW = atlasData?.width || 512;
  const sheetH = atlasData?.height || 336;
  if (!rect) return null;
  const scale = size / (rect.w || 16);
  return {
    width: `${size}px`,
    height: `${size}px`,
    backgroundImage: `url(${atlasData?.image || "/town/town-atlas.png"})`,
    backgroundRepeat: "no-repeat",
    backgroundSize: `${Math.round(sheetW * scale)}px ${Math.round(sheetH * scale)}px`,
    backgroundPosition: `-${Math.round(rect.x * scale)}px -${Math.round(rect.y * scale)}px`,
    imageRendering: "pixelated",
  };
}

export const TOWN_SNAPSHOT_CACHE_MAX = 24;

/**
 * Create a bounded LRU Map cache for `/town/snapshot` SWR hydration.
 * Keeps up to `maxEntries` (default 24) most recently used groups in memory.
 */
export function createTownSnapshotCache(maxEntries = TOWN_SNAPSHOT_CACHE_MAX) {
  const limit = Number.isFinite(Number(maxEntries)) && Number(maxEntries) > 0
    ? Math.floor(Number(maxEntries))
    : TOWN_SNAPSHOT_CACHE_MAX;
  const map = new Map();

  function normalizeKey(groupId) {
    return String(groupId || "").trim();
  }

  return {
    get(groupId) {
      const key = normalizeKey(groupId);
      if (!key || !map.has(key)) return null;
      const entry = map.get(key);
      // Touch for true LRU ordering
      map.delete(key);
      map.set(key, entry);
      return entry;
    },
    set(groupId, snapshot) {
      const key = normalizeKey(groupId);
      if (!key || !snapshot || typeof snapshot !== "object") return null;
      if (map.has(key)) map.delete(key);
      map.set(key, snapshot);
      while (map.size > limit) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
      return snapshot;
    },
    patch(groupId, updater) {
      const key = normalizeKey(groupId);
      if (!key || !map.has(key)) return null;
      const current = map.get(key);
      const next = typeof updater === "function" ? updater(current) : updater;
      if (!next || typeof next !== "object") return current;
      map.delete(key);
      map.set(key, next);
      return next;
    },
    has(groupId) {
      const key = normalizeKey(groupId);
      return Boolean(key && map.has(key));
    },
    delete(groupId) {
      const key = normalizeKey(groupId);
      if (!key) return false;
      return map.delete(key);
    },
    clear() {
      map.clear();
    },
    keys() {
      return [...map.keys()];
    },
    get size() {
      return map.size;
    },
  };
}

/** Shared module-level SWR cache so switching back to a visited group renders immediately. */
export const townSnapshotCache = createTownSnapshotCache(TOWN_SNAPSHOT_CACHE_MAX);

/**
 * Deterministic, order-independent signature of a group's employee roster (`id:sleeping`).
 * Returns `null` when `group` is unhydrated (`null`, mismatched `groupId`, or summary without `employees`).
 */
export function buildGroupEmployeesSignature(group, groupId = "") {
  if (!group || typeof group !== "object") return null;
  const expectedGid = String(groupId || "").trim();
  const actualGid = String(group.id || "").trim();
  if (expectedGid && actualGid && actualGid !== expectedGid) return null;
  if (!Array.isArray(group.employees)) return null;
  const entries = [];
  for (let i = 0; i < group.employees.length; i++) {
    const e = group.employees[i];
    const id = String(e?.id ?? e?.employeeId ?? "").trim();
    if (!id) continue;
    entries.push(`${id}:${e.sleeping ? 1 : 0}`);
  }
  entries.sort();
  return entries.join(",");
}

/**
 * Decide whether an update to `props.group?.employees` should trigger a fresh `/town/snapshot` fetch.
 * Suppresses redundant fetches during `null -> initial group` hydration and preserves in-flight requests.
 * @param {{
 *   groupId?: string | null,
 *   prevSig?: string | null,
 *   nextSig?: string | null,
 *   snapshotInFlight?: boolean,
 *   snapshotSig?: string | null,
 * }} opts
 */
export function shouldRefetchSnapshotForEmployees({
  groupId,
  prevSig = null,
  nextSig = null,
  snapshotInFlight = false,
  snapshotSig = null,
}) {
  if (!groupId) return false;
  if (nextSig === null) return false;
  if (prevSig === null) {
    if (snapshotInFlight) return false;
    if (snapshotSig === null || snapshotSig === nextSig) return false;
    return true;
  }
  return nextSig !== prevSig;
}
