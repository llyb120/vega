import {
  deliveryVersionFamilyKey, deliveryVersionTaskId, entriesFromMessage,
  hasValidDeliveryVersion, isFinalDeliveryVersionStatus, formatDeliveryVersionHeading, type FoldDeliveryVersionOptions,
  type DeliveryVersionRef,
} from "./delivery-version-history";
import { verificationVideoDigest, type VersionVerificationMedia } from "./verification-media";
import type {HostAcceptance} from "./host-delivery-proof";
import { modelDeliveryTail } from "./delivery-receipt-marker";
import { deliveryReviewReasonText } from "./delivery-review-mode";

/** Host-issued identity; a version number alone never identifies a task frame. */
export type RequirementNoticeVersion = { family: string; number: number; id: string; text?:string };
type VisibleMedia = {files?:Row[];images?:Row[];preview?:Row};
export type ChatVersionEntry = {
  id: string; number: number; status?: string; text: string; seq?: number; at?: number;
  kind: "requirement" | "delivery"; decisionQuestion?:boolean; revisionFamily?: string; deliverableId?: string;
  interimVersion?: string; settled?: boolean; manifestOnly?: boolean; media?:VisibleMedia; deliveryReviewReason?:string[]; verificationVideos?:VersionVerificationMedia[]; hostAcceptance?:HostAcceptance;
};
type Row = Record<string, any>;
export type ChatVersionPeer = {
  seq: number; at?: number; updatedAt?: number; role: "assistant"; text?: string; topicTaskId: string;
  taskNoticeId?: string; author?: { kind: string; id: string; name?: string };
  tasks?: {id:string;title:string;status?:string}[];
  requirementNoticeVersion?: RequirementNoticeVersion; deliveryVersion?: DeliveryVersionRef;
  deliveryVersionHistory?: ReturnType<typeof entriesFromMessage>; deliveryVersionSettled?: boolean;
  interimVersion?: string; progress?:boolean; delivery?:boolean; decisionSeq?:number;
  deliveryQuality?:string; deliveryReviewStatus?:string; deliveryReviewReason?:string[]; hostDeliveryTailV1?:true;
  chatVersionManifest?: DeliveryVersionRef[]; media?:VisibleMedia; chatVersionAlias?:string;
};

export function chatVersionKind(row: Row): "requirement" | "delivery" | undefined {
  if (!row || row.role !== "assistant" || row.notice || row.stepOutput || row.groupChoice || !deliveryVersionTaskId(row)) return;
  const v = row.requirementNoticeVersion;
  if (v && typeof v.family === "string" && v.family && typeof v.id === "string" && v.id && Number.isSafeInteger(v.number) && v.number > 0) return "requirement";
  if (hasValidDeliveryVersion(row.deliveryVersion) || row.deliveryVersionHistory?.some(hasValidDeliveryVersion)) return "delivery";
}

export function chatVersionKey(row: Row): string {
  const kind = chatVersionKind(row);
  if (!kind) return "";
  const scope = row.archiveRow?.versionScope || row.versionScope || "live";
  const sender = row.author?.kind && row.author?.id ? row.author.kind + ":" + row.author.id : "assistant";
  if(kind==="delivery"&&!row.deliveryVersion?.revisionFamily&&!row.taskNoticeId&&!row.chatVersionAlias)return "";
  if(kind==="delivery"&&row.chatVersionAlias&&!row.deliveryVersion?.revisionFamily)return JSON.stringify([scope,sender,deliveryVersionTaskId(row),kind,row.chatVersionAlias]);
  return kind === "requirement"
    ? JSON.stringify([scope, sender, deliveryVersionTaskId(row), kind, row.requirementNoticeVersion.family])
    : JSON.stringify([scope, kind, deliveryVersionFamilyKey(row)]);
}

function mediaOf(row:Row,inline=true):VisibleMedia|undefined{
  if(row.media)return row.media;
  const files=(row.files||[]).flatMap(({name,url,blobId,mime,size,verificationMedia}:Row)=>
    typeof name==="string"&&(typeof url==="string"&&/^\/api\/(files|blobs)\//.test(url)||typeof blobId==="string")
      ? [{name,url,blobId,mime,size,...(verificationMedia&&typeof verificationMedia.digest==="string"&&verificationVideoDigest(verificationMedia.sourceUrl)===verificationMedia.digest&&verificationMedia.size===size&&{verificationMedia:{sourceUrl:verificationMedia.sourceUrl,digest:verificationMedia.digest,size,frame:verificationMedia.frame,durationSec:verificationMedia.durationSec,captioned:verificationMedia.captioned}})}]:[]);
  const images=(row.images||[]).flatMap(({url,blobId,mime,data}:Row)=>
    typeof url==="string"&&/^\/api\/(files|blobs)\//.test(url)||typeof blobId==="string"
      ? [{url,blobId,mime}]:inline&&typeof data==="string"&&/^image\/(png|jpeg|gif|webp|avif)$/i.test(mime||"")?[{mime,data}]:[]);
  const preview=row.preview?.url?.startsWith("/preview/")?{url:row.preview.url,title:row.preview.title,fileCount:row.preview.fileCount,totalBytes:row.preview.totalBytes}:undefined;
  return files.length||images.length||preview?{files,images,preview}:undefined;
}

/** Strip precisely the one banner versionNotice adds to a terminal chat
 * receipt; V1 final/skipped receipts deliberately have no host banner. A
 * similarly named report heading is left intact, including an identical
 * heading immediately following the host banner. */
export function finalChatNoticeBody(text:string, version?:DeliveryVersionRef):string {
  if(!hasValidDeliveryVersion(version)||!isFinalDeliveryVersionStatus(version.status)||
    (version.number===1&&(version.status==="final"||version.status==="skipped_by_setting")))return text;
  const heading="**"+formatDeliveryVersionHeading(version.number,version.status)+"**";
  for(const newline of ["\n\n","\r\n\r\n"])if(text.startsWith(heading+newline))return text.slice(heading.length+newline.length);
  return text;
}

// A persisted draft exists for recovery and inspection, not for implicit publication.
const privateStatus=(status:unknown)=>["reviewing","gaps","draft","unavailable"].includes(String(status));
function privateDraft(row:Row):boolean{
  if(chatVersionKind(row)!=="delivery")return false;
  const published=row.delivery||row.archiveRow?.delivery;
  if(published && (Number.isSafeInteger(row.decisionSeq)||row.interimVersion||
      ["waiting","approval"].includes((row.tasks??row.archiveRow?.versionPeer?.tasks)?.[0]?.status)))return false;
  const v=row.deliveryVersion;
  // Legacy settled history can inherit the task's final status without ever being a final notice.
  if(row.interimVersion)return false;
  return privateStatus(v?.status) ||
    (!published && !!row.deliveryVersionSettled && !!(row.progress||row.archiveRow?.versionPeer?.progress)) ||
    (!v && !!row.deliveryVersionHistory?.length && row.deliveryVersionHistory.every((e:Row)=>privateStatus(e.status)));
}

function chatEntry(row: Row): ChatVersionEntry[] {
  const kind = chatVersionKind(row), seq = row.seq ?? row.archiveRow?.seq;
  if (kind === "requirement") {
    const v = row.requirementNoticeVersion;
    // A genuine waiting requirement has no host-supplied understanding
    // text; its exact original question is the authorized notice body.
    // Preserve this per version rather than infer from the latest task.
    const snapshot=(row.tasks||row.archiveRow?.tasks||row.archiveRow?.versionPeer?.tasks)?.[0];
    const decisionQuestion=!!row.taskNoticeId&&!!(row.delivery||row.archiveRow?.delivery||row.archiveRow?.versionPeer?.delivery)&&
      ["waiting","approval"].includes(snapshot?.status)&&!v.text&&!row.deliveryQuality;
    return [{id:v.id, number:v.number, kind, text:String(v.text || row.text || ""), seq, at:row.updatedAt || row.at,media:mediaOf(row),decisionQuestion}];
  }
  if (kind === "delivery") {
    if(privateDraft(row))return [];
    let entries = entriesFromMessage(row).filter(e=>!privateStatus(e.status)||e.id===row.deliveryVersion?.id);
    // An in-place host settlement can still carry its old history array on
    // a cached row. The direct terminal notice is the immutable publication,
    // not the earlier same-ID history entry.
    if(hasValidDeliveryVersion(row.deliveryVersion)&&isFinalDeliveryVersionStatus(row.deliveryVersion.status)&&(row.delivery||row.archiveRow?.delivery)){
      const direct=entriesFromMessage({...row,deliveryVersionHistory:undefined})[0];
      if(direct)entries=[...entries.filter(e=>e.id!==direct.id),direct];
    }
    const terminalRow=["host_checked","host_partial"].includes(row.deliveryReviewStatus)?modelDeliveryTail(row):row;
    return entries.map(e=>({...e, kind, seq:e.seq ?? seq,
      ...(e.id===row.deliveryVersion?.id && {media:mediaOf(row)}),
      ...(e.id === row.deliveryVersion?.id && isFinalDeliveryVersionStatus(e.status) && (row.delivery || row.archiveRow?.delivery)
        ? { text: finalChatNoticeBody(String(terminalRow.text || e.text),row.deliveryVersion), at: row.updatedAt || e.at || row.at } : {})}));
  }
  return [];
}

const publicReasonCodes=(codes:unknown):string[]|undefined=>Array.isArray(codes)
  ? codes.filter(code=>typeof code==="string"&&deliveryReviewReasonText([code])) : undefined;

/** Only copy these public fields from a peer already visible in the exact source chat. Never copy raw model data. */
export function chatVersionPeer(row: Row): ChatVersionPeer | undefined {
  const kind=chatVersionKind(row);
  if (!kind || !Number.isSafeInteger(row.seq) || row.seq < 1) return;
  const {seq,at,updatedAt,text,taskNoticeId,deliveryVersion,deliveryVersionSettled,interimVersion,progress,delivery,
    decisionSeq,deliveryQuality,deliveryReviewStatus,deliveryReviewReason,requirementNoticeVersion}=row;
  return {seq,at,updatedAt,role:"assistant",text,topicTaskId:deliveryVersionTaskId(row),
    tasks:row.tasks?.map(({id,title,status}:Row)=>({id,title,status})),
    ...(row.author?.kind && row.author?.id && {author:{kind:row.author.kind,id:row.author.id,name:row.author.name}}),
    taskNoticeId,...(row.hostDeliveryTailV1===true&&{hostDeliveryTailV1:true as const}),deliveryVersion:deliveryVersion && {id:deliveryVersion.id,number:deliveryVersion.number,status:deliveryVersion.status,
      ...(deliveryVersion.deliverableId && {deliverableId:deliveryVersion.deliverableId}),
      ...(deliveryVersion.revisionFamily && {revisionFamily:deliveryVersion.revisionFamily}),
      ...(publicReasonCodes(deliveryVersion.deliveryReviewReason)?.length&&{deliveryReviewReason:publicReasonCodes(deliveryVersion.deliveryReviewReason)}),
      ...(deliveryVersion.hostAcceptance&&{hostAcceptance:deliveryVersion.hostAcceptance}),
      ...(deliveryVersion.verificationVideos?.length&&{verificationVideos:deliveryVersion.verificationVideos})},
    deliveryVersionHistory:kind==="delivery" ? entriesFromMessage(row).map(v=>({...v,deliveryReviewReason:publicReasonCodes(v.deliveryReviewReason)})) : undefined,chatVersionAlias:row.chatVersionAlias,
    requirementNoticeVersion,deliveryVersionSettled,interimVersion,progress,delivery,decisionSeq,deliveryQuality,deliveryReviewStatus,deliveryReviewReason:publicReasonCodes(deliveryReviewReason),media:mediaOf(row,false)};
}

export function withLegacyVersionAliases<T extends Row>(rows:readonly T[]):T[] {
  const scopes=new Map<string,Map<string,Set<string>>>();
  for(const row of rows){
    if(chatVersionKind(row)!=="delivery"||row.deliveryVersion?.revisionFamily||!row.taskNoticeId)continue;
    const scope=JSON.stringify([row.archiveRow?.versionScope||row.versionScope||"live",row.author?.kind,row.author?.id,deliveryVersionTaskId(row)]);
    const map=scopes.get(scope)||new Map<string,Set<string>>();
    const ids=entriesFromMessage(row).map(v=>v.id);
    const set=new Set([row.taskNoticeId]);
    for(const id of ids)for(const n of map.get(id)||[])set.add(n);
    for(const [id,old] of map)if([...old].some(n=>set.has(n)))map.set(id,set);
    for(const id of ids)map.set(id,set);
    scopes.set(scope,map);
  }
  return rows.map(row=>{
    if(chatVersionKind(row)!=="delivery"||row.deliveryVersion?.revisionFamily)return row;
    const scope=JSON.stringify([row.archiveRow?.versionScope||row.versionScope||"live",row.author?.kind,row.author?.id,deliveryVersionTaskId(row)]);
    const group=entriesFromMessage(row).flatMap(v=>[...(scopes.get(scope)?.get(v.id)||[])]);
    if(new Set(group).size<2)return row;
    return {...row,chatVersionAlias:[...new Set(group)].sort()[0]};
  });
}

function mergeEntries(earlier: ChatVersionEntry[], incoming: ChatVersionEntry[]) {
  const entries = new Map(earlier.map(v=>[v.id,v]));
  for(const v of incoming){
    const prev=entries.get(v.id);
    const prevFinal=prev?.kind==="delivery"&&isFinalDeliveryVersionStatus(prev.status);
    const incomingFinal=v.kind==="delivery"&&isFinalDeliveryVersionStatus(v.status);
    // A real settlement is the exact canonical notice, not a partial update
    // to the provisional body/attachments. A final manifest without a real
    // final notice gives only an exact read link, never an old draft's body.
    if(prev?.kind==="delivery"&&!prevFinal&&incomingFinal){entries.set(v.id,v);continue;}
    if(prev && v.manifestOnly) continue;
    // A late pre-settlement view of the same immutable version cannot replace
    // ANY part of a finalized receipt: body, next action, exact file identity,
    // published sequence and review reason all belong to the winning notice.
    if(prevFinal&&!incomingFinal) continue;
    entries.set(v.id, prev ? {...prev,...v,text:v.text||prev.text,seq:v.seq??prev.seq,manifestOnly:!!v.manifestOnly && !!prev.manifestOnly,
      media:v.media??prev.media,deliveryReviewReason:v.deliveryReviewReason ?? (v.status===prev.status ? prev.deliveryReviewReason : undefined),hostAcceptance:v.hostAcceptance??(v.status===prev.status?prev.hostAcceptance:undefined)} : v);
  }
  return [...entries.values()].sort((a,b)=>a.number-b.number || (a.seq||0)-(b.seq||0) || a.id.localeCompare(b.id));
}
const seqOf = (m:Row)=>m.seq ?? m.archiveRow?.seq ?? -1;
const rank = (m:Row)=>Math.max(...chatEntry(m).map(e=>e.number),-1);
// For the same newest immutable version, a delivered source beats a delayed
// in-progress cache row independently of its sequence or update timestamp.
function terminalPreference(a:Row,b:Row):boolean|undefined {
  const newest=(row:Row)=>chatEntry(row).sort((x,y)=>y.number-x.number||(y.seq||0)-(x.seq||0))[0];
  const av=newest(a),bv=newest(b);
  if(av?.kind!=="delivery"||bv?.kind!=="delivery"||av.id!==bv.id||av.number!==bv.number)return;
  const aFinal=isFinalDeliveryVersionStatus(av.status),bFinal=isFinalDeliveryVersionStatus(bv.status);
  if(aFinal!==bFinal)return aFinal;
}
function later(a:Row,b:Row) {
  const preference=terminalPreference(a,b);
  if(preference!==undefined)return preference;
  return rank(a)>rank(b)||rank(a)===rank(b)&&(seqOf(a)>seqOf(b)||seqOf(a)===seqOf(b)&&(a.updatedAt||a.at||0)>=(b.updatedAt||b.at||0));
}

/**
 * Display-only projection. Original rows/cursors are untouched. Attached peers
 * come exclusively from the authorized source conversation and allow a row on
 * another page to choose the same single latest slot. A peer manifest provides
 * immutable historical version links without substituting a newer report body.
 */
export function foldChatVersionCards<T extends Row>(messages: readonly T[], _options: FoldDeliveryVersionOptions = {}): T[] {
  // A task-list snapshot is not a chat publication. Use only real notices.
  const raw:Row[]=withLegacyVersionAliases(messages);
  const buckets=new Map<string,{rows:Row[];anchor:Row;entries:ChatVersionEntry[];seqs:Set<number>;rawAnchor?:Row}>();
  for(const row of raw){
    const key=chatVersionKey(row);
    if(!key)continue;
    const bucket=buckets.get(key)||{rows:[],anchor:row,entries:[],seqs:new Set<number>()};
    bucket.rows.push(row);
    const scope=row.archiveRow?.versionScope||row.versionScope;
    // Peers have no arbitrary fields and no cross-room identities.
    const peers=Array.isArray(row.chatVersionPeers) ? row.chatVersionPeers.map((p:Row)=>({...p,...(scope&&{versionScope:scope})})) : [];
    for(const source of [...peers,row]){
      if(!source || chatVersionKey(source)!==key)continue;
      if(Number.isSafeInteger(seqOf(source))&&seqOf(source)>0) bucket.seqs.add(seqOf(source));
      bucket.entries=mergeEntries(bucket.entries,chatEntry(source));
      if(later(source,bucket.anchor))bucket.anchor=source;
      if(chatVersionKind(source)==="delivery") {
        // Manifest-only records are previously published versions of this
        // exact host lineage. Full body and assets are loaded by immutable ID.
        for(const v of (privateDraft(source)?[]:source.chatVersionManifest)||[])if(hasValidDeliveryVersion(v)&&
          v.revisionFamily===source.deliveryVersion?.revisionFamily && v.revisionFamily &&
          (v.deliverableId||"default")===(source.deliveryVersion?.deliverableId||"default") &&
          isFinalDeliveryVersionStatus(v.status)&&v.number<=Math.max(...chatEntry(source).map(e=>e.number))){
          bucket.entries=mergeEntries(bucket.entries,[{...v,kind:"delivery",text:"",manifestOnly:true}]);
        }
      }
    }
    buckets.set(key,bucket);
  }
  const replacements=new Map<Row,Row>();
  const removed=new Set<Row>(raw.filter(privateDraft));
  const virtual:Row[]=[];
  for(const [key,bucket] of buckets){
    if(!bucket.entries.length)continue;
    const latest=bucket.entries.at(-1)!;
    // When the peer is also loaded, prefer the real row (full attachments,
    // current action tokens). Never attach an older row's files to a new peer.
    const loaded=bucket.rows.findLast(r=>seqOf(r)===seqOf(bucket.anchor) && rank(r)===rank(bucket.anchor) &&
      terminalPreference(r,bucket.anchor)!==false && (terminalPreference(r,bucket.anchor)===true||
      (r.updatedAt||r.at||0)>=(bucket.anchor.updatedAt||bucket.anchor.at||0)));
    const base=loaded||bucket.anchor;
    const actualLatest=chatEntry(base).some(e=>e.id===latest.id&&
      (!isFinalDeliveryVersionStatus(latest.status)||isFinalDeliveryVersionStatus(e.status)));
    const archive=bucket.rows[0].archiveRow;
    if(bucket.rows.length===1&&loaded&&actualLatest&&bucket.entries.length===1&&!base.deliveryVersionHistory?.some((v:Row)=>privateStatus(v.status))&&latest.kind==="delivery"&&isFinalDeliveryVersionStatus(latest.status))continue;
    // A host in-place upsert keeps the original sequence and time even when
    // a later revision is published after a new user message. Move only the
    // displayed card, never a raw row/cursor, and only with a confirmed
    // multi-version report lineage and a real server update timestamp.
    const movedAt=actualLatest&&latest.kind==="delivery"&&bucket.entries.length>1&&
      typeof base.deliveryVersion?.revisionFamily==="string"&&base.deliveryVersion.revisionFamily&&
      Number.isFinite(base.at)&&Number.isFinite(base.updatedAt)&&base.updatedAt>base.at
      ? base.updatedAt as number:undefined;
    const projected:Row={...base,...(movedAt&&{at:movedAt,chatVersionDisplayAt:movedAt}),chatVersionCard: { key,kind:latest.kind,entries:bucket.entries,latestId:latest.id },
      ...(archive && {archiveRow:{...archive,seq:seqOf(base),versionScope:archive.versionScope},archiveKey:"version:"+key,seq:undefined}),
      ...(archive ? {} : {foldedSeqs:[...bucket.seqs].filter(n=>n>0)}),
      ...(loaded&&actualLatest?{}:{chatVersionPeerOnly:true,files:undefined,images:undefined,preview:undefined,quote:undefined,quickActions:undefined})};
    for(const r of bucket.rows) removed.add(r);
    if(loaded&&!movedAt) replacements.set(loaded,projected);
    else virtual.push(projected);
  }
  const out=raw.flatMap(r=>replacements.has(r)?[replacements.get(r)!]:removed.has(r)?[]:[r]);
  for(const row of virtual){
    const target=out.findIndex(m=>row.archiveRow||row.chatVersionDisplayAt ? Number.isFinite(m.at)&&m.at>(row.at||0) : Number.isSafeInteger(m.seq)&&m.seq>row.seq);
    if(target<0)out.push(row);else out.splice(target,0,row);
  }
  return out as T[];
}
