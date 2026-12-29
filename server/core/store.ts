import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import * as localFs from "node:fs/promises";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Db, Sqlite, type Dialect } from "./db";
import { ForegroundCommitAdmission } from "./foreground-commit-admission";
import { cloudEnabled, cloudFor, within, type CloudRuntime } from "./cloud";
import { Files } from "./files";
import type { FileRef } from "./attachments";
import type { PreviewRef } from "./previews";
import { promptRoute } from "./prompt-route";
import { removeMatterMembership } from "./matters";
import { assert, id, type Obj } from "./util";
import { quoteOf, type ChatAuthor, type ChatQuote, type ChatTaskRef } from "../../shared/chat-quote";
import type { RequestUsage, UsageCounts, UsageScope, OutputLengthDiagnostic } from "./request-usage";
import type { Task } from "./employee";
import type { BotShare } from "./bot-sharing";

/** Pin the original receipt's ordered task identities at user submission.
 * Status badges may legitimately refresh; never hash an abbreviated preview. */
export function quoteOrderDigest(row:Readonly<Message>){
  if(row.role!=="assistant"||!row.tasks||row.tasks.length<2)return undefined;
  return createHash("sha256").update(JSON.stringify([row.seq,row.role,row.at,row.text,row.displayText,row.tasks.map(t=>[t.id,t.title])])).digest("hex");
}

export const CODING_ADVISER_GATE_KIND = "coding-adviser-gate-v1";

type UsageRow = UsageScope & UsageCounts & {
  at?: number;
  model?: string;
  teamId?: string;
  providerScope?: "system" | "user";
  providerUserId?: string;
  provider?: string;
  scene?: string;
  reportedNanos?: number;
  estimatedNanos?: number;
  usageComplete?: boolean;
};
export type UsageDimension = "task" | "employee" | "user" | "group" | "model" | "scene";
export type UsageSortKey = "created" | "total" | "cost" | "n" | "cacheRate" | "last";
export type UsageQueryFilter = {
  userId?: string;
  employeeId?: string;
  groupId?: string;
  model?: string;
  scene?: string;
  from?: number;
  to?: number;
  providerScope?: "system" | "user";
};
export type UsageBreakdownRow = UsageTotals & {
  key: string;
  provider?: string;
  providerScope?: "system" | "user";
  first: number;
  last: number;
  distinctTasks: number;
  distinctEmployees: number;
  distinctUsers: number;
  hasSystemScope?: boolean;
  hasUserScope?: boolean;
};
export type UsageTrendPoint = UsageTotals & {
  at: number;
  hasSystemScope?: boolean;
  hasUserScope?: boolean;
};
export type DailyTokenUsageTotals = {
  total: number;
  missingUsage: number;
  reportedNanos: number;
  estimatedNanos: number;
  totalCostNanos: number;
  unknownCost: number;
};
export type UsageTotals = ReturnType<typeof usageTotals>;
export type EmployeeMetaRow = {
  id: string;
  ownerId: string;
  name: string;
  createdAt: number;
};
export type UserBotLimitsRecord = {
  userId: string;
  canCreateBot: number | null;
  maxBots: number | null;
  defaultBotProvisioned: boolean;
  updatedAt: number;
};
const usageFields = ["input", "output", "cacheRead", "cacheWrite", "total"];
const feeFields = ["reportedNanos", "estimatedNanos"];
const usageTotals = (row?: Obj) => ({
  n: Number(row?.n) || 0, input: Number(row?.input) || 0, output: Number(row?.output) || 0,
  cacheRead: Number(row?.cacheRead) || 0, cacheWrite: Number(row?.cacheWrite) || 0, total: Number(row?.total) || 0,
  cost: {
    reportedUsd: row?.reportedNanos == null ? null : Number(row.reportedNanos) / 1e9,
    estimatedUsd: row?.estimatedNanos == null ? null : Number(row.estimatedNanos) / 1e9,
    unknown: Number(row?.unknownCost) || 0,
    missingPrice: row?.missingPrice != null
      ? Number(row.missingPrice) || 0
      : Math.max(0, (Number(row?.unknownCost) || 0) - (Number(row?.missingUsage) || 0)),
    missingUsage: Number(row?.missingUsage) || 0,
  },
});
function inferUsageScene(rawScene: unknown, task: string): string {
  if (typeof rawScene === "string" && rawScene.trim()) return rawScene.trim().slice(0, 64);
  if (task === "__memory_audit__") return "memory-audit";
  if (task === "__town_drama__") return "town-drama";
  if (task === "__thoughts__") return "legacy-thoughts";
  if (task === "__narrator__") return "narrator";
  if (task === "__group_intent__") return "group-intent";
  if (task === "__trigger_script__") return "trigger-script";
  return "";
}
function inferUsageProvider(rawProvider: unknown, rawModel: unknown): string {
  if (typeof rawProvider === "string" && rawProvider.trim()) return rawProvider.trim().slice(0, 128);
  if (typeof rawModel !== "string" || !rawModel.trim()) return "";
  const stripped = rawModel.startsWith("user:") ? rawModel.slice(5) : rawModel;
  const slash = stripped.indexOf("/");
  return (slash > 0 ? stripped.slice(0, slash) : stripped).slice(0, 128);
}
function extractUsageColumnMeta(row: { providerScope?: unknown; provider?: unknown; scene?: unknown; model?: unknown; task?: unknown }) {
  const taskVal = typeof row.task === "string" ? row.task : "";
  const providerScope: "system" | "user" =
    row.providerScope === "user" || row.providerScope === "system"
      ? row.providerScope
      : typeof row.model === "string" && row.model.startsWith("user:")
        ? "user"
        : "system";
  const provider = inferUsageProvider(row.provider, row.model);
  const scene = inferUsageScene(row.scene, taskVal);
  return { providerScope, provider, scene };
}
export function isTaskControlEcho(m: Readonly<Message>) {
  if (m.role !== "user") return false;
  if (m.taskControlEcho) return true;
  // Older panel replies lacked a marker. Only recognize standalone review
  // commands on an unattributed echo quoting the very same task. Real chat
  // submissions carry an actor, even when they quote the identical card.
  return !m.actorId && !m.clientMessageId && !m.group && !m.newTask && !m.taskRefs?.length &&
    !m.images?.length && !m.files?.length && !!m.topicTaskId && m.quote?.role === "assistant" &&
    m.quote.taskId === m.topicTaskId && /^(?:重试复核|继续补证|修改回复|重新核查)$/.test(m.text || "");
}

/** Unread counts stop here (the badge shows 99+). */
export const UNREAD_MAX = 100;
/**
 * Whether an assistant message counts toward unread badges:
 * - Excludes system notices, intermediate tool-call turns (even with narration), and progress cards without a version or delivery.
 * - Matches visible chat replies (`text` / `delivery` / `images`).
 */
export function isUnreadAssistantMessage(m: Partial<Message> | undefined): boolean {
  if (!m || m.role !== "assistant" || m.notice) return false;
  if (Array.isArray(m.calls) && m.calls.length > 0 && !m.delivery) return false;
  if (m.progress && !m.delivery && !m.deliveryVersion) return false;
  return Boolean(m.text?.trim() || m.delivery || m.images?.length);
}
export function isUnreadMessage(m: Partial<Message> | undefined, user: string): boolean {
  if (!m || m.notice) return false;
  if (m.role === "assistant") return isUnreadAssistantMessage(m);
  return m.role === "user" && !!m.author && m.actorId !== user;
}
export const DYNAMIC_PROMPTS_KIND = "dynamic-prompts";
export const TASK_BRIEF_KIND = "task_brief";
export const taskRequirementKind = (taskId:string) => "task-requirements-v1:" + taskId;
export const REVIEW_MEMORY_KIND = "task-review-memories";
export const REVIEW_LEDGER_KIND = "task-review-ledger";
export const MSG_UPDATES_KIND = "msg-updates";
export type MessageUpdatesRecord = { rev: number; entries: { seq: number; rev: number }[] };
export type DynamicPromptRecord = {
  completionHintFrame?:string;
  progressiveQueryDispatch?: boolean | 2;
  snapshots: Record<string, Message[]>;
  sections?: import("./prompt").DynamicSections;
  latest?: string;
};
export type EmptyKind = "silent_thinking" | "zero_output";
export type MessageDiagnostics = {
  deliveryReview?: import("./review-requests").ReviewAttempt[];
  modelElapsedMs?: number;
  browserLoad?: import("./browser-capacity").BrowserSample;
  attempts: number;
  emptyRetries?: number;
  emptyKind?: EmptyKind;
  retryLatencyMs?: number;
  finishReason?: string;
};
export type Part = { type: string; [key: string]: any };
/** Host-rendered optional context inside a task input, never granting access. */
export type TaskInputProjection = {
  start: number; end: number; taskIds?: string[];
  quote?: { session: string; seq: number; generation: string };
};

export type Message = {
  /** Host-only markers for a DM sent from Vega and a tool's reviewable settings receipt. */
  webControl?: boolean;
  vegaControl?: import("./vega-control").ControlCard;
  /** Host-selected visual for this assistant reply. Not a file or model input. */
  sticker?: import("../../shared/employee-stickers").ChatSticker;
  /** Validated 2–3 short bubble segments for casual private chat replies; canonical `text` remains authoritative. */
  bubbleParts?: string[];
  /** ACP repair metadata; absent for previously cached receipts. Indices are 1-based. */
  acpRejected?: number[] | "all";
  /** Model-only citation label for new parallel observations. Old prompt prefixes stay unchanged. */
  batchReceiptV1?: "main" | "phase";
  seq?: number;
  role: string;
  text?: string;
  displayText?: string;
  /** Host echo of an already applied task-panel action. Visible in chat only. */
  taskControlEcho?: true;
  /** Authoritative labels and keys for a clicked task answer; old/free-text replies omit this. */
  assistChoice?: import("../../shared/task-assist").ChoiceReceipt;
  /** Host-owned provenance; API inputs never set it. Dynamic context exists only in request views. */
  runtime?: "dynamic" | "steer" | "turn_aborted";
  actorId?: string;
  clientMessageId?: string;
  clientMessageHash?: string;
  /** Host-generated identity for task notifications, never a user's retry ID. */
  taskNoticeId?: string;
  /** Taken at send time, before a later /tag can affect this request. */
  taskTag?: string;
  tagCommand?: string;
  /** Only the matching live choice may be answered from this notice. */
  decisionSeq?: number;
  /** Immutable snapshot offered to a human; not an execution or approval grant. */
  interimVersion?: string;
  deliveryVersion?: import("../../shared/delivery-version-history").DeliveryVersionRef;
  /** Host-owned requirement interpretation identity; never accepts a user/tool-provided version. */
  requirementNoticeVersion?: import("../../shared/chat-version-cards").RequirementNoticeVersion;
  /** API-only projection of version peers from the same already-authorized source chat. */
  chatVersionPeers?: import("../../shared/chat-version-cards").ChatVersionPeer[];
  chatVersionManifest?: import("../../shared/delivery-version-history").DeliveryVersionRef[];
  chatVersionAlias?:string;

  /** Historical non-final delivery versions merged in place inside one chat message. */
  deliveryVersionHistory?: import("../../shared/delivery-version-history").DeliveryVersionEntry[];
  /** True once the deliverable version family has settled (e.g., final delivery published). */
  deliveryVersionSettled?: boolean;
  /** Timestamp (ms) when this message row was last updated in place. */
  updatedAt?: number;
  /** The full content stays in the authorized task until the reader requests it. */
  inlineReport?: "report" | "evidence" | "shown";
  /** Only this initial excerpt is replaced when the reader expands the report. */
  excerptLength?: number;
  /** Server-resolved execution device for a private chat, never supplied by user/tool JSON. */
  chatClientId?: string;
  /** Originating desktop client ID (disambiguation hint when hybrid-routing across multiple clients). */
  senderClientId?: string;
  /** Host-owned immutable expanded tool observation; never a file path. */
  reviewEvidence?: import("./review-evidence-store").ReviewEvidencePointer;
  privateResultRef?: string;
  skillReplayHash?: string;
  retiredContextReceipt?: true; // Durable raw receipt, excluded from model replay after retirement.
  historicalRead?: true; // Host-set: reading archived messages is not fresh work.
  taskInput?: { projections?: TaskInputProjection[]; frameReferenceV1?: true; artifactVersions?: Record<string, string>; answer?: string; handoff?: string; handoffRevision?: number; quoteSeq?: number };
  quote?: ChatQuote;
  taskRefs?: ChatTaskRef[];
  /** Host-bound current matter selection for a normal BOT reply. Never raw client proof. */
  matterReply?: import("./matters").MatterReplyBinding;
  /** A submitted reference could not be authenticated at send time; never fall back to an older topic. */
  taskRefUnavailable?: true;
  tasks?: { id: string; title: string; status: string }[];
  /** Host-offered one-click follow-up actions on chat replies (never trusted from model prose). */
  quickActions?: { label: string; command: string; tone?: "primary" | "default" }[];
  delivery?: boolean;
  /** Host-provided quality of this delivery, independent of the task lifecycle status. */
  deliveryQuality?: "full" | "partial";
  /** New true host receipt: strip only its exact machine tail from model history, not stored/UI text. */
  hostDeliveryTailV1?: true;
  deliveryReviewStatus?: import("../../shared/delivery-review-mode").DeliveryReviewStatus;
  deliveryReviewReason?: string[];
  /** Host-set task conclusion marker on delivery/failure messages ("success" | "failed"); absent on waiting/approval prompts. */
  conclusion?: "success" | "failed";
  /** Host-set marker indicating a successful task delivery also produced a full deliverable document. */
  hasDeliverable?: boolean;
  /** Group chat (groups.ts): who said it, in the group's own session. */
  author?: ChatAuthor;
  /**
   * Group chat relay depth: 0 for a user's message, n for the n-th employee turn handed on by @mentions since then.
   * In a member's own group session (role user) also the group message it answers (seq) and who sent it.
   */
  hop?: number;
  /** Group timeline links; replyToSeq is the turn's source, even when there is no visible quote. */
  topicTaskId?: string;
  replyToSeq?: number;
  /** Set exclusively by the group host. Text in model replies and task receipts has no dispatch authority. */
  groupEvent?: "reply" | "receipt" | "delegation";
  groupChoice?: import("./group-choice").GroupChoice;
  groupSelection?: { seq:number; key:string }; // Resolved by the group host, never accepted from a client.
  delegation?: { targetId: string; requestSeq: number };
  group?: { dispatch?: import("./group-dispatch").GroupDispatch; groupId: string; name: string; seq: number; from: { kind: "user" | "employee"; id: string; name: string }; byOwner: boolean; topicTaskId?: string; bulletinHash?: string; sourceSeqs?: number[]; sourceGeneration?: string };
  /** A group notice from the system (member joined/left, relay limit reached). */
  notice?: boolean;
  /** Legacy divider: the model context of this session starts after it (context.ts sinceNewSession). */
  newSession?: boolean;
  /** /new: user explicitly requested a new independent task while keeping the conversation context. */
  newTask?: boolean;
  /** Host-resolved prior human input for an explicit correction in this DM. */
  independentRequestSeq?: number;
  /** A task milestone the executing session chose to tell the user (task_progress tellUser). */
  progress?: boolean;
  /** Step output is a separate card, not a group instruction to dispatch mentions. */
  stepOutput?: boolean | { step: number; label: string; explicitLabel?: boolean; revisionFamily?: string; index?: number; at?: number; text?: string; files?: FileRef[]; preview?: PreviewRef };
  /** Static web preview attached to a delivery message. */
  preview?: PreviewRef;
  /** Host-recorded scene of an assistant tool batch, never inferred from model or call arguments. */
  toolScene?: string;
  /** Host-frozen policy for this task_complete batch, never supplied by a provider or tool argument.
   * Older attempts without this field retain the default (review enabled). */
  deliveryReviewEnabled?: boolean;
  deliveryReviewMode?: import("../../shared/delivery-review-mode").DeliveryReviewMode;
  /** Host-frozen opt-in, absent in older and disabled submissions. */
  experimentalCausalChain?: true;
  /** Host-owned link to the delegating assistant message in this session (survives task suspension). */
  agentPhase?: AgentPhase;
  codingAdvice?: {role: "planner" | "verifier"; status: "planned" | "needs_recon" | "reviewed" | "gaps" | "unavailable"; scope: string; designRevision?: number; planArchive?: string; findings?: import("./coding-design").Finding[]; phaseSession?: string; startMsgSeq?: number};
  adviserFailure?: true; // Host-owned terminal technical failure; not a question or a delivery.
  codingGate?: true; // host refusal: proposed batch was not executed
  coverageRecorded?: boolean;
  consultation?: import("./task-advisors").Consultation;
  phaseWork?: import("./async-coordinator").Work;
  /** Host-only reference to a successful tool receipt in this specific child run. */
  phaseObservation?: number;
  phaseReturned?: boolean;
  /** Host delivery, kept in the model history but never treated as a new request. */
  backgroundReceipt?: boolean;
  /** Host-owned job outcomes, never parsed from command stdout. */
  backgroundJobs?: import("./background-result").JobOutcome[];
  /** Structured process metadata from the tool's return value (stdout cannot forge it). */
  commandReceipt?: { scope?: import("./coding-receipt-scope").ShellScope; git?: import("./coding-receipt-scope").GitObject; job?: number; identity?: string; running?: true; exit?: number };
  cliActivity?: { steps: { action: string; detail: string; exitCode?: number }[]; omitted: number };
  thinking?: string;
  signature?: string;
  opaque?: any[];
  calls?: Call[];
  callId?: string;
  name?: string;
  /** blobId: attachments and normal tool images in SQLite; path/url: a Chrome screenshot file (see Files). */
  images?: { mime: string; data?: string; blobId?: string; path?: string; url?: string }[];
  /** Native video references injected transiently into model request views when the target model supports video. */
  videos?: { mime: string; data?: string; blobId?: string; path?: string; url?: string; name?: string; size?: number }[];
  /** Attached non-image files (stored as blobs; see attachments.ts for how a run gets them on disk). */
  files?: FileRef[];
  error?: boolean;
  model?: string;
  usage?: any;
  finishReason?: string;
  diagnostics?: MessageDiagnostics;
  /** Host-only numeric evidence for a provider length-aborted turn, not model text. */
  providerOutputLength?: OutputLengthDiagnostic;
  at?: number;
};
export type Call = { id: string; name: string; arguments: Record<string, any> };
/** Host-owned binding to the saved single task_complete call; never model supplied. */
export type AdaptiveReviewCallBinding = {seq:number;callId:string;digest:string};
export function adaptiveReviewPendingValue(jobId:string) {
  return {ok:true,code:"delivery_review_pending",jobId,next:"当前稿件已保留并进入独立后台复核，尚未最终交付。请结束本轮，不重复执行。"};
}

export type Session = {
  novaChecks?: string[];
  id: string;
  title: string;
  cwd: string;
  model?: string;
  scene?: string;
  stageSource?: string;
  taskId?: string;
  rsiWork?: true;
  /** Immutable owner grant, including on child phase sessions. Never accepted from tool arguments. */
  rsiGrant?: string;
  /** Recurring Schedule Template ID when `taskId` is a per-run child task; preserved in token_usage so pruned runs stay merged. */
  scheduleTemplateId?: string;
  employeeId?: string;
  localAgent?: boolean;
  /** 浏览器位置与执行位置解耦：只有用本机浏览器时才为 true。 */
  localBrowser?: boolean;
  /** 托管真正 Chromium 的客户端；可以与文件系统执行端不是同一台。 */
  browserClientId?: string;
  localPlatform?: string;
  clientId?: string;
  clientName?: string;
  /** Preferred online client for hybrid execution disambiguation (set from originating desktop client). */
  preferredClientId?: string;
  executionCwds?: Record<string, string | undefined>;
  readOnly?: boolean;
  ownerId?: string;
  readerIds?: string[];
  /** Member-specific DM. Never interchangeable with the BOT owner's personal session. */
  botUserId?: string;
  /** Only present if this owner DM was created during a group migration. */
  botMigrationId?: string;
  /** A group chat's own session (no employee), or a member employee's session inside that group. */
  groupId?: string;
  /** Originating group id when a task work/computer/phase session was dispatched from a group chat (kept distinct from groupId). */
  taskGroupId?: string;
  /** Isolated computer session created by task_relay_computer. */
  relayComputer?: boolean;
  /** Legacy data only; ignored by the execution engine. */
  sceneStack?: SceneFrame[];
  /** Frozen OpenAI-compatible prompt cache key. */
  promptCacheKey?: string;
  hotFallback?: { scene: string; primary: string; model: string; until: number };
  frozenPrefixLayout?: number;
  /** Frozen stable system prefix for this session (including Epic BOOST if it was on at start). */
  frozenSystem?: string;
  /** Version stamp of `frozenSystem`; mismatch triggers a single one-time prefix upgrade. */
  frozenSystemVersion?: number;
  boostFrozen?: boolean;
  /** Persisted before a run; a restart can mark an interrupted turn even without pending tool calls. */
  turnInProgress?: boolean;
  frozenPrinciples?: string;
  appuseFrozen?: boolean;
  phaseToolsFrozen?: string[];
  /** New browser specialists advertise the existing open/goto query argument. */
  navigationQueryV1?: true;
  /** Last prompt reference of the read-only conversation prefix. Local receipts start after it. */
  checkpointSeq?: number;
  /** Fixed when the task session is created. Never change a cached tool prefix mid-task. */
  asyncCoordinator?: boolean;
  /** Frozen model-visible protocol; absent on historical sessions. */
  modelTextV1?: true;
  /** First sequential message rendered as text after inheriting a legacy prefix. */
  modelTextFromSeq?: number;
  /** Only an explicitly configured external CLI may handle coding for this coordinator. */
  codingCli?: "codex" | "antigravity";
  /** Frozen on coordinator work sessions. Old roots can carry a historical, inert #80 stamp. */
  codingAdvisersV1?: true;
  /** Version the protocol per task; existing work keeps its original advisor prompts. */
  codingDesignV2?: true;
  /** Frozen task tool capability. Runtime use also requires the live BOT experiment. */
  alignmentV1?: true;
  progressiveQueryV1?: true;
  /** Frozen only at creation of a new ordinary root work session. */
  adaptiveQueryV2?: true;
  /** Frozen public completion schema. Absence preserves a pre-upgrade coordinator’s tool prefix. */
  explicitReportBodyV1?: true;
  /** Keep the advertised command window stable across restarts, including pre-upgrade sessions. */
  frozenBashYieldSecs?: number;
  advisorRolesFrozen?: import("./task-advisors").AdvisorRole[];
  /** Legacy data only. */
  sceneEnumFrozen?: string[];
  /** Parent session id when this is an isolated specialist or advisor child phase session. */
  phaseParent?: string;
  phaseRole?: "code_agent" | "browser_agent" | "ui_polish_agent" | "planner" | "verifier";
  /** Deterministic per-model advisor session key (shared across planner/verifier when using the same underlying model). */
  advisorThreadKey?: string;
  /** Parent input whose images this advisor thread has already received. */
  advisorImageSeq?: number;
  phaseSeq?: number;
  phaseCallId?: string;
  phaseTask?: string;
  /** Chronological dispatch history when a phase session is invoked once or resumed multiple times. */
  phaseRuns?: PhaseRun[];
  createdAt: number;
};
export type PhaseRun = {
  seq: number;
  gapReviewOnly?:true;
  callId?: string;
  role?: "planner" | "verifier";
  taskSummary?: string;
  resultSummary?: string;
  status?: string;
  startedAt: number;
  endedAt?: number;
  resumed?: boolean;
  startMsgSeq?: number;
  executionTarget?: "cloud" | "client";
  clientId?: string;
  clientName?: string;
};
export type AgentPhase = { seq: number; name: "code_agent" | "browser_agent" | "ui_polish_agent" | "planner" | "verifier"; callId?: string };
export type SceneFrame = { scene?: string; model?: string; resume?: string; agent?: AgentPhase["name"]; phase?: AgentPhase };
/** Schema version kept in settings; a database of another version is refused (no migrations). */
const SCHEMA = 6;
/**
 * The schema for either backend. Only key/indexed columns are VARCHAR on MySQL (index length limits); JSON documents
 * are LONGTEXT, timestamps BIGINT, and MySQL tables use utf8mb4 with binary (case-sensitive, like SQLite) collation.
 */
const EXTRA_INDEXES: ReadonlyArray<readonly [name: string, table: string, sql: string]> = [
  ["sessions_source_updated", "sessions", "CREATE INDEX sessions_source_updated ON sessions(source,updated)"],
  ["sessions_employee_updated", "sessions", "CREATE INDEX sessions_employee_updated ON sessions(employee,updated)"],
  ["sessions_task_updated", "sessions", "CREATE INDEX sessions_task_updated ON sessions(task,updated)"],
  ["sessions_plain_updated", "sessions", "CREATE INDEX sessions_plain_updated ON sessions(employee,task,updated)"],
  ["employee_tasks_employee_created", "employee_tasks", "CREATE INDEX employee_tasks_employee_created ON employee_tasks(employee,created,seq)"],
  ["employee_tasks_employee_active_status", "employee_tasks", "CREATE INDEX employee_tasks_employee_active_status ON employee_tasks(employee,active,status)"],
  ["employee_tasks_employee_active_created", "employee_tasks", "CREATE INDEX employee_tasks_employee_active_created ON employee_tasks(employee,active,created,seq)"],
  ["employee_tasks_employee_schedule", "employee_tasks", "CREATE INDEX employee_tasks_employee_schedule ON employee_tasks(employee,has_schedule,created,seq)"],
  ["employee_tasks_employee_chain", "employee_tasks", "CREATE INDEX employee_tasks_employee_chain ON employee_tasks(employee,chain_id,created,seq)"],
  ["employee_tasks_group_employee", "employee_tasks", "CREATE INDEX employee_tasks_group_employee ON employee_tasks(group_id,employee,created,seq)"],
  ["employee_tasks_template_seq", "employee_tasks", "CREATE INDEX employee_tasks_template_seq ON employee_tasks(employee,schedule_template_id,schedule_run_seq)"],
  ["employee_tasks_top_level", "employee_tasks", "CREATE INDEX employee_tasks_top_level ON employee_tasks(employee,active,schedule_template_id,created,seq)"],
  ["web_sessions_expires", "web_sessions", "CREATE INDEX web_sessions_expires ON web_sessions(expiresAt)"],
  ["web_sessions_user_created", "web_sessions", "CREATE INDEX web_sessions_user_created ON web_sessions(userId,createdAt)"],
  ["token_usage_at", "token_usage", "CREATE INDEX token_usage_at ON token_usage(at)"],
  ["token_usage_user_task_emp", "token_usage", "CREATE INDEX token_usage_user_task_emp ON token_usage(user,at,task,employee)"],
  ["token_usage_at_user_task_emp", "token_usage", "CREATE INDEX token_usage_at_user_task_emp ON token_usage(at,user,task,employee)"],
  ["employee_meta_owner", "employee_meta", "CREATE INDEX employee_meta_owner ON employee_meta(owner_id)"],
  ["token_usage_scope_at", "token_usage", "CREATE INDEX token_usage_scope_at ON token_usage(provider_scope,at)"],
  ["token_usage_user_scope_at", "token_usage", "CREATE INDEX token_usage_user_scope_at ON token_usage(user,provider_scope,at)"],
];
function schema(d: Dialect) {
  const my = d === "mysql", K = my ? "VARCHAR(255)" : "TEXT", T = my ? "LONGTEXT" : "TEXT", I = my ? "BIGINT" : "INTEGER";
  const scopeCol = my ? "VARCHAR(32)" : "TEXT", sceneCol = my ? "VARCHAR(64)" : "TEXT", providerCol = my ? "VARCHAR(128)" : "TEXT";
  const auto = my ? "BIGINT AUTO_INCREMENT PRIMARY KEY" : "INTEGER PRIMARY KEY", table = my ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin" : "";
  return [
    `CREATE TABLE settings(name ${K} PRIMARY KEY,value ${T} NOT NULL)`,
    `CREATE TABLE sessions(id ${K} PRIMARY KEY,data ${T} NOT NULL,updated ${I} NOT NULL,employee ${K},task ${K},owner ${K},source ${K})`,
    "CREATE INDEX sessions_employee ON sessions(employee)",
    "CREATE INDEX sessions_task ON sessions(task)",
    "CREATE INDEX sessions_owner ON sessions(owner,updated)",
    "CREATE INDEX sessions_source ON sessions(source)",
    "CREATE INDEX sessions_updated ON sessions(updated DESC)",
    // seq keeps insertion order for tasks created in the same millisecond.
    `CREATE TABLE employee_tasks(seq ${auto},id ${K} NOT NULL UNIQUE,employee ${K} NOT NULL,active ${I} NOT NULL,created ${I} NOT NULL,data ${T} NOT NULL,status ${K},group_id ${K},chain_id ${K},has_schedule ${I} NOT NULL DEFAULT 0,schedule_template_id ${K},schedule_run_seq ${I},is_silent ${I} NOT NULL DEFAULT 0,has_active_child ${I} NOT NULL DEFAULT 0)`,
    "CREATE INDEX employee_tasks_employee ON employee_tasks(employee,active,created)",
    `CREATE TABLE employee_runs(id ${auto},employee ${K} NOT NULL,task ${K} NOT NULL,data ${T} NOT NULL)`,
    "CREATE INDEX employee_runs_employee ON employee_runs(employee,id)",
    "CREATE INDEX employee_runs_task ON employee_runs(task)",
    // actor/client: the sender's idempotency key (actorId, clientMessageId), copied out of data for an index.
    `CREATE TABLE messages(session ${K} NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,seq ${I} NOT NULL,data ${T} NOT NULL,actor ${K},client ${K},PRIMARY KEY(session,seq))`,
    "CREATE INDEX messages_client ON messages(session,actor,client)",
    `CREATE TABLE folds(session ${K} NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,id ${K} NOT NULL,data ${T} NOT NULL,PRIMARY KEY(session,id))`,
    `CREATE TABLE objects(kind ${K} NOT NULL,id ${K} NOT NULL,data ${T} NOT NULL,PRIMARY KEY(kind,id))`,
    `CREATE TABLE blobs(id ${K} PRIMARY KEY,mime ${K} NOT NULL,data ${my ? "LONGBLOB" : "BLOB"} NOT NULL,created ${I} NOT NULL)`,
    `CREATE TABLE web_users(id ${K} PRIMARY KEY,username ${K} NOT NULL UNIQUE ${my ? "COLLATE utf8mb4_general_ci" : "COLLATE NOCASE"},password ${K} NOT NULL,role ${K} NOT NULL CHECK(role IN ('admin','operator','viewer')),disabled ${I} NOT NULL DEFAULT 0,createdAt ${I} NOT NULL,lastLogin ${I} NOT NULL DEFAULT 0)`,
    `CREATE TABLE web_sessions(hash ${K} PRIMARY KEY,userId ${K} NOT NULL REFERENCES web_users(id) ON DELETE CASCADE,csrf ${K} NOT NULL,createdAt ${I} NOT NULL,expiresAt ${I} NOT NULL)`,
    "CREATE INDEX web_sessions_user ON web_sessions(userId)",
    `CREATE TABLE blob_access(blob_id ${K} NOT NULL REFERENCES blobs(id) ON DELETE CASCADE,session ${K} NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,PRIMARY KEY(blob_id,session))`,
    "CREATE INDEX blob_access_session ON blob_access(session)",
    `CREATE TABLE blob_user_access(blob_id ${K} NOT NULL REFERENCES blobs(id) ON DELETE CASCADE,user ${K} NOT NULL REFERENCES web_users(id) ON DELETE CASCADE,PRIMARY KEY(blob_id,user))`,
    `CREATE TABLE user_bot_limits(user_id ${K} PRIMARY KEY REFERENCES web_users(id) ON DELETE CASCADE,can_create_bot ${I},max_bots ${I},default_bot_provisioned ${I} NOT NULL DEFAULT 0,updated_at ${I} NOT NULL DEFAULT 0)`,
    `CREATE TABLE employee_meta(id ${K} PRIMARY KEY,owner_id ${K} NOT NULL,name ${K} NOT NULL,created_at ${I} NOT NULL)`,
    `CREATE TABLE user_configs(user_id ${K} PRIMARY KEY REFERENCES web_users(id) ON DELETE CASCADE,data ${T} NOT NULL,updated ${I} NOT NULL)`,
    `CREATE TABLE token_usage(id ${auto},user ${K} NOT NULL,at ${I} NOT NULL,data ${T} NOT NULL,task ${K},employee ${K},provider_scope ${scopeCol},scene ${sceneCol},provider ${providerCol})`,
    "CREATE INDEX token_usage_user ON token_usage(user,at)",
    ...EXTRA_INDEXES.map(([, , sql]) => sql),
  ].map((statement) => (statement.startsWith("CREATE TABLE") ? statement + table : statement));
}

/**
 * Resolve the default database path. When VEGA_DB is unset, fall back to VEGA_DATA_DIR/vega.db
 * so archived files stay under the data directory instead of drifting into the workspace CWD.
 */
export function defaultDbPath(env: NodeJS.ProcessEnv = process.env) {
  const explicit = env.VEGA_DB?.trim();
  if (explicit) return explicit;
  const dataDir = env.VEGA_DATA_DIR?.trim();
  return dataDir ? join(dataDir, "vega.db") : "vega.db";
}

/**
 * Read-only fallback `files/` roots for deployments whose VEGA_DB / VEGA_DATA_DIR / VEGA_WORKSPACE_DIR
 * changed across upgrades (so older archived screenshots still resolve without 404).
 */
export function legacyFilesRoots(primaryRoot: string, env: NodeJS.ProcessEnv = process.env) {
  const seen = new Set([resolve(primaryRoot)]);
  const roots: string[] = [];
  const add = (dir?: string) => {
    const trimmed = dir?.trim();
    if (!trimmed) return;
    const candidate = resolve(trimmed, "files");
    if (!seen.has(candidate)) {
      seen.add(candidate);
      roots.push(candidate);
    }
  };
  add(env.VEGA_DATA_DIR);
  add(env.VEGA_WORKSPACE_DIR);
  if (env.VEGA_CLOUD_ISOLATION === "1" && process.platform === "linux") {
    add("/data");
    add("/workspace");
  }
  return roots;
}

/**
 * All persistent state. Every method is async: SQLite runs in a worker thread and MySQL over a pool, so the event loop
 * never waits on the database. Read-modify-write sequences belong in `transaction` (see Db).
 */
export type BlobStoreScope = Pick<Session, "id" | "cwd" | "ownerId" | "employeeId" | "taskId" | "localAgent">;
const BLOB_REF_PREFIX = "vega-blob-ref:v1:";
const BLOB_WORKSPACE_MAX_BYTES = 60 * 1024 * 1024;
export type BlobDiskRef =
  | { store: "files"; size: number }
  | { store: "workspace"; path: string; root: string; size: number; owner?: string };
export type FileStreamSource =
  | { kind: "local"; path: string; size: number }
  | { kind: "cloud"; cloud: CloudRuntime; path: string; size: number };
export type BlobStreamSource =
  | (FileStreamSource & { mime: string })
  | { kind: "buffer"; mime: string; size: number; data: Buffer };
export type ScheduleRunFilter = "notable" | "all" | "delivered" | "silent" | "failed" | "attention";
export type EmployeeTaskMeta = {
  status?: string;
  groupId?: string | null;
  chainId?: string | null;
  hasSchedule?: boolean;
  scheduleTemplateId?: string | null;
  scheduleRunSeq?: number | null;
  isSilent?: boolean;
  hasActiveChild?: boolean;
};
export type EmployeeTaskCounts = {
  activeTasks: number;
  runningTasks: number;
  inProgressTasks: number;
  attentionTasks: number;
  waitingTasks: number;
};
function extractTaskMeta(data: string, meta?: EmployeeTaskMeta) {
  if (meta) {
    return {
      status: typeof meta.status === "string" ? meta.status : "",
      groupId: meta.groupId || null,
      chainId: meta.chainId || null,
      hasSchedule: meta.hasSchedule ? 1 : 0,
      scheduleTemplateId: meta.scheduleTemplateId || null,
      scheduleRunSeq: typeof meta.scheduleRunSeq === "number" && Number.isFinite(meta.scheduleRunSeq) ? meta.scheduleRunSeq : null,
      isSilent: meta.isSilent ? 1 : 0,
      hasActiveChild: meta.hasActiveChild ? 1 : 0,
    };
  }
  try {
    const parsed = JSON.parse(data);
    return {
      status: typeof parsed?.status === "string" ? parsed.status : "",
      groupId: typeof parsed?.group?.groupId === "string" && parsed.group.groupId ? parsed.group.groupId : null,
      chainId: typeof parsed?.chainId === "string" && parsed.chainId ? parsed.chainId : null,
      hasSchedule: parsed?.schedule ? 1 : 0,
      scheduleTemplateId: typeof parsed?.scheduleTemplateId === "string" && parsed.scheduleTemplateId ? parsed.scheduleTemplateId : null,
      scheduleRunSeq: typeof parsed?.runSeq === "number" && Number.isFinite(parsed.runSeq) ? parsed.runSeq : null,
      isSilent: parsed?.silent ? 1 : 0,
      hasActiveChild: parsed?.schedule?.repeat && !parsed?.scheduleTemplateId && parsed?.scheduleStats?.activeRunId ? 1 : 0,
    };
  } catch {
    return { status: "", groupId: null, chainId: null, hasSchedule: 0, scheduleTemplateId: null, scheduleRunSeq: null, isSilent: 0, hasActiveChild: 0 };
  }
}
const emptyTaskCounts = (): EmployeeTaskCounts => ({ activeTasks: 0, runningTasks: 0, inProgressTasks: 0, attentionTasks: 0, waitingTasks: 0 });
function accumulateTaskCount(counts: EmployeeTaskCounts, status: string, n: number) {
  counts.activeTasks += n;
  if (status === "running") counts.runningTasks += n;
  if (status === "running" || status === "recovering") counts.inProgressTasks += n;
  else if (status === "waiting" || status === "approval") counts.attentionTasks += n;
  else counts.waitingTasks += n;
}
export function parseBlobRef(data: Uint8Array | Buffer | undefined): BlobDiskRef | undefined {
  if (!data || data.length <= BLOB_REF_PREFIX.length || data.length > 4096) return undefined;
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (!buf.subarray(0, BLOB_REF_PREFIX.length).equals(Buffer.from(BLOB_REF_PREFIX, "utf8"))) return undefined;
  try {
    const parsed = JSON.parse(buf.subarray(BLOB_REF_PREFIX.length).toString("utf8"));
    if (parsed && (parsed.store === "files" || parsed.store === "workspace") && Number.isFinite(parsed.size)) return parsed;
  } catch {}
  return undefined;
}

type DeliveryFrameReadView = {
  live:()=>boolean;
  sessions:Map<string,string|undefined>;
  taskId:string;
  task?:{employee:string;data:string};
  objects:Map<string,string|undefined>;
};
export class Store {
  private readonly deliveryFrameReadView=new AsyncLocalStorage<DeliveryFrameReadView>();
  private readonly foregroundCommitAdmission=new ForegroundCommitAdmission();
  private currentDeliveryFrameReadView(){
    const view=this.deliveryFrameReadView.getStore();
    return view?.live()?view:undefined;
  }
  private static readonly CACHED_SETTINGS = new Set(["config", "bot-policy", "token-budget", "employee-capabilities:migrated", "employee:default-deleted"]);
  private static readonly CACHED_OBJECT_KINDS = new Set(["user-work-principles", "employee-capabilities"]);
  private static readonly MISSING = Symbol("store-cache-missing");
  /** Screenshots, DOM records and oversized tool results live in files next to the database (see Files). */
  files: Files;
  /** Optional post-commit hook fired whenever a row is inserted into `token_usage`. */
  onTokenUsageRecorded?: (at: number, total: number, missingUsage: boolean) => void;
  private rowCache = new Map<string, { max: number; rows: Readonly<Message>[] }>();
  private settingsCache = new Map<string, any>();
  private objectCache = new Map<string, any>();
  private userConfigCache = new Map<string, string | typeof Store.MISSING>();
  private cacheEpoch = 0;
  private tokenUsageReady = false;
  private tokenUsageInit?: Promise<void>;
  private constructor(readonly db: Db, files: string, private temporary: boolean, fallbackFiles: readonly string[] = []) {
    this.files = new Files(files, fallbackFiles);
  }
  /**
   * Open the configured database: DB_TYPE=sqlite (default, file VEGA_DB or `target`) or DB_TYPE=mysql (see mysql.ts).
   * ":memory:" is a throwaway database (and file directory) removed on close, on either backend.
   */
  static async open(target = defaultDbPath(), mode: "normal" | "existing" | "upgrade-schema" = "normal") {
    const temporary = target === ":memory:";
    const files = temporary ? await mkdtemp(join(tmpdir(), "vega-files-")) : join(dirname(resolve(target)), "files");
    const fallbackFiles = temporary ? [] : legacyFilesRoots(files);
    let db: Db;
    if ((process.env.DB_TYPE || "sqlite") === "mysql") {
      const { Mysql } = await import("./mysql");
      db = await Mysql.connect(temporary);
    } else {
      if (!temporary) await mkdir(dirname(resolve(target)), { recursive: true, mode: 0o700 });
      db = new Sqlite(target);
    }
    const store = new Store(db, files, temporary, fallbackFiles);
    try {
      await store.prepareSchema(mode);
      if (db.dialect === "sqlite" && !temporary) await chmod(target, 0o600);
    } catch (e) {
      await store.close();
      throw e;
    }
    return store;
  }
  private async prepareSchema(mode: "normal" | "existing" | "upgrade-schema") {
    const tables = Number((await this.db.get(this.db.dialect === "sqlite"
      ? "SELECT count(*) n FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'"
      : "SELECT count(*) n FROM information_schema.tables WHERE table_schema=DATABASE()"))!.n);
    if (tables) {
      const version = await this.db.get("SELECT value FROM settings WHERE name='schema'").catch(() => undefined);
      assert(version && Number(version.value) === SCHEMA, "Not a supported Vega database; existing data left unchanged");
      if (mode === "upgrade-schema") {
        await this.ensureEmployeeTaskColumns();
        await this.ensureTokenUsageTable();
        await this.ensureMultiFeatureSchema();
        await this.ensureIndexes();
      } else {
        // Different historical layouts shared schema number 6. Probe columns without scanning or updating rows.
        const layoutError = "Incomplete schema 6; stop Vega, back up, then run npm run db:maintain -- upgrade-schema --apply";
        await this.db.get(`SELECT t.status,t.group_id,t.chain_id,t.has_schedule,t.schedule_template_id,t.schedule_run_seq,t.is_silent,t.has_active_child,
          u.task,u.employee,u.provider_scope,u.scene,u.provider,m.owner_id,l.default_bot_provisioned,c.user_id
          FROM employee_tasks t,token_usage u,employee_meta m,user_bot_limits l,user_configs c WHERE 1=0`)
          .catch((cause) => { throw new Error(layoutError, { cause }); });
        assert(await this.get("migration:bot-limits-v1", false), layoutError);
      }
      this.tokenUsageReady = true;
      return;
    }
    assert(mode === "normal", "Maintenance requires an existing nonempty Vega database");
    await this.db.transaction(async () => {
      for (const statement of schema(this.db.dialect)) await this.db.exec(statement);
      await this.db.run("INSERT INTO settings VALUES(?,?)", ["schema", String(SCHEMA)]);
      await this.db.run("INSERT INTO settings VALUES(?,?)", ["migration:bot-limits-v1", "true"]);
      // A fresh store has no legacy data. An older release must not purge new blobs on rollback.
      await this.put("blobs_migrated_v1", { at: Date.now(), migratedBlobs: 0, updatedRows: 0, missingBlobs: 0 });
      await this.put("vault:owners", true);
    });
    this.tokenUsageReady = true;
  }
  private async hasTable(table: string): Promise<boolean> {
    const row = this.db.dialect === "sqlite"
      ? await this.db.get("SELECT name FROM sqlite_schema WHERE type='table' AND name=?", [table])
      : await this.db.get("SELECT table_name name FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?", [table]);
    return Boolean(row);
  }
  private async ensureMultiFeatureSchema() {
    const my = this.db.dialect === "mysql";
    const K = my ? "VARCHAR(255)" : "TEXT", T = my ? "LONGTEXT" : "TEXT", I = my ? "BIGINT" : "INTEGER";
    const table = my ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin" : "";
    if (!(await this.hasTable("user_bot_limits"))) {
      await this.db.exec(
        `CREATE TABLE user_bot_limits(user_id ${K} PRIMARY KEY REFERENCES web_users(id) ON DELETE CASCADE,can_create_bot ${I},max_bots ${I},default_bot_provisioned ${I} NOT NULL DEFAULT 0,updated_at ${I} NOT NULL DEFAULT 0)${table}`,
      );
    }
    if (!(await this.hasTable("employee_meta"))) {
      await this.db.exec(
        `CREATE TABLE employee_meta(id ${K} PRIMARY KEY,owner_id ${K} NOT NULL,name ${K} NOT NULL,created_at ${I} NOT NULL)${table}`,
      );
    }
    if (!(await this.hasTable("user_configs"))) {
      await this.db.exec(
        `CREATE TABLE user_configs(user_id ${K} PRIMARY KEY REFERENCES web_users(id) ON DELETE CASCADE,data ${T} NOT NULL,updated ${I} NOT NULL)${table}`,
      );
    }
    if (await this.get("migration:bot-limits-v1", false)) return;
    await this.db.transaction(async () => {
      if (await this.get("migration:bot-limits-v1", false)) return;
      const now = Date.now();
      const defaultDeleted = await this.get("employee:default-deleted", false);
      if (!defaultDeleted) {
        const legacyDefault = await this.db.get("SELECT value FROM settings WHERE name='employee'");
        if (legacyDefault?.value) {
          try {
            const p = JSON.parse(String(legacyDefault.value));
            let ownerId = typeof p?.ownerId === "string" ? p.ownerId : "";
            if (!ownerId) {
              const admin = await this.db.get("SELECT id FROM web_users WHERE role='admin' ORDER BY createdAt,id LIMIT 1");
              ownerId = admin?.id ? String(admin.id) : "";
            }
            if (ownerId) {
              const name = typeof p?.name === "string" && p.name.trim() ? p.name.trim() : "热心市民";
              const createdAt = typeof p?.createdAt === "number" && Number.isFinite(p.createdAt) ? Math.trunc(p.createdAt) : 0;
              await this.db.run(
                "INSERT OR IGNORE INTO employee_meta(id,owner_id,name,created_at) VALUES(?,?,?,?)",
                ["default", ownerId, name, createdAt],
              );
            }
          } catch {}
        }
      }
      const empRows = (await this.db.all("SELECT id,data FROM objects WHERE kind='employee'")) as { id: string; data: string }[];
      for (const row of empRows) {
        try {
          const p = JSON.parse(row.data);
          const ownerId = typeof p?.ownerId === "string" ? p.ownerId : "";
          if (!ownerId) continue;
          const name = typeof p?.name === "string" && p.name.trim() ? p.name.trim() : "热心市民";
          const createdAt = typeof p?.createdAt === "number" && Number.isFinite(p.createdAt) ? Math.trunc(p.createdAt) : 0;
          await this.db.run(
            "INSERT OR IGNORE INTO employee_meta(id,owner_id,name,created_at) VALUES(?,?,?,?)",
            [row.id, ownerId, name, createdAt],
          );
        } catch {}
      }
      const owners = (await this.db.all(
        "SELECT DISTINCT m.owner_id ownerId FROM employee_meta m INNER JOIN web_users u ON u.id=m.owner_id",
      )) as { ownerId: string }[];
      for (const { ownerId } of owners) {
        await this.db.run(
          "INSERT INTO user_bot_limits(user_id,can_create_bot,max_bots,default_bot_provisioned,updated_at) VALUES(?,NULL,NULL,1,?) ON CONFLICT(user_id) DO UPDATE SET default_bot_provisioned=1,updated_at=excluded.updated_at",
          [ownerId, now],
        );
      }
      await this.put("migration:bot-limits-v1", true);
    });
  }
  private async tableColumns(table: string): Promise<Set<string>> {
    if (this.db.dialect === "sqlite") {
      const rows = (await this.db.all(`PRAGMA table_info(${table})`)) as { name: string }[];
      return new Set(rows.map((r) => String(r.name || "").toLowerCase()));
    }
    const rows = (await this.db.all(
      "SELECT column_name name FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?",
      [table],
    )) as { name: string }[];
    return new Set(rows.map((r) => String(r.name || "").toLowerCase()));
  }
  private async ensureEmployeeTaskColumns() {
    const cols = await this.tableColumns("employee_tasks");
    const my = this.db.dialect === "mysql", K = my ? "VARCHAR(255)" : "TEXT", I = my ? "BIGINT" : "INTEGER";
    if (!cols.has("status")) await this.db.exec(`ALTER TABLE employee_tasks ADD COLUMN status ${K}`);
    if (!cols.has("group_id")) await this.db.exec(`ALTER TABLE employee_tasks ADD COLUMN group_id ${K}`);
    if (!cols.has("chain_id")) await this.db.exec(`ALTER TABLE employee_tasks ADD COLUMN chain_id ${K}`);
    if (!cols.has("has_schedule")) await this.db.exec(`ALTER TABLE employee_tasks ADD COLUMN has_schedule ${I} NOT NULL DEFAULT 0`);
    let addedScheduleRunCols = false;
    if (!cols.has("schedule_template_id")) {
      await this.db.exec(`ALTER TABLE employee_tasks ADD COLUMN schedule_template_id ${K}`);
      addedScheduleRunCols = true;
    }
    if (!cols.has("schedule_run_seq")) {
      await this.db.exec(`ALTER TABLE employee_tasks ADD COLUMN schedule_run_seq ${I}`);
      addedScheduleRunCols = true;
    }
    if (!cols.has("is_silent")) {
      await this.db.exec(`ALTER TABLE employee_tasks ADD COLUMN is_silent ${I} NOT NULL DEFAULT 0`);
      addedScheduleRunCols = true;
    }
    if (!cols.has("has_active_child")) {
      await this.db.exec(`ALTER TABLE employee_tasks ADD COLUMN has_active_child ${I} NOT NULL DEFAULT 0`);
      addedScheduleRunCols = true;
    }
    const updateRow = async (row: { id: string; data: string }) => {
      const meta = extractTaskMeta(row.data);
      await this.db.run(
        "UPDATE employee_tasks SET status=?,group_id=?,chain_id=?,has_schedule=?,schedule_template_id=?,schedule_run_seq=?,is_silent=?,has_active_child=? WHERE id=?",
        [meta.status, meta.groupId, meta.chainId, meta.hasSchedule, meta.scheduleTemplateId, meta.scheduleRunSeq, meta.isSilent, meta.hasActiveChild, row.id],
      );
    };
    if (addedScheduleRunCols) {
      let afterSeq = 0;
      for (;;) {
        const batch = (await this.db.all("SELECT seq,id,data FROM employee_tasks WHERE seq>? ORDER BY seq LIMIT 500", [afterSeq])) as { seq: number; id: string; data: string }[];
        if (!batch.length) break;
        await this.db.transaction(async () => {
          for (const row of batch) await updateRow(row);
        });
        afterSeq = Number(batch.at(-1)!.seq) || afterSeq + 1;
        if (batch.length < 500) break;
      }
      return;
    }
    // Idempotently backfill legacy rows where status IS NULL (live writes always store a string, "" if absent).
    for (;;) {
      const batch = (await this.db.all("SELECT id,data FROM employee_tasks WHERE status IS NULL LIMIT 500")) as { id: string; data: string }[];
      if (!batch.length) break;
      await this.db.transaction(async () => {
        for (const row of batch) await updateRow(row);
      });
      if (batch.length < 500) break;
    }
  }
  private async ensureIndexes() {
    if (this.db.dialect === "sqlite") {
      for (const [, , sql] of EXTRA_INDEXES) {
        await this.db.exec(sql.replace(/^CREATE INDEX /, "CREATE INDEX IF NOT EXISTS "));
      }
      return;
    }
    const tables = [...new Set(EXTRA_INDEXES.map(([, table]) => table))];
    const placeholders = tables.map(() => "?").join(",");
    const rows = await this.db.all(
      `SELECT index_name name FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name IN (${placeholders})`,
      tables,
    );
    const existing = new Set(rows.map((row) => String(row.name || "").toLowerCase()));
    for (const [name, , sql] of EXTRA_INDEXES) {
      if (!existing.has(name.toLowerCase())) {
        await this.db.exec(sql);
      }
    }
  }
  async close() {
    this.foregroundCommitAdmission.close();
    this.rowCache.clear();
    this.settingsCache.clear();
    this.objectCache.clear();
    this.userConfigCache.clear();
    await this.db.close();
    // A throwaway database's files are as temporary as it is.
    if (this.temporary) await rm(this.files.root, { recursive: true, force: true });
  }
  /** Drop cached settings/object snapshots (test helper or manual refresh). */
  invalidateCaches() {
    this.cacheEpoch++;
    this.settingsCache.clear();
    this.objectCache.clear();
    this.userConfigCache.clear();
  }
  /** Run fn atomically, serialized with other transactions; nested calls become savepoints. */
  transaction<T>(fn: () => Promise<T>) { return this.db.transaction(fn); }
  afterCommit(fn: () => void) { this.db.afterCommit(fn); }
  // Raw statements in the portable SQL subset (see Db / Mysql.translate).
  all(sql: string, ...params: unknown[]) { return this.db.all(sql, params); }
  one(sql: string, ...params: unknown[]) { return this.db.get(sql, params); }
  run(sql: string, ...params: unknown[]) { return this.db.run(sql, params); }

  /** Host-only admission. No priority survives a transaction/model call. */
  beginForegroundLocal(session:string,signal?:AbortSignal):()=>void {
    if(this.db.inTransaction)return ()=>{};
    return this.foregroundCommitAdmission.begin(session,signal);
  }
  async beforeDeliveryPublication(signal:AbortSignal){
    signal.throwIfAborted();
    if(!this.db.inTransaction)await this.foregroundCommitAdmission.beforePublication(signal);
    signal.throwIfAborted();
  }
  /** Host delivery commit ONLY: gather the exact live frame dependencies
   * once in the caller's already-open writer transaction. No generic SQL
   * memo, historical read or model capability. The same guards still inspect
   * fresh parsed values; raw rows/archives, unknown keys and other readers
   * use their original paths. On any write/savepoint/end, never reuse the
   * view; a changed view cannot return a successful acceptance. */
  async withDeliveryCommitFrameRead(scope:{
    sessions:readonly string[];taskId:string;objects:readonly {kind:string;id:string}[];
  },verify:()=>Promise<boolean>):Promise<boolean>{
    if(!this.db.inTransaction)return verify();
    const sessions=[...new Set(scope.sessions.filter(Boolean))];
    if(!scope.taskId||!sessions.length||sessions.length>64||scope.objects.length>132)return verify();
    const objectIds=new Map<string,Set<string>>();
    for(const item of scope.objects){
      if(!item.kind||!item.id)return verify();
      const ids=objectIds.get(item.kind)||new Set<string>();ids.add(item.id);objectIds.set(item.kind,ids);
    }
    const keys=[...objectIds].flatMap(([kind,ids])=>[...ids].map(id=>JSON.stringify([kind,id])));
    if(!keys.length)return verify();
    const fence=this.db.transactionReadFence();if(!fence)return verify();
    try{
      const rows=await this.all(
        "SELECT 'session' AS delivery_frame_kind,id AS frame_id,'' AS object_kind,'' AS employee,data FROM sessions WHERE id IN ("+
          sessions.map(()=>"?").join(",")+") "+
        "UNION ALL SELECT 'task' AS delivery_frame_kind,id AS frame_id,'' AS object_kind,employee,data FROM employee_tasks WHERE id=? "+
        "UNION ALL SELECT 'object' AS delivery_frame_kind,id AS frame_id,kind AS object_kind,'' AS employee,data FROM objects WHERE "+
          [...objectIds].map(([,ids])=>"(kind=? AND id IN ("+[...ids].map(()=>"?").join(",")+"))").join(" OR "),
        ...sessions,scope.taskId,...[...objectIds].flatMap(([kind,ids])=>[kind,...ids]));
      if(!fence.current())return false;
      const view:DeliveryFrameReadView={live:fence.current,sessions:new Map(sessions.map(id=>[id,undefined])),
        taskId:scope.taskId,objects:new Map(keys.map(key=>[key,undefined]))};
      for(const row of rows){
        if(typeof row.data!=="string")return false;
        if(row.delivery_frame_kind==="session"){
          if(!view.sessions.has(row.frame_id)||view.sessions.get(row.frame_id)!==undefined)return false;
          view.sessions.set(row.frame_id,row.data);
        }else if(row.delivery_frame_kind==="task"){
          if(view.task||row.frame_id!==scope.taskId||typeof row.employee!=="string")return false;
          view.task={employee:row.employee,data:row.data};
        }else if(row.delivery_frame_kind==="object"){
          const key=JSON.stringify([row.object_kind,row.frame_id]);
          if(!view.objects.has(key)||view.objects.get(key)!==undefined)return false;
          view.objects.set(key,row.data);
        }else return false;
      }
      const valid=await this.deliveryFrameReadView.run(view,verify);
      return valid&&fence.current();
    }finally{fence.close();}
  }
  /** A JSON field of messages.data as text (the only dialect-specific expressions, used by lastMessage/findMessage). */
  private json(path: string) {
    assert(/^\$(\.\w+)+$/.test(path), "Invalid message field");
    return this.db.dialect === "sqlite" ? `json_extract(data,'${path}')` : `JSON_UNQUOTE(JSON_EXTRACT(data,'${path}'))`;
  }
  private jsonOf(col: string, path: string) {
    assert(/^\$(\.\w+)+$/.test(path), "Invalid message field");
    return this.db.dialect === "sqlite" ? `json_extract(${col},'${path}')` : `JSON_UNQUOTE(JSON_EXTRACT(${col},'${path}'))`;
  }
  private jsonTextOf(col: string, path: string) {
    const expr = this.jsonOf(col, path);
    return this.db.dialect === "mysql"
      ? `CASE WHEN ${expr} IS NULL OR ${expr}='' OR ${expr}='null' THEN NULL ELSE ${expr} END`
      : `NULLIF(${expr},'')`;
  }
  private jsonLength(path: string) {
    return (this.db.dialect === "sqlite" ? "json_array_length" : "JSON_LENGTH") + `(data,'${path}')`;
  }
  async get<T>(key: string, fallback: T): Promise<T> {
    if (Store.CACHED_SETTINGS.has(key) && !this.db.inTransaction) {
      if (this.settingsCache.has(key)) {
        const cached = this.settingsCache.get(key);
        return cached === Store.MISSING ? structuredClone(fallback) : structuredClone(cached);
      }
      const epoch = this.cacheEpoch;
      const row = await this.one("SELECT value FROM settings WHERE name=?", key);
      const parsed = row ? JSON.parse(row.value) : Store.MISSING;
      if (!this.db.inTransaction && this.cacheEpoch === epoch) {
        this.settingsCache.set(key, parsed === Store.MISSING ? Store.MISSING : structuredClone(parsed));
      }
      return parsed === Store.MISSING ? structuredClone(fallback) : parsed;
    }
    const row = await this.one("SELECT value FROM settings WHERE name=?", key);
    return row ? JSON.parse(row.value) : structuredClone(fallback);
  }
  async put(key: string, value: any) {
    const serialized = JSON.stringify(value);
    await this.run("INSERT INTO settings VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value", key, serialized);
    if (Store.CACHED_SETTINGS.has(key)) {
      this.cacheEpoch++;
      if (this.db.inTransaction) {
        this.settingsCache.delete(key);
        this.afterCommit(() => {
          this.cacheEpoch++;
          this.settingsCache.set(key, JSON.parse(serialized));
        });
      } else {
        this.settingsCache.set(key, JSON.parse(serialized));
      }
    }
  }
  async unset(key: string) {
    await this.run("DELETE FROM settings WHERE name=?", key);
    if (Store.CACHED_SETTINGS.has(key)) {
      this.cacheEpoch++;
      if (this.db.inTransaction) {
        this.settingsCache.delete(key);
        this.afterCommit(() => {
          this.cacheEpoch++;
          this.settingsCache.set(key, Store.MISSING);
        });
      } else {
        this.settingsCache.set(key, Store.MISSING);
      }
    }
  }
  async objects<T = any>(kind: string): Promise<T[]> {
    return (await this.all("SELECT data FROM objects WHERE kind=?", kind)).map((r) => JSON.parse(r.data));
  }
  async object<T = any>(kind: string, key: string): Promise<T | undefined> {
    const view=this.currentDeliveryFrameReadView();
    if(view){
      const frameKey=JSON.stringify([kind,key]);
      if(view.objects.has(frameKey)){
        const data=view.objects.get(frameKey);
        return data===undefined?undefined:JSON.parse(data);
      }
    }
    if (Store.CACHED_OBJECT_KINDS.has(kind) && !this.db.inTransaction) {
      const cacheKey = `${kind}\0${key}`;
      if (this.objectCache.has(cacheKey)) {
        const cached = this.objectCache.get(cacheKey);
        return cached === Store.MISSING ? undefined : structuredClone(cached);
      }
      const epoch = this.cacheEpoch;
      const r = await this.one("SELECT data FROM objects WHERE kind=? AND id=?", kind, key);
      const parsed = r ? JSON.parse(r.data) : Store.MISSING;
      if (!this.db.inTransaction && this.cacheEpoch === epoch) {
        this.objectCache.set(cacheKey, parsed === Store.MISSING ? Store.MISSING : structuredClone(parsed));
      }
      return parsed === Store.MISSING ? undefined : parsed;
    }
    const r = await this.one("SELECT data FROM objects WHERE kind=? AND id=?", kind, key);
    return r ? JSON.parse(r.data) : undefined;
  }
  /** A single fresh, exact-authority read for ordinary (non-group, non-default)
   * delivery proof requests. Only identities, version headers and share
   * membership enter the result; no password/session token, profile memories,
   * task body, raw receipt or archived content. Re-run at every existing
   * authorization boundary. No cache and no application-side profile migration.
   * Legacy default BOT / group authorization remain on their existing path. */
  async deliveryProofAuthoritySnapshot(employeeId:string,taskId:string,viewerId:string):Promise<{
    user:{id:string;role:"admin"|"operator"|"viewer";disabled:boolean};
    profile:{id:string;ownerId:string};
    task:Pick<Task,"creatorId"|"group"|"deliveryVersions">;
    share?:Pick<BotShare,"ownerId"|"employeeId"|"members">;
  }|undefined>{
    if(!employeeId||employeeId==="default"||!taskId||!viewerId)return;
    // JSON_OBJECT/JSON_EXTRACT preserve nested JSON/nulls in both supported
    // engines (same projection contract as matterTasksByIds). Parse the
    // driver string/object representation explicitly, not unquoted JSON text.
    const row=await this.one(
      "SELECT u.id AS user_id,u.role AS user_role,u.disabled AS user_disabled,"+
      "JSON_OBJECT('ownerId',JSON_EXTRACT(p.data,'$.ownerId')) AS profile_doc,"+
      "JSON_OBJECT('creatorId',JSON_EXTRACT(t.data,'$.creatorId'),'group',JSON_EXTRACT(t.data,'$.group'),"+
      "'deliveryVersions',JSON_EXTRACT(t.data,'$.deliveryVersions')) AS task_doc,"+
      "CASE WHEN s.id IS NULL THEN NULL ELSE JSON_OBJECT('ownerId',JSON_EXTRACT(s.data,'$.ownerId'),"+
      "'employeeId',JSON_EXTRACT(s.data,'$.employeeId'),'members',JSON_EXTRACT(s.data,'$.members')) END AS share_doc"+
      " FROM web_users u INNER JOIN employee_tasks t ON t.id=? AND t.employee=?"+
      " INNER JOIN objects p ON p.kind=? AND p.id=? LEFT JOIN objects s ON s.kind=? AND s.id=? WHERE u.id=?",
      taskId,employeeId,"employee",employeeId,"bot-share",employeeId,viewerId);
    if(!row||row.user_id!==viewerId||!["admin","operator","viewer"].includes(row.user_role))return;
    const document=(value:unknown)=>typeof value==="string"?JSON.parse(value):value;
    const profile=document(row.profile_doc) as {ownerId?:unknown}|null,task=document(row.task_doc) as Pick<Task,"creatorId"|"group"|"deliveryVersions">|null;
    if(typeof profile?.ownerId!=="string"||!profile.ownerId||!task||typeof task!=="object")return;
    const share=document(row.share_doc) as Pick<BotShare,"ownerId"|"employeeId"|"members">|null;
    // Missing or stale sharing is never a grant. Invalid membership fails
    // closed rather than guessing from another profile or cached snapshot.
    const currentShare=share?.ownerId===profile.ownerId&&share.employeeId===employeeId&&Array.isArray(share.members)?share:undefined;
    return {user:{id:row.user_id,role:row.user_role,disabled:!!row.user_disabled},profile:{id:employeeId,ownerId:profile.ownerId},task,share:currentShare};
  }

  /** Only the fields used for a matter projection. Never return large report
   * drafts, transcripts, plans or receipts when a short feed page was requested. */
  async matterTasksByIds(ids:string[],kinds:readonly string[]=[]){
    const keys=[...new Set(ids)],out=new Map<string,{employee:string;task:any}>();if(!keys.length)return out;
    const fields=["id","title","employeeId","matterId","creatorId","createdAt","status","tag","group","schedule","silent","scheduleTemplateId","spawnedFromScheduleTemplateId","rsi","novaVerify"];
    if(kinds.includes("step"))fields.push("stepOutputs");
    if(kinds.includes("report")||kinds.includes("rsi")||kinds.includes("rsi-owner"))fields.push("owner");
    if(kinds.includes("rsi"))fields.push("text","chatSource");
    if(kinds.some(k=>k!=="step"&&k!=="rsi"&&k!=="rsi-owner"&&k!=="intent-current"))fields.push("deliveryVersions","revision");
    if(kinds.includes("intent"))fields.push("requirementHistory","supplementPending");
    if(kinds.includes("decision"))fields.push("waiting","approval","attentionSeq");
    const projected=fields.map(f=>"'"+f+"',JSON_EXTRACT(data,'$."+f+"')");
    if(kinds.includes("intent-current")){
      const last=this.db.dialect==="sqlite"?"[#-1]":"[last]";
      projected.push("'requirementHistory',JSON_ARRAY(JSON_EXTRACT(data,'$.requirementHistory"+last+"'))",
        "'deliveryVersions',JSON_ARRAY(JSON_OBJECT('ownerOnly',JSON_EXTRACT(data,'$.deliveryVersions"+last+".ownerOnly')))",
        "'revision',JSON_EXTRACT(data,'$.revision')","'supplementPending',JSON_EXTRACT(data,'$.supplementPending')");
    }
    // The dedicated RSI read path must recheck the persisted execution owner.
    // Keep only this one identity in the internal projection; never fetch
    // the rest of execution (clients, workspaces or connection metadata).
    if(kinds.includes("rsi")||kinds.includes("rsi-owner"))
      projected.push("'execution',JSON_OBJECT('ownerId',JSON_EXTRACT(data,'$.execution.ownerId'))");
    const shape="JSON_OBJECT("+projected.join(",")+")";
    const rows=await this.all("SELECT id,employee,"+shape+" AS doc FROM employee_tasks WHERE id IN ("+keys.map(()=>"?").join(",")+")",...keys);
    for(const r of rows)out.set(r.id,{employee:r.employee,task:typeof r.doc==="string"?JSON.parse(r.doc):r.doc});
    return out;
  }
  /** Tiny authenticated delivery bindings; never load long report bodies when
   * listing a page of publication pointers. */
  async matterReportRefs(ids:string[]){
    const found=new Map<string,{employee:string;task:string;owner:string;session:string;groupId?:string;frame?:string;generation?:string;savedMatter?:string;savedMember?:string}>();
    const unique=[...new Set(ids)];if(!unique.length)return found;
    const fields=["employee","task","owner","session","frame","generation","group","savedMatter","savedMember"];
    const rows=await this.all("SELECT id,"+fields.map(f=>this.json("$."+f)+" AS "+(f==="group"?"groupId":f)).join(",")+
      " FROM objects WHERE kind=? AND id IN ("+unique.map(()=>"?").join(",")+")","delivery-version",...unique);
    for(const r of rows)found.set(r.id,{employee:r.employee,task:r.task,owner:r.owner,session:r.session,
      groupId:r.groupId??undefined,frame:r.frame??undefined,generation:r.generation??undefined,savedMatter:r.savedMatter??undefined,savedMember:r.savedMember??undefined});
    return found;
  }
  async objectsByIds<T = any>(kind: string, ids: readonly string[]): Promise<Map<string, T>> {
    const unique = [...new Set(ids.filter(Boolean))];
    const out = new Map<string, T>();
    if (!unique.length) return out;
    for (let i = 0; i < unique.length; i += 200) {
      const chunk = unique.slice(i, i + 200);
      const placeholders = chunk.map(() => "?").join(",");
      const rows = (await this.all(`SELECT id,data FROM objects WHERE kind=? AND id IN (${placeholders})`, kind, ...chunk)) as { id: string; data: string }[];
      for (const row of rows) out.set(row.id, JSON.parse(row.data));
    }
    return out;
  }
  private evictObjectKind(kind: string) {
    const prefix = `${kind}\0`;
    for (const k of this.objectCache.keys()) if (k.startsWith(prefix)) this.objectCache.delete(k);
  }
  async save(kind: string, key: string, value: any) {
    const serialized = JSON.stringify(value);
    await this.run("INSERT INTO objects VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data", kind, key, serialized);
    if (Store.CACHED_OBJECT_KINDS.has(kind)) {
      const cacheKey = `${kind}\0${key}`;
      this.cacheEpoch++;
      if (this.db.inTransaction) {
        this.objectCache.delete(cacheKey);
        this.afterCommit(() => {
          this.cacheEpoch++;
          this.objectCache.set(cacheKey, JSON.parse(serialized));
        });
      } else {
        this.objectCache.set(cacheKey, JSON.parse(serialized));
      }
    }
  }
  async remove(kind: string, key: string) {
    await this.run("DELETE FROM objects WHERE kind=? AND id=?", kind, key);
    if (Store.CACHED_OBJECT_KINDS.has(kind)) {
      const cacheKey = `${kind}\0${key}`;
      this.cacheEpoch++;
      if (this.db.inTransaction) {
        this.objectCache.delete(cacheKey);
        this.afterCommit(() => {
          this.cacheEpoch++;
          this.objectCache.set(cacheKey, Store.MISSING);
        });
      } else {
        this.objectCache.set(cacheKey, Store.MISSING);
      }
    }
  }
  async removeKind(kind: string) {
    await this.run("DELETE FROM objects WHERE kind=?", kind);
    if (Store.CACHED_OBJECT_KINDS.has(kind)) {
      this.cacheEpoch++;
      this.evictObjectKind(kind);
      if (this.db.inTransaction) {
        this.afterCommit(() => {
          this.cacheEpoch++;
          this.evictObjectKind(kind);
        });
      }
    }
  }
  async dynamicPrompts(key: string): Promise<DynamicPromptRecord | undefined> {
    const record = await this.object<DynamicPromptRecord>(DYNAMIC_PROMPTS_KIND, key);
    if (record || key.includes(":")) return record;
    const scene = (await this.session(key).catch(() => undefined))?.scene;
    if (!scene) return;
    const legacy = await this.object<DynamicPromptRecord>(DYNAMIC_PROMPTS_KIND, `${key}:${scene}`);
    if (legacy) await this.saveDynamicPrompts(key, legacy);
    return legacy;
  }
  async saveDynamicPrompts(key: string, record: DynamicPromptRecord) {
    await this.save(DYNAMIC_PROMPTS_KIND, key, record);
  }
  async deleteDynamicPrompts(session: string) {
    await this.run("DELETE FROM objects WHERE kind=? AND (id=? OR id LIKE ?)", DYNAMIC_PROMPTS_KIND, session, session + ":%");
  }
  async copyDynamicPrompts(fromSession: string, toSession: string, rewrite?: (text: string) => string) {
    const rows = (await this.all(
      "SELECT id,data FROM objects WHERE kind=? AND (id=? OR id LIKE ?)",
      DYNAMIC_PROMPTS_KIND,
      fromSession,
      fromSession + ":%",
    )) as { id: string; data: string }[];
    for (const row of rows) {
      if (row.id !== fromSession && !row.id.startsWith(fromSession + ":")) continue;
      const targetId = toSession + row.id.slice(fromSession.length);
      const data = rewrite ? rewrite(row.data) : row.data;
      await this.run(
        "INSERT INTO objects VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data",
        DYNAMIC_PROMPTS_KIND,
        targetId,
        data,
      );
    }
  }
  private blobDiskPath(key: string) {
    assert(/^blob-[\w-]+$/.test(key), "Invalid blob key");
    return join(this.files.root, "blobs", key);
  }
  private async writeBlobToDisk(key: string, bytes: Buffer, session?: BlobStoreScope): Promise<BlobDiskRef> {
    if (session && !session.localAgent && bytes.length <= BLOB_WORKSPACE_MAX_BYTES) {
      const bucket = session.employeeId
        ? join("employees", session.employeeId, session.taskId || session.id)
        : join("sessions", session.id);
      if (cloudEnabled() && session.ownerId) {
        const cloud = cloudFor(session);
        if (cloud) {
          const root = join((await cloud.identity()).cwd, ".vega-files");
          const path = join(root, "blobs", bucket, key);
          await cloud.fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
          await cloud.fs.writeFile(path, bytes, { mode: 0o600 });
          return { store: "workspace", path, root, size: bytes.length, owner: session.ownerId };
        }
      }
    }
    const target = this.blobDiskPath(key);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, bytes, { mode: 0o600 });
    return { store: "files", size: bytes.length };
  }
  private async readBlobFromRef(key: string, ref: BlobDiskRef): Promise<Buffer | undefined> {
    try {
      if (ref.store === "files") {
        return Buffer.from(await this.files.read(this.blobDiskPath(key)));
      }
      const fsApi = cloudEnabled() && ref.owner ? cloudFor({ ownerId: ref.owner })?.fs : localFs;
      if (!fsApi) return undefined;
      const st = await fsApi.lstat(ref.path);
      if (!st.isFile() || st.isSymbolicLink()) return undefined;
      const realRoot = await fsApi.realpath(ref.root);
      const realTarget = await fsApi.realpath(ref.path);
      if (!within(realRoot, realTarget)) return undefined;
      return Buffer.from(await fsApi.readFile(realTarget));
    } catch {
      return undefined;
    }
  }
  async blob(mime: string, data: Uint8Array, options?: { session?: BlobStoreScope }) {
    const key = id("blob-");
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const ref = await this.writeBlobToDisk(key, bytes, options?.session);
    const marker = Buffer.from(BLOB_REF_PREFIX + JSON.stringify(ref), "utf8");
    await this.run("INSERT INTO blobs VALUES(?,?,?,?)", key, mime, marker, Date.now());
    return key;
  }
  async grantBlob(blob: string, session: string) {
    await this.run("INSERT OR IGNORE INTO blob_access SELECT ?,id FROM sessions WHERE id=?", blob, session);
  }
  async grantBlobUser(blob: string, userId: string) {
    await this.run("INSERT OR IGNORE INTO blob_user_access VALUES(?,?)", blob, userId);
  }
  async blobMeta(key: string): Promise<{ mime: string; size: number } | undefined> {
    const row = (await this.one("SELECT mime,data FROM blobs WHERE id=?", key)) as { mime: string; data: Uint8Array } | undefined;
    if (!row) return undefined;
    const ref = parseBlobRef(row.data);
    return { mime: row.mime, size: ref ? ref.size : Buffer.from(row.data).length };
  }
  async blobData(key: string): Promise<{ mime: string; data: Uint8Array } | undefined> {
    const row = (await this.one("SELECT mime,data FROM blobs WHERE id=?", key)) as { mime: string; data: Uint8Array } | undefined;
    if (!row) return undefined;
    const ref = parseBlobRef(row.data);
    if (!ref) return row;
    const data = await this.readBlobFromRef(key, ref);
    if (!data) return undefined;
    return { mime: row.mime, data };
  }
  /** Resolve a disk/cloud archive file path + size for streaming Range reads without buffering into memory. */
  async resolveArchiveFileSource(path: string, ownerId?: string): Promise<FileStreamSource | undefined> {
    const primary = resolve(this.files.root);
    const full = resolve(path);
    const rel = full.startsWith(primary + sep) ? relative(primary, full) : undefined;
    if (rel && cloudEnabled() && ownerId) {
      const cloud = cloudFor({ ownerId });
      if (cloud) {
        const wsRoot = join((await cloud.identity()).cwd, ".vega-files");
        const candidate = resolve(wsRoot, rel);
        if (candidate.startsWith(resolve(wsRoot) + sep)) {
          try {
            const st = await cloud.fs.lstat(candidate);
            if (st.isFile() && !st.isSymbolicLink()) {
              const realRoot = await cloud.fs.realpath(wsRoot);
              const realTarget = await cloud.fs.realpath(candidate);
              if (within(realRoot, realTarget)) {
                return { kind: "cloud", cloud, path: realTarget, size: Number(st.size) || 0 };
              }
            }
          } catch (error: any) {
            if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
          }
        }
      }
    }
    try {
      const st = await localFs.lstat(full);
      if (st.isFile()) return { kind: "local", path: full, size: Number(st.size) || 0 };
    } catch (error: any) {
      if ((error?.code !== "ENOENT" && error?.code !== "ENOTDIR") || !this.files.fallbackRoots.length) return undefined;
    }
    if (rel && this.files.fallbackRoots.length) {
      for (const fallback of this.files.fallbackRoots) {
        const alt = resolve(fallback, rel);
        if (!alt.startsWith(fallback + sep)) continue;
        try {
          const st = await localFs.lstat(alt);
          if (st.isFile()) return { kind: "local", path: alt, size: Number(st.size) || 0 };
        } catch {}
      }
    }
    return undefined;
  }
  /** Resolve a blob into a streaming disk/cloud source (or legacy in-DB Buffer) without loading disk files into RAM. */
  async blobSource(key: string): Promise<BlobStreamSource | undefined> {
    const row = (await this.one("SELECT mime,data FROM blobs WHERE id=?", key)) as { mime: string; data: Uint8Array } | undefined;
    if (!row) return undefined;
    const ref = parseBlobRef(row.data);
    if (!ref) {
      const data = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data);
      return { kind: "buffer", mime: row.mime, size: data.length, data };
    }
    try {
      if (ref.store === "files") {
        const resolved = await this.resolveArchiveFileSource(this.blobDiskPath(key));
        return resolved ? { ...resolved, mime: row.mime } : undefined;
      }
      if (cloudEnabled() && ref.owner) {
        const cloud = cloudFor({ ownerId: ref.owner });
        if (!cloud) return undefined;
        const st = await cloud.fs.lstat(ref.path);
        if (!st.isFile() || st.isSymbolicLink()) return undefined;
        const realRoot = await cloud.fs.realpath(ref.root);
        const realTarget = await cloud.fs.realpath(ref.path);
        if (!within(realRoot, realTarget)) return undefined;
        return { kind: "cloud", cloud, path: realTarget, size: Number(st.size) || 0, mime: row.mime };
      }
      const st = await localFs.lstat(ref.path);
      if (!st.isFile() || st.isSymbolicLink()) return undefined;
      const realRoot = await localFs.realpath(ref.root);
      const realTarget = await localFs.realpath(ref.path);
      if (!within(realRoot, realTarget)) return undefined;
      return { kind: "local", path: realTarget, size: Number(st.size) || 0, mime: row.mime };
    } catch {
      return undefined;
    }
  }
  /** Remove an unreferenced blob (e.g. a deleted employee's custom avatar). */
  async dropOrphanBlob(key: string) {
    if (!/^blob-[a-f\d]{32}$/.test(key)) return;
    const linked = await this.one("SELECT 1 FROM blob_access WHERE blob_id=? LIMIT 1", key)
      || await this.one("SELECT 1 FROM blob_user_access WHERE blob_id=? LIMIT 1", key);
    if (linked) return;
    const row = (await this.one("SELECT data FROM blobs WHERE id=?", key)) as { data: Uint8Array } | undefined;
    const ref = parseBlobRef(row?.data);
    await this.run("DELETE FROM blobs WHERE id=?", key);
    if (ref?.store === "files") {
      // A rolled-back task removal must leave its version downloads intact.
      const unlink = () => rm(this.blobDiskPath(key), { force: true }).catch(() => {});
      if (this.db.inTransaction) this.afterCommit(() => { void unlink(); });
      else await unlink();
    } else if (ref?.store === "workspace") {
      const fsApi = cloudEnabled() && ref.owner ? cloudFor({ ownerId: ref.owner })?.fs : localFs;
      if (fsApi && within(resolve(ref.root), resolve(ref.path))) {
        await fsApi.rm(ref.path, { force: true }).catch(() => {});
      }
    }
  }
  /** Remove a blob row and its backing disk file (if any) without checking access tables (used by one-time migration). */
  async removeBlobRecord(key: string, ref?: BlobDiskRef) {
    await this.run("DELETE FROM blobs WHERE id=?", key);
    if (ref?.store === "files") {
      await rm(this.blobDiskPath(key), { force: true }).catch(() => {});
    } else if (ref?.store === "workspace") {
      const fsApi = cloudEnabled() && ref.owner ? cloudFor({ ownerId: ref.owner })?.fs : localFs;
      if (fsApi && within(resolve(ref.root), resolve(ref.path))) {
        await fsApi.rm(ref.path, { force: true }).catch(() => {});
      }
    }
  }
  /** Resolve the cloud workspace ownerId for a path/segments under files.root (employees/<eid>/..., users/<uid>/<sid>/...). */
  async archiveOwnerId(parts: string[]): Promise<string | undefined> {
    if (parts[0] === "users" && parts[2] !== "uploads") return parts[1];
    if (parts[0] === "employees" && parts[1]) {
      const employee = parts[1] === "default" ? await this.get<any>("employee", {}) : await this.object<any>("employee", parts[1]);
      return employee?.ownerId;
    }
    return undefined;
  }
  /** Read bytes of a pure-file archive reference (`url` / `path`) or legacy `blobId`. */
  async readArchiveFile(ref: { path?: string; url?: string; blobId?: string; mime?: string }, hintOwnerId?: string): Promise<{ data: Buffer; mime: string } | undefined> {
    if (ref.url && ref.url.startsWith("/api/files/")) {
      try {
        const parsed = this.files.parseUrl(ref.url);
        if (parsed) {
          const ownerId = (await this.archiveOwnerId(parsed.parts)) ?? hintOwnerId;
          const data = await this.files.read(parsed.path, ownerId);
          return { data: Buffer.from(data), mime: ref.mime || this.files.mime(parsed.path) || "application/octet-stream" };
        }
      } catch {}
    }
    if (ref.path) {
      try {
        let ownerId = hintOwnerId;
        if (!ownerId && ref.path.includes(sep + "employees" + sep)) {
          const parsed = this.files.parseUrl(this.files.url(ref.path));
          if (parsed) ownerId = await this.archiveOwnerId(parsed.parts);
        }
        const data = await this.files.read(ref.path, ownerId);
        return { data: Buffer.from(data), mime: ref.mime || this.files.mime(ref.path) || "application/octet-stream" };
      } catch {}
    }
    if (ref.blobId) {
      const blob = await this.blobData(ref.blobId);
      if (blob) return { data: Buffer.from(blob.data), mime: blob.mime };
    }
    return undefined;
  }
  clearRowCache(key: string) {
    this.rowCache.delete(key);
  }
  // Resolve an image/video reference ({mime,url,path}, {mime,blobId}, or inline {mime,data}) to the {mime,data:base64} the model
  // providers expect. Central lazy materialization point: only images that survive history trimming reach here.
  async imageData(image: { mime: string; data?: string; blobId?: string; path?: string; url?: string }): Promise<{ mime: string; data: string }> {
    if (typeof image.data === "string") return { mime: image.mime, data: image.data };
    const resolved = await this.readArchiveFile(image);
    if (!resolved) return { mime: image.mime, data: "" };
    return { mime: image.mime || resolved.mime, data: resolved.data.toString("base64") };
  }
  async newSession(input: Partial<Session> = {}) {
    const cloud = cloudFor(input);
    const cwd = input.localAgent ? input.cwd! : cloud ? await cloud.cwd(input.employeeId && !input.taskId ? undefined : input.cwd) : resolve(input.cwd || process.cwd());
    assert(typeof cwd === "string" && cwd.length > 0, "cwd required");
    if (!input.localAgent && !cloud) assert((await stat(cwd)).isDirectory(), "cwd must be an existing directory");
    const s: Session = { ...input, id: id(), title: input.title || "新会话", cwd, createdAt: Date.now() };
    if (s.asyncCoordinator && !s.frozenSystem) s.frozenBashYieldSecs = 10;
    await this.saveSession(s);
    return s;
  }
  async saveSession(s: Session) {
    await this.run(
      "INSERT INTO sessions VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated=excluded.updated,employee=excluded.employee,task=excluded.task,owner=excluded.owner,source=excluded.source",
      s.id, JSON.stringify(s), Date.now(), s.employeeId || null, s.taskId || null, s.ownerId || null, s.stageSource || null,
    );
  }
  async session(key: string): Promise<Session> {
    const view=this.currentDeliveryFrameReadView();
    if(view?.sessions.has(key)){
      const data=view.sessions.get(key);assert(data!==undefined,"Session not found");
      return JSON.parse(data);
    }
    const row = await this.one("SELECT data FROM sessions WHERE id=?", key);
    assert(row, "Session not found");
    return JSON.parse(row.data);
  }
  async sessionsByIds(ids: readonly string[]): Promise<Map<string, Session>> {
    const unique = [...new Set(ids.filter(Boolean))];
    const out = new Map<string, Session>();
    if (!unique.length) return out;
    for (let i = 0; i < unique.length; i += 200) {
      const chunk = unique.slice(i, i + 200);
      const placeholders = chunk.map(() => "?").join(",");
      const rows = (await this.all(`SELECT id,data FROM sessions WHERE id IN (${placeholders})`, ...chunk)) as { id: string; data: string }[];
      for (const row of rows) out.set(row.id, JSON.parse(row.data));
    }
    return out;
  }
  async hasSession(key: string) { return !!(await this.one("SELECT 1 FROM sessions WHERE id=?", key)); }
  /** Every session, newest first: a full scan, so server paths use the indexed queries below instead. */
  async sessions(): Promise<Session[]> {
    return this.parseSessions(await this.all("SELECT data FROM sessions ORDER BY updated DESC"));
  }
  private parseSessions(rows: any[]): Session[] {
    return rows.map((r) => JSON.parse(r.data));
  }
  /** Sessions of one employee, task, owner or stage source (indexed columns), newest first. */
  async sessionsBy(column: "employee" | "task" | "owner" | "source", value: string): Promise<Session[]> {
    return this.parseSessions(await this.all(`SELECT data FROM sessions WHERE ${column}=? ORDER BY updated DESC`, value));
  }
  /** Ordinary conversations (no employee or task), newest first. */
  async plainSessions(): Promise<Session[]> {
    return this.parseSessions(await this.all("SELECT data FROM sessions WHERE employee IS NULL AND task IS NULL ORDER BY updated DESC"));
  }
  /** Employee chats and task sessions, newest first. */
  async employeeSessions(): Promise<Session[]> {
    return this.parseSessions(await this.all("SELECT data FROM sessions WHERE employee IS NOT NULL OR task IS NOT NULL ORDER BY updated DESC"));
  }
  /** Paginated visible (non-phaseRole) employee/task sessions, newest first, for debug inspection. */
  async employeeSessionsPage(opts: { limit: number; offset?: number }): Promise<{ sessions: Session[]; total: number; hasMore: boolean }> {
    const limit = Math.max(1, Math.min(1000, Math.floor(opts.limit)));
    const offset = Math.max(0, Math.floor(opts.offset || 0));
    const where = `(employee IS NOT NULL OR task IS NOT NULL) AND ${this.json("$.phaseRole")} IS NULL`;
    const [rows, countRow] = await Promise.all([
      this.all(`SELECT data FROM sessions WHERE ${where} ORDER BY updated DESC LIMIT ? OFFSET ?`, limit, offset),
      this.one(`SELECT COUNT(*) n FROM sessions WHERE ${where}`),
    ]);
    const sessions = this.parseSessions(rows);
    const total = Number(countRow?.n) || 0;
    return { sessions, total, hasMore: offset + sessions.length < total };
  }
  /** A session and the stage sessions derived from it, transitively. */
  async sessionFamily(key: string): Promise<Session[]> {
    const out = [await this.session(key)];
    for (let i = 0; i < out.length; i++) out.push(...(await this.sessionsBy("source", out[i].id)));
    return out;
  }
  async deleteSession(key: string) {
    for (const s of await this.sessionFamily(key)) {
      this.rowCache.delete(s.id);
      await this.deleteDynamicPrompts(s.id);
      await this.run("DELETE FROM objects WHERE kind IN (?,?,?,?,?) OR (kind='flow-call-cutover' AND id=?)", "flow-call:" + s.id, "flow-review:" + s.id, "flow-audit:" + s.id, "flow-audit-input:" + s.id, "flow-audit-input-chunk:" + s.id, s.id);
      await this.run("DELETE FROM objects WHERE kind IN (?,?,?)","review-evidence-source:"+s.id,"review-evidence-chunk:"+s.id,"review-evidence-checkpoint:"+s.id);
      await this.removeKind("dm-route-manifest-v1:"+s.id);
      await this.remove("dm-route-open-v1",s.id);
      await this.remove("dm-route-intake-v1",s.id);
      await this.remove(MSG_UPDATES_KIND, s.id);
      await this.run("DELETE FROM objects WHERE kind=?", "vega-control-undo:" + s.id);
      if (s.phaseRole) await this.remove(TASK_BRIEF_KIND, s.id);
      if ((s.asyncCoordinator || s.codingAdvisersV1) && !s.phaseRole) await this.remove("task-advisors", s.id);
      if (s.codingAdvisersV1 && !s.phaseRole) await this.remove(CODING_ADVISER_GATE_KIND, s.id);
      if (s.asyncCoordinator && !s.phaseRole) await this.remove(REVIEW_MEMORY_KIND, s.id);
      if (s.asyncCoordinator && !s.phaseRole) await this.remove(REVIEW_LEDGER_KIND, s.id);
      await this.run("DELETE FROM sessions WHERE id=?", s.id);
      await this.files.remove(this.files.dir(s), s.ownerId);
    }
  }
  /** Keep the session row; drop messages, folds, blob grants, context ledger and files. */
  async clearSessionHistory(key: string) {
    const existing = await this.session(key);
    await this.files.remove(this.files.dir(existing), existing.ownerId);
    this.rowCache.delete(key);
    await this.transaction(async () => {
      await this.run("DELETE FROM messages WHERE session=?", key);
      await this.run("DELETE FROM objects WHERE kind=?", "vega-control-undo:" + key);
      await this.run("DELETE FROM folds WHERE session=?", key);
      await this.run("DELETE FROM blob_access WHERE session=?", key);
      // 已读位置是按 seq 记的：新历史从 1 重新数，旧位置留着会让以后的未读永远算成 0。
      await this.run("DELETE FROM objects WHERE kind='read' AND id LIKE ?", "%/" + key);
      await this.remove("context-state", key);
      await this.run("DELETE FROM objects WHERE kind IN (?,?,?,?,?) OR (kind='flow-call-cutover' AND id=?)", "flow-call:" + key, "flow-review:" + key, "flow-audit:" + key, "flow-audit-input:" + key, "flow-audit-input-chunk:" + key, key);
      await this.run("DELETE FROM objects WHERE kind IN (?,?,?)","review-evidence-source:"+key,"review-evidence-chunk:"+key,"review-evidence-checkpoint:"+key);
      await this.removeKind("dm-route-manifest-v1:"+key);
      await this.remove("dm-route-open-v1",key);
      await this.remove("dm-route-intake-v1",key);
      await this.remove(MSG_UPDATES_KIND, key);
      if (existing.phaseRole) await this.remove(TASK_BRIEF_KIND, key);
      if ((existing.asyncCoordinator || existing.codingAdvisersV1) && !existing.phaseRole) await this.remove("task-advisors", key);
      if (existing.codingAdvisersV1 && !existing.phaseRole) await this.remove(CODING_ADVISER_GATE_KIND, key);
      if (existing.asyncCoordinator && !existing.phaseRole) await this.remove(REVIEW_MEMORY_KIND, key);
      if (existing.asyncCoordinator && !existing.phaseRole) await this.remove(REVIEW_LEDGER_KIND, key);
      await this.deleteDynamicPrompts(key);
      const session = await this.session(key);
      session.turnInProgress = false;
      await this.saveSession(session);
      await this.run("UPDATE sessions SET updated=? WHERE id=?", Date.now(), key);
    });
  }
  // Employee tasks and runs (see employee-rows.ts): plain rows keyed by id, JSON data, indexed by employee/status/group/chain/schedule.
  async employeeTasks(employee: string) {
    return (await this.all("SELECT id,data FROM employee_tasks WHERE employee=? ORDER BY created,seq", employee)) as { id: string; data: string }[];
  }
  /** Historical tag identities for one BOT, in earliest surviving task
   * order. This is a migration ordering hint, NOT a tag creation timestamp.
   * Fetch only tag fields; do not deserialize task bodies or runs. */
  async employeeTaskTagSeeds(employee: string) {
    return await this.all(
      `SELECT ${this.json("$.tag")} AS tag,${this.json("$.group.groupId")} AS groupId,${this.json("$.group.name")} AS groupName FROM employee_tasks WHERE employee=? ORDER BY created,seq`,
      employee,
    ) as { tag: string | null; groupId: string | null; groupName: string | null }[];
  }
  /** The Intent tab looks up a bounded page of active members, not the last N
   * historical entries. Drive the join from employee_tasks(employee,active)
   * and seek exact objects(kind,id) keys even when there are years of history.
   * The key is derived from the task's immutable recorded creation time, not
   * the row's import time (old records can legitimately have no timestamp). */
  async activeMatterMembers(employee:string,kind:string,limit:number,before?:string) {
    const sqlite=this.db.dialect==="sqlite",path="$.createdAt",value=this.jsonOf("t.data",path);
    const numericType=sqlite?"json_type(t.data,'$.createdAt')='integer'":"JSON_TYPE(JSON_EXTRACT(t.data,'$.createdAt'))='INTEGER'";
    const at=`CASE WHEN ${numericType} AND ${value} BETWEEN 0 AND 9007199254740991 THEN ${value} ELSE 0 END`;
    const key=sqlite?`printf('%016d:%s',${at},t.id)`:`CONCAT(LPAD(CAST(${at} AS CHAR),16,'0'),':',t.id)`;
    // With a cursor SQLite may otherwise choose the historical member index
    // as the outer loop, then rescan active tasks for every old member.
    const join=sqlite?"CROSS JOIN":"STRAIGHT_JOIN";
    return await this.all(`SELECT m.id,m.data AS member,t.id AS taskId,t.data AS task
      FROM employee_tasks t ${join} objects m ON m.kind=? AND m.id=${key}
      WHERE t.employee=? AND t.active=1${before?" AND m.id<?":""} ORDER BY m.id DESC LIMIT ?`,
      kind,employee,...(before?[before]:[]),limit) as {id:string;member:string;taskId:string;task:string}[];
  }
  /** All active tasks plus the most recent `finishedLimit` ended tasks (ordered by created,seq). By default excludes ended recurring child runs from the ended list. */
  async employeeTasksPage(
    employee: string,
    finishedLimit: number,
    opts?: { excludeScheduleChildren?: boolean },
  ): Promise<{ rows: { id: string; data: string }[]; totalFinishedTasks: number; hasMoreFinishedTasks: boolean }> {
    const limit = Math.max(0, Math.floor(finishedLimit));
    const excludeChildren = opts?.excludeScheduleChildren !== false;
    const endedWhere = excludeChildren
      ? "employee=? AND active=0 AND schedule_template_id IS NULL"
      : "employee=? AND active=0";
    const [activeRows, countRow, finishedRows] = await Promise.all([
      this.all("SELECT seq,created,id,data FROM employee_tasks WHERE employee=? AND active=1 ORDER BY created,seq", employee) as Promise<{ seq: number; created: number; id: string; data: string }[]>,
      this.one(`SELECT COUNT(*) n FROM employee_tasks WHERE ${endedWhere}`, employee),
      limit > 0
        ? (this.all(`SELECT seq,created,id,data FROM employee_tasks WHERE ${endedWhere} ORDER BY created DESC,seq DESC LIMIT ?`, employee, limit) as Promise<{ seq: number; created: number; id: string; data: string }[]>)
        : Promise.resolve([]),
    ]);
    const totalFinishedTasks = Number(countRow?.n) || 0;
    const merged = [...activeRows, ...finishedRows].sort(
      (a, b) => (Number(a.created) - Number(b.created)) || (Number(a.seq) - Number(b.seq)),
    );
    return {
      rows: merged.map(({ id, data }) => ({ id, data })),
      totalFinishedTasks,
      hasMoreFinishedTasks: totalFinishedTasks > finishedRows.length,
    };
  }
  /** Paginated child runs under one recurring schedule template, newest first (indexed by employee, schedule_template_id, schedule_run_seq). */
  async employeeScheduleChildRuns(
    employee: string,
    templateId: string,
    opts?: { limit?: number; beforeSeq?: number; filter?: ScheduleRunFilter },
  ): Promise<{ rows: { id: string; data: string; runSeq: number }[]; hasMore: boolean; nextBeforeSeq?: number }> {
    const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? 30)));
    const filter = opts?.filter || "notable";
    const clauses: string[] = ["employee=?", "schedule_template_id=?"];
    const params: any[] = [employee, templateId];
    if (filter === "notable") clauses.push("NOT (is_silent=1 AND status='done')");
    else if (filter === "delivered") clauses.push("status='done' AND is_silent=0");
    else if (filter === "silent") clauses.push("is_silent=1");
    else if (filter === "failed") clauses.push("status IN ('failed','cancelled','stopped')");
    else if (filter === "attention") clauses.push("status IN ('waiting','approval')");
    if (typeof opts?.beforeSeq === "number" && Number.isFinite(opts.beforeSeq) && opts.beforeSeq > 0) {
      clauses.push("schedule_run_seq<?");
      params.push(Math.floor(opts.beforeSeq));
    }
    const raw = (await this.all(
      `SELECT id,data,schedule_run_seq FROM employee_tasks WHERE ${clauses.join(" AND ")} ORDER BY schedule_run_seq DESC,created DESC,seq DESC LIMIT ?`,
      ...params,
      limit + 1,
    )) as { id: string; data: string; schedule_run_seq: number | null }[];
    const hasMore = raw.length > limit;
    const sliced = hasMore ? raw.slice(0, limit) : raw;
    const rows = sliced.map((r) => ({ id: r.id, data: r.data, runSeq: Number(r.schedule_run_seq) || 0 }));
    const lastSeq = rows.at(-1)?.runSeq || 0;
    return {
      rows,
      hasMore,
      ...(hasMore && lastSeq > 0 ? { nextBeforeSeq: lastSeq } : {}),
    };
  }
  /** Child runs created within [startMs, endMs) for a set of recurring schedule templates (used by schedule calendar views). */
  async employeeScheduleChildrenInRange(
    employee: string,
    templateIds: readonly string[],
    startMs: number,
    endMs: number,
  ): Promise<{ id: string; data: string }[]> {
    const unique = [...new Set(templateIds.filter(Boolean))];
    if (!unique.length || !(startMs < endMs)) return [];
    const out: { id: string; data: string }[] = [];
    for (let i = 0; i < unique.length; i += 200) {
      const chunk = unique.slice(i, i + 200);
      const placeholders = chunk.map(() => "?").join(",");
      const rows = (await this.all(
        `SELECT id,data FROM employee_tasks WHERE employee=? AND schedule_template_id IN (${placeholders}) AND created>=? AND created<? ORDER BY created,seq`,
        employee,
        ...chunk,
        startMs,
        endMs,
      )) as { id: string; data: string }[];
      out.push(...rows);
    }
    return out;
  }
  /** Active tasks plus any scheduled (possibly failed) tasks, avoiding ended history during scheduler ticks via indexed columns. */
  async employeeTickTasks(employee: string) {
    return (await this.all(
      "SELECT id,data FROM (SELECT id,data,created,seq FROM employee_tasks WHERE employee=? AND active=1 UNION ALL SELECT id,data,created,seq FROM employee_tasks WHERE employee=? AND active=0 AND has_schedule=1) t ORDER BY created,seq",
      employee,
      employee,
    )) as { id: string; data: string }[];
  }
  /** Only scheduled tasks of an employee (indexed by has_schedule), avoiding loading regular tasks. */
  async employeeScheduledTasks(employee: string) {
    return (await this.all(
      "SELECT id,data FROM employee_tasks WHERE employee=? AND has_schedule=1 ORDER BY created,seq",
      employee,
    )) as { id: string; data: string }[];
  }
  /** Tasks belonging to a specific group (optionally scoped to one member employee), via indexed group_id. */
  async employeeGroupTasks(groupId: string, employee?: string): Promise<{ id: string; employee: string; data: string }[]> {
    if (employee) {
      return (await this.all(
        "SELECT id,employee,data FROM employee_tasks WHERE group_id=? AND employee=? ORDER BY created,seq",
        groupId,
        employee,
      )) as { id: string; employee: string; data: string }[];
    }
    return (await this.all(
      "SELECT id,employee,data FROM employee_tasks WHERE group_id=? ORDER BY created,seq",
      groupId,
    )) as { id: string; employee: string; data: string }[];
  }
  /** Ungrouped tasks for an employee: recent window (by created>=sinceMs, bounded by limit) merged & deduped with all active ungrouped tasks, ordered by created ASC, seq ASC. Pure ANSI SQL (SQLite + MySQL). */
  async listUngroupedEmployeeTasks(
    employeeId: string,
    sinceMs: number,
    limit = 500,
  ): Promise<Array<{ id: string; employee: string; created: number; active: number; data: string }>> {
    const safeLimit = Math.max(0, Math.floor(Number.isFinite(limit) ? limit : 500));
    const [recentRows, activeRows] = await Promise.all([
      safeLimit > 0
        ? (this.all(
            "SELECT seq, id, employee, created, active, data FROM employee_tasks WHERE group_id IS NULL AND employee=? AND created>=? ORDER BY created ASC, seq ASC LIMIT ?",
            employeeId,
            sinceMs,
            safeLimit,
          ) as Promise<any[]>)
        : Promise.resolve([] as any[]),
      this.all(
        "SELECT seq, id, employee, created, active, data FROM employee_tasks WHERE group_id IS NULL AND employee=? AND active=1 ORDER BY created ASC, seq ASC",
        employeeId,
      ) as Promise<any[]>,
    ]);
    const byId = new Map<string, { seq: number; id: string; employee: string; created: number; active: number; data: string }>();
    for (const row of [...recentRows, ...activeRows]) {
      const rowId = String(row.id);
      if (byId.has(rowId)) continue;
      byId.set(rowId, {
        seq: Number(row.seq) || 0,
        id: rowId,
        employee: String(row.employee),
        created: Number(row.created) || 0,
        active: Number(row.active) || 0,
        data: String(row.data),
      });
    }
    return [...byId.values()]
      .sort((a, b) => (a.created - b.created) || (a.seq - b.seq))
      .map(({ id, employee, created, active, data }) => ({ id, employee, created, active, data }));
  }
  /** Atomically backfill group attribution onto an ungrouped employee task (pure ANSI SQL, SQLite + MySQL safe). */
  async backfillEmployeeTaskGroup(
    taskId: string,
    employeeId: string,
    mutate: (task: Record<string, unknown>) => { data: string; groupId: string } | null,
  ): Promise<boolean> {
    return await this.transaction(async () => {
      const row = await this.one(
        "SELECT data, group_id FROM employee_tasks WHERE id=? AND employee=?",
        taskId,
        employeeId,
      );
      if (!row || (row.group_id !== null && row.group_id !== undefined)) return false;
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(row.data));
      } catch {
        return false;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      const next = mutate(parsed as Record<string, unknown>);
      if (!next || typeof next.data !== "string" || typeof next.groupId !== "string" || !next.groupId) {
        return false;
      }
      const res = await this.run(
        "UPDATE employee_tasks SET data=?, group_id=? WHERE id=? AND employee=? AND group_id IS NULL",
        next.data,
        next.groupId,
        taskId,
        employeeId,
      );
      return (Number(res?.changes) || 0) > 0;
    });
  }
  /** Batch-fetch specific tasks by unique id without loading an employee's full task or run history. */
  async employeeTasksByIds(ids: readonly string[]): Promise<Map<string, { employee: string; task: any }>> {
    const unique = [...new Set(ids.filter(Boolean))];
    const out = new Map<string, { employee: string; task: any }>();
    if (!unique.length) return out;
    for (let i = 0; i < unique.length; i += 200) {
      const chunk = unique.slice(i, i + 200);
      const placeholders = chunk.map(() => "?").join(",");
      const rows = (await this.all(`SELECT id,employee,data FROM employee_tasks WHERE id IN (${placeholders})`, ...chunk)) as { id: string; employee: string; data: string }[];
      for (const row of rows) out.set(row.id, { employee: row.employee, task: JSON.parse(row.data) });
    }
    return out;
  }
  /** Only scoped title and matter identity, not full task/chain bodies.
   * Include the matter's user-facing name and its execution names; the
   * caller checks exact literal boundaries and refuses ambiguous candidates. */
  async sameDialogMentionedMatterTitles(employee:string,dialog:string,actor:string,clause:string) {
    const field=(name:string)=>this.jsonTextOf("data","$."+name);
    const title=field("title");
    return await this.all(`SELECT ${title} AS name,${field("matterId")} AS matter FROM employee_tasks
      WHERE employee=? AND group_id IS NULL AND ${field("chatSource.session")}=? AND COALESCE(${field("creatorId")},?)=? AND ${title}<>'' AND INSTR(?,${title})>0
      UNION
      SELECT ${title} AS name,id AS matter FROM objects WHERE kind=? AND ${field("scope.kind")}='dm' AND ${field("scope.actorId")}=? AND ${field("scope.dialogId")}=? AND ${title}<>'' AND INSTR(?,${title})>0
      LIMIT 33`,employee,dialog,actor,actor,clause,"matter:"+employee,actor,dialog,clause) as {name:string;matter:string|null}[];
  }
  /** Conservative local guard for the compact launch. Inspect only indexed
   * chain metadata; don't materialize the old tasks/transcripts. Any prior
   * annotation or Git/coding context keeps the established full launch path. */
  async chainNeedsRichLaunch(employee:string,chainId:string) {
    const field=(name:string)=>this.jsonTextOf("data","$."+name);
    return !!await this.one(`SELECT 1 AS ok FROM employee_tasks WHERE employee=? AND chain_id=? AND
      (COALESCE(${this.jsonLength("$.artifactReviews")},0)>0 OR
       COALESCE(${field("gitSnapshots")},'{}')<>'{}' OR
       ${field("workKind")}='coding' OR COALESCE(${field("codingDesign")},'{}')<>'{}')
      LIMIT 1`,employee,chainId);
  }
  /** Tasks belonging to one task chain of an employee, via indexed chain_id (no LONGTEXT LIKE scan). */
  async employeeTasksByChain(employee: string, chainId: string): Promise<any[]> {
    const rows = (await this.all(
      "SELECT data FROM employee_tasks WHERE employee=? AND chain_id=? ORDER BY created,seq",
      employee,
      chainId,
    )) as { data: string }[];
    return rows.map((row) => JSON.parse(row.data));
  }
  async putEmployeeTask(employee: string, id: string, active: boolean, created: number, data: string, meta?: EmployeeTaskMeta) {
    const extracted = extractTaskMeta(data, meta);
    await this.run(
      "INSERT INTO employee_tasks(id,employee,active,created,data,status,group_id,chain_id,has_schedule,schedule_template_id,schedule_run_seq,is_silent,has_active_child) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET employee=excluded.employee,active=excluded.active,data=excluded.data,status=excluded.status,group_id=excluded.group_id,chain_id=excluded.chain_id,has_schedule=excluded.has_schedule,schedule_template_id=excluded.schedule_template_id,schedule_run_seq=excluded.schedule_run_seq,is_silent=excluded.is_silent,has_active_child=excluded.has_active_child",
      id,
      employee,
      active ? 1 : 0,
      created,
      data,
      extracted.status,
      extracted.groupId,
      extracted.chainId,
      extracted.hasSchedule,
      extracted.scheduleTemplateId,
      extracted.scheduleRunSeq,
      extracted.isSilent,
      extracted.hasActiveChild,
    );
  }
  async deleteEmployeeTask(id: string) {
    // The derived requirement denominator has its own per-task object kind.
    // Delete it with the task row; historical published reports/diagnostics
    // have independent storage and must not be swept here.
    await this.transaction(async()=>{
      const existing=await this.employeeTask(id);
      if(existing)await removeMatterMembership(this,existing.employee,existing.task);
      await this.run("DELETE FROM objects WHERE kind=?",taskRequirementKind(id));
      await this.run("DELETE FROM employee_tasks WHERE id=?",id);
    });
  }
  /** One task without loading the employee's others. */
  async employeeTask(id: string): Promise<{ employee: string; task: any } | undefined> {
    const view=this.currentDeliveryFrameReadView();
    if(view?.taskId===id)return view.task&&{employee:view.task.employee,task:JSON.parse(view.task.data)};
    const row = await this.one("SELECT employee,data FROM employee_tasks WHERE id=?", id);
    return row && { employee: row.employee, task: JSON.parse(row.data) };
  }
  async activeTaskCount(employee: string) {
    return Number((await this.one("SELECT count(*) n FROM employee_tasks WHERE employee=? AND active=1 AND NOT (status='deferred' AND has_active_child=1)", employee))!.n);
  }
  /** Unfinished tasks whose status is running right now (drives the "working" avatar animation), via covering index. */
  async runningTaskCount(employee: string) {
    return Number((await this.one("SELECT count(*) n FROM employee_tasks WHERE employee=? AND active=1 AND status='running'", employee))!.n);
  }
  async employeeTaskCounts(employee: string): Promise<EmployeeTaskCounts> {
    const rows = (await this.all(
      "SELECT status,COUNT(*) n FROM employee_tasks WHERE employee=? AND active=1 AND NOT (status='deferred' AND has_active_child=1) GROUP BY status",
      employee,
    )) as { status: string; n: number }[];
    const counts = emptyTaskCounts();
    for (const row of rows) accumulateTaskCount(counts, String(row.status || ""), Number(row.n) || 0);
    return counts;
  }
  /** Batch active task counts for multiple employees in a single covering-index query. */
  async employeeTaskCountsByEmployees(employeeIds: readonly string[]): Promise<Map<string, EmployeeTaskCounts>> {
    const unique = [...new Set(employeeIds.filter(Boolean))];
    const out = new Map<string, EmployeeTaskCounts>();
    for (const emp of unique) out.set(emp, emptyTaskCounts());
    if (!unique.length) return out;
    for (let i = 0; i < unique.length; i += 200) {
      const chunk = unique.slice(i, i + 200);
      const placeholders = chunk.map(() => "?").join(",");
      const rows = (await this.all(
        `SELECT employee,status,COUNT(*) n FROM employee_tasks WHERE active=1 AND NOT (status='deferred' AND has_active_child=1) AND employee IN (${placeholders}) GROUP BY employee,status`,
        ...chunk,
      )) as { employee: string; status: string; n: number }[];
      for (const row of rows) {
        const counts = out.get(String(row.employee));
        if (counts) accumulateTaskCount(counts, String(row.status || ""), Number(row.n) || 0);
      }
    }
    return out;
  }
  async employeeRuns(employee: string) {
    return (await this.all("SELECT id,data FROM employee_runs WHERE employee=? ORDER BY id", employee)) as { id: number; data: string }[];
  }
  /** Runs relevant to schedule calendar views inside [startMs, endMs), avoiding full run history deserialization. */
  async employeeScheduleRuns(employee: string, scheduledTaskIds: readonly string[], startMs: number, endMs: number): Promise<any[]> {
    const atExpr = this.db.dialect === "sqlite"
      ? "CAST(json_extract(data,'$.at') AS INTEGER)"
      : "CAST(JSON_UNQUOTE(JSON_EXTRACT(data,'$.at')) AS SIGNED)";
    const wakeKindExpr = this.json("$.wake.kind");
    const uniqueIds = [...new Set(scheduledTaskIds.filter(Boolean))];
    let rows: { task: string; data: string }[];
    if (!uniqueIds.length) {
      rows = (await this.all(
        `SELECT task,data FROM employee_runs WHERE employee=? AND ${atExpr}>=? AND ${atExpr}<? AND ${wakeKindExpr}='schedule' ORDER BY id`,
        employee, startMs, endMs,
      )) as { task: string; data: string }[];
    } else if (uniqueIds.length <= 200) {
      const placeholders = uniqueIds.map(() => "?").join(",");
      rows = (await this.all(
        `SELECT task,data FROM employee_runs WHERE employee=? AND ${atExpr}>=? AND ${atExpr}<? AND (task IN (${placeholders}) OR ${wakeKindExpr}='schedule') ORDER BY id`,
        employee, startMs, endMs, ...uniqueIds,
      )) as { task: string; data: string }[];
    } else {
      const idSet = new Set(uniqueIds);
      const allInRange = (await this.all(
        `SELECT task,data FROM employee_runs WHERE employee=? AND ${atExpr}>=? AND ${atExpr}<? ORDER BY id`,
        employee, startMs, endMs,
      )) as { task: string; data: string }[];
      rows = allInRange.filter((row) => idSet.has(row.task) || row.data.includes('"schedule"'));
    }
    return rows.map((row) => JSON.parse(row.data));
  }
  async insertEmployeeRun(employee: string, task: string, data: string) {
    return (await this.run("INSERT INTO employee_runs(employee,task,data) VALUES(?,?,?)", employee, task, data)).lastId;
  }
  async updateEmployeeRun(id: number, data: string) { await this.run("UPDATE employee_runs SET data=? WHERE id=?", data, id); }
  async deleteEmployeeRun(id: number) { await this.run("DELETE FROM employee_runs WHERE id=?", id); }
  async dropEmployeeRows(employee: string) {
    await this.transaction(async()=>{
      // Enumerate only this employee's actual task IDs. No namespace prefix
      // or wildcard grant across other employees, tasks, or archived data.
      const ids=await this.all("SELECT id FROM employee_tasks WHERE employee=?",employee);
      for(let i=0;i<ids.length;i+=128){
        const kinds=ids.slice(i,i+128).map(row=>taskRequirementKind(String(row.id)));
        await this.run("DELETE FROM objects WHERE kind IN ("+kinds.map(()=>"?").join(",")+")",...kinds);
      }
      await this.run("DELETE FROM employee_tasks WHERE employee=?",employee);
      await this.run("DELETE FROM employee_runs WHERE employee=?",employee);
    });
  }
  private parseMessage(row: any): Message { return { ...JSON.parse(row.data), seq: Number(row.seq) }; }
  /**
   * Unread messages: one read marker (the last seq seen) per user and conversation, so reading writes one row per open,
   * never per message. Unread counts what others said after it: employees' visible replies and other users' messages in
   * a group (never tool output, system notices or the viewer's own messages); counting stops at UNREAD_MAX.
   */
  async readSeq(user: string, session: string) {
    return (await this.object<{ seq: number }>("read", user + "/" + session))?.seq || 0;
  }
  async lastViewedAt(user: string, session: string, lastAt: number, unread: number, knownReadSeq?: number) {
    if (!unread) return lastAt;
    const seq = knownReadSeq ?? await this.readSeq(user, session);
    return seq ? Math.min((await this.message(session, seq))?.at || 0, Math.max(0, lastAt - 1)) : 0;
  }
  async markRead(user: string, session: string, through?: number) {
    return this.transaction(async () => {
      const last = await this.lastSeq(session), previous = await this.readSeq(user, session);
      const seq = Math.min(last, through ?? last);
      if (seq > previous) await this.save("read", user + "/" + session, { seq });
      return Math.max(seq, previous);
    });
  }
  async unread(user: string, session: string, opts?: { lastSeq?: number; readSeq?: number }) {
    let after = opts?.readSeq ?? await this.readSeq(user, session), count = 0;
    if (opts?.lastSeq !== undefined && opts.lastSeq <= after) return 0;
    for (;;) {
      const rows = await this.all("SELECT seq,data FROM messages WHERE session=? AND seq>? ORDER BY seq LIMIT 200", session, after) as any[];
      for (const row of rows) {
        const m = this.parseMessage(row);
        if (isUnreadMessage(m, user) && ++count >= UNREAD_MAX) return count;
      }
      if (rows.length < 200) return count;
      after = Number(rows.at(-1).seq);
    }
  }
  // Small, typed host-only projection for graphs of sessions recorded before flow-call instrumentation.
  async flowReceiptRows(key: string, through: number, limit: number) {
    const role = this.json("$.role"), adviser = this.json("$.codingAdvice.role"), verdict = this.json("$.codingAdvice.status");
    const reviews = this.json("$.diagnostics.deliveryReview");
    return this.all(`SELECT seq,${this.json("$.at")} AS at,${adviser} AS adviser,${verdict} AS verdict,${reviews} AS reviews
      FROM messages WHERE session=? AND seq<=? AND (${role} IN ('tool','user') AND ${verdict} IN ('planned','reviewed','gaps')
        OR ${role}='tool' AND ${this.json("$.name")}='task_complete' AND ${reviews} IS NOT NULL) ORDER BY seq DESC LIMIT ?`, key, through, limit);
  }
  /** Task-performance diagnostics: bounded host metadata only. The caller
   * validates task/account/frame first. IDs below are internal join keys, not
   * part of the public response. Never select transcript/payload/model names. */
  async performanceRows(session: string, after: number, through: number, limit: number, toolDiagnostics=false) {
    const fields = ["role","at","runtime","error","codingGate","historicalRead","retiredContextReceipt",
      "name","callId","diagnostics.modelElapsedMs","diagnostics.attempts","diagnostics.emptyRetries","diagnostics.retryLatencyMs",
      "phaseWork.id","phaseWork.phase.seq","phaseWork.phase.callId","phaseWork.stage","phaseWork.queueMs","phaseWork.runMs"];
    const aliases = ["role","at","runtime","error","codingGate","historicalRead","retired","name","callId","modelElapsedMs","attempts","emptyRetries","retryLatencyMs",
      "workId","phaseSeq","phaseCallId","stage","queueMs","runMs"];
    const projections = fields.map((field,i) => {
      const expr=this.json("$."+field);
      // Provider IDs can include arbitrary opaque data. An oversized key
      // cannot be correlated safely, so report it as unavailable.
      return ["role","runtime","name","callId","workId","phaseCallId","stage"].includes(aliases[i])
        ? `CASE WHEN LENGTH(${expr})<=512 THEN ${expr} END AS ${aliases[i]}`
        : `${expr} AS ${aliases[i]}`;
    });
    const callFields = Array.from({length:8},(_,i)=>["id","name"].map(field=>{
      const path=`$.calls[${i}].${field}`;
      const expr=this.db.dialect==="sqlite"?`json_extract(data,'${path}')`:`JSON_UNQUOTE(JSON_EXTRACT(data,'${path}'))`;
      return `CASE WHEN LENGTH(${expr})<=512 THEN ${expr} END AS call${i}${field}`;
    })).flat();
    if(toolDiagnostics){
      // SQL returns only a fixed action enum; never an argument, URL,
      // selector, evaluation expression, query text, or tool result.
      // A private/replayed record invalidates the optional diagnostic.
      for(const field of ["privateResultRef","skillReplayHash"]){
        projections.push(`CASE WHEN ${this.json("$."+field)} IS NOT NULL THEN 1 ELSE 0 END AS ${field==="privateResultRef"?"privateReceipt":"replayedReceipt"}`);
      }
      for(let i=0;i<8;i++){
        // Array indices are host-generated constants. Match case exactly on
        // both dialects; never permit a DB collation to broaden the enum.
        const extract=(path:string)=>this.db.dialect==="sqlite"?`json_extract(data,'${path}')`:`JSON_UNQUOTE(JSON_EXTRACT(data,'${path}'))`;
        const literal=(path:string)=>this.db.dialect==="sqlite"?extract(path):`CAST(${extract(path)} AS BINARY)`;
        const name=literal(`$.calls[${i}].name`);
        const action=literal(`$.calls[${i}].arguments.action`);
        const op=literal(`$.calls[${i}].arguments.op`);
        const queryPath=`$.calls[${i}].arguments.query`;
        const query=extract(queryPath);
        const queryType=this.db.dialect==="sqlite"?`json_type(data,'${queryPath}')`:
          `LOWER(JSON_TYPE(JSON_EXTRACT(data,'${queryPath}')))`;
        // ECMAScript whitespace from the actual query trim rule, plus
        // conservative U+0085. Compare only existence of a bounded nonblank
        // request field, never the keyword, length or success of the read.
        const blanks=" \t\n\v\f\r\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
        const nonblank=this.db.dialect==="sqlite"?`(${query} GLOB '*[^${blanks}]*' AND INSTR(${query},CHAR(0))=0 AND LENGTH(${query})<=4096)`:
          `(REGEXP_LIKE(${query},'[^${blanks}]','c') AND LOCATE(CHAR(0),${query})=0 AND CHAR_LENGTH(${query})<=4096)`;
        const queryPresent=`(${queryType} IN ('text','string') AND ${nonblank})`;
        callFields.push(`CASE
          WHEN ${name}='browser_tabs' THEN CASE
            WHEN ${action}='open' THEN CASE WHEN ${queryPresent} THEN 'tabs_open_query_supplied' ELSE 'tabs_open' END
            WHEN ${action}='goto' THEN CASE WHEN ${queryPresent} THEN 'tabs_goto_query_supplied' ELSE 'tabs_goto' END
            WHEN ${action}='reload' THEN 'tabs_reload'
            WHEN ${action}='close' THEN 'tabs_close'
            WHEN ${action}='list' OR ${action} IS NULL THEN 'tabs_list'
            ELSE 'tabs_other' END
          WHEN ${name}='browser_view' THEN CASE WHEN ${queryPresent} THEN 'view_query_supplied' ELSE 'view_other' END
          WHEN ${name}='task_brief' THEN CASE
            WHEN ${op}='coverage' THEN 'brief_coverage'
            WHEN ${op}='evidence' THEN 'brief_evidence'
            WHEN ${op}='set' THEN 'brief_set'
            WHEN ${op}='read' OR ${op} IS NULL THEN 'brief_read'
            ELSE 'brief_other' END
          ELSE NULL END AS call${i}category`);
      }
    }
    return this.all(`SELECT seq,${projections.join(",")},${callFields.join(",")},
      ${this.jsonLength("$.calls")} AS callCount,CASE WHEN ${this.json("$.model")} IS NOT NULL THEN 1 ELSE 0 END AS hasModel
      FROM messages WHERE session=? AND seq>? AND seq<=? ORDER BY seq LIMIT ?`,session,after,through,limit);
  }
  /** Bounded SQL-only count of saved completion fields. No raw argument,
   * claim or evidence content is selected. Index is host-projected metadata. */
  async performanceCompletionClaimFields(session: string, seq: number, index: number, callId: string) {
    assert(Number.isSafeInteger(index)&&index>=0&&index<8,"Invalid completion call index");
    const sqlite=this.db.dialect==="sqlite",path=`$.calls[${index}].arguments.coverage`;
    const extract=(field:string)=>sqlite?`json_extract(m.data,'${field}')`:`JSON_UNQUOTE(JSON_EXTRACT(m.data,'${field}'))`;
    const callKey=extract(`$.calls[${index}].id`);
    const where=`m.session=? AND m.seq=? AND ${extract("$.role")}='assistant'
      AND ${extract(`$.calls[${index}].name`)}='task_complete' AND ${sqlite?callKey:`CAST(${callKey} AS BINARY)`}=?`;
    const meta=await this.one(`SELECT ${sqlite?`json_type(m.data,'${path}')`:`JSON_TYPE(JSON_EXTRACT(m.data,'${path}'))`} AS coverageType
      FROM messages m WHERE ${where}`,session,seq,callId);
    if(!meta)return;
    if(meta.coverageType==null)return {coverageItems:0,claimFields:0,nonemptyStringClaimFields:0};
    if(String(meta.coverageType).toLowerCase()!=="array")return;
    const size=await this.one(`SELECT ${sqlite?`json_array_length(m.data,'${path}')`:`JSON_LENGTH(m.data,'${path}')`} AS n
      FROM messages m WHERE ${where}`,session,seq,callId);
    if(size?.n==null)return;
    const n=Number(size.n);
    if(!Number.isSafeInteger(n)||n<0||n>256)return;
    if(n===0)return {coverageItems:0,claimFields:0,nonemptyStringClaimFields:0};
    // SQLite's json_each bare string values are not JSON documents.
    const claimType=sqlite?"CASE WHEN c.type='object' THEN json_type(c.value,'$.claim') END":
      `JSON_TYPE(JSON_EXTRACT(m.data,CONCAT('${path}[',c.ord-1,'].claim')))`;
    const claimValue=sqlite?"CASE WHEN c.type='object' THEN json_extract(c.value,'$.claim') END":
      `JSON_UNQUOTE(JSON_EXTRACT(m.data,CONCAT('${path}[',c.ord-1,'].claim')))`;
    const join=sqlite?`json_each(m.data,'${path}') c`:
      `JSON_TABLE(m.data,'${path}[*]' COLUMNS(ord FOR ORDINALITY)) c`;
    const counts=await this.one(`SELECT COUNT(*) AS coverageItems,
      COALESCE(SUM(CASE WHEN ${claimType} IS NOT NULL THEN 1 ELSE 0 END),0) AS claimFields,
      COALESCE(SUM(CASE WHEN ${claimType}='${sqlite?"text":"STRING"}' AND LENGTH(${claimValue})>0 THEN 1 ELSE 0 END),0) AS nonemptyStringClaimFields
      FROM messages m CROSS JOIN ${join} WHERE ${where}`,session,seq,callId);
    const items=Number(counts?.coverageItems),fields=Number(counts?.claimFields),nonempty=Number(counts?.nonemptyStringClaimFields);
    if(items!==n||!Number.isSafeInteger(fields)||!Number.isSafeInteger(nonempty)||nonempty<0||nonempty>fields||fields>n)return;
    return {coverageItems:items,claimFields:fields,nonemptyStringClaimFields:nonempty};
  }
  /** Only after the caller uniquely matches the frozen delivery digest.
   * Retrieve bounded coverage arguments, never the transcript, model or
   * unrelated completion parameters. These bytes are internal, not API data. */
  async performanceCompletionCoverage(session:string,seq:number,index:number,callId:string):Promise<unknown[]|undefined>{
    assert(Number.isSafeInteger(index)&&index>=0&&index<8,"Invalid completion call index");
    const sqlite=this.db.dialect==="sqlite",prefix=`$.calls[${index}]`,path=prefix+".arguments.coverage";
    const extract=(field:string)=>sqlite?`json_extract(data,'${field}')`:`JSON_UNQUOTE(JSON_EXTRACT(data,'${field}'))`;
    const type=(field:string)=>sqlite?`json_type(data,'${field}')`:`JSON_TYPE(JSON_EXTRACT(data,'${field}'))`;
    const key=extract(prefix+".id"),value=extract(path);
    const row=await this.one(`SELECT CASE WHEN ${type(prefix+".arguments.outlineReviewRetry")} IS NULL AND
      ${type(path)}='${sqlite?"array":"ARRAY"}' AND LENGTH(${value})<=262144 THEN ${value} END AS coverage
      FROM messages WHERE session=? AND seq=? AND ${extract("$.role")}='assistant' AND
      ${extract(prefix+".name")}='task_complete' AND ${sqlite?key:`CAST(${key} AS BINARY)`}=?`,session,seq,callId);
    if(typeof row?.coverage!=="string")return;
    try{const values=JSON.parse(row.coverage);if(Array.isArray(values)&&values.length<=256)return values;}catch{}
  }
  /** Classify only an intact saved delivery receipt against an authorized
   * frozen digest. An unreadable compacted receipt is NOT proof of a
   * different submission. No archived content is opened or selected. */
  async performanceCompletionDigestMatch(session:string,seq:number,callId:string,digest:string):Promise<"matched"|"different"|"unavailable">{
    if(!/^[a-f0-9]{64}$/.test(digest))return "unavailable";
    const sqlite=this.db.dialect==="sqlite",text=this.json("$.text"),callKey=this.json("$.callId");
    const nested=(path:string)=>sqlite?`json_extract(${text},'${path}')`:`JSON_UNQUOTE(JSON_EXTRACT(${text},'${path}'))`;
    const type=(path:string)=>sqlite?`json_type(${text},'${path}')`:`JSON_TYPE(JSON_EXTRACT(${text},'${path}'))`;
    const savedDigest=nested("$.hostAcceptance.digest");
    const validDigest=sqlite?`LENGTH(${savedDigest})=64 AND ${savedDigest} NOT GLOB '*[^a-f0-9]*'`:
      `REGEXP_LIKE(${savedDigest},'^[a-f0-9]{64}$','c')`;
    const archived=["$.archivePath","$.truncated","$.previewTruncated","$.inlineTruncated"].map(path=>`${type(path)} IS NOT NULL`).join(" OR ");
    const row=await this.one(`SELECT CASE WHEN ${this.json("$.reviewEvidence")} IS NOT NULL OR ${this.json("$.privateResultRef")} IS NOT NULL
      THEN 'unavailable' WHEN NOT COALESCE(${sqlite?"json_valid":"JSON_VALID"}(${text}),0) THEN 'unavailable'
      WHEN ${archived} THEN 'unavailable'
      WHEN ${sqlite?`${type("$.ok")}='false'`:`${type("$.ok")}='BOOLEAN' AND ${nested("$.ok")}='false'`} THEN 'different'
      WHEN ${sqlite?`${type("$.ok")}='true'`:`${type("$.ok")}='BOOLEAN' AND ${nested("$.ok")}='true'`}
        AND ${type("$.hostAcceptance.digest")}='${sqlite?"text":"STRING"}' AND ${validDigest}
      THEN CASE WHEN ${sqlite?savedDigest:`CAST(${savedDigest} AS BINARY)`}=? THEN 'matched' ELSE 'different' END
      ELSE 'unavailable' END AS outcome FROM messages WHERE session=? AND seq=? AND ${this.json("$.role")}='tool'
      AND ${this.json("$.name")}='task_complete' AND ${sqlite?callKey:`CAST(${callKey} AS BINARY)`}=?`,digest,session,seq,callId);
    return row?.outcome==="matched"||row?.outcome==="different"?row.outcome:"unavailable";
  }
  async performanceStageSessions(root: string, limit: number): Promise<Session[]> {
    const rows = await this.all("SELECT data FROM sessions WHERE source=? ORDER BY id LIMIT ?",root,limit);
    return rows.map(row=>JSON.parse(row.data) as Session);
  }
  /** Optional terminal diagnostic membership fence: internal IDs only,
   * not a second read of session data or prompts. */
  async performanceStageIds(root:string,limit:number):Promise<string[]>{
    const rows=await this.all("SELECT id FROM sessions WHERE source=? ORDER BY id LIMIT ?",root,limit);
    return rows.map(row=>row.id);
  }
  async performanceAdvisorLinks(root: string, limit: number) {
    return this.all(`SELECT ${this.json("$.sessionId")} AS sessionId,${this.json("$.startMsgSeq")} AS startMsgSeq,
      ${this.json("$.anchor")} AS anchor,${this.json("$.role")} AS role
      FROM objects WHERE kind=? ORDER BY id LIMIT ?`,"flow-call:"+root,limit);
  }
  async performanceRuns(employee: string, task: string, session: string, limit: number) {
    return this.all(`SELECT ${this.json("$.at")} AS at,${this.json("$.ended")} AS ended
      FROM employee_runs WHERE employee=? AND task=? AND ${this.json("$.session") }=? ORDER BY id LIMIT ?`,employee,task,session,limit);
  }
  async performanceUsage(user: string, employee: string, task: string, sessions: readonly string[], from: number, through: number, limit: number) {
    if(!sessions.length)return [];
    const fields=["session","requestId","outcome","usageComplete","input","output","cacheRead","cacheWrite","total"];
    return this.all(`SELECT at,${fields.map(field=>`${this.json("$."+field)} AS ${field}`).join(",")}
      FROM token_usage WHERE user=? AND employee=? AND task=? AND at>=? AND at<=?
      AND ${this.json("$.session")} IN (${sessions.map(()=>"?").join(",")}) ORDER BY at,id LIMIT ?`,
      user,employee,task,from,through,...sessions,limit);
  }
  async performanceNotice(session: string, noticeId: string) {
    return this.one(`SELECT ${this.json("$.at")} AS at,${this.json("$.updatedAt")} AS updatedAt,
      ${this.json("$.topicTaskId")} AS taskId,${this.json("$.deliveryVersion.id")} AS versionId,
      ${this.json("$.delivery")} AS delivery,${this.json("$.conclusion")} AS conclusion
      FROM messages WHERE session=? AND actor='$task-notice' AND client=?`,session,noticeId);
  }
  /** Indexed run range; never materialize private reasoning, tool payloads, or image/opaque blobs. */
  async diagnosticAdvisorRows(session: string, start: number, end: number, limit: number, chars: number) {
    const role = this.json("$.role"), text = this.json("$.text");
    return this.all(`SELECT seq,${role} AS role,SUBSTR(${this.json("$.model")},1,129) AS model,SUBSTR(${text},1,?) AS text
      FROM messages WHERE session=? AND seq>=? AND seq<? AND ${role} IN ('user','assistant')
      AND ${this.json("$.runtime")} IS NULL ORDER BY seq LIMIT ?`, chars + 1, session, start, end, limit + 1);
  }
  // Restrict to the tiny source suffix using the session+seq index. A fresh
  // context, abort or replacement proposal invalidates a pending DM route.
  async invalidDmRouteSuffix(sid:string,source:number,batch:number){
    return !!await this.one(`SELECT 1 AS ok FROM messages WHERE session=? AND seq>? AND
      (${this.json("$.newSession") }=? OR ${this.json("$.runtime")}='turn_aborted' OR
       (seq>? AND ${this.json("$.role")}='assistant' AND ${this.jsonLength("$.calls")}>0)) LIMIT 1`,
      sid,source,this.db.dialect==="sqlite"?1:"true",batch);
  }
  /** Newest message of a session, optionally only an assistant message or one with images. */
  async lastMessage(key: string, only?: "assistant" | "user" | "images"): Promise<Message | undefined> {
    const where = only === "assistant" || only === "user" ? ` AND ${this.json("$.role")}='${only}'` : only === "images" ? ` AND ${this.jsonLength("$.images")}>0` : "";
    const row = await this.one(`SELECT seq,data FROM messages WHERE session=?${where} ORDER BY seq DESC LIMIT 1`, key);
    return row && this.parseMessage(row);
  }
  /**
   * Newest-first messages whose JSON field equals value (or is present, when value is undefined); parsed one at a time
   * until `match` accepts one.
   */
  async findMessage(key: string, field: string, value: string | number | boolean | undefined, match: (m: Message) => boolean = () => true): Promise<Message | undefined> {
    // Compare JSON values: SQLite extracts true as 1; MySQL compares against the value as JSON.
    const sqlite = this.db.dialect === "sqlite", extracted = this.json(field);
    const test = value === undefined ? `${extracted} IS NOT NULL` : sqlite ? `${extracted}=?` : `JSON_EXTRACT(data,'${field}')=CAST(? AS JSON)`;
    const params = value === undefined ? [] : [sqlite ? (typeof value === "boolean" ? Number(value) : value) : JSON.stringify(value)];
    for (const row of await this.all(`SELECT seq,data FROM messages WHERE session=? AND ${test} ORDER BY seq DESC`, key, ...params)) {
      const m = this.parseMessage(row);
      if (match(m)) return m;
    }
  }
  /** Select only task notice candidates for the requested chat families. The session
   * has already been authorized by the caller; no worker/private conversation is joined. */
  async chatVersionNotices(key: string, taskIds: readonly string[]): Promise<Message[]> {
    if (!taskIds.length) return [];
    const list = taskIds.map(()=>"?").join(",");
    const topic = this.json("$.topicTaskId");
    const first = this.db.dialect === "sqlite" ? "json_extract(data,'$.tasks[0].id')" : "JSON_UNQUOTE(JSON_EXTRACT(data,'$.tasks[0].id'))";
    const version = this.json("$.deliveryVersion"), requirement = this.json("$.requirementNoticeVersion");
    return (await this.all(`SELECT seq,data FROM messages WHERE session=? AND actor='$task-notice'
      AND COALESCE(${topic},${first}) IN (${list})
      AND (${version} IS NOT NULL OR ${requirement} IS NOT NULL OR ${this.json("$.text")} LIKE '**需求理解 · V%')
      ORDER BY seq`,key,...taskIds)).map(r=>this.parseMessage(r));
  }
  /** The message a sender already stored under its idempotency key (actorId + clientMessageId). */
  async clientMessage(key: string, actor: string, client: string) {
    const row = await this.one("SELECT seq,data FROM messages WHERE session=? AND actor=? AND client=?", key, actor, client);
    return row && this.parseMessage(row);
  }
  async lastSeq(key: string) {
    return Number((await this.one("SELECT COALESCE(MAX(seq),0) n FROM messages WHERE session=?", key))!.n);
  }
  /** Batch MAX(seq) per session via primary key index, avoiding per-session queries when checking unread=0. */
  async lastSeqs(sessions: readonly string[]): Promise<Map<string, number>> {
    const unique = [...new Set(sessions.filter(Boolean))];
    const out = new Map<string, number>();
    if (!unique.length) return out;
    for (let i = 0; i < unique.length; i += 200) {
      const chunk = unique.slice(i, i + 200);
      const placeholders = chunk.map(() => "?").join(",");
      const rows = (await this.all(
        `SELECT session,COALESCE(MAX(seq),0) n FROM messages WHERE session IN (${placeholders}) GROUP BY session`,
        ...chunk,
      )) as { session: string; n: number }[];
      for (const row of rows) out.set(String(row.session), Number(row.n) || 0);
    }
    return out;
  }
  /** Batch newest message per session in one PK join query. */
  async lastMessages(sessions: readonly string[]): Promise<Map<string, Message>> {
    const unique = [...new Set(sessions.filter(Boolean))];
    const out = new Map<string, Message>();
    if (!unique.length) return out;
    for (let i = 0; i < unique.length; i += 200) {
      const chunk = unique.slice(i, i + 200);
      const placeholders = chunk.map(() => "?").join(",");
      const rows = (await this.all(
        `SELECT m.session,m.seq,m.data FROM messages m INNER JOIN (SELECT session,MAX(seq) max_seq FROM messages WHERE session IN (${placeholders}) GROUP BY session) top ON m.session=top.session AND m.seq=top.max_seq`,
        ...chunk,
      )) as { session: string; seq: number; data: string }[];
      for (const row of rows) out.set(String(row.session), this.parseMessage(row));
    }
    return out;
  }
  async message(key: string, seq: number): Promise<Message | undefined> {
    const row = await this.one("SELECT seq,data FROM messages WHERE session=? AND seq=?", key, seq);
    return row && this.parseMessage(row);
  }
  async quote(key: string, seq: number): Promise<NonNullable<Message["quote"]>> {
    assert(Number.isSafeInteger(seq) && seq > 0, "Invalid quoted message");
    const message = await this.message(key, seq);
    const quote = message && quoteOf(message);
    assert(quote, "Quoted message not found in this conversation");
    const routeDigest=message&&quoteOrderDigest(message);
    return routeDigest?{...quote,routeDigest}:quote;
  }
  /** Historical raw-proof redaction needs the assistant calls, never whole
   * user messages, images or tool payloads. Restrict by these exact frames;
   * return every matching call, without a limit, cursor, or cross-read cache. */
  async proofVaultCallIds(sessions:readonly string[]):Promise<Set<string>>{
    const keys=[...new Set(sessions)];
    assert(keys.length>=1&&keys.length<=2&&keys.every(Boolean),"Invalid proof scope");
    const role=this.json("$.role"),calls=this.json("$.calls");
    const rows=await this.all(`SELECT ${role} AS proof_role,${calls} AS proof_calls FROM messages WHERE session IN (${keys.map(()=>"?").join(",")}) AND ${role}='assistant' AND ${calls} IS NOT NULL`,...keys);
    const ids=new Set<string>();
    for(const row of rows){
      if(row.proof_role!=="assistant")continue;
      // mysql2 may supply an already-parsed array. A malformed non-array
      // authorization record must not turn into a successful redaction gate.
      const parsed:unknown=typeof row.proof_calls==="string"?JSON.parse(row.proof_calls):row.proof_calls;
      if(parsed==null)continue;
      assert(Array.isArray(parsed),"Invalid proof call record");
      for(const call of parsed)if(call.name==="vault_get"){
        const value=call.arguments?.credentialId??call.arguments?.id;
        if(typeof value==="string"&&value.trim())ids.add(value.trim());
      }
    }
    return ids;
  }
  async messages(key: string): Promise<Message[]> {
    return (await this.all("SELECT seq,data FROM messages WHERE session=? ORDER BY seq", key)).map((r) => this.parseMessage(r));
  }
  /**
   * Read-only rows shared across callers (frozen). Messages are append-only, so only rows after the cached maximum
   * are parsed; any other change (clear, delete) is detected by the count/maximum and reloads the session.
   */
  async sharedMessages(key: string): Promise<{ rows: readonly Readonly<Message>[]; revision: string }> {
    const top = (await this.one("SELECT COALESCE(MAX(seq),0) m, COUNT(*) n FROM messages WHERE session=?", key)) as { m: number; n: number };
    const max = Number(top.m), count = Number(top.n);
    let cached = this.rowCache.get(key);
    if (cached && max > cached.max) {
      const from = cached.max, more = await this.all("SELECT seq,data FROM messages WHERE session=? AND seq>? ORDER BY seq", key, from);
      // Another caller may have extended the same cache meanwhile.
      if (cached.max === from) {
        for (const r of more) cached.rows.push(Object.freeze(this.parseMessage(r)));
        cached.max = Math.max(from, ...more.map((r) => Number(r.seq)));
      }
    }
    if (!cached || cached.max !== max || cached.rows.length !== count) {
      cached = { max, rows: (await this.messages(key)).map((m) => Object.freeze(m)) };
      cached.max = cached.rows.at(-1)?.seq ?? 0;
    }
    this.rowCache.delete(key);
    this.rowCache.set(key, cached);
    while (this.rowCache.size > 32) this.rowCache.delete(this.rowCache.keys().next().value!);
    return { rows: cached.rows, revision: `${cached.max}:${cached.rows.length}` };
  }
  /** Chat history window: the newest `limit` messages before `before`, or every message after `after`. */
  async messagePage(key: string, { before, after, limit }: { before?: number; after?: number; limit?: number }): Promise<{ messages: Message[]; hasMore: boolean }> {
    const older = async (seq: number | undefined) => seq !== undefined && !!(await this.one("SELECT 1 FROM messages WHERE session=? AND seq<? LIMIT 1", key, seq));
    if (after !== undefined) {
      const messages = (await this.all("SELECT seq,data FROM messages WHERE session=? AND seq>? ORDER BY seq", key, after)).map((r) => this.parseMessage(r));
      return { messages, hasMore: await older(messages[0]?.seq ?? after + 1) };
    }
    const rows = await this.all(`SELECT seq,data FROM messages WHERE session=? AND seq<? ORDER BY seq DESC${limit === undefined ? "" : " LIMIT " + Math.max(0, Math.floor(limit))}`, key, before ?? Number.MAX_SAFE_INTEGER);
    const messages = rows.reverse().map((r) => this.parseMessage(r));
    return { messages, hasMore: await older(messages[0]?.seq) };
  }
  /** Fetch specific messages of a session by seq (primary-key indexed). */
  async messagesBySeqs(key: string, seqs: readonly number[]): Promise<Message[]> {
    const unique = [...new Set(seqs.filter((n) => Number.isSafeInteger(n) && n >= 1))];
    if (!unique.length) return [];
    const placeholders = unique.map(() => "?").join(",");
    const rows = await this.all(
      `SELECT seq,data FROM messages WHERE session=? AND seq IN (${placeholders}) ORDER BY seq`,
      key,
      ...unique,
    );
    return rows.map((r) => this.parseMessage(r));
  }
  /** Monotonic per-session revision & seqs of messages updated in place after `afterRev`. */
  async updatedMessageSeqs(key: string, afterRev = 0): Promise<{ rev: number; seqs: number[] }> {
    const record = await this.object<MessageUpdatesRecord>(MSG_UPDATES_KIND, key);
    if (!record || !Number.isSafeInteger(record.rev) || record.rev <= 0) return { rev: 0, seqs: [] };
    const entries = Array.isArray(record.entries) ? record.entries : [];
    const seqs = entries.filter((e) => Number.isSafeInteger(e.seq) && e.seq >= 1 && e.rev > afterRev).map((e) => e.seq);
    return { rev: record.rev, seqs };
  }
  // Reuse the per-session message index under a reserved actor. The serialized
  // writer covers both the lookup and the insert (also in an outer task tx).
  // A rollback leaves neither a claim nor a push notification behind.
  async publishTaskNotice<T>(key: string, message: Message, write: () => Promise<T>) {
    return this.transaction(async () => {
      if (message.taskNoticeId && await this.clientMessage(key, "$task-notice", message.taskNoticeId)) return;
      return write();
    });
  }
  /**
   * Insert or update an indexed `$task-notice` message row in place.
   * Updating preserves `seq` and original `at`, stamps `updatedAt`, invalidates `rowCache`,
   * and records the mutated `seq` in `msg-updates` so incremental `?after=` syncs pick it up.
   */
  /** Only a persisted single-call auto proposal is recoverable; a mixed batch
   * would require inventing the missing receipts of its other tool calls. */
  async captureAdaptiveReviewCall(key:string,seq:number,callId:string):Promise<AdaptiveReviewCallBinding|undefined> {
    if(!Number.isSafeInteger(seq)||seq<=0||!callId)return;
    const author=await this.message(key,seq),call=author?.calls?.[0];
    if(!author||author.role!=="assistant"||author.error||author.runtime||author.retiredContextReceipt||
      author.deliveryReviewMode!=="auto"||author.deliveryReviewEnabled!==true||author.calls?.length!==1||
      call?.name!=="task_complete"||call.id!==callId)return;
    return {seq,callId,digest:createHash("sha256").update(JSON.stringify([key,author.seq,author.at,call,...(author.experimentalCausalChain===true?["causal-index-v1"]:[])])).digest("hex")};
  }
  private async adaptivePendingRow(key:string,jobId:string,binding:AdaptiveReviewCallBinding|undefined,recover:boolean) {
    if(!binding||!jobId)return;
    const actual=await this.captureAdaptiveReviewCall(key,binding.seq,binding.callId);
    if(!actual||actual.digest!==binding.digest)return;
    // No further controller turn belongs to this parked single call.
    const rows=await this.all("SELECT seq,data FROM messages WHERE session=? AND seq>? ORDER BY seq LIMIT 2",key,binding.seq);
    if(!rows.length&&recover) {
      // A real persisted author and committed job establish pending; restore
      // only the missing host append. No worker replay or synthetic model answer.
      return this.append(key,{role:"tool",callId:binding.callId,name:"task_complete",
        text:JSON.stringify({...adaptiveReviewPendingValue(jobId),recoveredPending:true})});
    }
    if(rows.length!==1)return;
    const row=this.parseMessage(rows[0]);
    if(row.role!=="tool"||row.callId!==binding.callId||row.name!=="task_complete"||row.error||row.retiredContextReceipt||!row.text)return;
    try{const value=JSON.parse(row.text);if(value.ok===true&&value.code==="delivery_review_pending"&&value.jobId===jobId)return row;}catch{}
  }
  async ensureAdaptiveReviewReceipt(key:string,jobId:string,binding:AdaptiveReviewCallBinding|undefined) {
    return this.transaction(async()=>Boolean(await this.adaptivePendingRow(key,jobId,binding,true)));
  }
  /** Final receipt and task acceptance share the writer transaction. A lost or
   * mismatched authoring call is not an acceptance receipt. */
  async settleAdaptiveReviewReceipt(key:string,jobId:string,binding:AdaptiveReviewCallBinding|undefined,
    completed:Record<string,unknown>,attempts:import("./review-requests").ReviewAttempt[],recover:boolean) {
    return this.transaction(async()=>{
      const row=await this.adaptivePendingRow(key,jobId,binding,recover);
      if(!row?.seq)return false;
      const recoveredPending=JSON.parse(row.text!).recoveredPending===true;
      const now=Date.now();
      const last={...row,updatedAt:now,text:JSON.stringify({ ...completed, initialStatus:"pending_review", jobId, ...(recoveredPending&&{recoveredPending:true}) }), error: completed.ok===false,
        diagnostics:{...row.diagnostics, attempts:attempts.length, deliveryReview:attempts}};
      await this.run("UPDATE messages SET data=? WHERE session=? AND seq=?", JSON.stringify(last),key,row.seq);
      await this.run("UPDATE sessions SET updated=? WHERE id=?",now,key);
      const prev=(await this.object<MessageUpdatesRecord>(MSG_UPDATES_KIND,key))||{rev:0,entries:[]};
      const rev=prev.rev+1;await this.save(MSG_UPDATES_KIND,key,{rev,entries:[...prev.entries.filter(e=>e.seq!==row.seq),{seq:row.seq,rev}].slice(-64)});
      this.rowCache.delete(key); this.afterCommit(()=>this.rowCache.delete(key));
      return true;
    });
  }
  /** Retire a parked legacy LLM review without inventing a successful delivery.
   * Caller holds the task/job writer CAS; the exact persisted author/receipt
   * binding is revalidated here and historical diagnostics remain unchanged. */
  async retireAdaptiveReviewReceipt(key:string,jobId:string,binding:AdaptiveReviewCallBinding|undefined,recover=false) {
    return this.transaction(async()=>{
      const row=await this.adaptivePendingRow(key,jobId,binding,recover);
      if(!row?.seq)return false;
      const recoveredPending=JSON.parse(row.text!).recoveredPending===true;
      const now=Date.now();
      const last:Message={...row,updatedAt:now,error:true,text:JSON.stringify({
        ok:false,code:"delivery_review_retired",initialStatus:"pending_review",jobId,
        message:"独立交付复核已停用；原稿保留，尚未验收。可继续宿主核验。",
        ...(recoveredPending&&{recoveredPending:true})
      })};
      await this.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify(last),key,row.seq);
      await this.run("UPDATE sessions SET updated=? WHERE id=?",now,key);
      const prev=(await this.object<MessageUpdatesRecord>(MSG_UPDATES_KIND,key))||{rev:0,entries:[]};
      const rev=prev.rev+1;
      await this.save(MSG_UPDATES_KIND,key,{rev,entries:[...prev.entries.filter(e=>e.seq!==row.seq),{seq:row.seq,rev}].slice(-64)});
      this.rowCache.delete(key);this.afterCommit(()=>this.rowCache.delete(key));
      return true;
    });
  }
  async upsertTaskNotice(
    key: string,
    noticeId: string,
    build: (existing?: Message) => Message | null | undefined | Promise<Message | null | undefined>,
  ): Promise<{ row: Message; updated: boolean } | undefined> {
    return this.transaction(async () => {
      const existing = await this.clientMessage(key, "$task-notice", noticeId);
      const next = await build(existing);
      if (!next) return undefined;
      if (existing?.seq) {
        const now = Date.now();
        const row: Message = {
          ...next,
          seq: existing.seq,
          at: existing.at || next.at || now,
          updatedAt: now,
          taskNoticeId: noticeId,
        };
        await this.persistMessageUpdate(key, existing.seq, row, now);
        return { row, updated: true };
      }
      const row = await this.append(key, { ...next, taskNoticeId: noticeId });
      return { row, updated: false };
    });
  }
  async updateControlReceipt(key: string, row: Message) {
    assert(this.db.inTransaction && row.seq && row.role === "tool" && row.name === "vega_control" && row.vegaControl,
      "Invalid settings receipt");
    const now = Date.now();
    await this.persistMessageUpdate(key, row.seq, { ...row, updatedAt: now }, now);
  }
  private async persistMessageUpdate(key: string, seq: number, row: Message, now: number) {
    await this.run("UPDATE messages SET data=? WHERE session=? AND seq=?", JSON.stringify(row), key, seq);
    await this.run("UPDATE sessions SET updated=? WHERE id=?", now, key);
    const prev = (await this.object<MessageUpdatesRecord>(MSG_UPDATES_KIND, key)) || { rev: 0, entries: [] };
    const rev = (Number.isSafeInteger(prev.rev) ? prev.rev : 0) + 1;
    const entries = [
      ...(Array.isArray(prev.entries) ? prev.entries.filter((e) => e.seq !== seq) : []),
      { seq: seq, rev },
    ].slice(-64);
    await this.save(MSG_UPDATES_KIND, key, { rev, entries });
    this.rowCache.delete(key);
    this.afterCommit(() => this.rowCache.delete(key));
  }
  private messageIndex(m: Message) {
    if (m.role === "assistant" && m.taskNoticeId) return ["$task-notice", m.taskNoticeId];
    return m.actorId && m.clientMessageId ? [m.actorId, m.clientMessageId] : [null, null];
  }
  async append(key: string, m: Message, after = 0) {
    // In a transaction, so concurrent appends to one session get distinct, gapless seq numbers.
    return await this.transaction(async () => {
          const seq = Math.max(after, await this.lastSeq(key)) + 1, row = { ...m, seq, at: m.at || Date.now() };
          const client = this.messageIndex(m);
          await this.run("INSERT INTO messages VALUES(?,?,?,?,?)", key, seq, JSON.stringify(row), ...client);
          await this.run("UPDATE sessions SET updated=? WHERE id=?", Date.now(), key);
          return row;
        });
  }
  /**
   * Append multiple messages to one session in a single atomic transaction with gapless sequential `seq` numbers,
   * optionally saving dynamic prompt snapshots in the same commit.
   */
  async appendMany(
    key: string,
    messages: readonly Message[],
    opts?: { dynamicPrompts?: { key: string; record: DynamicPromptRecord } },
  ): Promise<Message[]> {
    if (!messages.length && !opts?.dynamicPrompts) return [];
    return await this.transaction(async () => {
      const rows: Message[] = [];
      if (messages.length) {
        let seq = await this.lastSeq(key);
        const now = Date.now();
        for (const m of messages) {
          seq += 1;
          rows.push({ ...m, seq, at: m.at || now });
        }
        const chunkSize = 50;
        for (let i = 0; i < rows.length; i += chunkSize) {
          const chunk = rows.slice(i, i + chunkSize);
          const placeholders = chunk.map(() => "(?,?,?,?,?)").join(",");
          const params: unknown[] = [];
          for (const row of chunk) {
            const client = this.messageIndex(row);
            params.push(key, row.seq!, JSON.stringify(row), ...client);
          }
          await this.run(`INSERT INTO messages VALUES ${placeholders}`, ...params);
        }
        await this.run("UPDATE sessions SET updated=? WHERE id=?", Date.now(), key);
      }
      if (opts?.dynamicPrompts) {
        await this.saveDynamicPrompts(opts.dynamicPrompts.key, opts.dynamicPrompts.record);
      }
      return rows;
    });
  }
  async fork(key: string) {
    const source = await this.session(key);
    assert(!source.taskId && !source.employeeId, "Employee history must continue through its workspace");
    const wsRoot = await this.files.workspaceArchiveRoot(source.ownerId);
    const copy = await this.transaction(async () => {
      const copy = await this.newSession({ ...source, codingAdvisersV1: undefined, codingDesignV2: undefined, alignmentV1: undefined, progressiveQueryV1: undefined, adaptiveQueryV2: undefined, explicitReportBodyV1: undefined, codingCli: undefined, modelTextV1: undefined, modelTextFromSeq: undefined, asyncCoordinator: undefined, advisorRolesFrozen: undefined, turnInProgress: false, title: source.title + "（分叉）", taskId: undefined, scheduleTemplateId: undefined });
      // The copy owns its files: the copied history points at its own directory (copied below).
      const from = this.files.dir(source), to = this.files.dir(copy);
      const pairs: Array<[string, string]> = [[from, to], [this.files.url(from), this.files.url(to)]];
      if (wsRoot) {
        const wsFrom = join(wsRoot, relative(resolve(this.files.root), resolve(from)));
        const wsTo = join(wsRoot, relative(resolve(this.files.root), resolve(to)));
        pairs.push([wsFrom, wsTo]);
      }
      // 消息里可能嵌着已序列化的 JSON（工具结果），路径反斜杠会被多层转义：先换最深的一层，再往外换。
      const escaped = (value: string, depth: number) => value.replace(/\\/g, () => "\\".repeat(1 << depth));
      const rules = new Map<string, string>();
      for (const [srcDir, dstDir] of pairs) {
        for (let depth = 3; depth >= 0; depth--) rules.set(escaped(srcDir, depth), escaped(dstDir, depth));
      }
      const moved = (text: string) => { for (const [a, b] of rules) text = text.replaceAll(a, b); return text; };
      for (const m of await this.messages(key)) await this.append(copy.id, JSON.parse(moved(JSON.stringify(m))));
      await this.run("INSERT INTO blob_access SELECT blob_id,? FROM blob_access WHERE session=?", copy.id, key);
      await this.run("INSERT INTO folds SELECT ?,id,data FROM folds WHERE session=?", copy.id, key);
      await this.copyDynamicPrompts(key, copy.id, moved);
      const state = await this.object<any>("context-state", key);
      if (state)
        await this.save("context-state", copy.id, { ...state, model: "", anchor: undefined, calibration: 1, lastUsage: undefined, baseline: 0, nudgeShown: 0, shownByTier: [0, 0, 0, 0] });
      return copy;
    });
    await this.files.copy(this.files.dir(source), this.files.dir(copy), source.ownerId);
    return copy;
  }
  async stage(key: string, inherit = false) {
    const source = await this.session(key);
    assert(!source.taskId && !source.employeeId, "Employee history must continue through its workspace");
    return await this.newSession({
          cwd: source.cwd,
          title: "Stage",
          stageSource: key,
          ownerId: source.ownerId,
          localAgent: source.localAgent,
          localBrowser: source.localBrowser,
          localPlatform: source.localPlatform,
          clientId: source.clientId,
          clientName: source.clientName,
          browserClientId: source.browserClientId,
          preferredClientId: source.preferredClientId,
          executionCwds: source.executionCwds,
          readerIds: source.readerIds,
          model: inherit ? source.model : undefined,
          readOnly: source.readOnly,
        });
  }
  /** Isolated specialist/advisor phase session, sharing task files, tabs and workspace lock with its coordinator. */
  async phaseStage(
    source: Session,
    role: "code_agent" | "browser_agent" | "ui_polish_agent" | "planner" | "verifier",
    scene: "coding" | "computer" | "ui_polish" | "planner" | "verifier",
    model: string,
    seq: number,
    callId?: string,
    taskSummary?: string,
    placement?: {
      cwd: string;
      localAgent: boolean;
      localBrowser?: boolean;
      localPlatform?: string;
      clientId?: string;
      clientName?: string;
      browserClientId?: string;
      readOnly?: boolean;
      advisorThreadKey?: string;
      promptCacheKey?: string;
      titleLabel?: string;
      runRole?: "planner" | "verifier";
    },
  ) {
    const label = placement?.titleLabel
      || (role === "code_agent"
        ? "编码阶段"
        : role === "ui_polish_agent"
          ? "UI 精调阶段"
          : role === "planner"
            ? "规划器"
            : role === "verifier"
              ? "验证器"
              : "浏览器阶段");
    const summary = typeof taskSummary === "string" ? taskSummary.replace(/\s+/g, " ").trim().slice(0, 160) : "";
    const startedAt = Date.now();
    const localAgent = placement ? placement.localAgent : source.localAgent;
    const clientId = placement ? placement.clientId : source.clientId;
    const clientName = placement ? placement.clientName : source.clientName;
    const localPlatform = placement ? placement.localPlatform : source.localPlatform;
    const localBrowser = placement?.localBrowser !== undefined ? placement.localBrowser : source.localBrowser;
    const browserClientId = placement?.browserClientId !== undefined ? placement.browserClientId : source.browserClientId;
    const cwd = placement ? placement.cwd : source.cwd;
    const readOnly = placement?.readOnly !== undefined ? placement.readOnly : !!source.readOnly;
    if (source.novaChecks) assert(!localAgent && cwd === source.cwd && role === "code_agent", "验收不能切换工作区、设备或角色");
    return await this.newSession({
      cwd,
      title: summary ? `[${label}] ${summary}` : `[${label}] ${source.title}`,
      stageSource: source.id,
      phaseParent: source.id,
      ...(source.rsiGrant && {rsiGrant: source.rsiGrant}),
      ...(source.novaChecks && { novaChecks:source.novaChecks }),
      promptCacheKey: placement?.promptCacheKey || promptRoute(`phase:${role}`, source.ownerId || source.employeeId || source.id, source.taskId || source.id),
      ...(source.asyncCoordinator ? { asyncCoordinator: true } : {}),
      ...(source.asyncCoordinator && source.modelTextV1 && { modelTextV1: true }),
      ...(source.asyncCoordinator && role === "browser_agent" && { navigationQueryV1: true as const }),
      phaseRole: role,
      ...(placement?.advisorThreadKey ? { advisorThreadKey: placement.advisorThreadKey } : {}),
      phaseSeq: seq,
      ...(callId ? { phaseCallId: callId } : {}),
      ...(summary ? { phaseTask: summary } : {}),
      phaseRuns: [{
        seq,
        ...(callId ? { callId } : {}),
        ...(placement?.runRole ? { role: placement.runRole } : {}),
        ...(summary ? { taskSummary: summary } : {}),
        startedAt,
        resumed: false,
        startMsgSeq: 1,
        executionTarget: localAgent ? "client" : "cloud",
        ...(clientId ? { clientId } : {}),
        ...(clientName ? { clientName } : {}),
      }],
      ownerId: source.ownerId,
      botUserId:source.botUserId,
      employeeId: source.employeeId,
      taskId: source.taskId,
      ...(source.groupId ? { groupId: source.groupId } : {}),
      ...(source.taskGroupId ? { taskGroupId: source.taskGroupId } : {}),
      ...(source.scheduleTemplateId ? { scheduleTemplateId: source.scheduleTemplateId } : {}),
      localAgent,
      localBrowser,
      localPlatform,
      clientId,
      clientName,
      browserClientId,
      preferredClientId: source.preferredClientId,
      executionCwds: source.executionCwds,
      readerIds: source.readerIds,
      model,
      scene,
      readOnly,
    });
  }
  async sessionsByStageSource(source: string) {
    const rows = await this.all("SELECT data FROM sessions WHERE source=? ORDER BY updated", source);
    return rows.map((row) => JSON.parse(row.data) as Session);
  }
  async getUserConfigRaw(userId: string): Promise<string | undefined> {
    if (!userId) return undefined;
    if (!this.db.inTransaction) {
      if (this.userConfigCache.has(userId)) {
        const cached = this.userConfigCache.get(userId);
        return cached === Store.MISSING ? undefined : cached;
      }
      const epoch = this.cacheEpoch;
      const row = await this.one("SELECT data FROM user_configs WHERE user_id=?", userId);
      const val = row ? String(row.data) : Store.MISSING;
      if (!this.db.inTransaction && this.cacheEpoch === epoch) {
        this.userConfigCache.set(userId, val);
      }
      return val === Store.MISSING ? undefined : val;
    }
    const row = await this.one("SELECT data FROM user_configs WHERE user_id=?", userId);
    return row ? String(row.data) : undefined;
  }
  async setUserConfigRaw(userId: string, data: string, updated = Date.now()): Promise<void> {
    await this.run(
      "INSERT INTO user_configs(user_id,data,updated) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data,updated=excluded.updated",
      userId,
      data,
      updated,
    );
    this.cacheEpoch++;
    if (this.db.inTransaction) {
      this.userConfigCache.delete(userId);
      this.afterCommit(() => {
        this.cacheEpoch++;
        this.userConfigCache.set(userId, data);
      });
    } else {
      this.userConfigCache.set(userId, data);
    }
  }
  async deleteUserConfig(userId: string): Promise<void> {
    await this.run("DELETE FROM user_configs WHERE user_id=?", userId);
    this.cacheEpoch++;
    if (this.db.inTransaction) {
      this.userConfigCache.delete(userId);
      this.afterCommit(() => {
        this.cacheEpoch++;
        this.userConfigCache.set(userId, Store.MISSING);
      });
    } else {
      this.userConfigCache.set(userId, Store.MISSING);
    }
  }
  async upsertEmployeeMeta(row: { id: string; ownerId: string; name: string; createdAt?: number }): Promise<void> {
    const createdAt = typeof row.createdAt === "number" && Number.isFinite(row.createdAt) ? Math.trunc(row.createdAt) : Date.now();
    await this.run(
      "INSERT INTO employee_meta(id,owner_id,name,created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET owner_id=excluded.owner_id,name=excluded.name",
      row.id,
      row.ownerId,
      row.name,
      createdAt,
    );
  }
  async renameEmployeeMeta(id: string, name: string): Promise<void> {
    await this.run("UPDATE employee_meta SET name=? WHERE id=?", name, id);
  }
  async deleteEmployeeMeta(id: string): Promise<void> {
    await this.run("DELETE FROM employee_meta WHERE id=?", id);
  }
  async countEmployeeMeta(ownerId?: string): Promise<number> {
    const row = ownerId !== undefined
      ? await this.one("SELECT COUNT(*) n FROM employee_meta WHERE owner_id=?", ownerId)
      : await this.one("SELECT COUNT(*) n FROM employee_meta");
    return Number(row?.n) || 0;
  }
  async listEmployeeMeta(ownerId?: string): Promise<EmployeeMetaRow[]> {
    const rows = (ownerId !== undefined
      ? await this.all("SELECT id,owner_id,name,created_at FROM employee_meta WHERE owner_id=? ORDER BY created_at ASC,id ASC", ownerId)
      : await this.all("SELECT id,owner_id,name,created_at FROM employee_meta ORDER BY created_at ASC,id ASC")) as any[];
    return rows.map((row) => ({
      id: String(row.id),
      ownerId: String(row.owner_id),
      name: String(row.name),
      createdAt: Number(row.created_at) || 0,
    }));
  }
  async getUserBotLimits(userId: string): Promise<UserBotLimitsRecord | undefined> {
    const row = await this.one(
      "SELECT user_id,can_create_bot,max_bots,default_bot_provisioned,updated_at FROM user_bot_limits WHERE user_id=?",
      userId,
    );
    if (!row) return undefined;
    return {
      userId: String(row.user_id),
      canCreateBot: row.can_create_bot === null || row.can_create_bot === undefined ? null : Number(row.can_create_bot),
      maxBots: row.max_bots === null || row.max_bots === undefined ? null : Number(row.max_bots),
      defaultBotProvisioned: Boolean(Number(row.default_bot_provisioned)),
      updatedAt: Number(row.updated_at) || 0,
    };
  }
  async listAllUserBotLimits(): Promise<Map<string, UserBotLimitsRecord>> {
    const rows = (await this.all(
      "SELECT user_id,can_create_bot,max_bots,default_bot_provisioned,updated_at FROM user_bot_limits",
    )) as any[];
    const out = new Map<string, UserBotLimitsRecord>();
    for (const row of rows) {
      const userId = String(row.user_id);
      out.set(userId, {
        userId,
        canCreateBot: row.can_create_bot === null || row.can_create_bot === undefined ? null : Number(row.can_create_bot),
        maxBots: row.max_bots === null || row.max_bots === undefined ? null : Number(row.max_bots),
        defaultBotProvisioned: Boolean(Number(row.default_bot_provisioned)),
        updatedAt: Number(row.updated_at) || 0,
      });
    }
    return out;
  }
  async upsertUserBotLimits(
    userId: string,
    patch: { canCreateBot?: number | null; maxBots?: number | null; defaultBotProvisioned?: boolean | 0 | 1 },
  ): Promise<UserBotLimitsRecord> {
    return await this.transaction(async () => {
      const existing = await this.getUserBotLimits(userId);
      const canCreateBot = patch.canCreateBot !== undefined ? patch.canCreateBot : (existing?.canCreateBot ?? null);
      const maxBots = patch.maxBots !== undefined ? patch.maxBots : (existing?.maxBots ?? null);
      const defaultBotProvisioned = patch.defaultBotProvisioned !== undefined
        ? (patch.defaultBotProvisioned ? 1 : 0)
        : (existing?.defaultBotProvisioned ? 1 : 0);
      const updatedAt = Date.now();
      await this.run(
        "INSERT INTO user_bot_limits(user_id,can_create_bot,max_bots,default_bot_provisioned,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET can_create_bot=excluded.can_create_bot,max_bots=excluded.max_bots,default_bot_provisioned=excluded.default_bot_provisioned,updated_at=excluded.updated_at",
        userId,
        canCreateBot,
        maxBots,
        defaultBotProvisioned,
        updatedAt,
      );
      return {
        userId,
        canCreateBot,
        maxBots,
        defaultBotProvisioned: Boolean(defaultBotProvisioned),
        updatedAt,
      };
    });
  }
  private async ensureTokenUsageTable() {
    if (this.tokenUsageReady) return;
    if (this.tokenUsageInit) return this.tokenUsageInit;
    const task = (async () => {
      const dialect = this.db.dialect;
      const my = dialect === "mysql", K = my ? "VARCHAR(255)" : "TEXT", T = my ? "LONGTEXT" : "TEXT", I = my ? "BIGINT" : "INTEGER";
      const scopeCol = my ? "VARCHAR(32)" : "TEXT", sceneCol = my ? "VARCHAR(64)" : "TEXT", providerCol = my ? "VARCHAR(128)" : "TEXT";
      const exists = dialect === "sqlite"
        ? await this.one("SELECT name FROM sqlite_schema WHERE type='table' AND name='token_usage'")
        : await this.one("SELECT table_name name FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='token_usage'");
      if (!exists) {
        const auto = my ? "BIGINT AUTO_INCREMENT PRIMARY KEY" : "INTEGER PRIMARY KEY";
        const table = my ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin" : "";
        await this.db.exec(`CREATE TABLE token_usage(id ${auto},user ${K} NOT NULL,at ${I} NOT NULL,data ${T} NOT NULL,task ${K},employee ${K},provider_scope ${scopeCol},scene ${sceneCol},provider ${providerCol})${table}`);
        await this.db.exec("CREATE INDEX token_usage_user ON token_usage(user,at)");
        await this.db.exec("CREATE INDEX token_usage_at ON token_usage(at)");
        await this.db.exec("CREATE INDEX token_usage_user_task_emp ON token_usage(user,at,task,employee)");
        await this.db.exec("CREATE INDEX token_usage_at_user_task_emp ON token_usage(at,user,task,employee)");
        await this.db.exec("CREATE INDEX token_usage_scope_at ON token_usage(provider_scope,at)");
        await this.db.exec("CREATE INDEX token_usage_user_scope_at ON token_usage(user,provider_scope,at)");
        this.tokenUsageReady = true;
        return;
      }
      const cols = await this.tableColumns("token_usage");
      if (!cols.has("task")) await this.db.exec(`ALTER TABLE token_usage ADD COLUMN task ${K}`);
      if (!cols.has("employee")) await this.db.exec(`ALTER TABLE token_usage ADD COLUMN employee ${K}`);
      if (!cols.has("provider_scope")) await this.db.exec(`ALTER TABLE token_usage ADD COLUMN provider_scope ${scopeCol}`);
      if (!cols.has("scene")) await this.db.exec(`ALTER TABLE token_usage ADD COLUMN scene ${sceneCol}`);
      if (!cols.has("provider")) await this.db.exec(`ALTER TABLE token_usage ADD COLUMN provider ${providerCol}`);
      for (;;) {
        const batch = (await this.db.all("SELECT id,data FROM token_usage WHERE task IS NULL LIMIT 500")) as { id: number; data: string }[];
        if (!batch.length) break;
        await this.db.transaction(async () => {
          for (const row of batch) {
            let taskVal = "", empVal = "";
            try {
              const parsed = JSON.parse(row.data);
              taskVal = typeof parsed?.task === "string" ? parsed.task : "";
              empVal = typeof parsed?.employee === "string" ? parsed.employee : "";
            } catch {}
            await this.db.run("UPDATE token_usage SET task=?,employee=? WHERE id=?", [taskVal, empVal, row.id]);
          }
        });
        if (batch.length < 500) break;
      }
      for (;;) {
        const batch = (await this.db.all("SELECT id,task,data FROM token_usage WHERE provider_scope IS NULL LIMIT 500")) as { id: number; task: string | null; data: string }[];
        if (!batch.length) break;
        await this.db.transaction(async () => {
          for (const row of batch) {
            let parsed: Obj = {};
            try { parsed = JSON.parse(row.data) || {}; } catch {}
            const meta = extractUsageColumnMeta({ ...parsed, task: row.task ?? parsed.task });
            await this.db.run(
              "UPDATE token_usage SET provider_scope=?,scene=?,provider=? WHERE id=?",
              [meta.providerScope, meta.scene, meta.provider, row.id],
            );
          }
        });
        if (batch.length < 500) break;
      }
      this.tokenUsageReady = true;
    })();
    this.tokenUsageInit = task;
    try {
      await task;
    } finally {
      if (this.tokenUsageInit === task) this.tokenUsageInit = undefined;
    }
  }
  async recordTokenUsage(row: UsageRow | (RequestUsage & { estimatedNanos?: number })) {
    const user = row.userId || (row as any).teamId || "__system__";
    const at = row.at || Date.now();
    const total = row.total ?? (row.input || 0) + (row.output || 0) + (row.cacheRead || 0) + (row.cacheWrite || 0);
    await this.ensureTokenUsageTable();
    const taskVal = typeof row.task === "string" ? row.task : "";
    const empVal = typeof row.employee === "string" ? row.employee : "";
    const meta = extractUsageColumnMeta(row as Obj);
    const missingUsage = (row as Obj).usageComplete === false;
    await this.run(
      "INSERT INTO token_usage(user,at,data,task,employee,provider_scope,scene,provider) VALUES(?,?,?,?,?,?,?,?)",
      user,
      at,
      JSON.stringify({ ...row, userId: row.userId || user, at, total, providerScope: meta.providerScope, scene: meta.scene || undefined, provider: meta.provider || undefined }),
      taskVal,
      empVal,
      meta.providerScope,
      meta.scene,
      meta.provider,
    );
    this.afterCommit(() => {
      try {
        this.onTokenUsageRecorded?.(at, total, missingUsage);
      } catch {}
    });
  }
  /** Fast indexed daily sum over `[fromMs, toExclusiveMs)` using `token_usage_at`. */
  async dailyTokenUsageTotals(fromMs: number, toExclusiveMs: number): Promise<DailyTokenUsageTotals> {
    await this.ensureTokenUsageTable();
    const isMysql = this.db.dialect === "mysql";
    const moneyType = isMysql ? "DECIMAL(30,0)" : "INTEGER";
    const reportedRaw = this.json("$.reportedNanos");
    const estimatedRaw = this.json("$.estimatedNanos");
    const reportedExpr = `CAST(${reportedRaw} AS ${moneyType})`;
    const estimatedExpr = `CAST(${estimatedRaw} AS ${moneyType})`;
    const row = await this.one(
      `SELECT COALESCE(SUM(${this.json("$.total")}),0) total,` +
        ` COALESCE(SUM(CASE WHEN ${this.json("$.usageComplete")} ${isMysql ? "= 'false'" : "= 0"} THEN 1 ELSE 0 END),0) missingUsage,` +
        ` COALESCE(SUM(${reportedExpr}),0) reportedNanos,` +
        ` COALESCE(SUM(${estimatedExpr}),0) estimatedNanos,` +
        ` COALESCE(SUM(COALESCE(${reportedExpr},${estimatedExpr},0)),0) totalCostNanos,` +
        ` COALESCE(SUM(CASE WHEN ${reportedRaw} IS NULL AND ${estimatedRaw} IS NULL THEN 1 ELSE 0 END),0) unknownCost` +
        ` FROM token_usage WHERE at>=? AND at<?`,
      fromMs,
      toExclusiveMs,
    );
    return {
      total: Number(row?.total) || 0,
      missingUsage: Number(row?.missingUsage) || 0,
      reportedNanos: Number(row?.reportedNanos) || 0,
      estimatedNanos: Number(row?.estimatedNanos) || 0,
      totalCostNanos: Number(row?.totalCostNanos) || 0,
      unknownCost: Number(row?.unknownCost) || 0,
    };
  }
  private usageFromFilter(
    opts: UsageQueryFilter,
    cfg: {
      withUser?: boolean;
      withScope?: boolean;
      withEmployee?: boolean;
      withGroup?: boolean;
      withModel?: boolean;
      withScene?: boolean;
      requireGroupJoin?: boolean;
    } = {},
  ) {
    const withUser = cfg.withUser !== false;
    const withScope = cfg.withScope !== false;
    const withEmployee = cfg.withEmployee !== false;
    const withGroup = cfg.withGroup !== false;
    const withModel = cfg.withModel !== false;
    const withScene = cfg.withScene !== false;
    const needGroup = Boolean(cfg.requireGroupJoin || (withGroup && opts.groupId));
    const alias = needGroup ? "u" : "";
    const p = alias ? "u." : "";
    const dataCol = `${p}data`;
    const modelExpr = `COALESCE(${this.jsonTextOf(dataCol, "$.modelId")},${this.jsonTextOf(dataCol, "$.model")},'')`;
    let from = "FROM token_usage";
    let groupExpr = "";
    if (needGroup) {
      const sessExpr = this.jsonTextOf("u.data", "$.session");
      from = `FROM token_usage u LEFT JOIN employee_tasks _gt ON u.task!='' AND _gt.id=u.task LEFT JOIN sessions _gs ON ${sessExpr} IS NOT NULL AND _gs.id=${sessExpr}`;
      groupExpr = `COALESCE(${this.jsonTextOf("u.data", "$.groupId")},NULLIF(_gt.group_id,''),${this.jsonTextOf("_gs.data", "$.groupId")},'')`;
    }
    const params: unknown[] = [], where: string[] = [];
    if (withUser && opts.userId) { where.push(`${p}user=?`); params.push(opts.userId); }
    if (withScope && (opts.providerScope === "system" || opts.providerScope === "user")) {
      where.push(`${p}provider_scope=?`);
      params.push(opts.providerScope);
    }
    if (withEmployee && opts.employeeId) {
      if (opts.employeeId === "__none__") where.push(`COALESCE(${p}employee,'')=''`);
      else { where.push(`${p}employee=?`); params.push(opts.employeeId); }
    }
    if (withScene && opts.scene) {
      if (opts.scene === "__none__") where.push(`COALESCE(${p}scene,'')=''`);
      else { where.push(`${p}scene=?`); params.push(opts.scene); }
    }
    if (withModel && opts.model) {
      if (opts.model === "__none__") where.push(`${modelExpr}=''`);
      else { where.push(`${modelExpr}=?`); params.push(opts.model); }
    }
    if (withGroup && opts.groupId) {
      if (opts.groupId === "__none__") where.push(`${groupExpr}=''`);
      else { where.push(`${groupExpr}=?`); params.push(opts.groupId); }
    }
    if (opts.from) { where.push(`${p}at>=?`); params.push(opts.from); }
    if (opts.to) { where.push(`${p}at<=?`); params.push(opts.to); }
    return { from, filter: where.length ? " WHERE " + where.join(" AND ") : "", params, alias, p, modelExpr, groupExpr };
  }
  private usageTotalsSql(alias = "") {
    const isMysql = this.db.dialect === "mysql";
    const col = alias ? `${alias}.data` : "data";
    const sum = (key: string) => `COALESCE(SUM(${this.jsonOf(col, "$." + key)}),0) ${key}`;
    // Cast money explicitly: MySQL's JSON extraction returns text, and implicit SUM rounds via double.
    const money = (key: string) => `SUM(CAST(${this.jsonOf(col, "$." + key)} AS ${isMysql ? "DECIMAL(30,0)" : "INTEGER"})) ${key}`;
    const absent = feeFields.map((key) => `${this.jsonOf(col, "$." + key)} IS NULL`).join(" AND ");
    const incomplete = `${this.jsonOf(col, "$.usageComplete")} ${isMysql ? "= 'false'" : "= 0"}`;
    const notIncomplete = `(${this.jsonOf(col, "$.usageComplete")} IS NULL OR ${this.jsonOf(col, "$.usageComplete")} ${isMysql ? "!= 'false'" : "!= 0"})`;
    return ["COUNT(*) n", ...usageFields.map(sum), ...feeFields.map(money),
      `SUM(CASE WHEN ${absent} THEN 1 ELSE 0 END) unknownCost`,
      `SUM(CASE WHEN ${absent} AND ${notIncomplete} THEN 1 ELSE 0 END) missingPrice`,
      `SUM(CASE WHEN ${incomplete} THEN 1 ELSE 0 END) missingUsage`].join(",");
  }
  private usageOrderSql(sort: UsageSortKey | undefined, fallback: string, prefix = "") {
    const c = (name: string) => (prefix ? `${prefix}.${name}` : name);
    switch (sort) {
      case "total":
        return `${c("total")} DESC,${c("n")} DESC,${c("lastAt")} DESC`;
      case "cost":
        return `(COALESCE(${c("reportedNanos")},0)+COALESCE(${c("estimatedNanos")},0)) DESC,${c("total")} DESC,${c("n")} DESC`;
      case "n":
        return `${c("n")} DESC,${c("total")} DESC,${c("lastAt")} DESC`;
      case "cacheRate":
        return `(CASE WHEN (${c("input")}+${c("cacheRead")}+${c("cacheWrite")})>0 THEN (${c("cacheRead")}*1.0)/(${c("input")}+${c("cacheRead")}+${c("cacheWrite")}) ELSE -1 END) DESC,${c("total")} DESC`;
      case "last":
        return `${c("lastAt")} DESC,${c("total")} DESC`;
      default:
        return fallback;
    }
  }
  async tokenUsageByProviderScope(opts: UsageQueryFilter = {}): Promise<{ system: UsageTotals; user: UsageTotals }> {
    await this.ensureTokenUsageTable();
    const { from, filter, params, alias, p } = this.usageFromFilter(opts);
    const rows = (await this.all(
      `SELECT ${p}provider_scope provider_scope,${this.usageTotalsSql(alias)} ${from}${filter} GROUP BY ${p}provider_scope`,
      ...params,
    )) as Obj[];
    const byScope: { system: UsageTotals; user: UsageTotals } = {
      system: usageTotals(),
      user: usageTotals(),
    };
    for (const row of rows) {
      const key = row.provider_scope === "user" ? "user" : "system";
      byScope[key] = usageTotals(row);
    }
    return byScope;
  }
  /** Keyset-paginated scan of complete token_usage rows missing both reportedNanos and estimatedNanos. */
  async listMissingTokenUsageCosts(
    afterId = 0,
    limit = 200,
  ): Promise<Array<{ id: number; at: number; data: string | Obj }>> {
    await this.ensureTokenUsageTable();
    const safeAfterId = Math.max(0, Math.trunc(Number(afterId) || 0));
    const safeLimit = Math.min(Math.max(Math.trunc(limit || 200), 1), 1000);
    const isMysql = this.db.dialect === "mysql";
    const reportedRaw = this.json("$.reportedNanos");
    const estimatedRaw = this.json("$.estimatedNanos");
    const completeRaw = this.json("$.usageComplete");
    const reportedNull = isMysql ? `(${reportedRaw} IS NULL OR ${reportedRaw} = 'null')` : `${reportedRaw} IS NULL`;
    const estimatedNull = isMysql ? `(${estimatedRaw} IS NULL OR ${estimatedRaw} = 'null')` : `${estimatedRaw} IS NULL`;
    const completeTrue = isMysql ? `${completeRaw} = 'true'` : `${completeRaw} = 1`;
    const rows = (await this.all(
      `SELECT id,at,data FROM token_usage WHERE id>? AND ${reportedNull} AND ${estimatedNull} AND ${completeTrue} ORDER BY id ASC LIMIT ${safeLimit}`,
      safeAfterId,
    )) as Array<{ id: number | string; at: number | string; data: string | Obj }>;
    return rows.map((row) => ({
      id: Number(row.id),
      at: Number(row.at) || 0,
      data: row.data,
    }));
  }
  /** Conditionally persist backfilled estimatedNanos without overwriting already settled cost fields. */
  async backfillTokenUsageEstimates(updates: ReadonlyArray<{ id: number; data: string }>): Promise<number> {
    if (!updates.length) return 0;
    await this.ensureTokenUsageTable();
    const isMysql = this.db.dialect === "mysql";
    const reportedRaw = this.json("$.reportedNanos");
    const estimatedRaw = this.json("$.estimatedNanos");
    const reportedNull = isMysql ? `(${reportedRaw} IS NULL OR ${reportedRaw} = 'null')` : `${reportedRaw} IS NULL`;
    const estimatedNull = isMysql ? `(${estimatedRaw} IS NULL OR ${estimatedRaw} = 'null')` : `${estimatedRaw} IS NULL`;
    const sql = `UPDATE token_usage SET data=? WHERE id=? AND ${reportedNull} AND ${estimatedNull}`;
    return await this.transaction(async () => {
      let changed = 0;
      for (const item of updates) {
        const res = await this.run(sql, item.data, item.id);
        if (res.changes > 0) changed += res.changes;
      }
      return changed;
    });
  }
  /** Totals for every row in the range, summed in SQL so a range never loads its rows into the process. */
  async tokenUsageSummary(opts: UsageQueryFilter & { includeScopeBreakdown?: boolean } = {}) {
    await this.ensureTokenUsageTable();
    const { from, filter, params, alias } = this.usageFromFilter(opts);
    const scope = this.usageFromFilter(opts, { withUser: false, withEmployee: false, withGroup: false, withModel: false, withScene: false });
    const [row, userRows, byProviderScope] = await Promise.all([
      this.one(`SELECT ${this.usageTotalsSql(alias)} ${from}${filter}`, ...params),
      this.all(`SELECT DISTINCT ${scope.p}user user ${scope.from}${scope.filter} ORDER BY ${scope.p}user`, ...scope.params),
      opts.includeScopeBreakdown ? this.tokenUsageByProviderScope(opts) : Promise.resolve(undefined),
    ]);
    return {
      ...usageTotals(row!),
      users: userRows.map((item) => String(item.user)),
      ...(byProviderScope ? { byProviderScope } : {}),
    };
  }
  /** One page of per-task totals; recurring schedule runs merge under their template ID in SQL (SQLite & MySQL safe). */
  async tokenUsageTasks(opts: UsageQueryFilter & { page?: number; pageSize?: number; sort?: UsageSortKey; includeProviderScopes?: boolean } = {}) {
    await this.ensureTokenUsageTable();
    const { from, filter, params, alias, p } = this.usageFromFilter(opts);
    const page = Math.max(Math.trunc(opts.page || 1), 1), pageSize = Math.min(Math.max(Math.trunc(opts.pageSize || 20), 1), 500);
    const tplFromData = this.jsonTextOf(`${p}data`, "$.scheduleTemplateId");
    // Stage 1: group token_usage by indexed (user, task, employee) columns first.
    const scopeCols = opts.includeProviderScopes
      ? `,MAX(CASE WHEN ${p}provider_scope='system' THEN 1 ELSE 0 END) hasSystem,MAX(CASE WHEN ${p}provider_scope='user' THEN 1 ELSE 0 END) hasUser`
      : "";
    const innerScopePass = opts.includeProviderScopes ? ",b.hasSystem,b.hasUser" : "";
    const outerScopeCols = opts.includeProviderScopes ? ",MAX(hasSystem) hasSystem,MAX(hasUser) hasUser" : "";
    const rawGroup = `SELECT ${p}user user,${p}task task,${p}employee employee,MIN(${p}at) firstAt,MAX(${p}at) lastAt,MAX(${tplFromData}) dataScheduleTpl,${this.usageTotalsSql(alias)}${scopeCols} ${from}${filter} GROUP BY ${p}user,${p}task,${p}employee`;
    // Stage 2: map recurring schedule child runs to their schedule_template_id (live employee_tasks or saved data.$.scheduleTemplateId).
    const resolvedTpl = `COALESCE(NULLIF(t.schedule_template_id,''),b.dataScheduleTpl)`;
    const resolvedTask = `COALESCE(${resolvedTpl},b.task)`;
    const mergedInner = `SELECT b.user,${resolvedTask} task,b.employee,b.firstAt,b.lastAt,b.n,b.input,b.output,b.cacheRead,b.cacheWrite,b.total,b.reportedNanos,b.estimatedNanos,b.unknownCost,b.missingPrice,b.missingUsage${innerScopePass},CASE WHEN ${resolvedTpl} IS NOT NULL AND b.task!=${resolvedTpl} THEN b.task ELSE NULL END runTaskId,CASE WHEN ${resolvedTpl} IS NOT NULL OR t.has_schedule=1 THEN 1 ELSE 0 END isSchedule,t.created rawCreated FROM (${rawGroup}) b LEFT JOIN employee_tasks t ON b.task!='' AND t.id=b.task`;
    const mergedGroup = `SELECT user,task,employee,MIN(firstAt) firstAt,MAX(lastAt) lastAt,SUM(n) n,SUM(input) input,SUM(output) output,SUM(cacheRead) cacheRead,SUM(cacheWrite) cacheWrite,SUM(total) total,SUM(reportedNanos) reportedNanos,SUM(estimatedNanos) estimatedNanos,SUM(unknownCost) unknownCost,SUM(missingPrice) missingPrice,SUM(missingUsage) missingUsage${outerScopeCols},COUNT(DISTINCT runTaskId) scheduleRuns,MAX(isSchedule) isSchedule,MAX(rawCreated) maxTaskCreated FROM (${mergedInner}) m GROUP BY user,task,employee`;
    const sortCreated = "COALESCE(g.maxTaskCreated,tpl.created)";
    const defaultOrder = `(${sortCreated} IS NULL),${sortCreated} DESC,g.lastAt DESC,g.user,g.task,g.employee`;
    const orderBy = this.usageOrderSql(opts.sort === "created" ? undefined : opts.sort, defaultOrder, "g");
    const pageSql = `SELECT g.* FROM (${mergedGroup}) g LEFT JOIN employee_tasks tpl ON g.task!='' AND tpl.id=g.task ORDER BY ${orderBy} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`;
    const countSql = `SELECT COUNT(*) n FROM (SELECT DISTINCT b.user,${resolvedTask} task,b.employee FROM (SELECT ${p}user user,${p}task task,${p}employee employee,MAX(${tplFromData}) dataScheduleTpl ${from}${filter} GROUP BY ${p}user,${p}task,${p}employee) b LEFT JOIN employee_tasks t ON b.task!='' AND t.id=b.task) g`;
    let rows: any[];
    let total: number;
    if (page === 1) {
      rows = await this.all(pageSql, ...params);
      total = rows.length < pageSize ? rows.length : Number((await this.one(countSql, ...params))!.n);
    } else {
      const [pageRows, countRow] = await Promise.all([
        this.all(pageSql, ...params),
        this.one(countSql, ...params),
      ]);
      rows = pageRows;
      total = Number(countRow!.n);
    }
    return {
      tasks: rows.map((row) => ({
        user: String(row.user), task: row.task ? String(row.task) : "", employee: row.employee ? String(row.employee) : "",
        ...usageTotals(row),
        first: Number(row.firstAt), last: Number(row.lastAt),
        ...(Number(row.isSchedule)
          ? { isSchedule: true, ...(Number(row.scheduleRuns) > 0 ? { scheduleRuns: Number(row.scheduleRuns) } : {}) }
          : {}),
        ...(opts.includeProviderScopes ? { hasSystemScope: Boolean(Number(row.hasSystem)), hasUserScope: Boolean(Number(row.hasUser)) } : {}),
      })),
      total, page, pageSize,
    };
  }
  /** Multi-dimensional SQL breakdown by employee (bot), user, group, model, or scene (SQLite & MySQL safe). */
  async tokenUsageBreakdown(
    dimension: Exclude<UsageDimension, "task">,
    opts: UsageQueryFilter & { page?: number; pageSize?: number; sort?: UsageSortKey; includeProviderScopes?: boolean } = {},
  ): Promise<{ rows: UsageBreakdownRow[]; total: number; page: number; pageSize: number }> {
    await this.ensureTokenUsageTable();
    const { from, filter, params, alias, p, modelExpr, groupExpr } = this.usageFromFilter(opts, {
      requireGroupJoin: dimension === "group",
    });
    const page = Math.max(Math.trunc(opts.page || 1), 1);
    const pageSize = Math.min(Math.max(Math.trunc(opts.pageSize || 20), 1), 500);
    const scopeCols = opts.includeProviderScopes
      ? `,MAX(CASE WHEN ${p}provider_scope='system' THEN 1 ELSE 0 END) hasSystem,MAX(CASE WHEN ${p}provider_scope='user' THEN 1 ELSE 0 END) hasUser`
      : "";
    const metaCols =
      `MIN(${p}at) firstAt,MAX(${p}at) lastAt,` +
      `COUNT(DISTINCT CASE WHEN COALESCE(${p}task,'')!='' THEN ${p}task END) distinctTasks,` +
      `COUNT(DISTINCT CASE WHEN COALESCE(${p}employee,'')!='' THEN ${p}employee END) distinctEmployees,` +
      `COUNT(DISTINCT ${p}user) distinctUsers`;

    let selectKey: string;
    let groupBy: string;
    if (dimension === "employee") {
      selectKey = `COALESCE(${p}employee,'') dimKey`;
      groupBy = `COALESCE(${p}employee,'')`;
    } else if (dimension === "user") {
      selectKey = `${p}user dimKey`;
      groupBy = `${p}user`;
    } else if (dimension === "group") {
      selectKey = `${groupExpr} dimKey`;
      groupBy = groupExpr;
    } else if (dimension === "model") {
      selectKey = `${modelExpr} dimKey,COALESCE(${p}provider,'') dimProvider,COALESCE(${p}provider_scope,'system') dimScope`;
      groupBy = `${modelExpr},COALESCE(${p}provider,''),COALESCE(${p}provider_scope,'system')`;
    } else {
      selectKey = `COALESCE(${p}scene,'') dimKey`;
      groupBy = `COALESCE(${p}scene,'')`;
    }

    const groupedSql = `SELECT ${selectKey},${metaCols},${this.usageTotalsSql(alias)}${scopeCols} ${from}${filter} GROUP BY ${groupBy}`;
    const defaultOrder = "total DESC,n DESC,lastAt DESC,dimKey ASC";
    const orderBy = this.usageOrderSql(opts.sort === "created" ? "total" : opts.sort, defaultOrder);
    const pageSql = `SELECT * FROM (${groupedSql}) g ORDER BY ${orderBy} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`;
    const countSql = `SELECT COUNT(*) n FROM (SELECT 1 c ${from}${filter} GROUP BY ${groupBy}) g`;

    let rawRows: any[];
    let total: number;
    if (page === 1) {
      rawRows = await this.all(pageSql, ...params);
      total = rawRows.length < pageSize ? rawRows.length : Number((await this.one(countSql, ...params))!.n);
    } else {
      const [pageRows, countRow] = await Promise.all([
        this.all(pageSql, ...params),
        this.one(countSql, ...params),
      ]);
      rawRows = pageRows;
      total = Number(countRow!.n);
    }

    return {
      rows: rawRows.map((row) => ({
        key: row.dimKey ? String(row.dimKey) : "",
        ...(dimension === "model"
          ? {
              provider: row.dimProvider ? String(row.dimProvider) : "",
              providerScope: (row.dimScope === "user" ? "user" : "system") as "system" | "user",
            }
          : {}),
        ...usageTotals(row),
        first: Number(row.firstAt) || 0,
        last: Number(row.lastAt) || 0,
        distinctTasks: Number(row.distinctTasks) || 0,
        distinctEmployees: Number(row.distinctEmployees) || 0,
        distinctUsers: Number(row.distinctUsers) || 0,
        ...(opts.includeProviderScopes
          ? { hasSystemScope: Boolean(Number(row.hasSystem)), hasUserScope: Boolean(Number(row.hasUser)) }
          : {}),
      })),
      total,
      page,
      pageSize,
    };
  }
  /** Beijing-time (UTC+8) daily or hourly usage trend aggregated purely in SQL (SQLite & MySQL safe). */
  async tokenUsageTrend(
    opts: UsageQueryFilter & { granularity: "day" | "hour"; maxPoints?: number; includeProviderScopes?: boolean },
  ): Promise<UsageTrendPoint[]> {
    await this.ensureTokenUsageTable();
    const isMysql = this.db.dialect === "mysql";
    const unitMs = opts.granularity === "hour" ? 3_600_000 : 86_400_000;
    const maxPoints = Math.min(Math.max(Math.trunc(opts.maxPoints || (opts.granularity === "hour" ? 48 : 90)), 1), 366);
    const { from, filter, params, alias, p } = this.usageFromFilter(opts);
    const bucketExpr = isMysql
      ? `(((${p}at + 28800000) DIV ${unitMs}) * ${unitMs} - 28800000)`
      : `(((${p}at + 28800000) / ${unitMs}) * ${unitMs} - 28800000)`;
    const scopeCols = opts.includeProviderScopes
      ? `,MAX(CASE WHEN ${p}provider_scope='system' THEN 1 ELSE 0 END) hasSystem,MAX(CASE WHEN ${p}provider_scope='user' THEN 1 ELSE 0 END) hasUser`
      : "";
    const sql = `SELECT * FROM (SELECT ${bucketExpr} bucketAt,${this.usageTotalsSql(alias)}${scopeCols} ${from}${filter} GROUP BY ${bucketExpr}) g ORDER BY bucketAt DESC LIMIT ${maxPoints}`;
    const rows = (await this.all(sql, ...params)) as any[];
    rows.reverse();
    return rows.map((row) => ({
      at: Number(row.bucketAt) || 0,
      ...usageTotals(row),
      ...(opts.includeProviderScopes
        ? { hasSystemScope: Boolean(Number(row.hasSystem)), hasUserScope: Boolean(Number(row.hasUser)) }
        : {}),
    }));
  }
  /** Distinct filter option facets within the user/time/scope window (for report filter dropdowns). */
  async tokenUsageFacets(
    opts: Pick<UsageQueryFilter, "userId" | "from" | "to" | "providerScope"> = {},
  ): Promise<{
    employees: string[];
    groups: string[];
    models: Array<{ model: string; provider: string; providerScope: "system" | "user" }>;
    scenes: string[];
  }> {
    await this.ensureTokenUsageTable();
    const base = this.usageFromFilter(opts, { withEmployee: false, withGroup: false, withModel: false, withScene: false });
    const grp = this.usageFromFilter(opts, { withEmployee: false, withGroup: false, withModel: false, withScene: false, requireGroupJoin: true });
    const [empRows, grpRows, modelRows, sceneRows] = await Promise.all([
      this.all(`SELECT DISTINCT COALESCE(${base.p}employee,'') v ${base.from}${base.filter} ORDER BY v`, ...base.params) as Promise<Obj[]>,
      this.all(`SELECT DISTINCT ${grp.groupExpr} v ${grp.from}${grp.filter} ORDER BY v`, ...grp.params) as Promise<Obj[]>,
      this.all(
        `SELECT DISTINCT ${base.modelExpr} model,COALESCE(${base.p}provider,'') provider,COALESCE(${base.p}provider_scope,'system') providerScope ${base.from}${base.filter} ORDER BY model,provider`,
        ...base.params,
      ) as Promise<Obj[]>,
      this.all(`SELECT DISTINCT COALESCE(${base.p}scene,'') v ${base.from}${base.filter} ORDER BY v`, ...base.params) as Promise<Obj[]>,
    ]);
    return {
      employees: empRows.map((r) => String(r.v || "")),
      groups: grpRows.map((r) => String(r.v || "")),
      models: modelRows.map((r) => ({
        model: String(r.model || ""),
        provider: String(r.provider || ""),
        providerScope: (r.providerScope === "user" ? "user" : "system") as "system" | "user",
      })),
      scenes: sceneRows.map((r) => String(r.v || "")),
    };
  }
}
