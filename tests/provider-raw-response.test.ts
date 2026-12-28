import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {Store} from "../server/core/store";
import {ProviderRawJournal,rawScope} from "../server/core/provider-raw-journal";
import {Providers} from "../server/core/provider";
import {usageScope,type RequestUsage} from "../server/core/request-usage";
import {resolveModel} from "../server/core/config";
import {Engine} from "../server/core/engine";
import {Catalog} from "../server/core/catalog";
import {Subscriptions} from "../server/core/subscriptions";
import {Chrome} from "../server/core/chrome";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {workerOwner} from "./worker-fixture";
import {botDialog,changeShare} from "../server/core/bot-sharing";

const frame=(v:unknown)=>"data: "+JSON.stringify(v)+"\r\n\r\n";
const body=(text:string)=>Buffer.from(": inert comment\r\n\r\n"+frame({type:"fixture.ignored",marker:"raw-ignored-field"})+frame({choices:[{delta:{content:text}}]})+frame({choices:[{delta:{},finish_reason:"stop"}]})+"data: [DONE]\r\n\r\n");
const secret="fixture-provider-credential-469";
const cfg=(url:string)=>({model:"p/m",scenes:{lightweight:["p/m"],coding:["p/m"],computer:["p/m"]},provider:{p:{api:"openai-completions",baseURL:url,apiKey:secret,models:{m:{limit:{context:200000,output:4096}}}}}});
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(r=>resolve=r);return {resolve,promise};};
const until=async(fn:()=>boolean|Promise<boolean>)=>{const end=Date.now()+5000;while(!await fn()){assert(Date.now()<end,"diagnostic convergence timeout");await sleep(10);}};
async function upstream(t:TestContext,responses:{bytes:Buffer;status?:number;type?:string;cutoff?:boolean;gate?:ReturnType<typeof deferred>}[]){
  const requests:any[]=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    const packet=responses[requests.length-1];if(!packet){res.writeHead(500);res.end();return;}
    res.writeHead(packet.status||200,{"Content-Type":packet.type||"text/event-stream"});
    const i=packet.bytes.indexOf(Buffer.from("你"));
    const split=i>=0?i+1:Math.floor(packet.bytes.length/2);
    res.write(packet.bytes.subarray(0,split));
    if(packet.gate)await packet.gate.promise;
    if(packet.cutoff){await sleep(20);res.destroy();return;}
    res.end(packet.bytes.subarray(split));
  });
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  t.after(async()=>{for(const r of responses)r.gate?.resolve();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});
  return {requests,url:"http://127.0.0.1:"+(server.address() as any).port};
}
async function privateSession(t:TestContext,physical=false){
  const root=await mkdtemp(join(tmpdir(),"vega-raw-fixture-"));
  const db=physical?join(root,"main.sqlite"):":memory:";
  const store=await Store.open(db);
  await workerOwner(store);
  const session=await store.newSession({ownerId:"owner",cwd:root});
  return {store,session,root,db};
}
async function captureChat(p:Providers,model:ReturnType<typeof resolveModel>,session:Awaited<ReturnType<typeof privateSession>>["session"],scope:Awaited<ReturnType<typeof rawScope>>,emit?:Parameters<Providers["chat"]>[5]){
  return p.chat(model,"fixture system never retained",[{role:"user",text:"PRIVATE-OUTBOUND-REQUEST"}],[],AbortSignal.timeout(8000),emit,session.id,undefined,false,usageScope(session,scope));
}
const waitRead=async(j:ProviderRawJournal,actor:string,session:string,id:string)=>{
  let value:Awaited<ReturnType<ProviderRawJournal["read"]>>;
  await until(async()=>!!(value=await j.read(actor,session,id)));
  return value!;
};

test("raw provider: actual Engine and parser complete despite a latched private SQLite writer; exact consumed bytes including ignored frame and UTF8 split", {timeout:20000},async t=>{
  const first=body("prime"),second=body("你好, exact second."),third=body("你好, exact second.");
  const endpoint=await upstream(t,[{bytes:first},{bytes:second,type:"application/json"},{bytes:third,type:"application/json"}]);
  const {store,session,root}=await privateSession(t);
  const engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;await store.put("config",cfg(endpoint.url));
  const journal=engine.rawResponses,release=deferred(),entered=deferred();
  t.after(async()=>{release.resolve();await engine.close();await store.close();await rm(root,{recursive:true,force:true});});
  const db=await (journal as any).db();
  await until(()=>!(journal as any).busy&&!(journal as any).timer);
  const transaction=db.transaction.bind(db);
  t.mock.method(db,"transaction",async(fn:()=>Promise<unknown>)=>transaction(async()=>{entered.resolve();await release.promise;return fn();}));
  const model=resolveModel(cfg(endpoint.url),"p/m"),direct=new Providers(),uses:RequestUsage[]=[];
  direct.rawResponses=journal;direct.onRequestUsage=async row=>{uses.push(row);};
  const scope=await journal.prepare(session);assert(scope);
  await captureChat(direct,model,session,scope);
  await entered.promise;
  const modelUsage:RequestUsage[]=[];
  const sink=engine.providers.onRequestUsage!;
  engine.providers.onRequestUsage=async row=>{modelUsage.push(row);await sink(row);};
  const delta=deferred();let emitted="";
  engine.events.on("event",e=>{if(e.type==="text_delta"&&e.session===session.id){emitted+=String(e.data);delta.resolve();}});
  const run=engine.run(session.id,{role:"user",text:"ordinary synthetic request"});
  await Promise.race([delta.promise,sleep(5000).then(()=>{throw Error("first delta stalled behind diagnostic writer");})]);
  await Promise.race([run,sleep(5000).then(()=>{throw Error("Engine completion stalled behind diagnostic writer");})]);
  assert(emitted.includes("你好"));
  assert((await store.messages(session.id)).some(m=>m.role==="assistant"&&m.text?.includes("你好, exact second.")));
  await engine.providers.flushUsage();assert.equal(modelUsage.length,1);
  // The real provider path remains identical when capture is explicitly off.
  direct.rawResponses=undefined;
  const off=await captureChat(direct,model,session,scope);assert.equal(off.text,"你好, exact second.");
  await direct.flushUsage();assert.equal(endpoint.requests.length,3);
  release.resolve();
  const retained=await waitRead(journal,"owner",session.id,modelUsage[0].requestId!);
  assert.equal(retained.meta.state,"complete");assert(retained.meta.eof);assert(retained.meta.counts.protocolTerminal);
  assert.equal(retained.meta.counts.finish,"stop");assert.equal(retained.meta.counts.finalTextChars,"你好, exact second.".length);
  assert.deepEqual(Buffer.from(retained.bodyBase64!,"base64"),second);
  assert(!JSON.stringify(modelUsage).includes("rawResponse"));
  assert.equal(await journal.read("owner",session.id,uses.at(-1)!.requestId!),undefined);
  assert.equal(await journal.read("other",session.id,modelUsage[0].requestId!),undefined);
});

test("raw provider: credential echoes contiguous, JSON escaped and across adjacent SSE fields are metadata only; errors and oversize are never exact", {timeout:20000},async t=>{
  const parts=secret.split("-"),cut=parts.slice(0,2).join("-")+"-",tail=secret.slice(cut.length);
  const split=Buffer.from(frame({choices:[{delta:{content:cut}}]})+frame({choices:[{delta:{content:tail},finish_reason:"stop"}]})+"data: [DONE]\r\n\r\n");
  const escaped=Buffer.from('data: {"choices":[{"delta":{"content":"'+secret.replace(/-/g,"\\u002d")+'"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  const endpoint=await upstream(t,[{bytes:body(secret)},{bytes:escaped},{bytes:split},{bytes:Buffer.from('{"error":"'+secret+'"}'),status:500,type:"application/json"},{bytes:body("z".repeat(2000))},{bytes:body("cutoff content"),cutoff:true}]);
  const {store,session,root}=await privateSession(t);
  const limits={response:1024,memory:8192,userMemory:4096,pending:8,disk:8192,userDisk:4096,rows:12,userRows:8};
  const journal=new ProviderRawJournal(store,limits);t.after(async()=>{await journal.close();await store.close();await rm(root,{recursive:true,force:true});});
  const p=new Providers(),used:RequestUsage[]=[];p.rawResponses=journal;p.onRequestUsage=async row=>{used.push(row);};
  const scope=await journal.prepare(session);assert(scope);const model=resolveModel(cfg(endpoint.url),"p/m");
  for(let i=0;i<6;i++){
    try{await captureChat(p,model,session,scope);}catch{}
    await p.flushUsage();const r=await waitRead(journal,"owner",session.id,used.at(-1)!.requestId!);
    assert.equal(r.meta.state,i<3?"credential_echo":i===4?"truncated":"incomplete");
    if(i===5)assert.equal(r.meta.eof,false,"transport cutoff is not an exact EOF");
    assert.equal(r.bodyBase64,undefined);assert(!JSON.stringify(r).includes(secret));
  }
});

test("raw provider: bounded reservations and persisted per-user quota, TTL after reopen, stale shared grant cannot authorize late write or old read", {timeout:20000},async t=>{
  const {store,session,root,db}=await privateSession(t,true);await workerOwner(store,"alice");
  const engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));engine.employee.closed=true;
  const bot=await engine.employee.create({name:"Raw private fixture",cwd:root},"owner");
  const employee=await engine.employee.for(bot.id),owner={id:"owner",role:"operator"} as any,alice={id:"alice",role:"operator"} as any;
  await changeShare(employee,owner,{userId:"alice",access:"use"});
  const shared=await botDialog(employee,alice);
  let now=Date.now(),limits={response:512,memory:1024,userMemory:512,pending:2,disk:3200,userDisk:1800,rows:3,userRows:2};
  let j=new ProviderRawJournal(store,limits,()=>now);
  const resumeCheckpoint=deferred();let originalClosed=false,reopened:Store|undefined;
  t.after(async()=>{resumeCheckpoint.resolve();await j.close();if(!originalClosed){await engine.close();await store.close();}await reopened?.close();await rm(root,{recursive:true,force:true});});
  const add=(scope:NonNullable<Awaited<ReturnType<typeof rawScope>>>,text:string)=>{const id=crypto.randomUUID(),c=j.begin(scope,id,"p","m","openai-completions",[]);if(c){c.observe(Buffer.from(text));c.eof();c.finish("completed");}return id;};
  const ownerScope=await j.prepare(session),aliceScope=await j.prepare(shared);assert(ownerScope&&aliceScope);assert.equal(aliceScope.actor,"alice");
  const heldId=crypto.randomUUID(),held=j.begin(ownerScope,heldId,"p","m","openai-completions",[]);assert(held);
  const dropped=add(ownerScope,"dropped");assert.equal((await waitRead(j,"owner",session.id,dropped)).meta.state,"dropped_capacity");
  const journalDb=await (j as any).db();await until(()=>!(j as any).busy&&!(j as any).timer);
  const exec=journalDb.exec.bind(journalDb);let checkpointHeld=false,holdCheckpoint=true;
  t.mock.method(journalDb,"exec",async(sql:string)=>{
    if(holdCheckpoint&&sql==="PRAGMA wal_checkpoint(TRUNCATE)"){holdCheckpoint=false;checkpointHeld=true;await resumeCheckpoint.promise;}
    return exec(sql);
  });
  const sharedId=add(aliceScope,"member original");await until(()=>checkpointHeld);
  assert(await waitRead(j,"alice",shared.id,sharedId));assert.equal(await j.read("owner",shared.id,sharedId),undefined);
  assert.equal((j as any).reservations.get("alice"),limits.response,"committed record is visible before its writer reservation is released");
  assert(await journalDb.get("SELECT id FROM raw_response WHERE id=? AND actor=?",[sharedId,"alice"]));
  // A committed row may already be readable while the writer still owns its
  // bounded memory reservation until the real checkpoint/batch settles.
  const saturatedId=crypto.randomUUID();
  assert.equal(j.begin(aliceScope,saturatedId,"p","m","openai-completions",[]),undefined);
  assert.equal((await waitRead(j,"alice",shared.id,saturatedId)).meta.state,"dropped_capacity");
  resumeCheckpoint.resolve();
  await until(()=>!(j as any).reservations.has("alice"));
  assert.equal((j as any).reservations.get("owner"),limits.response,"owner reservation remains held across Alice writer completion");
  const lateId=crypto.randomUUID(),late=j.begin(aliceScope,lateId,"p","m","openai-completions",[]);assert(late);
  await changeShare(employee,owner,{userId:"alice",access:"revoked"});
  await changeShare(employee,owner,{userId:"alice",access:"use"});
  assert.equal(await j.read("alice",shared.id,sharedId),undefined);
  late.observe(Buffer.from("stale queued"));late.eof();late.finish("completed");
  held.observe(Buffer.from("owner original"));held.eof();held.finish("completed");
  assert(await waitRead(j,"owner",session.id,heldId));await until(()=>!(j as any).busy&&!(j as any).pending.length);
  assert.equal(await j.read("alice",shared.id,lateId),undefined);
  assert.equal(await journalDb.get("SELECT id FROM raw_response WHERE id=?",[lateId]),undefined,"revoked queued capture never enters diagnostic storage");
  const newScope=await j.prepare(shared);assert(newScope);
  const nextId=add(newScope,"member current");assert(await waitRead(j,"alice",shared.id,nextId));
  await j.close();await engine.close();await store.close();originalClosed=true;
  const reopen=await Store.open(db);reopened=reopen;j=new ProviderRawJournal(reopen,limits,()=>now);
  assert(await j.read("alice",shared.id,nextId));now+=24*60*60*1000+1;
  assert.equal(await j.read("alice",shared.id,nextId),undefined);
  await until(async()=>!(j as any).busy&&!(j as any).timer);
  (j as any).schedule();await until(async()=>!(j as any).busy&&!(j as any).timer);
  const rows=await (await (j as any).db()).all("SELECT id FROM raw_response");assert.equal(rows.length,0);
});


test("raw provider: disk quota eviction, diagnostic writer failure, chat clear and deleted-session late queue fence", {timeout:20000},async t=>{
  const {store,session,root}=await privateSession(t);
  const limits={response:512,memory:2048,userMemory:1024,pending:4,disk:2600,userDisk:1500,rows:3,userRows:2};
  const j=new ProviderRawJournal(store,limits);t.after(async()=>{await j.close();await store.close();await rm(root,{recursive:true,force:true});});
  const scope=await j.prepare(session);assert(scope);
  const put=async(value:string)=>{const id=crypto.randomUUID(),c=j.begin(scope,id,"p","m","openai-completions",[]);assert(c);c.observe(Buffer.from(value));c.eof();c.finish("completed");await waitRead(j,"owner",session.id,id);return id;};
  const a=await put("a".repeat(300)),b=await put("b".repeat(300)),c=await put("c".repeat(300));
  assert.equal(await j.read("owner",session.id,a),undefined);
  assert.equal(await j.read("owner",session.id,b),undefined);
  assert.equal((await j.read("owner",session.id,c))?.bodyBase64,Buffer.from("c".repeat(300)).toString("base64"));
  const db=await (j as any).db(),rows=await db.all("SELECT bytes FROM raw_response");
  assert(rows.length<=limits.rows&&rows.reduce((n:number,r:any)=>n+r.bytes,0)<=limits.userDisk);
  await until(()=>!(j as any).busy&&!(j as any).timer);
  const actual=db.transaction.bind(db);let fail=true;
  t.mock.method(db,"transaction",async(fn:()=>Promise<unknown>)=>{if(fail){fail=false;throw Error("synthetic diagnostic writer failure");}return actual(fn);});
  const failed=await put("writer failure");assert.equal((await j.read("owner",session.id,failed))?.meta.state,"writer_failed");
  assert.equal((await j.read("owner",session.id,failed))?.bodyBase64,undefined);
  assert(await store.session(session.id),"main DB remains usable");
  const pendingId=crypto.randomUUID(),pending=j.begin(scope,pendingId,"p","m","openai-completions",[]);assert(pending);
  await store.clearSessionHistory(session.id);
  pending.observe(Buffer.from("old queued"));pending.eof();pending.finish("completed");
  await until(()=>!(j as any).busy&&!(j as any).timer&&!(j as any).pending.length);
  assert.equal(await j.read("owner",session.id,c),undefined);assert.equal(await j.read("owner",session.id,pendingId),undefined);
  const renewed=await j.prepare(session);assert(renewed);assert.notEqual(renewed.stamp,scope.stamp);
  const deletedId=crypto.randomUUID(),deleted=j.begin(renewed,deletedId,"p","m","openai-completions",[]);assert(deleted);
  await store.deleteSession(session.id);deleted.observe(Buffer.from("deleted queued"));deleted.eof();deleted.finish("completed");
  await until(()=>!(j as any).busy&&!(j as any).timer&&!(j as any).pending.length);
  assert.equal(await j.read("owner",session.id,deletedId),undefined);
});

test("raw provider: real H3 endpoint same actor only, shared grant rechecked, ordinary exports and debug files deny raw data", {timeout:30000},async t=>{
  const {createApp,toNodeListener}=await import("h3");
  const {initialize,createShutdownLifecycle}=await import("../server/core/application");
  const {default:middleware}=await import("../server/middleware/auth");
  const {default:handler}=await import("../server/routes/api/[...path]");
  const {HeadlessBrowser}=await import("../server/core/headless");
  const root=await mkdtemp(join(tmpdir(),"vega-raw-http-"));
  const app=createApp().use(middleware).use("/api",handler),server=createServer(toNodeListener(app));
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  const origin="http://127.0.0.1:"+(server.address() as any).port;
  const env={DB_TYPE:"sqlite",VEGA_DB:join(root,"app.db"),VEGA_TOKEN:"fixture-raw-setup-token",VEGA_WORKSPACE_ROOT:root,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
  const previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  let shutdown:(()=>Promise<void>)|undefined;
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await shutdown?.();for(const [k,v]of previous)if(v===undefined)delete process.env[k];else process.env[k]=v;await rm(root,{recursive:true,force:true});});
  t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
  t.mock.method(ChromeBridge.prototype,"start",async()=>{});
  t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
  const instance=await initialize("",""),{auth,engine,store}=instance;engine.employee.closed=true;
  shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
  const password="fixture-password-raw-0123";
  const post=async(path:string,body:object)=>{
    const res=await fetch(origin+"/api"+path,{method:"POST",headers:{Origin:origin,"Content-Type":"application/json"},body:JSON.stringify(body)});
    const v=await res.json() as any;assert.equal(res.status,200,JSON.stringify(v).slice(0,200));return {Cookie:res.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":v.csrfToken,Origin:origin};
  };
  const adminHeaders=await post("/auth/setup",{setupToken:env.VEGA_TOKEN,username:"admin",password});
  const owner=await auth.add({username:"rawowner",role:"operator",password}),member=await auth.add({username:"rawmember",role:"operator",password});
  const memberHeaders=await post("/auth/login",{username:"rawmember",password}),ownerHeaders=await post("/auth/login",{username:"rawowner",password});
  const bot=await engine.employee.create({name:"Raw ACL",cwd:root},owner.id,{actor:owner,mode:"create"});
  const employee=await engine.employee.for(bot.id);
  await changeShare(employee,owner,{userId:member.id,access:"use"});
  const shared=await botDialog(employee,member),scope=await engine.rawResponses.prepare(shared);assert(scope);
  const id=crypto.randomUUID(),wire=body("member private raw fixture");
  const c=engine.rawResponses.begin(scope,id,"p","m","openai-completions",[]);assert(c);c.observe(wire);c.eof();c.finish("completed");
  await waitRead(engine.rawResponses,member.id,shared.id,id);
  const path="/provider-raw-responses/"+shared.id+"/"+id;
  const get=async(path:string,headers:Record<string,string>,status:number)=>{
    const res=await fetch(origin+"/api"+path,{headers});assert.equal(res.status,status,path);return res;
  };
  const own=await get(path,memberHeaders,200);assert.match(own.headers.get("cache-control")||"",/no-store/);assert.equal(own.headers.get("x-content-type-options"),"nosniff");
  const record=await own.json() as any;assert.deepEqual(Buffer.from(record.bodyBase64,"base64"),wire);assert.equal(record.meta.actor,member.id);assert.equal(record.meta.stamp,undefined);
  await get(path,adminHeaders,404);await get(path,ownerHeaders,404);
  await get(path,{},401);
  await get("/debug/sessions/"+shared.id+"/export",adminHeaders,404);
  await get("/debug/files/.provider-raw-v1/diagnostics.sqlite",adminHeaders,404);
  const ordinary=await get("/employees/"+employee.employeeId+"/chat",memberHeaders,200);
  assert(!(await ordinary.text()).includes("member private raw fixture"));
  await changeShare(employee,owner,{userId:member.id,access:"revoked"});await get(path,memberHeaders,404);
  await changeShare(employee,owner,{userId:member.id,access:"use"});await get(path,memberHeaders,404);
});


test("raw provider: real per-POST meter settles fallback attempts separately and never records the request", {timeout:15000},async t=>{
  const {RequestMeter}=await import("../server/core/request-usage");
  const {readPrefix,bounded}=await import("../server/core/util");
  const second=Buffer.from('{"choices":[{"message":{"content":"fallback result"},"finish_reason":"stop"}]}');
  const endpoint=await upstream(t,[{bytes:Buffer.from('{"error":"unsupported"}'),status:400,type:"application/json"},{bytes:second,type:"application/json"}]);
  const {store,session,root}=await privateSession(t),j=new ProviderRawJournal(store);
  t.after(async()=>{await j.close();await store.close();await rm(root,{recursive:true,force:true});});
  const scope=await j.prepare(session);assert(scope);
  const rows:RequestUsage[]=[],m=new RequestMeter(resolveModel(cfg(endpoint.url),"p/m"),usageScope(session,scope),async r=>{rows.push(r);},undefined,j);
  const init={method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({fixture:"outbound-only-secret"})};
  const first=await m.send(endpoint.url,init);await readPrefix(first,4096);const id1=m.requestId!;
  const next=await m.send(endpoint.url,init);assert.deepEqual(await bounded(next),second);const id2=m.requestId!;
  assert.notEqual(id1,id2);m.rawFrame();m.rawFinish("completed",{text:"fallback result",finishReason:"stop"});await m.finish("completed");
  const a=await waitRead(j,"owner",session.id,id1),b=await waitRead(j,"owner",session.id,id2);
  assert.equal(a.meta.status,400);assert.equal(a.bodyBase64,undefined);assert.equal(b.meta.status,200);
  assert.deepEqual(Buffer.from(b.bodyBase64!,"base64"),second);assert.equal(rows.length,2);
  assert(!JSON.stringify([a,b,rows]).includes("outbound-only-secret"));
});


test("raw provider: actual owner-created worker task retains its formal tool SSE; unrelated shared-created task has no owner diagnostic grant", {timeout:15000},async t=>{
  const wire=Buffer.from(frame({choices:[{delta:{tool_calls:[{index:0,id:"ask-fixture",type:"function",function:{name:"task_ask_user",arguments:'{"question":"Fixture question?"}'}}]},finish_reason:"tool_calls"}]})+"data: [DONE]\r\n\r\n");
  const endpoint=await upstream(t,[{bytes:wire}]);
  const {store,root}=await privateSession(t);
  const engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;await store.put("config",cfg(endpoint.url));await workerOwner(store,"alice");
  t.after(async()=>{await engine.close();await store.close();await rm(root,{recursive:true,force:true});});
  const bot=await engine.employee.create({name:"Worker diagnostic fixture",cwd:root},"owner"),employee=await engine.employee.for(bot.id);
  const session=await store.newSession({ownerId:"owner",employeeId:bot.id,taskId:"owner-task",asyncCoordinator:true,cwd:root,scene:"computer"});
  const memberSession=await store.newSession({ownerId:"owner",employeeId:bot.id,taskId:"member-task",asyncCoordinator:true,cwd:root,scene:"computer"});
  await employee.update(s=>{
    s.tasks.push({id:"owner-task",text:"Ask my fixture question",status:"running",profile:"lightweight",cwd:root,createdAt:Date.now(),owner:{token:"",name:"owner"},creatorId:"owner",workSession:session.id});
    s.tasks.push({id:"member-task",text:"Do not expose another actor's task",status:"running",profile:"lightweight",cwd:root,createdAt:Date.now(),owner:{token:"",name:"owner"},creatorId:"alice",workSession:memberSession.id});
  });
  assert.equal(await rawScope(store,memberSession.id,"fixture"),undefined);
  const uses:RequestUsage[]=[],sink=engine.providers.onRequestUsage!;
  engine.providers.onRequestUsage=async row=>{uses.push(row);await sink(row);};
  employee.busy.set("owner-task",{computer:false,session:session.id});
  await employee.run((await employee.findTask("owner-task"))!);
  await engine.providers.flushUsage();
  assert.equal(endpoint.requests.length,1);assert.equal(uses.length,1);
  const r=await waitRead(engine.rawResponses,"owner",session.id,uses[0].requestId!);
  assert.equal(r.meta.task,"owner-task");assert.equal(r.meta.employee,bot.id);assert.equal(r.meta.counts.formalCalls,1);assert.equal(r.meta.counts.callFragments,1);
  assert.deepEqual(Buffer.from(r.bodyBase64!,"base64"),wire);
  const messages=await store.messages(session.id);assert.equal(messages.filter(m=>m.callId==="ask-fixture").length,1);
});


test("raw provider: decoded field names and interleaved exact logical stream credentials are never retained; unrelated metadata is not concatenated", {timeout:20000},async t=>{
  const {RequestMeter}=await import("../server/core/request-usage");
  const {bounded}=await import("../server/core/util");
  const head=secret.slice(0,17),tail=secret.slice(17);
  const events=(frames:unknown[])=>Buffer.from(frames.map(frame).join("")+"data: [DONE]\r\n\r\n");
  const escapedKey=Buffer.from('data: {"'+secret.replace(/-/g,"\\u002d")+'":"ordinary metadata","choices":[{"index":0,"delta":{"content":"normal"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  const choices=events([
    {choices:[{index:0,delta:{content:head}},{index:1,delta:{content:"separate "}}]},
    {choices:[{index:0,delta:{content:tail},finish_reason:"stop"},{index:1,delta:{content:"answer"},finish_reason:"stop"}]}
  ]);
  const tools=events([
    {choices:[{index:0,delta:{tool_calls:[{index:0,id:"a",function:{name:"read",arguments:'{"path":"'+head}},{index:1,id:"b",function:{name:"read",arguments:'{"path":"other'}}]}}]},
    {choices:[{index:0,delta:{tool_calls:[{index:0,function:{arguments:tail+'"}'}},{index:1,function:{arguments:'"}'}}]},finish_reason:"tool_calls"}]}
  ]);
  const responses=events([
    {type:"response.output_item.added",output_index:0,item:{id:"i0",type:"message"}},
    {type:"response.output_item.added",output_index:1,item:{id:"i1",type:"message"}},
    {type:"response.output_text.delta",item_id:"i0",output_index:0,content_index:0,delta:head},
    {type:"response.output_text.delta",item_id:"i1",output_index:1,content_index:0,delta:"unrelated"},
    {type:"response.output_text.delta",item_id:"i0",output_index:0,content_index:0,delta:tail}
  ]);
  const anthropic=events([
    {type:"content_block_start",index:0,content_block:{type:"text",text:""}},
    {type:"content_block_start",index:1,content_block:{type:"text",text:""}},
    {type:"content_block_delta",index:0,delta:{type:"text_delta",text:head}},
    {type:"content_block_delta",index:1,delta:{type:"text_delta",text:"unrelated"}},
    {type:"content_block_delta",index:0,delta:{type:"text_delta",text:tail}}
  ]);
  const benign=events([{metadata:{label:head,description:tail},choices:[{index:0,delta:{content:"independent result"},finish_reason:"stop"}]}]);
  const alias=events([{choices:[{index:0,delta:{reasoning_content:secret.slice(0,3)}}]},{choices:[{index:0,delta:{reasoning:secret.slice(3)},finish_reason:"stop"}]}]);
  const ambiguous=events([{choices:[{delta:{content:head}},{delta:{content:"separate"}}]},{choices:[{delta:{content:tail},finish_reason:"stop"}]}]);
  const escapedArgs=events([{choices:[{index:0,delta:{tool_calls:[{index:0,id:"nested-key",function:{name:"read",arguments:'{"'+secret.slice(0,17).replace(/-/g,"\\u002d")}}]}}]},{choices:[{index:0,delta:{tool_calls:[{index:0,function:{arguments:secret.slice(17).replace(/-/g,"\\u002d")+'":"value"}'}}]},finish_reason:"tool_calls"}]}]);
  const unidentifiedTools=events([
    {choices:[{index:0,delta:{tool_calls:[{id:"unknown-a",function:{name:"read",arguments:'{"path":"'+secret.slice(0,3)}}]}}]},
    {choices:[{index:0,delta:{tool_calls:[{id:"unknown-b",function:{arguments:"42"}}]}}]},
    {choices:[{index:0,delta:{tool_calls:[{id:"unknown-a",function:{arguments:secret.slice(3)+'"}'}}]},finish_reason:"tool_calls"}]}
  ]);
  const unidentifiedOutput=events([
    {type:"response.output_text.delta",output_index:0,content_index:0,delta:secret.slice(0,3)},
    {type:"response.output_text.delta",output_index:1,content_index:0,delta:"unrelated"},
    {type:"response.output_text.delta",item_id:"unknown-i0",content_index:0,delta:secret.slice(3)}
  ]);
  const jsonOutput=Buffer.from(JSON.stringify({output:[{type:"message",content:[{type:"output_text",text:head}]},{type:"message",content:[{type:"output_text",text:tail}]}],status:"completed"}));
  const untypedJson=Buffer.from(JSON.stringify({choices:[{message:{content:[secret.slice(0,3),secret.slice(3)]},finish_reason:"stop"}]}));
  const typedJson=Buffer.from(JSON.stringify({choices:[{message:{content:[{type:"text",text:secret.slice(0,3)},{type:"text",text:secret.slice(3)}]},finish_reason:"stop"}]}));
  const ordinaryAnthropic=Buffer.from(JSON.stringify({content:[{type:"text",text:"ordinary output"},{type:"tool_use",id:"x",name:"read",input:{path:"fixture"}}],stop_reason:"tool_use"}));
  const packets=[escapedKey,choices,tools,responses,anthropic,alias,escapedArgs,ambiguous,unidentifiedTools,unidentifiedOutput,jsonOutput,untypedJson,typedJson,ordinaryAnthropic,benign],apis=["openai-completions","openai-completions","openai-completions","openai-responses","anthropic-messages","openai-completions","openai-completions","openai-completions","openai-completions","openai-responses","openai-responses","openai-completions","openai-completions","anthropic-messages","openai-completions"];
  const endpoint=await upstream(t,packets.map(bytes=>({bytes})));
  const {store,session,root}=await privateSession(t),j=new ProviderRawJournal(store);t.after(async()=>{await j.close();await store.close();await rm(root,{recursive:true,force:true});});
  const scope=await j.prepare(session);assert(scope);
  const states:string[]=[];
  for(let i=0;i<packets.length;i++){
    const model={...resolveModel(cfg(endpoint.url),"p/m"),api:apis[i] as any};
    const m:InstanceType<typeof RequestMeter>=new RequestMeter(model,usageScope(session,scope),undefined,undefined,j);
    const res:Response=await m.send(endpoint.url,{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});
    assert.deepEqual(await bounded(res),packets[i]);
    m.rawFinish("completed");const r=await waitRead(j,"owner",session.id,m.requestId!);
    states.push(r.meta.state);
    if(i===packets.length-1&&r.meta.state==="complete")assert.deepEqual(Buffer.from(r.bodyBase64!,"base64"),packets[i]);
    if(i<packets.length-1&&r.meta.state==="credential_echo")assert.equal(r.bodyBase64,undefined);
  }
  assert.deepEqual(states,["credential_echo","credential_echo","credential_echo","credential_echo","credential_echo","credential_echo","credential_echo","incomplete","incomplete","incomplete","credential_echo","incomplete","credential_echo","complete","complete"]);
});


test("raw provider: stalled real scan worker cannot delay Engine output or completion; terminated worker fails metadata-only and next capture recovers", {timeout:30000},async t=>{
  const {Worker}=await import("node:worker_threads");
  const {RAW_SCAN_WORKER_SOURCE}=await import("../server/core/provider-raw-scanner");
  const first=body("prime scan"),second=body("你好, scan worker stalled.");
  const endpoint=await upstream(t,[{bytes:first},{bytes:second}]);
  const {store,session,root}=await privateSession(t);
  const engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;await store.put("config",cfg(endpoint.url));
  const journal=engine.rawResponses,scanner=(journal as any).scanner,entered=deferred(),gate=new Int32Array(new SharedArrayBuffer(4));
  let firstWorker:InstanceType<typeof Worker>|undefined;
  t.after(async()=>{Atomics.store(gate,0,1);Atomics.notify(gate,0);await engine.close();await store.close();await rm(root,{recursive:true,force:true});});
  // An actual worker thread waits on a shared latch before running the real
  // scanner. The product worker code itself has no test-mode bypass.
  const prefix='const pt=require("node:worker_threads");const original=pt.parentPort.on.bind(pt.parentPort);pt.parentPort.on=(event,fn)=>original(event,event==="message"?m=>{pt.parentPort.postMessage({fixtureWaiting:true});Atomics.wait(new Int32Array(pt.workerData),0,0);fn(m)}:fn);\n';
  t.mock.method(scanner,"workerFactory",()=>{
    if(firstWorker)return new Worker(RAW_SCAN_WORKER_SOURCE,{eval:true});
    const w=firstWorker=new Worker(prefix+RAW_SCAN_WORKER_SOURCE,{eval:true,workerData:gate.buffer});
    w.on("message",m=>{if(m.fixtureWaiting)entered.resolve();});
    return w;
  });
  const model=resolveModel(cfg(endpoint.url),"p/m"),direct=new Providers(),primeUses:RequestUsage[]=[];
  direct.rawResponses=journal;direct.onRequestUsage=async row=>{primeUses.push(row);};
  const scope=await journal.prepare(session);assert(scope);
  await captureChat(direct,model,session,scope);await entered.promise;assert(firstWorker!.threadId>0);
  const modelUsage:RequestUsage[]=[],sink=engine.providers.onRequestUsage!;
  engine.providers.onRequestUsage=async row=>{modelUsage.push(row);await sink(row);};
  const delta=deferred();let emitted="";
  engine.events.on("event",e=>{if(e.type==="text_delta"&&e.session===session.id){emitted+=String(e.data);delta.resolve();}});
  const running=engine.run(session.id,{role:"user",text:"fixture request while scanner is blocked"});
  await Promise.race([delta.promise,sleep(4000).then(()=>{throw Error("delta waited for scanner worker");})]);
  await Promise.race([running,sleep(4000).then(()=>{throw Error("completion waited for scanner worker");})]);
  assert(emitted.includes("你好"));assert(await store.session(session.id));await engine.providers.flushUsage();
  assert.equal(Atomics.load(gate,0),0,"actual worker remains blocked while Engine has completed");
  await firstWorker!.terminate();
  const failed=await waitRead(journal,"owner",session.id,primeUses[0].requestId!);
  assert.equal(failed.meta.state,"writer_failed");assert.equal(failed.bodyBase64,undefined);
  const retained=await waitRead(journal,"owner",session.id,modelUsage[0].requestId!);
  assert.equal(retained.meta.state,"complete");assert.deepEqual(Buffer.from(retained.bodyBase64!,"base64"),second);
});

test("raw provider: cannot verify private storage during write or read means no raw body; underlying dedicated SQLite row is metadata only", {timeout:20000},async t=>{
  const {store,session,root}=await privateSession(t),j=new ProviderRawJournal(store);t.after(async()=>{await j.close();await store.close();await rm(root,{recursive:true,force:true});});
  const scope=await j.prepare(session);assert(scope);
  const add=async(text:string)=>{const id=crypto.randomUUID(),c=j.begin(scope,id,"p","m","openai-completions",[]);assert(c);c.observe(Buffer.from(text));c.eof();c.finish("completed");return {id,r:await waitRead(j,"owner",session.id,id)};};
  const first=await add("synthetic verified private body");
  assert.equal(first.r.meta.state,"complete");
  // No change to the actual OS ACL: inject the exact verifier's denial.
  t.mock.method(j as any,"privateStorage",async()=>false);
  const denied=await add("synthetic never store unverified");
  assert.equal(denied.r.meta.state,"privacy_unverified");assert.equal(denied.r.bodyBase64,undefined);
  const db=await (j as any).db(),row=await db.get("SELECT body FROM raw_response WHERE id=?",[denied.id]);
  assert.equal(row?.body,null);
  const read=await j.read("owner",session.id,first.id);
  assert.equal(read?.meta.state,"privacy_unverified");assert.equal(read?.bodyBase64,undefined);
  await until(async()=>((await db.get("SELECT body FROM raw_response WHERE id=?",[first.id]))?.body===null));
});


test("raw provider: native completion ID index aliases, Responses terminal event fallback and Anthropic initial signatures cannot expose split credentials", {timeout:20000},async t=>{
  const {RequestMeter}=await import("../server/core/request-usage");
  const {bounded}=await import("../server/core/util");
  const a=secret.slice(0,3),b=secret.slice(3),done="data: [DONE]\r\n\r\n";
  const wire=(...values:unknown[])=>Buffer.from(values.map(frame).join("")+done);
  const changingIdSlot=wire(
    {choices:[{index:0,delta:{tool_calls:[{index:0,id:"same-native-id",function:{name:a,arguments:"{}"}}]}}]},
    {choices:[{index:0,delta:{tool_calls:[{index:1,id:"same-native-id",function:{name:b}}]},finish_reason:"tool_calls"}]}
  );
  const independentSlots=wire(
    {choices:[{index:0,delta:{tool_calls:[{index:0,id:"read-id",function:{name:"read",arguments:"{}"}}]}}]},
    {choices:[{index:0,delta:{tool_calls:[{index:1,id:"grep-id",function:{name:"grep",arguments:"{}"}}]},finish_reason:"tool_calls"}]}
  );
  function terminal(text1:string,text2:string,type?:string){
    return Buffer.from("event: response.completed\r\n"+frame({...(type!==undefined?{type}:{}),response:{id:"response",status:"completed",output:[
      {type:"message",content:[{type:"output_text",text:text1}]},{type:"message",content:[{type:"output_text",text:text2}]}
    ]}})+done);
  }
  function thinking(sig1:string,sig2:string){
    return wire({type:"content_block_start",index:0,content_block:{type:"thinking",thinking:"ordinary thinking",signature:sig1}},
      {type:"content_block_delta",index:0,delta:{type:"signature_delta",signature:sig2}},
      {type:"content_block_stop",index:0},{type:"message_stop"});
  }
  const packets=[changingIdSlot,independentSlots,terminal(a,b),terminal(a,b,""),terminal("ordinary"," answer",""),thinking(a,b),thinking("ordinary-signature","-continued")];
  const apis=["openai-completions","openai-completions","openai-responses","openai-responses","openai-responses","anthropic-messages","anthropic-messages"];
  const expected=["incomplete","complete","credential_echo","credential_echo","complete","credential_echo","complete"];
  const endpoint=await upstream(t,packets.map(bytes=>({bytes})));
  const {store,session,root}=await privateSession(t),j=new ProviderRawJournal(store);t.after(async()=>{await j.close();await store.close();await rm(root,{recursive:true,force:true});});
  const scope=await j.prepare(session);assert(scope);
  const states:string[]=[];
  for(let i=0;i<packets.length;i++){
    const model={...resolveModel(cfg(endpoint.url),"p/m"),api:apis[i] as any};
    const meter:InstanceType<typeof RequestMeter>=new RequestMeter(model,usageScope(session,scope),undefined,undefined,j);
    const response:Response=await meter.send(endpoint.url,{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});
    assert.deepEqual(await bounded(response),packets[i]);meter.rawFinish("completed");
    const r=await waitRead(j,"owner",session.id,meter.requestId!);states.push(r.meta.state);
    if(expected[i]==="complete"&&r.meta.state==="complete")assert.deepEqual(Buffer.from(r.bodyBase64!,"base64"),packets[i]);
    if(r.meta.state!=="complete")assert.equal(r.bodyBase64,undefined);
  }
  assert.deepEqual(states,expected);
});


test("combined protocol recovery and raw diagnostics: original malformed wire retained privately, one real correction only, no pseudo execution or ordinary-history leak", {timeout:30000},async t=>{
  const marker="combined-private-protocol-fixture";
  const pseudo='<thinking>internal '+marker+'</thinking>\n[Called tool read with '+JSON.stringify({path:"/synthetic/"+marker})+']';
  const original=body(pseudo);
  const corrected=Buffer.from(frame({choices:[{delta:{tool_calls:[{index:0,id:"combined-real-ask",type:"function",function:{name:"task_ask_user",arguments:'{"question":"Real fixture clarification?"}'}}]},finish_reason:"tool_calls"}]})+"data: [DONE]\r\n\r\n");
  const endpoint=await upstream(t,[{bytes:original},{bytes:corrected}]);
  const {store,root}=await privateSession(t);
  const engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;await store.put("config",cfg(endpoint.url));
  t.after(async()=>{await engine.close();await store.close();await rm(root,{recursive:true,force:true});});
  const bot=await engine.employee.create({name:"Combined diagnostic fixture",cwd:root},"owner"),employee=await engine.employee.for(bot.id);
  const id="combined-repair-task",session=await store.newSession({ownerId:"owner",employeeId:bot.id,taskId:id,asyncCoordinator:true,cwd:root,scene:"computer"});
  await employee.update(s=>{s.tasks.push({id,text:"Ask the fixture clarification",status:"running",profile:"lightweight",cwd:root,createdAt:Date.now(),owner:{token:"",name:"owner"},creatorId:"owner",workSession:session.id});});
  const uses:RequestUsage[]=[],sink=engine.providers.onRequestUsage!;engine.providers.onRequestUsage=async row=>{uses.push(row);await sink(row);};
  employee.busy.set(id,{computer:false,session:session.id});
  await employee.run((await employee.findTask(id))!);await engine.providers.flushUsage();
  assert.equal(endpoint.requests.length,2,"only original POST and one real protocol correction");
  assert(JSON.stringify(endpoint.requests[1].messages?.at(-1)||endpoint.requests[1].input?.at(-1)||"").includes("PROTOCOL_OUTPUT_REPAIR"));
  const messages=await store.messages(session.id);
  assert.equal(messages.filter(m=>m.role==="tool"&&m.callId==="combined-real-ask").length,1);
  assert(!messages.some(m=>m.text?.includes(marker)||m.thinking?.includes(marker)||m.calls?.some(c=>c.name==="read")),"no fabricated tool execution or pseudo-marker in ordinary history");
  assert.equal(uses.length,2);
  const a=await waitRead(engine.rawResponses,"owner",session.id,uses[0].requestId!);
  const b=await waitRead(engine.rawResponses,"owner",session.id,uses[1].requestId!);
  assert.equal(a.meta.outcome,"failed");assert.equal(a.meta.state,"complete");assert(a.meta.eof);
  assert.equal(a.meta.counts.wireFinish,"stop");assert((a.meta.counts.textChars||0)>0);assert(!a.meta.counts.formalCalls);
  assert.deepEqual(Buffer.from(a.bodyBase64!,"base64"),original);
  assert.equal(b.meta.outcome,"completed");assert.equal(b.meta.counts.formalCalls,1);
  assert.deepEqual(Buffer.from(b.bodyBase64!,"base64"),corrected);
  assert(!JSON.stringify(uses).includes(marker),"ordinary usage receipts exclude raw content");
  assert(await store.object("protocol-repair-budget-v1",session.id),"genuine repair budget persisted");
  await store.clearSessionHistory(session.id);
  assert.equal(await store.object("protocol-repair-budget-v1",session.id),undefined,"clear removes protocol budget");
  assert(await store.object("provider-raw-session-epoch-v1",session.id),"clear rotates independent raw epoch");
  assert.equal(await engine.rawResponses.read("owner",session.id,uses[0].requestId!),undefined);
  assert.equal(await engine.rawResponses.read("owner",session.id,uses[1].requestId!),undefined);
  await store.deleteSession(session.id);
  assert.equal(await store.object("provider-raw-session-epoch-v1",session.id),undefined,"delete removes raw epoch");
});
