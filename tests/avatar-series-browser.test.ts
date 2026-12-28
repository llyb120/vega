import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdir,mkdtemp,writeFile,rm} from "node:fs/promises";
import {join,basename} from "node:path";
import {createApp,createRouter,toNodeListener} from "h3";
import type {AddressInfo} from "node:net";
import vue from "@vitejs/plugin-vue";
import {createServer} from "vite";
import {Catalog} from "../server/core/catalog";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import eventsGet from "../server/routes/api/events.get";
import eventsPost from "../server/routes/api/events.post";
import eventsSubscribe from "../server/routes/api/events/subscribe.post";
import apiHandler from "../server/routes/api/[...path]";
import {browserFixtureResult} from "./browser-fixture-result";
import {stickerTurnKey} from "../server/core/sticker-proposal";
import {stickerForRole} from "../shared/employee-stickers";

test("real Chromium App: four collections, actual H3 avatar change and persistence, private-chat sticker, and native large animation",{
  skip:process.env.VEGA_TEST_CHROME!=="1",timeout:180000,
},async t=>{
  const root=process.cwd(), tmp=join(root,".tmp");await mkdir(tmp,{recursive:true});
  const dir=await mkdtemp(join(tmp,"avatar-series-"));
  const router=createRouter().get("/events",eventsGet).post("/events",eventsPost).post("/events/subscribe",eventsSubscribe);
  const listener=toNodeListener(createApp().use(authMiddleware).use("/api",router.handler).use("/api",apiHandler));
  let shutdown:(()=>Promise<void>)|undefined,previous:Map<string,string|undefined>|undefined;
  let delaySummonSheet=false;
  const avatarWrites:Array<{url:string;status:number}>=[];
  const server=await createServer({configFile:false,root,publicDir:join(root,"web/public"),logLevel:"error",
    define:{__VEGA_BUILD_VERSION__:JSON.stringify("fixture"),__VEGA_BUILD_TIME__:JSON.stringify("fixture")},
    plugins:[vue(),{name:"avatar-series-real-api",configureServer(vite){vite.middlewares.use((req,res,next)=>{
      // In the extra real summon regression, the HD sheet arrives after the
      // UI; a procedural fallback frame counter must not satisfy the test.
      if(delaySummonSheet&&/^\/avatars\/manga\/capy_anim(?:_mask)?\.webp(?:\?|$)/.test(req.url||"")){
        setTimeout(next,1800);return;
      }
      if(req.url?.startsWith("/api/")){
        if(req.method==="POST"&&req.url.endsWith("/avatar"))res.once("finish",()=>avatarWrites.push({url:req.url!,status:res.statusCode}));
        listener(req,res);return;
      }
      next();
    });}}],
    server:{host:"127.0.0.1",port:0,watch:null,fs:{allow:[root,join(root,"..")]}}
  });
  t.after(async()=>{await server.close();await shutdown?.();if(previous)for(const[k,v]of previous)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  await server.listen();
  const origin="http://127.0.0.1:"+(server.httpServer!.address() as AddressInfo).port;
  const setupToken="fictional-local-avatar-setup-token",password="synthetic-local-avatar-browser-password";
  const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"state.db"),VEGA_TOKEN:setupToken,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
  previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
  t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
  const instance=await initialize("","");instance.engine.employee.closed=true;shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
  const {store,engine}=instance;
  const headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
  async function post(path:string,body:object){
    const response=await fetch(origin+"/api"+path,{method:"POST",headers,body:JSON.stringify(body)}),data=await response.json() as any;
    assert.equal(response.status,200,JSON.stringify(data).slice(0,300));
    if(path==="/auth/setup"){headers.Cookie=response.headers.get("set-cookie")!.split(";")[0];headers["X-CSRF-Token"]=data.csrfToken;}
    return data;
  }
  const {user:owner}=await post("/auth/setup",{setupToken,username:"avatar-owner",password});
  await instance.auth.updateOnboarding(owner.id,"skip",(await instance.auth.onboarding(owner.id))!.revision);
  const create=async(name:string,avatar:string)=>{
    const bot=await post("/employees",{name,cwd:dir});
    await post("/employees/"+bot.id+"/avatar",{preset:avatar});
    return bot.id as string;
  };
  const mobile=await create("角色测试（手机）","pixel:coder:blue");
  const desktop=await create("角色测试（电脑）","pixel:coder:blue");
  const chatBot=await create("水豚博士","pixel:capy:blue");
  // Native Engine.run and real SQLite message persistence. Controlled provider
  // returns only the same documented reaction marker a real model would emit.
  await store.put("config",{providers:{fixture:{apiKey:"local-fixture",baseURL:"http://127.0.0.1:1"}},scenes:{lightweight:["fixture/chat"]}});
  t.mock.method(Catalog.prototype,"resolve",async(_config:any,selection:any)=>({id:"chat",name:"Chat",provider:"fixture",api:"openai",baseURL:"http://127.0.0.1:1",apiKey:"local-fixture",headers:{},supportsImages:false,options:{},contextWindow:128000,maxOutputTokens:4096,selection:selection||"fixture/chat"}));
  const employee=await engine.employee.for(chatBot),chat=await employee.chat(owner.id);
  const provider=t.mock.method(engine.providers,"chat",async(_model:any,_system:any,rows:any[])=>{
    const user=[...rows].reverse().find(m=>m.role==="user"&&m.runtime!=="dynamic");
    const key=stickerTurnKey(chat.id,owner.id,user?.seq||1);
    return {role:"assistant",text:"辛苦啦，抱抱你！\n[[rx:"+key+":comfort]]",model:"fixture/chat"};
  });
  await engine.run(chat.id,{role:"user",text:"今天好累，终于忙完了",actorId:owner.id});
  const reply=(await store.messages(chat.id)).find(m=>m.role==="assistant"&&m.sticker);
  assert.deepEqual(reply?.sticker,stickerForRole("capy","comfort"));
  assert.equal(reply?.text,"辛苦啦，抱抱你！");
  assert.equal(provider.mock.callCount(),1);
  const fixture={password,mobile,desktop,chatBot};
  await writeFile(join(dir,"index.html"),'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><output id="result" style="position:fixed;left:-9999px">pending</output><script>window.__avatarFixture='+JSON.stringify(fixture)+'</script><script type="module" src="/tests/avatar-series.browser-fixture.js"></script>');
  const browser=process.env.VEGA_CHROME_PATH||"chromium",url=origin+"/.tmp/"+basename(dir)+"/index.html";
  const shotDir=process.env.VEGA_AVATAR_SCREENSHOTS;if(shotDir)await mkdir(shotDir,{recursive:true});
  for(const [width,scenario] of [[390,"mobile"],[1280,"desktop"],[390,"chat"],[1280,"summon"],[1280,"summon-stale-frame"]] as const){
    delaySummonSheet=scenario==="summon-stale-frame";
    const output=await browserFixtureResult(browser,url+"?scenario="+scenario,join(dir,"profile-"+scenario),{
      width,height:900,timeoutMs:40000,touch:width===390,
      ...(shotDir&&{screenshotPath:join(shotDir,width+"-"+scenario+".png")}),
    });
    assert.equal(output,"PASS",width+" "+scenario+": "+output);
  }
  assert.equal((await (await engine.employee.for(mobile)).profile()).avatar,"pixel:capy:blue");
  assert.equal((await (await engine.employee.for(desktop)).profile()).avatar,"pixel:capy:blue");
  assert.equal((await employee.profile()).avatar,"pixel:capy:blue");
  assert.equal(avatarWrites.filter(w=>w.url.includes(mobile)).length,6,"initial preset, three role choices, two color saves; browsing and preview never save");
  assert.equal(avatarWrites.filter(w=>w.url.includes(desktop)).length,6);
  assert(avatarWrites.every(w=>w.status===200));
  assert.equal(provider.mock.callCount(),1,"display and avatar settings do not invoke LLMs");
});
