import {observationHistory,observationContext,observationScope,resolveObservation,rememberLegacyRows,snapshotOf,type Observation,type ObservationFrame} from "./rsi-observation";
import {taskNoticeId} from "./task-notice-id";
import {rsiScopeTurn,scopeMode,cleanScopeHuman,validRsiContext,scopeDecisionKey,RSI_SCOPE_TURN,type ScopeProposal} from "./rsi-scope";
import { CONTINUE_DRAFT, legacyDraftContinuation } from "./legacy-draft-continuation";
import { recoveryDecisionScope,recoveryDecisionTask,recoveryAssistBase,recoveryDecision,RECOVERY_REVIEW,RECOVERY_WAIT_SUFFIX } from "./recovery-decision";
import { advancedSince, clearTurnNudges, LEGACY_ACCEPT, reportRollback, resetFaultStreak, REVIEW_EXISTING, simulatedCall } from "./task-turn-recovery";
import { explicitLastCommandRepeat, repeatGrant, type ProtocolRepeatGrant } from "./assistant-output-protocol";
import {checkRoute,commitRoute,type RouteBinding} from "./dm-route-manifest";
import {quoteTaskInstructions,type QuoteBinding} from "./dm-quote-route";
import {mixedInstructions,type NamedBinding} from "./dm-mixed-route";
import { indexMatterStep, indexMatterIntent, indexMatterReport,indexMatterClarification,indexWorkspaceRsiIntent } from "./matter-outcomes";
import {TabStageLease,type TabTaskSeat} from "./tab-stage-lease";
import {resolveCompletionReport,type CompletionReportSource} from "./completion-report-source";
import {rsiTurnDecision,rsiNaturalDigest,rsiNaturalSource,rsiNaturalTurnKey,RSI_NATURAL_TURN,RSI_NATURAL_DECISION,type RsiNaturalAction,type RsiNaturalChoice,type RsiNaturalReceipt,type RsiNaturalStoredDecision,type RsiNaturalTarget,type RsiNaturalPreview} from "./rsi-natural-control";
import { rsiControlToken, ownerRsiPresentation, recordRsiLastCheck, rsiPausedWorkOffer } from "./rsi-status";
import { registerRsiMatterGrant, bindRsiMatterWork, readRsiMatterGrant, bindStoppedRsiRegrant, currentStoppedRsiRegrant, freezeRsiOwnerStop, validRsiCadenceRevision, rsiCadenceTurnKey, RSI_MATTER_WORK, RSI_MATTER_GRANT, type RsiMatterGrant, type RsiCadenceTurn } from "./rsi-matter";
import { markHostDeliveryTail, modelDeliveryTail } from "../../shared/delivery-receipt-marker";
import { progressiveQueryEnabled, progressiveQueryProfile, activeQueryAssignment, type AdaptiveObservation, queryFrame, setQueryEffort, type QueryExecution, type QuerySource } from "./progressive-query";
import type { PhaseReceiptAlias } from "./phase-receipt-aliases";
import { DELIVERY_SUMMARY_MAX, validDeliverySummary, deliveryChatAnswer, EMPTY_DELIVERY_RECEIPT } from "../../shared/task-delivery.js";
import { requirementNoticeVersion } from "./requirement-alignment";
import { deliveryReviewLabel, type DeliveryReviewMode, type DeliveryReviewStatus } from "../../shared/delivery-review-mode";
import { frozenProposalHash, ADAPTIVE_REVIEW_KIND, type PendingDeliveryReview, type PendingReviewPointer } from "./adaptive-delivery-review";
import { scheduleRules, standingAnswer, updateStandingAnswer } from "../../shared/schedule-supplements";
import { codingInterimBound, codingInterimWatermark, interimLine, interimDisplay, interimProofCurrent, interimEnabled, currentInterim, makeInterim, interimText, canOfferInterim, type InterimDelivery } from "./interim-delivery";
import {
  beijingParts,
  beijingTimestamp,
  beijingDateTime,
} from "../../shared/time";
import { canUseHistoryDialog, routeSharedNotice, getShare, taskDialogSource, historyPublicationGrant, BOT_ARCHIVE, taskCreator, taskConversationUser, configuredBotTag, dropBotTag } from "./bot-sharing";
import { PIXEL_AVATAR_COLORS, PIXEL_AVATAR_ROLES, isAvatarPreset, pixelAvatarPreset, resolvePixelAvatar } from "../../shared/employee-avatars";
import { systemPresence, type Presence } from "./presence";
import type { Store, Session, Message, Call, EmployeeTaskMeta, ScheduleRunFilter } from "./store";
import { CODING_ADVISER_GATE_KIND, REVIEW_MEMORY_KIND } from "./store";
import { Context } from "./context";
import { beforeVerification } from "./nova-git";
import { samePrivateHistory, checkpointFor, humanConversationAnchor } from "./delivery-checkpoint";
import { withoutStepOutputs } from "./chat-page";
import { addUnderstanding, alignmentEnabled, alignmentMessage, alignmentProfile, validateDecision } from "./requirement-alignment";
import { addReviewReminder, reviewAnswer, isNewWork, priorCoverage, type HostDeliveryProposal } from "./delivery-review";
import type { HostDeliveryGate } from "./host-delivery-gate";
import type { HostProofSummaryV1 } from "./host-proof";
import type { HostAcceptance } from "../../shared/host-delivery-proof";
import { normalizeCompletionCoverage } from "./coverage-submission";
import type { HostCoverageLink } from "../../shared/host-delivery-proof";
import { bindRequirementAttachmentInput, captureTaskRequirementInput } from "./task-requirements";
import { refreshStandingRules, nextReplyRepair, replyBody, replyLengthIssue, replyLimit, replyTarget } from "./review-input";
import { codingAdviserScope, continuationNote, resumeInterruptedVerification, } from "./coding-adviser-gate";
import { TASK_BRIEF_KIND, coverageCycle, legacyWorkHandoff, loadTaskBrief, templateBriefKey } from "./phase-context";
import { outsideTransaction } from "./db";
import { backgroundResultText, type TaskSuspension } from "./background-result";
import { join, resolve, posix, win32 } from "node:path";
import { realpath, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { taskTabsFinished } from "./task-browser-tabs";
import { completionSummary, STEP_OUTPUT_RULE } from "./public-tools";
import { assertRevisionImages, materializeRevision, readRevisionPage, revisionKey } from "./artifact-revision";
import { bindPublicationMedia, type PublicationFile } from "./verification-media";
import { verificationVideoAnchors } from "../../shared/verification-media";
import { ATTACHMENT_BYTES, ATTACHMENTS_BYTES, ATTACHMENTS_MAX, fileRefKey, safeFileName, type FileRef } from "./attachments";
import { archiveTasks, deletedTasks, dmDispatchReceipt, dmSourceSeq, latestUserInput, previousRsiOwnerInput, updateBusinessLink } from "./task-routing";
import { compactMatterLaunch } from "./matter-launch-context";
import {effectiveIntent,intentId} from "./matter-intent-projection";
import {intentNoteAnchorsMatch,intentCorrectionSummary,type IntentNote,type IntentAnchor} from "../../shared/intent-annotations";
import {currentIntentCorrection,intentCorrectionAudience,type ActiveIntentCorrectionRef} from "./bot-active-intents";
import { ensureTaskMatter, matterForNewTask, matterForRedispatch,bindMatterReply,currentMatterReply,type MatterReplyBinding, type MatterReplyRef, type MatterContext } from "./matters";
import { modelHistoryRows, modelHistoryMessage, RETIRED_TASK_HISTORY, retiredContext, retireTaskHistory, deliveryOwnerBinding } from "./retired-task-history";
import { materializePreview, removeTaskPreviews, type CollectedPreview, type PreviewRecord, type PreviewRef } from "./previews";
import { createPreviewManifest, verifyArchivedPreviewManifest, type PreviewManifest } from "./stage-preview-manifest";
import { choicePrompt, deliveryChoice, deliveryQuestions, questionNotice } from "./delivery-questions";
import {
  deliveryFinalNoticeId,
  readDeliveryVersion,
  readHostProofSummary,
  readReviewRetryProposal, restoreReviewRetry, loadRevisionBase, restoreRevisionMaterial, reportFrame, REVIEW_RETRY_KIND, type ReviewRetryPointer,
  removeDeliveryVersions,
  saveDeliveryVersion,
  versionNotice,
  versionText,
  VersionFiles,
  type DeliveryVersion,
  publishedHistory, publishedLaunchHistory, publishedHistoryVersionCurrent,
} from "./delivery-versions";
import { isFinalDeliveryVersionStatus } from "../../shared/delivery-version-history";
import { PARTIAL_OFFER_KIND, PARTIAL_OFFER_STALE, PARTIAL_REVIEW_REQUIRED, PARTIAL_REVIEW_INSTRUCTION, UNVERIFIED_DRAFT_KIND, UNVERIFIED_DRAFT_STALE, isRiskPartial, onlyPreventedActions, partialDigest, partialFence, partialFileDigest, type ReviewedPartial, type UnverifiedDraftOffer } from "./partial-delivery";
import { promptRoute } from "./prompt-route";
import { assert, id, clone, clip, sleep, type Obj } from "./util";
import { check } from "./auth";
import { Vault, VAULT_USAGE } from "./vault";
import { externalCoding, requireSceneModel, schedulerLimits, type Config } from "./config";
import { assertAndReserveBotInTx, BotLimitError, getBotCreationSnapshot, getBotPolicy } from "./bot-policy";
import { isTokenBudgetTrippedError } from "./token-budget";
import { mergePrinciples, principleItems, type PrincipleItem } from "../../shared/work-principles";
import { effectiveWorkPrinciples, getWorkPrinciples, parsePrinciples, verifyPrincipleBase } from "./work-principles";
import { extractGitAuditEvidence, type GitAuditEvidence } from "./agent-phase";
import { FRAME_REFERENCE_RULE, isFollowFrame } from "./frame-evidence";
import { formatChainGitSnapshotContext, type GitRepoSnapshot } from "./git-sync-guard";
import type { GitGuardKind } from "./shell-policy";
import type { MemoryAuditor } from "./memory-audit";
import { cadenceAmends, contextualRsiCadence, contextRsiInterval, rsiWorkPending, rsiWakeReady, currentRsiPlan, rsiCadenceChange, cleanRsiCadenceSource, refillRsi, rsiDirection, rsiFull, rsiPrompt, rsiCloseoutLimits, settleRsi, rsiPaused, rsiDeadline, type RsiCheckpoint, type Rsi, type RsiCadenceRevision } from "./rsi";
import {observedHead,watchRequest,pollWatch,watchDelay,type WatchRequest} from "./rsi-watch";
import {projectFor,projectWorkspace,projectScope} from "./rsi-project";
import {objectiveFor,rsiFlow,workPriority} from "./rsi-flow";
import { applyRsiBatch, previewRsiStep, syncRsiGroups, rsiBatchPrompt, type RsiBatch } from "./rsi-batch";
import { loadRows, loadTaskRows, baseRecord, saveRows } from "./employee-rows";
import { deleteEmployeeSoul, initEmployeeSoul, observeTaskOutcome } from "./soul";
import { assertNameFree } from "./names";
import {
  CHAIN_TMP_DIR,
  CHAIN_WORKSPACE_GC_DAYS,
  botWorkspaceFromChain,
  botWorkspaceRel,
  chainWorkspaceRel,
  cloudEnabled,
  cloudFor,
  isBotWorkspace,
  isChainWorkspace,
  isCloudContainerRoot,
} from "./cloud";
import { annotationContext, annotationInstruction, isReportSave, readRelatedReviews, saveArtifactReview } from "./artifact-annotations";
import { DELIVERY, type ArtifactReview } from "../../shared/artifact-annotations";
import { nextStepOutputAt } from "../../shared/step-output.js";
import { chainAncestors, sortChainTasks, type TaskChainFields, type TaskEdgeKind } from "../../shared/task-chain";
import { deliveryAnswer, isDeliveryStatusOnly } from "../../shared/task-delivery.js";
import {
  formatUserFacingPhaseAuditStep,
  sanitizeTaskForDisplay,
  sanitizeUserFacingPhaseAuditText,
} from "../../shared/phase-audit-display";
import {
  ASSIST_KINDS,
  ASSIST_SETTINGS_ROUTES,
  CREDENTIAL_FIELD_TYPES,
  CREDENTIAL_FORMATS,
  CREDENTIAL_VAULT_TYPES,
  extractMarkdownImageUrls,
  inferAssistFromText,
  looksLikePartialDeliveryOption,
  LEGACY_SETTLE_CHOICE as SETTLE_CHOICE,
  assistPromptKey, resolveAssistChoice,
  type ChoiceReceipt,
  resolveCredentialFields,
  safeExternalUrl,
  type BrowserAssistContext,
  type CredentialFieldType,
  type CredentialFormat,
  type CredentialVaultType,
  type TaskAssist,
  type TaskAssistAction,
  type TaskAssistBrowser,
  type TaskAssistCredential,
  type TaskAssistCredentialField,
  type TaskAssistField,
  type TaskAssistImage,
  type TaskAssistKind,
  type TaskAssistOption,
  type TaskAssistSettingsRoute,
} from "../../shared/task-assist";
import {
  explicitScheduleEvent,
  nextDue,
  planIntake,
  scheduleIdentity,
  wakeFrom,
  workKey,
  type ExplicitSchedule,
  type Repeat,
  type WakeEvent,
  type WorkEvent,
} from "./work-intake";
import {
  MAX_SCHEDULE_INTERVAL_MINUTES,
  MIN_SCHEDULE_INTERVAL_MINUTES,
  beijingDateKey,
  beijingDayRange,
  beijingMonthKey,
  buildMonthGrid,
  formatRepeatLabel,
  formatScheduleRequest,
  nextRepeatDue,
  parseDateKey,
  parseMonthKey,
  parseTimeKey,
  projectScheduleDay,
  summarizeScheduleRange,
  type ScheduleAuditAction,
  type ScheduleAuditEntry,
  type ScheduleAuditSource,
  type ScheduleRunLike,
} from "../../shared/schedule-calendar";
export type { ScheduleAuditAction, ScheduleAuditEntry, ScheduleAuditSource };
import {
  evaluateSleepWindow,
  normalizeSleepSchedule,
  validateSleepSchedule,
  type EmployeeSleepSchedule,
  type SleepSource,
} from "../../shared/sleep-schedule";
export type { EmployeeSleepSchedule, SleepSource };

export type Execution = Pick<Session, "localAgent" | "localBrowser" | "clientId" | "clientName" | "browserClientId" | "localPlatform" | "ownerId" | "preferredClientId"> & { browserClientName?: string };
export type Owner = { token: string; name: string };
export type BlockedActionRecord = {
  actionId: string;
  kind: GitGuardKind;
  fingerprints: string[];
  command: string;
  cwd?: string;
  summary: string;
  safeAlternative: string;
  at: number;
};
export type PendingActionApproval = {
  actionId: string;
  kind: GitGuardKind;
  fingerprints: string[];
  command: string;
  cwd?: string;
  summary: string;
  revision: number;
};
export type ApprovedActionGrant = {
  fingerprint: string;
  revision: number;
  approvedAt: number;
  used?: boolean;
};
export type PendingGitDivergence = {
  fingerprint: string;
  summary: string;
  dir?: string;
  branch?: string;
  revision: number;
  at: number;
};
export type AcknowledgedGitDivergence = {
  fingerprint: string;
  revision: number;
  at: number;
};
export type PlanStepGate = "external_wait" | "user_confirm";
export type PlanStepStatus = "pending" | "in_progress" | "completed" | "failed" | "blocked" | "cancelled";
export type PlanStep = {
  content: string;
  status: PlanStepStatus;
  dependsOn?: number[];
  gate?: PlanStepGate;
};
export type BaselinePlanEntry = {
  content: string;
  gate?: PlanStepGate;
  dependsOn?: number[];
};
export type GateProgressEntry = {
  gate: PlanStepGate;
  armedRevision: number;
  armedSeq: number;
  armedAt: number;
  waited?: boolean;
  waitWokeSeq?: number;
  waitAt?: number;
  confirmed?: boolean;
  confirmedAt?: number;
};
export type ActiveBlockingGate = {
  step: number;
  gate: PlanStepGate;
  content: string;
  status: PlanStepStatus;
  downstreamSteps: number[];
};
export type PhaseAuditAnomaly = {
  phaseSession: string;
  role: string;
  seq: number;
  callId?: string;
  status: string;
  checkpointed?: boolean;
  verificationStatus?: string;
  unmetChecks?: string[];
  descriptor: string;
};
export type TaskPhaseAudit = {
  anomalies: PhaseAuditAnomaly[];
};
export type ScheduleAuditActor = {
  /** Set only by the group task endpoint after membership and write checks. */
  groupId?: string;
  canStopReview?: boolean;
  source?: ScheduleAuditSource;
  actorId?: string;
  actorName?: string;
  sessionId?: string;
  /** Server-owned current human message reference, never a model argument. */
  requirementSource?: { session:string; seq:number };
  matterReply?: MatterReplyBinding;
  /** Host route guard, never an HTTP/model argument or action grant. */
  liveAmendment?: true;
  /** Owner menu, bound to the displayed grant and matter. */
  rsiSupplement?: {matter:string;token:string};
  /** Exact human correction from the authenticated active-intent surface. */
  intentCorrection?: ActiveIntentCorrectionRef & {clientMessageId:string;annotations?:IntentNote[]};
  expectedWorkSession?: string;
  /** Internal exact-step authorization, provided only by the authenticated HTTP route. */
  authorizeMatterDecision?: (task:Task)=>Promise<void>;
  authorizeArtifactStep?: (task:Task,index:number,source:string)=>Promise<void>;
};
export type ScheduleStats = {
  totalRuns: number;
  deliveredRuns: number;
  silentRuns: number;
  failedRuns: number;
  activeRunId?: string;
  activeRunStatus?: string;
  activeRunNextCheckAt?: number;
  activeRunCheckpoint?: string;
  activeRunWaitCount?: number;
  activeRunHandoffPending?: boolean;
  latestRunId?: string;
  latestRunSeq?: number;
  latestRunAt?: number;
  latestRunEndedAt?: number;
  latestRunStatus?: string;
  latestRunSilent?: boolean;
  latestRunSummary?: string;
  latestRunPendingCheckpoint?: string;
  consecutiveHandoffs?: number;
  latestDeliveredRunId?: string;
  latestDeliveredAt?: number;
  latestDeliveredSummary?: string;
};
export type PriorScheduleRunSnapshot = {
  id?: string;
  runSeq?: number;
  at?: number;
  status?: string;
  silent?: boolean;
  summary?: string;
  cycleHandedOff?: boolean;
  pendingCheckpoint?: string;
};
export const SCHEDULE_SILENT_RUN_RETENTION = 50;
export const SCHEDULE_AUDIT_MAX = 30;
export const RECURRING_CHILD_MAX_WAITS = 6;
export const RECURRING_CHILD_MAX_WAIT_SPAN_MS = 4 * 60 * 60_000;
export const RECURRING_CHILD_MAX_BG_PARKS = 12;
export const RECURRING_CHILD_MAX_SPAWNS = 5;
export const RECURRING_MAX_CONSECUTIVE_HANDOFFS = 2;
export type Task = Obj & TaskChainFields & {
  rsi?: Rsi;
  id: string;
  /** Host-owned, scoped business grouping. Never an execution-chain key. */
  matterId?: string;
  title?: string;
  text: string;
  status: string;
  createdAt: number;
  profile: string;
  workKind?: "coding" | "general";
  progressiveQueryV1?: true;
  adaptiveQueryV2?: true;
  querySource?: QuerySource;
  queryExecution?: QueryExecution;
  requirementHistory?: import("./requirement-alignment").RequirementVersion[];
  /** One authenticated annotation batch, consumed on the next aligned version.
   * Only field offsets survive on the task, not additional quotes or directions. */
  intentAnnotationBasis?: {taskId:string;revision:number;source:string;ranges:IntentAnchor[]};
  memoryFeedback?: { id: string; version: number }[];
  cwd: string;
  /** Cloud task-chain workspace id (root task id). Inherited across follow_up/retry/fork/subtask; undefined for legacy/local/custom tasks. */
  workspaceId?: string;
  owner: Owner;
  /** A task whose input explicitly refers to the originating device's files; no automatic cloud handoff. */
  deviceOnly?: boolean;
  /** Immutable speaker, independent of the owner of the execution environment. */
  creatorId?: string;
  tag?: string;
  /** Set when the task was started from a group chat (groups.ts): where its notices go and who asked for it. */
  group?: TaskGroup;
  artifactReviews?: ArtifactReview[];
  /** Explicit user task references from the source message, never model-provided IDs. */
  artifactSourceIds?: string[];
  /** Recorded DM chatSource seqs (persisted across subsequent chatSource updates so task topic keeps all kickoffs). */
  chatSourceSeqs?: number[];
  /** Immutable, local to one DM message. A retry may change the display title or the card may have been edited. */
  dmDispatch?: { body: string; itemKey?: string; split?: boolean };
  /** Host-authorized ordinal continuation; the original receipt only locates the target. */
  dmQuotedTarget?: QuoteBinding;
  /** Bound named human subrequest, never implied by a sibling or old matter. */
  dmNamedTarget?: NamedBinding;
  /** Business grouping never grants a workspace or a checkpoint. */
  routing?: { locked?: boolean; candidates?: string[]; confirmedBy?: number; reason?: string };
  /** Images and files of the messages that started or supplemented the task; each run passes on the new ones. */
  attachments?: { images: NonNullable<Message["images"]>; files: NonNullable<Message["files"]> };
  /** 用户点名的定时。没有它，调度器不会为了找活而醒来。 */
  schedule?: ExplicitSchedule;
  rsiBatch?: RsiBatch;
  rsiParked?: boolean;
  /** Compact run statistics maintained on a recurring Schedule Template (`schedule.repeat && !scheduleTemplateId`). */
  scheduleStats?: ScheduleStats;
  /** Active standing user supplements persisted on a recurring Schedule Template and inherited by future child runs. */
  scheduleSupplements?: string[];
  scheduleSupplementHistory?: string[];
  /** Bounded audit history of schedule creation, rule edits, pause/resume, and blocked chat overwrites. */
  scheduleAudit?: ScheduleAuditEntry[];
  /** Present on per-run child tasks spawned from a recurring Schedule Template. */
  scheduleTemplateId?: string;
  /** 1-based monotonic run sequence number under `scheduleTemplateId`. */
  runSeq?: number;
  /** Scheduled/manual trigger timestamp (ms) for a per-run child task. */
  scheduleFiredAt?: number;
  /** Snapshot of template.schedule.dueAt known when this recurring child was spawned. */
  scheduleNextDueAt?: number;
  scheduleTrigger?: "schedule" | "manual" | "queued_catchup";
  /** True when a recurring child run finished cleanly with no delivery (folded in UI/list, no chat spam). */
  silent?: boolean;
  /** True when a recurring child run completed with a formal delivery via `task_complete`. */
  delivered?: boolean;
  /** Inherited owner-schedule authorization flag from template.schedule.byOwner. */
  scheduleByOwner?: boolean;
  /** Inherited schedule request text from template.schedule.request. */
  scheduleRequest?: string;
  /** Snapshot of the parent template's display title for badges/cards/search without extra joins. */
  templateTitle?: string;
  /** Compact immutable snapshot of the immediately preceding run captured when spawning this child run. */
  priorRun?: PriorScheduleRunSnapshot;
  /** Compact O(1) handoff summary from the previous run (used by prompt & vault credentialScope). */
  priorRunHandoff?: string;
  /** Template ID when this ordinary task was spawned by a recurring run via employee_task_create. */
  spawnedFromScheduleTemplateId?: string;
  /** Spawn depth from a recurring run (1 for direct T_spawn; >=1 cannot re-spawn). */
  spawnDepth?: number;
  /** Chaining depth for task-created delayed tasks (depth >=1 cannot create another delayed task). */
  delayedChainDepth?: number;
  /** 当前这一步还在跑时送到的事件，等这一步结束再吸收。 */
  inbox?: WorkEvent[];
  /** 启动或唤醒这一轮的事件，供事后核对。 */
  wake?: WakeEvent;
  /** 不是用户当下交代的，调度时让位于用户任务。 */
  proactive?: boolean;
  seenEvents?: string[];
  seenEvidence?: string[];
  waitingAssist?: TaskAssist;
  lastAssistChoice?: ChoiceReceipt;
  interimDelivery?: InterimDelivery;
  /** Ordered metadata only. Bodies are immutable and never enter task lists or prompts. */
  deliveryVersions?: DeliveryVersion[];
  codingPreviewAttempt?: string;
  acceptedInterim?: string;
  reviewHold?: { reportSource?:CompletionReportSource; session: string; revision: number; refs: number[]; repair?: boolean; replyTooLong?: true; verifier?: true; decision?: true; versionId?: string };
  unverifiedDraftVersion?: string;
  acceptedUnverifiedDraft?: string;
  reviewReminder?: { start: number; digest: string };
  replyRepair?: { scope: string; attempts: number; best: number; stalled: number };
  reviewFailures?: {
    scope: string; count: number; repeats?: number;
    issueScope?: string; issues?: { key: string; unchanged: number }[]; trackedGaps?: {id:string;status:string}[]; gapRevision?:number; gapSupplement?:string; gapCycle?:number;
  };
  waitStreak?: number;
  /** Monotonic task_wait deferral count for this run (never reset by task_progress). */
  waitCount?: number;
  /** Timestamp (ms) of the first task_wait deferral in this run. */
  waitFirstAt?: number;
  /** Distinguishes model task_wait from reschedule on deferred tasks. */
  deferKind?: "task_wait" | "reschedule";
  /** True when a recurring child parked cleanly to hand off at the next cycle boundary. */
  waitYieldToNextCycle?: boolean;
  /** True when a recurring child was auto-settled at a cycle boundary or wake skip. */
  cycleHandedOff?: boolean;
  /** Transient flag indicating whether this cycleHandedOff run carried its checkpoint forward. */
  handoffCarried?: boolean;
  /** Monotonic backgroundWait park count on recurring runs / spawned workers. */
  bgParkCount?: number;
  /** True when backgroundWait hit RECURRING_CHILD_MAX_BG_PARKS cap (blocks clean memory corroboration). */
  bgParkCapped?: boolean;
  backgroundWait?: { token: string; session: string; ready?: boolean; steerWake?: boolean };
  /** Set when a long turn yielded its Control Slot at a clean turn boundary under contention. */
  quantumYield?: { at: number; deferOnce?: boolean };
  /** Set when a scheduled task yielded its Control Slot for a silent LLM 429/5xx backoff. */
  backoffYield?: boolean;
  /** True once the task has ever undergone recovery; prevents fresh-task shortcut even after the active recovery cycle clears. */
  hadRecovery?: boolean;
  simulatedCallNudges?: number;
  /** Exact, authenticated one-repeat grant for the last confirmed command. */
  protocolRepeat?: ProtocolRepeatGrant;
  bodyNudges?: number;
  closeoutDraft?: { session: string; revision: number; seq: number };
  /** Revision baseline at the start of the current recurring cycle so prior-cycle supplements do not block planOptional on fresh cycles. */
  cycleBaselineRevision?: number;
  /** Timestamp (ms) and workSession seq boundary where the previous recurring cycle ended (both delivered and silent cycles). */
  cycleBoundaryAt?: number;
  cycleBoundarySeq?: number;
  /** Original pre-coordinator root, retained for read-only inspection after a one-way handoff. */
  legacyWorkSession?: string;
  /** Set only on private coordinator deliveries, never on historical completed tasks. */
  continuousDelivery?: true;
  /** Immutable high-water mark for a delivered private coordinator turn. */
  deliveredThroughSeq?: number;
  /** Ephemeral map of high-risk Git actions recently blocked by runtime policy in this task cycle (capped to 32). */
  blockedActions?: Record<string, BlockedActionRecord>;
  /** Pending high-risk action awaiting explicit user approval (bound via task_request_approval.actionId). */
  pendingActionApproval?: PendingActionApproval;
  /** Scoped single-use/revision-bound grants produced when the user approves a pendingActionApproval. */
  approvedActions?: ApprovedActionGrant[];
  /** Host-derived tamper-proof Git execution audit recorded at task completion. */
  gitAudit?: GitAuditEvidence;
  /** Compact per-repo Git baseline & remote-ref snapshots persisted across task-chain follow-ups/retries. */
  gitSnapshots?: Record<string, GitRepoSnapshot>;
  /** Most recent unresolved Git divergence check waiting for user direction via `task_ask_user` or `task_request_approval`. */
  pendingGitDivergence?: PendingGitDivergence;
  /** Divergence fingerprints acknowledged by the user in this task revision so chosen follow-up commands don't re-block. */
  acknowledgedGitDivergences?: AcknowledgedGitDivergence[];
  /** Recorded when task_complete succeeded via an approved partial-delivery waiver (blocks clean memory corroboration). */
  hadApprovedPartial?: boolean;
  /** Baseline plan snapshot for outline-drift detection (preserves legacy string[] for plain plans, object entries when gate/dependsOn exist). */
  baselinePlan?: Array<string | BaselinePlanEntry>;
  /** Per-step runtime tracking for active plan gates (1-based step index -> gate state). */
  gateProgress?: Record<number, GateProgressEntry>;
  /** Increment only when entering a new request for human input. */
  attentionSeq?: number;
  /** Explicit delivery completeness indicator derived at task_complete ("full" | "partial"). */
  deliveryQuality?: "full" | "partial";
  deliveryReviewStatus?: DeliveryReviewStatus;
  hostAcceptance?: HostAcceptance;
  deliveryReviewReason?: string[];
  /** Immutable host queue record, not a model-provided decision. */
  pendingDeliveryReview?: PendingReviewPointer;
  /** A later technical failure or changed setting must not erase a known objection in the same frame. */
  deliveryObjection?: { session: string; revision: number; cycle: number; missing: string[] };
  /** Compact list of unverified/deferred caveats submitted at task_complete. */
  caveats?: string[];
  /** One-turn flag set when waking from workspaceWait so the next turn injects an explicit lock-release resume notice. */
  resumedFromWorkspaceLock?: boolean;
  /** Counter for 1-shot non-fault idle-turn reminders before falling through to recover(). */
  idleTurnNudges?: number;
};
export type RecoveryKind = "fault" | "restart";
export type TickMode = "all" | "maintenance" | "phase1" | "phase2" | "quantum_fallback";
export type TickOptions = {
  mode?: TickMode;
  maxClaim?: number;
  updateContention?: boolean;
};
type SchedulerProbe = {
  sleeping: boolean;
  ownerId: string;
  hasTasks: boolean;
  hasMaintenance: boolean;
  hasPhase1: boolean;
  hasPhase2: boolean;
  hasDeferredQuantum: boolean;
  nextWakeAt: number;
  desk?: Presence;
};
export type TickResult = {
  claimed: number;
  hasPhase1: boolean;
  hasPhase2: boolean;
  hasDeferredQuantum: boolean;
  hasMoreRunnable: boolean;
  nextWakeAt: number;
  globalContended: boolean;
  localContended: boolean;
};
const EMPTY_TICK: TickResult = {
  claimed: 0, hasPhase1: false, hasPhase2: false, hasDeferredQuantum: false, hasMoreRunnable: false,
  nextWakeAt: Infinity, globalContended: false, localContended: false,
};
// Limit foreground preference to one default time slice. This affects ordering, never a task's due time.
const FOREGROUND_PREFERENCE_MS = 45_000;
const FAULT_RECOVERY_LIMIT = 3;
const FAULT_RECOVERY_WINDOW_MS = 30 * 60000;
const RESTART_RECOVERY_LIMIT = 3;
const RESTART_RECOVERY_WINDOW_MS = 10 * 60000;
type LiveSuspension = { session: string; token: string; wait: TaskSuspension; ready?: { text?: string } };
type WorkspaceWriter = {
  taskId: string;
  hold: boolean;
  until?: Promise<void>;
  executions?: Set<Promise<void>>;
  holders?: Set<string>;
  parkedForToken?: string;
  release?: boolean;
  container?: boolean;
};
const ensuredBotWorkspaces = new Set<string>();
function ensuredBotKey(ownerId: string, employeeId: string) {
  return `${process.env.VEGA_CLOUD_SOCKET || "/run/vega/cloud.sock"}:${ownerId}:${employeeId}`;
}
/** Who said something in a group chat: a user or an employee. */
export type GroupAuthor = { kind: "user" | "employee"; id: string; name: string };
/** byOwner: the request came from this employee's owner (anyone else may only work with tasks, never memories; the vault is always the employee's own). */
export type TaskGroup = { groupId: string; name: string; hop: number; requester: GroupAuthor; byOwner: boolean; sourceSeqs?: number[]; dispatch?: import("./group-dispatch").GroupDispatch };
export type EmployeeState = {
  id: string;
  name: string;
  avatar?: string;
  instruction: string;
  instructionItems?: PrincipleItem[];
  /** Historical profile field. Old clients may send it, but it no longer selects an execution path. */
  useNewScheduler?: boolean;
  experimentalAlignment?: boolean;
  experimentalProgressiveQuery?: boolean;
  rsiEnabled?: boolean;
  /** A stopped principles grant must not be re-created by an unrelated global off/on. */
  rsiStoppedScope?: string;
  experimentalCausalChain?: boolean;
  /** Independent model review of delivery; only an explicit opt-in enables it. */
  deliveryReviewEnabled?: boolean;
  deliveryReviewMode?: DeliveryReviewMode;
  ownerId: string;
  executionCwds?: Record<string, string>;
  /** 任务接力：本地客户端与云端之间的交接策略（handoffs.ts）。 */
  handoffPolicy?: Obj;
  chatSession?: string;
  enabled: boolean;
  /** 睡眠模式：开启后不回复任何私聊/群聊消息、不启动定时与待办任务。 */
  sleeping?: boolean;
  /** 可配置的每日定时睡眠时段（北京时间 HH:MM，支持跨零点）。 */
  sleepSchedule?: EmployeeSleepSchedule;
  /** 当前睡眠来源：manual=手动开启，schedule=定时时段触发。 */
  sleepSource?: SleepSource;
  /** 手动一键叫醒覆盖截止时间戳（ms）：在该时间前当前睡眠时段不会再次自动休眠。 */
  sleepWakeUntil?: number;
  public: boolean;
  workStart: string;
  workEnd: string;
  idleMinutes: number;
  takeoverSeconds: number;
  desktopAskAfter: number;
  cwd: string;
  tasks: Task[];
  memories: Obj[];
  runs: Obj[];
  orbit: Obj[];
};
/** The employee record alone (tasks and runs are rows, loaded by state()). */
export type EmployeeProfile = Omit<EmployeeState, "tasks" | "runs">;
type WorkspaceLockEndpoint = {
  side: "cloud" | "client";
  clientId?: string;
  cwd?: string;
  cloud?: { owner: string; rootCwd: () => Promise<string>; fs: { realpath: (p: string) => Promise<string> } };
  windows?: boolean;
};
// Opaque shell commands may write anywhere on their execution device (or within the owner's isolated cloud workspace),
// except cloud tasks running inside an isolated task-chain workspace (`bots/<id>/chains/<wsId>`) fall back to their
// own chain directory instead of escalating to an owner-wide wildcard lock across sibling bots/chains.
const resolveWorkspaceLock = async (
  session: Session,
  directory: string | null,
  endpoint?: WorkspaceLockEndpoint,
): Promise<{ key: string; scope: string; container: boolean; tempDir: boolean }> => {
  const isClient = endpoint ? endpoint.side === "client" : !!session.localAgent;
  const clientId = endpoint ? endpoint.clientId : session.clientId;
  const cloud = endpoint ? (isClient ? undefined : endpoint.cloud) : cloudFor(session);
  const scope = (isClient ? "client:" + clientId : cloud ? "server:" + cloud.owner : "server") + "\0";
  let effectiveDirectory = directory;
  if (effectiveDirectory === null && !isClient && cloud) {
    const fallbackCwd = endpoint?.cwd ?? session.cwd;
    if (isChainWorkspace(fallbackCwd)) {
      effectiveDirectory = fallbackCwd;
    }
  }
  if (effectiveDirectory === null) return { key: scope, scope, container: false, tempDir: false };
  const windows = endpoint?.windows !== undefined
    ? endpoint.windows
    : ["win32", "windows"].includes(isClient ? session.localPlatform || process.platform : process.platform);
  let path = (windows ? win32 : posix).resolve(effectiveDirectory);
  if (!isClient) try { path = await (cloud ? cloud.fs.realpath(path) : realpath(path)); } catch {}
  const normalized = windows ? path.toLowerCase() : path;
  let container = false;
  if (cloud) {
    try {
      const root = await cloud.rootCwd();
      container = isCloudContainerRoot(normalized, windows ? root.toLowerCase() : root);
    } catch {}
  }
  const tempDir = !windows && (normalized === "/tmp" || normalized.startsWith("/tmp/"));
  if (!windows && normalized === "/tmp") container = true;
  return { key: scope + normalized, scope, container, tempDir };
};
function workspaceKeyContains(parentKey: string, childKey: string) {
  const scopeEnd = parentKey.indexOf("\0") + 1;
  if (scopeEnd <= 0 || !childKey.startsWith(parentKey.slice(0, scopeEnd))) return false;
  const parent = parentKey.slice(scopeEnd), child = childKey.slice(scopeEnd);
  if (!parent || !child) return false;
  const sep = parent.startsWith("/") ? "/" : "\\";
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}
function formatWorkspaceLockLabel(key: string) {
  const path = key.slice(key.indexOf("\0") + 1);
  if (!path) return "全局工作区";
  const norm = path.replaceAll("\\", "/").replace(/\/+$/, "");
  const chainMatch = /\/bots\/[^/]+\/chains\/([^/]+(?:\/.*)?)$/.exec(norm);
  if (chainMatch) return `chains/${chainMatch[1]}`;
  const parts = norm.split("/").filter(Boolean);
  return parts.length <= 2 ? parts.join("/") || norm : parts.slice(-2).join("/");
}
function workspaceConflicts(
  writers: ReadonlyMap<string, Pick<WorkspaceWriter, "taskId" | "container" | "hold">>,
  key: string,
  taskId: string,
  container = false,
): { holderTaskId: string; holderKey: string; hold: boolean }[] {
  const scope = key.slice(0, key.indexOf("\0") + 1), path = key.slice(scope.length);
  const sep = path.startsWith("/") ? "/" : "\\";
  const contains = (parent: string, child: string) => child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
  const out: { holderTaskId: string; holderKey: string; hold: boolean }[] = [];
  for (const [other, writer] of writers) {
    if (writer.taskId === taskId || !other.startsWith(scope)) continue;
    const dir = other.slice(scope.length);
    if (!path || !dir || path === dir) {
      out.push({ holderTaskId: writer.taskId, holderKey: other, hold: writer.hold });
      continue;
    }
    // Multi-task cloud container roots (e.g. user workspace root / bots/<id>) serialize direct
    // writes on the container root itself, without cascading locks onto isolated sibling projects/chains.
    if (contains(path, dir) && !container) {
      out.push({ holderTaskId: writer.taskId, holderKey: other, hold: writer.hold });
      continue;
    }
    if (contains(dir, path) && !writer.container) {
      out.push({ holderTaskId: writer.taskId, holderKey: other, hold: writer.hold });
      continue;
    }
  }
  return out;
}
function workspaceConflict(
  writers: ReadonlyMap<string, Pick<WorkspaceWriter, "taskId" | "container">>,
  key: string,
  taskId: string,
  container = false,
): { holderTaskId: string; holderKey: string } | undefined {
  const scope = key.slice(0, key.indexOf("\0") + 1), path = key.slice(scope.length);
  const sep = path.startsWith("/") ? "/" : "\\";
  const contains = (parent: string, child: string) => child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
  for (const [other, writer] of writers) {
    if (writer.taskId === taskId || !other.startsWith(scope)) continue;
    const dir = other.slice(scope.length);
    if (!path || !dir || path === dir) return { holderTaskId: writer.taskId, holderKey: other };
    // Multi-task cloud container roots (e.g. user workspace root / bots/<id>) serialize direct
    // writes on the container root itself, without cascading locks onto isolated sibling projects/chains.
    if (contains(path, dir) && !container) return { holderTaskId: writer.taskId, holderKey: other };
    if (contains(dir, path) && !writer.container) return { holderTaskId: writer.taskId, holderKey: other };
  }
  return undefined;
}
function workspaceBusy(
  writers: ReadonlyMap<string, Pick<WorkspaceWriter, "taskId" | "container">>,
  key: string,
  taskId: string,
  container = false,
) {
  return !!workspaceConflict(writers, key, taskId, container);
}
const defaultEmployeeName = (username: string) => "热心市民小" + username;
const LEGACY_ROOT_NAME = "默认牛马";

export const ended = (status: string) =>
  ["done", "failed", "stopped", "cancelled", "sealed"].includes(status);
const isParked = (status: string) => status === "waiting" || status === "approval" || status === "review_paused";
export const isScheduleTemplate = (
  t?: Pick<Task, "schedule" | "scheduleTemplateId"> | null,
): boolean => Boolean(t?.schedule?.repeat && !t?.scheduleTemplateId);
const emptyScheduleStats = (): ScheduleStats => ({
  totalRuns: 0,
  deliveredRuns: 0,
  silentRuns: 0,
  failedRuns: 0,
});
const taskMetaOf = (task: Task): EmployeeTaskMeta => ({
  status: typeof task.status === "string" ? task.status : "",
  groupId: typeof task.group?.groupId === "string" ? task.group.groupId : null,
  chainId: typeof task.chainId === "string" ? task.chainId : null,
  hasSchedule: Boolean(task.schedule),
  scheduleTemplateId: typeof task.scheduleTemplateId === "string" && task.scheduleTemplateId ? task.scheduleTemplateId : null,
  scheduleRunSeq: typeof task.runSeq === "number" && Number.isFinite(task.runSeq) ? task.runSeq : null,
  isSilent: Boolean(task.silent),
  hasActiveChild: Boolean(isScheduleTemplate(task) && task.scheduleStats?.activeRunId),
});
/** True only for a pre-Option-B recurring task that is mid-cycle (waiting/approval/recovering/queued/mid-cycle task_wait) at upgrade time. */
const isLegacyInFlightCycle = (t: Task): boolean => {
  if (!isScheduleTemplate(t) || t.scheduleStats) return false;
  if (["queued", "running", "recovering", "waiting", "approval"].includes(t.status)) return true;
  if (t.status === "deferred") {
    if (t.backgroundWait || t.waitStreak || t.recovery?.attempts) return true;
    const due = t.schedule?.dueAt || 0;
    const nextCheck = t.nextCheckAt || 0;
    if (nextCheck > 0 && due > 0 && nextCheck < due) return true;
  }
  return false;
};
/** True ONLY for model-initiated sleep (task_wait), never for active execution or OS/LLM transient parks. */
const isModelDeferredChild = (t?: Task | null): boolean =>
  Boolean(t && t.status === "deferred" && !t.backgroundWait && !t.backoffYield);
// Only the review itself may expire at the next slot. Human decisions,
// authorization, verification and credential prompts still block execution.
function isHeldScheduleReview(t: Task) {
  const hold = t.reviewHold;
  return t.scheduleTemplateId && t.status === "waiting" && hold && hold.session === t.workSession &&
    hold.revision === (t.revision || 0) && !hold.decision && !hold.verifier &&
    !t.waitingAssist?.kind && !t.waitingAssist?.credential && !t.waitingAssist?.options?.length &&
    !t.pendingActionApproval && !t.pendingGitDivergence && !t.novaVerify &&
    !t.partialDelivery && !t.supplementPending && !t.backgroundWait;
}
/** True iff task_progress actually completed at least one new step (blocks cosmetic plan wording resets). */
function planMadeForwardProgress(prev: Obj[] | undefined, next: Obj[] | undefined): boolean {
  if (!Array.isArray(next) || !next.length) return false;
  const prevDone = new Set(
    (prev || []).filter((s) => s?.status === "completed").map((s) => String(s.content || "").trim()),
  );
  let nextDoneCount = 0;
  for (const step of next) {
    if (step?.status !== "completed") continue;
    nextDoneCount++;
    if (!prevDone.has(String(step.content || "").trim())) return true;
  }
  return nextDoneCount > prevDone.size;
}
/** Cycle-aware wait horizon: prevents both crossing nextDueAt and overnight polling after windowEnd. */
function computeRecurringWaitDeadline(template: Task | undefined, child: Task, now: number) {
  const firedAt = child.scheduleFiredAt || child.createdAt || now;
  const liveDueAt =
    template && !ended(template.status) && (template.schedule?.dueAt || 0) > 0
      ? template.schedule!.dueAt
      : 0;
  const cycleBoundaryAt =
    liveDueAt || (child.scheduleNextDueAt && child.scheduleNextDueAt > firedAt ? child.scheduleNextDueAt : 0);
  const repeat = template?.schedule?.repeat || child.schedule?.repeat;
  const cadenceCapMs =
    repeat?.kind === "interval"
      ? Math.min(
          RECURRING_CHILD_MAX_WAIT_SPAN_MS,
          Math.max(repeat.everyMinutes * 60_000, MIN_SCHEDULE_INTERVAL_MINUTES * 60_000),
        )
      : RECURRING_CHILD_MAX_WAIT_SPAN_MS;
  const spanDeadlineAt = firedAt + cadenceCapMs;
  const hardDeadlineAt = cycleBoundaryAt > 0 ? Math.min(cycleBoundaryAt, spanDeadlineAt) : spanDeadlineAt;
  const isCycleBoundary = cycleBoundaryAt > 0 && hardDeadlineAt === cycleBoundaryAt;
  return { hardDeadlineAt, isCycleBoundary, cycleBoundaryAt };
}
const NEXT_CYCLE_WAIT_RE =
  /(?:等待|等|到)(?:下一?(?:次|轮|拍|个周期)|下次|下轮|下拍)(?:巡检|检查|排查|执行|触发|汇总|上报|同步|运行)?|(?:本(?:次|轮|拍)(?:巡检|检查)?(?:已结束|完成|无异常|无需交付|正常).*?(?:等待|下次|下轮|下拍|周期))|(?:下一(?:周期|拍|轮)再(?:查|看|检|巡))|(?:wait(?:ing)?\s+for\s+(?:the\s+)?next\s+(?:cycle|run|patrol|schedule|tick|interval))/i;
const EXTERNAL_WAIT_ANCHOR_RE =
  /(?:作业|任务\s*ID|job[\s_-]*\w+|build[\s_-]*\w+|pipeline|run_id|task_id|导出|构建|部署|审批单|工单|回执|澄清|回复|回调|webhook|接口返回|等待对方|已发送|已提交|https?:\/\/|#[0-9]+)/i;
function looksLikeNextCycleWaitMisuse(checkpoint: string): boolean {
  const text = String(checkpoint || "").trim();
  if (!text) return false;
  return NEXT_CYCLE_WAIT_RE.test(text) && !EXTERNAL_WAIT_ANCHOR_RE.test(text);
}
function canonicalRepeatKey(repeat?: Repeat | null): string {
  if (!repeat) return "once";
  const weekdays = Array.isArray(repeat.weekdays) ? [...new Set(repeat.weekdays)].sort((a, b) => a - b) : undefined;
  const base = {
    kind: repeat.kind,
    ...(weekdays?.length ? { weekdays } : {}),
    ...(repeat.startDate ? { startDate: repeat.startDate } : {}),
    ...(repeat.endDate ? { endDate: repeat.endDate } : {}),
  };
  if (repeat.kind === "interval") {
    return JSON.stringify({
      ...base,
      everyMinutes: repeat.everyMinutes,
      ...(repeat.windowStart ? { windowStart: repeat.windowStart } : {}),
      ...(repeat.windowEnd ? { windowEnd: repeat.windowEnd } : {}),
    });
  }
  if (repeat.kind === "weekly") {
    return JSON.stringify({ ...base, weekday: repeat.weekday, time: repeat.time });
  }
  return JSON.stringify({ ...base, time: repeat.time });
}
function sameRepeatRule(a?: Repeat | null, b?: Repeat | null): boolean {
  return canonicalRepeatKey(a) === canonicalRepeatKey(b);
}
function scheduleAuditSnapshot(t: Task): { status?: string; dueAt?: number; repeat?: Repeat | null } {
  return {
    ...(t.status ? { status: t.status } : {}),
    ...(typeof t.schedule?.dueAt === "number" ? { dueAt: t.schedule.dueAt } : {}),
    ...(t.schedule ? { repeat: t.schedule.repeat ? clone(t.schedule.repeat) : null } : {}),
  };
}
function appendScheduleAudit(
  t: Task,
  entry: {
    at?: number;
    source: ScheduleAuditSource;
    action: ScheduleAuditAction;
    actorId?: string;
    actorName?: string;
    sessionId?: string;
    before?: { status?: string; dueAt?: number; repeat?: Repeat | null };
    after?: { status?: string; dueAt?: number; repeat?: Repeat | null };
    note?: string;
  },
) {
  const item: ScheduleAuditEntry = {
    at: entry.at ?? Date.now(),
    source: entry.source,
    action: entry.action,
    ...(entry.actorId ? { actorId: entry.actorId } : {}),
    ...(entry.actorName ? { actorName: entry.actorName } : {}),
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    ...(entry.before ? { before: clone(entry.before) } : {}),
    ...(entry.after ? { after: clone(entry.after) } : {}),
    ...(entry.note ? { note: clip(entry.note, 400) } : {}),
  };
  const next = [...(Array.isArray(t.scheduleAudit) ? t.scheduleAudit : []), item];
  t.scheduleAudit = next.length > SCHEDULE_AUDIT_MAX ? next.slice(-SCHEDULE_AUDIT_MAX) : next;
}
const templateDisplayTitle = (t: Pick<Task, "title" | "text">): string => {
  const raw = String(t.title || t.text || "").replace(/\s+/g, " ").trim();
  return [...raw].length > 80 ? [...raw].slice(0, 80).join("") + "…" : raw;
};
// Normalize older templates lazily. The archive belongs to the template
// alone and is never copied into a child, a model prompt or an audit packet.
function normalizeScheduleRules(template: Task, addition?: string) {
  const entries = template.scheduleSupplements || [];
  const duplicate = addition !== undefined && entries.at(-1) === addition;
  const { active, archived } = scheduleRules(addition && !duplicate ? [...entries, addition] : entries);
  if (archived.length) template.scheduleSupplementHistory = [...(template.scheduleSupplementHistory || []), ...archived];
  if (archived.length || (addition && !duplicate)) template.scheduleSupplements = active;
  return { active, duplicate };
}
const TASK_LIST_LIMIT = 50;
const excerpt = (value: unknown, n: number) => {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return [...text].length > n ? [...text].slice(0, n).join("") + "…" : text;
};
function cleanTaskTitleArg(value: unknown): string {
  assert(typeof value === "string", "任务标题必须是字符串");
  const title = value.replace(/\s+/g, " ").trim();
  assert(title.length >= 1 && [...title].length <= 80, "任务标题需要 1–80 字");
  return title;
}
function cleanChainTitleArg(value: unknown): string {
  assert(typeof value === "string", "任务链需求名称必须是字符串");
  const title = value.replace(/\s+/g, " ").trim();
  assert(title.length >= 1 && [...title].length <= 80, "任务链需求名称需要 1–80 字");
  return title;
}
function cleanStepOutputLabelArg(value: unknown): string {
  assert(typeof value === "string", "stepOutput.label 必须是字符串");
  const label = value.replace(/\s+/g, " ").trim();
  assert(label.length >= 1 && [...label].length <= 120, "stepOutput.label 需要 1–120 字");
  return label;
}
const at = (ms: unknown) => (typeof ms === "number" && ms > 0 ? beijingDateTime(ms) : undefined);
/** One line per task for employee_status: enough to spot duplicates and pick a taskId; the full record is one taskId away. */
export const taskSummary = (t: Task) =>
  Object.fromEntries(Object.entries({
    id: t.id,
    title: t.title || undefined,
    status: t.status,
    sealedFrom: t.status === "sealed" && t.sealedFrom ? t.sealedFrom : undefined,
    dedupeKey: t.rsi?.item || t.key || undefined,
    matterId: t.matterId || undefined,
    chainId: t.chainId || undefined,
    parentId: t.parentId || undefined,
    businessParentId: t.businessParentId || undefined,
    edgeKind: t.edgeKind || undefined,
    retryOf: t.retryOf || undefined,
    chainSeq: t.chainSeq,
    branchLabel: t.branchLabel || undefined,
    chainTitle: t.chainTitle || undefined,
    isScheduleTemplate: isScheduleTemplate(t) || undefined,
    rsi: t.rsi?.kind,
    scheduleRepeat: !t.rsi && isScheduleTemplate(t) ? t.schedule!.repeat : undefined,
    scheduleStats: isScheduleTemplate(t) ? t.scheduleStats : undefined,
    nextScheduledFireAt: isScheduleTemplate(t) && !ended(t.status) && t.schedule?.dueAt ? at(t.schedule.dueAt) : undefined,
    activeRun:
      isScheduleTemplate(t) && t.scheduleStats?.activeRunId
        ? Object.fromEntries(
            Object.entries({
              id: t.scheduleStats.activeRunId,
              status: t.scheduleStats.activeRunStatus,
              nextCheckAt: at(t.scheduleStats.activeRunNextCheckAt),
              checkpoint: t.scheduleStats.activeRunCheckpoint,
              waitCount: t.scheduleStats.activeRunWaitCount,
              handoffPending: t.scheduleStats.activeRunHandoffPending || undefined,
            }).filter(([, v]) => v !== undefined),
          )
        : undefined,
    lastScheduleChange: t.scheduleAudit?.length ? t.scheduleAudit.at(-1) : undefined,
    scheduleTemplateId: t.scheduleTemplateId || undefined,
    runSeq: t.runSeq,
    silent: t.silent || undefined,
    delivered: t.delivered || undefined,
    deliveryQuality: t.deliveryQuality === "partial" ? "partial" : undefined,
    deliveryReviewStatus: t.deliveryReviewStatus,
    hostAcceptance: t.hostAcceptance,
    deliveryReviewReason: t.deliveryReviewReason,
    templateTitle: t.templateTitle || undefined,
    excerpt: excerpt(t.text, 120),
    result: excerpt(t.summary || t.result, 200) || undefined,
    annotatedArtifacts: t.artifactReviews?.some(r => r.notes.length) ? "有用户批注，使用前须通过 employee_task_inspect 重新查看原文及批注" : undefined,
    preview: t.preview ? { title: t.preview.title, url: t.preview.url } : undefined,
    files: t.deliverableFiles?.length ? t.deliverableFiles.map((f: FileRef) => f.name) : undefined,
    createdAt: at(t.createdAt),
    nextAt: ended(t.status) ? undefined : at(t.nextCheckAt),
    finishedAt: at(t.finishedAt),
  }).filter(([, v]) => v !== undefined));
/** Eligibility is about task ownership/state, not how long ago the task was delivered. */
const evidenceOf = (event: WorkEvent) => String(event.evidence || "").trim();
export const canChainFrom = (t: Task) =>
  t.status !== "sealed" && !t.dutyId && !t.fromDuty;
/** Sealed tasks are archived by the user by hand; nothing (model, scheduler, remote member) may revive them. */
const SEALED_MESSAGE = "任务已封存，禁止恢复、续做或重新派发";

const PLAN_SETTLED = new Set(["completed", "cancelled"]);
const VALID_PLAN_STATUSES = new Set<PlanStepStatus>(["pending", "in_progress", "completed", "failed", "blocked", "cancelled"]);
const VALID_PLAN_GATES = new Set<PlanStepGate>(["external_wait", "user_confirm"]);
const planUnresolved = (plan: Obj[] | undefined) =>
  (plan || []).flatMap((step: Obj, index: number) =>
    PLAN_SETTLED.has(step.status) ? [] : [`${index + 1}:${step.status}`],
  );
function baselineEntryContent(entry: unknown): string {
  if (typeof entry === "string") return entry.trim();
  if (entry && typeof entry === "object" && typeof (entry as Obj).content === "string") {
    return (entry as Obj).content.trim();
  }
  return "";
}
function normalizeBaselineEntry(entry: unknown): BaselinePlanEntry {
  if (typeof entry === "string") return { content: entry.trim() };
  if (entry && typeof entry === "object") {
    const obj = entry as Obj;
    const content = typeof obj.content === "string" ? obj.content.trim() : "";
    const gate = VALID_PLAN_GATES.has(obj.gate) ? (obj.gate as PlanStepGate) : undefined;
    const dependsOn = Array.isArray(obj.dependsOn)
      ? [...new Set(obj.dependsOn.filter((d: unknown): d is number => Number.isSafeInteger(d) && (d as number) >= 1))].sort((a, b) => a - b)
      : undefined;
    return {
      content,
      ...(gate ? { gate } : {}),
      ...(dependsOn?.length ? { dependsOn } : {}),
    };
  }
  return { content: "" };
}
function toBaselinePlanEntry(step: Obj): string | BaselinePlanEntry {
  const content = String(step?.content || "").trim();
  const gate = VALID_PLAN_GATES.has(step?.gate) ? (step.gate as PlanStepGate) : undefined;
  const dependsOn = Array.isArray(step?.dependsOn)
    ? [...new Set(step.dependsOn.filter((d: unknown): d is number => Number.isSafeInteger(d) && (d as number) >= 1))].sort((a, b) => a - b)
    : undefined;
  if (!gate && !dependsOn?.length) return content;
  return {
    content,
    ...(gate ? { gate } : {}),
    ...(dependsOn?.length ? { dependsOn } : {}),
  };
}
function validateAndNormalizePlan(rawPlan: unknown): PlanStep[] {
  assert(
    Array.isArray(rawPlan) && rawPlan.length >= 1 && rawPlan.length <= 50,
    "Plan needs 1–50 steps",
  );
  let size = 0;
  const normalized: PlanStep[] = [];
  for (let i = 0; i < rawPlan.length; i++) {
    const step = rawPlan[i] as Obj;
    assert(
      step &&
        typeof step === "object" &&
        !Array.isArray(step) &&
        typeof step.content === "string" &&
        step.content.trim() &&
        step.content.length <= 500 &&
        VALID_PLAN_STATUSES.has(step.status),
      "Invalid plan step",
    );
    size += step.content.length;
    let gate: PlanStepGate | undefined;
    if (step.gate !== undefined) {
      assert(
        typeof step.gate === "string" && VALID_PLAN_GATES.has(step.gate as PlanStepGate),
        `Invalid plan step gate at step ${i + 1}: must be "external_wait" or "user_confirm"`,
      );
      gate = step.gate as PlanStepGate;
    }
    let dependsOn: number[] | undefined;
    if (step.dependsOn !== undefined) {
      assert(Array.isArray(step.dependsOn), `计划第 ${i + 1} 步的 dependsOn 须为 1-based 步骤序号数组`);
      const stepNum = i + 1;
      const seenDeps = new Set<number>();
      for (const rawDep of step.dependsOn) {
        assert(
          typeof rawDep === "number" &&
            Number.isSafeInteger(rawDep) &&
            rawDep >= 1 &&
            rawDep <= rawPlan.length,
          `计划第 ${stepNum} 步的 dependsOn 包含越界序号 ${JSON.stringify(rawDep)}（有效范围 1–${rawPlan.length}）`,
        );
        assert(rawDep !== stepNum, `计划第 ${stepNum} 步的 dependsOn 不能依赖自身`);
        seenDeps.add(rawDep);
      }
      if (seenDeps.size) dependsOn = [...seenDeps].sort((a, b) => a - b);
    }
    normalized.push({
      content: step.content,
      status: step.status,
      ...(dependsOn?.length ? { dependsOn } : {}),
      ...(gate ? { gate } : {}),
    });
  }
  assert(size <= 8000, "Plan exceeds 8000 characters");

  // Acyclic DAG check via 3-color DFS (0=unvisited, 1=visiting, 2=visited).
  const color = new Uint8Array(normalized.length);
  const dfs = (idx: number) => {
    color[idx] = 1;
    for (const dep of normalized[idx].dependsOn || []) {
      const depIdx = dep - 1;
      if (color[depIdx] === 1) {
        assert(false, `计划步骤的 dependsOn 存在循环依赖（涉及第 ${idx + 1} 步与第 ${dep} 步），请修正为无环依赖。`);
      }
      if (color[depIdx] === 0) dfs(depIdx);
    }
    color[idx] = 2;
  };
  for (let i = 0; i < normalized.length; i++) {
    if (color[i] === 0) dfs(i);
  }

  // Dependency-order enforcement & credential-step shortcut guard.
  for (let i = 0; i < normalized.length; i++) {
    const step = normalized[i];
    if ((step.status === "in_progress" || step.status === "completed") && step.dependsOn?.length) {
      const unsettledDeps = step.dependsOn.filter((dep) => !PLAN_SETTLED.has(normalized[dep - 1].status));
      assert(
        !unsettledDeps.length,
        `计划第 ${i + 1} 步依赖的前置步骤 [${unsettledDeps.join(", ")}] 尚未结束（须为 completed 或 cancelled），不能提前标为 ${step.status}。`,
      );
    }
    if (
      step.status === "completed" &&
      /(验证码|访问码|otp|2fa|mfa|one[\s-]?time)/i.test(step.content) &&
      /(无法|受阻|跳过|降级|截图取证|未做现网|无法获取)/i.test(step.content)
    ) {
      assert(false, "验证码/访问码等用户凭据步骤不能标 completed；请先 task_ask_user 请求验证码并等待，用户明确放弃后再标 cancelled");
    }
  }
  return normalized;
}
function diffBaselinePlan(
  baselineRaw: ReadonlyArray<string | BaselinePlanEntry>,
  nextPlan: readonly PlanStep[],
): { missing: string[]; expanded: boolean } {
  const baseline = baselineRaw.map(normalizeBaselineEntry).filter((b) => b.content);
  const available = new Set<number>(nextPlan.map((_, idx) => idx));
  const matchedNextIdx = new Array<number>(baseline.length).fill(-1);
  const nextContents = nextPlan.map((s) => s.content.trim());

  const findMatch = (b: BaselinePlanEntry): number => {
    // Prefer exact content + matching gate
    if (b.gate) {
      for (const idx of available) {
        if (nextContents[idx] === b.content && nextPlan[idx].gate === b.gate) return idx;
      }
    }
    for (const idx of available) {
      if (nextContents[idx] === b.content) return idx;
    }
    const norm = stripCompleteActionSuffix(b.content);
    if (norm && norm !== b.content) {
      for (const idx of available) {
        if (stripCompleteActionSuffix(nextContents[idx]) === norm) return idx;
      }
    }
    return -1;
  };

  for (let i = 0; i < baseline.length; i++) {
    const hit = findMatch(baseline[i]);
    if (hit >= 0) {
      matchedNextIdx[i] = hit;
      available.delete(hit);
    }
  }

  const missing: string[] = [];
  let expanded = available.size > 0;
  for (let i = 0; i < baseline.length; i++) {
    const b = baseline[i];
    const nIdx = matchedNextIdx[i];
    if (nIdx < 0) {
      missing.push(b.content);
      continue;
    }
    const nextStep = nextPlan[nIdx];
    // Removing or changing a gate triggers outlineReview.
    if (b.gate && nextStep.gate !== b.gate) {
      missing.push(b.content);
      continue;
    }
    if (!b.gate && nextStep.gate) expanded = true;
    // Removing or downgrading any baseline dependency triggers outlineReview.
    if (b.dependsOn?.length) {
      const nextDeps = Array.isArray(nextStep.dependsOn) ? nextStep.dependsOn : [];
      const allDepsPreserved = b.dependsOn.every((depNum) => {
        const depBaseIdx = depNum - 1;
        const expectedNextIdx = depBaseIdx >= 0 && depBaseIdx < matchedNextIdx.length ? matchedNextIdx[depBaseIdx] : -1;
        if (expectedNextIdx >= 0 && nextDeps.includes(expectedNextIdx + 1)) return true;
        const depContent = depBaseIdx >= 0 && depBaseIdx < baseline.length ? baseline[depBaseIdx].content : "";
        if (!depContent) return false;
        const depNorm = stripCompleteActionSuffix(depContent);
        return nextDeps.some((nDep) => {
          const cand = nextContents[nDep - 1];
          return cand === depContent || (depNorm && stripCompleteActionSuffix(cand) === depNorm);
        });
      });
      if (!allDepsPreserved) {
        missing.push(b.content);
        continue;
      }
    }
    if ((nextStep.dependsOn?.length || 0) > (b.dependsOn?.length || 0)) {
      expanded = true;
    }
  }
  return { missing, expanded };
}
const stepDepsSettled = (plan: readonly Obj[], step: Obj | undefined): boolean => {
  if (!step) return false;
  const ownDeps = Array.isArray(step.dependsOn) ? step.dependsOn : [];
  return ownDeps.every((dep: unknown) => {
    if (typeof dep !== "number" || !Number.isSafeInteger(dep) || dep < 1 || dep > plan.length) return false;
    const target = plan[dep - 1];
    return Boolean(target && PLAN_SETTLED.has(String(target.status || "")));
  });
};
/** A long report in the transcript is not a handoff while this revision still has work.
 * Never use this hint to answer a gate, retry an uncertain external action or override a user's closeout. */
function unfinishedDraftWork(t:Task):string[] {
  if (!t.plan?.length || (t.planRevision||0)!==(t.revision||0) || t.settlePreferred ||
      t.pendingActionApproval || t.pendingGitDivergence || t.partialDelivery || t.reviewHold || t.supplementPending ||
      Object.keys(t.blockedActions||{}).length || activeBlockingGate(t)) return [];
  return t.plan.flatMap((s:PlanStep,i:number)=>(s.status==="pending"||s.status==="in_progress") && !s.gate && stepDepsSettled(t.plan!,s)
    ? [`${i+1}. ${formatUserFacingPhaseAuditStep(s.content)}`] : []);
}
/** True when a gated step is currently active/ready to consume a user `answer` or `approve` signal. */
const isGateStepReadyForUserSignal = (
  plan: readonly Obj[],
  stepNum: number,
  expectedGate: PlanStepGate,
): boolean => {
  const step = plan[stepNum - 1];
  if (!step || step.gate !== expectedGate) return false;
  if (!stepDepsSettled(plan, step)) return false;
  if (step.status === "in_progress" || step.status === "blocked") return true;
  if (step.status === "pending") {
    const hasEarlierActive = plan
      .slice(0, stepNum - 1)
      .some((p) => p && (p.status === "in_progress" || p.status === "blocked"));
    return !hasEarlierActive;
  }
  return false;
};
/**
 * Return the first unresolved plan gate (`pending` | `in_progress` | `blocked`) whose own
 * `dependsOn` prerequisites are all settled AND that has at least one non-cancelled downstream
 * step listing it in `dependsOn`. Returns `null` when no blocking gate is active.
 */
export function activeBlockingGate(task: Obj | undefined | null): ActiveBlockingGate | null {
  const plan = Array.isArray(task?.plan) ? (task!.plan as PlanStep[]) : [];
  if (!plan.length) return null;
  for (let i = 0; i < plan.length; i++) {
    const step = plan[i];
    if (!step || (step.gate !== "external_wait" && step.gate !== "user_confirm")) continue;
    if (step.status !== "pending" && step.status !== "in_progress" && step.status !== "blocked") continue;
    const ownDeps = Array.isArray(step.dependsOn) ? step.dependsOn : [];
    const ownDepsSettled = ownDeps.every((dep) => {
      const target = plan[dep - 1];
      return Boolean(target && PLAN_SETTLED.has(target.status));
    });
    if (!ownDepsSettled) continue;
    const stepNum = i + 1;
    const downstreamSteps: number[] = [];
    for (let j = 0; j < plan.length; j++) {
      if (j === i) continue;
      const other = plan[j];
      if (!other || other.status === "cancelled") continue;
      if (Array.isArray(other.dependsOn) && other.dependsOn.includes(stepNum)) {
        downstreamSteps.push(j + 1);
      }
    }
    if (downstreamSteps.length > 0) {
      return {
        step: stepNum,
        gate: step.gate,
        content: String(step.content || "").trim(),
        status: step.status,
        downstreamSteps,
      };
    }
  }
  return null;
}
function reviewWaiting(missing: string[], hasDraft: boolean, repeated = false, quiet = false) {
  const reason = repeated ? "重复提交没有带来新的可核查内容，已暂停自动重试。" : "交付复核未通过，已暂停自动重试。";
  const items = missing.map((text, index) => (index + 1) + ". " + text.trim().replace(/\r?\n/g, "\n   "));
  return [reason + (hasDraft ? "可在任务详情查看报告草稿。" : ""), "**待核查项**", items.join("\n"),
    quiet ? "尚未交付，无需回复。可在任务详情重新核查或补充信息。" : "尚未交付。可补充新要求。"].join("\n\n");
}

const settleAssist = (title: string): TaskAssist => ({
  kind: "choice",
  title,
  options: [
    { label: LEGACY_ACCEPT, value: "1", recommended: true },
    { label: "继续完成剩余步骤（需补充说明）", value: "2", needsDetail: true },
  ],
  allowCustom: true,
});
const unfinishedSteps = (plan: Obj[] | undefined) => (plan || []).flatMap((step, index) =>
  step.status === "completed" ? [] : [{ index: index + 1, content: step.content }]);
const unfinishedText = (steps: { index: number; content: string }[]) =>
  steps.length ? `未完成步骤：\n${steps.map((step) => `${step.index}. ${formatUserFacingPhaseAuditStep(step.content)}`).join("\n")}\n` : "";
const partialKey = (t: Task, steps: { index: number; content: string }[]) => JSON.stringify({ revision: t.revision || 0, steps });
// Keep stored approvals readable; display order and indexes are not part of the approved scope.
const matchesApprovedPartial = (t: Task, steps: { content: string }[], allowSubset = false) => {
  if (typeof t.approvedPartial !== "string") return false;
  try {
    const approved = JSON.parse(t.approvedPartial);
    if (approved.revision !== (t.revision || 0) || !steps.length) return false;
    const remaining = approved.steps.map((item: { content: string }) => item.content.trim());
    for (const step of steps) {
      const index = remaining.indexOf(step.content.trim());
      if (index < 0) return false;
      remaining.splice(index, 1);
    }
    return allowSubset || !remaining.length;
  } catch {
    return false;
  }
};
const resolvePartialDeliverySteps = (t: Task, rawWaiveSteps: unknown): string[] => {
  if (Array.isArray(rawWaiveSteps)) {
    const explicit = [...new Set(
      rawWaiveSteps
        .map((v) => (typeof v === "string" ? v.trim() : ""))
        .filter((v) => v && v.length <= 500),
    )].slice(0, 50);
    if (explicit.length) return explicit;
  }
  const unfinished = unfinishedSteps(t.plan).map((step) => step.content.trim()).filter(Boolean);
  if (unfinished.length) return [...new Set(unfinished)];
  const lastUnmet = Array.isArray(t.lastUnmet)
    ? t.lastUnmet.map((step: Obj) => (typeof step?.content === "string" ? step.content.trim() : "")).filter(Boolean)
    : [];
  if (lastUnmet.length) return [...new Set(lastUnmet)];
  const refs = Array.isArray(t.outlineReferences)
    ? t.outlineReferences.map((step: unknown) => (typeof step === "string" ? step.trim() : "")).filter(Boolean)
    : [];
  if (refs.length) return [...new Set(refs)];
  return [];
};
const matchPartialDeliveryOption = (assist: TaskAssist | undefined, answerText: string): TaskAssistOption | undefined => {
  if (!assist?.options?.length || assist.multiSelect) return undefined;
  const trimmed = answerText.trim();
  if (!trimmed) return undefined;
  const matched = assist.options.filter((opt) => {
    const value = typeof opt?.value === "string" ? opt.value.trim() : "";
    const label = typeof opt?.label === "string" ? opt.label.trim() : "";
    return (!!value && trimmed === value) || (!!label && trimmed === label);
  });
  if (matched.length !== 1) return undefined;
  const opt = matched[0]!;
  if (opt.partialDelivery !== true || opt.needsDetail === true || !opt.waiveSteps?.length) return undefined;
  return opt;
};
const BLOCKED_ACTIONS_MAX = 32;
const GIT_SNAPSHOTS_MAX = 16;
const ACK_DIVERGENCES_MAX = 32;
const GIT_OUTLINE_STEP_RE = /(?:基线|分支|worktree|branch|git|合并|合入|推送|push|主干|发版|baseline|merge|rebase|cherry-pick)/i;
const MEMORY_ACTIONS = new Set([
  "memory_search",
  "memory_propose",
  "memory_resolve",
  "memory_pin",
  "memory_forget",
  "remember",
  "forget",
]);
const VALID_MEMORY_ORIGINS = new Set<MemoryOrigin>(["ui", "model_chat", "model_task", "extract"]);
const TRANSPORT_FAILURE_RE = /\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|ERR_SOCKS|ERR_CONNECTION_\w+|HTTP\s*(?:429|502|503|504|520|522|524)|ProviderError|Response exceeds byte limit|stream idle|turn_aborted|signal:\s*killed|OOMKilled)\b/i;

function clearActionApprovalState(t: Task) {
  delete t.blockedActions;
  delete t.pendingActionApproval;
  delete t.approvedActions;
  delete t.pendingGitDivergence;
  delete t.acknowledgedGitDivergences;
}

function unapprovedGitSteps(gitAudit: GitAuditEvidence | undefined): Array<{ index: number; content: string }> {
  if (!gitAudit?.unapprovedHighRisk.length) return [];
  return gitAudit.unapprovedHighRisk.map((op, i) => ({
    index: i + 1,
    content: `[未审批高危 Git 操作 · ${op.kind}] ${op.summary}${op.dir ? `（目录：${op.dir}）` : ""} — ${clip(op.segment, 140)}`,
  }));
}

function findGitOutlineContradictions(
  review: readonly Obj[] | undefined,
  gitAudit: GitAuditEvidence | undefined,
): Array<{ requirement: string; conflict: string }> {
  if (!review?.length || !gitAudit?.unapprovedHighRisk.length) return [];
  const summary = gitAudit.unapprovedHighRisk.map((op) => `${op.kind}: ${op.summary}`).join("；");
  const out: Array<{ requirement: string; conflict: string }> = [];
  for (const item of review) {
    if (item?.status !== "met" || typeof item.requirement !== "string") continue;
    if (GIT_OUTLINE_STEP_RE.test(item.requirement)) {
      out.push({ requirement: item.requirement.trim(), conflict: summary });
    }
  }
  return out;
}

const outlineSteps = (t: Task, unfinished = unfinishedSteps(t.plan)) =>
  [...new Set<string>([...(t.outlineReferences || []), ...unfinished.map((step) => step.content.trim())])];
/** Tools that only manage plan/memory/completion rather than producing new execution evidence. */
const PLAN_META_TOOLS = new Set(["task_progress", "task_complete", "memory_propose", "memory_search", "memory_manage"]);
/** Control/meta tools that do not check external state for external_wait gates. */
const GATE_NON_CHECK_TOOLS = new Set([
  "task_progress",
  "task_complete",
  "task_wait",
  "task_ask_user",
  "task_request_approval",
  "task_reschedule",
  "task_brief",
  "phase_context",
  "memory_propose",
  "memory_search",
  "memory_manage",
  "context_budget",
  "acp_status",
  "compress",
  "decompress",
  "recall",
  "search_context",
]);
const assistantSeqMapForRows = (rows: readonly Readonly<Message>[]) => {
  const byCallId = new Map<string, number>();
  for (const row of rows) {
    if (row.role === "assistant" && Array.isArray(row.calls) && typeof row.seq === "number") {
      for (const c of row.calls) {
        if (c?.id) byCallId.set(c.id, row.seq);
      }
    }
  }
  return byCallId;
};
const latestSubstantiveToolSeq = (rows: readonly Readonly<Message>[], strict: boolean) => {
  let max = 0;
  for (const row of rows) {
    if ((strict ? isNewWork(row) : row.role === "tool" && row.name && !PLAN_META_TOOLS.has(row.name)) && (row.seq || 0) > max) {
      max = row.seq || 0;
    }
  }
  return max;
};
/** Latest turn seq of a successful non-meta external-check tool call (same-batch calls resolve to their assistant seq so arming in the same turn never self-certifies). */
const latestExternalCheckToolSeq = (rows: readonly Readonly<Message>[], strict: boolean) => {
  const byCallId = assistantSeqMapForRows(rows);
  let max = 0;
  for (const row of rows) {
    if (strict ? !isNewWork(row) : row.role !== "tool" || row.error || !row.name || GATE_NON_CHECK_TOOLS.has(row.name)) continue;
    const eff = row.phaseWork?.phase.seq ?? (row.callId ? byCallId.get(row.callId) : undefined) ?? (row.seq || 0);
    if (eff > max) max = eff;
  }
  return max;
};
/** Latest turn seq of a successful substantive tool call excluding the anomalous phase's own call/batch. */
const latestSubstantiveToolSeqAfterPhase = (
  rows: readonly Readonly<Message>[],
  phase: { seq: number; callId?: string },
  strict: boolean,
) => {
  const byCallId = assistantSeqMapForRows(rows);
  let max = 0;
  for (const row of rows) {
    if (strict ? !isNewWork(row) : row.role !== "tool" || row.error || !row.name || PLAN_META_TOOLS.has(row.name)) continue;
    if (phase.callId && (row.phaseWork?.phase.callId || row.callId) === phase.callId) continue;
    const eff = row.phaseWork?.phase.seq ?? (row.callId ? byCallId.get(row.callId) : undefined) ?? (row.seq || 0);
    if (eff > max) max = eff;
  }
  return max;
};
function findPhaseAuditContradictions(
  review: readonly Obj[] | undefined,
  phaseAudit: TaskPhaseAudit | undefined,
  sessionRows: readonly Readonly<Message>[],
  strict: boolean,
): Array<{ phaseSession: string; requirement: string; reason: string }> {
  if (!review?.length || !phaseAudit?.anomalies.length) return [];
  const byDescriptor = new Map(phaseAudit.anomalies.map((a) => [a.descriptor.trim(), a]));
  const out: Array<{ phaseSession: string; requirement: string; reason: string }> = [];
  for (const item of review) {
    if (item?.status !== "met" || typeof item.requirement !== "string") continue;
    const req = item.requirement.trim();
    const anomaly = byDescriptor.get(req);
    if (!anomaly) continue;
    if (latestSubstantiveToolSeqAfterPhase(sessionRows, anomaly, strict) <= anomaly.seq) {
      out.push({
        phaseSession: anomaly.phaseSession,
        requirement: req,
        reason: `阶段 ${anomaly.phaseSession}（${anomaly.role}，status=${anomaly.status}${anomaly.checkpointed ? ", checkpointed" : ""}${anomaly.verificationStatus ? `, ${anomaly.verificationStatus}` : ""}）在 seq=${anomaly.seq} 之后未执行任何新的实质性验证或续做工具调用`,
      });
    }
  }
  return out;
}
// Bind a notification to a durable event, independent of wording, transport
// retries or the wall clock of the sender. Recurring children have their own id.
// Scoped editing material, never old proof or approval.
function stepRevisionFamily(employee:string,task:Task,session:string,step:number,label:string,generation?:string){
  return revisionKey(["step-output-family",employee,task.id,deliveryOwnerBinding(task.owner?.token),task.group?.groupId,session,generation,task.runSeq,task.cycleBoundarySeq,step,label]);
}
function sameStepFamily(employee:string,task:Task,session:string,step:number,label:string,generation:string|undefined,item:Obj){
  return item.session===session&&item.step===step&&item.explicitLabel===true&&item.label===label&&item.generation===generation&&
    item.runSeq===task.runSeq&&item.cycleBoundarySeq===task.cycleBoundarySeq&&(!item.revisionFamily||item.revisionFamily===stepRevisionFamily(employee,task,session,step,label,generation));
}
function stageRevisionCandidate(employee:string,task:Task,session:string,step:number,label:string,generation?:string):Obj|undefined{
  return (task.stepOutputs||[]).findLast((item:Obj)=>sameStepFamily(employee,task,session,step,label,generation,item));
}
function stageRevisionBase(employee:string,task:Task,item:Obj|undefined,generation?:string){
  return item?revisionKey(["step-output",stepRevisionFamily(employee,task,item.session,item.step,item.label,generation),item.ref,item.at,item.fingerprint,item.text,
    (item.files||[]).map((f:FileRef)=>[f.name,f.size,fileRefKey(f)]),item.fileDigests,item.preview?.id,item.previewManifest]):undefined;
}
export {taskNoticeId} from "./task-notice-id";
/** Only read the accepted task snapshot. Never summarize a draft or a tool log. */
function deliveryReviewSuffix(status?: DeliveryReviewStatus) {
  const label=deliveryReviewLabel(status);
  return !label ? "" : (status==="skipped_by_setting" ? "·" : " · ")+label;
}
export function deliveryNotice(task: Partial<Task>) {
  const { partial, caveats } = deliveryAnswer(task);
  const answer = deliveryChatAnswer(task);
  const heading = (partial ? "部分交付" : "已交付") + deliveryReviewSuffix(task.deliveryReviewStatus);
  const report = String(task.deliverable || "").trim();
  const evidence = String(task.completion || task.result || "").trim();
  const source = report || evidence;
  const missing = caveats.filter(item => !answer.includes(item));
  const limits = missing.length > 1 ? missing.map(item => "- " + item).join("\n") : missing[0];
  const artifact = task.preview?.title || task.deliverableFiles?.map((file: FileRef) => file.name).join("、");
  const fallback = artifact || (source ? EMPTY_DELIVERY_RECEIPT : "没有可单独引用的结论。");
  const questions = report && report !== answer ? deliveryQuestions(report) : [];
  const notice = questions.some(q => !answer.includes(q.title)) ? questionNotice(questions) : "";
  const body = [answer || fallback, limits, notice].filter(Boolean).join("\n\n");
  const inlineReport: Message["inlineReport"] = report
    ? report === answer ? "shown" : "report"
    : evidence && evidence !== answer && (!answer || evidence.length > 400 || /!\[|\n[|#]|^\|/.test(evidence)) ? "evidence" : undefined;
  return { heading, body, partial, inlineReport, text: body + "\n\n**" + heading + "**" };
}

/** The task session retains the complete report, with its accepted answer first. */
function deliveryConclusion(task: Task) {
  const { answer, partial, caveats, summary } = deliveryAnswer(task);
  const report = task.deliverable?.trim() || "";
  const lead = answer || (!isDeliveryStatusOnly(summary) && summary) || "";
  const main = report || (!lead ? task.result : "");
  const parts = [main === lead || main?.startsWith(lead + "\n") ? "" : lead, main];
  const skipped = ["skipped_by_setting","program_validated","skipped_low_risk","host_checked","host_partial"].includes(task.deliveryReviewStatus||"");
  if (skipped && !partial) parts.push("**已交付"+deliveryReviewSuffix(task.deliveryReviewStatus)+"**");
  if (partial) parts.push([skipped ? "**部分交付"+deliveryReviewSuffix(task.deliveryReviewStatus)+"**" : "**部分交付**", ...caveats.filter(item => !parts.some(part => part?.includes(item))).map(item => "- " + item)].join("\n"));
  return parts.filter(Boolean).join("\n\n") || "已完成，详情见任务。";
}

const rsiBlockedQuestion = (gaps: string[]) =>
  "复查后仍未完成验收。"+gaps.join("；")+"。请补充新的条件或调整目标后继续。";
const rsiSkipHint = "如需保留这些限制并部分交付，请回复“跳过补验”。";
const skipRecheck = /^(?:跳过(?:补验)?|(?:跑不通|无法完成)就(?:直接)?跳过)[。！!]?$/u;

function deliveryCaveats(task: Task, raw: unknown) {
  const limits = rsiCloseoutLimits(task);
  const supplied = validateCaveatsArg(raw);
  if (!limits || !supplied.ok) return supplied;
  // Bind the same disclosures to the host audit, frozen version and final reply.
  return validateCaveatsArg([...new Set([...limits, ...(supplied.caveats || [])])]);
}

function validateCaveatsArg(raw: unknown): { ok: boolean; caveats?: string[]; error?: string } {
  if (raw === undefined) return { ok: true };
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 12) {
    return { ok: false, error: "caveats 须为 1–12 条非空字符串数组（每条 1–240 字）。" };
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim() || [...item.trim()].length > 240) {
      return { ok: false, error: "caveats 每条须为 1–240 字的非空字符串。" };
    }
    if (!out.includes(item.trim())) out.push(item.trim());
  }
  return { ok: true, caveats: out };
}
/** Strip trailing task_complete action wording so removing the forbidden tool name from a step never triggers a false outlineReview. */
const stripCompleteActionSuffix = (step: string) =>
  step.trim().replace(/[，,、；;\s]*(?:并|然后|最后)?(?:单独)?(?:调用|使用)?\s*task_complete(?:\s*交付)?\s*$/i, "").trim();
type OutlineDraft = {
  reportSource?:CompletionReportSource;
  token: string; scope: string; evidence: string; summary?: string; deliverableRef?: number | number[];
  files?: PublicationFile[]; preview?: CollectedPreview; caveats?: string[];
  review: Obj[]; missing: string[]; revision?:unknown; coverage?:HostCoverageLink[];
};

// Use the same validation before a paid review and at commit, using the current scope each time.
function resolveOutlineReview(raw: unknown, draft: OutlineDraft | undefined, references: string[]): {
  review?: Obj[]; outlineError?: string; unchecked: string[];
} {
  if (raw === undefined && !draft) return { unchecked: references };
  const invalid = (outlineError: string) => ({ outlineError, unchecked: [] });
  if (!Array.isArray(raw) || !raw.length || raw.length + (draft?.review.length || 0) > 100)
    return invalid("outlineReview 须逐项填写要求原文（或 changedStep 序号）、状态和依据（1–100项）。");
  const stepRefs = draft?.missing ?? references;
  const review = [...(draft?.review || [])];
  for (const [idx, item] of raw.entries()) {
    if (!item || typeof item !== "object") return invalid(`outlineReview 第 ${idx + 1} 项格式无效；须逐项填写要求原文（或 changedStep 序号）、状态和依据（1–100项）。`);
    if (item.changedStep === undefined) {
      review.push(item);
      continue;
    }
    const { changedStep, ...fields } = item;
    if (fields.requirement !== undefined) return invalid(`outlineReview 第 ${idx + 1} 项同时填了 changedStep 和 requirement：changedStep 不能和 requirement 同时填写，直接保留 changedStep 序号并省略 requirement 即可。`);
    if (!Number.isSafeInteger(changedStep) || changedStep < 1 || changedStep > stepRefs.length)
      return invalid(stepRefs.length ? `outlineReview 第 ${idx + 1} 项的 changedStep=${JSON.stringify(changedStep)} 越界：changedStep 须为本次 changedSteps 中从 1 开始的有效序号（当前范围 1–${stepRefs.length}），不能和 requirement 同时填写。`
        : `outlineReview 第 ${idx + 1} 项使用了 changedStep=${JSON.stringify(changedStep)}，但当前无待复核 changedSteps（有效序号范围为空）；请改填 requirement 原文或省略 outlineReview。`);
    review.push({ ...fields, requirement: stepRefs[changedStep - 1] });
  }
  let size = 0;
  const checked = new Set<string>();
  for (const [idx, item] of review.entries()) {
    if (typeof item.requirement !== "string" || !item.requirement.trim() || item.requirement.length > 500)
      return invalid(`outlineReview 第 ${idx + 1} 项缺少 requirement 或 changedStep（两者须二选一填写，requirement 1–500 字，不可都省略也不可同填）。`);
    if (!["met", "not_applicable", "unmet"].includes(item.status))
      return invalid(`outlineReview 第 ${idx + 1} 项的 status 无效（须为 met / not_applicable / unmet）。`);
    if (typeof item.evidence !== "string" || !item.evidence.trim() || item.evidence.length > 2000)
      return invalid(`outlineReview 第 ${idx + 1} 项的 evidence 须为 1–2000 字非空字符串。`);
    size += item.requirement.length + item.evidence.length;
    checked.add(item.requirement.trim());
  }
  if (size > 32000) return invalid("outlineReview exceeds 32000 characters");
  if (draft && review.slice(draft.review.length).some(item => !draft.missing.includes(item.requirement.trim())))
    return invalid("复核补交仅允许填写上次返回的 changedSteps；如需修改已列项，请完整提交。");
  return { review, unchecked: references.filter(ref => !checked.has(ref)) };
}

function unmetRequirements(task: Task, review: Obj[] | undefined, rows: readonly Readonly<Message>[], strict: boolean) {
  if (!review?.length) return [];
  const guard = task.lastUnmetGuard;
  const prior = Array.isArray(task.lastUnmet) && task.lastUnmet.length && guard &&
    guard.revision === (task.revision || 0) && latestSubstantiveToolSeq(rows, strict) <= (guard.toolSeq || 0)
    ? new Set(task.lastUnmet.map((step: Obj) => typeof step?.content === "string" ? step.content.trim() : ""))
    : undefined;
  return review.flatMap((item, i) => item.status === "unmet" ||
    (item.status === "not_applicable" && prior?.has(item.requirement.trim()))
    ? [{ index: i + 1, content: item.requirement }] : []);
}

/** Model-authored reply text in a task session that complete() may cite as the deliverable body. */
/** Intermediate plan steps whose wording clearly declares a standalone report/test-case/step artifact. */
const STEP_ARTIFACT_HINT = /(?:产出|输出|撰写|编写|提交|交付|生成|导出).{0,20}(?:调研报告|分析报告|测试报告|验收报告|设计报告|报告|测试用例|用例设计|设计文档|方案文档|步骤产物|阶段产物)|(?:本步骤产物|步骤产物|阶段产物)/;
const authored = (m: Message | undefined) => !!m && m.role === "assistant" && !!m.model && !m.error && !!String(m.text || "").trim() && !simulatedCall(m);
const DELIVERY_CLOSEOUT_TOOLS = new Set(["task_progress", "task_complete", "memory_propose", "memory_manage"]);
const isDeliveryCloseoutCall = (call: Call | undefined) => {
  if (!call?.name) return false;
  if (DELIVERY_CLOSEOUT_TOOLS.has(call.name)) return true;
  if (call.name === "employee") {
    const act = String(call.arguments?.action || "");
    return !act || ["progress", "complete", "memory_propose", "remember"].includes(act);
  }
  return false;
};
/** Assistant narration turns that invoke non-delivery execution tools are mid-task status notes, not final deliverables. */
const isAutoDeliverableCandidate = (m: Message) =>
  !m.calls?.length || m.calls.every((call) => isDeliveryCloseoutCall(call));
const preview = (m: Message) => {
  const text = String(m.text).trim().replace(/\s+/g, " ");
  const chars = [...text];
  return `#${m.seq}（${chars.length}字）${chars.slice(0, 60).join("")}${chars.length > 60 ? "…" : ""}`;
};
/** Tool receipts may carry textRef pointing at the assistant reply that made the call. */
const toolTextRef = (m: Message | undefined): number | undefined => {
  if (!m || m.role !== "tool") return;
  try {
    const parsed = JSON.parse(String(m.text || ""));
    const n = Number(parsed?.textRef);
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  } catch {
    return;
  }
};
/** Bodies written since the previous delivery or recurring cycle boundary; earlier cycles are never re-sent implicitly. */
const candidateList = (messages: readonly Message[], since = 0, sinceSeq = 0) => {
  const candidates = messages.filter(
    (m) =>
      authored(m) &&
      !(sinceSeq && typeof m.seq === "number" && m.seq <= sinceSeq) &&
      !(since && typeof m.at === "number" && m.at <= since),
  );
  return { candidates, list: candidates.slice(-8).map(preview).join("；") || "无" };
};
const deliveryWindow = (t: Task) => ({
  since: Math.max(t.deliveries?.at(-1)?.finishedAt || 0, t.cycleBoundaryAt || 0),
  sinceSeq: t.cycleBoundarySeq || 0,
});
/** A reply this long is a delivery body rather than a note; also the threshold for auto-pick and stale-citation upgrade. */
const BODY_CHARS = 300;
const bodyLength = (m: Message) => [...String(m.text || "").trim()].length;
/** Prefer the newest substantial authored body when the model omits deliverableRefs. */
const latestBody = (candidates: Message[], minChars = BODY_CHARS) =>
  [...candidates].reverse().find((m) => bodyLength(m) >= minChars);
export function resolveStepOutputBody(messages: readonly Message[], output: { text?: unknown; ref?: unknown }): string {
  if (typeof output.text === "string" && output.text.trim()) return output.text.trim();
  const rawRef = output.ref;
  if (typeof rawRef === "number" && Number.isSafeInteger(rawRef) && rawRef > 0) {
    const bySeq = new Map(messages.map((m) => [m.seq, m]));
    let body = bySeq.get(rawRef);
    if (body?.role === "tool") {
      const via = toolTextRef(body);
      body = via ? bySeq.get(via) : undefined;
    }
    return authored(body) ? String(body!.text).trim() : "";
  }
  return "";
}
export function resolveCompletionBodies(messages: readonly Message[], task: Task, deliverableRefs: unknown, exactRefs = true): string[] {
  const { since, sinceSeq } = deliveryWindow(task);
  const stepOutputs = (task.stepOutputs || []).filter((output: Obj) => output.session === task.workSession);
  const excludeAuto = stepOutputs.map((output: Obj) => output.ref);
  const cited = resolveDeliverable(messages, deliverableRefs, {
    since, sinceSeq, exactRefs, confirmEmpty: task.deliverableNeeded?.emptyGuard, excludeAuto, stepOutputs,
  });
  return cited.error ? [] : cited.texts;
}
/** Resolve complete.deliverableRef: undefined = auto-pick, [] = no separate body, else cited messages in order.
 *  Tool-result seqs with textRef are remapped to that assistant body (models often confuse receipt # with textRef).
 *  [] while a body was written in the current delivery window is refused once (emptyGuard = that body's seq);
 *  repeating [] after that refusal (confirmEmpty = the same seq) is a deliberate no-body delivery. */
export const resolveDeliverable = (messages: readonly Message[], ref: unknown, opts: { report?:{source:CompletionReportSource;task:Task;generation?:string}; since?: number; sinceSeq?: number; exactRefs?: boolean; confirmEmpty?: number; excludeAuto?: number[]; stepOutputs?: { ref: number; text?: string }[] } = {}): { declared: boolean; refs: number[]; texts: string[]; error?: string; later: Message[]; remapped?: string[]; auto?: boolean; upgraded?: boolean; emptyGuard?: number } => {
  if(opts.report){
    const {source,task,generation}=opts.report;
    const text=resolveCompletionReport(messages,task,source,generation);
    if(text===undefined || (ref!==undefined && !(Array.isArray(ref)&&ref.length===1&&ref[0]===source.seq)))
      return {declared:true,refs:[],texts:[],later:[],error:"本次调用的完整正文与已保存的版本不一致；不会替换为其他消息。"};
    return {declared:true,refs:[source.seq],texts:[text],later:[]};
  }
  const { candidates, list } = candidateList(messages, opts.since, opts.sinceSeq);
  // An already published step output is not a final body, even if the model writes it again under a new seq.
  // Intermediate tool-calling narration turns (invoking non-delivery tools) are also excluded from automatic picking.
  const publishedTexts = new Set((opts.stepOutputs || []).map((output) => output.text?.trim()).filter(Boolean));
  const finalCandidates = candidates.filter(
    (message) =>
      isAutoDeliverableCandidate(message) &&
      !opts.excludeAuto?.includes(message.seq!) &&
      !publishedTexts.has(message.text!.trim()),
  );
  const preferredRef = finalCandidates.at(-1)?.seq ?? candidates.at(-1)?.seq ?? "…";
  const retry = `请用合法正文编号立即再调 task_complete（例如 deliverableRefs:[${preferredRef}]）；不要改用 task_progress 重贴同一交付。本任务可引用：${list}`;
  // Omitted refs: auto-pick the latest substantial final body (>= BODY_CHARS), or [] when there is none (pure evidence delivery).
  if (ref === undefined || ref === null || ref === "") {
    const latest = latestBody(finalCandidates, BODY_CHARS);
    // A retry may omit the citation. Keep the last explicit report until the worker
    // publishes another body, the user changes scope, or the delivery window ends.
    if (opts.exactRefs) {
      const boundary = Math.max(latest?.seq || 0, opts.sinceSeq || 0, ...(opts.excludeAuto || []));
      for (let i = messages.length - 1; i >= 0; i--) {
        const row = messages[i];
        if ((row.seq || 0) <= boundary || row.taskInput || (opts.since && (row.at || 0) <= opts.since)) break;
        if (row.role !== "assistant" || row.error) continue;
        const refs = row.calls?.find(c => c.name === "task_complete")?.arguments?.deliverableRefs;
        if (!Array.isArray(refs)) continue;
        if (refs.length) {
          const prior = resolveDeliverable(messages, refs, opts);
          if (!prior.error) return { ...prior, declared: false, auto: true };
        }
        break;
      }
    }
    if (!latest) return { declared: false, refs: [], texts: [], later: [], auto: true };
    return { declared: false, refs: [latest.seq!], texts: [String(latest.text).trim()], later: [], auto: true };
  }
  const raw = Array.isArray(ref) ? ref : [ref];
  const requested: number[] = [];
  for (const item of raw) {
    const n = typeof item === "number" ? item : Number(String(item).trim().replace(/^#/, ""));
    if (!Number.isSafeInteger(n) || n <= 0) return { declared: true, refs: [], texts: [], later: [], error: `deliverableRefs 只能是消息编号，如 [21]；收到 ${JSON.stringify(item)}。${retry}` };
    if (!requested.includes(n)) requested.push(n);
  }
  // Explicit [] means no separate body — never auto-picked or upgraded, but a body written in this window must not vanish silently.
  if (!requested.length) {
    const body = latestBody(finalCandidates, BODY_CHARS);
    if (!body || opts.confirmEmpty === body.seq) return { declared: true, refs: [], texts: [], later: [] };
    return {
      declared: true, refs: [], texts: [], later: [], emptyGuard: body.seq,
      error: `deliverableRefs=[] 表示没有单独正文，但本次交付期内已写出正文 #${body.seq}（${bodyLength(body)}字），按 [] 交付时用户只会收到 summary。若它就是交付物，立即再调 task_complete 传 deliverableRefs:[${body.seq}]（或省略该字段），不要重写或重贴正文；仅当确实没有单独正文（交付内容全在 evidence）时，再次传 [] 确认。本任务可引用：${list}`,
    };
  }
  const bySeq = new Map(messages.map((m) => [m.seq, m]));
  const published = new Set<number>(), stepTexts = new Map<number, string[]>();
  for (const output of opts.stepOutputs || []) {
    published.add(output.ref);
    const text = String(output.text || "").trim();
    if (text) stepTexts.set(output.ref, [...new Set([...(stepTexts.get(output.ref) || []), text])]);
  }
  const textFor = (n: number) => {
    const row = bySeq.get(n);
    if (opts.exactRefs && (!row || n <= (opts.sinceSeq || 0) || (opts.since && (row.at || 0) <= opts.since))) return "";
    return stepTexts.get(n)?.join("\n\n") || (!published.has(n) && authored(row) ? String(row!.text).trim() : "");
  };
  const refs: number[] = [];
  const remapped: string[] = [];
  const bad: number[] = [];
  for (const n of requested) {
    if (textFor(n)) {
      if (!refs.includes(n)) refs.push(n);
      continue;
    }
    const via = toolTextRef(bySeq.get(n));
    if (via && textFor(via)) {
      if (!refs.includes(via)) refs.push(via);
      remapped.push(`#${n}→#${via}`);
      continue;
    }
    bad.push(n);
  }
  if (bad.length) {
    const hints = bad.map((n) => {
      const via = toolTextRef(bySeq.get(n));
      return via ? `#${n} 是工具回执，其 textRef=${via} 才是正文编号` : `#${n} 不是正文（工具结果/调度器/空回复不能引用）`;
    });
    return { declared: true, refs: requested, texts: [], later: [], remapped, error: `deliverableRefs ${hints.join("；")}。${retry}` };
  }
  const last = Math.max(0, ...refs);
  const later = finalCandidates.filter((m) => m.seq! > last && bodyLength(m) >= BODY_CHARS);
  // Citing an older body while a longer newer one exists usually means the model just rewrote it; use the newest.
  if (later.length && !opts.exactRefs) {
    const newest = later[later.length - 1]!;
    return { declared: true, refs: [newest.seq!], texts: [String(newest.text).trim()], later: [], upgraded: true, remapped: remapped.length ? remapped : undefined };
  }
  return { declared: true, refs, texts: refs.map(textFor), later, remapped: remapped.length ? remapped : undefined };
};
const wantsSettle = (t: Task) =>
  !!(t.settlePreferred || (typeof t.recovery?.reason === "string" && t.recovery.reason.includes("未验证交付")));
const hhmm = (s: any) =>
  typeof s === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
export const profile = (s: string = "lightweight") =>
  (
    ({
      轻量化: "lightweight",
      编码: "coding",
      电脑: "computer",
      剑来: "computer",
    }) as Obj
  )[s] ||
  s ||
  "lightweight";
export const TASK_WAIT_BACKOFF_MINUTES = [1, 3, 4, 10, 15, 30, 60] as const;
export function nextTaskWaitMinutes(streak = 0): number {
  const index = Math.max(0, Math.min(Math.trunc(Number(streak) || 0), TASK_WAIT_BACKOFF_MINUTES.length - 1));
  return TASK_WAIT_BACKOFF_MINUTES[index];
}
export function requestedTime(a: Obj, now = Date.now()) {
  if (a.nextAt !== undefined) {
    assert(
      typeof a.nextAt === "string" &&
        /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(a.nextAt),
      "时间必须是北京时间 YYYY-MM-DD HH:MM",
    );
    const [year, month, day, hour, minute] = a.nextAt
      .match(/\d+/g)!
      .map(Number);
    const at = beijingTimestamp(year, month - 1, day, hour, minute);
    assert(beijingDateTime(at) === a.nextAt, "时间必须是有效的北京时间 YYYY-MM-DD HH:MM");
    // Minute-granular times just passed (model wrote "now" or the call took a while) mean "as soon as possible".
    if (at <= now && now - at <= 10 * 60000) return now + 1000;
    assert(at > now, `时间必须是未来的北京时间（当前 ${beijingDateTime(now)}）；要立即执行就省略时间参数`);
    return at;
  }
  if (a.nextCheckInMinutes !== undefined) {
    assert(
      Number.isInteger(a.nextCheckInMinutes) &&
        a.nextCheckInMinutes >= 1 &&
        a.nextCheckInMinutes <= 10080,
      "延后分钟数必须是 1–10080 的整数",
    );
    return now + a.nextCheckInMinutes * 60000;
  }
  return 0;
}
import {
  retention,
  recallMemory,
  migrateMemories,
  proposeMemory,
  resolveMemory,
  pinMemory,
  searchMemories,
  recallMemories,
  formatMemoriesForPrompt,
  extractMemoryCandidates,
  pruneMemories,
  applyFeedback,
  computeMemoryRulesFingerprint,
  taintMemoriesByTask,
  corroborateRecalledMemories,
  memoryRecallMode,
  isUserVerifiedMemory,
  penalizeRecalledMemories,
  ACTIVE_MEMORY_CAP,
  type MemoryRecord,
  type MemoryScene,
  type MemoryKind,
  type MemoryOrigin,
  type MemoryTaintReason,
  type ProposeInput,
  type ResolveInput,
} from "./memory";

/** Use the same task intent for the prompt and the audit trail. A wakeup's host
 * instructions, old plans, model checkpoints and tool output are not user intent. */
export function taskMemories(memories: MemoryRecord[], task: Task, scene: string, fallbackCwd?: string, now = Date.now()) {
  if (task.group && !task.group.byOwner) return [];
  const computer = scene === "computer" || scene === "ui_polish";
  const query = [task.text, task.lastSupplement, computer && task.handoff].filter(Boolean).join("\n");
  // The lightweight coordinator also owns the coding phase. Use its write-time scene.
  return recallMemories(memories, query, {
    scene: computer ? "computer" : "coding", scope: task.cwd || fallbackCwd || "global", now,
  });
}

// Keep pending writes out of recall, the memory auditor and task list responses.
// A new cycle or change in requirements invalidates the entire batch.
type PendingMemory = { id: string; input: ProposeInput; priorClaim?: string };
const memoryScope = (t: Task) => JSON.stringify([t.id, t.revision || 0, t.runSeq, t.cycleBoundarySeq || 0]);
async function pendingMemories(store: Store, t: Task): Promise<PendingMemory[]> {
  if (!t.workSession) return [];
  const batch = await store.object<{ scope: string; entries: PendingMemory[] }>(REVIEW_MEMORY_KIND, t.workSession);
  return batch?.scope === memoryScope(t) ? batch.entries : [];
}
export {
  retention,
  recallMemory,
  migrateMemories,
  proposeMemory,
  resolveMemory,
  pinMemory,
  searchMemories,
  recallMemories,
  formatMemoriesForPrompt,
  extractMemoryCandidates,
  pruneMemories,
  applyFeedback,
  ACTIVE_MEMORY_CAP,
  type MemoryRecord,
  type MemoryScene,
  type MemoryKind,
};
export { forgetMemory, exportMemoriesMarkdown, gateMemoryClaim } from "./memory";

export function nextFixed(times: string[], after: number) {
  const p = beijingParts(after),
    values: number[] = [];
  for (let days = 0; days < 3; days++)
    for (const value of times) {
      const [hour, minute] = value.split(":").map(Number),
        at = beijingTimestamp(p.year, p.month, p.day + days, hour, minute);
      if (at > after) values.push(at);
    }
  return Math.min(...values);
}
export function workSlot(start: string, end: string, now: number) {
  assert(hhmm(start) && hhmm(end), "Work hours require HH:MM");
  const p = beijingParts(now),
    hm = beijingDateTime(now).slice(-5);
  if (
    start === end ||
    (start < end ? hm >= start && hm < end : hm >= start || hm < end)
  )
    return now;
  const [hour, minute] = start.split(":").map(Number);
  let next = beijingTimestamp(p.year, p.month, p.day, hour, minute);
  if (next <= now)
    next = beijingTimestamp(p.year, p.month, p.day + 1, hour, minute);
  return next;
}
export type EmployeeTaskTriggerEvent = {
  group?: { id: string; name: string };
  message: string;
  taskId: string;
  taskTitle: string;
  taskStatus: string;
  conclusion?: "success" | "failed";
  stepOutput?: { step: number; label: string; text?: string; files?: FileRef[]; preview?: PreviewRef };
  deliverableText?: string;
  files?: FileRef[];
  preview?: PreviewRef;
  at?: number;
};

export type EmployeeRuntime = {
  /** Persist the model protocol at creation. Older runtime adapters keep draining v0. */
  observationV1?:true;
  run: (session: string, text: string, signal?: AbortSignal, input?: Message["taskInput"], attach?: Pick<Message, "images" | "files">) => Promise<void | TaskSuspension>;
  cancel: (session: string, reason?: string) => void;
  isRunning: (session: string) => boolean;
  /** Optional check for active background jobs on task sessions. */
  hasActiveBackground?: (sessions: string[]) => boolean;
  /** Terminate active background jobs/agents and clear session runtime state on terminal transitions. */
  cleanupTaskBackground?: (sessions: string[], reason?: string) => void | Promise<void>;
  /** Settle unclosed tool calls / turnInProgress when a crashed session moves to waiting without auto-resuming. */
  recoverSession?: (session: string, reason?: "restart" | "error" | "stopped") => Promise<void>;
  /** Queue a user message on a running session; the current tool or model output finishes first. */
  steer?: (session: string, message: Message) => void;
  taskFinished?: (taskId: string) => void;
  discardTaskContext?: (sessions: readonly string[]) => void;
  holdTaskCleanup?: (taskId: string) => Promise<() => void>;
  emit: (type: string, data?: any, session?: string, targetUser?: string) => void;
  message?: (employeeId: string, sessionId: string, message: Message) => void;
  /** Fallback trigger event when a task conclusion/artifact commits without posting a chat/group message. */
  taskEvent?: (employeeId: string, event: EmployeeTaskTriggerEvent) => void;
  onSleepChanged?: (employeeId: string, sleeping: boolean) => void;
  config: () => Obj | Promise<Obj>;
  /** Host-wide system config (used for global scheduler slot limits). Falls back to `config()`. */
  systemConfig?: () => Obj | Promise<Obj>;
  /** Effective config resolved for a specific owner user (personal override or opaque admin reuse). */
  configForUser?: (userId?: string) => Obj | Promise<Obj>;
  /** Synchronous check whether the global daily token budget circuit breaker is tripped. */
  isTokenBudgetTripped?: () => boolean;
  isolated?: boolean;
  presence?: () => Promise<Presence>;
  /** 已连接的客户端。 */
  client?: (ownerId: string, clientId?: string) => { clientId: string; clientName?: string; localPlatform?: string; cwd: string; browser?: "local" | "cloud"; prefer?: "client" | "cloud" } | undefined;
  /** Whether `ownerId` currently has any eligible online client (optionally Windows-only) for hybrid auto-wakeup. */
  hasClient?: (ownerId: string, requireWindows?: boolean) => boolean;
  /** 安全点确认本机工作区的文件基线。不切换执行权，也不让任务继续往下做。 */
  checkpointWorkspace?: (employeeId: string, taskId: string) => Promise<void>;
  /** Group chats (groups.ts): task notices of tasks started in a group go back there; false when the group is gone. */
  groups?: {
    post: (group: NonNullable<Task["group"]>, employeeId: string, message: Message, wake: boolean) => Promise<boolean>;
    upsertPost?: (group: NonNullable<Task["group"]>, employeeId: string, noticeId: string, build: (existing?: Message) => Message | null | undefined, wake: boolean) => Promise<boolean>;
    novaVerificationNotice?: import("./groups").Groups["novaVerificationNotice"];
    taskContext: (groupId: string, employeeId: string, requestSeq?: number) => Promise<{ bulletin: string; others: string[]; request?: string } | undefined>;
    /** The group's view changed (a task card's status). */
    changed: (groupId: string) => void;
    /** A rename keeps names unique in the employee's groups (throws on a clash). */
    checkName: (employeeId: string, name: string) => Promise<void>;
  };
};
export class TaskNotRunningError extends Error {
  readonly code = "TASK_NOT_RUNNING";
  constructor(readonly taskStatus: string) {
    super(`Task is no longer running (${taskStatus})`);
    this.name = "TaskNotRunningError";
  }
}

export type UpdateTaskOptions = {
  /** Whether to trigger scheduler drain after commit (auto-enabled on schedulable status transitions). */
  schedule?: boolean;
  /** Whether to emit employee_changed after commit (default: true). */
  notify?: boolean;
};

const SLEEP_TIMER_MAX_MS = 30 * 60_000;
const SLEEP_TIMER_MIN_MS = 250;

export class Employee {
  busy = new Map<string, { computer: boolean; session: string; rsi?: true; outlineDraft?: OutlineDraft; tabParked?:symbol }>();
  // A parked task is still owned and cancellable; exclude only its runnable seat,
  // never its ownership, from scheduler counts. A queued callback lives only in
  // this process and cannot replay a Chrome command.
  private tabResumeQueue=new Map<symbol,{current:()=>boolean;reserve:()=>void;rollback:()=>void;restore:()=>void;reject:()=>void}>();
  private hasLentTaskSeat=false;
  private occupied(){let n=this.busy.size;if(!this.hasLentTaskSeat)return n;for(const entry of this.busy.values())if(entry.tabParked)n--;return n;}
  occupiedTotal(){
    const root=this.root||this;let n=root.occupied();
    for(const child of root.members.values())n+=child.occupied();
    return n;
  }
  allowsRuntimeBrowserWork(id:string){
    return !this.closed && !(this.root||this).stopping && !this.deleting && !this.deleted && !this.resetting &&
      !this.isDraining() && !this.isStoppingTask(id) && !this.sleepCancelledTasks.has(id);
  }
  tabTaskSeat(id:string,session:string,canPark:()=>boolean):TabTaskSeat|undefined{
    const entry=this.busy.get(id),root=this.root||this;
    if(!entry||entry.session!==session||entry.computer)return;
    const token=Symbol("tab wait");
    const current=()=>this.busy.get(id)===entry && entry.session===session && this.allowsRuntimeBrowserWork(id);
    return {
      park:()=>{
        if(!current()||entry.tabParked||!canPark()||[...root.writers.values()].some(w=>w.taskId===id))return false;
        this.hasLentTaskSeat=true;entry.tabParked=token;this.schedule();return true;
      },
      resume: async signal=>{
        signal.throwIfAborted();
        if(entry.tabParked!==token||!current())throw Error("等待期间任务已停止或换版");
        const valid=()=>current()&&entry.tabParked===token&&!signal.aborted;
        await new Promise<void>((resolve,reject)=>{
          const cleanup=()=>{this.tabResumeQueue.delete(token);signal.removeEventListener("abort",aborted)};
          const aborted=()=>{cleanup();reject(signal.reason||Error("等待期间任务已停止或换版"))};
          this.tabResumeQueue.set(token,{current:valid,reserve:()=>{delete entry.tabParked},
            rollback:()=>{if(this.busy.get(id)===entry && !entry.tabParked)entry.tabParked=token},
            restore:()=>{if(!current()||signal.aborted)return aborted();cleanup();resolve()},reject:aborted});
          signal.addEventListener("abort",aborted,{once:true});if(signal.aborted)aborted();else this.schedule();
        });
      }
    };
  }
  private activeReviewRetryClaims = new Set<string>();
  private stoppingTasks = new Map<string, number>();
  private sleepCancelledTasks = new Set<string>();
  writers = new Map<string, WorkspaceWriter>();
  private markStoppingTask(taskId: string) {
    this.stoppingTasks.set(taskId, (this.stoppingTasks.get(taskId) || 0) + 1);
  }
  private unmarkStoppingTask(taskId: string) {
    const next = (this.stoppingTasks.get(taskId) || 0) - 1;
    if (next <= 0) this.stoppingTasks.delete(taskId);
    else this.stoppingTasks.set(taskId, next);
  }
  private isStoppingTask(taskId: string) {
    return (this.stoppingTasks.get(taskId) || 0) > 0;
  }
  private workspaceWaiters = new Set<() => void>();
  private suspensions = new Map<string, LiveSuspension>();
  private globalContendedEmployees = new Set<string>();
  private localContendedEmployees = new Set<string>();
  private contentionListeners = new Set<{ fn: () => void; employeeId?: string }>();
  private inFlightRuns = new Set<Promise<void>>();
  private schedulerFailures = 0;
  private lastOwner = "";
  private lastEmployee = new Map<string, string>();
  members = new Map<string, Employee>();
  membersLoaded = false;
  /** In-flight first-employee creation per owner, so two page loads cannot create two. */
  ensuring = new Map<string, Promise<void>>();
  /** Kept for backward compatibility; fair drain() uses two-phase multi-tenant round-robin instead. */
  priority = new Set<string>();
  wakeAt = Infinity;
  draining = false;
  /** Deploy drain mode: stop claiming new queued or scheduled tasks while letting active tasks finish cleanly. */
  private deployDraining = false;
  rerun = false;
  cursor = 0;
  /** Root startup recovery is running across employees; defer scheduler ticks until every employee finishes start(). */
  starting = false;
  stopping = false;
  deleting = false;
  /** 正在重置热心市民时，调度器不启动新任务，直到清空任务列表。 */
  resetting = false;
  deleted = false;
  timer?: ReturnType<typeof setTimeout>;
  private rsiPoll?: ReturnType<typeof setInterval>;
  private pollingRsi = false;
  private sleepTimer?: ReturnType<typeof setTimeout>;
  private sleepReconcileChain: Promise<void> = Promise.resolve();
  private sleepTimerAt = Infinity;
  private sleepRetryAt = Infinity;
  closed = false;
  takeovers = new Map<string, { until: number; accepted: boolean }>();
  lastActivity = Date.now();
  lastWorkspaceGcAt = 0;
  private memoryAuditor: MemoryAuditor | null = null;
  private lastMemoryAuditSweepAt = 0;
  locked = false;
  nativePresence?: Presence;
  /** Attach/detach the process-wide MemoryAuditor on the root Employee so all member bots share it. */
  setMemoryAuditor(auditor: MemoryAuditor | null): void {
    (this.root || this).memoryAuditor = auditor;
  }
  private get auditor(): MemoryAuditor | null {
    return (this.root || this).memoryAuditor;
  }
  isDeletingOrResetting(): boolean {
    return Boolean(this.deleting || this.resetting || this.deleted);
  }
  async listOwnerEmployeeIds(ownerId: string): Promise<string[]> {
    if (!ownerId) return [];
    const active = (await this.all()).filter((e) => !e.deleting && !e.deleted);
    const profiles = await Promise.all(active.map((e) => e.profile().catch(() => undefined)));
    return profiles
      .filter((p): p is EmployeeProfile => Boolean(p && p.ownerId === ownerId))
      .map((p) => p.id);
  }
  /** Compact active task.plan block for post-fold retention across manual compress and emergency compaction. */
  async getActivePlanSummary(taskId: string): Promise<string | undefined> {
    const task = await this.findTask(taskId);
    if (!task || !Array.isArray(task.plan) || !task.plan.length) return undefined;
    const lines = (task.plan as Obj[])
      .slice(0, 20)
      .map((st, i) => {
        const tags: string[] = [];
        if (st.gate) tags.push(`gate=${st.gate}`);
        if (Array.isArray(st.dependsOn) && st.dependsOn.length) tags.push(`dependsOn=[${st.dependsOn.join(",")}]`);
        const suffix = tags.length ? ` (${tags.join("; ")})` : "";
        return `${i + 1}. [${st.status}] ${clip(String(st.content || "").replace(/\s+/g, " ").trim(), 140)}${suffix}`;
      });
    const extra = task.plan.length > 20 ? `\n…（其余 ${task.plan.length - 20} 步已省略）` : "";
    const meta: string[] = [];
    if (Array.isArray(task.baselinePlan) && task.baselinePlan.length) meta.push(`基线步骤=${task.baselinePlan.length}`);
    if (task.outlineReviewRequired) meta.push("已偏离原基线（交付前须 outlineReview）");
    return `[当前生效任务计划（折叠后仍生效，更新时须保留原基线步骤）${meta.length ? ` · ${meta.join("；")}` : ""}]\n${lines.join("\n")}${extra}`;
  }
  /** Atomically verify & consume unused revision-scoped approval grants for ALL fingerprints in a command (no piggyback bypass). */
  async consumeApprovedActions(taskId: string, fingerprints: readonly string[]): Promise<boolean> {
    const required = [...new Set(fingerprints.filter(Boolean))];
    if (!required.length) return true;
    return await this.updateTask(
      taskId,
      (t) => {
        const rev = t.revision || 0;
        const grants = Array.isArray(t.approvedActions) ? t.approvedActions : [];
        const matched: ApprovedActionGrant[] = [];
        for (const fp of required) {
          const grant = grants.find((g) => g.fingerprint === fp && g.revision === rev && !g.used && !matched.includes(g));
          if (!grant) return false;
          matched.push(grant);
        }
        for (const grant of matched) grant.used = true;
        return true;
      },
      { schedule: false, notify: false },
    );
  }
  /** Persist a recently blocked high-risk Git command under a bounded map (`<= 32` entries) for `task_request_approval(actionId)`. */
  async recordBlockedAction(
    taskId: string,
    record: Omit<BlockedActionRecord, "actionId" | "at">,
  ): Promise<BlockedActionRecord> {
    const now = Date.now();
    const actionId = id("ga");
    const entry: BlockedActionRecord = { ...record, actionId, at: now };
    await this.updateTask(
      taskId,
      (t) => {
        const map: Record<string, BlockedActionRecord> = { ...(t.blockedActions || {}), [actionId]: entry };
        const keys = Object.keys(map);
        if (keys.length > BLOCKED_ACTIONS_MAX) {
          keys.sort((a, b) => (map[a]?.at || 0) - (map[b]?.at || 0));
          for (const oldKey of keys.slice(0, keys.length - BLOCKED_ACTIONS_MAX)) delete map[oldKey];
        }
        t.blockedActions = map;
      },
      { schedule: false, notify: false },
    );
    return entry;
  }
  /** A branch snapshot contributes operational constraints only to the task that observed it. */
  async getFrameGitSnapshots(taskId: string): Promise<Record<string, GitRepoSnapshot>> {
    return (await this.findTask(taskId))?.gitSnapshots || {};
  }
  /** Persist/merge compact per-repo Git snapshots (capped to 16 repos) on the task. */
  async recordGitSnapshots(taskId: string, snapshots: Record<string, GitRepoSnapshot>): Promise<void> {
    const entries = Object.entries(snapshots || {});
    if (!entries.length) return;
    await this.updateTask(
      taskId,
      (t) => {
        const next: Record<string, GitRepoSnapshot> = { ...(t.gitSnapshots || {}) };
        for (const [dir, snap] of entries) {
          if (!dir || !snap) continue;
          const prev = next[dir];
          const removed = new Set(snap.removedRemoteBranches || []);
          const { removedRemoteBranches: _removed, ...cleanSnap } = snap;
          const mergedRemoteRefs: Record<string, string> = {
            ...(prev?.remoteRefs || {}),
            ...(cleanSnap.remoteRefs || {}),
          };
          for (const key of removed) delete mergedRemoteRefs[key];
          const pushed = [...new Set([...(prev?.pushedBranches || []), ...(cleanSnap.pushedBranches || [])])]
            .filter((p) => !removed.has(p))
            .slice(-16);
          const nextEntry: GitRepoSnapshot = {
            ...(prev || {}),
            ...cleanSnap,
            remoteRefs: mergedRemoteRefs,
          };
          if (pushed.length) nextEntry.pushedBranches = pushed;
          else delete nextEntry.pushedBranches;
          next[dir] = nextEntry;
        }
        const keys = Object.keys(next);
        if (keys.length > GIT_SNAPSHOTS_MAX) {
          keys.sort((a, b) => (next[a]?.updatedAt || 0) - (next[b]?.updatedAt || 0));
          for (const oldKey of keys.slice(0, keys.length - GIT_SNAPSHOTS_MAX)) delete next[oldKey];
        }
        t.gitSnapshots = next;
      },
      { schedule: false, notify: false },
    );
  }
  /** Record the latest active Git divergence prompt so a user `task_ask_user` answer acknowledges it cleanly. */
  async recordPendingGitDivergence(
    taskId: string,
    info: { fingerprint: string; summary: string; dir?: string; branch?: string },
  ): Promise<void> {
    await this.updateTask(
      taskId,
      (t) => {
        t.pendingGitDivergence = {
          ...info,
          revision: t.revision || 0,
          at: Date.now(),
        };
      },
      { schedule: false, notify: false },
    );
  }
  /** True when the user has already acknowledged this exact Git divergence fingerprint in the current task revision. */
  async isDivergenceAcknowledged(taskId: string, fingerprint: string): Promise<boolean> {
    if (!fingerprint) return false;
    const task = await this.findTask(taskId);
    if (!task) return false;
    const rev = task.revision || 0;
    return Array.isArray(task.acknowledgedGitDivergences) &&
      task.acknowledgedGitDivergences.some((a) => a.fingerprint === fingerprint && a.revision === rev);
  }
  /** Host-derived Git execution audit across the task's main session and child coding/ui-polish phase sessions. */
  private async collectTaskGitAudit(task: Task, sessionRows: readonly Message[]): Promise<GitAuditEvidence> {
    const approvedFingerprints = new Set<string>(
      Array.isArray(task.approvedActions)
        ? task.approvedActions.map((g) => g.fingerprint).filter(Boolean)
        : [],
    );
    const phaseTranscripts: Array<{
      phaseSession: string;
      role?: "code_agent" | "browser_agent" | "ui_polish_agent";
      sinceSeq?: number;
      rows: readonly Message[];
    }> = [];
    if (task.workSession) {
      const siblings = await this.store.sessionsByStageSource(task.workSession).catch(() => [] as Session[]);
      const boundaryAt = task.cycleBoundaryAt || 0;
      for (const child of siblings) {
        if (child.phaseRole !== "code_agent" && child.phaseRole !== "ui_polish_agent") continue;
        let sinceSeq = 0;
        if (boundaryAt > 0) {
          const runs = Array.isArray(child.phaseRuns) ? child.phaseRuns : [];
          const runAfter = runs.find((r) => (r.startedAt || 0) >= boundaryAt);
          if (!runAfter && (child.createdAt || 0) < boundaryAt) continue;
          if (runAfter && typeof runAfter.startMsgSeq === "number" && runAfter.startMsgSeq > 0) {
            sinceSeq = runAfter.startMsgSeq;
          }
        }
        const childRows = (await this.store.sharedMessages(child.id).catch(() => ({ rows: [] as readonly Message[] }))).rows;
        phaseTranscripts.push({
          phaseSession: child.id,
          role: child.phaseRole,
          ...(sinceSeq > 0 ? { sinceSeq } : {}),
          rows: childRows,
        });
      }
    }
    const workSessionCwd = task.workSession
      ? (await this.store.session(task.workSession).catch(() => undefined))?.cwd
      : undefined;
    const isWindows = task.execution?.localAgent
      ? task.execution.localPlatform === "windows"
      : (!cloudEnabled() && process.platform === "win32");
    return extractGitAuditEvidence(sessionRows, {
      cycleBoundarySeq: task.cycleBoundarySeq || 0,
      approvedFingerprints,
      phaseTranscripts,
      defaultDir: workSessionCwd || task.cwd,
      windows: isWindows,
    });
  }
  /** Host-derived specialist phase readiness audit from TaskBrief (filtered to current task cycle & deduped by phaseSession). */
  private async collectTaskPhaseAudit(task: Task): Promise<TaskPhaseAudit> {
    if (!task.workSession) return { anomalies: [] };
    const brief = await loadTaskBrief(this.store, task.workSession).catch(() => undefined);
    if (!brief?.phases?.length) return { anomalies: [] };
    const boundarySeq = task.cycleBoundarySeq || 0;
    const bySession = new Map<string, (typeof brief.phases)[number]>();
    for (const p of brief.phases) {
      if (!p || !p.phaseSession) continue;
      if (boundarySeq > 0 && (p.seq || 0) <= boundarySeq) continue;
      bySession.set(p.phaseSession, p);
    }
    const anomalies: PhaseAuditAnomaly[] = [];
    for (const p of bySession.values()) {
      // UI polish closes its own internal loop; task completion audits the whole task deliverable rather than this phase's internal status.
      if (p.role === "ui_polish_agent") continue;
      const badStatus = ["paused_for_lock", "queued", "blocked", "error"].includes(p.status);
      const isCheckpointed = p.checkpointed === true;
      const isUnverified = p.verificationStatus === "unverified";
      if (!badStatus && !isCheckpointed && !isUnverified) continue;
      const reasons: string[] = [];
      if (badStatus) reasons.push(`status=${p.status}`);
      if (isCheckpointed) reasons.push("checkpointed");
      if (isUnverified) {
        const checks = Array.isArray(p.unmetChecks) && p.unmetChecks.length ? `(${p.unmetChecks.join(",")})` : "";
        reasons.push(`unverified${checks}`);
      }
      const taskLabel = p.taskSummary ? ` — ${clip(p.taskSummary, 140)}` : "";
      const descriptor = clip(`[阶段审计 · ${p.role} ${p.phaseSession}] ${reasons.join(" / ")}${taskLabel}`, 480);
      anomalies.push({
        phaseSession: p.phaseSession,
        role: p.role,
        seq: p.seq || 0,
        ...(p.callId ? { callId: p.callId } : {}),
        status: p.status,
        ...(isCheckpointed ? { checkpointed: true } : {}),
        ...(p.verificationStatus ? { verificationStatus: p.verificationStatus } : {}),
        ...(Array.isArray(p.unmetChecks) && p.unmetChecks.length ? { unmetChecks: [...p.unmetChecks] } : {}),
        descriptor,
      });
    }
    return { anomalies };
  }
  /** 创建者的密码本，只看适用于这位热心市民的条目；`vaults` 只持有共享密钥。 */
  get vault(): Vault {
    return this.vaults.scoped(this.employeeId, async () => (await this.profile()).ownerId || this.employeeId);
  }
  constructor(
    public store: Store,
    public vaults: Vault,
    public runtime: EmployeeRuntime,
    public employeeId = "default",
    public root?: Employee,
  ) {}
  async all(): Promise<Employee[]> {
    const root = this.root || this;
    if (!root.membersLoaded) {
      for (const row of await this.store.objects<EmployeeState>("employee"))
        if (!root.members.has(row.id))
          root.members.set(row.id, new Employee(this.store, this.vaults, this.runtime, row.id, root));
      root.membersLoaded = true;
    }
    return [...(await this.store.get("employee:default-deleted", false) ? [] : [root]), ...root.members.values()];
  }
  /** In-memory running count across the process (avoids reloading every employee to sum busy). */
  busyTotal() {
    const root = this.root || this;
    let n = root.busy.size;
    for (const member of root.members.values()) n += member.busy.size;
    return n;
  }
  async for(key = "default"): Promise<Employee> {
    const member = (await this.all()).find((e) => e.employeeId === key);
    assert(member, "Employee not found");
    return member;
  }
  /** An employee is private to its owner; administrators get no override. */
  async accessible(user: { id: string; role: string }) {
    const s = await this.profile();
    return s.ownerId === user.id;
  }
  async manageable(user: { id: string; role: string }) {
    const s = await this.profile();
    return user.role !== "viewer" && s.ownerId === user.id;
  }
  async create(
    a: Obj,
    ownerId: string,
    opts?: { actor?: { id: string; role: string; disabled?: boolean }; mode?: "create" | "auto" },
  ) {
    assert(typeof a.name === "string" && a.name.trim() && a.name.length <= 80, "Employee name requires 1–80 characters");
    assert(a.avatar === undefined || isAvatarPreset(a.avatar), "Invalid employee avatar");
    const items = a.instructionItems === undefined ? undefined : parsePrinciples(a.instructionItems);
    assert(a.instruction === undefined || (typeof a.instruction === "string" && a.instruction.length <= 8000), "Invalid employee instruction");
    assert(a.cwd === undefined || (typeof a.cwd === "string" && a.cwd.length <= 4096), "Invalid cwd");
    const mode = opts?.mode || "create";
    const actor = opts?.actor || { id: ownerId, role: "operator" };
    if (opts?.actor) {
      const pre = await getBotCreationSnapshot(this.store, opts.actor);
      if (!pre.canCreate) {
        if (pre.reason === "user_quota_full") {
          throw new BotLimitError(409, "USER_BOT_QUOTA_EXCEEDED", `你的热心市民数量已达上限（${pre.used}/${pre.limit}）`, pre);
        }
        if (pre.reason === "global_quota_full") {
          throw new BotLimitError(409, "GLOBAL_BOT_QUOTA_EXCEEDED", `全站热心市民数量已达上限（${pre.globalUsed ?? 0}/${pre.globalLimit ?? 0}）`, pre);
        }
        throw new BotLimitError(
          403,
          "BOT_CREATE_FORBIDDEN",
          pre.reason === "viewer"
            ? "只读账号不能创建热心市民"
            : pre.reason === "user_disabled"
              ? "账号已停用，无法创建热心市民"
              : pre.reason === "user_denied"
                ? "管理员已限制你的热心市民创建权限"
                : "管理员未开放热心市民创建权限",
          pre,
        );
      }
    }
    const employees = await this.all();
    let avatar = a.avatar || "";
    if (!avatar) {
      const profiles = await Promise.all(employees.map((employee) => employee.profile().catch(() => undefined)));
      const ownerProfiles = profiles.filter((state): state is EmployeeProfile => Boolean(state && state.ownerId === ownerId));
      const existing = ownerProfiles.map((state) => resolvePixelAvatar(state.avatar, state.id));
      const usedPresets = new Set(existing.map((pixel) => pixelAvatarPreset(pixel.role, pixel.color)));
      const usedRoles = new Set(existing.map((pixel) => pixel.role));
      const freshRolePresets = PIXEL_AVATAR_ROLES
        .filter((role) => !usedRoles.has(role.id))
        .map((role) => pixelAvatarPreset(role.id, role.defaultColor))
        .filter((preset) => !usedPresets.has(preset));
      const allPresets = PIXEL_AVATAR_ROLES.flatMap((role) =>
        PIXEL_AVATAR_COLORS.map((color) => pixelAvatarPreset(role.id, color.id)),
      );
      const unused = allPresets.filter((preset) => !usedPresets.has(preset));
      const pool = freshRolePresets.length ? freshRolePresets : unused.length ? unused : allPresets;
      avatar = pool[Math.floor(Math.random() * pool.length)];
    }
    const cloud = cloudFor({ ownerId });
    const key = id("e"), employee = new Employee(this.store, this.vaults, this.runtime, key, this.root || this);
    const trimmedName = a.name.trim();
    await assertNameFree(this, trimmedName, { id: key, ownerId });
    // 云模式下新建的热心市民没有历史文件，一律落在用户私有工作区下的独立子目录，减少多 bot 间的目录与写锁冲突；存量 bot 保持原目录兼容。
    const cwd = cloud ? join(await cloud.rootCwd(), botWorkspaceRel(key)) : a.cwd || process.cwd();
    const createdAt = Date.now();
    const s = await this.store.transaction(async () => {
      await assertNameFree(this, trimmedName, { id: key, ownerId });
      await assertAndReserveBotInTx(this.store, {
        actor,
        targetUserId: ownerId,
        mode,
        botId: key,
        botName: trimmedName,
        createdAt,
      });
      const s = await employee.profile();
      Object.assign(s, { name: trimmedName, avatar, instruction: items ? mergePrinciples(items) : a.instruction || "", ...(items && { instructionItems: items }), ownerId, cwd, enabled: true, sleeping: false, workStart: "00:00", workEnd: "00:00" });
      await employee.save(s);
      await initEmployeeSoul(this.store, key, ownerId);
      return s;
    });
    (this.root || this).members.set(key, employee);
    if (cloud) {
      await cloud.ensureDir(botWorkspaceRel(key)).catch(() => {});
    }
    await employee.emitChanged();
    return s;
  }
  /** 首次进入时按策略自动创建第一位热心市民；受限或已发放过（default_bot_provisioned=1）时静默跳过，不阻塞登录。 */
  ensureOwned(ownerId: string, username: string) {
    const root = this.root || this, running = root.ensuring.get(ownerId);
    if (running) return running;
    const task = (async () => {
      const policy = await getBotPolicy(this.store);
      if (!policy.autoCreateDefaultBot) return;
      const limits = await this.store.getUserBotLimits(ownerId);
      if (limits?.defaultBotProvisioned) return;
      const active = (await root.all()).filter((employee) => !employee.deleting);
      const profiles = await Promise.all(active.map((employee) => employee.profile().catch(() => undefined)));
      if (profiles.some((p) => p?.ownerId === ownerId)) {
        const userExists = await this.store.one("SELECT 1 FROM web_users WHERE id=?", ownerId);
        if (userExists) await this.store.upsertUserBotLimits(ownerId, { defaultBotProvisioned: 1 });
        return;
      }
      try {
        await root.create({ name: defaultEmployeeName(username) }, ownerId, { mode: "auto" });
      } catch (error) {
        if (error instanceof BotLimitError) return;
        throw error;
      }
    })().finally(() => root.ensuring.delete(ownerId));
    root.ensuring.set(ownerId, task);
    return task;
  }
  async forget() {
    assert(this.deleting && !this.busy.size, "Employee deletion requires an idle employee");
    const state = await this.state();
    const taskIds = state.tasks.map((task) => task.id);
    const taskSessions = [...new Set(state.tasks.flatMap((task) => [task.workSession, task.legacyWorkSession, task.computerSession, task.backgroundWait?.session]).filter((v): v is string => typeof v === "string" && !!v))];
    await this.store.transaction(async () => {
      await this.vaults.book(state.ownerId || this.employeeId).dropEmployee(this.employeeId);
      for (const kind of [deletedTasks(this.employeeId), "experience:" + this.employeeId, "skill:" + this.employeeId, "mcp-oauth:" + this.employeeId]) await this.store.removeKind(kind);
      for (const task of state.tasks) await removeDeliveryVersions(this.store, task);
      await this.store.dropEmployeeRows(this.employeeId);
      await this.store.remove("employee-capabilities", this.employeeId);
      await dropBotTag(this.store, state);
      await deleteEmployeeSoul(this.store, this.employeeId);
      if (state.avatar) {
        await this.store.files.removeAvatar("employees", this.employeeId, state.avatar);
        await this.store.dropOrphanBlob(state.avatar);
      }
      if (this.employeeId === "default") {
        await this.store.unset("employee");
        await this.store.put("employee:default-deleted", true);
      } else await this.store.remove("employee", this.employeeId);
      await this.store.deleteEmployeeMeta(this.employeeId);
    });
    this.deleted = true;
    this.cancelSuspensions();
    for (const taskId of taskIds) this.releaseWorkspace(taskId, false, undefined, true);
    if (taskSessions.length) await Promise.resolve(this.runtime.cleanupTaskBackground?.(taskSessions)).catch(() => {});
    this.takeovers.clear();
    const root = this.root || this;
    root.priority.delete(this.employeeId);
    this.clearSlotContention();
    root.members.delete(this.employeeId);
    void root.armSleepTimer();
    this.runtime.emit("employee_changed", { employeeId: this.employeeId, deleted: true, ownerId: state.ownerId });
  }
  /** Reset wipes tasks and runs. 工作原则、记忆和设置留下。不保留职责配置。 */
  async clearWork() {
    assert(this.resetting && !this.busy.size, "Reset requires an idle employee");
    this.cancelSuspensions();
    const { ids: taskIds, templateIds, sessions, ownerId } = await this.update(async (s) => {
          await this.store.removeKind(deletedTasks(this.employeeId));
          const ids = s.tasks.map((task) => task.id);
          const tplIds = s.tasks.filter((task) => isScheduleTemplate(task)).map((task) => task.id);
          const taskSessions = [...new Set(s.tasks.flatMap((task) => [task.workSession, task.legacyWorkSession, task.computerSession, task.backgroundWait?.session]).filter((v): v is string => typeof v === "string" && !!v))];
          s.tasks = [];
          s.runs = [];
          delete (s as Obj).duties;
          return { ids, templateIds: tplIds, sessions: taskSessions, ownerId: s.ownerId };
        });
    for (const taskId of taskIds) {
      this.releaseWorkspace(taskId, false, undefined, true);
    }
    for (const templateId of templateIds) {
      await this.store.remove(TASK_BRIEF_KIND, templateBriefKey(templateId)).catch(() => {});
    }
    this.clearSlotContention();
    if (sessions.length) await Promise.resolve(this.runtime.cleanupTaskBackground?.(sessions)).catch(() => {});
    this.takeovers.clear();
    if (cloudEnabled() && ownerId) {
      await cloudFor({ ownerId })?.removeDir(`bots/${this.employeeId}/chains`).catch(() => {});
    }
  }
  async chat(ownerId: string) {
    assert(!this.deleting, "Employee is being deleted");
    const existing = (await this.profile()).chatSession;
    if (existing) return await this.store.session(existing);
    // Checked again inside the update, so two first messages create one chat.
    return await this.update(async (s) => {
          if (s.chatSession) return await this.store.session(s.chatSession);
          const session = await this.store.newSession({ title: s.name, cwd: s.cwd, ownerId: s.ownerId || ownerId, employeeId: this.employeeId });
          s.chatSession = session.id;
          return session;
        });
  }
  /** The employee record, plus only the task and run rows that changed (see employee-rows.ts). */
  async save(s: EmployeeProfile) {
    if ("duties" in s) delete (s as Obj).duties;
    await this.store.transaction(async () => {
      const base = baseRecord(s);
      if (this.employeeId === "default") await this.store.put("employee", base);
      else await this.store.save("employee", this.employeeId, base);
      await this.saveTaskRows(s);
    });
  }
  private rsiScopeKey(owner: string, scope: string) {
    return createHash("sha256").update(JSON.stringify([owner, scope])).digest("hex");
  }
  /** Backfill the turn binding on deletion for grants issued before the fence existed. */
  private async archiveRsiTurn(plan: Task) {
    if (plan.rsi?.kind !== "plan" || plan.rsi.source !== "chat" || !plan.creatorId || !plan.chatSource) return;
    const {session, seq} = plan.chatSource;
    const key = this.rsiScopeKey(plan.creatorId, JSON.stringify([this.employeeId, session, seq]));
    await this.store.save("rsi-owner-turn", key, {planId: plan.id});
  }
  /** A linked grant can only continue while its original owner matter
   * incarnation is valid, including after its first published handoff. */
  private async rsiOriginAllowed(plan: Task, owner?: string) {
    if(plan.rsi?.source!=="chat")return true;
    if(!await validRsiCadenceRevision(this.store,this.employeeId,owner,plan))return false;
    const origin=plan.rsi.handoff;
    if(!origin)return !(await this.store.object<RsiMatterGrant>(RSI_MATTER_GRANT,plan.id))?.handoff;
    if(!owner||!await readRsiMatterGrant(this.store,this.employeeId,owner,plan))return false;
    if(origin.purpose==="rsi_regrant")return await currentStoppedRsiRegrant(this.store,this.employeeId,owner,owner,origin.session,origin,plan.text);
    if(!await currentMatterReply(this.store,this.employeeId,owner,owner,origin.session,origin))return false;
    if(!origin.context)return true;
    return validRsiContext(this.store,this.employeeId,owner,plan);
  }
  private async rsiTaskAllowed(task: Task, profile: EmployeeProfile) {
    if(!profile.rsiEnabled||!task.rsi)return false;
    const plan=task.rsi.kind==="plan"?task:await this.findTask(task.rsi.planId);
    return !!plan&&!rsiPaused(plan)&&currentRsiPlan(plan,task,profile.ownerId,profile.instruction)&&
      await this.rsiOriginAllowed(plan,profile.ownerId)&&(!task.rsi.observationV1||
        !!profile.ownerId&&!!await ownerRsiPresentation(this.store,this.employeeId,profile.ownerId,plan));
  }
  /** A worker restarted in the middle of authorized work may mistake an
   * interrupted transcript for a report. Give it one bounded reconciliation
   * turn, not an approval, a new grant, a new session, or a reset gap budget. */
  private async continueInterruptedRsiGap(s:EmployeeState,t:Task) {
    const rsi=t.rsi,recovery=t.recovery;
    if(rsi?.kind!=="work"||!t.workSession||recovery?.kind!=="restart"||!recovery.restartAttempts||recovery.exhausted||recovery.waitClient||
      t.status!=="running"||s.sleeping||!s.rsiEnabled||!s.ownerId||t.group||t.schedule||t.scheduleTemplateId||t.novaVerify||t.side==="computer"||t.profile==="computer"||
      t.settlePreferred||t.supplementPending||t.pendingActionApproval||t.pendingGitDivergence||t.pendingDeliveryReview||t.reviewHold||t.partialOfferVersion||t.partialDelivery||t.approvedPartial||t.deliveryObjection||
      t.backgroundWait||Object.keys(t.blockedActions||{}).length||activeBlockingGate(t)||
      t.plan?.some((step:PlanStep)=>step.status==="failed"||step.status==="blocked"||step.gate&&!PLAN_SETTLED.has(step.status))||
      (rsi.watch&&rsi.watch.status!=="passed"))return false;
    const scope=partialDigest([rsi.planId,t.workSession,t.revision||0,t.cycleBoundarySeq||0]);
    if(rsi.restartGapScope===scope)return false;
    const plan=s.tasks.find(p=>p.id===rsi.planId);
    if(!plan||rsiPaused(plan)||!currentRsiPlan(plan,t,s.ownerId,s.instruction)||
      !await this.activeSchedulerOwner(s.ownerId)||!await this.rsiOriginAllowed(plan,s.ownerId)||
      this.isStoppingTask(t.id)||this.isStoppingTask(plan.id)||this.stopping||this.root?.stopping)return false;
    rsi.restartGapScope=scope;
    t.status="queued";t.nextCheckAt=Date.now();
    const reason="服务中断后原工作尚未通过核验；保留原稿和真实失败/未确认的回执，在原会话核对实际工作区与历史结果后，只继续原授权内仍可独立完成的工作。不得自动重放结果不明的外部操作，不得覆盖失败或把缺口当作交付；确需用户决定时提问。";
    t.queueReason="中断后核验尚未完成，已排队续做原事项。";
    // Preserve the host restart kind/storm counter and the existing gap count.
    // A repeated identical rejection in that next turn still pauses normally.
    recovery.reason=clip(`${recovery.reason||"服务中断"}\n${reason}`,2000);
    this.note(s,t,"progress","系统",t.queueReason);
    return true;
  }
  /** Explicit owner recovery of the exact held host gap, not a grant
   * amendment or assent to any unverified report or external action. */
  async continueRsiPausedWork(owner:string,planId:string,matterId:string,taskId:string,token:string){
    return this.update(async s=>{
      const t=s.tasks.find(x=>x.id===taskId),plan=s.tasks.find(x=>x.id===planId);
      if(!t||!plan||s.ownerId!==owner||this.closed||this.deleting||this.resetting||this.isDraining()||this.stopping||this.root?.stopping||
        this.busy.has(t.id)||this.isStoppingTask(t.id)||this.isStoppingTask(plan.id)||!await this.rsiOriginAllowed(plan,owner))return;
      const offer=await rsiPausedWorkOffer(this.store,this.employeeId,owner,t,s,plan);
      if(!offer||offer.matter!==matterId||offer.plan!==planId||offer.token!==token)return;
      // Keep the authentic receipts and archived draft; the hold is not a
      // shareable result. A new explicit human request gets a fresh bounded
      // check budget, while the restart reconciliation budget stays spent.
      delete t.reviewHold;delete t.reviewFailures;delete t.waitingAssist;
      t.answer=reviewAnswer(t);delete t.reviewReminder;
      addReviewReminder(t,"用户选择继续完成剩余工作，需求和授权未变。保留原稿与真实回执，先核对实际工作区、外部状态和未核实项，仅继续原授权内的剩余工作与补证。不得自动重放结果不明的外部操作，不得接受部分交付或跳过宿主验收。确需用户决定时提问。");
      this.clearRecovery(t);clearTurnNudges(t);t.waiting="";t.status="queued";t.nextCheckAt=0;
      this.note(s,t,"answer","用户",CONTINUE_DRAFT);
      return {ok:true as const,status:t.status};
    });
  }
  /** Read current persistent authority, including for a phase tool of the original session.
   * Already-dispatched external actions are not replayed or claimed to have been undone. */
  async assertRsiDispatch(taskId: string, rootSession: string, ownerId?: string, grant?: string) {
    const [task, prof] = await Promise.all([this.findTask(taskId), this.profile()]);
    assert(task?.rsi && (!grant || grant === task.rsi.planId) && task.status === "running" && !prof.sleeping && !!ownerId && ownerId === prof.ownerId &&
      !!rootSession && (rootSession === task.workSession || rootSession === task.computerSession) &&
      !this.isStoppingTask(task.id) && !this.isStoppingTask(task.rsi.planId) &&
      await this.rsiTaskAllowed(task, prof) && await this.activeSchedulerOwner(ownerId), "持续委托已停止或执行授权已失效");
  }
  /** The current owner controls exactly one immutable grant, never a chat title
   * or schedule alias. The token is checked while holding the existing writer;
   * replays cannot overwrite a newer pause or resume. */
  async controlRsiMatter(owner:string, planId:string, matterId:string, token:string, action:"pause"|"resume"|"stop") {
    return this.update(s=>this.controlRsiMatterLocked(s,owner,planId,matterId,token,action));
  }
  private async controlRsiMatterLocked(s:EmployeeState,owner:string,planId:string,matterId:string,token:string,action:RsiNaturalAction,origin?:{session:string;seq:number}){
      if(s.ownerId!==owner||!await this.activeSchedulerOwner(owner))return;
      const plan=s.tasks.find(t=>t.id===planId);
      if(!plan?.rsi||plan.rsi.kind!=="plan"||!plan.schedule)return;
      const release=await ownerRsiPresentation(this.store,this.employeeId,owner,plan);
      if(!release||release.matter.id!==matterId)return;
      const current=rsiControlToken(plan,release.grant);
      const previous=plan.rsi.control;
      if(!origin&&previous?.previous===token&&previous.action===action)
        return {ok:true as const, token:current, paused:rsiPaused(plan)};
      if(token!==current||ended(plan.status)||!currentRsiPlan(plan,plan,owner,s.instruction)||!await this.rsiOriginAllowed(plan,owner))return;
      if(action==="resume"&&(!s.rsiEnabled||!rsiPaused(plan)))return;
      if(action==="pause"&&rsiPaused(plan))return;
      const now=Date.now(),auditBefore=origin?scheduleAuditSnapshot(plan):undefined;
      plan.rsi.control={revision:(previous?.revision||0)+1,paused:action==="pause",at:now,action,previous:token};
      if(action==="stop"){
        const before=scheduleAuditSnapshot(plan),activeChild=this.activeChildOf(s,plan.id);
        this.stopTaskInState(s,plan,now);
        this.retireRsiScope(s,plan,now);
        appendScheduleAudit(plan,{at:now,source:origin?"chat_intake":"ui_control",action:"pause",actorId:owner,...(origin&&{sessionId:origin.session}),before,after:scheduleAuditSnapshot(plan),note:"停止持续委托"});
        await freezeRsiOwnerStop(this.store,this.employeeId,owner,plan,origin);
        if(activeChild)this.syncTemplateFromChild(s,activeChild,now);
      }else if(action==="pause"){
        delete plan.schedule.queuedFire;
        for(const task of s.tasks)if(task.id!==plan.id&&task.rsi?.planId===plan.id&&!ended(task.status)){
          this.pauseRsiChild(task);
          if(task.scheduleTemplateId)this.syncTemplateFromChild(s,task,now);
        }
      }else if(plan.rsi.nextScanAt&&!plan.rsi.capacityWait&&!this.activeChildOf(s,plan.id)&&
          !rsiWorkPending(s.tasks,plan)&&(!plan.rsi.handoff||plan.rsi.handoff.purpose==="rsi_regrant"||plan.rsi.handoff.releasedVersion)){
        // Preserve the promised deadline; overdue work becomes eligible,
        // but no manual fire is created and no scan jumps ahead of its batch.
        rsiDeadline(plan,Math.max(now,plan.rsi.nextScanAt));
      }
      if(origin&&action!=="stop")appendScheduleAudit(plan,{at:now,source:"chat_intake",actorId:owner,sessionId:origin.session,action,before:auditBefore,after:scheduleAuditSnapshot(plan),note:action==="pause"?"暂停持续委托":"恢复持续委托"});
      return {ok:true as const,token:rsiControlToken(plan,release.grant),paused:rsiPaused(plan)};
  }
  /** Owner-only DM authority is independent from the sticky chat tab, the
   * model, and grant direction text. Use exactly the same persistent
   * presentation and dispatch rules as P0; never include principle grants. */
  private async naturalRsiAudience(s:EmployeeState,owner:string,dialog:string){
    if(s.ownerId!==owner||s.chatSession!==dialog||!await this.activeSchedulerOwner(owner))return false;
    const session=await this.store.session(dialog).catch(()=>undefined);
    return !!session&&session.employeeId===this.employeeId&&session.ownerId===owner&&!session.botUserId&&!session.taskId&&!session.groupId&&!session.phaseRole&&!session.readOnly&&
      !!await historyPublicationGrant(this.store,this.employeeId,owner,owner,dialog);
  }
  private async naturalRsiTargets(s:EmployeeState,owner:string,dialog:string,action:RsiNaturalAction,only?:{id:string;matter?:string}){
    const result:RsiNaturalTarget[]=[];
    for(const plan of s.tasks){
      if(plan.rsi?.kind!=="plan"||plan.rsi.source!=="chat"||plan.chatSource?.session!==dialog||plan.creatorId!==owner)continue;
      if(only&&plan.id!==only.id&&plan.rsi.handoff?.anchorTaskId!==only.id||
         only?.matter&&plan.matterId!==only.matter&&plan.rsi.handoff?.matterId!==only.matter)continue;
      const release=await ownerRsiPresentation(this.store,this.employeeId,owner,plan);if(!release)continue;
      const {matter,grant}=release;
      if(matter.scope.kind!=="dm"||matter.scope.actorId!==owner||matter.scope.dialogId!==dialog)continue;
      const active=currentRsiPlan(plan,plan,owner,s.instruction)&&!this.isStoppingTask(plan.id)&&await this.rsiOriginAllowed(plan,owner);
      const paused=rsiPaused(plan);
      result.push({plan:plan.id,matter:matter.id,anchor:matter.anchorTaskId||matter.rootTaskId,token:rsiControlToken(plan,grant),
        label:clip(plan.rsi.handoff?.context?.scopeText||plan.text,120),paused,active,
        available:active&&(action==="stop"||action==="pause"&&!paused||action==="resume"&&paused&&!!s.rsiEnabled)});
    }
    return result.sort((a,b)=>a.plan.localeCompare(b.plan));
  }
  private naturalSelectionProof(owner:string,dialog:string,ref:MatterReplyRef,targets:RsiNaturalTarget[]){
    return rsiNaturalDigest([this.employeeId,owner,dialog,ref.matterId,ref.anchorTaskId,targets.map(t=>[t.plan,t.token])]);
  }
  async bindRsiNaturalControl(owner:string,dialog:string,ref:MatterReplyRef,text:string):Promise<MatterReplyBinding|undefined>{
    const parsed=rsiTurnDecision(text);if(parsed.kind==="ordinary"&&!rsiScopeTurn(text))return;
    const s=await this.state({runs:false});
    if(!await this.naturalRsiAudience(s,owner,dialog))return;
    const selected=(await this.naturalRsiTargets(s,owner,dialog,parsed.kind==="control"?parsed.action:"pause"))
      .filter(t=>t.matter===ref.matterId&&t.anchor===ref.anchorTaskId);
    if(!selected.length)return;
    return {...ref,purpose:"rsi_control",proof:this.naturalSelectionProof(owner,dialog,ref,selected)};
  }
  private async naturalPriorGrant(owner:string,dialog:string,seq:number){
    const key=rsiNaturalTurnKey(this.employeeId,owner,dialog,seq);
    const prior=await this.store.object<RsiNaturalReceipt>(RSI_NATURAL_TURN,key);
    if(prior?.acted&&prior.planId)return prior.planId;
    const cadenceKey=rsiCadenceTurnKey(this.employeeId,owner,dialog,seq);
    const recorded=await this.store.object<{planId:string}>("rsi-cadence-turn",cadenceKey)||await this.store.object<{planId:string}>("rsi-owner-turn",cadenceKey);
    return recorded?.planId;
  }
  private naturalRsiSourceAllowed(m:Message,owner:string){
    return !!m.seq&&m.role==="user"&&m.actorId===owner&&!m.group&&!m.newTask&&!m.newSession&&!m.notice&&!m.runtime&&!m.backgroundReceipt&&
      !m.chatClientId&&!m.taskInput&&!m.taskRefUnavailable&&!m.taskControlEcho&&!m.files?.length&&!m.images?.length&&!m.assistChoice&&
      !m.privateResultRef&&!m.phaseWork&&!m.delivery&&!m.tasks?.length&&!m.progress&&!m.decisionSeq&&
      Number(!!m.matterReply)+Number(!!m.topicTaskId)+Number(!!m.quote)+Number(!!m.taskRefs?.length&&!m.matterReply)<=1&&
      (m.taskRefs?.length||0)<=1&&(!m.matterReply||m.matterReply.purpose==="rsi_control"&&m.taskRefs?.[0]?.id===m.matterReply.anchorTaskId)&&
      !m.taskRefs?.some(r=>r.intent&&r.intent!=="follow_up");
  }
  private async resolveNaturalRsi(s:EmployeeState,owner:string,dialog:string,source:Message):Promise<RsiNaturalPreview|undefined>{
    const parsed=rsiTurnDecision(source.text||"");
    if(parsed.kind==="ordinary"||!await this.naturalRsiAudience(s,owner,dialog))return;
    const base={source:rsiNaturalSource(source),action:parsed.kind==="control"?parsed.action:"pause" as const};
    const reject=()=>({...base,kind:"reject" as const,targets:[]});
    if(parsed.kind==="reject")return reject();
    if(!this.naturalRsiSourceAllowed(source,owner))return parsed.bare?undefined:reject();
    const targets=await this.naturalRsiTargets(s,owner,dialog,parsed.action);
    let selected:RsiNaturalTarget[]|undefined;
    let explicit=false;
    if(source.matterReply){
      explicit=true;
      const ref=source.matterReply;
      selected=targets.filter(t=>t.matter===ref.matterId&&t.anchor===ref.anchorTaskId);
      if(!selected.length||ref.proof!==this.naturalSelectionProof(owner,dialog,ref,selected))return reject();
    }else if(source.topicTaskId||source.taskRefs?.length){
      const id=source.topicTaskId||source.taskRefs![0].id;
      selected=targets.some(t=>t.plan===id)?targets.filter(t=>t.plan===id):targets.filter(t=>t.anchor===id);
      if(!selected.length)return parsed.bare?undefined:reject();
      // A sticky ordinary task tab is not confirmation to resume a grant.
      if(parsed.bare&&source.topicTaskId&&!selected.some(t=>t.plan===id))return;
      explicit=true;
    }else if(source.quote){
      explicit=true;
      const q=await modelHistoryMessage(this.store,dialog,source.quote.seq);
      if(!q||q.seq===undefined||q.retiredContextReceipt)return reject();
      const genuine=await this.store.quote(dialog,source.quote.seq);
      if(!genuine||genuine.taskId!==source.quote.taskId)return reject();
      const prior=q.role==="user"?q.seq:q.replyToSeq;
      const id=prior?await this.naturalPriorGrant(owner,dialog,prior):undefined;
      const targetId=id||genuine.taskId;
      selected=targets.some(t=>t.plan===targetId)?targets.filter(t=>t.plan===targetId):targets.filter(t=>t.anchor===targetId);
      if(!selected.length)return reject();
    }else{
      let prev=await previousRsiOwnerInput(this.store,dialog,source.seq!,owner);
      // A quoted turn normally severs implicit RSI adjacency. An actual
      // host-consumed natural control receipt proves the exact quoted grant,
      // so a following bare resume may use only that specific antecedent.
      if(!prev){
        const {messages}=await this.store.messagePage(dialog,{before:source.seq,limit:32});
        for(const row of messages.reverse()){
          if(row.newTask||row.newSession||row.group)break;
          if(row.role!=="user"||row.backgroundReceipt||row.taskControlEcho)continue;
          if(row.actorId===owner&&row.quote&&row.seq&&!row.runtime&&!row.notice){
            const actual=await this.store.object<RsiNaturalReceipt>(RSI_NATURAL_TURN,rsiNaturalTurnKey(this.employeeId,owner,dialog,row.seq));
            if(actual?.acted&&actual.source===rsiNaturalSource(row))prev=row;
          }
          break;
        }
      }
      const id=prev?.seq&&await this.naturalPriorGrant(owner,dialog,prev.seq);
      if(id){
        const exact=await this.store.object<RsiNaturalReceipt>(RSI_NATURAL_TURN,rsiNaturalTurnKey(this.employeeId,owner,dialog,prev!.seq!));
        const selectedPlan=targets.find(t=>t.plan===id);
        // The last grant creation/cadence receipt is a matter reference. A
        // later sibling grant can make it ambiguous. An actual prior exact
        // control choice, by contrast, is already specific to one grant.
        selected=exact?.acted?targets.filter(t=>t.plan===id):selectedPlan?targets.filter(t=>t.matter===selectedPlan.matter&&t.anchor===selectedPlan.anchor):[];
        explicit=true;
      }
    }
    if(parsed.bare&&!explicit)return;
    const range=(selected??targets).filter(t=>t.active);
    if(parsed.bare&&parsed.action==="resume"&&!range.some(t=>t.paused))return explicit?reject():undefined;
    if(!range.length)return reject();
    const available=range.filter(t=>t.available);
    if(!available.length)return reject();
    // An unselected sibling is never auto-chosen merely because another
    // grant is paused or busy. With an exact plan ID the range is one.
    return {...base,kind:range.length===1&&available.length===1?"control":"clarify",targets:range};
  }
  async previewRsiNaturalControl(source:Message,owner:string,dialog:string){
    return this.resolveNaturalRsi(await this.state({runs:false}),owner,dialog,source);
  }
  private naturalRsiResult(action:RsiNaturalAction,label:string){
    return action==="pause"?"已暂停持续委托「"+label+"」。原委托和既有回执保留，恢复后继续原工作。":
      action==="resume"?"已恢复持续委托「"+label+"」。继续原来的工作和检查安排，不新建委托。":
      "已停止持续委托「"+label+"」。旧委托不会再运行；如需以后继续，请明确发出新的持续委托。";
  }
  async executeRsiNaturalControl(owner:string,dialog:string,seq:number,expected:RsiNaturalPreview):Promise<RsiNaturalReceipt|undefined>{
    return this.update(async s=>{
      if(!await this.naturalRsiAudience(s,owner,dialog))return;
      const source=await modelHistoryMessage(this.store,dialog,seq);
      if(!source||source.actorId!==owner||rsiNaturalSource(source)!==expected.source)return;
      const key=rsiNaturalTurnKey(this.employeeId,owner,dialog,seq);
      const replay=await this.store.object<RsiNaturalReceipt>(RSI_NATURAL_TURN,key);
      if(replay&&replay.source===expected.source)return {...replay,acted:undefined};
      const latest=await latestUserInput(this.store,dialog,!!await retiredContext(this.store,dialog));
      if(latest?.seq!==seq||latest.actorId!==owner)return;
      const fresh=await this.resolveNaturalRsi(s,owner,dialog,source);
      if(!fresh||rsiNaturalDigest(fresh)!==rsiNaturalDigest(expected))return;
      const base={source:expected.source,action:expected.action};
      let receipt:RsiNaturalReceipt;
      if(fresh.kind==="control"){
        const chosen=fresh.targets[0];
        const applied=await this.controlRsiMatterLocked(s,owner,chosen.plan,chosen.matter,chosen.token,fresh.action,{session:dialog,seq});
        if(!applied)return;
        receipt={...base,acted:true,planId:chosen.plan,text:this.naturalRsiResult(fresh.action,chosen.label)};
      }else if(fresh.kind==="clarify"){
        const id=rsiNaturalDigest([key,expected]),options=fresh.targets.filter(t=>t.available).map((target,i)=>({
          target,label:(i+1)+". "+target.label+(target.paused?"（已暂停）":""),token:rsiNaturalDigest([id,target.plan,target.token])}));
        const all=[...options,{label:"取消，不作调整",token:rsiNaturalDigest([id,"cancel"])}];
        const stored:RsiNaturalStoredDecision={owner,dialog,seq,source:expected.source,action:expected.action,expires:Date.now()+10*60_000,options:all};
        await this.store.save(RSI_NATURAL_DECISION,id,stored);
        const choice:RsiNaturalChoice={id,owner,options:all.map(({label,token})=>({label,token}))};
        receipt={...base,decisionId:id,choice,text:"请确认要"+({pause:"暂停",resume:"恢复",stop:"停止"}[fresh.action])+"哪一件持续委托。未选择前不会调整任何工作。"};
      }else receipt={...base,text:"没有调整持续委托：原委托不唯一、已停止、授权变化，或本次同时包含其他要求/条件。请单独明确操作及原事项。"};
      await this.store.save(RSI_NATURAL_TURN,key,receipt);return receipt;
    });
  }
  /** Recent human turns may supply choices, never an implicit grant. Keep
   * explicit references and conversation boundaries hard fences. */
  private async recentRsiScopes(s:EmployeeState,owner:string,dialog:string,source:Message) {
    const {messages}=await this.store.messagePage(dialog,{before:source.seq!,limit:48});
    const options:ScopeProposal[]=[];
    const active=new Set<string>();
    for(const row of messages.reverse()){
      if(row.newSession||row.newTask||row.group||row.retiredContextReceipt)break;
      if(row.role!=="user"||row.backgroundReceipt||row.taskControlEcho)continue;
      if(!cleanScopeHuman(row,owner)||row.matterReply||row.topicTaskId||row.taskRefs?.length)break;
      const rows=s.tasks.filter(t=>t.chatSource?.session===dialog&&t.chatSource.seq===row.seq&&t.creatorId===owner);
      if(rows.length!==1)continue;
      const task=rows[0];
      if(task.rsi?.kind==="plan"||s.tasks.some(p=>p.rsi?.handoff?.anchorTaskId===task.id)){
        for(const target of await this.naturalRsiTargets(s,owner,dialog,"pause",{id:task.id}))
          if(target.active)active.add("「"+target.label+"」"+(target.paused?"已暂停":"已在持续跟进"));
      }else if(scopeMode(row.text?.trim()||"")==="confirm"){
        const candidate=await this.proposeRsiScope(s,owner,dialog,source,task.id,"ensure");
        if(candidate.proposal?.kind==="confirm")options.push(candidate.proposal);
      }
      if(options.length+active.size>=3)break;
    }
    const status=[...active].join("。");
    if(options.length)return {text:status,proposal:options[0],alternatives:options.slice(1)};
    return {text:status?status+"。没有重复创建或恢复委托。":"你想持续改进哪个项目，或者跟进哪件事？直接告诉我目标就行，比如「持续改进 Vega」。"};
  }
  private async resolveScopeTurn(s:EmployeeState,owner:string,dialog:string,source:Message):Promise<{text:string;matched?:true;planId?:string;proposal?:ScopeProposal;alternatives?:ScopeProposal[]}>{
    const kind=rsiScopeTurn(source.text||"");
    const unbound={text:"还没有确认要持续跟进的目标。你可以直接说「持续改进 Vega」或告诉我具体项目。"};
    if(!kind||!await this.naturalRsiAudience(s,owner,dialog)||!cleanScopeHuman(source,owner))return {text:"没有更改持续委托：需要归属者在自己的私聊中操作。"};
    if(!s.rsiEnabled)return {text:"这个 BOT 的 RSI 开关目前关闭；未开启或恢复任何循环。"};
    if((source.matterReply&&source.topicTaskId)||source.taskRefs?.some(r=>r.id!==source.matterReply?.anchorTaskId||r.intent)||(!source.taskRefs?.length&&source.matterReply)||
       source.matterReply?.purpose&&source.matterReply.purpose!=="rsi_control")return unbound;
    const ref=source.matterReply;
    let id=ref?.anchorTaskId||source.topicTaskId;
    if(!id){
      const prev=await previousRsiOwnerInput(this.store,dialog,source.seq!,owner);
      if(!prev?.seq)return unbound;
      id=await this.naturalPriorGrant(owner,dialog,prev.seq);
      if(!id){
        const previous=await this.store.object<{source:string;plan:string}>(RSI_SCOPE_TURN,rsiNaturalTurnKey(this.employeeId,owner,dialog,prev.seq));
        if(previous?.source===rsiNaturalSource(prev))id=previous.plan;
      }
      if(!id){
        const rows=s.tasks.filter(t=>t.chatSource?.session===dialog&&t.chatSource.seq===prev.seq&&!t.rsi&&!t.schedule&&t.creatorId===owner);
        if(rows.length!==1)return kind==="ensure"&&!prev.matterReply&&!prev.topicTaskId&&!prev.taskRefs?.length
          ?this.recentRsiScopes(s,owner,dialog,source):unbound;
        id=rows[0].id;
      }
    }
    const targets=(await this.naturalRsiTargets(s,owner,dialog,"pause",{id,matter:ref?.matterId})).filter(t=>ref?t.anchor===id&&t.matter===ref.matterId:t.plan===id||t.anchor===id);
    if(ref?.purpose==="rsi_control"&&(!targets.length||ref.proof!==this.naturalSelectionProof(owner,dialog,ref,targets)))return unbound;
    if(ref&&!ref.purpose&&!await currentMatterReply(this.store,this.employeeId,owner,owner,dialog,ref))return unbound;
    if(targets.length){
      // Even a retired generation remains a fence. Do not silently resurrect
      // it, and do not choose between live sibling plans by title/order.
      const active=targets.filter(t=>t.active);
      if(active.length>1)return {matched:true,text:"这个事项有多份持续委托。请在具体委托中查看；没有新增或恢复任何循环。"};
      const t=active[0];
      if(!t)return {matched:true,text:"原持续委托已停止或失效；没有重新开启。要重新授权，请明确下达新的有范围的委托。"};
      if(t.paused)return {matched:true,planId:t.plan,text:"这项持续委托已暂停。想接着做可以直接说「恢复原委托」。"};
      const plan=s.tasks.find(p=>p.id===t.plan)!;
      const work=s.tasks.filter(w=>w.rsi?.kind==="work"&&w.rsi.planId===t.plan&&!ended(w.status));
      const waiting=work.filter(w=>["waiting","approval","review_paused"].includes(w.status)).length;
      const last=plan.rsi?.lastCheck;
      const status=work.length?"跟进中的工作有 "+work.length+" 项"+(waiting?"，其中 "+waiting+" 项等你处理":""):
        plan.scheduleStats?.activeRunId?"我正在核查最新变化":
        plan.rsi?.handoff&&!plan.rsi.handoff.releasedVersion&&plan.rsi.handoff.purpose!=="rsi_regrant"?"原工作交付后我会接着核查":
        last?.outcome==="blocked"||last?.outcome==="failed"||last?.outcome==="unknown"?"上次没能完成核实，我会自动重试":
        last?.outcome==="waiting"?"我在等外部结果，之后会再核查":
        last?.outcome==="empty"?"上次核查没有新增工作，我会继续留意":"我会按原范围核查，有进展再告诉你";
      return {matched:true,planId:t.plan,text:"已经开启自动循环。"+status+"。没有重复创建任务。"};
    }
    if(ref?.purpose||kind==="continue")return unbound;
    return this.proposeRsiScope(s,owner,dialog,source,id,kind,ref);
  }
  private async proposeRsiScope(s:EmployeeState,owner:string,dialog:string,source:Message,id:string,
    kind:"ensure"|"why",ref?:MatterReplyBinding):Promise<{text:string;proposal?:ScopeProposal}>{
    const unbound={text:"原事项已变化或没有可确认的范围。请直接告诉我想持续改进的目标。"};
    const first=s.tasks.find(t=>t.id===id)||await this.findTask(id);
    if(!first?.matterId||first.rsi||first.schedule||first.dmDispatch?.split||first.creatorId!==owner||first.chatSource?.session!==dialog||
       first.chatSource.seq>=source.seq!||ended(first.status)&&first.status!=="done"||first.status==="done"&&first.deliveryQuality==="partial")return unbound;
    const bound=await bindMatterReply(this.store,this.employeeId,owner,owner,dialog,{anchorTaskId:first.id,matterId:first.matterId});
    if(!bound||ref&&ref.proof!==bound.proof)return unbound;
    // A historical grant incarnation may no longer be in the live task set.
    // Its immutable edge is still a fence against creating a second grant.
    const historic=await this.store.one("SELECT id FROM objects WHERE kind=? AND JSON_EXTRACT(data,'$.employee')=? AND JSON_EXTRACT(data,'$.handoff.matterId')=? LIMIT 1",RSI_MATTER_GRANT,this.employeeId,bound.matterId);
    if(historic)return {text:"原事项已有持续委托记录，但当前授权无法核实；没有新增或恢复循环。"};
    const prior=await modelHistoryMessage(this.store,dialog,first.chatSource.seq),scopeText=prior?.text?.trim();
    if(!prior||!scopeText||!cleanScopeHuman(prior,owner)||prior.matterReply||prior.topicTaskId||prior.taskRefs?.length)return unbound;
    const mode=scopeMode(scopeText);
    if(!mode)return {text:"找到了原事项，但没有能核实的单一工作范围。直接告诉我希望持续改进的项目和目标就行。"};
    if(kind==="why")return {text:mode==="confirm"?"原事项能找到，但已登记的是单次工作，不是持续委托。你可以直接说「持续改进」，我会在这里展示范围供你确认。":"找到了你对原事项的持续要求，但没有对应的有效循环记录。回复「开启自动循环」可以沿用原范围；这次询问没有启动任务。"};
    return {text:"",proposal:{kind:mode,source:rsiNaturalSource(source),origin:{anchorTaskId:bound.anchorTaskId,matterId:bound.matterId,proof:bound.proof,session:dialog,sourceSeq:first.chatSource.seq,context:{scopeText,scopeMode:mode}}}};
  }
  async previewScopeTurn(owner:string,dialog:string,source:Message){return this.resolveScopeTurn(await this.state({runs:false}),owner,dialog,source);}
  private async registerScopePlan(s:EmployeeState,owner:string,dialog:string,source:Message,proposal:ScopeProposal){
    const key=rsiCadenceTurnKey(this.employeeId,owner,dialog,source.seq!);
    assert(!await this.store.object("rsi-owner-turn",key),"本次原始委托已经使用");
    const plan=await this.addRsiPlan(s,source.text!.trim(),"chat",Date.now(),{session:dialog,seq:source.seq!},proposal.origin);
    assert(plan.chatSource?.session===dialog&&plan.chatSource.seq===source.seq&&await readRsiMatterGrant(this.store,this.employeeId,owner,plan),"原事项绑定已变化，未创建持续委托");
    await this.store.save("rsi-owner-turn",key,{planId:plan.id});
    return plan;
  }
  async acceptScopeTurn(owner:string,dialog:string,source:Message,expected:Awaited<ReturnType<Employee["previewScopeTurn"]>>):Promise<{text:string;choice?:RsiNaturalChoice;acted?:true;planId?:string}>{
    return this.update(async s=>{
      const latest=await latestUserInput(this.store,dialog,!!await retiredContext(this.store,dialog));
      const original=await modelHistoryMessage(this.store,dialog,source.seq!);
      const changed={text:"原事项或授权已变化，未开启自动循环。"};
      if(!original||!latest||latest.seq!==source.seq||latest.actorId!==owner||rsiNaturalSource(original)!==rsiNaturalSource(source))return changed;
      const fresh=await this.resolveScopeTurn(s,owner,dialog,original);
      if(rsiNaturalDigest(fresh)!==rsiNaturalDigest(expected))return changed;
      const p=fresh.proposal,key=rsiNaturalTurnKey(this.employeeId,owner,dialog,source.seq!);
      if(!p){
        if(fresh.planId&&rsiScopeTurn(original.text||"")==="ensure")await this.store.save(RSI_SCOPE_TURN,key,{plan:fresh.planId,source:rsiNaturalSource(original)});
        return {text:fresh.text};
      }
      if(p.kind==="prior"){
        const task=await this.registerScopePlan(s,owner,dialog,original,p);
        return {text:"已沿用你在原事项明确给出的持续范围，完成当前工作后自动复查；有新工作就续做，没有就不打扰。",acted:true as const,planId:task.id};
      }
      const choices=[p,...(fresh.alternatives||[])];
      const keys=choices.map(q=>scopeDecisionKey(this.employeeId,owner,dialog,source.seq!,q));
      const id=choices.length===1?keys[0]:rsiNaturalDigest(keys);
      const options=choices.map((_,i)=>({label:choices.length===1?"按这个范围开启自动循环":"持续跟进第 "+(i+1)+" 项",
        token:rsiNaturalDigest([keys[i],"authorize"])}));
      options.push({label:"暂不开启",token:rsiNaturalDigest([id,"cancel"])});
      if(!await this.store.object(RSI_NATURAL_DECISION,id))
        await this.store.save(RSI_NATURAL_DECISION,id,{owner,dialog,seq:source.seq!,source:p.source,action:"scope",scope:p,
          alternatives:fresh.alternatives,expires:Date.now()+10*60_000,options} satisfies RsiNaturalStoredDecision);
      const list=choices.map((q,i)=>(choices.length===1?"":(i+1)+". ")+q.origin.context.scopeText).join("\n\n");
      const question=choices.length===1?"这件事此前只授权了单次工作。要按以下原范围持续跟进吗？":"你想让我持续跟进哪一项？";
      return {choice:{owner,id,options},text:(fresh.text?fresh.text+"。\n\n":"")+question+"\n\n"+list+
        "\n\n我会接着已有结果找改进点，逐项验证。有进展再告诉你。不继承一次性的推送、合入或对外操作授权。"};
    });
  }
  /** The model may request a card. It cannot submit text, pick an old
   * target, or authorize a goal. Only a click on the original DM can do so. */
  private async currentRsiGoal(s:EmployeeState,owner:string,dialog:string,seq:number,source:string){
    if(!s.rsiEnabled||!await this.naturalRsiAudience(s,owner,dialog))return;
    const latest=await latestUserInput(this.store,dialog,!!await retiredContext(this.store,dialog));
    if(!latest||latest.seq!==seq||!cleanScopeHuman(latest,owner)||latest.topicTaskId||latest.matterReply||
      latest.taskRefs?.length||rsiNaturalSource(latest)!==source)return;
    const text=latest.text?.trim();
    if(!text||text.length>2000||!/(持续|反复|长期|一直|不断|循环|每轮|每批|做完|接着|盯着|自主|keep |continuously)/iu.test(text))return;
    if(s.tasks.some(t=>t.chatSource?.session===dialog&&t.chatSource.seq===seq ||
      t.rsi?.kind==="plan"&&t.text===text&&!ended(t.status)))return;
    if(await this.store.object("rsi-owner-turn",rsiCadenceTurnKey(this.employeeId,owner,dialog,seq)))return;
    return {text,id:rsiNaturalDigest(["rsi-goal",this.employeeId,owner,dialog,seq,source])};
  }
  async offerRsiGoal(owner:string,dialog:string,original:Message){
    const seq=original.seq!,source=rsiNaturalSource(original);
    return this.update(async s=>{
      const goal=await this.currentRsiGoal(s,owner,dialog,seq,source);
      if(!goal)return {text:"没有新开持续委托。请说明希望长期跟进的具体目标和限制。"};
      const {id,text}=goal;
      const options=[{label:"确认按原文持续推进",token:rsiNaturalDigest([id,"authorize"])},
        {label:"暂不开启",token:rsiNaturalDigest([id,"cancel"])}];
      if(!await this.store.object(RSI_NATURAL_DECISION,id))
        await this.store.save(RSI_NATURAL_DECISION,id,{owner,dialog,seq,source,action:"goal",options,expires:Date.now()+10*60_000} satisfies RsiNaturalStoredDecision);
      return {choice:{id,owner,options},text:"要我按这条要求持续推进吗？\n\n"+text+
        "\n\n我会根据每轮结果决定下一步，等待时让出资源。推送、合入、发布等操作仍需单独授权。"};
    });
  }
  private async confirmRsiGoal(s:EmployeeState,d:RsiNaturalStoredDecision,id:string,token:string){
    const {owner,dialog,seq}=d;
    const goal=await this.currentRsiGoal(s,owner,dialog,seq,d.source);
    if(!goal||goal.id!==id)return;
    const card=await this.store.findMessage(dialog,"$.rsiNaturalChoice.id",id,m=>m.role==="assistant"&&m.replyToSeq===seq);
    const option=card?.rsiNaturalChoice?.options.find(o=>o.token===token);
    const accept=token===rsiNaturalDigest([id,"authorize"]);
    if(!card||!option||card.rsiNaturalChoice?.owner!==owner||card.rsiNaturalChoice?.resolved||
      !accept&&token!==rsiNaturalDigest([id,"cancel"]))return;
    const text=accept?"已开启持续跟进。我会先核对现状，按目标逐项推进和验证。":"没有开启持续跟进。";
    const plan=accept?await this.addRsiPlan(s,goal.text,"chat",Date.now(),{session:dialog,seq}):undefined;
    if(plan){
      assert(plan.chatSource?.session===dialog&&plan.chatSource.seq===seq&&await readRsiMatterGrant(this.store,this.employeeId,owner,plan),"委托已变化");
      await this.store.save("rsi-owner-turn",rsiCadenceTurnKey(this.employeeId,owner,dialog,seq),{planId:plan.id});
    }
    d.selected={token,text,planId:plan?.id};
    await this.store.save(RSI_NATURAL_DECISION,id,d);
    return this.finishRsiChoice(dialog,owner,card,id,option.label,text);
  }
  private async confirmScopeDecision(s:EmployeeState,d:RsiNaturalStoredDecision,decisionId:string,optionToken:string){
    const {owner,dialog,seq,scope:p}=d;
    if(!p)return;
    const choices=[p,...(d.alternatives||[])];
    const keys=choices.map(q=>scopeDecisionKey(this.employeeId,owner,dialog,seq,q));
    if(choices.some(q=>q.kind!=="confirm")||(keys.length===1?keys[0]:rsiNaturalDigest(keys))!==decisionId)return;
    const option=d.options.find(o=>o.token===optionToken);
    const selected=keys.findIndex(k=>rsiNaturalDigest([k,"authorize"])===optionToken);
    if(!option||selected<0&&optionToken!==rsiNaturalDigest([decisionId,"cancel"]))return;
    const [source,latest,card]=await Promise.all([modelHistoryMessage(this.store,dialog,seq),latestUserInput(this.store,dialog,!!await retiredContext(this.store,dialog)),
      this.store.findMessage(dialog,"$.rsiNaturalChoice.id",decisionId,m=>m.role==="assistant"&&m.replyToSeq===seq)]);
    if(!source||source.actorId!==owner||latest?.seq!==seq||latest.actorId!==owner||rsiNaturalSource(source)!==d.source||!card?.rsiNaturalChoice?.options.some(o=>o.token===optionToken))return;
    const fresh=await this.resolveScopeTurn(s,owner,dialog,source);
    if(!fresh.proposal||rsiNaturalDigest([fresh.proposal,...(fresh.alternatives||[])])!==rsiNaturalDigest(choices))return;
    const accepted=selected>=0;
    const text=accepted?"已在原事项开启自动循环。按确认的范围复查，有新工作就续做，没有就不打扰。":"没有开启自动循环，原事项保持不变。";
    // Same writer transaction as grant formation; the scheduler must be able
    // to read back a real confirmation before releasing a completed origin.
    d.selected={token:optionToken,text};await this.store.save(RSI_NATURAL_DECISION,decisionId,d);
    if(accepted){
      // Dispatch revalidates the exact selected scope, never its siblings.
      const proposal=choices[selected], key=keys[selected];
      if(key!==decisionId)await this.store.save(RSI_NATURAL_DECISION,key,{...d,scope:proposal,alternatives:undefined});
      const plan=await this.registerScopePlan(s,owner,dialog,source,proposal);
      d.selected.planId=plan.id;
      await this.store.save(RSI_NATURAL_DECISION,decisionId,d);
    }
    return this.finishRsiChoice(dialog,owner,card,decisionId,option.label,text);
  }
  private async finishRsiChoice(dialog:string,owner:string,card:Message,decisionId:string,label:string,text:string){
    const settled=await this.store.resolveRsiChoiceCard(dialog,card.seq!,decisionId,owner);
    const confirmation=await this.store.append(dialog,{role:"user",actorId:owner,taskControlEcho:true,text:"已确认："+label});
    const answer=await this.store.append(dialog,{role:"assistant",text,replyToSeq:confirmation.seq});
    this.store.afterCommit(()=>{this.runtime.emit("message_end",settled,dialog);this.runtime.emit("message_end",confirmation,dialog);this.runtime.emit("message_end",answer,dialog);});
    return {ok:true as const,text};
  }
  async confirmRsiNaturalControl(owner:string,dialog:string,decisionId:string,optionToken:string){
    return this.update(async s=>{
      if(!await this.naturalRsiAudience(s,owner,dialog))return;
      const decision=await this.store.object<RsiNaturalStoredDecision>(RSI_NATURAL_DECISION,decisionId);
      if(!decision||decision.owner!==owner||decision.dialog!==dialog)return;
      if(decision.selected)return decision.selected.token===optionToken?{ok:true as const,text:decision.selected.text,duplicate:true}:undefined;
      if(decision.expires<Date.now())return;
      if(decision.action==="goal")return this.confirmRsiGoal(s,decision,decisionId,optionToken);
      if(decision.action==="scope")return this.confirmScopeDecision(s,decision,decisionId,optionToken);
      const choice=await this.store.findMessage(dialog,"$.rsiNaturalChoice.id",decisionId,m=>m.role==="assistant"&&m.replyToSeq===decision.seq);
      const latest=await latestUserInput(this.store,dialog,!!await retiredContext(this.store,dialog));
      const original=await modelHistoryMessage(this.store,dialog,decision.seq);
      const turnKey=rsiNaturalTurnKey(this.employeeId,owner,dialog,decision.seq);
      const turn=await this.store.object<RsiNaturalReceipt>(RSI_NATURAL_TURN,turnKey);
      const option=decision.options.find(o=>o.token===optionToken);
      if(!option||!choice?.rsiNaturalChoice?.options.some(o=>o.token===optionToken)||!original||latest?.seq!==decision.seq||latest.actorId!==owner||
        rsiNaturalSource(original)!==decision.source||turn?.decisionId!==decisionId||turn.source!==decision.source)return;
      const target=option.target;
      let text="已取消，没有调整任何持续委托。";
      if(target){
        const current=(await this.naturalRsiTargets(s,owner,dialog,decision.action)).find(t=>t.plan===target.plan);
        if(!current?.available||rsiNaturalDigest(current)!==rsiNaturalDigest(target))return;
        const applied=await this.controlRsiMatterLocked(s,owner,target.plan,target.matter,target.token,decision.action,{session:dialog,seq:decision.seq});
        if(!applied)return;
        text=this.naturalRsiResult(decision.action,target.label);
      }
      decision.selected={token:optionToken,text,...(target&&{planId:target.plan})};
      await this.store.save(RSI_NATURAL_DECISION,decisionId,decision);
      await this.store.save(RSI_NATURAL_TURN,turnKey,{...turn,choice:undefined,...(target&&{acted:true,planId:target.plan}),text});
      const settled=await this.store.resolveRsiChoiceCard(dialog,choice.seq!,decisionId,owner);
      const confirmation=await this.store.append(dialog,{role:"user",actorId:owner,taskControlEcho:true,text:"已确认："+option.label});
      const answer=await this.store.append(dialog,{role:"assistant",text,replyToSeq:confirmation.seq});
      this.store.afterCommit(()=>{this.runtime.emit("message_end",settled,dialog);this.runtime.emit("message_end",confirmation,dialog);this.runtime.emit("message_end",answer,dialog);});
      return {ok:true as const,text};
    });
  }
  private pauseRsiChild(task:Task){
    if(task.rsi&&(task.status==="running"||task.backgroundWait||this.busy.has(task.id)))task.rsi.reconcileAfterPause=true;
    if(task.status==="running"){
      task.status="queued";
      task.nextCheckAt=0;
      task.queueReason="持续委托已暂停；恢复时先核对已发出的操作及原有回执，不重放。";
    }
    const suspended=this.suspensions.get(task.id);
    const sessions=[this.busy.get(task.id)?.session,task.workSession,task.computerSession,task.backgroundWait?.session].filter((id):id is string=>!!id);
    if(task.backgroundWait)delete task.backgroundWait;
    this.store.afterCommit(()=>{
      if(suspended)this.cancelSuspension(task.id,suspended.session,"持续委托已暂停");
      if(this.busy.has(task.id)){
        this.sleepCancelledTasks.add(task.id);
        for(const sid of new Set(sessions))this.runtime.cancel(sid,"持续委托已暂停");
      }
      if(sessions.length)void this.runtime.cleanupTaskBackground?.(sessions,"持续委托已暂停");
      this.releaseWorkspace(task.id,false,undefined,true);
    });
  }
  private async assertRsiPlanOwner(profile: EmployeeProfile, audit?: ScheduleAuditActor) {
    assert(!!profile.ownerId && audit?.actorId === profile.ownerId &&
      (audit.source === "ui_control" || audit.source === "ui_schedule" ||
        (audit.source === "model_chat" && audit.sessionId === profile.chatSession)),
      "只有 BOT 归属者可以调整持续委托");
    if (audit.source === "model_chat") {
      const ref = audit.requirementSource;
      const msg = ref && ref.session === profile.chatSession && ref.seq && await this.store.message(ref.session, ref.seq);
      assert(msg && msg.role === "user" && msg.actorId === profile.ownerId && !msg.group, "需要主人在自己会话中的原始指令");
    }
  }
  private fenceRsiChild(task: Task, now: number) {
    const result = task.result;
    this.stopTask(task, now, true);
    task.finishedAt ||= now;
    // Preserve actual work already recorded, including drafts, source receipts and shared-step refs.
    task.result = result || "持续委托已停止或授权已失效；已发生的操作没有回滚。";
  }
  private retireRsiScope(s: EmployeeState, plan: Task, now: number): string[] {
    if (plan.rsi?.kind !== "plan") return [];
    if (plan.rsi.source === "principles" && s.ownerId && plan.text === s.instruction?.trim())
      s.rsiStoppedScope = this.rsiScopeKey(s.ownerId, plan.text);
    const stopped: string[] = [];
    for (const child of s.tasks) if (child.id !== plan.id && child.rsi?.planId === plan.id && !ended(child.status)) {
      this.fenceRsiChild(child, now);
      stopped.push(child.id);
    }
    return stopped;
  }
  // The initial claim is durable across waits, user answers and restarts.
  // The snapshot is never an extra permission or a per-tool precondition.
  async startObservedWork(taskId:string,frame:ObservationFrame) {
    const checkedAt=performance.now();
    return this.update(async s=>{
      const work=this.task(s,taskId),plan=this.task(s,frame.plan);
      const check=work.rsi?.discovery;
      assert(check?.state==="queued"&&work.rsi?.kind==="work"&&work.rsi.planId===plan.id&&
        work.workSession===frame.session&&work.status==="running"&&this.busy.has(taskId),"当前工作已变化");
      await this.assertRsiDispatch(taskId,frame.session,s.ownerId,plan.id);
      if(check.digest===frame.content&&performance.now()-checkedAt<=2000&&
          frame.revision===(work.revision||0)&&frame.scope===observationScope(plan,work,s.tasks)){
        check.state="started";
        return true;
      }
      // Preserve the audit record. No model or effect ran, so this selection
      // is not a handled object. The normal work transition wakes its plan.
      check.state="stale";
      work.status="cancelled";
      work.finishedAt=Date.now();
      work.nextCheckAt=0;
      work.silent=true;
      work.delivered=false;
      work.result="启动前来源或委托已变化，未执行，将按原委托重新核对。";
      return false;
    });
  }
  /** Commit the observation, work edge and schedule in the existing writer.
   * Losing the provider response after commit must never dispatch it again. */
  async commitObservation(taskId:string,frame:ObservationFrame,input:Observation,refresh:()=>Promise<ObservationFrame>) {
    // External reads must complete outside Store.transaction. Never resolve a
    // positional ref against new data the observer did not see.
    const verified=await refresh(),verifiedAt=performance.now();
    const matches=verified.session===frame.session&&verified.revision===frame.revision&&
      snapshotOf(verified)===snapshotOf(frame);
    return this.update(async s=>{
      const scan=this.task(s,taskId),plan=this.task(s,frame.plan),owner=s.ownerId,now=Date.now();
      const session=await this.store.session(frame.session);
      assert(owner&&scan.rsi?.kind==="scan"&&scan.rsi.observationV1&&scan.rsi.planId===plan.id&&
        scan.workSession===frame.session&&scan.scheduleTemplateId===plan.id&&session.taskId===taskId&&
        session.employeeId===this.employeeId&&session.ownerId===owner&&session.rsiGrant===plan.id&&
        !session.phaseRole&&!session.readOnly&&!session.relayComputer&&!session.groupId&&
        currentRsiPlan(plan,scan,owner,s.instruction)&&s.rsiEnabled&&!s.sleeping&&!rsiPaused(plan)&&
        await ownerRsiPresentation(this.store,this.employeeId,owner,plan),"持续委托归属已变化");
      if(scan._statsCounted&&scan.status==="done")return {value:{recorded:true},stop:true};
      await this.assertRsiDispatch(taskId,frame.session,owner,plan.id);
      assert(this.busy.has(taskId)&&plan.scheduleStats?.activeRunId===taskId,"当前核查已结束");
      if(scan.supplementPending||frame.revision!==(scan.revision||0)||frame.amendment!==(plan.rsi?.amendment||0)){
        // The old frame cannot authorize work for the new priority. Keep
        // the same scan, refresh its sources and never retry the stale tool.
        scan.status="queued";
        scan.nextCheckAt=0;
        return {value:{recorded:false},stop:true};
      }
      // If the writer itself was busy, discard the now-old read instead of
      // widening the external check/use window by the entire queue delay.
      const changed=!matches||performance.now()-verifiedAt>2000||verified.scope!==observationScope(plan,scan,s.tasks);
      if(changed&&!scan.rsi.refreshed){
        scan.rsi.refreshed=true;
        scan.status="queued";scan.nextCheckAt=0;
        delete plan.rsi!.quietSource;
        return {value:{recorded:false},stop:true};
      }
      const work=observationHistory(plan,s.tasks);
      const result=resolveObservation(changed?{decision:"unavailable",reason:"来源连续变化，稍后重新核对"}:input,verified,work);
      if(!changed)rememberLegacyRows(plan,work,verified);
      if(result.basis){
        if(rsiWorkPending(s.tasks,plan)||rsiFull(s.tasks)||s.tasks.filter(t=>!ended(t.status)).length>=100){
          result.note={state:"review",observation:"已有工作在处理或暂时无可用名额",next:"等可用名额后核查"};
        }else{
          const {row,...basis}=result.basis,taskId=id("t"),execution=clone(scan.execution!);
          const identity=[basis.resource,basis.object,basis.version];
          if(row)identity.push(row);
          const goal=input.goal?.trim()||plan.text;
          const project=basis.project||projectFor(plan,goal,true);
          const workspace=this.resolveTaskWorkspace(s,{taskId:project?projectWorkspace(plan.id,project):taskId,execution});
          const task:Task={
            id:taskId,employeeId:this.employeeId,creatorId:owner,owner:clone(scan.owner),tag:scan.tag,
            status:"queued",createdAt:now,nextCheckAt:0,proactive:true,plan:[],progress:[],
            origin:scan.id,chatSource:scan.chatSource,spawnedFromScheduleTemplateId:plan.id,spawnDepth:1,
            profile:"lightweight",...(project&&{workKind:"coding" as const}),execution,deviceOnly:scan.deviceOnly,
            cwd:workspace.cwd,workspaceId:workspace.workspaceId,text:goal,answer:scan.answer,
            key:"rsi:"+plan.id+":"+createHash("sha256").update(JSON.stringify(identity)).digest("hex"),
            rsi:{kind:"work",source:scan.rsi.source,planId:plan.id,observationV1:true,basis,project,
              ...(verified.content&&{discovery:{digest:verified.content,row,state:"queued" as const}}),
              amendment:frame.amendment,pendingQuestion:result.question,
              objective:{reason:input.reason.trim(),acceptance:input.acceptance?.trim()||"按用户的明确选择核实并交付"}}
          };
          await matterForNewTask(this.store,this.employeeId,owner,task,undefined,undefined);
          await bindRsiMatterWork(this.store,this.employeeId,owner,task,plan,scan,s.instruction);
          assert(await this.store.object(RSI_MATTER_WORK,taskId),"无法核对工作归属");
          s.tasks.push(task);
          scan.rsi.basis=basis;
        }
      }
      scan.status="done";scan.silent=true;scan.delivered=false;scan.finishedAt=now;
      scan.result=scan.summary=result.note.observation;
      scan.rsi.checkpoint=result.note;
      const state=result.note.state;
      if(verified.complete&&!verified.missing&&!verified.omitted&&(state==="idle"||state==="waiting"))
        plan.rsi!.quietSource={snapshot:snapshotOf(verified),decision:state==="idle"?"idle":"wait",source:input.source};
      else delete plan.rsi!.quietSource;
      const {pruneSessions}=this.syncTemplateFromChild(s,scan,now);
      this.store.afterCommit(()=>{
        for(const sid of pruneSessions){
          void this.store.deleteSession(sid).catch(()=>{});
          void this.store.remove(TASK_BRIEF_KIND,sid).catch(()=>{});
        }
      });
      return {value:{recorded:true},stop:true};
    });
  }
  async recordRsiCheckpoint(taskId:string, sessionId:string, note:RsiCheckpoint) {
    return this.updateTask(taskId, async task => {
      const session = await this.store.session(sessionId);
      assert(task.rsi?.kind === "scan" && !task.rsi.observationV1 && task.workSession === sessionId && session.taskId === taskId &&
        session.employeeId === this.employeeId && session.rsiGrant === task.rsi.planId &&
        !session.readOnly && !session.phaseRole && !session.relayComputer, "仅当前巡查主会话可记录下一步");
      await this.assertRsiDispatch(taskId, sessionId, session.ownerId, session.rsiGrant);
      const observation = note.observation.trim(), next = note.next.trim();
      assert(observation && next && observation.length <= 400 && next.length <= 240 &&
        ["review","waiting","idle","blocked"].includes(note.state), "请简述实际观察和下一步核查对象");
      assert(note.afterMinutes === undefined || (note.state === "waiting" && Number.isSafeInteger(note.afterMinutes)
        && note.afterMinutes >= 2 && note.afterMinutes <= 120), "仅等待外部条件时可预估 2 到 120 分钟");
      assert(note.focus===undefined || typeof note.focus==="string" && note.focus.trim() && note.focus.length<=400,"请简述当前目标差距");
      task.rsi.checkpoint = {focus:note.focus?.trim(),state:note.state, observation, next, afterMinutes:note.afterMinutes};
      return {value:{ok:true},stop:true};
    }, {notify:false,schedule:false});
  }
  async rsiWatch(taskId:string,sessionId:string,req:WatchRequest) {
    return this.updateTask(taskId,async task=>{
      const session=await this.store.session(sessionId);
      assert(task.rsi?.kind==="work" && task.workSession===sessionId && session.taskId===taskId &&
        session.employeeId===this.employeeId && !session.phaseRole && !session.readOnly && !session.relayComputer &&
        !task.supplementPending && !task.backgroundWait && task.rsiBatch?.phase!=="leader","仅当前工作主会话可等待 PR");
      await this.assertRsiDispatch(taskId,sessionId,session.ownerId,session.rsiGrant);
      const plan=await this.findTask(task.rsi.planId);
      const scope=[plan?.text,plan?.rsi?.handoff?.context?.scopeText].join("\n");
      const rows=(await this.store.sharedMessages(sessionId)).rows;
      const w=watchRequest(req,scope,rows,Math.max(task.cycleBoundarySeq||0,session.checkpointSeq||0),sessionId,task.revision||0,task.rsi.watch);
      task.rsi.watch=w;
      task.status="deferred";
      task.nextCheckAt=Date.now()+15000;
      return {value:{ok:true,phase:w.phase,commit:w.commit},stop:true};
    },{notify:false,schedule:true});
  }
  private async pollRsiWork(task:Task){
    const w=task.rsi!.watch!;
    const stale=(t:Task)=>t.supplementPending || w.session!==t.workSession || (t.revision||0)!==w.revision;
    const next=stale(task) ? undefined : await pollWatch(w);
    return this.updateTask(task.id,async current=>{
      if(current.status!=="running" || !current.rsi ||
         JSON.stringify(current.rsi.watch)!==JSON.stringify(w))return false;
      if(!next || stale(current)){
        current.rsi.watch={...w,status:"changed",note:"要求或会话变化，原观察已失效，请核对新范围"};
        return true;
      }
      await this.assertRsiDispatch(task.id,w.session,task.creatorId,task.rsi!.planId);
      current.rsi.watch=next;
      if(next.status!=="pending")return true;
      current.status="deferred";
      current.nextCheckAt=Date.now()+watchDelay(next);
      return false;
    },{notify:false,schedule:true});
  }
  async rsiBatch(taskId: string, sessionId: string, req: any) {
    return this.store.transaction(async () => {
      const s = await loadTaskRows(this.store, this.employeeId, await this.profile(), "tick") as EmployeeState;
      const task = s.tasks.find(t => t.id === taskId);
      assert(s.rsiEnabled && !s.sleeping && task?.rsi?.kind === "work" && task.status === "running" &&
        task.workSession === sessionId && !task.group && taskCreator(task, s.ownerId) === s.ownerId &&
        !task.supplementPending && !task.backgroundWait, "仅当前有效的 RSI 工作任务可协调公共操作");
      const session = await this.store.session(sessionId);
      assert(session.employeeId === this.employeeId && session.taskId === taskId && session.ownerId === s.ownerId &&
        !session.phaseRole && !session.readOnly && !session.relayComputer, "须由任务自己的主工作会话处理");
      await this.assertRsiDispatch(taskId, sessionId, session.ownerId);
      const value = await applyRsiBatch(this.store, s.tasks, task, session, req, Date.now());
      await this.saveTaskRows(s);
      this.store.afterCommit(() => { void this.emitChanged(); this.schedule(); });
      return { value, stop: !!task.rsiParked };
    });
  }
  private async saveTaskRows(s: EmployeeProfile) {
    await recordRsiLastCheck(this.store,this.employeeId,s.ownerId,(s as EmployeeState).tasks||[]);
    for(const task of ((s as EmployeeState).tasks||[])) if(task.pendingDeliveryReview)await this.retireLegacyDeliveryJob(task,s.ownerId);
    const { moved, removed } = await saveRows(this.store, this.employeeId, s, (task) => !ended(task.status));
    for (const plan of [...moved.filter(t => ended(t.status)), ...removed]) {
      const origin = plan.rsi?.handoff;
      if (plan.rsi?.kind === "plan" && origin && !origin.releasedVersion)
        await this.store.remove(this.receiptWaitKind(origin.anchorTaskId), plan.id);
    }
    for (const task of removed) { await removeDeliveryVersions(this.store, task as Task); await this.store.remove(ADAPTIVE_REVIEW_KIND,task.id); }
    const finished = moved.filter((task) => taskTabsFinished(task.status));
    if (finished.length) this.store.afterCommit(() => { for (const task of finished) this.runtime.taskFinished?.(task.id); });
    const groups = new Set([...moved, ...removed].map((task) => task.group?.groupId).filter(Boolean) as string[]);
    if (groups.size) this.store.afterCommit(() => { for (const id of groups) this.runtime.groups?.changed(id); });
  }
  /**
   * Shared BOTs publish progress to the creator, and conclusions and questions to current members.
   * Unmigrated groups and personal BOTs retain their original delivery paths.
   */
  /** Publish an authoritative, current host question (not a generic chat
   * notice). Validate and publish within the same writer; a late callback
   * must not make an already answered/replaced request look newly pending. */
  async publishCurrentAttentionNotice(chatSession: string | undefined, group: Task["group"] | undefined, message: Message, wake: boolean): Promise<boolean> {
    if(group)return this.toChat(chatSession,group,message,wake);
    const ref=message.tasks?.length===1?message.tasks[0]:undefined;
    if(message.role!=="assistant"||!message.delivery||!message.taskNoticeId||!ref||
       (ref.status!=="waiting"&&ref.status!=="approval"))return true;
    const kind=ref.status;
    return this.store.transaction(async()=>{
      const row=await this.store.employeeTask(ref.id),task=row?.employee===this.employeeId?row.task as Task:undefined;
      if(!task||task.group||task.status!==kind||message.topicTaskId&&message.topicTaskId!==task.id||
        message.taskNoticeId!==taskNoticeId(this.employeeId,task,kind)||
        kind==="waiting"&&message.decisionSeq!==undefined&&message.decisionSeq!==task.attentionSeq)return true;
      return this.toChat(chatSession,group,message,wake);
    });
  }
  async toChat(chatSession: string | undefined, group: Task["group"] | undefined, message: Message, wake: boolean, onSaved?:(row:Message,recipient:string)=>Promise<void>): Promise<boolean> {
    const id = message.topicTaskId || (message.tasks?.length === 1 ? message.tasks[0].id : undefined);
    const row = id && await this.store.employeeTask(id);
    if (!group) {
      const proof=row && row.employee===this.employeeId && row.task.novaVerify;
      if (proof?.groupId) {
        const code=message.conclusion==="success"?"finished":message.conclusion==="failed"?"failed":
          message.tasks?.[0]?.status==="waiting" || message.tasks?.[0]?.status==="approval" ? "waiting" : undefined;
        if (code && row) await this.runtime.groups?.novaVerificationNotice?.(proof.groupId,row.task.owner.token,this.employeeId,id!,
          {repo:proof.repo,sha:proof.sha,code},proof.configId);
        return true; // Even if membership was removed, never fall back to private-chat delivery.
      }
    }
    const task = row && row.employee === this.employeeId ? row.task as Task : undefined;
    const status = message.tasks?.[0]?.status || task?.status;
    const broadcast = !!(message.conclusion || message.delivery || status === "review_paused" ||
      (!message.progress && !message.stepOutput && status && ["failed", "approval", "waiting"].includes(status)));
    if (task && await routeSharedNotice(this, task, message, broadcast, async (session, ownQuote) => {
      await this.store.publishTaskNotice(session, message, async () => {
        const saved = await this.store.append(session, { ...message, topicTaskId: task.id, ...(!ownQuote && { quote: undefined, replyToSeq: undefined }) });
        if(onSaved)await onSaved(saved,session);
        this.store.afterCommit(() => this.runtime.message?.(this.employeeId, session, saved));
        this.store.afterCommit(() => this.runtime.emit(message.role === "user" ? "user" : "message_end", saved, session));
      });
    })) {
      this.store.afterCommit(() => this.runtime.emit("employee_changed", { employeeId: this.employeeId }));
      return true;
    }
    if (!(group && await this.runtime.groups?.post(group, this.employeeId, message, wake))) {
      if (!chatSession) return false;
      const topicTaskId = message.topicTaskId ?? (message.tasks?.length === 1 ? message.tasks[0].id : undefined);
      const published = await this.store.publishTaskNotice(chatSession, message, async () => {
        const saved = await this.store.append(chatSession, { ...message, ...(topicTaskId ? { topicTaskId } : {}) });
        if(onSaved)await onSaved(saved,chatSession);
        this.store.afterCommit(() => this.runtime.message?.(this.employeeId, chatSession, saved));
        this.store.afterCommit(() => this.runtime.emit(message.role === "user" ? "user" : "message_end", saved, chatSession));
        return true;
      });
      if (!published) return true;
    }
    this.store.afterCommit(() => this.runtime.emit("employee_changed", { employeeId: this.employeeId }));
    return true;
  }
  /** Insert or update an indexed task notice row in place (group chat or DM). */
  private async upsertNoticeToChat(
    chatSession: string | undefined,
    task: Task,
    noticeId: string,
    build: (existing?: Message) => Message | null | undefined,
    wake: boolean,
    notice?: { message: Message; broadcast: boolean; onSaved?:(message:Message,session:string)=>Promise<void> },
  ): Promise<boolean> {
    if (task.novaVerify?.groupId) return true;
    if (await routeSharedNotice(this, task, { role: "assistant", ...notice?.message, taskNoticeId: noticeId }, !!notice?.broadcast, async (session, ownQuote) => {
      const result = await this.store.upsertTaskNotice(session, noticeId, existing => {
        const next = build(existing);
        return next && { ...next, topicTaskId: task.id, ...(!ownQuote && { quote: undefined, replyToSeq: undefined }) };
      });
      if (!result) return;
      await notice?.onSaved?.(result.row,session);
      if (!result.updated) this.store.afterCommit(() => this.runtime.message?.(this.employeeId, session, result.row));
      this.store.afterCommit(() => this.runtime.emit("message_end", result.row, session));
    })) {
      this.store.afterCommit(() => this.runtime.emit("employee_changed", { employeeId: this.employeeId }));
      return true;
    }
    const group = task.group;
    const postedGroup = group && this.runtime.groups?.upsertPost
      ? await this.runtime.groups.upsertPost(group, this.employeeId, noticeId, build, wake)
      : false;
    if (!postedGroup) {
      if (!chatSession) return false;
      const result = await this.store.upsertTaskNotice(chatSession, noticeId, (existing) => {
        const next = build(existing);
        if (!next) return undefined;
        const topicTaskId = next.topicTaskId ?? (next.tasks?.length === 1 ? next.tasks[0].id : undefined);
        return { ...next, ...(topicTaskId ? { topicTaskId } : {}) };
      });
      if (!result) return true;
      const { row: saved, updated } = result;
      await notice?.onSaved?.(saved,chatSession);
      if (!updated) this.store.afterCommit(() => this.runtime.message?.(this.employeeId, chatSession, saved));
      this.store.afterCommit(() => this.runtime.emit(saved.role === "user" ? "user" : "message_end", saved, chatSession));
    }
    this.store.afterCommit(() => this.runtime.emit("employee_changed", { employeeId: this.employeeId }));
    return true;
  }
  /** Publish a real host delivery. Private snapshots are never chat messages. */
  private async publishFinalDeliveryToChat(
    chatSession: string | undefined,
    task: Task,
    message: Message,
    wake: boolean,
  ): Promise<boolean> {
    const rsiPublication=task.rsi?.kind==="work"&&!task.group&&!task.silent&&!task.novaVerify;
    const eligible=!!task.matterId&&!task.group&&!task.rsi&&!task.silent&&!task.schedule&&!task.scheduleTemplateId&&!task.spawnedFromScheduleTemplateId&&!task.novaVerify;
    const publish=async()=>{
    let posted: boolean;
    // Mark only genuine final host publications; never rewrite old stored receipts.
    if (task.status === "done" || isFinalDeliveryVersionStatus(message.deliveryVersion?.status)) message = markHostDeliveryTail(message);
    // Compact receipts must retain the exact immutable manifest identity. Never infer it from a different version.
    const ref=message.deliveryVersion;
    const manifest=ref&&task.deliveryVersions?.find(v=>v.id===ref.id&&v.number===ref.number&&v.status===ref.status);
    if(manifest&&ref){
      const {id,number,status,deliverableId,revisionFamily,verificationVideos,deliveryReviewReason,hostAcceptance}=manifest;
      message={...message,deliveryVersion:{id,number,status,...(deliverableId&&{deliverableId}),...(revisionFamily&&{revisionFamily}),...(verificationVideos?.length&&{verificationVideos}),...(deliveryReviewReason?.length&&{deliveryReviewReason}),...(hostAcceptance&&{hostAcceptance})}};
    }
    const useFamilyFinal = Boolean(
      message.delivery &&
      (task.status === "done" || (message.deliveryVersion && isFinalDeliveryVersionStatus(message.deliveryVersion.status))),
    );
    let family=message.deliveryVersion?.revisionFamily;
    if(useFamilyFinal&&!message.deliveryVersion&&task.workSession){
      const cut=await retiredContext(this.store,task.workSession);
      if(!cut?.whole){
        const currentFamily=reportFrame(this.employeeId,task,cut?.generation);
        const latest=task.deliveryVersions?.findLast(v=>v.revisionFamily===currentFamily);
        if(latest&&isFinalDeliveryVersionStatus(latest.status))family=latest.revisionFamily;
      }
    }
    if (useFamilyFinal) {
      let settlingAdaptiveCard=false,indexed=false;
      const noticeId = deliveryFinalNoticeId(this.employeeId, task, message.deliveryVersion?.deliverableId,family);
      posted = await this.upsertNoticeToChat(
        chatSession,
        task,
        noticeId,
        (existing) => {
          if (existing) {
            // Trailing scheduler settlement after accept_interim/accept_partial/accept_unverified_draft must never overwrite or duplicate.
            if (existing.deliveryVersion && !message.deliveryVersion) return null;
            const sameText = existing.text === message.text;
            const sameVersion = existing.deliveryVersion?.id === message.deliveryVersion?.id
              && existing.deliveryVersion?.status === message.deliveryVersion?.status;
            const sameQuality = existing.deliveryQuality === message.deliveryQuality;
            const sameFiles = JSON.stringify(existing.files || []) === JSON.stringify(message.files || []);
            const samePreview = existing.preview?.id === message.preview?.id;
            if (sameText && sameVersion && sameQuality && sameFiles && samePreview) return null;
            settlingAdaptiveCard ||= !!existing.deliveryReviewStatus && ["pending_review","review_gaps","review_unavailable"].includes(existing.deliveryReviewStatus) && message.conclusion==="success";
          }
          return {
            ...(existing ? { ...existing } : {}),
            ...message,
            ...(existing?.deliveryReviewStatus === "pending_review" || existing?.deliveryReviewStatus === "review_gaps" || existing?.deliveryReviewStatus === "review_unavailable" ?
              {progress:false, deliveryReviewStatus:message.deliveryReviewStatus, deliveryReviewReason:message.deliveryReviewReason} : {}),
            taskNoticeId: noticeId,
          };
        },
        wake, { message, broadcast: true, ...((eligible||rsiPublication)&&manifest&&!manifest.ownerOnly&&{onSaved:async(row:Message,recipient:string)=>{
          // Neither a broadcast handled without recipients nor a no-op replay is
          // a new publication. Bind the actual committed host row and its time.
          const at=row.updatedAt??row.at;if(indexed||!at||!row.delivery||row.topicTaskId!==task.id||row.deliveryVersion?.id!==manifest.id)return;
          // The in-place notice upsert spreads an older row before the new
          // message. Only the current publication may authenticate its
          // own terminal marker; an old true flag must not strip new text.
          const profile=await this.profile(),noticeText=modelDeliveryTail({...row,hostDeliveryTailV1:message.hostDeliveryTailV1}).text||"";
          if(rsiPublication){
            if(recipient!==profile.chatSession||!profile.rsiEnabled||profile.sleeping||!task.rsi||this.isStoppingTask(task.id)||this.isStoppingTask(task.rsi.planId)||!await this.activeSchedulerOwner(profile.ownerId))return;
            const plan=await this.findTask(task.rsi.planId);if(!plan)return;
            indexed=await indexMatterReport(this.store,this.employeeId,profile.ownerId,task,manifest.id,at,noticeText,{plan,instruction:profile.instruction,recipient,ownerSession:profile.chatSession!,stillCurrent:()=>!this.isStoppingTask(task.id)&&!this.isStoppingTask(plan.id)})===true;
          }else{
            const bound = await indexMatterReport(this.store,this.employeeId,profile.ownerId,task,manifest.id,at,noticeText);
            if (bound && profile.rsiEnabled && !profile.sleeping && task.status === "done" &&
                message.deliveryQuality !== "partial" && manifest.status !== "host_partial")
              await this.wakePublishedHandoffs(task, manifest.id, profile);
            indexed=true;
          }
        }}) },
      );
      // The in-place final update is a new conclusion, not a second message or a replay of work.
      // The provisional row was deliberately excluded from employee triggers.
      if(settlingAdaptiveCard && chatSession && !task.group){
        const final=await this.store.clientMessage(chatSession,"$task-notice",noticeId);
        if(final?.conclusion==="success" && final.delivery) this.store.afterCommit(()=>this.runtime.message?.(this.employeeId,chatSession,final));
      }
    } else {
      posted = await this.toChat(chatSession, task.group, message, wake);
    }
    return posted;
    };
    return eligible||rsiPublication?this.store.transaction(publish):publish();
  }
  /** The employee owning a task, if any. */
  async forTask(id: string): Promise<Employee | undefined> {
    const row = id ? await this.store.employeeTask(id) : undefined;
    return row ? (await this.all()).find((e) => e.employeeId === row.employee) : undefined;
  }
  /** One of this employee's tasks, read alone. */
  async findTask(id: string): Promise<Task | undefined> {
    const row = id ? await this.store.employeeTask(id) : undefined;
    return row?.employee === this.employeeId ? row.task : undefined;
  }
  /** Resolve a task (or a schedule template's active waiting child run) for waiting-state actions. */
  async findWaitingTask(id: string): Promise<Task | undefined> {
    const task = await this.findTask(id);
    if (!task) return undefined;
    if (isScheduleTemplate(task) && task.status !== "waiting") {
      const s = await this.state({ runs: false });
      const activeChild = this.activeChildOf(s, task.id);
      if (activeChild?.status === "waiting") return activeChild;
    }
    return task;
  }
  wake(at: number) {
    const root = this.root || this;
    if (root.closed || root.starting || root.deployDraining || at >= root.wakeAt) return;
    clearTimeout(root.timer);
    root.wakeAt = at;
    // Scheduling is process-wide: the timer must not inherit either
    // the caller's DB transaction or its surrendered tab-stage permit.
    root.timer = outsideTransaction(() => TabStageLease.outside(() => setTimeout(() => {
      root.wakeAt = Infinity;
      void root.drain().catch(error => root.retryScheduler(error));
    }, Math.max(0, Math.min(at - Date.now(), 2147483647)))));
    root.timer.unref?.();
  }
  // Independent of the deadline timer and post-commit notifications. One
  // process-wide check per minute, no model turn or alternate claim path.
  private async pollRsiFallback() {
    if(this.root || this.pollingRsi || this.closed || this.starting || this.stopping ||
      this.isDraining() || this.isBudgetPaused() || this.draining)return;
    this.pollingRsi=true;
    try {
      const enabled=await this.store.one("SELECT 1 AS ok FROM objects WHERE kind='employee' AND JSON_EXTRACT(data,'$.rsiEnabled')=1 LIMIT 1") ||
        (await this.store.get<EmployeeProfile|undefined>("employee",undefined))?.rsiEnabled;
      if(enabled && !this.closed && !this.stopping)await this.drain();
    } finally {this.pollingRsi=false;}
  }
  private retryScheduler(error: unknown) {
    const root = this.root || this;
    if (this.closed || root.closed || this.deleting || this.deleted || this.isDraining()) return;
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(this.schedulerFailures++, 6));
    root.wake(Date.now() + delay);
    this.runtime.emit("employee_error", { employeeId: this.employeeId, message: error instanceof Error ? error.message : String(error) });
  }
  private async probeRunnableState(now: number): Promise<SchedulerProbe> {
    const profile = await this.profile();
    const ownerId = profile.ownerId || this.employeeId;
    if (profile.sleeping || this.closed || this.deleting || this.deleted || this.resetting || this.isDraining()) {
      return { sleeping: true, ownerId, hasTasks: false, hasMaintenance: false, hasPhase1: false, hasPhase2: false, hasDeferredQuantum: false, nextWakeAt: Infinity };
    }
    const probeTasks = (await this.store.employeeTickTasks(this.employeeId)).map((row) => JSON.parse(row.data) as Task);
    if (!probeTasks.length) {
      return { sleeping: false, ownerId, hasTasks: false, hasMaintenance: false, hasPhase1: false, hasPhase2: false, hasDeferredQuantum: false, nextWakeAt: Infinity };
    }
    const root = this.root || this;
    let desk: Presence | undefined;
    const blockedWork=await rsiFlow(probeTasks,this.store,this.employeeId);
    const rsiPlans = new Map(probeTasks.filter(t => t.rsi?.kind === "plan").map(t => [t.id, t]));
    const validRsi = (t: Task) => !t.rsi || currentRsiPlan(rsiPlans.get(t.rsi.planId), t, profile.ownerId, profile.instruction);
    let hasMaintenance = !!profile.rsiEnabled && (probeTasks.some(t => t.rsi && !ended(t.status) && !validRsi(t)) ||
      syncRsiGroups(probeTasks.filter(validRsi), now));
    let hasPhase1 = this.tabResumeQueue.size>0;
    let hasPhase2 = false;
    let hasDeferredQuantum = false;
    let nextWakeAt = Infinity;
    const activeChildrenByTemplate = new Map<string, Task>();
    const templatesById = new Map<string, Task>();
    for (const task of probeTasks) {
      if (task.scheduleTemplateId && !ended(task.status)) {
        activeChildrenByTemplate.set(task.scheduleTemplateId, task);
      } else if (isScheduleTemplate(task) && !isLegacyInFlightCycle(task)) {
        templatesById.set(task.id, task);
      }
    }
    for (const task of probeTasks) {
      if (task.rsi && (!profile.rsiEnabled || !validRsi(task) || rsiPaused(rsiPlans.get(task.rsi.planId)))) continue;
      if(blockedWork.has(task.id)){
        if(blockedWork.get(task.id)==="failed")hasMaintenance=true;
        continue;
      }
      const session = task.side === "computer" ? task.computerSession : task.workSession;
      const marker = task.backgroundWait, live = this.suspensions.get(task.id);
      if (marker && isParked(task.status)) {
        hasMaintenance = true;
        continue;
      }
      const matching = marker && marker.session === session && live?.token === marker.token;
      const liveReady = matching && live?.ready;
      if (!ended(task.status) && marker && !marker.ready && (liveReady || (!this.busy.has(task.id) && !matching))) {
        hasMaintenance = true;
      }
      if (task.status === "running" && !this.busy.has(task.id) && !this.runtime.isRunning(session)) {
        hasMaintenance = true;
      }
      if (isScheduleTemplate(task) && !isLegacyInFlightCycle(task)) {
        if (ended(task.status)) continue;
        const activeChild = activeChildrenByTemplate.get(task.id);
        const due = task.schedule?.dueAt || 0;
        const hasQueuedFire = Boolean(task.schedule?.queuedFire);
        if (activeChild) {
          if (!this.busy.has(activeChild.id) && ((isModelDeferredChild(activeChild) && hasQueuedFire) ||
              (due > 0 && due <= now && (isModelDeferredChild(activeChild) || isHeldScheduleReview(activeChild))))) {
            hasMaintenance = true;
            hasPhase2 = true;
          } else if (due > now) {
            nextWakeAt = Math.min(nextWakeAt, due);
          } else if (due > 0) {
            hasMaintenance = true;
          }
          continue;
        }
        const waitClient = task.deviceOnly && task.execution?.localAgent ? task.execution.clientId : undefined;
        if (waitClient && !this.waitClientReady(task.execution?.ownerId || profile.ownerId, waitClient)) continue;
        if (hasQueuedFire || (due > 0 && due <= now) || rsiWakeReady(probeTasks,task)) {
          hasPhase2 = true;
        } else if (due > now) {
          nextWakeAt = Math.min(nextWakeAt, due);
        }
        continue;
      }
      const due = task.schedule?.repeat ? task.schedule.dueAt || 0 : 0;
      if (due && !["stopped", "cancelled", "sealed", "done"].includes(task.status)) {
        if (due > now) nextWakeAt = Math.min(nextWakeAt, due);
        else if (isLegacyInFlightCycle(task) && isModelDeferredChild(task) && !this.busy.has(task.id)) {
          hasMaintenance = true;
          hasPhase2 = true;
        } else if ((this.busy.has(task.id) || task.status === "running" || task.backgroundWait) && !task.schedule!.queuedFire) {
          hasMaintenance = true;
        }
      }
      const canStart = ["queued", "deferred", "recovering"].includes(task.status) || (task.status === "failed" && !!task.schedule);
      if (this.busy.has(task.id) || !canStart || (marker && !marker.ready && !liveReady)) continue;
      if (task.waitYieldToNextCycle && task.scheduleTemplateId) {
        const parentTpl = templatesById.get(task.scheduleTemplateId);
        const parentReady = Boolean(
          parentTpl &&
            !ended(parentTpl.status) &&
            (Boolean(parentTpl.schedule?.queuedFire) || ((parentTpl.schedule?.dueAt || 0) > 0 && parentTpl.schedule!.dueAt <= now)),
        );
        if (parentReady) continue;
      }
      const waitClient = (task.status === "recovering" ? task.recovery?.waitClient : undefined) || (task.deviceOnly && task.execution?.localAgent ? task.execution.clientId : undefined);
      if (waitClient && !this.waitClientReady(task.execution?.ownerId || profile.ownerId, waitClient)) continue;
      if ((task.nextCheckAt || 0) > now) {
        nextWakeAt = Math.min(nextWakeAt, task.nextCheckAt);
        continue;
      }
      if (this.runtime.isRunning(session)) {
        nextWakeAt = Math.min(nextWakeAt, now + 1000);
        continue;
      }
      if (task.workspaceWait && workspaceBusy(root.writers, task.workspaceWait.key, task.id, !!task.workspaceWait.container)) continue;
      const computer = task.side === "computer" || task.profile === "computer";
      if (computer) {
        if ([...this.busy.values()].some((v) => v.computer)) continue;
        if (this.locked) { nextWakeAt = Math.min(nextWakeAt, now + 2000); continue; }
        if ((profile.desktopAskAfter || 0) > now) { nextWakeAt = Math.min(nextWakeAt, profile.desktopAskAfter); continue; }
        const takeover = this.takeovers.get(task.id);
        if (takeover && !takeover.accepted && takeover.until > now) {
          nextWakeAt = Math.min(nextWakeAt, takeover.until);
          continue;
        }
        if (!desk) {
          desk = this.runtime.isolated
            ? { available: true, locked: false, idleMs: Infinity, source: "isolated-chromium", sampledAt: now } as Presence
            : await (this.runtime.presence?.() || systemPresence());
          const before = this.nativePresence;
          this.nativePresence = desk;
          if (before?.locked !== desk.locked || before?.available !== desk.available) await this.emitChanged();
        }
        if (!desk.available || desk.locked) { nextWakeAt = Math.min(nextWakeAt, now + 2000); continue; }
      }
      if (marker?.ready || liveReady) {
        hasPhase1 = true;
      } else if (task.quantumYield?.deferOnce) {
        hasDeferredQuantum = true;
      } else {
        hasPhase2 = true;
      }
    }
    return { sleeping: false, ownerId, hasTasks: true, hasMaintenance, hasPhase1, hasPhase2, hasDeferredQuantum, nextWakeAt, desk };
  }
  private async promoteDeferredQuantum() {
    await this.store.transaction(async () => {
      const s = await loadTaskRows(this.store, this.employeeId, await this.profile(), "tick") as EmployeeState;
      if (this.deleting || this.deleted || this.resetting || s.sleeping) return;
      let changed = false;
      for (const t of s.tasks) {
        if (t.quantumYield?.deferOnce) {
          t.quantumYield = { at: t.quantumYield.at, deferOnce: false };
          changed = true;
        }
      }
      if (changed) await this.saveTaskRows(s);
    });
  }
  async drain() {
    if (this.draining || this.starting || this.isDraining() || this.isBudgetPaused()) {
      if (!this.isDraining() && !this.isBudgetPaused()) this.rerun = true;
      return;
    }
    this.draining = true;
    try {
      const employees = (await this.all()).filter((e) => !e.closed && !e.deleting && !e.deleted && !e.resetting && !e.isDraining() && !e.isBudgetPaused());
      if (!employees.length || this.closed || this.isDraining() || this.isBudgetPaused()) return;
      this.priority.clear();
      const now = Date.now();
      const limits = schedulerLimits(await (this.runtime.systemConfig ? this.runtime.systemConfig() : this.runtime.config()));
      type Entry = SchedulerProbe & { employee: Employee };
      const failed = new Set<Employee>();
      const fail = (employee: Employee, error: unknown) => {
        failed.add(employee);
        employee.clearSlotContention();
        employee.retryScheduler(error);
      };
      const tickSafe = async (entry: Entry, mode: TickMode): Promise<TickResult | undefined> => {
        if (this.closed || this.isDraining() || this.isBudgetPaused() || failed.has(entry.employee)) return;
        try {
          const res = await entry.employee.tickFromProbe(now, {
            mode, maxClaim: mode === "maintenance" ? 0 : 1, updateContention: false,
          }, entry, limits);
          entry.hasMaintenance = false;
          entry.hasPhase1 = res.hasPhase1;
          entry.hasPhase2 = res.hasPhase2;
          entry.hasDeferredQuantum = res.hasDeferredQuantum;
          entry.nextWakeAt = Math.min(entry.nextWakeAt, res.nextWakeAt);
          return res;
        } catch (error) {
          entry.hasMaintenance = entry.hasPhase1 = entry.hasPhase2 = entry.hasDeferredQuantum = false;
          fail(entry.employee, error);
        }
      };
      const probes = await Promise.all(employees.map(async (employee): Promise<Entry | undefined> => {
        try {
          const probe = await employee.probeRunnableState(now);
          if (probe.sleeping || !probe.hasTasks) employee.clearSlotContention();
          return { employee, ...probe };
        } catch (error) {
          fail(employee, error);
        }
      }));
      const entries = probes.filter((entry): entry is Entry => !!entry);
      if (this.closed) return;

      const activeEntries = entries.filter((e) => !e.sleeping && e.hasTasks);
      const allByOwner = new Map<string, Entry[]>();
      for (const entry of entries) {
        if (entry.sleeping) continue;
        const list = allByOwner.get(entry.ownerId) || [];
        list.push(entry);
        allByOwner.set(entry.ownerId, list);
      }
      const tenantBusy = (ownerId: string) => {
        let count = 0;
        for (const entry of allByOwner.get(ownerId) || []) count += entry.employee.occupied();
        return count;
      };

      // Step 0: Maintenance pass (commit live.ready suspensions, self-heal zombie backgroundWait, recover orphans).
      for (const entry of activeEntries) {
        if (!entry.hasMaintenance || this.closed) continue;
        await tickSafe(entry, "maintenance");
      }
      if (this.closed) return;

      // Anchor rotation to identities in the whole roster. An index in a filtered
      // queue skips the next owner/employee whenever the previous one yields.
      const owners = [...allByOwner.keys()];
      for (const owner of this.lastEmployee.keys()) {
        if (!allByOwner.has(owner)) this.lastEmployee.delete(owner);
      }
      const dispatch = async (mode: "phase1" | "phase2" | "quantum_fallback", capped = false) => {
        const ready = (e: Entry) => !failed.has(e.employee) && e.employee.occupied() < limits.perEmployee &&
          (mode === "phase1" ? e.hasPhase1 : mode === "phase2" ? e.hasPhase2 : e.hasDeferredQuantum);
        let dispatched = false;
        while (this.occupiedTotal() < limits.global && !this.closed && !this.isDraining() && !this.isBudgetPaused()) {
          const eligible = new Set(activeEntries.filter(ready).map(e => e.ownerId));
          if (!eligible.size) break;
          const cap = capped && eligible.size > 1 ? Math.max(1, Math.floor(limits.global * 0.6)) : limits.global;
          const start = owners.indexOf(this.lastOwner) + 1;
          let claimed = false;
          for (let i = 0; i < owners.length; i++) {
            const owner = owners[(start + i) % owners.length];
            if (!eligible.has(owner) || tenantBusy(owner) >= cap) continue;
            if (this.occupiedTotal() >= limits.global || this.closed || this.isDraining() || this.isBudgetPaused()) break;
            const group = allByOwner.get(owner)!;
            const last = this.lastEmployee.get(owner);
            const first = group.findIndex(e => e.employee.employeeId === last) + 1;
            for (let j = 0; j < group.length; j++) {
              const entry = group[(first + j) % group.length];
              if (!ready(entry)) continue;
              const result = await tickSafe(entry, mode);
              if (!result?.claimed) continue;
              this.lastEmployee.set(owner, entry.employee.employeeId);
              this.lastOwner = owner;
              claimed = dispatched = true;
              break; // One claim per owner per round.
            }
          }
          if (!claimed) break;
        }
        return dispatched;
      };

      // Ready receipts (including pinned writers), then ordinary tasks with
      // elastic borrowing, then fresh yields if spare slots remain.
      const resumed = await dispatch("phase1");
      const started = await dispatch("phase2", true);
      const borrowed = await dispatch("phase2");
      if (this.closed || this.isDraining() || this.isBudgetPaused()) return;
      if (resumed || started || borrowed) {
        for (const entry of activeEntries) {
          if (!entry.hasDeferredQuantum) continue;
          try {
            await entry.employee.promoteDeferredQuantum();
            entry.hasPhase2 = true;
          } catch (error) {
            fail(entry.employee, error);
          }
          entry.hasDeferredQuantum = false;
        }
        await dispatch("phase2");
      } else {
        await dispatch("quantum_fallback");
      }

      // Final scoped contention aggregation across all active employees.
      const globalAvail = limits.global - this.occupiedTotal();
      for (const employee of employees) if (!failed.has(employee)) employee.schedulerFailures = 0;
      let earliestNext = Infinity;
      for (const entry of activeEntries) {
        if (Number.isFinite(entry.nextWakeAt)) earliestNext = Math.min(earliestNext, entry.nextWakeAt);
        const hasRunnable = entry.hasPhase1 || entry.hasPhase2 || entry.hasDeferredQuantum;
        const localAvail = limits.perEmployee - entry.employee.occupied();
        // Releasing another employee's slot cannot help a locally capped queue.
        const gContended = hasRunnable && localAvail > 0 && globalAvail <= 0;
        const lContended = hasRunnable && localAvail <= 0;
        entry.employee.setSlotContention(gContended, lContended);
      }
      if (Number.isFinite(earliestNext)) this.wake(earliestNext);

      if (cloudEnabled() && now - this.lastWorkspaceGcAt >= 6 * 3600_000) {
        this.lastWorkspaceGcAt = now;
        void Promise.all(employees.map((employee) => employee.gcChainWorkspaces(now).catch(() => {})));
      }
      const auditor = this.auditor;
      if (auditor && now - this.lastMemoryAuditSweepAt >= 24 * 3600_000) {
        this.lastMemoryAuditSweepAt = now;
        void Promise.all(
          employees.map(async (employee) => {
            try {
              const prof = await employee.profile();
              if (prof.sleeping || !(prof.memories as MemoryRecord[]).length) return;
              const pub = await getWorkPrinciples(this.store, prof.ownerId);
              const fp = computeMemoryRulesFingerprint(effectiveWorkPrinciples(pub, prof.instruction));
              if (auditor.needsAudit(prof.memories as MemoryRecord[], fp)) {
                auditor.scheduleEmployeeAudit(employee.employeeId);
              }
            } catch {}
          }),
        );
      }
    } finally {
      this.draining = false;
      if (this.rerun) {
        this.rerun = false;
        if (!this.isDraining() && !this.isBudgetPaused()) this.schedule();
      }
    }
  }
  private notifyWorkspaceWaiters() {
    const waiters = (this.root || this).workspaceWaiters;
    if (!waiters.size) return;
    const list = [...waiters];
    waiters.clear();
    for (const wake of list) wake();
  }
  private waitWorkspaceRelease(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
    const waiters = (this.root || this).workspaceWaiters;
    return new Promise<void>((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        waiters.delete(onWake);
        signal?.removeEventListener("abort", onAbort);
      };
      const onWake = () => { cleanup(); resolve(); };
      const onAbort = () => { cleanup(); reject(signal!.reason ?? new Error("Aborted")); };
      const timer = setTimeout(onWake, ms);
      timer.unref?.();
      waiters.add(onWake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  /** Reserve the exact workspace while a stopped Nova handoff takes its snapshot.
   * Does not change task status or park a running task. A writer on any Bot in the
   * same scope precludes the snapshot; new writers observe the ordinary lease. */
  async withNovaSnapshot<T>(ownerId: string, task: Task, fn: () => Promise<T>): Promise<T> {
    const {key,container}=await resolveWorkspaceLock({ownerId,cwd:task.cwd} as Session,task.cwd);
    const root=this.root || this, writers=root.writers;
    const lease: WorkspaceWriter={taskId:"nova-snapshot:"+task.id,hold:false};
    assert(!container && !workspaceConflicts(writers,key,lease.taskId).length,"任务范围仍有工作区写入");
    writers.set(key,lease);
    try { return await fn(); }
    finally { if(writers.get(key)===lease) { writers.delete(key); this.notifyWorkspaceWaiters(); } }
  }
  async claimWorkspace(
    session: Session,
    hold = false,
    directory: string | null = session.cwd,
    opts?: { transientIfContainer?: boolean; endpoint?: WorkspaceLockEndpoint; holderToken?: string; signal?: AbortSignal; waitMs?: number },
  ) {
    if (!session.taskId || session.readOnly) return true;
    const { key, container, tempDir } = await resolveWorkspaceLock(session, directory, opts?.endpoint);
    const effectiveHold = hold && !(opts?.transientIfContainer && (container || tempDir));
    const holderToken = opts?.holderToken || (session.phaseRole ? `phase:${session.id}` : `turn:${session.taskId}`);
    const task = await this.findTask(session.taskId);
    assert(task, "Task not found");
    const allowedWhileParked = !!session.phaseRole && !ended(task.status) && !!task.backgroundWait;
    if (task.status !== "running" && !allowedWhileParked) throw new TaskNotRunningError(task.status);
    const writers = (this.root || this).writers;
    // Fast-path: if this running task already holds a covering persistent lease, skip conflict scan & state writes.
    const existingOwner = writers.get(key);
    if (this.busy.has(task.id) && existingOwner?.taskId === task.id && existingOwner.hold && (!container || existingOwner.container)) {
      (existingOwner.holders ||= new Set()).add(holderToken);
      delete existingOwner.release;
      return true;
    }
    if (this.busy.has(task.id) && !container) {
      for (const [existingKey, lease] of writers) {
        if (lease.taskId === task.id && lease.hold && !lease.container && workspaceKeyContains(existingKey, key)) {
          (lease.holders ||= new Set()).add(holderToken);
          delete lease.release;
          return true;
        }
      }
    }
    let conflicts = workspaceConflicts(writers, key, task.id, container);
    // C5.2: wait briefly on transient (!hold) conflicts when caller holds no leases (deadlock-free), abortable via signal.
    const waitMs = opts?.waitMs ?? 1500;
    const holdsAnyLease = () => {
      for (const lease of writers.values()) if (lease.taskId === task.id) return true;
      return false;
    };
    if (conflicts.length && waitMs > 0 && conflicts.every((c) => !c.hold) && !holdsAnyLease()) {
      const deadline = Date.now() + waitMs;
      while (conflicts.length && conflicts.every((c) => !c.hold) && !holdsAnyLease()) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await this.waitWorkspaceRelease(remaining, opts?.signal);
        conflicts = workspaceConflicts(writers, key, task.id, container);
      }
      if (!conflicts.length) {
        const fresh = await this.findTask(task.id);
        assert(fresh, "Task not found");
        const freshAllowedWhileParked = !!session.phaseRole && !ended(fresh.status) && !!fresh.backgroundWait;
        if (fresh.status !== "running" && !freshAllowedWhileParked) throw new TaskNotRunningError(fresh.status);
      }
    }
    const conflict = conflicts[0];
    if (conflict) {
      const holderLabel = formatWorkspaceLockLabel(conflict.holderKey);
      console.info("[Vega] workspace lock contention:", {
        taskId: task.id,
        holderTaskId: conflict.holderTaskId,
        requestKey: key,
        holderKey: conflict.holderKey,
        container,
      });
      // Do not overwrite parent's backgroundWait state when a background phase hits a conflict.
      if (allowedWhileParked && task.status !== "running") return false;
      let notRunning: string | undefined;
      let parkedConflict = false;
      await this.updateTask(
        task.id,
        (current) => {
          if (current.status !== "running") {
            if (!!session.phaseRole && !ended(current.status) && !!current.backgroundWait) {
              parkedConflict = true;
              return;
            }
            notRunning = current.status;
            return;
          }
          current.status = "queued";
          current.nextCheckAt = 0;
          current.workspaceWait = { key, hold: effectiveHold, ...(container ? { container: true } : {}) };
          current.queueReason = `工作区正由另一任务写入，释放后自动续做；本步未执行，续做先核对最新文件，不重放已完成操作。（占用任务：${conflict.holderTaskId}，目录：${holderLabel}）`;
        },
        { schedule: true },
      );
      if (parkedConflict) return false;
      if (notRunning) throw new TaskNotRunningError(notRunning);
      return false;
    }
    // If this task already holds a broader non-container persistent lease covering `key`, keep it intact.
    if (effectiveHold && !container) {
      for (const [existingKey, lease] of writers) {
        if (lease.taskId === task.id && lease.hold && !lease.container && existingKey !== key && workspaceKeyContains(existingKey, key)) {
          (lease.holders ||= new Set()).add(holderToken);
          delete lease.release;
          return true;
        }
      }
    }
    // Ref-counted multi-directory locks: claiming dir B MUST NOT evict dir A while dir A has active write holders or executions.
    const owner = writers.get(key);
    if (owner?.taskId === task.id) {
      owner.hold ||= effectiveHold;
      if (container) owner.container = true;
      (owner.holders ||= new Set()).add(holderToken);
      delete owner.release;
    } else {
      writers.set(key, {
        taskId: task.id,
        hold: effectiveHold,
        holders: new Set([holderToken]),
        executions: new Set(),
        ...(container ? { container: true } : {}),
      });
    }
    return true;
  }
  retainWorkspace(taskId: string, until: Promise<void>) {
    const writers = (this.root || this).writers;
    for (const [key, lease] of writers) if (lease.taskId === taskId) {
      const execs = (lease.executions ||= new Set());
      execs.add(until);
      lease.until = until;
      void until.then(() => {
        if (writers.get(key) !== lease) return;
        execs.delete(until);
        if (lease.until === until) lease.until = execs.size ? [...execs][0] : undefined;
        // Keep the lock pinned while a parked backgroundWait handoff is pending or other executions remain.
        if (execs.size > 0 || lease.parkedForToken) return;
        if (lease.release) { writers.delete(key); this.notifyWorkspaceWaiters(); this.schedule(); }
      });
    }
  }
  private pinParkedWorkspace(taskId: string, token: string) {
    const writers = (this.root || this).writers;
    for (const lease of writers.values()) {
      if (lease.taskId !== taskId) continue;
      if (lease.executions?.size || lease.until) {
        lease.parkedForToken = token;
      }
    }
  }
  private unpinParkedWorkspace(taskId: string, token?: string, keepLock = false) {
    const writers = (this.root || this).writers;
    let released = false;
    for (const [key, lease] of writers) {
      if (lease.taskId !== taskId) continue;
      if (token && lease.parkedForToken !== token) continue;
      delete lease.parkedForToken;
      if (keepLock) {
        delete lease.release;
        (lease.holders ||= new Set()).add(`turn:${taskId}`);
      } else if (lease.release && !(lease.executions?.size || lease.until)) {
        writers.delete(key);
        released = true;
      }
    }
    if (released) {
      this.notifyWorkspaceWaiters();
      this.schedule();
    }
  }
  releaseWorkspace(taskId: string, transientOnly = false, holderToken?: string, force = false) {
    const writers = (this.root || this).writers;
    let released = false;
    for (const [key, lease] of writers) {
      if (lease.taskId !== taskId) continue;
      if (transientOnly && lease.hold) continue;
      if (force) {
        delete lease.parkedForToken;
        lease.executions?.clear();
        delete lease.until;
        lease.holders?.clear();
        writers.delete(key);
        released = true;
        continue;
      }
      if (holderToken) {
        lease.holders?.delete(holderToken);
        if ((lease.holders?.size || 0) > 0) continue;
        if (lease.executions?.size || lease.until || lease.parkedForToken) { lease.release = true; continue; }
        writers.delete(key);
        released = true;
        continue;
      }
      lease.holders?.delete(`turn:${taskId}`);
      if ((lease.holders?.size || 0) > 0 && !transientOnly) {
        const hasChildHolder = [...(lease.holders || [])].some((h) => h.startsWith("phase:"));
        if (hasChildHolder) continue;
      }
      if (lease.executions?.size || lease.until || lease.parkedForToken) { lease.release = true; continue; }
      writers.delete(key);
      released = true;
    }
    if (released) {
      this.notifyWorkspaceWaiters();
      this.schedule();
    }
  }
  private waitClientReady(ownerId: string | undefined, waitClient: string): boolean {
    if (!ownerId) return false;
    if (waitClient === "*") {
      if (this.runtime.hasClient) return this.runtime.hasClient(ownerId, false);
      return this.runtime.client ? Boolean(this.runtime.client(ownerId)) : true;
    }
    if (waitClient === "windows:*") {
      if (this.runtime.hasClient) return this.runtime.hasClient(ownerId, true);
      return this.runtime.client ? this.runtime.client(ownerId)?.localPlatform === "windows" : true;
    }
    return this.runtime.client ? this.runtime.client(ownerId, waitClient)?.clientId === waitClient : true;
  }
  private async holdTurnDecision(s: EmployeeState, t: Task, seq: number, report: string) {
    const choice = deliveryChoice(report);
    if (!choice || !t.workSession || reviewAnswer(t).includes("你问：" + choicePrompt(choice.question, choice.assist) + "\n")) return false;
    const { rows } = await modelHistoryRows(this.store, t.workSession);
    if (rows.at(-1)?.seq !== seq || (await this.collectTaskGitAudit(t, rows)).unapprovedHighRisk.length) return false;
    return this.holdDeliveryChoice(s, t, choice, [seq], versionText("", report));
  }

  // A prose decision is recoverable at both boundaries: a plain turn that
  // would otherwise be nudged into task_complete, and an explicit proposal.
  private async holdDeliveryChoice(s: EmployeeState, t: Task, choice: NonNullable<ReturnType<typeof deliveryChoice>>,
    refs: number[], text: string, files?: VersionFiles) {
    if (!t.workSession || t.status !== "running" || t.supplementPending || t.silent || t.novaVerify ||
        t.schedule?.repeat || t.scheduleTemplateId || t.partialDelivery || t.pendingActionApproval || t.pendingGitDivergence ||
        Object.keys(t.blockedActions || {}).length || !await interimEnabled(this.store, t, this.employeeId)) return false;
    const saved = await saveDeliveryVersion(this.store, this.employeeId, t, text, "draft", files);
    if (!saved) return false;
    this.clearRecovery(t);
    await this.discardUnverifiedDraft(t);
    delete t.waitStreak;
    delete t.deliverableNeeded;
    delete t.interimDelivery;
    t.status = "waiting";
    t.nextCheckAt = 0;
    t.waiting = choice.question;
    t.waitingAssist = { ...choice.assist, capturedAt: Date.now(), reviewDraft: true };
    t.reviewHold = { ...(files?.reportBodySource && {reportSource:files.reportBodySource}), session: t.workSession, revision: t.revision || 0, refs, decision: true, versionId: saved.version.id };
    this.note(s, t, "help", "热心市民", t.waiting);
    return true;
  }

  private clearRecovery(t: Task) {
    delete t.idleTurnNudges;
    if (!t.recovery) return;
    t.hadRecovery = true;
    delete t.recovery;
  }
  recover(t: Task, reason: string, now = Date.now(), waitClient?: string, kind: RecoveryKind = "fault"): "recovering" | "waiting" {
    const recovery = t.recovery ||= { attempts: 0, startedAt: now, history: [] };
    const prevKind = recovery.kind as RecoveryKind | undefined;
    delete recovery.stalled;
    delete recovery.evidence;
    delete recovery.waitClient;
    delete recovery.exhausted;
    delete recovery.outputLength;
    // The protocol repair budget survives ordinary provider/network faults.
    // Only actual new work or a different authorized revision clears it.
    recovery.kind = kind;
    recovery.lastAt = now;
    recovery.reason = clip(String(reason), 2000);
    recovery.history = [...(recovery.history || []), { at: now, reason: recovery.reason, kind }].slice(-8);
    t.result = recovery.reason;
    t.hadRecovery = true;
    if (kind === "restart") {
      const interrupted = t.deliveryVersions?.at(-1);
      if (interrupted?.status === "reviewing") interrupted.status = "unavailable";
      // 服务重启/发版中断使用独立的防重启风暴滑动窗口，不消耗任务自身故障预算；
      // 距上次重启中断超过 10 分钟说明已稳定跨过窗口期，重新开始计数。
      const staleRestart = !recovery.restartStartedAt || now - (recovery.restartLastAt || recovery.restartStartedAt) > RESTART_RECOVERY_WINDOW_MS;
      if (staleRestart) {
        recovery.restartAttempts = 0;
        recovery.restartStartedAt = now;
      }
      recovery.restartAttempts = (recovery.restartAttempts || 0) + 1;
      recovery.restartLastAt = now;
      recovery.attempts = recovery.restartAttempts;
      recovery.startedAt ||= now;
      if (recovery.restartAttempts > RESTART_RECOVERY_LIMIT) {
        recovery.exhausted = true;
        t.status = "waiting";
        t.nextCheckAt = 0;
        t.settlePreferred = true;
        t.waiting = `自动恢复已达上限（10 分钟内连续服务中断恢复次数用尽）：${recovery.reason}\n` + unfinishedText(unfinishedSteps(t.plan)) + (recoveryDecisionScope(t)?RECOVERY_WAIT_SUFFIX:SETTLE_CHOICE);
        t.waitingAssist = recoveryDecisionScope(t)?recoveryAssistBase():settleAssist("自动恢复已达上限，请选择处理方式");
        return "waiting";
      }
      t.status = "recovering";
      if (waitClient) recovery.waitClient = waitClient;
      t.nextCheckAt = recovery.restartAttempts <= 1 ? now : now + 30000 * 2 ** (recovery.restartAttempts - 2);
      t.checkpoint ||= "恢复原任务：检查错误与外部状态，诊断、最小修复并验证；不重复发送/提交，不扩大授权。";
      return "recovering";
    }
    const prevFaultAttempts = typeof recovery.faultAttempts === "number"
      ? recovery.faultAttempts
      : (prevKind === "restart" ? 0 : (recovery.attempts || 0));
    const faultStartedAt = typeof recovery.faultStartedAt === "number"
      ? recovery.faultStartedAt
      : (prevFaultAttempts > 0 && recovery.startedAt ? recovery.startedAt : now);
    recovery.faultAttempts = prevFaultAttempts + 1;
    recovery.faultStartedAt = faultStartedAt;
    recovery.attempts = recovery.faultAttempts;
    recovery.startedAt = faultStartedAt;
    const expired = now - faultStartedAt > FAULT_RECOVERY_WINDOW_MS;
    if (recovery.faultAttempts > FAULT_RECOVERY_LIMIT || expired) {
      recovery.exhausted = true;
      t.status = "waiting";
      t.nextCheckAt = 0;
      t.settlePreferred = true;
      t.waiting = `自动恢复已达上限（${expired ? "距首次中断已超过 30 分钟" : "恢复次数用尽"}）：${recovery.reason}\n` + unfinishedText(unfinishedSteps(t.plan)) + (recoveryDecisionScope(t)?RECOVERY_WAIT_SUFFIX:SETTLE_CHOICE);
      t.waitingAssist = recoveryDecisionScope(t)?recoveryAssistBase():settleAssist("自动恢复已达上限，请选择处理方式");
      return "waiting";
    }
    t.status = "recovering";
    // 断连的设备：等它自己回连再由调度器续做，不在别处执行，等待期间也不消耗恢复次数。
    if (waitClient) recovery.waitClient = waitClient;
    // First recovery resumes immediately; later attempts back off 30s, 60s, 120s…
    t.nextCheckAt = recovery.faultAttempts <= 1 ? now : now + 30000 * 2 ** (recovery.faultAttempts - 2);
    t.checkpoint ||= "恢复原任务：检查错误与外部状态，诊断、最小修复并验证；不重复发送/提交，不扩大授权。";
    return "recovering";
  }
  // A reviewed task can keep working without inventing a plan after a supplement or recovery.
  // Once a plan exists, including gates or cancelled steps, its normal settlement rules apply.
  private planOptional(t: Task, reviewed = false) {
    if (t.plan?.length || t.baselinePlan?.length || t.outlineReviewRequired) return false;
    return reviewed || ((t.revision || 0) === (t.cycleBaselineRevision || 0) && !t.recovery?.attempts && !t.hadRecovery);
  }
  private planReady(t: Task, review?: HostDeliveryGate) {
    return this.planOptional(t, !!review) ||
      (!!t.plan?.length && !planUnresolved(t.plan).length && (t.planRevision || 0) === (t.revision || 0));
  }
  /** Soft nudge instead of recover: model wrote a delivery-looking reply but forgot task_complete. */
  private canSettleNudge(t: Task, result: string, reviewed = false) {
    if ((t.settleNudges || 0) >= 2) return false;
    if ([...String(result || "")].length < 80) return false;
    if (!t.plan?.length) return this.planOptional(t, reviewed);
    return !planUnresolved(t.plan).length;
  }
  /** The employee record with its tasks and runs (rows, see employee-rows.ts). Pass runs:false for a tasks-only probe that must not be saved. */
  async state(opts?: { runs?: boolean }): Promise<EmployeeState> {
    return (await loadRows(this.store, this.employeeId, await this.profile(), opts)) as EmployeeState;
  }
  /** Read-only paginated view: all active tasks plus the newest `finishedLimit` ended tasks (by default excluding ended recurring child runs). */
  async statePage(opts?: { runs?: boolean; finishedLimit?: number; excludeScheduleChildren?: boolean }): Promise<{ state: EmployeeState; totalFinishedTasks: number; hasMoreFinishedTasks: boolean }> {
    const includeRuns = opts?.runs === true;
    const finishedLimit = opts?.finishedLimit ?? 50;
    const excludeScheduleChildren = opts?.excludeScheduleChildren !== false;
    const [profile, page, runRows] = await Promise.all([
      this.profile(),
      this.store.employeeTasksPage(this.employeeId, finishedLimit, { excludeScheduleChildren }),
      includeRuns ? this.store.employeeRuns(this.employeeId) : Promise.resolve([]),
    ]);
    const tasks = page.rows.map((row) => JSON.parse(row.data) as Task);
    const titleById = new Map(tasks.filter((t) => isScheduleTemplate(t)).map((t) => [t.id, templateDisplayTitle(t)]));
    for (const task of tasks) {
      if (task.scheduleTemplateId && !task.templateTitle) {
        const title = titleById.get(task.scheduleTemplateId);
        if (title) task.templateTitle = title;
      }
    }
    const state = {
      ...profile,
      tasks,
      runs: runRows.map((row) => JSON.parse(row.data)),
    } as EmployeeState;
    return {
      state,
      totalFinishedTasks: page.totalFinishedTasks,
      hasMoreFinishedTasks: page.hasMoreFinishedTasks,
    };
  }
  /** Paginated per-run child task history under one recurring Schedule Template (newest first). */
  async scheduleRuns(
    templateId: string,
    opts?: { limit?: number; beforeSeq?: number; filter?: ScheduleRunFilter; stepSummaries?: boolean },
  ): Promise<{ templateId: string; template: Task; stats: ScheduleStats; runs: Task[]; hasMore: boolean; nextBeforeSeq?: number }> {
    const template = await this.findTask(templateId);
    assert(template, "Task not found");
    assert(isScheduleTemplate(template), "该任务不是周期定时模板");
    const page = await this.store.employeeScheduleChildRuns(this.employeeId, templateId, {
      limit: opts?.limit,
      beforeSeq: opts?.beforeSeq,
      filter: opts?.filter,
    });
    const fallbackTitle = templateDisplayTitle(template);
    const runs = page.rows.map((row) => {
      const parsed = JSON.parse(row.data) as Task;
      if (!parsed.templateTitle && fallbackTitle) parsed.templateTitle = fallbackTitle;
      return opts?.stepSummaries ? (withoutStepOutputs(parsed) as Task) : parsed;
    });
    const stats: ScheduleStats = { ...emptyScheduleStats(), ...(template.scheduleStats || {}) };
    return {
      templateId,
      template: opts?.stepSummaries ? (withoutStepOutputs(template) as Task) : template,
      stats,
      runs,
      hasMore: page.hasMore,
      ...(page.nextBeforeSeq !== undefined ? { nextBeforeSeq: page.nextBeforeSeq } : {}),
    };
  }
  // Resolve only on the detail route, never copy a long draft into task lists, chat or prompts.
  async deliveryVersion(taskId: string, versionId: string, fileIndex?: string, viewerId?:string) {
    const task = await this.findTask(taskId);
    if (task && !task.deliveryVersions?.some(v=>v.id===versionId && v.ownerOnly && v.ownerOnly!==viewerId)) return readDeliveryVersion(this.store, this.employeeId, task, versionId, fileIndex);
  }
  async partialReport(task: Task) {
    if (task.status === "approval" && task.partialOfferVersion) {
      const offer = await this.store.object<ReviewedPartial>(PARTIAL_OFFER_KIND, task.id);
      if (offer?.employeeId === this.employeeId && offer.version === task.partialOfferVersion) {
        const text = await this.store.files.resolveTaskScreenshots(
          { taskId: task.id, employeeId: this.employeeId, ownerId: offer.ownerId },
          offer.deliverable || offer.completion,
        );
        return { text, refs: offer.refs, files: offer.files,
          version: offer.version, caveats: offer.caveats };
      }
      return;
    }
    if ((task.status === "waiting" || task.status === "review_paused") && task.unverifiedDraftVersion && task.reviewHold &&
        task.reviewHold.session === task.workSession && task.reviewHold.revision === (task.revision || 0)) {
      const offer = await this.store.object<UnverifiedDraftOffer>(UNVERIFIED_DRAFT_KIND, task.id);
      if (offer?.employeeId === this.employeeId && offer.taskId === task.id && offer.version === task.unverifiedDraftVersion) {
        const profile = await this.profile();
        const fence = await partialFence(this.store, this.employeeId, profile.ownerId, task,
          effectiveWorkPrinciples(await getWorkPrinciples(this.store, profile.ownerId), profile.instruction), offer.refs);
        if (fence === offer.fence) {
          const text = await this.store.files.resolveTaskScreenshots(
            { taskId: task.id, employeeId: this.employeeId, ownerId: profile.ownerId },
            offer.deliverable || offer.summary || offer.completion,
          );
          return {
            text,
            refs: offer.refs,
            kind: "draft" as const,
            unverifiedVersion: offer.version,
            ...(task.reviewHold.repair && offer.missing?.length && task.waiting?.startsWith("连续三次复核未通过，未收到新的有效回执。待核查项包括")
              && { reviewMessage: reviewWaiting(offer.missing, true) }),
            caveats: offer.caveats,
            ...(offer.files.length ? { files: offer.files } : {}),
            ...(offer.summary && offer.deliverable ? { summary: offer.summary } : {}),
          };
        }
      }
    }
    const savedDraft = task.unverifiedReport;
    const frozenDraft = !ended(task.status) && !task.supplementPending &&
      savedDraft?.session === task.workSession && savedDraft?.revision === (task.revision || 0) &&
      savedDraft?.cycle === (task.cycleBoundarySeq || 0) && savedDraft?.plan === (task.planRevision || 0) ? savedDraft : undefined;
    const hold = (task.status === "waiting" || task.status === "review_paused" || task.status === "stopped" ||
      (task.status === "failed" && task.scheduleTemplateId)) && task.reviewHold?.session === task.workSession &&
      task.reviewHold?.revision === (task.revision || 0) ? task.reviewHold : undefined;
    const closeout = !frozenDraft && !hold && task.status === "waiting" && task.closeoutDraft?.session === task.workSession &&
      task.closeoutDraft?.revision === (task.revision || 0) ? task.closeoutDraft : undefined;
    const pending = frozenDraft || hold || closeout || (task.status === "approval" && task.partialDelivery) ||
      (task.status === "waiting" && (recoveryDecisionTask(task)||task.waitingAssist?.options?.some(opt => opt.partialDelivery) || task.waiting?.includes(SETTLE_CHOICE)));
    if (!pending || !task.workSession) return;
    const session = await this.store.session(task.workSession).catch(() => undefined);
    if (!session || session.taskId !== task.id || session.employeeId !== this.employeeId || session.phaseParent) return;
    const {rows:active,generation} = await modelHistoryRows(this.store,session.id);
    const rows = session.checkpointSeq ? active.filter(m => (m.seq || 0) > session.checkpointSeq!) : active;
    const window = deliveryWindow(task);
    if (frozenDraft && frozenDraft.generation !== (await retiredContext(this.store,session.id))?.generation) return;
    const { candidates } = candidateList(rows, window.since, window.sinceSeq);
    const outputs = (task.stepOutputs || []).filter((out: Obj) => out.session === session.id);
    const last = rows.findLast(m => m.role === "assistant" && !m.error &&
      (m.seq || 0) > window.sinceSeq && (!window.since || (m.at || 0) > window.since) &&
      m.calls?.some(c => c.name === "task_complete"));
    const args = last?.calls?.find(c => c.name === "task_complete")?.arguments;
    const mentioned = task.waiting?.match(/正文\s*[#＃](\d+)/)?.[1];
    const refs = closeout ? [closeout.seq] : frozenDraft?.refs ?? (hold ? hold.refs : task.status === "approval" ? task.partialReportRefs : args?.deliverableRefs ?? mentioned);
    const source:CompletionReportSource|undefined=frozenDraft?frozenDraft.reportSource:hold?hold.reportSource:task.status==="approval"?task.partialReportSource:undefined;
    const options = { ...window, ...(source&&{report:{source,task,generation}}), exactRefs: !!session.asyncCoordinator, excludeAuto: outputs.map((out: Obj) => out.ref), stepOutputs: outputs };
    let report = resolveDeliverable(rows, refs, options);
    if (closeout && (report.error || report.refs[0] !== closeout.seq)) return;
    if (frozenDraft && (report.error || !report.refs.length || partialDigest([report.refs,report.texts]) !== frozenDraft.body)) return;
    if (!frozenDraft && hold && (report.error || !report.refs.length || JSON.stringify(report.refs) !== JSON.stringify(hold.refs))) return;
    const eligible = new Set(candidates.filter(isAutoDeliverableCandidate).map(m => m.seq));
    if (!source && !frozenDraft && !hold && (report.error || (!options.exactRefs && !report.refs.every(seq => eligible.has(seq)))))
      report = resolveDeliverable(rows, undefined, options);
    if (!report.texts.length) return;
    const text = await this.store.files.resolveTaskScreenshots({
      taskId: task.id, employeeId: this.employeeId, ownerId: session.ownerId,
    }, report.texts.join("\n\n"));
    // Previously the persisted question flattened only three gaps. Rebuild
    // the display for a held draft from its own matching final tool result.
    let reviewMessage: string | undefined;
    if (hold?.repair && session.asyncCoordinator && task.waiting?.startsWith("连续三次复核未通过，未收到新的有效回执。待核查项包括")) {
      const call = last?.calls?.find(c => c.name === "task_complete");
      const reply = call && rows.findLast(m => m.role === "tool" && m.name === "task_complete" && m.callId === call.id &&
        (m.seq || 0) > last!.seq! && !m.privateResultRef && !m.skillReplayHash);
      if (reply?.text) {
        try {
          const data = JSON.parse(reply.text);
          if (["delivery_evidence_missing", "delivery_reply_too_long"].includes(data.code) && Array.isArray(data.missing) && data.missing.length &&
              data.missing.every((s: unknown) => typeof s === "string"))
            reviewMessage = reviewWaiting(data.missing, true);
        } catch { /* Preserve the original question on an archived or malformed tool result. */ }
      }
    }
    return { text, refs: report.refs, ...((frozenDraft || hold || closeout) && { kind: "draft" as const }), ...(reviewMessage && { reviewMessage }) };
  }
  // Don't show another assent button for a pre-upgrade, unaudited card.
  async partialReviewRequired(task: Task) {
    if (!task.workSession || task.partialOfferVersion || isRiskPartial(task)) return false;
    const old = task.status === "approval" && !!task.partialDelivery || task.status === "waiting" &&
      (task.waitingAssist?.options?.some(opt => opt.partialDelivery) || task.waiting?.includes(SETTLE_CHOICE));
    return !!old && !!(await this.store.session(task.workSession).catch(() => undefined))?.asyncCoordinator;
  }

  private async discardPartialOffer(t: Task) {
    if (!t.partialOfferVersion) return;
    const offer = await this.store.object<ReviewedPartial>(PARTIAL_OFFER_KIND, t.id);
    if (offer?.employeeId === this.employeeId && offer.taskId === t.id && offer.version === t.partialOfferVersion) {
      await this.store.remove(PARTIAL_OFFER_KIND, t.id);
      this.store.afterCommit(() => { for (const dir of offer.cleanupDirs)
        void this.store.files.remove(dir, offer.ownerId).catch(() => {}); });
    }
    delete t.partialOfferVersion;
  }

  /** Park a plain, private, already-preflighted report. The raw proposal is in an owner-bound object, never the task list. */
  private async retireLegacyDeliveryJob(t:Task,ownerId:string|undefined) {
    const pointer=t.pendingDeliveryReview;
    if(!pointer)return;
    const job=await this.store.object<PendingDeliveryReview>(ADAPTIVE_REVIEW_KIND,t.id);
    const bound=!!job&&job.id===pointer.id&&job.employeeId===this.employeeId&&job.taskId===t.id&&
      job.ownerId===pointer.ownerId&&job.ownerId===ownerId&&job.sessionId===pointer.sessionId&&job.versionId===pointer.versionId&&
      job.revision===pointer.revision&&job.cycle===pointer.cycle;
    const exact=bound&&job!.sessionId===t.workSession&&job!.revision===(t.revision||0)&&job!.cycle===(t.cycleBoundarySeq||0)&&
      !t.group&&!t.owner.token&&job!.proposalHash===frozenProposalHash(job!);
    if(exact) {
      const session=await this.store.session(job!.sessionId).catch(()=>undefined);
      if(session&&session.taskId===t.id&&session.employeeId===this.employeeId&&session.ownerId===ownerId&&!session.phaseParent&&!session.relayComputer)
        await this.store.retireAdaptiveReviewReceipt(job!.sessionId,job!.id,job!.authorCall,true);
    }
    if(bound)await this.store.remove(ADAPTIVE_REVIEW_KIND,t.id);
    delete t.pendingDeliveryReview;
    const version=t.deliveryVersions?.find(v=>v.id===pointer.versionId&&v.status==="reviewing");
    if(version)version.status="unavailable";
    if(!ended(t.status)&&t.deliveryReviewStatus==="pending_review"){
      t.deliveryReviewStatus="review_unavailable";
      t.deliveryReviewReason=["retired_independent_review"];
      if(t.status==="review_paused"&&(!t.reviewHold?.verifier&&!t.reviewHold?.decision&&!t.reviewHold?.replyTooLong)){
        t.status="waiting";t.nextCheckAt=0;
        t.waiting="旧独立交付复核已退役，原稿与原始回执仍保留，尚未交付。明确要求重新校验原稿后才会继续；不会自动接受或重复执行。";
        t.waitingAssist={title:"重新校验原稿",allowCustom:true,reviewDraft:true,
          quickActions:[{label:"重新校验原稿",reply:"重新校验原稿",tone:"primary"}]};
      }
      // Keep archived bytes, but an abandoned provisional offer is not a
      // valid acceptance capability. Genuine approved partials are separate.
      const offer=await this.store.object<UnverifiedDraftOffer>(UNVERIFIED_DRAFT_KIND,t.id);
      if(offer&&offer.version===t.unverifiedDraftVersion&&offer.taskId===t.id&&offer.employeeId===this.employeeId&&offer.ownerId===ownerId&&
        !offer.files.length&&!offer.cleanupDirs.length)await this.store.remove(UNVERIFIED_DRAFT_KIND,t.id);
      delete t.unverifiedDraftVersion;
      // Retire only the existing exact private owner card. No router, new
      // message, success broadcast, or tool replay is allowed on startup.
      const profile=await this.profile();
      if(version&&exact&&profile.ownerId===ownerId&&profile.chatSession){
        const dialog=await this.store.session(profile.chatSession).catch(()=>undefined);
        if(dialog?.ownerId===ownerId&&dialog.employeeId===this.employeeId&&!dialog.taskId&&!dialog.groupId&&!dialog.botUserId){
          const updated=await this.store.upsertTaskNotice(profile.chatSession,deliveryFinalNoticeId(this.employeeId,t,version.deliverableId,version.revisionFamily),existing=>
            existing?.deliveryVersion?.id===version.id&&existing.deliveryReviewStatus==="pending_review"?
              {...existing,...versionNotice("旧独立复核已退役，原稿保留，尚未交付。",version),progress:false,
                delivery:false,deliveryReviewStatus:"review_unavailable",deliveryReviewReason:t.deliveryReviewReason,
                tasks:existing.tasks?.map(meta=>meta.id===t.id?{...meta,status:t.status}:meta)}:null);
          // Do not trigger runtime.message or broadcast from migration.
          if(updated)this.store.afterCommit(()=>this.runtime.emit("message_end",updated.row,profile.chatSession));
        }
      }
    }
  }

  private async discardUnverifiedDraft(t: Task) {
    if(t.pendingDeliveryReview)await this.retireLegacyDeliveryJob(t,(await this.profile()).ownerId);
    if (!t.unverifiedDraftVersion) return;
    const offer = await this.store.object<UnverifiedDraftOffer>(UNVERIFIED_DRAFT_KIND, t.id);
    if (offer?.employeeId === this.employeeId && offer.taskId === t.id && offer.version === t.unverifiedDraftVersion) {
      await this.store.remove(UNVERIFIED_DRAFT_KIND, t.id);
      this.store.afterCommit(() => { for (const dir of offer.cleanupDirs)
        void this.store.files.remove(dir, offer.ownerId).catch(() => {}); });
    }
    delete t.unverifiedDraftVersion;
  }

  private async mayShowReport(t: Task, rows: readonly Readonly<Message>[], git?: GitAuditEvidence) {
    return !git?.unapprovedHighRisk.length && !t.pendingActionApproval && !t.pendingGitDivergence &&
      !t.supplementPending && !t.silent && !t.novaVerify && !t.schedule?.repeat &&
      onlyPreventedActions(t, rows) && await interimEnabled(this.store, t, this.employeeId);
  }

  private async startReport(task: Task, history: Awaited<ReturnType<typeof modelHistoryRows>>,
      git: GitAuditEvidence | undefined, audit: HostDeliveryGate, proposal: string, body: string, files?: VersionFiles, expectedBase?:string) {
    return this.updateTask(task.id, async t => {
      audit.assertActive();
      if (t.status !== "running" || !t.workSession || t.workSession !== task.workSession ||
          t.group?.groupId !== task.group?.groupId || t.owner?.token !== task.owner?.token ||
          t.revision !== task.revision || t.planRevision !== task.planRevision ||
          t.cycleBoundarySeq !== task.cycleBoundarySeq || !await this.mayShowReport(t, history.rows, git) ||
          (await modelHistoryRows(this.store, t.workSession)).revision !== history.revision) return;
      if(expectedBase!==undefined&&(await loadRevisionBase(this.store,this.employeeId,t))?.id!==expectedBase)return;
      const saved = await saveDeliveryVersion(this.store, this.employeeId, t, proposal, "reviewing", files, body);
      if (saved) return { id: saved.version.id, created: saved.created };
    }, { schedule: false });
  }

  private async endInterruptedReport(taskId: string, pending: { id: string; created: boolean }) {
    await this.updateTask(taskId, async t => {
      const row = t.deliveryVersions?.find(v => v.id === pending.id);
      if (row?.status !== "reviewing") return;
      if (pending.created && !await readDeliveryVersion(this.store, this.employeeId, t, row.id)) {
        await removeDeliveryVersions(this.store, { ...t, deliveryVersions: [row] }, t.deliveryVersions!.filter(v => v.id !== row.id));
        t.deliveryVersions = t.deliveryVersions!.filter(v => v.id !== row.id);
        if (!t.deliveryVersions.length) delete t.deliveryVersions;
      } else row.status = "unavailable";
    }, { schedule: false }).catch(e => console.warn("Failed to settle interrupted review", e));
  }

  // Coding verification precedes completion. Retain the submitted draft in task
  // detail; defer attachments and public notification until normal acceptance.
  async beginCodingReport(task: Task, args: Obj, audit: HostDeliveryGate, source?:CompletionReportSource) {
    if(args.reportBody!==undefined && (!source || partialDigest(args.reportBody)!==source.digest))return;
    const sid = task.workSession;
    if (!sid || task.deliveryVersions?.some(v=>v.bodyChars!==undefined) || args.revision || args.files?.length || args.preview || args.outlineReviewRetry || !args.evidence?.trim() ||
        !this.planReady(task, audit) || task.supplementPending || task.pendingActionApproval || task.pendingGitDivergence ||
        Array.isArray(args.deliverableRefs) && !args.deliverableRefs.length) return;
    const caveats = validateCaveatsArg(args.caveats);
    if (!caveats.ok) return;
    let summary: string | undefined;
    try { summary = completionSummary(args); } catch { return; }
    const history = await modelHistoryRows(this.store, sid);
    const stepOutputs = (task.stepOutputs || []).filter((output: Obj) => output.session === sid);
    const cited = resolveDeliverable(history.rows, args.deliverableRefs, { ...deliveryWindow(task), ...(source&&{report:{source,task,generation:history.generation}}), stepOutputs,
      excludeAuto: stepOutputs.map((output: Obj) => output.ref), exactRefs:true, confirmEmpty:task.deliverableNeeded?.emptyGuard });
    const body = cited.texts.join("\n\n");
    if (cited.error || !body.trim() || deliveryChoice(body) || verificationVideoAnchors(String(summary||"")+"\n"+body).length) return;
    const [git, session] = await Promise.all([
      this.collectTaskGitAudit(task, [...history.rows]),
      this.store.session(sid).catch(() => undefined),
    ]);
    const archive = { employeeId: this.employeeId, taskId: task.id, ownerId: session?.ownerId };
    const [resolvedSummary, resolvedBody] = await Promise.all([
      this.store.files.resolveTaskScreenshots(archive, String(summary || "")),
      this.store.files.resolveTaskScreenshots(archive, body),
    ]);
    const proposal = versionText(resolvedSummary, resolvedBody, caveats.caveats);
    if (replyLengthIssue(task, () => proposal)) return;
    const versionFiles=source?Object.assign(new VersionFiles(),{reportBody:body,reportBodySource:source}):undefined;
    const pending = await this.startReport(task, history, git, audit, proposal, body,versionFiles);
    if (!pending) return;
    return async (result?: {value: Obj; codingAdvice?: Message["codingAdvice"]}) => {
      const ready = result?.value.code === "coding_review_ready";
      const gaps = result?.value.code === "coding_verifier_gaps";
      const missing = result?.codingAdvice?.findings?.filter(f => f.status !== "aligned").map(f => f.id + " " + f.note) || [];
      const updated = await this.update(async state => {
        const t = state.tasks.find(row => row.id === task.id);
        if (!t || t.deliveryVersions?.at(-1)?.id !== pending.id || t.deliveryVersions.at(-1)?.status !== "reviewing" ||
            t.status !== "running" || t.workSession !== sid || codingAdviserScope(t) !== codingAdviserScope(task) ||
            t.owner?.token !== task.owner?.token || t.group?.groupId !== task.group?.groupId ||
            !await this.mayShowReport(t, history.rows, git) || !await readDeliveryVersion(this.store, this.employeeId, t, pending.id)) return false;
        const saved = await saveDeliveryVersion(this.store, this.employeeId, t, proposal,
          ready ? "draft" : gaps ? "gaps" : "unavailable", versionFiles, body, missing);
        return !!saved;
      });
      if (!updated) await this.endInterruptedReport(task.id, pending);
    };
  }



  /** A stopped review keeps its undelivered draft in the detail view. */
  async taskDetail(taskId: string, opts?: { stepSummaries?: boolean }): Promise<Task | null> {
    const task = await this.findTask(taskId);
    if (!task) return null;
    if (task.scheduleTemplateId && !task.templateTitle) {
      const template = await this.findTask(task.scheduleTemplateId);
      if (template) task.templateTitle = templateDisplayTitle(template);
    }
    if (isScheduleTemplate(task)) normalizeScheduleRules(task);
    const report = await this.partialReport(task);
    const visible = (await interimDisplay(this.store, [task]))(task, this.employeeId);
    const requiresReview = await this.partialReviewRequired(task);
    const rescue=task.closeoutDraft?await legacyDraftContinuation(this.store,this.employeeId,(await this.profile()).ownerId,task):undefined;
    const detail = { ...visible, ...(rescue&&{waitingAssist:rescue.assist,legacyDraftContinuation:true}), ...(report && { partialReport: report }), ...(requiresReview && { partialReviewRequired: true }) };
    const base = opts?.stepSummaries ? (withoutStepOutputs(detail) as Task) : detail;
    return sanitizeTaskForDisplay(base);
  }
  /** Batch task status map scoped to this employee (used by chat delivery bubbles to avoid false "deleted" state). */
  async taskStatusMap(ids: string[]): Promise<Record<string, string>> {
    const { taskStatus } = await this.taskInfoMap(ids);
    return taskStatus;
  }
  /** Batch live status + compact metadata; optionally check exact owner-visible soft-removal IDs (SQLite + MySQL safe). */
  async taskInfoMap(ids: string[], includeDeleted = false): Promise<{
    taskStatus: Record<string, string>;
    taskMeta: Record<string, { id: string; title: string; status: string; chainId?: string; chainSeq?: number }>;
  }> {
    const found = await this.store.employeeTasksByIds(ids);
    const taskStatus: Record<string, string> = {};
    const taskMeta: Record<string, { id: string; title: string; status: string; chainId?: string; chainSeq?: number }> = {};
    for (const [taskId, entry] of found) {
      if (entry.employee === this.employeeId && typeof entry.task?.status === "string") {
        taskStatus[taskId] = entry.task.status;
        const rawTitle = String(entry.task.title || entry.task.text || "").replace(/\s+/g, " ").trim();
        taskMeta[taskId] = {
          id: taskId,
          title: rawTitle ? [...rawTitle].slice(0, 80).join("") : taskId,
          status: entry.task.status,
          ...(entry.task.chainId ? { chainId: entry.task.chainId } : {}),
          ...(typeof entry.task.chainSeq === "number" ? { chainSeq: entry.task.chainSeq } : {}),
        };
      }
    }
    // Only a same-employee soft-removal record proves deletion. Never return
    // private archive contents (or look up tombstones for shared viewers).
    if (includeDeleted) {
      const missing = [...new Set(ids.filter(id => id && !found.has(id)))];
      for (let i = 0; i < missing.length; i += 200) {
        const chunk = missing.slice(i,i+200);
        const rows = await this.store.all(`SELECT id FROM objects WHERE kind=? AND id IN (${chunk.map(()=>"?").join(",")})`,deletedTasks(this.employeeId),...chunk);
        for (const row of rows) taskStatus[row.id] = "deleted";
      }
    }
    return { taskStatus, taskMeta };
  }
  /** Collect DM conversation messages belonging to a specific task (and its same-employee task chain), mirroring Groups.topicMessages. */
  async topicMessages(rawTaskId: string, dialogId?: string): Promise<Message[]> {
    const taskId = typeof rawTaskId === "string" ? rawTaskId.trim() : "";
    check(taskId && taskId.length <= 128, 400, "Invalid task ID");
    const task = await this.findTask(taskId);
    check(task, 404, "任务话题不存在");
    const profile = await this.profile();
    if (dialogId) profile.chatSession = dialogId;
    if (!profile.chatSession) return [];
    const { rows } = await this.store.sharedMessages(profile.chatSession);
    if (!rows.length) return [];

    // 1. Expand chain siblings belonging to this employee (same group scope as target task).
    const chainIds = new Set<string>([task.id]);
    const chainTasks: Task[] = [task];
    const targetGroupId = task.group?.groupId || "";
    if (task.chainId) {
      const siblings = await this.store.employeeTasksByChain(this.employeeId, task.chainId);
      for (const s of siblings) {
        if ((s.group?.groupId || "") !== targetGroupId) continue;
        if (!chainIds.has(s.id)) {
          chainIds.add(s.id);
          chainTasks.push(s);
        }
      }
    }

    const bySeq = new Map<number, Message>();
    for (const m of rows) if (typeof m.seq === "number") bySeq.set(m.seq, m);

    const otherTopic = (m: Message) =>
      Boolean(m.topicTaskId && !chainIds.has(m.topicTaskId)) ||
      Boolean(m.tasks?.length && !m.tasks.some((c) => chainIds.has(c.id)));
    const belongs = (m: Message) =>
      Boolean(m.topicTaskId && chainIds.has(m.topicTaskId)) ||
      Boolean(m.tasks?.some((c) => chainIds.has(c.id))) ||
      Boolean(m.taskRefs?.length === 1 && chainIds.has(m.taskRefs[0].id)) ||
      Boolean(m.quote?.taskId && chainIds.has(m.quote.taskId) && !otherTopic(m));

    // 2. Seed from chatSourceSeqs & chatSource across chain tasks.
    const related = new Set<number>();
    for (const ct of chainTasks) {
      if (ct.chatSource?.session === profile.chatSession && Array.isArray(ct.chatSourceSeqs)) {
        for (const seq of ct.chatSourceSeqs) if (typeof seq === "number" && seq > 0) related.add(seq);
      }
      if (ct.chatSource?.session === profile.chatSession && typeof ct.chatSource.seq === "number" && ct.chatSource.seq > 0) {
        related.add(ct.chatSource.seq);
      }
    }

    // 3. Recover DM turns whose tool calls/receipts created, managed, or inspected a task in chainIds.
    const hasSeedBeforeCreate = [...related].some((seq) => {
      const m = bySeq.get(seq);
      return m && (!m.at || !task.createdAt || m.at <= task.createdAt + 5000);
    });
    const receiptIds = new Set<string>(chainIds);
    if (!hasSeedBeforeCreate && task.origin) receiptIds.add(String(task.origin));
    const callArgsById = new Map<string, Obj>();
    let scanUserSeq: number | undefined;
    for (const m of rows) {
      if (m.role === "user") {
        scanUserSeq = m.seq;
        callArgsById.clear();
        continue;
      }
      if (m.role === "assistant" && Array.isArray(m.calls)) {
        for (const c of m.calls) {
          if (c?.id && c.arguments && typeof c.arguments === "object") callArgsById.set(c.id, c.arguments);
        }
        continue;
      }
      if (
        m.role === "tool" &&
        !m.error &&
        scanUserSeq !== undefined &&
        ["employee_task_create", "employee_task_manage", "employee_task_inspect", "employee"].includes(m.name || "")
      ) {
        let matchedReceipt = false;
        const callArgs = m.callId ? callArgsById.get(m.callId) : undefined;
        const argId = typeof callArgs?.taskId === "string" ? callArgs.taskId : typeof callArgs?.id === "string" ? callArgs.id : "";
        if (argId && chainIds.has(argId)) matchedReceipt = true;
        if (!matchedReceipt && typeof m.text === "string" && m.text.trim().startsWith("{")) {
          try {
            const parsed = JSON.parse(m.text);
            const resId = typeof parsed?.id === "string" ? parsed.id : typeof parsed?.task?.id === "string" ? parsed.task.id : "";
            if (resId && (chainIds.has(resId) || (parsed?.exists !== true && receiptIds.has(resId)))) {
              matchedReceipt = true;
            }
          } catch { /* ignore non-JSON tool output */ }
        }
        if (matchedReceipt) {
          const userMsg = bySeq.get(scanUserSeq);
          if (userMsg && !otherTopic(userMsg)) related.add(scanUserSeq);
        }
      }
    }

    // 4. Direct membership & 1-hop backward reference walk (replyToSeq / quote.seq).
    for (const m of rows) {
      if (typeof m.seq === "number" && belongs(m)) related.add(m.seq);
    }
    for (const seq of [...related]) {
      const m = bySeq.get(seq);
      if (!m) continue;
      for (const ref of [m.replyToSeq, m.quote?.seq]) {
        const earlier = typeof ref === "number" ? bySeq.get(ref) : undefined;
        if (earlier && !earlier.notice && !otherTopic(earlier)) related.add(ref!);
      }
    }

    // 5. Historical DM turn-reply inclusion: attach the assistant's immediate reply message(s) to any related user turn.
    let activeUserSeq: number | undefined;
    for (const m of rows) {
      if (m.role === "user") {
        activeUserSeq = m.seq;
        continue;
      }
      if (
        activeUserSeq !== undefined &&
        related.has(activeUserSeq) &&
        m.role === "assistant" &&
        !m.delivery &&
        !m.progress &&
        !m.notice &&
        !otherTopic(m) &&
        typeof m.seq === "number" &&
        (Boolean(m.text?.trim()) || Boolean(m.images?.length) || Boolean(m.files?.length))
      ) {
        related.add(m.seq);
      }
    }

    // 6. Forward closure + strip hidden tool/tool-only rows so pagination returns visible topic bubbles cleanly.
    const isHiddenToolRow = (m: Message) =>
      (m.role === "tool" && !m.vegaControl) ||
      m.role === "system" ||
      (m.role === "assistant" && !m.notice && !m.delivery && !m.progress && !m.text?.trim() && !m.images?.length && !m.files?.length && !m.tasks?.length);

    const out: Message[] = [];
    for (const m of rows) {
      if (isHiddenToolRow(m)) continue;
      if (m.notice) {
        if (m.newTask && m.topicTaskId && chainIds.has(m.topicTaskId)) out.push(m);
        continue;
      }
      const seq = m.seq;
      const linked =
        (seq !== undefined && related.has(seq)) ||
        (!otherTopic(m) && (
          (m.quote?.seq !== undefined && related.has(m.quote.seq)) ||
          (m.replyToSeq !== undefined && related.has(m.replyToSeq))
        ));
      if (linked) {
        if (seq !== undefined) related.add(seq);
        out.push(m);
      }
    }
    return out;
  }
  /** Lightweight taskbar probe: active/scheduled tasks (via employeeTickTasks) + latest ended non-silent task, avoiding full history loads. */
  async taskbarTasks(): Promise<Task[]> {
    const tickRows = await this.store.employeeTickTasks(this.employeeId);
    const tasks: Task[] = tickRows.map((row) => JSON.parse(row.data));
    const seen = new Set(tasks.map((task) => task.id));
    const endedRows = (await this.store.all(
      "SELECT id,data FROM employee_tasks WHERE employee=? AND active=0 AND is_silent=0 ORDER BY created DESC,seq DESC LIMIT 5",
      this.employeeId,
    )) as { id: string; data: string }[];
    for (const row of endedRows) {
      if (seen.has(row.id)) continue;
      const task = JSON.parse(row.data) as Task;
      if (ended(task.status) && task.finishedAt) {
        tasks.push(task);
        break;
      }
    }
    return tasks;
  }
  /** The employee record without its tasks and runs, for callers that need neither. */
  async profile(): Promise<EmployeeProfile> {
    assert(!this.deleted && !(this.employeeId === "default" && (await this.store.get("employee:default-deleted", false))), "Employee not found");
    const fallback: EmployeeProfile = {
      id: this.employeeId,
      name: "热心市民",
      instruction: "",
      ownerId: "",
      enabled: true,
      sleeping: false,
      public: false,
      workStart: "00:00",
      workEnd: "00:00",
      idleMinutes: 10,
      takeoverSeconds: 15,
      desktopAskAfter: 0,
      cwd: process.cwd(),
      memories: [],
      orbit: [],
    } as unknown as EmployeeProfile;
    const state: EmployeeProfile = this.employeeId === "default"
      ? await this.store.get<EmployeeProfile>("employee", fallback)
      : (await this.store.object<EmployeeProfile>("employee", this.employeeId)) || fallback;
    // The built-in legacy employee belongs to the account that originally initialized the server.
    if (this.employeeId === "default" && !state.ownerId) {
      const creator = await this.store.one("SELECT id,username FROM web_users WHERE role='admin' ORDER BY createdAt,id LIMIT 1");
      if (creator) {
        state.ownerId = creator.id;
        if (!state.name || state.name === fallback.name || state.name === LEGACY_ROOT_NAME)
          state.name = defaultEmployeeName(creator.username);
        await this.save(state);
      }
    }
    // 未指定、等于服务端启动目录或仍停留在旧版用户公共根目录的 cwd 视为旧默认值：
    // 云模式下升级到该 bot 的独立子目录（bots/<employeeId>）；只影响后续新任务，存量任务与旧任务链（继承 base.cwd）保持原目录不变。
    const cloud = state.ownerId ? cloudFor({ ownerId: state.ownerId }) : undefined;
    if (cloud) {
      const identity = await cloud.identity();
      const rootCwd = await cloud.rootCwd();
      const isLegacyDefault = (dir?: string) => dir === process.cwd() || dir === "/workspace" || dir === identity.cwd || dir === rootCwd;
      const defaultCwd = !state.cwd || isLegacyDefault(state.cwd);
      const savedDefaultCwd = isLegacyDefault(state.executionCwds?.server);
      const key = ensuredBotKey(state.ownerId || "", this.employeeId);
      if (defaultCwd || savedDefaultCwd) {
        const botCwd = await cloud.ensureDir(botWorkspaceRel(this.employeeId));
        ensuredBotWorkspaces.add(key);
        // Only implicit defaults change; custom projects and existing task snapshots are not migrated.
        if (defaultCwd) state.cwd = botCwd;
        if (savedDefaultCwd) state.executionCwds = { ...state.executionCwds, server: botCwd };
        await this.save(state);
      } else if (
        !ensuredBotWorkspaces.has(key) &&
        (isBotWorkspace(state.cwd, this.employeeId) || isBotWorkspace(state.executionCwds?.server, this.employeeId))
      ) {
        // 容器重建或新挂空 /workspace 卷时，库中虽已记录 bots/<id>，磁盘目录可能缺失；启动后自动补建一次。
        await cloud.ensureDir(botWorkspaceRel(this.employeeId));
        ensuredBotWorkspaces.add(key);
      }
    }
    // Legacy availability fields no longer gate employees. Due work is an explicit schedule on a task.
    state.enabled = true;
    state.sleeping = Boolean(state.sleeping);
    if (state.sleepSchedule !== undefined) {
      const normalizedSchedule = normalizeSleepSchedule(state.sleepSchedule);
      if (normalizedSchedule) state.sleepSchedule = normalizedSchedule;
      else delete state.sleepSchedule;
    }
    if (state.sleeping) {
      if (state.sleepSource !== "manual" && state.sleepSource !== "schedule") {
        state.sleepSource = "manual";
      }
      delete state.sleepWakeUntil;
    } else {
      delete state.sleepSource;
      if (typeof state.sleepWakeUntil === "number" && Number.isFinite(state.sleepWakeUntil) && state.sleepWakeUntil > 0) {
        state.sleepWakeUntil = Math.trunc(state.sleepWakeUntil);
      } else {
        delete state.sleepWakeUntil;
      }
    }
    state.workStart = state.workEnd = "00:00";
    Object.assign(state, { id: this.employeeId, name: state.name || fallback.name, instruction: state.instruction || "", ownerId: state.ownerId || "" });
    const droppedDuties = "duties" in state;
    if (droppedDuties) delete (state as Obj).duties;
    const migrated = migrateMemories(state.memories);
    state.memories = migrated.memories;
    const pruned = pruneMemories(state.memories as MemoryRecord[]);
    state.memories = pruned.memories;
    if (migrated.changed || pruned.changed || droppedDuties) await this.save(state);
    const auditor = this.auditor;
    const closed = Boolean((this.root || this).closed || this.closed);
    if (auditor && !closed && !state.sleeping && !this.deleting && !this.deleted && !this.resetting && (state.memories as MemoryRecord[]).length > 0) {
      const ownerId = state.ownerId;
      const instruction = state.instruction;
      const memoriesSnapshot = state.memories as MemoryRecord[];
      this.store.afterCommit(() => {
        if ((this.root || this).closed || this.closed || this.deleting || this.deleted || this.resetting) return;
        void getWorkPrinciples(this.store, ownerId)
          .then((pub) => {
            const fp = computeMemoryRulesFingerprint(effectiveWorkPrinciples(pub, instruction));
            if (auditor.needsAudit(memoriesSnapshot, fp)) {
              auditor.scheduleEmployeeAudit(this.employeeId);
            }
          })
          .catch(() => {});
      });
    }
    return state;
  }
  /** 绑定新任务的执行位置：默认在云端执行，浏览器端与执行端一致；发生任务交接时才切到客户端。 */
  private bindExecution(state: EmployeeState): { execution: Execution; cwd?: string; note?: string } {
    return {
      execution: {
        localAgent: false,
        localBrowser: false,
        browserClientId: undefined,
        clientId: undefined,
        ownerId: state.ownerId,
      },
    };
  }
  /**
   * Resolve initial `{ cwd, workspaceId }` for a newly created task:
   * - Chained tasks (`follow_up`, `retry`, `fork`, `subtask`) inherit their chain workspace from `base || source`
   *   when staying on the same execution side (preserving legacy task directories seamlessly).
   * - Standalone cloud tasks on a managed bot workspace (`bots/<employeeId>`) allocate `bots/<employeeId>/chains/<taskId>`
   *   (materialized lazily before first cloud execution).
   * - Explicit `cwd`, custom project dirs, local client tasks, and non-cloud mode remain untouched.
   */
  private resolveTaskWorkspace(
    s: EmployeeState,
    opts: {
      taskId: string;
      execution: Execution;
      source?: Task;
      base?: Task;
      boundCwd?: string;
      explicitCwd?: string;
      callerTask?: Task;
    },
  ): { cwd: string; workspaceId?: string } {
    const { taskId, execution, source, base, boundCwd, explicitCwd, callerTask } = opts;
    const anchor = base || source;
    if (anchor) {
      const sameSide = !!execution.localAgent === !!anchor.execution?.localAgent;
      if (sameSide) {
        return {
          cwd: boundCwd || anchor.cwd || s.cwd,
          ...(anchor.workspaceId ? { workspaceId: anchor.workspaceId } : {}),
        };
      }
    }
    if (callerTask?.cwd) {
      return {
        cwd: callerTask.cwd,
        ...(callerTask.workspaceId ? { workspaceId: callerTask.workspaceId } : {}),
      };
    }
    if (boundCwd || explicitCwd) {
      return { cwd: boundCwd || explicitCwd || s.cwd };
    }
    if (!execution.localAgent && cloudEnabled() && isBotWorkspace(s.cwd, this.employeeId)) {
      return {
        cwd: join(s.cwd, "chains", taskId),
        workspaceId: taskId,
      };
    }
    return { cwd: s.cwd };
  }
  /** Remove a chain workspace directory only when no remaining task still references it. */
  private async removeUnreferencedChainDir(ownerId: string | undefined, candidateCwd: string | undefined, remainingTasks: readonly Task[]) {
    if (!ownerId || !candidateCwd || !cloudEnabled() || !isChainWorkspace(candidateCwd, this.employeeId)) return false;
    if (remainingTasks.some(other => other.cwd === candidateCwd ||
        projectScope(other).some(project=>candidateCwd.endsWith("/"+projectWorkspace(other.id,project))))) return false;
    return await cloudFor({ ownerId })?.removeDir(candidateCwd).catch(() => false) || false;
  }
  /** Reclaim expired ended chain workspaces under `bots/<employeeId>/chains` without touching active/scheduled/recent chains or deliverables. */
  async gcChainWorkspaces(now = Date.now(), retentionMs = CHAIN_WORKSPACE_GC_DAYS * 86400_000) {
    if (!cloudEnabled() || this.deleting || this.deleted || this.resetting) return { removed: [] as string[] };
    const state = await this.state({ runs: false });
    if (!state.ownerId) return { removed: [] as string[] };
    const cloud = cloudFor({ ownerId: state.ownerId });
    if (!cloud) return { removed: [] as string[] };
    const chainsDir = join(await cloud.rootCwd(), "bots", this.employeeId, "chains");
    let entries: any[];
    try {
      entries = await cloud.fs.readdir(chainsDir, { withFileTypes: true });
    } catch (error: any) {
      if (["ENOENT", "ENOTDIR"].includes(error?.code)) return { removed: [] as string[] };
      throw error;
    }
    const protectedIds = new Set<string>();
    const cutoff = now - retentionMs;
    for (const task of state.tasks) {
      const keep = !ended(task.status) || !!task.schedule || this.busy.has(task.id) || (task.finishedAt || task.createdAt || 0) > cutoff;
      if (!keep) continue;
      if (task.workspaceId) protectedIds.add(task.workspaceId);
      for(const project of projectScope(task))protectedIds.add(projectWorkspace(task.id,project));
      if (isChainWorkspace(task.cwd, this.employeeId)) {
        const seg = task.cwd.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1);
        if (seg) protectedIds.add(seg);
      }
    }
    const removed: string[] = [];
    for (const entry of entries) {
      const name = String(entry?.name || "");
      if (!name || protectedIds.has(name) || entry.isSymbolicLink?.() || !entry.isDirectory?.()) continue;
      const fullPath = join(chainsDir, name);
      if (!isChainWorkspace(fullPath, this.employeeId)) continue;
      try {
        const info: any = await cloud.fs.lstat(fullPath);
        if (info?.isSymbolicLink?.() || !info?.isDirectory?.()) continue;
        if (typeof info?.mtimeMs === "number" && info.mtimeMs > cutoff) continue;
      } catch {
        continue;
      }
      if (await cloud.removeDir(fullPath).catch(() => false)) removed.push(name);
    }
    return { removed };
  }
  /** A device-authorized request can bind its new task before the scheduler sees it. */
  async createLocalTask(text: string, clientId: string, owner: Owner) {
    const state = await this.state({ runs: false });
    assert(!this.deleting && !this.resetting && owner.token === state.ownerId, "只能为你名下的热心市民创建本机任务");
    assert(!state.sleeping, "热心市民正在睡眠中，请先在设置中关闭睡眠模式后再创建任务");
    const client = clientId && this.runtime.client?.(state.ownerId, clientId);
    assert(client && client.clientId === clientId, "指定客户端未在线，无法创建本机任务");
    return this.execute("", { action: "add", kind: "todo", text }, owner, {
      cwd: client.cwd,
      execution: { localAgent: true, localBrowser: true, clientId, browserClientId: clientId, clientName: client.clientName, browserClientName: client.clientName, localPlatform: client.localPlatform, ownerId: state.ownerId },
    });
  }
  /** Read-modify-write of the whole employee (record, tasks, runs) in one transaction. */
  async update<T>(fn: (s: EmployeeState) => T | Promise<T>): Promise<T> {
    return this.updateState(fn);
  }
  private async emitTaskNotice(task: Task, prevStatus?: string): Promise<void> {
    if (this.closed || this.deleting || this.deleted) return;
    if (!prevStatus || prevStatus === task.status) return;
    if (!["done", "failed", "waiting", "approval"].includes(task.status)) return;
    if (task.silent && task.status === "done") return;
    if (isScheduleTemplate(task)) return;
    const profile = await this.profile().catch(() => undefined);
    const share = profile && await getShare(this.store, profile);
    const archived = task.group?.groupId && await this.store.object(BOT_ARCHIVE, task.group.groupId);
    const groupId = archived ? "" : task.group?.groupId || "";
    const group = groupId
      ? await this.store.object<{ name?: string; users?: string[] }>("group", groupId).catch(() => undefined)
      : undefined;
    const compact = (value: unknown, limit: number) => {
      const clean = String(value || "").replace(/\s+/g, " ").trim();
      return clean.length > limit ? clean.slice(0, limit - 1) + "…" : clean;
    };
    const detailRaw =
      task.status === "waiting"
        ? (task.waiting || task.waitingAssist?.title || "")
        : task.status === "approval"
          ? (typeof task.approval === "string" ? task.approval : task.approval?.action || task.approval?.summary || task.waiting || "")
          : task.status === "failed"
            ? (task.error || task.result || "")
            : deliveryNotice(task).body;
    const payload = {
      taskId: task.id,
      status: task.status,
      kind: task.status === "done" || task.status === "failed" ? "completed" : "assist",
      ...(task.status === "done" ? { partial: deliveryAnswer(task).partial } : {}),
      scope: groupId ? "group" : "employee",
      employeeId: this.employeeId,
      employeeName: profile?.name || "热心市民",
      ...(groupId ? { groupId, groupName: group?.name || "群聊" } : {}),
      title: compact(task.title || task.text, 80),
      detail: compact(detailRaw, 140),
      at: Date.now(),
    };
    if (groupId) {
      for (const userId of new Set(group?.users || [])) {
        if (userId) this.runtime.emit("task_notice", payload, undefined, userId);
      }
      return;
    }
    if(payload.kind==="assist"){
      if(!profile?.ownerId||!String(detailRaw||"").trim())return;
      const recipient=taskCreator(task,profile.ownerId),current=await this.findTask(task.id);
      // An already answered/replaced request cannot raise a late personal
      // reminder; the original creator, not the execution owner, receives it.
      if(!current||current.status!==task.status||current.attentionSeq!==task.attentionSeq||
         taskCreator(current,profile.ownerId)!==recipient||
         JSON.stringify([current.waiting,current.waitingAssist,current.approval,current.pendingActionApproval?.actionId])!==
         JSON.stringify([task.waiting,task.waitingAssist,task.approval,task.pendingActionApproval?.actionId]))return;
      const latestProfile=await this.profile(),latestShare=await getShare(this.store,latestProfile);
      if(latestProfile.ownerId!==profile.ownerId||recipient!==profile.ownerId&&latestShare?.members.find(m=>m.userId===recipient)?.access!=="use")return;
      const actor=await this.store.one("SELECT role,disabled FROM web_users WHERE id=?",recipient);
      if(!actor||actor.disabled||actor.role==="viewer")return;
      this.runtime.emit("task_notice",payload,undefined,recipient);
      return;
    }
    if (share) {
      for (const member of share.members) {
        if (member.access !== "revoked") this.runtime.emit("task_notice", payload, undefined, member.userId);
      }
    }
    if (profile?.ownerId) this.runtime.emit("task_notice", payload, undefined, profile.ownerId);
  }
  private async updateState<T>(fn: (s: EmployeeState) => T | Promise<T>, settleTaskId?: string): Promise<T> {
    assert(!this.deleting, "Employee is being deleted");
    const transitions: { task: Task; prevStatus: string }[] = [];
    const result = await this.store.transaction(async () => {
      const s = settleTaskId
        ? await loadRows(this.store, this.employeeId, await this.profile(), { settleTaskId }) as EmployeeState
        : await this.state();
      const prevStatuses = new Map((s.tasks || []).map((t) => [t.id, t.status]));
      const prevWaiting = new Map((s.tasks || []).filter(t => t.status === "waiting")
        .map(t => [t.id, JSON.stringify([t.waiting, t.waitingAssist])]));

      const value = await fn(s);
      for (const task of s.tasks || []) {
        const prev = prevStatuses.get(task.id);
        if (s.rsiEnabled && task.rsi?.kind === "work" && prev && !ended(prev) && ended(task.status))
          refillRsi(s.tasks, task, Date.now());
        if (prev && prev !== task.status && ["done", "failed", "waiting", "approval"].includes(task.status)) {
          if (task.status === "waiting" || task.status === "approval") task.attentionSeq = (task.attentionSeq || 0) + 1;
          transitions.push({ task: { ...task }, prevStatus: prev });
        } else if (prev === "waiting" && task.status === "waiting" &&
            prevWaiting.get(task.id) !== JSON.stringify([task.waiting, task.waitingAssist])) {
          // A changed question must never inherit an already-rendered notice.
          task.attentionSeq = (task.attentionSeq || 0) + 1;
        }
      }
      await this.save(s);
      return value;
    });
    // After the outermost commit: listeners and the scheduler must see committed state, outside the caller's transaction.
    this.store.afterCommit(() => {
      void this.emitChanged();
      this.schedule();
      for (const item of transitions) void this.emitTaskNotice(item.task, item.prevStatus).catch(() => {});
    });
    return result;
  }
  /** Like update, for changes to the record alone (tasks and runs are neither read nor written). */
  async updateProfile<T>(fn: (s: EmployeeProfile) => T | Promise<T>): Promise<T> {
    assert(!this.deleting, "Employee is being deleted");
    const result = await this.store.transaction(async () => {
      const s = await this.profile(),
        value = await fn(s);
      await this.save(s);
      return value;
    });
    // After the outermost commit: listeners and the scheduler must see committed state, outside the caller's transaction.
    this.store.afterCommit(() => { void this.emitChanged(); this.schedule(); });
    return result;
  }
  /** Targeted single-task read-modify-write without loading/diffing all historical tasks or runs under Db.writer. */
  async updateTask<T>(
    taskId: string,
    fn: (task: Task) => T | Promise<T>,
    opts?: UpdateTaskOptions,
  ): Promise<T> {
    assert(!this.deleting, "Employee is being deleted");
    let changed = false;
    let shouldSchedule = false;
    let shouldNotify = false;
    let noticeTransition: { task: Task; prevStatus: string } | undefined;
    const result = await this.store.transaction(async () => {
      const row = await this.store.employeeTask(taskId);
      assert(row && row.employee === this.employeeId, "Task not found");
      const task = row.task as Task;
      const before = JSON.stringify(task);
      const prevStatus = task.status;
      const prevQuestion = prevStatus === "waiting" ? JSON.stringify([task.waiting, task.waitingAssist]) : undefined;
      const prevNextCheckAt = task.nextCheckAt;
      const prevWorkspaceWait = Boolean(task.workspaceWait);
      const prevBackgroundWait = Boolean(task.backgroundWait);
      const prevQuantumYield = Boolean(task.quantumYield);
      const prevBackoffYield = Boolean(task.backoffYield);
      const prevGroupId = task.group?.groupId || "";
      const value = await fn(task);
      if(task.pendingDeliveryReview && (task.status!=="review_paused"||task.supplementPending||task.revision!==undefined&&task.revision!==task.pendingDeliveryReview.revision)) await this.discardUnverifiedDraft(task);
      if ((task.status !== prevStatus && (task.status === "waiting" || task.status === "approval")) ||
          (task.status === "waiting" && prevStatus === "waiting" && prevQuestion !== JSON.stringify([task.waiting, task.waitingAssist])))
        task.attentionSeq = (task.attentionSeq || 0) + 1;
      let after = JSON.stringify(task);
      if (after !== before) {
        if(!task.matterId){await ensureTaskMatter(this.store,this.employeeId,(await this.profile()).ownerId,task);after=JSON.stringify(task);}
        changed = true;
        await this.store.putEmployeeTask(this.employeeId, task.id, !ended(task.status), task.createdAt || Date.now(), after, taskMetaOf(task));
        if(task.matterId&&(task.requirementHistory?.length||task.status==="waiting"||task.status==="approval"))
          await indexMatterIntent(this.store,this.employeeId,undefined,task,JSON.parse(before));
        const statusChanged = task.status !== prevStatus;
        if (statusChanged && ["done", "failed", "waiting", "approval"].includes(task.status)) {
          noticeTransition = { task: { ...task }, prevStatus };
        }
        if (statusChanged && taskTabsFinished(task.status)) {
          this.store.afterCommit(() => this.runtime.taskFinished?.(task.id));
        }
        const nextGroupId = task.group?.groupId || "";
        if (statusChanged || prevGroupId !== nextGroupId) {
          const gids = new Set([prevGroupId, nextGroupId].filter(Boolean));
          if (gids.size) {
            this.store.afterCommit(() => {
              for (const gid of gids) this.runtime.groups?.changed(gid);
            });
          }
        }
        const enteredSchedulable = statusChanged && ["queued", "deferred", "recovering"].includes(task.status);
        shouldSchedule = opts?.schedule === true || enteredSchedulable || (
          opts?.schedule === undefined && (
            statusChanged ||
            task.nextCheckAt !== prevNextCheckAt ||
            Boolean(task.workspaceWait) !== prevWorkspaceWait ||
            Boolean(task.backgroundWait) !== prevBackgroundWait ||
            Boolean(task.quantumYield) !== prevQuantumYield ||
            Boolean(task.backoffYield) !== prevBackoffYield
          )
        );
        shouldNotify = opts?.notify ?? true;
      }
      return value;
    });
    if (changed && (shouldNotify || shouldSchedule || noticeTransition)) {
      this.store.afterCommit(() => {
        if (shouldNotify) void this.emitChanged();
        if (shouldSchedule) this.schedule();
        if (noticeTransition) void this.emitTaskNotice(noticeTransition.task, noticeTransition.prevStatus).catch(() => {});
      });
    }
    return result;
  }
  /** When start()/tick() exhausts recovery and moves a task to waiting directly, settle its interrupted session and notify user/chat. */
  private async notifyRecoveryLimit(taskIds: string[]) {
    if (!taskIds.length || this.closed || this.deleting || this.deleted) return;
    const state = await this.state({ runs: false });
    for (const taskId of taskIds) {
      const task = state.tasks.find((item) => item.id === taskId);
      if (!task || task.status !== "waiting" || !task.waiting) continue;
      const session = task.side === "computer" ? task.computerSession : task.workSession;
      if (session) {
        await this.runtime.recoverSession?.(session, "restart").catch(() => {});
        const existing = await this.store.session(session).catch(() => undefined);
        if (existing) {
          const conclusion = "需要你处理：" + task.waiting;
          const last = await this.store.lastMessage(session);
          if (last?.text !== conclusion) {
            const saved = await this.store.append(session, { role: "assistant", text: conclusion, error: true });
            this.runtime.emit("message_end", saved, session);
            this.runtime.emit("employee_changed", { employeeId: this.employeeId });
          }
        }
      }
      const heading = task.group ? "需要处理" : "需要你处理";
      const body = String(task.waiting || "需要处理。");
      let posted = false;
      if (state.chatSession || task.group) {
        const quote = !task.group && task.chatSource?.session === state.chatSession && await this.store.message(state.chatSession!, task.chatSource.seq)
          ? await this.store.quote(state.chatSession!, task.chatSource.seq)
          : undefined;
        const message: Message = {
          role: "assistant",
          text: "**" + heading + "**\n\n" + body,
          quote,
          delivery: true,
          taskNoticeId: taskNoticeId(this.employeeId, task, "waiting"),
          conclusion: "failed",
          tasks: [{ id: task.id, title: task.title || task.text.slice(0, 80), status: task.status }],
        };
        posted = await this.publishCurrentAttentionNotice(state.chatSession, task.group, message, true);
      }
      if (!posted) {
        this.runtime.taskEvent?.(this.employeeId, {
          group: task.group ? { id: task.group.groupId, name: task.group.name } : undefined,
          message: "**" + heading + "**\n\n" + body,
          taskId: task.id,
          taskTitle: task.title || task.text.slice(0, 80),
          taskStatus: task.status,
          conclusion: "failed",
          at: Date.now(),
        });
      }
    }
  }
  async start() {
    const root = this.root || this;
    const ownBoot = !this.root;
    if (ownBoot) root.starting = true;
    const cappedWaiting: string[] = [];
    try {
      this.closed = false;
      this.stopping = false;
      this.deployDraining = false;
      if (!await this.store.get("employee:default-deleted", false) || this.root) await this.update(async (s) => {
            const now = Date.now();
            for (const t of s.tasks) {
              if(t.pendingDeliveryReview)await this.retireLegacyDeliveryJob(t,s.ownerId);
              if (t.backgroundWait && isParked(t.status)) {
                this.clearBackgroundWait(t);
              } else if (t.backgroundWait && !t.backgroundWait.ready && !this.suspensions.has(t.id)) {
                delete t.backgroundWait;
                if (!ended(t.status)) {
                  const due = t.nextCheckAt || 0;
                  const before = t.status;
                  const nextStatus = this.recover(t, "服务中断，原后台结果句柄已失效。原会话续做，先核对实际状态，不自动重跑已启动的操作。", now, undefined, "restart");
                  if (nextStatus === "recovering") t.nextCheckAt = Math.max(t.nextCheckAt, due);
                  else if (nextStatus === "waiting" && before !== "waiting") cappedWaiting.push(t.id);
                  if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, now);
                }
              } else if (t.status === "running") {
                const session = t.side === "computer" ? t.computerSession : t.workSession;
                if (!this.busy.has(t.id) && !this.runtime.isRunning(session)) {
                  const nextStatus = this.recover(t, "服务中断：原会话续做，先检查外部状态；中断不代表提交/发送未执行。", now, undefined, "restart");
                  if (nextStatus === "waiting") cappedWaiting.push(t.id);
                  if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, now);
                }
              }
            }
            for (const r of s.runs)
              if (r.status === "running" && !this.busy.has(r.taskId)) {
                r.status = "stopped";
                r.ended = now;
              }
          });
      if (cappedWaiting.length) await this.notifyRecoveryLimit(cappedWaiting);
      if (ownBoot) for (const employee of (await this.all()).filter((employee) => employee !== this)) await employee.start();
      if (ownBoot && !root.closed && !root.stopping) await root.reconcileSleepSchedules();
    } finally {
      if (ownBoot) root.starting = false;
    }
    if(ownBoot && !root.closed && !root.stopping && !root.rsiPoll){
      root.rsiPoll=outsideTransaction(()=>TabStageLease.outside(()=>setInterval(()=>{
        void root.pollRsiFallback().catch(error=>root.retryScheduler(error));
      },60_000)));
      root.rsiPoll.unref?.();
    }
    if (!root.starting) this.schedule();
  }
  /** Enter deploy drain mode: stop starting new queued/scheduled tasks while letting active tasks finish cleanly. */
  beginDrain() {
    const root = this.root || this;
    root.deployDraining = true;
    clearInterval(root.rsiPoll);root.rsiPoll=undefined;
    clearTimeout(root.timer);
    root.wakeAt = Infinity;
    for (const member of root.members.values()) member.deployDraining = true;
  }
  /** True while deploy drain mode is active on this employee or its root scheduler. */
  isDraining(): boolean {
    const root = this.root || this;
    return this.deployDraining || root.deployDraining;
  }
  /** True while global daily token budget circuit breaker is tripped. */
  isBudgetPaused(): boolean {
    return Boolean((this.root || this).runtime.isTokenBudgetTripped?.());
  }
  close(reason = "Server shutting down") {
    this.closed = true;
    this.stopping = true;
    clearTimeout(this.timer);
    clearInterval(this.rsiPoll);this.rsiPoll=undefined;
    this.wakeAt = Infinity;
    clearTimeout(this.sleepTimer);
    this.sleepTimer = undefined;
    this.sleepTimerAt = this.sleepRetryAt = Infinity;
    this.clearSlotContention();
    for (const run of this.busy.values()) this.runtime.cancel(run.session, reason);
    this.cancelSuspensions(reason);
    if (!this.root) for (const employee of this.members.values()) employee.close(reason);
  }
  private scheduleSleepTimer(earliestNext: number, now: number) {
    const root = this.root || this;
    clearTimeout(root.sleepTimer);
    root.sleepTimer = undefined;
    root.sleepTimerAt = Infinity;
    if (root.closed || root.stopping || !Number.isFinite(earliestNext)) return;
    const delay = Math.max(SLEEP_TIMER_MIN_MS, Math.min(earliestNext - now, SLEEP_TIMER_MAX_MS));
    root.sleepTimerAt = now + delay;
    root.sleepTimer = outsideTransaction(() =>
      setTimeout(() => {
        root.sleepTimer = undefined;
        root.sleepTimerAt = Infinity;
        if (root.closed || root.stopping) return;
        void root.reconcileSleepSchedules().catch((error) => {
          root.runtime.emit("employee_error", { employeeId: root.employeeId, message: String(error?.message || error) });
        });
      }, delay),
    );
    root.sleepTimer.unref?.();
  }
  /** Read-only scans and transitions share one clock. A partial scan cannot erase a pending retry. */
  private scanSleepSchedules(now: number, reconcile: boolean) {
    const root = this.root || this;
    const run = async () => {
      const ts = Number.isFinite(now) ? now : Date.now();
      const transitioned: Array<{ employeeId: string; sleeping: boolean; sleepSource?: SleepSource }> = [];
      let earliestNext = Infinity;
      if (root.stopping || (root.closed && !reconcile)) return { transitioned, nextTransitionAt: null };
      let failed = false;
      const report = (employeeId: string, error: unknown) => {
        failed = true;
        root.runtime.emit("employee_error", { employeeId, message: error instanceof Error ? error.message : String(error) });
      };
      const employees = await root.all().catch(error => {
        report(root.employeeId, error);
        return [];
      });
      for (const emp of employees) {
        if (root.stopping) break;
        if (emp.deleting || emp.deleted || emp.resetting) continue;
        try {
          if (reconcile) {
            const res = await emp.reconcileOwnSleepSchedule(ts);
            if (res.transitioned) transitioned.push({
              employeeId: emp.employeeId, sleeping: res.sleeping,
              ...(res.sleepSource ? { sleepSource: res.sleepSource } : {}),
            });
            if (res.nextTransitionAt !== null && Number.isFinite(res.nextTransitionAt)) {
              earliestNext = Math.min(earliestNext, res.nextTransitionAt);
            }
          } else {
            const prof = await emp.profile();
            if (!prof.sleepSchedule?.enabled) continue;
            const win = evaluateSleepWindow(prof.sleepSchedule, ts);
            if (!win.enabled) continue;
            if (win.nextTransitionAt !== null && Number.isFinite(win.nextTransitionAt)) {
              earliestNext = Math.min(earliestNext, win.nextTransitionAt);
            }
            if (typeof prof.sleepWakeUntil === "number" && prof.sleepWakeUntil > ts) {
              earliestNext = Math.min(earliestNext, prof.sleepWakeUntil);
            }
          }
        } catch (error) {
          if (!emp.deleting && !emp.deleted) report(emp.employeeId, error);
        }
      }
      if (failed) {
        root.sleepRetryAt = Math.min(ts + 5_000, root.sleepTimerAt, root.sleepRetryAt > ts ? root.sleepRetryAt : Infinity);
      } else if (reconcile) root.sleepRetryAt = Infinity;
      earliestNext = Math.min(earliestNext, root.sleepRetryAt);
      root.scheduleSleepTimer(earliestNext, ts);
      return { transitioned, nextTransitionAt: Number.isFinite(earliestNext) ? earliestNext : null };
    };
    const next = root.sleepReconcileChain.then(run, run);
    root.sleepReconcileChain = next.then(() => undefined, () => undefined);
    return next;
  }
  /** Scan all enabled sleep schedules and arm the dedicated clock without changing employee states. */
  async armSleepTimer(now = Date.now()): Promise<number | null> {
    return (await this.scanSleepSchedules(now, false)).nextTransitionAt;
  }
  /** Shared sleep-entry / sleep-exit side effects used by both manual settings and scheduled transitions. */
  private applySleepTransition(
    s: EmployeeState,
    nextSleeping: boolean,
    now: number,
    audit?: ScheduleAuditActor,
  ) {
    if (nextSleeping) {
      this.takeovers.clear();
      const sessionsToCancel = new Set<string>();
      const taskIdsToRelease: string[] = [];
      const cappedWaiting: string[] = [];
      for (const t of s.tasks) {
        if (t.backgroundWait) {
          const alreadyReady = Boolean(t.backgroundWait.ready);
          if (!alreadyReady) {
            if (t.backgroundWait.session) sessionsToCancel.add(t.backgroundWait.session);
            if (t.workSession) sessionsToCancel.add(t.workSession);
            if (t.computerSession) sessionsToCancel.add(t.computerSession);
          }
          delete t.backgroundWait;
          delete t.quantumYield;
          delete t.backoffYield;
          taskIdsToRelease.push(t.id);
          if (!ended(t.status) && !isParked(t.status)) {
            if (alreadyReady) {
              // Background result already landed in the session; queue cleanly for wake without burning restart recovery.
              t.status = "queued";
              t.nextCheckAt = 0;
              t.queueReason = "后台结果已返回，因热心市民进入睡眠模式暂缓继续；唤醒后立即续做。";
              if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, now);
            } else {
              const due = t.nextCheckAt || 0;
              const before = t.status;
              const nextStatus = this.recover(
                t,
                "热心市民进入睡眠模式，已终止原后台作业；唤醒后在原会话核对实际状态继续，不自动重跑已启动的操作。",
                now,
                undefined,
                "restart",
              );
              if (nextStatus === "recovering") t.nextCheckAt = Math.max(t.nextCheckAt, due);
              else if (nextStatus === "waiting" && before !== "waiting") cappedWaiting.push(t.id);
              if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, now);
            }
          }
        } else {
          delete t.quantumYield;
          // Preserve backoffYield on deferred 429/5xx tasks so wake_skip never misclassifies them as task_wait children.
          if (t.status !== "deferred") delete t.backoffYield;
          if (this.busy.has(t.id)) {
            this.sleepCancelledTasks.add(t.id);
            const activeSession = this.busy.get(t.id)?.session;
            if (activeSession) sessionsToCancel.add(activeSession);
            if (t.workSession) sessionsToCancel.add(t.workSession);
            if (t.computerSession) sessionsToCancel.add(t.computerSession);
            taskIdsToRelease.push(t.id);
          } else if (t.status === "running") {
            if (t.workSession) sessionsToCancel.add(t.workSession);
            if (t.computerSession) sessionsToCancel.add(t.computerSession);
            taskIdsToRelease.push(t.id);
            t.status = "queued";
            t.nextCheckAt = 0;
            t.queueReason = "热心市民已进入睡眠模式，唤醒后继续。";
            if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, now);
          }
        }
      }
      this.store.afterCommit(() => {
        this.cancelSuspensions("热心市民已进入睡眠模式");
        for (const sid of sessionsToCancel) this.runtime.cancel(sid, "热心市民已进入睡眠模式");
        if (sessionsToCancel.size) void this.runtime.cleanupTaskBackground?.([...sessionsToCancel], "热心市民已进入睡眠模式");
        for (const tid of taskIdsToRelease) this.releaseWorkspace(tid, false, undefined, true);
        this.clearSlotContention();
        if (cappedWaiting.length) void this.notifyRecoveryLimit(cappedWaiting);
      });
    } else {
      // 唤醒时跳过睡眠期间错过的重复定时拍次，直接排到下一次未来触发时间（不补跑错过的每一拍）。
      const wakeCleanup: Array<{ pruneSessions: string[]; childId: string; sessions: string[] }> = [];
      for (const t of s.tasks) {
        if (!t.schedule?.repeat || ["stopped", "cancelled", "sealed", "done"].includes(t.status)) continue;
        const due = Math.min(t.schedule.dueAt || Infinity, t.nextCheckAt || Infinity);
        if (due <= now || !(t.schedule.dueAt > 0)) {
          const beforeSnap = scheduleAuditSnapshot(t);
          delete t.schedule.queuedFire;
          if (isScheduleTemplate(t) && !isLegacyInFlightCycle(t)) {
            const activeChild = this.activeChildOf(s, t.id);
            if (activeChild && isModelDeferredChild(activeChild)) {
              wakeCleanup.push(
                this.autoSettleDeferredChild(s, t, activeChild, now, { reason: "wake_skip", clearQueuedFire: true }),
              );
            }
          }
          const upcoming = nextRepeatDue(t.schedule.repeat, now);
          if (upcoming) {
            t.schedule.dueAt = upcoming;
            if (t.status === "deferred" || t.status === "failed") {
              t.status = "deferred";
              t.nextCheckAt = upcoming;
            }
            appendScheduleAudit(t, {
              at: now,
              source: audit?.source || "system",
              action: "wake_skip",
              actorId: audit?.actorId,
              actorName: audit?.actorName,
              sessionId: audit?.sessionId,
              before: beforeSnap,
              after: scheduleAuditSnapshot(t),
              note: "唤醒跳过睡眠期间错过的定时拍次",
            });
          } else if (t.status === "deferred" || t.status === "failed") {
            t.status = "done";
            t.nextCheckAt = 0;
            t.finishedAt = now;
            appendScheduleAudit(t, {
              at: now,
              source: audit?.source || "system",
              action: "exhausted",
              actorId: audit?.actorId,
              actorName: audit?.actorName,
              sessionId: audit?.sessionId,
              before: beforeSnap,
              after: scheduleAuditSnapshot(t),
              note: "唤醒时周期生效范围已结束",
            });
          }
        }
      }
      if (wakeCleanup.length) {
        this.store.afterCommit(() => {
          for (const item of wakeCleanup) {
            this.releaseWorkspace(item.childId, false, undefined, true);
            if (item.sessions.length) void this.runtime.cleanupTaskBackground?.(item.sessions);
            for (const sid of item.pruneSessions) {
              void this.store.deleteSession(sid).catch(() => {});
              void this.store.remove(TASK_BRIEF_KIND, sid).catch(() => {});
            }
          }
        });
      }
    }
    this.store.afterCommit(() => this.runtime.onSleepChanged?.(this.employeeId, nextSleeping));
  }
  private async reconcileOwnSleepSchedule(now: number): Promise<{
    transitioned: boolean;
    sleeping: boolean;
    sleepSource?: SleepSource;
    nextTransitionAt: number | null;
  }> {
    if (this.deleting || this.deleted || this.resetting) {
      return { transitioned: false, sleeping: false, nextTransitionAt: null };
    }
    const prof = await this.profile();
    const win = evaluateSleepWindow(prof.sleepSchedule, now);
    const wakeExpired = typeof prof.sleepWakeUntil === "number" && (!win.enabled || now >= prof.sleepWakeUntil);
    const wakeOverrideActive = typeof prof.sleepWakeUntil === "number" && win.enabled && now < prof.sleepWakeUntil;
    const shouldSleep = win.enabled && win.inWindow && !prof.sleeping && !wakeOverrideActive;
    const shouldWake = (!win.enabled || !win.inWindow) && Boolean(prof.sleeping) && prof.sleepSource === "schedule";

    let nextAt = win.nextTransitionAt;
    if (wakeOverrideActive && prof.sleepWakeUntil !== undefined && (nextAt === null || prof.sleepWakeUntil < nextAt)) {
      nextAt = prof.sleepWakeUntil;
    }

    if (!wakeExpired && !shouldSleep && !shouldWake) {
      return {
        transitioned: false,
        sleeping: Boolean(prof.sleeping),
        sleepSource: prof.sleepSource,
        nextTransitionAt: nextAt,
      };
    }

    let changed = false;
    let sleepFlipped = false;
    let finalSleeping = Boolean(prof.sleeping);
    let finalSource: SleepSource | undefined = prof.sleepSource;
    let finalNextAt = nextAt;

    await this.store.transaction(async () => {
      if (this.deleting || this.deleted || this.resetting) return;
      const s = await this.state();
      const wasSleeping = Boolean(s.sleeping);
      const curWin = evaluateSleepWindow(s.sleepSchedule, now);
      if (typeof s.sleepWakeUntil === "number" && (!curWin.enabled || now >= s.sleepWakeUntil)) {
        delete s.sleepWakeUntil;
        changed = true;
      }
      const curOverrideActive = typeof s.sleepWakeUntil === "number" && curWin.enabled && now < s.sleepWakeUntil;
      if (curWin.enabled && curWin.inWindow) {
        if (!s.sleeping && !curOverrideActive) {
          s.sleeping = true;
          s.sleepSource = "schedule";
          delete s.sleepWakeUntil;
          changed = true;
        }
      } else if (s.sleeping && s.sleepSource === "schedule") {
        s.sleeping = false;
        delete s.sleepSource;
        changed = true;
      }
      const nowSleeping = Boolean(s.sleeping);
      if (wasSleeping !== nowSleeping) {
        sleepFlipped = true;
        this.applySleepTransition(s, nowSleeping, now, { source: "system" });
      }
      finalSleeping = nowSleeping;
      finalSource = s.sleepSource;
      finalNextAt = curWin.nextTransitionAt;
      if (curOverrideActive && s.sleepWakeUntil !== undefined && (finalNextAt === null || s.sleepWakeUntil < finalNextAt)) {
        finalNextAt = s.sleepWakeUntil;
      }
      if (changed) await this.save(s);
    });

    if (changed) {
      this.store.afterCommit(() => {
        void this.emitChanged();
        if (sleepFlipped && !(this.root || this).starting) this.schedule();
      });
    }

    return {
      transitioned: sleepFlipped,
      sleeping: finalSleeping,
      sleepSource: finalSource,
      nextTransitionAt: finalNextAt,
    };
  }
  /** Reconcile all employees' configured sleep schedules at `now` and re-arm the dedicated root sleepTimer. */
  async reconcileSleepSchedules(now = Date.now()) {
    return this.scanSleepSchedules(now, true);
  }
  /** Wait for all in-flight employee.run() invocations and busy slots to settle (used by Engine.close() and admin drain). */
  async waitIdle(timeoutMs = 10_000): Promise<boolean> {
    const root = this.root || this;
    if (timeoutMs <= 0) return root.inFlightRuns.size === 0 && root.busyTotal() === 0;
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const pending = [...root.inFlightRuns];
      if (!pending.length && root.busyTotal() === 0) return true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      if (pending.length) {
        await Promise.race([Promise.allSettled(pending), sleep(Math.min(remaining, 100))]);
      } else {
        await sleep(Math.min(remaining, 25));
      }
    }
  }
  /** True if any active backgroundWait suspension across employees is observing `sessionId`. */
  hasSuspendedSession(sessionId: string): boolean {
    if (!sessionId) return false;
    const root = this.root || this;
    for (const entry of root.suspensions.values()) {
      if (entry.session === sessionId) return true;
    }
    for (const member of root.members.values()) {
      for (const entry of member.suspensions.values()) {
        if (entry.session === sessionId) return true;
      }
    }
    return false;
  }
  /** True when global execution slots are exhausted with runnable work waiting. */
  get globalContended(): boolean {
    return (this.root || this).globalContendedEmployees.size > 0;
  }
  /** Scoped slot contention check: true if global slots are contended OR `employeeId` has local per-employee contention. */
  hasSlotContentionFor(employeeId?: string): boolean {
    const root = this.root || this;
    if (root.globalContendedEmployees.size > 0) return true;
    if (employeeId) return root.localContendedEmployees.has(employeeId);
    return root.localContendedEmployees.size > 0;
  }
  /** True when at least one runnable task across employees is waiting solely for an execution slot. */
  hasSlotContention(): boolean {
    return this.hasSlotContentionFor();
  }
  /** Subscribe to slot-contention notifications so idle background waits can yield immediately under load. */
  onSlotContention(fn: () => void, employeeId?: string): () => void {
    const root = this.root || this;
    const entry = { fn, employeeId };
    root.contentionListeners.add(entry);
    return () => { root.contentionListeners.delete(entry); };
  }
  private clearSlotContention() {
    this.setSlotContention(false, false);
  }
  private setSlotContention(globalContended: boolean, localContended = globalContended) {
    const root = this.root || this;
    if (globalContended) root.globalContendedEmployees.add(this.employeeId);
    else root.globalContendedEmployees.delete(this.employeeId);
    if (localContended) root.localContendedEmployees.add(this.employeeId);
    else root.localContendedEmployees.delete(this.employeeId);
    if (globalContended || localContended) {
      for (const listener of [...root.contentionListeners]) {
        if (globalContended || !listener.employeeId || listener.employeeId === this.employeeId) {
          listener.fn();
        }
      }
    }
  }
  cancelSuspensions(reason?: string) {
    for (const [taskId, entry] of [...this.suspensions]) this.cancelSuspension(taskId, entry.session, reason);
  }
  private cancelSuspension(taskId: string, session: string, reason?: string) {
    const entry = this.suspensions.get(taskId);
    entry?.wait.cancel();
    this.suspensions.delete(taskId);
    this.unpinParkedWorkspace(taskId, entry?.token, false);
    this.runtime.cancel(session, reason);
  }
  private clearBackgroundWait(task: Task) {
    const waiting = task.backgroundWait;
    delete task.quantumYield;
    delete task.backoffYield;
    if (!waiting) return;
    delete task.backgroundWait;
    const sessions = [...new Set([waiting.session, task.workSession, task.computerSession].filter((s): s is string => typeof s === "string" && !!s))];
    this.store.afterCommit(() => {
      this.cancelSuspension(task.id, waiting.session);
      this.unpinParkedWorkspace(task.id, waiting.token, false);
      this.releaseWorkspace(task.id);
      void this.runtime.cleanupTaskBackground?.(sessions);
    });
  }
  /** Best-effort notification; a failed count (e.g. during shutdown) is not an error for the caller. */
  async emitChanged() {
    const runtime = this.runtime, emit = runtime.emit; // the listener at the time of the change
    let counts: { activeTasks: number; runningTasks: number; inProgressTasks: number; attentionTasks: number; waitingTasks: number };
    let name = "";
    let avatar = "";
    let sleeping = false;
    let sleepSchedule: EmployeeSleepSchedule | null = null;
    let sleepSource: SleepSource | null = null;
    let sleepWakeUntil: number | null = null;
    try {
      counts = await this.store.employeeTaskCounts(this.employeeId);
      const prof = await this.profile();
      name = prof.name;
      avatar = prof.avatar || "";
      sleeping = Boolean(prof.sleeping);
      sleepSchedule = prof.sleepSchedule ? { ...prof.sleepSchedule } : null;
      sleepSource = prof.sleepSource ?? null;
      sleepWakeUntil = prof.sleepWakeUntil ?? null;
    } catch { return; }
    emit.call(runtime, "employee_changed", {
      employeeId: this.employeeId,
      name,
      avatar,
      sleeping,
      sleepSchedule,
      sleepSource,
      sleepWakeUntil,
      ...counts,
    });
  }
  schedule() {
    const root = this.root || this;
    root.priority.add(this.employeeId);
    if (this.closed || root.starting || this.isDraining()) return;
    root.wake(Date.now());
  }
  /** Walk parentId upward from `source` to find the nearest non-sealed, non-duty ancestor in the chain. */
  private nearestNonSealedAncestor(s: EmployeeState, source: Task): Task | undefined {
    const visited = new Set<string>([source.id]);
    let pid = source.parentId;
    while (pid && !visited.has(pid)) {
      visited.add(pid);
      const parent = s.tasks.find((item) => item.id === pid);
      if (!parent) break;
      if (parent.status !== "sealed" && !parent.dutyId && !parent.fromDuty) return parent;
      pid = parent.parentId;
    }
    return undefined;
  }
  private syncChainTitle(s: EmployeeState, task: Task, value: unknown): string {
    const title = cleanChainTitleArg(value);
    task.chainTitle = title;
    if (task.chainId) {
      for (const item of s.tasks) {
        if (item.chainId === task.chainId) item.chainTitle = title;
      }
    }
    return title;
  }
  private attachToChain(s: EmployeeState, source: Task, relation: TaskEdgeKind, branchLabel?: unknown, explicitChainTitle?: unknown): TaskChainFields {
    const sealedAbandoned = source.status === "sealed" && ["cancelled", "stopped", "failed"].includes(source.sealedFrom || "");
    const nonSealedAncestor = source.status === "sealed" ? this.nearestNonSealedAncestor(s, source) : undefined;
    assert(!source.novaTaken, SEALED_MESSAGE);
    const allowSealedRetry =
      source.status === "sealed" &&
      relation === "retry" &&
      (sealedAbandoned || !!nonSealedAncestor || !!source.chainId);
    assert(source.status !== "sealed" || allowSealedRetry, SEALED_MESSAGE);
    if (!source.chainId) {
      source.chainId = id("ch");
      source.chainSeq ||= 1;
    }
    const peers = s.tasks.filter((x) => x.chainId === source.chainId);
    const maxSeq = Math.max(0, ...peers.map((x) => x.chainSeq || 0));
    const label = typeof branchLabel === "string" && branchLabel.trim() ? clip(branchLabel.trim(), 80) : undefined;
    const existingChainTitle = source.chainTitle?.trim() || [...peers].reverse().find((x) => x.chainTitle?.trim())?.chainTitle?.trim();
    const resolvedChainTitle = explicitChainTitle !== undefined ? cleanChainTitleArg(explicitChainTitle) : existingChainTitle;
    if (resolvedChainTitle) {
      source.chainTitle = resolvedChainTitle;
      for (const peer of peers) peer.chainTitle = resolvedChainTitle;
    }
    if (relation === "retry") {
      const retried = taintMemoriesByTask(s.memories as MemoryRecord[], source.id, ["task_failed"], Date.now());
      if (retried.changed) {
        this.store.afterCommit(() => this.auditor?.scheduleEmployeeAudit(this.employeeId));
      }
      const parentId = source.status === "sealed"
        ? nonSealedAncestor?.id
        : (source.parentId ? (this.nearestNonSealedAncestor(s, source)?.id ?? source.parentId) : undefined);
      return {
        chainId: source.chainId,
        parentId: parentId || undefined,
        edgeKind: "retry",
        retryOf: source.id,
        chainSeq: maxSeq + 1,
        ...(label ? { branchLabel: label } : {}),
        ...(resolvedChainTitle ? { chainTitle: resolvedChainTitle } : {}),
      };
    }
    return {
      chainId: source.chainId,
      parentId: source.id,
      edgeKind: relation,
      chainSeq: maxSeq + 1,
      ...(label ? { branchLabel: label } : {}),
      ...(resolvedChainTitle ? { chainTitle: resolvedChainTitle } : {}),
    };
  }
  task(s: EmployeeState, key: string) {
    const t = s.tasks.find((t) => t.id === key);
    assert(t, "Task not found");
    return t;
  }
  authorize(s: EmployeeState, caller: string, a: Obj) {
    if (!caller) return undefined;
    const t = this.task(s, caller);
    if (t.rsi) assert(s.rsiEnabled && !rsiPaused(s.tasks.find(p => p.id === t.rsi!.planId)) && currentRsiPlan(s.tasks.find(p => p.id === t.rsi!.planId), t, s.ownerId, s.instruction), "持续委托已停止或授权已失效");
    return this.authorizeLoadedTask(t, caller, a);
  }
  /** Authorize a single task action without loading all historical tasks or runs. */
  async authorizeTask(caller: string, a: Obj): Promise<Task | undefined> {
    if (!caller) return undefined;
    const t = await this.findTask(caller);
    assert(t, "Task not found");
    if (t.rsi) {
      const profile = await this.profile();
      assert(await this.rsiTaskAllowed(t, profile) && !!profile.ownerId && await this.activeSchedulerOwner(profile.ownerId), "持续委托已停止或执行授权已失效");
    }
    return this.authorizeLoadedTask(t, caller, a);
  }
  private authorizeLoadedTask(t: Task, caller: string, a: Obj) {
    const action = a.action;
    if (t.rsi) assert(!this.isStoppingTask(caller) && !this.isStoppingTask(t.rsi.planId), "持续委托正在停止");
    const allowedWhileWorkspaceWait = t.status === "queued" && !!t.workspaceWait && (action === "vault_list" || action === "vault_get");
    assert(
      (t.status === "running" || allowedWhileWorkspaceWait) && this.busy.has(caller),
      "Task is no longer running",
    );
    if (t.rsi?.kind === "scan")
      assert(!t.rsi.observationV1 && ["list", "add", "help"].includes(action), "RSI 巡查只核对来源和派单，执行、验证与交付由独立工作项完成");
    if (MEMORY_ACTIONS.has(action) && t.group && !t.group.byOwner) {
      assert(false, "该群任务由非归属用户发起，长期记忆仅归属用户可用");
    }
    if (
      [
        "list",
        "ask",
        "help",
        "defer",
        "progress",
        "complete",
        "relay",
        "memory_search",
        "memory_propose",
        "memory_resolve",
        "memory_pin",
        "memory_forget",
        "remember",
        "forget",
        "vault_list",
        "vault_get",
      ].includes(action)
    )
      return t;
    if (action === "add") {
      assert(a.kind === "todo", "Task cannot create a second task of another kind");
      assert(
        !t.spawnedFromScheduleTemplateId && !(t.spawnDepth && t.spawnDepth >= 1),
        "由周期定时子任务派生的任务不能再递归创建新任务",
      );
      if (t.scheduleTemplateId || t.schedule?.repeat) {
        assert(
          a.nextAt === undefined && a.nextCheckInMinutes === undefined,
          "周期定时任务中不能通过创建延时任务绕过模板调度周期；请去掉 runAt/delayMinutes 或由定时模板驱动",
        );
        assert(
          typeof a.key === "string" && a.key.trim().length > 0,
          "周期定时任务派发独立任务时必须提供业务去重键 dedupeKey（避免重复周期反复建单）",
        );
      }
      return t;
    }
    if (action === "update") {
      assert(
        !t.scheduleTemplateId && !t.schedule?.repeat,
        "周期定时任务的触发周期由系统模板统一驱动，不能调用 task_reschedule 改期；若本轮已结束请直接结束本轮，若需等待本轮已提交的外部异步作业请使用 task_wait",
      );
      assert(
        !t.spawnedFromScheduleTemplateId,
        "由周期定时任务派生的任务不能自我改期（避免变相轮询）；如需等待外部结果请使用 task_wait，或由用户手动调整",
      );
      assert(
        a.id === t.id &&
          Object.keys(a).every((k) =>
            ["action", "id", "nextAt", "nextCheckInMinutes"].includes(k),
          ),
        "Task may only reschedule itself",
      );
      return t;
    }
    throw Error("Action is user-only");
  }
  async execute(
    caller: string,
    a: Obj,
    owner: Owner = { token: "", name: "" },
    boundExecution?: { execution: Execution; cwd: string; note?: string; deviceOnly?: boolean },
    stepFiles: PublicationFile[] = [],
    preview?: CollectedPreview,
    execOpts?: {
      taskTag?: string;
      routing?: Task["routing"];
      /** Host-validated current user turn; never accepted from model arguments. */
      matterContext?: MatterContext;
      dmRoute?:RouteBinding;
      dmSource?: { session: string; seq: number; correction?: number; split?: boolean; itemKey?: string };
      artifactSourceIds?: string[];
      hostDeliveryGate?: HostDeliveryGate;
      /** Host-authored retry identifier (the persisted controller turn). */
      deliveryAttemptId?: string;
      completionReportSource?:CompletionReportSource;
      origin?: MemoryOrigin;
      sessionId?: string;
      actorId?: string;
      auditSource?: ScheduleAuditSource;
      actorName?: string;
      group?: TaskGroup;
      groupId?: string;
      alignmentRevision?: number;
      querySource?: QuerySource;
      queryFrameKey?: string;
    },
  ): Promise<{ value: any; stop?: boolean; secret?: string; adaptiveObservation?:AdaptiveObservation }> {
    const action = a.action;
    assert(!this.deleting, "Employee is being deleted");
    assert(typeof action === "string", "employee action required");
    assert(!action.startsWith("orbit_"), "星轨功能已移除");
    if (a.text !== undefined)
      assert(
        typeof a.text === "string" && [...a.text].length <= 8000,
        "text exceeds 8000",
      );
    const rawOrigin =
      execOpts?.origin ??
      (typeof a.origin === "string" && VALID_MEMORY_ORIGINS.has(a.origin as MemoryOrigin)
        ? (a.origin as MemoryOrigin)
        : undefined);
    const effectiveOrigin: MemoryOrigin = caller ? "model_task" : (rawOrigin ?? "ui");
    const byUser = effectiveOrigin === "ui";
    if (!caller && MEMORY_ACTIONS.has(action) && (execOpts?.groupId || execOpts?.group))
      assert(false, "请在私聊中管理个人记忆");
    const auditSource: ScheduleAuditSource =
      execOpts?.auditSource ?? (caller ? "model_task" : effectiveOrigin === "model_chat" ? "model_chat" : "ui_control");
    if (action === "memory_audit") {
      assert(byUser && !caller, "memory_audit is owner/UI only");
      const auditor = this.auditor;
      if (!auditor) {
        await this.updateProfile((prof) => {
          const pruned = pruneMemories(prof.memories as MemoryRecord[]);
          prof.memories = pruned.memories;
        });
        return { value: { ok: true, audited: 0, note: "MemoryAuditor 未启用，已执行本地规则清理" } };
      }
      const res = await auditor.auditEmployeeNow(this.employeeId, { force: true });
      return { value: res };
    }
    const current = await this.authorizeTask(caller, a);
    if(action==="progress"&&a.readStepOutput!==undefined){
      assert(current&&caller&&Object.keys(a).every(k=>["action","text","readStepOutput"].includes(k)),"读取阶段产物须单独调用");
      const req=a.readStepOutput;assert(req&&typeof req==="object"&&Number.isSafeInteger(req.step)&&req.step>=1&&req.step<=(current.plan?.length||0),"读取步骤无效");
      assert(!req.offset||req.base,"分页读取须绑定首次返回的 base");
      const label=cleanStepOutputLabelArg(req.label);
      const session=this.busy.get(current.id)?.session||(current.side==="computer"?current.computerSession:current.workSession);
      assert(session&&(!execOpts?.sessionId||execOpts.sessionId===session)&&(session===current.workSession||session===current.computerSession),"只能读取当前任务会话");
      const cut=await retiredContext(this.store,session);
      assert(!cut?.whole&&!await this.store.object(RETIRED_TASK_HISTORY,current.id),"任务产物已不可用");
      const prior=stageRevisionCandidate(this.employeeId,current,session,req.step,label,cut?.generation);
      assert(prior,"当前任务会话没有此名称的阶段产物");
      const base=stageRevisionBase(this.employeeId,current,prior,cut?.generation)!;
      assert(req.base===undefined||req.base===base,"版本基线已变化，请从头读取");
      return {value:{ok:true,...readRevisionPage(base,String(prior.text||""),(prior.files||[]).map((f:FileRef)=>f.name),req.offset),hasPreview:!!prior.preview}};
    }
    if(action==="progress"&&a.readReport!==undefined){
      assert(current&&caller===current.id&&execOpts?.sessionId===current.workSession&&this.busy.get(caller)?.session===current.workSession&&!a.stepOutput&&a.readStepOutput===undefined&&!a.plan&&!a.alignment,"只能在当前执行会话单独读取报告基线");
      const args=a.readReport;assert(!args.offset||args.base,"分页读取须绑定首次返回的 base");
      const base=await loadRevisionBase(this.store,this.employeeId,current,args.base);
      if(!base)return {value:{ok:false,next:"当前任务帧尚无可编辑的独立正文快照；历史混合快照不能作为可编辑基线。"}};
      return {value:{ok:true,...readRevisionPage(base.id,base.body,base.fileNames,args.offset),hasPreview:base.hasPreview}};
    }

    if (action.startsWith("vault_")) {
      if (action === "vault_list")
        return { value: { entries: await this.vault.list(), tip: VAULT_USAGE } };
      if (action === "vault_get") {
        const value = await this.vault.get(a.id, a.text, caller);
        return {
          value: {
            id: value.id,
            type: value.type,
            name: value.name,
            condition: value.condition,
            content:
              "[withheld from transcript; available only to current turn]",
          },
          secret: JSON.stringify(value),
        };
      }
      throw Error("密码本增删改只能由本人在「设置 → 密码本」里操作");
    }
    let stop = false,
      refused: { taskId: string; needed: Obj } | undefined;
    const writtenDeliverables: Array<{ dir: string; ownerId?: string }> = [];
    const writtenPreviews: Array<{ id: string; dir: string; ownerId?: string }> = [];
    const cleanupStaged = async () => {
      for (const item of writtenDeliverables.splice(0)) {
        await this.store.files.remove(item.dir, item.ownerId).catch(() => {});
      }
      for (const item of writtenPreviews.splice(0)) {
        await this.store.files.remove(item.dir, item.ownerId).catch(() => {});
        await this.store.remove("preview", item.id).catch(() => {});
      }
    };
    const profileSnapshot = ["list", "complete", "progress", "memory_propose", "remember"].includes(action) ? await this.profile() : undefined;
    const workPrinciples = ["list", "complete", "memory_propose", "remember"].includes(action) ? await getWorkPrinciples(this.store, profileSnapshot!.ownerId) : "";
    const principlesText = (sInstruction: unknown) => effectiveWorkPrinciples(workPrinciples, sInstruction);
    let retryGuard: (() => Promise<boolean>) | undefined;
    let activeRetryClaim: string | undefined;
    let pauseReviewRetry: ((reason: string) => Promise<{value:any;stop:true}>) | undefined;
    type StagedComplete = {
      expectedRevision: number;
      expectedPlanRevision: number;
      summaryRaw: string;
      evidenceRaw: string;
      deliverableRaw: string;
      summary: string;
      completion: string;
      deliverable: string;
      deliverableFiles?: FileRef[];
      preview?: PreviewRef;
    };
    type StagedStepOutput = {
      expectedRevision: number;
      step: number;
      label: string;
      explicitLabel?: true;
      session: string;
      ref: number;
      text: string;
      fingerprint: string;
      generation?: string;
      revisionBase?: string;
      revisionRequest?: string;
      fileDigests: Record<string,string>;
      previewManifest?: PreviewManifest;
      duplicate?: { ref: number; preview?: PreviewRef };
      files: FileRef[];
      preview?: PreviewRef;
    };
    let stagedComplete: StagedComplete | undefined;
    const versionFiles = new VersionFiles();
    let recoveredRevisionBody:string|undefined;
    let boundCompleteFiles:PublicationFile[]|undefined;
    let revisionMaterial:{base:string;family:string;body:string;files:PublicationFile[];preview?:CollectedPreview;source:string;requestKey?:string}|undefined;
    const readSource=(task:Task,rows:readonly Message[],ref:unknown,options:Parameters<typeof resolveDeliverable>[2],revision:Obj|undefined)=>{
      // Editing material is never presented as assistant/tool evidence. Keep only
      // actual current-window references and require normal independent review.
      if(revision?.edits&&ref===undefined)return {declared:true,refs:[],texts:[],later:[]} as ReturnType<typeof resolveDeliverable>;
      const selected=resolveDeliverable(rows,ref,options);
      if (options?.exactRefs && selected.declared && !selected.error && !revision && !options.report && !a.outlineReviewRetry) {
        const change = reportRollback(rows, selected.refs, selected.texts, selected.later);
        if (change && task.deliverableNeeded?.rollback !== JSON.stringify(change)) {
          return { ...selected, rollback: JSON.stringify(change),
            error: `正文 #${change.newer} 已随之前的交付保存，先前工具拦截没有否定这份报告。本次回退到较短的 #${change.older}，请检查是否遗漏场景、结果和截图。保留详细版请用 deliverableRefs:[${change.newer}]，确需旧版可再次指定原编号。` };
        }
      }
      // The source turn's prose cannot substitute for its reportBody.
      const priorSeq=task.unverifiedReport?.reportSource?.seq;
      if(!selected.error && !options?.report && priorSeq && selected.refs.includes(priorSeq))
        return {...selected,texts:[],error:"保存的正文已不适用于当前要求；请提交当前正文，不要引用旧稿的通讯消息。"};
      return selected;
    };

    // An ordinary repair can reuse the *one* host-frozen body, never a report
    // guessed from similar text. No verdict, evidence, or old citation is reused.
    const repairScope = (task:Task,scope:()=>string) => partialDigest([scope(),task.requirementHistory,task.attachments]);
    const reportSourceFor = (task:Task, rows:readonly Message[], generation:string|undefined, scope:()=>string, draft?:OutlineDraft):CompletionReportSource|undefined => {
      if(draft) return draft.reportSource;
      if(a.reportBody!==undefined) return execOpts?.completionReportSource;
      const saved=task.unverifiedReport, source:CompletionReportSource|undefined=saved?.reportSource;
      if(!source || task.status!=="running" || task.supplementPending || !execOpts?.hostDeliveryGate ||
          execOpts.sessionId!==task.workSession || caller!==task.id || a.outlineReviewRetry!==undefined ||
          activeRetryClaim || a.revision!==undefined || task.novaVerify ||
          (!saved.repairVersion || saved.repairVersion!==task.deliveryVersions?.at(-1)?.id || task.deliveryVersions?.at(-1)?.status!=="gaps") ||
          saved.session!==task.workSession || saved.revision!==(task.revision||0) || saved.plan!==(task.planRevision||0) ||
          saved.cycle!==(task.cycleBoundarySeq||0) || saved.generation!==generation || saved.repairScope!==repairScope(task,scope) ||
          !Array.isArray(saved.refs) || saved.refs.length!==1 || saved.refs[0]!==source.seq) return;
      const ref=a.deliverableRef;
      if(ref!==undefined && !(Array.isArray(ref) && ref.length===1 && ref[0]===source.seq)) return;
      const attempt=Number(execOpts.deliveryAttemptId);
      if(!Number.isSafeInteger(attempt) || attempt<=source.seq) return;
      const turn=rows.find(r=>r.seq===attempt);
      if(turn?.role!=="assistant" || !turn.model || turn.error || turn.runtime || turn.privateResultRef ||
          turn.calls?.at(-1)?.name!=="task_complete") return;
      // A supplement or explicit choice to replace/discard the frozen body
      // breaks continuity. Fresh authored prose keeps normal auto-pick semantics.
      if(rows.some(row=>{
        if((row.seq||0)<=source.seq || (row.seq||0)>attempt) return false;
        if(row.taskInput) return true;
        if(row.role!=="assistant" || !row.model || row.error) return false;
        if(ref===undefined && authored(row) && isAutoDeliverableCandidate(row) && bodyLength(row)>=BODY_CHARS) return true;
        if(row.seq===attempt) return false;
        return row.calls?.some(c=>c.name==="task_complete" && (
          typeof c.arguments?.reportBody==="string" && c.arguments.reportBody.trim() ||
          Array.isArray(c.arguments?.deliverableRefs) && (c.arguments.deliverableRefs.length!==1 || c.arguments.deliverableRefs[0]!==source.seq) ||
          Array.isArray(c.arguments?.revision?.edits)));
      })) return;
      const body=resolveCompletionReport(rows,task,source,generation);
      if(body===undefined || partialDigest([saved.refs,[body]])!==saved.body) return;
      execOpts.hostDeliveryGate.assertRepairBody(task,source.seq,body);
      return source;
    };

    type RevisionBase=NonNullable<Awaited<ReturnType<typeof loadRevisionBase>>>;
    const archiveKey=(base:RevisionBase)=>partialDigest([base.row.files||[],base.row.preview??null,base.row.reportBodySource,base.row.reportCaveats??null]);
    let frozenRepair:{marker:string;archive:string;inheritedCaveats?:string[]}|undefined;
    const repairCurrent=(task:Task,live:RevisionBase|undefined)=>!frozenRepair||
      !!live&&!!task.unverifiedReport&&partialDigest(task.unverifiedReport)===frozenRepair.marker&&archiveKey(live)===frozenRepair.archive;
    let preResolvedTexts: { summary: string; completion: string; deliverable: string } | undefined;
    const revisionHeadCurrent=async (task:Task,allow?:string)=>{
      if(!revisionMaterial)return true;
      const live=await loadRevisionBase(this.store,this.employeeId,task);
      return live?.family===revisionMaterial.family&&(live.id===revisionMaterial.base||live.id===allow&&live.body===revisionMaterial.body)&&repairCurrent(task,live);
    };
    let proposedPartial: { fence: string; caveats: string[]; waived: { index: number; content: string }[]; fileDigests: string[] } | undefined;
    let hostDelivery: { scope: string; receiptScopeCurrent: () => Promise<boolean>; fence?: string; objections: string[]; phaseReceiptAliases?: PhaseReceiptAlias[]; hostProof?:HostProofSummaryV1 } | undefined;
    let stagedStepOutput: StagedStepOutput | undefined;
    let stagedCommitted = false;
    let preGitAudit: GitAuditEvidence | undefined;
    let prePhaseAudit: TaskPhaseAudit | undefined;
    try {
      if (action === "complete") {
        assert(current && current.side !== "computer", "Complete requires the main task session");
        if(current.workSession) {
          const source=await this.store.session(current.workSession).catch(()=>undefined);
          if(source?.asyncCoordinator)assert(execOpts?.hostDeliveryGate,"当前任务必须由宿主门禁校验");
        }
        if(a.reportBody!==undefined)assert(!!execOpts?.hostDeliveryGate&&execOpts.sessionId===current.workSession&&
          !!execOpts.completionReportSource&&typeof a.reportBody==="string"&&a.reportBody.trim()&&
          partialDigest(a.reportBody)===execOpts.completionReportSource.digest&&!current.novaVerify&&a.deliverableRef===undefined&&
          a.revision?.edits===undefined&&a.outlineReviewRetry===undefined,"未能确认当前调用的独立正文，未交付。");
        if (execOpts?.hostDeliveryGate) {
          const pointer = await this.store.object<ReviewRetryPointer>(REVIEW_RETRY_KIND,current.id);
          if (pointer) {
            if (this.activeReviewRetryClaims.has(current.id))
              return {value:{ok:false,code:"delivery_retry_claimed",next:"原稿重试正在执行，不得重复提交。"}};
            {
              const claim = execOpts.deliveryAttemptId ?? id("retry-attempt-");
              pauseReviewRetry = async reason => {
                await this.update(async s => {
                  const t = this.authorize(s,caller,a)!;
                  const latest = await this.store.object<ReviewRetryPointer>(REVIEW_RETRY_KIND,t.id);
                  if (latest?.version !== pointer.version || t.workSession !== pointer.session ||
                      t.revision !== current.revision || t.status !== "running") return;
                  t.reviewHold={session:pointer.session,revision:pointer.revision,refs:pointer.refs || [],versionId:pointer.version};
                  t.waiting=reason+" 原稿仍保留，未交付。请明确重新校验原稿或补充要求；不重放已完成操作。";
                  t.waitingAssist={title:"原稿重试已暂停",allowCustom:true,reviewDraft:true,
                    quickActions:[{label:"重新校验原稿",reply:"重新校验原稿",tone:"primary"}]};
                  t.status="waiting"; t.nextCheckAt=0;
                  this.clearRecovery(t); this.note(s,t,"help","系统",t.waiting);
                  if(t.scheduleTemplateId)this.syncTemplateFromChild(s,t,Date.now());
                });
                return {stop:true,value:{ok:false,code:"delivery_retry_stale",next:reason+" 不得自动替换或重放原稿。等待用户。"}};
              };
              // Don't steal a previous claim even after a restart. An explicit
              // user retry rebinds the archive to a new attempt below in control.
              if (pointer.claim && pointer.claim!==claim)
                return await pauseReviewRetry("上次原稿重试中断或未通过宿主检查。");
              const valid = pointer.employee===this.employeeId && pointer.task===current.id &&
                pointer.owner===profileSnapshot!.ownerId && pointer.session===current.workSession &&
                (!execOpts.sessionId || execOpts.sessionId===pointer.session) &&
                pointer.revision===(current.revision || 0) && pointer.cycle===(current.cycleBoundarySeq || 0) &&
                (pointer.actor===pointer.owner || pointer.actor===taskConversationUser(current,pointer.owner));
              if(!valid) return await pauseReviewRetry("上次原稿归属或任务范围已变化。");
              // Atomic durable claim before reading bytes. Distinct tool batches
              // never race to consume an offer or accept their own replacement.
              this.activeReviewRetryClaims.add(current.id);
              activeRetryClaim=current.id;
              const claimed=await this.store.transaction(async()=>{
                const latest=await this.store.object<ReviewRetryPointer>(REVIEW_RETRY_KIND,current.id);
                if(!latest || partialDigest(latest)!==partialDigest(pointer))return false;
                await this.store.save(REVIEW_RETRY_KIND,current.id,{...latest,claim});
                return true;
              });
              if(!claimed)return {value:{ok:false,code:"delivery_retry_claimed",next:"重试状态已变化，不得重复提交。"}};
              const restored=await restoreReviewRetry(this.store,this.employeeId,current,pointer.version);
              retryGuard=async()=>{
                const latest=await this.store.object<ReviewRetryPointer>(REVIEW_RETRY_KIND,current.id);
                return !!restored && latest?.claim===claim && latest.version===pointer.version && latest.fence===pointer.fence &&
                  await partialFence(this.store,this.employeeId,pointer.owner,current,principlesText(profileSnapshot!.instruction),
                    restored.proposal.refs,pointer.echo)===pointer.fence;
              };
              if(!restored || !await retryGuard())return await pauseReviewRetry("上次草稿或证据已变化，不能原样恢复。");
              const proposal=restored.proposal;
              const rows=(await modelHistoryRows(this.store,pointer.session)).rows;
              const outputs=(current.stepOutputs || []).filter((o:Obj)=>o.session===pointer.session);
              const cited=proposal.revisionBody!==undefined&&!proposal.refs.length?{refs:[],texts:[],error:undefined}:resolveDeliverable(rows,proposal.refs,{...deliveryWindow(current),exactRefs:true,
                confirmEmpty:current.deliverableNeeded?.emptyGuard,stepOutputs:outputs,excludeAuto:outputs.map((o:Obj)=>o.ref)});
              if(cited.error || partialDigest([cited.refs,cited.texts])!==proposal.bodyDigest)
                return await pauseReviewRetry("上次正文已变化，不能原样恢复。");
              a={action:"complete",text:proposal.evidence,summary:proposal.summary,
                deliverableRef:proposal.refs,caveats:proposal.caveats,outlineReview:proposal.outlineReview};
              recoveredRevisionBody=proposal.revisionBody;
              stepFiles=restored.files;preview=undefined;
            }
          }
        }
        const content = String(a.text || "").trim();
        const run = this.busy.get(current.id);
        const preHistory = current.workSession ? await modelHistoryRows(this.store, current.workSession) : undefined;
        const preSessionRows = preHistory ? [...preHistory.rows] : [];
        [preGitAudit, prePhaseAudit] = await Promise.all([
          current.workSession ? this.collectTaskGitAudit(current, preSessionRows) : undefined,
          current.workSession ? this.collectTaskPhaseAudit(current) : { anomalies: [] },
        ]);
        const approvedStages: PhaseAuditAnomaly[] = [];
        if (execOpts?.hostDeliveryGate) {
          for (const phase of prePhaseAudit.anomalies) {
            if (matchesApprovedPartial(current, [{ content: phase.descriptor }], true)) approvedStages.push(phase);
          }
          // Defer older coverage anomalies to the deterministic host scope gate instead of
          // forcing the worker to resume checks the requester may have cancelled.
          const prior = priorCoverage(current, preSessionRows);
          prePhaseAudit.anomalies = prePhaseAudit.anomalies.filter(p =>
            !prior.stages.has(p.phaseSession) && !approvedStages.includes(p));
        }
        if (!current.supplementPending) {
          const { since, sinceSeq } = deliveryWindow(current);
          const prePhaseDescriptors = prePhaseAudit.anomalies.map((item) => item.descriptor);
          const scope = () => JSON.stringify([current.revision, current.planRevision, current.plan, current.outlineReferences, prePhaseDescriptors, current.workSession,
            since, sinceSeq, current.text, current.answer, current.approvedPartial, current.approvedActions, principlesText(profileSnapshot!.instruction)]);
          const retry = a.outlineReviewRetry !== undefined;
          const draft = retry ? run?.outlineDraft : undefined;
          const retryValid = !retry || (!!draft && draft.token === a.outlineReviewRetry && draft.scope === scope());
          if (retryValid) {
            const unfinished = unfinishedSteps(current.plan);
            const references = [...new Set([...outlineSteps(current, unfinished), ...prePhaseDescriptors])];
            const evidence = draft?.evidence ?? content;
            const summary = draft ? draft.summary : a.summary;
            const deliverableRef = draft ? draft.deliverableRef : a.deliverableRef;
            let files = draft ? draft.files : (stepFiles.length ? stepFiles : undefined);
            let collectedPreview = draft ? draft.preview : preview;
            const revision=(draft?.revision ?? a.revision) as Obj|undefined;
            const citationRef=recoveredRevisionBody!==undefined&&Array.isArray(deliverableRef)&&!deliverableRef.length?undefined:deliverableRef;
            let caveatsCheck = deliveryCaveats(current, draft ? draft.caveats : a.caveats);
            const sessionRows = preSessionRows;
            const stepOutputs = (current.stepOutputs || []).filter((output: Obj) => output.session === current.workSession);
            const excludeAuto = stepOutputs.map((output: Obj) => output.ref);
            const planOk = this.planReady(current, execOpts?.hostDeliveryGate);
            const summaryValid = summary === undefined || validDeliverySummary(summary);
            const reportSource=reportSourceFor(current,sessionRows,preHistory?.generation,scope,draft);
            const cited = evidence && planOk
              ? readSource(current,sessionRows, citationRef, { ...(reportSource&&{report:{source:reportSource,task:current,generation:preHistory?.generation}}), since, sinceSeq, exactRefs: !!execOpts?.hostDeliveryGate, confirmEmpty: current.deliverableNeeded?.emptyGuard, excludeAuto, stepOutputs },recoveredRevisionBody!==undefined&&!citationRef?{edits:[]}:revision)
              : { error: "skip", texts: [] as string[], refs: [] as number[] };
            if(evidence&&planOk&&!cited.error){
              const base=await loadRevisionBase(this.store,this.employeeId,current);
              // Only the exact, last host-gaps snapshot may supply unchanged
              // repair material. This is not a revision, evidence reuse or a
              // workspace re-read. The normal materialization and host checks
              // still run on the fully restored proposal.
              if(reportSource&&!draft&&a.reportBody===undefined){
                const saved=current.unverifiedReport;
                const attempt=Number(execOpts!.deliveryAttemptId);
                const raw=sessionRows.find(row=>row.seq===attempt)?.calls?.at(-1)?.arguments;
                assert(base&&raw&&base.id===saved.repairVersion&&base.body===cited.texts.join("\n\n")&&
                  partialDigest(base.row.reportBodySource)===partialDigest(reportSource)&&archiveKey(base)===saved.repairArchive&&
                  Number.isSafeInteger(saved.repairAttempt)&&saved.repairAttempt>=reportSource.seq&&saved.repairAttempt<attempt,
                  "原稿归档已变化或不可用，请重新提交当前正文、附件和限制。");
                // Optional array placeholders are canonicalized by the public
                // tool schema; an explicit [] is NOT permission to silently
                // discard attachments or upgrade an unverified conclusion.
                if(a.caveats===undefined&&base.row.reportCaveats!==undefined){
                  if(Array.isArray(raw.caveats))throw Error("原稿仍有限制，请保留或明确提交更新后的 caveats；不要用空数组清除。");
                  caveatsCheck=deliveryCaveats(current,base.row.reportCaveats);
                  assert(caveatsCheck.ok,"原稿限制已变化，请重新明确提交");
                  execOpts!.hostDeliveryGate!.assertRepairMaterial([],caveatsCheck.caveats);
                }
                frozenRepair={marker:partialDigest(saved),archive:archiveKey(base),...(a.caveats===undefined&&{inheritedCaveats:caveatsCheck.caveats})};
                if(base.fileNames.length&&!base.hasPreview&&raw.files==null&&raw.preview==null&&
                    a.files===undefined&&a.preview===undefined&&!revision&&!files?.length&&!collectedPreview){
                  const changes=sessionRows.some(row=>(row.seq||0)>saved.repairAttempt&&(row.seq||0)<attempt&&
                    row.role==="assistant"&&row.model&&row.calls?.some(c=>c.name==="task_complete"&&
                      (c.arguments?.files!=null||c.arguments?.preview!=null||c.arguments?.revision!=null)));
                  if(!changes){
                    const inherited=await restoreRevisionMaterial(this.store,base,base.fileNames,false);
                    assert(inherited.files.length<=ATTACHMENTS_MAX&&inherited.files.every(f=>f.data.length<=ATTACHMENT_BYTES)&&
                      inherited.files.reduce((n,f)=>n+f.data.length,0)<=ATTACHMENTS_BYTES,"原稿附件超过数量或大小限制，请重新提交");
                    execOpts!.hostDeliveryGate!.assertRepairMaterial(inherited.files);
                    files=inherited.files;
                  }
                }
              }
              const source=partialDigest([cited.refs,cited.texts]);
              if(recoveredRevisionBody!==undefined){
                assert(base&&base.body===recoveredRevisionBody,"原修订报告已变化");
                revisionMaterial={base:base.id,family:base.family,body:base.body,files:files||[],preview:collectedPreview,source};
              } else if(base){
                const names=(files||[]).map(f=>safeFileName(f.name));
                assert(new Set(names).size===names.length&&new Set(base.fileNames).size===base.fileNames.length,"产物附件重名，请完整重交并明确区分文件");
                const scoped={employeeId:this.employeeId,taskId:current.id,ownerId:profileSnapshot!.ownerId};
                const reqKey=revision?revisionKey([revision,cited.texts,names,(files||[]).map(f=>partialFileDigest(f.data)),collectedPreview&&[collectedPreview.entry,collectedPreview.files.map(f=>[f.relPath,partialFileDigest(f.data)])]]):undefined;
                const replay=reqKey!==undefined&&reqKey===base.requestKey;
                const edited=revision?.edits||revision&&deliverableRef===undefined&&!source?undefined:cited.texts.join("\n\n");
                const material=replay?{body:base.body,keepFiles:base.fileNames.filter(n=>!names.includes(n)),keepPreview:base.hasPreview&&!collectedPreview}:
                  materializeRevision({base:base.id,body:base.body,fileNames:base.fileNames,hasPreview:base.hasPreview,verificationFiles:(base.row.files||[]).flatMap(f=>f.verificationMedia?[{name:f.name,sourceUrl:f.verificationMedia.sourceUrl}]:[])},{body:edited,revision,fileNames:names,hasPreview:!!collectedPreview},scoped);
                await assertRevisionImages(this.store,{...scoped,session:current.workSession!,attachments:current.attachments},base.body,material.body);
                const inherited=await restoreRevisionMaterial(this.store,base,material.keepFiles,material.keepPreview);
                files=[...(files||[]),...inherited.files]; collectedPreview=collectedPreview||inherited.preview;
                assert(files.length<=16&&files.reduce((n,f)=>n+f.data.length,0)<=64*1024*1024,"继承后的附件超过数量或大小限制");
                revisionMaterial={base:base.id,family:base.family,body:material.body,files,preview:collectedPreview,source,requestKey:reqKey};
              } else assert(revision===undefined,"当前帧没有可编辑的报告基线，请勿引用历史任务");
            }
            const { review, outlineError, unchecked } = resolveOutlineReview(a.outlineReview, draft, references);
            const needsReview = (current.outlineReviewRequired || unfinished.length > 0 || prePhaseDescriptors.length > 0) && !review;
            const unmet = unmetRequirements(current, review, sessionRows, !!execOpts?.hostDeliveryGate);
            const accepted = unmet.length > 0 && matchesApprovedPartial(current, unmet, true);
            const phaseContradictions = findPhaseAuditContradictions(review, prePhaseAudit, sessionRows, !!execOpts?.hostDeliveryGate);
            const gitContradictions = findGitOutlineContradictions(review, preGitAudit);
            const gitUnapproved = unapprovedGitSteps(preGitAudit);
            const gitAccepted = !gitUnapproved.length || matchesApprovedPartial(current, gitUnapproved);
            // Only the normal work-omission gate can create a versioned offer.
            // Do not reinterpret an unsafe action, pending execution grant, or
            // unreviewed static preview as verified retained work.
            const pendingPartial = !!execOpts?.hostDeliveryGate && unmet.length > 0 && !accepted &&
              !!(unfinished.length || prePhaseDescriptors.length) && !gitUnapproved.length &&
              !current.pendingActionApproval && !current.pendingGitDivergence && !current.novaVerify && !current.schedule?.repeat &&
              !Object.keys(current.blockedActions || {}).length && !collectedPreview;
            const readyToStage = Boolean(
              evidence &&
              planOk &&
              summaryValid &&
              caveatsCheck.ok &&
              !cited.error &&
              !outlineError &&
              !needsReview &&
              !unchecked.length &&
              !phaseContradictions.length &&
              (!unmet.length || accepted || pendingPartial) &&
              !gitContradictions.length &&
              gitAccepted,
            );
            const preArchive = { employeeId: this.employeeId, taskId: current.id, ownerId: profileSnapshot!.ownerId };
            const preSummaryRaw = typeof summary === "string" ? summary.trim() : "";
            const preDeliverableRaw = revisionMaterial?.body ?? cited.texts.join("\n\n");
            versionFiles.reportBodySource=reportSource;
            versionFiles.reportCaveats=reportSource?caveatsCheck.caveats:undefined;
            versionFiles.reportBody=preDeliverableRaw; versionFiles.requestKey=revisionMaterial?.requestKey;
            let preResolvedSummary = preSummaryRaw;
            let preResolvedCompletion = evidence;
            let preResolvedDeliverable = preDeliverableRaw;
            if (readyToStage || (!execOpts?.hostDeliveryGate && unmet.length && !gitUnapproved.length)) {
              files=await bindPublicationMedia(this.store,this.employeeId,current,preSummaryRaw+"\n\n"+preDeliverableRaw,files||[],[],revision?.dropFiles);
              boundCompleteFiles=files;
              if(revisionMaterial)revisionMaterial.files=files;
              [, [preResolvedSummary, preResolvedCompletion, preResolvedDeliverable]] = await Promise.all([
                versionFiles.stage(this.store, this.employeeId, current, files, collectedPreview),
                Promise.all([preSummaryRaw, evidence, preDeliverableRaw].map((text) => this.store.files.resolveTaskScreenshots(preArchive, text))),
              ]);
              preResolvedTexts = { summary: preResolvedSummary, completion: preResolvedCompletion, deliverable: preResolvedDeliverable };
            }
            if (readyToStage) {
              const summaryRaw = preSummaryRaw;
              const deliverableRaw = preDeliverableRaw;
              const choice = execOpts?.hostDeliveryGate && !gitUnapproved.length && !preGitAudit?.unapprovedHighRisk.length
                ? deliveryChoice(deliverableRaw) : undefined;
              if (choice) {
                if (reviewAnswer(current).includes("你问：" + choicePrompt(choice.question, choice.assist) + "\n"))
                  return { value: { ok: false, code: "delivery_decision_answered", next: "用户已经答复。按答复处理，移除已解决的提问后再送审，不要重复询问。" } };
                const held = await this.update(async s => {
                  const t = this.authorize(s, caller, a)!;
                  execOpts!.hostDeliveryGate!.assertActive();
                  if (!t.workSession || t.workSession !== current.workSession || t.revision !== current.revision ||
                      t.planRevision !== current.planRevision || t.cycleBoundarySeq !== current.cycleBoundarySeq ||
                      t.group?.groupId !== current.group?.groupId ||
                      (await modelHistoryRows(this.store, t.workSession)).revision !== preHistory?.revision||!await revisionHeadCurrent(t)) return false;
                  return this.holdDeliveryChoice(s, t, choice, cited.refs,
                    versionText(preResolvedSummary, preResolvedDeliverable, caveatsCheck.caveats, versionFiles), versionFiles);
                });
                if (held) return { stop: true, value: { ok: false, code: "delivery_decision_required", next: "已发出选择卡，等待用户回复。" } };
              }
              if (pendingPartial) {
                const fence = await partialFence(this.store, this.employeeId, profileSnapshot!.ownerId, current,
                  principlesText(profileSnapshot!.instruction), cited.refs);
                if (!fence) return { value: { ok: false, code: "partial_offer_stale", next: PARTIAL_OFFER_STALE } };
                proposedPartial = { fence, waived: unmet, fileDigests: (files || []).map(f => partialFileDigest(f.data)),
                  caveats: [...new Set([...(caveatsCheck.caveats || []),
                    ...unmet.map(step => "未完成：" + formatUserFacingPhaseAuditStep(step.content))])] };
              }
              // Validate a deliverable proposal before the fenced commit.
              if (execOpts?.hostDeliveryGate) {
                const body = replyBody(current, preResolvedSummary, preResolvedDeliverable, preResolvedCompletion);
                const limits = proposedPartial?.caveats ?? caveatsCheck.caveats;
                const proposal = versionText(preResolvedSummary, body, limits, versionFiles);
                const renderedReply = versionFiles.files.length ? versionText(preResolvedSummary, body, limits) : proposal;
                const proposalInput:HostDeliveryProposal = {
                  summary:summaryRaw,evidence,body:deliverableRaw,caveats:limits,
                  ...(!current.novaVerify&&{coverage:normalizeCompletionCoverage(draft?draft.coverage:a.coverage)}),
                  files:execOpts.hostDeliveryGate.files(files||[]),
                  ...(proposedPartial&&{prospectivePartial:true}),
                  ...(!current.pendingActionApproval&&!current.pendingGitDivergence&&!current.novaVerify&&!current.schedule?.repeat&&!current.silent&&
                    !collectedPreview&&!gitUnapproved.length&&onlyPreventedActions(current,sessionRows)&&{allowFixedPartial:true as const}),
                  waived:[...new Set([...approvedStages.map(p=>p.descriptor),...(accepted||proposedPartial?unmet.map(item=>item.content):[])])],
                  waivedStages:[...approvedStages,...(proposedPartial?prePhaseAudit.anomalies.filter(p=>proposedPartial!.waived.some(step=>step.content===p.descriptor)):[])].map(p=>p.phaseSession),
                };
                const verdict=await execOpts.hostDeliveryGate.check(current,sessionRows,proposalInput,renderedReply);
                const receiptScopeCurrent=async()=>!!current.workSession&&
                  (await modelHistoryRows(this.store,current.workSession)).revision===preHistory?.revision&&
                  (!verdict.receiptScopeCurrent||await verdict.receiptScopeCurrent())&&(!retryGuard||await retryGuard());
                if("hostChecked" in verdict||verdict.partialAllowed&&verdict.hostProof){
                  const objection=current.deliveryObjection;
                  const objections=[...new Set([...(!("hostChecked" in verdict)?verdict.missing:[]),
                    ...(objection&&objection.session===current.workSession&&objection.revision===(current.revision||0)&&objection.cycle===(current.cycleBoundarySeq||0)?objection.missing:[])])];
                  hostDelivery={scope:scope(),receiptScopeCurrent,objections,phaseReceiptAliases:verdict.phaseReceiptAliases,hostProof:verdict.hostProof,
                    fence:proposedPartial?.fence||(objections.length?await partialFence(this.store,this.employeeId,profileSnapshot!.ownerId,current,principlesText(profileSnapshot!.instruction),cited.refs):undefined)};
                }else{
                  if(pauseReviewRetry)return await pauseReviewRetry("原稿没有通过本次宿主检查："+verdict.missing.slice(0,3).join("；"));
                  const lengthIssue=verdict.replyLength;
                  const failureScope=partialDigest([current.workSession,current.revision,since,sinceSeq,verdict.repeatScope??verdict.missing]);
                  const repair=lengthIssue&&nextReplyRepair(current.replyRepair,failureScope,lengthIssue.count);
                  const paused=await this.update(async s=>{
                    const t=this.authorize(s,caller,a)!;execOpts.hostDeliveryGate!.assertActive();
                    if(t.status!=="running"||t.supplementPending||!t.workSession||t.workSession!==current.workSession||
                      t.group?.groupId!==current.group?.groupId||t.revision!==current.revision||t.planRevision!==current.planRevision||
                      t.cycleBoundarySeq!==current.cycleBoundarySeq||!await receiptScopeCurrent()||!await revisionHeadCurrent(t))return undefined;
                    if(repair){t.replyRepair=repair;return false;}
                    const shareable=await this.mayShowReport(t,sessionRows,preGitAudit);
                    const saved=shareable?await saveDeliveryVersion(this.store,this.employeeId,t,proposal,"gaps",versionFiles,deliverableRaw||summaryRaw,
                      verdict.missing,false,undefined,verdict.phaseReceiptAliases,undefined,verdict.hostProof):undefined;
                    t.deliveryReviewStatus="host_gaps";delete t.deliveryReviewReason;
                    if(saved?.version.hostAcceptance)t.hostAcceptance=saved.version.hostAcceptance;
                    else delete t.hostAcceptance;
                    if(cited.refs.length&&cited.texts.length)t.unverifiedReport={
                      session:t.workSession,revision:t.revision||0,cycle:t.cycleBoundarySeq||0,plan:t.planRevision||0,
                      ...(reportSource&&{reportSource,...(saved&&{repairVersion:saved.version.id,repairScope:repairScope(current,scope),
                        repairAttempt:Number(execOpts.deliveryAttemptId),
                        repairArchive:partialDigest([versionFiles.files,versionFiles.previewManifest??null,reportSource,versionFiles.reportCaveats??null])})}),refs:cited.refs,body:partialDigest([cited.refs,cited.texts]),generation:(await retiredContext(this.store,t.workSession))?.generation,
                    };
                    else delete t.unverifiedReport;
                    const previous=t.reviewFailures?.scope===failureScope?t.reviewFailures:undefined;
                    const count=(previous?.count||0)+1;
                    t.reviewFailures={scope:failureScope,count,repeats:count-1};
                    // Persist the exact draft without a provisional approval.
                    // A real interrupted RSI work turn may reconcile once on
                    // its still-valid original grant; identical gaps otherwise
                    // pause without a model audit, acceptance or replay.
                    if(count<3&&!lengthIssue)return false;
                    const quiet=shareable&&!t.schedule&&!t.scheduleTemplateId&&!t.partialDelivery&&!lengthIssue;
                    if(quiet&&!proposedPartial&&!verdict.citationRepair&&verdict.receiptScopeCurrent&&verdict.hostProof?.acceptance.kind==="host_gaps"&&
                      await this.continueInterruptedRsiGap(s,t))return "continue-restart" as const;
                    this.clearRecovery(t);await this.discardUnverifiedDraft(t);delete t.interimDelivery;delete t.replyRepair;
                    t.status=quiet?"review_paused":"waiting";t.nextCheckAt=0;
                    t.waiting=(lengthIssue?"回复超过字数限制，原稿保留。":"宿主检查仍有缺口，原稿保留，尚未交付。")+"\n"+verdict.missing.slice(0,12).join("；");
                    t.reviewHold={...(reportSource&&{reportSource}),session:t.workSession,revision:t.revision||0,refs:cited.refs,repair:true,
                      ...(saved&&{versionId:saved.version.id}),...(lengthIssue&&{replyTooLong:true})};
                    t.waitingAssist={title:lengthIssue?"修改回复":"宿主校验暂停",allowCustom:true,reviewDraft:!!saved,
                      ...(!quiet&&{quickActions:[{label:lengthIssue?"修改回复":"继续补证",reply:lengthIssue?"修改回复":"继续补证",tone:"primary" as const}]})};
                    delete t.waitStreak;delete t.waitYieldToNextCycle;
                    this.note(s,t,quiet?"progress":"help","系统",t.waiting);
                    if(t.scheduleTemplateId)this.syncTemplateFromChild(s,t,Date.now());
                    return true;
                  });
                  if(paused===undefined)return {value:{ok:false,code:"delivery_evidence_missing",next:"当前任务或证据已变化，请核对最新要求。"}};
                  const continuingRestart=paused==="continue-restart",stopped=paused===true||continuingRestart;
                  if(lengthIssue){
                    const target=replyTarget(lengthIssue.limit);
                    return {stop:stopped,value:{ok:false,code:"delivery_reply_too_long",replyLength:lengthIssue,missing:verdict.missing,
                      next:"仅重新提交 task_complete，含限制合计至少删减 "+(lengthIssue.count-target)+" 字，目标 "+target+" 字；保留事实、数字、限制与原始回执，不重做。"}};
                  }
                  // Route the existing, fenced gate finding. Never rerun the gate to generate a hint.
                  const issue = current.adaptiveQueryV2 && verdict.hostProof?.coverageIssues?.items[0];
                  return {stop:stopped,...(!stopped && issue && {adaptiveObservation:{kind:"proof_gap" as const,reason:issue.reason}}),
                    value:{ok:false,code:"delivery_evidence_missing",missing:verdict.missing,
                    ...(!stopped&&verdict.citationRepair&&{citationRepair:verdict.citationRepair}),
                    ...(!stopped&&verdict.citationCandidates?.length&&{citationCandidates:verdict.citationCandidates}),
                    next:continuingRestart?"宿主核验仍未通过、原稿未交付，已安排原会话一次恢复核查。先核对现场与原始回执，不重放结果不明的操作。":stopped?"宿主核查已暂停，原稿未交付。不要重放已完成的工具。":verdict.citationRepair
                      ?"本轮宿主发现的硬缺口仅为引用编号错误。citationRepair.invalid 标明具体编号（report 指正文、附件或限制）；existingPairs 仅展示本次已有严格原文配对的部分核查项编号、回执及类型；不自动推断其与错误编号的对应关系，不是其他结论的替代证据，也不判断当前状态或语义真值。先按原文纠正错误引用，保留已有事实、正文及真实 claim/ref/evidence；若已有回执足以完成，仅重新提交 task_complete，不重派专家、不重复浏览。确有未证明事项须如实说明，不能凭候选造证。"
                      :"先依据原始回执修正缺口；确实缺失时只补授权范围内的最小核查，不重复写入或派单。"+(verdict.citationCandidates?.length?" 可查核原始回执候选见 citationCandidates；先核对内容，不能当作替代证据。":"")}};
                }
              }
              const [resolvedSummary, resolvedCompletion, resolvedDeliverable] = [preResolvedSummary, preResolvedCompletion, preResolvedDeliverable];
              let stagedFiles: FileRef[] | undefined;
              if (files?.length) {
                const refs: FileRef[] = [];
                const fileScope = {
                  id: current.workSession || caller || current.id,
                  cwd: current.cwd || profileSnapshot!.cwd || process.cwd(),
                  employeeId: this.employeeId,
                  taskId: current.id,
                  ownerId: profileSnapshot!.ownerId,
                  localAgent: current.execution?.localAgent,
                } as Session;
                for (const file of files) {
                  const safeName = safeFileName(file.name);
                  const token = id("del-");
                  const path = await this.store.files.write(fileScope, join("deliverables", token, safeName), file.data);
                  writtenDeliverables.push({ dir: join(this.store.files.dir(fileScope), "deliverables", token), ownerId: profileSnapshot!.ownerId });
                  refs.push({ name: safeName, mime: file.verificationMedia ? "video/mp4" : "application/octet-stream", size: file.data.length, path, url: this.store.files.url(path), ...(file.verificationMedia&&{verificationMedia:file.verificationMedia}) });
                }
                stagedFiles = refs;
              }
              let stagedPreview: PreviewRef | undefined;
              if (collectedPreview) {
                stagedPreview = await materializePreview(this.store, {
                  employeeId: this.employeeId,
                  taskId: current.id,
                  ownerId: profileSnapshot!.ownerId || current.owner?.token || "",
                  groupId: current.group?.groupId,
                  collected: collectedPreview,
                });
                writtenPreviews.push({
                  id: stagedPreview.id,
                  dir: this.store.files.preview(this.employeeId, current.id, stagedPreview.id),
                  ownerId: profileSnapshot!.ownerId,
                });
              }
              stagedComplete = {
                expectedRevision: current.revision || 0,
                expectedPlanRevision: current.planRevision || 0,
                summaryRaw,
                evidenceRaw: evidence,
                deliverableRaw,
                summary: resolvedSummary,
                completion: resolvedCompletion,
                deliverable: resolvedDeliverable,
                deliverableFiles: stagedFiles,
                preview: stagedPreview,
              };
            }
          }
        }
      } else if (action === "progress" && a.stepOutput !== undefined) {
        assert(current, "Action requires a running task");
        const content = String(a.text || "").trim();
        assert(content, "text required");
        assert([...content].length <= 400, "task_progress.message is at most 400 chars");
        if (a.title !== undefined) cleanTaskTitleArg(a.title);
        if (a.chainTitle !== undefined) cleanChainTitleArg(a.chainTitle);
        const effectivePlan: Obj[] = a.plan ? validateAndNormalizePlan(a.plan) : (current.plan || []);
        const output = a.stepOutput;
        assert(output && typeof output === "object" && !Array.isArray(output) && Number.isSafeInteger(output.step) && output.step > 0 && output.step <= effectivePlan.length, "stepOutput.step 必须是当前计划的有效步骤序号");
        const explicitLabel = output.label !== undefined ? cleanStepOutputLabelArg(output.label) : undefined;
        assert(output.ref === undefined || (Number.isSafeInteger(output.ref) && output.ref > 0), "stepOutput.ref 必须是正文消息编号");
        assert(output.text === undefined || (typeof output.text === "string" && output.text.trim() && [...output.text].length <= 64000), "步骤产物文本需要 1–64000 字");
        assert(output.ref === undefined || output.text === undefined, "stepOutput.text 和 ref 只能选一个：已有完整产物文本就保留 text、删掉 ref；引用已写出的正文才用 ref。只报进度请省略整个 stepOutput。");
        assert((output.paths === undefined && !stepFiles.length) || (Array.isArray(output.paths) && output.paths.length === stepFiles.length && stepFiles.length > 0), "步骤产物文件未准备好");
        assert((output.preview === undefined && !preview) || (output.preview !== undefined && !!preview), "静态预览产物未准备好");
        const session = this.busy.get(current.id)?.session || (current.side === "computer" ? current.computerSession : current.workSession);
        assert(session && (session === current.workSession || session === current.computerSession), "当前任务会话不可用，未保存步骤产物");
        const source = await this.store.lastMessage(session, "assistant");
        let body = output.ref ? await this.store.message(session, output.ref) : undefined;
        if (output.ref && body?.role === "tool") {
          const ref = toolTextRef(body);
          body = ref ? await this.store.message(session, ref) : undefined;
        }
        if (output.ref) assert(authored(body), "步骤产物需要本任务会话中模型写出的非空正文；不要猜 ref。可用回执中的 textRef，或删掉 ref 并用 text 提交完整产物。只报进度请省略整个 stepOutput。");
        else assert(source?.calls?.some((call) => call.name === "task_progress" && call.arguments?.stepOutput?.step === output.step), "未指定 ref 时，步骤产物必须与本次 task_progress 在同一条回复");
        let rawText = output.text ?? body?.text ?? "";
        const supplied=output.text!==undefined||output.ref!==undefined;
        const label=explicitLabel??effectivePlan[output.step-1].content;
        assert(!output.revision||explicitLabel,"修订必须填写已有的显式产物 label");
        const cut=await retiredContext(this.store,session);
        assert(!cut?.whole&&!await this.store.object(RETIRED_TASK_HISTORY,current.id),"任务产物已不可用");
        assert(!execOpts?.sessionId||execOpts.sessionId===session,"只能交付当前任务会话");
        const scope={employeeId:this.employeeId,taskId:current.id,ownerId:profileSnapshot!.ownerId,session,attachments:current.attachments};
        const prior=explicitLabel?stageRevisionCandidate(this.employeeId,current,session,output.step,label,cut?.generation):undefined;
        const base=stageRevisionBase(this.employeeId,current,prior,cut?.generation);
        const hashes=stepFiles.map(f=>[safeFileName(f.name),partialFileDigest(f.data)]);
        const suppliedManifest=preview?createPreviewManifest(preview):undefined;
        const previewHash=preview?[preview.title,preview.entry,suppliedManifest!.map(f=>[f.path,f.digest])]:undefined;
        const request=output.revision&&revisionKey([current.revision||0,output.revision,supplied?rawText:null,hashes,previewHash]);
        const replay=prior&&request&&prior.revisionRequest===request;
        const retained:FileRef[]=[];
        const fileDigests:Record<string,string>={};
        let retainedPreview:PreviewRef|undefined,retainedManifest:PreviewManifest|undefined;
        const retainFile=async(item:Obj,f:FileRef)=>{
          const a=f.url&&this.store.files.parseUrl(f.url);
          assert(a&&a.parts[0]==="employees"&&a.parts[1]===this.employeeId&&a.parts[2]===current.id&&a.parts[3]==="deliverables"&&a.parts.length===6&&a.parts[5]===f.name,"旧附件不属于当前任务，请重新提供");
          const expected=(item.fileDigests as Record<string,string>|undefined)?.[fileRefKey(f)];
          // Old records lacking an independent content digest cannot prove
          // the bytes are still those published. Explicitly resubmit instead.
          assert(expected,"旧附件无可验证摘要，请完整重交或明确删除");
          const source=await this.store.resolveArchiveFileSource(a.path,profileSnapshot!.ownerId);
          assert(source&&source.size===f.size&&f.size<=(25<<20),"旧附件不可用或超出限制");
          if(source.kind==="local")assert(await realpath(source.path)===source.path,"旧附件归档路径已变更");
          const data=source.kind==="local"?await readFile(source.path):Buffer.from(await source.cloud.fs.readFile(source.path));
          assert(data.length===f.size&&partialFileDigest(data)===expected,"旧附件内容已变，请重新提供");
          fileDigests[fileRefKey(f)]=expected;
        };
        const retainPreview=async(item:Obj)=>{
          const existing=item.preview as PreviewRef|undefined;
          const record=existing&&await this.store.object<PreviewRecord>("preview",existing.id);
          assert(record&&record.taskId===current.id&&record.employeeId===this.employeeId&&record.ownerId===(profileSnapshot!.ownerId||current.owner?.token||"")&&
            record.groupId===current.group?.groupId&&record.url===existing!.url&&record.entry===existing!.entry&&record.fileCount===existing!.fileCount&&record.totalBytes===existing!.totalBytes,"旧预览已不可用，请重新提交");
          const manifest=await verifyArchivedPreviewManifest(this.store,record,item.previewManifest);
          return {existing:existing!,manifest};
        };
        if(replay){
          rawText=prior!.text||"";
          for(const f of prior!.files||[])await retainFile(prior!,f);
          if(prior!.preview)await retainPreview(prior!);
        }else if(prior){
          const oldFiles=(prior.files||[]) as FileRef[];
          if(output.revision)assert(new Set(oldFiles.map(f=>f.name)).size===oldFiles.length&&new Set(hashes.map(f=>f[0])).size===hashes.length,"产物附件重名，请完整重交");
          const material=materializeRevision({base:base!,body:String(prior.text||""),fileNames:oldFiles.map(f=>f.name),hasPreview:!!prior.preview,verificationFiles:oldFiles.flatMap(f=>f.verificationMedia?[{name:f.name,sourceUrl:f.verificationMedia.sourceUrl}]:[])},
            {body:supplied?rawText:undefined,revision:output.revision,fileNames:hashes.map(f=>f[0]),hasPreview:!!preview},scope);
          rawText=material.body;
          for(const f of oldFiles)if(material.keepFiles.includes(f.name)){await retainFile(prior,f);retained.push(f)}
          if(material.keepPreview){const kept=await retainPreview(prior);retainedPreview=kept.existing;retainedManifest=kept.manifest}
        }else assert(!output.revision,"修订基线不存在或不属于当前产物，请重新读取");
        stepFiles=await bindPublicationMedia(this.store,this.employeeId,current,rawText,stepFiles,replay?prior!.files||[]:retained,output.revision?.dropFiles);
        assert([...rawText].length<=64000,"步骤产物正文最多 64000 字");
        assert(retained.length+stepFiles.length<=16&&retained.reduce((n,f)=>n+f.size,0)+stepFiles.reduce((n,f)=>n+f.data.length,0)<=64*(1<<20),"修订后附件最多16个、64MiB");
        assert(rawText.trim()||stepFiles.length||preview||retained.length||retainedPreview||replay,"步骤产物需要非空文本、文件或静态预览");
        const text=await this.store.files.resolveTaskScreenshots(scope,rawText);
        if(prior)await assertRevisionImages(this.store,scope,String(prior.text||""),text);
        if(output.revision&&output.ref){const w=deliveryWindow(current);assert((!w.sinceSeq||body!.seq!>w.sinceSeq)&&(!w.since||(body!.at||0)>w.since),"修订正文 ref 必须来自当前任务帧")}
        if(output.revision)assert(source?.calls?.some(c=>c.name==="task_progress"&&c.arguments?.stepOutput?.step===output.step),"修订必须来自当前 task_progress 调用");
        const ref=output.revision?source!.seq!:output.ref?body!.seq!:source!.seq!;
        let fingerprint=replay?prior!.fingerprint:createHash("sha256").update(JSON.stringify([text,...stepFiles.map(f=>[f.name,partialFileDigest(f.data)]),...(previewHash?[previewHash]:[]),
          ...retained.map(f=>[f.name,fileRefKey(f)]),...(retainedPreview?[retainedPreview.id]:[])])).digest("hex");
        const existingOutputs:Obj[]=current.stepOutputs||[];
        const same=(item:Obj)=>item.session===session&&item.step===output.step&&item.label===label&&!!item.explicitLabel===!!explicitLabel&&
          (item.fingerprint===fingerprint||(!item.fingerprint&&!stepFiles.length&&!preview&&!item.files?.length&&!item.preview&&item.text===text));
        const unchanged=prior&&!stepFiles.length&&!preview&&text===prior.text&&JSON.stringify(retained.map(fileRefKey))===JSON.stringify((prior.files||[]).map(fileRefKey))&&retainedPreview?.id===prior.preview?.id;
        let preDuplicate=replay||unchanged?prior:explicitLabel?(prior&&same(prior)?prior:undefined):existingOutputs.find(same);
        if(preDuplicate&&!replay&&(preview||stepFiles.length)){
          try{ for(const f of preDuplicate.files||[])await retainFile(preDuplicate,f); if(preDuplicate.preview)await retainPreview(preDuplicate); }
          catch{
            // Identical uploaded bytes can repair an unavailable old archive; don't falsely dedupe.
            fingerprint=revisionKey([fingerprint,"regenerate-archive",preDuplicate.at,preDuplicate.preview?.id,suppliedManifest]);
            preDuplicate=undefined;
          }
        }
        const files:FileRef[]=[...retained];
        let previewRef:PreviewRef|undefined=preDuplicate?.preview??retainedPreview;
        if (!preDuplicate) {
          if (!current.schedule?.repeat) {
            assert(existingOutputs.length < 50, "一个任务最多保存 50 条步骤产物");
          }
          const fileScope = {
            id: session || current.workSession || current.id,
            cwd: current.cwd || profileSnapshot!.cwd || process.cwd(),
            employeeId: this.employeeId,
            taskId: current.id,
            ownerId: profileSnapshot!.ownerId,
            localAgent: current.execution?.localAgent,
          } as Session;
          for (const file of stepFiles) {
            const safeName = safeFileName(file.name);
            const token = id("step-");
            const path = await this.store.files.write(fileScope, join("deliverables", token, safeName), file.data);
            writtenDeliverables.push({ dir: join(this.store.files.dir(fileScope), "deliverables", token), ownerId: profileSnapshot!.ownerId });
            const saved={name:safeName,mime:file.verificationMedia?"video/mp4":"application/octet-stream",size:file.data.length,path,url:this.store.files.url(path),...(file.verificationMedia&&{verificationMedia:file.verificationMedia})};
            files.push(saved);fileDigests[fileRefKey(saved)]=partialFileDigest(file.data);
          }
          if (preview) {
            previewRef = await materializePreview(this.store, {
              employeeId: this.employeeId,
              taskId: current.id,
              ownerId: profileSnapshot!.ownerId || current.owner?.token || "",
              groupId: current.group?.groupId,
              collected: preview,
            });
            writtenPreviews.push({
              id: previewRef.id,
              dir: this.store.files.preview(this.employeeId, current.id, previewRef.id),
              ownerId: profileSnapshot!.ownerId,
            });
          }
        }
        stagedStepOutput = {
          expectedRevision: current.revision || 0,
          step: output.step,
          label,
          ...(explicitLabel !== undefined ? { explicitLabel: true } : {}),
          session,
          ref,
          text,
          fingerprint,generation:cut?.generation,fileDigests,
          ...(base&&{revisionBase:base}),...(request&&{revisionRequest:request}),
          ...(suppliedManifest||retainedManifest?{previewManifest:suppliedManifest||retainedManifest}:{}),
          ...(preDuplicate ? { duplicate: { ref: preDuplicate.ref, preview: preDuplicate.preview } } : {}),
          files,
          preview: previewRef,
        };
      }
      const recordUnderstanding = async (t: Task, question?: string) => {
        assert(caller && execOpts?.sessionId && execOpts.sessionId === t.workSession &&
          execOpts.alignmentRevision === (t.revision || 0) && !t.supplementPending, "任务已变更，请按最新要求更新理解");
        const session = await this.store.session(execOpts.sessionId);
        assert(session && await alignmentProfile(this.store, session, t), "需求对齐已关闭，请省略 alignment");
        return addUnderstanding(t, a.alignment, question);
      };
      const applyProgress = async (t: Task, ownerId: string, chatSession: string | undefined, syncChain?: (title: unknown) => void) => {
        const now = Date.now();
        const content = String(a.text || "").trim();
        assert(content, "text required");
        const prevPlanRows: Obj[] = Array.isArray(t.plan) ? t.plan : [];
        const prevPlan = JSON.stringify(prevPlanRows);
        const prevPlanRevision = t.planRevision;
        let wholesaleOverwriteWarn = "";
        assert([...content].length <= 400, "task_progress.message is at most 400 chars");
        if (a.queryEffort !== undefined) {
          assert(caller && execOpts?.sessionId && execOpts.sessionId === t.workSession &&
            !t.supplementPending, "任务已变更，请按最新范围核对深度");
          const session = await this.store.session(execOpts.sessionId);
          assert(session?.progressiveQueryV1 && await progressiveQueryProfile(this.store, session, t), "渐进式查询执行已关闭");
          assert(execOpts.queryFrameKey === JSON.stringify(queryFrame(session, t)), "任务已变更，请按最新范围核对深度");
          setQueryEffort(session, t, a.queryEffort);
        }
        if (a.title !== undefined) t.title = cleanTaskTitleArg(a.title);
        if (a.chainTitle !== undefined) syncChain?.(a.chainTitle);
        if (a.plan) {
          const normalizedPlan = validateAndNormalizePlan(a.plan);
          const hasAnyGate = normalizedPlan.some((step) => Boolean(step.gate));
          let nextGateProgress: Record<number, GateProgressEntry> | undefined;
          if (hasAnyGate) {
            const gateSessionRows = t.workSession
              ? (await this.store.sharedMessages(t.workSession)).rows
              : ([] as readonly Readonly<Message>[]);
            const currentLastSeq = gateSessionRows.at(-1)?.seq || 0;
            const currentCheckSeq = latestExternalCheckToolSeq(gateSessionRows, !!execOpts?.hostDeliveryGate);
            const prevGateMap: Record<number, GateProgressEntry> =
              t.gateProgress && typeof t.gateProgress === "object" ? t.gateProgress : {};
            const usedPrevSteps = new Set<number>();
            const resolvePrevGate = (idx: number, step: PlanStep): { entry?: GateProgressEntry; prevStep?: Obj } => {
              const stepNum = idx + 1;
              const samePos = prevPlanRows[idx];
              if (
                samePos &&
                samePos.gate === step.gate &&
                String(samePos.content || "").trim() === step.content.trim() &&
                !usedPrevSteps.has(stepNum)
              ) {
                usedPrevSteps.add(stepNum);
                return { entry: prevGateMap[stepNum], prevStep: samePos };
              }
              for (let j = 0; j < prevPlanRows.length; j++) {
                const pNum = j + 1;
                if (usedPrevSteps.has(pNum)) continue;
                const cand = prevPlanRows[j];
                if (cand && cand.gate === step.gate && String(cand.content || "").trim() === step.content.trim()) {
                  usedPrevSteps.add(pNum);
                  return { entry: prevGateMap[pNum], prevStep: cand };
                }
              }
              return {};
            };
            nextGateProgress = {};
            for (let idx = 0; idx < normalizedPlan.length; idx++) {
              const step = normalizedPlan[idx];
              if (!step.gate) continue;
              const stepNum = idx + 1;
              const { entry: prevEntry, prevStep } = resolvePrevGate(idx, step);
              const prevDepsSettled = Boolean(prevStep && stepDepsSettled(prevPlanRows, prevStep));
              const nowDepsSettled = stepDepsSettled(normalizedPlan, step);
              // Do not freeze armedSeq/armedRevision while prerequisites are unsettled, and re-arm on the
              // !prevDepsSettled -> nowDepsSettled transition so earlier steps' tools or unrelated user answers
              // can never bypass a future pending gate (even in the same task_progress call that settles its prereq).
              const entry: GateProgressEntry =
                !nowDepsSettled || !prevDepsSettled || !prevEntry
                  ? {
                      gate: step.gate,
                      armedRevision: t.revision || 0,
                      armedSeq: currentLastSeq,
                      armedAt: now,
                    }
                  : { ...prevEntry, gate: step.gate };
              nextGateProgress[stepNum] = entry;
              const wasAlreadyCompleted = prevStep?.status === "completed" && prevStep?.gate === step.gate;
              if (step.status === "completed" && !wasAlreadyCompleted) {
                const userSupplemented = (t.revision || 0) > entry.armedRevision;
                if (step.gate === "external_wait") {
                  if (entry.waited) {
                    const postWakeChecked = currentCheckSeq > (entry.waitWokeSeq ?? entry.armedSeq);
                    assert(
                      userSupplemented || postWakeChecked,
                      `计划第 ${stepNum} 步为 external_wait 门禁（${clip(step.content.trim(), 80)}），已通过 task_wait 挂起等待；唤醒后须先执行实质性外部检查工具确认回应/结果（或收到用户补充）才可标为 completed，若仍无回复请继续 task_wait。`,
                    );
                  } else {
                    const postArmChecked = currentCheckSeq > entry.armedSeq;
                    assert(
                      userSupplemented || postArmChecked,
                      `计划第 ${stepNum} 步为 external_wait 门禁（${clip(step.content.trim(), 80)}），尚未经过外部回应核查或 task_wait 等待，禁止直接自证标为 completed；请调用 task_wait(forStep=${stepNum}, ...) 挂起等待，或先通过实质性外部工具核查到真实回应后再标为 completed（若条件未触发请标为 cancelled 并在交付前 outlineReview 说明）。`,
                    );
                  }
                } else if (step.gate === "user_confirm") {
                  const userConfirmed = userSupplemented || Boolean(entry.confirmed);
                  assert(
                    userConfirmed,
                    `计划第 ${stepNum} 步为 user_confirm 门禁（${clip(step.content.trim(), 80)}），尚未收到用户的确认/回复或补充，禁止自行标为 completed；请先调用 task_ask_user 或 task_request_approval 等待用户确认（若条件不适用请标为 cancelled 并在交付前 outlineReview 说明）。`,
                  );
                }
              }
            }
          }
          const currentBaseline: Array<string | BaselinePlanEntry> =
            Array.isArray(t.baselinePlan) && t.baselinePlan.length
              ? t.baselinePlan
              : (t.plan?.length ? t.plan.map(toBaselinePlanEntry) : normalizedPlan.map(toBaselinePlanEntry));
          t.baselinePlan = currentBaseline;
          const { missing, expanded } = diffBaselinePlan(currentBaseline, normalizedPlan);
          if (missing.length) {
            t.outlineReviewRequired = true;
            t.outlineReferences = [...new Set(missing)].slice(-50);
            if (missing.length === currentBaseline.length) {
              const previewDropped = currentBaseline
                .slice(0, 8)
                .map((s, idx) => `${idx + 1}) ${clip(baselineEntryContent(s), 80)}`)
                .join("；");
              wholesaleOverwriteWarn = ` 注意：本次 plan 覆盖了原任务已登记的全部 ${currentBaseline.length} 条基线步骤（原基线：${previewDropped}${currentBaseline.length > 8 ? "…" : ""}）；若因上下文折叠误以为未建计划，请保留原基线步骤，否则交付前须逐项 outlineReview 核对原基线。`;
            }
          } else {
            delete t.outlineReviewRequired;
            delete t.outlineReferences;
            // Purely additive plan updates (or newly added gates/dependencies) expand the committed baseline.
            if (expanded) t.baselinePlan = normalizedPlan.map(toBaselinePlanEntry);
          }
          const run = this.busy.get(t.id);
          if (run?.outlineDraft && JSON.stringify(t.plan) !== JSON.stringify(normalizedPlan)) delete run.outlineDraft;
          t.plan = normalizedPlan;
          t.planRevision = t.revision || 0;
          if (nextGateProgress && Object.keys(nextGateProgress).length) t.gateProgress = nextGateProgress;
          else delete t.gateProgress;
        }
        t.progress ??= [];
        t.progress.push({ at: now, text: content });
        t.progress = t.progress.slice(-50);
        if ((a.plan && planMadeForwardProgress(prevPlanRows, t.plan)) || a.stepOutput !== undefined) {
          delete t.waitStreak;
          resetFaultStreak(t);
        }
        if (!t.schedule?.repeat && t.checkpoint) {
          delete t.checkpoint;
        }
        const reviewHint = a.plan && !planUnresolved(t.plan).length && (t.outlineReviewRequired || unfinishedSteps(t.plan).length)
          ? { outlineReviewRequired: true, changedSteps: outlineSteps(t) }
          : {};
        // After a failed task_complete (bad deliverableRefs), block no-progress progress loops.
        if (t.deliverableNeeded && !a.stepOutput && !planUnresolved(t.plan).length && t.plan?.length &&
          JSON.stringify(t.plan || []) === prevPlan && prevPlanRevision === t.planRevision) {
          const rows = t.workSession ? (await this.store.sharedMessages(t.workSession)).rows : [];
          const { since, sinceSeq } = deliveryWindow(t);
          const { list } = candidateList(rows, since, sinceSeq);
          const refs = (Array.isArray(t.deliverableNeeded.suggested) ? t.deliverableNeeded.suggested : [])
            .filter((n: unknown): n is number => Number.isSafeInteger(n));
          return {
            ok: false,
            error: `请用 task_complete 收口，deliverableRefs:[${refs.join(",") || "…"}]（正文消息编号，不要填工具回执序号；回执 textRef 才是正文）。禁止无新进展地重复 task_progress。可引用：${list}`,
          };
        }
        const previous = a.alignment && t.requirementHistory?.findLast(v => !v.question);
        const version = a.alignment && await recordUnderstanding(t);
        const notice = version && alignmentMessage(version, previous);
        const notifyUnderstanding = async () => {
          // The owner's explicit grant has its own original-text projection;
          // models' per-scan or batch interpretations are not new owner intent.
          if(t.silent||t.novaVerify||t.rsi)return false;
          return this.toChat(t.group ? undefined : chatSession, t.group, {
          role: "assistant", text: notice, progress: true,
          requirementNoticeVersion: requirementNoticeVersion(this.employeeId,t,version,(await retiredContext(this.store,t.workSession!))?.generation),
          taskNoticeId: taskNoticeId(this.employeeId, t, "alignment", { step: version.version, fingerprint: "understanding" }),
          tasks: [{ id: t.id, title: t.title || t.text.slice(0, 80), status: t.status }],
        }, false);
        };
        if (a.stepOutput !== undefined) {
          const staged = stagedStepOutput!;
          // Re-verify revision atomically inside the short commit tx before attaching externally staged files/preview.
          assert((t.revision || 0) === staged.expectedRevision, "Task revision changed while staging step output; retry task_progress against the latest task state.");
          assert(staged.step > 0 && staged.step <= (t.plan?.length || 0), "stepOutput.step 必须是当前计划的有效步骤序号");
          const label = staged.explicitLabel ? staged.label : t.plan[staged.step - 1].content;
          const outputs: Obj[] = t.stepOutputs ||= [];
          const cut=await retiredContext(this.store,staged.session);
          assert(!cut?.whole&&cut?.generation===staged.generation&&!await this.store.object(RETIRED_TASK_HISTORY,t.id)&&(staged.session===t.workSession||staged.session===t.computerSession),"任务会话已变更，请重新读取");
          const prior=staged.explicitLabel?stageRevisionCandidate(this.employeeId,t,staged.session,staged.step,label,staged.generation):undefined;
          const family=staged.explicitLabel?stepRevisionFamily(this.employeeId,t,staged.session,staged.step,label,staged.generation):undefined;
          if(family)assert(stageRevisionBase(this.employeeId,t,prior,staged.generation)===staged.revisionBase,"阶段产物已有新版，请重新读取基线");
          const same=(item:Obj)=>item.session===staged.session&&item.step===staged.step&&item.label===label&&!!item.explicitLabel===!!staged.explicitLabel&&
            (item.fingerprint===staged.fingerprint||(!item.fingerprint&&!stepFiles.length&&!preview&&!item.files?.length&&!item.preview&&item.text===staged.text));
          const duplicate=family?(prior&&(staged.duplicate||same(prior))?prior:undefined):outputs.find(same);
          // Only update lineage metadata on positively identified legacy records.
          if(family)for(const item of outputs)if(!item.revisionFamily&&sameStepFamily(this.employeeId,t,staged.session,staged.step,label,staged.generation,item))item.revisionFamily=family;
          let previewRef: PreviewRef | undefined = duplicate?.preview ?? staged.preview;
          const toldUnderstanding = notice ? await notifyUnderstanding() : false;
          if (!duplicate) {
            if (t.schedule?.repeat) {
              if (outputs.length >= 50) {
                const removed = outputs.length - 49;
                outputs.splice(0, removed);
                if (Array.isArray(t.artifactReviews)) {
                  t.artifactReviews = t.artifactReviews.flatMap((r: any) =>
                    r.target === DELIVERY ? [r] : Number.isInteger(r.target) && r.target >= removed ? [{ ...r, target: r.target - removed }] : [],
                  );
                  if (!t.artifactReviews.length) delete t.artifactReviews;
                }
              }
            } else {
              assert(outputs.length < 50, "一个任务最多保存 50 条步骤产物");
            }
            const outputAt = nextStepOutputAt(now, Math.max(Number(t.lastStepOutputAt || 0), Number(outputs.at(-1)?.at || 0)));
            t.lastStepOutputAt = outputAt;
            const artifact = { step: staged.step, label, ...(staged.explicitLabel ? { explicitLabel: true as const, revisionFamily: family } : {}), text: staged.text, ...(staged.files.length ? { files: staged.files } : {}), ...(previewRef ? { preview: previewRef } : {}) };
            outputs.push({ ...artifact, session: staged.session, ref: staged.ref, fingerprint: staged.fingerprint, at: outputAt,
              generation:staged.generation,runSeq:t.runSeq,cycleBoundarySeq:t.cycleBoundarySeq,
              ...(staged.revisionRequest&&{revisionRequest:staged.revisionRequest}),
              ...(Object.keys(staged.fileDigests).length&&{fileDigests:staged.fileDigests}),
              ...(staged.previewManifest&&{previewManifest:staged.previewManifest}) });
            const chatArtifact = { ...artifact, index: outputs.length - 1, at: outputAt };
            const noticeStep = { step: staged.step, fingerprint:family?revisionKey([staged.fingerprint,outputAt]):staged.fingerprint, label };
            const message = content;
            let posted = false;
            if (chatSession || t.group) {
              const quote = !t.group && t.chatSource?.session === chatSession && await this.store.message(chatSession!, t.chatSource.seq) ? await this.store.quote(chatSession!, t.chatSource.seq) : undefined;
              // The artifact and its source-chat card must commit together.
              const stepNoticeId=taskNoticeId(this.employeeId,t,"step",noticeStep);
              const rsiStep=t.rsi?.kind==="work"&&!t.group&&!t.silent&&!t.novaVerify;
              if(rsiStep)await this.assertRsiDispatch(t.id,staged.session,ownerId,t.rsi!.planId);
              posted = await this.toChat(chatSession, t.group, { role: "assistant", text: message, quote, progress: true, stepOutput: chatArtifact, taskNoticeId: stepNoticeId, tasks: [{ id: t.id, title: t.title || t.text.slice(0, 80), status: t.status }] }, false,
                rsiStep?async(row,recipient)=>{
                  // toChat may have handled a shared notification without
                  // appending an owner's message. Only this genuine append,
                  // for the exact artifact and current grant, counts as a
                  // publication. Never count a queued/dead-letter notification.
                  const profile=await this.profile(),artifact=row.stepOutput&&typeof row.stepOutput==="object"?row.stepOutput:undefined;
                  if(row.role!=="assistant"||row.topicTaskId!==t.id||row.taskNoticeId!==stepNoticeId||artifact?.index!==chatArtifact.index||
                     artifact?.at!==outputAt||artifact?.text!==staged.text||recipient!==profile.chatSession||!t.rsi)return;
                  // A stop synchronously fences in-flight work even while
                  // its notice is inside the writer. Throwing here rolls that
                  // uncommitted owner notice back, rather than exposing a
                  // result from a revoked execution.
                  await this.assertRsiDispatch(t.id,staged.session,ownerId,t.rsi.planId);
                  const plan=await this.findTask(t.rsi.planId);if(!plan)return;
                  await indexMatterStep(this.store,this.employeeId,ownerId,t,outputs.at(-1)!,{
                    plan,instruction:profile.instruction,recipient,ownerSession:profile.chatSession!,
                    stillCurrent:()=>!this.isStoppingTask(t.id)&&!this.isStoppingTask(plan.id),
                  });
                }:undefined);
            }
            if (!posted) {
              const taskId = t.id, taskTitle = t.title || t.text.slice(0, 80), taskStatus = t.status;
              const groupInfo = t.group ? { id: t.group.groupId, name: t.group.name } : undefined;
              this.store.afterCommit(() => this.runtime.taskEvent?.(this.employeeId, {
                group: groupInfo,
                message,
                taskId,
                taskTitle,
                taskStatus,
                stepOutput: chatArtifact,
                at: outputAt,
              }));
            }
            if(!t.rsi)await indexMatterStep(this.store,this.employeeId,ownerId,t,outputs.at(-1)!);
            stagedCommitted = true;
          }
          const previewHint = previewRef
            ? " previewUrl 为绑定用户登录态的平台鉴权沙盒预览地址，供已登录用户打开（勿用无登录态浏览器猜测域名访问）；若这是最终交付网页，请在 task_complete.preview 再次提交以挂为主交付产物。"
            : "";
          return { ok: true, ...(version && { requirementVersion: version.version, toldUser:toldUnderstanding }), stepOutput: { step: staged.step, ref: duplicate?.ref ?? staged.ref, duplicate: !!duplicate, ...(family&&{base:stageRevisionBase(this.employeeId,t,duplicate||outputs.at(-1),staged.generation)}), ...(previewRef ? { previewUrl: previewRef.url } : {}) }, ...reviewHint,
            next: (duplicate ? "相同产物已交付，本次未重复发送；继续剩余步骤，最终单独调用 task_complete。" : "Step output saved; continue the remaining work, then complete the task separately.") + previewHint + wholesaleOverwriteWarn };
        }
        const settled = !!t.plan?.length && !planUnresolved(t.plan).length;
        let stepOutputHint = "";
        if (a.plan && !settled) {
          const publishedSteps = new Set((t.stepOutputs || []).map((item: Obj) => item?.step));
          const newlyCompletedArtifact: number[] = [];
          let latestNewlyCompleted = -1;
          for (let i = 0; i < t.plan.length; i++) {
            const step = t.plan[i];
            if (step?.status !== "completed") continue;
            const prev = prevPlanRows[i];
            if (prev && prev.status === "completed" && prev.content === step.content) continue;
            latestNewlyCompleted = i;
            if (!publishedSteps.has(i + 1) && STEP_ARTIFACT_HINT.test(step.content)) newlyCompletedArtifact.push(i + 1);
          }
          const skippedArtifact: number[] = [];
          if (latestNewlyCompleted > 0) {
            for (let i = 0; i < latestNewlyCompleted; i++) {
              const step = t.plan[i];
              if (!step || (step.status !== "pending" && step.status !== "in_progress")) continue;
              if (!publishedSteps.has(i + 1) && STEP_ARTIFACT_HINT.test(step.content)) skippedArtifact.push(i + 1);
            }
          }
          if (newlyCompletedArtifact.length) {
            stepOutputHint = ` 提醒：第 ${newlyCompletedArtifact.join("、")} 步已标为 completed 但尚未提交 stepOutput；若工作原则或任务要求该步骤产出独立报告/测试用例/文档，请立即补调 task_progress(stepOutput={ step, text }) 输出（含站内截图的 Markdown 报告用 text，勿只写本地 .md 文件拖到最终交付）。`;
          } else if (skippedArtifact.length) {
            stepOutputHint = ` 提醒：更早的第 ${skippedArtifact.join("、")} 步尚未通过 stepOutput 输出阶段产物，而后续步骤已标为 completed；请尽快完成并用 task_progress(stepOutput={ step, text }) 输出，勿拖到最终交付。`;
          }
        }
        const nextHint = (settled
          ? (reviewHint.outlineReviewRequired
            ? "所有计划步骤已结束。请直接单独调用 task_complete 交付，并用 outlineReview（可用 changedStep 序号）核对 changedSteps，不要再重复调用 task_progress。"
            : "所有计划步骤已结束。请直接单独调用 task_complete 交付，不要再重复调用 task_progress。")
          : `Continue the current step${stepOutputHint}`) + wholesaleOverwriteWarn;
        // Only meaningful interpretation changes notify the task creator.
        if (version) return { ok: true, toldUser: notice ? await notifyUnderstanding() : false, requirementVersion: version.version, ...reviewHint,
          next: (version.preview ? "先交可判断方向的初稿，用 task_progress.stepOutput 发出，标明未验证部分，随后继续。 " : "") + nextHint };
        // A repeated alignment returns no version. Don't echo it as ordinary progress.
        if (!a.alignment && content && !t.silent && !t.novaVerify?.groupId) {
          const shared = await getShare(this.store, { id: this.employeeId, ownerId });
          // An archived personal room has a source but no other members.
          if (shared && (t.group ? shared.sources.includes(t.group.groupId)
            : shared.sources.length > 0 || shared.members.some(m => m.access !== "revoked"))) {
            // Keep one live progress message per task revision, independent of the
            // final receipt. Refreshes update it in place instead of flooding the DM.
            const taskNoticeId = partialDigest([this.employeeId, t.id, t.revision, "progress"]);
            const message: Message = {
              role: "assistant", text: content, progress: true, taskNoticeId,
              tasks: [{ id: t.id, title: t.title || t.text.slice(0, 80), status: t.status }],
            };
            const toldUser = await this.upsertNoticeToChat(chatSession, t, taskNoticeId,
              previous => previous?.text === content ? null : message, false, { message, broadcast: false });
            return { ok: true, toldUser, ...reviewHint, next: nextHint };
          }
        }
        return { ok: true, toldUser: false, ...reviewHint, next: nextHint,
          ...(a.tellUser === true ? { tellUserSkipped: "进度已更新到任务。可独立使用的阶段成果用 stepOutput，问题或审批走相应请求。" } : {}) };
      };
      // C3.1: single-task progress without chainTitle uses targeted updateTask (no full-history load or drain()).
      const value = action === "progress" && a.chainTitle === undefined && !a.association
        ? await this.updateTask(
            caller,
            async (t) => {
              this.authorizeLoadedTask(t, caller, a);
              return await applyProgress(t, profileSnapshot!.ownerId, profileSnapshot!.chatSession);
            },
            { schedule: false, notify: true },
          )
        : await this.update(async (s) => {
          const t = caller ? this.authorize(s, caller, a) : undefined,
            now = Date.now(),
            content = String(a.text || "").trim(),
            get = () => this.task(s, a.id);
          switch (action) {
            case "list": {
              const scopeGroupId = (t ? t.group?.groupId : (execOpts?.group?.groupId || execOpts?.groupId)) || "";
              // Overview for the model: task summaries only; one task's full record on request.
              if (a.id) {
                const found = get();
                if (scopeGroupId) {
                  assert(found.group?.groupId === scopeGroupId, "该任务不属于当前群聊，不能在群聊中查看");
                }
                const taskView = found.deliverable && found.completion && typeof found.result === "string"
                  ? (() => { const { result: _dup, ...rest } = found; return rest; })()
                  : found;
                const recentChildRuns = isScheduleTemplate(found)
                  ? s.tasks
                      .filter(
                        (c) =>
                          c.scheduleTemplateId === found.id &&
                          (!scopeGroupId || c.group?.groupId === scopeGroupId) &&
                          (a.includeSilent === true || !(c.silent && c.status === "done")),
                      )
                      .slice(-10)
                      .map(taskSummary)
                  : undefined;
                return {
                  now: beijingDateTime(now),
                  task: taskView,
                  ...(recentChildRuns ? { recentChildRuns } : {}),
                  ...(found.rsi?.kind==="plan"
                    ? {tip:"这是持续委托，recentChildRuns 只含巡查。请根据 rsiActivity.work 的实际工作项汇报，进一步查验用工作项 ID。"}
                    : isScheduleTemplate(found)
                    ? { tip: `这是周期定时模板；调用 employee_task_inspect(taskId="${found.id}") 可查看模板总览、共享简报与最近交付结果，查看某次具体执行可传对应子任务 ID。` }
                    : found.workSession
                      ? { tip: `如需只读查看该任务的完整交付正文、步骤产物、共享账本、阶段结论或执行过程以直接回答追问，优先调用 employee_task_inspect(taskId="${found.id}")。` }
                      : {}),
                };
              }
              const scope = a.status === "active" ? (t: Task) => !ended(t.status) : a.status === "ended" ? (t: Task) => ended(t.status) : () => true;
              const templateFilter = typeof a.templateId === "string" && a.templateId.trim() ? a.templateId.trim() : "";
              const includeSilent = a.includeSilent === true;
              const matched = s.tasks.filter((item) => {
                if (scopeGroupId && item.group?.groupId !== scopeGroupId) return false;
                if (!scope(item)) return false;
                if (a.key && item.key !== a.key && !(t?.rsi && item.rsi?.planId === t.rsi.planId && item.rsi.item === a.key)) return false;
                if (templateFilter) {
                  if (item.scheduleTemplateId !== templateFilter) return false;
                  if (!includeSilent && item.silent && item.status === "done") return false;
                  return true;
                }
                // Default overview hides ended recurring child runs so hourly runs never starve the 50-item task list.
                if (!includeSilent && item.scheduleTemplateId && ended(item.status)) return false;
                return true;
              });
              const memoryQuery = String(a.query || a.text || "").trim();
              const memoryPool = scopeGroupId ? [] : s.memories as MemoryRecord[];
              const scopedTaskIds = scopeGroupId
                ? new Set(s.tasks.filter((item) => item.group?.groupId === scopeGroupId).map((item) => item.id))
                : undefined;
              return {
                employeeId: this.employeeId,
                name: s.name,
                now: beijingDateTime(now),
                timeZone: "Asia/Shanghai",
                instruction: principlesText(s.instruction),
                taskCount: matched.length,
                tasks: matched.slice(-TASK_LIST_LIMIT).map(taskSummary),
                recentRuns: s.runs
                  .filter((r) => (!caller || r.taskId === caller) && (!scopedTaskIds || scopedTaskIds.has(r.taskId)))
                  .slice(-10),
                // A status check must not insert a second, unfiltered memory library into the conversation.
                memories: byUser ? searchMemories(memoryPool, memoryQuery, { status: "all", limit: 30 })
                  : memoryQuery ? searchMemories(memoryPool, memoryQuery, { status: "active", limit: 4, scope: t && (t.cwd || s.cwd || "global") }).map(m =>
                    ({ id: m.id, claim: m.claim, scene: m.scene, scope: m.scope, recall: memoryRecallMode(m, now) })) : [],
                pendingMemories: byUser ? searchMemories(memoryPool, "", { status: "pending", limit: 30 }) : [],
                memoryCount: memoryPool.filter(m => m.status === "active").length,
                memoryPendingCount: memoryPool.filter(m => m.status === "draft" || m.status === "conflict").length,
                memoryAutoCleanedCount: memoryPool.filter(m => m.status === "archived" && m.audit?.autoCleaned).length,
                scenes: ["lightweight", "coding", "computer"],
              };
            }
            case "add": {
              assert(content, "text is required");
              const rsi = t?.rsi?.kind === "scan" ? t.rsi : undefined;
              const item = rsi ? String(a.key || "").trim() : undefined;
              if (rsi) {
                assert(s.rsiEnabled && t && !rsiPaused(s.tasks.find(plan => plan.id === rsi.planId)) && currentRsiPlan(s.tasks.find(plan => plan.id === rsi.planId), t, s.ownerId, s.instruction), "RSI 已暂停");
                assert(!a.parentTaskId && item && [...item].length <= 200, "持续工作须使用独立的业务去重键");
                a = { ...a, key: "rsi:" + rsi.planId + ":" + createHash("sha256").update(item).digest("hex") };
              }
              const p = profile(a.profile);
              assert(a.workKind == null || a.workKind === "general" || a.workKind === "coding", "Invalid workKind");
              assert(["lightweight", "coding"].includes(p), "Invalid profile");
              assert(a.kind !== "duty", "职责配置已移除；行为约束用工作原则。用户说清的时刻或周期记在同一条任务上");
              assert(a.kind === "todo", "kind is todo");
              assert(
                !a.key || (typeof a.key === "string" && [...a.key].length <= 200),
                "key exceeds 200",
              );
              const targetGroup: TaskGroup | undefined = t
                ? (t.group ? clone(t.group) : undefined)
                : (execOpts?.group ? clone(execOpts.group) : undefined);
              let source: Task | undefined;
              let relation: TaskEdgeKind | undefined;
              const callerIsRecurring = Boolean(t && (t.scheduleTemplateId || t.schedule?.repeat));
              if (a.parentTaskId !== undefined && a.parentTaskId !== "") {
                assert(typeof a.parentTaskId === "string", "parentTaskId must be a string");
                source = this.task(s, a.parentTaskId);
                if (targetGroup) {
                  assert(source.group?.groupId === targetGroup.groupId, "前置任务不属于本群，不能跨群建链");
                }
                assert(!source.dutyId && !source.fromDuty, "职责任务不能作为任务链父节点");
                assert(!isScheduleTemplate(source), "周期定时模板不能作为普通任务链父节点；如需长期补充请向模板调用 resume，修改规则请在「日程表」编辑");
                if (callerIsRecurring) {
                  assert(
                    !source.scheduleTemplateId && !source.spawnedFromScheduleTemplateId,
                    "周期定时任务派发独立任务时不能以定时子任务或定时派生任务作为父节点建链",
                  );
                }
                assert(!source.novaTaken, SEALED_MESSAGE);
                const effectiveStatus = source.status === "sealed" ? (source.sealedFrom || "sealed") : source.status;
                const sealedAbandoned = source.status === "sealed" && ["cancelled", "stopped", "failed"].includes(effectiveStatus);
                const nonSealedAncestor = source.status === "sealed" ? this.nearestNonSealedAncestor(s, source) : undefined;
                if (source.status === "sealed") {
                  // A sealed node itself can never be revived, but a cancelled/failed/stopped sealed node
                  // (or a sealed branch inside a chain) must not block opening a new retry branch in the same chain.
                  const requestedRel = a.relation as TaskEdgeKind | undefined;
                  if (sealedAbandoned || ((requestedRel === "retry" || !requestedRel) && (!!nonSealedAncestor || !!source.chainId))) {
                    relation = "retry";
                  } else if (nonSealedAncestor && requestedRel && ["follow_up", "fork", "subtask"].includes(requestedRel)) {
                    source = nonSealedAncestor;
                    if (targetGroup) {
                      assert(source.group?.groupId === targetGroup.groupId, "前置任务不属于本群，不能跨群建链");
                    }
                    relation = requestedRel;
                  } else {
                    assert(false, SEALED_MESSAGE);
                  }
                } else {
                  relation = a.relation || (source.status === "done" ? "follow_up" : ["cancelled", "stopped", "failed"].includes(source.status) ? "retry" : "fork");
                }
                assert(["follow_up", "retry", "fork", "subtask"].includes(relation!), "Invalid relation");
              }
              const dm = execOpts?.dmSource;
              let boundQuote:QuoteBinding|undefined,boundNamed:NamedBinding|undefined;
              if(execOpts?.dmRoute){
                const {m,i,src,call}=await checkRoute(this.store,execOpts.dmRoute);
                boundQuote=i.quote;boundNamed=i.named;
                const target=boundQuote||boundNamed;
                const targetOk=target?source?.id===target.target&&a.parentTaskId===target.target&&relation==="follow_up"&&
                  execOpts.matterContext?.attachTaskId===target.target&&source.matterId===target.matter&&content===(boundQuote?quoteTaskInstructions(boundQuote,src.text):mixedInstructions(i,src.text,boundNamed)):
                  !a.parentTaskId&&content===(i.intent==="create-mixed-new"?mixedInstructions(i,src.text):call.arguments.instructions.trim());
                assert(!t && !targetGroup && targetOk && !a.key && !execOpts.group && !a.nextAt && !a.nextCheckInMinutes && a.kind==="todo" &&
                  dm?.split && !dm.correction && dm.itemKey===src.text.slice(i.start,i.end) &&
                  m.sid===dm.session && m.source===dm.seq && m.actor===execOpts.actorId && m.owner===s.ownerId &&
                  m.employee===this.employeeId && !s.sleeping && !s.rsiEnabled && s.chatSession===dm.session,
                  "本项仅能按原私聊请求派给当前事项。");
                if(i.result)return {id:i.result.task,exists:true,matterId:i.result.matter};
              }
              // Check and insert under the same employee update. A routed single
              // request (including corrections) still has exactly one receipt.
              // Split keys never become business keys shared with earlier turns.
              const dmDispatch = dm && dmDispatchReceipt(content, dm.split, dm.itemKey);
              if (dm && dmDispatch) {
                const prior = s.tasks.filter(item => !item.group && taskCreator(item, s.ownerId) === execOpts.actorId &&
                  item.chatSource?.session === dm.session && dmSourceSeq(item) === dm.seq);
                const itemMatch=prior.find(item => dmDispatch.itemKey && item.dmDispatch?.itemKey === dmDispatch.itemKey);
                const existing = itemMatch ?? (!execOpts.dmRoute && (prior.find(item => item.dmDispatch?.body === dmDispatch.body)
                  ?? (execOpts.routing && prior.find(item => item.routing && !item.dmDispatch?.split))));
                if(existing && execOpts.dmRoute) {
                  assert(existing.dmDispatch?.body===dmDispatch.body && !existing.group && existing.matterId &&
                    ((boundQuote||boundNamed)?existing.parentId===(boundQuote||boundNamed)!.target&&existing.matterId===(boundQuote||boundNamed)!.matter:!existing.parentId),
                    "原消息中的这项已派出，但执行依据并不相同；未重复执行。");
                  await commitRoute(this.store,execOpts.dmRoute,existing.id,existing.matterId);
                }
                if (existing) return {id:existing.id, exists:true, status:existing.status, next:"本项已创建任务，未重复执行。"};
                assert(!(execOpts.routing && !dm.split && prior.some(item => item.dmDispatch?.split)),
                  "这条消息已有独立任务。请按原 requestItem 核对本项，不要重复派单。");
              }
              const targetGroupId = targetGroup?.groupId || "";
              const sameKey = a.key
                ? s.tasks.filter((item) => item.key === a.key && (item.group?.groupId || "") === targetGroupId &&
                  // A model can choose the same key for two independent private requests.
                  (!dm || taskCreator(item, s.ownerId) === execOpts?.actorId) &&
                  (!targetGroup || !!t || (item.group?.requester.kind === targetGroup.requester.kind && item.group.requester.id === targetGroup.requester.id)))
                : [];
              const activeOld = sameKey.find((item) => !ended(item.status));
              if (activeOld) {
                return {
                  id: activeOld.id,
                  exists: true,
                  status: activeOld.status,
                  ...(activeOld.chainId ? { chainId: activeOld.chainId } : {}),
                  next: "这是进行中的已有任务，未重复创建；请核对原目标和用户意图，并用 employee_task_manage 调整，不要重复派单。",
                };
              }
              const lastOld = sameKey.at(-1);
              if (lastOld && !source) {
                return {
                  id: lastOld.id,
                  exists: true,
                  status: lastOld.status,
                  ...(lastOld.chainId ? { chainId: lastOld.chainId } : {}),
                  next: ["done", "cancelled", "sealed"].includes(lastOld.status) || (lastOld.status === "stopped" && !isScheduleTemplate(lastOld))
                    ? "这是已结束任务（已完成/已停止/已取消/已封存，不可重启）；如需基于它接续或开分支重做，请传 parentTaskId，如需全新独立任务请换新 dedupeKey 或用 /new。"
                    : "这是已暂停的定时模板或失败的已有任务，本次创建没有自动续做；请核对原目标和用户意图，按状态用 employee_task_manage 的 resume 继续，或传 parentTaskId 开分支重做。",
                };
              }
              assert(
                s.tasks.filter((t) => !ended(t.status)).length < 100,
                "Active task capacity reached",
              );
              const project=rsi && projectFor(s.tasks.find(plan=>plan.id===rsi.planId),content,a.workKind==="coding" || p==="coding");
              if(rsi && t){
                // Recheck under the writer lock. A scan can span a restart or
                // race a user resuming older work after the initial decision.
                const work=s.tasks.filter(x=>x.rsi?.kind==="work"&&x.rsi.planId===rsi.planId);
                const batch=work.filter(x=>x.origin===t.id);
                const duplicate=batch.find(x=>x.text.trim()===content.trim() && x.rsi?.project===project);
                if(duplicate)return {id:duplicate.id,exists:true,status:duplicate.status,next:"本轮已有相同工作，沿用原工作项。"};
                if(work.some(x=>x.origin!==t.id&&!ended(x.status)))
                  return {ok:false,code:"rsi_batch_pending",next:"前一批还在处理，本次未派单。请记录等待条件后结束巡查。"};
                if(project && batch.some(x=>x.rsi?.project===project && !a.objective?.dependsOn?.includes(x.id)))
                  return {ok:false,code:"rsi_project_pending",next:"本轮该仓库已有工作项，准备、同步与验收由它一并完成。独立改进留到下一轮。"};
                assert(batch.length<5,"本轮已派五项，待本轮完成后再评估");
              }
              if (rsi) assert(!rsiFull(s.tasks), "RSI 队列已满，请结束本轮，待已有事项完成后系统会自动续做");
              const requestedNextAt = requestedTime(a, now);
              const routing = execOpts?.routing || (dm && !source && !targetGroup && !t && !requestedNextAt ? {} : undefined);
              if (callerIsRecurring) {
                const spawnedByCaller = s.tasks.filter((x) => x.origin === t!.id).length;
                assert(
                  spawnedByCaller < RECURRING_CHILD_MAX_SPAWNS,
                  `单次周期执行最多派发 ${RECURRING_CHILD_MAX_SPAWNS} 条独立任务，已达上限`,
                );
              } else if (t && requestedNextAt > 0) {
                assert(
                  (t.delayedChainDepth || 0) < 1,
                  "由任务创建的延时任务不能继续链式创建延时任务，避免隐式循环；如需周期执行请由用户在「日程表」配置",
                );
              }
              const chainMeta = source ? this.attachToChain(s, source, relation!, a.branchLabel, a.chainTitle) : undefined;
              const base = chainMeta?.parentId ? s.tasks.find((item) => item.id === chainMeta.parentId) : undefined;
              const anchor = base || source;
              let bound: { execution: Execution; cwd?: string; note?: string } | undefined = t ? undefined : boundExecution;
              let switchedNote = "";
              if (!bound && !t) {
                if (anchor) {
                  if (anchor.execution?.localAgent && anchor.execution.clientId) {
                    const online = this.runtime.client?.(s.ownerId, anchor.execution.clientId);
                    if (online && online.clientId === anchor.execution.clientId) {
                      bound = { execution: { ...anchor.execution, ownerId: s.ownerId }, cwd: anchor.cwd || online.cwd };
                    } else {
                      bound = this.bindExecution(s);
                      switchedNote = "前置任务原执行客户端当前离线，本次已改按当前默认执行位置运行；先核对文件与环境，不跨端假定旧路径存在。";
                    }
                  } else {
                    bound = { execution: { ...(anchor.execution || this.bindExecution(s).execution), ownerId: s.ownerId }, cwd: anchor.cwd || s.cwd };
                  }
                } else {
                  bound = this.bindExecution(s);
                }
              }
              const taskId = id("t");
              const execution = t ? { ...(t.execution || {}) } : bound!.execution;
              const workspace = this.resolveTaskWorkspace(s, {
                taskId: project && rsi ? projectWorkspace(rsi.planId,project) : taskId,
                execution,
                source,
                base,
                boundCwd: bound?.cwd,
                explicitCwd: rsi ? undefined : a.cwd,
                callerTask: rsi ? undefined : t,
              });
              const task: Task = {
                id: taskId,
                ...(rsi && a.sharedStep && { rsiBatch: previewRsiStep(a.sharedStep, now) }),
                ...(rsi && { rsi: { kind: "work" as const, source: rsi.source, planId:rsi.planId,item,project,objective:objectiveFor(t!,s.tasks,a.objective) },proactive:true }),
                creatorId: t ? taskCreator(t, s.ownerId) : execOpts?.actorId || s.ownerId,
                tag: t ? t.tag : execOpts?.taskTag ?? (targetGroup ? undefined : await configuredBotTag(this.store, s)),
                ...(a.title !== undefined ? { title: cleanTaskTitleArg(a.title) } : {}),
                ...(!chainMeta && a.chainTitle !== undefined ? { chainTitle: cleanChainTitleArg(a.chainTitle) } : {}),
                text: content,
                status: "queued",
                createdAt: now,
                profile: p,
                ...(a.workKind && { workKind: a.workKind }),
                ...(!t && !source && !requestedNextAt && !targetGroup && !rsi && { adaptiveQueryV2: true, ...(execOpts?.querySource && { querySource: execOpts.querySource }) }),
                // 执行位置决定目录基准：客户端优先且有在线客户端时，任务必须落在客户端目录，
                // 不能沿用调用方会话（可能是云端）的 cwd，否则会在客户端读云端路径。
                cwd: workspace.cwd,
                ...(workspace.workspaceId ? { workspaceId: workspace.workspaceId } : {}),
                owner: t?.owner || owner,
                employeeId: this.employeeId,
                execution,
                deviceOnly: t?.deviceOnly || boundExecution?.deviceOnly,
                ...(targetGroup ? { group: targetGroup } : {}),
                key: a.key || "",
                origin: source?.id || t?.id || "",
                ...(execOpts?.artifactSourceIds?.length ? { artifactSourceIds: execOpts.artifactSourceIds.slice(0, 6) } : {}),
                chatSource: dm ? {session:dm.session, seq:dm.seq} : t?.chatSource,
                ...(dm && {chatSourceSeqs:dm.correction ? [dm.seq, dm.correction] : [dm.seq]}),
                ...(dmDispatch && {dmDispatch}),
                ...(boundQuote && {dmQuotedTarget:boundQuote}),
                ...(boundNamed && {dmNamedTarget:boundNamed}),
                ...(routing && {routing}),
                nextCheckAt: requestedNextAt,
                ...(callerIsRecurring
                  ? {
                      spawnedFromScheduleTemplateId: t!.scheduleTemplateId || t!.id,
                      spawnDepth: (t!.spawnDepth || 0) + 1,
                    }
                  : {}),
                ...(t && requestedNextAt > 0 ? { delayedChainDepth: (t.delayedChainDepth || 0) + 1 } : {}),
                plan: [],
                progress: [],
                ...(chainMeta || {}),
              };
              const note = [bound?.note, switchedNote].filter(Boolean).join("\n");
              if (note) task.checkpoint = note;
              if(byUser&&!caller&&execOpts?.actorId&&s.ownerId&&!owner.token)
                await captureTaskRequirementInput(this.store,task,{employeeId:this.employeeId,ownerId:s.ownerId,actorId:execOpts.actorId,text:content,kind:"direct"});
              const matterContext=execOpts?.matterContext;
              const matterTarget=matterContext?.attachTaskId&&matterContext.attachTaskId===a.parentTaskId
                ? s.tasks.find(item=>item.id===matterContext.attachTaskId):undefined;
              await matterForNewTask(this.store,this.employeeId,s.ownerId,task,matterContext,matterTarget);
              if(execOpts?.dmRoute)await commitRoute(this.store,execOpts.dmRoute,task.id,task.matterId);
              if(rsi&&t){const plan=s.tasks.find(p=>p.id===rsi.planId);if(plan)await bindRsiMatterWork(this.store,this.employeeId,s.ownerId,task,plan,t,s.instruction);}
              s.tasks.push(task);
              return {
                id: task.id,
                ...(task.matterId&&{matterId:task.matterId}),
                ...(chainMeta ? Object.fromEntries(Object.entries({
                  chainId: chainMeta.chainId,
                  chainSeq: chainMeta.chainSeq,
                  parentId: chainMeta.parentId,
                  edgeKind: chainMeta.edgeKind,
                  retryOf: chainMeta.retryOf,
                  chainTitle: chainMeta.chainTitle,
                }).filter(([, v]) => v !== undefined)) : task.chainTitle ? { chainTitle: task.chainTitle } : {}),
              };
            }
            case "update": {
              const task = get();
              const onlyChainTitle =
                a.chainTitle !== undefined &&
                !("text" in a) &&
                !("profile" in a) &&
                a.title === undefined &&
                a.nextAt === undefined &&
                a.nextCheckInMinutes === undefined;
              if (!onlyChainTitle) assert(!ended(task.status), "Task has ended");
              const isRecurringTemplateTarget = isScheduleTemplate(task);
              const isRecurringChildTarget = Boolean(task.scheduleTemplateId);
              if (a.nextAt !== undefined || a.nextCheckInMinutes !== undefined) {
                assert(
                  !isRecurringTemplateTarget,
                  "周期定时模板的触发周期由系统日程配置驱动，不能用 reschedule 改期；请在「日程表」编辑定时规则，或使用立即执行",
                );
                assert(
                  !isRecurringChildTarget,
                  "周期定时子任务的执行周期由所属模板统一调度，不能改期；本轮等待已提交的外部异步作业请使用 task_wait",
                );
                assert(
                  !(caller && task.spawnedFromScheduleTemplateId),
                  "由周期定时任务派生的任务不能自我改期（避免变相轮询）",
                );
              }
              if ("text" in a || "profile" in a) {
                assert(
                  !isRecurringTemplateTarget,
                  "周期定时模板不能通过 update 改写指令或场景；请向模板补充长期说明（resume），或在「日程表」编辑模板规则",
                );
                assert(
                  !isRecurringChildTarget,
                  "周期定时子任务为单次执行快照，不可改写指令或场景",
                );
                assert(
                  !task.workSession &&
                    !task.computerSession &&
                    !this.busy.has(task.id),
                  "Started tasks cannot be rewritten",
                );
                assert(!task.dutyId, "Duty task follows the duty template");
                const beforeTextSnap = task.schedule && !task.schedule.repeat ? scheduleAuditSnapshot(task) : undefined;
                if ("text" in a) {
                  assert(content, "text required");
                  task.text = content;
                  // A direct edit supersedes the original dispatch source.
                  if (task.progressiveQueryV1 || task.adaptiveQueryV2) delete task.querySource;
                }
                if ("profile" in a) {
                  const value = profile(a.profile);
                  assert(
                    ["lightweight", "coding"].includes(value),
                    "Tasks start in lightweight/coding; browser work uses browser_agent",
                  );
                  task.profile = value;
                }
                if (beforeTextSnap && "text" in a) {
                  appendScheduleAudit(task, {
                    at: now,
                    source: auditSource,
                    action: "update_rule",
                    actorId: execOpts?.actorId || owner.token || undefined,
                    actorName: execOpts?.actorName || owner.name || undefined,
                    sessionId: execOpts?.sessionId,
                    before: beforeTextSnap,
                    after: scheduleAuditSnapshot(task),
                    note: "更新一次性定时内容",
                  });
                }
              }
              if (a.title !== undefined) task.title = cleanTaskTitleArg(a.title);
              if (a.chainTitle !== undefined) this.syncChainTitle(s, task, a.chainTitle);
              const at = requestedTime(a, now);
              if (at) {
                assert(
                  !task.dutyId || caller,
                  "Duty-triggered tasks use task_wait rather than direct rescheduling",
                );
                const beforeSnap = task.schedule && !task.scheduleTemplateId ? scheduleAuditSnapshot(task) : undefined;
                task.nextCheckAt = at;
                if (task.schedule && !task.scheduleTemplateId) {
                  task.schedule.dueAt = at;
                }
                delete task.waitStreak;
                delete task.waitYieldToNextCycle;
                if (caller) {
                  task.status = "deferred";
                  task.deferKind = "reschedule";
                  stop = true;
                }
                if (beforeSnap) {
                  appendScheduleAudit(task, {
                    at: now,
                    source: auditSource,
                    action: "reschedule",
                    actorId: execOpts?.actorId || owner.token || undefined,
                    actorName: execOpts?.actorName || owner.name || undefined,
                    sessionId: execOpts?.sessionId,
                    before: beforeSnap,
                    after: scheduleAuditSnapshot(task),
                    note: `改期至 ${beijingDateTime(at)}`,
                  });
                }
                if (task.scheduleTemplateId) this.syncTemplateFromChild(s, task, now);
              }
              return { ok: true };
            }
            case "done": {
              const task = get();
              assert(
                !isScheduleTemplate(task),
                "周期定时模板不能直接取消，请使用 stop 暂停后续定时，或在「日程表」中删除模板",
              );
              assert(!this.busy.has(task.id), "Stop running task first");
              const beforeCancelSnap = task.schedule && !task.scheduleTemplateId ? scheduleAuditSnapshot(task) : undefined;
              this.clearBackgroundWait(task);
              clearActionApprovalState(task);
              task.status = "cancelled";
              task.finishedAt = now;
              delete task.waitYieldToNextCycle;
              if (beforeCancelSnap) {
                appendScheduleAudit(task, {
                  at: now,
                  source: auditSource,
                  action: "pause",
                  actorId: execOpts?.actorId || owner.token || undefined,
                  actorName: execOpts?.actorName || owner.name || undefined,
                  sessionId: execOpts?.sessionId,
                  before: beforeCancelSnap,
                  after: scheduleAuditSnapshot(task),
                  note: "取消一次性定时任务",
                });
              }
              if (task.scheduleTemplateId) this.syncTemplateFromChild(s, task, now);
              const sessions = [...new Set([task.workSession, task.computerSession].filter((v): v is string => typeof v === "string" && !!v))];
              this.store.afterCommit(() => {
                this.releaseWorkspace(task.id, false, undefined, true);
                if (sessions.length) void this.runtime.cleanupTaskBackground?.(sessions);
              });
              return { ok: true };
            }
            case "complete": {
              assert(t && t.side !== "computer", "Complete requires the main task session");
              const run = this.busy.get(t.id);
              if (t.supplementPending) {
                if (run) delete run.outlineDraft;
                t.supplementPending = false;
                return { ok: false, supplement: t.answer, next: "Apply the user's latest supplement, update and verify the plan before completing." };
              }
              const watch=t.rsi?.watch;
              if(watch && !t.approvedPartial && !a.caveats?.length){
                const rows=(await this.store.sharedMessages(watch.session)).rows;
                const head=observedHead(rows,t.cycleBoundarySeq||0);
                assert(watch.status==="passed" && t.workSession===watch.session && watch.revision===(t.revision||0) &&
                  head?.commit===watch.commit && head.tree===watch.tree,
                  "当前版本尚无有效通过回执。请核实并重新观察，确实受阻时明确披露未交付部分。");
              }
              const { since, sinceSeq } = deliveryWindow(t);
              const phaseAudit = prePhaseAudit ?? (t.workSession ? await this.collectTaskPhaseAudit(t) : { anomalies: [] });
              const phaseDescriptors = phaseAudit.anomalies.map((item) => item.descriptor);
              const scope = () => JSON.stringify([t.revision, t.planRevision, t.plan, t.outlineReferences, phaseDescriptors, t.workSession,
                since, sinceSeq, t.text, t.answer, t.approvedPartial, t.approvedActions, principlesText(s.instruction)]);
              const retry = a.outlineReviewRetry !== undefined;
              const draft = retry ? run?.outlineDraft : undefined;
              if (retry) {
                if (!draft || draft.token !== a.outlineReviewRetry || draft.scope !== scope()) {
                  return { ok: false, code: "outline_review_retry_expired", changedSteps: [...new Set([...outlineSteps(t), ...phaseDescriptors])], next: "复核草稿已失效；按当前任务和计划，用 evidence 和完整 outlineReview 重新交付，不传 outlineReviewRetry。" };
                }
                assert(a.text === undefined && a.summary === undefined && a.reportBody === undefined && a.deliverableRef === undefined &&
                  a.files === undefined && a.preview === undefined && a.caveats === undefined && a.revision===undefined &&
                  Array.isArray(a.outlineReview) && a.outlineReview.length,
                "复核补交只传 outlineReviewRetry 和缺项 outlineReview；如需修改原交付内容，请完整提交。");
              } else if (run) {
                delete run.outlineDraft;
              }
              const unfinished = unfinishedSteps(t.plan);
              const references = [...new Set([...outlineSteps(t, unfinished), ...phaseDescriptors])];
              const evidence = draft?.evidence ?? content;
              const summary = draft ? draft.summary : a.summary;
              const deliverableRef = draft ? draft.deliverableRef : a.deliverableRef;
              let files = boundCompleteFiles ?? revisionMaterial?.files ?? (draft ? draft.files : (stepFiles.length ? stepFiles : undefined));
              const collectedPreview = revisionMaterial?.preview ?? (draft ? draft.preview : preview);
              const revision=(draft?.revision ?? a.revision) as Obj|undefined;
              const caveatsCheck = deliveryCaveats(t, frozenRepair?.inheritedCaveats ?? (draft ? draft.caveats : a.caveats));
              const caveats = caveatsCheck.caveats;
              const caveatsError = caveatsCheck.ok ? "" : (caveatsCheck.error || "caveats 参数无效。");
              const pending = planUnresolved(t.plan);
              const history = t.workSession ? await modelHistoryRows(this.store,t.workSession) : undefined;
              const sessionRows=history?.rows??[];
              const stepOutputs = (t.stepOutputs || []).filter((output: Obj) => output.session === t.workSession);
              const excludeAuto = stepOutputs.map((output: Obj) => output.ref);
              const source=reportSourceFor(t,sessionRows,history?.generation,scope,draft);
              const latestSavedBody = !source && latestBody(candidateList(sessionRows, since, sinceSeq).candidates.filter(isAutoDeliverableCandidate), BODY_CHARS);
              const bodySavedHint = latestSavedBody
                ? `\n提示：你写出的正文（#${latestSavedBody.seq}，${bodyLength(latestSavedBody)}字）已原样保存，修正参数重试时请直接传 deliverableRefs:[${latestSavedBody.seq}]（或省略），仅修正参数时严禁重写正文。若要撤回错误结论或部分交付，必须先同步修正正文、摘要与限制。`
                : "";
              const settleHint = pending.length
                ? "若用户已要求按现有结果收尾/交付，用task_progress将不再需要的步骤标为cancelled（并在evidence/summary写明未覆盖项）后再task_complete；不要把未验证步骤假标completed。"
                : "不要仅为通过校验把步骤标completed，也不要原样重试。";
              const planOk = this.planReady(t, execOpts?.hostDeliveryGate);
              assert(
                evidence && planOk,
                `task_complete requires a settled plan for the latest requirements and result evidence. 尚未交付：evidence=${evidence ? "非空" : "空"}，plan=${t.plan?.length || 0}步，未验证步骤=${pending.join("、") || "无"}，planRevision=${t.planRevision || 0}，revision=${t.revision || 0}。请在evidence补齐实际结果与验证证据；未完成步骤继续执行，真实验证后再用task_progress提交对应最新要求的完整plan。${settleHint}${bodySavedHint}`,
              );
              const length = typeof summary === "string" ? [...summary].length : 0;
              const summaryError = summary !== undefined && !validDeliverySummary(summary)
                ? `Delivery summary requires 1–${DELIVERY_SUMMARY_MAX} characters; received ${length} (type: ${typeof summary}). 尚未交付：summary须为非空字符串；仅异常过长时需将完整报告放正文。请先填写或精简summary，直接回答问题，保留重要限制与需用户处理事项；完整证据放evidence，不要原样重试或直接截断。`
                : "";
              const citationRef=recoveredRevisionBody!==undefined&&Array.isArray(deliverableRef)&&!deliverableRef.length?undefined:deliverableRef;
              const cited = readSource(t,sessionRows, citationRef, { ...(source&&{report:{source,task:t,generation:history?.generation}}), since, sinceSeq, exactRefs: !!execOpts?.hostDeliveryGate, confirmEmpty: t.deliverableNeeded?.emptyGuard, excludeAuto, stepOutputs },recoveredRevisionBody!==undefined&&!citationRef?{edits:[]}:revision);
              if(revisionMaterial){
                const live=await loadRevisionBase(this.store,this.employeeId,t);
                assert(!t.supplementPending&&t.revision===current!.revision&&t.planRevision===current!.planRevision&&live?.family===revisionMaterial.family&&
                  (live.id===revisionMaterial.base)&&repairCurrent(t,live)&&
                  partialDigest([cited.refs,cited.texts])===revisionMaterial.source&&!cited.error,"修订基线或本轮证据已变化，请重新读取");
                cited.texts=revisionMaterial.body?[revisionMaterial.body]:[];
              }
              if(frozenRepair)execOpts!.hostDeliveryGate!.assertRepairMaterial(files||[],frozenRepair.inheritedCaveats);
              if (!cited.error) files = await bindPublicationMedia(this.store,this.employeeId,t,
                (typeof summary==="string"?summary:"")+"\n\n"+cited.texts.join("\n\n"),files||[],[],(revision as Obj|undefined)?.dropFiles);
              if (cited.error) {
                // The refusal rolls this transaction back; only this record is kept (see the catch around update).
                refused = {
                  taskId: t.id,
                  needed: {
                    at: now,
                    suggested: source ? [] : cited.emptyGuard ? [cited.emptyGuard] : candidateList(sessionRows, since, sinceSeq).candidates.slice(-8).map((m) => m.seq!),
                    reason: cited.error,
                    ...(cited.emptyGuard ? { emptyGuard: cited.emptyGuard } : {}),
                    ...("rollback" in cited ? { rollback: cited.rollback } : {}),
                  },
                };
              }
              const { review, outlineError, unchecked } = resolveOutlineReview(a.outlineReview, draft, references);
              // One refusal names every problem, so a single retry fixes summary, citation, caveats and outlineReview together.
              assert(!summaryError && !cited.error && !outlineError && !caveatsError,
                [summaryError, cited.error && "尚未交付：" + cited.error, outlineError, caveatsError].filter(Boolean).join("\n另外：") + bodySavedHint);
              if (!cited.error) delete t.deliverableNeeded;
              if ((t.outlineReviewRequired || unfinished.length || phaseDescriptors.length) && !review) {
                if (execOpts?.hostDeliveryGate && !t.outlineReviewRequired && !unfinished.length && phaseDescriptors.length) {
                  const missing = phaseAudit.anomalies.map(p => ({
                    workId: sessionRows.findLast(row => row.role === "user" && row.phaseWork?.stage === p.phaseSession)?.phaseWork?.id,
                    status: p.status, checks: p.unmetChecks, changedStep: references.indexOf(p.descriptor) + 1,
                  }));
                  return { ok: false, code: "delivery_evidence_missing", missing, changedSteps: references,
                    next: "按 workId 用 send_message 让原专家只补缺口。受阻时先解决原因，确需部分交付再用 outlineReview 按 changedStep 标 unmet 请求确认。" + bodySavedHint };
                }
                return {
                  ok: false, code: "outline_review_required",
                  task: t.text,
                  principles: principlesText(s.instruction),
                  changedSteps: references,
                  ...(phaseAudit.anomalies.length ? { phaseAuditAnomalies: phaseAudit.anomalies } : {}),
                  next: (phaseDescriptors.length
                    ? "宿主阶段审计检测到未完结、被锁暂停、检查点中止或未验证的子阶段（已列入 changedSteps）；请在续做/补验后，或在 outlineReview 中逐项如实说明状态与依据（切勿在无后续验证工具调用时标为 met；确需部分交付请标为 unmet 并走确认；勿将 `[阶段审计 · ...]` 内部标签或阶段会话 ID 复制到面向用户的 summary、caveats 或 task_ask_user 文案中）。"
                    : "计划可重写、合并或删改，旧步骤只是线索而非必须照搬。对照原始任务、工作原则和用户最新变更，逐项核对要求与实际回执后用 outlineReview 交付；changedSteps 每条也须在 requirement 原样列出（或用 changedStep 序号）并说明完成或不适用的依据。未完成应继续、按授权澄清或等待，确需部分交付才标 cancelled 并请求确认。") + bodySavedHint,
                };
              }
              if (unchecked.length) {
                // A draft lives only in this run; no rejected delivery is saved or published as a result.
                const token = run && review ? id("r") : undefined;
                if (run && token && review) run.outlineDraft = { ...(source&&{reportSource:source}), token, scope: scope(), evidence, summary, deliverableRef, files:draft?draft.files:(stepFiles.length?stepFiles:undefined), preview:draft?draft.preview:preview, caveats, review, missing: unchecked, revision,coverage:normalizeCompletionCoverage(draft?draft.coverage:a.coverage) };
                return {
                  ok: false, code: "outline_review_incomplete", changedSteps: unchecked,
                  ...(token ? { outlineReviewRetry: token } : {}),
                  next: (token
                    ? "保留本次摘要、证据和已提交的复核项。下次只传 outlineReviewRetry 和缺项 outlineReview：每项用 changedStep 指向本回执 changedSteps 的序号（从 1 开始），填 status 和 evidence，无需抄 requirement。"
                    : "每条变更/取消的旧步骤及阶段审计异常项须在 outlineReview 的 requirement 原样列出，说明被替代、已完成或不再适用的依据；旧步骤可以改写，不必恢复原计划。") + bodySavedHint,
                };
              }
              if (run) delete run.outlineDraft;
              const phaseContradictions = findPhaseAuditContradictions(review, phaseAudit, sessionRows, !!execOpts?.hostDeliveryGate);
              if (phaseContradictions.length) {
                return {
                  ok: false,
                  code: "phase_audit_contradiction",
                  contradictions: phaseContradictions,
                  anomalies: phaseAudit.anomalies,
                  next: `宿主阶段审计检测到矛盾（${phaseContradictions[0].reason}），禁止在未执行后续实质性续做/验证工具调用前将其标为 met；请先通过 resumePhase 续做或运行验证工具补验，或诚实标为 unmet（走部分交付确认）/ not_applicable。` + bodySavedHint,
                };
              }
              const unmet = unmetRequirements(t, review, sessionRows, !!execOpts?.hostDeliveryGate);
              const accepted = unmet.length > 0 && matchesApprovedPartial(t, unmet, true);
              if (unmet.length && !unfinished.length && !phaseDescriptors.length && !accepted) {
                t.lastUnmet = unmet;
                t.lastUnmetGuard = { revision: t.revision || 0, toolSeq: latestSubstantiveToolSeq(sessionRows, !!execOpts?.hostDeliveryGate) };
                return { ok: false, code: "outline_unmet", unmet, next: "大纲要求尚未完成；先按授权继续、澄清或等待。确需请求部分交付时将对应步骤标为 cancelled。" };
              }
              // Keep an exact, versioned offer, never a ReviewedPartial, when no independent review occurred.
              // Existing actor/fence/file-digest checks on accept_unverified_draft still apply.
              if (hostDelivery && hostDelivery.objections.length) {
                execOpts!.hostDeliveryGate!.assertActive();
                const staged = stagedComplete;
                if (!staged || !hostDelivery.fence || !t.workSession || !s.ownerId || t.status !== "running" ||
                    t.pendingActionApproval || t.pendingGitDivergence || t.novaVerify || t.schedule?.repeat || t.silent || collectedPreview ||
                    preGitAudit?.unapprovedHighRisk.length || !onlyPreventedActions(t, sessionRows) ||
                    hostDelivery.scope !== scope() || staged.summaryRaw !== (summary?.trim() || "") ||
                    staged.evidenceRaw !== evidence || staged.deliverableRaw !== cited.texts.join("\n\n") ||
                    proposedPartial && partialKey(t, unmet) !== partialKey(t, proposedPartial.waived) ||
                    !await hostDelivery.receiptScopeCurrent() ||
                    await partialFence(this.store, this.employeeId, s.ownerId, t,
                      effectiveWorkPrinciples(await getWorkPrinciples(this.store, s.ownerId), s.instruction), cited.refs) !== hostDelivery.fence)
                  return { ok: false, code: "unverified_draft_unavailable", next: "没有可安全确认的当前版本，不能交付。请处理已有缺口。" };
                if (activeRetryClaim) await this.store.remove(REVIEW_RETRY_KIND,t.id);
                const missing = [...hostDelivery.objections, ...(proposedPartial?.waived.map(u => "未完成：" + formatUserFacingPhaseAuditStep(u.content)) || [])];
                const reason = "仍有明确未完成/未核实的要求或历史异议；本版本仅完成宿主检查，未进行独立语义复核。";
                const offer: UnverifiedDraftOffer = { version: id("draft-"), fence: hostDelivery.fence,
                  ownerId: s.ownerId, employeeId: this.employeeId, taskId: t.id, reason, missing,
                  refs: cited.refs, summary: staged.summary, deliverable: staged.deliverable, completion: staged.completion,
                  caveats: [...new Set([reason, ...(caveats || []), ...missing])],
                  files: staged.deliverableFiles || [], fileDigests: (files || []).map(file => partialFileDigest(file.data)),
                  cleanupDirs: writtenDeliverables.map(file => file.dir) };
                await this.discardPartialOffer(t);
                await this.discardUnverifiedDraft(t);
                const saved = await saveDeliveryVersion(this.store, this.employeeId, t,
                  versionText(offer.summary, replyBody(t, offer.summary, offer.deliverable, offer.completion), offer.caveats, versionFiles),
                  "partial", versionFiles, undefined, missing, false,undefined,hostDelivery.phaseReceiptAliases,undefined,hostDelivery.hostProof);
                if (!saved||saved.version.hostAcceptance?.kind!=="host_partial") throw Error(UNVERIFIED_DRAFT_STALE);
                offer.hostVersionId=saved.version.id;
                await this.store.save(UNVERIFIED_DRAFT_KIND, t.id, offer);
                t.unverifiedDraftVersion = offer.version;
                t.hostAcceptance=saved.version.hostAcceptance;t.deliveryReviewStatus="host_partial";delete t.deliveryReviewReason;
                t.reviewHold = { ...(source&&{reportSource:source}),session: t.workSession, revision: t.revision || 0, refs: cited.refs, versionId: saved.version.id };
                t.waiting = reason + "仍有以下限制：" + missing.join("；") + "。请在任务详情确认是否按这一版部分交付，或补充要求。";
                t.waitingAssist = { title: "确认未复核的部分交付", allowCustom: true, reviewDraft: true };
                t.status = "waiting"; t.approval = ""; t.nextCheckAt = 0;
                delete t.partialDelivery; delete t.partialReportRefs; delete t.partialReportSource; delete t.approvedPartial; delete t.interimDelivery;
                this.clearRecovery(t); this.note(s, t, "confirm", "系统", t.waiting);
                if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, now);
                stagedCommitted = true; stop = true;
                return { ok: true, status: "waiting", requiresAcceptance: true, hostAcceptance:t.hostAcceptance,
                  next: "未交付，等待用户确认指定的未复核草稿。不要重新执行。" };
              }
              if (unmet.length && !accepted && (!execOpts?.hostDeliveryGate || !unapprovedGitSteps(preGitAudit).length)) {
                if (execOpts?.hostDeliveryGate) {
                  if (!proposedPartial || !hostDelivery || !stagedComplete)
                    return { ok: false, code: "partial_review_required", next: PARTIAL_REVIEW_INSTRUCTION +
                      (collectedPreview ? " 此版本暂不支持附带未验收的静态预览，请先完成验收或提交不含该预览的候选。" : "") };
                  execOpts.hostDeliveryGate.assertActive();
                  assert(t.status === "running" && hostDelivery.scope === scope() && !t.pendingActionApproval &&
                    stagedComplete.summaryRaw === (summary?.trim() || "") && stagedComplete.evidenceRaw === evidence &&
                    stagedComplete.deliverableRaw === cited.texts.join("\n\n") &&
                    partialKey(t, unmet) === partialKey(t, proposedPartial.waived) &&
                    (!hostDelivery.receiptScopeCurrent || await hostDelivery.receiptScopeCurrent()) &&
                    await partialFence(this.store, this.employeeId, s.ownerId, t,
                      effectiveWorkPrinciples(await getWorkPrinciples(this.store,s.ownerId),s.instruction), cited.refs) === proposedPartial.fence,
                    PARTIAL_OFFER_STALE);
                  await this.discardPartialOffer(t);
                  await this.discardUnverifiedDraft(t);
                  const { summary: frozenSummary, completion, deliverable, deliverableFiles } = stagedComplete;
                  const offer: ReviewedPartial = {
                    version: id("partial-"), fence: proposedPartial.fence, ownerId: s.ownerId!, employeeId: this.employeeId, taskId: t.id,
                    waived: proposedPartial.waived, refs: cited.refs, summary: frozenSummary, completion, deliverable,
                    caveats: proposedPartial.caveats, files: deliverableFiles || [], fileDigests: proposedPartial.fileDigests,
                    cleanupDirs: writtenDeliverables.map(file => file.dir),
                  };
                  const saved=await saveDeliveryVersion(this.store, this.employeeId, t, versionText(stagedComplete.summary,
                    replyBody(t, stagedComplete.summary, stagedComplete.deliverable, stagedComplete.completion), offer.caveats, versionFiles), "partial", versionFiles,undefined,undefined,false,undefined,hostDelivery.phaseReceiptAliases,undefined,hostDelivery.hostProof);
                  assert(saved&&saved.version.hostAcceptance?.kind==="host_partial","当前部分交付证据快照未能保存");
                  offer.hostVersionId=saved.version.id;
                  await this.store.save(PARTIAL_OFFER_KIND, t.id, offer);
                  t.partialOfferVersion = offer.version;
                  t.hostAcceptance=saved.version.hostAcceptance;t.deliveryReviewStatus="host_partial";delete t.deliveryReviewReason;
                  t.partialReportRefs = offer.refs; t.partialReportSource=source;
                  t.partialDelivery = partialKey(t, offer.waived);
                  t.approval = "保留的成果已由宿主校验（未进行独立语义复核）。确认仅交付详情里所示的这一版，放弃以下未完成要求？\n\n" +
                    (sanitizeUserFacingPhaseAuditText(frozenSummary || clip(evidence, 400)) + "\n\n") + unfinishedText(offer.waived) +
                    (offer.files.length ? "\n随附：" + offer.files.map(file => file.name).join("、") : "");
                  t.status = "approval";
                  t.waiting = "";
                  delete t.waitingAssist; delete t.interimDelivery; delete t.reviewHold; delete t.reviewFailures; delete t.replyRepair;
                  delete t.lastUnmet; delete t.lastUnmetGuard;
                  this.clearRecovery(t);
                  if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, now);
                  this.note(s, t, "confirm", "系统", t.approval);
                  stagedCommitted = true; stop = true;
                  return { ok: true, status: "approval", hostAcceptance:t.hostAcceptance,
                    next: "这一版已完成宿主检查，等待用户在任务详情确认。不要重提 task_complete，不要继续执行或发布。" };
                }
                t.status = "approval";
                const approvalSummary = sanitizeUserFacingPhaseAuditText(summary?.trim() || clip(evidence, 400));
                t.approval = "任务大纲仍有未完成要求，是否接受现有成果并放弃这些要求？拒绝后继续原任务。\n当前成果：" + approvalSummary + "\n" + unfinishedText(unmet);
                const lead = preResolvedTexts?.summary ?? (summary || "");
                const report = replyBody(t, lead, preResolvedTexts?.deliverable ?? cited.texts.join("\n\n"),
                  preResolvedTexts?.completion ?? evidence);
                await saveDeliveryVersion(this.store, this.employeeId, t,
                  versionText(lead, report, caveats, versionFiles), "partial", versionFiles);
                t.partialDelivery = partialKey(t, unmet);
                t.partialReportRefs = cited.refs; t.partialReportSource=source;
                delete t.approvedPartial;
                delete t.lastUnmet;
                delete t.lastUnmetGuard;
                if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, now);
                this.note(s, t, "confirm", "系统", t.approval);
                stop = true;
                return { ok: true, status: "approval", next: "未完成的用户要求须经交代人确认，任务尚未交付；结束本轮等待批准。" };
              }
              const gitAudit = preGitAudit;
              const gitContradictions = findGitOutlineContradictions(review, gitAudit);
              if (gitContradictions.length) {
                return {
                  ok: false,
                  code: "outline_review_contradiction",
                  contradictions: gitContradictions,
                  unapprovedHighRisk: gitAudit?.unapprovedHighRisk || [],
                  next: `宿主 Git 审计检测到本轮存在未经批准的高危 Git 操作（${gitContradictions[0].conflict}），与 outlineReview 中标为 met 的基线/分支要求矛盾；请先修正仓库/分支状态，或将受影响步骤标为 unmet/cancelled 交由用户确认。` + bodySavedHint,
                };
              }
              const gitUnapproved = unapprovedGitSteps(gitAudit);
              const gitAccepted = !gitUnapproved.length || matchesApprovedPartial(t, gitUnapproved);
              if (gitUnapproved.length && !gitAccepted) {
                t.status = "approval";
                t.approval =
                  "宿主 Git 审计检测到本轮执行了未经审批的高危 Git 操作，是否确认接受当前交付成果？拒绝后将恢复原任务以修正分支状态。\n当前成果：" +
                  (summary?.trim() || clip(evidence, 400)) +
                  "\n" +
                  unfinishedText(gitUnapproved);
                t.partialDelivery = partialKey(t, gitUnapproved);
                t.partialReportRefs = cited.refs; t.partialReportSource=source;
                delete t.approvedPartial;
                delete t.lastUnmet;
                delete t.lastUnmetGuard;
                if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, now);
                this.note(s, t, "confirm", "系统", t.approval);
                stop = true;
                return {
                  ok: true,
                  status: "approval",
                  unapprovedHighRisk: gitAudit?.unapprovedHighRisk || [],
                  next: "检测到未经批准的高危 Git 操作，已交由用户确认，任务尚未交付；结束本轮等待批准。",
                };
              }
              if (execOpts?.hostDeliveryGate) {
                execOpts.hostDeliveryGate.assertActive();
                const hostCheck = hostDelivery;
                assert(hostCheck && hostCheck.scope === scope() && stagedComplete &&
                  stagedComplete.summaryRaw === (summary?.trim() || "") && stagedComplete.evidenceRaw === evidence &&
                  stagedComplete.deliverableRaw === cited.texts.join("\n\n"),
                  "任务或交付内容已变化，请根据最新要求重新核验。");
                assert(!hostCheck.receiptScopeCurrent || await hostCheck.receiptScopeCurrent(),
                  "交付引用的当前帧证据已变化，请重新核验。");
                if (activeRetryClaim) await this.store.remove(REVIEW_RETRY_KIND,t.id);
              }
              const hadOutlineRewrite = Boolean(t.outlineReviewRequired || t.outlineReview?.length || review?.length);
              const hadApprovedPartial = Boolean(t.approvedPartial);
              if (hadApprovedPartial) t.hadApprovedPartial = true;
              const unresolvedPhaseAnomalies = phaseAudit.anomalies.filter((anomaly) => {
                const reviewed = (review || []).find(
                  (item: Obj) => typeof item?.requirement === "string" && item.requirement.trim() === anomaly.descriptor.trim(),
                );
                if (!reviewed || reviewed.status !== "met") return true;
                return latestSubstantiveToolSeqAfterPhase(sessionRows, anomaly, !!execOpts?.hostDeliveryGate) <= anomaly.seq;
              });
              const hasUnmetReview = Boolean((review || []).some((item: Obj) => item?.status === "unmet"));
              const deliveryQuality: "full" | "partial" =
                (caveats && caveats.length > 0) ||
                hadApprovedPartial ||
                Boolean(t.hadApprovedPartial) ||
                hasUnmetReview ||
                unresolvedPhaseAnomalies.length > 0
                  ? "partial"
                  : "full";
              // Ordinary, unwaived partials are a checkpoint. Keep the real
              // worker, its evidence and approvals. Explicit owner decisions
              // and the versioned approval paths above are never overridden.
              if(t.rsi?.kind==="work" && hostDelivery && t.workSession && !t.hadApprovedPartial &&
                !t.settlePreferred && !t.pendingActionApproval && !t.pendingGitDivergence && !t.reviewHold &&
                !t.partialDelivery && !t.partialOfferVersion && !t.deliveryObjection){
                const repair=t.rsi.repair, revision=t.revision||0;
                const previous=repair?.revision===revision ? repair : undefined;
                const toolSeq=latestSubstantiveToolSeq(sessionRows,true);
                const stale=previous && (previous.session===t.workSession ? toolSeq<=previous.toolSeq : !toolSeq);
                const closed = rsiCloseoutLimits(t);
                const disclosed = closed && !hasUnmetReview && !unresolvedPhaseAnomalies.length &&
                  caveats?.length && closed.every(g=>caveats.includes(g)) && caveats.every(g=>closed.includes(g));
                if(!disclosed && (deliveryQuality==="partial" || stale)){
                  const gaps=caveats?.length ? caveats.map(x=>clip(formatUserFacingPhaseAuditStep(x),240)) :
                    previous?.gaps || ["仍有未核实的验收要求"];
                  this.clearRecovery(t);
                  stop=true;
                  // Each further retry requires fresh host receipts and a
                  // strictly smaller set of gaps. This cannot replenish itself.
                  if(!previous || (!stale && gaps.length<previous.gaps.length && gaps.every(g=>previous.gaps.includes(g)))){
                    t.rsi.repair={revision,session:t.workSession,toolSeq,gaps};
                    t.status="queued";t.nextCheckAt=now;
                    t.queueReason="验收未完成，保留当前工作继续核对。";
                    this.note(s,t,"progress","系统",t.queueReason);
                    return {ok:false,code:"rsi_repair",status:t.status,next:"尚未交付。已安排在原会话核对缺口，不重放已完成的操作。"};
                  }
                  // A change in wording alone is neither progress nor a reason
                  // to loop. Preserve the blocker on this exact task.
                  t.status="waiting";t.nextCheckAt=0;
                  t.rsi.repair={revision,session:t.workSession,toolSeq,gaps};
                  t.waiting=rsiBlockedQuestion(gaps) + rsiSkipHint;
                  delete t.waitingAssist;
                  this.note(s,t,"help","系统",t.waiting);
                  return {ok:false,code:"rsi_blocked",status:t.status,next:"保留当前工作，等待补充，不再重复尝试。"};
                }
                delete t.rsi.repair;
              }
              delete t.interimDelivery;
              delete t.unverifiedReport;
              await this.discardUnverifiedDraft(t);
              t.deliveryQuality = deliveryQuality;
              if(hostDelivery){
                t.deliveryReviewStatus=deliveryQuality==="partial"?"host_partial":"host_checked";
                delete t.deliveryReviewReason;t.hostAcceptance=hostDelivery.hostProof?.acceptance;
              }else{delete t.deliveryReviewStatus;delete t.hostAcceptance;delete t.deliveryReviewReason;}
              // Legacy objections require explicit acceptance above, never an
              // automatic full delivery merely because the model reviewer is gone.
              delete t.reviewHold;
              delete t.reviewFailures;
              delete t.replyRepair;
              delete t.partialDelivery;
              delete t.partialReportRefs; delete t.partialReportSource;
              delete t.approvedPartial;
              delete t.lastUnmet;
              delete t.lastUnmetGuard;
              clearActionApprovalState(t);
              if (review) t.outlineReview = review;
              delete t.outlineReviewRequired;
              delete t.outlineReferences;
              t.baselinePlan = (t.plan || []).map(toBaselinePlanEntry);
              delete t.gateProgress;
              if (a.chainTitle !== undefined) this.syncChainTitle(s, t, a.chainTitle);
              const rawSummary = summary?.trim() || "";
              const rawDeliverable = cited.texts.join("\n\n");
              if (stagedComplete) {
                // Re-verify revision atomically inside the short commit tx before committing externally staged artifacts.
                assert(
                  (t.revision || 0) === stagedComplete.expectedRevision &&
                  (t.planRevision || 0) === stagedComplete.expectedPlanRevision,
                  "Task revision changed while staging deliverables; retry task_complete against the latest task state.",
                );
              }
              const reuseStaged = !!stagedComplete &&
                rawSummary === stagedComplete.summaryRaw &&
                evidence === stagedComplete.evidenceRaw &&
                rawDeliverable === stagedComplete.deliverableRaw;
              let resolvedEvidenceForVersion: string;
              if (reuseStaged) {
                t.summary = stagedComplete!.summary;
                t.completion = stagedComplete!.completion;
                t.deliverable = stagedComplete!.deliverable;
                resolvedEvidenceForVersion = stagedComplete!.completion;
              } else {
                const archive = { employeeId: this.employeeId, taskId: t.id, ownerId: s.ownerId };
                [t.summary, t.completion, t.deliverable] = await Promise.all(
                  [rawSummary, evidence, rawDeliverable].map((text) => this.store.files.resolveTaskScreenshots(archive, text)),
                );
                resolvedEvidenceForVersion = t.completion;
              }
              if (caveats?.length) {
                const cleanCaveats = [...new Set(caveats.map((c) => formatUserFacingPhaseAuditStep(c)).filter(Boolean))];
                t.caveats = cleanCaveats;
                const caveatsBlock = `[注意事项 / 未验证项]\n${cleanCaveats.map((c, idx) => `${idx + 1}. ${c}`).join("\n")}`;
                if (!t.completion.includes("[注意事项 / 未验证项]")) {
                  t.completion = t.completion ? `${t.completion}\n${caveatsBlock}` : caveatsBlock;
                }
              } else {
                delete t.caveats;
              }
              if (
                gitAudit &&
                (gitAudit.pushedRefs.length ||
                  gitAudit.createdBranches.length ||
                  gitAudit.highRiskOps.length ||
                  gitAudit.blockedHighRiskCount > 0)
              ) {
                t.gitAudit = gitAudit;
                const forcedPushes = gitAudit.pushedRefs.filter((p) => p.forced).map((p) => p.ref);
                if (forcedPushes.length || gitAudit.highRiskOps.length) {
                  const badgeParts: string[] = [];
                  if (forcedPushes.length) badgeParts.push(`强推分支=${forcedPushes.join("、")}`);
                  if (gitAudit.highRiskOps.length) {
                    badgeParts.push(
                      `高危操作=${gitAudit.highRiskOps.map((op) => `${op.kind}(${op.targetRef}${op.approved ? ",已审批" : ",未审批"})`).join("；")}`,
                    );
                  }
                  const badge = `[宿主 Git 审计] ${badgeParts.join("；")}`;
                  if (!t.completion.includes("[宿主 Git 审计]")) {
                    t.completion = t.completion ? `${t.completion}\n${badge}` : badge;
                  }
                }
              }
              t.completedRevision = t.revision || 0;
              t.deliverableRefs = cited.refs;
              delete t.deliverableNeeded;
              delete t.deliverableWarned;
              clearTurnNudges(t);
              delete t.resumedFromWorkspaceLock;
              delete t.waitingAssist;
              delete t.waitStreak;

              const isGuestTask = Boolean(t.group && !t.group.byOwner);
              const suggestions: Obj[] = [];
              let scheduleAudit = false;
              if(execOpts?.hostDeliveryGate&&t.workSession)await this.store.remove(REVIEW_MEMORY_KIND,t.workSession);
              const postTaints: MemoryTaintReason[] = [];
              if (hadOutlineRewrite) postTaints.push("outline_rewritten");
              if (gitAudit && gitAudit.unapprovedHighRisk.length > 0) postTaints.push("unapproved_destructive_op");
              if (t.hadRecovery || (t.failures || 0) > 0 || hadApprovedPartial) postTaints.push("had_recovery");
              if (isGuestTask) postTaints.push("guest_task");
              if (postTaints.length) {
                const tainted = taintMemoriesByTask(s.memories as MemoryRecord[], t.id, postTaints, now);
                if (tainted.changed) scheduleAudit = true;
              }
              if (scheduleAudit) {
                this.store.afterCommit(() => this.auditor?.scheduleEmployeeAudit(this.employeeId));
              }
              pruneMemories(s.memories as MemoryRecord[], now);
              let previewRef: PreviewRef | undefined;
              if (reuseStaged) {
                if (stagedComplete!.deliverableFiles?.length) t.deliverableFiles = stagedComplete!.deliverableFiles;
                else delete t.deliverableFiles;
                previewRef = stagedComplete!.preview;
                if (previewRef) t.preview = previewRef;
                else delete t.preview;
                stagedCommitted = true;
              } else {
                if (stagedComplete) await cleanupStaged();
                if (files?.length) {
                  const refs: FileRef[] = [];
                  const fileScope = {
                    id: t.workSession || caller || t.id,
                    cwd: t.cwd || s.cwd || process.cwd(),
                    employeeId: this.employeeId,
                    taskId: t.id,
                    ownerId: s.ownerId,
                    localAgent: t.execution?.localAgent,
                  } as Session;
                  for (const file of files) {
                    const safeName = safeFileName(file.name);
                    const token = id("del-");
                    const path = await this.store.files.write(fileScope, join("deliverables", token, safeName), file.data);
                    writtenDeliverables.push({ dir: join(this.store.files.dir(fileScope), "deliverables", token), ownerId: s.ownerId });
                    refs.push({ name: safeName, mime: file.verificationMedia ? "video/mp4" : "application/octet-stream", size: file.data.length, path, url: this.store.files.url(path), ...(file.verificationMedia&&{verificationMedia:file.verificationMedia}) });
                  }
                  t.deliverableFiles = refs;
                } else {
                  delete t.deliverableFiles;
                }
                if (collectedPreview) {
                  previewRef = await materializePreview(this.store, {
                    employeeId: this.employeeId,
                    taskId: t.id,
                    ownerId: s.ownerId || t.owner?.token || "",
                    groupId: t.group?.groupId,
                    collected: collectedPreview,
                  });
                  writtenPreviews.push({
                    id: previewRef.id,
                    dir: this.store.files.preview(this.employeeId, t.id, previewRef.id),
                    ownerId: s.ownerId,
                  });
                  t.preview = previewRef;
                } else {
                  delete t.preview;
                }
                stagedCommitted = true;
              }
              // The scheduler may still receive a supplement before committing the final result.
              const savedVersion=await saveDeliveryVersion(this.store, this.employeeId, t,
                versionText(t.summary, replyBody(t, t.summary, t.deliverable, resolvedEvidenceForVersion), caveats, versionFiles), "draft", versionFiles, undefined, undefined, false,undefined,
                hostDelivery?.phaseReceiptAliases,undefined,hostDelivery?.hostProof,
                {summary:t.summary,caveats:[...(t.caveats||[])]});
              if(hostDelivery?.hostProof)assert(savedVersion,"宿主证据快照未保存，未交付");
              stop = true;
              return {
                ok: true,
                deliveryQuality,
                ...(hostDelivery&&{hostAcceptance:t.hostAcceptance,...(hostDelivery.phaseReceiptAliases?.length&&{phaseReceiptAliases:hostDelivery.phaseReceiptAliases})}),
                ...(caveats?.length ? { caveats } : {}),
                ...(previewRef ? { previewUrl: previewRef.url } : {}),
                next: hostDelivery ? "Delivered after host validation without independent model review. Do not repeat any actions." : deliveryQuality === "partial"
                  ? "Task delivered as partial (caveats or unverified/incomplete items recorded); the scheduler saves and delivers the conclusion. End this turn now."
                  : "Task verified; the scheduler saves and delivers the conclusion. End this turn now.",
                memorySuggestions: suggestions,
              };
            }
            case "ask":
            case "help":
            case "defer":
            case "progress":
            case "relay":
            {
              assert(t, "Action requires a running task");
              assert(content, "text required");
              if (action === "progress") {
                if (a.association) {
                  assert(a.chainTitle === undefined, "调整归属时不能同时更改整条链的名称");
                  await updateBusinessLink(this.store, s.tasks, t, a.association, execOpts?.sessionId);
                }
                return await applyProgress(t, s.ownerId, s.chatSession, (title) => this.syncChainTitle(s, t, title));
              }
              if (action === "ask") {
                this.clearRecovery(t);
                delete t.partialDelivery;
                delete t.pendingActionApproval;
                delete t.waitStreak;
                if (typeof a.actionId === "string" && a.actionId.trim()) {
                  const actionId = a.actionId.trim();
                  const blocked = t.blockedActions?.[actionId];
                  assert(blocked, "无效或已过期的 actionId；请核对最近一次 git_approval_required 拦截返回的 actionId");
                  t.pendingActionApproval = {
                    actionId: blocked.actionId,
                    kind: blocked.kind,
                    fingerprints: [...blocked.fingerprints],
                    command: blocked.command,
                    ...(blocked.cwd ? { cwd: blocked.cwd } : {}),
                    summary: blocked.summary,
                    revision: t.revision || 0,
                  };
                  const header = `[高危 Git 操作审批 · ${blocked.kind}]\n待审批操作：${blocked.summary}\n命令：${clip(blocked.command, 600)}${blocked.cwd ? `\n目录：${blocked.cwd}` : ""}`;
                  const cleanContent = sanitizeUserFacingPhaseAuditText(content);
                  t.approval = cleanContent.includes(blocked.command.slice(0, 80)) ? cleanContent : `${header}\n\n申请说明：${cleanContent}`;
                } else {
                  t.approval = sanitizeUserFacingPhaseAuditText(content);
                }
                t.status = "approval";
                if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, now);
                this.note(s, t, "confirm", owner.name || "热心市民", t.approval);
              }
              if (action === "help") {
                if (a.chainTitle !== undefined) this.syncChainTitle(s, t, a.chainTitle);
              const archive = { employeeId: this.employeeId, taskId: t.id, ownerId: s.ownerId };
                const resolvedText = sanitizeUserFacingPhaseAuditText(
                  await this.store.files.resolveTaskScreenshots(archive, content),
                );
                if (a.alignment) validateDecision(a.assist);
                const assist = await this.buildWaitingAssist(t, a.assist, resolvedText, now, s.ownerId);
                if (a.alignment) validateDecision(assist);
                // Persist the host's exact descriptors in the displayed waiver, including the
                // current status/checks. A model-provided paraphrase cannot waive a new gap.
                if (assist?.options?.some(opt => opt.partialDelivery) && t.workSession) {
                  const { anomalies } = await this.collectTaskPhaseAudit(t);
                  for (const opt of assist.options) if (opt.partialDelivery && opt.waiveSteps) {
                    opt.waiveSteps = opt.waiveSteps.map(step => {
                      const phase = anomalies.find(p => step.startsWith("[阶段审计 · " + p.role + " " + p.phaseSession + "]"));
                      return phase?.descriptor ?? step;
                    });
                  }
                }
                const waived = [
                  ...new Set(
                    assist?.options?.flatMap((opt) => (opt.partialDelivery && opt.waiveSteps?.length ? opt.waiveSteps : [])) || [],
                  ),
                ];
                // An empty partial choice otherwise becomes an ordinary answer: it requeues
                // the task, increments the revision and cannot waive any delivery check.
                if (execOpts?.hostDeliveryGate && !waived.length && !a.assist?.multiSelect &&
                    Array.isArray(a.assist?.options) && a.assist.options.some((opt: Obj) =>
                      opt && looksLikePartialDeliveryOption(opt))) {
                  return { ok: false, code: "partial_scope_missing",
                    next: "没有列出可放弃的未完成要求。用户点击确认不能解除验证错误。保留已有正文，按上次 task_complete 回执补证或修正结论再提交。只有实际需要放弃用户要求时才列明 waiveSteps，不得把内部校验当作放弃项。" };
                }
                if (execOpts?.hostDeliveryGate && waived.length)
                  return { ok: false, code: "partial_review_required", next: PARTIAL_REVIEW_INSTRUCTION };
                if (waived.length && matchesApprovedPartial(t, waived.map(content => ({ content })), true)) {
                  return { ok: false, code: "partial_already_approved", waived,
                    next: "用户已接受这些缺口。请引用已保存的正文直接提交 task_complete，明确未覆盖项，不再询问或重启已放弃的核查。" };
                }
                this.clearRecovery(t);
                delete t.waitStreak;
                delete t.deliverableNeeded;
                t.status = "waiting";
                let waitingText = resolvedText;
                if (waived.some((step) => !resolvedText.includes(step) && !resolvedText.includes(formatUserFacingPhaseAuditStep(step)))) {
                  const numbered = waived.map((step, i) => {
                    const planIdx = (t.plan || []).findIndex((p: Obj) => typeof p?.content === "string" && p.content.trim() === step);
                    return { index: planIdx >= 0 ? planIdx + 1 : i + 1, content: step };
                  });
                  waitingText = `${resolvedText.trimEnd()}\n\n${unfinishedText(numbered).trimEnd()}`;
                }
                if (a.alignment) await recordUnderstanding(t, waitingText);
                if(t.rsi?.pendingQuestion)delete t.rsi.pendingQuestion;
                t.waiting = waitingText;
                if (assist) t.waitingAssist = assist;
                else delete t.waitingAssist;
                if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, now);
                this.note(s, t, "help", "热心市民", t.waiting);
              }
              if (action === "defer") {
                let boundGateStep: number | undefined;
                const deferPlan = Array.isArray(t.plan) ? (t.plan as PlanStep[]) : [];
                if (a.forStep !== undefined) {
                  assert(
                    Number.isSafeInteger(a.forStep) && a.forStep >= 1 && a.forStep <= deferPlan.length,
                    `task_wait.forStep=${JSON.stringify(a.forStep)} 越界：须为当前计划中的有效步骤序号（1–${deferPlan.length}）`,
                  );
                  const targetStep = deferPlan[a.forStep - 1];
                  assert(
                    targetStep?.gate === "external_wait",
                    `task_wait.forStep=${a.forStep} 指向的步骤不是 gate="external_wait" 门禁步骤`,
                  );
                  assert(
                    targetStep.status === "pending" || targetStep.status === "in_progress" || targetStep.status === "blocked",
                    `task_wait.forStep=${a.forStep} 指向的门禁步骤已处于 ${targetStep.status} 状态，无法再绑定等待`,
                  );
                  assert(
                    stepDepsSettled(deferPlan, targetStep),
                    `task_wait.forStep=${a.forStep} 指向的门禁步骤前置依赖尚未结束，请先完成其 dependsOn 前置步骤`,
                  );
                  boundGateStep = a.forStep;
                } else {
                  const activeExtGates: number[] = [];
                  for (let i = 0; i < deferPlan.length; i++) {
                    const st = deferPlan[i];
                    if (!st || st.gate !== "external_wait") continue;
                    if (st.status !== "pending" && st.status !== "in_progress" && st.status !== "blocked") continue;
                    const ownDeps = Array.isArray(st.dependsOn) ? st.dependsOn : [];
                    const depsSettled = ownDeps.every((d) => deferPlan[d - 1] && PLAN_SETTLED.has(deferPlan[d - 1].status));
                    if (depsSettled) activeExtGates.push(i + 1);
                  }
                  if (activeExtGates.length === 1) boundGateStep = activeExtGates[0];
                }
                const recordGateWait = async () => {
                  if (boundGateStep === undefined) return;
                  const waitLastSeq = t.workSession ? (await this.store.lastSeq(t.workSession).catch(() => 0)) : 0;
                  t.gateProgress ||= {};
                  const prevEntry = t.gateProgress[boundGateStep];
                  t.gateProgress[boundGateStep] = {
                    gate: "external_wait",
                    armedRevision: prevEntry?.armedRevision ?? (t.revision || 0),
                    armedSeq: prevEntry?.armedSeq ?? waitLastSeq,
                    armedAt: prevEntry?.armedAt ?? now,
                    waited: true,
                    waitAt: now,
                    waitWokeSeq: waitLastSeq,
                  };
                };
                const isRecurringRun = Boolean(t.scheduleTemplateId || t.schedule?.repeat);
                const isRecurringSpawn = Boolean(t.spawnedFromScheduleTemplateId);
                // The work has its own durable session. Keep the evidence and
                // cadence guards but never hand a running job off to a new scan.
                const ordinaryWork=t.rsi?.kind==="work"&&t.rsi.observationV1;
                const guardedWait = isRecurringRun || isRecurringSpawn;
                if (guardedWait) {
                  // 1. Session-gated zero-work guard (preserves direct employee.execute unit tests with no session)
                  if (t.workSession) {
                    const sessionRows = (await this.store.sharedMessages(t.workSession)).rows;
                    if (sessionRows.some((m) => m.role === "user") && latestSubstantiveToolSeq(sessionRows, !!execOpts?.hostDeliveryGate) === 0) {
                      return {
                        ok: false,
                        code: "recurring_wait_no_external_work",
                        next: "当前为周期定时相关任务且本轮尚未执行任何外部操作/工具调用，不能直接调用 task_wait 挂起。请先执行实际检查或操作；若本轮无需交付则直接结束本轮，系统会按模板周期自动触发下一拍。",
                      };
                    }
                  }
                  // 2. Next-cycle self-scheduling misuse guard
                  if (looksLikeNextCycleWaitMisuse(content)) {
                    const tpl = t.scheduleTemplateId ? s.tasks.find((x) => x.id === t.scheduleTemplateId) : (t.schedule?.repeat ? t : undefined);
                    const nextAtText = tpl?.schedule?.dueAt && tpl.schedule.dueAt > now ? beijingDateTime(tpl.schedule.dueAt) : "下一周期";
                    return {
                      ok: false,
                      code: "recurring_wait_misuse",
                      next: `当前为周期定时任务：本轮若已结束或无异常，严禁调用 task_wait 等待下一周期！请直接输出简短总结并结束本轮，系统将按模板配置在 ${nextAtText} 自动触发下一次独立执行。仅当本轮已提交具体外部异步作业/构建/导出/澄清请求并拿到回执需等其结果时，才允许调用 task_wait。`,
                    };
                  }
                  // 3. Monotonic per-run wait budget (NEVER reset by task_progress)
                  const usedWaits = t.waitCount || 0;
                  if (!ordinaryWork && usedWaits >= RECURRING_CHILD_MAX_WAITS) {
                    return {
                      ok: false,
                      code: "recurring_wait_budget_exhausted",
                      waitCount: usedWaits,
                      maxWaits: RECURRING_CHILD_MAX_WAITS,
                      next: `本轮执行的异步等待次数已达上限（${RECURRING_CHILD_MAX_WAITS} 次）。请根据当前已获结果收口：若已有结论请调用 task_complete 交付；若外部作业仍未结束，请将作业编号与检查方式写入 task_brief 后直接结束本轮，由下一周期接续核查；确需人工介入才调用 task_ask_user。`,
                    };
                  }
                }
                let waitMinutes: number | undefined;
                let at: number;
                if (a.nextAt !== undefined) {
                  const requested = requestedTime({ nextAt: a.nextAt }, now);
                  if (guardedWait) {
                    const floorMin = nextTaskWaitMinutes(t.waitStreak || 0);
                    const floorAt = now + floorMin * 60000;
                    at = Math.max(requested, floorAt);
                    if (at === floorAt && requested < floorAt) waitMinutes = floorMin;
                  } else {
                    at = Math.max(requested, now + 60000);
                  }
                } else {
                  waitMinutes = nextTaskWaitMinutes(t.waitStreak || 0);
                  at = now + waitMinutes * 60000;
                }
                assert(at, "task_wait requires a future resume time");
                let handedOffAtCycleBoundary = false;
                if (isRecurringSpawn && !ordinaryWork) {
                  const spawnDeadlineAt = (t.createdAt || now) + RECURRING_CHILD_MAX_WAIT_SPAN_MS;
                  if (at >= spawnDeadlineAt) {
                    return {
                      ok: false,
                      code: "recurring_wait_deadline_exceeded",
                      deadlineAt: beijingDateTime(spawnDeadlineAt),
                      next: `由周期任务派生的子事项最长异步等待窗口为 ${beijingDateTime(spawnDeadlineAt)}，下次复查时间已超出该上限。请根据当前状态收口（task_complete 交付，或确需人工处理时 task_ask_user）。`,
                    };
                  }
                } else if (isRecurringRun) {
                  const tpl = t.scheduleTemplateId ? s.tasks.find((x) => x.id === t.scheduleTemplateId) : t;
                  const activeTpl = tpl && !ended(tpl.status) ? tpl : undefined;
                  const cycleOverdue = Boolean(
                    activeTpl &&
                      t.scheduleTemplateId &&
                      (Boolean(activeTpl.schedule?.queuedFire) || ((activeTpl.schedule?.dueAt || 0) > 0 && activeTpl.schedule!.dueAt <= now)),
                  );
                  if (cycleOverdue) {
                    this.clearRecovery(t);
                    await recordGateWait();
                    t.checkpoint = content;
                    t.status = "deferred";
                    t.nextCheckAt = now;
                    t.deferKind = "task_wait";
                    t.waitYieldToNextCycle = true;
                    t.waitFirstAt ||= now;
                    t.waitCount = (t.waitCount || 0) + 1;
                    t.waitStreak = (t.waitStreak || 0) + 1;
                    if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, now);
                    stop = true;
                    return {
                      ok: true,
                      handedOffAtCycleBoundary: true,
                      nextCheckAt: beijingDateTime(now),
                      waitStreak: t.waitStreak,
                      waitCount: t.waitCount,
                      ...(boundGateStep !== undefined ? { forStep: boundGateStep } : {}),
                      next: "已保存恢复点；下一周期触发时间已到，系统将立即收口本拍并将恢复点交接给新周期继续核查，请立即结束本轮。",
                    };
                  }
                  const { hardDeadlineAt, isCycleBoundary, cycleBoundaryAt } = computeRecurringWaitDeadline(activeTpl, t, now);
                  if (at >= hardDeadlineAt) {
                    if (isCycleBoundary && t.scheduleTemplateId && cycleBoundaryAt > now) {
                      at = cycleBoundaryAt;
                      handedOffAtCycleBoundary = true;
                    } else {
                      return {
                        ok: false,
                        code: "recurring_wait_deadline_exceeded",
                        deadlineAt: beijingDateTime(hardDeadlineAt),
                        next: `本轮周期执行的等待窗口上限为 ${beijingDateTime(hardDeadlineAt)}，下次复查时间已超出该上限。请根据当前状态收口（task_complete 交付，或将未完结外部作业写入 task_brief 后直接结束本轮由后续周期跟进）。`,
                      };
                    }
                  }
                }
                this.clearRecovery(t);
                await recordGateWait();
                t.nextCheckAt = at;
                t.checkpoint = content;
                t.status = "deferred";
                t.deferKind = "task_wait";
                if (handedOffAtCycleBoundary) t.waitYieldToNextCycle = true;
                else delete t.waitYieldToNextCycle;
                if (guardedWait) {
                  t.waitFirstAt ||= now;
                  t.waitCount = (t.waitCount || 0) + 1;
                }
                t.waitStreak = (t.waitStreak || 0) + 1;
                if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, now);
                stop = true;
                return {
                  ok: true,
                  nextCheckAt: beijingDateTime(t.nextCheckAt),
                  ...(waitMinutes !== undefined && !handedOffAtCycleBoundary ? { delayMinutes: waitMinutes } : {}),
                  ...(handedOffAtCycleBoundary ? { handedOffAtCycleBoundary: true } : {}),
                  waitStreak: t.waitStreak,
                  ...(guardedWait ? { waitCount: t.waitCount } : {}),
                  ...(boundGateStep !== undefined ? { forStep: boundGateStep } : {}),
                  next: handedOffAtCycleBoundary
                    ? `已保存恢复点；下次复查已触及下一周期边界（${beijingDateTime(at)}），系统将在到点时自动收口本拍并将恢复点交接给新周期继续检查，请立即结束本轮，勿再调用 task_wait 或 task_ask_user。`
                    : "Saved; end this turn now. System resumes the same task/session; do not resubmit or poll." +
                      (isRecurringRun ? "（注意：当前为重复定时任务，task_wait 仅用于等待本拍内的外部异步作业/回复；若本拍已结束只需等下一周期，请直接结束本轮，勿调用 task_wait。）" : ""),
                };
              }
              if (action === "relay") {
                assert(false, "已停用 task_relay_computer：请委派 browser_agent 做网页操作");
              }
              stop = true;
              return {
                ok: true,
                next: "Saved; end this turn now. System resumes the same task/session; do not resubmit or poll.",
              };
            }
            case "memory_search": {
              const status = a.status || (a.pending ? "pending" : byUser ? "all" : "active");
              const rows = searchMemories(s.memories as MemoryRecord[], content || String(a.query || ""), {
                status,
                scene: a.memoryScene || a.scene || (t ? (t.side === "computer" || t.profile === "computer" ? "computer" : "coding") : undefined),
                scope: t && (t.cwd || s.cwd || "global"),
                limit: Math.min(50, Number(a.limit) || 12),
                now,
              });
              return {
                memories: rows.map((m) => ({
                  id: m.id,
                  kind: m.kind,
                  claim: m.claim,
                  scope: m.scope,
                  scene: m.scene,
                  tags: m.tags || [],
                  status: m.status,
                  confidence: m.confidence,
                  usefulness: m.usefulness,
                  pinned: !!m.pinned,
                  lastUsedAt: m.lastUsedAt,
                  recall: memoryRecallMode(m, now),
                  verifiedByOwner: isUserVerifiedMemory(m),
                })),
                tip: "search 仅供查证，off 不适用。请核实当前项目和现场，旧记录不提供授权。",
              };
            }
            case "memory_propose":
            case "remember": {
              const claim = String(a.claim || content || "").trim();
              const liveTaints: MemoryTaintReason[] = [];
              if (t && !byUser) {
                if (t.outlineReviewRequired || (Array.isArray(t.outlineReview) && t.outlineReview.length > 0)) {
                  liveTaints.push("outline_rewritten");
                }
                if (t.hadRecovery || (t.recovery?.attempts || 0) > 0) {
                  liveTaints.push("had_recovery");
                }
                if (t.group && !t.group.byOwner) {
                  liveTaints.push("guest_task");
                }
              }
              const effPrinciples = principlesText(s.instruction);
              const prior = a.id ? (s.memories as MemoryRecord[]).find(m => m.id === a.id) : undefined;
              // A private, verbatim "remember X" can confirm X, never an expanded
              // paraphrase, a quoted message or a change to another user's record.
              const request = !prior && effectiveOrigin === "model_chat" && s.chatSession && execOpts?.sessionId === s.chatSession &&
                !execOpts.groupId && s.ownerId && execOpts.actorId === s.ownerId
                ? await this.store.lastMessage(s.chatSession, "user") : undefined;
              const verbatim = request && (!request.actorId || request.actorId === s.ownerId) &&
                !request.group && !request.runtime && !request.quote && !request.backgroundReceipt && !request.phaseWork && !request.consultation &&
                request.text?.trim().match(/^(?:请|帮我|请帮我)?(?:记住|记下|记得(?=以后)|remember\b)[：:，,\s]*(.+)$/i)?.[1]?.trim();
              const ownerClaim = verbatim && (verbatim === claim || verbatim === claim + "。");
              const input: ProposeInput = {
                claim,
                kind: a.memoryKind || a.kind || prior?.kind,
                evidence: a.evidence,
                scope: a.scope || prior?.scope || (t?.cwd ? (botWorkspaceFromChain(t.cwd) || t.cwd) : "global"),
                tags: a.tags,
                scene: a.memoryScene || a.scene || prior?.scene || (t ? (t.side === "computer" || t.profile === "computer" ? "computer" : "coding") : byUser || ownerClaim ? "any" : "chat"),
                id: a.id,
                pinned: byUser ? a.pinned : undefined,
                ttl: a.ttl,
                source: byUser ? (a.source || "ui") : undefined,
                origin: effectiveOrigin,
                hasWorkPrinciples: Boolean(effPrinciples.trim()),
                provenance: {
                  ...(t ? { taskId: t.id } : {}),
                  ...(execOpts?.sessionId ? { sessionId: execOpts.sessionId } : t?.workSession ? { sessionId: t.workSession } : {}),
                  ...(execOpts?.actorId ? { actorId: execOpts.actorId } : {}),
                  byOwner: t ? (!t.group || Boolean(t.group.byOwner)) : true,
                  ...(ownerClaim ? { verifiedBy: "user" as const } : {}),
                  ...(liveTaints.length ? { tainted: liveTaints } : {}),
                },
              };
              const stage = t && !byUser && execOpts?.hostDeliveryGate;
              const memories = s.memories as MemoryRecord[];
              const result = proposeMemory(stage ? structuredClone(memories) : memories, input, now);
              if (!result.ok) {
                const err: any = Error(result.message);
                err.code = result.code;
                err.candidates = result.candidates;
                throw err;
              }
              if (stage && t) {
                stage.assertActive();
                assert(t.workSession && !t.supplementPending, "请先处理最新要求，再提出记忆候选。");
                const entries = (await pendingMemories(this.store, t)).filter(m =>
                  input.id ? m.input.id !== input.id : m.input.claim !== claim || m.input.scope !== input.scope);
                const candidate = { id: id("pending-"), input, priorClaim: memories.find(m => m.id === input.id)?.claim };
                await this.store.save(REVIEW_MEMORY_KIND, t.workSession,
                  { scope: memoryScope(t), entries: [...entries, candidate].slice(-6) });
                return { id: candidate.id, status: "draft", action: "staged", claim, kind: result.memory.kind,
                  note: "仅暂存候选，不会因本次宿主交付检查自动成为经验证记忆。无需重复提交。" };
              }
              pruneMemories(s.memories as MemoryRecord[], now);
              if (!byUser && (result.memory.audit?.verdict === "pending" || result.action === "created" || result.action === "draft" || result.action === "updated")) {
                this.store.afterCommit(() => this.auditor?.scheduleEmployeeAudit(this.employeeId));
              }
              return {
                id: result.memory.id,
                status: result.memory.status,
                action: result.action,
                claim: result.memory.claim,
                kind: result.memory.kind,
                recall: memoryRecallMode(result.memory, now),
                ...(result.note ? { note: result.note } : {}),
              };
            }
            case "memory_resolve": {
              assert(typeof a.resolveAction === "string" && a.resolveAction, "memory_resolve requires resolveAction");
              if (t && a.resolveAction === "feedback" && (a.signal === "helpful" || a.signal === "success")) {
                const m = (s.memories as MemoryRecord[]).find(row => row.id === a.id);
                assert(m && m.status === "active" && m.provenance?.taskId !== t.id, "只能反馈以往任务留下的活跃记忆");
                // Commit positive feedback only on clean completion and only for the version actually used.
                t.memoryFeedback = [...(t.memoryFeedback || []).filter(f => f.id !== m.id), { id: m.id, version: m.updatedAt }].slice(-12);
                return { ok: true, id: m.id, pending: true };
              }
              const resolved = resolveMemory(s.memories as MemoryRecord[], {
                action: a.resolveAction as ResolveInput["action"],
                id: a.id,
                ids: a.ids,
                keepId: a.keepId,
                claim: a.claim || (content || undefined),
                signal: a.signal,
                byUser,
              }, now);
              pruneMemories(s.memories as MemoryRecord[], now);
              return resolved;
            }
            case "memory_pin": {
              const m = pinMemory(s.memories as MemoryRecord[], a.id, a.pinned !== false, now, byUser);
              return { id: m.id, pinned: !!m.pinned, status: m.status };
            }
            case "memory_forget":
            case "forget": {
              resolveMemory(s.memories as MemoryRecord[], { action: "drop", id: a.id, byUser }, now);
              return { ok: true };
            }
            default:
              throw Error("Unknown employee action " + action);
          }
        });
      if (!stagedCommitted) await cleanupStaged();
      if (caller && value && typeof value === "object" && !Array.isArray(value)) {
        const task = await this.findTask(caller);
        const last = task?.workSession && task.side !== "computer" ? await this.store.lastMessage(task.workSession, "assistant") : undefined;
        if (authored(last)) (value as Obj).textRef = last!.seq;
      }
      return { value, stop };
    } catch (e) {
      await cleanupStaged();
      if (refused) {
        const { taskId, needed } = refused;
        await this.updateTask(taskId, (t) => { t.deliverableNeeded = needed; }, { schedule: false, notify: false }).catch(() => {});
      }
      throw e;
    } finally {
      // Never keep a transient staged attachment after refusal or cancellation.
      await versionFiles.cleanup(this.store);
      if (activeRetryClaim) this.activeReviewRetryClaims.delete(activeRetryClaim);
    }
  }
  /** Inspect current-turn browser observations/evidence so waitingAssist can show screenshots and tab links automatically. */
  private async recentBrowserAssistContext(t: Task): Promise<BrowserAssistContext | undefined> {
    const sessions = [...new Set([t.workSession, t.computerSession].filter((v): v is string => typeof v === "string" && !!v))];
    let tabTag: string | undefined;
    let url: string | undefined;
    let title: string | undefined;
    let screenshotUrl: string | undefined;
    let capturedAt: number | undefined;
    for (const sessionId of sessions) {
      const rows = await this.store.messages(sessionId).catch(() => [] as Message[]);
      const lastUserIdx = rows.findLastIndex((m) => m.role === "user" && !m.phaseWork && m.runtime !== "dynamic");
      const recent = lastUserIdx >= 0 ? rows.slice(lastUserIdx + 1) : rows;
      for (const m of recent) {
        const asyncPhase = m.role === "user" && m.phaseWork ? m.agentPhase?.name : undefined;
        if (m.role !== "tool" && !asyncPhase) continue;
        let parsed: Obj | undefined;
        try {
          const text = m.text || "";
          const raw = JSON.parse(asyncPhase ? text.slice(text.indexOf("\n") + 1) : text);
          if (raw && typeof raw === "object") parsed = raw;
        } catch {}
        if (((asyncPhase || m.name) === "browser_agent" || (asyncPhase || m.name) === "ui_polish_agent") && parsed?.evidence && typeof parsed.evidence === "object") {
          const ev = parsed.evidence as Obj;
          if (Array.isArray(ev.tabs) && ev.tabs.length) {
            const lastTab = ev.tabs.at(-1) as Obj;
            if (typeof lastTab?.tabTag === "string" && lastTab.tabTag) tabTag = lastTab.tabTag;
            if (typeof lastTab?.url === "string" && lastTab.url) url = lastTab.url;
            if (typeof lastTab?.title === "string" && lastTab.title) title = lastTab.title;
          }
          if (Array.isArray(ev.visitedUrls) && ev.visitedUrls.length) {
            const lastVisited = ev.visitedUrls.at(-1) as Obj;
            if (typeof lastVisited?.url === "string" && lastVisited.url) url = lastVisited.url;
            if (typeof lastVisited?.title === "string" && lastVisited.title) title = lastVisited.title;
          }
          if (Array.isArray(ev.screenshots) && ev.screenshots.length) {
            const shot = ev.screenshots.at(-1) as Obj;
            const candidate = typeof shot?.url === "string" && shot.url ? shot.url : typeof shot?.path === "string" ? shot.path : "";
            if (candidate) {
              screenshotUrl = candidate;
              capturedAt = typeof m.at === "number" ? m.at : capturedAt;
            }
          }
          continue;
        }
        if (m.name && (m.name.startsWith("browser_") || m.name.startsWith("chrome_"))) {
          if (typeof parsed?.tabTag === "string" && parsed.tabTag) tabTag = parsed.tabTag;
          else if (typeof parsed?.tab === "string" && parsed.tab) tabTag = parsed.tab;
          if (Array.isArray(parsed?.tabs)) {
            const picked = parsed.tabs.find((item: Obj) => item?.tag === tabTag || item?.active) || parsed.tabs.at(-1);
            if (picked) {
              if (!tabTag && typeof picked.tag === "string" && picked.tag) tabTag = picked.tag;
              if (typeof picked.url === "string" && picked.url) url = picked.url;
              if (typeof picked.title === "string" && picked.title) title = picked.title;
            }
          }
          if (typeof parsed?.url === "string" && parsed.url) url = parsed.url;
          if (typeof parsed?.title === "string" && parsed.title) title = parsed.title;
          if (Array.isArray(parsed?.pages) && parsed.pages[0]) {
            const page = parsed.pages[0] as Obj;
            if (typeof page.url === "string" && page.url) url = page.url;
            if (typeof page.title === "string" && page.title) title = page.title;
          }
          const shot = (Array.isArray(parsed?.images) ? parsed.images.at(-1) : undefined) || m.images?.at(-1);
          const candidate = typeof shot?.url === "string" && shot.url ? shot.url : typeof shot?.path === "string" ? shot.path : "";
          if (candidate) {
            screenshotUrl = candidate;
            capturedAt = typeof m.at === "number" ? m.at : capturedAt;
          }
        }
      }
    }
    if (!tabTag && !url && !title && !screenshotUrl) return undefined;
    return { tabTag, url, title, screenshotUrl, capturedAt };
  }

  private async buildWaitingAssist(t: Task, rawAssist: unknown, resolvedQuestion: string, now: number, ownerId?: string): Promise<TaskAssist | undefined> {
    const raw = rawAssist && typeof rawAssist === "object" && !Array.isArray(rawAssist) ? rawAssist as Obj : undefined;
    const browserCtx = await this.recentBrowserAssistContext(t);
    const inferred = inferAssistFromText(resolvedQuestion, browserCtx);
    const hasRawCredential = !!(raw?.credential && typeof raw.credential === "object" && !Array.isArray(raw.credential));
    const kind = (typeof raw?.kind === "string" && (ASSIST_KINDS as readonly string[]).includes(raw.kind)
      ? raw.kind
      : hasRawCredential
        ? "credential"
        : inferred.kind) as TaskAssistKind | undefined;

    const cleanStr = (v: unknown, max: number) => {
      if (typeof v !== "string") return undefined;
      const s = v.trim();
      return s ? clip(s, max) : undefined;
    };

    const title = cleanStr(raw?.title, 80);
    const hint = cleanStr(raw?.hint, 400);

    const options: TaskAssistOption[] = [];
    const isMulti = raw?.multiSelect === true;
    if (Array.isArray(raw?.options)) {
      for (const item of raw.options.slice(0, 12)) {
        if (!item || typeof item !== "object") continue;
        const label = cleanStr(item.label, 120);
        if (!label) continue;
        const value = cleanStr(item.value, 200);
        const description = cleanStr(item.description, 240);
        const tone = ["default", "primary", "danger"].includes(item.tone) ? item.tone : undefined;
        const needsDetail = item.needsDetail === true;
        const waiveSteps = !isMulti && !needsDetail && looksLikePartialDeliveryOption({
          label,
          value,
          needsDetail,
          partialDelivery: item.partialDelivery === true,
        })
          ? resolvePartialDeliverySteps(t, item.waiveSteps)
          : [];
        options.push({
          label,
          ...(value ? { value } : {}),
          ...(description ? { description } : {}),
          ...(item.recommended === true ? { recommended: true } : {}),
          ...(tone ? { tone } : {}),
          ...(needsDetail ? { needsDetail: true } : {}),
          ...(waiveSteps.length ? { partialDelivery: true, waiveSteps } : {}),
        });
      }
    }

    const fields: TaskAssistField[] = [];
    if (Array.isArray(raw?.fields)) {
      for (const item of raw.fields.slice(0, 8)) {
        if (!item || typeof item !== "object") continue;
        const key = cleanStr(item.key, 60);
        const label = cleanStr(item.label, 80);
        if (!key || !label) continue;
        const type = ["text", "textarea", "code", "select", "checkbox"].includes(item.type) ? item.type : "text";
        const placeholder = cleanStr(item.placeholder, 120);
        const description = cleanStr(item.description, 200);
        const fieldOptions = Array.isArray(item.options)
          ? item.options.map((v: unknown) => cleanStr(v, 120)).filter((v: string | undefined): v is string => !!v).slice(0, 20)
          : undefined;
        const defaultValue = typeof item.defaultValue === "boolean" || typeof item.defaultValue === "string"
          ? item.defaultValue
          : undefined;
        fields.push({
          key,
          label,
          type,
          ...(placeholder ? { placeholder } : {}),
          ...(description ? { description } : {}),
          ...(item.required === true ? { required: true } : {}),
          ...(defaultValue !== undefined ? { defaultValue } : {}),
          ...(fieldOptions?.length ? { options: fieldOptions } : {}),
        });
      }
    }

    let credential: TaskAssistCredential | undefined;
    if (kind === "credential" || hasRawCredential) {
      const rawCred = hasRawCredential ? (raw!.credential as Obj) : {};
      const vaultType: CredentialVaultType = typeof rawCred.vaultType === "string" && (CREDENTIAL_VAULT_TYPES as readonly string[]).includes(rawCred.vaultType)
        ? (rawCred.vaultType as CredentialVaultType)
        : "login";
      const format: CredentialFormat | undefined = typeof rawCred.format === "string" && (CREDENTIAL_FORMATS as readonly string[]).includes(rawCred.format)
        ? (rawCred.format as CredentialFormat)
        : undefined;
      const credName = cleanStr(rawCred.name, 100);
      const fallbackCondition = !cleanStr(rawCred.condition, 500) && vaultType === "login" && browserCtx?.url
        ? cleanStr(`用于 ${browserCtx.title ? `${browserCtx.title}（${browserCtx.url}）` : browserCtx.url} 登录`, 500)
        : undefined;
      const credCondition = cleanStr(rawCred.condition, 500) || fallbackCondition;
      const credFields: TaskAssistCredentialField[] = [];
      const seenKeys = new Set<string>();
      if (Array.isArray(rawCred.fields)) {
        for (const item of rawCred.fields.slice(0, 8)) {
          if (!item || typeof item !== "object") continue;
          const key = cleanStr(item.key, 60);
          const label = cleanStr(item.label, 80);
          if (!key || !label || seenKeys.has(key)) continue;
          seenKeys.add(key);
          const type: CredentialFieldType = typeof item.type === "string" && (CREDENTIAL_FIELD_TYPES as readonly string[]).includes(item.type)
            ? (item.type as CredentialFieldType)
            : "text";
          const placeholder = cleanStr(item.placeholder, 120);
          const description = cleanStr(item.description, 200);
          const defaultValue = cleanStr(item.defaultValue, 500);
          const fieldOptions = Array.isArray(item.options)
            ? item.options.map((v: unknown) => cleanStr(v, 120)).filter((v: string | undefined): v is string => !!v).slice(0, 20)
            : undefined;
          credFields.push({
            key,
            label,
            type,
            ...(placeholder ? { placeholder } : {}),
            ...(description ? { description } : {}),
            required: item.required !== false,
            ...(typeof item.secret === "boolean" ? { secret: item.secret } : {}),
            ...(defaultValue !== undefined ? { defaultValue } : {}),
            ...(fieldOptions?.length ? { options: fieldOptions } : {}),
          });
        }
      }
      const resolvedFields = resolveCredentialFields({
        vaultType,
        ...(credFields.length ? { fields: credFields } : {}),
      });
      credential = {
        vaultType,
        ...(credName ? { name: credName } : {}),
        ...(credCondition ? { condition: credCondition } : {}),
        ...(format ? { format } : {}),
        fields: resolvedFields,
      };
    }

    const quickActions: TaskAssistAction[] = [];
    if (Array.isArray(raw?.quickActions)) {
      for (const item of raw.quickActions.slice(0, 4)) {
        if (!item || typeof item !== "object") continue;
        const label = cleanStr(item.label, 60);
        const reply = cleanStr(item.reply, 500);
        if (!label || !reply) continue;
        const tone = ["primary", "default", "danger"].includes(item.tone) ? item.tone : undefined;
        quickActions.push({ label, reply, ...(tone ? { tone } : {}) });
      }
    }

    const archive = { employeeId: this.employeeId, taskId: t.id, ownerId };
    const images: TaskAssistImage[] = [];
    const seenUrls = new Set<string>();
    const addImage = async (rawUrl: unknown, caption?: string, volatile?: boolean, at = now) => {
      if (images.length >= 4 || typeof rawUrl !== "string") return;
      const resolved = await this.store.files.resolveTaskImageUrl(archive, rawUrl);
      if (!resolved || seenUrls.has(resolved)) return;
      seenUrls.add(resolved);
      images.push({
        url: resolved,
        ...(caption ? { caption } : {}),
        capturedAt: at,
        ...(volatile ? { volatile: true } : {}),
      });
    };

    if (Array.isArray(raw?.images)) {
      for (const item of raw.images.slice(0, 4)) {
        if (!item || typeof item !== "object") continue;
        await addImage(item.url, cleanStr(item.caption, 120), item.volatile === true || kind === "qr_login", now);
      }
    }

    const browserAssistNeeded =
      kind === "qr_login" ||
      kind === "browser_action" ||
      kind === "verification" ||
      (kind === "credential" && credential?.vaultType === "login") ||
      !!raw?.browser;
    let browser: TaskAssistBrowser | undefined;
    if (browserAssistNeeded) {
      const rawBrowser = raw?.browser && typeof raw.browser === "object" ? raw.browser as Obj : undefined;
      const tabTag = cleanStr(rawBrowser?.tabTag, 200) || browserCtx?.tabTag;
      const rawUrl = cleanStr(rawBrowser?.url, 2048) || browserCtx?.url;
      const safeUrl = rawUrl === "about:blank" ? "about:blank" : safeExternalUrl(rawUrl);
      const bTitle = cleanStr(rawBrowser?.title, 200) || browserCtx?.title;
      if (tabTag || safeUrl || bTitle) {
        browser = {
          ...(tabTag ? { tabTag } : {}),
          ...(safeUrl ? { url: safeUrl } : {}),
          ...(bTitle ? { title: bTitle } : {}),
        };
      }
    }

    if (!images.length && (kind === "qr_login" || kind === "browser_action" || kind === "verification")) {
      if (browserCtx?.screenshotUrl) {
        await addImage(
          browserCtx.screenshotUrl,
          kind === "qr_login" ? "当前页面二维码截图" : "当前浏览器页面截图",
          kind === "qr_login",
          browserCtx.capturedAt || now,
        );
      }
      if (!images.length && kind === "qr_login") {
        for (const mdUrl of extractMarkdownImageUrls(resolvedQuestion)) {
          await addImage(mdUrl, "当前页面二维码截图", true, now);
        }
      }
    }

    let externalUrl: TaskAssist["externalUrl"];
    if (raw?.externalUrl && typeof raw.externalUrl === "object") {
      const safe = safeExternalUrl((raw.externalUrl as Obj).url);
      if (safe) {
        const label = cleanStr((raw.externalUrl as Obj).label, 80);
        externalUrl = { url: safe, ...(label ? { label } : {}) };
      }
    }

    const settingsRoute = (typeof raw?.settingsRoute === "string" && (ASSIST_SETTINGS_ROUTES as readonly string[]).includes(raw.settingsRoute)
      ? raw.settingsRoute
      : kind === "credential" ? undefined : inferred.settingsRoute) as TaskAssistSettingsRoute | undefined;
    const settingsLabel = cleanStr(raw?.settingsLabel, 80) || (settingsRoute && settingsRoute === inferred.settingsRoute ? inferred.settingsLabel : undefined);

    const hasContent =
      (kind && kind !== "general") ||
      !!title ||
      !!hint ||
      options.length > 0 ||
      fields.length > 0 ||
      !!credential ||
      images.length > 0 ||
      !!browser ||
      quickActions.length > 0 ||
      !!externalUrl ||
      !!settingsRoute;
    if (!hasContent) return undefined;

    return {
      ...(kind ? { kind } : {}),
      ...(title ? { title } : {}),
      ...(hint ? { hint } : {}),
      ...(options.length ? { options } : {}),
      ...(typeof raw?.multiSelect === "boolean" ? { multiSelect: raw.multiSelect } : {}),
      ...(typeof raw?.allowCustom === "boolean" ? { allowCustom: raw.allowCustom } : {}),
      ...(fields.length ? { fields } : {}),
      ...(credential ? { credential } : {}),
      ...(images.length ? { images } : {}),
      ...(browser ? { browser } : {}),
      ...(quickActions.length ? { quickActions } : {}),
      ...(externalUrl ? { externalUrl } : {}),
      ...(settingsRoute ? { settingsRoute } : {}),
      ...(settingsLabel ? { settingsLabel } : {}),
      capturedAt: now,
    };
  }

  note(s: EmployeeState, t: Task, kind: string, who: string, text: string) {
    const run = [...s.runs].reverse().find((r) => r.taskId === t.id);
    if (run) {
      run.notes ??= [];
      const last = [...run.notes].reverse().find((n: Obj) => n.kind === kind);
      if (last?.text !== text)
        run.notes.push({ at: Date.now(), kind, who, text: clip(text, 4000) });
    }
  }
  /** Latest help/approval delivery bubble for this task in the employee chat, if any. */
  async latestTaskDelivery(chatSession: string | undefined, taskId: string) {
    if (!chatSession) return;
    return await this.store.findMessage(chatSession, "$.delivery", true, (message) => message.role === "assistant" && !!message.tasks?.some((task) => task.id === taskId));
  }
  /** Record the user's task-detail reply as a quoted chat bubble (deduped). */
  async appendChatReply(chatSession: string | undefined, delivery: Message | undefined, text: string, assistChoice?: ChoiceReceipt) {
    if (!chatSession || !delivery?.seq || !String(text || "").trim()) return;
    const trimmed = text.trim();
    const existing = await this.store.findMessage(chatSession, "$.quote.seq", delivery.seq, (message) =>
          message.role === "user" && message.taskControlEcho === true && (message.displayText || message.text) === trimmed
        );
    if (existing) return existing;
    const topicTaskId = delivery.topicTaskId ?? (delivery.tasks?.length === 1 ? delivery.tasks[0].id : undefined);
    const saved = await this.store.append(chatSession, {
          role: "user",
          text: trimmed,
          taskControlEcho: true,
          ...(assistChoice ? { assistChoice } : {}),
          quote: await this.store.quote(chatSession, delivery.seq),
          ...(topicTaskId ? { topicTaskId } : {}),
        });
    this.runtime.emit("user", undefined, chatSession);
    return saved;
  }
  async latestShot(t: Task) {
    const m = await this.store.lastMessage(t.side === "computer" ? t.computerSession : t.workSession, "images");
    if (m?.images?.length) {
      const im = await this.store.imageData(m.images.at(-1)!);
      if (im.data && im.data.length <= (4 * 1024 * 1024 * 4) / 3)
        return { data: im.data, ext: im.mime.split("/")[1] };
    }
  }
  async control(
    a: Obj,
    owner: Owner = { token: "", name: "" },
    echoChatReply = true,
    supplementSource?: string,
    audit?: ScheduleAuditActor,
    now = Date.now(),
  ) {
    // Ordinary DM questions still reach the model, but a model's proposed
    // plan mutation is not an authenticated RSI control. Do this before the
    // legacy stop pre-abort (which can interrupt a running child). Host P1
    // and the existing owner UI/schedule endpoints are independent of this.
    if(audit?.source==="model_chat"&&!audit.intentCorrection&&typeof a.id==="string"&&(await this.findTask(a.id))?.rsi?.kind==="plan")
      assert(false,"需要主人在自己会话中的原始指令，直接明确暂停、恢复或停止持续委托，或使用事项控制。");
    let chatReply: { text: string; taskId: string; assistChoice?: ChoiceReceipt; noticeId?: string; question?: string } | undefined;
    let cleanupChain: { ownerId?: string; cwd?: string; remaining: Task[] } | undefined;
    const stoppedIds: string[] = [];
    const pendingSteer: { current?: { session: string; text: string; answer: string } } = {};
    if (a.action === "annotate") {
      assert(audit?.source === "ui_control" && !owner.token, "仅允许通过用户界面提交批注");
      if (a.review?.expectedStepSource!==undefined) assert(audit.authorizeArtifactStep,"请选择当前可读取的原产物");
      if (isReportSave(a)) {
        // Saving notes alone must not schedule work, acquire a workspace or post to chat.
        return this.updateTask(a.id, async task => {
          assert(!isScheduleTemplate(task) && canChainFrom(task), "请在可继续的具体任务上批注");
          if(a.review.expectedStepSource!==undefined) await audit.authorizeArtifactStep!(task,a.review.target,a.review.expectedStepSource);
          return { ok: true, review: saveArtifactReview(task, a.review, this.employeeId) };
        }, { schedule: false, notify: true });
      }
    }
    const releaseCleanup = (a.action === "resume" || a.action === "annotate") && typeof a.id === "string" ? await this.runtime.holdTaskCleanup?.(a.id) : undefined;
    let value: any;
    const preMarkedStopIds: string[] = [];
    let preTask: Task | undefined;
    let preWasActive = false;
    let useTargetedStop = false;
    try {
      if (a.action === "stop"&&!audit?.matterReply) {
        assert(!this.deleting, "Employee is being deleted");
        // Synchronous 0ms pre-abort for active in-memory busy session BEFORE any DB read/writer lock.
        if (typeof a.id === "string" && a.id && !owner.token) {
          const busyEntry = this.busy.get(a.id);
          if (busyEntry && !busyEntry.rsi) {
            this.markStoppingTask(a.id);
            preMarkedStopIds.push(a.id);
            if (busyEntry.session) this.runtime.cancel(busyEntry.session);
          }
        }
        preTask = typeof a.id === "string" && a.id ? await this.findTask(a.id) : undefined;
        assert(preTask, "Task not found");
        assert(
          !owner.token || preTask.owner.token === owner.token,
          "Only the assigning member may control this task",
        );
        if (preTask.rsi?.kind === "plan") await this.assertRsiPlanOwner(await this.profile(), audit);
        preWasActive = !ended(preTask.status);
        // Pre-abort any additional persisted sessions outside Db.writer so cancellation starts immediately even if Db.writer is busy.
        if (preWasActive || preTask.status === "stopped") {
          const preSessions = new Set<string>();
          const markAndCollect = (tid: string, taskRec?: Task) => {
            if (!preMarkedStopIds.includes(tid)) {
              this.markStoppingTask(tid);
              preMarkedStopIds.push(tid);
            }
            const busySession = this.busy.get(tid)?.session;
            if (busySession) preSessions.add(busySession);
            if (taskRec?.workSession) preSessions.add(taskRec.workSession);
            if (taskRec?.computerSession) preSessions.add(taskRec.computerSession);
            if (taskRec?.backgroundWait?.session) preSessions.add(taskRec.backgroundWait.session);
          };
          markAndCollect(preTask.id, preTask);
          if (isScheduleTemplate(preTask) && preTask.scheduleStats?.activeRunId) {
            const activeChildId = preTask.scheduleStats.activeRunId;
            const activeChild = await this.findTask(activeChildId);
            markAndCollect(activeChildId, activeChild);
          }
          for (const sid of preSessions) this.runtime.cancel(sid);
        }
        useTargetedStop = !isScheduleTemplate(preTask) && !preTask.scheduleTemplateId && !preTask.schedule;
      }
      if (useTargetedStop && preTask) {
        value = await this.updateTask(
          preTask.id,
          async (t) => {
            stoppedIds.length = 0;
            assert(
              !owner.token || t.owner.token === owner.token,
              "Only the assigning member may control this task",
            );
            if (ended(t.status) && t.status !== "stopped") return { ok: true, status: t.status };
            const now = Date.now();
            await this.discardPartialOffer(t);
            await this.discardUnverifiedDraft(t);
            const resStop = this.stopTask(t, now);
            stoppedIds.push(t.id);
            if (resStop.wasActive || preWasActive) {
              const prof = await this.profile();
              const requesterId = taskConversationUser(t, prof.ownerId);
              await observeTaskOutcome(this.store, {
                employeeId: this.employeeId,
                ownerId: prof.ownerId,
                userId: requesterId,
                outcome: "stopped",
              }).catch(() => {});
            }
            return { ok: true };
          },
          { schedule: true, notify: true },
        );
      } else {
        value = await this.update(async (s) => {
          pendingSteer.current = undefined;
          stoppedIds.length = 0;
          if (a.action === "settings") {
            const wasRsiEnabled = !!s.rsiEnabled;
            assert(!owner.token, "Only host user can change employee settings");
            if (Object.hasOwn(a, "useNewScheduler") || Object.hasOwn(a, "experimentalAlignment") || Object.hasOwn(a, "experimentalProgressiveQuery") || Object.hasOwn(a, "rsiEnabled")) {
              assert(audit?.source === "ui_control" && audit.actorId === s.ownerId && await this.activeSchedulerOwner(s.ownerId),
                "只有具备管理权限的 BOT 归属者可以修改此设置");
              if (Object.hasOwn(a, "useNewScheduler")) {
                assert(typeof a.useNewScheduler === "boolean", "调度器设置须为布尔值");
                // Ignore stale clients without rewriting their persisted profile or disabling alignment.
              }
              if (Object.hasOwn(a, "experimentalAlignment")) {
                assert(typeof a.experimentalAlignment === "boolean", "需求对齐设置须为布尔值");
                s.experimentalAlignment = a.experimentalAlignment;
              }
              if (Object.hasOwn(a, "experimentalProgressiveQuery")) {
                assert(typeof a.experimentalProgressiveQuery === "boolean", "渐进式查询执行设置须为布尔值");
                // Stale clients may still post this retired setting. Never mutate a frozen V1 profile.
              }
              if (Object.hasOwn(a, "rsiEnabled")) {
                assert(typeof a.rsiEnabled === "boolean", "RSI 模式设置须为布尔值");
                if (a.rsiEnabled) s.rsiEnabled = true;
                else delete s.rsiEnabled;
              }
            }
            assert(!Object.hasOwn(a,"deliveryReviewMode")&&!Object.hasOwn(a,"deliveryReviewEnabled")&&!Object.hasOwn(a,"experimentalCausalChain"),
              "独立模型交付复核设置已退役；宿主事实检查始终开启。");
            const wasSleeping = Boolean(s.sleeping);
            const hasSleeping = "sleeping" in a;
            const hasSleepSchedule = "sleepSchedule" in a;
            if ("public" in a) {
              assert(typeof a.public === "boolean", "Boolean setting required");
              s.public = a.public;
            }
            if (hasSleeping) {
              assert(typeof a.sleeping === "boolean", "Boolean setting required");
            }
            let nextSleepSchedule: EmployeeSleepSchedule | null | undefined;
            if (hasSleepSchedule) {
              if (a.sleepSchedule === null) {
                nextSleepSchedule = null;
              } else {
                const validated = validateSleepSchedule(a.sleepSchedule);
                assert(validated.ok, validated.ok ? "" : validated.error);
                nextSleepSchedule = validated.value;
              }
            }
            for (const [k, min, max] of [
              ["idleMinutes", 0, 120],
              ["takeoverSeconds", 1, 120],
            ] as [string, number, number][])
              if (k in a) {
                assert(
                  Number.isInteger(a[k]) && a[k] >= min && a[k] <= max,
                  "Invalid setting",
                );
                (s as any)[k] = a[k];
              }
            if ("avatar" in a) {
              assert(isAvatarPreset(a.avatar), "Invalid employee avatar");
              s.avatar = a.avatar;
            }
            for (const [key, max] of [["name", 80], ["instruction", 8000], ["cwd", 4096]] as const)
              if (key in a)
                assert(typeof a[key] === "string" && a[key].length <= max && (key === "instruction" || a[key].trim()), "Invalid employee " + key);
            if ("name" in a && a.name.trim() !== s.name) {
              await assertNameFree(this, a.name, s);
              await this.runtime.groups?.checkName(this.employeeId, a.name.trim());
            }
            const prevName = s.name;
            const prevInstruction = s.instruction;
            if ("instructionItems" in a) {
              verifyPrincipleBase(principleItems(s.instruction, s.instructionItems), a.expectedInstructionItems);
              s.instructionItems = parsePrinciples(a.instructionItems);
              s.instruction = mergePrinciples(s.instructionItems);
            } else if ("instruction" in a && a.instruction.trim() !== s.instruction) {
              s.instruction = a.instruction.trim();
              delete s.instructionItems;
            }
            for (const key of ["name", "cwd"] as const) if (key in a) s[key] = a[key].trim();
            if ("name" in a && s.name !== prevName) {
              await this.store.renameEmployeeMeta(this.employeeId, s.name);
            }
            if (hasSleepSchedule) {
              if (nextSleepSchedule === null) {
                delete s.sleepSchedule;
              } else if (nextSleepSchedule) {
                s.sleepSchedule = { ...nextSleepSchedule };
              }
              delete s.sleepWakeUntil;
              if (!hasSleeping) {
                const win = evaluateSleepWindow(s.sleepSchedule, now);
                if (win.enabled && win.inWindow && !s.sleeping) {
                  s.sleeping = true;
                  s.sleepSource = "schedule";
                } else if ((!win.enabled || !win.inWindow) && s.sleeping && s.sleepSource === "schedule") {
                  s.sleeping = false;
                  delete s.sleepSource;
                }
              }
            }
            if (hasSleeping) {
              if (a.sleeping === true) {
                s.sleeping = true;
                s.sleepSource = "manual";
                delete s.sleepWakeUntil;
              } else {
                s.sleeping = false;
                delete s.sleepSource;
                if (s.sleepSchedule?.enabled) {
                  const win = evaluateSleepWindow(s.sleepSchedule, now);
                  if (win.inWindow && win.windowEndAt) {
                    s.sleepWakeUntil = win.windowEndAt;
                  } else {
                    delete s.sleepWakeUntil;
                  }
                } else {
                  delete s.sleepWakeUntil;
                }
              }
            }
            await this.reconcileRsi(s, wasRsiEnabled, prevInstruction !== s.instruction, audit, now);
            const nowSleeping = Boolean(s.sleeping);
            if (s.instruction !== prevInstruction && !nowSleeping) {
              this.store.afterCommit(() =>
                this.auditor?.scheduleEmployeeAudit(this.employeeId, { principlesChanged: true, force: true }),
              );
            }
            if (wasSleeping !== nowSleeping) {
              this.applySleepTransition(s, nowSleeping, now, audit);
            }
            if (hasSleepSchedule || hasSleeping) {
              this.store.afterCommit(() => {
                void (this.root || this).armSleepTimer(now);
              });
            }
            return {
              ok: true,
              ...(Object.hasOwn(a, "rsiEnabled") && { rsiEnabled: s.rsiEnabled === true }),
              sleeping: nowSleeping,
              sleepSchedule: s.sleepSchedule ? { ...s.sleepSchedule } : null,
              sleepSource: s.sleepSource ?? null,
              sleepWakeUntil: s.sleepWakeUntil ?? null,
            };
          }
          if (a.action === "fire") assert(false, "职责配置已移除");
          if(audit?.intentCorrection&&!s.tasks.some(item=>item.id===a.id))return {ok:false,code:"intent_changed"};
          let t = this.task(s, a.id);
          if(audit?.rsiSupplement){
            const actor=audit.actorId,ref=audit.rsiSupplement;
            if(!actor||actor!==s.ownerId||audit.source!=="ui_control"||a.action!=="resume"||t.rsi?.kind!=="plan"||
              !s.rsiEnabled||s.sleeping||rsiPaused(t)||!currentRsiPlan(t,t,actor,s.instruction)||
              !await this.activeSchedulerOwner(actor)||!await this.rsiOriginAllowed(t,actor))return {ok:false};
            const release=await ownerRsiPresentation(this.store,this.employeeId,actor,t);
            if(!release||release.matter.id!==ref.matter||rsiControlToken(t,release.grant)!==ref.token)return {ok:false};
          }
          if(a.matterDecision) {assert(audit?.authorizeMatterDecision,"事项操作已失效");await audit.authorizeMatterDecision(t);}
          const approvalNotice=a.action==="approve"&&t.status==="approval"&&audit?.actorId&&audit.source==="ui_control"
            ?{id:t.id,noticeId:taskNoticeId(this.employeeId,t,"approval")}:undefined;
          if(audit?.intentCorrection){
            const ref=audit.intentCorrection,actor=audit.actorId,dialog=audit.sessionId;
            if(a.action!=="resume"||audit.source!=="model_chat"||!actor||!dialog||!s.ownerId||owner.token||t.id!==ref.task||
              typeof a.text!=="string"||!a.text.trim()||!await intentCorrectionAudience(this.store,this.employeeId,s.ownerId,actor,dialog))
              return {ok:false,code:"intent_changed"};
            const hash=createHash("sha256").update(JSON.stringify(["intent-correction-v1",this.employeeId,actor,dialog,ref,a.text])).digest("hex");
            const previous=await this.store.clientMessage(dialog,actor,ref.clientMessageId);
            if(previous)return previous.taskControlEcho&&previous.clientMessageHash===hash?{ok:true,duplicate:true}:{ok:false,code:"intent_changed"};
            if(!await currentIntentCorrection(this.store,this.employeeId,s.ownerId,actor,dialog,ref))return {ok:false,code:"intent_changed"};
            const source=ref.annotations?effectiveIntent(t):undefined;
            if(ref.annotations&&!intentNoteAnchorsMatch(source,ref.annotations))return {ok:false,code:"intent_changed"};
            // Bind the execution input to the exact Markdown version INSIDE
            // the writer, after the retry key and original grant are verified.
            if(source&&ref.annotations){
              const bound=intentCorrectionSummary(ref.annotations,source);
              if(bound.length>8000)return {ok:false,code:"intent_changed"};
              a={...a,text:bound};
            }
            const message=await this.store.append(dialog,{role:"user",actorId:actor,text:a.text,taskControlEcho:true,
              ...(source&&ref.annotations&&{intentAnnotation:{taskId:t.id,version:source.version,revision:ref.revision,notes:ref.annotations}}),
              taskRefs:[{id:t.id,title:t.title||t.text}],clientMessageId:ref.clientMessageId,clientMessageHash:hash});
            audit.requirementSource={session:dialog,seq:message.seq!};
            this.store.afterCommit(()=>this.runtime.emit("message_end",message,dialog));
          }
          if(audit?.matterReply)assert(t.id===audit.matterReply.anchorTaskId&&audit.actorId&&audit.sessionId&&
            await currentMatterReply(this.store,this.employeeId,s.ownerId,audit.actorId,audit.sessionId,audit.matterReply),"事项已变化或当前无权操作，未执行。");
          if(audit?.liveAmendment){
            // The UI or a model naming a task is not an amendment. Under the
            // task writer, recheck the actual user turn and the original native
            // session so a late proposal cannot resume a hold or a replacement.
            const ref=audit.requirementSource,dialog=audit.sessionId;
            if(a.action!=="resume"||audit.source!=="model_chat"||!ref||!dialog||ref.session!==dialog||
              !audit.actorId||!audit.matterReply||!["queued","running","recovering"].includes(t.status)||
              t.status==="running"&&!t.workSession||audit.expectedWorkSession!==undefined&&t.workSession!==audit.expectedWorkSession)
              return {ok:false,status:t.status};
            const current=await latestUserInput(this.store,dialog,!!await retiredContext(this.store,dialog));
            if(!current||current.seq!==ref.seq||current.role!=="user"||current.actorId!==audit.actorId||
              current.text!==a.text||current.newTask||current.newSession||current.group||current.notice||current.runtime&&current.runtime!=="steer"||
              current.tasks?.length||current.phaseWork||current.privateResultRef||current.delivery||current.taskInput||current.backgroundReceipt)return {ok:false,status:t.status};
          }
          if (t.rsi?.kind === "plan") {
            await this.assertRsiPlanOwner(s, audit);
            if (a.action === "resume" || a.action === "answer") assert(!ended(t.status), "持续委托已停止；需要新的明确委托");
          } else if (t.rsi && !["stop","seal","remove","rename_chain"].includes(a.action)) {
            assert(s.rsiEnabled && currentRsiPlan(s.tasks.find(p => p.id === t.rsi!.planId), t, s.ownerId, s.instruction), "持续委托已停止或授权已失效");
          }
          if (t.rsi && (a.action === "resume" || a.action === "answer")) {
            const plan = s.tasks.find(item => item.id === t.rsi!.planId);
            assert(s.rsiEnabled && plan && !rsiPaused(plan) && (t.rsi.source !== "principles" || plan.text === s.instruction?.trim()),
              "RSI 已关闭或工作范围已变更");
            if (t.rsi.kind !== "work") assert(audit?.actorId === s.ownerId, "只有 BOT 归属者可以调整持续委托");
          }
          assert(
            !owner.token || t.owner.token === owner.token,
            "Only the assigning member may control this task",
          );
          const share = audit?.source === "ui_control" && !audit.groupId && audit.actorId &&
            (["accept_partial", "accept_interim", "accept_unverified_draft"].includes(a.action) || t.partialOfferVersion)
            ? await getShare(this.store, s) : undefined;
          const sharedControl = !!share && (!t.group || share.sources.includes(t.group.groupId)) &&
            (s.ownerId === audit?.actorId || share.members.some(m => m.userId === audit?.actorId && m.access === "use"));
          if (a.action === "accept_partial") {
            const actor = audit?.actorId;
            assert(!owner.token && audit?.source === "ui_control" && !!actor &&
              (sharedControl || actor === s.ownerId || (audit.canStopReview && t.group?.requester.kind === "user" && t.group.requester.id === actor)),
              "只有任务发起人或负责人的归属用户可以接受这个部分交付版本");
            if (t.group && !sharedControl) {
              const group = audit.groupId === t.group.groupId &&
                await this.store.object<import("./groups").Group>("group",t.group.groupId);
              assert(group && group.users.includes(actor) && group.employees.some(e => e.id === this.employeeId && e.ownerId === s.ownerId),
                "请在原群聊确认此版本；群聊成员或负责人员已变化");
            }
            assert(typeof a.text === "string" && !!a.text, "缺少部分交付版本");
            if (t.status === "done" && t.acceptedPartialOffer === a.text)
              return { ok: true, status: "done", deliveryQuality: "partial", duplicate: true };
            assert(t.status === "approval" && t.partialOfferVersion === a.text && !!t.partialDelivery && !isRiskPartial(t),
              PARTIAL_OFFER_STALE);
            const offer = await this.store.object<ReviewedPartial>(PARTIAL_OFFER_KIND, t.id);
            assert(offer?.version === a.text && offer.taskId === t.id && offer.employeeId === this.employeeId &&
              offer.ownerId === s.ownerId && t.partialDelivery === partialKey(t, offer.waived) &&
              await partialFence(this.store, this.employeeId, s.ownerId, t,
                effectiveWorkPrinciples(await getWorkPrinciples(this.store,s.ownerId),s.instruction), offer.refs) === offer.fence,
              PARTIAL_OFFER_STALE);
            const acceptedHost=offer.hostVersionId?await readHostProofSummary(this.store,this.employeeId,t,offer.hostVersionId,actor):undefined;
            if(offer.hostVersionId)assert(acceptedHost?.acceptance.kind==="host_partial"&&t.deliveryVersions?.at(-1)?.id===offer.hostVersionId,
              PARTIAL_OFFER_STALE);
            assert(offer.files.length === offer.fileDigests.length, PARTIAL_OFFER_STALE);
            // All bytes were copied into dedicated, task-owned paths at review.
            // They are not re-read from the worker's mutable workspace.
            for (const [i,file] of offer.files.entries()) {
              const bytes = file.path && await this.store.files.read(file.path, offer.ownerId).catch(() => undefined);
              assert(bytes && partialFileDigest(bytes) === offer.fileDigests[i], PARTIAL_OFFER_STALE);
            }
            const sessions = [...new Set([t.workSession,t.computerSession,this.busy.get(t.id)?.session].filter((id): id is string => !!id))];
            t.status = "done"; t.finishedAt = now; t.nextCheckAt = 0;
            t.summary = offer.summary; t.completion = offer.completion; t.deliverable = offer.deliverable;
            t.deliverableRefs = offer.refs; t.caveats = offer.caveats;
            const caveats = "[注意事项 / 未验证项]\n" + offer.caveats.map((line,i) => (i+1)+". "+line).join("\n");
            t.completion = [offer.completion,caveats].filter(Boolean).join("\n");
            t.result = t.deliverable || t.completion;
            if (offer.files.length) t.deliverableFiles = offer.files; else delete t.deliverableFiles;
            delete t.preview;
            t.deliveryQuality = "partial"; t.hadApprovedPartial = true; t.completedRevision = t.revision || 0;
            const version = t.deliveryVersions?.at(-1);
            if (version?.status === "partial") version.status = acceptedHost?"host_partial":"accepted";
            if(acceptedHost){
              t.hostAcceptance=acceptedHost.acceptance;t.deliveryReviewStatus="host_partial";delete t.deliveryReviewReason;
            }
            t.acceptedPartialOffer = offer.version; delete t.partialOfferVersion; delete t.partialDelivery; delete t.partialReportRefs; delete t.partialReportSource;
            delete t.approvedPartial; delete t.interimDelivery; delete t.reviewHold; delete t.reviewFailures;
            delete t.waitingAssist; delete t.waitStreak; delete t.waitYieldToNextCycle; delete t.deliverableNeeded;
            t.approval = ""; t.waiting = "";
            delete t.unverifiedReport;
            await this.discardUnverifiedDraft(t);
            clearActionApprovalState(t); this.clearRecovery(t); this.clearBackgroundWait(t);
            await this.store.remove(PARTIAL_OFFER_KIND, t.id);
            if (t.workSession) {
              await this.store.remove(REVIEW_MEMORY_KIND, t.workSession);
              const settled = await this.store.append(t.workSession, { role:"assistant", text:deliveryConclusion(t) });
              t.deliveredThroughSeq = settled.seq;
            }
            if (t.scheduleTemplateId) {
              t.delivered = true;
              this.syncTemplateFromChild(s,t,now);
            }
            this.store.afterCommit(() => {
              sessions.forEach(sid => this.runtime.cancel(sid));
              this.releaseWorkspace(t.id, false, undefined, true);
              this.runtime.taskFinished?.(t.id);
              if (sessions.length) void this.runtime.cleanupTaskBackground?.(sessions);
            });
            if (!t.silent) {
              const notice = deliveryNotice(t);
              await this.publishFinalDeliveryToChat(t.group ? undefined : s.chatSession, t, { role: "assistant",
                ...versionNotice(notice.text, version), delivery: true, deliveryQuality: "partial", conclusion: "success",
                ...(t.hostAcceptance&&{hostAcceptance:t.hostAcceptance,deliveryReviewStatus:t.deliveryReviewStatus}),
                taskNoticeId: taskNoticeId(this.employeeId,t,"delivery"),
                ...(notice.inlineReport && { inlineReport: notice.inlineReport }),
                ...(t.deliverable && { hasDeliverable: true }),
                ...(offer.files.length && { files: offer.files }),
                tasks: [{ id: t.id, title: t.title || t.text.slice(0,80), status: "done" }] }, false);
            }
            return { ok: true, status: "done", deliveryQuality: "partial" };
          }
          if (a.action === "accept_interim") {
            const actor = audit?.actorId;
            assert(!owner.token && audit?.source === "ui_control" && !!actor &&
              (sharedControl || actor === s.ownerId || (audit.groupId && audit.groupId === t.group?.groupId)),
              "需要任务控制权限才能接受初步结论");
            assert(typeof a.text === "string" && !!a.text, "缺少阶段交付版本");
            if (t.status === "done" && t.acceptedInterim === a.text) return { ok: true, status: "done", duplicate: true };
            const d = currentInterim(t);
            assert(d && d.version === a.text && await interimEnabled(this.store, t, this.employeeId), "这版初步结论已过期，请查看最新任务状态");
            assert(!d.previewOnly, "这条是阶段摘录，不能用于结束任务；请等验收结果。");
            assert(await interimProofCurrent(this.store,t,d), "这版初步结论的执行依据已变化，请查看最新任务状态");
            const sessions = [...new Set([t.workSession, t.computerSession, this.busy.get(t.id)?.session].filter((id): id is string => !!id))];
            // Never grant/replay work. A human accepts just the frozen facts, not the rejected report.
            t.status = "done"; t.finishedAt = now; t.nextCheckAt = 0;
            t.summary = d.facts.map(f => f.text).join("；"); t.caveats = [...d.limits];
            t.result = interimText(d); t.completion = d.facts.map(f => f.text + "（" + f.refs.join("、") + "）").join("\n");
            t.deliverable = ""; t.deliverableRefs = []; delete t.deliverableFiles; delete t.preview;
            t.deliveryQuality = "partial"; t.hadApprovedPartial = true; t.completedRevision = t.revision || 0;
            const saved = await saveDeliveryVersion(this.store, this.employeeId, t, interimText(d), "accepted");
            t.acceptedInterim = d.version; delete t.interimDelivery; delete t.reviewHold; delete t.reviewFailures;
            await this.discardUnverifiedDraft(t);
            t.waiting = ""; delete t.waitingAssist; this.clearRecovery(t);
            if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, now);
            this.store.afterCommit(() => { for (const sid of sessions) this.runtime.cancel(sid);
              if (sessions.length) void this.runtime.cleanupTaskBackground?.(sessions); });
            const notice = deliveryNotice(t);
            await this.publishFinalDeliveryToChat(t.group ? undefined : s.chatSession, t, { role: "assistant",
              ...versionNotice(notice.text, saved?.version), delivery: true, deliveryQuality: "partial", taskNoticeId: taskNoticeId(this.employeeId, t, "delivery"),
              tasks: [{ id: t.id, title: t.title || t.text.slice(0, 80), status: "done" }] }, false);
            return { ok: true, status: "done", deliveryQuality: "partial" };
          }
          if (a.action === "accept_unverified_draft") {
            const actor = audit?.actorId;
            assert(!owner.token && audit?.source === "ui_control" && !!actor &&
              (sharedControl || actor === s.ownerId || (audit.canStopReview && t.group?.requester.kind === "user" && t.group.requester.id === actor)),
              "只有任务发起人或负责人的归属用户可以确认按草稿直接交付");
            if (t.group && !sharedControl) {
              const group = audit.groupId === t.group.groupId &&
                await this.store.object<import("./groups").Group>("group", t.group.groupId);
              assert(group && group.users.includes(actor) && group.employees.some(e => e.id === this.employeeId && e.ownerId === s.ownerId),
                "请在原群聊确认此版本；群聊成员或负责人员已变化");
            }
            const privateDraft=t.deliveryVersions?.find(v=>v.id===t.reviewHold?.versionId)?.ownerOnly;
            if(privateDraft)assert(actor===privateDraft && s.ownerId===privateDraft && !await getShare(this.store,s),"该私有草稿的归属或共享范围已变化，不能接受");
            assert(typeof a.text === "string" && !!a.text, "缺少未复核草稿版本");
            if (t.status === "done" && t.acceptedUnverifiedDraft === a.text)
              return { ok: true, status: "done", deliveryQuality: "partial", duplicate: true };
            assert((t.status === "waiting" || t.status === "review_paused") && t.unverifiedDraftVersion === a.text &&
              !!t.reviewHold &&
              t.reviewHold.session === t.workSession && t.reviewHold.revision === (t.revision || 0) &&
              !t.pendingActionApproval && !t.pendingGitDivergence && !t.novaVerify && !t.schedule?.repeat && !t.silent,
              UNVERIFIED_DRAFT_STALE);
            const offer = await this.store.object<UnverifiedDraftOffer>(UNVERIFIED_DRAFT_KIND, t.id);
            assert(offer?.version === a.text && offer.taskId === t.id && offer.employeeId === this.employeeId &&
              offer.ownerId === s.ownerId &&
              await partialFence(this.store, this.employeeId, s.ownerId, t,
                effectiveWorkPrinciples(await getWorkPrinciples(this.store, s.ownerId), s.instruction), offer.refs) === offer.fence,
              UNVERIFIED_DRAFT_STALE);
            assert(!t.deliveryReviewReason?.includes("retired_independent_review"),UNVERIFIED_DRAFT_STALE);
            const acceptedHost=offer.hostVersionId?await readHostProofSummary(this.store,this.employeeId,t,offer.hostVersionId,actor):undefined;
            if(offer.hostVersionId)assert(acceptedHost?.acceptance.kind==="host_partial"&&t.deliveryVersions?.at(-1)?.id===offer.hostVersionId&&t.reviewHold.versionId===offer.hostVersionId,
              UNVERIFIED_DRAFT_STALE);
            assert(offer.files.length === offer.fileDigests.length, UNVERIFIED_DRAFT_STALE);
            for (const [i, file] of offer.files.entries()) {
              const bytes = file.path && await this.store.files.read(file.path, offer.ownerId).catch(() => undefined);
              assert(bytes && partialFileDigest(bytes) === offer.fileDigests[i], UNVERIFIED_DRAFT_STALE);
            }
            const sessions = [...new Set([t.workSession, t.computerSession, this.busy.get(t.id)?.session].filter((id): id is string => !!id))];
            t.status = "done"; t.finishedAt = now; t.nextCheckAt = 0;
            t.summary = offer.summary;
            t.deliverable = offer.deliverable;
            t.deliverableRefs = offer.refs;
            t.caveats = ["用户已人工审核并确认完成任务，按部分交付保留以下限制。", ...offer.caveats];
            const caveats = "[注意事项 / 未验证项]\n" + t.caveats.map((line, i) => (i + 1) + ". " + line).join("\n");
            t.completion = [offer.completion, caveats].filter(Boolean).join("\n");
            t.result = t.deliverable || t.completion;
            if (offer.files.length) t.deliverableFiles = offer.files; else delete t.deliverableFiles;
            delete t.preview;
            t.deliveryQuality = "partial"; t.hadApprovedPartial = true; t.completedRevision = t.revision || 0;
            const latest = t.deliveryVersions?.at(-1);
            const version = latest && latest.id === t.reviewHold.versionId ? latest : undefined;
            if(acceptedHost){
              t.hostAcceptance=acceptedHost.acceptance;t.deliveryReviewStatus="host_partial";delete t.deliveryReviewReason;
              if(version)version.status="host_partial";
            } else if (offer.skippedBySetting) {
              t.deliveryReviewStatus = "skipped_by_setting";
              if (version) version.status = "skipped_by_setting";
            } else if (version?.status === "unavailable" || version?.status === "gaps" || version?.status === "reviewing") version.status = "unverified";
            if (t.pendingDeliveryReview) { await this.store.remove(ADAPTIVE_REVIEW_KIND,t.id); delete t.pendingDeliveryReview; }
            // The same immutable private draft can be explicitly accepted after gaps/unavailability.
            // Preserve its unverified version and concrete caveats, not a stale "still pending/failed" task status.
            if (privateDraft && ["pending_review","review_gaps","review_unavailable"].includes(t.deliveryReviewStatus || "")) {
              delete t.deliveryReviewStatus; delete t.deliveryReviewReason;
            }
            if(version)delete version.ownerOnly;
            t.acceptedUnverifiedDraft = offer.version; delete t.unverifiedDraftVersion;
            await this.discardPartialOffer(t);
            delete t.partialDelivery; delete t.partialReportRefs; delete t.partialReportSource;
            delete t.approvedPartial; delete t.interimDelivery; delete t.reviewHold; delete t.reviewFailures;
            delete t.waitingAssist; delete t.waitStreak; delete t.waitYieldToNextCycle; delete t.deliverableNeeded;
            t.approval = ""; t.waiting = "";
            delete t.unverifiedReport;
            clearActionApprovalState(t); this.clearRecovery(t); this.clearBackgroundWait(t);
            await this.store.remove(UNVERIFIED_DRAFT_KIND, t.id);
            if (t.workSession) {
              await this.store.remove(REVIEW_MEMORY_KIND, t.workSession);
              const settled = await this.store.append(t.workSession, { role: "assistant", text: deliveryConclusion(t) });
              t.deliveredThroughSeq = settled.seq;
            }
            if (t.scheduleTemplateId) {
              t.delivered = true;
              this.syncTemplateFromChild(s, t, now);
            }
            this.note(s, t, "answer", owner.name || "用户", "用户人工审核并确认完成任务，保留复核限制");
            this.store.afterCommit(() => {
              sessions.forEach(sid => this.runtime.cancel(sid));
              this.releaseWorkspace(t.id, false, undefined, true);
              this.runtime.taskFinished?.(t.id);
              if (sessions.length) void this.runtime.cleanupTaskBackground?.(sessions);
            });
            if (!t.silent) {
              const notice = deliveryNotice(t);
              await this.publishFinalDeliveryToChat(t.group ? undefined : s.chatSession, t, {
                role: "assistant",
                ...versionNotice(notice.text, version),
                delivery: true,
                deliveryQuality: "partial",
                ...(t.deliveryReviewStatus && { deliveryReviewStatus: t.deliveryReviewStatus }),
                conclusion: "success",
                taskNoticeId: taskNoticeId(this.employeeId, t, "delivery"),
                ...(notice.inlineReport && { inlineReport: notice.inlineReport }),
                ...(t.deliverable && { hasDeliverable: true }),
                ...(offer.files.length && { files: offer.files }),
                tasks: [{ id: t.id, title: t.title || t.text.slice(0, 80), status: "done" }],
              }, false);
            }
            return { ok: true, status: "done", deliveryQuality: "partial" };
          }
          if (a.runningOnly && t.status !== "running") return {ok:false, status:t.status};
          if (t.status === "sealed")
            assert(["stop", "remove", "rename_chain"].includes(a.action), SEALED_MESSAGE);
          // Bound UI replies must be fenced before special answer-to-stop/review
          // handling as well as the ordinary answer path below.
          if (a.action === "answer" && a.expectedPrompt !== undefined) {
            assert(t.id === a.id && t.status === "waiting" && a.expectedPrompt === assistPromptKey(t),
              "问题已变化，请刷新当前任务");
          }
          const attemptingDraftContinuation=a.action==="answer"&&typeof a.text==="string"&&a.text.trim().startsWith(CONTINUE_DRAFT+":");
          const draftContinuation=attemptingDraftContinuation?await legacyDraftContinuation(this.store,this.employeeId,s.ownerId,t):undefined;
          if(attemptingDraftContinuation)assert(t.status==="waiting"&&!owner.token&&audit?.source==="ui_control"&&a.expectedPrompt!==undefined&&
            draftContinuation&&draftContinuation.actor===audit.actorId&&a.text.trim()===draftContinuation.reply&&a.assistChoice===undefined,
            "原草稿或执行范围已变化，请刷新事项");
          // Resolve a standalone human instruction only on the current held
          // draft. Editing the report or asking to skip review never approves it.
          const closeReview = a.assistChoice === undefined && (a.action === "answer" || a.action === "resume") && (t.status === "waiting" || t.status === "review_paused") &&
            !!t.reviewHold && t.reviewHold.session === t.workSession && t.reviewHold.revision === (t.revision || 0) &&
            !isScheduleTemplate(t) && typeof a.text === "string" &&
            /^(?:请\s*)?(?:关闭|停止|取消|终止)(?:这个|当前|本次|该)?任务(?:吧|了)?[。.!！]?$/.test(a.text.trim());
          if (closeReview) assert(!owner.token && (audit?.canStopReview ?? (!audit?.source || audit.source === "ui_control")),
            "停止复核需要有任务控制权限的用户明确发出停止指令");
          const recordDecision = async (task: Task, decision: string) => {
            const prior = task.answer && (task.scheduleTemplateId || await interimEnabled(this.store, task, this.employeeId)) ? reviewAnswer(task) : "";
            task.answer = prior ? prior + "\n" + decision : decision;
            delete task.reviewReminder;
          };
          // Free-form supplements/resume must not bypass an exhausted host
          // question's original requester or saved execution-session association.
          const recoveryPrincipal=(target:Task)=>!owner.token&&(audit?.source==="ui_control"||audit?.source==="model_chat"&&audit.canStopReview)&&
            audit.actorId===(target.creatorId||s.ownerId);
          const boundRecoveryOffer=async(target:Task)=>{
            assert(recoveryPrincipal(target),"原恢复问题尚未核验或无权回复，请刷新");
            const offer=await recoveryDecision(this.store,this.employeeId,s.ownerId,target);
            assert(offer&&offer.actor===audit?.actorId,"原执行会话已变化，无法恢复原任务");
            return offer;
          };
          const applySupplementToTask = async (target: Task, rawText: string, standing?: { before: string[]; after: string[] }) => {
            if(recoveryDecisionTask(target))await boundRecoveryOffer(target);
            assert(target.status !== "done", "已完成并交付的任务不可重新启动；如需基于此交付继续修改或追问，请用 employee_task_create(parentTaskId=..., relation='follow_up') 创建后续链式任务。");
            assert(target.status !== "cancelled", "已取消的任务不可原地恢复；如需重新做，请用 employee_task_create(parentTaskId=..., relation='retry') 在任务链下开分支重做。");
            assert(
              target.status !== "stopped" || isScheduleTemplate(target),
              "已停止的任务不可原地恢复；如需继续或重新做，请用 employee_task_create(parentTaskId=..., relation='retry') 在任务链下开分支重做。",
            );
            assert(target.status !== "approval" || !!target.partialDelivery, "Use explicit approval or a new task");
            const cancelledPartialApproval = target.status === "approval" && !!target.partialDelivery;
            if (cancelledPartialApproval) {
              await this.discardPartialOffer(target);
              delete target.partialDelivery;
              delete target.approvedPartial;
              target.approval = "";
              target.settlePreferred = false;
            }
            const text = rawText.replace(/\r\n?/g, "\n").trim();
            delete target.reviewHold;
            delete target.reviewFailures;
            await this.store.remove(REVIEW_RETRY_KIND,target.id);
            await this.discardUnverifiedDraft(target);
            const previous = target.lastSupplement ?? target.answer?.replace(/\r\n?/g, "\n").split("\n用户补充：").at(-1)?.trim();
            const duplicate = !standing && previous === text && (!supplementSource || target.lastSupplementSource === supplementSource);
            if (!duplicate) {
              delete target.approvedPartial;
              target.answer = standing
                ? updateStandingAnswer(reviewAnswer(target), standing.before, standing.after)
                : reviewAnswer(target) + "\n用户补充：" + rawText;
              delete target.reviewReminder;
              const noteSource=audit?.intentCorrection?.annotations&&effectiveIntent(target);
              target.supplementPending = true;
              clearTurnNudges(target);
              target.revision = (target.revision || 0) + 1;
              delete target.intentAnnotationBasis;
              if(noteSource&&audit?.intentCorrection?.annotations){
                target.intentAnnotationBasis={taskId:target.id,revision:target.revision,source:intentId(noteSource),
                  ranges:audit.intentCorrection.annotations.map(n=>({field:n.field,start:n.start,length:n.quote.length}))};
              }
              delete target.protocolRepeat;
              delete target.hostAcceptance;
              if(audit?.source==="model_chat"&&audit.requirementSource&&audit.actorId&&s.ownerId&&!owner.token&&a.action!=="annotate")
                await bindRequirementAttachmentInput(this.store,target,this.employeeId,s.ownerId,audit.actorId,audit.requirementSource);
              if((audit?.source==="ui_control"||audit?.source==="model_chat"&&(audit.canStopReview||audit.intentCorrection)&&a.text===rawText)&&audit.actorId&&s.ownerId&&!owner.token&&a.action!=="annotate"){
                const captured=await captureTaskRequirementInput(this.store,target,{employeeId:this.employeeId,ownerId:s.ownerId,actorId:audit.actorId,text,kind:"supplement",timeline:audit.source==="ui_control"?{control:true}:audit.requirementSource?{source:audit.requirementSource}:undefined});
                if(captured){
                  await indexMatterClarification(this.store,this.employeeId,s.ownerId,target,captured);
                  // Only the host-verified human instruction can authorize
                  // one reissue. An unrelated supplement/new revision does not.
                  if(!audit?.intentCorrection && target.workSession && explicitLastCommandRepeat(captured.text) && !target.group && taskConversationUser(target,s.ownerId)===captured.actor) {
                    const dialog=await taskDialogSource(this.store,{id:this.employeeId,ownerId:s.ownerId,chatSession:s.chatSession},target);
                    const audience=await historyPublicationGrant(this.store,this.employeeId,s.ownerId,captured.actor,dialog?.userId===captured.actor?dialog.session:undefined);
                    if(audience){
                      const work=await this.store.session(target.workSession);
                      const recent=await this.store.messagePage(work.id,{limit:513});
                      const generation=(await retiredContext(this.store,work.id))?.generation;
                      target.protocolRepeat=repeatGrant(target,work,recent.messages,captured.actor,captured.text,generation,audience);
                    }
                  }
                }
              }
              if (!cancelledPartialApproval && wantsSettle(target)) target.settlePreferred = true;
              target.lastSupplementSource = supplementSource;
              delete target.waitStreak;
              delete target.deliverableNeeded;
              delete target.lastUnmet;
              delete target.lastUnmetGuard;
            } else if (cancelledPartialApproval) {
              target.revision = (target.revision || 0) + 1;
            }
            if (cancelledPartialApproval) {
              this.note(s, target, "answer", owner.name || "用户", "用户补充新要求，取消部分交付确认并继续原任务：" + clip(text, 400));
            }
            target.lastSupplement = text;
            // A verified update may arrive during recovery. Keep its existing
            // timer, lease and session; its normal wake consumes the new input.
            if((audit?.liveAmendment||audit?.intentCorrection) && target.status==="recovering")
              return {ok:true,duplicate,next:"补充已记入原任务，按现有恢复计划继续。"};
            delete target.quantumYield;
            delete target.backoffYield;
            if (target.backgroundWait && !target.backgroundWait.ready) {
              const marker = target.backgroundWait;
              const live = this.suspensions.get(target.id);
              if (live && live.token === marker.token && live.ready) {
                const deliveredText = live.wait.format ? live.wait.format(live.ready.text) : backgroundResultText(live.ready.text);
                const msg = await this.store.append(marker.session, {
                  role: "user", text: deliveredText, ...(live.wait.backgroundReceipt && { backgroundReceipt: true }),
                  ...(live.wait.outcomes && { backgroundJobs:live.wait.outcomes() }),
                  ...(live.wait.isProgress?.() && { backgroundProgress: true }),
                });
                marker.ready = true;
                target.status = "queued";
                target.nextCheckAt = 0;
                delete target.waitYieldToNextCycle;
                target.waiting = "";
                delete target.waitingAssist;
                target.finishedAt = 0;
                target.queueReason = "后台结果已就绪，正连同你的补充指令立即唤醒任务。";
                if (target.scheduleTemplateId) this.syncTemplateFromChild(s, target, Date.now());
                this.store.afterCommit(() => {
                  this.suspensions.delete(target.id);
                  live.wait.acknowledge?.();
                  this.runtime.emit("message_end", msg, marker.session);
                  this.schedule();
                });
                return { ok: true, duplicate, next: "后台结果已就绪，正连同你的补充指令立即唤醒任务。" };
              }
              marker.ready = true;
              marker.steerWake = true;
              target.status = "queued";
              target.nextCheckAt = 0;
              delete target.waitYieldToNextCycle;
              target.waiting = "";
              delete target.waitingAssist;
              target.finishedAt = 0;
              target.queueReason = "收到用户新指令，正立即唤醒任务（原后台作业保持运行）。";
              if (target.scheduleTemplateId) this.syncTemplateFromChild(s, target, Date.now());
              this.store.afterCommit(() => {
                const detached = this.suspensions.get(target.id);
                if (detached && detached.token === marker.token) {
                  this.suspensions.delete(target.id);
                  detached.wait.cancel();
                }
                this.schedule();
              });
              return { ok: true, duplicate, next: "已收到补充指令，正立即唤醒原任务（原后台作业保持运行，可按需调整或终止）。" };
            }
            if (this.busy.has(target.id) || (duplicate && ["queued", "running", "recovering", "deferred"].includes(target.status))) {
              const session = this.busy.get(target.id)?.session;
              if (!duplicate && session && this.runtime.isRunning(session) && !(target.rsi?.kind==="scan"&&target.rsi.observationV1))
                pendingSteer.current = { session, text, answer: target.answer || "" };
              return { ok: true, duplicate, next: duplicate ? "Supplement already recorded; continue the same task without repeating it or creating a new task" : "Supplement saved on this task; after the current tool or model output finishes, this same run follows it. Do not create a new task." };
            }
            const nowSup = Date.now();
            const preserveFutureOneShot =
              Boolean(target.schedule && !target.schedule.repeat) &&
              target.status === "deferred" &&
              (target.schedule!.dueAt || 0) > nowSup &&
              !target.workSession &&
              !target.computerSession;
            if (preserveFutureOneShot) {
              target.nextCheckAt = target.schedule!.dueAt;
              delete target.waitYieldToNextCycle;
              target.waiting = "";
              delete target.waitingAssist;
              target.finishedAt = 0;
              return {
                ok: true,
                duplicate,
                next: `补充说明已记在一次性定时任务上，仍将于 ${beijingDateTime(target.schedule!.dueAt)} 到点执行。`,
              };
            }
            target.status = "queued";
            target.nextCheckAt = 0;
            delete target.waitYieldToNextCycle;
            target.waiting = "";
            delete target.waitingAssist;
            target.finishedAt = 0;
            if (target.scheduleTemplateId) this.syncTemplateFromChild(s, target, nowSup);
            return { ok: true, duplicate };
          };
          let reviewFollowUp: string | undefined;
          if (a.action === "annotate") {
            assert(!isScheduleTemplate(t) && canChainFrom(t) && t.status !== "cancelled", "请在可继续的具体任务上批注");
            assert(t.status !== "approval" || t.partialDelivery, "请先处理待审批操作");
            if(a.review?.expectedStepSource!==undefined) await audit!.authorizeArtifactStep!(t,a.review.target,a.review.expectedStepSource);
            const review = saveArtifactReview(t, a.review, this.employeeId);
            const regenerate = a.review.mode === "regenerate";
            const instruction = annotationInstruction(t, review, regenerate);
            if (t.status !== "done" && t.status !== "stopped") {
              // Same revision, live steer and stale completion protection as a chat supplement.
              const res = await applySupplementToTask(t, instruction + "\n" + annotationContext(t, [review]));
              return { ...res, review };
            }
            const next = a.review.next ?? "";
            assert(typeof next === "string" && next.length <= 4000, "后续任务说明过长");
            if (a.review.mode === "continue" && !next.trim()) return { ok: true, review, quoteTask: true };
            assert(s.tasks.filter(item => !ended(item.status)).length < 100, "Active task capacity reached");
            reviewFollowUp = instruction + (next.trim() ? "\n用户要求：" + next.trim() : "");
          }
          if (!closeReview && a.action === "resume" && a.text) {
            assert(typeof a.text === "string" && a.text.length <= 8000 && a.text.trim(), "Invalid task supplement");
            if (isScheduleTemplate(t) && !isLegacyInFlightCycle(t)) {
              assert(t.status !== "done", "该有限周期定时已结束；如需新建周期定时请使用 employee_task_create 或日程表。");
              assert(t.status !== "cancelled", "已取消的定时模板不可原地恢复；如需重做请新建任务或定时。");
              const now = Date.now();
              const beforeSnap = scheduleAuditSnapshot(t);
              const wasStoppedOrFailed = t.status === "stopped" || t.status === "failed";
              const before = t.scheduleSupplements || [];
              const text = a.text.replace(/\r\n?/g, "\n").trim();
              const { active, duplicate } = normalizeScheduleRules(t, text);
              if (wasStoppedOrFailed) {
                if (t.schedule?.repeat?.kind === "interval") {
                  assert(
                    Number.isInteger(t.schedule.repeat.everyMinutes) &&
                      t.schedule.repeat.everyMinutes >= MIN_SCHEDULE_INTERVAL_MINUTES,
                    `间隔分钟数最低不能低于 ${MIN_SCHEDULE_INTERVAL_MINUTES} 分钟，请先编辑该定时任务调整间隔后再启用`,
                  );
                }
                const upcoming = nextRepeatDue(t.schedule!.repeat!, now);
                assert(upcoming !== null, "该重复规则的生效日期范围已结束，请调整日期后再启用");
                t.schedule!.dueAt = upcoming;
                t.status = "deferred";
                t.nextCheckAt = upcoming;
                t.finishedAt = 0;
                delete t.schedule!.queuedFire;
              }
              appendScheduleAudit(t, {
                at: now,
                source: audit?.source || "ui_control",
                action: wasStoppedOrFailed ? "resume" : "supplement",
                actorId: audit?.actorId || owner.token || undefined,
                actorName: audit?.actorName || owner.name || undefined,
                sessionId: audit?.sessionId,
                before: beforeSnap,
                after: scheduleAuditSnapshot(t),
                note: clip(a.text.trim(), 200),
              });
              const pending=t.rsi?.kind==="plan"?s.tasks.filter(w=>w.rsi?.kind==="work"&&w.rsi.planId===t.id&&!ended(w.status)):[];
              const current=pending.length===1&&pending[0].rsi?.observationV1?pending[0]:undefined;
              const activeChild = current || this.activeChildOf(s, t.id);
              if(t.rsi?.kind==="plan"&&!duplicate){
                t.rsi.amendment=(t.rsi.amendment||0)+1;
                if(!activeChild&&!pending.length&&!contextRsiInterval(t))rsiDeadline(t,now);
              }
              let forwardedChild = false;
              let childApprovalHeld = false;
              if (activeChild) {
                if (current && (["approval","waiting","review_paused"].includes(current.status)||current.pendingActionApproval||current.partialOfferVersion) ||
                    activeChild.status === "approval" && !activeChild.partialDelivery) {
                  childApprovalHeld = true;
                  if(current?.rsi&&t.rsi)current.rsi.amendment=t.rsi.amendment;
                } else if (!duplicate) {
                  await applySupplementToTask(activeChild, text, { before, after: active });
                  if(current?.rsi&&t.rsi)current.rsi.amendment=t.rsi.amendment;
                  forwardedChild = true;
                }
              }
              const nextNote = childApprovalHeld
                ? `补充说明已写入周期定时模板 ${t.id}（后续每次触发都会生效）；当前执行中的子任务 ${activeChild!.id} 正等待显式操作审批，仍须由用户在审批卡上批准/拒绝。`
                : forwardedChild
                  ? `补充说明已写入周期定时模板 ${t.id}（后续周期生效），并同步转发给当前执行中的子任务 ${activeChild!.id}。`
                  : `补充说明已写入周期定时模板 ${t.id}，将于下次触发（${t.schedule?.dueAt ? beijingDateTime(t.schedule.dueAt) : "下周期"}）及后续所有周期生效。`;
              return { ok: true, duplicate, templateId: t.id, ...(activeChild ? { activeRunId: activeChild.id } : {}), next: nextNote };
            }
            const res = await applySupplementToTask(t, a.text);
            if (t.scheduleTemplateId) {
              return {
                ...res,
                next: (res.next ? res.next + " " : "") + `（注：仅作用于本次定时执行 ${t.id}；如需长期修改后续所有周期规则，请补充其所属定时模板 ${t.scheduleTemplateId}。）`,
              };
            }
            return res;
          }
          if (!closeReview && !["stop", "rename_chain"].includes(a.action))
            assert(
              !this.busy.has(t.id),
              "Task still executing; wait until slot is released",
            );
          switch (closeReview ? "stop" : a.action) {
            case "seal": {
              assert(!owner.token && a.manual === true, "封存只能由用户在界面上手动操作");
              if (isScheduleTemplate(t)) {
                assert(!this.activeChildOf(s, t.id), "定时任务仍有活跃子执行，请先停止后再封存");
              }
              const taskSessions = [...new Set([t.workSession, t.computerSession, t.backgroundWait?.session].filter((v): v is string => typeof v === "string" && !!v))];
              assert(
                !t.backgroundWait && !this.suspensions.has(t.id) && !this.runtime.hasActiveBackground?.(taskSessions),
                "任务仍有活跃后台作业运行中，请先停止任务后再封存",
              );
              this.retireRsiScope(s, t, Date.now());
              t.sealedFrom = t.status;
              t.status = "sealed";
              t.nextCheckAt = 0;
              t.waiting = "";
              delete t.waitingAssist;
              delete t.waitStreak;
              delete t.waitYieldToNextCycle;
              t.approval = "";
              clearActionApprovalState(t);
              t.recovery = undefined;
              t.workspaceWait = undefined;
              t.supplementPending = false;
              t.finishedAt ||= Date.now();
              if (t.schedule) delete t.schedule.queuedFire;
              this.clearBackgroundWait(t);
              this.releaseWorkspace(t.id, false, undefined, true);
              for (const session of taskSessions)
                this.runtime.cancel(session);
              this.store.afterCommit(() => {
                if (taskSessions.length) void this.runtime.cleanupTaskBackground?.(taskSessions);
              });
              if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, Date.now());
              this.note(s, t, "seal", owner.name || "用户", "任务已封存");
              break;
            }
            case "stop": {
              const now = Date.now();
              if (isScheduleTemplate(t)) {
                const activeChild = this.activeChildOf(s, t.id);
                if (ended(t.status) && t.status !== "stopped" && !activeChild) return { ok: true, status: t.status };
                const beforeSnap = scheduleAuditSnapshot(t);
                const templateStopped = this.stopTaskInState(s, t, now);
                stoppedIds.push(...this.retireRsiScope(s, t, now));
                // Repeating an already terminal RSI stop still fences any
                // real orphan children above, but creates no new control
                // event that could evict the original affirmative receipt.
                if(t.rsi?.kind!=="plan"||beforeSnap.status!=="stopped")appendScheduleAudit(t, {
                  at: now,
                  source: audit?.source || "ui_control",
                  action: "pause",
                  actorId: audit?.actorId || owner.token || undefined,
                  actorName: audit?.actorName || owner.name || undefined,
                  sessionId: audit?.sessionId,
                  before: beforeSnap,
                  after: scheduleAuditSnapshot(t),
                  note: activeChild ? `停止定时模板及当前子执行 ${activeChild.id}` : "暂停定时模板",
                });
                if(t.rsi?.kind==="plan"&&s.ownerId)await freezeRsiOwnerStop(this.store,this.employeeId,s.ownerId,t);
                stoppedIds.push(t.id);
                if (activeChild && t.rsi?.kind === "plan") {
                  this.syncTemplateFromChild(s, activeChild, now);
                } else if (activeChild) {
                  await this.discardPartialOffer(activeChild);
                  await this.discardUnverifiedDraft(activeChild);
                  const childStopped = this.stopTaskInState(s, activeChild, now);
                  stoppedIds.push(activeChild.id);
                  this.syncTemplateFromChild(s, activeChild, now);
                  if (childStopped.wasActive) {
                    const requesterId = taskConversationUser(activeChild, s.ownerId);
                    await observeTaskOutcome(this.store, {
                      employeeId: this.employeeId,
                      ownerId: s.ownerId,
                      userId: requesterId,
                      outcome: "stopped",
                    }).catch(() => {});
                  }
                } else if (templateStopped.wasActive) {
                  const requesterId = taskConversationUser(t, s.ownerId);
                  await observeTaskOutcome(this.store, {
                    employeeId: this.employeeId,
                    ownerId: s.ownerId,
                    userId: requesterId,
                    outcome: "stopped",
                  }).catch(() => {});
                }
                break;
              }
              if (ended(t.status) && t.status !== "stopped") return { ok: true, status: t.status };
              const beforeStopSnap = t.schedule && !t.scheduleTemplateId ? scheduleAuditSnapshot(t) : undefined;
              await this.discardPartialOffer(t);
              await this.discardUnverifiedDraft(t);
              const resStop = this.stopTaskInState(s, t, now);
              if (closeReview) {
                t.waiting = "";
                this.note(s, t, "answer", owner.name || "用户", a.text.trim());
              }
              if (beforeStopSnap) {
                appendScheduleAudit(t, {
                  at: now,
                  source: audit?.source || "ui_control",
                  action: "pause",
                  actorId: audit?.actorId || owner.token || undefined,
                  actorName: audit?.actorName || owner.name || undefined,
                  sessionId: audit?.sessionId,
                  before: beforeStopSnap,
                  after: scheduleAuditSnapshot(t),
                  note: "暂停一次性定时任务",
                });
              }
              stoppedIds.push(t.id);
              if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, now);
              if (resStop.wasActive) {
                const requesterId = taskConversationUser(t, s.ownerId);
                await observeTaskOutcome(this.store, {
                  employeeId: this.employeeId,
                  ownerId: s.ownerId,
                  userId: requesterId,
                  outcome: "stopped",
                }).catch(() => {});
              }
              break;
            }
            case "answer": {
              if (isScheduleTemplate(t) && t.status !== "waiting") {
                const activeChild = this.activeChildOf(s, t.id);
                if (activeChild?.status === "waiting") {
                  assert(!this.busy.has(activeChild.id), "Task still executing; wait until slot is released");
                  t = activeChild;
                }
              }
              const paused = t.status === "review_paused" && !!t.reviewHold;
              assert(t.status === "waiting" || paused, "Task not waiting for information");
              assert(
                typeof a.text === "string" && a.text.trim(),
                "Answer required",
              );
              if (a.expectedPrompt !== undefined) {
                assert(t.id === a.id && a.expectedPrompt === assistPromptKey(t), "问题已变化，请刷新当前任务");
              }
              const hostRecovery=recoveryDecisionTask(t);
              const recoveryChoice=hostRecovery&&a.assistChoice!==undefined;
              const recoveryOffer=hostRecovery?await boundRecoveryOffer(t):undefined;
              if(recoveryChoice)assert(recoveryOffer&&audit?.source==="ui_control"&&a.expectedPrompt!==undefined,
                "原恢复问题已变化或无权回复，请刷新");
              const chosen = a.assistChoice !== undefined ? resolveAssistChoice(recoveryChoice?recoveryOffer!.task:t, a.assistChoice) : undefined;
              const answerText: string = chosen?.text ?? a.text.trim();
              const noticeId = chosen || a.expectedPrompt !== undefined ? taskNoticeId(this.employeeId, t, "waiting") : undefined;
              const question = noticeId ? t.waiting : undefined;
              if (chosen) t.lastAssistChoice = chosen.receipt;
              else delete t.lastAssistChoice;
              const commandText = chosen ? chosen.single?.value || chosen.single?.label : answerText;
              const decisionPrompt = t.reviewHold?.decision && t.waitingAssist
                ? choicePrompt(t.waiting || "", t.waitingAssist) : undefined;
              if (decisionPrompt) {
                delete t.reviewHold;
                delete t.reviewFailures;
              } else if (t.reviewHold) {
                const hold = t.reviewHold;
                delete t.reviewHold;
                delete t.reviewFailures;
                delete t.waitingAssist;
                const retry = (paused && commandText === "重新核查") || (!hold.verifier && (commandText === (hold.replyTooLong ? "修改回复" : hold.repair ? "继续补证" : "重试复核") || (!hold.repair&&!hold.replyTooLong&&commandText==="重新校验原稿")));
                if (!retry || hold.session !== t.workSession || hold.revision !== (t.revision || 0)) {
                  await this.discardUnverifiedDraft(t);
                  return await applySupplementToTask(t, answerText);
                }
                // The original offer is no longer an acceptance capability. An
                // explicit technical retry can instead use the private immutable
                // version and its own archived attachment bytes.
                const retryActor = audit?.source === "ui_control" && !owner.token ? audit.actorId : undefined;
                const retryVersion = !hold.repair && !hold.replyTooLong && !hold.verifier && hold.versionId &&
                  retryActor && (retryActor === s.ownerId || retryActor === taskConversationUser(t, s.ownerId))
                  ? await readReviewRetryProposal(this.store, this.employeeId, t, hold.versionId) : undefined;
                const retryPrinciples = retryVersion
                  ? effectiveWorkPrinciples(await getWorkPrinciples(this.store, s.ownerId), s.instruction) : "";
                const previousRetry=await this.store.object<ReviewRetryPointer>(REVIEW_RETRY_KIND,t.id);
                const sameRetry=previousRetry && previousRetry.employee===this.employeeId &&
                  previousRetry.owner===s.ownerId && previousRetry.session===t.workSession &&
                  previousRetry.revision===(t.revision || 0) && previousRetry.version===hold.versionId;
                const validRetry=retryVersion && await partialFence(this.store,this.employeeId,s.ownerId,t,retryPrinciples,
                  retryVersion.refs,sameRetry ? previousRetry.echo : undefined)===(sameRetry ? previousRetry.fence : retryVersion.fence);
                await this.store.remove(REVIEW_RETRY_KIND, t.id);
                await this.discardUnverifiedDraft(t);
                if (hold.repair && !hold.replyTooLong && !t.deliveryObjection && hold.versionId && t.deliveryReviewStatus!=="host_gaps") {
                  const history = await readDeliveryVersion(this.store, this.employeeId, t, hold.versionId);
                  if (history && "missing" in history && history.missing?.length)
                    t.deliveryObjection = { session: hold.session, revision: hold.revision, cycle: t.cycleBoundarySeq || 0, missing: history.missing };
                }
                // This is a retry, not a scope amendment or a new partial-delivery decision.
                const refs = hold.refs.length ? "上次正文 deliverableRefs=" + JSON.stringify(hold.refs) + "。" : "";
                addReviewReminder(t, refs + (hold.verifier
                  ? "仅重新请求上次中断的实现方案核对，沿用当前规划和工作区，不重复执行写入或已完成的操作。验证通过后仍须宿主事实检查。"
                  : hold.replyTooLong
                  ? "只压缩正文和摘要，重新引用修改后的正文。保留原始回执，不重复查询、推送或写入。"
                  : hold.repair
                  ? "用户要求继续补证。仅核查上次 task_complete 退回的缺口，修正无依据的结论，不重做已完成的操作。"
                  : "用户要求重新校验原稿。复用上次的交付内容和证据，直接重提 task_complete，不要重做已完成的操作。"));
                if (!hold.repair && !hold.replyTooLong && !hold.verifier && retryActor && hold.versionId && t.workSession &&
                    (retryActor===s.ownerId || retryActor===taskConversationUser(t,s.ownerId)) &&
                    t.deliveryVersions?.some(v=>v.id===hold.versionId && v.status==="unavailable")) {
                  const echo={after:await this.store.lastSeq(t.workSession),answer:t.answer || ""};
                  const refs=retryVersion?.refs || hold.refs;
                  // Legacy or stale archives cannot silently substitute a new
                  // report with review disabled. A review-enabled run can still
                  // submit a freshly reviewed version, or the user can supplement.
                  const fence=validRetry ? await partialFence(this.store,this.employeeId,s.ownerId,t,retryPrinciples,refs,echo) : undefined;
                  await this.store.save(REVIEW_RETRY_KIND,t.id,{
                    employee:this.employeeId,owner:s.ownerId,actor:retryActor,task:t.id,session:t.workSession,
                    version:hold.versionId,revision:t.revision || 0,cycle:t.cycleBoundarySeq || 0,fence:fence || "",refs,echo,
                  } satisfies ReviewRetryPointer);
                }
                t.waiting = "";
                t.status = "queued";
                t.nextCheckAt = 0;
                if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, Date.now());
                this.note(s, t, "answer", owner.name || "用户", answerText);
                chatReply = { text: answerText, taskId: t.id, assistChoice: chosen?.receipt, noticeId, question };
                break;
              }
              if(draftContinuation){
                t.answer=reviewAnswer(t);
                delete t.reviewReminder;
                addReviewReminder(t,`用户选择继续完成剩余工作，需求和授权未变。先检查已有草稿 #${t.closeoutDraft!.seq} 与实际工作区状态，沿用原会话完成：${draftContinuation.steps.join("；")}。保留已完成项，不重复外部操作或扩大授权；必要时向用户提问。完成并核实后再交付，不将这次回复解释为接受部分交付。`);
                this.clearRecovery(t);clearTurnNudges(t);
                delete t.waitingAssist;t.settlePreferred=false;t.waiting="";
                t.status="queued";t.nextCheckAt=0;
                this.note(s,t,"answer",owner.name||"用户",CONTINUE_DRAFT);
                chatReply={text:CONTINUE_DRAFT,taskId:t.id,noticeId,question};
                break;
              }
              // Only the direct owner's reply to this exact blocked repair can
              // end its retries. It changes neither the plan nor the work grant.
              const repair = t.rsi?.kind === "work" && t.rsi.repair;
              if (repair && !paused && !decisionPrompt && !chosen && !t.waitingAssist && !t.group && !owner.token &&
                  !!s.ownerId && audit?.actorId === s.ownerId && !audit.groupId &&
                  (audit.source === "ui_control" || (audit.source === "model_chat" && audit.canStopReview)) &&
                  t.workSession && repair.session === t.workSession && repair.revision === (t.revision || 0) &&
                  (t.waiting === rsiBlockedQuestion(repair.gaps) || t.waiting === rsiBlockedQuestion(repair.gaps) + rsiSkipHint) &&
                  skipRecheck.test(answerText)) {
                repair.closeout = true;
                this.clearRecovery(t);
                clearTurnNudges(t);
                t.answer = [reviewAnswer(t), "归属者已选择跳过本次补验，保留未验证项并按当前证据部分交付。"].filter(Boolean).join("\n");
                t.waiting = "";
                t.status = "queued";
                t.nextCheckAt = 0;
                this.note(s, t, "answer", owner.name || "用户", answerText);
                chatReply = { text: answerText, taskId: t.id, noticeId, question };
                break;
              }
              // An exact host closeout action is a retry, not a new requirement.
              // No approval or waiver is inferred. Keep alignment, design, evidence and host checks.
              const oldCloseout = t.status === "waiting" && !decisionPrompt && t.recovery?.exhausted && t.waiting?.endsWith(SETTLE_CHOICE) &&
                (commandText === "1" || commandText === LEGACY_ACCEPT);
              const legacyRecoveryReview=hostRecovery&&!chosen&&["1",LEGACY_ACCEPT,RECOVERY_REVIEW].some(value=>value===commandText);
              const reviewRecovery=!!(legacyRecoveryReview||recoveryChoice&&recoveryOffer&&chosen?.single?.value===RECOVERY_REVIEW);
              if(reviewRecovery)assert(recoveryOffer?.refs?.length&&recoveryOffer.bodyDigest,"暂无可核对的报告，请补充下一步");
              const retryDraft = !decisionPrompt && t.closeoutDraft && t.closeoutDraft.session === t.workSession &&
                t.closeoutDraft.revision === (t.revision || 0) && commandText === REVIEW_EXISTING;
              if ((oldCloseout || retryDraft || reviewRecovery) && t.workSession && !t.supplementPending &&
                  (await this.store.session(t.workSession)).asyncCoordinator) {
                const draft = await this.partialReport(t);
                if(reviewRecovery)assert(draft?.text&&draft.refs?.length&&JSON.stringify(draft.refs)===JSON.stringify(recoveryOffer!.refs),
                  "已有正文已变化或不可核对，请刷新原任务");
                const refs = draft?.refs?.length ? "已有正文编号 " + JSON.stringify(draft.refs) + "。" : "";
                t.answer = reviewAnswer(t);
                delete t.reviewReminder;
                addReviewReminder(t, "用户选择核对现有结果并交付，需求未变。沿用既有方案，不重做外部操作。"+refs+
                  "保留已写出的详细报告与截图，注明未核实项，使用现有回执提交 task_complete。仅在缺少必要校验时补充最小只读核验。");
                this.clearRecovery(t);
                clearTurnNudges(t);
                delete t.waitingAssist;
                t.settlePreferred = true;
                t.waiting = "";
                t.status = "queued";
                t.nextCheckAt = 0;
                if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, Date.now());
                this.note(s, t, "answer", owner.name || "用户", answerText);
                chatReply = { text: answerText, taskId: t.id, assistChoice: chosen?.receipt, noticeId, question };
                break;
              }
              if(reviewRecovery)throw Error("原执行会话已变化，不能核对已有结果");
              if(hostRecovery)this.clearRecovery(t);
              clearTurnNudges(t);
              const unfinished = unfinishedSteps(t.plan);
              const choseSettle = commandText === "1" && !!t.waiting?.includes(SETTLE_CHOICE);
              const settleAccepted = choseSettle && unfinished.length > 0 && t.waiting.includes(unfinishedText(unfinished));
              const assistPartialOpt = choseSettle ? undefined : chosen
                ? (chosen.single?.partialDelivery && !chosen.single.needsDetail ? chosen.single : undefined)
                : matchPartialDeliveryOption(t.waitingAssist, answerText);
              const assistPartialSteps = assistPartialOpt?.waiveSteps?.length &&
                assistPartialOpt.waiveSteps.every((step) => t.waiting?.includes(step) || t.waiting?.includes(formatUserFacingPhaseAuditStep(step)))
                ? assistPartialOpt.waiveSteps.map((content, index) => ({ index: index + 1, content }))
                : [];
              const chosePartial = choseSettle || !!assistPartialOpt;
              if (chosePartial && t.workSession && (await this.store.session(t.workSession).catch(() => undefined))?.asyncCoordinator)
                throw Error(PARTIAL_REVIEW_REQUIRED);
              const approvedSteps = settleAccepted ? unfinished : assistPartialSteps;
              t.revision = (t.revision || 0) + 1;
              delete t.hostAcceptance;
              if(audit?.source==="model_chat"&&audit.requirementSource&&audit.actorId&&s.ownerId&&!owner.token&&!chosePartial)
                await bindRequirementAttachmentInput(this.store,t,this.employeeId,s.ownerId,audit.actorId,audit.requirementSource);
              if((audit?.source==="ui_control"||audit?.source==="model_chat"&&audit.canStopReview&&a.text===answerText)&&
                audit.actorId&&s.ownerId&&!owner.token&&!chosePartial){
                const captured=await captureTaskRequirementInput(this.store,t,{employeeId:this.employeeId,ownerId:s.ownerId,actorId:audit.actorId,text:answerText,kind:"supplement",timeline:audit.source==="ui_control"?{control:true}:audit.requirementSource?{source:audit.requirementSource}:undefined});
                if(captured)await indexMatterClarification(this.store,this.employeeId,s.ownerId,t,{...captured,answerNotice:taskNoticeId(this.employeeId,t,"waiting")});
              }
              if (!decisionPrompt && t.gateProgress) {
                const answeredAt = Date.now();
                const planRows = Array.isArray(t.plan) ? (t.plan as Obj[]) : [];
                for (const [stepKey, entry] of Object.entries(t.gateProgress)) {
                  if (!entry) continue;
                  const stepNum = Number(stepKey);
                  if (!Number.isSafeInteger(stepNum) || stepNum < 1) continue;
                  const ready = isGateStepReadyForUserSignal(planRows, stepNum, entry.gate);
                  if (ready) {
                    if (entry.gate === "user_confirm") {
                      entry.confirmed = true;
                      entry.confirmedAt = answeredAt;
                    }
                  } else {
                    // Prevent an earlier unrelated task_ask_user answer from leaking into a future gate via t.revision.
                    entry.armedRevision = t.revision;
                  }
                }
              }
              if (t.pendingGitDivergence) {
                const ackList = Array.isArray(t.acknowledgedGitDivergences) ? [...t.acknowledgedGitDivergences] : [];
                const fp = t.pendingGitDivergence.fingerprint;
                if (fp && !ackList.some((x) => x.fingerprint === fp && x.revision === t.revision)) {
                  ackList.push({ fingerprint: fp, revision: t.revision, at: Date.now() });
                }
                t.acknowledgedGitDivergences = ackList.slice(-ACK_DIVERGENCES_MAX);
                delete t.pendingGitDivergence;
              }
              delete t.approvedPartial;
              delete t.deliverableNeeded;
              delete t.lastUnmet;
              delete t.lastUnmetGuard;
              if (chosePartial) {
                if (approvedSteps.length) {
                  t.approvedPartial = partialKey(t, approvedSteps);
                  if (t.plan?.length && (t.planRevision || 0) === t.revision - 1) t.planRevision = t.revision;
                }
                t.settlePreferred = true;
              } else {
                t.settlePreferred = false;
              }
              const reviewing = await interimEnabled(this.store, t, this.employeeId);
              const response = `你问：${decisionPrompt || t.waiting}\n${owner.name || "用户"}答：${reviewing ? answerText : clip(answerText, 8000)}`;
              // A clarification is an amendment. Do not overwrite earlier user constraints
              // or turn a transient host retry reminder into part of the request.
              const prior = reviewing || t.approvedPartial || t.scheduleTemplateId ? reviewAnswer(t) : "";
              t.answer = (prior ? prior + "\n" : "") + response;
              delete t.reviewReminder;
              if (t.approvedPartial) {
                t.answer += "\n用户已接受展示的部分交付范围。保留未覆盖说明并提交现有正文，不要重复询问。";
              } else t.lastSupplement = undefined;
              t.waiting = "";
              delete t.waitingAssist;
              delete t.waitStreak;
              delete t.waitYieldToNextCycle;
              t.status = "queued";
              t.nextCheckAt = 0;
              if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, Date.now());
              this.note(s, t, "answer", owner.name || "用户", answerText);
              chatReply = { text: answerText, taskId: t.id, assistChoice: chosen?.receipt, noticeId, question };
              break;
            }
            case "approve":
              assert(t.status === "approval", "Task not awaiting approval");
              if (a.approved === true && t.partialDelivery && !isRiskPartial(t) &&
                  (t.partialOfferVersion || await this.partialReviewRequired(t)))
                throw Error(t.partialOfferVersion ? "请在任务详情确认指定的已复核版本；普通审批不能接受部分交付。" : PARTIAL_REVIEW_REQUIRED);
              if (t.partialOfferVersion) {
                const actor = audit?.actorId;
                assert(!owner.token && audit?.source === "ui_control" && !!actor &&
                  (sharedControl || actor === s.ownerId || (audit.canStopReview && t.group?.requester.kind === "user" && t.group.requester.id === actor)),
                  "只有任务发起人或负责人的归属用户可以继续原任务");
                assert(sharedControl || !t.group || audit.groupId === t.group.groupId, "请在原群聊操作这个部分交付版本");
                assert(a.text === t.partialOfferVersion, PARTIAL_OFFER_STALE);
                await this.discardPartialOffer(t);
              }
              delete t.lastUnmet;
              delete t.lastUnmetGuard;
              if (a.approved === true) {
                const acceptingPartial = !!t.partialDelivery;
                const isPlainUserApproval = !acceptingPartial && !t.pendingActionApproval;
                if (t.partialDelivery) t.approvedPartial = t.partialDelivery;
                delete t.partialReportRefs; delete t.partialReportSource;
                delete t.partialDelivery;
                if (isPlainUserApproval && t.gateProgress) {
                  const confirmedAt = Date.now();
                  const planRows = Array.isArray(t.plan) ? (t.plan as Obj[]) : [];
                  for (const [stepKey, entry] of Object.entries(t.gateProgress)) {
                    if (!entry || entry.gate !== "user_confirm") continue;
                    const stepNum = Number(stepKey);
                    if (!Number.isSafeInteger(stepNum) || stepNum < 1) continue;
                    if (isGateStepReadyForUserSignal(planRows, stepNum, "user_confirm")) {
                      entry.confirmed = true;
                      entry.confirmedAt = confirmedAt;
                    }
                  }
                }
                if (t.pendingActionApproval) {
                  const nowApproved = Date.now();
                  const rev = t.revision || 0;
                  t.approvedActions ||= [];
                  for (const fp of t.pendingActionApproval.fingerprints) {
                    if (!t.approvedActions.some((g) => !g.used && g.fingerprint === fp && g.revision === rev)) {
                      t.approvedActions.push({ fingerprint: fp, revision: rev, approvedAt: nowApproved });
                    }
                  }
                  if (t.pendingActionApproval.kind === "branch_divergence_conflict") {
                    const ackList = Array.isArray(t.acknowledgedGitDivergences) ? [...t.acknowledgedGitDivergences] : [];
                    for (const fp of t.pendingActionApproval.fingerprints) {
                      if (!ackList.some((x) => x.fingerprint === fp && x.revision === rev)) {
                        ackList.push({ fingerprint: fp, revision: rev, at: nowApproved });
                      }
                    }
                    t.acknowledgedGitDivergences = ackList.slice(-ACK_DIVERGENCES_MAX);
                    delete t.pendingGitDivergence;
                  }
                  delete t.pendingActionApproval;
                }
                if (acceptingPartial) {
                  t.answer = [reviewAnswer(t), "用户已接受以下部分交付，请直接提交并保留限制说明，不要重复询问。\n" + t.approval].filter(Boolean).join("\n");
                  delete t.reviewReminder;
                } else {
                  await recordDecision(t, "用户仅批准以下操作：" + t.approval);
                  t.lastSupplement = undefined;
                }
                t.approval = "";
                t.status = "queued";
                t.nextCheckAt = 0;
                delete t.waitStreak;
                delete t.waitYieldToNextCycle;
                this.note(s, t, "approve", owner.name || "用户", t.answer!);
                chatReply = { text: "已批准执行", taskId: t.id };
              } else if (t.pendingActionApproval) {
                const rejectedAction = t.pendingActionApproval;
                const rejectedApprovalText = [t.approval, rejectedAction.summary, rejectedAction.command].filter(Boolean).join("\n");
                delete t.pendingActionApproval;
                t.approval = "";
                t.status = "queued";
                t.nextCheckAt = 0;
                delete t.waitStreak;
                delete t.waitYieldToNextCycle;
                await recordDecision(t,
                  `交代人拒绝了该高危 Git 操作（actionId=${rejectedAction.actionId}，${rejectedAction.summary}）；禁止重试或变相绕过该操作。请在不改写历史/不强推/不丢弃未提交改动的前提下选择安全替代方案（如改用全新分支名、保留现有分支或向用户说明），并保持原任务要求不变。`);
                this.note(s, t, "answer", owner.name || "用户", t.answer);
                chatReply = { text: "拒绝该高危操作，请使用安全替代方案继续原任务", taskId: t.id };
                const nowReject = Date.now();
                const tainted = taintMemoriesByTask(s.memories as MemoryRecord[], t.id, ["unapproved_destructive_op"], nowReject);
                const penalized = penalizeRecalledMemories(
                  s.memories as MemoryRecord[],
                  t.recalledMemoryIds || [],
                  "rejection",
                  nowReject,
                  rejectedApprovalText,
                );
                if (tainted.changed || penalized.changed) {
                  this.store.afterCommit(() => this.auditor?.scheduleEmployeeAudit(this.employeeId));
                }
              } else if (t.partialDelivery) {
                delete t.partialDelivery;
                delete t.approvedPartial;
                t.revision = (t.revision || 0) + 1;
                t.settlePreferred = false;
                t.approval = "";
                t.status = "queued";
                t.nextCheckAt = 0;
                delete t.waitStreak;
                delete t.waitYieldToNextCycle;
                await recordDecision(t, "交代人拒绝部分交付；原任务仍需完成，将未完成步骤恢复为 pending 并继续，确实受阻才请求补充。");
                this.note(s, t, "answer", owner.name || "用户", t.answer);
                chatReply = { text: "不接受部分交付，请继续原任务", taskId: t.id };
              } else {
                const rejectedApprovalText = String(t.approval || "");
                clearActionApprovalState(t);
                t.status = "cancelled";
                t.result = "审批被驳回";
                t.finishedAt = Date.now();
                if(approvalNotice)chatReply={text:"已驳回审批",taskId:t.id};
                const penalized = penalizeRecalledMemories(
                  s.memories as MemoryRecord[],
                  t.recalledMemoryIds || [],
                  "rejection",
                  t.finishedAt,
                  rejectedApprovalText,
                );
                if (penalized.changed) {
                  this.store.afterCommit(() => this.auditor?.scheduleEmployeeAudit(this.employeeId));
                }
                this.clearBackgroundWait(t);
                const rejectSessions = [...new Set([t.workSession, t.computerSession].filter((v): v is string => typeof v === "string" && !!v))];
                this.store.afterCommit(() => {
                  this.releaseWorkspace(t.id, false, undefined, true);
                  if (rejectSessions.length) void this.runtime.cleanupTaskBackground?.(rejectSessions);
                });
              }
              if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, Date.now());
              break;
            case "resume":
              if (t.status === "stopped" && !isScheduleTemplate(t)) {
                assert(false, "已停止的任务不可原地恢复；如需继续或重新做，请用 employee_task_create(parentTaskId=..., relation='retry') 在任务链下开分支重做。");
              }
              assert(
                ["stopped", "failed"].includes(t.status),
                "Only stopped/failed tasks may continue",
              );
              if (isScheduleTemplate(t) && !isLegacyInFlightCycle(t)) {
                if (t.schedule?.repeat?.kind === "interval") {
                  assert(
                    Number.isInteger(t.schedule.repeat.everyMinutes) &&
                      t.schedule.repeat.everyMinutes >= MIN_SCHEDULE_INTERVAL_MINUTES,
                    `间隔分钟数最低不能低于 ${MIN_SCHEDULE_INTERVAL_MINUTES} 分钟，请先编辑该定时任务调整间隔后再启用`,
                  );
                }
                const now = Date.now();
                const beforeSnap = scheduleAuditSnapshot(t);
                const upcoming = nextRepeatDue(t.schedule!.repeat!, now);
                assert(upcoming !== null, "该重复规则的生效日期范围已结束，请延长结束日期后再启用");
                this.clearRecovery(t);
                t.schedule!.dueAt = upcoming;
                delete t.schedule!.queuedFire;
                t.status = "deferred";
                t.nextCheckAt = upcoming;
                t.finishedAt = 0;
                delete t.waitStreak;
                delete t.waitYieldToNextCycle;
                appendScheduleAudit(t, {
                  at: now,
                  source: audit?.source || "ui_control",
                  action: "resume",
                  actorId: audit?.actorId || owner.token || undefined,
                  actorName: audit?.actorName || owner.name || undefined,
                  sessionId: audit?.sessionId,
                  before: beforeSnap,
                  after: scheduleAuditSnapshot(t),
                  note: "重新启用定时模板",
                });
                break;
              }
              if (t.scheduleTemplateId) {
                const existingActive = this.activeChildOf(s, t.scheduleTemplateId);
                assert(!existingActive || existingActive.id === t.id, "所属定时模板已有正在执行的子任务，请等待其结束后再恢复");
              }
              const interrupted = await resumeInterruptedVerification(this.store, this.employeeId, t);
              this.clearRecovery(t);
              t.status = "queued";
              t.nextCheckAt = 0;
              t.finishedAt = 0;
              delete t.waitStreak;
              delete t.waitYieldToNextCycle;
              if (interrupted) {
                t.answer = interrupted.answer;
                t.answer = reviewAnswer(t);
                delete t.reviewReminder;
                addReviewReminder(t, "系统恢复指令：沿用已保存的实现方案 v" + interrupted.revision +
                  "。上次中断发生在验证器，忽略后续失败的规划请求。不要重新规划或重复执行已完成的操作。直接重提 task_complete 或调用 consult(role=\"verifier\") 核对当前代码，仍须独立审计。");
                delete t.result;
              } else await recordDecision(t, continuationNote(t.result || ""));
              if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, Date.now());
              break;
            case "annotate":
            case "redispatch": {
              assert(
                reviewFollowUp || a.confirmed === true,
                "Explicit confirmation required to redispatch as a NEW task",
              );
              const relation: TaskEdgeKind = reviewFollowUp
                ? (t.status === "done" ? "follow_up" : "retry")
                : ["follow_up", "retry", "fork", "subtask"].includes(a.relation)
                  ? a.relation
                  : t.status === "done" ? "follow_up" : "retry";
              const chainMeta = this.attachToChain(s, t, relation, reviewFollowUp ? undefined : a.branchLabel);
              const base = chainMeta.parentId ? s.tasks.find((item) => item.id === chainMeta.parentId) : undefined;
              const bound = reviewFollowUp && t.execution
                ? { execution: { ...t.execution }, cwd: t.cwd }
                : this.bindExecution(s);
              const nextText = reviewFollowUp || (typeof a.text === "string" && a.text.trim() ? a.text.trim() : t.text);
              const copyId = id("t");
              const workspace = this.resolveTaskWorkspace(s, {
                taskId: copyId,
                execution: bound.execution,
                source: t,
                base,
                boundCwd: bound.cwd,
              });
              const copy: Task = {
                id: copyId,
                creatorId: taskCreator(t, s.ownerId), tag: t.tag,
                text: nextText,
                ...(reviewFollowUp && t.deviceOnly ? { deviceOnly: true } : {}),
                status: "queued",
                profile: t.profile,
                ...(relation === "retry" && t.workKind && { workKind: t.workKind }),
                cwd: workspace.cwd,
                ...(workspace.workspaceId ? { workspaceId: workspace.workspaceId } : {}),
                owner: t.owner,
                employeeId: this.employeeId,
                execution: bound.execution,
                createdAt: Date.now(),
                plan: [],
                progress: [],
                group: t.group ? clone(t.group) : undefined,
                origin: t.id,
                ...chainMeta,
              };
              if(audit?.source==="ui_control")await matterForRedispatch(this.store,this.employeeId,s.ownerId,copy,t,audit.actorId);
              s.tasks.push(copy);
              return {
                id: copy.id,
                ...Object.fromEntries(Object.entries({
                  chainId: copy.chainId,
                  chainSeq: copy.chainSeq,
                  parentId: copy.parentId,
                  edgeKind: copy.edgeKind,
                  retryOf: copy.retryOf,
                }).filter(([, v]) => v !== undefined)),
              };
            }
            case "rename_chain": {
              const chainTitle = this.syncChainTitle(s, t, a.chainTitle ?? a.text);
              return { ok: true, ...(t.chainId ? { chainId: t.chainId } : {}), chainTitle };
            }
            case "remove": {
              assert(ended(t.status), "Only ended task records may be deleted");
              this.retireRsiScope(s, t, Date.now());
              await this.archiveRsiTurn(t);
              if (isScheduleTemplate(t)) {
                assert(!this.activeChildOf(s, t.id), "定时任务仍有活跃子执行，请先停止后再删除");
              }
              const removedCwd = t.cwd;
              const ownerId = s.ownerId;
              const removedTasks = isScheduleTemplate(t)
                ? s.tasks.filter((v) => v.id === t.id || (!t.rsi && v.scheduleTemplateId === t.id))
                : [t];
              await archiveTasks(this.store, this.employeeId, s, removedTasks);
              const removedSet = new Set(removedTasks.map((v) => v.id));
              s.tasks = s.tasks.filter((v) => !removedSet.has(v.id));
              if (isScheduleTemplate(t)) {
                await this.store.remove(TASK_BRIEF_KIND, templateBriefKey(t.id)).catch(() => {});
              }
              cleanupChain = { ownerId, cwd: removedCwd, remaining: [...s.tasks] };
              const contextCuts = await retireTaskHistory(this.store, this.employeeId, removedTasks, s.chatSession, s.tasks);
              for (const rem of removedTasks) {
                await this.discardPartialOffer(rem);
                await this.discardUnverifiedDraft(rem);
                await removeTaskPreviews(this.store, this.employeeId, rem.id);
                await this.store.files.remove(this.store.files.task(this.employeeId, rem.id), ownerId);
              }
              const removedIds = [...removedSet];
              this.store.afterCommit(() => {
                this.runtime.discardTaskContext?.(contextCuts);
                for (const rid of removedIds) this.runtime.taskFinished?.(rid);
              });
              break;
            }
            default:
              throw Error("Unknown task control");
          }
          if(approvalNotice&&chatReply?.taskId===approvalNotice.id&&!chatReply.noticeId){
            chatReply.noticeId=approvalNotice.noticeId;
          }
          return { ok: true };
        });
      }
    } finally {
      for (const tid of preMarkedStopIds) this.unmarkStoppingTask(tid);
      releaseCleanup?.();
    }
    if (cleanupChain) {
      await this.removeUnreferencedChainDir(cleanupChain.ownerId, cleanupChain.cwd, cleanupChain.remaining);
    }
    const steered = pendingSteer.current;
    if (steered && this.runtime.steer && this.runtime.isRunning(steered.session)) {
      try {
        this.runtime.steer(steered.session, { role: "user", text: steered.text, taskInput: { answer: steered.answer } });
      } catch { /* the run ended; supplementPending stays set and the next task run injects it */ }
    }
    if (a.action === "stop" || stoppedIds.length) {
      const task = await this.findTask(a.id);
      assert(task, "Task not found");
      const watchIds = stoppedIds.length ? [...new Set(stoppedIds)] : [task.id];
      const watchedTasks = (await Promise.all(watchIds.map((tid) => this.findTask(tid)))).filter((x): x is Task => Boolean(x));
      const sessions = watchedTasks.flatMap((wt) => [this.busy.get(wt.id)?.session, wt.workSession, wt.computerSession]).filter(Boolean);
      const stopped = () =>
        !watchIds.some((tid) => this.busy.has(tid)) &&
        !sessions.some((session) => this.runtime.isRunning(session)) &&
        ![...(this.root || this).writers.values()].some((lease) => watchIds.includes(lease.taskId) && lease.until);
      const idle = stopped();
      const deadline = Date.now() + 250;
      while (!stopped() && Date.now() < deadline) await sleep(15);
      const current = await this.findTask(a.id);
      assert(current, "Task not found");
      const executionStopped = stopped() && ended(current.status);
      // 停在两步之间才做文件检查点。这一轮还在跑就被打断时，不把写到一半的结果当成已确认基线。
      // Run fire-and-forget in background so stopping a local-agent task never hangs HTTP 200 on slow file scans.
      if (idle && executionStopped && current.status === "stopped" && this.runtime.checkpointWorkspace) {
        void Promise.resolve(this.runtime.checkpointWorkspace(this.employeeId, task.id)).catch((err) => {
          console.warn(`[Vega] 停止任务 ${task.id} 后后台工作区检查点失败：`, err);
        });
      }
      const childHint = current.scheduleTemplateId
        ? `（仅停止了本次执行；周期定时模板 ${current.scheduleTemplateId} 仍处于启用状态，如需暂停后续周期请停止该模板。）`
        : "";
      return {
        ...value,
        id: task.id,
        status: !executionStopped && current.status === "stopped" ? "stopping" : current.status,
        executionStopped,
        next: (executionStopped ? "任务执行已结束；已提交的外部作业或已发生的操作不代表已撤销，不能承诺回滚" : "停止请求已发出，但当前尚不能确认执行已结束；不能宣称已经停止，也不要循环查询") + childHint,
      };
    }
    // A reply typed in the chat window is already visible there; only replies made elsewhere (task detail, work panel) are echoed as a quoted bubble.
    if (chatReply && echoChatReply) {
      try {
        const profile = await this.profile();
        if (audit?.actorId && audit.actorId !== profile.ownerId) {
          profile.chatSession = (await getShare(this.store, profile))?.members.find(m => m.userId === audit.actorId && m.access === "use")?.session;
        }
        const { taskId, noticeId, question } = chatReply;
        // Queuing can immediately produce a newer delivery. Quote the answered question,
        // not a later card for the task. Old notices carry only the waiting text + task id.
        const delivery = profile.chatSession && noticeId
          ? await this.store.findMessage(profile.chatSession, "$.taskNoticeId", noticeId)
            ?? (question ? await this.store.findMessage(profile.chatSession, "$.delivery", true, m =>
              !m.taskNoticeId && m.role === "assistant" && !!m.tasks?.some(t => t.id === taskId && t.status === "waiting") &&
              !!m.text?.includes(question)) : undefined)
          : await this.latestTaskDelivery(profile.chatSession, taskId);
        if (await this.appendChatReply(profile.chatSession, delivery, chatReply.text, chatReply.assistChoice))
          this.runtime.emit("employee_changed", { employeeId: this.employeeId });
      } catch (e) {
        console.warn("[Vega] 回显任务答复到聊天区失败：", e);
      }
    }
    return value;
  }
  /** 用户在对话里说清了时刻或周期时记下，到点由现有调度器续做同一条。认不出就什么都不建。 */
  async acceptUserSchedule(
    text: string,
    now = Date.now(),
    byOwner = true,
    opts?: { taskTag?: string; groupId?: string; group?: TaskGroup; actorId?: string; actorName?: string; sessionId?: string },
  ) {
    const event = explicitScheduleEvent(text, now);
    if (!event) return;
    if ((await this.profile()).sleeping) return;
    if (!byOwner && event.schedule) event.schedule.byOwner = false;
    const rawIdentity = event.item.id;
    if (opts?.groupId) {
      event.item = { kind: "schedule", id: `g:${opts.groupId}:${rawIdentity}` };
      event.id = `schedule:${event.item.id}:${event.schedule!.dueAt}`;
    } else if (!byOwner) {
      event.item = { kind: "schedule", id: `guest:${rawIdentity}` };
      event.id = `schedule:${event.item.id}:${event.schedule!.dueAt}`;
    }
    return this.intake(event, now, {
      rawIdentity,
      taskTag: opts?.taskTag,
      groupId: opts?.groupId,
      group: opts?.group,
      actorId: opts?.actorId,
      actorName: opts?.actorName,
      sessionId: opts?.sessionId,
    });
  }
  private async loadScheduleData(startMs: number, endMs: number): Promise<{ tasks: Task[]; runs: ScheduleRunLike[] }> {
    await this.profile();
    const scheduledRows = await this.store.employeeScheduledTasks(this.employeeId);
    const tasks = scheduledRows.map((row) => JSON.parse(row.data) as Task).filter(t => !t.rsi);
    const scheduledIds = tasks.map((task) => task.id);
    const [runs, childRows] = startMs < endMs
      ? await Promise.all([
          this.store.employeeScheduleRuns(this.employeeId, scheduledIds, startMs, endMs) as Promise<ScheduleRunLike[]>,
          this.store.employeeScheduleChildrenInRange(this.employeeId, scheduledIds, startMs, endMs),
        ])
      : [[], []];
    const known = new Set(scheduledIds);
    for (const row of childRows) {
      if (known.has(row.id)) continue;
      known.add(row.id);
      tasks.push(JSON.parse(row.data) as Task);
    }
    const missingIds = [...new Set(runs.map((run) => run.taskId).filter((id) => Boolean(id) && !known.has(id)))];
    if (missingIds.length) {
      const extra = await this.store.employeeTasksByIds(missingIds);
      for (const taskId of missingIds) {
        const found = extra.get(taskId);
        if (found && found.employee === this.employeeId) tasks.push(found.task as Task);
      }
    }
    return { tasks, runs };
  }
  /** 日历月视图轻量摘要：仅返回日期范围内的计数与状态标记，不展开各日详情。 */
  async scheduleSummary(opts: { month?: string; from?: string; to?: string } = {}, now = Date.now()) {
    let from = opts.from || "", to = opts.to || "";
    if (!from || !to) {
      const parsed = parseMonthKey(opts.month || beijingMonthKey(now));
      assert(parsed, "无效的月份格式，应为 YYYY-MM");
      const grid = buildMonthGrid(parsed.year, parsed.month);
      from = grid[0].dateKey;
      to = grid[grid.length - 1].dateKey;
    } else {
      assert(parseDateKey(from) && parseDateKey(to), "无效的日期格式，应为 YYYY-MM-DD");
    }
    const fromRange = beijingDayRange(from)!;
    const toRange = beijingDayRange(to)!;
    const { tasks, runs } = fromRange.start <= toRange.start
      ? await this.loadScheduleData(fromRange.start, toRange.end)
      : await this.loadScheduleData(0, 0);
    return summarizeScheduleRange(tasks, runs, from, to);
  }
  /** 单日定时会话详情：按需只计算并返回所选日期的定时会话与执行记录。 */
  async scheduleDay(dateKey: string) {
    const range = beijingDayRange(dateKey);
    assert(range, "无效的日期格式，应为 YYYY-MM-DD");
    const { tasks, runs } = await this.loadScheduleData(range.start, range.end);
    const items = projectScheduleDay(tasks, runs, dateKey);
    return { date: dateKey, items, total: items.length };
  }
  private parseScheduleScopeInput(raw: Obj) {
    let weekdays: number[] | undefined;
    if (Array.isArray(raw.weekdays) && raw.weekdays.length) {
      const clean = [...new Set(raw.weekdays.map(Number))];
      assert(clean.every((d) => Number.isInteger(d) && d >= 0 && d <= 6), "生效星期需为 0–6 的整数");
      clean.sort((a, b) => a - b);
      if (clean.length < 7) weekdays = clean;
    }
    const rawStart = typeof raw.startDate === "string" ? raw.startDate.trim() : "";
    const rawEnd = typeof raw.endDate === "string" ? raw.endDate.trim() : "";
    let startDate: string | undefined;
    let endDate: string | undefined;
    if (rawStart) {
      assert(parseDateKey(rawStart), "生效开始日期格式无效（应为 YYYY-MM-DD）");
      startDate = rawStart;
    }
    if (rawEnd) {
      assert(parseDateKey(rawEnd), "生效结束日期格式无效（应为 YYYY-MM-DD）");
      endDate = rawEnd;
    }
    if (startDate && endDate) {
      assert(endDate >= startDate, "生效结束日期不能早于开始日期");
    }
    return {
      ...(weekdays ? { weekdays } : {}),
      ...(startDate ? { startDate } : {}),
      ...(endDate ? { endDate } : {}),
    };
  }
  private parseScheduleRepeatInput(raw: any): Repeat | undefined {
    if (raw === undefined || raw === null || raw === "") return undefined;
    assert(typeof raw === "object", "无效的重复周期配置");
    if (raw.kind === "none" || raw.kind === "once") return undefined;
    const scope = this.parseScheduleScopeInput(raw);
    if (raw.kind === "daily") {
      const time = parseTimeKey(String(raw.time || ""));
      assert(time, "每日重复需要有效时间（HH:mm）");
      return { kind: "daily", time: time.normalized, ...scope };
    }
    if (raw.kind === "weekly") {
      const time = parseTimeKey(String(raw.time || ""));
      assert(time, "每周重复需要有效时间（HH:mm）");
      const list = scope.weekdays?.length ? scope.weekdays : [Number(raw.weekday)];
      assert(list.length > 0 && list.every((d) => Number.isInteger(d) && d >= 0 && d <= 6), "每周重复请至少选择一个星期");
      return {
        kind: "weekly",
        weekday: list[0],
        ...(list.length > 1 ? { weekdays: list } : {}),
        time: time.normalized,
        ...(scope.startDate ? { startDate: scope.startDate } : {}),
        ...(scope.endDate ? { endDate: scope.endDate } : {}),
      };
    }
    if (raw.kind === "interval") {
      const everyMinutes = Number(raw.everyMinutes);
      assert(
        Number.isInteger(everyMinutes) &&
          everyMinutes >= MIN_SCHEDULE_INTERVAL_MINUTES &&
          everyMinutes <= MAX_SCHEDULE_INTERVAL_MINUTES,
        `间隔分钟数需在 ${MIN_SCHEDULE_INTERVAL_MINUTES}–${MAX_SCHEDULE_INTERVAL_MINUTES} 之间（最低不能低于 ${MIN_SCHEDULE_INTERVAL_MINUTES} 分钟）`,
      );
      const rawWinStart = typeof raw.windowStart === "string" ? raw.windowStart.trim() : "";
      const rawWinEnd = typeof raw.windowEnd === "string" ? raw.windowEnd.trim() : "";
      let windowStart: string | undefined;
      let windowEnd: string | undefined;
      if (rawWinStart) {
        const parsed = parseTimeKey(rawWinStart);
        assert(parsed, "生效开始时段格式无效（应为 HH:mm）");
        windowStart = parsed.normalized;
      }
      if (rawWinEnd) {
        const parsed = parseTimeKey(rawWinEnd);
        assert(parsed, "生效结束时段格式无效（应为 HH:mm）");
        windowEnd = parsed.normalized;
      }
      if (windowStart && windowEnd) {
        assert(windowEnd >= windowStart, "每日生效结束时间不能早于开始时间");
      }
      return {
        kind: "interval",
        everyMinutes,
        ...scope,
        ...(windowStart ? { windowStart } : {}),
        ...(windowEnd ? { windowEnd } : {}),
      };
    }
    assert(false, "不支持的重复周期类型");
  }
  private parseScheduleTimestampInput(a: Obj, requireDateTime = true): number | undefined {
    const rawDate = typeof a.date === "string" ? a.date.trim() : "";
    const rawTime = typeof a.time === "string" ? a.time.trim() : "";
    if (rawDate && rawTime) {
      const d = parseDateKey(rawDate);
      const t = parseTimeKey(rawTime);
      assert(d, "请选择有效日期（YYYY-MM-DD）");
      assert(t, "请选择有效时间（HH:mm）");
      return beijingTimestamp(d.year, d.month - 1, d.day, t.hour, t.minute);
    }
    if (requireDateTime && (a.date !== undefined || a.time !== undefined)) {
      assert(parseDateKey(rawDate), "请选择有效日期（YYYY-MM-DD）");
      assert(parseTimeKey(rawTime), "请选择有效时间（HH:mm）");
    }
    if (a.dueAt !== undefined && a.dueAt !== null) {
      const dueAt = Number(a.dueAt);
      assert(Number.isFinite(dueAt) && dueAt > 0, "无效的触发时间");
      return Math.round(dueAt);
    }
    return undefined;
  }
  private resolveScheduleDueAt(repeat: Repeat | undefined, requestedAt: number | undefined, now: number) {
    if (!repeat) {
      assert(requestedAt !== undefined, "请指定定时触发的日期与时间");
      assert(requestedAt > now, "一次性定时会话的执行时间必须晚于当前时间");
      return requestedAt;
    }
    const anchor = requestedAt !== undefined && requestedAt > now ? requestedAt : now;
    const due = requestedAt !== undefined && requestedAt > now
      ? nextRepeatDue(repeat, anchor, { inclusive: true })
      : nextRepeatDue(repeat, now);
    assert(due !== null, "当前设定的生效日期或时段内已无未来的触发时间，请调整日期或时段");
    return due;
  }
  /** The predecessor is optional and is a display/wait edge only. Do not copy
   * its repo, external approvals, prompt or results into the new authority. */
  private async cadenceOrigin(first:Task|undefined,owner:string,source:Message,dialog:string):Promise<Rsi["handoff"]>{
    if(!first?.matterId||first.rsi||first.schedule||first.dmDispatch?.split||first.creatorId!==owner||!first.chatSource||
      first.chatSource.session!==dialog||!source.seq||first.chatSource.seq>=source.seq)return;
    const previous=await modelHistoryMessage(this.store,dialog,first.chatSource.seq);
    const context=contextualRsiCadence(source.text||"");
    const scopeText=previous?.text?.trim();
    if(!previous||previous.role!=="user"||previous.actorId!==owner||previous.group||previous.newTask||previous.quote||previous.files?.length||previous.images?.length||
       (!cadenceAmends(source.text||"",previous.text||"")&&(!context||!scopeText||scopeText.length>8000||(ended(first.status)&&first.status!=="done"))))return;
    const ref=await bindMatterReply(this.store,this.employeeId,owner,owner,dialog,{anchorTaskId:first.id,matterId:first.matterId});
    if(ref&&(!source.matterReply||ref.proof===source.matterReply.proof&&ref.matterId===source.matterReply.matterId&&ref.anchorTaskId===source.matterReply.anchorTaskId))
      return {matterId:ref.matterId,anchorTaskId:ref.anchorTaskId,proof:ref.proof,session:dialog,sourceSeq:first.chatSource.seq,...(context&&scopeText&&{context:{...context,scopeText}})};
  }
  async selectedCadenceOrigin(source:Message,dialog:string,owner:string):Promise<Rsi["handoff"]>{
    const ref=source.matterReply;
    if(!ref||!source.seq||source.actorId!==owner||source.group||source.newTask||source.quote||source.taskRefs?.length!==1||
      source.taskRefs[0].id!==ref.anchorTaskId||source.taskRefs[0].intent||source.taskRefUnavailable)return;
    const target=await this.findTask(ref.anchorTaskId);
    if(ref.purpose==="rsi_regrant"){
      if(!target?.chatSource||target.chatSource.seq>=source.seq)return;
      const binding=await bindStoppedRsiRegrant(this.store,this.employeeId,owner,owner,dialog,ref,source.text||"");
      if(binding?.proof===ref.proof)return {matterId:binding.matterId,anchorTaskId:binding.anchorTaskId,proof:binding.proof,purpose:"rsi_regrant",session:dialog,sourceSeq:target.chatSource.seq};
      return;
    }
    if(ref.purpose)return;
    return this.cadenceOrigin(target,owner,source,dialog);
  }
  private async cadenceHandoff(s:EmployeeState,source:Message,dialog:string):Promise<Rsi["handoff"]>{
    if(!source.seq||!s.ownerId||source.actorId!==s.ownerId||source.group||source.newTask||source.quote)return;
    if(source.matterReply)return this.selectedCadenceOrigin(source,dialog,s.ownerId);
    if(source.taskRefs?.length)return;
    if(source.topicTaskId&&contextualRsiCadence(source.text||""))
      return this.cadenceOrigin(await this.findTask(source.topicTaskId),s.ownerId,source,dialog);
    const window=await this.store.messagePage(dialog,{before:source.seq,limit:32});
    return this.cadenceOrigin(humanConversationAnchor(window.messages,s.tasks,source,dialog,s.ownerId,false),s.ownerId,source,dialog);
  }
  /** Preflight a contextual cadence before the deterministic chat path
   * accepts it. The writer independently resolves the same binding again. */
  async previewContextualRsi(source:Message,session:string,owner:string){
    if(!contextualRsiCadence(source.text||""))return;
    const s=await this.state({runs:false});
    if(s.ownerId!==owner||!s.rsiEnabled||s.chatSession!==session||!await this.activeSchedulerOwner(owner))return;
    return await this.cadenceHandoff(s,source,session)||(await this.sameAdjacentRsiGrant(s,source,session))?.rsi?.handoff;
  }
  private async sameAdjacentRsiGrant(s:EmployeeState,source:Message,session:string){
    if(!s.ownerId||!source.seq)return;
    const previous=await previousRsiOwnerInput(this.store,session,source.seq,s.ownerId);
    if(!previous?.seq||!s.ownerId||previous.actorId!==s.ownerId||previous.text!==source.text||previous.group||previous.quote||previous.newTask||
      previous.newSession||previous.taskInput||previous.taskRefs?.length||previous.matterReply||previous.files?.length||previous.images?.length)return;
    const stored=await this.store.object<{planId:string}>("rsi-owner-turn",this.rsiScopeKey(s.ownerId,JSON.stringify([this.employeeId,session,previous.seq])));
    const plan=stored&&s.tasks.find(t=>t.id===stored.planId&&t.text===source.text);
    if(!plan?.rsi?.handoff||!currentRsiPlan(plan,plan,s.ownerId,s.instruction)||
      !await currentMatterReply(this.store,this.employeeId,s.ownerId,s.ownerId,session,plan.rsi.handoff))return;
    return plan;
  }
  private receiptWaitKind(anchor: string) { return "rsi-handoff-wait:" + this.employeeId + ":" + anchor; }
  /** A real final publication releases the existing handoff and establishes the
   * genuine first deadline in the same writer transaction. It creates no
   * authority, external operations or new scan. */
  private async wakePublishedHandoffs(anchor: Task, version: string, profile: EmployeeProfile) {
    const kind = this.receiptWaitKind(anchor.id);
    const waiting = await this.store.objects<{plan:string;proof:string}>(kind);
    if (!waiting.length || !profile.ownerId || !await this.activeSchedulerOwner(profile.ownerId)) return;
    for (const wait of waiting) {
      // Re-read exact rows and scope under the plan writer, not just a
      // previously fetched task or the existence of the wake index.
      const plan=await this.findTask(wait.plan);
      if(!plan||plan.rsi?.kind!=="plan")continue;
      await this.updateTask(plan.id,async row=>{
        const live=await this.profile(),origin=row.rsi?.handoff;
        const current=await this.findTask(anchor.id);
        if(!live.rsiEnabled||live.sleeping||live.ownerId!==profile.ownerId||
          !await this.activeSchedulerOwner(live.ownerId)||!current||
          current.workSession!==anchor.workSession||current.matterId!==anchor.matterId||
          current.deliveryQuality==="partial"||current.deliveryVersions?.at(-1)?.id!==version||
          !origin||origin.anchorTaskId!==current.id||origin.matterId!==current.matterId||
          origin.proof!==wait.proof||origin.releasedVersion||row.status!=="deferred"||
          !currentRsiPlan(row,row,live.ownerId,live.instruction)||
          this.isStoppingTask(row.id)||this.isStoppingTask(current.id))return;
        await this.pendingRsiHandoff(row,live.ownerId,Date.now(),version);
      },{notify:true,schedule:true});
    }
  }
  /** Fail closed on removed/reassigned/aborted predecessors. No scan runs
   * before the exact original work has a genuine final saved version. */
  private async pendingRsiHandoff(plan:Task,owner:string,now:number,expectedVersion?:string){
    const origin=plan.rsi?.handoff;
    if(!await this.rsiOriginAllowed(plan,owner))return "closed";
    if(!origin||origin.purpose==="rsi_regrant")return "ready";
    if(origin.releasedVersion){
      const witness=await this.store.object<{proof:string;version:string}>("rsi-handoff-released",plan.id);
      return witness?.proof===origin.proof&&witness.version===origin.releasedVersion?"ready":"closed";
    }
    const prior=await this.store.employeeTask(origin.anchorTaskId);
    if(prior?.employee!==this.employeeId||prior.task.chatSource?.session!==origin.session||prior.task.chatSource.seq!==origin.sourceSeq||
      !await currentMatterReply(this.store,this.employeeId,owner,owner,origin.session,origin))return "closed";
    const source=await modelHistoryMessage(this.store,origin.session,origin.sourceSeq);
    if(source?.actorId!==owner||source.role!=="user"||
       !(origin.context?await validRsiContext(this.store,this.employeeId,owner,plan):
          cadenceAmends(plan.text,source.text||"")))return "closed";
    if(!ended(prior.task.status)){
      // Register interest only when the real scheduler has actually had to
      // wait. Durable and scoped; no polling scan of unrelated plans.
      await this.store.save(this.receiptWaitKind(prior.task.id),plan.id,{plan:plan.id,proof:origin.proof});
      plan.nextCheckAt=plan.schedule!.dueAt=now+60_000;
      delete plan.schedule!.queuedFire;return "wait";
    }
    if(prior.task.status!=="done"||prior.task.deliveryQuality==="partial")return "closed";
    const final=prior.task.deliveryVersions?.at(-1);
    if(!final||expectedVersion&&final.id!==expectedVersion||final.status==="host_partial"||!await publishedHistoryVersionCurrent(this.store,this.employeeId,prior.task,final.id))return "closed";
    await this.store.save("rsi-handoff-released",plan.id,{version:final.id,proof:origin.proof});
    await this.store.remove(this.receiptWaitKind(prior.task.id),plan.id);
    origin.releasedVersion=final.id;
    const interval=contextRsiInterval(plan);
    const finished=prior.task.finishedAt;
    const earliest=interval?Math.max(plan.createdAt,typeof finished==="number"&&Number.isFinite(finished)?finished:now)+interval*60_000:now;
    rsiDeadline(plan,Math.max(earliest,now));delete plan.schedule!.queuedFire;
    return earliest>now?"wait":"ready";
  }
  private async cadenceBinding(s:EmployeeState,owner:string,dialog:string,ref?:MatterReplyRef,onlyPlan?:string){
    if(s.ownerId!==owner||s.chatSession!==dialog||!await this.activeSchedulerOwner(owner))return;
    const session=await this.store.session(dialog).catch(()=>undefined),access=await historyPublicationGrant(this.store,this.employeeId,owner,owner,dialog);
    if(!access||!session||session.ownerId!==owner||session.employeeId!==this.employeeId||session.botUserId||session.taskId||session.groupId||session.phaseRole)return;
    const eligible=[];
    for(const plan of s.tasks){
      if(plan.rsi?.kind!=="plan"||plan.rsi.source!=="chat"||plan.chatSource?.session!==dialog||onlyPlan&&plan.id!==onlyPlan||
        !currentRsiPlan(plan,plan,owner,s.instruction)||this.isStoppingTask(plan.id)||!plan.matterId)continue;
      const target={matterId:plan.rsi.handoff?.matterId||plan.matterId,anchorTaskId:plan.rsi.handoff?.anchorTaskId||plan.id};
      if(ref&&(ref.matterId!==target.matterId||ref.anchorTaskId!==target.anchorTaskId))continue;
      const grant=await readRsiMatterGrant(this.store,this.employeeId,owner,plan);
      if(!grant||!await this.rsiOriginAllowed(plan,owner))continue;
      const source=await modelHistoryMessage(this.store,dialog,plan.chatSource.seq);
      if(!source||source.role!=="user"||source.actorId!==owner||source.group||source.quote||source.text?.trim()!==plan.text)continue;
      const proof=createHash("sha256").update(JSON.stringify(["rsi-cadence",this.employeeId,owner,dialog,plan.id,target,grant.grant.binding,grant.grant.authority,access])).digest("hex");
      const binding:MatterReplyBinding={...target,proof,purpose:"rsi_cadence"};
      eligible.push({plan,binding,grant:grant.grant,revision:plan.rsi.cadence?.revision??0});
      if(eligible.length>1)return;
    }
    return eligible[0];
  }
  /** Read-only composer authorization, stable across timing revisions and
   * bound to one unambiguous live owner grant, not native task permission. */
  async bindRsiCadence(owner:string,dialog:string,ref:MatterReplyRef,text?:string){
    if(text!==undefined&&!rsiCadenceChange(text))return;
    return (await this.cadenceBinding(await this.state({runs:false}),owner,dialog,ref))?.binding;
  }
  private async resolveCadenceChange(s:EmployeeState,source:Message,dialog:string,owner:string){
    if(!cleanRsiCadenceSource(source,owner))return;
    if(source.matterReply){
      const selected=source.matterReply;
      if(selected.purpose!=="rsi_cadence")return;
      const resolved=await this.cadenceBinding(s,owner,dialog,selected);
      return resolved?.binding.proof===selected.proof?resolved:undefined;
    }
    if(source.topicTaskId){
      const target=s.tasks.find(t=>t.id===source.topicTaskId);
      if(!target?.matterId)return;
      const ref={matterId:target.rsi?.handoff?.matterId||target.matterId,anchorTaskId:target.rsi?.handoff?.anchorTaskId||target.id};
      return this.cadenceBinding(s,owner,dialog,ref);
    }
    const previous=source.seq?await previousRsiOwnerInput(this.store,dialog,source.seq,owner):undefined;
    if(!previous?.seq||previous.actorId!==owner||previous.group||previous.quote||previous.newTask||previous.newSession)return;
    const key=rsiCadenceTurnKey(this.employeeId,owner,dialog,previous.seq);
    const prior=await this.store.object<{planId:string}>("rsi-cadence-turn",key)||await this.store.object<{planId:string}>("rsi-owner-turn",key);
    if(!prior?.planId)return;
    const resolved=await this.cadenceBinding(s,owner,dialog,undefined,prior.planId);
    // An adjacent turn is a real selected grant; still reject ambiguous
    // parallel grants sharing that same presentation matter.
    if(!resolved)return;
    const unique=await this.cadenceBinding(s,owner,dialog,resolved.binding);
    return unique?.plan.id===resolved.plan.id?unique:undefined;
  }
  async previewRsiCadenceChange(source:Message,dialog:string,owner:string){
    if(!rsiCadenceChange(source.text||""))return;
    const s=await this.state({runs:false});
    if(s.ownerId!==owner||s.chatSession!==dialog||!cleanRsiCadenceSource(source,owner))return;
    const resolved=await this.resolveCadenceChange(s,source,dialog,owner);
    if(resolved)return {attempted:true as const,expected:{id:resolved.plan.id,proof:resolved.binding.proof,revision:resolved.revision}};
    // A timing phrase alone is not an RSI request. In ordinary chat it may
    // be about a meeting or a one-off schedule. Only a real existing RSI
    // target (including an ended or ambiguous one) merits an RSI refusal.
    const target=source.matterReply?.anchorTaskId||source.topicTaskId;
    if(source.matterReply?.purpose==="rsi_cadence"||target&&s.tasks.some(t=>t.rsi?.kind==="plan"&&t.rsi.source==="chat"&&
      t.creatorId===owner&&t.chatSource?.session===dialog&&(t.id===target||t.rsi.handoff?.anchorTaskId===target)))return {attempted:true as const};
    if(!target){
      const prior=source.seq?await previousRsiOwnerInput(this.store,dialog,source.seq,owner):undefined;
      if(prior?.seq&&prior.actorId===owner&&!prior.group&&!prior.quote&&!prior.newTask&&!prior.newSession){
        const key=rsiCadenceTurnKey(this.employeeId,owner,dialog,prior.seq);
        if(await this.store.object("rsi-cadence-turn",key)||await this.store.object("rsi-owner-turn",key))return {attempted:true as const};
      }
    }
  }
  async changeRsiCadence(owner:string,dialog:string,seq:number,expected:{id:string;proof:string;revision:number}){
    return this.update(async s=>{
      const source=await this.store.message(dialog,seq),parsed=source&&rsiCadenceChange(source.text||"");
      if(s.ownerId!==owner||s.chatSession!==dialog||!source||!parsed||!cleanRsiCadenceSource(source,owner))return;
      const key=rsiCadenceTurnKey(this.employeeId,owner,dialog,seq),replayed=await this.store.object<RsiCadenceTurn>("rsi-cadence-turn",key);
      if(replayed){
        const prior=await this.cadenceBinding(s,owner,dialog,undefined,replayed.planId);
        if(!prior||prior.plan.id!==expected.id||prior.binding.proof!==replayed.proof||expected.proof!==replayed.proof||replayed.intervalMinutes!==parsed.intervalMinutes)return;
        return {id:prior.plan.id,continuing:prior.binding.anchorTaskId,cadenceMinutes:contextRsiInterval(prior.plan)!,paused:!s.rsiEnabled||rsiPaused(prior.plan)};
      }
      const latest=await latestUserInput(this.store,dialog,!!await retiredContext(this.store,dialog));
      if(latest?.seq!==seq||latest.actorId!==owner)return;
      const actual=await this.resolveCadenceChange(s,source,dialog,owner);
      if(!actual||actual.plan.id!==expected.id||actual.binding.proof!==expected.proof||actual.revision!==expected.revision)return;
      const plan=actual.plan,interval=parsed.intervalMinutes,now=Date.now();
      if(!plan.rsi||!plan.schedule)return;
      const changed=contextRsiInterval(plan)!==interval;
      if(changed){
        const cadence:RsiCadenceRevision={revision:actual.revision+1,intervalMinutes:interval,session:dialog,seq,at:now,proof:actual.binding.proof,grantBinding:actual.grant.binding,authority:actual.grant.authority};
        plan.rsi.cadence=cadence;
        plan.schedule.repeat={kind:"interval",everyMinutes:interval};
        // Never interrupt, resume, dispatch or overlap the current scan/batch.
        // Its actual completion path reads the current plan's new interval.
        // An unreleased predecessor likewise owns the first deadline.
        if(!plan.scheduleStats?.activeRunId&&!rsiWorkPending(s.tasks,plan)&&
          (!plan.rsi.handoff||plan.rsi.handoff.purpose==="rsi_regrant"||plan.rsi.handoff.releasedVersion)){
          rsiDeadline(plan,now+interval*60_000);delete plan.schedule.queuedFire;
        }
        await this.store.save("rsi-cadence-current",plan.id,cadence);
      }
      await this.store.save("rsi-cadence-turn",key,{planId:plan.id,revision:plan.rsi.cadence?.revision??0,proof:actual.binding.proof,intervalMinutes:interval});
      if(changed)await indexWorkspaceRsiIntent(this.store,this.employeeId,owner,plan);
      return {id:plan.id,continuing:actual.binding.anchorTaskId,cadenceMinutes:interval,paused:!s.rsiEnabled||rsiPaused(plan)};
    });
  }
  /** The scope is always the owner's original input, never a tool-generated instruction. */
  async startRsi(actorId: string, text: string, session: string, seq: number,expectedContext?:Rsi["handoff"]):Promise<{id:string;continuing?:string;cadenceMinutes?:number;regrant?:true;status:string;continuous:boolean;next:string}> {
    return this.update(async s => {
      assert(s.rsiEnabled && actorId === s.ownerId && await this.activeSchedulerOwner(actorId), "RSI 未开启或无权发起");
      const contextCadence=contextualRsiCadence(text);
      assert(session === s.chatSession && text.length <= 8000 && (rsiDirection(text)||contextCadence), "请在自己的 BOT 私聊中明确持续工作的方向");
      const source = await this.store.message(session, seq);
      assert(source?.role === "user" && !source.group && source.actorId === actorId && source.text?.trim() === text,
        "需要 BOT 归属者的原始委托");
      // The original user turn can authorize one generation, even if its plan is later deleted.
      const key = this.rsiScopeKey(actorId, JSON.stringify([this.employeeId, session, seq]));
      const previous = await this.store.object<{planId: string}>("rsi-owner-turn", key);
      // Legacy grants already record their original turn on the plan itself. Resolve
      // this exact identity before considering any new live plan with identical text.
      const original = s.tasks.find(t => t.rsi?.kind === "plan" && t.rsi.source === "chat" &&
        t.chatSource?.session === session && t.chatSource.seq === seq);
      const bound = original || (previous && s.tasks.find(t => t.id === previous.planId));
      if (previous || original) assert(bound?.text === text && (!previous || previous.planId === bound.id) &&
        currentRsiPlan(bound, bound, s.ownerId, s.instruction), "该委托已结束；需要主人新的明确委托");
      // The tool may have evaluated a previously valid request while a new
      // message was being accepted. Only a genuinely new grant needs this
      // check; an already registered exact replay cannot add new authority.
      if(!bound){
        const latest=await latestUserInput(this.store,session,!!await retiredContext(this.store,session));
        assert(latest?.seq===seq&&latest.role==="user"&&latest.actorId===actorId&&latest.text?.trim()===text&&
          !source.backgroundReceipt&&!source.notice&&!source.runtime&&!source.newSession&&!source.newTask&&!source.quote&&
          !source.taskRefUnavailable&&!source.chatClientId&&!source.taskInput&&!source.files?.length&&!source.images?.length&&
          (!source.taskRefs?.length||!!source.matterReply),"持续委托原始用户消息已变化、并非明确的新授权；未启动");
      }
      const handoff=bound?.rsi?.handoff||await this.cadenceHandoff(s,source,session);
      if(source.matterReply){
        const current=source.matterReply.purpose==="rsi_regrant"?
          await currentStoppedRsiRegrant(this.store,this.employeeId,s.ownerId,actorId,session,source.matterReply,text):
          await currentMatterReply(this.store,this.employeeId,s.ownerId,actorId,session,source.matterReply);
        assert(handoff&&current&&source.matterReply.proof===handoff.proof&&source.matterReply.purpose===handoff.purpose,
          "原来选择的事项或委托范围已改变，未另开持续委托");
      }
      const repeated=!bound&&!handoff&&!source.matterReply?await this.sameAdjacentRsiGrant(s,source,session):undefined;
      if(contextCadence){
        const actual=handoff||repeated?.rsi?.handoff;
        assert(actual?.context?.intervalMinutes===contextCadence.intervalMinutes&&expectedContext?.context?.intervalMinutes===contextCadence.intervalMinutes&&
          actual.context.scopeText===expectedContext.context.scopeText&&actual.proof===expectedContext.proof&&actual.session===expectedContext.session&&
          actual.matterId===expectedContext.matterId&&actual.anchorTaskId===expectedContext.anchorTaskId&&actual.sourceSeq===expectedContext.sourceSeq,
          "没有唯一可确认的原事项，或原事项已变化，未启动持续委托");
      }
      // Symmetric: a standard cadence must not create a concurrent grant
      // alongside a live contextual one, and vice versa. Exact replays stay
      // idempotent; unrelated verified resources retain their own grants.
      if(!bound&&!repeated&&handoff)assert(!s.tasks.some(other=>other.text!==text&&
        other.rsi?.handoff?.proof===handoff.proof&&(handoff.context||other.rsi.handoff.context)&&
        currentRsiPlan(other,other,s.ownerId,s.instruction)),
        "原事项已有运行中的持续委托，未并行新增另一份授权；尚未调整周期。");
      if(handoff?.purpose==="rsi_regrant"){
        const prior=s.tasks.find(t=>t.id===handoff.anchorTaskId)||await this.findTask(handoff.anchorTaskId);
        assert(prior&&await freezeRsiOwnerStop(this.store,this.employeeId,actorId,prior),"原委托的明确停止凭据已失效");
        assert(await currentStoppedRsiRegrant(this.store,this.employeeId,actorId,actorId,session,handoff,text),"原委托停止凭据已变化");
        assert(!s.tasks.some(other=>other.id!==bound?.id&&other.text!==text&&other.rsi?.handoff?.purpose==="rsi_regrant"&&
          other.rsi.handoff.proof===handoff.proof&&currentRsiPlan(other,other,s.ownerId,s.instruction)),
          "该事项已有新的持续委托，未并行新增另一份授权");
      }
      const task = bound || repeated || await this.addRsiPlan(s, text, "chat", Date.now(), {session, seq},handoff);
      if (!previous) await this.store.save("rsi-owner-turn", key, {planId: task.id});
      const cadenceMinutes=contextRsiInterval(task);
      return { id: task.id, ...(task.rsi?.handoff&&{continuing:task.rsi.handoff.anchorTaskId}), ...(task.rsi?.handoff?.purpose==="rsi_regrant"&&{regrant:true as const}), ...(cadenceMinutes&&{cadenceMinutes}), status: task.status, continuous: true,
        next: cadenceMinutes?"已记录持续委托。每批完成后等待 "+cadenceMinutes+" 分钟复查，有新的就续做，无新的就静默。":"已记录持续委托。系统自动安排检查和续做，不必询问周期或再派单。" };
    });
  }

  private async addRsiPlan(s: EmployeeState, text: string, source: Rsi["source"], now: number, chatSource?: Task["chatSource"], handoff?:Rsi["handoff"]) {
    const existing = s.tasks.find(t => t.rsi?.kind === "plan" && (!t.rsi.handoff&&!handoff || t.rsi.source===source&&t.rsi.handoff?.proof===handoff?.proof) && t.text === text && currentRsiPlan(t, t, s.ownerId, s.instruction));
    if (existing) return existing;
    assert(s.tasks.filter(t => !ended(t.status)).length < 100, "Active task capacity reached");
    const taskId = id("t");
    const bound = this.bindExecution(s);
    const workspace = this.resolveTaskWorkspace(s, { taskId, execution: bound.execution, boundCwd: bound.cwd });
    const task: Task = {
      id: taskId, employeeId: this.employeeId, creatorId: s.ownerId, tag: await configuredBotTag(this.store, s),
      title: source === "principles" ? "RSI · 专属工作原则" : "RSI · " + excerpt(text, 48),
      rsi: { kind: "plan", planId: taskId, source, nextScanAt:now, ...(handoff&&{handoff}) },
      text, chatSource, status: "deferred", createdAt: now, profile: "lightweight",
      cwd: workspace.cwd, workspaceId: workspace.workspaceId, execution: bound.execution,
      owner: { token: s.ownerId || "", name: "" }, key: "rsi:" + taskId,
      nextCheckAt: now, plan: [], progress: [], proactive: true,
      schedule: { dueAt: now, repeat: { kind: "interval", everyMinutes: handoff?.context?.intervalMinutes??15 }, request: text, byOwner: true },
    };
    await registerRsiMatterGrant(this.store,this.employeeId,s.ownerId,task,s.instruction);
    if(handoff&&handoff.purpose!=="rsi_regrant"&&s.ownerId){
      // Register when accepting the real grant even if no scheduler tick has
      // happened yet. An already-published antecedent can be released now.
      if(await readRsiMatterGrant(this.store,this.employeeId,s.ownerId,task)){
        await this.store.save(this.receiptWaitKind(handoff.anchorTaskId),task.id,{plan:task.id,proof:handoff.proof});
        const prior=await this.findTask(handoff.anchorTaskId);
        if(prior?.status==="done")await this.pendingRsiHandoff(task,s.ownerId,now);
      }
    }
    await indexWorkspaceRsiIntent(this.store,this.employeeId,s.ownerId,task);
    s.tasks.push(task);
    return task;
  }

  private async reconcileRsi(s: EmployeeState, wasEnabled: boolean, instructionChanged: boolean, actor?: ScheduleAuditActor, now = Date.now()) {
    if (wasEnabled === !!s.rsiEnabled && !instructionChanged) return;
    const owner = actor?.source === "ui_control" && actor.actorId === s.ownerId;
    // An editor may change general principles, but cannot authorize unattended work.
    if (instructionChanged && !owner) delete s.rsiEnabled;
    for (const task of s.tasks) {
      if (!task.rsi || ended(task.status)) continue;
      const obsolete = task.rsi.source === "principles" && instructionChanged;
      if (!obsolete && s.rsiEnabled) {
        if (task.rsi.kind === "plan" && task.schedule && !wasEnabled) {
          if(task.rsi.handoff&&task.rsi.handoff.purpose!=="rsi_regrant"&&!task.rsi.handoff.releasedVersion&&s.ownerId){
            const prior=await this.findTask(task.rsi.handoff.anchorTaskId);
            if(prior?.status==="done"&&await this.pendingRsiHandoff(task,s.ownerId,now)!=="closed")continue;
          }
          if(!rsiPaused(task)){
            const wake=contextRsiInterval(task)?Math.max(now,task.schedule.dueAt):now;
            if(task.rsi.capacityWait||task.rsi.handoff&&!task.rsi.handoff.releasedVersion&&task.rsi.handoff.purpose!=="rsi_regrant"||rsiWorkPending(s.tasks,task))
              task.nextCheckAt=task.schedule.dueAt=wake;
            else rsiDeadline(task,wake);
          }
          delete task.schedule.queuedFire;
        }
        continue;
      }
      if (obsolete) {
        task.status = "stopped";
        task.nextCheckAt = 0;
        task.finishedAt = now;
        task.result = "专属工作原则已变更，停止旧范围内的持续工作。";
      } else if (task.status === "running") {
        task.status = "queued";
        task.nextCheckAt = 0;
        task.queueReason = "RSI 已暂停，重新开启后先核对外部回执再继续。";
      }
      const suspended = this.suspensions.get(task.id);
      if (task.backgroundWait) delete task.backgroundWait;
      const sessions = [this.busy.get(task.id)?.session, task.workSession, task.computerSession].filter((id): id is string => !!id);
      this.store.afterCommit(() => {
        if (suspended) this.cancelSuspension(task.id, suspended.session, "RSI 已暂停");
        if (this.busy.has(task.id)) {
          this.sleepCancelledTasks.add(task.id);
          for (const sid of new Set(sessions)) this.runtime.cancel(sid, "RSI 已暂停");
        }
        if (sessions.length) void this.runtime.cleanupTaskBackground?.(sessions, "RSI 已暂停");
        this.releaseWorkspace(task.id, false, undefined, true);
      });
    }
    if (instructionChanged) delete s.rsiStoppedScope;
    if (s.rsiEnabled && owner && s.ownerId && s.instruction?.trim() && s.rsiStoppedScope !== this.rsiScopeKey(s.ownerId, s.instruction.trim()))
      await this.addRsiPlan(s, s.instruction.trim(), "principles", now);
  }

  /** 从日程表新建定时会话，直接接入现有任务调度器。 */
  async createSchedule(a: Obj, owner: { token?: string; name?: string; actorId?: string } = {}, now = Date.now()) {
    assert(typeof a.text === "string" && a.text.trim() && a.text.length <= 8000, "请输入定时会话内容（1–8000 字）");
    assert(a.title === undefined || (typeof a.title === "string" && a.title.length <= 80), "标题长度不能超过 80 字");
    const text = a.text.trim();
    const title = typeof a.title === "string" && a.title.trim() ? a.title.trim() : undefined;
    const repeat = this.parseScheduleRepeatInput(a.repeat);
    const requestedAt = this.parseScheduleTimestampInput(a, !repeat);
    const dueAt = this.resolveScheduleDueAt(repeat, requestedAt, now);
    const request = formatScheduleRequest(repeat, dueAt, text);
    return this.update(async (s) => {
      const tag = await configuredBotTag(this.store, s);
      assert(s.tasks.filter((task) => !ended(task.status)).length < 100, "Active task capacity reached");
      const bound = this.bindExecution(s);
      const itemKey = workKey({ kind: "schedule", id: `${scheduleIdentity(text)}-${id("s").slice(-6)}` });
      const taskId = id("t");
      const workspace = this.resolveTaskWorkspace(s, { taskId, execution: bound.execution, boundCwd: bound.cwd });
      const task: Task = {
        id: taskId,
        creatorId: owner.actorId || s.ownerId, tag,
        ...(title ? { title } : {}),
        text,
        status: "deferred",
        createdAt: now,
        profile: "lightweight",
        cwd: workspace.cwd,
        ...(workspace.workspaceId ? { workspaceId: workspace.workspaceId } : {}),
        owner: { token: s.ownerId || "", name: owner.name || "" },
        employeeId: this.employeeId,
        execution: bound.execution,
        key: itemKey,
        nextCheckAt: dueAt,
        plan: [],
        progress: [],
        schedule: { dueAt, ...(repeat ? { repeat } : {}), request },
        wake: {
          id: `schedule:ui:${now}`,
          kind: "schedule",
          at: now,
          text: [...text].slice(0, 200).join(""),
          item: itemKey,
          userInitiated: true,
        },
        proactive: false,
        seenEvents: [],
        seenEvidence: [],
        inbox: [],
        waiting: "",
      };
      appendScheduleAudit(task, {
        at: now,
        source: "ui_schedule",
        action: "create",
        actorId: owner.actorId || owner.token || s.ownerId || undefined,
        actorName: owner.name || undefined,
        after: scheduleAuditSnapshot(task),
        note: `创建定时：${formatRepeatLabel(repeat)}`,
      });
      s.tasks.push(task);
      return { id: task.id, status: task.status, schedule: task.schedule, dateKey: beijingDateKey(dueAt) };
    });
  }
  /** 编辑、暂停或重新启用一条定时会话。 */
  async updateSchedule(taskId: string, a: Obj, now = Date.now(), audit?: ScheduleAuditActor) {
    return this.update((s) => {
      const t = this.task(s, taskId);
      assert(!t.scheduleTemplateId, `该任务为定时执行的单次记录，请编辑其所属定时模板 ${t.scheduleTemplateId}`);
      assert(!!t.schedule, "该任务不是定时会话");
      assert(t.status !== "sealed", SEALED_MESSAGE);
      const beforeSnap = scheduleAuditSnapshot(t);
      const isTemplate = isScheduleTemplate(t) && !isLegacyInFlightCycle(t);
      const activeChild = isTemplate ? this.activeChildOf(s, t.id) : undefined;
      const hasEdits = "title" in a || "text" in a || "repeat" in a || a.date !== undefined || a.time !== undefined || a.dueAt !== undefined;
      assert(!t.rsi, "RSI 由系统自动安排，工作范围请通过私聊或专属工作原则调整");
      if (a.enabled === false && !hasEdits) {
        if (!ended(t.status)) {
          this.stopTaskInState(s, t, now);
          this.store.afterCommit(() => this.clearSlotContention());
        }
        if (activeChild) {
          this.stopTaskInState(s, activeChild, now);
          this.syncTemplateFromChild(s, activeChild, now);
        }
        appendScheduleAudit(t, {
          at: now,
          source: audit?.source || "ui_schedule",
          action: "pause",
          actorId: audit?.actorId || s.ownerId || undefined,
          actorName: audit?.actorName,
          sessionId: audit?.sessionId,
          before: beforeSnap,
          after: scheduleAuditSnapshot(t),
          note: "在日程表暂停定时",
        });
        return { id: t.id, status: t.status, schedule: t.schedule, dateKey: beijingDateKey(t.schedule.dueAt) };
      }
      // Recurring templates allow editing while a child run is active (applies cleanly to future runs); one-shot schedules block while running.
      if (!isTemplate) {
        assert(!this.busy.has(t.id) && t.status !== "running", "定时会话正在执行，请先停止后再修改");
      }
      if (t.backgroundWait) {
        const bgSessions = [...new Set([t.backgroundWait.session, t.workSession, t.computerSession].filter((v): v is string => typeof v === "string" && !!v))];
        this.clearBackgroundWait(t);
        this.store.afterCommit(() => {
          this.releaseWorkspace(t.id, false, undefined, true);
          if (bgSessions.length) void this.runtime.cleanupTaskBackground?.(bgSessions);
          this.clearSlotContention();
        });
      } else {
        delete t.quantumYield;
        delete t.backoffYield;
      }
      if ("title" in a) {
        assert(a.title === undefined || a.title === null || (typeof a.title === "string" && a.title.length <= 80), "标题长度不能超过 80 字");
        const nextTitle = typeof a.title === "string" ? a.title.trim() : "";
        if (nextTitle) t.title = nextTitle;
        else delete t.title;
      }
      if ("text" in a) {
        assert(typeof a.text === "string" && a.text.trim() && a.text.length <= 8000, "请输入定时会话内容（1–8000 字）");
        t.text = a.text.trim();
      }
      const repeat = "repeat" in a ? this.parseScheduleRepeatInput(a.repeat) : t.schedule.repeat;
      const hasTimeInput = a.date !== undefined || a.time !== undefined || a.dueAt !== undefined;
      let dueAt = t.schedule.dueAt;
      if (hasTimeInput || "repeat" in a) {
        const requestedAt = hasTimeInput ? this.parseScheduleTimestampInput(a, !repeat) : undefined;
        if (a.enabled === false && !repeat && requestedAt !== undefined) {
          dueAt = requestedAt;
        } else if (a.enabled === false && repeat) {
          const next = nextRepeatDue(repeat, requestedAt && requestedAt > now ? requestedAt : now, { inclusive: !!(requestedAt && requestedAt > now) });
          dueAt = next ?? requestedAt ?? dueAt;
        } else {
          dueAt = this.resolveScheduleDueAt(repeat, requestedAt, now);
        }
      } else if (a.enabled === true) {
        if (repeat?.kind === "interval") {
          assert(
            Number.isInteger(repeat.everyMinutes) && repeat.everyMinutes >= MIN_SCHEDULE_INTERVAL_MINUTES,
            `间隔分钟数最低不能低于 ${MIN_SCHEDULE_INTERVAL_MINUTES} 分钟，请先编辑该定时任务调整间隔后再启用`,
          );
        }
        if (dueAt <= now) {
          if (repeat) {
            const next = nextRepeatDue(repeat, now);
            assert(next !== null, "该重复规则的生效日期范围已结束，请延长结束日期后再启用");
            dueAt = next;
          } else assert(false, "一次性定时会话已过期，请修改为未来的时间后再启用");
        }
      }
      const clearQueuedOnEdit = hasTimeInput || "repeat" in a || a.enabled === false;
      t.schedule = {
        dueAt,
        ...(repeat ? { repeat } : {}),
        request: formatScheduleRequest(repeat, dueAt, t.text),
        ...(t.schedule.byOwner === false ? { byOwner: false } : {}),
        ...(t.schedule.queuedFire && !clearQueuedOnEdit ? { queuedFire: t.schedule.queuedFire } : {}),
      };
      if (hasEdits) {
        t.wake = {
          id: `schedule:ui:${now}`,
          kind: "schedule",
          at: now,
          text: [...t.schedule.request].slice(0, 200).join(""),
          item: String(t.key || t.id),
          userInitiated: true,
        };
      }
      if (a.enabled === false) {
        this.stopTaskInState(s, t, now);
        if (activeChild) {
          this.stopTaskInState(s, activeChild, now);
          this.syncTemplateFromChild(s, activeChild, now);
        }
      } else if (a.enabled === true || !ended(t.status)) {
        t.status = "deferred";
        t.nextCheckAt = dueAt;
        t.finishedAt = 0;
        t.waiting = "";
        delete t.waitingAssist;
        delete t.waitStreak;
        delete t.waitYieldToNextCycle;
      }
      appendScheduleAudit(t, {
        at: now,
        source: audit?.source || "ui_schedule",
        action: !hasEdits && a.enabled === true ? "resume" : a.enabled === false ? "pause" : "update_rule",
        actorId: audit?.actorId || s.ownerId || undefined,
        actorName: audit?.actorName,
        sessionId: audit?.sessionId,
        before: beforeSnap,
        after: scheduleAuditSnapshot(t),
        note: hasEdits ? `更新规则：${formatRepeatLabel(repeat)}` : a.enabled === true ? "在日程表重新启用定时" : undefined,
      });
      return { id: t.id, status: t.status, schedule: t.schedule, dateKey: beijingDateKey(dueAt) };
    });
  }
  /** 立即触发一条定时会话。周期定时模板会派生独立子任务而不打乱原有下次触发时刻。 */
  async runScheduleNow(taskId: string, now = Date.now(), audit?: ScheduleAuditActor) {
    return this.update((s) => {
      assert(!s.sleeping, "热心市民正在睡眠中，请先在设置中关闭睡眠模式后再执行");
      const t = this.task(s, taskId);
      assert(!t.rsi, "RSI 由系统自动触发，请通过 BOT 设置管理");
      assert(!t.scheduleTemplateId, `该任务为定时执行的单次记录，请从所属定时模板 ${t.scheduleTemplateId} 触发`);
      assert(!!t.schedule, "该任务不是定时会话");
      assert(t.status !== "sealed", SEALED_MESSAGE);
      const beforeSnap = scheduleAuditSnapshot(t);
      if (isScheduleTemplate(t) && !isLegacyInFlightCycle(t)) {
        const activeChild = this.activeChildOf(s, t.id);
        assert(!activeChild && !this.busy.has(t.id) && t.status !== "running", "定时会话正在执行中");
        const child = this.spawnScheduleChild(s, t, now, "manual", "queued");
        appendScheduleAudit(t, {
          at: now,
          source: audit?.source || "ui_schedule",
          action: "run_now",
          actorId: audit?.actorId || s.ownerId || undefined,
          actorName: audit?.actorName,
          sessionId: audit?.sessionId,
          before: beforeSnap,
          after: scheduleAuditSnapshot(t),
          note: `手动立即触发子执行 ${child.id} (#${child.runSeq})`,
        });
        return { id: t.id, runTaskId: child.id, status: child.status, dateKey: beijingDateKey(now) };
      }
      assert(!this.busy.has(t.id) && t.status !== "running", "定时会话正在执行中");
      if (t.backgroundWait) {
        const bgSessions = [...new Set([t.backgroundWait.session, t.workSession, t.computerSession].filter((v): v is string => typeof v === "string" && !!v))];
        this.clearBackgroundWait(t);
        this.store.afterCommit(() => {
          this.releaseWorkspace(t.id, false, undefined, true);
          if (bgSessions.length) void this.runtime.cleanupTaskBackground?.(bgSessions);
          this.clearSlotContention();
        });
      } else {
        delete t.quantumYield;
        delete t.backoffYield;
      }
      t.status = "queued";
      t.nextCheckAt = 0;
      t.finishedAt = 0;
      t.waiting = "";
      delete t.waitingAssist;
      delete t.waitStreak;
      delete t.waitYieldToNextCycle;
      t.wake = {
        id: `schedule:manual:${now}`,
        kind: "schedule",
        at: now,
        text: [...String(t.schedule.request || t.text || "")].slice(0, 200).join(""),
        item: String(t.key || t.id),
        userInitiated: true,
      };
      appendScheduleAudit(t, {
        at: now,
        source: audit?.source || "ui_schedule",
        action: "run_now",
        actorId: audit?.actorId || s.ownerId || undefined,
        actorName: audit?.actorName,
        sessionId: audit?.sessionId,
        before: beforeSnap,
        after: scheduleAuditSnapshot(t),
        note: "手动立即触发一次性定时",
      });
      return { id: t.id, status: t.status, dateKey: beijingDateKey(now) };
    });
  }
  /** 删除一条非运行中的定时会话（支持直接删除未触发的定时会话；周期模板同时清理其子执行与共享简报）。 */
  async deleteSchedule(taskId: string, audit?: ScheduleAuditActor) {
    let cleanupChain: { ownerId?: string; cwd?: string; remaining: Task[] } | undefined;
    const out = await this.update(async (s) => {
      const t = this.task(s, taskId);
      assert(!t.scheduleTemplateId, `该任务为定时执行的单次记录，请使用删除任务记录或删除所属定时模板 ${t.scheduleTemplateId}`);
      assert(!!t.schedule, "该任务不是定时会话");
      const activeChild = isScheduleTemplate(t) ? this.activeChildOf(s, t.id) : undefined;
      assert(!activeChild && !this.busy.has(t.id) && t.status !== "running", "定时会话正在执行，请先停止后再删除");
      if (t.rsi?.kind === "plan") {
        await this.assertRsiPlanOwner(s, audit);
        await this.archiveRsiTurn(t);
        this.retireRsiScope(s, t, Date.now());
      }
      const removedCwd = t.cwd;
      const ownerId = s.ownerId;
      const toRemove = isScheduleTemplate(t)
        ? s.tasks.filter((v) => v.id === t.id || (!t.rsi && v.scheduleTemplateId === t.id))
        : [t];
      await archiveTasks(this.store, this.employeeId, s, toRemove);
      const removedSet = new Set(toRemove.map((v) => v.id));
      const delSessions = [
        ...new Set(
          toRemove.flatMap((v) => [v.backgroundWait?.session, v.workSession, v.legacyWorkSession, v.computerSession]).filter((v): v is string => typeof v === "string" && !!v),
        ),
      ];
      for (const v of toRemove) this.clearBackgroundWait(v);
      s.tasks = s.tasks.filter((v) => !removedSet.has(v.id));
      cleanupChain = { ownerId, cwd: removedCwd, remaining: [...s.tasks] };
      for (const rem of toRemove) {
        await this.discardPartialOffer(rem);
        await this.discardUnverifiedDraft(rem);
      }
      const contextCuts = await retireTaskHistory(this.store, this.employeeId, toRemove, s.chatSession, s.tasks);
      for (const v of toRemove) {
        await removeTaskPreviews(this.store, this.employeeId, v.id);
        await this.store.files.remove(this.store.files.task(this.employeeId, v.id), ownerId);
      }
      if (isScheduleTemplate(t)) {
        await this.store.remove(TASK_BRIEF_KIND, templateBriefKey(t.id)).catch(() => {});
      }
      const removedIds = [...removedSet];
      this.store.afterCommit(() => {
        this.runtime.discardTaskContext?.(contextCuts);
        for (const rid of removedIds) {
          this.releaseWorkspace(rid, false, undefined, true);
          this.runtime.taskFinished?.(rid);
        }
        if (delSessions.length) void this.runtime.cleanupTaskBackground?.(delSessions);
      });
      return { ok: true, id: t.id };
    });
    if (cleanupChain) {
      await this.removeUnreferencedChainDir(cleanupChain.ownerId, cleanupChain.cwd, cleanupChain.remaining);
    }
    return out;
  }
  /** 外部事件（点名、CI、评论、到点）接入已有任务。不新建执行器，也不轮询找活。 */
  async intake(
    event: WorkEvent,
    now = event.at || Date.now(),
    meta?: { rawIdentity?: string; taskTag?: string; groupId?: string; group?: TaskGroup; actorId?: string; actorName?: string; sessionId?: string },
  ) {
    assert(!this.deleting, "Employee is being deleted");
    return this.store.transaction(async () => {
      const s = await loadTaskRows(this.store, this.employeeId, await this.profile(), "all") as EmployeeState;
      const decision = await this.applyEvent(s, event, now, meta);
      if (decision.action === "ignore") return decision;
      await this.saveTaskRows(s);
      this.store.afterCommit(() => {
        void this.emitChanged();
        if (decision.action !== "leave") this.schedule();
      });
      return decision;
    });
  }
  private async applyEvent(
    s: EmployeeState,
    event: WorkEvent,
    now: number,
    meta?: { rawIdentity?: string; taskTag?: string; groupId?: string; group?: TaskGroup; actorId?: string; actorName?: string; sessionId?: string },
  ) {
    if (s.sleeping) return { action: "ignore" as const, reason: "sleeping" };
    if (event.schedule?.repeat?.kind === "interval") {
      assert(
        Number.isInteger(event.schedule.repeat.everyMinutes) &&
          event.schedule.repeat.everyMinutes >= MIN_SCHEDULE_INTERVAL_MINUTES &&
          event.schedule.repeat.everyMinutes <= MAX_SCHEDULE_INTERVAL_MINUTES,
        `间隔分钟数需在 ${MIN_SCHEDULE_INTERVAL_MINUTES}–${MAX_SCHEDULE_INTERVAL_MINUTES} 之间（最低不能低于 ${MIN_SCHEDULE_INTERVAL_MINUTES} 分钟）`,
      );
    }
    const isScheduleEvent = event.item.kind === "schedule" && Boolean(event.schedule);
    const matchesScheduleScope = (task: Task) => {
      if (meta?.groupId) {
        if (task.group?.groupId !== meta.groupId) return false;
        return !meta.group || meta.group.byOwner || (task.group.requester.kind === meta.group.requester.kind &&
          task.group.requester.id === meta.group.requester.id);
      }
      if (event.schedule?.byOwner === false) return !task.group?.groupId && task.schedule?.byOwner === false;
      return !task.group?.groupId && task.schedule?.byOwner !== false;
    };
    if (isScheduleEvent && event.schedule?.repeat) {
      const baseKey = workKey(event.item);
      const rawId = meta?.rawIdentity || event.item.id;
      const uiBaseKey = !meta?.groupId && event.schedule.byOwner !== false ? `schedule:${rawId}` : baseKey;
      const existingRecurring = s.tasks.find(
        (task) =>
          !ended(task.status) &&
          isScheduleTemplate(task) &&
          matchesScheduleScope(task) &&
          (task.key === baseKey ||
            Boolean(task.key?.startsWith(`${uiBaseKey}-`)) ||
            scheduleIdentity(task.text || "") === rawId),
      );
      if (existingRecurring) {
        this.rememberEvent(existingRecurring, event, false);
        if (sameRepeatRule(existingRecurring.schedule?.repeat, event.schedule.repeat)) {
          return {
            action: "leave" as const,
            taskId: existingRecurring.id,
            reason: "已存在相同周期的定时模板，未重复创建或覆盖",
            status: existingRecurring.status,
          };
        }
        const snap = scheduleAuditSnapshot(existingRecurring);
        appendScheduleAudit(existingRecurring, {
          at: now,
          source: "chat_intake",
          action: "chat_overwrite_blocked",
          actorId: meta?.actorId,
          actorName: meta?.actorName,
          sessionId: meta?.sessionId,
          before: snap,
          after: snap,
          note: `聊天消息尝试改为「${formatRepeatLabel(event.schedule.repeat)}」，已拦截并保留原规则「${formatRepeatLabel(existingRecurring.schedule?.repeat)}」`,
        });
        return {
          action: "leave" as const,
          taskId: existingRecurring.id,
          status: existingRecurring.status,
          conflict: "existing_recurring_schedule" as const,
          existingRepeat: existingRecurring.schedule!.repeat,
          requestedRepeat: event.schedule.repeat,
          reason: `已存在同主题周期定时模板（${existingRecurring.id}，当前规则：${formatRepeatLabel(existingRecurring.schedule?.repeat)}），聊天消息不会自动覆盖；请前往「日程表」手动编辑。`,
        };
      }
    }
    const candidateTasks = isScheduleEvent
      ? s.tasks.filter(
          (task) =>
            !task.scheduleTemplateId &&
            Boolean(task.schedule?.repeat) === Boolean(event.schedule?.repeat) &&
            matchesScheduleScope(task),
        )
      : s.tasks;
    const views = candidateTasks.map((task) => ({
      id: task.id,
      key: task.key || "",
      status: task.status,
      busy:
        this.busy.has(task.id) ||
        task.status === "running" ||
        !!task.backgroundWait ||
        (isScheduleTemplate(task) && Boolean(this.activeChildOf(s, task.id))),
      seenEvidence: task.seenEvidence,
      seenEvents: task.seenEvents,
    }));
    const plan = planIntake(views, event, now);
    const found = (taskId?: string) => s.tasks.find((task) => task.id === taskId);
    if (plan.action === "ignore") {
      const existing = candidateTasks.find((task) => task.key === workKey(event.item));
      return { action: plan.action, taskId: existing?.id, reason: plan.reason, status: existing?.status };
    }
    if (plan.action === "leave") {
      const task = found(plan.taskId);
      if (task) this.rememberEvent(task, event, false);
      return { action: plan.action, taskId: plan.taskId, reason: plan.reason, status: task?.status };
    }
    if (plan.action === "attach" || plan.action === "queue-fire") {
      const task = found(plan.taskId)!;
      if (plan.action === "queue-fire" && isScheduleTemplate(task) && event.userInitiated) {
        this.rememberEvent(task, event, false);
        return { action: "leave" as const, taskId: task.id, reason: "周期定时已有执行进行中，聊天消息不注入补跑", status: task.status };
      }
      this.rememberEvent(task, event, true);
      if (plan.action === "queue-fire") {
        const schedule = task.schedule || event.schedule;
        if (schedule) {
          task.schedule = schedule;
          schedule.queuedFire = { at: now, eventId: event.id };
        }
      } else {
        task.inbox = [...(task.inbox || []), event].slice(-20);
      }
      return { action: plan.action, taskId: task.id, reason: plan.reason, status: task.status };
    }
    if (plan.action === "resume") {
      const task = found(plan.taskId)!;
      this.rememberEvent(task, event, true);
      if (task.status === "review_paused") {
        // The event carries new context, not assent to the held proposal.
        task.answer = reviewAnswer(task);
        delete task.reviewReminder;
        delete task.reviewHold;
        delete task.reviewFailures;
        delete task.interimDelivery;
      }
      this.writeEvent(task, event, plan.status, plan.nextCheckAt, plan.reason);
      return { action: plan.action, taskId: task.id, reason: plan.reason, status: task.status };
    }
    if (plan.action === "spawn_followup") {
      assert(s.tasks.filter((task) => !ended(task.status)).length < 100, "Active task capacity reached");
      const parent = found(plan.parentTaskId)!;
      this.rememberEvent(parent, event, true);
      const chainMeta = this.attachToChain(s, parent, "follow_up");
      const bound = this.bindExecution(s);
      const childId = id("t");
      const childExecution = parent.execution || bound.execution;
      const childWorkspace = this.resolveTaskWorkspace(s, {
        taskId: childId,
        execution: childExecution,
        source: parent,
        base: parent,
        boundCwd: bound.cwd,
      });
      const child: Task = {
        id: childId,
        creatorId: meta?.actorId || taskCreator(parent, s.ownerId), tag: meta?.taskTag ?? parent.tag,
        text: event.text || parent.text,
        status: plan.status,
        createdAt: now,
        profile: parent.profile || "lightweight",
        cwd: childWorkspace.cwd,
        ...(childWorkspace.workspaceId ? { workspaceId: childWorkspace.workspaceId } : {}),
        owner: parent.owner || { token: s.ownerId || "", name: "" },
        employeeId: this.employeeId,
        execution: childExecution,
        ...(meta?.group ? { group: clone(meta.group) } : parent.group ? { group: clone(parent.group) } : {}),
        key: workKey(event.item),
        nextCheckAt: plan.nextCheckAt,
        plan: [],
        progress: [],
        schedule: event.schedule ? { dueAt: event.schedule.dueAt, repeat: event.schedule.repeat, request: event.schedule.request, ...(event.schedule.byOwner === false ? { byOwner: false } : {}) } : undefined,
        wake: wakeFrom(event),
        proactive: !event.userInitiated,
        seenEvents: [event.id],
        seenEvidence: evidenceOf(event) ? [evidenceOf(event)] : [],
        inbox: [],
        waiting: plan.status === "waiting" ? plan.reason : "",
        answer: event.evidence ? `触发依据：${event.evidence}` : undefined,
        origin: parent.id,
        ...chainMeta,
      };
      if (child.schedule) {
        appendScheduleAudit(child, {
          at: now,
          source: "chat_intake",
          action: "create",
          actorId: meta?.actorId,
          actorName: meta?.actorName,
          sessionId: meta?.sessionId,
          after: scheduleAuditSnapshot(child),
          note: `对话接入创建定时：${formatRepeatLabel(child.schedule.repeat)}`,
        });
      }
      s.tasks.push(child);
      return { action: "spawn_followup" as const, taskId: child.id, parentTaskId: parent.id, chainId: child.chainId, reason: plan.reason, status: child.status };
    }
    assert(s.tasks.filter((task) => !ended(task.status)).length < 100, "Active task capacity reached");
    const bound = this.bindExecution(s);
    const taskId = id("t");
    const workspace = this.resolveTaskWorkspace(s, { taskId, execution: bound.execution, boundCwd: bound.cwd });
    const task: Task = {
      id: taskId,
      creatorId: meta?.actorId || s.ownerId, tag: meta?.taskTag ?? (meta?.group || meta?.groupId ? undefined : await configuredBotTag(this.store, s)),
      text: event.text,
      status: plan.status,
      createdAt: now,
      profile: "lightweight",
      cwd: workspace.cwd,
      ...(workspace.workspaceId ? { workspaceId: workspace.workspaceId } : {}),
      owner: { token: s.ownerId || "", name: "" },
      employeeId: this.employeeId,
      execution: bound.execution,
      ...(meta?.group ? { group: clone(meta.group) } : {}),
      key: workKey(event.item),
      nextCheckAt: plan.nextCheckAt,
      plan: [],
      progress: [],
      schedule: event.schedule ? { dueAt: event.schedule.dueAt, repeat: event.schedule.repeat, request: event.schedule.request, ...(event.schedule.byOwner === false ? { byOwner: false } : {}) } : undefined,
      wake: wakeFrom(event),
      proactive: !event.userInitiated,
      seenEvents: [event.id],
      seenEvidence: evidenceOf(event) ? [evidenceOf(event)] : [],
      inbox: [],
      waiting: plan.status === "waiting" ? plan.reason : "",
    };
    if (task.schedule) {
      appendScheduleAudit(task, {
        at: now,
        source: "chat_intake",
        action: "create",
        actorId: meta?.actorId,
        actorName: meta?.actorName,
        sessionId: meta?.sessionId,
        after: scheduleAuditSnapshot(task),
        note: `对话接入创建定时：${formatRepeatLabel(task.schedule.repeat)}`,
      });
    }
    s.tasks.push(task);
    return { action: "start" as const, taskId: task.id, reason: plan.reason, status: task.status };
  }
  private rememberEvent(task: Task, event: WorkEvent, keepEvidence: boolean) {
    task.seenEvents = [...new Set([...(task.seenEvents || []), event.id])].slice(-50);
    const evidence = evidenceOf(event);
    if (keepEvidence && evidence)
      task.seenEvidence = [...new Set([...(task.seenEvidence || []), evidence])].slice(-50);
  }
  private writeEvent(task: Task, event: WorkEvent, status: string, nextCheckAt: number, reason: string) {
    if (event.schedule) {
      task.schedule = { dueAt: event.schedule.dueAt, repeat: event.schedule.repeat, request: event.schedule.request, ...(event.schedule.byOwner === false ? { byOwner: false } : {}) };
      if (event.text) task.text = event.text;
    }
    const note = [event.text, event.evidence].filter(Boolean).join("\n");
    if (note) task.answer = `${task.answer || ""}\n${note}`.trim();
    task.wake = wakeFrom(event);
    task.proactive = !event.userInitiated;
    task.status = status;
    task.nextCheckAt = nextCheckAt;
    task.finishedAt = 0;
    if (status === "waiting") {
      task.waiting = reason;
      delete task.waitingAssist;
    } else if (status === "queued" || status === "deferred") {
      task.waiting = "";
      delete task.waitingAssist;
    }
  }
  /** 当前步骤结束后才吸收。返回 true 表示同一条任务要再走一轮，这一轮不能当成做完。 */
  private absorbStep(task: Task) {
    const inbox = task.inbox || [];
    const queued = task.schedule?.queuedFire;
    if (!inbox.length && !queued) return false;
    const note = [
      ...inbox.map((event) => [event.text, event.evidence].filter(Boolean).join("\n")),
      queued ? "上一拍还在执行，这一拍没有另开任务，也没有打断当前步骤；这一步结束后继续同一条。" : "",
    ].filter(Boolean).join("\n");
    if (note) task.answer = `${task.answer || ""}\n${note}`.trim();
    const last = inbox.at(-1);
    if (last) task.wake = wakeFrom(last);
    else if (queued && task.schedule)
      task.wake = { id: queued.eventId, kind: "schedule", at: queued.at, text: [...task.schedule.request].slice(0, 200).join(""), item: String(task.key || task.id), userInitiated: false };
    task.inbox = [];
    if (task.schedule) delete task.schedule.queuedFire;
    const hold = inbox.find((event) => event.hold);
    task.finishedAt = 0;
    task.completion = "";
    if (hold) {
      task.status = "waiting";
      task.waiting = hold.text;
      delete task.waitingAssist;
      task.nextCheckAt = 0;
      return true;
    }
    task.status = "queued";
    delete task.waitingAssist;
    task.nextCheckAt = 0;
    return true;
  }
  private activeChildOf(s: EmployeeState, templateId: string): Task | undefined {
    return s.tasks.find((c) => c.scheduleTemplateId === templateId && !ended(c.status));
  }
  private stopTask(target: Task, now: number, keepDraft = false): { sessions: string[]; wasActive: boolean } {
    const wasActive = !ended(target.status);
    target.status = "stopped";
    target.nextCheckAt = 0;
    delete target.waitingAssist;
    delete target.waitStreak;
    delete target.waitYieldToNextCycle;
    if (target.schedule) delete target.schedule.queuedFire;
    const stopSessions = [
      ...new Set(
        [this.busy.get(target.id)?.session, target.workSession, target.computerSession, target.backgroundWait?.session].filter(
          (v): v is string => typeof v === "string" && !!v,
        ),
      ),
    ];
    this.clearBackgroundWait(target);
    if (!keepDraft) {
      delete target.partialDelivery;
      delete target.approvedPartial;
      delete target.lastUnmet;
      delete target.lastUnmetGuard;
    }
    clearActionApprovalState(target);
    target.result = "用户停止：续做前核对外部操作，不要重放。";
    for (const session of stopSessions) this.runtime.cancel(session);
    this.store.afterCommit(() => {
      this.releaseWorkspace(target.id, false, undefined, true);
      if (stopSessions.length) void this.runtime.cleanupTaskBackground?.(stopSessions);
    });
    if (!this.busy.has(target.id)) target.finishedAt = now;
    return { sessions: stopSessions, wasActive };
  }
  private stopTaskInState(_s: EmployeeState, target: Task, now: number): { sessions: string[]; wasActive: boolean } {
    return this.stopTask(target, now);
  }
  /** Spawn an independent immutable per-run child task for a recurring Schedule Template (shared workspace, fresh workSession). */
  private spawnScheduleChild(
    s: EmployeeState,
    template: Task,
    now: number,
    trigger: "schedule" | "manual" | "queued_catchup",
    initialStatus: "running" | "queued",
  ): Task {
    const stats = (template.scheduleStats = { ...emptyScheduleStats(), ...(template.scheduleStats || {}) });
    if (stats.totalRuns === 0 && !stats.latestDeliveredSummary && (template.workSession || template.summary || template.result)) {
      const legacySummary = excerpt(template.summary || template.result, 400);
      if (legacySummary) stats.latestDeliveredSummary = legacySummary;
    }
    const runSeq = stats.totalRuns + 1;
    const childId = id("t");
    const execution = template.execution ? clone(template.execution) : this.bindExecution(s).execution;
    const titleSnap = templateDisplayTitle(template);
    const pendingCheckpoint = stats.latestRunPendingCheckpoint ? clip(stats.latestRunPendingCheckpoint, 800) : undefined;
    delete stats.latestRunPendingCheckpoint;
    const priorRun: PriorScheduleRunSnapshot | undefined =
      stats.latestRunId && stats.latestRunId !== childId && (stats.latestRunSummary || stats.latestRunStatus || pendingCheckpoint)
        ? {
            id: stats.latestRunId,
            ...(typeof stats.latestRunSeq === "number" ? { runSeq: stats.latestRunSeq } : {}),
            ...(typeof stats.latestRunAt === "number" ? { at: stats.latestRunAt } : {}),
            ...(stats.latestRunStatus ? { status: stats.latestRunStatus } : {}),
            silent: Boolean(stats.latestRunSilent),
            ...(stats.latestRunSummary ? { summary: clip(stats.latestRunSummary, 400) } : {}),
            ...(pendingCheckpoint ? { cycleHandedOff: true, pendingCheckpoint } : {}),
          }
        : undefined;
    const handoffBits: string[] = [];
    if (stats.latestRunSeq && stats.latestRunSummary) {
      handoffBits.push(`上轮(#${stats.latestRunSeq},${stats.latestRunSilent ? "静默" : stats.latestRunStatus || "done"}): ${clip(stats.latestRunSummary, 160)}`);
    }
    if (stats.latestDeliveredSummary && stats.latestDeliveredSummary !== stats.latestRunSummary) {
      handoffBits.push(`最近交付: ${clip(stats.latestDeliveredSummary, 180)}`);
    }
    const priorRunHandoff = handoffBits.length ? clip(handoffBits.join(" | "), 400) : undefined;
    const standingSupplements = standingAnswer(normalizeScheduleRules(template).active);
    const child: Task = {
      id: childId,
      ...(template.rsi && { rsi: { kind: "scan" as const, observationV1:this.runtime.observationV1, planId: template.id, source: template.rsi.source } }),
      creatorId: taskCreator(template, s.ownerId), tag: template.tag,
      ...(template.title ? { title: template.title } : {}),
      text: template.text,
      status: initialStatus,
      createdAt: now,
      profile: template.profile || "lightweight",
      ...(template.workKind && { workKind: template.workKind }),
      cwd: template.cwd || s.cwd,
      ...(template.workspaceId ? { workspaceId: template.workspaceId } : {}),
      owner: clone(template.owner || { token: s.ownerId || "", name: "" }),
      employeeId: this.employeeId,
      execution,
      ...(template.deviceOnly ? { deviceOnly: true } : {}),
      ...(template.group ? { group: clone(template.group) } : {}),
      ...(template.chatSource ? { chatSource: clone(template.chatSource) } : {}),
      ...(template.attachments ? { attachments: clone(template.attachments) } : {}),
      key: "",
      origin: template.id,
      scheduleTemplateId: template.id,
      runSeq,
      scheduleFiredAt: now,
      ...(template.schedule?.dueAt && template.schedule.dueAt > now ? { scheduleNextDueAt: template.schedule.dueAt } : {}),
      scheduleTrigger: trigger,
      scheduleByOwner: template.schedule?.byOwner !== false && (!template.group || Boolean(template.group.byOwner)),
      scheduleRequest: template.schedule?.request || template.text,
      templateTitle: titleSnap,
      ...(priorRun ? { priorRun } : {}),
      ...(priorRunHandoff ? { priorRunHandoff } : {}),
      ...(standingSupplements ? { answer: standingSupplements } : {}),
      wake: {
        id: trigger === "manual" ? `schedule:manual:${now}` : `schedule:${now}`,
        kind: "schedule",
        at: now,
        text: [...String(template.schedule?.request || template.text || "")].slice(0, 200).join(""),
        item: String(template.key || template.id),
        userInitiated: trigger === "manual",
      },
      proactive: trigger !== "manual",
      nextCheckAt: 0,
      plan: [],
      progress: [],
      seenEvents: [],
      seenEvidence: [],
      inbox: [],
      waiting: "",
    };
    stats.totalRuns = runSeq;
    stats.activeRunId = child.id;
    stats.activeRunStatus = child.status;
    delete stats.activeRunNextCheckAt;
    delete stats.activeRunCheckpoint;
    delete stats.activeRunWaitCount;
    delete stats.activeRunHandoffPending;
    stats.latestRunId = child.id;
    stats.latestRunSeq = runSeq;
    stats.latestRunAt = now;
    stats.latestRunStatus = child.status;
    delete stats.latestRunEndedAt;
    delete stats.latestRunSilent;
    s.tasks.push(child);
    return child;
  }
  /** Sync a recurring Schedule Template's `scheduleStats` when a child run transitions or finishes; prunes excess pure-silent ended children (>50). */
  private syncTemplateFromChild(s: EmployeeState, child: Task, now: number): { pruneSessions: string[]; triggerCatchup: boolean } {
    if (!child.scheduleTemplateId) return { pruneSessions: [], triggerCatchup: false };
    const template = s.tasks.find((item) => item.id === child.scheduleTemplateId);
    if (!template) return { pruneSessions: [], triggerCatchup: false };
    const stats = (template.scheduleStats = { ...emptyScheduleStats(), ...(template.scheduleStats || {}) });
    if (typeof child.runSeq === "number" && child.runSeq > stats.totalRuns) stats.totalRuns = child.runSeq;
    if (!ended(child.status)) {
      stats.activeRunId = child.id;
      stats.activeRunStatus = child.status;
      if (child.status === "deferred") {
        if (typeof child.nextCheckAt === "number" && child.nextCheckAt > 0) stats.activeRunNextCheckAt = child.nextCheckAt;
        else delete stats.activeRunNextCheckAt;
        if (child.checkpoint) stats.activeRunCheckpoint = excerpt(child.checkpoint, 120);
        else delete stats.activeRunCheckpoint;
        if (typeof child.waitCount === "number" && child.waitCount > 0) stats.activeRunWaitCount = child.waitCount;
        else delete stats.activeRunWaitCount;
        if (child.waitYieldToNextCycle) stats.activeRunHandoffPending = true;
        else delete stats.activeRunHandoffPending;
      } else {
        delete stats.activeRunNextCheckAt;
        delete stats.activeRunCheckpoint;
        delete stats.activeRunWaitCount;
        delete stats.activeRunHandoffPending;
      }
      if (stats.latestRunId === child.id) stats.latestRunStatus = child.status;
      if (["waiting", "approval"].includes(child.status) && template.schedule?.queuedFire) {
        delete template.schedule.queuedFire;
        if (template.schedule.repeat && !(template.schedule.dueAt > 0) && !ended(template.status)) {
          const beforeSnap = scheduleAuditSnapshot(template);
          template.status = "done";
          template.nextCheckAt = 0;
          template.finishedAt = now;
          appendScheduleAudit(template, {
            at: now,
            source: "system",
            action: "exhausted",
            before: beforeSnap,
            after: scheduleAuditSnapshot(template),
            note: "有限周期定时已到结束边界",
          });
        }
      }
      return { pruneSessions: [], triggerCatchup: false };
    }
    if (!child._statsCounted) {
      child._statsCounted = true;
      if (child.rsi?.kind === "scan" && ["done","failed"].includes(child.status)) {
        settleRsi(s.tasks, template, child, now);
      }
      if (child.status === "done" && child.silent) stats.silentRuns++;
      else if (child.status === "done") stats.deliveredRuns++;
      else stats.failedRuns++;
    }
    if (stats.activeRunId === child.id) {
      delete stats.activeRunId;
      delete stats.activeRunStatus;
      delete stats.activeRunNextCheckAt;
      delete stats.activeRunCheckpoint;
      delete stats.activeRunWaitCount;
      delete stats.activeRunHandoffPending;
    }
    if (child.cycleHandedOff) {
      stats.consecutiveHandoffs = (stats.consecutiveHandoffs || 0) + 1;
      if (child.handoffCarried && child.checkpoint) {
        stats.latestRunPendingCheckpoint = clip(String(child.checkpoint).trim(), 800);
      } else {
        delete stats.latestRunPendingCheckpoint;
      }
    } else {
      delete stats.consecutiveHandoffs;
      delete stats.latestRunPendingCheckpoint;
    }
    if (!stats.latestRunSeq || (child.runSeq || 0) >= stats.latestRunSeq) {
      stats.latestRunId = child.id;
      stats.latestRunSeq = child.runSeq;
      stats.latestRunAt = child.scheduleFiredAt || child.createdAt;
      stats.latestRunEndedAt = child.finishedAt || now;
      stats.latestRunStatus = child.status;
      stats.latestRunSilent = Boolean(child.silent);
      stats.latestRunSummary = excerpt(child.summary || child.result, 300) || undefined;
    }
    if (child.status === "done" && !child.silent) {
      stats.latestDeliveredRunId = child.id;
      stats.latestDeliveredAt = child.finishedAt || now;
      stats.latestDeliveredSummary = excerpt(child.summary || child.result, 400) || undefined;
      template.summary = child.summary || excerpt(child.result, 400);
      template.result = child.summary || child.result;
    }
    let triggerCatchup = false;
    if (template.schedule?.queuedFire) {
      if (child.status === "done" && !ended(template.status)) {
        template.nextCheckAt = Math.min(template.nextCheckAt || now, now);
        triggerCatchup = true;
      } else {
        delete template.schedule.queuedFire;
      }
    }
    if (
      !triggerCatchup &&
      template.schedule?.repeat &&
      !(template.schedule.dueAt > 0) &&
      !template.schedule.queuedFire &&
      !ended(template.status)
    ) {
      const beforeSnap = scheduleAuditSnapshot(template);
      template.status = "done";
      template.nextCheckAt = 0;
      template.finishedAt = now;
      appendScheduleAudit(template, {
        at: now,
        source: "system",
        action: "exhausted",
        before: beforeSnap,
        after: scheduleAuditSnapshot(template),
        note: "有限周期定时已完成全部拍次",
      });
    }
    const pruneSessions: string[] = [];
    if (child.status === "done" && child.silent) {
      const pureSilent = s.tasks
        .filter(
          (c) =>
            c.scheduleTemplateId === template.id &&
            c.status === "done" &&
            c.silent === true &&
            !c.deliverable &&
            !c.deliverableFiles?.length &&
            !c.preview &&
            !c.stepOutputs?.length,
        )
        .sort((a, b) => (a.runSeq || 0) - (b.runSeq || 0) || (a.createdAt || 0) - (b.createdAt || 0));
      if (pureSilent.length > SCHEDULE_SILENT_RUN_RETENTION) {
        const drop = pureSilent.slice(0, pureSilent.length - SCHEDULE_SILENT_RUN_RETENTION);
        const dropIds = new Set(drop.map((c) => c.id));
        s.tasks = s.tasks.filter((item) => !dropIds.has(item.id));
        for (const old of drop) {
          if (old.workSession) pruneSessions.push(old.workSession);
          if (old.computerSession) pruneSessions.push(old.computerSession);
        }
      }
    }
    return { pruneSessions, triggerCatchup };
  }
  /** Auto-settle a model-deferred (task_wait) recurring child at a cycle boundary or wake-skip, preserving bounded checkpoint handoff. */
  private autoSettleDeferredChild(
    s: EmployeeState,
    template: Task,
    child: Task,
    now: number,
    opts: { reason: "cycle_boundary" | "wake_skip"; clearQueuedFire?: boolean },
  ): { pruneSessions: string[]; childId: string; sessions: string[] } {
    const handoffCheckpoint = String(child.checkpoint || "").trim();
    const stats = (template.scheduleStats = { ...emptyScheduleStats(), ...(template.scheduleStats || {}) });
    const prevConsecutive = stats.consecutiveHandoffs || 0;
    const canHandoff = Boolean(handoffCheckpoint) && prevConsecutive < RECURRING_MAX_CONSECUTIVE_HANDOFFS;
    child.status = "done";
    child.silent = true;
    child.delivered = false;
    child.finishedAt = now;
    child.nextCheckAt = 0;
    child.cycleHandedOff = true;
    child.handoffCarried = canHandoff;
    delete child.waitYieldToNextCycle;
    child.result =
      opts.reason === "wake_skip"
        ? canHandoff
          ? `热心市民睡眠期间已跨过定时周期，原异步等待已自动收口并交接给后续周期：\n${handoffCheckpoint}`
          : "热心市民睡眠期间已跨过定时周期，原异步等待已自动收口。"
        : canHandoff
          ? `本轮周期已到达下一拍边界，原异步等待已自动收口并交接给下一拍：\n${handoffCheckpoint}`
          : `本轮周期已到达下一拍边界，原异步等待已自动收口${handoffCheckpoint && !canHandoff ? "（连续跨周期交接已达上限，不再延续旧恢复点）" : ""}。`;
    child.summary = excerpt(
      canHandoff ? `异步等待跨周期交接：${handoffCheckpoint}` : "异步等待跨周期已自动收口",
      200,
    );
    if (opts.clearQueuedFire && template.schedule) delete template.schedule.queuedFire;
    const sync = this.syncTemplateFromChild(s, child, now);
    const sessions = [...new Set([child.workSession, child.computerSession].filter((v): v is string => typeof v === "string" && !!v))];
    return { pruneSessions: sync.pruneSessions, childId: child.id, sessions };
  }
  /** 重复周期的一轮结束：还是这一条，下一拍再做用户点名的那一件，不补跑错过的每一拍。 */
  private armSchedule(task: Task, now: number, boundarySeq = 0) {
    const schedule = task.schedule;
    if (!schedule?.repeat) return;
    const upcoming = schedule.dueAt > now ? schedule.dueAt : nextRepeatDue(schedule.repeat, now);
    delete schedule.queuedFire;
    if (!upcoming) {
      const beforeSnap = scheduleAuditSnapshot(task);
      task.status = "done";
      task.nextCheckAt = 0;
      task.finishedAt = now;
      appendScheduleAudit(task, {
        at: now,
        source: "system",
        action: "exhausted",
        before: beforeSnap,
        after: scheduleAuditSnapshot(task),
        note: "有限周期定时已完成全部拍次",
      });
      return;
    }
    schedule.dueAt = upcoming;
    task.status = "deferred";
    task.nextCheckAt = upcoming;
    task.finishedAt = 0;
    task.completion = "";
    task.plan = [];
    delete task.baselinePlan;
    delete task.gateProgress;
    delete task.deliveryQuality;
    delete task.deliveryReviewStatus;delete task.hostAcceptance;
    delete task.deliveryObjection;
    delete task.caveats;
    delete task.resumedFromWorkspaceLock;
    delete task.idleTurnNudges;
    delete task.outlineReviewRequired;
    delete task.outlineReferences;
    delete task.outlineReview;
    delete task.partialDelivery;
    delete task.approvedPartial;
    delete task.hadApprovedPartial;
    clearActionApprovalState(task);
    delete task.lastUnmet;
    delete task.lastUnmetGuard;
    delete task.deliverableNeeded;
    delete task.deliverableWarned;
    clearTurnNudges(task);
    task.settlePreferred = false;
    delete task.waitStreak;
    delete task.waitCount;
    delete task.waitFirstAt;
    delete task.deferKind;
    delete task.waitYieldToNextCycle;
    delete task.cycleHandedOff;
    delete task.handoffCarried;
    delete task.bgParkCount;
    delete task.bgParkCapped;
    delete task.hadRecovery;
    delete task.toldUserAt;
    task.cycleBaselineRevision = task.revision || 0;
    task.cycleBoundaryAt = now;
    if (boundarySeq > 0) task.cycleBoundarySeq = Math.max(task.cycleBoundarySeq || 0, boundarySeq);
    if (!task.supplementPending) task.answer = "";
    task.checkpoint = `用户要求按这个周期重复：${schedule.request}。下一拍 ${beijingDateTime(upcoming)}，只做这一件。`;
  }
  async tick(now = Date.now(), opts: TickOptions = {}): Promise<TickResult> {
    if (this.closed || this.deleting || this.deleted || this.resetting || (this.root || this).starting || this.isDraining() || this.isBudgetPaused()) {
      return { ...EMPTY_TICK };
    }
    const probe = await this.probeRunnableState(now);
    const limits = schedulerLimits(await (this.runtime.systemConfig ? this.runtime.systemConfig() : this.runtime.config()));
    return this.tickFromProbe(now, opts, probe, limits);
  }
  private async tickFromProbe(
    now: number, opts: TickOptions, probe: SchedulerProbe, limits: ReturnType<typeof schedulerLimits>,
  ): Promise<TickResult> {
    const root = this.root || this;
    const updateContention = opts.updateContention ?? true;
    if (this.closed || root.stopping || this.deleting || this.deleted || this.resetting || root.starting || this.isDraining() || this.isBudgetPaused() || probe.sleeping || !probe.hasTasks) {
      if (updateContention) this.clearSlotContention();
      return { ...EMPTY_TICK };
    }
    const mode = opts.mode ?? "all";
    const maxClaim = opts.maxClaim ?? (mode === "maintenance" ? 0 : Infinity);
    const { desk, hasPhase1, hasPhase2, hasDeferredQuantum, nextWakeAt } = probe;
    const hasMoreRunnable = hasPhase1 || hasPhase2 || hasDeferredQuantum;
    const localFull = this.occupied() >= limits.perEmployee;
    const globalFull = root.occupiedTotal() >= limits.global;
    const canClaim = maxClaim > 0 && !localFull && !globalFull && (
      mode === "all" ? hasMoreRunnable : mode === "phase1" ? hasPhase1 :
      mode === "phase2" ? hasPhase2 : mode === "quantum_fallback" && hasDeferredQuantum
    );
    if (!probe.hasMaintenance && !canClaim) {
      const localContended = hasMoreRunnable && localFull;
      const globalContended = hasMoreRunnable && !localFull && globalFull;
      if (updateContention) this.setSlotContention(globalContended, localContended);
      if (Number.isFinite(nextWakeAt)) this.wake(nextWakeAt);
      return { claimed: 0, hasPhase1, hasPhase2, hasDeferredQuantum, hasMoreRunnable, nextWakeAt, globalContended, localContended };
    }
    const matchesMode = (t: Task) => mode === "all" || mode === (
      t.backgroundWait?.ready ? "phase1" : t.quantumYield?.deferOnce ? "quantum_fallback" : "phase2"
    );
    // Use the normal tenant round-robin phase-1 lane, including atomic writer
    // serialization with fresh task claims. No separate timer races a new claim.
    if(maxClaim>0 && (mode==="all"||mode==="phase1") && this.tabResumeQueue.size){
      let rollback:(()=>void)|undefined,took=false;
      try{took=await this.store.transaction(async()=>{
        if(this.occupied()>=limits.perEmployee||root.occupiedTotal()>=limits.global)return false;
        for(const req of this.tabResumeQueue.values()){
          if(!req.current()){req.reject();continue;}
          rollback=req.rollback;req.reserve();this.store.afterCommit(()=>req.restore());return true;
        }
        return false;
      })}catch(error){rollback?.();throw error;}
      if(took)return {...EMPTY_TICK,claimed:1,hasPhase1:true,hasPhase2,hasDeferredQuantum,nextWakeAt,hasMoreRunnable:true};
    }
    const jobs: Task[] = [];
    const cappedWaiting: string[] = [];
    let next = Infinity,
      changed = false,
      resHasPhase1 = false,
      resHasPhase2 = false,
      resHasDeferredQuantum = false,
      resGlobalContended = false,
      resLocalContended = false;
    // One transaction: the snapshot this pass judges (orphans, due schedules, slots) is the one it saves.
    try {
      await this.store.transaction(async () => {
        let s = await loadTaskRows(this.store, this.employeeId, await this.profile(), "tick") as EmployeeState;
        // At a cycle boundary autoSettleDeferredChild prunes old silent siblings.
        // Only that path needs ended tasks, never the common claim/receipt path.
        const dueTemplates = new Set(s.tasks.filter(t => isScheduleTemplate(t) &&
          (t.schedule!.queuedFire || (t.schedule!.dueAt > 0 && t.schedule!.dueAt <= now))).map(t => t.id));
        if (dueTemplates.size && s.tasks.some(t => t.scheduleTemplateId && dueTemplates.has(t.scheduleTemplateId) && isModelDeferredChild(t))) {
          s = await loadTaskRows(this.store, this.employeeId, await this.profile(), "all") as EmployeeState;
        }
        if (this.closed || root.stopping || this.deleting || this.deleted || this.resetting || s.sleeping || this.isDraining() || this.isBudgetPaused()) return;
        if (s.rsiEnabled) {
          const plans = new Map(s.tasks.filter(t => t.rsi?.kind === "plan").map(t => [t.id, t]));
          const live = s.tasks.filter(t => t.rsi && !ended(t.status));
          const allowedOwner = !live.length || (!!s.ownerId && await this.activeSchedulerOwner(s.ownerId));
          const invalidOrigins=new Set<string>();
          if(allowedOwner)for(const plan of plans.values())
            if(!ended(plan.status)&&!await this.rsiOriginAllowed(plan,s.ownerId))invalidOrigins.add(plan.id);
          for (const t of live) {
            if (ended(t.status) || (allowedOwner && !invalidOrigins.has(t.rsi!.planId) && currentRsiPlan(plans.get(t.rsi!.planId), t, s.ownerId, s.instruction))) continue;
            this.fenceRsiChild(t, now);
            if (t.rsi?.kind === "plan") { t.rsi.authorityInvalid=true; this.retireRsiScope(s, t, now); }
            changed = true;
          }
          if (syncRsiGroups(s.tasks.filter(t => !t.rsi || !ended(t.status)), now)) changed = true;
        }
        for (const task of s.tasks) {
          if (task.rsi && (!s.rsiEnabled || rsiPaused(s.tasks.find(p=>p.id===task.rsi!.planId)))) continue;
          const session = task.side === "computer" ? task.computerSession : task.workSession;
          const marker = task.backgroundWait, live = this.suspensions.get(task.id);
          if (marker && isParked(task.status)) {
            this.clearBackgroundWait(task);
            changed = true;
            continue;
          }
          if (!ended(task.status) && marker && !marker.ready) {
            if (marker.session === session && live?.token === marker.token && live.ready) {
              const deliveredText = live.wait.format ? live.wait.format(live.ready.text) : backgroundResultText(live.ready.text);
              const message = await this.store.append(marker.session, {
                role: "user", text: deliveredText, ...(live.wait.backgroundReceipt && { backgroundReceipt: true }),
                  ...(live.wait.outcomes && { backgroundJobs:live.wait.outcomes() }),
                  ...(live.wait.isProgress?.() && { backgroundProgress: true }),
              });
              marker.ready = true;
              task.status = (task.nextCheckAt || 0) > now ? "deferred" : "queued";
              task.queueReason = "后台结果已就绪，等待执行名额后续做。";
              if (task.scheduleTemplateId) this.syncTemplateFromChild(s, task, now);
              changed = true;
              this.store.afterCommit(() => {
                this.suspensions.delete(task.id);
                live.wait.acknowledge?.();
                this.runtime.emit("message_end", message, marker.session);
              });
            } else if (!this.busy.has(task.id) && (!live || live.token !== marker.token || marker.session !== session)) {
              // Zombie self-heal: backgroundWait has no live suspension handle -> clear and recover cleanly.
              const staleSession = marker.session;
              const staleToken = marker.token;
              delete task.backgroundWait;
              const due = task.nextCheckAt || 0;
              const before = task.status;
              const nextStatus = this.recover(
                task,
                "后台等待句柄已失效，自动自愈恢复；原会话续做，先核对实际状态，不自动重跑已启动的操作。",
                now,
                undefined,
                "restart",
              );
              if (nextStatus === "recovering") task.nextCheckAt = Math.max(task.nextCheckAt, due);
              else if (nextStatus === "waiting" && before !== "waiting") cappedWaiting.push(task.id);
              if (task.scheduleTemplateId) this.syncTemplateFromChild(s, task, now);
              changed = true;
              this.store.afterCommit(() => {
                this.unpinParkedWorkspace(task.id, staleToken, false);
                this.releaseWorkspace(task.id);
                if (staleSession) this.runtime.cancel(staleSession);
              });
            }
          }
          if (task.status === "running" && !this.busy.has(task.id) && !this.runtime.isRunning(session)) {
            const nextStatus = this.recover(task, "执行者已退出，修复遗留运行状态；续做前检查外部操作。", now, undefined, "restart");
            if (nextStatus === "waiting") cappedWaiting.push(task.id);
            if (task.scheduleTemplateId) this.syncTemplateFromChild(s, task, now);
            changed = true;
          }
        }
        // 只为已经记下的定时醒一次。正在跑的那一拍到点了就排队，不另开、不打断；模型 task_wait 跨周期则自动收口并交接恢复点。
        const autoSettledCleanup: Array<{ pruneSessions: string[]; childId: string; sessions: string[] }> = [];
        for (const t of s.tasks) {
          if (t.rsi && (!s.rsiEnabled || rsiPaused(s.tasks.find(p=>p.id===t.rsi!.planId)))) continue;
          const due = t.schedule?.repeat ? t.schedule.dueAt || 0 : 0;
          const hasQueuedFire = Boolean(t.schedule?.repeat && t.schedule.queuedFire);
          if ((!due && !hasQueuedFire) || ["stopped", "cancelled", "sealed", "done"].includes(t.status)) continue;
          if (isScheduleTemplate(t) && !isLegacyInFlightCycle(t)) {
            const activeChild = this.activeChildOf(s, t.id);
            if (activeChild) {
              if (due > 0 && due <= now && isHeldScheduleReview(activeChild)) {
                if (this.busy.has(activeChild.id)) {
                  next = Math.min(next, now + 1000);
                  continue;
                }
                await this.discardUnverifiedDraft(activeChild);
                activeChild.status = "failed";
                activeChild.finishedAt = now;
                activeChild.nextCheckAt = 0;
                activeChild.delivered = false;
                activeChild.result = "本轮复核未通过，未交付。已到下一定时周期，不重放本轮操作。";
                delete activeChild.waiting;
                delete activeChild.waitingAssist;
                this.note(s, activeChild, "progress", "热心市民", activeChild.result);
                const sync = this.syncTemplateFromChild(s, activeChild, now);
                autoSettledCleanup.push({ childId: activeChild.id, pruneSessions: sync.pruneSessions,
                  sessions: [...new Set([activeChild.workSession, activeChild.computerSession].filter((id): id is string => !!id))] });
                changed = true;
              } else if (isModelDeferredChild(activeChild) && !this.busy.has(activeChild.id) && (hasQueuedFire || (due > 0 && due <= now))) {
                autoSettledCleanup.push(this.autoSettleDeferredChild(s, t, activeChild, now, { reason: "cycle_boundary" }));
                changed = true;
              } else if (due > now) {
                next = Math.min(next, due);
              } else if (due > 0) {
                const upcoming = nextRepeatDue(t.schedule!.repeat!, now, { fromSlot: true });
                const runnableChild =
                  ["queued", "running", "recovering"].includes(activeChild.status) ||
                  (activeChild.status === "deferred" && (Boolean(activeChild.backgroundWait) || Boolean(activeChild.backoffYield)));
                if (upcoming) {
                  t.schedule!.dueAt = upcoming;
                  t.nextCheckAt = upcoming;
                  next = Math.min(next, upcoming);
                  if (runnableChild && !t.schedule!.queuedFire) {
                    t.schedule!.queuedFire = { at: now, eventId: `schedule:${due}` };
                  }
                } else {
                  t.schedule!.dueAt = 0;
                  t.nextCheckAt = 0;
                  if (runnableChild) {
                    if (!t.schedule!.queuedFire) {
                      t.schedule!.queuedFire = { at: now, eventId: `schedule:${due}` };
                    }
                  } else {
                    const beforeSnap = scheduleAuditSnapshot(t);
                    t.status = "done";
                    t.finishedAt = now;
                    appendScheduleAudit(t, {
                      at: now,
                      source: "system",
                      action: "exhausted",
                      before: beforeSnap,
                      after: scheduleAuditSnapshot(t),
                      note: "有限周期定时已到达最后边界",
                    });
                  }
                }
                changed = true;
              }
            }
            continue;
          }
          if (due > now) next = Math.min(next, due);
          else if (isLegacyInFlightCycle(t) && isModelDeferredChild(t) && !this.busy.has(t.id) && due > 0) {
            delete t.waitStreak;
            delete t.waitCount;
            delete t.waitFirstAt;
            delete t.deferKind;
            delete t.waitYieldToNextCycle;
            t.nextCheckAt = due;
            changed = true;
          } else if (this.busy.has(t.id) || t.status === "running" || t.backgroundWait) {
            if (!t.schedule!.queuedFire) {
              t.schedule!.queuedFire = { at: now, eventId: `schedule:${due}` };
              changed = true;
            }
          }
        }
        let globalSlots = limits.global - root.occupiedTotal();
        let localSlots = limits.perEmployee - this.occupied();
        const writers = root.writers;
        // First let another task take the slot. Then count waiting time from the
        // yield or due time, so continuous foreground arrivals cannot starve older work.
        const queuedAt = (t: Task) => t.quantumYield?.at ?? t.schedule?.queuedFire?.at ?? (t.nextCheckAt || t.schedule?.dueAt || t.createdAt || 0);
        const rank = (t: Task) => {
          if (t.backgroundWait?.ready) return 0;
          if (t.quantumYield?.deferOnce) return 3;
          if (t.rsi) return 2;
          if (now - queuedAt(t) >= FOREGROUND_PREFERENCE_MS) return 1;
          return t.quantumYield || t.schedule || t.scheduleTemplateId || t.proactive ? 2 : 1;
        };
        const blockedWork=await rsiFlow(s.tasks,this.store,this.employeeId);
        const failedPlans=new Set<string>();
        const ordered = [...s.tasks].sort((a, b) => rank(a) - rank(b) || workPriority(a)-workPriority(b) || queuedAt(a) - queuedAt(b)
          || Number(!!a.quantumYield) - Number(!!b.quantumYield));
        let claimed = 0;
        for (const t of ordered) {
          if (t.rsi && (!s.rsiEnabled || rsiPaused(s.tasks.find(p=>p.id===t.rsi!.planId)))) continue;
          if(blockedWork.has(t.id)){
            if(blockedWork.get(t.id)==="failed"){
              t.status="failed";
              t.finishedAt=now;
              t.nextCheckAt=0;
              t.result="前置工作没有通过完整验收，本项未执行。请根据实际缺口重新安排。";
              refillRsi(s.tasks,t,now);
              failedPlans.add(t.rsi!.planId);
              changed=true;
            }
            continue;
          }
          if (isScheduleTemplate(t) && !isLegacyInFlightCycle(t)) {
            if (ended(t.status)) continue;
            if (this.activeChildOf(s, t.id)) continue;
            const waitClient = t.deviceOnly && t.execution?.localAgent ? t.execution.clientId : undefined;
            if (waitClient && !this.waitClientReady(t.execution?.ownerId || s.ownerId, waitClient)) continue;
            // Commit terminal dependency failures before making a fresh claim.
            if(failedPlans.has(t.id))continue;
            const due = rsiWakeReady(s.tasks,t) ? now : t.schedule?.dueAt || 0;
            const hasQueuedFire = Boolean(t.schedule?.queuedFire);
            if (!hasQueuedFire && due > now) {
              next = Math.min(next, due);
              continue;
            }
            if (!hasQueuedFire && due <= 0) continue;
            if (claimed >= maxClaim || !matchesMode(t)) {
              resHasPhase2 = true;
              continue;
            }
            if (globalSlots <= 0 || localSlots <= 0) {
              resHasPhase2 = true;
              continue;
            }
            if(t.rsi?.kind==="plan"&&rsiWorkPending(s.tasks,t)){
              // Never let a fallback poll, queued fire, or restart overtake
              // a live batch. The final receipt normally advances the deadline.
              t.rsi.awaitingWork=true;
              t.nextCheckAt=t.schedule!.dueAt=now+2*60_000;
              delete t.schedule!.queuedFire;next=Math.min(next,t.nextCheckAt);changed=true;continue;
            }
            if (t.rsi && rsiFull(s.tasks)) {
              t.rsi.capacityWait=true;
              t.nextCheckAt = t.schedule!.dueAt = now + 10 * 60_000;
              delete t.schedule!.queuedFire;
              next = Math.min(next, t.nextCheckAt);
              changed = true;
              continue;
            }
            if(t.rsi?.kind==="plan"&&t.rsi.source==="chat"){
              const state=await this.pendingRsiHandoff(t,s.ownerId,now);
              if(state!=="ready"){
                if(state==="closed"){this.fenceRsiChild(t,now);t.rsi.authorityInvalid=true;this.retireRsiScope(s,t,now);}
                else next=Math.min(next,t.nextCheckAt);
                changed=true;continue;
              }
            }
            const trigger = hasQueuedFire ? "queued_catchup" : "schedule";
            if (due <= now) {
              const upcoming = nextRepeatDue(t.schedule!.repeat!, now, { fromSlot: true });
              if (upcoming) {
                t.schedule!.dueAt = upcoming;
                t.nextCheckAt = upcoming;
                next = Math.min(next, upcoming);
              } else {
                const beforeSnap = scheduleAuditSnapshot(t);
                t.status = "done";
                t.nextCheckAt = 0;
                t.finishedAt = now;
                appendScheduleAudit(t, {
                  at: now,
                  source: "system",
                  action: "exhausted",
                  before: beforeSnap,
                  after: scheduleAuditSnapshot(t),
                  note: "有限周期定时已触发最后一次执行",
                });
              }
            } else {
              t.nextCheckAt = due;
              next = Math.min(next, due);
            }
            delete t.schedule!.queuedFire;
            if(t.rsi?.kind==="plan"){delete t.rsi.nextScanAt;delete t.rsi.capacityWait;delete t.rsi.awaitingWork;}
            const child = this.spawnScheduleChild(s, t, now, trigger, "running");
            this.busy.set(child.id, { computer: false, session: "", ...(child.rsi && {rsi: true as const}) });
            globalSlots--;
            localSlots--;
            claimed++;
            jobs.push(Object.assign(clone(child), { _scheduledFire: true }));
            changed = true;
            continue;
          }
          const canStart = ["queued", "deferred", "recovering"].includes(t.status) || (t.status === "failed" && !!t.schedule);
          if (this.busy.has(t.id) || !canStart || (t.backgroundWait && !t.backgroundWait.ready))
            continue;
          if (t.waitYieldToNextCycle && t.scheduleTemplateId) {
            const parentTpl = s.tasks.find((x) => x.id === t.scheduleTemplateId);
            const parentReady = Boolean(
              parentTpl &&
                !ended(parentTpl.status) &&
                (Boolean(parentTpl.schedule?.queuedFire) || ((parentTpl.schedule?.dueAt || 0) > 0 && parentTpl.schedule!.dueAt <= now)),
            );
            if (parentReady) continue;
          }
          // 这台设备还没回连（或已待命）：不派发、不换设备、不改到服务端执行。
          const waitClient = (t.status === "recovering" ? t.recovery?.waitClient : undefined) || (t.deviceOnly && t.execution?.localAgent ? t.execution.clientId : undefined);
          if (waitClient && !this.waitClientReady(t.execution?.ownerId || s.ownerId, waitClient)) continue;
          if ((t.nextCheckAt || 0) > now) {
            next = Math.min(next, t.nextCheckAt);
            continue;
          }
          if (this.runtime.isRunning(t.side === "computer" ? t.computerSession : t.workSession)) { next = Math.min(next, now + 1000); continue; }
          const computer = t.side === "computer" || t.profile === "computer";
          if (t.workspaceWait && workspaceBusy(writers, t.workspaceWait.key, t.id, !!t.workspaceWait.container)) continue;
          const isPhase1 = !!t.backgroundWait?.ready;
          const isDeferredQuantum = !!t.quantumYield?.deferOnce;
          const recordRemaining = () => {
            if (isPhase1) resHasPhase1 = true;
            else if (isDeferredQuantum) resHasDeferredQuantum = true;
            else resHasPhase2 = true;
          };
          if (computer) {
            if ([...this.busy.values()].some((v) => v.computer)) continue;
            if (this.locked || (mode !== "maintenance" && (!desk?.available || desk.locked))) {
              next = Math.min(next, now + 2000);
              continue;
            }
            if (s.desktopAskAfter > now) {
              next = Math.min(next, s.desktopAskAfter);
              continue;
            }
          }
          if (claimed >= maxClaim || !matchesMode(t)) {
            recordRemaining();
            continue;
          }
          if (globalSlots <= 0 || localSlots <= 0) {
            recordRemaining();
            continue;
          }
          if (computer && desk) {
            let takeover = this.takeovers.get(t.id);
            const idle =
              desk.source === "isolated-chromium" ||
              Math.min(desk.idleMs, now - this.lastActivity) >=
                s.idleMinutes * 60000;
            if (!idle && !takeover) {
              takeover = { until: now + s.takeoverSeconds * 1000, accepted: false };
              this.takeovers.set(t.id, takeover);
              this.runtime.emit("employee_takeover", {
                id: t.id,
                text: t.handoff || t.text,
                deadline: takeover.until,
              });
            }
            if (takeover && !takeover.accepted && takeover.until > now) {
              next = Math.min(next, takeover.until);
              continue;
            }
            this.takeovers.delete(t.id);
            t.side = "computer";
          }
          this.busy.set(t.id, { computer, session: "", ...(t.rsi && {rsi: true as const}) });
          globalSlots--;
          localSlots--;
          claimed++;
          if (t.workspaceWait) {
            writers.set(t.workspaceWait.key, {
              taskId: t.id,
              hold: !!t.workspaceWait.hold,
              holders: new Set([`turn:${t.id}`]),
              executions: new Set(),
              ...(t.workspaceWait.container ? { container: true } : {}),
            });
            delete t.workspaceWait;
            t.resumedFromWorkspaceLock = true;
          }
          const prevBgToken = t.backgroundWait?.token;
          const steerWake = !!t.backgroundWait?.steerWake;
          const resumingResult = !!t.backgroundWait;
          const resumingQuantum = !!t.quantumYield;
          const resumingBackoff = !!t.backoffYield;
          if (prevBgToken) {
            // A rolled-back claim must leave its background writer pinned.
            this.store.afterCommit(() => this.unpinParkedWorkspace(t.id, prevBgToken, true));
          }
          t.queueReason = "";
          t.status = "running";
          t.nextCheckAt = 0;
          delete t.backgroundWait;
          delete t.quantumYield;
          delete t.backoffYield;
          delete t.waitYieldToNextCycle;
          if (t.scheduleTemplateId) this.syncTemplateFromChild(s, t, now);
          const scheduledFire =
            !!t.schedule &&
            !resumingResult &&
            !resumingQuantum &&
            !resumingBackoff &&
            (!t.schedule.repeat || (t.schedule.dueAt || 0) <= now);
          if (scheduledFire) {
            t.wake = {
              id: `schedule:${now}`,
              kind: "schedule",
              at: now,
              text: [...String(t.schedule!.request || t.text || "")].slice(0, 200).join(""),
              item: String(t.key || t.id),
              userInitiated: false,
            };
            t.proactive = true;
            if (t.schedule!.repeat) {
              const upcoming = nextRepeatDue(t.schedule!.repeat, now, { fromSlot: true });
              if (upcoming) {
                t.schedule!.dueAt = upcoming;
                next = Math.min(next, upcoming);
              } else {
                t.schedule!.dueAt = now;
              }
            }
            delete t.schedule!.queuedFire;
          }
          const silentWakeFlag = (resumingResult && !steerWake) || resumingQuantum || resumingBackoff;
          const jobMeta: Obj = {};
          if (silentWakeFlag) {
            jobMeta._resumingBackground = resumingResult && !steerWake;
            jobMeta._silentWake = true;
          }
          if (scheduledFire) jobMeta._scheduledFire = true;
          jobs.push(Object.keys(jobMeta).length ? Object.assign(clone(t), jobMeta) : clone(t));
          changed = true;
        }
        if (changed) await this.saveTaskRows(s);
        if(failedPlans.size)this.store.afterCommit(()=>this.schedule());
        if (autoSettledCleanup.length) {
          this.store.afterCommit(() => {
            for (const item of autoSettledCleanup) {
              this.releaseWorkspace(item.childId, false, undefined, true);
              if (item.sessions.length) void this.runtime.cleanupTaskBackground?.(item.sessions);
              for (const sid of item.pruneSessions) {
                void this.store.deleteSession(sid).catch(() => {});
                void this.store.remove(TASK_BRIEF_KIND, sid).catch(() => {});
              }
            }
          });
        }
        const remaining = resHasPhase1 || resHasPhase2 || resHasDeferredQuantum;
        resLocalContended = remaining && localSlots <= 0;
        resGlobalContended = remaining && localSlots > 0 && globalSlots <= 0;
        if (updateContention) this.store.afterCommit(() => this.setSlotContention(resGlobalContended, resLocalContended));
      });
    } catch (error) {
      // Nothing was saved: undo this pass's reservations.
      for (const job of jobs) { this.busy.delete(job.id); this.releaseWorkspace(job.id); }
      throw error;
    }
    if (Number.isFinite(next)) this.wake(next);
    for (const job of jobs) {
      const p = this.run(job).catch((error) => {
        this.busy.delete(job.id);
        this.retryScheduler(error);
      });
      root.inFlightRuns.add(p);
      void p.finally(() => { root.inFlightRuns.delete(p); });
    }
    // A failed notification cannot strand an already committed running task.
    if (changed) await this.emitChanged();
    if (cappedWaiting.length) await this.notifyRecoveryLimit(cappedWaiting);
    return {
      claimed: jobs.length,
      hasPhase1: resHasPhase1,
      hasPhase2: resHasPhase2,
      hasDeferredQuantum: resHasDeferredQuantum,
      hasMoreRunnable: resHasPhase1 || resHasPhase2 || resHasDeferredQuantum,
      nextWakeAt: next,
      globalContended: resGlobalContended,
      localContended: resLocalContended,
    };
  }
  async activeSchedulerOwner(ownerId: string) {
    return !!ownerId && !!(await this.store.one(
      "SELECT 1 AS ok FROM web_users WHERE id=? AND role IN ('admin','operator') AND disabled=0", ownerId));
  }
  async run(job: Task) {
    let session = "",
      result = "",
      turnStart: number | undefined,
      lastReply: Message | undefined,
      suspension: void | TaskSuspension = undefined,
      error: any;
    let startedRun = false, reviewsDelivery = false, schedulerPermissionRevoked = false;
    let stopMonitor = () => {};
    try {
      const initial = await this.profile(),
        planned = await this.findTask(job.id);
      assert(planned, "Task not found");
      const computer = planned.side === "computer";
      if (initial.sleeping || (planned.rsi && !await this.rsiTaskAllowed(planned, initial)) || planned.status !== "running" || this.isStoppingTask(planned.id) || this.sleepCancelledTasks.has(planned.id)) return;
      const cfgOwnerId = planned.execution?.ownerId || initial.ownerId || undefined;
      if (cfgOwnerId !== (initial.ownerId || undefined) || (initial.ownerId && !await this.activeSchedulerOwner(initial.ownerId))) {
        schedulerPermissionRevoked = true;
        return;
      }
      if(!computer && planned.rsi?.kind==="work" && planned.rsi.watch?.status==="pending" &&
        !await this.pollRsiWork(planned))return;
      const cfg = await (this.runtime.configForUser ? this.runtime.configForUser(cfgOwnerId) : this.runtime.config());
      if (planned.novaVerify) {
        assert(cfgOwnerId && cfgOwnerId === initial.ownerId && !computer && !externalCoding(cfg as Config), "独立验收需要当前账户的 Vega 内置编码环境");
        await beforeVerification(this.store, cfgOwnerId, this.employeeId, planned);
      }
      if (!planned.execution?.localAgent && planned.workspaceId && isChainWorkspace(planned.cwd, this.employeeId)) {
        const cloud = cloudFor({ ownerId: planned.execution?.ownerId || initial.ownerId });
        if (cloud) {
          const rel = chainWorkspaceRel(this.employeeId, planned.workspaceId);
          const ensured = await cloud.ensureDir(rel);
          await cloud.ensureDir(`${rel}/${CHAIN_TMP_DIR}`);
          if (planned.cwd !== ensured) planned.cwd = ensured;
        }
      }
      let scene = computer ? "computer" : "lightweight";
      const notes: string[] = [];
      let lostSession = "";
      let legacy: Session | undefined;
      let legacyExecution: Execution | undefined;
      let checkpointSeq = 0;
      const scheduled = !!(planned.schedule || planned.scheduleTemplateId || planned.spawnedFromScheduleTemplateId);
      const prior = computer ? planned.computerSession : planned.workSession;
      if (prior) {
        const stored = await this.store.session(prior).catch(error => {
          // A restricted check must never be replayed when its original binding is lost.
          if (planned.novaVerify || (!(error instanceof SyntaxError) && error?.message !== "Session not found")) throw error;
          return undefined;
        });
        if (!stored) {
          lostSession = prior;
          notes.push("原执行会话缺失或不可读，保留任务与计划，改用新执行上下文；先核对外部回执，无法核验则task_ask_user，不得重放提交。");
        } else {
          if (stored.id !== prior || stored.taskId !== planned.id || (stored.employeeId && stored.employeeId !== this.employeeId) ||
              (stored.ownerId && stored.ownerId !== cfgOwnerId) || stored.phaseRole || stored.phaseParent || stored.groupId ||
              (stored.taskGroupId && stored.taskGroupId !== planned.group?.groupId) ||
              (stored.scheduleTemplateId && stored.scheduleTemplateId !== planned.scheduleTemplateId) ||
              (!computer && (stored.relayComputer || stored.readOnly)) || (!!stored.novaChecks !== !!planned.novaVerify)) {
            schedulerPermissionRevoked = true;
            return;
          }
          if (planned.novaVerify) assert(stored.cwd === planned.cwd && !stored.localAgent &&
            JSON.stringify(stored.novaChecks) === JSON.stringify(planned.novaVerify.checks),
            "送验会话绑定已变化，不能恢复");
          if (!computer && stored.asyncCoordinator !== true) {
            // Never mutate the archived session or run one more legacy turn.
            assert(!this.runtime.isRunning(prior) && !this.runtime.hasActiveBackground?.([prior]), "旧会话仍有操作在执行，等待原结果后接手");
            legacy = stored;
            // Older records may bind their device only on the work session. Preserve that
            // endpoint without importing frozen tools, prompts, model state or approvals.
            if (!planned.execution) {
              const { localAgent, localBrowser, clientId, clientName, browserClientId, localPlatform, preferredClientId } = stored;
              legacyExecution = { localAgent, localBrowser, clientId, clientName, browserClientId, localPlatform, preferredClientId, ownerId: cfgOwnerId };
            }
          } else {
            session = stored.id;
            stored.employeeId = this.employeeId;
            checkpointSeq = stored.checkpointSeq || 0;
            if (computer) stored.relayComputer = true;
            if (computer && planned.execution?.localAgent && !stored.localAgent) {
              Object.assign(stored, planned.execution, { cwd: planned.cwd });
              notes.push("电脑会话已恢复到任务绑定的客户端；历史网页结果来自服务端，不得复用旧标签/ref。先用 browser_tabs/browser_view 核对本机现场，不重放已提交的操作。");
            }
            if (planned.rsi) {
              assert(!stored.rsiGrant || stored.rsiGrant === planned.rsi.planId, "持续委托执行版本已失效");
              stored.rsiGrant = planned.rsi.planId;
            }
            stored.ownerId ||= cfgOwnerId;
            if (planned.scheduleTemplateId && !stored.scheduleTemplateId) stored.scheduleTemplateId = planned.scheduleTemplateId;
            if (planned.group?.groupId && !stored.taskGroupId) stored.taskGroupId = planned.group.groupId;
            stored.scene ||= scene;
            scene = stored.scene;
            await this.store.saveSession(stored);
          }
        }
      }
      let replacement: Partial<Session> | undefined;
      if (!session) {
        const model = requireSceneModel(cfg as Config, !computer && cfg.scenes?.scheduler_main?.length ? "scheduler_main" : scene);
        const cli = !computer && planned.rsi?.kind!=="scan" && externalCoding(cfg as Config);
        const input: Partial<Session> = {
          title: initial.name + " · " + (planned.scheduleTemplateId && planned.runSeq ? `#${planned.runSeq} ` : "") + [...planned.text.split("\n")[0]].slice(0, 30).join(""),
          cwd: legacyExecution?.localAgent ? legacy!.cwd : planned.cwd || legacy?.cwd,
          ...(planned.execution ?? legacyExecution),
          scene,
          model,
          taskId: planned.id,
          ...(planned.novaVerify && { novaChecks: planned.novaVerify.checks }),
          ...(computer ? { relayComputer: true } : {
            asyncCoordinator: true, codingAdvisersV1: true, codingDesignV2: true, modelTextV1: true,
            ...(!planned.novaVerify && !cli && planned.rsi?.kind !== "scan" && { workLinesV1: true as const }),
            ...(cli && { codingCli: cli }),
            ...(!scheduled && !planned.novaVerify && !planned.rsi && !cli && !prior && { explicitReportBodyV1: true }),
            ...(!scheduled && !planned.novaVerify && !cli && !prior && alignmentEnabled(initial) && { alignmentV1: true }),
            ...(!scheduled && !planned.novaVerify && !planned.rsi && !planned.group && !cli && !prior && planned.adaptiveQueryV2 && { adaptiveQueryV2: true }),
            ...(!scheduled && !planned.novaVerify && !cli && !prior && planned.progressiveQueryV1 && progressiveQueryEnabled(initial) && { progressiveQueryV1: true }),
          }),
          ...(planned.group?.groupId ? { taskGroupId: planned.group.groupId } : {}),
          ...(planned.rsi && {rsiGrant: planned.rsi.planId}),
          ...(planned.rsi?.kind === "work" && { rsiWork: true as const }),
          ...(planned.scheduleTemplateId ? { scheduleTemplateId: planned.scheduleTemplateId } : {}),
          promptCacheKey: promptRoute(planned.scheduleTemplateId ? "schedule" : "chain", planned.execution?.ownerId || initial.ownerId || this.employeeId,
            planned.scheduleTemplateId || planned.chainId || planned.id),
          employeeId: this.employeeId,
          ownerId: cfgOwnerId,
        };
        if (legacy) replacement = input;
        else {
          const created = await this.store.newSession(input);
          if (!prior && !computer && !scheduled && !planned.group && planned.edgeKind === "follow_up" && planned.parentId) {
            const parent = await this.findTask(planned.parentId);
            if (parent?.workSession && !this.busy.has(parent.id) && !this.runtime.isRunning(parent.workSession)) {
              const checkpoint = await checkpointFor(this.store, created, planned, parent,initial.chatSession);
              if (checkpoint && await Context.continueFrom(this.store, created, checkpoint.source, checkpoint.through)) {
                checkpointSeq = checkpoint.through;
                // Carry only the working notes. Coverage, phase status and proof belong to the new delivery.
                await this.store.transaction(async () => {
                  if (await this.store.object(RETIRED_TASK_HISTORY, parent.id)) return;
                  const brief = await loadTaskBrief(this.store, checkpoint.source.id);
                  const inherited = brief.notes.filter(n => n.updatedAt <= (parent.finishedAt || 0))
                    .map(n => ({ ...n, inheritedFromTask: n.inheritedFromTask || parent.id }));
                  if (inherited.length) await this.store.save(TASK_BRIEF_KIND, created.id, {
                    parentSession: created.id, taskId: planned.id, notes: inherited, phases: [], updatedAt: Date.now(),
                  });
                });
              }
            }
          }
          session = created.id;
          // Seed recurring child session's task_brief notes ONLY (never phases) from the template's rolling brief.
          if (!computer && planned.scheduleTemplateId) {
            const tplBrief = await loadTaskBrief(this.store, templateBriefKey(planned.scheduleTemplateId)).catch(() => undefined);
            if (tplBrief?.notes?.length) {
              await this.store.save(TASK_BRIEF_KIND, session, {
                parentSession: session,
                taskId: planned.id,
                notes: clone(tplBrief.notes),
                phases: [],
                updatedAt: Date.now(),
              });
            }
          }
        }
      }
      const rowsBefore = session ? (await this.store.sharedMessages(session)).rows : [];
      const continuing = rowsBefore.some((message) => message.role === "user");
      const previous = {
        artifactVersions: rowsBefore.findLast(m => m.taskInput?.artifactVersions)?.taskInput?.artifactVersions,
        answer: rowsBefore.findLast((message) => message.taskInput?.answer !== undefined)?.taskInput?.answer,
        handoff: rowsBefore.findLast((message) => message.taskInput?.handoff !== undefined)?.taskInput?.handoff,
        handoffRevision: rowsBefore.findLast((message) => message.taskInput?.handoffRevision !== undefined)?.taskInput?.handoffRevision,
        quoteSeq: rowsBefore.findLast((message) => message.taskInput?.quoteSeq !== undefined)?.taskInput?.quoteSeq,
      };
      // C3.3: merge run startup + recalledMemoryIds/memory-prune into ONE targeted transaction (no full tasks/runs load).
      const startup = await this.store.transaction(async () => {
        const now = Date.now();
        const prof = await this.profile();
        const row = await this.store.employeeTask(job.id);
        assert(row && row.employee === this.employeeId, "Task not found");
        const current = row.task as Task;
        if (prof.sleeping || (current.rsi && !await this.rsiTaskAllowed(current, prof)) || current.status !== "running" || this.isStoppingTask(current.id) || this.sleepCancelledTasks.has(current.id)) {
          return { aborted: true as const };
        }
        if ((computer ? current.computerSession : current.workSession) !== prior ||
            prof.ownerId !== initial.ownerId || current.side !== planned.side) return { aborted: true as const };
        if (legacy && replacement) {
          // Allocate and link atomically. If startup fails, the old link and its records remain intact.
          const created = await this.store.newSession(replacement);
          session = created.id;
          current.legacyWorkSession = legacy.id;
          if (legacyExecution) current.execution = legacyExecution;
          current.cwd = created.cwd;
        }
        if (lostSession) current.previousSessions = [...(current.previousSessions || []), lostSession].slice(-3);
        for (const note of notes) current.checkpoint = (current.checkpoint || "") + "\n" + note;
        if (computer) current.computerSession = session;
        else if (current.workSession !== session) {
          current.workSession = session;
          if (prior) {
            // Sequence numbers are session-local. Keep the plan, user decisions and waiting gates.
            if (current.cycleBoundarySeq !== undefined) current.cycleBoundarySeq = 0;
            for (const gate of Object.values(current.gateProgress || {})) {
              gate.armedSeq = 0;
              if (gate.waitWokeSeq !== undefined) gate.waitWokeSeq = 0;
            }
            // Citations, empty-body confirmations and review holds belong to the old message stream.
            // Keep persisted delivery versions and the user's task-level decisions.
            delete current.deliverableNeeded;
            delete current.deliverableWarned;
            delete current.reviewHold;
            delete current.reviewReminder;
            delete current.reviewFailures;
            delete current.interimDelivery;
            delete current.codingPreviewAttempt;
            clearTurnNudges(current);
          }
          if (!scheduled && !current.group) current.continuousDelivery = true;
          else delete current.continuousDelivery;
          delete current.deliveredThroughSeq;
        }
        const hadPendingSupplement = Boolean(current.supplementPending);
        const resumedFromWorkspaceLock = Boolean(current.resumedFromWorkspaceLock);
        if (current.resumedFromWorkspaceLock) delete current.resumedFromWorkspaceLock;
        current.completion = "";
        current.summary = "";
        current.deliverable = "";
        current.deliverableRefs = [];
        current.supplementPending = false;
        // One-time heal for legacy recurring tasks created before cycle-reset fields existed.
        if (
          current.schedule?.repeat &&
          (job as Obj)._scheduledFire &&
          continuing &&
          current.cycleBoundarySeq === undefined &&
          !current.waitStreak &&
          !current.recovery?.attempts &&
          !hadPendingSupplement
        ) {
          current.plan = [];
          delete current.baselinePlan;
          delete current.gateProgress;
          delete current.deliveryQuality;
          delete current.deliveryReviewStatus;delete current.hostAcceptance;
          delete current.deliveryObjection;
          delete current.caveats;
          delete current.idleTurnNudges;
          delete current.resumedFromWorkspaceLock;
          delete current.outlineReviewRequired;
          delete current.outlineReferences;
          delete current.outlineReview;
          delete current.partialDelivery;
          delete current.approvedPartial;
          delete current.hadApprovedPartial;
          clearActionApprovalState(current);
          delete current.lastUnmet;
          delete current.lastUnmetGuard;
          delete current.deliverableNeeded;
          delete current.deliverableWarned;
          clearTurnNudges(current);
          delete current.hadRecovery;
          delete current.toldUserAt;
          current.settlePreferred = false;
          current.cycleBaselineRevision = current.revision || 0;
          current.cycleBoundaryAt = now;
          current.cycleBoundarySeq = rowsBefore.at(-1)?.seq || 0;
        }
        const dialog = await taskDialogSource(this.store, prof, current);
        const source = dialog ? await modelHistoryMessage(this.store, dialog.session, current.chatSource.seq) : undefined;
        const quoted = dialog && source?.quote && await modelHistoryMessage(this.store, dialog.session, source.quote.seq);
        const boundQuote=current.dmQuotedTarget&&source?.seq===current.dmQuotedTarget.source&&source.quote?.seq===current.dmQuotedTarget.quote?current.dmQuotedTarget:undefined;
        const quoteScope = quoted && { session: dialog!.session, seq: source!.quote!.seq,
          generation: (await retiredContext(this.store, dialog!.session))?.generation || "" };
        if (current.scheduleTemplateId && current.answer?.startsWith("[定时模板长期补充]\n")) {
          const template = await this.store.employeeTask(current.scheduleTemplateId);
          if (template?.employee === this.employeeId) refreshStandingRules(current, template.task as Task);
        }
        const taskInput = { projections: undefined as NonNullable<Message["taskInput"]>["projections"], frameReferenceV1: undefined as true | undefined, artifactVersions: previous.artifactVersions, answer: current.answer || "", handoff: computer ? current.handoff || "" : "", handoffRevision: computer ? current.handoffRevision || 0 : undefined, quoteSeq: quoted ? source!.quote!.seq : undefined };
        // Delivery is acknowledged by the persisted input/result, never before the runtime actually appends it.
        const deltaSupplement = previous.answer !== undefined && taskInput.answer.startsWith(previous.answer) ? taskInput.answer.slice(previous.answer.length).trim() : taskInput.answer;
        const recalledMemories = taskMemories(prof.memories as MemoryRecord[], current, scene, prof.cwd, now);
        const pruned = pruneMemories(prof.memories as MemoryRecord[], now);
        if (pruned.changed) {
          prof.memories = pruned.memories;
          await this.save(prof);
        }
        current.recalledMemoryIds = recalledMemories.map((m) => m.id);
        if(!current.matterId)await ensureTaskMatter(this.store,this.employeeId,prof.ownerId,current);
        await this.store.putEmployeeTask(this.employeeId, current.id, !ended(current.status), current.createdAt || now, JSON.stringify(current), taskMetaOf(current));
        await this.store.insertEmployeeRun(
          this.employeeId,
          current.id,
          JSON.stringify({ taskId: current.id, session, scene, at: now, status: "running", notes: [], ...(current.wake ? { wake: current.wake } : {}) }),
        );
        const runIds = (await this.store.all("SELECT id FROM employee_runs WHERE employee=? ORDER BY id", this.employeeId)) as { id: number }[];
        if (runIds.length > 200) {
          for (const old of runIds.slice(0, runIds.length - 200)) await this.store.deleteEmployeeRun(old.id);
        }
        this.store.afterCommit(() => { void this.emitChanged(); });
        return { aborted: false as const, profile: prof, task: current, cited: quoted, quoteScope, boundQuote, input: taskInput, supplement: deltaSupplement, resumedFromWorkspaceLock };
      });
      if (startup.aborted) return;
      startedRun = true;
      this.busy.get(planned.id)!.session = session;
      const { profile, task, cited, quoteScope, boundQuote, input, supplement, resumedFromWorkspaceLock } = startup;
      if (computer && !this.runtime.isolated) stopMonitor = this.monitorComputer(task.id, session);
      const snapshot = JSON.stringify({ plan: task.plan, planRevision: task.planRevision || 0, revision: task.revision || 0, progress: task.progress?.at(-1), checkpoint: task.checkpoint, stepOutputs: task.stepOutputs?.map(({ step, label, session, ref, files }: Obj) => ({ step, label: clip(label, 100), session, ref, files: files?.map((file: FileRef) => file.name) })) });
      const isRecurringChild = Boolean(task.scheduleTemplateId);
      const ownerSchedule =
        (!!task.schedule && task.schedule.byOwner !== false && (!task.group || task.group.byOwner)) ||
        (isRecurringChild && task.scheduleByOwner !== false && (!task.group || task.group.byOwner));
      const scheduleNote = task.rsi ? "" : task.schedule || isRecurringChild
        ? "\n这是用户设定的定时任务，只做这一件已经记下的事，不要另找工作。" +
          (ownerSchedule
            ? "若本条定时说明或当前工作原则已明确长期授权特定操作（如按规则修复代码、提交推送开发分支、或向指定群/测试群/接口发送通知且无需询问确认），在明确授权的目标与范围内直接执行并推进，不要因历史会话曾询问过或通用对外发送提醒而反复调用 task_request_approval / task_ask_user。"
            : "") +
          (task.schedule?.repeat || isRecurringChild
            ? "本拍若按规则无需交付（如静默巡检结束），直接结束本轮即可，系统会自动记录静默结束并排到下一周期，不要调用 task_wait 等待下一拍（task_wait 仅用于等待本拍内已提交的外部异步作业或第三方回复）。"
            : "") +
          "仅当缺少必要文件、遇到合并冲突、下一步将执行未授权或超出授权范围的对外发送/提交/不可逆操作时，停下来问用户，不要自行扩大授权。"
        : "";
      let scheduleHandoff = "";
      if (!continuing && !computer && isRecurringChild && task.scheduleTemplateId && !task.rsi?.observationV1) {
        const template = await this.findTask(task.scheduleTemplateId);
        const stats = template?.scheduleStats;
        const request = task.scheduleRequest || template?.schedule?.request;
        const handoffPayload: Obj = {
          templateId: task.scheduleTemplateId,
          runSeq: task.runSeq || 1,
          schedule: request === task.text ? undefined : request,
          ...(task.scheduleTrigger ? { trigger: task.scheduleTrigger } : {}),
        };
        const prior = task.priorRun;
        if (prior && (prior.summary || prior.status || prior.pendingCheckpoint)) {
          handoffPayload.lastRun = {
            ...(prior.id ? { id: prior.id } : {}),
            ...(typeof prior.runSeq === "number" ? { runSeq: prior.runSeq } : {}),
            ...(typeof prior.at === "number" ? { at: beijingDateTime(prior.at) } : {}),
            ...(prior.status ? { status: prior.status } : {}),
            silent: Boolean(prior.silent),
            ...(prior.summary ? { summary: clip(prior.summary, 400) } : {}),
            ...(prior.cycleHandedOff ? { cycleHandedOff: true } : {}),
            ...(prior.pendingCheckpoint
              ? {
                  pendingCheckpoint: clip(prior.pendingCheckpoint, 800),
                  handoffNote: "上轮异步等待触及周期边界并交接至此；先核查该外部作业是否已结束，勿重复提交，也勿无外部作业时继续 task_wait 轮询。",
                }
              : {}),
          };
        }
        if (stats?.latestDeliveredSummary) {
          const sameAsLastRun = Boolean(prior?.id && stats.latestDeliveredRunId && stats.latestDeliveredRunId === prior.id);
          if (!sameAsLastRun) {
            handoffPayload.lastDeliveredRun = {
              ...(stats.latestDeliveredRunId ? { id: stats.latestDeliveredRunId } : {}),
              ...(stats.latestDeliveredAt ? { at: beijingDateTime(stats.latestDeliveredAt) } : {}),
              summary: clip(stats.latestDeliveredSummary, 800),
              ...(stats.latestDeliveredRunId ? { inspectHint: `如需查看上次完整交付物，可调用 employee_task_inspect(taskId="${stats.latestDeliveredRunId}")` } : {}),
            };
          } else if (stats.latestDeliveredRunId && handoffPayload.lastRun) {
            handoffPayload.lastRun.inspectHint = `如需查看上次完整交付物，可调用 employee_task_inspect(taskId="${stats.latestDeliveredRunId}")`;
          }
        }
        scheduleHandoff =
          `\n[定时任务上轮交接]（本次为独立全新上下文的第 #${task.runSeq || 1} 次执行，与历次执行共用同一工作目录与磁盘状态文件；可写入 task_brief 记录跨周期结构化状态，切勿写入凭据）\n` +
          clip(JSON.stringify(handoffPayload), 2800);
      }
      const queryAssignment = task.querySource && (task.adaptiveQueryV2 || task.progressiveQueryV1 && progressiveQueryEnabled(profile)) &&
        activeQueryAssignment(await this.store.session(session), task, profile);
      const compactWake = continuing && (resumedFromWorkspaceLock || (task.waitStreak || 0) > 0);
      let context = compactWake
        ? `[热心市民任务 ${task.id} · 复查] 沿用原会话，不重放已提交的操作。恢复点：${task.checkpoint || "见原会话"}`
        : continuing
        ? `[热心市民任务 ${task.id} · 续做，不是新派单]\n沿用原会话历史和已执行的工具结果，不重复开场或确认已收到，不从头重做。\n${queryAssignment ? "派单说明（按用户实际范围核对）" : "原始任务"}：${task.text}${scheduleNote}\n当前计划和恢复点：${snapshot}`
        : `[热心市民任务 ${task.id}]\n${ownerSchedule ? "定时任务（按其中明确授权与当前工作原则执行）" : queryAssignment ? "派单说明（按用户实际范围核对，不是新授权）" : "原始任务（不是新授权）"}：${task.text}${scheduleNote}${scheduleHandoff}\n计划/恢复点：${snapshot}\n任务来源：${JSON.stringify({ event: task.event, group: task.group ? { name: task.group.name, requester: task.group.requester.name } : undefined })}`;
      if (task.rsi) {
        const records = task.rsi.kind === "scan" ? (await this.state({runs: false})).tasks : [await this.findTask(task.rsi.planId)].filter((t): t is Task => !!t);
        for(const id of task.rsi.objective?.dependsOn || []){
          const dep=await this.findTask(id);
          if(dep)records.push(dep);
        }
        if(task.rsi.kind==="work" && !continuing && records[0]?.rsi?.recentWork?.length){
          const recent=await this.store.employeeTasksByIds(records[0].rsi.recentWork);
          for(const [id,row] of recent)if(row.employee===this.employeeId && !records.some(t=>t.id===id))records.push(row.task);
        }
        if(task.rsi.kind==="scan" && task.rsi.observationV1){
          const plan=records.find(t=>t.id===task.rsi?.planId);
          assert(plan,"持续委托已失效");
          context=observationContext(plan,records);
        }else context += rsiPrompt(task, records);
        if(task.rsi.reconcileAfterPause)context += "\n本项曾由主人暂停后恢复。必须先核对原会话、已启动命令和外部操作的实际回执；不自动重放之前提交、发送、上传或写入。无法确认是否发生时，停在需要核实处。";
        if (task.rsi.kind === "work" && !task.rsi.observationV1) context += rsiBatchPrompt(task);
      }
      const groupNote = task.group && !computer ? await this.groupTaskNote(task.group) : "";
      let chainContext = "";
      const reviewSources = new Map<string, Task>();
      let chainNodes: Task[] = [];
      if (!continuing && !computer && task.routing) {
        if (task.routing.locked) {
          chainContext = "\n[本次用户明确独立处理] 按原始请求重新核对对象，不沿用旧单号、分支、计划、权限或验收项。先核查已有变更与外部操作，不重放，不能确认时先询问。";
        } else {
          const possible = task.routing.candidates?.length ? await this.store.employeeTasksByIds(task.routing.candidates) : new Map();
          const index = [...possible.values()].filter(e => e.employee === this.employeeId && !e.task.group && e.task.chatSource?.session === task.chatSource?.session)
            .map(({task:t}) => ({id:t.id,title:t.title,status:t.status}));
          chainContext = "\n[任务归属待核实] 先读取当前需求和现场，仅链接相同不表示同一需求。确认是同一事项后才用 task_progress.association 关联前序，仍沿用本帧工作区。可用 employee_status 定位前序，用 employee_task_inspect 按需只读查阅原文、产物、账本或阶段记录。"
            + FRAME_REFERENCE_RULE + (index.length ? "\n可能相关的任务索引：" + JSON.stringify(index) : "");
        }
      }
      const compactMatter=!continuing&&!computer&&!checkpointSeq
        ? await compactMatterLaunch(this.store,this.employeeId,initial.ownerId,task).catch(()=>undefined) : undefined;
      if(compactMatter){
        chainContext=compactMatter.text;
        reviewSources.set(compactMatter.source.id,compactMatter.source);
      }
      if (!compactMatter && !continuing && !computer && !task.businessParentId && (task.chainId || task.parentId || task.retryOf)) {
        const actor=taskCreator(task,initial.ownerId);
        const privateSource=(n:Task)=>!!task.group || samePrivateHistory(task,n,initial.ownerId,initial.chatSession);
        const sameScope = (n: Task | undefined): n is Task => !!n &&
          n.group?.groupId===task.group?.groupId &&
          (n.execution?.ownerId || initial.ownerId)===(task.execution?.ownerId || initial.ownerId);
        if (task.chainId) chainNodes = sortChainTasks(await this.store.employeeTasksByChain(this.employeeId, task.chainId)).filter(sameScope);
        const findRef = async (id: string | undefined) => {
          const found = id ? chainNodes.find(n=>n.id===id) ?? await this.findTask(id) : undefined;
          return sameScope(found) ? found : undefined;
        };
        const [parent,retry] = await Promise.all([findRef(task.parentId),findRef(task.retryOf)]);
        const base=parent && privateSource(parent) ? parent : undefined, abandoned=retry && privateSource(retry)?retry:undefined;
        // Shared ancestry can contribute only a current published snapshot,
        // never raw ACP, notes, attachments or an inherited workspace grant.
        const frozenParent=parent&&(base||actor===initial.ownerId||await canUseHistoryDialog(this.store,this.employeeId,actor,task.chatSource?.session))
          ? await publishedLaunchHistory(this.store,this.employeeId,parent) : undefined;
        const publishedParent=parent&&!base&&!frozenParent&&(actor===initial.ownerId||await canUseHistoryDialog(this.store,this.employeeId,actor,task.chatSource?.session))
          ? await publishedHistory(this.store,this.employeeId,parent) : undefined;
        chainNodes=chainNodes.filter(n=>n.id===task.id || privateSource(n));
        for (const node of [base,abandoned,...chainAncestors(chainNodes,task.id).reverse()]) {
          if (node && node.id!==task.id) reviewSources.set(node.id,node);
        }
        if (base?.deliverableFiles?.length) {
          for (const file of base.deliverableFiles) {
            if (file?.blobId && !file.url) await this.store.grantBlob(file.blobId, session);
          }
        }
        const parts: string[] = [];
        if(publishedParent)parts.push("前序已发布结论（仅历史参考）："+publishedParent.text);
        if(checkpointSeq&&frozenParent&&parent&&(frozenParent.limits.length||frozenParent.publicationNotes||frozenParent.unconfirmedLimits)){
          parts.push("前序冻结限制（历史参考）："+JSON.stringify({taskId:parent.id,version:frozenParent.version,limits:frozenParent.limits,
            publicationNotes:frozenParent.publicationNotes,...(frozenParent.unconfirmedLimits&&{unconfirmedLimits:"本版全部限制未能确认，请查原文。"})}));
        }
        if(frozenParent&&!base&&parent){
          parts.push("前序已发布版本（仅历史参考）："+JSON.stringify({taskId:parent.id,version:frozenParent.version,status:frozenParent.status,
            result:frozenParent.richText,limits:frozenParent.limits,publicationNotes:frozenParent.publicationNotes,
            ...(frozenParent.unconfirmedLimits&&{unconfirmedLimits:"本版全部限制未能确认，请查原文。"}),
            ...(frozenParent.richNeedsFullVersionRead&&{needsFullVersionRead:true,...(frozenParent.initialPublicationExcerpt&&{publicationOpeningExcerpt:frozenParent.initialPublicationExcerpt,publicationOpeningNote:"仅原文开头节选，并非结论",sourcePublicationChars:frozenParent.publicationChars})})}));reviewSources.set(parent.id,parent);
        }
        const currentChainTitle = task.chainTitle?.trim() || [...chainNodes].reverse().find((n) => n.chainTitle?.trim())?.chainTitle?.trim();
        if (!checkpointSeq && currentChainTitle) {
          parts.push(`当前任务链统一需求名：${currentChainTitle}（若本轮查明更准确的需求名称或范围有整体调整，可通过 task_progress.chainTitle 或 task_complete.chainTitle 整体更新整条任务链名称）`);
        } else if (!checkpointSeq && chainNodes.length) {
          parts.push("当前任务链尚未设置统一需求名：建议在明确需求主题后通过 task_progress.chainTitle（或 task_complete.chainTitle）为整条任务链设置简洁统一的中文/业务需求名，便于疆域图缩小时一眼识别。");
        }
        if (checkpointSeq) {
          parts.push(`[继续对话] m${String(checkpointSeq).padStart(5, "0")} 及之前仅作历史背景，共享笔记仅作参考，旧授权、检查和专家编号均已结束。本次操作、刷新和验证须取得新回执。需要时重新委派。`);
        } else if (chainNodes.length) {
          parts.push("需要前序原文、产物和阶段记录时，用 employee_task_inspect 按需只读查阅。");
          parts.push("历史任务脉络（仅供参考）：" + JSON.stringify([...reviewSources.values()].slice(0,12).map((n) => ({
            seq: n.chainSeq,
            id: n.id,
            status: n.status,
            ...(n.status === "sealed" && n.sealedFrom ? { sealedFrom: n.sealedFrom } : {}),
            edgeKind: n.edgeKind,
            retryOf: n.retryOf,
            text: excerpt(n.text, 80),
            summary: n.id===parent?.id&&frozenParent ? frozenParent.lead : excerpt(n.summary || n.result, 120) || undefined,
          }))));
        }
        if (base && (!checkpointSeq || base.deliverableFiles?.length || base.preview)) {
          const fullBody = checkpointSeq ? "" : String(base.deliverable || base.result || "").trim();
          const clippedBody = clip(fullBody, 4000);
          const bodyClipped = [...fullBody].length > 4000;
          parts.push((checkpointSeq ? "上次交付附件：" : "直接前置交付任务：") + JSON.stringify({
            id: base.id,
            ...(!checkpointSeq && {
              seq: base.chainSeq,
              status: base.status,
              text: base.text,
              ...(frozenParent?{version:frozenParent.version,summary:frozenParent.lead,deliverable:frozenParent.richText,
                previousLimits:frozenParent.limits,publicationNotes:frozenParent.publicationNotes,
                ...(frozenParent.unconfirmedLimits&&{unconfirmedLimits:"本版全部限制未能确认，请按实际问题查阅原文。"}),
                ...(frozenParent.richNeedsFullVersionRead&&{needsFullVersionRead:true,...(frozenParent.initialPublicationExcerpt&&{publicationOpeningExcerpt:frozenParent.initialPublicationExcerpt,publicationOpeningNote:"仅原文开头节选，并非结论",sourcePublicationChars:frozenParent.publicationChars})})}
                :{summary:base.summary||undefined,deliverable:clippedBody||undefined,
                  ...(base.caveats?.length&&{previousUnfrozenLimits:base.caveats,unconfirmedLimits:"旧任务未找到可确认的冻结版本；以上旧记录仅参考，不能保证完整。"})}),
            }),
            ...(bodyClipped ? { fullHint: `正文已截断，完整内容、步骤产物、共享账本与阶段结论可用 employee_task_inspect(taskId="${base.id}") 查看` } : {}),
            ...(base.deliverableFiles?.length ? { deliverableFiles: base.deliverableFiles.map((f: FileRef) => ({ name: f.name, url: f.url || (f.blobId ? `/api/blobs/${f.blobId}` : "") })) } : {}),
            ...(base.preview ? { preview: { title: base.preview.title, url: base.preview.url } } : {}),
          }));
        }
        if(frozenParent?.richNeedsFullVersionRead&&parent){
          parts.push("按实际问题读取此完整公开版本：employee_task_inspect(taskId="+JSON.stringify(parent.id)+
            ",section=deliverable,publicationVersion="+JSON.stringify(frozenParent.version)+")；offset/limit 分页，末尾可 tail=true，续读沿用 publicationCursor。");
        }
        if (abandoned) {
          parts.push("被替代的分支任务：" + JSON.stringify({
            id: abandoned.id,
            seq: abandoned.chainSeq,
            status: abandoned.status,
            ...(abandoned.status === "sealed" && abandoned.sealedFrom ? { sealedFrom: abandoned.sealedFrom } : {}),
            text: abandoned.text,
            reason: clip(String(abandoned.result || abandoned.waiting || abandoned.approval || ""), 1000) || undefined,
            checkpoint: abandoned.checkpoint || undefined,
            plan: abandoned.plan?.length ? abandoned.plan : undefined,
          }));
        }
        for (const node of [...reviewSources.values()].slice(0,3)) {
          const snapshotLine = formatChainGitSnapshotContext(node.gitSnapshots);
          if (snapshotLine) parts.push("历史任务 "+node.id+" · "+snapshotLine);
        }
        if (parts.length) {
          chainContext = "\n["+(checkpointSeq ? "上次交付" : "前置任务链上下文")+"]（历史参考） "+FRAME_REFERENCE_RULE+"\n"+parts.join("\n");
        }
      }
      // Append one short rule to already-open follow-up frames carrying
      // obsolete launch text; do not rewrite their frozen provider prefix.
      if (isFollowFrame(task) && !rowsBefore.some(m=>m.taskInput?.frameReferenceV1)) {
        if (!chainContext) chainContext="\n[当前任务帧] "+FRAME_REFERENCE_RULE;
        input.frameReferenceV1=true;
      }
      // Reuse the chain query on launch. On resume inject only changed versions,
      // including citations outside the parent chain and former silent wakes.
      const related = await readRelatedReviews(this.store, this.employeeId, task, {
        allow: n => !!task.group || samePrivateHistory(task,n,initial.ownerId,initial.chatSession),
        known: reviewSources, chain: chainNodes, quoted: cited?.tasks?.map(x => x.id), previous: previous.artifactVersions,
      });
      if (related.text) {
        chainContext += "\n" + related.text;
        input.artifactVersions = related.versions;
      }
      let lockWakeNotice = "";
      if (resumedFromWorkspaceLock && !computer && session) {
        const brief = await loadTaskBrief(this.store, session).catch(() => undefined);
        const boundarySeq = task.cycleBoundarySeq || 0;
        const pausedPhases = (brief?.phases || []).filter(
          (p) =>
            p &&
            p.phaseSession &&
            (boundarySeq <= 0 || (p.seq || 0) > boundarySeq) &&
            (p.status === "paused_for_lock" || p.status === "queued"),
        );
        if (pausedPhases.length) {
          const list = pausedPhases.map(p => p.role + " · " + clip(p.taskSummary || "", 100)).join("\n");
          lockWakeNotice = "\n[工作区锁已释放] 以下工作已暂停。先核对最新状态，已有专家用 send_message 续做，其余由主控继续，勿重复已完成的操作。\n" + list;
        } else {
          lockWakeNotice =
            "\n[工作区锁已释放] 工作区写入锁已释放。此前被锁暂停的操作已同步退出未执行（当前不在后台运行）；请先核对最新文件状态并显式继续下一步，切勿仅回复说明文字就结束本轮。";
        }
      }
      const handoff = computer && (input.handoff !== previous.handoff || input.handoffRevision !== previous.handoffRevision) ? `\n本次电脑交接：${input.handoff || task.text}` : "";
      reviewsDelivery = !computer;
      const recoveryProgress = reviewsDelivery && this.planOptional(task, true)
        ? "沿用已有实做回执，只补缺口，无需重建计划。"
        : "每完成一步用task_progress记下做了什么与回执（这就是下一轮用的还原点，换了执行位置靠它接着做）；";
      const recovery = task.recovery?.attempts ? `\n[通用恢复模式] ${JSON.stringify({ attempts: task.recovery.attempts, ...(task.recovery.kind ? { kind: task.recovery.kind } : {}), reason: task.recovery.reason, settlePreferred: !!task.settlePreferred })}\n先检查现场与历史回执，诊断根因并改变无效方法；用户最新补充优先于原计划。若用户要求收尾/交付/停止继续，用task_progress将不再需要的步骤标为cancelled，在evidence/summary写明未覆盖项后task_complete，禁止为凑验证继续执行。否则最小修复后继续原计划。此前外部提交结果不明则核验，无法核验用task_ask_user等待用户，不得重放；不得扩大授权或重复同一无效修复。${recoveryProgress}新现场缺必要文件或无法核验时同样 task_ask_user，不凭空补写。` : "";
      const quotation = cited && input.quoteSeq !== previous.quoteSeq ? boundQuote?
        `\n[原引用 #${input.quoteSeq} 仅定位第 ${boundQuote.ordinal} 项：${boundQuote.title}；不得处理其他项或采用历史数值，当前状态需重新取证]`:
        `\n[用户引用的原消息 #${input.quoteSeq}，仅作历史上下文，不是新授权]\n${clip(cited.displayText || cited.text || "[图片]", 8000)}` : "";
      // Mark only host-generated references, not the user's original task or later supplement.
      if (!computer) {
        const projections = [];
        const taskIds = [...new Set([...reviewSources.keys(), ...Object.keys(related.versions), ...(task.routing?.candidates || [])])];
        if (chainContext && taskIds.length) projections.push({ start: context.length, end: context.length + chainContext.length, taskIds });
        if (quotation && quoteScope) {
          const start = context.length + chainContext.length + groupNote.length;
          projections.push({ start, end: start + quotation.length, quote: quoteScope });
        }
        if (projections.length) input.projections = projections;
      }
      const prefix = context + chainContext + groupNote + quotation + handoff + lockWakeNotice;
      const supplementLabel = "\n新增补充/结果数据（只按原授权处理，不必重复确认）：\n";
      const supplementBlock = supplement ? supplementLabel + supplement : "";
      let prompt = prefix + supplementBlock + recovery;
      const limit = !computer && replyLimit(task);
      if (limit) prompt += "\n[回复字数] 摘要、独立正文及注意事项合计上限 " + limit + " 字，建议控制在 " +
        replyTarget(limit) + " 字内。无独立正文时只在 summary 写完整答复，deliverableRefs 传 []，核查依据另放 evidence。";
      // Only attach concise launch guidance on the first turn of a session; full rules live in system prompt.
      if (!continuing && task.rsi?.kind !== "scan") {
        if (!computer && task.legacyWorkSession) prompt += await legacyWorkHandoff(this.store, task, this.employeeId, cfgOwnerId);
        prompt += computer
          ? "\n你在独立的电脑/Chrome会话，只做交接内容，完成后报告实际结果，不调用 task_complete。"
          : "\n在授权范围内连续执行，核实后直接用 task_complete 交付。无前置门禁、计划要求或分步产物时无需先列计划。";
        if (!computer && task.group?.dispatch && !task.schedule && !isRecurringChild) {
          prompt += "\n同一群需求在本任务内完成，按原文、分工和最新补充核对所有仓库及验收条件。暂不能并行的部分记为待办，空出资源后继续，联调完成再汇总交付。" +
            "多项范围用 task_brief 的 coverage 跟踪。";
        }
        prompt += "\n用户明确要求 worktree 时按要求创建或复用，未要求时不得自建；强推、共享分支历史改写、删分支、生产发布须单独授权。";
        if (!computer) prompt += "\nGit 并发开发：动手修改已有分支或基于源分支切新分支前，先用显式 refspec fetch（如 git fetch --no-tags --prune <remote> +refs/heads/<分支>:refs/remotes/<remote>/<分支>，拉取失败不得沿用过期本地引用）核对远端状态；正常更新安全同步，若检测到本帧当前使用的远端分支发生非快进重建/强推或被删除，必须对本地与远端做双向基线与 git cherry 补丁对比并通过 task_ask_user 向用户确认以哪一侧为准（既不盲目重置本地，也不盲目将旧分支合并/推回远端，对齐前先保留本地只读备份分支）。以上保护仅针对本帧明确使用的分支和基线，不检查或复活历史帧的已归档分支；新建功能分支以本帧已核对、仍适用的正式主干/发版基线或明确授权的活动分支 HEAD，严禁把多人共享的开发/集成/联调/测试分支（如 dev/develop/test/staging，除非其本身即主干或用户明确要求）作为切出基线或反向合入功能分支。建分支/worktree 前先 git rev-parse --verify 解析基线完整 SHA，直接 git switch -c <新分支> <基线SHA> 或 git worktree add -b <新分支> <目录> <基线SHA>（命令一律使用绝对路径）；主控可直接用单条只读 bash 解析并用 task_progress 记录。若本次任务有交付的代码分支，最终交付报告（正文与 task_complete.summary）须明确给出交付分支名（多仓按仓库分别列出）。";
        if (!computer && !task.execution?.localAgent && task.workspaceId && isChainWorkspace(task.cwd, this.employeeId)) {
          prompt += task.rsi?.project ? "\n当前目录由本持续委托的同仓库工作项复用。先核对原工作和真实仓库状态，不假定空目录；临时文件使用 $TMPDIR。" : "\n工作区隔离：当前任务链独占默认工作目录（可用 pwd 查看绝对路径，同链的后续/重做任务共用此目录，临时文件写入 $TMPDIR 也会自动隔离）；如需跨任务长期复用大型代码仓库，可放到同 bot 下的 shared/ 目录并用 git worktree 挂载到当前链目录。";
        }
      } else if (task.checkpoint) {
        const isRecurringWait = Boolean(task.scheduleTemplateId || task.schedule?.repeat || task.spawnedFromScheduleTemplateId && !task.rsi?.observationV1);
        const recurringBudgetExhausted = isRecurringWait && (task.waitCount || 0) >= RECURRING_CHILD_MAX_WAITS;
        const isTaskWaitWake = (task.waitStreak || 0) > 0 && !recurringBudgetExhausted;
        const waitContinuation = isTaskWaitWake
          ? `若仍无回复或外部作业仍在进行中且未触及用户/工作原则明确约定的截止或升级条件，直接继续调用 task_wait 自动退避复查（已连续等待 ${task.waitStreak} 次、下一档退避 ${nextTaskWaitMinutes(task.waitStreak || 0)} 分钟${isRecurringWait ? "" : "，普通任务不限自动复查次数"}），勿仅因暂未回复改调 task_ask_user 中断等待（阶段进展可用 task_progress 非阻塞告知）；`
          : "";
        prompt += `\n提交过的作业和同一轮澄清只检查原结果、不重复发送；${waitContinuation}有新疑点可发新一轮澄清并保存新回执。`;
      }
      if(task.rsi?.kind==="scan"&&task.rsi.observationV1)prompt=context+supplementBlock;
      const after = rowsBefore.at(-1)?.seq || 0;
      // Attachments the work session has not been given yet.
      const given = new Set(rowsBefore.flatMap((m) => [...(m.images || []), ...(m.files || [])].map((x) => fileRefKey(x))).filter(Boolean));
      const attach = {
        images: (task.attachments?.images || []).filter((x) => { const k = fileRefKey(x); return !k || !given.has(k); }),
        files: (task.attachments?.files || []).filter((x) => { const k = fileRefKey(x); return !k || !given.has(k); }),
      };
      for (const x of [...attach.images, ...attach.files]) if (x.blobId && !x.url) await this.store.grantBlob(x.blobId, session);
      // A supplement that landed while this prompt was built still belongs to this run.
      const [live, liveProf] = await Promise.all([this.findTask(job.id), this.profile()]);
      assert(live, "Task not found");
      if (liveProf.sleeping || (live.rsi && !await this.rsiTaskAllowed(live, liveProf)) || live.status !== "running" || this.isStoppingTask(job.id) || this.sleepCancelledTasks.has(job.id)) return;
      if (live.supplementPending && (live.answer || "") !== input.answer) {
        const delta = (live.answer || "").startsWith(input.answer) ? (live.answer || "").slice(input.answer.length).trim() : (live.answer || "").trim();
        if (delta) {
          if (task.scheduleTemplateId && !(live.answer || "").startsWith(input.answer)) {
            prompt = prefix + supplementLabel + delta + prompt.slice(prefix.length + supplementBlock.length);
          } else prompt += supplementLabel + delta;
          input.answer = live.answer || "";
          await this.updateTask(
            job.id,
            (current) => {
              if (current.supplementPending && (current.answer || "") === (live.answer || "")) current.supplementPending = false;
            },
            { schedule: false, notify: false },
          );
        }
      }
      // Silent Wake: background result, quantum yield, or silent backoff resume avoids pasting another 1800-char resume header.
      const silentWake = (!!(job as Obj)._resumingBackground || !!(job as Obj)._silentWake) && continuing && !chainContext && !supplement && !lockWakeNotice && !task.recovery?.attempts && !handoff && !quotation && !attach.images.length && !attach.files.length;
      turnStart = after;
      if(live.rsi?.kind==="work"&&live.rsi.pendingQuestion){
        // Surface the exact decision via the normal work/attention path.
        // No model round-trip and no extra grant or separate scan question.
        await this.assertRsiDispatch(live.id,session,live.creatorId,live.rsi.planId);
        await this.execute(live.id,{action:"help",text:live.rsi.pendingQuestion});
      }else suspension = await this.runtime.run(session, silentWake ? "" : prompt, undefined, input, attach);
      const last = await this.store.lastMessage(session);
      if (last?.role === "assistant" && !last.calls?.length && last.seq! > after) {
        lastReply = last;
        result = last.text || "";
      }
    } catch (e: any) {
      error = e;
      result = e?.message || String(e);
    } finally {
      stopMonitor();
      const suspensionKind = suspension?.kind ?? "background";
      const parkToken = suspension && !error && !this.resetting && suspensionKind === "background" ? id("w") : undefined;
      // Pin active background execution workspace locks BEFORE releasing parent turn locks so workspaceWait rivals
      // cannot grab the directory before live.ready is set and continuation is scheduled.
      if (parkToken) this.pinParkedWorkspace(job.id, parkToken);
      this.releaseWorkspace(job.id);
      let parked = false, slept = false, stoppedForShutdown = false;
      let repeatDelivery: Task | undefined;
      try {
        let willPark = false, willSleep = false, willStopForShutdown = false;
        await this.updateState(async (s) => {
                const t = s.tasks.find((t) => t.id === job.id);
                if (!t) {
                  this.store.afterCommit(() => {
                    if (parkToken) this.unpinParkedWorkspace(job.id, parkToken, false);
                    this.releaseWorkspace(job.id, false, undefined, true);
                    if (suspension && session) void this.runtime.cleanupTaskBackground?.([session]);
                    this.busy.delete(job.id);
                    this.sleepCancelledTasks.delete(job.id);
                  });
                  return;
                }
                const computer = job.side === "computer" || job.profile === "computer";
                const body = lastReply && authored(lastReply) && bodyLength(lastReply) >= BODY_CHARS ? lastReply : undefined;
                const draftWork = body?.seq && !computer ? unfinishedDraftWork(t) : [];
                if (startedRun && session && !computer) {
                  const stored = await this.store.session(session);
                  t.cwd = stored.cwd;
                }
                if (turnStart !== undefined && !computer && t.status === "running" && !t.completion && t.workSession === session &&
                    (t.recovery || t.simulatedCallNudges || t.bodyNudges || t.settleNudges || t.idleTurnNudges)) {
                  const { rows } = await this.store.sharedMessages(session);
                  if (advancedSince(rows, turnStart, t.cycleBoundarySeq || 0)) resetFaultStreak(t);
                }
                let liveToRegister: LiveSuspension | undefined;
                let noticeToEmit: Message | undefined;
                let wakeAtAfterCommit: number | undefined;
                if (t.status === "running") {
                  if (t.rsi && (!currentRsiPlan(s.tasks.find(p => p.id === t.rsi!.planId), t, s.ownerId, s.instruction) ||
                      !s.ownerId || !await this.activeSchedulerOwner(s.ownerId))) {
                    this.fenceRsiChild(t, Date.now());
                  } else if (this.isStoppingTask(t.id)) {
                    // control(stop) pre-aborted this run before its DB commit landed; do not misclassify as a fault/recovery.
                    t.status = "stopped";
                    t.nextCheckAt = 0;
                    t.result = "用户停止：续做前核对外部操作，不要重放。";
                    t.finishedAt = Date.now();
                  } else if (this.stopping || this.root?.stopping) {
                    t.status = "running";
                    willStopForShutdown = true;
                  } else if (s.sleeping || this.sleepCancelledTasks.has(t.id) || t.rsi&&rsiPaused(s.tasks.find(p=>p.id===t.rsi!.planId))) {
                    // Employee was put to sleep (or woken right after sleep abort): cancel gracefully without triggering false fault recovery or error noise.
                    delete t.backgroundWait;
                    delete t.quantumYield;
                    delete t.backoffYield;
                    t.status = "queued";
                    t.nextCheckAt = 0;
                    t.queueReason = s.sleeping ? "热心市民已进入睡眠模式，唤醒后继续。" : "热心市民刚结束睡眠，即将继续执行。";
                    willSleep = true;
                  } else if (schedulerPermissionRevoked) {
                    t.status = "stopped";
                    t.nextCheckAt = 0;
                    t.finishedAt = Date.now();
                    t.result = "BOT 所属账号或执行会话归属无法核实，已停止。请核对账号权限和此前操作。";
                  } else if (error && isTokenBudgetTrippedError(error)) {
                    // Token budget circuit breaker tripped: pause task cleanly without burning fault attempts or tainting memories.
                    delete t.backgroundWait;
                    delete t.quantumYield;
                    delete t.backoffYield;
                    t.status = "queued";
                    t.nextCheckAt = 0;
                    t.queueReason = "系统 Token 预算已触发熔断，暂停执行；管理员手动启动后自动继续。";
                    willSleep = true;
                  } else if (suspension && !error && !this.resetting) {
                    if (suspensionKind === "quantum") {
                      // Yield Point 1: clean turn-boundary cooperative quantum yield (zero recovery penalty, zero noise message).
                      this.clearRecovery(t);
                      delete t.backgroundWait;
                      delete t.backoffYield;
                      t.status = "queued";
                      t.nextCheckAt = suspension.nextCheckAt ?? 0;
                      t.quantumYield = { at: Date.now(), deferOnce: true };
                      t.queueReason = suspension.reason || "已按时间片协作让出执行名额，等待下一轮继续。";
                      willPark = true;
                    } else if (suspensionKind === "backoff") {
                      // Yield Point 4: silent LLM 429/5xx backoff yield (zero faultAttempts increment, zero error message).
                      delete t.backgroundWait;
                      delete t.quantumYield;
                      t.status = "deferred";
                      // Time spent settling the previous turn counts toward the backoff.
                      const resumeAt = suspension.nextCheckAt || Date.now() + 3000;
                      t.nextCheckAt = resumeAt;
                      t.backoffYield = true;
                      t.queueReason = suspension.reason || "上游限流或暂不可用，已让出名额静默退避等待重试。";
                      willPark = true;
                      wakeAtAfterCommit = resumeAt;
                    } else if (t.supplementPending) {
                      // Millisecond race closure: user supplement landed right before parking.
                      // Keep background jobs alive, skip parking, and requeue immediately.
                      this.clearRecovery(t);
                      delete t.backgroundWait;
                      delete t.quantumYield;
                      delete t.backoffYield;
                      t.status = "queued";
                      t.nextCheckAt = 0;
                      t.queueReason = "收到用户新指令，跳过挂起立即续做（后台作业保持运行）。";
                      willPark = true;
                    } else {
                      const isBgCappedScope = Boolean(t.scheduleTemplateId || t.schedule?.repeat || t.spawnedFromScheduleTemplateId && !t.rsi?.observationV1);
                      if (isBgCappedScope && (t.bgParkCount || 0) >= RECURRING_CHILD_MAX_BG_PARKS) {
                        this.clearRecovery(t);
                        delete t.backgroundWait;
                        delete t.quantumYield;
                        delete t.backoffYield;
                        delete t.waitYieldToNextCycle;
                        t.bgParkCapped = true;
                        willPark = false;
                        if (t.scheduleTemplateId || t.spawnedFromScheduleTemplateId) {
                          t.status = "done";
                          t.silent = Boolean(t.scheduleTemplateId);
                          t.delivered = false;
                          t.result = `本轮执行后台挂起次数已达上限（${RECURRING_CHILD_MAX_BG_PARKS} 次），已终止后台作业并自动结束本轮。`;
                          t.summary = excerpt(t.result, 200);
                        } else {
                          t.result = `本轮周期执行后台挂起次数已达上限（${RECURRING_CHILD_MAX_BG_PARKS} 次），已终止后台作业并排到下一周期。`;
                          const boundarySeq = session ? await this.store.lastSeq(session) : 0;
                          this.armSchedule(t, Date.now(), boundarySeq);
                        }
                      } else {
                        if (isBgCappedScope) t.bgParkCount = (t.bgParkCount || 0) + 1;
                        this.clearRecovery(t);
                        const live: LiveSuspension = { session, token: parkToken || id("w"), wait: suspension };
                        t.backgroundWait = { token: live.token, session };
                        t.status = "deferred";
                        t.nextCheckAt = 0;
                        t.queueReason = result = "已让出执行名额，后台结果返回后在原会话续做。";
                        noticeToEmit = await this.store.append(session, { role: "assistant", notice: true, text: result });
                        liveToRegister = live;
                        willPark = true;
                      }
                    }
                  } else if (this.absorbStep(t)) {
                    // 这一步已经结束，才吸收期间送到的事件或被错过的一拍。
                    if (!error) this.clearRecovery(t);
                  } else if (error) {
                    t.failures = (t.failures || 0) + 1;
                    this.recover(t, result);
                    // Typed host-only classification survives redaction of
                    // system provider messages. Use the existing fault budget;
                    // do not grant another proactive length retry on resume.
                    const outputLength = error?.status === 0 && (error?.kind === "length" || error?.kind === "length_recovery");
                    if (outputLength) t.recovery.outputLength = true;
                    const protocolOutput = error?.kind === "protocol_output";
                    if (protocolOutput) {
                      t.recovery.protocolOutput = true;
                      t.recovery.protocolRevision = t.revision || 0;
                      t.recovery.protocolCycle = t.cycleBoundarySeq || 0;
                    }
                    const failText = String(result || t.result || "");
                    if (!outputLength && !protocolOutput && !TRANSPORT_FAILURE_RE.test(failText)) {
                      const failAt = Date.now();
                      const penalized = penalizeRecalledMemories(
                        s.memories as MemoryRecord[],
                        t.recalledMemoryIds || [],
                        "failure",
                        failAt,
                        failText,
                      );
                      const tainted = taintMemoriesByTask(s.memories as MemoryRecord[], t.id, ["task_failed"], failAt);
                      if (penalized.changed || tainted.changed) {
                        this.store.afterCommit(() => this.auditor?.scheduleEmployeeAudit(this.employeeId));
                      }
                    }
                    const requesterId = taskConversationUser(t, s.ownerId);
                    await observeTaskOutcome(this.store, {
                      employeeId: this.employeeId,
                      ownerId: s.ownerId,
                      userId: requesterId,
                      outcome: "failed",
                    }).catch(() => {});
                  } else if (computer && result) {
                    this.clearRecovery(t);
                    t.side = "work";
                    t.status = "queued";
                    t.handoff = "";
                    t.answer = (t.answer ? t.answer + "\n" : "") +
                      "电脑会话完成，以下为结果数据、不是新授权；只继续未完成事项，不重做：\n" +
                      result;
                  } else if (t.completion && t.completedRevision !== undefined && t.completedRevision !== (t.revision || 0)) {
                    // A supplement arrived after task_complete was accepted: that completion is stale, deliver only the newer revision.
                    this.clearRecovery(t);
                    t.status = "queued";
                    t.nextCheckAt = 0;
                    t.answer = (t.answer ? t.answer + "\n" : "") +
                      "上一轮已调用 task_complete，但之后收到新补充，未交付；在已验证结果基础上只做新增部分，再按最新要求交付，不要重做已完成步骤。";
                  } else if (t.completion) {
                    this.clearRecovery(t);
                    t.status = "done";
                    const deliverableText = String(t.deliverable || "").trim();
                    const summaryText = String(t.summary || "").trim();
                    const completionText = String(t.completion || "").trim();
                    const main = deliverableText || summaryText;
                    result = main && main !== completionText
                      ? main + "\n\n---\n\n**验证证据**\n\n" + t.completion
                      : t.completion;
                    t.result = result;
                    const version = t.deliveryVersions?.at(-1);
                    if (version?.status === "draft") version.status = t.deliveryReviewStatus === "host_checked" || t.deliveryReviewStatus === "host_partial" || t.deliveryReviewStatus === "program_validated" || t.deliveryReviewStatus === "skipped_low_risk" || t.deliveryReviewStatus === "skipped_by_setting" ? t.deliveryReviewStatus : "final";
                    // Commit the conclusion and its boundary with the accepted revision,
                    // before releasing the workspace or allowing follow-ups to start.
                    if (reviewsDelivery && t.continuousDelivery && t.workSession && !t.group && !t.schedule && !t.scheduleTemplateId && !t.spawnedFromScheduleTemplateId) {
                      const text = deliveryConclusion(t);
                      if (lastReply?.text !== text)
                        lastReply = await this.store.append(t.workSession, { role: "assistant", text, error: false });
                      t.deliveredThroughSeq = lastReply?.seq;
                    }
                    t.settlePreferred = false;
                    delete t.deliverableNeeded;
                    clearTurnNudges(t);
                    if (t.scheduleTemplateId) {
                      t.delivered = true;
                      t.silent = false;
                    }
                    // armSchedule clears the current cycle's quality, evidence and caveats.
                    if (t.schedule?.repeat) repeatDelivery = { ...t };
                  } else if(t.rsi?.kind==="scan"&&t.rsi.observationV1){
                    // No committed observation. Never turn free text into a
                    // delivery, a decision, or a claim that nothing changed.
                    if(t.supplementPending){
                      t.status="queued";t.nextCheckAt=0;
                    }else{
                      t.status="done";t.silent=true;t.delivered=false;
                      t.result=t.summary="未收到有效的核查结论，本轮未派单。";
                    }
                  } else if (reviewsDelivery && !computer && !suspension && session && t.workSession === session &&
                      lastReply?.seq && authored(lastReply) && await this.holdTurnDecision(s, t, lastReply.seq, result)) {
                    result = t.waiting!;
                  } else if (!computer && simulatedCall(lastReply)) {
                    result = "模型未发出正式工具调用，未执行其中的操作。";
                    if ((t.simulatedCallNudges || 0) < 2) {
                      t.simulatedCallNudges = (t.simulatedCallNudges || 0) + 1;
                      t.status = "queued";
                      t.nextCheckAt = Date.now();
                      addReviewReminder(t, "上轮仅输出了工具调用示例，没有执行。请通过原生工具调用继续。先核对已有回执，禁止重复外部写入，不要将调用示例用作交付正文。");
                    } else {
                      this.recover(t, "模型连续输出工具调用文本，未实际执行。");
                    }
                  } else if (t.scheduleTemplateId && !t.settlePreferred) {
                    this.clearRecovery(t);
                    t.status = "done";
                    t.silent = true;
                    t.delivered = false;
                    t.result = result || "本轮巡检结束，无需交付。";
                    t.summary = excerpt(result || "静默巡检结束，无异常需交付", 200);
                  } else if (t.schedule?.repeat) {
                    this.clearRecovery(t);
                    t.result = result;
                    const boundarySeq = session ? await this.store.lastSeq(session) : 0;
                    this.armSchedule(t, Date.now(), boundarySeq);
                  } else if (t.settlePreferred && !body) {
                    t.status = "waiting";
                    t.nextCheckAt = 0;
                    t.waiting = "任务尚未正式交付。\n" + unfinishedText(unfinishedSteps(t.plan)) +
                      (reviewsDelivery ? "已保留草稿。继续任务可复核已有成果，再确认具体版本。" : SETTLE_CHOICE);
                    t.waitingAssist = reviewsDelivery
                      ? { title:"交付尚未复核", allowCustom:true, reviewDraft:true,
                          quickActions:[{label:"继续原任务",reply:"请保留已有正文，复核后再提交。",tone:"primary"}] }
                      : settleAssist("任务尚未正式交付，请选择处理方式");
                  } else if (body?.seq && !suspension && draftWork.length) {
                    // Same authorized session/task; the original assistant row is already the draft.
                    // Repeated prose (including a changed or longer draft) is not new work.
                    const next=draftWork.slice(0,3).join("；");
                    if (!(t.idleTurnNudges||0)) {
                      t.idleTurnNudges=1;
                      t.status="queued"; t.nextCheckAt=Date.now();
                      addReviewReminder(t,`草稿 #${body.seq} 已保存在原会话，无需交付或重贴。请在原授权内继续：${next}。先核对已有结果，勿重复对外操作；需要用户决定时再提问。完成并验证后才交付。`);
                    } else {
                      this.recover(t,`还没有完成或验证：${next}。已保留草稿，继续原步骤，不重复对外操作。`);
                    }
                  } else if (!computer && body?.seq) {
                    if ((t.bodyNudges || 0) < 2) {
                      t.bodyNudges = (t.bodyNudges || 0) + 1;
                      t.status = "queued";
                      t.nextCheckAt = Date.now();
                      addReviewReminder(t, `已保存正文 #${body.seq}。若符合最新要求，直接调用 task_complete(deliverableRefs:[${body.seq}])，附真实依据、限制和用户变更。若只写了摘要，先用已取得的回执补全用户要求的详细报告，保留逐场景步骤、预期、实测结果和必要截图，再引用详细版。不要重贴同一正文、重建计划或重复外部操作。`);
                    } else {
                      t.closeoutDraft = { session, revision: t.revision || 0, seq: body.seq };
                      t.status = "waiting";
                      t.nextCheckAt = 0;
                      const done = (t.plan || []).filter((step: Obj) => step.status === "completed").map((step: Obj) => formatUserFacingPhaseAuditStep(step.content));
                      t.waiting = ["已保存报告草稿，尚未完成交付核验。可沿用已有结果继续核验，或补充具体要求。",
                        done.length ? "已完成 " + done.join("、") : "", unfinishedText(unfinishedSteps(t.plan))].filter(Boolean).join("\n");
                      t.waitingAssist = { title: "核对报告草稿", allowCustom: true, reviewDraft: true,
                        quickActions: [{ label: REVIEW_EXISTING, reply: REVIEW_EXISTING, tone: "primary" }] };
                    }
                  } else if (!computer && this.canSettleNudge(t, result, reviewsDelivery)) {
                    // Same-cycle correct: re-queue immediately with a nudge instead of waiting on recover backoff.
                    t.settleNudges = (t.settleNudges || 0) + 1;
                    t.status = "queued";
                    t.nextCheckAt = Date.now();
                    const reminder = "你已写出交付说明但未调用 task_complete。请单独调用 task_complete 收口：deliverableRefs 可省略（系统会选用最新较长正文），不要重写正文；有未完成步骤时不能交付。";
                    if (reviewsDelivery) addReviewReminder(t, reminder);
                    else t.answer = (t.answer ? t.answer + "\n" : "") + reminder;
                  } else if (!computer && !suspension && Boolean(result?.trim()) && planUnresolved(t.plan).length > 0 && (t.idleTurnNudges || 0) < 1) {
                    // Generic 1-shot non-fault idle-turn reminder when prose ended a turn with unresolved plan steps.
                    t.idleTurnNudges = (t.idleTurnNudges || 0) + 1;
                    t.status = "queued";
                    t.nextCheckAt = Date.now();
                    const unresolvedList = planUnresolved(t.plan).slice(0, 6).join("、");
                    const brief = session ? await loadTaskBrief(this.store, session).catch(() => undefined) : undefined;
                    const boundarySeq = t.cycleBoundarySeq || 0;
                    const pausedPhases = (brief?.phases || []).filter(
                      (p) =>
                        p &&
                        p.phaseSession &&
                        (boundarySeq <= 0 || (p.seq || 0) > boundarySeq) &&
                        (p.status === "paused_for_lock" || p.status === "queued"),
                    );
                    const pausedHint = pausedPhases.length
                      ? `\n当前存在因工作区锁已同步退出的子阶段（并未在后台运行），请立即显式调用并传 resumePhase 续做：\n${pausedPhases.map((p) => `- ${p.role}(resumePhase="${p.phaseSession}")`).join("\n")}`
                      : "";
                    t.answer = (t.answer ? t.answer + "\n" : "") +
                      `[继续执行提醒] 上一轮仅输出了文字说明并结束，但计划仍有未完结步骤（${unresolvedList}）。请直接发起下一步工具调用（继续执行、调用 task_wait/task_ask_user 挂起等待，或在完成验证后更新计划并 task_complete），不要仅回复说明文字就结束本轮。${pausedHint}`;
                  } else {
                    const note = result.trim();
                    const safe = note && note.length < BODY_CHARS &&
                      !/deliverableRefs?|task_\w+|<thinking>|\[Called tool|\[Delivered this turn\]/i.test(note);
                    this.recover(t, "执行轮已结束但未验证交付。" + (safe ? "上次进展：" + note : "将沿用已取得的结果，继续核对未完成项。"));
                  }
                }
                // task_complete 会先把重复任务标成 done；周期还在，就回到同一条的下一拍，不另开。
                if (t.status === "done" && t.schedule?.repeat) {
                  const boundarySeq = session ? await this.store.lastSeq(session) : 0;
                  this.armSchedule(t, Date.now(), boundarySeq);
                }
                const run = [...s.runs]
                  .reverse()
                  .find((r) => r.taskId === t.id && r.status === "running");
                if (run) {
                  run.status = t.status;
                  run.result = result;
                  run.ended = Date.now();
                }
                const terminalNow = ended(t.status);
                const terminalSessions = terminalNow
                  ? [...new Set([session, t.workSession, t.computerSession, t.backgroundWait?.session].filter((v): v is string => typeof v === "string" && !!v))]
                  : [];
                if (terminalNow) {
                  delete t.backgroundWait;
                  delete t.quantumYield;
                  delete t.backoffYield;
                  t.finishedAt = Date.now();
                  if (t.status === "done") {
                    const cleanOwnerDone =
                      (!t.group || Boolean(t.group.byOwner)) &&
                      !t.hadRecovery &&
                      !t.bgParkCapped &&
                      !(t.failures || 0) &&
                      !t.approvedPartial &&
                      !t.hadApprovedPartial &&
                      t.deliveryQuality !== "partial" && !t.deliveryReviewStatus &&
                      !t.outlineReview?.length &&
                      !(t.gitAudit?.unapprovedHighRisk?.length);
                    if (cleanOwnerDone && t.memoryFeedback?.length) {
                      const used = t.memoryFeedback.filter(f => s.memories.some(m => m.id === f.id && m.updatedAt === f.version));
                      corroborateRecalledMemories(s.memories as MemoryRecord[], used.map(f => f.id), t.id, t.finishedAt, {
                        silent: Boolean(t.silent),
                        corroborationKey: t.scheduleTemplateId || t.id,
                      });
                    }
                    const requesterId = taskConversationUser(t, s.ownerId);
                    await observeTaskOutcome(this.store, {
                      employeeId: this.employeeId,
                      ownerId: s.ownerId,
                      userId: requesterId,
                      outcome: "done",
                    }).catch(() => {});
                  } else if (t.status === "failed" && !error && !lastReply?.adviserFailure) {
                    const failText = String(result || t.result || "");
                    if (!TRANSPORT_FAILURE_RE.test(failText)) {
                      const penalized = penalizeRecalledMemories(
                        s.memories as MemoryRecord[],
                        t.recalledMemoryIds || [],
                        "failure",
                        t.finishedAt,
                        failText,
                      );
                      const tainted = taintMemoriesByTask(s.memories as MemoryRecord[], t.id, ["task_failed"], t.finishedAt);
                      if (penalized.changed || tainted.changed) {
                        this.store.afterCommit(() => this.auditor?.scheduleEmployeeAudit(this.employeeId));
                      }
                    }
                  }
                }
                if (terminalNow) delete t.memoryFeedback;
                const templateSync = t.scheduleTemplateId && !(t.rsi?.observationV1&&t._statsCounted) ? this.syncTemplateFromChild(s, t, Date.now()) : { pruneSessions: [] as string[], triggerCatchup: false };
                // Register suspension BEFORE deleting busy in the same afterCommit so tick() zombie self-heal has zero race window.
                this.store.afterCommit(() => {
                  if (liveToRegister) {
                    if (this.stopping || this.resetting || this.deleting || s.sleeping) {
                      liveToRegister.wait.cancel();
                      this.unpinParkedWorkspace(t.id, liveToRegister.token, false);
                      const cancelReason = (this.stopping || this.root?.stopping)
                        ? "Server shutting down"
                        : s.sleeping
                          ? "热心市民已进入睡眠模式"
                          : undefined;
                      this.runtime.cancel(session, cancelReason);
                      if (session) void this.runtime.cleanupTaskBackground?.([session], cancelReason);
                    } else {
                      this.suspensions.set(t.id, liveToRegister);
                      const ready = (text?: string) => {
                        if (this.suspensions.get(t.id) !== liveToRegister) return;
                        liveToRegister.ready = { text };
                        this.schedule();
                      };
                      void liveToRegister.wait.result.then(ready, () => ready());
                      if (noticeToEmit) this.runtime.emit("message_end", noticeToEmit, session);
                    }
                  } else {
                    if (parkToken) this.unpinParkedWorkspace(job.id, parkToken, false);
                    if (suspension && willPark && suspensionKind === "background") {
                      // Supplement arrived right before parking: stop only observation, keep background jobs alive.
                      suspension.cancel();
                    } else if (suspension && !willPark && session) {
                      // Cooperative yield was aborted/superseded (e.g. sleep/stop/status changed): clear retained RunRuntimeState & background jobs.
                      void this.runtime.cleanupTaskBackground?.([session]);
                    }
                  }
                  if (terminalNow) {
                    this.releaseWorkspace(t.id, false, undefined, true);
                    if (terminalSessions.length) void this.runtime.cleanupTaskBackground?.(terminalSessions);
                  }
                  if (templateSync.pruneSessions.length) {
                    for (const sid of templateSync.pruneSessions) {
                      void this.store.deleteSession(sid).catch(() => {});
                      void this.store.remove(TASK_BRIEF_KIND, sid).catch(() => {});
                    }
                  }
                  if (wakeAtAfterCommit !== undefined) this.wake(wakeAtAfterCommit);
                  const wasSleepCancelled = this.sleepCancelledTasks.delete(job.id);
                  this.busy.delete(job.id);
                  if (templateSync.triggerCatchup || t.waitYieldToNextCycle || (wasSleepCancelled && !s.sleeping)) this.schedule();
                });
        }, job.id);
        parked = willPark;
        slept = willSleep;
        stoppedForShutdown = willStopForShutdown;
      } finally {
        this.sleepCancelledTasks.delete(job.id);
        if (!parked) {
          if (parkToken) this.unpinParkedWorkspace(job.id, parkToken, false);
          suspension?.cancel();
        }
      }
      if (parked || slept || stoppedForShutdown) return;
      const [postProfile, currentTask] = await Promise.all([this.profile(), this.findTask(job.id)]);
      const repeatDelivered = !!repeatDelivery;
      const task = repeatDelivery && currentTask
        ? { ...repeatDelivery, status: currentTask.status, checkpoint: currentTask.checkpoint }
        : currentTask;
      if (task?.status === "running" && (this.stopping || this.root?.stopping)) return;
      if (task && taskTabsFinished(task.status)) this.runtime.taskFinished?.(task.id);
      // The parked task has an exact submit receipt and creator-only draft
      // card; a second assistant pause turn would break the recoverable pair.
      if (startedRun && session && task && !task.pendingDeliveryReview &&
          !(error?.kind === "protocol_output" && task.status === "recovering") &&
          !(task.status === "queued" && simulatedCall(lastReply))) {
        const conclusion = task.status === "done"
          ? deliveryConclusion(task)
          : task.status === "stopped" ? (result || task.result || "用户停止：续做前核对外部操作，不要重放。")
          : task.status === "approval" ? "等待你确认：" + task.approval
          : task.status === "review_paused" ? task.waiting
          : task.status === "waiting" ? "需要你处理：" + task.waiting
          : task.status === "deferred" && repeatDelivered ? (task.summary || task.result || "本轮已完成。") + "\n\n" + task.checkpoint
          : task.status === "deferred" ? `已挂起，等待外部结果；${task.nextCheckAt ? `预计 ${beijingDateTime(task.nextCheckAt)} 自动复查` : "到期继续原任务"}。\n\n` + task.checkpoint
          : task.status === "recovering" ? "本轮未完成，将在原会话恢复。\n\n原因：" + task.recovery?.reason
          : task.status === "queued" && task.side === "computer" ? "已交接电脑会话，等待执行结果；主任务尚未完成。"
          : task.status === "queued" && task.workspaceWait ? (task.queueReason || "工作区正由另一任务写入，释放后自动续做。")
          : result || task.checkpoint || "本轮已结束，任务尚未验证交付。";
        if (lastReply?.text !== conclusion) {
          await this.store.append(session, { role: "assistant", text: conclusion, error: !!error || task.status === "recovering" });
          this.runtime.emit("employee_changed", { employeeId: this.employeeId });
        }
      }
      const delivered = (task?.status === "done" && !task?.silent) || repeatDelivered;
      const failedConclusion = Boolean(task && !delivered && (task.status === "failed" || (task.status === "waiting" && task.recovery?.exhausted)));
      const conclusion: "success" | "failed" | undefined = delivered ? "success" : failedConclusion ? "failed" : undefined;
      const adviserFailure=task?.status==="failed" && lastReply?.adviserFailure===true;
      let posted = false;
      if (task?.novaVerify?.groupId) {
        const proof=task.novaVerify;
        const code=delivered?"finished":failedConclusion?"failed":["waiting","approval"].includes(task.status)?"waiting":
          ["stopped","cancelled"].includes(task.status)?task.status:undefined;
        if (code) await this.runtime.groups?.novaVerificationNotice?.(proof.groupId,task.owner.token,this.employeeId,task.id,
          {repo:proof.repo,sha:proof.sha,code},proof.configId);
        return; // No raw result, prompt or workspace path goes to the group or the private Bot chat.
      }
      if (task?.status === "failed" && !adviserFailure && !task.silent && await getShare(this.store, postProfile)) {
        posted = await this.toChat(postProfile.chatSession, task.group, {
          role: "assistant", text: task.summary || task.result || task.error || "任务失败，请查看任务详情。",
          conclusion: "failed", taskNoticeId: partialDigest([this.employeeId, task.id, task.revision, "failed", task.finishedAt]),
          tasks: [{ id: task.id, title: task.title || task.text.slice(0, 80), status: task.status }],
        }, false);
      }
      if (task?.status === "review_paused" && (task.reviewHold?.repair || !task.reviewHold?.versionId) &&
          !task.silent && (postProfile.chatSession || task.group)) {
        const id=partialDigest([this.employeeId,task.id,task.workSession,task.revision,"review_paused",task.waiting]);
        const message:Message={
          role:"assistant", progress:true, taskNoticeId:id,
          text:task.reviewHold?.repair ? "现有材料不足以给出可靠结论，这次已暂停。补充来源或调整要求后可以继续。" : "**核查暂停**\n\n"+task.waiting,
          tasks:[{id:task.id,title:task.title||task.text.slice(0,80),status:task.status}],
        };
        // The repair draft used to be creator-only. Do not widen that audience
        // or send it twice on replay just because the block is now plain text.
        if(task.reviewHold?.repair && task.reviewHold.versionId)
          await this.upsertNoticeToChat(postProfile.chatSession,task,id,existing=>existing?null:message,false,{message,broadcast:false});
        else await this.toChat(postProfile.chatSession,task.group,message,false);
      }
      if ((postProfile.chatSession || task?.group) && task && (delivered || adviserFailure || ["waiting", "approval"].includes(task.status))) {
        // Chat stays brief for done (full evidence lives on task.result / TaskDetail / export).
        // waiting/approval keep the full prompt so the user can answer from the bubble.
        const receipt = delivered ? deliveryNotice(task) : undefined;
        const latest = task.deliveryVersions?.at(-1);
        const version = latest && ((delivered && (isFinalDeliveryVersionStatus(latest.status))) ||
          (task.status === "waiting" && task.reviewHold?.versionId === latest.id && !task.reviewHold?.repair && !task.reviewHold?.decision) ||
          (task.status === "approval" && task.partialDelivery && !isRiskPartial(task) && latest.status === "partial"))
          ? latest : undefined;
        const held = task.status === "waiting" && task.reviewHold?.repair ? currentInterim(task) : undefined;
        const decision = reviewsDelivery && task.status === "waiting" && task.waitingAssist?.kind === "choice"
          ? task.waitingAssist : undefined;
        const prompt = decision && task.reviewHold?.decision ? choicePrompt(task.waiting!, decision)
          : task.status==="waiting" && task.reviewHold?.repair && !held
          ? task.reviewHold.replyTooLong ? "这份回复还没能满足篇幅要求。你可以调整字数限制或缩小范围。" : "现有材料不足以给出可靠结论。请补充来源或调整要求后继续。"
          : task.waiting;
        const body = adviserFailure ? String(task.result) : receipt?.body ||
          (held ? interimText(held) + "\n\n" : "") + (prompt || task.approval || "需要处理。");
        const quote = !task.group && task.chatSource?.session === postProfile.chatSession && await this.store.message(postProfile.chatSession!, task.chatSource.seq) ? await this.store.quote(postProfile.chatSession!, task.chatSource.seq) : undefined;
        const assistImages = !delivered && task.status === "waiting" && task.waitingAssist?.images?.length
          ? task.waitingAssist.images
              .filter((img) => img.url && !body.includes(img.url))
              .slice(0, 2)
              .map((img) => ({ mime: "image/jpeg", url: img.url }))
          : [];
        const understanding=task.requirementHistory?.at(-1);
        const questionVersion=task.status==="waiting" && !version && understanding?.question &&
          understanding.revision===(task.revision||0) && understanding.question===clip(task.waiting||"",400) && task.workSession
          ? requirementNoticeVersion(this.employeeId,task,understanding,(await retiredContext(this.store,task.workSession))?.generation) : undefined;
        const message: Message = {
          role: "assistant",
          ...(questionVersion&&{requirementNoticeVersion:questionVersion}),
          ...versionNotice(receipt?.text ?? ("**" + (adviserFailure ? "系统校验中断" : task.group ? "需要处理" : "需要你处理") + "**\n\n" + body), version),
          ...(held && { interimVersion: held.version, progress: true }),
          ...(task.status === "waiting" && { decisionSeq: task.attentionSeq }),
          ...(receipt && { deliveryQuality: receipt.partial ? "partial" : "full", ...(task.deliveryReviewStatus && { deliveryReviewStatus: task.deliveryReviewStatus, deliveryReviewReason:task.deliveryReviewReason }),...(task.hostAcceptance&&{hostAcceptance:task.hostAcceptance}) }),
          ...(receipt?.inlineReport && !repeatDelivered && { inlineReport: receipt.inlineReport }),
          quote,
          delivery: !adviserFailure,
          taskNoticeId: taskNoticeId(this.employeeId, task, delivered ? "delivery" : adviserFailure ? "adviser_failure" : task.status === "approval" ? "approval" : "waiting"),
          ...(conclusion ? { conclusion } : {}),
          ...(delivered && task.deliverable?.trim() ? { hasDeliverable: true } : {}),
          ...(assistImages.length ? { images: assistImages } : {}),
          ...(delivered && task.deliverableFiles?.length ? { files: task.deliverableFiles } : {}),
          ...(delivered && task.preview ? { preview: task.preview } : {}),
          tasks: [
            {
              id: task.id,
              title: task.title || task.text.slice(0, 80),
              status: task.status,
              ...(task.scheduleTemplateId ? { scheduleTemplateId: task.scheduleTemplateId, runSeq: task.runSeq } : {}),
            },
          ],
        };
        // In a group, a result or a question goes back to whoever asked (see Groups.post).
        posted = delivered
          ? await this.publishFinalDeliveryToChat(postProfile.chatSession, task, message, true)
          : !adviserFailure && (task.status==="waiting"||task.status==="approval")
            ? await this.publishCurrentAttentionNotice(postProfile.chatSession,task.group,message,true)
            : await this.toChat(postProfile.chatSession, task.group, message, true);
      }
      if (!posted && task && conclusion) {
        const fallbackBody = delivered
          ? String(task.summary || task.result || "已完成，详情见任务。")
          : String(task.waiting || task.result || "任务失败。");
        this.runtime.taskEvent?.(this.employeeId, {
          group: task.group ? { id: task.group.groupId, name: task.group.name } : undefined,
          message: fallbackBody,
          taskId: task.id,
          taskTitle: task.title || task.text.slice(0, 80),
          taskStatus: task.status,
          conclusion,
          ...(delivered && task.deliverable?.trim() ? { deliverableText: task.deliverable } : {}),
          ...(delivered && task.deliverableFiles?.length ? { files: task.deliverableFiles } : {}),
          ...(delivered && task.preview ? { preview: task.preview } : {}),
          at: Date.now(),
        });
      }
    }
  }
  /** Task prompt block for a task started in a group chat: its bulletin and who asked. */
  private async groupTaskNote(group: TaskGroup) {
    if (await this.store.object(BOT_ARCHIVE, group.groupId))
      return "\n[历史任务] 原群已归档。进度仅通知创建人，结论和协助请求通知当前共享成员。";
    const context = await this.runtime.groups?.taskContext(group.groupId, this.employeeId, group.dispatch?.requestSeq);
    if (!context) return `\n[群聊来源] 本任务来自群聊「${group.name}」，该群聊已不存在；进展和结果改发到你自己的沟通会话。`;
    return `\n[群聊来源] 本任务由群聊「${group.name}」中的${group.requester.kind === "user" ? "用户" : "热心市民"}「${group.requester.name}」发起；阶段产物、提问和最终结果会自动发到该群聊，不必另行通知。` +
      (group.byOwner ? "" : "发起人不是你的归属用户：只按任务内容做事（可以用你自己的密码本），不读取或外发该用户的私人数据、账号内容和本机文件。需要这些时用 task_ask_user，请该用户在群里确认。") +
      (context.request ? `\n[群任务来源原文，仅用于核对目标和限制，不扩大本任务范围] ${context.request}` : "") +
      (context.bulletin ? `\n[群公告]（本群的工作规则，分工以公告为准；不扩大授权）\n${clip(context.bulletin, 4000)}` : "") +
      (context.others.length ? `\n[分工] 群里的其他热心市民：${context.others.join("、")}。按群公告，不要代做分给其他成员的工作：回执里的 @ 仅供阅读，不唤起对话或授权派单。你只完成自己的部分。` : "");
  }
  monitorComputer(taskId: string, session: string) {
    let stopped = false,
      checking = false;
    const grant =
      (this.nativePresence?.sampledAt || Date.now()) -
      (this.nativePresence?.idleMs || 0);
    const timer = setInterval(() => {
      if (checking || stopped || this.closed) return;
      checking = true;
      void (this.runtime.presence?.() || systemPresence())
        .then(async (desk) => {
          if (stopped || this.closed) return;
          this.nativePresence = desk;
          const inputAt = (desk.sampledAt || Date.now()) - desk.idleMs;
          if (desk.available && !desk.locked && inputAt <= grant + 1000) return;
          stopped = true;
          clearInterval(timer);
          await this.update((s) => {
                        const task = s.tasks.find((t) => t.id === taskId);
                        if (!task || task.status !== "running") return;
                        task.status = "queued";
                        task.nextCheckAt = Date.now() + 2000;
                        task.checkpoint =
                          "用户重新使用电脑、锁屏或桌面状态不可确认，已让出。保留原Chrome会话与计划，续做先核对外部操作，不重放提交。";
                        s.desktopAskAfter =
                          desk.available && !desk.locked ? Date.now() + 300000 : 0;
                      });
          this.runtime.cancel(session);
        })
        .catch(() => {})
        .finally(() => (checking = false));
    }, 2000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }
  async takeover(a: Obj) {
    assert(this.takeovers.has(a.id), "No pending browser takeover");
    await this.update((s) => {
            if (a.accepted) {
              this.takeovers.get(a.id)!.accepted = true;
            } else {
              s.desktopAskAfter = Date.now() + 300000;
              this.takeovers.delete(a.id);
            }
          });
  }
  async transcript(session: string) {
    const s = await this.state(),
      task = s.tasks.find(
        (t) => t.workSession === session || t.legacyWorkSession === session || t.computerSession === session,
      );
    assert(task, "Not an employee-owned session");
    const runs = s.runs.filter((r) => r.taskId === task.id),
      entries = runs
        .flatMap((r) => [
          ...(r.notes || []),
          {
            kind: "result",
            scene: r.scene,
            status: r.status,
            text: r.result || "",
            at: r.ended || Date.now(),
          },
        ])
        .sort((a, b) => a.at - b.at);
    return { title: task.text, entries };
  }
}
