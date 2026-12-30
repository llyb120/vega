import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import vue from "@vitejs/plugin-vue";
import { createServer } from "vite";
import { createApp, toNodeListener } from "h3";
import { initialize, createShutdownLifecycle } from "../server/core/application";
import { changeShare } from "../server/core/bot-sharing";
import { Catalog } from "../server/core/catalog";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { HeadlessBrowser } from "../server/core/headless";
import { stickerTurnKey } from "../server/core/sticker-proposal";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import eventsGet from "../server/routes/api/events.get";
import eventsPost from "../server/routes/api/events.post";
import eventsSubscribe from "../server/routes/api/events/subscribe.post";
import { browserFixtureResult } from "./browser-fixture-result";

// Real Vue App, actual authenticated HTTP + SSE and SQLite. The deterministic
// provider lets us stop a reply after emitting genuine tokens, before commit.
const fixture = `
import {createVaporApp,nextTick} from 'vue';
import App from '/web/src/App.vue';
import '/web/src/style.css';
const result=document.querySelector('#result'), bot=location.pathname.split('/')[2], base='/api/employees/'+bot,
 native=window.fetch.bind(window), sleep=ms=>new Promise(r=>setTimeout(r,ms)),
 check=(ok,msg)=>{if(!ok)throw Error(msg);}, wait=async(fn,label)=>{const end=Date.now()+18000;while(Date.now()<end){await nextTick();const v=await fn();if(v)return v;await sleep(20);}throw Error(label+' | '+document.body.innerText.slice(-1000));},
 state=async()=>await (await native('/__completion_fixture?bot='+bot)).json(), act=async(name)=>{const r=await native('/__completion_fixture?bot='+bot+'&action='+name,{method:'POST'});check(r.ok,name);},
 rows=()=>[...document.querySelectorAll('.chat-message.assistant[data-message-seq]')], row=text=>rows().find(e=>e.textContent.includes(text)),
 composer=()=>document.querySelector('textarea[aria-label="发给热心市民的消息"]'),
 trace=step=>native('/__completion_trace',{method:'POST',body:step}).catch(()=>{});
const prefix='分段一已生成',suffix='分段二已生成',casual=['辛苦啦呀','今晚终于能喘口气','记得早点休息'],ack='后台工作已接受，稍后交付',follow='队列未完成，仍可以聊天', resumed='原事项补充已接收';
let partialLeak=false, paced=false, permitComplete=false, stopLeak=false, errorLeak=false;
const observer=new MutationObserver(()=>{
 const typing=document.querySelector('.chat-typing');
 if(typing?.textContent.includes(prefix)||typing?.textContent.includes(suffix)||(!permitComplete&&row(prefix)))partialLeak=true;
 const multi=row(casual[0]);
 if(multi&&(!casual.every(x=>multi.textContent.includes(x))||multi.querySelector('.seg-typing')))paced=true;
 if(typing?.textContent.includes('未提交的取消片段')||row('未提交的取消片段'))stopLeak=true;
 if(typing?.textContent.includes('未提交的错误片段')||row('未提交的错误片段'))errorLeak=true;
});
observer.observe(document.querySelector('#app'),{subtree:true,childList:true,characterData:true});
async function send(text){
 const el=await wait(()=>composer(),'composer');el.value=text;el.dispatchEvent(new Event('input',{bubbles:true}));await nextTick();
 const button=await wait(()=>{const b=document.querySelector('.chat-composer button.send');return b&&!b.disabled&&b;},'send');button.click();
}
async function complete(text){return await wait(()=>row(text),'complete '+text);}
async function idle(){await wait(()=>!document.querySelector('.chat-typing')&&composer(),'typing cleared');}
async function main(){
 const resumedPage=sessionStorage.getItem('completion-reopened')==='1';
 permitComplete=resumedPage;
 if(!resumedPage){const login=await native('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'owner',password:'local-dm-complete-only'})});check(login.ok,'real auth');await login.json();}
 createVaporApp(App).mount('#app');
 if(resumedPage){await complete(prefix+suffix);await complete(casual[2]);await complete(ack);await complete(resumed);await complete('测试提供方失败');check(rows().filter(e=>e.textContent.includes(prefix+suffix)).length===1,'no duplicate after reload');check(!partialLeak&&!paced,'no playback during cache hydration');result.textContent='PASS';return;}
 await wait(async()=>{const guide=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='跳过教学');if(guide){guide.click();return false;}const s=await state();return composer()&&s.focused;},'real focused DM SSE');
 trace('focused '+innerWidth);
 await send('请解释这个术语');
 await wait(async()=>{const s=await state();return s.fragments>=2&&document.querySelector('.chat-typing');},'provider emitted tokens, still generating');
 await sleep(350);
 check((await state()).plainCommitted===0,'not yet persisted');check(!partialLeak&&!document.querySelector('.chat-typing')?.textContent.includes(prefix),'generated but uncommitted text was visible');
 permitComplete=true;await act('release');
 await complete(prefix+suffix);await idle();
 check(rows().filter(e=>e.textContent.includes(prefix+suffix)).length===1,'one complete reply, not streamed/duplicated');check(!partialLeak,'partial answer leaked');
 trace('plain OK');
 await send('今天好累，终于忙完了');
 const multi=await complete(casual[0]);
 check(casual.every(x=>multi.textContent.includes(x))&&multi.querySelectorAll('.chat-bubble-segment').length===3,'same persisted multi-bubble reply must be fully shown immediately');
 check(!paced,'part of a committed message was hidden until a timer');await idle();
 const social=await state();check(social.bubbleParts===3&&social.stickerStored,'actual stored multi-bubble and sticker representation');check(multi.querySelector('.chat-sticker'),'existing sticker displayed alongside all the segments');await wait(()=>{const img=multi.querySelector('.chat-sticker');return img?.complete&&img.naturalWidth>0;},'real sticker asset');
 trace('multi OK');
 await send('请测量手机和桌面回复耗时');
 const dispatch=await complete(ack),card=dispatch.querySelector('.chat-topic-header');check(card&&!card.disabled,'actual task association remains usable');await idle();
 let s=await state();check(s.dispatchRounds===1&&s.taskStatus==='queued'&&s.taskCount===1&&s.ackTopic===s.taskId,'durable single-round dispatch and queued background task');
 await send('刚才的后台工作完成了吗');await complete(follow);await idle();check((await state()).taskCount===1,'chat proceeds independently of pending work');
 await act('prepare-resume');dispatch.querySelector('.chat-topic-header').click();
 await wait(()=>location.pathname.includes('/intent/')&&document.querySelector('.matter-workspace .matter-detail')?.getClientRects().length,'actual original task opens its canonical matter');
 if(!composer()?.getClientRects().length){
  (await wait(()=>[...document.querySelectorAll('.employee-tabs button')].find(b=>b.querySelector('.tab-name')?.textContent.trim()==='对话'&&b.getClientRects().length),'return to original conversation')).click();
 }
 await wait(()=>document.querySelector('.topic-tab[aria-pressed="true"]')&&composer()?.getClientRects().length,'explicit current task topic retained through matter navigation');
 await send('继续原来的任务，补充要求：验收要包含复核耗时。');await complete(resumed);await idle();
 s=await state();check(s.resumeRounds===1&&s.taskCount===1&&s.resumeTopic===s.taskId&&s.ackTopic===s.taskId,'one-turn continuation keeps original task');
 document.querySelector('.topic-close').click();await wait(()=>!document.querySelector('.topic-tab[aria-pressed="true"]')&&composer(),'return to main chat');
 trace('dispatch/resume OK');
 await send('请做一次可以取消的答复');await wait(async()=>{const s=await state();return s.stopFragments>0&&document.querySelector('.chat-composer button.stop');},'cancellable generation');await sleep(150);check(!stopLeak,'stopped generation must not show a fragment');
 document.querySelector('.chat-composer button.stop').click();await idle();check(!stopLeak,'stopped preview was rendered');
 trace('stop OK');
 await send('请测试一次提供方异常');await complete('测试提供方失败');await idle();
 check((await state()).errorFragments>0&&!errorLeak,'error remains a complete failure message; no provisional text appears');
 trace('error OK');
 // A reload exercises the independently authorized replay/cache path; no
 // unfinished prefix may reappear, and committed multi-bubble/ACKs stay intact.
 sessionStorage.setItem('completion-reopened','1');location.reload();
}
main().catch(e=>{trace('FAIL '+e.message);result.textContent='FAIL '+e.message;});
`;

test("private DM displays complete persisted replies immediately on mobile and desktop without disabling dispatch/continuation",{skip:process.env.VEGA_TEST_CHROME!=="1",timeout:240000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-dm-complete-"));
 const listener=toNodeListener(createApp().use(authMiddleware).use("/api/events/subscribe",eventsSubscribe).use("/api/events",event=>event.method==="POST"?eventsPost(event):eventsGet(event)).use("/api",apiHandler));
 const focusedSessions=new Set<string>();
 const states=new Map<string,{session:string;employee:any;release?:()=>void;fragments:number;stopFragments:number;errorFragments:number;dispatchRounds:number;resumeRounds:number;taskId?:string}>();
 const entry="/completion-fixture.js";
 let instance:Awaited<ReturnType<typeof initialize>>;
 const server=await createServer({configFile:false,publicDir:join(process.cwd(),"web/public"),cacheDir:join(dir,"vite"),logLevel:"error",server:{host:"127.0.0.1",port:0,watch:null,fs:{allow:[process.cwd(),await realpath(join(process.cwd(),"node_modules")),dir]}},plugins:[vue(),{name:"completion-fixture",resolveId:id=>id===entry?id:undefined,load:id=>id===entry?fixture:undefined,configureServer(vite){
  vite.middlewares.use((req,res,next)=>{
   const url=new URL(req.url||"/","http://127.0.0.1");
   if(url.pathname==="/__completion_trace"){let msg="";req.on("data",c=>{if(msg.length<400)msg+=String(c);});req.on("end",()=>{if(process.env.VEGA_DM_COMPLETE_DEBUG)console.log("Fixture:",msg);res.writeHead(204);res.end();});return;}
   if(url.pathname==="/__completion_fixture"){
    const st=states.get(url.searchParams.get("bot")||"");if(!st){res.statusCode=404;res.end();return;}
    void (async()=>{const action=url.searchParams.get("action");
     if(req.method==="POST"&&action==="release"){st.release?.();res.statusCode=204;res.end();return;}
     const tasks=(await st.employee.state()).tasks;
     if(req.method==="POST"&&action==="prepare-resume"){await st.employee.updateTask(tasks[0].id,(task:any)=>{task.status="failed";task.finishedAt=Date.now();});res.statusCode=204;res.end();return;}
     const rr=await instance.store.messages(st.session);const reply=rr.find(m=>m.text==="后台工作已接受，稍后交付"),resume=rr.find(m=>m.text==="原事项补充已接收");
     // Check focus on the actual live SSE channel, not page text alone.
     const focused=focusedSessions.has(st.session);
     res.setHeader("content-type","application/json");res.end(JSON.stringify({focused,fragments:st.fragments,stopFragments:st.stopFragments,errorFragments:st.errorFragments,dispatchRounds:st.dispatchRounds,resumeRounds:st.resumeRounds,plainCommitted:rr.filter(m=>m.role==="assistant"&&m.text==="分段一已生成分段二已生成").length,bubbleParts:rr.find(m=>m.bubbleParts?.length===3)?.bubbleParts?.length,stickerStored:!!rr.find(m=>m.bubbleParts?.length===3)?.sticker,taskCount:tasks.length,taskStatus:tasks[0]?.status,taskId:tasks[0]?.id,ackTopic:reply?.topicTaskId,resumeTopic:resume?.topicTaskId}));
    })().catch(e=>{res.statusCode=500;res.end(String(e));});return;
   }
   if(url.pathname.startsWith("/api/"))return void listener(req,res);
   if(!url.pathname.startsWith("/employees/"))return next();
   res.setHeader("content-type","text/html;charset=utf-8");res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><output id="result" hidden>pending</output><script type="module" src="'+entry+'"></script>');
  });
 }}]});
 await server.listen();const addr=server.httpServer!.address();assert(addr&&typeof addr!=="string");const origin="http://127.0.0.1:"+addr.port;
 const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"test.db"),VEGA_WORKSPACE_ROOT:dir,VEGA_TOKEN:"local-completion-fixture",VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};const previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 let shutdown:(()=>Promise<void>)|undefined;let ownerId="";
 t.after(async()=>{for(const s of states.values())s.release?.();await shutdown?.();await server.close();for(const [k,v] of previous)if(v===undefined)delete process.env[k];else process.env[k]=v;await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 instance=await initialize("","");instance.engine.employee.closed=true;shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
 const hub=instance.eventsSocket,open=hub.open.bind(hub),subscribe=hub.subscribeByChannel.bind(hub);
 t.mock.method(hub,"open",async(...args:Parameters<typeof hub.open>)=>{const [socket,principal]=args;await open(socket,principal);const chat=new URL(socket.request.url).searchParams.get("chat");if(principal.user.id===ownerId&&chat?.startsWith("s:"))focusedSessions.add(chat.slice(2));});
 t.mock.method(hub,"subscribeByChannel",async(...args:Parameters<typeof hub.subscribeByChannel>)=>{const [channel,principal,ids,chat]=args;const result=await subscribe(channel,principal,ids,chat);if(principal.user.id===ownerId&&typeof chat==="string"&&chat.startsWith("s:"))focusedSessions.add(chat.slice(2));return result;});
 const password="local-dm-complete-only",owner=await instance.auth.add({username:"owner",password,role:"admin"}),reader=await instance.auth.add({username:"reader",password,role:"operator"});ownerId=owner.id;
 await instance.store.put("config",{model:"p/m",scenes:{lightweight:["p/m"]},provider:{p:{api:"openai-completions",baseURL:"http://127.0.0.1:1",models:{m:{limit:{context:128000,output:8192}}}}}});
 // Count actual Engine event emission; the UI cannot pass simply because the
 // provider's mock stream was suppressed upstream.
 instance.engine.events.on("event",ev=>{const st=[...states.values()].find(s=>s.session===ev.session);if(st&&ev.type==="text_delta"&&String(ev.data).includes("分段"))st.fragments++;if(st&&ev.type==="text_delta"&&String(ev.data).includes("取消片段"))st.stopFragments++;if(st&&ev.type==="text_delta"&&String(ev.data).includes("错误片段"))st.errorFragments++;});
 instance.engine.providers.chat=async(_model,_system,history,_tools,signal,stream,key)=>{
  const st=[...states.values()].find(s=>s.session===key);assert(st,"DM scope");const input=history.findLast(m=>m.role==="user"&&m.runtime!=="dynamic")!;const text=String(input.text||"").replace(/^\[m\d+\]\s*/,"");
  if(text==="请解释这个术语"){
   stream?.("text_delta","分段一已生成");await new Promise(r=>setTimeout(r,75));stream?.("text_delta","分段二已生成");
   await new Promise<void>(r=>st.release=r);return {role:"assistant",text:"分段一已生成分段二已生成"};
  }
  if(text==="今天好累，终于忙完了"){
   const userSeq=(await instance.store.messages(st.session)).findLast(m=>m.role==="user")!.seq;const turn=stickerTurnKey(st.session,owner.id,userSeq!);return {role:"assistant",text:`辛苦啦呀\n[[bubble:${turn}]]\n今晚终于能喘口气\n[[bubble:${turn}]]\n记得早点休息\n[[rx:${turn}:comfort]]`};
  }
  if(text==="请测量手机和桌面回复耗时"){
   st.dispatchRounds++;if(st.dispatchRounds>1)return{role:"assistant",text:"意外额外模型轮次"};return {role:"assistant",calls:[{id:"dispatch",name:"employee_task_create",arguments:{instructions:"测量手机和桌面回复耗时",replyOnSuccess:"后台工作已接受，稍后交付"}}]};
  }
  if(text==="刚才的后台工作完成了吗")return {role:"assistant",text:"队列未完成，仍可以聊天"};
  if(text==="继续原来的任务，补充要求：验收要包含复核耗时。"){
   st.resumeRounds++;if(st.resumeRounds>1){if(process.env.VEGA_DM_COMPLETE_DEBUG)console.log("Resume receipts:",JSON.stringify((await instance.store.messages(st.session)).filter(m=>m.role==="tool").slice(-2)));return {role:"assistant",text:"续做的工具未成功"};}const id=(await st.employee.state()).tasks[0].id;return {role:"assistant",calls:[{id:"resume",name:"employee_task_manage",arguments:{taskId:id,request:{command:"resume",supplement:"补充复核耗时"},replyOnSuccess:"原事项补充已接收"}}]};
  }
  if(text==="请做一次可以取消的答复"){
   stream?.("text_delta","未提交的取消片段");await new Promise<void>((_r,j)=>{if(signal?.aborted)j(signal.reason);else signal?.addEventListener("abort",()=>j(signal.reason),{once:true});});throw Error("unexpected cancellation recovery");
  }
  if(text==="请测试一次提供方异常"){stream?.("text_delta","未提交的错误片段");await new Promise(r=>setTimeout(r,80));throw Error("测试提供方失败");}
  throw Error("unexpected fixture input: "+input.text);
 };
 for(const width of [390,1280]){
  const bot=await instance.engine.employee.create({name:"完整答复测试 "+width,avatar:"pixel:coder:orange",cwd:dir},owner.id),employee=await instance.engine.employee.for(bot.id);await changeShare(employee,owner,{userId:reader.id,access:"read"});const dm=await employee.chat(owner.id);states.set(bot.id,{session:dm.id,employee,fragments:0,stopFragments:0,errorFragments:0,dispatchRounds:0,resumeRounds:0});
  const login=await fetch(origin+"/api/auth/login",{method:"POST",headers:{Origin:origin,"content-type":"application/json"},body:JSON.stringify({username:"reader",password})});assert.equal(login.status,200);const cookie=login.headers.get("set-cookie")!.split(";")[0];assert.equal((await fetch(origin+"/api/employees/"+bot.id+"/chat?limit=60",{headers:{cookie}})).status,403);
  const out=await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium",origin+"/employees/"+bot.id,join(dir,"chrome-"+width),{width,height:844,touch:width===390,matterDiagnostics:true,timeoutMs:100000});assert.equal(out,"PASS",`${width}px: ${out}`);
 }
});
