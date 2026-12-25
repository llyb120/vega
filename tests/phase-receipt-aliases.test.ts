import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {Store,type Session,type PhaseRun,type Message} from "../server/core/store";
import {DeliveryReview} from "../server/core/delivery-review";
import {readDeliveryVersion} from "../server/core/delivery-versions";
import {recordPhaseInBrief} from "../server/core/phase-context";
import {requestedMainRefs} from "../server/core/phase-receipt-aliases";
import {Redactor} from "../server/core/util";
import type {Task} from "../server/core/employee";
import {Engine} from "../server/core/engine";
import {Catalog} from "../server/core/catalog";
import {Subscriptions} from "../server/core/subscriptions";
import {Chrome} from "../server/core/chrome";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {fixturePacket,fixtureReview} from "./model-text-fixture";

type Mode="good"|"noHost"|"wrongRun"|"wrongCall"|"foreign"|"failed"|"stale";
async function seed(store:Store,root:Session,mode:Mode="good",long=false) {
  const child=await store.newSession({taskId:root.taskId,ownerId:root.ownerId,employeeId:root.employeeId,
    groupId:root.groupId,taskGroupId:root.taskGroupId,botUserId:root.botUserId,
    phaseParent:root.id,stageSource:root.id,phaseRole:"browser_agent"});
  const mappings:{projection:string;ref:string}[]=[], citations:string[]=[], runs:PhaseRun[]=[];
  for(let i=0;i<4;i++){
    const id="fixture-dispatch-"+i;
    const author=await store.append(root.id,{role:"assistant",calls:[{id,name:i?"send_message":"delegate",arguments:{task:"Synthetic observation "+i}}]});
    await store.append(root.id,{role:"tool",callId:id,name:i?"send_message":"delegate",text:JSON.stringify({status:"accepted",stage:child.id})});
    const callId="fixture-browser-"+i;
    const call=await store.append(child.id,{role:"assistant",calls:[{id:callId,name:"browser_eval",arguments:{expression:"readFixture("+i+")"}}]});
    const source=await store.append(child.id,{role:"tool",name:"browser_eval",callId,
      text:JSON.stringify({value:{sample:"synthetic-"+i,detail:long?"v".repeat(9000):"read only"}}),...(mode==="failed"&&i===0&&{error:true})});
    const phase={name:"browser_agent" as const,seq:author.seq!,callId:mode==="wrongCall"&&i===0?"not-authorized":id};
    runs.push({seq:author.seq!,startMsgSeq:call.seq!,callId:id,startedAt:Date.now(),status:"completed"});
    const observation=mode==="wrongRun"&&i===3?2:source.seq;
    const projected=await store.append(root.id,{role:"user",text:"[Synthetic projection, not source data]",agentPhase:phase,
      phaseWork:{id:"w"+i,phase,stage:child.id,readOnly:false,coverage:false},
      ...(mode==="noHost"&&i===0?{}:{phaseObservation:observation})});
    mappings.push({projection:"main#"+projected.seq,ref:child.id+"#"+source.seq});
    citations.push("m"+String(projected.seq).padStart(5,"0"));
  }
  child.phaseRuns=runs; child.phaseSeq=runs.at(-1)!.seq;child.phaseCallId=runs.at(-1)!.callId;
  if(mode==="foreign") child.ownerId="foreign";
  if(mode==="stale")child.checkpointSeq=2;
  await store.saveSession(child);
  await recordPhaseInBrief(store,root.id,{phaseSession:child.id,role:"browser_agent",seq:child.phaseSeq!,callId:child.phaseCallId,
    status:"completed",task:"Synthetic fixture",result:"Done"});
  return {child,mappings,citations,body:"Synthetic findings: "+citations.join(" / ")+"\n\n"+"Fixture observation for the four artificial samples, with no external data or commands. ".repeat(5)};
}
async function fixture(mode:Mode="good",long=false){
  const store=await Store.open(":memory:");
  const root=await store.newSession({taskId:"task",ownerId:"alice",employeeId:"agent",asyncCoordinator:true});
  const task:Task={id:root.taskId!,workSession:root.id,text:"Inspect four synthetic observations",status:"running",
    profile:"lightweight",createdAt:Date.now(),cwd:process.cwd(),owner:{token:"alice",name:"Alice"}};
  const result=await seed(store,root,mode,long);
  const delivery={evidence:result.citations.join(" / "),body:result.body,summary:"Four synthetic samples",files:[],waived:[]};
  return {store,root,task,delivery,...result};
}

test("syntax does not confuse qualified expert, external code or ordinary project citations with main projections",()=>{
  assert.deepEqual([...requestedMainRefs(["main#136. m00042/main#99; main m00555; ab12 m00666; PR#123; PR #234; repo/path#444; m42()"])],[136,42,99,555]);
});

test("four actual persisted host projections resolve to original browser source; strict READ and off share exact mapping",async t=>{
  const f=await fixture("good",true);t.after(()=>f.store.close());
  let calls=0;
  const reviewer=new DeliveryReview(f.store,f.root,new AbortController().signal,async raw=>{
    calls++;const p=JSON.parse(raw);
    if(calls===1){
      assert.deepEqual(p.receiptAliases,f.mappings);
      assert.ok(p.receipts.every((r:any)=>!r.ref.startsWith("main#")));
      return "READ "+f.mappings[0]!.projection+" 0";
    }
    assert.equal(p.snapshotRead.ref,f.mappings[0]!.ref);
    return JSON.stringify({passed:true,basis:"receipts",refs:f.mappings.map(m=>m.ref),missing:[]});
  },new Redactor());
  const rows=await f.store.messages(f.root.id);
  const pre=await reviewer.preflight(f.task,rows,f.delivery);
  assert("skippedBySetting" in pre,JSON.stringify(pre));
  assert.deepEqual(pre.phaseReceiptAliases,f.mappings);assert.equal(calls,0);
  const result=await reviewer.check(f.task,rows,f.delivery);
  assert(result.passed,JSON.stringify(result));
  assert.deepEqual(result.phaseReceiptAliases,f.mappings);
  assert.deepEqual(result.refs,f.mappings.map(m=>m.ref));assert.equal(calls,2);
});

test("invalid host provenance, cross-frame/owner, missing source and forged projections fail before model in strict and off",async t=>{
  for(const mode of ["noHost","wrongRun","wrongCall","foreign","failed","stale"] as const) {
    const f=await fixture(mode);
    try{
      let calls=0;
      const reviewer=new DeliveryReview(f.store,f.root,new AbortController().signal,async()=>{calls++;throw Error("unexpected model");},new Redactor());
      for(const result of [await reviewer.preflight(f.task,await f.store.messages(f.root.id),f.delivery),
        await reviewer.check(f.task,await f.store.messages(f.root.id),f.delivery)]){
        assert("missing" in result,mode+" "+JSON.stringify(result));
        if(mode!=="foreign")assert.match(result.missing.join(""),new RegExp("main#"+f.mappings[mode==="wrongRun"?3:0]!.projection.split("#")[1]),mode);
      }
      assert.equal(calls,0,mode);
    }finally{await f.store.close();}
  }
  const f=await fixture("noHost");t.after(()=>f.store.close());
  const rows=await f.store.messages(f.root.id);
  const target=rows.find(r=>r.seq===Number(f.mappings[0]!.projection.split("#")[1]))!;
  target.phaseObservation=2; // caller supplied a forged projection on an actual ordinary user event
  const reviewer=new DeliveryReview(f.store,f.root,new AbortController().signal,async()=>{throw Error("unexpected model");},new Redactor());
  const result=await reviewer.check(f.task,rows,f.delivery);
  assert(!result.passed);assert.match(result.missing.join(""),new RegExp(f.mappings[0]!.projection));
});

test("alias source identity rechecked after reviewer returns; changed run cannot become a PASS",async t=>{
  const f=await fixture();t.after(()=>f.store.close());
  let calls=0;
  const reviewer=new DeliveryReview(f.store,f.root,new AbortController().signal,async raw=>{
    calls++;const packet=JSON.parse(raw);assert.deepEqual(packet.receiptAliases,f.mappings);
    f.child.phaseRuns![0]!.callId="changed";
    await f.store.saveSession(f.child);
    return JSON.stringify({passed:true,basis:"receipts",refs:f.mappings.map(m=>m.ref),missing:[]});
  },new Redactor());
  const result=await reviewer.check(f.task,await f.store.messages(f.root.id),f.delivery);
  assert(!result.passed,JSON.stringify(result));assert.equal(calls,1);
});

test("actual Engine SQLite completion stores original body plus validated lineage for strict/off/auto", {timeout:30000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-phase-alias-"));
  const store=await Store.open(join(dir,"state.sqlite"));
  const engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;
  try{
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
    await store.put("config",{model:"p/m",scenes:{lightweight:["p/m"],audit:["p/a"]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",
      models:Object.fromEntries(["m","a"].map(k=>[k,{modalities:{input:["text"]},limit:{context:128000,output:8192}}]))}}});
    const emp=await engine.employee.for((await engine.employee.create({name:"fixture",cwd:dir},"owner")).id);
    let taskId:string,strict=true,turns=0,audits=0,reportRef:number,seeded:Awaited<ReturnType<typeof seed>>;
    engine.providers.chat=async(model,_system,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      if(scene==="delivery-review"){
        assert(strict);audits++;
        const raw=rows.at(-1)!.text!,packet=fixturePacket(raw);
        assert.deepEqual(packet.receiptAliases,seeded.mappings);
        return {role:"assistant",text:fixtureReview(raw,{passed:true,basis:"receipts",refs:seeded.mappings.map(m=>m.ref),missing:[]})};
      }
      assert.ok(++turns<5,JSON.stringify(rows.slice(-12).map(r=>[r.role,r.name,r.text?.slice(0,1000)])));
      const task=(await emp.findTask(taskId))!,root=await store.session(task.workSession!);
      if(turns===1) {
        seeded=await seed(store,root);
        reportRef=(await store.append(root.id,{role:"assistant",model:model.selection,text:seeded.body})).seq!;
      }
      return {role:"assistant",model:model.selection,calls:[{id:"complete-"+strict+"-"+turns,name:"task_complete",
        arguments:{summary:"Synthetic observations",evidence:seeded.citations.join(" / "),deliverableRefs:[reportRef]}}]};
    };
    for(const mode of ["strict","off","auto"] as const){
      strict=mode!=="off";turns=0;audits=0;
      await emp.updateProfile(p=>{p.deliveryReviewEnabled=strict;p.deliveryReviewMode=mode;});
      const request=mode==="auto"?"撰写一份仅供我自己参考的草稿":"Inspect four synthetic observations";
      const chat=await emp.chat("owner");
      const authored=await store.append(chat.id,{role:"user",actorId:"owner",text:request});
      const {value:{id}}=await emp.execute("",{action:"add",kind:"todo",text:request});
      taskId=id;await emp.update(s=>{const task=emp.task(s,id);task.status="running";task.creatorId="owner";task.chatSource={session:chat.id,seq:authored.seq!};});
      emp.busy.set(id,{session:"",computer:false});
      await emp.run(emp.task(await emp.state(),id));
      const task=(await emp.findTask(id))!;
      const rows=await store.messages(task.workSession!);
      assert.equal(task.status,"done",JSON.stringify(rows.slice(-5).map(r=>[r.name,r.text?.slice(0,500)])));
      const receipt=JSON.parse(rows.findLast(r=>r.name==="task_complete"&&r.role==="tool")!.text!);
      assert.deepEqual(receipt.review.phaseReceiptAliases,seeded!.mappings);
      const latest=task.deliveryVersions!.at(-1)!;
      const archived=await readDeliveryVersion(store,emp.employeeId,task,latest.id);
      assert.deepEqual((archived as any).phaseReceiptAliases,seeded!.mappings);
      assert.equal((await store.message(task.workSession!,reportRef!))?.text,seeded!.body,"original authored row remains byte-exact");
      assert.equal((archived as any).text,"Synthetic observations\n\n"+seeded!.body.trim(),"existing whitespace-only archive normalization, no reference or report rewrite");
      assert.equal(audits,strict?1:0);assert(!task.pendingDeliveryReview);
      assert.equal(task.deliveryReviewStatus,strict?undefined:"skipped_by_setting");
    }
  }finally{await engine.close();await store.close();await rm(dir,{recursive:true,force:true});}
});

test("two parallel audit groups read four explicitly bound projection sources in one batch, without borrowing a group verdict", async t=>{
  const f=await fixture();t.after(()=>f.store.close());
  const urls:string[]=[];
  for(let i=0;i<10;i++){
    const url="https://example.test/page/abcdef88-1234-1111-bbbb-1234567890"+String(i).padStart(2,"0");
    urls.push(url);
    await f.store.append(f.child.id,{role:"tool",name:"browser_view",text:JSON.stringify({tab:"a",url,text:"Synthetic captured page "+i})});
  }
  const main=(await f.store.append(f.root.id,{role:"tool",name:"read",text:"Synthetic independent local comparison"})).seq!;
  const packets:any[][]=[[],[]];
  const reviewer=new DeliveryReview(f.store,f.root,new AbortController().signal,async(raw,_s,_r,{turn})=>{
    const packet=JSON.parse(raw);
    const section=packet.section?.index ?? JSON.parse(turn!.history[0]!.text!).section.index;
    const seen=packets[section-1]!;seen.push(packet);
    if(seen.length===1){
      assert.deepEqual(packet.receiptAliases,f.mappings);
      assert.ok(packet.snapshot.crossGroupGuide);
      return "READ BATCH "+JSON.stringify(f.citations.map(c=>"READ "+c+" 0"));
    }
    const batch=packet.snapshotRead.batch;
    assert.deepEqual(batch.map((p:any)=>p.ref),f.mappings.map(m=>m.ref));
    assert.ok(batch.every((p:any)=>p.cite && /synthetic-/.test(p.result)));
    const refs=batch.map((p:any)=>p.cite);
    // Section 1 cannot pass entirely on section 2 observations. Its own
    // independent result is explicitly cited as well.
    if(section===1) {
      const own=seen[0].receipts.find((p:any)=>p.ref==="main#"+main);assert.ok(own);
      refs.push(own.cite);
    }
    return JSON.stringify({passed:true,basis:"receipts",refs,missing:[]});
  },new Redactor());
  const result=await reviewer.check(f.task,await f.store.messages(f.root.id),{...f.delivery,body:f.delivery.body+"\n"+urls.join("\n")});
  assert(result.passed,JSON.stringify(result));
  assert.deepEqual(packets.map(p=>p.length),[2,2]);
  assert.equal(result.refs.length,5);
});

test("validated projection lineage remains diagnostic when independent review is unavailable or another explicit reference is invalid",async t=>{
  const f=await fixture();t.after(()=>f.store.close());
  let calls=0;
  const reviewer=new DeliveryReview(f.store,f.root,new AbortController().signal,async raw=>{
    calls++; const packet=JSON.parse(raw);
    assert.deepEqual(packet.receiptAliases,f.mappings);
    return "Malformed technical result";
  },new Redactor());
  const rows=await f.store.messages(f.root.id);
  const off=await reviewer.preflight(f.task,rows,{...f.delivery,summary:"Synthetic findings other-frame#999"});
  assert("missing" in off);
  assert.deepEqual(off.phaseReceiptAliases,f.mappings);
  assert.equal(calls,0);
  const unresolved=await reviewer.check(f.task,rows,{...f.delivery,body:f.delivery.body+"\n\n"+("Synthetic long report paragraph. ".repeat(650))});
  assert(!unresolved.passed&&"unavailable" in unresolved&&unresolved.unavailable,JSON.stringify(unresolved));
  assert.deepEqual(unresolved.phaseReceiptAliases,f.mappings);
  assert(calls>0);
});

test("explicit main ref spellings resolve an authorized projection without any successful main tool source", async t=>{
  const f=await fixture();t.after(()=>f.store.close());
  const rows=await f.store.messages(f.root.id);
  for(const refs of [f.citations,f.mappings.map(m=>m.projection),f.citations.map(c=>"main "+c)]){
    let calls=0;
    const reviewer=new DeliveryReview(f.store,f.root,new AbortController().signal,async raw=>{
      calls++;
      const packet=JSON.parse(raw);
      assert.deepEqual(packet.receiptAliases,f.mappings);
      assert(packet.receipts.length>0&&packet.receipts.every((p:any)=>!p.ref.startsWith("main#")));
      // Legacy direct-ref response: aliases must resolve only to issued
      // canonical original proofs, even if the main namespace is absent.
      return JSON.stringify({passed:true,basis:"receipts",refs,missing:[]});
    },new Redactor());
    const submitted={...f.delivery,evidence:refs.join(" / "),body:"Synthetic findings: "+refs.join(" / "),summary:"Four synthetic original observations"};
    const skipped=await reviewer.preflight(f.task,rows,submitted);
    assert("skippedBySetting" in skipped,JSON.stringify(skipped));
    assert.deepEqual(skipped.phaseReceiptAliases,f.mappings);assert.equal(calls,0);
    const checked=await reviewer.check(f.task,rows,submitted);
    assert(checked.passed,JSON.stringify(checked));
    assert.deepEqual(checked.refs,f.mappings.map(m=>m.ref));assert.equal(calls,1);
  }
  for(const bogus of ["main#999","main m00999","m00999","main#1"]) {
    const reviewer=new DeliveryReview(f.store,f.root,new AbortController().signal,async()=>{throw Error("must not invoke independent reviewer");},new Redactor());
    const delivery={...f.delivery,evidence:bogus,body:"Synthetic invalid citation "+bogus};
    assert("missing" in await reviewer.preflight(f.task,rows,delivery));
    assert(!(await reviewer.check(f.task,rows,delivery)).passed);
  }
});
