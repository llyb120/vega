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

// Retain the exact original fixture list. The CI invokes each mandatory group
// in a fresh Node process, so H3/SQLite/auth/singletons cannot leak between
// groups. Independent page limits are unchanged; the previous expanded group
// had 3*90s + 5*50s of serial page budgets under a single 240s timeout.
const original=[[390,"mobile"],[1280,"desktop"],[390,"chat"],[390,"small-travel"],[390,"small-summer"],[1280,"summon-travel"],[1280,"summon-lab"],[1280,"summon-summer"]] as const;
const expanded=[[390,"assets-travel"],[390,"assets-lab"],[390,"assets-summer"],[1280,"summon-airwave"],[1280,"summon-lantern"],[1280,"summon-boss"],[1280,"summon-arcade"],[1280,"summon-netcafe"]] as const;
const groups:{name:string;pages:readonly (readonly [number,string])[]}[]=[
  {name:"sample-ui",pages:original.slice(0,4)},
  {name:"sample-motion",pages:original.slice(4)},
  ...expanded.slice(0,3).map(page=>({name:page[1],pages:[page]})),
  {name:"restored-travel-lab",pages:expanded.slice(3,6)},
  {name:"restored-summer",pages:expanded.slice(6)},
];
const pageTimeout=(scenario:string)=>scenario.startsWith("assets-")?90000:50000;
assert.deepEqual(groups.flatMap(g=>g.pages),[...original,...expanded],"every original fixture executes once in its original order");
assert.equal(new Set(groups.flatMap(g=>g.pages.map(([,scenario])=>scenario))).size,16);
for(const {name,pages} of groups)assert(pages.reduce((ms,[,scenario])=>ms+pageTimeout(scenario),0)<=200000,"group leaves at least 40s of setup/teardown headroom: "+name);
const selected=process.env.VEGA_AVATAR_HD_GROUP;
if(selected!==undefined)assert(groups.some(g=>g.name===selected),"unknown avatar HD group: "+selected);
for(const {name:group,pages} of groups.filter(g=>selected===undefined||g.name===selected)) test("real Chromium App: 60 HD source assets, real original action clips and independently restored poses / "+group,{
  skip:process.env.VEGA_TEST_CHROME!=="1",timeout:240000,
},async t=>{
  const started=performance.now();
  const root=process.cwd(), tmp=join(root,".tmp");await mkdir(tmp,{recursive:true});
  const dir=await mkdtemp(join(tmp,"avatar-series-"));
  const router=createRouter().get("/events",eventsGet).post("/events",eventsPost).post("/events/subscribe",eventsSubscribe);
  const listener=toNodeListener(createApp().use(authMiddleware).use("/api",router.handler).use("/api",apiHandler));
  let shutdown:(()=>Promise<void>)|undefined,previous:Map<string,string|undefined>|undefined;
  const avatarWrites:Array<{url:string;status:number}>=[];
  const assetReads:Array<{url:string;status:number}>=[];
  const server=await createServer({configFile:false,root,publicDir:join(root,"web/public"),logLevel:"error",
    define:{__VEGA_BUILD_VERSION__:JSON.stringify("fixture"),__VEGA_BUILD_TIME__:JSON.stringify("fixture")},
    plugins:[vue(),{name:"avatar-series-real-api",configureServer(vite){vite.middlewares.use((req,res,next)=>{
      if(req.url?.startsWith("/avatars/manga/")) res.once("finish",()=>assetReads.push({url:req.url!,status:res.statusCode}));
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
  const travel=await create("种子保管员","pixel:seedkeeper:green");
  const summer=await create("纸飞机少年","pixel:paperwing:sky");
  const reconstructed:Record<string,string>={};
  for(const [id,name,color] of [["airwave","电台守夜人","red"],["lantern","灯塔守望者","amber"],["boss","资本家猫咪","black"],["arcade","游戏厅霸主","purple"],["netcafe","网吧战神","black"]]) reconstructed[id]=await create(name,"pixel:"+id+":"+color);
  const fixture={password,mobile,desktop,chatBot,travel,summer,reconstructed};
  await writeFile(join(dir,"index.html"),'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><output id="result" style="position:fixed;left:-9999px">pending</output><script>performance.setResourceTimingBufferSize(4096);window.__avatarResourceTimingFull=false;performance.addEventListener("resourcetimingbufferfull",()=>{window.__avatarResourceTimingFull=true});window.__avatarFixture='+JSON.stringify(fixture)+'</script><script type="module" src="/tests/avatar-hd-sample.browser-fixture.js"></script>');
  const browser=process.env.VEGA_CHROME_PATH||"chromium",url=origin+"/.tmp/"+basename(dir)+"/index.html";
  const shotDir=process.env.VEGA_AVATAR_SCREENSHOTS;if(shotDir)await mkdir(shotDir,{recursive:true});
  console.info(`[avatar-hd] ${group}: fixture ready (${Math.round(performance.now()-started)}ms)`);
  for(const [width,scenario] of pages){
    const pageStarted=performance.now(), readsBefore=assetReads.length;
    console.info(`[avatar-hd] ${group}/${scenario}: start (${width}px; ${pageTimeout(scenario)}ms browser deadline)`);
    const output=await browserFixtureResult(browser,url+"?scenario="+scenario,join(dir,"profile-"+scenario),{
      width,height:900,timeoutMs:pageTimeout(scenario),touch:width===390,
      ...(shotDir&&{screenshotPath:join(shotDir,width+"-"+scenario+".png")}),
    });
    assert.equal(output,"PASS",width+" "+scenario+": "+output);
    console.info(`[avatar-hd] ${group}/${scenario}: PASS (${Math.round(performance.now()-pageStarted)}ms, ${assetReads.length-readsBefore} actual asset responses)`);
  }
  assert.equal((await (await engine.employee.for(mobile)).profile()).avatar,group==="sample-ui"?"pixel:capy:blue":"pixel:coder:blue");
  assert.equal((await (await engine.employee.for(desktop)).profile()).avatar,group==="sample-ui"?"pixel:capy:blue":"pixel:coder:blue");
  assert.equal((await employee.profile()).avatar,"pixel:capy:blue");
  assert.equal(avatarWrites.filter(w=>w.url.includes(mobile)).length,group==="sample-ui"?6:1,"initial preset, three role choices, two color saves; browsing and preview never save");
  assert.equal(avatarWrites.filter(w=>w.url.includes(desktop)).length,group==="sample-ui"?6:1);
  assert(avatarWrites.every(w=>w.status===200));
  if(group.startsWith("assets-")){
    // The original browser still independently checks all exact URL requests,
    // native decoded HD sheets, portraits and twelve frame pixels on each
    // complete collection. Confirm the same 60*4 real server assets across
    // the three mandatory fresh-process collection groups.
    const {RECOVERED_AVATAR_SERIES}=await import("../shared/employee-avatar-series-data");
    assert.deepEqual(groups.filter(g=>g.name.startsWith("assets-")).map(g=>g.name),RECOVERED_AVATAR_SERIES.map(s=>"assets-"+s.id),"every real collection has a mandatory group");
    const series=RECOVERED_AVATAR_SERIES.find(s=>"assets-"+s.id===group);
    assert(series&&series.roles.length===20,"exact twenty-role recovered collection");
    const seen=new Set(assetReads.filter(x=>x.status===200||x.status===304).map(x=>x.url.split("?")[0]));
    for(const role of series.roles)for(const suffix of ["portrait","portrait_mask","anim","anim_mask"])assert(seen.has("/avatars/manga/"+role.id+"_"+suffix+".webp"),"actual server asset "+role.id+":"+suffix);
    assert.equal(seen.size,80,"exact eighty real asset URLs for "+series.id);
  }
  assert.equal(provider.mock.callCount(),1,"display and avatar settings do not invoke LLMs");
});
