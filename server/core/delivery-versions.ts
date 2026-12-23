import type { Task } from "./employee";
import type { Message, Store } from "./store";
import type { CollectedPreview } from "./previews";
import { createHash } from "node:crypto";
import { safeFileName } from "./attachments";
import { partialDigest, partialFileDigest } from "./partial-delivery";
import { retiredContext, deliveryOwnerBinding, RETIRED_TASK_HISTORY } from "./retired-task-history";
import { id, zipAsync } from "./util";
import { isUtf8 } from "node:buffer";
import { sanitizeUserFacingPhaseAuditText } from "../../shared/phase-audit-display";
import {
  DELIVERY_VERSION_STATUS_LABELS,
  isFinalDeliveryVersionStatus,
  displayDeliveryVersionBody,
  entriesFromMessage,
  formatDeliveryVersionHeading,
  mergeDeliveryVersionEntries,
  stripVersionNoticeHeading,
  syncEntriesWithTaskVersions,
  type DeliveryVersionEntry,
  type DeliveryVersionRef,
  type DeliveryVersionStatus,
} from "../../shared/delivery-version-history";

export type DeliveryVersion = {
  id: string;
  number: number;
  at: number;
  chars: number;
  status: DeliveryVersionStatus;
  deliverableId?: string;
};
type VersionFile = { name: string; size: number; digest: string; blob: string };
type Snapshot = {
  files?: VersionFile[];
  employee: string;
  task: string;
  owner: string;
  group?: string;
  session: string;
  generation?: string;
  // Only unapproved drafts can share a body identity. A subsequently approved
  // delivery must retain the exact final answer and limits.
  draftKey?: string;
  missing?: string[];
  text: string;
};
const KIND = "delivery-version";

// Keep unapproved attachments out of both public file URLs and chat blob grants.
// Stage bytes outside the task transaction. Reuse only the preceding snapshot's
// own blobs, and release new ones if validation fails or the write rolls back.
export class VersionFiles {
  files: VersionFile[] = [];
  private pending: string[] = [];
  private descriptions: string[] = [];
  async stage(store: Store, employee: string, task: Task, files?: { name: string; data: Buffer }[], preview?: CollectedPreview) {
    if ((!files?.length && !preview) || task.silent || task.novaVerify || task.schedule?.repeat) return;
    const last = task.deliveryVersions?.at(-1);
    const prior = last && await store.object<Snapshot>(KIND, last.id);
    const reusable = prior && matches(prior, employee, task) ? prior.files : undefined;
    let textBudget = 128000;
    const add = async (name: string, digest: string, bytes: () => Promise<Buffer>, text?: string) => {
      const existing = reusable?.find(f => f.digest === digest && f.name === name);
      let file = existing;
      if (!file) {
        const data = await bytes();
        const blob = await store.blob("application/octet-stream", data);
        this.pending.push(blob);
        file = { name, size: data.length, blob, digest };
      }
      this.files.push(file);
      this.descriptions.push(name + " · " + file.size + " B · " + digest.slice(0, 12) + (text ? "\n" + text : ""));
    };
    for (const { name, data } of files || []) {
      const plain = /\.(?:md|markdown|txt|rst|csv|tsv)$/i.test(name) && data.length <= textBudget && !data.includes(0) && isUtf8(data);
      if (plain) textBudget -= data.length;
      await add(safeFileName(name), partialFileDigest(data), async () => data, plain ? data.toString() : undefined);
    }
    if (preview) {
      const digest = partialDigest([preview.entry, preview.files.map(f => [f.relPath, partialFileDigest(f.data)])]);
      await add(safeFileName(preview.title || "preview") + ".zip", digest,
        () => zipAsync(Object.fromEntries(preview.files.map(f => [f.relPath, f.data])), { level: 0 }));
    }
  }
  describe() { return this.descriptions.join("\n\n"); }
  committed() { this.pending = []; }
  async cleanup(store: Store) {
    for (const key of this.pending) await store.dropOrphanBlob(key).catch(() => {});
  }
}

// Never snapshot the transcript, reviewer prompts or approval capabilities.
export function versionText(summary: string, body: string, caveats?: string[], attachments?: VersionFiles) {
  const lead = summary.trim(), report = body.trim();
  const parts = [lead && !report.startsWith(lead + "\n") && report !== lead ? lead : "", report];
  const limits = caveats?.filter(line => !parts.some(part => part.includes(line)));
  if (limits?.length) parts.push("注意事项\n" + limits.map(line => "- " + line).join("\n"));
  if (attachments?.files.length) parts.push("附件\n" + attachments.describe());
  return sanitizeUserFacingPhaseAuditText(parts.filter(Boolean).join("\n\n"));
}

function matches(row: Snapshot, employee: string, task: Task) {
  return row.employee === employee && row.task === task.id && row.group === task.group?.groupId &&
    row.owner === deliveryOwnerBinding(task.owner?.token);
}

// Called under the task writer lock, after validation against the current scope.
// Only the immediately preceding version is eligible for reuse (A → B → A).
export async function saveDeliveryVersion(store: Store, employee: string, task: Task, text: string, status: DeliveryVersion["status"], attachments?: VersionFiles, draftBody?: string, missing?: string[]) {
  const session = task.workSession;
  if (!session || !text || task.silent || task.novaVerify || task.schedule?.repeat || task.supplementPending) return;
  const cut = await retiredContext(store, session);
  if (cut?.whole) return;
  const last = task.deliveryVersions?.at(-1);
  const draftKey = (status === "gaps" || status === "reviewing" || status === "unavailable") && draftBody?.trim()
    ? partialDigest([task.revision || 0, task.cycleBoundarySeq || 0, draftBody.trim().replace(/\r\n/g, "\n")]) : undefined;
  const sameReport = draftKey && (last?.status === "gaps" || last?.status === "reviewing" || last?.status === "unavailable");
  if (last && (status !== "reviewing" || !isFinalDeliveryVersionStatus(last.status)) &&
      (last.chars === text.length || sameReport)) {
    const prior = await store.object<Snapshot>(KIND, last.id);
    if (prior && matches(prior, employee, task) && prior.session === session && prior.generation === cut?.generation &&
        (prior.text === text || (sameReport && draftKey === prior.draftKey)) &&
        (prior.files?.length || 0) === (attachments?.files.length || 0) &&
        !prior.files?.some((file, i) => file.name !== attachments?.files[i].name || file.digest !== attachments?.files[i].digest)) {
      // Leave the published text immutable: retries may paraphrase the summary
      // or add evidence notes without changing the report the user received.
      if (missing?.length || prior.missing) {
        const { missing: _previous, ...snapshot } = prior;
        await store.save(KIND, last.id, { ...snapshot, ...(missing?.length && { missing }) });
      }
      last.status = status;
      return { version: last, created: false };
    }
  }
  if (last?.status === "reviewing") last.status = "unavailable";
  const version: DeliveryVersion = { id: id("dv-"), number: (last?.number || 0) + 1, at: Date.now(), chars: text.length, status };
  await store.save(KIND, version.id, {
    employee, task: task.id, owner: deliveryOwnerBinding(task.owner?.token), group: task.group?.groupId,
    session, generation: cut?.generation, ...(draftKey && { draftKey }), ...(missing?.length && { missing }), text, ...(attachments?.files.length && { files: attachments.files }),
  } satisfies Snapshot);
  if (attachments?.files.length) store.afterCommit(() => attachments.committed());
  (task.deliveryVersions ??= []).push(version);
  return { version, created: true };
}

export async function readDeliveryVersion(store: Store, employee: string, task: Task, versionId: string, fileIndex?: string) {
  if (!task.deliveryVersions?.some(v => v.id === versionId) || task.novaVerify) return;
  const row = await store.object<Snapshot>(KIND, versionId);
  if (!row || !matches(row, employee, task) || await store.object(RETIRED_TASK_HISTORY, task.id)) return;
  const cut = await retiredContext(store, row.session);
  if (cut?.whole || cut?.generation !== row.generation) return;
  if (fileIndex !== undefined) {
    const file = /^(0|[1-9]\d*)$/.test(fileIndex) && row.files?.[Number(fileIndex)];
    if (!file) return;
    const source = await store.blobSource(file.blob);
    return source ? { download: { name: file.name, source } } : undefined;
  }
  const ownerId = await store.archiveOwnerId(["employees", employee]);
  const text = await store.files.resolveTaskScreenshots({ employeeId: employee, taskId: task.id, ownerId }, row.text);
  return { id: versionId, text, ...(row.missing?.length && { missing: row.missing }), ...(row.files && { files: row.files.map(({ name, size }) => ({ name, size })) }) };
}

export async function removeDeliveryVersions(store: Store, task: Task) {
  const keys = new Set<string>();
  for (const item of task.deliveryVersions || []) {
    const row = await store.object<Snapshot>(KIND, item.id);
    if (!row || row.task !== task.id) continue;
    for (const file of row.files || []) keys.add(file.blob);
    await store.remove(KIND, item.id);
  }
  for (const key of keys) await store.dropOrphanBlob(key);
}

export function deliveryHistoryNoticeId(employeeId: string, task: Partial<Task>, deliverableId = "default") {
  return createHash("sha256").update(JSON.stringify([
    employeeId,
    task.id,
    task.runSeq,
    task.cycleBoundaryAt,
    task.cycleBoundarySeq,
    deliverableId.trim() || "default",
    "delivery-version-history",
  ])).digest("hex");
}

export function deliveryFinalNoticeId(employeeId: string, task: Partial<Task>, deliverableId = "default") {
  return createHash("sha256").update(JSON.stringify([
    employeeId,
    task.id,
    task.runSeq,
    task.cycleBoundaryAt,
    task.cycleBoundarySeq,
    deliverableId.trim() || "default",
    "delivery-version-final",
  ])).digest("hex");
}

export function versionNotice(text: string, version?: DeliveryVersionRef | DeliveryVersion, opts?: { settled?: boolean }) {
  if (!version) return { text };
  const { id, number, status, deliverableId } = version;
  const ref: DeliveryVersionRef = { id, number, status, ...(deliverableId ? { deliverableId } : {}) };
  // Keep an ordinary, first-pass delivery answer-first. Its version button still links to V1.
  if (status === "final" && number === 1) return { text, deliveryVersion: ref };
  const heading = opts?.settled
    ? formatDeliveryVersionHeading(number, status, true)
    : "第 " + number + " 版 · " + (status === "final" ? DELIVERY_VERSION_STATUS_LABELS.final : (number === 1 ? "初稿" : "修订稿") + " · " + DELIVERY_VERSION_STATUS_LABELS[status]);
  return { text: "**" + heading + "**\n\n" + text, deliveryVersion: ref };
}

export function buildHistoryVersionMessage(
  existing: Message | undefined,
  task: Pick<Task, "id" | "title" | "text" | "status" | "deliveryVersions">,
  entry: DeliveryVersionEntry,
  noticeId: string,
  opts?: { interimVersion?: string },
): Message {
  const incoming: DeliveryVersionEntry = {
    ...entry,
    text: stripVersionNoticeHeading(entry.text),
    ...(opts?.interimVersion ? { interimVersion: opts.interimVersion } : {}),
  };
  const merged = mergeDeliveryVersionEntries(existing ? entriesFromMessage(existing) : [], [incoming]);
  const synced = syncEntriesWithTaskVersions(merged, task.deliveryVersions, false);
  const latest = synced[synced.length - 1] ?? incoming;
  const latestRef: DeliveryVersionRef = {
    id: latest.id,
    number: latest.number,
    status: latest.status,
    ...(latest.deliverableId ? { deliverableId: latest.deliverableId } : {}),
  };
  const notice = versionNotice(latest.text, latestRef);
  const next: Message = {
    ...(existing ? { ...existing } : { role: "assistant" }),
    role: "assistant",
    ...notice,
    deliveryVersionHistory: synced,
    deliveryVersionSettled: false,
    progress: true,
    taskNoticeId: noticeId,
    topicTaskId: task.id,
    tasks: [{ id: task.id, title: task.title || task.text.slice(0, 80), status: task.status }],
  };
  const activeInterim = latest.interimVersion ?? opts?.interimVersion;
  if (activeInterim) next.interimVersion = activeInterim;
  else delete next.interimVersion;
  return next;
}

export function buildSettledHistoryMessage(
  existing: Message,
  task: Pick<Task, "id" | "title" | "text" | "status" | "deliveryVersions">,
  noticeId: string,
): Message | null {
  const entries = entriesFromMessage(existing);
  if (!entries.length) return null;
  const synced = syncEntriesWithTaskVersions(entries, task.deliveryVersions, true);
  const latest = synced[synced.length - 1]!;
  const latestRef: DeliveryVersionRef = {
    id: latest.id,
    number: latest.number,
    status: latest.status,
    ...(latest.deliverableId ? { deliverableId: latest.deliverableId } : {}),
  };
  const changed =
    !existing.deliveryVersionSettled ||
    existing.deliveryVersion?.id !== latestRef.id ||
    existing.deliveryVersion?.status !== latestRef.status ||
    existing.tasks?.[0]?.status !== task.status ||
    synced.length !== (existing.deliveryVersionHistory?.length || 0) ||
    synced.some((item, i) => {
      const prev = existing.deliveryVersionHistory?.[i];
      return !prev || prev.id !== item.id || prev.status !== item.status || Boolean(prev.settled) !== Boolean(item.settled);
    });
  if (!changed) return null;
  const settledBody = displayDeliveryVersionBody(latest.text, true);
  const notice = versionNotice(settledBody, latestRef, { settled: true });
  return {
    ...existing,
    ...notice,
    deliveryVersionHistory: synced,
    deliveryVersionSettled: true,
    taskNoticeId: noticeId,
    topicTaskId: task.id,
    tasks: [{ id: task.id, title: task.title || task.text.slice(0, 80), status: task.status }],
  };
}
