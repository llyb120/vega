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
import { attachMatter,taskMatterScope } from "../server/core/matters";

test("mixed matter exposes genuine live legacy intentions in both read paths without registering them",async t=>{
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
  const archive=base+"/matters?view=records&anchor="+aId+"&lane=intents",feed=base+"/tasks/"+aId+"/matter-feed?lane=intents";
  const persisted=async()=>({
   old:await store.one("SELECT data FROM employee_tasks WHERE id=?",oldRun.id),
   registry:await store.all("SELECT kind,id,data FROM objects WHERE kind LIKE 'matter%' ORDER BY kind,id")
  });
  const readFence=await persisted();
  const projected=oldLane.records.find((r:any)=>r.goal===mGoal),card=newLane.cards.find((r:any)=>r.title===mGoal);
  assert(projected,"mixed archive lacks current legacy intent");assert(card,"formal matter feed lost projected active intent");assert.equal(card.key,projected.key);
  assert.deepEqual([card.current,card.at,card.text],[true,projected.at,projected.acceptance]);
  assert.equal((await get(feed+"&exact="+encodeURIComponent(card.key))).card.title,mGoal);
  assert.deepEqual(await persisted(),readFence,"read projection must not write any task, membership or event");

  await t.test("owner/share/applicable lineage negatives and same-clock original/version identities",async()=>{
   const candidates=[];
   for(let i=0;i<19;i++){
    const row={...oldRun,id:"mixed-page-"+i,createdAt:oldRun.createdAt+i,chainSeq:301+i,requirementHistory:[{...version,at:i===0?456:oldRun.requirementHistory[0].at,goal:"同一时钟旧续作 "+i}]};
    await store.putEmployeeTask(bot.id,row.id,true,row.createdAt,JSON.stringify(row));candidates.push(row);
   }
   for(const [id,delta] of Object.entries({
    "mixed-private":{deliveryVersions:[{ownerOnly:owner.id,id:"private",status:"draft"}]},
    "mixed-cross-scope":{creatorId:alice.id},
    "mixed-unproved":{parentId:"missing",origin:"missing"},
    "mixed-pending":{supplementPending:true},
    "mixed-stale":{revision:1},
    "mixed-question":{requirementHistory:[{...version,goal:"mixed-question",question:"确认？"}]},
    "mixed-ended":{status:"done"},
    "mixed-unknown-status":{status:"unknown"},
    "mixed-terminal-alias":{status:"completed"},
   })){
    const row={...oldRun,id,title:id,requirementHistory:[{...version,goal:id}],...delta};
    await store.putEmployeeTask(bot.id,row.id,row.status!=="done",row.createdAt,JSON.stringify(row));
   }
   const collect=async(path:string,limit=0,field="cards")=>{
    let before="",items:any[]=[],n=0;
    do{const page=await get(path+(limit?"&limit="+limit:"")+(before?"&before="+encodeURIComponent(before):""));
      items.push(...page[field]);before=page.before||"";assert(++n<40,"stuck cursor");}while(before);
    assert.equal(new Set(items.map(i=>i.key)).size,items.length,"duplicated exact sources");
    assert.deepEqual(items.map(i=>i.key),items.map(i=>i.key).sort().reverse(),"cross-source ordering");
    return items;
   };
   const allArchive=await collect(archive,0,"records"),allFeed=await collect(feed,3);
   assert.equal(allArchive.length,21);assert.equal(allFeed.length,22);
   assert.deepEqual(allFeed.filter((x:any)=>x.key.includes(":h:")).map((x:any)=>x.key),allArchive.map((x:any)=>x.key));
   assert.equal(allFeed.filter((x:any)=>x.title==="合法后续需求").length,1);
   for(const hidden of ["mixed-cross-scope","mixed-unproved","mixed-pending","mixed-stale","mixed-question","mixed-ended","mixed-unknown-status","mixed-terminal-alias"])
     assert(!allFeed.some(x=>x.title===hidden),hidden);
   assert(allFeed.some(x=>x.title==="mixed-private"));
   const privateKey=allFeed.find(x=>x.title==="mixed-private").key;
   try{
    headers=readHeaders;
    for(const path of [archive,feed]){
      const got=await collect(path,path===feed?4:0,path===feed?"cards":"records");
      assert(!got.some(x=>x.title==="mixed-private"||x.goal==="mixed-private"));
      assert(got.some(x=>x.goal===mGoal||x.title===mGoal));
    }
    await get(feed+"&exact="+privateKey,404);
   }finally{headers=ownerHeaders;}
   for(const row of candidates)await store.putEmployeeTask(bot.id,row.id,false,row.createdAt,JSON.stringify({...row,status:"done"}));
   const revision={...oldRun,revision:1,requirementHistory:[{...version,at:oldRun.requirementHistory[0].at,revision:1,version:2,goal:"修订后的实际旧意图"}]};
   await store.putEmployeeTask(bot.id,oldRun.id,true,oldRun.createdAt,JSON.stringify(revision));
   await get(feed+"&exact="+card.key,404);
   const changed=(await get(feed)).cards.find((x:any)=>x.title==="修订后的实际旧意图");
   assert(changed);assert.notEqual(changed.key,card.key);
   assert.equal((await get(feed+"&exact="+changed.key)).card.title,"修订后的实际旧意图");
   assert(!(await get(feed)).cards.some((x:any)=>x.title===mGoal),"unrecorded version became fabricated history");

   // A genuine host attachment changes which mechanism owns this source:
   // the projected key expires and only the indexed registered intent remains.
   await employee.updateTask(oldRun.id,async task=>{
    const prior=await employee.findTask(aId);assert(prior);
    const scope=await taskMatterScope(store,bot.id,owner.id,task);assert(scope);
    assert(await attachMatter(store,bot.id,owner.id,task,prior,scope));
   });
   await get(feed+"&exact="+changed.key,404);
   const after=(await get(feed)).cards.filter((x:any)=>x.title==="修订后的实际旧意图");
   assert.equal(after.length,1);assert(!after[0].key.includes(":h:"));
   assert(!(await get(archive)).records.some((x:any)=>x.task===oldRun.id));
   await employee.updateTask(oldRun.id,task=>{task.status="done";});
   assert(!(await get(feed)).cards.some((x:any)=>x.title==="修订后的实际旧意图"));
   assert(!(await get(archive)).records.some((x:any)=>x.task===oldRun.id));
   await post(base+"/sharing",{userId:viewer.id,access:"revoked"});headers=readHeaders;
   await get(archive,404);await get(feed,404);headers=ownerHeaders;
  });
});
