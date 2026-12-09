export type BotCreatePolicy = "all_members" | "admins_only";

export type BotPolicy = {
  botCreatePolicy: BotCreatePolicy;
  defaultMaxBotsPerUser: number | null;
  globalMaxBots: number | null;
  autoCreateDefaultBot: boolean;
};

export const DEFAULT_BOT_POLICY: BotPolicy = {
  botCreatePolicy: "all_members",
  defaultMaxBotsPerUser: null,
  globalMaxBots: null,
  autoCreateDefaultBot: true,
};

export type CanCreateOverride = "inherit" | "allow" | "deny";

export type BotCreationDenyReason =
  | "user_disabled"
  | "viewer"
  | "policy_denied"
  | "user_denied"
  | "user_quota_full"
  | "global_quota_full";

export type BotCreationStatus = {
  canCreate: boolean;
  reason?: BotCreationDenyReason;
  used: number;
  limit: number | null;
  globalUsed?: number;
  globalLimit?: number | null;
};

export const BOT_POLICY_MAX_PER_USER = 10_000;
export const BOT_POLICY_MAX_GLOBAL = 100_000;

export function isCanCreateOverride(value: unknown): value is CanCreateOverride {
  return value === "inherit" || value === "allow" || value === "deny";
}

export function canCreateOverrideToDb(value: CanCreateOverride): 1 | 0 | null {
  if (value === "allow") return 1;
  if (value === "deny") return 0;
  return null;
}

export function dbToCanCreateOverride(value: number | null | undefined): CanCreateOverride {
  if (value === 1) return "allow";
  if (value === 0) return "deny";
  return "inherit";
}

export function normalizeBotPolicy(raw: unknown): BotPolicy {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const botCreatePolicy: BotCreatePolicy =
    src.botCreatePolicy === "admins_only" ? "admins_only" : "all_members";

  let defaultMaxBotsPerUser: number | null = DEFAULT_BOT_POLICY.defaultMaxBotsPerUser;
  if (src.defaultMaxBotsPerUser !== null && src.defaultMaxBotsPerUser !== undefined && src.defaultMaxBotsPerUser !== "") {
    const n = Number(src.defaultMaxBotsPerUser);
    if (Number.isFinite(n) && n >= 0) {
      defaultMaxBotsPerUser = Math.min(BOT_POLICY_MAX_PER_USER, Math.trunc(n));
    }
  }

  let globalMaxBots: number | null = DEFAULT_BOT_POLICY.globalMaxBots;
  if (src.globalMaxBots !== null && src.globalMaxBots !== undefined && src.globalMaxBots !== "") {
    const n = Number(src.globalMaxBots);
    if (Number.isFinite(n) && n >= 1) {
      globalMaxBots = Math.min(BOT_POLICY_MAX_GLOBAL, Math.trunc(n));
    }
  }

  const autoCreateDefaultBot =
    typeof src.autoCreateDefaultBot === "boolean"
      ? src.autoCreateDefaultBot
      : DEFAULT_BOT_POLICY.autoCreateDefaultBot;

  return {
    botCreatePolicy,
    defaultMaxBotsPerUser,
    globalMaxBots,
    autoCreateDefaultBot,
  };
}
