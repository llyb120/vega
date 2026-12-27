// Frozen delivery downloads intentionally remain octet-stream attachments.
// Preview only known raster image types through an img element, re-reading the
// exact same authorized URL; never reinterpret archived HTML/SVG as a document.
const MIME={png:"image/png",jpg:"image/jpeg",jpeg:"image/jpeg",gif:"image/gif",webp:"image/webp",bmp:"image/bmp",avif:"image/avif"};
export function originalRasterMime(name,url){
 const ext=/\.([a-z0-9]+)$/i.exec(name||"")?.[1].toLowerCase();
 return typeof url==="string"&&/^\/api\/(?:files\/[^?#]+|employees\/[^/]+\/tasks\/[^/]+\/delivery-versions\/[^/]+\/files\/\d+)$/.test(url)&&MIME[ext]||"";
}
export function frozenImageUrl(url){
 return /^\/api\/employees\/[^/]+\/tasks\/[^/]+\/delivery-versions\/[^/]+\/files\/\d+$/.test(url||"");
}
export async function readOriginalRaster(name,url,signal){
 const mime=originalRasterMime(name,url);if(!mime)throw Error("此附件不支持图片预览。");
 const response=await fetch(url,{credentials:"same-origin",cache:"no-store",signal});
 if(!response.ok)throw Error("原图已不可读取，请检查访问权限。");
 const limit=16*1024*1024;
 if(Number(response.headers.get("Content-Length"))>limit)throw Error("原图过大，请下载原附件查看。");
 const reader=response.body?.getReader();
 if(!reader)throw Error("原图无法读取。");
 let size=0;const parts=[];
 try{
  for(;;){const {value,done}=await reader.read();if(done)break;size+=value.byteLength;
   if(size>limit){await reader.cancel();throw Error("原图过大，请下载原附件查看。");}parts.push(value);}
 }finally{reader.releaseLock();}
 return URL.createObjectURL(new Blob(parts,{type:mime}));
}
