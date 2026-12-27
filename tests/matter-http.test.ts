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
import { matterIntentState } from "../web/src/matter-intent-view.js";

test("real matter HTTP API paginates current scoped intent, leaves legacy reads unchanged, and rechecks shared/revoked access",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-matter-http-")),app=createApp().use(authMiddleware).use("/api",apiHandler);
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
  await employee.updateProfile(p=>{p.experimentalAlignment=true;});
  const alice=await instance.auth.add({username:"matter-member",role:"operator",password});
  const viewer=await instance.auth.add({username:"matter-viewer",role:"viewer",password});
  await instance.auth.add({username:"matter-outsider",role:"operator",password});
  await post(base+"/sharing",{userId:alice.id,access:"use"});await post(base+"/sharing",{userId:viewer.id,access:"read"});
  const aId=(await employee.execute("",{action:"add",kind:"todo",title:"实际事项标题",text:"原始需求"})).value.id;
  const version={version:1,revision:0,at:123,goal:"原始验收目标",acceptance:"真实目标",counterexample:"反例"};
  await employee.updateTask(aId,task=>{task.status="done";task.requirementHistory=[version];task.revision=0;});
  const re=await employee.control({action:"redispatch",id:aId,confirmed:true},undefined,true,undefined,{source:"ui_control",actorId:owner.id});
  const bId=re.id;
  await employee.updateTask(bId,task=>{task.requirementHistory=[{...version,at:456,revision:1,goal:"合法后续需求"}];task.revision=1;task.progress=[{at:789,text:"实际进度"}];});
  const route=(id:string)=>base+"/tasks/"+id+"/matter";
  const page=await get(route(aId)+"?limit=1");
  assert.equal(page.registered,true);assert.match(page.matterId,/^mt[0-9a-f]{32}$/);assert.equal(page.tasks.length,1);assert.equal(page.hasMore,true);assert.ok(page.nextBefore);
  const next=await get(route(aId)+"?limit=1&before="+encodeURIComponent(page.nextBefore));assert.equal(next.hasMore,false);
  assert.deepEqual(new Set([page.tasks[0].id,next.tasks[0].id]),new Set([aId,bId]));
  const whole=await get(route(aId));const continuation=whole.tasks.find((x:any)=>x.id===bId);
  assert.equal(continuation.revision,1);assert.equal(continuation.requirementHistory[0].goal,"合法后续需求");assert.equal(continuation.requirementHistory[0].at,456);
  assert.deepEqual(continuation.progress,{at:789,text:"实际进度"});assert.equal(whole.title,"实际事项标题");
  const taskList=await get(base);assert(taskList.tasks.some((x:any)=>x.id===aId&&x.matterId===whole.matterId));
  const legacyId="legacy-unregistered-matter-task";
  const legacy={id:legacyId,employeeId:bot.id,creatorId:owner.id,title:"历史独立任务",text:"旧要求",status:"done",profile:"lightweight",cwd:dir,owner:{token:"",name:""},createdAt:1,plan:[],progress:[]};
  await store.putEmployeeTask(bot.id,legacyId,false,legacy.createdAt,JSON.stringify(legacy));
  const count=async()=>Number((await store.one("SELECT count(*) n FROM objects WHERE kind=?","matter:"+bot.id))?.n||0),before=await count();
  const old=await get(route(legacyId));assert.equal(old.registered,false);assert.equal(old.matterId,null);assert.deepEqual(old.tasks.map((x:any)=>x.id),[legacyId]);
  assert.equal(await count(),before);assert.equal((await employee.findTask(legacyId))?.matterId,undefined,"GET must never materialize a legacy identity");
  assert.deepEqual((await get(route(legacyId)+"?view=active")).tasks,[]);
  await get(route(aId)+"?view=all",400);
  await get(route(aId)+"?view=active&view=all",400);
  await get(route(aId)+"?limit=51",400);await get(route(aId)+"?before=wrong",400);
  const login=async(username:string)=>{headers={Origin:origin,"Content-Type":"application/json"};await post("/auth/login",{username,password});return headers;};
  const readHeaders=await login("matter-viewer");headers=ownerHeaders;
  await t.test("unified read-only history: originals, real parent/retry links, unrelated and exceptional records",async()=>{
    const all="/matters?view=directory",records=(id:string,lane="outcomes")=>base+"/matters?view=records&anchor="+encodeURIComponent(id)+"&lane="+lane;
    const rows:any[]=[];
    const add=async(id:string,attrs:any={})=>{
      const t={...legacy,id,createdAt:legacy.createdAt+1000+rows.length,...attrs};
      rows.push(t);await store.putEmployeeTask(bot.id,t.id,["running","waiting"].includes(t.status),t.createdAt,JSON.stringify(t));return t;
    };
    const root=await add("hist-real-root",{chainId:"chain-synthetic",chainSeq:1,title:"同名",requirementHistory:[version]});
    const follow=await add("hist-real-follow",{chainId:root.chainId,chainSeq:2,parentId:root.id,origin:root.id,edgeKind:"follow_up",status:"running",requirementHistory:[version]});
    const retry=await add("hist-real-retry",{chainId:root.chainId,chainSeq:3,retryOf:follow.id,origin:follow.id,edgeKind:"retry",status:"sealed",requirementHistory:[version]});
    const same=await add("hist-independent",{title:"同名"}),unknown=await add("hist-incomplete",{chainId:root.chainId,chainSeq:4,parentId:root.id,edgeKind:"fork"});
    const cross=await add("hist-cross",{chainId:root.chainId,chainSeq:5,parentId:root.id,edgeKind:"follow_up",creatorId:alice.id});
    const rsi=await add("hist-unproven-grant",{rsi:{kind:"work",planId:root.id},chainId:root.chainId,chainSeq:6,parentId:root.id,edgeKind:"follow_up"});
    const privateVersion=await add("hist-private-intent",{status:"running",deliveryVersions:[{id:"private",status:"draft",ownerOnly:owner.id}],requirementHistory:[{...version,goal:"PRIVATE_ARCHIVE_MARKER"}]});
    const existing=(await employee.findTask(aId))!;
    const currentChild=await add("hist-current-child",{createdAt:existing.createdAt+5000,title:"旧续作仍可打开",chainId:existing.chainId,chainSeq:990,parentId:aId,origin:aId,edgeKind:"follow_up"});
    const pub=await add("hist-real-report",{chainId:root.chainId,chainSeq:8,edgeKind:"subtask",parentId:follow.id,origin:follow.id});
    pub.workSession=(await store.newSession({employeeId:bot.id,ownerId:owner.id,taskId:pub.id,cwd:dir})).id;
    const {saveDeliveryVersion,VersionFiles}=await import("../server/core/delivery-versions");
    const attachment=new VersionFiles(),bytes=Buffer.from("历史附件原始字节");
    await attachment.stage(store,bot.id,pub,[{name:"归档.txt",data:bytes}]);
    const first=await saveDeliveryVersion(store,bot.id,pub,"第一版真实结论","final",attachment,"第一版冻结正文");
    const latest=await saveDeliveryVersion(store,bot.id,pub,"第二版真实结论","final",undefined,"第二版冻结正文");
    await store.putEmployeeTask(bot.id,pub.id,false,pub.createdAt,JSON.stringify(pub));
    const beforeRows=await store.employeeTasks(bot.id),beforeRegistry=await count();
    try{
      let leave!:()=>void,ready!:()=>void;const entered=new Promise<void>(r=>ready=r),hold=new Promise<void>(r=>leave=r);
      const writer=store.transaction(async()=>{ready();await hold;});await entered;
      let catalogue:any;
      try{
        catalogue=await Promise.race([get(base+all),new Promise((_,reject)=>{const t=setTimeout(()=>reject(Error("matter navigation waited for unrelated writer")),3000);t.unref();})]);
      }finally{leave();await writer;}
      const anchors=catalogue.items.map((r:any)=>r.anchor);
      for(const v of [root,same,unknown,cross,rsi,privateVersion])assert(anchors.includes(v.id),v.id);
      for(const v of [follow,retry,pub,currentChild])assert(!anchors.includes(v.id),v.id);
      const original=await get(records(root.id));
      assert.deepEqual(original.records.map((r:any)=>r.task),[pub.id,retry.id,follow.id,root.id]);
      assert.equal(original.records[0].version,latest!.version.id);
      assert.equal(original.records[0].excerpt,undefined,"frozen body opening is not a published conclusion summary");
      assert.equal((await get(base+"/tasks/"+pub.id+"/delivery-versions/"+original.records[0].version)).body,"第二版冻结正文");
      const originalPath=base+"/tasks/"+pub.id+"/delivery-versions/"+first!.version.id;
      assert.equal((await get(originalPath)).body,"第一版冻结正文");const file=await fetch(origin+"/api"+originalPath+"/files/0",{headers});
      assert(file.ok);assert.equal(await file.text(),"历史附件原始字节");
      assert.equal((await get(base+all+"&from="+pub.id)).focused.anchor,root.id);
      assert.deepEqual((await get(records(root.id,"intents"))).records.map((r:any)=>r.task),[follow.id],"terminal intents remain hidden");
      assert((await get(records(aId))).records.some((r:any)=>r.task===currentChild.id),"existing genuine registered member remains canonical");
      assert.equal((await get(records(rsi.id))).records.length,1);
      headers=readHeaders;assert(!(await get(base+all)).items.some((r:any)=>r.anchor===rsi.id));await get(records(rsi.id),404);
      assert.equal((await get(records(privateVersion.id,"intents"))).records.length,0);
      headers=ownerHeaders;
      const twice=await get(base+all);assert.deepEqual(twice,catalogue);
      assert.equal(await count(),beforeRegistry);assert.deepEqual(await store.employeeTasks(bot.id),beforeRows);
    }finally{headers=ownerHeaders;for(const t of rows)await store.deleteEmployeeTask(t.id);}
  });
  await t.test("active-only pages qualify exact active members before LIMIT, with stable ties, stale rows and terminal transitions",async()=>{
    const registered=(await employee.findTask(aId))!, rootKey=String(registered.createdAt).padStart(16,"0")+":"+aId;
    const kind="matter-members:"+bot.id+":"+whole.matterId;
    const {scopeKey}=await store.object<{scopeKey:string}>(kind,rootKey) as {scopeKey:string};
    // Verify BOTH first and subsequent pages use active-task + exact member
    // index seeks. Run EXPLAIN on the actual SQL (not an approximating query).
    const actualSql:{sql:string;args:unknown[]}[]=[],all=store.all.bind(store);
    const capture=t.mock.method(store,"all",(sql:string,...args:unknown[])=>{actualSql.push({sql,args});return all(sql,...args);});
    try{
      await store.activeMatterMembers(bot.id,kind,2);
      await store.activeMatterMembers(bot.id,kind,2,rootKey);
    }finally{capture.mock.restore();}
    assert.equal(actualSql.length,2);
    for(const {sql,args} of actualSql){
      const plan=(await all("EXPLAIN QUERY PLAN "+sql,...args)).map(r=>r.detail).join(" | ");
      assert.match(plan,/SEARCH t .*INDEX .*\(employee=\? AND active=\?\)/);
      assert.match(plan,/SEARCH m .*\(kind=\? AND id=\?\)/);assert(!plan.includes("SCAN "));
    }
    const newestAt=Math.max(registered.createdAt,(await employee.findTask(bId))!.createdAt);
    const seeded:string[]=[],active:string[]=[];
    // Rows and membership keys have the same shape as the writer. Intentionally
    // place 40 terminal + forged/stale entries BEFORE all 35 old active entries.
    for(let i=0;i<80;i++){
      const id="fixture-active-view-"+String(i).padStart(3,"0"),live=i<35||i>=75;
      const status=i%7,createdAt=newestAt+500+i-(i%2);
      const task={...registered,id,createdAt,status:live?["waiting","approval","deferred","recovering","review_paused","queued","running"][status]:"done"};
      const key=String(createdAt).padStart(16,"0")+":"+id;
      await store.putEmployeeTask(bot.id,id,live,createdAt,JSON.stringify(task));
      await store.save(kind,key,{taskId:id,scopeKey:i>=75?"foreign scope":scopeKey});
      seeded.push(id);if(i<35)active.push(id);
    }
    try{
      for(const actor of [ownerHeaders,readHeaders]){
        headers=actor;
        const first=await get(route(aId)+"?view=active"),second=await get(route(aId)+"?view=active&before="+encodeURIComponent(first.nextBefore));
        assert.equal(first.view,"active");assert.equal(first.tasks.length,30);assert(first.hasMore);assert(!second.hasMore);
        const ids=[...first.tasks,...second.tasks].map(t=>t.id);
        assert.deepEqual(ids,[...active].reverse().concat(bId));assert(!ids.includes(aId));
        const historical=await get(route(aId));assert(!("view" in historical));assert(historical.tasks.some((t:any)=>t.status==="done"));
      }
      await employee.updateTask(bId,t=>{t.status="done";});
      assert(!(await get(route(aId)+"?view=active&limit=1&before="+String(newestAt+100).padStart(16,"0")+":z")).tasks.some((t:any)=>t.id===bId));
      await employee.updateTask(bId,t=>{t.status="waiting";});
      assert.deepEqual((await get(route(aId)+"?view=active&limit=1&before="+String(newestAt+500).padStart(16,"0")+":0")).tasks.map((t:any)=>t.id),[bId]);
    }finally{
      headers=ownerHeaders;
      for(const id of seeded){
        const row=await store.employeeTask(id);
        await store.remove(kind,String(row!.task.createdAt).padStart(16,"0")+":"+id);
        await store.run("DELETE FROM employee_tasks WHERE employee=? AND id=?",bot.id,id);
      }
    }
  });
  await t.test("published matter feed is event-ordered, version-bound and independent of 100 task positions",async()=>{
    const {indexMatterStep,indexMatterReport}=await import("../server/core/matter-outcomes");
    const {saveDeliveryVersion}=await import("../server/core/delivery-versions");
    const route=(id:string)=>base+"/tasks/"+id+"/matter-feed",feed=route(bId);
    const root=(await employee.findTask(aId))!,dirRows=await get(base+"/matters");assert(dirRows.items.some((r:any)=>r.id===whole.matterId&&r.anchor===aId));
    const members="matter-members:"+bot.id+":"+whole.matterId,member=await store.object<any>(members,String(root.createdAt).padStart(16,"0")+":"+aId);
    const seeded:string[]=[],extraRows:string[]=[],staleIds:string[]=[],seededMembers:string[]=[];
    let child="",separate="";
    try{
    for(let i=0;i<100;i++){
      const id="unrelated-position-"+i,createdAt=root.createdAt+1000+i,t={...root,id,createdAt,status:"done",revision:0};
      seeded.push(id);const memberId=String(createdAt).padStart(16,"0")+":"+id;seededMembers.push(memberId);
      await store.putEmployeeTask(bot.id,id,false,createdAt,JSON.stringify(t));
      await store.save(members,memberId,{taskId:id,scopeKey:member.scopeKey});
    }
    child=(await employee.control({action:"redispatch",id:aId,confirmed:true},undefined,true,undefined,{source:"ui_control",actorId:owner.id})).id;
    const sessions=new Map<string,string>(),f=Date.now();
    const add=async(id:string,label:string,body:string,at:number,family?:string)=>{
      if(!sessions.has(id))sessions.set(id,(await store.newSession({employeeId:bot.id,taskId:id,ownerId:owner.id})).id);
      const step={session:sessions.get(id)!,ref:1,fingerprint:"fixture/"+body,at,step:1,explicitLabel:true,label,text:body,revisionFamily:family};
      await employee.updateTask(id,async t=>{(t.stepOutputs||=[]).push(step);await indexMatterStep(store,bot.id,owner.id,t,step);await indexMatterStep(store,bot.id,owner.id,t,step);});return step;
    };
    const oldPublished=await add(aId,"主清单","原始主清单",f,"frozen-family");
    await add(bId,"附录","独立产物，不属于主清单",f);
    await add(aId,"主清单","修订后的主清单",f,"frozen-family");
    await add(child,"同名但独立","另一个执行，不合并",f,"frozen-family");
    const count=()=>store.all("SELECT kind,id,data FROM objects WHERE kind LIKE 'matter-feed%' ORDER BY kind,id"),initial=await count();
    const capture:{sql:string;args:unknown[]}[]=[],all=store.all.bind(store);
    const spy=t.mock.method(store,"all",(sql:string,...args:unknown[])=>{capture.push({sql,args});return all(sql,...args);});
    let page;
    try{page=await get(feed+"?limit=2");}finally{spy.mock.restore();}
    assert.equal(page.cards.length,2);assert.equal(page.cards[0].title,"同名但独立");assert.equal(page.cards[1].title,"主清单");
    const seek=capture.find(r=>r.sql.includes("ORDER BY id DESC LIMIT")&&String(r.args[0]).startsWith("matter-feed:"));
    assert(seek,"must range-seek the event index");assert((await all("EXPLAIN QUERY PLAN "+seek.sql,...seek.args)).some(r=>/SEARCH objects .*INDEX .*kind=/.test(r.detail)));
    assert(capture.length<25,"read calls scale with page, not 100 members: "+capture.length);
    assert.deepEqual(await count(),initial,"GET changed the index");
    // A single server page is now the reader's unified chronology; the
    // superseded artifact is not a duplicate card but its exact prior value
    // remains visible on the one revision family.
    const timeline=await get(feed+"?lane=timeline&limit=50");
    assert.equal(timeline.lane,"timeline");
    const family=timeline.cards.filter((c:any)=>c.title==="主清单");
    assert.equal(family.length,1);assert.equal(family[0].text,"修订后的主清单");
    assert.equal(family[0].previous?.text,"原始主清单");
    assert.equal(family[0].previous?.key,family[0].older);
    assert.equal((await get(feed+"?lane=timeline&exact="+family[0].previous.key)).card.detail,"原始主清单");
    assert(timeline.cards.some((c:any)=>c.kind==="intent")&&timeline.cards.some((c:any)=>c.title==="同名但独立"));
    assert.deepEqual(timeline.cards.map((c:any)=>c.key),timeline.cards.map((c:any)=>c.key).sort().reverse());
    const firstPage=await get(feed+"?lane=timeline&limit=1"),expectedKeys=timeline.cards.map((c:any)=>c.key);
    const seen=[...firstPage.cards.map((c:any)=>c.key)];let cursor=firstPage.before;
    await add(bId,"统一时间轴分页期间的新发布","旧时间戳的新事件不可插入旧水位",f-1000);
    for(let i=0;cursor&&i<50;i++){const p=await get(feed+"?lane=timeline&limit=1&before="+encodeURIComponent(cursor));seen.push(...p.cards.map((c:any)=>c.key));cursor=p.before;}
    assert(!cursor);assert.deepEqual(seen,expectedKeys);
    assert((await get(feed+"?lane=timeline&limit=50")).cards.some((c:any)=>c.title==="统一时间轴分页期间的新发布"));
    await get(feed+"?lane=outcomes&before="+encodeURIComponent(firstPage.before),400);
    headers=readHeaders;await get(feed+"?lane=timeline&before="+encodeURIComponent(firstPage.before),400);headers=ownerHeaders;
    // Remove the deliberately delayed synthetic publication from the next
    // old-lane fixture. Its authenticated event remains, but cannot project.
    await employee.updateTask(bId,t=>{t.stepOutputs=t.stepOutputs!.filter((x:any)=>x.label!=="统一时间轴分页期间的新发布");});
    const newest=await get(feed+"?exact="+page.cards[1].key),prior=await get(feed+"?exact="+newest.card.older);
    assert.equal(newest.card.detail,"修订后的主清单");assert.equal(prior.card.detail,"原始主清单");
    await add(bId,"后续出版","这条不得混入旧第一页的分页快照",f-100);
    const next=await get(feed+"?limit=2&before="+encodeURIComponent(page.before));assert.deepEqual(next.cards.map((r:any)=>r.title),["附录"]);
    await get(feed+"?lane=intents&before="+encodeURIComponent(page.before),400);
    // Backdated insertion can edit an existing event's predecessor pointer.
    // Old paginated publications must still show the predecessor at the
    // original watermark, not a new publication with an earlier timestamp.
    const low=f-2000;
    await add(bId,"历史修订快照","当时初版",low,"late-history-family");
    await add(bId,"历史修订快照","当时最新版",low+20,"late-history-family");
    const beforeLate=await get(feed+"?lane=timeline&limit=1");
    await add(bId,"历史修订快照","本次后到的中间版本",low+10,"late-history-family");
    const oldSnapshot=[...beforeLate.cards];let lateCursor=beforeLate.before;
    for(let i=0;lateCursor&&i<80;i++){const p=await get(feed+"?lane=timeline&limit=1&before="+encodeURIComponent(lateCursor));oldSnapshot.push(...p.cards);lateCursor=p.before;}
    assert(!lateCursor);
    const preserved=oldSnapshot.find((c:any)=>c.title==="历史修订快照");
    assert.equal(preserved?.previous?.text,"当时初版","later publication changed an old snapshot's exact predecessor");
    assert.equal((await get(feed+"?lane=timeline&limit=50")).cards.find((c:any)=>c.title==="历史修订快照")?.previous?.text,"本次后到的中间版本");
    await employee.updateTask(bId,t=>{t.stepOutputs=t.stepOutputs!.filter((x:any)=>x.label!=="历史修订快照");});
    // A sparse indexed range plus many old, genuinely associated active
    // intents must progress on one cursor, including an empty first page.
    const legacyRows:string[]=[];
    for(let i=0;i<29;i++){
      const id="timeline-legacy-"+i,createdAt=root.createdAt+20000+i,linked=i<23;
      const t={...legacy,id,createdAt,chainId:linked?root.chainId:"unrelated-"+i,chainSeq:999+i,parentId:aId,origin:aId,edgeKind:"follow_up",status:"running",requirementHistory:[{...version,at:f-500+i%4,goal:"历史有效意图"+i}],
        ...(i===0&&{fromDuty:false,silent:false,group:null,deliveryVersions:[{ownerOnly:false}]})};
      extraRows.push(id);await store.putEmployeeTask(bot.id,id,true,createdAt,JSON.stringify(t));legacyRows.push(id);
    }
    const expected=(await get(feed+"?lane=timeline&limit=50")).cards;
    assert.equal(expected.filter((c:any)=>c.title.startsWith("历史有效意图")).length,23);
    const visibleSeq=Number((await store.one("SELECT seq FROM employee_tasks WHERE id=?",legacyRows[22]))!.seq);
    const ceilingReads:{sql:string;args:unknown[]}[]=[];
    const ceilingSpy=t.mock.method(store,"all",(sql:string,...args:unknown[])=>{ceilingReads.push({sql,args});return all(sql,...args);});
    let ownScoped;
    try{ownScoped=await get(feed+"?lane=timeline&limit=1");}finally{ceilingSpy.mock.restore();}
    assert.equal(Number(ownScoped.before.split(".")[2]),visibleSeq,"legacy ceiling exposed a row outside authorized matter visibility");
    const scopedQuery=ceilingReads.find(q=>q.sql.includes("ORDER BY seq DESC LIMIT ?")&&q.sql.includes("intent_at"));
    assert(scopedQuery&&scopedQuery.args[0]===bot.id&&scopedQuery.args.at(-1)===32);
    const plan=await all("EXPLAIN QUERY PLAN "+scopedQuery.sql,...scopedQuery.args);
    assert(plan.some(x=>/SEARCH employee_tasks USING (?:COVERING )?INDEX employee_tasks_employee\S* \(employee=\? AND active=\?\)/.test(x.detail)),JSON.stringify(plan));
    assert(plan.some(x=>/SEARCH linked.*USING (?:COVERING )?INDEX employee_tasks_employee_chain/.test(x.detail)),JSON.stringify(plan));
    const forged=ownScoped.before.split(".");forged[2]=String(visibleSeq+1);
    await get(feed+"?lane=timeline&before="+encodeURIComponent(forged.join(".")),400);
    headers=readHeaders;const readScoped=await get(feed+"?lane=timeline&limit=1");headers=ownerHeaders;
    const copy=(await store.employeeTask(legacyRows[22]))!.task;
    const hiddenId="timeline-private-same-matter",foreignActor="timeline-other-actor";extraRows.push(hiddenId,foreignActor);
    const privateRow={...copy,id:hiddenId,createdAt:copy.createdAt+100,deliveryVersions:[{id:"synthetic-private",status:"draft",ownerOnly:owner.id}],requirementHistory:[{...version,at:f-500,goal:"OWNER_ONLY_TIMELINE"}]};
    await store.putEmployeeTask(bot.id,hiddenId,true,privateRow.createdAt,JSON.stringify(privateRow));
    const otherActor={...copy,id:foreignActor,creatorId:alice.id,createdAt:copy.createdAt+101,requirementHistory:[{...version,at:f-500,goal:"OTHER_ACTOR_TIMELINE"}]};
    await store.putEmployeeTask(bot.id,foreignActor,true,otherActor.createdAt,JSON.stringify(otherActor));
    const unrelatedBot=await engine.employee.create({name:"无关测试BOT",cwd:dir},owner.id),foreignId="timeline-other-bot";extraRows.push(foreignId);
    const foreign={...copy,id:foreignId,employeeId:unrelatedBot.id,createdAt:copy.createdAt+102,requirementHistory:[{...version,at:f-500,goal:"OTHER_BOT_TIMELINE"}]};
    await store.putEmployeeTask(unrelatedBot.id,foreignId,true,foreign.createdAt,JSON.stringify(foreign));
    headers=readHeaders;const sharedAfter=await get(feed+"?lane=timeline&limit=1");
    assert.equal(sharedAfter.before.split(".")[2],readScoped.before.split(".")[2],"hidden/private and foreign BOT rows changed a shared cursor ceiling");
    assert(!(await get(feed+"?lane=timeline&limit=50")).cards.some((c:any)=>/OWNER_ONLY_TIMELINE|OTHER_ACTOR_TIMELINE|OTHER_BOT_TIMELINE/.test(c.title)));
    headers=ownerHeaders;
    assert((await get(feed+"?lane=timeline&limit=50")).cards.some((c:any)=>c.title==="OWNER_ONLY_TIMELINE"));
    await store.deleteEmployeeTask(hiddenId);await store.deleteEmployeeTask(foreignActor);await store.deleteEmployeeTask(foreignId);

    const stream="matter-feed:"+whole.matterId+":outcomes",waterKind="matter-feed-water";
    await store.transaction(async()=>{
      let seq=Number(await store.object(waterKind,whole.matterId));
      for(let i=0;i<76;i++){
        const at=f+5000+i,k=String(at).padStart(16,"0")+":"+String(++seq).padStart(16,"0");
        // A dangling index ref models an already deleted original publication.
        await store.save(stream,k,{kind:"step",task:"deleted-source",src:"not-visible",at,seq,member:"gone"});staleIds.push(k);
      }
      await store.save(waterKind,whole.matterId,seq);
    });
    const sparse=await get(feed+"?lane=timeline&limit=1");
    assert.equal(sparse.cards.length,0);assert(sparse.before);
    const traversed:any[]=[];let sparseCursor=sparse.before,lastCursor="";
    const scans:{sql:string;args:unknown[]}[]=[];
    const bounded=t.mock.method(store,"all",(sql:string,...args:unknown[])=>{scans.push({sql,args});return all(sql,...args);});
    try{
      for(let i=0;sparseCursor&&i<100;i++){assert.notEqual(sparseCursor,lastCursor);lastCursor=sparseCursor;const p=await get(feed+"?lane=timeline&limit=3&before="+encodeURIComponent(sparseCursor));traversed.push(...p.cards);sparseCursor=p.before;}
    }finally{bounded.mock.restore();}
    assert(!sparseCursor);assert.deepEqual(traversed.map(c=>c.key),expected.map((c:any)=>c.key));
    assert(scans.some(x=>x.sql.includes("ORDER BY intent_at DESC,seq DESC LIMIT ?")));
    assert(scans.filter(x=>x.sql.includes("ORDER BY intent_at DESC,seq DESC LIMIT ?")).every(x=>Number(x.args.at(-1))<=64));
    for(const id of staleIds)await store.remove(stream,id);
    // Current-only intents may end/delete between pages without changing
    // the original ceiling or reviving late old-time candidates.
    const oldLegacyPage=await get(feed+"?lane=timeline&limit=1");
    await store.deleteEmployeeTask(legacyRows[22]);
    const finished=(await store.employeeTask(legacyRows[21]))!.task;
    await store.putEmployeeTask(bot.id,finished.id,false,finished.createdAt,JSON.stringify({...finished,status:"done"}));
    const lateLegacy={...copy,id:"timeline-new-legacy",createdAt:copy.createdAt+200,requirementHistory:[{...version,at:f-501,goal:"LATE_LEGACY_NOT_IN_OLD_CURSOR"}]};
    extraRows.push(lateLegacy.id);await store.putEmployeeTask(bot.id,lateLegacy.id,true,lateLegacy.createdAt,JSON.stringify(lateLegacy));
    const endedWalk=[...oldLegacyPage.cards];let endedCursor=oldLegacyPage.before;
    for(let i=0;endedCursor&&i<100;i++){const p=await get(feed+"?lane=timeline&limit=3&before="+encodeURIComponent(endedCursor));endedWalk.push(...p.cards);endedCursor=p.before;}
    assert(!endedCursor);assert.deepEqual(endedWalk.map(c=>c.key),expected.filter((c:any)=>!["历史有效意图21","历史有效意图22"].includes(c.title)).map((c:any)=>c.key));
    assert((await get(feed+"?lane=timeline&limit=50")).cards.some((c:any)=>c.title==="LATE_LEGACY_NOT_IN_OLD_CURSOR"));
    await store.deleteEmployeeTask(lateLegacy.id);

    for(const id of legacyRows)await store.deleteEmployeeTask(id);


    await get(route(legacyId),404);
    separate=(await employee.execute("",{action:"add",kind:"todo",text:"相似但独立事项"})).value.id;
    await get(route(separate)+"?exact="+page.cards[1].key,404);await get(route(separate)+"?before="+encodeURIComponent(page.before),400);
    headers=readHeaders;await get(feed+"?before="+encodeURIComponent(page.before),400);assert((await get(feed)).cards.some((c:any)=>c.title==="附录"));headers=ownerHeaders;
    // Closed intents go away; registered publications remain readable after a
    // task is closed. This real final notice must freeze the authored summary.
    await employee.updateTask(child,x=>{x.status="running";x.requirementHistory=[{...version,at:f,revision:x.revision||0,goal:"不应永久保留的意图"}];});
    assert((await get(feed+"?lane=intents")).cards.some((c:any)=>c.title==="不应永久保留的意图"));
    const reportSession=await store.newSession({employeeId:bot.id,taskId:child,ownerId:owner.id});
    let reportId="";
    await employee.updateTask(child,async t=>{
      t.status="done";t.workSession=reportSession.id;t.summary="明确结论：配置已生效。";t.deliverable="第一段只是研究背景，不是结论。";
      const saved=await saveDeliveryVersion(store,bot.id,t,t.deliverable,"final",undefined,t.deliverable);assert(saved);reportId=saved.version.id;
      // Invoke production final publication, not a mock sink or synthetic HTTP response.
      const profile=await employee.profile();await (employee as any).publishFinalDeliveryToChat(profile.chatSession|| (await employee.chat(owner.id)).id,t,{role:"assistant",delivery:true,conclusion:"success",text:t.summary,deliveryVersion:saved.version,tasks:[{id:child,title:"定稿",status:"done"}]},false);
    });
    assert(!(await get(feed+"?lane=intents")).cards.some((c:any)=>c.title==="不应永久保留的意图"));
    const last=(await get(feed)).cards.find((c:any)=>c.kind==="report");assert(last);assert.equal(last.version,reportId);assert.equal(last.text,"明确结论：配置已生效。");assert(!JSON.stringify(last).includes("第一段"));
    assert.equal(last.wholeSummary,true);
    // Old release indexes only checked substring membership. Do not repair or
    // project their unauthenticated summary as a conclusion of this version.
    const originalRelease=await store.object<any>("matter-report-release",reportId);
    const {summaryForm,...legacyRelease}=originalRelease;await store.save("matter-report-release",reportId,legacyRelease);
    const historical=(await get(feed+"?exact="+last.key)).card;assert.equal(historical.version,reportId);assert.equal(historical.text,undefined);
    assert.equal((await store.object<any>("matter-report-release",reportId)).summary,legacyRelease.summary);
    await store.save("matter-report-release",reportId,originalRelease);
    const detail=await get(base+"/tasks/"+child+"/delivery-versions/"+last.version);assert.equal(detail.body,"第一段只是研究背景，不是结论。");
    await employee.updateTask(child,t=>{t.deliveryVersions!.at(-1)!.ownerOnly=owner.id;});
    headers=readHeaders;assert(!(await get(feed)).cards.some((c:any)=>c.version===reportId));headers=ownerHeaders;
    // A draft assertion can be a literal substring of its own correction.
    // A negative published notice is not a publication of the positive claim.
    const cases=[
      {summary:"支持退款。",notice:"本套餐不支持退款。"},
      {summary:"本套餐支持退款。",notice:"以下说法是错误的：\n本套餐支持退款。"},
      {summary:"本套餐支持退款。",notice:"| 已排除的说法 | 原因 |\n| --- | --- |\n| 本套餐支持退款。 | 条款不允许 |"},
      {summary:"本套餐支持退款。",notice:"本套餐支持退款。\n仅限付款后24小时且尚未使用。"},
      {summary:"本套餐支持退款。",notice:"本套餐支持退款。\n\n仅限付款后24小时且尚未使用。"},
      {summary:"本套餐支持退款。",notice:"- 已否定：\n  - 本套餐支持退款。"},
      {summary:"本套餐不支持退款。",notice:"本套餐不支持退款。",display:true,statement:true},
      {summary:"仅限付款后24小时且尚未使用。\n\n本套餐可退款。",notice:"仅限付款后24小时且尚未使用。\n\n本套餐可退款。",display:true,statement:false},
      {summary:"完整的原始结论。",notice:"完整的原始结论。\n\n**已交付**",display:true,statement:true,hostTail:true},
      {summary:"本套餐支持退款。",notice:"本套餐支持退款。\n\n**已交付**"}, // a literal marker without authenticated host metadata
      {summary:"一定程度支持退款。"+"甲".repeat(392)+"但不退已使用部分。",notice:"一定程度支持退款。"+"甲".repeat(392)+"但不退已使用部分。"},
    ];
    for(let i=0;i<cases.length;i++){
      const c=cases[i];let report="";
      await employee.updateTask(child,async t=>{
        t.summary=c.summary;
        const saved=await saveDeliveryVersion(store,bot.id,t,c.notice,"final",undefined,c.notice);assert(saved);report=saved.version.id;
        const profile=await employee.profile();await (employee as any).publishFinalDeliveryToChat(profile.chatSession||(await employee.chat(owner.id)).id,t,{role:"assistant",delivery:true,conclusion:"success",text:c.notice,deliveryVersion:saved.version,tasks:[{id:child,title:"退款政策",status:"done"}],...(c.hostTail&&{deliveryQuality:"full"})},false);
      });
      const card=(await get(feed)).cards.find((c:any)=>c.version===report);assert(card,"version publication missing: "+i);
      assert.equal(card.text,c.display?c.summary:undefined,"contextual summary mismatch "+i+":"+c.notice);
      assert.equal(!!card.wholeSummary,!!c.statement,"standalone statement mismatch "+i);
    }
    await employee.updateTask(aId,t=>{t.stepOutputs=t.stepOutputs.filter((x:any)=>x.text!=="修订后的主清单");});
    await get(feed+"?exact="+page.cards[1].key,404);
    await store.transaction(async()=>{const {detachTaskMatter}=await import("../server/core/matters");await employee.updateTask(aId,t=>detachTaskMatter(store,bot.id,owner.id,t));});
    await get(feed+"?exact="+prior.card.key,404);
    // Current membership and an old publication time do not establish prior
    // scope. A genuine replay and a startup migrate cannot re-parent history.
    await employee.updateTask(aId,t=>indexMatterStep(store,bot.id,owner.id,t,oldPublished));
    const {backfillMatterOutcomes}=await import("../server/core/matter-outcomes");
    await store.remove("matter-maintenance","matter-active-intent-backfill-v1");await backfillMatterOutcomes(store,new AbortController().signal);
    assert(!(await get(feed)).cards.some((c:any)=>c.title==="主清单"));

    }finally{
      // A failed assertion must not contaminate the independent HTTP cases
      // following this fixture with synthetic members or private candidates.
      headers=ownerHeaders;
      const actual=await employee.findTask(aId);
      if(actual&&actual.matterId!==whole.matterId)await employee.updateTask(aId,async t=>{const {attachMatter}=await import("../server/core/matters");await attachMatter(store,bot.id,owner.id,t,(await employee.findTask(bId))!, (await store.object<any>("matter:"+bot.id,whole.matterId)).scope);});
      for(const id of new Set([...seeded,...extraRows,child,separate].filter(Boolean)))await store.deleteEmployeeTask(id);
      for(const key of seededMembers)await store.remove(members,key);
      for(const key of staleIds)await store.remove("matter-feed:"+whole.matterId+":outcomes",key);
    }
  });
  await t.test("effective intent history is exact, edge-scoped, private and active-only; focused directory entry is bounded",async()=>{
    const own=(await employee.execute("",{action:"add",kind:"todo",text:"用于意图变更查询"})).value.id;
    const anchor=(await employee.findTask(own))!,matter=anchor.matterId!,feed=base+"/tasks/"+own+"/matter-feed?lane=intents";
    try{
      const v=(n:number,revision=n-1)=>({...version,goal:"变更_"+n,version:n,revision,at:1000+n});
      // A legacy/pre-superseded entry that was never saved as current must not
      // become an event simply because it is in the version array.
      await employee.updateTask(own,t=>{t.status="running";t.revision=1;t.requirementHistory=[v(1),v(2)];});
      let page=await get(feed);assert.deepEqual(page.cards.map((c:any)=>[c.title,c.current]),[["变更_2",true]]);
      const old=page.cards[0].key;
      await employee.updateTask(own,t=>{t.revision=2;t.requirementHistory!.push(v(3));});
      page=await get(feed);assert.deepEqual(page.cards.map((c:any)=>[c.title,c.current]),[["变更_3",true],["变更_2",false]]);
      assert.equal((await get(feed+"&exact="+old)).card.title,"变更_2");
      // The real requirement-alignment helper can advance a revision fence in
      // place without changing the intent. That is not a new timeline entry.
      await employee.updateTask(own,t=>{t.revision=3;t.requirementHistory!.at(-1)!.revision=3;});
      assert.deepEqual((await get(feed)).cards.map((c:any)=>c.title),["变更_3","变更_2"]);
      await employee.updateTask(own,t=>{t.revision=4;t.deliveryVersions=[{id:"private-test",ownerOnly:owner.id,status:"draft"} as any];t.requirementHistory!.push(v(4,4));});
      await employee.updateTask(own,t=>{t.revision=5;t.deliveryVersions=[];t.requirementHistory!.push(v(5,5));});
      headers=readHeaders;assert.deepEqual((await get(feed)).cards.map((c:any)=>c.title),["变更_5","变更_3","变更_2"]);
      headers=ownerHeaders;assert.deepEqual((await get(feed)).cards.map((c:any)=>c.title),["变更_5","变更_4","变更_3","变更_2"]);
      await employee.updateTask(own,t=>{t.supplementPending=true;});assert.deepEqual((await get(feed)).cards,[]);
      await employee.updateTask(own,t=>{t.supplementPending=false;t.status="done";});assert.deepEqual((await get(feed)).cards,[]);await get(feed+"&exact="+old,404);
      const path=base+"/matters?focus="+matter,focus=(await get(path)).focused;assert.equal(focus.id,matter);assert.equal(focus.anchor,own);
      const missing="mt"+"0".repeat(32);assert.equal((await get(base+"/matters?focus="+missing)).focused,null);
      await get(base+"/matters?focus=invalid",400);await get(path+"&focus="+matter,400);
      const other=(await post("/employees",{name:"独立 Bot",cwd:dir})).id;
      assert.equal((await get("/employees/"+other+"/matters?focus="+matter)).focused,null);
      // Actual membership removal invalidates the old focus immediately.
      await employee.update(s=>{s.tasks=s.tasks.filter(task=>task.id!==own);});assert.equal((await get(path)).focused,null);
    }finally{headers=ownerHeaders;if(await employee.findTask(own))await employee.update(s=>{s.tasks=s.tasks.filter(task=>task.id!==own);});}
  });
  await t.test("terminal quality is normalized for owner and read-only; approval/caveat details stay private",async()=>{
    for(const quality of [{deliveryQuality:"partial"},{hadApprovedPartial:true},{caveats:["FIXTURE_PRIVATE_CAVEAT"]},{}]){
      await employee.updateTask(aId,task=>{delete task.deliveryQuality;delete task.hadApprovedPartial;delete task.caveats;
        Object.assign(task,quality);task.finishedAt=task.createdAt+20;});
      for(const actor of [ownerHeaders,readHeaders]){
        headers=actor;
        const row=(await get(route(aId))).tasks.find((x:any)=>x.id===aId);
        const partial=Object.keys(quality).length>0;
        assert.equal(row.partial,partial);assert(!("caveats" in row));assert(!("hadApprovedPartial" in row));assert(!JSON.stringify(row).includes("FIXTURE_PRIVATE_CAVEAT"));
        const receipt=matterIntentState({tasks:[row]}).events.find(e=>e.id===aId+":result");
        assert.equal(receipt?.kind,partial?"部分交付":"已完成");assert.equal(receipt?.tone,partial?"warn":"ok");
      }
    }
  });
  await t.test("invalid raw newest intent never makes its predecessor current through either HTTP projection",async()=>{
    const previous={...version,revision:1,goal:"合法历史意图"};
    for(const invalid of [{goal:"FIXTURE_INVALID_INTENT"},{...previous,version:2,at:780,acceptance:" ",goal:"FIXTURE_INVALID_INTENT"}]){
      await employee.updateTask(bId,task=>{task.requirementHistory=[previous,invalid as any];});
      for(const actor of [ownerHeaders,readHeaders]){
        headers=actor;
        const row=(await get(route(bId))).tasks.find((x:any)=>x.id===bId),state=matterIntentState({tasks:[row]});
        assert.equal(row.currentIntentVersion,null);assert.deepEqual(row.requirementHistory,[previous]);
        assert(!JSON.stringify(row).includes("FIXTURE_INVALID_INTENT"));
        assert.equal(state.cards.length,0);assert(state.events.some(e=>e.kind==="历史意图"&&e.text===previous.goal));
      }
    }
  });
  headers=ownerHeaders;
  // Shared UI sees already-public intent, not an owner-only draft or raw execution metadata.
  const marker="SYNTHETIC_PRIVATE_MATTER_DRAFT";
  await employee.updateTask(bId,task=>{task.deliveryVersions=[{id:"private-draft",ownerOnly:owner.id,status:"draft",number:1,at:500,chars:20} as any];task.partialReport={kind:"draft",text:marker};task.requirementHistory=[{...version,goal:marker,revision:1}];});
  await login("matter-member");const shared=await get(route(aId));assert.equal(shared.matterId,whole.matterId);
  assert.equal(shared.tasks.find((x:any)=>x.id===aId).requirementHistory[0].goal,version.goal);
  assert(!JSON.stringify(shared).includes(marker));assert(!JSON.stringify(shared).includes("private-draft"));assert(!JSON.stringify(shared).includes("dialogId"));assert(!JSON.stringify(shared).includes("workSession"));
  await login("matter-viewer");const readable=await get(route(aId));assert.equal(readable.matterId,whole.matterId);assert(!JSON.stringify(readable).includes(marker));
  const privateRow=readable.tasks.find((x:any)=>x.id===bId);
  assert.equal(privateRow.currentIntentVersion,null);assert(!("partial" in privateRow));assert(!("requirementHistory" in privateRow));
  await login("matter-outsider");await get(route(aId),404);await get(route(aId)+"?view=active",404);
  headers=ownerHeaders;await post(base+"/sharing",{userId:alice.id,access:"revoked"});
  await login("matter-member");await get(route(aId),404);await get(route(aId)+"?view=active",404);
  headers=ownerHeaders;await employee.updateProfile(p=>{p.experimentalAlignment=false;});
  const off=await get(route(aId));assert(off.tasks.every((x:any)=>x.requirementAlignment===false&&!x.requirementHistory));
  await employee.update(s=>{s.tasks=s.tasks.filter(task=>task.id!==bId);});
  const after=await get(route(aId));assert.deepEqual(after.tasks.map((x:any)=>x.id),[aId]);await get(route(bId),404);
});
