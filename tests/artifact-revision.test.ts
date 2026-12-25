import {test} from "node:test";
import assert from "node:assert/strict";
import {materializeRevision,readRevisionPage,assertRevisionImages} from "../server/core/artifact-revision";
import {renderMarkdown} from "../web/src/markdown.js";
import type {Store} from "../server/core/store";
const base="base-fixture";
const before="# 总述\n保留句子。\n## 细节\n完整证据独立核查以上业务内容，浏览器截图和测试记录均来自原始文件。\n\n![图](/api/files/employees/emp/task/screenshot.png)";
const prior={base,body:before,fileNames:["notes.md","clip.webm"],hasPreview:true};
const submit=(input:Partial<Parameters<typeof materializeRevision>[1]>)=>materializeRevision(prior,{fileNames:[],hasPreview:false,...input},{employeeId:"emp",taskId:"task"});
test("exact unique edits preserve every unaffected byte and asset; stale/ambiguous/overlapping edits fail",()=>{
  assert.deepEqual(submit({revision:{base,edits:[{old:"保留句子。",new:"补充内容。"}]}}),{body:before.replace("保留句子。","补充内容。"),keepFiles:prior.fileNames,keepPreview:true});
  for(const edits of [[{old:"不存在",new:"新"}],[{old:"。",new:"！"}],[{old:"保留句子",new:"A"},{old:"保留句子。",new:"B"}]])assert.throws(()=>submit({revision:{base,edits}}),/不存在|不唯一|重叠/);
  assert.throws(()=>submit({revision:{base:"bad"}}),/基线/);
  assert.throws(()=>submit({revision:{base,dropFiles:["missing"],reason:"删除"}}),/附件/);
  assert.throws(()=>submit({revision:{base,edits:[{old:"保留句子。",new:"替换"}]},body:"别的稿"}),/同时/);
  assert.deepEqual(submit({revision:{base,dropFiles:["clip.webm"],dropPreview:true,reason:"用户明确要求缩为简报"},body:"简报"}),{body:"简报",keepFiles:["notes.md"],keepPreview:false});
});
test("image loss, missing or hollow chapters and substantial shrink are independent guards",()=>{
  for(const after of ["# 总述\n"+"保留句子。".repeat(60),"# 总述\n"+"保留句子。".repeat(60)+"\n## 细节\n待补"])
    assert.throws(()=>submit({body:after,fileNames:prior.fileNames,hasPreview:true}),/少了 1 处图片引用.*缺少章节/);
  const old={base,body:"长稿正文。".repeat(300),fileNames:[],hasPreview:false};
  assert.throws(()=>materializeRevision(old,{body:"简报",fileNames:[],hasPreview:false}),/正文从/);
  assert.throws(()=>submit({body:before,fileNames:prior.fileNames,hasPreview:false}),/少了静态预览/);
  assert.throws(()=>submit({body:before,hasPreview:true,fileNames:["notes.md"]}),/少了附件/);
});
test("rendered archived images are counted, same image alias and code examples do not give false alarms",async()=>{
  const id="1".repeat(32),name=id+".webp",prefix="/api/files/employees/emp/task",blob="/api/blobs/blob-"+id;
  const fixtures=[["图："+name,prefix+"/"+name],["图：`"+name+"`",prefix+"/"+name],["图：`"+prefix+"/figure.png`",prefix+"/figure.png"],["存档： sqlite:blob/blob-"+id,blob],["![]("+prefix+"/figure.png)",prefix+"/figure.png"]];
  const scope={employeeId:"emp",taskId:"task",session:"session",ownerId:"owner"};
  const newBody={body:"其他内容但没有图片。".repeat(10),fileNames:[],hasPreview:false};
  const store={files:{parseUrl:(url:string)=>url.startsWith("/api/files/")?{parts:url.slice(11).split("/"),path:url.slice(10)}:undefined},resolveArchiveFileSource:async()=>undefined,one:async()=>undefined,blobSource:async()=>undefined} as unknown as Store;
  for(const [body,path] of fixtures){
    assert(renderMarkdown(body,{archiveBase:prefix,report:true} as any).html.includes('src="'+path+'"'));
    assert.throws(()=>materializeRevision({base,body,fileNames:[],hasPreview:false},newBody,scope),/少了 1 处图片引用/);
    await assert.rejects(assertRevisionImages(store,scope,body,body),/不能读取|未绑定/);
  }
  assert.doesNotThrow(()=>materializeRevision({base,body:"![]("+prefix+"/"+name+")",fileNames:[],hasPreview:false},{...newBody,body:"图："+name},scope));
  for(const body of ["`foo.png`","示例\n```md\n![]("+prefix+"/test.png)\n```"]){
    assert(!renderMarkdown(body,{archiveBase:prefix,report:true} as any).html.includes("<img"));
    assert.doesNotThrow(()=>materializeRevision({base,body,fileNames:[],hasPreview:false},newBody));
  }
  const foreign="![](/api/files/employees/emp/foreign/secret.png)";
  await assert.rejects(assertRevisionImages({...store,resolveArchiveFileSource:async()=>{throw Error("must not open foreign archive")}} as any,scope,foreign,foreign),/不能读取/);
});
test("Unicode paging never drops characters",()=>{
  const body="📷".repeat(4100)+"终",first=readRevisionPage(base,body,["file"]),last=readRevisionPage(base,body,["file"],first.nextOffset);
  assert.equal(first.bodyChars,4101);assert.equal(first.text+last.text,body);assert(!last.nextOffset);
  assert.throws(()=>readRevisionPage(base,body,[],-1),/位置/);
});
