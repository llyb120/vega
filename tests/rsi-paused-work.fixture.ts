import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import vue from "@vitejs/plugin-vue";
import { createServer } from "vite";
import { createApp, toNodeListener } from "h3";
import { initialize, createShutdownLifecycle } from "../server/core/application";
import { changeShare } from "../server/core/bot-sharing";
import { Catalog } from "../server/core/catalog";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { HeadlessBrowser } from "../server/core/headless";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import eventsGet from "../server/routes/api/events.get";
import eventsPost from "../server/routes/api/events.post";
import eventsSubscribe from "../server/routes/api/events/subscribe.post";

const browser = `
import { createVaporApp, nextTick } from 'vue';
import App from '/web/src/App.vue';
import '/web/src/style.css';
const result=document.querySelector('#result');
const check=(ok,label)=>{if(!ok)throw Error(label+' | '+document.body.innerText.slice(0,1200))};
async function wait(fn,label){const end=Date.now()+18000;while(Date.now()<end){await nextTick();const v=await fn();if(v)return v;await new Promise(r=>setTimeout(r,30))}throw Error(label+' | '+document.body.innerText.slice(0,1500))}
const tab=text=>[...document.querySelectorAll('.employee-tabs button')].find(x=>x.querySelector('.tab-name')?.textContent.trim()===text&&x.getClientRects().length);
const buttons=()=>[...document.querySelectorAll('.matter-workspace .rsi-continue-work')].filter(x=>x.getClientRects().length);
async function run(){
 const params=new URLSearchParams(location.search),member=params.get('member');
 const decision=params.has("decision");
 const log=await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:member||'rsi-action-owner',password:'synthetic-rsi-action-password'})});
 check(log.ok,'login');
 createVaporApp(App).mount('#app');
 await wait(()=>tab('事项'),'事项 tab');
 const dismiss=document.querySelector('.onboarding-guide .guide-dismiss button');if(dismiss){dismiss.click();await wait(()=>!document.querySelector('.onboarding-guide'),'dismiss teaching')}
 if(params.has('source')){
  tab('对话').click();await wait(()=>document.querySelector('.chat-composer'),'actual original chat');
  const sourceHeader=()=>[...document.querySelectorAll('.chat-message')].find(m=>m.innerText.includes('原工作进度引用测试'))?.querySelector('.chat-topic-header');
  const source=await wait(sourceHeader,'real task topic header from original message');
  check(!source.disabled&&source.innerText.includes('待'),'real accessible waiting task badge');
  source.click();const plan=params.get('plan'),work=params.get('work');
  await wait(()=>location.pathname.endsWith('/intent/'+plan)&&document.querySelector('.matter-workspace .matter-detail'),'exact actual RSI matter route not topic');
  const focus=await wait(()=>[...document.querySelectorAll('.matter-workspace li[data-timeline-task]')].find(n=>n.dataset.timelineTask===work),'linked exact work progress node');
  await wait(()=>{const r=focus.getBoundingClientRect(),s=document.querySelector('.matter-workspace .detail-scroll')?.getBoundingClientRect();return s&&r.bottom>s.top&&r.top<s.bottom;},'exact work is visible inside original matter');
  check(!location.pathname.endsWith('/intent/'+work),'work ID must not replace canonical RSI plan anchor');
  if(innerWidth>=1200){
   await wait(()=>document.querySelector('.topic-tab[aria-pressed="true"]')?.getClientRects().length,'original desktop continuation topic remains selected');
   // A topic intentionally filters the original transcript. The user's full
   // chat remains reachable without leaving the right-side matter; repeated
   // source navigation should also work from that original full-chat view.
   const main=await wait(()=>[...document.querySelectorAll('.chat-topic-tabs button')].find(b=>b.textContent.trim()==='全部对话'),'original full conversation tab');main.click();
   await wait(()=>sourceHeader()?.getClientRects().length,'original desktop full chat stays visible beside the matter');
   const all=await wait(()=>document.querySelector('.matter-workspace .timeline-toolbar .section-action'),'same matter original execution records');
   all.click();await wait(()=>document.querySelector('.matter-execution-pane'),'actual same matter execution detail');
   (await wait(sourceHeader,'same original topic header after record opens')).click();await wait(()=>!document.querySelector('.matter-execution-pane')&&document.querySelector('.matter-workspace .unified-timeline'),'same matter header explicitly returns from secondary record');
   const current=await wait(()=>[...document.querySelectorAll('.matter-workspace li[data-timeline-task]')].find(n=>n.dataset.timelineTask===work),'same matter exact work timeline after record');
   await wait(()=>{const r=current.getBoundingClientRect(),p=document.querySelector('.matter-workspace .detail-scroll')?.getBoundingClientRect();return p&&r.bottom>p.top&&r.top<p.bottom;},'same work focused after explicit same-matter reclick');
  }
  result.textContent='ok';return;
 }
 tab('事项').click();await wait(()=>document.querySelector('.matter-workspace'),'actual matter workspace');
 if(member){await new Promise(r=>setTimeout(r,700));check(!buttons().length,'shared cannot see owner-only recovery');result.textContent='ok';return}
 const dir=await wait(()=>[...document.querySelectorAll('.matter-directory-item')].find(x=>x.textContent.includes('持续检查测试日志')),'exact original matter');
 check(dir.textContent.includes(decision?'待你补充':'需要你处理'),'owner matter surfaces attention instead of auto-follow');
 dir.click();
 const header=await wait(()=>document.querySelector('.matter-workspace .detail-header .rsi-state[data-rsi-state=needs_owner]'),'compact actual owner status');
 const planId=params.get("plan");
 const feed=await (await fetch('/api/employees/'+location.pathname.split('/')[2]+'/tasks/'+planId+'/matter-feed?lane=timeline&unified=1')).json();
 const grant=feed.rsiStatuses?.find(s=>s.plan===planId);
 check(grant?.lastCheck?.outcome==='found'&&grant?.focus?.next==='核对'&&grant?.progress?.some(p=>p.acceptance==='核对实际记录值及核实状态'),'real RSI internal data preserved at host, not removed from execution');
 check(!header.closest('.detail-header').querySelector('.rsi-direction,.rsi-focus,.rsi-checks,.rsi-cadence')&&!/自动调整复扫周期|目标与验收进展|上次查到什么|上次检查/.test(header.closest('.detail-header').innerText),'no internal details inside header');
 if(decision){
  const timeline=()=>document.querySelector(".matter-workspace .unified-timeline");
  const form=await wait(()=>timeline()?.querySelector(".matter-decision-actions"),"direct real RSI original question");
  check(timeline().querySelectorAll(".matter-decision-actions").length===1,"one current direct form");
  check(!document.querySelector(".attention-strip,.attention-notice"),"no top banner");
  const original=form.closest("li[data-kind=decision]"),at=Number(original.dataset.at),url=location.href;
  check(!original.querySelector(".special-decision")&&form.innerText.includes("请选择统计口径"),"question and choices directly present");
  const bot=location.pathname.split("/")[2],plan=params.get("plan"),work=params.get("work");
  check(plan&&work,"exact RSI grant and original work identity");
  const path="/api/employees/"+encodeURIComponent(bot)+"/tasks/"+encodeURIComponent(plan)+"/matter-decisions?task="+encodeURIComponent(work);
  const read=async(pathname)=>{const response=await fetch(pathname);check(response.ok,"read actual authorized original decision");return response.json()};
  const before=await read(path),current=before.cards.find(c=>c.current&&c.task===work);
  check(current?.decision&&current.at===at&&current.text.includes("请选择统计口径"),"current visible question binds the actual original RSI work");
  const start=timeline().querySelector("[data-kind=start]"),startedAt=Number(start?.dataset.at);
  check(start&&startedAt<=at,"original matter starts before the current question");
  const stable=[...timeline().querySelectorAll('[data-kind=step],[data-kind=report]')].map(n=>n.dataset.timelineKey);
  (await wait(()=>form.querySelector(".assist-option"),"actual original option")).click();
  // Settled questions and the user's replies are chat history, not
  // progress milestones. The exact original record remains readable.
  await wait(()=>timeline()&&!timeline().querySelector(".matter-decision-actions,[data-kind=decision],[data-kind=decision_reply]"),"answered question and reply leave the matter timeline");
  await wait(()=>document.querySelector('.matter-workspace .rsi-state')?.dataset.rsiState==='working',"same original RSI work resumes");
  const history=await wait(async()=>{const h=await read(path);return h.cards.some(c=>c.kind==="decision_reply"&&c.text.includes("已交付")&&c.task===work)&&h;},"actual persisted answer remains available in original history");
  const prior=history.cards.find(c=>c.key===current.key&&c.kind==="decision"),answers=history.cards.filter(c=>c.kind==="decision_reply"&&c.text.includes("已交付")&&c.task===work);
  check(prior&&!prior.current&&!prior.decision&&prior.at===at&&answers.length===1&&answers[0].at>=at&&answers[0].key!==prior.key,"actual original question and one reply retained with ordered timestamps");
  check((await read(path+"&current=1")).cards.length===0,"no settled original can become an actionable current question");
  await new Promise(r=>setTimeout(r,300));await nextTick();
  const rail=timeline(),retainedStart=rail?.querySelector("[data-kind=start]");
  check(rail&&retainedStart&&Number(retainedStart.dataset.at)===startedAt&&location.href===url,"original matter start and route remain unchanged");
  check(rail.querySelector('[data-kind=activity][data-activity-task="'+work+'"]'),"original work remains a progress milestone");
  check(stable.every(key=>[...rail.querySelectorAll('[data-kind=step],[data-kind=report]')].some(n=>n.dataset.timelineKey===key)),"existing important result and artifact milestones survive");
  check(!rail.querySelector(".matter-decision-actions,[data-kind=decision],[data-kind=decision_reply]"),"async refresh cannot resurrect answered questions or replies");
  result.textContent="ok";return;
 }
 const b=await wait(()=>buttons()[0],'direct continue button in the original timeline');
 check(buttons().length===1,'no duplicate recovery buttons');check(b.closest('li[data-kind=activity]'),'same timeline');
 check(b.textContent.trim()==='继续完成剩余工作'&&b.getBoundingClientRect().height>=40,'clear actionable button');
 b.scrollIntoView({block:'center'});const rect=b.getBoundingClientRect();check(rect.left>=0&&rect.right<=innerWidth+1,'action fits viewport');
 b.click();await wait(()=>document.querySelector('.matter-workspace')?.innerText.includes('已安排续做原工作。'),'explicit acknowledgement');
 await wait(()=>!buttons().length,'stale action removed, same matter');
 await wait(()=>document.querySelector('.matter-workspace .rsi-state')?.dataset.rsiState==='working','original work queued in same RSI');
 result.textContent='ok';
}
run().catch(e=>{result.textContent=e.stack||String(e)});
`;

export async function fixture(t:TestContext){
 const dir=await mkdtemp(join(tmpdir(),"vega-rsi-action-")),file=join(dir,"diagnostic.json");
 await writeFile(file,'{"deliveredRuns":1,"verified":false}\n');
 const listener=toNodeListener(createApp().use(authMiddleware).use("/api/events/subscribe",eventsSubscribe)
  .use("/api/events",event=>event.method==="POST"?eventsPost(event):eventsGet(event)).use("/api",apiHandler));
 const entry="/rsi-action-fixture.js",server=await createServer({configFile:false,cacheDir:join(dir,"vite-cache"),logLevel:"error",
  server:{host:"127.0.0.1",port:0,watch:null},plugins:[vue(),{name:"rsi-action-fixture",resolveId:id=>id===entry?id:undefined,load:id=>id===entry?browser:undefined,
    configureServer(vite){vite.middlewares.use((req,res,next)=>{
      if(req.url?.startsWith("/api/"))return void listener(req,res);if(!req.url?.startsWith("/employees/"))return next();
      res.setHeader("Content-Type","text/html;charset=utf-8");res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><output id="result" hidden>pending</output><script type="module" src="'+entry+'"></script>');
    })}}]});
 await server.listen();const addr=server.httpServer!.address();assert(addr&&typeof addr!=="string");
 const origin="http://127.0.0.1:"+addr.port;
 const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"fixture.db"),VEGA_TOKEN:"local-rsi-action",VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
 const previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 let stop:(()=>Promise<void>)|undefined;t.after(async()=>{await stop?.();await server.close();for(const[k,v]of previous)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100})});
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const app=await initialize("",""),{engine,store}=app;engine.employee.closed=true; stop=createShutdownLifecycle(app,{disabled:true}).closeAll;
 const password="synthetic-rsi-action-password";
 const owner=await app.auth.add({username:"rsi-action-owner",password,role:"admin"});
 const member=await app.auth.add({username:"rsi-action-member",password,role:"operator"});
 const viewer=await app.auth.add({username:"rsi-action-viewer",password,role:"operator"});
 await store.put("config",{model:"p/m",scenes:{lightweight:["p/m"],coding:["p/m"]},scheduler:{globalSlots:4,perEmployeeSlots:4},provider:{p:{api:"openai-completions",baseURL:"http://127.0.0.1:1",models:{m:{limit:{context:128000,output:8192}}}}}});
 const headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
 async function req(path:string,body?:object,code=200,h=headers){const res=await fetch(origin+"/api"+path,{method:body?"POST":"GET",headers:h,...(body&&{body:JSON.stringify(body)})});const data=await res.json() as any;assert.equal(res.status,code,path+" "+JSON.stringify(data));
  if(path==="/auth/login"){h.Cookie=res.headers.get("set-cookie")!.split(";")[0];h["X-CSRF-Token"]=data.csrfToken;}return data;}
 await req("/auth/login",{username:"rsi-action-owner",password});
 const memberH={Origin:origin,"Content-Type":"application/json"},viewerH={...memberH};
 await req("/auth/login",{username:"rsi-action-member",password},200,memberH);
 await req("/auth/login",{username:"rsi-action-viewer",password},200,viewerH);
 let serial=0;
 async function prepare(mode:"gap"|"decision"="gap"){
  const id=++serial,profile=await engine.employee.create({name:"持续测试"+id,cwd:dir},owner.id),employee=await engine.employee.for(profile.id),base="/employees/"+profile.id;
  await employee.control({action:"settings",rsiEnabled:true},undefined,true,undefined,{source:"ui_control",actorId:owner.id});
  await employee.updateProfile(p=>{p.experimentalAlignment=false;});
  await changeShare(employee,owner,{userId:member.id,access:"use"});await changeShare(employee,owner,{userId:viewer.id,access:"read"});
  let attempts=0,success=false;
  const call=(id:string,name:string,args:any)=>({role:"assistant",calls:[{id,name,arguments:args}]});
  engine.providers.chat=async(_m,_s,history,_tools,_sig,_emit,thread)=>{
   const session=thread?await store.session(thread):undefined;
   const task=session?.taskId?await employee.findTask(session.taskId):undefined;
   if(!task)return {role:"assistant",text:"已收到。"};
   if(task.rsi?.kind==="scan"){
    if(!history.some(m=>m.callId==="dispatch"))return call("dispatch","employee_task_create",{instructions:"核查本地合成统计，不修改、不发布。",dedupeKey:"local-gap-"+id,objective:{acceptance:"核对实际记录值及核实状态",reason:"仍需核查"}});
    return call("checkpoint","rsi_checkpoint",{state:"review",focus:"统计",observation:"待查",next:"核对"});
   }
   if(!history.some(m=>m.callId==="original-read"))return call("original-read","read",{path:file});
   if(mode==="decision")return call("real-user-question","task_ask_user",{question:"请选择统计口径。",options:[{label:"已交付"},{label:"全部"}]});
   if(success){
    const read=history.findLast(m=>m.role==="tool"&&m.callId==="recheck"&&!m.error);
    if(!read)return call("recheck","read",{path:file});
    const body="本机诊断真实读取：deliveredRuns 为 1，verified 为 false。没有执行任何发布。";
    const report=(await store.messages(thread!)).find(m=>m.role==="assistant"&&m.model&&m.text===body);
    if(!report)return {...call("report","task_progress",{message:"核对真实值"}),model:"p/m",text:body};
    return call("finish","task_complete",{summary:"本机诊断核对完成",evidence:"main#"+read.seq,deliverableRefs:[report.seq]});
   }
   assert(++attempts<=4,"bounded actual rejections");
   return {...call("bad-"+attempts,"task_complete",{summary:"未核实",evidence:"main#999999"}),model:"p/m",text:"现有统计还缺真实依据。"};
  };
  const dm=await req(base+"/messages",{text:"持续检查测试日志",clientMessageId:"rsi-action-"+id+"-synthetic-message"});
  const deadline=Date.now()+10000;while(engine.active.has(dm.id)&&Date.now()<deadline)await new Promise(r=>setTimeout(r,20));assert(!engine.active.has(dm.id));
  const plan=(await employee.state()).tasks.find(x=>x.rsi?.kind==="plan");assert(plan?.matterId&&plan.schedule);
  await employee.tick(Math.max(Date.now(),plan.schedule.dueAt),{maxClaim:1});assert(await employee.waitIdle(12000));
  const work=(await employee.state()).tasks.find(x=>x.rsi?.kind==="work");assert(work);
  const tick=async()=>{const x=(await employee.findTask(work.id))!;await employee.tick(Math.max(Date.now(),x.nextCheckAt||0),{maxClaim:1});assert(await employee.waitIdle(15000));};
  await tick();const parked=(await employee.findTask(work.id))!;assert.equal(parked.status,mode==="gap"?"review_paused":"waiting",JSON.stringify(parked));assert.equal(attempts,mode==="gap"?3:0);assert(parked.workSession&&!parked.recovery?.kind);
  if(mode==="gap")assert.equal(parked.deliveryReviewStatus,"host_gaps");assert(!parked.deliverable&&!parked.delivered);
  const feed=(h=headers,code=200)=>req(base+"/tasks/"+plan.id+"/matter-feed?lane=timeline&unified=1",undefined,code,h);
  const offer=async()=>{const page=await feed();assert.equal(page.rsiStatuses[0].state,"needs_owner");const a=page.rsiStatuses[0].pausedWork;assert.equal(a?.length,1);assert.equal(a[0].task,work.id);return a[0];};
  const body=(a:any)=>({task:a.task,plan:a.plan,matter:a.matter,token:a.token});
  const submit=(a:any,code=200,h=headers)=>req(base+"/rsi-continue-work",body(a),code,h);
  const submitRace=async(a:any)=>{
   const post=()=>fetch(origin+"/api"+base+"/rsi-continue-work",{method:"POST",headers,body:JSON.stringify(body(a))}).then(async r=>{await r.text();return r.status;});
   return (await Promise.all([post(),post()])).sort((a,b)=>a-b);
  };
  return {base,profile,employee,plan,work:parked,feed,offer,submit,submitRace,tick,success(){success=true;},get attempts(){return attempts;}};
 }
 return {dir,origin,store,prepare,req,memberH,viewerH};
}
