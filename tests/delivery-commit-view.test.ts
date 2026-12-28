import test from "node:test";
import assert from "node:assert/strict";
import {Store} from "../server/core/store";
import {RETIRED_SESSION_CONTEXT,RETIRED_TASK_HISTORY} from "../server/core/retired-task-history";
import {outsideTransaction} from "../server/core/db";
async function fixture(){
  const store=await Store.open(":memory:");
  await store.save("employee","bot",{id:"bot",ownerId:"alice"});
  const root=await store.newSession({taskId:"task",employeeId:"bot",ownerId:"alice"});
  const child=await store.newSession({taskId:"task",employeeId:"bot",ownerId:"alice",phaseParent:root.id,stageSource:root.id});
  const foreign=await store.newSession({taskId:"other",employeeId:"foreign",ownerId:"bob"});
  const task={id:"task",owner:{token:"alice"},revision:0,workSession:root.id};
  await store.putEmployeeTask("bot",task.id,true,Date.now(),JSON.stringify(task));
  const scope={sessions:[root.id,child.id],taskId:task.id,objects:[
    {kind:"employee",id:"bot"},{kind:RETIRED_TASK_HISTORY,id:task.id},
    {kind:RETIRED_SESSION_CONTEXT,id:root.id},{kind:RETIRED_SESSION_CONTEXT,id:child.id},
  ]};
  return {store,root,child,foreign,task,scope};
}
test("delivery read view is bounded to explicit live dependencies, and never escapes its transaction or invocation",async()=>{
  const {store,root,child,foreign,scope}=await fixture();
  try{
    const all=store.all.bind(store),one=store.one.bind(store);
    let batches=0,corePoints=0,otherPoints=0;
    store.all=(sql,...args)=>{if(sql.includes("delivery_frame_kind")){batches++;assert(args.includes(root.id)&&args.includes(child.id));assert(!args.includes(foreign.id));}return all(sql,...args);};
    store.one=(sql,...args)=>{
      if(sql==="SELECT data FROM sessions WHERE id=?"||sql==="SELECT employee,data FROM employee_tasks WHERE id=?"||
        sql==="SELECT data FROM objects WHERE kind=? AND id=?"){
        if(args.includes(foreign.id))otherPoints++;else corePoints++;
      }return one(sql,...args);
    };
    await store.withDeliveryCommitFrameRead(scope,async()=>{await store.session(root.id);return true;});
    assert.equal(batches,0);assert.equal(corePoints,1);
    let later:()=>Promise<void>;
    await store.transaction(async()=>{
      assert.equal(await store.withDeliveryCommitFrameRead(scope,async()=>{
        const row=await store.session(root.id);row.ownerId="tampered-local-copy";
        assert.equal((await store.session(root.id)).ownerId,"alice");
        assert.equal((await store.session(child.id)).phaseParent,root.id);
        assert.equal((await store.employeeTask("task"))?.task.revision,0);
        assert.equal((await store.employeeTask("task"))?.task.revision,0);
        assert.equal((await store.object("employee","bot"))?.ownerId,"alice");
        assert.equal(await store.object(RETIRED_TASK_HISTORY,"task"),undefined);
        assert.equal(await store.object(RETIRED_SESSION_CONTEXT,child.id),undefined);
        assert.equal((await store.session(foreign.id)).ownerId,"bob");
        later=async()=>{assert.equal((await store.session(root.id)).ownerId,"alice");};
        return true;
      }),true);
      assert.equal(batches,1);assert.equal(corePoints,1);assert.equal(otherPoints,1);
      await later!();assert.equal(corePoints,2,"the verification view is already closed, though the writer transaction is still open");
      // Normal publishing after verification remains permitted.
      await store.save("delivery-version","formal",{committed:true});
    });
    assert.deepEqual(await store.object("delivery-version","formal"),{committed:true});
  }finally{await store.close();}
});
test("a live owner/task/cut write or any savepoint invalidates the read view instead of accepting stale scope",async()=>{
  const {store,root,child,task,scope}=await fixture();
  try{
    await store.transaction(async()=>{
      assert.equal(await store.withDeliveryCommitFrameRead(scope,async()=>{
        assert.equal((await store.object("employee","bot"))?.ownerId,"alice");
        await store.save("employee","bot",{id:"bot",ownerId:"bob"});
        assert.equal((await store.object("employee","bot"))?.ownerId,"bob");
        return true;
      }),false);
      // A second invocation gets the live changed owner within this same
      // transaction. A previous frame view never serves a new verification.
      assert.equal(await store.withDeliveryCommitFrameRead(scope,async()=>{assert.equal((await store.object("employee","bot"))?.ownerId,"bob");return true;}),true);
      assert.equal(await store.withDeliveryCommitFrameRead(scope,async()=>{
        assert.equal(await store.object(RETIRED_SESSION_CONTEXT,child.id),undefined);
        await store.transaction(async()=>{await store.save(RETIRED_SESSION_CONTEXT,child.id,{generation:"new",whole:true,ids:[],sources:[]});});
        assert.equal((await store.object(RETIRED_SESSION_CONTEXT,child.id))?.whole,true);return true;
      }),false);
      assert.equal(await store.withDeliveryCommitFrameRead(scope,async()=>{
        assert.equal((await store.employeeTask(task.id))?.task.revision,0);
        // Direct DB mutation must invalidate just as a domain Store write does.
        await store.db.run("UPDATE employee_tasks SET data=? WHERE id=?",[JSON.stringify({...task,revision:1}),task.id]);
        assert.equal((await store.employeeTask(task.id))?.task.revision,1);return true;
      }),false);
      assert.equal(await store.withDeliveryCommitFrameRead(scope,async()=>{
        try{await store.transaction(async()=>{await store.saveSession({...root,ownerId:"invalid"});throw Error("rollback");});}catch{}
        assert.equal((await store.session(root.id)).ownerId,"alice");return true;
      }),false,"returning to the same value after rollback cannot revive a previously captured verification view");
    });
  }finally{await store.close();}
});
test("the delivery read view does not leak to queued unrelated writes, and a direct retirement blocks the next read",async()=>{
  const {store,root,scope}=await fixture();let entered=false;
  let pending:Promise<unknown>|undefined;
  try{
    await store.transaction(async()=>{
      assert.equal(await store.withDeliveryCommitFrameRead(scope,async()=>{
        pending=outsideTransaction(()=>store.transaction(async()=>{
          entered=true;await store.save(RETIRED_SESSION_CONTEXT,root.id,{generation:"after",whole:true,ids:[],sources:[]});
        }));
        assert.equal(await store.object(RETIRED_SESSION_CONTEXT,root.id),undefined);
        assert.equal(entered,false);return true;
      }),true);
      assert.equal(entered,false);
    });
    await pending;assert.equal(entered,true);
    await store.transaction(async()=>{
      assert.equal(await store.withDeliveryCommitFrameRead(scope,async()=>!(await store.object(RETIRED_SESSION_CONTEXT,root.id))?.whole),false);
    });
  }finally{await pending;await store.close();}
});


test("two competing delivery commits re-read live task state and keep one exact published proof version",async()=>{
  const {store,root,scope}=await fixture();
  const {buildHostProofSummary,hostProofCurrent}=await import("../server/core/host-proof");
  const {partialDigest}=await import("../server/core/partial-delivery");
  const {Redactor}=await import("../server/core/util");
  const {saveDeliveryVersion,readHostProofSummary,deliveryProofSlice}=await import("../server/core/delivery-versions");
  try{
    const body="Committed source observation.",signal=new AbortController().signal;
    const task={...(await store.employeeTask("task"))!.task,creatorId:"alice",text:"Observe source",profile:"lightweight",status:"running",createdAt:Date.now(),cwd:process.cwd()};
    await store.putEmployeeTask("bot",task.id,true,task.createdAt,JSON.stringify(task));
    const call={id:"observe",name:"read",arguments:{path:"/fixture/original"}};
    await store.append(root.id,{role:"assistant",calls:[call]});
    const row=await store.append(root.id,{role:"tool",callId:call.id,name:call.name,text:body});
    const proof=await buildHostProofSummary(store,root,task,{disposition:"host_checked",bodyDigest:partialDigest(body),
      proofs:[{ref:"main#"+row.seq,tool:"read",ok:true,result:body}],sources:[{session:root,rows:await store.messages(root.id),after:0}]},new Redactor(),signal);
    assert.ok(proof);
    const attempt=()=>outsideTransaction(()=>store.transaction(async()=>{
      const checked=await store.withDeliveryCommitFrameRead(scope,async()=>{
        const live=(await store.employeeTask(task.id))!.task;
        return live.status==="running"&&live.revision===task.revision&&await hostProofCurrent(store,proof,live,new Redactor(),signal);
      });
      if(!checked)return false;
      const live=(await store.employeeTask(task.id))!.task;
      const saved=await saveDeliveryVersion(store,"bot",live,body,"host_checked" as any,
        undefined,body,undefined,false,undefined,undefined,undefined,proof);
      assert.ok(saved);live.status="done";await store.putEmployeeTask("bot",live.id,true,live.createdAt,JSON.stringify(live));return true;
    }));
    const results=await Promise.all([attempt(),attempt()]);assert.equal(results.filter(Boolean).length,1);
    const live=(await store.employeeTask(task.id))!.task;assert.equal(live.status,"done");assert.equal(live.deliveryVersions?.length,1);
    const version=live.deliveryVersions[0]!;
    assert.equal((await readHostProofSummary(store,"bot",live,version.id,"alice"))?.acceptance.digest,proof.acceptance.digest);
    const ref=proof.acceptance.facts[0]!.proofRef!;
    const page=await deliveryProofSlice(store,"bot",live,version.id,ref,0,"alice",async()=>true);
    assert.equal(page&&"result" in page&&page.result,body);
    assert.equal(await deliveryProofSlice(store,"bot",live,version.id,ref,0,"bob",async()=>true),undefined);
  }finally{await store.close();}
});
