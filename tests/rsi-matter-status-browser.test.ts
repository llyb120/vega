import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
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
import { createVaporApp, nextTick } from 'vue';
import App from '/web/src/App.vue';
import '/web/src/style.css';
const result=document.querySelector('#result');
const check=(ok,label)=>{if(!ok)throw Error(label+' | '+document.body.innerText.slice(0,800))};
async function wait(fn,label){const end=Date.now()+15000;while(Date.now()<end){await nextTick();const val=fn();if(val)return val;await new Promise(r=>setTimeout(r,25));}throw Error(label+' | '+document.body.innerText.slice(0,1000));}
const tab=text=>[...document.querySelectorAll('.employee-tabs button')].find(x=>x.querySelector('.tab-name')?.textContent.trim()===text&&x.getClientRects().length);
const state=()=>[...document.querySelectorAll('.rsi-state')].find(x=>x.getClientRects().length);
const button=(where,text)=>[...where.querySelectorAll('button')].find(x=>x.textContent.trim()===text&&x.getClientRects().length);
async function run(){
 window.__matterFixtureStage='login';
 const login=await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'owner',password:'rsi-settings-password'})});
 check(login.ok,'login');const {csrfToken}=await login.json();
 const base='/api/employees/'+location.pathname.split('/')[2];
 await fetch(base+'/messages',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrfToken},body:JSON.stringify({text:'持续检查测试日志',clientMessageId:'browser-rsi-status-'+Date.now()})});

 window.__matterFixtureStage='mount';
 createVaporApp(App).mount('#app');
 await wait(()=>tab('意图'),'intent tab');
 const dismiss=document.querySelector('.onboarding-guide .guide-dismiss button');if(dismiss){dismiss.click();await wait(()=>!document.querySelector('.onboarding-guide'),'dismiss teaching');}
 window.__matterFixtureStage='intent';
 tab('意图').click();await wait(state,'actual RSI intent');
 check(!tab('日程表').querySelector('.count'),'RSI is not an ordinary scheduled task');
 const once=await fetch(base+'/schedules',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrfToken},body:JSON.stringify({title:'本地普通一次日程',text:'核对合成数据',dueAt:Date.now()+3600000})});
 check(once.ok,'real ordinary schedule created');
 await wait(()=>tab('日程表').querySelector('.count')?.textContent.trim()==='1','ordinary schedule alone counts');
 const intent=await wait(state,'RSI intent remains after ordinary schedule');
 const actual=await (await fetch(base+'/active-intents')).json(),grant=actual.cards.find(c=>c.rsiStatus)?.rsiStatus;
 check(grant?.cadence?.kind==='adaptive'&&grant.controls.pause&&grant.controls.stop,'actual adaptive plan and real controls');
 const noInternals=el=>check(!el.querySelector('.rsi-direction,.rsi-focus,.rsi-checks,.rsi-cadence')&&!/自动调整复扫周期|目标与验收进展|上次查到什么|上次检查/.test(el.innerText),'no duplicate internal RSI presentation');
 check(intent.innerText.includes('自动调整复扫周期')&&!intent.innerText.includes('15 分钟'),'standalone intent retains its adaptive cadence');
 check(!document.querySelector('.bot-intentions .artifact-meta')?.innerText.includes('等待外部结果'),'no generic task state');
 const geometry=el=>{const r=el.getBoundingClientRect();check(r.left>=-1&&r.right<=innerWidth+1&&el.scrollWidth<=el.clientWidth+1,'status overflow');};
 window.__matterFixtureStage='pause from intent';
 geometry(intent);intent.querySelector('[aria-label="持续委托操作"]').click();(await wait(()=>button(intent,'暂停'),'pause menu')).click();
 await wait(()=>state()?.dataset.rsiState==='paused','owner pause');
 window.__matterFixtureStage='open original matter';
 tab('事项').click();await wait(()=>document.querySelector('.matter-directory-item'),'matter directory');
 const directory=[...document.querySelectorAll('.matter-directory-item')].find(x=>x.innerText.includes('持续检查测试日志'));
 check(directory,'same matter');directory.click();
 const matter=await wait(()=>state()?.dataset.rsiState==='paused'&&state(),'same paused matter');geometry(matter);
 const heading=document.querySelector('.matter-workspace .matter-heading'),nav=heading.closest('.detail-nav');
 check(heading.contains(matter)&&!matter.querySelector('button')&&nav.querySelectorAll('[aria-label="事项菜单"]').length===1,'only compact title status and the real matter menu');
 noInternals(nav.closest('.detail-header'));
 check(!document.querySelector('.matter-workspace').innerText.includes('当前没有已记录的进行中意图'),'do not contradict a genuine paused intent');
 const readStatus=async()=>{const page=await (await fetch(base+'/tasks/'+grant.plan+'/matter-feed?lane=timeline')).json();return page.rsiStatuses.find(s=>s.plan===grant.plan)};
 const openMenu=async text=>{const trigger=nav.querySelector('[aria-label="事项菜单"]');if(trigger.getAttribute('aria-expanded')!=='true')trigger.click();return await wait(()=>button(nav,text),text+' in real matter menu');};
 window.__matterFixtureStage='resume from matter menu';
 (await openMenu('继续')).click();
 await wait(()=>state()?.dataset.rsiState==='waiting_scan','resumed original');
 check((await readStatus()).state==='waiting_scan','same actual grant resumed');
 window.__matterFixtureStage='prioritize in same matter';
 const prior=(await readStatus()).controls.token;
 (await openMenu('补充要求')).click();
 const text=await wait(()=>nav.querySelector('textarea[aria-label="补充要求"]'),'owner supplement');
 geometry(text);text.value='优先核对索引中的失败记录';text.dispatchEvent(new Event('input',{bubbles:true}));
 (await wait(()=>button(nav,'保存补充')&&!button(nav,'保存补充').disabled&&button(nav,'保存补充'),'submit supplement')).click();
 await wait(()=>!nav.querySelector('textarea[aria-label="补充要求"]'),'owner saved priority');
 check((await readStatus()).controls.token!==prior,'same grant, priority recorded');
 window.__matterFixtureStage='pause and resume from matter menu';
 (await openMenu('暂停')).click();await wait(()=>state()?.dataset.rsiState==='paused','same original paused from title menu');
 check((await readStatus()).state==='paused','actual original paused from matter');
 (await openMenu('继续')).click();await wait(()=>state()?.dataset.rsiState==='waiting_scan','same actual grant resumed again');
 window.__matterFixtureStage='stop confirmation';
 (await openMenu('停止…')).click();
 check(state().dataset.rsiState==='waiting_scan'&&(await readStatus()).state==='waiting_scan','first stop click must not stop');
 (await wait(()=>button(nav,'取消'),'cancel confirmation')).click();
 check(state().dataset.rsiState==='waiting_scan'&&(await readStatus()).state==='waiting_scan','cancel preserves grant');
 (await wait(()=>button(nav,'停止…'),'reopen stop')).click();
 (await wait(()=>button(nav,'确认停止'),'explicit confirmation')).click();await wait(()=>state()?.dataset.rsiState==='stopped','explicit stop');
 check((await readStatus()).state==='stopped','original actual grant was stopped');
 check(tab('日程表').querySelector('.count')?.textContent.trim()==='1','normal scheduled task unchanged by RSI stop');
 tab('意图').click();await wait(()=>document.querySelector('.bot-intentions')?.innerText.includes('暂无正在进行的有效意图'),'stopped hidden');
 result.textContent='ok';
}
run().catch(e=>{result.textContent=e.stack||String(e)});
`;
test("RSI owner controls compact status across real App on 390 and 1280", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 120000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "vega-rsi-browser-"));
  const listener = toNodeListener(createApp().use(authMiddleware)
    .use("/api/events/subscribe", eventsSubscribe)
    .use("/api/events", event => event.method === "POST" ? eventsPost(event) : eventsGet(event))
    .use("/api", apiHandler));
  const entry = "/rsi-settings-fixture.js";
  const server = await createServer({
    configFile: false, cacheDir: join(dir,"vite-cache"), logLevel: "error", server: { host: "127.0.0.1", port: 0, watch: null },
    plugins: [vue(), {
      name: "rsi-settings-fixture",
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
    VEGA_TOKEN:"rsi-settings-token-for-local-test", VEGA_PUBLIC_URL:origin, VEGA_CLOUD_ISOLATION:"0" };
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
  const password = "rsi-settings-password";
  const owner = await instance.auth.add({ username:"owner", password, role:"admin" });
  const member = await instance.auth.add({ username:"member", password, role:"operator" });
  const bot = await instance.engine.employee.create({ name:"持续工作", cwd:dir }, owner.id);
  const employee = await instance.engine.employee.for(bot.id);
  await changeShare(employee, owner, { userId:member.id, access:"use", settings:true });
  await instance.store.put("config",{model:"p/m",scenes:{lightweight:["p/m"]},provider:{p:{api:"openai-completions",baseURL:"http://127.0.0.1:1",models:{m:{limit:{context:128000,output:8192}}}}}});
  for (const [mode, width] of [["owner", 390], ["owner", 1280]] as const) {
    const fresh=await instance.engine.employee.create({ name:"持续工作"+width, cwd:dir }, owner.id);
    const employee=await instance.engine.employee.for(fresh.id);
    await employee.control({ action:"settings", rsiEnabled:true },
      undefined, true, undefined, { source:"ui_control", actorId:owner.id });
    const url = origin + "/employees/" + fresh.id + "?" + mode;
    const report = await browserFixtureResult(process.env.VEGA_CHROME_PATH || "chromium", url,
      join(dir, mode + width), { width, height:844, timeoutMs:50000, matterDiagnostics:true });
    assert.equal(report, "ok", mode + " " + width + "px: " + report);
    assert.equal((await employee.profile()).rsiEnabled, true);
  }
});
