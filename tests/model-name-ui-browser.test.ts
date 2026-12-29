import { test } from "node:test";
import assert from "node:assert/strict";
import { browserFixtureResult } from "./browser-fixture-result";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createServer } from "vite";
import vue from "@vitejs/plugin-vue";
import { Catalog } from "../server/core/catalog";
import { Store } from "../server/core/store";
import { Auth } from "../server/core/auth";
import { discoverAndRefreshProviderNames } from "../server/core/provider-name-refresh";
import { maskedConfig } from "../server/core/config";

test("personal and system model settings: refresh, pin, reset and save the exact model on mobile and desktop", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 80000,
}, async () => {
  const root=process.cwd(), temp=join(root,".tmp");
  await mkdir(temp,{recursive:true});
  const dir=await mkdtemp(join(temp,"provider-names-"));
  const store=await Store.open(":memory:");
  const auth=new Auth(store,"setup-token-1234567890");
  await auth.setup({setupToken:"setup-token-1234567890",username:"admin",password:"password123456"});
  const user=await auth.add({username:"refresh-tester",password:"password123456",role:"operator"});
  const read=async (personal: boolean): Promise<any> => personal
    ? JSON.parse((await store.getUserConfigRaw(user.id))!) : store.get("config",{});
  const write=async (personal:boolean, config:any) => {
    if(personal) await store.setUserConfigRaw(user.id,JSON.stringify(config));
    else await store.put("config",config);
  };
  const catalog=new Catalog(store,{} as any);
  (catalog as any).modelMetadata=async()=>undefined;
  let size=100000;
  const labels = new Map<string,string>();
  catalog.models=async p=>{
    const label=labels.get(p.options?.baseURL)||"";
    const partial=label==="Provider 1.2";
    const directoryLimits=partial?{kind:"provider",reference:"fixtures/Vendor/Flash-latest",context:size,partial:true}:{kind:"model",reference:"lab/Vendor/Flash-latest",output:64000,context:size};
    return {models:{"Vendor/Flash-latest":{name:label,directoryLimits,channelLimits:partial?{}:{output:32000},limit:{...(partial?{}:{output:64000}),context:size},contextSource:"catalog",outputSource:"catalog",variants:{high:{reasoningEffort:"high"}}}}};
  };
  const server=await createServer({configFile:false,root,plugins:[vue(),{
    name:"fixture-discovery",
    configureServer(s) {
      s.middlewares.use("/fixture/models", async(req,res)=>{
        const buffers=[]; for await(const chunk of req) buffers.push(chunk);
        const {config}=JSON.parse(Buffer.concat(buffers).toString());
        res.setHeader("content-type","application/json"); res.end(JSON.stringify(await catalog.list(config)));
      });
      s.middlewares.use("/fixture/read", async(req,res)=>{
        const personal = (req.url || "").includes("personal=1");
        res.setHeader("content-type","application/json");res.end(JSON.stringify(await read(personal)));
      });
      s.middlewares.use("/fixture/save", async(req,res)=>{
        const chunks=[];for await(const chunk of req)chunks.push(chunk);
        const {personal,config}=JSON.parse(Buffer.concat(chunks).toString());
        await write(personal,config);
        res.setHeader("content-type","application/json");res.end(JSON.stringify(config));
      });
      s.middlewares.use("/fixture/discover", async(req,res)=>{
        const buffers = [];
        for await(const chunk of req) buffers.push(chunk);
        const {id,provider,current,personal}=JSON.parse(Buffer.concat(buffers).toString());
        labels.set(provider.options?.baseURL,current);size+=1000;
        res.setHeader("content-type","application/json");
        const result=await discoverAndRefreshProviderNames(store,catalog,id,provider,await read(false),personal?user.id:undefined);
        res.end(JSON.stringify(result.updatedNames||result.updatedLimits?{...result,config:maskedConfig(await read(personal))}:result));
      });
    },
  }],optimizeDeps:{include:["vue"]},server:{host:"127.0.0.1",port:0,watch:null},logLevel:"error"});
  try {
    await writeFile(join(dir,"index.html"),'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><div id="app"></div><pre id="result">pending</pre><script type="module" src="./fixture.js"></script>');
    await writeFile(join(dir,"fixture.js"),`
      import { createApp,h,nextTick,ref,vaporInteropPlugin } from 'vue';
      import ProviderSettings from '/web/src/ProviderSettings.vue';
      import SceneSettings from '/web/src/SceneSettings.vue';
      import '/web/src/style.css';
      const result=document.querySelector('#result');
      const check=(cond,msg)=>{if(!cond)throw Error(msg)};
      const btn=msg=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===msg);
      const wait=async(fn,msg)=>{for(let i=0;i<150;i++){if(fn())return;await new Promise(r=>setTimeout(r,20));}throw Error(msg+': '+result.textContent);};
      try {
        for(const personal of [false,true]){
          check(window.innerWidth === Number(new URL(location.href).searchParams.get('width')), 'unexpected viewport: '+innerWidth);
          const key='Vendor/Flash-latest';
          let stored={model:'x/'+key+'/variant/high',provider:{x:{name:'X',preset:'openai-compatible',api:'openai-completions',options:{baseURL:'https://example.invalid/v1'},models:{[key]:{name:'Legacy label',contextSource:'catalog',channelLimits:{context:1048000},providerContextCap:1048000,reasoningEfforts:['low'],variants:{high:{reasoningEffort:'high'}},limit:{output:4200}}}}}};
          stored.provider.y={...JSON.parse(JSON.stringify(stored.provider.x)),name:'Y',models:{[key]:{name:'Y-only label',nameSource:'manual',limit:{context:71000,output:7777},contextSource:'manual',outputSource:'manual'}}};
          const state=ref(stored);
          const put=async(config)=> (await fetch('/fixture/save',{method:'POST',body:JSON.stringify({personal,config})})).json();
          await put(stored);
          let current='Provider 1.1', refreshes=0, notices=0, saves=0;
          let refreshResult, pauseNextResponse=false, release;
          const api=async(path,method,body)=>{
            if(path==='/providers/presets')return [{id:'openai-compatible',name:'Fixture'}];
            if(path===(personal?'/me/providers/discover':'/providers/discover')){
              refreshes++;
              refreshResult=await (await fetch('/fixture/discover',{method:'POST',body:JSON.stringify({id:body.id,provider:body.provider,current,personal})})).json();
              if(pauseNextResponse){pauseNextResponse=false;await new Promise(resolve=>{release=resolve})}
              return refreshResult;
            }
            if(path===(personal?'/me/config':'/config')){
              stored={...stored,...JSON.parse(JSON.stringify(body))};saves++;await put(stored);return stored;
            }
            throw Error('unexpected '+path);
          };
          const makeApp=()=>createApp({render:()=>h(ProviderSettings,{config:state.value,personal,userId:'fixture',api,onSaved:value=>{stored=value;state.value=value;},onNotice:()=>notices++,onError:e=>result.textContent='error: '+e})});
          let app=makeApp();app.use(vaporInteropPlugin).mount('#app');
          const sel=s=>document.querySelector(s);
          const active=()=>btn('获取模型')&&!btn('获取模型').disabled;
          await wait(()=>active()&&sel('.model-name'),'init');
          const refresh=async()=>{const prev=notices;btn('获取模型').click();await wait(()=>notices>prev&&active(),'refresh')};
          const save=async()=>{const prev=notices;sel('form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));await wait(()=>notices>prev&&active(),'save')};
          const open=async()=>{if(!sel('.model-display-name'))sel('.model-name').click();await nextTick()};
          const name=()=>sel('.model-name strong').textContent;
          const write=async(value)=>{const input=sel('.model-display-name input');input.value=value;input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));await nextTick()};
          const pname=()=>[...document.querySelectorAll('label')].find(x=>x.textContent.trim()==='名称').querySelector('input');
          const providerName=pname();providerName.value='Unsaved provider edit';providerName.dispatchEvent(new Event('input',{bubbles:true}));await nextTick();
          await open();
          // The history hint and its reset button must not stretch the adjacent select.
          const editor=sel('.model-edit'), rect=s=>editor.querySelector(s).getBoundingClientRect();
          const display=rect('.model-display-name input'), protocol=rect('select'), number=rect('input[type=number]');
          check(Math.abs(display.height-protocol.height)<1 && Math.abs(number.height-protocol.height)<1,'model control heights differ');
          check(innerWidth>=768 ? Math.abs(display.top-protocol.top)<1 : protocol.top>=display.bottom && Math.abs(display.left-protocol.left)<1,'model control alignment');
          check(editor.scrollWidth<=editor.clientWidth+1 && protocol.width>0,'model editor overflows');
          check([...document.querySelectorAll('.context-preview')].some(e=>e.textContent.includes('1,048,000 tokens（端点上限）')&&e.textContent.includes('无 models.dev 目录值')),'unknown catalog must show actual endpoint fallback provenance');
          await refresh();await open();check(name()===current&&sel('.model-display-name').textContent.includes('自动跟随目录'),'historical label must auto refresh');
          check([...document.querySelectorAll('.context-preview')].some(e=>e.textContent.includes('tokens（模型目录）')&&e.textContent.includes('接口上限：1,048,000')),'known directory remains the source, channel remains a separate ceiling');
          check(sel('.model-name small').textContent===key,'model ID');
          check(refreshResult.nameRefresh==='saved'&&refreshResult.updatedNames===1&&stored.provider.x.models[key].name===current&&saves===0,'refresh did not persist directly');
          check(stored.provider.x.models[key].limit.context>100000&&stored.provider.x.models[key].providerOutputCap===32000&&stored.provider.x.models[key].limit.output===4200,'expected saved auto context, legacy output and observed hard ceiling');
          check(stored.provider.x.name==='X'&&pname().value==='Unsaved provider edit','unsaved provider edit lost or committed');
          current='Provider 1.2';await refresh();check(name()===current&&stored.provider.x.models[key].name===current&&saves===0,'renamed directory not auto-saved');
          app.unmount();
          app=makeApp();app.use(vaporInteropPlugin).mount('#app');
          await wait(()=>active()&&sel('.model-name'),'reopened');
          check(name()===current&&saves===0,'refresh lost after reopen without Save');
          check(stored.provider.x.models[key].channelLimits.retained.includes('output'),'temporarily omitted gateway ceiling not retained');
          await open();check([...document.querySelectorAll('.context-preview')].some(e=>e.textContent.includes('上次已知接口上限：32,000')),'retained ceiling and status lost on reopening');
          check([...document.querySelectorAll('.context-preview')].some(e=>e.textContent.includes('models.dev 上次已知模型规格：64,000')),'retained lab output misrepresented as a live provider limit');
          check(sel('.model-edit input[placeholder="目录或默认"]').value===String(stored.provider.x.models[key].limit.context),'auto capacity not in reopened form');
          await open();await write('我的别名');await save();
          current='Provider 1.3';await refresh();await open();
          check(name()==='我的别名'&&sel('.model-display-name').textContent.includes(current)&&stored.provider.x.models[key].name==='我的别名','alias overwritten');
          await write('');check(name()===current,'clear');await save();
          const row=stored.provider.x.models[key];
          check(row.name===current&&row.catalogName===current&&row.nameSource==='catalog','saved provenance');
          check(row.limit.output===4200&&row.reasoningEfforts[0]==='low'&&row.variants.high.reasoningEffort==='high'&&stored.model==='x/'+key+'/variant/high','other settings changed');
          check(refreshes===3,'unexpected provider call');
          await open();
          const output=()=>sel('.model-edit input[placeholder="自动"]');
          check(output()?.value==='4200','unmarked manual output was overwritten');
          btn('恢复自动上限').click();await nextTick();
          check(output().value==='64000','reset should restore the latest directory value');
          await save();
          check(stored.provider.x.models[key].outputSource==='catalog'&&stored.provider.x.models[key].providerOutputCap===32000,'auto setting or exact channel ceiling lost on save');
          await open();
          output().value='8192';output().dispatchEvent(new Event('change',{bubbles:true}));await nextTick();
          await refresh();await save();
          check(stored.provider.x.models[key].outputSource==='manual'&&stored.provider.x.models[key].limit.output===8192,'manual output lost when refreshing');
          await open();const ctx=()=>sel('.model-edit input[placeholder="目录或默认"]');
          ctx().value='47000';ctx().dispatchEvent(new Event('change',{bubbles:true}));await nextTick();
          const previous=stored.provider.x.models[key].limit.context;
          await refresh();await open();check(ctx().value==='47000'&&stored.provider.x.models[key].limit.context>previous,'draft context must not be auto-saved or discarded');
          btn('恢复自动上限').click();await nextTick();await save();await open();
          await refresh();await open();check(ctx().value==='47000'&&output().value==='64000'&&stored.provider.x.models[key].contextSource==='manual'&&stored.provider.x.models[key].outputSource==='catalog','manual context must not pin output');
          // Two saved connections share endpoint and options but not model rows. Hold A's
          // response until the user has switched to B. A must still persist, B must not adopt it.
          current='Late A response'; pauseNextResponse=true;
          const beforeNotices=notices;
          btn('获取模型').click(); await wait(()=>!!release,'delayed A response');
          const choose=key=>[...document.querySelectorAll('.provider-list button')].find(b=>b.querySelector('small')?.textContent===key).click();
          choose('y');await nextTick();await open();
          check(name()==='Y-only label'&&output().value==='7777','B selected during A refresh');
          release();release=undefined;await wait(()=>notices>beforeNotices&&active(),'delayed A completed');
          await open();
          check(name()==='Y-only label'&&output().value==='7777'&&ctx().value==='71000'&&!document.body.textContent.includes('接口上限：32,000')&&!sel('.model-display-name').textContent.includes(current),'A response contaminated B editor');
          const committed=await (await fetch('/fixture/read?personal='+(personal?1:0))).json();
          check(committed.provider.x.models[key].catalogName===current&&committed.provider.y.models[key].providerOutputCap===undefined,'A saved / B untouched');
          check(stored.provider.x.models[key].catalogName!==current,'superseded whole-config response unexpectedly emitted');
          stored=committed;state.value=committed;await nextTick();
          // Observe a different, unsaved B endpoint. A later saved-B directory push must not
          // replace the new endpoint's raw ceiling or reset the user's unsaved URL.
          const urlField=sel('input[type="url"]');urlField.value='https://changed.invalid/v1';urlField.dispatchEvent(new Event('input',{bubbles:true}));await nextTick();
          current='Draft B response';await refresh();await open();
          check(refreshResult.nameRefresh==='draft'&&sel('input[type="url"]').value==='https://changed.invalid/v1','draft B identity');
          check([...document.querySelectorAll('.context-preview')].some(e=>e.textContent.includes('接口上限：32,000')),'draft B lacks its own observation');
          const pushed=JSON.parse(JSON.stringify(stored));Object.assign(pushed.provider.y.models[key],{channelLimits:{output:7000},providerOutputCap:7000});
          await put(pushed);stored=pushed;state.value=pushed;await nextTick();await open();
          check(sel('input[type="url"]').value==='https://changed.invalid/v1'&&[...document.querySelectorAll('.context-preview')].some(e=>e.textContent.includes('接口上限：32,000'))&&!document.body.textContent.includes('接口上限：7,000'),'saved-B push contaminated unsaved B endpoint');
          // Return to the saved X state for scene picker validation.
          current='Late A response';
          app.unmount();
          if (!personal) {
            const listed=await (await fetch('/fixture/models',{method:'POST',body:JSON.stringify({config:stored})})).json();
            const variant='x/'+key+'/variant/high';
            const picker=createApp({render:()=>h(SceneSettings,{config:{...stored,scenes:{lightweight:[variant]}},models:listed,api})}).use(vaporInteropPlugin);
            picker.mount('#app');await nextTick();
            const choice=sel('.scene-row select')?.selectedOptions[0];
            check(choice?.value===variant&&choice.textContent.includes(current)&&choice.textContent.includes(key)&&choice.textContent.includes('high'),'scene selector lost name, variant or wire ID');
            picker.unmount();
          }
        }
        result.textContent='ok';
      } catch(error){result.textContent=error.stack||String(error)}
    `);
    await server.listen();
    const address=server.httpServer!.address();assert(address&&typeof address!=="string");
    const browser=process.env.VEGA_CHROME_PATH||"google-chrome";
    for (const [width,height] of [[390,844],[1280,850]]) {
      const url = `http://127.0.0.1:${address.port}/.tmp/${basename(dir)}/index.html?width=${width}`;
      const report = await browserFixtureResult(browser,url,join(dir,"profile-"+width),{width,height,timeoutMs:35000});
      assert.equal(report,"ok",width+": "+report);
    }
  }finally{
    await server.close();
    await store.close();
    await rm(dir,{force:true,recursive:true,maxRetries:4,retryDelay:100});
  }
});
