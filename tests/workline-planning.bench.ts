// node --import tsx tests/workline-planning.bench.ts
// Paired scheduler experiment, not a hosted model or network speed claim.
// Same new worker, tools, bytes, acceptance and injected service times. The
// control sends the independent lookup on the next turn, after formal design.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Engine } from "../server/core/engine";
import { MCP } from "../server/core/mcp";
import { Store, type Call } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";

// node --import tsx tests/workline-planning.bench.ts 5 fanout
// Optional "fanout": identical three-line wave on both revisions. Compare
// the same bench on the parent and candidate, not serial vs parallel prompts.
const fanout = process.argv[3] === "fanout";
const cases = {
  balanced: [900,800], longPlan: [1200,200], longLookup: [200,1200], instant: [0,0],
};
const rounds = Number(process.argv[2] ?? 6);
const call = (id:string, name:string, args:Record<string,unknown>): Call => ({id,name,arguments:args});
const source = "export function run() { return existingApi(); }";
const body = "# 修改方案\r\n参考 src/api.ts 的已有接口。\r\n".repeat(700);
async function run(scenario:keyof typeof cases, parallel:boolean) {
  const [plannerMs,lookupMs] = cases[scenario];
  const dir = await mkdtemp(join(tmpdir(),"vega-wave-bench-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed = true;
  const original = MCP.prototype.execute;
  try {
    await store.put("models.dev",{at:Date.now(),data:{}});
    await store.put("config",{model:"p/main",scenes:{scheduler_main:["p/main"],lightweight:["p/main"],planner:["p/main"],verifier:["p/main"]},
      provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{main:{modalities:{input:["text"]},limit:{context:128000,output:8192}}}}}});
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
    const emp=await engine.employee.for((await engine.employee.create({name:"Example",cwd:dir},"owner")).id);
    if(fanout)await store.save("employee-capabilities",emp.employeeId,{mcp:{fixture:{readOnlyTools:["lookup"]}}});
    await emp.updateProfile(p=>{p.experimentalAlignment=false;});
    const add=async(text:string)=>(await emp.execute("",{action:"add",kind:"todo",text,workKind:"general"})).value.id;
    const old=await add("历史方案"),id=await add(fanout?"按本地指示转存，同时核对独立工单并修复入口。":"核对独立工单后转存历史方案，同时修复入口。");
    await emp.update(s=>{
      const t=emp.task(s,old); t.status="done"; t.finishedAt=Date.now();
      t.stepOutputs=[{step:6,label:"v1",text:body,ref:12}];
      emp.task(s,id).status="running";
    });
    emp.busy.set(id,{session:"",computer:false});
    const path=join(dir,".tmp","old.md"),file=join(dir,"entry.ts");
    await mkdir(join(dir,".tmp"));
    const trigger=join(dir,"trigger.txt");
    if(fanout)await writeFile(trigger,"copy version one");
    let firstReady=0;
    let plans=0,verifies=0,lookups=0,main=0,start=0,planStart=0,planEnd=0,lookupStart=0,lookupEnd=0;
    const now=()=>performance.now()-start;
    MCP.prototype.execute = (async () => {
      lookups++; lookupStart=now(); await delay(lookupMs); lookupEnd=now();
      return {content:[{type:"text",text:"Fixture record: version 1."}]};
    }) as typeof MCP.prototype.execute;
    engine.providers.chat=async (_model,_sys,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      if(scene==="planner"){
        plans++;planStart=now();await delay(plannerMs);planEnd=now();
        return {role:"assistant",text:"实现方案\n复用 existingApi()。\n验收标准：入口返回 7。"};
      }
      if(scene==="verifier"){verifies++;return {role:"assistant",text:"结论：通过\n当前实现复用 existingApi()。"};}
      assert(++main<=11,"excess model turns");
      const reply=(...calls:Call[])=>({role:"assistant" as const,calls});
      const receipts=rows.filter(m=>m.role==="tool");
      const done=(id:string)=>receipts.find(m=>m.callId===id&&!m.error&&!m.asyncPending);
      if(main===1)return reply(call("index","employee_task_inspect",{taskId:old,section:"step_output",step:6,indexOnly:true}));
      const lookup=fanout?call("get","mcp",{op:"call",server:"fixture",tool:"lookup",arguments:{}}):call("get","mcp",{op:"call",server:"tapd",tool:"proxy_execute_tool",arguments:{tool_name:"stories_get",tool_args:{}}});
      if(main===2)return reply(call("plan","consult",{role:"planner",mode:"design",question:"修复入口，如何复用接口？"}),...(parallel?[lookup]:[]),
        ...(fanout?[call("trigger","read",{path:trigger})]:[]));
      if(fanout) {
        assert(done("trigger")?.text?.includes("copy version one"));
        if(!firstReady) firstReady=now();
      } else if(!done("get"))return reply(lookup);
      if(!done("copy")){
        const version=done("index")!.text!.match(/[a-f0-9]{64}/)![0];
        return reply(call("copy","write",{path,fromStep:{taskId:old,step:6,version}}));
      }
      const received=done("plan")||rows.some(m=>m.backgroundReceipt&&m.text?.includes("规划器已结合"));
      if(fanout && !done("get") && !rows.some(m=>m.backgroundReceipt && m.text?.includes("Fixture record")))
        return {role:"assistant",text:"等待查询结果。"};
      if(!received)return {role:"assistant",text:"等待正式方案。"};
      if(!done("code"))return reply(call("code","write",{path:file,content:source}));
      if(!done("read"))return reply(call("read","read",{path:file}));
      return reply(call("end","task_complete",{summary:"历史方案已转存，入口已修复。",evidence:"已回读实现。"}));
    };
    const task=emp.task(await emp.state(),id);
    const startWall=Date.now(); start=performance.now();
    await emp.run(task);
    const end=now();
    const finished=(await emp.findTask(id))!;
    const rows=await store.messages(finished.workSession);
    const copy=rows.filter(m=>m.role==="tool"&&m.callId==="copy"&&!m.error);
    assert.equal(finished.status,"done",JSON.stringify(rows.slice(-2)).slice(0,700));
    assert.deepEqual([plans,verifies,lookups,copy.length],[1,1,1,1]);
    assert.equal(await readFile(path,"utf8"),body);
    assert.equal(await readFile(file,"utf8"),source);
    const overlap=Math.max(0,Math.min(planEnd,lookupEnd)-Math.max(planStart,lookupStart));
    if(!parallel)assert.equal(overlap,0);
    return {scenario,parallel,...(fanout && {firstReady:Math.round(firstReady),planEnd:Math.round(planEnd)}),plannerMs,lookupMs,total:Math.round(end),lookupDone:Math.round(lookupEnd),
      copyDone:copy[0].at!-startWall,overlap:Math.round(overlap),main,plans,verifies,lookups};
  } finally {MCP.prototype.execute=original;await engine.close();await store.close();await rm(dir,{recursive:true,force:true});}
}
for(const parallel of fanout?[true]:[false,true]) await run("instant",parallel);
for(let round=0;round<rounds;round++){
  const names=Object.keys(cases) as (keyof typeof cases)[];
  for(let i=0;i<names.length;i++)for(const parallel of fanout?[true]:round%2?[true,false]:[false,true]){
    console.log(JSON.stringify({round,...await run(names[(i+round)%names.length],parallel)}));
  }
}
