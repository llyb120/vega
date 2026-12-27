import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm,writeFile,readFile,cp} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {start} from "./fixtures/dm-route-crash";
import {input,prefix,seedQuoteFixture} from "./fixtures/dm-quote";
import {spawnSync} from "node:child_process";
import {OPEN} from "../server/core/dm-route-manifest";
import type {Message} from "../server/core/store";

async function fixture(t:import("node:test").TestContext){
 const dir=await mkdtemp(join(tmpdir(),"vega-quote-route-"));t.after(()=>rm(dir,{force:true,recursive:true}));
 const f=await seedQuoteFixture(dir);t.after(()=>f.stop());return f;
}

test("a multi-item quote cannot grant mutation of an unrelated most-recent delivery",async t=>{
 const f=await fixture(t);let rounds=0;
 f.engine.providers.chat=async()=>rounds++?{role:"assistant",text:"已收到。"}:{role:"assistant",calls:[{id:"wrong",name:"employee_task_create",arguments:{instructions:"重新调查 Gamma 的现价",parentTaskId:f.C.id,relation:"follow_up"}}]};
 await f.engine.run(f.dm.id,{role:"user",actorId:"owner",text:input,quote:f.quotes[0]});
 const tasks=(await f.bot.state({runs:false})).tasks;
 assert.equal(tasks.length,3,"the unrelated newest delivery must not become the selected matter");
 const row=(await f.store.sharedMessages(f.dm.id)).rows.find(r=>r.role==="tool"&&r.callId==="wrong");assert(row?.error);
});

test("the same narrow ordinal request follows the exact quoted order without moving other matters",async t=>{
 const f=await fixture(t);const oldR1=await f.store.message(f.dm.id,f.R1.seq!),oldR2=await f.store.message(f.dm.id,f.R2.seq!);
 // Force the correctly selected ordinal during diagnosis. The follow-up must
 // inherit only its referenced matter, not silently create a new matter.
 for(const [i,expected] of [f.B,f.A].entries()){
  let rounds=0;const captured:Message[][]=[];
  f.engine.providers.chat=async(_model,_system,rows)=>{
    captured.push(rows);
    if(rounds++)return {role:"assistant",text:"已开始。"};
    // Use only the host's exact quote target supplied to this model turn, not
    // the expected task from the assertion below or the truncated preview.
    const prompt=rows.map(r=>r.text).join("\n"),selected=/\[本轮唯一引用续办对象\][^\n]+?taskId=([^，]+)，matterId=/.exec(prompt)?.[1];
    assert(selected,"host must reveal exact ordered target in this turn");
    return {role:"assistant",calls:[{id:"ord"+i,name:"employee_task_create",arguments:{instructions:"重新查询第二项现价，必须以新证据为准",parentTaskId:selected,relation:"follow_up",workKind:"general"}}]};
  };
  await f.engine.run(f.dm.id,{role:"user",actorId:"owner",text:input,quote:f.quotes[i]});
  const children=(await f.bot.state({runs:false})).tasks.filter(t=>t.parentId===expected.id&&!f.keyed.some(k=>k.id===t.id));
  assert.equal(children.length,1,"one child of the selected target");
  assert.equal(children[0].matterId,expected.matterId,"follow-up must remain in the selected matter");
  assert.equal(children[0].dmQuotedTarget?.target,expected.id);assert.equal(rounds,2,"normal DM dispatch needs no new model call");
  const label=i?"Alpha":"Beta",price=i?11:23,fresh=label+" CURRENT_PRICE="+price,path=join(f.dir,"fresh-"+label+".txt");await writeFile(path,fresh+"\n");
  const task=children[0];let workerPrompt="",workerRounds=0;
  f.engine.providers.chat=async(_m,_s,rows)=>{
    if(workerRounds++===0){workerPrompt=rows.map(r=>r.text||"").join("\n");return {role:"assistant",calls:[{id:"fresh",name:"read",arguments:{path}}]};}
    const receipt=rows.findLast(r=>r.role==="tool"&&r.callId==="fresh");assert(receipt&&!receipt.error&&receipt.text?.includes(fresh),JSON.stringify(receipt));
    return {role:"assistant",calls:[{id:"complete-new",name:"task_complete",arguments:{summary:receipt.text!.match(/(?:Alpha|Beta) CURRENT_PRICE=\d+/)![0],evidence:fresh,deliverableRefs:[]}}]};
  };
  await f.bot.updateTask(task.id,t=>{t.status="running";});f.bot.busy.set(task.id,{computer:false,session:""});
  try{await f.bot.run((await f.bot.findTask(task.id))!);}finally{f.bot.busy.delete(task.id);}
  const done=await f.bot.findTask(task.id);assert.equal(done?.status,"done",done?.result);assert.match(done!.result,new RegExp(fresh));
  assert.match(workerPrompt,/引用.*仅定位|引用旧消息仅用于定位/);assert(!workerPrompt.includes(prefix),"worker must not receive the full cross-item old quote");
  assert(!workerPrompt.includes(i?"Beta 旧价9":"Alpha 旧价7"),"unselected old quote facts must not be injected");
  const workRows=await f.store.messages(done!.workSession!);assert(workRows.some(r=>r.role==="tool"&&r.callId==="fresh"&&!r.error&&r.text?.includes(fresh)));assert.equal(workerRounds,2);
 }
 assert.deepEqual(await f.store.message(f.dm.id,f.R1.seq!),oldR1);assert.deepEqual(await f.store.message(f.dm.id,f.R2.seq!),oldR2);
 assert.equal((await f.bot.state({runs:false})).tasks.length,5);
});


test("changing the target revision or the order after submission cannot redirect a quote",async t=>{
 for(const kind of ["revision","order","ambiguous","mismatched prose order","foreign actor"]){
  const f=await fixture(t);let rounds=0;
  if(kind==="order"||kind==="mismatched prose order"){
    const row=await f.store.message(f.dm.id,f.R1.seq!);assert(row?.tasks);row.tasks.reverse();
    await f.store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify(row),f.dm.id,f.R1.seq);
    const refreshed=await f.store.quote(f.dm.id,f.R1.seq!);
    assert.equal(refreshed.text,f.quotes[0].text,"same preview cannot certify same order");
    if(kind==="mismatched prose order")f.quotes[0]=refreshed;
  }
  if(kind==="foreign actor")await f.bot.updateTask(f.B.id,t=>{t.creatorId="a-different-user";});
  f.engine.providers.chat=async()=>{
    if(rounds++)return {role:"assistant",text:"请核对这项。"};
    if(kind==="revision")await f.bot.updateTask(f.B.id,t=>{t.revision=(t.revision||0)+1;});
    return {role:"assistant",calls:[{id:"stale",name:"employee_task_create",arguments:{instructions:"更新现价",parentTaskId:f.B.id,relation:"follow_up"}}]};
  };
  await f.engine.run(f.dm.id,{role:"user",actorId:"owner",text:kind==="ambiguous"?"更新第一项和第二项的现价。":input,quote:f.quotes[0]});
  assert.equal((await f.bot.state({runs:false})).tasks.length,3,kind+" cannot create any child");
  assert((await f.store.sharedMessages(f.dm.id)).rows.some(r=>r.role==="tool"&&r.callId==="stale"&&r.error));
 }
});


test("durable selected quote resumes only when unentered, reconciles a committed follow-up, and declines stale fences",async t=>{
 for(const mode of ["before","after"]){
  const dir=await mkdtemp(join(tmpdir(),"vega-quote-kill-"));t.after(()=>rm(dir,{force:true,recursive:true}));
  const child=spawnSync(process.execPath,["--import","tsx","tests/fixtures/dm-quote-crash.ts",mode,dir],{encoding:"utf8",timeout:30000});
  assert.equal(child.signal,"SIGKILL",child.stderr);
  const [eid,dm,target,matter]=JSON.parse(await readFile(join(dir,"ids.json"),"utf8"));
  const copy=await mkdtemp(join(tmpdir(),"vega-quote-stale-"));t.after(()=>rm(copy,{force:true,recursive:true}));
  if(mode==="before"){
    await cp(dir,copy,{recursive:true});const stale=await start(join(copy,"state.db"));
    try{
      const bot=await stale.engine.employee.for(eid);await bot.updateTask(target,t=>{t.revision=(t.revision||0)+1;});
      await stale.engine.restoreDmRoutes();await stale.engine.restoreDmRoutes();
      assert.equal((await bot.state({runs:false})).tasks.length,3,"changed target must not recover a quote enqueue");
    }finally{await stale.stop();}
  }
  const f=await start(join(dir,"state.db"));
  try{
    const bot=await f.engine.employee.for(eid),before=(await bot.state({runs:false})).tasks;
    const [open]=await f.store.objects(OPEN);assert(open,"durable plan saved before entering the selected continuation");
    assert.equal(before.length,mode==="before"?3:4);
    await Promise.all([f.engine.restoreDmRoutes(),f.engine.restoreDmRoutes()]);await f.engine.restoreDmRoutes();
    const after=(await bot.state({runs:false})).tasks;assert.equal(after.length,4);
    const c=after.filter(t=>t.parentId===target);assert.equal(c.length,1);assert.equal(c[0].matterId,matter);
    if(mode==="after")assert(before.some(t=>t.id===c[0].id),"already committed child is never repeated");
    const rows=(await f.store.sharedMessages(dm)).rows;
    assert.equal(rows.filter(r=>r.role==="user"&&r.text===input).length,1);
    assert.equal(rows.filter(r=>r.role==="tool"&&r.callId==="crash-target"&&!r.error).length,1);
  }finally{await f.stop();}
 }
});


test("a new human message does not fork a second active continuation from the same old receipt",async t=>{
 const f=await fixture(t);
 for(let i=0;i<2;i++){
  let rounds=0;
  f.engine.providers.chat=async()=>rounds++?{role:"assistant",text:"已收到。"}:{role:"assistant",calls:[{id:"active"+i,name:"employee_task_create",arguments:{instructions:"更新现价",parentTaskId:f.B.id,relation:"follow_up"}}]};
  await f.engine.run(f.dm.id,{role:"user",actorId:"owner",text:input,quote:f.quotes[0]});
  const all=(await f.bot.state({runs:false})).tasks;
  assert.equal(all.length,4,"one active continuation per selected matter, no speculative fork");
 }
 assert((await f.store.sharedMessages(f.dm.id)).rows.some(r=>r.role==="tool"&&r.callId==="active1"&&r.error));
});


test("common visible enumeration and explicit single immediate target are proven in real local routing",async t=>{
 const normal="1. Alpha 价格7\n2. Beta 价格9";
 const cases:[string,string,string,boolean][]=[
   ["Chinese matching","一、Alpha 价格7\n二、Beta 价格9",input,true],
   ["Chinese conflict","一、Beta 价格9\n二、Alpha 价格7",input,false],
   ["fullwidth parentheses matching","（1）Alpha 价格7\n（2）Beta 价格9",input,true],
   ["fullwidth parentheses conflict","（1）Beta 价格9\n（2）Alpha 价格7",input,false],
   ["fullwidth digit matching","１．Alpha 价格7\n２．Beta 价格9",input,true],
   ["fullwidth digit conflict","１．Beta 价格9\n２．Alpha 价格7",input,false],
   ["markdown matching","> **1.** Alpha 价格7\n> **2.** Beta 价格9",input,true],
   ["markdown conflict","- **一、** Beta 价格9\n- **二、** Alpha 价格7",input,false],
   ["question labels matching","第1题：Alpha 价格7\n第2题：Beta 价格9",input,true],
   ["question labels conflict","第1题：Beta 价格9\n第2题：Alpha 价格7",input,false],
   ["project table matching","|项目|价格|\n|---|---|\n|Alpha|7|\n|Beta|9|",input,true],
   ["project table conflict","|项目|价格|\n|---|---|\n|Beta|9|\n|Alpha|7|",input,false],
   ["nonproject table","|指标|数值|\n|---|---|\n|11|涨幅|\n|23|折扣|",input,true],
   ["exact identifier matching","1. Alpha_1 价格7\n2. Beta 价格9",input,true],
   ["normalized identifier conflict","1. Alpha1 价格7\n2. Beta 价格9",input,false],
   ["unknown explicit letter list","A. Beta 价格9\nB. Alpha 价格7",input,false],
   ["inline explicit order","本次 一、Beta 价格9；二、Alpha 价格7",input,false],
   ["plain explanation with decimals","本周数据仅作历史参考。价格：1.5元；日期：2026-12-27。",input,true],
   ["same-item two fields",normal,"只更新第二项的现价和折扣。",true],
   ["same-item two fields with 及",normal,"只更新第二项的现价及折扣。",true],
   ["two objects 和",normal,"只更新第二项和 Alpha 的现价。",false],
   ["two objects 与",normal,"只更新第二项与 Alpha 的现价。",false],
   ["object conjunction outside quote",normal,"只更新第二项和 Gamma 的现价。",false],
   ["same item pronoun",normal,"只更新第二项及其折扣。",true],
   ["postpone",normal,"只更新第二项的现价（暂不执行）。",false],
   ["delayed action",normal,"只更新第二项的现价（明早再执行）。",false],
   ["question without punctuation",normal,"只更新第二项的现价可以吗。",false],
   ["confirm only",normal,"请只确认第二项的现价。",false],
 ];
 for(const [label,prose,request,expected] of cases)await t.test(label,async t=>{
   const f=await fixture(t),cards=[{id:f.A.id,title:label.includes("identifier")?"Alpha_1":"Alpha",status:"done"},{id:f.B.id,title:"Beta",status:"done"}];
   const receipt=await f.store.append(f.dm.id,{role:"assistant",text:prose,tasks:cards});
   const quote=await f.store.quote(f.dm.id,receipt.seq!);let rounds=0;let selected:string|undefined;
   f.engine.providers.chat=async(_m,_s,rows)=>{
     if(rounds++)return {role:"assistant",text:"已收到。"};
     selected=/\[本轮唯一引用续办对象\][^\n]+?taskId=([^，]+)，matterId=/.exec(rows.map(r=>r.text).join("\n"))?.[1];
     // Even if the model ignores an unresolved hint and proposes Beta, the
     // host must not produce a new task or an executable manifest.
     return {role:"assistant",calls:[{id:"format",name:"employee_task_create",arguments:{instructions:"查当前价格",relation:"follow_up",parentTaskId:selected||f.B.id}}]};
   };
   await f.engine.run(f.dm.id,{role:"user",actorId:"owner",text:request,quote});
   const tasks=(await f.bot.state({runs:false})).tasks;
   const rows=(await f.store.sharedMessages(f.dm.id)).rows;
   const plans=await f.store.objects<{items:{intent:string;result?:{task:string;matter:string}}[]}>("dm-route-manifest-v1:"+f.dm.id);
   if(expected){assert.equal(selected,f.B.id);assert.equal(tasks.length,4);assert(tasks.some(t=>t.parentId===f.B.id&&t.matterId===f.B.matterId));
     assert.equal(plans.filter(p=>p.items.some(i=>i.intent==="create-quoted-follow-up")).length,1);
   }else{assert.equal(selected,undefined);assert.equal(tasks.length,3);assert(rows.some(r=>r.role==="tool"&&r.callId==="format"&&r.error));
     assert.equal(plans.filter(p=>p.items.some(i=>i.intent==="create-quoted-follow-up")).length,0);
   }
   assert.deepEqual(await f.store.message(f.dm.id,receipt.seq!),receipt);assert.equal(rows.filter(r=>r.role==="user"&&r.text===request).length,1);
   assert.equal(rounds,2,"no extra routing model round");
 });
});
