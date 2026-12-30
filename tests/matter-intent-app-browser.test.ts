import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdir,mkdtemp,writeFile,rm} from "node:fs/promises";
import {join,basename} from "node:path";
import {createApp,createRouter,toNodeListener} from "h3";
import type {AddressInfo} from "node:net";
import vue from "@vitejs/plugin-vue";
import {createServer} from "vite";
import {Catalog} from "../server/core/catalog";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import eventsGet from "../server/routes/api/events.get";
import eventsPost from "../server/routes/api/events.post";
import eventsSubscribe from "../server/routes/api/events/subscribe.post";
import apiHandler from "../server/routes/api/[...path]";
import previewHandler from "../server/routes/preview/[...path]";
import {materializePreview} from "../server/core/previews";
import {createHash} from "node:crypto";
import {browserFixtureResult} from "./browser-fixture-result";

test("real App matter workspace shows published revisions and active intentions across executions; H3 read-only, revocation and rework",{
 skip:process.env.VEGA_TEST_CHROME!=="1",timeout:240000,
},async t=>{
 const root=process.cwd(),tmp=join(root,".tmp");await mkdir(tmp,{recursive:true});
 const dir=await mkdtemp(join(tmp,"matter-intent-app-"));
 const router=createRouter().get("/events",eventsGet).post("/events",eventsPost).post("/events/subscribe",eventsSubscribe);
 const app=createApp().use(authMiddleware).use("/api",router.handler).use("/api",apiHandler).use("/preview",previewHandler),listener=toNodeListener(app);
 let transition:((step:string)=>Promise<void>)|undefined;
 let revoke:(()=>Promise<void>)|undefined,shutdown:(()=>Promise<void>)|undefined;
 const previewReceipts:string[]=[];
 // Separate concurrent fixture servers must not invalidate each other's optimized modules.
 const server=await createServer({configFile:false,root,cacheDir:join(dir,"vite-cache"),logLevel:"error",plugins:[vue(),{
  name:"real-matter-api",configureServer(vite){
   vite.middlewares.use((req,res,next)=>{
    if(req.url==="/__matter_preview_receipt"){res.setHeader("Content-Type","application/json");res.end(JSON.stringify(previewReceipts));return;}
    if(req.url?.startsWith("/api/")||req.url?.startsWith("/preview/")){
     if(req.url==="/api/previews/html"&&req.method==="POST")res.once("finish",()=>{const location=res.getHeader("location");if(res.statusCode===303&&typeof location==="string")previewReceipts.push(location);});
     listener(req,res);return;
    }
    if(req.url==="/__matter_fixture_revoke"&&req.method==="POST"){
     void (async()=>{try{assert(revoke);await revoke();res.writeHead(204);res.end()}catch(e){res.writeHead(500);res.end(String(e))}})();return;
    }
    if(req.url?.startsWith("/__matter_transition/")&&req.method==="POST"){
     const step=req.url.slice("/__matter_transition/".length);
     void (async()=>{try{assert(transition);await transition(step);res.writeHead(204);res.end()}catch(e){res.writeHead(500);res.end(String(e))}})();return;
    }
    next();
   });
  },
 }],server:{host:"127.0.0.1",port:0,watch:null,fs:{allow:[root,join(root,"..")]}}});
 let previous:Map<string,string|undefined>|undefined;
 t.after(async()=>{
  await server.close();await shutdown?.();if(previous)for(const[k,v]of previous)v===undefined?delete process.env[k]:process.env[k]=v;
  await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
 });
 await server.listen();
 const origin="http://127.0.0.1:"+(server.httpServer!.address() as AddressInfo).port;
 const setupToken="fictional-local-matter-setup-token",password="synthetic-local-matter-browser-password";
 const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"state.db"),VEGA_TOKEN:setupToken,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
 previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
 t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const instance=await initialize("","");instance.engine.employee.closed=true;shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
 const {store,engine}=instance;
 let headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
 const post=async(path:string,body:object)=>{
  const response=await fetch(origin+"/api"+path,{method:"POST",headers,body:JSON.stringify(body)}),data=await response.json() as any;
  assert.equal(response.status,200,JSON.stringify(data).slice(0,300));
  if(path==="/auth/setup"||path==="/auth/login")headers={...headers,Cookie:response.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":data.csrfToken};
  return data;
 };
 const {user:owner}=await post("/auth/setup",{setupToken,username:"matter-owner",password}),ownerHeaders=headers;
 await instance.auth.updateOnboarding(owner.id,"skip",(await instance.auth.onboarding(owner.id))!.revision);
 const bot=await post("/employees",{name:"事项测试 Bot",cwd:dir}),botPath="/employees/"+bot.id,employee=await engine.employee.for(bot.id);
 await employee.updateProfile(p=>{p.experimentalAlignment=true;});
 const member=await instance.auth.add({username:"matter-member",role:"operator",password});
 const viewer=await instance.auth.add({username:"matter-viewer",role:"viewer",password});
 await post(botPath+"/sharing",{userId:member.id,access:"use"});await post(botPath+"/sharing",{userId:viewer.id,access:"read"});
 for(const u of [member,viewer]){
  headers={Origin:origin,"Content-Type":"application/json"};
  await post("/auth/login",{username:u.username,password});
  await instance.auth.updateOnboarding(u.id,"skip",(await instance.auth.onboarding(u.id))!.revision);
 }
 headers=ownerHeaders;
 const rootGoal="实际早期验收要求",currentGoal="真实当前模型额度核查",otherGoal="另一个独立事项目标",oldGoal="已被修订的旧意图";
 const pendingQuestion="企业额度是否需要纳入";const privateMarker="SYNTHETIC_OWNER_ONLY_MATTER_MARKER";
 const title="核对平台套餐与模型额度",now=Date.now();
 const version=(goal:string,revision=0,v=1,more={})=>({goal,acceptance:"逐项核对当前数据",counterexample:"只看旧缓存",version:v,revision,at:now+v,...more});
 const add=async(name:string,text:string)=>(await employee.execute("",{action:"add",kind:"todo",title:name,text})).value.id as string;
 const a=await add(title,"原始需求");
 await employee.updateTask(a,task=>{task.status="done";task.finishedAt=task.createdAt+30;task.revision=1;task.requirementHistory=[version(oldGoal,0,1,{at:task.createdAt+10}),version(rootGoal,1,2,{at:task.createdAt+20,change:"以真实早期要求为准"})];});
 await new Promise(r=>setTimeout(r,3));
 const retry=async()=>(await employee.control({action:"redispatch",id:a,confirmed:true},undefined,true,undefined,{source:"ui_control",actorId:owner.id})).id as string;
 const earlierIds:string[]=[];
 const early=await retry();
 await employee.updateTask(early,t=>{t.status="deferred";t.requirementHistory=[version("较早的活跃任务")];});
 for(let i=0;i<31;i++){
  const id=await retry();earlierIds.push(id);
  await employee.updateTask(id,task=>{task.title="仍在排队 "+i;task.status="queued";});
 }
 for(let i=0;i<32;i++){
  const id=await retry();
  await employee.updateTask(id,task=>{task.title="早期执行 "+(i+1);task.requirementHistory=[version(currentGoal)];task.status="done";task.finishedAt=task.createdAt+1;});
 }
 const currentTask=await retry();
 await employee.updateTask(currentTask,task=>{
  task.title="查当前模型额度";task.status="running";task.revision=1;
  task.requirementHistory=[version(oldGoal,0,1,{at:task.createdAt+10}),version(currentGoal,1,2,{at:task.createdAt+20,change:"只核对当前官网版本"})];
  task.progress=[{at:task.createdAt+200,text:"取得真实模型目录，正在核对额度"}];
 });
 const waiting=await retry();
 await employee.updateTask(waiting,task=>{
  task.title="企业额度确认";task.status="waiting";task.revision=1;
  task.requirementHistory=[version(privateMarker,1,1,{question:pendingQuestion,at:task.createdAt+50})];
  task.deliveryVersions=[{id:"test-private-draft",ownerOnly:owner.id,status:"draft",number:1,at:now,chars:25} as any];
  task.partialReport={kind:"draft",text:privateMarker};
 });
 const other=await add(title,"完全独立的需求");
 await employee.updateTask(other,task=>{task.status="done";task.finishedAt=task.createdAt+20;task.hadApprovedPartial=true;task.requirementHistory=[version(otherGoal,0,1,{at:task.createdAt+10}),{goal:"SYNTHETIC_MALFORMED_LATEST"} as any];});
 const activeOther=await add(title,"另外一个活跃事项");
 await employee.updateTask(activeOther,t=>{t.status="queued";t.requirementHistory=[version(otherGoal),{goal:"SYNTHETIC_MALFORMED_LATEST"} as any];});
 const legacyId="fixture-legacy-matter-singleton";
 const legacy={id:legacyId,employeeId:bot.id,creatorId:owner.id,title:"历史独立记录",tag:"原始调研",text:"旧要求",status:"queued",profile:"lightweight",cwd:dir,owner:{token:"",name:""},createdAt:now-500,plan:[],progress:[],chainId:"fixture-ui-old-lineage",chainSeq:1};
 await store.putEmployeeTask(bot.id,legacyId,true,legacy.createdAt,JSON.stringify(legacy));
 const legacyGoal="旧事项待办仍有效";
 const legacyChild={...legacy,id:"fixture-legacy-ui-child",title:"关联旧记录",status:"running",createdAt:legacy.createdAt+1,chainSeq:2,parentId:legacyId,origin:legacyId,edgeKind:"follow_up",requirementHistory:[version(legacyGoal)]};
 await store.putEmployeeTask(bot.id,legacyChild.id,true,legacyChild.createdAt,JSON.stringify(legacyChild));
 const legacyRetry={...legacy,id:"fixture-legacy-ui-retry",title:"历史重新核对",status:"sealed",createdAt:legacy.createdAt+2,chainSeq:3,retryOf:legacyChild.id,origin:legacyChild.id,edgeKind:"retry"};
 await store.putEmployeeTask(bot.id,legacyRetry.id,false,legacyRetry.createdAt,JSON.stringify(legacyRetry));
 const legacyReport:any={...legacy,id:"fixture-legacy-ui-report",title:"原始价格报告",tag:"历史资料",status:"done",createdAt:legacy.createdAt+3,chainSeq:4,parentId:legacyChild.id,origin:legacyChild.id,edgeKind:"subtask"};
 const legacySession=await store.newSession({employeeId:bot.id,ownerId:owner.id,taskId:legacyReport.id,cwd:dir});
 legacyReport.workSession=legacySession.id;
 const {saveDeliveryVersion:saveOld,VersionFiles}=await import("../server/core/delivery-versions");
 const oldHtml=Buffer.from("<!doctype html><html><body>旧版纯网页内容</body></html>"),oldCollection={title:"历史纯网页",entry:"index.html",files:[{relPath:"index.html",data:oldHtml}],totalBytes:oldHtml.length};
 const oldPreview=await materializePreview(store,{employeeId:bot.id,taskId:legacyReport.id,ownerId:owner.id,collected:oldCollection});
 const originStep=await store.append(legacySession.id,{role:"assistant",text:"原始网页产物已保存"});
 legacyReport.stepOutputs=[{step:1,label:"历史纯网页",session:legacySession.id,ref:originStep.seq,at:now-100,fingerprint:createHash("sha256").update("fixture old HTML source").digest("hex"),text:"",preview:oldPreview}];
 const legacyFiles=new VersionFiles();await legacyFiles.stage(store,bot.id,legacyReport,[{name:"历史来源.txt",data:Buffer.from("原始附件")}],oldCollection);
 const oldV1=await saveOld(store,bot.id,legacyReport,"归档初版：十二元。","final",legacyFiles,"归档初版：十二元。");assert(oldV1);
 const oldV2=await saveOld(store,bot.id,legacyReport,"归档新版：十一元。","final",undefined,"归档新版：十一元。");assert(oldV2);
 await store.putEmployeeTask(bot.id,legacyReport.id,false,legacyReport.createdAt,JSON.stringify(legacyReport));
 // Independent old-chain fixture for activity transitions. Its first task
 // write may legitimately materialize history; never change the original
 // legacy fixture's identity before the dedicated owner/history regression.
 const compactBot=await post("/employees",{name:"紧凑事项验收",cwd:dir}),compactWorker=await engine.employee.for(compactBot.id);
 const compactPath="/employees/"+compactBot.id;
 await post(compactPath+"/sharing",{userId:viewer.id,access:"read"});await post(compactPath+"/sharing",{userId:member.id,access:"use"});
 const compactRoot={...legacy,id:"compact-legacy-root",employeeId:compactBot.id,chainId:"compact-legacy-chain"};
 const compactChild={...compactRoot,id:"compact-legacy-child",title:"关联旧记录",status:"running",chainSeq:2,parentId:compactRoot.id,origin:compactRoot.id,edgeKind:"follow_up",createdAt:compactRoot.createdAt+1,requirementHistory:[version(legacyGoal)]};
 const compactRetry={...compactRoot,id:"compact-legacy-retry",title:"历史重新核对",status:"sealed",chainSeq:3,retryOf:compactChild.id,origin:compactChild.id,edgeKind:"retry",createdAt:compactRoot.createdAt+2};
 const compactReport:any={...compactRoot,id:"compact-legacy-report",title:"原始价格报告",tag:"历史资料",status:"done",chainSeq:4,parentId:compactChild.id,origin:compactChild.id,edgeKind:"subtask",createdAt:compactRoot.createdAt+3};
 for(const task of [compactRoot,compactChild,compactRetry])await store.putEmployeeTask(compactBot.id,task.id,task.status!=="sealed",task.createdAt,JSON.stringify(task));
 const compactSession=await store.newSession({employeeId:compactBot.id,ownerId:owner.id,taskId:compactReport.id,cwd:dir});
 compactReport.workSession=compactSession.id;
 await store.append(compactSession.id,{role:"assistant",text:"原始网页产物已保存"});
 const compactVersion=await saveOld(store,compactBot.id,compactReport,"紧凑事项归档原报告：已核对原始价格。","final",undefined,"已核对原始价格。");assert(compactVersion);
 await store.putEmployeeTask(compactBot.id,compactReport.id,false,compactReport.createdAt,JSON.stringify(compactReport));
 const anchor=(await employee.findTask(a))!;
 const mixedGoal="同一事项的真实历史续作还在确认",mixedUpdated="历史续作现在改查最新官网";
 const mixed={...legacy,id:"fixture-mixed-history-live",title:"运行中的旧续作",createdAt:now+1000,chainId:anchor.chainId,chainSeq:999,parentId:a,origin:a,edgeKind:"follow_up",status:"running",requirementHistory:[version(mixedGoal,0,1,{at:now+1001})]};
 await store.putEmployeeTask(bot.id,mixed.id,true,mixed.createdAt,JSON.stringify(mixed));
 const matterId=anchor.matterId!,otherMatter=(await employee.findTask(other))!.matterId!;
 assert.equal((await employee.findTask(currentTask))!.matterId,matterId);
 assert.notEqual(otherMatter,matterId);
 const route=botPath+"/tasks/"+encodeURIComponent(currentTask)+"/matter";
 const first=await fetch(origin+"/api"+route,{headers:ownerHeaders}),page=await first.json() as any;
 assert.equal(first.status,200);assert.equal(page.tasks.length,30);assert.equal(page.hasMore,true);
 // Registered root must be on the second true host page; all fixture executions
 // were created through the actual task lifecycle, not a fabricated UI projection.
 let cursor=page.nextBefore,all=page.tasks;
 while(cursor){
  const response=await fetch(origin+"/api"+route+"?before="+encodeURIComponent(cursor),{headers:ownerHeaders});
  const tail=await response.json() as any;assert.equal(response.status,200);all=all.concat(tail.tasks);cursor=tail.nextBefore;
 }
 assert.equal(all.at(-1).id,a);assert.equal(all.find((r:any)=>r.id===a).requirementHistory.at(-1).goal,rootGoal);
 // Go through the real publication handler for each independent result and
 // its same-family revision. The oldest member is not in /matter's first page.
 const publish=async(taskId:string,articles:[string,string][],between?:()=>Promise<void>,worker=employee,workerId=bot.id)=>{
   const session=await store.newSession({employeeId:workerId,taskId,ownerId:owner.id,cwd:dir});
   await worker.updateTask(taskId,t=>{t.status="running";t.workSession=session.id;t.plan=[{content:"发布调研产物",status:"in_progress"}];});
   worker.busy.set(taskId,{session:session.id,computer:false});
   try{for(const [label,text] of articles){const m=await store.append(session.id,{role:"assistant",model:"fixture/model",text});
    const result=await worker.execute(taskId,{action:"progress",text:"已提交一份调查材料",stepOutput:{step:1,label,ref:m.seq}});
    assert.ok(result.value?.stepOutput,JSON.stringify(result.value));if(between){const next=between;between=undefined;await next();}}}
   finally{worker.busy.delete(taskId);}
 };
 const clarified=await retry(),clarification="请核对最新官网年付价，不要使用旧缓存。";
 await publish(a,[["官网套餐清单","初版：套餐年付四十八元。"],["官网套餐清单","修订版：套餐年付四十二元。"]],async()=>{
   // Real authenticated user control between the two artifact publications.
   // This is a genuine same-matter supplement on a separate member, not an
   // inferred statement from the assistant's intent text.
   await post(botPath+"/control",{id:clarified,action:"resume",text:clarification});
   await employee.updateTask(clarified,t=>{t.status="done";t.finishedAt=Date.now();});
 });
 const feed=await (await fetch(origin+"/api"+botPath+"/tasks/"+a+"/matter-feed?lane=timeline&limit=50",{headers})).json() as any;
 const revisionPair=feed.cards?.find((c:any)=>c.title==="官网套餐清单"),clarificationCard=feed.cards?.find((c:any)=>c.kind==="clarification"&&c.text===clarification);
 assert(revisionPair?.previous?.text==="初版：套餐年付四十八元。"&&revisionPair.text==="修订版：套餐年付四十二元。");
 assert(clarificationCard&&clarificationCard.at>=revisionPair.previous.at&&clarificationCard.at<=revisionPair.at,"actual clarification not between exact publications");
 // Same matter and wording; A has an actual source, B merely repeats the
 // conclusion. Never treat B's missing receipt as support from A.
 const sameSummary="结论：官网年付为四十二元。",rawQuote="Current annual price: 42 CNY.";
 const unproven=await retry();
 const {buildHostProofSummary}=await import("../server/core/host-proof"),{partialDigest}=await import("../server/core/partial-delivery");
 const {emptyHostRequirementCounts}=await import("../shared/host-delivery-proof"),{Redactor}=await import("../server/core/util");
 const {saveDeliveryVersion}=await import("../server/core/delivery-versions");
 for(const [taskId,has] of [[a,true],[unproven,false]] as const){
   const root=await store.newSession({employeeId:bot.id,taskId,ownerId:owner.id,cwd:dir});
   await employee.updateTask(taskId,async t=>{
     t.status="done";t.summary=sameSummary;t.workSession=root.id;t.supplementPending=undefined;
     const text=sameSummary+"\n\n"+(has?"交付正文：年付四十二元，月付五元。":"未收集到本次查询的出处。");t.deliverable=text;
     let proof;
     if(has){
       const call={id:"budget-source",name:"read",arguments:{path:"/fixture/price.txt"}};
       await store.append(root.id,{role:"assistant",calls:[call]});
       const row=await store.append(root.id,{role:"tool",callId:call.id,name:call.name,text:"1|"+rawQuote});
       const ref="main#"+row.seq,counts=emptyHostRequirementCounts();counts.observed=1;
       proof=await buildHostProofSummary(store,root,t,{disposition:"host_checked",bodyDigest:partialDigest(text),reportBody:text,
        requirements:{scope:"registered",requiredCount:1,counts,revision:t.revision||0,digest:partialDigest("annual"),facts:[{id:"price",requirementId:"price",state:"observed",label:"年付",evidenceState:"linked"}]},
        reportEvidence:{price:[ref]},reportEvidenceKinds:{price:{[ref]:"native_observation"}},
        reportAssertions:[{id:"price",claim:sameSummary,kind:"native_observation",pointer:{ref,format:"read",start:0,chars:rawQuote.length,digest:partialDigest(rawQuote)}}],
        sources:[{session:root,rows:await store.messages(root.id),after:0}],proofs:[{ref,tool:"read",ok:true,result:row.text!}]},new Redactor(),new AbortController().signal);assert(proof);
     }
     const saved=await saveDeliveryVersion(store,bot.id,t,text,proof?"host_checked":"final",undefined,text,undefined,false,undefined,undefined,undefined,proof);assert(saved);
     const profile=await employee.profile();await (employee as any).publishFinalDeliveryToChat(profile.chatSession||(await employee.chat(owner.id)).id,t,
       {role:"assistant",delivery:true,conclusion:"success",text:sameSummary,deliveryVersion:saved.version,tasks:[{id:taskId,title:"调研结论",status:"done"}]},false);
   });
 }
 await publish(currentTask,[["模型使用指南","实际支持的模型列表及调用条件。"]]);
 // Current published HTML-only step is independent of the archived report.
 const previewTask=await add("原生网页事项","展示原生纯网页内容"),previewSession=await store.newSession({employeeId:bot.id,taskId:previewTask,ownerId:owner.id,cwd:dir});
 await employee.updateTask(previewTask,t=>{t.status="running";t.workSession=previewSession.id;t.plan=[{content:"提交网页",status:"in_progress"}];});
 const previewArgs={step:1,label:"原生纯网页",preview:{dir:"fixture",title:"原生纯网页"}};
 await store.append(previewSession.id,{role:"assistant",calls:[{id:"new-html-publication",name:"task_progress",arguments:{stepOutput:previewArgs}}]});
 employee.busy.set(previewTask,{session:previewSession.id,computer:false});
 const nativeHtml=Buffer.from("<!doctype html><html><body>当前真实纯网页内容</body></html>");
 const nativePreview=await employee.execute(previewTask,{action:"progress",text:"提交原生网页",stepOutput:previewArgs},undefined,undefined,[],{title:"原生纯网页",entry:"index.html",files:[{relPath:"index.html",data:nativeHtml}],totalBytes:nativeHtml.length});
 employee.busy.delete(previewTask);assert(nativePreview.value?.stepOutput,JSON.stringify(nativePreview.value));
 await employee.updateTask(waiting,t=>{t.waiting=pendingQuestion;});
 // A genuine owner private-dialog matter for the new Dot presentation. Its
 // original registered actor/dialog is established by the actual host task
 // write; no client-only fixture is allowed to fake an executable reply.
 const dotDialog=await employee.chat(owner.id),dotRequest=await store.append(dotDialog.id,{role:"user",actorId:owner.id,text:"核对官网套餐与模型额度"});
 const dotRoot=(await employee.execute("",{action:"add",kind:"todo",title:"官网套餐与额度调查",text:"核对官网套餐与模型额度"},undefined,undefined,[],undefined,{origin:"model_chat",actorId:owner.id,sessionId:dotDialog.id,dmSource:{session:dotDialog.id,seq:dotRequest.seq!},matterContext:{session:dotDialog.id,seq:dotRequest.seq!}})).value.id as string;
 const densityLongTitle="跨平台模型与额度长期核查：完整结果、适用限制以及无空格VeryLongNativeArtifactIdentifierABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
 await publish(dotRoot,[["官网套餐清单","初版：套餐年付四十八元。"],["官网套餐清单","修订版：套餐年付四十二元。"],[densityLongTitle,"实际长标题产物的原始内容。"]]);
 await employee.updateTask(dotRoot,t=>{t.status="done";t.finishedAt=Date.now();});
 const dotChild=(await employee.control({action:"redispatch",id:dotRoot,confirmed:true},undefined,true,undefined,{source:"ui_control",actorId:owner.id})).id as string;
 const dotMatter=(await employee.findTask(dotRoot))!.matterId!;assert.equal((await employee.findTask(dotChild))!.matterId,dotMatter);
 await employee.updateTask(dotChild,t=>{t.title="继续核对模型目录";t.status="running";t.requirementHistory=[version("核实模型最新倍率")];});
 await publish(dotChild,[["模型目录","六种模型已核对，正在验证额度。"]]);
 // A genuine multi-execution matter whose assistant receipt references the
 // non-anchor child, not an invented matter or a direct navigation fixture.
 await store.append(dotDialog.id,{role:"assistant",text:"继续核对模型目录的关联记录。",tasks:[{id:dotChild,title:"继续核对模型目录",status:"running"}]});
 const dotDirectory=await (await fetch(origin+"/api"+botPath+"/matters?view=directory",{headers:ownerHeaders})).json() as any;
 const dotEntry=dotDirectory.items.find((x:any)=>x.id===dotMatter);assert(dotEntry?.canReply&&dotEntry.recent,"actual DM matter must have a real recent event and reply eligibility");
 // Older real active descendant behind >31 newer completed matters:
 // authenticate through the real catalogue and never ask the user to
 // manage/choose the child execution or fetch the history page first.
 const activeOrderBot=await post("/employees",{name:"活跃置顶实测",cwd:dir}),activeOrder=await engine.employee.for(activeOrderBot.id),activeOrderPath="/employees/"+activeOrderBot.id;
 await post(activeOrderPath+"/sharing",{userId:viewer.id,access:"read"});
 const orderDialog=await activeOrder.chat(owner.id),orderRequest=await store.append(orderDialog.id,{role:"user",actorId:owner.id,text:"长期核对旧事项"});
 const orderRoot=(await activeOrder.execute("",{action:"add",kind:"todo",title:"旧而仍在推进的事项",text:"真实同事项"},undefined,undefined,[],undefined,{origin:"model_chat",actorId:owner.id,sessionId:orderDialog.id,dmSource:{session:orderDialog.id,seq:orderRequest.seq!},matterContext:{session:orderDialog.id,seq:orderRequest.seq!}})).value.id as string;
 await publish(orderRoot,[["真实旧事结果","原结果应保留。"]],undefined,activeOrder,activeOrderBot.id);
 await activeOrder.updateTask(orderRoot,t=>{t.status="done";t.finishedAt=Date.now();});
 const orderChild=(await activeOrder.control({action:"redispatch",id:orderRoot,confirmed:true},undefined,true,undefined,{source:"ui_control",actorId:owner.id})).id as string;
 await activeOrder.updateTask(orderChild,t=>{t.status="running";});
 const orderWaiting=(await activeOrder.execute("",{action:"add",kind:"todo",title:"另一件等待事项",text:"真实等待"})).value.id as string;
 await activeOrder.updateTask(orderWaiting,t=>{t.status="waiting";});
 const orderMatter=(await activeOrder.findTask(orderRoot))!.matterId!,orderWaitingMatter=(await activeOrder.findTask(orderWaiting))!.matterId!;
 assert.equal((await activeOrder.findTask(orderChild))!.matterId,orderMatter);
 for(let n=0;n<34;n++){const id=(await activeOrder.execute("",{action:"add",kind:"todo",title:"较新但已完成 "+(n+1),text:"独立历史"})).value.id;await activeOrder.updateTask(id,t=>{t.status="done";t.finishedAt=Date.now();});}
 // Independent genuine root/child publications for irreversible removal
 // tests; no other scenario may reuse a task that the service really removed.
 const makeRemoval=async(name:string,withOlder=false)=>{
  const b=await post("/employees",{name,cwd:dir}),e=await engine.employee.for(b.id);
  const root=(await e.execute("",{action:"add",kind:"todo",title:"独立删除回归事项",text:"真实两份产物"})).value.id as string;
  await publish(root,[["官网套餐清单","保留根事项真实结果。"]],undefined,e,b.id);
  await e.updateTask(root,t=>{t.status="done";t.finishedAt=Date.now();});
  const child=(await e.control({action:"redispatch",id:root,confirmed:true},undefined,true,undefined,{source:"ui_control",actorId:owner.id})).id as string;
  await publish(child,withOlder?[["模型目录","旧版目录原始内容。"],["模型目录","六种模型已核对，正在验证额度。"]]:[["模型目录","六种模型已核对，正在验证额度。"]],undefined,e,b.id);
  const matter=(await e.findTask(root))!.matterId!;assert.equal((await e.findTask(child))!.matterId,matter);
  return {bot:b.id,root,child,matter};
 };
 const removedMatter=await makeRemoval("删除迟到事项"),removedArtifact=await makeRemoval("删除迟到产物"),removedOpened=await makeRemoval("删除已开展示事项"),removedRecheck=await makeRemoval("二次复核期间删除事项",true);
 const before=(await store.all("SELECT id,data FROM objects WHERE kind=? ORDER BY id","matter:"+bot.id));
 const emptyBot=await post("/employees",{name:"首次事项 Bot",cwd:dir}),empty=await engine.employee.for(emptyBot.id);
 const pagedBot=await post("/employees",{name:"分页事项 Bot",cwd:dir}),paged=await engine.employee.for(pagedBot.id);
 const longTitle="跨平台整合：OpenDesign/Kimi Flash Eco 与模型倍率、限额及费用的完整对照研究（移动端和桌面同步）";
 for(let i=0;i<31;i++)await paged.execute("",{action:"add",kind:"todo",title:i===30?longTitle:"目录事项-"+String(i).padStart(2,"0"),text:"独立事项"});
 // Real grant lifecycle and publication, with synthetic model turns only.
 const rsiBot=await post("/employees",{name:"持续事项 Bot",cwd:dir}),rsiPath="/employees/"+rsiBot.id;
 await post(rsiPath+"/sharing",{userId:viewer.id,access:"read"});
 const {Employee}=await import("../server/core/employee"),{Vault}=await import("../server/core/vault"),{HostDeliveryGate}=await import("../server/core/host-delivery-gate");
 const errors:unknown[]=[];
 const rsiDriver=new Employee(store,new Vault(store),{
  run:async sid=>{
   try{
    const session=await store.session(sid),task=(await rsiDriver.findTask(session.taskId!))!;
    if(task.rsi?.kind==="scan"){
      for(const key of ["版本清单","验收说明"])await rsiDriver.execute(task.id,{action:"add",kind:"todo",text:"检查样例 "+key,key});
    }else{
      if(task.rsi?.item==="版本清单"){
        const plan=[{content:"整理已核对版本",status:"completed"}],stepOutput={step:1,label:"已核对版本清单",text:"本阶段已经核对六个版本。"};
        await store.append(sid,{role:"assistant",model:"fixture/model",calls:[{id:"rsi-browser-step",name:"task_progress",arguments:{message:"阶段资料可用",plan,stepOutput}}]});
        assert.equal((await rsiDriver.execute(task.id,{action:"progress",text:"阶段资料可用",plan,stepOutput})).value.stepOutput.duplicate,false);
      }
      const gate=new HostDeliveryGate(store,session,new AbortController().signal,new Redactor());
      const text="持续委托成果："+task.rsi?.item;
      assert.equal((await rsiDriver.execute(task.id,{action:"complete",text,summary:text,deliverableRef:[]},undefined,undefined,[],undefined,{hostDeliveryGate:gate})).value.ok,true);
    }
   }catch(error){errors.push(error);throw error;}
  },cancel:()=>{},isRunning:()=>false,emit:()=>{},
  config:()=>({scenes:{lightweight:["fixture/model"],coding:["fixture/model"],computer:["fixture/model"]},model:"fixture/model",scheduler:{globalSlots:4,perEmployeeSlots:4}}),
 },rsiBot.id);rsiDriver.wake=()=>{};t.after(()=>rsiDriver.close());
 await rsiDriver.chat(owner.id);
 const rsiActor={source:"ui_control" as const,actorId:owner.id};
 await rsiDriver.control({action:"settings",rsiEnabled:true,instruction:"持续跟进样例项目的成果"},undefined,true,undefined,rsiActor);
 const rsiPlan=(await rsiDriver.state()).tasks.find(x=>x.rsi?.kind==="plan")!;
 for(let i=0;i<2;i++){
   await rsiDriver.tick(Math.max(Date.now(),i===0?rsiPlan.schedule!.dueAt:0));
   for(let j=0;j<500&&!(await rsiDriver.waitIdle(0));j++)await new Promise(r=>setTimeout(r,10));
   assert(await rsiDriver.waitIdle(0));assert.deepEqual(errors,[]);
 }
 await rsiDriver.control({action:"stop",id:rsiPlan.id},undefined,true,undefined,rsiActor);
 // Native stopped chat grant has a distinct renewal composer. Keep the
 // original principles-mode RSI history-only case above unchanged.
 const nativeRenewBot=await post("/employees",{name:"停止后续委托测试",cwd:dir}),nativeRenew=await engine.employee.for(nativeRenewBot.id);
 await post("/employees/"+nativeRenewBot.id+"/sharing",{userId:viewer.id,access:"read"});
 await nativeRenew.control({action:"settings",rsiEnabled:true},undefined,true,undefined,rsiActor);
 const nativeRenewDialog=await nativeRenew.chat(owner.id),nativeRenewText="持续检查测试日志";
 const nativeRenewMessage=await store.append(nativeRenewDialog.id,{role:"user",actorId:owner.id,text:nativeRenewText});
 const nativeRenewGrant=await nativeRenew.startRsi(owner.id,nativeRenewText,nativeRenewDialog.id,nativeRenewMessage.seq!);
 await nativeRenew.control({action:"stop",id:nativeRenewGrant.id},undefined,true,undefined,rsiActor);
 const nativeRenewMatter=(await nativeRenew.findTask(nativeRenewGrant.id))!.matterId!;
 assert(nativeRenewMatter);
 const nativeCadenceBots:Record<string,{id:string;matter:string;grant:string;direction:string}>={};
 for(const width of [390,1280]){
   const bot=await post("/employees",{name:"原事项周期 "+width,cwd:dir}),worker=await engine.employee.for(bot.id);
   await post("/employees/"+bot.id+"/sharing",{userId:viewer.id,access:"read"});
   await worker.control({action:"settings",rsiEnabled:true},undefined,true,undefined,rsiActor);
   const dialog=await worker.chat(owner.id),direction="持续检查测试日志";
   const source=await store.append(dialog.id,{role:"user",actorId:owner.id,text:direction}),grant=await worker.startRsi(owner.id,direction,dialog.id,source.seq!);
   const matter=(await worker.findTask(grant.id))?.matterId;assert(matter);
   nativeCadenceBots[width]={id:bot.id,matter,grant:grant.id,direction};
 }

 const naturalControlBots:Record<number,{id:string;matter:string;first:string;second:string}>={};
 for(const width of [390,1280]){
  const bot=await post("/employees",{name:"自然持续委托 "+width,cwd:dir}),worker=await engine.employee.for(bot.id);
  await worker.control({action:"settings",rsiEnabled:true},undefined,true,undefined,rsiActor);
  const dialog=await worker.chat(owner.id);
  const grant=async(text:string)=>{const source=await store.append(dialog.id,{role:"user",actorId:owner.id,text});return await worker.startRsi(owner.id,text,dialog.id,source.seq!);};
  const first=await grant("持续检查测试日志"),second=await grant("持续检查运行日志");
  const matter=(await worker.findTask(first.id))?.matterId;assert(matter);
  naturalControlBots[width]={id:bot.id,matter,first:first.id,second:second.id};
 }
 const rsiScan=(await store.employeeTasks(rsiBot.id)).map(r=>JSON.parse(r.data)).find(t=>t.rsi?.kind==="scan");
 assert(rsiScan,"dedicated scan original must exist for secondary-record fallback");
 const rsiOriginal=await (await fetch(origin+"/api"+rsiPath+"/matters?view=directory&from="+encodeURIComponent(rsiScan.id),{headers:ownerHeaders})).json() as any;
 assert.equal(rsiOriginal.focused,null,"a dedicated scan is not an independent matter");
 assert.equal((await fetch(origin+"/api"+rsiPath+"/tasks/"+encodeURIComponent(rsiScan.id),{headers:ownerHeaders})).status,200,"owner retains authorized scan original");
 await store.append((await rsiDriver.chat(owner.id)).id,{role:"assistant",text:"原始专用检查记录可追溯。",topicTaskId:rsiPlan.id,tasks:[{id:rsiPlan.id,title:rsiPlan.title||"持续委托事项",status:"done"},{id:rsiScan.id,title:"专用检查原记录",status:rsiScan.status}]});
 // Separate private-dialog fixture exercises actual container resizing and
 // independent draft/reply scopes without changing the original test BOT.
 const responsiveBot=await post("/employees",{name:"事项布局测试",cwd:dir}),responsive=await engine.employee.for(responsiveBot.id),responsiveDialog=await responsive.chat(owner.id);
 const makeResponsive=async(title:string)=>{
   const request=await store.append(responsiveDialog.id,{role:"user",actorId:owner.id,text:title});
   return (await responsive.execute("",{action:"add",kind:"todo",title,text:title},undefined,undefined,[],undefined,{origin:"model_chat",actorId:owner.id,sessionId:responsiveDialog.id,dmSource:{session:responsiveDialog.id,seq:request.seq!},matterContext:{session:responsiveDialog.id,seq:request.seq!}})).value.id as string;
 };
 const responsiveA=await makeResponsive("甲事项：跨平台调研与独立产物"),
   responsiveB=await makeResponsive("乙事项：独立修订与检查");
 const responsivePublish=async(taskId:string,count:number,name:string)=>{
   const session=await store.newSession({employeeId:responsiveBot.id,taskId,ownerId:owner.id,cwd:dir});
   await responsive.updateTask(taskId,t=>{t.status="running";t.workSession=session.id;t.plan=[{content:"提交实际产物",status:"in_progress"}];});
   responsive.busy.set(taskId,{session:session.id,computer:false});
   try{for(let i=0;i<count;i++){
    const m=await store.append(session.id,{role:"assistant",model:"fixture/model",text:name+"的实际结果 "+(i+1)+"。"});
    const result=await responsive.execute(taskId,{action:"progress",text:"已提交实际产物",stepOutput:{step:1,label:name+"产物 "+(i+1),ref:m.seq}});
    assert.ok(result.value?.stepOutput,JSON.stringify(result.value));
   }}finally{responsive.busy.delete(taskId);}
 };
 await responsivePublish(responsiveA,27,"甲");await responsivePublish(responsiveB,1,"乙");
 for(let i=0;i<16;i++)await responsive.execute("",{action:"add",kind:"todo",title:i===15?"另一项超长中文EnglishWithoutBreaksABCDEFGHIJKLMNOPQRSTUVWXYZ12345678901234567890事项标题":"其他独立事项 "+(i+1),text:"独立目录记录"});
 await post("/employees/"+responsiveBot.id+"/tags",{ids:[responsiveA],tag:"调研组"});
 await post("/employees/"+responsiveBot.id+"/tags",{ids:[responsiveB],tag:"修订组"});
 const responsiveMatterA=(await responsive.findTask(responsiveA))!.matterId!,responsiveMatterB=(await responsive.findTask(responsiveB))!.matterId!;
 // Synthetic pre-upgrade archive rows were added after initialize; run
 // the actual bounded background migration once with the real existing rows.
 const {archiveIndexing,backfillArchivedBotArtifacts}=await import("../server/core/bot-artifact-archive");
 for(let i=0;i<100&&await archiveIndexing(store);i++)await new Promise(r=>setTimeout(r,5));
 assert(!await archiveIndexing(store));await store.remove("bot-artifact-archive-maintenance","old-v1");
 await backfillArchivedBotArtifacts(store,new AbortController().signal);
 // The preceding one-time migration is truly complete. Do NOT re-run it
 // for these later, real saved finals; production can save before publication.
 // One genuinely bound matter report frame, across real published and
 // saved-only versions. The user's default rail must remain publication-led.
 const revisionBot=await post("/employees",{name:"交付版本测试",cwd:dir}),revisionEmployee=await engine.employee.for(revisionBot.id),revisionPath="/employees/"+revisionBot.id;
 await post(revisionPath+"/sharing",{userId:viewer.id,access:"read"});
 await post(revisionPath+"/sharing",{userId:member.id,access:"use"});
 await post(revisionPath+"/messages",{text:"/tag 校验历史"});
 const revisionTask=String((await revisionEmployee.execute("",{action:"add",kind:"todo",title:"统一版本报告",text:"核对原始与修订价格"})).value.id);
 await post(revisionPath+"/tags",{ids:[revisionTask],tag:"报告归档"});
 const revisionSession=await store.newSession({employeeId:revisionBot.id,taskId:revisionTask,ownerId:owner.id,cwd:dir});
 const revisionBodies=["第一版：原始年付十二元。","第二版：原档年付十一元。","第三版：已发布年付十元。","第四版：保存但未发布的备选九元。"],revisionIds:string[]=[];
 for(const i of [0,1,2,3]){
  let at=0;
  await revisionEmployee.updateTask(revisionTask,async task=>{
   task.status="done";task.workSession=revisionSession.id;task.summary=revisionBodies[i];
   let files:InstanceType<typeof VersionFiles>|undefined;
   if(i===1){files=new VersionFiles();await files.stage(store,revisionBot.id,task,[{name:"第二版原始附件.txt",data:Buffer.from("第二版原始字节")},{name:"第二版原图.png",data:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSioAAAAASUVORK5CYII=","base64")}]);}
   const saved=await saveDeliveryVersion(store,revisionBot.id,task,revisionBodies[i],i===1||i===3?"reviewing":"final",files,revisionBodies[i]);assert(saved);revisionIds.push(saved.version.id);at=saved.version.at;
   if(i===1||i===3)saved.version.status="final"; // persist the actual pre-publication settlement
   if(i===0||i===2){const p=await revisionEmployee.profile();await (revisionEmployee as any).publishFinalDeliveryToChat(p.chatSession||(await revisionEmployee.chat(owner.id)).id,task,{role:"assistant",delivery:true,conclusion:"success",text:revisionBodies[i],deliveryVersion:saved.version,tasks:[{id:task.id,title:task.title,status:"done"}]},false);
    const release=await store.object<any>("matter-report-release",saved.version.id);assert(release);at=release.at;}
  });
  while(Date.now()<=at)await new Promise(r=>setTimeout(r,1));
 }
 const revisionMatter=(await revisionEmployee.findTask(revisionTask))!.matterId!;
 const revisionLiveNote="正在逐项核对新版价格差异，尚未发布新结论。",revisionLiveLog="真实修订工作日志：已记录当前比对过程。";
 await store.append(revisionSession.id,{role:"assistant",text:revisionLiveLog});
 // A lifecycle-complete execution can have a saved final-form draft with
 // no publication receipt at all. It is not a result of this matter.
 const unpublishedText="严格保密的未发布候选结果：八元。";
 const unpublishedTask=String((await revisionEmployee.execute("",{action:"add",kind:"todo",title:"未发布结果的独立事项",text:"核对另一项价格"})).value.id);
 const unpublishedSession=await store.newSession({employeeId:revisionBot.id,taskId:unpublishedTask,ownerId:owner.id,cwd:dir});
 await revisionEmployee.updateTask(unpublishedTask,async task=>{
  task.status="done";task.workSession=unpublishedSession.id;task.summary=unpublishedText;task.result=unpublishedText;task.completion=unpublishedText;
  const saved=await saveDeliveryVersion(store,revisionBot.id,task,unpublishedText,"reviewing",undefined,unpublishedText);
  assert(saved);saved.version.status="final";assert(!await store.object("matter-report-release",saved.version.id));
 });
 const unpublishedMatter=(await revisionEmployee.findTask(unpublishedTask))!.matterId!;
 assert(!await archiveIndexing(store),"real migration must remain completed");
 assert.equal((await store.all("SELECT id FROM objects WHERE kind=?","bot-archive:"+revisionBot.id)).length,0,"later saved finals must not be indexed by a rerun");
 // Independent Bot for the real live-intent UI. Two independent active
 // intentions share one genuine matter, with equal latest goal text but
 // distinct stored source titles and exact previously accepted versions.
 const intentBot=await post("/employees",{name:"当前意图测试",cwd:dir}),intentEmployee=await engine.employee.for(intentBot.id),intentPath="/employees/"+intentBot.id;
 await intentEmployee.updateProfile(p=>{p.experimentalAlignment=true;});
 await post(intentPath+"/sharing",{userId:member.id,access:"use"});await post(intentPath+"/sharing",{userId:viewer.id,access:"read"});
 const intentA=String((await intentEmployee.execute("",{action:"add",kind:"todo",title:"共同定价事项",text:"共同定价事项"})).value.id);
 const aOld=version("甲历史意图",0,1,{acceptance:"甲原验收\n\n- **原始份额**\n- 核对旧版",at:now+10}),aCurrent=version("核对官网当前价格",1,2,{acceptance:"甲当前验收\n\n- **必须核对**\n- 原始数据\n\n| 项目 | 价格 |\n|---|---|\n| A | 8 元 |\n\n```text\n真实代码示例\n```\n\nhttps://example.invalid/very/long/reference/path/that/must/remain/readable/without/overflow",constraints:"不得执行 <img src=x onerror=alert(1)>",at:now+12});
 await intentEmployee.updateTask(intentA,t=>{t.title="甲执行来源";t.status="running";t.revision=0;t.requirementHistory=[aOld];});
 await intentEmployee.updateTask(intentA,t=>{t.revision=1;t.requirementHistory!.push(aCurrent);});
 await intentEmployee.updateTask(intentA,t=>{t.status="done";});
 const intentB=String((await intentEmployee.control({action:"redispatch",id:intentA,confirmed:true},undefined,true,undefined,{source:"ui_control",actorId:owner.id})).id);
 const bOld=version("乙历史意图",0,1,{acceptance:"乙原验收",at:now+11}),bCurrent=version("核对官网当前价格",1,2,{acceptance:"乙当前验收",at:now+13});
 await intentEmployee.updateTask(intentB,t=>{t.title="乙执行来源";t.status="running";t.revision=0;t.requirementHistory=[bOld];});
 await intentEmployee.updateTask(intentB,t=>{t.revision=1;t.requirementHistory!.push(bCurrent);});
 await intentEmployee.updateTask(intentA,t=>{t.status="running";});
 await post(intentPath+"/tags",{ids:[intentA],tag:"价格调研"});await post(intentPath+"/tags",{ids:[intentB],tag:"交付核验"});
 const intentMatter=(await intentEmployee.findTask(intentA))!.matterId!;assert.equal((await intentEmployee.findTask(intentB))!.matterId,intentMatter);
 const endedIntent=String((await intentEmployee.execute("",{action:"add",kind:"todo",title:"已完结意图",text:"已完结意图"})).value.id);
 await intentEmployee.updateTask(endedIntent,t=>{t.status="running";t.revision=0;t.requirementHistory=[version("终态不展示目标")];});
 await intentEmployee.updateTask(endedIntent,t=>{t.status="done";});
 const correctionBot=await post("/employees",{name:"意图纠正真实双端",cwd:dir}),correctionEmployee=await engine.employee.for(correctionBot.id);
 await correctionEmployee.updateProfile(p=>{p.experimentalAlignment=true;});
 const correctionDialog=await correctionEmployee.chat(owner.id),correctionTasks:Record<number,string>={};
 for(const width of [390,1280]){
  const req=await store.append(correctionDialog.id,{role:"user",actorId:owner.id,text:"核对价格 "+width});
  const task=String((await correctionEmployee.execute("",{action:"add",kind:"todo",title:"核对价格 "+width,text:"核对价格 "+width},undefined,undefined,[],undefined,{origin:"model_chat",actorId:owner.id,sessionId:correctionDialog.id,dmSource:{session:correctionDialog.id,seq:req.seq!},matterContext:{session:correctionDialog.id,seq:req.seq!}})).value.id);
  await correctionEmployee.updateTask(task,t=>{t.status="queued";t.revision=0;t.requirementHistory=[version("按人民币 "+width)];});
  correctionTasks[width]=task;
 }
 const noteTasks:Record<number,string>={},noteMatters:Record<number,string>={};
 for(const width of [390,1440,777,2390,3440]){
  const direction="核对报价依据 "+width,req=await store.append(correctionDialog.id,{role:"user",actorId:owner.id,text:direction});
  const task=String((await correctionEmployee.execute("",{action:"add",kind:"todo",title:direction,text:direction},undefined,undefined,[],undefined,{origin:"model_chat",actorId:owner.id,sessionId:correctionDialog.id,dmSource:{session:correctionDialog.id,seq:req.seq!},matterContext:{session:correctionDialog.id,seq:req.seq!}})).value.id);
  await correctionEmployee.updateTask(task,t=>{t.status="queued";t.revision=0;t.requirementHistory=[version("核对本周两家供应商的报价与交付日期",0,1,{acceptance:"- 报价按原币记录。\n- 最终比较时使用**原币**金额，列出差额。",constraints:"仅采用已确认的报价单。",counterexample:"不把含税价和未税价直接比较。"})];});
  noteTasks[width]=task;noteMatters[width]=(await correctionEmployee.findTask(task))!.matterId!;
 }
 const longActualTag="超长标签".repeat(9)+"核验";
 const sideBot=await post("/employees",{name:"桌面双栏测试",cwd:dir}),sideEmployee=await engine.employee.for(sideBot.id),sidePath="/employees/"+sideBot.id;
 await sideEmployee.updateProfile(p=>{p.experimentalAlignment=true;});
 await post(sidePath+"/sharing",{userId:viewer.id,access:"read"});
 const sideChat=await sideEmployee.chat(owner.id);
 for(let i=1;i<=28;i++)await store.append(sideChat.id,{role:"assistant",model:"fixture/model",text:"真实历史对话 "+String(i).padStart(2,"0")+"："+"这是已经保存的对话记录，用来检查打开右侧工作区以后会话没有丢失。保留当前位置，并继续输入原有草稿。".repeat(7)});
 const sideRequest=await store.append(sideChat.id,{role:"user",actorId:owner.id,text:"整理桌面真实事项及产物"});
 const sideTask=String((await sideEmployee.execute("",{action:"add",kind:"todo",title:"桌面右侧的真实事项",text:"整理已发布的实际结果"},undefined,undefined,[],undefined,{origin:"model_chat",actorId:owner.id,sessionId:sideChat.id,dmSource:{session:sideChat.id,seq:sideRequest.seq!},matterContext:{session:sideChat.id,seq:sideRequest.seq!}})).value.id);
 await publish(sideTask,[["桌面真实产物","实际产物：在同一事项内发布且可查看。"]],undefined,sideEmployee,sideBot.id);
 await sideEmployee.updateTask(sideTask,t=>{t.status="running";t.revision=0;t.requirementHistory=[version("桌面当前真实意图")];});
 const sideMatter=(await sideEmployee.findTask(sideTask))!.matterId!;
 const unreadCases:Record<string,{bot:any;worker:typeof employee;task:string}>={};
 for(const key of ["390","1280","1920","readonly","matter390","matter1920"]){
  const b=await post("/employees",{name:"工作区更新 "+key,cwd:dir}),w=await engine.employee.for(b.id);
  await w.updateProfile(p=>{p.experimentalAlignment=true;});
  if(key==="readonly")await post("/employees/"+b.id+"/sharing",{userId:viewer.id,access:"read"});
  const id=String((await w.execute("",{action:"add",kind:"todo",title:"真实工作区更新",text:"实际发布和意图"})).value.id);
  await publish(id,[["真实更新资料","原始资料已经实际发布。"]],undefined,w,b.id);
  await w.updateTask(id,t=>{t.status="running";t.revision=0;t.requirementHistory=[version("新有效目标")];});
  unreadCases[key]={bot:b,worker:w,task:id};
 }
 const unreadBots=Object.fromEntries(Object.entries(unreadCases).map(([k,v])=>[k,v.bot.id]));
 const ownerDecisionQuestion=["OWNER_CONCRETE_INPUT_ONLY","",
  "| 指标 | "+Array.from({length:12},(_,i)=>"样例 "+(i+1)).join(" | ")+" |",
  "| 记录甲 | "+Array.from({length:12},(_,i)=>String(i+1)).join(" | ")+" |",
  "| 记录乙 | "+Array.from({length:12},(_,i)=>String(i+11)).join(" | ")+" |",
  "", "请选择一项继续。"].join("\n");
 const attentionCases:Record<string,{bot:string;owner:string;ownerSecond:string;member:string;running:string;quiet:string;worker:typeof employee;ownerTask:string;ownerSecondTask:string;memberTask:string}>={};
 if(!process.env.VEGA_MATTER_SCENARIOS||process.env.VEGA_MATTER_SCENARIOS.includes("matter-attention")){
  const {botDialog}=await import("../server/core/bot-sharing");
  for(const sample of ["390","1280","1920","readonly","member","session"]){
   const b=await post("/employees",{name:"个人事项关注 "+sample,cwd:dir}),w=await engine.employee.for(b.id);
   await post("/employees/"+b.id+"/sharing",{userId:member.id,access:"use"});await post("/employees/"+b.id+"/sharing",{userId:viewer.id,access:"read"});
   const o=await botDialog(w,owner),m=await botDialog(w,member);
   const create=async(actor:any,dialog:any,title:string,status:string)=>{
    const row=await store.append(dialog.id,{role:"user",actorId:actor.id,text:title});
    const id=String((await w.execute("",{action:"add",kind:"todo",title,text:title},undefined,undefined,[],undefined,{origin:"model_chat",actorId:actor.id,sessionId:dialog.id,dmSource:{session:dialog.id,seq:row.seq!},matterContext:{session:dialog.id,seq:row.seq!}})).value.id);
    await w.updateTask(id,t=>{t.status=status;if(status==="waiting"){t.waiting=ownerDecisionQuestion;t.waitingAssist={options:[{label:"使用本地测试",value:"local"}],allowCustom:false};}if(status==="approval")t.approval="MEMBER_CONCRETE_APPROVAL_ONLY";});
    const saved=(await w.findTask(id))!;
    if(status==="waiting"||status==="approval"){
     const {taskNoticeId}=await import("../server/core/task-notice-id");
     const when=Math.max(Date.now(),saved.createdAt+1);
     await store.upsertTaskNotice(dialog.id,taskNoticeId(b.id,saved,status),()=>({role:"assistant",delivery:true,
      text:"**需要你处理**\n\n"+(saved.waiting||saved.approval),at:when,topicTaskId:id,decisionSeq:saved.attentionSeq,tasks:[{id,title,status}]}));
    }
    return saved;
   };
   const first=await create(owner,o,"确认套餐需求","waiting"),second=await create(owner,o,"补充报告范围","waiting");
   const other=await create(member,m,"成员专属确认","approval"),working=await create(owner,o,"模型价格整理","running"),quiet=await create(owner,o,"已归档研究成果","done");
   attentionCases[sample]={bot:b.id,owner:first.matterId!,ownerSecond:second.matterId!,member:other.matterId!,running:working.matterId!,quiet:quiet.matterId!,worker:w,ownerTask:first.id,ownerSecondTask:second.id,memberTask:other.id};
   await create(owner,o,"其他排队事项","queued");
   const actor=sample==="member"?member:sample==="readonly"?viewer:owner;
   headers={Origin:origin,"Content-Type":"application/json"};
   await post("/auth/login",{username:actor.username,password});
   const markResponse=await fetch(origin+"/api/employees/"+b.id+"/matters?view=directory&from="+encodeURIComponent(quiet.id),{headers});
   assert.equal(markResponse.status,200);const oldPreference=(await markResponse.json() as any).focused;
   await post("/employees/"+b.id+"/matter-attention",{matter:oldPreference.id,marked:true,token:oldPreference.attention.token});
   headers=ownerHeaders;
  }
 }
 const attentionBots=Object.fromEntries(Object.entries(attentionCases).map(([k,{worker,...data}])=>[k,data]));
 let overview:any;
 if(!process.env.VEGA_MATTER_SCENARIOS||process.env.VEGA_MATTER_SCENARIOS.includes("matter-overview")){
  const b=await post("/employees",{name:"织女星 · 工作助手",cwd:dir}),agent=await engine.employee.for(b.id);
  await agent.updateProfile(p=>{p.experimentalAlignment=true;});await post("/employees/"+b.id+"/sharing",{userId:viewer.id,access:"read"});
  const dialog=await agent.chat(owner.id);
  await store.append(dialog.id,{role:"user",actorId:owner.id,text:"看看设置页在手机上是否容易找到，让我直接看到改进结果。"});
  await store.append(dialog.id,{role:"assistant",text:"整理好了。在事项里可以看对比清单，复查仍在进行。"});
  async function addMatter(title:string,request:string){
   const m=await store.append(dialog.id,{role:"user",actorId:owner.id,text:request});
   return String((await agent.execute("",{action:"add",kind:"todo",title,text:request},undefined,undefined,[],undefined,{origin:"model_chat",actorId:owner.id,sessionId:dialog.id,dmSource:{session:dialog.id,seq:m.seq!},matterContext:{session:dialog.id,seq:m.seq!}})).value.id);
  }
  const works=await addMatter("优化移动端设置入口","请整理手机端设置页变化，保留原会话和可见权限。");
  await publish(works,[["移动端入口对比清单","账号、通知和外观设置现在可从同一入口打开。"],["复查记录","已核对窄屏下的文字换行与返回路径。"]],undefined,agent,b.id);
  await agent.updateTask(works,t=>{t.status="running";t.revision=0;t.requirementHistory=[version("让用户在手机上一步找到常用设置",0,1,{acceptance:"验证入口清晰可见，返回后保留原会话。",counterexample:"入口藏在更多菜单下。"})];});
  const waiting=await addMatter("确认第二批改进范围","请核对第二批改动，只报告已经验证过的结论，不复制原始任务正文。");
  await agent.updateTask(waiting,t=>{t.status="waiting";t.waiting="优先修复手机端设置入口，还是先统一桌面布局？";t.waitingAssist={title:"选择复查重点",options:[{label:"优先手机端",value:"mobile"},{label:"优先桌面端",value:"desktop"}],allowCustom:false};});
  const waitingTwo=await addMatter("复查第二批报告草稿","检查基线，在本地实现和测试后交付。");
  const waitingSession=await store.newSession({taskId:waitingTwo,employeeId:b.id,ownerId:owner.id,asyncCoordinator:true,cwd:dir});
  const draftText="已检查本地基线，报告目前仅为未完成草稿。".repeat(24);
  const draftRow=await store.append(waitingSession.id,{role:"assistant",model:"fixture/local",text:draftText,calls:[]});
  const question="已保存报告草稿，尚未完成交付核验。可沿用已有结果继续核验，或补充具体要求。\n已完成 检查基线\n未完成步骤：\n2. 本地实现与测试";
  await agent.updateTask(waitingTwo,t=>{t.status="waiting";t.workSession=waitingSession.id;t.planRevision=t.revision||0;
   t.plan=[{content:"检查基线",status:"completed"},{content:"本地实现与测试",status:"pending",dependsOn:[1]}];
   t.waiting=question;t.waitingAssist={title:"核对报告草稿",allowCustom:true,reviewDraft:true,quickActions:[{label:"核对现有结果并交付",reply:"核对现有结果并交付",tone:"primary"}]};
   t.closeoutDraft={session:waitingSession.id,revision:t.revision||0,seq:draftRow.seq!};});
  const failed=await addMatter("第二批改进：修正非法值语义与测试结果","在独立分支修复两处问题，并用真实退出码核验结果。");
  await agent.updateTask(failed,t=>{t.status="running";t.revision=0;t.requirementHistory=[version("在本地用真实退出码判定测试结果")];});
  await agent.updateTask(failed,t=>{t.status="failed";t.finishedAt=Date.now();});
  const lookup=async(id:string)=>(await agent.findTask(id))!.matterId;
  overview={bot:b.id,works,worksMatter:await lookup(works),waiting,waitingMatter:await lookup(waiting),waitingTwo,waitingTwoMatter:await lookup(waitingTwo),failed,failedMatter:await lookup(failed)};
 }
 const fixture={ownerDecisionQuestion,noteTasks,noteMatters,overview,naturalControlBots,correctionBot:correctionBot.id,correctionTasks,compactBot:compactBot.id,compactRoot:compactRoot.id,compactSession:compactSession.id,directSession:legacySession.id,densityLongTitle,attentionBots,unreadBots,sideBot:sideBot.id,sideTask,sideMatter,activeOrderBot:activeOrderBot.id,orderRoot,orderChild,orderMatter,orderWaitingMatter,longActualTag,removedMatter,removedArtifact,removedOpened,removedRecheck,revisionBot:revisionBot.id,revisionTask,revisionMatter,revisionBodies,revisionIds,revisionSession:revisionSession.id,revisionLiveNote,revisionLiveLog,unpublishedTask,unpublishedMatter,unpublishedText,intentBot:intentBot.id,intentA,intentB,intentMatter,responsiveBot:responsiveBot.id,responsiveMatterA,responsiveMatterB,responsiveA,responsiveB,responsiveNote:"谢谢，只讨论乙事项，不执行。",dotMatter,dotRoot,dotChild,dotNote:"谢谢，先讨论，不执行。",clarification,longTitle,rsiBot:rsiBot.id,rsiScan:rsiScan.id,rsiMatter:rsiPlan.matterId,nativeRenewBot:nativeRenewBot.id,nativeRenewMatter,nativeCadenceBots,emptyBot:emptyBot.id,pagedBot:pagedBot.id,botId:bot.id,currentTask,waiting,matterId,otherActiveMatter:(await employee.findTask(activeOther))!.matterId,otherMatter,legacyId,legacyGoal,legacyV1:oldV1.version.id,legacyV2:oldV2.version.id,legacyReport:legacyReport.id,mixedGoal,mixedUpdated,currentGoal,rootGoal,otherGoal,oldGoal,pendingQuestion,privateMarker,password};
 let reopened="",firstTask="",afterLegacyMaterialization:typeof before|undefined;
 let attachedPrevious="";
 transition=async step=>{
  if(step==="revision-publication-live"||step==="revision-publication-restore"){
   const running=step.endsWith("-live");
   await revisionEmployee.updateTask(revisionTask,t=>{t.status=running?"running":"done";t.progress=running?[{at:Date.now(),text:revisionLiveNote}]:[];},{notify:false,schedule:false});
   await revisionEmployee.emitChanged();return;
  }
  if(step==="compact-progress-revoke"){
   headers={Origin:origin,"Content-Type":"application/json"};await post("/auth/login",{username:owner.username,password});
   await post(compactPath+"/sharing",{userId:member.id,access:"revoked"});return;
  }
  if(step.startsWith("compact-progress-")){
   const failed=step.endsWith("-fail");
   await compactWorker.updateTask(compactRetry.id,t=>{t.status=failed?"failed":"sealed";t.finishedAt=Date.now();},{notify:false,schedule:false});
   await compactWorker.updateTask(compactChild.id,t=>{t.progress=failed?[{at:Date.now(),text:"已取得三项原始材料，正核对其中一项差异。"}]:[];},{notify:false,schedule:false});
   await compactWorker.emitChanged();return;
  }
  if(step==="record-add-previous"||step==="record-remove-previous"){
   if(!attachedPrevious){const r=await store.newSession({employeeId:compactBot.id,taskId:compactReport.id,ownerId:owner.id,cwd:dir});attachedPrevious=r.id;await store.append(r.id,{role:"assistant",text:"仅历史执行可见的真实日志"});}
   await compactWorker.updateTask(compactReport.id,t=>{(t as any).previousSessions=step==="record-add-previous"?[compactSession.id,attachedPrevious]:[];},{notify:false,schedule:false});await compactWorker.emitChanged();return;
  }
  if(step==="badge-switch-request"||step==="badge-switch-resolve"){
   // B's pre-existing generic waiting row has no human action. Give
   // only this real UI-switch scenario a genuine owner's question,
   // then restore it to neutral waiting for neighboring ordering tests.
   await activeOrder.updateTask(orderWaiting,t=>{t.waiting=step==="badge-switch-request"?"请确认B事项验收范围":"";});
   await activeOrder.emitChanged();return;
  }
  if(step==="matter-attention-session-refresh"){await attentionCases.session.worker.emitChanged();return;}
  if(step==="matter-attention-session-settle"){
   const actual=attentionCases.session;
   for(const id of [actual.ownerTask,actual.ownerSecondTask])await actual.worker.updateTask(id,t=>{t.status="running";t.waiting="";});
   await actual.worker.emitChanged();return;
  }
  if(step.startsWith("matter-attention-")){
   const sample=step.slice("matter-attention-".length).replace(/-resolve$/,""),actual=attentionCases[sample];assert(actual&&step.endsWith("-resolve"));
   await actual.worker.updateTask(actual.ownerTask,t=>{t.status="running";t.waiting="";});await actual.worker.emitChanged();return;
  }
  if(step.startsWith("workspace-unread-")){
   const [, , sample,action]=step.split("-");
   const actual=unreadCases[sample];assert(actual);
   if(action==="quiet")await actual.worker.updateTask(actual.task,t=>{t.status="queued";t.progress=[{at:Date.now(),text:"内部执行等待资源"}];});
   else if(action==="publish"||action==="publishAgain"){
    const id=String((await actual.worker.execute("",{action:"add",kind:"todo",title:"真实新增结果",text:"新资料已经真正发布"})).value.id);
    await publish(id,[[action==="publish"?"第二份真实资料":"第三份真实资料","这是本次真正新增成果。"]],undefined,actual.worker,actual.bot.id);
    await actual.worker.updateTask(id,t=>{t.status="done";});
   }else throw Error("unknown workspace update action");
   await actual.worker.emitChanged();return;
  }

  if(step==="active-order-queued"||step==="active-order-done"||step==="active-order-running"){
   const status=step.slice("active-order-".length) as "queued"|"done"|"running";
   await activeOrder.updateTask(orderChild,t=>{t.status=status;},{notify:false,schedule:false});await activeOrder.emitChanged();return;
  }
  if(step==="desktop-side-chat-reply-1280"||step==="desktop-side-chat-reply-1920"){
   // Actual persisted DM through the normal host publication/event path.
   assert(await sideEmployee.toChat(sideChat.id,undefined,{role:"assistant",model:"fixture/model",text:"右侧产物已打开时到达的真实对话回复 "+step.slice(-4)},false));
   return;
  }
  if(step==="refresh-remove-recheck-wait"){
   const e=await engine.employee.for(removedRecheck.bot);await e.updateTask(removedRecheck.child,t=>{t.status="queued";},{notify:false,schedule:false});await e.emitChanged();return;
  }
  if(step==="refresh-remove-matter-slot"||step==="refresh-remove-artifact-slot"||step==="refresh-remove-opened-slot"||step==="refresh-remove-recheck-slot"){
   const target=step==="refresh-remove-matter-slot"?removedMatter:step==="refresh-remove-artifact-slot"?removedArtifact:step==="refresh-remove-recheck-slot"?removedRecheck:removedOpened,e=await engine.employee.for(target.bot);
   headers={Origin:origin,"Content-Type":"application/json"};await post("/auth/login",{username:owner.username,password});
   await e.updateTask(target.child,t=>{t.status="done";},{notify:false,schedule:false});
   await post("/employees/"+target.bot+"/control",{id:target.child,action:"remove"});
   assert.equal(await e.findTask(target.child),undefined);assert(await e.findTask(target.root),"independent actual root retained");
   await e.emitChanged();return;
  }
  if(step==="responsive-tag-long"||step==="responsive-tag-reset"){
   headers={Origin:origin,"Content-Type":"application/json"};await post("/auth/login",{username:owner.username,password});
   await post("/employees/"+responsiveBot.id+"/tags",{ids:[responsiveB],tag:step.endsWith("reset")?"修订组":longActualTag});await responsive.emitChanged();return;
  }
  if(step==="stable-refresh-revoke"||step==="stable-refresh-restore"){
   headers={Origin:origin,"Content-Type":"application/json"};await post("/auth/login",{username:owner.username,password});
   await post(revisionPath+"/sharing",{userId:member.id,access:step.endsWith("restore")?"use":"revoked"});return;
  }
  if(step==="refresh-paged-queued"||step==="refresh-paged-running"){
   await responsive.updateTask(responsiveA,t=>{t.status=step.endsWith("queued")?"queued":"running";},{notify:false,schedule:false});
   await responsive.emitChanged();return;
  }
  if(step.startsWith("resource-wait-")){
   const status=step.slice("resource-wait-".length) as "queued"|"running"|"waiting"|"done";
   assert(["queued","running","waiting","done"].includes(status));
   await revisionEmployee.updateTask(revisionTask,t=>{t.status=status;},{notify:false,schedule:false});
   await revisionEmployee.emitChanged();return;
  }
  if(step==="intent-restore-a"){await intentEmployee.updateTask(intentA,t=>{t.status="running";});await intentEmployee.emitChanged();return;}
  if(step==="intent-annotation-replace"){
   await correctionEmployee.updateTask(noteTasks[777],t=>{t.revision=1;t.requirementHistory!.push({...t.requirementHistory!.at(-1)!,version:2,revision:1,at:Date.now(),goal:"已更新的供应商报价意图"});});
   await correctionEmployee.emitChanged();return;
  }
  if(step==="intent-correction-refresh"){await correctionEmployee.emitChanged();return;}
  if(step==="intent-finish-a"){await intentEmployee.updateTask(intentA,t=>{t.status="done";});await intentEmployee.emitChanged();return;}
  if(step==="intent-revoke"){headers={Origin:origin,"Content-Type":"application/json"};await post("/auth/login",{username:owner.username,password});await post(intentPath+"/sharing",{userId:member.id,access:"revoked"});return;}
  if(step==="first"){
    firstTask=(await empty.execute("",{action:"add",kind:"todo",title:"首个新事项",text:"第一次异步创建"})).value.id;
    await empty.updateTask(firstTask,t=>{t.status="running";t.revision=0;t.requirementHistory=[version("最初生效目标",0,1)];});
    await empty.emitChanged();return;
  }
  if(step==="intent-revised"){
    await empty.updateTask(firstTask,t=>{t.revision=1;t.requirementHistory!.push(version("调整后的生效目标",1,2));});
    await empty.emitChanged();return;
  }
  if(step==="intent-ended"){await empty.updateTask(firstTask,t=>{t.status="done";});await empty.emitChanged();return;}
  const close=async(id:string)=>employee.updateTask(id,t=>{t.status="done";t.finishedAt=t.createdAt+100;},{notify:false,schedule:false});
  if(step==="legacy-materialized"){
   await employee.updateTask(legacyChild.id,t=>{t.progress=[{at:Date.now(),text:"正常刷新旧续作进度"}];});
   const actual=await employee.findTask(legacyId);assert(actual?.matterId);assert.equal((await employee.findTask(legacyChild.id))?.matterId,actual?.matterId);
   afterLegacyMaterialization=await store.all("SELECT id,data FROM objects WHERE kind=? ORDER BY id","matter:"+bot.id);
   assert.equal(afterLegacyMaterialization.length,before.length+1);
   assert.deepEqual(afterLegacyMaterialization.filter(r=>r.id!==actual!.matterId),before);
  }else if(step==="mixed-revised"){
   await store.putEmployeeTask(bot.id,mixed.id,true,mixed.createdAt,JSON.stringify({...mixed,revision:1,requirementHistory:[version(mixedUpdated,1,2,{at:now+1002})]}));
  }else if(step==="mixed-original"){
   await store.putEmployeeTask(bot.id,mixed.id,true,mixed.createdAt,JSON.stringify(mixed));
  }else if(step==="live-publication"){
   // Another real publication while the selected matter is open. The user
   // never creates a fresh matter just to see a new outcome.
   const id=await retry();await publish(id,[["新到的补充资料","这份资料在用户打开事项后实际发布。"]]);await close(id);
  }else if(step==="anchor"){
   await close(waiting);
   await employee.updateTask(activeOther,t=>{t.status="approval";},{notify:false,schedule:false});
  }else if(step==="remaining"){
   for(const id of [...earlierIds,currentTask,early,activeOther])await close(id);
   await close(legacyId);await close(legacyChild.id);
   await store.putEmployeeTask(bot.id,mixed.id,false,mixed.createdAt,JSON.stringify({...mixed,status:"done"}));
  }else if(step==="again"){
   reopened=await retry();await employee.updateTask(reopened,t=>{t.status="waiting";t.title="新的活跃续作";t.requirementHistory=[version("新一轮当前要求")];});
  }else throw Error("unknown fixture action");
  await employee.emitChanged();
 };
 revoke=async()=>{
  // The complete real multi-viewport suite intentionally creates more
  // than the account's 20 physical browser sessions. The original setup
  // login is evicted by policy; obtain a fresh actual administrator grant.
  headers={Origin:origin,"Content-Type":"application/json"};
  await post("/auth/login",{username:owner.username,password});
  await post(botPath+"/sharing",{userId:member.id,access:"revoked"});
 };
 await writeFile(join(dir,"index.html"),'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><output id="result" style="position:fixed;left:-9999px">pending</output><script>window.__matterFixtureStage="HTML bootstrap";window.addEventListener("error",e=>{window.__matterFixtureError=e.error?.name||e.target?.tagName||"Error";},true);window.addEventListener("unhandledrejection",e=>{window.__matterFixtureError=e.reason?.name||"UnhandledRejection";});window.__matterFixture='+JSON.stringify(fixture).replace(/</g,"\\u003c")+'</script><script type="module" src="/tests/matter-intent-app.browser-fixture.js"></script>');
 // Reading a conclusion may use the selected version and one scoped
 // evidence slice; never pay for an LLM to reinterpret a timeline.
 const provider=t.mock.method(engine.providers,"chat",async()=>{throw Error("read-only matter view invoked an LLM");});
 const browser=process.env.VEGA_CHROME_PATH||"chromium",url=origin+"/.tmp/"+basename(dir)+"/index.html";
 const shotDir=process.env.VEGA_MATTER_SCREENSHOTS;
 if(shotDir)await mkdir(shotDir,{recursive:true});
 const only=process.env.VEGA_MATTER_SCENARIOS?.split(",").filter(Boolean);
 const scenarios=[[320,"responsive-reading"],[390,"responsive-reading"],[1440,"responsive-reading"],[390,"matter-note-apply"],[1440,"matter-note-apply"],[390,"intention-annotation-stale"],[390,"intention-annotation-preview"],[1440,"intention-annotation-preview"],[390,"intention-annotations"],[1440,"intention-annotations"],[390,"matter-overview-draft"],[1440,"matter-overview-draft"],[390,"matter-overview-working"],[1440,"matter-overview-working"],[390,"matter-overview-failed"],[1440,"matter-overview-failed"],[390,"matter-overview-waiting"],[1440,"matter-overview-waiting"],[390,"matter-overview-banner"],[1440,"matter-overview-banner"],[390,"matter-overview-readonly"],[1440,"matter-overview-readonly"],[390,"compact-progress"],[1280,"compact-progress"],[1920,"compact-progress"],[390,"compact-progress-shared"],[390,"compact-progress-rsi"],[390,"record-direct"],[1280,"record-direct"],[390,"record-multiple"],[390,"record-shared"],[390,"record-late"],[390,"matter-attention"],[1280,"matter-attention"],[1920,"matter-attention"],[390,"matter-attention-readonly"],[1920,"matter-attention-member"],[1920,"matter-attention-session-race"],[390,"workspace-unread"],[1280,"workspace-unread"],[1920,"workspace-unread"],[390,"workspace-unread-readonly"],[390,"workspace-unread-matter"],[1920,"workspace-unread-matter"],[1280,"desktop-side-panel"],[1440,"desktop-side-panel"],[1920,"desktop-side-panel"],[390,"desktop-side-panel"],[1280,"desktop-side-panel-readonly"],[1280,"desktop-side-panel-artifacts"],[1920,"desktop-side-panel-artifacts"],[1280,"desktop-side-panel-switch"],[1280,"chat-side-matter-link"],[1920,"chat-side-matter-link"],[1280,"desktop-side-badge-switch"],[390,"active-order"],[1280,"active-order"],[390,"active-order-readonly"],[390,"active-order-directory"],[390,"refresh-remove-recheck-slot"],[390,"refresh-remove-matter-slot"],[390,"refresh-remove-artifact-slot"],[390,"refresh-remove-opened-slot"],[390,"refresh-pending-older"],[320,"responsive-tag-long"],[390,"responsive-tag-long"],[1280,"responsive-tag-long"],[390,"refresh-matter"],[1280,"refresh-matter"],[390,"refresh-artifact"],[390,"refresh-matter-revoke"],[390,"refresh-artifact-revoke"],[390,"refresh-paged-matter"],[390,"refresh-paged-artifact"],[390,"refresh-ended-intent"],[390,"chat-matter-link"],[1280,"chat-matter-link"],[390,"rsi-record-fallback"],[390,"rsi-native-regrant"],[1280,"rsi-native-regrant"],[390,"rsi-native-regrant-readonly"],[390,"rsi-cadence-active"],[1280,"rsi-cadence-active"],[390,"rsi-natural-control"],[1280,"rsi-natural-control"],[390,"rsi-cadence-active-readonly"],[390,"unified-shell"],[1280,"unified-shell"],[390,"unified-shell-readonly"],[390,"revision-reference"],[1280,"revision-reference"],[390,"intention-markdown"],[1280,"intention-markdown"],[390,"matter-revisions"],[1280,"matter-revisions"],[390,"matter-revisions-readonly"],[390,"artifact-directory-compact"],[1280,"artifact-directory-compact"],[1920,"artifact-directory-compact"],[390,"artifact-header-layout"],[768,"artifact-header-layout"],[1280,"artifact-header-layout"],[1920,"artifact-header-layout"],[390,"artifact-header-readonly"],[1920,"artifact-header-readonly"],[320,"artifacts"],[390,"artifacts"],[1280,"artifacts"],[390,"artifact-readonly"],[390,"artifact-cross-bot"],[390,"artifact-versions"],[390,"artifact-preview"],[1920,"artifact-preview"],[390,"artifact-revoke"],[390,"intention-correction"],[1280,"intention-correction"],[320,"intentions"],[390,"intentions"],[420,"intentions"],[1280,"intentions"],[390,"intention-readonly"],[390,"intention-cross-bot"],[390,"intention-live"],[390,"intention-revoke"],[320,"navigation"],[390,"navigation"],[1280,"navigation"],[390,"nav-cold"],[390,"nav-cold-readonly"],[320,"rsi"],[390,"rsi"],[1280,"rsi"],[390,"rsi-readonly"],[320,"dot-directory"],[390,"dot-directory"],[320,"dot"],[390,"dot"],[1280,"dot"],[390,"source"],[320,"responsive"],[360,"responsive"],[390,"responsive"],[1024,"responsive"],[1280,"responsive"],[1440,"responsive"],[1920,"responsive"],[320,"directory"],[320,"history"],[390,"history"],[1280,"history"],[320,"owner"],[390,"owner"],[1280,"owner"],[390,"readonly"],[390,"revoke"],[390,"lifecycle"],[390,"first"],[390,"pages"],[390,"compact-progress-revoke"],[1280,"desktop-side-panel-virtual"],[1920,"desktop-side-panel-virtual"]] as const;
 let seededVirtualHistory=false;
 for(const [width,scenario] of scenarios){if(only&&!only.includes(scenario))continue;
  if(scenario==="desktop-side-panel-virtual"&&!seededVirtualHistory){
   seededVirtualHistory=true;
   for(let i=29;i<=180;i++)await store.append(sideChat.id,{role:"assistant",model:"fixture/model",text:"真实历史对话 "+String(i).padStart(2,"0")+"："+"这是已经保存的对话记录，用来检查打开右侧工作区以后会话没有丢失。保留当前位置，并继续输入原有草稿。".repeat(7)});
  }
  const timingScenario=scenario==="rsi-cadence-active",naturalScenario=scenario==="rsi-natural-control",savedConfig=timingScenario||naturalScenario?await store.get("config",{}):undefined;
  if(timingScenario||naturalScenario)await store.put("config",{model:"p/m",scenes:{lightweight:["p/m"]},provider:{p:{api:"openai-completions",baseURL:"http://127.0.0.1:1",models:{m:{limit:{context:128000,output:8192}}}}}});
  try{
  const started=Date.now();console.log("[matter-fixture] START "+width+" "+scenario);
  const headerLayout=scenario.startsWith("artifact-header-"),baselineHeader=headerLayout&&process.env.VEGA_PUBLICATION_HEADER_BASELINE==="1";
  const output=await browserFixtureResult(browser,url+"?scenario="+scenario+(baselineHeader?"&baseline=1":""),join(dir,"profile-"+width+"-"+scenario),{width,touch:width===390&&scenario.startsWith("intention-annot"),allowFixtureTap:width===390&&scenario.startsWith("intention-annot"),height:scenario==="record-direct"&&width===390?460:900,timeoutMs:50000,matterDiagnostics:true,allowFixtureTab:scenario==="responsive"||scenario==="responsive-reading"||headerLayout,allowFixtureKey:scenario.startsWith("desktop-side-panel")&&!scenario.endsWith("readonly")||headerLayout,allowPopups:scenario==="matter-revisions"||headerLayout,...(shotDir&&(headerLayout?{screenshotPath:join(shotDir,width+"-"+scenario+".png")}:{screenshot:join(shotDir,width+"-"+scenario+".png")}))});
  if(headerLayout){assert.match(output,/^PASS_HEADER /,width+" "+scenario+": "+output);console.log("[publication-header] "+output.slice(12));}
  else assert.equal(output,"PASS",width+" "+scenario+": "+output);
  if(["matter-attention","matter-attention-readonly","matter-attention-member"].includes(scenario)){
   const data=attentionCases[scenario==="matter-attention-member"?"member":scenario==="matter-attention-readonly"?"readonly":String(width)];
   const first=await data.worker.findTask(data.ownerTask),second=await data.worker.findTask(data.ownerSecondTask),memberApproval=await data.worker.findTask(data.memberTask);
   assert.equal(first?.matterId,data.owner);assert.equal(second?.matterId,data.ownerSecond);assert.equal(memberApproval?.matterId,data.member);
   assert.equal(second?.status,"waiting","independent owner obligation is unchanged");
   if(scenario==="matter-attention"){
    assert.equal(first?.status,"queued");assert.equal(first?.revision,1,"one real answer, not two actions");
    assert.match(first!.answer!,/使用本地测试/);assert.deepEqual(first?.lastAssistChoice?.options,[{index:0,key:"local",label:"使用本地测试"}]);
    assert.equal(memberApproval?.status,"approval","answer did not mutate another actor's approval");
   }else{
    assert.equal(first?.status,"waiting","shared reader did not answer the owner's prompt");
    if(scenario==="matter-attention-member"){assert.equal(memberApproval?.status,"cancelled");assert.equal(memberApproval?.result,"审批被驳回");}
    else assert.equal(memberApproval?.status,"approval","read-only viewer did not change approval");
   }
  }
  console.log("[matter-fixture] PASS "+width+" "+scenario+" ("+(Date.now()-started)+"ms)");
  if(timingScenario){const target=nativeCadenceBots[width],worker=await engine.employee.for(target.id),dialog=await worker.chat(owner.id);
    const end=Date.now()+8000;while(engine.active.has(dialog.id)&&Date.now()<end)await new Promise(r=>setTimeout(r,20));
    const rows=(await worker.state({runs:false})).tasks.filter(r=>r.rsi?.kind==="plan");assert.equal(rows.length,1);assert.equal(rows[0].id,target.grant);assert.equal(rows[0].text,target.direction);assert.equal(rows[0].rsi?.cadence?.intervalMinutes,45);assert.equal(provider.mock.callCount(),0);
  }
  if(naturalScenario){const target=naturalControlBots[width],worker=await engine.employee.for(target.id),dialog=await worker.chat(owner.id);
    const end=Date.now()+8000;while(engine.active.has(dialog.id)&&Date.now()<end)await new Promise(r=>setTimeout(r,20));
    const rows=(await worker.state({runs:false})).tasks.filter(r=>r.rsi?.kind==="plan");assert.equal(rows.length,2);
    assert.equal(rows.find(t=>t.id===target.first)?.rsi?.control?.action,"resume");
    assert.equal(rows.find(t=>t.id===target.second)?.rsi?.control?.action,"pause");
  }
  }finally{if(timingScenario||naturalScenario)await store.put("config",savedConfig);if(scenario.startsWith("compact-progress")&&!scenario.endsWith("rsi"))await transition?.("compact-progress-restore");}
 }
 assert.equal(provider.mock.callCount(),0);
 if(!only||only.includes("matter-note-apply")){
  for(const w of [2390,3440]){const task=await correctionEmployee.findTask(noteTasks[w]);assert.equal(task?.matterId,noteMatters[w]);assert.equal(task?.revision,1);assert.match(task!.lastSupplement!,/原事项内的意图更正/);}
 }
 if(!only||only.includes("intention-annotations")){
  for(const id of [noteTasks[390],noteTasks[1440]]){
   const t=await correctionEmployee.findTask(id);assert.equal(t?.revision,1);assert(t?.supplementPending);assert.match(t!.lastSupplement!,/这一处换算为港币/);
   const messages=(await store.sharedMessages(correctionDialog.id)).rows.filter(m=>m.intentAnnotation?.taskId===id);
   assert.equal(messages.length,1);assert.deepEqual(messages[0].intentAnnotation?.notes,[
    {field:"acceptance",start:"报价按原币记录。最终比较时使用".length,quote:"原币金额",comment:"这一处换算为港币"},
    {field:"constraints",start:0,quote:"仅采用已确认的报价单。",comment:"也接受供应商的盖章确认函"}]);
  }
 }
 if(!only||only.includes("intention-correction")){
  for(const [width,id] of Object.entries(correctionTasks)){
   const t=await correctionEmployee.findTask(id);assert.equal(t?.lastSupplement,"这里按港币而非人民币 "+width);assert.equal(t?.revision,1);
  }
 }
 if(!only||only.includes("dot-reply")){
  await store.put("config",{model:"p/m",scenes:{lightweight:["p/m"]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{m:{limit:{context:128000,output:8192}}}}}});
  let replies=0;const count=(await employee.state({runs:false})).tasks.length;
  engine.providers.chat=async()=>{replies++;return {role:"assistant",text:"收到，先讨论，不执行。"};};
  const output=await browserFixtureResult(browser,url+"?scenario=dot-reply",join(dir,"profile-dot-reply"),{width:390,height:900,timeoutMs:50000,...(shotDir&&{screenshot:join(shotDir,"390-dot-reply.png")})});
  assert.equal(output,"PASS",output);const end=Date.now()+8000;while(engine.active.has(dotDialog.id)&&Date.now()<end)await new Promise(r=>setTimeout(r,20));
  assert.equal(replies,1,"lost acknowledgement retries one normal conversational reply only");assert.equal((await employee.state({runs:false})).tasks.length,count);
  const sent=(await store.sharedMessages(dotDialog.id)).rows.filter(x=>x.role==="user"&&x.text===fixture.dotNote);assert.equal(sent.length,1);assert.equal(sent[0].matterReply?.matterId,dotMatter);
 }
 if(!only||only.includes("responsive-reply")){
  await store.put("config",{model:"p/m",scenes:{lightweight:["p/m"]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{m:{limit:{context:128000,output:8192}}}}}});
  let replies=0;const count=(await responsive.state({runs:false})).tasks.length;
  engine.providers.chat=async()=>{replies++;return {role:"assistant",text:"收到，仅讨论乙事项。"};};
  const output=await browserFixtureResult(browser,url+"?scenario=responsive-reply",join(dir,"profile-responsive-reply"),{width:1280,height:900,timeoutMs:50000,...(shotDir&&{screenshot:join(shotDir,"1280-responsive-reply.png")})});
  assert.equal(output,"PASS",output);const end=Date.now()+8000;while(engine.active.has(responsiveDialog.id)&&Date.now()<end)await new Promise(r=>setTimeout(r,20));
  assert.equal(replies,1);assert.equal((await responsive.state({runs:false})).tasks.length,count);
  const got=(await store.sharedMessages(responsiveDialog.id)).rows.filter(x=>x.role==="user"&&x.text===fixture.responsiveNote);assert.equal(got.length,1);assert.equal(got[0].matterReply?.matterId,responsiveMatterB);assert.equal(got[0].matterReply?.anchorTaskId,responsiveB);assert.match(got[0].matterReply?.proof||"",/^[a-f0-9]{64}$/);
 }
 if(only)return;
 assert(afterLegacyMaterialization);
 assert.deepEqual(await store.all("SELECT id,data FROM objects WHERE kind=? ORDER BY id","matter:"+bot.id),afterLegacyMaterialization,"GET/viewing must not create another matter");
 assert.equal((await employee.findTask(legacyId))!.matterId,(await employee.findTask(legacyChild.id))!.matterId,"old root and child are now one real matter");
});
