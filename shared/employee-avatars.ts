import { RECOVERED_AVATAR_SERIES } from "./employee-avatar-series-data";

/** Legacy zodiac presets: no longer offered in the picker, but stored values keep rendering. */
export const ZODIAC_AVATARS = [
  { id: "aries", name: "白羊座" }, { id: "taurus", name: "金牛座" },
  { id: "gemini", name: "双子座" }, { id: "cancer", name: "巨蟹座" },
  { id: "leo", name: "狮子座" }, { id: "virgo", name: "处女座" },
  { id: "libra", name: "天秤座" }, { id: "scorpio", name: "天蝎座" },
  { id: "sagittarius", name: "射手座" }, { id: "capricorn", name: "摩羯座" },
  { id: "aquarius", name: "水瓶座" }, { id: "pisces", name: "双鱼座" },
] as const;

/** Legacy bot shapes: no longer offered in the picker; stored `bot:<shape>:<color>` values map cleanly onto pixel citizens. */
export const BOT_AVATAR_SHAPES = [
  { id: "round", name: "圆团" }, { id: "cloud", name: "云朵" }, { id: "tile", name: "方块" },
  { id: "sparkle", name: "星芒" }, { id: "clover", name: "四叶" }, { id: "chonk", name: "胖墩" },
  { id: "flower", name: "花朵" }, { id: "drop", name: "水滴" }, { id: "bean", name: "豆子" },
  { id: "triangle", name: "三角" }, { id: "gem", name: "宝石" }, { id: "cog", name: "齿轮" },
  { id: "hexagon", name: "六边" }, { id: "apple", name: "苹果" }, { id: "star", name: "星星" },
  { id: "heart", name: "爱心" }, { id: "blob", name: "软糖" }, { id: "ghost", name: "幽灵" },
] as const;

export type PixelGender = "male" | "female";

export const PIXEL_AVATAR_GENDERS = [
  { id: "all", name: "全部" },
  { id: "female", name: "女生" },
  { id: "male", name: "男生" },
] as const;

/** Pixel citizen roles across genders and professions; 64×64 sprites & 5 per-role whimsical animation sets live in web/src/pixel-avatar.js. */
export const BASE_PIXEL_AVATAR_ROLES = [
  { id: "coder", name: "程序员", gender: "male" as PixelGender, action: "键盘起火啦", actions: ["键盘起火啦", "咖啡升天", "玄学求通过", "蓝屏魂飞", "橡皮鸭捉虫"] as const, defaultColor: "blue" },
  { id: "doctor", name: "医生", gender: "female" as PixelGender, action: "听诊蹦迪", actions: ["听诊蹦迪", "天书狂草", "巨型糖丸", "爱之电击", "续命吊瓶"] as const, defaultColor: "teal" },
  { id: "chef", name: "厨师", gender: "male" as PixelGender, action: "颠锅炒星星", actions: ["颠锅炒星星", "撒盐撒出雪", "中华小当家", "无影雕萝卜", "帽里藏小猫"] as const, defaultColor: "orange" },
  { id: "artist", name: "画家", gender: "female" as PixelGender, action: "甩笔彩虹雨", actions: ["甩笔彩虹雨", "灵感撞飞帽", "调色变魔术", "灵魂简笔画", "颜料变猫胡"] as const, defaultColor: "pink" },
  { id: "scientist", name: "科学家", gender: "female" as PixelGender, action: "药水长蘑菇", actions: ["药水长蘑菇", "镜片反白光", "炸出毛绒头", "迷你口袋版", "公式飘成河"] as const, defaultColor: "purple" },
  { id: "astronaut", name: "宇航员", gender: "male" as PixelGender, action: "失重翻跟头", actions: ["失重翻跟头", "太空钓鱼乐", "背包喷彩虹", "外星碰拳礼", "月球太空步"] as const, defaultColor: "sky" },
  { id: "barista", name: "咖啡师", gender: "female" as PixelGender, action: "拉花拉出猫", actions: ["拉花拉出猫", "咖啡豆蹦迪", "圣光手冲壶", "奶泡变云朵", "浓缩瞬间醒"] as const, defaultColor: "brown" },
  { id: "detective", name: "侦探", gender: "male" as PixelGender, action: "放大镜找猫", actions: ["放大镜找猫", "真相只有一个", "问号排排站", "泡泡烟斗术", "秒戴假胡子"] as const, defaultColor: "amber" },
  { id: "musician", name: "音乐家", gender: "female" as PixelGender, action: "吉他弹飞音", actions: ["吉他弹飞音", "耳机摇摆魂", "电吉他召唤", "飙高音震云", "节奏摇摇乐"] as const, defaultColor: "red" },
  { id: "firefighter", name: "消防员", gender: "male" as PixelGender, action: "水炮变彩虹", actions: ["水炮变彩虹", "头盔迪斯科", "浓烟里吃面", "云梯摘星星", "泡沫堆雪人"] as const, defaultColor: "red" },
  { id: "teacher", name: "教师", gender: "female" as PixelGender, action: "头顶巨灯泡", actions: ["头顶巨灯泡", "书页变纸鹤", "暴风贴红花", "粉笔神射手", "推镜发圣光"] as const, defaultColor: "green" },
  { id: "gardener", name: "园丁", gender: "male" as PixelGender, action: "浇水长巨花", actions: ["浇水长巨花", "修剪变小鸭", "蝴蝶偷草帽", "拔出巨萝卜", "洒水造彩虹"] as const, defaultColor: "green" },
  { id: "photographer", name: "摄影师", gender: "female" as PixelGender, action: "闪光变墨镜", actions: ["闪光变墨镜", "蹲姿找机位", "看片冒星星", "连拍飘胶卷", "比耶自拍光"] as const, defaultColor: "black" },
  { id: "courier", name: "骑士", gender: "male" as PixelGender, action: "风火轮送达", actions: ["风火轮送达", "扫码出烟花", "五星好评雨", "杂技顶高箱", "按铃叫醒猫"] as const, defaultColor: "amber" },
  { id: "wizard", name: "魔法师", gender: "female" as PixelGender, action: "星阵召彩虹", actions: ["星阵召彩虹", "魔球变泡泡", "帽尖放烟花", "失手变青蛙", "扫帚慢悠飞"] as const, defaultColor: "purple" },
  { id: "athlete", name: "运动员", gender: "male" as PixelGender, action: "指尖转火球", actions: ["指尖转火球", "弹跳摘云朵", "捧杯下彩带", "慢动作暴扣", "爆气变太阳"] as const, defaultColor: "orange" },
  { id: "pilot", name: "机长", gender: "female" as PixelGender, action: "墨镜反星光", actions: ["墨镜反星光", "纸飞机冲天", "塔台报天气", "云海兜个风", "稳如老机长"] as const, defaultColor: "blue" },
  { id: "mechanic", name: "工程师", gender: "male" as PixelGender, action: "扳手拧星星", actions: ["扳手拧星星", "齿轮奏交响", "一敲就修好", "电钻雕爱心", "机油画腮红"] as const, defaultColor: "gray" },
  { id: "baker", name: "烘焙师", gender: "female" as PixelGender, action: "堆出三层塔", actions: ["堆出三层塔", "打发云朵霜", "面包香起飞", "甩饼飞上天", "糖粉变雪人"] as const, defaultColor: "pink" },
  { id: "ninja", name: "忍者", gender: "male" as PixelGender, action: "手里剑折纸", actions: ["手里剑折纸", "烟雾遁喝茶", "影分身猜拳", "替身变萌桩", "火球烤红薯"] as const, defaultColor: "red" },
] as const;

/** A series filters the picker only; the stored avatar remains the original pixel:<role>:<color> wire value. */
export const PIXEL_AVATAR_SERIES = [
  { id: "base", name: "基础系列", roles: BASE_PIXEL_AVATAR_ROLES },
  ...RECOVERED_AVATAR_SERIES,
] as const;

export const PIXEL_AVATAR_ROLES = [
  ...BASE_PIXEL_AVATAR_ROLES,
  ...RECOVERED_AVATAR_SERIES[0].roles,
  ...RECOVERED_AVATAR_SERIES[1].roles,
  ...RECOVERED_AVATAR_SERIES[2].roles,
] as const;

export const BOT_AVATAR_COLORS = [
  { id: "black", name: "黑色", hex: "#1d1d21" }, { id: "brown", name: "棕色", hex: "#94603d" },
  { id: "red", name: "红色", hex: "#f2374a" }, { id: "orange", name: "橙色", hex: "#ff6b25" },
  { id: "amber", name: "琥珀", hex: "#ffa424" }, { id: "green", name: "绿色", hex: "#1cc46f" },
  { id: "teal", name: "青色", hex: "#0fb4a3" }, { id: "blue", name: "蓝色", hex: "#3878fb" },
  { id: "purple", name: "紫色", hex: "#9b4ff0" }, { id: "pink", name: "粉色", hex: "#f2389d" },
  { id: "gray", name: "灰色", hex: "#7c7c84" }, { id: "sky", name: "天蓝", hex: "#30b4f0" },
] as const;

export const PIXEL_AVATAR_COLORS = BOT_AVATAR_COLORS;

export type BotAvatar = { shape: string; color: string; hex: string };
export type PixelAvatar = { role: string; color: string; hex: string; gender: PixelGender };

function fnv1a(seed: string) {
  let hash = 2166136261;
  for (const char of seed) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
  return hash;
}

/** `pixel:<role>:<color>` → parts, or undefined for anything else. */
export function parsePixelAvatar(value: unknown): PixelAvatar | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^pixel:([a-z]+):([a-z]+)$/.exec(value);
  if (!match) return undefined;
  const role = PIXEL_AVATAR_ROLES.find((item) => item.id === match[1]);
  const color = PIXEL_AVATAR_COLORS.find((item) => item.id === match[2]);
  return role && color ? { role: role.id, color: color.id, hex: color.hex, gender: role.gender } : undefined;
}

export function pixelAvatarPreset(role: string, color: string) {
  return `pixel:${role}:${color}`;
}

/** Stable pixel citizen used when an employee has no explicit preset. */
export function defaultPixelAvatar(seed = ""): PixelAvatar {
  const hash = fnv1a(seed);
  // Preserve the exact avatar of existing employees with an empty stored preset.
  const role = BASE_PIXEL_AVATAR_ROLES[hash % BASE_PIXEL_AVATAR_ROLES.length];
  const color = PIXEL_AVATAR_COLORS[(hash >>> 8) % PIXEL_AVATAR_COLORS.length];
  return { role: role.id, color: color.id, hex: color.hex, gender: role.gender };
}

/** `bot:<shape>:<color>` → legacy parts, or undefined for anything else. */
export function parseBotAvatar(value: unknown): BotAvatar | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^bot:([a-z]+):([a-z]+)$/.exec(value);
  if (!match || !BOT_AVATAR_SHAPES.some(shape => shape.id === match[1])) return undefined;
  const color = BOT_AVATAR_COLORS.find(color => color.id === match[2]);
  return color && { shape: match[1], color: color.id, hex: color.hex };
}

export function botAvatarPreset(shape: string, color: string) {
  return `bot:${shape}:${color}`;
}

export function defaultBotAvatar(seed = ""): BotAvatar {
  const hash = fnv1a(seed);
  const shape = BOT_AVATAR_SHAPES[hash % BOT_AVATAR_SHAPES.length].id;
  const color = BOT_AVATAR_COLORS[(hash >>> 8) % BOT_AVATAR_COLORS.length];
  return { shape, color: color.id, hex: color.hex };
}

/** Resolve any stored avatar (pixel preset, legacy bot preset, or empty default) to a pixel citizen. */
export function resolvePixelAvatar(value: unknown, seed = ""): PixelAvatar {
  const pixel = parsePixelAvatar(value);
  if (pixel) return pixel;
  const legacy = parseBotAvatar(value);
  if (legacy) {
    const index = BOT_AVATAR_SHAPES.findIndex((shape) => shape.id === legacy.shape);
    const role = BASE_PIXEL_AVATAR_ROLES[Math.max(0, index) % BASE_PIXEL_AVATAR_ROLES.length];
    return { role: role.id, color: legacy.color, hex: legacy.hex, gender: role.gender };
  }
  return defaultPixelAvatar(seed);
}

export function isAvatarPreset(value: unknown): value is string {
  return typeof value === "string" && (
    value === "" ||
    ZODIAC_AVATARS.some(avatar => value === "zodiac:" + avatar.id) ||
    !!parseBotAvatar(value) ||
    !!parsePixelAvatar(value)
  );
}

/** Image URL for raster avatars; empty for default, pixel and legacy bot avatars, which render as inline SVG. */
export function employeeAvatarURL(employeeId?: string, avatar?: string) {
  if (!avatar) return "";
  if (avatar.startsWith("zodiac:") && isAvatarPreset(avatar)) return "/avatars/zodiac/" + avatar.slice(7) + ".webp";
  if (employeeId && /^(?:avatar|blob)-[a-f\d]{32}$/.test(avatar)) return `/api/employees/${encodeURIComponent(employeeId)}/avatar?v=${avatar}`;
  return "";
}

/** A user's uploaded avatar (avatar/blob id from /bootstrap or a group view); "" shows the initial instead. */
export function userAvatarURL(userId?: string, avatar?: string) {
  return userId && avatar && /^(?:avatar|blob)-[a-f\d]{32}$/.test(avatar) ? `/api/avatars/users/${encodeURIComponent(userId)}?v=${avatar}` : "";
}

/** 白字盖在这个填色上的对比度（WCAG）。用户气泡不用黑字，亮色只能压暗到白字可读。 */
function onWhite(hex: string) {
  const [r, g, b] = [1, 3, 5].map(at => Number.parseInt(hex.slice(at, at + 2), 16) / 255)
    .map(value => value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05);
}

/** A chosen avatar color as a fill plus its ink: bubbles always use white text, so a bright fill is deepened only as far as 4.5:1 needs. */
export function bubbleTint(hex: string) {
  const dim = (amount: number) => "#" + hex.slice(1).replace(/../g, (pair) => Math.round(Number.parseInt(pair, 16) * amount).toString(16).padStart(2, "0"));
  for (let amount = 1; amount > 0.4; amount -= 0.02) {
    const fill = amount === 1 ? hex : dim(amount);
    if (onWhite(fill) >= 4.5) return { fill, ink: "#fff" };
  }
  return { fill: dim(0.4), ink: "#fff" };
}

/** The fill and ink of my own message bubbles inside one employee's chat: that employee's avatar color, deepened only enough for white text. */
export function avatarBubble(avatar: unknown, seed = "") {
  return bubbleTint(resolvePixelAvatar(avatar, seed).hex);
}
