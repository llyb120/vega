import { PIXEL_AVATAR_ROLES } from "./employee-avatars";

// The first four kinds are the stable wire vocabulary understood by older installed clients.
export const LEGACY_STICKER_KINDS = ["thanks", "cheer", "laugh", "cozy"] as const;
export type LegacyStickerKind = typeof LEGACY_STICKER_KINDS[number];
export const STICKER_VARIANTS = [
  "hello", "ok", "think", "surprise", "confused", "sorry", "sweat", "cry",
  "angry", "proud", "shy", "hug", "comfort", "tired", "goodbye", "busy",
] as const;
export type StickerVariant = typeof STICKER_VARIANTS[number];
export const STICKER_KINDS = [...LEGACY_STICKER_KINDS, ...STICKER_VARIANTS] as const;
export type StickerKind = typeof STICKER_KINDS[number];
type StickerRole = typeof PIXEL_AVATAR_ROLES[number]["id"];
export type ChatSticker = {
  role: StickerRole;
  kind: LegacyStickerKind;
  /** Exact chosen expression. Older clients ignore it and show the legacy fallback. */
  variant?: StickerVariant;
};

// Non-celebratory expressions never fall back to laughter or celebration. The four
// original pictures cannot reproduce all newer expressions; choose the gentlest approximation.
const fallbackKinds: Record<StickerVariant, LegacyStickerKind> = {
  hello: "thanks", ok: "thanks", think: "cozy", surprise: "cozy", confused: "cozy",
  sorry: "cozy", sweat: "cozy", cry: "cozy", angry: "cozy", proud: "cheer",
  shy: "thanks", hug: "thanks", comfort: "cozy", tired: "cozy", goodbye: "cozy", busy: "cozy",
};
const reactions: Record<StickerKind, string> = {
  thanks: "比心", cheer: "欢呼", laugh: "笑出眼泪", cozy: "休息一下",
  hello: "打招呼", ok: "收到", think: "思考", surprise: "惊讶", confused: "疑惑",
  sorry: "抱歉", sweat: "冒汗", cry: "哭哭", angry: "气鼓鼓", proud: "得意",
  shy: "害羞", hug: "抱抱", comfort: "安慰", tired: "疲惫", goodbye: "再见", busy: "忙碌",
};

/** Plain text for the gesture when art is muted or throttled. */
export const stickerGesture = (kind: StickerKind) => `（${reactions[kind]}）`;

export function legacyStickerKind(kind: StickerKind): LegacyStickerKind {
  return STICKER_VARIANTS.includes(kind as StickerVariant) ? fallbackKinds[kind as StickerVariant] : kind as LegacyStickerKind;
}

export function stickerForRole(role: StickerRole, kind: StickerKind): ChatSticker {
  if (STICKER_VARIANTS.includes(kind as StickerVariant)) {
    const variant = kind as StickerVariant;
    return { role, kind: legacyStickerKind(variant), variant };
  }
  return { role, kind: kind as LegacyStickerKind };
}

/** Revalidate stored metadata at read boundaries; never carry arbitrary URLs or extra fields. */
export function projectChatSticker(sticker?: ChatSticker): ChatSticker | undefined {
  if (!sticker || !LEGACY_STICKER_KINDS.includes(sticker.kind)) return;
  const role = PIXEL_AVATAR_ROLES.find(r => r.id === sticker.role);
  if (!role) return;
  const variant = sticker.variant;
  return {
    role: role.id, kind: sticker.kind,
    ...(variant && STICKER_VARIANTS.includes(variant) && fallbackKinds[variant] === sticker.kind ? { variant } : {}),
  };
}

/** History uses only catalog keys, never a stored URL or a bot's current outfit. */
export function chatStickerImage(sticker?: ChatSticker, fallback = false) {
  const value = projectChatSticker(sticker);
  if (!value) return;
  const role = PIXEL_AVATAR_ROLES.find(r => r.id === value.role)!;
  const kind = fallback ? value.kind : value.variant || value.kind;
  return {
    src: `/avatars/stickers/${role.id}-${kind}.webp`,
    alt: `${role.name} · ${reactions[kind]}`,
  };
}

/** A failed primary picture can fall back once to the known legacy picture. */
export function availableChatStickerImage(sticker?: ChatSticker, failedSources: readonly string[] = []) {
  const primary = chatStickerImage(sticker);
  if (!primary || !failedSources.includes(primary.src)) return primary;
  const fallback = chatStickerImage(sticker, true);
  return fallback && !failedSources.includes(fallback.src) ? fallback : undefined;
}
