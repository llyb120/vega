import type { Message, Store } from "./store";
import type { Task } from "./employee";
import { chatVersionKey, chatVersionKind, chatVersionPeer, withLegacyVersionAliases } from "../../shared/chat-version-cards";
import { deliveryVersionTaskId, isFinalDeliveryVersionStatus } from "../../shared/delivery-version-history";
import { legacyUnderstandingNoticeId, requirementNoticeVersion } from "./requirement-alignment";
import { retiredContext } from "./retired-task-history";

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
  function normalize(r:Readonly<Message>):Message{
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
    const exact=v&&task.deliveryVersions?.find(m=>m.id===v!.id&&m.number===v!.number);
    if(v&&!v.revisionFamily&&exact?.revisionFamily){
      v=row.deliveryVersion={...v,revisionFamily:exact.revisionFamily};
      if(row.deliveryVersionHistory)row.deliveryVersionHistory=row.deliveryVersionHistory.map(entry=>{
        const own=task.deliveryVersions?.find(m=>m.id===entry.id&&m.number===entry.number);
        return own?.revisionFamily?{...entry,revisionFamily:own.revisionFamily}:entry;
      });
    }
    if(v?.revisionFamily && (task.chatSource?.session===session || task.group?.groupId && task.group.groupId===dialog?.groupId)) {
      // Never expose in-progress versions that were not published to this
      // viewer. Old finalized manifests only improve immutable version links.
      row.chatVersionManifest=task.deliveryVersions?.filter(m=>m.number<=v.number&&m.revisionFamily===v.revisionFamily&&
        (m.deliverableId||"default")===(v.deliverableId||"default")&&isFinalDeliveryVersionStatus(m.status))
        .map(({id,number,status,deliverableId,revisionFamily})=>({id,number,status,deliverableId,revisionFamily}));
    }
    return row;
  }
  let normalized=selected.map(normalize);
  const all=new Map<number,Message>();
  for(const row of [...peers.filter(r=>!allowedSeqs||allowedSeqs.has(r.seq!)).map(normalize),...normalized])if(row.seq)all.set(row.seq,row);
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
