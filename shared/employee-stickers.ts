import { PIXEL_AVATAR_ROLES } from "./employee-avatars";

export const STICKER_KINDS = ["thanks", "cheer", "laugh", "cozy"] as const;
export type StickerKind = typeof STICKER_KINDS[number];
export type ChatSticker = {
  role: typeof PIXEL_AVATAR_ROLES[number]["id"];
  kind: StickerKind;
};

const reactions = { thanks: "比心", cheer: "欢呼", laugh: "笑出眼泪", cozy: "休息一下" };

/** History contains two catalog keys only. Never use a stored URL or a bot's current outfit. */
export function chatStickerImage(sticker?: ChatSticker) {
  if (!sticker || !STICKER_KINDS.includes(sticker.kind)) return;
  const role = PIXEL_AVATAR_ROLES.find(r => r.id === sticker.role);
  if (!role) return;
  return {
    src: `/avatars/stickers/${role.id}-${sticker.kind}.webp`,
    alt: `${role.name} · ${reactions[sticker.kind]}`,
  };
}
