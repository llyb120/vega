import type { Message, Store } from "./store";
import type { Task } from "./employee";
import { chatVersionKey, chatVersionKind, chatVersionPeer, finalChatNoticeBody, withLegacyVersionAliases } from "../../shared/chat-version-cards";
import { deliveryVersionTaskId, isFinalDeliveryVersionStatus } from "../../shared/delivery-version-history";
import { legacyUnderstandingNoticeId, requirementNoticeVersion } from "./requirement-alignment";
import { retiredContext } from "./retired-task-history";
import { readPublishedReportReceipt } from "./delivery-versions";
import { EMPTY_DELIVERY_RECEIPT } from "../../shared/task-delivery.js";
import { deliveryMarkerHeading } from "../../shared/delivery-receipt-marker";

/**
 * Only for an authorized conversation display page. A peer must be a real row
 * of this exact conversation (or a subset explicitly supplied by the archive /
 * topic authorization path). Manifest-only entries are safe links to previously
 * published immutable final versions in the precise same report lineage.
 * No raw worker messages or hidden requirement history is returned.
 */
export async function chatVersionIndex(store:Store, session:string, selected:readonly Readonly<Message>[], scoped?:readonly Readonly<Message>[],allowedSeqs?:ReadonlySet<number>) {
  const candidate=(r:Readonly<Message>) => !!chatVersionKind(r) || r.role==="assistant" && !!r.taskNoticeId &&
    !r.stepOutput && r.progress && /^\*\*需求理解 · V\d+\*\*/.test(r.text||"");
  const ids=[...new Set(selected.filter(candidate).map(deliveryVersionTaskId).filter(Boolean))];
  if(!ids.length)return selected.map(r=>({...r}));
  const [found,peers]=await Promise.all([store.employeeTasksByIds(ids),scoped
    ? Promise.resolve(scoped.filter(r=>ids.includes(deliveryVersionTaskId(r))&&candidate(r)))
    : store.chatVersionNotices(session,ids)]);
  const dialog=await store.session(session).catch(()=>undefined);
  const generations=new Map<string,string|undefined>();
  const allowedTask=(row:Readonly<Message>)=>{
    const hit=found.get(deliveryVersionTaskId(row));
    const employee=row.author?.kind==="employee"?row.author.id:dialog?.employeeId;
    return hit && employee===hit.employee ? hit : undefined;
  };
  for(const hit of found.values()){
    const task=hit.task as Task;
    if(task.workSession&&task.requirementHistory?.length)generations.set(task.id,(await retiredContext(store,task.workSession))?.generation);
  }
  // Owner-only provisional snapshots can never become a shared or group
  // peer merely because another row references the same report lineage.
  const versionVisible=(v?:NonNullable<Task["deliveryVersions"]>[number])=>!v?.ownerOnly||
    (!!dialog&&!dialog.groupId&&!dialog.taskId&&(dialog.botUserId||dialog.ownerId)===v.ownerOnly);
  function normalize(r:Readonly<Message>):Message|undefined{
    const row={...r};
    const hit=allowedTask(row);
    if(!hit)return row;
    const task=hit.task as Task;
    // Compute an exact older alignment notice id only for a known current
    // frame with no retired generation ambiguity. Old mixed artefacts stay.
    if(!row.requirementNoticeVersion&&!row.deliveryVersion&&!row.stepOutput&&row.progress&&row.taskNoticeId&&
       !generations.get(task.id)&&/^\*\*需求理解 · V\d+\*\*/.test(row.text||"")){
      const version=task.requirementHistory?.find(v=>!v.question&&legacyUnderstandingNoticeId(hit.employee,task,v)===row.taskNoticeId);
      if(version)row.requirementNoticeVersion=requirementNoticeVersion(hit.employee,task,version);
    }
    let v=row.deliveryVersion;
    // A persisted version id + number can inherit its exact host manifest
    // lineage after upgrade, unlike guessing a family from the task id.
    const bound=v&&task.deliveryVersions?.find(m=>m.id===v!.id);
    if(!versionVisible(bound))return;
    const exact=bound?.number===v?.number?bound:undefined;
    if(v&&exact){
      v=row.deliveryVersion={...v,...(!v.revisionFamily&&exact.revisionFamily&&{revisionFamily:exact.revisionFamily}),
        ...(exact.status===v.status&&exact.deliveryReviewReason?.length&&{deliveryReviewReason:exact.deliveryReviewReason}),
        ...(exact.status===v.status&&exact.hostAcceptance&&{hostAcceptance:exact.hostAcceptance}),
        ...(exact.verificationVideos?.length&&{verificationVideos:exact.verificationVideos})};
    }
    if(row.deliveryVersionHistory){
      const hadHistory=row.deliveryVersionHistory.length>0;
      row.deliveryVersionHistory=row.deliveryVersionHistory.flatMap(entry=>{
        const attached=task.deliveryVersions?.find(m=>m.id===entry.id);
        if(!versionVisible(attached))return [];
        const own=attached?.number===entry.number?attached:undefined;
        return [{...entry,...(!entry.revisionFamily&&own?.revisionFamily&&{revisionFamily:own.revisionFamily}),
          ...(own?.status===entry.status&&own.deliveryReviewReason?.length&&{deliveryReviewReason:own.deliveryReviewReason}),
          ...(own?.status===entry.status&&own.hostAcceptance&&{hostAcceptance:own.hostAcceptance}),
          ...(own?.verificationVideos?.length&&{verificationVideos:own.verificationVideos})}];
      });
      if(!v&&hadHistory&&!row.deliveryVersionHistory.length)return;
    }
    if(v?.revisionFamily && (task.chatSource?.session===session || task.group?.groupId && task.group.groupId===dialog?.groupId)) {
      // Never expose in-progress versions that were not published to this
      // viewer. Old finalized manifests only improve immutable version links.
      row.chatVersionManifest=task.deliveryVersions?.filter(m=>!m.ownerOnly&&m.number<=v.number&&m.revisionFamily===v.revisionFamily&&
        (m.deliverableId||"default")===(v.deliverableId||"default")&&isFinalDeliveryVersionStatus(m.status))
        .map(({id,number,status,deliverableId,revisionFamily,deliveryReviewReason,verificationVideos,hostAcceptance})=>({id,number,status,deliverableId,revisionFamily,
          ...(deliveryReviewReason?.length&&{deliveryReviewReason}),...(verificationVideos?.length&&{verificationVideos}),...(hostAcceptance&&{hostAcceptance})}));
    }
    return row;
  }
  let normalized=selected.map(normalize).filter((r):r is Message=>!!r);
  const all=new Map<number,Message>();
  for(const row of [...peers.filter(r=>!allowedSeqs||allowedSeqs.has(r.seq!)).map(normalize),...normalized])if(row?.seq)all.set(row.seq,row);
  // Old host-generated empty/opening receipts may improve if the exact
  // immutable published report proves the complete previous excerpt.
  // Enrich only an actual final publication already in this authorized live
  // room; no extra task/draft content in archive-only migration projections.
  // Never change storage, model history, sequence/timestamps or version state.
  if(dialog && !dialog.taskId && !allowedSeqs){
    const ownerChecks=new Map<string,Promise<string|undefined>>();
    const excerpts=new Map<string,Promise<string>>();
    for(const [seq,row] of all){
      const v=row.deliveryVersion, hit=allowedTask(row);
      if(!hit || !v || row.role!=="assistant" || !row.delivery || row.progress || row.error ||
         row.displayText || row.conclusion!=="success" || !row.taskNoticeId ||
         !row.deliveryQuality || row.inlineReport!=="report" ||
         !isFinalDeliveryVersionStatus(v.status))continue;
      const task=hit.task as Task, exact=task.deliveryVersions?.find(x=>x.id===v.id&&x.number===v.number&&x.status===v.status);
      if(!exact || !versionVisible(exact) || !exact.revisionFamily || v.revisionFamily!==exact.revisionFamily ||
         (v.deliverableId||"default")!==(exact.deliverableId||"default"))continue;
      const body=finalChatNoticeBody(row.text||"",v);
      if(!body.startsWith(EMPTY_DELIVERY_RECEIPT+"\n\n")&&!body.startsWith("**正文开头（原文节选）**\n\n"))continue;
      const review=row.deliveryReviewStatus || (["skipped_by_setting","program_validated","skipped_low_risk"].includes(v.status)?v.status as "skipped_by_setting"|"program_validated"|"skipped_low_risk":undefined);
      if(!["full","partial"].includes(row.deliveryQuality) || !body.endsWith("\n\n**"+deliveryMarkerHeading(row.deliveryQuality,review)+"**"))continue;
      if(dialog.groupId){
        if(task.group?.groupId!==dialog.groupId)continue;
      }else{
        if(dialog.employeeId!==hit.employee)continue;
        let owner=ownerChecks.get(hit.employee);
        if(!owner){owner=store.archiveOwnerId(["employees",hit.employee]).catch(()=>undefined);ownerChecks.set(hit.employee,owner);}
        if(!dialog.ownerId || await owner!==dialog.ownerId)continue;
      }
      // Only a persisted host notice can use this projection. Normalized refs
      // may acquire missing old family metadata, never a conflicting lineage.
      const original=await store.clientMessage(session,"$task-notice",row.taskNoticeId).catch(()=>undefined);
      if(!original || original.seq!==seq || original.text!==row.text || original.role!=="assistant" ||
         !original.delivery || original.conclusion!=="success" || original.inlineReport!=="report" ||
         original.deliveryVersion?.id!==v.id || original.deliveryVersion.number!==v.number ||
         original.deliveryVersion.status!==v.status ||
         (original.deliveryVersion.revisionFamily&&original.deliveryVersion.revisionFamily!==exact.revisionFamily) ||
         (original.deliveryVersion.deliverableId||"default")!==(exact.deliverableId||"default"))continue;
      const receiptKey=JSON.stringify([v.id,body]);
      let receipt=excerpts.get(receiptKey);
      if(!receipt){
        receipt=readPublishedReportReceipt(store,hit.employee,task,v.id,dialog.groupId?undefined:dialog.botUserId||dialog.ownerId,body).catch(()=> "");
        excerpts.set(receiptKey,receipt);
      }
      const text=await receipt;
      if(text)all.set(seq,{...row,text:(row.text||"").slice(0,(row.text||"").length-body.length)+text});
    }
    normalized=normalized.map(row=>row.seq&&all.get(row.seq)||row);
  }
  const byKey=new Map<string,NonNullable<ReturnType<typeof chatVersionPeer>>[]>();
  const aliased=withLegacyVersionAliases([...all.values()]);
  const aliases=new Map(aliased.map(row=>[row.seq,row.chatVersionAlias]));
  normalized=normalized.map(row=>aliases.get(row.seq)?{...row,chatVersionAlias:aliases.get(row.seq)}:row);
  for(const row of aliased){
    const key=chatVersionKey(row), peer=chatVersionPeer(row);
    if(!key||!peer)continue;
    if(row.chatVersionManifest)peer.chatVersionManifest=row.chatVersionManifest;
    const list=byKey.get(key)||[];list.push(peer);byKey.set(key,list);
  }
  // Attach only once per family per page to avoid a quadratic repeated payload.
  const attached=new Set<string>();
  for(const row of [...normalized].reverse()){
    const key=chatVersionKey(row);
    if(key&&!attached.has(key)){
      attached.add(key);
      const group=byKey.get(key);
      if(group?.length)row.chatVersionPeers=group;
    }
  }
  return normalized;
}
