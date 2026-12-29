import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import vue from "@vitejs/plugin-vue";
import { createServer } from "vite";
import { createApp, toNodeListener } from "h3";
import { initialize, createShutdownLifecycle } from "../server/core/application";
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
import {createVaporApp} from 'vue';
import App from '/web/src/App.vue';
import '/web/src/style.css';
const result=document.querySelector('#result'), endpoint='/api/employees/'+location.pathname.split('/')[2];
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const wait=async(fn,why)=>{const end=Date.now()+18000;while(Date.now()<end){const x=await fn();if(x)return x;await sleep(45);}throw Error(why+' / '+document.body.innerText.slice(-450));};
const get=async(path)=>(await fetch(endpoint+path)).json();
const send=async(text)=>{
 const ta=await wait(()=>document.querySelector('textarea[aria-label="发给热心市民的消息"],textarea.composer-input,.composer-input textarea'),'DM composer missing');
 ta.value=text;ta.dispatchEvent(new Event('input',{bubbles:true}));
 const button=await wait(()=>[...document.querySelectorAll('button.primary.send')].find(b=>!b.disabled),'send disabled');button.click();
};
async function run(){
 if(!sessionStorage.getItem('authed')){
  const login=await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'owner',password:'rsi-scope-password'})});
  if(!login.ok)throw Error('synthetic login failed');sessionStorage.setItem('authed','yes');
 }
 createVaporApp(App).mount('#app');
 if(!sessionStorage.getItem('confirmed')){
  await wait(()=>document.querySelector('textarea[aria-label="发给热心市民的消息"],textarea.composer-input,.composer-input textarea'),'DM did not render');
  const close=document.querySelector('.onboarding-guide .guide-dismiss button');if(close){close.click();await wait(()=>!document.querySelector('.onboarding-guide'),'close onboarding');}
  await send('检查 synthetic-test 日志');await wait(async()=> (await get('/chat?limit=25')).messages.some(m=>m.role==='assistant'&&m.text==='已登记合成事项。'),'ordinary owner scope not recorded');
  await send('开启自动循环');const choice=await wait(()=>[...document.querySelectorAll('button.chat-decision')].find(b=>b.textContent.includes('按这个范围开启自动循环')),'native scope choice did not render');
  const body=document.body.innerText;if(!body.includes('检查 synthetic-test 日志')||!body.includes('不继承一次性'))throw Error('exact owner scope or external restriction absent');
  choice.click();await wait(async()=>(await get('/chat?limit=30')).messages.some(m=>m.role==='assistant'&&m.text?.includes('已在原事项开启自动循环')),'click did not reach host');
  sessionStorage.setItem('confirmed','yes');location.reload();return;
 }
 await wait(async()=>{const m=(await get('/chat?limit=30')).messages.find(x=>x.rsiNaturalChoice);return m?.rsiNaturalChoice?.resolved},'confirmed choice not persisted');
 const status=await wait(async()=>(await get('/active-intents')).cards.find(c=>c.rsiStatus)?.rsiStatus,'durable original matter status missing');
 if(status.direction!=='检查 synthetic-test 日志')throw Error('wrong grant '+status.direction);
 await wait(()=>{const el=document.querySelector('[aria-label="选择要调整的持续委托"]');return el?.textContent?.includes('已处理')&&!el.querySelector('button')},'confirmed grant still actionable after refresh');
 result.textContent='ok';
}
run().catch(e=>{result.textContent='error: '+e.message});
`;
test("native owner DM input, exact scope confirmation, same-matter persistence after reload on desktop and mobile-width Chromium", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 170000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "vega-rsi-browser-"));
  const listener = toNodeListener(createApp().use(authMiddleware)
    .use("/api/events/subscribe", eventsSubscribe)
    .use("/api/events", event => event.method === "POST" ? eventsPost(event) : eventsGet(event))
    .use("/api", apiHandler));
  const entry = "/rsi-scope-fixture.js";
  const server = await createServer({
    configFile: false, logLevel: "error", server: { host: "127.0.0.1", port: 0, watch: null },
    plugins: [vue(), {
      name: "rsi-scope-fixture",
      resolveId: id => id === entry ? id : undefined,
      load: id => id === entry ? fixture : undefined,
      configureServer(vite) {
        vite.middlewares.use((req, res, next) => {
          if (req.url?.startsWith("/api/")) return void listener(req, res);
          if (!req.url?.startsWith("/employees/")) return next();
          res.setHeader("Content-Type", "text/html;charset=utf-8");
          res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><output id="result" hidden>pending</output><script type="module" src="' + entry + '"></script>');
        });
      },
    }],
  });
  await server.listen();
  const addr = server.httpServer!.address();
  assert(addr && typeof addr !== "string");
  const origin = "http://127.0.0.1:" + addr.port;
  const env = { DB_TYPE:"sqlite", VEGA_DB:join(dir, "test.db"), VEGA_WORKSPACE_ROOT:dir,
    VEGA_TOKEN:"rsi-scope-token-for-local-test", VEGA_PUBLIC_URL:origin, VEGA_CLOUD_ISOLATION:"0" };
  const previous = new Map(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  let shutdown: (() => Promise<void>) | undefined;
  t.after(async () => {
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
  const password = "rsi-scope-password";
  const owner = await instance.auth.add({ username:"owner", password, role:"admin" });
  await instance.store.put("config",{model:"p/m",scenes:{lightweight:["p/m"],coding:["p/m"]},scheduler:{globalSlots:6,perEmployeeSlots:6},provider:{p:{api:"openai-completions",baseURL:"http://127.0.0.1:1",models:{m:{limit:{context:128000,output:8192}}}}}});
  let n=0;instance.engine.providers.chat=async()=> (++n%2) ? {role:"assistant",calls:[{id:"synthetic-once-"+n,name:"employee_task_create",arguments:{instructions:"检查 synthetic-test 日志"}}]} : {role:"assistant",text:"已登记合成事项。"};
  for(const width of [390,1280]){
    const bot=await instance.engine.employee.create({name:"RSI 现场 "+width,cwd:dir},owner.id);
    const employee=await instance.engine.employee.for(bot.id);await employee.control({action:"settings",rsiEnabled:true},undefined,true,undefined,{source:"ui_control",actorId:owner.id});
    const url=origin+"/employees/"+bot.id;
    const report=await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium",url,join(dir,String(width)),{width,height:850,timeoutMs:65000});
    assert.equal(report,"ok",width+"px owner-DM native choice: "+report);
    t.diagnostic(width+"px: real composer, native owner choice, reload and persisted scope verified");
    assert.equal((await employee.state({runs:false})).tasks.filter(t=>t.rsi?.kind==="plan").length,1);
  }
});
