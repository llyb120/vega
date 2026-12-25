import type { Task } from "./employee";
import type { Store } from "./store";
import type { FileRef } from "./attachments";
import type { PreviewRef } from "./previews";
import { chainAncestors } from "../../shared/task-chain";
import { stepRevisionDisplay } from "./step-revision-display";
import { stepOutputTitle } from "../../shared/step-output.js";

type Publication = { step?: number; label?: string; explicitLabel?: boolean; text?: string; files?: FileRef[]; preview?: PreviewRef; at?: number };
const privateStage = (t: Task) => t.continuousDelivery === true && !t.group && !t.schedule && !t.scheduleTemplateId && !t.spawnedFromScheduleTemplateId;
const title = (t: Task) => String(t.title || t.text || "").trim().replace(/\s+/g, " ").slice(0, 120);

// Keep file identities local to a publication. A file reused by two stages must
// appear with both sources. Never send workspace paths, receipts or input files.
function assets(files: FileRef[] = [], preview?: PreviewRef) {
  const seen = new Set<string>();
  return {
    files: files.flatMap(({ name, mime, size, blobId, url, verificationMedia }) => {
      const key = blobId || url;
      if (!key || seen.has(key)) return [];
      seen.add(key);
      return [{ name, mime, size, blobId, url, ...(verificationMedia&&{verificationMedia}) }];
    }),
    ...(preview?.url && { preview: { url: preview.url, title: preview.title,
      fileCount: preview.fileCount, totalBytes: preview.totalBytes } }),
  };
}

function stage(t: Task, viewerId?:string) {
  const delivered = t.status === "done" || (t.status === "sealed" && t.sealedFrom === "done");
  const outputs: Publication[] = t.stepOutputs || [];
  const steps = outputs.flatMap((output, index) => {
    const body = Boolean(output.text?.trim());
    const refs = assets(output.files, output.preview);
    if (!body && !refs.files.length && !refs.preview) return [];
    const displayTitle = stepOutputTitle(output, "");
    return [{
      index,
      step: output.step,
      label: output.label,
      ...(output.explicitLabel===true&&{explicitLabel:true}),
      ...stepRevisionDisplay(t,output),
      ...(displayTitle && displayTitle !== output.label ? { title: displayTitle } : {}),
      ...(typeof output.at === "number" && output.at > 0 ? { at: output.at } : {}),
      body,
      ...(body && {bodyChars:[...(output.text||"")].length}),
      ...refs,
    }];
  });
  return {
    id: t.id, number: t.chainSeq, title: title(t), status: t.status,
    partial: delivered && (t.deliveryQuality === "partial" || !!t.caveats?.length),
    report: delivered && !!(t.result || t.summary || t.deliverable || t.completion),
    ...assets(delivered ? t.deliverableFiles : [], delivered ? t.preview : undefined),
    ...(t.deliveryVersions?.length && { deliveryVersions: t.deliveryVersions.filter(v=>!v.ownerOnly||v.ownerOnly===viewerId) }),
    steps,
  };
}

// Resolve from storage, not the currently loaded page of the sidebar. From an
// earlier stage follow unique continuations only. At a fork the user chooses.
export async function conversationArtifacts(store: Store, employee: string, taskId: string, viewerId?:string) {
  const found = await store.employeeTask(taskId);
  if (found?.employee !== employee || !privateStage(found.task)) return;
  const anchor: Task = found.task;
  const tasks: Task[] = anchor.chainId
    ? (await store.employeeTasksByChain(employee, anchor.chainId)).filter(t =>
        t.chainId === anchor.chainId && privateStage(t) && t.owner?.token === anchor.owner?.token)
    : [anchor];
  const current = tasks.find(t => t.id === taskId);
  if (!current) return;
  const display = tasks.map(t => t.businessParentId ? {...t, parentId:t.businessParentId} : t);
  const path = [...chainAncestors(display, taskId), current];
  const visited = new Set(path.map(t => t.id));
  const children = new Map<string, Task[]>();
  for (const t of tasks) {
    const parent = t.businessParentId || t.parentId;
    if (!parent) continue;
    const list = children.get(parent) || [];
    list.push(t);
    children.set(parent, list);
  }
  for (;;) {
    const next = (children.get(path.at(-1)!.id) || []).filter(t => !visited.has(t.id));
    if (next.length !== 1 || (!next[0].businessParentId && next[0].edgeKind !== "follow_up")) {
      return {
        stages: path.map(t=>stage(t,viewerId)),
        choices: next.map(t => ({ id: t.id, title: title(t), number: t.chainSeq })),
        incomplete: !!(path[0].businessParentId || path[0].parentId),
      };
    }
    visited.add(next[0].id);
    path.push(next[0]);
  }
}
