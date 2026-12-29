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
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";

test("first private owner chat changes only the profile; exact writer fence and legacy paths stay intact", {timeout:90000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-chat-bootstrap-")), server=createServer(toNodeListener(createApp().use(authMiddleware).use("/api",apiHandler)));
 await new Promise<void>(yes=>server.listen(0,"127.0.0.1",yes));
 const origin="http://127.0.0.1:"+(server.address() as AddressInfo).port;
 const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"state.db"),VEGA_TOKEN:"local-bootstrap-fixture-token",VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
 const orig=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 let shutdown:(()=>Promise<void>)|undefined;
 t.after(async()=>{await shutdown?.();server.closeAllConnections();await new Promise<void>(yes=>server.close(()=>yes()));for(const[k,v]of orig)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true});});
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
 t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const inst=await initialize("",""),{engine,store}=inst;engine.employee.closed=true;shutdown=createShutdownLifecycle(inst,{disabled:true}).closeAll;
 const password="local-bootstrap-only",owner=await inst.auth.add({username:"owner",role:"admin",password}),member=await inst.auth.add({username:"member",role:"operator",password}),reader=await inst.auth.add({username:"reader",role:"operator",password});
 async function login(username:string){const res=await fetch(origin+"/api/auth/login",{method:"POST",headers:{Origin:origin,"Content-Type":"application/json"},body:JSON.stringify({username,password})});assert.equal(res.status,200);const body=await res.json() as any;return {Origin:origin,"Content-Type":"application/json",Cookie:res.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":body.csrfToken};}
 const oc=await login("owner"),mc=await login("member"),rc=await login("reader");
 async function req(path:string,cookie=oc,body?:unknown,status=200){const res=await fetch(origin+"/api"+path,{method:body?"POST":"GET",headers:cookie,...(body?{body:JSON.stringify(body)}:{})});assert.equal(res.status,status,await res.clone().text());return await res.json() as any;}
 const reads=new Map<string,{tasks:number;runs:number;guard:number}>();
 const counts=(id:string)=>{const c=reads.get(id)||{tasks:0,runs:0,guard:0};reads.set(id,c);return c;};
 const tasks=store.employeeTasks.bind(store),runs=store.employeeRuns.bind(store),guard=store.employeeNeedsChatBootstrapMaintenance.bind(store);
 t.mock.method(store,"employeeTasks",async(id:string)=>{counts(id).tasks++;return tasks(id);});
 t.mock.method(store,"employeeRuns",async(id:string)=>{counts(id).runs++;return runs(id);});
 t.mock.method(store,"employeeNeedsChatBootstrapMaintenance",async(id:string)=>{assert(store.db.inTransaction,"bootstrap precondition is transaction-bound");counts(id).guard++;return guard(id);});
 async function seeded(name:string,extra:Record<string,unknown>={}){
   const p=await engine.employee.create({name,cwd:dir},owner.id),employee=await engine.employee.for(p.id);
   const id="old-"+p.id;const at=Date.now()-10000;
   await store.putEmployeeTask(p.id,id,false,at,JSON.stringify({id,owner:{token:owner.id,name:"Owner"},creatorId:owner.id,employeeId:p.id,text:"historical data",title:"history",status:"done",profile:"lightweight",createdAt:at,finishedAt:at+1,cwd:dir,...extra}));
   await store.insertEmployeeRun(p.id,id,JSON.stringify({taskId:id,at,endedAt:at+1,result:"synthetic prior run"}));
   const before={task:await tasks(p.id),run:await runs(p.id)};
   reads.delete(p.id);
   return {p,employee,id,before,base:"/employees/"+p.id};
 }
 const tail=(base:string,cookie=oc)=>req(base+"/chat?tail=1",cookie);
 // Owner's exact first private conversation has no unrelated historical-row
 // reads, edits, or deletions. Existing dialog stays a read-only fast path.
 const a=await seeded("private");
 const first=await tail(a.base);
 assert(first.session?.id);
 assert.deepEqual(counts(a.p.id),{tasks:0,runs:0,guard:1});
 assert.deepEqual(await tasks(a.p.id),a.before.task);assert.deepEqual(await runs(a.p.id),a.before.run);
 const session=await store.session(first.session.id);
 assert.equal(session.ownerId,owner.id);assert.equal(session.employeeId,a.p.id);assert.equal(session.botUserId,undefined);
 assert.equal((await a.employee.profile()).chatSession,session.id);
 assert.equal((await tail(a.base)).session.id,session.id);assert.deepEqual(counts(a.p.id),{tasks:0,runs:0,guard:1});
 // Simultaneous owner first GETs must share one committed private dialog.
 const b=await seeded("race");
 const [one,two]=await Promise.all([tail(b.base),tail(b.base)]);
 assert.equal(one.session.id,two.session.id);
 assert.equal((await store.all("SELECT id FROM sessions WHERE employee=?",b.p.id)).length,1);
 assert.deepEqual(await tasks(b.p.id),b.before.task);assert.deepEqual(await runs(b.p.id),b.before.run);
 // A real old pending-review record still takes original path; old maintenance
 // clears the retired capability (must not be silently skipped).
 const legacy=await seeded("legacy",{status:"review_paused",deliveryReviewStatus:"pending_review",pendingDeliveryReview:{id:"retired",ownerId:owner.id,sessionId:"missing",versionId:"old"}});
 await tail(legacy.base);
 assert(counts(legacy.p.id).tasks>0&&counts(legacy.p.id).runs>0);
 const retired=await legacy.employee.findTask(legacy.id);
 assert(!retired?.pendingDeliveryReview);
 assert.equal(retired?.status,"waiting");assert.equal(retired?.deliveryReviewStatus,"review_unavailable");
 assert.deepEqual(await runs(legacy.p.id),legacy.before.run);
 // Even disabled RSI may have persisted plans whose maintenance must not be bypassed.
 const rsi=await seeded("old-rsi",{rsi:{kind:"plan",lastScan:0}});
 await tail(rsi.base);
 assert(counts(rsi.p.id).tasks>0&&counts(rsi.p.id).runs>0);
 assert.deepEqual(await tasks(rsi.p.id),rsi.before.task);assert.deepEqual(await runs(rsi.p.id),rsi.before.run);
 // Outsiders cannot create or discover the owner's first conversation.
 const shared=await seeded("shared");
 await req(shared.base+"/chat?tail=1",mc,undefined,404);
 assert(!(await shared.employee.profile()).chatSession);
 await req(shared.base+"/sharing",oc,{userId:member.id,access:"use"});
 assert(counts(shared.p.id).tasks>0&&counts(shared.p.id).runs>0,"current sharing takes original full path");
 const own=await tail(shared.base),other=await tail(shared.base,mc);
 assert.notEqual(other.session.id,own.session.id);
 assert.equal((await store.session(other.session.id)).botUserId,member.id);
 assert.equal((await shared.employee.profile()).chatSession,own.session.id);
 await req(shared.base+"/sharing",oc,{userId:reader.id,access:"read"});
 await req(shared.base+"/chat?tail=1",rc,undefined,403);
 await req(shared.base+"/sharing",oc,{userId:member.id,access:"revoked"});
 await req(shared.base+"/chat?tail=1",mc,undefined,404);
 assert.equal((await tail(shared.base)).session.id,own.session.id);
 assert.deepEqual(await runs(shared.p.id),shared.before.run);
 // Binding and session insertion are one transaction; a failed profile save
 // leaves no orphan, the subsequent call creates the first valid chat.
 const rollback=await seeded("rollback");
 const save=store.save.bind(store);let inject=true;
 t.mock.method(store,"save",async(...args:Parameters<typeof save>)=>{
   if(inject&&args[0]==="employee"&&args[1]===rollback.p.id&&(args[2] as any)?.chatSession){inject=false;throw Error("controlled profile write failure");}
   return save(...args);
 });
 await assert.rejects(rollback.employee.chat(owner.id),/controlled profile write failure/);
 assert.equal((await store.all("SELECT id FROM sessions WHERE employee=?",rollback.p.id)).length,0);
 assert(!(await rollback.employee.profile()).chatSession);
 assert((await tail(rollback.base)).session.id);
 assert.equal((await store.all("SELECT id FROM sessions WHERE employee=?",rollback.p.id)).length,1);
 assert.deepEqual(await tasks(rollback.p.id),rollback.before.task);assert.deepEqual(await runs(rollback.p.id),rollback.before.run);
});
