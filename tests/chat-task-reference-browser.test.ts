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
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import eventsGet from "../server/routes/api/events.get";
import eventsPost from "../server/routes/api/events.post";
import eventsSubscribe from "../server/routes/api/events/subscribe.post";
import { browserFixtureResult } from "./browser-fixture-result";

const fixture = `
import {createVaporApp,nextTick} from 'vue';
import App from '/web/src/App.vue';
import {createChatCache} from '/web/src/chat-cache.js';
import '/web/src/style.css';
const result=document.querySelector('#result'), url=new URL(location.href), bot=url.pathname.split('/')[2],
  id=result.dataset.run, user=result.dataset.owner, base='/api/employees/'+bot,
  native=window.fetch.bind(window), wait=async(fn,label)=>{const end=Date.now()+14000;while(Date.now()<end){await nextTick();const v=await fn();if(v)return v;await new Promise(r=>setTimeout(r,20));}throw Error(label+' | '+document.body.innerText.slice(-900));},
  check=(ok,label)=>{if(!ok)throw Error(label);}, badge=text=>[...document.querySelectorAll('.chat-message')].find(m=>m.textContent.includes(text))?.querySelector('.chat-topic-header');
const gets=[];
const trace=step=>native('/__fixture_trace',{method:'POST',body:step}).catch(()=>{});
let mountSync=false;
window.fetch=async(u,init={})=>{
 const p=new URL(u,location.href), r=await native(u,init);
 if(mountSync&&p.pathname===base+'/chat'&&!p.searchParams.has('tail')){
  const data=await r.clone().json();gets.push({query:p.search,data,ok:r.ok});
 }
 return r;
};
async function run(){
 const stage=sessionStorage.getItem('dm-task-stage')||'initial';
 let everFalselyDeleted=false;
 const guard=new MutationObserver(()=>{ if(badge('用户问状态的原回复')?.textContent.includes('已删除')) everFalselyDeleted=true; });
 guard.observe(document.querySelector('#app'),{childList:true,characterData:true,subtree:true});
 if(stage==='initial'){
   const login=await native('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'owner',password:'local-chat-reference-only'})});
   check(login.ok,'real login');
   await login.json();
 }
 await createChatCache(user,bot).read();
 trace('mount '+stage);mountSync=true;createVaporApp(App).mount('#app');
 const runCard=await wait(()=>badge('用户问状态的原回复'),'real DM task reply did not mount');
 trace('run row '+stage+' '+runCard.textContent);
 if(stage==='initial'){
   const guide=await wait(()=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='跳过教学'),'fixture onboarding');guide.click();
   await wait(()=>!runCard.disabled&&runCard.textContent.includes('执行中'),'active RSI scan is not openable');
   const unresolved=(await wait(()=>badge('未能确认所指的原记录'),'unresolved row')).textContent;sessionStorage.setItem('initial-unresolved',unresolved);
   const deleted=await wait(()=>badge('已真正软删除的原记录'),'removed row');
   check(deleted.disabled&&deleted.textContent.includes('已删除'),'genuine tombstone has not been preserved');
   const queued=await wait(()=>badge('队列里的独立执行'),'queued row');
   check(!queued.disabled&&queued.textContent.includes('排队中'),'queued task false state');
   const raw=await (await native(base+'/chat?limit=60')).json();check(raw.taskStatus[id]==='running','actual server scan status');
   const disk=createChatCache(user,bot);
   await wait(async()=>!!(await disk.read())?.messages.some(m=>m.topicTaskId===id),'actual IndexedDB must contain the RSI reply');
   check((await native('/__fixture_finish_scan',{method:'POST'})).ok,'scan finish');
   // Wait on the live app, not just the DB: finishing a periodic child removes it
   // from the ordinary work list even though the exact task still exists.
   const after=await wait(()=>{const b=badge('用户问状态的原回复');return b&&/已完成|已删除/.test(b.textContent)&&b.textContent;},'live status after the scan left the ordinary work list');
   sessionStorage.setItem('live-finish',after);
   sessionStorage.setItem('first-false-deletion',String(everFalselyDeleted));
   sessionStorage.setItem('dm-task-stage','reopened');location.reload();return;
 }
 await wait(()=>gets.some(p=>p.ok),'no authoritative DM recheck');
 await wait(()=>!runCard.disabled&&runCard.textContent.includes('已完成'),'cached filtered scan did not regain correct status');
 check(gets.some(g=>new URLSearchParams(g.query).get('limit')==='60'&&g.data.taskStatus?.[id]==='done'),'missing exact server evidence on re-entry');
 check(sessionStorage.getItem('live-finish').includes('已完成'),'excluded live scan did not keep its true state');
 check(!everFalselyDeleted&&sessionStorage.getItem('first-false-deletion')==='false','an unresolved or pending lookup briefly displayed deleted');
 check(!sessionStorage.getItem('initial-unresolved').includes('已删除'),'unresolved reference was falsely deleted');
 const list=await (await native(base+'?finishedLimit=50&chatSummaries=1&stepSummaries=1')).json();
 check(!list.tasks.some(t=>t.id===id),'ended recurring child really is absent from ordinary work list');
 runCard.click();await wait(()=>gets.some(g=>g.ok&&new URLSearchParams(g.query).get('topicTaskId')===id),'topic click did not read this exact scan');
 result.textContent='PASS';
}
run().catch(e=>{trace('FAIL '+e.message.slice(0,180));result.textContent='FAIL '+e.message;});
`;

test("private chat reopens a real RSI scan after it leaves the task list without falsely deleting it", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 200000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "vega-dm-task-ref-"));
  let finishRun: (()=>Promise<void>)|undefined, releaseFixture = ()=>{}, scanId="", ownerId="";
  const listener = toNodeListener(createApp().use(authMiddleware)
    .use("/api/events/subscribe", eventsSubscribe)
    .use("/api/events", event => event.method === "POST" ? eventsPost(event) : eventsGet(event))
    .use("/api", apiHandler));
  const entry = "/dm-ref-fixture.js";
  const server = await createServer({
    configFile: false, cacheDir: join(dir,"vite-cache"), logLevel: "error", server: { host: "127.0.0.1", port: 0, watch: null, fs:{allow:[process.cwd(),await realpath(join(process.cwd(),"node_modules")),dir]} },
    plugins: [vue(), {
      name: "dm-ref-fixture",
      resolveId: id => id === entry ? id : undefined,
      load: id => id === entry ? fixture : undefined,
      configureServer(vite) {
        vite.middlewares.use((req, res, next) => {
          if(req.url === "/__fixture_trace" && req.method === "POST"){let msg="";req.on("data",c=>{if(msg.length<300)msg+=String(c);});req.on("end",()=>{if(process.env.VEGA_CHAT_REF_DEBUG)console.log("Fixture:",msg);res.writeHead(204);res.end();});return;}
          if (req.url === "/__fixture_finish_scan" && req.method==="POST") {
            void finishRun!().then(()=>{res.statusCode=204;res.end();},err=>{res.statusCode=500;res.end(String(err));}); return;
          }
          if (req.url?.startsWith("/api/")) return void listener(req, res);
          if (!req.url?.startsWith("/employees/")) return next();
          res.setHeader("Content-Type", "text/html;charset=utf-8");
          res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><output id="result" data-run="'+scanId+'" data-owner="'+ownerId+'" hidden>pending</output><script type="module" src="' + entry + '"></script>');
        });
      },
    }],
  });
  await server.listen();
  const addr = server.httpServer!.address();
  assert(addr && typeof addr !== "string");
  const origin = "http://127.0.0.1:" + addr.port;
  const env = { DB_TYPE:"sqlite", VEGA_DB:join(dir, "test.db"), VEGA_WORKSPACE_ROOT:dir,
    VEGA_TOKEN:"dm-ref-token-for-local-test", VEGA_PUBLIC_URL:origin, VEGA_CLOUD_ISOLATION:"0" };
  const previous = new Map(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  let shutdown: (() => Promise<void>) | undefined;
  t.after(async () => {
    releaseFixture();
    await shutdown?.();
    await server.close();
    for (const [k,v] of previous) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await rm(dir, { recursive:true, force:true, maxRetries:5, retryDelay:100 });
  });
  t.mock.method(Catalog.prototype, "modelMetadata", async () => ({data:{}, at:Date.now()}));
  t.mock.method(ChromeBridge.prototype, "start", async () => {});
  t.mock.method(HeadlessBrowser.prototype, "start", async () => {});
  const instance = await initialize("", "");
  instance.engine.employee.closed = true;
  shutdown = createShutdownLifecycle(instance, { disabled:true }).closeAll;
  const password = "local-chat-reference-only";
  const owner = await instance.auth.add({username:"owner",password,role:"admin"});
  const reader = await instance.auth.add({username:"viewer",password,role:"operator"});
  const bot=await instance.engine.employee.create({name:"测试中的 RSI",cwd:dir},owner.id);
  const employee=await instance.engine.employee.for(bot.id);
  await changeShare(employee,owner,{userId:reader.id,access:"read"});
  await instance.store.put("config",{model:"p/m",scenes:{lightweight:["p/m"]},provider:{p:{api:"openai-completions",baseURL:"http://127.0.0.1:1",models:{m:{limit:{context:128000,output:8192}}}}}});
  await employee.control({action:"settings",rsiEnabled:true},undefined,true,undefined,{source:"ui_control",actorId:owner.id});
  const dm=await employee.chat(owner.id);
  let resume!:()=>void, entered!:()=>void;const holding=new Promise<void>(r=>resume=r),started=new Promise<void>(r=>entered=r);
  ownerId=owner.id;let inspect=false;
  instance.engine.providers.chat=async(_model,_system,_history,_tools,_signal,_emit,thread)=>{
    const session=thread?await instance.store.session(thread):undefined;
    if(session?.taskId){entered();await holding;return {role:"assistant",calls:[{id:"scan-checkpoint",name:"rsi_checkpoint",arguments:{state:"idle",focus:"查可见记录",observation:"没有新事项",next:"等下一轮"}}]};}
    if(scanId&&!inspect){inspect=true;return {role:"assistant",calls:[{id:"inspect-current-run",name:"employee_task_inspect",arguments:{taskId:scanId,section:"overview"}}]};}
    return {role:"assistant",text:"用户问状态的原回复"};
  };
  await instance.engine.run(dm.id,{role:"user",text:"持续检查测试日志",actorId:owner.id});
  const plan=(await employee.state()).tasks.find(t=>t.rsi?.kind==="plan");assert(plan?.schedule?.dueAt);
  t.mock.timers.enable({apis:["Date"],now:Math.max(Date.now(),plan.schedule.dueAt)});
  await employee.tick(Date.now(),{maxClaim:1});
  await Promise.race([started,new Promise<void>((_,no)=>{const timer=setTimeout(()=>no(Error("real RSI scan did not start")),12000);timer.unref();})]);
  const scan=(await employee.state()).tasks.find(t=>t.rsi?.kind==="scan");assert(scan?.id&&scan.scheduleTemplateId===plan.id);
  scanId=scan.id;
  releaseFixture=resume;
  t.mock.timers.reset();
  await instance.engine.run(dm.id,{role:"user",text:"告诉我你正在做什么",actorId:owner.id});
  const exact=(await instance.store.messages(dm.id)).findLast(m=>m.text==="用户问状态的原回复");
  assert.equal(exact?.topicTaskId,scanId,"actual tool-linked reply stores the run task ID, not its plan or work session");
  const add=async (text:string)=>String((await employee.execute("",{action:"add",kind:"todo",text})).value.id);
  const queued=await add("待调度"), removed=await add("删除前的任务");
  await employee.updateTask(removed,t=>{t.status="done";t.finishedAt=Date.now();});
  await employee.control({action:"remove",id:removed});
  for (const [id,body] of [[queued,"队列里的独立执行"],[removed,"已真正软删除的原记录"],["unknown-opaque-id","未能确认所指的原记录"]]) {
    await instance.store.append(dm.id,{role:"user",text:"查看另一条"});
    await instance.store.append(dm.id,{role:"assistant",text:body,topicTaskId:id});
  }
  finishRun=async()=>{resume();assert(await employee.waitIdle(12000));assert.equal((await employee.findTask(scanId))?.status,"done");};
  const login=await fetch(origin+"/api/auth/login",{method:"POST",headers:{Origin:origin,"content-type":"application/json"},body:JSON.stringify({username:"viewer",password})});
  assert.equal(login.status,200);const cookie=login.headers.get("set-cookie")!.split(";")[0];
  const privatePage=await fetch(origin+"/api/employees/"+bot.id+"/chat?limit=60",{headers:{cookie}});
  assert.equal(privatePage.status,403,"a read-only member cannot inspect the owner's private chat or tombstones");
  const url=origin+"/employees/"+bot.id;
  const out=await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium",url,join(dir,"chrome"),{
    width:390,height:844,touch:true,matterDiagnostics:true,timeoutMs:110000,screenshotPath:process.env.VEGA_CHAT_REF_SHOT});
  assert.equal(out,"PASS");
});
