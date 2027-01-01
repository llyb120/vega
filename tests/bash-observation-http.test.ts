import { after, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, toNodeListener } from "h3";
import { Catalog } from "../server/core/catalog";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { HeadlessBrowser } from "../server/core/headless";
import { initialize, createShutdownLifecycle } from "../server/core/application";
import type { Message } from "../server/core/store";
import { withReviewer } from "./worker-fixture";
import { Tools } from "../server/core/tools";
import { upgradeFrozenBashRules } from "../server/core/prompt";
import { bashJob } from "../server/core/bash-jobs";
import auth from "../server/middleware/auth";
import route from "../server/routes/api/[...path]";

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const until = async (ok: () => Promise<boolean>, label: string) => {
  const deadline = Date.now() + 40000;
  while (!await ok()) { if (Date.now() >= deadline) assert.fail(label); await sleep(15); }
};
const call = (id: string, name: string, args: object): Message =>
  ({ role: "assistant", calls: [{ id, name, arguments: args }] });

let cleanup: (() => Promise<void>) | undefined;
async function setupFixture() {
  const dir = await mkdtemp(join(tmpdir(), "vega-http-bashwait-"));
  const http = createServer(toNodeListener(createApp().use(auth).use("/api", route)));
  await new Promise<void>(r => http.listen(0,"127.0.0.1",r));
  const origin = "http://127.0.0.1:"+(http.address() as AddressInfo).port, setupToken="bashwait-synthetic-setup";
  const env = { DB_TYPE:"sqlite", VEGA_DB:join(dir,"state.db"), VEGA_TOKEN:setupToken,
    VEGA_WORKSPACE_ROOT:dir, VEGA_PUBLIC_URL:origin, VEGA_CLOUD_ISOLATION:"0" };
  const previous = new Map(Object.keys(env).map(k=>[k,process.env[k]])); Object.assign(process.env, env);
  let shutdown: (()=>Promise<void>) | undefined;
  cleanup=async()=>{
    await writeFile(join(dir,"release"),"stop").catch(()=>{});
    await new Promise<void>(r=>http.close(()=>r())); await shutdown?.();
    for(const [k,v] of previous) v===undefined ? delete process.env[k] : process.env[k]=v;
    await rm(dir,{recursive:true,force:true});
  };
  mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
  mock.method(ChromeBridge.prototype,"start",async()=>{});
  mock.method(HeadlessBrowser.prototype,"start",async()=>{});
  const instance=await initialize("",""), {engine,store}=instance;
  shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll; engine.employee.closed=true;
  await store.put("config",{model:"p/m",scenes:{lightweight:["p/m"]},scheduler:{globalSlots:1,perEmployeeSlots:1},
    provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{m:{limit:{context:128000,output:8192}}}}}});
  let headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
  async function post(path:string,body:object){const r=await fetch(origin+"/api"+path,{method:"POST",headers,body:JSON.stringify(body)});
    const v=await r.json() as any; assert.equal(r.status,200,JSON.stringify(v));
    if(path==="/auth/setup")headers={...headers,Cookie:r.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":v.csrfToken};return v;}
  await post("/auth/setup",{setupToken,username:"bashwait-owner",password:"synthetic-flow-password"});
  return {dir,store,engine,post};
}
let fixture: Awaited<ReturnType<typeof setupFixture>>;
before(async()=>{fixture=await setupFixture();});
after(async()=>{try {await cleanup?.();} finally {mock.restoreAll();}});

// Independent per-case timeouts: extending coverage should not dilute any assertion
// or make the slowest earlier case consume the runtime budget for the next one.
for (const exitCode of [7, 0]) test("BOT foreground and exactly one background exit "+exitCode,{timeout:60000},async sub => {
  const {dir,store,engine,post}=fixture;
  const cwd=await mkdtemp(join(dir,"case-")); engine.employee.closed=true;
  sub.after(async()=>{await writeFile(join(cwd,"release"),"stop").catch(()=>{});});
  const bot=await post("/employees",{name:"后台命令样例"+exitCode,cwd}),
    worker=await engine.employee.for(bot.id),url="/employees/"+bot.id+"/messages";
  const label="读取本地样例并报告结果。", note="早安，只回复我一句问候。";
  // Wake a real shell through a filesystem event (no shell sleeps, no network or production credentials).
  const script=join(cwd,"observe.cjs");
  await writeFile(script, "const fs=require('node:fs'),{join}=require('node:path'),d=__dirname;"+
    "fs.appendFileSync(join(d,'starts'),'1\\n');const fin=()=>{if(!fs.existsSync(join(d,'release')))return;"+
    "console.log('PASS: individual fixture');console.error('final-stderr-sentinel');"+
    "fs.writeFileSync(join(d,'exit-time'),String(Date.now()));process.exitCode="+exitCode+";w.close();};"+
    "const w=fs.watch(d,(_,n)=>{if(n==='release')fin()});fin();");
  const turns:number[]=[],checks:number[]=[];let ws="",dmCalls=0,sawExit=0;
  engine.providers.chat=withReviewer(async(_m,_sys,rows,_defs,_signal,_emit,id)=>{
    const s=await store.session(id!);
    if(!s.taskId){
      dmCalls++;
      if(rows.some(m=>m.role==="user" && m.text?.includes(note)))return {role:"assistant",text:"早安，前台已应答。"};
      if(!rows.some(m=>m.callId==="create"))return call("create","employee_task_create",{instructions:label});
      return {role:"assistant",text:"已经开始读取样例。"};
    }
    ws ||= id!; assert.equal(id,ws); turns.push(Date.now());
    const launch=rows.find(m=>m.callId==="run");
    if(!launch)return call("run","bash",{command:'node "'+script+'"',background:true,timeout:90,_workKind:"general"});
    const job=Number(/job_id=(\d+)/.exec(launch.text||"")?.[1]);assert.ok(job,JSON.stringify(launch));
    if(!rows.some(m=>(m.role==="user" || m.name==="bash_poll") && m.text?.includes("final-stderr-sentinel") && !m.backgroundProgress && !m.text.includes("[后台命令进展]"))){
      if(checks.length<5){checks.push(Date.now());return call("peek-"+checks.length,"bash_poll",{job_id:job});}
      return {role:"assistant",text:"等待原命令的实际结果。"};
    }
    sawExit ||= Date.now();
    if(!rows.some(m=>m.callId==="read-marker"))return call("read-marker","read",{path:join(cwd,"starts")});
    if(!rows.some(m=>m.callId==="verified"))return call("verified","task_progress",{message:"已核对退出码",plan:[{content:"读取样例结果",status:"completed"}]});
    return call("end","task_complete",{summary:"样例已核对：命令退出码为 "+exitCode+"。",evidence:"实际命令回执和执行次数",deliverableRefs:[]});
  });
  const dm=await post(url,{text:label,clientMessageId:"observation-create-0001-"+exitCode});
  await until(async()=>!engine.active.has(dm.id) && (await worker.state({runs:false})).tasks.length===1,"task not created");
  const [task]=(await worker.state({runs:false})).tasks;
  engine.employee.closed=false;
  await engine.employee.drain();
  await until(async()=>!!ws && (await store.messages(ws)).some(m=>m.callId==="peek-2"),"second live observation missing").catch(async err=>{sub.diagnostic(JSON.stringify({status:(await worker.findTask(task.id))?.status, turns:turns.length, checks:checks.length,last:(ws?await store.messages(ws):[]).at(-1)?.text?.slice(0,300)}));throw err;});
  const start=Date.now();
  await post(url,{text:note,clientMessageId:"observation-chat-0002-"+exitCode});
  await until(async()=>(await store.messages(dm.id)).some(m=>m.role==="assistant" && m.text?.includes("早安，前台已应答。")),"foreground blocked");
  const dmLatency=Date.now()-start;
  await sleep(1200);
  const idleChecks = checks.length, idleTurns=turns.length;
  await writeFile(join(cwd,"release"),"go");
  await until(async()=>sawExit>0,"original worker did not observe real exit");
  await until(async()=>!engine.active.has(ws),"worker did not settle");
  const rows=await store.messages(ws),receipt=rows.filter(m=>(m.role==="user" || m.name==="bash_poll") && m.text?.includes("final-stderr-sentinel") && !m.backgroundProgress && !m.text.includes("[后台命令进展]"));
  assert.equal(receipt.length,1);assert.ok(receipt[0].backgroundJobs?.some(j=>j.exit===exitCode) || receipt[0].commandReceipt?.exit===exitCode || new RegExp("\\[后台任务 \\d+ "+(exitCode?"执行失败":"已完成")+"\\] exit="+exitCode).test(receipt[0].text!));
  assert.match(receipt[0].text!,/PASS: individual fixture/);assert.equal((await readFile(join(cwd,"starts"),"utf8")),"1\n");
  const same=await worker.findTask(task.id);assert.equal(same?.workSession,ws);
  const metrics={exitCode,waitPollTools:idleChecks,workerModelCallsBeforeExit:idleTurns,workerModelCalls:turns.length,
    foregroundReplyMs:dmLatency,exitToModelMs:sawExit-Number(await readFile(join(cwd,"exit-time"),"utf8")),
    commandExecutions:1,terminalReceipts:receipt.length,foregroundCalls:dmCalls};
  sub.diagnostic(JSON.stringify(metrics));
  assert.equal(idleChecks,2,"repeated idle peeks should be parked, not three more model/tool round trips");
  assert.equal(idleTurns,3,"one launch + two observations, then no worker model call until an actual event");
  });
for (const mode of ["passive", "peek", "rotating", "busy"] as const) test(
    "B's READY can drive independent work: "+mode, {timeout:60000}, async sub => {
      const {dir,store,engine,post}=fixture;
      const labels = mode === "rotating" ? ["a","b","c"] : ["a","b"];
      const cwd=await mkdtemp(join(dir,"fork-")), controls=(n:string)=>writeFile(join(cwd,n),"1");
      const script=join(cwd,"fork.cjs"),dependency=join(cwd,"dependency");
      await writeFile(dependency,"the-independent-file-receipt");
      await writeFile(script,`const fs=require("node:fs"),{join}=require("node:path"),dir=__dirname,x=process.argv[2];
fs.appendFileSync(join(dir,"starts-"+x),"1");let ready=false,closed=false;
const act=()=>{if(closed)return;if(x==="b"&&!ready&&fs.existsSync(join(dir,"ready"))){ready=true;console.log("DEPENDENCY-IS-READY");}
if(fs.existsSync(join(dir,"release-"+x))){closed=true;console.error("fork-exit-"+x);process.exitCode=x==="a"?0:7;w.close();}};
const w=fs.watch(dir,act);act();`);
      engine.employee.closed=true;
      const bot=await post("/employees",{name:"双线命令"+mode,cwd}),worker=await engine.employee.for(bot.id),url="/employees/"+bot.id+"/messages";
      let ws="",peeks=0,emptyRounds=0,turns=0,turnsThroughDependency=0;const jobs:Record<string,number>={};
      const terminal=(m:Message,x:string)=>!m.backgroundProgress && /\[后台任务 \d+/.test(m.text||"") && m.text?.includes("fork-exit-"+x);
      engine.providers.chat=withReviewer(async(_m,_sys,rows,_defs,_sig,_emit,id)=>{
        if(!(await store.session(id!)).taskId) return !rows.some(m=>m.callId==="create-fork")
          ? call("create-fork","employee_task_create",{instructions:"B就绪时先读文件，分别核对两个进程的退出结果。"})
          : {role:"assistant",text:"已派发。"};
        ws||=id!;assert.equal(id,ws);turns++;
        for (const x of labels) {
          const launch=rows.find(m=>m.callId==="launch-"+x);
          if(!launch) return call("launch-"+x,"bash",{command:'node "'+script+'" '+x,background:true,timeout:60,_workKind:"general"});
          jobs[x]=Number(/job_id=(\d+)/.exec(launch.text||"")?.[1]);assert.ok(jobs[x]);
        }
        if (mode==="busy" && !rows.some(m=>m.callId==="independent")) {
          // The process writes while the controller prepares its independent read.
          // No idle assistant message or bash_poll is available to deliver this output.
          await controls("ready");
          await until(async()=>!!bashJob(jobs.b)?.output.includes("DEPENDENCY-IS-READY"),"real B never wrote READY");
          return call("independent","read",{path:dependency});
        }
        if(rows.some(m=>(m.backgroundProgress || m.name==="bash_poll") && m.text?.includes("DEPENDENCY-IS-READY")) && !rows.some(m=>m.callId==="dependency")){
          turnsThroughDependency=turns;
          return call("dependency","read",{path:dependency});
        }
        if(labels.some(x=>!rows.some(m=>terminal(m,x)))) {
          if (mode==="peek" && peeks<2) return call("a-peek-"+(++peeks),"bash_poll",{job_id:jobs.a});
          if (mode==="rotating" && emptyRounds<6 && !rows.some(m=>m.callId==="dependency")) {
            const pair=[["a","b"],["b","c"],["c","a"]][emptyRounds++ % 3];
            return {role:"assistant",calls:pair.map(x=>({id:"rotation-"+(++peeks),name:"bash_poll",arguments:{job_id:jobs[x],wait:0}}))};
          }
          return {role:"assistant",text:"等待已启动命令，不另行轮询。"};
        }
        return call("fork-end","task_complete",{summary:"两项实际返回已核对。",evidence:"两次独立命令回执",deliverableRefs:[]});
      });
      try {
        const dm=await post(url,{text:"当 B 就绪时先读依赖，不必等 A 退出。",clientMessageId:"fork-observation-"+mode});
        await until(async()=>!engine.active.has(dm.id) && (await worker.state({runs:false})).tasks.length===1,"fork task missing");
        engine.employee.closed=false;await engine.employee.drain();
        if (mode!=="busy") {
          await until(async()=>!!ws && (await store.messages(ws)).some(m=>mode==="passive"
            ? m.role==="assistant" && m.text==="等待已启动命令，不另行轮询。" : m.callId===(mode==="peek"?"a-peek-2":"rotation-4")),"did not relinquish control");
          // Release only after this real engine parks. Both arms get the same
          // data, with every measured peek strictly before READY (no timer race).
          if(mode==="rotating") await until(async()=>!!engine.active.get(ws)?.wakeBackground,"worker never yielded the quiet group");
          await controls("ready");
        }
        await until(async()=>(await store.messages(ws)).some(m=>m.callId==="dependency" && !m.error && m.text?.includes("the-independent-file-receipt")),"B's real output did not unblock the independent file read");
        const observedRows=await store.messages(ws);
        const idleBeforeReady=observedRows.slice(0,observedRows.findIndex(m=>m.callId==="dependency")).filter(m=>m.role==="assistant" && m.text==="等待已启动命令，不另行轮询。").length;
        sub.diagnostic(JSON.stringify({mode,modelTurnsThroughDependency:turnsThroughDependency,waitPollTools:peeks,emptyPollRounds:emptyRounds,idleBeforeReady}));
        assert.equal(peeks,mode==="peek"?2:mode==="rotating"?4:0);
        if(mode==="busy") {
          assert.equal(idleBeforeReady,0,"READY must enter the already-needed next inference, not a later idle turn");
          const readAt=observedRows.findIndex(m=>m.callId==="independent"),progressAt=observedRows.findIndex(m=>m.backgroundProgress);
          assert.ok(readAt>=0 && progressAt>readAt,"do not inject output into an in-flight request or partial tool group");
        }
        for(const x of labels.slice().reverse()){
          await controls("release-"+x);
          await until(async()=>(await store.messages(ws)).some(m=>terminal(m,x)),"missing real exit "+x);
        }
        await until(async()=>!engine.active.has(ws),"original worker never settled");
        const rows=await store.messages(ws);
        for(const x of labels){ const exit=x==="a"?0:7;
          const receipt=rows.filter(m=>terminal(m,x));assert.equal(receipt.length,1);assert.match(receipt[0].text!,new RegExp("exit="+exit));
          assert.equal(await readFile(join(cwd,"starts-"+x),"utf8"),"1");
        }
      } finally {
        await Promise.all(labels.map(x=>controls("release-"+x)));
        if (ws) await until(async()=>!engine.active.has(ws),"original worker did not close on cleanup");
      }
    });
test("a parked slow query does not hide real shell progress", {timeout:60000}, async t => {
    const {dir,store,engine,post}=fixture;
    engine.employee.closed=true;
    const cwd=await mkdtemp(join(dir,"mixed-")), script=join(cwd,"job.cjs");
    await writeFile(script,`const fs=require('node:fs'),{join}=require('node:path'),d=__dirname;fs.appendFileSync(join(d,'starts'),'1');
  let sent=false,ended=false;function observe(){if(ended)return;if(!sent&&fs.existsSync(join(d,'allow'))){sent=true;console.log('MIXED-SHELL-READY');fs.writeFileSync(join(d,'marker'),'yes');}
  if(fs.existsSync(join(d,'release-shell'))){ended=true;console.error('mixed-terminal');process.exitCode=7;watch.close();}}const watch=fs.watch(d,observe); observe();`);
    for(const f of ["fast","slow","dependency"]) await writeFile(join(cwd,f),"value-"+f);
    const bot=await post("/employees",{name:"异步查询和命令",cwd}),worker=await engine.employee.for(bot.id),url="/employees/"+bot.id+"/messages";
    let releaseSlow!:()=>void,slowStarted=false,shellEnded=false,slowEnded=false,passive=false,ws="",turns=0;
    const external=new Promise<void>(r=>{releaseSlow=r;});
    const primordial=Tools.prototype.read;
    t.mock.method(Tools.prototype,"read",async function(this:Tools,a:any){
      if(a.path===join(cwd,"slow")) {slowStarted=true;await external;slowEnded=true;}
      return primordial.call(this,a);
    });
    const read=(id:string)=>({id,name:"read",arguments:{path:join(cwd,id)}});
    engine.providers.chat=withReviewer(async(_m,_sys,rows,_defs,_sig,_emit,id)=>{
      const sess=await store.session(id!);
      if(!sess.taskId)return !rows.some(m=>m.callId==="c") ? call("c","employee_task_create",{instructions:"读取三个测试文件，命令输出就绪后读依赖。等待每条实际回执。"}) : {role:"assistant",text:"已派发"};
      ws||=id!;assert.equal(ws,id);turns++;assert.ok(turns<16);
      if(!rows.some(m=>m.callId==="b"))return call("b","bash",{command:'node "'+script+'"',background:true,timeout:60,_workKind:"general"});
      if(!rows.some(m=>m.callId==="fast"))return {role:"assistant",calls:[read("slow"),read("fast")]};
      if(rows.some(m=>m.backgroundProgress && m.text?.includes("MIXED-SHELL-READY")) && !rows.some(m=>m.callId==="dependency")) return {role:"assistant",calls:[read("dependency")]};
      if(rows.some(m=>m.text?.includes("mixed-terminal") && !m.backgroundProgress) && rows.some(m=>m.callId==="dependency")) return call("end","task_complete",{summary:"核对完毕",evidence:"真实回执",deliverableRefs:[]});
      passive=true;return {role:"assistant",text:"等待已启动的工作"};
    });
    try{
      const dm=await post(url,{text:"命令一旦就绪，先读依赖文件；独立的慢查询稍后收回。",clientMessageId:"mixed-q-r-"+Date.now()});
      await until(async()=>!engine.active.has(dm.id) && (await worker.state({runs:false})).tasks.length===1,"failed to dispatch");
      engine.employee.closed=false;await engine.employee.drain();await until(async()=>slowStarted && passive && !!ws,"never held slow branch with fast already returned");
      await writeFile(join(cwd,"allow"),"yes");await until(async()=>await readFile(join(cwd,"marker"),"utf8").then(()=>true,()=>false),"no real shell READY");
      const start=Date.now();let acted=false;
      while(Date.now()-start<5000){acted=(await store.messages(ws)).some(m=>m.callId==="dependency" && !m.error && m.text?.includes("value-dependency"));if(acted)break;await sleep(30);}
      t.diagnostic(JSON.stringify({actedBeforeSlowOrShellEnd:acted,ms:Date.now()-start,slowStarted,slowEnded,shellEnded,turns}));
      assert.equal(acted,true,"real READY should release independent dependency even though an unrelated slow tool is still in flight");assert.equal(slowEnded,false);
    }finally{releaseSlow();shellEnded=true;await writeFile(join(cwd,"release-shell"),"1");}
    await until(async()=>!engine.active.has(ws),"mixed worker did not settle");
    assert.equal(await readFile(join(cwd,"starts"),"utf8"),"1");
  });

test("only obsolete stock execution bash guidance migrates once; private chat and unrelated frozen settings are unchanged", () => {
  const legacy = "查看运行中输出优先 bash_poll(wait=0) 非阻塞速览，勿循环轮询。";
  const prefix="CUSTOM / " + legacy + "\n先理解再修改，保持改动聚焦。按调用梳理多条依赖链。保留其余冻结文字；";
  const suffix="\n[后台结果] bash 默认前台同步等待 10s；速览进度用 bash_poll(wait=0)，不要循环 bash_poll；保留10s\nFROZEN TAIL";
  const task={taskId:"worker",frozenSystem:prefix+legacy+suffix};
  const next=upgradeFrozenBashRules(task)!;
  assert.ok(next.startsWith(prefix));assert.ok(next.endsWith("；保留10s\nFROZEN TAIL"));
  assert.match(next,/结果按先后交回本会话/);assert.equal(next.split(legacy).length,2,"custom text stays verbatim");
  assert.equal(upgradeFrozenBashRules({...task,frozenSystem:next}),next);
  assert.equal(upgradeFrozenBashRules({...task,taskId:undefined}),task.frozenSystem);
  assert.equal(upgradeFrozenBashRules({...task,readOnly:true}),task.frozenSystem);
});
