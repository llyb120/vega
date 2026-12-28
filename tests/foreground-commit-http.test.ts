import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {AsyncLocalStorage} from "node:async_hooks";
import type {AddressInfo} from "node:net";
import {mkdtemp,rm,mkdir,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";import {join} from "node:path";
import {createApp,toNodeListener} from "h3";
import {Catalog} from "../server/core/catalog";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import {HostDeliveryGate} from "../server/core/host-delivery-gate";
const deferred=()=>{let release!:()=>void;const promise=new Promise<void>(r=>release=r);return {promise,release};};
const call=(id:string,name:string,args:Record<string,unknown>)=>({role:"assistant" as const,calls:[{id,name,arguments:args}]});
const reached=async(fn:()=>boolean,desc:string)=>{const limit=Date.now()+5000;while(!fn()&&Date.now()<limit)await new Promise<void>(r=>setImmediate(r));assert(fn(),desc);};
test("real shared BOT local foreground preparation releases multiple background publications before either remote response",{timeout:60000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),"foreground-commit-http-"));
 const app=createApp().use(authMiddleware).use("/api",apiHandler),server=createServer(toNodeListener(app));
 await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
 const origin="http://127.0.0.1:"+(server.address() as AddressInfo).port,setupToken="fixture-local-priority",password="fixture-local-priority-password";
 const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"state.db"),VEGA_TOKEN:setupToken,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
 const prev=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 const holdLocal=deferred(),holdModel=deferred(),holdGate=deferred();
 let shutdown:(()=>Promise<void>)|undefined;
 t.after(async()=>{holdLocal.release();holdModel.release();holdGate.release();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await shutdown?.();for(const[k,v]of prev)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true});});
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const instance=await initialize("",""),{store,engine}=instance;engine.employee.closed=true;
 shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
 const model="p/main";await store.put("config",{model,scenes:{lightweight:[model],computer:[model]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{main:{limit:{context:128000,output:8192},modalities:{input:["text","image"]}}}}}});
 const h0={Origin:origin,"Content-Type":"application/json"};
 const req=async(path:string,method:string,headers:Record<string,string>,body?:object,status=200)=>{
   const r=await fetch(origin+"/api"+path,{method,headers,...(body&&{body:JSON.stringify(body)})});const data=await r.json() as any;
   assert.equal(r.status,status,path+" "+JSON.stringify(data).slice(0,200));return {data,headers:r.headers};
 };
 const authHeaders=(v:Awaited<ReturnType<typeof req>>)=>({...h0,Cookie:v.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":v.data.csrfToken});
 const setup=await req("/auth/setup","POST",h0,{setupToken,username:"owner-fixture",password}),owner=setup.data.user,ownerHeaders=authHeaders(setup);
 const member=await instance.auth.add({username:"member-fixture",role:"operator",password}),viewer=await instance.auth.add({username:"viewer-fixture",role:"viewer",password});
 const memberHeaders=authHeaders(await req("/auth/login","POST",h0,{username:"member-fixture",password}));
 const viewerHeaders=authHeaders(await req("/auth/login","POST",h0,{username:"viewer-fixture",password}));
 const bot=(await req("/employees","POST",ownerHeaders,{name:"Shared fixture BOT",cwd:dir})).data,base="/employees/"+bot.id,employee=await engine.employee.for(bot.id);
 await req(base+"/sharing","POST",ownerHeaders,{userId:member.id,access:"use"});
 await req(base+"/sharing","POST",ownerHeaders,{userId:viewer.id,access:"read"});
 const ownerSession=await employee.chat(owner.id);
 const {activeBotMember}=await import("../server/core/bot-sharing");
 // The real message route creates/locates the member's own private dialog.
 let localEntered=0,providerEntered=0,gates=0,attempts=0,admitted=0,leaseBegins=0;
 const localSessions=new Set<string>(),actualSources:number[]=[];
 const localContext=new AsyncLocalStorage<string>(),begin=store.beginForegroundLocal.bind(store),transaction=store.transaction.bind(store);
 t.mock.method(store,"beginForegroundLocal",(session:string,signal?:AbortSignal)=>{
   leaseBegins++;const release=begin(session,signal);localContext.enterWith(session);return release;
 });
 t.mock.method(store,"transaction",async(fn:any)=>{
   const sid=localContext.getStore();
   if(sid&&!store.db.inTransaction&&!localSessions.has(sid)){
     // Hold before writer entry, never while owning the writer.
     localSessions.add(sid);localEntered++;await holdLocal.promise;
   }
   return transaction(fn);
 });
 const beforePublication=store.beforeDeliveryPublication.bind(store);
 t.mock.method(store,"beforeDeliveryPublication",async(signal:AbortSignal)=>{attempts++;await beforePublication(signal);admitted++;});
 const originalCheck=HostDeliveryGate.prototype.check;
 t.mock.method(HostDeliveryGate.prototype,"check",async function(this:InstanceType<typeof HostDeliveryGate>,...args:Parameters<typeof originalCheck>){
   const v=await originalCheck.apply(this,args);assert("hostChecked" in v);gates++;await holdGate.promise;return v;
 });
 const workers=new Map<string,number>(),slowChats=new Set<string>();
 const targets: {id:string;file:string;cwd:string}[]=[];
 for(let i=0;i<3;i++){
   const cwd=join(dir,"worker-"+i);await mkdir(cwd);const file=join(cwd,"source.txt");await writeFile(file,"Actual fixture source "+i);
   const out=await employee.execute("",{action:"add",kind:"todo",text:"Read worker-"+i+" source.",cwd,workKind:"general"},undefined,undefined,[],undefined,{origin:"ui",actorId:owner.id,auditSource:"ui_control"});
   targets.push({id:out.value.id,file,cwd});
 }
 engine.providers.chat=async(_m,_sys,rows,defs,_signal,_emit,key)=>{
   const worker=defs.some(d=>d.name==="task_complete");
   if(worker){
      const n=(workers.get(key!)||0)+1;workers.set(key!,n);
      if(n===1){
        const task=await store.session(key!),target=targets.find(x=>x.id===task.taskId)!;assert(target);
        return call("read","read",{path:target.file});
      }
      assert.equal(n,2);return call("done","task_complete",{summary:"Actual source read.",evidence:"Read fixture source.",deliverableRefs:[]});
   }
   if(!slowChats.has(key!)){
      slowChats.add(key!);providerEntered++;await holdModel.promise;
   }
   return {role:"assistant",text:"Acknowledged local message."};
 };
 const work=targets.map(async target=>{
   await employee.update(s=>{employee.task(s,target.id).status="running";});const current=employee.task(await employee.state(),target.id);
   employee.busy.set(current.id,{computer:false,session:""});await employee.run(current);return employee.findTask(target.id);
 });
 try{
   await reached(()=>gates===3,"three independent workers reached actual validated final report");
   const fg=[req(base+"/messages","POST",ownerHeaders,{text:"LOCAL-FOREGROUND-owner",clientMessageId:"foreground-owner-fixture-01"}),
     req(base+"/messages","POST",memberHeaders,{text:"LOCAL-FOREGROUND-member",clientMessageId:"foreground-member-fixture-01"})];
   await reached(()=>localEntered===2,"both authenticated local echoes already preparing");
   holdGate.release();await reached(()=>attempts===3,"three verified publications requested admission");
   assert.equal(admitted,0,"pending foreground local work takes admission before writer entry");
   const cancelTask=await employee.findTask(targets[2]!.id);assert(cancelTask?.workSession);engine.cancel(cancelTask.workSession);
   holdLocal.release();const responses=await Promise.all(fg);
   assert.notEqual(responses[0].data.id,responses[1].data.id);assert.equal(responses[0].data.id,ownerSession.id);
   assert.equal(localSessions.size,2);assert(await activeBotMember(store,bot.id,member.id,responses[1].data.id));
   await reached(()=>providerEntered===2,"both actual provider waits began, foreground local leases released");
   // More foreground arrivals while the model is deliberately held must not
   // retain earlier background admission tickets or reroute either DM.
   const follow=await Promise.all(Array.from({length:4},(_,i)=>req(base+"/messages","POST",i%2?memberHeaders:ownerHeaders,
      {text:"Additional local message "+i,clientMessageId:"foreground-followup-"+i+"-fixture"})));
   assert(follow.every((x,i)=>x.data.id===responses[i%2].data.id));
   const done=await Promise.all(work);
   assert.equal(admitted,2);assert(done.slice(0,2).every(t=>t?.status==="done"&&t.deliveryVersions?.length===1));
   assert(done[2]&&done[2].status!=="done"&&!done[2].deliveryVersions?.some(v=>v.status==="host_checked"));
   for(const entry of done.slice(0,2)){
     const task=entry!,v=task.deliveryVersions![0]!,path=base+"/tasks/"+task.id+"/delivery-versions/"+v.id;
     const detail=(await req(path,"GET",ownerHeaders)).data;assert.equal(detail.id,v.id);
     const refs=detail.hostAcceptance.facts.filter((f:any)=>f.proofRef);assert.equal(refs.length,1);
     const proofPath=path+"/proof?ref="+refs[0].proofRef;
     const page=(await req(proofPath,"GET",ownerHeaders)).data;assert(page.result.includes("Actual fixture source"));
     await req(proofPath,"GET",memberHeaders,undefined,404);await req(proofPath,"GET",viewerHeaders,undefined,404);
   }
   holdModel.release();
   await reached(()=>[...localSessions].every(id=>!engine.active.has(id)),"both DM responses settled");
   for(const session of localSessions){
      const rows=await store.messages(session);const fgRows=rows.filter(r=>r.role==="user"&&r.text?.startsWith("LOCAL-FOREGROUND-"));
      assert.equal(fgRows.length,1);assert(rows.some(r=>r.role==="assistant"&&r.text==="Acknowledged local message."));
   }
   const priorLeases=leaseBegins;
   await req(base+"/sharing","POST",ownerHeaders,{userId:member.id,access:"revoked"});
   await req(base+"/messages","POST",memberHeaders,{text:"Revoked member cannot submit",clientMessageId:"revoked-user-priority-fixture"},404);
   assert.equal(leaseBegins,priorLeases,"revoked message never reaches admission");
 }finally{holdLocal.release();holdModel.release();holdGate.release();await Promise.allSettled(work);}
});
