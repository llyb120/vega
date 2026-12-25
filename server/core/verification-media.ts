import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { Store, Session, BlobStreamSource } from "./store";
import type { FileRef } from "./attachments";
import type { Task } from "./employee";
import { PARTIAL_OFFER_KIND, UNVERIFIED_DRAFT_KIND, type ReviewedPartial, type UnverifiedDraftOffer } from "./partial-delivery";
import { ATTACHMENT_BYTES, ATTACHMENTS_BYTES } from "./attachments";
import { scopedFramePhase } from "./frame-evidence";
import { retiredContext, deliveryOwnerBinding, RETIRED_TASK_HISTORY } from "./retired-task-history";
import { sniffVideoBytes } from "./media";
import { VIDEO_PREFIX_BYTES } from "../../shared/transport-stream.js";
import { assert } from "./util";
import { verificationVideoAnchors, verificationVideoDigest, type VerificationMedia } from "../../shared/verification-media";

export type PublicationFile = {name:string;data:Buffer;reviewPath?:string;verificationMedia?:VerificationMedia};
type ExportedVideo = {url:string;durationSec:number;clips:number;captioned?:boolean};
type Scope = { employee:string; task:string; owner:string; group?:string; root:string; generation?:string; frame:string };
type Source = Scope & { source:string; sourceGeneration?:string; phaseSeq?:number; phaseCallId?:string };
type Receipt = Source & VerificationMedia & { clipIds:string[]; at:number };
const KIND = "verification-media-receipt";
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const key = (frame:string,url:string) => hash(JSON.stringify([frame,url]));
const phaseAllowed = (session:Session) => session.phaseRole === "browser_agent" || session.phaseRole === "ui_polish_agent";

async function frameScope(store:Store,employee:string,task:Task):Promise<Scope|undefined> {
  if (!task.workSession || task.novaVerify || await store.object(RETIRED_TASK_HISTORY,task.id)) return;
  const root=await store.session(task.workSession).catch(()=>undefined);
  const cut=await retiredContext(store,task.workSession);
  if (!root || cut?.whole || root.phaseRole || root.phaseParent || root.stageSource || root.employeeId!==employee || root.taskId!==task.id || !root.ownerId) return;
  const group=task.group?.groupId;
  if ((root.taskGroupId || root.groupId) !== group) return;
  const generation=cut?.generation;
  const frame=hash(JSON.stringify([employee,task.id,deliveryOwnerBinding(task.owner?.token),root.ownerId,group,root.id,generation,task.runSeq,task.cycleBoundaryAt,task.cycleBoundarySeq]));
  return {employee,task:task.id,owner:root.ownerId,group,root:root.id,generation,frame};
}
async function sourceScope(store:Store,task:Task,scope:Scope,sourceId:string,record?:Pick<Source,"phaseSeq"|"phaseCallId">):Promise<Source|undefined> {
  const source=await store.session(sourceId).catch(()=>undefined);
  const root=await store.session(scope.root).catch(()=>undefined);
  if(!source||!root||source.ownerId!==scope.owner||source.employeeId!==scope.employee||source.taskId!==scope.task)return;
  const cut=await retiredContext(store,source.id);
  if(cut?.whole)return;
  if(source.id===root.id)return {...scope,source:source.id,sourceGeneration:cut?.generation};
  if(!phaseAllowed(source)||!scopedFramePhase(root,source))return;
  const seq=record?.phaseSeq??source.phaseSeq,call=record?.phaseCallId??source.phaseCallId;
  const boundary=Math.max(task.cycleBoundarySeq||0,root.checkpointSeq||0);
  // A retained export may come from an earlier *current-frame* run of a
  // resumed expert; never accept a pre-cycle or foreign run.
  if(!Number.isSafeInteger(seq)||seq!<=boundary||!call||
    !source.phaseRuns?.some(run=>run.seq===seq&&run.callId===call))return;
  return {...scope,source:source.id,sourceGeneration:cut?.generation,phaseSeq:seq,phaseCallId:call};
}
/** Capture before encoding, then compare again after encoding. */
export async function captureVerificationSource(store:Store,session:Session):Promise<Source|undefined> {
  if(!session.taskId||!session.employeeId)return;
  const row=await store.employeeTask(session.taskId);
  if(!row||row.employee!==session.employeeId)return;
  const scope=await frameScope(store,row.employee,row.task);
  return scope&&await sourceScope(store,row.task,scope,session.id);
}
const canonical=(store:Store,scope:Scope,digest:string)=>store.files.url(join(store.files.task(scope.employee,scope.task),"media","verification-"+digest+".mp4"));
async function rawMovie(store:Store,scope:Scope,url:string) {
  const digest=verificationVideoDigest(url);
  assert(digest&&url===canonical(store,scope,digest),"仅支持当前任务的完整验证视频 URL");
  const path=join(store.files.task(scope.employee,scope.task),"media","verification-"+digest+".mp4");
  const info=await lstat(path);
  assert(info.isFile()&&info.size>0&&info.size<=ATTACHMENT_BYTES&&await realpath(path)===path,"验证视频归档不可用");
  const data=await readFile(path);
  assert(data.length===info.size&&hash(data)===digest&&sniffVideoBytes(data.subarray(0,VIDEO_PREFIX_BYTES))==="video/mp4","验证视频字节、格式或 SHA256 已变化");
  return {digest,data};
}
export async function registerVerificationVideo(store:Store,session:Session,before:Source|undefined,video:ExportedVideo,clips:string[]) {
  if(!session.taskId)return;
  assert(before,"当前任务帧或专家来源不可用，未登记验证视频");
  const after=await captureVerificationSource(store,session);
  assert(after&&JSON.stringify(after)===JSON.stringify(before),"视频编码期间任务帧已变化，未登记验证视频");
  assert(Array.isArray(clips)&&clips.length===video.clips&&new Set(clips).size===clips.length&&clips.length>0&&clips.length<=64&&clips.every(id=>/^clip-[\w-]{1,64}$/.test(id))&&Number.isFinite(video.durationSec)&&video.durationSec>0,"验证视频缺少真实录像标识");
  const {digest,data}=await rawMovie(store,after,video.url);
  const receipt:Receipt={...after,sourceUrl:video.url,digest,size:data.length,durationSec:video.durationSec,...(video.captioned!==undefined&&{captioned:video.captioned}),clipIds:[...clips],at:Date.now()};
  await store.transaction(async()=>{
    const live=await captureVerificationSource(store,session);
    assert(live&&JSON.stringify(live)===JSON.stringify(after),"验证视频登记时任务帧已变化");
    // Same bytes in the same frame may be explicitly used by several
    // independent publications. Keep the first exact provenance record.
    const id=key(after.frame,video.url);
    if(!await store.object<Receipt>(KIND,id))await store.save(KIND,id,receipt);
  });
}
function publicMedia(receipt:Receipt):VerificationMedia {
  const {sourceUrl,digest,size,frame,durationSec,captioned}=receipt;
  return {sourceUrl,digest,size,frame,durationSec,...(captioned!==undefined&&{captioned})};
}
function matchesAsset(asset:VerificationMedia,scope:Scope,bytes?:Buffer) {
  return asset.frame===scope.frame&&asset.sourceUrl==="/api/files/employees/"+encodeURIComponent(scope.employee)+"/"+encodeURIComponent(scope.task)+"/media/verification-"+asset.digest+".mp4"&&verificationVideoDigest(asset.sourceUrl)===asset.digest&&
    Number.isSafeInteger(asset.size)&&asset.size>0&&asset.size<=ATTACHMENT_BYTES&&
    Number.isFinite(asset.durationSec)&&asset.durationSec>0&&
    (!bytes||bytes.length===asset.size&&hash(bytes)===asset.digest&&sniffVideoBytes(bytes.subarray(0,VIDEO_PREFIX_BYTES))==="video/mp4");
}
export async function registeredVerificationAttachment(store:Store,employee:string,task:Task,url:string):Promise<PublicationFile> {
  const scope=await frameScope(store,employee,task);
  assert(scope&&verificationVideoDigest(url),"仅支持当前任务帧已登记的真实验证视频");
  const receipt=await store.object<Receipt>(KIND,key(scope.frame,url));
  assert(receipt&&receipt.sourceUrl===url&&matchesAsset(receipt,scope)&&
    receipt.employee===scope.employee&&receipt.task===scope.task&&receipt.root===scope.root&&receipt.owner===scope.owner&&receipt.group===scope.group&&receipt.generation===scope.generation&&receipt.clipIds.length>0,"没有属于本任务帧的真实视频回执；请勿猜测或引用其他任务影片");
  const source=await sourceScope(store,task,scope,receipt.source,receipt);
  assert(source&&source.sourceGeneration===receipt.sourceGeneration,"视频来源专家已失效或不属于当前帧");
  let data:Buffer;
  try { data=(await rawMovie(store,scope,url)).data; }
  catch(error:any){
    if(error?.code!=="ENOENT")throw error;
    // The already published immutable stage copy can supply the same movie
    // after raw capture cleanup. Never recover from a different task/frame,
    // a changed source digest, or a guessed filename.
    const saved=(task.stepOutputs||[]).flatMap((output:any)=>output.files||[]).find((file:FileRef)=>
      file.url&&JSON.stringify(file.verificationMedia)===JSON.stringify(publicMedia(receipt))&&file.size===receipt.size);
    const parsed=saved?.url&&store.files.parseUrl(saved.url);
    assert(parsed&&parsed.parts[0]==="employees"&&parsed.parts[1]===employee&&parsed.parts[2]===task.id&&parsed.parts[3]==="deliverables","原始验证视频与当前帧已提交的归档均不可用");
    const source=await store.resolveArchiveFileSource(parsed.path,scope.owner);
    assert(source&&source.size===receipt.size,"验证视频的已交付归档不可用");
    data=source.kind==="local"?await readFile(source.path):Buffer.from(await source.cloud.fs.readFile(source.path));
  }
  assert(matchesAsset(receipt,scope,data),"验证视频已变化");
  return {name:"verification-"+receipt.digest+".mp4",data,verificationMedia:publicMedia(receipt)};
}

/** At publication, bind only explicit body anchors or verified explicit file
 * refs. Ordinary .mp4 files are not evidence. Inherited assets were already
 * byte-verified by the current-frame artifact revision reader. */
export async function bindPublicationMedia(store:Store,employee:string,task:Task,body:string,files:PublicationFile[]=[],retained:FileRef[]=[],dropped:string[]=[]) {
  const anchors=[...new Set(verificationVideoAnchors(body))];
  if(!anchors.length&&!files.some(f=>f.verificationMedia)&&!retained.some(f=>f.verificationMedia))return files;
  const scope=await frameScope(store,employee,task);
  assert(scope,"当前任务帧不可用，未提交验证视频");
  // Even prepared byte buffers must correspond to a real host receipt. An
  // inherited archive need not reread the raw movie, but must have provenance.
  for(const asset of [...files,...retained].flatMap(f=>f.verificationMedia?[f.verificationMedia]:[])){
    const receipt=await store.object<Receipt>(KIND,key(scope.frame,asset.sourceUrl));
    assert(receipt&&receipt.employee===scope.employee&&receipt.task===scope.task&&receipt.owner===scope.owner&&receipt.group===scope.group&&
      JSON.stringify(publicMedia(receipt))===JSON.stringify(asset),"视频附件没有匹配的真实宿主回执");
  }
  const out:PublicationFile[]=[];
  const available=new Map<string,VerificationMedia>();
  const byDigest=new Map<string,number>();
  for(const f of retained)if(f.verificationMedia){
    assert(matchesAsset(f.verificationMedia,scope)&&f.size===f.verificationMedia.size,"继承的视频不属于当前任务帧");
    available.set(f.verificationMedia.sourceUrl,f.verificationMedia);
  }
  const add=(file:PublicationFile)=>{
    const media=file.verificationMedia;
    if(media){
      assert(matchesAsset(media,scope,file.data),"验证视频附件的字节或任务帧无效");
      available.set(media.sourceUrl,media);
      if(retained.some(f=>f.verificationMedia?.digest===media.digest))return;
      const existing=byDigest.get(media.digest);
      if(existing!==undefined){out[existing]={...file,name:"verification-"+media.digest+".mp4"};return;}
      byDigest.set(media.digest,out.length);
      out.push({...file,name:"verification-"+media.digest+".mp4"});return;
    }
    const digest=hash(file.data);
    const existing=byDigest.get(digest);
    if(existing!==undefined&&out[existing].verificationMedia)return;
    if(existing===undefined)byDigest.set(digest,out.length);out.push(file);
  };
  for(const file of files)add(file);
  for(const source of anchors){
    assert(verificationVideoDigest(source),"正文视频必须使用真实验证视频的完整 URL（![视频：说明](URL)）");
    assert(!dropped.includes("verification-"+verificationVideoDigest(source)+".mp4"),"正文仍引用已选择删除的视频，请先明确移除对应视频锚点");
    if(available.has(source))continue;
    add(await registeredVerificationAttachment(store,employee,task,source));
  }
  // Preserve normal attachment duplicates unless one of them is a verified
  // media identity; dedupe only those exact movie bytes.
  const result=out.filter(f=>f.verificationMedia||!available.size||![...available.values()].some(m=>m.digest===hash(f.data)));
  assert(result.length+retained.length<=16&&result.reduce((n,f)=>n+f.data.length,0)+retained.reduce((n,f)=>n+f.size,0)<=ATTACHMENTS_BYTES,"验证视频使产物附件超过 16 个或 64MiB 上限");
  return result;
}
export function verifiedVideoBuffer(media:VerificationMedia|undefined,data:Buffer):BlobStreamSource|undefined {
  if(!media||verificationVideoDigest(media.sourceUrl)!==media.digest||data.length!==media.size||data.length>ATTACHMENT_BYTES||hash(data)!==media.digest||sniffVideoBytes(data.subarray(0,VIDEO_PREFIX_BYTES))!=="video/mp4")return;
  return {kind:"buffer",data,mime:"video/mp4",size:data.length};
}

/** Resolve an exact committed file identity for an authenticated archive
 * request. The caller already checks current BOT/group membership. This
 * does not grant access to unsubmitted raw media or unrelated files. */
export async function committedArchiveMedia(store:Store,parts:string[]):Promise<VerificationMedia|undefined>{
  if(parts.length!==6||parts[0]!=="employees"||parts[3]!=="deliverables")return;
  const row=await store.employeeTask(parts[2]);
  if(!row||row.employee!==parts[1]||await store.object(RETIRED_TASK_HISTORY,parts[2]))return;
  const task=row.task as Task;
  const url="/api/files/"+parts.map(encodeURIComponent).join("/");
  const files:FileRef[]=[...(task.deliverableFiles||[]),...(task.stepOutputs||[]).flatMap((o:any)=>o.files||[])];
  if(task.unverifiedDraftVersion){
    const offer=await store.object<UnverifiedDraftOffer>(UNVERIFIED_DRAFT_KIND,task.id);
    if(offer?.employeeId===parts[1]&&offer.taskId===task.id&&offer.version===task.unverifiedDraftVersion)files.push(...offer.files);
  }
  if(task.partialOfferVersion){
    const offer=await store.object<ReviewedPartial>(PARTIAL_OFFER_KIND,task.id);
    if(offer?.employeeId===parts[1]&&offer.taskId===task.id&&offer.version===task.partialOfferVersion)files.push(...offer.files);
  }
  const match=files.find(f=>f.url===url&&f.verificationMedia&&
    f.verificationMedia.sourceUrl.startsWith("/api/files/employees/"+encodeURIComponent(parts[1])+"/"+encodeURIComponent(parts[2])+"/media/")&&
    f.verificationMedia.size===f.size&&f.name===parts[5]&&f.name==="verification-"+f.verificationMedia.digest+".mp4");
  return match?.verificationMedia;
}
