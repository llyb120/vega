import {recoveryDecision,recoveryDecisionTask} from "../../core/recovery-decision";
import {rsiScopeTurn} from "../../core/rsi-scope";
import {parseIntentNotes,intentCorrectionSummary} from "../../../shared/intent-annotations";
import {readMatterRsiStatuses} from "../../core/rsi-status";
import { matterExecutionTargets } from "../../core/matter-execution-records";
import {readBotActiveIntents,currentIntentCorrection,ActiveIntentChanged,InvalidActiveIntentCursor} from "../../core/bot-active-intents";
import {personalAttentionScope} from "../../core/matter-attention";
import { HistoryCatalog,validCatalogId,validHistoryCursor, validMatterActivityCursor,validDirectoryCursor } from "../../core/historical-matters";
import {rsiTurnDecision,RSI_NATURAL_DECISION,type RsiNaturalStoredDecision} from "../../core/rsi-natural-control";
import {readRsiMatterGrant,hasRsiMatterEdge,bindStoppedRsiRegrant} from "../../core/rsi-matter";
import {listRegisteredMatters,readBotArtifactFeed,readMatterFeed,MatterTimelineChanged,currentMatterDecisionKey,readMatterConversationDecisions,matterDirectoryProgress,workspaceUpdateTabs,workspaceUpdateState,workspaceUpdateReceipt,pendingWorkspaceUpdate,presentedWorkspaceUpdateReceipt,acknowledgeWorkspaceUpdate,type WorkspaceUpdateTab} from "../../core/matter-outcomes";
import { performanceTaskFence, readTaskPerformance } from "../../core/task-performance";
import {tabScope} from "../../core/server-tab-pool";
import {saveServerTabCapacity,serverTabCapacityStatus} from "../../core/server-tab-capacity-config";
import { deliveryProofSlice, publishedHistory } from "../../core/delivery-versions";
import { matterPage, registeredMatter, bindMatterReply,memberKey,type MatterMember,type MatterReplyBinding } from "../../core/matters";
import { isPartialDelivery } from "../../../shared/task-delivery.js";
import { chatVersionIndex } from "../../core/chat-version-index";
import { committedArchiveMedia, verifiedVideoBuffer } from "../../core/verification-media";
import { botMigration } from "../../core/bot-group-migration";
import { SHARED_VIEW, sharedDebugCards, sharedDebugPage } from "../../core/shared-dialog-debug";
import {
  botAccess, botAlerts, botDialog, BOT_ARCHIVE, BOT_SHARE, changeShare, cleanTag, currentTag, dialogHistory,
  getShare, historyPublicationGrant, memberPermissions, sharedTask, tagCommand, taskCreator, taskTag, botTagCatalog, registerBotTag, type BotShare,
} from "../../core/bot-sharing";
import { readFlowCalls } from "../../core/flow-calls";
import { buildFlowCallSummaries, readFlowCallDetail } from "../../core/flow-audit";
import { readAuditInputManifest, readAuditInputChunk } from "../../core/audit-input-archive";
import { conversationArtifacts } from "../../core/conversation-artifacts";
import { updateEmployeeAvatar, updateUserAvatar } from "../../core/employee-avatar";
import { employeeMoodWeather } from "../../core/soul";
import { userExperienceGraph } from "../../core/experience-access";
import { isReportSave,saveArtifactReview } from "../../core/artifact-annotations";
import { DELIVERY,type ArtifactReview } from "../../../shared/artifact-annotations";
import {matterBrowserShots,shotPosition,privateCapturePath} from "../../core/matter-browser-shots";
import { historicalStepId } from "../../core/bot-artifact-archive";
import { retiredContext,RETIRED_TASK_HISTORY } from "../../core/retired-task-history";
import { isFinalDeliveryVersionStatus } from "../../../shared/delivery-version-history";
import { interimDisplay } from "../../core/interim-delivery";
import { alignmentEnabled, requirementView } from "../../core/requirement-alignment";
import { chatHistory, chatTaskSummary, withoutStepOutputs } from "../../core/chat-page";
import { searchTasks as searchTaskEntries, type TaskSearchStatusFilter } from "../../../shared/task-search";
import { isSystemUsageTask, systemUsageTaskLabel, usageSceneLabel } from "../../../shared/usage-tasks";
import { sanitizeTaskForDisplay } from "../../../shared/phase-audit-display";
import type { UsageDimension, UsageQueryFilter, UsageSortKey } from "../../core/store";
import { inputCacheHitRate } from "../../../shared/usage-cache";
import { canConfigureEmployee, employeeCapabilities } from "../../core/employee-capabilities";
import { submitTaskCredential } from "../../core/task-credential";
import { decideVegaControl } from "../../core/vega-control";
import { publishedStatus, publishPrinciples, listPublishedPrinciples, readPublishedPrinciples, importPublishedPrinciples } from "../../core/principle-publications";
import { savePrincipleItems, setWorkPrinciples, workPrincipleDocument, ruleHistory, selectRuleVersion, revisionOf, versionHeads } from "../../core/work-principles";
import {
  browserTabs,
  browserScreenshot,
  browserControl,
  taskBrowserTabs,
  openTaskBrowserTab,
} from "../../core/browser-preview";
import { externalMcpApi } from "../../core/external-mcp";
import { triggersApi } from "../../core/triggers";
import { deleteUserPreview, listUserPreviews, materializeHtmlPreview, sendHtmlPreviewFormError, zipUserPreview, type PreviewRecord } from "../../core/previews";
import {
  createWorkspaceFile,
  createWorkspaceFolder,
  createWorkspaceZip,
  deleteWorkspaceEntries,
  listWorkspaceDir,
  moveOrCopyWorkspaceEntries,
  normalizeRelPath,
  readWorkspaceText,
  renameWorkspaceEntry,
  resolveWorkspace,
  resolveWorkspaceDownload,
  saveWorkspaceText,
  searchWorkspace,
  uploadWorkspaceFiles,
} from "../../core/workspace-files";
import {
  publicOrigin,
  publicSiteURL,
  principal,
  isHtmlPreviewFormPost,
  HTML_PREVIEW_FORM_MAX_BYTES,
} from "../../core/http-auth";
import { authRoute, bodyForm, bodyJSON } from "../../core/http-auth-routes";
import { AuthError, check, type Principal, type User } from "../../core/auth";
import { basename, extname, join } from "node:path";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { once } from "node:events";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import {
  defineEventHandler,
  getRequestURL,
  getRequestHeaders,
  readBody,
  createError,
  setHeader,
  setResponseStatus,
  send,
  sendStream,
  type H3Event,
} from "h3";
import { app, employeeLive, type Application } from "../../core/application";
import { ended, taskNoticeId, canChainFrom, isScheduleTemplate, type Employee, type Task } from "../../core/employee";
import { ATTACHMENT_BYTES, safeFileName, storeAttachments, VIDEO_UPLOAD_MAX_BYTES } from "../../core/attachments";
import { VIDEO_PREFIX_BYTES } from "../../../shared/transport-stream.js";
import { attachmentMime, isVideoExtension, isVideoMime, sniffVideoBytes, videoMimeForPath } from "../../core/media";
import { inspectContainer } from "../../core/container-directory";
import { cloudFor, cloudEnabled, cloudHealthy, type CloudRuntime } from "../../core/cloud";
import { newCommand } from "../../core/new-session";
import { independentIntent,separateDmTasks,intentCorrectionText } from "../../core/task-routing";
import { clientBaseName, clientPackage } from "../../core/client-package";
import { CLIENT_BODY_LIMIT } from "../../core/client-socket";
import { installBrowserExtension } from "../../core/local-extension";
import { assert, filterAsync, id, object, type Obj } from "../../core/util";
import { Context } from "../../core/context";
import { createExpertExport, expertExportChunks, expertExportName } from "../../core/expert-export";
import { createSessionExportStream, safeExportFilename } from "../../core/session-export";
import { loadTaskBrief } from "../../core/phase-context";
import { maskedConfig, modelEntries } from "../../core/config";
import { BotLimitError, getBotCreationSnapshot, getBotPolicy, saveBotPolicy } from "../../core/bot-policy";
import { TokenBudgetTrippedError, parseTokenBudgetPatch } from "../../core/token-budget";
import { summarizeTokenBudget } from "../../../shared/token-budget";
import { CopyEmployeeError, listCopyTargets } from "../../core/employee-copy";
import {
  getUserConfig,
  listUserCatalogModels,
  redactMessageForViewer,
  redactSessionForViewer,
  unsealUserProviders,
} from "../../core/user-config";
import { isUserScopedSelection } from "../../../shared/user-config";
import { mergeCatalogModels } from "../../../shared/reasoning-efforts";
import type { BlobStreamSource, FileStreamSource, Session, Store } from "../../core/store";
import type { ChatTaskRef } from "../../../shared/chat-quote";
import presets from "../../../shared/provider-presets.json";

const PRESETS_ETAG = '"' + createHash("sha256").update(JSON.stringify(presets)).digest("base64url").slice(0, 16) + '"';
const CLOUD_STREAM_CHUNK_BYTES = 4 << 20;
const ADMIN_DRAIN_MAX_WAIT_MS = 30_000;

export type DrainableEngine = Application["engine"] & {
  beginDrain?: () => void;
  isDraining?: () => boolean;
  waitIdle?: (timeoutMs: number) => Promise<boolean>;
};

export async function healthStatus(
  state: {
    engine: Pick<DrainableEngine, "chrome" | "employee" | "isDraining">;
    lockLost?: boolean;
  },
  opts?: {
    readiness?: boolean;
    cloud?: boolean;
    cloudHealthy?: () => Promise<boolean>;
  },
): Promise<{
  status: 200 | 503;
  body: {
    connected: boolean;
    ready: boolean;
    isolated?: true;
    draining: boolean;
    lockLost: boolean;
  };
}> {
  const readiness = opts?.readiness === true;
  const isCloud = opts?.cloud ?? cloudEnabled();
  const draining = Boolean(state.engine.isDraining?.() || state.engine.employee.isDraining());
  const lockLost = Boolean(state.lockLost);
  if (isCloud) {
    const checkCloud = opts?.cloudHealthy ?? cloudHealthy;
    const executorReady = (await checkCloud()) === true;
    const ready = executorReady && !draining && !lockLost;
    const status: 200 | 503 = lockLost || (readiness && !ready) ? 503 : 200;
    return {
      status,
      body: { connected: false, ready, isolated: true, draining, lockLost },
    };
  }
  const connected = state.engine.chrome.bridge.status().connected;
  const ready = !draining && !lockLost;
  const status: 200 | 503 = lockLost || (readiness && !ready) ? 503 : 200;
  return {
    status,
    body: { connected, ready, draining, lockLost },
  };
}

export async function executeAdminDrain(
  engine: Pick<DrainableEngine, "active" | "employee" | "beginDrain" | "waitIdle">,
  rawWaitMs?: unknown,
) {
  engine.beginDrain?.();
  engine.employee.beginDrain();
  const parsed = Number(rawWaitMs ?? 0);
  const waitMs = Number.isFinite(parsed)
    ? Math.max(0, Math.min(ADMIN_DRAIN_MAX_WAIT_MS, Math.floor(parsed)))
    : 0;
  if (waitMs > 0) {
    const deadline = Date.now() + waitMs;
    const waitEngine = async () => {
      const remaining = Math.max(0, deadline - Date.now());
      if (typeof engine.waitIdle === "function") return await engine.waitIdle(remaining);
      while (engine.active.size > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, Math.min(25, Math.max(1, deadline - Date.now()))));
      }
      return engine.active.size === 0;
    };
    await Promise.all([
      waitEngine(),
      engine.employee.waitIdle(Math.max(0, deadline - Date.now())),
    ]);
    const remaining = deadline - Date.now();
    if (remaining > 0 && (engine.active.size > 0 || engine.employee.busyTotal() > 0)) {
      await Promise.all([
        waitEngine(),
        engine.employee.waitIdle(remaining),
      ]);
    }
  }
  const activeTurns = engine.active.size;
  const busyTasks = engine.employee.busyTotal();
  const drained = activeTurns === 0 && busyTasks === 0;
  return { ok: true, draining: true, drained, activeTurns, busyTasks };
}

function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const clean = (tag: string) => tag.trim().replace(/^W\//i, "");
  const target = clean(etag);
  for (const part of header.split(",")) {
    const token = part.trim();
    if (token === "*" || clean(token) === target) return true;
  }
  return false;
}

function parseByteRange(rangeHeader: string, size: number): { start: number; end: number } | undefined {
  if (!rangeHeader || size <= 0) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match || (!match[1] && !match[2])) return undefined;
  let start = match[1] ? Number(match[1]) : 0;
  let end = match[2] ? Number(match[2]) : size - 1;
  if (!match[1] && match[2]) {
    const suffix = Number(match[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return undefined;
    start = Math.max(0, size - suffix);
    end = size - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size || end < start) return undefined;
  return { start, end: Math.min(end, size - 1) };
}

function cloudRangeStream(cloud: CloudRuntime, filePath: string, start: number, end: number) {
  return Readable.from((async function* () {
    let cursor = start;
    while (cursor <= end) {
      const length = Math.min(CLOUD_STREAM_CHUNK_BYTES, end - cursor + 1);
      const chunk = await cloud.readRange(filePath, cursor, length);
      if (!chunk.length) break;
      yield chunk;
      cursor += chunk.length;
    }
  })());
}

async function readSourcePrefix(source: FileStreamSource, maxBytes = 64): Promise<Buffer> {
  const len = Math.min(maxBytes, source.size);
  if (len <= 0) return Buffer.alloc(0);
  if (source.kind === "cloud") {
    return await source.cloud.readRange(source.path, 0, len);
  }
  const fh = await open(source.path, "r");
  try {
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await fh.read(buf, 0, len, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

function sendStreamSource(
  event: H3Event,
  source: FileStreamSource | BlobStreamSource,
  opts?: { allowRange?: boolean; rangeHeader?: string },
) {
  const size = source.size;
  if (size <= 0) {
    setHeader(event, "Content-Length", 0);
    return send(event, Buffer.alloc(0));
  }
  const parsed = opts?.allowRange ? parseByteRange(opts.rangeHeader || "", size) : undefined;
  const start = parsed ? parsed.start : 0;
  const end = parsed ? parsed.end : size - 1;
  if (parsed) {
    setResponseStatus(event, 206);
    setHeader(event, "Content-Range", `bytes ${start}-${end}/${size}`);
  }
  setHeader(event, "Content-Length", end - start + 1);
  if (source.kind === "buffer") {
    return send(event, parsed ? source.data.subarray(start, end + 1) : source.data);
  }
  if (source.kind === "cloud") {
    return sendStream(event, cloudRangeStream(source.cloud, source.path, start, end));
  }
  const stream = parsed ? createReadStream(source.path, { start, end }) : createReadStream(source.path);
  event.node.res.once("close", () => stream.destroy());
  return sendStream(event, stream);
}

/** Personal reminder projection, distinct from aggregate BOT workload.
 * Recheck the live reader grant before returning private request IDs. */
async function ownMatterAttentionProjection(store:Store,employee:Employee,user:User,base:Awaited<ReturnType<Employee["profile"]>>,share:BotShare|undefined,access:ReturnType<typeof botAccess>){
  if(!access.writable)return {needsAttention:0,attentionRequestIds:[] as string[]};
  const epoch=access.mine?undefined:await store.object<string>("bot-history-grant",base.id+":"+user.id);
  const attention=personalAttentionScope(base.id,base.ownerId,user.id,access.mine,user.role,access.writable,epoch,access.member?.access);
  const view={employee:base.id,owner:base.ownerId,user:user.id,mine:access.mine,share,alignment:alignmentEnabled(base),attention};
  const stillAuthorized=async()=>{
    const liveProfile=await employee.profile(),liveShare=await getShare(store,liveProfile);
    const actor=await store.one("SELECT role,disabled FROM web_users WHERE id=?",user.id);
    if(!actor||actor.disabled||actor.role!==user.role||employee.deleting||liveProfile.ownerId!==base.ownerId)return false;
    const live=botAccess(liveProfile,liveShare,user),liveEpoch=live.mine?undefined:await store.object<string>("bot-history-grant",base.id+":"+user.id);
    const grant=(s:BotShare|undefined)=>JSON.stringify([s?.sources,s?.members.find(m=>m.userId===user.id)]);
    return live.visible&&live.writable&&grant(liveShare)===grant(share)&&alignmentEnabled(liveProfile)===view.alignment&&
      personalAttentionScope(base.id,base.ownerId,user.id,live.mine,user.role,live.writable,liveEpoch,live.member?.access).id===attention.id;
  };
  for(let attempt=0;attempt<2;attempt++){
    const catalog=new HistoryCatalog(store,view),projection=await catalog.needsAttentionProjection();
    if(!await stillAuthorized())return undefined;
    // Read exact current source/stamp after the potentially slower scan
    // and authorization lookup; retry a changing request once only.
    const current=await catalog.attentionProjectionCurrent(projection.requests);
    if(!await stillAuthorized())return undefined;
    if(current)return {needsAttention:projection.needsAttention,attentionRequestIds:projection.attentionRequestIds};
  }
  return "changed" as const;
}
async function listOwnedEmployees(
  engine: ReturnType<typeof app>["engine"],
  store: ReturnType<typeof app>["store"],
  user: User,
  opts?: { ensureOwned?: boolean },
) {
  const fetchOwned = async () => {
    const allEmployees = await engine.employee.all();
    const shares = await store.objectsByIds<BotShare>(BOT_SHARE, allEmployees.map(e => e.employeeId));
    return (await Promise.all(allEmployees.map(async (employee) => {
      if (employee.deleting) return undefined;
      try {
        const s = await employee.profile();
        const share = shares.get(s.id);
        const access = botAccess(s, share, user);
        if (!access.visible) return undefined;
        return { employee, access, share, base: s, s: { ...s, chatSession: access.mine ? s.chatSession : access.writable ? access.member?.session : undefined } };
      } catch {
        return undefined;
      }
    }))).filter((item): item is NonNullable<typeof item> => !!item);
  };
  let profiles = await fetchOwned();
  if (opts?.ensureOwned && user.role !== "viewer" && !profiles.some(item => item.access.mine)) {
    await engine.employee.ensureOwned(user.id, user.username).catch((error) => console.warn("[Vega] 自动创建热心市民失败：" + error.message));
    profiles = await fetchOwned();
  }
  const readKeys = profiles.map(({ s }) => s.chatSession ? user.id + "/" + s.chatSession : "").filter(Boolean);
  const chatSessions = profiles.map(({ s }) => s.chatSession || "").filter(Boolean);
  const employeeIds = profiles.map(({ employee }) => employee.employeeId);
  const [readMarkers, lastSeqs, countsByEmployee] = await Promise.all([
    store.objectsByIds<{ seq: number }>("read", readKeys),
    store.lastSeqs(chatSessions),
    store.employeeTaskCountsByEmployees(employeeIds),
  ]);
  const canManage = user.role !== "viewer";
  return await Promise.all(profiles.map(async ({ employee, base, s, access, share }) => {
    const readSeq = s.chatSession ? (readMarkers.get(user.id + "/" + s.chatSession)?.seq || 0) : 0;
    const lastSeq = s.chatSession ? (lastSeqs.get(s.chatSession) || 0) : 0;
    const unread = access.readOnly ? (await botAlerts(store, s.id, user.id)).filter(a => !a.read).length
      : s.chatSession && lastSeq > readSeq
      ? await store.unread(user.id, s.chatSession, { lastSeq, readSeq })
      : 0;
    const counts = countsByEmployee.get(employee.employeeId) || { activeTasks: 0, runningTasks: 0, inProgressTasks: 0, attentionTasks: 0, waitingTasks: 0 };
    const attention=counts.attentionTasks&&access.writable?await ownMatterAttentionProjection(store,employee,user,base,share,access):undefined;
    return {
      id: s.id,
      name: s.name,
      avatar: s.avatar || "",
      instruction: access.mine || access.settings || access.principles ? s.instruction : undefined,
      ownerId: s.ownerId,
      mine: access.mine,
      readOnly: access.readOnly,
      canEditSettings: access.settings,
      canEditPrinciples: access.principles,
      canEditSkills: access.skills,
      canEditMcp: access.mcp,
      canAccessBrowser: access.browser,
      hasHistory: !!share?.sources.length && !access.readOnly,
      taskTag: await currentTag(store, base),
      sleeping: Boolean(s.sleeping),
      ...(s.sleepSchedule ? { sleepSchedule: s.sleepSchedule } : {}),
      ...(s.sleepSource ? { sleepSource: s.sleepSource } : {}),
      ...(s.sleepWakeUntil ? { sleepWakeUntil: s.sleepWakeUntil } : {}),
      chatSession: s.chatSession || "",
      lastSeq, readSeq, unread,
      canManage: canManage && access.mine,
      ...counts, ...(attention&&attention!=="changed"?attention:{needsAttention:0,attentionRequestIds:[]}),
    };
  }));
}

async function buildBootstrap(
  engine: ReturnType<typeof app>["engine"],
  store: ReturnType<typeof app>["store"],
  auth: ReturnType<typeof app>["auth"],
  user: User,
  opts?: { skipEnsureOwned?: boolean; skipBotCreation?: boolean },
) {
  const isAdmin = user.role === "admin";
  const activeKeys = [...engine.active.keys()];
  const [, cwdResult, rawSessions, activeSessions, avatarObj, cfg, runtime, tokenBudgetStatus, migration] = await Promise.all([
    !opts?.skipEnsureOwned && user.role !== "viewer"
      ? engine.employee.ensureOwned(user.id, user.username).catch((error) => console.warn("[Vega] 自动创建热心市民失败：" + error.message))
      : Promise.resolve(),
    user.role === "viewer"
      ? Promise.resolve({ cwd: "", cloudError: "" })
      : (async () => {
          try { return { cwd: await cloudFor({ ownerId: user.id })?.cwd() || process.cwd(), cloudError: "" }; }
          catch (error: any) { return { cwd: "", cloudError: "云端工作区初始化失败，云端执行已禁止：" + String(error.message) }; }
        })(),
    isAdmin ? store.plainSessions() : store.sessionsBy("owner", user.id),
    store.sessionsByIds(activeKeys),
    store.object<{ avatar: string }>("user-avatar", user.id),
    isAdmin ? engine.systemConfig() : engine.userConfigView(user.id),
    engine.clientsView(user.id),
    engine.tokenBudget.getStatus(),
    botMigration(store),
  ]);
  // Read botCreation AFTER ensureOwned settles so first-login auto-provisioned bots are reflected in used/canCreate.
  const botCreation = opts?.skipBotCreation ? undefined : await getBotCreationSnapshot(store, user);
  const sessions = rawSessions
    .filter((s) => !s.taskId && !s.employeeId && !s.groupId && !(s as any).agentChild && (s.ownerId === user.id || (isAdmin && !s.ownerId)))
    .map((s) => redactSessionForViewer(slimSession(s), isAdmin, user.id));
  const runningEntries = (await Promise.all(activeKeys.map(async (key) => {
    const session = activeSessions.get(key);
    if (!session || session.taskId) return undefined;
    return (await auth.canRead(user, session)) ? ([key, true] as const) : undefined;
  }))).filter((entry): entry is readonly [string, true] => !!entry);
  return {
    user,
    botCreation,
    legacyGroups: !!migration?.rolledBackAt,
    tokenBudget: summarizeTokenBudget(tokenBudgetStatus, isAdmin),
    // Admins also see unowned conversations; everyone else only their own (indexed by owner).
    sessions,
    running: Object.fromEntries(runningEntries),
    avatar: avatarObj?.avatar || "",
    config: isAdmin ? maskedConfig(cfg as any) : cfg,
    cloudIsolated: cloudEnabled(),
    cwd: cwdResult.cwd,
    ...(cwdResult.cloudError ? { cloudError: cwdResult.cloudError } : {}),
    clients: engine.localAgents.list(user.id),
    runtime,
    stack: {
      frontend: "Vue 3.6 Vapor",
      backend: "Nitro",
      storage: "SQLite",
    },
  };
}
async function inputMessage(
  a: Obj,
  store: ReturnType<typeof app>["store"],
  sessionId: string,
  ownerId?: string,
) {
  assert(typeof a.text === "string" || Array.isArray(a.images) || Array.isArray(a.files), "Message required");
  assert((a.text || "").trim() || a.images?.length || a.files?.length, "Empty message");
  assert((a.text || "").length <= 2 << 20, "Message too large");
  // Equal sequence numbers in two private conversations do not identify the
  // same message. Never resolve an explicitly foreign reference in this DM.
  if (a.quoteSeq !== undefined) check(a.quote?.session === undefined || a.quote.session === sessionId, 400, "引用来自其他对话");
  const quote = a.quoteSeq === undefined ? undefined : await store.quote(sessionId, a.quoteSeq);
  const { images, files } = await storeAttachments(store, sessionId, a, ownerId);
  return { role: "user" as const, text: a.text || "", images, files: files.length ? files : undefined, quote };
}
function slimSession(session: Session) {
  if (!("frozenSystem" in session)) return session;
  const { frozenSystem: _frozenSystem, ...rest } = session;
  return rest;
}
function slimMessage(message: Record<string, any>) {
  if (!("opaque" in message) && !("signature" in message)) return message;
  const { opaque: _opaque, signature: _signature, ...rest } = message;
  return rest;
}
async function sessionRecord(engine: ReturnType<typeof app>["engine"], session: Session, query: URLSearchParams, canWrite: boolean, viewer: User) {
  const store = engine.store, key = session.id;
  const isAdmin = viewer.role === "admin";
  const parentId = session.phaseParent || (session.phaseRole ? session.stageSource : undefined);
  const rootId = parentId || key;
  const flowCallQuery = query.get("flowCall")?.trim();
  if (flowCallQuery) {
    check(Boolean(session.taskId || session.phaseRole), 404, "未找到该调用记录");
    const rootSession = rootId === key ? session : await store.session(rootId).catch(() => session);
    const detail = await readFlowCallDetail(store, rootSession, flowCallQuery, viewer);
    check(detail, 404, "未找到该调用记录");
    return detail;
  }
  // Full session export (unpaginated): include isolated child phase transcripts alongside the coordinator transcript.
  const fullExport = !query.has("limit") && !query.has("before") && !query.has("after");
  const isBeforePage = query.has("before");
  const isWorkSession = Boolean(session.taskId || session.employeeId || session.groupId || session.phaseRole);
  const needContext = query.get("context") === "1" || (fullExport || (!query.has("after") && !isBeforePage && !isWorkSession));
  const needFolds = fullExport || (!isBeforePage && !isWorkSession);
  const [history, parent, siblings, brief, foldRows, context, flow] = await Promise.all([
    chatHistory(store, key, query),
    !isBeforePage && parentId && parentId !== key ? store.session(parentId).catch(() => undefined) : Promise.resolve(undefined),
    !isBeforePage ? store.sessionsByStageSource(rootId) : Promise.resolve([]),
    !isBeforePage ? loadTaskBrief(store, rootId).catch(() => undefined) : Promise.resolve(undefined),
    needFolds ? store.all("SELECT data FROM folds WHERE session=?", key) : Promise.resolve([]),
    needContext
      ? Context.open(store, key, undefined, session.scene).then((ctx) => ctx.status())
      : Promise.resolve(undefined),
    !isBeforePage && (session.taskId || session.phaseRole) ? readFlowCalls(store, rootId) : undefined,
  ]);
  const briefBySession = new Map((brief?.phases || []).map((entry) => [entry.phaseSession, entry]));
  const agentSessions = siblings.filter((item) => item.phaseRole).map((item) => {
    const isActive = engine.active.has(item.id);
    const briefEntry = briefBySession.get(item.id);
    const lastRun = Array.isArray(item.phaseRuns) && item.phaseRuns.length ? item.phaseRuns[item.phaseRuns.length - 1] : undefined;
    const taskSummary = item.phaseTask || briefEntry?.taskSummary || lastRun?.taskSummary || "";
    const rawResultSummary = briefEntry?.resultSummary || lastRun?.resultSummary || "";
    const resultSummary = rawResultSummary
      ? rawResultSummary.replace(/\s+/g, " ").trim().slice(0, 200)
      : "";
    const phaseStatus = briefEntry?.status || lastRun?.status;
    return {
      id: item.id,
      title: item.title,
      phaseRole: item.phaseRole,
      phaseSeq: item.phaseSeq,
      phaseCallId: item.phaseCallId,
      executionTarget: item.localAgent ? "client" : "cloud",
      ...(item.clientId ? { clientId: item.clientId } : {}),
      ...(item.clientName ? { clientName: item.clientName } : {}),
      ...(Array.isArray(item.phaseRuns) && item.phaseRuns.length ? { phaseRuns: item.phaseRuns } : {}),
      ...(taskSummary ? { taskSummary } : {}),
      ...(resultSummary ? { resultSummary } : {}),
      ...(phaseStatus && !isActive ? { phaseStatus } : {}),
      parentId: item.phaseParent || item.stageSource,
      status: isActive ? "running" : "idle",
      running: isActive,
      updated: lastRun?.startedAt || item.createdAt,
    };
  });
  const childPhases = fullExport && !session.phaseRole ? siblings.filter((item) => item.phaseRole) : [];
  const phaseTranscripts = childPhases.length
    ? Object.fromEntries(await Promise.all(childPhases.map(async (item) => {
        const rows = await store.messages(item.id);
        const ownerId = item.ownerId ?? session.ownerId;
        return [
          item.id,
          isAdmin ? rows : rows.map((m) => redactMessageForViewer(m, false, { ownerId, viewerId: viewer.id })),
        ];
      })))
    : undefined;
  const rawMessages = fullExport ? history.messages : history.messages.map(slimMessage);
  const messages = isAdmin
    ? rawMessages
    : rawMessages.map((m) => redactMessageForViewer(m, false, { ownerId: session.ownerId, viewerId: viewer.id }));
  const outSession = fullExport ? session : slimSession(session);
  const flowWithSummaries = flow?.calls.length
    ? { ...flow, summaries: await buildFlowCallSummaries(store, parent || session, flow.calls) }
    : undefined;
  return {
    session: isAdmin ? outSession : redactSessionForViewer(outSession, false, viewer.id),
    parentSession: parent ? { id: parent.id, title: parent.title || "主会话", status: engine.active.has(parent.id) ? "running" : "idle", executionTarget: parent.localAgent ? "client" : "cloud", ...(parent.clientName ? { clientName: parent.clientName } : {}) } : undefined,
    agentSessions,
    ...(flowWithSummaries && { flow: flowWithSummaries }),
    ...(phaseTranscripts ? { phaseTranscripts } : {}),
    canWrite,
    ...history,
    messages,
    folds: foldRows.map((r) => JSON.parse(r.data)),
    running: engine.active.has(key),
    ...(context !== undefined ? { context } : {}),
  };
}
function sendDeliveryVersion(event: H3Event, version: Awaited<ReturnType<typeof import("../../core/delivery-versions").readDeliveryVersion>>) {
  setHeader(event, "Cache-Control", "no-store");
  check(version, 404, "交付版本不存在或已失效");
  if (!version.download) return version;
  setHeader(event, "X-Content-Type-Options", "nosniff");
  if ("verificationVideo" in version.download && version.download.verificationVideo && getRequestURL(event).searchParams.get("inline")==="1") {
    setHeader(event,"Content-Type","video/mp4");
    setHeader(event,"Accept-Ranges","bytes");
    return sendStreamSource(event,version.download.source,{allowRange:true,rangeHeader:String(getRequestHeaders(event).range||"")});
  }
  setHeader(event, "Content-Type", "application/octet-stream");
  setHeader(event, "Content-Disposition", `attachment; filename="file"; filename*=UTF-8''${encodeURIComponent(version.download.name)}`);
  return sendStreamSource(event, version.download.source);
}

/** Exact version-bound evidence, never a general session/raw-path reader. */
async function sendDeliveryProof(event: H3Event, engine: ReturnType<typeof app>["engine"], auth: ReturnType<typeof app>["auth"], user: User, employee: Employee, taskId: string, versionId: string, groupId?: string) {
  setHeader(event, "Cache-Control", "no-store");
  const query = getRequestURL(event).searchParams;
  const proofRef = query.get("ref") || "";
  const rawOffset = query.get("offset") || "0";
  check(/^pr-[a-f0-9]{64}$/.test(proofRef) && /^(0|[1-9]\d{0,8})$/.test(rawOffset), 400, "无效证据定位");
  const store = engine.store;
  const task = await employee.findTask(taskId);
  check(task, 404, "交付证据不存在");
  const version = task.deliveryVersions?.find(v => v.id === versionId);
  check(version && version.hostAcceptance && version.hostAcceptance.facts.some(f => f.proofRef === proofRef), 404, "交付证据不存在");
  const digest = version.hostAcceptance.digest;
  // Recheck exact ownership, audience, membership and version every time the
  // immutable proof reader checks authorization (both sides of async reads).
  const authorize = async () => {
    try {
      const currentUser = await auth.user(user.id);
      if (!currentUser || currentUser.disabled || currentUser.role === "viewer" || employee.deleting) return false;
      const [profile, currentTask] = await Promise.all([employee.profile(), employee.findTask(taskId)]);
      if (!currentTask || taskCreator(currentTask, profile.ownerId) !== currentUser.id) return false;
      const currentVersion = currentTask.deliveryVersions?.find(v => v.id === versionId);
      if (!currentVersion || currentVersion.ownerOnly && currentVersion.ownerOnly !== currentUser.id ||
          currentVersion.hostAcceptance?.digest !== digest ||
          !currentVersion.hostAcceptance.facts.some(f => f.proofRef === proofRef)) return false;
      if (groupId) {
        const group = await engine.groups.mine(currentUser, groupId);
        if (currentTask.group?.groupId !== groupId || !group.employees.some(person => person.id === employee.employeeId)) return false;
      } else {
        if (currentTask.group) return false; // Group audiences use the group authority.
        const access = botAccess(profile, await getShare(store, profile), currentUser);
        if (!access.visible || !access.writable) return false;
      }
      return true;
    } catch { return false; }
  };
  check(await authorize(), 404, "交付证据不存在或已失效");
  const controller = new AbortController();
  const disconnect = () => controller.abort();
  event.node.res.once("close", disconnect);
  try {
    const page = await deliveryProofSlice(store, employee.employeeId, task, versionId, proofRef, Number(rawOffset), user.id, authorize,
      task.workSession ? engine.redactors.get(task.workSession) : undefined, controller.signal, sid => engine.redactors.get(sid));
    check(page && !controller.signal.aborted && await authorize(), 404, "交付证据不存在或已失效");
    return page;
  } finally {
    event.node.res.removeListener("close", disconnect);
  }
}

async function sendArchiveFile(event: H3Event, store: Store, file: string, parts: string[], cacheControl: string) {
  const ownerId = await store.archiveOwnerId(parts);
  const source = await store.resolveArchiveFileSource(file, ownerId).catch(() => undefined);
  if (!source) throw new AuthError(404, "File not found");
  setHeader(event, "X-Content-Type-Options", "nosniff");
  setHeader(event, "Cache-Control", cacheControl);
  const imageMime = store.files.mime(file);
  if (imageMime) {
    setHeader(event, "Content-Type", imageMime);
    return sendStreamSource(event, source);
  }
  const url = getRequestURL(event);
  // Verification movies are never inferred from their extension or served
  // from a raw, unsubmitted capture URL. Historical media with no manifest
  // remains a safe download. Recheck the exact committed bytes before play.
  const verificationName=/^(?:verification-[a-f0-9]{64}|浏览器验证-[a-f0-9]{8})\.mp4$/i.test(basename(file));
  if (verificationName) {
    setHeader(event,"Cache-Control","no-store");
    if(url.searchParams.get("inline")==="1"){
      const media=await committedArchiveMedia(store,parts);
      if(media){
        check(source.size===media.size&&source.size<=ATTACHMENT_BYTES,404,"验证视频不可用");
        const bytes=source.kind==="local"?await readFile(source.path):Buffer.from(await source.cloud.fs.readFile(source.path));
        const verified=verifiedVideoBuffer(media,bytes);
        check(verified,404,"验证视频已变化");
        setHeader(event,"Content-Type","video/mp4");
        setHeader(event,"Accept-Ranges","bytes");
        return sendStreamSource(event,verified,{allowRange:true,rangeHeader:String(getRequestHeaders(event).range||"")});
      }
    }
  } else if (url.searchParams.get("inline") === "1") {
    const videoMime = isVideoExtension(extname(file))
      ? videoMimeForPath(file)
      : sniffVideoBytes(await readSourcePrefix(source, VIDEO_PREFIX_BYTES));
    if (videoMime) {
      setHeader(event, "Content-Type", videoMime);
      setHeader(event, "Accept-Ranges", "bytes");
      return sendStreamSource(event, source, { allowRange: true, rangeHeader: String(getRequestHeaders(event).range || "") });
    }
  }
  setHeader(event, "Content-Type", "application/octet-stream");
  const downloadName = safeFileName(url.searchParams.get("name") || basename(file));
  setHeader(event, "Content-Disposition", `attachment; filename="file"; filename*=UTF-8''${encodeURIComponent(downloadName)}`);
  return sendStreamSource(event, source);
}
function sendArchiveBlob(event: H3Event, blob: BlobStreamSource) {
  const url = getRequestURL(event);
  // Only known image types (and explicitly requested inline videos) render inline; any other attachment downloads safely.
  if (/^image\/[\w.+-]+$/.test(blob.mime) && !blob.mime.startsWith("image/svg")) {
    setHeader(event, "Content-Type", blob.mime);
    return sendStreamSource(event, blob);
  }
  if (url.searchParams.get("inline") === "1" && isVideoMime(blob.mime)) {
    setHeader(event, "Content-Type", blob.mime);
    setHeader(event, "Accept-Ranges", "bytes");
    return sendStreamSource(event, blob, { allowRange: true, rangeHeader: String(getRequestHeaders(event).range || "") });
  }
  setHeader(event, "Content-Type", "application/octet-stream");
  setHeader(event, "Content-Disposition", `attachment; filename="file"; filename*=UTF-8''${encodeURIComponent(safeFileName(url.searchParams.get("name")))}`);
  return sendStreamSource(event, blob);
}
export default defineEventHandler(async (event) => {
  const appState = app(),
    { store, engine, auth } = appState,
    method = event.method,
    path = getRequestURL(event)
      .pathname.replace(/^\/api\/?/, "")
      .split("/")
      .filter(Boolean);
  if (path[0] === "health") {
    const readiness = getRequestURL(event).searchParams.get("ready") === "1";
    const result = await healthStatus(appState, { readiness });
    if (result.status !== 200) setResponseStatus(event, result.status);
    return result.body;
  }
  if (["auth", "users"].includes(path[0])) {
    if (path[0] === "auth" && path[1] === "me" && method === "GET" && getRequestURL(event).searchParams.get("bootstrap") === "1") {
      const me = (await authRoute(event, path)) as any;
      if (!me?.user) return me;
      // Cover the interval between taking the sidebar snapshot and opening the first SSE stream.
      const hub = appState.eventsSocket;
      const eventCursor = hub ? hub.epoch + ":" + hub.seq : undefined;
      try {
        const [bootstrap, employees, groups] = await Promise.all([
          buildBootstrap(engine, store, auth, me.user, { skipEnsureOwned: true, skipBotCreation: true }),
          listOwnedEmployees(engine, store, me.user, { ensureOwned: me.user.role !== "viewer" }),
          engine.groups.list(me.user),
        ]);
        // Compute botCreation after listOwnedEmployees (and its ensureOwned) has committed.
        const botCreation = await getBotCreationSnapshot(store, me.user);
        bootstrap.botCreation = botCreation;
        const compact = getRequestURL(event).searchParams.get("compact") === "1";
        return { ...me, eventCursor, botCreation, tokenBudget: bootstrap.tokenBudget, bootstrap,
          employees: compact ? employees.map(({ instruction, ...row }) => row) : employees, groups };
      } catch (e: any) {
        if (e.statusCode) throw e;
        throw createError({ statusCode: 400, statusMessage: String(e.message || e).slice(0, 1000), data: { error: e.message } });
      }
    }
    return authRoute(event, path);
  }
  // 客户端安装包仅固定站点，首次启动时由用户在站点授权设备。
  if (path[0] === "clients" && path.length === 2) {
    check(method === "GET", 405, "GET required");
    const file = clientBaseName(path[1]), body = await clientPackage(file, publicSiteURL(event));
    setHeader(event, "Content-Type", "application/zip");
    setHeader(event, "Content-Disposition", `attachment; filename="${file}.zip"`);
    setHeader(event, "Cache-Control", "no-store");
    return send(event, body);
  }
  if (path[0] === "local-agent" && path[1] === "device" && ["start", "token"].includes(path[2]) && path.length === 3 && method === "POST") {
    check(!getRequestHeaders(event).origin && !getRequestURL(event).search, 403, "Native client request required");
    const body = await bodyJSON(event, 4096);
    setHeader(event, "Cache-Control", "no-store");
    try {
      return path[2] === "start" ? app().clientSockets.deviceStart(body, event.node.req.socket.remoteAddress || "unknown") : await app().clientSockets.deviceToken(body);
    } catch { throw createError({ statusCode: 401, statusMessage: "Device authorization invalid or expired" }); }
  }
  if (path[0] === "local-agent" && path[1] === "verify" && method === "POST") {
    const body = await bodyJSON(event, 4096);
    setHeader(event, "Cache-Control", "no-store");
    try {
      return body.clientId ? await app().clientSockets.pair(body) : await engine.localAgents.verify(body.ticket, auth);
    }
    catch { throw createError({ statusCode: 401, statusMessage: "Local agent ticket invalid or expired" }); }
  }
  if (path[0] === "local-agent" && path[1] === "result" && method === "POST") {
    setHeader(event, "Cache-Control", "no-store");
    // Only headers and URL are needed; reading the body stays with bodyJSON.
    const request = { headers: new Headers(getRequestHeaders(event) as Record<string, string>), url: getRequestURL(event).href } as unknown as Request;
    try { await app().clientSockets.authorize(request); }
    catch { throw createError({ statusCode: 403, statusMessage: "Client credential invalid or revoked" }); }
    const body = await bodyJSON(event, CLIENT_BODY_LIMIT);
    try { return await app().clientSockets.upload(request, body); }
    catch (e: any) { throw createError({ statusCode: 409, statusMessage: e.message }); }
  }
  if (path[0] === "local-agent" && path[1] === "chat" && method === "POST") {
    // 桌面客户端自验设备凭据，不使用网站 cookie 或请求体提供的设备 ID。
    setHeader(event, "Cache-Control", "no-store");
    const request = { headers: new Headers(getRequestHeaders(event) as Record<string, string>), url: getRequestURL(event).href } as unknown as Request;
    let grant: { userId: string; clientId: string };
    try { grant = await app().clientSockets.authorize(request); }
    catch { throw createError({ statusCode: 403, statusMessage: "Client credential invalid or revoked" }); }
    const body = await bodyJSON(event, 1 << 20);
    try { return await clientChat(path[2], body, grant.userId, grant.clientId); }
    catch (e: any) { throw createError({ statusCode: e.statusCode || 400, statusMessage: String(e.message || e).slice(0, 500), ...(e.data !== undefined ? { data: e.data } : {}) }); }
  }
  if (path[0] === "local-agent" && path[1] === "extension" && method === "POST") {
    // 本机客户端「更新浏览器扩展」：设备凭据自己验，然后把安装任务交给这个账号名下的第一位热心市民。
    setHeader(event, "Cache-Control", "no-store");
    const request = { headers: new Headers(getRequestHeaders(event) as Record<string, string>), url: getRequestURL(event).href } as unknown as Request;
    let grant: { userId: string; clientId: string };
    try { grant = await app().clientSockets.authorize(request); }
    catch { throw createError({ statusCode: 403, statusMessage: "Client credential invalid or revoked" }); }
    const body = await bodyJSON(event, 4096);
    try { return await installBrowserExtension({ auth, engine }, grant, body); }
    catch (e: any) { throw createError({ statusCode: e.statusCode || 409, statusMessage: String(e.message || e).slice(0, 500) }); }
  }
  const who = principal(event),
    user = who.user;
  // Raw binary streaming upload for large attachments (e.g. videos up to 256MiB) without JSON base64 overhead.
  if (path[0] === "uploads" && path.length === 1 && method === "POST") {
    try {
      check(user.role !== "viewer", 403, "只读账号不能上传附件");
      const headers = getRequestHeaders(event);
      let rawName = String(headers["x-file-name"] || getRequestURL(event).searchParams.get("name") || "file");
      try { rawName = decodeURIComponent(rawName); } catch {}
      const name = safeFileName(rawName);
      const headerMime = String(headers["x-file-mime"] || headers["content-type"] || "")
        .split(";")[0]
        .trim()
        .toLowerCase();
      const validMime = /^[a-z0-9][\w.+-]*\/[\w.+-]+$/i.test(headerMime) && headerMime.length <= 100
        ? headerMime
        : "";
      const isVideoHint = isVideoMime(validMime) || isVideoExtension(extname(name)) || extname(name).toLowerCase() === ".ts";
      const maxBytes = isVideoHint ? VIDEO_UPLOAD_MAX_BYTES : ATTACHMENT_BYTES;
      const declaredLength = Number(headers["content-length"] || 0);
      check(!declaredLength || declaredLength <= maxBytes, 413, `附件超出限制：单个不超过 ${Math.round(maxBytes / (1 << 20))}MiB`);
      const token = id("up-");
      const uploadDir = join(store.files.uploads(user.id), token);
      const tempPath = join(uploadDir, ".part-" + id());
      const finalPath = join(uploadDir, name);
      await mkdir(uploadDir, { recursive: true, mode: 0o700 });
      const ws = createWriteStream(tempPath, { mode: 0o600 });
      const wsError = new Promise<never>((_, reject) => ws.once("error", reject));
      wsError.catch(() => {});
      let mime: string;
      const sniffBuf = Buffer.alloc(4096);
      let sniffLen = 0;
      let bytes = 0;
      const writeChunk = async (chunk: Buffer) => {
        if (!chunk.length) return;
        bytes += chunk.length;
        check(bytes <= maxBytes, 413, `附件超出限制：单个不超过 ${Math.round(maxBytes / (1 << 20))}MiB`);
        if (sniffLen < sniffBuf.length) {
          const take = Math.min(chunk.length, sniffBuf.length - sniffLen);
          chunk.copy(sniffBuf, sniffLen, 0, take);
          sniffLen += take;
        }
        if (!ws.write(chunk)) await Promise.race([once(ws, "drain"), wsError]);
      };
      try {
        const direct = (event.node.req as any).body;
        if (direct != null) {
          await writeChunk(Buffer.isBuffer(direct) ? direct : Buffer.from(direct));
        } else {
          for await (const c of event.node.req) {
            await writeChunk(Buffer.isBuffer(c) ? c : Buffer.from(c));
          }
        }
        ws.end();
        await Promise.race([once(ws, "close"), wsError]);
        mime = attachmentMime(name, validMime, sniffBuf.subarray(0, sniffLen));
        check(isVideoMime(mime) || isVideoExtension(extname(name)) || bytes <= ATTACHMENT_BYTES, 413, "单个普通附件不能超过 25MiB");
        await rename(tempPath, finalPath);
      } catch (uploadErr) {
        if (!ws.closed) {
          ws.destroy();
          await once(ws, "close").catch(() => {});
        }
        await rm(uploadDir, { recursive: true, force: true }).catch(() => {});
        throw uploadErr;
      }
      setHeader(event, "Cache-Control", "no-store");
      return { url: store.files.url(finalPath), name, mime, size: bytes };
    } catch (e: any) {
      if (e instanceof AuthError) throw createError({ statusCode: e.statusCode, statusMessage: e.message });
      throw createError({ statusCode: e.statusCode || 400, statusMessage: String(e.message || e).slice(0, 500) });
    }
  }
  const principlesRoute = path[0] === "me" && path[1] === "work-principles";
  const htmlPreviewForm =
    path[0] === "previews" &&
    path[1] === "html" &&
    path.length === 2 &&
    isHtmlPreviewFormPost(event, "/api/previews/html");
  let a: Obj = {};
  if (method === "POST") {
    try {
      a = htmlPreviewForm
        ? await bodyForm(event, HTML_PREVIEW_FORM_MAX_BYTES)
        : await bodyJSON(event, principlesRoute ? 1 << 18 : 90 << 20);
    } catch (error) {
      if (htmlPreviewForm) return sendHtmlPreviewFormError(event, error);
      throw error;
    }
  }
  if (path[0] === "local-agent") {
    setHeader(event, "Cache-Control", "no-store");
    if (path[1] === "device" && path.length === 3) {
      try {
        if (path[2] === "request" && method === "GET") return app().clientSockets.deviceInfo(getRequestURL(event).searchParams.get("requestId"));
        if (path[2] === "decision" && method === "POST") return await app().clientSockets.deviceDecision(who, a);
      } catch (e: any) { throw createError({ statusCode: 400, statusMessage: String(e.message || e).slice(0, 300) }); }
    }
    check(method === "POST", 405, "POST required");
    if (path[1] === "ticket") return engine.localAgents.ticket(who, a.instance);
    if (path[1] === "revoke") {
      check(typeof a.clientId === "string" && /^[a-f0-9]{32}$/.test(a.clientId), 400, "clientId required");
      await app().clientSockets.revoke(user.id, a.clientId);
      return { ok: true };
    }
    throw createError({ statusCode: 404, statusMessage: "Not found" });
  }
  try {
    const allowOperatorPresets =
      path[0] === "providers" &&
      path[1] === "presets" &&
      path.length === 2 &&
      method === "GET" &&
      user.role === "operator";
    if (
      !allowOperatorPresets &&
      ["config", "providers", "skills", "employee", "admin", "bot-policy", "token-budget"].includes(path[0])
    )
      check(user.role === "admin", 403, "Administrator permission required");
    if (path[0] === "bot-policy" && path.length === 1) {
      setHeader(event, "Cache-Control", "no-store");
      if (method === "GET") return await getBotPolicy(store);
      if (method === "POST") {
        const saved = await saveBotPolicy(store, a);
        engine.emit({ type: "bot_policy_changed" });
        return saved;
      }
      check(false, 405, "Method not allowed");
    }
    if (path[0] === "token-budget") {
      setHeader(event, "Cache-Control", "no-store");
      if (path.length === 1) {
        if (method === "GET") return await engine.tokenBudget.getStatus();
        if (method === "POST") {
          const patch = parseTokenBudgetPatch(a);
          return await engine.tokenBudget.saveLimit(patch);
        }
        check(false, 405, "Method not allowed");
      }
      if (path.length === 2 && path[1] === "resume") {
        check(method === "POST", 405, "POST required");
        return await engine.tokenBudget.resume(user.username || user.id);
      }
      check(false, 404, "Token budget route not found");
    }
    if (path[0] === "admin") {
      if (path[1] === "server-tab-capacity" && path.length === 2) {
        setHeader(event, "Cache-Control", "no-store");
        if (method === "POST") await saveServerTabCapacity(store, a);
        else check(method === "GET", 405, "Method not allowed");
        return await serverTabCapacityStatus(store, engine.serverTabCapacity, engine.browsers.tabPool?.limit);
      }
      if (path[1] === "drain" && path.length === 2) {
        check(method === "POST", 405, "POST required");
        setHeader(event, "Cache-Control", "no-store");
        const rawWaitMs = a.waitMs !== undefined ? a.waitMs : getRequestURL(event).searchParams.get("waitMs") ?? undefined;
        return await executeAdminDrain(engine as DrainableEngine, rawWaitMs);
      }
      check(false, 404, "Admin route not found");
    }
    if (path[0] === "container-directory" && path.length === 1) {
      check(method === "GET", 405, "GET required");
      setHeader(event, "Cache-Control", "no-store");
      return await inspectContainer(user, getRequestURL(event).searchParams.get("path") ?? "/", store.files.root);
    }
    if(path[0]==="provider-raw-responses"){
      check(method==="GET"&&path.length===3,404,"Provider response not retained");
      setHeader(event,"Cache-Control","private, no-store");
      setHeader(event,"X-Content-Type-Options","nosniff");
      setHeader(event,"Content-Disposition","attachment; filename=provider-response.json");
      const retained=await engine.rawResponses.read(user.id,path[1],path[2]);
      check(retained,404,"Provider response not retained");
      // Exact authenticated lookup; no broad admin listing or ordinary
      // conversation export, no secret grant material returned.
      const {stamp:_stamp,...meta}=retained.meta;
      return {meta,...(retained.bodyBase64!==undefined?{bodyBase64:retained.bodyBase64}:{})};
    }
    if (path[0] === "debug") {
      check(user.role === "admin", 403, "Administrator permission required");
      if (path[1] === "files" && path.length >= 3 && method === "GET") {
        let resolved: { file: string; parts: string[] };
        try { resolved = store.files.fromHttpParts(path.slice(2)); } catch { throw new AuthError(404, "File not found"); }
        check(store.files.isHttpAccessible(resolved.file, resolved.parts) && await auth.canDebugFile(user, resolved.parts), 404, "File not found");
        return await sendArchiveFile(event, store, resolved.file, resolved.parts, "private, no-cache");
      }
      if (path[1] === "blobs" && path.length === 3 && method === "GET") {
        check(await auth.canDebugBlob(user, path[2]), 404, "Blob not found");
        const blob = await store.blobSource(path[2]);
        assert(blob, "Blob not found");
        setHeader(event, "X-Content-Type-Options", "nosniff");
        setHeader(event, "Cache-Control", "private, no-cache");
        return sendArchiveBlob(event, blob);
      }
      const isExport = path[1] === "sessions" && path.length === 4 && path[3] === "export";
      check(
        method === "GET" &&
          path[1] === "sessions" &&
          (isExport || path.length === 2 || path.length === 3),
        404,
        "Debug route not found",
      );
      setHeader(event, "Cache-Control", "no-store");
      if (path[2]?.startsWith(SHARED_VIEW)) {
        check(!isExport,404,"Debug session not found");
        return sharedDebugPage(store,user,path[2],getRequestURL(event).searchParams);
      }
      if (isExport) {
        const session = await store.session(path[2]).catch(() => undefined);
        check(session && await auth.canDebugDialog(user, session), 404, "Debug session not found");
        const narrator = session.groupId && !session.employeeId && !session.taskId
          ? (await engine.groups.get(session.groupId))?.narrator?.session : undefined;
        check(session.employeeId || session.taskId || narrator === session.id, 404, "Debug session not found");
        const query = getRequestURL(event).searchParams;
        const experts = query.get("diagnostics") === "1"; // Keep the standalone v1 API.
        const combined = query.get("diagnostics") === "include" && !session.phaseParent && !session.stageSource;
        if (experts) check(!session.phaseParent && !session.stageSource, 404, "Expert diagnostics require the root session");
        if (query.get("check") === "1") {
          return { ok: true };
        }
        setHeader(event, "Content-Type", "application/json; charset=utf-8");
        setHeader(event, "Content-Disposition", `attachment; filename="${experts ? expertExportName(session.id) : safeExportFilename(session.id)}"`);
        setHeader(event, "X-Accel-Buffering", "no");
        const acceptEncoding = String(getRequestHeaders(event)["accept-encoding"] || "");
        const useGzip = /\bgzip\b/i.test(acceptEncoding);
        if (useGzip) {
          setHeader(event, "Content-Encoding", "gzip");
          setHeader(event, "Vary", "Accept-Encoding");
        }
        const canReadChild = (child: Session) => auth.canDebugDialog(user, child);
        const exported = experts
          ? createExpertExport(store, session, canReadChild, useGzip)
          : createSessionExportStream(engine, session, {
            canWrite: false, gzip: useGzip,
            // Raw phase transcripts must never bypass the diagnostic section's root/viewer boundaries.
            canReadPhase: async child => child.phaseParent === session.id && child.stageSource === session.id &&
              child.ownerId === session.ownerId && child.employeeId === session.employeeId && child.taskId === session.taskId &&
              child.groupId === session.groupId && child.taskGroupId === session.taskGroupId &&
              child.botUserId === session.botUserId && await canReadChild(child),
            ...(combined && { expertDiagnostics: signal => expertExportChunks(store, session, canReadChild, signal) }),
          });
        event.node.res.once("close", () => exported.abort());
        return exported.stream;
      }
      if (path.length === 3) {
        const session = await store.session(path[2]).catch(() => undefined);
        check(session && await auth.canDebugDialog(user, session), 404, "Debug session not found");
        const narrator = session.groupId && !session.employeeId && !session.taskId
          ? (await engine.groups.get(session.groupId))?.narrator?.session : undefined;
        check(session.employeeId || session.taskId || narrator === session.id, 404, "Debug session not found");
        const query = getRequestURL(event).searchParams;
        const archive = query.get("auditInput");
        if (archive !== null) {
          // No normal-session fallback or implicit parent redirect. This is the
          // same admin/debug ACL as diagnostic export, checked on every page.
          check(!session.phaseParent && !session.stageSource && !!session.taskId, 404, "Audit root not found");
          const rawCall = query.get("flowCall")?.trim().replace(/^flow:/, "") || "";
          check(rawCall && rawCall.length <= 128, 404, "Audit call not found");
          if (archive === "manifest") {
            const manifest = await readAuditInputManifest(store, session, rawCall);
            check(manifest, 404, "Audit input not found");
            return manifest;
          }
          check(archive === "chunk", 400, "Invalid audit input request");
          const component = query.get("component"), page = query.get("page");
          check(component !== null && page !== null && /^(0|[1-9]\d{0,8})$/.test(component) && /^(0|[1-9]\d{0,8})$/.test(page), 400, "Invalid audit input page");
          const chunk = await readAuditInputChunk(store, session, rawCall, Number(component), Number(page));
          check(chunk, 404, "Audit input page not retained");
          return chunk;
        }
        return await sessionRecord(engine, session, query, false, user);
      }
      const query = getRequestURL(event).searchParams;
      const paged = query.has("limit") || query.has("offset") || query.get("paged") === "1";
      const limit = Math.max(1, Math.min(1000, Math.floor(Number(query.get("limit")) || 200)));
      const offset = Math.max(0, Math.floor(Number(query.get("offset")) || 0));
      const excludeSilent = query.get("excludeSilent") === "1";
      const filterTemplateId = (query.get("templateId") || "").trim();
      const [employees, users, groups] = await Promise.all([engine.employee.all(), auth.users(), engine.groups.all()]);
      const profiles = new Map(await Promise.all(employees.map(async (employee) => {
        const { id, name, ownerId } = await employee.profile();
        return [id, { name, ownerId }] as const;
      })));
      const usernames = new Map(users.map(({ id, username }) => [id, username]));
      const owner = (ownerId = "") => ({ ownerId, ownerName: usernames.get(ownerId) || ownerId });
      // Each group's 旁白 session too (it belongs to no employee).
      const narrators = filterTemplateId ? [] : groups.filter((g) => g.narrator?.session).map((g) => [g.narrator!.session, g.name] as const);
      const narratorMap = await store.sessionsByIds(narrators.map(([id]) => id));
      const allNarratorSessions = narrators.flatMap(([id, name]) => {
        const session = narratorMap.get(id);
        return session ? [{ ...slimSession(session), ...owner(session.ownerId), employeeId: "", employeeName: "旁白 · " + name, taskText: "", kind: "narrator", running: false }] : [];
      });
      const narratorCount = allNarratorSessions.length;
      const narratorSlice = offset < narratorCount ? allNarratorSessions.slice(offset, offset + limit) : [];
      const empLimit = Math.max(0, limit - narratorSlice.length);
      const empOffset = Math.max(0, offset - narratorCount);
      const empPage = empLimit > 0
        ? await store.employeeSessionsPage({ limit: empLimit, offset: empOffset })
        : { sessions: [] as Session[], total: (await store.employeeSessionsPage({ limit: 1, offset: 0 })).total, hasMore: false };
      const tasksById = await store.employeeTasksByIds(empPage.sessions.map((session) => session.taskId || "").filter(Boolean));
      const memberCards = await sharedDebugCards(store,user,empPage.sessions,profiles,users);
      const allowed = await Promise.all(empPage.sessions.map(s => s.botUserId ? memberCards.has(s.id) : auth.canDebugDialog(user,s)));
      const mappedEmployeeSessions = empPage.sessions.filter((_, i) => allowed[i]).map((session) => {
        // The normal slimSession projection is not safe for a shared member DM.
        const card = memberCards.get(session.id);
        if (card) return { ...card, ...owner(card.ownerId), running:engine.active.has(session.id),
          taskText:"", taskId:undefined, scheduleTemplateId:undefined, silent:undefined };
        const linked = session.taskId ? tasksById.get(session.taskId) : undefined;
        const employeeId = session.employeeId || linked?.employee || "";
        const profile = profiles.get(employeeId);
        return {
          ...slimSession(session),
          ...owner(profile?.ownerId || session.ownerId),
          employeeId,
          employeeName: profile?.name || "未关联热心市民",
          taskText: linked?.task.text || "",
          kind: !session.taskId ? (session.groupId ? "group" : "chat") : linked?.task.computerSession === session.id || session.scene === "computer" ? "computer" : "work",
          running: engine.active.has(session.id),
          taskStatus: linked?.task.status,
          ...(linked?.task.scheduleTemplateId ? { scheduleTemplateId: linked.task.scheduleTemplateId } : {}),
          ...(typeof linked?.task.runSeq === "number" ? { runSeq: linked.task.runSeq } : {}),
          ...(linked?.task.silent === true ? { silent: true } : {}),
        };
      }).filter((item) => {
        if (filterTemplateId && item.scheduleTemplateId !== filterTemplateId && item.taskId !== filterTemplateId) return false;
        if (excludeSilent && item.silent === true) return false;
        return true;
      });
      const items = [...narratorSlice, ...mappedEmployeeSessions];
      const total = filterTemplateId || excludeSilent
        ? (empPage.hasMore ? offset + items.length + 1 : offset + items.length)
        : narratorCount + empPage.total;
      // Advance over scanned rows even when every item on a page was filtered out.
      const nextOffset = offset + narratorSlice.length + empPage.sessions.length;
      const hasMore = nextOffset < narratorCount || empPage.hasMore;
      setHeader(event, "X-Total-Count", String(total));
      setHeader(event, "X-Has-More", hasMore ? "1" : "0");
      return paged ? { sessions: items, total, hasMore, limit, offset, nextOffset } : items;
    }
    if (path[0] === "bootstrap" && method === "GET") {
      return await buildBootstrap(engine, store, auth, user);
    }
    if (path[0] === "files" && method === "GET") {
      let resolved: { file: string; parts: string[] };
      try { resolved = store.files.fromHttpParts(path.slice(1)); } catch { throw new AuthError(404, "File not found"); }
      check(store.files.isHttpAccessible(resolved.file, resolved.parts) && await auth.canFile(user, resolved.parts), 404, "File not found");
      return await sendArchiveFile(event, store, resolved.file, resolved.parts, privateCapturePath(resolved.parts) ? "private, no-store" : "private, max-age=31536000, immutable");
    }
    if (path[0] === "blobs" && method === "GET") {
      check(await auth.canBlob(user, path[1]), 404, "Blob not found");
      const blob = await store.blobSource(path[1]);
      assert(blob, "Blob not found");
      setHeader(event, "X-Content-Type-Options", "nosniff");
      setHeader(event, "Cache-Control", "private, max-age=31536000, immutable");
      return sendArchiveBlob(event, blob);
    }
    if (path[0] === "previews" && path[1] === "html" && path.length === 2 && method === "POST") {
      setHeader(event, "Cache-Control", "no-store");
      try {
        const record = await materializeHtmlPreview({ store, auth }, user, {
          html: typeof a.html === "string" ? a.html : "",
          title: typeof a.title === "string" ? a.title : undefined,
          employeeId: typeof a.employeeId === "string" ? a.employeeId : undefined,
          taskId: typeof a.taskId === "string" ? a.taskId : undefined,
          groupId: typeof a.groupId === "string" ? a.groupId : undefined,
        });
        if (htmlPreviewForm) {
          setResponseStatus(event, 303);
          setHeader(event, "Location", record.url);
          setHeader(event, "Referrer-Policy", "no-referrer");
          return send(event, Buffer.alloc(0));
        }
        return {
          id: record.id,
          url: record.url,
          title: record.title,
          createdAt: record.createdAt,
          shareExpiresAt: record.shareExpiresAt,
        };
      } catch (error) {
        if (htmlPreviewForm) return sendHtmlPreviewFormError(event, error);
        throw error;
      }
    }
    if (path[0] === "employees") {
      if (path.length === 1) {
        if (method === "GET") {
          return await listOwnedEmployees(engine, store, user);
        }
        if (method === "POST") {
          check(user.role !== "viewer", 403, "Execution permission required");
          const created = await engine.employee.create(a, user.id, { actor: user, mode: "create" });
          engine.emit({ type: "bot_policy_changed", targetUser: user.id });
          return created;
        }
      }
      if (path[1] === "copy-targets" && path.length === 2) {
        check(method === "GET", 405, "GET required");
        check(user.role !== "viewer", 403, "只读账号不能复制热心市民");
        setHeader(event, "Cache-Control", "no-store");
        return { users: await listCopyTargets(store) };
      }
      const employee = (await engine.employee.all()).find((employee) => employee.employeeId === path[1]);
      // Group members see each other's employee avatars.
      const avatarOnly = path[2] === "avatar" && path.length === 3 && method === "GET" && !!employee && await engine.groups.sharesGroup(user.id, { employee: employee.employeeId });
      check(employee, 404, "Employee not found");
      check(!employee.deleting, 409, "正在删除这位热心市民，请稍候");
      const base = await employee.profile();
      const share = await getShare(store, base);
      const access = botAccess(base, share, user);
      check(avatarOnly || access.visible, 404, "Employee not found");
      const profile = { ...base, chatSession: access.mine ? base.chatSession : access.writable ? access.member?.session : undefined };
      const query = getRequestURL(event).searchParams;
      if (path[2] === "sharing" && path.length === 3) {
        if (method === "POST") {
          const member = await changeShare(employee, user, a);
          if (member.access !== "use" && member.session) engine.cancel(member.session);
          if (member.access !== "revoked" && !base.chatSession) await employee.chat(user.id);
          const account = (await auth.users()).find(u => u.id === member.userId);
          // Only the recipient's own access changed. Owner tabs can patch one row
          // without invalidating their workspace. Never send the private session.
          engine.emit({ type: "bot_share_changed", targetUser: base.ownerId, data: {
            employeeId: base.id,
            member: {
              id: member.userId,
              ...(account ? { username: account.username, role: account.role, disabled: account.disabled } : {}),
              access: member.access,
              ...memberPermissions(member),
            },
          } });
          engine.emit({ type: "bot_share_changed", targetUser: member.userId, data: { employeeId: base.id } });
          return { ok: true };
        }
        check(access.mine && access.writable, 403, "只有原主人可以管理共享");
        check(method === "GET", 405, "GET required");
        const allUsers = (await auth.users()).filter(u => u.id !== user.id);
        const byId = new Map(allUsers.map(u => [u.id, u]));
        const activeMembers = (share?.members || []).filter(m => m.access !== "revoked" && m.userId !== user.id);
        const activeIds = new Set(activeMembers.map(m => m.userId));
        const q = query.get("q")?.trim().toLowerCase() || "";
        if (q) {
          const candidates = allUsers
            .filter(u => !u.disabled && !activeIds.has(u.id) && u.username.toLowerCase().includes(q))
            .sort((a, b) => a.username.localeCompare(b.username, undefined, { sensitivity: "base" }))
            .slice(0, 30)
            .map(({ id, username, role, disabled }) => ({
              id, username, role, disabled, access: "revoked" as const,
              settings: false, principles: false, skills: false, mcp: false, browser: false,
            }));
          return { users: candidates };
        }
        const users = activeMembers.flatMap((member) => {
          const u = byId.get(member.userId);
          if (!u) return [];
          return [{
            id: u.id,
            username: u.username,
            role: u.role,
            disabled: u.disabled,
            access: member.access,
            ...memberPermissions(member),
          }];
        });
        return { users };
      }
      if ((path[2] === "experience" || path[2] === "legacy") && path.length === 3) {
        setHeader(event, "Cache-Control", "no-store");
        const history = path[2] === "legacy";
        const uid = history ? user.id : query.get("userId");
        const self = uid === user.id;
        // Only the owner can enumerate or inspect other speakers. The personal
        // view uses the authenticated user's existing DM, without opening a new one.
        check(method === "GET" && (access.mine || (self && access.writable)), 403, "无权查看此对话");
        if (!uid) {
          const users = new Map((await auth.users()).map(u => [u.id, u.username]));
          return { users: (share?.members || []).map(m => ({ id: m.userId, username: users.get(m.userId) || m.userId, access: m.access })) };
        }
        const member = share?.members.find(m => m.userId === uid);
        check(self || member, 404, "成员不存在");
        const offset = Math.max(0, Math.floor(Number(query.get("offset")) || 0));
        if (history && query.get("timeline") === "1") {
          const limit = 60;
          const rows = share ? await dialogHistory(store, share, user.id, undefined, offset + limit + 1) : [];
          const end = Math.max(0, rows.length - offset);
          return { messages: rows.slice(Math.max(0, end - limit), end), hasMore: end > limit };
        }
        const search = query.get("q")?.trim().toLowerCase() || "";
        const from = Number(query.get("from")) || 0, to = Number(query.get("to")) || Infinity;
        const live = history ? undefined : self ? profile.chatSession : member?.session;
        const source = share || { employeeId: base.id, ownerId: user.id, sources: [] };
        const rows = (await dialogHistory(store, source, uid, live)).filter(r =>
          (!search || [r.text, r.stepText, r.step, ...r.files.map(f => f.name), ...(r.tasks || []).map(t => t.title)].join(" ").toLowerCase().includes(search))
          && (r.at || 0) >= from && (r.at || 0) < to);
        const end = Math.max(0, rows.length - offset);
        return { messages: rows.slice(Math.max(0, end - 100), end), total: rows.length };
      }
      if (path[2] === "alerts" && path.length === 3 && method === "POST" && access.readOnly) {
        await store.transaction(async () => {
          const alerts = await botAlerts(store, base.id, user.id);
          for (const alert of alerts) if (alert.id === a.id && alert.at === a.at) alert.read = true;
          await store.save("bot-alerts", base.id + ":" + user.id, alerts);
        });
        return { ok: true };
      }
      if (!access.mine) {
        const taskRead = method === "GET" && (path.length === 2 || (path.length===3&&["matters","artifact-feed","active-intents"].includes(path[2])) ||
          (path[2] === "tasks" && (path.length === 4 || ["delivery-versions", "artifacts"].includes(path[4]) || path.length === 5 && ["performance","matter","matter-feed","matter-decisions"].includes(path[4]))));
        const chat = (method === "GET" && path[2] === "chat" && path.length === 3) ||
          (method === "POST" && ((path.length === 3 && ["messages", "cancel", "vega-control"].includes(path[2])) || path.length===4&&path[2]==="active-intents"&&path[3]==="correct" || (path[2] === "chat" && path[3] === "read")));
        const operations = ["answer", "approve", "stop", "resume", "annotate", "redispatch", "rename_chain", "seal", "remove",
          "accept_interim", "accept_partial", "accept_unverified_draft"];
        const settingKeys = Object.keys(a).filter(k => k !== "action");
        const settings = a.action === "settings" && settingKeys.length > 0 && settingKeys.every(k =>
          ["instruction", "instructionItems", "expectedInstructionItems"].includes(k) ? access.principles
          : ["name", "sleeping", "sleepSchedule", "idleMinutes", "takeoverSeconds", "avatar"].includes(k) ? access.settings
          : false);
        const control = method === "POST" && path[2] === "control" && (operations.includes(a.action) || settings);
        const versionAnnotationWrite=method==="POST"&&path[2]==="tasks"&&path[4]==="delivery-versions"&&path[6]==="annotations"&&path.length===7;
        const addTodo = method === "POST" && path.length === 2 && a.action === "add" && a.kind === "todo";
        const capabilities = (access.skills || access.mcp) && ["capabilities", "skills", "mcp"].includes(path[2]);
        const browser = access.browser && (path[2] === "chrome" || (path[2] === "tasks" && path[4] === "chrome"));
        check(avatarOnly || (method === "GET" && path[2] === "avatar") || taskRead || path.length===3&&(path[2]==="workspace-updates"&&["GET","POST"].includes(method)||path[2]==="matter-attention"&&["GET","POST"].includes(method)) ||
          (access.writable && (chat || control || versionAnnotationWrite || addTodo || capabilities || browser)), 403, "没有此共享权限");
      }
      if (path[2] === "tags" && path.length === 3 && method === "POST") {
        check(access.mine && access.writable, 403, "只有 Bot 原主人可以修改任务标签");
        check(Array.isArray(a.ids) && a.ids.length > 0 && a.ids.length <= 500 &&
          a.ids.every((id: unknown) => typeof id === "string" && id), 400, "请选择 1 至 500 个任务");
        const tag = cleanTag(a.tag);
        await store.transaction(async () => {
          // A foreign/deleted ID must not partially apply.
          const ids = new Set<string>(a.ids), previousTags: string[] = [];
          for (const id of ids) {
            const task = await employee.findTask(id);
            check(task, 404, "任务不存在或不属于此 Bot");
            previousTags.push(taskTag(task, share));
          }
          await registerBotTag(store, base, tag, share, previousTags);
          for (const id of ids) await employee.updateTask(id, t => { t.tag = tag; }, { schedule: false, notify: false });
        });
        engine.emit({ type: "employee_changed", data: { employeeId: base.id } });
        return { ok: true, tag };
      }
      const displayTask = async (task: Task, names?: Map<string, string>, tags?: Awaited<ReturnType<typeof botTagCatalog>>) => {
        const creatorId = taskCreator(task, base.ownerId), tag = taskTag(task, share), tagEntry = tags?.get(tag);
        // Fetch a current source offer only for this actor's exhausted host
        // recovery. The ordinary task-list path does not read transcripts.
        let recoveryView:Task|undefined;
        if(recoveryDecisionTask(task)&&(!access.writable||user.id!==creatorId)){
          // A shared status view is not the original actor's input card.
          recoveryView={...task,waitingAssist:undefined};
        }else if(access.writable&&user.id===creatorId&&recoveryDecisionTask(task)){
          const raw=await employee.findTask(task.id);
          const choice=raw&&raw.status===task.status&&raw.attentionSeq===task.attentionSeq
            ?await recoveryDecision(store,employee.employeeId,base.ownerId,raw):undefined;
          recoveryView=choice?.actor===user.id?{...task,waiting:choice.waiting,waitingAssist:choice.assist,recoveryOriginalQuestion:choice.originalQuestion,partialReviewRequired:false}:{...task,waitingAssist:undefined};
        }
        const view = { ...(recoveryView||task), ...(task.status === "waiting" && { waitingNoticeId: taskNoticeId(employee.employeeId, task, "waiting") }), creatorId, creatorName: names?.get(creatorId) || task.group?.requester.name || creatorId, tag,
          tagOrder: tagEntry?.order, tagCreatedAt: tagEntry?.createdAt };
        if (view.group && share?.sources.includes(view.group.groupId)) delete view.group;
        return access.mine ? view : sharedTask(view, access.writable, access.browser);
      };
      // Marking the chat read is reading: read-only accounts may do it.
      if (path[2] === "chat" && path[3] === "read" && path.length === 4 && method === "POST") {
        check(a.through === undefined || (Number.isSafeInteger(a.through) && a.through >= 1), 400, "Invalid through");
        check(a.session === undefined || a.session === profile.chatSession, 409, "对话已切换");
        const seq = profile.chatSession ? await store.markRead(user.id, profile.chatSession, a.through) : 0;
        const unread = profile.chatSession && a.through !== undefined
          ? await store.unread(user.id, profile.chatSession, { readSeq: seq })
          : 0;
        return { seq, unread };
      }
      if (method !== "GET" && !(method==="POST"&&path.length===3&&["workspace-updates","matter-attention"].includes(path[2]))) check(user.role !== "viewer", 403, "只读账号不能执行操作");
      if (path[2] === "copy" && path.length === 3 && method === "POST") {
        check(typeof a.targetUserId === "string" && a.targetUserId.trim().length > 0, 400, "targetUserId required");
        const result = await engine.copyEmployee(user, employee.employeeId, {
          targetUserId: a.targetUserId.trim(),
          name: typeof a.name === "string" ? a.name : undefined,
          includeSkills: typeof a.includeSkills === "boolean" ? a.includeSkills : undefined,
          includeMcp: typeof a.includeMcp === "boolean" ? a.includeMcp : undefined,
          includeMcpSecrets: typeof a.includeMcpSecrets === "boolean" ? a.includeMcpSecrets : undefined,
          includeMemories: typeof a.includeMemories === "boolean" ? a.includeMemories : undefined,
          bypassQuota: typeof a.bypassQuota === "boolean" ? a.bypassQuota : undefined,
        });
        engine.emit({ type: "bot_policy_changed", targetUser: result.employee.ownerId });
        return result;
      }
      if (["capabilities", "skills", "mcp"].includes(path[2]))
        return await employeeCapabilities(employee, user, method, path.slice(2), a, {
          origin: publicSiteURL(event),
          sessionHash: who.hash,
          oauth: engine.mcpOAuth,
          onMcpChanged: (employeeId) => engine.invalidateEmployeeMcp(employeeId),
          ...(!access.mine ? { shareAccess: { canEditSkills: access.skills, canEditMcp: access.mcp } } : {}),
        });
      if (path[2] === "schedules") {
        setHeader(event, "Cache-Control", "no-store");
        const query = getRequestURL(event).searchParams;
        if (path[3] === "summary" && path.length === 4 && method === "GET") {
          return await employee.scheduleSummary({
            month: query.get("month") || undefined,
            from: query.get("from") || undefined,
            to: query.get("to") || undefined,
          });
        }
        if (path[3] === "day" && path.length === 4 && method === "GET") {
          const date = query.get("date") || "";
          check(!!date, 400, "缺少 date 参数（YYYY-MM-DD）");
          return await employee.scheduleDay(date);
        }
        if (path.length === 5 && path[4] === "runs" && method === "GET") {
          const templateId = decodeURIComponent(path[3] || "");
          const tpl = await employee.findTask(templateId);
          check(tpl && tpl.schedule?.repeat && !tpl.scheduleTemplateId, 404, "定时任务模板不存在");
          const rawLimit = query.get("limit");
          const parsedLimit = rawLimit !== null ? Number(rawLimit) : 30;
          const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(200, Math.floor(parsedLimit))) : 30;
          const rawBeforeSeq = query.get("beforeSeq");
          let beforeSeq: number | undefined;
          if (rawBeforeSeq !== null && rawBeforeSeq !== "") {
            const parsed = Number(rawBeforeSeq);
            check(Number.isInteger(parsed) && parsed >= 1, 400, "beforeSeq 必须是正整数");
            beforeSeq = parsed;
          }
          const rawFilter = query.get("filter");
          const validFilters = new Set(["notable", "all", "delivered", "silent", "failed", "attention"]);
          const filter = (
            rawFilter && validFilters.has(rawFilter)
              ? rawFilter
              : query.get("includeSilent") === "1"
                ? "all"
                : "notable"
          ) as "notable" | "all" | "delivered" | "silent" | "failed" | "attention";
          const stepSummaries = query.get("stepSummaries") === "1";
          return await employee.scheduleRuns(templateId, {
            limit,
            ...(beforeSeq !== undefined ? { beforeSeq } : {}),
            filter,
            stepSummaries,
          });
        }
        check(access.writable, 403, "没有日程管理权限");
        if (path.length === 3 && method === "POST")
          return await employee.createSchedule(a, { token: user.id, name: user.username, actorId: user.id });
        if (path.length === 5 && path[4] === "update" && method === "POST")
          return await employee.updateSchedule(path[3], a, Date.now(), { source: "ui_schedule", actorId: user.id, actorName: user.username });
        if (path.length === 5 && path[4] === "delete" && method === "POST")
          return await employee.deleteSchedule(path[3], { source: "ui_schedule", actorId: user.id });
        if (path.length === 5 && path[4] === "run" && method === "POST") {
          await engine.tokenBudget.assertCanInvoke();
          return await employee.runScheduleNow(path[3], Date.now(), { source: "ui_schedule", actorId: user.id, actorName: user.username });
        }
        check(false, 404, "Schedule route not found");
      }
      if (path[2] === "avatar") {
        if (method === "GET") {
          const avatarId = profile.avatar || "";
          check(/^(?:avatar|blob)-[a-f\d]{32}$/.test(avatarId), 404, "Avatar not found");
          let bytes = await store.files.readAvatar("employees", employee.employeeId, avatarId);
          if (!bytes && avatarId.startsWith("blob-")) {
            const legacy = await store.blobData(avatarId);
            if (legacy && legacy.mime === "image/webp") bytes = Buffer.from(legacy.data);
          }
          check(bytes, 404, "Avatar not found");
          setHeader(event, "Content-Type", "image/webp");
          const versioned = getRequestURL(event).searchParams.get("v") === avatarId;
          setHeader(event, "Cache-Control", versioned ? "private, max-age=31536000, immutable" : "private, max-age=86400");
          return send(event, bytes!);
        }
        if (method === "POST") {
          check(await employee.manageable(user), 403, "只有热心市民的管理者可以修改头像");
          return await updateEmployeeAvatar(employee, a);
        }
        check(false, 405, "Method not allowed");
      }
      // 任务搜索：检索该热心市民全部任务（含交付结果、步骤产出与历史任务；默认过滤静默周期子任务）。
      if (path[2] === "tasks" && path[3] === "search" && path.length === 4 && method === "GET") {
        const query = getRequestURL(event).searchParams;
        const q = String(query.get("q") || "");
        const rawStatus = String(query.get("status") || "all");
        const status = (["all", "active", "attention", "waiting", "ended"].includes(rawStatus) ? rawStatus : "all") as TaskSearchStatusFilter;
        const limit = Math.min(Math.max(1, Number(query.get("limit")) || 50), 100);
        const includeSilent = query.get("includeSilent") === "1";
        const tasks = (await employee.state({ runs: false })).tasks;
        const hits = searchTaskEntries(
          tasks.map((task) => ({ task })),
          q,
          { status, limit, includeSilent },
        );
        return {
          total: includeSilent ? tasks.length : tasks.filter((task) => !(task.scheduleTemplateId && task.silent === true)).length,
          hits: hits.map(({ task: _task, ...hit }) => hit),
        };
      }
      // Direct publication actions do not expand a shared viewer's existing
      // timeline permissions. Owner-only saved/archived originals are not
      // promoted by knowing an identifier or by the presence of saved notes.
      const sharedPublication=async(task:Task,kind:"report"|"step",source:string)=>{
        if(task.group||task.rsi||task.silent||task.schedule||task.scheduleTemplateId||task.spawnedFromScheduleTemplateId||task.novaVerify)return false;
        const matter=await registeredMatter(store,employee.employeeId,base.ownerId,task);if(!matter)return false;
        const member=await store.object<MatterMember>("matter-members:"+employee.employeeId+":"+matter.id,memberKey(task));
        if(!member)return false;
        if(kind==="report"){
          const release=await store.object<any>("matter-report-release",source);
          return !!release&&!release.rsiGrant&&release.employee===employee.employeeId&&release.task===task.id&&release.matter===matter.id&&release.binding===member.binding;
        }
        const origin=await store.object<any>("matter-step-publication",createHash("sha256").update(JSON.stringify([employee.employeeId,task.id,source])).digest("hex"));
        return !!origin&&origin.matter===matter.id&&origin.binding===member.binding;
      };
      // One exact-step read/write authorization. The writer runs this on
      // the actual locked task immediately before note mutation, never trusts
      // a prior GET or widens the old ordinary annotation controls.
      const authorizeStepAnnotation=async(task:Task,source:string,writing:boolean,expectedIndex?:number)=>{
        check(task&&typeof source==="string"&&/^[a-f0-9]{64}$/.test(source)&&!task.group&&!task.novaVerify,404,"原产物不可读取");
        const indices=(task.stepOutputs||[]).flatMap((step:NonNullable<Task["stepOutputs"]>[number],i:number)=>historicalStepId(step)===source?[i]:[]);
        check(indices.length===1,404,"原产物不可读取");
        const index=indices[0],output=task.stepOutputs![index];
        if(writing)check(Number.isInteger(expectedIndex)&&expectedIndex===index,400,"所选产物原件已变化，请重新打开");
        const cut=await retiredContext(store,output.session);
        check(!cut?.whole&&cut?.generation===output.generation&&!await store.object(RETIRED_TASK_HISTORY,task.id),404,"原产物不可读取");
        const liveUser=await auth.user(user.id),now=await employee.profile(),liveAccess=liveUser&&botAccess(now,await getShare(store,now),liveUser);
        check(liveAccess?.visible&&!liveUser?.disabled&&now.ownerId===base.ownerId&&!employee.deleting&&(!task.rsi||liveAccess.mine)&&
          (liveAccess.mine||await sharedPublication(task,"step",source)),404,"原产物不可读取");
        const writable=liveAccess.writable&&canChainFrom(task)&&!isScheduleTemplate(task)&&!["cancelled","sealed","deleted"].includes(task.status)&&(task.status!=="approval"||!!task.partialDelivery);
        if(writing)check(writable,403,"当前原产物仅可读取批注");
        return {index,output,writable};
      };
      // Annotation notes on immutable report versions are separate from
      // current task annotations. Saving them never acquires execution
      // resources or starts a follow-up; authorization is checked afresh.
      if(path[2]==="tasks"&&path[4]==="delivery-versions"&&path[6]==="annotations"&&path.length===7&&(method==="GET"||method==="POST")){
        setHeader(event,"Cache-Control","no-store");
        const taskId=path[3],versionId=path[5],writing=method==="POST";
        const read=async()=>{
          const liveUser=await auth.user(user.id),p=await employee.profile(),live=liveUser&&botAccess(p,await getShare(store,p),liveUser);
          check(live?.visible&&!liveUser?.disabled&&p.ownerId===base.ownerId&&!employee.deleting&&(!writing||live.writable),writing?403:404,"当前没有本版批注权限");
          const task=await employee.findTask(taskId),version=task?.deliveryVersions?.find(v=>v.id===versionId);
          check(task&&version&&isFinalDeliveryVersionStatus(version.status)&&!task.group&&(!task.rsi||live.mine),404,"本版报告不可读取");
          const detail=await employee.deliveryVersion(taskId,versionId,undefined,user.id);
          check(detail&&"text" in detail,404,"本版报告不可读取");
          const key=createHash("sha256").update(JSON.stringify([employee.employeeId,base.ownerId,taskId,versionId])).digest("hex");
          const old=await store.object<ArtifactReview>("delivery-version-annotations",key);
          // AnnotationDocument runs with the very same original Markdown
          // and attachment manifest on both sides, never live task.result.
          const result={id:taskId,employeeId:employee.employeeId,status:"done",title:task.title,
           result:detail.body||detail.text,deliverableFiles:(detail.files||[]).map((f,i)=>({...f,url:"/api/employees/"+encodeURIComponent(employee.employeeId)+"/tasks/"+encodeURIComponent(taskId)+"/delivery-versions/"+encodeURIComponent(versionId)+"/files/"+i})),
           artifactReviews:old?[old]:[]};
          // The original read and annotations load can outlive a member
          // grant. Recheck the live recipient before returning or writing.
          const finalUser=await auth.user(user.id),now=await employee.profile(),finalAccess=finalUser&&botAccess(now,await getShare(store,now),finalUser);
          const actual=await employee.findTask(taskId),current=actual?.deliveryVersions?.find(v=>v.id===versionId);
          const snapshot=(await store.matterReportRefs([versionId])).get(versionId),cut=snapshot&&await retiredContext(store,snapshot.session);
          check(finalAccess?.visible&&!finalUser?.disabled&&now.ownerId===base.ownerId&&!employee.deleting&&actual&&!actual.group&&(!actual.rsi||finalAccess.mine)&&current&&isFinalDeliveryVersionStatus(current.status)&&
            (finalAccess.mine||await sharedPublication(actual,"report",versionId))&&
            snapshot&&snapshot.employee===employee.employeeId&&snapshot.task===taskId&&!cut?.whole&&cut?.generation===snapshot.generation&&
            (!current.ownerOnly||current.ownerOnly===user.id)&&!await store.object(RETIRED_TASK_HISTORY,taskId)&&(!writing||finalAccess.writable),
            writing?403:404,"当前没有本版批注权限");
          if(!writing)return {task:result,writable:finalAccess.writable,version:versionId};
          check(a?.target===DELIVERY&&a.mode==="save"&&!a.next,400,"本版仅允许保存批注");
          const review=saveArtifactReview(result,a,employee.employeeId);
          await store.save("delivery-version-annotations",key,review);return {ok:true,review,version:versionId};
        };
        return writing?await store.transaction(read):await read();
      }
      // A direct step editor resolves a concrete source, not the current
      // numeric array position. The existing control action rechecks that
      // source under its task writer lock before validating/saving notes.
      if(path[2]==="tasks"&&path[4]==="artifacts"&&path[5]==="annotations"&&path.length===7&&method==="GET"){
        setHeader(event,"Cache-Control","no-store");
        const task=await employee.findTask(path[3]),source=path[6];
        check(task,404,"原产物不可读取");
        await authorizeStepAnnotation(task,source,false);
        // Re-read once after the original source/audience lookup; the same
        // guard also supplies the capability advertised by the editor.
        const actual=await employee.findTask(task.id);
        check(actual,404,"原产物不可读取");
        const {index,output,writable}=await authorizeStepAnnotation(actual,source,false);
        const saved=actual.artifactReviews?.find(r=>r.target===index);
        const {step,label,text,files,preview}=output;
        return {task:{id:task.id,status:actual.status,stepOutputs:[{step,label,text,files,preview}],artifactReviews:saved?[{...saved,target:0}]:[]},target:index,source,writable};
      }
      if (path[2] === "tasks" && path[4] === "delivery-versions" && method === "GET" && path.length === 7 && path[6] === "proof") {
        return sendDeliveryProof(event, engine, auth, user, employee, path[3], path[5]);
      }
      if (path[2] === "tasks" && path[4] === "delivery-versions" && method === "GET" &&
          (path.length === 6 || (path.length === 8 && path[6] === "files"))) {
        return sendDeliveryVersion(event, await employee.deliveryVersion(path[3], path[5], path[7], user.id));
      }
      if (path[2] === "tasks" && path[4] === "artifacts" && path.length === 5 && method === "GET") {
        setHeader(event, "Cache-Control", "no-store");
        check(access.writable || access.readOnly, 403, "没有对话产物访问权限");
        const index = await conversationArtifacts(store, employee.employeeId, decodeURIComponent(path[3]), user.id);
        check(index, 404, "对话不存在");
        return index;
      }
      // Own read watermark only; shared read-only viewers can acknowledge
      // their own visible page, never a task, another account or another Bot.
      if(path[2]==="workspace-updates"&&path.length===3&&["GET","POST"].includes(method)){
        setHeader(event,"Cache-Control","no-store");
        check(!query.size,400,"Invalid workspace update query");
        const snapshot=async()=>{
          const liveUser=await auth.user(user.id),p=await employee.profile(),s=await getShare(store,p);
          const live=liveUser&&botAccess(p,s,liveUser);
          check(!employee.deleting&&liveUser&&!liveUser.disabled&&live?.visible&&p.ownerId===base.ownerId&&live.mine===access.mine&&live.writable===access.writable,404,"工作区不可用");
          const dialog=live.mine?p.chatSession:s?.members.find(m=>m.userId===user.id)?.session;
          const grant=await historyPublicationGrant(store,employee.employeeId,base.ownerId,user.id,dialog);
          const epoch=live.mine?undefined:await store.object<string>("bot-history-grant",employee.employeeId+":"+user.id);
          return {view:{user:user.id,mine:live.mine,writable:live.writable,alignment:alignmentEnabled(p),share:s,grant},stamp:JSON.stringify([live.mine,live.writable,liveUser.role,grant,epoch,live.mine?null:s?.members.find(m=>m.userId===user.id),alignmentEnabled(p)])};
        };
        if(method==="POST"){
          check(workspaceUpdateTabs.includes(a.tab as WorkspaceUpdateTab)&&typeof a.token==="string"&&/^[a-f0-9]{64}$/.test(a.token)&&Object.keys(a).every(k=>["tab","token"].includes(k)),400,"Invalid workspace update receipt");
          return await store.transaction(async()=>{
            const current=await snapshot();
            check(await acknowledgeWorkspaceUpdate(store,employee.employeeId,base.ownerId,current.view,a.tab as WorkspaceUpdateTab,a.token),409,"工作区已更新");
            check((await snapshot()).stamp===current.stamp,404,"工作区不可用");
            return {ok:true};
          });
        }
        const current=await snapshot(),result=await workspaceUpdateState(store,employee.employeeId,base.ownerId,current.view);
        check((await snapshot()).stamp===current.stamp,404,"工作区不可用");
        return result;
      }
      // A broadcast employee_changed only describes aggregate work. Refresh
      // this exact recipient's current responsibility without refetching all BOTs.
      if(path[2]==="matter-attention"&&path.length===3&&method==="GET"){
        setHeader(event,"Cache-Control","no-store");
        check(!query.size,400,"Invalid matter attention query");
        const projection=await ownMatterAttentionProjection(store,employee,user,base,share,access);
        check(projection!==undefined,404,"事项不可用");
        check(projection!=="changed",409,"事项关注已更新，请刷新");
        return projection;
      }
      // A personal attention mark is neither a task mutation nor an unread
      // acknowledgement. Even read-only shared users may manage only their
      // own marks, in their current grant incarnation.
      if(path[2]==="matter-attention"&&path.length===3&&method==="POST"){
        setHeader(event,"Cache-Control","no-store");
        check(!query.size&&typeof a.matter==="string"&&validCatalogId(a.matter)&&typeof a.marked==="boolean"&&typeof a.token==="string"&&/^[a-f0-9]{64}$/.test(a.token)&&Object.keys(a).every(k=>["matter","marked","token"].includes(k)),400,"Invalid personal matter attention");
        const snapshot=async()=>{
          const liveUser=await auth.user(user.id),liveProfile=await employee.profile(),liveShare=await getShare(store,liveProfile),live=liveUser&&botAccess(liveProfile,liveShare,liveUser);
          check(!employee.deleting&&liveUser&&!liveUser.disabled&&live?.visible&&liveProfile.ownerId===base.ownerId&&live.mine===access.mine&&live.writable===access.writable,404,"事项不可用");
          const epoch=live.mine?undefined:await store.object<string>("bot-history-grant",employee.employeeId+":"+user.id);
          const attention=personalAttentionScope(employee.employeeId,base.ownerId,user.id,live.mine,liveUser.role,live.writable,epoch,live.member?.access);
          return {attention,view:{employee:employee.employeeId,owner:base.ownerId,user:user.id,mine:live.mine,share:liveShare,alignment:alignmentEnabled(liveProfile),attention}};
        };
        return await store.transaction(async()=>{
          const current=await snapshot(),result=await new HistoryCatalog(store,current.view).changeAttention(a.matter,a.marked,a.token);
          check(result!=="missing",404,"事项不可用");
          check(result==="ok",409,"关注状态已变化，请刷新");
          check((await snapshot()).attention.id===current.attention.id,404,"事项不可用");
          store.afterCommit(()=>{engine.emit({type:"employee_changed",targetUser:user.id,data:{employeeId:employee.employeeId}});});
          return {ok:true};
        });
      }
      if(path[2]==="tasks"&&path.length===5&&path[4]==="execution-images"&&method==="GET"){
        setHeader(event,"Cache-Control","private, no-store");
        check(access.mine,404,"截图不可用");
        const anchor=query.get("anchor"),image=query.get("image")??undefined,before=query.get("before")??undefined;
        check(!!anchor&&anchor.length<=128&&[...query.keys()].every(k=>["anchor","before","image"].includes(k)&&query.getAll(k).length===1)&&
          !(image!==undefined&&before!==undefined)&&[image,before].every(v=>v===undefined||!!shotPosition(v)),400,"Invalid screenshot request");
        const scoped=await store.transaction(()=>matterBrowserShots(store,auth,user,{employee:base.id,task:path[3],anchor},{image,before}));
        const live=await auth.user(user.id),p=await employee.profile();
        check(scoped&&live&&!live.disabled&&!employee.deleting&&live.role===user.role&&p.ownerId===base.ownerId&&p.ownerId===live.id,404,"截图不可用");
        if(scoped.type==="file")return await sendArchiveFile(event,store,scoped.file,scoped.parts,"private, no-store");
        return {matter:scoped.matter,task:scoped.task,images:scoped.images,...(scoped.before?{before:scoped.before}:{})};
      }
      // Unified directory is read-only; archive references are not executable matter IDs.
      if(path[2]==="matters"&&path.length===3&&method==="GET"&&query.has("view")){
        setHeader(event,"Cache-Control","no-store");
        const mode=query.get("view"),before=query.get("before")??undefined,focus=query.get("focus")??undefined,anchor=query.get("anchor")??undefined,from=query.get("from")??undefined;
        check((mode==="directory"||mode==="records")&&[...query.keys()].every(k=>["view","before",...(mode==="directory"?["focus","from"]:["anchor","lane","task"])].includes(k)&&query.getAll(k).length===1)&&
          (before===undefined||(mode==="directory"?validDirectoryCursor(before):query.get("lane")==="activity"?validMatterActivityCursor(before):validHistoryCursor(before)))&&(focus===undefined||validCatalogId(focus))&&(from===undefined||!focus&&!!from&&from.length<=256)&&
          (mode!=="records"||!!anchor&&anchor.length<=256&&(!query.has("lane")||["outcomes","intents","executions","activity"].includes(query.get("lane")!))&&(!query.has("task")||["executions","activity"].includes(query.get("lane")!)&&!before&&!!query.get("task")&&query.get("task")!.length<=256)),400,"Invalid matter history request");
        const activityLane=mode==="records"&&query.get("lane")==="activity";
        const executionLane=mode==="records"&&query.get("lane")==="executions";
        const recordScope=activityLane||executionLane;
        const attentionEpoch=(mode==="directory"||recordScope)&&!access.mine?await store.object<string>("bot-history-grant",employee.employeeId+":"+user.id):undefined;
        const attention=mode==="directory"?personalAttentionScope(employee.employeeId,base.ownerId,user.id,access.mine,user.role,access.writable,attentionEpoch,access.member?.access):undefined;
        const view={employee:employee.employeeId,owner:base.ownerId,user:user.id,mine:access.mine,share,alignment:alignmentEnabled(profile),attention};
        const h=new HistoryCatalog(store,view);
        // The main navigation is metadata only. Use the normal WAL reader, not
        // SQLite's process-wide BEGIN IMMEDIATE just to list an employee's work.
        // Expanded original reports/intents need a consistent source snapshot.
        const initialDialog=access.mine?profile.chatSession:share?.members.find(m=>m.userId===user.id)?.session;
        const directoryGrant=mode==="directory"?await historyPublicationGrant(store,employee.employeeId,base.ownerId,user.id,initialDialog):undefined;
        const result=mode==="directory"?await h.list(before,focus,from,async items=>{
          const progress=await matterDirectoryProgress(store,employee.employeeId,base.ownerId,{user:user.id,mine:access.mine,writable:access.writable,alignment:view.alignment,share,grant:directoryGrant},initialDialog,items);
          return items.map(item=>({...item,...progress.get(item.id)}));
        }):await store.transaction(async()=>{
          if(activityLane||executionLane&&query.has("task")){
            const page=await h.activity(anchor!,before,query.get("task")||undefined);if(!page)return;
            const targets=await matterExecutionTargets(store,auth,user,employee.employeeId,page.records);
            if(executionLane)return {...page,records:targets};
            const count=new Map<string,number>();for(const target of targets)count.set(target.task,(count.get(target.task)||0)+1);
            return {...page,records:page.records.map(record=>({...record,recordCount:count.get(record.task)||0}))};
          }
          const page=await h.records(anchor!,before,query.get("lane")==="intents",query.get("lane")!=="executions");
          if(!page||query.get("lane")!=="executions")return page;
          return {...page,records:await matterExecutionTargets(store,auth,user,employee.employeeId,page.records)};
        });
        const updateReceipt=mode==="directory"&&result&&"items" in result?await workspaceUpdateReceipt(store,employee.employeeId,base.ownerId,{user:user.id,mine:access.mine,writable:access.writable,alignment:view.alignment,share,grant:directoryGrant},"intent",
          [...result.items,...(result.focused?[result.focused]:[])].flatMap(i=>i.recent?[{matter:i.id,key:i.recent.key}]:[])):undefined;
        if(mode==="directory"&&result&&"items" in result)check(await h.attentionCurrent([...result.items,...(result.focused?[result.focused]:[])]),409,"事项关注已更新，请刷新");
        const liveUser=await auth.user(user.id),p=await employee.profile(),liveShare=await getShare(store,p);
        const live=liveUser&&botAccess(p,liveShare,liveUser);
        // Recheck both the BOT and the source group grant before returning pointers.
        const grant=(s:typeof share)=>JSON.stringify([s?.sources,s?.members.find(m=>m.userId===user.id)]);
        const liveDialog=live?.mine?p.chatSession:liveShare?.members.find(m=>m.userId===user.id)?.session;
        const liveDirectoryGrant=mode==="directory"?await historyPublicationGrant(store,employee.employeeId,base.ownerId,user.id,liveDialog):undefined;
        const liveAttentionEpoch=(mode==="directory"||recordScope)&&!live?.mine?await store.object<string>("bot-history-grant",employee.employeeId+":"+user.id):undefined;
        check(result&&!employee.deleting&&!liveUser?.disabled&&p.ownerId===base.ownerId&&live?.visible&&live.mine===access.mine&&
          (!recordScope||liveUser?.role===user.role&&attentionEpoch===liveAttentionEpoch)&&live.writable===access.writable&&grant(liveShare)===grant(share)&&alignmentEnabled(p)===view.alignment&&directoryGrant===liveDirectoryGrant&&initialDialog===liveDialog&&
          (!attention||attention.id===personalAttentionScope(employee.employeeId,base.ownerId,user.id,live.mine,liveUser!.role,live.writable,liveAttentionEpoch,live.member?.access).id),404,"事项不可用");
        return {...result,...(updateReceipt&&{updateReceipt})};
      }
      if(path[2]==="matters"&&path.length===3&&method==="GET"){
        setHeader(event,"Cache-Control","no-store");
        const before=query.get("before")??undefined,focus=query.get("focus")??undefined;
        check([...query.keys()].every(k=>["before","focus"].includes(k)&&query.getAll(k).length===1)&&
          (before===undefined||/^mt[0-9a-f]{32}$/.test(before))&&(focus===undefined||/^mt[0-9a-f]{32}$/.test(focus)),400,"Invalid matter cursor");
        const items=await listRegisteredMatters(store,employee.employeeId,base.ownerId,30,before,focus,access.mine?user.id:undefined);
        const liveUser=await auth.user(user.id),p=await employee.profile(),live=liveUser&&botAccess(p,await getShare(store,p),liveUser);
        check(!employee.deleting&&live?.visible&&!liveUser?.disabled&&p.ownerId===base.ownerId&&live.mine===access.mine&&live.writable===access.writable,404,"事项不可用");
        return items;
      }
      // A Bot-wide read-only artifact stream. The index supplies order;
      // actual registered membership, original publication and frozen
      // snapshot checks supply visibility. No task dispatch or model work.
      if(path[2]==="active-intents"&&path[3]==="correct"&&path.length===4&&method==="POST"){
        check(access.writable,403,"没有纠正意图的权限");
        const {key,slot,task,matterId,anchorTaskId,revision,fence,clientMessageId}=a;
        const notes=Object.hasOwn(a,"annotations")?parseIntentNotes(a.annotations):undefined;
        const text=notes?intentCorrectionSummary(notes):a.text;
        // Only classify a whole comment, never its quoted source or words within
        // acceptance criteria. A correction cannot stand in for an RSI command.
        const rsiCommand=(value:string)=>!!rsiScopeTurn(value)||rsiTurnDecision(value).kind==="control";
        check(!(notes?notes.some(n=>rsiCommand(n.comment)):typeof text==="string"&&rsiCommand(text)),400,
          "请在原事项中发送持续委托指令；这里只能更正意图。");
        const validDirection=(text:string)=>!newCommand(text)&&!independentIntent(text)&&!separateDmTasks(text,"")&&intentCorrectionText(text)&&
          !/^(?:请\s*)?(?:关闭|停止|取消|终止|暂停|批准|同意|跳过)(?:这个|当前|本次|该)?(?:任务|审批|审核|复核)(?:吧|了)?[。.!！\s]*$/u.test(text.trim());
        check(Object.keys(a).length===9&&(notes?!Object.hasOwn(a,"text"):!Object.hasOwn(a,"annotations"))&&typeof fence==="string"&&/^[a-f0-9]{64}$/.test(fence)&&typeof key==="string"&&/^[A-Za-z0-9_-]{1,684}\.[a-f0-9]{64}$/.test(key)&&
          typeof slot==="string"&&/^[a-f0-9]{64}$/.test(slot)&&typeof matterId==="string"&&/^mt[0-9a-f]{32}$/.test(matterId)&&
          [task,anchorTaskId].every(x=>typeof x==="string"&&!!x&&x.length<=128)&&Number.isSafeInteger(revision)&&revision>=0&&
          typeof clientMessageId==="string"&&/^[A-Za-z0-9_-]{16,128}$/.test(clientMessageId)&&typeof text==="string"&&text.trim()&&text.length<=8000&&
          (notes?notes.every(n=>validDirection(n.comment)):validDirection(text)),
          400,"请只更正当前意图的理解，不在这里创建其他事项、停止任务或处理审批。");
        const dialog=access.mine?profile.chatSession:share?.members.find(m=>m.userId===user.id)?.session;
        check(dialog&&!employee.deleting&&!employee.resetting,409,"意图已变化或无权更正，请刷新。");
        const result=await employee.control({action:"resume",id:task,text:text.trim()},{name:"用户",token:""},false,
          "intent-correction:"+dialog+":"+clientMessageId,{source:"model_chat",actorId:user.id,sessionId:dialog,
            intentCorrection:{key,slot,task,matterId,anchorTaskId,revision,fence,clientMessageId,...(notes&&{annotations:notes})}});
        check(result?.ok,409,"意图已变化或当前无权更正，请刷新。");
        return {ok:true,...(result.duplicate&&{duplicate:true})};
      }
      if(path[2]==="active-intents"&&path.length===3&&method==="GET"){
        setHeader(event,"Cache-Control","no-store");
        const limit=query.has("limit")?Number(query.get("limit")):20;
        check(Number.isSafeInteger(limit)&&limit>=1&&limit<=50&&
          [...query.keys()].every(k=>["limit","before","exact"].includes(k)&&query.getAll(k).length===1)&&!(query.has("before")&&query.has("exact")),400,"Invalid active intent query");
        const dialog=access.mine?profile.chatSession:share?.members.find(m=>m.userId===user.id)?.session;
        const grant=await historyPublicationGrant(store,employee.employeeId,base.ownerId,user.id,dialog);
        // Prepare the unread candidate before the active page's final source
        // fence, then match purely against its actual returned current cards.
        const pendingUpdate=!query.has("exact")?await pendingWorkspaceUpdate(store,employee.employeeId,base.ownerId,{user:user.id,mine:access.mine,writable:access.writable,alignment:alignmentEnabled(profile),share,grant},"intentions"):undefined;
        let result;
        try{result=await readBotActiveIntents(store,employee.employeeId,base.ownerId,{user:user.id,mine:access.mine,writable:access.writable,alignment:alignmentEnabled(profile),share,grant},limit,query.get("before")??undefined,query.get("exact")??undefined);}
        catch(err){if(err instanceof InvalidActiveIntentCursor)check(false,400,"Invalid active intent cursor");if(err instanceof ActiveIntentChanged)check(false,409,"Active intent changed; refresh");throw err;}
        if(result&&"card" in result&&result.card?.current&&access.writable&&dialog){
          const c=result.card;
          const allowed=await currentIntentCorrection(store,employee.employeeId,base.ownerId,user.id,dialog,{key:c.key,slot:c.slot,task:c.task,matterId:c.matter.id,anchorTaskId:c.matter.anchor});
          if(allowed)result={card:{...c,canCorrect:true,correctionRevision:allowed.revision,correctionFence:allowed.fence}};
        }
        const updateReceipt=result&&"cards" in result?presentedWorkspaceUpdateReceipt(pendingUpdate,"intentions",result.cards.map(c=>({matter:c.matter.id,key:c.key}))):undefined;
        const liveUser=await auth.user(user.id),liveProfile=await employee.profile(),liveShare=await getShare(store,liveProfile),live=liveUser&&botAccess(liveProfile,liveShare,liveUser);
        const liveDialog=live?.mine?liveProfile.chatSession:liveShare?.members.find(m=>m.userId===user.id)?.session;
        const liveGrant=await historyPublicationGrant(store,employee.employeeId,base.ownerId,user.id,liveDialog);
        check(result&&live?.visible&&!liveUser?.disabled&&live.mine===access.mine&&live.writable===access.writable&&
          liveProfile.ownerId===base.ownerId&&alignmentEnabled(liveProfile)===alignmentEnabled(profile)&&grant===liveGrant&&JSON.stringify(liveShare)===JSON.stringify(share)&&!employee.deleting,404,"意图不可用");
        return {...result,...(updateReceipt&&{updateReceipt})};
      }
      if(path[2]==="artifact-feed"&&path.length===3&&method==="GET"){
        setHeader(event,"Cache-Control","no-store");
        const limit=query.has("limit")?Number(query.get("limit")):20,matter=query.get("matter")??undefined;
        check(Number.isSafeInteger(limit)&&limit>=1&&limit<=50&&
          [...query.keys()].every(k=>["limit","before","exact","matter"].includes(k)&&query.getAll(k).length===1)&&
          !(query.has("before")&&query.has("exact"))&&(!matter||validCatalogId(matter)),400,"Invalid artifact query");
        const dialog=access.mine?profile.chatSession:share?.members.find(m=>m.userId===user.id)?.session;
        const grant=await historyPublicationGrant(store,employee.employeeId,base.ownerId,user.id,dialog);
        let result;
        try{result=await readBotArtifactFeed(store,employee.employeeId,base.ownerId,{user:user.id,mine:access.mine,writable:access.writable,alignment:alignmentEnabled(profile),share,grant},limit,query.get("before")??undefined,query.get("exact")??undefined,matter);}
        catch(err){if(err instanceof Error&&err.message==="Invalid artifact cursor")check(false,400,"Invalid artifact cursor");throw err;}
        const updateReceipt=result&&"cards" in result&&!query.has("exact")&&!matter?await workspaceUpdateReceipt(store,employee.employeeId,base.ownerId,{user:user.id,mine:access.mine,writable:access.writable,alignment:alignmentEnabled(profile),share,grant},"artifacts",result.cards.map(c=>({matter:c.matter.id,key:c.key}))):undefined;
        const liveUser=await auth.user(user.id),liveProfile=await employee.profile(),liveShare=await getShare(store,liveProfile),live=liveUser&&botAccess(liveProfile,liveShare,liveUser);
        const liveDialog=live?.mine?liveProfile.chatSession:liveShare?.members.find(m=>m.userId===user.id)?.session;
        const liveGrant=await historyPublicationGrant(store,employee.employeeId,base.ownerId,user.id,liveDialog);
        check(result&&live?.visible&&!liveUser?.disabled&&live.mine===access.mine&&live.writable===access.writable&&
          liveProfile.ownerId===base.ownerId&&grant===liveGrant&&JSON.stringify(liveShare)===JSON.stringify(share)&&!employee.deleting,404,"产物不可用");
        return {...result,...(updateReceipt&&{updateReceipt})};
      }
      if(path[2]==="rsi-control-choice"&&path.length===3&&method==="POST"){
        check(access.mine&&access.writable&&user.id===base.ownerId,403,"只有当前 BOT 归属者可以确认持续委托");
        check(Object.keys(a).length===2&&typeof a.decision==="string"&&/^[a-f0-9]{64}$/.test(a.decision)&&typeof a.option==="string"&&/^[a-f0-9]{64}$/.test(a.option),400,"无效的持续委托选择");
        check(profile.chatSession&&!employee.deleting&&!employee.resetting,409,"持续委托选择已失效");
        const answer=await employee.confirmRsiNaturalControl(user.id,profile.chatSession,a.decision,a.option);
        check(answer,409,"选择已过期或原委托已变化，请重新说明。");
        return answer;
      }
      if(path[2]==="rsi-continue-work"&&path.length===3&&method==="POST"){
        check(access.mine&&access.writable&&user.id===base.ownerId,403,"只有当前 BOT 归属者可以续做原工作");
        check(Object.keys(a).length===4&&typeof a.plan==="string"&&a.plan.length<=128&&typeof a.task==="string"&&a.task.length<=128&&typeof a.matter==="string"&&/^mt[0-9a-f]{32}$/.test(a.matter)&&typeof a.token==="string"&&/^[a-f0-9]{64}$/.test(a.token),400,"无效的原工作续做请求");
        const result=await employee.continueRsiPausedWork(user.id,a.plan,a.matter,a.task,a.token);
        check(result,409,"原工作或授权已变化，请刷新事项");
        return result;
      }
      if(path[2]==="rsi-control"&&path.length===3&&method==="POST"){
        check(access.mine&&access.writable&&user.id===base.ownerId,403,"只有当前 BOT 归属者可以控制持续委托");
        check(typeof a.plan==="string"&&a.plan.length<=128&&typeof a.matter==="string"&&/^mt[0-9a-f]{32}$/.test(a.matter)&&typeof a.token==="string"&&/^[a-f0-9]{64}$/.test(a.token)&&["pause","resume","stop","supplement"].includes(a.action),400,"无效的持续委托控制");
        if(a.action==="supplement"){
          check(typeof a.text==="string"&&!!a.text.trim()&&a.text.length<=8000,400,"请填写本事项的补充要求");
          const result=await employee.control({action:"resume",id:a.plan,text:a.text.trim()},undefined,false,undefined,
            {source:"ui_control",actorId:user.id,actorName:user.username,rsiSupplement:{matter:a.matter,token:a.token}});
          check(result?.ok,409,"原委托或要求已变化，请刷新");
          return {ok:true,duplicate:result.duplicate};
        }
        const result=await employee.controlRsiMatter(user.id,a.plan,a.matter,a.token,a.action);
        check(result,409,"持续委托已变化或授权已失效，请刷新");
        return result;
      }
      if(path[2]==="tasks"&&path[4]==="matter-decisions"&&path.length===5&&method==="GET"){
        setHeader(event,"Cache-Control","no-store");
        const ids=query.getAll("task"),recent=query.get("recent")==="1",currentOnly=query.get("current")==="1",anchor=await employee.findTask(decodeURIComponent(path[3]));
        check(anchor&&(recent||ids.length>0)&&ids.length<=32&&ids.every(id=>!!id&&id.length<=128)&&new Set(ids).size===ids.length&&
          (!query.has("recent")||recent&&query.getAll("recent").length===1)&&(!query.has("current")||currentOnly&&!recent&&query.getAll("current").length===1)&&[...query.keys()].every(k=>k==="task"||k==="recent"||k==="current"),400,"无效事项问题查询");
        check(access.writable,403,"事项只读");
        const dialog=access.mine?profile.chatSession:share?.members.find(m=>m.userId===user.id)?.session;
        check(dialog,404,"原问题不可用");
        const grant=await historyPublicationGrant(store,employee.employeeId,base.ownerId,user.id,dialog);
        const epoch=access.mine?undefined:await store.object<string>("bot-history-grant",base.id+":"+user.id);
        const attention=personalAttentionScope(base.id,base.ownerId,user.id,access.mine,user.role,access.writable,epoch,access.member?.access);
        const result=await readMatterConversationDecisions(store,employee.employeeId,base.ownerId,anchor,ids,{user:user.id,mine:access.mine,writable:access.writable,alignment:false,share,grant,dialog,attention},recent,currentOnly);
        const liveUser=await auth.user(user.id),p=await employee.profile(),sh=await getShare(store,p),now=liveUser&&botAccess(p,sh,liveUser);
        const liveDialog=now?.mine?p.chatSession:sh?.members.find(m=>m.userId===user.id)?.session;
        const liveEpoch=now?.mine?undefined:await store.object<string>("bot-history-grant",base.id+":"+user.id);
        const liveGrant=liveDialog&&await historyPublicationGrant(store,employee.employeeId,base.ownerId,user.id,liveDialog);
        check(result&&liveUser&&!liveUser.disabled&&now?.visible&&now.writable&&p.ownerId===base.ownerId&&!employee.deleting&&
          liveDialog===dialog&&grant&&liveGrant===grant&&personalAttentionScope(base.id,p.ownerId,user.id,now.mine,liveUser.role,now.writable,liveEpoch,now.member?.access).id===attention.id,404,"原问题或权限已变化");
        return result;
      }
      if(path[2]==="tasks"&&path[4]==="matter-feed"&&path.length===5&&method==="GET"){
        setHeader(event,"Cache-Control","no-store");
        const lane=query.get("lane")||"outcomes", limit=query.has("limit")?Number(query.get("limit")):20, unified=query.get("unified")==="1";
        check((lane==="outcomes"||lane==="intents"||lane==="timeline"||lane==="intent-records"&&!query.has("exact"))&&Number.isSafeInteger(limit)&&limit>=1&&limit<=50&&
          [...query.keys()].every(k=>["limit","lane","before","exact","decisionTask","unified"].includes(k)&&query.getAll(k).length===1)&&(!query.has("unified")||unified&&lane==="timeline"&&!query.has("decisionTask"))&&[query.has("exact"),query.has("before"),query.has("decisionTask")].filter(Boolean).length<=1&&(!query.has("decisionTask")||lane==="timeline"&&(query.get("decisionTask")?.length||0)<=128),400,"Invalid matter query");
        const id=decodeURIComponent(path[3]),anchor=await employee.findTask(id);check(anchor,404,"事项不存在");
        const dialog=access.mine?profile.chatSession:share?.members.find(m=>m.userId===user.id)?.session;
        const grant=lane==="timeline"||lane==="intent-records"?await historyPublicationGrant(store,employee.employeeId,base.ownerId,user.id,dialog):undefined;
        let exact=query.get("exact")??undefined;
        if(query.has("decisionTask")){
          const pending=await employee.findTask(query.get("decisionTask")||"");
          exact=anchor.matterId&&pending?await currentMatterDecisionKey(store,employee.employeeId,base.ownerId,anchor.matterId,pending):undefined;
          check(exact,404,"原问题不在当前事项");
        }
        let result;
        try{result=await readMatterFeed(store,employee.employeeId,base.ownerId,anchor,{
          user:user.id,mine:access.mine,writable:access.writable,alignment:alignmentEnabled(profile),share,grant
        },lane as "outcomes"|"intents"|"timeline"|"intent-records",limit,query.get("before")??undefined,exact,unified);}catch(err){
          if(err instanceof MatterTimelineChanged)throw createError({statusCode:409,statusMessage:"Matter timeline changed; refresh",data:{code:"matter_timeline_changed"}});
          if(err instanceof Error&&/^Invalid (event reference|matter cursor)$/.test(err.message))check(false,400,"Invalid matter cursor");
          throw err;
        }
        if(unified&&result&&"cards" in result){
          const sources=result.cards.flatMap(c=>c.activity?[c.activity]:[]);
          const targets=await matterExecutionTargets(store,auth,user,employee.employeeId,sources);
          const counts=new Map<string,number>();for(const t of targets)counts.set(t.task,(counts.get(t.task)||0)+1);
          for(const c of result.cards)if(c.activity)c.activity={...c.activity,recordCount:counts.get(c.activity.task)||0};
        }
        const updateReceipt=lane==="timeline"&&result&&"cards" in result&&!exact?await workspaceUpdateReceipt(store,employee.employeeId,base.ownerId,{user:user.id,mine:access.mine,writable:access.writable,alignment:alignmentEnabled(profile),share,grant},"intent",result.cards.filter(c=>c.kind!=="activity"&&(c.kind!=="intent"||c.current)).map(c=>({matter:result!.matterId,key:c.key}))):undefined;
        const liveUser=await auth.user(user.id),liveProfile=await employee.profile(),liveAnchor=await employee.findTask(id);
        const liveShare=await getShare(store,liveProfile),live=liveUser&&botAccess(liveProfile,liveShare,liveUser);
        const liveDialog=live?.mine?liveProfile.chatSession:liveShare?.members.find(m=>m.userId===user.id)?.session;
        const liveGrant=lane==="timeline"||lane==="intent-records"?await historyPublicationGrant(store,employee.employeeId,base.ownerId,user.id,liveDialog):undefined;
        const historical=!!result?.matterId.startsWith("old.");
        const archiveItem=historical&&live?.visible&&liveAnchor?await new HistoryCatalog(store,{employee:employee.employeeId,
          owner:liveProfile.ownerId,user:user.id,mine:live.mine,alignment:alignmentEnabled(liveProfile),share:liveShare}).byTask(id):undefined;
        check(result&&live?.visible&&grant===liveGrant&&(lane==="outcomes"||JSON.stringify(liveShare)===JSON.stringify(share))&&!liveUser?.disabled&&live.mine===access.mine&&live.writable===access.writable&&
          liveProfile.ownerId===base.ownerId&&alignmentEnabled(liveProfile)===alignmentEnabled(profile)&&!employee.deleting&&liveAnchor&&
          (historical?archiveItem?.historical&&archiveItem.id===result.matterId&&archiveItem.anchor===id&&!await hasRsiMatterEdge(store,id):
            liveAnchor.matterId===result.matterId&&(await registeredMatter(store,employee.employeeId,base.ownerId,liveAnchor))?.id===result.matterId&&
            (anchor.rsi?.kind==="plan"?live.mine&&user.id===base.ownerId&&(await readRsiMatterGrant(store,employee.employeeId,base.ownerId,liveAnchor))?.matter.id===result.matterId:
              !liveAnchor.rsi&&!await hasRsiMatterEdge(store,id))),404,"事项不可用");
        if(lane==="timeline"&&!exact){
          const ref={matterId:result.matterId,anchorTaskId:id};
          const ordinaryReply=!!(!historical&&live.writable&&await bindMatterReply(store,employee.employeeId,base.ownerId,user.id,liveDialog||"",ref));
          const cadenceBinding=!historical&&live.mine&&live.writable&&anchor.rsi?.kind==="plan"?
            await employee.bindRsiCadence(user.id,liveDialog||"",ref):undefined;
          const stoppedBinding=!historical&&live.mine&&live.writable&&liveProfile.rsiEnabled&&anchor.rsi?.kind==="plan"?
            await bindStoppedRsiRegrant(store,employee.employeeId,base.ownerId,user.id,liveDialog||"",ref):undefined;
          const regrant=!!stoppedBinding&&!(await employee.state({runs:false})).tasks.some(t=>t.rsi?.kind==="plan"&&
            t.rsi.handoff?.purpose==="rsi_regrant"&&t.rsi.handoff.proof===stoppedBinding.proof&&
            !["done","stopped","sealed","failed","cancelled","deleted"].includes(t.status));
          // This is only a composer hint. A stopped-plan renewal is not an
          // ordinary matter reply, and its new human direction is checked
          // again in the request handler and the grant transaction.
          const rsiStatuses=!historical&&live.mine&&user.id===base.ownerId?await readMatterRsiStatuses(store,employee.employeeId,user.id,result.matterId,liveProfile,live.writable):[];
          // Do not return stale owner controls after a concurrent ownership/access change.
          if(rsiStatuses.length){
            const current=await employee.profile(),currentUser=await auth.user(user.id);
            check(current.ownerId===liveProfile.ownerId&&current.chatSession===liveProfile.chatSession&&!currentUser?.disabled&&currentUser?.id===user.id&&currentUser.role===liveUser?.role,404,"事项不可用");
          }
          return {...result,...(rsiStatuses.length&&{rsiStatuses}),canReply:ordinaryReply||regrant||!!cadenceBinding,...(updateReceipt&&{updateReceipt}),...(anchor.rsi?.kind==="plan"&&{replyMode:cadenceBinding?"rsi_cadence":regrant?"rsi_regrant":"rsi_history"})};
        }
        return result;
      }
      // The task anchors a real, scoped matter rather than a user-supplied
      // chain/title guess. Read-only: old unregistered tasks stay independent.
      if (path[2] === "tasks" && path[4] === "matter" && path.length === 5 && method === "GET") {
        setHeader(event,"Cache-Control","no-store");
        check([...query.keys()].every(k=>k==="limit"||k==="before"||k==="view")&&
          (!query.has("view")||(query.getAll("view").length===1&&query.get("view")==="active")),400,"Invalid matter query");
        const activeOnly=query.get("view")==="active";
        const before=query.get("before")||undefined;
        check(before===undefined||/^\d{16}:.{1,128}$/u.test(before),400,"Invalid matter cursor");
        const limit=query.has("limit")?Number(query.get("limit")):30;
        check(Number.isSafeInteger(limit)&&limit>0&&limit<=50,400,"Invalid matter limit");
        const taskId=decodeURIComponent(path[3]||"");
        const anchor=await employee.findTask(taskId);
        check(anchor,404,"任务不存在");
        const page=await matterPage(store,employee.employeeId,base.ownerId,anchor,{limit,before,activeOnly});
        const alignment=alignmentEnabled(profile);
        const tasks=[];
        // At most 50 tasks, batched small concurrent immutable-publication
        // lookups. Never fetch raw execution sessions or inject old evidence.
        const versionFields=["goal","finding","constraints","assumptions","acceptance","counterexample","preview","change","question"];
        const validIntent=(v:any)=>!!v&&Number.isSafeInteger(v.version)&&v.version>0&&Number.isSafeInteger(v.revision)&&v.revision>=0&&
          Number.isFinite(v.at)&&v.at>0&&Number.isFinite(new Date(v.at).getTime())&&
          ["goal","acceptance","counterexample"].every(k=>typeof v[k]==="string"&&v[k].trim());
        for(let i=0;i<page.tasks.length;i+=6){
          const batch=await Promise.all(page.tasks.slice(i,i+6).map(async task=>{
            const view=await displayTask(requirementView(task,alignment));
            const privateDraft=!access.mine&&task.deliveryVersions?.at(-1)?.ownerOnly;
            // Inspect the actual last slot before sharedTask omits invalid records.
            // Only its identity may be matched against the authorized projection.
            const last=alignment&&!privateDraft&&Array.isArray(task.requirementHistory)?task.requirementHistory.at(-1):undefined;
            const versions=Array.isArray(view.requirementHistory)?view.requirementHistory.flatMap((v:any)=>
              validIntent(v)?[{
                version:v.version,revision:v.revision,at:v.at,...Object.fromEntries(versionFields.filter(k=>typeof v[k]==="string").map(k=>[k,v[k]])),
              }]:[]):[];
            const visibleLast=versions.at(-1);
            const currentIntentVersion=last&&validIntent(last)&&last.revision===(task.revision??0)&&visibleLast?.version===last.version&&
              visibleLast.revision===last.revision&&visibleLast.at===last.at?last.version:null;
            const progress=!privateDraft&&Array.isArray(view.progress)?view.progress.at(-1):undefined;
            const published=activeOnly||privateDraft?undefined:await publishedHistory(store,employee.employeeId,task);
            const summary=published&&Array.from(published.text).slice(0,400).join("");
            return {id:task.id,employeeId:employee.employeeId,...(page.record&&{matterId:page.record.id}),
              title:Array.from(String(view.title||view.text||"").replace(/\s+/g," ").trim().slice(0,240)).slice(0,80).join(""),
              status:task.status,createdAt:task.createdAt,finishedAt:task.finishedAt,
              revision:Number.isSafeInteger(view.revision)?Number(view.revision):0,requirementAlignment:alignment,currentIntentVersion,
              // Expose the same quality as the task detail, not raw caveats/approval metadata.
              ...(!privateDraft&&{partial:isPartialDelivery(task)}),
              ...(versions.length&&{requirementHistory:versions}),
              ...(summary&&{summary,summaryVersion:published!.version,summaryTruncated:published!.truncated||Array.from(published!.text).length>400}),
              ...(progress&&typeof progress.text==="string"&&Number.isFinite(progress.at)&&{progress:{text:Array.from(progress.text.slice(0,800)).slice(0,240).join(""),at:progress.at}})};
          }));tasks.push(...batch);
        }
        // A revoked member or rebound/deleted anchor must not receive a stale
        // result. Ordinary permitted viewers can still read their shared view.
        const liveUser=await auth.user(user.id), liveProfile=await employee.profile();
        const liveAccess=liveUser&&botAccess(liveProfile,await getShare(store,liveProfile),liveUser);
        const liveAnchor=await employee.findTask(taskId);
        check(liveUser&&!liveUser.disabled&&liveAccess?.visible&&liveAccess.mine===access.mine&&liveAccess.writable===access.writable&&
          liveProfile.ownerId===base.ownerId&&liveAnchor&&liveAnchor.matterId===anchor.matterId&&!employee.deleting,404,"事项不存在或已变化");
        return {...(activeOnly&&{view:"active"}),registered:!!page.record,matterId:page.record?.id||null,
          ...(page.record&&{title:page.record.title,createdAt:page.record.createdAt}),tasks,hasMore:page.hasMore,nextBefore:page.nextBefore};
      }
      // Aggregate-only observability; never grant access to a worker/raw chat,
      // models, provider credentials, or a different delivery version.
      if (path[2] === "tasks" && path[4] === "performance" && path.length === 5 && method === "GET") {
        setHeader(event,"Cache-Control","no-store");
        const associationDiagnostics=query.size===1&&query.get("associationDiagnostics")==="1";
        const toolDiagnostics=query.size===1&&query.get("toolDiagnostics")==="1";
        check(query.size===0||associationDiagnostics||toolDiagnostics,400,"任务统计只支持当前执行帧");
        const taskId=decodeURIComponent(path[3]||"");
        const authorizedTask=async()=>{
          const currentUser=await auth.user(user.id);
          if(!currentUser||currentUser.disabled||employee.deleting)return;
          const currentProfile=await employee.profile();
          const currentShare=await getShare(store,currentProfile);
          const currentAccess=botAccess(currentProfile,currentShare,currentUser);
          if(!currentAccess.visible)return;
          const currentTask=await employee.findTask(taskId);
          // Legacy group tasks have a separate audience; no implicit
          // authority through a Bot share over their historical sessions.
          if(!currentTask||currentTask.group||currentTask.deliveryVersions?.some(v=>v.ownerOnly&&v.ownerOnly!==currentUser.id))return;
          return {task:currentTask,ownerId:currentProfile.ownerId,
            diagnosticAccess:currentUser.role!=="viewer"&&currentAccess.writable&&taskCreator(currentTask,currentProfile.ownerId)===currentUser.id,
            chatSession:currentAccess.mine?currentProfile.chatSession:currentAccess.writable?currentAccess.member?.session:undefined};
        };
        const initial=await authorizedTask();
        check(initial?.ownerId,404,"任务统计不存在");
        const fence=performanceTaskFence(initial.task,initial.ownerId);
        const authorizeDiagnostic=async()=>{
          const live=await authorizedTask();
          return !!live&&live.diagnosticAccess&&live.ownerId===initial.ownerId&&live.ownerId===user.id&&live.chatSession===initial.chatSession&&
            performanceTaskFence(live.task,live.ownerId)===fence;
        };
        const authorizeAssociationDiagnostics=associationDiagnostics?authorizeDiagnostic:undefined;
        const authorizeToolDiagnostics=toolDiagnostics?authorizeDiagnostic:undefined;
        // Only the exact source sessions actually inspected by the owner
        // contribute to this ephemeral redaction epoch, never unrelated Bots.
        const diagnosticRedactors=new Map<string,string>();
        const redactionDigest=(sid:string)=>createHash("sha256").update(JSON.stringify([...engine.redactors.get(sid)?.values||[]].sort())).digest("hex");
        const sourceRedactor=associationDiagnostics?(sid:string)=>{
          if(!diagnosticRedactors.has(sid))diagnosticRedactors.set(sid,redactionDigest(sid));
          return engine.redactors.get(sid);
        }:undefined;
        const result=await readTaskPerformance(store,employee.employeeId,initial.ownerId,initial.task,{id:user.id,chatSession:initial.chatSession,authorizeAssociationDiagnostics,authorizeToolDiagnostics,sourceRedactor});
        const live=await authorizedTask();
        check(live?.ownerId&&live.chatSession===initial.chatSession&&performanceTaskFence(live.task,live.ownerId)===fence,404,"任务统计已变化");
        if(associationDiagnostics&&result.completionAssociations){
          const finalUser=await auth.user(user.id);
          if(!live.diagnosticAccess||!finalUser||finalUser.disabled||finalUser.role==="viewer"||
              [...diagnosticRedactors].some(([sid,digest])=>redactionDigest(sid)!==digest))
            result.completionAssociations.citationDiagnostics=null;
        }
        if(toolDiagnostics&&result.toolDiagnostics&&!await authorizeDiagnostic().catch(()=>false))result.toolDiagnostics=null;
        return result;
      }
      // 单条任务详情：O(1) 按 ID 读取完整任务（支持周期定时子任务，含 templateTitle），避免深链/导出退化为全量拉取。
      if (path[2] === "tasks" && path.length === 4 && path[3] !== "search" && method === "GET") {
        setHeader(event, "Cache-Control", "no-store");
        const taskId = decodeURIComponent(path[3] || "");
        const stepSummaries = getRequestURL(event).searchParams.get("stepSummaries") === "1";
        const task = await employee.taskDetail(taskId, { stepSummaries });
        check(task, 404, "任务不存在");
        const tags = await botTagCatalog(store, base, share, [taskTag(task, share)]);
        return displayTask(requirementView(task, alignmentEnabled(profile)), undefined, tags);
      }
      // 任务执行权：同一个任务同一时刻只在一个位置跑，交接是唯一改变它的方式。
      if (path[2] === "tasks" && path[4] === "handoff" && method === "POST") {
        check(await employee.manageable(user), 403, "只有热心市民的管理者可以交接执行权");
        const taskId = String(path[3] || "");
        if (a.action === "status") return engine.handoffs.status(employee.employeeId, taskId);
        if (a.action === "to-cloud") {
          if(!engine.browsers.tabPool||process.env.VEGA_RUNTIME_TAB_ADMISSION!=="1")
            return engine.handoffs.toCloud(employee.employeeId,taskId,{source:"manual"});
          const life=tabRequestLifetime(event);
          try {
            return await engine.handoffs.toCloud(employee.employeeId,taskId,{source:"manual",browserRestore:{
              signal:life.signal,authorize:privateHttpBrowserAuthority(who,life.signal,async p=>await employee.manageable(p.user),true),
            }});
          }finally{life.done();}
        }
        if (a.action === "to-local") return engine.handoffs.toLocal(employee.employeeId, taskId, { clientId: a.clientId });
        check(false, 400, "action 是 to-cloud、to-local 或 status");
      }
      // 任务关联浏览器：仅列出/操作属于该任务的浏览器标签页（或在本任务内新建标签页）。
      if (path[2] === "tasks" && path[4] === "chrome" && path.length <= 6) {
        const canBrowser = await employee.manageable(user) || access.browser;
        check(canBrowser, 403, "只有热心市民的管理者或获授权成员可以查看和控制浏览器登录环境");
        const task = await employee.findTask(String(path[3] || ""));
        check(task, 404, "任务不存在");
        const browserCheck = async (p: Principal) => {
          if (await employee.manageable(p.user)) return true;
          const prof = await employee.profile();
          return botAccess(prof, await getShare(store, prof), p.user).browser;
        };
        return await taskChromeRoute(who, employee, task!, path[5], method, a, {
          canOperate: true,
          lifetime:()=>tabRequestLifetime(event),
          canViewLive: browserCheck,
          canControlLive: browserCheck,
        });
      }
      // 专用加密凭据录入：仅热心市民归属用户可将凭据加密存入个人密码本并唤醒等待中的任务（明文绝不写入对话/回答记录）。
      if (path[2] === "tasks" && path[4] === "credential" && path.length === 5 && method === "POST") {
        setHeader(event, "Cache-Control", "no-store");
        check(await canConfigureEmployee(employee, user), 403, "只有热心市民的归属用户可以录入凭据到密码本");
        return await submitTaskCredential({
          engine,
          employee,
          taskId: decodeURIComponent(String(path[3] || "")),
          actor: { id: user.id, username: user.username, role: user.role },
          input: a,
          echoChatReply: true,
        });
      }
      if (path[2] === "handoff" && path.length === 3 && method === "POST") {
        check(await employee.manageable(user), 403, "只有热心市民的管理者可以配置接力");
        return await engine.handoffs.configure(employee.employeeId, a);
      }
      if (path[2] === "delete" && path.length === 3 && method === "POST") {
        check(await employee.manageable(user), 403, "只有管理者可以删除这位热心市民");
        check(getRequestURL(event).searchParams.get("confirmed") === "true" || a.confirmed === true, 400, "请确认删除这位热心市民，以及相关任务、会话和浏览器登录数据");
        check(!employee.busy.size && !(profile.chatSession && engine.active.has(profile.chatSession)), 409, "请先停止这位热心市民的任务和当前对话，再删除");
        await engine.removeEmployee(employee.employeeId, async () => {
          // Shared owner browser stays; only drop a live keyed by this employee if any legacy entry exists.
          const live = app().employeeLives.get(employee.employeeId);
          if (live) { await live.close(); app().employeeLives.delete(employee.employeeId); }
        });
        if (profile.ownerId) engine.emit({ type: "bot_policy_changed", targetUser: profile.ownerId });
        return { ok: true };
      }
      if (path[2] === "reset" && path.length === 3 && method === "POST") {
        check(await employee.manageable(user), 403, "只有管理者可以重置这位热心市民");
        check(getRequestURL(event).searchParams.get("confirmed") === "true", 400, "请确认清空这位热心市民的全部会话和任务");
        return await engine.resetEmployee(employee.employeeId);
      }
      if (path[2] === "chat" && path[3] === "clear" && method === "POST") {
        check(await employee.manageable(user), 403, "只有热心市民的管理者可以清空聊天记录");
        check(getRequestURL(event).searchParams.get("confirmed") === "true", 400, "请确认清空这位热心市民的聊天记录");
        check(!(profile.chatSession && engine.active.has(profile.chatSession)), 409, "对话仍在进行，请先停止后再清空聊天记录");
        return await engine.clearEmployeeChat(employee.employeeId);
      }
      if (path[2] === "chat" && method === "GET") {
        const query = getRequestURL(event).searchParams;
        const hasTopicTaskId = query.has("topicTaskId");
        const rawTopicTaskId = hasTopicTaskId ? (query.get("topicTaskId")?.trim() || "") : "";
        const session = await botDialog(employee, user);
        // A visible client can detect a missed notification without downloading
        // messages, task versions, files, weather, or scanning a long topic.
        if (query.get("tail") === "1") {
          setHeader(event, "Cache-Control", "no-store");
          const [lastSeq, updates] = await Promise.all([
            store.lastSeq(session.id), store.updatedMessageSeqs(session.id, Number.MAX_SAFE_INTEGER),
          ]);
          return { session: { id: session.id }, lastSeq, updateRev: updates.rev, running: engine.active.has(session.id) };
        }
        const scoped = hasTopicTaskId ? await employee.topicMessages(rawTopicTaskId, session.id) : undefined;
        const fullExport = !hasTopicTaskId && !query.has("limit") && !query.has("before") && !query.has("after");
        const [history, moodWeather] = await Promise.all([
          chatHistory(store, session.id, query, scoped),
          employeeMoodWeather(store, employee.employeeId, profile.ownerId, user.id).catch(() => undefined),
        ]);
        const referencedTaskIds = [
          ...new Set([
            ...(rawTopicTaskId ? [rawTopicTaskId] : []),
            ...(history.messages || []).flatMap((m: any) => [
              ...(Array.isArray(m.tasks) ? m.tasks.map((t: any) => t?.id) : []),
              ...(Array.isArray(m.taskRefs) ? m.taskRefs.map((r: any) => r?.id) : []),
              m.quote?.taskId,
              m.topicTaskId,
            ]),
          ].filter((id: unknown): id is string => typeof id === "string" && !!id)),
        ];
        const { taskStatus, taskMeta } = referencedTaskIds.length
          ? await employee.taskInfoMap(referencedTaskIds, access.mine)
          : { taskStatus: {}, taskMeta: {} };
        const isAdmin = access.mine && user.role === "admin";
        let rawMessages = fullExport ? history.messages : (await chatVersionIndex(store, session.id, history.messages, scoped)).map(slimMessage);
        if(access.mine&&rawMessages.some(m=>m.rsiNaturalChoice)){
          const decisions=await store.objectsByIds<RsiNaturalStoredDecision>(RSI_NATURAL_DECISION,rawMessages.flatMap(m=>m.rsiNaturalChoice?[m.rsiNaturalChoice.id]:[]));
          rawMessages=rawMessages.map(m=>{const choice=m.rsiNaturalChoice,d=choice&&decisions.get(choice.id);
            return choice&&(!d||d.owner!==user.id||d.dialog!==session.id||d.expires<Date.now()||d.selected)?{...m,rsiNaturalChoice:{...choice,resolved:true}}:m;});
        }
        const messages = isAdmin
          ? rawMessages
          : rawMessages.map((m) => redactMessageForViewer(m, false, { ownerId: profile.ownerId, viewerId: user.id }));
        const outSession = fullExport ? session : slimSession(session);
        return {
          taskTag: await currentTag(store, base),
          session: !access.mine ? { id: session.id, title: session.title, employeeId: base.id } : isAdmin ? outSession : redactSessionForViewer(outSession, false, user.id),
          ...history,
          messages,
          taskStatus,
          taskMeta,
          running: engine.active.has(session.id),
          ...(moodWeather ? { moodWeather } : {}),
        };
      }
      if (path[2] === "messages" && method === "POST") {
        check(a.clientMessageId === undefined || (typeof a.clientMessageId === "string" && /^[a-zA-Z0-9_-]{16,80}$/.test(a.clientMessageId)), 400, "Invalid message ID");
        let topicTaskId: string | undefined;
        if (a.topicTaskId !== undefined && a.topicTaskId !== null && a.topicTaskId !== "") {
          check(typeof a.topicTaskId === "string" && a.topicTaskId.trim().length >= 1 && a.topicTaskId.trim().length <= 128, 400, "Invalid topicTaskId");
          const trimmedTopic = a.topicTaskId.trim();
          const topicTask = await employee.findTask(trimmedTopic);
          // A client may still be showing the topic just removed in another tab.
          if (!topicTask) check(!!newCommand(a.text) || !!independentIntent(typeof a.text === "string" ? a.text : ""), 404, "任务话题不存在");
          topicTaskId = topicTask?.id;
        }
        const session = await botDialog(employee, user);
        let matterReply:MatterReplyBinding|undefined;
        if(a.matterReply!==undefined){
          const ref=a.matterReply,typedRsi=typeof a.text==="string"&&access.mine&&(!!rsiScopeTurn(a.text)||rsiTurnDecision(a.text).kind!=="ordinary");
          check(access.writable&&ref&&typeof ref==="object"&&!Array.isArray(ref)&&Object.keys(ref).length===2&&Object.hasOwn(ref,"matterId")&&Object.hasOwn(ref,"anchorTaskId")&&
            typeof a.text==="string"&&!!a.text.trim()&&!newCommand(a.text)&&(!independentIntent(a.text)||typedRsi)&&a.quoteSeq===undefined&&!a.topicTaskId&&!a.taskRefs?.length,
            400,"事项回复必须唯一指向当前事项；不能混合其他引用或独立事项。");
          // An exact client retry of the original ordinary matter direction
          // retains its original ordinary binding after it created a grant.
          // Incoming content/proof still goes through the existing hash fence.
          const previous=a.clientMessageId?await store.clientMessage(session.id,user.id,a.clientMessageId):undefined;
          const ordinaryReplay=previous?.matterReply&&!previous.matterReply.purpose&&previous.matterReply.matterId===ref.matterId&&
            previous.matterReply.anchorTaskId===ref.anchorTaskId&&previous.text===a.text;
          const naturalReplay=previous?.matterReply?.purpose==="rsi_control"&&previous.matterReply.matterId===ref.matterId&&
            previous.matterReply.anchorTaskId===ref.anchorTaskId&&previous.text===a.text;
          if(naturalReplay)matterReply=previous!.matterReply;
          if(!matterReply&&!ordinaryReplay&&access.mine&&!a.files?.length&&!a.images?.length&&(!!rsiScopeTurn(a.text)||rsiTurnDecision(a.text).kind!=="ordinary"))
            matterReply=await employee.bindRsiNaturalControl(user.id,session.id,ref,a.text.trim());
          if(independentIntent(a.text))check(matterReply?.purpose==="rsi_control",400,"事项回复不能混合其他独立事项。");
          if(!matterReply&&!ordinaryReplay&&access.mine&&!a.files?.length&&!a.images?.length)
            matterReply=await employee.bindRsiCadence(user.id,session.id,ref,a.text.trim());
          matterReply ||= await bindMatterReply(store,employee.employeeId,base.ownerId,user.id,session.id,ref);
          if(!matterReply&&access.mine&&profile.rsiEnabled&&!a.files?.length&&!a.images?.length)
            matterReply=await bindStoppedRsiRegrant(store,employee.employeeId,base.ownerId,user.id,session.id,ref,a.text.trim());
          check(matterReply,409,"事项已变化或当前无权回复，请刷新事项。");
          a={...a,taskRefs:[{id:matterReply.anchorTaskId}]};
        }
        const tag = matterReply?undefined:await tagCommand(employee, session, user, { ...a, topicTaskId });
        if (tag) {
          engine.emit({ type: "message_end", session: session.id, data: await store.message(session.id, tag.seq!) });
          // Invalidate current BOT viewers without exposing the owner DM.
          if (tag.changed) engine.emit({ type: "employee_changed", data: { employeeId: base.id } });
          return tag;
        }
        // /new [text]: run as a new independent task while keeping the conversation context.
        const command = newCommand(a.text);
        let newTask = false;
        if (command) {
          check(!employee.deleting && !employee.resetting, 409, "正在删除或重置这位热心市民，请稍候");
          const alone = !command.rest && !a.images?.length && !a.files?.length;
          if (alone) {
            check(!engine.active.has(session.id), 409, "对话仍在进行，请先停止后再标记新任务");
            if (a.clientMessageId && await store.clientMessage(session.id, user.id, a.clientMessageId)) return { id: session.id, newTask: true };
            await engine.markNewTask(session.id, {
              actorId: user.id,
              clientMessageId: a.clientMessageId,
              ...(topicTaskId ? { topicTaskId } : {}),
            });
            return { id: session.id, newTask: true };
          }
          newTask = true;
          a = { ...a, text: command.rest };
        } else {
          const last = (await store.messagePage(session.id, { limit: 10 })).messages
            .filter((m) => m.tagCommand === undefined && !m.delivery && !m.progress && !m.stepOutput && (topicTaskId ? m.topicTaskId === topicTaskId : !m.topicTaskId))
            .at(-1);
          if (!matterReply&&last?.notice && last?.newTask && (!last.actorId || last.actorId === user.id)) newTask = true;
        }
        let taskRefs: ChatTaskRef[] | undefined, taskRefUnavailable=false;
        if (Array.isArray(a.taskRefs) && a.taskRefs.length) {
          const refIds = a.taskRefs
            .map((item) => (typeof item === "string" ? item : typeof item?.id === "string" ? item.id : ""))
            .filter(Boolean);
          const foundTasks = await store.employeeTasksByIds(refIds);
          taskRefUnavailable=refIds.some((id:string)=>foundTasks.get(id)?.employee!==employee.employeeId);
          const seen = new Set<string>();
          const hydrated: ChatTaskRef[] = [];
          for (const item of a.taskRefs) {
            const refId = typeof item === "string" ? item : typeof item?.id === "string" ? item.id : "";
            if (!refId || seen.has(refId)) continue;
            const found = foundTasks.get(refId);
            if (!found || found.employee !== employee.employeeId) continue;
            const task = found.task;
            seen.add(refId);
            const intent = item?.intent && ["follow_up", "retry", "fork"].includes(item.intent) ? item.intent : undefined;
            hydrated.push({
              id: task.id,
              title: task.title || String(task.text || "").replace(/\s+/g, " ").trim().slice(0, 80),
              status: task.status,
              ...(task.chainId ? { chainId: task.chainId } : {}),
              ...(typeof task.chainSeq === "number" ? { chainSeq: task.chainSeq } : {}),
              employeeId: employee.employeeId,
              ...(intent ? { intent } : {}),
              ...(task.scheduleTemplateId ? { scheduleTemplateId: task.scheduleTemplateId } : {}),
              ...(typeof task.runSeq === "number" ? { runSeq: task.runSeq } : {}),
              ...(task.silent === true ? { silent: true } : {}),
              ...(task.schedule?.repeat && !task.scheduleTemplateId ? { isScheduleTemplate: true } : {}),
            });
            if (hydrated.length >= 5) break;
          }
          if (hydrated.length) taskRefs = hydrated;
        }
        check(!employee.deleting && !employee.resetting, 409, "正在删除或重置这位热心市民，请稍候");
        const sleeping = Boolean((await employee.profile()).sleeping);
        if (!sleeping) await engine.tokenBudget.assertCanInvoke();
        const message = {
          ...await inputMessage(a, store, session.id, user.id), actorId: user.id, webControl: true, taskTag: await currentTag(store, base),
          ...(newTask ? { newTask: true } : {}),
          ...(topicTaskId ? { topicTaskId } : {}),
          ...(taskRefs ? { taskRefs } : {}), ...(taskRefUnavailable && {taskRefUnavailable:true as const}),
          ...(matterReply&&{matterReply}),
          clientMessageId: a.clientMessageId,
          clientMessageHash: a.clientMessageId ? createHash("sha256").update(JSON.stringify([a.text || "", a.images || [], a.files || [], a.quoteSeq ?? null, taskRefs?.map((r) => [r.id, r.intent || ""]) || [], topicTaskId ?? null,...(matterReply?[matterReply]:[])])).digest("hex") : undefined,
        };
        await store.markRead(user.id, session.id);
        await engine.submitChat(session.id, message);
        return { id: session.id, ...(sleeping ? { sleeping: true } : {}) };
      }
      if (path[2] === "cancel" && method === "POST") {
        if (profile.chatSession) engine.cancel(profile.chatSession);
        return { ok: true };
      }
      if (path[2] === "chrome") {
        const canBrowser = await employee.manageable(user) || access.browser;
        check(canBrowser, 403, "只有热心市民的管理者或获授权成员可以查看和控制浏览器登录环境");
        const profileKey = engine.browserProfileKey(profile.ownerId);
        if (method === "POST" && a.operation === "close") {
          check(!employee.busy.size, 409, "Stop browser tasks first");
          const live = app().employeeLives.get(profileKey);
          if (live) { await live.close(); app().employeeLives.delete(profileKey); }
          await engine.browsers.stop(profileKey);
          return { ok: true };
        }
        const browserAllowed=async(principal:Principal)=>{
          if(employee.deleting||employee.resetting)return false;
          const live=await employee.profile();
          return live.ownerId===profile.ownerId && ((await employee.manageable(principal.user)) ||
            botAccess(live,await getShare(store,live),principal.user).browser);
        };
        if(path[3]==="tool" && method==="POST" && isManagedHumanCreate(a) && engine.browsers.tabPool && process.env.VEGA_RUNTIME_TAB_ADMISSION==="1"){
          return await managedHumanOpen(event,who,profileKey,"employee:"+employee.employeeId,"employee-view:"+user.id,
            ()=>profile.cwd,a,browserAllowed);
        }
        const browser = await privateBrowserHttpGet(event,who,profileKey,browserAllowed,method==="POST");
        check(!employee.deleting, 409, "正在删除这位热心市民，请稍候");
        if (path[3] === "tabs" && method === "GET") return await browserTabs(browser);
        if (path[3] === "live" && method === "POST") {
          const browserCheck = async (p: Principal) => {
            if (await employee.manageable(p.user)) return true;
            const prof = await employee.profile();
            return botAccess(prof, await getShare(store, prof), p.user).browser;
          };
          return await (await employeeLive(employee.employeeId)).ticket(who, a.tabTag, {
            canUse: browserCheck,
            canControl: browserCheck,
          });
        }
        if (path[3] === "screenshot" && method === "POST") return await browserScreenshot(browser, "employee-view:" + user.id, a.tabTag);
        if (path[3] === "control" && method === "POST") return await browserControl(browser, "employee-view:" + user.id, a);
        if (path[3] === "tool" && method === "POST") return await browser.execute("employee-view:" + user.id, profile.cwd, a);
        if (path.length === 3) return browser.bridge.status();
        check(false, 404, "Browser route not found");
      }
      if (path[2] === "vega-control" && path.length === 3 && method === "POST") {
        check(access.writable && a.session === profile.chatSession, 403, "没有当前对话的设置权限");
        return await decideVegaControl(engine, employee.employeeId, user.id, a);
      }
      if (path[2] === "control" && method === "POST") {
        if (Object.hasOwn(a, "rsiEnabled") || Object.hasOwn(a, "useNewScheduler") || Object.hasOwn(a, "experimentalAlignment") || Object.hasOwn(a, "experimentalProgressiveQuery") || Object.hasOwn(a, "experimentalCausalChain") || Object.hasOwn(a, "deliveryReviewEnabled") || Object.hasOwn(a, "deliveryReviewMode"))
          check(a.action === "settings", 403, "仅保存 BOT 设置时允许提交这些字段");
        if (["experimentalCausalChain", "deliveryReviewEnabled", "deliveryReviewMode"].some(key => Object.hasOwn(a, key))) {
          check(access.mine && user.role !== "viewer", 403, "只有 BOT 归属者可以修改设置");
          check(false, 410, "独立交付复核设置已退役，请刷新页面");
        }
        if (a.action === "settings") check(access.settings || access.principles, 403, "只有热心市民的管理者可以修改设置");
        if (a.action === "fire") check(false, 400, "职责配置已移除");
        if (["resume", "redispatch", "annotate"].includes(String(a.action || "")) && !isReportSave(a)) {
          await engine.tokenBudget.assertCanInvoke();
        }
        // Only accept the original answer/approve wire shapes; this surface is not
        // a generic task command. Repeat audience, grant, edge and prompt checks in
        // the same task writer as the mutation (including the second concurrent click).
        if(Object.hasOwn(a,"matterDecision")){
          const d=a.matterDecision;
          check(access.writable,403,"事项只读");
          check(d&&typeof d.matter==="string"&&typeof d.anchor==="string"&&typeof d.event==="string"&&/^(?:\d{16}:\d{16}|q\.[a-f0-9]{64})$/.test(d.event)&&
            typeof d.binding==="string"&&/^[a-f0-9]{64}$/.test(d.binding)&&typeof a.id==="string"&&
            (a.action==="answer"&&typeof a.text==="string"&&typeof a.expectedPrompt==="string"||a.action==="approve"&&typeof a.approved==="boolean")&&
            Object.keys(a).every(k=>["matterDecision","id","action",...(a.action==="answer"?["text","expectedPrompt","assistChoice"]:["approved"])].includes(k)),400,"无效事项决定");
          const guard=async(task:Task)=>{
            const p=await employee.profile(),u=await auth.user(user.id),sh=await getShare(store,p),accessNow=u&&botAccess(p,sh,u);
            const anchor=await employee.findTask(d.anchor);
            const projected=d.event.startsWith("q.");
            check(u&&!u.disabled&&accessNow?.visible&&accessNow.writable&&p.ownerId===base.ownerId&&!employee.deleting&&
              task.id===a.id&&anchor&&(projected||task.matterId===d.matter&&anchor.matterId===d.matter),409,"原问题或权限已变化，请刷新事项");
            const view={user:u.id,mine:accessNow.mine,writable:accessNow.writable,alignment:false,share:sh};
            let card,matterId;
            if(projected){
              const dialog=accessNow.mine?p.chatSession:sh?.members.find(m=>m.userId===u.id)?.session;
              const grant=dialog&&await historyPublicationGrant(store,employee.employeeId,p.ownerId,u.id,dialog);
              const epoch=accessNow.mine?undefined:await store.object<string>("bot-history-grant",p.id+":"+u.id);
              const attention=personalAttentionScope(p.id,p.ownerId,u.id,accessNow.mine,u.role,accessNow.writable,epoch,accessNow.member?.access);
              const source=dialog&&grant?await readMatterConversationDecisions(store,employee.employeeId,p.ownerId,anchor,[task.id],{...view,dialog,grant,attention}):undefined;
              matterId=source?.matterId;
              card=source?.cards.find(c=>c.current&&c.kind==="decision"&&c.key===d.event);
            }else{
              const feed=await readMatterFeed(store,employee.employeeId,p.ownerId,anchor,view,"timeline",1,undefined,d.event);
              matterId=feed?.matterId;card=feed&&"card" in feed?feed.card:undefined;
            }
            const action=card&&"decision" in card?card.decision:undefined;
            check(matterId===d.matter&&card&&"task" in card&&card.task===task.id&&action&&action.binding===d.binding&&
              (action.mode==="answer"?a.action==="answer"&&task.status==="waiting":a.action==="approve"&&task.status==="approval"),409,"原问题或权限已变化，请刷新事项");
            if(a.action==="answer"&&task.waitingAssist?.allowCustom===false&&!a.assistChoice)
              check(task.waitingAssist.quickActions?.some(x=>x.reply===a.text),400,"请选择原问题中的选项");
          };
          return await employee.control(a,undefined,true,undefined,{source:"ui_control",actorId:user.id,actorName:user.username,authorizeMatterDecision:guard});
        }
        return await employee.control(a, undefined, true, undefined, {
          source: "ui_control", actorId: user.id, actorName: user.username,
          ...(a.action==="annotate"&&a.review?.expectedStepSource!==undefined&&{
            authorizeArtifactStep:async(task,index,source)=>{await authorizeStepAnnotation(task,source,true,index);},
          }),
        });
      }
      if (path[2] === "transcript" && method === "POST") return await employee.transcript(a.threadId);
      if (path.length === 2 && method === "GET") {
        const query = getRequestURL(event).searchParams;
        const includeAllTasks = query.get("includeAllTasks") === "1";
        const includeScheduleRuns = query.get("includeScheduleRuns") === "1";
        let state: Awaited<ReturnType<Employee["state"]>>;
        let totalFinishedTasks = 0;
        let hasMoreFinishedTasks = false;
        if (includeAllTasks) {
          state = await employee.state({ runs: query.get("runs") === "1" });
          if (!includeScheduleRuns) {
            state = {
              ...state,
              tasks: state.tasks.filter((task) => !(task.scheduleTemplateId && ended(task.status))),
            };
          }
          totalFinishedTasks = state.tasks.filter((task) => ended(task.status)).length;
        } else {
          const rawLimit = query.get("finishedLimit");
          const parsedLimit = rawLimit !== null ? Number(rawLimit) : 50;
          const finishedLimit = Number.isFinite(parsedLimit) ? Math.max(0, Math.min(500, Math.floor(parsedLimit))) : 50;
          const page = await employee.statePage({
            runs: query.get("runs") === "1",
            finishedLimit,
            excludeScheduleChildren: !includeScheduleRuns,
          });
          state = page.state;
          totalFinishedTasks = page.totalFinishedTasks;
          hasMoreFinishedTasks = page.hasMoreFinishedTasks;
        }
        const canManage = user.role !== "viewer" && state.ownerId === user.id;
        const canConfigure = !!user.id && canManage;
        const { enabled, workStart, workEnd, useNewScheduler, rsiEnabled, experimentalAlignment, experimentalProgressiveQuery, experimentalCausalChain, deliveryReviewEnabled, deliveryReviewMode, ...visible } = state;
        const project = await interimDisplay(store, visible.tasks);
        const scoped = visible.tasks.map(task => requirementView(project(task, employee.employeeId), alignmentEnabled(state), query.get("stepSummaries") === "1"));
        const tasks = (query.get("stepSummaries") === "1" ? scoped.map(query.get("chatSummaries") === "1" ? chatTaskSummary : withoutStepOutputs) : scoped).map(sanitizeTaskForDisplay);
        const names = new Map((await auth.users()).map(u => [u.id, u.username]));
        const tags = await botTagCatalog(store, base, share, tasks.map(t => taskTag(t as Task, share)));
        const displayRows:Awaited<ReturnType<typeof displayTask>>[]=[];
        for(let i=0;i<tasks.length;i+=8)displayRows.push(...await Promise.all(tasks.slice(i,i+8).map(t=>displayTask(t as Task,names,tags))));
        return {
          ...(access.mine ? visible : {
            id: base.id, name: base.name, avatar: base.avatar, ownerId: base.ownerId, chatSession: profile.chatSession,
            ...((access.settings || access.principles) && { instruction: base.instruction }),
            ...(access.principles && { instructionItems: base.instructionItems }),
            ...(access.settings && { idleMinutes: base.idleMinutes, takeoverSeconds: base.takeoverSeconds }),
          }),
          mine: access.mine,
          readOnly: access.readOnly,
          canEditSettings: access.settings,
          canEditPrinciples: access.principles,
          canEditSkills: access.skills,
          canEditMcp: access.mcp,
          canAccessBrowser: access.browser,
          hasHistory: !!share?.sources.length && !access.readOnly,
          taskTag: await currentTag(store, base),
          ...(access.readOnly && { alerts: await botAlerts(store, base.id, user.id) }),
          // Read-only capability for older clients that still gate continuous chat on this field.
          ...(access.writable && { useNewScheduler: true }),
          ...(canManage && { rsiEnabled: rsiEnabled === true, experimentalAlignment: alignmentEnabled(state) }),
          sleeping: Boolean(state.sleeping),
          ...(state.sleepSchedule ? { sleepSchedule: state.sleepSchedule } : {}),
          ...(state.sleepSource ? { sleepSource: state.sleepSource } : {}),
          ...(state.sleepWakeUntil ? { sleepWakeUntil: state.sleepWakeUntil } : {}),
          tasks: displayRows,
          totalFinishedTasks,
          hasMoreFinishedTasks,
          canManage,
          canConfigure,
          executionClients: canManage ? engine.localAgents.list(state.ownerId || user.id) : [],
          busy: [...employee.busy.keys()],
          chatRunning: !!profile.chatSession && engine.active.has(profile.chatSession),
        };
      }
      if (path.length === 2 && method === "POST") {
        if (!access.writable) check(a.action === "list" || a.action === "memory_search" || (a.action === "add" && a.kind === "todo"), 403, "只有热心市民的管理者可以修改记忆和凭据");
        // Same owner-only rule as the vault page: managing an employee does not open its vault.
        if (typeof a.action === "string" && a.action.startsWith("vault_")) check(await canConfigureEmployee(employee, user), 403, "只有创建者可以使用适用于这位热心市民的密码本条目");
        if (a.action === "memory_audit") check(await canConfigureEmployee(employee, user), 403, "只有创建者可以触发记忆审计");
        const result = await employee.execute("", a, undefined, undefined, [], undefined, { origin: "ui", actorId: user.id, actorName: user.username, auditSource: "ui_control", taskTag: await currentTag(store, base) });
        return result.secret ? JSON.parse(result.secret) : result.value;
      }
      check(false, 404, "Employee route not found");
    }
    if (principlesRoute) {
      setHeader(event, "Cache-Control", "no-store");
      const owner=user.id, sub=path[2], query=getRequestURL(event).searchParams;
      if (method==="GET" && sub==="team" && path.length===3) return await listPublishedPrinciples(store,owner,Number(query.get("offset")||"0"));
      if (method==="GET" && sub==="team" && path.length===4) return await readPublishedPrinciples(store,owner,path[3]!);
      if (method==="GET" && sub==="history" && path.length===4) return await ruleHistory(store,owner,path[3]!,Number(query.get("before")||Number.MAX_SAFE_INTEGER));
      if (method==="POST" && path.length===3 && (sub==="publish" || sub==="withdraw"))
        return await publishPrinciples(store,owner,a.expectedRevision,a.expectedRelease,a.expectedPublicationGeneration,sub==="withdraw");
      const metadata=async(doc:Awaited<ReturnType<typeof workPrincipleDocument>>)=>({
        items:doc.items,workPrinciples:doc.workPrinciples,revision:revisionOf(doc),versions:versionHeads(doc),
        publication:await publishedStatus(store,owner)
      });
      if (method==="GET" && path.length===2) return await metadata(await workPrincipleDocument(store,owner));
      check(method==="POST" && (path.length===2 || (path.length===3 && (sub==="select" || sub==="import"))),404,"工作原则操作不存在");
      return await store.transaction(async()=>{
        const previous=await workPrincipleDocument(store,owner);
        let doc:typeof previous, imported:number|undefined;
        if (sub==="select") doc=await selectRuleVersion(store,owner,a.id,a.number,a.expectedRevision);
        else if (sub==="import") {
          const r=await importPublishedPrinciples(store,owner,a.releaseId,a.expectedRevision); doc=r.doc; imported=r.added;
        } else if ("items" in a) doc=await savePrincipleItems(store,owner,a.items,a.expectedItems,a.expectedRevision);
        else { await setWorkPrinciples(store,owner,a.workPrinciples); doc=await workPrincipleDocument(store,owner); }
        if (previous.workPrinciples!==doc.workPrinciples) store.afterCommit(()=>engine.memoryAuditor.scheduleOwnerAudit(owner,{principlesChanged:true}));
        return {...await metadata(doc),...(imported!==undefined && {imported})};
      });
    }
    if (path[0] === "me" && path[1] === "workspace") {
      setHeader(event, "Cache-Control", "no-store");
      const query = getRequestURL(event).searchParams;
      const sub = path[2] || "list";
      const asciiFallback = (name: string) => name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "file";
      if (sub === "previews") {
        if (path.length === 5 && path[4] === "zip" && method === "GET") {
          const archive = await zipUserPreview(store, user.id, decodeURIComponent(path[3]));
          setHeader(event, "X-Content-Type-Options", "nosniff");
          setHeader(event, "Content-Type", "application/zip");
          setHeader(
            event,
            "Content-Disposition",
            `attachment; filename="${asciiFallback(archive.name)}"; filename*=UTF-8''${encodeURIComponent(archive.name)}`,
          );
          return send(event, archive.data);
        }
        if (path.length === 5 && path[4] === "delete" && method === "POST") {
          check(user.role !== "viewer", 403, "只读账号不能删除网页预览");
          return await deleteUserPreview(store, user.id, decodeURIComponent(path[3]));
        }
        if (path.length === 3 && method === "GET") {
          const userPreviews = (await store.objects<PreviewRecord>("preview")).filter((row) => row.ownerId === user.id);
          if (!userPreviews.length) {
            return { previews: [], groups: [], totalBytes: 0, totalCount: 0, groupCount: 0 };
          }
          const neededEmployeeIds = new Set(userPreviews.map((row) => row.employeeId).filter(Boolean));
          const employeeNames = new Map<string, string>();
          const taskTitles = new Map<string, string>();
          const taskGroupKeys = new Map<string, string>();
          await Promise.all(
            (await engine.employee.all())
              .filter((emp) => neededEmployeeIds.has(emp.employeeId))
              .map(async (emp) => {
                const p = await emp.profile().catch(() => undefined);
                if (!p || p.ownerId !== user.id) return;
                employeeNames.set(p.id, p.name);
                const s = await emp.state({ runs: false });
                const byId = new Map(s.tasks.map((task) => [task.id, task]));
                const rootOf = (taskId: string) => {
                  const seen = new Set<string>([taskId]);
                  let cur = byId.get(taskId);
                  while (cur?.parentId && !seen.has(cur.parentId)) {
                    seen.add(cur.parentId);
                    const parent = byId.get(cur.parentId);
                    if (!parent) break;
                    cur = parent;
                  }
                  return cur?.id || taskId;
                };
                for (const task of s.tasks) {
                  const label = String(task.title || task.text || "").replace(/\s+/g, " ").trim();
                  if (label) taskTitles.set(task.id, label.length > 60 ? label.slice(0, 60) + "…" : label);
                  const groupKey = task.chainId
                    ? `${p.id}:chain:${task.chainId}`
                    : task.workspaceId
                      ? `${p.id}:ws:${task.workspaceId}`
                      : `${p.id}:task:${rootOf(task.id)}`;
                  taskGroupKeys.set(`${p.id}:${task.id}`, groupKey);
                }
              }),
          );
          return await listUserPreviews(store, user.id, { employeeNames, taskTitles, taskGroupKeys });
        }
        check(false, 404, "Preview route not found");
      }
      if ((sub === "list" || path.length === 2) && method === "GET") {
        const rawListPath = query.get("path") || "";
        let chainsEmpId = "";
        try {
          const norm = normalizeRelPath(rawListPath);
          const match = /^bots\/([^/]+)\/chains(?:\/|$)/.exec(norm);
          if (match) chainsEmpId = match[1]!;
        } catch {}
        const ownedEmployees = (await Promise.all(
          (await engine.employee.all()).map(async (emp) => {
            const p = await emp.profile().catch(() => undefined);
            if (!p || p.ownerId !== user.id) return null;
            // Only load tasks for the specific employee when browsing its `chains` directory.
            const tasks = chainsEmpId && p.id === chainsEmpId
              ? (await emp.state({ runs: false })).tasks.map((t) => ({ id: t.id, title: t.title, text: t.text, workspaceId: t.workspaceId, ...(t.scheduleTemplateId ? { scheduleTemplateId: t.scheduleTemplateId } : {}) }))
              : undefined;
            return { id: p.id, name: p.name, cwd: p.cwd, ...(tasks ? { tasks } : {}) };
          }),
        )).filter((item): item is NonNullable<typeof item> => !!item);
        const ctx = await resolveWorkspace(user, { employees: ownedEmployees });
        return await listWorkspaceDir(ctx, rawListPath, { showHidden: query.get("showHidden") === "1" });
      }
      // File operations (content/download/upload/rename/move/delete/zip/search/mkdir/file) never scan employees or tasks.
      const ctx = await resolveWorkspace(user);
      if (sub === "search" && method === "GET") {
        return await searchWorkspace(ctx, query.get("q") || "", query.get("path") || "", { showHidden: query.get("showHidden") === "1" });
      }
      if (sub === "content" && method === "GET") {
        return await readWorkspaceText(ctx, query.get("path") || "");
      }
      if (sub === "content" && method === "POST") {
        return await saveWorkspaceText(ctx, a.path, a.content);
      }
      if (sub === "download" && method === "GET") {
        const downloaded = await resolveWorkspaceDownload(ctx, query.get("path") || "", query.get("inline") === "1");
        setHeader(event, "X-Content-Type-Options", "nosniff");
        setHeader(event, "Content-Type", downloaded.mime);
        setHeader(event, "Accept-Ranges", "bytes");
        setHeader(
          event,
          "Content-Disposition",
          `${downloaded.inline ? "inline" : "attachment"}; filename="${asciiFallback(downloaded.name)}"; filename*=UTF-8''${encodeURIComponent(downloaded.name)}`,
        );
        const source: FileStreamSource = downloaded.isolated
          ? { kind: "cloud", cloud: cloudFor({ ownerId: downloaded.ownerId || user.id })!, path: downloaded.abs, size: downloaded.size }
          : { kind: "local", path: downloaded.abs, size: downloaded.size };
        return sendStreamSource(event, source, { allowRange: true, rangeHeader: String(getRequestHeaders(event).range || "") });
      }
      if (sub === "zip" && method === "POST") {
        const archive = await createWorkspaceZip(ctx, a.paths);
        setHeader(event, "X-Content-Type-Options", "nosniff");
        setHeader(event, "Content-Type", "application/zip");
        setHeader(
          event,
          "Content-Disposition",
          `attachment; filename="${asciiFallback(archive.name)}"; filename*=UTF-8''${encodeURIComponent(archive.name)}`,
        );
        return send(event, archive.data);
      }
      if (sub === "mkdir" && method === "POST") {
        return await createWorkspaceFolder(ctx, a.path, a.name);
      }
      if (sub === "file" && method === "POST") {
        return await createWorkspaceFile(ctx, a.path, a.name, a.content, a.overwrite === true);
      }
      if (sub === "upload" && method === "POST") {
        const conflict = a.conflict === "overwrite" || a.conflict === "error" ? a.conflict : "rename";
        return await uploadWorkspaceFiles(ctx, a.dir, a.files, { conflict });
      }
      if (sub === "rename" && method === "POST") {
        return await renameWorkspaceEntry(ctx, a.path, a.newName);
      }
      if (sub === "move" && method === "POST") {
        return await moveOrCopyWorkspaceEntries(ctx, a.paths, a.destDir, { copy: a.copy === true, overwrite: a.overwrite === true });
      }
      if (sub === "delete" && method === "POST") {
        return await deleteWorkspaceEntries(ctx, a.paths);
      }
      check(false, 404, "Workspace route not found");
    }
    if (path[0] === "me" && path[1] === "config" && path.length === 2) {
      check(user.role !== "viewer", 403, "只读账号不能管理个人模型配置");
      setHeader(event, "Cache-Control", "no-store");
      if (method === "GET") return await engine.userConfigView(user.id);
      if (method === "POST") return await engine.saveUserConfig(user.id, a);
      check(false, 405, "Method not allowed");
    }
    if (path[0] === "me" && path[1] === "providers") {
      check(user.role !== "viewer", 403, "只读账号不能管理个人服务商");
      setHeader(event, "Cache-Control", "no-store");
      if (path[2] === "discover" && path.length === 3 && method === "POST") {
        check(
          a.provider &&
            typeof a.id === "string" &&
            /^[a-zA-Z0-9_.-]{1,80}$/.test(a.id),
          400,
          "服务商信息无效",
        );
        return await engine.discoverProviderModels(a.id, a.provider, user.id);
      }
      if (path[2] === "models" && path.length === 3 && method === "GET") {
        const force = getRequestURL(event).searchParams.get("force") === "true";
        return await listUserCatalogModels(store, engine.catalog, user.id, force);
      }
      check(false, 404, "Personal provider route not found");
    }
    if (path[0] === "me" && path[1] === "external-mcp")
      return await externalMcpApi(engine, user, method, path.slice(2), a, publicOrigin(event));
    if (path[0] === "me" && path[1] === "triggers") {
      if (path[2] === "generate-script" && path.length === 3 && method === "POST") {
        await engine.tokenBudget.assertCanInvoke();
      }
      return await triggersApi(engine.triggers, user, method, path.slice(2), a, method === "POST" ? publicOrigin(event) : "");
    }
    if (path[0] === "me" && path[1] === "vault") {
      // 本人的密码本：热心市民在任务里按适用范围取用；用户只能管理自己的密码本。
      const vault = engine.vault.book(user.id);
      if (method === "GET" && path.length === 2) return { entries: await vault.list() };
      if (method === "POST" && path.length === 2) {
        if (a.employees !== undefined) {
          assert(Array.isArray(a.employees) && a.employees.length <= 500 && a.employees.every((value) => typeof value === "string" && value), "employees 必须是热心市民 ID 数组");
          const mine = new Set((await filterAsync(await engine.employee.all(), (employee) => employee.accessible(user))).map((employee) => employee.employeeId));
          assert((a.employees as string[]).every((value) => mine.has(value)), "只能选择你名下的热心市民");
        }
        return await vault.save({ id: a.id, type: a.type, name: a.name, condition: a.condition, content: a.content, employees: a.employees });
      }
      check(method === "POST" && path.length === 4 && path[3] === "delete", 404, "Vault route not found");
      await vault.remove(decodeURIComponent(path[2]));
      return { ok: true };
    }
    if (path[0] === "me" && path[1] === "avatar" && path.length === 2 && method === "POST")
      return await updateUserAvatar(store, user.id, a);
    if (path[0] === "avatars" && path[1] === "users" && path.length === 3 && method === "GET") {
      check(path[2] === user.id || await engine.groups.sharesGroup(user.id, { user: path[2] }), 404, "Avatar not found");
      const avatarId = (await store.object<{ avatar: string }>("user-avatar", path[2]))?.avatar || "";
      check(/^(?:avatar|blob)-[a-f\d]{32}$/.test(avatarId), 404, "Avatar not found");
      let bytes = await store.files.readAvatar("users", path[2], avatarId);
      if (!bytes && avatarId.startsWith("blob-")) {
        const legacy = await store.blobData(avatarId);
        if (legacy && legacy.mime === "image/webp") bytes = Buffer.from(legacy.data);
      }
      check(bytes, 404, "Avatar not found");
      setHeader(event, "Content-Type", "image/webp");
      const versioned = getRequestURL(event).searchParams.get("v") === avatarId;
      setHeader(event, "Cache-Control", versioned ? "private, max-age=31536000, immutable" : "private, max-age=86400");
      return send(event, bytes!);
    }
    if (path[0] === "groups") {
      if (path[2] === "tasks" && path[5] === "credential") setHeader(event, "Cache-Control", "no-store");
      if (path[2] === "employees" && ["capabilities", "skills", "mcp", "principles"].includes(path[4])) setHeader(event, "Cache-Control", "no-store");
      if (path[2] === "tasks" && path[5] === "delivery-versions" && method === "GET" && path.length === 8 && path[7] === "proof") {
        // Group membership is checked before touching the task, then again in
        // sendDeliveryProof together with the original creator/version ACL.
        const group = await engine.groups.mine(user, path[1]).catch(()=>undefined);
        check(group?.employees.some(person => person.id === path[3]), 404, "交付证据不存在");
        const employee = (await engine.employee.all()).find(person => person.employeeId === path[3]);
        check(employee, 404, "交付证据不存在");
        return sendDeliveryProof(event, engine, auth, user, employee, path[4], path[6], path[1]);
      }
      if (path[2] === "tasks" && path[5] === "delivery-versions" && method === "GET" &&
          (path.length === 7 || (path.length === 9 && path[7] === "files"))) {
        return sendDeliveryVersion(event, await engine.groups.deliveryVersion(user, path[1], path[3], path[4], path[6], path[8]));
      }
      return await groupRoute(path, method, a, who, getRequestURL(event).searchParams, publicSiteURL(event), ()=>tabRequestLifetime(event));
    }
    if (path[0] === "runtime") {
      check(method === "GET" && path.length === 1, 405, "GET required");
      return await engine.clientsView(user.id);
    }
    if (path[0] === "sessions") {
      if (path.length === 1 && method === "POST") {
        assert(!a.model || typeof a.model === "string", "Invalid model");
        if (a.model) {
          if (user.role === "admin") {
            await engine.catalog.resolve(await engine.systemConfig(), a.model);
          } else {
            check(
              isUserScopedSelection(a.model),
              400,
              "只能显式指定自己的个人模型，留空将按场景配置自动选择",
            );
            const rawUserCfg = await getUserConfig(store, user.id);
            const unsealed = await unsealUserProviders(store, user.id, rawUserCfg.provider);
            await engine.catalog.resolve(
              { model: "", provider: {}, _userId: user.id, _userProviders: unsealed },
              a.model,
            );
          }
        }
        assert(a.clientId === undefined || (typeof a.clientId === "string" && /^[a-f0-9-]{32,36}$/.test(a.clientId)), "Invalid client ID");
        // 网站不再提供服务端/客户端切换；未指定时普通会话在服务端创建。显式 localAgent 仅供兼容接口。
        const localAgent = a.localAgent === true,
          agent = localAgent ? engine.localAgents.active(user.id, a.clientId) : undefined;
        assert(!localAgent || agent, "客户端未连接或存在多个客户端，请选择在线执行客户端");
        // 浏览器位置与执行位置解耦：显式要求本机执行的兼容会话，默认也用这台客户端的浏览器。
        const localBrowser = !!agent && (agent.browser || "local") !== "cloud";
        const created = await store.newSession({
                  cwd: localAgent ? agent!.cwd : a.cwd,
                  localAgent,
                  ...(localBrowser ? { localBrowser, browserClientId: agent!.clientId } : {}),
                  localPlatform: localAgent ? agent!.platform : undefined,
                  clientId: localAgent ? agent!.clientId : undefined,
                  clientName: localAgent ? agent!.name : undefined,
                  ownerId: user.id,
                  model: a.model,
                  title: a.title,
                  readOnly: a.readOnly === true,
                });
        return redactSessionForViewer(created, user.role === "admin", user.id);
      }
      const key = path[1],
        session = await auth.session(user, key, method !== "GET");
      check(!session.botUserId, 404, "Session not found");
      if (session.employeeId && method !== "GET") check(false, 400, "Use the employee workspace to manage its conversations");
      if (session.groupId && method !== "GET") check(false, 400, "群聊请在群聊页面操作");
      if (path[2] === "access")
        check(false, 404, "Private sessions cannot be shared");

      if (path.length === 2 && method === "GET")
        return await sessionRecord(engine, session, getRequestURL(event).searchParams, !session.taskId && !(session as any).agentChild && !session.phaseRole && auth.canWrite(user, session), user);
      if (path[2] === "delete" && path.length === 3 && method === "POST") {
        const family = await store.sessionFamily(key);
        assert(
          family.every(s => !engine.active.has(s.id) && !s.taskId && !s.employeeId),
          "Cannot delete running or employee-owned session",
        );
        await store.deleteSession(key);
        for (const s of family) await engine.releaseSession(s.id);
        return { ok: true };
      }
      if (path[2] === "execution" && method === "POST")
        return await engine.switchExecution(key, a.localAgent, a.clientId, user.id);
      if (path[2] === "cancel" && method === "POST") {
        assert(!session.taskId, "Use employee controls to stop tasks");
        engine.cancel(key);
        return { ok: true };
      }
      if (["messages", "steer"].includes(path[2]) && method === "POST") {
        assert(!(session as any).agentChild && !session.phaseRole, "阶段子记录只读，不能继续发消息");
        assert(!session.taskId, "Use employee controls to resume tasks");
        await engine.tokenBudget.assertCanInvoke();
        const message = await inputMessage(a, store, key, user.id);
        if (path[2] === "steer") {
          engine.steer(key, message);
          return { ok: true };
        }
        await engine.launch(key, message);
        return { id: key };
      }
      if (path[2] === "rename" && method === "POST") {
        assert(
          typeof a.title === "string" &&
            a.title.trim() &&
            a.title.length <= 200,
          "Title required",
        );
        session.title = a.title;
        await store.saveSession(session);
        return { ok: true };
      }
      if (path[2] === "fork" && method === "POST") {
        assert(
          !engine.active.has(key),
          "Wait until the session stops before forking",
        );
        return redactSessionForViewer(await store.fork(key), user.role === "admin", user.id);
      }
    }
    if (path[0] === "usage" && method === "GET") {
      const query = getRequestURL(event).searchParams;
      const isAdmin = user.role === "admin";
      const multi = (name: string) => {
        const values = query.getAll(name);
        check(values.length <= 128 && values.every(v => v.length <= 512), 400, "Invalid usage filter");
        return [...new Set(values.map(v => v.trim()).filter(Boolean))];
      };
      const requested = multi("userId");
      const userId = isAdmin ? requested : user.id;
      if (!isAdmin) check(requested.every(id => id === user.id), 403, "只能查看自己的用量");
      const rawScope = multi("providerScope");
      check(rawScope.every(v => ["all", "system", "user"].includes(v)), 400, "Invalid providerScope");
      const providerScope = rawScope.includes("all") ? undefined : rawScope as ("system" | "user")[];
      const rawDim = (query.get("dimension") || "task").trim();
      check(["task", "employee", "user", "group", "model", "scene"].includes(rawDim), 400, "Invalid dimension");
      const dimension = rawDim as UsageDimension;
      const rawSort = (query.get("sort") || "").trim();
      check(!rawSort || ["created", "total", "cost", "n", "cacheRate", "last"].includes(rawSort), 400, "Invalid sort");
      const sort = (rawSort || (dimension === "task" ? "created" : "total")) as UsageSortKey;
      const pageNum = Math.max(1, Math.trunc(Number(query.get("page")) || 1));
      const pageSize = Math.min(500, Math.max(1, Math.trunc(Number(query.get("pageSize")) || 20)));
      const from = query.get("from") ? Number(query.get("from")) : undefined;
      const to = query.get("to") ? Number(query.get("to")) : undefined;
      const employeeId = multi("employeeId"), groupId = multi("groupId"), scene = multi("scene"), model = multi("model");
      const rawTrend = (query.get("trend") || "").trim();
      check(!rawTrend || rawTrend === "day" || rawTrend === "hour" || rawTrend === "none", 400, "Invalid trend");
      const trendGranularity: "day" | "hour" | "none" = rawTrend
        ? (rawTrend as "day" | "hour" | "none")
        : (from !== undefined && (to === undefined ? Date.now() - from : to - from) <= 36 * 3_600_000 ? "hour" : "day");

      const filter: UsageQueryFilter = { userId, from, to, providerScope, employeeId, groupId, model, scene, opaqueSystemModels: !isAdmin };
      // Keep selection choices within the time/authorized-user scope, not narrowed by a selected dimension.
      const facetFilter = { userId: isAdmin ? undefined : user.id, from, to };

      // A matching report lets the client retain its aggregates. It is not a
      // credential: always apply the current viewer's filters and row masking.
      const allGroups = await engine.groups.all().catch(() => []);
      const visibleGroups = isAdmin ? allGroups : allGroups.filter(g => g.users.includes(user.id));
      const reportKey = createHash("sha256").update(JSON.stringify([
        user.id, isAdmin, filter, dimension, sort, pageSize, trendGranularity,
        visibleGroups.map(g => g.id).sort(),
      ])).digest("base64url");
      const pageOnly = query.get("pageOf") === reportKey;

      const [summary, tasks, rawBreakdown, trendPoints, facets, empMetaRows] = await Promise.all([
        pageOnly ? undefined : store.tokenUsageSummary({ ...filter, includeScopeBreakdown: true }),
        dimension === "task"
          ? store.tokenUsageTasks({ ...filter, page: pageNum, pageSize, sort, includeProviderScopes: !isAdmin })
          : Promise.resolve({ tasks: [] as Awaited<ReturnType<typeof store.tokenUsageTasks>>["tasks"], total: 0, page: 1, pageSize }),
        dimension !== "task"
          ? store.tokenUsageBreakdown(dimension, {
              ...filter,
              page: !isAdmin && dimension === "model" ? 1 : pageNum,
              pageSize: !isAdmin && dimension === "model" ? 500 : pageSize,
              sort,
              includeProviderScopes: !isAdmin,
            })
          : Promise.resolve(undefined),
        !pageOnly && trendGranularity !== "none"
          ? store.tokenUsageTrend({ ...filter, granularity: trendGranularity, includeProviderScopes: !isAdmin })
          : Promise.resolve([]),
        pageOnly ? undefined : store.tokenUsageFacets(facetFilter),
        store.listEmployeeMeta().catch(() => []),
      ]);

      const empMetaMap = new Map(empMetaRows.map((m) => [m.id, m]));
      const neededUserIds = [...new Set([
        user.id,
        ...(isAdmin && summary ? summary.users : []),
        ...tasks.tasks.map((row) => row.user),
        ...(dimension === "user" && rawBreakdown ? rawBreakdown.rows.map((row) => row.key) : []),
        ...(isAdmin ? empMetaRows.map((m) => m.ownerId) : []),
      ].filter(Boolean))];
      const allNeededEmpIds = [...new Set([
        ...tasks.tasks.map((row) => row.employee),
        ...(dimension === "employee" && rawBreakdown ? rawBreakdown.rows.map((row) => row.key) : []),
        ...(facets?.employees ?? []),
      ].filter((id) => Boolean(id) && !empMetaMap.has(id)))];
      const taskIds = [...new Set(tasks.tasks.map((row) => row.task).filter((id) => Boolean(id) && !isSystemUsageTask(id)))];

      const [userRows, fallbackEmployeeEntries, tasksById] = await Promise.all([
        neededUserIds.length
          ? store.all(`SELECT id,username FROM web_users WHERE id IN (${neededUserIds.map(() => "?").join(",")})`, ...neededUserIds)
          : Promise.resolve([]),
        Promise.all(allNeededEmpIds.map(async (id) => [id, await engine.employee.for(id).then((item) => item.profile()).then((profile) => ({ name: profile.name, ownerId: profile.ownerId }), () => undefined)] as const)),
        store.employeeTasksByIds(taskIds),
      ]);
      const names = new Map(userRows.map((row) => [String(row.id), String(row.username)]));
      const userDisplayName = (id: string) => names.get(id) || (id === "__system__" ? "系统" : id);
      const employees = new Map<string, { name: string; ownerId: string }>();
      for (const m of empMetaRows) employees.set(m.id, { name: m.name, ownerId: m.ownerId });
      for (const [id, info] of fallbackEmployeeEntries) if (info) employees.set(id, info);

      const groupMap = new Map<string, { name: string; memberCount: number; userCount: number }>();
      for (const g of visibleGroups) {
        groupMap.set(g.id, { name: g.name, memberCount: g.employees.length, userCount: g.users.length });
      }

      const MASKED_COST = { reportedUsd: null, estimatedUsd: null, unknown: 0, missingPrice: 0, missingUsage: 0 };
      const rows = tasks.tasks.map((row) => {
        const { hasSystemScope, hasUserScope: _hasUserScope, ...cleanRow } = row as typeof row & {
          hasSystemScope?: boolean;
          hasUserScope?: boolean;
        };
        const sysLabel = systemUsageTaskLabel(cleanRow.task);
        const linkedTask = cleanRow.task && !sysLabel ? tasksById.get(cleanRow.task)?.task : undefined;
        return {
          ...cleanRow,
          cost: !isAdmin && hasSystemScope ? { ...MASKED_COST } : cleanRow.cost,
          userName: userDisplayName(cleanRow.user),
          employeeName: employees.get(cleanRow.employee)?.name || "",
          text: sysLabel || String(linkedTask?.title || linkedTask?.text || "").slice(0, 200),
          ...(sysLabel ? { systemTask: true } : {}),
          ...(linkedTask?.scheduleTemplateId ? { scheduleTemplateId: linkedTask.scheduleTemplateId } : {}),
          ...(typeof linkedTask?.runSeq === "number" ? { runSeq: linkedTask.runSeq } : {}),
        };
      });

      const formatBreakdown = () => {
        if (!rawBreakdown || dimension === "task") return undefined;
        if (!isAdmin && dimension === "model") {
          const userModelRows: any[] = [];
          let opaque: any | undefined;
          for (const row of rawBreakdown.rows) {
            if (row.providerScope !== "user") {
              if (!opaque) {
                opaque = {
                  key: "__admin_opaque__",
                  label: "管理员配置模型（已脱敏）",
                  sublabel: "管理员配置",
                  provider: "",
                  providerScope: "system",
                  n: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cacheHitInput: 0, cacheHitRead: 0,
                  cost: { ...MASKED_COST },
                  first: row.first, last: row.last,
                  distinctTasks: 0, distinctEmployees: 0, distinctUsers: 1,
                };
              }
              opaque.n += row.n;
              opaque.input += row.input;
              opaque.output += row.output;
              opaque.cacheRead += row.cacheRead;
              opaque.cacheWrite += row.cacheWrite;
              opaque.cacheHitInput += row.cacheHitInput;
              opaque.cacheHitRead += row.cacheHitRead;
              opaque.total += row.total;
              opaque.first = opaque.first && row.first ? Math.min(opaque.first, row.first) : (opaque.first || row.first);
              opaque.last = Math.max(opaque.last, row.last);
              opaque.distinctTasks += row.distinctTasks;
              opaque.distinctEmployees = Math.max(opaque.distinctEmployees, row.distinctEmployees);
            } else {
              userModelRows.push({
                key: row.key,
                label: row.key || "未知模型",
                sublabel: row.provider ? `个人 · ${row.provider}` : "个人配置",
                provider: row.provider || "",
                providerScope: "user",
                n: row.n, input: row.input, output: row.output, cacheRead: row.cacheRead, cacheWrite: row.cacheWrite, total: row.total,
                cacheHitInput: row.cacheHitInput, cacheHitRead: row.cacheHitRead,
                cost: row.cost,
                first: row.first, last: row.last,
                distinctTasks: row.distinctTasks, distinctEmployees: row.distinctEmployees, distinctUsers: row.distinctUsers,
              });
            }
          }
          const merged = opaque ? [opaque, ...userModelRows] : userModelRows;
          const totalCostOf = (r: any) => (r.cost?.reportedUsd || 0) + (r.cost?.estimatedUsd || 0);
          const cacheRateOf = (r: any) => inputCacheHitRate(r) ?? -1;
          merged.sort((a, b) => {
            if (sort === "cost") return totalCostOf(b) - totalCostOf(a) || b.total - a.total;
            if (sort === "n") return b.n - a.n || b.total - a.total;
            if (sort === "cacheRate") return cacheRateOf(b) - cacheRateOf(a) || b.total - a.total;
            if (sort === "last") return b.last - a.last || b.total - a.total;
            return b.total - a.total || b.n - a.n;
          });
          const start = (pageNum - 1) * pageSize;
          return { rows: merged.slice(start, start + pageSize), total: merged.length, page: pageNum, pageSize };
        }

        const mapped = rawBreakdown.rows.map((row) => {
          const { hasSystemScope, hasUserScope: _hasUserScope, ...clean } = row;
          const cost = !isAdmin && hasSystemScope ? { ...MASKED_COST } : clean.cost;
          if (dimension === "employee") {
            const info = employees.get(clean.key);
            const label = !clean.key ? "无归属热心市民" : info?.name || "热心市民已删除";
            const ownerName = info?.ownerId ? userDisplayName(info.ownerId) : "";
            const sublabel = !clean.key
              ? "普通会话 / 系统作业"
              : info
                ? (isAdmin && ownerName ? `归属：${ownerName}` : clean.key)
                : `ID: ${clean.key.slice(0, 12)}`;
            return { ...clean, cost, label, sublabel, ownerName, deleted: Boolean(clean.key && !info) };
          }
          if (dimension === "user") {
            return {
              ...clean,
              cost,
              label: userDisplayName(clean.key),
              sublabel: clean.key === "__system__" ? "系统后台" : (clean.key === user.id ? "当前账号" : ""),
            };
          }
          if (dimension === "group") {
            const g = groupMap.get(clean.key);
            const label = !clean.key ? "非群聊" : g?.name || "群聊已删除";
            const sublabel = !clean.key
              ? "私聊 / 独立任务 / 系统作业"
              : g
                ? `${g.memberCount} 个热心市民 · ${g.userCount} 位成员`
                : `ID: ${clean.key.slice(0, 12)}`;
            return { ...clean, cost, label, sublabel, deleted: Boolean(clean.key && !g) };
          }
          if (dimension === "model") {
            const scopeTag = clean.providerScope === "user" ? "个人配置" : "管理员配置";
            return {
              ...clean,
              cost,
              label: clean.key || "未知模型",
              sublabel: clean.provider ? `${scopeTag} · ${clean.provider}` : scopeTag,
            };
          }
          // scene
          return {
            ...clean,
            cost,
            label: usageSceneLabel(clean.key),
            sublabel: clean.key || "",
          };
        });
        return { rows: mapped, total: rawBreakdown.total, page: rawBreakdown.page, pageSize: rawBreakdown.pageSize };
      };

      const breakdown = formatBreakdown();
      const details = {
        reportKey, self: user.id, admin: isAdmin, dimension, sort,
        taskPage: { tasks: rows, total: tasks.total, page: tasks.page, pageSize: tasks.pageSize },
        ...(breakdown ? { breakdown } : {}),
      };
      if (!summary || !facets) return { ...details, pageOnly: true };

      const trend = {
        granularity: trendGranularity,
        points: trendPoints.map((pt) => {
          const { hasSystemScope, hasUserScope: _hasUserScope, ...clean } = pt;
          return {
            ...clean,
            cost: !isAdmin && hasSystemScope ? { ...MASKED_COST } : clean.cost,
          };
        }),
      };

      const facetModels: Array<{ id: string; label: string }> = [];
      if (isAdmin) {
        const seenModel = new Set<string>();
        for (const m of facets.models) {
          const key = m.model || "__none__";
          if (seenModel.has(key)) continue;
          seenModel.add(key);
          facetModels.push({ id: key, label: m.model || "未知模型" });
        }
      } else {
        let hasOpaque = false;
        const seenModel = new Set<string>();
        for (const m of facets.models) {
          if (m.providerScope !== "user") {
            hasOpaque = true;
            continue;
          }
          const key = m.model || "__none__";
          if (seenModel.has(key)) continue;
          seenModel.add(key);
          facetModels.push({ id: key, label: m.model || "未知模型" });
        }
        if (hasOpaque) facetModels.unshift({ id: "__admin_opaque__", label: "管理员配置模型（已脱敏）" });
      }

      const facetEmployees = facets.employees.map((id) => ({
        id: id || "__none__",
        name: !id ? "无归属热心市民" : (employees.get(id)?.name || `已删除 (${id.slice(0, 8)})`),
      }));
      const facetGroups = facets.groups.map((id) => ({
        id: id || "__none__",
        name: !id ? "非群聊" : (groupMap.get(id)?.name || `已删除群聊 (${id.slice(0, 8)})`),
      }));
      const facetScenes = facets.scenes.map((id) => ({
        id: id || "__none__",
        label: usageSceneLabel(id),
      }));

      const byProviderScope = summary.byProviderScope
        ? (isAdmin
            ? summary.byProviderScope
            : {
                system: { ...summary.byProviderScope.system, cost: { ...MASKED_COST } },
                user: summary.byProviderScope.user,
              })
        : undefined;
      const topCost = isAdmin
        ? summary.cost
        : (summary.byProviderScope?.user?.cost ? { ...summary.byProviderScope.user.cost } : { ...MASKED_COST });
      return {
        ...summary,
        cost: topCost,
        ...(byProviderScope ? { byProviderScope } : {}),
        users: (isAdmin ? summary.users : [user.id]).map((id) => ({ id, name: userDisplayName(id) })),
        ...details,
        trend,
        facets: {
          employees: facetEmployees,
          groups: facetGroups,
          models: facetModels,
          scenes: facetScenes,
        },
      };
    }
    if (path[0] === "config" && path.length === 1 && method === "POST")
      return await engine.saveConfig(a as any);
    if (path[0] === "providers") {
      if (path[1] === "discover" && method === "POST") {
        check(
          a.provider &&
            typeof a.id === "string" &&
            /^[a-zA-Z0-9_.-]{1,80}$/.test(a.id),
          400,
          "服务商信息无效",
        );
        return await engine.discoverProviderModels(a.id, a.provider);
      }
      if (path[1] === "presets") {
        setHeader(event, "Cache-Control", "private, max-age=3600");
        setHeader(event, "ETag", PRESETS_ETAG);
        if (etagMatches(String(getRequestHeaders(event)["if-none-match"] || ""), PRESETS_ETAG)) {
          setResponseStatus(event, 304);
          return send(event, "");
        }
        return presets;
      }
      if (path[1] === "models")
        return await engine.catalog.list(
          await engine.systemConfig(),
          a.force === true ||
            getRequestURL(event).searchParams.get("force") === "true",
        );
      if (path[1] === "login") {
        if (a.action === "start")
          return await engine.catalog.auth.loginStart(a.source, a.site, {
            owner: user.id,
          });
        if (a.action === "poll")
          return {
            complete: await engine.catalog.auth.loginPoll(
              a.source,
              a.state,
              user.id,
            ),
          };
        if (a.action === "logout") {
          await engine.catalog.auth.logout(a.source);
          return { ok: true };
        }
        if (a.action === "status") {
          try {
            await engine.catalog.auth.load(a.source);
            return { available: true };
          } catch (e: any) {
            return { available: false, reason: e.message };
          }
        }
        throw Error("Unknown subscription action");
      }
      if (path[1] === "import" && method === "POST") {
        const cfg = await engine.systemConfig(),
          key = a.id || a.source;
        assert(
          [
            "codex",
            "claude-code",
            "codebuddy",
            "workbuddy",
                      ].includes(a.source),
          "Unknown local source",
        );
        const preset =
          a.source === "codex"
            ? "local-codex"
            : a.source === "claude-code"
              ? "local-claude-code"
              : a.source === "workbuddy" ? "codebuddy" : a.source;
        const buddyOptions = ["codebuddy", "workbuddy"].includes(a.source) ? { codebuddySource: a.source } : {};
        const p = await engine.catalog.provider({ preset, options: buddyOptions, models: {} }, cfg);
        const dynamic = await engine.catalog.models(p, true);
        const first =
          Object.keys(dynamic.models)[0] || Object.keys(p.models)[0];
        assert(first, "No usable models in provider catalog");
        cfg.provider ??= {};
        cfg.provider[key] = {
          ...cfg.provider[key],
          preset,
          options: { ...cfg.provider[key]?.options, ...buddyOptions },
          name:
            typeof a.name === "string" && a.name.trim()
              ? a.name.trim().slice(0, 200)
              : cfg.provider[key]?.name || key,
          models: { ...cfg.provider[key]?.models },
        };
        if (!cfg.model) cfg.model = key + "/" + first;
        await engine.saveConfig(cfg);
        return {
          config: maskedConfig(cfg),
          models: await engine.catalog.list(cfg),
        };
      }
    }
    if (path[0] === "skills") check(false, 410, "请在对应热心市民的「技能 / MCP」页面管理技能");
    if (path[0] === "employee") {
      if (method === "GET")
        return {
          ...(({ orbit, ...state }) => state)(await engine.employee.state()),
          systemPresence: engine.employee.nativePresence,
          busy: [...engine.employee.busy.keys()],
          takeovers: [...engine.employee.takeovers].map(([id, v]) => ({
            id,
            ...v,
          })),
        };
      if (path[1] === "control") return engine.employee.control(a, undefined, true, undefined, { source: "ui_control", actorId: user.id, actorName: user.username });
      if (path[1] === "takeover") {
        await engine.employee.takeover(a);
        return { ok: true };
      }
      if (path[1] === "activity") {
        const wasLocked = engine.employee.locked;
        engine.employee.lastActivity = Date.now() - (Number(a.idleMs) || 0);
        engine.employee.locked = a.locked === true;
        // Cloud-isolated browsers never depend on host desktop presence; avoid triggering full-site scheduler sweeps.
        if (!cloudEnabled() && (wasLocked !== engine.employee.locked || engine.employee.takeovers.size > 0 || (Number(a.idleMs) || 0) >= 60000)) {
          engine.employee.schedule();
        }
        return { ok: true };
      }
      if (path[1] === "transcript")
        return await engine.employee.transcript(a.threadId);
      const out = await engine.employee.execute("", a, undefined, undefined, [], undefined, { origin: "ui", actorId: user.id, actorName: user.username, auditSource: "ui_control" });
      return out.secret ? JSON.parse(out.secret) : out.value;
    }
    if (path[0] === "chrome") {
      const cloud = cloudFor({ ownerId: user.id });
      const ownCloudAllowed=async(principal:Principal)=>!!cloudFor({ownerId:principal.user.id});
      if(cloud && engine.browsers.tabPool && process.env.VEGA_RUNTIME_TAB_ADMISSION==="1"){
        // Closing an absent profile must never acquire a native startup permit.
        if(path.length===1 && method==="POST" && a.operation==="close"){
          await engine.browsers.stop(engine.browserProfileKey(user.id));
          return {ok:true};
        }
        if(path[1]==="tool" && method==="POST" && isManagedHumanCreate(a)){
          return await managedHumanOpen(event,who,engine.browserProfileKey(user.id),"own-browser","browser-view:"+user.id,
            ()=>cloud.cwd(a.cwd),a,ownCloudAllowed);
        }
      }
      const browser = cloud ? await privateBrowserHttpGet(event,who,engine.browserProfileKey(user.id),ownCloudAllowed,method==="POST") : engine.chrome;
      if (path.length === 2 && path[1] === "tabs" && method === "GET")
        return await browserTabs(browser);
      if (path.length === 2 && path[1] === "screenshot" && method === "POST") {
        check(
          Object.keys(a).every((key) => key === "tabTag"),
          400,
          "Screenshot requests only accept tabTag",
        );
        return await browserScreenshot(
          browser,
          "browser-view:" + user.id,
          a.tabTag,
        );
      }
      if (path.length === 2 && path[1] === "control" && method === "POST")
        return await browserControl(
          browser,
          "browser-view:" + user.id,
          a,
        );
      if (path[1] === "tool")
        return await browser.execute("browser-view:" + user.id, cloud ? await cloud.cwd(a.cwd) : a.cwd || process.cwd(), a);
      if (a.operation === "close") {
        if (cloud) await engine.browsers.stop(engine.browserProfileKey(user.id));
        else browser.bridge.close();
        return { ok: true };
      }
      await browser.bridge.start();
      return browser.bridge.status();
    }
    if (path[0] === "experiences" && method === "GET") {
      const employees = await filterAsync(await engine.employee.all(), async (employee) => (await employee.profile()).ownerId === user.id);
      return await userExperienceGraph(store, user.id, employees.map((employee) => employee.employeeId));
    }
    throw createError({
      statusCode: 404,
      statusMessage: "API route not found",
    });
  } catch (e: any) {
    if (e instanceof BotLimitError || e instanceof CopyEmployeeError || e instanceof TokenBudgetTrippedError) {
      throw createError({
        statusCode: e.statusCode,
        statusMessage: String(e.message || "").slice(0, 1000),
        data: e.data,
      });
    }
    if (e.statusCode) throw e;
    throw createError({
      statusCode: 400,
      statusMessage: String(e.message).slice(0, 1000),
      data: { error: e.message },
    });
  }
});

/**
 * 蝴蝶面板（原生客户端凭据）的聊天接口：thread = "employee:<id>" | "group:<id>"。
 * 只做三件事：列会话、读历史（after/limit）、发一条用户消息。
 */
async function clientChat(op: string, a: Obj, userId: string, clientId?: string) {
  const { engine, store } = app(), user = await app().auth.user(userId);
  assert(user, "User not found");
  if (op === "file") {
    if (typeof a.url === "string" && a.url.startsWith("/api/files/")) {
      let parsed: { path: string; parts: string[] } | undefined;
      try { parsed = store.files.parseUrl(a.url); } catch { parsed = undefined; }
      assert(parsed && store.files.isHttpAccessible(parsed.path, parsed.parts) && await app().auth.canFile(user, parsed.parts), "File not found");
      const resolved = await store.readArchiveFile({ url: a.url });
      assert(resolved && resolved.data.length <= ATTACHMENT_BYTES, "File unavailable");
      return { data: resolved.data.toString("base64") };
    }
    assert(typeof a.blobId === "string" && /^blob-[a-f\d]{32}$/.test(a.blobId) && await app().auth.canBlob(user, a.blobId), "File not found");
    const blob = await store.blobData(a.blobId);
    assert(blob && blob.data.length <= ATTACHMENT_BYTES, "File unavailable");
    return { data: Buffer.from(blob.data).toString("base64") };
  }
  if (op === "threads") {
    const [allEmployees, groupList] = await Promise.all([engine.employee.all(), engine.groups.list(user)]);
    const mine = (await Promise.all(allEmployees.map(async (employee) => {
      try {
        const s = await employee.profile();
        const access = botAccess(s, await getShare(store, s), user);
        return access.mine || access.writable ? { employee, base: s, s: { ...s, chatSession: access.mine ? s.chatSession : access.member?.session } } : undefined;
      } catch {
        return undefined;
      }
    }))).filter((item): item is NonNullable<typeof item> => !!item);
    const chatSessions = mine.map(({ s }) => s.chatSession || "").filter(Boolean);
    const [readMarkers, countsByEmployee, lastBySession] = await Promise.all([
      store.objectsByIds<{ seq: number }>(
        "read",
        mine.map(({ s }) => s.chatSession ? user.id + "/" + s.chatSession : "").filter(Boolean),
      ),
      store.employeeTaskCountsByEmployees(mine.map(({ employee }) => employee.employeeId)),
      store.lastMessages(chatSessions),
    ]);
    const employees = await Promise.all(mine.map(async ({ employee, base, s }) => {
      const readSeq = s.chatSession ? (readMarkers.get(user.id + "/" + s.chatSession)?.seq || 0) : 0;
      const counts = countsByEmployee.get(employee.employeeId) || { activeTasks: 0, runningTasks: 0, inProgressTasks: 0, attentionTasks: 0, waitingTasks: 0 };
      const last = s.chatSession ? lastBySession.get(s.chatSession) : undefined;
      const lastAt = last?.at || 0;
      const lastSeq = last?.seq ?? 0;
      const unread = s.chatSession && lastSeq > readSeq
        ? await store.unread(user.id, s.chatSession, { lastSeq, readSeq })
        : 0;
      return {
        thread: "employee:" + s.id, kind: "employee", id: s.id, name: s.name, avatar: s.avatar || "", mine: s.ownerId === user.id, taskTag: await currentTag(store, base), sleeping: Boolean(s.sleeping),
        ...(s.sleepSchedule ? { sleepSchedule: s.sleepSchedule } : {}),
        ...(s.sleepSource ? { sleepSource: s.sleepSource } : {}),
        ...(s.sleepWakeUntil ? { sleepWakeUntil: s.sleepWakeUntil } : {}),
        unread, lastViewedAt: s.chatSession && unread ? await store.lastViewedAt(user.id, s.chatSession, lastAt, unread, readSeq) : lastAt,
        running: !!s.chatSession && engine.active.has(s.chatSession),
        runningTasks: counts.runningTasks,
        attention: counts.attentionTasks,
        lastText: last ? String(last.text || "").slice(0, 60) : "", lastAt,
      };
    }));
    const groups = groupList.map((g) => ({
      thread: "group:" + g.id, kind: "group", id: g.id, name: g.name,
      users: g.users?.length || 0, employees: g.employees?.length || 0,
      unread: g.unread, lastViewedAt: g.lastViewedAt, running: Array.isArray(g.running) && g.running.length > 0,
      lastText: g.lastText || "", lastAt: g.lastAt || 0,
    }));
    return { employees, groups };
  }
  const thread = String(a.thread || ""), colon = thread.indexOf(":"), kind = thread.slice(0, colon), id = thread.slice(colon + 1);
  assert((kind === "employee" || kind === "group") && id, "Invalid thread");
  if (op === "messages") {
    const receiptFor = a.receiptFor;
    assert(receiptFor === undefined || typeof receiptFor === "string" && /^[a-zA-Z0-9_-]{16,80}$/.test(receiptFor), "Invalid message ID");
    const receipt = async (session: string, messageId: string) => {
      const row = await store.clientMessage(session, user.id, messageId);
      return { receiptFor: messageId, receipt: row?.role === "user" ? { seq: row.seq } : null };
    };
    const query = new URLSearchParams();
    if (typeof a.after === "number") query.set("after", String(Math.max(0, Math.floor(a.after))));
    else query.set("limit", String(Math.min(200, Math.max(1, Number(a.limit) || 100))));
    if (kind === "employee") {
      const employee = (await engine.employee.all()).find((e) => e.employeeId === id);
      assert(employee, "Employee not found");
      const session = await botDialog(employee, user);
      if (receiptFor !== undefined) return receipt(session.id, receiptFor);
      const [page, profile, readSeq] = await Promise.all([
        chatHistory(store, session.id, query),
        employee.profile(),
        store.readSeq(user.id, session.id),
      ]);
      // 待确认气泡里的任务状态会随作答翻转：返回前把它刷成当前值，面板按它决定还能不能点。
      const taskIds = (page.messages || []).flatMap((message) => (message.tasks || []).map((task: { id: string }) => task.id)).filter(Boolean);
      if (taskIds.length) {
        const live = await store.employeeTasksByIds(taskIds);
        for (const message of page.messages || [])
          for (const task of message.tasks || []) {
            const found = live.get(task.id);
            if (found && found.employee === employee.employeeId) task.status = found.task.status;
          }
      }
      const isAdmin = !session.botUserId && user.role === "admin";
      const rawMessages = (await chatVersionIndex(store, session.id, page.messages || [])).map(slimMessage);
      const messages = isAdmin
        ? rawMessages
        : rawMessages.map((m) => redactMessageForViewer(m, false, { ownerId: profile.ownerId, viewerId: user.id }));
      return { thread, title: profile.name, avatar: profile.avatar || "", taskTag: await currentTag(store, profile), running: engine.active.has(session.id), readSeq, ...page, messages };
    }
    const group = await engine.groups.mine(user, id);
    if (receiptFor !== undefined) return receipt(group.session, receiptFor);
    // 群聊作者头像是预设字符串（pixel:role:color 或旧 bot:shape:color），给面板解析成像素小人；key 为 kind:id。
    const [view, readSeq, page] = await Promise.all([
      engine.groups.view(group, user, { includeMoodWeather: false }),
      store.readSeq(user.id, group.session),
      chatHistory(store, group.session, query),
    ]);
    const authors = Object.fromEntries([
      ...(view.employees || []).map((p) => ["employee:" + p.id, { avatar: p.avatar || "" }]),
      ...(view.users || []).map((p) => ["user:" + p.id, { avatar: p.avatar || "" }]),
    ]);
    const isAdmin = user.role === "admin";
    const employeeOwners = new Map((view.employees || []).map((p) => [p.id, p.ownerId]));
    const rawGroupMessages = (await chatVersionIndex(store, group.session, page.messages || [])).map(slimMessage);
    const messages = isAdmin
      ? rawGroupMessages
      : rawGroupMessages.map((m) => {
          const ownerId = m?.author?.kind === "employee"
            ? (employeeOwners.get(m.author.id) ?? "__unknown__")
            : m?.author?.kind === "user"
              ? m.author.id
              : undefined;
          return redactMessageForViewer(user.role === "viewer" && ownerId !== user.id && (m.deliveryVersion || m.deliveryVersionHistory)
                ? { ...m, deliveryVersion: undefined, deliveryVersionHistory: undefined, deliveryVersionSettled: undefined, chatVersionPeers:undefined, chatVersionManifest:undefined,chatVersionAlias:undefined } : m, false, { ownerId, viewerId: user.id });
        });
    return { thread, title: group.name, authors, running: Object.values(group.memberSessions || {}).some((s) => engine.active.has(String(s))), readSeq, ...page, messages };
  }
  if (op === "read") {
    assert(a.through === undefined || Number.isSafeInteger(a.through) && a.through >= 0, "Invalid read cursor");
    if (kind === "employee") {
      const employee = (await engine.employee.all()).find((e) => e.employeeId === id);
      assert(employee, "Employee not found");
      const session = await botDialog(employee, user);
      return { seq: await store.markRead(user.id, session.id, a.through) };
    }
    const group = await engine.groups.mine(user, id);
    return { seq: await store.markRead(user.id, group.session, a.through) };
  }
  if (op === "control") {
    // 仅允许在当前用户有操作权限的私聊里处理任务。
    assert(kind === "employee", "Panel control only applies to an employee thread");
    const employee = (await engine.employee.all()).find((e) => e.employeeId === id);
    assert(employee, "Employee not found");
    const profile = await employee.profile();
    check(botAccess(profile, await getShare(store, profile), user).writable, 403, "没有操作权限");
    assert(["approve", "answer", "stop"].includes(String(a.action || "")), "Unsupported control action");
    return await employee.control({ id: a.id, action: a.action, approved: a.approved, text: a.text, assistChoice: a.assistChoice, expectedPrompt: a.expectedPrompt }, { token: "", name: user.username || "用户" }, true, undefined, { source: "ui_control", actorId: user.id, actorName: user.username });
  }
  if (op === "send") {
    check(user.role !== "viewer", 403, "只读账号不能发送消息");
    const text = typeof a.text === "string" ? a.text.trim() : "", clientMessageId = a.clientMessageId;
    assert(text && text.length <= 2 << 20, "Message required");
    assert(clientMessageId === undefined || typeof clientMessageId === "string" && /^[a-zA-Z0-9_-]{16,80}$/.test(clientMessageId), "Invalid message ID");
    if (kind === "employee") {
      const employee = (await engine.employee.all()).find((e) => e.employeeId === id);
      assert(employee, "Employee not found");
      const session = await botDialog(employee, user);
      check(!employee.deleting && !employee.resetting, 409, "正在删除或重置这位热心市民，请稍候");
      const tag = await tagCommand(employee, session, user, { text, clientMessageId });
      if (tag) {
        engine.emit({ type: "message_end", session: session.id, data: await store.message(session.id, tag.seq!) });
        if (tag.changed) engine.emit({ type: "employee_changed", data: { employeeId: employee.employeeId } });
        return { ok: true, tag: tag.tag };
      }
      const sleeping = Boolean((await employee.profile()).sleeping);
      await engine.submitChat(session.id, {
        role: "user", text, actorId: user.id, clientMessageId, taskTag: await currentTag(store, await employee.profile()),
        clientMessageHash: clientMessageId ? createHash("sha256").update(JSON.stringify([text, [], [], null])).digest("hex") : undefined,
      }, clientId);
      return { ok: true, ...(sleeping ? { sleeping: true } : {}) };
    }
    return { ok: true, ...await engine.groups.send(user, id, { text, clientMessageId }) };
  }
  throw createError({ statusCode: 404, statusMessage: "Chat route not found" });
}

// A disconnected HTTP caller relinquishes only its unsent intention, never a live tab.
function tabRequestLifetime(event: {node:{res: import("node:http").ServerResponse}}) {
  const ctrl=new AbortController(), res=event.node.res;
  const stop=()=>ctrl.abort(Error("新建标签请求已断开"));
  if(res.destroyed) stop(); else res.once("close",stop);
  return {signal:ctrl.signal, done:()=>res.off("close",stop)};
}
function privateHttpBrowserAuthority(who:Principal,signal:AbortSignal,allowed:(principal:Principal)=>Promise<boolean>,write:boolean){
  return async()=>{
    if(signal.aborted)return false;
    const principal=await app().auth.resolveHash(who.hash);
    return !!principal&&principal.user.id===who.user.id&&!principal.user.disabled&&(!write||principal.user.role!=="viewer")&&
      await allowed(principal)&&!signal.aborted;
  };
}
async function privateBrowserHttpGet(event:Parameters<typeof tabRequestLifetime>[0],who:Principal,profileKey:string,
  allowed:(principal:Principal)=>Promise<boolean>,write:boolean){
  const manager=app().engine.browsers;
  if(!manager.tabPool||process.env.VEGA_RUNTIME_TAB_ADMISSION!=="1")return manager.get(profileKey);
  // The caller is already authenticated and route-authorized. Warm access
  // stays on the fast path: manager checks the current authority if it joins
  // a cold startup, and removes precisely this caller on HTTP disconnect.
  const life=tabRequestLifetime(event);
  try{
    const browser=await manager.get(profileKey,life.signal,undefined,privateHttpBrowserAuthority(who,life.signal,allowed,write));
    life.signal.throwIfAborted();
    return browser;
  }finally{life.done();}
}

// Human browser work is task-independent, but still has an authenticated
// caller, original route/owner and idempotent HTTP request. The same broker
// handles its exact physical create instead of rejecting at the bridge.
function isManagedHumanCreate(a:Obj){
  return a.operation==="open" || a.operation==="new_tab" || (a.operation==="browser_tabs" && a.action==="open");
}
async function managedHumanOpen(event:Parameters<typeof tabRequestLifetime>[0],who:Principal,profileKey:string,
  scope:string,viewOwner:string,cwd:()=>string|Promise<string>,a:Obj,allowed:(principal:Principal)=>Promise<boolean>){
  const {engine}=app(),pool=engine.browsers.tabPool!;
  const {requestId,...args}=a;
  check(requestId===undefined||typeof requestId==="string"&&/^[a-zA-Z0-9_-]{16,80}$/.test(requestId),400,"无效的标签请求标识");
  const life=tabRequestLifetime(event);
  const authorize=privateHttpBrowserAuthority(who,life.signal,allowed,true);
  try{
    check(await authorize(),403,"原浏览器请求的权限已变化");
    const workdir=await cwd();
    life.signal.throwIfAborted();
    const browser=await engine.browsers.get(profileKey,life.signal,undefined,authorize);
    life.signal.throwIfAborted();
    const runtimeAdmission=pool.runtime({owner:profileKey,profile:profileKey,scope:tabScope("human-browser",who.user.id,scope),
      request:requestId||id(),signature:tabScope(JSON.stringify(args)),authorize});
    return await browser.execute(viewOwner,workdir,args,life.signal,[],{
      runtimeAdmission,used:async()=>{},opened:async()=>{},
    });
  }finally{life.done();}
}

type TaskBrowserPolicy = {
  lifetime?:()=>ReturnType<typeof tabRequestLifetime>;
  canOperate: boolean;
  canViewLive: (principal: Principal) => boolean | Promise<boolean>;
  canControlLive: (principal: Principal) => boolean | Promise<boolean>;
};

async function taskChromeRoute(
  who: Principal,
  employee: Employee,
  task: Task,
  sub: string | undefined,
  method: string,
  a: Obj,
  policy: TaskBrowserPolicy,
) {
  const { engine } = app(), user = who.user;
  check(!employee.deleting, 409, "正在删除这位热心市民，请稍候");
  if (task.execution?.localBrowser) {
    if (sub === "tabs" && method === "GET") {
      return {
        connected: false,
        localBrowser: true,
        clientName: task.execution.browserClientName || task.execution.clientName || "",
        browser: "",
        tabs: [],
        totalTabs: 0,
        scope: "task",
        canControl: policy.canOperate,
      };
    }
    check(false, 400, "此任务使用本机浏览器，请在本机 Chrome 中查看和操作");
  }
  const profile = await employee.profile();
  const profileKey = engine.browserProfileKey(profile.ownerId);
  if (sub === "tabs" && method === "GET") {
    const peeked = engine.browsers.peek(profileKey);
    if (peeked) peeked.protectTab ||= (tag) => engine.taskTabs.protect(tag);
    return { ...(await taskBrowserTabs(peeked, task, engine.taskTabs)), canControl: policy.canOperate };
  }
  if (sub === "open" && method === "POST") {
    check(policy.canOperate, 403, "仅任务发起人、热心市民归属用户、群主或管理员可操作此任务浏览器");
    const taskSession=():Session=>({
      id: task.computerSession || task.workSession || `task-view:${task.id}`,
      title: task.title || task.text || "任务浏览器",
      cwd: task.cwd || profile.cwd,
      taskId: task.id,
      employeeId: employee.employeeId,
      ownerId: profile.ownerId,
      createdAt: task.createdAt || Date.now(),
    });
    const pool=engine.browsers.tabPool;
    if(!pool){
      const browser=await engine.browsers.get(profileKey);
      check(!employee.deleting,409,"正在删除这位热心市民，请稍候");
      browser.protectTab ||= (tag)=>engine.taskTabs.protect(tag);
      return await openTaskBrowserTab(browser,taskSession(),engine.taskTabs,a.url);
    }
    check(typeof a.requestId==="undefined" || typeof a.requestId==="string" && /^[a-zA-Z0-9_-]{16,80}$/.test(a.requestId),400,"无效的标签请求标识");
    // Cold private-browser startup is itself a resource wait. Install this
    // HTTP caller's lifetime and the original scope guard before joining it.
    // A disconnected or revoked caller must not cause a later native spawn.
    const lifetime=policy.lifetime!();
    const authorize=async()=>{
      if(lifetime.signal.aborted)return false;
      const principal=await app().auth.resolveHash(who.hash);
      if (!principal || principal.user.id!==user.id || principal.user.disabled || employee.deleting || employee.resetting) return false;
      const [now,bot]=await Promise.all([employee.findTask(task.id),employee.profile()]);
      return !!now && now.createdAt===task.createdAt && now.status===task.status && now.revision===task.revision && !now.execution?.localBrowser &&
        (now.computerSession||now.workSession)===(task.computerSession||task.workSession) &&
        bot.ownerId===profile.ownerId && (await policy.canControlLive(principal)) && !lifetime.signal.aborted;
    };
    try {
      check(await authorize(),403,"原浏览器请求的权限或任务已变化");
      lifetime.signal.throwIfAborted();
      const browser=await engine.browsers.get(profileKey,lifetime.signal,undefined,authorize);
      lifetime.signal.throwIfAborted();
      check(!employee.deleting,409,"正在删除这位热心市民，请稍候");
      browser.protectTab ||= (tag)=>engine.taskTabs.protect(tag);
      return await openTaskBrowserTab(browser,taskSession(),engine.taskTabs,a.url,{
        pool,profile:profileKey,actor:user.id,request:a.requestId || id(),signal:lifetime.signal,authorize,
      });
    } finally { lifetime.done(); }
  }
  if ((sub === "live" || sub === "screenshot" || sub === "control") && method === "POST") {
    if (sub === "control") {
      check(policy.canOperate, 403, "仅任务发起人、热心市民归属用户、群主或管理员可操作此任务浏览器");
    }
    const browser = engine.browsers.peek(profileKey);
    check(browser && browser.bridge.status().connected, 400, "热心市民的浏览器尚未启动或已断开，请刷新标签页");
    browser!.protectTab ||= (tag) => engine.taskTabs.protect(tag);
    const allowed = await taskBrowserTabs(browser, task, engine.taskTabs);
    const tabTag = String(a.tabTag || "");
    check(tabTag && allowed.tabs.some((tab) => tab.tag === tabTag), 404, "该标签页不属于当前任务或已关闭，请刷新标签页");
    if (sub === "live") {
      return await (await employeeLive(employee.employeeId)).ticket(who, tabTag, {
        canUse: policy.canViewLive,
        canControl: policy.canControlLive,
      });
    }
    if (sub === "screenshot") return await browserScreenshot(browser!, "employee-view:" + user.id, tabTag);
    return await browserControl(browser!, "employee-view:" + user.id, a);
  }
  check(false, 404, "Task browser route not found");
}

/** 群聊 (groups.ts). Reading is open to every user in the group; changing anything needs a non-viewer account. */
async function groupRoute(path: string[], method: string, a: Obj, who: Principal, query: URLSearchParams, origin?: string, lifetime?: TaskBrowserPolicy["lifetime"]) {
  const { engine, store } = app(), groups = engine.groups, user = who.user;
  if (path[1]) check(!await store.object(BOT_ARCHIVE, path[1]), 404, "该群聊已归档");
  if (path.length === 1 && method === "GET") return await groups.list(user);
  if (path[1] === "directory" && method === "GET") return await groups.directory();
  // Marking read is reading: read-only accounts may do it.
  if (path[2] === "read" && path.length === 3 && method === "POST") {
    const group = await groups.mine(user, path[1]);
    check(a.through === undefined || (Number.isSafeInteger(a.through) && a.through >= 1), 400, "Invalid through");
    const seq = await store.markRead(user.id, group.session, a.through);
    const unread = a.through !== undefined ? await store.unread(user.id, group.session, { readSeq: seq }) : 0;
    return { seq, unread };
  }
  const leaving = method === "POST" && path.length === 5 && path[2] === "users" && path[3] === user.id && path[4] === "delete";
  const groupTaskBrowserRead =
    method === "POST" &&
    path[2] === "tasks" &&
    path[5] === "chrome" &&
    (path[6] === "live" || path[6] === "screenshot") &&
    path.length === 7;
  if (method !== "GET" && !leaving && !groupTaskBrowserRead) check(user.role !== "viewer", 403, "只读账号不能在群聊中操作");
  if (path.length === 1 && method === "POST") return await groups.create(user, a);
  const id = path[1];
  if (path.length === 2 && method === "GET") return await groups.view(await groups.mine(user, id), user);
  if (path.length === 3 && path[2] === "update" && method === "POST") return await groups.update(user, id, a);
  if (path.length === 3 && path[2] === "delete" && method === "POST") return await groups.remove(user, id);
  if (path[2] === "messages" && path.length === 3) {
    const group = await groups.mine(user, id);
    if (method === "GET") {
      const topicTaskId = query.get("topicTaskId");
      const employeeId = query.get("employeeId");
      const fullExport = !query.has("limit") && !query.has("before") && !query.has("after");
      const scoped = topicTaskId !== null
        ? await groups.topicMessages(group, topicTaskId)
        : employeeId !== null
          ? await groups.employeeMessages(group, employeeId)
          : undefined;
      const page = await chatHistory(store, group.session, query, scoped);
      const [view, { taskStatus, taskMeta }] = await Promise.all([
        groups.view(group, user),
        groups.taskInfo(group, page.messages),
      ]);
      const isAdmin = user.role === "admin";
      const employeeOwners = new Map((view.employees || []).map((p) => [p.id, p.ownerId]));
      const rawMessages = fullExport ? page.messages : (await chatVersionIndex(store, group.session, page.messages, scoped)).map(slimMessage);
      const messages = isAdmin
        ? rawMessages
        : rawMessages.map((m) => {
            const ownerId = m?.author?.kind === "employee"
              ? (employeeOwners.get(m.author.id) ?? "__unknown__")
              : m?.author?.kind === "user"
                ? m.author.id
                : undefined;
            return redactMessageForViewer(user.role === "viewer" && ownerId !== user.id && (m.deliveryVersion || m.deliveryVersionHistory)
                ? { ...m, deliveryVersion: undefined, deliveryVersionHistory: undefined, deliveryVersionSettled: undefined, chatVersionPeers:undefined, chatVersionManifest:undefined,chatVersionAlias:undefined } : m, false, { ownerId, viewerId: user.id });
          });
      return { ...page, messages, group: view, taskStatus, taskMeta };
    }
    if (method === "POST") {
      const cmd = newCommand(typeof a.text === "string" ? a.text : "");
      const newAlone = Boolean(cmd && !cmd.rest && !a.images?.length && !a.files?.length);
      if (!newAlone) await engine.tokenBudget.assertCanInvoke();
      const input = await inputMessage({ text: typeof a.text === "string" ? a.text : "", images: a.images, files: a.files, quoteSeq: a.quoteSeq }, store, group.session, user.id);
      // Materialization generates a new local path per upload. Bind retries to the original attachment payload.
      const attachmentHash = a.clientMessageId && (a.images?.length || a.files?.length)
        ? createHash("sha256").update(JSON.stringify([a.images || [], a.files || []])).digest("hex") : undefined;
      return await groups.send(user, id, { ...input, attachmentHash, clientMessageId: a.clientMessageId, topicTaskId: a.topicTaskId, taskRefs: a.taskRefs });
    }
  }
  if (path[2] === "users") {
    if (path.length === 3 && method === "POST") { await groups.addUsers(user, id, Array.isArray(a.userIds) ? a.userIds : []); return { ok: true }; }
    if (path.length === 5 && path[4] === "admin" && method === "POST") return await groups.setAdmin(user, id, decodeURIComponent(path[3]), a.admin);
    if (path.length === 5 && path[4] === "delete" && method === "POST") return await groups.removeUser(user, id, path[3]);
  }
  if (path[2] === "employees") {
    if (path.length === 3 && method === "POST") { await groups.addEmployee(user, id, a.employeeId); return { ok: true }; }
    if (path.length === 5 && path[4] === "delete" && method === "POST") return await groups.removeEmployee(user, id, path[3]);
    if (path.length === 5 && path[4] === "admin-edit" && method === "POST") {
      return await groups.setEmployeeAdminEdit(user, id, decodeURIComponent(path[3]), a.allowAdminEdit);
    }
    if (path.length === 5 && path[4] === "principles") {
      const employeeId = decodeURIComponent(path[3]);
      if (method === "GET") {
        const access = await groups.employeeCapabilitiesAccess(user, id, employeeId);
        check(access.canEdit, 403, access.deniedMessage);
        return { canEdit: access.canEdit, instruction: access.profile.instruction || "", instructionItems: access.profile.instructionItems };
      }
      if (method === "POST") return await groups.updateEmployeePrinciples(user, id, employeeId, a.instruction, a.instructionItems, a.expectedInstructionItems);
    }
    if (path.length >= 5 && ["capabilities", "skills", "mcp"].includes(path[4])) {
      const employeeId = decodeURIComponent(path[3]);
      const access = await groups.employeeCapabilitiesAccess(user, id, employeeId);
      const subPath = path.slice(4);
      const result = await employeeCapabilities(access.employee, user, method, subPath, a, {
        origin,
        sessionHash: who.hash,
        oauth: engine.mcpOAuth,
        onMcpChanged: (empId) => engine.invalidateEmployeeMcp(empId),
        groupAccess: { canEdit: access.canEdit, deniedMessage: access.deniedMessage },
      });
      if (!access.isOwner && method === "POST") {
        const actionLabel =
          subPath[0] === "mcp" && subPath.length === 1
            ? "更新了"
            : subPath[0] === "mcp" && subPath[1] === "oauth" && subPath[2] === "revoke"
              ? "清除了 OAuth 授权并更新了"
              : subPath[0] === "skills" && subPath[1] === "upload"
                ? "上传更新了"
                : subPath[0] === "skills" && subPath[2] === "delete"
                  ? "移除了"
                  : "";
        if (actionLabel) {
          await groups.notifyCapabilityChange(id, user.id, access.profile.name, actionLabel).catch(() => {});
        }
      }
      return result;
    }
  }
  if (path[2] === "tasks" && path.length === 3 && method === "GET") {
    const result = await groups.tasks(user, id);
    return query.get("stepSummaries") === "1" ? { ...result, members: result.members.map((member) => ({ ...member, tasks: member.tasks.map(query.get("chatSummaries") === "1" ? chatTaskSummary : withoutStepOutputs) })) } : result;
  }
  if (path[2] === "tasks" && path[3] === "search" && path.length === 4 && method === "GET") {
    const q = String(query.get("q") || "");
    const rawStatus = String(query.get("status") || "all");
    const status = (["all", "active", "attention", "waiting", "ended"].includes(rawStatus) ? rawStatus : "all") as TaskSearchStatusFilter;
    const memberId = String(query.get("memberId") || "") || undefined;
    const limit = Math.min(Math.max(1, Number(query.get("limit")) || 50), 100);
    const includeSilent = query.get("includeSilent") === "1";
    return await groups.searchTasks(user, id, q, { status, memberId, limit, includeSilent });
  }
  if (path[2] === "tasks" && path.length === 5) {
    if (method === "GET") return await groups.task(user, id, path[3], path[4]);
    if (method === "POST") {
      if (["resume", "redispatch", "annotate"].includes(String(a.action || "")) && !isReportSave(a)) {
        await engine.tokenBudget.assertCanInvoke();
      }
      return await groups.controlTask(user, id, path[3], path[4], a);
    }
  }
  if (path[2] === "tasks" && path[5] === "chrome" && path.length <= 7) {
    const access = await groups.taskBrowserAccess(user, id, path[3], path[4]);
    const empId = access.employee.employeeId;
    const tid = access.task.id;
    return await taskChromeRoute(who, access.employee, access.task, path[6], method, a, {
      canOperate: access.canOperate,
      lifetime,
      canViewLive: async (p) => {
        try {
          await groups.taskBrowserAccess(p.user, id, empId, tid);
          return true;
        } catch {
          return false;
        }
      },
      canControlLive: async (p) => {
        try {
          return (await groups.taskBrowserAccess(p.user, id, empId, tid)).canOperate;
        } catch {
          return false;
        }
      },
    });
  }
  if (path[2] === "tasks" && path[5] === "credential" && path.length === 6 && method === "POST") {
    const access = await groups.taskCredentialAccess(user, id, path[3], path[4]);
    return await submitTaskCredential({
      engine,
      employee: access.employee,
      taskId: access.task.id,
      actor: { id: user.id, username: user.username, role: user.role },
      input: a,
      echoChatReply: false,
      groupMode: true,
    });
  }
  if (path[2] === "cancel" && method === "POST") return await groups.cancel(user, id, String(a.employeeId || ""));
  throw createError({ statusCode: 404, statusMessage: "Group route not found" });
}
