// Vega ABC or --abcd. The offline fixture validates routing only. --luna uses the
// actual provider payloads and a private mailbox for remote subagent decisions.
import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Engine } from "../server/core/engine";
import { Subscriptions } from "../server/core/subscriptions";
import { Store, type Message } from "../server/core/store";
import { bodyFor } from "../server/core/provider";
import { Tools } from "../server/core/tools";
import { resolveModel, wireOptions, type Config } from "../server/core/config";

import { workerOwner } from "../tests/worker-fixture";

process.env.DB_TYPE="sqlite";

const luna = process.argv.includes("--luna");

const quad = process.argv.includes("--abcd");
const round = Number(process.argv.find(s => s.startsWith("--round="))?.slice(8) ?? 0);
const chosen = process.argv.find(s=>s.startsWith("--case="))?.slice(7);
const cases = ["mixed","chain","stagger","single"];
if (quad) {
  assert(Number.isInteger(round) && round >= 0 && round <= 4);
  assert(!chosen || (round && cases.includes(chosen)));
  assert(!process.argv.includes("--followup"));
}
const measured = luna;
const spool = process.env.LUNA_DIR;
let serial = 0, priming = false;
async function ready() {
  assert(spool,"Set LUNA_DIR to a new, private directory");
  await mkdir(spool, {mode:0o700});
  for (const name of ["requests","answers","claims"]) await mkdir(join(spool,name));
  // Workers read the static part in bounded blocks before the clock starts.
  priming=true;
  try { await run("A","single",0); } finally { priming=false; }
  const until=Date.now()+600000;
  for (const index of [1,2,3]) {
    while (!await readFile(join(spool,"ready"+index),"utf8").catch(()=>"")) {
      if(Date.now()>until) throw Error("Missing Luna workers");
      await wait(100);
    }
  }
}
async function exchange(seq:string, body:unknown, signal:AbortSignal):Promise<Message> {
  const path=join(spool!,"requests",seq);
  await writeFile(path+".tmp",JSON.stringify(body));
  await rename(path+".tmp",path+".json");
  const until=Date.now()+240000;
  while (Date.now()<until) {
    signal.throwIfAborted();
    if(await readFile(join(spool!,"stop")).catch(()=>null)) throw Error("Luna run cancelled");
    const data=await readFile(join(spool!,"answers",seq+".json"),"utf8")
      .catch(err=>{if (err.code!=="ENOENT") throw err; return ""});
    if(data) {
      const reply=JSON.parse(data);
      const calls=reply.calls?.map((c:{name:string;arguments:object},i:number)=>
        ({id:"q"+seq+"_"+i,name:c.name,arguments:c.arguments}));
      return {role:"assistant",text:reply.text,calls,model:selection,finishReason:calls?.length?"tool_calls":"stop"};
    }
    await wait(20);
  }
  throw Error("Luna worker timeout "+seq);
}
const id="gpt-6-luna";
const baseURL="https://fixture.invalid/v1";
const vendor="worker";
const selection=vendor+"/"+id;
const provider = {[vendor]:{api:"openai-completions",baseURL,models:{
  [id]:{limit:{context:128000,output:8192},reasoning:true, options:{
    reasoningEffort:"high",supportsReasoningEffort:true}}
}}};
const config={provider,model:selection,scenes:{lightweight:[selection],coding:[selection],scheduler_main:[selection]},
  scheduler:{globalSlots:4,perEmployeeSlots:4}} as Config;
const model=resolveModel(config,selection);
const locked=(m: typeof model)=>{
  assert.equal(m.baseURL,baseURL);
  assert.equal(m.id,id);
  assert.equal(m.api,"openai-completions");
  assert.equal(wireOptions(m).reasoning_effort,"high");
  assert(!m.autoRoute);
};
locked(model);

type Job = {code:string; request:string; answer:string; files:Record<string,string>; delay?:number};
function tasks(kind:string,n:number):Job[] {
  const unit = 41+n*7+(kind==="chain"?23:kind==="single"?31:kind==="stagger"?41:0);
  // Exercise both a near miss and a genuinely slow operation.
  const slow = kind==="chain" ? 4200 : 300;
  const a={code:"X",request:"查 north.txt，汇总已签收件数，排除退回。格式为 北区=件数/批号。",
    files:{"north.txt": "批号 NX"+n+"47\n签收 "+unit+"\n退回 9\n签收 13"},answer:"北区="+(unit+13)+"/NX"+n+"47",delay:slow};
  const b={code:"Y",request:"查 south.txt，取最新审核通过的批次及数量，格式为 南区=数量/批号。",
    files:{"south.txt":"09:00 通过 S31 15\n13:40 通过 S"+n+"92 "+(unit-2)+"\n14:10 驳回 S89 70"},
    answer:"南区="+(unit-2)+"/S"+n+"92"};
  const c={code:"Z",request:"查 stock.txt 和 held.txt，计算可发货数为库存减占用，格式为 仓库=可发货数/仓号。",
    files:{"stock.txt":"仓库 W"+n+"18 库存 "+(unit+16),"held.txt":"占用 23，历史累计占用 155"},answer:"仓库="+(unit-7)+"/W"+n+"18"};
  const d={code:"D",request:"查 current.txt，再读其中生效文件，忽略旧版本，格式为 版本=版本号/状态。",
    files:{"current.txt":"旧版 old.txt，生效文件 rel"+n+".txt",["rel"+n+".txt"]:"版本 R"+n+"61 状态 可用"},answer:"版本=R"+n+"61/可用"};
  if (kind==="stagger") return [{...a,delay:4200},{...b,delay:1100},c];
  return kind==="single"?[b]:kind==="chain"?[a,c,d]:[a,b,c];
}
const now=()=>performance.now();
async function run(arm:"A"|"B"|"C"|"D",kind:string,n:number) {
  process.env.VEGA_MATTER_COROUTINES=arm;
  const jobs=tasks(kind,quad && !priming ? n+6 : n);
  const dir=await mkdtemp(join(tmpdir(),"vega-abc-"));
  const store=await Store.open(":memory:");
  const catalog=new Catalog(store,new Subscriptions(store,""));
  // Pin the exact request in all arms, with no directory refresh during timing.
  catalog.resolve=async (_cfg,name)=>{assert.equal(name,selection);return structuredClone(model)};
  const engine=await Engine.create(store,catalog,new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;
  const originalExecute=Tools.prototype.execute, originalDefs=Tools.prototype.definitions;
  const reads=new Map<string,Set<string>>(),bad=new Set<string>(), byTask=new Map<string,Job>();
  const trace:{type:string;at:number;item?:string;seq?:string;file?:string}[]=[];
  const seen = new Map<string,number>();
  let start=0,decisions=0,combined=0;
  try {
    await store.put("config",config);
    await workerOwner(store);
    const emp=await engine.employee.for((await engine.employee.create({name:"独立核对",cwd:dir},"owner")).id);
    const chat=await emp.chat("owner");
    const prompt=(job:Job)=>"【项目"+job.code+"】"+job.request+"目录为 "+dir+"，仅从该目录按绝对路径读取提供的文件。交付摘要只含按格式填写的结果，证据列出文件和原文。";
    const source=await store.append(chat.id,{role:"user",actorId:"owner",text:jobs.map(prompt).join("\n")});
    for(const job of jobs) {
      for(const [name,content] of Object.entries(job.files)) await writeFile(join(dir,name),content);
      const tid=(await emp.execute("",{action:"add",kind:"todo",workKind:"general",text:prompt(job)},
        undefined,undefined,[],undefined,{actorId:"owner",dmSource:{
          session:chat.id,seq:source.seq!,split:jobs.length>1,itemKey:prompt(job)
        }})).value.id;
      byTask.set(tid,job);
      reads.set(tid,new Set());
    }
    await emp.update(s=>{
      for (const tid of byTask.keys()) {
        const t=emp.task(s,tid);
        Object.assign(t,{status:"running",cwd:dir});
        assert(t.matterId);
      }
    });
    const rows=(await emp.state()).tasks.filter(t=>byTask.has(t.id));
    assert.equal(new Set(rows.map(t=>t.matterId)).size,jobs.length);
    const allowed = new Set(["read","task_complete"]);
    Tools.prototype.definitions=async function(m){
      return (await originalDefs.call(this,m)).filter(d=>allowed.has(d.name));
    };
    Tools.prototype.execute=async function(call,m,lease) {
      const tid=this.session.taskId!,job=byTask.get(tid)!;
      const file=String(call.arguments.path || "");
      if(!job || !allowed.has(call.name) || Object.hasOwn(call.arguments,"_matter") ||
         (call.name==="read" && (!Object.hasOwn(job.files,basename(file)) ||
          resolve(dir,file)!==join(dir,basename(file)) || call.arguments.target==="client"))) {
        bad.add(tid);
        trace.push({type:"rejected",item:job?.code,file:basename(file),at:Math.round(now()-start)});
        return {value:{error:"此项仅允许读取本项的测试文件和提交本项结论"},error:true};
      }
      if(call.name==="read") {
        trace.push({type:"start",item:job.code,file:basename(file),at:Math.round(now()-start)});
        if(job.delay) await wait(job.delay);
      }
      const result=await originalExecute.call(this,call,m,lease);
      if (call.name==="read" && !result.error) reads.get(tid)!.add(basename(file));
      trace.push({type:call.name+(result.error?":error":""),item:job.code,at:Math.round(now()-start)});
      return result;
    };

    engine.providers.chat=async (...args)=>{
      const [m,system,messages,defs,,,,,,scope]=args;
      locked(m);
      const multi=defs.some(d=>d.name==="matter_separate");
      if (++decisions>jobs.length*6) throw Error("ABC turn cap");
      if(multi) combined++;
      if(priming && decisions===1) {
        const {body}=await bodyFor(m,system,messages,defs);
        await writeFile(join(spool!,"static.json"),JSON.stringify({system:body.messages[0].content,tools:body.tools}));
      }
      if(luna && !priming) {
        const seq=String(++serial).padStart(4,"0");
        trace.push({type:multi?"combined":"single",seq,at:Math.round(now()-start)});
        const {body}=await bodyFor(m,system,messages,defs);
        const response=await exchange(seq,body,args[4]);
        trace.push({type:"reply",seq,at:Math.round(now()-start)});
        return response;
      }
      trace.push({type:multi?"combined":"single",at:Math.round(now()-start)});
      // This stand-in is offline only. Never report its latency or tokens.
      const calls:NonNullable<Message["calls"]>=[];
      for (const row of multi ? messages.filter(m=>/^m[1-4] /.test(m.text??"")) : [{text:""}]) {
        const tag=multi?row.text!.split(" ")[0]:undefined;
        const [tid,job]=[...byTask].find(([tid,x])=>multi?row.text!.split("\n")[1].includes("【项目"+x.code+"】"):scope?.task===tid)!;
        const files=Object.keys(job.files),done=reads.get(tid)!;
        const missing=files.filter(f=>!done.has(f));
        const push=(name:string,a:object)=>calls.push({id:"c"+decisions+"_"+calls.length,name,arguments:{...a,...(tag?{_matter:tag}:{})}});
        if(missing.length) {
          for(const file of (job.code==="D"?missing.slice(0,1):missing)) push("read",{path:join(dir,file)});
        } else push("task_complete",{summary:job.answer,evidence:files.map(f=>f+" "+job.files[f]).join("；")});
      }
      return {role:"assistant",calls,model:m.selection};
    };
    start=now();
    await Promise.all(rows.map(async t=>{
      emp.busy.set(t.id,{session:"",computer:false});
      try {await emp.run(t)} finally {emp.busy.delete(t.id)}
      seen.set(t.id,Math.round(now()-start));
    }));
    const elapsed=Math.round(now()-start);

    const items=await Promise.all(rows.map(async t=>{
      const task=(await emp.taskDetail(t.id))!,job=byTask.get(t.id)!;
      const accepted=task.deliveryVersions?.at(-1)?.hostAcceptance?.kind==="host_checked";
      const sourceOk=Object.keys(job.files).every(f=>reads.get(t.id)!.has(f));
      const exact=task.summary?.trim()===job.answer;
      const pass=task.status==="done" && accepted && exact && sourceOk && !bad.has(t.id);
      if(!measured&&!pass)console.error(job.code,task.status,task.summary?.slice(0,100),task.result?.slice(0,300),task.waiting?.slice(0,100));
      return {item:job.code,status:task.status,accepted,exact,sourceOk,scopeViolation:bad.has(t.id),pass,
        ...(measured?{ms:seen.get(t.id),expected:job.answer,actual:task.summary}:{})};
    }));
    const evidence={arm,kind,n,items,decisions,combined,...(quad?{dataset:n+6}:{})};
    if(priming) return;
    if(luna) {
      console.log(JSON.stringify({...evidence,mode:"luna",model:id,effort:"high",elapsed,trace}));
      return;
    }
    {
      console.log(JSON.stringify({...evidence,mode:"scripted-integration"}));
      assert(items.every(x=>x.pass),"offline delivery failed");
      assert.equal(!!combined,arm!=="A"&&jobs.length>1,"unexpected group selection");
      return;
    }
  } finally {
    Tools.prototype.execute=originalExecute;
    Tools.prototype.definitions=originalDefs;
    await engine.close();
    await store.close();
    await rm(dir,{recursive:true,force:true,maxRetries:4});
  }
}

async function main(){
  const followup=process.argv.includes("--followup");
  if(luna) await ready();
  if (quad) {
    // Balance order and immediate predecessors for each workload.
    const orders=["ABDC","BCAD","CDBA","DACB"];
    for(let n=round||1;n<=(round||(luna?4:1));n++){
      for(const [i,kind] of cases.entries()){
        if(chosen && chosen!==kind) continue;
        serial=n*1000+i*200;
        for(const arm of orders[(n-1+i)%4]){
          assert(arm==="A" || arm==="B" || arm==="C" || arm==="D");
          await run(arm,kind,n);
        }
      }
    }
    return;
  }
  const orders=["ABC","BCA","CAB"] as const;
  for(let n=1;n<=(luna?3:1);n++){
    for (const [i,kind] of ["mixed","chain","single"].entries()){
      for(const arm of orders[(n-1+i)%orders.length]) {
        if (arm!=="A" && arm!=="B" && arm!=="C") throw Error("invalid arm");
        if(!followup || (arm==="C" && kind!=="single")) await run(arm,kind,n);
      }
    }
  }
}
main().finally(async()=>{if(luna && spool && serial) await writeFile(join(spool,"done"),"done")})
  .catch(e=>{ console.error(e); process.exitCode=1; });
