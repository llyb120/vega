import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdir,mkdtemp,writeFile,rm} from "node:fs/promises";
import {join,basename} from "node:path";
import {createApp,toNodeListener} from "h3";
import type {AddressInfo} from "node:net";
import vue from "@vitejs/plugin-vue";
import {createServer} from "vite";
import {Catalog} from "../server/core/catalog";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import {browserFixtureResult} from "./browser-fixture-result";

test("real App intent tab reads scoped P1 matter pages through H3, supports legacy, read-only and revocation",{
 skip:process.env.VEGA_TEST_CHROME!=="1",timeout:240000,
},async t=>{
 const root=process.cwd(),tmp=join(root,".tmp");await mkdir(tmp,{recursive:true});
 const dir=await mkdtemp(join(tmp,"matter-intent-app-"));
 const app=createApp().use(authMiddleware).use("/api",apiHandler),listener=toNodeListener(app);
 let revoke:(()=>Promise<void>)|undefined,shutdown:(()=>Promise<void>)|undefined;
 const server=await createServer({configFile:false,root,logLevel:"error",plugins:[vue(),{
  name:"real-matter-api",configureServer(vite){
   vite.middlewares.use((req,res,next)=>{
    if(req.url?.startsWith("/api/")){listener(req,res);return;}
    if(req.url==="/__matter_fixture_revoke"&&req.method==="POST"){
     void (async()=>{try{assert(revoke);await revoke();res.writeHead(204);res.end()}catch(e){res.writeHead(500);res.end(String(e))}})();return;
    }
    next();
   });
  },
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
 await employee.updateProfile(p=>{p.experimentalAlignment=true;});
 const member=await instance.auth.add({username:"matter-member",role:"operator",password});
 const viewer=await instance.auth.add({username:"matter-viewer",role:"viewer",password});
 await post(botPath+"/sharing",{userId:member.id,access:"use"});await post(botPath+"/sharing",{userId:viewer.id,access:"read"});
 for(const u of [member,viewer]){
  headers={Origin:origin,"Content-Type":"application/json"};
  await post("/auth/login",{username:u.username,password});
  await instance.auth.updateOnboarding(u.id,"skip",(await instance.auth.onboarding(u.id))!.revision);
 }
 headers=ownerHeaders;
 const rootGoal="实际早期验收要求",currentGoal="真实当前模型额度核查",otherGoal="另一个独立事项目标",oldGoal="已被修订的旧意图";
 const pendingQuestion="企业额度是否需要纳入";const privateMarker="SYNTHETIC_OWNER_ONLY_MATTER_MARKER";
 const title="核对平台套餐与模型额度",now=Date.now();
 const version=(goal:string,revision=0,v=1,more={})=>({goal,acceptance:"逐项核对当前数据",counterexample:"只看旧缓存",version:v,revision,at:now+v,...more});
 const add=async(name:string,text:string)=>(await employee.execute("",{action:"add",kind:"todo",title:name,text})).value.id as string;
 const a=await add(title,"原始需求");
 await employee.updateTask(a,task=>{task.status="done";task.finishedAt=task.createdAt+30;task.revision=1;task.requirementHistory=[version(oldGoal,0,1,{at:task.createdAt+10}),version(rootGoal,1,2,{at:task.createdAt+20,change:"以真实早期要求为准"})];});
 await new Promise(r=>setTimeout(r,3));
 const retry=async()=>(await employee.control({action:"redispatch",id:a,confirmed:true},undefined,true,undefined,{source:"ui_control",actorId:owner.id})).id as string;
 for(let i=0;i<28;i++){
  const id=await retry();
  await employee.updateTask(id,task=>{task.title="早期执行 "+(i+1);task.status="done";task.finishedAt=task.createdAt+1;});
 }
 const currentTask=await retry();
 await employee.updateTask(currentTask,task=>{
  task.title="查当前模型额度";task.status="running";task.revision=1;
  task.requirementHistory=[version(oldGoal,0,1,{at:task.createdAt+10}),version(currentGoal,1,2,{at:task.createdAt+20,change:"只核对当前官网版本"})];
  task.progress=[{at:task.createdAt+200,text:"取得真实模型目录，正在核对额度"}];
 });
 const waiting=await retry();
 await employee.updateTask(waiting,task=>{
  task.title="企业额度确认";task.status="waiting";task.revision=1;
  task.requirementHistory=[version(privateMarker,1,1,{question:pendingQuestion,at:task.createdAt+50})];
  task.deliveryVersions=[{id:"test-private-draft",ownerOnly:owner.id,status:"draft",number:1,at:now,chars:25} as any];
  task.partialReport={kind:"draft",text:privateMarker};
 });
 const other=await add(title,"完全独立的需求");
 await employee.updateTask(other,task=>{task.status="done";task.finishedAt=task.createdAt+20;task.hadApprovedPartial=true;task.requirementHistory=[version(otherGoal,0,1,{at:task.createdAt+10}),{goal:"SYNTHETIC_MALFORMED_LATEST"} as any];});
 const legacyId="fixture-legacy-matter-singleton";
 const legacy={id:legacyId,employeeId:bot.id,creatorId:owner.id,title:"历史独立记录",text:"旧要求",status:"done",profile:"lightweight",cwd:dir,owner:{token:"",name:""},createdAt:now-500,plan:[],progress:[]};
 await store.putEmployeeTask(bot.id,legacyId,false,legacy.createdAt,JSON.stringify(legacy));
 const matterId=(await employee.findTask(a))!.matterId!,otherMatter=(await employee.findTask(other))!.matterId!;
 assert.equal((await employee.findTask(currentTask))!.matterId,matterId);
 assert.notEqual(otherMatter,matterId);
 const route=botPath+"/tasks/"+encodeURIComponent(currentTask)+"/matter";
 const first=await fetch(origin+"/api"+route,{headers:ownerHeaders}),page=await first.json() as any;
 assert.equal(first.status,200);assert.equal(page.tasks.length,30);assert.equal(page.hasMore,true);
 // Registered root must be on the second true host page; all fixture executions
 // were created through the actual task lifecycle, not a fabricated UI projection.
 const second=await fetch(origin+"/api"+route+"?before="+encodeURIComponent(page.nextBefore),{headers:ownerHeaders});
 assert.equal(second.status,200);assert.equal((await second.json() as any).tasks[0].id,a);
 const before=(await store.all("SELECT id,data FROM objects WHERE kind=? ORDER BY id","matter:"+bot.id));
 const fixture={botId:bot.id,currentTask,matterId,otherMatter,legacyId,currentGoal,rootGoal,otherGoal,oldGoal,pendingQuestion,privateMarker,password};
 revoke=async()=>{headers=ownerHeaders;await post(botPath+"/sharing",{userId:member.id,access:"revoked"});};
 await writeFile(join(dir,"index.html"),'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><output id="result" style="position:fixed;left:-9999px">pending</output><script>window.__matterFixture='+JSON.stringify(fixture).replace(/</g,"\\u003c")+'</script><script type="module" src="/tests/matter-intent-app.browser-fixture.js"></script>');
 const browser=process.env.VEGA_CHROME_PATH||"chromium",url=origin+"/.tmp/"+basename(dir)+"/index.html";
 const shotDir=process.env.VEGA_MATTER_SCREENSHOTS;
 if(shotDir)await mkdir(shotDir,{recursive:true});
 for(const [width,scenario] of [[320,"owner"],[390,"owner"],[1280,"owner"],[390,"readonly"],[390,"revoke"]] as const){
  const output=await browserFixtureResult(browser,url+"?scenario="+scenario,join(dir,"profile-"+width+"-"+scenario),{width,height:900,timeoutMs:50000,...(shotDir&&{screenshot:join(shotDir,width+"-"+scenario+".png")})});
  assert.equal(output,"PASS",width+" "+scenario+": "+output);
 }
 assert.deepEqual(await store.all("SELECT id,data FROM objects WHERE kind=? ORDER BY id","matter:"+bot.id),before,"Intent viewing must not mutate matter registry");
 assert.equal((await employee.findTask(legacyId))!.matterId,undefined,"old singleton must remain unregistered");
});
