/**
 * Unified per-call and per-phase execution target router (cloud vs. online local clients).
 *
 * Design invariants:
 * - Default to cloud (or the current phase/session's bound side when omitted).
 * - Explicit `target: "client"` / `"cloud"` (and optional `clientId`) lets the scheduler mix
 *   cloud and client operations freely within a single session or task.
 * - On non-Windows cloud runtimes, Windows drive paths (e.g. `D:\...`) without an explicit
 *   `target` are automatically routed to an unambiguous online Windows client instead of
 *   failing against the Linux cloud filesystem.
 * - Never silently fall back to the other side when a requested client is offline or ambiguous.
 * - Strict owner isolation: only clients owned by `session.ownerId` are reachable, and guest
 *   group requests can never touch the owner's local clients.
 */
import { cloudEnabled, cloudFor, type CloudRuntime } from "./cloud";
import { LocalAgentUnavailable, type Agent, type LocalAgents } from "./local-agent";
import type { Session } from "./store";
import { assert, type Obj } from "./util";

export type ExecutionTarget = "cloud" | "client";

/**
 * Thrown when a hybrid step requires an offline client so employee tasks can park cleanly
 * in `recovering` with `waitClient` and auto-resume once the client reconnects.
 */
export class ClientOfflineWaitError extends Error {
  constructor(message: string, readonly waitClient: string) {
    super(message);
    this.name = "ClientOfflineWaitError";
  }
}

export type ExecutionEndpoint = {
  side: ExecutionTarget;
  agent?: Agent;
  cloud?: CloudRuntime;
  cwd: string;
  platform: string;
  windows: boolean;
  clientId?: string;
  clientName?: string;
  /** True when the call explicitly chose a target or was auto-routed away from session default. */
  explicit: boolean;
};

export type OnlineClientSummary = {
  id: string;
  name: string;
  platform: string;
  cwd: string;
  browser: "local" | "cloud";
  prefer: "client" | "cloud";
  preferred?: boolean;
  reconnecting?: boolean;
};

export const EXECUTION_TARGET_PROPS: Obj = {
  target: {
    type: "string",
    enum: ["cloud", "client"],
    description: '可选：执行位置（"cloud"/"client"）；省略沿用当前端。仅上下文有在线客户端且需访问本机时可传 "client"，无客户端或云端路径禁用。',
  },
  clientId: {
    type: "string",
    description: '可选：target="client" 且有多台在线客户端时指定目标客户端 ID，单端可省略。',
  },
};

export function isWindowsDrivePath(value: unknown): boolean {
  return typeof value === "string" && /^[a-zA-Z]:[\\/]/.test(value.trim());
}

export function isServerArchivePath(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("sqlite:") || trimmed.startsWith("/api/files/") || trimmed.startsWith("/api/blobs/")) return true;
  return /^https?:\/\/[^/?#]+\/api\/(?:files|blobs)\//i.test(trimmed);
}

/** True when a path unmistakably refers to the cloud-isolated user filesystem or server archive, never a local client path. */
export function isCloudOnlyPath(value: unknown): boolean {
  if (isServerArchivePath(value)) return true;
  if (typeof value !== "string") return false;
  const normalized = value.trim().replaceAll("\\", "/");
  if (!normalized || isWindowsDrivePath(normalized)) return false;
  return /(?:^|\/)\.vega-users\/[a-zA-Z0-9_-]{1,100}(?:\/|$)/.test(normalized);
}

function findCloudOnlyPathHint(pathHint: unknown): string | undefined {
  if (Array.isArray(pathHint)) {
    for (const item of pathHint) {
      if (typeof item === "string" && isCloudOnlyPath(item)) return item.trim();
    }
    return undefined;
  }
  return typeof pathHint === "string" && isCloudOnlyPath(pathHint) ? pathHint.trim() : undefined;
}

function hasWindowsDriveHint(pathHint: unknown): boolean {
  if (Array.isArray(pathHint)) return pathHint.some((item) => !isServerArchivePath(item) && isWindowsDrivePath(item));
  return !isServerArchivePath(pathHint) && isWindowsDrivePath(pathHint);
}

/**
 * List online clients belonging to `ownerId` that accept hybrid/client work.
 * By default includes clients currently in their transient reconnect grace window (`agent.reconnecting`)
 * so `hub.request()` can queue operations smoothly instead of failing mid-recovery.
 */
export function listAvailableClients(
  hub: LocalAgents | undefined,
  ownerId?: string,
  preferredClientId?: string,
  includeCloudPrefer = false,
  includeReconnecting = true,
): OnlineClientSummary[] {
  if (!hub || !ownerId) return [];
  const rows: OnlineClientSummary[] = [];
  for (const item of hub.list(ownerId)) {
    const agent = hub.active(ownerId, item.id);
    if (!agent || (!includeReconnecting && agent.reconnecting)) continue;
    const prefer = agent.prefer === "cloud" ? "cloud" : "client";
    if (!includeCloudPrefer && prefer === "cloud") continue;
    rows.push({
      id: agent.clientId,
      name: agent.name,
      platform: agent.platform,
      cwd: agent.cwd,
      browser: agent.browser || "local",
      prefer,
      ...(preferredClientId && agent.clientId === preferredClientId ? { preferred: true } : {}),
      ...(agent.reconnecting ? { reconnecting: true } : {}),
    });
  }
  return rows;
}

function formatClientChoices(clients: OnlineClientSummary[]): string {
  return clients.map((c) => `${c.name}（id=${c.id}, ${c.platform}, cwd=${c.cwd}）`).join("；");
}

function pickClient(opts: {
  session: Session;
  hub: LocalAgents;
  requestedClientId?: string;
  requireWindows?: boolean;
  guest?: boolean;
  pauseOnOffline: boolean;
}): Agent {
  const { session, hub, requestedClientId, requireWindows, guest, pauseOnOffline } = opts;
  assert(!guest, "群聊中非归属用户的消息不能访问归属用户的本机客户端。");
  assert(session.ownerId, "当前会话缺少归属账号，无法路由到本机客户端。");

  const boundBrowserClientId = session.localBrowser ? (session.browserClientId || session.clientId) : undefined;
  const failOffline = (message: string, waitKey: string, nonParkingMessage?: string): never => {
    if (pauseOnOffline) throw new LocalAgentUnavailable(message);
    // Only park the session waiting for reconnect when this session is explicitly bound to that client.
    // Unbound cloud sessions with 0 online clients must receive a normal tool error instead of hanging.
    if (boundBrowserClientId && waitKey === boundBrowserClientId) {
      throw new ClientOfflineWaitError(message, waitKey);
    }
    throw new Error(nonParkingMessage || message);
  };

  if (requestedClientId) {
    const agent = hub.active(session.ownerId, requestedClientId);
    if (!agent) {
      return failOffline(
        `指定的客户端（${requestedClientId}）当前未在线；本步未执行，不会改在云端或其他设备执行。`,
        requestedClientId,
        `指定的客户端（${requestedClientId}）当前未在线；本步未执行，不会改在云端或其他设备执行，也不会自动挂起。请核对当前可用执行节点或继续在云端完成；仅当任务确实硬依赖该设备时，再通过 task_ask_user 请用户连接该客户端。`,
      );
    }
    if (agent.prefer === "cloud" && (!session.localAgent || session.clientId !== agent.clientId)) {
      throw new Error(`客户端「${agent.name}」当前设置为仅云端执行，未派发本机操作。`);
    }
    if (requireWindows && agent.platform !== "windows") {
      throw new Error(`目标路径为 Windows 盘符，但指定客户端「${agent.name}」平台为 ${agent.platform}；本步未执行。`);
    }
    return agent;
  }

  // If this session/phase is already bound to a specific client, prefer that same client first.
  if (session.localAgent && session.clientId) {
    const bound = hub.active(session.ownerId, session.clientId);
    if (bound && (!requireWindows || bound.platform === "windows")) {
      return bound;
    }
  }

  const all = listAvailableClients(hub, session.ownerId, session.preferredClientId, false, true);
  const candidates = requireWindows ? all.filter((c) => c.platform === "windows") : all;

  // Prefer the originating client when the user sent the message from a desktop client.
  if (session.preferredClientId) {
    const preferred = candidates.find((c) => c.id === session.preferredClientId);
    if (preferred) {
      const agent = hub.active(session.ownerId, preferred.id);
      if (agent) return agent;
    }
  }

  if (candidates.length === 1) {
    const agent = hub.active(session.ownerId, candidates[0].id);
    if (agent) return agent;
  }

  if (candidates.length > 1) {
    throw new Error(
      `当前账号有 ${candidates.length} 台在线${requireWindows ? " Windows " : ""}客户端（${formatClientChoices(candidates)}），无法自动确定目标电脑；请指定 clientId，或先询问用户确认要在哪台电脑执行。本步未执行。`,
    );
  }

  // Zero eligible clients: explain clearly if one is online but set to cloud-only.
  const allWithCloudOnly = listAvailableClients(hub, session.ownerId, session.preferredClientId, true);
  const cloudOnly = allWithCloudOnly.filter((c) => c.prefer === "cloud" && (!requireWindows || c.platform === "windows"));
  if (cloudOnly.length) {
    throw new Error(
      `在线客户端（${cloudOnly.map((c) => c.name).join("、")}）当前设置为仅云端模式，无法执行本机操作；如需在本机执行请调整客户端设置。本步未执行。`,
    );
  }

  const defaultWaitKey = requireWindows
    ? "windows:*"
    : (boundBrowserClientId || session.preferredClientId || "*");
  return failOffline(
    requireWindows
      ? "目标路径指向 Windows 盘符，但当前没有在线的 Windows 客户端；本步未执行，不会改在云端执行。请先启动并连接本机客户端。"
      : "当前没有在线的本机客户端；本步未执行，不会改在云端执行。请先启动并连接本机客户端。",
    defaultWaitKey,
    requireWindows
      ? "目标路径指向 Windows 盘符，但当前没有在线的 Windows 客户端；本步未执行，不会改在云端执行，也不会自动挂起。若无需访问用户本机请改用云端路径；仅当任务确实硬依赖用户本机文件时，再通过 task_ask_user 请用户启动并连接本机 Windows 客户端。"
      : '当前没有在线的本机客户端，禁止使用 target="client"；本步未执行，不会改在云端执行，也不会自动挂起。请继续在云端完成；仅当任务确实硬依赖用户本机环境且云端无法替代时，再通过 task_ask_user 请用户启动并连接本机客户端。',
  );
}

/**
 * Resolve the concrete execution endpoint for a single tool call or specialist phase.
 */
export async function resolveExecutionEndpoint(opts: {
  session: Session;
  hub: LocalAgents;
  args?: Obj;
  pathHint?: unknown;
  guest?: boolean;
  explicitCwd?: string;
}): Promise<ExecutionEndpoint> {
  const { session, hub, args, pathHint, guest, explicitCwd } = opts;
  const rawTarget = typeof args?.target === "string" && args.target.trim() ? args.target.trim() : undefined;
  const rawClientId = typeof args?.clientId === "string" && args.clientId.trim() ? args.clientId.trim() : undefined;

  if (rawTarget !== undefined) {
    assert(rawTarget === "cloud" || rawTarget === "client", 'target 只能为 "cloud" 或 "client"');
  }
  if (rawClientId !== undefined) {
    assert(/^[a-f0-9-]{32,36}$/.test(rawClientId), "clientId 格式无效");
    assert(rawTarget !== "cloud", 'target="cloud" 时不能同时指定 clientId');
  }

  const requestedTarget: ExecutionTarget | undefined = rawTarget
    ? (rawTarget as ExecutionTarget)
    : rawClientId
      ? "client"
      : undefined;

  const cloudWindows = cloudEnabled()
    ? false
    : (process.platform === "win32" || (!session.localAgent && isWindowsDrivePath(session.cwd)));
  const cloudPlatform = cloudWindows ? "windows" : (cloudEnabled() ? "linux" : process.platform);

  const makeCloud = async (explicit: boolean): Promise<ExecutionEndpoint> => {
    const cloud = cloudFor({ ownerId: session.ownerId, localAgent: false });
    let cwd: string;
    if (explicitCwd) {
      cwd = explicitCwd;
    } else if (!session.localAgent) {
      cwd = session.cwd;
    } else {
      cwd = session.executionCwds?.server || (cloud ? (await cloud.identity()).cwd : process.cwd());
    }
    return {
      side: "cloud",
      cloud,
      cwd,
      platform: cloudPlatform,
      windows: cloudWindows,
      explicit,
    };
  };

  const makeClient = (agent: Agent, explicit: boolean): ExecutionEndpoint => {
    let cwd: string;
    if (explicitCwd) {
      cwd = explicitCwd;
    } else if (session.localAgent && session.clientId === agent.clientId) {
      cwd = session.cwd;
    } else {
      cwd = session.executionCwds?.["client:" + agent.clientId] || agent.cwd;
    }
    return {
      side: "client",
      agent,
      cwd,
      platform: agent.platform,
      windows: agent.platform === "windows",
      clientId: agent.clientId,
      clientName: agent.name,
      explicit,
    };
  };

  // 1. Explicit cloud target.
  if (requestedTarget === "cloud") {
    return makeCloud(true);
  }

  // 2. Explicit client target (or explicit clientId).
  if (requestedTarget === "client") {
    const cloudPath = findCloudOnlyPathHint(pathHint);
    if (cloudPath) {
      throw new Error(
        `目标路径（${cloudPath}）属于云端隔离工作区或服务端存档，不可能存在于本机客户端；禁止传 target="client"。请省略 target 或使用 target="cloud" 在云端排查。`,
      );
    }
    const agent = pickClient({
      session,
      hub,
      requestedClientId: rawClientId,
      requireWindows: hasWindowsDriveHint(pathHint),
      guest,
      pauseOnOffline: Boolean(session.localAgent && (!rawClientId || rawClientId === session.clientId)),
    });
    return makeClient(agent, true);
  }

  // 3. Omitted target: keep bound local session behavior (strict pause when unbound/offline).
  if (session.localAgent) {
    if (!session.clientId) {
      throw new LocalAgentUnavailable("此历史会话尚未绑定客户端，请在输入框旁选择执行客户端后继续；不会自动选择设备或重试操作。");
    }
    const agent = hub.active(session.ownerId, session.clientId);
    if (!agent) {
      const online = !!session.ownerId && hub.list(session.ownerId).length > 0;
      throw new LocalAgentUnavailable(
        online
          ? "本会话绑定的执行客户端当前不在线；本次未执行任何操作，也不会改绑到其它设备或云端。请在该客户端上线后回复「继续」。"
          : undefined,
      );
    }
    return makeClient(agent, false);
  }

  // 4. Omitted target on a cloud/server session: auto-route Windows drive paths when cloud is non-Windows.
  if (!cloudWindows && hasWindowsDriveHint(pathHint) && !guest && session.ownerId) {
    const agent = pickClient({
      session,
      hub,
      requireWindows: true,
      guest,
      pauseOnOffline: false,
    });
    return makeClient(agent, true);
  }

  // 5. Default: cloud/server.
  return makeCloud(false);
}

/** Build a concise dynamic prompt summary of available execution nodes for hybrid routing. */
export function formatExecutionNodesPrompt(
  session: Session,
  hub: LocalAgents | undefined,
  opts: { guest?: boolean } = {},
): string {
  if (opts.guest || !session.ownerId || !hub) return "";
  const cloudPlatform = cloudEnabled() ? "linux" : (process.platform === "win32" ? "windows" : process.platform);
  const cloudCwd = !session.localAgent ? session.cwd : (session.executionCwds?.server || "（云端私有工作区）");
  const clients = listAvailableClients(hub, session.ownerId, session.preferredClientId, false);
  if (!clients.length) {
    const cloudOnlyClients = listAvailableClients(hub, session.ownerId, session.preferredClientId, true).filter(
      (c) => c.prefer === "cloud",
    );
    const clientStatus = cloudOnlyClients.length
      ? `在线可用本机客户端：0 台（已连接客户端均设置为仅云端模式）；严禁给任何工具或阶段传 target="client"（会直接报错），请留在云端完成。`
      : `在线本机客户端：0 台（当前无在线客户端）；严禁给任何工具或阶段传 target="client"（既不可达也不会自动挂起）。若云端路径报错请在云端排查；仅当任务确实硬依赖用户本机环境且云端无法替代时，再通过 task_ask_user 请用户启动并连接本机客户端。`;
    return (
      `\n[可用执行节点]\n` +
      `- cloud | ${cloudPlatform} | cwd=${cloudCwd}${!session.localAgent ? " | 当前默认端" : ""}\n` +
      `- ${clientStatus}`
    );
  }
  const clientLines = clients.map((c) => {
    const tags = [c.platform, `cwd=${c.cwd}`, c.browser === "local" ? "本机Chrome可用" : "云端Chrome"];
    if (c.preferred) tags.push("来源设备/优先");
    if (session.localAgent && session.clientId === c.id) tags.push("当前默认端");
    return `- clientId=${c.id} | 名称=${c.name} | ${tags.join(" | ")}`;
  });
  return (
    `\n[可用执行节点（云端 + 本机混合协同）]\n` +
    `- cloud | ${cloudPlatform} | cwd=${cloudCwd}${!session.localAgent ? " | 当前默认端" : ""}\n` +
    `${clientLines.join("\n")}\n` +
    `路由原则：常规开发、单测、文档与编译默认在 cloud 执行；当用户明确指向本机路径/盘符/本机软件，或云端无法连接本地/内网数据库、本地服务、本地配置需要到本机拉取代码并启服务验证时，给工具（read/write/edit/bash/polaris/workspace_probe）或阶段专家（code_agent/browser_agent/ui_polish_agent）传 target="client"${clients.length > 1 ? '（多台在线时请指定 clientId，拿不准目标电脑时先询问用户）' : ""}；严禁拿云端工作区路径（如 /.vega-users/...）或服务端存档路径传 target="client"；在本地阶段也可显式传 target="cloud" 访问云端文件/命令。` +
    `云端开发 + 本地验证协作时：云端先 commit 并 push 分支（把 repo、branch、commitSha 记入 task_brief），再到本机核对仓库目录与 git status；用户明确要求 worktree 时才用 worktree，未要求且工作区干净直接拉取切换，若本机目录不明或有未提交改动先向用户确认，严禁静默覆盖/reset/stash；本机临时启动的验证服务（detach=true）测完立即关闭。`
  );
}
