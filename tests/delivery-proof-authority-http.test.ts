import {test} from "node:test";
import assert from "node:assert/strict";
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
import type {Task} from "../server/core/employee";
import {buildHostProofSummary} from "../server/core/host-proof";
import {saveDeliveryVersion,readHostProofSummary} from "../server/core/delivery-versions";
import {partialDigest} from "../server/core/partial-delivery";
import {Redactor} from "../server/core/util";
import {randomUUID} from "node:crypto";
import {Store} from "../server/core/store";
import {RETIRED_TASK_HISTORY,RETIRED_SESSION_CONTEXT} from "../server/core/retired-task-history";
const deferred=()=>{let release!:()=>void;const promise=new Promise<void>(r=>release=r);return {promise,release};};
test("private shared-requester proof checks stay live across source reads and use bounded fresh SQL", {timeout:60000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-proof-auth-")),source=join(dir,"source.txt"),marker="A private original fixture, exact source.";
 await writeFile(source,marker);
 const server=createServer(toNodeListener(createApp().use(authMiddleware).use("/api",apiHandler)));
 await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
 const origin="http://127.0.0.1:"+(server.address() as AddressInfo).port,setupToken="synthetic-proof-access",password="synthetic-access-password";
 const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"state.db"),VEGA_TOKEN:setupToken,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
 const previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 let shutdown:(()=>Promise<void>)|undefined,hold:ReturnType<typeof deferred>|undefined;
 t.after(async()=>{hold?.release();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await shutdown?.();for(const[k,v]of previous)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true});});
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
 t.mock.method(ChromeBridge.prototype,"start",async()=>{});
 t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const instance=await initialize("",""),{store,engine}=instance;engine.employee.closed=true;shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
 const model="p/main";await store.put("config",{model,scenes:{lightweight:[model],computer:[model]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{main:{limit:{context:128000,output:8192},modalities:{input:["text","image"]}}}}}});
 const h0={Origin:origin,"Content-Type":"application/json"};
 const req=async(path:string,method:string,headers:Record<string,string>,body?:object,status=200)=>{
   const r=await fetch(origin+"/api"+path,{method,headers,...(body&&{body:JSON.stringify(body)})});
   const data=await r.json() as any;assert.equal(r.status,status,path+" "+JSON.stringify(data).slice(0,200));return {data,headers:r.headers};
 };
 const authHeaders=(v:Awaited<ReturnType<typeof req>>)=>({...h0,Cookie:v.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":v.data.csrfToken});
 const ownerSetup=await req("/auth/setup","POST",h0,{setupToken,username:"proof-owner",password}),owner=ownerSetup.data.user,ownerHeaders=authHeaders(ownerSetup);
 const member=await instance.auth.add({username:"proof-member",role:"operator",password}),other=await instance.auth.add({username:"proof-other",role:"operator",password}),viewer=await instance.auth.add({username:"proof-viewer",role:"viewer",password});
 const login=async(username:string)=>authHeaders(await req("/auth/login","POST",h0,{username,password}));
 const memberHeaders=await login("proof-member"),otherHeaders=await login("proof-other"),viewerHeaders=await login("proof-viewer");
 const bot=(await req("/employees","POST",ownerHeaders,{name:"Proof authority fixture",cwd:dir})).data,base="/employees/"+bot.id,employee=await engine.employee.for(bot.id);
 await req(base+"/sharing","POST",ownerHeaders,{userId:member.id,access:"use"});
 await req(base+"/sharing","POST",ownerHeaders,{userId:other.id,access:"use"});
 await req(base+"/sharing","POST",ownerHeaders,{userId:viewer.id,access:"read"});
 // Existing authorized historical shared-requester receipt contract: the
 // source's explicit botUserId is indispensable, not inferred from task
 // creatorId. Seed that exact valid historical scope; the performance
 // benchmark separately generates actual owner publications through H3/model.
 const taskId="t"+randomUUID().replaceAll("-","");
 const root=await store.newSession({taskId,employeeId:bot.id,ownerId:owner.id,botUserId:member.id,asyncCoordinator:true,cwd:dir});
 const task:Task={id:taskId,owner:{token:owner.id,name:"Fixture owner"},creatorId:member.id,workSession:root.id,text:"Authorized shared historical fixture",status:"running",profile:"lightweight",createdAt:Date.now(),cwd:dir};
 await store.putEmployeeTask(bot.id,task.id,true,task.createdAt,JSON.stringify(task));
 await store.append(root.id,{role:"assistant",calls:[{id:"read",name:"read",arguments:{path:source}}]});
 const receipt=await store.append(root.id,{role:"tool",callId:"read",name:"read",text:marker});
 const body="Shared exact report.";
 const proof=await buildHostProofSummary(store,root,task,{disposition:"host_checked",bodyDigest:partialDigest(body),sources:[{session:root,rows:await store.messages(root.id),after:0}],proofs:[{ref:"main#"+receipt.seq,tool:"read",ok:true,result:marker}]},new Redactor(),new AbortController().signal);
 assert(proof);
 const saved=await saveDeliveryVersion(store,bot.id,task,body,"host_checked",undefined,body,undefined,false,undefined,undefined,undefined,proof);
 assert(saved);task.status="done";await store.putEmployeeTask(bot.id,task.id,false,task.createdAt,JSON.stringify(task));
 const done=task,v=saved.version,versionPath=base+"/tasks/"+done.id+"/delivery-versions/"+v.id;
 const detail=(await req(versionPath,"GET",memberHeaders)).data,refs=detail.hostAcceptance.facts.filter((f:any)=>f.proofRef);
 assert.equal(refs.length,1);const path=versionPath+"/proof?ref="+refs[0].proofRef;
 let count=0,measuring=false,fullProfile=0;const all=store.db.all.bind(store.db),profile=employee.profile.bind(employee);
 t.mock.method(store.db,"all",async(sql:string,params:unknown[]=[])=>{if(measuring)count++;return all(sql,params);});
 t.mock.method(employee,"profile",async()=>{if(measuring)fullProfile++;return profile();});
 const page=async(headers=memberHeaders,status=200)=>(await req(path,"GET",headers,undefined,status)).data;
 assert((await page()).result.includes(marker));
 measuring=true;const original=await page();measuring=false;assert(original.result.includes(marker));
 assert(!JSON.stringify(original).includes("proof-member"));
 await page(ownerHeaders,404);await page(otherHeaders,404);await page(viewerHeaders,404);
 await req(versionPath+"/proof?ref=pr-"+ "0".repeat(64),"GET",memberHeaders,undefined,404);
 // Pause AFTER authoritative source pair read while the actual request is
 // in progress, then alter live permissions. No cached snapshot may pass.
 let reached:ReturnType<typeof deferred>|undefined;
 const pairs=store.messagesBySeqs.bind(store);
 t.mock.method(store,"messagesBySeqs",async(session:string,seqs:readonly number[])=>{
   const rows=await pairs(session,seqs);
   if(reached&&hold&&session===done.workSession){const toRelease=hold;const ready=reached;reached=undefined;ready.release();await toRelease.promise;}
   return rows;
 });
 const during=async(change:()=>Promise<unknown>,restore:()=>Promise<unknown>)=>{
   reached=deferred();hold=deferred();const enter=reached,release=hold;const result=page(memberHeaders,404);
   let timer:ReturnType<typeof setTimeout>|undefined;
   try{await Promise.race([enter.promise,new Promise<never>((_,j)=>{timer=setTimeout(()=>j(Error("source read not reached")),3000);})]);await change();}
   finally{clearTimeout(timer);release.release();}
   const denied=await result;assert(!JSON.stringify(denied).includes(marker));await restore();assert((await page()).result.includes(marker));
 };
 await during(()=>store.run("UPDATE web_users SET role=? WHERE id=?","viewer",member.id),()=>store.run("UPDATE web_users SET role=? WHERE id=?","operator",member.id));
 await during(()=>store.run("UPDATE web_users SET disabled=? WHERE id=?",1,member.id),()=>store.run("UPDATE web_users SET disabled=? WHERE id=?",0,member.id));
 const versionChanged=structuredClone(task);versionChanged.deliveryVersions![0]!.hostAcceptance!.digest="0".repeat(64);
 await during(()=>store.putEmployeeTask(bot.id,task.id,false,task.createdAt,JSON.stringify(versionChanged)),()=>store.putEmployeeTask(bot.id,task.id,false,task.createdAt,JSON.stringify(task)));
 const originalProfile=await store.object<any>("employee",bot.id);assert(originalProfile?.ownerId===owner.id);
 await during(()=>store.save("employee",bot.id,{...originalProfile,ownerId:other.id}),()=>store.save("employee",bot.id,originalProfile));
 await during(()=>store.remove("employee",bot.id),()=>store.save("employee",bot.id,originalProfile));
 await during(()=>store.save(RETIRED_TASK_HISTORY,task.id,{fixture:true}),()=>store.remove(RETIRED_TASK_HISTORY,task.id));
 const frozen=await store.object<any>("delivery-version",v.id);assert(frozen?.hostProof);
 // Parsed JSON driver contract, including explicit MySQL path extraction and
 // bound task/employee/version identifiers. Not a MySQL engine execution.
 const fake=Object.create(Store.prototype) as Store;
 Object.defineProperty(fake,"db",{value:{dialect:"mysql"}});
 let envelopeCalls=0,retired=false,newCut=false;
 Object.defineProperty(fake,"one",{value:async(sql:string,...params:unknown[])=>{
   envelopeCalls++;assert.deepEqual(params,["employee",bot.id,RETIRED_SESSION_CONTEXT,"delivery-version",v.id,bot.id,task.id,RETIRED_TASK_HISTORY,task.id]);
   assert(sql.includes("JSON_UNQUOTE(JSON_EXTRACT(v.data,'$.session'))")&&sql.includes("NOT EXISTS"));
   return retired?undefined:{proof_version_doc:frozen,proof_cut_doc:newCut?{generation:"changed",whole:true}:null,proof_owner_doc:{ownerId:owner.id}};
 }});
 assert.equal((await readHostProofSummary(fake,bot.id,task,v.id,member.id))?.acceptance.digest,proof.acceptance.digest);assert.equal(envelopeCalls,1);
 newCut=true;assert.equal(await readHostProofSummary(fake,bot.id,task,v.id,member.id),undefined);
 newCut=false;retired=true;assert.equal(await readHostProofSummary(fake,bot.id,task,v.id,member.id),undefined);

 const tampered=structuredClone(frozen);tampered.hostProof.acceptance.digest="0".repeat(64);
 await during(()=>store.save("delivery-version",v.id,tampered),()=>store.save("delivery-version",v.id,frozen));
 await during(()=>store.save(RETIRED_SESSION_CONTEXT,root.id,{whole:true,generation:"new-fixture-cut",ids:[],sources:[]}),()=>store.remove(RETIRED_SESSION_CONTEXT,root.id));
 const share=await store.object<any>("bot-share",bot.id);assert(share?.members.some((m:any)=>m.userId===member.id&&m.access==="use"));
 await during(()=>req(base+"/sharing","POST",ownerHeaders,{userId:member.id,access:"revoked"}),()=>store.save("bot-share",bot.id,share));
 const snapshot=await store.deliveryProofAuthoritySnapshot(bot.id,task.id,member.id);
 assert(snapshot);assert.deepEqual(Object.keys(snapshot.profile).sort(),["id","ownerId"]);
 assert.deepEqual(Object.keys(snapshot.task).sort(),["creatorId","deliveryVersions","group"]);
 assert.equal(snapshot.task.creatorId,member.id);assert(!JSON.stringify(snapshot).includes(password));
 assert.equal(await store.deliveryProofAuthoritySnapshot("default",task.id,member.id),undefined);
 // Proof caller handles default BOT/group via original path. This route used
 // a regular shared BOT and only member's exact version; budget is actual SQL.
 console.log("HTTP proof member SQL="+count+" full profile calls="+fullProfile);
 assert(count<=31,"fresh proof and identity snapshots must not separately repeat every version/retirement/owner DB read; got "+count);
 assert(fullProfile<=1,"proof should not repeatedly run profile migration/audit for pure authority; got "+fullProfile);
});

test("proof authority SQL contract also accepts parsed JSON driver rows, binds exact ids, and rejects stale or missing owner",async()=>{
 // mysql2 can return parsed JSON documents. This is a query/projection
 // contract double for that representation, not a live MySQL test.
 const fake=Object.create(Store.prototype) as Store;
 let calls=0,mode:"valid"|"stale"|"missing"="valid";
 Object.defineProperty(fake,"one",{value:async(sql:string,...params:unknown[])=>{
    calls++;assert.deepEqual(params,["t","e","employee","e","bot-share","e","u"]);
    assert(sql.includes("t.id=? AND t.employee=?")&&sql.includes("WHERE u.id=?"));
    assert(sql.includes("JSON_OBJECT")&&sql.includes("JSON_EXTRACT")&&!sql.includes("u.password"));
    assert(!sql.includes("'text'")&&!sql.includes("'memories'"));
    return {user_id:"u",user_role:"operator",user_disabled:0,
      profile_doc:mode==="missing"?{ownerId:null}:{ownerId:"o"},
      task_doc:{creatorId:"u",group:null,deliveryVersions:[]},
      share_doc:{ownerId:mode==="stale"?"old":"o",employeeId:"e",members:[{userId:"u",access:"use"}]}};
 }});
 const live=await fake.deliveryProofAuthoritySnapshot("e","t","u");
 assert(live?.share?.members.length===1);assert.equal(calls,1);
 mode="stale";assert.equal((await fake.deliveryProofAuthoritySnapshot("e","t","u"))?.share,undefined);
 mode="missing";assert.equal(await fake.deliveryProofAuthoritySnapshot("e","t","u"),undefined);
 assert.equal(await fake.deliveryProofAuthoritySnapshot("default","t","u"),undefined);assert.equal(calls,3);
});
