import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,writeFile,rm,mkdir} from "node:fs/promises";
import {join,basename,resolve} from "node:path";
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
import {saveDeliveryVersion,VersionFiles} from "../server/core/delivery-versions";
import {indexMatterReport} from "../server/core/matter-outcomes";
import {browserFixtureResult} from "./browser-fixture-result";

test("one real matter chronology: media version, correction, new release, late old event and a single live decision",{
 timeout:180000
},async t=>{
 const root=process.cwd(),tmp=join(root,".tmp");await mkdir(tmp,{recursive:true});
 const dir=await mkdtemp(join(tmp,"matter-one-timeline-"));
 const router=createRouter().get("/events",eventsGet).post("/events",eventsPost).post("/events/subscribe",eventsSubscribe);
 const listener=toNodeListener(createApp().use(authMiddleware).use("/api",router.handler).use("/api",apiHandler));
 let transition:((width:string)=>Promise<void>)|undefined;
 const server=await createServer({configFile:false,root,publicDir:join(root,"web/public"),logLevel:"error",define:{__VEGA_BUILD_VERSION__:JSON.stringify("fixture"),__VEGA_BUILD_TIME__:JSON.stringify("fixture")},
  plugins:[vue(),{name:"one-matter-native",configureServer(vite){vite.middlewares.use((req,res,next)=>{
   if(req.url?.startsWith("/api/"))return void listener(req,res);
   if(req.method==="POST"&&req.url?.startsWith("/__one_timeline/")&&transition){
    transition(req.url.split("/").at(-1)!).then(()=>res.end("ok")).catch(e=>{res.statusCode=500;res.end(String(e));});return;
   }
   next();
  })}}],server:{host:"127.0.0.1",port:0,watch:null}});
 await server.listen();const origin="http://127.0.0.1:"+(server.httpServer!.address() as AddressInfo).port;
 const token="synthetic-one-timeline-token",pw="synthetic-one-timeline-password",env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"state.db"),VEGA_TOKEN:token,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
 const old=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 let shutdown:(()=>Promise<void>)|undefined;t.after(async()=>{await shutdown?.();await server.close();for(const[k,v]of old)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
 t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const inst=await initialize("","");inst.engine.employee.closed=true;shutdown=createShutdownLifecycle(inst,{disabled:true}).closeAll;
 const {store,engine}=inst;let headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
 const post=async(path:string,body:object,h=headers,expected=200)=>{
  const r=await fetch(origin+"/api"+path,{method:"POST",headers:h,body:JSON.stringify(body)}),data=await r.json() as any;
  assert.equal(r.status,expected,path+JSON.stringify(data).slice(0,350));
  if(path.startsWith("/auth/"))headers={...h,Cookie:r.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":data.csrfToken};
  return data;
 };
 const get=async(path:string,h=headers,expected=200)=>{
  const r=await fetch(origin+"/api"+path,{headers:h}),data=await r.json() as any;
  assert.equal(r.status,expected,path+JSON.stringify(data).slice(0,350));return data;
 };
 const {user:owner}=await post("/auth/setup",{setupToken:token,username:"one-timeline-owner",password:pw}),ownH={...headers};
 await inst.auth.updateOnboarding(owner.id,"skip",(await inst.auth.onboarding(owner.id))!.revision);
 const viewer=await inst.auth.add({username:"one-timeline-viewer",role:"viewer",password:pw});
 await post("/auth/login",{username:viewer.username,password:pw});const viewH={...headers};headers=ownH;
 await inst.auth.updateOnboarding(viewer.id,"skip",(await inst.auth.onboarding(viewer.id))!.revision);
 const chat=t.mock.method(engine.providers,"chat",async()=>{throw Error("read or correction must not launch paid work")});
 const baseGoal="按人民币核对报价",fixedGoal="按港币核对报价",acceptance="只核对最新正式公示",counterexample="把未验证输入当作结果",v1="首版已核查：人民币报价。",v2="修订发布：港币报价已部分核查。",question="剩余渠道是否继续核查？";
 const data:Record<string,any>={};const bots=new Map<string,Awaited<ReturnType<typeof engine.employee.for>>>();
 const make=async(sample:string)=>{
  headers=ownH;const bot=await post("/employees",{name:"统一时间轴合成 "+sample,cwd:dir}),base="/employees/"+bot.id,e=await engine.employee.for(bot.id);bots.set(sample,e);
  await e.updateProfile(p=>{p.experimentalAlignment=true;});await post(base+"/sharing",{userId:viewer.id,access:"read"});
  const dm=await e.chat(owner.id),message=await store.append(dm.id,{role:"user",actorId:owner.id,text:"核对报价并提交明确结果"});
  const task=(await e.execute("",{action:"add",kind:"todo",title:"核对报价与正式公示",text:message.text!},undefined,undefined,[],undefined,{origin:"model_chat",actorId:owner.id,sessionId:dm.id,dmSource:{session:dm.id,seq:message.seq!},matterContext:{session:dm.id,seq:message.seq!}})).value.id;
  const work=await store.newSession({employeeId:bot.id,taskId:task,ownerId:owner.id,cwd:dir,asyncCoordinator:true,alignmentV1:true});
  const original={version:1,revision:0,at:Date.now(),goal:baseGoal,acceptance,counterexample};
  await e.updateTask(task,r=>{r.status="running";r.workSession=work.id;r.requirementHistory=[original];r.revision=0;});
  let prior="";
  await e.updateTask(task,async r=>{
   r.status="done";r.finishedAt=Date.now();r.summary=v1;
   const files=new VersionFiles();await files.stage(store,bot.id,r,[{name:"首版原图.png",data:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSioAAAAASUVORK5CYII=","base64")}]);
   const saved=await saveDeliveryVersion(store,bot.id,r,v1,"final",files,v1);assert(saved);prior=saved.version.id;
   await (e as any).publishFinalDeliveryToChat(dm.id,r,{role:"assistant",delivery:true,conclusion:"success",text:v1,deliveryVersion:saved.version,tasks:[{id:task,title:r.title,status:"done"}]},false);
  });
  const release=await store.object<any>("matter-report-release",prior);assert(release);
  // The actual same execution awaits a correction with its original work
  // session and authoritative requirement revision. It must not create a task.
  await e.updateTask(task,r=>{r.status="running";r.finishedAt=0;});e.busy.set(task,{session:work.id,computer:false});
  const matter=(await e.findTask(task))!.matterId!;
  const sampleData={bot:bot.id,base,task,matter,work:work.id,dm:dm.id,original,prior,priorAt:release.at,baseGoal,fixedGoal,v1,v2,question};
  data[sample]=sampleData;return sampleData;
 };
 const finish=async(sample:string)=>{
  const f=data[sample],e=bots.get(sample)!;
  const current=(await e.findTask(f.task))!;assert.equal(current.revision,1);assert.match(current.lastSupplement!,/港币/);assert(current.supplementPending);
  await e.updateTask(f.task,r=>{r.supplementPending=false;});
  await e.execute(f.task,{action:"progress",text:"接受原事项港币批注",alignment:{goal:fixedGoal,acceptance,counterexample}},undefined,undefined,[],undefined,{sessionId:f.work,alignmentRevision:1});
  e.busy.delete(f.task);
  let latest="";
  await e.updateTask(f.task,async r=>{
   r.status="done";r.finishedAt=Date.now();r.summary=v2;r.hadApprovedPartial=true;r.deliveryQuality="partial";
   const saved=await saveDeliveryVersion(store,f.bot,r,v2,"final",undefined,v2);assert(saved);latest=saved.version.id;
   await (e as any).publishFinalDeliveryToChat(f.dm,r,{role:"assistant",delivery:true,conclusion:"success",text:v2,deliveryVersion:saved.version,tasks:[{id:f.task,title:r.title,status:"done"}]},false);
  });
  f.latest=latest;
  // A late original execution message and an exact replay cannot become a
  // new report or replace the already verified current version.
  await store.append(f.work,{role:"assistant",text:"旧首版内部执行消息迟到，不是交付"});
  const saved=(await e.findTask(f.task))!;await indexMatterReport(store,f.bot,owner.id,saved,f.prior,f.priorAt,v1);
  const child=(await e.control({action:"redispatch",id:f.task,confirmed:true},undefined,true,undefined,{source:"ui_control",actorId:owner.id})).id as string;
  await e.updateTask(child,r=>{r.status="waiting";r.title="核对剩余渠道";r.waiting=question;r.waitingAssist={options:[{label:"继续核查",value:"yes"},{label:"保留现状",value:"no"}],allowCustom:false};r.attentionSeq=Date.now();});
  f.child=child;assert.equal((await e.findTask(child))!.matterId,f.matter);await e.emitChanged();
 };
 transition=async sample=>{
  if(!sample.startsWith("nav-"))return finish(sample);
  const id=sample.slice(4),f=data[id],e=bots.get(id)!;
  // Real bot membership/state event supersedes a return-tab directory load
  // without changing the selected matter or its publication.
  const dm=await e.chat(owner.id),msg=await store.append(dm.id,{role:"user",actorId:owner.id,text:"另外记录一件不相关的事"});
  const another=(await e.execute("",{action:"add",kind:"todo",title:"独立新事项",text:msg.text!},undefined,undefined,[],undefined,{origin:"model_chat",actorId:owner.id,sessionId:dm.id,dmSource:{session:dm.id,seq:msg.seq!},matterContext:{session:dm.id,seq:msg.seq!}})).value.id;
  await e.updateTask(another,r=>{r.status="stopped";r.finishedAt=Date.now();});assert.notEqual((await e.findTask(another))!.matterId,f.matter);await e.emitChanged();
 };
 const verify=async(f:any)=>{
  const route=f.base+"/tasks/"+f.task+"/matter-feed?lane=timeline&unified=1",head=await get(route+"&limit=50",ownH),reports=head.cards.filter((c:any)=>c.kind==="report");
  assert.equal(reports.length,1);assert.equal(reports[0].version,f.latest);assert.equal(reports[0].activity.partial,true);
  assert.equal(head.cards.filter((c:any)=>c.task===f.task&&c.kind==="activity").length,0,"terminal and same published report are not duplicate events");
  assert.equal(head.cards.filter((c:any)=>c.kind==="decision").length,1);assert(!JSON.stringify(head).includes("旧首版内部执行消息迟到"));
  assert(head.cards.every((c:any,i:number)=>!i||head.cards[i-1].key>c.key));
  const pageKeys=[],read=(before?:string)=>get(route+"&limit=1"+(before?"&before="+encodeURIComponent(before):""),ownH);let p=await read();
  for(let i=0;i<40;i++){pageKeys.push(...p.cards.map((c:any)=>c.key));if(!p.before)break;p=await read(p.before);}
  assert.deepEqual(pageKeys,head.cards.map((c:any)=>c.key));assert.equal(new Set(pageKeys).size,pageKeys.length);
  const current=await get(route+"&exact="+encodeURIComponent(reports[0].key),ownH);assert.equal(current.card.version,f.latest);
  const markers=head.cards.filter((c:any)=>c.kind==="revision");
  assert.deepEqual(markers,[{kind:"revision",key:current.card.older,at:f.priorAt,title:"结论报告"}]);
  const note=head.cards.find((c:any)=>c.kind==="clarification");
  assert.equal(note.text,"这里改用港币");
  assert.match((await get(route+"&exact="+encodeURIComponent(note.key),ownH)).card.detail,/原文：.*人民币/);
  assert.deepEqual(head.cards.filter((c:any)=>c.kind==="intent").map((c:any)=>c.intentVersion),[2,1]);
  assert(markers[0].at<=note.at&&note.at<=reports[0].at);
  const classic=await get(route.replace("&unified=1",""),ownH);
  assert(!classic.cards.some((c:any)=>c.kind==="revision"||c.key===markers[0].key));
  assert(current.card.older);const previous=await get(route+"&exact="+encodeURIComponent(current.card.older),ownH);assert.equal(previous.card.version,f.prior);
  const oldReport=await get(f.base+"/tasks/"+f.task+"/delivery-versions/"+f.prior,ownH),newReport=await get(f.base+"/tasks/"+f.task+"/delivery-versions/"+f.latest,ownH);
  const imageIndex=oldReport.files.findIndex((f:any)=>f.name==="首版原图.png");assert(imageIndex>=0);assert(!newReport.files?.some((f:any)=>f.name==="首版原图.png"));
  const bytes=await fetch(origin+"/api"+f.base+"/tasks/"+f.task+"/delivery-versions/"+f.prior+"/files/"+imageIndex,{headers:ownH});
  assert.equal(bytes.status,200);assert.equal(Buffer.from(await bytes.arrayBuffer()).toString("base64"),"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSioAAAAASUVORK5CYII=");
  const shared=await get(route,viewH);assert(!shared.cards.some((c:any)=>c.kind==="decision"||c.recordOnly||c.activity?.recordCount>0));assert(!JSON.stringify(shared).includes(question));assert(!JSON.stringify(shared).includes("这里改用港币"));
  const active=await get(f.base+"/active-intents",ownH);assert(!active.cards.some((c:any)=>c.task===f.task));return head;
 };
 const h=await make("http"),page=await get(h.base+"/active-intents",ownH),row=page.cards.find((c:any)=>c.task===h.task);assert(row);
 const card=(await get(h.base+"/active-intents?exact="+encodeURIComponent(row.key),ownH)).card;
 await post(h.base+"/active-intents/correct",{key:card.key,slot:card.slot,task:card.task,matterId:card.matter.id,anchorTaskId:card.matter.anchor,revision:card.correctionRevision,fence:card.correctionFence,
  annotations:[{field:"goal",start:1,quote:"人民币",comment:"这里改用港币"}],clientMessageId:"timeline-http-correction-01"},ownH);
 await finish("http");await verify(h);
 // A real in-place resume clears finishedAt, so its activity can move
 // across an already returned page boundary. A fresh unrelated/backdated
 // execution is excluded by the original creation ceiling instead.
 const e=bots.get("http")!,route=h.base+"/tasks/"+h.task+"/matter-feed?lane=timeline&unified=1";
 const addExecution=async(title:string,status:"failed"|"done",when:number)=>{
  const id=(await e.control({action:"redispatch",id:h.task,confirmed:true},undefined,true,undefined,{source:"ui_control",actorId:owner.id})).id as string;
  await e.updateTask(id,r=>{r.title=title;r.status=status;r.progress=[{at:when-1000,text:"原执行进展"}];r.finishedAt=when;});
  assert.equal((await e.findTask(id))!.matterId,h.matter);return id;
 };
 const oldest=Date.now()-60000;
 for(let i=0;i<27;i++)await addExecution("更早的实际执行 "+i,i%2?"done":"failed",oldest+i*25);
 const readPage=(limit:number,before?:string,hdr=ownH)=>get(route+"&limit="+limit+(before?"&before="+encodeURIComponent(before):""),hdr);
 const allPages=async(first?:any,limit=7)=>{
  let p=first||await readPage(limit),rows:any[]=[];
  for(let i=0;i<100;i++){rows.push(...p.cards);if(!p.before){assert.equal(new Set(rows.map(c=>c.key)).size,rows.length);assert(rows.every((c,i)=>!i||rows[i-1].key>c.key));return rows;}p=await readPage(limit,p.before);}
  assert.fail("matter cursor must make progress");
 };
 const initial=await readPage(7),oldRows=await allPages(initial);assert(initial.before);
 const later=await addExecution("新增但旧日期","failed",oldest+2);
 assert.deepEqual((await allPages(initial)).map(c=>c.key),oldRows.map(c=>c.key));
 assert((await allPages()).some(c=>c.task===later));
 await get(route+"&before="+encodeURIComponent(initial.before),viewH,400);
 await new Promise(r=>setTimeout(r,3));
 const resumed=await addExecution("恢复失败的原执行","failed",Date.now()),first=await readPage(1);
 assert.equal(first.cards[0].task,resumed);assert.equal(first.cards[0].activity.status,"failed");assert(first.before);
 await post(h.base+"/control",{id:resumed,action:"resume"},ownH);assert.equal((await e.findTask(resumed))!.status,"queued");
 const stale=await get(route+"&limit=1&before="+encodeURIComponent(first.before),ownH,409);assert.equal(stale.data.code,"matter_timeline_changed");
 const fresh=(await allPages()).filter(c=>c.kind==="activity"&&c.task===resumed);assert.equal(fresh.length,1);assert.equal(fresh[0].activity.status,"queued");
 if(process.env.VEGA_TEST_CHROME==="1"){
  for(const width of [320,390,1440])await make(String(width));
  await writeFile(join(dir,"index.html"),'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><output id="result" style="position:fixed;left:-9999px">pending</output><script>window.__timelineFixture='+JSON.stringify(data)+';window.__timelinePassword='+JSON.stringify(pw)+'</script><script type="module" src="/tests/matter-one-timeline.browser-fixture.js"></script>');
  const browser=process.env.VEGA_CHROME_PATH||"chromium",shotDir=process.env.VEGA_MATTER_SCREENSHOTS;if(shotDir)await mkdir(shotDir,{recursive:true});
  for(const width of [320,390,1440]){
   const output=await browserFixtureResult(browser,origin+"/.tmp/"+basename(dir)+"/index.html",join(dir,"profile-"+width),{width,height:900,timeoutMs:55000,...(shotDir&&{screenshot:join(shotDir,"one-timeline-"+width+".png")})});
   assert.equal(output,"PASS",width+" "+output);await verify(data[String(width)]);
  }
  // A real click before receiving the older page must recover without the
  // user opening another page or losing the current reading position.
  await new Promise(r=>setTimeout(r,3));
  const browserRetry=await addExecution("浏览器翻页时恢复失败原执行","failed",Date.now()),priorTransition=transition;
  transition=async sample=>{
   if(sample!=="paged-resume")return priorTransition!(sample);
   await post(h.base+"/control",{id:browserRetry,action:"resume"},ownH);assert.equal((await e.findTask(browserRetry))!.status,"queued");
  };
  await writeFile(join(dir,"index.html"),'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><output id="result" style="position:fixed;left:-9999px">pending</output><script>window.__timelineFixture='+JSON.stringify({...h,browserRetry})+';window.__timelinePassword='+JSON.stringify(pw)+'</script><script type="module" src="/tests/matter-one-timeline-paging.browser-fixture.js"></script>');
  const recovered=await browserFixtureResult(browser,origin+"/.tmp/"+basename(dir)+"/index.html",join(dir,"profile-paging"),{width:390,height:900,timeoutMs:55000});
  assert.equal(recovered,"PASS","real matter pagination changed mid-read");
  const after=(await allPages()).filter(c=>c.kind==="activity"&&c.task===browserRetry);assert.equal(after.length,1);assert.equal(after[0].activity.status,"queued");
 }
 assert.equal(chat.mock.callCount(),0);
});
