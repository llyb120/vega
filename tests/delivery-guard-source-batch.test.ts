import test from "node:test";
import assert from "node:assert/strict";
import {Store} from "../server/core/store";
import {planDeliveryGuardRows,readDeliveryGuardRows,RETIRED_SESSION_CONTEXT} from "../server/core/retired-task-history";

test("one exact multi-source guard read captures fresh identity, generation, max sequence and receipt bytes",async t=>{
  const store=await Store.open(":memory:");t.after(()=>store.close());
  const a=await store.newSession({ownerId:"owner",taskId:"task"}),b=await store.newSession({ownerId:"owner",taskId:"task"}),foreign=await store.newSession({ownerId:"other",taskId:"other"});
  const one=await store.append(a.id,{role:"assistant",text:"old dispatch"}),two=await store.append(b.id,{role:"tool",name:"read",text:"exact original"});
  await store.append(foreign.id,{role:"tool",text:"unrelated synthetic"});
  const plan=planDeliveryGuardRows([{session:a.id,seqs:[one.seq!,one.seq!,99]},{session:b.id,seqs:[two.seq!]},{session:"missing",seqs:[1]}])!;assert(plan);
  let reads=0,active=false;const all=store.db.all.bind(store.db);
  t.mock.method(store.db,"all",async(...args:Parameters<typeof all>)=>{if(active)reads++;return all(...args);});
  active=true;const first=await readDeliveryGuardRows(store,plan);active=false;assert.equal(reads,1);
  assert.deepEqual(first.get(a.id)?.rows.get(one.seq!),one);assert.equal(first.get(a.id)?.rows.has(99),false);
  assert.equal(first.get(b.id)?.source?.ownerId,"owner");assert.deepEqual(first.get(b.id)?.rows.get(two.seq!),two);
  assert.equal(first.get(b.id)?.last,two.seq);assert.equal(first.get("missing")?.source,undefined);assert.equal(first.has(foreign.id),false);
  const alias=await readDeliveryGuardRows(store,plan,[b.id]);
  assert.equal(alias.get(a.id)?.source,undefined);
  assert.deepEqual(alias.get(a.id)?.rows.get(one.seq!),one);
  assert.deepEqual(alias.get(b.id)?.rows.get(two.seq!),two);
  assert.equal(alias.get(b.id)?.source?.ownerId,"owner");assert.equal(alias.get(b.id)?.last,undefined);
  await store.transaction(async()=>{
    await store.save(RETIRED_SESSION_CONTEXT,b.id,{generation:"new",ids:[],sources:[],whole:true});
    await store.saveSession({...b,ownerId:"new-owner"});
    await store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify({...two,text:"changed"}),b.id,two.seq);
    await store.append(b.id,{role:"assistant",text:"new message"});
    const live=await readDeliveryGuardRows(store,plan);assert.equal(live.get(b.id)?.source?.ownerId,"new-owner");
    assert.equal(live.get(b.id)?.cut?.whole,true);assert.equal(live.get(b.id)?.cut?.generation,"new");
    assert.equal(live.get(b.id)?.last,two.seq!+1);assert.equal(live.get(b.id)?.rows.get(two.seq!)?.text,"changed");
  });
  const latest=await readDeliveryGuardRows(store,plan);assert.equal(latest.get(b.id)?.cut?.whole,true);
  assert.equal(latest.get(b.id)?.rows.get(two.seq!)?.text,"changed");assert.equal(first.get(b.id)?.rows.get(two.seq!)?.text,"exact original");
});
test("over-budget or invalid inputs explicitly select original guard path",()=>{
  assert.equal(planDeliveryGuardRows([]),undefined);
  assert.equal(planDeliveryGuardRows([{session:"s",seqs:[0]}]),undefined);
  assert.equal(planDeliveryGuardRows(Array.from({length:33},(_,i)=>({session:String(i),seqs:[1]}))),undefined);
  assert.equal(planDeliveryGuardRows([{session:"s",seqs:Array.from({length:257},(_,i)=>i+1)}]),undefined);
  assert.equal(planDeliveryGuardRows([{session:"s",seqs:Array(700).fill(1)}])?.get("s")?.size,1);
});
