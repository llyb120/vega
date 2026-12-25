import { verificationVideoAnchors, verificationVideoDigest } from "../../shared/verification-media";
import { deliveryVersionPath } from "./export-meta.js";

/** Explicit publication-level allowlist; raw body URLs never become sources. */
function sourceScope(url) {
  if (!verificationVideoDigest(url)) return;
  const parts=url.split("/");
  if(parts.length!==8||[parts[4],parts[5]].some(p=>!p||p==="."||p===".."||/%2f|%5c/i.test(p)))return;
  return {employee:parts[4], task:parts[5], base:parts.slice(0,6).join("/")};
}
function archivePlayback(source,src,digest) {
  const scope=sourceScope(source);
  if(!scope||verificationVideoDigest(source)!==digest||typeof src!=="string")return false;
  const own=scope.base+"/deliverables/";
  if(src.startsWith(own)){
    const rest=src.slice(own.length);
    return /^[\w-]+\/verification-[a-f0-9]{64}\.mp4\?inline=1$/.test(rest)&&rest.endsWith("verification-"+digest+".mp4?inline=1");
  }
  // Strict same employee/task version route; a group is an additional
  // authorized routing scope, not a replacement for either identity.
  const m=/^\/api\/(?:employees\/([^/?#]+)\/tasks\/([^/?#]+)|groups\/[^/?#]+\/tasks\/([^/?#]+)\/([^/?#]+))\/delivery-versions\/[^/?#]+\/files\/\d+\?inline=1$/.exec(src);
  return !!m&&(m[1]||m[3])===scope.employee&&(m[2]||m[4])===scope.task;
}
export function safeVerificationAssets(assets) {
  const result=new Map();
  for(const a of Array.isArray(assets)?assets:[]){
    if(!a||!archivePlayback(a.sourceUrl,a.src,a.digest)||!Number.isSafeInteger(a.size)||a.size<=0||a.size>25*1024*1024)continue;
    result.set(a.sourceUrl,{ sourceUrl:a.sourceUrl,src:a.src,digest:a.digest,size:a.size });
  }
  return [...result.values()].sort((a,b)=>a.sourceUrl.localeCompare(b.sourceUrl));
}
export function verificationAssetSignature(assets) {
  return JSON.stringify(safeVerificationAssets(assets));
}
export function fileVerificationAssets(files,archiveBase) {
  const base=String(archiveBase||"").replace(/\/+$/,"");
  if(!base)return [];
  return safeVerificationAssets((files||[]).flatMap(file=>{
    const v=file?.verificationMedia,scope=v&&sourceScope(v.sourceUrl);
    if(!scope||scope.base!==base||v.size!==file.size||file.name!=="verification-"+v.digest+".mp4")return [];
    return [{...v,src:file.url+"?inline=1"}];
  }));
}
export function versionVerificationAssets(version,scope,files) {
  if(!version?.id||!scope?.employeeId||!scope?.taskId)return [];
  const media=Array.isArray(files)?files.flatMap((f,index)=>f.verificationMedia&&f.verificationMedia.size===f.size?[{...f.verificationMedia,index}]:[]):version.verificationVideos||[];
  const expected="/api/files/employees/"+encodeURIComponent(scope.employeeId)+"/"+encodeURIComponent(scope.taskId);
  return safeVerificationAssets(media.flatMap(a=>{
    if(!Number.isSafeInteger(a.index)||a.index<0||sourceScope(a.sourceUrl)?.base!==expected)return [];
    return [{...a,src:"/api"+deliveryVersionPath(scope,version.id)+"/files/"+a.index+"?inline=1"}];
  }));
}
export function verificationAnchored(file,body) {
  return !!file?.verificationMedia&&verificationVideoAnchors(String(body||"")).includes(file.verificationMedia.sourceUrl);
}
export function legacyVerificationDownload(file) {
  return !file?.verificationMedia&&(/^(?:verification-[a-f0-9]{64}|浏览器验证-[a-f0-9]{8})\.mp4$/i.test(String(file?.name||""))||!!verificationVideoDigest(file?.url||""));
}
