import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { createApp, toNodeListener } from "h3";
import { createServer } from "vite";
import vue from "@vitejs/plugin-vue";
import { initialize, createShutdownLifecycle } from "../server/core/application";
import { Catalog } from "../server/core/catalog";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { HeadlessBrowser } from "../server/core/headless";
import gate from "../server/middleware/auth";
import router from "../server/routes/api/[...path]";
import eventsGet from "../server/routes/api/events.get";
import eventsPost from "../server/routes/api/events.post";
import eventsSubscribe from "../server/routes/api/events/subscribe.post";
import { browserFixtureResult } from "./browser-fixture-result";

test("pre-upgrade authenticated viewers: normal skip and lost acknowledgement survive real browser reload; explicit replay stays available",{
  skip:process.env.VEGA_TEST_CHROME!=="1",timeout:120000,
},async t=>{
  const tmp=await mkdtemp(join(tmpdir(),"vega-tutorial-restored-session-"));
  const integrated=toNodeListener(createApp().use(gate).use("/api/events/subscribe",eventsSubscribe).use("/api/events",e=>e.method==="POST"?eventsPost(e):eventsGet(e)).use("/api",router));
  const entry="/tutorial-session-fixture.js",writes:string[]=[];
  let oldCookie="";
  const script=`
    import {createVaporApp,nextTick} from 'vue';import App from '/web/src/App.vue';import '/web/src/style.css';
    const out=document.querySelector('#result'),guide=()=>document.querySelector('.onboarding-guide[open]');
    const wait=async(f,why)=>{const end=Date.now()+8000;while(Date.now()<end){await nextTick();const v=f();if(v)return v;await new Promise(r=>setTimeout(r,25));}throw Error(why+': '+document.body.innerText.slice(-800));};
    const click=async(text,root=document)=>{const b=await wait(()=>[...root.querySelectorAll('button')].find(b=>b.textContent.trim()===text&&!b.disabled&&b.getClientRects().length),text);b.click();await nextTick();};
    const native=HTMLDialogElement.prototype.showModal;
    HTMLDialogElement.prototype.showModal=function(){const r=native.call(this);if(this.classList.contains('onboarding-guide'))sessionStorage.setItem('fixture-opens',String(Number(sessionStorage.getItem('fixture-opens')||0)+1));return r;};
    const phase=sessionStorage.getItem('fixture-phase'),weak=new URL(location.href).searchParams.has('weak');
    const fixture='/fixture-tutorial-session'+(weak?'?weak=1':'');
    const rawFetch=window.fetch.bind(window);let lost=0;
    if(weak && !phase)window.fetch=async(url,init)=>{
      if(new URL(url,location.href).pathname==='/api/auth/onboarding'&&init?.body&&JSON.parse(init.body).action==='present'){
        lost++;throw new TypeError('fixture acknowledgement not sent');
      }
      return rawFetch(url,init);
    };
    try{
      history.replaceState(null,'','/');createVaporApp(App).mount('#app');
      if(!phase){
        await wait(guide,'existing session not shown');
        if(weak){
          await wait(()=>lost===2&&guide(),'lost ACK did not retain visible lesson');
          const info=await (await fetch('/api/auth/me')).json();
          if(info.onboarding?.autoPresented!==false||!info.onboarding?.offerUntil)throw Error('unexpected server acknowledgment in lost-before-server case');
          sessionStorage.setItem('fixture-phase','reload');location.replace(fixture);
        }else{
        await click('跳过教学',guide());await wait(()=>!guide(),'skip not dismissed');
        const get=async()=>await (await fetch('/api/auth/me')).json();
        const end=Date.now()+5000;let s;while(Date.now()<end){s=await get();if(s.onboarding?.status==='skipped')break;await new Promise(r=>setTimeout(r,25));}
        if(s?.onboarding?.status!=='skipped')throw Error('skip not saved');
        sessionStorage.setItem('fixture-phase','reload');location.replace(fixture);
        }
      }else if(phase==='reload'){
        await wait(()=>document.querySelector('.shell'),'restored workspace');await new Promise(r=>setTimeout(r,300));
        if(weak)await new Promise(r=>setTimeout(r,16000));
        if(guide()||sessionStorage.getItem('fixture-opens')!=='1')throw Error('auto showed again on real reload');
        history.pushState(null,'','/settings');dispatchEvent(new PopStateEvent('popstate'));
        await click('重新观看教学');await wait(guide,'manual replay');
        if(sessionStorage.getItem('fixture-opens')!=='2')throw Error('explicit replay unavailable');
        await click('跳过教学',guide());await wait(()=>!guide(),'replay dismiss');const end=Date.now()+5000;while(Date.now()<end){const r=await (await fetch('/api/auth/me')).json();if(r.onboarding?.status==='skipped'){sessionStorage.setItem('fixture-phase','final-reload');location.replace(fixture);break;}await new Promise(r=>setTimeout(r,25));}if(sessionStorage.getItem('fixture-phase')!=='final-reload')throw Error('replay skip not saved');
      }else{
        await wait(()=>document.querySelector('.shell'),'final restored workspace');await new Promise(r=>setTimeout(r,300));
        if(guide()||sessionStorage.getItem('fixture-opens')!=='2')throw Error('final skip did not persist');out.textContent='PASS';
      }
    }catch(e){out.textContent='FAIL: '+e.message;}
  `;
  const server=await createServer({configFile:false,logLevel:"error",server:{host:"127.0.0.1",port:0,watch:null,fs:{allow:[process.cwd(),join(process.cwd(),"..")] }},plugins:[vue(),{name:"tutorial-restored-session",resolveId:id=>id===entry?id:undefined,load:id=>id===entry?script:undefined,configureServer(v){v.middlewares.use((req,res,next)=>{
    if(req.url?.startsWith("/api/")){if(req.method!=="GET")writes.push(req.method+" "+req.url);return void integrated(req,res);}
    if(req.url?.split("?")[0]!=="/fixture-tutorial-session")return next();
    // This cookie represents an already issued, pre-upgrade session. No login
    // route is invoked by the browser. Never put the token into the document.
    if(!req.headers.cookie?.includes("vega_session="))res.setHeader("Set-Cookie",oldCookie);
    res.setHeader("Content-Type","text/html");res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><output id="result" hidden>pending</output><script type="module" src="'+entry+'"></script>');
  });}}]});
  await server.listen();const a=server.httpServer!.address();assert(a&&typeof a!=="string");const origin="http://127.0.0.1:"+a.port;
  const env={DB_TYPE:"sqlite",VEGA_DB:join(tmp,"test.db"),VEGA_WORKSPACE_ROOT:tmp,VEGA_TOKEN:"synthetic-restored-session",VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
  const before=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
  let shutdown:(()=>Promise<void>)|undefined;
  t.after(async()=>{await shutdown?.();await server.close();for(const [k,v] of Object.entries(before))if(v===undefined)delete process.env[k];else process.env[k]=v;await rm(tmp,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const app=await initialize("","");app.engine.employee.closed=true;shutdown=createShutdownLifecycle(app,{disabled:true}).closeAll;
  for(const weak of [false,true]) {
    const person=await app.auth.add({username:weak?"previous-weak-viewer":"previous-viewer",password:"synthetic-e2e-only",role:"viewer"});
    const previous=await app.auth.issue(person);oldCookie="vega_session="+previous.token+"; Path=/; HttpOnly; SameSite=Lax";
    assert.equal(await app.auth.onboarding(person.id),null); // actually not enrolled
    const report=await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium",origin+"/fixture-tutorial-session"+(weak?"?weak=1":""),join(tmp,weak?"weak-profile":"normal-profile"),{width:390,height:844,timeoutMs:55000,touch:true});
    assert.equal(report,"PASS",weak?"weak network restored session":"normal restored session");assert.equal((await app.auth.onboarding(person.id))?.status,"skipped");
  }
  assert.deepEqual(writes.filter(v=>!/^POST \/api\/(?:auth\/onboarding|events(?:\/subscribe)?)$/.test(v)),[]);
  assert(!writes.some(v=>v.includes("/auth/login"))); // restored session, not login walkthrough
});
