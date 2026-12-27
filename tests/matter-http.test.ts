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
