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
import {attachMatter,detachTaskMatter,taskMatterScope,memberKey} from "../server/core/matters";
import {saveDeliveryVersion,VersionFiles} from "../server/core/delivery-versions";
import {indexMatterReport} from "../server/core/matter-outcomes";

test("real first host write preserves proved historical business scope, original versions and publication bindings",async t=>{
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

  const anchor=(await employee.findTask(aId))!;
  const mGoal="运行中的历史续作：确认官网最新套餐";
  const oldRun={...legacy,id:"independent-live-parented",createdAt:anchor.createdAt+1000,status:"running",chainId:anchor.chainId,chainSeq:300,parentId:aId,origin:aId,edgeKind:"follow_up",title:"在核对官网",requirementHistory:[{...version,at:anchor.createdAt+3000,goal:mGoal}]};
  const liveOther={...legacy,id:"independent-live-separate",createdAt:anchor.createdAt+2000,status:"running",title:"在核对另一件事",requirementHistory:[{...version,at:anchor.createdAt+4000,goal:"独立旧事项正在核对"}]};
  for(const r of [oldRun,liveOther])await store.putEmployeeTask(bot.id,r.id,true,r.createdAt,JSON.stringify(r));
  const from=await get(base+"/matters?view=directory&from="+oldRun.id);
  const original=await get(base+"/matters?view=records&anchor="+aId+"&lane=outcomes");
  const singleton=await get(base+"/matters?view=records&anchor="+liveOther.id+"&lane=intents");
  const oldLane=await get(base+"/matters?view=records&anchor="+aId+"&lane=intents");
  const newLane=await get(base+"/tasks/"+aId+"/matter-feed?lane=intents");
  assert.equal(from.focused.id,whole.matterId);
  assert(original.records.some((r:any)=>r.task===oldRun.id));
  assert(singleton.records.some((r:any)=>r.goal===liveOther.requirementHistory[0].goal));
  assert.equal((await store.employeeTask(oldRun.id))!.task.requirementHistory[0].goal,mGoal);
  const suppressed=[];
  for(const [suffix,delta] of Object.entries({terminal:{status:"done"},pending:{supplementPending:true},question:{requirementHistory:[{...version,question:"是否确认？"}]},stale:{revision:1}})){
   const ctrl={...liveOther,id:"independent-control-"+suffix,...delta};await store.putEmployeeTask(bot.id,ctrl.id,ctrl.status==="running",ctrl.createdAt,JSON.stringify(ctrl));
   const result=await get(base+"/matters?view=records&anchor="+ctrl.id+"&lane=intents");assert.equal(result.records.length,0,suffix);suppressed.push(suffix);
  }
  console.log("independent suppressed controls",suppressed);
  console.log("INDEPENDENT MIXED",JSON.stringify({attached:from.focused.id===whole.matterId,childInOriginals:true,standaloneActiveCount:singleton.records.length,mixedArchiveIntents:oldLane.records,mixedTimelineIntents:newLane.cards.map((c:any)=>c.title)}));
  assert([...oldLane.records,...newLane.cards].some((r:any)=>r.goal===mGoal||r.title===mGoal),"已收进现有事项的运行中旧续作，当前意图消失");
  const beforeOldFocus=await get(base+"/matters?view=directory&from="+oldRun.id);
  const scopeBefore=await store.all("SELECT id,data FROM objects WHERE kind=? ORDER BY id","matter:"+bot.id);
  // Normal business write, with no new routing, no user choosing another matter.
  await employee.updateTask(oldRun.id,task=>{task.progress=[{at:oldRun.createdAt+100,text:"官网第二个页面已取得，继续核验"}]});
  const afterTask=(await employee.findTask(oldRun.id))!;
  const afterFocus=await get(base+"/matters?view=directory&from="+oldRun.id);
  const afterOriginal=await get(base+"/matters?view=records&anchor="+aId+"&lane=outcomes");
  const afterFeed=await get(base+"/tasks/"+aId+"/matter-feed?lane=intents");
  const scopeAfter=await store.all("SELECT id,data FROM objects WHERE kind=? ORDER BY id","matter:"+bot.id);
  const report={oldMatter:beforeOldFocus.focused.id,newMatter:afterFocus.focused.id,stored:afterTask.matterId,registeredBefore:scopeBefore.length,registeredAfter:scopeAfter.length,originalStillInMatter:afterOriginal.records.some((r:any)=>r.task===oldRun.id),intentStillInMatter:afterFeed.cards.some((r:any)=>r.title===mGoal)};
  console.log("INDEPENDENT NORMAL MUTATION",JSON.stringify(report));
  assert.equal(afterFocus.focused.id,whole.matterId,"正常更新进度让同一可信关联续作另立事项");
  assert(report.originalStillInMatter,"旧续作从事项原记录消失");
  assert(report.intentStillInMatter,"旧续作的有效意图从原事项消失");
  assert.equal(report.registeredBefore,report.registeredAfter);
  const projectedKey=oldLane.records[0].key;
  await get(base+"/tasks/"+aId+"/matter-feed?lane=intents&exact="+projectedKey,404);
  await employee.updateTask(oldRun.id,t=>{t.progress!.push({at:Date.now(),text:"第二次普通进度"});});
  assert.equal((await get(base+"/matters?view=directory&from="+oldRun.id)).focused.id,whole.matterId);
  assert.equal((await get(base+"/tasks/"+aId+"/matter-feed?lane=intents")).cards.filter((c:any)=>c.title===mGoal).length,1);

  await t.test("unregistered root first and unregistered child first both become one real matter, with untouched originals",async()=>{
   for(const mode of ["root-first","child-first"]){
    const root={...oldRun,id:"old-"+mode+"-root",title:"旧历史根 "+mode,createdAt:oldRun.createdAt+10000,chainId:"legacy-"+mode,chainSeq:1,parentId:undefined,origin:undefined,edgeKind:undefined,
      requirementHistory:[{...version,goal:"旧根仍在核对 "+mode}]};
    const child={...oldRun,id:"old-"+mode+"-child",title:"旧后续 "+mode,createdAt:root.createdAt+1,chainId:root.chainId,chainSeq:2,parentId:root.id,origin:root.id,edgeKind:"follow_up",
      requirementHistory:[{...version,goal:"旧子仍在核对 "+mode}]};
    const archive={...child,id:"legacy-report-"+mode,title:"保留原报告 "+mode,createdAt:child.createdAt+1,chainSeq:3,status:"done",workSession:(await store.newSession({employeeId:bot.id,ownerId:owner.id,taskId:"legacy-report-"+mode,cwd:dir})).id};
    const files=new VersionFiles();await files.stage(store,bot.id,archive as any,[{name:"原附件.txt",data:Buffer.from("冻结原文附件 "+mode)}]);
    const v1=await saveDeliveryVersion(store,bot.id,archive as any,"真实旧结果","final",files,"旧报告正文 "+mode);assert(v1);
    for(const row of [root,child,archive])await store.putEmployeeTask(bot.id,row.id,row.status!=="done",row.createdAt,JSON.stringify(row));
    const from=(id:string)=>get(base+"/matters?view=directory&from="+id);
    const before=(await from(root.id)).focused,priorRoot=(await store.employeeTask(root.id))!.task;
    const archiveRaw=(await store.employeeTask(archive.id))!.task,registry=await count();
    assert.equal((await from(child.id)).focused.id,before.id);assert.match(before.id,/^old\./);assert.equal(await count(),registry);
    const first=mode==="root-first"?root:child,second=mode==="root-first"?child:root;
    await employee.updateTask(first.id,t=>{t.progress=[{at:Date.now(),text:"正常继续"}];});
    const actual=(await from(root.id)).focused;assert.match(actual.id,/^mt[0-9a-f]{32}$/);assert.equal(actual.anchor,root.id);assert.equal((await from(child.id)).focused.id,actual.id);
    assert.equal(await count(),registry+1,"must create one real matter for the whole proved old lineage");
    if(mode==="child-first"){const {matterId,...untouched}=(await store.employeeTask(root.id))!.task;assert.equal(matterId,actual.id);assert.deepEqual(untouched,priorRoot,"only the true root display identity is materialized");}
    const feed=base+"/tasks/"+root.id+"/matter-feed?lane=intents";
    const active=(await get(feed)).cards;
    for(const goal of [root.requirementHistory[0].goal,child.requirementHistory[0].goal])assert.equal(active.filter((c:any)=>c.title===goal&&c.current).length,1,goal);
    await employee.updateTask(second.id,t=>{t.progress=[{at:Date.now(),text:"后一次正常更新"}];});
    assert.equal(await count(),registry+1);
    for(const id of [root.id,child.id])assert.equal((await employee.findTask(id))?.matterId,actual.id);
    assert.deepEqual((await store.employeeTask(archive.id))!.task,archiveRaw,"archive provenance unchanged");
    const original=await get(base+"/matters?view=records&anchor="+root.id+"&lane=outcomes");
    assert(original.records.some((r:any)=>r.task===archive.id&&r.version===v1.version.id));
    const exact=base+"/tasks/"+archive.id+"/delivery-versions/"+v1.version.id;
    assert.equal((await get(exact)).body,"旧报告正文 "+mode);const file=await fetch(origin+"/api"+exact+"/files/0",{headers});
    assert(file.ok);assert.equal(await file.text(),"冻结原文附件 "+mode);
    assert(!(await get(base+"/tasks/"+root.id+"/matter-feed")).cards.some((c:any)=>c.version===v1.version.id),"old report was retroactively published");
   }
  });
  await t.test("ordinary writes never manufacture a route for an unknown/explicitly independent or wrong-scope source",async()=>{
   for(const [suffix,delta] of Object.entries({
    unknown:{edgeKind:"fork"},locked:{routing:{locked:true}},wrongOwner:{owner:{token:"different-owner",name:""}},otherActor:{creatorId:alice.id},
    changedOrigin:{origin:"unproved-origin"},unconfirmedBusiness:{edgeKind:"unknown",businessParentId:aId},
   })){
    const row={...oldRun,id:"independent-"+suffix,chainSeq:400,...delta};
    await store.putEmployeeTask(bot.id,row.id,true,row.createdAt,JSON.stringify(row));
    await employee.updateTask(row.id,t=>{t.progress=[{at:Date.now(),text:"正常进度"}];});
    assert((await employee.findTask(row.id))?.matterId);assert.notEqual((await employee.findTask(row.id))?.matterId,whole.matterId,suffix);
   }
   const separately=(await employee.execute("",{action:"add",kind:"todo",title:"显式独立",text:"独立范围"})).value.id;
   const separateMatter=(await employee.findTask(separately))!.matterId;
   await employee.updateTask(separately,t=>{t.parentId=aId;t.origin=aId;t.chainId=anchor.chainId;t.chainSeq=800;t.edgeKind="follow_up";});
   assert.equal((await employee.findTask(separately))?.matterId,separateMatter);assert.notEqual(separateMatter,whole.matterId);
  });

  await t.test("real rollback and stale bulk root row preserve one identity; changed or revoked source does not join",async()=>{
   const make=async(suffix:string)=>{
    const root={...oldRun,id:"transaction-"+suffix+"-root",title:"事务旧根 "+suffix,createdAt:oldRun.createdAt+20000,chainId:"transaction-"+suffix,chainSeq:1,parentId:undefined,edgeKind:undefined,origin:undefined};
    const child={...oldRun,id:"transaction-"+suffix+"-child",title:"事务旧子 "+suffix,createdAt:root.createdAt+1,chainId:root.chainId,chainSeq:2,parentId:root.id,origin:root.id,edgeKind:"follow_up"};
    for(const row of [root,child])await store.putEmployeeTask(bot.id,row.id,true,row.createdAt,JSON.stringify(row));return {root,child};
   };
   const {root,child}=await make("rollback"),before=await count(),snapshot=await store.employeeTasks(bot.id);
   await assert.rejects(store.transaction(async()=>{await employee.updateTask(child.id,t=>{t.progress=[{at:Date.now(),text:"事务内尚未提交"}];});throw Error("synthetic rollback");}),/synthetic rollback/);
   assert.deepEqual(await store.employeeTasks(bot.id),snapshot);assert.equal(await count(),before);
   // Same write is retried through the actual bulk-state persistence path;
   // force child first to leave a stale root object in the working set.
   await employee.update(state=>{
    const r=state.tasks.find((t:any)=>t.id===root.id)!,c=state.tasks.find((t:any)=>t.id===child.id)!;
    assert(r&&c);for(const t of [r,c])t.progress=[{at:Date.now(),text:"重试已提交"}];
    state.tasks=[c,r,...state.tasks.filter((t:any)=>t.id!==r.id&&t.id!==c.id)];
   });
   const currentRoot=(await employee.findTask(root.id))!,currentChild=(await employee.findTask(child.id))!;
   assert(currentRoot.matterId);assert.equal(currentChild.matterId,currentRoot.matterId);assert.equal(await count(),before+1);

   const changed={...oldRun,id:"changed-at-first-write",chainSeq:9999};
   await store.putEmployeeTask(bot.id,changed.id,true,changed.createdAt,JSON.stringify(changed));
   const focus=async(id:string)=>get(base+"/matters?view=directory&from="+id);
   assert.equal((await focus(changed.id)).focused.id,whole.matterId);
   await employee.updateTask(changed.id,t=>{t.routing={...t.routing,locked:true} as any;t.progress=[{at:Date.now(),text:"真实明确新归属"}];});
   assert.notEqual((await focus(changed.id)).focused.id,whole.matterId);

   // Real shared actor and actual persisted private DM, then revoke before
   // the historical write. The prior proved display branch must not become
   // a new membership under the revoked dialog scope.
   const {botDialog}=await import("../server/core/bot-sharing");
   const shared=await botDialog(employee,{id:alice.id,role:"operator"});
   const sr={...root,id:"revoked-actor-root",creatorId:alice.id,chainId:"revoked-actor-lineage",chatSource:{session:shared.id,seq:1}};
   const sc={...child,id:"revoked-actor-child",creatorId:alice.id,chainId:sr.chainId,parentId:sr.id,origin:sr.id,chatSource:{session:shared.id,seq:2}};
   for(const row of [sr,sc])await store.putEmployeeTask(bot.id,row.id,true,row.createdAt,JSON.stringify(row));
   const aliceHeaders=await login("matter-member");headers=ownerHeaders;
   assert.equal((await focus(sr.id)).focused.id,(await focus(sc.id)).focused.id,"valid source before revocation");
   await post(base+"/sharing",{userId:alice.id,access:"revoked"});
   await employee.updateTask(sc.id,t=>{t.progress=[{at:Date.now(),text:"宿主仍执行自己的旧任务"}];});
   assert.notEqual((await focus(sr.id)).focused.id,(await focus(sc.id)).focused.id);
   assert.equal((await employee.findTask(sr.id))?.matterId,undefined);
   try{headers=aliceHeaders;await get(base+"/matters?view=directory&from="+sc.id,404);}finally{headers=ownerHeaders;}
  });

  await t.test("injected decision-to-lock window uses the real materialized root membership, not a second matter",async sub=>{
   // SQLite serializes writers. Inject actual sibling host mutation in the
   // stale-plan / anchor-read window, with real SQLite transactions and
   // no fabricated rows/query replies. This models a MySQL current locking
   // read after another transaction materialized, not a MySQL runtime test.
   for(const mode of ["same-root","different-explicit-root","missing-member","same-shared-root","revoked-in-window","multi-hop-same-root","intermediate-rebound"]){
    let sharedId:string|undefined;
    const {botDialog,changeShare,BOT_SHARE}=await import("../server/core/bot-sharing");
    if(mode==="same-shared-root"||mode==="revoked-in-window"){
      await post(base+"/sharing",{userId:alice.id,access:"use"});
      sharedId=(await botDialog(employee,{id:alice.id,role:"operator"})).id;
    }
    const actor=sharedId?{creatorId:alice.id,chatSource:{session:sharedId,seq:1}}:{};
    const root={...oldRun,id:"race-"+mode+"-root",title:"竞争旧根 "+mode,...actor,createdAt:oldRun.createdAt+40000,chainId:"race-"+mode,chainSeq:1,parentId:undefined,origin:undefined,edgeKind:undefined};
    const middle=mode==="multi-hop-same-root"||mode==="intermediate-rebound"?{...root,id:"race-"+mode+"-middle",title:"中间已证父节点",chainSeq:2,createdAt:root.createdAt+1,parentId:root.id,origin:root.id,edgeKind:"follow_up"}:undefined;
    const next=(n:number)=>({...oldRun,id:"race-"+mode+"-child-"+n,title:"竞争旧子 "+n,...(sharedId?{creatorId:alice.id,chatSource:{session:sharedId,seq:n+1}}:{}),createdAt:root.createdAt+n+(middle?1:0),chainId:root.chainId,chainSeq:n+1+(middle?1:0),parentId:middle?.id||root.id,origin:middle?.id||root.id,edgeKind:"follow_up",
      requirementHistory:[{...version,goal:"真实旧子意图 "+n}]});
    const first=next(1),second=next(2),registry=await count();
    for(const row of [root,...(middle?[middle]:[]),first,second])await store.putEmployeeTask(bot.id,row.id,true,row.createdAt,JSON.stringify(row));
    const before=await store.employeeTask(root.id);assert(before&&!before.task.matterId);
    const originalOne=store.one.bind(store),objectRead=store.object.bind(store);
    const oldShare=sharedId?await store.object(BOT_SHARE,bot.id):undefined;
    let fired=false,revoked=false,staleShareRead=false,currentGrantRead=false;
    // In the revoke case, the original non-locking share read sees the
    // genuine earlier snapshot, as in a repeatable-read transaction.
    // Current locking reads remain real SQLite rows; the host revokes it
    // in the intervening write, not by synthesizing a denial.
    const priorSnapshot=sub.mock.method(store,"object",async(kind:string,key:string)=>{
     if(mode==="revoked-in-window"&&revoked&&kind===BOT_SHARE&&key===bot.id){staleShareRead=true;return oldShare;}
     return objectRead(kind,key);
    });
    const seam=sub.mock.method(store,"one",async(sql:string,...params:any[])=>{
     if(revoked&&sql.startsWith("SELECT data FROM objects WHERE kind=? AND id=?")&&params[0]===BOT_SHARE&&params[1]===bot.id)currentGrantRead=true;
     if(!fired&&sql.startsWith("SELECT data,active FROM employee_tasks WHERE employee=? AND id=?")&&params[0]===bot.id&&params[1]===root.id){
      fired=true;
      if(mode==="different-explicit-root"){
       const target=(await employee.findTask(aId))!;
       await employee.updateTask(root.id,async t=>{const scope=await taskMatterScope(store,bot.id,owner.id,t);assert(scope);assert(await attachMatter(store,bot.id,owner.id,t,target,scope));});
      }else{
       await employee.updateTask(first.id,t=>{t.progress=[{at:Date.now(),text:"另一真实会话先完成首写"}];});
       if(mode==="revoked-in-window"){await changeShare(employee,{id:owner.id,role:"admin"},{userId:alice.id,access:"revoked"});revoked=true;}
       if(mode==="intermediate-rebound"){
        assert(middle);const other=(await employee.findTask(aId))!;
        await employee.updateTask(middle.id,async t=>{const scope=await taskMatterScope(store,bot.id,owner.id,t);assert(scope);assert(await attachMatter(store,bot.id,owner.id,t,other,scope));});
       }
       if(mode==="missing-member"){
        const actualRoot=(await employee.findTask(root.id))!;assert(actualRoot.matterId);
        await store.remove("matter-members:"+bot.id+":"+actualRoot.matterId,memberKey(actualRoot));
       }
      }
     }
     return originalOne(sql,...params);
    });
    try{await employee.updateTask(second.id,t=>{t.progress=[{at:Date.now(),text:"原会话随后进行锁读"}];});}
    finally{seam.mock.restore();priorSnapshot.mock.restore();}
    if(mode==="revoked-in-window")assert(staleShareRead&&currentGrantRead,"did not exercise stale prior grant/current locked grant distinction");
    assert(fired,"did not exercise the exact stale-plan/current-lock-read seam");
    const r=(await employee.findTask(root.id))!,a=(await employee.findTask(first.id))!,b=(await employee.findTask(second.id))!;
    console.log("LEGACY LOCK WINDOW",JSON.stringify({mode,root:r.matterId,first:a.matterId,second:b.matterId,registeredBefore:registry,registeredAfter:await count()}));
    if(mode==="same-root"||mode==="same-shared-root"||mode==="multi-hop-same-root"){
     assert(r.matterId);assert.equal(b.matterId,r.matterId);assert.equal(a.matterId,r.matterId);
     assert.equal(await count(),registry+1,"same genuine root cannot produce an extra visible matter");
     const feed=base+"/tasks/"+root.id+"/matter-feed?lane=intents";
     const cards=(await get(feed)).cards;
     for(const task of [first,second])assert.equal(cards.filter((c:any)=>c.title===task.requirementHistory[0].goal&&c.current).length,1);
    }else{
     assert(b.matterId);assert.notEqual(b.matterId,r.matterId,"no adoption of a changed/invalid real root");
     if(mode==="different-explicit-root"){assert.equal(r.matterId,whole.matterId);assert.equal(await count(),registry+1);}
     else {assert.equal(await count(),registry+2);
      if(mode==="intermediate-rebound")assert.equal((await employee.findTask(middle!.id))?.matterId,whole.matterId);
     }
    }
   }
  });

  await t.test("old publication membership incarnation cannot be replayed into the new real binding",async()=>{
   const tId=(await employee.control({action:"redispatch",id:aId,confirmed:true},undefined,true,undefined,{source:"ui_control",actorId:owner.id})).id;
   const helper=(await employee.control({action:"redispatch",id:aId,confirmed:true},undefined,true,undefined,{source:"ui_control",actorId:owner.id})).id;
   const stored=()=>store.object<any>("matter-members:"+bot.id+":"+whole.matterId,memberKey(tTask()));
   const tTask=()=>activeTask!; let activeTask=await employee.findTask(tId);assert(activeTask?.matterId===whole.matterId);
   const beforeBinding=(await stored()).binding;
   const publish=async(id:string,title:string)=>{
    let savedVersion="";const ses=await store.newSession({employeeId:bot.id,taskId:id,ownerId:owner.id,cwd:dir});
    await employee.updateTask(id,async t=>{
     t.status="done";t.workSession=ses.id;t.summary=title;t.deliverable=title;t.supplementPending=undefined;
     const saved=await saveDeliveryVersion(store,bot.id,t,title,"final",undefined,title);assert(saved);savedVersion=saved.version.id;
     const profile=await employee.profile();await (employee as any).publishFinalDeliveryToChat(profile.chatSession||(await employee.chat(owner.id)).id,t,{role:"assistant",delivery:true,conclusion:"success",text:title,deliveryVersion:saved.version,tasks:[{id,title: t.title,status:"done"}]},false);
    });return savedVersion;
   };
   await publish(helper,"同一事项的另一份结论。");
   const v1=await publish(tId,"旧真实结论一。"),feed=base+"/tasks/"+aId+"/matter-feed";
   const page=await get(feed+"?limit=1");const oldCard=page.cards[0];assert.equal(oldCard.version,v1);assert(page.before);
   const oldRelease=await store.object<any>("matter-report-release",v1);
   assert.equal(oldRelease.binding,beforeBinding);
   await employee.updateTask(tId,t=>detachTaskMatter(store,bot.id,owner.id,t));
   const nativeAnchor=(await employee.findTask(aId))!;
   await employee.updateTask(tId,async t=>{const scope=await taskMatterScope(store,bot.id,owner.id,t);assert(scope);assert(await attachMatter(store,bot.id,owner.id,t,nativeAnchor,scope));});
   activeTask=await employee.findTask(tId);assert(activeTask?.matterId===whole.matterId);
   assert.notEqual((await stored()).binding,beforeBinding);
   // Real host publication index replay (not a fabricated card or database event).
   await employee.updateTask(tId,t=>indexMatterReport(store,bot.id,owner.id,t,v1,oldRelease.at,"旧真实结论一。"));
   assert.deepEqual(await store.object<any>("matter-report-release",v1),oldRelease);
   await get(feed+"?exact="+oldCard.key,404);
   const oldVersion=base+"/tasks/"+tId+"/delivery-versions/"+v1;
   assert.equal((await get(oldVersion)).body,"旧真实结论一。");
   const v2=await publish(tId,"真实新结论二。");
   const release2=await store.object<any>("matter-report-release",v2);
   assert.equal(release2.binding,(await stored()).binding);
   await employee.updateTask(tId,t=>indexMatterReport(store,bot.id,owner.id,t,v2,release2.at,"真实新结论二。"));
   const now=(await get(feed)).cards;assert.equal(now.filter((x:any)=>x.version===v2).length,1);assert(!now.some((x:any)=>x.version===v1));
   const tail=(await get(feed+"?limit=1&before="+encodeURIComponent(page.before))).cards;
   assert(!tail.some((x:any)=>x.version===v1||x.version===v2),"old cursor may not see new binding/version");
   assert.equal((await get(oldVersion)).body,"旧真实结论一。");
  });
});
