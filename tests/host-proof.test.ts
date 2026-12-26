import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Store,type Session,type Message,adaptiveReviewPendingValue} from "../server/core/store";
import type {Task} from "../server/core/employee";
import type {Proof} from "../server/core/delivery-review";
import {Redactor} from "../server/core/util";
import {buildHostProofSummary,hostProofCurrent,validHostProofSummary} from "../server/core/host-proof";
import {saveDeliveryVersion,readDeliveryVersion,readHostProofSummary,deliveryProofSlice,versionNotice} from "../server/core/delivery-versions";
import {saveReviewEvidence,openReviewEvidence,openCounterEvidence,evidenceChunkKind,evidenceSourceKind} from "../server/core/review-evidence-store";
import {partialDigest} from "../server/core/partial-delivery";
import {emptyHostRequirementCounts,type HostRequirementSummary} from "../shared/host-delivery-proof";
const signal=new AbortController().signal;
const body="Original report text. AI analysis is not an independent verdict.";
async function persist(store:Store,task:Task){await store.putEmployeeTask("e",task.id,true,task.createdAt,JSON.stringify(task));}
async function fixture(store:Store){
  await store.save("employee","e",{id:"e",ownerId:"alice"});
  const root=await store.newSession({taskId:"task",employeeId:"e",ownerId:"alice",asyncCoordinator:true,cwd:process.cwd()});
  const task:Task={id:"task",owner:{token:"alice",name:"Alice"},creatorId:"alice",workSession:root.id,text:"Fixture acceptance",status:"running",profile:"lightweight",createdAt:Date.now(),cwd:process.cwd()};
  await persist(store,task);
  return {root,task};
}
async function record(store:Store,root:Session,raw:string,id:string,error=false,archive=false){
  const call={id,name:"read",arguments:{path:"/fixture/data.txt"}};
  await store.append(root.id,{role:"assistant",calls:[call]});
  const preview=archive?"Archived result bounded preview":raw;
  const pointer=archive?await saveReviewEvidence(store,root,call,raw,preview,false,error?"counterevidence":undefined):undefined;
  const row=await store.append(root.id,{role:"tool",callId:id,name:"read",text:preview,...(error&&{error:true}),...(pointer&&{reviewEvidence:pointer})});
  const proof:Proof={ref:"main#"+row.seq,tool:"read",ok:!error,result:preview};
  return {row,proof,pointer};
}
async function build(store:Store,root:Session,task:Task,proofs:Proof[],options?:{requirements?:HostRequirementSummary;requirementEvidence?:Record<string,string[]>}){
  return buildHostProofSummary(store,root,task,{disposition:"host_checked",bodyDigest:partialDigest(body),
    sources:[{session:root,rows:await store.messages(root.id),after:0}],proofs,...options},new Redactor(),signal);
}
async function publish(store:Store,task:Task,proof:NonNullable<Awaited<ReturnType<typeof build>>>){
  const out=await saveDeliveryVersion(store,"e",task,body,"host_checked" as any,undefined,body,undefined,false,undefined,undefined,undefined,proof);
  assert.ok(out);await persist(store,task);return out.version;
}
test("exact host facts are independently frozen per version; old reports stay unchanged",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-host-proof-"));let store=await Store.open(join(dir,"state.sqlite"));
  try{
    const {root,task}=await fixture(store);
    const first=await record(store,root,"original observation","1");
    const proof1=await build(store,root,task,[first.proof]);assert.ok(proof1);assert.ok(validHostProofSummary(proof1));
    assert.equal(proof1.acceptance.semantic,"not_performed");assert.equal(proof1.acceptance.scope,"unknown");
    assert.equal(proof1.acceptance.requiredCount,0);
    assert.equal(proof1.acceptance.facts[0]?.state,"observed");
    const v1=await publish(store,task,proof1),v1Again=await publish(store,task,proof1);assert.equal(v1.id,v1Again.id);
    const second=await record(store,root,"different observation","2");
    const proof2=await build(store,root,task,[first.proof,second.proof]);assert.ok(proof2);assert.notEqual(proof1.acceptance.digest,proof2.acceptance.digest);
    const v2=await publish(store,task,proof2);assert.notEqual(v1.id,v2.id);
    const old=await readDeliveryVersion(store,"e",task,v1.id);
    assert.equal((old as any).hostAcceptance.digest,proof1.acceptance.digest);
    assert.equal((old as any).body,body);
    await assert.rejects(()=>saveDeliveryVersion(store,"e",task,body,"host_checked" as any,undefined,"different body",undefined,false,undefined,undefined,undefined,proof2),/证据快照/);
    const versionIds=task.deliveryVersions?.map(v=>v.id);assert.equal(versionIds?.length,2);
    await store.close();store=await Store.open(join(dir,"state.sqlite"));
    const live=(await store.employeeTask(task.id))!.task;
    assert.ok(await readHostProofSummary(store,"e",live,v1.id,"alice"));
    const ref=proof1.acceptance.facts[0]!.proofRef!;
    const page=await deliveryProofSlice(store,"e",live,v1.id,ref,0,"alice",async()=>true);
    assert.equal(page&&"result" in page&&page.result,"original observation");
    assert.equal(await deliveryProofSlice(store,"e",live,v2.id,ref,0,"bob",async()=>true),undefined);
    assert.equal(await deliveryProofSlice(store,"e",live,v1.id,"/etc/passwd",0,"alice",async()=>true),undefined);
    let calls=0;assert.equal(await deliveryProofSlice(store,"e",live,v1.id,ref,0,"alice",async()=>++calls<3),undefined);
  }finally{await store.close();await rm(dir,{recursive:true,force:true});}
});
test("failed raw capture is negative-only and the exact archived source remains accessible to original requester",async()=>{
  const store=await Store.open(":memory:");
  try{
    const {root,task}=await fixture(store);
    const raw="a".repeat(16380)+"LATE_REGISTERED_FIXTURE_TOKEN"+"b".repeat(50000);
    const failed=await record(store,root,raw,"failed",true,true);
    assert.equal(failed.pointer?.evidenceClass,"counterevidence");
    assert.equal(await openReviewEvidence(store,root,failed.row,signal),undefined);
    assert.equal(await openReviewEvidence(store,root,{...failed.row,error:false,reviewEvidence:{...failed.pointer!,evidenceClass:undefined}},signal),undefined);
    const negative=await openCounterEvidence(store,root,failed.row,signal);
    assert.ok(negative);assert.ok(await negative.verifyAll());
    assert.equal((await negative.read(16000,2000)).result,raw.slice(16000,18000));
    const proof=await build(store,root,task,[failed.proof]);assert.ok(proof);
    const fact=proof.acceptance.facts[0]!;assert.equal(fact.state,"failed");assert.equal(fact.availability,"captured");
    const version=await publish(store,task,proof),ref=fact.proofRef!;assert.ok(ref);
    const page=await deliveryProofSlice(store,"e",task,version.id,ref,16000,"alice",async()=>true);
    assert.equal(page&&"result" in page&&page.result,raw.slice(16000,20096));
    const redactor=new Redactor();redactor.add("LATE_REGISTERED_FIXTURE_TOKEN");
    assert.deepEqual(await deliveryProofSlice(store,"e",task,version.id,ref,16000,"alice",async()=>true,redactor),{unavailable:"sensitive_omitted"});
    const manifest=await store.object<any>(evidenceSourceKind(root.id),failed.pointer!.id);
    await store.remove(evidenceChunkKind(root.id),manifest.chunks.at(-1).key);
    const missing=await deliveryProofSlice(store,"e",task,version.id,ref,raw.length-100,"alice",async()=>true);
    assert.deepEqual(missing,{unavailable:"archive_unavailable"});
  }finally{await store.close();}
});
test("required positive anchor must be exact current raw evidence; stale, failed, cross-frame and unavailable fail closed",async()=>{
  const store=await Store.open(":memory:");
  try{
    const {root,task}=await fixture(store);
    const good=await record(store,root,"a".repeat(70000),"good",false,true);
    const counts=emptyHostRequirementCounts();counts.condition_met=1;
    const req:HostRequirementSummary={scope:"closed",requiredCount:1,counts,revision:0,digest:partialDigest("requirement"),
      facts:[{id:"item",label:"Fixture fixed item",state:"condition_met",requirementId:"item"}]};
    const opts={requirements:req,requirementEvidence:{item:[good.proof.ref]}};
    const proof=await build(store,root,task,[good.proof],opts);assert.ok(proof);assert.equal(proof.acceptance.facts[0]!.state,"condition_met");
    assert.equal(await hostProofCurrent(store,proof,{...task,revision:1},new Redactor(),signal),false);
    const missing=await build(store,root,task,[good.proof],{...opts,requirementEvidence:{item:["main#9999"]}});assert.equal(missing,undefined);
    const bad=await record(store,root,"failed","err",true);
    assert.equal(await build(store,root,task,[{...bad.proof,ok:true}],{...opts,requirementEvidence:{item:[bad.proof.ref]}}),undefined);
    const manifest=await store.object<any>(evidenceSourceKind(root.id),good.pointer!.id);
    await store.remove(evidenceChunkKind(root.id),manifest.chunks.at(-1).key);
    assert.equal(await hostProofCurrent(store,proof,task,new Redactor(),signal),false);
    assert.equal(await build(store,root,task,[good.proof],opts),undefined);
    const other=await store.newSession({taskId:"other",employeeId:"e",ownerId:"alice"});
    const cross=await record(store,other,"cross task","cross");
    assert.equal(await build(store,root,task,[{...cross.proof,ref:other.id+"#"+cross.row.seq}],{...opts,requirementEvidence:{item:[other.id+"#"+cross.row.seq]}}),undefined);
  }finally{await store.close();}
});
test("legacy adaptive pending author binding retires exactly once with no success or fake PASS",async()=>{
  const store=await Store.open(":memory:");
  try{
    const {root}=await fixture(store);
    const call={id:"completion",name:"task_complete",arguments:{body}};
    const author=await store.append(root.id,{role:"assistant",deliveryReviewMode:"auto",deliveryReviewEnabled:true,calls:[call]});
    const binding=await store.captureAdaptiveReviewCall(root.id,author.seq!,call.id);assert.ok(binding);
    const pending=await store.append(root.id,{role:"tool",name:call.name,callId:call.id,text:JSON.stringify(adaptiveReviewPendingValue("job"))});
    assert.equal(await store.retireAdaptiveReviewReceipt(root.id,"job",{...binding,digest:"wrong"}),false);
    assert.equal(await store.retireAdaptiveReviewReceipt(root.id,"other",binding),false);
    assert.equal(await store.retireAdaptiveReviewReceipt(root.id,"job",binding),true);
    assert.equal(await store.retireAdaptiveReviewReceipt(root.id,"job",binding,true),false);
    const rows=await store.messages(root.id);assert.equal(rows.length,2);
    assert.equal(rows[1]!.seq,pending.seq);assert.equal(rows[1]!.error,true);
    assert.equal(JSON.parse(rows[1]!.text!).code,"delivery_review_retired");
    assert.equal(JSON.parse(rows[1]!.text!).ok,false);
  }finally{await store.close();}
});

test("raw pages belong only to the original shared requester; downgrade, revocation, owner change and late credentials fail closed",async()=>{
  const {BOT_SHARE}=await import("../server/core/bot-sharing");
  const store=await Store.open(":memory:");
  try{
    await store.save("employee","e",{id:"e",ownerId:"alice"});
    const share={employeeId:"e",ownerId:"alice",sources:[],members:[{userId:"bob",access:"use" as const},{userId:"carol",access:"use" as const}]};
    await store.save(BOT_SHARE,"e",share);
    const root=await store.newSession({taskId:"task",employeeId:"e",ownerId:"alice",botUserId:"bob",asyncCoordinator:true});
    const task:Task={id:"task",owner:{token:"alice",name:"Alice"},creatorId:"bob",workSession:root.id,text:"Shared fixture",status:"running",profile:"lightweight",createdAt:Date.now(),cwd:process.cwd()};
    await persist(store,task);
    const raw="synthetic visible value LATE_SOURCE_FIXTURE_TOKEN";
    const row=await record(store,root,raw,"shared");
    const proof=await build(store,root,task,[row.proof]);assert.ok(proof);
    const v=await publish(store,task,proof),ref=proof.acceptance.facts[0]!.proofRef!;
    const page=await deliveryProofSlice(store,"e",task,v.id,ref,0,"bob",async()=>true);
    assert.equal(page&&"result" in page&&page.result,raw);
    assert.equal(await deliveryProofSlice(store,"e",task,v.id,ref,0,"alice",async()=>true),undefined);
    assert.equal(await deliveryProofSlice(store,"e",task,v.id,ref,0,"carol",async()=>true),undefined);
    const redactor=new Redactor();let checks=0;
    const late=await deliveryProofSlice(store,"e",task,v.id,ref,0,"bob",async()=>{if(++checks>=3)redactor.add("LATE_SOURCE_FIXTURE_TOKEN");return true;},undefined,undefined,sid=>sid===root.id?redactor:undefined);
    assert.deepEqual(late,{unavailable:"sensitive_omitted"});
    await store.save(BOT_SHARE,"e",{...share,members:[{userId:"bob",access:"read"}]});
    assert.equal(await deliveryProofSlice(store,"e",task,v.id,ref,0,"bob",async()=>true),undefined);
    await store.save(BOT_SHARE,"e",{...share,members:[{userId:"bob",access:"revoked"}]});
    assert.equal(await deliveryProofSlice(store,"e",task,v.id,ref,0,"bob",async()=>true),undefined);
    await store.save("employee","e",{id:"e",ownerId:"different"});
    assert.equal(await readHostProofSummary(store,"e",task,v.id,"bob"),undefined);
  }finally{await store.close();}
});
test("typed nonzero exit is negative evidence even if tool transport succeeded",async()=>{
  const store=await Store.open(":memory:");
  try{
    const {root,task}=await fixture(store);
    const call={id:"bash-failed",name:"bash",arguments:{command:"synthetic fixture"}};
    await store.append(root.id,{role:"assistant",calls:[call]});
    const raw="synthetic failure ".repeat(4000),preview="failure preview";
    const pointer=await saveReviewEvidence(store,root,call,raw,preview,false,"counterevidence");
    const row=await store.append(root.id,{role:"tool",callId:call.id,name:call.name,text:preview,reviewEvidence:pointer,commandReceipt:{exit:7}});
    assert.equal(row.error,undefined);
    assert.equal(await openReviewEvidence(store,root,row,signal),undefined);
    assert.ok(await openCounterEvidence(store,root,row,signal));
    const p=await build(store,root,task,[{ref:"main#"+row.seq,tool:"bash",ok:false,result:preview,processExit:7}]);assert.ok(p);
    assert.equal(p.acceptance.facts[0]!.state,"failed");
    assert.match(p.acceptance.facts[0]!.label,/退出码 7/);
    const v=await publish(store,task,p);
    const slice=await deliveryProofSlice(store,"e",task,v.id,p.acceptance.facts[0]!.proofRef!,0,"alice",async()=>true);
    assert.equal(slice&&"result" in slice&&slice.result,raw.slice(0,4096));
  }finally{await store.close();}
});
test("legacy report history does not acquire current host facts or get falsely labelled as a new semantic verdict",async()=>{
  const store=await Store.open(":memory:");
  try{
    const {root,task}=await fixture(store);
    const old=await saveDeliveryVersion(store,"e",task,body,"final",undefined,body);assert.ok(old);
    await persist(store,task);
    const {proof}=await record(store,root,"new work","next");
    const current=await build(store,root,task,[proof]);assert.ok(current);
    const next=await publish(store,task,current);
    assert.notEqual(next.id,old.version.id);
    const original=await readDeliveryVersion(store,"e",task,old.version.id);
    assert.equal((original as any).hostAcceptance,undefined);
    assert.equal(old.version.status,"final");
    assert.equal((original as any).body,body);
    assert.equal(await readHostProofSummary(store,"e",task,old.version.id,"alice"),undefined);
  }finally{await store.close();}
});


test("first host-checked or host-partial delivery retains the answer-first body and version link",()=>{
  for(const status of ["host_checked","host_partial"]){
    const notice=versionNotice("实际结论与限制。",{id:"fixture",number:1,status:status as any});
    assert.equal(notice.text,"实际结论与限制。");
    assert.equal(notice.deliveryVersion?.id,"fixture");
    assert.equal(notice.deliveryVersion?.status,status);
  }
});

test("requirement retention: exact task and employee kinds are deleted atomically without sweeping historical original data",async()=>{
  const {taskRequirementKind}=await import("../server/core/store");
  const store=await Store.open(":memory:");
  try{
    for(const [employee,id] of [["e","t"],["e","t2"],["other","t3"]]){
      await store.putEmployeeTask(employee,id,true,1,JSON.stringify({id,createdAt:1}));
      for(const key of ["input:0","set:0:frame","head"])await store.save(taskRequirementKind(id),key,{fixture:id});
    }
    await store.save("delivery-version","historical",{text:"original historical text"});
    await store.save(taskRequirementKind("t")+":unrelated","head",{keep:true});
    await assert.rejects(store.transaction(async()=>{await store.deleteEmployeeTask("t");throw Error("rollback");}),/rollback/);
    assert.equal((await store.objects(taskRequirementKind("t"))).length,3);
    assert.ok(await store.employeeTask("t"));
    await store.deleteEmployeeTask("t");
    assert.equal((await store.objects(taskRequirementKind("t"))).length,0);
    assert.equal(await store.employeeTask("t"),undefined);
    assert.equal((await store.objects(taskRequirementKind("t2"))).length,3);
    await store.dropEmployeeRows("e");
    assert.equal((await store.objects(taskRequirementKind("t2"))).length,0);
    assert.equal(await store.employeeTask("t2"),undefined);
    assert.equal((await store.objects(taskRequirementKind("t3"))).length,3);
    assert.ok(await store.employeeTask("t3"));
    assert.deepEqual(await store.object(taskRequirementKind("t")+":unrelated","head"),{keep:true});
    assert.deepEqual(await store.object("delivery-version","historical"),{text:"original historical text"});
  }finally{await store.close();}
});

test("requirement capture fences late/retired writes but preserves actual pre-create and next-revision writer transaction",async()=>{
  const {taskRequirementKind}=await import("../server/core/store");
  const {captureTaskRequirementInput,ensureTaskRequirementSet}=await import("../server/core/task-requirements");
  const {RETIRED_TASK_HISTORY}=await import("../server/core/retired-task-history");
  const store=await Store.open(":memory:");
  try{
    await store.save("employee","e",{id:"e",ownerId:"alice"});
    const text="请逐项核查以下1个对象：\n1. first";
    const task:Task={id:"task",employeeId:"e",owner:{token:"",name:"Alice"},creatorId:"alice",text,status:"queued",profile:"lightweight",createdAt:1,cwd:process.cwd()};
    const input={employeeId:"e",ownerId:"alice",actorId:"alice",kind:"direct" as const,text};
    // The exact pre-create shape alone outside the host writer lock is not authority.
    await captureTaskRequirementInput(store,task,input);
    assert.equal((await store.objects(taskRequirementKind(task.id))).length,0);
    await store.transaction(async()=>{
      await captureTaskRequirementInput(store,task,input);
      await persist(store,task);
    });
    assert.ok(await store.object(taskRequirementKind(task.id),"input:0"));
    const root=await store.newSession({taskId:task.id,employeeId:"e",ownerId:"alice",asyncCoordinator:true,cwd:process.cwd()});
    task.workSession=root.id;task.status="running";await persist(store,task);
    assert.equal((await ensureTaskRequirementSet(store,root,task))?.items.length,1);
    const second={...input,kind:"supplement" as const,text:"本次改为核查以下1个对象：\n1. second"};
    await store.transaction(async()=>{
      task.revision=1;
      // Existing persisted task is still revision 0 here, as in Employee.control.
      await captureTaskRequirementInput(store,task,second);
      await persist(store,task);
    });
    assert.ok(await store.object(taskRequirementKind(task.id),"input:1"));
    assert.equal((await ensureTaskRequirementSet(store,root,task))?.items[0]?.object.value.value,"second");
    // A stale future amendment cannot create a new requirement input outside
    // the real serialized revision update.
    await captureTaskRequirementInput(store,{...task,revision:2},second);
    assert.equal(await store.object(taskRequirementKind(task.id),"input:2"),undefined);
    const late={...task};
    await store.deleteEmployeeTask(task.id);
    await captureTaskRequirementInput(store,late,second);
    assert.equal((await store.objects(taskRequirementKind(task.id))).length,0);
    await store.save(RETIRED_TASK_HISTORY,task.id,{id:task.id});
    await store.transaction(async()=>captureTaskRequirementInput(store,{...task,workSession:undefined,status:"queued",revision:0},input));
    assert.equal((await store.objects(taskRequirementKind(task.id))).length,0);
  }finally{await store.close();}
});
