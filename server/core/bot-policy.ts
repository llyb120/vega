import {
  BOT_POLICY_MAX_GLOBAL,
  BOT_POLICY_MAX_PER_USER,
  DEFAULT_BOT_POLICY,
  canCreateOverrideToDb,
  isCanCreateOverride,
  normalizeBotPolicy,
  type BotCreationDenyReason,
  type BotCreationStatus,
  type BotPolicy,
} from "../../shared/bot-policy";
import { check } from "./auth";
import type { Store, UserBotLimitsRecord } from "./store";

export type UserBotLimitsRow = UserBotLimitsRecord;

export class BotLimitError extends Error {
  status: 403 | 409;
  statusCode: 403 | 409;
  code: string;
  snapshot?: BotCreationStatus;
  data: { error: string; code: string; snapshot?: BotCreationStatus };

  constructor(status: 403 | 409, code: string, message: string, snapshot?: BotCreationStatus) {
    super(message);
    this.name = "BotLimitError";
    this.status = status;
    this.statusCode = status;
    this.code = code;
    this.snapshot = snapshot;
    this.data = { error: message, code, ...(snapshot ? { snapshot } : {}) };
  }
}

export async function getBotPolicy(store: Store): Promise<BotPolicy> {
  const raw = await store.get<unknown>("bot-policy", DEFAULT_BOT_POLICY);
  return normalizeBotPolicy(raw);
}

export async function saveBotPolicy(store: Store, input: Record<string, unknown>): Promise<BotPolicy> {
  check(input && typeof input === "object" && !Array.isArray(input), 400, "Invalid bot policy payload");
  const allowedKeys = new Set(["botCreatePolicy", "defaultMaxBotsPerUser", "globalMaxBots", "autoCreateDefaultBot"]);
  for (const key of Object.keys(input)) {
    check(allowedKeys.has(key), 400, `Unsupported bot policy field: ${key}`);
  }
  const current = await getBotPolicy(store);

  let botCreatePolicy = current.botCreatePolicy;
  if (input.botCreatePolicy !== undefined) {
    check(
      input.botCreatePolicy === "all_members" || input.botCreatePolicy === "admins_only",
      400,
      "botCreatePolicy must be 'all_members' or 'admins_only'",
    );
    botCreatePolicy = input.botCreatePolicy;
  }

  let defaultMaxBotsPerUser = current.defaultMaxBotsPerUser;
  if (input.defaultMaxBotsPerUser !== undefined) {
    if (input.defaultMaxBotsPerUser === null || input.defaultMaxBotsPerUser === "") {
      defaultMaxBotsPerUser = null;
    } else {
      const n = Number(input.defaultMaxBotsPerUser);
      check(
        Number.isInteger(n) && n >= 0 && n <= BOT_POLICY_MAX_PER_USER,
        400,
        `defaultMaxBotsPerUser must be null or an integer between 0 and ${BOT_POLICY_MAX_PER_USER}`,
      );
      defaultMaxBotsPerUser = n;
    }
  }

  let globalMaxBots = current.globalMaxBots;
  if (input.globalMaxBots !== undefined) {
    if (input.globalMaxBots === null || input.globalMaxBots === "") {
      globalMaxBots = null;
    } else {
      const n = Number(input.globalMaxBots);
      check(
        Number.isInteger(n) && n >= 1 && n <= BOT_POLICY_MAX_GLOBAL,
        400,
        `globalMaxBots must be null or an integer between 1 and ${BOT_POLICY_MAX_GLOBAL}`,
      );
      globalMaxBots = n;
    }
  }

  let autoCreateDefaultBot = current.autoCreateDefaultBot;
  if (input.autoCreateDefaultBot !== undefined) {
    check(typeof input.autoCreateDefaultBot === "boolean", 400, "autoCreateDefaultBot must be boolean");
    autoCreateDefaultBot = input.autoCreateDefaultBot;
  }

  const next: BotPolicy = {
    botCreatePolicy,
    defaultMaxBotsPerUser,
    globalMaxBots,
    autoCreateDefaultBot,
  };
  await store.put("bot-policy", next);
  return next;
}

export function parseUserBotLimitsPatch(
  input: Record<string, unknown>,
): { canCreateBot?: 1 | 0 | null; maxBots?: number | null } {
  check(input && typeof input === "object" && !Array.isArray(input), 400, "Invalid user bot limits payload");
  const allowedKeys = new Set(["canCreateBot", "maxBots"]);
  const keys = Object.keys(input);
  check(keys.length > 0, 400, "At least one of canCreateBot or maxBots is required");
  for (const key of keys) {
    check(allowedKeys.has(key), 400, `Unsupported user bot limits field: ${key}`);
  }
  const patch: { canCreateBot?: 1 | 0 | null; maxBots?: number | null } = {};
  if (input.canCreateBot !== undefined) {
    check(isCanCreateOverride(input.canCreateBot), 400, "canCreateBot must be 'inherit', 'allow', or 'deny'");
    patch.canCreateBot = canCreateOverrideToDb(input.canCreateBot);
  }
  if (input.maxBots !== undefined) {
    if (input.maxBots === null || input.maxBots === "") {
      patch.maxBots = null;
    } else {
      const n = Number(input.maxBots);
      check(
        Number.isInteger(n) && (n === -1 || (n >= 0 && n <= BOT_POLICY_MAX_PER_USER)),
        400,
        `maxBots must be null (inherit), -1 (unlimited), or an integer between 0 and ${BOT_POLICY_MAX_PER_USER}`,
      );
      patch.maxBots = n;
    }
  }
  return patch;
}

export function evaluateBotCreation(
  user: { id: string; role: string; disabled?: boolean },
  policy: BotPolicy,
  limits: Pick<UserBotLimitsRow, "canCreateBot" | "maxBots"> | null | undefined,
  used: number,
  globalUsed?: number,
): BotCreationStatus {
  const safeUsed = Math.max(0, Math.trunc(Number(used) || 0));
  const globalLimit = policy.globalMaxBots;
  const hasGlobal = globalLimit !== null;
  const safeGlobalUsed = hasGlobal ? Math.max(0, Math.trunc(Number(globalUsed) || 0)) : undefined;
  const globalFields = hasGlobal ? { globalUsed: safeGlobalUsed, globalLimit } : {};

  let limit: number | null;
  if (user.role === "viewer") {
    limit = 0;
  } else if (user.role === "admin") {
    limit = limits?.maxBots !== null && limits?.maxBots !== undefined && limits.maxBots >= 0 ? limits.maxBots : null;
  } else {
    if (limits?.maxBots === -1) limit = null;
    else if (limits?.maxBots !== null && limits?.maxBots !== undefined && limits.maxBots >= 0) limit = limits.maxBots;
    else limit = policy.defaultMaxBotsPerUser;
  }

  if (user.disabled) {
    return { canCreate: false, reason: "user_disabled", used: safeUsed, limit, ...globalFields };
  }
  if (user.role === "viewer") {
    return { canCreate: false, reason: "viewer", used: safeUsed, limit: 0, ...globalFields };
  }
  if (user.role !== "admin") {
    if (limits?.canCreateBot === 0) {
      return { canCreate: false, reason: "user_denied", used: safeUsed, limit, ...globalFields };
    }
    if ((limits?.canCreateBot === null || limits?.canCreateBot === undefined) && policy.botCreatePolicy === "admins_only") {
      return { canCreate: false, reason: "policy_denied", used: safeUsed, limit, ...globalFields };
    }
  }
  if (limit !== null && safeUsed >= limit) {
    return { canCreate: false, reason: "user_quota_full", used: safeUsed, limit, ...globalFields };
  }
  if (hasGlobal && (safeGlobalUsed ?? 0) >= globalLimit) {
    return { canCreate: false, reason: "global_quota_full", used: safeUsed, limit, ...globalFields };
  }
  return { canCreate: true, used: safeUsed, limit, ...globalFields };
}

export async function getBotCreationSnapshot(
  store: Store,
  user: { id: string; role: string; disabled?: boolean },
): Promise<BotCreationStatus> {
  const policy = await getBotPolicy(store);
  const [limits, used, globalUsed] = await Promise.all([
    store.getUserBotLimits(user.id),
    store.countEmployeeMeta(user.id),
    policy.globalMaxBots !== null ? store.countEmployeeMeta() : Promise.resolve(undefined),
  ]);
  return evaluateBotCreation(user, policy, limits, used, globalUsed);
}

function denyMessage(reason: BotCreationDenyReason, snapshot: BotCreationStatus, mode: "create" | "auto" | "copy"): string {
  const isCopy = mode === "copy";
  switch (reason) {
    case "user_disabled":
      return isCopy ? "目标账号已停用，无法接收热心市民" : "账号已停用，无法创建热心市民";
    case "viewer":
      return isCopy ? "只读账号不能接收热心市民" : "只读账号不能创建热心市民";
    case "user_denied":
      return isCopy ? "管理员已限制目标用户的热心市民创建权限，无法复制给该用户" : "管理员已限制你的热心市民创建权限";
    case "policy_denied":
      return isCopy ? "当前仅允许管理员或已授权用户创建热心市民，无法复制给该用户" : "管理员未开放热心市民创建权限";
    case "user_quota_full":
      return isCopy
        ? `目标用户的热心市民数量已达上限（${snapshot.used}/${snapshot.limit}）`
        : `你的热心市民数量已达上限（${snapshot.used}/${snapshot.limit}）`;
    case "global_quota_full":
      return `全站热心市民数量已达上限（${snapshot.globalUsed ?? 0}/${snapshot.globalLimit ?? 0}）`;
  }
}

export type ReserveBotOptions = {
  actor: { id: string; role: string };
  targetUserId: string;
  mode: "create" | "auto" | "copy";
  bypassQuota?: boolean;
  botId: string;
  botName: string;
  createdAt?: number;
};

/**
 * Atomically checks bot-creation permissions and quotas against fresh DB state inside the caller's
 * `store.transaction()`, reserves the slot in `employee_meta`, and marks `default_bot_provisioned = 1`
 * on the target user when that user exists in `web_users`.
 */
export async function assertAndReserveBotInTx(store: Store, opts: ReserveBotOptions): Promise<void> {
  const targetRow = (await store.one(
    "SELECT id,role,disabled FROM web_users WHERE id=?",
    opts.targetUserId,
  )) as { id: string; role: string; disabled: number } | undefined;

  if (opts.mode === "copy") {
    check(Boolean(targetRow), 404, "目标用户不存在");
  }

  const actorRow =
    opts.actor.id === opts.targetUserId
      ? targetRow
      : ((await store.one("SELECT id,role,disabled FROM web_users WHERE id=?", opts.actor.id)) as
          | { id: string; role: string; disabled: number }
          | undefined);

  if (actorRow) {
    if (Boolean(actorRow.disabled)) {
      throw new BotLimitError(403, "USER_DISABLED", "当前账号已停用");
    }
    if (actorRow.role === "viewer") {
      throw new BotLimitError(403, "VIEWER_FORBIDDEN", "只读账号不能执行此操作");
    }
  } else if (opts.actor.role === "viewer") {
    throw new BotLimitError(403, "VIEWER_FORBIDDEN", "只读账号不能执行此操作");
  }

  const freshActorRole = actorRow ? String(actorRow.role) : opts.actor.role;
  const targetUser = targetRow
    ? { id: String(targetRow.id), role: String(targetRow.role), disabled: Boolean(targetRow.disabled) }
    : { id: opts.targetUserId, role: freshActorRole || "operator", disabled: false };

  const policy = await getBotPolicy(store);
  const [limits, used, globalUsed] = await Promise.all([
    targetRow ? store.getUserBotLimits(targetUser.id) : Promise.resolve(undefined),
    store.countEmployeeMeta(targetUser.id),
    policy.globalMaxBots !== null ? store.countEmployeeMeta() : Promise.resolve(undefined),
  ]);
  const snapshot = evaluateBotCreation(targetUser, policy, limits, used, globalUsed);

  if (targetUser.disabled) {
    throw new BotLimitError(403, "BOT_CREATE_FORBIDDEN", denyMessage("user_disabled", snapshot, opts.mode), snapshot);
  }
  if (targetUser.role === "viewer") {
    throw new BotLimitError(403, "BOT_CREATE_FORBIDDEN", denyMessage("viewer", snapshot, opts.mode), snapshot);
  }

  const actorIsAdmin = freshActorRole === "admin";
  if (opts.mode === "copy") {
    // Anti-bypass: non-admin operators may only copy to targets who are themselves allowed to create bots.
    // Admins explicitly copying a bot to an operator override creation-policy denial.
    if (!actorIsAdmin && (snapshot.reason === "policy_denied" || snapshot.reason === "user_denied")) {
      throw new BotLimitError(403, "BOT_CREATE_FORBIDDEN", denyMessage(snapshot.reason, snapshot, "copy"), snapshot);
    }
    const allowBypassQuota = actorIsAdmin && opts.bypassQuota === true;
    if (!allowBypassQuota) {
      if (snapshot.limit !== null && snapshot.used >= snapshot.limit) {
        const quotaSnapshot: BotCreationStatus = { ...snapshot, canCreate: false, reason: "user_quota_full" };
        throw new BotLimitError(409, "USER_BOT_QUOTA_EXCEEDED", denyMessage("user_quota_full", quotaSnapshot, "copy"), quotaSnapshot);
      }
      if (policy.globalMaxBots !== null && (snapshot.globalUsed ?? 0) >= policy.globalMaxBots) {
        const quotaSnapshot: BotCreationStatus = { ...snapshot, canCreate: false, reason: "global_quota_full" };
        throw new BotLimitError(409, "GLOBAL_BOT_QUOTA_EXCEEDED", denyMessage("global_quota_full", quotaSnapshot, "copy"), quotaSnapshot);
      }
    }
  } else if (!snapshot.canCreate) {
    const reason = snapshot.reason!;
    if (reason === "user_quota_full") {
      throw new BotLimitError(409, "USER_BOT_QUOTA_EXCEEDED", denyMessage(reason, snapshot, opts.mode), snapshot);
    }
    if (reason === "global_quota_full") {
      throw new BotLimitError(409, "GLOBAL_BOT_QUOTA_EXCEEDED", denyMessage(reason, snapshot, opts.mode), snapshot);
    }
    throw new BotLimitError(403, "BOT_CREATE_FORBIDDEN", denyMessage(reason, snapshot, opts.mode), snapshot);
  }

  await store.upsertEmployeeMeta({
    id: opts.botId,
    ownerId: targetUser.id,
    name: opts.botName,
    createdAt: opts.createdAt ?? Date.now(),
  });
  if (targetRow) {
    await store.upsertUserBotLimits(targetUser.id, { defaultBotProvisioned: 1 });
  }
}
