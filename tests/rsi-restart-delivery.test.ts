import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Engine } from "../server/core/engine";
import { Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { workerOwner } from "./worker-fixture";
import { projectRsiStatus } from "../server/core/rsi-status";

const body = "服务中断：原会话续做。诊断结果尚待核查。";
const call = (id: string, name: string, args: any) => ({ role: "assistant", calls: [{ id, name, arguments: args }] });
const owner = "rsi-fixture-owner";
const sleep = (ms:number) => new Promise<void>(r=>setTimeout(r,ms));
async function until(fn:()=>boolean|Promise<boolean>, label:string) {
  const end=Date.now()+12000;while(Date.now()<end){if(await fn())return;await sleep(20);}throw Error(label);
}

/** Real SQLite, real Engine and authentic owner grant. Only the provider
 * response is deterministic. A shutdown aborts an actual in-flight turn;
 * a new Engine/Store recovers the same persisted work, not a fabricated flag. */
async function fixture(t:TestContext, interrupt=true, decision=false, revokeBefore=false) {
  const dir=await mkdtemp(join(tmpdir(),"rsi-restart-gap-"));const db=join(dir,"state.db"), file=join(dir,"diagnostic.json");
  await writeFile(file,'{"deliveredRuns":1,"verified":false}\n');
  const oldRoot=process.env.VEGA_WORKSPACE_ROOT;process.env.VEGA_WORKSPACE_ROOT=dir;
  let store=await Store.open(db);
  await workerOwner(store,owner);
  await store.put("models.dev",{at:Date.now(),data:{}});
  await store.put("config",{model:"p/m",scenes:{lightweight:["p/m"],coding:["p/m"],computer:["p/m"]},scheduler:{globalSlots:4,perEmployeeSlots:4},provider:{p:{api:"openai-completions",baseURL:"http://127.0.0.1:1",models:{m:{limit:{context:128000,output:8192}}}}}});
  async function open(s:Store){const e=await Engine.create(s,new Catalog(s,new Subscriptions(s,"")),new Chrome(s,new ChromeBridge(false,""),""));e.employee.closed=true;e.employee.wake=()=>{};return e;}
  let engine=await open(store),closed=false;
  t.after(async()=>{try{if(!closed){await engine.close();await store.close();}}finally{if(oldRoot===undefined)delete process.env.VEGA_WORKSPACE_ROOT;else process.env.VEGA_WORKSPACE_ROOT=oldRoot;await rm(dir,{recursive:true,force:true,maxRetries:4,retryDelay:100});}});
  const profile=await engine.employee.create({name:"RSI restart fixture",cwd:dir},owner);
  let employee=await engine.employee.for(profile.id);employee.wake=()=>{};
  await employee.updateProfile(p=>{p.experimentalAlignment=false;});
  await employee.control({action:"settings",rsiEnabled:true},undefined,true,undefined,{source:"ui_control",actorId:owner});
  const dm=await employee.chat(owner);
  engine.providers.chat=async()=>({role:"assistant",text:"已收到。"});
  await engine.run(dm.id,{role:"user",actorId:owner,text:"持续检查测试日志"});
  const plan=(await employee.state()).tasks.find(x=>x.rsi?.kind==="plan");assert(plan?.schedule&&plan.rsi?.source==="chat");
  let workId="",entered=false,firstRead=false,attempts=0,revokePoint=false;
  let phase:"before"|"gaps"|"success"|"decision"="before";
  const provider:Engine["providers"]["chat"]=async(_m,_sys,history,_defs,signal,_emit,key)=>{
    const session=await store.session(key!);const task=session.taskId?await employee.findTask(session.taskId):undefined;assert(task?.rsi);
    if(task.rsi.kind==="scan") {
      if(!history.some(x=>x.role==="tool"&&x.callId==="fixture-dispatch"))return call("fixture-dispatch","employee_task_create",{instructions:"核查本机合成交付统计诊断，报告实际记录值及验证状态，不发远端。",dedupeKey:"fixture-statistics",objective:{reason:"统计需核实",acceptance:"报告本机诊断记录值和验证状态，不虚报"}});
      return call("fixture-checkpoint","rsi_checkpoint",{state:"review",focus:"交付统计",observation:"发现需核实的诊断",next:"核对工作结果"});
    }
    assert.equal(task.rsi.kind,"work");assert.equal(task.id,workId);
    if(!firstRead){firstRead=true;return call("initial-read","read",{path:file});}
    if(phase==="before"&&interrupt){entered=true;return await new Promise((_r,j)=>{const stop=()=>j(signal.reason||Error("interrupted"));if(signal.aborted)stop();else signal.addEventListener("abort",stop,{once:true});});}
    if(phase==="decision")return call("decision","task_ask_user",{question:"原统计结果涉及两个定义，是否按全部记录还是仅已交付记录核对？",options:[{label:"全部记录"},{label:"仅已交付记录"}]});
    if(phase==="success"){
      // Read the actual current source again, but do not replay an unknown
      // external write. This is a deliberate newly authorized observation.
      const rows=await store.messages(key!);
      const reread=rows.findLast(x=>x.role==="tool"&&x.callId==="reconcile-read"&&!x.error);
      if(!reread)return call("reconcile-read","read",{path:file});
      const finalBody="已实际读取本机合成诊断：deliveredRuns 为 1，verified 为 false。该记录的读取已核实；并未声称已修改、通过测试或发布。";
      const report=rows.find(m=>m.role==="assistant"&&m.text===finalBody&&m.model);
      if(!report)return {...call("record-final-report","task_progress",{message:"读取并核对本机合成诊断的真实值与验证状态。"}),model:"p/m",text:finalBody};
      return call("valid-completion","task_complete",{summary:"已实际核对合成诊断",evidence:"main#"+reread.seq,deliverableRefs:[report.seq]});
    }
    if(revokeBefore&&attempts===2){revokePoint=true;return await new Promise((_r,j)=>{const stop=()=>j(signal.reason||Error("revoked"));if(signal.aborted)stop();else signal.addEventListener("abort",stop,{once:true});});}
    ++attempts;if(attempts>7)throw Error("unbounded same-gap retries");
    const report=(await store.messages(key!)).find(r=>r.role==="assistant"&&r.text===body);
    return {...call("bad-completion-"+attempts,"task_complete",{summary:"仍缺真实统计核查依据",evidence:"main#999999",...(report&&{deliverableRefs:[report.seq]})}),model:"p/m",text:report?"":body};
  };
  engine.providers.chat=provider;
  await employee.tick(Math.max(Date.now(),plan.schedule.dueAt),{maxClaim:1});
  assert(await employee.waitIdle(12000),"real scan finished");
  const works=(await employee.state()).tasks.filter(x=>x.rsi?.kind==="work");assert.equal(works.length,1);workId=works[0].id;
  const grant=plan.id,matter=works[0].matterId;
  const tick=async()=>{const work=(await employee.findTask(workId))!;await employee.tick(Math.max(Date.now(),work.nextCheckAt||0),{maxClaim:1});};
  if(!interrupt){phase="gaps";await tick();assert(await employee.waitIdle(12000));}
  else{
    await tick();await until(()=>entered,"actual provider did not block after initial read");
    const first=(await employee.findTask(workId))!;assert(first.workSession);assert.equal(first.status,"running");
    assert((await store.messages(first.workSession)).some(m=>m.role==="tool"&&m.callId==="initial-read"&&!m.error&&m.text?.includes("deliveredRuns")),"actual read receipt before interruption");
    await engine.close();assert.equal((await employee.findTask(workId))?.status,"running");
    assert((await store.messages(first.workSession)).some(m=>m.runtime==="turn_aborted"),"real shutdown abort marker");
    await store.close();closed=true;
    store=await Store.open(db);engine=await open(store);closed=false;
    employee=await engine.employee.for(profile.id);employee.wake=()=>{};engine.providers.chat=provider;
    phase=decision?"decision":"gaps";await engine.employee.start();clearTimeout(engine.employee.timer);engine.employee.closed=true;
    const recovered=(await employee.findTask(workId))!;assert.equal(recovered.status,"recovering");assert.equal(recovered.recovery?.kind,"restart");assert.equal(recovered.workSession,first.workSession);
    await tick();if(revokeBefore){await until(()=>revokePoint,"two rejected completions before real owner stop");await employee.control({action:"settings",rsiEnabled:false},undefined,true,undefined,{source:"ui_control",actorId:owner});}
    assert(await employee.waitIdle(12000));
  }
  return {get store(){return store;},get employee(){return employee;},get attempts(){return attempts;},workId,grant,matter,tick,success(){phase="success";},
    async status(){const current=await employee.state();const p=current.tasks.find(x=>x.id===grant)!;return projectRsiStatus(store,employee.employeeId,owner,p,await employee.profile(),true,current.tasks);},
    async reopen(){await engine.close();await store.close();closed=true;store=await Store.open(db);engine=await open(store);closed=false;
      employee=await engine.employee.for(profile.id);employee.wake=()=>{};engine.providers.chat=provider;await engine.employee.start();clearTimeout(engine.employee.timer);engine.employee.closed=true;},
    async disable(){await employee.control({action:"settings",rsiEnabled:false},undefined,true,undefined,{source:"ui_control",actorId:owner});}};
}

test("restart host-gap on an active RSI worker continues the exact original work once, not a new matter or delivery",{timeout:60000},async t=>{
  const f=await fixture(t),first=(await f.employee.findTask(f.workId))!;
  assert.equal(first.status,"queued","authorized interrupted RSI worker must not be abandoned at first repeated host-gap pause: "+JSON.stringify({attempts:f.attempts,status:first.status,recovery:first.recovery,waiting:first.waiting,reviewFailures:first.reviewFailures,rows:(await f.store.messages(first.workSession!)).slice(-5).map(r=>({role:r.role,name:r.name,text:r.text?.slice(0,400),error:r.error,runtime:r.runtime}))}));
  assert.equal(first.reviewFailures?.count,3);assert.equal(first.deliveryReviewStatus,"host_gaps");assert(!first.deliverable&&!first.delivered&&!first.approvedPartial);
  assert.equal((await f.status())?.state,"working","owner-facing RSI is still working, not an unnecessary attention request");
  assert.equal(first.rsi?.planId,f.grant);assert.equal(first.matterId,f.matter);assert(first.workSession);assert.equal(f.attempts,3);
  f.success();await f.tick();assert(await f.employee.waitIdle(12000));
  const done=(await f.employee.findTask(f.workId))!;assert.equal(done.status,"done",JSON.stringify((await f.store.messages(done.workSession!)).slice(-4).map(m=>({role:m.role,name:m.name,text:m.text?.slice(0,350),error:m.error}))));assert.equal(done.workSession,first.workSession);assert.equal(done.matterId,f.matter);assert.equal(done.deliveryReviewStatus,"host_checked");assert.match(done.deliverable||"",/deliveredRuns 为 1，verified 为 false/);assert(!done.deliverable?.includes("服务中断：原会话续做"),"never publish the unverified recovery draft as the result");
  assert.equal((await f.employee.state()).tasks.filter(t=>t.rsi?.kind==="work").length,1);
  const rows=await f.store.messages(first.workSession!);assert.equal(rows.filter(m=>m.role==="tool"&&m.callId==="initial-read").length,1);assert.equal(rows.filter(m=>m.role==="tool"&&m.callId==="reconcile-read").length,1);
  assert.equal(rows.filter(m=>m.role==="tool"&&m.name==="task_complete"&&m.text?.includes("delivery_evidence_missing")).length,3);
});

test("an unchanged restart gap still parks after the bounded same-session continuation",{timeout:60000},async t=>{
  const f=await fixture(t),before=(await f.employee.findTask(f.workId))!;assert.equal(before.status,"queued");
  await f.reopen();assert.equal((await f.employee.findTask(f.workId))?.rsi?.restartGapScope,before.rsi?.restartGapScope,"one-turn budget is durable across restart");
  await f.tick();assert(await f.employee.waitIdle(12000));const held=(await f.employee.findTask(f.workId))!;
  assert.equal(held.status,"review_paused");assert.equal(held.nextCheckAt,0);assert.equal((await f.status())?.state,"needs_owner");assert.equal(held.reviewFailures?.count,4);assert.equal(f.attempts,4);assert(!held.deliverable&&!held.approvedPartial);
  assert.equal(held.workSession,before.workSession);assert.equal((await f.employee.state()).tasks.filter(t=>t.rsi?.kind==="work").length,1);
  await f.tick();assert.equal(f.attempts,4,"a paused hard gap is not silently reopened");
});

test("ordinary fresh RSI evidence failures retain the existing hard-gap pause",{timeout:60000},async t=>{
  const f=await fixture(t,false),held=(await f.employee.findTask(f.workId))!;
  assert.equal(held.status,"review_paused");assert.equal(held.reviewFailures?.count,3);assert.equal(f.attempts,3);assert(!held.deliverable&&!held.approvedPartial);assert.equal(held.nextCheckAt,0);
});


test("owner disabling RSI before the queued reconciliation fences the original grant",{timeout:60000},async t=>{
  const f=await fixture(t),queued=(await f.employee.findTask(f.workId))!;assert.equal(queued.status,"queued");
  await f.disable();await f.tick();assert.equal(f.attempts,3,"revoked grant did not execute another verification turn");
  const halted=(await f.employee.findTask(f.workId))!;assert(!halted.delivered&&!halted.approvedPartial);assert.equal(halted.workSession,queued.workSession);
});

test("a real user decision after a service interruption waits for the owner instead of auto-resuming",{timeout:60000},async t=>{
  const f=await fixture(t,true,true),held=(await f.employee.findTask(f.workId))!;
  assert.equal(held.status,"waiting");assert.match(held.waiting||"",/两个定义/);assert.equal(held.rsi?.restartGapScope,undefined);assert.equal((await f.status())?.state,"needs_owner");
  await f.tick();assert.equal((await f.employee.findTask(f.workId))?.status,"waiting");assert.equal(f.attempts,0);
});


test("owner revoking the live grant before the repeated-gap threshold cannot create a reconciliation",{timeout:60000},async t=>{
  const f=await fixture(t,true,false,true),halted=(await f.employee.findTask(f.workId))!;
  assert.equal(f.attempts,2);assert.equal(halted.rsi?.restartGapScope,undefined);assert(!halted.deliverable&&!halted.approvedPartial);
  await f.tick();assert.equal(f.attempts,2,"no continuation or third completion after revocation");
});
