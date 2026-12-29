import assert from "node:assert/strict";
import { test } from "node:test";
import { Store, taskRequirementKind, type Session, type Message } from "../server/core/store";
import type { Task } from "../server/core/employee";
import { parseAssignedRequirements, parseAuthenticatedRequirements, captureTaskRequirementInput, ensureTaskRequirementSet, checkTaskRequirements, requirementView, bindRequirementAttachmentInput, recordRequirementAttachmentChange, requirementExcerptSource, exactRequirementExcerpt, browserEvalQuoteStatus, BROWSER_EVAL_CONTEXT_POLICY, type BrowserEvalContextPolicy } from "../server/core/task-requirements";
import { mainCoverage, loadTaskBrief, recordPhaseInBrief, openPhaseCoverage, buildPhaseContextBrief } from "../server/core/phase-context";
import { buildHostProofSummary, projectHostRequirementClaims, projectHostRequirementSources, validHostProofSummary, diagnoseFrozenBrowserEvalQuote } from "../server/core/host-proof";
import { partialDigest } from "../server/core/partial-delivery";
import { Redactor } from "../server/core/util";
import { HostDeliveryGate } from "../server/core/host-delivery-gate";
import { createHash } from "node:crypto";
import { SOURCE_QUESTIONS_PROMPT, SOURCE_QUESTIONS_URLS } from "./source-question-fixture";

function list(n:number,declared=n,prefix="item"){return "请逐项核查以下"+declared+"个对象：\n"+Array.from({length:n},(_,i)=>(i+1)+". "+prefix+(i+1)).join("\n");}
async function fixture(t:any, taskText="普通任务",employeeId="default"){
  const store=await Store.open(":memory:");
  t.after(async()=>store.close());
  const chat=await store.newSession({ownerId:"alice",employeeId,scene:"lightweight",model:"p/m"});
  const profile={id:employeeId,ownerId:"alice",chatSession:chat.id,name:"Synthetic Bot"};
  if(employeeId==="default")await store.put("employee",profile);else await store.save("employee",employeeId,profile);
  const root=await store.newSession({ownerId:"alice",employeeId,taskId:"synthetic-task",asyncCoordinator:true,scene:"lightweight",model:"p/m"});
  const task:Task={id:root.taskId!,employeeId,workSession:root.id,status:"running",revision:0,text:taskText,profile:"lightweight",createdAt:1,cwd:root.cwd,owner:{name:"Alice",token:""},creatorId:"alice"};
  const save=()=>store.putEmployeeTask(employeeId,task.id,true,1,JSON.stringify(task));
  await save();
  const capture=async(text:string,kind:"direct"|"supplement"="direct",actorId="alice")=>captureTaskRequirementInput(store,task,{employeeId,ownerId:"alice",actorId,text,kind});
  const append=async(session:Session,payload:unknown,tool="read",args:Record<string,any>={path:"/synthetic/records.json"},id?:string)=>{
    id=id||"call-"+(await store.lastSeq(session.id));
    await store.append(session.id,{role:"assistant",calls:[{id,name:tool,arguments:args}]});
    const raw=typeof payload==="string"?payload:JSON.stringify(payload);
    const text=tool==="read"?raw.split("\n").map((line,index)=>(index+1)+"|"+line).join("\n"):raw;
    return store.append(session.id,{role:"tool",name:tool,callId:id,text});
  };
  const source=async(session:Session= root,allowed?:string[])=>{
    const rows=await store.messages(session.id),prefix=session.id===root.id?"main":session.id;
    return {session,rows,allowedRefs:new Set(allowed??rows.filter(r=>r.role==="tool").map(r=>prefix+"#"+r.seq))};
  };
  const check=async(sources?:Awaited<ReturnType<typeof source>>[])=>checkTaskRequirements(store,root,task,sources??[await source()]);
  return {store,chat,root,task,save,capture,append,source,check};
}

test("explicit source parser does not pretend general prose, plans, or malformed lists define the universe",()=>{
  assert.equal(parseAuthenticatedRequirements("请核对项目状态，研究一下15个模块").scope,"unknown");
  assert.equal(parseAuthenticatedRequirements("示例：\n1. item1\n2. item2").scope,"unknown");
  assert.equal(parseAuthenticatedRequirements(list(15)).items.length,15);
  assert.equal(parseAuthenticatedRequirements(list(10,15)).expectedCount,15);
  assert.equal(parseAuthenticatedRequirements(list(10,15)).scope,"registered");
  assert.equal(parseAuthenticatedRequirements("请核查以下2个对象：\n1. abc\n2. abc").scope,"unknown");
  assert.equal(parseAuthenticatedRequirements("VEGA_REQUIREMENTS_V1 {\"items\":[],\"items\":[{}]}").scope,"unknown");
});

test("actual authenticated SQLite 15/10 gate: wrong title cannot fill any ID; one real 15-row batch suffices",async t=>{
  const f=await fixture(t);
  await f.capture(list(15));
  const set=await ensureTaskRequirementSet(f.store,f.root,f.task);
  assert.equal(set?.scope,"closed");assert.equal(set?.items.length,15);
  const view=requirementView(set)!;
  assert.equal(view.items.length,15);assert.equal(view.more,false);
  const page=requirementView(set,10,4)!;
  assert.equal(page.items.length,4);assert.equal(page.next,14);assert.equal(page.total,15);
  const phaseBrief=await buildPhaseContextBrief(f.store,f.root.id,{role:"browser_agent",task:f.task});
  assert.match(phaseBrief,/宿主固定核查范围/);assert(phaseBrief.includes(set!.items[0].id));
  assert(phaseBrief.includes("只负责已派发子集"));
  // Even if model tries to fill arbitrary IDs using one real but unrelated title,
  // the frozen denominator is independent of its registered (10/10) inventory.
  const wrong=await f.append(f.root,{ok:true,value:{title:"home page title confirmed."}});
  const first=set!.items[0];
  const attempted=await mainCoverage(f.store,f.root,f.task,{items:[{id:first.id,status:"verified",evidence:"home page title confirmed."}]});
  assert.equal(attempted.items.find(i=>i.id===first.id)?.status,"pending");
  await assert.rejects(mainCoverage(f.store,f.root,f.task,{items:[{id:first.id,optional:true}]}),/固定的必查项/);
  let check=await f.check();
  assert.equal(check.summary.requiredCount,15);assert.equal(check.summary.counts.observed,0);assert.equal(check.gaps.length,15);
  await f.append(f.root,{ok:true,value:{rows:Array.from({length:10},(_,i)=>({id:"item"+(i+1)}))}});
  check=await f.check();
  assert.equal(check.summary.counts.observed,10);assert.equal(check.summary.counts.pending,5);assert.equal(check.gaps.length,5);
  const all=await f.append(f.root,{ok:true,value:{rows:Array.from({length:15},(_,i)=>({id:"item"+(i+1)}))}});
  check=await f.check();
  assert.equal(check.summary.requiredCount,15);assert.equal(check.summary.counts.observed,15);assert.equal(check.summary.counts.condition_met,0);
  assert.deepEqual(check.gaps,[]);
  assert(Object.values(check.requirementEvidence).every(refs=>refs.length===1&&refs[0]==="main#"+all.seq));
  assert.equal(await check.current(),true);
  // Later in-place revocation with identical bytes may not become a commit.
  await f.store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify({...all,privateResultRef:"revoked-fixture"}),f.root.id,all.seq);
  assert.equal(await check.current(),false);
  const stale=await f.check();assert.equal(stale.summary.counts.observed,10);assert.equal(stale.gaps.length,5);
  assert.equal((await f.store.messages(f.root.id)).filter(r=>r.role==="tool").length,3);
  assert(wrong.seq);
});

test("typed authenticated contract checks exact object field unit, actual source target, numeric lexemes and late author change",async t=>{
  const f=await fixture(t);
  await f.capture("VEGA_REQUIREMENTS_V1 "+JSON.stringify({items:[{
    object:{key:"id",value:"metric-1"},field:"amount",expected:"18",unit:{key:"unit",value:"ms"},
    source:{tool:"read",target:"/synthetic/records.json"}
  }]}));
  const set=await ensureTaskRequirementSet(f.store,f.root,f.task),item=set!.items[0];
  await f.append(f.root,[{id:"metric-1",amount:"18",unit:"ms"}],"read",{path:"/synthetic/other.json"});
  assert.equal((await f.check()).summary.counts.pending,1);
  await f.append(f.root,[{id:"other",amount:"18",unit:"ms"},{id:"metric-1",amount:"18",unit:"s"}]);
  let result=await f.check();assert.equal(result.summary.counts.failed,1);assert.equal(result.gaps.length,1);
  const r=await f.append(f.root,[{id:"metric-1",amount:"18",unit:"ms"}]);
  result=await f.check();assert.equal(result.summary.counts.condition_met,1);assert.deepEqual(result.gaps,[]);
  const excerpt=result.reportExcerpts[item.id]?.[0];assert.ok(excerpt);
  assert.equal(exactRequirementExcerpt(requirementExcerptSource(r,excerpt.format),excerpt),'{"id":"metric-1","amount":"18","unit":"ms"}');

  const auth=(await f.store.messages(f.root.id)).find(m=>m.role==="assistant"&&m.calls?.[0]?.id===r.callId)!;
  await f.store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify({...auth,runtime:"dynamic"}),f.root.id,auth.seq);
  assert.equal(await result.current(),false);
  result=await f.check();assert.equal(result.summary.counts.condition_met,0);
  // Explicit numeric tokens are compared as original tokens, not rounded JS numbers.
  f.task.revision=1;await f.save();
  await f.capture('VEGA_REQUIREMENTS_V1 {"mode":"replace","items":[{"object":{"key":"id","value":"large"},"field":"amount","expected":9007199254740993,"source":{"tool":"read","target":"/synthetic/records.json"}}]}',"supplement");
  await f.append(f.root,'[{"id":"large","amount":9007199254740992}]');
  assert.equal((await f.check()).summary.counts.failed,1);
  await f.append(f.root,'[{"id":"large","amount":9007199254740993}]');
  assert.equal((await f.check()).summary.counts.condition_met,1);
  assert(item.expected);
});

test("arbitrary browser_eval literals only create unresolved fixed observations, including explicit correct URL and fabricated snapshot metadata",async t=>{
  const f=await fixture(t);
  const url="https://example.test/data";
  await f.capture("VEGA_REQUIREMENTS_V1 "+JSON.stringify({items:[
    {object:{key:"id",value:"metric-1"},field:"amount",expected:"18",unit:{key:"unit",value:"ms"},source:{tool:"browser_eval",target:url}},
    {object:{key:"id",value:"metric-1"}},
    {object:{key:"url",value:url},field:"title",expected:"Data",source:{tool:"browser_view",target:url}},
  ]}));
  const set=(await ensureTaskRequirementSet(f.store,f.root,f.task))!;
  const row=await f.append(f.root,{tab:"T1",url,snapshotId:"real-snapshot",title:"Data",ok:true,value:[{id:"metric-1",amount:"18",unit:"ms"}]},"browser_eval",{
    tab:"T1",code:'return [{id:"metric-1",amount:"18",unit:"ms"}]',view:true,
  });
  let checked=await f.check();
  assert.equal(checked.summary.counts.condition_met,0);
  assert.equal(checked.summary.counts.observed,0);
  assert.equal(checked.summary.counts.unknown,2);
  assert.equal(checked.gaps.length,3);
  assert.deepEqual(checked.requirementEvidence,{});
  const entered=await mainCoverage(f.store,f.root,f.task,{items:[{id:set.items[0].id,status:"verified",evidence:'"amount":"18"',ref:"main#"+row.seq}]});
  assert.equal(entered.items[0].status,"pending");
  // The same candidate is not trusted merely because the JS resembles a
  // selector-based browser extraction: arbitrary JS has no source binding.
  await f.append(f.root,{tab:"T1",url,ok:true,value:[{id:"metric-1",amount:"18",unit:"ms"}]},"browser_eval",{
    tab:"T1",code:'return Array.from(document.querySelectorAll("tr")).map(()=>({id:"metric-1",amount:"18",unit:"ms"}))',
  });
  checked=await f.check();assert.equal(checked.summary.counts.unknown,2);
  // Only native browser_view metadata (not its page text or nested data)
  // can satisfy this expressly scoped URL/title condition.
  await f.append(f.root,{tab:"T1",snapshotId:"view-1",url,title:"Data",elements:"[1] heading \"Data\"",text:'{"id":"metric-1","amount":"18","unit":"ms"}',value:[{id:"metric-1",amount:"18",unit:"ms"}]},"browser_view",{tab:"T1"});
  checked=await f.check();
  assert.equal(checked.summary.counts.condition_met,1);
  assert.equal(checked.summary.counts.observed,0);
  assert.equal(checked.gaps.length,2);
  assert(checked.requirementEvidence[set.items[2].id]);
  // Host reads from the actual named data source can prove the bare ID;
  // the explicitly constrained browser_eval field still remains unknown.
  await f.append(f.root,[{id:"metric-1",amount:"18",unit:"ms"}]);
  checked=await f.check();
  assert.equal(checked.summary.counts.observed,1);
  assert.equal(checked.summary.counts.condition_met,1);
  assert.equal(checked.summary.counts.unknown,1);
  assert.equal(checked.gaps.length,1);
});

test("fixed requirement revision, unauthorized replacement, checkpoint, split provenance and ordinary tasks",async t=>{
  const f=await fixture(t,list(15)); // model text alone is not authority
  const unknown=await ensureTaskRequirementSet(f.store,f.root,f.task);assert.equal(unknown?.scope,"unknown");assert.equal(unknown?.items.length,0);
  assert.deepEqual((await f.check()).gaps,[]);
  // A new real authenticated supplement defines exactly three objects.
  f.task.revision=1;await f.save();await f.capture(list(3),"supplement");
  const a=await ensureTaskRequirementSet(f.store,f.root,f.task);
  assert.equal(a?.items.length,3);
  // An untrusted actor's replacement cannot shrink the fixed set.
  f.task.revision=2;await f.save();
  await f.capture("本次改为核查以下1个对象：\n1. item1","supplement","stranger");
  const b=await ensureTaskRequirementSet(f.store,f.root,f.task);
  assert.equal(b?.items.length,3);
  assert.equal(b?.scope,"registered");
  // The actual authenticated owner explicitly replaces the set in a new rev.
  f.task.revision=3;await f.save();
  await f.capture("本次改为核查以下1个对象：\n1. item1","supplement");
  const c=await ensureTaskRequirementSet(f.store,f.root,f.task);assert.equal(c?.items.length,1);
  assert.equal(c?.items[0].id,a?.items[0].id);
  // Compaction does not delete acknowledged requirements.
  f.root.checkpointSeq=1;await f.store.saveSession(f.root);
  const checkpoint=await ensureTaskRequirementSet(f.store,f.root,f.task);assert.equal(checkpoint?.items.length,1);
  f.task.revision=4;await f.save();await f.capture("仅补充说明","supplement");
  assert.equal((await ensureTaskRequirementSet(f.store,f.root,f.task))?.items.length,1);
});

test("direct user DM binding, split dispatch isolation and revoked source",async t=>{
  const f=await fixture(t);
  const user=await f.store.append(f.chat.id,{role:"user",actorId:"alice",text:list(15)});
  f.task.chatSource={session:f.chat.id,seq:user.seq!};f.task.chatSourceSeqs=[user.seq!];
  f.task.dmDispatch={body:f.task.text,split:true};await f.save();
  const split=await ensureTaskRequirementSet(f.store,f.root,f.task);
  assert.equal(split?.scope,"unknown");assert.equal(split?.items.length,0);
  const newRoot=await f.store.newSession({ownerId:"alice",employeeId:"default",taskId:"new-task",asyncCoordinator:true,scene:"lightweight",model:"p/m"});
  const task={...f.task,id:"new-task",workSession:newRoot.id,dmDispatch:undefined};
  await f.store.putEmployeeTask("default",task.id,true,1,JSON.stringify(task));
  const full=await ensureTaskRequirementSet(f.store,newRoot,task);assert.equal(full?.items.length,15);
  await f.store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify({...user,actorId:"another"}),f.chat.id,user.seq);
  const revoked=await ensureTaskRequirementSet(f.store,newRoot,task);
  assert.equal(revoked?.items.length,0);assert.equal(revoked?.unavailable,true);
});

test("accepted expert original rows can fulfill fixed IDs; blocked candidates and foreign scopes never do",async t=>{
  const f=await fixture(t);
  await f.capture(list(2));
  const set=await ensureTaskRequirementSet(f.store,f.root,f.task);
  const a=await f.store.phaseStage(f.root,"browser_agent","computer","p/m",2,"accepted-phase");
  const b=await f.store.phaseStage(f.root,"browser_agent","computer","p/m",3,"blocked-phase");
  const make=async(stage:Session,status:string,verificationStatus:"verified"|"unverified",item:string)=>{
    const row=await f.append(stage,{ok:true,value:{id:item}});
    await recordPhaseInBrief(f.store,f.root.id,{phaseSession:stage.id,role:"browser_agent",seq:stage.phaseSeq!,callId:stage.phaseCallId!,status,verificationStatus,task:"synthetic",result:"synthetic fixture"});
    return row;
  };
  const rowA=await make(a,"completed","verified","item1");
  await make(b,"blocked","unverified","item2");
  const phaseCoverage=await openPhaseCoverage(f.store,a,f.task,true,0);
  await phaseCoverage!.update({items:[{id:set!.items[0].id,status:"verified",evidence:"item1"}]});
  assert.equal(phaseCoverage!.state.items[0].status,"verified");
  let result=await f.check([await f.source(a),await f.source(b)]);
  assert.equal(result.summary.counts.observed,1);assert.equal(result.summary.counts.pending,1);assert.equal(result.gaps.length,1);
  assert.deepEqual(result.requirementEvidence[set!.items[0].id],[a.id+"#"+rowA.seq]);
  await recordPhaseInBrief(f.store,f.root.id,{phaseSession:a.id,role:"browser_agent",seq:a.phaseSeq!,callId:a.phaseCallId!,status:"blocked",verificationStatus:"unverified",task:"synthetic",result:"synthetic fixture"});
  assert.equal(await result.current(),false,"phase authority changes without changing raw row bytes");
  assert.equal((await f.check([await f.source(a)])).summary.counts.observed,0);
  const foreign={...a,botUserId:"foreign"};
  result=await f.check([await f.source(foreign)]);
  assert.equal(result.summary.counts.observed,0);
});


test("shared Bot creator must have current write authorization; read-only / revoked member source never grants a denominator",async t=>{
  const f=await fixture(t);
  const member=await f.store.newSession({ownerId:"alice",employeeId:"default",botUserId:"bob",scene:"lightweight",model:"p/m"});
  const user=await f.store.append(member.id,{role:"user",actorId:"bob",text:list(2)});
  f.task.creatorId="bob";f.task.chatSource={session:member.id,seq:user.seq!};f.task.chatSourceSeqs=[user.seq!];await f.save();
  const share={ownerId:"alice",employeeId:"default",sources:[],members:[{userId:"bob",access:"use",session:member.id},{userId:"viewer",access:"read"}]};
  await f.store.save("bot-share","default",share);
  const set=await ensureTaskRequirementSet(f.store,f.root,f.task);
  assert.equal(set?.items.length,2);assert.equal(set?.scope,"closed");
  // Another member can't replace the creator's contract by sending a new
  // string, and an unauthorized old source cannot underpin a new delivery.
  f.task.revision=1;await f.save();
  await f.capture("本次改为核查以下1个对象：\n1. item1","supplement","viewer");
  assert.equal((await ensureTaskRequirementSet(f.store,f.root,f.task))?.items.length,2);
  share.members[0].access="revoked";await f.store.save("bot-share","default",share);
  const stale=await ensureTaskRequirementSet(f.store,f.root,f.task);
  assert.equal(stale?.items.length,0);assert.equal(stale?.unavailable,true);
  const result=await f.check();assert(result.gaps.length>0);
});


test("same-name replacement binds trusted attachment aliases and command watermark without invalidating another source",async t=>{
  const f=await fixture(t);
  const {storeAttachments,fileRefBucket}=await import("../server/core/attachments");
  const {join}=await import("node:path");
  const rows=(n:number)=>Array.from({length:n},(_,i)=>({id:"item"+(i+1)}));
  const upload=async(name:string,value:unknown)=>(await storeAttachments(f.store,f.chat.id,{files:[{
    name,mime:"application/json",data:Buffer.from(JSON.stringify(value)).toString("base64")
  }]},"alice")).files[0];
  const old=await upload("records.json",rows(15)),other=await upload("unchanged.json",[{id:"item16"}]),next=await upload("records.json",rows(10));
  f.task.attachments={images:[],files:[old,other]};await f.save();
  const goal=list(16);
  await f.capture(goal);
  const first=await f.append(f.root,rows(15),"read",{path:old.path});
  const unchanged=await f.append(f.root,[{id:"item16"}],"read",{path:other.path});
  let result=await f.check();assert.equal(result.summary.counts.observed,16);
  // A new attachment alias read *before* the user's actual replacement
  // command is not sufficient even if its bytes happen to match.
  await f.append(f.root,rows(10),"read",{path:next.path});
  const supplement="本次改为核查以下16个对象：\n"+Array.from({length:16},(_,i)=>(i+1)+". item"+(i+1)).join("\n");
  const input=await f.store.append(f.chat.id,{role:"user",actorId:"alice",text:supplement,files:[next]});
  // Control binds actual source before the task is made schedulable/steered.
  await f.store.transaction(async()=>{
    f.task.revision=1;
    await bindRequirementAttachmentInput(f.store,f.task,"default","alice","alice",{session:f.chat.id,seq:input.seq!});
    await f.capture(supplement,"supplement");
    await f.save();
  });
  assert.equal(f.task.attachments!.files.length,3);
  assert.equal(await result.current(),false);
  let set=(await ensureTaskRequirementSet(f.store,f.root,f.task))!;
  assert.equal(set.attachmentFences?.length,1);
  assert.equal(set.scope,"closed");
  assert.equal((await f.check()).summary.counts.observed,1);
  const late=await f.append(f.root,rows(15),"read",{path:old.url});
  // All old aliases (including bucket copy) remain obsolete even after
  // a fresh command; a mere matching filename never grants source identity.
  await f.append(f.root,rows(15),"read",{path:join(f.store.files.dir(f.root),"attachments",fileRefBucket(old),old.name)});
  await f.append(f.root,rows(15),"read",{path:".vega-attachments/"+fileRefBucket(old)+"/"+old.name});
  await f.append(f.root,rows(15),"read",{path:"/synthetic/records.json"});
  result=await f.check();assert.equal(result.summary.counts.observed,1);
  const item=set.items[0];
  const covered=await mainCoverage(f.store,f.root,f.task,{items:[{id:item.id,status:"verified",ref:"main#"+late.seq,evidence:"item1"}]});
  assert.equal(covered.items[0].status,"pending");
  const newer=await f.append(f.root,rows(10),"read",{path:next.url});
  result=await f.check();assert.equal(result.summary.requiredCount,16);assert.equal(result.summary.counts.observed,11);
  assert.equal(result.summary.counts.pending,5);assert.equal(result.gaps.length,5);
  assert.deepEqual(result.requirementEvidence[set.items[0].id],["main#"+newer.seq]);
  assert.deepEqual(result.requirementEvidence[set.items[15].id],["main#"+unchanged.seq]);
  // A late taskLink for yet another attachment of the same file name
  // changes the durable set even when the requirement revision is unchanged.
  const newest=await upload("records.json",rows(15));
  const before=f.task.attachments!.files;
  await f.store.transaction(async()=>{
    f.task.attachments={images:[],files:[...before,newest]};
    await recordRequirementAttachmentChange(f.store,f.task,before);
    await f.save();
  });
  assert.equal(await result.current(),false);
  const updated=await ensureTaskRequirementSet(f.store,f.root,f.task);
  assert.notEqual(updated?.attachmentDigest,set.attachmentDigest);
  assert.equal((await f.check()).summary.counts.observed,1);
  await f.append(f.root,rows(15),"read",{path:newest.path});
  result=await f.check();assert.equal(result.summary.counts.observed,16);
  assert.deepEqual(result.gaps,[]);
  assert(first.seq);
});

test("initial co-upload of two same-name files is not inferred to be a replacement",async t=>{
  const f=await fixture(t);
  const {storeAttachments}=await import("../server/core/attachments");
  const {files}=await storeAttachments(f.store,f.chat.id,{files:["item1","item2"].map(id=>({
    name:"same.json",mime:"application/json",data:Buffer.from(JSON.stringify([{id}])).toString("base64")
  }))},"alice");
  f.task.attachments={images:[],files};await f.save();await f.capture(list(2));
  await f.append(f.root,[{id:"item1"}],"read",{path:files[0].path});
  await f.append(f.root,[{id:"item2"}],"read",{path:files[1].path});
  const result=await f.check();assert.equal(result.requirements?.attachmentFences,undefined);
  assert.equal(result.summary.counts.observed,2);assert.deepEqual(result.gaps,[]);
});

test("five assigned prose topics reuse explicit exact receipt associations without inferring result coverage from generic words or requiring new rounds",async t=>{
  const assignment="原始任务（不是新授权）：用户说『重做查询』\n\n要查清：\n1. 套餐与价格（月付/年付、促销、高级档）\n2. 模型目录与倍率，重点示例模型\n3. 节能模式是什么\n4. 额度窗口（月/7天/5小时）与计费\n5. 官网关于限流与排队\n\n每项出处，短表和报告。";
  const f=await fixture(t,assignment);
  const set=await ensureTaskRequirementSet(f.store,f.root,f.task);
  assert.equal(set?.scope,"registered");assert.equal(set?.items.length,5);
  assert(set?.items.every(i=>i.requirementSource==="model_registered"&&i.kind==="clause"));
  let result=await f.check();
  assert.equal(result.summary.coverage?.denominator,5);
  assert.equal(result.summary.coverage?.evidenceCount,0);
  assert.deepEqual(result.gaps,[]);
  const price=await f.append(f.root,"套餐价格：月付￥29，年付￥290");
  const eco=await f.append(f.root,"节能模式是指降低能耗的运行方式");
  await f.append(f.root,{tab:"T1",snapshotId:"real-snapshot",url:"https://example.test",title:"模型目录 2099",text:"欢迎"},"browser_view");
  await f.append(f.root,"额度窗口 2026年");
  await f.append(f.root,{value:"模型目录支持999个模型"},"browser_eval");
  result=await f.check();
  assert.equal(result.summary.coverage?.evidenceCount,0,"topic co-occurrence is only a candidate");
  assert.equal(result.summary.coverage?.sourceAssociationCount,0);
  assert(result.summary.coverage!.investigatedCount>=2);
  assert.deepEqual(result.reportEvidence,{});assert.deepEqual(result.reportExcerpts,{});
  const priceId=set!.items[0]!.id,ecoId=set!.items[2]!.id;
  const links=[{id:priceId,ref:"main#"+price.seq,evidence:"套餐价格：月付￥29，年付￥290",claim:"套餐月付29元"},
    {id:ecoId,ref:"main#"+eco.seq,evidence:"节能模式是指降低能耗的运行方式",claim:"节能模式降低能耗"}];
  result=await checkTaskRequirements(f.store,f.root,f.task,[await f.source()],links);
  assert.equal(result.summary.coverage?.sourceAssociationCount,2);
  assert.equal(result.summary.coverage?.evidenceCount,0);
  assert.equal(result.summary.coverage?.programVerifiedCount,0);
  assert.equal(result.summary.counts.observed,2);
  assert.deepEqual(result.reportClaims,{[priceId]:"套餐月付29元",[ecoId]:"节能模式降低能耗"});
  assert.deepEqual(result.reportClaimRefs,{[priceId]:["main#"+price.seq],[ecoId]:["main#"+eco.seq]});
  assert.equal(result.reportEvidenceKinds[priceId]["main#"+price.seq],"native_observation");
  assert.deepEqual(result.gaps,[]);
  // A later action may defeat current-state freshness but cannot erase an
  // exact point-in-time observation. It still cannot satisfy a typed gate.
  assert.equal(await result.current(),true);
  const source=await f.source(),stale=await checkTaskRequirements(f.store,f.root,f.task,[{...source,invalidatedRefs:new Set(["main#"+price.seq])}],links);
  assert.equal(stale.summary.coverage?.sourceAssociationCount,2);
  assert.equal(stale.summary.coverage?.evidenceCount,0);
  assert.equal(stale.reportEvidenceKinds[priceId]["main#"+price.seq],"native_observation");
  assert.deepEqual(stale.gaps,[]);
  const selfWritten=await checkTaskRequirements(f.store,f.root,f.task,[{...source,selfProducedRefs:new Set(["main#"+price.seq])}],links);
  assert.equal(selfWritten.summary.coverage?.sourceAssociationCount,1);
  assert.equal(selfWritten.summary.coverage?.toolOutputAssociationCount,1);
  assert.equal(selfWritten.summary.coverage?.evidenceCount,0);
  assert.equal(selfWritten.reportEvidenceKinds[priceId]["main#"+price.seq],"tool_output");
  assert.equal(selfWritten.reportIssueReasons[priceId],"self_produced");
  const deniedSelf=await checkTaskRequirements(f.store,f.root,f.task,[{...source,allowedRefs:new Set(["main#"+eco.seq]),selfProducedRefs:new Set(["main#"+price.seq])}],links);
  assert.equal(deniedSelf.reportIssueReasons[priceId],"self_produced");
  assert.equal(deniedSelf.reportEvidence[priceId],undefined,"diagnostic never grants source bytes");
  assert.equal(deniedSelf.reportClaimRefs[priceId],undefined);
  assert.deepEqual(selfWritten.gaps,[]);
  // Exact optional diagnostic evidence is frozen; an absent source does not
  // impose a new hard gate. The historical raw proof route reauthorizes.
  await f.store.append(f.root.id,{role:"assistant",text:"Another ordinary message."});
  assert.equal(await result.current(),true);
});

test("topic-shaped page controls, unrelated quantities and generic predicates are candidate sources, not result coverage",async t=>{
  const f=await fixture(t,"要查清：\n1. 套餐与价格（月付/年付）\n2. 产品目录：型号列表");
  const set=(await ensureTaskRequirementSet(f.store,f.root,f.task))!;
  const price=set.items[0],catalog=set.items[1];
  const unrelated=["价格页面支持缩放","价格支持缩放","价格页显示100次操作","价格页布局未公开","产品目录页面提供帮助"];
  const links=[];
  for(const [index,line] of unrelated.entries()){
    const row=await f.append(f.root,{tab:"T1",snapshotId:"snapshot-"+index,url:"https://example.test",text:line},"browser_view");
    links.push({id:index===4?catalog.id:price.id,ref:"main#"+row.seq,evidence:line,outcome:"observed" as const});
  }
  let result=await f.check();
  assert.equal(result.summary.coverage?.evidenceCount,0,"nearby generic words do not establish a result");
  assert.deepEqual(result.reportEvidence,{});
  assert.equal(result.summary.counts.unknown,2);
  result=await checkTaskRequirements(f.store,f.root,f.task,[await f.source()],links);
  assert.equal(result.summary.coverage?.sourceAssociationCount,2,"explicit native associations record the existence of the selected original quotes only");
  assert.equal(result.summary.coverage?.evidenceCount,0);
  assert.equal(result.summary.coverage?.programVerifiedCount,0,"a generic control ref never becomes semantic or typed proof");
  assert(Object.values(result.reportEvidenceKinds).every(k=>Object.values(k).every(kind=>kind==="native_observation")));
  assert.deepEqual(result.requirementEvidence,{});
  assert.deepEqual(result.gaps,[]);
  await f.append(f.root,"套餐价格：月付￥29");
  await f.append(f.root,"产品目录包括型号「甲」「乙」");
  result=await f.check();
  assert.equal(result.summary.coverage?.evidenceCount,0,"even direct-looking facts must not automatically be assigned to a requirement");
  assert.deepEqual(result.reportEvidence,{});
  assert.equal(result.summary.coverage?.programVerifiedCount,0);
  assert.deepEqual(result.gaps,[]);
});

test("authenticated explicit prose can define an advisory denominator, without leaking original DM text",async t=>{
  const f=await fixture(t);
  await f.capture("请调查以下3项：\n1. 城市公交的班次间隔\n2. 公园开放时间和费用\n3. 博物馆预约方式与限制");
  const set=await ensureTaskRequirementSet(f.store,f.root,f.task);
  assert.equal(set?.scope,"closed");assert.equal(set?.items.length,3);
  assert(set?.items.every(i=>i.requirementSource==="user_explicit"&&i.kind==="clause"));
  const row=await f.append(f.root,"公园费用：10元");
  const result=await checkTaskRequirements(f.store,f.root,f.task,[await f.source()],[{id:set!.items[1].id,ref:"main#"+row.seq,evidence:"公园费用：10元"}]);
  assert.equal(result.summary.coverage?.denominator,3);
  assert.equal(result.summary.coverage?.sourceAssociationCount,1);
  assert.equal(result.summary.coverage?.evidenceCount,0);
  assert.equal(result.summary.coverage?.programVerifiedCount,0);
  assert(result.summary.facts.every(x=>x.requirementSource==="user_explicit"&&/^用户明确事项 [123]$/.test(x.label)));
  assert.deepEqual(result.gaps,[]);
});

test("optional final links require exact original current evidence; explicit unpublished results are not verification",async t=>{
  const f=await fixture(t,"要查清：\n1. 限流策略\n2. 服务期限");
  const set=await ensureTaskRequirementSet(f.store,f.root,f.task);
  assert.equal(set?.items.length,2);
  const limit=set!.items[0],term=set!.items[1];
  const negative=await f.append(f.root,"限流策略尚未披露");
  const other=await f.append(f.root,"服务期限 2025年");
  await f.append(f.root,"服务期限支持多少天？");
  await f.append(f.root,"服务期限概况，其他配置尚未披露。");
  const question=await f.append(f.root,"服务期限为30天吗？");
  const conditional=await f.append(f.root,"如果服务期限为30天，则需要另外确认。");
  const wrong=await f.append(f.root,{value:"服务期限支持30天"},"browser_eval");
  let result=await checkTaskRequirements(f.store,f.root,f.task,[await f.source()],[
    {id:limit.id,ref:"main#"+negative.seq,evidence:"限流策略尚未披露",outcome:"not_disclosed"},
    {id:term.id,ref:"main#"+other.seq,evidence:"服务期限为30天",outcome:"observed"},
    {id:term.id,ref:"main#"+question.seq,evidence:"服务期限为30天",outcome:"observed"},
    {id:term.id,ref:"main#"+conditional.seq,evidence:"服务期限为30天",outcome:"observed"},
    {id:term.id,ref:"main#"+wrong.seq,evidence:"服务期限支持30天",outcome:"not_disclosed"}
  ]);
  assert.equal(result.summary.coverage?.sourceAssociationCount,2,"actual cited question/conditional is still a linked source, not a result");
  assert.equal(result.summary.coverage?.evidenceCount,0);
  assert.equal(result.summary.coverage?.toolOutputAssociationCount,1);
  assert.equal(result.summary.coverage?.notDisclosedCount,1);
  assert.equal(result.summary.coverage?.programVerifiedCount,0);
  assert.equal(result.summary.facts.find(x=>x.id===term.id)?.state,"unknown");
  assert.deepEqual(result.gaps,[]);
  assert.deepEqual(result.requirementEvidence,{});
  assert(result.reportEvidence[limit.id]?.includes("main#"+negative.seq));
  const source=await f.source(f.root,[]);
  result=await checkTaskRequirements(f.store,f.root,f.task,[source],[{id:limit.id,ref:"main#"+negative.seq,evidence:"限流策略尚未披露"}]);
  assert.equal(result.summary.coverage?.evidenceCount,0);
  assert.equal(result.summary.coverage?.notDisclosedCount,0);
});

test("an explicitly cited verb-first nondisclosure refers only to its exact whole topic",async t=>{
  const f=await fixture(t,"要查清：\n1. 额度窗口\n2. 排队机制");
  const set=(await ensureTaskRequirementSet(f.store,f.root,f.task))!;
  const row=await f.append(f.root,"官方未公开额度窗口。");
  const ref="main#"+row.seq,source=await f.source();
  const result=await checkTaskRequirements(f.store,f.root,f.task,[source],[{id:set.items[0].id,ref,evidence:"官方未公开额度窗口。",outcome:"not_disclosed"},
    {id:set.items[1].id,ref,evidence:"官方未公开额度窗口。",outcome:"not_disclosed"}]);
  assert.equal(result.summary.coverage?.notDisclosedCount,1);
  assert.equal(result.summary.coverage?.sourceAssociationCount,2);
  assert.equal(result.summary.coverage?.evidenceCount,0);
  assert.equal(result.summary.facts.find(x=>x.id===set.items[1].id)?.state,"unknown");
});

test("point-in-time browser navigation view and chosen exact claim/ref stay distinct from tool output and an unlinked FAQ",async t=>{
  const f=await fixture(t,"要查清：\n1. 套餐价格\n2. 模型目录与倍率");
  const set=(await ensureTaskRequirementSet(f.store,f.root,f.task))!,price=set.items[0],models=set.items[1];
  const page=await f.append(f.root,{tab:"T1",snapshotId:"nav-snapshot",url:"https://example.test/plans",text:"套餐价格：月付￥29"},"browser_tabs",{action:"open",url:"https://example.test/plans"});
  await f.append(f.root,{tab:"T2",snapshotId:"faq",url:"https://example.test/faq",text:"示例模型额度：3000 credits"},"browser_view",{tab:"T2"});
  const output=await f.append(f.root,{value:"模型倍率为3倍"},"browser_eval",{tab:"T2",code:"return '模型倍率为3倍'"});
  const denied=await f.append(f.root,"模型目录为三项","read");
  const ref="main#"+page.seq,outputRef="main#"+output.seq;
  const source=await f.source(f.root,[ref,...(await f.store.messages(f.root.id)).filter(r=>r.name==="browser_view").map(r=>"main#"+r.seq)]);
  const scoped={...source,toolOutputRefs:new Set([outputRef]),invalidatedRefs:new Set([ref])};
  const candidate=await checkTaskRequirements(f.store,f.root,f.task,[scoped]);
  assert.equal(candidate.summary.coverage?.evidenceCount,0);
  assert.equal(candidate.summary.coverage?.sourceAssociationCount,0);
  assert.equal(candidate.summary.facts.find(x=>x.id===models.id)?.state,"unknown");
  assert.deepEqual(candidate.reportEvidence,{});
  const claimOnly=await checkTaskRequirements(f.store,f.root,f.task,[scoped],[{id:price.id,claim:"月付29元"},{id:models.id,claim:"倍率待确认"}]);
  assert.deepEqual(claimOnly.reportClaims,{[price.id]:"月付29元",[models.id]:"倍率待确认"});
  assert.deepEqual(claimOnly.reportClaimRefs,{});
  const linked=await checkTaskRequirements(f.store,f.root,f.task,[scoped],[
    {id:price.id,claim:"月付29元",ref,evidence:"套餐价格：月付￥29"},
    {id:models.id,claim:"倍率待确认",ref:outputRef,evidence:"模型倍率为3倍"},
    {id:models.id,claim:"倍率待确认",ref:"main#"+denied.seq,evidence:"模型目录为三项"}
  ]);
  assert.equal(linked.summary.coverage?.sourceAssociationCount,1);
  assert.equal(linked.summary.coverage?.toolOutputAssociationCount,1);
  assert.equal(linked.summary.coverage?.evidenceCount,0);
  assert.equal(linked.summary.coverage?.programVerifiedCount,0);
  assert.equal(linked.reportEvidenceKinds[price.id][ref],"native_observation");
  assert.equal(linked.reportEvidenceKinds[models.id][outputRef],"tool_output");
  assert.deepEqual(linked.reportClaimRefs,{[price.id]:[ref],[models.id]:[outputRef]});
  assert.deepEqual(linked.reportEvidence[models.id],[outputRef]);
  const ptr=linked.reportExcerpts[price.id][0];
  assert.equal(exactRequirementExcerpt(requirementExcerptSource(page,ptr.format),ptr),"套餐价格：月付￥29");
  const conflicting=await checkTaskRequirements(f.store,f.root,f.task,[scoped],[
    {id:price.id,claim:"月付29元",ref,evidence:"套餐价格：月付￥29"},
    {id:price.id,claim:"另一不一致结论"},
    {id:models.id,claim:"不应保留缺失配对",ref:outputRef}
  ]);
  assert.deepEqual(conflicting.reportClaims,{});
  assert.deepEqual(conflicting.reportClaimRefs,{});
  const bad=await checkTaskRequirements(f.store,f.root,f.task,[scoped],[
    {id:price.id,claim:"伪造价格",ref,evidence:"套餐价格：月付￥999"},
    {id:models.id,claim:"倍率待确认",ref:outputRef,evidence:"伪造倍率"}
  ]);
  assert.equal(bad.summary.coverage?.evidenceCount,0);assert.equal(bad.summary.coverage?.sourceAssociationCount,0);assert.deepEqual(bad.reportClaimRefs,{});
  assert.deepEqual(bad.reportEvidence,{});
});

test("same receipt does not confuse a raw title or earlier statement with an exact selected claim",async t=>{
  const f=await fixture(t,"要查清：\n1. 套餐价格\n2. 模型倍率");
  const set=(await ensureTaskRequirementSet(f.store,f.root,f.task))!,id=set.items[0].id;
  const row=await f.append(f.root,{tab:"T1",snapshotId:"real",url:"https://example.test",title:"metadata title text",text:"套餐价格：月付￥29。年付套餐价格：￥290。"},"browser_view",{tab:"T1"});
  const ref="main#"+row.seq;
  const source=await f.source();
  const metadata=await checkTaskRequirements(f.store,f.root,f.task,[source],[{id,ref,evidence:"套餐价格：月付￥29"},{id,claim:"标题不是结果",ref,evidence:"metadata title text"}]);
  assert.equal(metadata.reportEvidenceKinds[id][ref],"native_observation");
  assert.equal(metadata.summary.coverage?.sourceAssociationCount,1);
  assert.equal(metadata.summary.coverage?.toolOutputAssociationCount,0);
  assert.deepEqual(metadata.reportClaimRefs,{});
  const selected=await checkTaskRequirements(f.store,f.root,f.task,[source],[{id,ref,evidence:"套餐价格：月付￥29"},{id,claim:"年付290元",ref,evidence:"年付套餐价格：￥290"}]);
  assert.deepEqual(selected.reportClaimRefs,{[id]:[ref]});
  const ptr=selected.reportExcerpts[id][0];
  assert.equal(exactRequirementExcerpt(requirementExcerptSource(row,ptr.format),ptr),"年付套餐价格：￥290。");
  assert.equal(selected.summary.coverage?.evidenceCount,0);
});

test("a full page of saved sources cannot displace or disambiguate the final claim's own sources",async t=>{
  const f=await fixture(t,"要查清：\n1. 套餐价格\n2. 模型倍率");
  const id=(await ensureTaskRequirementSet(f.store,f.root,f.task))!.items[0].id;
  const oldQuote="套餐价格：月付￥29。",newQuote="年付套餐价格：￥290。",claim="年付290元。";
  const add=(text:string)=>f.append(f.root,{tab:"T1",snapshotId:"fixture",url:"https://example.test/prices",text},"browser_view",{tab:"T1"});
  const a=await add(oldQuote),refA="main#"+a.seq;
  const saved=[];
  for(let n=1;n<=15;n++){
    const evidence="第"+n+"档套餐报价。",row=await add(evidence);
    saved.push({row,ref:"main#"+row.seq,evidence});
  }
  await mainCoverage(f.store,f.root,f.task,{items:[{id,status:"verified",ref:refA,evidence:oldQuote,
    sources:saved.map(({ref,evidence})=>({ref,evidence}))}]});
  const b=await add(newQuote),refB="main#"+b.seq;
  const source=await f.source(),report=claim+"\n\n"+newQuote;
  const proofs=[a,...saved.map(x=>x.row),b].map(row=>({ref:"main#"+row.seq,tool:"browser_view",ok:true,result:row.text!}));
  async function project(submission:Parameters<typeof checkTaskRequirements>[4]){
    const checked=await checkTaskRequirements(f.store,f.root,f.task,[source],submission);
    const snapshot=await buildHostProofSummary(f.store,f.root,f.task,{disposition:"host_checked",bodyDigest:partialDigest(report),reportBody:report,
      requirements:checked.summary,requirementEvidence:checked.requirementEvidence,reportEvidence:checked.reportEvidence,reportExcerpts:checked.reportExcerpts,
      reportClaims:checked.reportClaims,reportClaimRefs:checked.reportClaimRefs,reportEvidenceKinds:checked.reportEvidenceKinds,
      sources:[{...source,after:0}],proofs},new Redactor(),new AbortController().signal);
    assert.ok(snapshot);assert.equal(snapshot.acceptance.semantic,"not_performed");assert.deepEqual(checked.gaps,[]);
    const fact=snapshot.acceptance.facts.find(x=>x.requirementId===id)!;
    return {checked,snapshot,fact,claim:projectHostRequirementClaims(snapshot,report)?.find(x=>x.factId===fact.id),
      citation:projectHostRequirementSources(snapshot,report)?.find(x=>x.factId===fact.id)};
  }
  const good=await project([{id,claim,ref:refB,evidence:newQuote}]);
  assert.equal(good.checked.reportEvidence[id][0],refA);
  assert.equal(good.checked.reportEvidence[id].length,16);
  assert(good.checked.reportEvidence[id].includes(refB));
  assert.deepEqual(good.checked.reportClaimRefs[id],[refB]);
  assert.equal(good.claim?.citationState,"native_observation");assert.equal(good.citation?.evidenceText,newQuote);
  assert.equal(good.snapshot.sources.find(x=>x.proofRef===good.fact.proofRef)?.canonical,refB);
  assert(good.snapshot.sources.some(x=>x.canonical===refA),"prior observation remains independent");
  assert.equal(good.snapshot.acceptance.coverage?.programVerifiedCount,0);
  const bad=await project([{id,claim,ref:refB,evidence:"伪造年付价格"}]);
  assert.deepEqual(bad.checked.reportClaimRefs,{});assert.equal(bad.claim?.citationState,"unlinked");
  const ambiguous=await project([{id,claim,ref:refA,evidence:oldQuote},{id,claim,ref:refB,evidence:newQuote}]);
  assert.deepEqual(ambiguous.checked.reportClaimRefs[id],[refA,refB]);assert.equal(ambiguous.claim?.citationState,"unlinked");
});

test("two exact English claims link the same real structured browser execution value without proving source truth",async t=>{
  const f=await fixture(t,"要查清：\n1. Safe methods\n2. Idempotent methods");
  const [safe,idem]=(await ensureTaskRequirementSet(f.store,f.root,f.task))!.items;
  const q1='A synthetic method is called "safe" when it is read-only.',q2="A synthetic method has the same intended effect.\nIts responses may differ.";
  const c1="本例 safe 指只读语义。",c2="本例 idempotent 指相同预期效果。";
  const row=await f.append(f.root,{ok:true,tab:"T1",value:{url:"https://example.test/spec",padding:"A".repeat(1350),
    sections:[{text:q1},{text:q2}],tail:"B".repeat(1300)}},"browser_eval",{tab:"T1",code:"fixture-only"});
  const ref="main#"+row.seq;
  const source={...await f.source(),toolOutputRefs:new Set([ref])};
  assert(row.text!.length>2048);assert(row.text!.includes(JSON.stringify(q1).slice(1,-1)));assert(row.text!.includes(JSON.stringify(q2).slice(1,-1)));
  // Neither JSON escaping nor unrelated fields should hide an exact short
  // string in a genuinely returned value. No semantic proof is granted.
  const checked=await checkTaskRequirements(f.store,f.root,f.task,[source],[{id:safe.id,claim:c1,ref,evidence:q1},{id:idem.id,claim:c2,ref,evidence:q2}]);
  assert.equal(checked.summary.coverage?.toolOutputAssociationCount,2);
  assert.equal(checked.summary.coverage?.sourceAssociationCount,0);assert.equal(checked.summary.coverage?.evidenceCount,0);
  assert.equal(checked.summary.coverage?.programVerifiedCount,0);assert.deepEqual(checked.gaps,[]);assert.deepEqual(checked.requirementEvidence,{});
  assert.equal(checked.summary.facts.find(x=>x.id===safe.id)?.state,"unknown");
  assert.equal(checked.summary.facts.find(x=>x.id===idem.id)?.state,"unknown");
  assert.deepEqual(checked.reportClaimRefs,{[safe.id]:[ref],[idem.id]:[ref]});
  // Both original quotes repeat in the published report. This must not erase
  // the author's distinct exact statements and their validated tool linkage.
  const report=[c1,c2,q1,q2,q1,q2].join("\n\n");
  const proof=await buildHostProofSummary(f.store,f.root,f.task,{disposition:"host_checked",bodyDigest:partialDigest(report),reportBody:report,
    requirements:checked.summary,requirementEvidence:checked.requirementEvidence,reportEvidence:checked.reportEvidence,reportExcerpts:checked.reportExcerpts,
    reportClaims:checked.reportClaims,reportClaimRefs:checked.reportClaimRefs,reportEvidenceKinds:checked.reportEvidenceKinds,
    sources:[{...source,after:0}],proofs:[{ref,tool:"browser_eval",ok:true,result:row.text!}]},new Redactor(),new AbortController().signal);
  assert.ok(proof);assert.equal(proof.acceptance.semantic,"not_performed");
  assert.deepEqual(projectHostRequirementClaims(proof,report)?.map(x=>[x.text,x.citationState]),[[c1,"tool_output"],[c2,"tool_output"]]);
  assert.equal(proof.requirementExcerpts?.length??0,0,"escaped decoded text must not be assigned fabricated raw offsets");
});

test("structured browser execution quotes reject metadata, keys, ambiguity, malformed results and invalid scope",async t=>{
  const f=await fixture(t,"要查清：\n1. First result\n2. Second result");
  const item=(await ensureTaskRequirementSet(f.store,f.root,f.task))!.items[0],quote="An exact tool statement.",claim="报告中的独立陈述。";
  const add=(payload:unknown)=>f.append(f.root,payload,"browser_eval",{tab:"T1",code:"fixture-only"});
  const base={ok:true,tab:"T1"};
  async function check(row:Message,opts:{unscoped?:boolean;selfProduced?:boolean;wrongRef?:boolean}={}){
    const ref="main#"+row.seq,refs=opts.unscoped?[]:[ref],source={...await f.source(f.root,refs),toolOutputRefs:new Set(refs),
      ...(opts.selfProduced&&{selfProducedRefs:new Set([ref])})};
    return checkTaskRequirements(f.store,f.root,f.task,[source],[{id:item.id,ref:opts.wrongRef?"main#999999":ref,evidence:quote,claim}]);
  }
  const cases=[
    {...base,url:quote,value:{data:"unrelated"}},
    {...base,value:{[quote]:"unrelated"}},
    {...base,value:{a:quote,b:quote}},
    {...base,value:{a:quote+" "+quote}},
    {...base,value:{a:quote},truncated:true},
    {...base,value:{a:quote},ok:false},
    {...base,value:{a:quote},archivePath:"archive"},
    {...base,value:{a:quote,b:"x".repeat(64*1024+1)}},
    {...base,value:{a:quote,b:{password:"[redacted]"}}},
    '{"ok":true,"value":{"a":'+JSON.stringify(quote)+',"a":'+JSON.stringify(quote)+'}}',
    '{"ok":true,"value":'+JSON.stringify(quote),
  ];
  for(const value of cases){const result=await check(await add(value));assert.equal(result.summary.coverage?.toolOutputAssociationCount,0);assert.deepEqual(result.reportClaimRefs,{});}
  const row=await add({...base,value:{first:"a".repeat(1400),quote,second:"b".repeat(1300)}}),ref="main#"+row.seq;
  const valid=await check(row);assert.equal(valid.summary.coverage?.toolOutputAssociationCount,1);assert.equal(valid.summary.coverage?.sourceAssociationCount,0);
  assert.equal(valid.summary.coverage?.evidenceCount,0);assert.equal(valid.summary.coverage?.programVerifiedCount,0);
  const ptr=valid.reportExcerpts[item.id][0];assert.equal(ptr.format,"raw");assert.equal(exactRequirementExcerpt(requirementExcerptSource(row,ptr.format),ptr),quote);
  assert.deepEqual(valid.reportClaimRefs,{[item.id]:[ref]});
  for(const opts of [{unscoped:true},{selfProduced:true},{wrongRef:true}]){const result=await check(row,opts);assert.equal(result.summary.coverage?.toolOutputAssociationCount,0);assert.deepEqual(result.reportClaimRefs,{});}
  await f.store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify({...row,retiredContextReceipt:true}),f.root.id,row.seq);
  const stale=await check(row);assert.equal(stale.summary.coverage?.toolOutputAssociationCount,0);assert.deepEqual(stale.reportClaimRefs,{});
});

test("a typed result does not grant a claim citation to an unrelated record in the same batch",async t=>{
  const f=await fixture(t);
  await f.capture("VEGA_REQUIREMENTS_V1 "+JSON.stringify({items:[{object:{key:"id",value:"target"},field:"amount",expected:"10",source:{tool:"read",target:"/synthetic/records.json"}}]}));
  const item=(await ensureTaskRequirementSet(f.store,f.root,f.task))!.items[0];
  const row=await f.append(f.root,[{id:"target",amount:"10"},{id:"other",amount:"99"}]);
  const ref="main#"+row.seq,source=await f.source();
  const wrong=await checkTaskRequirements(f.store,f.root,f.task,[source],[{id:item.id,claim:"无关记录",ref,evidence:'"id":"other"'}]);
  assert.equal(wrong.summary.coverage?.programVerifiedCount,1);
  assert.deepEqual(wrong.reportClaimRefs,{});
  const right=await checkTaskRequirements(f.store,f.root,f.task,[source],[{id:item.id,claim:"目标10",ref,evidence:'"id":"target","amount":"10"'}]);
  assert.equal(right.summary.coverage?.programVerifiedCount,1);
  assert.deepEqual(right.reportClaimRefs,{[item.id]:[ref]});
});

test("a complete English statement's exact citation excludes only layout whitespace before a source newline",async t=>{
  const f=await fixture(t,"要查清：\n1. Pricing\n2. Renewal");
  const item=(await ensureTaskRequirementSet(f.store,f.root,f.task))!.items[0];
  const quote="Pricing: Basic $8/month; $80/year.";
  const row=await f.append(f.root,quote+"\nAdditional information.");
  const ref="main#"+row.seq,source=await f.source();
  const checked=await checkTaskRequirements(f.store,f.root,f.task,[source],[{id:item.id,claim:"Basic plan listed",ref,evidence:quote}]);
  const ptr=checked.reportExcerpts[item.id][0];
  assert.equal(ptr.chars,quote.length);
  assert.equal(exactRequirementExcerpt(requirementExcerptSource(row,ptr.format),ptr),quote);
  assert.deepEqual(checked.reportClaimRefs,{[item.id]:[ref]});
});

test("unknown task scope has no ratio or mandatory registration",async t=>{
  const f=await fixture(t,"帮我研究一下这件事");
  const result=await f.check();
  assert.equal(result.summary.scope,"unknown");
  assert.equal(result.summary.requiredCount,0);
  assert.equal(result.summary.coverage?.denominator,null);
  assert.deepEqual(result.gaps,[]);
});

test("browser-eval citation diagnostics distinguish absence, duplicate, long context and incomplete source without changing provenance",()=>{
  const quote="exact source quote";
  const check=(value:unknown,policy?:BrowserEvalContextPolicy)=>browserEvalQuoteStatus({role:"tool",name:"browser_eval",text:JSON.stringify({ok:true,value})},quote,policy);
  const leaf=(length:number)=>"x".repeat(length-quote.length)+quote;
  assert.equal(check(["another value"]),"quote_absent");
  assert.equal(check([quote,quote]),"quote_repeated");
  assert.equal(check([leaf(2048)],"complete_value_2k"),"literal_with_context");
  assert.equal(check([leaf(2049)],"complete_value_2k"),"context_exceeds_limit");
  assert.equal(check([leaf(2049)]),"literal_with_context");
  assert.equal(check([leaf(4096)]),"literal_with_context");
  assert.equal(check([leaf(4097)]),"context_exceeds_limit");
  assert.equal(check(["x".repeat(4097)+"\n"+quote]),"literal_with_context","explicit statement boundary within a larger leaf remains valid");
  assert.equal(check([leaf(4096),quote]),"quote_repeated","whole decoded value is still scanned for duplicates");
  assert.equal(check([quote]),"literal_with_context");
  const tooLong="z".repeat(2049);
  assert.equal(browserEvalQuoteStatus({role:"tool",name:"browser_eval",text:JSON.stringify({ok:true,value:tooLong})},tooLong),"quote_outside_limits");
  assert.equal(browserEvalQuoteStatus({role:"tool",name:"browser_eval",text:JSON.stringify({ok:true,truncated:true,value:quote})},quote),"value_unavailable");
});

test("4KiB context applies only to full unique browser_eval value; native and other tools retain their original guards",async t=>{
  const f=await fixture(t,"要查清：\n1. Native result\n2. Tool result\n3. Long tool result");
  const [native,tool,long]=(await ensureTaskRequirementSet(f.store,f.root,f.task))!.items;
  const q1="Native evidence.",q2="Independent tool statement.",q3="Too long tool statement.";
  const nativeLeaf="x".repeat(2055)+q1;
  const n=await f.append(f.root,{tab:"T1",snapshotId:"fixture",url:"https://example.test",text:nativeLeaf},"browser_view",{tab:"T1"});
  const b=await f.append(f.root,"x".repeat(2055)+q2,"bash",{command:"synthetic"});
  const evalRow=await f.append(f.root,{ok:true,tab:"T1",value:[ "x".repeat(2055)+q2 ]},"browser_eval",{tab:"T1",code:"synthetic"});
  const longEval=await f.append(f.root,{ok:true,tab:"T1",value:["x".repeat(4097)+q3]},"browser_eval",{tab:"T1",code:"synthetic"});
  const r=(row:Message)=>"main#"+row.seq;
  const source={...await f.source(),toolOutputRefs:new Set([r(b),r(evalRow),r(longEval)])};
  const input=[{id:native.id,claim:"本例原生页。",ref:r(n),evidence:q1},
    {id:tool.id,claim:"本例工具。",ref:r(b),evidence:q2},
    {id:long.id,claim:"本例超长。",ref:r(longEval),evidence:q3}];
  let checked=await checkTaskRequirements(f.store,f.root,f.task,[source],input);
  assert.deepEqual(checked.reportClaimRefs,{});assert.deepEqual(checked.reportEvidence,{});
  checked=await checkTaskRequirements(f.store,f.root,f.task,[source],[input[0],{...input[1],ref:r(evalRow)},input[2]]);
  assert.deepEqual(checked.reportClaimRefs,{[tool.id]:[r(evalRow)]});
  assert.equal(checked.summary.coverage?.toolOutputAssociationCount,1);
  assert.equal(checked.summary.coverage?.sourceAssociationCount,0);
  assert.equal(checked.summary.coverage?.evidenceCount,0);
  assert.equal(checked.summary.coverage?.programVerifiedCount,0);
  assert(checked.summary.facts.every(fact=>fact.state==="unknown"||fact.state==="pending"));
  assert.equal(checked.reportExcerpts[tool.id]?.length??0,0,"never display a cropped long complete context");
  assert.deepEqual(checked.gaps,[]);
});

test("old signed frozen browser policy stays at 2KiB without modifying or upgrading historical evidence",async t=>{
  const f=await fixture(t,"要查清：\n1. Browser result\n2. Other result");
  const item=(await ensureTaskRequirementSet(f.store,f.root,f.task))!.items[0];
  const quote="An exact independently returned statement.",claim="本项结论。";
  const row=await f.append(f.root,{ok:true,tab:"T1",value:["x".repeat(2055)+quote]},"browser_eval",{tab:"T1",code:"synthetic"});
  const ref="main#"+row.seq,source={...await f.source(),toolOutputRefs:new Set([ref])};
  const check=await checkTaskRequirements(f.store,f.root,f.task,[source],[{id:item.id,claim}]);
  const proof=await buildHostProofSummary(f.store,f.root,f.task,{disposition:"host_checked",bodyDigest:partialDigest(claim),reportBody:claim,
    requirements:check.summary,requirementEvidence:check.requirementEvidence,reportEvidence:check.reportEvidence,reportExcerpts:check.reportExcerpts,
    reportClaims:check.reportClaims,reportClaimRefs:check.reportClaimRefs,reportEvidenceKinds:check.reportEvidenceKinds,
    sources:[{...source,after:0}],proofs:[{ref,tool:"browser_eval",ok:true,result:row.text!}]},new Redactor(),new AbortController().signal);
  assert.ok(proof);assert.equal(proof.browserEvalContextPolicy,BROWSER_EVAL_CONTEXT_POLICY);
  assert.equal(projectHostRequirementClaims(proof,claim)?.[0]?.citationState,"unlinked","literal presence cannot supply an omitted citation");
  const {browserEvalContextPolicy:_,...legacy}=structuredClone(proof);
  const {digest:discardedDigest,...legacyAcceptance}=legacy.acceptance;
  legacy.acceptance.digest=partialDigest({...legacy,acceptance:legacyAcceptance});
  assert(validHostProofSummary(legacy),"old v1 manifest without policy keeps its original digest algorithm");
  const oldDigest=legacy.acceptance.digest,authorize=async()=>true;
  assert.equal(await diagnoseFrozenBrowserEvalQuote(f.store,legacy,f.task,f.root,"alice",ref,quote,authorize),"context_exceeds_limit");
  assert.equal(await diagnoseFrozenBrowserEvalQuote(f.store,proof,f.task,f.root,"alice",ref,quote,authorize),"literal_with_context");
  assert.equal(await diagnoseFrozenBrowserEvalQuote(f.store,legacy,f.task,f.root,"mallory",ref,quote,authorize),"source_unavailable");
  assert.equal(legacy.acceptance.digest,oldDigest);
  assert.equal(projectHostRequirementClaims(legacy,claim)?.[0]?.citationState,"unlinked");
  await f.store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify({...row,text:JSON.stringify({ok:true,value:quote})}),f.root.id,row.seq);
  assert.equal(await diagnoseFrozenBrowserEvalQuote(f.store,legacy,f.task,f.root,"alice",ref,quote,authorize),"source_unavailable");
});

test("bare numbered URL inventories retain the original fixed page checks",async t=>{
  const url="https://example.test/a",other="https://example.test/b";
  const text="请核查以下2个页面：\n1. "+url+"\n2. "+other;
  const f=await fixture(t,text);
  await f.capture(text);
  await f.append(f.root,{url,tab:"T1",snapshotId:"s1",text:"Page A"},"browser_view",{tab:"T1"});
  const result=await f.check();
  assert.equal(result.summary.scope,"closed");
  assert.equal(result.summary.requiredCount,2);
  assert.equal(result.summary.counts.observed,1);
  assert.equal(result.summary.counts.pending,1);
  assert.equal(result.gaps.length,1);
  for(const mixed of [text+" ：什么时候？",text.replace(url,url+" ：什么时候？"),text+"\n3. 额外事项？",
    text.replace("2. ","3. "),text.replace(other,url),text.replace(other,other+"：什么时候？")]){
    assert.equal(parseAuthenticatedRequirements(mixed).scope,"unknown",mixed);
  }
});

test("an active legacy empty URL set can recover its still-authenticated input",async t=>{
  const text="请查看以下2个页面：\n1. https://example.test/a\n2. https://example.test/b";
  const f=await fixture(t,text);
  await f.capture(text);
  await ensureTaskRequirementSet(f.store,f.root,f.task);
  const k=taskRequirementKind(f.task.id),head=await f.store.object(k,"head");
  const set=await f.store.object(k,head.key),input=await f.store.object(k,"input:0");
  const oldKey=head.key.replace(":scope-v3:",":scope-v2:");
  const oldInput={...input,parsed:{scope:"unknown",items:[],mode:"add"}};
  const oldSet={...set,scope:"unknown",items:[],expectedCount:undefined,authority:[oldInput]};
  await f.store.save(k,oldKey,oldSet);
  await f.store.save(k,"head",{...head,key:oldKey});
  await f.store.save(k,"input:0",oldInput);
  await f.store.remove(k,head.key);
  const recovered=await ensureTaskRequirementSet(f.store,f.root,f.task);
  assert.equal(recovered?.scope,"closed");assert.equal(recovered.items.length,2);
  assert.equal((await f.store.object(k,oldKey)).scope,"unknown");
});

test("explicit nondisclosure must match the entire numbered question's subject and declared page",async t=>{
  const url="https://example.test/a",other="https://example.test/b";
  const text="请查看以下3个页面：\n1. "+url+" ：额度窗口？\n2. "+other+" ：额度窗口?\n3. "+url+" ：额度窗口？排队规则？";
  const f=await fixture(t,text);await f.capture(text);
  const set=(await ensureTaskRequirementSet(f.store,f.root,f.task))!;
  const quote="官方未公开额度窗口。",uncertain="额度窗口怎样计算？";
  const row=await f.append(f.root,{url,tab:"T1",snapshotId:"s1",text:quote+"\n"+uncertain},"browser_view",{tab:"T1"});
  const ref="main#"+row.seq,source=await f.source();
  const links=set.items.map(i=>({id:i.id,ref,evidence:quote,outcome:"not_disclosed" as const}));
  const result=await checkTaskRequirements(f.store,f.root,f.task,[source],links);
  assert.equal(result.summary.counts.not_disclosed,1);
  assert.equal(result.summary.facts[0].state,"not_disclosed");
  assert.deepEqual(result.reportNotDisclosedRefs,{[set.items[0].id]:[ref]});
  const ambiguous=await checkTaskRequirements(f.store,f.root,f.task,[source],[...links,
    {id:set.items[0].id,ref,evidence:uncertain,outcome:"unconfirmed"}]);
  assert.equal(ambiguous.summary.counts.not_disclosed,1);
  assert.deepEqual(ambiguous.reportNotDisclosedRefs,{});
});

test("a late native nondisclosure survives earlier tool outputs at the delivery gate",async t=>{
  const f=await fixture(t,"要查清：\n1. 额度窗口\n2. 排队机制");
  const id=(await ensureTaskRequirementSet(f.store,f.root,f.task))!.items[0].id,links=[];
  for(let n=0;n<16;n++){
    const evidence="脚本返回记录"+n+"。";
    const row=await f.append(f.root,{value:evidence},"browser_eval",{tab:"T1",code:"fixture"});
    links.push({id,ref:"main#"+row.seq,evidence});
  }
  const evidence="官方未公开额度窗口。";
  const page=await f.append(f.root,{url:"https://example.test",tab:"T1",snapshotId:"s1",text:evidence},"browser_view",{tab:"T1"});
  const ref="main#"+page.seq;links.push({id,ref,evidence,outcome:"not_disclosed" as const});
  const {rows}=await f.source(),gate=new HostDeliveryGate(f.store,f.root,new AbortController().signal,new Redactor());
  for(const coverage of [links.slice(1),links]){
    const checked=await gate.check(f.task,rows,{body:"报告",summary:"报告",evidence:"已引用记录。",waived:[],files:[],coverage});
    assert("hostChecked" in checked);
    const snapshot=checked.hostProof!;
    const metrics=snapshot.acceptance.coverage!;
    assert.equal(metrics.sourceAssociationCount,1);
    assert.equal(metrics.toolOutputAssociationCount,1);
    assert.equal(metrics.notDisclosedCount,1);
    const fact=snapshot.acceptance.facts.find(f=>f.requirementId===id)!;
    assert.equal(snapshot.sources.find(s=>s.proofRef===fact.proofRef)?.canonical,ref);
  }
});

test("explicit numbered URL questions register authenticated clauses, not a semantic or closed scope",()=>{
  const raw=SOURCE_QUESTIONS_PROMPT,parsed=parseAuthenticatedRequirements(raw);
  assert.equal(parsed.scope,"registered");assert.equal(parsed.expectedCount,3);
  assert.equal(parsed.items.length,3);
  assert.deepEqual(parsed.items.map(i=>i.topicSourceUrl),SOURCE_QUESTIONS_URLS);
  for(const [n,i] of parsed.items.entries()){
    assert.equal(i.kind,"clause");assert.equal(i.requirementSource,"user_explicit");
    assert(!i.label.includes("https://"));assert(!i.object.value.value.includes("https://"));
    const original=raw.slice(i.span.start,i.span.end);
    assert.equal(original,raw.split("\n")[n+1]);
    assert.equal(i.span.digest,createHash("sha256").update(JSON.stringify(original)).digest("hex"));
    assert(original.includes(i.object.value.value));
  }
  assert.deepEqual(parseAuthenticatedRequirements(raw.replace(/三个/g,"3个")).items.map(i=>i.id),parsed.items.map(i=>i.id));
  assert.equal(parseAssignedRequirements(raw).scope,"unknown","model-authored task text cannot manufacture authenticated requirements");
  const lines=raw.split("\n");
  for(const value of [
    raw.replace("以下三个","以下若干"),
    raw.replace("以下三个","以下四个"),
    raw.replace("给出三个","给出两个"),
    raw.replace("仅查","例如查"),
    raw.replace("2. https","3. https"),
    raw.replace(SOURCE_QUESTIONS_URLS[0],SOURCE_QUESTIONS_URLS[0]+"?token=secret"),
    raw.replace(SOURCE_QUESTIONS_URLS[0],SOURCE_QUESTIONS_URLS[0]+"#frag"),
    raw.replace("https://docs.python.org/3.13/library/sqlite3.html","https://user:pw@docs.python.org/doc"),
    raw.replace(SOURCE_QUESTIONS_URLS[0],"https://docs.python.org/token/abcdef"),
    raw.replace(SOURCE_QUESTIONS_URLS[0],"https://docs.python.org/token=abcdef"),
    raw.replace(SOURCE_QUESTIONS_URLS[0],"https://docs.python.org/access_token/abcdef"),
    raw.replace(SOURCE_QUESTIONS_URLS[0],"https://docs.python.org/%74oken/abcdef"),
    raw.replace(SOURCE_QUESTIONS_URLS[0],"https://docs.python.org/%73ecret/abcdef"),
    raw.replace(SOURCE_QUESTIONS_URLS[0],"https://docs.python.org/hidden\\token/abcdef"),
    raw.replace(lines[2],lines[1].replace("1. ","2. ")),
    raw+"\n4. https://example.test/ ：第四个问题？",
    raw+"\n调查以下2项：\n1. 新事项？\n2. 另一事项？",
    raw+"\n每项之外还需核查额外数据。",
    raw+"\n另外请获取新问题的答案。",
    "> "+raw,
    "```\n"+raw+"\n```",
  ]){
    const bad=parseAuthenticatedRequirements(value);
    // Legacy explicit object/topic grammar remains available separately; no
    // ambiguous input may create one of these authenticated URL-question IDs.
    assert(!bad.items.some(i=>i.topicSourceUrl),value);
  }
  const repeated=raw.replace(SOURCE_QUESTIONS_URLS[1],SOURCE_QUESTIONS_URLS[0]);
  const same=parseAuthenticatedRequirements(repeated);
  assert.equal(same.items.length,3,"one source can contain independent questions");
  assert.notEqual(same.items[0].id,same.items[1].id);
  const cross=raw.replace(lines[2],lines[2].slice(0,lines[2].indexOf("：")+1)+parsed.items[0].object.value.value);
  const compare=parseAuthenticatedRequirements(cross);
  assert.equal(compare.items.length,3,"the same question at distinct declared sources remains two independent checks");
  assert.notEqual(compare.items[0].id,compare.items[1].id);

});

test("authenticated source questions use original source authority; model text, split source and revoked source stay outside the new registered scope",async t=>{
  const f=await fixture(t,SOURCE_QUESTIONS_PROMPT);
  assert.equal((await ensureTaskRequirementSet(f.store,f.root,f.task))?.scope,"unknown");
  const wrong=await fixture(t,SOURCE_QUESTIONS_PROMPT);
  await wrong.capture(SOURCE_QUESTIONS_PROMPT,"direct","stranger");
  assert.equal((await ensureTaskRequirementSet(wrong.store,wrong.root,wrong.task))?.scope,"unknown");
  const mismatched=await fixture(t,"Unrelated task");
  await mismatched.capture(SOURCE_QUESTIONS_PROMPT,"direct","alice");
  assert.equal((await ensureTaskRequirementSet(mismatched.store,mismatched.root,mismatched.task))?.scope,"unknown");
  const inherited=await fixture(t,SOURCE_QUESTIONS_PROMPT);
  const historical=await inherited.store.append(inherited.chat.id,{role:"user",actorId:"alice",text:SOURCE_QUESTIONS_PROMPT});
  inherited.task.chatSource={session:inherited.chat.id,seq:historical.seq!};inherited.task.origin="previous-task";await inherited.save();
  assert.equal((await ensureTaskRequirementSet(inherited.store,inherited.root,inherited.task))?.scope,"unknown");
  const anonymous=await fixture(t,SOURCE_QUESTIONS_PROMPT);
  const legacy=await anonymous.store.append(anonymous.chat.id,{role:"user",text:SOURCE_QUESTIONS_PROMPT});
  anonymous.task.chatSource={session:anonymous.chat.id,seq:legacy.seq!};await anonymous.save();
  assert.equal((await ensureTaskRequirementSet(anonymous.store,anonymous.root,anonymous.task))?.scope,"unknown");
  const split=await fixture(t,SOURCE_QUESTIONS_PROMPT);
  const original=await split.store.append(split.chat.id,{role:"user",actorId:"alice",text:SOURCE_QUESTIONS_PROMPT});
  split.task.chatSource={session:split.chat.id,seq:original.seq!};split.task.chatSourceSeqs=[original.seq!];split.task.dmDispatch={body:SOURCE_QUESTIONS_PROMPT,split:true};await split.save();
  assert.equal((await ensureTaskRequirementSet(split.store,split.root,split.task))?.scope,"unknown");
  const auth=await fixture(t,SOURCE_QUESTIONS_PROMPT);
  const user=await auth.store.append(auth.chat.id,{role:"user",actorId:"alice",text:SOURCE_QUESTIONS_PROMPT});
  auth.task.chatSource={session:auth.chat.id,seq:user.seq!};auth.task.chatSourceSeqs=[user.seq!];await auth.save();
  const set=await ensureTaskRequirementSet(auth.store,auth.root,auth.task);
  assert.equal(set?.scope,"registered");assert.equal(set?.items.length,3);
  await auth.store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify({...user,actorId:"stranger"}),auth.chat.id,user.seq);
  const revoked=await ensureTaskRequirementSet(auth.store,auth.root,auth.task);
  assert.equal(revoked?.scope,"unknown");assert.equal(revoked?.items.length,0);assert.equal(revoked?.unavailable,true);
});

test("a direct HTTP tool return can be cited as tool output, never as the requested rendered page",async t=>{
  const f=await fixture(t,SOURCE_QUESTIONS_PROMPT);
  await f.capture(SOURCE_QUESTIONS_PROMPT);
  const set=(await ensureTaskRequirementSet(f.store,f.root,f.task))!;
  const quote="The connection is not automatically closed.";
  const row=await f.append(f.root,{output:quote,exitCode:0},"bash",{command:"curl "+SOURCE_QUESTIONS_URLS[0]});
  const ref="main#"+row.seq;
  const source={...await f.source(f.root,[]),toolOutputRefs:new Set([ref])};
  const checked=await checkTaskRequirements(f.store,f.root,f.task,[source],[
    {id:set.items[0].id,claim:quote,ref,evidence:quote},
  ]);
  assert.equal(checked.reportEvidenceKinds[set.items[0].id]?.[ref],"tool_output");
  assert.equal(checked.summary.coverage?.sourceAssociationCount,0);
  assert.equal(checked.summary.coverage?.programVerifiedCount,0);
  assert.equal(checked.summary.facts[0].evidenceState,"unconfirmed");
});

test("declared URL-question source cannot be satisfied by visiting a page, wrong-source literal, or arbitrary JS; final claims remain optional",async t=>{
  const f=await fixture(t,SOURCE_QUESTIONS_PROMPT);
  await f.capture(SOURCE_QUESTIONS_PROMPT);
  const set=await ensureTaskRequirementSet(f.store,f.root,f.task);
  assert.equal(set?.scope,"registered");assert.equal(set?.items.length,3);
  const view=requirementView(set)!;
  assert.deepEqual(view.items.map(i=>i.topicSourceUrl),SOURCE_QUESTIONS_URLS);
  const literal="The connection is not automatically closed.";
  const quote2="Keys that do not exist are ignored.";
  const quote3="Nodes not blocked by a cycle remain available.";
  const one=await f.append(f.root,{tab:"T1",snapshotId:"real-1",url:SOURCE_QUESTIONS_URLS[0],text:literal},"browser_view",{tab:"T1"});
  const wrong=await f.append(f.root,{tab:"T2",snapshotId:"real-2",url:SOURCE_QUESTIONS_URLS[0],text:"ZoneInfo.clear_cache(only_keys=...) 会失效哪些缓存？\n"+quote2},"browser_view",{tab:"T2"});
  const arbitrary=await f.append(f.root,{url:SOURCE_QUESTIONS_URLS[2],value:quote3},"browser_eval",{tab:"T3",code:"fixture"});
  // Even exact target words on a different URL are not that investigation.
  let checked=await f.check();
  const items=set!.items;
  assert.equal(checked.summary.facts.find(x=>x.id===items[1].id)?.state,"pending");
  assert.equal(checked.summary.facts.find(x=>x.id===items[1].id)?.investigated,false);
  assert.equal(checked.summary.facts.find(x=>x.id===items[2].id)?.state,"pending");
  const visited=await f.append(f.root,{tab:"T3",snapshotId:"real-3",url:SOURCE_QUESTIONS_URLS[1],text:"Welcome"},"browser_view",{tab:"T3"});
  checked=await f.check();
  assert.equal(checked.summary.facts.find(x=>x.id===items[1].id)?.state,"unknown");
  assert.equal(checked.summary.facts.find(x=>x.id===items[1].id)?.investigated,false);

  assert.equal(checked.summary.requiredCount,3);assert.equal(checked.summary.coverage?.sourceAssociationCount,0);
  assert.equal(checked.summary.coverage?.programVerifiedCount,0);assert.deepEqual(checked.gaps,[]);
  checked=await checkTaskRequirements(f.store,f.root,f.task,[await f.source()],[
    {id:items[0].id,claim:"连接不会自动关闭。",ref:"main#"+one.seq,evidence:literal},
    {id:items[1].id,claim:"本项暂未确认。",ref:"main#"+wrong.seq,evidence:quote2},
    {id:items[2].id,claim:"本项工具返回仍待核实。",ref:"main#"+arbitrary.seq,evidence:quote3},
    {id:items[1].id,ref:"main#"+visited.seq,evidence:quote2},
  ]);
  assert.equal(checked.summary.coverage?.sourceAssociationCount,1);
  assert.equal(checked.summary.coverage?.toolOutputAssociationCount,1);
  assert.equal(checked.summary.coverage?.programVerifiedCount,0);
  assert.equal(checked.summary.coverage?.evidenceCount,0);
  assert.equal(checked.reportClaimRefs[items[1].id],undefined,"exact quote on another source cannot bind the declared URL");
  assert.equal(checked.reportEvidenceKinds[items[0].id]["main#"+one.seq],"native_observation");
  assert.equal(checked.reportEvidenceKinds[items[2].id]["main#"+arbitrary.seq],"tool_output");
  assert.equal(checked.summary.facts.find(x=>x.id===items[0].id)?.investigated,true);
  assert.equal(checked.summary.facts.find(x=>x.id===items[1].id)?.investigated,false);
  assert.equal(checked.summary.facts.find(x=>x.id===items[2].id)?.investigated,true,"explicit actual tool return is only an attempt");
  assert.equal(checked.summary.facts.find(x=>x.id===items[2].id)?.state,"unknown");
  assert.equal(checked.summary.facts.find(x=>x.id===items[2].id)?.evidenceState,"unconfirmed");
  assert.equal(checked.summary.coverage?.investigatedCount,2,"attempt count is not a count of visits to declared sources");

  assert.deepEqual(checked.gaps,[],"no new blocking/retry condition for these semantic questions");
  // Output-only associations retain the original signed-proof invariant:
  // an actual attempted tool return can freeze as unconfirmed, never native.
  const outputOnly=await checkTaskRequirements(f.store,f.root,f.task,[await f.source()],[
    {id:items[2].id,claim:"本项工具返回仍待核实。",ref:"main#"+arbitrary.seq,evidence:quote3},
  ]);
  assert.equal(outputOnly.summary.coverage?.sourceAssociationCount,0);
  assert.equal(outputOnly.summary.coverage?.toolOutputAssociationCount,1);
  const report="本项工具返回仍待核实。",ref="main#"+arbitrary.seq;
  const packet={disposition:"host_checked" as const,bodyDigest:partialDigest(report),reportBody:report,
    requirements:outputOnly.summary,requirementEvidence:outputOnly.requirementEvidence,reportEvidence:outputOnly.reportEvidence,
    reportExcerpts:outputOnly.reportExcerpts,reportClaims:outputOnly.reportClaims,reportClaimRefs:outputOnly.reportClaimRefs,
    reportEvidenceKinds:outputOnly.reportEvidenceKinds,sources:[{...await f.source(),after:0}],
    proofs:[{ref,tool:"browser_eval",ok:true,result:arbitrary.text!}]};
  const proof=await buildHostProofSummary(f.store,f.root,f.task,packet,new Redactor(),new AbortController().signal);
  assert.ok(proof);assert(validHostProofSummary(proof));
  assert.equal(projectHostRequirementClaims(proof,report)?.[0]?.citationState,"tool_output");
  assert.equal(proof.acceptance.coverage?.programVerifiedCount,0);
  assert.equal(proof.acceptance.coverage?.sourceAssociationCount,0);
  assert.equal(await buildHostProofSummary(f.store,f.root,f.task,{...packet,requirements:{...outputOnly.summary,
    coverage:{...outputOnly.summary.coverage!,toolOutputAssociationCount:outputOnly.summary.requiredCount+1}}},
    new Redactor(),new AbortController().signal),undefined,"original inflated-count guard remains");

  const same=await fixture(t,SOURCE_QUESTIONS_PROMPT.replace(SOURCE_QUESTIONS_URLS[1],SOURCE_QUESTIONS_URLS[0]));
  await same.capture(same.task.text);const sameSet=(await ensureTaskRequirementSet(same.store,same.root,same.task))!;
  const shared=await same.append(same.root,{tab:"T1",snapshotId:"shared-1",url:SOURCE_QUESTIONS_URLS[0],text:literal+"\n"+quote2},"browser_view",{tab:"T1"});
  const sameChecked=await checkTaskRequirements(same.store,same.root,same.task,[await same.source()],[
    {id:sameSet.items[0].id,claim:"本项结论一",ref:"main#"+shared.seq,evidence:literal},
    {id:sameSet.items[1].id,claim:"本项结论二",ref:"main#"+shared.seq,evidence:quote2},
  ]);
  assert.equal(sameChecked.summary.coverage?.sourceAssociationCount,2);
  assert.equal(sameChecked.summary.coverage?.programVerifiedCount,0);
});

test("verified main checklist ID may cite its one authenticated URL question only with the same original passage",async t=>{
  const url=SOURCE_QUESTIONS_URLS[0];
  for(const duplicate of [false,true]){
    const text=duplicate?SOURCE_QUESTIONS_PROMPT.replace(SOURCE_QUESTIONS_URLS[1],url):SOURCE_QUESTIONS_PROMPT;
    const f=await fixture(t,text);
    await f.capture(text);
    const fixed=(await ensureTaskRequirementSet(f.store,f.root,f.task))!.items[0];
    const quote="The connection is not automatically closed.",claim="连接不会自动关闭。";
    const row=await f.append(f.root,{tab:"T1",snapshotId:"one",url,text:quote+"\nOther statement."},"browser_view",{tab:"T1"});
    const other=await f.append(f.root,{tab:"T1",snapshotId:"two",url,text:quote},"browser_view",{tab:"T1"});
    const link={id:"local-name",ref:"main#"+row.seq,evidence:quote,claim};
    const check=async(override:Partial<typeof link>={})=>checkTaskRequirements(f.store,f.root,f.task,[await f.source()],[{...link,...override}]);
    assert.deepEqual((await check()).reportClaims,{});
    const saved=await mainCoverage(f.store,f.root,f.task,{items:[{id:link.id,ref:link.ref,status:"verified",evidence:quote}]});
    assert.equal(saved.items.find(i=>i.id===link.id)?.status,"verified");
    const result=await check();
    assert.equal(result.summary.coverage?.sourceAssociationCount,duplicate?0:1);
    assert.equal(result.summary.coverage?.programVerifiedCount,0);
    assert.deepEqual(result.reportClaimRefs,duplicate?{}:{[fixed.id]:[link.ref]});
    for(const change of [{id:"guessed"},{ref:"main#"+other.seq},{evidence:"Other statement."}]){
      assert.deepEqual((await check(change)).reportClaims,{});
    }
    const conflicting=await checkTaskRequirements(f.store,f.root,f.task,[await f.source()],[link,{...link,claim:"另一条结论。"}]);
    assert.deepEqual(conflicting.reportClaims,{});
    assert.deepEqual((await check({id:fixed.id})).reportClaimRefs,{[fixed.id]:[link.ref]});
  }
});

test("a main checklist short ID can pair a completed browser expert receipt but never a blocked or foreign stage",async t=>{
  const f=await fixture(t,SOURCE_QUESTIONS_PROMPT);
  await f.capture(f.task.text);
  const fixed=(await ensureTaskRequirementSet(f.store,f.root,f.task))!.items[0];
  const stage=await f.store.phaseStage(f.root,"browser_agent","computer","p/m",2,"pages");
  const evidence="The connection is not automatically closed.",id="connection";
  const row=await f.append(stage,{tab:"T1",snapshotId:"one",url:SOURCE_QUESTIONS_URLS[0],text:evidence},
    "browser_tabs",{action:"open",url:SOURCE_QUESTIONS_URLS[0],query:"connection"});
  const phase={phaseSession:stage.id,role:"browser_agent" as const,seq:stage.phaseSeq!,callId:stage.phaseCallId!,task:"pages",result:"checked"};
  await recordPhaseInBrief(f.store,f.root.id,{...phase,status:"completed",verificationStatus:"verified"});
  const ref=stage.id+"#"+row.seq;
  await mainCoverage(f.store,f.root,f.task,{items:[{id,status:"verified",ref,evidence}]});
  const check=async(s=stage)=>checkTaskRequirements(f.store,f.root,f.task,[await f.source(),await f.source(s)],
    [{id,ref,evidence,claim:"连接不会自动关闭。"}]);
  assert.deepEqual((await check()).reportClaimRefs,{[fixed.id]:[ref]});
  assert.deepEqual((await check({...stage,botUserId:"foreign"})).reportClaimRefs,{});
  await recordPhaseInBrief(f.store,f.root.id,{...phase,status:"blocked",verificationStatus:"unverified"});
  assert.deepEqual((await check()).reportClaimRefs,{});
});

test("independent published assertions share one clause but never each other's source or coverage",async t=>{
  const f=await fixture(t,"要查清：\n1. 套餐价格与上限\n2. 另外的 FAQ");
  const item=(await ensureTaskRequirementSet(f.store,f.root,f.task))!.items[0];
  const quotes=["The regular limit is 20.","The maximum limit is 100."],claims=["默认上限是 20。","最大上限是 100。"];
  const rows:Message[]=[];
  for(const q of quotes)rows.push(await f.append(f.root,q));
  const refs=rows.map(r=>"main#"+r.seq),source=await f.source();
  const links=claims.map((claim,i)=>({id:item.id,claim,ref:refs[i],evidence:quotes[i]}));
  const checked=await checkTaskRequirements(f.store,f.root,f.task,[source],links);
  assert.deepEqual(checked.reportClaims,{});
  assert.equal(checked.reportAssertions?.length,2);
  const body=[...claims,...quotes].join("\n"),base={disposition:"host_checked" as const,bodyDigest:partialDigest(body),requirements:checked.summary,
    reportEvidence:checked.reportEvidence,reportEvidenceKinds:checked.reportEvidenceKinds,reportExcerpts:checked.reportExcerpts,
    reportBody:body,sources:[{session:f.root,rows:source.rows,after:0}],proofs:rows.map((r,i)=>({ref:refs[i],tool:"read",ok:true,result:r.text!}))};
  const build=(extras:any)=>buildHostProofSummary(f.store,f.root,f.task,{...base,...extras},new Redactor(),new AbortController().signal);
  const old=(await build({}))!,fresh=(await build({reportAssertions:checked.reportAssertions}))!;
  assert(validHostProofSummary(old)&&validHostProofSummary(fresh));
  assert.deepEqual(old.acceptance.facts,fresh.acceptance.facts);assert.deepEqual(old.sources,fresh.sources);
  assert.deepEqual(old.acceptance.coverage,fresh.acceptance.coverage);
  const {projectHostRequirementAssertions:project}=await import("../server/core/host-proof");
  assert.equal(project(old,body),undefined);
  const projections=project(fresh,body)!;
  assert.deepEqual(projections.items.map(c=>[c.text,c.citationState,c.evidenceText]),claims.map((c,i)=>[c,"native_observation",quotes[i]]));
  assert.equal(new Set(projections.items.map(c=>c.claimId)).size,2);
  assert.deepEqual(projections.items.map(c=>c.proofRef),refs.map(ref=>old.sources.find(s=>s.canonical===ref)!.proofRef));
  assert.equal(project(fresh,body+" changed"),undefined);
});

test("multi-assertion ambiguity, private evidence, duplicates, overlap and display budgets fail closed",async t=>{
  const {projectHostRequirementAssertions:project}=await import("../server/core/host-proof");
  const f=await fixture(t,"要查清：\n"+Array.from({length:8},(_,i)=>(i+1)+". 套餐范围"+i).join("\n"));
  const set=(await ensureTaskRequirementSet(f.store,f.root,f.task))!,id=set.items[0].id;
  const a=await f.append(f.root,"Public sample A."),b=await f.append(f.root,"Public sample B.");
  const ref="main#"+a.seq,refB="main#"+b.seq,source=await f.source();
  const run=async(links:NonNullable<Parameters<typeof checkTaskRequirements>[4]>,body:string,opts:{denyB?:boolean;summary?:string}={})=>{
    const scoped={...source,...(opts.denyB&&{allowedRefs:new Set([ref])})};
    const checked=await checkTaskRequirements(f.store,f.root,f.task,[scoped],links);
    const frozen=await buildHostProofSummary(f.store,f.root,f.task,{disposition:"host_checked",bodyDigest:partialDigest(body),reportBody:body,reportSummary:opts.summary,
      requirements:checked.summary,reportClaims:checked.reportClaims,reportAssertions:checked.reportAssertions,reportEvidence:checked.reportEvidence,reportEvidenceKinds:checked.reportEvidenceKinds,
      sources:[{...scoped,after:0}],proofs:[a,b].filter(r=>!opts.denyB||r===a).map(r=>({ref:"main#"+r.seq,tool:"read",ok:true,result:r.text!}))},new Redactor(),new AbortController().signal);
    assert(frozen);return {checked,frozen,shown:project(frozen,body,opts.summary?opts.summary+"\n\n"+body:undefined)};
  };
  const first={id,claim:"A statement.",ref,evidence:"Public sample A."},second={id,claim:"B statement.",ref:refB,evidence:"Public sample B."};
  const body=first.claim+"\n"+second.claim;
  const identical=await run([first,first],body);assert.equal(identical.shown,undefined);assert.equal(identical.checked.reportClaims[id],first.claim);
  const dedupe=await run([first,first,second],body);assert.deepEqual(dedupe.shown?.items.map(x=>[x.text,x.citationState]),[[first.claim,"native_observation"],[second.claim,"native_observation"]]);
  for(const bad of [{...first,ref:refB,evidence:second.evidence},{...first,ref:"main#999",evidence:"absent"}]){
    const {shown}=await run([first,bad,second],body);
    assert.equal(shown?.items[0].citationState,"unlinked");assert.equal(shown?.items[0].proofRef,undefined);
    assert.equal(shown?.items[1].citationState,"native_observation");
  }
  const denied=await run([first,second],body,{denyB:true});
  assert.equal(denied.shown?.items[1].citationState,"unlinked");assert.equal(denied.shown?.items[1].proofRef,undefined);
  assert(!JSON.stringify(denied.shown).includes(second.evidence));
  const repeated=await run([first,second],body+"\n"+second.claim);
  assert.deepEqual(repeated.shown?.items.map(c=>c.text),[first.claim]);
  const overlap=await run([first,{...second,claim:"statement."}],first.claim);assert.deepEqual(overlap.shown?.items.map(x=>x.text),[first.claim]);
  const hidden=await run([first,second],first.claim,{summary:second.claim});
  assert.equal(hidden.shown?.items[1].text,second.claim);assert.deepEqual(project(hidden.frozen,first.claim,"different\n\n"+first.claim)?.items.map(c=>c.text),[first.claim]);
  const unprinted=await run([first,second],"neither");assert.equal(unprinted.shown,undefined);
  const many=set.items.flatMap((i,n)=>Array.from({length:n===0?10:9},(_,j)=>({id:i.id,claim:'Independent statement '+n+':'+j+'.'})));
  const bounded=await run(many,many.map(c=>c.claim).join("\n"));
  assert.equal(bounded.checked.reportAssertions.length,64);assert.equal(bounded.shown?.items.length,48);assert.equal(bounded.shown?.omitted,16);
  assert.equal(Math.max(...bounded.shown!.items.map(a=>bounded.shown!.items.filter(b=>b.factId===a.factId).length)),8);
  assert.equal(bounded.frozen.acceptance.coverage?.denominator,set.items.length);assert.equal(bounded.frozen.acceptance.coverage?.evidenceCount,0);
  const typed=await fixture(t);await typed.capture(list(2));
  const typedItem=(await ensureTaskRequirementSet(typed.store,typed.root,typed.task))!.items[0];
  assert.notEqual(typedItem.kind,"clause");
  const typedCheck=await checkTaskRequirements(typed.store,typed.root,typed.task,[await typed.source()],[{id:typedItem.id,claim:"first"},{id:typedItem.id,claim:"second"}]);
  assert.deepEqual(typedCheck.reportAssertions,[]);assert(typedCheck.gaps.length>0);
});

test("multi-assertion publication requires complete visible report units rather than hidden Markdown or qualified subranges",async t=>{
  const {projectHostRequirementAssertions:project}=await import("../server/core/host-proof");
  const {renderMarkdown}=await import("../web/src/markdown.js");
  const f=await fixture(t,"要查清：\n1. 默认及最大限额\n2. 是否独立核实");
  const items=(await ensureTaskRequirementSet(f.store,f.root,f.task))!.items,id=items[0].id;
  const quotes=["A synthetic note.","archived-status-marker","Code-only material."],rows:Message[]=[];
  for(const q of quotes)rows.push(await f.append(f.root,q));
  const source=await f.source(),refs=rows.map(r=>"main#"+r.seq);
  const oldClaim="We did not verify that the limit was raised.";
  const body=[oldClaim,"The default limit is 10.","上限仍待核实。",
    "[source](https://example.test/archived-status-marker)","\x60Code-only material.\x60",
    "\x60\x60\x60txt","Inside a code fence.","\x60\x60\x60","> Quoted but not asserted.",
    "<!--","Inside an HTML comment.","-->","<div>","Inside an HTML element.","</div>",
    "/api/blobs/blob-0123456789abcdef0123456789abcdef",
    "| Item | Reported result |","|---|---|","| Limit | Tabular result. | Unrendered extra cell. |",
    "The source denies this: Partial claim.","We did not verify that","The limit is 400.","Another genuine statement."
  ].join("\n");
  const hidden=["the limit was raised.","archived-status-marker","Code-only material.","Inside a code fence.","Quoted but not asserted.",
    "Inside an HTML comment.","Inside an HTML element.","/api/blobs/blob-0123456789abcdef0123456789abcdef",
    "Unrendered extra cell.","Partial claim.","The limit is 400."];
  const safe=["The default limit is 10.","上限仍待核实。","Another genuine statement."];
  const all=[...hidden,...safe,"Tabular result."];
  const submission=all.map((claim,i)=>({id,claim,ref:refs[i===hidden.length?1:0],evidence:quotes[i===hidden.length?1:0]}));
  const c=await checkTaskRequirements(f.store,f.root,f.task,[source],[...submission,{id:items[1].id,claim:oldClaim}]);
  const freeze=async(c:Awaited<ReturnType<typeof checkTaskRequirements>>,body:string,summary?:string)=>(await buildHostProofSummary(f.store,f.root,f.task,{disposition:"host_checked",bodyDigest:partialDigest(body),reportBody:body,reportSummary:summary,
    requirements:c.summary,reportClaims:c.reportClaims,reportAssertions:c.reportAssertions,reportEvidence:c.reportEvidence,reportEvidenceKinds:c.reportEvidenceKinds,
    sources:[{...source,after:0}],proofs:rows.map((r,i)=>({ref:refs[i],tool:"read",ok:true,result:r.text!}))},new Redactor(),new AbortController().signal))!;
  const proof=await freeze(c,body);
  assert(proof);assert.equal(projectHostRequirementClaims(proof,body)?.[0].text,oldClaim);
  const rendered=renderMarkdown(body,{report:true}).html.replace(/<[^>]+>/g," ");
  assert(!rendered.includes("archived-status-marker")&&!rendered.includes("Unrendered extra cell."));
  assert.deepEqual(project(proof,body)?.items.map(x=>x.text),[...safe,"Tabular result."]);
  assert.equal(project(proof,body)?.items.find(a=>a.text==="Tabular result.")?.surface,"table_cell");
  assert.equal(project(proof,body)?.items[0].evidenceText,undefined);
  assert.equal(project(proof,body)?.items[0].citationState,"native_observation");
  assert.equal(project(proof,body,"\x60\x60\x60txt\n"+body),undefined,"unterminated display fence hides the body");
  assert.equal((await freeze(c,body,"\x60\x60\x60txt")).requirementAssertions,undefined,"freeze against combined display context");
  const multiline="First complete line.\nSecond complete line.",candidateBody=multiline+"\nThird complete line.";
  const older=await checkTaskRequirements(f.store,f.root,f.task,[source],[
    {id,claim:"Second complete line.",ref:refs[0],evidence:quotes[0]},
    {id,claim:"Third complete line.",ref:refs[0],evidence:quotes[0]},
    {id:items[1].id,claim:multiline}
  ]);
  const frozen=await freeze(older,candidateBody);
  assert.equal(projectHostRequirementClaims(frozen,candidateBody)?.[0].text,multiline);
  assert.deepEqual(project(frozen,candidateBody)?.items.map(x=>x.text),["Third complete line."]);
});

test("multi-fragment publication keeps #202 late-native ordering, per-source nondisclosure and the original retained-source budget",async t=>{
  const f=await fixture(t,"要查清：\n1. 额度窗口\n2. 排队机制");
  const id=(await ensureTaskRequirementSet(f.store,f.root,f.task))!.items[0].id;
  const links:Array<NonNullable<Parameters<typeof checkTaskRequirements>[4]>[number]>=[];
  for(let n=0;n<16;n++){
    const evidence="脚本返回记录"+n+"。";
    const row=await f.append(f.root,{value:evidence},"browser_eval",{tab:"T1",code:"fixture"});
    links.push({id,ref:"main#"+row.seq,evidence});
  }
  const nativeQuote="官方未公开额度窗口。",page=await f.append(f.root,
    {url:"https://example.test",tab:"T1",snapshotId:"s1",text:nativeQuote},"browser_view",{tab:"T1"});
  const ref="main#"+page.seq;links.push({id,ref,evidence:nativeQuote,outcome:"not_disclosed"});
  const unlinkedClaim="脚本记录尚未核实。",nativeClaim="官网额度窗口尚未披露。",body=[unlinkedClaim,nativeClaim,nativeQuote].join("\n");
  const {rows}=await f.source(),gate=new HostDeliveryGate(f.store,f.root,new AbortController().signal,new Redactor());
  const check=(coverage:typeof links)=>gate.check(f.task,rows,{body,summary:body,evidence:"对应原始记录。",waived:[],files:[],coverage});
  const old=await check(links),combined=await check(links.map((l,i)=>i===15?{...l,claim:unlinkedClaim}:i===16?{...l,claim:nativeClaim}:l));
  assert("hostChecked" in old&&"hostChecked" in combined);
  const prior=old.hostProof!,p=combined.hostProof!;
  assert.deepEqual(p.acceptance.coverage,prior.acceptance.coverage);
  assert.deepEqual(p.acceptance.facts,prior.acceptance.facts);assert.deepEqual(p.sources,prior.sources);
  assert.equal(p.acceptance.coverage?.notDisclosedCount,1);
  const fact=p.acceptance.facts.find(x=>x.requirementId===id)!;
  assert.equal(p.sources.find(s=>s.proofRef===fact.proofRef)?.canonical,ref);
  assert.equal(projectHostRequirementSources(p,body)?.find(s=>s.factId===fact.id)?.notDisclosed,true);
  const {projectHostRequirementAssertions:project}=await import("../server/core/host-proof");
  const fragments=project(p,body,body)?.items;
  assert.deepEqual(fragments?.map(c=>[c.text,c.citationState]),[[unlinkedClaim,"unlinked"],[nativeClaim,"native_observation"]]);
  assert.equal(fragments?.[0].proofRef,undefined);assert.equal(fragments?.[1].proofRef,fact.proofRef);
  assert.equal(fragments?.[1].evidenceText,nativeQuote);
});

test("real delivery gate freezes explicit premises for single claims and assertions only in their exact version",async t=>{
  const {projectHostReportStatements}=await import("../server/core/host-proof");
  const {saveDeliveryVersion,readDeliveryVersion,deliveryProofSlice}=await import("../server/core/delivery-versions");
  const f=await fixture(t,"要查清：\n1. 月付价格与适用范围\n2. 年付价格\n3. 年付节省金额");
  const [monthlyItem,annualItem,savingItem]=(await ensureTaskRequirementSet(f.store,f.root,f.task))!.items;
  const qm="Monthly price is 8 yuan.",qa="Annual price is 80 yuan.";
  const mr=await f.append(f.root,qm),ar=await f.append(f.root,qa);
  const monthly={id:monthlyItem.id,claim:"月付价格为 8 元。",ref:"main#"+mr.seq,evidence:qm};
  const annual={id:annualItem.id,claim:"年付价格为 80 元。",ref:"main#"+ar.seq,evidence:qa};
  const saving={id:savingItem.id,claim:"一年省 16 元。"};
  const delta={id:monthlyItem.id,claim:"月付十二个月花费 96 元。"};
  const body=[monthly.claim,annual.claim,saving.claim,delta.claim].join("\n");
  const {rows}=await f.source();
  const check=async(coverage:NonNullable<Parameters<HostDeliveryGate["check"]>[2]["coverage"]>,text=body,redact=new Redactor())=>{
    const gate=new HostDeliveryGate(f.store,f.root,new AbortController().signal,redact);
    const checked=await gate.check(f.task,rows,{body:text,summary:text,evidence:"已读取两条价格记录。",waived:[],files:[],coverage});
    assert("hostChecked" in checked);assert(checked.hostProof);return checked.hostProof;
  };
  const basedOn=[monthly.claim,annual.claim];
  const old=await check([monthly,annual,saving,delta]);
  const proof=await check([monthly,annual,{...saving,basedOn},{...delta,basedOn:[monthly.claim]}]);
  assert.deepEqual(proof.acceptance.coverage,old.acceptance.coverage);
  assert.deepEqual(proof.acceptance.facts,old.acceptance.facts);
  assert.deepEqual(proof.sources,old.sources);
  assert.equal(await f.store.lastSeq(f.root.id),rows.at(-1)!.seq);
  assert.equal(old.requirementPremises,undefined);assert.equal(proof.requirementPremises?.length,2);
  assert(!JSON.stringify(proof.requirementPremises).includes("元"));
  assert(!JSON.stringify(proof.requirementPremises).includes("main#"));
  const publish=async(p:typeof proof)=>{
    const saved=await saveDeliveryVersion(f.store,"default",f.task,body,"host_checked",undefined,body,undefined,false,undefined,undefined,undefined,p);
    assert(saved);await f.save();return saved.version;
  };
  const v1=await publish(old),v2=await publish(proof);
  const detail=await readDeliveryVersion(f.store,"default",f.task,v2.id);
  assert(detail&&"hostRequirementClaims" in detail);
  const annualClaim=detail.hostRequirementClaims!.find(c=>c.text===annual.claim)!;
  const savingClaim=detail.hostRequirementClaims!.find(c=>c.text===saving.claim)!;
  const monthlyAssertion=detail.hostRequirementAssertions!.items.find(c=>c.text===monthly.claim)!;
  const deltaAssertion=detail.hostRequirementAssertions!.items.find(c=>c.text===delta.claim)!;
  assert.equal(savingClaim.citationState,"unlinked");assert.equal(deltaAssertion.citationState,"unlinked");
  const m={factId:monthlyAssertion.factId,claimId:monthlyAssertion.claimId};
  assert.deepEqual(savingClaim.basedOn,[m,{factId:annualClaim.factId}]);assert.deepEqual(deltaAssertion.basedOn,[m]);
  assert.equal(JSON.stringify(await readDeliveryVersion(f.store,"default",f.task,v1.id)).includes("basedOn"),false);
  assert.equal(JSON.stringify(f.task.deliveryVersions).includes("basedOn"),false);
  assert.equal(await deliveryProofSlice(f.store,"default",f.task,v2.id,monthlyAssertion.proofRef!,0,"outsider",async()=>false),undefined);
  assert.equal(await deliveryProofSlice(f.store,"default",f.task,v2.id,m.factId,0,"alice",async()=>true),undefined);
  const hidden=projectHostReportStatements(proof,body,"```txt\n"+body);
  assert(!JSON.stringify(hidden).includes("basedOn"));
  const altered=structuredClone(proof);altered.requirementPremises![0]!.premises[0]!.factId="forged";
  assert(!validHostProofSummary(altered));
  const hiddenSource=new Redactor();hiddenSource.add(qa);
  for(const p of [
    await check([monthly,annual,{...saving,basedOn:[monthly.claim,"未提交的前提。"]},delta]),
    await check([monthly,annual,{...saving,basedOn:[saving.claim]},delta]),
    await check([{...monthly,basedOn:[saving.claim]},annual,{...saving,basedOn},delta]),
    await check([monthly,annual,{...annual,ref:monthly.ref,evidence:monthly.evidence},{...saving,basedOn},delta]),
    await check([monthly,annual,{...saving,basedOn},delta],body+"\n"+annual.claim),
    await check([monthly,{...annual,ref:"main#99999"},{...saving,basedOn},delta]),
    await check([monthly,annual,{...saving,basedOn},delta],body,hiddenSource),
  ])assert.equal(p.requirementPremises,undefined);
});

test("unknown-scope report-only citations are version-bound and cannot create facts, grants or fallback from invalid IDs",async t=>{
  const f=await fixture(t,"请对比两个项目的数据"),quote="release metadata: stable",claim="项目的发布记录标为 stable。";
  const row=await f.append(f.root,quote),ref="main#"+row.seq,src=await f.source();
  const good={id:"项目来源",claim,ref,evidence:quote},body=claim+"\n"+quote,redact=new Redactor();
  const {projectHostReportCitations:project,hostProofCurrent,readHostProofSlice}=await import("../server/core/host-proof");
  async function build(links:any[],full=body,source:any=src,guard=redact,extra={},proofs=[{ref,tool:"read",ok:true,result:row.text!}]){
    const checked=await checkTaskRequirements(f.store,f.root,f.task,[source],links);
    const p=await buildHostProofSummary(f.store,f.root,f.task,{disposition:"host_checked",bodyDigest:partialDigest(full),requirements:checked.summary,
      reportBody:full,sources:[{session:f.root,rows:source.rows,after:0}],proofs,reportCitations:checked.reportCitations,...extra},guard,new AbortController().signal);
    assert.ok(p);return {p,shown:project(p,full,full)};
  }
  const old=await build([]),current=await build([good]);assert.equal(old.shown,undefined);
  assert.deepEqual(current.p.sources,old.p.sources);assert.deepEqual(current.p.acceptance.facts,old.p.acceptance.facts);
  assert.deepEqual(current.p.acceptance.coverage,old.p.acceptance.coverage);assert.equal(current.p.acceptance.scope,"unknown");
  assert.equal(current.shown?.length,1);assert.equal(current.shown?.[0].evidenceText,quote);
  assert.equal(project(current.p,body+" revised",body),undefined);
  assert.equal(project({...current.p,reportCitations:[]},body),undefined);
  for(const links of [[{...good,id:"R-old"}],[{...good,id:"registered-obsolete"}],[{...good,requirementQuote:"未出现在派单里的句子"}],
    [{...good,claim:undefined}],[{...good,evidence:"not recorded"}],[{...good,ref:"main#99999"}],[{...good,ref:"other#"+row.seq}],
    [{...good,basedOn:["未登记的前提"]}],[good,{...good,evidence:"conflicting pair"}],[{...good,outcome:"unconfirmed"}]]){
    assert.equal((await build(links)).shown,undefined,JSON.stringify(links));
  }
  for(const full of [claim+"\n"+claim,claim+"\n\n"+claim.replace("stable","st**ab**le"),"不是："+claim,"<!-- "+claim+" -->","正文开头 "+claim+" 结尾","| ["+claim+"](https://example.test) |"]){
    assert.equal((await build([good],full)).shown,undefined);
  }
  for(const source of [{...src,allowedRefs:new Set()},{...src,invalidatedRefs:new Set([ref])},{...src,selfProducedRefs:new Set([ref])},
      {...src,rows:src.rows.map(r=>r.seq===row.seq?{...r,historicalRead:true}:r)},
      {...src,rows:src.rows.map(r=>r.seq===row.seq?{...r,privateResultRef:"hidden"}:r)},
      {...src,rows:src.rows.map(r=>r.seq===row.seq?{...r,error:true}:r)}]){
    assert.equal((await build([good],body,source)).shown,undefined);
  }
  const secretGuard=new Redactor();secretGuard.add(quote);
  assert.equal((await build([good],body,src,secretGuard)).shown,undefined);
  const notGranted=await build([good],body,src,redact,{},[]);assert.equal(notGranted.shown,undefined);
  const proofRef=current.shown![0].proofRef;assert(old.p.sources.some(s=>s.rawReadable&&s.proofRef===proofRef));
  const read=(task:Task,ref:string,user:string)=>readHostProofSlice(f.store,current.p,task,ref,0,user,async()=>true);
  assert.equal(await read({...f.task,id:"foreign-task"},proofRef,"alice"),undefined);
  assert.equal(await read(f.task,proofRef,"bob"),undefined);
  assert.equal(await read(f.task,"pr-"+"0".repeat(64),"alice"),undefined);
  assert.equal(await hostProofCurrent(f.store,current.p,{...f.task,revision:1},redact,new AbortController().signal),false);
  assert.equal((await build([{...good,requirementQuote:"两个项目的数据"}])).p.reportCitations,undefined);
  // The exact UTF-16 locator is on the published literal, not the marker.
  const starClaim="🧪 "+claim,entry={...good,claim:starClaim},list="封面 📒\r\n\r\n4) "+starClaim;
  const listed=await build([entry],list);
  assert.equal(listed.shown?.[0].text,starClaim);assert.equal(listed.shown?.[0].surface,"list_item");
  const pointer=listed.p.reportCitations?.[0];assert.ok(pointer);
  assert.deepEqual([pointer.start,pointer.chars,pointer.digest],[list.indexOf(starClaim),starClaim.length,partialDigest(starClaim)]);
  assert.deepEqual(listed.p.acceptance.facts,old.p.acceptance.facts);
  assert.deepEqual(listed.p.acceptance.coverage,old.p.acceptance.coverage);
  assert.deepEqual(listed.p.sources,old.p.sources);
  assert.equal(project(listed.p,list,"## 大纲\n"+list+"\n"+starClaim),undefined);
  assert.equal(project(listed.p,list,list.replace("4) ","4) 否定：")),undefined);
  for(const raw of [
    ["重复",starClaim,starClaim],["视觉上重复",starClaim,starClaim.replace("stable","sta**bl**e")],["不可见字符",starClaim,starClaim.replace("stable","sta\u00adble")],
    ["同一项跨行",starClaim,"   不包括当前发布。"],["普通换行",starClaim,"但不代表当前版本。"],
    ["嵌套附注",starClaim,"  - 来源：https://example.test/"],["间隔后续行",starClaim,"","  附加条件。"],
    ["引用链接",starClaim+" [来源](https://example.test/)"],["行内码","\x60"+starClaim+"\x60"],
    ["复合语句",starClaim+" 另一项也成立。"],["部分或否定","不支持："+starClaim],
    ["复选框","[x] "+starClaim],["嵌套","上级","  - "+starClaim],
    ["字段被隐藏",starClaim+"<!--a-->"],["额外子项","- "+starClaim]
  ]){
    const [label,first,...tail]=raw,full=["- "+first,...tail].join("\n");
    assert.equal((await build([entry],full)).shown,undefined,label);
  }
  for(const full of ["> - "+starClaim,"  - "+starClaim,"\x60\x60\x60md\n- "+starClaim+"\n\x60\x60\x60",
      "<details>\n<details>\n</details>\n- "+starClaim+"\n</details>","~~~\n\x60\x60\x60\n~~~\n- "+starClaim+"\n\x60\x60\x60"]){
    assert.equal((await build([entry],full)).shown,undefined,full);
  }
  for(const bad of [{...entry,ref:"other#"+row.seq},{...entry,ref:"main#8888888"},{...entry,evidence:"自写假引文"}])
    assert.equal((await build([bad],list)).shown,undefined);
  assert.equal((await build([entry],list,{...src,allowedRefs:new Set()})).shown,undefined);
  assert.equal((await build([entry],list,{...src,invalidatedRefs:new Set([ref])})).shown,undefined);
  assert.equal((await build([entry],list,{...src,selfProducedRefs:new Set([ref])})).shown,undefined);
  assert.equal((await build([],list)).shown,undefined,"never rebuild links from report syntax alone");
  assert.equal(project(old.p,list,list),undefined);
  // Stored rows (not just manipulated caller inputs) must remain ineligible.
  for(const [k,properties] of [{historicalRead:true},{privateResultRef:"fixture"},{skillReplayHash:"fixture"},{error:true},
      {text:"1|"+quote+" [truncated 4 bytes]"},{text:"1|"+quote+"\n2|"+quote}].entries()){
    const name="ineligible-"+k;
    await f.store.append(f.root.id,{role:"assistant",calls:[{id:name,name:"read",arguments:{path:"/fixture/a"}}]});
    const bad=await f.store.append(f.root.id,{role:"tool",name:"read",callId:name,text:"1|"+quote,...properties} as Message),badRef="main#"+bad.seq;
    const c=await checkTaskRequirements(f.store,f.root,f.task,[await f.source()],[{...good,ref:badRef}]);
    assert.equal(c.reportCitations,undefined,"persisted row "+k);
  }
  // Exact source digest, not a different record reusing the same ref.
  const tampered=await build([good],body,{...src,rows:src.rows.map(r=>r.seq===row.seq?{...r,text:"1|wrong"}:r)});
  assert.equal(tampered.shown,undefined);
  await mainCoverage(f.store,f.root,f.task,{items:[{id:"existing-alias",lookup:"optional field",optional:true}]});
  for(const id of ["existing-alias","optional field"]){
    const c=await checkTaskRequirements(f.store,f.root,f.task,[await f.source()],[{...good,id}]);
    assert.equal(c.reportCitations,undefined,"saved optional alias is not a free ID");
  }
});

test("new rich registered claims and independent assertions preserve the existing requirement denominator and exact source bindings",async t=>{
  const f=await fixture(t,"要查清：\n1. SQL 运行限制\n2. 套餐价格");
  const [sql,plans]=(await ensureTaskRequirementSet(f.store,f.root,f.task))!.items;
  const quotes=["SQLITE_BUSY can occur.","Plan Alpha costs 8 yuan, tax excluded.","Plan Beta cost not disclosed."];
  const receipts=await Promise.all(quotes.map((q,i)=>f.append(f.root,q,"read",{path:"/synthetic/file-"+i},"rich-read-"+i)));
  const raw=["使用 `SQLITE_BUSY` 表示忙，并非执行成功。","| Alpha | **8 元** | 不含税 |","方案 Beta **尚未披露**，无法确认价格。"];
  const visible=["使用 SQLITE_BUSY 表示忙，并非执行成功。","方案：Alpha；金额：8 元；限制：不含税","方案 Beta 尚未披露，无法确认价格。"];
  const body=[raw[0],"","| 方案 | 金额 | 限制 |","|---|---|---|",raw[1],"","- "+raw[2]].join("\n");
  const coverage=raw.map((claim,i)=>({id:i?plans.id:sql.id,claim,ref:"main#"+receipts[i]!.seq,evidence:quotes[i]}));
  const {rows}=await f.source();
  const check=async(links:any[],text=body)=>{
    const gate=new HostDeliveryGate(f.store,f.root,new AbortController().signal,new Redactor());
    const checked=await gate.check(f.task,rows,{body:text,summary:text,evidence:"已整理三条读取记录。",waived:[],files:[],coverage:links});
    assert("hostChecked" in checked&&checked.hostProof);return checked.hostProof;
  };
  const old=await check(coverage.map(({claim,...pair})=>pair)),proof=await check(coverage);
  assert.deepEqual(proof.acceptance.coverage,old.acceptance.coverage);
  assert.deepEqual(proof.acceptance.facts,old.acceptance.facts);
  assert.deepEqual(proof.sources,old.sources);
  const {projectHostReportStatements}=await import("../server/core/host-proof");
  const {saveDeliveryVersion,readDeliveryVersion,deliveryProofSlice}=await import("../server/core/delivery-versions");
  const oldVersion=(await saveDeliveryVersion(f.store,"default",f.task,body,"host_checked",undefined,body,undefined,false,undefined,undefined,undefined,old))!.version;
  await f.save();
  const next=(await saveDeliveryVersion(f.store,"default",f.task,body,"host_checked",undefined,body,undefined,false,undefined,undefined,undefined,proof))!.version;
  await f.save();
  assert.notEqual(oldVersion.id,next.id);
  const d=await readDeliveryVersion(f.store,"default",f.task,next.id);
  assert(d&&"text" in d);
  assert.equal(d.hostRequirementClaims?.[0].text,visible[0]);
  assert.equal(d.hostRequirementClaims?.[0].surface,"rich_line");
  assert.deepEqual(d.hostRequirementAssertions?.items.map(c=>[c.text,c.surface]),[[visible[1],"table_row"],[visible[2],"rich_list_item"]]);
  const historical=await readDeliveryVersion(f.store,"default",f.task,oldVersion.id);
  assert(historical&&"text" in historical);
  assert.equal(historical.hostRequirementClaims,undefined);assert.equal(historical.hostRequirementAssertions,undefined);
  const statements=projectHostReportStatements(proof,body,body.replace("金额","美元"));
  assert(!statements.assertions?.items.some(c=>c.surface==="table_row"));
  for(const c of d.hostRequirementAssertions!.items){
    assert(c.proofRef);
    const page=await deliveryProofSlice(f.store,"default",f.task,next.id,c.proofRef,0,"alice",async()=>true);
    assert(page&&"result" in page);
    assert(page.assertionExcerpts?.some(x=>x.factId===c.factId&&x.claimId===c.claimId&&x.text===quotes[c.surface==="table_row"?1:2]));
    assert.equal(await deliveryProofSlice(f.store,"default",f.task,next.id,c.proofRef,0,"bob",async()=>false),undefined);
  }
  const {reportReadingModel,readingView}=await import("../web/src/report-reading.js");
  const reading=readingView(reportReadingModel(d,d.id),d.text);
  assert.deepEqual(reading?.items.map(x=>x.text),visible);
  // Preserve the V1 registered field and source, but do not present a new
  // isolated scalar as a complete inline report citation. Old signed V1
  // evidence remains readable without gaining this new freeze flag.
  const plainBody=body.replace("**8 元**","8 元");
  const scalar=await check([{...coverage[1],claim:"8 元"}],plainBody);
  const scalarClaims=projectHostReportStatements(scalar,plainBody,plainBody).claims;
  assert.equal(scalarClaims?.[0]?.text,"8 元");
  assert.equal(scalarClaims?.[0]?.inlineOmitted,true);
  assert.equal(scalarClaims?.[0]?.citationState,"native_observation");
  const scalarDetail={id:"scalar-version",text:plainBody,hostAcceptance:scalar.acceptance,hostRequirementClaims:scalarClaims,
    hostRequirementSources:projectHostRequirementSources(scalar,plainBody,plainBody)};
  assert(!readingView(reportReadingModel(scalarDetail,scalarDetail.id),plainBody)?.items.some(i=>i.text==="8 元"));
  const historicalScalar=structuredClone(scalar);
  delete historicalScalar.requirementClaims![0]!.inlineOmitted;
  const {digest:_,...acceptance}=historicalScalar.acceptance;historicalScalar.acceptance.digest=partialDigest({...historicalScalar,acceptance});
  assert(validHostProofSummary(historicalScalar));
  const oldClaims=projectHostRequirementClaims(historicalScalar,plainBody,plainBody);
  assert.equal(oldClaims?.[0]?.text,"8 元");assert.equal(oldClaims?.[0]?.inlineOmitted,undefined);
  const oldDetail={...scalarDetail,hostAcceptance:historicalScalar.acceptance,hostRequirementClaims:oldClaims,
    hostRequirementSources:projectHostRequirementSources(historicalScalar,plainBody,plainBody)};
  assert(readingView(reportReadingModel(oldDetail,oldDetail.id),plainBody)?.items.some(i=>i.text==="8 元"&&i.note),
    "previous signed V1 inline citation remains readable");
  // A new cell-only registered claim does not carry the table's header,
  // row identity or neighboring limitations. Arbitrary units and languages
  // must not gain an inline citation just because a unit dictionary missed
  // them. Existing registered claims and actual native source bindings stay.
  const cellValues=["8 GB","8 万","8.0 MiB","8 月","8.0 MiB.","¥8","8 EUR","8 КБ"];
  const cellResults=[];
  const scalarRef=scalar.acceptance.facts.find(f=>f.requirementId===plans.id)?.proofRef;
  assert(scalarRef);
  assert(scalarDetail.hostRequirementSources?.length);
  for(const value of cellValues){
    const table=plainBody.replace("8 元",value);
    const p=await check([{...coverage[1],claim:value}],table);
    const claims=projectHostRequirementClaims(p,table,table);
    assert.equal(claims?.[0]?.text,value);
    assert.equal(claims?.[0]?.citationState,"native_observation");
    const detail={id:"cell-"+value,text:table,hostAcceptance:p.acceptance,hostRequirementClaims:claims,
      hostRequirementSources:projectHostRequirementSources(p,table,table)};
    assert.deepEqual(p.acceptance.coverage,scalar.acceptance.coverage);
    assert.equal(p.acceptance.facts.find(f=>f.requirementId===plans.id)?.proofRef,scalarRef);
    assert.deepEqual(detail.hostRequirementSources,scalarDetail.hostRequirementSources);
    cellResults.push([value,claims?.[0]?.inlineOmitted===true,
      !!readingView(reportReadingModel(detail,detail.id),table)?.items.some(i=>i.text===value&&i.note)]);
  }
  assert.deepEqual(cellResults,cellValues.map(value=>[value,true,false]));
  // Complete prose outside the table and an exact V2 whole row (including
  // labels and limitations) still receive their own true source reference.
  const independent="Plan Alpha costs 8 yuan, tax excluded.";
  for(const [claim,report,expected] of [[independent,independent,independent],[raw[1],body,visible[1]]] as const){
    const p=await check([{...coverage[1],claim}],report);
    const claims=projectHostRequirementClaims(p,report,report);
    assert.equal(claims?.[0]?.text,expected);
    assert.equal(claims?.[0]?.inlineOmitted,undefined);
    const detail={id:"complete-"+expected,text:report,hostAcceptance:p.acceptance,hostRequirementClaims:claims,
      hostRequirementSources:projectHostRequirementSources(p,report,report)};
    assert(readingView(reportReadingModel(detail,detail.id),report)?.items.some(i=>i.text===expected&&i.note));
  }
  // A newly ambiguous rich alias must not remove the original registered
  // statement, but must not place an unreliable inline mark either.
  const duplicated=visible[0]+"\n\n"+raw[0],ambiguous=await check([{...coverage[0],claim:visible[0]}],duplicated);
  const ambiguousClaims=projectHostRequirementClaims(ambiguous,duplicated,duplicated);
  assert.equal(ambiguousClaims?.[0]?.text,visible[0]);assert.equal(ambiguousClaims?.[0]?.inlineOmitted,true);
  const ambiguousDetail={id:"ambiguous-version",text:duplicated,hostAcceptance:ambiguous.acceptance,hostRequirementClaims:ambiguousClaims,
    hostRequirementSources:projectHostRequirementSources(ambiguous,duplicated,duplicated)};
  assert(!readingView(reportReadingModel(ambiguousDetail,ambiguousDetail.id),duplicated)?.items.length);
  assert.deepEqual(scalar.acceptance.coverage,(await check([{...coverage[1],claim:undefined}],plainBody)).acceptance.coverage);

});


test("nondefault requirement frame batches outside the writer, then rejects changed task, checkpoint, retirement and owner on every new check",async t=>{
  const e="batched-bot",f=await fixture(t,"Ordinary synthetic requirement",e);
  await f.capture(list(3));const row=await f.append(f.root,{value:{rows:[{id:"item1"},{id:"item2"},{id:"item3"}]}});
  const checked=await f.check();assert.equal(checked.summary.requiredCount,3);assert.equal(checked.summary.counts.observed,3);
  const q=f.store.db.all.bind(f.store.db);let batch=0,inside=0;
  t.mock.method(f.store.db,"all",async(...args:Parameters<typeof q>)=>{
    if(args[0].includes("AS identity_session_doc")){batch++;if(f.store.db.inTransaction)inside++;assert.deepEqual(args[1],[f.task.id,"retired-session-context","employee",e,"retired-task-history",f.task.id,f.root.id]);}
    return q(...args);
  });
  assert.equal(await checked.current(),true);assert(batch>0);const count=batch;
  assert.equal(await f.store.transaction(()=>checked.current()),true);assert.equal(batch,count);assert.equal(inside,0);
  const p=await f.store.object<any>("employee",e);
  const restore=async()=>{await f.save();await f.store.saveSession(f.root);await f.store.remove("retired-session-context",f.root.id);await f.store.remove("retired-task-history",f.task.id);await f.store.save("employee",e,p);};
  for(const change of [
    ()=>f.store.putEmployeeTask(e,f.task.id,true,1,JSON.stringify({...f.task,revision:1})),
    ()=>f.store.saveSession({...f.root,checkpointSeq:99}),
    ()=>f.store.save("retired-session-context",f.root.id,{generation:"new",ids:[],sources:[],whole:true}),
    ()=>f.store.save("retired-task-history",f.task.id,{id:f.task.id}),
    ()=>f.store.save("employee",e,{...p,ownerId:"other"})
  ]){
    await change();assert.equal(await checked.current(),false);assert.equal(await f.store.transaction(()=>checked.current()),false);
    await restore();assert.equal(await checked.current(),true);
  }
  await f.store.run("UPDATE messages SET data=? WHERE session=? AND seq=?",JSON.stringify({...row,privateResultRef:"revoked-fixture"}),f.root.id,row.seq);
  assert.equal(await checked.current(),false);assert.equal(await f.store.transaction(()=>checked.current()),false);
});

test("nondefault shared creator must still have live use authorization for the original requirement source",async t=>{
  const e="batched-shared",f=await fixture(t,"Shared synthetic requirements",e);
  const member=await f.store.newSession({ownerId:"alice",employeeId:e,botUserId:"bob",scene:"lightweight",model:"p/m"});
  const user=await f.store.append(member.id,{role:"user",actorId:"bob",text:list(2)});
  f.task.creatorId="bob";f.task.chatSource={session:member.id,seq:user.seq!};f.task.chatSourceSeqs=[user.seq!];await f.save();
  const share={ownerId:"alice",employeeId:e,sources:[],members:[{userId:"bob",access:"use",session:member.id}]};
  await f.store.save("bot-share",e,share);
  assert.equal((await ensureTaskRequirementSet(f.store,f.root,f.task))?.items.length,2);
  await f.append(f.root,{ok:true,value:{rows:[{id:"item1"},{id:"item2"}]}});
  const checked=await f.check();assert.equal(checked.summary.counts.observed,2);assert.equal(await checked.current(),true);
  share.members[0]!.access="revoked";await f.store.save("bot-share",e,share);
  assert.equal(await checked.current(),false);assert.equal(await f.store.transaction(()=>checked.current()),false);
});
