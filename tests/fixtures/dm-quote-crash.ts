import {seedQuoteFixture,input} from "./dm-quote";
import {Tools} from "../../server/core/tools";
import {writeFile} from "node:fs/promises";
import {join} from "node:path";
const mode=process.argv[2],dir=process.argv[3];
if(!["before","after"].includes(mode)||!dir)throw Error("fixture mode required");
const f=await seedQuoteFixture(dir);
await writeFile(join(dir,"ids.json"),JSON.stringify([f.bot.employeeId,f.dm.id,f.B.id,f.B.matterId]));
f.engine.providers.chat=async()=>({role:"assistant",calls:[{id:"crash-target",name:"employee_task_create",arguments:{instructions:"本次重新调查现价",parentTaskId:f.B.id,relation:"follow_up"}}]});
const original=Tools.prototype.execute;
Tools.prototype.execute=async function(c,...rest){
 if(c.id==="crash-target"&&mode==="before")process.kill(process.pid,"SIGKILL");
 const r=await original.call(this,c,...rest);
 if(c.id==="crash-target"&&!r.error&&r.value?.id&&mode==="after")process.kill(process.pid,"SIGKILL");
 return r;
};
await f.engine.run(f.dm.id,{role:"user",actorId:"owner",text:input,quote:f.quotes[0]});
throw Error("did not reach the selected local enqueue boundary");
