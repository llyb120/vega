import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import type {Call} from "../server/core/store";
import {start} from "./fixtures/dm-route-crash";
import {OPEN,candidateBatch} from "../server/core/dm-route-manifest";

const make=(id:string,arguments_:Call["arguments"]):Call=>({id,name:"employee_task_create",arguments:arguments_});
const validA=make("A",{instructions:"调查 Alpha",requestItem:"Alpha"});
const validB=make("B",{instructions:"调查 Beta",requestItem:"Beta"});
const source="分别调查 Alpha 和 Beta，各自独立交付。";
const cases:[string,string,Call[]][]=[
  ["missing reference",source,[validA,make("B",{instructions:"调查 Beta"})]],
  ["nonstring instructions",source,[validA,make("B",{instructions:42,requestItem:"Beta"})]],
  ["nonstring reference",source,[validA,make("B",{instructions:"调查 Beta",requestItem:42})]],
  ["invalid JSON marker",source,[validA,make("B",{__invalidJson:"{instructions:"})]],
  ["unknown argument",source,[validA,make("B",{instruction:"调查 Beta",requestItem:"Beta"})]],
  ["malformed cosmetic title",source,[validA,make("B",{...validB.arguments,title:42})]],
  ["malformed instructions with valid title",source,[validA,make("B",{...validB.arguments,title:"Beta",instructions:42})]],
  ["malformed delay",source,[validA,make("B",{...validB.arguments,delayMinutes:"invalid"})]],
  ["malformed profile",source,[validA,make("B",{...validB.arguments,profile:"invalid"})]],
  ["conflicting scheduling arguments",source,[validA,make("B",{...validB.arguments,runAt:"2027-01-01 09:00",delayMinutes:10})]],
  ["malformed parent relation",source,[validA,make("B",{...validB.arguments,parentTaskId:"old",relation:"invalid"})]],
  ["invalid same-batch dependency",source,[validA,make("B",{...validB.arguments,_after:[2]})]],
  ["not offered continuous option",source,[validA,make("B",{...validB.arguments,continuous:true})]],
  ["folded legacy key", "分别调查 ID A B 和 ID A  B，各自独立交付。",[
    make("A",{instructions:"调查 ID A B 的文档",requestItem:"ID A B"}),
    make("B",{instructions:"调查 ID A  B 的价格",requestItem:"ID A  B"}),
  ]],
];

test("all malformed or colliding D1 sibling proposals fail before any local dispatch",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-route-preflight-"));
  t.after(()=>rm(dir,{force:true,recursive:true}));
  const f=await start(join(dir,"job.db"));t.after(()=>f.stop());
  await f.store.put("config",{model:"p/m",scenes:{lightweight:["p/m"]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{m:{limit:{context:128000,output:8192}}}}}});
  await f.store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","operator",0,Date.now(),0);
  for(const [label,text,calls] of cases)await t.test(label,async()=>{
    const bot=await f.engine.employee.for((await f.engine.employee.create({name:"preflight "+label,cwd:dir},"owner")).id);
    const dm=await bot.chat("owner");let rounds=0;
    f.engine.providers.chat=async()=>rounds++?{role:"assistant",text:"请核实本组。"}:{role:"assistant",calls};
    await f.engine.run(dm.id,{role:"user",actorId:"owner",text});
    const tasks=(await bot.state({runs:false})).tasks, open=await f.store.object(OPEN,dm.id),plans=await f.store.objects("dm-route-manifest-v1:"+dm.id);
    const receipts=(await f.store.sharedMessages(dm.id)).rows.filter(m=>m.role==="tool"&&calls.some(c=>m.callId===c.id));
    assert.equal(tasks.length,0,label+": none may dispatch when sibling plan is invalid");
    assert.equal(receipts.length,2,label+": each call gets a result");assert(receipts.every(r=>r.error&&r.text?.includes("未派出本组任务")), label+": each gets the group rejection");
    assert(!open);assert.equal(plans.length,0,"invalid plan must not leave a replayable grant");
    assert.equal(rounds,2,"no extra routing model call");
  });
  await t.test("same human message can correct the entire proposal and dispatch exactly once",async()=>{
    const bot=await f.engine.employee.for((await f.engine.employee.create({name:"correct proposal",cwd:dir},"owner")).id);
    const dm=await bot.chat("owner");let rounds=0;
    f.engine.providers.chat=async()=>{
      if(rounds++===0)return {role:"assistant",calls:cases[0][2]};
      if(rounds===2)return {role:"assistant",calls:[validA,validB].map(c=>({...c,id:"fixed"+c.id}))};
      return {role:"assistant",text:"已派出。"};
    };
    await f.engine.run(dm.id,{role:"user",actorId:"owner",text:source});
    const tasks=(await bot.state({runs:false})).tasks;
    assert.equal(tasks.length,2);assert.equal(new Set(tasks.map(t=>t.matterId)).size,2);
    const plans=await f.store.objects<{items:{result:{task:string}}[]}>("dm-route-manifest-v1:"+dm.id);
    assert.equal(plans.length,1);assert.equal(plans[0].items.length,2);
    assert.deepEqual(plans[0].items.map(i=>i.result.task).sort(),tasks.map(t=>t.id).sort());
    const rows=(await f.store.sharedMessages(dm.id)).rows;
    assert.equal(rows.filter(r=>r.role==="user"&&r.text===source).length,1);
    assert.equal(rounds,3,"one correction round, not extra routing rounds");
  });
  for(const [label,request,calls] of [
    ["legacy unreferenced", "分别调查 Alpha 和 Beta，各自独立交付。", [make("A",{instructions:"调查 Alpha"}),make("B",{instructions:"调查 Beta"})]],
    ["legacy title",source,[validA,make("B",{...validB.arguments,title:"Beta"})]],
    ["legacy profile",source,[validA,make("B",{...validB.arguments,profile:"lightweight"})]],
    ["legacy mixed status",source,[validA,validB,{id:"C",name:"employee_status",arguments:{}}]],
    ["legacy dependency",source,[validA,make("B",{...validB.arguments,_after:[1]})]],
    ["legacy schedule", "现在调查 Alpha；十分钟后调查 Beta。", [validA,make("B",{instructions:"调查 Beta",delayMinutes:10})]],
  ] as [string,string,Call[]][])await t.test(label+" retains ordinary dispatch",async()=>{
    const bot=await f.engine.employee.for((await f.engine.employee.create({name:label,cwd:dir},"owner")).id);
    const dm=await bot.chat("owner");let rounds=0;
    f.engine.providers.chat=async()=>rounds++?{role:"assistant",text:"已派出。"}:{role:"assistant",calls};
    await f.engine.run(dm.id,{role:"user",actorId:"owner",text:request});
    const tasks=(await bot.state({runs:false})).tasks;
    assert.equal(tasks.length,2);assert.equal((await f.store.objects("dm-route-manifest-v1:"+dm.id)).length,0);
    const rows=(await f.store.sharedMessages(dm.id)).rows;
    assert.equal(rows.filter(r=>r.role==="tool"&&!r.error&&calls.some(c=>c.id===r.callId)).length,calls.length);
  });
  await t.test("schema-omitted placeholders do not opt a valid local plan out of recovery",async()=>{
    const bot=await f.engine.employee.for((await f.engine.employee.create({name:"placeholder title",cwd:dir},"owner")).id);
    const dm=await bot.chat("owner");let rounds=0;
    f.engine.providers.chat=async()=>rounds++?{role:"assistant",text:"已派出。"}:{role:"assistant",calls:[validA,make("B",{...validB.arguments,title:"",delayMinutes:null})]};
    await f.engine.run(dm.id,{role:"user",actorId:"owner",text:source});
    assert.equal((await bot.state({runs:false})).tasks.length,2);
    const plans=await f.store.objects<{items:{result:{task:string}}[]}>("dm-route-manifest-v1:"+dm.id);
    assert.equal(plans.length,1);assert(plans[0].items.every(i=>i.result?.task));
  });
  await t.test("new identical source messages remain independent",async()=>{
    const bot=await f.engine.employee.for((await f.engine.employee.create({name:"repeat source",cwd:dir},"owner")).id);
    const dm=await bot.chat("owner");
    for(let turn=0;turn<2;turn++) {
      let rounds=0;
      f.engine.providers.chat=async()=>rounds++?{role:"assistant",text:"已派出。"}:{role:"assistant",calls:[validA,validB].map(c=>({...c,id:c.id+turn}))};
      await f.engine.run(dm.id,{role:"user",actorId:"owner",text:source});
    }
    const tasks=(await bot.state({runs:false})).tasks;
    assert.equal(tasks.length,4);assert.equal(new Set(tasks.map(t=>t.matterId)).size,4);
    assert.equal((await f.store.objects("dm-route-manifest-v1:"+dm.id)).length,2);
  });
});

test("D1 preflight recognizes the whole referenced create ensemble before deciding the execution mode",()=>{
  for(const [label,,calls] of cases)assert(candidateBatch(calls),label);
  assert(candidateBatch([validA,validB]));
  assert(!candidateBatch([validA]));
  for(const args of [
    {instructions:"调查 Beta",requestItem:"Beta",runAt:"2027-01-01 09:00"},
    {instructions:"调查 Beta",requestItem:"Beta",delayMinutes:10},
    {instructions:"调查 Beta",requestItem:"Beta",parentTaskId:"old"},
    {instructions:"调查 Beta",requestItem:"Beta",dedupeKey:"independent-code"},
    {instructions:"调查 Beta",requestItem:"Beta",continuous:true},
  ])assert(candidateBatch([validA,make("B",args)]),JSON.stringify(args));
  assert(!candidateBatch([make("A",{instructions:"调查 Alpha"}),make("B",{instructions:"调查 Beta"})]));
  assert(!candidateBatch([validA,{...validB,name:"employee_task_manage"}]));
});
