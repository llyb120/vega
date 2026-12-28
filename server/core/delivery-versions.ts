import { captureLaunchPublication,projectPublishedLaunch,publishedReadDocument,type FrozenLaunchPublication } from "./published-launch-projection";
import type { HostAcceptance } from "../../shared/host-delivery-proof";
import { validHostProofSummary, readHostProofSlice, projectHostCausalIndex, projectHostCoverageIssues, projectHostRequirementSources, projectHostReportStatements, projectHostReportCitations, projectHostReportCitationGaps, type HostProofSummaryV1 } from "./host-proof";
import type { Redactor } from "./util";
import { revisionKey } from "./artifact-revision";
import { EMPTY_DELIVERY_RECEIPT, reportReceiptExcerpt } from "../../shared/task-delivery.js";
import { verifiedVideoBuffer, type PublicationFile } from "./verification-media";
import { verificationVideoAnchors, type VerificationMedia, type VersionVerificationMedia } from "../../shared/verification-media";
import { unzipSync } from "fflate";
import type { PhaseReceiptAlias } from "./phase-receipt-aliases";
import { getShare, taskCreator } from "./bot-sharing";
import type { Task } from "./employee";
import type { Message, Store } from "./store";
import type { CollectedPreview } from "./previews";
import { createHash } from "node:crypto";
import { safeFileName } from "./attachments";
import { partialDigest, partialFileDigest } from "./partial-delivery";
import { retiredContext, deliveryOwnerBinding, RETIRED_TASK_HISTORY, RETIRED_SESSION_CONTEXT } from "./retired-task-history";
import { fitsTask, memberKey, scopeKey, type MatterRecord, type MatterMember } from "./matters";
import { id, zipAsync } from "./util";
import { isUtf8 } from "node:buffer";
import { sanitizeUserFacingPhaseAuditText } from "../../shared/phase-audit-display";
import {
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
  bodyChars?: number;
  revisionFamily?: string;
  verificationVideos?:VersionVerificationMedia[];
  /** Keeps a skipped submission separate from an identical previously reviewed/failed one. */
  reviewSkipped?: true;
  deliveryReviewReason?: string[];
  /** Private provisional draft: not accessible to members added after the capture. */
  ownerOnly?: string;
  status: DeliveryVersionStatus;
  deliverableId?: string;
  phaseReceiptAliases?: PhaseReceiptAlias[];
  hostAcceptance?: HostAcceptance;
};
type VersionFile = { name: string; size: number; digest: string; blob: string; bytesDigest?:string; verificationMedia?:VerificationMedia };
type Snapshot = {
  reportBodySource?: import("./completion-report-source").CompletionReportSource;
  /** Structured author-supplied limits for this exact same-call report. */
  reportCaveats?: string[];
  launchPublication?: FrozenLaunchPublication;
  files?: VersionFile[];
  employee: string;
  task: string;
  owner: string;
  group?: string;
  session: string;
  generation?: string;
  frame?: string;
  /** Read-only historical navigation witness; not a release or source proof.
   * Captured once, under the actual writer lock, never reconstructed on GET. */
  savedMatter?: string;
  savedMember?: string;
  body?: string;
  requestKey?: string;
  preview?: { index:number; title:string;entry:string; members:{path:string;digest:string;size:number}[] };
  // Only unapproved drafts can share a body identity. A subsequently approved
  // delivery must retain the exact final answer and limits.
  draftKey?: string;
  missing?: string[];
  retryProposal?: ReviewRetryProposal;
  hostProof?: HostProofSummaryV1;
  phaseReceiptAliases?: PhaseReceiptAlias[];
  text: string;
};
const KIND = "delivery-version";

export type ReviewRetryProposal = {
  fence: string;
  evidence: string;
  summary?: string;
  refs: number[];
  bodyDigest: string;
  caveats?: string[];
  outlineReview?: Record<string, unknown>[];
  // Previously checked attachment provenance, used as evidence identity only.
  // Never open these paths during a retry.
  fileReviewPaths?: (string | null)[];
  revisionBody?: string;
};
export const REVIEW_RETRY_KIND = "delivery-review-retry";
export type ReviewRetryPointer = {
  employee: string; owner: string; actor: string; task: string; session: string;
  version: string; revision: number; cycle: number; fence: string; refs: number[];
  claim?: string;
  echo: { after: number; answer: string };
};

/** Revision identity is scoped to the task frame, not to ordinary user supplements. */
export function reportFrame(employee:string,task:Task, generation?:string) {
  return revisionKey([employee,task.id,deliveryOwnerBinding(task.owner?.token),task.group?.groupId,task.workSession,generation,task.runSeq,task.cycleBoundaryAt,task.cycleBoundarySeq]);
}
export async function loadRevisionBase(store:Store,employee:string,task:Task,expected?:string) {
  if(!task.workSession||task.novaVerify||await store.object(RETIRED_TASK_HISTORY,task.id))return;
  const cut=await retiredContext(store,task.workSession);if(cut?.whole)return;
  const family=reportFrame(employee,task,cut?.generation);
  const version=task.deliveryVersions?.findLast(v=>v.revisionFamily===family&&v.bodyChars!==undefined);
  if(!version)return;
  if(version.ownerOnly){
    // The newest private provisional/failed report is not an inherited
    // revision base after the owner, dialog scope or sharing changes.
    const owner=await store.archiveOwnerId(["employees",employee]);
    const session=await store.session(task.workSession).catch(()=>undefined);
    if(!owner||owner!==version.ownerOnly||session?.ownerId!==owner||task.group||task.owner?.token||await getShare(store,{id:employee,ownerId:owner}))return;
  }
  if(expected!==undefined&&version.id!==expected)throw Error("修订基线已变化，请重新读取最新报告");
  const row=await store.object<Snapshot>(KIND,version.id);
  if(!row||!matches(row,employee,task)||row.session!==task.workSession||row.generation!==cut?.generation||row.frame!==family||typeof row.body!=="string")return;
  return {id:version.id,family,row,body:row.body,fileNames:(row.files||[]).filter((_,i)=>i!==row.preview?.index).map(f=>f.name),hasPreview:!!row.preview,requestKey:row.requestKey};
}
export async function restoreRevisionMaterial(store:Store,base:NonNullable<Awaited<ReturnType<typeof loadRevisionBase>>>,keepFiles:string[],keepPreview:boolean) {
  const files:PublicationFile[]=[];let preview:CollectedPreview|undefined;
  for(const [i,f] of (base.row.files||[]).entries()){
    const p=i===base.row.preview?.index?base.row.preview:undefined;
    if(p?!keepPreview:!keepFiles.includes(f.name))continue;
    const source=await store.blobData(f.blob);
    if(!source||source.data.byteLength!==f.size)throw Error("原稿归档附件或预览不可用，请重新提供");
    const data=Buffer.from(source.data);
    if(!p){
      if(partialFileDigest(data)!==f.digest)throw Error("原稿附件已变动，请重新提交");
      files.push({name:f.name,data,...(f.verificationMedia&&{verificationMedia:f.verificationMedia})});continue;
    }
    if(!f.bytesDigest||partialFileDigest(data)!==f.bytesDigest)throw Error("原稿静态预览归档校验失败");
    const archive=unzipSync(data),members=p.members;
    if(Object.keys(archive).length!==members.length||!members.some(m=>m.path===p.entry))throw Error("原稿静态预览文件不完整");
    const contents=members.map(m=>{const data=Buffer.from(archive[m.path]||[]);if(data.length!==m.size||partialFileDigest(data)!==m.digest)throw Error("原稿静态预览资源已变动");return {relPath:m.path,data};});
    if(partialDigest([p.entry,contents.map(f=>[f.relPath,partialFileDigest(f.data)])])!==f.digest)throw Error("原稿静态预览归档校验失败");
    preview={title:p.title,entry:p.entry,files:contents,totalBytes:contents.reduce((n,f)=>n+f.data.length,0)};
  }
  if(files.length!==keepFiles.length||keepPreview&&!preview)throw Error("原稿归档不完整，请重新提供");
  return {files,preview};
}

async function retryVersion(store: Store, employee: string, task: Task, versionId: string) {
  const version=task.deliveryVersions?.find(v=>v.id===versionId);
  if (version?.status !== "unavailable" ||
      task.novaVerify || await store.object(RETIRED_TASK_HISTORY, task.id)) return;
  if(version.ownerOnly){
    // A creator-only adaptive report cannot become a new shared task's
    // retry input after ownership or sharing changes.
    const owner=await store.archiveOwnerId(["employees",employee]);
    const session=task.workSession?await store.session(task.workSession).catch(()=>undefined):undefined;
    if(!owner||owner!==version.ownerOnly||session?.ownerId!==owner||task.group||task.owner?.token||await getShare(store,{id:employee,ownerId:owner}))return;
  }
  const row = await store.object<Snapshot>(KIND, versionId);
  if (!row || !row.retryProposal || !matches(row, employee, task) || row.session !== task.workSession) return;
  const cut = await retiredContext(store, row.session);
  if (cut?.whole || cut?.generation !== row.generation || row.frame && row.frame !== reportFrame(employee,task,cut?.generation)) return;
  return row;
}
export async function readReviewRetryProposal(store: Store, employee: string, task: Task, versionId: string) {
  return (await retryVersion(store, employee, task, versionId))?.retryProposal;
}
export async function restoreReviewRetry(store: Store, employee: string, task: Task, versionId: string) {
  const row = await retryVersion(store, employee, task, versionId);
  if (!row?.retryProposal) return;
  const files: PublicationFile[] = [];
  for (const [i, file] of (row.files || []).entries()) {
    const source = await store.blobData(file.blob);
    if (!source || source.data.byteLength !== file.size) return;
    const data = Buffer.from(source.data);
    if (partialFileDigest(data) !== file.digest) return;
    const reviewPath = row.retryProposal.fileReviewPaths?.[i];
    files.push({ name:file.name, data, ...(reviewPath && {reviewPath}), ...(file.verificationMedia&&{verificationMedia:file.verificationMedia}) });
  }
  return { proposal: row.retryProposal, files };
}

// Keep unapproved attachments out of both public file URLs and chat blob grants.
// Stage bytes outside the task transaction. Reuse only the preceding snapshot's
// own blobs, and release new ones if validation fails or the write rolls back.
export class VersionFiles {
  reportBodySource?: Snapshot["reportBodySource"];
  reportCaveats?: Snapshot["reportCaveats"];
  reportBody?: string;
  requestKey?: string;
  previewManifest?: Snapshot["preview"];
  files: VersionFile[] = [];
  private pending: string[] = [];
  private descriptions: string[] = [];
  async stage(store: Store, employee: string, task: Task, files?: PublicationFile[], preview?: CollectedPreview) {
    if ((!files?.length && !preview) || task.silent || task.novaVerify || task.schedule?.repeat) return;
    const last = task.deliveryVersions?.at(-1);
    const prior = last && await store.object<Snapshot>(KIND, last.id);
    const cut=task.workSession?await retiredContext(store,task.workSession):undefined;
    const reusable = prior && matches(prior, employee, task)&&prior.frame===reportFrame(employee,task,cut?.generation)&&!cut?.whole ? prior.files : undefined;
    let textBudget = 128000;
    const add = async (name: string, digest: string, bytes: () => Promise<Buffer>, text?: string, verificationMedia?:VerificationMedia) => {
      const existing = reusable?.find(f => f.digest === digest && f.name === name);
      const old=existing?.bytesDigest?await store.blobData(existing.blob):undefined;
      let file = existing&&old&&old.data.byteLength===existing.size&&partialFileDigest(Buffer.from(old.data))===existing.bytesDigest?existing:undefined;
      if (!file) {
        const data = await bytes();
        const blob = await store.blob(verificationMedia?"video/mp4":"application/octet-stream", data);
        this.pending.push(blob);
        file = { name, size: data.length, blob, digest, bytesDigest:partialFileDigest(data) };
      }
      if(verificationMedia)file={...file,verificationMedia};
      else if(file.verificationMedia){const {verificationMedia:_,...ordinary}=file;file=ordinary;}
      this.files.push(file);
      this.descriptions.push(name + " · " + file.size + " B · " + digest.slice(0, 12) + (text ? "\n" + text : ""));
    };
    for (const { name, data, verificationMedia } of files || []) {
      const plain = /\.(?:md|markdown|txt|rst|csv|tsv)$/i.test(name) && data.length <= textBudget && !data.includes(0) && isUtf8(data);
      if (plain) textBudget -= data.length;
      await add(safeFileName(name), partialFileDigest(data), async () => data, plain ? data.toString() : undefined, verificationMedia);
    }
    if (preview) {
      this.previewManifest={index:this.files.length,title:preview.title,entry:preview.entry,members:preview.files.map(f=>({path:f.relPath,size:f.data.length,digest:partialFileDigest(f.data)}))};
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
export async function saveDeliveryVersion(store: Store, employee: string, task: Task, text: string, status: DeliveryVersion["status"], attachments?: VersionFiles, draftBody?: string, missing?: string[], skippedBySetting = false, retryProposal?: ReviewRetryProposal, phaseReceiptAliases?: PhaseReceiptAlias[], ownerOnly?:string, hostProof?:HostProofSummaryV1, launchAuthor?:{summary:string;caveats:string[]}) {
  const session = task.workSession;
  // Owner-only deferred snapshots are deliberately plain text. Attachments and
  // explicit video references must pass normal synchronous publication instead.
  if (ownerOnly && (attachments?.files.length || verificationVideoAnchors([text,draftBody,attachments?.reportBody].filter(Boolean).join("\n")).length)) return;
  if (!session || !text || task.silent || task.novaVerify || task.schedule?.repeat || task.supplementPending) return;
  const cut = await retiredContext(store, session);
  if (cut?.whole) return;
  const last = task.deliveryVersions?.at(-1);
  const frame=reportFrame(employee,task,cut?.generation);
  const body=attachments?.reportBody ?? draftBody;
  const reportBodySource=attachments?.reportBodySource;
  const reportCaveats=reportBodySource?attachments?.reportCaveats:undefined;
  if(reportBodySource && (typeof body!=="string" || reportBodySource.digest!==partialDigest(body)))throw Error("本次完整正文已变化，不能保存为该版本");
  // Facts are bound to the actual submitted report, not a chat summary or the
  // current live task body.  A new observation digest creates a new version.
  if((String(status)==="host_checked"||String(status)==="host_partial")&&!hostProof)throw Error("宿主校验版本缺少真实事实快照");
  if(hostProof&&(!validHostProofSummary(hostProof)||hostProof.taskId!==task.id||hostProof.employeeId!==employee||
      hostProof.sessionId!==session||hostProof.generation!==cut?.generation||
      hostProof.revision!==(task.revision||0)||hostProof.creatorId!==taskCreator(task,hostProof.ownerId)||hostProof.bodyDigest!==partialDigest(body??"")||
      hostProof.ownerId!==await store.archiveOwnerId(["employees",employee])))throw Error("宿主证据快照已变化，不能发布");
  // The normal task_complete host path passes its exact authored fields.
  // Legacy direct-final callers can be bound only by an exact reconstruction
  // of their entire canonical publication, never a matching line or cell.
  const finalDirect=isFinalDeliveryVersionStatus(status)&&task.status==="done"&&body!==undefined;
  const author=launchAuthor||{summary:task.summary,caveats:task.caveats};
  const canonical=finalDirect&&versionText(typeof author.summary==="string"?author.summary:"",body!,
    Array.isArray(author.caveats)?author.caveats:undefined,attachments)===text;
  const summaryOnly=finalDirect&&(!Array.isArray(author.caveats)||!author.caveats.length)&&
    typeof author.summary==="string"&&text.trim()===author.summary.trim();
  const launchPublication=captureLaunchPublication({text,body,reportCaveats},author,!!launchAuthor||!!canonical||!!summaryOnly);
  const draftKey = (status === "gaps" || status === "reviewing" || status === "unavailable") && draftBody?.trim()
    ? partialDigest([task.revision || 0, task.cycleBoundarySeq || 0, draftBody.trim().replace(/\r\n/g, "\n")]) : undefined;
  const sameReport = draftKey && (last?.status === "gaps" || last?.status === "reviewing" || last?.status === "unavailable");
  const samePolicy = last?.ownerOnly === ownerOnly && (skippedBySetting ? last?.reviewSkipped && !isFinalDeliveryVersionStatus(last.status) : !last?.reviewSkipped);
  if (samePolicy && last && (isFinalDeliveryVersionStatus(status) || !isFinalDeliveryVersionStatus(last.status)) &&
      (last.chars === text.length || sameReport)) {
    const prior = await store.object<Snapshot>(KIND, last.id);
    if (prior && (prior.hostProof?.acceptance.digest??null)===(hostProof?.acceptance.digest??null) &&
        (!hostProof || validHostProofSummary(prior.hostProof) && last.hostAcceptance?.digest===hostProof.acceptance.digest) &&
        matches(prior, employee, task) && prior.session === session && prior.generation === cut?.generation && prior.frame===frame && prior.body===body && partialDigest(prior.reportBodySource??null)===partialDigest(reportBodySource??null) &&
        partialDigest(prior.reportCaveats??null)===partialDigest(reportCaveats??null) &&
        (prior.text === text || (!retryProposal && sameReport && draftKey === prior.draftKey)) &&
        (!launchAuthor||partialDigest(prior.launchPublication??null)===partialDigest(launchPublication)) &&
        (!retryProposal || !prior.retryProposal || partialDigest(retryProposal) === partialDigest(prior.retryProposal)) &&
        (phaseReceiptAliases === undefined || partialDigest(prior.phaseReceiptAliases || []) === partialDigest(phaseReceiptAliases) ||
          (!prior.phaseReceiptAliases?.length && !isFinalDeliveryVersionStatus(last.status))) &&
        (prior.files?.length || 0) === (attachments?.files.length || 0) &&
        !prior.files?.some((file, i) => file.name !== attachments?.files[i].name || file.digest !== attachments?.files[i].digest || JSON.stringify(file.verificationMedia)!==JSON.stringify(attachments?.files[i].verificationMedia))) {
      // Leave the published text immutable: retries may paraphrase the summary
      // or add evidence notes without changing the report the user received.
      if (missing?.length || prior.missing || retryProposal || phaseReceiptAliases !== undefined) {
        const { missing: _previous, ...snapshot } = prior;
        await store.save(KIND, last.id, { ...snapshot, ...(missing?.length && { missing }), ...(retryProposal && { retryProposal }),
          ...(phaseReceiptAliases !== undefined && {phaseReceiptAliases}) });
      }
      if(phaseReceiptAliases !== undefined) {
        if(phaseReceiptAliases.length)last.phaseReceiptAliases=phaseReceiptAliases;
        else delete last.phaseReceiptAliases;
      }
      last.status = status;
      return { version: last, created: false };
    }
  }
  if (last?.status === "reviewing") last.status = "unavailable";
  const verificationVideos=attachments?.files.flatMap((f,index)=>f.verificationMedia?[{index,sourceUrl:f.verificationMedia.sourceUrl,digest:f.verificationMedia.digest,size:f.verificationMedia.size}]:[]);
  const version: DeliveryVersion = { ...(verificationVideos?.length&&{verificationVideos}), id: id("dv-"), number: (last?.number || 0) + 1, at: Date.now(), chars: text.length, status, ...(body!==undefined&&{bodyChars:Array.from(body).length,revisionFamily:frame}), ...(skippedBySetting && { reviewSkipped: true }), ...(phaseReceiptAliases?.length&&{phaseReceiptAliases}), ...(ownerOnly&&{ownerOnly}), ...(hostProof&&{hostAcceptance:hostProof.acceptance}) };
  let savedScope:{savedMatter:string;savedMember:string}|undefined;
  if(body!==undefined&&task.matterId&&!task.group&&!task.rsi&&!task.silent&&!task.schedule&&!task.scheduleTemplateId&&!task.spawnedFromScheduleTemplateId&&!task.dutyId&&!task.fromDuty){
    const owner=await store.archiveOwnerId(["employees",employee]);
    const [record,member]=await Promise.all([
      store.object<MatterRecord>("matter:"+employee,task.matterId),
      store.object<MatterMember>("matter-members:"+employee+":"+task.matterId,memberKey(task))
    ]);
    if(owner&&record?.id===task.matterId&&fitsTask(record,employee,owner,task)&&member?.taskId===task.id&&
      member.scopeKey===scopeKey(record.scope)&&/^mb[0-9a-f]{32}$/.test(member.binding||""))
      savedScope={savedMatter:record.id,savedMember:member.binding!};
  }
  await store.save(KIND, version.id, {
    launchPublication,...savedScope,employee, task: task.id, owner: deliveryOwnerBinding(task.owner?.token), group: task.group?.groupId,
    session, generation: cut?.generation, frame, ...(reportBodySource&&{reportBodySource}), ...(reportCaveats&&{reportCaveats}), ...(body!==undefined&&{body}), ...(attachments?.requestKey&&{requestKey:attachments.requestKey}), ...(attachments?.previewManifest&&{preview:attachments.previewManifest}), ...(draftKey && { draftKey }), ...(missing?.length && { missing }), ...(retryProposal && { retryProposal }), ...(hostProof&&{hostProof}), ...(phaseReceiptAliases?.length&&{phaseReceiptAliases}), text, ...(attachments?.files.length && { files: attachments.files }),
  } satisfies Snapshot);
  if (attachments?.files.length) store.afterCommit(() => attachments.committed());
  (task.deliveryVersions ??= []).push(version);
  return { version, created: true };
}

export async function readDeliveryVersion(store: Store, employee: string, task: Task, versionId: string, fileIndex?: string) {
  const version = task.deliveryVersions?.find(v => v.id === versionId);
  if (!version || task.novaVerify) return;
  const row = await store.object<Snapshot>(KIND, versionId);
  if (!row || !matches(row, employee, task) || await store.object(RETIRED_TASK_HISTORY, task.id)) return;
  const cut = await retiredContext(store, row.session);
  if (cut?.whole || cut?.generation !== row.generation) return;
  if (fileIndex !== undefined) {
    const file = /^(0|[1-9]\d*)$/.test(fileIndex) && row.files?.[Number(fileIndex)];
    if (!file) return;
    if(file.verificationMedia){
      const bytes=await store.blobData(file.blob);
      const source=bytes&&verifiedVideoBuffer(file.verificationMedia,Buffer.from(bytes.data));
      return source?{download:{name:file.name,source,verificationVideo:true as const}}:undefined;
    }
    const source = await store.blobSource(file.blob);
    return source ? { download: { name: file.name, source } } : undefined;
  }
  const ownerId = await store.archiveOwnerId(["employees", employee]);
  const text = await store.files.resolveTaskScreenshots({ employeeId: employee, taskId: task.id, ownerId }, row.text);
  const proof=version.hostAcceptance?await readHostProofSummary(store,employee,task,versionId,version.ownerOnly):undefined;
  const hostAcceptance=proof?.acceptance,hostCausalIndex=proof&&projectHostCausalIndex(proof),hostCoverageIssues=proof&&projectHostCoverageIssues(proof),hostRequirementSources=proof&&projectHostRequirementSources(proof,row.body,row.text);
  const {claims:hostRequirementClaims,assertions:hostRequirementAssertions}=proof?projectHostReportStatements(proof,row.body,row.text):{};
  const hostReportCitations=proof&&projectHostReportCitations(proof,row.body,row.text);
  const hostReportCitationGaps=proof&&projectHostReportCitationGaps(proof,row.body,text);
  const hostReportCitationLocationMisses=proof?.reportCitationLocationMisses;
  const hasLocationMisses=Number.isSafeInteger(hostReportCitationLocationMisses)&&hostReportCitationLocationMisses!>0&&hostReportCitationLocationMisses!<=64;
  // The saved preview is a frozen ZIP, not an online preview id. Label
  // its exact existing version file without inventing a live preview grant
  // or borrowing the current task's preview.
  const p=row.preview,zip=p&&Number.isSafeInteger(p.index)&&p.index>=0&&row.files?.[p.index];
  const previewArchive=zip&&p&&Array.isArray(p.members)&&p.members.some(m=>m.path===p.entry)&&zip.digest===partialDigest([p.entry,p.members.map(m=>[m.path,m.digest])])?{index:p.index,title:p.title}:undefined;
  return { id: versionId, text, ...(previewArchive&&{previewArchive}), ...(hostAcceptance&&{hostAcceptance}), ...(hostCausalIndex&&{hostCausalIndex}), ...(hostCoverageIssues&&{hostCoverageIssues}), ...(hostRequirementSources&&{hostRequirementSources}), ...(hostRequirementClaims&&{hostRequirementClaims}), ...(hostRequirementAssertions&&{hostRequirementAssertions}), ...(hostReportCitations&&{hostReportCitations}), ...(hostReportCitationGaps&&{hostReportCitationGaps}), ...(hasLocationMisses&&{hostReportCitationLocationMisses}), ...(row.phaseReceiptAliases?.length&&{phaseReceiptAliases:row.phaseReceiptAliases}), ...(version.revisionFamily&&{revisionFamily:version.revisionFamily}), ...(row.body!==undefined&&{body:row.body,bodyChars:Array.from(row.body).length}), ...(row.missing?.length && { missing: row.missing }), ...(row.files && { files: row.files.map(({ name, size, verificationMedia }) => ({ name, size, ...(verificationMedia&&{verificationMedia}) })) }) };
}

/** Fresh immutable-version envelope. Keep all existing proof validation in
 * readHostProofSummary; group/current caller authority is checked outside it.
 * The exact saved version, its own retirement cut, current BOT owner and
 * task retirement exclusion come from one database read instant. No cache,
 * no version fallback and no authorization inferred from a saved proof. */
async function readFrozenProofEnvelope(store:Store,employee:string,taskId:string,versionId:string){
  if(!employee||employee==="default"||!taskId||!versionId)return;
  const path=(name:"session"|"employee"|"task")=>store.db.dialect==="sqlite"
    ? `json_extract(v.data,'$.${name}')`
    : `JSON_UNQUOTE(JSON_EXTRACT(v.data,'$.${name}'))`;
  const row=await store.one(
    "SELECT v.data AS proof_version_doc,c.data AS proof_cut_doc,"+
    "JSON_OBJECT('ownerId',JSON_EXTRACT(p.data,'$.ownerId')) AS proof_owner_doc"+
    " FROM objects v INNER JOIN objects p ON p.kind=? AND p.id=?"+
    " LEFT JOIN objects c ON c.kind=? AND c.id="+path("session")+
    " WHERE v.kind=? AND v.id=? AND "+path("employee")+"=? AND "+path("task")+"=?"+
    " AND NOT EXISTS (SELECT 1 FROM objects r WHERE r.kind=? AND r.id=?)",
    "employee",employee,RETIRED_SESSION_CONTEXT,KIND,versionId,employee,taskId,RETIRED_TASK_HISTORY,taskId);
  if(!row)return;
  const json=(v:unknown)=>typeof v==="string"?JSON.parse(v):v;
  const version=json(row.proof_version_doc) as Snapshot|null,cut=json(row.proof_cut_doc) as Awaited<ReturnType<typeof retiredContext>>|null;
  const profile=json(row.proof_owner_doc) as {ownerId?:unknown}|null;
  if(!version||typeof version!=="object"||typeof profile?.ownerId!=="string"||!profile.ownerId||
    (cut!=null&&(typeof cut!=="object"||Array.isArray(cut))))return;
  return {row:version,cut:cut||undefined,ownerId:profile.ownerId};
}

/** Server-only frozen facts; callers control the existing task/version ACL.
 * A historical version never acquires current facts from a later task run. */
export async function readHostProofSummary(store:Store,employee:string,task:Task,versionId:string,viewerId?:string) {
  const version=task.deliveryVersions?.find(v=>v.id===versionId);
  if(!version||task.novaVerify||version.ownerOnly&&version.ownerOnly!==viewerId)return;
  // The default BOT retains its legacy settings/migration/owner path.
  const legacy=employee==="default";
  const envelope=legacy?undefined:await readFrozenProofEnvelope(store,employee,task.id,versionId);
  if(!legacy&&!envelope||legacy&&await store.object(RETIRED_TASK_HISTORY,task.id))return;
  const row=legacy?await store.object<Snapshot>(KIND,versionId):envelope!.row;
  const proof=row?.hostProof;
  if(!row||!matches(row,employee,task)||!validHostProofSummary(proof)||
     version.hostAcceptance?.digest!==proof.acceptance.digest||proof.bodyDigest!==partialDigest(row.body??"")||
     row.session!==proof.sessionId||row.generation!==proof.generation||proof.taskId!==task.id||proof.employeeId!==employee||proof.creatorId!==taskCreator(task,proof.ownerId)||
     row.frame!==version.revisionFamily&&row.body!==undefined)return;
  const cut=legacy?await retiredContext(store,row.session):envelope!.cut;
  if(cut?.whole||cut?.generation!==row.generation||
    (legacy?await store.archiveOwnerId(["employees",employee]):envelope!.ownerId)!==proof.ownerId)return;
  return proof;
}

export async function deliveryProofSlice(store:Store,employee:string,task:Task,versionId:string,proofRef:string,offset:number,
  viewerId:string,authorize:()=>Promise<boolean>,redact?:Redactor,signal?:AbortSignal,sourceRedactor?:(sessionId:string)=>Redactor|undefined) {
  if(!await authorize())return;
  const proof=await readHostProofSummary(store,employee,task,versionId,viewerId);
  if(!proof)return;
  const current=async()=>{
    if(!await authorize())return false;
    const actual=await store.employeeTask(task.id);
    if(actual?.employee!==employee)return false;
    const stored=await readHostProofSummary(store,employee,actual.task,versionId,viewerId);
    return stored?.acceptance.digest===proof.acceptance.digest;
  };
  return readHostProofSlice(store,proof,task,proofRef,offset,viewerId,current,redact,signal,sourceRedactor);
}

// Historical partial notices stored limits after the old opening excerpt.
// The new projection may already display one of those limits verbatim.
// Only remove the duplicated single-line caveat in the first host limit
// block, never a distinct limit, question/next-action block or marker.
function dedupeHistoricalCaveats(noticeBody:string, old:string, projected:string, row:Snapshot) {
  const suffix=noticeBody.slice(old.length);
  if(!/\n\n\*\*部分交付(?:[ \t]*·[ \t]*[^*\r\n]+)?\*\*$/.test(noticeBody))return suffix;
  const end=suffix.indexOf("\n\n",2);
  if(end<0)return suffix; // only terminal marker remains
  const block=suffix.slice(2,end),lines=block.split("\n");
  const list=lines.length>1&&lines.every(line=>line.startsWith("- ")&&line.length>2);
  if(lines.length>1&&!list||/^[*>#`~]|^下一步[：:]|^后续[：:]/.test(block))return suffix;
  const boundary=(ch:string|undefined)=>!ch||/[\s：:；;，,。！？!?、（）()]/.test(ch);
  const duplicate=(text:string)=>{
    if(!text||text!==text.trim()||[...text].length>240||/[\r\n<>`*]/.test(text)||old.includes(text)||
       !row.body?.includes(text)||!row.text.includes(text))return false;
    // Literal, complete clause only; a fragment inside another sentence
    // does not establish that the caveat is displayed independently.
    for(let at=projected.indexOf(text);at>=0;at=projected.indexOf(text,at+1))
      if(boundary(projected[at-1])&&(boundary(projected[at+text.length])||boundary(text.at(-1))))return true;
    return false;
  };
  const retained=lines.filter(line=>!duplicate(list?line.slice(2):line));
  if(retained.length===lines.length)return suffix;
  return (retained.length?"\n\n"+retained.join("\n"):"")+suffix.slice(end);
}

/** Display-only recovery of an already-published, exact immutable report.
 * Caller must have an authorized live conversation row for this same version.
 * Do not use the live task's (possibly newer) report or old draft materials.
 * Only the words present in both the body and published snapshot are quoted. */
export async function readPublishedReportReceipt(store: Store, employee: string, task: Task, versionId: string, viewerId?: string, noticeBody?: string) {
  const version=task.deliveryVersions?.find(v=>v.id===versionId);
  if(!version || !version.revisionFamily || !isFinalDeliveryVersionStatus(version.status) ||
     version.ownerOnly && version.ownerOnly!==viewerId || task.novaVerify) return "";
  const row=await store.object<Snapshot>(KIND,versionId);
  if(!row || !matches(row,employee,task) || row.frame!==version.revisionFamily || !row.body ||
     await store.object(RETIRED_TASK_HISTORY,task.id)) return "";
  const cut=await retiredContext(store,row.session);
  if(cut?.whole || cut?.generation!==row.generation) return "";
  const projected=reportReceiptExcerpt(row.body,row.text);
  if(noticeBody===undefined)return projected;
  if(!projected)return "";
  // Only upgrade the exact prior host excerpt. A snapshot which retained
  // evidence but not the authored summary cannot authorize this replacement.
  const old=noticeBody.startsWith(EMPTY_DELIVERY_RECEIPT+"\n\n")?EMPTY_DELIVERY_RECEIPT:
    reportReceiptExcerpt(row.body,row.text,true);
  if(!old || !noticeBody.startsWith(old+"\n\n") || old===projected ||
     old!==EMPTY_DELIVERY_RECEIPT && (!old.startsWith("**正文开头（原文节选）**\n\n") || projected.startsWith("**正文开头（原文节选）**\n\n")))return "";
  return projected+dedupeHistoricalCaveats(noticeBody,old,projected,row);
}

/** A small, published, version-bound read projection for an already authorized
 * participant. Never substitute live result/draft/notes or a previous version. */
function currentPublishedVersion(task:Task) {
  const version=task.deliveryVersions?.at(-1);
  return version&&!version.ownerOnly&&task.status==="done"&&version.revisionFamily&&
    isFinalDeliveryVersionStatus(version.status)&&!task.novaVerify?version:undefined;
}

async function currentPublishedBinding(store:Store,employee:string,task:Task,version:DeliveryVersion,
  row:Pick<Snapshot,"employee"|"task"|"owner"|"group"|"session"|"generation"|"frame">) {
  if(row.employee!==employee||row.task!==task.id||row.group!==task.group?.groupId||row.owner!==deliveryOwnerBinding(task.owner?.token)||
     row.frame!==version.revisionFamily||await store.object(RETIRED_TASK_HISTORY,task.id))return false;
  const cut=await retiredContext(store,row.session);
  return !cut?.whole&&cut?.generation===row.generation&&version.revisionFamily===reportFrame(employee,task,cut?.generation);
}

async function publishedSnapshot(store:Store,employee:string,task:Task) {
  const version=currentPublishedVersion(task);if(!version)return;
  const row=await store.object<Snapshot>(KIND,version.id);
  if(!row||!await currentPublishedBinding(store,employee,task,version,row))return;
  return {version,row};
}

/** Recheck without materializing the report a second time after an async
 * projection/redaction. Only the live latest public version can be paged. */
export async function publishedHistoryVersionCurrent(store:Store,employee:string,task:Task,versionId:string) {
  const version=currentPublishedVersion(task);if(version?.id!==versionId)return false;
  const meta=(await store.matterReportRefs([versionId])).get(versionId);
  return !!meta&&await currentPublishedBinding(store,employee,task,version,{...meta,group:meta.groupId});
}

type PublishedPageArgs={publicationVersion?:unknown;publicationCursor?:unknown;offset?:unknown;limit?:unknown;tail?:unknown};
export async function publishedHistoryPage(store:Store,employee:string,task:Task,scope:string,args:PublishedPageArgs,redact:(text:string)=>string) {
  const frozen=await publishedSnapshot(store,employee,task);if(!frozen)return;
  const {version,row}=frozen;
  if(args.publicationVersion!==undefined&&args.publicationVersion!==version.id)throw Error("已发布版本已变化，请重新读取当前版本");
  const ownerId=await store.archiveOwnerId(["employees",employee]),access={employeeId:employee,taskId:task.id,ownerId};
  // Resolve only the already-published version; never query execution rows or
  // owner transcript. Redact the entire document before slicing so a secret
  // cannot escape by being split across two requested page boundaries.
  const text=await store.files.resolveTaskScreenshots(access,row.text);
  const body=row.body===undefined?undefined:await store.files.resolveTaskScreenshots(access,row.body);
  const document=redact(publishedReadDocument({...row,text,body}));
  const limit=args.limit===undefined?1600:Number(args.limit);
  if(!Number.isSafeInteger(limit)||limit<1||limit>9500)throw Error("Invalid publication limit");
  let offset=args.offset===undefined?0:Number(args.offset);
  if(!Number.isSafeInteger(offset)||offset<0||offset>document.length)throw Error("Invalid publication offset; totalChars="+document.length);
  const digest=partialDigest(document);
  const seal=(at:number)=>partialDigest([scope,employee,task.id,version.id,digest,at]);
  const cursor=args.publicationCursor;
  if(cursor!==undefined){
    const m=typeof cursor==="string"&&/^([A-Za-z0-9_-]{1,200})\.(\d{1,16})\.([a-f0-9]{64})$/.exec(cursor);
    if(!m||m[1]!==version.id||!Number.isSafeInteger(Number(m[2]))||Number(m[2])>document.length||m[3]!==seal(Number(m[2]))||
       args.offset!==undefined&&offset!==Number(m[2])||args.tail)throw Error("已发布版本或授权已变化，请重新读取当前版本");
    offset=Number(m[2]);
  }else if(args.tail===true){
    if(args.offset!==undefined)throw Error("tail and offset are mutually exclusive");
    offset=Math.max(0,document.length-limit);
  }else if(args.tail!==undefined&&args.tail!==false)throw Error("Invalid tail");
  // Keep UTF-16 offsets consistent with the existing deliverable tool while
  // never returning half of a surrogate pair or skipping a character.
  const low=(at:number)=>document.charCodeAt(at)>=0xDC00&&document.charCodeAt(at)<=0xDFFF;
  if(offset>0&&low(offset))offset--;
  let end=Math.min(document.length,offset+limit);
  if(low(end))end++;
  const hasMore=end<document.length;
  return {version:version.id,text:document.slice(offset,end),offset,totalChars:document.length,hasMore,
    ...(hasMore&&{nextOffset:end,publicationCursor:version.id+"."+end+"."+seal(end)})};
}

/** Bound all historical launch content to the exact selected current published
 * snapshot. Shared and private-rich launches consume the same projection. */
export async function publishedLaunchHistory(store:Store,employee:string,task:Task) {
  const frozen=await publishedSnapshot(store,employee,task);if(!frozen)return;
  const {version,row}=frozen;
  if(!row.text&&!row.body)return;
  return {version:version.id,status:version.status,hasAttachments:!!(row.files?.length||row.preview),
    ...projectPublishedLaunch(row,task.caveats)};
}

export async function publishedHistory(store:Store,employee:string,task:Task) {
  const frozen=await publishedSnapshot(store,employee,task);if(!frozen)return;
  const {version,row}=frozen;
  const text=(row.body || row.text || "").trim();
  const excerpt=Array.from(text.slice(0,3202));
  const files=row.files?.map((file,index)=>({name:file.name,
    url:`/api/employees/${encodeURIComponent(employee)}/tasks/${encodeURIComponent(task.id)}/delivery-versions/${encodeURIComponent(version.id)}/files/${index}`}));
  return text||files?.length ? {version:version.id,text:excerpt.slice(0,1600).join(""),truncated:excerpt.length>1600,
    ...(files?.length&&{files})}:undefined;
}

export async function removeDeliveryVersions(store: Store, task: Task, preserve: DeliveryVersion[] = []) {
  const keys = new Set<string>();
  for (const item of task.deliveryVersions || []) {
    const row = await store.object<Snapshot>(KIND, item.id);
    if (!row || row.task !== task.id) continue;
    for (const file of row.files || []) keys.add(file.blob);
    await store.remove(KIND, item.id);
    await store.remove("matter-report-release",item.id);
  }
  // A newer snapshot may reuse the exact attachment blob of an older version.
  // A partial discard must not invalidate historical playback/download.
  for (const item of preserve) {
    const row = await store.object<Snapshot>(KIND, item.id);
    if (!row || row.task !== task.id) continue;
    for (const file of row.files || []) keys.delete(file.blob);
  }
  for (const key of keys) await store.dropOrphanBlob(key);
}

export function deliveryHistoryNoticeId(employeeId: string, task: Partial<Task>, deliverableId = "default", revisionFamily?: string) {
  return createHash("sha256").update(JSON.stringify([
    employeeId,
    task.id,
    task.runSeq,
    task.cycleBoundaryAt,
    task.cycleBoundarySeq,
    deliverableId.trim() || "default",
    ...(revisionFamily ? ["revision-family",revisionFamily] : []),
    "delivery-version-history",
  ])).digest("hex");
}

export function deliveryFinalNoticeId(employeeId: string, task: Partial<Task>, deliverableId = "default", revisionFamily?: string) {
  return createHash("sha256").update(JSON.stringify([
    employeeId,
    task.id,
    task.runSeq,
    task.cycleBoundaryAt,
    task.cycleBoundarySeq,
    deliverableId.trim() || "default",
    ...(revisionFamily ? ["revision-family",revisionFamily] : []),
    "delivery-version-final",
  ])).digest("hex");
}

export function versionNotice(text: string, version?: DeliveryVersionRef | DeliveryVersion, opts?: { settled?: boolean }) {
  if (!version) return { text };
  const { id, number, status, deliverableId, revisionFamily, verificationVideos, deliveryReviewReason, hostAcceptance } = version as DeliveryVersion;
  const ref: DeliveryVersionRef = { id, number, status, ...(deliverableId ? { deliverableId } : {}), ...(revisionFamily && { revisionFamily }), ...(verificationVideos?.length&&{verificationVideos}), ...(deliveryReviewReason?.length&&{deliveryReviewReason}), ...(hostAcceptance&&{hostAcceptance}) };
  // Keep an ordinary, first-pass delivery answer-first. Its version button still links to V1.
  if ((status === "final" || status === "skipped_by_setting" || String(status)==="host_checked" || String(status)==="host_partial") && number === 1) return { text, deliveryVersion: ref };
  const heading = formatDeliveryVersionHeading(number, status, opts?.settled);
  return { text: "**" + heading + "**\n\n" + text, deliveryVersion: ref };
}

export function buildHistoryVersionMessage(
  existing: Message | undefined,
  task: Pick<Task, "id" | "title" | "text" | "status" | "deliveryVersions">,
  entry: DeliveryVersionEntry,
  noticeId: string,
  opts?: { interimVersion?: string },
): Message {
  const exact=task.deliveryVersions?.find(version => version.id === entry.id);
  const revisionFamily=exact?.revisionFamily;
  const incoming: DeliveryVersionEntry = {
    ...entry,
    ...(revisionFamily && { revisionFamily }),
    ...(exact?.verificationVideos?.length&&{verificationVideos:exact.verificationVideos}),
    ...(exact?.hostAcceptance&&{hostAcceptance:exact.hostAcceptance}),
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
    ...(latest.revisionFamily && { revisionFamily:latest.revisionFamily }),
    ...(latest.deliveryReviewReason?.length && {deliveryReviewReason:latest.deliveryReviewReason}),
    ...(latest.verificationVideos?.length&&{verificationVideos:latest.verificationVideos}),
    ...((latest as DeliveryVersionEntry & {hostAcceptance?:HostAcceptance}).hostAcceptance&&{hostAcceptance:(latest as DeliveryVersionEntry & {hostAcceptance?:HostAcceptance}).hostAcceptance}),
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
    ...(latest.revisionFamily && { revisionFamily:latest.revisionFamily }),
    ...(latest.deliveryReviewReason?.length && {deliveryReviewReason:latest.deliveryReviewReason}),
    ...(latest.verificationVideos?.length&&{verificationVideos:latest.verificationVideos}),
    ...((latest as DeliveryVersionEntry & {hostAcceptance?:HostAcceptance}).hostAcceptance&&{hostAcceptance:(latest as DeliveryVersionEntry & {hostAcceptance?:HostAcceptance}).hostAcceptance}),
  };
  const changed =
    !existing.deliveryVersionSettled ||
    existing.deliveryVersion?.id !== latestRef.id ||
    existing.deliveryVersion?.status !== latestRef.status ||
    existing.deliveryVersion?.revisionFamily !== latestRef.revisionFamily ||
    existing.tasks?.[0]?.status !== task.status ||
    synced.length !== (existing.deliveryVersionHistory?.length || 0) ||
    synced.some((item, i) => {
      const prev = existing.deliveryVersionHistory?.[i];
      return !prev || prev.id !== item.id || prev.status !== item.status || prev.revisionFamily !== item.revisionFamily || Boolean(prev.settled) !== Boolean(item.settled);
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
