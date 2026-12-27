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

test("one synthetic owner message dispatches two independent local jobs and renders once in the real App",{
 skip:process.env.VEGA_TEST_CHROME!=="1",timeout:240000,
},async t=>{
 const root=process.cwd(),tmp=join(root,".tmp");await mkdir(tmp,{recursive:true});
 const dir=await mkdtemp(join(tmp,"dm-route-app-"));
 const router=createRouter().get("/events",eventsGet).post("/events",eventsPost).post("/events/subscribe",eventsSubscribe);
 const app=createApp().use(authMiddleware).use("/api",router.handler).use("/api",apiHandler),listener=toNodeListener(app);
 let shutdown:(()=>Promise<void>)|undefined;
 const server=await createServer({configFile:false,root,logLevel:"error",plugins:[vue(),{
 name:"dm-route-h3",configureServer(vite){vite.middlewares.use((req,res,next)=>req.url?.startsWith("/api/")?listener(req,res):next());}
 }],server:{host:"127.0.0.1",port:0,watch:null,fs:{allow:[root,join(root,"..")]}}});
 let previous:Map<string,string|undefined>|undefined;
 t.after(async()=>{
  await server.close();await shutdown?.();if(previous)for(const[k,v]of previous)v===undefined?delete process.env[k]:process.env[k]=v;
  await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
 });
 await server.listen();
 const origin="http://127.0.0.1:"+(server.httpServer!.address() as AddressInfo).port;
 const setupToken="fictional-local-matter-setup-token",password="synthetic-local-matter-browser-password";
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
 const {user:owner}=await post("/auth/setup",{setupToken,username:"matter-owner",password}),ownerHeaders=headers;
 await instance.auth.updateOnboarding(owner.id,"skip",(await instance.auth.onboarding(owner.id))!.revision);
 const bot=await post("/employees",{name:"事项测试 Bot",cwd:dir}),botPath="/employees/"+bot.id,employee=await engine.employee.for(bot.id);

 await store.put("config",{model:"p/m",scenes:{lightweight:["p/m"]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{m:{limit:{context:128000,output:8192}}}}}});
 const request="分别调查 Alpha 和 Beta，各自给出结果。";
 let rounds=0;
 engine.providers.chat=async()=>rounds++?{role:"assistant",text:"已开始处理。"}:{role:"assistant",calls:["Alpha","Beta"].map((requestItem,i)=>({id:"job"+i,name:"employee_task_create",arguments:{instructions:"调查 "+requestItem,requestItem}}))};
 const payload={text:request,clientMessageId:"dm-route-one-bubble-123"};
 const sent=await post(botPath+"/messages",payload);
 await post(botPath+"/messages",payload);
 const until=Date.now()+10000;
 while(Date.now()<until&&(engine.active.has(sent.id)||(await employee.state({runs:false})).tasks.length!==2))await new Promise(r=>setTimeout(r,20));
 const tasks=(await employee.state({runs:false})).tasks;assert.equal(tasks.length,2);
 assert.equal(new Set(tasks.map(t=>t.matterId)).size,2);
 const plans=await store.objects<{items:{id:string;result:{task:string;matter:string}}[]}>("dm-route-manifest-v1:"+sent.id);
 const rows=(await store.sharedMessages(sent.id)).rows;assert.equal(plans.length,1,"a real /messages request must use D1: "+JSON.stringify(rows.filter(m=>m.role==="user").map(m=>Object.keys(m))));
 assert.deepEqual(plans[0].items.map(i=>i.result.task).sort(),tasks.map(t=>t.id).sort());
 const resp=await fetch(origin+"/api"+botPath+"/chat?limit=50",{headers:ownerHeaders});
 assert.equal(resp.status,200);
 const page=await resp.json() as {messages:{role:string;text?:string}[]};
 assert.equal(page.messages.filter(m=>m.role==="user"&&m.text===request).length,1);
 await writeFile(join(dir,"index.html"),'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><output id="result" style="position:fixed;left:-9999px">pending</output><script>window.__route='+JSON.stringify({id:bot.id,password,request}).replace(/</g,"\\u003c")+'</script><script type="module" src="/tests/fixtures/dm-route-app.js"></script>');
 const browser=process.env.VEGA_CHROME_PATH||"chromium",url=origin+"/.tmp/"+basename(dir)+"/index.html";
 const output=await browserFixtureResult(browser,url,join(dir,"profile"),{width:390,height:844,timeoutMs:65000,...(process.env.VEGA_ROUTE_SHOT&&{screenshot:process.env.VEGA_ROUTE_SHOT})});
 assert.equal(output,"PASS");
 assert.equal(rounds,2,"no extra model round needed for the route plan");
 let badRounds=0;
 engine.providers.chat=async()=>badRounds++?{role:"assistant",text:"有一项不明确。"}:{role:"assistant",calls:["Alpha","Gamma"].map((requestItem,i)=>({id:"bad"+i,name:"employee_task_create",arguments:{instructions:"调查 "+requestItem,requestItem}}))};
 await engine.run(sent.id,{role:"user",text:"分别对 Alpha 和 Beta 做检查。",actorId:owner.id});
 assert.equal((await employee.state({runs:false})).tasks.length,2,"invalid item B must prevent A from being dispatched");
 const errors=(await store.sharedMessages(sent.id)).rows.filter(m=>m.role==="tool"&&m.callId?.startsWith("bad")&&m.error);
 assert.equal(errors.length,2);
 // Two different actual quoteSeqs with the same 160-character preview. The
 // public POST must bind the old receipt order independently for each message.
 const alpha=tasks.find(t=>t.text.includes("Alpha"))!,beta=tasks.find(t=>t.text.includes("Beta"))!;
 for(const [t,title] of [[alpha,"Alpha"],[beta,"Beta"]] as const)await employee.updateTask(t.id,v=>{v.title=title;v.status="done";v.finishedAt=Date.now();v.summary=v.result=title+" 旧报价";});
 const common="以下是原来的两个项目，请以后依本条原始顺序定位。".repeat(16);
 const ca={id:alpha.id,title:"Alpha",status:"done"},cb={id:beta.id,title:"Beta",status:"done"};
 const oldA=await store.append(sent.id,{role:"assistant",text:common+"\n1. Alpha 旧价7\n2. Beta 旧价9",tasks:[ca,cb]});
 const oldB=await store.append(sent.id,{role:"assistant",text:common+"\n1. Beta 旧价9\n2. Alpha 旧价7",tasks:[cb,ca]});
 const qA=await store.quote(sent.id,oldA.seq!),qB=await store.quote(sent.id,oldB.seq!);
 assert.equal(qA.text,qB.text);assert.notEqual(qA.routeDigest,qB.routeDigest);
 const quoteRequest="只更新第二项的现价，第一项别动。";
 for(const [i,[old,expected]] of ([[oldA,beta],[oldB,alpha]] as const).entries()){
  let turn=0;
  engine.providers.chat=async(_model,_system,rows)=>{
   if(turn++)return {role:"assistant",text:"已开始续办。"};
   const selected=/\[本轮唯一引用续办对象\][^\n]+?taskId=([^，]+)，matterId=/.exec(rows.map(m=>m.text).join("\n"))?.[1];assert(selected);
   return {role:"assistant",calls:[{id:"quoted"+i,name:"employee_task_create",arguments:{instructions:"重新核实现价",parentTaskId:selected,relation:"follow_up"}}]};
  };
  const request={text:quoteRequest,quoteSeq:old.seq,clientMessageId:"dm-quote-source-duplicate-"+i};
  await post(botPath+"/messages",request);await post(botPath+"/messages",request);
  const until=Date.now()+10000;
  while(Date.now()<until&&(engine.active.has(sent.id)||(await employee.state({runs:false})).tasks.length!==3+i))await new Promise(r=>setTimeout(r,20));
  const after=(await employee.state({runs:false})).tasks;assert.equal(after.length,3+i);
  const child=after.filter(t=>t.parentId===expected.id);assert.equal(child.length,1);assert.equal(child[0].matterId,expected.matterId);
  const human=(await store.sharedMessages(sent.id)).rows.filter(r=>r.role==="user"&&r.text===quoteRequest&&r.quote?.seq===old.seq);
  assert.equal(human.length,1);assert.equal(human[0].quote?.routeDigest,i?qB.routeDigest:qA.routeDigest);assert.equal(turn,2);
 }
 assert.deepEqual(await store.message(sent.id,oldA.seq!),oldA);assert.deepEqual(await store.message(sent.id,oldB.seq!),oldB);
 await writeFile(join(dir,"quote.html"),'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><output id="result" style="position:fixed;left:-9999px">pending</output><script>window.__route='+JSON.stringify({id:bot.id,password,request:quoteRequest,expected:2,quoteTargets:[oldA.seq,oldB.seq]}).replace(/</g,"\\u003c")+'</script><script type="module" src="/tests/fixtures/dm-route-app.js"></script>');
 const quoteOutput=await browserFixtureResult(browser,origin+"/.tmp/"+basename(dir)+"/quote.html",join(dir,"quote-profile"),{width:390,height:844,timeoutMs:65000,...(process.env.VEGA_QUOTE_SHOT&&{screenshot:process.env.VEGA_QUOTE_SHOT})});
 assert.equal(quoteOutput,"PASS");
 // One ordinary natural message, no task picker or explicit reference:
 // renew the current Alpha matter and independently start Delta.
 const beforeMixed=(await employee.state({runs:false})).tasks;
 const prior=beforeMixed.find(t=>t.parentId===alpha.id)!;
 await employee.updateTask(prior.id,t=>{t.title="Alpha latest";t.status="done";t.finishedAt=Date.now();t.summary=t.result="Alpha latest 旧报价";});
 const mixedRequest="继续 Alpha latest 的现价调查；另外调查 Delta 的现价。";
 let mixedRounds=0;
 engine.providers.chat=async()=>mixedRounds++?{role:"assistant",text:"已开始处理两件事。"}:{role:"assistant",calls:[
   {id:"mixed-A",name:"employee_task_create",arguments:{instructions:"继续 Alpha latest 的现价调查",requestItem:"继续 Alpha latest 的现价调查",parentTaskId:prior.id,relation:"follow_up"}},
   {id:"mixed-B",name:"employee_task_create",arguments:{instructions:"另外调查 Delta 的现价",requestItem:"另外调查 Delta 的现价"}}
 ]};
 const mixedPayload={text:mixedRequest,clientMessageId:"mixed-route-local-one-bubble"};
 await post(botPath+"/messages",mixedPayload);await post(botPath+"/messages",mixedPayload);
 const mixedUntil=Date.now()+10000;
 while(Date.now()<mixedUntil&&(engine.active.has(sent.id)||(await employee.state({runs:false})).tasks.length!==6))await new Promise(r=>setTimeout(r,20));
 const afterMixed=(await employee.state({runs:false})).tasks;
 assert.equal(afterMixed.length,6);
 const continued=afterMixed.filter(t=>t.parentId===prior.id),fresh=afterMixed.filter(t=>t.text==="另外调查 Delta 的现价");
 assert.equal(continued.length,1);assert.equal(continued[0].matterId,alpha.matterId);assert.equal(fresh.length,1);assert.notEqual(fresh[0].matterId,alpha.matterId);assert.equal(mixedRounds,2);
 assert.equal((await store.sharedMessages(sent.id)).rows.filter(r=>r.role==="user"&&r.text===mixedRequest).length,1);
 await writeFile(join(dir,"mixed.html"),'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><output id="result" style="position:fixed;left:-9999px">pending</output><script>window.__route='+JSON.stringify({id:bot.id,password,request:mixedRequest}).replace(/</g,"\\u003c")+'</script><script type="module" src="/tests/fixtures/dm-route-app.js"></script>');
 const mixedOutput=await browserFixtureResult(browser,origin+"/.tmp/"+basename(dir)+"/mixed.html",join(dir,"mixed-profile"),{width:390,height:844,timeoutMs:65000,...(process.env.VEGA_MIXED_SHOT&&{screenshot:process.env.VEGA_MIXED_SHOT})});
 assert.equal(mixedOutput,"PASS");
 await store.clearSessionHistory(sent.id);
 assert.deepEqual(await store.objects("dm-route-manifest-v1:"+sent.id),[]);

});
