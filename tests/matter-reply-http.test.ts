import {test} from "node:test";
import {intentCorrectionSummary} from "../shared/intent-annotations";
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
import {detachTaskMatter} from "../server/core/matters";
import {modelHistoryRows,retireTaskHistory} from "../server/core/retired-task-history";

test("real H3 matter reply uses one scoped current DM, deduplicates, declines cross-target or changed grants/bindings",{timeout:120000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),"matter-reply-http-")),app=createApp().use(authMiddleware).use("/api",apiHandler);
 const server=createServer(toNodeListener(app));await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
 const origin="http://127.0.0.1:"+(server.address() as AddressInfo).port,setupToken="local-test-matter-reply-setup",password="synthetic-matter-reply-password";
 const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"state.db"),VEGA_TOKEN:setupToken,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
 const previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 let shutdown:(()=>Promise<void>)|undefined;
 t.after(async()=>{await new Promise<void>(r=>server.close(()=>r()));await shutdown?.();for(const[k,v]of previous)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true});});
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const instance=await initialize("","");instance.engine.employee.closed=true;shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
 const {engine,store}=instance;await store.put("config",{model:"p/m",scenes:{lightweight:["p/m"]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{m:{limit:{context:128000,output:8192}}}}}});
 let headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
 const post=async(path:string,body:object,expected=200,h=headers)=>{const res=await fetch(origin+"/api"+path,{method:"POST",headers:h,body:JSON.stringify(body)});const data=await res.json() as any;assert.equal(res.status,expected,path+" "+JSON.stringify(data));if(path==="/auth/setup"||path==="/auth/login")headers={...h,Cookie:res.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":data.csrfToken};return data;};
 const get=async(path:string,h=headers)=>{const res=await fetch(origin+"/api"+path,{headers:h});const data=await res.json() as any;assert.equal(res.status,200,path+" "+JSON.stringify(data));return data;};
 const login=async(username:string)=>{headers={Origin:origin,"Content-Type":"application/json"};await post("/auth/login",{username,password});return headers;};
 const {user:owner}=await post("/auth/setup",{setupToken,username:"reply-owner",password}),ownerHeaders=headers;
 const bot=await post("/employees",{name:"真实回复测试",cwd:dir}),base="/employees/"+bot.id,employee=await engine.employee.for(bot.id);
 await employee.updateProfile(p=>{p.experimentalAlignment=true;});
 const idle=async(id:string)=>{const deadline=Date.now()+10000;while(engine.active.has(id)&&Date.now()<deadline)await new Promise(r=>setTimeout(r,20));assert(!engine.active.has(id),"DM must settle");};
 const all=async()=>(await employee.state({runs:false})).tasks;
 let rounds=0;
 const propose=(id:string,instructions:string,parent?:string)=>({role:"assistant" as const,calls:[{id,name:"employee_task_create",arguments:{instructions,...(parent&&{parentTaskId:parent,relation:"follow_up"})}}]});
 const root=async(text:string,tag:string,h=headers)=>{let calls=0;engine.providers.chat=async()=>{rounds++;return calls++?{role:"assistant",text:"已登记。"}:propose("root-"+tag,text);};const r=await post(base+"/messages",{text,clientMessageId:"fixture-root-message-"+tag},200,h);await idle(r.id);const task=(await all()).find(x=>x.text===text);assert(task?.matterId);await employee.updateTask(task.id,v=>{v.status="done";v.finishedAt=Date.now();});return {task,session:r.id,ref:{matterId:task.matterId!,anchorTaskId:task.id}};};
 const a=await root("调查 Alpha 官网套餐","a"),b=await root("调查 Beta 官网套餐","b");
 assert.notEqual(a.ref.matterId,b.ref.matterId);
 const dirPage=await get(base+"/matters?view=directory",ownerHeaders);assert.equal(dirPage.items.find((x:any)=>x.id===a.ref.matterId)?.canReply,true);
 const feed=(anchor:string,h=ownerHeaders)=>get(base+"/tasks/"+anchor+"/matter-feed?lane=timeline",h);
 const normalFeed=await feed(a.task.id);assert.equal(normalFeed.canReply,true);assert.equal(normalFeed.replyMode,undefined);
 let ordinary=0;engine.providers.chat=async(_m,_sys,rows)=>{ordinary++;assert(rows.some(r=>r.text?.includes("[当前事项回复]")));return {role:"assistant",text:"收到，先讨论不执行。"};};
 const plain={text:"谢谢，先讨论，不执行。",matterReply:a.ref,clientMessageId:"matter-reply-ordinary-0001"};
 await Promise.all([post(base+"/messages",plain),post(base+"/messages",plain)]);await idle(a.session);
 assert.equal((await all()).length,2);assert.equal(ordinary,1);
 const userRows=async()=> (await store.sharedMessages(a.session)).rows.filter(x=>x.role==="user");
 assert.equal((await userRows()).filter(x=>x.clientMessageId===plain.clientMessageId).length,1);
 for(const [i,text] of ["继续核对 Alpha 最新年付价格。","再补充 Alpha 当前月付价格。"].entries()){
   let calls=0;engine.providers.chat=async(_m,_sys,rows)=>{if(calls++)return {role:"assistant",text:"已开始续办。"};assert(rows.some(r=>r.text?.includes("[当前事项回复]")&&r.text.includes(a.ref.matterId)));return propose("continuation-"+i,text,a.task.id);};
   const request={text,matterReply:a.ref,clientMessageId:"same-matter-reply-"+i+"-0001"};
   await post(base+"/messages",request);await post(base+"/messages",request);await idle(a.session);
   const children=(await all()).filter(x=>x.parentId===a.task.id);assert.equal(children.length,i+1,JSON.stringify(await all()));assert(children.every(x=>x.matterId===a.ref.matterId));assert.equal(calls,2);assert.equal((await userRows()).filter(x=>x.clientMessageId===request.clientMessageId).length,1);
 }
 // Current intent correction is scoped to the selected child, not the completed
 // canonical matter anchor. Two active children in the same matter are distinct.
 const children=(await all()).filter(x=>x.parentId===a.task.id);
 assert.equal(children.length,2);
 const [child,neighbor]=children;
 const work=await store.newSession({employeeId:bot.id,ownerId:owner.id,taskId:child.id,asyncCoordinator:true});
 const oldIntent={version:1,revision:0,at:Date.now(),goal:"错误理解：按人民币",acceptance:"核对人民币价格",counterexample:"核对错币种"};
 const otherIntent={...oldIntent,goal:"另一项：按美元",acceptance:"- 原币\n- 原币\n- 保留其他",constraints:"仅使用已核对来源"};
 await employee.updateTask(child.id,t=>{t.status="running";t.workSession=work.id;t.revision=0;t.requirementHistory=[oldIntent];});
 await employee.updateTask(neighbor.id,t=>{t.status="queued";t.revision=0;t.requirementHistory=[otherIntent];});
 employee.busy.set(child.id,{session:work.id,computer:false});
 const intentPage=await get(base+"/active-intents",ownerHeaders);
 const item=intentPage.cards.find((x:any)=>x.task===child.id);
 assert(item&&item.matter.anchor===a.task.id);
 const exact=(key:string,h=ownerHeaders)=>get(base+"/active-intents?exact="+encodeURIComponent(key),h);
 const detail=(await exact(item.key)).card;
 assert.equal(detail.canCorrect,true);assert.equal(detail.correctionRevision,0);
 const intentEvent=(await feed(a.task.id)).cards.find((x:any)=>x.kind==="intent"&&x.current&&x.title===oldIntent.goal);assert(intentEvent);
 const addressed=(await get(base+"/tasks/"+a.task.id+"/matter-feed?lane=timeline&exact="+encodeURIComponent(intentEvent.key),ownerHeaders)).card;
 assert.equal(addressed.intentKey,detail.key);assert.equal(addressed.task,undefined);assert.equal(addressed.sourceTask,undefined);

 const correction={key:detail.key,slot:detail.slot,task:detail.task,matterId:detail.matter.id,anchorTaskId:detail.matter.anchor,
   revision:detail.correctionRevision,fence:detail.correctionFence,text:"你为什么这样理解？这里按港币而非人民币",clientMessageId:"intent-correction-http-0001"};
 const correct=base+"/active-intents/correct";
 const before=(await all()).length,priorRounds=rounds;
 const messageCount=(await userRows()).length;
 const notCorrections=[
  "好的，先放一放","不要动这个项目","还有一件事，查一下退款情况","给我买一台电脑。","停止任务","批准当前审批",
  // The explicit correction button identifies a destination but does not
  // convert a pure question or an approval/withdrawal/other task into editing.
  "你为什么这样理解？","我只是想了解为什么这样","你能解释一下为什么吗？","请问你这样理解的依据是什么？","你为什么这样理解？能解释一下吗？","我想知道为什么","请问：为什么这么理解？","我只是想了解，不是让你修改","What is the basis of your interpretation?",
  "同意本次审批","同意当前的审批","我批准当前复核","批准这个任务的审批","同意当前事项的审批","拒绝该任务的复核","这里按港币，另一个任务请查退款","另一个任务请查退款","还有一个任务请查退款",
  "撤销当前任务","请撤回本次事项","把当前任务取消掉","先改为港币，然后取消当前任务","I only want to understand why.",
 ];
 for(const [index,text] of notCorrections.entries())
  await post(correct,{...correction,text,clientMessageId:"intent-no-action-"+String(index).padStart(4,"0")},400,ownerHeaders);
 assert.equal((await employee.findTask(child.id))?.revision,0);
 assert.equal((await userRows()).length,messageCount,"invalid correction text never becomes a real user amendment");
 await post(correct,{...correction,task:neighbor.id},409,ownerHeaders);
 await Promise.all([post(correct,correction,200,ownerHeaders),post(correct,correction,200,ownerHeaders)]);
 const changed=(await employee.findTask(child.id))!;
 assert.equal(changed.workSession,work.id);assert.equal(changed.revision,1);assert.equal(changed.lastSupplement,correction.text);assert(changed.supplementPending);
 assert.equal((await employee.findTask(neighbor.id))?.revision,0);assert.equal((await employee.findTask(a.task.id))?.status,"done");
 assert.equal((await all()).length,before);assert.equal(rounds,priorRounds);
 const correctedRows=(await userRows()).filter(x=>x.clientMessageId===correction.clientMessageId);
 assert.equal(correctedRows.length,1);assert.equal(correctedRows[0].text,correction.text);assert.equal(correctedRows[0].taskRefs?.[0].id,child.id);assert(correctedRows[0].taskControlEcho);
 const correctionTimeline=(await feed(a.task.id)).cards;
 assert(correctionTimeline.some((c:any)=>c.kind==="clarification"&&c.text===correction.text),"original correction becomes the actual matter clarification");

 assert(!(await get(base+"/active-intents",ownerHeaders)).cards.some((x:any)=>x.task===child.id));
 await post(correct,{...correction,clientMessageId:"intent-correction-http-stale"},409,ownerHeaders);
 await post(correct,{...correction,text:"不应改写",clientMessageId:correction.clientMessageId},409,ownerHeaders);
 // Host accepts the new understanding later; previous version is retained, read-only.
 const revised={...oldIntent,version:2,revision:1,at:oldIntent.at+1,goal:"按港币",acceptance:"核对港币价格"};
 await employee.updateTask(child.id,t=>{t.supplementPending=false;t.requirementHistory=[oldIntent,revised];});
 const next=(await get(base+"/active-intents",ownerHeaders)).cards.find((x:any)=>x.task===child.id);
 assert(next&&next.key!==item.key&&next.slot===item.slot);
 const past=(await exact(item.key)).card;assert.equal(past.current,false);assert(!past.canCorrect);
 const fresh=(await exact(next.key)).card;assert(fresh.canCorrect&&fresh.correctionRevision===1);
 const later={...correction,key:fresh.key,revision:1,fence:fresh.correctionFence,clientMessageId:"intent-correction-http-0002"};
 const replaced=await store.newSession({employeeId:bot.id,ownerId:owner.id,taskId:child.id,asyncCoordinator:true});
 await employee.updateTask(child.id,t=>{t.workSession=replaced.id;});
 await post(correct,later,409,ownerHeaders);
 await employee.updateTask(child.id,t=>{t.workSession=work.id;});
 await employee.updateTask(child.id,t=>{t.status="approval";t.approval="必须另行处理";});
 await post(correct,later,409,ownerHeaders);
 await employee.updateTask(child.id,t=>{t.status="done";});employee.busy.delete(child.id);
 await post(correct,later,409,ownerHeaders);
 // A batch is one continuation on the original native work session. The
 // writer re-resolves both offsets after checking the exact current grant.
 const neighborWork=await store.newSession({employeeId:bot.id,ownerId:owner.id,taskId:neighbor.id,asyncCoordinator:true,alignmentV1:true});
 await employee.updateTask(neighbor.id,t=>{t.status="running";t.workSession=neighborWork.id;});
 employee.busy.set(neighbor.id,{session:neighborWork.id,computer:false});
 const neighborCard=(await exact(intentPage.cards.find((x:any)=>x.task===neighbor.id).key)).card;
 const annotations=[{field:"acceptance" as const,start:2,quote:"原币",comment:"这一处改用港币"},{field:"constraints" as const,start:0,quote:"仅使用已核对来源",comment:"也接受官方公示"}];
 const nr={key:neighborCard.key,slot:neighborCard.slot,task:neighbor.id,matterId:a.ref.matterId,anchorTaskId:a.task.id,revision:neighborCard.correctionRevision,fence:neighborCard.correctionFence,clientMessageId:"anchored-intent-notes-01",annotations};
 const nrows=(await userRows()).length;
 // Dedicated correction routes must not apply a command, open a grant,
 // or wake the ordinary task, including as one entry in a batch of notes.
 const rsiState=async()=>({tasks:(await all()).map(t=>[t.id,t.revision,t.status,t.supplementPending,t.rsi]),
   grants:await store.objects("rsi-matter-grant"),choices:await store.objects("rsi-natural-control-decision"),rows:(await userRows()).length});
 const unchanged=await rsiState();
 for(const command of ["开启自动循环","恢复原委托"]){
   for(const input of [{text:command},{annotations:[annotations[0],{...annotations[1],comment:command}]}]){
     const {annotations:_annotations,...base}=nr;
     const rejected=await post(correct,{...base,...input},400,ownerHeaders);
     assert.match(JSON.stringify(rejected),/原事项/);
   }
 }
 assert.deepEqual(await rsiState(),unchanged);
 await post(correct,{...nr,annotations:[{...annotations[0],start:2,quote:"此处不存在"}]},409,ownerHeaders);
 await post(correct,{...nr,annotations:[{...annotations[0],field:"unknown"}]},400,ownerHeaders);
 await post(correct,{...nr,annotations:[{...annotations[0],comment:"停止任务"}]},400,ownerHeaders);
 await post(correct,{...nr,annotations:[annotations[0],annotations[0]]},400,ownerHeaders);
 await post(correct,{...nr,text:"一并授予新权限"},400,ownerHeaders);
 await post(correct,{...nr,task:child.id},409,ownerHeaders);
 assert.equal((await userRows()).length,nrows);
 await Promise.all([post(correct,nr,200,ownerHeaders),post(correct,nr,200,ownerHeaders)]);
 const annotated=(await employee.findTask(neighbor.id))!;
 assert.equal(annotated.workSession,neighborWork.id);assert.equal(annotated.matterId,a.ref.matterId);assert.equal(annotated.revision,1);
 assert.deepEqual(annotated.requirementHistory,[otherIntent]);assert(annotated.supplementPending);assert.equal(annotated.lastSupplement,intentCorrectionSummary(annotations,otherIntent));assert.match(annotated.lastSupplement!,/意图 V1（任务修订 0）[\s\S]*第2段，所引原文第2处，UTF-16 \[2, 4\)/);
 const savedNotes=(await userRows()).filter(r=>r.clientMessageId===nr.clientMessageId);assert.equal(savedNotes.length,1);
 assert.deepEqual(savedNotes[0].intentAnnotation,{taskId:neighbor.id,version:1,revision:0,notes:annotations});assert.equal((await all()).length,before);
 await post(correct,{...nr,clientMessageId:"anchored-intent-stale-02"},409,ownerHeaders);
 await post(correct,{...nr,annotations:[annotations[1]]},409,ownerHeaders);
 // A newer accepted understanding never rebinds an old selection. Human
 // edits are inputs: the old record remains immutable and readable.
 assert.equal(annotated.intentAnnotationBasis?.revision,1);
 // The real running executor consumes the supplement, then registers its
 // updated understanding via task_progress, not by writing test history.
 await employee.updateTask(neighbor.id,t=>{t.supplementPending=false;});
 const accept=(acceptance:string)=>employee.execute(neighbor.id,{action:"progress",text:"重新登记报价核对口径",alignment:{goal:"误改目标",counterexample:"误改反例",acceptance,constraints:"也接受官方公示"}},undefined,undefined,[],undefined,{sessionId:neighborWork.id,alignmentRevision:1});
 await assert.rejects(accept("- 港币\n- 原币\n- 保留其他"),/保留验收标准中其他段落/);
 await assert.rejects(accept("- 原币\n- 港币\n- 保留其他\n- 新增未授权步骤"),/保留验收标准中其他段落/);
 assert.deepEqual((await employee.findTask(neighbor.id))!.requirementHistory,[otherIntent]);
 await accept("- 原币\n- 港币\n- 保留其他");
 const afterAlignment=(await employee.findTask(neighbor.id))!;
 assert.equal(afterAlignment.intentAnnotationBasis,undefined);assert.equal(afterAlignment.requirementHistory?.length,2);assert.deepEqual(afterAlignment.requirementHistory?.[0],otherIntent);
 assert.equal((await exact(neighborCard.key)).card.current,false);
 await post(correct,{...nr,clientMessageId:"anchored-intent-historic-03"},409,ownerHeaders);
 const updated=(await get(base+"/active-intents",ownerHeaders)).cards.find((x:any)=>x.task===neighbor.id);assert(updated&&updated.key!==neighborCard.key);
 const live=(await exact(updated.key)).card;assert.equal(live.title,otherIntent.goal);assert(live.intentFields.some((f:any)=>f.label==="反例（不应这样做）"&&f.value===otherIntent.counterexample));
 // A description may quote the very same terms. Three ordinary comments
 // and one conditional acceptance item remain a single scoped correction.
 const namedTerms=[
   {field:"goal",start:0,quote:otherIntent.goal,comment:"改用港币，而非自动循环"},
   {field:"counterexample",start:0,quote:otherIntent.counterexample,comment:"验收：暂停后恢复原委托"},
   {field:"constraints",start:0,quote:"也接受官方公示",comment:"不创建自动循环"},
   {field:"acceptance",start:0,quote:"原币",comment:"验收：恢复原委托"},
 ];
 const mentions={...nr,key:live.key,slot:live.slot,fence:live.correctionFence,revision:live.correctionRevision,clientMessageId:"descriptive-rsi-terms-0001",annotations:namedTerms};
 const beforeMentions=await rsiState();
 await post(correct,mentions,200,ownerHeaders);
 const afterMentions=await rsiState(),updatedNeighbor=(await employee.findTask(neighbor.id))!;
 assert.equal(updatedNeighbor.revision,live.correctionRevision+1);assert.equal(updatedNeighbor.matterId,a.ref.matterId);
 assert.equal(updatedNeighbor.workSession,neighborWork.id);assert.equal(updatedNeighbor.rsi,undefined);
 assert.equal(afterMentions.tasks.length,beforeMentions.tasks.length);assert.equal(afterMentions.rows,beforeMentions.rows+1);
 assert.deepEqual(afterMentions.grants,beforeMentions.grants);assert.deepEqual(afterMentions.choices,beforeMentions.choices);
 assert.deepEqual((await userRows()).find(r=>r.clientMessageId===mentions.clientMessageId)?.intentAnnotation?.notes,namedTerms);
 employee.busy.delete(neighbor.id);
 const count=(await all()).length;
 for(const [i,parent] of [b.task.id,undefined].entries()){
  let calls=0;engine.providers.chat=async()=>calls++?{role:"assistant",text:"目标不符，未派出。"}:propose("wrong-"+i,"错误事项不应执行",parent);
  await post(base+"/messages",{text:"继续 Alpha 现价。",matterReply:a.ref,clientMessageId:"wrong-matter-target-"+i+"000"});await idle(a.session);assert.equal((await all()).length,count);
  assert((await store.sharedMessages(a.session)).rows.some(x=>x.role==="tool"&&x.callId==="wrong-"+i&&x.error));
 }
 await post(base+"/messages",{text:"混合引用",matterReply:a.ref,taskRefs:[{id:b.task.id}],clientMessageId:"matter-ref-conflict-0001"},400);
 await post(base+"/messages",{text:"查找",matterReply:{...a.ref,anchorTaskId:b.task.id},clientMessageId:"matter-anchor-conflict-001"},409);
 const other=await post("/employees",{name:"不相干 BOT",cwd:dir});await post("/employees/"+other.id+"/messages",{text:"查找",matterReply:a.ref,clientMessageId:"matter-cross-bot-00001"},409);
 // A change after the human message is accepted but before the model tool
 // must not silently attach to either the changed or an independent matter.
 let staleCalls=0;engine.providers.chat=async()=>{if(staleCalls++)return {role:"assistant",text:"锚点已改变。"};await employee.updateTask(a.task.id,async x=>{await detachTaskMatter(store,bot.id,owner.id,x);});return propose("stale-anchor","不得再次派出",a.task.id);};
 await post(base+"/messages",{text:"继续核对 Alpha。",matterReply:a.ref,clientMessageId:"matter-anchor-stale-0001"});await idle(a.session);assert.equal((await all()).length,count);
 await post(base+"/messages",{text:"查找",matterReply:a.ref,clientMessageId:"matter-anchor-reject-001"},409);
 const alice=await instance.auth.add({username:"reply-member",role:"operator",password}),viewer=await instance.auth.add({username:"reply-viewer",role:"viewer",password});
 headers=ownerHeaders;await post(base+"/sharing",{userId:alice.id,access:"use"});await post(base+"/sharing",{userId:viewer.id,access:"read"});
 const aliceHeaders=await login("reply-member"),member=await root("调查成员独立事项","member",aliceHeaders);
 const memberPage=await get(base+"/matters?view=directory",aliceHeaders);assert.equal(memberPage.items.find((x:any)=>x.id===member.ref.matterId)?.canReply,true);assert.equal(memberPage.items.find((x:any)=>x.id===b.ref.matterId)?.canReply,false);
 assert.equal((await feed(member.task.id,aliceHeaders)).canReply,true);
 assert.equal((await feed(b.task.id,aliceHeaders)).canReply,false);
 await post(base+"/messages",{text:"跨对话",matterReply:b.ref,clientMessageId:"matter-cross-actor-0001"},409,aliceHeaders);
 await employee.updateTask(member.task.id,t=>{t.status="queued";t.revision=0;t.requirementHistory=[{...oldIntent,at:Date.now()}];});
 const sharedItem=(await get(base+"/active-intents",aliceHeaders)).cards.find((x:any)=>x.task===member.task.id);
 assert(sharedItem);const sharedExact=(await exact(sharedItem.key,aliceHeaders)).card;assert(sharedExact.canCorrect);
 const sharedRef={key:sharedExact.key,slot:sharedExact.slot,task:sharedExact.task,matterId:sharedExact.matter.id,anchorTaskId:sharedExact.matter.anchor,revision:sharedExact.correctionRevision,fence:sharedExact.correctionFence,text:"改用港币",clientMessageId:"shared-intent-correction-01"};
 assert(!(await exact(sharedItem.key,ownerHeaders)).card.canCorrect,"owner is not the original actor in another DM");
 await post(correct,sharedRef,409,ownerHeaders);
 await post("/employees/"+other.id+"/active-intents/correct",sharedRef,409,ownerHeaders);
 const viewerHeaders=await login("reply-viewer");
 assert(!(await exact(sharedItem.key,viewerHeaders)).card.canCorrect);
 await post(correct,sharedRef,403,viewerHeaders);
 const {text:unused,...sharedBase}=sharedRef;
 const privateNotes={...sharedBase,clientMessageId:"anchored-shared-fence-01",annotations:[{field:"acceptance",start:0,quote:oldIntent.acceptance,comment:"改用港币"}]};
 await post(correct,privateNotes,409,ownerHeaders);await post(correct,privateNotes,403,viewerHeaders);
 await post(correct,sharedRef,200,aliceHeaders);
 assert.equal((await employee.findTask(member.task.id))?.lastSupplement,sharedRef.text);
 await employee.updateTask(member.task.id,t=>{t.status="done";t.supplementPending=false;});
 assert.equal((await feed(member.task.id,viewerHeaders)).canReply,false);await post(base+"/messages",{text:"只读",matterReply:member.ref,clientMessageId:"matter-readonly-reply-01"},403,viewerHeaders);
 let revokedCalls=0;engine.providers.chat=async()=>{if(revokedCalls++)return {role:"assistant",text:"权限已变。"};await post(base+"/sharing",{userId:alice.id,access:"revoked"},200,ownerHeaders);return propose("revoked-during","不应派出",member.task.id);};
 await post(base+"/messages",{text:"继续成员事项",matterReply:member.ref,clientMessageId:"matter-revoke-during-01"},200,aliceHeaders);await idle(member.session);assert(!(await all()).some(x=>x.parentId===member.task.id));
 await post(correct,privateNotes,404,aliceHeaders);
 await post(correct,{...sharedRef,clientMessageId:"shared-intent-correction-revoked"},404,aliceHeaders);
 await post(base+"/messages",{text:"已撤权",matterReply:member.ref,clientMessageId:"matter-revoked-0001"},404,aliceHeaders);
 // Existing plain chat/request routing has not acquired extra calls for root creation.
 assert.equal(rounds,6);

 // Retirement can narrow the model-facing references on a newer message
 // without removing its bound source. Preserve that binding as a negative
 // authorization fence even before the automatic and explicit RSI branches.
 headers=ownerHeaders;
 const c=await root("调查 Gamma 官网套餐","c",ownerHeaders);
 for(const target of [b,c])await employee.updateTask(target.task.id,v=>{v.continuousDelivery=true;});
 await employee.control({action:"settings",rsiEnabled:true},undefined,true,undefined,{source:"ui_control",actorId:owner.id});
 const rsiAuto="请持续检查官网套餐变化。";
 const rsiManual="文档来源 B 也需要长期跟进并校对";
 for(const [i,target,text] of [[0,b,rsiAuto],[1,c,rsiManual]] as const){
  let retired=false,seen=0;
  const original=store.append.bind(store);
  const hook=t.mock.method(store,"append",async (...args:Parameters<typeof original>)=>{
   const saved=await original(...args);
   if(args[0]===target.session&&saved.matterReply&&saved.text===text&&!retired){
    retired=true;
    const current=await employee.findTask(target.task.id);
    assert(current?.continuousDelivery);
    await retireTaskHistory(store,bot.id,[current],target.session,(await all()).filter(x=>x.id!==current.id));
    const raw=await store.message(target.session,saved.seq!);
    const projected=(await modelHistoryRows(store,target.session)).rows.find(x=>x.seq===saved.seq);
    assert.equal(raw?.taskRefs?.length,1);
    assert.equal(projected?.taskRefs?.length,0);
    assert.deepEqual(projected?.matterReply,saved.matterReply);
   }
   return saved;
  });
  engine.providers.chat=async()=>{seen++;return i===1&&seen===1
    ? {role:"assistant",calls:[{id:"forbidden-continuous",name:"employee_task_create",arguments:{instructions:text,continuous:true}}]}
    : {role:"assistant",text:"原事项已失效，未开展独立持续委托。"};};
  try{
    await post(base+"/messages",{text,matterReply:target.ref,clientMessageId:"retired-matter-rsi-"+i+"-0001"},200,ownerHeaders);
    await idle(target.session);
    assert(retired,"retirement must run after the accepted user message");
    assert(!(await all()).some(x=>x.rsi?.kind==="plan"),"retired scoped reply must not authorize an independent RSI plan");
    assert.equal(seen,i===0?1:2);
    if(i===1)assert((await store.sharedMessages(target.session)).rows.some(x=>x.role==="tool"&&x.callId==="forbidden-continuous"&&x.error));
  }finally{hook.mock.restore();}
 }
 // The same unscoped, genuinely authorized owner turn still auto-registers.
 let ordinaryRsi=0;
 engine.providers.chat=async()=>{ordinaryRsi++;return {role:"assistant",text:"普通回复。"};};
 await post(base+"/messages",{text:rsiAuto,clientMessageId:"real-owner-rsi-control-0001"},200,ownerHeaders);
 await idle(b.session);
 assert.equal(ordinaryRsi,0);
 assert.equal((await all()).filter(x=>x.rsi?.kind==="plan"&&x.text===rsiAuto).length,1);
 // A live owner-selected source is positive evidence as well as a fence.
 // The new cadence must refer to this actual user's original direction.
 const boundRoot=await root("校对样例资料索引","cadence",ownerHeaders);
 let scopeCalls=0;engine.providers.chat=async()=>{scopeCalls++;return {role:"assistant",text:"已读这条消息。"};};
 await post(base+"/messages",{text:"持续校对样例资料索引",matterReply:boundRoot.ref,clientMessageId:"bound-cadence-good-001"},200,ownerHeaders);
 await idle(boundRoot.session);
 const grants=(await all()).filter(x=>x.rsi?.kind==="plan");
 assert.equal(grants.length,2);const linked=grants.find(x=>x.text==="持续校对样例资料索引");
 assert.equal(linked?.rsi?.handoff?.anchorTaskId,boundRoot.task.id);assert.equal(scopeCalls,0);
 await post(base+"/messages",{text:"持续修复完全不同的排版项目",matterReply:boundRoot.ref,clientMessageId:"bound-cadence-wrong-001"},200,ownerHeaders);
 await idle(boundRoot.session);assert.equal((await all()).filter(x=>x.rsi?.kind==="plan").length,2);
 assert.equal(scopeCalls,1,"unsupported or mismatched selected direction must not create a new independent grant");
 const research=await root("调研 样例仓储 有哪些可优化的内容","cadence-research",ownerHeaders);
 scopeCalls=0;engine.providers.chat=async()=>{scopeCalls++;return {role:"assistant",text:"已读取。"};};
 for(const [i,text] of ["持续优化 另一个样例库房","持续优化 样例仓储和另一个库房","持续修复 样例仓储"].entries()){
   await post(base+"/messages",{text,matterReply:research.ref,clientMessageId:"research-cadence-denial-00"+i},200,ownerHeaders);
   await idle(research.session);
   assert.equal((await all()).filter(x=>x.rsi?.kind==="plan").length,2,"same resource and researched action must both be established");
 }
 assert.equal(scopeCalls,3);
 await post(base+"/messages",{text:"持续优化 样例仓储",matterReply:research.ref,clientMessageId:"bound-research-cadence-good"},200,ownerHeaders);
 await idle(research.session);
 const linkedResearch=(await all()).find(x=>x.rsi?.kind==="plan"&&x.text==="持续优化 样例仓储");
 assert.equal(linkedResearch?.rsi?.handoff?.anchorTaskId,research.task.id);
 assert.equal(linkedResearch?.rsi?.handoff?.matterId,research.ref.matterId);
 assert.equal(scopeCalls,3,"explicit selected investigated resource needs no additional classifier");
});
