import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Store} from "../server/core/store";
import {Auth} from "../server/core/auth";
import {matterExecutionTargets} from "../server/core/matter-execution-records";

test("matter execution targets use exact task bindings, real sessions and the raw reader grant, not task visibility",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"matter-exact-record-")),store=await Store.open(join(dir,"test.db"));
 t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
 const auth=new Auth(store,"fixture"),owner=await auth.add({username:"owner",role:"admin",password:"long-password-owner"}),other=await auth.add({username:"other",role:"operator",password:"long-password-other"});
 const emp="one-test-employee",task="task-x",source={task,title:"Human task title, not session metadata"};
 await store.save("employee",emp,{id:emp,ownerId:owner.id});
 const create=(fields:object={})=>store.newSession({cwd:dir,ownerId:owner.id,employeeId:emp,taskId:task,...fields});
 const work=await create(),previous=await create({employeeId:undefined}),wrongTask=await create({taskId:"unrelated"}),wrongBot=await create({employeeId:"another"}),dm=await create({botUserId:owner.id}),phase=await create({phaseRole:"review"}),unlinked=await create();
 const ids=[work.id,previous.id,wrongTask.id,wrongBot.id,dm.id,phase.id,"missing"];
 await store.putEmployeeTask(emp,task,true,100,JSON.stringify({id:task,employeeId:emp,workSession:work.id,legacyWorkSession:previous.id,previousSessions:ids}));
 const found=await matterExecutionTargets(store,auth,owner,emp,[source]);
 assert.deepEqual(found.map(r=>[r.session,r.kind]),[[work.id,"work"],[previous.id,"previous"]]);assert(!found.some(x=>x.session===unlinked.id));
 assert.deepEqual(await matterExecutionTargets(store,auth,other,emp,[source]),[]);
 assert.deepEqual(await matterExecutionTargets(store,auth,owner,"another",[source]),[]);
 assert.deepEqual(await matterExecutionTargets(store,auth,owner,emp,[{...source,task:"absent"}]),[]);
 await store.deleteSession(work.id);assert.deepEqual((await matterExecutionTargets(store,auth,owner,emp,[source])).map(r=>r.session),[previous.id]);
});
