import assert from "node:assert/strict";
import {createServer} from "node:http";
import {createApp,toNodeListener} from "h3";
import type {AddressInfo} from "node:net";
import {join} from "node:path";
import {writeFile} from "node:fs/promises";
import {Catalog} from "../../server/core/catalog";
import {ChromeBridge} from "../../server/core/chrome-bridge";
import {HeadlessBrowser} from "../../server/core/headless";
import {initialize,createShutdownLifecycle} from "../../server/core/application";
import authMiddleware from "../../server/middleware/auth";
import apiHandler from "../../server/routes/api/[...path]";
import {Tools} from "../../server/core/tools";
import {OPEN} from "../../server/core/dm-route-manifest";
import type {Call} from "../../server/core/store";

export const request="继续 Alpha 的现价调查；另外继续 Beta 的现价调查。";
export const queuedText={disjoint:"继续核对 Gamma 的最新价格。",overlap:"停止 Beta 的续办，不要执行。",unknown:"先停止刚刚第二项，不要执行。",
 attachment:"请参考这个附件继续核对 Gamma。",quote:"继续看之前 Gamma 的记录。",conflict:"继续核对 Gamma，同时停止 Beta 的续办。",global:"Stop all pending tasks.",
 ordinalMixed:"继续核对 Gamma，同时把刚才的第二项改为历史价格。",ordinalOnly:"刚才第二项改为历史价格。",
 ordinalEn:"Change the second task to last year.",implicitConjunction:"继续核对 Gamma 并将第二项改为历史价格。",
 safeThenAttachment:"继续核对 Gamma 的最新价格。",multiple:"继续核对 Gamma 的最新价格。"} as const;
if(["intake-kill","intake-live"].includes(process.argv[2])){
 const dir=process.argv[3], mode=process.argv[4] as keyof typeof queuedText;
 assert(queuedText[mode]);
 const app=createApp().use(authMiddleware).use("/api",apiHandler),server=createServer(toNodeListener(app));
 await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
 const origin="http://127.0.0.1:"+(server.address() as AddressInfo).port;
 const setupToken="local-test-route-intake-setup",password="synthetic-route-intake-password";
 Object.assign(process.env,{DB_TYPE:"sqlite",VEGA_DB:join(dir,"state.db"),VEGA_TOKEN:setupToken,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"});
 Catalog.prototype.modelMetadata=async()=>({data:{},at:Date.now()}) as any;
 ChromeBridge.prototype.start=async()=>{};
 HeadlessBrowser.prototype.start=async()=>{};
 const instance=await initialize("",""),{engine,store}=instance;
 engine.employee.closed=true;
 await store.put("config",{model:"p/m",scenes:{lightweight:["p/m"]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{m:{limit:{context:128000,output:8192}}}}}});
 let headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
 const post=async(path:string,body:object)=>{
  const resp=await fetch(origin+"/api"+path,{method:"POST",headers,body:JSON.stringify(body)}),data=await resp.json() as any;
  assert.equal(resp.status,200,path+" "+JSON.stringify(data).slice(0,240));
  if(path==="/auth/setup")headers={...headers,Cookie:resp.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":data.csrfToken};
  return data;
 };
 const {user}=await post("/auth/setup",{setupToken,username:"route-intake-owner",password});
 const created=await post("/employees",{name:"Route intake fixture",cwd:dir}), employee=await engine.employee.for(created.id),base="/employees/"+created.id;
 const all=async()=>(await employee.state({runs:false})).tasks;
 const idle=async(sid:string)=>{const deadline=Date.now()+10000;while(engine.active.has(sid)&&Date.now()<deadline)await new Promise(r=>setTimeout(r,10));assert(!engine.active.has(sid));};
 const seed=async(name:string)=>{
  const text="调查 "+name+" 官网当前价格";let rounds=0;
  engine.providers.chat=async()=>rounds++?{role:"assistant",text:"已登记。"}:{role:"assistant",calls:[{id:"seed-"+name,name:"employee_task_create",arguments:{instructions:text}}]};
  const {id:sid}=await post(base+"/messages",{text,clientMessageId:"seed-matter-intake-"+name});
  await idle(sid);assert.equal(rounds,2);
  const task=(await all()).find(t=>t.text===text);assert(task?.matterId);
  await employee.updateTask(task.id,t=>{t.title=name;t.status="done";t.finishedAt=Date.now();t.summary=t.result=name+" old price";});
  const receipt=(await store.sharedMessages(sid)).rows.findLast(r=>r.role==="assistant"&&r.text==="已登记。");
  assert(receipt?.seq);
  return {task,sid,ref:{matterId:task.matterId,anchorTaskId:task.id},receipt};
 };
 const A=await seed("Alpha"),B=await seed("Beta"),C=await seed("Gamma");
 const calls:Call[]=[
  {id:"route-intake-A",name:"employee_task_create",arguments:{instructions:"继续 Alpha 的现价调查",requestItem:"继续 Alpha 的现价调查",parentTaskId:A.task.id,relation:"follow_up"}},
  {id:"route-intake-B",name:"employee_task_create",arguments:{instructions:"另外继续 Beta 的现价调查",requestItem:"另外继续 Beta 的现价调查",parentTaskId:B.task.id,relation:"follow_up"}}
 ];
 let sawA!:()=>void,releaseB!:()=>void;
 const committed=new Promise<void>(resolve=>sawA=resolve),holdB=new Promise<void>(resolve=>releaseB=resolve);
 const original=Tools.prototype.execute;
 Tools.prototype.execute=async function(c,...rest){
  if(c.id===calls[1].id)await holdB;
  const out=await original.call(this,c,...rest);
  if(c.id===calls[0].id&&!out.error&&out.value?.id)sawA();
  return out;
 };
 let rounds=0;engine.providers.chat=async()=>rounds++?{role:"assistant",text:"已登记。"}:{role:"assistant",calls};
 await post(base+"/messages",{text:request,clientMessageId:"route-intake-original-0001"});
 await Promise.race([committed,new Promise<void>((_,reject)=>setTimeout(()=>reject(Error("A not dispatched")),10000))]);
 const before=await all();assert.equal(before.length,4);assert.equal(before.filter(t=>t.parentId===A.task.id).length,1);
 assert.equal(before.filter(t=>t.parentId===B.task.id).length,0);
 const [open]=await store.objects<{sid:string;batch:number}>(OPEN);assert(open?.sid===A.sid);
 const target=["disjoint","attachment","conflict","global","ordinalMixed","ordinalOnly","ordinalEn","implicitConjunction","safeThenAttachment","multiple"].includes(mode)?C:mode==="overlap"?B:undefined,clientMessageId="post-commit-intake-"+mode;
 // A real prior assistant message from Gamma's actual HTTP turn, not
 // a manufactured task identity. Unclassified quotation is intentionally
 // not treated as a disjoint scope grant by the intake fence.
 const quoteSource=C.receipt;
 const incoming={text:queuedText[mode],clientMessageId,...(target&&{matterReply:target.ref}),
  ...(mode==="attachment"&&{files:[{name:"synthetic.txt",mime:"text/plain",data:Buffer.from("local attachment fixture bytes").toString("base64")}]}),
  ...(mode==="quote"&&{quoteSeq:quoteSource!.seq})};
 await post(base+"/messages",incoming);
 await post(base+"/messages",incoming); // exact HTTP retry before crash
 if(mode==="multiple"||mode==="safeThenAttachment"){
  const second=mode==="multiple"?{text:queuedText.unknown,clientMessageId:clientMessageId+"-second"}:
   {text:queuedText.attachment,clientMessageId:clientMessageId+"-second",matterReply:C.ref,
    files:[{name:"synthetic.txt",mime:"text/plain",data:Buffer.from("local attachment fixture bytes").toString("base64")}]};
  await post(base+"/messages",second);await post(base+"/messages",second);
 }
 const wrong=await fetch(origin+"/api"+base+"/messages",{method:"POST",headers,body:JSON.stringify({...incoming,text:"Different content must not replace the acknowledged source."})});
 assert.notEqual(wrong.status,200,"same client ID cannot replace the accepted event");
 assert.equal(rounds,1,"no new model request while the original B tool was not entered");
 assert(engine.active.has(A.sid),"original plan is suspended between its two genuine tool calls");
 const stored=await store.clientMessage(A.sid,user.id,clientMessageId);
 const info={employee:created.id,sid:A.sid,actor:user.id,A:A.task.id,B:B.task.id,C:C.task.id,clientMessageId,storedBefore:!!stored,open,quoteSeq:quoteSource?.seq};
 await writeFile(join(dir,"intake-ids.json"),JSON.stringify(info));
 if(process.argv[2]==="intake-kill")process.kill(process.pid,"SIGKILL");
 else{
  releaseB();await idle(A.sid);
  const tasks=await all(),rows=(await store.sharedMessages(A.sid)).rows;
  assert.equal(tasks.filter(t=>t.parentId===A.task.id).length,1);
  assert.equal(tasks.filter(t=>t.parentId===B.task.id).length,mode==="disjoint"?1:0);
  assert.equal(rows.filter(r=>r.role==="user"&&r.clientMessageId===clientMessageId).length,1);
  assert.equal(rows.filter(r=>r.role==="tool"&&r.callId===calls[0].id&&!r.error).length,1);
  assert.equal(rounds,2,"ordinary active input receives its usual next turn, not a new recovery round");
  assert.equal((await store.objects("dm-route-intake-v1")).length,0);
  await new Promise<void>(r=>server.close(()=>r()));await createShutdownLifecycle(instance,{disabled:true}).closeAll();
  process.exit(0);
 }
}
