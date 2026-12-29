import assert from "node:assert/strict";
import {test} from "node:test";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {mkdtemp,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createApp,toNodeListener} from "h3";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import {Catalog} from "../server/core/catalog";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";
import {registeredMatter} from "../server/core/matters";
import {loadRows,saveRows} from "../server/core/employee-rows";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import type {Employee} from "../server/core/employee";

test("actual owner single-turn ordinary intake keeps matter, dedupe, authority, legacy maintenance and original run rows", {timeout:90000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-ordinary-intake-")), server=createServer(toNodeListener(createApp().use(authMiddleware).use("/api",apiHandler)));
 await new Promise<void>(yes=>server.listen(0,"127.0.0.1",yes));
 const origin="http://127.0.0.1:"+(server.address() as AddressInfo).port;
 const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"state.db"),VEGA_TOKEN:"ordinary-intake-local-token",VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
 const orig=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 let shutdown:(()=>Promise<void>)|undefined;
 t.after(async()=>{await shutdown?.();server.closeAllConnections();await new Promise<void>(yes=>server.close(()=>yes()));for(const[k,v]of orig)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true});});
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
 t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const inst=await initialize("",""),{engine,store}=inst;engine.employee.closed=true;shutdown=createShutdownLifecycle(inst,{disabled:true}).closeAll;
 const password="local-intake-only",owner=await inst.auth.add({username:"owner",role:"admin",password}),member=await inst.auth.add({username:"member",role:"operator",password});
 await store.put("config",{model:"p/m",scenes:{lightweight:["p/m"]},provider:{p:{api:"openai-completions",baseURL:"http://127.0.0.1:1",models:{m:{limit:{context:128000,output:8192}}}}}});
 async function login(username:string){const res=await fetch(origin+"/api/auth/login",{method:"POST",headers:{Origin:origin,"Content-Type":"application/json"},body:JSON.stringify({username,password})});assert.equal(res.status,200);const body=await res.json() as any;return {Origin:origin,"Content-Type":"application/json",Cookie:res.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":body.csrfToken};}
 const oc=await login("owner"),mc=await login("member");
 async function req(path:string,cookie=oc,body?:unknown,status=200){const res=await fetch(origin+"/api"+path,{method:body?"POST":"GET",headers:cookie,...(body?{body:JSON.stringify(body)}:{})});assert.equal(res.status,status,await res.clone().text());return await res.json() as any;}
 const reads=new Map<string,number>();
 const tasks=store.employeeTasks.bind(store),runs=store.employeeRuns.bind(store);
 t.mock.method(store,"employeeRuns",async(id:string)=>{reads.set(id,(reads.get(id)||0)+1);return runs(id);});
 const tail=(base:string,cookie=oc)=>req(base+"/chat?tail=1",cookie);
 async function seeded(name:string,extra:Record<string,unknown>={},count=2){
   const p=await engine.employee.create({name,cwd:dir},owner.id),employee=await engine.employee.for(p.id);
   const base="/employees/"+p.id,sid=(await tail(base)).session.id;
   const ids:string[]=[];
   for(let i=0;i<count;i++){
     const id="old-"+p.id+"-"+i,at=Date.now()-10000+i;ids.push(id);
     await store.putEmployeeTask(p.id,id,extra.status==="queued",at,JSON.stringify({id,owner:{token:owner.id,name:"Owner"},creatorId:owner.id,employeeId:p.id,text:"historical unrelated "+i,title:"history "+i,status:"done",profile:"lightweight",createdAt:at,finishedAt:at+1,cwd:dir,...extra}));
     await store.insertEmployeeRun(p.id,id,JSON.stringify({taskId:id,at,endedAt:at+1,result:"synthetic prior run"}));
   }
   const before={task:await tasks(p.id),run:await runs(p.id)};
   reads.set(p.id,0);
   let args:Parameters<Employee["execute"]>|undefined;
   const execute=employee.execute.bind(employee);
   t.mock.method(employee,"execute",async(...a:Parameters<Employee["execute"]>)=>{if(a[1].action==="add")args=a;return execute(...a);});
   return {p,employee,ids,before,base,sid,args:()=>args!};
 }
 const scripts=new Map<string,{text:string;ack:string;calls:number;extra?:Record<string,unknown>;failed:boolean}>();
 engine.providers.chat=async(_model,_system,rows,_tools,_signal,_emit,sid)=>{
   const cfg=sid&&scripts.get(sid);assert(cfg,"only fixture private DM model calls");
   if(++cfg.calls===1)return {role:"assistant",calls:[{id:"local-create-"+cfg.text,name:"employee_task_create",arguments:{instructions:cfg.text,workKind:"general",replyOnSuccess:cfg.ack,...cfg.extra}}]};
   assert(cfg.failed && rows.some(r=>r.role==="tool"&&(r.error||r.text?.includes("capacity"))),"expected actual capacity refusal");
   return {role:"assistant",text:cfg.ack};
 };
 async function send(b:Awaited<ReturnType<typeof seeded>>,sid=b.sid,cookie=oc,expectFailure=false,extra?:Record<string,unknown>){
   const text="检查新的独立合成项目 "+b.p.name,ack=expectFailure?"没有派出更多任务。":"已安排 "+b.p.name;
   scripts.set(sid,{text,ack,calls:0,extra,failed:expectFailure});
   const payload={text,clientMessageId:"local-send-"+b.p.id+"-"+sid};
   const beforeN=(await tasks(b.p.id)).length;
   reads.set(b.p.id,0);
   const posted=await req(b.base+"/messages",cookie,payload);
   assert.equal(posted.id,sid);
   const limit=Date.now()+15000;let answer:any;
   while(Date.now()<limit){
     answer=(await store.messages(sid)).findLast(m=>m.role==="assistant"&&m.text===ack);
     if(answer&&!engine.active.has(sid))break;
     await new Promise(r=>setTimeout(r,10));
   }
   assert(answer&&!engine.active.has(sid),"actual model reply not persisted");
   assert.equal(scripts.get(sid)!.calls,expectFailure?2:1);
   const after=await tasks(b.p.id);
   assert.equal(after.length,beforeN+(expectFailure?0:1));
   assert.deepEqual(await runs(b.p.id),b.before.run);
   const page=await req(b.base+"/chat?limit=10",cookie);
   if(expectFailure){assert(!answer.topicTaskId);return {id:"",text,payload};}
   const id=answer.topicTaskId;assert(id&&page.taskStatus[id]==="queued");
   assert(page.messages.some((m:any)=>m.seq===answer.seq&&m.topicTaskId===id));
   return {id,text,payload};
 }
 // Ordinary real owner DM with persisted historical tasks/runs uses no
 // run-history read. All old tasks remain byte-identical, real source/matter
 // membership and current owner are bound, and same original request dedupes.
 const a=await seeded("ordinary");
 const first=await send(a);
 assert.equal(reads.get(a.p.id),0);
 const actual=await a.employee.findTask(first.id);
 assert(actual);assert.equal(actual.creatorId,owner.id);assert.equal(actual.chatSource?.session,a.sid);
 assert.equal(actual.execution?.ownerId,owner.id);assert.equal(actual.nextCheckAt,0);
 const matter=await registeredMatter(store,a.p.id,owner.id,actual);
 assert(matter&&matter.scope.kind==="dm");assert.equal(matter.scope.actorId,owner.id);assert.equal(matter.scope.dialogId,a.sid);
 assert.deepEqual((await tasks(a.p.id)).filter(x=>a.ids.includes(x.id)),a.before.task);
 const replay=await a.employee.execute(...a.args());
 assert.equal(replay.value.id,first.id);assert.equal(replay.value.exists,true);
 assert.equal(reads.get(a.p.id),0);assert.deepEqual(await runs(a.p.id),a.before.run);
 assert.equal((await tasks(a.p.id)).length,a.before.task.length+1);
 // Same owner and authentic old row are insufficient for the narrow mode
 // after a newer human turn arrives. Original exact dedupe remains intact.
 await store.append(a.sid,{role:"user",actorId:owner.id,text:"更新一条独立消息"});
 reads.set(a.p.id,0);
 const oldReplay=await a.employee.execute(...a.args());
 assert.equal(oldReplay.value.id,first.id);assert.equal(oldReplay.value.exists,true);
 assert((reads.get(a.p.id)||0)>0);
 assert.equal((await tasks(a.p.id)).length,a.before.task.length+1);
 assert.deepEqual(await runs(a.p.id),a.before.run);
 // A historic explicit conversation boundary also cannot enter the narrow
 // mode, even with an exact host-shaped source. Keep original service behavior.
 const boundary=await seeded("legacy-boundary");
 const boundaryRow=await store.append(boundary.sid,{role:"user",actorId:owner.id,text:"新分隔会话",newSession:true});
 const sourceArgs={session:boundary.sid,seq:boundaryRow.seq!};
 await boundary.employee.execute("",{action:"add",kind:"todo",text:"分隔会话的旧路径任务"},undefined,undefined,[],undefined,
   {origin:"model_chat",auditSource:"model_chat",actorId:owner.id,sessionId:boundary.sid,dmSource:sourceArgs,matterContext:sourceArgs,querySource:sourceArgs});
 assert((reads.get(boundary.p.id)||0)>0);
 assert.deepEqual(await runs(boundary.p.id),boundary.before.run);
 // A host-authorized original parent path uses the full history fallback.
 const parentArgs=a.args();await a.employee.execute(parentArgs[0],{...parentArgs[1],text:"新阶段",parentTaskId:a.ids[0]},...parentArgs.slice(2) as [any,any,any,any,any]);
 assert((reads.get(a.p.id)||0)>0);assert.deepEqual(await runs(a.p.id),a.before.run);
 // UI/legacy calls lacking the exact host-bound private source remain full.
 reads.set(a.p.id,0);await a.employee.execute("",{action:"add",kind:"todo",text:"普通界面新增"});
 assert((reads.get(a.p.id)||0)>0);assert.deepEqual(await runs(a.p.id),a.before.run);
 // No existing active task may be omitted to evade capacity.
 const capacity=await seeded("capacity",{status:"queued"},100);
 await send(capacity,capacity.sid,oc,true);
 assert.equal(reads.get(capacity.p.id),0);assert.deepEqual(await tasks(capacity.p.id),capacity.before.task);
 // A persisted legacy review requires exact existing retirement behavior.
 const legacy=await seeded("legacy",{status:"review_paused",deliveryReviewStatus:"pending_review",pendingDeliveryReview:{id:"retired",ownerId:owner.id,sessionId:"missing",versionId:"old"}},1);
 await send(legacy);assert((reads.get(legacy.p.id)||0)>0);
 const retired=await legacy.employee.findTask(legacy.ids[0]);
 assert(!retired?.pendingDeliveryReview);assert.equal(retired?.status,"waiting");assert.equal(retired?.deliveryReviewStatus,"review_unavailable");
 // Historical RSI and current draft guards preserve original load.
 const rsi=await seeded("rsi",{rsi:{kind:"plan",lastScan:0}});
 await send(rsi);assert((reads.get(rsi.p.id)||0)>0);
 const draft=await seeded("draft",{closeoutDraft:{session:"old",revision:1,seq:2}});
 await send(draft);assert((reads.get(draft.p.id)||0)>0);
 // The same BOT/current owner with an actual share, and a distinct shared
 // operator, must never enter owner-only omission. Revocation remains 404.
 const shared=await seeded("shared");
 await req(shared.base+"/sharing",oc,{userId:member.id,access:"use"});
 const memberSid=(await tail(shared.base,mc)).session.id;
 assert.notEqual(memberSid,shared.sid);
 const guest=await send(shared,memberSid,mc);
 assert((reads.get(shared.p.id)||0)>0);
 assert.equal((await shared.employee.findTask(guest.id))?.creatorId,member.id);
 await send(shared,shared.sid,oc);
 assert((reads.get(shared.p.id)||0)>0);
 await req(shared.base+"/sharing",oc,{userId:member.id,access:"revoked"});
 await req(shared.base+"/chat?tail=1",mc,undefined,404);
 // Fail-closed invariant: an omitted run working set cannot silently accept
 // an inserted execution history record. Reject it before task writes.
 const invariant=await seeded("invariant");
 for(const replacement of [[],[{taskId:invariant.ids[0],result:"should not be saved"}]]) {
   await assert.rejects(store.transaction(async()=>{
     const p=await loadRows(store,invariant.p.id,await invariant.employee.profile(),{exactOrdinaryOwnerDmAdd:true});
     assert.equal(p.runs.length,0);assert(Object.isFrozen(p.runs));
     assert.throws(()=>p.runs.push({taskId:invariant.ids[0]}),TypeError);
     // Even replacing with another empty array is a write attempt, not
     // equivalent to the original immutable omitted-history sentinel.
     p.runs=replacement;
     p.tasks[0].text="should not reach task writes";
     await saveRows(store,invariant.p.id,p,()=>false);
   }),/must not mutate execution run history/);
   assert.deepEqual(await tasks(invariant.p.id),invariant.before.task);assert.deepEqual(await runs(invariant.p.id),invariant.before.run);
 }
});
