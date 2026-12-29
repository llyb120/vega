import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Store,type Session,type Message,adaptiveReviewPendingValue} from "../server/core/store";
import type {Task} from "../server/core/employee";
import type {Proof} from "../server/core/delivery-review";
import {Redactor} from "../server/core/util";
import {projectHostProofPresentation,projectHostCoverageIssues,projectHostRequirementSources,projectHostReportStatements,projectHostReportCitations,projectHostReportCitationGaps,buildHostProofSummary,hostProofCurrent,validHostProofSummary,projectHostCausalIndex,projectHostRequirementClaims,type HostProofSummaryV1} from "../server/core/host-proof";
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
  const full=projectHostProofPresentation(proof,body,body,body);
  const statements=projectHostReportStatements(proof,body,body);
  assert.deepEqual(full,{
    hostCausalIndex:projectHostCausalIndex(proof),hostCoverageIssues:projectHostCoverageIssues(proof),
    hostRequirementSources:projectHostRequirementSources(proof,body,body),
    hostRequirementClaims:statements.claims,hostRequirementAssertions:statements.assertions,
    hostReportCitations:projectHostReportCitations(proof,body,body),hostReportCitationGaps:projectHostReportCitationGaps(proof,body,body)
  });
  const tampered=structuredClone(proof);tampered.acceptance.digest="0".repeat(64);
  assert.deepEqual(projectHostProofPresentation(tampered,body,body,body),{});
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
    assert.equal((original as any).hostCausalIndex,undefined);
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

// Simulate the exact pre-restoration #174 schema, without inventing current
// evidence for sources that the old writer omitted. Digest order follows the
// actual frozen proof signature as in the persisted historical object.
function legacyCausalSnapshot(proof:HostProofSummaryV1){
  const old=structuredClone(proof);
  delete old.causalTotal;
  old.sources=old.sources.filter(b=>!b.causalOnly).map(b=>{
    if(b.causal)delete b.causal.tool;
    return b;
  });
  const {digest:_digest,...acceptance}=old.acceptance;
  old.acceptance.digest=partialDigest({...old,acceptance});
  assert.ok(validHostProofSummary(old));
  return old;
}

test("causal index stays with selected frozen version; legacy omitted edges stay absent and new negative-only rows survive",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-causal-version-"));let store=await Store.open(join(dir,"state.sqlite"));
  try{
    const {root,task}=await fixture(store),path=join(dir,"private-path-synthetic.txt"),secret="PRIVATE_RESULT_CANNOT_APPEAR";
    const add=async(name:string,id:string,args:Record<string,unknown>,text:string,error=false)=>{
      await store.append(root.id,{role:"assistant",calls:[{name,id,arguments:args}]});
      const pointer=error?await saveReviewEvidence(store,root,{name,id},text,text,false,"counterevidence"):undefined;
      const row=await store.append(root.id,{role:"tool",name,callId:id,text,...(error&&{error:true}),...(pointer&&{reviewEvidence:pointer})});
      return {ref:"main#"+row.seq,tool:name,ok:!error,result:text} satisfies Proof;
    };
    const write=await add("write","w",{path,content:secret},"已写入");
    const read=await add("read","r",{path},"1|"+secret);
    const failed=await add("mcp_private_fixture","failure",{private:secret},"failed "+secret,true);
    const original=await build(store,root,task,[write,read,failed]);assert.ok(original);
    const legacy=legacyCausalSnapshot(original),v1=await publish(store,task,legacy);
    const get=async(task:Task,id:string)=>{
      const response=await readDeliveryVersion(store,"e",task,id);
      assert.ok(response&&"text" in response&&response.hostCausalIndex);
      return response.hostCausalIndex;
    };
    const old=await get(task,v1.id);
    assert.equal(old.completeness,"recorded_subset");assert.equal(old.total,null);assert.equal(old.omitted,null);
    assert.equal(old.events.length,2);
    const priorRead=old.events.find(e=>e.kind==="observation")!;
    assert.equal(priorRead.state,"invalidated");assert.equal(priorRead.relation,"read_after_write");
    assert.deepEqual(priorRead.after,{id:old.events.find(e=>e.kind==="action")!.id});
    assert.deepEqual(priorRead.invalidatedBy,{unavailable:true});
    const retry=await add("mcp_private_fixture","retry",{private:secret},"success "+secret);
    const later=await add("read","later",{path},"1|new "+secret);
    const current=await build(store,root,task,[write,read,failed,retry,later]);assert.ok(current);
    const negativeBinding=current.sources.find(b=>b.canonical===failed.ref)!;
    assert.ok(negativeBinding.causalOnly&&!negativeBinding.rawReadable&&negativeBinding.archiveManifestHash);
    // Losing raw diagnostic archive availability is not an acceptance gate.
    // Its exact host-observed row remains and no raw grant was issued.
    const failureRow=(await store.message(root.id,negativeBinding.seq))!;
    await store.remove(evidenceSourceKind(root.id),failureRow.reviewEvidence!.id);
    assert.ok(await hostProofCurrent(store,current,task,new Redactor(),signal));
    // A diagnostic row captured exactly earlier may later disappear. Unlike
    // original raw/required proof, it must not prevent the accepted delivery.
    await store.run("DELETE FROM messages WHERE session=? AND seq=?",root.id,negativeBinding.seq);
    assert.equal(await store.message(root.id,negativeBinding.seq),undefined);
    assert.ok(await hostProofCurrent(store,current,task,new Redactor(),signal));
    const v2=await publish(store,task,current),graph=await get(task,v2.id);
    assert.equal(graph.total,5);assert.equal(graph.omitted,0);assert.equal(graph.completeness,"bounded");
    const eventWrite=graph.events.find(e=>e.label==="写入文件")!,eventRead=graph.events.find(e=>e.relation==="read_after_write")!,negative=graph.events.find(e=>e.state==="failure")!;
    assert.deepEqual(eventRead.after,{id:eventWrite.id});assert.deepEqual(eventRead.invalidatedBy,{id:negative.id});
    assert.equal(eventRead.state,"invalidated");assert.equal(negative.proofRef,undefined);
    assert.ok(!graph.events.at(-1)!.after,"a later successful observation is not contiguous through arbitrary tools");
    assert.equal(graph.events.filter(e=>e.state==="failure").length,1,"retry cannot erase the earlier failure");
    assert.equal(graph.events.filter(e=>e.state==="unknown").length,1);
    assert.ok(graph.events.every((e,i)=>e.source==="main"&&e.order===i+1&&e.sourceGroup===eventRead.sourceGroup));
    assert.ok(!JSON.stringify(graph).includes(secret)&&!JSON.stringify(graph).includes(path)&&!JSON.stringify(graph).includes(root.id)&&!JSON.stringify(graph).includes("mcp_private_fixture")&&!JSON.stringify(graph).includes("main#"));
    assert.equal(await deliveryProofSlice(store,"e",task,v2.id,negativeBinding.proofRef,0,"alice",async()=>true),undefined);
    assert.deepEqual(await get(task,v1.id),old,"V1 / V2 / V1 must not join later observations to an old endpoint");
    assert.notEqual(eventRead.id,priorRead.id);
    await store.close();store=await Store.open(join(dir,"state.sqlite"));
    const live=(await store.employeeTask(task.id))!.task;
    assert.deepEqual(await get(live,v1.id),old);assert.deepEqual(await get(live,v2.id),graph);
    assert.equal((await readHostProofSummary(store,"e",live,v1.id,"alice"))?.acceptance.digest,legacy.acceptance.digest);
    await store.save("employee","e",{id:"e",ownerId:"different"});
    assert.equal(await readHostProofSummary(store,"e",live,v2.id,"alice"),undefined);
    const unauthorized=await readDeliveryVersion(store,"e",live,v2.id);
    assert.ok(!unauthorized||!("hostCausalIndex" in unauthorized)||unauthorized.hostCausalIndex===undefined);
  }finally{await store.close();await rm(dir,{recursive:true,force:true});}
});

test("causal graph reports its true bounded denominator and cannot fabricate omitted endpoints",async()=>{
  const store=await Store.open(":memory:");
  try{
    const {root,task}=await fixture(store),proofs:Proof[]=[];
    for(let i=0;i<55;i++)proofs.push((await record(store,root,"1|sample "+i,"r"+i)).proof);
    const snapshot=await build(store,root,task,proofs);assert.ok(snapshot);
    const bounded=projectHostCausalIndex(snapshot);assert.ok(bounded);
    assert.equal(bounded.total,55);assert.equal(bounded.events.length,48);assert.equal(bounded.omitted,7);
    assert.equal(bounded.events.filter(e=>e.after||e.invalidatedBy).length,0);
    assert.equal(bounded.events.length,new Set(bounded.events.map(e=>e.id)).size);
    // A graph is derived only after checking the signed snapshot. No fallback
    // to a current task row if a persisted version/graph is tampered with.
    const tampered=structuredClone(snapshot);tampered.causalTotal=0;
    assert.equal(projectHostCausalIndex(tampered),undefined);
  }finally{await store.close();}
});


test("coverage metrics and provenance freeze with the selected version, never inflate the visible 48-fact slice",async()=>{
  const store=await Store.open(":memory:");
  try{
    const {root,task}=await fixture(store);
    const r=await record(store,root,"1|synthetic result","coverage-record");
    const old=await build(store,root,task,[r.proof]);assert.ok(old);
    const v1=await publish(store,task,old);
    const counts=emptyHostRequirementCounts();counts.observed=45;counts.unknown=10;
    // This fixture exercises immutable projection, not the requirement
    // evaluator; one batch observation may cover multiple known objects.
    const facts:Array<HostRequirementSummary["facts"][number]>=Array.from({length:55},(_,i)=>({
      id:"r"+i,label:"Synthetic registered topic "+i,requirementId:"r"+i,requirementSource:"model_registered",
      state:i<45?"observed":"unknown",evidenceState:i<45?"linked":"unconfirmed",investigated:true,
    }));
    const requirements:HostRequirementSummary={scope:"registered",counts,requiredCount:55,facts,revision:0,digest:partialDigest("registered synthetic"),
      coverage:{version:1,denominator:55,evidenceCount:45,programVerifiedCount:0,investigatedCount:55,notDisclosedCount:0}};
    const reportEvidence=Object.fromEntries(facts.map(f=>[f.id,[r.proof.ref]]));
    const next=await buildHostProofSummary(store,root,task,{disposition:"host_checked",bodyDigest:partialDigest(body),requirements,
      reportEvidence,sources:[{session:root,rows:await store.messages(root.id),after:0}],proofs:[r.proof]},new Redactor(),signal);assert.ok(next);
    const v2=await publish(store,task,next);
    assert.equal(next.acceptance.facts.length,48);assert.equal(next.acceptance.coverage?.denominator,55);assert.equal(next.acceptance.coverage?.evidenceCount,45);
    assert.equal(next.acceptance.coverage?.programVerifiedCount,0);assert.ok(next.acceptance.omittedCount>=7);
    assert.ok(next.acceptance.facts.every(f=>f.requirementSource==="model_registered"&&f.evidenceState&&f.proofRef));
    const view1=await readDeliveryVersion(store,"e",task,v1.id),view2=await readDeliveryVersion(store,"e",task,v2.id);
    assert.ok(view1&&"hostAcceptance" in view1&&view2&&"hostAcceptance" in view2);
    assert.equal(view1.hostAcceptance?.coverage,undefined);
    assert.equal(view2.hostAcceptance?.coverage?.evidenceCount,requirements.coverage?.evidenceCount);
    assert.equal(view2.hostAcceptance?.coverage?.issues?.total,10);assert.equal(view2.hostAcceptance?.coverage?.issues?.items.length,8);
    assert.equal(view2.hostAcceptance?.coverage?.issues?.omitted,2);
    assert.ok("hostCoverageIssues" in view2);assert.equal(view2.hostCoverageIssues?.items.length,10);assert.equal(view2.hostCoverageIssues?.omitted,0);
    assert.ok(view2.hostCoverageIssues?.items.every(i=>i.reason==="ambiguous_result"));
    assert.ok(!("hostCoverageIssues" in view1)||view1.hostCoverageIssues===undefined);
    assert.deepEqual((await readHostProofSummary(store,"e",task,v1.id,"alice"))?.acceptance,old.acceptance);
    assert.ok(!JSON.stringify(view2.hostAcceptance).includes("synthetic result"));
  }finally{await store.close();}
});

test("typed process result is a human-readable frozen fact, never inferred from command output",async()=>{
  const store=await Store.open(":memory:");
  try{
    const {root,task}=await fixture(store),scope={workspace:"fixture-scope",cwd:"fixture-scope",assigned:true,windows:false};
    async function add(name:string,id:string,args:Record<string,unknown>,text:string,commandReceipt?:Message["commandReceipt"],error=false){
      await store.append(root.id,{role:"assistant",calls:[{name,id,arguments:args}]});
      const row=await store.append(root.id,{role:"tool",name,callId:id,text,...(commandReceipt&&{commandReceipt}),...(error&&{error:true})});
      return {ref:"main#"+row.seq,tool:name,ok:!error,result:text} satisfies Proof;
    }
    const launch=await add("bash","launch",{command:"node synthetic-check",background:true},"started",{scope,identity:"fixture-job",job:7,running:true});
    const result=await add("bash_poll","poll",{job_id:7},"done",{scope,identity:"fixture-job",job:7,exit:0});
    const failure=await add("bash","fail",{command:"node synthetic-failure"},"failed",{scope,exit:3},true);
    const fake=await add("bash","fake",{command:"echo exit=0"},"exit=0");
    const proof=await build(store,root,task,[launch,result,failure,fake]);assert.ok(proof);
    const current=projectHostCausalIndex(proof)!;
    const running=current.events.find(e=>e.processResult?.kind==="running");
    const completed=current.events.find(e=>e.relation==="job_completed");
    assert.ok(running&&completed);assert.deepEqual(completed.after,{id:running.id});assert.deepEqual(completed.processResult,{kind:"exit",code:0});
    assert.ok(current.events.some(e=>e.state==="failure"&&e.processResult?.kind==="exit"&&e.processResult.code===3));
    assert.equal(current.events.at(-1)!.processResult,undefined);
    const old=structuredClone(proof);for(const b of old.sources)if(b.causal)delete b.causal.processResult;
    const {digest:_,...acceptance}=old.acceptance;old.acceptance.digest=partialDigest({...old,acceptance});
    const v1=await publish(store,task,old),v2=await publish(store,task,proof);
    const selected1=await readDeliveryVersion(store,"e",task,v1.id),selected2=await readDeliveryVersion(store,"e",task,v2.id);
    assert.ok(selected1&&"hostCausalIndex" in selected1&&selected1.hostCausalIndex?.events.every(e=>e.processResult===undefined));
    assert.ok(selected2&&"hostCausalIndex" in selected2);assert.deepEqual(selected2.hostCausalIndex,current);
    assert.deepEqual((await readDeliveryVersion(store,"e",task,v1.id) as any).hostCausalIndex,selected1.hostCausalIndex);
    assert.ok(!JSON.stringify(current).includes("fixture-job")&&!JSON.stringify(current).includes("fixture-scope"));
  }finally{await store.close();}
});

test("summary-only exact published statements are independent of source truth, claims without links and old versions",async()=>{
  const store=await Store.open(":memory:");
  try{
    const {root,task}=await fixture(store);
    const price="基础档月付8元",native=await record(store,root,price,"native");
    const call={id:"actual-js",name:"browser_eval",arguments:{tab:"fixture",code:"return {name:'Example Flash',rate: '0.6x'}"}};
    await store.append(root.id,{role:"assistant",calls:[call]});
    const raw='{"value":{"name":"Example Flash","rate":"0.6x"}}';
    const evaluated=await store.append(root.id,{role:"tool",name:"browser_eval",callId:call.id,text:raw});
    const evalRef="main#"+evaluated.seq;
    const summary="| 套餐与价格 | 基础档月付8元 |\n| 模型与倍率 | 示例Flash为0.6倍 |\n| 排队 | 报告称未确认等待时长 |\n| 条款 | 尚未核对续费规则 |";
    const claims={price,model:"示例Flash为0.6倍",queue:"报告称未确认等待时长",separate:"尚未核对续费规则",forged:"没有写进报告的价格"};
    const counts=emptyHostRequirementCounts();counts.observed=2;counts.unknown=1;counts.pending=2;
    const requirements:HostRequirementSummary={scope:"registered",requiredCount:5,revision:0,digest:partialDigest(["synthetic-claims"]),counts,
      facts:Object.entries(claims).map(([id])=>({id,label:id,requirementId:id,requirementSource:"model_registered" as const,
        state:id==="price"||id==="separate"?"observed" as const:id==="model"?"unknown" as const:"pending" as const,
        evidenceState:id==="price"||id==="separate"?"linked" as const:id==="model"?"unconfirmed" as const:"none" as const,
        investigated:["price","separate","model"].includes(id)})),coverage:{version:1,denominator:5,evidenceCount:0,programVerifiedCount:0,sourceAssociationCount:2,toolOutputAssociationCount:1,investigatedCount:3,notDisclosedCount:0}};
    const proof=await buildHostProofSummary(store,root,task,{disposition:"host_checked",bodyDigest:partialDigest(""),reportBody:"",reportSummary:summary,
      requirements,reportClaims:claims,reportClaimRefs:{price:[native.proof.ref],model:[evalRef]},
      reportEvidence:{price:[native.proof.ref],model:[evalRef],separate:[native.proof.ref]},
      reportEvidenceKinds:{price:{[native.proof.ref]:"native_observation"},model:{[evalRef]:"tool_output"},separate:{[native.proof.ref]:"native_observation"}},
      reportExcerpts:{price:[{ref:native.proof.ref,format:"read",start:0,chars:price.length,digest:partialDigest(price)}],
       model:[{ref:evalRef,format:"raw",start:0,chars:raw.length,digest:partialDigest(raw)}]},
      sources:[{session:root,rows:await store.messages(root.id),after:0}],proofs:[native.proof,{ref:evalRef,tool:"browser_eval",result:raw,ok:true}]},new Redactor(),signal);
    assert.ok(proof);
    const old=structuredClone(proof);delete old.requirementClaims;delete old.requirementCitations;delete old.reportSummary;
    if(old.acceptance.coverage){delete old.acceptance.coverage.sourceAssociationCount;delete old.acceptance.coverage.toolOutputAssociationCount;}
    for(const e of old.requirementExcerpts||[])delete e.summaryStart;
    const {digest:_,...acceptance}=old.acceptance;old.acceptance.digest=partialDigest({...old,acceptance});
    async function save(p:HostProofSummaryV1){
      const r=await saveDeliveryVersion(store,"e",task,summary+"\n\n引用原始回执。","host_checked",undefined,"",undefined,false,undefined,undefined,undefined,p);
      assert.ok(r);await persist(store,task);return r.version.id;
    }
    const oldId=await save(old),version=await save(proof);
    const detail=await readDeliveryVersion(store,"e",task,version);
    assert.ok(detail&&"text" in detail);
    const ids=new Map(proof.acceptance.facts.filter(f=>f.requirementId).map(f=>[f.requirementId!,f.id]));
    const map=new Map((detail.hostRequirementClaims||[]).map(c=>[c.factId,c]));
    assert.equal(map.size,4);assert.equal(map.get(ids.get("forged")!),undefined);
    assert.deepEqual(map.get(ids.get("price")!),{factId:ids.get("price"),text:price,citationState:"native_observation"});
    assert.equal(map.get(ids.get("model")!)?.citationState,"tool_output");
    assert.equal(map.get(ids.get("queue")!)?.citationState,"unlinked");
    assert.equal(map.get(ids.get("separate")!)?.citationState,"unlinked","independent requirement receipt must not silently support a distinct claim-only statement");
    const sources=new Map((detail.hostRequirementSources||[]).map(s=>[s.factId,s]));
    assert.equal(sources.get(ids.get("price")!)?.evidenceText,price,"summary-only exact quote is already published, not newly exposed raw");
    assert.equal(sources.get(ids.get("model")!)?.citationState,"tool_output");
    assert.equal(sources.get(ids.get("model")!)?.evidenceText,undefined);
    assert.equal(sources.get(ids.get("queue")!),undefined);
    assert.ok(!JSON.stringify(detail.hostRequirementClaims).includes("Example Flash"),"unpublished raw tool data remains private");
    assert.equal(projectHostRequirementClaims(proof,"","Different summary"),undefined,"same-version summary digest fence");
    assert.equal((await readDeliveryVersion(store,"e",task,oldId) as any).hostRequirementClaims,undefined);
    const ref=proof.acceptance.facts.find(f=>f.requirementId==="model")?.proofRef;assert.ok(ref);
    const page=await deliveryProofSlice(store,"e",task,version,ref,0,"alice",async()=>true);
    assert.ok(page&&"result" in page);assert.equal(page.requirementExcerpts?.[0]?.text,raw);
    assert.equal(page.assertionExcerpts,undefined);
    assert.equal(await deliveryProofSlice(store,"e",task,version,ref,0,"other",async()=>true),undefined);
  }finally{await store.close();}
});

test("private assertion excerpts use the selected receipt, signed pointer and per-version claim ID",async()=>{
  const store=await Store.open(":memory:");
  try{
    const {root,task}=await fixture(store);
    const quotes=["Default: 20 entries.","Maximum: 100 entries.","Trial: 14 days."];
    const first=await record(store,root,"1|"+quotes[0]+"\n2|"+quotes[1],"limits");
    const second=await record(store,root,"1|"+quotes[2],"trial");
    const archived=await record(store,root,"Full original without the preview label.","archive",false,true);
    const claims=["默认额度20项。","最大额度100项。","试用期14天。","暂未确认例外情况。","报告描述了归档材料。"];
    const text=claims.join("\n"),refs=[first.proof.ref,second.proof.ref,archived.proof.ref];
    const counts=emptyHostRequirementCounts();counts.observed=1;
    const pointer=(ref:string,quote:string,start=0)=>({ref,format:"read" as const,start,chars:quote.length,digest:partialDigest(quote)});
    const pointers=[pointer(refs[0],quotes[0]),pointer(refs[0],quotes[1],quotes[0].length+1),
      pointer(refs[1],quotes[2]),undefined,pointer(refs[2],archived.row.text!)];
    const proof=await buildHostProofSummary(store,root,task,{disposition:"host_checked",bodyDigest:partialDigest(text),reportBody:text,
      requirements:{scope:"registered",requiredCount:1,counts,revision:0,digest:partialDigest("limits"),
        facts:[{id:"plan",requirementId:"plan",state:"observed",label:"套餐",evidenceState:"linked"}]},
      reportEvidence:{plan:refs},reportEvidenceKinds:{plan:Object.fromEntries(refs.map(ref=>[ref,"native_observation" as const]))},
      reportAssertions:claims.map((claim,i)=>({id:"plan",claim,kind:"native_observation",pointer:pointers[i]})),
      sources:[{session:root,rows:await store.messages(root.id),after:0}],proofs:[first.proof,second.proof,archived.proof]},new Redactor(),signal);
    assert.ok(proof);
    async function save(snapshot:HostProofSummaryV1){
      const v=await saveDeliveryVersion(store,"e",task,text,"host_checked",undefined,text,undefined,false,undefined,undefined,undefined,snapshot);
      assert.ok(v);await persist(store,task);return v.version.id;
    }
    const version=await save(proof),detail=await readDeliveryVersion(store,"e",task,version);
    assert.ok(detail&&"text" in detail&&detail.hostRequirementAssertions);
    const [a,b,c,unlinked,preview]=detail.hostRequirementAssertions.items;
    assert.equal(a.proofRef,b.proofRef);assert.notEqual(a.claimId,b.claimId);assert.notEqual(a.proofRef,c.proofRef);
    assert.equal(unlinked.proofRef,undefined);assert.ok(preview.proofRef);
    assert(!JSON.stringify(detail).includes(quotes[0]));
    const page=(id:string,ref:string,offset=0,user="alice",redact?:Redactor)=>deliveryProofSlice(store,"e",task,id,ref,offset,user,async()=>true,redact);
    const one=await page(version,a.proofRef!),two=await page(version,c.proofRef!),later=await page(version,a.proofRef!,1);
    assert.ok(one&&"result" in one&&two&&"result" in two&&later&&"result" in later);
    assert.deepEqual(one.assertionExcerpts,[a,b].map(({factId,claimId},i)=>({factId,claimId,text:quotes[i]})));
    assert.deepEqual(two.assertionExcerpts,[{factId:c.factId,claimId:c.claimId,text:quotes[2]}]);
    assert.equal(later.assertionExcerpts,undefined);assert.equal(await page(version,a.proofRef!,0,"other"),undefined);
    const original=await page(version,preview.proofRef!);
    assert.ok(original&&"result" in original);assert.equal(original.assertionExcerpts,undefined);
    const guard=new Redactor();guard.add(quotes[1]);
    assert.deepEqual(await page(version,a.proofRef!,0,"alice",guard),{unavailable:"sensitive_omitted"});
    const changed=structuredClone(proof);
    changed.requirementAssertions!.items[1].binding!.excerpt.start=0;
    const {digest:_,...acceptance}=changed.acceptance;changed.acceptance.digest=partialDigest({...changed,acceptance});
    const changedId=await save(changed),changedPage=await page(changedId,a.proofRef!);
    assert.ok(changedPage&&"result" in changedPage);assert.deepEqual(changedPage.assertionExcerpts?.map(e=>e.text),[quotes[0]]);
    assert.notEqual(changedPage.assertionExcerpts![0].claimId,a.claimId);
  }finally{await store.close();}
});

test("freeze and project only complete report statements, including previous signed locators",async()=>{
  const store=await Store.open(":memory:");
  try {
    const {root,task}=await fixture(store);
    const whole="本产品不支持退款。",cropped="支持退款。",receipt=await record(store,root,whole,"policy");
    const counts=emptyHostRequirementCounts();counts.observed=1;
    const requirements:HostRequirementSummary={scope:"registered",requiredCount:1,revision:0,digest:partialDigest("policy"),counts,
      facts:[{id:"policy",requirementId:"policy",label:"Policy",state:"observed",evidenceState:"linked"}]};
    const freeze=async(body:string,claim:string,sourceQuote?:string)=>{
      const source=sourceQuote?await record(store,root,"1|"+sourceQuote,"source-"+await store.lastSeq(root.id)):receipt;
      const ref=source.proof.ref;
      const p=await buildHostProofSummary(store,root,task,{disposition:"host_checked",requirements,bodyDigest:partialDigest(body),
        reportBody:body,reportClaims:{policy:claim},reportClaimRefs:{policy:[ref]},reportEvidence:{policy:[ref]},
        reportEvidenceKinds:{policy:{[ref]:"native_observation"}},
        ...(sourceQuote&&{reportExcerpts:{policy:[{ref,format:"read" as const,start:0,chars:sourceQuote.length,digest:partialDigest(sourceQuote)}]}}),
        sources:[{session:root,rows:await store.messages(root.id),after:0}],proofs:[source.proof]},new Redactor(),signal);
      assert.ok(p);
      return p;
    };
    for(const [body,claim] of [[whole,cropped],["Supports refunds only after approval.","Supports refunds"],
      ["| Policy | Does not support refunds |","support refunds"],["备注：若支持退款。",cropped],["每月 37.5 credits。","每月 37"],["退款？","退款"],
      ["本产品不\n支持退款。",cropped],["Supports refunds\nonly after approval.","Supports refunds"]]){
      const p=await freeze(body,claim);
      assert.equal(p.requirementClaims,undefined);
    }
    for(const [body,claim] of [[whole,whole],["情况如下。"+whole+"请留意。",whole],["## 退款政策","退款政策"],
      ["- "+whole,whole],["| 项目 | **本产品不支持退款** |","本产品不支持退款"],["项目 | 状态\n---|---\n退款 | 当前未开放","当前未开放"],["Intro. Refunds are unavailable. Next.","Refunds are unavailable."]]){
      const p=await freeze(body,claim);
      assert.equal(projectHostRequirementClaims(p,body)?.[0].text,claim);
    }
    const claim="Basic 当前每月价格：37 credits/月（原 29 credits）",quote="The Basic monthly rate changed from 29 to 37 credits.";
    const body="1. "+claim+"。原文："+quote, snapshot=await freeze(body,claim,quote);
    assert.equal(projectHostRequirementClaims(snapshot,body)?.[0]?.text,claim);
    assert.equal(projectHostRequirementSources(snapshot,body)?.[0]?.evidenceText,quote);
    const seatClaim="Seat codes 标签后列出的座位编码是 12 和 34。",seatQuote="Seat codes: 12 34 only.";
    const seatBody="1. /seats："+seatClaim+"逐字英文原文：`"+seatQuote+"`";
    const seatProof=await freeze(seatBody,seatClaim,seatQuote);
    assert.equal(projectHostRequirementClaims(seatProof,seatBody)?.[0]?.text,seatClaim);
    assert.equal(projectHostRequirementSources(seatProof,seatBody)?.[0]?.evidenceText,seatQuote);
    const noStop=seatClaim.slice(0,-1);
    for(const separator of ["；","，","; ",", "]){
      const text="1. "+noStop+separator+"逐字原文：`"+seatQuote+"`";
      const paired=await freeze(text,noStop,seatQuote);
      assert.equal(projectHostRequirementClaims(paired,text)?.[0]?.text,noStop);
      assert.equal(projectHostRequirementSources(paired,text)?.[0]?.evidenceText,seatQuote);
      for(const qualifier of ["仅限首日","原文尚待确认","逐字原文： "])
        assert.equal((await freeze("1. "+noStop+separator+qualifier,noStop)).requirementClaims,undefined);
    }
    const price="Basic 当前每月价格：每月 37 credits（勘误把 29 改为 37）";
    for(const suffix of ['｜原文："'+quote+'"',' | 原文："'+quote+'"','（原文：'+quote+'）']){
      const text="1. "+price+suffix;
      assert.equal(projectHostRequirementClaims(await freeze(text,price),text)?.[0]?.text,price);
    }
    for(const text of ["1. 尚未证实 /seats："+seatClaim,"1. /seats：不"+seatClaim,
      "1. "+price+"｜除非本月有调整","1. "+price+"（条件待定）"]){
      assert.equal((await freeze(text,text.includes(seatClaim)?seatClaim:price)).requirementClaims,undefined);
    }
    const combined=claim+'。原文："'+quote+'"',secondReport="1. "+combined;
    assert.equal(projectHostRequirementClaims(await freeze(secondReport,combined),secondReport)?.[0]?.text,combined);
    const legacy=await freeze(whole,whole);
    legacy.requirementExcerpts=[{factId:legacy.requirementClaims![0]!.factId,proofRef:legacy.acceptance.facts[0]!.proofRef!,format:"read",
      start:0,bodyStart:whole.indexOf(cropped),chars:cropped.length,digest:partialDigest(cropped)}];
    const c=legacy.requirementClaims![0]!;
    Object.assign(c,{start:whole.indexOf(cropped),chars:cropped.length,digest:partialDigest(cropped)});
    const {digest:_,...acceptance}=legacy.acceptance;legacy.acceptance.digest=partialDigest({...legacy,acceptance});
    assert.ok(validHostProofSummary(legacy));
    assert.equal(projectHostRequirementClaims(legacy,whole),undefined);
    assert.equal(projectHostRequirementSources(legacy,whole)?.[0]?.evidenceText,undefined);
  } finally {await store.close();}
});

test("live proof batch reads the exact author and receipt rows of one source at one database instant",async()=>{
  const store=await Store.open(":memory:");
  try {
    const {root,task}=await fixture(store);
    const records=await Promise.all(["north","south","east","west"].map((text,i)=>record(store,root,text,"call-"+i)));
    const proof=await build(store,root,task,records.map(x=>x.proof));assert.ok(proof);
    const all=store.all.bind(store),snapshots:unknown[][]=[];
    store.all=(sql,...params)=>{
      if(sql.includes("FROM messages WHERE session=? AND seq IN ("))snapshots.push(params);
      return all(sql,...params);
    };
    assert.equal(await hostProofCurrent(store,proof,task,new Redactor(),signal),true);
    assert.equal(snapshots.length,1,"one bounded fresh snapshot for all four exact source bindings");
    assert.deepEqual(snapshots[0]!.filter(v=>typeof v==="number").sort((a,b)=>Number(a)-Number(b)),
      proof.sources.flatMap(b=>[b.authorSeq,b.seq]).sort((a,b)=>Number(a)-Number(b)));
    await store.run("DELETE FROM messages WHERE session=? AND seq=?",root.id,proof.sources[1]!.authorSeq!);
    assert.equal(await hostProofCurrent(store,proof,task,new Redactor(),signal),false);
  } finally { await store.close(); }
});
test("cancellation in the final source read cannot accept a task",async()=>{
  const store=await Store.open(":memory:");
  try {
    const {root,task}=await fixture(store),rec=await record(store,root,"observed","last-call");
    const proof=await build(store,root,task,[rec.proof]);assert.ok(proof);
    const controller=new AbortController(),point=store.message.bind(store),many=store.messagesBySeqs.bind(store),all=store.all.bind(store);
    // Abort at the same boundary in a two-read implementation or a paired read:
    // successful DB completion of the final author's row, before guard return.
    const author=proof.sources[0]!.authorSeq;assert.ok(author);
    store.message=async(s,seq)=>{const row=await point(s,seq);if(seq===author)controller.abort();return row;};
    store.messagesBySeqs=async(s,seqs)=>{const rows=await many(s,seqs);if(seqs.includes(author))controller.abort();return rows;};
    store.all=async(sql,...params)=>{const rows=await all(sql,...params);
      if(sql.includes("FROM messages WHERE session=? AND seq IN (")&&params.includes(author))controller.abort();
      return rows;
    };
    await assert.rejects(()=>hostProofCurrent(store,proof,task,new Redactor(),controller.signal),{name:"AbortError"});
  } finally { await store.close(); }
});

test("batched source guard never borrows equal seqs from another source or ignores a new retirement cut",async()=>{
  const store=await Store.open(":memory:");
  try {
    const {root,task}=await fixture(store);
    const child=await store.newSession({taskId:task.id,employeeId:root.employeeId,ownerId:root.ownerId,phaseParent:root.id,stageSource:root.id,
      phaseRole:"browser_agent",phaseSeq:1,phaseCallId:"child",cwd:process.cwd()});
    const parentRow=await record(store,root,"parent original","same-id");
    const childRow=await record(store,child,"child original","same-id");
    const proof=await buildHostProofSummary(store,root,task,{disposition:"host_checked",bodyDigest:partialDigest(body),
      sources:[{session:root,rows:await store.messages(root.id),after:0},{session:child,rows:await store.messages(child.id),after:0}],
      proofs:[parentRow.proof,{...childRow.proof,ref:child.id+"#"+childRow.row.seq}]},new Redactor(),signal);
    assert.ok(proof);assert.equal(proof.sources.length,2);
    const all=store.all.bind(store),ids:string[]=[];
    let cutDuringRead=false;
    store.all=async(sql,...params)=>{
      if(sql.includes("FROM messages WHERE session=? AND seq IN (")){
        // Query must be addressed to only the bound source/session, including
        // when the two stores have identical seqs and tool call ids.
        const sid=params[0];assert.equal(params[2],sid);assert.equal(params[3],sid);ids.push(String(sid));
        if(cutDuringRead&&sid===child.id)
          await store.save("retired-session-context",child.id,{generation:"new-cut",whole:true,ids:[],sources:[]});
      }
      return all(sql,...params);
    };
    assert.equal(await hostProofCurrent(store,proof,task,new Redactor(),signal),true);
    assert.deepEqual(ids,[root.id,child.id]);
    cutDuringRead=true;
    assert.equal(await hostProofCurrent(store,proof,task,new Redactor(),signal),false);
    cutDuringRead=false;
    await store.remove("retired-session-context",child.id);
    await store.saveSession({...child,ownerId:"unrelated"});
    assert.equal(await hostProofCurrent(store,proof,task,new Redactor(),signal),false);
    await store.saveSession(child);
    await store.run("DELETE FROM messages WHERE session=? AND seq=?",child.id,childRow.row.seq);
    assert.equal(await hostProofCurrent(store,proof,task,new Redactor(),signal),false);
  }finally{await store.close();}
});
test("current exact source checks remain bounded and cover the final batch, including in a commit transaction",async()=>{
  const store=await Store.open(":memory:");
  try {
    const {root,task}=await fixture(store),proofs:Proof[]=[];
    for(let i=0;i<40;i++){const r=await record(store,root,"fixture "+i,"call-"+i);proofs.push(r.proof);}
    const proof=await build(store,root,task,proofs);assert.ok(proof);assert.equal(proof.sources.length,40);
    const all=store.all.bind(store),batches:number[][]=[];
    store.all=async(sql,...params)=>{
      if(sql.includes("FROM messages WHERE session=? AND seq IN (")){
        const seqs=params.filter((n):n is number=>typeof n==="number");
        assert(seqs.length<=64);batches.push(seqs);
      }
      return all(sql,...params);
    };
    await store.transaction(async()=>assert.equal(await hostProofCurrent(store,proof,task,new Redactor(),signal),true));
    assert.deepEqual(batches.map(b=>b.length),[64,16]);
    await store.run("DELETE FROM messages WHERE session=? AND seq=?",root.id,proof.sources.at(-1)!.authorSeq!);
    await store.transaction(async()=>assert.equal(await hostProofCurrent(store,proof,task,new Redactor(),signal),false));
  }finally{await store.close();}
});

test("freezing many exact same-source call pairs uses one bounded snapshot plus the independent live recheck",async()=>{
  const store=await Store.open(":memory:");
  try {
    const {root,task}=await fixture(store),proofs:Proof[]=[];
    const calls=Array.from({length:12},(_,i)=>({id:"source-"+i,name:"read",arguments:{path:"/fixture/source-"+i}}));
    await store.append(root.id,{role:"assistant",calls});
    for(const c of calls){const row=await store.append(root.id,{role:"tool",callId:c.id,name:c.name,text:"observed "+c.id});
      proofs.push({ref:"main#"+row.seq,tool:c.name,ok:true,result:row.text!});}
    const all=store.all.bind(store),one=store.message.bind(store);let point=0;const snapshots:unknown[][]=[];
    store.message=async(...args)=>{point++;return one(...args);};
    store.all=(sql,...params)=>{if(sql.includes("FROM messages WHERE session=? AND seq IN ("))snapshots.push(params);return all(sql,...params);};
    const result=await build(store,root,task,proofs);assert.ok(result);
    assert.equal(result.sources.length,12);assert(result.sources.every(x=>x.rawReadable));
    assert.equal(point,0,"freeze must not separately re-read any exact known call or receipt");
    assert.equal(snapshots.length,2,"initial freeze and independent live recheck, not one query per proof");
    const requested=[...new Set(result.sources.flatMap(b=>[b.authorSeq,b.seq]))].sort((a,b)=>Number(a)-Number(b));
    for(const snapshot of snapshots)assert.deepEqual(snapshot.filter(v=>typeof v==="number").sort((a,b)=>Number(a)-Number(b)),requested);
  }finally{await store.close();}
});
test("freeze retains optional observations with missing original authors but never grants raw access or required proof",async()=>{
  const store=await Store.open(":memory:");
  try {
    const {root,task}=await fixture(store);
    const gone=await record(store,root,"receipt still exists","gone-author"),good=await record(store,root,"actual independent source","good");
    const missing=await record(store,root,"missing return","gone-return");
    const prior=await store.messages(root.id),author=prior.find(m=>m.role==="assistant"&&m.calls?.some(c=>c.id==="gone-author"))!;
    await store.run("DELETE FROM messages WHERE session=? AND seq=?",root.id,author.seq);
    await store.run("DELETE FROM messages WHERE session=? AND seq=?",root.id,missing.row.seq);
    const input={disposition:"host_checked" as const,bodyDigest:partialDigest(body),sources:[{session:root,rows:prior,after:0}],proofs:[gone.proof,good.proof,missing.proof]};
    const result=await buildHostProofSummary(store,root,task,input,new Redactor(),signal);
    assert.ok(result);assert.equal(result.sources.length,2);
    const bad=result.sources.find(s=>s.canonical===gone.proof.ref);assert(bad&&!bad.rawReadable&&bad.authorSeq===undefined);
    assert(result.sources.find(s=>s.canonical===good.proof.ref)?.rawReadable);
    const counts=emptyHostRequirementCounts();counts.condition_met=1;
    const req:HostRequirementSummary={scope:"closed",requiredCount:1,counts,revision:0,digest:partialDigest("requirement"),
      facts:[{id:"item",label:"Fixture fixed item",state:"condition_met",requirementId:"item"}]};
    for(const ref of [gone.proof.ref,missing.proof.ref])
      assert.equal(await buildHostProofSummary(store,root,task,{...input,requirements:req,requirementEvidence:{item:[ref]}},new Redactor(),signal),undefined);
    assert.ok(await buildHostProofSummary(store,root,task,{...input,requirements:req,requirementEvidence:{item:[good.proof.ref]}},new Redactor(),signal));
  }finally{await store.close();}
});
test("duplicate issued calls or returns remain ambiguous after indexing, even if a duplicate return is excluded",async()=>{
  const store=await Store.open(":memory:");
  try{
    const {root,task}=await fixture(store);
    const calls=[
      {id:"duplicate-author",name:"read",arguments:{path:"/fixture/a"}},
      {id:"duplicate-return",name:"read",arguments:{path:"/fixture/b"}},
      {id:"duplicate-in-batch",name:"read",arguments:{path:"/fixture/c"}}
    ];
    await store.append(root.id,{role:"assistant",calls:[...calls,calls[2]!]});
    await store.append(root.id,{role:"assistant",calls:[calls[0]!]});
    const proofs:Proof[]=[];
    for(const c of calls){const row=await store.append(root.id,{role:"tool",callId:c.id,name:c.name,text:"ordinary observation "+c.id});
      proofs.push({ref:"main#"+row.seq,tool:c.name,ok:true,result:row.text!});}
    await store.append(root.id,{role:"tool",callId:"duplicate-return",name:"read",text:"hidden duplicate",historicalRead:true} as Message);
    const result=await build(store,root,task,proofs);assert.ok(result);
    assert.equal(result.sources.length,3);assert(result.sources.every(b=>!b.rawReadable&&b.authorSeq===undefined));
    const counts=emptyHostRequirementCounts();counts.condition_met=1;
    const req:HostRequirementSummary={scope:"closed",requiredCount:1,counts,revision:0,digest:partialDigest("requirement"),
      facts:[{id:"item",label:"Fixture fixed item",state:"condition_met",requirementId:"item"}]};
    for(const p of proofs)assert.equal(await build(store,root,task,proofs,{requirements:req,requirementEvidence:{item:[p.ref]}}),undefined);
  }finally{await store.close();}
});


test("freeze snapshot is bounded by the visible window, not by the total causal history",async()=>{
  const store=await Store.open(":memory:");
  try {
    const {root,task}=await fixture(store),proofs:Proof[]=[];
    for(let i=0;i<60;i++){const r=await record(store,root,"bounded source "+i,"bound-"+i);proofs.push(r.proof);}
    const all=store.all.bind(store),groups:number[][]=[];
    store.all=(sql,...params)=>{if(sql.includes("FROM messages WHERE session=? AND seq IN ("))groups.push(params.filter((v):v is number=>typeof v==="number"));return all(sql,...params);};
    const result=await build(store,root,task,proofs);assert.ok(result);
    assert.equal(result.acceptance.facts.length,48);assert.equal(result.causalTotal,60);
    assert.equal(result.acceptance.omittedCount,12);
    assert.deepEqual(groups.map(x=>x.length),[64,32,64,32]);
    const retained=proofs.slice(0,48).map(p=>Number(p.ref.slice(5)));
    for(const group of groups)assert(group.every(seq=>retained.includes(seq)||retained.includes(seq+1)));
  }finally{await store.close();}
});
test("a cancelled freeze or a changed row at its independent final recheck cannot publish the snapshot",async()=>{
  const store=await Store.open(":memory:");
  try {
    const {root,task}=await fixture(store),rec=await record(store,root,"original","changing");
    const input={disposition:"host_checked" as const,bodyDigest:partialDigest(body),sources:[{session:root,rows:await store.messages(root.id),after:0}],proofs:[rec.proof]};
    const all=store.all.bind(store),controller=new AbortController();
    store.all=async(sql,...params)=>{const rows=await all(sql,...params);if(sql.includes("snapshot_kind"))controller.abort();return rows;};
    await assert.rejects(()=>buildHostProofSummary(store,root,task,input,new Redactor(),controller.signal),{name:"AbortError"});
    let loads=0;
    store.all=async(sql,...params)=>{
      // A mutation after freeze, before the independent verification, must
      // not be hidden by reuse of the frozen source snapshot.
      if(sql.includes("snapshot_kind")&&++loads===2)
        await store.run("DELETE FROM messages WHERE session=? AND seq=?",root.id,rec.row.seq);
      return all(sql,...params);
    };
    assert.equal(await buildHostProofSummary(store,root,task,input,new Redactor(),signal),undefined);
    assert.equal(loads,2);
  }finally{await store.close();}
});
