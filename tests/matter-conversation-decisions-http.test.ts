import {test} from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createApp,toNodeListener} from "h3";
import {Catalog} from "../server/core/catalog";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import {taskNoticeId} from "../server/core/task-notice-id";
import {assistPromptKey} from "../shared/task-assist";
import {botDialog} from "../server/core/bot-sharing";
import {createHash} from "node:crypto";
import {indexMatterClarification} from "../server/core/matter-outcomes";

test("private original decision timeline: legacy unindexed prompt, actual reply, stale and shared authorization",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-attention-")),app=createApp().use(authMiddleware).use("/api",apiHandler),server=createServer(toNodeListener(app));
 await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
 const origin="http://127.0.0.1:"+(server.address() as AddressInfo).port,setupToken="fictional-attention-fixture";
 const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"state.db"),VEGA_TOKEN:setupToken,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"},previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 let shutdown:(()=>Promise<void>)|undefined;
 t.after(async()=>{await new Promise<void>(r=>server.close(()=>r()));await shutdown?.();for(const[k,v] of previous)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true});});
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const instance=await initialize("","");instance.engine.employee.closed=true;shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
 const {store,engine}=instance,password="synthetic-attention-fixture-password";
 type Headers=Record<string,string>;
 let headers:Headers={Origin:origin,"Content-Type":"application/json"};
 const request=async(path:string,body?:object,expected=200,from=headers)=>{
  const res=await fetch(origin+"/api"+path,{method:body?"POST":"GET",headers:from,...(body&&{body:JSON.stringify(body)})}),data=await res.json() as any;
  assert.equal(res.status,expected,path+" "+JSON.stringify(data).slice(0,300));
  if(["/auth/setup","/auth/login"].includes(path))headers={...headers,Cookie:res.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":data.csrfToken};return data;
 };
 const {user:owner}=await request("/auth/setup",{setupToken,username:"attention-owner",password}),ownerHeaders=headers;
 const alice=await instance.auth.add({username:"attention-alice",role:"operator",password});
 const viewer=await instance.auth.add({username:"attention-viewer",role:"viewer",password});
 const outsider=await instance.auth.add({username:"attention-outsider",role:"operator",password});
 const bot=await request("/employees",{name:"个人关注测试",cwd:dir}),base="/employees/"+bot.id,employee=await engine.employee.for(bot.id);
 await request(base+"/sharing",{userId:alice.id,access:"use"});await request(base+"/sharing",{userId:viewer.id,access:"read"});
 const login=async(name:string)=>{headers={Origin:origin,"Content-Type":"application/json"};await request("/auth/login",{username:name,password});return headers;};
 const aliceHeaders=await login(alice.username),viewerHeaders=await login(viewer.username),outsiderHeaders=await login(outsider.username);headers=ownerHeaders;
 let modelCalls=0;engine.providers.chat=async()=>{modelCalls++;throw Error("unexpected provider");};
 const aDialog=await botDialog(employee,alice),oDialog=await botDialog(employee,owner);
 async function add(who:any,dialog:any,title:string,status:string,question?:string){
  const row=await store.append(dialog.id,{role:"user",actorId:who.id,text:title});
  const task=String((await employee.execute("",{action:"add",kind:"todo",title,text:title},undefined,undefined,[],undefined,{origin:"model_chat",actorId:who.id,sessionId:dialog.id,dmSource:{session:dialog.id,seq:row.seq!},matterContext:{session:dialog.id,seq:row.seq!}})).value.id);
  await employee.updateTask(task,t=>{t.status=status;if(status==="waiting")t.waiting=question||"";if(status==="approval")t.approval=question||"";});
  const saved=await employee.findTask(task);assert(saved?.matterId,"actual task must have a registered matter");
  return {...saved,matterId:saved.matterId};
 }
 const ordinary=await add(owner,oDialog,"早先已建立的任务","queued"), other=await add(alice,aDialog,"其他成员专属任务","waiting","别人的审批问题");
 const launch={...ordinary,status:"waiting",waiting:"最初的真实问题",attentionSeq:1,waitingAssist:{kind:"choice",options:[{label:"本次范围",id:"range"}],allowCustom:true,capturedAt:Date.now()}};
 // Simulate the stored shape of an older unindexed task: an actual membership
 // and original chat notice exist, but there is no native decision feed row.
 await store.putEmployeeTask(bot.id,launch.id,true,launch.createdAt,JSON.stringify(launch));
 const hostNotice=async(t:any,question:string,at:number)=>await store.upsertTaskNotice(oDialog.id,taskNoticeId(bot.id,t,"waiting"),()=>({role:"assistant",delivery:true,
  text:"**需要你处理**\n\n"+question,at,topicTaskId:t.id,decisionSeq:t.attentionSeq,tasks:[{id:t.id,title:t.title,status:"waiting"}]}));
 const sent=await hostNotice(launch,launch.waiting,Math.max(Date.now(),launch.createdAt+10));
 assert(sent?.row.seq);
 const route=base+"/tasks/"+launch.id+"/matter-decisions?task="+encodeURIComponent(launch.id);
 const fetchCurrent=()=>request(route),compact=()=>request(route+"&current=1"),page=await fetchCurrent(),first=page.cards.find((c:any)=>c.current);
 assert(first?.decision&&first.key.startsWith("q."),JSON.stringify(page));
 assert.equal(first.at,sent.row.at);assert.equal(first.text,launch.waiting);assert.equal(page.matterId,ordinary.matterId);assert(first.at>ordinary.createdAt);
 // A real quoted conversation message is historical speech, not consent.
 const casual=await store.append(oDialog.id,{role:"user",actorId:owner.id,topicTaskId:launch.id,text:"稍后再判断",quote:await store.quote(oDialog.id,sent.row.seq)});
 const conversation=await fetchCurrent();assert(conversation.cards.some((c:any)=>c.kind==="decision_reply"&&c.at===casual.at&&c.title==="你回复了提问"&&!c.answerNotice),"casual quoted speech is not the authoritative answer receipt");
 assert.equal((await employee.findTask(launch.id))?.status,"waiting");
 const currentOnly=await compact();assert.deepEqual(currentOnly.cards,[first],"actual quoted speech is never a second overview node");
 const body=(card:any,answer="继续原任务")=>({id:launch.id,action:"answer",text:answer,expectedPrompt:assistPromptKey(card.decision.task),
  matterDecision:{matter:ordinary.matterId,anchor:launch.id,event:card.key,binding:card.decision.binding}});
 // Other members and viewers cannot pull private prompts or use its binding.
 const foreign=await request(route,undefined,200,aliceHeaders);assert.deepEqual(foreign.cards,[]);
 await request(route,undefined,403,viewerHeaders);
 await request(base+"/control",body(first),409,aliceHeaders);
 await request(base+"/control",body(first),403,viewerHeaders);
 // Replace the live original question on the same task, then preserve both
 // actual answer events, not a mutable copy of the newest task snapshot.
 await employee.updateTask(launch.id,t=>{t.waiting="更新后的真实问题";t.waitingAssist={kind:"choice",options:[{label:"本次范围",id:"range"}],allowCustom:true,capturedAt:Date.now()};});
 const freshTask=(await employee.findTask(launch.id))!,freshNotice=await hostNotice(freshTask,freshTask.waiting!,Math.max(Date.now(),sent.row.at!+10));
 const latest=await fetchCurrent(),active=latest.cards.find((c:any)=>c.current);
 assert(active&&active.decision&&active.key!==first.key&&active.at===freshNotice!.row.at);
 assert.equal(latest.cards.filter((c:any)=>c.current).length,1);
 assert(latest.cards.some((c:any)=>c.kind==="decision"&&!c.current&&!c.decision&&c.text.includes("最初的真实问题")));
 await request(base+"/control",body(first),409);
 await request(base+"/control",body(active));
 await request(base+"/control",body(active),409);
 const chatControl=async(card:any)=>{
  const {matterDecision,...payload}=body(card);
  return await fetch(origin+"/api"+base+"/control",{method:"POST",headers:ownerHeaders,body:JSON.stringify(payload)});
 };
 assert(!(await chatControl(active)).ok,"a second answer from the original chat cannot repeat an accepted matter action");
 const task=(await employee.findTask(launch.id))!;
 assert.equal(task.status,"queued");assert.equal(task.matterId,ordinary.matterId);assert.equal((await employee.findTask(other.id))?.status,"waiting");
 const history=await fetchCurrent(),reply=history.cards.find((c:any)=>c.kind==="decision_reply"&&c.text==="继续原任务");
 assert(reply&&reply.at>=active.at&&reply.key!==active.key&&history.cards.every((c:any)=>!c.current&&!c.decision),JSON.stringify(history));
 assert(history.cards.every((c:any,i:number)=>i===0||history.cards[i-1].at>=c.at),"actual newest event first");
 const feed=await request(base+"/tasks/"+launch.id+"/matter-feed?lane=timeline");
 const originalAnswer=feed.cards.find((c:any)=>c.kind==="clarification"&&c.answerNotice);
 assert(originalAnswer,"native clarification retains exact answer linkage for original history");
 assert.deepEqual((await compact()).cards,[],"compact current projection drops settled original and reply");
 const unified=base+"/tasks/"+launch.id+"/matter-feed?lane=timeline&unified=1";
 const overview=await request(unified);
 assert(!overview.cards.some((c:any)=>c.kind==="decision"||c.kind==="clarification"&&c.answerNotice),"answered original and its indexed reply must not be progress nodes");
 const originalExact=await request(unified+"&exact="+encodeURIComponent(originalAnswer.key));assert.equal(originalExact.card.text,"继续原任务");
 // Genuine product before a crowded history of indexed answers: SQL-side
 // filtering must not consume page budget or hide the older publication.
 const session=await store.newSession({employeeId:bot.id,taskId:launch.id,ownerId:owner.id,cwd:dir});
 await employee.updateTask(launch.id,t=>{t.status="running";t.workSession=session.id;t.plan=[{content:"已确认产物",status:"in_progress"}];});
 employee.busy.set(launch.id,{session:session.id,computer:false});
 try{const msg=await store.append(session.id,{role:"assistant",model:"fixture/model",text:"旧但重要的公开产物"});const published=await employee.execute(launch.id,{action:"progress",text:"已发布",stepOutput:{step:1,label:"重要产物",ref:msg.seq}});assert(published.value?.stepOutput,JSON.stringify(published.value));}
 finally{employee.busy.delete(launch.id);}
 const present=(await employee.findTask(launch.id))!;
 const hash=(value:string)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
 // Synthetic replay of the authenticated index entry point (same original
 // task and stored answer coordinates, distinct revisions); do not mutate
 // history to simulate a hidden row. A genuine ordinary clarification must survive.
 await store.transaction(async()=>{
  for(let i=0;i<130;i++){
   const answer="历史已回复 "+i,source=await store.append(oDialog.id,{role:"user",text:answer,actorId:owner.id,topicTaskId:launch.id,taskControlEcho:i>=125||undefined,quote:await store.quote(oDialog.id,freshNotice!.row.seq!)});
   await indexMatterClarification(store,bot.id,owner.id,present,{actor:owner.id,revision:i+100,text:answer,sourceDigest:hash(answer),source:{session:oDialog.id,seq:source.seq!},...(i<125&&{answerNotice:freshNotice!.row.taskNoticeId})});
  }
  const text="保留这一条独立重要补充",source=await store.append(oDialog.id,{role:"user",text,actorId:owner.id,topicTaskId:launch.id});
  await indexMatterClarification(store,bot.id,owner.id,present,{actor:owner.id,revision:999,text,sourceDigest:hash(text),source:{session:oDialog.id,seq:source.seq!}});
  const quoted="再次引用已答旧问题：新增无障碍范围，不是旧回答",followup=await store.append(oDialog.id,{role:"user",text:quoted,actorId:owner.id,topicTaskId:launch.id,quote:await store.quote(oDialog.id,freshNotice!.row.seq!)});
  await indexMatterClarification(store,bot.id,owner.id,present,{actor:owner.id,revision:1000,text:quoted,sourceDigest:hash(quoted),source:{session:oDialog.id,seq:followup.seq!}});
 });
 const pageRows:any[]=[];let cursor:string|undefined;
 for(let n=0;n<20;n++){
  const p=await request(unified+"&limit=1"+(cursor?"&before="+encodeURIComponent(cursor):""));
  pageRows.push(...p.cards);if(!p.before)break;assert(p.before!==cursor);cursor=p.before;
 }
 assert(pageRows.some(c=>c.kind==="step"&&c.title==="重要产物"),"old genuine product is not lost behind hidden answer pages");
 assert(pageRows.some(c=>c.kind==="clarification"&&c.text==="保留这一条独立重要补充"),"standalone authenticated supplement retained");
 assert(pageRows.some(c=>c.kind==="clarification"&&c.text==="再次引用已答旧问题：新增无障碍范围，不是旧回答"),"quoting an old answered question must not conceal a new independent supplement");
 assert(!pageRows.some(c=>c.kind==="clarification"&&(c.answerNotice||c.text?.startsWith("历史已回复 "))),"explicitly marked and older quoted reply duplicates suppressed");
 assert.equal(new Set(pageRows.map(c=>c.key)).size,pageRows.length);
 await employee.updateTask(launch.id,t=>{t.status="queued";});
 const actions=await store.matterDecisionMessages(oDialog.id,[launch.id]);assert.equal(actions.filter(m=>m.taskControlEcho&&m.text==="继续原任务").length,1);
 await request(base+"/tasks/"+launch.id+"/matter-decisions?task="+other.id,undefined,200,ownerHeaders).then(v=>assert(!JSON.stringify(v).includes("别人的审批问题")));
 const nextQuestion="再次等待的独立问题\n"+("这次必须完整理解新范围。".repeat(100));
 await employee.updateTask(launch.id,t=>{t.status="waiting";t.waiting=nextQuestion;t.waitingAssist={kind:"choice",options:[{id:"new",label:"新范围"}],allowCustom:true,capturedAt:Date.now()};});
 const newestTask=(await employee.findTask(launch.id))!,newestNotice=await hostNotice(newestTask,newestTask.waiting!,Math.max(Date.now(),freshNotice!.row.at!+10));
 assert(newestNotice?.row.seq);
 const newerPage=await fetchCurrent(),newerDecision=newerPage.cards.find((c:any)=>c.current);
 assert(newerDecision?.decision&&newerDecision.text===nextQuestion&&newerDecision.key!==active.key,"direct controls keep the complete original normal question");
 assert.deepEqual((await compact()).cards.map((c:{key:string})=>c.key),[newerDecision.key],"a fresh pending question is not hidden with its predecessor");
 assert(!(await chatControl(active)).ok,"old chat prompt must not answer a newer waiting question on the same task");
 await request(base+"/control",body(active),409);
 assert.equal((await employee.findTask(launch.id))?.status,"waiting");
 // 256 bounded recent rows must never conceal the still-current question
 // or remove actual quoted sources from the recent replies.
 const quote=await store.quote(oDialog.id,sent.row.seq!);
 await store.transaction(async()=>{for(let i=0;i<257;i++)await store.append(oDialog.id,{role:"user",actorId:owner.id,topicTaskId:launch.id,text:"历史讨论 "+i,at:newestNotice!.row.at!+1,quote});});
 const crowded=await fetchCurrent();
 assert(crowded.cards.some((c:any)=>c.current&&c.key===newerDecision.key&&c.decision),"exact current notice retained beyond bounded history");
 assert.deepEqual((await compact()).cards.map((c:{key:string})=>c.key),[newerDecision.key],"current-only point read remains correct after hundreds of original replies");
 assert.deepEqual((await request(route+"&current=1",undefined,200,aliceHeaders)).cards,[]);
 await request(route+"&current=1",undefined,403,viewerHeaders);
 assert(crowded.cards.some((c:any)=>c.kind==="decision"&&!c.current&&c.text.includes("最初的真实问题"))&&crowded.cards.some((c:any)=>c.kind==="decision_reply"&&c.text==="历史讨论 256"),"explicitly quoted older source retained");
 const tied=crowded.cards.filter((c:any)=>c.kind==="decision_reply"&&c.text.startsWith("历史讨论 "));
 assert.equal(tied[0].text,"历史讨论 256");assert(tied.every((c:any,i:number)=>i===0||tied[i-1].conversationOrder>c.conversationOrder),"same-ms actual messages preserve their real durable order, not the hashed key");
 assert.equal((await employee.findTask(launch.id))?.status,"waiting");
 const newestWithoutTask=await request(base+"/tasks/"+launch.id+"/matter-decisions?recent=1");
 assert(newestWithoutTask.cards.some((c:any)=>c.kind==="decision_reply"&&c.text==="历史讨论 256"),"latest private reply does not require its task on the visible activity page");
 const foreignRecent=await request(base+"/tasks/"+launch.id+"/matter-decisions?recent=1",undefined,200,aliceHeaders);
 assert.deepEqual(foreignRecent.cards,[],"recent mode does not reveal a different actor's original questions");
 assert.equal(modelCalls,0);
});
