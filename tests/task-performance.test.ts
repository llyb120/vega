import { test } from "node:test";
import assert from "node:assert/strict";
import { Store, type Session } from "../server/core/store";
import type { Task } from "../server/core/employee";
import { readTaskPerformance, performanceTaskFence } from "../server/core/task-performance";
import { reportFrame, deliveryFinalNoticeId } from "../server/core/delivery-versions";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, toNodeListener } from "h3";
import { initialize, createShutdownLifecycle } from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import { Catalog } from "../server/core/catalog";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { HeadlessBrowser } from "../server/core/headless";

test("current-frame numeric diagnostics preserve real parallel work, exact receipt bounds, and no raw content", async()=>{
  const store=await Store.open(":memory:");
  const b=Date.now()-5000,employee="bot-fixture",owner="owner-fixture",taskId="task-fixture";
  const make=async(input:Partial<Session>,at:number)=>{
    const session=await store.newSession({cwd:tmpdir(),ownerId:owner,employeeId:employee,...input});
    session.createdAt=at;await store.saveSession(session);return session;
  };
  try{
    const root=await make({taskId,asyncCoordinator:true},b);
    const task={id:taskId,text:"SECRET_TASK_BODY",status:"done",createdAt:b,finishedAt:b+1400,cwd:"/secret/cwd",
      owner:{token:"SECRET_OWNER_TOKEN"},workSession:root.id,cycleBoundarySeq:1,cycleBoundaryAt:b+100} as unknown as Task;
    await store.append(root.id,{role:"assistant",at:b+50,text:"SECRET_RETIRED",model:"SECRET_MODEL",diagnostics:{attempts:90,modelElapsedMs:9000}});
    const dispatch=await store.append(root.id,{role:"assistant",at:b+400,model:"SECRET_MODEL",thinking:"SECRET_THINKING",
      diagnostics:{attempts:2,modelElapsedMs:120,retryLatencyMs:20,emptyRetries:1},
      calls:[{id:"d1",name:"delegate",arguments:{task:"SECRET_DELEGATE"}},{id:"d2",name:"delegate",arguments:{task:"SECRET_DELEGATE"}}]});
    const phase=(id:string)=>({id:"work-"+id,phase:{name:"browser_agent" as const,seq:dispatch.seq!,callId:id},readOnly:true,coverage:false});
    for(const id of ["d1","d2"])await store.append(root.id,{role:"tool",at:b+430,name:"delegate",callId:id,phaseWork:phase(id),text:"SECRET_RECEIPT"});
    for(const [id,offset,ms] of [["d1",450,600],["d2",460,700]] as const){
      const child=await make({taskId,stageSource:root.id,phaseParent:root.id,phaseRole:"browser_agent",asyncCoordinator:true,
        phaseRuns:[{seq:dispatch.seq!,callId:id,startedAt:b+offset,startMsgSeq:1}]},b+offset);
      await store.append(child.id,{role:"assistant",at:b+(id==="d1"?1100:1170),model:"SECRET_CHILD_MODEL",text:"SECRET_CHILD",diagnostics:{attempts:1,modelElapsedMs:ms},
        calls:[{id:"read-"+id,name:"browser_view",arguments:{secret:"SECRET_ARGS"}}]});
      await store.append(child.id,{role:"tool",at:b+(id==="d1"?1180:1190),callId:"read-"+id,name:"browser_view",error:id==="d2",text:"SECRET_BROWSER_VALUE"});
      await store.append(root.id,{role:"user",at:b+1200,phaseWork:{...phase(id),stage:child.id,queueMs:10,runMs:740},text:"SECRET_EVENT"});
      await store.recordTokenUsage({at:b+600,userId:owner,employee,task:taskId,session:child.id,
        requestId:"request-"+id,model:"SECRET_MODEL",modelId:"SECRET_MODEL",outcome:"completed",usageComplete:true,
        input:10,output:2,cacheRead:7,cacheWrite:1,total:20});
    }
    // A foreign/forged child with the same title/root never expands authority.
    const foreign=await make({taskId,ownerId:"another-owner",stageSource:root.id,phaseParent:root.id,phaseRole:"browser_agent",
      phaseRuns:[{seq:dispatch.seq!,callId:"d1",startedAt:b+450,startMsgSeq:1}]},b+450);
    await store.append(foreign.id,{role:"assistant",at:b+900,model:"SECRET_FOREIGN",diagnostics:{attempts:99,modelElapsedMs:99999}});
    await store.append(root.id,{role:"assistant",at:b+1300,model:"SECRET_MODEL",diagnostics:{attempts:1,modelElapsedMs:50},
      calls:[{id:"end",name:"task_complete",arguments:{summary:"SECRET_SUMMARY"}}]});
    await store.append(root.id,{role:"tool",at:b+1350,name:"task_complete",callId:"end",text:"SECRET_FINAL_RECEIPT"});
    for(const [session,at] of [[root.id,b+50],[foreign.id,b+900]] as const)
      await store.recordTokenUsage({at,userId:owner,employee,task:taskId,session,requestId:"other-"+session,
        model:"SECRET_MODEL",modelId:"SECRET_MODEL",outcome:"completed",usageComplete:true,input:9999,output:0,cacheRead:0,cacheWrite:0,total:9999});
    await store.recordTokenUsage({at:b+300,userId:owner,employee,task:taskId,session:root.id,requestId:"missing",
      model:"SECRET_MODEL",modelId:"SECRET_MODEL",outcome:"failed",usageComplete:false});
    await store.insertEmployeeRun(employee,taskId,JSON.stringify({taskId,session:root.id,at:b+150,ended:b+1400,notes:[{text:"SECRET_NOTE"}]}));
    const chat=await make({},b);
    const version={id:"dv-fixture",number:1,status:"host_checked" as const,at:b+1340,chars:3,revisionFamily:reportFrame(employee,task)};
    task.deliveryVersions=[version];
    const noticeId=deliveryFinalNoticeId(employee,task,undefined,version.revisionFamily);
    await store.append(chat.id,{role:"assistant",at:b+1410,taskNoticeId:noticeId,topicTaskId:taskId,delivery:true,conclusion:"success",deliveryVersion:version,text:"SECRET_NOTICE"});
    const before=await store.one("SELECT COUNT(*) AS n FROM messages");
    const result=await readTaskPerformance(store,employee,owner,task,{id:owner,chatSession:chat.id},b+2000);
    assert.equal(result.taskWallMs,1400);assert.equal(result.taskWallFinal,true);
    assert.equal(result.model?.recordedRounds,4);
    assert.equal(result.model?.modelWindowCumulativeMs,1470,"parallel cumulative work can exceed wall");
    assert.equal(result.model?.recordedAttempts,5);
    assert.equal(result.model?.modelWindowUnionMs,null,"old row timestamps are not exact model intervals");
    assert.equal(result.experts?.acceptedDispatches,2);assert.equal(result.experts?.measuredRuns,2);
    assert.equal(result.experts?.queueCumulativeMs,20);assert.equal(result.experts?.runCumulativeMs,1480);
    assert.equal(result.experts?.parallelUnionMs,null);
    assert.equal(result.tools?.matchedBatchWallUpperBoundMs,170,"overlapping child batch windows are unioned, not summed");
    assert.equal(result.tools?.completionWallUpperBoundMs,50);assert.equal(result.tools?.errorReceipts,1);
    assert.deepEqual(result.usage?.knownTokens,{input:20,output:4,cacheRead:14,cacheWrite:2,total:40});
    assert.equal(result.usage?.recordedRequests,3);assert.equal(result.usage?.completeUsageRequests,2);
    assert.equal(result.run?.creationToFirstRecordedRunMs,150);assert.equal(result.run?.recordedWindowUnionMs,1250);
    assert.deepEqual(result.notice,{currentRecordAt:b+1410,kind:"created",afterTaskFinishedMs:10,clientDeliveryMs:null});
    assert.doesNotMatch(JSON.stringify(result),/SECRET|another-owner|request-d1|dv-fixture|work-d1/);
    assert.deepEqual(await store.one("SELECT COUNT(*) AS n FROM messages"),before);
    assert.equal((await readTaskPerformance(store,employee,owner,task,{id:"other",chatSession:chat.id},b+2000)).notice,null);
    // Retirement while the aggregate is reading never returns earlier-frame counts.
    const rows=store.performanceRows.bind(store);
    store.performanceRows=async(...args:Parameters<Store["performanceRows"]>)=>{
      const value=await rows(...args);
      await store.save("retired-session-context",root.id,{generation:"cut",whole:true,ids:[],sources:[]});
      return value;
    };
    const raced=await readTaskPerformance(store,employee,owner,task,{id:owner},b+2000);
    assert.equal(raced.state,"unavailable");assert.equal(raced.model,null);
    store.performanceRows=rows;
    await store.save("retired-session-context",root.id,{generation:"cut",whole:true,ids:[],sources:[]});
    const retired=await readTaskPerformance(store,employee,owner,task,{id:owner},b+2000);
    assert.equal(retired.state,"unavailable");assert.equal(retired.model,null);assert.equal(retired.usage,null);
  }finally{await store.close();}
});

test("optional SQL tool categories are fixed enums and do not select original action, query, code or URL",async()=>{
  const store=await Store.open(":memory:");
  try{
    const session=await store.newSession({ownerId:"fixture"});
    const row=await store.append(session.id,{role:"assistant",at:Date.now(),calls:[
      {id:"one",name:"browser_tabs",arguments:{action:"open",query:"  \t\n\u3000\u00a0\v\f",url:"PRIVATE_URL"}},
      {id:"two",name:"browser_tabs",arguments:{action:"goto",query:"PRIVATE_QUERY"}},
      {id:"three",name:"browser_tabs",arguments:{action:"OPEN"}},
      {id:"four",name:"browser_tabs",arguments:{action:"PRIVATE_ACTION"}},
      {id:"five",name:"browser_view",arguments:{query:{"not":"PRIVATE_OBJECT"}}},
      {id:"six",name:"task_brief",arguments:{op:"evidence",query:"PRIVATE_EVIDENCE"}},
      {id:"seven",name:"browser_eval",arguments:{code:"PRIVATE_CODE"}},
      {id:"eight",name:"browser_view",arguments:{query:"PRIVATE_NEEDLE"}}
    ]});
    const ordinary=await store.performanceRows(session.id,0,row.seq!,1) as any[];
    const optIn=await store.performanceRows(session.id,0,row.seq!,1,true) as any[];
    assert.equal(ordinary[0].call0category,undefined);
    assert.deepEqual(Array.from({length:8},(_,i)=>optIn[0]["call"+i+"category"]),
      ["tabs_open","tabs_goto_query_supplied","tabs_other","tabs_other","view_other","brief_evidence",null,"view_query_supplied"]);
    assert.doesNotMatch(JSON.stringify(optIn),/PRIVATE_/);
  }finally{await store.close();}
});

test("real Engine task aggregate is authorized for its non-admin operator and shared readonly audience, not outsiders", {timeout:30000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-task-performance-"));
  const app=createApp().use(authMiddleware).use("/api",apiHandler);
  const server=createServer(toNodeListener(app));await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  const origin="http://127.0.0.1:"+(server.address() as AddressInfo).port;
  const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"test.db"),VEGA_TOKEN:"fixture-setup-token",VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
  const previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  let shutdown:(()=>Promise<void>)|undefined;
  t.after(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve()));await shutdown?.();
    for(const [k,v] of previous)if(v===undefined)delete process.env[k];else process.env[k]=v;await rm(dir,{recursive:true,force:true});});
  t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
  t.mock.method(ChromeBridge.prototype,"start",async()=>{});
  t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
  const instance=await initialize("",""),{engine,store,auth}=instance;engine.employee.closed=true;
  shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
  await store.put("config",{scenes:{lightweight:["fixture/model"]},provider:{fixture:{api:"openai-completions",baseURL:origin,models:{model:{limit:{context:128000,output:8192}}}}}});
  const password="fixture-password-0123";
  let headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
  const post=async(path:string,body:object,expected=200)=>{
    const response=await fetch(origin+"/api"+path,{headers,method:"POST",body:JSON.stringify(body)});
    const json=await response.json() as any;assert.equal(response.status,expected,path+" "+JSON.stringify(json).slice(0,300));
    if(path==="/auth/setup"||path==="/auth/login")headers={...headers,Cookie:response.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":json.csrfToken};
    return json;
  };
  const get=async(path:string,expected=200)=>{
    const response=await fetch(origin+"/api"+path,{headers});const json=await response.json() as any;
    assert.equal(response.status,expected,path+" "+JSON.stringify(json).slice(0,300));return json;
  };
  await post("/auth/setup",{setupToken:env.VEGA_TOKEN,username:"admin",password});
  const [operator,reader,outsider]=await Promise.all([
    auth.add({username:"perfoperator",role:"operator",password}),
    auth.add({username:"perfreader",role:"viewer",password}),
    auth.add({username:"perfoutsider",role:"operator",password})]);
  const login=async(username:string)=>{headers={Origin:origin,"Content-Type":"application/json"};await post("/auth/login",{username,password});return headers;};
  let ownerHeaders=await login("perfoperator");
  const bot=await engine.employee.create({name:"Aggregate fixture",cwd:dir},operator.id,{actor:operator,mode:"create"});
  const employee=await engine.employee.for(bot.id),base="/employees/"+bot.id;
  const job=await post(base,{action:"add",kind:"todo",text:"Explain a simple fixture without external access",cwd:dir,workKind:"general"});
  const taskId=job.id||job.task?.id;
  assert.ok(taskId,"task creation returns exact ID");
  let calls=0;
  engine.providers.chat=async()=>{calls++;return {role:"assistant",text:"",model:"fixture/model",
    calls:[{id:"done",name:"task_complete",arguments:{summary:"Synthetic result",evidence:"No external action required",deliverableRefs:[],
      coverage:[{id:"unregistered",claim:"Synthetic result"},{id:"malformed",claim:123},{id:"no-claim"}]}}]};};
  await employee.update(s=>{employee.task(s,taskId).status="running";});
  const task=(await employee.findTask(taskId))!;
  employee.busy.set(task.id,{computer:false,session:""});await employee.run(task);
  assert.equal(calls,1);
  const path=base+"/tasks/"+taskId+"/performance";
  const own=await get(path);
  assert.equal(own.taskWallFinal,true);assert.equal(own.model.recordedRounds,1);assert.equal(own.model.recordedAttempts,1);
  assert.equal(own.tools.completionProposed,1);assert.equal(own.tools.completionMatched,1);
  assert.equal(own.completionAssociations.matchStatus,"matched");
  assert.deepEqual(own.completionAssociations.currentFrame,{savedCompletionCalls:1,countedCalls:1,
    fieldCounts:{coverageItems:3,claimFields:2,nonemptyStringClaimFields:1},complete:true});
  assert.deepEqual(own.completionAssociations.matchedSubmission,{coverageItems:3,claimFields:2,nonemptyStringClaimFields:1});
  assert.deepEqual(own.completionAssociations.frozenVersion,{claimCount:0,pairedClaimCount:0});
  assert.equal(own.completionAssociations.citationDiagnostics,undefined);
  const ordinaryRead=store.performanceRows.bind(store);
  const projections:boolean[]=[];
  store.performanceRows=async(...args:Parameters<Store["performanceRows"]>)=>{projections.push(args[4]===true);return ordinaryRead(...args);};
  try{
    const ordinary=await get(path);
    assert.equal(ordinary.toolDiagnostics,undefined);
    assert.deepEqual(projections,[false],"default endpoint performs no optional SQL projection");
    projections.length=0;
    const detailed=await get(path+"?toolDiagnostics=1");
    assert.deepEqual(projections,[true,true],"opt-in verifies the exact closed projection twice; default still reads once");
    assert.equal(detailed.toolDiagnostics.receiptOutcome,"recorded_flags_only");
    assert.deepEqual(detailed.toolDiagnostics.byRole.main.families.task_complete,
      {proposed:1,matchedReceipts:1,errorReceipts:0,hostRejectedReceipts:0});
    assert.equal(detailed.toolDiagnostics.byRole.main.singleCallBatches,1);
    assert.doesNotMatch(JSON.stringify(detailed.toolDiagnostics),/fixture\/model|Synthetic result|No external action/);
    assert.equal(calls,1);
  }finally{store.performanceRows=ordinaryRead;}
  await get(path+"?toolDiagnostics=0",400);
  await get(path+"?toolDiagnostics=1&associationDiagnostics=1",400);
  for(const failureAt of [1,2]){
    const original=store.performanceRows.bind(store);let attempts=0;
    store.performanceRows=async(...args:Parameters<Store["performanceRows"]>)=>{
      if(args[4]&&++attempts===failureAt)throw Error("fixture optional projection unavailable");
      return original(...args);
    };
    try{
      const fallback=await get(path+"?toolDiagnostics=1");
      assert.equal(fallback.toolDiagnostics,null);
      assert.deepEqual(fallback.model,own.model);
      assert.deepEqual(fallback.tools,own.tools);
      assert.equal(calls,1);
    }finally{store.performanceRows=original;}
  }
  // Owner can lose diagnostic privilege without losing ordinary access,
  // while the opt-in SQL is already in flight.
  let detailEntered!:()=>void,detailRelease!:()=>void;
  const detailStarted=new Promise<void>(r=>{detailEntered=r;}),detailHeld=new Promise<void>(r=>{detailRelease=r;});
  const baseProjection=store.performanceRows.bind(store);
  store.performanceRows=async(...args:Parameters<Store["performanceRows"]>)=>{
    if(args[4]){detailEntered();await detailHeld;}
    return baseProjection(...args);
  };
  const runningDetail=fetch(origin+"/api"+path+"?toolDiagnostics=1",{headers:ownerHeaders});
  await detailStarted;
  try{await store.run("UPDATE web_users SET role='viewer' WHERE id=?",operator.id);}
  finally{detailRelease();store.performanceRows=baseProjection;}
  const deniedDetail=await runningDetail;assert.equal(deniedDetail.status,200);
  assert.equal((await deniedDetail.json() as any).toolDiagnostics,null);
  await store.run("UPDATE web_users SET role='operator' WHERE id=?",operator.id);
  ownerHeaders=await login("perfoperator");
  const optIn=await get(path+"?associationDiagnostics=1");
  assert.deepEqual(optIn.completionAssociations.citationDiagnostics,[]);
  await get(path+"?associationDiagnostics=0",400);
  await get(path+"?associationDiagnostics=1&session=forged",400);
  await auth.update(operator.id,{role:"viewer"});
  await login("perfoperator");
  const demoted=await get(path+"?associationDiagnostics=1");
  assert.equal((await get(path+"?toolDiagnostics=1")).toolDiagnostics,null,"owner viewer downgrade withholds optional tool detail");
  assert.equal(demoted.completionAssociations.citationDiagnostics,null,"owner viewer downgrade must remove raw-derived diagnostic authority");
  await auth.update(operator.id,{role:"operator"});
  ownerHeaders=await login("perfoperator");
  // The final diagnostics root watermark read occurs after the saved
  // association was computed. Permit its own final authorization, then
  // downgrade before the route's subsequent authorization for response.
  const rootId=(await employee.findTask(taskId))!.workSession;
  const savedLast=store.lastSeq.bind(store),savedUser=auth.user.bind(auth);
  let afterDiagnostic=false,checks=0,downgraded=false;
  store.lastSeq=async(...args:Parameters<typeof savedLast>)=>{
    const result=await savedLast(...args);
    if(args[0]===rootId)afterDiagnostic=true;
    return result;
  };
  auth.user=async(...args:Parameters<typeof savedUser>)=>{
    if(afterDiagnostic&&args[0]===operator.id&&++checks===2){
      await store.run("UPDATE web_users SET role='viewer' WHERE id=?",operator.id);downgraded=true;
    }
    return savedUser(...args);
  };
  try{
    const late=await get(path+"?associationDiagnostics=1");
    assert.equal(downgraded,true);
    assert.equal(late.completionAssociations.citationDiagnostics,null);
  }finally{
    store.lastSeq=savedLast;auth.user=savedUser;
    await store.run("UPDATE web_users SET role='operator' WHERE id=?",operator.id);
  }

  assert.equal(own.usage,null,"mock provider has no transport receipt");
  assert.doesNotMatch(JSON.stringify(own),/fixture\/model|Synthetic result|No external action/);
  assert.equal((await get(base+"/tasks/"+taskId)).performance,undefined,"detail does not automatically run or embed diagnostics");
  await post(base+"/sharing",{userId:reader.id,access:"read"});
  const readerHeaders=await login("perfreader");
  const shared=await get(path);assert.deepEqual(shared.model,own.model);assert.equal(shared.notice,null);
  const sharedDiagnostics=await get(path+"?associationDiagnostics=1");
  assert.equal(sharedDiagnostics.completionAssociations.citationDiagnostics,null,"ordinary share must not access submission diagnostics");
  assert.equal((await get(path+"?toolDiagnostics=1")).toolDiagnostics,null,"ordinary share must not access tool diagnostics");
  await get(path+"?session=forged",400);
  assert.equal(calls,1,"read-only aggregate never executes a model");
  await get(path+"/raw",403);
  // The HTTP request begins with valid sharing and is parked during the
  // read. Revocation before return must suppress the already computed data.
  let entered!:()=>void,release!:()=>void;
  const waiting=new Promise<void>(resolve=>{entered=resolve;}),blocked=new Promise<void>(resolve=>{release=resolve;});
  const performanceRows=store.performanceRows.bind(store);
  store.performanceRows=async(...args:Parameters<Store["performanceRows"]>)=>{entered();await blocked;return performanceRows(...args);};
  const inFlight=fetch(origin+"/api"+path+"?associationDiagnostics=1",{headers:readerHeaders});
  await waiting;
  headers=ownerHeaders;
  try{await post(base+"/sharing",{userId:reader.id,access:"revoked"});}finally{release();store.performanceRows=performanceRows;}
  assert.equal((await inFlight).status,404);
  await post(base+"/sharing",{userId:reader.id,access:"read"});
  headers=ownerHeaders;
  await employee.updateTask(taskId,t=>{t.deliveryVersions!.at(-1)!.ownerOnly=operator.id;});
  await login("perfreader");await get(path,404);
  headers=ownerHeaders;await employee.updateTask(taskId,t=>{delete t.deliveryVersions!.at(-1)!.ownerOnly;});
  await login("perfoutsider");await get(path,404);await get(path+"?toolDiagnostics=1",404);
  headers=ownerHeaders;
  await post(base+"/sharing",{userId:reader.id,access:"revoked"});
  await login("perfreader");await get(path,404);
  headers=ownerHeaders;await get(base+"/tasks/foreign-task/performance",404);
  const otherBot=await engine.employee.create({name:"Foreign Bot fixture",cwd:dir},outsider.id,{actor:outsider,mode:"create"});
  const other=await engine.employee.for(otherBot.id);
  const otherTask=await other.execute("",{action:"add",kind:"todo",text:"Other private task",cwd:dir},undefined,undefined,[],undefined,{origin:"ui",actorId:outsider.id});
  await get(base+"/tasks/"+otherTask.value.id+"/performance",404);
  const done=(await employee.findTask(taskId))!,fence=performanceTaskFence(done,operator.id);
  // The same signed digest in two matching tool results is ambiguous, not
  // a license to select whichever optional arguments look more complete.
  const receipt=(await store.messages(done.workSession!)).find(r=>r.role==="tool"&&r.name==="task_complete");
  assert.ok(receipt?.text);
  const archive=await store.append(done.workSession!,{role:"tool",name:"task_complete",callId:"compacted-receipt",
    text:JSON.stringify({...JSON.parse(receipt.text),archivePath:"private/archive.json",truncated:true}),at:done.finishedAt-1});
  assert.equal(await store.performanceCompletionDigestMatch(done.workSession!,archive.seq!,"compacted-receipt",JSON.parse(receipt.text).hostAcceptance.digest),"unavailable");
  const uncertain=await get(path+"?associationDiagnostics=1");
  assert.equal(uncertain.completionAssociations.matchStatus,"unavailable");
  assert.equal(uncertain.completionAssociations.matchedSubmission,null);
  assert.equal(uncertain.completionAssociations.citationDiagnostics,null);
  assert.equal((await get(path+"?toolDiagnostics=1")).toolDiagnostics,null,"unavailable final digest withholds tool detail");
  assert.deepEqual(uncertain.completionAssociations.frozenVersion,{claimCount:0,pairedClaimCount:0});
  await store.append(done.workSession!,{role:"tool",name:"task_complete",callId:receipt.callId,text:receipt.text,at:done.finishedAt-1});
  const duplicate=await get(path+"?associationDiagnostics=1");
  assert.equal(duplicate.completionAssociations.matchStatus,"ambiguous");
  assert.equal(duplicate.completionAssociations.matchedSubmission,null);
  assert.equal(duplicate.completionAssociations.citationDiagnostics,null);
  assert.equal((await get(path+"?toolDiagnostics=1")).toolDiagnostics,null,"ambiguous completion withholds tool detail");
  assert.deepEqual(duplicate.completionAssociations.frozenVersion,{claimCount:0,pairedClaimCount:0});

  await employee.updateTask(taskId,t=>{t.revision=(t.revision||0)+1;});
  assert.notEqual(performanceTaskFence((await employee.findTask(taskId))!,operator.id),fence);
  const stale=await get(path+"?associationDiagnostics=1");
  assert.equal(stale.completionAssociations.matchStatus,"no_current_frozen_version");
  assert.equal(stale.completionAssociations.citationDiagnostics,null);
  assert.equal((await get(path+"?toolDiagnostics=1")).toolDiagnostics,null,"stale frozen version withholds tool detail");
  assert.equal(calls,1);

  // Real locally scripted Engine browser expert: exact recorded same-frame
  // child batches, no actual network/navigation or model request. The
  // optional HTTP response must classify only fixed enums, never payloads.
  headers=ownerHeaders;
  await store.put("config",{scenes:{lightweight:["fixture/model"],computer:["fixture/vision"]},
    provider:{fixture:{api:"openai-completions",baseURL:origin,models:{
      model:{limit:{context:128000,output:8192}},vision:{modalities:{input:["text","image"]},limit:{context:128000,output:8192}}}}}});
  const browserJob=await post(base,{action:"add",kind:"todo",text:"Read two local fixture observations",cwd:dir,workKind:"general"});
  const browserTask=browserJob.id||browserJob.task?.id;
  let parentTurns=0,childTurns=0,executed=0;
  (engine as any).chromeFor=async()=>({execute:async(_owner:string,_cwd:string,a:any)=>{
    executed++;
    if(a.operation==="browser_eval")return {ok:true,tab:"private-tab",value:"PRIVATE_JS_RESULT"};
    return {tab:"private-tab",snapshotId:"PRIVATE_SNAPSHOT",url:"https://private.invalid/PRIVATE_URL",text:"PRIVATE_TEXT"};
  }});
  engine.providers.chat=async(model,_system,rows)=>{
    if(model.selection==="fixture/model"){
      if(++parentTurns===1)return {role:"assistant",calls:[{id:"private-dispatch",name:"delegate",arguments:{scene:"computer",scope:"fixture",task:"Read the synthetic page"}}]};
      assert.equal(parentTurns,2);
      const row=rows.findLast(r=>r.role==="user"&&r.phaseWork?.stage)!;
      assert.ok(row?.phaseWork?.stage);
      return {role:"assistant",calls:[{id:"final",name:"task_complete",arguments:{summary:"Fixture observations read",evidence:row.phaseWork.stage+"#"+row.phaseObservation,deliverableRefs:[]}}]};
    }
    if(++childTurns===1)return {role:"assistant",calls:[
      {id:"private-open",name:"browser_tabs",arguments:{action:"open",url:"https://private.invalid/PRIVATE_URL",query:"PRIVATE_KEYWORD"}},
      {id:"private-view",name:"browser_view",arguments:{tab:"private-tab",query:"PRIVATE_SECOND_QUERY",scope:"all",screenshot:false}}]};
    if(childTurns===2)return {role:"assistant",calls:[{id:"private-eval",name:"browser_eval",arguments:{tab:"private-tab",code:"return 'PRIVATE_CODE'"}}]};
    assert.equal(childTurns,3);
    return {role:"assistant",text:"Local fixture read successfully."};
  };
  await employee.update(s=>{employee.task(s,browserTask).status="running";});
  const bt=(await employee.findTask(browserTask))!;
  employee.busy.set(bt.id,{computer:false,session:""});await employee.run(bt);
  const bd=(await employee.findTask(browserTask))!;
  assert.equal(bd.status,"done",bd.waiting||bd.result);
  const bpath=base+"/tasks/"+browserTask+"/performance";
  const bdDetail=await get(bpath+"?toolDiagnostics=1");
  const counts=bdDetail.toolDiagnostics.byRole.browser;
  assert.equal(counts.singleCallBatches,1);assert.equal(counts.multiCallBatches,1);
  assert.equal(counts.matchedBatches,2);assert.equal(counts.proposed,3);assert.equal(counts.matchedReceipts,3);
  assert.equal(counts.errorReceipts,0);
  for(const kind of ["tabs_open_query_supplied","view_query_supplied","browser_eval"])assert.deepEqual(counts.families[kind],
    {proposed:1,matchedReceipts:1,errorReceipts:0,hostRejectedReceipts:0});
  assert.equal(employee.busy.has(browserTask),false);
  assert.doesNotMatch(JSON.stringify(bdDetail.toolDiagnostics),/PRIVATE_|private-dispatch|private-eval|private-tab|private\.invalid|fixture\/vision/);
  await post(base+"/sharing",{userId:reader.id,access:"read"});
  await login("perfreader");
  assert.equal((await get(bpath+"?toolDiagnostics=1")).toolDiagnostics,null);
  headers=ownerHeaders;
  await post(base+"/sharing",{userId:reader.id,access:"revoked"});
  assert.equal(parentTurns,2);assert.equal(childTurns,3);assert.equal(executed,3);
  // An actual scope revocation during the optional read must return no detail.
  const stage=(await store.sessionsByStageSource(bd.workSession!)).find(s=>s.phaseRole==="browser_agent")!;
  const storedChildRows=await store.messages(stage.id);
  const dataRow=storedChildRows.find(r=>r.role==="tool"&&r.name==="browser_eval")!;
  assert(dataRow);
  try{
    await store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify({...dataRow,privateResultRef:"PRIVATE_REFERENCE"}),stage.id,dataRow.seq);
    const guarded=await get(bpath+"?toolDiagnostics=1");
    assert.equal(guarded.toolDiagnostics,null,"private receipt prevents optional breakdown rather than leaking a protected count");
  } finally {await store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify(dataRow),stage.id,dataRow.seq);}
  // Mutate a previously read row in place without advancing lastSeq.
  // The optional projection digest must prevent an obsolete result.
  const beforeRead=store.performanceRows.bind(store);let editedAfterRead=false;
  store.performanceRows=async(...args:Parameters<Store["performanceRows"]>)=>{
    const result=await beforeRead(...args);
    if(args[0]===stage.id&&args[4]&&!editedAfterRead){
      editedAfterRead=true;
      await store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify({...dataRow,privateResultRef:"PRIVATE_AFTER_READ"}),stage.id,dataRow.seq);
    }
    return result;
  };
  try{
    const changed=await get(bpath+"?toolDiagnostics=1");
    assert.equal(editedAfterRead,true);
    assert.equal(changed.toolDiagnostics,null,"same-sequence protected flag mutation withholds the already computed detail");
  }finally{
    store.performanceRows=beforeRead;
    await store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify(dataRow),stage.id,dataRow.seq);
  }
  try{
    const malformed={...dataRow,at:undefined};
    await store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify(malformed),stage.id,dataRow.seq);
    assert.equal((await get(bpath+"?toolDiagnostics=1")).toolDiagnostics,null,"missing child row timestamp cannot be silently omitted as complete");
  }finally{await store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify(dataRow),stage.id,dataRow.seq);}
  // A new foreign child can arrive without a root message or changed
  // task fence. Membership itself is revalidated before the response.
  const membership=store.performanceStageIds.bind(store);
  let lateForeign:string|undefined;
  store.performanceStageIds=async(...args:Parameters<Store["performanceStageIds"]>)=>{
    if(!lateForeign){
      const created=await store.newSession({taskId:bd.id,employeeId:employee.employeeId,ownerId:outsider.id,
        phaseParent:bd.workSession,stageSource:bd.workSession,phaseRole:"browser_agent"});
      lateForeign=created.id;
    }
    return membership(...args);
  };
  try{
    assert.equal((await get(bpath+"?toolDiagnostics=1")).toolDiagnostics,null);
    assert.ok(lateForeign);
  }finally{store.performanceStageIds=membership;}
  // Foreign stage scope may never be read or expose even partial detail.
  const foreign=await store.newSession({taskId:bd.id,employeeId:employee.employeeId,ownerId:outsider.id,
    phaseParent:bd.workSession,stageSource:bd.workSession,phaseRole:"browser_agent"});
  let foreignReads=0;
  store.performanceRows=async(...args:Parameters<Store["performanceRows"]>)=>{
    if(args[0]===foreign.id)foreignReads++;
    return beforeRead(...args);
  };
  try{
    assert.equal((await get(bpath+"?toolDiagnostics=1")).toolDiagnostics,null);
    assert.equal(foreignReads,0);
  }finally{store.performanceRows=beforeRead;}
  assert.equal(executed,3);
});
