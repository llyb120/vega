import {test} from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createApp,toNodeListener,eventHandler,setHeader} from "h3";
import sharp from "sharp";
import {browserFixtureResult} from "./browser-fixture-result";
import {Catalog} from "../server/core/catalog";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import {Tools} from "../server/core/tools";
import {sceneAvailable,uiPolishPrimaryModel,resolveUiPolishModel,UI_POLISH_MODEL_MISSING,type Model} from "../server/core/config";
import {frozenSystemVersion,FROZEN_SYSTEM_VERSION} from "../server/core/prompt";
import {agentPhases} from "../web/src/agent-phases.js";
const sleep=(n:number)=>new Promise(r=>setTimeout(r,n));
const call=(id:string,name:string,args:any)=>({index:0,id,type:"function",function:{name,arguments:JSON.stringify(args)}});
const respond=(res:any,delta:any)=>{
 res.setHeader("content-type","text/event-stream");
 res.end("data: "+JSON.stringify({choices:[{index:0,delta,finish_reason:delta.tool_calls?"tool_calls":"stop"}]})+"\n\ndata: [DONE]\n\n");
};
test("real H3 UI specialist routes actual vision models, preserves frozen permissions and exposes honest receipts", {timeout:120000}, async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-ui-route-"));
 const css=join(dir,"card.css"),screenshot=join(dir,"fixture.png");await writeFile(css,".card { border-radius: 12px; }\n");
 await sharp({create:{width:32,height:32,channels:3,background:"#204080"}}).png().toFile(screenshot);
 let mode="explicit",tag="",intent="",mainN=0,phaseN=0,chatN=0; const records:any[]=[]; const errors:any[]=[];
 let reconfigureBeforeDelegate: (()=>Promise<unknown>)|undefined;
 const provider=createServer(async(req,res)=>{
  try{
   if(req.method==="GET" && req.url?.endsWith("/models")){
    records.push({tag,kind:"catalog",url:req.url});
    res.setHeader("content-type","application/json");res.end(JSON.stringify({data:[
      {id:"light",supported_endpoints:["/chat/completions"],input_modalities:mode==="dynamic-light"?["text","image"]:["text"],context_length:128000,max_output_tokens:8192},
      {id:"main",supported_endpoints:["/chat/completions"],input_modalities:mode==="dynamic-light"?["text"]:["text","image"],context_length:128000,max_output_tokens:8192}
    ]}));return;
   }
   const chunks=[];for await(const c of req)chunks.push(c);
   const q=JSON.parse(Buffer.concat(chunks).toString());const defs:any[]=(q.tools||[]).map((d:any)=>d.function||d);const names=defs.map((d:any)=>d.name),messages=q.messages||[];
   const system=messages.filter((r:any)=>r.role==="system"||r.role==="developer").map((r:any)=>typeof r.content==="string"?r.content:JSON.stringify(r.content)).join("\n");
   const transcript=JSON.stringify(messages);
   const phase=names.includes("ui_inspect_styles")?"ui":names.includes("browser_tabs")&&!names.includes("task_complete")?"browser":names.includes("task_complete")?"main":names.includes("employee_task_create")?"chat":"other";
   const n=phase==="main"?++mainN:phase==="chat"?++chatN:phase==="ui"||phase==="browser"?++phaseN:1;
   records.push({tag,kind:phase,n,model:q.model,names,delegate:defs.find((d:any)=>d.name==="delegate"),system});
   if(phase==="chat"){
    if(n===1)respond(res,{tool_calls:[call("dispatch-"+tag,"employee_task_create",{instructions:intent,workKind:"general"})]});
    else respond(res,{content:"已登记合成事项。"});return;
   }
   if(phase==="ui"){
    if(n===1)respond(res,{tool_calls:[call("actual-css-"+tag,"read",{path:css})]});
    else if(n===2) respond(res,{tool_calls:[call("actual-pixel-"+tag,"ui_sample_pixels",{image:screenshot,points:[{x:10,y:10}]})]});
    else respond(res,{content:"已读取合成 card.css，圆角为12px，并对提供的截图实际取样；未在实时网页执行视觉复验。"});return;
   }
   if(phase==="browser"){
    respond(res,{content:"浏览器阶段实际获派；没有网页操作，未做现场核验。"});return;
   }
   if(phase==="main"){
    if(n===1){
     if(mode==="ordinary"){respond(res,{tool_calls:[call("direct-source","read",{path:css,_workKind:"general"})]});return;}
     if(mode==="revoked") await reconfigureBeforeDelegate?.();
     const scene=mode==="browser"?"computer":mode==="coding"?"coding":"ui_polish";
     respond(res,{tool_calls:[mode==="legacy-name"?call("delegate-"+tag,"ui_polish_agent",{task:"按旧提示名称调用"}):call("delegate-"+tag,"delegate",{scene,task:"本合成任务仅核查范围与专家路由",scope:"synthetic"})]});return;
    }
    if(["explicit","static-fallback","browser-fallback","dynamic","dynamic-light"].includes(mode) && !transcript.includes("圆角为12px")){
     respond(res,{content:"等待原UI专家回执。"});return;
    }
    if(mode==="browser"&&!transcript.includes("浏览器阶段实际获派")){
     respond(res,{content:"等待原浏览器专家回执。"});return;
    }
    if(["missing","text-ui","text-ui-browser","unverified","frozen","revoked"].includes(mode)){
     if(mode==="revoked"&&!transcript.includes("UI 视觉精调需要支持图片")){respond(res,{content:"等待原专家的准确失败回执。"});return;}
     respond(res,{tool_calls:[call("ask-"+tag,"task_ask_user",{question:mode==="frozen"?"当前专家工具表已冻结，是否在新的执行会话处理？":"需要先配置可核实支持图片的模型才可继续视觉验证，是否已完成配置？"})]});return;
    }
    if(n<=4&&mode!=="ordinary"){
     // Read-only synthetic source verification; never claim visual completion.
     respond(res,{tool_calls:[call("main-css-"+tag,"read",{path:css,_workKind:"general"})]});return;
    }
    respond(res,{tool_calls:[call("done-"+tag,"task_complete",{summary:"合成任务已核对 card.css 圆角定义为12px；本轮不是视觉验收。",evidence:"实际读取 card.css 源文件回执，未做现场视觉检查。"})]});return;
   }
   respond(res,{content:"合成 fixture 只处理真实任务入口。"});
  }catch(e){errors.push(String(e));res.statusCode=500;res.end("fixture error");}
 });
 const app=createApp().use("/fixture-page",eventHandler(e=>{setHeader(e,"content-type","text/html");return '<!doctype html><style>body{margin:0;background:#204080;color:white}.card{border-radius:12px;margin:40px}</style><output id="result" style="position:fixed;left:-9999px">PASS</output><div class="card">合成卡片</div>';})).use(authMiddleware).use("/api",apiHandler),server=createServer(toNodeListener(app));
 for(const s of [server,provider])await new Promise<void>(r=>s.listen(0,"127.0.0.1",r));
 const origin="http://127.0.0.1:"+(server.address() as AddressInfo).port,baseURL="http://127.0.0.1:"+(provider.address() as AddressInfo).port+"/v1",setupToken="fixture-setup-token";
 const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"state.db"),VEGA_TOKEN:setupToken,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"},previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 let shutdown:(()=>Promise<void>)|undefined;
 t.after(async()=>{for(const s of [server,provider]){s.closeAllConnections();await new Promise<void>(r=>s.close(()=>r()));}await shutdown?.();for(const[k,v] of previous)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true,maxRetries:4,retryDelay:50});});
 if(process.env.VEGA_UI_POLISH_RENDER_CHROME){
  const result=await browserFixtureResult(process.env.VEGA_UI_POLISH_RENDER_CHROME,origin+"/fixture-page",join(dir,"browser-profile"),{width:390,height:600,timeoutMs:25000,screenshot});
  assert.equal(result,"PASS");console.log("REAL_RENDERED_SCREENSHOT",await sharp(screenshot).metadata().then(m=>({width:m.width,height:m.height})));
 }
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const instance=await initialize("",""),{store,engine}=instance;engine.employee.closed=true;shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
 let headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
 const request=async(path:string,body?:object)=>{
  const res=await fetch(origin+"/api"+path,{method:body?"POST":"GET",headers,...(body&&{body:JSON.stringify(body)})}),data=await res.json() as any;
  assert.equal(res.status,200,path+JSON.stringify(data).slice(0,450));
  if(path==="/auth/setup") headers={...headers,Cookie:res.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":data.csrfToken};
  return data;
 };
 const {user:owner}=await request("/auth/setup",{setupToken,username:"routing-owner",password:"synthetic-routing-password"});
 const setup=async(which:string)=>{
  const basic={limit:{context:128000,output:8192},modalities:{input:["text"]}},vision={limit:{context:128000,output:8192},modalities:{input:["text","image"]}};
  const cfg:any={model:"p/light",scenes:{lightweight:["p/light"],scheduler_main:["p/main"],...(["explicit","browser","coding","ordinary","legacy-name","frozen","revoked"].includes(which)?{computer:["p/browser"],ui_polish:["p/vision"]}:which==="browser-fallback"?{computer:["p/browser"]}:which==="text-ui"?{ui_polish:["p/vision"]}:which==="text-ui-browser"?{ui_polish:["p/vision"],computer:["p/browser"]}:which==="unverified"?{ui_polish:["p/no-such-model"]}:{})},
    provider:{p:{api:"openai-completions",baseURL:baseURL+"/"+which,models:["dynamic","dynamic-light"].includes(which)?{}:{light:basic,main:which==="static-fallback"?vision:basic,browser:which==="text-ui-browser"?basic:vision,vision:["text-ui","text-ui-browser"].includes(which)?basic:vision}}}};
  await store.put("config",cfg);
  return cfg;
 };
 const configurations:any[]=[];
 for(const which of ["explicit","static-fallback","browser-fallback","browser","coding","ordinary","legacy-name","missing","text-ui","text-ui-browser","unverified","dynamic","dynamic-light","frozen","revoked"]){
  mode=tag=which;intent=which==="ordinary"?"读取合成配置文本 ordinary，仅核对字面内容，不需要视觉或网页。":"核查合成卡片视觉样式（"+which+"），仅检查 card.css，明确限制不得外部访问。";mainN=phaseN=chatN=0;
  await setup(which);
  reconfigureBeforeDelegate=which==="revoked"?()=>setup("missing"):undefined;
  const cfg=await engine.configForUser(owner.id),resolved=await engine.catalog.resolve(cfg,"p/main");
  console.log("CONFIG",tag,JSON.stringify({staticAvailable:sceneAvailable(cfg,"ui_polish"),staticPrimary:uiPolishPrimaryModel(cfg)||null,resolvedSupportsImages:resolved.supportsImages}));
  configurations.push({tag,staticAvailable:sceneAvailable(cfg,"ui_polish"),resolvedSupportsImages:resolved.supportsImages});
  const bot=await request("/employees",{name:"Synthetic routing "+which,cwd:dir}),ep="/employees/"+bot.id,emp=await engine.employee.for(bot.id);
  await request(ep+"/messages",{text:intent,clientMessageId:"routing-message-"+which+"-00000000"});
  let task:any;
  for(let i=0;i<300;i++){const st=await emp.state({runs:false});task=st.tasks.find(x=>x.text.includes(which));if(task&&!engine.active.size)break;await sleep(20);}
  assert(task,"actual H3 message must create task: "+which);
  if(which==="frozen"){
   const archived=await store.newSession({employeeId:bot.id,ownerId:owner.id,taskId:task.id,cwd:dir,scene:"lightweight",model:"p/main",
     asyncCoordinator:true,codingAdvisersV1:true,codingDesignV2:true,modelTextV1:true,advisorRolesFrozen:[],phaseToolsFrozen:[],frozenSystem:"旧提示直接调用 ui_polish_agent",frozenSystemVersion:FROZEN_SYSTEM_VERSION,frozenPrefixLayout:1});
   await store.append(archived.id,{role:"user",text:"合成旧会话原始历史保留"});
   await emp.update((s:any)=>{emp.task(s,task.id).workSession=archived.id;});
  }
  await emp.update((s:any)=>{emp.task(s,task.id).status="running";});emp.busy.set(task.id,{session:"",computer:false});
  await emp.run(emp.task(await emp.state(),task.id));
  const result=await emp.findTask(task.id),sid=result?.workSession;assert(sid,"actual worker session "+which);
  const session=await store.session(sid),complete=await request("/sessions/"+sid);
  const ownRecords=records.filter(r=>r.tag===which);
  const main=ownRecords.find(r=>r.kind==="main"); assert(main,"actual model-facing main wire "+which);
  const ui=ownRecords.find(r=>r.kind==="ui"),browser=ownRecords.find(r=>r.kind==="browser");
  const phases=agentPhases(complete.messages).map((p:any)=>({name:p.name,status:p.status,phaseSession:p.phaseSession,executor:p.executor,verificationStatus:p.verificationStatus}));
  const receipts=complete.messages.filter((m:any)=>m.name==="delegate"||m.name==="ui_polish_agent"||m.phaseWork).map((m:any)=>({role:m.role,name:m.name,phase:m.phaseWork?.phase?.name,error:m.error,text:m.text?.slice(0,400)}));
  console.log("RESULT",which,JSON.stringify({taskStatus:result?.status,async:session.asyncCoordinator,frozen:session.phaseToolsFrozen,mainModel:main.model,delegate:main.delegate?{description:main.delegate.description,scenes:main.delegate.parameters?.properties?.scene?.enum}:null,system:{directCoding:main.system.includes("编码与只读源码复核均由主控"),pureVisual:main.system.includes('直接委派 delegate(scene="ui_polish")，无需规划器和验证器'),modernDetailed:main.system.includes("页面外观、样式/CSS、布局间距、配色字体、遮挡溢出"),staleDirect:/调用 (?:browser_agent|ui_polish_agent)/.test(main.system)},ui:ui&&{model:ui.model,tools:ui.names.filter((n:string)=>n.startsWith("ui_"))},browser:browser&&{model:browser.model,tools:browser.names.filter((n:string)=>n.startsWith("ui_"))},agentSessions:complete.agentSessions.map((a:any)=>({role:a.phaseRole,status:a.phaseStatus})),phases,receipts}));
  assert(session.asyncCoordinator===true);
  if(["explicit","static-fallback","browser-fallback","dynamic","dynamic-light"].includes(which)){
   assert(main.delegate?.parameters?.properties?.scene?.enum?.includes("ui_polish"),"real UI delegate offered");
   assert(ui?.names.includes("ui_inspect_styles")&&ui.names.includes("ui_visual_diff")&&ui.names.includes("ui_capture_element"),"real specialist offered actual UI tools");
   assert(complete.agentSessions.some((a:any)=>a.phaseRole==="ui_polish_agent"),"real published record contains exact stage role");
   assert(phases.some((a:any)=>a.name==="ui_polish_agent"),"actual web phase projection contains UI specialist");
   assert.equal(ui?.model,which==="static-fallback"||which==="dynamic"?"main":which==="dynamic-light"?"light":which==="browser-fallback"?"browser":"vision");
   assert.match(main.delegate.description,/ui_polish.*CSS.*视觉复验/);
   const stage=complete.agentSessions.find((a:any)=>a.phaseRole==="ui_polish_agent");
   const phaseRows=await store.messages(stage.id);
   const pixel=phaseRows.find(m=>m.role==="tool"&&m.name==="ui_sample_pixels");
   assert(pixel&&!pixel.error,"actual UI specialist must execute host image sampling; "+JSON.stringify(pixel));
   assert.match(pixel.text||"",/#204080|32,64,128|\[32,64,128/);
   console.log("PIXEL_PROOF",which,pixel.text?.slice(0,500));
   assert.equal(result?.status,"done");
   if(which==="dynamic")assert(resolved.supportsImages&&!sceneAvailable(cfg,"ui_polish"),"actual catalog-only supported model is the repaired path");
   if(which==="dynamic-light")assert(!resolved.supportsImages&&!sceneAvailable(cfg,"ui_polish"),"actual dynamic light fallback, not main, supplies images");
  }
  if(which==="browser")assert(browser&&!browser.names.includes("ui_inspect_styles"),"ordinary browser narrower tool set");
  if(which==="legacy-name"){
   assert(!/调用 (?:browser_agent|ui_polish_agent)/.test(main.system)&&!main.names.includes("ui_polish_agent"));
   assert(receipts.some((r:any)=>r.name==="ui_polish_agent"&&r.error&&r.text.includes('delegate(scene="ui_polish")')&&r.text.includes("本步未执行")));
   assert(!ui);
  }
  if(which==="coding")assert(!main.delegate?.parameters?.properties?.scene?.enum?.includes("coding")&&!main.names.includes("code_agent"),"main model coding remains direct");
  if(which==="ordinary"){assert(!ui&&!browser&&!complete.agentSessions.length&&mainN===2&&result?.status==="done","ordinary source read must not incur extra model round or expert");}
  assert(!/调用 (?:browser_agent|ui_polish_agent)/.test(main.system),"actual modern prompt must not instruct unavailable old names");
  assert(main.system.includes("页面外观、样式/CSS、布局间距、配色字体、遮挡溢出"));
  if(["missing","text-ui","text-ui-browser","unverified","frozen"].includes(which)){
   assert(!main.delegate?.parameters?.properties?.scene?.enum?.includes("ui_polish"),"no image capability or original frozen permission must not expose UI");
   assert(!ui);
   assert(receipts.some((r:any)=>r.error&&r.text.includes(which==="frozen"?"工具表已冻结":which==="unverified"?"图片能力无法完全核实":"支持图片的模型")));
   if(which==="frozen"){assert.equal(session.frozenSystemVersion,frozenSystemVersion(session));assert(complete.messages.some((m:any)=>m.role==="user"&&m.text==="合成旧会话原始历史保留"));}
   if(which==="missing"){
    await setup("explicit");
    const current=await store.session(sid),c=await engine.config(current);const tools=await Tools.create(engine,current,c,new AbortController().signal,()=>{});
    const defs=await tools.definitions();
    const notice=await tools.availabilityRule();console.log("FROZEN_AFTER_CONFIGURATION",JSON.stringify({frozen:current.phaseToolsFrozen,delegate:defs.find((d:any)=>d.name==="delegate"),notice}));
    assert(!defs.find(d=>d.name==="delegate")&&notice.includes("当前会话不增加工具"));
   }
  }
  if(which==="revoked"){
   assert(main.delegate?.parameters?.properties?.scene?.enum?.includes("ui_polish"));
   assert(!ui&&!complete.agentSessions.some((a:any)=>a.phaseRole==="ui_polish_agent"),"configuration removed between offer and delegate must not start visual expert");
   assert(receipts.some((r:any)=>r.text.includes("支持图片的模型")),"actual runtime refusal must explain model capability");
  }
 }
 await setup("explicit");
 const cfg=await engine.configForUser(owner.id);
 const forbidden=await store.newSession({ownerId:owner.id,scene:"lightweight",cwd:dir,readOnly:true,asyncCoordinator:true,taskId:"readonly-fixture"});
 const toolset=await Tools.create(engine,forbidden,cfg,new AbortController().signal,()=>{});
 assert(!(await toolset.definitions()).some(d=>d.name==="delegate"||d.name==="ui_polish_agent"),"read-only must not gain a UI write specialist");
 assert.deepEqual(errors,[]);
});
test("only configured scope is considered for resolved vision and modern prefix version is targeted",async()=>{
 const cfg={model:"p/light",scenes:{scheduler_main:["p/text"],lightweight:["user:p/vision"]},provider:{}} as any;
 const attempts:string[]=[];
 const got=await resolveUiPolishModel(cfg,async id=>{attempts.push(id);return {selection:id,supportsImages:id==="user:p/vision"} as Model;},undefined,{selection:"other/vision",supportsImages:true} as Model);
 assert.deepEqual(attempts,["p/text","user:p/vision"]);
 assert.equal(got.model?.selection,"user:p/vision");
 const mismatched=await resolveUiPolishModel(cfg,async()=>({selection:"other/vision",supportsImages:true} as Model));
 assert.equal(mismatched.model,undefined);assert.equal(mismatched.unresolved,true);
 const ordinary={id:"fixture",taskId:"t",asyncCoordinator:true} as any;
 assert.equal(frozenSystemVersion(ordinary),13);
 assert.equal(frozenSystemVersion({...ordinary,phaseRole:"ui_polish_agent"}),FROZEN_SYSTEM_VERSION);
 assert.equal(frozenSystemVersion({...ordinary,taskId:undefined}),FROZEN_SYSTEM_VERSION);
 assert.equal(frozenSystemVersion({...ordinary,readOnly:true}),FROZEN_SYSTEM_VERSION);
 assert.equal(frozenSystemVersion({...ordinary,novaChecks:["git diff --check"]}),FROZEN_SYSTEM_VERSION);
});
