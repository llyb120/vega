import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, toNodeListener } from "h3";
import { Catalog } from "../server/core/catalog";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { HeadlessBrowser } from "../server/core/headless";
import { initialize, createShutdownLifecycle } from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import previewHandler from "../server/routes/preview/[...path]";
import {materializePreview} from "../server/core/previews";
import {unzipSync} from "fflate";

test("Bot-wide owner archive readback, exact original versions, native promotion, and shared exclusion",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-bot-artifact-http-")),app=createApp().use(authMiddleware).use("/api",apiHandler).use("/preview",previewHandler);
  const server=createServer(toNodeListener(app));await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  const origin="http://127.0.0.1:"+(server.address() as AddressInfo).port, setupToken="fictional-matter-setup-token";
  const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"test.db"),VEGA_TOKEN:setupToken,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
  const previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  let shutdown:(()=>Promise<void>)|undefined;
  t.after(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve()));await shutdown?.();for(const [k,v] of previous)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true});});
  t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
  t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
  const instance=await initialize("","");instance.engine.employee.closed=true;
  shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
  const {store,engine}=instance;
  const password="synthetic-fixture-matter-password";
  let headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
  const post=async(path:string,body:object,expected=200)=>{
    const res=await fetch(origin+"/api"+path,{method:"POST",headers,body:JSON.stringify(body)}),data=await res.json() as any;
    assert.equal(res.status,expected,JSON.stringify(data));
    if(path==="/auth/setup"||path==="/auth/login")headers={...headers,Cookie:res.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":data.csrfToken};return data;
  };
  const get=async(path:string,expected=200)=>{
    const res=await fetch(origin+"/api"+path,{headers}),data=await res.json() as any;assert.equal(res.status,expected,path+" "+JSON.stringify(data).slice(0,300));return data;
  };
  const {user:owner}=await post("/auth/setup",{setupToken,username:"matter-owner",password}),ownerHeaders=headers;
  const bot=await post("/employees",{name:"事项测试",cwd:dir}), base="/employees/"+bot.id,employee=await engine.employee.for(bot.id);
  const feed=base+"/artifact-feed";
  const viewer=await instance.auth.add({username:"artifact-viewer",role:"viewer",password});
  const outsider=await instance.auth.add({username:"artifact-outsider",role:"operator",password});
  await post(base+"/sharing",{userId:viewer.id,access:"read"});
  const login=async(username:string)=>{headers={Origin:origin,"Content-Type":"application/json"};await post("/auth/login",{username,password});return headers;};
  const viewerHeaders=await login(viewer.username),outsiderHeaders=await login(outsider.username);headers=ownerHeaders;
  const {saveDeliveryVersion,VersionFiles}=await import("../server/core/delivery-versions");
  const {createHash}=await import("node:crypto");
  const task:any={id:"old-artifacts-root",employeeId:bot.id,creatorId:owner.id,title:"原历史事项",text:"原历史需求",status:"done",profile:"lightweight",cwd:dir,owner:{token:"",name:""},createdAt:1,plan:[],progress:[]};
  const session=await store.newSession({employeeId:bot.id,ownerId:owner.id,taskId:task.id,cwd:dir});task.workSession=session.id;
  const html=Buffer.from("<html><body>原始网页内容</body></html>"),collected={title:"原版静态网页",entry:"index.html",files:[{relPath:"index.html",data:html}],totalBytes:html.length};
  const oldPreview=await materializePreview(store,{employeeId:bot.id,taskId:task.id,ownerId:owner.id,collected});
  const files=new VersionFiles();await files.stage(store,bot.id,task,[{name:"原附件.txt",data:Buffer.from("真实旧版附件")}],collected);
  const v1=(await saveDeliveryVersion(store,bot.id,task,"旧报告初版","final",files,"旧报告第一版完整正文"))!.version;
  const v2=(await saveDeliveryVersion(store,bot.id,task,"旧报告修订","final",undefined,"旧报告第二版完整正文"))!.version;
  await saveDeliveryVersion(store,bot.id,task,"PRIVATE_DRAFT","draft",undefined,"PRIVATE_DRAFT",undefined,false,undefined,undefined,owner.id);
  const message=await store.append(session.id,{role:"assistant",text:"真实旧档步骤产物"});
  const fingerprint=createHash("sha256").update(JSON.stringify(["真实旧档步骤产物"])).digest("hex");
  task.stepOutputs=[{step:1,label:"原阶段产物",session:session.id,ref:message.seq,at:1000,fingerprint,text:"",preview:oldPreview},
    {step:1,label:"无来源",session:session.id,ref:999999,at:1001,fingerprint,text:"不存在的旧来源"}];
  await store.putEmployeeTask(bot.id,task.id,false,task.createdAt,JSON.stringify(task));
  // Simulate the pre-upgrade rows in the real SQLite store. On the native
  // baseline the archived source module does not exist and the feed omits them.
  let migration:any;try{migration=await import("../server/core/bot-artifact-archive");}catch(e:any){if(e.code!=="ERR_MODULE_NOT_FOUND")throw e;}
  if(migration){for(let i=0;i<100&&await migration.archiveIndexing(store);i++)await new Promise(r=>setTimeout(r,5));
    await store.remove("bot-artifact-archive-maintenance","old-v1");await migration.backfillArchivedBotArtifacts(store,new AbortController().signal);}
  const first=await get(feed+"?limit=1");
  assert.equal(first.cards.length,1,"real saved archive must be visible");
  assert.equal(first.cards[0].version,v2.id);assert.equal(first.cards[0].at,v2.at);assert(first.cards[0].archived);
  assert(first.before);
  const oldMatter=first.cards[0].matter.id;assert(oldMatter.startsWith("old."));
  const second=await get(feed+"?limit=1&before="+encodeURIComponent(first.before));
  assert.equal(second.cards.length,1);assert.equal(second.cards[0].title,"原版静态网页");assert(!second.before);
  const step=(await get(feed+"?exact="+encodeURIComponent(second.cards[0].key))).card;assert.equal(step.detail,"");assert(step.urls.some((f:any)=>f.url===oldPreview.url),"original authorized HTML-only archive must remain clickable");
  const previewPage=await fetch(origin+oldPreview.url,{headers});assert(previewPage.ok);assert((await previewPage.text()).includes("原始网页内容"));
  const head=(await get(feed+"?exact="+encodeURIComponent(first.cards[0].key))).card;
  const old=(await get(feed+"?exact="+encodeURIComponent(head.older))).card;
  assert.equal(old.version,v1.id);assert.equal(old.newer,head.key);assert(old.archived);
  const snapshot=await get(base+"/tasks/"+task.id+"/delivery-versions/"+v1.id);assert.equal(snapshot.body,"旧报告第一版完整正文");
  assert.equal(snapshot.previewArchive.index,1,"exact version carries its original archived preview manifest");
  const zip=await fetch(origin+"/api"+base+"/tasks/"+task.id+"/delivery-versions/"+v1.id+"/files/"+snapshot.previewArchive.index,{headers});
  assert(zip.ok);assert.equal(Buffer.from(unzipSync(new Uint8Array(await zip.arrayBuffer()))["index.html"]).toString(),html.toString());
  assert(!(await get(base+"/tasks/"+task.id+"/delivery-versions/"+v2.id)).previewArchive,"newer report must not inherit old preview");
  const file=await fetch(origin+"/api"+base+"/tasks/"+task.id+"/delivery-versions/"+v1.id+"/files/0",{headers});
  assert(file.ok);assert.equal(await file.text(),"真实旧版附件");
  const focused=await get(feed+"?matter="+oldMatter);assert.equal(focused.cards.length,2);
  assert(!JSON.stringify(focused).includes("PRIVATE_DRAFT"));
  headers=viewerHeaders;const shared=await get(feed);assert.equal(shared.cards.length,0);assert(!shared.before&&!shared.hasMore);
  await get(feed+"?matter="+oldMatter,404);await get(feed+"?exact="+encodeURIComponent(head.key),404);
  headers=outsiderHeaders;assert.equal((await fetch(origin+oldPreview.url,{headers,redirect:"manual"})).status,404);
  headers=ownerHeaders;
  // A real later delivery materializes the old matter. Its source family
  // must replace the archive head, not create a second result slot.
  let v3="";
  await employee.updateTask(task.id,t=>{t.title="原历史事项（已续接）";}); // actual host materialization before publishing
  assert((await employee.findTask(task.id))?.matterId,"true host materialization must precede publication");
  await employee.updateTask(task.id,async t=>{
    assert(t.matterId,"task is registered in real publication callback");t.status="done";const saved=await saveDeliveryVersion(store,bot.id,t,"真实新版交付","final",undefined,"新版完整正文");assert(saved);v3=saved.version.id;
    const p=await employee.profile();await (employee as any).publishFinalDeliveryToChat(p.chatSession||(await employee.chat(owner.id)).id,t,{role:"assistant",delivery:true,conclusion:"success",text:"真实新版交付",deliveryVersion:saved.version,tasks:[{id:t.id,title:t.title,status:"done"}]},false);
  });
  const live=await employee.findTask(task.id);assert(live?.matterId);
  const latest=await get(feed+"?matter="+live!.matterId);assert.equal(latest.cards.length,2);
  const current=latest.cards.find((x:any)=>x.kind==="report");assert.equal(current.version,v3);assert(!current.archived);
  const exact=(await get(feed+"?exact="+encodeURIComponent(current.key))).card;
  const prior=(await get(feed+"?exact="+encodeURIComponent(exact.older))).card;assert.equal(prior.version,v2.id);assert.equal(prior.newer,exact.key);
  const original=(await get(feed+"?exact="+encodeURIComponent(old.key))).card;assert.equal(original.version,v1.id);assert.equal(original.newer,prior.key);
  const historyRail=base+"/tasks/"+task.id+"/matter-feed?lane=timeline";
  const historyCards=(await get(historyRail)).cards.filter((x:any)=>x.kind==="report"||x.kind==="archive_report");
  assert.deepEqual(historyCards.map((x:any)=>x.version),[v3]);
  const historyExact=async(key:string)=>(await get(historyRail+"&exact="+encodeURIComponent(key))).card;
  const h3=await historyExact(historyCards[0].key),h2=await historyExact(h3.older),h1=await historyExact(h2.older);
  assert.equal(h2.version,v2.id);assert.equal(h1.version,v1.id);assert.equal(h1.newer,h2.key);assert.equal(h2.newer,h3.key);
  assert.equal((await get(base+"/tasks/"+h1.task+"/delivery-versions/"+h1.version)).body,"旧报告第一版完整正文");
  const exactOriginalFile=await fetch(origin+"/api"+base+"/tasks/"+h1.task+"/delivery-versions/"+h1.version+"/files/0",{headers});
  assert(exactOriginalFile.ok);assert.equal(await exactOriginalFile.text(),"真实旧版附件");
  headers=viewerHeaders;await get(historyRail+"&exact="+encodeURIComponent(h2.key),404);
  const sharedH3=await historyExact(historyCards[0].key);assert(!sharedH3.older);headers=ownerHeaders;
  // Old immutable artifacts remain available while its task resumes.
  await employee.updateTask(task.id,t=>{t.status="running";});
  assert((await get(feed+"?exact="+encodeURIComponent(old.key))).card.version===v1.id);
  await employee.updateTask(task.id,t=>{t.status="done";});
  await get(feed+"?matter="+oldMatter,404);
  headers=viewerHeaders;const nowShared=await get(feed);assert.equal(nowShared.cards.length,1);assert.equal(nowShared.cards[0].version,v3);
  await get(feed+"?exact="+encodeURIComponent(prior.key),404);
  headers=ownerHeaders;
  const oldPage=await get(feed+"?limit=1");assert(oldPage.before);assert.equal(oldPage.cards[0].version,v3);
  let v4="";
  await employee.updateTask(task.id,async t=>{
   t.status="done";const saved=await saveDeliveryVersion(store,bot.id,t,"第四版真实交付","final",undefined,"第四版正文");assert(saved);v4=saved.version.id;
   const p=await employee.profile();await (employee as any).publishFinalDeliveryToChat(p.chatSession||(await employee.chat(owner.id)).id,t,{role:"assistant",delivery:true,conclusion:"success",text:"第四版真实交付",deliveryVersion:saved.version,tasks:[{id:t.id,title:t.title,status:"done"}]},false);
  });
  const olderPage=await get(feed+"?limit=1&before="+encodeURIComponent(oldPage.before));
  assert.equal(olderPage.cards.length,1);assert.equal(olderPage.cards[0].kind,"step");assert(!olderPage.before,"late native revision must not resurrect archive in old cursor");
  const fresh=await get(feed);assert.equal(fresh.cards[0].version,v4);assert.equal(fresh.cards.filter((c:any)=>c.kind==="report").length,1);
  // Interleaved genuine saved archive and published native revisions:
  // native V1 -> saved V2 -> native V3 -> saved V4, all the same actual
  // frame. Migration must retain V2/V4 even while task is running; native
  // V3 remains the sole main card while exact navigation visits neighbors.
  const mixed=String((await employee.execute("",{action:"add",kind:"todo",title:"交错历史",text:"真实交错版本"})).value.id);
  const mixedSession=(await store.newSession({employeeId:bot.id,ownerId:owner.id,taskId:mixed,cwd:dir})).id;
  async function mixedVersion(label:string,publish:boolean){
   let id="",at=0;
   await employee.updateTask(mixed,async t=>{
    t.status="done";t.workSession=mixedSession;
    const saved=await saveDeliveryVersion(store,bot.id,t,label,"final",undefined,label+"正文");assert(saved);id=saved.version.id;at=saved.version.at;
    if(publish){const p=await employee.profile();await (employee as any).publishFinalDeliveryToChat(p.chatSession||(await employee.chat(owner.id)).id,t,{role:"assistant",delivery:true,conclusion:"success",text:label,deliveryVersion:saved.version,tasks:[{id:t.id,title:t.title,status:"done"}]},false);const r=await store.object<any>("matter-report-release",id);assert(r);at=r.at;}
   });
   while(Date.now()<=at)await new Promise(r=>setTimeout(r,1));
   return id;
  }
  const n1=await mixedVersion("原生一版",true),a2=await mixedVersion("归档二版",false),n3=await mixedVersion("原生三版",true),a4=await mixedVersion("归档四版",false);
  await employee.updateTask(mixed,t=>{t.status="running";});
  await store.remove("bot-artifact-archive-maintenance","old-v1");await migration.backfillArchivedBotArtifacts(store,new AbortController().signal);
  const mixedMatter=(await employee.findTask(mixed))!.matterId!,mix=(await get(feed+"?matter="+mixedMatter)).cards;
  assert.equal(mix.length,1);assert.equal(mix[0].version,n3);
  const x3=(await get(feed+"?exact="+encodeURIComponent(mix[0].key))).card;
  assert(x3.older&&x3.newer,"running saved archive versions must survive one-time migration and remain adjacent");
  const exactVersion=async(k:string)=>(await get(feed+"?exact="+encodeURIComponent(k))).card;
  const x2=await exactVersion(x3.older),x4=await exactVersion(x3.newer);
  assert.equal(x2.version,a2);assert.equal(x4.version,a4);
  assert.equal(x2.newer,x3.key);assert.equal(x4.older,x3.key);assert(!x4.newer,"no backward link masquerading as a later revision");
  const x1=await exactVersion(x2.older);assert.equal(x1.version,n1);assert.equal(x1.newer,x2.key);
  // The user's matter rail must offer the same exact family as the global
  // artifact browser, without forcing a switch of Tabs or replacing a real
  // publication with a merely saved, later report.
  const matterRail=base+"/tasks/"+mixed+"/matter-feed?lane=timeline";
  const rail=(await get(matterRail)).cards.filter((x:any)=>x.kind==="report"||x.kind==="archive_report");
  const railExact=async(k:string)=>(await get(matterRail+"&exact="+encodeURIComponent(k))).card;
  assert.equal(rail.length,1);assert.equal(rail[0].version,n3);
  const r3=await railExact(rail[0].key);
  assert(r3.older,"published V3 must reach saved exact V2 from matter rail");
  const r2=await railExact(r3.older);
  console.log("actual matter interleaved nearest older version",r2.version===a2?"saved V2":r2.version===n1?"published V1 (skipped old V2)":"other");
  assert.equal(r2.version,a2,"matter details skipped archived V2");
  const r1=await railExact(r2.older);assert.equal(r1.version,n1);assert.equal(r1.newer,r2.key);assert.equal(r2.newer,r3.key);
  await get(historyRail+"&exact="+encodeURIComponent(r2.key),404);
  await get(matterRail+"&exact="+encodeURIComponent(h2.key),404);
  assert(r3.newer);const r4=await railExact(r3.newer);assert.equal(r4.version,a4);assert.equal(r4.older,r3.key);assert(!r4.newer);
  await employee.updateTask(mixed,t=>{t.status="done";});
  const endedRail=(await get(matterRail)).cards.filter((x:any)=>x.kind==="report"||x.kind==="archive_report");
  assert.deepEqual(endedRail.map((x:any)=>x.version),[n3],"later saved-only archive must not create a second main result beside exact native family");
  headers=viewerHeaders;
  const sharedRail=(await get(matterRail)).cards.filter((x:any)=>x.kind==="report"||x.kind==="archive_report");
  assert.deepEqual(sharedRail.map((x:any)=>x.version),[n3]);
  const sharedR3=await railExact(sharedRail[0].key),sharedR1=await railExact(sharedR3.older);
  assert.equal(sharedR1.version,n1);assert.equal(sharedR1.newer,r3.key);assert(!sharedR3.newer);
  await get(matterRail+"&exact="+encodeURIComponent(r2.key),404);headers=ownerHeaders;
  await employee.updateTask(mixed,t=>{t.status="running";});
  headers=viewerHeaders;const sharedMixed=(await get(feed+"?matter="+mixedMatter)).cards;assert.equal(sharedMixed.length,1);assert.equal(sharedMixed[0].version,n3);
  const s3=await exactVersion(sharedMixed[0].key);assert((await exactVersion(s3.older)).version===n1);assert(!s3.newer);await get(feed+"?exact="+encodeURIComponent(x2.key),404);headers=ownerHeaders;
  // Production can save/promote an immutable final before its separate
  // publication transaction. This happens AFTER the startup migration has
  // completed, so deliberately leave that migration untouched.
  assert(!await migration.archiveIndexing(store));
  const lateTask=String((await employee.execute("",{action:"add",kind:"todo",title:"上线后保存的同族报告",text:"真实后续版本"})).value.id);
  const lateSession=(await store.newSession({employeeId:bot.id,ownerId:owner.id,taskId:lateTask,cwd:dir})).id;
  const liveIds:string[]=[];
  for(let i=1;i<=4;i++){
   let at=0;
   await employee.updateTask(lateTask,async t=>{
    t.workSession=lateSession;t.status="done";
    const files=i===2?new VersionFiles():undefined;
    if(files)await files.stage(store,bot.id,t,[{name:"后续第二版附件.txt",data:Buffer.from("后续第二版原始附件")}]);
    // Existing completion path can promote a saved version after its
    // initial draft save, before the separate actual notice transaction.
    const v=await saveDeliveryVersion(store,bot.id,t,"真实后续版本 "+i,i===2||i===4?"reviewing":"final",files,"真实后续版本 "+i+" 正文");
    assert(v);liveIds.push(v.version.id);at=v.version.at;
    if(i===2||i===4){v.version.status="final";return;}
    const p=await employee.profile();await (employee as any).publishFinalDeliveryToChat(p.chatSession||(await employee.chat(owner.id)).id,t,{role:"assistant",delivery:true,conclusion:"success",text:"真实后续版本 "+i,deliveryVersion:v.version,tasks:[{id:t.id,title:t.title,status:"done"}]},false);
    const release=await store.object<any>("matter-report-release",v.version.id);assert(release);at=release.at;
   });
   while(Date.now()<=at)await new Promise(r=>setTimeout(r,1));
  }
  assert(!await migration.archiveIndexing(store));
  const lateRail=base+"/tasks/"+lateTask+"/matter-feed?lane=timeline";
  const storedArchiveBefore=await store.all("SELECT kind,id,data FROM objects WHERE kind LIKE 'bot-archive%' ORDER BY kind,id");
  const liveRail=(await get(lateRail)).cards.filter((x:any)=>x.kind==="report"||x.kind==="archive_report");
  assert.deepEqual(liveRail.map((x:any)=>x.version),[liveIds[2]],"the actual publication is the only main slot for a fully navigable family");
  const liveExact=async(k:string)=>(await get(lateRail+"&exact="+encodeURIComponent(k))).card;
  const l3=await liveExact(liveRail[0].key);assert(l3.older,"missing actual earlier source");
  const l2=await liveExact(l3.older);
  console.log("postmigration exact previous",l2.version===liveIds[1]?"saved V2":l2.version===liveIds[0]?"published V1 (unindexed saved V2 disappeared)":"other","has newer",!!l3.newer);
  assert.equal(l2.version,liveIds[1],"postmigration original saved V2 must remain navigable");
  const l1=await liveExact(l2.older);assert.equal(l1.version,liveIds[0]);assert.equal(l1.newer,l2.key);assert.equal(l2.newer,l3.key);
  assert(l3.newer);const l4=await liveExact(l3.newer);assert.equal(l4.version,liveIds[3]);assert.equal(l4.older,l3.key);assert(!l4.newer);
  const sameMatter=(await employee.findTask(lateTask))!.matterId!;
  const globalRail=(await get(feed+"?matter="+sameMatter)).cards;
  assert.deepEqual(globalRail.map((x:any)=>x.version),[liveIds[2]]);
  const globalExact=async(key:string)=>(await get(feed+"?matter="+sameMatter+"&exact="+encodeURIComponent(key))).card;
  const g3=await globalExact(globalRail[0].key);
  const g2=await globalExact(g3.older);assert.equal(g2.version,liveIds[1],"Bot-wide artifact must open exactly the same saved V2 as the matter");
  const g1=await globalExact(g2.older);assert.equal(g1.version,liveIds[0]);assert.equal(g1.newer,g2.key);assert.equal(g2.newer,g3.key);
  assert(g3.newer);const g4=await globalExact(g3.newer);assert.equal(g4.version,liveIds[3]);assert.equal(g4.older,g3.key);assert(!g4.newer);
  const l2File=await fetch(origin+"/api"+base+"/tasks/"+lateTask+"/delivery-versions/"+l2.version+"/files/0",{headers});
  assert(l2File.ok);assert.equal(await l2File.text(),"后续第二版原始附件");
  assert.deepEqual(await store.all("SELECT kind,id,data FROM objects WHERE kind LIKE 'bot-archive%' ORDER BY kind,id"),storedArchiveBefore,"GET wrote historical index");
  headers=viewerHeaders;const sharedL3=await liveExact(l3.key),sharedL1=await liveExact(sharedL3.older);assert.equal(sharedL1.version,liveIds[0]);assert(!sharedL3.newer);
  await get(lateRail+"&exact="+encodeURIComponent(l2.key),404);await get(lateRail+"&exact="+encodeURIComponent(l4.key),404);
  const sg3=await globalExact(g3.key);assert.equal((await globalExact(sg3.older)).version,liveIds[0]);assert(!sg3.newer);
  await get(feed+"?exact="+encodeURIComponent(g2.key),404);await get(feed+"?exact="+encodeURIComponent(g4.key),404);headers=ownerHeaders;
  await get(matterRail+"&exact="+encodeURIComponent(l2.key),404);
  // Previously stored, unindexed versions lacked the new capture witness.
  // Do not hide their preexisting archive card or reconstruct a binding.
  const priorSaved=await store.object<any>("delivery-version",liveIds[3]);assert(priorSaved?.savedMember);
  const {savedMatter:_,savedMember:__,...oldShape}=priorSaved;
  await store.save("delivery-version",liveIds[3],oldShape);
  try{
   const fallback=(await get(lateRail)).cards.filter((x:any)=>x.kind==="archive_report");
   assert(fallback.some((x:any)=>x.version===liveIds[3]),"unknown historical scope must retain its original archive entry");
   await get(lateRail+"&exact="+encodeURIComponent(l4.key),404);
   await get(feed+"?exact="+encodeURIComponent(g4.key),404);
   const oldKey=fallback.find((x:any)=>x.version===liveIds[3]).key;
   assert.equal((await liveExact(oldKey)).version,liveIds[3]);
   assert.equal((await get(base+"/tasks/"+lateTask+"/delivery-versions/"+liveIds[3])).body,"真实后续版本 4 正文");
  }finally{await store.save("delivery-version",liveIds[3],priorSaved);}
  // A real detach and reattach changes membership incarnation, although
  // the task's actual execution session/frame and immutable versions stay.
  // Neither a new matter nor the rebuilt old binding may inherit old saves.
  const oldMatterId=(await employee.findTask(lateTask))!.matterId!;
  const sibling=String((await employee.control({action:"redispatch",id:lateTask,confirmed:true},undefined,true,undefined,{source:"ui_control",actorId:owner.id})).id);
  const {detachTaskMatter,attachMatter,memberKey}=await import("../server/core/matters");
  const oldScope=(await store.object<any>("matter:"+bot.id,oldMatterId)).scope;
  const bindingBefore=(await store.object<any>("matter-members:"+bot.id+":"+oldMatterId,memberKey((await employee.findTask(lateTask))!))).binding;
  assert.equal(priorSaved.savedMember,bindingBefore);
  await employee.updateTask(lateTask,t=>detachTaskMatter(store,bot.id,owner.id,t));
  const detached=(await employee.findTask(lateTask))!;assert.notEqual(detached.matterId,oldMatterId);assert.equal(detached.workSession,lateSession);
  assert(!(await get(lateRail)).cards.some((x:any)=>liveIds.includes(x.version)));
  await get(lateRail+"&exact="+encodeURIComponent(l2.key),404);
  await employee.updateTask(lateTask,async t=>{assert(await attachMatter(store,bot.id,owner.id,t,(await employee.findTask(sibling))!,oldScope));});
  const rebound=(await employee.findTask(lateTask))!;assert.equal(rebound.matterId,oldMatterId);assert.equal(rebound.workSession,lateSession);
  const bindingAfter=(await store.object<any>("matter-members:"+bot.id+":"+oldMatterId,memberKey(rebound))).binding;
  assert.notEqual(bindingAfter,bindingBefore);
  assert(!(await get(lateRail)).cards.some((x:any)=>liveIds.includes(x.version)));
  await get(lateRail+"&exact="+encodeURIComponent(l4.key),404);
  let reboundPublished="",reboundSaved="";
  await employee.updateTask(lateTask,async t=>{
   t.status="done";assert.equal(t.workSession,lateSession);
   const v=await saveDeliveryVersion(store,bot.id,t,"重新归属后真实发布","final",undefined,"重新归属后真实发布正文");assert(v);reboundPublished=v.version.id;assert.equal(v.version.revisionFamily,t.deliveryVersions!.find(x=>x.id===liveIds[2])!.revisionFamily);
   const p=await employee.profile();await (employee as any).publishFinalDeliveryToChat(p.chatSession||(await employee.chat(owner.id)).id,t,{role:"assistant",delivery:true,conclusion:"success",text:"重新归属后真实发布",deliveryVersion:v.version,tasks:[{id:t.id,title:t.title,status:"done"}]},false);
   const newer=await saveDeliveryVersion(store,bot.id,t,"重新归属后真实保存","final",undefined,"重新归属后真实保存正文");assert(newer);reboundSaved=newer.version.id;assert.equal(newer.version.revisionFamily,v.version.revisionFamily);
  });
  const newBindingRail=(await get(lateRail)).cards.filter((c:any)=>c.kind==="report"||c.kind==="archive_report");
  assert.deepEqual(newBindingRail.map((c:any)=>c.version),[reboundPublished]);
  const rb=await liveExact(newBindingRail[0].key);assert(!rb.older&&rb.newer);
  const rbSaved=await liveExact(rb.newer);assert.equal(rbSaved.version,reboundSaved);assert.equal(rbSaved.older,rb.key);
  assert.equal((await get(base+"/tasks/"+lateTask+"/delivery-versions/"+liveIds[1])).body,"真实后续版本 2 正文","original authorized task history must not be deleted");
  await get(lateRail+"&exact="+encodeURIComponent(l2.key),404);
  // Real current HTML-only step via the ordinary host publication path.
  const nativeTask=String((await employee.execute("",{action:"add",kind:"todo",title:"原生纯网页",text:"原生网页"})).value.id);
  const nativeSession=await store.newSession({employeeId:bot.id,taskId:nativeTask,ownerId:owner.id,cwd:dir});
  await employee.updateTask(nativeTask,t=>{t.status="running";t.workSession=nativeSession.id;t.plan=[{content:"网页",status:"in_progress"}];});
  const args={step:1,label:"原生纯网页",preview:{dir:"fixture",title:"原生网页"}};
  await store.append(nativeSession.id,{role:"assistant",calls:[{id:"fixture-preview-call",name:"task_progress",arguments:{stepOutput:args}}]});
  const newHtml=Buffer.from("<html><body>原生真实网页</body></html>"),nativePreview={title:"原生网页",entry:"index.html",files:[{relPath:"index.html",data:newHtml}],totalBytes:newHtml.length};
  employee.busy.set(nativeTask,{session:nativeSession.id,computer:false});
  const published=await employee.execute(nativeTask,{action:"progress",text:"提交实际网页",stepOutput:args},undefined,undefined,[],nativePreview);
  employee.busy.delete(nativeTask);assert.ok(published.value?.stepOutput,JSON.stringify(published.value));
  const nativeMatter=(await employee.findTask(nativeTask))!.matterId!;
  const nativeCard=(await get(feed+"?matter="+nativeMatter)).cards[0],nativeExact=await exactVersion(nativeCard.key);
  const nativeURL=nativeExact.urls[0].url;assert(nativeURL.startsWith("/preview/"));assert.equal(nativeExact.detail,"");
  assert((await (await fetch(origin+nativeURL,{headers})).text()).includes("原生真实网页"));
  headers=viewerHeaders;assert((await exactVersion(nativeCard.key)).urls.some((x:any)=>x.url===nativeURL));
  headers=ownerHeaders;
  const pv=(await employee.findTask(nativeTask))!.stepOutputs!.at(-1)!.preview!,record=await store.object<any>("preview",pv.id);
  assert(record);await store.save("preview",pv.id,{...record,taskId:task.id});
  const invalid=await exactVersion(nativeCard.key);assert(invalid.previewUnavailable&&!invalid.urls.length,"cross-task preview reference cannot be newly presented");
  await store.save("preview",pv.id,record);
  assert((await exactVersion(nativeCard.key)).urls[0].url===nativeURL);
  const state=await store.all("SELECT kind,id,data FROM objects WHERE kind LIKE 'bot-archive%' ORDER BY kind,id");
  await get(feed);assert.deepEqual(await store.all("SELECT kind,id,data FROM objects WHERE kind LIKE 'bot-archive%' ORDER BY kind,id"),state);
  await post(base+"/sharing",{userId:viewer.id,access:"revoked"});headers=viewerHeaders;await get(feed,404);await get(matterRail+"&exact="+encodeURIComponent(r3.key),404);assert.equal((await fetch(origin+nativeURL,{headers,redirect:"manual"})).status,404);headers=ownerHeaders;
});
