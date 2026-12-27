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
  headers=viewerHeaders;const sharedMixed=(await get(feed+"?matter="+mixedMatter)).cards;assert.equal(sharedMixed.length,1);assert.equal(sharedMixed[0].version,n3);
  const s3=await exactVersion(sharedMixed[0].key);assert((await exactVersion(s3.older)).version===n1);assert(!s3.newer);await get(feed+"?exact="+encodeURIComponent(x2.key),404);headers=ownerHeaders;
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
  await post(base+"/sharing",{userId:viewer.id,access:"revoked"});headers=viewerHeaders;await get(feed,404);assert.equal((await fetch(origin+nativeURL,{headers,redirect:"manual"})).status,404);headers=ownerHeaders;
});
