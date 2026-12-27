import { Store } from "../../server/core/store";
import { Engine } from "../../server/core/engine";
import { Catalog } from "../../server/core/catalog";
import { Subscriptions } from "../../server/core/subscriptions";
import { Chrome } from "../../server/core/chrome";
import { ChromeBridge } from "../../server/core/chrome-bridge";
import { Tools } from "../../server/core/tools";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export const request = "One job per page, please. Read Alpha; read Beta.";
export const calls = ["Alpha","Beta"].map((requestItem,i)=>({id:"job"+i,name:"employee_task_create",arguments:{instructions:"Read "+requestItem,requestItem}}));
export async function start(db:string) {
  const store = await Store.open(db);
  const engine = await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;
  return {store,engine,stop:async()=>{await engine.close();await store.close();}};
}
// Real subprocess: terminate after the first enqueue has committed and before
// the second call gets inside Tools.execute; do not let graceful cleanup run.
if (process.argv[2]==="crash") {
  const dir=process.argv[3], {store,engine} = await start(join(dir,"job.db"));
  await store.put("config",{model:"p/m",scenes:{lightweight:["p/m"]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{m:{limit:{context:128000,output:8192}}}}}});
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","operator",0,Date.now(),0);
  const emp = await engine.employee.for((await engine.employee.create({name:"Owner DM",cwd:dir},"owner")).id);
  const dm=await emp.chat("owner");
  await writeFile(join(dir,"ids.json"),JSON.stringify([emp.employeeId,dm.id]));
  let count=0;
  engine.providers.chat=async()=> count++ ? {role:"assistant",text:"OK"} : {role:"assistant",calls};
  const original=Tools.prototype.execute;
  Tools.prototype.execute=async function(c,...rest) {
    if(c.id===calls[1].id) await new Promise(()=>{});
    const r=await original.call(this,c,...rest);
    if(c.id===calls[0].id && r.value.id && !r.error) process.kill(process.pid,"SIGKILL");
    return r;
  };
  await engine.run(dm.id,{role:"user",text:request,actorId:"owner",newTask:true});
  throw Error("did not hit actual local enqueue checkpoint");
}
