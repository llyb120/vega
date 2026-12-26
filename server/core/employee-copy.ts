import { join } from "node:path";
import { isAvatarPreset, PIXEL_AVATAR_COLORS, PIXEL_AVATAR_ROLES, pixelAvatarPreset, resolvePixelAvatar } from "../../shared/employee-avatars";
import { evaluateSleepWindow, normalizeSleepSchedule } from "../../shared/sleep-schedule";
import { validateMcpServer } from "../../shared/mcp-config";
import type { BotCreationStatus } from "../../shared/bot-policy";
import { type Role, type User } from "./auth";
import { assertAndReserveBotInTx, BotLimitError, getBotCreationSnapshot } from "./bot-policy";
import { botWorkspaceRel, cloudEnabled, cloudFor } from "./cloud";
import { Employee, type EmployeeProfile } from "./employee";
import { migrateEmployeeCapabilities } from "./employee-capabilities";
import { isMcpOAuthEnabled, listMcpOAuthRecords, type McpOAuthRecord } from "./mcp-oauth";
import { gateMemoryClaim, migrateMemories, type MemoryLinks, type MemoryRecord } from "./memory";
import { nameKey } from "./names";
import { skillKind } from "./skills";
import {
  BOND_KIND,
  bondStorageId,
  createBond,
  flushSoulUpdates,
  PERSONALITIES,
  rollSoul,
  SOUL_KIND,
  type EmployeeSoul,
} from "./soul";
import type { Store } from "./store";
import { id, type Obj } from "./util";

const RASTER_AVATAR_RE = /^(?:avatar|blob)-[a-f\d]{32}$/;
const ENV_TEMPLATE_RE = /\{env:[\w]+\}|\$\{[\w]+\}/;
const SENSITIVE_QUERY_PARAM_RE = /(?:token|key|secret|auth|sig|pass|pwd|cred|jwt|session|cookie|access)/i;
const MAX_EMPLOYEE_NAME_LENGTH = 80;

export class CopyEmployeeError extends Error {
  readonly statusMessage: string;
  readonly data: { error: string; code: string; snapshot?: BotCreationStatus };
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    extra?: { snapshot?: BotCreationStatus },
  ) {
    super(message);
    this.name = "CopyEmployeeError";
    this.statusMessage = message;
    this.data = {
      error: message,
      code,
      ...(extra?.snapshot ? { snapshot: extra.snapshot } : {}),
    };
  }
}

export type CopyEmployeeActor = {
  id: string;
  role: string;
  username?: string;
};

export type CopyEmployeeInput = {
  targetUserId: string;
  name?: string;
  includeSkills?: boolean;
  includeMcp?: boolean;
  includeMcpSecrets?: boolean;
  includeMemories?: boolean;
  bypassQuota?: boolean;
};

export type CopyEmployeeSummary = {
  skillsCopied: number;
  mcpCopied: number;
  mcpSecretsStripped: string[];
  mcpOAuthExcluded: string[];
  memoriesCopied: number;
  memoriesSkipped: number;
  experiencesCopied: number;
  vaultCopied: 0;
};

export type CopyEmployeeResult = {
  employee: {
    id: string;
    name: string;
    avatar: string;
    ownerId: string;
    targetUsername: string;
  };
  summary: CopyEmployeeSummary;
};

export type CopyTargetUser = {
  id: string;
  username: string;
  role: Role;
};

export type CopyEmployeeDeps = {
  store: Store;
  root: Employee;
  auth?: {
    user(id: string): Promise<User | undefined>;
  };
  emit?: (type: string, data: Obj) => void;
};

type WrittenDiskFile =
  | { kind: "skill"; key: string }
  | { kind: "avatar"; employeeId: string; key: string };

type StagedSkillRecord = {
  id: string;
  name: string;
  description: string;
  path: string;
  employeeId: string;
  content: string;
  assets: Array<{ path: string; file: string; mode: number }>;
  digest?: string;
};

/** Returns enabled non-viewer accounts eligible to receive a copied bot. */
export async function listCopyTargets(store: Store): Promise<CopyTargetUser[]> {
  const rows = (await store.all(
    "SELECT id, username, role FROM web_users WHERE disabled = 0 AND role != 'viewer' ORDER BY username",
  )) as Array<{ id: string; username: string; role: Role }>;
  return rows.map((row) => ({
    id: String(row.id),
    username: String(row.username),
    role: row.role,
  }));
}

async function readUserRow(store: Store, userId: string): Promise<User | undefined> {
  const row = (await store.one(
    "SELECT id, username, role, disabled, createdAt, lastLogin FROM web_users WHERE id = ?",
    userId,
  )) as any;
  if (!row) return undefined;
  return {
    id: String(row.id),
    username: String(row.username),
    role: row.role as Role,
    disabled: Boolean(row.disabled),
    createdAt: Number(row.createdAt || 0),
    lastLogin: Number(row.lastLogin || 0),
  };
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function truncateCodePoints(text: string, maxChars: number): string {
  const chars = [...text];
  return chars.length <= maxChars ? text : chars.slice(0, maxChars).join("");
}

function withBoundedSuffix(base: string, suffix: string, maxChars = MAX_EMPLOYEE_NAME_LENGTH): string {
  const suffixLen = [...suffix].length;
  const maxBase = Math.max(1, maxChars - suffixLen);
  const trimmedBase = truncateCodePoints(base.trim() || "热心市民", maxBase).trim() || "热心市民";
  return `${trimmedBase}${suffix}`;
}

/**
 * Resolves the target bot name inside the write transaction.
 * - Explicit `requestedName` fails with 409 NAME_CONFLICT if already taken by targetUserId.
 * - Omitted `requestedName` keeps `sourceName` if free, else appends ` (副本)` / ` (副本 2)`... within 80 chars.
 */
export function pickCopiedEmployeeName(
  sourceName: string,
  requestedName: string | undefined,
  existingTargetNames: Iterable<string>,
): string {
  const used = new Set<string>();
  for (const name of existingTargetNames) {
    const key = nameKey(name);
    if (key) used.add(key);
  }

  if (requestedName !== undefined) {
    const explicit = requestedName.trim();
    if (!explicit || [...explicit].length > MAX_EMPLOYEE_NAME_LENGTH) {
      throw new CopyEmployeeError(400, "INVALID_NAME", `热心市民名称须为 1–${MAX_EMPLOYEE_NAME_LENGTH} 个字符`);
    }
    if (used.has(nameKey(explicit))) {
      throw new CopyEmployeeError(409, "NAME_CONFLICT", `名称「${explicit}」已被目标用户的另一位热心市民使用，请换一个名称`);
    }
    return explicit;
  }

  const base = truncateCodePoints(sourceName.trim() || "热心市民", MAX_EMPLOYEE_NAME_LENGTH);
  if (!used.has(nameKey(base))) return base;

  const firstCopy = withBoundedSuffix(base, " (副本)");
  if (!used.has(nameKey(firstCopy))) return firstCopy;

  for (let n = 2; n <= 999; n++) {
    const candidate = withBoundedSuffix(base, ` (副本 ${n})`);
    if (!used.has(nameKey(candidate))) return candidate;
  }
  const fallback = withBoundedSuffix(base, ` (${id("").slice(0, 6)})`);
  return fallback;
}

export type SanitizeMcpOptions = {
  includeMcpSecrets: boolean;
  stripEnvTemplates: boolean;
};

export type SanitizedMcpResult = {
  mcp: Record<string, Obj>;
  mcpCopied: number;
  mcpSecretsStripped: string[];
  mcpOAuthExcluded: string[];
};

/**
 * Deep-clones and sanitizes MCP server definitions for cross-user copy:
 * - ALWAYS strips `cwd` (never leaks source user's host/cloud path).
 * - ALWAYS excludes personal OAuth tokens (`mcp-oauth:<sourceId>`) and records affected servers.
 * - When `!includeMcpSecrets`, clears `headers`, `env`, `oauth.clientSecret`, and sensitive URL query params.
 * - When `includeMcpSecrets && stripEnvTemplates` (admin -> non-admin), strips `{env:...}` / `${...}` templates.
 */
export function sanitizeMcpForCopy(
  rawMcp: Record<string, Obj> | undefined,
  oauthRecords: ReadonlyMap<string, McpOAuthRecord>,
  opts: SanitizeMcpOptions,
): SanitizedMcpResult {
  const mcp: Record<string, Obj> = {};
  const mcpSecretsStripped: string[] = [];
  const mcpOAuthExcluded: string[] = [];

  if (!isPlainObject(rawMcp)) {
    return { mcp, mcpCopied: 0, mcpSecretsStripped, mcpOAuthExcluded };
  }

  for (const [serverName, rawCfg] of Object.entries(rawMcp)) {
    if (
      !serverName.trim() ||
      serverName.length > 100 ||
      /[\x00-\x1f]/.test(serverName) ||
      ["__proto__", "constructor", "prototype"].includes(serverName) ||
      !isPlainObject(rawCfg)
    ) {
      continue;
    }

    const cfg: Obj = structuredClone(rawCfg);

    // Never carry over source user's local/cloud working directory.
    if ("cwd" in cfg) delete cfg.cwd;

    try {
      validateMcpServer(cfg, serverName);
    } catch {
      continue;
    }

    const hadOAuthRecord = oauthRecords.has(serverName) && Boolean(oauthRecords.get(serverName)?.tokens?.access_token);
    if (hadOAuthRecord || (isMcpOAuthEnabled(cfg) && oauthRecords.has(serverName))) {
      mcpOAuthExcluded.push(serverName);
    }

    let stripped = false;

    if (!opts.includeMcpSecrets) {
      for (const mapKey of ["headers", "env"] as const) {
        if (isPlainObject(cfg[mapKey])) {
          const nextMap: Record<string, string> = {};
          for (const [k, v] of Object.entries(cfg[mapKey])) {
            if (typeof v === "string" && v !== "") {
              nextMap[k] = "";
              stripped = true;
            } else if (typeof v === "string") {
              nextMap[k] = "";
            }
          }
          cfg[mapKey] = nextMap;
        }
      }

      if (isPlainObject(cfg.oauth) && typeof cfg.oauth.clientSecret === "string" && cfg.oauth.clientSecret !== "") {
        delete cfg.oauth.clientSecret;
        stripped = true;
      }

      if (typeof cfg.url === "string") {
        try {
          const parsed = new URL(cfg.url);
          const toDelete: string[] = [];
          parsed.searchParams.forEach((value, key) => {
            if (value && SENSITIVE_QUERY_PARAM_RE.test(key)) {
              toDelete.push(key);
            }
          });
          if (toDelete.length) {
            for (const key of toDelete) parsed.searchParams.delete(key);
            cfg.url = parsed.toString();
            stripped = true;
          }
        } catch {
          // URL was already validated above.
        }
      }
    } else if (opts.stripEnvTemplates) {
      // Admin -> non-admin: never allow host process.env template leakage even when opt-in secrets are enabled.
      for (const mapKey of ["headers", "env"] as const) {
        if (isPlainObject(cfg[mapKey])) {
          const nextMap: Record<string, string> = {};
          for (const [k, v] of Object.entries(cfg[mapKey])) {
            if (typeof v === "string" && ENV_TEMPLATE_RE.test(v)) {
              nextMap[k] = "";
              stripped = true;
            } else if (typeof v === "string") {
              nextMap[k] = v;
            }
          }
          cfg[mapKey] = nextMap;
        }
      }

      if (isPlainObject(cfg.oauth) && typeof cfg.oauth.clientSecret === "string" && ENV_TEMPLATE_RE.test(cfg.oauth.clientSecret)) {
        delete cfg.oauth.clientSecret;
        stripped = true;
      }

      if (typeof cfg.url === "string" && ENV_TEMPLATE_RE.test(cfg.url)) {
        try {
          const parsed = new URL(cfg.url);
          const toDelete: string[] = [];
          parsed.searchParams.forEach((value, key) => {
            if (ENV_TEMPLATE_RE.test(value) || ENV_TEMPLATE_RE.test(key)) {
              toDelete.push(key);
            }
          });
          if (toDelete.length) {
            for (const key of toDelete) parsed.searchParams.delete(key);
            cfg.url = parsed.toString();
            stripped = true;
          }
        } catch {
          // Ignore malformed URL.
        }
      }
    }

    try {
      validateMcpServer(cfg, serverName);
    } catch {
      continue;
    }

    if (stripped) mcpSecretsStripped.push(serverName);
    mcp[serverName] = cfg;
  }

  return {
    mcp,
    mcpCopied: Object.keys(mcp).length,
    mcpSecretsStripped,
    mcpOAuthExcluded,
  };
}

export type SanitizedMemoriesResult = {
  memories: MemoryRecord[];
  memoriesCopied: number;
  memoriesSkipped: number;
};

/**
 * Copies active, non-quarantined, secret-free long-term memories with fresh IDs:
 * - Remaps internal `links.{related, conflictsWith, mergedFrom}` to new IDs.
 * - Strips `links.vaultNames`, `provenance.{taskId, sessionId, actorId, byOwner}`, `stats.corroboratedTaskIds`.
 * - Preserves `provenance.verifiedBy` so verified rules keep their verification status.
 * - Clears `audit` / `rulesFingerprint` so MemoryAuditor re-evaluates against target's own work principles.
 */
export function sanitizeMemoriesForCopy(rawMemories: any[] | undefined, now = Date.now()): SanitizedMemoriesResult {
  const normalized = migrateMemories(rawMemories, now).memories;
  const kept: MemoryRecord[] = [];
  let memoriesSkipped = 0;

  for (const memory of normalized) {
    if (
      memory.status !== "active" ||
      memory.audit?.verdict === "quarantined" ||
      memory.audit?.autoCleaned === true
    ) {
      memoriesSkipped++;
      continue;
    }
    const gate = gateMemoryClaim(memory.claim, memory.evidence || "", { byUser: true });
    if (!gate.ok && gate.code === "secret") {
      memoriesSkipped++;
      continue;
    }
    kept.push(memory);
  }

  const idMap = new Map<string, string>();
  for (const memory of kept) {
    idMap.set(memory.id, id("m"));
  }

  const memories: MemoryRecord[] = kept.map((memory) => {
    const newId = idMap.get(memory.id)!;
    const remap = (refs?: string[]) => {
      if (!Array.isArray(refs) || !refs.length) return undefined;
      const next = [...new Set(refs.map((oldId) => idMap.get(oldId)).filter((v): v is string => Boolean(v) && v !== newId))];
      return next.length ? next : undefined;
    };

    const links: MemoryLinks = {};
    const mergedFrom = remap(memory.links?.mergedFrom);
    const conflictsWith = remap(memory.links?.conflictsWith);
    const related = remap(memory.links?.related);
    if (mergedFrom) links.mergedFrom = mergedFrom;
    if (conflictsWith) links.conflictsWith = conflictsWith;
    if (related) links.related = related;
    // links.vaultNames is strictly excluded.

    const provenance = memory.provenance?.verifiedBy
      ? { verifiedBy: memory.provenance.verifiedBy }
      : undefined;

    const record: MemoryRecord = {
      id: newId,
      kind: memory.kind,
      claim: memory.claim,
      ...(memory.evidence ? { evidence: memory.evidence } : {}),
      scope: memory.scope,
      scene: memory.scene,
      ...(memory.tags?.length ? { tags: [...memory.tags] } : {}),
      confidence: memory.confidence,
      usefulness: memory.usefulness,
      status: "active",
      links,
      pinned: Boolean(memory.pinned),
      ...(memory.ttl != null ? { ttl: memory.ttl } : {}),
      createdAt: memory.createdAt,
      updatedAt: now,
      ...(memory.lastVerifiedAt != null ? { lastVerifiedAt: memory.lastVerifiedAt } : {}),
      ...(memory.source ? { source: memory.source } : {}),
      ...(provenance ? { provenance } : {}),
      stats: {
        recalledCount: 0,
        failureCount: 0,
        rejectionCount: 0,
      },
      // Clear audit/rulesFingerprint so MemoryAuditor audits against target's work principles.
      text: memory.claim,
      at: memory.createdAt,
      ...(memory.importance != null ? { importance: memory.importance } : {}),
      ...(memory.strength != null ? { strength: memory.strength } : {}),
    };
    return record;
  });

  return {
    memories,
    memoriesCopied: memories.length,
    memoriesSkipped,
  };
}

/**
 * Deep-copies non-disabled web operational experiences into fresh IDs while scrubbing
 * source user's raw sessionIds from `successes` and `failures`.
 */
export function sanitizeExperiencesForCopy(rawExperiences: Obj[] | undefined, now = Date.now()): Obj[] {
  if (!Array.isArray(rawExperiences) || !rawExperiences.length) return [];
  const copied: Obj[] = [];
  for (const entry of rawExperiences) {
    if (!entry || entry.disabled === true) continue;
    if (typeof entry.scope !== "string" || !entry.scope.trim()) continue;
    if (typeof entry.task !== "string" || !entry.task.trim()) continue;

    const gate = gateMemoryClaim(entry.task, typeof entry.evidence === "string" ? entry.evidence : "", { byUser: true });
    if (!gate.ok && gate.code === "secret") continue;

    const reused = Array.isArray(entry.successes) && entry.successes.length > 1;
    const freshId = id();
    copied.push({
      id: freshId,
      scope: entry.scope,
      task: entry.task,
      conditions: Array.isArray(entry.conditions) ? entry.conditions.map(String) : [],
      steps: Array.isArray(entry.steps) ? entry.steps.map(String) : [],
      checks: Array.isArray(entry.checks) ? entry.checks.map(String) : [],
      pitfalls: Array.isArray(entry.pitfalls) ? entry.pitfalls.map(String) : [],
      alternatives: Array.isArray(entry.alternatives) ? structuredClone(entry.alternatives) : [],
      // Preserve confidence ("reused" vs "initial") without leaking source sessionIds.
      successes: reused ? ["copied:1", "copied:2"] : ["copied:1"],
      failures: [],
      disabled: false,
      source: entry.source === "auto" ? "auto" : "model",
      lastReason: typeof entry.lastReason === "string" ? entry.lastReason : "",
      evidence: typeof entry.evidence === "string" ? entry.evidence : "",
      updatedAt: now,
    });
  }
  return copied;
}

/** Copies personality/traits/baseline with a reset neutral mood & empty turn history (no bonds). */
export function buildCopiedSoul(
  sourceSoul: EmployeeSoul | undefined,
  newBotId: string,
  now = Date.now(),
): EmployeeSoul {
  if (sourceSoul && sourceSoul.version === 1 && PERSONALITIES[sourceSoul.personality]) {
    const spec = PERSONALITIES[sourceSoul.personality];
    return {
      version: 1,
      employeeId: newBotId,
      personality: sourceSoul.personality,
      traits: Array.isArray(sourceSoul.traits) ? [...sourceSoul.traits] : [],
      baseline: {
        warmth: sourceSoul.baseline?.warmth ?? spec.baseline.warmth,
        volatility: sourceSoul.baseline?.volatility ?? spec.baseline.volatility,
        sociability: sourceSoul.baseline?.sociability ?? spec.baseline.sociability,
      },
      mood: {
        valence: spec.moodBase.valence,
        arousal: spec.moodBase.arousal,
        updatedAt: now,
      },
      activity: {
        recentTurns: [],
      },
      createdAt: now,
    };
  }
  return rollSoul(newBotId, now);
}

/** Picks an owner-scoped pixel avatar preset with random fallback if all 240 combinations are used. */
async function pickFallbackPixelAvatar(root: Employee, targetUserId: string): Promise<string> {
  const existing = await root.all();
  const ownerProfiles = await Promise.all(
    existing.map((emp) => emp.profile().catch(() => undefined)),
  );
  const owned = ownerProfiles.filter((p): p is EmployeeProfile => Boolean(p && p.ownerId === targetUserId));
  const usedPresets = new Set<string>();
  const usedRoles = new Set<string>();
  for (const p of owned) {
    const pixel = resolvePixelAvatar(p.avatar, p.id);
    usedPresets.add(pixelAvatarPreset(pixel.role, pixel.color));
    usedRoles.add(pixel.role);
  }
  const freshRolePresets = PIXEL_AVATAR_ROLES
    .filter((role) => !usedRoles.has(role.id))
    .map((role) => pixelAvatarPreset(role.id, role.defaultColor))
    .filter((preset) => !usedPresets.has(preset));
  const allPresets = PIXEL_AVATAR_ROLES.flatMap((role) =>
    PIXEL_AVATAR_COLORS.map((color) => pixelAvatarPreset(role.id, color.id)),
  );
  const unused = freshRolePresets.length
    ? freshRolePresets
    : allPresets.filter((preset) => !usedPresets.has(preset));
  const pool = unused.length ? unused : allPresets;
  return pool[Math.floor(Math.random() * pool.length)];
}

async function cleanupWrittenFiles(store: Store, files: WrittenDiskFile[]): Promise<void> {
  for (const file of files) {
    if (file.kind === "skill") {
      await store.files.removeSkillAsset(file.key).catch(() => {});
    } else {
      await store.files.removeAvatar("employees", file.employeeId, file.key).catch(() => {});
    }
  }
}

async function precheckCopyAllowance(
  store: Store,
  actor: CopyEmployeeActor,
  targetUser: User,
  bypassQuota: boolean,
): Promise<void> {
  const snapshot = await getBotCreationSnapshot(store, targetUser);
  if (actor.role === "admin") {
    if (!bypassQuota) {
      if (snapshot.globalLimit != null && (snapshot.globalUsed ?? 0) >= snapshot.globalLimit) {
        throw new CopyEmployeeError(
          409,
          "GLOBAL_BOT_QUOTA_EXCEEDED",
          `全站热心市民数量已达上限（${snapshot.globalUsed ?? 0}/${snapshot.globalLimit}）`,
          { snapshot },
        );
      }
      if (snapshot.limit != null && snapshot.used >= snapshot.limit) {
        throw new CopyEmployeeError(
          409,
          "USER_BOT_QUOTA_EXCEEDED",
          `目标用户「${targetUser.username}」的热心市民数量已达上限（${snapshot.used}/${snapshot.limit}）`,
          { snapshot },
        );
      }
    }
    return;
  }

  // Non-admin (operator): target must be allowed to create/receive bots AND have quota room.
  if (!snapshot.canCreate) {
    if (snapshot.reason === "global_quota_full") {
      throw new CopyEmployeeError(
        409,
        "GLOBAL_BOT_QUOTA_EXCEEDED",
        `全站热心市民数量已达上限（${snapshot.globalUsed ?? 0}/${snapshot.globalLimit ?? ""}）`,
        { snapshot },
      );
    }
    if (snapshot.reason === "user_quota_full") {
      throw new CopyEmployeeError(
        409,
        "USER_BOT_QUOTA_EXCEEDED",
        `目标用户「${targetUser.username}」的热心市民数量已达上限（${snapshot.used}/${snapshot.limit ?? ""}）`,
        { snapshot },
      );
    }
    throw new CopyEmployeeError(
      403,
      "BOT_CREATE_FORBIDDEN",
      `目标用户「${targetUser.username}」当前没有创建/接收热心市民的权限`,
      { snapshot },
    );
  }
}

/**
 * One-click atomic copy of a bot to another user (or self):
 * Copies profile, skills (deep-copied assets), sanitized MCP config, active memories,
 * web experiences, and soul personality; strictly excludes Vault, MCP OAuth tokens,
 * chats/sessions/tasks/runs/groups/town memory/triggers/external MCP/browser profiles.
 */
export async function copyEmployeeToUser(
  deps: CopyEmployeeDeps,
  actor: CopyEmployeeActor,
  sourceEmployee: Employee,
  input: CopyEmployeeInput,
): Promise<CopyEmployeeResult> {
  const { store, root } = deps;
  const sourceId = sourceEmployee.employeeId;

  // ---- Phase 1: Authorization, input validation, read snapshot & disk staging ----
  if (!actor?.id || actor.role === "viewer") {
    throw new CopyEmployeeError(403, "FORBIDDEN", "只读账号不能复制热心市民");
  }
  if (sourceEmployee.isDeletingOrResetting()) {
    throw new CopyEmployeeError(409, "EMPLOYEE_BUSY", "这位热心市民正在删除或重置，请稍后再试");
  }

  const targetUserId = typeof input?.targetUserId === "string" ? input.targetUserId.trim() : "";
  if (!targetUserId || targetUserId.length > 128) {
    throw new CopyEmployeeError(400, "INVALID_TARGET", "请选择有效的目标用户");
  }

  let requestedName: string | undefined;
  if (input?.name !== undefined && input.name !== null) {
    if (typeof input.name !== "string") {
      throw new CopyEmployeeError(400, "INVALID_NAME", "热心市民名称无效");
    }
    const trimmed = input.name.trim();
    if (trimmed) {
      if ([...trimmed].length > MAX_EMPLOYEE_NAME_LENGTH) {
        throw new CopyEmployeeError(400, "INVALID_NAME", `热心市民名称不能超过 ${MAX_EMPLOYEE_NAME_LENGTH} 个字符`);
      }
      requestedName = trimmed;
    }
  }

  const includeSkills = input?.includeSkills !== false;
  const includeMcp = input?.includeMcp !== false;
  const includeMcpSecrets = input?.includeMcpSecrets === true;
  const includeMemories = input?.includeMemories !== false;
  const bypassQuota = actor.role === "admin" && input?.bypassQuota === true;

  const sourceProfile = await sourceEmployee.profile();
  if (sourceProfile.ownerId !== actor.id) {
    throw new CopyEmployeeError(404, "EMPLOYEE_NOT_FOUND", "热心市民不存在或无权复制");
  }

  const targetUser = deps.auth ? await deps.auth.user(targetUserId) : await readUserRow(store, targetUserId);
  if (!targetUser || targetUser.disabled || targetUser.role === "viewer") {
    throw new CopyEmployeeError(400, "INVALID_TARGET", "目标用户不存在、已停用或为只读账号，无法接收热心市民");
  }

  // Fast-fail quota & permission check before staging any files on disk.
  await precheckCopyAllowance(store, actor, targetUser, bypassQuota);

  // Flush pending async soul updates & migrate legacy "default" capabilities before reading.
  await flushSoulUpdates(store).catch(() => {});
  if (sourceId === "default") {
    await migrateEmployeeCapabilities(store);
  }

  const [sourceCaps, sourceSkills, sourceOAuthRecords, sourceExperiences, sourceSoul] = await Promise.all([
    store.object<Obj>("employee-capabilities", sourceId),
    includeSkills ? store.objects<Obj>(skillKind(sourceId)) : Promise.resolve<Obj[]>([]),
    includeMcp ? listMcpOAuthRecords(store, sourceId) : Promise.resolve<Map<string, McpOAuthRecord>>(new Map()),
    includeMemories ? store.objects<Obj>("experience:" + sourceId) : Promise.resolve<Obj[]>([]),
    store.object<EmployeeSoul>(SOUL_KIND, sourceId),
  ]);

  // Compute deterministic workspace cwd BEFORE transaction without creating the dir yet.
  const newBotId = id("e");
  const targetCloud = cloudEnabled() ? cloudFor({ ownerId: targetUserId }) : undefined;
  const targetCwd = targetCloud
    ? join(await targetCloud.rootCwd(), botWorkspaceRel(newBotId))
    : process.cwd();

  const writtenFiles: WrittenDiskFile[] = [];

  try {
    // Stage avatar copy on disk (custom raster avatars get a brand-new file & ID; presets stay inline).
    const sourceAvatar = typeof sourceProfile.avatar === "string" ? sourceProfile.avatar : "";
    let copiedAvatar = "";
    if (RASTER_AVATAR_RE.test(sourceAvatar)) {
      let bytes = await store.files.readAvatar("employees", sourceId, sourceAvatar);
      if (!bytes && sourceAvatar.startsWith("blob-")) {
        const legacy = await store.blobData(sourceAvatar);
        if (legacy && legacy.mime === "image/webp") bytes = Buffer.from(legacy.data);
      }
      if (bytes) {
        const newAvatarId = id("avatar-");
        await store.files.writeAvatar("employees", newBotId, newAvatarId, bytes);
        writtenFiles.push({ kind: "avatar", employeeId: newBotId, key: newAvatarId });
        copiedAvatar = newAvatarId;
      } else {
        copiedAvatar = await pickFallbackPixelAvatar(root, targetUserId);
      }
    } else if (sourceAvatar && isAvatarPreset(sourceAvatar)) {
      copiedAvatar = sourceAvatar;
    } else {
      copiedAvatar = await pickFallbackPixelAvatar(root, targetUserId);
    }

    // Stage deep-copied skill asset files on disk so future source updates never unlink target's files.
    const stagedSkills: StagedSkillRecord[] = [];
    for (const skill of sourceSkills) {
      if (!skill || typeof skill.id !== "string" || !skill.id) continue;
      const rawAssets: Obj[] = Array.isArray(skill.assets) ? skill.assets : [];
      const nextAssets: Array<{ path: string; file: string; mode: number }> = [];
      for (const asset of rawAssets) {
        if (!asset || typeof asset.path !== "string" || !asset.path) continue;
        const rawBytes = asset.file
          ? await store.files.readSkillAsset(String(asset.file))
          : asset.blob
            ? (await store.blobData(String(asset.blob)))?.data
            : undefined;
        if (!rawBytes) {
          throw new CopyEmployeeError(500, "SKILL_ASSET_MISSING", `技能「${skill.name || skill.id}」的资源文件缺失，无法复制`);
        }
        const newAssetKey = id("skill-");
        await store.files.writeSkillAsset(newAssetKey, Buffer.from(rawBytes));
        writtenFiles.push({ kind: "skill", key: newAssetKey });
        nextAssets.push({
          path: asset.path,
          file: newAssetKey,
          mode: typeof asset.mode === "number" ? asset.mode : 0o600,
        });
      }
      stagedSkills.push({
        id: skill.id,
        name: typeof skill.name === "string" && skill.name ? skill.name : skill.id,
        description: typeof skill.description === "string" ? skill.description : "",
        path: "sqlite:skill/" + skill.id,
        employeeId: newBotId,
        content: typeof skill.content === "string" ? skill.content : "",
        assets: nextAssets,
        ...(typeof skill.digest === "string" ? { digest: skill.digest } : {}),
      });
    }

    // Sanitize MCP definitions, memories, experiences, and soul in memory before acquiring DB write lock.
    const now = Date.now();
    const mcpResult = includeMcp
      ? sanitizeMcpForCopy(sourceCaps?.mcp, sourceOAuthRecords, {
          includeMcpSecrets,
          stripEnvTemplates: actor.role === "admin" && targetUser.role !== "admin",
        })
      : { mcp: {}, mcpCopied: 0, mcpSecretsStripped: [], mcpOAuthExcluded: [] };

    const memoryResult = includeMemories
      ? sanitizeMemoriesForCopy(sourceProfile.memories, now)
      : { memories: [], memoriesCopied: 0, memoriesSkipped: 0 };

    const sanitizedExperiences = includeMemories
      ? sanitizeExperiencesForCopy(sourceExperiences, now)
      : [];

    const copiedSoul = buildCopiedSoul(sourceSoul, newBotId, now);
    const targetOwnerBond = createBond(newBotId, targetUserId, true, now);

    // Ensure root.members is loaded before entering transaction so name resolution & afterCommit registration are exact.
    await root.all();

    // ---- Phase 2: Atomic DB transaction ----
    let finalName = "";
    let freshTargetUsername = targetUser.username;

    await store.transaction(async () => {
      if (sourceEmployee.isDeletingOrResetting()) {
        throw new CopyEmployeeError(409, "EMPLOYEE_BUSY", "这位热心市民正在删除或重置，请稍后再试");
      }
      const latestSource = await sourceEmployee.profile();
      if (latestSource.ownerId !== actor.id) {
        throw new CopyEmployeeError(404, "EMPLOYEE_NOT_FOUND", "热心市民不存在或无权复制");
      }

      const freshTarget = await readUserRow(store, targetUserId);
      if (!freshTarget || freshTarget.disabled || freshTarget.role === "viewer") {
        throw new CopyEmployeeError(400, "INVALID_TARGET", "目标用户不存在、已停用或为只读账号，无法接收热心市民");
      }
      freshTargetUsername = freshTarget.username;

      // Re-sanitize MCP if target's role changed between Phase 1 and Phase 2 (e.g. admin demoted to operator).
      const effectiveMcpResult =
        includeMcp && includeMcpSecrets && actor.role === "admin" && targetUser.role === "admin" && freshTarget.role !== "admin"
          ? sanitizeMcpForCopy(sourceCaps?.mcp, sourceOAuthRecords, {
              includeMcpSecrets: true,
              stripEnvTemplates: true,
            })
          : mcpResult;
      if (effectiveMcpResult !== mcpResult) {
        mcpResult.mcp = effectiveMcpResult.mcp;
        mcpResult.mcpCopied = effectiveMcpResult.mcpCopied;
        mcpResult.mcpSecretsStripped = effectiveMcpResult.mcpSecretsStripped;
        mcpResult.mcpOAuthExcluded = effectiveMcpResult.mcpOAuthExcluded;
      }

      // Resolve unique bot name for targetUserId inside the write transaction.
      const allEmployees = await root.all();
      const targetNames: string[] = [];
      for (const emp of allEmployees) {
        if (emp.deleting || emp.deleted) continue;
        const p = await emp.profile().catch(() => undefined);
        if (p && p.ownerId === targetUserId) targetNames.push(p.name);
      }
      finalName = pickCopiedEmployeeName(latestSource.name, requestedName, targetNames);

      // Authoritative transactional permission + quota reservation (+ employee_meta insert + default_bot_provisioned = 1).
      await assertAndReserveBotInTx(store, {
        actor: { id: actor.id, role: actor.role },
        targetUserId,
        mode: "copy",
        bypassQuota,
        botId: newBotId,
        botName: finalName,
        createdAt: now,
      });

      // Persist clean EmployeeProfile (strictly excluding chatSession, executionCwds, handoffPolicy, host cwd, tasks, runs).
      // Copy sleepSchedule (cloned), syncing initial sleeping state immediately if copied inside an active sleep window.
      const copiedSleepSchedule = normalizeSleepSchedule(latestSource.sleepSchedule);
      const copiedSleepWin = copiedSleepSchedule?.enabled ? evaluateSleepWindow(copiedSleepSchedule, now) : undefined;
      const copiedSleeping = Boolean(copiedSleepWin?.inWindow);
      const newProfile: EmployeeProfile = {
        id: newBotId,
        name: finalName,
        avatar: copiedAvatar,
        instruction: latestSource.instruction || "",
        ...(latestSource.instructionItems && { instructionItems: structuredClone(latestSource.instructionItems) }),
        ownerId: targetUserId,
        enabled: true,
        deliveryReviewEnabled: false,
        sleeping: copiedSleeping,
        ...(copiedSleeping ? { sleepSource: "schedule" as const } : {}),
        ...(copiedSleepSchedule ? { sleepSchedule: { ...copiedSleepSchedule } } : {}),
        public: false,
        workStart: "00:00",
        workEnd: "00:00",
        idleMinutes: typeof latestSource.idleMinutes === "number" ? latestSource.idleMinutes : 10,
        takeoverSeconds: typeof latestSource.takeoverSeconds === "number" ? latestSource.takeoverSeconds : 15,
        desktopAskAfter: typeof latestSource.desktopAskAfter === "number" ? latestSource.desktopAskAfter : 0,
        cwd: targetCwd,
        memories: memoryResult.memories,
        orbit: [],
      };
      await store.save("employee", newBotId, newProfile);

      // Persist employee-capabilities (MCP + legacy skills array; strictly omit host skillsDirectory).
      const copiedCapabilities: Obj = {
        mcp: mcpResult.mcp,
        skills: includeSkills && Array.isArray(sourceCaps?.skills) ? structuredClone(sourceCaps.skills) : [],
      };
      await store.save("employee-capabilities", newBotId, copiedCapabilities);

      // Persist deep-copied skills.
      const destSkillKind = skillKind(newBotId);
      for (const skill of stagedSkills) {
        await store.save(destSkillKind, skill.id, skill);
      }

      // Persist sanitized web operational experiences.
      const destExperienceKind = "experience:" + newBotId;
      for (const exp of sanitizedExperiences) {
        await store.save(destExperienceKind, exp.id, exp);
      }

      // Persist copied soul personality & fresh owner bond (strictly excluding source bonds).
      await store.save(SOUL_KIND, newBotId, copiedSoul);
      await store.save(BOND_KIND, bondStorageId(newBotId, targetOwnerBond.peerKey), targetOwnerBond);

      // Register in-memory Employee instance only after transaction commits cleanly.
      store.afterCommit(() => {
        if (!root.members.has(newBotId)) {
          root.members.set(newBotId, new Employee(store, root.vaults, root.runtime, newBotId, root));
        }
        if (copiedSleepSchedule?.enabled) {
          void root.armSleepTimer();
        }
      });
    });

    // ---- Phase 3: Post-commit side effects ----
    if (targetCloud) {
      await targetCloud.ensureDir(botWorkspaceRel(newBotId)).catch(() => {});
    }

    const emit = deps.emit ?? ((type: string, data: Obj) => root.runtime.emit(type, data));
    emit("employee_changed", {
      employeeId: newBotId,
      ownerId: targetUserId,
      copied: true,
      copiedFrom: sourceId,
      copiedBy: actor.id,
      name: finalName,
    });

    return {
      employee: {
        id: newBotId,
        name: finalName,
        avatar: copiedAvatar,
        ownerId: targetUserId,
        targetUsername: freshTargetUsername,
      },
      summary: {
        skillsCopied: stagedSkills.length,
        mcpCopied: mcpResult.mcpCopied,
        mcpSecretsStripped: mcpResult.mcpSecretsStripped,
        mcpOAuthExcluded: mcpResult.mcpOAuthExcluded,
        memoriesCopied: memoryResult.memoriesCopied,
        memoriesSkipped: memoryResult.memoriesSkipped,
        experiencesCopied: sanitizedExperiences.length,
        vaultCopied: 0,
      },
    };
  } catch (error) {
    // Roll back every staged disk file so failed/aborted copies leave zero orphans.
    await cleanupWrittenFiles(store, writtenFiles);
    if (error instanceof BotLimitError || error instanceof CopyEmployeeError) {
      throw error;
    }
    throw error;
  }
}
