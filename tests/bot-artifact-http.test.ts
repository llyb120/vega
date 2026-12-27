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

test("Bot-wide true publications have one stable source-ordered page, exact families, scoped history and no GET index repair",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-bot-artifact-http-")),app=createApp().use(authMiddleware).use("/api",apiHandler);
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
  const {indexMatterStep}=await import("../server/core/matter-outcomes");
  const {saveDeliveryVersion,VersionFiles}=await import("../server/core/delivery-versions");
  const sessions=new Map<string,string>();
  const create=async(title:string)=>String((await employee.execute("",{action:"add",kind:"todo",title,text:title})).value.id);
  const publishStep=async(task:string,label:string,body:string)=>{
    if(!sessions.has(task)){
      const id=(await store.newSession({employeeId:bot.id,ownerId:owner.id,taskId:task,cwd:dir})).id;sessions.set(task,id);
      await employee.updateTask(task,t=>{t.status="running";t.workSession=id;t.plan=[{content:"提交实际产物",status:"in_progress"}];});
    }
    const session=sessions.get(task)!;
    employee.busy.set(task,{session,computer:false});
    try{
      const m=await store.append(session,{role:"assistant",model:"fixture/model",text:body});
      const r=await employee.execute(task,{action:"progress",text:"提交实际产物",stepOutput:{step:1,label,ref:m.seq}});
      assert(r.value?.stepOutput,JSON.stringify(r.value));
    }finally{employee.busy.delete(task);}
  };
  const a=await create("同名事项"),b=await create("同名事项");
  await publishStep(a,"同名产物","甲初版：十二元。");await publishStep(b,"同名产物","乙独立产物：八元。");
  const ids:string[]=[];
  for(let i=0;i<32;i++){const id=await create("独立事项 "+i);ids.push(id);await publishStep(id,"独立产物 "+i,"原始产物 "+i+"。");}
  await publishStep(a,"同名产物","甲最新版：十一元。");
  const ma=(await employee.findTask(a))!.matterId!,mb=(await employee.findTask(b))!.matterId!;
  assert.notEqual(ma,mb);
  // The host global index doesn't exist on the baseline. First actual red
  // must be an HTTP miss, not a mocked feed or a per-matter approximation.
  const queries:{sql:string;args:unknown[]}[]=[],readAll=store.all.bind(store);
  const spy=t.mock.method(store,"all",(sql:string,...args:unknown[])=>{queries.push({sql,args});return readAll(sql,...args);});
  let first:any;try{first=await get(feed+"?limit=2");}finally{spy.mock.restore();}
  const seek=queries.find(q=>q.sql.includes("ORDER BY id DESC LIMIT")&&q.args[0]==="bot-artifact:"+bot.id);
  assert(seek,"one Bot-wide PK seek, not each matter");
  assert((await readAll("EXPLAIN QUERY PLAN "+seek.sql,...seek.args)).some(q=>/SEARCH objects .*INDEX .*kind=/.test(q.detail)),JSON.stringify(queries));
  assert(!queries.some(q=>q.sql.includes("ORDER BY id DESC LIMIT")&&String(q.args[0]).startsWith("matter-feed:")),"global page traversed independent matter streams");
  assert.equal(first.cards.length,2);assert(first.before);
  assert.equal(first.cards[0].matter.id,ma);assert.equal(first.cards[0].text,"甲最新版：十一元。");
  const all:any[]=[...first.cards];let cursor=first.before,firstKey=first.cards[0].key;
  for(let i=0;cursor&&i<100;i++){
    const p=await get(feed+"?limit=3&before="+encodeURIComponent(cursor));all.push(...p.cards);cursor=p.before;
  }
  assert(!cursor);assert.equal(all.length,34);assert.equal(new Set(all.map(x=>x.key)).size,34);
  assert.deepEqual(all.map(x=>x.key),all.map(x=>x.key).sort().reverse());
  assert.equal(all.filter(x=>x.matter.id===ma).length,1);
  assert.equal(all.filter(x=>x.matter.id===mb).length,1);
  const focused=await get(feed+"?matter="+ma);assert.equal(focused.cards.length,1);
  const current=(await get(feed+"?exact="+encodeURIComponent(firstKey))).card;
  assert(current.older);assert.equal(current.detail,"甲最新版：十一元。");
  const previousVersion=(await get(feed+"?exact="+encodeURIComponent(current.older))).card;
  assert.equal(previousVersion.detail,"甲初版：十二元。");assert.equal(previousVersion.newer,current.key);assert.equal(previousVersion.matter.id,ma);
  await get(feed+"?exact="+encodeURIComponent(current.older)+"&matter="+mb,404);
  await get(feed+"?before="+(first.before[0]==="a"?"b":"a")+first.before.slice(1),400);
  headers=viewerHeaders;
  await get(feed+"?before="+encodeURIComponent(first.before),400);
  const publicView=await get(feed+"?limit=2");assert.equal(publicView.cards[0].matter.id,ma);
  headers=outsiderHeaders;await get(feed,404);headers=ownerHeaders;
  const unrelated=await post("/employees",{name:"另一隔离 BOT",cwd:dir}),otherPath="/employees/"+unrelated.id+"/artifact-feed";
  assert.equal((await get(otherPath)).cards.length,0);await get(otherPath+"?exact="+encodeURIComponent(firstKey),404);
  // Authentic fully qualified pointer identity, not an unchecked index row.
  const indexKind="bot-artifact:"+bot.id,originalPointer=await store.object<any>(indexKind,firstKey);
  assert(originalPointer);
  await store.save(indexKind,firstKey,{...originalPointer,identity:"0".repeat(64)});
  try{await get(feed+"?exact="+encodeURIComponent(firstKey),404);assert(!(await get(feed+"?limit=2")).cards.some((v:any)=>v.key===firstKey));}
  finally{await store.save(indexKind,firstKey,originalPointer);}
  // Actual file-backed report versions, with publicly published snapshot
  // and original attachment source. Never use draft/summary as evidence.
  const reportTask=await create("独立报告"),session=(await store.newSession({employeeId:bot.id,ownerId:owner.id,taskId:reportTask,cwd:dir})).id;
  let reportV1="",reportV2="";
  await employee.updateTask(reportTask,async t=>{
    t.status="done";t.workSession=session;
    const attachment=new VersionFiles();await attachment.stage(store,bot.id,t,[{name:"原始附件.txt",data:Buffer.from("V1 原始字节")}]);
    const v=await saveDeliveryVersion(store,bot.id,t,"报告初版","final",attachment,"原始报告全文");assert(v);reportV1=v.version.id;
    const p=await employee.profile();await (employee as any).publishFinalDeliveryToChat(p.chatSession||(await employee.chat(owner.id)).id,t,{role:"assistant",delivery:true,conclusion:"success",text:"报告初版",deliveryVersion:v.version,tasks:[{id:reportTask,title:"独立报告",status:"done"}]},false);
  });
  await employee.updateTask(reportTask,async t=>{
    t.status="done";const v=await saveDeliveryVersion(store,bot.id,t,"报告修订版","final",undefined,"修订后的报告全文");assert(v);reportV2=v.version.id;
    const p=await employee.profile();await (employee as any).publishFinalDeliveryToChat(p.chatSession||(await employee.chat(owner.id)).id,t,{role:"assistant",delivery:true,conclusion:"success",text:"报告修订版",deliveryVersion:v.version,tasks:[{id:reportTask,title:"独立报告",status:"done"}]},false);
  });
  await employee.updateTask(reportTask,async t=>{
    const privateDraft=await saveDeliveryVersion(store,bot.id,t,"PRIVATE_UNPUBLISHED","draft",undefined,"PRIVATE_UNPUBLISHED",undefined,false,undefined,undefined,owner.id);
    assert(privateDraft&&privateDraft.version.ownerOnly===owner.id);
  });
  const rp=(await get(feed+"?matter="+(await employee.findTask(reportTask))!.matterId)).cards;
  assert.equal(rp.length,1);assert.equal(rp[0].version,reportV2);assert(!JSON.stringify(rp).includes("PRIVATE_UNPUBLISHED"));
  const rendered=(await get(feed+"?exact="+encodeURIComponent(rp[0].key))).card;
  const old=(await get(feed+"?exact="+encodeURIComponent(rendered.older))).card;
  assert.equal(old.version,reportV1);assert.equal(old.newer,rp[0].key);
  const snapshot=await get(base+"/tasks/"+reportTask+"/delivery-versions/"+reportV1);assert.equal(snapshot.body,"原始报告全文");
  const attachment=await fetch(origin+"/api"+base+"/tasks/"+reportTask+"/delivery-versions/"+reportV1+"/files/0",{headers});assert(attachment.ok);assert.equal(await attachment.text(),"V1 原始字节");
  // Exact original-version notes must not mutate the live task or another
  // delivery. The actual browser editor uses these same authenticated routes.
  const notePath=(v:string)=>base+"/tasks/"+reportTask+"/delivery-versions/"+v+"/annotations";
  const note={target:-1,version:0,mode:"save",notes:[{start:0,quote:"原始报告全文",comment:"仅第一版批注"}]};
  const originalTaskReviews=(await employee.findTask(reportTask))!.artifactReviews;
  assert.equal((await get(notePath(reportV1))).task.result,"原始报告全文");
  assert.equal((await post(notePath(reportV1),note)).review.version,1);
  assert.equal((await get(notePath(reportV1))).task.artifactReviews[0].notes[0].comment,"仅第一版批注");
  assert.deepEqual((await get(notePath(reportV2))).task.artifactReviews,[]);
  assert.deepEqual((await employee.findTask(reportTask))!.artifactReviews,originalTaskReviews);
  await post(notePath(reportV1),note,400);
  await post(notePath(reportV2),note,400);
  await post(notePath(reportV1),{...note,mode:"follow_up"},400);
  assert.equal((await get(base+"/tasks/"+reportTask+"/delivery-versions/"+reportV1)).body,"原始报告全文");
  const stepNotePath=base+"/tasks/"+a+"/artifacts/annotations/"+current.stepSource;
  const stepDoc=await get(stepNotePath);assert.equal(stepDoc.writable,true);
  assert.equal(stepDoc.task.stepOutputs[0].text,"甲最新版：十一元。");
  const stepNote={target:stepDoc.target,version:0,mode:"save",expectedStepSource:stepDoc.source,notes:[{start:0,quote:"甲最新版：十一元。",comment:"保留此原件"}]};
  await post(base+"/control",{id:a,action:"annotate",review:stepNote});
  assert.equal((await get(stepNotePath)).task.artifactReviews[0].notes[0].comment,"保留此原件");
  await post(base+"/control",{id:a,action:"annotate",review:{...stepNote,target:stepDoc.target-1}},400);
  // A formerly eligible exact editor cannot save after its source becomes
  // read-only or is retired. This is a local synthetic task, never a real user.
  const nextStepNote={...stepNote,version:1,notes:[{...stepNote.notes[0],comment:"过期编辑器"}]};
  await employee.updateTask(a,t=>{t.status="cancelled";},{schedule:false,notify:false});
  assert.equal((await get(stepNotePath)).writable,false);
  await post(base+"/control",{id:a,action:"annotate",review:nextStepNote},403);
  await employee.updateTask(a,t=>{t.status="running";},{schedule:false,notify:false});
  const oldStepSession=(await employee.findTask(a))!.stepOutputs![stepDoc.target].session;
  await store.save("retired-session-context",oldStepSession,{generation:"synthetic-new-history-incarnation",ids:[],sources:[]});
  try{
    await get(stepNotePath,404);
    await post(base+"/control",{id:a,action:"annotate",review:nextStepNote},404);
  }finally{await store.remove("retired-session-context",oldStepSession);}
  assert.equal((await get(stepNotePath)).task.artifactReviews[0].version,1);

  let savedOnly="";
  await employee.updateTask(reportTask,async t=>{const v=await saveDeliveryVersion(store,bot.id,t,"未发布的保存版","final",undefined,"原版保存未发布");assert(v);savedOnly=v.version.id;});
  assert.equal((await get(notePath(savedOnly))).task.result,"原版保存未发布");
  headers=viewerHeaders;
  await get(notePath(savedOnly),404);
  assert.equal((await get(notePath(reportV1))).writable,false);
  await post(notePath(reportV2),note,403);
  assert.equal((await get(stepNotePath)).writable,false);
  await post(base+"/control",{id:a,action:"annotate",review:stepNote},403);
  headers=outsiderHeaders;await get(notePath(reportV1),404);await get(stepNotePath,404);headers=ownerHeaders;
  // A legitimately granted synthetic member may save the exact published
  // original. The same editor becomes non-writable immediately on revoke.
  await post(base+"/sharing",{userId:outsider.id,access:"use"});
  headers=outsiderHeaders;const memberStep=await get(stepNotePath);assert.equal(memberStep.writable,true);
  await post(base+"/control",{id:a,action:"annotate",review:{...nextStepNote,notes:[{...stepNote.notes[0],comment:"共享成员批注"}]}});
  const memberSaved=await get(stepNotePath);assert.equal(memberSaved.task.artifactReviews[0].version,2);
  headers=ownerHeaders;await post(base+"/sharing",{userId:outsider.id,access:"revoked"});
  headers=outsiderHeaders;await get(stepNotePath,404);
  await post(base+"/control",{id:a,action:"annotate",review:{...nextStepNote,version:2}},404);
  headers=ownerHeaders;assert.equal((await get(stepNotePath)).task.artifactReviews[0].notes[0].comment,"共享成员批注");

  const before=await get(feed+"?limit=1"),expected=await get(feed+"?limit=50"),prior=expected.cards.map((x:any)=>x.key);
  // Actual host records may arrive with an old observed timestamp. The
  // global insertion watermark must exclude that later event on old pages.
  const late=await create("后到旧时间的真实记录"),lateSession=(await store.newSession({employeeId:bot.id,ownerId:owner.id,taskId:late,cwd:dir})).id;
  await employee.updateTask(late,async t=>{t.status="done";const s={at:1,session:lateSession,ref:1,fingerprint:"synthetic-late",step:1,explicitLabel:true,label:"后到记录",text:"后到旧时间。"};(t.stepOutputs||=[]).push(s as any);await indexMatterStep(store,bot.id,owner.id,t,s);});
  await publishStep(a,"同名产物","甲随后新版：十元。");
  let next=before.before;const walk=[...before.cards];
  for(let i=0;next&&i<70;i++){const p=await get(feed+"?limit=5&before="+encodeURIComponent(next));walk.push(...p.cards);next=p.before;}
  assert(!next);assert.deepEqual(walk.map((x:any)=>x.key),prior,"old global page changed after real late/backdated insert/revision");
  assert((await get(feed+"?limit=50")).cards.some((x:any)=>x.title==="后到记录"));
  const indexState=()=>store.all("SELECT kind,id,data FROM objects WHERE kind LIKE 'bot-artifact%' ORDER BY kind,id");
  const beforeRead=await indexState();await get(feed+"?limit=2");assert.deepEqual(await indexState(),beforeRead,"GET repaired or mutated publication index");
  // Simulate an upgrade with only the existing immutable native event
  // references retained, not copied report bodies from another source.
  const {backfillBotArtifacts,artifactIndexing}=await import("../server/core/bot-artifact-index");
  for(let i=0;i<100&&await artifactIndexing(store);i++)await new Promise(r=>setTimeout(r,5));
  assert(!await artifactIndexing(store));
  await store.transaction(async()=>{
    const rows=await store.all("SELECT kind,id FROM objects WHERE kind LIKE 'bot-artifact:%' OR kind LIKE 'bot-artifact-family:%' OR kind LIKE 'bot-artifact-head:%' OR kind='bot-artifact-water' OR kind LIKE 'bot-artifact-public:%' OR kind LIKE 'bot-artifact-public-family:%' OR kind LIKE 'bot-artifact-public-head:%' OR kind='bot-artifact-public-water'");
    for(const r of rows)await store.remove(r.kind,r.id);
    await store.remove("bot-artifact-maintenance","native-v2");
  });
  const backfillQueries:{sql:string;args:unknown[]}[]=[];
  const baseOne=store.one.bind(store),backfillSpy=t.mock.method(store,"one",(sql:string,...args:unknown[])=>{backfillQueries.push({sql,args});return baseOne(sql,...args);});
  try{await backfillBotArtifacts(store,new AbortController().signal);}finally{backfillSpy.mock.restore();}
  const scan=backfillQueries.find(x=>x.sql.includes("WHERE kind>=? AND kind<?")&&x.args[0]==="matter:");
  assert(scan,"backfill must first seek actual registry kind range");
  assert((await readAll("EXPLAIN QUERY PLAN "+scan.sql,...scan.args)).some(x=>/SEARCH objects .*INDEX .*kind[><=]/.test(x.detail)),JSON.stringify(scan));  const rebuilt=await get(feed+"?limit=50");assert(rebuilt.cards.some((v:any)=>v.version===reportV2));
  assert.equal(rebuilt.cards.filter((v:any)=>v.matter.id===ma).length,1);
  assert.equal(rebuilt.cards.find((v:any)=>v.matter.id===ma).text,"甲随后新版：十元。");
  assert(!rebuilt.indexing);
  // A real revision family can retain valid original and current sources
  // while a long intermediate range was pruned. Previous/next must seek
  // through those dangling refs rather than stopping after one raw page.
  const long=await create("长版本历史");
  for(let i=0;i<20;i++)await publishStep(long,"同族多版本","同族版本 "+i+"。");
  await employee.updateTask(long,t=>{const old=t.stepOutputs!;t.stepOutputs=[old[0],old.at(-1)!];});
  const longFeed=await get(feed+"?matter="+(await employee.findTask(long))!.matterId);
  assert.equal(longFeed.cards.length,1);assert.equal(longFeed.cards[0].text,"同族版本 19。");
  const longHead=(await get(feed+"?exact="+encodeURIComponent(longFeed.cards[0].key))).card;
  assert(longHead.older);const longOld=(await get(feed+"?exact="+encodeURIComponent(longHead.older))).card;
  assert.equal(longOld.detail,"同族版本 0。");assert.equal(longOld.newer,longHead.key);
  const longRail=base+"/tasks/"+long+"/matter-feed?lane=timeline";
  const rail=(await get(longRail)).cards;assert.equal(rail.length,1);
  const exactRail=async(k:string)=>(await get(longRail+"&exact="+encodeURIComponent(k))).card;
  const railHead=await exactRail(rail[0].key);assert(railHead.older);
  const railOld=await exactRail(railHead.older);assert.equal(railOld.detail,"同族版本 0。");assert.equal(railOld.newer,railHead.key);
  // While the secondary artifact index is partially rebuilding, the
  // authoritative native matter family must still navigate correctly.
  const maintenance=await store.object<any>("bot-artifact-maintenance","native-v2");
  const oldIndex=await store.object<any>(indexKind,longOld.key);assert(oldIndex);
  await store.remove(indexKind,longOld.key);await store.save("bot-artifact-maintenance","native-v2",{});
  try{const rebuilding=await exactRail(railHead.key);assert.equal(rebuilding.older,railOld.key);}
  finally{await store.save(indexKind,longOld.key,oldIndex);await store.save("bot-artifact-maintenance","native-v2",maintenance);}
  headers=ownerHeaders;await post(base+"/sharing",{userId:viewer.id,access:"revoked"});
  headers=viewerHeaders;await get(feed,404);await get(notePath(reportV1),404);await get(stepNotePath,404);headers=ownerHeaders;
});
