import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createApp,createRouter,toNodeListener} from "h3";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import {Catalog} from "../server/core/catalog";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";
import auth from "../server/middleware/auth";
import api from "../server/routes/api/[...path]";
import eventsGet from "../server/routes/api/events.get";
import eventsPost from "../server/routes/api/events.post";
import {foldChatVersionCards} from "../shared/chat-version-cards";
import {saveDeliveryVersion} from "../server/core/delivery-versions";

test("a repair is private until publication: real authenticated HTTP, SQLite, SSE, gate and controlled model",{timeout:60000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-repair-notices-"));
 const router=createRouter().get("/events",eventsGet).post("/events",eventsPost);
 const server=createServer(toNodeListener(createApp().use(auth).use("/api",router.handler).use("/api",api)));
 await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
 const origin="http://127.0.0.1:"+(server.address() as AddressInfo).port;
 const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"state.db"),VEGA_TOKEN:"local-test-setup",VEGA_PUBLIC_URL:origin,VEGA_WORKSPACE_ROOT:dir,VEGA_CLOUD_ISOLATION:"0"};
 const before=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 let shutdown:(()=>Promise<void>)|undefined;
 const abort=new AbortController();
 t.after(async()=>{abort.abort();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await shutdown?.();for(const[k,v]of Object.entries(before))v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true});});
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const app=await initialize("",""),{engine,store}=app;engine.employee.closed=true;shutdown=createShutdownLifecycle(app,{disabled:true}).closeAll;
 let headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
 const request=async(path:string,body?:Record<string,unknown>,expected=200)=>{
  const resp=await fetch(origin+"/api"+path,{headers,method:body?"POST":"GET",...(body&&{body:JSON.stringify(body)})});
  const data:any=await resp.json();assert.equal(resp.status,expected,JSON.stringify(data).slice(0,250));
  if(path.startsWith("/auth/"))headers={...headers,Cookie:resp.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":data.csrfToken};
  return data;
 };
 const password="synthetic-local-example-password";
 const {user:owner}=await request("/auth/setup",{setupToken:env.VEGA_TOKEN,username:"repair-owner",password});
 const ownerHeaders=headers;await app.auth.add({username:"another-viewer",role:"viewer",password});
 await store.put("config",{model:"p/main",scenes:{lightweight:["p/main"],computer:["p/main"]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{main:{modalities:{input:["text","image"]},limit:{context:128000,output:8192}}}}}});
 const bot=await request("/employees",{name:"查价助手",cwd:dir});
 const employee=await engine.employee.for(bot.id),chat=await employee.chat(owner.id),base="/employees/"+bot.id;
 const file=join(dir,"source.txt"),summary="基础套餐每月 8 元。",body="核对结算资料后，基础套餐按月计费，每月 8 元。";await writeFile(file,body);
 const ticket=await request("/events",{}),res=await fetch(origin+"/api/events?ticket="+ticket.ticket+"&sessions="+chat.id,{headers,signal:abort.signal});assert.equal(res.status,200);
 const stream=res.body!.getReader(),decoder=new TextDecoder(),frames:any[]=[];let pending="";
 const pump=(async()=>{try{for(;;){const v=await stream.read();if(v.done)break;pending+=decoder.decode(v.value,{stream:true});const parts=pending.split("\n\n");pending=parts.pop()!;for(const part of parts)if(part.startsWith("data: "))frames.push(JSON.parse(part.slice(6)));}}catch(e){if(!abort.signal.aborted)throw e;}})();void pump.catch(()=>{});
 const until=async(f:()=>boolean)=>{for(let i=0;i<150&&!f();i++)await new Promise(r=>setTimeout(r,15));assert(f(),"timed out waiting for SSE");};await until(()=>frames.some(x=>x.type==="ready"));
 for(const mode of ["repair","pause","revise"] as const){
  const repaired=mode!=="pause"; let prior:any;
  const id=(await employee.execute("",{action:"add",kind:"todo",text:"查清这份记录中的基础套餐定价",cwd:dir})).value.id as string;
  let turns=0;const beforeFinal:any[]=[],startFrame=frames.length;
  engine.providers.chat=async(model,_sys,_rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
   assert(!/delivery-(review|precheck)/.test(String(scene)));turns++;
   if(turns===1){
    if(mode==="revise"){
     await employee.update(async s=>{
      const t=employee.task(s,id);
      // Seed the previous, actually published result in the same report family;
      // the new run must keep it visible without publishing its private revision.
      prior=(await saveDeliveryVersion(store,bot.id,t,"初版结论：这是基础套餐。","final",undefined,"初版已发布正文。"))!.version;
      await (employee as any).publishFinalDeliveryToChat(chat.id,t,{role:"assistant",delivery:true,deliveryQuality:"full",conclusion:"success",text:"初版结论：这是基础套餐。",deliveryVersion:prior,tasks:[{id,title:t.text,status:"done"}]},false);
     });
    }
    return {role:"assistant",calls:[{id:"fetch",name:"read",arguments:{path:file}}]};
   }
   if(turns>5)throw Error("unexpected extra turn");
   if(turns>=3){
    const page=await request(base+"/chat?limit=100");
    const current=page.messages.filter((r:any)=>r.topicTaskId===id&&r.deliveryVersion);
    if(prior){
     const visible=foldChatVersionCards(current);
     assert.deepEqual(visible.map(r=>r.deliveryVersion.id),[prior.id]);
     assert.match(visible[0].text,/初版结论/);
    }
    beforeFinal.push(...current.filter((r:any)=>r.deliveryVersion.id!==prior?.id));
   }
   const ok=repaired&&turns>=3;
   return {role:"assistant",model:model.selection,text:"",calls:[{id:"submit"+turns,name:"task_complete",arguments:{summary,reportBody:body,evidence:ok?"读到记录中的套餐定价":"读到记录中的套餐定价 main#999999"}}]};
  };
  await employee.update(s=>{employee.task(s,id).status="running";});employee.busy.set(id,{session:"",computer:false});
  await employee.run(employee.task(await employee.state(),id));
  const task=(await employee.findTask(id))!,last=task.deliveryVersions!.at(-1)!;
  const page=await request(base+"/chat?limit=100"),rows=page.messages.filter((r:any)=>r.topicTaskId===id);
  const snapshots=task.deliveryVersions!.filter(v=>v.status==="gaps");
  assert(snapshots.length>0,"retain actual saved gap");const detailPath=base+"/tasks/"+id+"/delivery-versions/"+snapshots[0].id;
  assert.equal((await request(detailPath)).body,body);
  assert.equal(beforeFinal.length,0,"auto-repair must not publish a chat version");
  if(prior){
   assert.equal(prior.revisionFamily,last.revisionFamily);
   assert.deepEqual(task.deliveryVersions!.map(v=>[v.number,v.status]),[[1,"final"],[2,"gaps"],[3,"host_checked"]]);
   assert.equal((await request(base+"/tasks/"+id+"/delivery-versions/"+prior.id)).body,"初版已发布正文。");
  }
  const messages=foldChatVersionCards(rows),rendered=messages.filter((r:any)=>r.deliveryVersion);
  if(repaired){assert.equal(task.status,"done");assert.equal(last.status,"host_checked");assert.equal(turns,3);assert.equal(rendered.length,1);assert.equal(rendered[0].deliveryVersion.id,last.id);}
  else{assert.equal(task.status,"review_paused");assert.equal(task.reviewFailures?.count,3);assert.equal(rendered.length,0);assert.equal(rows.length,1);assert(!rows[0].delivery&&!rows[0].conclusion);assert.doesNotMatch(rows[0].text,/宿主|原稿|修订稿/);}
  const emitted=()=>frames.slice(startFrame).filter(x=>x.type==="message_end"&&x.session===chat.id);
  const expected=prior?2:1;await until(()=>emitted().length>=expected);
  assert.equal(emitted().length,expected,"emit only actual publications or a single ordinary blockage");
  assert.deepEqual(emitted().map(x=>x.messageSeq),Array(expected).fill(rows[0].seq));
  headers={Origin:origin,"Content-Type":"application/json"};await request("/auth/login",{username:"another-viewer",password});await request(detailPath,undefined,404);headers=ownerHeaders;
 }
 abort.abort();await pump;
});

test("legacy same-body publication is immutable even without a host proof",async t=>{
 const {Store}=await import("../server/core/store");const db=await Store.open(":memory:");t.after(()=>db.close());
 const session=await db.newSession({taskId:"task",employeeId:"bot",ownerId:"owner"});
 const task:any={id:"task",owner:{token:"owner"},workSession:session.id,createdAt:1,status:"done",summary:"final"};
 const a=(await saveDeliveryVersion(db,"bot",task,"same","final",undefined,"same"))!;
 task.status="running";const b=(await saveDeliveryVersion(db,"bot",task,"same","gaps",undefined,"same",["missing"]))!;
 assert.notEqual(b.version.id,a.version.id);assert.equal(a.version.status,"final");
});
test("no synthetic reviewing or cached repair card displaces a published version or an actionable question",()=>{
 const v=(id:string,number:number,status:string,more={})=>({role:"assistant",seq:number,topicTaskId:"t",taskNoticeId:"notice"+number,text:id,deliveryVersion:{id,number,status,revisionFamily:"f"},...more});
 const final=v("stable",1,"host_checked",{delivery:true}),draft=v("private",2,"gaps",{progress:true});
 const required={role:"assistant",text:"允许发布吗？",decisionSeq:5,delivery:true,tasks:[{id:"t",status:"approval"}]};
 assert.deepEqual(foldChatVersionCards([draft]),[]);
 assert.deepEqual(foldChatVersionCards([final,draft,required]).map(x=>x.text),["stable","允许发布吗？"]);
 assert.deepEqual(foldChatVersionCards([],{taskById:{t:{id:"t",status:"running",creatorId:"u",deliveryVersions:[{id:"d",number:3,status:"reviewing",revisionFamily:"f"}]}},reviewing:{userId:"u"}}),[]);
});