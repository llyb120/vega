import { deliveryReviewLabel, type DeliveryReviewStatus } from "./delivery-review-mode";

/** This wording is an existing host/UI convention, not an execution receipt. */
export function deliveryMarkerHeading(quality: "full" | "partial", review?: DeliveryReviewStatus) {
  const label=deliveryReviewLabel(review);
  return (quality === "partial" ? "部分交付" : "已交付") +
    (label ? (review === "skipped_by_setting" ? "·" : " · ") + label : "");
}
const terminalReview = [undefined,"skipped_by_setting","program_validated","skipped_low_risk","host_checked","host_partial"] as const;
const terminalMarkers = new Set(["full","partial"].flatMap(q=>terminalReview.map(s=>deliveryMarkerHeading(q as "full"|"partial",s))));
// Some older chat clients used these compact adaptive labels.
for(const q of ["已交付","部分交付"]) terminalMarkers.add(q+"·程序校验");
type Row = Record<string,any>;
function exactHostTail(row:Row) {
  if(row.role!=="assistant" || row.delivery!==true || row.error || row.progress ||
    !["full","partial"].includes(row.deliveryQuality) || row.tasks?.length!==1 || row.tasks[0]?.status!=="done")return;
  const text=String(row.text||"");
  const tail="\n\n**"+deliveryMarkerHeading(row.deliveryQuality,row.deliveryReviewStatus)+"**";
  if(text.endsWith(tail)&&text.length>tail.length)return text.slice(0,-tail.length);
}
/** Called only from the host's final publication path, never from model JSON. */
export function markHostDeliveryTail<T extends Row>(row:T):T {
  return exactHostTail(row)!==undefined ? {...row,hostDeliveryTailV1:true} : row;
}
/** New host-stamped rows only. Older stored prompt prefixes are byte-for-byte
 * unchanged. Keep the exact original receipt for UI, export, replay and quotes. */
export function modelDeliveryTail<T extends Row>(row:T):T {
  if(row.hostDeliveryTailV1!==true||!row.taskNoticeId)return row;
  const text=exactHostTail(row);
  return text===undefined?row:{...row,text};
}
function insideFence(body:string) {
  let fence:{char:string;length:number}|undefined;
  for(const line of body.split(/\r?\n/)){
    const match=/^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if(!match)continue;
    const token=match[1];
    if(fence){if(token[0]===fence.char&&token.length>=fence.length&&!match[2].trim())fence=undefined;}
    else fence={char:token[0],length:token.length};
  }
  return !!fence;
}
/** Presentation only: suppress one exact isolated, decorative machine suffix
 * on a normal assistant reply. No guessing from contents, task identity/status,
 * dates or model. Preserve authored inline mentions, explicit quotes, examples,
 * fenced code and the full underlying row (including copy/export). */
export function ordinaryDeliveryBody(row:Row,text:string):string {
  if(row.role!=="assistant" || row.delivery || row.archiveRow?.delivery || row.deliveryVersion || row.chatVersionCard ||
    row.stepOutput || row.archiveRow?.legacyStep || row.notice || row.error || row.progress || row.groupChoice || row.quote || row.taskNoticeId)return text;
  const match=/\r?\n[ \t]*\r?\n\*\*([^\r\n*]+)\*\*[ \t]*(?:\r?\n[ \t]*)*$/.exec(text);
  if(!match||!terminalMarkers.has(match[1]))return text;
  const body=text.slice(0,match.index);
  if(!body.trim()||insideFence(body)||/[:：]\s*$/.test(body))return text;
  return body;
}
