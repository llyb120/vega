import test from "node:test";
import assert from "node:assert/strict";
import {ForegroundCommitAdmission} from "../server/core/foreground-commit-admission";
import {Store} from "../server/core/store";
import {outsideTransaction} from "../server/core/db";

const clearTurn=()=>new Promise<void>(r=>setImmediate(r));
test("foreground local preparation wins actual SQLite admission; later arrivals cannot renew background tickets",async()=>{
  const store=await Store.open(":memory:");const admission=new ForegroundCommitAdmission(2,1000),signal=new AbortController().signal;
  const order:string[]=[];
  const publish=(id:string)=>outsideTransaction(async()=>{
    await admission.beforePublication(signal);
    await store.transaction(async()=>{order.push(id);await store.save("fixture-published",id,{ok:true});});
  });
  try{
    const releaseA=admission.begin("owner-session");
    const first=publish("one");
    const duplicate=admission.begin("owner-session");duplicate(); // does not release or renew the actual lease
    const releaseB=admission.begin("shared-member-session");
    const overflow=admission.begin("other-capacity-excess");overflow();
    const second=publish("two");
    await clearTurn();assert.deepEqual(order.slice(),[]);
    await store.transaction(async()=>{order.push("foreground-A");await store.save("fixture-chat","owner-session",{ok:true});});
    releaseA();await first;assert.deepEqual(order.slice(),["foreground-A","one"]);
    // A later message from the same user is a fresh lease. It was not present
    // when the second publication ticket arrived and cannot extend that wait.
    const later=admission.begin("owner-session");
    await clearTurn();assert.deepEqual(order.slice(),["foreground-A","one"]);
    await store.transaction(async()=>{order.push("foreground-B");await store.save("fixture-chat","shared-member-session",{ok:true});});
    releaseB();await second;assert.deepEqual(order.slice(),["foreground-A","one","foreground-B","two"]);
    later();
    assert.equal((await store.objects("fixture-published")).length,2);
  }finally{admission.close();await store.close();}
});
test("queue cancellation, exception/deadline and restarted store cannot retain or execute a publication ticket",async()=>{
  const admission=new ForegroundCommitAdmission(1,25),signal=new AbortController();
  try{
    admission.begin("abandoned-local-phase");
    const cancelled=new AbortController();
    const a=admission.beforePublication(cancelled.signal),b=admission.beforePublication(signal.signal);
    cancelled.abort(Error("cancel actual publication"));
    await assert.rejects(a,/cancel actual publication/);
    await b; // release on expiry despite an abandoned local phase
    const release=admission.begin("new");release();
    await admission.beforePublication(signal.signal);
    const abortLocal=new AbortController();
    admission.begin("local",abortLocal.signal);
    const c=admission.beforePublication(signal.signal);
    abortLocal.abort();await c;
    admission.begin("close");
    const d=admission.beforePublication(signal.signal);
    admission.close();await assert.rejects(d,/closed/);
    const restarted=new ForegroundCommitAdmission(1,25);
    try{await restarted.beforePublication(signal.signal);}finally{restarted.close();}
  }finally{admission.close();}
});
test("writer admission never preempts an executing transaction and the final live write remains atomic",async()=>{
  const store=await Store.open(":memory:"),signal=new AbortController().signal;
  let finish!:()=>void,started!:()=>void;const hold=new Promise<void>(r=>finish=r),entry=new Promise<void>(r=>started=r);
  const published=store.transaction(async()=>{
    await store.save("fixture-published","partial",{first:true});started();await hold;
    await store.save("fixture-published","partial",{first:true,final:true});
  });
  try{
    await entry;const release=store.beginForegroundLocal("actual-chat");
    const front=outsideTransaction(()=>store.transaction(async()=>{assert.deepEqual(await store.object("fixture-published","partial"),{first:true,final:true});await store.save("fixture-chat","received",{ok:true});}));
    finish();await published;await front;release();
    await store.beforeDeliveryPublication(signal);
    assert.deepEqual(await store.object("fixture-chat","received"),{ok:true});
  }finally{finish();await published;await store.close();}
});


test("a file-backed SQLite restart releases process-only admission tokens without losing committed receipts",async()=>{
  const {mkdtemp,rm}=await import("node:fs/promises"),{tmpdir}=await import("node:os"),{join}=await import("node:path");
  const dir=await mkdtemp(join(tmpdir(),"vega-local-admission-restart-")),path=join(dir,"state.sqlite");
  let store=await Store.open(path);
  try{
    await store.save("fixture-published","before",{durable:true});
    const lease=store.beginForegroundLocal("abandoned-before-restart"),controller=new AbortController();
    const pending=store.beforeDeliveryPublication(controller.signal);
    const rejected=assert.rejects(pending,/closed/);
    await store.close();await rejected;
    store=await Store.open(path);
    try{
      await store.beforeDeliveryPublication(new AbortController().signal);
      lease(); // old generation release cannot mark the new store
      assert.deepEqual(await store.object("fixture-published","before"),{durable:true});
    }finally{await store.close();}
  }finally{await rm(dir,{recursive:true,force:true});}
});
