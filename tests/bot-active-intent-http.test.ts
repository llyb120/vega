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

test("Bot-wide live intent slots use accepted versions and revalidate task liveness and scope",async t=>{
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
  const feed=base+"/active-intents";
  await employee.updateProfile(p=>{p.experimentalAlignment=true;});
  const viewer=await instance.auth.add({username:"artifact-viewer",role:"viewer",password});
  const outsider=await instance.auth.add({username:"artifact-outsider",role:"operator",password});
  await post(base+"/sharing",{userId:viewer.id,access:"read"});
  const login=async(username:string)=>{headers={Origin:origin,"Content-Type":"application/json"};await post("/auth/login",{username,password});return headers;};
  const viewerHeaders=await login(viewer.username),outsiderHeaders=await login(outsider.username);headers=ownerHeaders;
  const create=async(title:string)=>String((await employee.execute("",{action:"add",kind:"todo",title,text:title})).value.id);
  let at=1000;
  const version=(n:number,goal:string)=>({version:n,revision:n,at:++at,goal,acceptance:goal+"验收",counterexample:goal+"反例"});
  const a=await create("甲目标"),a1=version(1,"甲初版"),a2=version(2,"甲当前");
  await employee.updateTask(a,t=>{t.status="running";t.revision=1;t.requirementHistory=[a1];});
  await employee.updateTask(a,t=>{t.revision=2;t.requirementHistory=[a1,a2];});
  await employee.updateTask(a,t=>{t.status="done";});
  const b=String((await employee.control({action:"redispatch",id:a,confirmed:true},undefined,true,undefined,{source:"ui_control",actorId:owner.id})).id),b1=version(1,"乙初版"),b2=version(2,"乙当前");
  await employee.updateTask(b,t=>{t.status="running";t.revision=1;t.requirementHistory=[b1];});
  await employee.updateTask(b,t=>{t.revision=2;t.requirementHistory=[b1,b2];});
  await employee.updateTask(a,t=>{t.status="running";});
  const ma=(await employee.findTask(a))!.matterId!;assert.equal((await employee.findTask(b))!.matterId,ma);
  const legacy:any={id:"old-intent-fixture",employeeId:bot.id,creatorId:owner.id,title:"旧目标",text:"旧需求",status:"running",profile:"lightweight",cwd:dir,owner:{token:"",name:""},createdAt:1,plan:[],progress:[],revision:2,requirementHistory:[version(1,"未证有效旧版"),version(2,"原档当前")]};
  await store.putEmployeeTask(bot.id,legacy.id,true,legacy.createdAt,JSON.stringify(legacy));
  const raw=await create("未证历史版本"),raw1=version(1,"从未接受的旧版"),raw2=version(2,"仅当前已接受");
  await employee.updateTask(raw,t=>{t.status="running";t.revision=2;t.requirementHistory=[raw1,raw2];});
  const ids:string[]=[];
  for(let i=0;i<31;i++){const id=await create("独立同名目标"),v=version(1,"独立目标 "+i);ids.push(id);await employee.updateTask(id,t=>{t.status="queued";t.revision=1;t.requirementHistory=[v];});}
  const queries:{sql:string;args:unknown[]}[]=[],rawAll=store.all.bind(store),spy=t.mock.method(store,"all",(sql:string,...args:unknown[])=>{queries.push({sql,args});return rawAll(sql,...args);});
  let first:any;try{first=await get(feed+"?limit=4");}finally{spy.mock.restore();}
  assert.equal(first.cards.length,4);assert(first.before);
  const range=queries.find(q=>q.sql.includes("FROM employee_tasks WHERE employee=? AND active=1")&&q.sql.includes("ORDER BY intent_at"));assert(range,"live indexed candidate range required");
  assert((await rawAll("EXPLAIN QUERY PLAN "+range.sql,...range.args)).some(x=>/SEARCH employee_tasks .*INDEX .*employee=.*active=/.test(x.detail)),JSON.stringify(range));
  assert(!queries.some(q=>q.sql.includes("ORDER BY id DESC LIMIT")&&String(q.args[0]).startsWith("matter-feed:")),"must not crawl each matter history");
  let cursor=first.before;const all=[...first.cards];for(let i=0;cursor&&i<30;i++){const p=await get(feed+"?limit=4&before="+encodeURIComponent(cursor));all.push(...p.cards);cursor=p.before;}
  assert(!cursor);assert.equal(all.length,35);assert.equal(new Set(all.map((x:any)=>x.slot)).size,35);
  assert.equal(all.filter((x:any)=>x.matter.id===ma).length,2);
  const ac=all.find((x:any)=>x.task===a),bc=all.find((x:any)=>x.task===b),lc=all.find((x:any)=>x.task===legacy.id),rc=all.find((x:any)=>x.task===raw);
  const exact=async(key:string,expected=200)=>(await get(feed+"?exact="+encodeURIComponent(key),expected)).card;
  const ah=await exact(ac.key);assert(ah.current&&ah.older);const ap=await exact(ah.older);assert.equal(ap.title,"甲初版");assert.deepEqual(ap.intentFields,[{label:"验收标准",value:"甲初版验收"},{label:"反例（不应这样做）",value:"甲初版反例"}]);assert.equal(ap.newer,ah.key);assert(!ap.current);
  assert.equal((await exact(bc.key)).title,"乙当前");
  assert(lc.legacy&&lc.title==="原档当前");assert(!(await exact(lc.key)).older,"legacy raw array is not accepted history");
  assert(!(await exact(rc.key)).older,"native raw unindexed predecessor is not accepted");
  headers=viewerHeaders;await get(feed+"?before="+encodeURIComponent(first.before),400);assert((await get(feed)).cards.length);headers=ownerHeaders;
  headers=outsiderHeaders;await get(feed,404);headers=ownerHeaders;
  const other=await post("/employees",{name:"另一个BOT",cwd:dir});await get("/employees/"+other.id+"/active-intents?exact="+encodeURIComponent(ac.key),404);
  // A private accepted predecessor never becomes shared just because a later
  // requirement is public. Current private intent is not a public slot.
  // Real page race: the initial 16 rows are read, then thirteen of those
  // candidates finish immediately before the final fresh lookup. Earlier
  // active rows still exist and must refill the page rather than a fake tail.
  const stopIds=ids.slice(-13),allFn=store.all.bind(store);
  let pageEntered!:()=>void,pageRelease!:()=>void,armedPage=true;
  const pageReady=new Promise<void>(r=>pageEntered=r),pageHold=new Promise<void>(r=>pageRelease=r);
  const pageSpy=t.mock.method(store,"all",async(sql:string,...args:unknown[])=>{
    if(armedPage&&sql.startsWith("SELECT id,seq FROM employee_tasks WHERE employee=? AND active=1 AND id IN (")){armedPage=false;pageEntered();await pageHold;}
    return allFn(sql,...args);
  });
  const racing=fetch(origin+"/api"+feed+"?limit=4",{headers});
  try{await Promise.race([pageReady,new Promise((_,reject)=>setTimeout(()=>reject(Error("fresh row validation not reached")),3000))]);
    for(const id of stopIds)await employee.updateTask(id,t=>{t.status="done";});
  }finally{pageRelease();pageSpy.mock.restore();}
  const race=await racing,raceData=await race.json() as any;
  assert.equal(race.status,200);assert.equal(raceData.cards.length,4,"finished candidates must refill the page");
  assert(raceData.hasMore&&raceData.before,"earlier active candidates must not be lost");assert(raceData.cards.every((x:any)=>!stopIds.includes(x.task)));
  const nextRace=await get(feed+"?limit=4&before="+encodeURIComponent(raceData.before));assert(nextRace.cards.length&&nextRace.cards.every((x:any)=>!raceData.cards.some((y:any)=>x.slot===y.slot)));
  for(const id of stopIds)await employee.updateTask(id,t=>{t.status="queued";});
  // An effective goal can move ahead of the consumed raw keyset row.
  // A page must restart on this changed head rather than omit it.
  const moved=ids.at(-1)!,updated=version(2,"移动后的真实新目标");
  let enteredMove!:()=>void,releaseMove!:()=>void,armedMove=true;
  const moveReady=new Promise<void>(r=>enteredMove=r),moveHold=new Promise<void>(r=>releaseMove=r);
  const moveSpy=t.mock.method(store,"all",async(sql:string,...args:unknown[])=>{
    const rows=await allFn(sql,...args);
    if(armedMove&&sql.includes("ORDER BY intent_at DESC")){armedMove=false;enteredMove();await moveHold;}
    return rows;
  });
  const moving=fetch(origin+"/api"+feed+"?limit=4",{headers});
  try{await Promise.race([moveReady,new Promise((_,reject)=>setTimeout(()=>reject(Error("raw candidate lookup not reached")),3000))]);
    await employee.updateTask(moved,t=>{t.revision=2;t.requirementHistory!.push(updated);});
  }finally{releaseMove();moveSpy.mock.restore();}
  const movedResponse=await moving,movedPage=await movedResponse.json() as any;
  assert.equal(movedResponse.status,200);assert.equal(movedPage.cards.length,4);assert.equal(movedPage.cards[0].task,moved);assert.equal(movedPage.cards[0].title,updated.goal);
  assert(movedPage.hasMore);
  const currentCalls:string[][]=[],originalTasks=store.matterTasksByIds.bind(store);
  const currentSpy=t.mock.method(store,"matterTasksByIds",async(ids:string[],kinds:readonly string[])=>{currentCalls.push([...kinds]);return originalTasks(ids,kinds);});
  try{await get(feed+"?limit=50");}finally{currentSpy.mock.restore();}
  assert(currentCalls.length&&currentCalls.every(k=>!k.includes("intent"))&&currentCalls.some(k=>k.includes("intent-current")),"listing should not load complete old requirement/version arrays");
  const privateV=version(3,"OWNER_PRIVATE_INTENT");
  await employee.updateTask(a,t=>{t.revision=3;t.requirementHistory!.push(privateV);t.deliveryVersions=[{id:"private-synthetic",number:1,at:privateV.at,chars:1,status:"draft",ownerOnly:owner.id}];});
  const privateCard=(await get(feed+"?limit=50")).cards.find((x:any)=>x.task===a);assert(privateCard);
  headers=viewerHeaders;assert(!(await get(feed+"?limit=50")).cards.some((x:any)=>x.task===a));await exact(privateCard.key,404);headers=ownerHeaders;
  const publicV=version(4,"甲公开新目标");await employee.updateTask(a,t=>{t.revision=4;t.requirementHistory!.push(publicV);t.deliveryVersions=[];});
  const publicCard=(await get(feed+"?limit=50")).cards.find((x:any)=>x.task===a);
  headers=viewerHeaders;const sh=await exact(publicCard.key),shOld=await exact(sh.older);assert.equal(shOld.title,"甲当前");await exact(privateCard.key,404);headers=ownerHeaders;
  // Invalid current effective intent must not revive older accepted versions.
  await employee.updateTask(a,t=>{t.supplementPending="new-input" as any;});await exact(ac.key,404);assert(!(await get(feed+"?limit=50")).cards.some((x:any)=>x.task===a));
  await employee.updateTask(a,t=>{t.supplementPending=undefined;});
  // Stop while a real accepted source lookup is in flight. The API must
  // recheck the actual live task after the read, not return the stale detail.
  for(const holdLookup of [":source",""]){
    await employee.updateTask(a,t=>{t.status="running";});
    let entered!:()=>void,released!:()=>void;const ready=new Promise<void>(r=>entered=r),hold=new Promise<void>(r=>released=r),original=store.objectsByIds.bind(store);let armed=true;
    const holdSpy=t.mock.method(store,"objectsByIds",async(kind:string,keys:readonly string[])=>{const result=await original(kind,keys);if(armed&&kind==="matter-feed:"+ma+":intents"+holdLookup){armed=false;entered();await hold;}return result;});
    const inFlight=fetch(origin+"/api"+feed+"?exact="+encodeURIComponent(ap.key),{headers});
    try{await Promise.race([ready,new Promise((_,reject)=>setTimeout(()=>reject(Error("actual accepted version lookup not reached")),3000))]);await employee.updateTask(a,t=>{t.status="done";});}
    finally{released();holdSpy.mock.restore();}
    assert.equal((await inFlight).status,404,"lookup "+holdLookup+" late old detail revived a finished task");
  }
  await exact(ap.key,404);const ending=(await get(feed+"?limit=50")).cards;assert(!ending.some((x:any)=>x.task===a));assert(ending.some((x:any)=>x.task===b&&x.matter.id===ma));
  await post(base+"/sharing",{userId:viewer.id,access:"revoked"});headers=viewerHeaders;await get(feed,404);headers=ownerHeaders;
});
