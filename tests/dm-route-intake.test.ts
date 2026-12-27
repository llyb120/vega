import {test,type TestContext} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,readFile,rm,cp} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {spawnSync} from "node:child_process";
import {start} from "./fixtures/dm-route-crash";
import {request,queuedText} from "./fixtures/dm-route-intake-crash";
import {detachTaskMatter} from "../server/core/matters";
import {INTAKE,OPEN,type RouteIntakeQueue} from "../server/core/dm-route-manifest";

async function killed(t:TestContext,mode:keyof typeof queuedText){
 const dir=await mkdtemp(join(tmpdir(),"vega-route-intake-"));t.after(()=>rm(dir,{recursive:true,force:true}));
 const child=spawnSync(process.execPath,["--import","tsx","tests/fixtures/dm-route-intake-crash.ts","intake-kill",dir,mode],{encoding:"utf8",timeout:30000});
 assert.equal(child.signal,"SIGKILL",child.stderr+"\n"+child.stdout);
 return {dir,ids:JSON.parse(await readFile(join(dir,"intake-ids.json"),"utf8"))};
}
const until=async(p:()=>Promise<boolean>)=>{const deadline=Date.now()+10000;while(Date.now()<deadline){if(await p())return;await new Promise(r=>setTimeout(r,10));}assert.fail("accepted route input did not settle");};

test("HTTP200 input acknowledged during a durable local dispatch survives actual SIGKILL; conflicting intake fences pending recovery", {timeout:120000},async t=>{
 const results=[];
 for(const mode of ["disjoint","overlap","unknown","conflict","global","attachment","quote","multiple"] as const){
  const {dir,ids}=await killed(t,mode);
  const f=await start(join(dir,"state.db"));
  try{
   const bot=await f.engine.employee.for(ids.employee),before=(await bot.state({runs:false})).tasks;
   const ABefore=before.filter(t=>t.parentId===ids.A);assert.equal(ABefore.length,1);
   const q=await f.store.object<RouteIntakeQueue>(INTAKE,ids.sid);
   assert.equal(q?.items.length,mode==="multiple"?2:1,"HTTP200 and retry must leave an exact durable single intake before restart");
   let rounds=0;
   f.engine.providers.chat=async(_model,_system,rows)=>{
    rounds++;
    if(mode==="disjoint"&&rounds===1){
      assert(rows.some(r=>r.text?.includes("[当前事项回复]")));
      assert(rows.some(r=>r.role==="user"&&r.text?.includes(queuedText[mode])));
      return {role:"assistant",calls:[{id:"new-C-once",name:"employee_task_create",arguments:{instructions:queuedText[mode],parentTaskId:ids.C,relation:"follow_up"}}]};
    }
    return {role:"assistant",text:"收到本次独立回复。"};
   };
   await Promise.all([f.engine.restoreDmRoutes(),f.engine.restoreDmRoutes()]);await f.engine.restoreDmRoutes();
   await until(async()=>!f.engine.active.has(ids.sid)&&!(await f.store.object(INTAKE,ids.sid)));
   const tasks=(await bot.state({runs:false})).tasks,rows=(await f.store.sharedMessages(ids.sid)).rows;
   const AAfter=tasks.filter(t=>t.parentId===ids.A);assert.equal(AAfter.length,1);assert.equal(AAfter[0]?.id,ABefore[0]?.id);
   assert.equal(rows.filter(r=>r.role==="user"&&r.text===request).length,1);
   const intake=rows.filter(r=>r.role==="user"&&r.clientMessageId===ids.clientMessageId);
   const beta=tasks.filter(t=>t.parentId===ids.B).length;
   results.push({mode,intake:intake.length,beta,rounds});
   console.log("ROUTE_INTAKE",JSON.stringify({mode,storedBefore:ids.storedBefore,intake:intake.length,beta,rounds}));
   assert.equal(intake[0]?.text,queuedText[mode]);
   assert.equal(rows.filter(r=>r.role==="tool"&&r.callId==="route-intake-A"&&!r.error).length,1);
   assert.equal(rows.filter(r=>r.role==="tool"&&r.callId==="route-intake-B"&&!r.error).length,mode==="disjoint"?1:0);
   if(mode==="disjoint"){
    const child=tasks.filter(t=>t.parentId===ids.C);assert.equal(child.length,1,JSON.stringify(rows.slice(-5).map(r=>[r.role,r.error,r.text?.slice(0,500)])));assert.equal(child[0].matterId,before.find(t=>t.id===ids.C)?.matterId);
    assert.equal(rounds,2,"normal C has its one create and next reply; the recovered B uses no model");
    assert.equal(rows.filter(r=>r.role==="tool"&&r.callId==="new-C-once"&&!r.error).length,1);
   }else if(mode==="attachment"){
    assert.equal(rounds,0,"an interrupted attachment request is retained without speculative rereading");
    const file=intake[0]?.files?.[0];assert(file?.path);assert.equal((await f.store.files.read(file.path)).toString(),"local attachment fixture bytes");
   }else if(mode==="quote"){
    assert.equal(rounds,0);assert.equal(intake[0]?.quote?.seq,ids.quoteSeq);
   }else if(mode==="multiple"){
    assert.equal(rows.filter(r=>r.role==="user"&&r.clientMessageId===ids.clientMessageId+"-second").length,1);
    assert(rounds<=2&&rounds>=1,"each new accepted input is processed via ordinary turns, never a dispatch recovery round");
   }else assert.equal(rounds,1);
   await f.engine.restoreDmRoutes();assert.equal((await bot.state({runs:false})).tasks.length,tasks.length);
  }finally{await f.stop();}
 }
 assert.deepEqual(results.map(({mode,intake,beta})=>({mode,intake,beta})),
  ["disjoint","overlap","unknown","conflict","global","attachment","quote","multiple"].map(mode=>({mode,intake:1,beta:mode==="disjoint"?1:0})));
});

test("accepted intake cannot revive old work after owner/target changes, stop, RSI switch or history deletion", {timeout:90000}, async t=>{
 const {dir,ids}=await killed(t,"disjoint");
 for(const variant of ["disabled","stale-C","stale-B","rsi","foreign-dialog","stopped","cleared"] as const){
  const copy=await mkdtemp(join(tmpdir(),"vega-route-intake-fence-"));t.after(()=>rm(copy,{recursive:true,force:true}));await cp(dir,copy,{recursive:true});
  const f=await start(join(copy,"state.db"));
  try{
   const bot=await f.engine.employee.for(ids.employee);
   if(variant==="disabled")await f.store.run("UPDATE web_users SET disabled=1 WHERE id=?",ids.actor);
   if(variant==="stale-C")await bot.updateTask(ids.C,async task=>{await detachTaskMatter(f.store,ids.employee,ids.actor,task);});
   if(variant==="stale-B")await bot.updateTask(ids.B,task=>{task.revision=(task.revision||0)+1});
   if(variant==="rsi")await bot.updateProfile(p=>{p.rsiEnabled=true});
   if(variant==="foreign-dialog"){const s=await f.store.session(ids.sid);s.botUserId="foreign-synthetic";await f.store.saveSession(s);}
   if(variant==="cleared")await f.store.clearSessionHistory(ids.sid);
   let rounds=0;f.engine.providers.chat=async()=>{rounds++;return {role:"assistant",text:"收到。"};};
   if(variant==="stopped")await f.engine.settleInterruptedSession(ids.sid,"stopped");
   await f.engine.restoreDmRoutes();await f.engine.restoreDmRoutes();
   await until(async()=>!f.engine.active.has(ids.sid)&&!(await f.store.object(INTAKE,ids.sid)));
   const tasks=(await bot.state({runs:false})).tasks,rows=(await f.store.sharedMessages(ids.sid)).rows;
   assert.equal(tasks.filter(t=>t.parentId===ids.A).length,1,variant);
   assert.equal(tasks.filter(t=>t.parentId===ids.B).length,0,variant);
   assert.equal(tasks.filter(t=>t.parentId===ids.C).length,0,variant);
   assert.equal(rounds,variant==="stale-B"?1:0,variant);
   assert.equal(rows.filter(r=>r.clientMessageId===ids.clientMessageId).length,variant==="foreign-dialog"||variant==="cleared"?0:1,variant);
   assert.equal(await f.store.object(OPEN,ids.sid),undefined);
  }finally{await f.stop();}
 }
});

test("ordinary live H3 steer after A enqueue keeps one accepted bubble and exactly one subsequent conversation turn", {timeout:90000},async t=>{
 for(const mode of ["disjoint","overlap"] as const){
  const dir=await mkdtemp(join(tmpdir(),"vega-route-intake-live-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const child=spawnSync(process.execPath,["--import","tsx","tests/fixtures/dm-route-intake-crash.ts","intake-live",dir,mode],{encoding:"utf8",timeout:30000});
  assert.equal(child.status,0,child.stderr+"\n"+child.stdout);assert.equal(child.signal,null);
 }
});


test("a valid other matter selection cannot override a conflicting or unproved textual scope", {timeout:90000},async t=>{
 const outcomes=[];
 for(const mode of ["ordinalMixed","ordinalOnly","ordinalEn","implicitConjunction"] as const){
  const {dir,ids}=await killed(t,mode),f=await start(join(dir,"state.db"));
  try{
   const bot=await f.engine.employee.for(ids.employee);let rounds=0;
   f.engine.providers.chat=async()=>{rounds++;return {role:"assistant",text:"收到本次回复。"};};
   await f.engine.restoreDmRoutes();await until(async()=>!f.engine.active.has(ids.sid)&&!(await f.store.object(INTAKE,ids.sid)));
   const tasks=(await bot.state({runs:false})).tasks,rows=(await f.store.sharedMessages(ids.sid)).rows;
   assert.equal(rows.filter(r=>r.clientMessageId===ids.clientMessageId).length,1);
   assert.equal(tasks.filter(t=>t.parentId===ids.A).length,1);assert.equal(rounds,1);
   outcomes.push([mode,tasks.filter(t=>t.parentId===ids.B).length]);
  }finally{await f.stop();}
 }
 console.log("INTAKE_ORDINAL_SCOPE",JSON.stringify(outcomes));
 assert.deepEqual(outcomes,[["ordinalMixed",0],["ordinalOnly",0],["ordinalEn",0],["implicitConjunction",0]]);
});

test("a later history-only attachment does not swallow an earlier valid acknowledged conversation reply after restart", {timeout:60000},async t=>{
 const {dir,ids}=await killed(t,"safeThenAttachment"),f=await start(join(dir,"state.db"));t.after(()=>f.stop());
 const bot=await f.engine.employee.for(ids.employee);let rounds=0;
 f.engine.providers.chat=async()=>{rounds++;return {role:"assistant",text:"本次 Gamma 查询的正常回复。"};};
 await f.engine.restoreDmRoutes();await until(async()=>!f.engine.active.has(ids.sid)&&!(await f.store.object(INTAKE,ids.sid)));
 const tasks=(await bot.state({runs:false})).tasks,rows=(await f.store.sharedMessages(ids.sid)).rows;
 const first=rows.find(r=>r.clientMessageId===ids.clientMessageId),second=rows.find(r=>r.clientMessageId===ids.clientMessageId+"-second");
 console.log("INTAKE_MIXED_HISTORY_ONLY",JSON.stringify({rounds,first:first?.seq,second:second?.seq,replies:rows.filter(r=>r.role==="assistant"&&r.replyToSeq&&r.replyToSeq>=(first?.seq||0)).map(r=>[r.replyToSeq,r.text])}));
 assert(first&&second);assert.equal(tasks.filter(t=>t.parentId===ids.B).length,0);
 assert(rows.some(r=>r.role==="assistant"&&r.replyToSeq===first.seq&&r.text==="本次 Gamma 查询的正常回复。"),"the first safe input has its own actual reply");
 assert(rows.some(r=>r.role==="assistant"&&r.replyToSeq===second.seq&&r.text?.includes("未自动执行")));
 assert.equal(rounds,1);
});
