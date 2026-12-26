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
  const optIn=await get(path+"?associationDiagnostics=1");
  assert.deepEqual(optIn.completionAssociations.citationDiagnostics,[]);
  await get(path+"?associationDiagnostics=0",400);
  await get(path+"?associationDiagnostics=1&session=forged",400);
  await auth.update(operator.id,{role:"viewer"});
  await login("perfoperator");
  const demoted=await get(path+"?associationDiagnostics=1");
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
  await login("perfoutsider");await get(path,404);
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
  assert.deepEqual(uncertain.completionAssociations.frozenVersion,{claimCount:0,pairedClaimCount:0});
  await store.append(done.workSession!,{role:"tool",name:"task_complete",callId:receipt.callId,text:receipt.text,at:done.finishedAt-1});
  const duplicate=await get(path+"?associationDiagnostics=1");
  assert.equal(duplicate.completionAssociations.matchStatus,"ambiguous");
  assert.equal(duplicate.completionAssociations.matchedSubmission,null);
  assert.equal(duplicate.completionAssociations.citationDiagnostics,null);
  assert.deepEqual(duplicate.completionAssociations.frozenVersion,{claimCount:0,pairedClaimCount:0});

  await employee.updateTask(taskId,t=>{t.revision=(t.revision||0)+1;});
  assert.notEqual(performanceTaskFence((await employee.findTask(taskId))!,operator.id),fence);
  const stale=await get(path+"?associationDiagnostics=1");
  assert.equal(stale.completionAssociations.matchStatus,"no_current_frozen_version");
  assert.equal(stale.completionAssociations.citationDiagnostics,null);
  assert.equal(calls,1);
});
