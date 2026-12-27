import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,readFile,rm,cp} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {spawnSync} from "node:child_process";
import {OPEN,enterRoute,routeForRecovery} from "../server/core/dm-route-manifest";
import {calls,request,start} from "./fixtures/dm-route-crash";
test("one author bubble, replay only missing local dispatch after SIGKILL between A and B",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-route-crash-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const child=spawnSync(process.execPath,["--import","tsx","tests/fixtures/dm-route-crash.ts","crash",dir],{encoding:"utf8",timeout:30000});
  assert.equal(child.signal,"SIGKILL",child.stderr);
  const [eid,dm]=JSON.parse(await readFile(join(dir,"ids.json"),"utf8"));
  // Each scenario starts from the same real post-kill SQLite/WAL image.
  const clone=await mkdtemp(join(tmpdir(),"vega-route-fences-"));t.after(()=>rm(clone,{recursive:true,force:true}));
  for(const which of ["disabled","new-human","shared","stopped","rsi","entered","history","wrong-call"]){
    const db=join(clone,which);await cp(dir,db,{recursive:true});
    const f=await start(join(db,"job.db"));
    try{
      const emp=await f.engine.employee.for(eid),session=await f.store.session(dm);
      const [open]=await f.store.objects<{sid:string;batch:number}>(OPEN);assert(open,"A+B plan persisted before A");
      if(which==="disabled")await f.store.run("UPDATE web_users SET disabled=1 WHERE id=?","owner");
      if(which==="new-human")await f.store.append(dm,{role:"user",actorId:"owner",text:"Cancel the second page."});
      if(which==="shared"){session.botUserId="someone-else";await f.store.saveSession(session);}
      if(which==="rsi")await emp.updateProfile(p=>{p.rsiEnabled=true;});
      if(which==="entered"){const b=await routeForRecovery(f.store,dm,open.batch,calls[1]);assert(b);await enterRoute(f.store,b,calls[1]);}
      if(which==="history")await f.store.append(dm,{role:"system",newSession:true,text:"new context"});
      if(which==="wrong-call"){const original=await f.store.message(dm,open.batch);assert(original);original.calls![1].arguments.instructions="Tampered content";
        await f.store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify(original),dm,open.batch);}
      if(which==="stopped")await f.engine.settleInterruptedSession(dm,"stopped");else await f.engine.restoreDmRoutes();
      await f.engine.restoreDmRoutes();
      assert.equal((await emp.state({runs:false})).tasks.length,1,which+" did not reauthorize B");
    }finally{await f.stop();}
  }
  const f=await start(join(dir,"job.db"));t.after(()=>f.stop());
  const emp=await f.engine.employee.for(eid);
  const before=(await emp.state({runs:false})).tasks;
  assert.equal(before.length,1,"fixture must terminate after exactly one committed enqueue");
  await Promise.all([f.engine.restoreDmRoutes(),f.engine.restoreDmRoutes()]);
  await f.engine.restoreDmRoutes();
  const after=(await emp.state({runs:false})).tasks;
  assert.equal(after.length,2,"unstarted Beta should be resumed once");
  assert(after.some(v=>v.id===before[0].id));
  const rows=(await f.store.sharedMessages(dm)).rows;
  assert.equal(rows.filter(x=>x.role==="user"&&x.text===request).length,1);
  for(const c of calls)assert.equal(rows.filter(x=>x.role==="tool"&&x.callId===c.id&&!x.error).length,1);
});
