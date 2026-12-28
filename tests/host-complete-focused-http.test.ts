import {test} from "node:test";
import assert from "node:assert/strict";
import {AsyncLocalStorage} from "node:async_hooks";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createApp,toNodeListener} from "h3";
import {Catalog} from "../server/core/catalog";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import {HostDeliveryGate} from "../server/core/host-delivery-gate";
import {Store} from "../server/core/store";
import {loadRows,saveRows,hostCompletionHistoryHint} from "../server/core/employee-rows";
import type {Task} from "../server/core/employee";
const call=(id:string,name:string,args:Record<string,unknown>)=>({role:"assistant" as const,text:"",calls:[{id,name,arguments:args}]});
const wait=async(f:()=>boolean)=>{const end=Date.now()+5000;while(!f()&&Date.now()<end)await new Promise<void>(r=>setImmediate(r));assert(f());};
const oldCount=process.env.VEGA_FOCUS_HISTORY_ROWS==="0"?0:80;
test("ordinary actual H3 completion selects the appropriate writer path: history="+oldCount, {timeout:60000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-focused-complete-")),source=join(dir,"source.txt"),marker="Verified specific source from a new task.";
 await writeFile(source,marker);const actor=new AsyncLocalStorage<string>(),localTx=new AsyncLocalStorage<boolean>();
 const listener=toNodeListener(createApp().use(authMiddleware).use("/api",apiHandler));
 const server=createServer((req,res)=>actor.run("main",()=>listener(req,res)));
 await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
 const origin="http://127.0.0.1:"+(server.address() as AddressInfo).port,setupToken="fixture-focused-complete",password="synthetic-focused-password";
 const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"state.db"),VEGA_TOKEN:setupToken,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
 const previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 let shutdown:(()=>Promise<void>)|undefined;
 t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await shutdown?.();for(const[k,v]of previous)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true});});
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
 t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const instance=await initialize("",""),{store,engine}=instance;engine.employee.closed=true;shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
 const h0={Origin:origin,"Content-Type":"application/json"};
 const req=async(path:string,method:string,headers:Record<string,string>,body?:object,status=200)=>{
  const r=await fetch(origin+"/api"+path,{method,headers,...(body&&{body:JSON.stringify(body)})}),data=await r.json() as any;
  assert.equal(r.status,status,path+" "+JSON.stringify(data).slice(0,200));return {data,headers:r.headers};
 };
 const authHeaders=(v:Awaited<ReturnType<typeof req>>)=>({...h0,Cookie:v.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":v.data.csrfToken});
 const setup=await req("/auth/setup","POST",h0,{setupToken,username:"focused-owner",password}),owner=setup.data.user,ownerHeaders=authHeaders(setup);
 const member=await instance.auth.add({username:"focused-other",role:"operator",password});
 const otherHeaders=authHeaders(await req("/auth/login","POST",h0,{username:"focused-other",password}));
 const model="p/main";await store.put("config",{model,scenes:{lightweight:[model],computer:[model]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{main:{limit:{context:128000,output:8192},modalities:{input:["text","image"]}}}}}});
 const bot=(await req("/employees","POST",ownerHeaders,{name:"Long-lived focus fixture",cwd:dir})).data,base="/employees/"+bot.id,employee=await engine.employee.for(bot.id);
 await req(base+"/sharing","POST",ownerHeaders,{userId:member.id,access:"use"});
 const oldRecords=new Map<string,string>();const oldRuns=new Map<number,string>();
 await store.transaction(async()=>{for(let i=0;i<oldCount;i++){
   const id="old-focus-"+i,created=Date.now()-86400000+i,oldBody="Historical unrelated synthetic content. ".repeat(80);
   const task={id,owner:{token:owner.id,name:"Owner"},creatorId:owner.id,text:"Old "+i,status:"done",profile:"lightweight",createdAt:created,finishedAt:created+1,summary:oldBody,completion:oldBody,cwd:dir};
   const json=JSON.stringify(task);await store.putEmployeeTask(bot.id,id,false,created,json);oldRecords.set(id,json);
   const run=JSON.stringify({taskId:id,at:created,endedAt:created+1,result:oldBody});
   const runId=await store.insertEmployeeRun(bot.id,id,run);oldRuns.set(runId,run);
 }});
 const instruction="Read the one new private source.",expected="Source verified.";
 let dm=0,work=0,ping=0;
 engine.providers.chat=async(_m,_sys,rows,defs)=>{
   if(defs.some(d=>d.name==="task_complete")){
     if(++work===1)return call("read","read",{path:source});
     assert.equal(work,2);return call("done","task_complete",{summary:expected,evidence:"Read original source.",deliverableRefs:[]});
   }
   if(JSON.stringify(rows).includes("PING-FOCUS")){ping++;return {role:"assistant",text:"PONG-FOCUS"};}
   if(++dm===1)return call("dispatch","employee_task_create",{instructions:instruction,workKind:"general"});
   assert.equal(dm,2);return {role:"assistant",text:"Accepted."};
 };
 const dialog=(await req(base+"/messages","POST",ownerHeaders,{text:instruction,clientMessageId:"focus-task-fixture-001"})).data;
 await wait(()=>dm===2&&!engine.active.has(dialog.id));
 const task=(await employee.state({runs:false})).tasks.find(x=>x.text===instruction);assert(task);
 assert.equal(task.creatorId,owner.id);
 await employee.update(s=>{employee.task(s,task.id).status="running";});
 const current=employee.task(await employee.state(),task.id);employee.busy.set(task.id,{computer:false,session:""});
 const originalCheck=HostDeliveryGate.prototype.check,tx=store.transaction.bind(store),all=store.db.all.bind(store.db);
 let pending=false,writerCount=0,focusedReads=0,fullTasks=0,fullRuns=0,maxTaskRows=0,writeMs=0,pingRequest:Promise<unknown>|undefined;
 t.mock.method(HostDeliveryGate.prototype,"check",async function(this:InstanceType<typeof HostDeliveryGate>,...args:Parameters<typeof originalCheck>){
   if(!pingRequest)pingRequest=req(base+"/messages","POST",ownerHeaders,{text:"PING-FOCUS",clientMessageId:"focus-ping-fixture-001"});
   const result=await originalCheck.apply(this,args);assert("hostChecked" in result);pending=true;return result;
 });
 t.mock.method(store,"transaction",async(fn:any)=>{
   if(pending&&actor.getStore()==="worker"&&!store.db.inTransaction){
     pending=false;writerCount++;
     return tx(async()=>{const at=performance.now();try{return await localTx.run(true,fn);}finally{writeMs=performance.now()-at;}});
   }
   return tx(fn);
 });
 t.mock.method(store.db,"all",async(sql:string,params:unknown[]=[])=>{
  const rows=await all(sql,params);
  if(localTx.getStore()){
    if(sql.includes("other_legacy")){focusedReads++;assert.equal(rows.length,1);assert.equal(rows[0].id,task.id);}
    if(sql==="SELECT id,data FROM employee_tasks WHERE employee=? ORDER BY created,seq"){fullTasks++;maxTaskRows=Math.max(maxTaskRows,rows.length);}
    if(sql==="SELECT id,data FROM employee_runs WHERE employee=? ORDER BY id")fullRuns++;
  }
  return rows;
 });
 await actor.run("worker",()=>employee.run(current));await pingRequest;
 await wait(()=>ping===1&&!engine.active.has(dialog.id));assert.equal(ping,1);
 const done=await employee.findTask(task.id);assert(done?.status==="done"&&done.deliveryVersions?.length===1,done?.waiting||done?.result);
 const path=base+"/tasks/"+done.id+"/delivery-versions/"+done.deliveryVersions[0]!.id,detail=(await req(path,"GET",ownerHeaders)).data,ref=detail.hostAcceptance.facts.find((f:any)=>f.proofRef)?.proofRef;assert(ref);
 const page=(await req(path+"/proof?ref="+ref,"GET",ownerHeaders)).data;assert(page.result.includes(marker));
 await req(path+"/proof?ref="+ref,"GET",otherHeaders,undefined,404);
 await req(path+"/proof?ref=pr-"+"0".repeat(64),"GET",ownerHeaders,undefined,404);
 assert((await store.messages(dialog.id)).some(m=>m.role==="assistant"&&m.text==="PONG-FOCUS"));
 for(const row of await store.employeeTasks(bot.id))if(oldRecords.has(row.id))assert.equal(row.data,oldRecords.get(row.id));
 assert.equal((await store.employeeTasks(bot.id)).filter(r=>oldRecords.has(r.id)).length,oldRecords.size);
 for(const row of await store.employeeRuns(bot.id))if(oldRuns.has(row.id))assert.equal(row.data,oldRuns.get(row.id));
 assert.equal((await store.employeeRuns(bot.id)).filter(r=>oldRuns.has(r.id)).length,oldRuns.size);
 console.log("actual writer rows="+maxTaskRows+" focusedReads="+focusedReads+" fullTasks="+fullTasks+" fullRuns="+fullRuns+" writerMs="+writeMs.toFixed(2));
 assert.equal(writerCount,1);assert.equal(focusedReads,oldCount?1:0);assert.equal(dm,2);assert.equal(work,2);
 assert.equal(fullTasks,oldCount?0:1,"only long ordinary staged completion avoids full task history");
 assert.equal(fullRuns,oldCount?0:1,"short histories keep original writer path");
});

test("focused ordinary load tracks only its live target, but every special or legacy case falls back",async()=>{
 const store=await Store.open(":memory:");
 const owner="o",employee="e",t0:Task={id:"t",owner:{token:owner,name:"Owner"},creatorId:owner,text:"new",status:"running",profile:"lightweight",workKind:"general",execution:{ownerId:owner,localAgent:false,localBrowser:false},matterId:"valid-fixture-matter",workSession:"session",createdAt:1,cwd:process.cwd()};
 try{
  const save=async(task:Task)=>store.putEmployeeTask(employee,task.id,task.status==="running",task.createdAt,JSON.stringify(task));
  const old:Task={...t0,id:"old",text:"old",status:"done",createdAt:0};
  await save(t0);await save(old);
  await store.insertEmployeeRun(employee,t0.id,JSON.stringify({taskId:t0.id,at:1}));
  await store.insertEmployeeRun(employee,old.id,JSON.stringify({taskId:old.id,at:0}));
  const load=()=>loadRows(store,employee,{ownerId:owner} as any,{hostCompleteTaskId:t0.id});
  await store.transaction(async()=>{
    const focused=await load();assert.deepEqual(focused.tasks.map((x:Task)=>x.id),[t0.id]);assert.equal(focused.runs.length,1);
    focused.tasks[0].summary="exact new result";
    await saveRows(store,employee,focused,()=>true);
  });
  assert.equal((await store.employeeTask(old.id))?.task.text,old.text);
  assert.equal((await store.employeeTask(t0.id))?.task.summary,"exact new result");
  const cases:Partial<Task>[]=[{rsi:{kind:"work",planId:"plan"} as any},{schedule:{repeat:true} as any},{scheduleTemplateId:"template"},{group:{groupId:"group"} as any},{chainId:"chain"},{chainTitle:"chain title"},{edgeKind:"retry"},{parentId:"parent"},{retryOf:"retry"},{businessParentId:"business"},{deliveryVersions:[{id:"version"} as any]},{revision:1},{stepOutputs:[{text:"artifact"}]},{partialOfferVersion:"partial"},{pendingDeliveryReview:{legacy:true} as any},{creatorId:"shared-member"},{execution:{ownerId:"another"}},{execution:{ownerId:owner,localAgent:true}},{novaVerify:{groupId:"group"} as any},{outlineReviewRequired:true},{supplementPending:true},{pendingActionApproval:{id:"approval"} as any},{workKind:"coding"}];
  for(const patch of cases){await save({...t0,...patch});const full=await store.transaction(()=>load());assert.equal(full.tasks.length,2,JSON.stringify(patch));assert.equal(full.runs.length,2);}
  await save(t0);assert.equal((await load()).tasks.length,2,"outside the writer no focused read");await save({...old,pendingDeliveryReview:{legacy:true} as any});
  const legacy=await store.transaction(()=>load());assert.equal(legacy.tasks.length,2,"other legacy retirement must not be missed");
 }finally{await store.close();}
});

test("bounded history hint is never awaited, failure/late result means original path",async()=>{
 const ordinary:Task={id:"t",owner:{token:"opaque",name:"Owner"},creatorId:"o",text:"new",status:"running",profile:"lightweight",workKind:"general",execution:{ownerId:"o"},matterId:"m",workSession:"s",createdAt:1,cwd:process.cwd()};
 const fake=Object.create(Store.prototype) as Store;
 let calls=0,resolve!: (v:unknown)=>void,reject!:(e:Error)=>void;
 Object.defineProperty(fake,"one",{value:async(sql:string,...params:unknown[])=>{
   calls++;assert.deepEqual(params,["e","e"]);assert(sql.includes("LIMIT 1 OFFSET 31")&&sql.includes("LIMIT 1 OFFSET 63"));
   return new Promise((r,j)=>{resolve=r;reject=j;});
 }});
 const hint=hostCompletionHistoryHint(fake,"e",ordinary,"o");
 assert.equal(hint(),false,"unready hint must take the original path");
 await new Promise<void>(r=>setImmediate(r));assert.equal(calls,1);assert.equal(hint(),false);
 resolve({substantial:1});await new Promise<void>(r=>setImmediate(r));assert.equal(hint(),true);
 const failing=hostCompletionHistoryHint(fake,"e",ordinary,"o");await new Promise<void>(r=>setImmediate(r));reject(Error("read failed"));
 await new Promise<void>(r=>setImmediate(r));assert.equal(failing(),false);
 const special=hostCompletionHistoryHint(fake,"e",{...ordinary,group:{groupId:"g"} as any},"o");
 await new Promise<void>(r=>setImmediate(r));assert.equal(special(),false);assert.equal(calls,2);
 const actual=await Store.open(":memory:");
 try{
   const sql="SELECT CASE WHEN EXISTS(SELECT 1 FROM employee_tasks WHERE employee=? LIMIT 1 OFFSET 31) THEN 1 WHEN EXISTS(SELECT 1 FROM employee_runs WHERE employee=? LIMIT 1 OFFSET 63) THEN 1 ELSE 0 END AS substantial";
   const plan=await actual.all("EXPLAIN QUERY PLAN "+sql,"e","e");
   const lines=plan.map(x=>String(x.detail));
   assert(lines.some(x=>x.includes("SEARCH employee_tasks USING COVERING INDEX"))&&lines.some(x=>x.includes("SEARCH employee_runs USING COVERING INDEX")),lines.join("\n"));
 }finally{await actual.close();}
});
