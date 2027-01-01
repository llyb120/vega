import {test} from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdtemp,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createApp,toNodeListener} from "h3";
import {Catalog} from "../server/core/catalog";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import {buildHostProofSummary} from "../server/core/host-proof";
import {saveDeliveryVersion,readDeliveryVersion} from "../server/core/delivery-versions";
import {partialDigest} from "../server/core/partial-delivery";
import {Redactor} from "../server/core/util";
import type {Message} from "../server/core/store";
import {attachDynamic,dynamicAnchor} from "../server/core/prompt";

const prefix="\n[当前任务索引] ", suffix="\n不要对 done 任务使用 resume；追问结果优先 employee_task_inspect，仅当确属同一任务的后续延伸时才用 parentTaskId 建链，独立新需求或原任务已删除后请省略 parentTaskId 直接新建独立任务。\n";
const directory=(active:object[])=>prefix+JSON.stringify({active,recentDone:[],other:[]})+suffix;
const oldRows=(i:number)=>Array.from({length:10},(_,j)=>({
 id:"item-"+j,title:"任务"+j,status:j===0&&i%2?"waiting":"running",result:"交付仍待核对。",excerpt:"已确认的范围。".repeat(15),
 hostAcceptance:{kind:"host_partial",semantic:"not_performed",requiredCount:14,counts:{unknown:14},facts:Array.from({length:14},(_,k)=>({
 label:"可在任务详情核对的独立事实。".repeat(5),id:"fact-"+j+"-"+k,state:"unknown"})),omittedCount:2,digest:"sample-"+j},
}));

test("DM directory references only surviving host data: stable prefix, permissions and unchanged human/tool rows",()=>{
 const row=(seq:number):Message=>({seq,at:seq,role:"user",text:"讨论记录 "+seq});
 const rows=[row(1),row(2),row(3),row(4)];
 const saved=new Map<string,Message[]>();
 for(const [i,r] of rows.entries()){
  const values=oldRows(i);values[2].hostAcceptance.facts[0].label="新的证据 "+i; // equal counts, deliberately stale digest
  saved.set(dynamicAnchor(r,i),[{role:"user",runtime:"dynamic",text:directory(values)+"\n轮次="+i},
  {role:"user",runtime:"dynamic",name:"principles",text:"原则变更 "+i},
  {role:"user",runtime:"dynamic",name:"memoryHash",text:"当前记忆 "+i}]);}
 const project=(messages:Message[],snapshot:Map<string,Message[]>,dm:boolean)=>attachDynamic(messages,"",snapshot,"",undefined,{},undefined,undefined,undefined,"","",undefined,dm);
 const full=project(rows,new Map(saved),false),compact=project(rows,new Map(saved),true);
 assert(JSON.stringify(compact).length<JSON.stringify(full).length/3);
 for(const r of rows)assert(compact.includes(r));
 for(const r of full.filter(m=>m.name==="principles"))assert(compact.includes(r));
 for(let i=0;i<rows.length;i++)assert(compact.some(r=>r.text?.includes("当前记忆 "+i)));
 assert.deepEqual(compact.slice(0,-3),project(rows.slice(0,-1),new Map(saved),true));
 const last=compact.findLast(r=>r.text?.includes(prefix))!.text!;
 const index=JSON.parse(last.split(prefix)[1].split("\n")[0]).active;
 assert.equal(index[0].status,"waiting");assert.equal(index[0].unchanged,undefined);assert.equal(index[1].unchanged,true);assert.equal(index[2].unchanged,undefined);
 const rebuilt=project(rows.slice(-1),new Map(saved),true).find(r=>r.text?.includes(prefix))!.text!;
 assert(!rebuilt.includes('"unchanged":true'));assert(rebuilt.includes('"unknown":14'));assert(rebuilt.includes("not_performed"));
 const input=row(9);input.text=directory(oldRows(0));
 const call:Message={role:"assistant",calls:[{id:"c",name:"read",arguments:{path:"example"}}]},receipt:Message={role:"tool",callId:"c",name:"read",text:input.text};
 const untouched=project([input,call,receipt],new Map(),true);assert.deepEqual(untouched,[input,call,receipt]);
});

test("upgraded long private thread: authorized H3 POST to persisted response, real wire request and single accepted dispatch", {timeout:60000}, async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-dm-directory-"));
 const app=createApp().use(authMiddleware).use("/api",apiHandler);
 const server=createServer(toNodeListener(app));await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
 const address=server.address();assert(address&&typeof address!=="string");const origin="http://127.0.0.1:"+address.port;
 type Body={messages:any[];tools?:any[];model:string;reasoning_effort?:string};const bodies:Body[]=[];
 let dispatch=false;
 const model=createServer(async(req,res)=>{
  const chunks=[];for await(const c of req)chunks.push(c);
  if(req.method==="GET"){res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify({data:[]}));return;}
  const body=JSON.parse(Buffer.concat(chunks).toString()) as Body;bodies.push(body);
  const delta=dispatch?(dispatch=false,{tool_calls:[{index:0,id:"create-one",type:"function",function:{name:"employee_task_create",
    arguments:JSON.stringify({instructions:"只核对这个新目录的页数，不改内容。",replyOnSuccess:"我只核对页数，不改内容。"})}}]}):{content:"保留前面的范围。"};
  res.writeHead(200,{"Content-Type":"text/event-stream"});
  res.end("data: "+JSON.stringify({choices:[{index:0,delta,finish_reason:"tool_calls" in delta?"tool_calls":"stop"}]})+"\n\ndata: [DONE]\n\n");
 });
 await new Promise<void>(r=>model.listen(0,"127.0.0.1",r));const ma=model.address();assert(ma&&typeof ma!=="string");
 const setupToken="local-directory-fixture-setup-token";
 const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"state.db"),VEGA_TOKEN:setupToken,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
 const before=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]])); Object.assign(process.env,env); t.after(()=>{for(const [k,v] of Object.entries(before))if(v===undefined)delete process.env[k];else process.env[k]=v;});
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
 t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const instance=await initialize("","");instance.engine.employee.closed=true;
 t.after(async()=>{await createShutdownLifecycle(instance,{disabled:true}).closeAll();model.closeAllConnections();server.closeAllConnections();await Promise.all([new Promise(r=>model.close(r)),new Promise(r=>server.close(r))]);await rm(dir,{recursive:true,force:true});});
 const {engine,store}=instance;
 const sku="kimi-k3.2-flash-eco",selection="p/"+sku+"/variant/low";
 await store.put("config",{model:selection,contextMode:"acp",scenes:{lightweight:[selection]},provider:{p:{api:"openai-completions",baseURL:"http://127.0.0.1:"+ma.port+"/v1",models:{[sku]:{reasoning:true,variants:{low:{reasoningEffort:"low"}},limit:{context:1000000,output:8192}}}}}});
 let headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
 const post=async(path:string,body:object)=>{
  const r=await fetch(origin+"/api"+path,{method:"POST",headers,body:JSON.stringify(body)}),data=await r.json() as any;
  assert.equal(r.status,200,JSON.stringify(data));
  if(path==="/auth/setup")headers={...headers,Cookie:r.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":data.csrfToken};
  return data;
 };
 const {user}=await post("/auth/setup",{setupToken,username:"directory-owner",password:"synthetic-directory-browser-password"});
 const bot=await post("/employees",{name:"索引测试 Bot",cwd:dir}),employee=await engine.employee.for(bot.id);
 const dm=await employee.chat(user.id);const snapshots:Record<string,Message[]>={};
 let raw=0;let latest="";
 for(let i=0;i<12;i++){
  const m=await store.append(dm.id,{role:"user",actorId:user.id,text:i===0?"历史决定：不要改原文。":"历史对话 "+i});
  latest=directory(oldRows(i))+"本轮宿主状态 "+i;
  snapshots[dynamicAnchor(m,i)]=[{role:"user",runtime:"dynamic",text:latest}];raw+=Buffer.byteLength(latest);
  await store.append(dm.id,{role:"assistant",text:"这一轮的记录 "+i+"；"+"已有对话记录。".repeat(32)});
 }
 await store.saveDynamicPrompts(dm.id,{snapshots,latest});
 const postMessage=async(text:string,id:string)=>{
  const sent=await post("/employees/"+bot.id+"/messages",{text,clientMessageId:id});
  assert.equal(sent.id,dm.id);
  const end=Date.now()+30000;while(engine.active.has(dm.id)&&Date.now()<end)await new Promise(r=>setTimeout(r,10));
  assert(!engine.active.has(dm.id),"the real DM must settle");
  const r=await fetch(origin+"/api/employees/"+bot.id+"/chat?limit=50",{headers});
  assert.equal(r.status,200);return (await r.json() as {messages:Message[]}).messages;
 };
 const first=await postMessage("我刚才说的范围不变。","directory-short-reply-01");
 const wire=Buffer.byteLength(JSON.stringify(bodies.at(-1)));
 console.log("DM_DIRECTORY_WIRE",JSON.stringify({legacyDirectoryBytes:raw,requestBytes:bodies.map(b=>Buffer.byteLength(JSON.stringify(b))),toolSchemas:bodies.map(b=>b.tools?.length||0),requests:bodies.length}));
 assert.equal(bodies.length,1,"no pre-reply ACP summary request for obsolete generated directories");
 assert.equal(bodies[0].model,sku); assert.equal(bodies[0].reasoning_effort,"low");
 assert(wire<raw/2,"full provider JSON must cost less than half the old directories alone");
 assert(JSON.stringify(bodies[0]).includes("历史决定：不要改原文。"));
 assert(first.some(m=>m.role==="assistant"&&m.text==="保留前面的范围。"));
 assert.equal((await store.dynamicPrompts(dm.id))!.snapshots[Object.keys(snapshots)[0]][0].text,snapshots[Object.keys(snapshots)[0]][0].text,"legacy snapshots were not rewritten");
 dispatch=true;const second=await postMessage("请独立查一个新目录的页数，别改内容。","directory-create-once-02");
 assert.equal(bodies.length,2,"accepted dispatch replies without a second model call");
 assert.equal(second.filter(m=>m.role==="assistant"&&m.text==="我只核对页数，不改内容。").length,1);
 const jobs=(await employee.state({runs:false})).tasks;assert.equal(jobs.length,1);
 // Generate an actual host acceptance and publish its version through the real
 // verifier/store. The third HTTP post must obtain its index via the normal
 // engine path, not via the manually seeded legacy snapshots above.
 const job=jobs[0],work=await store.newSession({taskId:job.id,employeeId:bot.id,ownerId:user.id,asyncCoordinator:true,cwd:dir});
 await employee.updateTask(job.id,t=>{t.workSession=work.id;t.status="done";t.finishedAt=Date.now();t.summary="已核对。";});
 const proofs=[];
 for(let i=0;i<6;i++){
  const call={id:"receipt"+i,name:"read",arguments:{path:"/synthetic/dir-"+i+".txt"}};
  await store.append(work.id,{role:"assistant",calls:[call]});
  const rec=await store.append(work.id,{role:"tool",name:"read",callId:call.id,text:"synthetic snapshot: "+i+" pages"});
  proofs.push({ref:"main#"+rec.seq,tool:"read",ok:true,result:rec.text!});
 }
 const task=await employee.findTask(job.id);assert(task);
 const body="本地核对各目录页数。";
 const proof=await buildHostProofSummary(store,work,task,{disposition:"host_checked",bodyDigest:partialDigest(body),
   sources:[{session:work,rows:await store.messages(work.id),after:0}],proofs},new Redactor(),new AbortController().signal);
 assert(proof?.acceptance.facts.length);
 let version="";
 await employee.updateTask(job.id,async live=>{const v=await saveDeliveryVersion(store,bot.id,live,body,"host_checked",undefined,body,undefined,false,undefined,undefined,undefined,proof);
  assert(v);version=v.version.id;live.hostAcceptance=proof.acceptance;});
 await postMessage("再聊个别的话题。","directory-after-real-delivery");
 assert.equal(bodies.length,3);
 const lastBody=bodies.at(-1)!,projected=lastBody.messages.map(r=>typeof r.content==="string"?r.content:"").join("\n");
 const lines=projected.split(prefix).slice(1).map(x=>JSON.parse(x.split("\n")[0]));
 const ambient=lines.at(-1).recentDone.find((x:any)=>x.id===job.id);
 assert(ambient?.hostAcceptance);assert.equal(ambient.hostAcceptance.factDetails,proof.acceptance.facts.length);
 assert.equal(ambient.hostAcceptance.semantic,"not_performed");assert.equal(ambient.hostAcceptance.facts,undefined);
 const source=Object.values((await store.dynamicPrompts(dm.id))!.snapshots).flat().findLast(m=>m.text?.includes(proof.acceptance.digest));
 assert(source?.text?.startsWith(prefix),"the actual private routing directory is the first host block");
 assert(source?.text?.includes(proof.acceptance.facts[0].id),"the original host snapshot remains complete");
 const frozen=await readDeliveryVersion(store,bot.id,(await employee.findTask(job.id))!,version);
 assert(frozen && "hostAcceptance" in frozen,"expected a version detail, not a download");
 assert.deepEqual(frozen.hostAcceptance?.facts,proof.acceptance.facts);
 // Explicitly selected tasks retain their full scoped evidence.
 const focusPost=await post("/employees/"+bot.id+"/messages",{text:"只解释原核对结果。",clientMessageId:"directory-focused-proof",taskRefs:[{id:job.id,title:"原核对",status:"done"}]});
 assert.equal(focusPost.id,dm.id);
 const end=Date.now()+25000;while(engine.active.has(dm.id)&&Date.now()<end)await new Promise(r=>setTimeout(r,10));
 assert(JSON.stringify(bodies.at(-1)).includes(proof.acceptance.facts[0].id),"focused task still carries its complete evidence");

});
