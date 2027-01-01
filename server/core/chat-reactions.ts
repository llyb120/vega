import { legacyStickerKind, type LegacyStickerKind, type StickerKind } from "../../shared/employee-stickers";
import type { EmployeeBond } from "./soul";

/** Only short, self-contained social turns. A thank-you introducing a request isn't a social turn. */
const cues: Record<LegacyStickerKind, RegExp> = {
  cozy: /晚安|好梦|早点(?:睡|休息)|去睡了|睡啦|休息一下|睡觉去|明天见|good night|sweet dreams/i,
  cheer: /太棒了?|太好了|成功[了啦]|搞定[了啦]|过[了啦]|太赞了|做到[了啦]|赢[了啦]|好耶|庆祝|干得好|真棒|厉害|🥳|🎉|great job|we did it|well done|yay/i,
  laugh: /哈{2,}|笑死我?了?|太逗了|笑不活了|绷不住了|太好笑了|😂|🤣|\b(?:lol|lmao|(?:ha){2,})\b/i,
  thanks: /谢谢|多谢|感谢|辛苦|爱了|比心|抱抱|好暖|❤️?|🫶|thank(?:s| you)/i,
};
const socialWords = /(?:谢谢|感谢|多谢|辛苦|太棒|真棒|厉害|真的|终于|太好|真是|今天|今晚|咱们|我们|大家|你们|一起|也要|先去|早点|好好|这下|这个|这次|老板|朋友|小伙伴|哈+|嘿嘿|呀|啊|哇|哦|好|啦|嘻|你|我|真|太|了|呢|吧|咯|耶|哟|喽|嘛|哒|嗯|也|都|很|大|棒|的|得|去|要|先|可|[，。！!~～、,.…\s]|\p{Extended_Pictographic}|\uFE0F)+/gu;

export function socialCue(text: string): LegacyStickerKind | undefined {
  if (!text || text.length > 48 || /[\n\r？?]/.test(text)) return;
  // Consume the whole utterance, so "哈哈，还是崩了" and "谢谢，帮我…" can't slip through.
  let rest = text;
  let cue: LegacyStickerKind | undefined;
  for (const kind of ["cozy", "cheer", "laugh", "thanks"] as const) {
    if (cues[kind].test(text)) {
      cue ??= kind;
      rest = rest.replace(new RegExp(cues[kind], "gi"), "");
    }
  }
  if (cue && !rest.replace(socialWords, "")) return cue;
}

/** A standalone gesture must cover the whole request, not praise introducing a work item. */
export function standaloneStickerTurn(text: string): boolean {
  const s = text.trim();
  return !!socialCue(s) || /^(?:棒|赞|好耶|耶+|你好|您好|嗨+|早安|早上好|晚上好|再见|拜拜|hi|hello|bye|nice|awesome|(?:请)?(?:给我)?(?:发|来)(?:一[个张])?(?:贴纸|表情包))[！!。~～\s]*$/iu.test(s) ||
    /^(?:[👍👏🎉🥳🤣😂❤🥰🤗👋😁🙌✨💪😊🎊⭐🌟][\uFE0F\u{1F3FB}-\u{1F3FF}]*){1,8}$/u.test(s);
}

export function stickerPreference(text: string): boolean | undefined {
  const clean = text.trim().replace(/[。！!~～]+$/u, "");
  if (/^(?:以后|接下来)?(?:请|你)?(?:不要|别|不用|禁止|停止)(?:再)?(?:给我)?(?:发|发给我|发送|用|使用)(?:任何)?(?:表情包|贴纸)(?:了|啦)?$/.test(clean)) return false;
  if (/^(?:以后|接下来)?(?:你)?(?:可以|允许|恢复|继续)(?:再|继续|偶尔)?(?:给我)?(?:发|发送|用|使用)(?:表情包|贴纸)(?:了|啦)?$/.test(clean)) return true;
}

/** Timing suppresses only bursts, never requires a daily quota, friendship tier or a second lottery. */
export function stickerAllowed(kind: StickerKind, bond: EmployeeBond, now: number) {
  if (bond.stickersMuted || bond.lastSignal?.repeats) return false;
  const last = bond.lastSticker;
  if (!last) return true;
  const turns = bond.totalTurns - last.turn;
  return turns > 0 && !(now - last.at < 3 * 60_000 && (turns === 1 || (legacyStickerKind(last.kind) === legacyStickerKind(kind) && turns <= 3)));
}
