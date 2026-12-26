import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {Store,type Session,type PhaseRun,type Message} from "../server/core/store";
import {HostDeliveryGate} from "../server/core/host-delivery-gate";
import {readDeliveryVersion} from "../server/core/delivery-versions";
import {recordPhaseInBrief} from "../server/core/phase-context";
import {requestedMainRefs} from "../server/core/phase-receipt-aliases";
import {Redactor} from "../server/core/util";
import {projectHostRequirementClaims,validHostProofSummary} from "../server/core/host-proof";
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
  await store.save("employee","agent",{ownerId:"alice"});
  const root=await store.newSession({taskId:"task",ownerId:"alice",employeeId:"agent",asyncCoordinator:true});
  const task:Task={id:root.taskId!,workSession:root.id,text:"Inspect four synthetic observations",status:"running",
    profile:"lightweight",createdAt:Date.now(),cwd:process.cwd(),owner:{token:"alice",name:"Alice"}};
  await store.putEmployeeTask(root.employeeId!,task.id,true,1,JSON.stringify(task));
  const result=await seed(store,root,mode,long);
  const delivery={evidence:result.citations.join(" / "),body:result.body,summary:"Four synthetic samples",files:[],waived:[]};
  return {store,root,task,delivery,...result};
}

test("syntax does not confuse qualified expert, external code or ordinary project citations with main projections",()=>{
  assert.deepEqual([...requestedMainRefs(["main#136. m00042/main#99; main m00555; ab12 m00666; PR#123; PR #234; repo/path#444; m42()"])],[136,42,99,555]);
});

test("four actual persisted host projections resolve to original browser source",async t=>{
  const f=await fixture("good",true);t.after(()=>f.store.close());
  const gate=new HostDeliveryGate(f.store,f.root,new AbortController().signal,new Redactor());
  const result=await gate.check(f.task,await f.store.messages(f.root.id),f.delivery);
  assert("hostChecked" in result,JSON.stringify(result));
  assert.deepEqual(result.phaseReceiptAliases,f.mappings);
});
test("invalid host provenance, cross-frame/owner, missing source and forged projections fail host validation",async t=>{
  for(const mode of ["noHost","wrongRun","wrongCall","foreign","failed","stale"] as const) {
    const f=await fixture(mode);
    try{
      const gate=new HostDeliveryGate(f.store,f.root,new AbortController().signal,new Redactor());
      const result=await gate.check(f.task,await f.store.messages(f.root.id),f.delivery);
      assert("missing" in result,mode+" "+JSON.stringify(result));
      if(mode!=="foreign")assert.match(result.missing.join(""),new RegExp("main#"+f.mappings[mode==="wrongRun"?3:0]!.projection.split("#")[1]),mode);
    }finally{await f.store.close();}
  }
  const f=await fixture("noHost");t.after(()=>f.store.close());
  const rows=await f.store.messages(f.root.id);
  rows.find(r=>r.seq===Number(f.mappings[0]!.projection.split("#")[1]))!.phaseObservation=2;
  const result=await new HostDeliveryGate(f.store,f.root,new AbortController().signal,new Redactor()).check(f.task,rows,f.delivery);
  assert("missing" in result);
  assert.match(result.missing.join(""),new RegExp(f.mappings[0]!.projection));
});
test("alias source identity cannot survive a changed stage run",async t=>{
  const f=await fixture();t.after(()=>f.store.close());
  const gate=new HostDeliveryGate(f.store,f.root,new AbortController().signal,new Redactor());
  const rows=await f.store.messages(f.root.id);
  const checked=await gate.check(f.task,rows,f.delivery);
  assert("hostChecked" in checked);
  f.child.phaseRuns![0]!.callId="changed";
  await f.store.saveSession(f.child);
  assert.equal(await checked.receiptScopeCurrent(),false);
  assert("missing" in await gate.check(f.task,rows,f.delivery));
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
      assert.notEqual(scene,"delivery-review","independent review retired for all frozen modes");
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
      assert.deepEqual(receipt.phaseReceiptAliases ?? receipt.hostAcceptance?.phaseReceiptAliases ?? receipt.review?.phaseReceiptAliases,seeded!.mappings);
      const latest=task.deliveryVersions!.at(-1)!;
      const archived=await readDeliveryVersion(store,emp.employeeId,task,latest.id);
      assert.deepEqual((archived as any).phaseReceiptAliases,seeded!.mappings);
      assert.equal((await store.message(task.workSession!,reportRef!))?.text,seeded!.body,"original authored row remains byte-exact");
      assert.equal((archived as any).text,"Synthetic observations\n\n"+seeded!.body.trim(),"existing whitespace-only archive normalization, no reference or report rewrite");
      assert.equal(audits,0);assert(!task.pendingDeliveryReview);
      assert.equal(task.hostAcceptance?.semantic,"not_performed");
    }
  }finally{await engine.close();await store.close();await rm(dir,{recursive:true,force:true});}
});

test("validated projection lineage stays diagnostic when another explicit reference is invalid",async t=>{
  const f=await fixture();t.after(()=>f.store.close());
  const gate=new HostDeliveryGate(f.store,f.root,new AbortController().signal,new Redactor());
  const result=await gate.check(f.task,await f.store.messages(f.root.id),{...f.delivery,summary:"Synthetic findings other-frame#999"});
  assert("missing" in result);
  assert.deepEqual(result.phaseReceiptAliases,f.mappings);
});
test("explicit main ref spellings resolve an authorized projection without any successful main tool source",async t=>{
  const f=await fixture();t.after(()=>f.store.close());
  const gate=new HostDeliveryGate(f.store,f.root,new AbortController().signal,new Redactor());
  const rows=await f.store.messages(f.root.id);
  for(const refs of [f.citations,f.mappings.map(m=>m.projection),f.citations.map(c=>"main "+c)]){
    const result=await gate.check(f.task,rows,{...f.delivery,evidence:refs.join(" / "),body:"Synthetic findings: "+refs.join(" / "),summary:"Four synthetic original observations"});
    assert("hostChecked" in result,JSON.stringify(result));
    assert.deepEqual(result.phaseReceiptAliases,f.mappings);
  }
});

test("structured completion links reuse only an already validated explicit projection alias",async t=>{
  const f=await fixture();t.after(()=>f.store.close());
  const gate=new HostDeliveryGate(f.store,f.root,new AbortController().signal,new Redactor());
  const rows=await f.store.messages(f.root.id),claim="Synthetic sample zero is retained.";
  const item={id:"sample-zero",requirementQuote:f.task.text,claim,evidence:"synthetic-0"};
  const first=f.mappings[0]!;
  const delivery={...f.delivery,body:f.delivery.body+"\n\n"+claim};
  async function check(ref:string,source=delivery){
    const checked=await gate.check(f.task,rows,{...source,coverage:[{...item,ref}]});
    assert("hostChecked" in checked,JSON.stringify(checked));assert.ok(checked.hostProof);
    const c=projectHostRequirementClaims(checked.hostProof,source.body)?.find(x=>x.text===claim);
    assert.ok(c,"the author's exact claim must survive even without a paired source");
    return {checked,claim:c,proof:checked.hostProof};
  }
  // Existing canonical ref is the reference result; the body already asks
  // for exactly the same alias authentication in both runs.
  const warm=await check(first.ref);assert.equal(warm.claim.citationState,"tool_output");
  let reads:string[]=[];
  const saved=f.store.messagesBySeqs.bind(f.store);
  f.store.messagesBySeqs=async(...args:Parameters<typeof saved>)=>{reads.push(JSON.stringify(args));return saved(...args);};
  let canonical,alias,expectedReads:string[];
  try{
    canonical=await check(first.ref);expectedReads=reads;reads=[];
    alias=await check(first.projection);
    assert.deepEqual(reads,expectedReads,"reusing an existing authenticated alias adds no receipt reads");
  }finally{f.store.messagesBySeqs=saved;}
  assert.equal(alias.claim.citationState,"tool_output");
  assert.deepEqual(alias.proof,canonical.proof,"same real source, exact quote, unchanged proof grade and signature");
  assert.equal(alias.proof.acceptance.semantic,"not_performed");
  assert.equal(alias.proof.acceptance.coverage?.programVerifiedCount,0);
  assert.equal(alias.proof.acceptance.coverage?.evidenceCount,0);
  const fact=alias.proof.acceptance.facts.find(x=>x.id===alias.claim.factId);
  assert.equal(alias.proof.sources.find(x=>x.proofRef===fact?.proofRef)?.canonical,first.ref);
  const invalid=await check("main#99999");
  assert.equal(invalid.claim.citationState,"unlinked","optional invalid ref must not start a new hard gate or borrow the earlier source");
  const wrong=await check(f.mappings[1]!.projection);
  assert.equal(wrong.claim.citationState,"unlinked","valid alias with a quotation from another receipt must not link");
  const originalBody=f.mappings.map(m=>m.ref).join(" / ")+"\n\n"+claim;
  const coverageOnly=await check(first.projection,{...delivery,evidence:f.mappings.map(m=>m.ref).join(" / "),body:originalBody});
  assert.equal(coverageOnly.claim.citationState,"unlinked","coverage-only alias is not added to wanted projection refs");
  assert.equal(coverageOnly.checked.phaseReceiptAliases,undefined);
  const frozen=JSON.stringify(coverageOnly.proof);
  await check(first.projection);
  assert.equal(JSON.stringify(coverageOnly.proof),frozen);
  assert(validHostProofSummary(coverageOnly.proof),"subsequent alias validation cannot rewrite a previous frozen proof");
});

test("invalid or foreign projection cannot become a structured claim source",async t=>{
  for(const mode of ["noHost","foreign","stale"] as const){
    const f=await fixture(mode);
    try{
      const claim="Synthetic sample zero is retained.",gate=new HostDeliveryGate(f.store,f.root,new AbortController().signal,new Redactor());
      const delivery={...f.delivery,body:f.delivery.body+"\n\n"+claim,
        coverage:[{id:"sample-zero",requirementQuote:f.task.text,claim,ref:f.mappings[0]!.projection,evidence:"synthetic-0"}]};
      const checked=await gate.check(f.task,await f.store.messages(f.root.id),delivery);
      assert("missing" in checked);
      assert(!checked.phaseReceiptAliases?.some(a=>a.projection===f.mappings[0]!.projection));
      if(checked.hostProof)assert.notEqual(projectHostRequirementClaims(checked.hostProof,delivery.body)?.find(c=>c.text===claim)?.citationState,"tool_output");
    }finally{await f.store.close();}
  }
});
