import {test} from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdir,mkdtemp,rm,writeFile} from "node:fs/promises";
import {basename,join} from "node:path";
import {tmpdir} from "node:os";
import {createApp,toNodeListener} from "h3";
import authGate from "../server/middleware/auth";
import route from "../server/routes/api/[...path]";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import {Catalog} from "../server/core/catalog";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";
import {Store} from "../server/core/store";
import {SERVER_TAB_CAPACITY_KEY,loadServerTabCapacity,saveServerTabCapacity} from "../server/core/server-tab-capacity-config";
import {browserFixtureResult} from "./browser-fixture-result";

test("persisted capacity alone never enables a deployment; validation and fallback are bounded",async t=>{
  const store=await Store.open(":memory:");t.after(()=>store.close());
  assert.deepEqual(await loadServerTabCapacity(store,{}),{deploymentLimit:null,limit:null});
  await saveServerTabCapacity(store,{limit:20});
  assert.equal(await store.get(SERVER_TAB_CAPACITY_KEY,null),20);
  assert.deepEqual(await loadServerTabCapacity(store,{}),{deploymentLimit:null,limit:null});
  assert.deepEqual(await loadServerTabCapacity(store,{VEGA_SERVER_PREVIEW_TAB_LIMIT:"2"}),{deploymentLimit:2,limit:20});
  await saveServerTabCapacity(store,{limit:null});
  assert.deepEqual(await loadServerTabCapacity(store,{VEGA_SERVER_PREVIEW_TAB_LIMIT:"2"}),{deploymentLimit:2,limit:2});
  await store.put(SERVER_TAB_CAPACITY_KEY,{limit:50});
  await assert.rejects(loadServerTabCapacity(store,{VEGA_SERVER_PREVIEW_TAB_LIMIT:"2"}),/Invalid persisted/);
});

test("actual H3 admin admission capacity endpoint persists only the next restart config, not the broker or its ledger", {timeout:90000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-admin-tab-capacity-"));
  const server=createServer(toNodeListener(createApp().use(authGate).use("/api",route)));
  await new Promise<void>(ok=>server.listen(0,"127.0.0.1",ok));
  const origin="http://127.0.0.1:"+(server.address() as {port:number}).port;
  const setupToken="synthetic-capacity-admin-setup",password="synthetic-capacity-admin-password";
  const env={VEGA_DB:join(dir,"state.db"),DB_TYPE:"sqlite",VEGA_CLOUD_ISOLATION:"0",VEGA_PUBLIC_URL:origin,
    VEGA_SERVER_PREVIEW_TAB_LIMIT:"2",VEGA_RUNTIME_TAB_ADMISSION:"1",VEGA_WORKSPACE_ROOT:dir,VEGA_TOKEN:setupToken,
    VEGA_SERVER_RESOURCE_HOST:"fixture-admin-capacity"};
  const old=new Map(Object.keys(env).map(k=>[k,process.env[k]]));
  Object.assign(process.env,env);
  let close:(()=>Promise<unknown>)|undefined;
  t.after(async()=>{
    server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));await close?.();
    for(const[k,v] of old)v===undefined?delete process.env[k]:process.env[k]=v;
    await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
  t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
  t.mock.method(ChromeBridge.prototype,"start",async()=>{});
  const instance=await initialize("","");close=createShutdownLifecycle(instance,{disabled:true}).closeAll;
  const {store,auth,engine}=instance;
  engine.employee.closed=true;
  let modelCalls=0;t.mock.method(engine.providers,"chat",async()=>{modelCalls++;throw Error("Unexpected model request")});
  const base={Origin:origin,"Content-Type":"application/json"};
  const call=async(path:string,body?:unknown,headers:Record<string,string>=base)=>{
    const response=await fetch(origin+"/api"+path,{method:body===undefined?"GET":"POST",headers,body:body===undefined?undefined:JSON.stringify(body)});
    return {response,data:await response.json() as any};
  };
  const authHeaders=(r:Awaited<ReturnType<typeof call>>)=>({...base,Cookie:r.response.headers.get("Set-Cookie")!.split(";")[0]!,"X-CSRF-Token":r.data.csrfToken});
  const setup=await call("/auth/setup",{setupToken,username:"cap-admin",password});
  assert.equal(setup.response.status,200,JSON.stringify(setup.data));
  const ah=authHeaders(setup);
  const operator=await auth.add({username:"cap-operator",password,role:"operator"});
  const viewer=await auth.add({username:"cap-viewer",password,role:"viewer"});
  const op=authHeaders(await call("/auth/login",{username:operator.username,password}));
  const vw=authHeaders(await call("/auth/login",{username:viewer.username,password}));
  const path="/admin/server-tab-capacity";
  const pool=engine.browsers.tabPool!;assert.equal(pool.limit,2);
  const ledger=await store.get(pool.storageKey,null);
  // A user-supplied scheduler property is not the actual independently
  // persisted capacity and must not accidentally become an opt-in.
  const cfg={model:"",provider:{},scheduler:{globalSlots:3,perEmployeeSlots:2,serverTabLimit:20}};
  await store.put("config",cfg);
  const before=await call(path,undefined,ah);
  assert.equal(before.response.status,200,JSON.stringify(before.data));
  assert.deepEqual(before.data,{configuredLimit:null,deploymentLimit:2,deploymentOptIn:true,runningLimit:2,
    nextRestartLimit:2,pendingRestart:false,runtimeAdmissionGate:true,runtimeAdmissionActive:true});
  for(const header of [op,vw]){
    assert.equal((await call(path,undefined,header)).response.status,403);
    assert.equal((await call(path,{limit:20},header)).response.status,403);
  }
  assert.equal((await call(path)).response.status,401);
  const noCsrf={...ah};delete noCsrf["X-CSRF-Token"];
  assert.equal((await call(path,{limit:20},noCsrf)).response.status,403);
  assert.equal((await call(path,{limit:20},{...ah,Origin:"https://other.invalid"})).response.status,403);
  for (const body of [{},{limit:0},{limit:10001},{limit:1.5},{limit:"20"},{limit:true},{limit:20,pool:true},[20]]) {
    assert.equal((await call(path,body,ah)).response.status,400,JSON.stringify(body));
    assert.equal(await store.get(SERVER_TAB_CAPACITY_KEY,null),null);
  }
  const saved=await call(path,{limit:20},ah);
  assert.equal(saved.response.status,200,JSON.stringify(saved.data));
  assert.equal(saved.response.headers.get("Cache-Control"),"no-store");
  assert.deepEqual(saved.data,{...before.data,configuredLimit:20,nextRestartLimit:20,pendingRestart:true});
  assert.equal(await store.get(SERVER_TAB_CAPACITY_KEY,null),20);
  assert.equal(engine.browsers.tabPool,pool);assert.equal(pool.limit,2);
  assert.deepEqual(await store.get("config",{}),cfg);assert.deepEqual(await store.get(pool.storageKey,null),ledger);
  const readback=await call(path,undefined,ah);assert.deepEqual(readback.data,saved.data);
  const reset=await call(path,{limit:null},ah);assert.deepEqual(reset.data,before.data);
  assert.equal(await store.get(SERVER_TAB_CAPACITY_KEY,null),null);
  assert.equal(modelCalls,0);
  if(process.env.VEGA_TEST_CHROME==="1"){
    // Render the true SettingsView/SchedulerSettings components over the
    // already verified actual H3 application and SQLite, not a fake response.
    process.env.VEGA_RUNTIME_TAB_ADMISSION="0";
    const root=process.cwd(), temp=join(root,".tmp");
    await mkdir(temp,{recursive:true});
    const ui=await mkdtemp(join(temp,"capacity-settings-"));
    const {createServer:createVite}=await import("vite");
    const vue=(await import("@vitejs/plugin-vue")).default;
    const vite=await createVite({configFile:false,root,plugins:[vue()],logLevel:"error",
      server:{host:"127.0.0.1",port:0,watch:null,proxy:{"/api":{
        target:origin,changeOrigin:true,configure(proxy){proxy.on("proxyReq",req=>req.setHeader("origin",origin));}
      }}}});
    try{
      await writeFile(join(ui,"index.html"),'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>#settings{min-height:100vh;display:flex;flex-direction:column} #result{display:none}</style><div id="settings"></div><pre id="result">pending</pre><script type="module" src="/tests/server-tab-capacity-admin.browser-fixture.js"></script>');
      await vite.listen();
      const url="http://127.0.0.1:"+(vite.httpServer!.address() as {port:number}).port+"/.tmp/"+basename(ui)+"/index.html";
      const browser=process.env.VEGA_CHROME_PATH!;
      assert(browser,"VEGA_CHROME_PATH required for real settings browser");
      for(const width of [320,390,1280]){
        await call(path,{limit:null},ah);
        const folder=process.env.VEGA_CAPACITY_SCREENSHOTS;
        if(folder)await mkdir(folder,{recursive:true});
        const report=await browserFixtureResult(browser,url,join(ui,"profile-"+width),{width,height:800,timeoutMs:27000,
          screenshot:folder?join(folder,width+"-capacity.png"):undefined});
        assert.equal(report,"PASS","real settings at "+width);
        assert.equal(await store.get(SERVER_TAB_CAPACITY_KEY,null),20);
        assert.equal(pool.limit,2,"UI must not alter live capacity");
        console.log("CAPACITY_ADMIN_CHROME",width,"PASS");
      }
    }finally{await vite.close();await rm(ui,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
  }
  assert.equal(modelCalls,0);
});
