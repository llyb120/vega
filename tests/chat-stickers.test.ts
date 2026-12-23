import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { PIXEL_AVATAR_ROLES } from "../shared/employee-avatars";
import { chatStickerImage, STICKER_KINDS } from "../shared/employee-stickers";
import { replyMatchesCue, socialCue, stickerChance, stickerPreference } from "../server/core/chat-reactions";
import { Store } from "../server/core/store";
import {
  SOUL_KIND, BOND_KIND, bondStorageId, peerKeyForUser, createBond, rollSoul, PERSONALITIES,
  ensureBond, ensureSoul, observeUserMessage, reserveChatSticker, analyzeMessageSignals,
  buildHiddenToneHint, observeTaskOutcome, resolveEffectiveMood,
} from "../server/core/soul";

const now = Date.parse("2026-12-18T10:00:00+08:00");
const employeeId = "test", ownerId = "owner";
const soul = { ...rollSoul(employeeId, now), personality: "cheerful_joker" as const, traits: [],
  baseline: PERSONALITIES.cheerful_joker.baseline, mood: { valence: 14, arousal: 12, updatedAt: now } };

test("all four die-cut reactions for every citizen are distinct and local", async () => {
  const hashes = new Set();
  for (const role of PIXEL_AVATAR_ROLES) for (const kind of STICKER_KINDS) {
    const image = chatStickerImage({ role: role.id, kind });
    assert.ok(image?.alt.includes(role.name));
    const data = await readFile(new URL("../web/public" + image!.src, import.meta.url));
    const info = await sharp(data).metadata();
    assert.deepEqual([info.width, info.height, info.hasAlpha, info.format], [256, 256, true, "webp"]);
    hashes.add(createHash("sha256").update(data).digest("hex"));
  }
  assert.equal(hashes.size, 80);
  assert.equal(chatStickerImage({ role: "../outside", kind: "thanks" } as any), undefined);
  assert.equal(chatStickerImage({ role: "chef", kind: "__proto__" } as any), undefined);
});

test("only a complete social exchange can invite a reaction", () => {
  for (const [user, bot, kind] of [
    ["今天辛苦啦，谢谢你！", "能帮上忙就好。", "thanks"],
    ["终于搞定了！", "耶，拿下！", "cheer"],
    ["哈哈哈，笑死我了", "哈哈，我自己都没绷住。", "laugh"],
    ["谢谢啦，晚安", "晚安，做个好梦。", "cozy"],
    ["good night!", "Sweet dreams!", "cozy"],
  ] as const) {
    assert.equal(socialCue(user), kind);
    assert.ok(replyMatchesCue(kind, bot));
  }
  for (const text of ["谢谢，继续帮我改", "哈哈，还是崩了", "谢谢但是错了", "成功了吗？", "谢谢，我生病了", "谢谢你\n出错了", "垃圾回收搞定了", "我太难过了", "很好，去做吧", "点赞成功", "哈哈这个 bug", "不辛苦吗", "笑死我了，亏了钱"]) {
    assert.equal(socialCue(text), undefined, text);
  }
  for (const text of ["不客气，正在检查", "谢谢！😊", "不用谢，不过构建失败了", "抱歉，没能帮上忙", "不客气 https://example.org", "不客气，接下来呢？", "晚安"]) {
    assert.equal(replyMatchesCue("thanks", text), false, text);
  }
  assert.equal(stickerPreference("以后别发表情包了！"), false);
  assert.equal(stickerPreference("可以继续发表情包"), true);
  assert.equal(stickerPreference("帮我看看「不要发表情包」功能"), undefined);
});

test("familiarity, individual preference and mood constrain the reaction independently", () => {
  const friend = { ...createBond(employeeId, ownerId, true, now), stage: "friendly" as const };
  const happy = { id: "playful" as const, intensity: "moderate" as const, valence: 32, arousal: 26 };
  const p = stickerChance("laugh", soul, friend, happy, now);
  assert(p > stickerChance("laugh", { ...soul, personality: "calm_mentor" }, friend, happy, now));
  assert(p > 0 && p < 0.5);
  assert.equal(stickerChance("laugh", soul, { ...friend, stage: "acquaintance" }, happy, now), 0);
  assert.equal(stickerChance("cheer", soul, { ...friend, stage: "wary" }, happy, now), 0);
  assert.equal(stickerChance("thanks", { ...soul, traits: ["emoji_none"] }, friend, happy, now), 0);
  assert.equal(stickerChance("cheer", soul, friend, { ...happy, id: "stressed" }, now), 0);
  assert.equal(stickerChance("cheer", soul, friend, { ...happy, id: "tired" }, now), 0);
  assert(stickerChance("cozy", soul, friend, { ...happy, id: "tired" }, now) > 0);
});

test("DM stickers suppress bursts and retries without a daily quota or a mandatory cooldown", async t => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  await store.save(SOUL_KIND, employeeId, soul);
  await ensureBond(store, employeeId, ownerId, true, now);
  const key = bondStorageId(employeeId, peerKeyForUser(ownerId));
  const reserve = (minute: number, kind: "thanks" | "cozy" | "cheer", avatar = "pixel:chef:blue") =>
    reserveChatSticker(store, employeeId, ownerId, avatar, kind, now + minute * 60_000, 0);
  const turns = async (totalTurns: number) => store.save(BOND_KIND, key, {
    ...await ensureBond(store, employeeId, ownerId, true), totalTurns,
  });
  assert.equal(await reserve(0, "thanks", "avatar-" + "a".repeat(32)), undefined);
  await assert.rejects(store.transaction(async () => {
    assert.ok(await reserve(0, "thanks"));
    throw Error("append failed");
  }), /append failed/);
  assert.deepEqual(await reserve(0, "thanks"), { role: "chef", kind: "thanks" });
  await turns(1);
  assert.equal(await reserve(0.1, "cozy"), undefined); // never back to back in a burst
  await turns(2);
  assert.equal(await reserve(0.2, "thanks"), undefined); // too soon for the same sticker
  assert.ok(await reserve(0.2, "cheer")); // new moment, no ten-turn or thirty-minute wait
  await turns(4);
  assert.ok(await reserve(0.5, "thanks")); // third one today
  await turns(5);
  assert.ok(await reserve(8, "thanks")); // even the same sticker fits after a pause
  assert.equal(await reserve(80, "cozy"), undefined); // delayed retry of an already saved reply

  // Older bonds contain a day counter. It must not suppress a new turn or get persisted again.
  const old = await ensureBond(store, employeeId, ownerId, true);
  await store.save(BOND_KIND, key, { ...old, totalTurns: 6,
    lastSticker: { ...old.lastSticker, count: 2, date: "2026-12-18" } });
  assert.ok(await reserve(85, "cozy"));
  assert.deepEqual((await ensureBond(store, employeeId, ownerId, true)).lastSticker,
    { at: now + 85 * 60_000, turn: 6, kind: "cozy" });
});

test("signals, chat preferences, overload and task outcomes stay with the person concerned", async t => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  await store.save(SOUL_KIND, employeeId, soul);
  const speak = (userId: string, text: string, n: number) => observeUserMessage(store, {
    employeeId, ownerId, userId, text, channel: "private", now: now + n * 1000,
  });
  const a = (await speak(ownerId, "谢谢你", 0)).bond!;
  const b = (await speak("friend", "谢谢你", 1)).bond!;
  const repeat = (await speak(ownerId, "谢谢你！", 2)).bond!;
  assert.equal(a.affinity, repeat.affinity);
  assert.equal(b.lastSignal?.repeats, 0);
  assert.equal(repeat.lastSignal?.repeats, 1);
  assert.equal(repeat.userMoodDelta.hintAt, a.userMoodDelta.hintAt);
  assert.equal((await ensureSoul(store, employeeId)).activity.lastSignalText, undefined);
  assert.equal((await speak(ownerId, "以后不要再发表情包了", 3)).bond?.stickersMuted, true);
  assert.equal((await ensureBond(store, employeeId, "friend", false)).stickersMuted, undefined);
  assert.equal((await speak(ownerId, "可以发表情包了", 4)).bond?.stickersMuted, false);
  const before = resolveEffectiveMood(await ensureSoul(store, employeeId), b, now + 30_000);
  await observeTaskOutcome(store, { employeeId, ownerId, userId: ownerId, outcome: "failed", now: now + 15_000 });
  assert.deepEqual(resolveEffectiveMood(await ensureSoul(store, employeeId), b, now + 30_000), before);
  for (const text of ["垃圾回收这里写错了", "没用到这个变量", "garbage collection", "这行是 \u0060stupid\u0060 吗"]) {
    assert.equal(analyzeMessageSignals(text).rude, false, text);
  }
  const tone = await buildHiddenToneHint(store, { employeeId, ownerId, userId: ownerId, channel: "private", userText: "分支改错了" });
  assert.match(tone, /收起玩笑/);
});
