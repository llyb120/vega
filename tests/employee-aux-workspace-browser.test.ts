import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir,mkdtemp,writeFile,rm } from "node:fs/promises";
import { join,basename } from "node:path";
import { createApp,createRouter,toNodeListener } from "h3";
import type { AddressInfo } from "node:net";
import vue from "@vitejs/plugin-vue";
import { createServer } from "vite";
import sharp from "sharp";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { HeadlessBrowser } from "../server/core/headless";
import { initialize,createShutdownLifecycle } from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import eventsGet from "../server/routes/api/events.get";
import eventsPost from "../server/routes/api/events.post";
import eventsSubscribe from "../server/routes/api/events/subscribe.post";
import liveGet from "../server/routes/api/chrome/live.get";
import liveInput from "../server/routes/api/chrome/live/input.post";
import apiHandler from "../server/routes/api/[...path]";
import { browserFixtureResult } from "./browser-fixture-result";

test("actual App schedule, browser and memory tabs use the shared right pane; owner scope, live resources and mobile chat retained",{
 skip:process.env.VEGA_TEST_CHROME!=="1",timeout:180000,
},async t=>{
 const root=process.cwd(),tmp=join(root,".tmp");await mkdir(tmp,{recursive:true});
 const dir=await mkdtemp(join(tmp,"employee-aux-panels-"));
 const router=createRouter().get("/events",eventsGet).post("/events",eventsPost).post("/events/subscribe",eventsSubscribe).get("/chrome/live",liveGet).post("/chrome/live/input",liveInput);
 const listener=toNodeListener(createApp().use(authMiddleware).use("/api",router.handler).use("/api",apiHandler));
 let shutdown:(()=>Promise<void>)|undefined,previous:Map<string,string|undefined>|undefined;
 let browserReceipt=()=>({sessions:0,tickets:0,stops:0,profiles:[] as string[]});
 const server=await createServer({configFile:false,root,logLevel:"error",plugins:[vue(),{
  name:"real-aux-api",configureServer(vite){vite.middlewares.use((req,res,next)=>{
   if(req.url==="/__aux_receipt"){res.setHeader("Content-Type","application/json");res.end(JSON.stringify(browserReceipt()));return;}
   if(req.url?.startsWith("/api/")){listener(req,res);return;}next();
  });},
 }],server:{host:"127.0.0.1",port:0,watch:null,fs:{allow:[root]}}});
 t.after(async()=>{await server.close();await shutdown?.();if(previous)for(const[k,v]of previous)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
 await server.listen();
 const origin="http://127.0.0.1:"+(server.httpServer!.address() as AddressInfo).port;
 const setupToken="fictional-local-aux-setup-token",password="synthetic-local-aux-browser-password";
 const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"state.db"),VEGA_TOKEN:setupToken,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
 previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
 t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const instance=await initialize("","");instance.engine.employee.closed=true;shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
 const {store,engine}=instance;
 let headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
 const post=async(path:string,body:object)=>{
  const response=await fetch(origin+"/api"+path,{method:"POST",headers,body:JSON.stringify(body)}),data=await response.json() as any;
  assert.equal(response.status,200,JSON.stringify(data).slice(0,300));
  if(path==="/auth/setup"||path==="/auth/login")headers={...headers,Cookie:response.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":data.csrfToken};
  return data;
 };
 const {user:owner}=await post("/auth/setup",{setupToken,username:"aux-owner",password}),ownerHeaders=headers;
 const viewer=await instance.auth.add({username:"aux-viewer",role:"viewer",password});
 await instance.auth.updateOnboarding(owner.id,"skip",(await instance.auth.onboarding(owner.id))!.revision);
 const bot=await post("/employees",{name:"辅助面板测试",cwd:dir}),botPath="/employees/"+bot.id,worker=await engine.employee.for(bot.id);
 await post(botPath+"/sharing",{userId:viewer.id,access:"read"});
 headers={Origin:origin,"Content-Type":"application/json"};await post("/auth/login",{username:viewer.username,password});
 await instance.auth.updateOnboarding(viewer.id,"skip",(await instance.auth.onboarding(viewer.id))!.revision);headers=ownerHeaders;
 const chat=await worker.chat(owner.id);
 for(let i=1;i<=28;i++)await store.append(chat.id,{role:"assistant",model:"fixture/model",text:"真实历史对话 "+String(i).padStart(2,"0")+"：这是已保存的会话，测试新右侧辅助面板在切换时保留原始阅读位置及草稿。"});
 const date=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit"}).format(Date.now()+86400000);
 await post(botPath+"/schedules",{title:"真实定时检查",text:"真实定时检查",dueAt:Date.parse(date+"T09:30:00+08:00")});
 await worker.execute("",{action:"memory_propose",source:"ui",claim:"真实辅助面板记忆",memoryKind:"preference"});

 // Actual BrowserLive ticket/SSE and HTTP authorization; controlled local CDP
 // transport, no external browser startup or credentials needed by this test.
 const bridge=new ChromeBridge(true),chrome=new Chrome(store,bridge,"");
 bridge.clients.set("synthetic-browser",{at:Date.now(),browser:"Synthetic Chromium"});
 const bridgeStatus=bridge.status();t.mock.method(bridge,"status",()=>({...bridgeStatus,connected:true,browser:"Synthetic Chromium"}));
 const tab={tag:"C1",title:"受控浏览器页面",url:origin+"/fixture",controllable:true,active:true};
 t.mock.method(bridge,"request",async(operation:string)=>{assert.equal(operation,"tabs");return {tabs:[tab]};});
 let ticketRequests=0;
 chrome.protectTab=async()=>{ticketRequests++;};
 t.mock.method(chrome,"observe",async()=>({frames:[{id:"root",context:1}],pages:[{document:"aux-document",url:tab.url}]} as any));
 t.mock.method(chrome,"evaluate",async()=>({url:tab.url,title:tab.title,document:"aux-document",stamp:"aux-viewport",viewport:"[1,0,0]",focus:{identity:1,editable:false},width:800,height:600}));
 const jpeg=await sharp({create:{width:800,height:600,channels:3,background:"#dce9ff"}}).jpeg().toBuffer();
 t.mock.method(chrome,"cdp",async(_tag:string,method:string)=>method==="Page.captureScreenshot"?{data:jpeg.toString("base64")}:{});
 const profile=engine.browserProfileKey(owner.id),profiles:string[]=[];
 engine.browsers.entries.set(profile,{chrome,browser:new HeadlessBrowser()});
 t.mock.method(engine.browsers,"get",async(key:string)=>{profiles.push(key);assert.equal(key,profile);return chrome;});
 const stop=t.mock.method(engine.browsers,"stop",async()=>{});
 const provider=t.mock.method(engine.providers,"chat",async()=>{throw Error("No model call should occur when switching tools");});
 // protectTab is called by each actual authorized BrowserLive ticket.
 browserReceipt=()=>({sessions:instance.employeeLives.get(profile)?.sessions.size||0,tickets:ticketRequests,stops:stop.mock.callCount(),profiles:[...new Set(profiles)]});
 await writeFile(join(dir,"index.html"),'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><output id="result" style="position:fixed;left:-9999px">pending</output><script>window.__auxFixture='+JSON.stringify({bot:bot.id,password,date}).replace(/</g,"\\u003c")+'</script><script type="module" src="/tests/employee-aux-workspace.browser-fixture.js"></script>');
 const url=origin+"/.tmp/"+basename(dir)+"/index.html",browser=process.env.VEGA_CHROME_PATH||"chromium",shot=process.env.VEGA_AUX_SCREENSHOTS;
 if(shot)await mkdir(shot,{recursive:true});
 for(const [width,scenario] of [[1280,"owner"],[1440,"owner"],[1920,"owner"],[390,"owner"],[1280,"viewer"],[1280,"schedule-shot"],[1440,"browser-shot"]] as const){
  if(process.env.VEGA_AUX_WIDTH && Number(process.env.VEGA_AUX_WIDTH)!==width)continue;
  const outcome=await browserFixtureResult(browser,url+"?scenario="+scenario,join(dir,"profile-"+width+"-"+scenario),{width,height:900,timeoutMs:35000,allowFixtureKey:true,...(shot&&{screenshotPath:join(shot,width+"-"+scenario+".png")})});
  assert.equal(outcome,"PASS",width+" "+scenario+": "+outcome);
 }
 assert.equal(stop.mock.callCount(),0,"closing right panes never stops the physical owner browser");
 assert.equal(provider.mock.callCount(),0);
});
