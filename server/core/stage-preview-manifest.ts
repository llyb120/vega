import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import type { Store } from "./store";
import { PREVIEW_ID_RE,PREVIEW_MAX_DEPTH,PREVIEW_MAX_FILES,PREVIEW_MAX_FILE_BYTES,PREVIEW_MAX_TOTAL_BYTES,type CollectedPreview,type PreviewRecord } from "./previews";
import { assert } from "./util";
export type PreviewManifest={path:string;size:number;digest:string}[];
const digest=(data:Buffer)=>createHash("sha256").update(data).digest("hex");
function safe(path:unknown):path is string{
  return typeof path==="string"&&path.length>0&&path.length<=4096&&!/[\\\\\u0000-\u001f]/.test(path)&&
    path.split("/").length<=PREVIEW_MAX_DEPTH+1&&path.split("/").every(p=>p&&p!=="."&&p!=="..");
}
function validate(value:unknown,entry:string,count:number,bytes:number):asserts value is PreviewManifest{
  assert(Array.isArray(value)&&value.length>0&&value.length<=PREVIEW_MAX_FILES&&value.length===count&&
    value.every(f=>f&&safe(f.path)&&Number.isSafeInteger(f.size)&&f.size>=0&&f.size<=PREVIEW_MAX_FILE_BYTES&&/^[a-f0-9]{64}$/.test(f.digest))&&
    new Set(value.map(f=>f.path)).size===value.length&&value.some(f=>f.path===entry)&&value.reduce((n,f)=>n+f.size,0)===bytes&&bytes<=PREVIEW_MAX_TOTAL_BYTES,
    "旧预览缺少完整可验证文件清单，请重新提供预览");
}
export function createPreviewManifest(p:CollectedPreview):PreviewManifest{
  const m=p.files.map(f=>({path:f.relPath,size:f.data.length,digest:digest(f.data)}));
  validate(m,p.entry,p.files.length,p.totalBytes);return m;
}
// The archive is local and server-owned. Verify every archived file against
// recorded collection bytes; never traverse a model path or invent a manifest.
export async function verifyArchivedPreviewManifest(store:Store,record:PreviewRecord,value:unknown):Promise<PreviewManifest>{
  assert(PREVIEW_ID_RE.test(record.id),"旧预览记录无效");
  validate(value,record.entry,record.fileCount,record.totalBytes);
  const expected=new Map(value.map(f=>[f.path,f]));
  try{
    const root=await fs.realpath(store.files.root);
    const dir=await fs.realpath(store.files.preview(record.employeeId,record.taskId,record.id));
    assert(dir===join(root,"employees",record.employeeId,record.taskId,"previews",record.id),"预览路径已变更");
    let seen=0,dirs=0;
    async function walk(path:string,prefix:string,depth:number){
      assert(depth<=PREVIEW_MAX_DEPTH&&++dirs<=PREVIEW_MAX_FILES*PREVIEW_MAX_DEPTH+1,"预览目录越界");
      for(const name of await fs.readdir(path)){
        const rel=prefix?prefix+"/"+name:name,child=join(path,name);
        assert(safe(rel),"预览路径无效");
        const stat=await fs.lstat(child);
        assert(!stat.isSymbolicLink()&&await fs.realpath(child)===child,"预览路径越界");
        if(stat.isDirectory()){await walk(child,rel,depth+1);continue}
        const item=expected.get(rel);
        assert(stat.isFile()&&item&&stat.size===item.size&&++seen<=record.fileCount,"预览文件缺失或改变");
        const data=await fs.readFile(child);
        assert(data.length===item.size&&digest(data)===item.digest,"预览文件已改变");
        expected.delete(rel);
      }
    }
    await walk(dir,"",0);
    assert(!expected.size&&seen===record.fileCount,"预览文件已缺失");
  }catch{throw Error("旧预览归档图片、样式或其他文件已缺失或改变，请重新提供预览或明确移除")}
  return value;
}
