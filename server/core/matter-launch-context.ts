import type { Store } from "./store";
import type { Task } from "./employee";
import { registeredMatter } from "./matters";
import { matterReportOrigin } from "./matter-outcomes";
import { publishedLaunchHistory } from "./delivery-versions";
import { canUseHistoryDialog } from "./bot-sharing";
import { FRAME_REFERENCE_RULE } from "./frame-evidence";
import { clip } from "./util";

function ordinary(task:Task) {
  return !!task.matterId&&!task.group&&!task.rsi&&!task.novaVerify&&!task.silent&&
    !task.schedule&&!task.scheduleTemplateId&&!task.spawnedFromScheduleTemplateId;
}

/**
 * A new ordinary, explicitly related execution needs the preceding result,
 * not every historical request, plan, tool result or sibling. This is only a
 * read-only launch context; no authority, filesystem grants, plan, evidence or
 * executor state is inherited. A rich/ambiguous case uses the existing path.
 */
export async function compactMatterLaunch(store:Store,employee:string,owner:string,task:Task) {
  if(!ordinary(task)||task.workKind!=="general"||task.profile!=="lightweight"||
    task.retryOf||task.routing?.locked||task.codingDesign||task.artifactSourceIds?.length||
    (task.attachments?.images?.length||task.attachments?.files?.length)||task.supplementPending||task.execution?.ownerId&&task.execution.ownerId!==owner)return;
  const sourceId=task.parentId?(task.edgeKind==="follow_up"?task.parentId:undefined):task.businessParentId;
  if(!sourceId||sourceId===task.id)return;
  const matter=await registeredMatter(store,employee,owner,task);
  if(!matter)return;
  const actor=matter.scope.actorId,dialog=matter.scope.dialogId;
  if(matter.scope.kind==="dm"){
    if(!dialog||task.chatSource?.session!==dialog)return;
    const s=await store.session(dialog).catch(()=>undefined);
    if(!s||s.employeeId!==employee||s.ownerId!==owner||s.taskId||s.groupId||s.phaseRole||(s.botUserId||s.ownerId)!==actor)return;
  }
  if(actor!==owner&&(!matter.scope.dialogId||!await canUseHistoryDialog(store,employee,actor,matter.scope.dialogId)))return;
  const entry=await store.employeeTask(sourceId),source=entry?.task as Task|undefined;
  if(!source||entry!.employee!==employee||!ordinary(source)||source.status!=="done"||source.createdAt>task.createdAt||
    source.artifactReviews?.length||source.deliverableFiles?.length||source.preview||source.stepOutputs?.some((s:{files?:unknown[];preview?:unknown})=>s.files?.length||s.preview)||
    source.execution?.ownerId&&source.execution.ownerId!==owner||source.workKind==="coding"||source.gitSnapshots&&Object.keys(source.gitSnapshots).length||
    (task.chainId&&source.chainId!==task.chainId))return;
  const sourceMatter=await registeredMatter(store,employee,owner,source);
  if(sourceMatter?.id!==matter.id||matter.scope.kind==="dm"&&source.chatSource?.session!==dialog)return;
  // Ancestor annotations and Git baselines have additional semantics; if
  // present, preserve the existing rich and source-specific launch behavior.
  if(task.chainId&&await store.chainNeedsRichLaunch(employee,task.chainId))return;
  // Same-owner short former requests remain available without truncating
  // their requirements. A shared participant is given only the public frozen
  // publication, as in the existing restricted history path.
  const previousRequest=actor===owner&&typeof source.text==="string"?source.text.trim():"";
  if(previousRequest.length>800)return;
  const frozen=await publishedLaunchHistory(store,employee,source);
  if(!frozen||!frozen.text||frozen.hasAttachments)return;
  const version=source.deliveryVersions?.at(-1);
  if(!version||version.id!==frozen.version)return;
  const origin=await matterReportOrigin(store,employee,matter,source,version.id);
  if(actor!==owner&&!await canUseHistoryDialog(store,employee,actor,matter.scope.dialogId))return;
  // Older snapshots without a real publication release retain the established
  // explicitly historical lookup. Never turn a missing index into proof.
  if(origin==="unrecorded")return;
  // A real release may belong to a prior membership incarnation. Do not load
  // the old result as this matter's context (or fall through to the whole
  // execution chain). The user may still ask to read the authorized original.
  if(origin!=="same")return {source,text:"\n[前序任务历史参考] 此版没有可确认的当前事项发表归属，不是本事项结论，不得沿用其结果、限制或证据。仅在当前请求确需旧版时，按实际授权使用 employee_task_inspect(taskId="+JSON.stringify(source.id)+", section=deliverable, publicationVersion="+JSON.stringify(version.id)+") 查阅原文。 "+FRAME_REFERENCE_RULE};
  const previousResult=frozen.text;
  return {source,text:"\n[同一事项 · 前次正式交付]（只读历史参考，并非本帧证据） "+FRAME_REFERENCE_RULE+"\n"+
    JSON.stringify({taskId:source.id,version:frozen.version,title:clip(source.title||"前次交付",80),
      status:version.status,...((source.deliveryQuality==="partial"||source.hadApprovedPartial||["host_partial","unverified"].includes(version.status))&&{hasUnverifiedParts:true}),...(previousRequest&&{previousRequest}),previousResult,...(frozen.excerptOnly&&frozen.lead&&{publishedSummaryOnly:true}),
      ...(frozen.limits.length&&{previousLimits:frozen.limits}),...(frozen.publicationNotes&&{publicationNotes:frozen.publicationNotes}),
      ...(frozen.unconfirmedLimits&&{unconfirmedLimits:"未能确认本版全部限制，不得据此假定其不存在。"}),
      ...(frozen.needsFullVersionRead&&{needsFullVersionRead:true,publicationOpeningExcerpt:frozen.initialPublicationExcerpt,publicationOpeningNote:"仅真实原文开头节选，并非结论",sourcePublicationChars:frozen.publicationChars})})+
    "\n如需要旧稿的完整细节或其他前序材料，按实际问题使用 employee_task_inspect(taskId="+JSON.stringify(source.id)+", section=deliverable, publicationVersion="+JSON.stringify(frozen.version)+")（按 offset/limit 跳读，查末尾可传 tail=true，续读用返回的 publicationCursor）；不要重复执行历史操作，依据本轮实际范围完成和验证。"};
}
