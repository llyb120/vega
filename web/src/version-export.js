// Immutable publication export for the normal chat and task report shortcuts.
import { deliveryView } from "./task-result-format.js";
import { reportReadingModel, staticReading, reportLocationNotice } from "./report-reading.js";
import { isFinalDeliveryVersionStatus } from "../../shared/delivery-version-history";
import { deliveryAnswer,withoutCaveats } from "../../shared/task-delivery.js";
export async function readFrozenVersion(api,path,version,signal) {
  if(!api||!path||!version?.id)throw Error("当前无法读取所选版本。");
  const id=version.id,digest=version.hostAcceptance?.digest;
  const d=await api(path,"GET",undefined,{signal});
  if(signal?.aborted)throw Error("所选版本已变化。");
  if(d?.id!==id||typeof d.text!=="string"||digest&&digest!==d.hostAcceptance?.digest)
    throw Error("所选版本已变化或不可读取，请重新打开报告。");
  return d;
}
// Capture the separate validation fields synchronously, only from the accepted
// task with this exact host identity. Never use a newer task's result or the
// chat receipt as the publication. Snapshot text already holds its attachments.
export function matchesAcceptedPublication(task,version) {
  const digest=version?.hostAcceptance?.digest;
  if(!task||task.status!=="done"||!digest||task.hostAcceptance?.digest!==digest)return false;
  const matches=(task.deliveryVersions||[]).filter(v=>v.hostAcceptance?.digest===digest&&isFinalDeliveryVersionStatus(v.status));
  return matches.length===1&&matches[0].id===version.id;
}
export function captureFrozenAppendix(task,version) {
  if(!matchesAcceptedPublication(task,version))return;
  const v=deliveryView(task);
  return {validation:v.sections.evidenceRaw,partial:v.partial,caveats:[...v.caveats]};
}
// A separately fetched detail is allowed to contribute only its explicitly
// saved completion and restrictions, never its result/body or inferred
// sections from a possibly different live report. Shared projections may omit
// employee/group identifiers; the authorized route is the primary scope.
export function captureFreshFrozenAppendix(task,version,{employeeId,taskId,groupId}={}) {
  if(!taskId||!employeeId||task?.id!==taskId||task.reportOmitted||
    task.employeeId&&task.employeeId!==employeeId||
    task.group?.groupId&&task.group.groupId!==groupId||
    !matchesAcceptedPublication(task,version))return;
  const {partial,caveats}=deliveryAnswer(task);
  const completion=typeof task.completion==="string"?task.completion.replace(/\r\n?/g,"\n").trim():"";
  return {validation:withoutCaveats(completion,caveats),partial,caveats};
}
function wholeBlockPresent(body,part) {
  if(!part)return true;
  const at=body.indexOf(part);
  return at>=0&&(!at||/[\r\n]/.test(body[at-1]))&&(at+part.length===body.length||/[\r\n]/.test(body[at+part.length]));
}
export function frozenVersionDocument(detail,version,appendix,notice) {
  const markdown=detail.text;
  const expected=version?.hostAcceptance?.digest;
  const reading=expected&&expected===detail.hostAcceptance?.digest?staticReading(reportReadingModel(detail,version.id),markdown):undefined;
  const extra=[];
  if(notice)extra.push(notice);
  if(appendix?.partial)extra.push("### 部分交付");
  const caveats=appendix?.caveats?.filter(line=>!wholeBlockPresent(markdown,"- "+line)&&!wholeBlockPresent(markdown,line));
  if(caveats?.length)extra.push("### 注意事项与未验证项\n\n"+caveats.map(line=>"- "+line).join("\n"));
  if(appendix?.validation&&!wholeBlockPresent(markdown,appendix.validation))extra.push("### 验证证据\n\n"+appendix.validation);
  // The original Markdown, including its snapshot attachment manifest, remains
  // untouched. References are indexed against it, never against the appendix.
  return {markdown,reading,appendix:extra.join("\n\n"),
    referenceNotice:expected&&expected===detail.hostAcceptance?.digest&&reportLocationNotice(detail,version.id)||(!reading?.sources?.length?"本版未留存可显示的结论级依据编号；报告所列来源仍按正文显示（未核实）。":undefined)};
}
