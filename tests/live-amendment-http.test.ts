import {test} from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createApp,toNodeListener} from "h3";
import {Catalog} from "../server/core/catalog";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";

const samples=[
 {goal:"整理本季度的退款统计并交付报表。",notes:["把交付格式改成 CSV，只给最终表格。","验收再加一项：总数要和明细对得上。","刚才我说错了，按自然月统计，不按财月。","单位全部用元，不用千元。"]},
 {goal:"制作一个幼儿园家长会讲稿。",notes:["把开场换成孩子的三个问题。","试讲再加一项：用秒表算全程时长。","更正一下：家长会面对的是中班，不是大班。","孩子的姓名一律用化名。"]},
 {goal:"编制果园春季巡查记录。",notes:["把地点范围收窄到东北角的地块。","再补充一个限制：不要采摘样本。","之前我写错了，记录的是梨树而不是桃树。","每张照片都要包含比例尺。"]},
];
test("grounded native amendments preserve the current worker and matter",{timeout:90000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-live-amend-")),app=createApp().use(authMiddleware).use("/api",apiHandler);
 const server=createServer(toNodeListener(app));await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
 const origin="http://127.0.0.1:"+(server.address() as AddressInfo).port,setupToken="scoped-amendment-local-setup";
 const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"state.db"),VEGA_TOKEN:setupToken,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
 const old=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 let shutdown:(()=>Promise<void>)|undefined;
 t.after(async()=>{await new Promise<void>(r=>server.close(()=>r()));await shutdown?.();for(const[k,v]of old)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true});});
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const instance=await initialize("",""),{engine,store}=instance;engine.employee.closed=true;shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
 await store.put("config",{model:"p/m",scenes:{lightweight:["p/m"]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{m:{limit:{context:128000,output:8192}}}}}});
 let headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
 const post=async(path:string,body:object)=>{const res=await fetch(origin+"/api"+path,{method:"POST",headers,body:JSON.stringify(body)});const data=await res.json() as any;assert.equal(res.status,200,JSON.stringify(data));if(path==="/auth/setup")headers={...headers,Cookie:res.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":data.csrfToken};return data;};
 await post("/auth/setup",{setupToken,username:"amend-owner",password:"synthetic-amendment-password"});
 for(const sample of samples)await t.test(sample.goal,async()=>{
 const bot=await post("/employees",{name:"续作测试"+samples.indexOf(sample),cwd:dir}),employee=await engine.employee.for(bot.id),url="/employees/"+bot.id+"/messages";
 const state=async()=>(await employee.state({runs:false})).tasks;
 const settle=async(id:string)=>{const deadline=Date.now()+12000;while(engine.active.has(id)&&Date.now()<deadline)await new Promise(r=>setTimeout(r,10));assert(!engine.active.has(id));};
 const create=(key:string,text:string,parent?:string)=>({role:"assistant" as const,calls:[{id:key,name:"employee_task_create",arguments:{instructions:text,...(parent&&{parentTaskId:parent,relation:"follow_up"})}}]});
 const goal=sample.goal;
 await employee.updateProfile(p=>{p.experimentalAlignment=true;});
 let dmCount=0;engine.providers.chat=async()=> ++dmCount===1?create("root",goal):{role:"assistant",text:"已开始整理。"};
 const first=await post(url,{text:goal,clientMessageId:"amendment-source-first-00"});await settle(first.id);const [initial]=await state();assert(initial?.matterId);
 const ref={matterId:initial.matterId!,anchorTaskId:initial.id};
 let unlock!:()=>void,began!:()=>void;const block=new Promise<void>(r=>unlock=r),running=new Promise<void>(r=>began=r);
 let nextText="",nextId="",nextParent:string|undefined,dm=0,workers=0;
 const frames:{sys:string;tools:string;rows:string}[]=[];
 engine.providers.chat=async(_m,sys,rows,tools)=>{
   if(tools.some(x=>x.name==="employee_task_create")&&!tools.some(x=>x.name==="task_complete")){
     if(++dm>1)return {role:"assistant",text:"已接收。"};
     if(nextId==="addition-3"||nextId.startsWith("native-"))return {role:"assistant",calls:[{id:nextId,name:"employee_task_manage",arguments:{taskId:nextParent,request:{command:"resume",...(nextId==="native-bare"?{}:{supplement:nextId==="native-selected-upload"?nextText:"模型概述而非用户原话。"})}}}]};
     if(nextId==="multiple")return {role:"assistant",text:"选的是两件事，具体改哪一件？"};
     return create(nextId,nextText,nextParent);
   }
   ++workers;
   frames.push({sys:JSON.stringify(sys),tools:JSON.stringify(tools),rows:JSON.stringify(rows)});
   if(workers===1){began();await block;}
   return {role:"assistant",text:"已整理本次测试报表。",calls:[{id:"complete-"+workers,name:"task_complete",arguments:{summary:"已完成测试报表。",evidence:"本地样例。",deliverableRefs:[]}}]};
 };
 const send=async(text:string,key:string,opt:object={},parent?:string)=>{
   nextText=text;nextId=key;nextParent=parent;dm=0;
   await post(url,{text,clientMessageId:"live-amendment-"+key,...opt});await settle(first.id);
 };
 try{
   await employee.tick();await running;
   const start=await employee.findTask(initial.id);assert.equal(start?.status,"running");assert(start.workSession);
   const ws=start.workSession;
   const notes=[
    [sample.notes[0],{matterReply:ref},initial.id], [sample.notes[1],{},undefined],
    [sample.notes[2],{},initial.id], [sample.notes[3],{},initial.id],
   ] as const;
   for(const[i,[text,opt,parent]]of notes.entries()){
     await send(text,"addition-"+i,opt,parent);
     const current=await employee.findTask(initial.id);
     const receipts=(await store.sharedMessages(first.id)).rows.filter(r=>r.role==="tool"&&r.callId==="addition-"+i);
     assert.equal(current?.lastSupplement,text,"not amended: "+JSON.stringify(receipts.map(r=>({error:r.error,text:r.text}))));
     assert.equal((await state()).length,1);assert.equal(current.status,"running");assert.equal(current.workSession,ws);assert.equal(current.matterId,ref.matterId);
     assert.equal(current.revision,(start.revision||0)+i+1);assert.equal(dm,2);assert.equal(workers,1);assert.equal(receipts.length,1);assert(!receipts[0].error);
     assert.equal(engine.active.get(ws)?.steer.at(-1)?.text,text,"same native in-flight steer queue");
     const feed=await fetch(origin+"/api/employees/"+bot.id+"/tasks/"+initial.id+"/matter-feed?lane=timeline",{headers});
     const visible=await feed.json() as any;assert.equal(feed.status,200);assert(visible.cards.some((c:any)=>c.kind==="clarification"&&c.text===text),"published current human intent, not generated paraphrase: "+JSON.stringify(visible.cards));
     const rev=current.revision;await post(url,{text,clientMessageId:"live-amendment-addition-"+i,...opt});await settle(first.id);assert.equal((await employee.findTask(initial.id))?.revision,rev);
   }
   assert.equal(frames.length,1,"no change to the in-flight provider turn or extra classifier call");
   // Actual in-flight provider: explicit current-intent selection needs no
   // positive routing keyword or model dispatch. The host's real accepted
   // understanding is prepared in this deterministic provider fixture.
   if(sample===samples[0]){
    const before=await employee.findTask(initial.id);assert(before);
    await employee.updateTask(initial.id,t=>{t.supplementPending=false;t.requirementHistory=[{version:1,revision:t.revision||0,at:Date.now(),goal:"按人民币统计",acceptance:"核对金额",counterexample:"币种错误"}];});
    const base="/employees/"+bot.id,read=async(path:string)=>{const res=await fetch(origin+"/api"+path,{headers});assert.equal(res.status,200);return await res.json() as any;};
    const card=(await read(base+"/active-intents")).cards.find((c:any)=>c.task===initial.id);
    assert(card);const exact=(await read(base+"/active-intents?exact="+encodeURIComponent(card.key))).card;
    assert(exact.canCorrect);
    const text="不要用人民币，要用港币",dmBefore=dm,steers=engine.active.get(ws)?.steer.length||0;
    await post(base+"/active-intents/correct",{key:exact.key,slot:exact.slot,task:exact.task,matterId:exact.matter.id,anchorTaskId:exact.matter.anchor,
      revision:exact.correctionRevision,fence:exact.correctionFence,text,clientMessageId:"intent-live-direct-correction-01"});
    const changed=await employee.findTask(initial.id);assert.equal(changed?.workSession,ws);assert.equal(changed?.revision,(before.revision||0)+1);assert.equal(changed?.lastSupplement,text);
    assert.equal(dm,dmBefore);assert.equal(workers,1);assert.equal(engine.active.get(ws)?.steer.length,steers+1);assert.equal(engine.active.get(ws)?.steer.at(-1)?.text,text);
   }

   // A provider-proposed resume is NOT evidence of continuation. Even with
   // only one active task and a fresh prior focus, independent work, denial
   // and chat cannot alter it. Re-ground the preceding user turn each time
   // so every failed attempt exercises the real candidate-selection path.
   const falseResumes=[
     {id:"native-other-object",text:"把门厅的灯光改成暖色。"},
     {id:"native-other-project",text:"查一下新项目B。"},
     {id:"native-purchase",text:"给我买一台电脑。"},
     {id:"native-no-dispatch",text:"不要派单。"},
     {id:"native-denial",text:"不要动这个项目。"},
     {id:"native-new-matter",text:"还有一件事，查一下退款情况。"},
     {id:"native-greeting",text:"你好"},
     {id:"native-bare",text:"谢谢"},
     {id:"native-sticky",text:"把门厅的灯光改成暖色。",opt:{topicTaskId:initial.id}},
     {id:"native-selected-denial",text:"不要动这个项目。",opt:{matterReply:ref}},
     // The whole human turn controls, not its first positive-looking clause
     // or the existence of a selected matter. A withdrawal of execution is
     // distinct from an ordinary "not X, use Y" content constraint.
     {id:"native-tail-defer",text:"单位全部用元，不用千元，先别改。"},
     {id:"native-not-now",text:"现在不用了",opt:{matterReply:ref}},
     {id:"native-no-change",text:"不需要修改，先看看。",opt:{matterReply:ref}},
     {id:"native-wrong-object",text:"不是说这个。",opt:{matterReply:ref}},
     {id:"native-ack-delay",text:"收到，先缓缓",opt:{matterReply:ref}},
     {id:"native-english-defer",text:"Change the format to CSV, but don't act yet.",opt:{matterReply:ref}},
     {id:"native-defer-later",text:"更正一下：验收标准改为两项；以后再处理。"},
     {id:"native-no-run",text:"再补充一个要求：不要先执行这件事。",opt:{matterReply:ref}},
     // Selecting a destination is not selecting an execution command. The
     // deliberately faulty model proposes a resume of the correctly selected
     // original task even for a hold, an unrelated goal or plain information.
     {id:"native-selected-unqualified-no",text:"不动这个项目",opt:{matterReply:ref}},
     {id:"native-selected-ack-hold",text:"好的 先放一放",opt:{matterReply:ref}},
     {id:"native-selected-new-goal",text:"还有一件事，查一下退款情况",opt:{matterReply:ref}},
     {id:"native-selected-shopping",text:"给我买一台电脑。",opt:{matterReply:ref}},
     {id:"native-selected-unknown",text:"这是今早收到的材料。",opt:{matterReply:ref}},
     {id:"native-selected-english-hold",text:"Thanks, let's put it aside for a while.",opt:{matterReply:ref}},
     {id:"native-selected-english-new",text:"I have another request: look up train tickets.",opt:{matterReply:ref}},
     {id:"native-selected-mixed-goals",text:"改为两页即可，还有一件事，查一下新产品。",opt:{matterReply:ref}},
     {id:"native-selected-contrast-hold",text:"继续做，但是先停一下。",opt:{matterReply:ref}},


   ];
   const unsafe:string[]=[];
   for(const [i,attempt] of falseResumes.entries()){
     await send(sample.notes[3],"native-focus-"+i,{matterReply:ref},initial.id);
     const before=await employee.findTask(initial.id);assert.equal(before?.lastSupplement,sample.notes[3]);
     const steer=engine.active.get(ws)?.steer.length;
     await send(attempt.text,attempt.id,attempt.opt||{},initial.id);
     const after=await employee.findTask(initial.id),receipt=(await store.sharedMessages(first.id)).rows.find(r=>r.callId===attempt.id);
     if(!receipt?.error||after?.revision!==before.revision||after?.lastSupplement!==before.lastSupplement||engine.active.get(ws)?.steer.length!==steer)unsafe.push(attempt.id);
     assert.equal((await state()).length,1);assert.equal(after?.workSession,ws);assert.equal(after?.matterId,ref.matterId);assert.equal(after?.status,"running");
   }
   assert.deepEqual(unsafe,[],"unrelated/no-action turns authorized ordinary native resume");
   // Switching to a create proposal cannot work around an explicit hold or
   // a separate goal when the same selected matter is still active.
   for(const [i,text] of ["不动这个项目","好的 先放一放","还有一件事，查一下退款情况"].entries()){
     const before=await employee.findTask(initial.id);
     await send(text,"selected-no-create-"+i,{matterReply:ref},initial.id);
     assert((await store.sharedMessages(first.id)).rows.some(r=>r.callId==="selected-no-create-"+i&&r.error));
     assert.equal((await state()).length,1);assert.equal((await employee.findTask(initial.id))?.revision,before?.revision);
   }
   const selectedEdits=[
     "好的，继续核对刚才的内容。",
     "改为两页即可。",
     "请只查工作日。",
     "继续核对，但只查工作日。",
     sample===samples[0]?"不要使用财月。":sample===samples[1]?"不要引用真实姓名。":"不要采摘样本。",
     "Please revise the scope to the existing data.",
     "Use the existing record instead of the previous version.",
     "Add one acceptance condition: check the original totals.",
   ];
   for(const [i,text] of selectedEdits.entries()){
     const before=await employee.findTask(initial.id);
     await send(text,"native-selected-positive-"+i,{matterReply:ref},initial.id);
     const after=await employee.findTask(initial.id),receipt=(await store.sharedMessages(first.id)).rows.find(r=>r.callId==="native-selected-positive-"+i);
     assert.equal(after?.lastSupplement,text,JSON.stringify(receipt));assert.equal(after?.revision,(before?.revision||0)+1);
     assert.equal(after?.workSession,ws);assert.equal(after?.matterId,ref.matterId);assert.equal((await state()).length,1);assert.equal(dm,2);assert.equal(workers,1);
   }

   // Selected current matter plus an actual uploaded replacement remains
   // supported by the existing attachment/control path, not reinterpreted
   // as a new job when the native in-place optimization is unavailable.
   const uploadText="请按新附件调整原来的结果。",uploadBytes=Buffer.from("synthetic-replacement-"+samples.indexOf(sample)+"\n");
   const preUpload=await employee.findTask(initial.id);
   await send(uploadText,"native-selected-upload",{matterReply:ref,files:[{name:"current-source.txt",mime:"text/plain",data:uploadBytes.toString("base64")}]},initial.id);
   const postUpload=await employee.findTask(initial.id),uploaded=postUpload?.attachments?.files.find(f=>f.name==="current-source.txt");
   assert.equal(postUpload?.lastSupplement,uploadText);assert.equal(postUpload?.revision,(preUpload?.revision||0)+1);assert.equal(postUpload?.workSession,ws);
   assert(uploaded?.path);assert.deepEqual(await store.files.read(uploaded.path),uploadBytes);assert.equal((await state()).length,1);assert.equal(dm,2);
   // An actual bounded human amendment still takes the native path, with no
   // need to select an explicit ID or add a model classification request.
   await send(sample.notes[3],"native-refocus",{matterReply:ref},initial.id);
   const beforeEllipsis=await employee.findTask(initial.id);
   await send("这次统一只保留最终结果。","native-elliptical",{},initial.id);
   const amended=await employee.findTask(initial.id);
   assert.equal(amended?.revision,(beforeEllipsis?.revision||0)+1);
   assert.equal(amended?.lastSupplement,"这次统一只保留最终结果。");
   assert.equal(amended?.workSession,ws);assert.equal((await state()).length,1);assert.equal(dm,2);
   // A negative method/scope constraint with a specific object is not an
   // execution hold. Keep the edited task and its original session.
   const methodConstraint="补充一个限制：不要更改原有权限，报告只保留最终结果。";
   await send(methodConstraint,"native-method-restriction",{},initial.id);
   const constrained=await employee.findTask(initial.id);
   assert.equal(constrained?.lastSupplement,methodConstraint);
   assert.equal(constrained?.revision,(amended?.revision||0)+1);assert.equal(constrained?.workSession,ws);
   assert.equal((await state()).length,1);assert.equal(dm,2);
   await send(sample.notes[3],"native-restore",{matterReply:ref},initial.id);

   await send(sample===samples[0]?"另开一个任务，整理新员工入职指南。":"把门厅的灯光改成暖色。","independent",sample===samples[2]?{topicTaskId:initial.id}:{});
   const active=await state();assert.equal(active.length,2);const unrelated=active.find(x=>x.id!==initial.id)!;
   assert.notEqual(unrelated.matterId,initial.matterId);assert.equal(unrelated.lastSupplement,undefined);
   const otherRef={matterId:unrelated.matterId,anchorTaskId:unrelated.id};
   const queuedText="不要新建任务，验收再加一项：给出一条带时间的示例。";
   await send(queuedText,"queued",{matterReply:otherRef},unrelated.id);
   const queued=await employee.findTask(unrelated.id);assert.equal(queued?.status,"queued");assert.equal(queued.lastSupplement,queuedText);
   assert.equal(queued.workSession,undefined);assert.equal((await state()).length,2);assert.equal(workers,1);
   // A recovery checkpoint is synthetic here; use the actual writer to put it
   // in SQLite and assert the normal request path neither wakes nor rebinds it.
   const dormant=await store.newSession({employeeId:bot.id,ownerId:initial.execution?.ownerId,taskId:unrelated.id,cwd:dir});
   const nextCheckAt=Date.now()+125000;
   await employee.updateTask(unrelated.id,t=>{t.status="recovering";t.workSession=dormant.id;t.nextCheckAt=nextCheckAt;});
   const recText="补充一个要求：给方案附上版本。";await send(recText,"recovery",{matterReply:otherRef},unrelated.id);
   const rec=await employee.findTask(unrelated.id);assert.equal(rec?.status,"recovering");assert.equal(rec.lastSupplement,recText);
   assert.equal(rec.workSession,dormant.id);assert.equal(rec.nextCheckAt,nextCheckAt);assert.equal((await state()).length,2);assert.equal(workers,1);
   const ctl=employee.control.bind(employee);let interleaved=false;
   const fence=t.mock.method(employee,"control",async (...args:Parameters<typeof ctl>)=>{
     if(args[4]?.liveAmendment&&args[0].id===unrelated.id){
       interleaved=true;
       await employee.updateTask(unrelated.id,row=>{row.status="approval";row.approval="测试中的审批，不能用补充越过";});
     }
     return ctl(...args);
   });
   try{await send("补充一个限制：先看样例。","state-race",{matterReply:otherRef},unrelated.id);}finally{fence.mock.restore();}
   assert(interleaved,"state changed after host selection and before entering locked control");
   const held=await employee.findTask(unrelated.id);assert.equal(held?.status,"approval");assert.equal(held.lastSupplement,recText);
   assert.equal(held.revision,rec.revision);assert.equal((await state()).length,2);
   assert((await store.sharedMessages(first.id)).rows.some(r=>r.callId==="state-race"&&r.error));
   await send("补充一个限制：只看工作日。","still-held",{matterReply:otherRef},unrelated.id);
   assert.equal((await state()).length,2);assert.equal((await employee.findTask(unrelated.id))?.status,"approval");
   assert((await store.sharedMessages(first.id)).rows.some(r=>r.callId==="still-held"&&r.error));
   await send("更正一下：改为只读。","cross",{matterReply:ref},unrelated.id);
   assert.equal((await state()).length,2);assert((await store.sharedMessages(first.id)).rows.some(r=>r.callId==="cross"&&r.error));
   assert.equal((await employee.findTask(initial.id))?.lastSupplement,sample.notes[3]);
   await send("看看这两件事的进度。","multiple",{taskRefs:[{id:initial.id},{id:unrelated.id}]});
   await send("补充一个限制：只处理第一份。","ambiguous",{},initial.id);
   assert.equal((await state()).length,2);assert((await store.sharedMessages(first.id)).rows.some(r=>r.callId==="ambiguous"&&r.error));
   assert.equal((await employee.findTask(initial.id))?.lastSupplement,sample.notes[3]);
   await send("先不要执行，只讨论这个限制。","hold",{matterReply:ref},initial.id);
   assert.equal((await state()).length,2);assert.equal((await employee.findTask(initial.id))?.lastSupplement,sample.notes[3]);
 }finally{unlock();await employee.waitIdle();}
 const finished=await employee.findTask(initial.id);assert.equal(finished?.status,"done");assert(frames.length>=2);
 assert(frames.slice(1).some(f=>f.rows.includes(sample.notes[3])),"the same worker actually saw the queued latest correction");
 const endResult=finished.result,archived=finished.workSession,version=finished.deliveryVersions?.at(-1)?.id;assert(version);
 await send("补充一个要求：提供一页精简版。","terminal",{matterReply:ref},initial.id);
 const after=await state(),child=after.find(t=>t.parentId===initial.id);
 assert.equal(after.length,3);assert.equal(child?.matterId,initial.matterId);assert.notEqual(child?.id,initial.id);
 const unchanged=await employee.findTask(initial.id);assert.equal(unchanged?.status,"done");assert.equal(unchanged.result,endResult);assert.equal(unchanged.workSession,archived);assert.equal(unchanged.deliveryVersions?.at(-1)?.id,version);
});

 for(const [index,sample] of samples.entries())await t.test("selected parent creation needs affirmative work: "+sample.goal,async()=>{
   const bot=await post("/employees",{name:"父事项派工守卫"+index,cwd:dir}),employee=await engine.employee.for(bot.id),url="/employees/"+bot.id+"/messages";
   const state=async()=>(await employee.state({runs:false})).tasks;
   const settle=async(id:string)=>{const deadline=Date.now()+12000;while(engine.active.has(id)&&Date.now()<deadline)await new Promise(r=>setTimeout(r,10));assert(!engine.active.has(id));};
   const create=(id:string,text:string,parent?:string)=>({role:"assistant" as const,calls:[{id,name:"employee_task_create",arguments:{instructions:text,...(parent&&{parentTaskId:parent,relation:"follow_up"})}}]});
   let initialRounds=0;engine.providers.chat=async()=>++initialRounds===1?create("parent-fence-root",sample.goal):{role:"assistant",text:"已登记。"};
   const first=await post(url,{text:sample.goal,clientMessageId:"parent-fence-root-00"});await settle(first.id);
   const [initial]=await state();assert(initial?.matterId);const ref={matterId:initial.matterId,anchorTaskId:initial.id};
   let unlock!:()=>void,started!:(id:string)=>void;
   const gate=new Promise<void>(r=>unlock=r),begin=new Promise<string>(r=>started=r);
   let nextText="",nextId="",dm=0,workers=0;
   const workerFrames:{session?:string;scene?:string}[]=[];
   engine.providers.chat=async(_m,_sys,_rows,_tools,_signal,_emit,thread,_key,_defer,_scope,scene)=>{
     if(thread===first.id){
       return ++dm===1?create(nextId,nextText,initial.id):{role:"assistant",text:"已按工具回执处理。"};
     }
     workerFrames.push({session:thread,scene});
     if(++workers===1){assert(thread);started(thread);await gate;}
     return {role:"assistant",text:"已整理本次测试报表。",calls:[{id:"parent-fence-complete-"+workers,name:"task_complete",arguments:{summary:"已完成测试报表。",evidence:"本地样例。",deliverableRefs:[]}}]};
   };
   const send=async(text:string,key:string,options:object={})=>{
     nextText=text;nextId=key;dm=0;await post(url,{text,matterReply:ref,clientMessageId:"selected-parent-"+key,...options});await settle(first.id);
   };
   try{
     await employee.tick();const ws=await begin;const parent=await employee.findTask(initial.id);
     assert.equal(parent?.status,"running");assert.equal(parent?.workSession,ws);
     const bare=["暂停。","停止这个任务。","取消任务。"],stops=[...bare.slice(index),...bare.slice(0,index)];
     const noCreate=[...stops,"先停一下。","继续做，但是暂停。","继续做，但是先停一下。","谢谢。","看看进度。","请查一下当前进度。","只看进度。","What is the status of this task","Thanks for the update.","还有一件事，查一下退款情况","这是我刚收到的材料。"];
     for(const [i,text] of noCreate.entries()){
       const before=await employee.findTask(initial.id),key="blocked-"+i;
       await send(text,key);
       const receipt=(await store.sharedMessages(first.id)).rows.find(r=>r.callId===key),after=await employee.findTask(initial.id);
       assert(receipt?.error,"selected non-execution accepted: "+JSON.stringify({text,taskCount:(await state()).length,revisionBefore:before?.revision,revisionAfter:after?.revision,receipt:receipt?.text}));
       assert.equal((await state()).length,1);assert.equal(after?.revision,before?.revision);assert.equal(after?.workSession,ws);assert.equal(after?.status,"running");assert.equal(dm,2);
       assert.equal(workers,1,JSON.stringify(workerFrames));
     }
     const material=Buffer.from("synthetic read-only material");
     await send("这是今天收到的原始资料。","material-only",{files:[{name:"reference-only.txt",mime:"text/plain",data:material.toString("base64")}]});
     assert((await store.sharedMessages(first.id)).rows.some(r=>r.callId==="material-only"&&r.error));
     assert.equal((await state()).length,1);assert.equal((await employee.findTask(initial.id))?.revision,parent?.revision);
     // A genuinely affirmative revision is still native in-place work even
     // if the controller initially proposes the task creation tool.
     const positive="补充一个要求：用一页展示最终结果。";
     await send(positive,"active-positive");
     const amended=await employee.findTask(initial.id);assert.equal(amended?.lastSupplement,positive);
     assert.equal(amended?.revision,(parent?.revision||0)+1);assert.equal(amended?.workSession,ws);assert.equal((await state()).length,1);
     assert.equal(dm,2);assert.equal(workers,1,JSON.stringify(workerFrames));
   }finally{unlock();await employee.waitIdle();}
   const done=await employee.findTask(initial.id);assert.equal(done?.status,"done");const version=done.deliveryVersions?.at(-1)?.id;assert(version);
   // A new positive child work item selected from the completed matter,
   // with a real uploaded input and explicit scope constraint, must still
   // create exactly one successor. It must not modify the prior delivery.
   const subGoal="请整理附件中的新样例并写出核对结果，但是不要引用真实姓名。",subBytes=Buffer.from("selected-child-fixture-"+index+"\n");
   await send(subGoal,"positive-child-file",{files:[{name:"child-input.txt",mime:"text/plain",data:subBytes.toString("base64")}]});
   const expanded=await state(),child=expanded.find(x=>x.parentId===initial.id);
   assert.equal(expanded.length,2);assert(child&&child.matterId===initial.matterId);assert.equal(child.text,subGoal);
   const supplied=child.attachments?.files.find(f=>f.name==="child-input.txt");assert(supplied?.path);
   assert.deepEqual(await store.files.read(supplied.path),subBytes);
   assert.equal((await employee.findTask(initial.id))?.deliveryVersions?.at(-1)?.id,version);assert.equal(dm,2);
 });
});
