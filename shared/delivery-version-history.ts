import { isPendingDeliveryReview } from "./delivery-review-mode";
import type { HostAcceptance } from "./host-delivery-proof";
import type { VersionVerificationMedia } from "./verification-media";
export type DeliveryVersionStatus =
  | "preview"
  | "reviewing"
  | "draft"
  | "gaps"
  | "unavailable"
  | "partial"
  | "final"
  | "accepted"
  | "unverified"
  | "skipped_by_setting"
  | "program_validated"
  | "skipped_low_risk"
  | "host_checked"
  | "host_partial";

export type DeliveryVersionRef = {
  id: string;
  number: number;
  status: DeliveryVersionStatus;
  deliverableId?: string;
  revisionFamily?: string;
  deliveryReviewReason?: string[];
  hostAcceptance?: HostAcceptance;
  verificationVideos?:VersionVerificationMedia[];
};

export type DeliveryVersionEntry = {
  id: string;
  number: number;
  status: DeliveryVersionStatus;
  text: string;
  at?: number;
  interimVersion?: string;
  deliverableId?: string;
  revisionFamily?: string;
  deliveryReviewReason?: string[];
  hostAcceptance?: HostAcceptance;
  verificationVideos?:VersionVerificationMedia[];
  settled?: boolean;
  seq?: number;
};

export const DELIVERY_VERSION_STATUS_LABELS: Record<DeliveryVersionStatus, string> = {
  preview: "阶段摘录",
  draft: "待交付",
  gaps: "待补证",
  reviewing: "复核中",
  unavailable: "复核未完成",
  partial: "阶段稿待确认",
  final: "最终稿",
  accepted: "已接受部分交付",
  unverified: "已按未复核草稿交付",
  skipped_by_setting: "已交付·未复核",
  program_validated: "程序校验 · 未调用 AI 复核",
  skipped_low_risk: "低风险 · 未进行 AI 复核",
  host_checked: "已交付 · 未进行语义复核",
  host_partial: "部分交付 · 未进行语义复核",
};

const FINAL_STATUSES = new Set<DeliveryVersionStatus>(["final", "accepted", "unverified", "skipped_by_setting", "program_validated", "skipped_low_risk", "host_checked", "host_partial"]);
const INTERACTIVE_TASK_STATUSES = new Set(["waiting", "approval"]);
const DEFAULT_DELIVERABLE_ID = "default";

export function isFinalDeliveryVersionStatus(status?: string): status is "final" | "accepted" | "unverified" | "skipped_by_setting" | "program_validated" | "skipped_low_risk" | "host_checked" | "host_partial" {
  return !!status && FINAL_STATUSES.has(status as DeliveryVersionStatus);
}

export function deliveryVersionKindLabel(number: number, status?: string): string {
  if (status === "final") return "最终稿";
  if (status === "skipped_by_setting" || status === "program_validated" || status === "skipped_low_risk" || status === "host_checked" || status === "host_partial") return "交付稿";
  return number === 1 ? "初稿" : "修订稿";
}

export function deliveryVersionStatusLabel(status?: string, settled = false): string {
  if (settled && !isFinalDeliveryVersionStatus(status)) return "已结算";
  if (status && Object.prototype.hasOwnProperty.call(DELIVERY_VERSION_STATUS_LABELS, status)) {
    return DELIVERY_VERSION_STATUS_LABELS[status as DeliveryVersionStatus];
  }
  return "历史版本";
}

export function displayDeliveryVersionStatusLabel(version?: {status?: string; hostAcceptance?: HostAcceptance}, settled = false): string {
  if (version?.hostAcceptance?.kind === "host_partial") return version.status === "host_partial" ? "部分交付 · 未进行语义复核" : version.status === "accepted" ? "已接受部分交付 · 未进行语义复核" : "部分交付待确认 · 未进行语义复核";
  if (version?.hostAcceptance?.kind === "host_gaps") return "宿主核验有缺口";
  if (version?.status === "reviewing") return "历史复核已停用 · 原稿未验收";
  return deliveryVersionStatusLabel(version?.status, settled);
}

export function deliveryVersionStatusTone(status?: string, settled = false): "ok" | "warn" | "info" | "danger" | "neutral" {
  if (settled && !isFinalDeliveryVersionStatus(status)) return "ok";
  if (status === "final") return "ok";
  if (status === "preview" || status === "reviewing") return "info";
  if (status === "gaps" || status === "host_partial") return "warn";
  if (status === "unavailable" || status === "partial" || status === "accepted" || status === "unverified" || status === "skipped_by_setting" || status === "skipped_low_risk") return "warn";
  if (status === "program_validated" || status === "host_checked") return "info";
  return "neutral";
}

export function formatDeliveryVersionHeading(number: number, status: DeliveryVersionStatus, settled = false): string {
  if (status === "final") return `第 ${number} 版 · ${DELIVERY_VERSION_STATUS_LABELS.final}`;
  const kind = deliveryVersionKindLabel(number, status);
  const state = deliveryVersionStatusLabel(status, settled);
  return `第 ${number} 版 · ${kind} · ${state}`;
}

/** Remove the leading "**第 N 版 · ...**\n\n" banner added by `versionNotice()` so compact cards never repeat it. */
export function stripVersionNoticeHeading(text?: string): string {
  const raw = String(text || "");
  return raw.replace(/^\*\*第\s*\d+\s*版\s*·\s*[^*\r\n]+\*\*(?:\r?\n){1,2}/, "").trim();
}

/** Adapt boilerplate in-progress wording once the task/deliverable has settled while preserving real interim facts. */
export function displayDeliveryVersionBody(text: string | undefined, settled = false): string {
  const body = stripVersionNoticeHeading(text);
  if (!settled || !body) return body;
  if (body === "已保存报告草稿，正在继续补证。可在产物里查看这一版。") {
    return "已保存报告草稿（任务已结算）。可在产物里查看这一版。";
  }
  return body
    .replace(/\n\n正在继续补证，有新结论会再交付。$/, "\n\n历史阶段结论（任务已结算）。")
    .replace(/\n\n这是已核实的阶段摘录，任务仍在继续。$/, "\n\n这是已核实的阶段摘录（任务已结算）。");
}

export function hasValidDeliveryVersion(version: unknown): version is DeliveryVersionRef {
  if (!version || typeof version !== "object") return false;
  const v = version as Record<string, unknown>;
  return typeof v.id === "string" && v.id.trim().length > 0 && Number.isSafeInteger(v.number) && (v.number as number) >= 1;
}

export function deliveryVersionDeliverableId(version?: { deliverableId?: string } | null): string {
  const raw = typeof version?.deliverableId === "string" ? version.deliverableId.trim() : "";
  return raw || DEFAULT_DELIVERABLE_ID;
}

/** An opaque host identity is required to claim report supersession across task frames. */
function identifiedRevisionFamily(version: DeliveryVersionRef) {
  const family = typeof version.revisionFamily === "string" ? version.revisionFamily.trim() : "";
  return family ? JSON.stringify(["host", family, deliveryVersionDeliverableId(version)]) : "";
}
export function deliveryRevisionRows<T extends DeliveryVersionRef>(versions: readonly T[]) {
  const families = new Map<string, { latest: T; delivered?: T; confirmed?: T; index: number }>();
  return versions.map((version,index)=>{
    const identity=identifiedRevisionFamily(version);
    // Legacy snapshots without a reliable frame binding remain independently available.
    const key=identity||JSON.stringify(["unbound", index]);
    const family=families.get(key)??{latest:version,index:-1};
    const prior=versions[family.index];
    const previous=prior&&version.number-prior.number===index-family.index?prior:null;
    family.latest=version; family.index=index;
    if(isFinalDeliveryVersionStatus(version.status))family.delivered=version;
    if(version.status==="final"||(version.status==="accepted"&&!version.hostAcceptance))family.confirmed=version;
    families.set(key,family);
    return {version,previous,family,identified:Boolean(identity)};
  }).reverse().map(({version,previous,family,identified})=>{
    const current=version===family.latest, delivered=version===family.delivered, confirmed=version===family.confirmed;
    return {version,previous,historical:!current&&!delivered&&!confirmed,
      label:!identified?"独立版本":current?"最新版":delivered?"最近已交付":confirmed?"最近已确认交付":`历史版本 · 已被 V${family.latest.number} 替代`};
  });
}
export function deliveryRevisionSize(version:{bodyChars?:number;chars?:number}) {
  if(version.bodyChars===0)return typeof version.chars==="number"&&Number.isSafeInteger(version.chars)&&version.chars>=0
    ? `无独立正文 · 快照 ${version.chars.toLocaleString()} 字符` : "无独立正文";
  if(typeof version.bodyChars==="number"&&Number.isSafeInteger(version.bodyChars)&&version.bodyChars>0)return `正文 ${version.bodyChars.toLocaleString()} 字符`;
  return typeof version.chars==="number"&&Number.isSafeInteger(version.chars)&&version.chars>=0?`快照 ${version.chars.toLocaleString()} 字符`:"";
}

export function deliveryVersionTaskId(message: Record<string, any> | null | undefined): string {
  if (!message || message.notice) return "";
  if (typeof message.topicTaskId === "string" && message.topicTaskId.trim()) return message.topicTaskId.trim();
  if (Array.isArray(message.tasks) && message.tasks.length > 0 && typeof message.tasks[0]?.id === "string") {
    return message.tasks[0].id.trim();
  }
  return "";
}

/**
 * Canonical chat version lineage: sender + task + host lineage, or historical notice scope.
 * - Different tasks (even in the same chain or group chat) have different `taskId`s -> never merged.
 * - Different employees in a group chat have different `senderScope` -> never merged.
 * - Different deliverables on the same task have different `deliverableId` -> never merged.
 */
export function deliveryVersionFamilyKey(message: Record<string, any> | null | undefined): string {
  if (!message || message.role !== "assistant" || message.notice) return "";
  const version = message.deliveryVersion;
  const firstHistory = Array.isArray(message.deliveryVersionHistory) ? message.deliveryVersionHistory[0] : undefined;
  const ref = hasValidDeliveryVersion(version) ? version : hasValidDeliveryVersion(firstHistory) ? firstHistory : null;
  if (!ref) return "";
  const taskId = deliveryVersionTaskId(message);
  if (!taskId) return "";
  const author = message.author;
  const sender = author?.kind && author?.id ? `${author.kind}:${author.id}` : "assistant";
  const family = identifiedRevisionFamily(ref) || JSON.stringify(["legacy-chat", deliveryVersionDeliverableId(ref), typeof message.taskNoticeId === "string" ? message.taskNoticeId : ""]);
  return JSON.stringify([sender, taskId, family]);
}

export function isFinalDeliveryVersionMessage(message: Record<string, any> | null | undefined): boolean {
  if (!message || message.role !== "assistant" || message.notice || !hasValidDeliveryVersion(message.deliveryVersion)) {
    return false;
  }
  if (isFinalDeliveryVersionStatus(message.deliveryVersion.status)) return true;
  const snapStatus = message.tasks?.[0]?.status;
  return Boolean(message.delivery && !message.progress && !INTERACTIVE_TASK_STATUSES.has(snapStatus));
}

export function isInteractiveVersionPrompt(message: Record<string, any> | null | undefined): boolean {
  if (!message || message.role !== "assistant" || message.notice || !hasValidDeliveryVersion(message.deliveryVersion)) {
    return false;
  }
  if (isFinalDeliveryVersionStatus(message.deliveryVersion.status)) return false;
  const snapStatus = message.tasks?.[0]?.status;
  return Boolean(message.delivery && INTERACTIVE_TASK_STATUSES.has(snapStatus));
}

export function isHistoryDeliveryVersionMessage(message: Record<string, any> | null | undefined): boolean {
  if (!deliveryVersionFamilyKey(message)) return false;
  if (isFinalDeliveryVersionMessage(message) || isInteractiveVersionPrompt(message)) return false;
  return true;
}

export function entriesFromMessage(message: Record<string, any>): DeliveryVersionEntry[] {
  const settled = Boolean(message.deliveryVersionSettled);
  const rawHistory = Array.isArray(message.deliveryVersionHistory) ? message.deliveryVersionHistory : [];
  const validHistory: DeliveryVersionEntry[] = [];
  for (const item of rawHistory) {
    if (!hasValidDeliveryVersion(item)) continue;
    const raw = item as Record<string, any>;
    validHistory.push({
      id: item.id,
      number: item.number,
      status: item.status,
      text: stripVersionNoticeHeading(typeof raw.text === "string" ? raw.text : ""),
      ...(typeof raw.at === "number" && Number.isFinite(raw.at) ? { at: raw.at } : {}),
      ...(typeof raw.interimVersion === "string" && raw.interimVersion ? { interimVersion: raw.interimVersion } : {}),
      ...(item.deliverableId ? { deliverableId: item.deliverableId } : {}),
      ...(item.revisionFamily ? { revisionFamily: item.revisionFamily } : {}),
      ...(Array.isArray(item.deliveryReviewReason) && { deliveryReviewReason: item.deliveryReviewReason }),
      ...(item.hostAcceptance && {hostAcceptance:item.hostAcceptance}),
      ...(item.verificationVideos?.length&&{verificationVideos:item.verificationVideos}),
      ...(raw.settled || settled ? { settled: true } : {}),
      ...(Number.isSafeInteger(raw.seq) ? { seq: raw.seq } : {}),
    });
  }
  if (validHistory.length) return sortVersionEntries(validHistory);
  if (!hasValidDeliveryVersion(message.deliveryVersion)) return [];
  const v = message.deliveryVersion;
  return [{
    id: v.id,
    number: v.number,
    status: v.status,
    text: stripVersionNoticeHeading(message.text),
    ...(typeof message.at === "number" && Number.isFinite(message.at) ? { at: message.at } : {}),
    ...(typeof message.interimVersion === "string" && message.interimVersion ? { interimVersion: message.interimVersion } : {}),
    ...(v.deliverableId ? { deliverableId: v.deliverableId } : {}),
    ...(v.revisionFamily ? { revisionFamily: v.revisionFamily } : {}),
    ...(Array.isArray(v.deliveryReviewReason) && { deliveryReviewReason: v.deliveryReviewReason }),
    ...(v.hostAcceptance && {hostAcceptance:v.hostAcceptance}),
    ...(v.verificationVideos?.length&&{verificationVideos:v.verificationVideos}),
    ...(settled ? { settled: true } : {}),
    ...(Number.isSafeInteger(message.seq) ? { seq: message.seq } : {}),
  }];
}

function sortVersionEntries(entries: DeliveryVersionEntry[]): DeliveryVersionEntry[] {
  return [...entries].sort((a, b) => (a.number - b.number) || ((a.at || 0) - (b.at || 0)) || a.id.localeCompare(b.id));
}

/** Merge incoming version entries into existing entries in place (deduplicated by version id, ordered by version number). */
export function mergeDeliveryVersionEntries(
  existing: readonly DeliveryVersionEntry[],
  incoming: readonly DeliveryVersionEntry[],
): DeliveryVersionEntry[] {
  const byId = new Map<string, DeliveryVersionEntry>();
  for (const item of existing) {
    if (hasValidDeliveryVersion(item)) byId.set(item.id, { ...item });
  }
  for (const item of incoming) {
    if (!hasValidDeliveryVersion(item)) continue;
    const prev = byId.get(item.id);
    if (prev) {
      byId.set(item.id, {
        ...prev,
        ...item,
        text: item.text || prev.text,
        at: item.at ?? prev.at,
        interimVersion: item.status === "reviewing" ? undefined : item.interimVersion ?? prev.interimVersion,
        deliverableId: item.deliverableId ?? prev.deliverableId,
        revisionFamily: item.revisionFamily ?? prev.revisionFamily,
        deliveryReviewReason: item.deliveryReviewReason ?? prev.deliveryReviewReason,
        hostAcceptance:item.hostAcceptance??(item.status===prev.status?prev.hostAcceptance:undefined),
        verificationVideos:item.verificationVideos??prev.verificationVideos,
        settled: Boolean(prev.settled || item.settled),
        seq: item.seq ?? prev.seq,
      });
    } else {
      byId.set(item.id, { ...item });
    }
  }
  return sortVersionEntries([...byId.values()]);
}

export function syncEntriesWithTaskVersions(
  entries: readonly DeliveryVersionEntry[],
  taskVersions?: readonly { id: string; status: DeliveryVersionStatus; number?: number; at?: number; deliveryReviewReason?: string[]; verificationVideos?:VersionVerificationMedia[]; hostAcceptance?:HostAcceptance }[],
  settled = false,
): DeliveryVersionEntry[] {
  const liveById = new Map((taskVersions || []).map((v) => [v.id, v]));
  return entries.map((entry) => {
    const live = liveById.get(entry.id);
    // A stale task-list refresh must not turn a delivered immutable version back into a draft.
    const stale = isFinalDeliveryVersionStatus(entry.status) && live?.status && !isFinalDeliveryVersionStatus(live.status);
    const nextStatus = stale ? entry.status : live?.status ?? entry.status;
    const nextSettled = Boolean(settled || entry.settled);
    const reason = stale ? entry.deliveryReviewReason : live?.deliveryReviewReason ?? entry.deliveryReviewReason;
    const verificationVideos=stale?entry.verificationVideos:live?.verificationVideos??entry.verificationVideos;
    const hostAcceptance=stale?entry.hostAcceptance:live?.hostAcceptance??(nextStatus===entry.status?entry.hostAcceptance:undefined);
    if (nextStatus === entry.status && Boolean(entry.settled) === nextSettled && reason === entry.deliveryReviewReason && verificationVideos===entry.verificationVideos && hostAcceptance===entry.hostAcceptance) return entry;
    return {
      ...entry,
      status: nextStatus,
      ...(reason && { deliveryReviewReason: reason }),
      ...(verificationVideos?.length&&{verificationVideos}),
      hostAcceptance,
      ...(nextSettled ? { settled: true } : {}),
    };
  });
}

function lookupTask(taskById: Map<string, any> | Record<string, any> | undefined, taskId: string): any {
  if (!taskById || !taskId) return undefined;
  return typeof (taskById as Map<string, any>).get === "function"
    ? (taskById as Map<string, any>).get(taskId)
    : (taskById as Record<string, any>)[taskId];
}

export type FoldDeliveryVersionOptions = {
  taskById?: Map<string, any> | Record<string, any>;
  taskStatus?: Record<string, string>;
  reviewing?: { topic?: string; group?: boolean; botId?: string; session?: string; userId?: string };
};

// Use only task metadata already projected for this viewer. A transient row
// follows the normal version link without persisting a duplicate chat receipt.
function reviewingRows(options: FoldDeliveryVersionOptions) {
  const { taskById, reviewing } = options;
  const rows: Record<string, any>[] = [];
  if (!reviewing || !taskById) return rows;
  for (const t of taskById instanceof Map ? taskById.values() : Object.values(taskById)) {
    if (!t?.id || (t.status !== "running" && !isPendingDeliveryReview(t)) || t.supplementPending || t.silent ||
        reviewing.topic && reviewing.topic !== t.id) continue;
    const version: (DeliveryVersionRef & { at?: number }) | undefined = t.deliveryVersions?.at(-1);
    if (version?.status !== "reviewing" || !hasValidDeliveryVersion(version)) continue;
    if (reviewing.group) {
      if (!t.employeeId || reviewing.botId && reviewing.botId !== t.employeeId) continue;
    } else {
      if (t.group || t.chatSource?.session && t.chatSource.session !== reviewing.session) continue;
      if (t.creatorId ? t.creatorId !== reviewing.userId : t.isOwner === false) continue;
    }
    rows.push({
      liveKey: "review-" + version.id, role: "assistant", progress: true, at: version.at,
      text: "历史报告草稿已保留，独立复核已停用。可查看本版原稿。",
      ...(isPendingDeliveryReview(t) && { deliveryReviewStatus:"pending_review", deliveryReviewReason:t.deliveryReviewReason }),
      topicTaskId: t.id, tasks: [{ id: t.id, title: t.title || t.text, status: t.status }],
      deliveryVersion: version,
      ...(reviewing.group && { author: { kind: "employee", id: t.employeeId, name: t.employeeName } }),
    });
  }
  return rows;
}

/**
 * Fold historical (non-final) delivery version messages of the same deliverable family into a single
 * switchable chat row, while keeping final deliveries standalone (and deduplicated in place per family).
 * Works seamlessly for both server-merged rows (`deliveryVersionHistory`) and legacy multi-row history.
 */
export function foldDeliveryVersionMessages<T extends Record<string, any>>(
  messages: readonly T[],
  options: FoldDeliveryVersionOptions = {},
): T[] {
  if (!Array.isArray(messages)) return [];
  const finalIds = new Set(messages.filter(m => isFinalDeliveryVersionMessage(m)).map(m => JSON.stringify([deliveryVersionTaskId(m), m.deliveryVersion?.id])));
  const live = reviewingRows(options).filter(m => !finalIds.has(JSON.stringify([deliveryVersionTaskId(m),m.deliveryVersion?.id]))).map(row=>{
    if(row.deliveryVersion?.revisionFamily)return row;
    const matches=messages.filter(m=>deliveryVersionTaskId(m)===deliveryVersionTaskId(row)&&
      (m.deliveryVersion?.id===row.deliveryVersion?.id||m.deliveryVersionHistory?.some((v:any)=>v.id===row.deliveryVersion?.id))&&m.taskNoticeId);
    return matches.length===1?{...row,taskNoticeId:matches[0].taskNoticeId}:row;
  });
  const { taskById, taskStatus } = options;

  const out: any[] = [];
  const historyBuckets = new Map<string, { index: number; entries: DeliveryVersionEntry[]; seqs: number[]; latestMsg: any; settled: boolean }>();
  const finalBuckets = new Map<string, number>();
  const settledFamilies = new Set<string>();

  for (const message of live.length ? [...messages, ...live] : messages) {
    if (isHistoryDeliveryVersionMessage(message)) {
      const familyKey = deliveryVersionFamilyKey(message);
      const incomingEntries = entriesFromMessage(message);
      const seq = Number.isSafeInteger(message.seq) ? message.seq : undefined;
      const existing = historyBuckets.get(familyKey);
      if (!existing) {
        const index = out.length;
        const bucket = {
          index,
          entries: incomingEntries,
          seqs: seq !== undefined ? [seq] : [],
          latestMsg: message,
          settled: Boolean(message.deliveryVersionSettled),
        };
        historyBuckets.set(familyKey, bucket);
        out.push(message);
      } else {
        existing.entries = mergeDeliveryVersionEntries(existing.entries, incomingEntries);
        if (seq !== undefined && !existing.seqs.includes(seq)) existing.seqs.push(seq);
        existing.latestMsg = message;
        if (message.deliveryVersionSettled) existing.settled = true;
      }
      continue;
    }

    if (isFinalDeliveryVersionMessage(message)) {
      const familyKey = deliveryVersionFamilyKey(message);
      if (familyKey) {
        settledFamilies.add(familyKey);
        const existingIndex = finalBuckets.get(familyKey);
        if (existingIndex !== undefined) {
          const prev = out[existingIndex];
          const prevSeqs: number[] = Array.isArray(prev.foldedSeqs)
            ? [...prev.foldedSeqs]
            : Number.isSafeInteger(prev.seq) ? [prev.seq] : [];
          if (Number.isSafeInteger(message.seq) && !prevSeqs.includes(message.seq)) prevSeqs.push(message.seq);
          out[existingIndex] = {
            ...message,
            ...(prevSeqs.length > 1 ? { foldedSeqs: prevSeqs } : {}),
          };
          continue;
        }
        finalBuckets.set(familyKey, out.length);
      }
      out.push(message);
      continue;
    }

    if (isInteractiveVersionPrompt(message)) {
      const taskId = deliveryVersionTaskId(message);
      const task = lookupTask(taskById, taskId);
      const liveVersion = task?.deliveryVersions?.find((v: any) => v.id === message.deliveryVersion?.id);
      if (liveVersion && liveVersion.status && liveVersion.status !== message.deliveryVersion.status) {
        out.push({
          ...message,
          deliveryVersion: { ...message.deliveryVersion, status: liveVersion.status },
        });
        continue;
      }
    }

    out.push(message);
  }

  for (const [familyKey, bucket] of historyBuckets) {
    const anchor = out[bucket.index];
    const taskId = deliveryVersionTaskId(anchor);
    const liveTask = lookupTask(taskById, taskId);
    const liveTaskStatus = taskStatus?.[taskId] ?? liveTask?.status;
    const isSettled = Boolean(bucket.settled || settledFamilies.has(familyKey) || liveTaskStatus === "done");
    const synced = syncEntriesWithTaskVersions(bucket.entries, liveTask?.deliveryVersions, isSettled);
    const latest = synced[synced.length - 1];
    if (!latest) continue;

    const latestVersionRef: DeliveryVersionRef = {
      id: latest.id,
      number: latest.number,
      status: latest.status,
      ...(latest.deliverableId ? { deliverableId: latest.deliverableId } : {}),
      ...(latest.revisionFamily ? { revisionFamily: latest.revisionFamily } : {}),
      ...(Array.isArray(latest.deliveryReviewReason) && { deliveryReviewReason: latest.deliveryReviewReason }),
      ...(latest.hostAcceptance && {hostAcceptance:latest.hostAcceptance}),
      ...(latest.verificationVideos?.length&&{verificationVideos:latest.verificationVideos}),
    };
    const mergedTasks = bucket.latestMsg.tasks || anchor.tasks;
    const latestInterim = latest.interimVersion ?? bucket.latestMsg.interimVersion;
    const needsCopy =
      bucket.seqs.length > 1 ||
      synced !== bucket.entries ||
      !Array.isArray(anchor.deliveryVersionHistory) ||
      anchor.deliveryVersionHistory.length !== synced.length ||
      Boolean(anchor.deliveryVersionSettled) !== isSettled ||
      anchor.deliveryVersion?.id !== latestVersionRef.id ||
      anchor.deliveryVersion?.status !== latestVersionRef.status ||
      anchor.deliveryVersion?.revisionFamily !== latestVersionRef.revisionFamily ||
      JSON.stringify(anchor.deliveryVersion?.hostAcceptance)!==JSON.stringify(latestVersionRef.hostAcceptance) ||
      JSON.stringify(anchor.deliveryVersion?.verificationVideos)!==JSON.stringify(latestVersionRef.verificationVideos) ||
      anchor.interimVersion !== latestInterim;

    if (needsCopy) {
      out[bucket.index] = {
        ...anchor,
        deliveryVersion: latestVersionRef,
        deliveryVersionHistory: synced,
        ...(isSettled ? { deliveryVersionSettled: true } : {}),
        interimVersion: latestInterim,
        ...(mergedTasks ? { tasks: mergedTasks } : {}),
        ...(bucket.seqs.length > 1 ? { foldedSeqs: bucket.seqs } : {}),
      };
    }
  }

  return out;
}
