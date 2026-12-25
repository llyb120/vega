import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import type { Message, Store } from "./store";
import { verificationVideoAnchors, verificationVideoDigest } from "../../shared/verification-media";
import { inlineArchiveImage, normalizeLocalArchiveURL, archivePathURL, taskScreenshotURL, ARCHIVE_URL_WITH_BASE_RE } from "../../shared/markdown-archive-image.js";

export const revisionKey = (identity: unknown) => createHash("sha256").update(JSON.stringify(identity)).digest("hex");
export type ArtifactScope = {employeeId:string;taskId:string};
export type ArtifactRevision = {base:string;edits?:{old:string;new:string}[];dropFiles?:string[];dropPreview?:boolean;reason?:string};
const codepoints = (s:string) => Array.from(s).length;
const archiveBase=(s?:ArtifactScope)=>"/api/files/employees/"+encodeURIComponent(s?.employeeId||"__revision__")+"/"+encodeURIComponent(s?.taskId||"__revision__");
function validate(input:unknown) {
  if(input===undefined)return;
  assert(input && typeof input==="object"&&!Array.isArray(input),"revision 参数无效");
  const r=input as ArtifactRevision;
  assert(Object.keys(r).every(k=>["base","edits","dropFiles","dropPreview","reason"].includes(k))&&typeof r.base==="string"&&r.base.length&&r.base.length<=128&&
    (r.reason===undefined||typeof r.reason==="string"&&r.reason.trim().length>0&&r.reason.length<=1200)&&
    (r.dropPreview===undefined||typeof r.dropPreview==="boolean")&&
    (r.dropFiles===undefined||Array.isArray(r.dropFiles)&&r.dropFiles.length<=16&&r.dropFiles.every(n=>typeof n==="string"&&!!n)),"修订基线、删改原因或附件格式无效");
  if(r.edits!==undefined)assert(Array.isArray(r.edits)&&r.edits.length<=32&&r.edits.every(e=>e&&typeof e==="object"&&
    Object.keys(e).every(k=>k==="old"||k==="new")&&typeof e.old==="string"&&e.old.length>0&&typeof e.new==="string")&&
    r.edits.reduce((n,e)=>n+e.old.length+e.new.length,0)<=128000,"edits 需 0–32 组精确 old/new 片段，过大请改用完整正文");
  return r;
}
function patch(body:string,edits:NonNullable<ArtifactRevision["edits"]>) {
  const ranges=edits.map(e=>{
    const at=body.indexOf(e.old);
    assert(at>=0&&body.indexOf(e.old,at+1)<0,"旧片段不存在或不唯一；请分页读取最新基线并补全上下文");
    return {at,end:at+e.old.length,text:e.new};
  }).sort((a,b)=>a.at-b.at);
  const out:string[]=[];let last=0;
  for(const e of ranges){assert(e.at>=last,"修订片段重叠，请合并成单个编辑");out.push(body.slice(last,e.at),e.text);last=e.end;}
  return out.join("")+body.slice(last);
}
function targetUrl(value:string,base:string) {
  if (/^https?:\/\//i.test(value)) return value;
  const normalized=normalizeLocalArchiveURL(value,base);
  const blob=/^(?:(?:\/api\/(?:debug\/)?blobs\/|sqlite:blob\/)(blob-[\w-]+)|(blob-[a-f\d]{32}))$/i.exec(normalized);
  if(blob)return "/api/blobs/"+(blob[1]||blob[2]);
  if(/^\/api\/(?:[\w.~%-]+\/)*?files\//i.test(normalized))return normalized.replace(/^\/api\/(?:[\w.~%-]+\/)*?files\//i,"/api/files/");
  return archivePathURL(normalized)||taskScreenshotURL(normalized,base)||normalized;
}
const label=(s:string)=>s.trim().replace(/\s+/g," ").toLowerCase();
function targets(body:string,base:string) {
  const defs=new Map<string,string>(),uses:{url?:string;ref?:string}[]=[];let fence="";
  for(const raw of body.split(/\r?\n/)){
    const fm=/^ {0,3}(`{3,}|~{3,})/.exec(raw);
    if(fm){if(!fence)fence=fm[1];else if(fm[1][0]===fence[0]&&fm[1].length>=fence.length)fence="";continue;}
    if(fence)continue;
    const line=raw.replace(/(`+)([^`\n]*)\1/g,(_,ticks,code)=>{
      const inline=inlineArchiveImage(code,base);if(inline)uses.push({url:inline});return "\u0000";
    });
    const def=/^ {0,3}\[([^\]\n]{1,1024})\]:\s*(?:<([^>]+)>|(\S+))/.exec(line);
    if(def&&!defs.has(label(def[1])))defs.set(label(def[1]),def[2]||def[3]);
    for(const html of line.matchAll(/<img\b[^<>]*>/gi)){
      const src=/\ssrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(html[0]);if(src)uses.push({url:src[1]||src[2]||src[3]});
    }
    if(!def){
      const prose=line.replace(/<img\b[^<>]*>/gi,"\u0000").replace(/!\[[^\]\n]*\]\(\s*(?:<[^>\n]*>|(?:\\.|[^()\s\\]|\([^()\s]*\))+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g,"\u0000");
      for(const token of prose.matchAll(ARCHIVE_URL_WITH_BASE_RE))uses.push({url:token[2]});
    }
    for(const m of line.matchAll(/!\[((?:\\.|[^\[\]\\\n]){0,1024})\]/g)){
      const pos=m.index!;let esc=pos;while(esc&&line[esc-1]==="\\")esc--;if((pos-esc)%2)continue;
      let i=pos+m[0].length;
      if(line[i]==="("){
        i++;while(line[i]===" "||line[i]==="\t")i++;const angle=line[i]==="<";if(angle)i++;
        let url="",depth=0;
        for(;i<line.length&&url.length<=8192;i++){
          const c=line[i];if(c==="\\"&&i+1<line.length){url+=line[++i];continue;}
          if(angle?c===">":c===")"&&!depth||/\s/.test(c))break;
          if(!angle&&c==="(")depth++;else if(!angle&&c===")")depth--;url+=c;
        }
        if(url)uses.push({url});
      }else{
        const end=line[i]==="["?line.indexOf("]",i+1):-1;
        uses.push({ref:label((end>=0?line.slice(i+1,end).trim():"")||m[1])});
      }
    }
  }
  const counts=new Map<string,number>();
  for(const use of uses){const url=use.url||(use.ref&&defs.get(use.ref));if(url){const key=targetUrl(url,base);counts.set(key,(counts.get(key)||0)+1);}}
  return counts;
}
type Section={name:string;key:string;paragraphs:string[]};
const compact=(s:string)=>s.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]/gu,"");
function sections(markdown:string){
  const out:Section[]=[];let current:Section|undefined,fence="",prev="";
  const push=(title:string)=>{const name=title.trim().replace(/\s+#+\s*$/,"").trim();current={name,key:label(name.replace(/^[（(]?(?:\d+[.)）、]|[一二三四五六七八九十]+[、.])\s*/,"")),paragraphs:[]};out.push(current);};
  for(const line of markdown.split(/\r?\n/)){
    const fm=/^ {0,3}(`{3,}|~{3,})/.exec(line);
    if(fm){if(!fence)fence=fm[1];else if(fm[1][0]===fence[0]&&fm[1].length>=fence.length)fence="";prev="";continue;}
    if(fence)continue;const heading=/^ {0,3}#{1,6}\s+(.+?)\s*$/.exec(line);
    if(heading){push(heading[1]);prev="";continue;}
    if(prev.trim()&&/^ {0,3}(?:=+|-{2,})\s*$/.test(line)){if(current?.paragraphs.at(-1)===prev)current.paragraphs.pop();push(prev);prev="";continue;}
    current?.paragraphs.push(line);prev=line;
  }return out;
}
function missingSections(before:string,after:string){
  const live=sections(after),sizes=new Map<string,number>(),text=compact(after),lost:string[]=[];
  for(const next of live)sizes.set(next.key,(sizes.get(next.key)||0)+compact(next.paragraphs.join("")).length);
  for(const section of sections(before)){
    const prose=section.paragraphs.map(compact).filter(Boolean).join(""),remaining=sizes.get(section.key);
    if(remaining!==undefined&&(remaining>=28||remaining>=prose.length*.2)||prose.length<24)continue;
    const width=Math.min(28,Math.max(10,Math.floor(prose.length/3)));
    const samples=[...new Set([0,Math.floor((prose.length-width)/2),prose.length-width].map(i=>prose.slice(i,i+width)))];
    if(samples.filter(v=>text.includes(v)).length>=Math.ceil(samples.length/2))continue;
    lost.push(section.name.slice(0,64));if(lost.length>=8)break;
  }return lost;
}
export function materializeRevision(prior:{base:string;body:string;fileNames:string[];hasPreview:boolean;verificationFiles?:{name:string;sourceUrl:string}[]},next:{body?:string;revision?:unknown;fileNames:string[];hasPreview:boolean},scope?:ArtifactScope){
  const r=validate(next.revision);if(r)assert(r.base===prior.base,"修订基线已变化或不属于当前产物，请重新读取");
  assert(!r?.edits||next.body===undefined,"edits 和完整替换正文不能同时提供");
  const body=r?.edits?patch(prior.body,r.edits):next.body??(r?prior.body:"");
  const removed=new Set(r?.dropFiles),added=new Set(next.fileNames);
  for(const name of removed)assert(prior.fileNames.includes(name)&&!added.has(name),"删除的附件必须属于当前基线，且不能同时替换");
  assert(!r?.dropPreview||prior.hasPreview&&!next.hasPreview,"删除的预览不存在或已提供新预览");
  const oldVideos=verificationVideoAnchors(prior.body),newVideos=verificationVideoAnchors(body);
  // An unchanged exact video anchor is itself an explicit reference to that
  // version's verified file. Preserve only host-known video identities here;
  // ordinary attachments still require an explicit revision or replacement.
  // Callers verify the immutable bytes and current-frame receipt before commit.
  const anchored=new Set((prior.verificationFiles||[]).filter(f=>newVideos.includes(f.sourceUrl)).map(f=>f.name));
  const keepFiles=prior.fileNames.filter(n=>!removed.has(n)&&!added.has(n)&&(!!r||anchored.has(n)));
  const keepPreview=!!r&&prior.hasPreview&&!r.dropPreview&&!next.hasPreview;
  let missingVideos=0;
  for(const url of new Set(oldVideos))missingVideos+=Math.max(0,oldVideos.filter(v=>v===url).length-newVideos.filter(v=>v===url).length);
  const oldImages=targets(prior.body,archiveBase(scope)),newImages=targets(body,archiveBase(scope));
  for(const url of oldVideos)oldImages.delete(targetUrl(url,archiveBase(scope)));
  for(const url of newVideos)newImages.delete(targetUrl(url,archiveBase(scope)));
  const lost=[...oldImages].filter(([p,n])=>(newImages.get(p)||0)<n);
  const lostN=lost.reduce((n,[p,k])=>n+k-(newImages.get(p)||0),0);
  const imageLabels=lost.slice(0,5).map(([p])=>/^data:/i.test(p)?"内嵌图片":(p.split(/[?#]/)[0].split("/").filter(Boolean).at(-1)||"图片").slice(0,56));
  const sections=missingSections(prior.body,body),minus=prior.fileNames.filter(n=>!keepFiles.includes(n)&&!added.has(n));
  const from=codepoints(prior.body),to=codepoints(body);
  const flags=[missingVideos&&"少了 "+missingVideos+" 处视频引用",lostN&&"少了 "+lostN+" 处图片引用（"+imageLabels.join("、")+"）",sections.length&&"缺少章节："+sections.join("、"),minus.length&&"少了附件："+minus.join("、"),
    prior.hasPreview&&!keepPreview&&!next.hasPreview&&"少了静态预览",from-to>=300&&to<=from*.65&&"正文从 "+from+" 字变为 "+to+" 字"].filter(Boolean);
  assert(!flags.length||r?.reason?.trim(),flags.join("；")+"。当前基线 "+prior.base+"。优先传 revision.base 和 edits 保留未修改内容；有意删改请说明 revision.reason，删除附件用 dropFiles。");
  return {body,keepFiles,keepPreview};
}
export function readRevisionPage(base:string,body:string,fileNames:string[],offset:unknown=0){
  const all=Array.from(body);assert(typeof offset==="number"&&Number.isSafeInteger(offset)&&offset>=0&&offset<=all.length,"正文读取位置无效");
  const end=Math.min(offset+4096,all.length);return {base,bodyChars:all.length,offset,text:all.slice(offset,end).join(""),...(end<all.length&&{nextOffset:end}),fileNames,note:"仅供编辑，不构成本轮验收证据或已批准结论。"};
}
export async function assertRevisionImages(store:Store,s:ArtifactScope&{ownerId?:string;session:string;attachments?:Pick<Message,"images"|"files">},before:string,after:string){
  const old=targets(before,archiveBase(s)),retained=targets(after,archiveBase(s));
  const attachments=[...(s.attachments?.images||[]),...(s.attachments?.files||[])];
  for(const url of retained.keys()){
    if(!old.has(url)||verificationVideoDigest(url))continue;const archive=store.files.parseUrl(url);
    if(archive){const own=archive.parts[0]==="employees"&&archive.parts[1]===s.employeeId&&archive.parts[2]===s.taskId;
      assert((own||attachments.some(f=>f.url===url))&&await store.resolveArchiveFileSource(archive.path,s.ownerId),"当前任务不能读取原稿中的图片，请重新提供或说明原因后移除");continue;}
    if(url.startsWith("/api/blobs/")){const key=/^\/api\/blobs\/(blob-[\w-]+)(?:[?#].*)?$/.exec(url)?.[1];assert(key&&(attachments.some(f=>"blobId" in f&&f.blobId===key)||await store.one("SELECT 1 AS allowed FROM blob_access WHERE blob_id=? AND session=?",key,s.session))&&await store.blobSource(key),"原稿图片未绑定到当前会话，请重新提供或明确移除");}
  }
}
