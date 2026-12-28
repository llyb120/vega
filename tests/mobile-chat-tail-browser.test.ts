import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createApp, toNodeListener } from "h3";
import vue from "@vitejs/plugin-vue";
import { build } from "vite";
import { Catalog } from "../server/core/catalog";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { HeadlessBrowser } from "../server/core/headless";
import { initialize, createShutdownLifecycle } from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import eventsGet from "../server/routes/api/events.get";
import eventsPost from "../server/routes/api/events.post";
import eventsSubscribe from "../server/routes/api/events/subscribe.post";
import { browserFixtureResult } from "./browser-fixture-result";
import { sleep } from "../server/core/util";

const fixture = `
import { createVaporApp, nextTick } from 'vue';
import App from '/web/src/App.vue';
import '/web/src/style.css';
const result=document.querySelector('#result'), params=new URLSearchParams(location.search), bot=params.get('bot');
const native=window.fetch.bind(window), chatPath='/api/employees/'+bot+'/chat', sendPath='/api/employees/'+bot+'/messages';
const wait=async (fn,label,ms=7000)=>{const until=Date.now()+ms;while(Date.now()<until){await nextTick();const v=fn();if(v)return v;await new Promise(r=>setTimeout(r,25));}throw Error(label+' | '+document.body.innerText.slice(-1200));};
const check=(cond,label)=>{if(!cond)throw Error(label);};
let posts=0, tailReads=0, firstBeforeReply=false, session='', focusBound=false, lost=0, drop=true, rotating=false;
const acks=[];
let holdHead=false, delayedHeadRelease, fullGets=0;
let detailReady=false, tutorialSkipped=false;
window.fetch=async(url,init={})=>{
 const u=new URL(url,location.href), method=init.method||'GET';
 // The summary/detail of a newly created Bot really contains no chatSession.
 // Finish that snapshot before its initial authorized GET lazily creates the DM.
 if(method==='GET'&&u.pathname===chatPath&&!u.searchParams.has('tail')&&!detailReady)
    await wait(()=>detailReady,'detail snapshot missing');
 let response=await native(url,init);
 if(method==='GET'&&u.pathname==='/api/employees/'+bot){detailReady=true;}
 if(u.pathname==='/api/auth/onboarding'&&method==='POST'&&response.ok&&JSON.parse(init.body).action==='skip'){
    const body=await response.clone().json();
    tutorialSkipped=body.onboarding?.status==='skipped'&&body.onboarding.autoPresented===true;
 }
 if(u.pathname===sendPath&&method==='POST') posts++;
 if(u.pathname===chatPath+'/read'&&method==='POST')acks.push(JSON.parse(init.body));
 if(method==='GET'&&u.pathname===chatPath&&response.ok){
    const body=await response.clone().json();
    if(body.session?.id) session=body.session.id;
    if(u.searchParams.has('tail')){
      tailReads++;
      if(holdHead&&!delayedHeadRelease){
        await new Promise(resolve=>{delayedHeadRelease=resolve;});
      }
    }else{
      if(u.searchParams.has('limit'))fullGets++;
      if(posts===1 && body.running===true && Array.isArray(body.messages) && !body.messages.some(x=>x.text==='第一条已经持久化'))firstBeforeReply=true;
    }
 }
 if(u.pathname==='/api/events/subscribe'&&method==='POST'){
    const body=JSON.parse(init.body);
    if(session&&body.chat==='s:'+session)focusBound=true;
 }
 if(u.pathname==='/api/events'&&method==='GET'&&session&&u.searchParams.get('chat')==='s:'+session)focusBound=true;
 if(u.pathname!=='/api/events'||method!=='GET'||!response.ok||!response.body)return response;
 // Real authorized SSE bytes from H3; simulate a weak path which loses completion
 // frames while retaining a healthy control channel. Never mock persisted rows.
 const reader=response.body.getReader(),dec=new TextDecoder(),enc=new TextEncoder();let pending='';
 const body=new ReadableStream({async pull(c){try{for(;;){const item=await reader.read();if(item.done){c.close();return;}
   pending+=dec.decode(item.value,{stream:true});let cut, sent=false;
   while((cut=pending.indexOf('\\n\\n'))>=0){const block=pending.slice(0,cut);pending=pending.slice(cut+2);
     const event=block.startsWith('data: ')?JSON.parse(block.slice(6)):null;
     if(rotating&&event&&['employee_changed','message_end','done','started','user'].includes(event.type))continue;
     if(drop&&event?.session===session&&['message_end','done'].includes(event.type)){lost++;continue;}
     c.enqueue(enc.encode(block+'\\n\\n'));sent=true;
   }if(sent)return;
 }}catch(e){c.error(e);}},cancel(){return reader.cancel();}});
 return new Response(body,{status:response.status,headers:response.headers});
};
const shown=text=>[...document.querySelectorAll('.chat-main .chat-message,.chat-main .chat-row,.chat-main .chat-bubble')].some(el=>el.textContent.includes(text))||document.querySelector('.chat-main')?.innerText.includes(text);
const send=async text=>{
 const composer=await wait(()=>document.querySelector('textarea[aria-label="发给热心市民的消息"]'),'composer missing');
 composer.value=text;composer.dispatchEvent(new Event('input',{bubbles:true}));await nextTick();
 const form=composer.closest('form');check(form,'composer form missing');form.requestSubmit();
};
async function checkMobileWorkspace() {
 const q=s=>document.querySelector(s), bounds=el=>el.getBoundingClientRect();
 const tabs=q('.employee-tabs'), more=q('.more-tabs');
 check(!q('.work-toggle')&&!q('.work-panel'),'duplicate work panel remains');
 if(innerWidth>=768){
   check(!more?.getClientRects().length,'mobile sheet trigger leaked to desktop');
   check([...tabs.querySelectorAll('button:not(.more-tabs)')].every(el=>el.getClientRects().length),'missing desktop tab');
   return;
 }
 const reachable=el=>{
   const b=bounds(el);
   return el.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2));
 };
 const shortcuts=[...tabs.querySelectorAll('button')].filter(el=>el.getClientRects().length);
 check(tabs.scrollWidth<=tabs.clientWidth+1 && bounds(q('.employee-header')).height<=86,'workspace header too tall or clipped');
 check(shortcuts.includes(more) && shortcuts.every(el=>bounds(el).height>=34 && bounds(el).height<=40 && reachable(el)),
   'workspace shortcuts must fit on one compact, tappable row');
 more.click();
 const sheet=q('dialog.workspace-sheet[open]');
 check(sheet?.innerText.includes('设置') && sheet.innerText.includes('日程表'),'owner workspace actions inaccessible');
 const actions=[...sheet.querySelectorAll('.sheet-grid button')];
 check(actions.length>1 && bounds(actions[0]).top===bounds(actions[1]).top && actions.every(el=>
   el.scrollWidth<=el.clientWidth+1 && bounds(el).height>=44 && bounds(el).height<=50 && reachable(el)),
   'workspace actions misaligned or obscured');
 sheet.querySelector('.sheet-head button').click();
 check(!sheet.open,'workspace sheet did not dismiss');
 const tab=label=>[...tabs.querySelectorAll('button')].find(b=>b.querySelector('.tab-name')?.textContent.trim()===label);
 tab('事项').click();
 const search=await wait(()=>q('.matter-directory [aria-label="搜索原记录"]'),'original record search unreachable');
 check(bounds(search).height>=44&&reachable(search),'original record search must remain tappable');search.click();
 const field=await wait(()=>q('.search-field'),'search missing');
 const style=document.documentElement.style, height=style.getPropertyValue('--app-height');
 style.setProperty('--app-height','340px');
 try {
   await wait(()=>bounds(q('.search-foot')).bottom<=341,'search clipped below keyboard');
   check(getComputedStyle(field).fontSize==='16px' && bounds(q('.search-foot')).bottom<=341,'search outside keyboard viewport');
   const filters=q('.search-filters [role="tablist"]');
   check(filters.scrollWidth<=filters.clientWidth+1,'status filters clipped');
   q('[aria-label="关闭搜索面板"]').click();
   tab('对话').click();
   await nextTick();
   check(!q('.work-panel')&&!q('.chat-main').inert,'chat tab did not return without duplicate work panel');
   const draft=q('.chat-composer textarea'), input=q('.chat-composer input[type="file"]'), files=new DataTransfer();
   for(let i=0;i<6;i++) files.items.add(new File(['example'], '很长的会议记录和文件名称'+i+'.txt',{type:'text/plain'}));
   input.files=files.files;
   input.dispatchEvent(new Event('change',{bubbles:true}));
   draft.value='写一份摘要'.repeat(100);
   draft.dispatchEvent(new Event('input',{bubbles:true}));
   await wait(()=>q('.file-count')?.textContent==='6'&&!q('.upload-bar'),'attachment count missing');
   await new Promise(requestAnimationFrame);
   const extras=q('.composer-extras'), send=q('.chat-composer .send'), box=bounds(send);
   check(getComputedStyle(draft).fontSize==='16px' && extras.scrollWidth>extras.clientWidth,'composer does not fit on mobile');
   check(box.height>=44 && box.bottom<=340 && send.contains(document.elementFromPoint(box.left+box.width/2,box.top+box.height/2)),'submit blocked by keyboard or attachments '+JSON.stringify(box));
   for(let i=0;i<6;i++){q('.attach-remove').click();await nextTick();}
   check(!q('.attachment-chip'),'file removal failed');
   draft.value=''; draft.dispatchEvent(new Event('input',{bubbles:true}));
 } finally {style.setProperty('--app-height',height);}
}
async function release(n){const r=await native('/fixture/release?bot='+encodeURIComponent(bot)+'&turn='+n);check(r.ok,'real persisted reply failed: '+await r.text());}
(async()=>{try{
 const login=await native('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'owner-mobile',password:'fixture-mobile-password'})});
 check(login.ok,'real local login failed');
 const onboarding=(await login.json()).onboarding;
 history.replaceState(null,'','/employees/'+bot);
 const app=createVaporApp(App);app.mount('#app');
 await wait(()=>session&&document.querySelector('textarea[aria-label="发给热心市民的消息"]'),'initial authorized chat not hydrated');
 await wait(()=>focusBound,'empty DM was not bound to the focused SSE subscription');
 // The first authenticated workspace now deliberately presents a modal tutorial.
 // Exercise the actual skip action before testing controls behind it; neither
 // bypass onboarding nor weaken the existing geometry/hit-target assertions.
 if(innerWidth===360){
   check(onboarding?.status==='active'&&onboarding.autoPresented===false,'fixture did not start with a new learner');
   const guide=await wait(()=>document.querySelector('dialog.onboarding-guide:modal'),'new learner did not see tutorial');
   const skip=[...guide.querySelectorAll('button')].find(b=>b.textContent.trim()==='跳过教学');
   check(skip&&!skip.disabled,'tutorial cannot be skipped');
   const box=skip.getBoundingClientRect();
   check(box.height>=34&&skip.contains(document.elementFromPoint(box.left+box.width/2,box.top+box.height/2)),'tutorial skip is not tappable');
   skip.click();
   await wait(()=>tutorialSkipped&&!document.querySelector('dialog.onboarding-guide[open]'),'tutorial skip not persisted or dialog still open');
 }else{
   check(onboarding?.status==='skipped'&&onboarding.autoPresented===true,'new browser profile lost the saved tutorial dismissal');
   check(!document.querySelector('dialog.onboarding-guide[open]'),'skipped tutorial reopened in another profile');
 }
 await checkMobileWorkspace();
 await send('手机第一条');
 await wait(()=>posts===1&&firstBeforeReply,'first acknowledged GET did not precede reply commit');
 await release(1);
 await wait(()=>lost>=2,'real completion frames were not lost by the fixture');
 await wait(()=>shown('第一条已经持久化')&&!document.querySelector('.chat-typing'),'first persisted reply invisible or typing stuck without second send',8000);
 if(innerWidth<768){
   const reply=document.querySelector('.chat-message.assistant'),heading=reply.querySelector('.chat-heading');
   const actions=[...heading.querySelectorAll('.chat-reply')],bubble=reply.querySelector('.chat-bubble').getBoundingClientRect();
   check(heading.getBoundingClientRect().height<=30 && actions.length && actions.every(el=>{
     const b=el.getBoundingClientRect();
     return b.width>=32 && b.height>=32 && b.bottom<=bubble.top+1 &&
       el.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2));
   }),'message actions too tall, overlapping the bubble or blocked');
 }
 check(posts===1,'reconciliation re-sent the user message');
 check(tailReads>0,'fallback head probe did not run');
 drop=false;holdHead=true;
 await send('手机第二条');
 await wait(()=>posts===2,'second actual send missing');
 await wait(()=>shown('第一条已经持久化'),'second send did not expose previously persisted reply');
 await wait(()=>delayedHeadRelease,'actual tail head did not start before second reply');
 await release(2);
 await wait(()=>shown('第二条只回复一次'),'normal SSE second response missing while old head held');
 const beforeFull=fullGets;
 holdHead=false;delayedHeadRelease();
 await new Promise(r=>setTimeout(r,250));
 check(fullGets===beforeFull&&shown('第一条已经持久化')&&shown('第二条只回复一次'),'late older head treated as reset');
 check(posts===2,'duplicate send');
 // Replayed completion/user events and fallback HTTP may both observe the same row;
 // the final canonical visible reply must exist once, with no optimistic duplicates.
 const text=document.querySelector('.chat-main').innerText;
 check(text.split('第一条已经持久化').length===2 && text.split('第二条只回复一次').length===2,'duplicate visible reply');
 // Actual new authorized session with larger numbers; the reset notification
 // is lost. A resumed foreground must replace rather than merge old history.
 rotating=true;
 const prior=session, rotation=await native('/fixture/rotate?bot='+encodeURIComponent(bot));
 check(rotation.ok,'server session replacement failed');
 const replaced=await rotation.json();
 window.dispatchEvent(new Event('pageshow'));
 await wait(()=>session===replaced.id&&shown('替换后真实新会话'),'replacement session not displayed');
 check(!shown('第一条已经持久化')&&!shown('第二条只回复一次'),'old private rows reappeared in a replacement session');
 await wait(()=>acks.some(a=>a.session===replaced.id&&a.through===replaced.lastSeq),'new scope read ACK missing');
 check(session!==prior&&posts===2,'rotation cannot resubmit messages');
 check(!document.querySelector('dialog.onboarding-guide[open]'),'tutorial unexpectedly reopened during ordinary chat');
 app.unmount();
 result.textContent='PASS';
}catch(e){result.textContent='FAIL '+(e.stack||e.message);}})();
`;

test("real Engine/H3 and App repair a lost mobile completion before another message is sent", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 150000,
}, async t => {
  const dir=await mkdtemp(join(tmpdir(),"vega-mobile-tail-")), entry=resolve("tests/__mobile_chat_tail_fixture__.js");
  const assets=new Map<string,{type:string;body:Buffer|string}>();
  const app=createApp().use(authMiddleware)
    .use("/api/events/subscribe",eventsSubscribe)
    .use("/api/events",event=>event.method==="POST"?eventsPost(event):eventsGet(event))
    .use("/api",apiHandler);
  const listener=toNodeListener(app);
  let releaseReply: (bot:string, n:number)=>Promise<void> = async()=>{throw Error("not initialized");};
  let rotate: (bot:string)=>Promise<{id:string,lastSeq:number}> = async()=>{throw Error("not initialized");};
  const oldDialogs=new Map<string,string>();
  const server=createServer(async (req,res)=>{
    const url=new URL(req.url||"/","http://local");
    if(url.pathname==="/fixture/release"){
      try{await releaseReply(url.searchParams.get("bot")||"",Number(url.searchParams.get("turn")));res.end("ok");}
      catch(e){res.statusCode=500;res.end(String(e));} return;
    }
    if(url.pathname==="/fixture/rotate"){
      try{const state=await rotate(url.searchParams.get("bot")||"");res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify(state));}
      catch(e){res.statusCode=500;res.end(String(e));}return;
    }
    const asset=assets.get(url.pathname);
    if(asset){res.writeHead(200,{"content-type":asset.type});res.end(asset.body);return;}
    listener(req,res);
  });
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  const origin="http://127.0.0.1:"+(server.address() as AddressInfo).port;
  const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"test.db"),VEGA_TOKEN:"fictional-mobile-tail-token",VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
  const previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  let shutdown:(()=>Promise<void>)|undefined;
  t.after(async()=>{
    await shutdown?.(); server.closeAllConnections();
    await new Promise<void>(r=>server.close(()=>r()));
    for(const [key,value]of previous)if(value===undefined)delete process.env[key];else process.env[key]=value;
    await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
  t.mock.method(ChromeBridge.prototype,"start",async()=>{});
  t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
  const instance=await initialize("","");const {engine,store}=instance;engine.employee.closed=true;
  shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
  await store.put("config",{scenes:{lightweight:["fixture/model"]},provider:{fixture:{api:"openai-completions",baseURL:origin,models:{model:{limit:{context:128000,output:8192}}}}}});
  const started=new Map<string,{release:()=>void; calls:number}>();
  const calls=new Map<string,number>();
  engine.providers.chat=async(_model,_system,rows)=>{
    const last=[...rows].reverse().find(m=>m.role==="user"&&m.runtime!=="dynamic");
    const key=last?.text?.includes("手机第二条")?"second":"first";
    calls.set(key,(calls.get(key)||0)+1);
    let release!:()=>void;const wait=new Promise<void>(r=>{release=r;});started.set(key,{release,calls:calls.get(key)!});await wait;
    return {role:"assistant",text:key==="first"?"第一条已经持久化":"第二条只回复一次"};
  };
  releaseReply=async(bot,n)=>{
    const key=n===1?"first":"second";
    for(let i=0;i<200&&!started.has(key);i++)await sleep(20);
    const pending=started.get(key);assert(pending,"provider did not start");pending.release();started.delete(key);
    const employee=await engine.employee.for(bot), dialog=await employee.chat((await employee.profile()).ownerId);
    const text=n===1?"第一条已经持久化":"第二条只回复一次";
    for(let i=0;i<200;i++){
      const rows=await store.messages(dialog.id);
      if(rows.some(m=>m.role==="assistant"&&m.text===text)&&!engine.active.has(dialog.id))return;
      await sleep(20);
    }
    assert.fail("reply was not durably committed");
  };
  rotate=async(bot)=>{
    const employee=await engine.employee.for(bot), profile=await employee.profile();
    const old=(await employee.chat(profile.ownerId)).id;oldDialogs.set(bot,old);
    const session=await store.newSession({title:profile.name,cwd:dir,ownerId:profile.ownerId,employeeId:bot});
    for(let i=1;i<9;i++)await store.append(session.id,{role:"assistant",text:i===8?"替换后真实新会话":"新会话 "+i});
    await employee.update(s=>{s.chatSession=session.id;});
    return {id:session.id,lastSeq:8};
  };
  const headers:Record<string,string>={Origin:origin,"content-type":"application/json"};
  const post=async(path:string,data:object)=>{
    const r=await fetch(origin+"/api"+path,{method:"POST",headers,body:JSON.stringify(data)});
    const body=await r.json() as any;assert.equal(r.status,200,JSON.stringify(body));
    if(path==="/auth/setup"){headers.Cookie=r.headers.get("set-cookie")!.split(";")[0];headers["x-csrf-token"]=body.csrfToken;}
    return body;
  };
  await post("/auth/setup",{setupToken:env.VEGA_TOKEN,username:"owner-mobile",password:"fixture-mobile-password"});
  await build({configFile:false,logLevel:"silent",define:{"process.env.NODE_ENV":'"production"',__VEGA_BUILD_VERSION__:'"fixture"',__VEGA_BUILD_TIME__:'"fixture"'},
    plugins:[vue(),{name:"mobile-tail-fixture",resolveId:id=>id===entry?id:undefined,load:id=>id===entry?fixture:undefined}],
    build:{lib:{entry,name:"mobiletail",formats:["iife"],fileName:()=>"fixture.js",cssFileName:"fixture"},rollupOptions:{output:{inlineDynamicImports:true}},outDir:join(dir,"assets")}});
  // Top-level await in a library fixture must stay in the emitted async body.
  assets.set("/fixture.js",{type:"text/javascript",body:await readFile(join(dir,"assets","fixture.js"))});
  assets.set("/fixture.css",{type:"text/css",body:await readFile(join(dir,"assets","fixture.css"))});
  assets.set("/",{type:"text/html;charset=utf-8",body:'<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><main id="app"></main><output id="result">pending</output><script src="/fixture.js"></script>'});
  for(const width of [360,390,1280]){
    started.clear();calls.clear();
    const bot=await post("/employees",{name:"手机模拟 "+width,cwd:dir});
    const report=await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium",origin+"/?bot="+bot.id,join(dir,"profile-"+width),{width,height:844,timeoutMs:30000});
    // If the browser fails before releasing a provider, unblock shutdown, not the assertion.
    for(const pending of started.values())pending.release();
    assert.equal(report,"PASS","viewport "+width);
    assert.deepEqual([...calls.entries()].sort(),[["first",1],["second",1]],"each actual input uses one model turn");
    const employee=await engine.employee.for(bot.id), dialog=await employee.chat((await employee.profile()).ownerId);
    const rows=await store.messages(oldDialogs.get(bot.id)!);
    assert.equal(rows.filter(m=>m.role==="user"&&m.text==="手机第一条").length,1);
    assert.equal(rows.filter(m=>m.role==="user"&&m.text==="手机第二条").length,1);
    assert.equal(rows.filter(m=>m.role==="assistant"&&m.text==="第一条已经持久化").length,1);
    assert.equal(rows.filter(m=>m.role==="assistant"&&m.text==="第二条只回复一次").length,1);
    // A deferred review / delivery can change an old card in place, without
    // adding a message. Real head reads must notice its revision as well.
    const notice=await store.upsertTaskNotice(dialog.id,"fixture-notice",()=>({role:"assistant",text:"旧报告草稿"}));
    assert(notice);
    const readHead=async()=>{
      const response=await fetch(origin+"/api/employees/"+bot.id+"/chat?tail=1",{headers});
      assert.equal(response.status,200);assert.equal(response.headers.get("cache-control"),"no-store");
      return await response.json() as any;
    };
    const before=await readHead();
    await store.upsertTaskNotice(dialog.id,"fixture-notice",()=>({role:"assistant",text:"最终报告"}));
    const after=await readHead();
    assert.equal(after.lastSeq,before.lastSeq);
    assert.equal(after.updateRev,before.updateRev+1);
    assert.deepEqual(Object.keys(after).sort(),["lastSeq","running","session","updateRev"],"head never returns bodies or task data");
    const delta=await fetch(origin+"/api/employees/"+bot.id+"/chat?after="+before.lastSeq+"&updatedAfter="+before.updateRev,{headers});
    assert.equal(delta.status,200);
    const body=await delta.json() as any;
    assert.equal(body.messages.find((m:any)=>m.seq===notice.row.seq)?.text,"最终报告");
  }
});
