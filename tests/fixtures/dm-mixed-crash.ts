import {seedQuoteFixture} from "./dm-quote";
import {Tools} from "../../server/core/tools";
import {writeFile} from "node:fs/promises";
import {join} from "node:path";
import type {Call} from "../../server/core/store";
export const request="继续 Alpha 的现价调查；另外调查 Delta 的现价。";
export function proposal(target:string):Call[]{
 return [
  {id:"mixed-continue",name:"employee_task_create",arguments:{instructions:"继续 Alpha 的现价调查",requestItem:"继续 Alpha 的现价调查",parentTaskId:target,relation:"follow_up"}},
  {id:"mixed-new",name:"employee_task_create",arguments:{instructions:"另外调查 Delta 的现价",requestItem:"另外调查 Delta 的现价"}}
 ];
}
export async function mixedFixture(dir:string){
 const f=await seedQuoteFixture(dir);
 const calls=proposal(f.A.id);let turns=0;
 f.engine.providers.chat=async()=>turns++?{role:"assistant",text:"已开始。"}:{role:"assistant",calls};
 return {...f,calls,rounds:()=>turns};
}
if(["mixed-kill","mixed-kill-reverse"].includes(process.argv[2])){
 const dir=process.argv[3],f=await mixedFixture(dir);
 await writeFile(join(dir,"mixed-ids.json"),JSON.stringify([f.bot.employeeId,f.dm.id,f.A.id,f.A.matterId]));
 const rev=process.argv[2]==="mixed-kill-reverse";
 if(rev)f.calls.reverse();
 const original=Tools.prototype.execute;
 Tools.prototype.execute=async function(c,...rest){
  if(c.id===(rev?"mixed-continue":"mixed-new"))await new Promise(()=>{});
  const r=await original.call(this,c,...rest);
  if(c.id===(rev?"mixed-new":"mixed-continue")&&!r.error&&r.value?.id)process.kill(process.pid,"SIGKILL");
  return r;
 };
 await f.engine.run(f.dm.id,{role:"user",actorId:"owner",text:request});
 throw Error("did not reach actual completed existing-target enqueue");
}
