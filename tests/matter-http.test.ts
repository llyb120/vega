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
import type {RequestListener} from "node:http";

test("real matter HTTP API paginates current scoped intent, leaves legacy reads unchanged, and rechecks shared/revoked access",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-matter-http-")),app=createApp().use(authMiddleware).use("/api",apiHandler);
  let browserRequests:RequestListener|undefined;const listener=toNodeListener(app);
  const server=createServer((req,res)=>browserRequests&&req.url&&!req.url.startsWith("/api/")?browserRequests(req,res):listener(req,res));await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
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
  await t.test("active matters precede newer terminal history across every directory page",async()=>{
    headers=ownerHeaders;
    const newBot=await post("/employees",{name:"事项置顶合成验证",cwd:dir}),path="/employees/"+newBot.id,catalog=path+"/matters?view=directory";
    await post(path+"/sharing",{userId:viewer.id,access:"read"});
    const rows:any[]=[];
    const add=async(id:string,createdAt:number,status:string,attrs:any={})=>{
      const task={id:"pin-test-"+id,employeeId:newBot.id,creatorId:owner.id,title:"合成事项 "+id,text:"独立合成要求",createdAt,status,profile:"lightweight",cwd:dir,owner:{token:"",name:""},plan:[],progress:[],...attrs};
      rows.push(task);await store.putEmployeeTask(newBot.id,task.id,["running","queued","waiting"].includes(status),createdAt,JSON.stringify(task));return task;
    };
    const r=await add("old-root",10,"done",{chainId:"pin-real-lineage",chainSeq:1});
    const child=await add("old-active-child",11,"running",{chainId:r.chainId,chainSeq:2,parentId:r.id,origin:r.id,edgeKind:"follow_up"});
    const waiting=await add("waiting",12,"waiting");
    try{
     for(let n=0;n<34;n++)await add("history-"+n,100+n,"done");
     const own=await get(catalog),anchors=(p:any)=>p.items.map((i:any)=>i.anchor);
     assert(anchors(own).slice(0,2).includes(r.id),"old active descendant's actual matter must precede newer terminal history");
     assert(anchors(own).slice(0,2).includes(waiting.id),"waiting matter must precede terminal history");
     assert.equal(own.items.find((i:any)=>i.anchor===r.id).activity,"working");
     assert(!anchors(own).includes(child.id),"actual continuation must not split root matter");
     const walk=[...anchors(own)];let cursor=own.before;
     for(let n=0;cursor&&n<10;n++){const page=await get(catalog+"&before="+encodeURIComponent(cursor));walk.push(...anchors(page));cursor=page.before;}
     assert(!cursor);assert.equal(walk.length,36);assert.equal(new Set(walk).size,36);
     headers=readHeaders;const shared=await get(catalog);assert(anchors(shared).slice(0,2).includes(r.id));
     headers=ownerHeaders;
     await store.putEmployeeTask(newBot.id,child.id,false,child.createdAt,JSON.stringify({...child,status:"done"}));
     const terminal=await get(catalog);assert.equal(terminal.items[0].anchor,waiting.id);
     assert(!anchors(terminal).includes(r.id),"completed old matter stays in history, not pinned");
     // A large active queue must remain in its own phase. The oldest
     // confirmed active child is not proof of a new independent matter.
     await store.putEmployeeTask(newBot.id,child.id,true,child.createdAt,JSON.stringify(child));
     for(let n=0;n<129;n++)await add("queued-"+n,200+n,"queued");
     const many=await get(catalog),seen=[...many.items];let more=many.before;
     assert.equal(many.items.length,30);
     for(let n=0;more&&n<10;n++){const page=await get(catalog+"&before="+encodeURIComponent(more));seen.push(...page.items);more=page.before;}
     assert(!more);assert.equal(seen.length,165);assert.equal(new Set(seen.map(i=>i.id)).size,165);
     assert(seen.slice(0,131).every(i=>["working","waiting","queued"].includes(i.activity)));
     assert(seen.slice(131).every(i=>i.activity==="quiet"),"terminal group must not precede/contain live matters");
     assert.equal(seen.find(i=>i.anchor===r.id).activity,"working");
     const changed=await get(catalog+"&before="+encodeURIComponent(many.before)+"&from="+encodeURIComponent(r.id));
     assert.equal(changed.focused.anchor,r.id);
     await store.putEmployeeTask(newBot.id,child.id,false,child.createdAt,JSON.stringify({...child,status:"done"}));
     const reset=await get(catalog+"&before="+encodeURIComponent(many.before)+"&from="+encodeURIComponent(r.id));
     assert.equal(reset.reset,true,"active membership changed, old continuation must restart safely");
     assert.equal(reset.focused.anchor,r.id);assert.equal(reset.focused.activity,"quiet");
     assert(!reset.items.some((i:any)=>i.anchor===r.id),"focused history record remains separate from active first page");
     headers=readHeaders;const beforePrivate=await get(catalog);
     headers=ownerHeaders;const privateRow=await add("private-owner-work",999,"running",{silent:true});
     headers=readHeaders;const afterPrivate=await get(catalog);
     assert.deepEqual(afterPrivate,beforePrivate,"another owner's hidden work must not change the shared active cursor");
     assert.equal((await get(catalog+"&before="+encodeURIComponent(beforePrivate.before))).reset,undefined,"private update must not invalidate shared pagination");
     headers=ownerHeaders;assert((await get(catalog)).items.some((i:any)=>i.anchor===privateRow.id),"owner's actual active work remains visible");
     const plan=await store.all("EXPLAIN QUERY PLAN SELECT id,created,seq FROM employee_tasks WHERE employee=? AND active=1 ORDER BY created DESC,seq DESC LIMIT 64",newBot.id);
     assert(plan.some(r=>/SEARCH.*employee.*active/i.test(r.detail)),JSON.stringify(plan));

    }finally{headers=ownerHeaders;for(const row of rows)await store.deleteEmployeeTask(row.id);}
  });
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
      // Directly visible historical milestones must come from proved task
      // relationships and the actual saved version, not the separate list
      // of original execution records or guessed "published" timestamps.
      const rail=(anchor:string,params="")=>base+"/tasks/"+anchor+"/matter-feed?lane=timeline"+params;
      const page=await get(rail(root.id));
      assert.equal(page.matterId,original.id);assert.equal(page.lane,"timeline");assert.equal(page.canReply,false);
      const archival=page.cards.find((c:any)=>c.kind==="archive_report");
      assert(archival);assert.equal(archival.task,pub.id);assert.equal(archival.version,latest!.version.id);assert.equal(archival.at,latest!.version.at);
      assert.equal(archival.older?true:false,true,"previous frozen version separately addressable from latest");
      assert(!archival.text?.includes("第二版冻结正文"),"no report-body excerpt as a conclusion");
      const milestones=page.cards.filter((c:any)=>c.kind==="history_edge");
      assert.deepEqual(milestones.map((c:any)=>c.task),[retry.id,follow.id]);
      assert.equal(milestones.find((c:any)=>c.task===follow.id)?.sourceTask,root.id);
      assert.equal(milestones.find((c:any)=>c.task===retry.id)?.sourceTask,follow.id);
      assert.equal(archival.sourceTask,follow.id,"a later archived report is a sibling, not caused by redo merely by order");
      assert.equal((await get(rail(root.id,"&exact="+encodeURIComponent(archival.older)))).card.version,first!.version.id);
      const firstPage=await get(rail(root.id,"&limit=1")),keys=page.cards.map((c:any)=>c.key),walk=firstPage.cards.map((c:any)=>c.key);
      const late=await add("hist-late-backdated",{createdAt:1004,chainId:root.chainId,chainSeq:9,parentId:follow.id,origin:follow.id,edgeKind:"follow_up"});
      try{
        let cursor=firstPage.before;
        for(let i=0;cursor&&i<30;i++){const q=await get(rail(root.id,"&limit=1&before="+encodeURIComponent(cursor)));walk.push(...q.cards.map((c:any)=>c.key));cursor=q.before;}
        assert(!cursor);assert.deepEqual(walk,keys,"new backdated archive must not enter old page");
        assert((await get(rail(root.id))).cards.some((c:any)=>c.task===late.id&&c.sourceTask===follow.id));
        assert(!page.cards.some((c:any)=>[same.id,unknown.id,cross.id,rsi.id].includes(c.task)),"unproved edges must not join the matter rail");
        await get(rail(same.id,"&exact="+encodeURIComponent(archival.key)),404);
        await get(rail(same.id,"&before="+encodeURIComponent(firstPage.before)),400);
        headers=readHeaders;
        await get(rail(root.id,"&before="+encodeURIComponent(firstPage.before)),400);
        assert((await get(rail(root.id))).cards.some((c:any)=>c.kind==="archive_report"&&c.version===latest!.version.id));
        assert(!(await get(rail(privateVersion.id))).cards.some((c:any)=>c.kind==="archive_report"||c.title.includes("PRIVATE_ARCHIVE_MARKER")));
        headers=ownerHeaders;
      }finally{headers=ownerHeaders;await store.deleteEmployeeTask(late.id);}
      const nativeRail=await get(rail(aId));
      assert(nativeRail.cards.some((c:any)=>c.kind==="history_edge"&&c.task===currentChild.id&&c.sourceTask===aId),
        "unregistered genuine historical continuation of a native matter remains on the same main rail");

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
      // A genuine first write retains exactly the same old-source milestone.
      // A forged/stale membership binding cannot turn a native execution
      // into a prior historical event or carry it into another matter.
      const {LEGACY_MATTER_EDGE,removeMatterMembership}=await import("../server/core/matters");
      const previousEdge=nativeRail.cards.find((c:any)=>c.kind==="history_edge"&&c.task===currentChild.id);
      await employee.updateTask(currentChild.id,t=>{t.progress=[{at:Date.now(),text:"真实旧记录第一写入"}];});
      const actual=(await employee.findTask(currentChild.id))!;
      assert.equal(actual.matterId,whole.matterId);
      try{
        const bound=await store.object<any>(LEGACY_MATTER_EDGE,currentChild.id);
        assert(bound&&bound.matter===whole.matterId&&bound.binding);
        const now=(await get(rail(aId))).cards.filter((c:any)=>c.kind==="history_edge"&&c.task===currentChild.id);
        assert.equal(now.length,1);assert.equal(now[0].key,previousEdge.key);
        assert.equal((await get(rail(aId,"&exact="+encodeURIComponent(previousEdge.key)))).card.sourceTask,aId);
        await store.save(LEGACY_MATTER_EDGE,currentChild.id,{...bound,binding:"mb"+"0".repeat(32)});
        assert(!(await get(rail(aId))).cards.some((c:any)=>c.kind==="history_edge"&&c.task===currentChild.id));
        await get(rail(aId,"&exact="+encodeURIComponent(previousEdge.key)),404);
        await store.save(LEGACY_MATTER_EDGE,currentChild.id,bound);
      }finally{await removeMatterMembership(store,bot.id,actual);}
      assert.equal(await store.object(LEGACY_MATTER_EDGE,currentChild.id),undefined);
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
    assert(!timeline.cards.some((c:any)=>c.kind==="history_edge"&&[bId,child].includes(c.task)),"native ordinary executions must not become historical milestones");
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
    const expected:any[]=[];let expectedCursor="";
    do{const p=await get(feed+"?lane=timeline&limit=50"+(expectedCursor?"&before="+encodeURIComponent(expectedCursor):""));expected.push(...p.cards);expectedCursor=p.before||"";}while(expectedCursor);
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
        const at=Math.max(f,...expected.map(c=>c.at))+5000+i,k=String(at).padStart(16,"0")+":"+String(++seq).padStart(16,"0");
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
    assert(!endedCursor);assert.deepEqual(endedWalk.map(c=>c.key),expected.filter((c:any)=>oldLegacyPage.cards.some((x:any)=>x.key===c.key)||!["历史有效意图21","历史有效意图22"].includes(c.title)&&!(c.kind==="history_edge"&&c.task===legacyRows[22])).map((c:any)=>c.key));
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
    const last=(await get(feed)).cards.find((c:any)=>c.kind==="report");assert(last);assert.equal(last.version,reportId);
    const exactly=(await get(feed+"?lane=timeline&limit=50")).cards.filter((c:any)=>c.version===reportId);
    assert.equal(exactly.length,1);assert.equal(exactly[0].kind,"report");assert.equal(last.text,"明确结论：配置已生效。");assert(!JSON.stringify(last).includes("第一段"));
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
  await t.test("only the owner's live, original chat grant is an active intent; never internal scan text",async()=>{
    const actor={source:"ui_control" as const,actorId:owner.id}, dialog=await employee.chat(owner.id),userText="持续校对海岸样例资料目录";
    const settings=(rsiEnabled:boolean)=>employee.control({action:"settings",rsiEnabled},undefined,true,undefined,actor);
    let grantId="";
    try{
      await settings(true);
      const request=await store.append(dialog.id,{role:"user",actorId:owner.id,text:userText});
      grantId=(await employee.startRsi(owner.id,userText,dialog.id,request.seq!)).id;
      const url=base+"/active-intents";headers=ownerHeaders;
      const card=(await get(url)).cards.find((c:any)=>c.task===grantId);assert.ok(card,"authorized current human delegation missing");
      assert.equal(card.title,userText);assert(!card.older&&!card.newer);const exact=url+"?exact="+encodeURIComponent(card.key);
      assert.equal((await get(exact)).card.title,userText);assert(!JSON.stringify(card).includes("proof"));
      headers=readHeaders;assert(!(await get(url)).cards.some((c:any)=>c.task===grantId));await get(exact,404);
      headers=ownerHeaders;await settings(false);
      const paused=(await get(url)).cards.find((c:any)=>c.task===grantId);
      assert.equal(paused?.key,card.key);assert.equal(paused.rsiStatus.state,"global_off");assert.equal(paused.rsiStatus.nextCheckAt,undefined);
      assert.deepEqual((await get(exact)).card.rsiStatus,paused.rsiStatus);
      headers=readHeaders;assert(!(await get(url)).cards.some((c:any)=>c.task===grantId));await get(exact,404);
      headers=ownerHeaders;await settings(true);await employee.control({action:"stop",id:grantId},undefined,true,undefined,actor);
      assert(!(await get(url)).cards.some((c:any)=>c.task===grantId));await get(exact,404);
    }finally{headers=ownerHeaders;await settings(false);}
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
  await t.test("a recurring owner amendment, two published batches, and the original share one visible matter, never grants",async()=>{
    headers=ownerHeaders;
    const created=await post("/employees",{name:"原始事项与后续成果测试",cwd:dir}),path="/employees/"+created.id;
    await post(path+"/sharing",{userId:viewer.id,access:"read"});
    const bot=await engine.employee.for(created.id),dialog=await bot.chat(owner.id),actor={source:"ui_control" as const,actorId:owner.id};
    const previousConfig=await store.get<any>("config",{}),previousProvider=engine.providers.chat;
    const config={...previousConfig,model:"local/m",scenes:{lightweight:["local/m"],coding:["local/m"],computer:["local/m"]},
      provider:{local:{api:"openai-completions",baseURL:"https://unused.test",models:{m:{limit:{context:128000,output:8192}}}}}};
    const original="调研 样例观测目录 有哪些可改进的内容",cadence="持续改进 样例观测目录",seen=new Map<string,number>();
    try {
      await store.put("config",config);
      await bot.control({action:"settings",rsiEnabled:true},undefined,true,undefined,actor);
      engine.providers.chat=async(_m,_p,_h,_tools,_s,_e,sid)=>{
        const k=sid!,counter=(seen.get(k)||0)+1;seen.set(k,counter);
        if(k===dialog.id)return counter===1?{role:"assistant",calls:[{id:"dispatch-initial",name:"employee_task_create",arguments:{instructions:original}}]}:{role:"assistant",text:"已接收。"};
        const session=await store.session(k),task=await bot.findTask(session.taskId!);
        if(task?.rsi?.kind==="scan")return {role:"assistant",calls:[{id:"dispatch-"+task.runSeq,name:"observe",arguments:{
          decision:"work",source:"owner",goal:"验收第"+task.runSeq+"批样例成果",reason:"核查指定记录",acceptance:"有实际样例"}}]};
        if(task?.rsi?.kind==="work"&&counter===1)return {role:"assistant",calls:[{id:"actual-stage",name:"task_progress",arguments:{
          message:"已整理阶段资料。",plan:[{content:"整理当前资料",status:"completed"}],stepOutput:{step:1,label:"批次资料",text:"这份阶段成果只对主人发布。"}
        }}]};
        return {role:"assistant",text:"这批样例结果已整理。",calls:[{id:"complete-"+counter,name:"task_complete",arguments:{summary:task?.rsi?"样例私有结果 "+task.text:"原来的样例结果。",evidence:"本用例只验证真实调度与结果发布。",deliverableRefs:[]}}]};
      };
      const tick=async(now=Date.now())=>{await bot.tick(now);assert(await bot.waitIdle(20000));};
      await bot.updateProfile(p=>{p.experimentalAlignment=true;});
      const updatePath=path+"/workspace-updates",clearPublication=async(first:any)=>{
        const timeline=path+"/tasks/"+first.id+"/matter-feed?lane=timeline";
        const matter=await get(timeline),artifact=await get(path+"/artifact-feed");
        assert(matter.updateReceipt&&artifact.updateReceipt,"actual published source receipts");
        await post(updatePath,{tab:"intent",token:matter.updateReceipt});
        await post(updatePath,{tab:"artifacts",token:artifact.updateReceipt});
      };
      await engine.run(dialog.id,{role:"user",actorId:owner.id,text:original});
      const [first]=(await bot.state()).tasks;assert(first?.matterId);
      await engine.run(dialog.id,{role:"user",actorId:owner.id,text:cadence});
      const beforePlan=(await bot.state()).tasks.find(t=>t.rsi?.kind==="plan")!;
      const ownGrantBadge=(await get(updatePath)).tabs.intentions;
      const ownGrantPage=await get(path+"/active-intents");
      assert(ownGrantPage.cards.some((c:any)=>c.task===beforePlan.id&&c.matter.id===first.matterId));
      const ownGrantReceipt=ownGrantPage.updateReceipt;
      headers=readHeaders;assert.equal((await get(updatePath)).tabs.intentions,false);
      assert.equal((await get(path+"/active-intents")).updateReceipt,undefined);
      headers=ownerHeaders;
      if(ownGrantReceipt)await post(updatePath,{tab:"intentions",token:ownGrantReceipt});
      assert.equal((await bot.startRsi(owner.id,cadence,dialog.id,beforePlan.chatSource!.seq)).id,beforePlan.id);
      assert.equal((await get(updatePath)).tabs.intentions,false,"exact replay of accepted grant cannot generate a fresh badge");
      await tick();const plan=(await bot.state()).tasks.find(t=>t.rsi?.kind==="plan")!;assert.equal(plan.rsi?.handoff?.anchorTaskId,first.id);
      await clearPublication(first);
      headers=readHeaders;await clearPublication(first);headers=ownerHeaders;
      await tick(Math.max(Date.now(),plan.schedule!.dueAt));await tick();
      assert.equal((await bot.state()).tasks.filter(t=>t.rsi?.kind==="work"&&t.status==="done").length,1);
      await bot.control({action:"resume",id:plan.id,text:"接着验收第二批样例成果"},undefined,true,undefined,actor);
      await tick();await tick();
      const active=await bot.state(),works=active.tasks.filter(t=>t.rsi?.kind==="work");
      assert.equal(works.length,2,JSON.stringify(active.tasks.map(t=>[t.status,t.id,t.result])));
      assert(works.every(t=>t.status==="done"&&t.deliveryVersions?.at(-1)?.id));
      const catalog=path+"/matters?view=directory", timeline=path+"/tasks/"+first.id+"/matter-feed?lane=timeline";
      const anchorTag="原始调研标签",planTag="主人持续标签",batchTags=works.map((_,i)=>"私有批次标签 "+(i+1));
      await post(path+"/tags",{ids:[first.id],tag:anchorTag});
      await post(path+"/tags",{ids:[plan.id],tag:planTag});
      for(const [i,w] of works.entries())await post(path+"/tags",{ids:[w.id],tag:batchTags[i]});
      await bot.updateProfile(p=>{p.experimentalAlignment=true;});
      const directory=await get(catalog);assert.deepEqual(directory.items.map((x:any)=>x.id),[first.matterId],"grant must not form a second user-facing matter");
      assert.equal(directory.items[0].tag,anchorTag);
      for(const w of works){
        const focused=(await get(catalog+"&from="+w.id)).focused;
        assert.equal(focused.id,first.matterId);assert.equal(focused.tag,anchorTag,"original matter tag is the anchor's, not a private grant's tag");
      }
      const activeIntent=(await get(path+"/active-intents")).cards.find((c:any)=>c.task===plan.id);
      assert.ok(activeIntent);assert.equal(activeIntent.tag,planTag);assert.equal(activeIntent.matter.id,first.matterId);assert.equal(activeIntent.matter.anchor,first.id);
      const feed=await get(timeline),reports=feed.cards.filter((c:any)=>c.kind==="report");
      assert(works.every(w=>reports.some((c:any)=>c.task===w.id)),"both genuinely published batches must appear on the original timeline");
      assert.equal(reports.find((c:any)=>c.task===first.id)?.tag,anchorTag);
      const artifacts=await get(path+"/artifact-feed?matter="+first.matterId);
      assert.equal(artifacts.cards.find((c:any)=>c.task===first.id&&c.kind==="report")?.tag,anchorTag);
      for(const [i,work] of works.entries()){
        const hit=artifacts.cards.find((c:any)=>c.task===work.id&&c.kind==="report");assert(hit&&hit.matter.id===first.matterId);
        assert.equal(hit.tag,batchTags[i]);assert.equal((await get(path+"/artifact-feed?exact="+encodeURIComponent(hit.key))).card.tag,batchTags[i]);
        const version=work.deliveryVersions!.at(-1)!.id,entry=reports.find((c:any)=>c.task===work.id);
        assert.equal(entry.tag,batchTags[i]);
        assert.equal((await get(path+"/tasks/"+work.id+"/delivery-versions/"+version)).id,version);
        const exact=(await get(timeline+"&exact="+entry.key)).card;
        assert.equal(exact.version,version);assert.equal(exact.tag,batchTags[i]);
      }
      // A shared user may see the ordinary item's public tag but not
      // infer any private grant or batch tag from these live projections.
      headers=readHeaders;
      const sharedDir=await get(catalog),sharedTimeline=await get(timeline),sharedArtifacts=await get(path+"/artifact-feed?matter="+first.matterId),sharedIntents=await get(path+"/active-intents");
      assert.deepEqual(sharedDir.items.map((x:any)=>[x.id,x.tag]),[[first.matterId,anchorTag]]);
      assert.equal(sharedTimeline.cards.find((c:any)=>c.task===first.id&&c.kind==="report")?.tag,anchorTag);
      assert.equal(sharedArtifacts.cards.find((c:any)=>c.task===first.id&&c.kind==="report")?.tag,anchorTag);
      for(const hidden of [planTag,...batchTags])assert(!JSON.stringify([sharedDir,sharedTimeline,sharedArtifacts,sharedIntents]).includes(hidden));
      headers=ownerHeaders;
      const ownLinkedPublication=(await get(updatePath)).tabs;
      headers=readHeaders;
      assert.deepEqual((await get(updatePath)).tabs,{intent:false,artifacts:false,intentions:false},"linked private results cannot touch shared unread state");
      assert.equal((await get(path+"/artifact-feed")).updateReceipt,undefined);
      headers=ownerHeaders;
      assert.deepEqual(ownLinkedPublication,{intent:true,artifacts:true,intentions:false},"actual linked private publication must light owner outcomes after ordinary public head was read");
      assert(ownGrantBadge&&ownGrantReceipt,"real just-accepted linked owner intention needs its own readable notification");
      const unreadBeforeProof=await get(path+"/artifact-feed");assert(unreadBeforeProof.updateReceipt);
      const boundProof=plan.rsi!.handoff!.proof;
      try{
        await bot.updateTask(plan.id,t=>{t.rsi!.handoff!.proof="unbound-badge-proof";});
        assert.deepEqual((await get(updatePath)).tabs,{intent:false,artifacts:false,intentions:false},"invalid linked proof revokes previously unread private head");
        await post(updatePath,{tab:"artifacts",token:unreadBeforeProof.updateReceipt},409);
      }finally{await bot.updateTask(plan.id,t=>{t.rsi!.handoff!.proof=boundProof;});}
      assert.deepEqual((await get(updatePath)).tabs,{intent:true,artifacts:true,intentions:false});
      await clearPublication(first);
      assert.deepEqual((await get(updatePath)).tabs,{intent:false,artifacts:false,intentions:false});
      const steps=feed.cards.filter((c:any)=>c.kind==="step");assert.equal(steps.length,2);
      assert.equal((await get(timeline+"&exact="+steps[0].key)).card.detail,"这份阶段成果只对主人发布。");
      // Combine the actual linked owner grant with the active-first directory.
      // An independent, newer ordinary completion is a real stored record,
      // not another fabricated grant or a shadow of the original request.
      const independentId=(await bot.execute("",{action:"add",kind:"todo",title:"后来完成的独立事项",text:"独立样例终点"})).value.id as string;
      await tick();
      const independent=(await bot.findTask(independentId))!;
      assert(independent.matterId&&independent.matterId!==first.matterId&&independent.status==="done",JSON.stringify(independent));
      const ownOrder=await get(catalog);
      assert.deepEqual(ownOrder.items.map((i:any)=>i.id),[first.matterId,independent.matterId]);
      assert.equal(ownOrder.items[0].activity,"waiting","authorized active linked grant pins the original matter, not its private root");
      assert.equal(ownOrder.items[0].tag,anchorTag);
      headers=readHeaders;
      const shareOrder=await get(catalog);
      assert.deepEqual(shareOrder.items.map((i:any)=>[i.id,i.activity]),[[independent.matterId,"quiet"],[first.matterId,"quiet"]]);
      assert.equal(shareOrder.items[1].tag,anchorTag);
      headers=ownerHeaders;
      if(process.env.VEGA_TEST_LINKED_MATTER_CHROME==="1"){
        await bot.updateProfile(p=>{p.experimentalAlignment=true;});
        for(const u of [owner,viewer])await instance.auth.updateOnboarding(u.id,"skip",(await instance.auth.onboarding(u.id))!.revision);
        const {verifyLinkedMatterApp}=await import("./linked-matter-browser");
        await verifyLinkedMatterApp({dir,origin,fixture:{bot:created.id,matter:first.matterId,independentMatter:independent.matterId,original:original,cadence,anchorTag,planTag,batchTags,workIds:works.map(x=>x.id),versions:works.map(x=>x.deliveryVersions!.at(-1)!.id),password},
          attach:listener=>{browserRequests=listener;}});
      }
      // The viewer just opened the directory in Chromium, acknowledging
      // its unread receipt. Preserve the full post-read snapshot across
      // the following owner-only actions, including that receipt state.
      headers=readHeaders;
      const sharedBeforeStop=await get(catalog);
      assert.deepEqual(sharedBeforeStop.items,shareOrder.items);
      headers=ownerHeaders;
      // A real scope/incarnation change denies a previously valid exact
      // result, and can never turn this grant into an ordinary task.
      const priorPlan=(await bot.findTask(plan.id))!;const h=priorPlan.rsi!.handoff!;const proof=h.proof;
      try{
        await bot.updateTask(plan.id,row=>{row.rsi!.handoff!.proof="unbound-owner-proof";});
        assert(!(await get(timeline)).cards.some((c:any)=>works.some(w=>w.id===c.task)));
        const old=reports.find((c:any)=>c.task===works[0].id);await get(timeline+"&exact="+old.key,404);
        assert.equal((await get(catalog+"&from="+works[0].id)).focused,null);
      }finally{await bot.updateTask(plan.id,row=>{row.rsi!.handoff!.proof=proof;});}
      await bot.control({action:"stop",id:plan.id},undefined,true,undefined,actor);
      assert(!(await get(path+"/active-intents")).cards.some((c:any)=>c.task===plan.id));
      const archived=await get(timeline);assert(works.every(w=>archived.cards.some((c:any)=>c.task===w.id)));
      const endedOrder=await get(catalog);
      assert.deepEqual(endedOrder.items.map((i:any)=>[i.id,i.activity]),[[independent.matterId,"quiet"],[first.matterId,"quiet"]]);
      headers=readHeaders;
      assert.deepEqual(await get(catalog),sharedBeforeStop,"stopping a hidden owner grant must not alter the shared directory/order/summary");
      assert(!(await get(timeline)).cards.some((c:any)=>works.some(w=>w.id===c.task)));
      await get(timeline+"&exact="+steps[0].key,404);
      for(const w of works){const c=reports.find((x:any)=>x.task===w.id);await get(timeline+"&exact="+c.key,404);}
      assert(!(await get(path+"/artifact-feed?matter="+first.matterId)).cards.some((c:any)=>works.some(w=>w.id===c.task)));
    } finally {headers=ownerHeaders;engine.providers.chat=previousProvider;await store.put("config",previousConfig);}
  });
  await t.test("real RSI owner grant timeline uses actual owner publication and refuses shared or old authority",async()=>{
    headers=ownerHeaders;
    const other=await post("/employees",{name:"专用持续委托测试",cwd:dir}),path="/employees/"+other.id;
    await post(path+"/sharing",{userId:alice.id,access:"use"});await post(path+"/sharing",{userId:viewer.id,access:"read"});
    const {Employee}=await import("../server/core/employee"),{Vault}=await import("../server/core/vault"),{Redactor}=await import("../server/core/util"),{HostDeliveryGate}=await import("../server/core/host-delivery-gate");
    const errors:unknown[]=[];let turns=0,densePrivate=false;
    const driver=new Employee(store,new Vault(store),{
      run:async sid=>{
        ++turns;try{
          const session=await store.session(sid),task=(await driver.findTask(session.taskId!))!;
          if(task.rsi?.kind==="scan"){
            for(const key of ["first","second"])await driver.execute(task.id,{action:"add",kind:"todo",text:"检查样例资料 "+key,key});
          }else{
            if(task.rsi?.item==="first"){
              const progress={action:"progress",text:"阶段资料已完成",plan:[{content:"整理阶段资料",status:"completed"}],
                stepOutput:{step:1,label:"实际阶段资料",text:"样例 A 已完成核对。"}};
              // Real model-shaped task_progress receipt before the host accepts
              // the exact inline step body; never fabricate the indexed event.
              const submit=async(callId:string,input=progress)=>{
                await store.append(sid,{role:"assistant",model:"fixture/model",calls:[{id:callId,name:"task_progress",arguments:{
                  message:input.text,plan:input.plan,stepOutput:input.stepOutput,
                }}]});
                return driver.execute(task.id,input);
              };
              const delivered=await submit("actual-rsi-stage");
              assert.equal(delivered.value.stepOutput.duplicate,false);
              const replay=await submit("actual-rsi-stage-replay");
              assert.equal(replay.value.stepOutput.duplicate,true);
              // An internal saved artifact without an actual owner append
              // (the notice index reported it handled) is not a publication.
              const realNotice=store.publishTaskNotice.bind(store);
              const noAppend=t.mock.method(store,"publishTaskNotice",async(...args:Parameters<typeof realNotice>)=>
                args[1].stepOutput&&typeof args[1].stepOutput==="object"&&args[1].stepOutput.label==="未送达阶段"?undefined:realNotice(...args));
              try{
                const invisible={...progress,stepOutput:{...progress.stepOutput,label:"未送达阶段",text:"未送达的内部阶段资料"}};
                assert.equal((await submit("actual-rsi-stage-no-owner-append",invisible)).value.stepOutput.duplicate,false);
              }finally{noAppend.mock.restore();}
            }
            if(densePrivate){
              // Two genuine isolated work items respect the real 50-stage
              // per-task ceiling while together exceeding the old raw scan.
              const count=task.rsi?.item==="first"?33:32;
              for(let i=0;i<count;i++){
                const output={action:"progress",text:"阶段资料已完成",plan:[{content:"整理阶段资料",status:"completed"}],
                  stepOutput:{step:1,label:"私有实际阶段 "+task.rsi?.item+" "+i,text:"只给委托所有者的真实阶段 "+i+"。"}};
                await store.append(sid,{role:"assistant",model:"fixture/model",calls:[{id:"dense-private-"+i,name:"task_progress",arguments:{message:output.text,plan:output.plan,stepOutput:output.stepOutput}}]});
                assert.equal((await driver.execute(task.id,output)).value.stepOutput.duplicate,false);
              }
            }
            const gate=new HostDeliveryGate(store,session,new AbortController().signal,new Redactor());
            const text="已交付本次样例结果 "+task.rsi?.item;
            assert.equal((await driver.execute(task.id,{action:"complete",text,summary:text,deliverableRef:[]},undefined,undefined,[],undefined,{hostDeliveryGate:gate})).value.ok,true);
          }
        }catch(error){errors.push(error);throw error;}
      },cancel:()=>{},isRunning:()=>false,emit:()=>{},
      config:()=>({scenes:{lightweight:["fixture/model"],coding:["fixture/model"],computer:["fixture/model"]},model:"fixture/model",scheduler:{globalSlots:4,perEmployeeSlots:4}}),
    },other.id);driver.wake=()=>{};
    const ownerActor={source:"ui_control" as const,actorId:owner.id};
    async function tick(now=Date.now()){
      await driver.tick(now);
      for(let i=0;i<500&&!(await driver.waitIdle(0));i++)await new Promise(r=>setTimeout(r,10));
      assert(await driver.waitIdle(0));assert.deepEqual(errors,[]);
    }
    try{
      await driver.chat(owner.id);
      await driver.control({action:"settings",rsiEnabled:true,instruction:"持续检查样例文件，处理新发现的事项"},undefined,true,undefined,ownerActor);
      const plan=(await driver.state()).tasks.find(x=>x.rsi?.kind==="plan")!;
      assert(plan);
      await tick(Math.max(Date.now(),plan.schedule!.dueAt));await tick();
      const address=path+"/tasks/"+plan.id+"/matter-feed",directory=path+"/matters?focus="+plan.matterId;
      const initialTurns=turns,read=store.messages.bind(store);
      const messageRead=t.mock.method(store,"messages",(...args:Parameters<typeof store.messages>)=>read(...args));
      let feed;
      try{feed=await get(address);assert.equal(feed.cards.length,3);assert.equal((await get(directory)).focused.id,plan.matterId);
        assert.equal(messageRead.mock.callCount(),0,"matter viewing must not reload all session messages");
        assert.equal(turns,initialTurns,"readonly timeline launched a model turn");
      }finally{messageRead.mock.restore();}
      const timelineAddress=address+"?lane=timeline";
      const timeline=await get(timelineAddress);
      const reportCards=feed.cards.filter((c:any)=>c.kind==="report");assert.equal(reportCards.length,2);
      const stage=timeline.cards.find((c:any)=>c.kind==="step");assert(stage);assert.equal(stage.title,"实际阶段资料");assert.equal(stage.text,"样例 A 已完成核对。");
      assert.deepEqual(timeline.cards.map((c:any)=>c.key),feed.cards.map((c:any)=>c.key));
      const globalArtifacts=await get(path+"/artifact-feed");
      assert.equal(globalArtifacts.cards.length,3);assert.deepEqual(globalArtifacts.cards.map((c:any)=>c.nativeKey),feed.cards.map((c:any)=>c.key));
      assert(globalArtifacts.cards.every((c:any)=>c.matter.id===plan.matterId));
      const globalStage=globalArtifacts.cards.find((c:any)=>c.kind==="step");
      assert.equal((await get(path+"/artifact-feed?exact="+encodeURIComponent(globalStage.key))).card.detail,"样例 A 已完成核对。");
      const stageDetail=await get(timelineAddress+"&exact="+stage.key);assert.equal(stageDetail.card.detail,"样例 A 已完成核对。");
      assert(!JSON.stringify(timeline).includes("未送达"));
      assert((await driver.state()).tasks.some(t=>t.stepOutputs?.some((s:{text?:string})=>s.text==="未送达的内部阶段资料")));
      const actualChat=await driver.chat(owner.id);
      assert.equal((await store.messages(actualChat.id)).filter(row=>row.stepOutput&&typeof row.stepOutput==="object"&&row.stepOutput.text==="样例 A 已完成核对。").length,1);
      // One actual unified cursor, not two separately paginated lists.
      const pages=[];let page=await get(timelineAddress+"&limit=1");
      for(let n=0;n<3;n++){pages.push(...page.cards);if(!page.before)break;page=await get(timelineAddress+"&limit=1&before="+encodeURIComponent(page.before));}
      assert.deepEqual(pages.map((c:any)=>c.key),timeline.cards.map((c:any)=>c.key));
      assert.equal(page.before,undefined);
      const oldCursor=(await get(timelineAddress+"&limit=1")).before;assert(oldCursor);
      // The actual #224 UI uses this newer history catalogue, not the
      // previous registered-matter endpoint. The new grant needs exactly
      // one native entry and its selected work resolves to that same entry.
      const catalog=path+"/matters?view=directory",focus=catalog+"&focus="+plan.matterId;
      const allMessages=store.messages.bind(store),allTasks=store.employeeTask.bind(store);
      const reads=t.mock.method(store,"messages",(...args:Parameters<typeof store.messages>)=>allMessages(...args));
      const rows=t.mock.method(store,"employeeTask",(...args:Parameters<typeof store.employeeTask>)=>allTasks(...args));
      let directoryNow;
      try{directoryNow=await get(focus);
        assert.deepEqual((await get(path+"/matters?view=records&anchor="+plan.id)).records,[]);
        assert.equal(reads.mock.callCount(),0,"new native RSI catalogue must not read complete session history");
        assert.equal(rows.mock.callCount(),0,"directory and native empty archive must not load full task records");
        assert.equal(turns,initialTurns);
      }finally{reads.mock.restore();rows.mock.restore();}
      assert.deepEqual(directoryNow.items.map((x:any)=>x.id),[plan.matterId],"new RSI execution records must not split the owner's unified matter catalogue");
      assert.equal(directoryNow.focused?.id,plan.matterId);assert.equal(directoryNow.focused?.historical,undefined);
      assert.equal(directoryNow.focused?.canReply,false);
      assert(timeline.cards.some((c:any)=>c.key===directoryNow.focused?.recent?.key),"RSI recent must come from an actual owner publication");
      const scopedRsi=await get(timelineAddress);assert.equal(scopedRsi.canReply,false);assert.equal(scopedRsi.replyMode,"rsi_history");
      const fromWork=await get(catalog+"&from="+reportCards[0].task);
      assert.equal(fromWork.focused?.id,plan.matterId);assert.equal(fromWork.focused?.anchor,plan.id);
      assert.deepEqual((await get(path+"/matters?view=records&anchor="+plan.id)).records,[],"new RSI results must not be duplicated as old archival records");
      const selected=reportCards[0],originalWork=(await driver.findTask(selected.task))!,originalPlan=(await driver.findTask(plan.id))!;
      assert.equal(originalWork.execution?.ownerId,owner.id);assert.equal(originalPlan.execution?.ownerId,owner.id);
      const mismatches:string[]=[];
      for(const [label,badExecution] of [
        ["other actor",{...originalWork.execution,ownerId:alice.id}],["missing execution",undefined],
        ["missing owner",{...originalWork.execution,ownerId:undefined}],
      ] as const){
        try{
          await driver.updateTask(originalWork.id,t=>{t.execution=badExecution;});
          if((await get(address)).cards.some((c:any)=>c.key===selected.key))mismatches.push("work "+label);
          if((await get(catalog+"&from="+selected.task)).focused!==null)mismatches.push("unified work "+label);
          const exact=await fetch(origin+"/api"+address+"?exact="+selected.key,{headers});
          if(exact.status!==404)mismatches.push("exact work "+label+":"+exact.status);
        }finally{await driver.updateTask(originalWork.id,t=>{t.execution=originalWork.execution;});}
        try{
          await driver.updateTask(originalPlan.id,t=>{t.execution=badExecution;});
          if((await get(directory)).focused!==null)mismatches.push("plan "+label);
          if((await get(focus)).focused!==null)mismatches.push("unified plan "+label);
          const old=await fetch(origin+"/api"+address,{headers});
          if(old.status!==404)mismatches.push("feed plan "+label+":"+old.status);
        }finally{await driver.updateTask(originalPlan.id,t=>{t.execution=originalPlan.execution;});}
      }
      assert.deepEqual(mismatches,[],"stored execution authority mismatch must close both exact and summarized projection");
      assert.deepEqual((await get(address)).cards,feed.cards);
      const rsiProjection=await store.matterTasksByIds([originalWork.id],["report","rsi-owner"]);
      assert.deepEqual(rsiProjection.get(originalWork.id)!.task.execution,{ownerId:owner.id});
      const planProjection=await store.matterTasksByIds([plan.id],["rsi"]);
      assert.deepEqual(planProjection.get(plan.id)!.task.execution,{ownerId:owner.id});
      assert.equal((await store.matterTasksByIds([originalWork.id],["report"])).get(originalWork.id)!.task.execution,undefined);
      assert(!JSON.stringify(feed).includes('"execution"'),"internal owner projection must not leak");
      // If a later narrow-read optimization accidentally drops the
      // internal field, the grant path must fail closed, not infer owner.
      const actualProjection=store.matterTasksByIds.bind(store);
      const lost=t.mock.method(store,"matterTasksByIds",async(...args:Parameters<typeof store.matterTasksByIds>)=>{
        const rows=await actualProjection(...args);
        for(const value of rows.values())if(value.task.rsi)delete value.task.execution;
        return rows;
      });
      try{
        assert.equal((await get(address)).cards.length,0);
        await get(address+"?exact="+selected.key,404);
        assert.equal((await get(directory)).focused,null);
        assert.equal((await get(focus)).focused,null);assert.equal((await get(catalog+"&from="+selected.task)).focused,null);
      }finally{lost.mock.restore();}

      // Missing RSI metadata cannot turn a genuinely registered grant
      // or work into ordinary history, even though pre-feature rows with
      // no dedicated edge remain readable under old archive rules.
      for(const original of [originalPlan,originalWork]){
        try{
          await driver.updateTask(original.id,t=>{delete t.rsi;});
          assert.equal((await get(catalog+"&from="+original.id)).focused,null);
          assert.equal((await get(path+"/matters?focus="+original.matterId)).focused,null);
          await get(path+"/tasks/"+original.id+"/matter-feed",404);
        }finally{await driver.updateTask(original.id,t=>{t.rsi=original.rsi;});}
      }
      const workEdge=await store.object<any>("rsi-matter-work",originalWork.id);assert(workEdge);
      try{
        await store.save("rsi-matter-work",originalWork.id,{...workEdge,grantBinding:"forged-binding"});
        assert.equal((await get(catalog+"&from="+selected.task)).focused,null);
        assert.equal((await get(address)).cards.length,originalWork.rsi?.item==="first"?1:2);
      }finally{await store.save("rsi-matter-work",originalWork.id,workEdge);}
      assert.deepEqual((await get(address)).cards,feed.cards);
      for(const card of reportCards){assert.equal(card.kind,"report");assert.equal((await get(path+"/tasks/"+card.task+"/delivery-versions/"+card.version)).id,card.version);}
      headers=readHeaders;
      assert.equal((await get(path+"/artifact-feed")).cards.length,0);
      await get(path+"/artifact-feed?exact="+encodeURIComponent(globalStage.key),404);
      await get(timelineAddress,404);await get(timelineAddress+"&exact="+stage.key,404);
      await get(address,404);assert.equal((await get(directory)).focused,null);
      assert.equal((await get(focus)).focused,null);assert.equal((await get(catalog+"&from="+selected.task)).focused,null);
      const writer=await login("matter-member");headers=writer;
      await get(address+"?exact="+selected.key,404);assert.equal((await get(directory)).focused,null);
      assert.equal((await get(focus)).focused,null);assert.equal((await get(catalog+"&from="+selected.task)).focused,null);
      headers=ownerHeaders;await driver.control({action:"stop",id:plan.id},undefined,true,undefined,ownerActor);
      assert.deepEqual((await get(path+"/artifact-feed")).cards.map((c:any)=>c.key),globalArtifacts.cards.map((c:any)=>c.key));
      assert.deepEqual((await get(address)).cards,feed.cards);
      assert.deepEqual((await get(timelineAddress)).cards,timeline.cards);
      assert.equal((await get(timelineAddress+"&exact="+stage.key)).card.detail,"样例 A 已完成核对。");
      await assert.rejects(driver.execute(originalWork.id,{action:"progress",text:"不应出现迟到产物",stepOutput:{step:1,label:"迟到产物",text:"停止后不得发布"}}));
      assert.deepEqual((await get(timelineAddress)).cards,timeline.cards);
      assert((await get(timelineAddress+"&limit=1&before="+encodeURIComponent(oldCursor))).cards.length);
      assert.equal((await get(focus)).focused?.historical,undefined);
      const chat=await driver.chat(owner.id);
      const turn=await store.append(chat.id,{role:"user",actorId:owner.id,text:originalPlan.text});
      const newGrant=await driver.startRsi(owner.id,originalPlan.text,chat.id,turn.seq!);
      const fresh=(await driver.findTask(newGrant.id))!;
      assert.notEqual(fresh.id,plan.id);assert.notEqual(fresh.matterId,plan.matterId);
      const next=path+"/tasks/"+fresh.id+"/matter-feed";
      assert.deepEqual((await get(next)).cards,[]);await get(next+"?exact="+selected.key,404);await get(next+"?lane=timeline&exact="+stage.key,404);await get(next+"?lane=timeline&before="+encodeURIComponent(oldCursor),400);
      assert.equal((await get(catalog+"&focus="+fresh.matterId)).focused?.id,fresh.matterId);
      assert.deepEqual((await get(address)).cards,feed.cards);
      // Drive a genuine second owner-only work grant with 65 actual stage
      // receipts. A shared caller must not infer its existence or count.
      densePrivate=true;await tick(Math.max(Date.now(),fresh.schedule!.dueAt));await tick();densePrivate=false;
      const allPrivate=await get(path+"/artifact-feed?limit=50");
      assert(allPrivate.cards.length>=50&&allPrivate.hasMore&&allPrivate.before);
      const privateCount=Number((await store.one("SELECT count(*) n FROM objects WHERE kind=?","bot-artifact:"+other.id))!.n);
      assert(privateCount>=65,"dense private native publication fixture missing");
      headers=readHeaders;
      const sharedEmpty=await get(path+"/artifact-feed?limit=1");
      const knownPrivate=await fetch(origin+"/api"+path+"/artifact-feed?matter="+fresh.matterId,{headers}),
        unknownPrivate=await fetch(origin+"/api"+path+"/artifact-feed?matter=mt"+"0".repeat(32),{headers});
      assert.deepEqual({visible:sharedEmpty.cards.length,more:sharedEmpty.hasMore,cursor:!!sharedEmpty.before,known:knownPrivate.status,unknown:unknownPrivate.status},
        {visible:0,more:false,cursor:false,known:404,unknown:404},"private publication count or focused existence leaked");
      headers=ownerHeaders;await driver.control({action:"stop",id:fresh.id},undefined,true,undefined,ownerActor);
      // Same BOT, genuine ordinary/public publication; the shared page has
      // just this one card, independently of the private owner history.
      const publicTask=String((await driver.execute("",{action:"add",kind:"todo",title:"真实普通共享产物",text:"普通对照"})).value.id);
      const publicSession=(await store.newSession({employeeId:other.id,ownerId:owner.id,taskId:publicTask,cwd:dir})).id;
      const {indexMatterStep}=await import("../server/core/matter-outcomes");
      await driver.updateTask(publicTask,async t=>{
        t.status="done";const step={at:Date.now(),session:publicSession,ref:1,fingerprint:"fixture-public-step",step:1,explicitLabel:true,label:"普通共享产物",text:"普通共享结果。"};
        (t.stepOutputs||=[]).push(step as any);await indexMatterStep(store,other.id,owner.id,t,step);
      });
      const publicMatter=(await driver.findTask(publicTask))!.matterId!;
      headers=readHeaders;
      const publicOnly=await get(path+"/artifact-feed?limit=1");assert.equal(publicOnly.cards.length,1);
      assert.equal(publicOnly.cards[0].title,"普通共享产物");assert.equal(publicOnly.cards[0].matter.id,publicMatter);
      assert.equal(publicOnly.hasMore,false);assert.equal(publicOnly.before,undefined);
      assert.equal((await get(path+"/artifact-feed?matter="+publicMatter)).cards.length,1);
      assert.equal(Number((await store.one("SELECT count(*) n FROM objects WHERE kind=?","bot-artifact-public:"+other.id))!.n),1);
      headers=ownerHeaders;await post(path+"/sharing",{userId:viewer.id,access:"revoked"});
      headers=readHeaders;await get(path+"/artifact-feed",404);
      headers=ownerHeaders;
      // Synthetic old pre-feature row: only remove its never-published
      // dedicated bridge. Show the original archive, never old evidence.
      const legacyText="持续检查另一条样例旧委托";
      const legacyTurn=await store.append(chat.id,{role:"user",actorId:owner.id,text:legacyText});
      const legacyGrant=await driver.startRsi(owner.id,legacyText,chat.id,legacyTurn.seq!);
      const legacyPlan=(await driver.findTask(legacyGrant.id))!;
      await store.remove("rsi-matter-grant",legacyPlan.id);
      const historical=(await get(catalog+"&focus="+legacyPlan.matterId)).focused;assert.equal(historical?.historical,true);
      await get(path+"/tasks/"+legacyPlan.id+"/matter-feed",404);
      const legacyRecords=await get(path+"/matters?view=records&anchor="+legacyPlan.id);
      assert(legacyRecords.records.every((r:any)=>!r.version));
      assert.equal(await store.object("rsi-matter-grant",legacyPlan.id),undefined);
      await post(path+"/sharing",{userId:alice.id,access:"revoked"});headers=writer;
      const revokedResponse=await fetch(origin+"/api"+address,{headers});assert([403,404].includes(revokedResponse.status));
    }finally{headers=ownerHeaders;driver.close();}
  });
  headers=ownerHeaders;await post(base+"/sharing",{userId:alice.id,access:"revoked"});
  await login("matter-member");await get(route(aId),404);await get(route(aId)+"?view=active",404);
  headers=ownerHeaders;await employee.updateProfile(p=>{p.experimentalAlignment=false;});
  const off=await get(route(aId));assert(off.tasks.every((x:any)=>x.requirementAlignment===false&&!x.requirementHistory));
  await employee.update(s=>{s.tasks=s.tasks.filter(task=>task.id!==bId);});
  const after=await get(route(aId));assert.deepEqual(after.tasks.map((x:any)=>x.id),[aId]);await get(route(bId),404);
});
