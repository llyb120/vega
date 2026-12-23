import type { StickerKind } from "../../shared/employee-stickers";
import type { EffectiveMood, EmployeeBond, EmployeeSoul, PersonalityId } from "./soul";

/** Only short, self-contained social turns. A thank-you introducing a request isn't a social turn. */
const cues: Record<StickerKind, RegExp> = {
  cozy: /晚安|好梦|早点(?:睡|休息)|去睡了|睡啦|休息一下|睡觉去|明天见|good night|sweet dreams/i,
  cheer: /太棒了?|太好了|成功[了啦]|搞定[了啦]|过[了啦]|太赞了|做到[了啦]|赢[了啦]|好耶|庆祝|干得好|真棒|厉害|🥳|🎉|great job|we did it|well done|yay/i,
  laugh: /哈{2,}|笑死我?了?|太逗了|笑不活了|绷不住了|太好笑了|😂|🤣|\b(?:lol|lmao|(?:ha){2,})\b/i,
  thanks: /谢谢|多谢|感谢|辛苦|爱了|比心|抱抱|好暖|❤️?|🫶|thank(?:s| you)/i,
};
const matches: Record<StickerKind, RegExp> = {
  thanks: /客气|不用谢|不谢|没事|小事|小意思|别见外|举手之劳|应该的|荣幸|随时|能帮|帮上|有用就好|开心|收到|谢谢|喜欢|不辛苦|抱抱|比心|welcome|pleasure|happy to help/i,
  cheer: /耶|棒|太好|漂亮|成[啦了功]|过[啦了]|搞定|干杯|拿下|顺利|庆祝|开心|厉害|值得|不容易|我们|成功|恭喜|搞掂|赞|yes|did it|congrats|yay|great/i,
  laugh: /哈|笑|梗|乐|逗|绷不住|憋不住|好玩|离谱|haha|lol|funny/i,
  cozy: /晚安|早[点些]|睡|休息|好梦|明天见|明儿见|歇|night|dream|rest/i,
};
const socialWords = /(?:谢谢|感谢|多谢|辛苦|太棒|真棒|厉害|真的|终于|太好|真是|今天|今晚|咱们|我们|大家|你们|一起|也要|先去|早点|好好|这下|这个|这次|老板|朋友|小伙伴|哈+|嘿嘿|呀|啊|哇|哦|好|啦|嘻|你|我|真|太|了|呢|吧|咯|耶|哟|喽|嘛|哒|嗯|也|都|很|大|棒|的|得|去|要|先|可|[，。！!~～、,.…\s]|\p{Extended_Pictographic}|\uFE0F)+/gu;

export function socialCue(text: string): StickerKind | undefined {
  if (!text || text.length > 48 || /[\n\r？?]/.test(text)) return;
  // Consume the whole utterance, so "哈哈，还是崩了" and "谢谢，帮我…" can't slip through.
  let rest = text;
  let cue: StickerKind | undefined;
  for (const kind of ["cozy", "cheer", "laugh", "thanks"] as const) {
    if (cues[kind].test(text)) {
      cue ??= kind;
      rest = rest.replace(new RegExp(cues[kind], "gi"), "");
    }
  }
  if (cue && !rest.replace(socialWords, "")) return cue;
}

export function replyMatchesCue(kind: StickerKind, text: string) {
  if (!text || text.length > 84 || /[\n\r#<>{}\[\]：:？?`]|\p{Extended_Pictographic}/u.test(text)) return false;
  if (/但是|不过|只是|然而|抱歉|对不起|遗憾|失败|错[误了]|出错|报错|遗失|不[能可行对]|无法|问题(?!不大)|未能|风险|抱恙|生病|去世|难过|受伤|紧急|危险|安全|金钱|投资|账户|审批|任务|进度|执行|后台|正在|稍等|检查|处理|修复|提交|合[并入]|构建|部署|上传|下载|链接|代码|文件|命令|权限|派[发单]|表情包|\b(?:but|sorry|error|failed|cannot|issue|task|pr|bug|build)\b/i.test(text)) return false;
  return matches[kind].test(text);
}

export function stickerPreference(text: string): boolean | undefined {
  const clean = text.trim().replace(/[。！!~～]+$/u, "");
  if (/^(?:以后|接下来)?(?:请|你)?(?:不要|别|不用|禁止|停止)(?:再)?(?:给我)?(?:发|发给我|发送|用|使用)(?:任何)?(?:表情包|贴纸)(?:了|啦)?$/.test(clean)) return false;
  if (/^(?:以后|接下来)?(?:你)?(?:可以|允许|恢复|继续)(?:再|继续|偶尔)?(?:给我)?(?:发|发送|用|使用)(?:表情包|贴纸)(?:了|啦)?$/.test(clean)) return true;
}

// Personality adjusts enthusiasm for a fitting cue. It can never turn a goodnight into a joke.
const favorite: Record<PersonalityId, StickerKind> = {
  sunshine: "cheer", gentle_caretaker: "cozy", cheerful_joker: "laugh", loyal_puppy: "thanks",
  calm_mentor: "cozy", perfectionist: "cheer", minimalist_cool: "thanks", scholarly_nerd: "cheer",
  tsundere: "thanks", sarcastic_wit: "laugh", deadpan_funny: "laugh", rebellious_cat: "cozy",
  curious_spark: "cheer", poetic_dreamer: "cozy", dramatic_soul: "laugh", zen_chill: "cozy",
  workaholic_ace: "cheer", sly_fox: "laugh",
};

export function stickerChance(kind: StickerKind, soul: EmployeeSoul, bond: EmployeeBond, mood: EffectiveMood, now: number) {
  if (bond.stickersMuted || soul.traits.includes("emoji_none") || bond.lastSignal?.repeats) return 0;
  const familiarity = { hostile: 0, wary: 0, stranger: 0, acquaintance: 0.6, friendly: 0.85, trusted: 1, soulmate: 1.1 }[bond.stage];
  if (!familiarity || mood.valence < -3 || ["stressed", "defensive", "annoyed", "deflated", "bored", "lonely"].includes(mood.id)) return 0;
  if (kind === "laugh" && (bond.stage === "acquaintance" || mood.valence < 5)) return 0;
  if ((mood.id === "tired" && kind !== "cozy") || (mood.id === "flustered" && kind !== "thanks")) return 0;
  const last = bond.lastSticker;
  if (last) {
    const turns = bond.totalTurns - last.turn;
    if (turns <= 0) return 0; // The same turn must never reserve twice, even after a long retry.
    // A lull or a change of subject lets the next fitting reaction through.
    // Only suppress back-to-back stickers and rapid repeats of the same picture.
    const inBurst = now - last.at < 3 * 60_000;
    if (inBurst && (turns === 1 || (last.kind === kind && turns <= 3))) return 0;
  }
  const resonant = (kind === "cozy" && ["tired", "serene", "warm"].includes(mood.id)) ||
    (kind === "cheer" && ["proud", "excited"].includes(mood.id)) || (kind === "laugh" && mood.id === "playful") ||
    (kind === "thanks" && ["warm", "flustered"].includes(mood.id));
  return familiarity * (0.09 + soul.baseline.sociability * 0.13 + (favorite[soul.personality] === kind ? 0.10 : 0) +
    (soul.traits.includes("emoji_light") ? 0.04 : 0) + (resonant ? 0.07 : 0));
}
