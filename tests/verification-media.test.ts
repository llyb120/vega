import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { createApp, toNodeListener } from "h3";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { HeadlessBrowser } from "../server/core/headless";
import { Catalog } from "../server/core/catalog";
import { initialize, createShutdownLifecycle } from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import { BrowserClips } from "../server/core/browser-video";
import { HostDeliveryGate } from "../server/core/host-delivery-gate";
import { Tools } from "../server/core/tools";
import { Redactor } from "../server/core/util";
import { findFfmpegBinaries, probeVideo } from "../server/core/media";
import { captureVerificationSource, registerVerificationVideo, registeredVerificationAttachment, bindPublicationMedia } from "../server/core/verification-media";
import { VersionFiles, saveDeliveryVersion, readDeliveryVersion, removeDeliveryVersions, loadRevisionBase, restoreRevisionMaterial } from "../server/core/delivery-versions";
import { materializeRevision } from "../server/core/artifact-revision";
import { verificationVideoAnchors } from "../shared/verification-media";
import { renderMarkdown } from "../web/src/markdown.js";
import { fileVerificationAssets, versionVerificationAssets } from "../web/src/verification-media.js";
const digest=(data:Buffer)=>createHash("sha256").update(data).digest("hex");
const fixturePassword="synthetic-media-password";
const jpg=async(color:string)=>(await sharp({create:{width:160,height:90,channels:3,background:color}}).jpeg().toBuffer()).toString("base64");

test("verification media requires a current exact receipt, is bound only by publication, and plays from exact authenticated version archives", {timeout:60000}, async t=>{
  if(!await findFfmpegBinaries())return t.skip("FFmpeg unavailable");
  const dir=await mkdtemp(join(tmpdir(),"vega-media-binding-"));
  const server=createServer(toNodeListener(createApp().use(authMiddleware).use("/api",apiHandler)));
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  const origin="http://127.0.0.1:"+(server.address() as AddressInfo).port;
  const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"test.db"),VEGA_TOKEN:"synthetic-media-token",VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
  const previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  let close:(()=>Promise<void>)|undefined;
  t.after(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve()));await close?.();for(const[k,v]of previous)if(v===undefined)delete process.env[k];else process.env[k]=v;await rm(dir,{recursive:true,force:true});});
  t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
  t.mock.method(ChromeBridge.prototype,"start",async()=>{});
  t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
  const instance=await initialize("","");const {engine,store}=instance;
  engine.employee.closed=true;close=createShutdownLifecycle(instance,{disabled:true}).closeAll;
  await store.put("config",{scenes:{lightweight:["fixture/model"],computer:["fixture/model"]},provider:{fixture:{api:"openai-completions",baseURL:origin,models:{model:{limit:{context:128000,output:8192}}}}}});
  let heads:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
  async function post(path:string,body:object,want=200){const r=await fetch(origin+"/api"+path,{method:"POST",headers:heads,body:JSON.stringify(body)});const value=await r.json() as any;
    assert.equal(r.status,want,path+" "+JSON.stringify(value));if(path==="/auth/setup"||path==="/auth/login")heads={...heads,Cookie:r.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":value.csrfToken};return value;}
  const {user}=await post("/auth/setup",{setupToken:env.VEGA_TOKEN,username:"video-owner",password:fixturePassword});
  const owner=heads;
  const member=await instance.auth.add({username:"video-member",role:"operator",password:fixturePassword});
  const bot=await post("/employees",{name:"验证视频测试",cwd:dir});
  const route="/employees/"+bot.id;
  const emp=await engine.employee.for(bot.id);await emp.chat(user.id);
  const taskId=(await emp.execute("",{action:"add",kind:"todo",text:"验证网页结果"})).value.id;
  const master=await store.newSession({employeeId:bot.id,taskId,ownerId:user.id,cwd:dir,asyncCoordinator:true,scene:"lightweight"});
  await emp.updateTask(taskId,task=>{task.workSession=master.id;task.status="running";task.plan=[{content:"核对并交付",status:"completed"}];});
  emp.busy.set(taskId,{computer:false,session:master.id});
  t.after(()=>{emp.busy.delete(taskId);});
  const stage=await store.phaseStage(master,"browser_agent","computer","fixture/model",5,"host-browser-call","筛选和核验");
  const clips=new BrowserClips();
  const first=await jpg("black"),last=await jpg("#00ff00");
  const cid=clips.remember({ok:true,completed:1,view:{url:"https://example.org/fixture",items:[],screenshotB64:last},
    recording:{frames:[{ms:0,data:first},{ms:500,data:last}],endMs:900}},1)!;
  assert(cid);
  const before=await captureVerificationSource(store,stage);
  assert(before);
  const video=await clips.export([cid],store.files,stage,AbortSignal.timeout(15000));
  assert(video);await registerVerificationVideo(store,stage,before,video,[cid]);
  const media=await registeredVerificationAttachment(store,bot.id,(await emp.findTask(taskId))!,video.url);
  const bytes=media.data,sha=digest(bytes);assert.equal(media.verificationMedia!.digest,sha);
  assert.equal((await probeVideo(store.files.parseUrl(video.url)!.path,AbortSignal.timeout(15000))).videoCodec,"h264");
  const marker="![视频：筛选与结果核验]("+video.url+")";
  const body="先核对筛选条件。\n"+marker+"\n确认结果。";
  const otherId=(await emp.execute("",{action:"add",kind:"todo",text:"另一任务"})).value.id;
  const otherSession=await store.newSession({employeeId:bot.id,taskId:otherId,ownerId:user.id,cwd:dir,asyncCoordinator:true});
  await emp.updateTask(otherId,x=>{x.workSession=otherSession.id;});
  await assert.rejects(registeredVerificationAttachment(store,bot.id,(await emp.findTask(otherId))!,video.url));
  await assert.rejects(bindPublicationMedia(store,bot.id,(await emp.findTask(taskId))!,"![视频：恶意](https://example.net/foreign.mp4)"),/完整 URL/);
  const fakeBytes=Buffer.from("not a movie"),fakeSha=digest(fakeBytes),fakeUrl=store.files.url(await store.files.writeFallback(master,join("media","verification-"+fakeSha+".mp4"),fakeBytes));
  await assert.rejects(registeredVerificationAttachment(store,bot.id,(await emp.findTask(taskId))!,fakeUrl),/真实视频回执/);
  const request=async(url:string,h= heads,range?:string)=>fetch(origin+url,{headers:{...h,...(range&&{Range:range})}});
  const raw=await request(video.url+"?inline=1");
  assert.equal(raw.headers.get("content-type"),"application/octet-stream","unsubmitted capture cannot become an inline publication");
  await raw.arrayBuffer();
  const submit=async(stepOutput:any,files:any[]=[])=>{
    await store.append(master.id,{role:"assistant",text:"当前步骤核验",calls:[{id:"step-call-"+Math.random(),name:"task_progress",arguments:{stepOutput}}]});
    return emp.execute(taskId,{action:"progress",text:"核对完成",stepOutput},undefined,undefined,files,undefined,{sessionId:master.id});
  };
  const one=await submit({step:1,label:"视频报告",text:body,paths:[video.url]},[media]);
  const task1=(await emp.findTask(taskId))!;
  const firstOutput=task1.stepOutputs[0],published=firstOutput.files[0];
  assert.equal(firstOutput.files.length,1,"explicit files and body anchor deduplicate by exact digest");
  assert.equal(published.verificationMedia.digest,sha);
  assert.equal(firstOutput.text,body);
  const map=fileVerificationAssets(firstOutput.files,"/api/files/employees/"+bot.id+"/"+taskId);
  assert.equal(map.length,1);
  const html=renderMarkdown(body,{verificationMedia:map} as any).html;
  assert(html.indexOf("先核对")<html.indexOf("<video")&&html.indexOf("<video")<html.indexOf("确认结果"));
  assert.match(html,/controls playsinline preload="none"/);
  assert(!renderMarkdown(body,{} as any).html.includes("<video"),"cache must not reuse a permitted map for an unauthorized render");
  assert(!renderMarkdown("![视频：示例]("+video.url+")",{verificationMedia:[]} as any).html.includes("<video"));
  const range=await request(published.url+"?inline=1",owner,"bytes=0-31");
  assert.equal(range.status,206);assert.equal(range.headers.get("content-type"),"video/mp4");
  assert.equal(range.headers.get("content-range"),"bytes 0-31/"+bytes.length);
  assert.equal(range.headers.get("cache-control"),"no-store");
  assert.deepEqual(Buffer.from(await range.arrayBuffer()),bytes.subarray(0,32));
  const dl=await request(published.url,owner);assert.match(dl.headers.get("content-disposition")||"",/attachment/);
  assert.equal(digest(Buffer.from(await dl.arrayBuffer())),sha);
  await post(route+"/sharing",{userId:member.id,access:"use"});
  heads={Origin:origin,"Content-Type":"application/json"};await post("/auth/login",{username:"video-member",password:fixturePassword});
  const memberHeads=heads;
  const memberRange=await request(published.url+"?inline=1",memberHeads,"bytes=-16");
  assert.equal(memberRange.status,206);assert.deepEqual(Buffer.from(await memberRange.arrayBuffer()),bytes.subarray(-16));
  heads=owner;
  // Same clip used by explicitly separate artifacts remains separate.
  await submit({step:1,label:"独立附件",text:"另一个产物，有明确附件",paths:[video.url]},[media]);
  assert.equal((await emp.findTask(taskId))!.stepOutputs.length,2);
  await unlink(store.files.parseUrl(video.url)!.path);
  // A full resubmission still explicitly references the exact video even
  // without listing files; do not treat it as a missing attachment.
  const full=await submit({step:1,label:"视频报告",text:body});
  assert.equal(full.value.ok,true,JSON.stringify(full.value));
  // The exact old bytes survive an edit without re-recording or regenerating the source.
  const revision=await submit({step:1,label:"视频报告",revision:{base:full.value.stepOutput.base,edits:[{old:"先核对筛选条件。",new:"核对筛选范围。"}]}});
  const revised=(await emp.findTask(taskId))!.stepOutputs.at(-1);
  assert.equal(revised.files[0].url,published.url);
  assert.equal(revised.text,body.replace("先核对筛选条件。","核对筛选范围。"));
  await assert.rejects(submit({step:1,label:"视频报告",revision:{base:revision.value.stepOutput.base,edits:[{old:marker,new:"已省略"}]}}),/视频引用/);
  await assert.rejects(bindPublicationMedia(store,bot.id,(await emp.findTask(taskId))!,body,[],[published],[published.name]),/仍引用已选择删除的视频/);
  await assert.rejects(bindPublicationMedia(store,bot.id,(await emp.findTask(taskId))!,body.replace(sha,"b".repeat(64))),/真实视频回执/);
  const fallback=await registeredVerificationAttachment(store,bot.id,(await emp.findTask(taskId))!,video.url);
  assert.equal(digest(fallback.data),sha);
  // Actual immutable delivery version store, exact manifest and HTTP range.
  const vf=new VersionFiles();vf.reportBody=revised.text;
  const live=(await emp.findTask(taskId))!;
  const bound=await bindPublicationMedia(store,bot.id,live,revised.text,[fallback]);
  await vf.stage(store,bot.id,live,bound);
  let version:any;
  // The host-provided immutable projection mapping and the movie manifest
  // are orthogonal snapshot metadata; integrating features must retain both.
  const receiptAliases=[{projection:"main#5",ref:stage.id+"#1"}];
  await emp.updateTask(taskId,async current=>{version=(await saveDeliveryVersion(store,bot.id,current,revised.text,"draft",vf,undefined,undefined,false,undefined,receiptAliases))!.version;});
  assert.equal(version.verificationVideos.length,1);
  assert.deepEqual(version.phaseReceiptAliases,receiptAliases);
  const versionPath=route+"/tasks/"+taskId+"/delivery-versions/"+version.id;
  const detail=await (await request("/api"+versionPath,owner)).json() as any;
  assert.equal(detail.files[0].verificationMedia.digest,sha);
  assert.deepEqual(detail.phaseReceiptAliases,receiptAliases);
  const versionMap=versionVerificationAssets(version,{employeeId:bot.id,taskId},detail.files);
  assert.equal(versionMap[0].src,"/api"+versionPath+"/files/0?inline=1");
  // An exact owner-only archive cannot become a playable private movie.
  // The host never creates a provisional version with attachments or anchors.
  await emp.updateTask(taskId,async current=>{
    const count=current.deliveryVersions!.length;
    assert.equal(await saveDeliveryVersion(store,bot.id,current,revised.text,"reviewing",vf,undefined,undefined,false,undefined,undefined,user.id),undefined);
    assert.equal(await saveDeliveryVersion(store,bot.id,current,revised.text,"reviewing",undefined,revised.text,undefined,false,undefined,undefined,user.id),undefined);
    assert.equal(current.deliveryVersions!.length,count);
    // Deliberately simulate a bad/stale manifest flag to ensure the existing
    // authenticated route still rejects playback for a nonowner.
    current.deliveryVersions!.find(v=>v.id===version.id)!.ownerOnly=user.id;
  });
  const privateMovie=await request(versionMap[0].src,memberHeads,"bytes=8-23");
  assert.equal(privateMovie.status,404);await privateMovie.arrayBuffer();
  const ownerMovie=await request(versionMap[0].src,owner,"bytes=8-23");
  assert.equal(ownerMovie.status,206);await ownerMovie.arrayBuffer();
  await emp.updateTask(taskId,current=>{delete current.deliveryVersions!.find(v=>v.id===version.id)!.ownerOnly;});
  const vRange=await request(versionMap[0].src,memberHeads,"bytes=8-23");
  assert.equal(vRange.status,206);assert.equal(vRange.headers.get("content-type"),"video/mp4");
  assert.deepEqual(Buffer.from(await vRange.arrayBuffer()),bytes.subarray(8,24));
  const base=await loadRevisionBase(store,bot.id,(await emp.findTask(taskId))!);
  assert(base);const restored=await restoreRevisionMaterial(store,base,base.fileNames,false);
  assert.equal(restored.files[0].verificationMedia!.digest,sha);assert.equal(digest(restored.files[0].data),sha);
  // A newer review can reuse the same immutable blob. Dropping just that review
  // must preserve the previous version, even when nobody has downloaded it.
  const newer=new VersionFiles();newer.reportBody=revised.text+" 补充说明";
  await newer.stage(store,bot.id,(await emp.findTask(taskId))!,bound);
  assert.equal(newer.files[0].blob,vf.files[0].blob);
  await emp.updateTask(taskId,async current=>{
    const created=(await saveDeliveryVersion(store,bot.id,current,newer.reportBody!,"reviewing",newer))!.version;
    const preserve=current.deliveryVersions!.filter(v=>v.id!==created.id);
    await removeDeliveryVersions(store,{...current,deliveryVersions:[created]},preserve);
    current.deliveryVersions=preserve;
  });
  const reused=await request(versionMap[0].src,owner,"bytes=0-15");
  assert.equal(reused.status,206);assert.deepEqual(Buffer.from(await reused.arrayBuffer()),bytes.subarray(0,16));
  // The ordinary task_complete path automatically materializes the exact
  // anchored video with no files argument and after raw capture cleanup.
  const receiptPath=join(dir,"media-observation.txt");
  await writeFile(receiptPath,"网页筛选和结果已核对");
  const signal=new AbortController().signal;
  const tools=await Tools.create(engine,master,await engine.systemConfig(),signal,()=>{});
  let toolRow;
  try {
    await store.append(master.id,{role:"assistant",model:"fixture/model",calls:[{id:"media-source-read",name:"read",arguments:{path:receiptPath}}]});
    const read=await tools.read({path:receiptPath});
    assert.ok(!read.error);
    assert.match(read.text||read.value?.text||"",/网页筛选和结果已核对/);
    toolRow=await store.append(master.id,{role:"tool",name:"read",callId:"media-source-read",text:read.text||read.value.text});
  } finally {await tools.close();}
  const reportRow=await store.append(master.id,{role:"assistant",model:"fixture/model",text:revised.text});
  let providerCalls=0;
  t.mock.method(engine.providers,"chat",async()=>{providerCalls++;throw Error("independent review must never run");});
  const hostDeliveryGate=new HostDeliveryGate(store,master,signal,new Redactor());
  const done=await emp.execute(taskId,{action:"complete",text:"核验回执 main#"+toolRow.seq,summary:"核对完成。",deliverableRef:[reportRow.seq]},undefined,undefined,[],undefined,{sessionId:master.id,hostDeliveryGate});
  assert.equal(done.value.ok,true,JSON.stringify(done.value));
  const completed=(await emp.findTask(taskId))!;
  // Direct execute saves the validated draft and tells the worker to stop;
  // the scheduler performs its terminal status transition after the turn.
  assert.equal(done.stop,true);
  assert.equal(done.value.hostAcceptance?.kind,"host_checked");
  assert.equal(completed.hostAcceptance?.kind,"host_checked");
  assert.equal(completed.hostAcceptance?.semantic,"not_performed");
  assert.equal(providerCalls,0);
  assert.equal(completed.deliverableFiles.length,1);
  assert.equal(completed.deliverableFiles[0].verificationMedia.digest,sha);
  const completedRange=await request(completed.deliverableFiles[0].url+"?inline=1",owner,"bytes=0-15");
  assert.equal(completedRange.status,206);assert.deepEqual(Buffer.from(await completedRange.arrayBuffer()),bytes.subarray(0,16));
  // Changing frame cannot use the old recording as new-task evidence.
  await emp.updateTask(taskId,current=>{current.cycleBoundarySeq=10;current.cycleBoundaryAt=Date.now();});
  await assert.rejects(registeredVerificationAttachment(store,bot.id,(await emp.findTask(taskId))!,video.url),/真实视频回执/);
  const historical=await request(versionMap[0].src,owner,"bytes=0-15");assert.equal(historical.status,206);await historical.arrayBuffer();
  await post(route+"/sharing",{userId:member.id,access:"revoked"});
  const blocked=await request(versionMap[0].src,memberHeads,"bytes=0-15");assert.equal(blocked.status,404);await blocked.arrayBuffer();
  const noAccess=await request(published.url+"?inline=1",{},"bytes=0-15");assert.equal(noAccess.status,401);await noAccess.arrayBuffer();
  // Corrupt an actual published archive: inline must not guess by suffix.
  await writeFile(store.files.parseUrl(published.url)!.path,Buffer.alloc(bytes.length,1));
  const corrupt=await request(published.url+"?inline=1",owner,"bytes=0-15");assert.equal(corrupt.status,404);await corrupt.arrayBuffer();
  emp.busy.delete(taskId);
});
test("explicit marker parsing, historical removal warning and renderer cache isolate media scope",()=>{
  const sha="a".repeat(64),url="/api/files/employees/e/t/media/verification-"+sha+".mp4";
  const body="开头\n![视频：说明]("+url+")\n结尾";
  assert.deepEqual(verificationVideoAnchors(body),[url]);
  assert.deepEqual(verificationVideoAnchors("`"+body.split("\n")[1]+"`"),[]);
  assert.throws(()=>materializeRevision({base:"v",body,fileNames:[],hasPreview:false},{body:"开头\n结尾",fileNames:[],hasPreview:false}),/少了 1 处视频引用/);
  assert.throws(()=>materializeRevision({base:"v",body,fileNames:["ordinary.txt"],hasPreview:false},{body,fileNames:[],hasPreview:false}),/少了附件/);
  const verifiedPrior={base:"v",body,fileNames:["verification-"+sha+".mp4"],hasPreview:false,verificationFiles:[{name:"verification-"+sha+".mp4",sourceUrl:url}]};
  assert.deepEqual(materializeRevision(verifiedPrior,{body,fileNames:[],hasPreview:false}).keepFiles,verifiedPrior.fileNames);
  const different=body.replace(sha,"b".repeat(64));
  assert.throws(()=>materializeRevision(verifiedPrior,{body:different,fileNames:[],hasPreview:false}),/少了 1 处视频引用.*少了附件/);
  assert.deepEqual(materializeRevision(verifiedPrior,{body:"开头\n结尾",revision:{base:"v",reason:"明确移除验证视频",dropFiles:verifiedPrior.fileNames},fileNames:[],hasPreview:false}).keepFiles,[]);

  const file={name:"verification-"+sha+".mp4",url:"/api/files/employees/e/t/deliverables/step-1/verification-"+sha+".mp4",size:32,verificationMedia:{sourceUrl:url,digest:sha,size:32,frame:"frame",durationSec:1}};
  const map=fileVerificationAssets([file],"/api/files/employees/e/t");
  assert.equal(map.length,1);
  assert(renderMarkdown(body,{verificationMedia:map} as any).html.includes("<video "));
  assert(!renderMarkdown(body,{verificationMedia:[]} as any).html.includes("<video "));
  assert(!renderMarkdown(body,{verificationMedia:[{...map[0],src:"https://evil.example/movie.mp4"}]} as any).html.includes("<video "));
  assert.equal(fileVerificationAssets([file],"/api/files/employees/e/other").length,0);
});
