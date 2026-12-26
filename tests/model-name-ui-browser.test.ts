import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { createServer } from "vite";
import vue from "@vitejs/plugin-vue";
import { Catalog } from "../server/core/catalog";
import { Store } from "../server/core/store";
import { Auth } from "../server/core/auth";
import { discoverAndRefreshProviderNames } from "../server/core/provider-name-refresh";
import { maskedConfig } from "../server/core/config";

test("personal and system model settings: refresh, pin, reset and save the exact model on mobile", {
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
  let label="";
  catalog.models=async()=>({models:{"Vendor/Flash-latest":{name:label,limit:{output:64000},variants:{high:{reasoningEffort:"high"}}}}});
  const server=await createServer({configFile:false,root,plugins:[vue(),{
    name:"fixture-discovery",
    configureServer(s) {
      s.middlewares.use("/fixture/models", async(req,res)=>{
        const buffers=[]; for await(const chunk of req) buffers.push(chunk);
        const {config}=JSON.parse(Buffer.concat(buffers).toString());
        res.setHeader("content-type","application/json"); res.end(JSON.stringify(await catalog.list(config)));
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
        const {provider,current,personal}=JSON.parse(Buffer.concat(buffers).toString());
        label=current;
        res.setHeader("content-type","application/json");
        const result=await discoverAndRefreshProviderNames(store,catalog,"x",provider,await read(false),personal?user.id:undefined);
        res.end(JSON.stringify(result.updatedNames?{...result,config:maskedConfig(await read(personal))}:result));
      });
    },
  }],optimizeDeps:{include:["vue"]},server:{host:"127.0.0.1",port:0,watch:null},logLevel:"error"});
  try {
    await writeFile(join(dir,"index.html"),'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><div id="app"></div><pre id="result">pending</pre><script type="module" src="./fixture.js"></script>');
    await writeFile(join(dir,"fixture.js"),`
      import { createApp,h,nextTick,ref,vaporInteropPlugin } from 'vue';
      import ProviderSettings from '/web/src/ProviderSettings.vue';
      import SceneSettings from '/web/src/SceneSettings.vue';
      const result=document.querySelector('#result');
      const check=(cond,msg)=>{if(!cond)throw Error(msg)};
      const btn=msg=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===msg);
      const wait=async(fn,msg)=>{for(let i=0;i<150;i++){if(fn())return;await new Promise(r=>setTimeout(r,20));}throw Error(msg+': '+result.textContent);};
      try {
        for(const personal of [false,true]){
          const key='Vendor/Flash-latest';
          let stored={model:'x/'+key+'/variant/high',provider:{x:{name:'X',preset:'openai-compatible',api:'openai-completions',options:{baseURL:'https://example.invalid/v1'},models:{[key]:{name:'Legacy label',contextSource:'catalog',reasoningEfforts:['low'],variants:{high:{reasoningEffort:'high'}},limit:{output:4200}}}}}};
          const state=ref(stored);
          const put=async(config)=> (await fetch('/fixture/save',{method:'POST',body:JSON.stringify({personal,config})})).json();
          await put(stored);
          let current='Provider 1.1', refreshes=0, notices=0, saves=0;
          let refreshResult;
          const api=async(path,method,body)=>{
            if(path==='/providers/presets')return [{id:'openai-compatible',name:'Fixture'}];
            if(path===(personal?'/me/providers/discover':'/providers/discover')){
              refreshes++;
              refreshResult=await (await fetch('/fixture/discover',{method:'POST',body:JSON.stringify({provider:body.provider,current,personal})})).json();return refreshResult;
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
          await refresh();await open();check(name()===current&&sel('.model-display-name').textContent.includes('自动跟随目录'),'historical label must auto refresh');
          check(sel('.model-name small').textContent===key,'model ID');
          check(refreshResult.nameRefresh==='saved'&&refreshResult.updatedNames===1&&stored.provider.x.models[key].name===current&&saves===0,'refresh did not persist directly');
          check(stored.provider.x.name==='X'&&pname().value==='Unsaved provider edit','unsaved provider edit lost or committed');
          current='Provider 1.2';await refresh();check(name()===current&&stored.provider.x.models[key].name===current&&saves===0,'renamed directory not auto-saved');
          app.unmount();
          app=makeApp();app.use(vaporInteropPlugin).mount('#app');
          await wait(()=>active()&&sel('.model-name'),'reopened');
          check(name()===current&&saves===0,'refresh lost after reopen without Save');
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
          check(stored.provider.x.models[key].outputSource==='catalog','auto setting was not saved');
          await open();
          output().value='8192';output().dispatchEvent(new Event('change',{bubbles:true}));await nextTick();
          await refresh();await save();
          check(stored.provider.x.models[key].outputSource==='manual'&&stored.provider.x.models[key].limit.output===8192,'manual output lost when refreshing');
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
    const {stdout}=await promisify(execFile)(browser,["--headless=new","--no-first-run","--no-sandbox","--disable-gpu","--window-size=390,844","--user-data-dir="+join(dir,"profile"),"--virtual-time-budget=12000","--dump-dom",`http://127.0.0.1:${address.port}/.tmp/${basename(dir)}/index.html`],{timeout:60000,maxBuffer:4<<20});
    const report=stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];assert.equal(report,"ok",report);
  }finally{
    await server.close();
    await store.close();
    await rm(dir,{force:true,recursive:true,maxRetries:4,retryDelay:100});
  }
});
