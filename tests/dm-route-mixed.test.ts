import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,readFile,rm,cp,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawnSync} from "node:child_process";
import {mixedFixture,request,proposal} from "./fixtures/dm-mixed-crash";
import {start} from "./fixtures/dm-route-crash";
import {Tools} from "../server/core/tools";
import {seedQuoteFixture} from "./fixtures/dm-quote";
import {OPEN} from "../server/core/dm-route-manifest";
import {queryAuthority} from "../server/core/progressive-query";
import type {Task} from "../server/core/employee";

function resulting(tasks:Task[],target:string,matter:string,first?:string){
 const a=tasks.filter(t=>t.parentId===target);
 const b=tasks.filter(t=>t.text.includes("Delta"));
 assert.equal(a.length,1,JSON.stringify(tasks.map(t=>[t.title,t.parentId,t.matterId])));
 assert.equal(b.length,1,"new independent item must also be created");
 assert.equal(a[0].matterId,matter,"existing named matter must remain the same");
 assert(b[0].matterId&&b[0].matterId!==matter&&!b[0].parentId);
 if(first)assert.equal(a[0].id,first,"already executed continuation cannot be duplicated");
}

test("one natural message continues the named existing matter and independently dispatches its new item",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-mixed-normal-"));t.after(()=>rm(dir,{force:true,recursive:true}));
 const f=await mixedFixture(dir);t.after(()=>f.stop());
 await f.engine.run(f.dm.id,{role:"user",actorId:"owner",text:request});
 const tasks=(await f.bot.state({runs:false})).tasks;
 console.log("MIXED_NORMAL",JSON.stringify({tasks:tasks.map(t=>({title:t.title,parent:t.parentId,matter:t.matterId})),target:f.A.matterId,rounds:f.rounds()}));
 assert.equal(tasks.length,5);resulting(tasks,f.A.id,f.A.matterId!);assert.equal(f.rounds(),2);
 const delta=tasks.find(t=>t.text.includes("Delta"))!;assert(delta.querySource?.itemSpan);
 const profile=await f.bot.profile(),authority=await queryAuthority(f.store,delta,profile);
 assert(authority?.includes("另外调查 Delta 的现价")&&!authority.includes("继续 Alpha 的现价调查"));
 assert.equal(await queryAuthority(f.store,{...delta,querySource:{...delta.querySource!,itemSpan:{...delta.querySource!.itemSpan!,digest:"wrong"}}},profile),undefined);
 assert.equal(await queryAuthority(f.store,{...delta,querySource:{...delta.querySource!,itemSpan:{...delta.querySource!.itemSpan!,start:0}}},profile),undefined);
 // Actual workers independently read new observations from the local fixture.
 for(const key of ["Alpha","Delta"]){
  const task=tasks.find(t=>key==="Alpha"?t.parentId===f.A.id:t.text.includes("Delta"))!;
  assert(task&&!task.text.includes(key==="Alpha"?"另外调查 Delta":"继续 Alpha"));
  const fresh=key+" CURRENT_PRICE="+(key==="Alpha"?11:23),path=join(dir,key+".txt");await writeFile(path,fresh);
  let rounds=0,prompt="";
  f.engine.providers.chat=async(_m,_s,rows)=>{
   if(rounds++===0){prompt=rows.map(r=>r.text||"").join("\n");return {role:"assistant",calls:[{id:"fresh-local",name:"read",arguments:{path}}]};}
   const receipt=rows.findLast(r=>r.role==="tool"&&r.callId==="fresh-local");assert(receipt&&!receipt.error&&receipt.text?.includes(fresh));
   return {role:"assistant",calls:[{id:"new-completion",name:"task_complete",arguments:{summary:fresh,evidence:fresh,deliverableRefs:[]}}]};
  };
  await f.bot.updateTask(task.id,t=>{t.status="running";});f.bot.busy.set(task.id,{computer:false,session:""});
  try{await f.bot.run((await f.bot.findTask(task.id))!);}finally{f.bot.busy.delete(task.id);}
  const sibling=key==="Alpha"?"另外调查 Delta 的现价":"继续 Alpha 的现价调查",leak=prompt.indexOf(sibling);
  if(leak>=0)console.log("MIXED_WORKER_SCOPE",key,JSON.stringify(prompt.slice(Math.max(0,leak-280),leak+280)));
  assert(leak<0,"sibling instructions must not enter worker");
  assert.equal(rounds,2);const done=await f.bot.findTask(task.id);assert.equal(done?.status,"done");assert(done?.result?.includes(fresh));
 }
 const rows=(await f.store.sharedMessages(f.dm.id)).rows;assert.equal(rows.filter(r=>r.role==="user"&&r.text===request).length,1);
});

test("mixed follow-up and new item replay only the missing dispatch after real SIGKILL",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-mixed-crash-"));t.after(()=>rm(dir,{force:true,recursive:true}));
 const child=spawnSync(process.execPath,["--import","tsx","tests/fixtures/dm-mixed-crash.ts","mixed-kill",dir],{encoding:"utf8",timeout:30000});
 assert.equal(child.signal,"SIGKILL",child.stderr);
 const [eid,dm,target,matter]=JSON.parse(await readFile(join(dir,"mixed-ids.json"),"utf8"));
 const f=await start(join(dir,"state.db"));t.after(()=>f.stop());const bot=await f.engine.employee.for(eid);
 const before=(await bot.state({runs:false})).tasks;const [open]=await f.store.objects(OPEN);
 assert.equal(before.length,4);await Promise.all([f.engine.restoreDmRoutes(),f.engine.restoreDmRoutes()]);await f.engine.restoreDmRoutes();
 const after=(await bot.state({runs:false})).tasks;
 console.log("MIXED_CRASH",JSON.stringify({prior:before.length,open:!!open,after:after.length,targetMatter:matter,childMatter:after.find(t=>t.parentId===target)?.matterId}));
 assert(open,"whole mixed plan must persist before dispatch");assert.equal(after.length,5);resulting(after,target,matter,before.find(t=>t.parentId===target)?.id);
 const rows=(await f.store.sharedMessages(dm)).rows;assert.equal(rows.filter(r=>r.role==="user"&&r.text===request).length,1);
 for(const id of ["mixed-continue","mixed-new"])assert.equal(rows.filter(r=>r.role==="tool"&&r.callId===id&&!r.error).length,1);
});

test("new-first interrupted mixed group resumes only the bound current target, and a stale version is not replayed",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-mixed-reverse-"));t.after(()=>rm(dir,{force:true,recursive:true}));
 const child=spawnSync(process.execPath,["--import","tsx","tests/fixtures/dm-mixed-crash.ts","mixed-kill-reverse",dir],{encoding:"utf8",timeout:30000});
 assert.equal(child.signal,"SIGKILL",child.stderr);
 const [eid,dm,target,matter]=JSON.parse(await readFile(join(dir,"mixed-ids.json"),"utf8"));
 const staleDir=await mkdtemp(join(tmpdir(),"vega-mixed-reverse-stale-"));t.after(()=>rm(staleDir,{force:true,recursive:true}));
 await cp(dir,staleDir,{recursive:true});
 const stale=await start(join(staleDir,"state.db"));
 try{
  const bot=await stale.engine.employee.for(eid);await bot.updateTask(target,t=>{t.revision=(t.revision||0)+1;});
  await stale.engine.restoreDmRoutes();await stale.engine.restoreDmRoutes();
  const tasks=(await bot.state({runs:false})).tasks;assert.equal(tasks.length,4);assert(!tasks.some(t=>t.parentId===target));
  assert.equal(tasks.filter(t=>t.text.includes("Delta")).length,1);
 }finally{await stale.stop();}
 const f=await start(join(dir,"state.db"));t.after(()=>f.stop());
 const bot=await f.engine.employee.for(eid),before=(await bot.state({runs:false})).tasks;
 assert.equal(before.length,4);assert(!before.some(t=>t.parentId===target));assert((await f.store.objects(OPEN)).length);
 await Promise.all([f.engine.restoreDmRoutes(),f.engine.restoreDmRoutes()]);await f.engine.restoreDmRoutes();
 const tasks=(await bot.state({runs:false})).tasks;resulting(tasks,target,matter);assert.equal(tasks.find(t=>t.text.includes("Delta"))?.id,before.find(t=>t.text.includes("Delta"))?.id);
 const rows=(await f.store.sharedMessages(dm)).rows;assert.equal(rows.filter(r=>r.role==="user"&&r.text===request).length,1);
});
test("malformed or ambiguous mixed proposals cannot partly dispatch before whole-group validation",async t=>{
 for(const kind of ["wrong name","duplicate names","two existing objects in one clause","missing clause","truncated clause","foreign scope","active matter","no new request","postpone","question without punctuation","explicit later start","other old continue no parent","other old update no parent","forbidden new item","bad extension","duplicate matter"]){
  await t.test(kind,async t=>{
   const dir=await mkdtemp(join(tmpdir(),"vega-mixed-fence-"));t.after(()=>rm(dir,{force:true,recursive:true}));
   const f=await seedQuoteFixture(dir);t.after(()=>f.stop());
   let input=request,calls=proposal(f.A.id),round=0;
   if(kind==="wrong name")calls[0].arguments.parentTaskId=f.B.id;
   if(kind==="duplicate names")await f.bot.updateTask(f.B.id,t=>{t.title="Alpha";});
   if(kind==="two existing objects in one clause"){input="继续 Alpha 和 Beta 的现价调查；另外调查 Delta 的现价。";calls[0].arguments.instructions=calls[0].arguments.requestItem="继续 Alpha 和 Beta 的现价调查";}
   if(kind==="missing clause")input+="；另外调查 Epsilon 的现价。";
   if(kind==="truncated clause")calls[0].arguments.requestItem="Alpha";
   if(kind==="foreign scope")await f.bot.updateTask(f.A.id,t=>{t.creatorId="another-user";});
   if(kind==="active matter")await f.bot.updateTask(f.A.id,t=>{t.status="running";});
   if(kind==="no new request"){input="继续 Alpha 的现价调查；另外更新 Alpha 的折扣。";calls[1].arguments.instructions=calls[1].arguments.requestItem="另外更新 Alpha 的折扣";}
   if(kind==="postpone"){input="继续 Alpha 的现价调查（暂不执行）；另外调查 Delta 的现价。";calls[0].arguments.instructions=calls[0].arguments.requestItem="继续 Alpha 的现价调查（暂不执行）";}
   if(kind==="question without punctuation"){input="继续 Alpha 的现价调查吗；另外调查 Delta 的现价。";calls[0].arguments.instructions=calls[0].arguments.requestItem="继续 Alpha 的现价调查吗";}
   if(kind==="explicit later start"){input="继续 Alpha 的现价调查（明天再做）；另外调查 Delta 的现价。";calls[0].arguments.instructions=calls[0].arguments.requestItem="继续 Alpha 的现价调查（明天再做）";}
   if(kind==="other old continue no parent"){input="继续 Alpha 的现价调查；另外继续 Beta 的现价调查。";calls[1].arguments.instructions=calls[1].arguments.requestItem="另外继续 Beta 的现价调查";}
   if(kind==="other old update no parent"){input="继续 Alpha 的现价调查；另外更新 Beta 的现价。";calls[1].arguments.instructions=calls[1].arguments.requestItem="另外更新 Beta 的现价";}
   if(kind==="forbidden new item"){input="继续 Alpha 的现价调查；另外先不调查 Delta 的现价。";calls[1].arguments.instructions=calls[1].arguments.requestItem="另外先不调查 Delta 的现价";}
   if(kind==="bad extension")calls[1].arguments.title=42;
   if(kind==="duplicate matter"){input="继续 Alpha 的现价调查；继续 Alpha 的折扣调查。";calls[1].arguments.instructions=calls[1].arguments.requestItem="继续 Alpha 的折扣调查";calls[1].arguments.parentTaskId=f.A.id;calls[1].arguments.relation="follow_up";}
   f.engine.providers.chat=async()=>round++?{role:"assistant",text:"待确认。"}:{role:"assistant",calls};
   await f.engine.run(f.dm.id,{role:"user",actorId:"owner",text:input});
   assert.equal((await f.bot.state({runs:false})).tasks.length,3,"must not dispatch one sibling");
   assert(!(await f.store.objects(OPEN)).length);
  });
 }
});
test("two distinct existing completed matters can both continue, and worker scope is not expanded by model-written instructions",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-mixed-two-old-"));t.after(()=>rm(dir,{recursive:true,force:true}));const f=await seedQuoteFixture(dir);t.after(()=>f.stop());
 const input="继续 Alpha 的现价和折扣调查；另外继续 Beta 的现价。",calls=proposal(f.A.id);
 calls[0].arguments.requestItem="继续 Alpha 的现价和折扣调查";
 calls[0].arguments.instructions="继续 Alpha 的现价和折扣调查；顺便修改 Gamma 的现价。";
 calls[1].arguments.instructions="另外继续 Beta 的现价；顺便修改 Gamma 的现价。";calls[1].arguments.requestItem="另外继续 Beta 的现价";calls[1].arguments.parentTaskId=f.B.id;calls[1].arguments.relation="follow_up";
 let round=0;f.engine.providers.chat=async()=>round++?{role:"assistant",text:"已开始。"}:{role:"assistant",calls};
 await f.engine.run(f.dm.id,{role:"user",actorId:"owner",text:input});
 const tasks=(await f.bot.state({runs:false})).tasks;assert.equal(tasks.length,5);
 for(const old of [f.A,f.B]){const matches=tasks.filter(t=>t.parentId===old.id);assert.equal(matches.length,1);assert.equal(matches[0].matterId,old.matterId);assert(!matches[0].text.includes("Gamma"));}
 assert.equal(round,2);
});
test("a target revised after validated entire proposal stops only the affected item",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-mixed-late-rev-"));t.after(()=>rm(dir,{recursive:true,force:true}));const f=await mixedFixture(dir);t.after(()=>f.stop());
 const original=Tools.prototype.execute;
 t.mock.method(Tools.prototype,"execute",async function(this:Tools,c:Parameters<Tools["execute"]>[0],...rest:any[]){
  if(c.id==="mixed-continue"){assert((await f.store.objects(OPEN)).length);await f.bot.updateTask(f.A.id,t=>{t.revision=(t.revision||0)+1;});}
  return await (original as any).call(this,c,...rest);
 });
 await f.engine.run(f.dm.id,{role:"user",actorId:"owner",text:request});
 const tasks=(await f.bot.state({runs:false})).tasks;assert.equal(tasks.length,4);assert(!tasks.some(t=>t.parentId===f.A.id));assert.equal(tasks.filter(t=>t.text.includes("Delta")).length,1);
});
