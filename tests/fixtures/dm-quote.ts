import assert from "node:assert/strict";
import {join} from "node:path";
import {start} from "./dm-route-crash";
export const input="只更新第二项的现价，第一项别动。";
export const prefix="以下是两项原始调查结果，保留历史口径以便日后继续核实。".repeat(16);
export async function seedQuoteFixture(dir:string){
 const f=await start(join(dir,"state.db"));
 await f.store.put("config",{model:"p/m",scenes:{lightweight:["p/m"]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{m:{limit:{context:128000,output:8192}}}}}});
 await f.store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","operator",0,Date.now(),0);
 const bot=await f.engine.employee.for((await f.engine.employee.create({name:"quote scope",cwd:dir},"owner")).id);
 const dm=await bot.chat("owner");let round=0;
 const labels=["Alpha","Beta","Gamma"];
 f.engine.providers.chat=async()=>round++?{role:"assistant",text:"已开始。"}:{role:"assistant",calls:labels.map((requestItem,i)=>({id:"seed"+i,name:"employee_task_create",arguments:{instructions:"调查 "+requestItem,requestItem}}))};
 await f.engine.run(dm.id,{role:"user",actorId:"owner",text:"分别调查 Alpha、Beta、Gamma，各自独立交付。"});
 const tasks=(await bot.state({runs:false})).tasks;
 assert.equal(tasks.length,3);assert.equal(new Set(tasks.map(t=>t.matterId)).size,3);
 const keyed=labels.map(label=>tasks.find(t=>t.text.includes(label))!);assert(keyed.every(Boolean));
 const [A,B,C]=keyed;
 for(const [i,v] of keyed.entries())await bot.updateTask(v.id,t=>{t.title=labels[i];t.status="done";t.finishedAt=Date.now();t.result=t.summary=labels[i]+" historical price "+[7,9,99][i];});
 const card=(i:number)=>({id:keyed[i].id,title:labels[i],status:"done"});
 const R1=await f.store.append(dm.id,{role:"assistant",text:prefix+"\n1. Alpha 旧价7\n2. Beta 旧价9",tasks:[card(0),card(1)]});
 const R2=await f.store.append(dm.id,{role:"assistant",text:prefix+"\n1. Beta 旧价9\n2. Alpha 旧价7",tasks:[card(1),card(0)]});
 await f.store.append(dm.id,{role:"assistant",text:"Gamma，最新无关交付99",tasks:[card(2)]});
 const quotes=await Promise.all([f.store.quote(dm.id,R1.seq!),f.store.quote(dm.id,R2.seq!)]);
 assert.equal(quotes[0].text,quotes[1].text);assert.equal(quotes[0].taskId,undefined);assert.equal(quotes[1].taskId,undefined);
 return {...f,dir,bot,dm,keyed,A,B,C,R1,R2,quotes};
}
