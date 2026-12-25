import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools } from "../server/core/tools";
import { fixturePacket, fixtureReview } from "./model-text-fixture";
import { readDeliveryVersion, REVIEW_RETRY_KIND, type ReviewRetryPointer } from "../server/core/delivery-versions";

test("completion snapshots the current Bot setting once; later changes and provider fields cannot alter it", { timeout: 30000 }, async t => {
  const store = await Store.open(":memory:");
  const dir = await mkdtemp(join(tmpdir(), "delivery-attempt-policy-"));
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => { await engine.close(); await store.close(); await rm(dir, { recursive:true, force:true }); });
  const path = join(dir, "observations.txt");
  await writeFile(path, "Observed fixture: 42");
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "admin", 0, Date.now(), 0);
  await store.put("config", {model:"p/main", scenes:{lightweight:["p/main"], audit:["p/a"]},
    provider:{p:{ api:"openai-completions",baseURL:"https://unused.test",models:Object.fromEntries(["main","a"].map(k=>[k,{limit:{context:128000,output:8192}}]))}}});
  const employee = await engine.employee.for((await engine.employee.create({ name:"Review policy", cwd:dir }, "owner")).id);
  const actor = { source:"ui_control" as const, actorId:"owner" };
  const setting = (enabled:boolean) => employee.control({action:"settings",deliveryReviewEnabled:enabled}, undefined,true,undefined,actor);
  const originalExecute = employee.execute.bind(employee);
  let expected = true, count = 0, audits = 0, spoof = false;
  let mutateAtExecute: boolean | undefined;
  employee.execute = async (...args: Parameters<typeof originalExecute>) => {
    if (args[1].action === "complete") {
      count++;
      assert.equal(args[6]?.deliveryReviewEnabled, expected);
      if (mutateAtExecute !== undefined) await setting(mutateAtExecute);
      assert.equal((await employee.profile()).deliveryReviewEnabled, mutateAtExecute ?? expected, "fixture changed authoritative setting after freezing");
    }
    return originalExecute(...args);
  };
  let turns = 0;
  engine.providers.chat = async (model,_system,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene) => {
    if (scene === "delivery-review") {
      audits++;
      const packet = fixturePacket(rows.at(-1)!.text!);
      const refs = packet.receipts.filter((r:any)=>r.ok).map((r:any)=>r.ref);
      return {role:"assistant",text:fixtureReview(rows.at(-1)!.text!,{passed:true,basis:refs.length?"receipts":"answer",refs,missing:[]})};
    }
    if (++turns === 1) return {role:"assistant",calls:[{id:"read",name:"read",arguments:{path}}]};
    assert.equal(turns, 2, "unexpected execution/replay of a completed task");
    // Simulate a provider injecting host metadata. The field must be ignored.
    return {role:"assistant",model:model.selection,deliveryReviewEnabled:spoof,
      calls:[{id:"submit",name:"task_complete",arguments:{summary:"Observed 42.",evidence:"Read fixture.",deliverableRefs:[]}}]};
  };
  const run = async (enabled:boolean, nextSetting:boolean, providerValue:boolean) => {
    expected = enabled; mutateAtExecute = nextSetting; spoof = providerValue; turns = 0;
    const taskId = (await employee.execute("", {action:"add",kind:"todo",text:"Read fixture observation"})).value.id;
    await employee.update(s=>{employee.task(s,taskId).status="running"});
    employee.busy.set(taskId,{session:"",computer:false});
    await employee.run(employee.task(await employee.state(),taskId));
    const task = (await employee.findTask(taskId))!;
    assert.equal(task.status,"done",task.result || task.error);
    const rows = await store.messages(task.workSession!);
    assert.equal(rows.find(r=>r.calls?.some(c=>c.id==="submit"))?.deliveryReviewEnabled, enabled);
    assert.equal(rows.filter(r=>r.role==="tool" && r.callId==="submit").length, 1);
    return task;
  };
  // New Bot defaults off; re-enabling after the frozen off snapshot does not
  // launch a review, and disabling after the on snapshot does not interrupt it.
  assert.equal((await employee.profile()).deliveryReviewEnabled, false);
  await run(false,true,true);
  assert.equal(audits,0);
  await run(true,false,false);
  assert.equal(audits,1);
  await setting(true);
  await run(true,true,false);
  assert.equal(audits,2);
  assert.equal(count,3);

  // A crashed batch's policy remains durable; existing interrupted-tool recovery
  // writes an error receipt instead of automatically replaying completion.
  const session = await store.newSession({scene:"lightweight",model:"p/main"});
  await store.append(session.id,{role:"assistant",deliveryReviewEnabled:false,calls:[{id:"pending",name:"task_complete",arguments:{summary:"Synthetic"}}]});
  await engine.recoverPending(session.id,"restart");
  const history = await store.messages(session.id);
  assert.equal(history.find(r=>r.calls?.some(c=>c.id==="pending"))?.deliveryReviewEnabled,false);
  assert.match(history.find(r=>r.callId==="pending")?.text || "", /do NOT replay automatically/);
  assert.equal(count,3);
  assert.equal(audits,2);
});

for(const mode of ["exact","stale","interrupted","reviewed"] as const)
test("explicit retry restores fenced archive without rerunning tools: "+mode, {timeout:30000}, async t=>{
  const store = await Store.open(":memory:");
  const dir = await mkdtemp(join(tmpdir(), "delivery-retry-original-"));
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async()=>{await engine.close();await store.close();await rm(dir,{recursive:true,force:true});});
  const path = join(dir,"report.txt");
  await writeFile(path,"original archived bytes");
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
  await store.put("config",{model:"p/main",scenes:{lightweight:["p/main"],audit:["p/a"]},
    provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:Object.fromEntries(["main","a"].map(k=>[k,{limit:{context:128000,output:8192}}]))}}});
  const emp=await engine.employee.for((await engine.employee.create({name:"Retry archive",cwd:dir},"owner")).id);
  await emp.updateProfile(p => { p.deliveryReviewEnabled = true; });
  const actor={source:"ui_control" as const,actorId:"owner"};
  const taskId=(await emp.execute("",{action:"add",kind:"todo",text:"Read the fixture and report the result."})).value.id;
  let retry=false, turns=0, auditCalls=0, retryRound=0, sends=0;
  if(mode==="reviewed"){
    const original=Tools.prototype.execute;
    t.mock.method(Tools.prototype,"execute",async function(this:Tools,...args:Parameters<typeof original>){
      if(args[0].name==="bash" && args[0].arguments.command==="MOCK_TEST_NOTIFY"){
        sends++;
        return {value:{exitCode:0,stdout:"accepted=true; code=0; target=synthetic-room"}};
      }
      return original.apply(this,args);
    });
  }
  engine.providers.chat=async(_model,_system,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
    if(scene==="delivery-review"){
      auditCalls++;
      if (mode==="reviewed" && retry) {
        const packet=fixturePacket(rows.at(-1)!.text!);
        const sent=packet.receipts.find((r:any)=>r.ok && r.tool==="bash" && JSON.stringify(r.result).includes("synthetic-room"));
        assert.ok(sent,"the retry must read the original dispatch receipt");
        return {role:"assistant",text:["REVIEW\tPASS","BASIS\treceipts","REFS\t"+sent.cite,
          "FACT\tSynthetic recipient accepted the notification.\t"+sent.cite,"END"].join("\n")};
      }
      return {role:"assistant",text:"Invalid review response"};
    }
    if(retry){
      assert.equal(++turns,1,"retry must not redo work");
      return {role:"assistant",calls:[{id:"retry-"+(++retryRound),name:"task_complete",arguments:mode==="reviewed"?{
        summary:"Original summary",evidence:"Original evidence from the source.",files:[path],
        deliverableRefs:[rows.find(r=>r.role==="assistant" && r.text==="Original complete report.")!.seq!],
      }:{
        summary:"Incorrect reconstruction",evidence:"Incorrect evidence",deliverableRefs:[],files:[join(dir,"missing.txt")],
      }}]};
    }
    if(++turns===1)return {role:"assistant",calls:mode==="reviewed"
      ? [{id:"notify",name:"bash",arguments:{command:"MOCK_TEST_NOTIFY"}},{id:"read",name:"read",arguments:{path}}] : [{id:"read",name:"read",arguments:{path}}]};
    if(turns===2)return {role:"assistant",model:_model.selection,text:"Original complete report.",calls:[{id:"progress",name:"task_progress",arguments:{message:"Draft ready"}}]};
    assert.equal(turns,3);
    const reportRef=rows.find(r=>r.role==="assistant" && r.text==="Original complete report.")!.seq;
    assert.ok(reportRef);
    return {role:"assistant",calls:[{id:"submit",name:"task_complete",arguments:{
      summary:"Original summary",evidence:"Original evidence from the source.",files:[path],deliverableRefs:[reportRef],
    }}]};
  };
  const run=async()=>{
    await emp.update(s=>{emp.task(s,taskId).status="running"});
    emp.busy.set(taskId,{session:"",computer:false});
    await emp.run(emp.task(await emp.state(),taskId));
    return (await emp.findTask(taskId))!;
  };
  const held=await run();
  assert.equal(held.status,"waiting",JSON.stringify({error:held.error,result:held.result}));
  const prior=held.deliveryVersions!.at(-1)!;
  assert.equal(prior.status,"unavailable");
  assert.ok(held.unverifiedDraftVersion);
  assert.ok(auditCalls>0);
  const reviewCount=auditCalls;
  if (mode!=="reviewed") await writeFile(path,"changed workspace bytes");
  await emp.control({action:"settings",deliveryReviewEnabled:mode==="reviewed"},undefined,true,undefined,actor);
  const control=await emp.control({action:"answer",id:taskId,text:"重试复核"},undefined,true,undefined,actor);
  assert.equal((await emp.findTask(taskId))!.status,"queued",JSON.stringify(control));
  assert.equal((await emp.findTask(taskId))!.unverifiedDraftVersion,undefined);
  const pointer=await store.object<ReviewRetryPointer>(REVIEW_RETRY_KIND,taskId);
  assert.ok(pointer?.fence,"retry must bind the original archive");
  if(mode==="stale")
    await store.append(pointer.session,{role:"tool",name:"read",text:"New conflicting observation"});
  if(mode==="interrupted")
    await store.save(REVIEW_RETRY_KIND,taskId,{...pointer,claim:"crashed-attempt"});
  retry=true;turns=0;
  let done=await run();
  if(mode==="stale" || mode==="interrupted"){
    assert.equal(done.status,"waiting","stale or interrupted archive cannot accept replacement report");
    assert.ok(done.reviewHold?.versionId===prior.id);
    assert.equal(auditCalls,reviewCount);
    assert.equal(done.deliveryReviewStatus,undefined);
    assert.ok(await store.object(REVIEW_RETRY_KIND,taskId),"failed claim cannot be silently replaced");
    assert.equal(done.deliveryVersions!.find(v=>v.id===prior.id)!.status,"unavailable");
    if(mode==="stale")return;
    // Explicit user retry may rebind an interrupted but unchanged proposal.
    await emp.control({action:"answer",id:taskId,text:"重试复核"},undefined,true,undefined,actor);
    const rebound=await store.object<ReviewRetryPointer>(REVIEW_RETRY_KIND,taskId);
    assert.ok(rebound?.fence);
    assert.equal(rebound.claim,undefined);
    turns=0;
    done=await run();
  }
  assert.equal(done.status,"done",JSON.stringify({error:done.error,result:done.result,logs:(await store.messages(done.workSession!)).slice(-4).map(r=>r.text)}));
  assert.equal(auditCalls,reviewCount+(mode==="reviewed"?1:0));
  assert.equal(done.deliveryReviewStatus,mode==="reviewed"?undefined:"skipped_by_setting");
  assert.equal(done.summary,"Original summary");
  assert.match(done.deliverable || "",/Original complete report/);
  assert.match(done.completion || "",/Original evidence/);
  assert.equal(done.deliveryVersions!.find(v=>v.id===prior.id)!.status,mode==="reviewed"?"final":"unavailable");
  const oldDraft=await readDeliveryVersion(store,emp.employeeId,done,prior.id);
  assert.ok(oldDraft && "text" in oldDraft && oldDraft.text.includes("Original complete report."));
  const oldFile=await readDeliveryVersion(store,emp.employeeId,done,prior.id,"0");
  assert.ok(oldFile?.download);
  assert.equal(oldFile.download.source.size,Buffer.byteLength("original archived bytes"));
  const attachment=done.deliverableFiles![0];
  assert.equal(attachment.name,"report.txt");
  assert.equal((await store.files.read(attachment.path!,"owner")).toString(),"original archived bytes");
  const log=await store.messages(done.workSession!);
  assert.equal(log.filter(r=>r.name==="read"&&r.role==="tool").length,1);
  if(mode==="reviewed"){
    assert.equal(sends,1,"audit-only retry never replays the synthetic send");
    assert.equal(log.filter(r=>r.name==="bash"&&r.callId==="notify"&&r.role==="tool").length,1);
  }
  assert.equal(log.filter(r=>r.callId?.startsWith("retry-")&&r.role==="tool").length,mode==="interrupted"?2:1);
  if (mode!=="reviewed") assert.equal(await store.object(REVIEW_RETRY_KIND,taskId),undefined,"settled off-policy attempt consumes its claim atomically");
});
