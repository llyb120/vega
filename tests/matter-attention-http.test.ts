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
import {botDialog} from "../server/core/bot-sharing";

test("personal matter reminders are not subscriptions: unresolved ownership are independent across reader grants, devices, history and unread receipts",async t=>{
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
 const assistNotices:any[]=[];
 const onEvent=(e:any)=>{if(e.type==="task_notice"&&e.data?.kind==="assist"&&e.data.employeeId===bot.id)assistNotices.push(e);};
 engine.events.on("event",onEvent);t.after(()=>{engine.events.off("event",onEvent);});
 const ownerTask=await add(owner,oDialog,"本人需补充","waiting","OWNER_EXACT_QUESTION");
 const aliceTask=await add(alice,aDialog,"成员本人需确认","approval","ALICE_EXACT_APPROVAL");
 const until=Date.now()+3000;
 while(Date.now()<until&&(!assistNotices.some(e=>e.data.taskId===ownerTask.id)||!assistNotices.some(e=>e.data.taskId===aliceTask.id)))await new Promise(r=>setTimeout(r,25));
 assert.deepEqual(assistNotices.filter(e=>e.data.taskId===ownerTask.id).map(e=>e.targetUser),[owner.id],"native assist reminder must only target its original creator");
 assert.deepEqual(assistNotices.filter(e=>e.data.taskId===aliceTask.id).map(e=>e.targetUser),[alice.id],"shared member's live confirmation must not be broadcast to owner or viewer");
 const running=await add(owner,oDialog,"正常进行中","running");
 const background=await add(owner,oDialog,"等待资源不是人工请求","deferred");
 const empty=await add(owner,oDialog,"无真人请求的等待","waiting","");
 const old={id:"historic-attention-source",employeeId:bot.id,creatorId:owner.id,title:"最早历史事项",text:"保留原文",status:"done",profile:"lightweight",cwd:dir,owner:{token:"",name:""},createdAt:1,plan:[],progress:[]};
 await store.putEmployeeTask(bot.id,old.id,false,old.createdAt,JSON.stringify(old));
 for(let n=0;n<35;n++){const row={...old,id:"attention-quiet-"+n,createdAt:10+n,title:"后来历史 "+n};await store.putEmployeeTask(bot.id,row.id,false,row.createdAt,JSON.stringify(row));}
 const catalog=base+"/matters?view=directory",postMark=(item:any,marked:boolean,expected=200,from=headers)=>request(base+"/matter-attention",{matter:item.id,marked,token:item.attention.token},expected,from);
 const get=()=>request(catalog),row=(page:any,id:string)=>page.items.find((x:any)=>x.id===id),focused=(id:string)=>request(catalog+"&from="+encodeURIComponent(id)),needs=(page:any)=>page.items.filter((x:any)=>x.attention?.requests.length);
 const sidebar=async()=>((await request("/employees")) as any[]).find(e=>e.id===bot.id);
 const projection=async()=>await request(base+"/matter-attention"),badge=async()=>(await projection()).needsAttention;
 assert.equal((await sidebar()).needsAttention,1,"owner sidebar counts actual own matters only, not other actors or empty waits");
 assert.deepEqual((await projection()).attentionRequestIds,[ownerTask.id]);assert.equal(await badge(),1);
 const first=await get();
 assert.equal(needs(first).length,1);assert.equal(first.items[0].id,ownerTask.matterId);
 assert.deepEqual(needs(first)[0].attention.requests.map((r:any)=>[r.kind,r.task]),[["input",ownerTask.id]]);
 assert(!row(first,aliceTask.matterId)?.attention.requests.length);assert(!row(first,background.matterId)?.attention.requests.length);assert(!row(first,empty.matterId)?.attention.requests.length);
 assert(first.items.every((i:any)=>!i.attention.marked),"no actual request or ordinary progress automatically subscribes a user");
 assert(!row(first,running.matterId).attention.requests.length);
 assert(!first.items.some((i:any)=>i.anchor===old.id),"old source must really be beyond the initial page");
 const ownerFeed=await request(base+"/tasks/"+ownerTask.id+"/matter-feed?lane=timeline");
 assert(ownerFeed.cards.some((c:any)=>c.kind==="decision"&&c.text==="OWNER_EXACT_QUESTION"));
 const otherFeed=await request(base+"/tasks/"+aliceTask.id+"/matter-feed?lane=timeline");
 assert(!JSON.stringify(otherFeed).includes("ALICE_EXACT_APPROVAL"));
 headers=aliceHeaders;assert.equal((await sidebar()).needsAttention,1);assert.equal(await badge(),1);assert.deepEqual((await projection()).attentionRequestIds,[aliceTask.id]);const memberFirst=await get();assert.equal(memberFirst.items[0].id,aliceTask.matterId);
 assert.deepEqual(needs(memberFirst)[0].attention.requests.map((r:any)=>[r.kind,r.task]),[["approval",aliceTask.id]]);
 assert(!JSON.stringify(await request(base+"/tasks/"+ownerTask.id+"/matter-feed?lane=timeline")).includes("OWNER_EXACT_QUESTION"));
 const historic=(await focused(old.id)).focused;assert(historic.historical&&historic.attention.token);
 const snapshot=await employee.findTask(old.id);
 await postMark(historic,true);const now=await get();
 assert(!now.items.some((i:any)=>i.anchor===old.id),"old manual preference must not promote history into attention");
 const preference=(await focused(old.id)).focused;assert(preference.attention.marked&&!preference.attention.requests.length);
 assert.equal(needs(now).length,1);assert.equal(await badge(),1);
 assert.deepEqual(await employee.findTask(old.id),snapshot,"personal reading state must not change a task");
 let cursor=now.before,ids=now.items.map((i:any)=>i.id);
 while(cursor){const next=await request(catalog+"&before="+encodeURIComponent(cursor));ids.push(...next.items.map((i:any)=>i.id));cursor=next.before;}
 assert.equal(ids.length,new Set(ids).size);assert.equal(ids.length,41);assert(ids.includes(historic.id));
 const aliceDevice2=await login(alice.username);assert((await focused(old.id)).focused.attention.marked);
 await postMark(historic,false,409); // stale older device cannot erase current follow
 const marked=(await focused(old.id)).focused;await postMark(marked,false);const unmarked=(await focused(old.id)).focused;assert(!unmarked.attention.marked);
 await postMark(unmarked,true);
 const renewed=(await focused(old.id)).focused;await postMark(marked,false,409,aliceHeaders);assert((await focused(old.id)).focused.attention.marked);
 headers=ownerHeaders;assert(!(await focused(old.id)).focused.attention.marked);assert.equal(needs(await get()).length,1);
 await postMark(renewed,false,409);
 // Opening and acknowledging an actual unread head never consumes the
 // underlying human-input obligation or another viewer's follow.
 const attentionBefore=await get();
 if(attentionBefore.updateReceipt)await request(base+"/workspace-updates",{tab:"intent",token:attentionBefore.updateReceipt});
 assert.equal(needs(await get()).length,1);
 // Hold an authentic pending-candidate SQL read, then answer before
 // the new recipient-count API can return. Old scan caches must not
 // resurrect a stale reminder in the current actor's sidebar.
 let countHeld=true,countEntered!:()=>void,countRelease!:()=>void;
 const countReady=new Promise<void>(r=>countEntered=r),countGate=new Promise<void>(r=>countRelease=r);
 const countAll=store.all.bind(store);
 const countMock=t.mock.method(store,"all",async(sql:string,...args:any[])=>{
  const rows=await countAll(sql,...args);
  if(countHeld&&sql.includes("AND active=1 AND status IN ('waiting','approval','review_paused')")){
   countHeld=false;countEntered();await countGate;
  }
  return rows;
 });
 const staleCount=projection();
 try{
  await countReady;await employee.updateTask(ownerTask.id,t=>{t.status="running";t.waiting="";});
 }finally{countRelease();}
 const settledCount=await staleCount;countMock.mock.restore();
 assert.equal(settledCount.needsAttention,0,"late GET must not return answered request in stale scan cache");
 assert.deepEqual(settledCount.attentionRequestIds,[]);
 await employee.updateTask(ownerTask.id,t=>{t.status="waiting";t.waiting="OWNER_EXACT_QUESTION";});
 const ownerProjection=row(await get(),ownerTask.matterId);await postMark(ownerProjection,true);
 let hold=true,entered!:()=>void,release!:()=>void;
 const ready=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);
 const actualAll=store.all.bind(store);
 const mock=t.mock.method(store,"all",async(sql:string,...args:any[])=>{
  const rows=await actualAll(sql,...args);
  if(hold&&sql.startsWith("SELECT * FROM (SELECT kind,id,data FROM objects WHERE kind=?")){
   hold=false;entered();await gate;
  }
  return rows;
 });
 const stale=request(catalog,undefined,409);
 try{
  await ready;
  await employee.updateTask(ownerTask.id,t=>{t.status="running";t.waiting="";});
 }finally{release();await stale;mock.mock.restore();}
 assert.equal(needs(await get()).length,0);assert.equal(await badge(),0);assert.equal((await sidebar()).needsAttention,0);assert(row(await get(),ownerTask.matterId).attention.marked);assert(!row(await get(),ownerTask.matterId).attention.requests.length);
 headers=viewerHeaders;assert.equal((await sidebar()).needsAttention,0);assert.equal(await badge(),0);assert.deepEqual((await projection()).attentionRequestIds,[]);const reader=await get();assert.equal(needs(reader).length,0);
 const readerOwner=row(reader,ownerTask.matterId);await postMark(readerOwner,true);
 assert(row(await get(),ownerTask.matterId).attention.marked);
 const noCsrf={...headers};delete noCsrf["X-CSRF-Token"];await postMark(row(await get(),ownerTask.matterId),false,403,noCsrf);
 const readerMarked=row(await get(),ownerTask.matterId);
 headers=ownerHeaders;await request(base+"/sharing",{userId:viewer.id,access:"revoked"});
 headers=viewerHeaders;assert.equal(await sidebar(),undefined);await request(base+"/matter-attention",undefined,404);await request(catalog,undefined,404);await postMark(readerMarked,false,404);
 headers=ownerHeaders;await request(base+"/sharing",{userId:viewer.id,access:"read"});
 headers=viewerHeaders;assert.equal((await sidebar()).needsAttention,0);assert.equal(await badge(),0);assert(!row(await get(),ownerTask.matterId).attention.marked);await postMark(readerMarked,true,409);
 headers=outsiderHeaders;assert.equal(await sidebar(),undefined);await request(base+"/matter-attention",undefined,404);await request(catalog,undefined,404);await postMark(readerMarked,true,404);
 headers=aliceDevice2;assert((await focused(old.id)).focused.attention.marked);assert.equal(needs(await get()).length,1);
 // Normal first host mutation gives the exact old root a real native id;
 // only the identical existing anchor/source can carry its personal mark.
 await employee.updateTask(old.id,t=>{t.title="最早历史事项（登记后）";});
 const materialized=(await focused(old.id)).focused;assert(materialized.id!==historic.id&&materialized.attention.marked);
 assert(!materialized.attention.requests.length);assert(!(await get()).items.some((i:any)=>i.id===materialized.id));
 await postMark(materialized,false);assert(!(await focused(old.id)).focused.attention.marked);
 await employee.updateTask(aliceTask.id,t=>{t.status="done";t.approval="";});assert.equal(needs(await get()).length,0);
 assert(!assistNotices.some(e=>[empty.id,background.id,running.id].includes(e.data.taskId)),"empty/internal/ordinary execution emitted a personal attention alert");
 // A real registered matter has two distinct outstanding requests from
 // the same actor, not two synthetic directory entries with equal titles.
 headers=ownerHeaders;
 const multi=await add(owner,oDialog,"同一事项两个未决动作","done");
 const follow=String((await employee.control({action:"redispatch",id:multi.id,confirmed:true},undefined,true,undefined,{source:"ui_control",actorId:owner.id})).id);
 const linked=await employee.findTask(follow);assert.equal(linked?.matterId,multi.matterId);
 await employee.updateTask(multi.id,t=>{t.status="waiting";t.waiting="SAME_MATTER_INPUT";});
 await employee.updateTask(follow,t=>{t.status="approval";t.approval="SAME_MATTER_APPROVAL";});
 const {registeredMatter,taskMatterScope,scopeKey}=await import("../server/core/matters");
 for(const id of [multi.id,follow]){
   const task=(await employee.findTask(id))!;
   const reg=await registeredMatter(store,employee.employeeId,owner.id,task);
   const inferred=await taskMatterScope(store,employee.employeeId,owner.id,task);
   const sql=await store.one("SELECT active,status FROM employee_tasks WHERE employee=? AND id=?",employee.employeeId,id);
   assert(sql,"outstanding source must really be persisted");
   assert.equal(task.creatorId,owner.id);
   assert.equal(reg?.id,multi.matterId);assert.equal(reg?.scope.kind,"dm");assert.equal(reg?.scope.actorId,owner.id);
   assert.equal(reg?.scope.dialogId,oDialog.id);assert.equal(Number(sql.active),1);
   assert.equal(sql.status,id===multi.id?"waiting":"approval");
   assert.equal(inferred?.kind,id===multi.id?"dm":"direct");assert.equal(!!task.chatSource,id===multi.id);
   if(id===multi.id)assert.equal(scopeKey(reg!.scope),scopeKey(inferred!));
 }
 const current=await get();
 assert(!current.items.some((i:any)=>i.id!==multi.matterId&&i.attention.requests.some((r:any)=>r.task===follow)));
 const hasBoth=row(current,multi.matterId);
 assert(hasBoth);assert.deepEqual(hasBoth.attention.requests.map((r:any)=>[r.kind,r.task]).sort(),[["approval",follow],["input",multi.id]]);
 headers=aliceHeaders;
 assert.equal(row(await get(),multi.matterId).attention.requests.length,0,"other actor sees no personal action in the exact same matter");
 headers=ownerHeaders;
 // A real explicit conflicting source must not fall back to the registration.
 const aliceSource=(await employee.findTask(aliceTask.id))?.chatSource;assert.equal(aliceSource?.session,aDialog.id);
 await employee.updateTask(follow,t=>{t.chatSource=aliceSource;});
 assert.equal((await employee.findTask(follow))?.matterId,multi.matterId);
 assert.deepEqual(row(await get(),multi.matterId).attention.requests.map((r:any)=>[r.kind,r.task]),[["input",multi.id]]);
 await employee.updateTask(follow,t=>{delete t.chatSource;});
 assert.deepEqual(row(await get(),multi.matterId).attention.requests.map((r:any)=>[r.kind,r.task]).sort(),[["approval",follow],["input",multi.id]]);
 await postMark(row(await get(),multi.matterId),true);
 await employee.updateTask(multi.id,t=>{t.status="running";t.waiting="";});
 const one=row(await get(),multi.matterId);assert(one.attention.marked);
 assert.deepEqual(one.attention.requests.map((r:any)=>[r.kind,r.task]),[["approval",follow]],"resolving one actual action leaves the other action and mark intact");
 await employee.updateTask(follow,t=>{t.status="running";t.approval="";});
 const settled=row(await get(),multi.matterId);assert(settled.attention.marked);assert.equal(settled.attention.requests.length,0);
 // Same real host registration for the shared actor, with the same private
 // dialog and two independent outstanding actions. Ownership remains personal.
 const memberMulti=await add(alice,aDialog,"成员同一事项两个动作","done");
 const memberFollow=String((await employee.control({action:"redispatch",id:memberMulti.id,confirmed:true},undefined,true,undefined,{source:"ui_control",actorId:alice.id})).id);
 const memberTask=(await employee.findTask(memberFollow))!;
 assert.equal(memberTask.matterId,memberMulti.matterId);assert(!memberTask.chatSource);assert.equal(memberTask.creatorId,alice.id);
 const memberRecord=await registeredMatter(store,employee.employeeId,owner.id,memberTask);
 assert.equal(memberRecord?.scope.dialogId,aDialog.id);assert.equal(memberRecord?.scope.actorId,alice.id);
 await employee.updateTask(memberMulti.id,t=>{t.status="waiting";t.waiting="SHARED_SAME_INPUT";});
 await employee.updateTask(memberFollow,t=>{t.status="approval";t.approval="SHARED_SAME_APPROVAL";});
 const memberRequests=async()=>row(await get(),memberMulti.matterId).attention.requests.map((r:any)=>[r.kind,r.task]).sort();
 const bothMember=[["approval",memberFollow],["input",memberMulti.id]];
 assert.deepEqual(await memberRequests(),[],"owner must not see the shared actor's two actions");
 headers=aliceHeaders;assert.deepEqual(await memberRequests(),bothMember);assert.equal(await badge(),1,"two pending requests on same matter count once");assert.equal((await sidebar()).needsAttention,1);assert.deepEqual((await projection()).attentionRequestIds.sort(),[memberMulti.id,memberFollow].sort());
 const ownerSource=(await employee.findTask(ownerTask.id))?.chatSource;assert.equal(ownerSource?.session,oDialog.id);
 await employee.updateTask(memberFollow,t=>{t.chatSource=ownerSource;});
 assert.deepEqual(await memberRequests(),[["input",memberMulti.id]],"conflicting explicit source is not inherited");
 await employee.updateTask(memberFollow,t=>{delete t.chatSource;});
 assert.deepEqual(await memberRequests(),bothMember);

 headers=ownerHeaders;
 await t.test("original choices work directly from their exact matter event, once, with live audience and prompt fences",async()=>{
  const editable=await add(owner,oDialog,"选择交付格式","waiting","图表还是文字？");
  const path=base+"/tasks/"+editable.id+"/matter-feed?lane=timeline";
  const paint=async()=>(await request(path)).cards.find((c:any)=>c.kind==="decision");
  const options=[{label:"图表",value:"chart"},{label:"文字",value:"text"}];
  await employee.updateTask(editable.id,x=>{x.waitingAssist={options,allowCustom:false,capturedAt:4242};});
  const first=await paint();assert(first.decision,"show original controls on timeline");
  assert.deepEqual(first.decision.task.waitingAssist.options,options);
  assert.equal((await request(path+"&exact="+first.key)).card.decision.binding,first.decision.binding);
  const make=(c:any)=>({id:editable.id,action:"answer",text:"图表",
    expectedPrompt:`attention:${c.decision.task.attentionSeq}:4242`,assistChoice:{taskId:editable.id,
      prompt:`attention:${c.decision.task.attentionSeq}:4242`,refs:[{index:0,key:"chart"}]},
    matterDecision:{anchor:editable.id,matter:editable.matterId,event:c.key,binding:c.decision.binding}});
  const act=base+"/control",firstPayload=make(first);
  await request(act,firstPayload,403,viewerHeaders);await request(act,firstPayload,409,aliceHeaders);
  await employee.updateTask(editable.id,x=>{x.waitingAssist!.options=[...options,{label:"表格",value:"table"}];});
  const changed=await paint();assert.notEqual(changed.decision.binding,first.decision.binding);
  await request(act,firstPayload,409);
  const current=make(changed);await request(act,{...current,matterDecision:{...current.matterDecision,anchor:aliceTask.id}},409);
  const codes=await Promise.all([1,2].map(async()=>{const r=await fetch(origin+"/api"+act,{method:"POST",headers,body:JSON.stringify(current)});await r.text();return r.status;}));
  assert.deepEqual(codes.sort(),[200,409]);assert.equal(await paint(),undefined);
  assert.equal((await employee.findTask(editable.id))?.lastAssistChoice?.options[0]?.key,"chart");
 });
 headers=aliceHeaders;
 // Current use permission alone is insufficient after the member's exact
 // dialog has been replaced; both the original source and inherited grant
 // must fail closed. The fixture performs only a synthetic host grant update.
 const approveFeed=base+"/tasks/"+memberMulti.id+"/matter-feed?lane=timeline&decisionTask="+memberFollow;
 const existingApproval=(await request(approveFeed)).card;
 assert.equal(existingApproval.decision.mode,"approval");
 const approvePayload={id:memberFollow,action:"approve",approved:true,matterDecision:{matter:memberMulti.matterId,anchor:memberMulti.id,event:existingApproval.key,binding:existingApproval.decision.binding}};
 const {BOT_SHARE}=await import("../server/core/bot-sharing");
 const sharing=(await store.object<any>(BOT_SHARE,bot.id))!;
 const sharedActor=sharing.members.find((m:any)=>m.userId===alice.id);assert.equal(sharedActor.session,aDialog.id);
 const alternate=await store.newSession({employeeId:bot.id,ownerId:owner.id,botUserId:alice.id,cwd:dir,title:"替代测试会话"});
 sharedActor.session=alternate.id;await store.save(BOT_SHARE,bot.id,sharing);
 assert.deepEqual(await memberRequests(),[],"current grant must match the original registered dialog");assert.equal(await badge(),0);assert.equal((await sidebar()).needsAttention,0);
 sharedActor.session=aDialog.id;await store.save(BOT_SHARE,bot.id,sharing);
 assert.deepEqual(await memberRequests(),bothMember);

 await postMark(row(await get(),memberMulti.matterId),true);
 const previousGrant=row(await get(),memberMulti.matterId);
 headers=ownerHeaders;await request(base+"/sharing",{userId:alice.id,access:"read"});
 headers=aliceHeaders;assert.deepEqual(await memberRequests(),[]);assert.equal(await badge(),0);assert.equal((await sidebar()).needsAttention,0);await postMark(previousGrant,false,409);
 headers=ownerHeaders;await request(base+"/sharing",{userId:alice.id,access:"revoked"});
 headers=aliceHeaders;assert.equal(await sidebar(),undefined);await request(base+"/matter-attention",undefined,404);await request(catalog,undefined,404);await postMark(previousGrant,false,404);
 headers=ownerHeaders;await request(base+"/sharing",{userId:alice.id,access:"use"});
 headers=aliceHeaders;assert.deepEqual(await memberRequests(),bothMember);assert(!row(await get(),memberMulti.matterId).attention.marked);
 await request(base+"/control",approvePayload,409,aliceHeaders);
 assert.equal((await employee.findTask(memberFollow))?.status,"approval","a revoked and regranted audience cannot answer an earlier approval");
 await postMark(previousGrant,true,409);

 // A previously authorized member GET whose pending scan was captured
 // before revocation must fail closed, not return its private request IDs.
 let grantHeld=true,grantEntered!:()=>void,grantRelease!:()=>void;
 const grantReady=new Promise<void>(r=>grantEntered=r),grantGate=new Promise<void>(r=>grantRelease=r),grantAll=store.all.bind(store);
 const grantMock=t.mock.method(store,"all",async(sql:string,...args:any[])=>{
  const rows=await grantAll(sql,...args);
  if(grantHeld&&sql.includes("AND active=1 AND status IN ('waiting','approval')")){
   grantHeld=false;grantEntered();await grantGate;
  }
  return rows;
 });
 const revokedCount=request(base+"/matter-attention",undefined,404,aliceHeaders);
 try{await grantReady;await request(base+"/sharing",{userId:alice.id,access:"revoked"},200,ownerHeaders);}
 finally{grantRelease();await revokedCount;grantMock.mock.restore();}
 await request(base+"/sharing",{userId:alice.id,access:"use"},200,ownerHeaders);
 assert.deepEqual(await memberRequests(),bothMember);

 // Hold the normal directory's real publication read while the no-source
 // child settles; its stale old request must not escape final validation.
 let pending=true,enteredShared!:()=>void,releaseShared!:()=>void;
 const startedShared=new Promise<void>(r=>enteredShared=r),gateShared=new Promise<void>(r=>releaseShared=r);
 const latestAll=store.all.bind(store);
 const held=t.mock.method(store,"all",async(sql:string,...args:any[])=>{
  const rows=await latestAll(sql,...args);
  if(pending&&sql.startsWith("SELECT * FROM (SELECT kind,id,data FROM objects WHERE kind=?")){
   pending=false;enteredShared();await gateShared;
  }
  return rows;
 });
 const staleShared=request(catalog,undefined,409);
 try{await startedShared;await employee.updateTask(memberFollow,t=>{t.status="running";t.approval="";});}
 finally{releaseShared();await staleShared;held.mock.restore();}
 assert.deepEqual(await memberRequests(),[["input",memberMulti.id]]);
 await employee.updateTask(memberMulti.id,t=>{t.status="running";t.waiting="";});
 assert.deepEqual(await memberRequests(),[]);assert.equal(modelCalls,0);
});
