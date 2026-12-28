import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Store,type Message} from "../server/core/store";
import {Engine} from "../server/core/engine";
import {Catalog} from "../server/core/catalog";
import {Subscriptions} from "../server/core/subscriptions";
import {Chrome} from "../server/core/chrome";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {readHostProofSummary,readDeliveryVersion,deliveryProofSlice} from "../server/core/delivery-versions";
import {workerOwner} from "./worker-fixture";
import {SOURCE_QUESTIONS_PROMPT,SOURCE_QUESTIONS_URLS} from "./source-question-fixture";
import {ensureTaskRequirementSet} from "../server/core/task-requirements";

async function fixture(){
  const store=await Store.open(":memory:");
  const engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;
  await workerOwner(store,"owner");
  await store.put("config",{model:"p/main",scenes:{lightweight:["p/main"],planner:["p/main"],verifier:["p/main"],computer:["p/main"],audit:["p/forbidden"],audit_backup:["p/forbidden"]},
    provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{main:{modalities:{input:["text","image"]},limit:{context:128000,output:8192}},forbidden:{modalities:{input:["text"]},limit:{context:128000,output:8192}}}}}});
  const employee=await engine.employee.for((await engine.employee.create({name:"Host fixture"},"owner")).id);
  await employee.chat("owner");
  const cwd=await mkdtemp(join(tmpdir(),"vega-host-fixture-"));
  const add=async(text:string)=>{
    const out=await employee.execute("",{action:"add",kind:"todo",text,cwd,workKind:"general"},undefined,undefined,[],undefined,{origin:"ui",actorId:"owner",auditSource:"ui_control"});
    return employee.task(await employee.state(),out.value.id);
  };
  const run=async(taskId:string)=>{
    await employee.update(s=>{employee.task(s,taskId).status="running";});
    const t=employee.task(await employee.state(),taskId);
    employee.busy.set(t.id,{computer:false,session:""});
    await employee.run(t);
    return employee.task(await employee.state(),taskId);
  };
  const close=async()=>{await engine.close();await store.close();await rm(cwd,{recursive:true,force:true});};
  return {store,engine,employee,cwd,add,run,close};
}
const call=(id:string,name:string,args:Record<string,unknown>)=>({role:"assistant" as const,text:"",calls:[{id,name,arguments:args}]});

for(const mode of ["off","strict","auto"] as const)test("real worker completes without an independent audit under legacy "+mode,{timeout:30000},async()=>{
  const f=await fixture();let calls=0;
  try{
    await f.employee.updateProfile(p=>{p.deliveryReviewMode=mode;p.deliveryReviewEnabled=mode!=="off";p.experimentalCausalChain=true;});
    f.engine.providers.chat=async(model,_system,_rows,_defs,_signal,_emit,_key,cache,_defer,_scope,scene)=>{
      assert.notEqual(model.selection,"p/forbidden");assert(!/delivery-(?:review|preview)|^audit:/.test(scene||""));
      assert(!String(cache).startsWith("audit"));
      calls++;
      return call("done","task_complete",{summary:"普通问题已说明",evidence:"依据已有明确知识解释",deliverableRefs:[]});
    };
    const task=await f.add("说明为什么天空看起来是蓝色");
    const done=await f.run(task.id);
    assert.equal(done.status,"done",done.waiting||done.result);
    assert.equal(calls,1);
    assert.equal(done.deliveryReviewStatus,"host_checked");
    assert.equal(done.hostAcceptance?.semantic,"not_performed");
    assert.equal(done.hostAcceptance?.scope,"unknown");
    const v=done.deliveryVersions!.at(-1)!;
    assert.equal(v.status,"host_checked");
    assert.equal((await readHostProofSummary(f.store,f.employee.employeeId,done,v.id,"owner"))?.acceptance.digest,done.hostAcceptance?.digest);
  }finally{await f.close();}
});

for(const count of [10,15])test("authenticated fixed fifteen-object requirement uses a real read and never silently completes "+count,{timeout:30000},async()=>{
  const f=await fixture();let calls=0;
  try{
    const path=join(f.cwd,"records.json");
    await writeFile(path,JSON.stringify({rows:Array.from({length:count},(_,i)=>({id:"item"+(i+1)}))}));
    const text="请逐项核查以下15个对象：\n"+Array.from({length:15},(_,i)=>(i+1)+". item"+(i+1)).join("\n");
    const job=await f.add(text);
    f.engine.providers.chat=async(model,_system,_rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      assert.notEqual(model.selection,"p/forbidden");assert(!/delivery-(?:review|preview)/.test(scene||""));
      if(++calls===1){
        const visible = _system + "\n" + JSON.stringify(_rows);
        assert.match(visible,/宿主固定验收范围/);
        assert.match(visible,/item15/, "the fixed denominator reaches the main model before its first source read");
        return call("one-real-read","read",{path});
      }
      assert.equal(calls,2);
      return call("done","task_complete",{summary:"记录已读取",evidence:"实际读取当前数据文件，按记录核查",deliverableRefs:[]});
    };
    const task=await f.run(job.id);
    assert.equal(calls,2,task.waiting||task.result);
    assert.equal(task.hostAcceptance?.requiredCount,15,task.waiting||task.result);
    assert.equal(task.hostAcceptance?.counts.observed,count);
    assert.equal(task.hostAcceptance?.semantic,"not_performed");
    if(count===15){assert.equal(task.status,"done");assert.equal(task.deliveryReviewStatus,"host_checked");}
    else{
      assert.equal(task.status,"waiting",task.waiting);assert(task.unverifiedDraftVersion);
      assert.equal(task.hostAcceptance?.counts.pending,5);
      assert.equal(task.hostAcceptance?.kind,"host_partial");
      const version=task.deliveryVersions!.at(-1)!;
      assert.equal(version.status,"partial");
      await assert.rejects(f.employee.control({action:"accept_unverified_draft",id:task.id,text:task.unverifiedDraftVersion},undefined,false,undefined,{source:"ui_control",actorId:"not-owner"}));
      const accepted=await f.employee.control({action:"accept_unverified_draft",id:task.id,text:task.unverifiedDraftVersion},undefined,false,undefined,{source:"ui_control",actorId:"owner"});
      assert.equal(accepted.status,"done");
      const done=await f.employee.findTask(task.id);
      assert.equal(done?.deliveryReviewStatus,"host_partial");
      assert.equal(done?.deliveryVersions?.at(-1)?.status,"host_partial");
      assert.equal(done?.hostAcceptance?.counts.pending,5);assert.equal(calls,2);
    }
  }finally{await f.close();}
});

test("boot retires an actual pending legacy author receipt without a hidden reviewer, success or replay",{timeout:30000},async()=>{
  const f=await fixture();
  try{
    const job=await f.add("旧任务草稿");
    const s=await f.store.newSession({employeeId:f.employee.employeeId,taskId:job.id,ownerId:"owner",scene:"lightweight",asyncCoordinator:true,model:"p/main"});
    const author=await f.store.append(s.id,{role:"assistant",text:"已经保存原稿",deliveryReviewEnabled:true,deliveryReviewMode:"auto",
      calls:[{id:"old-complete",name:"task_complete",arguments:{summary:"原稿",evidence:"旧证据",deliverableRefs:[]}}]});
    const binding=await f.store.captureAdaptiveReviewCall(s.id,author.seq!,"old-complete");
    assert(binding);
    const {saveDeliveryVersion,readDeliveryVersion}=await import("../server/core/delivery-versions");
    const {ADAPTIVE_REVIEW_KIND,frozenProposalHash}=await import("../server/core/adaptive-delivery-review");
    const {UNVERIFIED_DRAFT_KIND}=await import("../server/core/partial-delivery");
    let versionId="";
    // Bypass the new writer's migration only to simulate data committed by
    // an old server before reboot. No mock migration/receipt path.
    await f.store.transaction(async()=>{
      const t=structuredClone(job);t.workSession=s.id;t.status="review_paused";t.deliveryReviewStatus="pending_review";
      const saved=await saveDeliveryVersion(f.store,f.employee.employeeId,t,"原稿不应丢失","reviewing",undefined,"原稿不应丢失",undefined,false,undefined,undefined,"owner");
      assert(saved);versionId=saved.version.id;
      const pending={id:"legacy-job",ownerId:"owner",employeeId:f.employee.employeeId,taskId:t.id,sessionId:s.id,revision:0,cycle:0,
        versionId,fence:"old-fence",authorCall:binding,proposal:{summary:"原稿",body:"原稿不应丢失",evidence:"旧证据",files:[],waived:[]},
        rendered:"原稿",summary:"原稿",completion:"旧证据",deliverable:"原稿不应丢失",refs:[],proposalHash:""};
      pending.proposalHash=frozenProposalHash(pending);
      t.pendingDeliveryReview={id:pending.id,ownerId:"owner",versionId,sessionId:s.id,revision:0,cycle:0,lease:{token:"legacy-lease",until:Date.now()+50000}};
      t.unverifiedDraftVersion="old-unverified";
      t.reviewHold={session:s.id,revision:0,refs:[],versionId};
      await f.store.save(ADAPTIVE_REVIEW_KIND,t.id,pending);
      await f.store.save(UNVERIFIED_DRAFT_KIND,t.id,{version:"old-unverified",fence:"old-fence",taskId:t.id,employeeId:f.employee.employeeId,
        ownerId:"owner",reason:"待复核",summary:"原稿",completion:"旧证据",deliverable:"原稿不应丢失",refs:[],caveats:[],files:[],fileDigests:[],cleanupDirs:[]});
      assert(await f.store.ensureAdaptiveReviewReceipt(s.id,pending.id,binding));
      await f.store.putEmployeeTask(f.employee.employeeId,t.id,true,t.createdAt,JSON.stringify(t));
    });
    assert((await f.employee.findTask(job.id))?.pendingDeliveryReview);
    let calls=0;f.engine.providers.chat=async()=>{calls++;throw Error("must never run an old audit or replay the author");};
    await f.employee.start();
    const t=await f.employee.findTask(job.id);
    assert(t);
    assert.equal(t.status,"waiting");assert.equal(t.deliveryReviewStatus,"review_unavailable");assert(t.deliveryReviewReason?.includes("retired_independent_review"));
    assert(!t.pendingDeliveryReview&&!t.unverifiedDraftVersion&&!t.completion);assert.equal(calls,0);
    const old=await readDeliveryVersion(f.store,f.employee.employeeId,t,versionId);
    assert(old&&"text" in old&&old.text.includes("原稿不应丢失"));
    const rows=await f.store.messages(s.id);
    assert.equal(rows.filter(r=>r.name==="task_complete").length,1);
    assert.equal(JSON.parse(rows.find(r=>r.name==="task_complete")!.text!).code,"delivery_review_retired");
    assert.equal(await f.store.object(ADAPTIVE_REVIEW_KIND,t.id),undefined);
    await assert.rejects(f.employee.control({action:"accept_unverified_draft",id:t.id,text:"old-unverified"},undefined,false,undefined,{source:"ui_control",actorId:"owner"}));
    const chat=await f.employee.chat("owner");assert(!(await f.store.messages(chat.id)).some(row=>row.delivery&&row.conclusion==="success"));
  }finally{await f.close();}
});


test("real worker and chat taskLink: a newer same-name upload cannot inherit old complete file observations", {timeout:30000},async()=>{
  const f=await fixture();
  try{
    const {storeAttachments}=await import("../server/core/attachments");
    const {Tools}=await import("../server/core/tools");
    const chat=await f.employee.chat("owner");
    const rows=(n:number)=>Array.from({length:n},(_,i)=>({id:"item"+(i+1)}));
    const upload=async(name:string,value:unknown)=>(await storeAttachments(f.store,chat.id,{files:[{
      name,mime:"application/json",data:Buffer.from(JSON.stringify(value)).toString("base64")
    }]},"owner")).files[0];
    const old=await upload("records.json",rows(15)),other=await upload("unchanged.json",[{id:"item16"}]),next=await upload("records.json",rows(10));
    const enumeration=Array.from({length:16},(_,i)=>(i+1)+". item"+(i+1)).join("\n");
    const goal="请逐项核查以下16个对象：\n"+enumeration;
    const task=await f.add(goal);
    const initial=await f.store.append(chat.id,{role:"user",actorId:"owner",text:goal,files:[old,other]});
    await f.employee.updateTask(task.id,t=>{t.attachments={images:[],files:[old,other]};t.chatSource={session:chat.id,seq:initial.seq!};});
    let calls=0;
    f.engine.providers.chat=async(model,_system,_rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      assert.notEqual(model.selection,"p/forbidden");
      assert(!/delivery-(?:review|preview)/.test(scene||""));
      switch(++calls){
        case 1:return call("old-read","read",{path:old.url});
        case 2:return call("unchanged-read","read",{path:other.url});
        case 3:return call("hold","task_ask_user",{question:"请确认是否需要更换数据文件。"});
        default:throw Error("unexpected initial worker call");
      }
    };
    const waiting=await f.run(task.id);
    assert.equal(waiting.status,"waiting",waiting.waiting||waiting.result);
    const root=waiting.workSession!;
    const supplement="本次改为核查以下16个对象：\n"+enumeration;
    const input=await f.store.append(chat.id,{role:"user",actorId:"owner",text:supplement,files:[next],topicTaskId:task.id});
    const config=await f.engine.config(),tools=await Tools.create(f.engine,chat,config,new AbortController().signal,()=>{});
    try{
      const model=await f.engine.catalog.resolve(config,"p/main");
      const out=await tools.execute({id:"actual-resume",name:"employee_task_manage",arguments:{taskId:task.id,request:{command:"resume",supplement}}},model);
      assert.equal(out.value.ok,true);
    }finally{await tools.close();}
    const revised=(await f.employee.findTask(task.id))!;
    assert.equal(revised.chatSource?.seq,input.seq);
    assert.equal(revised.attachments?.files.length,3);
    assert.equal(revised.revision,(waiting.revision||0)+1);
    calls=0;
    f.engine.providers.chat=async(model,_system,_rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      assert.notEqual(model.selection,"p/forbidden");
      assert(!/delivery-(?:review|preview)/.test(scene||""));
      switch(++calls){
        case 1:return call("late-old-read","read",{path:old.path});
        case 2:return call("new-read","read",{path:next.url});
        case 3:return call("done","task_complete",{summary:"新文件中实际找到十项，需说明遗漏",evidence:"核对新文件及保留的独立来源",deliverableRefs:[]});
        default:throw Error("unexpected resumed worker call");
      }
    };
    const partial=await f.run(task.id);
    assert.equal(partial.workSession,root,"prove in-place revision, not a new execution frame");
    assert.equal(partial.status,"waiting",partial.waiting||partial.result);
    assert.equal(calls,3);
    assert.equal(partial.hostAcceptance?.requiredCount,16);
    assert.equal(partial.hostAcceptance?.counts.observed,11,JSON.stringify(partial.hostAcceptance));
    assert.equal(partial.hostAcceptance?.counts.pending,5);
    assert.equal(partial.hostAcceptance?.semantic,"not_performed");
    assert.equal(partial.hostAcceptance?.kind,"host_partial");
    assert(partial.unverifiedDraftVersion);
  }finally{await f.close();}
});

// Real task execution (not a simulated provider review or a hand-authored
// causal graph) must still produce only ordinary worker model calls.
test("actual worker writes a version-bound causal index without independent model requests",{timeout:30000},async()=>{
  const f=await fixture();let calls=0;
  try{
    const path=join(f.cwd,"causal.txt");
    const job=await f.add("请在本地工作区写入一行样本文字，再读取核对。");
    f.engine.providers.chat=async(model,_system,_rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      assert.notEqual(model.selection,"p/forbidden");assert(!/delivery-(?:review|preview)|^audit:/.test(scene||""));
      switch(++calls){
        case 1:return call("write","write",{path,content:"synthetic causal sample"});
        case 2:return call("read","read",{path});
        case 3:return call("done","task_complete",{summary:"已写入样本并读取核对",evidence:"实际执行本地文件写入、读取",deliverableRefs:[]});
        default:throw Error("unexpected extra model call");
      }
    };
    const task=await f.run(job.id);
    assert.equal(task.status,"done",task.waiting||task.result);assert.equal(calls,3);
    const v=task.deliveryVersions!.at(-1)!;
    const selected=await readDeliveryVersion(f.store,f.employee.employeeId,task,v.id);
    assert.ok(selected&&"text" in selected&&selected.hostCausalIndex);
    const graph=selected.hostCausalIndex;
    const writer=graph.events.find(e=>e.label==="写入文件"),reader=graph.events.find(e=>e.relation==="read_after_write");
    assert.ok(writer&&reader,JSON.stringify(graph));assert.deepEqual(reader.after,{id:writer.id});
    assert.equal(task.hostAcceptance?.semantic,"not_performed");assert.equal(graph.omitted,0);
    assert.ok(!JSON.stringify(graph).includes(f.cwd));
  }finally{await f.close();}
});


// Anonymous equivalent of an ordinary five-topic research dispatch. The
// actual user only requested a refreshed query; the Bot's expanded list is
// useful registered scope, not a fabricated complete user denominator.
test("real ordinary five-topic dispatch, read and complete: dual coverage without extra tool or model turns",{timeout:30000},async()=>{
  const f=await fixture();let calls=0;
  try{
    const path=join(f.cwd,"catalog.txt");
    const excerpts=["套餐价格：8元/月，基础档，促销至月底。","产品目录包括型号「甲」「乙」。","节能档支持型号「乙」。","官方未公开额度窗口。","排队说明页面支持缩放。"];
    await writeFile(path,excerpts.join("\n"));
    const assigned="重新调查服务资料。\n\n要查清：\n1. 套餐：月付价格和促销\n2. 产品目录：型号列表\n3. 节能档：支持型号\n4. 额度窗口\n5. 排队说明\n\n保留出处和原文。";
    // Host stores a genuine, short original request; the expanded task text
    // is model-authored. Do not manufacture user authority from that text.
    const chat=await f.employee.chat("owner");
    const request=await f.store.append(chat.id,{role:"user",actorId:"owner",text:"重新查询"});
    const created=await f.employee.execute("",{action:"add",kind:"todo",text:assigned,cwd:f.cwd,workKind:"general"},undefined,undefined,[],undefined,{origin:"model_chat",actorId:"owner",auditSource:"model_chat"});
    assert.ok(created.value.id);
    await f.employee.updateTask(created.value.id,t=>{t.chatSource={session:chat.id,seq:request.seq!};});
    const job=(await f.employee.findTask(created.value.id))!;
    const {ensureTaskRequirementSet}=await import("../server/core/task-requirements");
    f.engine.providers.chat=async(model,_system,_rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      assert.notEqual(model.selection,"p/forbidden");assert(!/delivery-(?:review|preview)|^audit:/.test(scene||""));
      if(++calls===1)return call("catalog-read","read",{path});
      assert.equal(calls,2,"no extra coverage planning/review/registration turn");
      const task=(await f.employee.findTask(job.id))!,root=await f.store.session(task.workSession!);
      const set=await ensureTaskRequirementSet(f.store,root,task);
      assert.equal(set?.scope,"registered");assert.equal(set?.items.length,5);
      const row=(await f.store.messages(root.id)).find(m=>m.name==="read"&&m.role==="tool")!;
      assert.ok(row.text?.includes(excerpts[0]!));const ref="main#"+row.seq;
      const report="# 服务资料调查\n\n"+excerpts[0]+"\n\n目录与节能档实际读取了各自对应的说明，报告只说明本次所读来源的范围，不推断其他网站或后续变化。\n\n"+excerpts[3]+"\n\n关于排队，仅取得普通页面控件说明，并不能证明等待时间或限流规则，因此明确保留未确认项。\n\n所列已调查内容来自本次实际原始记录。不能把任何未公开信息推为不存在，不能把界面操作结果当成服务业务结果，也不能将所读资料的历史状态解释为未来承诺。\n\n本次报告没有通过页面控制功能获得排队业务数据。后续若需要判断服务选择，可结合正式说明与适用条件，区分价格变化和未披露额度给决策带来的限制。当前记录只覆盖已登记事项的所读结果，不宣称已查遍所有页面，也不暗示所有服务性能已经通过测试。";
      return {...call("done","task_complete",{summary:"查得前三项，额度窗口未公布，排队说明仍未确认。",evidence:"实际读取服务资料。",
        coverage:[...set!.items.map((item,i)=>({id:item.id,ref,evidence:excerpts[i],outcome:i===3?"not_disclosed":"observed"})),
          {id:set!.items[4].id,ref,evidence:"伪造不存在的排队结果",outcome:"observed"}]}),model:model.selection,text:report};
    };
    const done=await f.run(job.id);
    assert.equal(done.status,"done",done.waiting||done.result);assert.equal(calls,2);
    const acceptance=done.hostAcceptance;assert.ok(acceptance);
    assert.equal(acceptance.scope,"registered");assert.equal(acceptance.requiredCount,5);
    assert.ok(acceptance.coverage);assert.equal(acceptance.coverage.denominator,5);
    assert.equal(acceptance.coverage.programVerifiedCount,0);
    assert.equal(acceptance.coverage.evidenceCount,0,"open-topic quotations are not mechanically verified results");
    assert.equal(acceptance.coverage.sourceAssociationCount,5,"all five genuine explicit native references, including a page-control candidate, are only source associations");
    assert.equal(acceptance.coverage.toolOutputAssociationCount,0);
    assert.equal(acceptance.coverage.notDisclosedCount,1);assert.equal(acceptance.counts.not_disclosed,1);
    assert.ok(acceptance.coverage.issues?.items.some(x=>x.reason==="source_not_disclosed"));
    assert.equal(acceptance.counts.condition_met,0);
    assert.ok(acceptance.facts.filter(f=>f.requirementId).every(f=>f.requirementSource==="model_registered"));
    assert.equal(acceptance.counts.condition_met,0);assert.equal(acceptance.semantic,"not_performed");
    const saved=done.deliveryVersions!.at(-1)!;
    const detail=await readDeliveryVersion(f.store,f.employee.employeeId,done,saved.id);
    assert.ok(detail&&"hostAcceptance" in detail);assert.deepEqual(detail.hostAcceptance?.coverage,acceptance.coverage);
    const itemFacts=acceptance.facts.filter(f=>f.requirementId);
    const sources=detail.hostRequirementSources;assert.ok(sources);
    const price=sources.find(x=>x.factId===itemFacts[0]!.id),catalog=sources.find(x=>x.factId===itemFacts[1]!.id);
    assert.equal(price?.evidenceText,excerpts[0],"public proof shows the exact already-published source statement");
    assert.equal(price?.label,"读取文件");
    assert.equal(catalog?.hasExcerpt,true);assert.equal(catalog?.evidenceText,undefined,"private source text must not be projected to report viewers");
    assert.ok(!JSON.stringify(sources).includes(excerpts[1]));
    const unresolved=sources.find(x=>x.factId===itemFacts[4]!.id);
    assert.equal(unresolved?.citationState,"native_observation","an exact page-control quotation is an actual associated source, not proof of the queue's substantive result");
    assert.equal(acceptance.coverage.evidenceCount,0,"even an explicitly associated control does not count as effective mechanical coverage");
    assert.ok(!unresolved?.evidenceText,"unpublished raw text is not projected automatically");
    const ref=itemFacts[1]!.proofRef!;
    const privatePage=await deliveryProofSlice(f.store,f.employee.employeeId,done,saved.id,ref,0,"owner",async()=>true);
    assert.ok(privatePage&&"result" in privatePage);
    assert.equal(privatePage.requirementExcerpts?.find(x=>x.factId===itemFacts[1]!.id)?.text,excerpts[1]);
    assert.notEqual(privatePage.requirementExcerpts?.find(x=>x.factId===itemFacts[4]!.id)?.text,"伪造不存在的排队结果","never preserve a fabricated quote as actual source data");
    assert.equal(await deliveryProofSlice(f.store,f.employee.employeeId,done,saved.id,ref,0,"other",async()=>true),undefined);
    const {Redactor}=await import("../server/core/util");
    const lateSecret=new Redactor();lateSecret.add(excerpts[1]!);
    const redacted=await deliveryProofSlice(f.store,f.employee.employeeId,done,saved.id,ref,0,"owner",async()=>true,lateSecret);
    assert.ok(!redacted||!("result" in redacted),"a newly recognized private value must not be disclosed via a saved locator");

    const frozen=await readHostProofSummary(f.store,f.employee.employeeId,done,saved.id,"owner");
    assert.ok(frozen?.requirementExcerpts?.length===5);
    assert.ok(!JSON.stringify(frozen.requirementExcerpts).includes(excerpts[1]),"saved locators never duplicate source text");
    const rows=await f.store.messages(done.workSession!);
    assert.equal(rows.filter(r=>r.role==="tool"&&r.name==="task_brief").length,0);
    assert.equal(rows.filter(r=>r.role==="tool"&&r.name==="read").length,1);
  }finally{await f.close();}
});


test("actual causal self-written then read content cannot become independent topical result evidence",{timeout:30000},async()=>{
  const f=await fixture();let calls=0;
  try{
    const path=join(f.cwd,"model-generated.txt"), fabricated="价格：每月99元。";
    const task=await f.add("请核查以下内容：\n1. 服务价格说明\n2. 排队说明");
    const {ensureTaskRequirementSet}=await import("../server/core/task-requirements");
    f.engine.providers.chat=async(model,_system,_rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      assert.notEqual(model.selection,"p/forbidden");assert(!/delivery-(?:review|preview)|^audit:/.test(scene||""));
      switch(++calls){
        case 1:return call("fake-write","write",{path,content:fabricated});
        case 2:return call("fake-read","read",{path});
        case 3:{
          const live=(await f.employee.findTask(task.id))!,root=await f.store.session(live.workSession!);
          const set=await ensureTaskRequirementSet(f.store,root,live);assert.equal(set?.items.length,2);
          const r=(await f.store.messages(root.id)).find(m=>m.role==="tool"&&m.name==="read")!;
          return call("done","task_complete",{summary:"没有独立来源确认，不能据自制样本下结论。",evidence:"仅写入并读回示例。",deliverableRefs:[],
            coverage:[{id:set!.items[0]!.id,ref:"main#"+r.seq,evidence:fabricated,outcome:"observed"}]});
        }
        default:throw Error("must not introduce a new semantic audit round");
      }
    };
    const done=await f.run(task.id);assert.equal(done.status,"done",done.waiting||done.result);assert.equal(calls,3);
    assert.equal(done.hostAcceptance?.coverage?.evidenceCount,0);assert.equal(done.hostAcceptance?.coverage?.programVerifiedCount,0);
    assert.ok(done.hostAcceptance?.coverage?.issues?.items.some(i=>i.reason==="self_produced"));
    const detail=await readDeliveryVersion(f.store,f.employee.employeeId,done,done.deliveryVersions!.at(-1)!.id);
    assert.ok(detail&&"hostCausalIndex" in detail&&detail.hostCausalIndex?.events.some(e=>e.relation==="read_after_write"));
  }finally{await f.close();}
});

test("real summary-only report records authored statements and exact citations without another model turn", {timeout:30000}, async()=>{
  const f=await fixture();let calls=0;
  try{
    const path=join(f.cwd,"public-page-fixture.txt");
    const price="Pricing: Basic $8/month; $80/year.",models="Model | Multiplier: Example Flash 0.6×";
    await writeFile(path,price+"\n"+models+"\nNavigation: adjust zoom and open help.");
    const job=await f.add("请调查以下3项：\n1. 套餐价格及月付年付\n2. 模型目录与倍率\n3. 排队说明和等待时长");
    const {ensureTaskRequirementSet}=await import("../server/core/task-requirements");
    const claims=["基础档月付8美元、年付80美元","示例Flash倍率0.6×","等待时长暂未确认"];
    const summary="| 项目 | 报告结论 | 原文 |\n|---|---|---|\n| 套餐 | "+claims[0]+" | "+price+" |\n| 模型 | "+claims[1]+" | 见原始目录 |\n| 排队 | "+claims[2]+" | 未确认 |";
    f.engine.providers.chat=async(model,_system,_rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      assert.notEqual(model.selection,"p/forbidden");assert(!/delivery-(?:review|preview)|^audit:/.test(scene||""));
      if(++calls===1)return call("read-source","read",{path});
      assert.equal(calls,2);
      const live=(await f.employee.findTask(job.id))!,root=await f.store.session(live.workSession!);
      const set=await ensureTaskRequirementSet(f.store,root,live);assert.equal(set?.items.length,3);
      const read=(await f.store.messages(root.id)).find(r=>r.role==="tool"&&r.name==="read")!;
      const ref="main#"+read.seq;
      return {...call("done","task_complete",{summary,evidence:"实际读取页面资料，排队尚未确认。",deliverableRefs:[],
        coverage:[{id:set!.items[0].id,claim:claims[0],ref,evidence:price},{id:set!.items[1].id,claim:claims[1],ref,evidence:models},
          {id:set!.items[2].id,claim:claims[2]}]}),model:model.selection};
    };
    const t=await f.run(job.id);assert.equal(t.status,"done",t.waiting||t.result);assert.equal(calls,2);
    const saved=t.deliveryVersions!.at(-1)!,detail=await readDeliveryVersion(f.store,f.employee.employeeId,t,saved.id);
    assert.ok(detail&&"text" in detail&&detail.hostAcceptance);assert.equal(detail.body,"");
    assert.equal(detail.hostAcceptance.coverage?.evidenceCount,0);
    assert.equal(detail.hostAcceptance.coverage?.programVerifiedCount,0);
    assert.equal(detail.hostAcceptance.coverage?.sourceAssociationCount,2);
    const facts=detail.hostAcceptance.facts.filter(f=>f.requirementId),map=new Map((detail.hostRequirementClaims||[]).map(c=>[c.factId,c]));
    assert.deepEqual(facts.map(f=>map.get(f.id)?.text),claims);
    assert.deepEqual(facts.map(f=>map.get(f.id)?.citationState),["native_observation","native_observation","unlinked"]);
    assert.equal(detail.hostRequirementSources?.find(s=>s.factId===facts[0].id)?.evidenceText,price,"the full exact public source sentence in the summary-only report");
    assert.equal(detail.hostRequirementSources?.find(s=>s.factId===facts[1].id)?.evidenceText,undefined);
    assert.equal(detail.hostRequirementSources?.find(s=>s.factId===facts[2].id),undefined);
    assert.equal((await f.store.messages(t.workSession!)).filter(m=>m.role==="tool"&&m.name==="read").length,1);
    assert.equal((await f.store.messages(t.workSession!)).filter(m=>m.role==="tool"&&m.name==="task_brief").length,0);
  }finally{await f.close();}
});

test("real direct UI add of identical benchmark questions registers scope without any additional model round or mandatory final coverage submission", {timeout:30000},async()=>{
  const f=await fixture();
  const systems=new Set<string>(),schemas=new Set<string>();
  try{
    for(const submit of [false,true]){
      const job=await f.add(SOURCE_QUESTIONS_PROMPT);let rounds=0;
      const claims=["连接关闭行为尚未确认。","缓存失效范围尚未确认。","环异常与剩余节点尚未确认。"];
      const summary=claims.join("\n");
      f.engine.providers.chat=async(model,system,rows,defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
        assert.notEqual(model.selection,"p/forbidden");assert(!/delivery-(?:review|preview)|^audit:/.test(scene||""));
        assert.equal(++rounds,1,"no classification, formal registration, review or retry round");
        systems.add(system);schemas.add(JSON.stringify(defs));
        const prompt=rows.map(r=>r.text||"").join("\n");
        assert.match(prompt,/宿主固定验收范围/);
        assert.match(prompt,/同一回执可供多个结论/);
        const live=(await f.employee.findTask(job.id))!,root=await f.store.session(live.workSession!);
        const set=(await ensureTaskRequirementSet(f.store,root,live))!;
        assert.equal(set.scope,"registered");assert.equal(set.items.length,3);
        assert.deepEqual(set.items.map(i=>i.topicSourceUrl),SOURCE_QUESTIONS_URLS);
        assert(set.items.every(i=>i.requirementSource==="user_explicit"));
        assert(set.items.every(i=>prompt.includes(i.id)));
        // Scripted model deliberately does not claim to have visited the external
        // sources; this regression measures closure, not answer truth.
        return call("done","task_complete",{summary,evidence:"外部页面未实测，本次三项均未确认。",caveats:["未获得原始外部网页证据。"],deliverableRefs:[],
          ...(submit&&{coverage:set.items.map((i,n)=>({id:i.id,claim:claims[n]}))})});
      };
      const done=await f.run(job.id);
      assert.equal(rounds,1);assert.equal(done.status,"done",done.waiting||done.result);
      const acceptance=done.hostAcceptance!;
      assert.equal(acceptance.scope,"registered");assert.equal(acceptance.requiredCount,3);
      assert.equal(acceptance.coverage?.denominator,3);
      assert.equal(acceptance.coverage?.sourceAssociationCount,0);assert.equal(acceptance.coverage?.programVerifiedCount,0);
      assert.equal(acceptance.semantic,"not_performed");
      const detail=await readDeliveryVersion(f.store,f.employee.employeeId,done,done.deliveryVersions!.at(-1)!.id);
      assert.ok(detail&&"text" in detail);
      assert.equal(detail.hostRequirementClaims?.length||0,submit?3:0);
      assert.equal(detail.hostRequirementSources?.length||0,0);
      assert.equal((await f.store.messages(done.workSession!)).filter(r=>r.role==="tool"&&r.name==="task_brief").length,0);
    }
    assert.equal(systems.size,1);assert.equal(schemas.size,1);
  }finally{await f.close();}
});

test("parallel original reads expose distinct main refs without rewriting raw evidence or splitting ACP units",{timeout:30000},async()=>{
  const f=await fixture();let calls=0;
  try{
    const paths=["catalog.txt","correction.txt"].map(name=>join(f.cwd,name));
    const quotes=["当前月费是 37。","每周额度是 7。"];
    await writeFile(paths[0],"旧月费是 29。");
    await writeFile(paths[1],quotes.join("\n"));
    const job=await f.add("要查清：\n1. 当前月费\n2. 每周额度");
    const {units}=await import("../server/core/history");
    const {readTaskPerformance}=await import("../server/core/task-performance");
    f.engine.providers.chat=async(_model,_system,rows)=>{
      if(++calls===1)return {role:"assistant",text:"",calls:paths.map((path,i)=>({name:"read",id:"read-"+i,arguments:{path}}))};
      assert.equal(calls,2);
      const task=(await f.employee.findTask(job.id))!,root=await f.store.session(task.workSession!);
      const set=await ensureTaskRequirementSet(f.store,root,task);
      assert.equal(set?.items.length,2);
      const wire=rows.filter(m=>m.name==="read"&&m.role==="tool");
      assert.equal(wire.length,2);
      const refs=wire.map(m=>/^\[(main#\d+)\]/.exec(m.text||"")?.[1]);
      assert.deepEqual(refs,wire.map(m=>"main#"+m.seq));
      const raw=await f.store.messages(root.id);
      const reads=raw.filter(m=>m.name==="read"&&m.role==="tool");
      assert.equal(reads.length,2);
      assert(!reads.some(m=>m.text?.includes("main#")));
      assert.equal(units(raw).find(u=>u.ref===reads[0].seq)?.end,reads[1].seq);
      return call("done","task_complete",{summary:quotes.join("\n"),evidence:"读取勘误。",
        coverage:set!.items.map((item,i)=>({id:item.id,claim:quotes[i],evidence:quotes[i],ref:refs[1]}))});
    };
    const done=await f.run(job.id);
    assert.equal(done.status,"done",done.waiting||done.result);
    assert.equal(calls,2);
    const perf=await readTaskPerformance(f.store,f.employee.employeeId,"owner",done,{id:"owner",authorizeAssociationDiagnostics:async()=>true});
    assert.equal(perf.completionAssociations?.frozenVersion?.pairedClaimCount,2);
  }finally{await f.close();}
});

test("owner diagnostics suggest only a unique same-batch original, never relink or grant an unreadable sibling",{timeout:30000},async()=>{
  const f=await fixture();let calls=0;
  try{
    const paths=["first","second","third"].map(name=>join(f.cwd,name+".txt"));
    const quotes=["当前月费是 37。","每周额度是 7。"];
    for(const [i,body] of ["旧月费是 29。",quotes.join("\n"),quotes[1]].entries())await writeFile(paths[i],body);
    const job=await f.add("要查清：\n1. 当前月费\n2. 每周额度");
    const {readTaskPerformance}=await import("../server/core/task-performance");
    let expectedRef="";
    f.engine.providers.chat=async(_model,_system,rows)=>{
      if(++calls===1)return {role:"assistant",text:"",calls:paths.map((path,i)=>({name:"read",id:"read-"+i,arguments:{path}}))};
      assert.equal(calls,2);
      const task=(await f.employee.findTask(job.id))!,root=await f.store.session(task.workSession!);
      const set=await ensureTaskRequirementSet(f.store,root,task);
      const reads=rows.filter(m=>m.name==="read"&&m.role==="tool");
      expectedRef="main#"+reads[1].seq;
      return call("done","task_complete",{summary:quotes.join("\n"),evidence:"读取勘误。",
        coverage:set!.items.map((item,i)=>({id:item.id,claim:quotes[i],evidence:quotes[i],ref:"main#"+reads[0].seq}))});
    };
    const done=await f.run(job.id);
    assert.equal(done.status,"done",done.waiting||done.result);
    const diagnose=(allowed:boolean)=>readTaskPerformance(f.store,f.employee.employeeId,"owner",done,
      {id:"owner",authorizeAssociationDiagnostics:async()=>allowed});
    const perf=await diagnose(true);
    assert.deepEqual(perf.completionAssociations?.frozenVersion,{claimCount:2,pairedClaimCount:0});
    assert.deepEqual(perf.completionAssociations?.citationDiagnostics,[
      {claimOrdinal:1,sourceStatus:"batch_quote_unique",suggestedRef:expectedRef},
      {claimOrdinal:2,sourceStatus:"batch_quote_ambiguous"}]);
    assert.equal((await diagnose(false)).completionAssociations?.citationDiagnostics,null);
    const {Redactor}=await import("../server/core/util");
    const redact=new Redactor();redact.add(quotes[1]);
    const hidden=await readTaskPerformance(f.store,f.employee.employeeId,"owner",done,
      {id:"owner",authorizeAssociationDiagnostics:async()=>true,sourceRedactor:()=>redact});
    assert.equal(JSON.stringify(hidden.completionAssociations?.citationDiagnostics).includes("suggestedRef"),false);
  }finally{await f.close();}
});

test("real task_complete publishes two independently cited statements and owner-only fragment diagnostics without an extra turn", {timeout:30000},async()=>{
  const f=await fixture();
  try{
    const {readTaskPerformance}=await import("../server/core/task-performance");
    for(const withUnpaired of [false,true]){
      let rounds=0;
      const quotes=["Default limit: 20 entries.","Maximum limit: 100 entries."],claims=["默认上限为20项。","可调整的最大上限为100项。"];
      const paths=[join(f.cwd,"published-default.txt"),join(f.cwd,"published-limit.txt")],extra="本项第三个参数未核实。";
      await Promise.all(paths.map((p,i)=>writeFile(p,quotes[i])));
      const job=await f.add("请调查以下2项：\n1. 默认与最大额度\n2. 特殊情况说明");
      f.engine.providers.chat=async(model,_system,_rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
        assert(!/delivery-(?:review|preview)|^audit:/.test(scene||""));assert.notEqual(model.selection,"p/forbidden");
        if(++rounds<=2)return call("read-"+rounds,"read",{path:paths[rounds-1]});
        assert.equal(rounds,3,"no repair, review or extra data acquisition");
        const live=(await f.employee.findTask(job.id))!,root=await f.store.session(live.workSession!);
        const {ensureTaskRequirementSet}=await import("../server/core/task-requirements");
        const set=(await ensureTaskRequirementSet(f.store,root,live))!,rows=(await f.store.messages(root.id)).filter(r=>r.role==="tool"&&r.name==="read");
        assert.equal(rows.length,2);const summary=[...claims,...(withUnpaired?[extra]:[]),...quotes,"特殊情况未确认。"].join("\n");
        return call("done","task_complete",{summary,deliverableRefs:[],evidence:"已读取两份对应资料，特殊情形未确认。",
          coverage:[...claims.map((claim,i)=>({id:set.items[0].id,claim,ref:"main#"+rows[i].seq,evidence:quotes[i]})),
            ...(withUnpaired?[{id:set.items[0].id,claim:extra}]:[]),{id:set.items[1].id,claim:"特殊情况未确认。"}]});
      };
      const done=await f.run(job.id);assert.equal(done.status,"done",done.waiting||done.result);assert.equal(rounds,3);
      const detail=await readDeliveryVersion(f.store,f.employee.employeeId,done,done.deliveryVersions!.at(-1)!.id);
      assert.ok(detail&&"text" in detail&&detail.hostAcceptance);assert.equal(detail.hostAcceptance.semantic,"not_performed");
      assert.equal(detail.hostAcceptance.coverage?.denominator,2);assert.equal(detail.hostAcceptance.coverage?.sourceAssociationCount,1);
      assert.equal(detail.hostAcceptance.coverage?.programVerifiedCount,0);assert.equal(detail.hostRequirementClaims?.length,1);
      const entries=detail.hostRequirementAssertions?.items,fragmentCount=withUnpaired?3:2;
      assert.equal(entries?.length,fragmentCount);
      assert.deepEqual(entries?.slice(0,2).map(a=>[a.text,a.evidenceText,a.citationState]),claims.map((c,i)=>[c,quotes[i],"native_observation"]));
      assert.equal(new Set(entries!.map(a=>a.factId)).size,1);assert.equal(new Set(entries!.slice(0,2).map(a=>a.proofRef)).size,2);
      assert(entries!.slice(0,2).every(a=>detail.hostAcceptance!.facts.some(f=>f.proofRef===a.proofRef)));
      if(withUnpaired){assert.equal(entries![2].citationState,"unlinked");assert.equal(entries![2].proofRef,undefined);}
      const diagnose=(allowed:boolean)=>readTaskPerformance(f.store,f.employee.employeeId,"owner",done,
        {id:"owner",authorizeAssociationDiagnostics:async()=>allowed});
      const perf=await diagnose(true);
      assert.equal(perf.completionAssociations?.matchStatus,"matched");
      assert.deepEqual(perf.completionAssociations?.frozenVersion,{claimCount:fragmentCount+1,pairedClaimCount:2,
        fragmentCount,pairedFragmentCount:2,unpairedFragmentCount:withUnpaired?1:0,omittedFragmentCount:0});
      assert.deepEqual(perf.completionAssociations?.citationDiagnostics,[{claimOrdinal:1,sourceStatus:"not_submitted"},
        ...(withUnpaired?[{claimOrdinal:4,sourceStatus:"not_submitted"}]:[])]);
      assert.equal((await diagnose(false)).completionAssociations?.citationDiagnostics,null);
      const normal=await readTaskPerformance(f.store,f.employee.employeeId,"owner",done,{id:"owner"});
      assert.equal(normal.completionAssociations?.citationDiagnostics,undefined);
    }
  }finally{await f.close();}
});


for(const [format,surfaces] of [
  ["plain",["line","line"]], ["bullets",["list_item","list_item"]], ["numbered",["list_item","list_item"]],
  ["mixed",["line","list_item"]], ["table",["table_cell","table_cell"]]
] as const)test("ordinary natural-language execution publishes current report citations without manufacturing requirement coverage: "+format, {timeout:30000},async()=>{
  const f=await fixture(),quotes=["Source note: stable release.","Local return: beta build."],claims=["本次读取记录为稳定版。","本次命令回显为测试版。"];
  try{
    const task=await f.add("帮我对比一下两种发布状态"),path=join(f.cwd,"release-note.txt");await writeFile(path,quotes[0]);
    let turns=0;
    f.engine.providers.chat=async(_model,_sys,_rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      assert(!/audit:|delivery-(?:review|preview)/.test(scene||""));
      if(++turns===1)return call("local-stdout","bash",{command:"printf 'Local return: beta build.\\n'"});
      if(turns===2)return call("read-note","read",{path});
      assert.equal(turns,3);
      const t=(await f.employee.findTask(task.id))!,rows=await f.store.messages(t.workSession!);
      const refs=["read","bash"].map(tool=>"main#"+rows.find(r=>r.role==="tool"&&r.name===tool)?.seq);
      return call("done","task_complete",{summary:format==="bullets"?"- "+claims[0]+"\n* "+claims[1]:
        format==="numbered"?"1. "+claims[0]+"\n2) "+claims[1]:format==="mixed"?claims[0]+"\n- "+claims[1]:
        format==="table"?"| 甲 | 乙 |\n|---|---|\n| "+claims.join(" | ")+" |":claims.join("\n"),deliverableRefs:[],evidence:"使用当前读取与命令两项记录。",
        coverage:claims.map((claim,i)=>({id:"发布记录"+i,claim,ref:refs[i],evidence:quotes[i]}))});
    };
    const done=await f.run(task.id);assert.equal(done.status,"done",done.waiting||done.result);assert.equal(turns,3);
    const v=done.deliveryVersions!.at(-1)!,detail=await readDeliveryVersion(f.store,f.employee.employeeId,done,v.id);
    assert.ok(detail&&"text" in detail&&detail.hostAcceptance);
    const a=detail.hostAcceptance;assert.equal(a.scope,"unknown");assert.equal(a.requiredCount,0);assert.equal(a.coverage?.denominator,null);
    assert.equal(a.coverage?.evidenceCount,0);assert.equal(a.coverage?.sourceAssociationCount,0);assert.equal(a.coverage?.toolOutputAssociationCount,0);
    assert.equal(a.semantic,"not_performed");assert.equal(detail.hostRequirementClaims,undefined);assert.equal(detail.hostRequirementAssertions,undefined);
    const citations=detail.hostReportCitations;assert.deepEqual(citations?.map(c=>[c.text,c.citationState]),[[claims[0],"native_observation"],[claims[1],"tool_output"]]);
    assert.equal(v.bodyChars,0,"summary-only delivery cannot promote evidence into the report body");
    assert.equal(detail.body,"");
    assert.deepEqual(citations!.map(c=>c.surface),surfaces);
    assert(citations!.every(c=>!c.evidenceText&&a.facts.some(f=>f.proofRef===c.proofRef)));
    for(const [i,c] of citations!.entries()){
      const get=(user:string)=>deliveryProofSlice(f.store,f.employee.employeeId,done,v.id,c.proofRef,0,user,async()=>true);
      assert.equal(await get("not-creator"),undefined);
      const page=await get("owner");assert(page&&"result" in page);
      assert.deepEqual(page.reportCitationExcerpts,[{claimId:c.claimId,text:quotes[i]}]);
    }
    const {readTaskPerformance}=await import("../server/core/task-performance");
    const perf=await readTaskPerformance(f.store,f.employee.employeeId,"owner",done,{id:"owner",authorizeAssociationDiagnostics:async()=>true});
    assert.deepEqual(perf.completionAssociations?.frozenVersion,{claimCount:2,pairedClaimCount:2,reportCitationCount:2});
  }finally{await f.close();}
});

for(const exit of [0,1])test("real missing-scope terminal bash_poll does not prevent ordinary delivery: "+exit,{timeout:30000},async()=>{
  const f=await fixture();let turns=0;
  const {bashJob}=await import("../server/core/bash-jobs");
  try{
    const task=await f.add("确认本机版本记录");const marker=join(f.cwd,"finished-release");
    const claim="已读取独立版本记录。",quote="release: stable";
    f.engine.providers.chat=async(_m,_s,_rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      assert(!/audit:|delivery-(?:review|preview)/.test(scene||""));
      if(++turns===1)return call("launch","bash",{command:`while [ ! -f '${marker}' ]; do sleep 0.05; done; printf 'background result\\n'; exit ${exit}`,background:true});
      const active=(await f.employee.findTask(task.id))!,rows=await f.store.messages(active.workSession!);
      const started=rows.find(r=>r.role==="tool"&&r.callId==="launch");
      const job=started?.commandReceipt?.job;assert.ok(job&&started?.commandReceipt?.scope?.assigned);
      if(turns===2){
        assert.equal(started?.commandReceipt?.running,true);
        await writeFile(marker,"release");
        const deadline=Date.now()+4000;
        while(!bashJob(job)?.done&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20));
        assert.equal(bashJob(job)?.done,true,"real background process needs a terminal poll");
        return call("poll","bash_poll",{job_id:job,wait:0});
      }
      if(turns===3){
        const polled=rows.find(r=>r.role==="tool"&&r.callId==="poll");
        assert.equal(polled?.commandReceipt?.identity,started!.commandReceipt!.identity);
        assert.equal(polled?.commandReceipt?.job,job);assert.equal(polled?.commandReceipt?.exit,exit);
        assert.equal(polled?.commandReceipt?.scope,undefined,"production bash_poll shape genuinely lacks scope");
        return call("valid","bash",{command:"printf '%s' '"+quote+"'"});
      }
      assert.equal(turns,4,"deterministic causal error must never create another completion retry: "+rows.find(r=>r.role==="tool"&&r.callId==="done")?.text);
      const valid=rows.find(r=>r.role==="tool"&&r.callId==="valid");assert.ok(valid?.seq);
      return call("done","task_complete",{summary:claim,deliverableRefs:[],evidence:"使用独立命令记录检查。",
        ...(exit===0&&{coverage:[{id:"release",claim,ref:"main#"+valid.seq,evidence:quote}]})});
    };
    const done=await f.run(task.id);assert.equal(done.status,"done",done.waiting||done.result);assert.equal(turns,4);
    assert.equal(done.deliveryVersions?.length,1);
    const v=done.deliveryVersions!.at(-1)!,detail=await readDeliveryVersion(f.store,f.employee.employeeId,done,v.id);
    assert.ok(detail&&"text" in detail&&detail.hostAcceptance);
    assert.equal(detail.hostAcceptance.scope,"unknown");assert.equal(detail.hostAcceptance.coverage?.denominator,null);
    if(exit===0)assert.equal(detail.hostReportCitations?.[0]?.citationState,"tool_output");
    else assert.ok(!detail.hostReportCitations?.length);
    const finalRows=await f.store.messages(done.workSession!);
    const commits=finalRows.filter(r=>r.role==="tool"&&r.name==="task_complete");
    assert.equal(commits.length,1);assert.ok(!commits[0].error);
  }finally{await f.close();}
});

test("same final turn can cite two independent bash results on the first eligible receipt boundary", {timeout:30000}, async()=>{
  const f=await fixture(),quotes=["release: alpha","release: beta"],claims=["甲版本为 alpha。","乙版本为 beta。"];
  try{
    const task=await f.add("比较甲乙两个版本记录");let turns=0;
    f.engine.providers.chat=async(_model,_system,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      assert(!/audit:|delivery-(?:review|preview)/.test(scene||""));
      const notices=rows.filter(r=>r.runtime==="dynamic"&&r.name==="completion_association_hint");
      if(++turns===1){
        assert.equal(notices.length,0);
        return {role:"assistant",calls:quotes.map((q,i)=>({id:"lookup"+i,name:"bash",arguments:{command:"printf '%s\\n' '"+q+"'"}}))};
      }
      assert.equal(turns,2);
      assert.equal(notices.length,1,"a named, once-only hint is visible before the ordinary final call");
      assert.match(notices[0].text!,/同一次 task_complete.coverage/);
      const coverage=quotes.map((evidence,i)=>{
        const row=rows.find(r=>r.role==="tool"&&r.callId==="lookup"+i);
        assert.ok(row?.seq);assert.ok(rows.indexOf(row)<rows.indexOf(notices[0]));
        return {id:"本次出处"+i,claim:claims[i],ref:"main#"+row.seq,evidence};
      });
      return call("finish","task_complete",{summary:claims.join("\n"),evidence:"两次独立本机读取。",deliverableRefs:[],coverage});
    };
    const done=await f.run(task.id);assert.equal(done.status,"done",done.waiting||done.result);assert.equal(turns,2);
    const v=done.deliveryVersions!.at(-1)!,detail=await readDeliveryVersion(f.store,f.employee.employeeId,done,v.id);
    assert.ok(detail&&"text" in detail&&detail.hostAcceptance);
    assert.equal(detail.hostAcceptance.scope,"unknown");assert.equal(detail.hostAcceptance.coverage?.denominator,null);
    assert.deepEqual(detail.hostReportCitations?.map(c=>[c.text,c.citationState]),claims.map(c=>[c,"tool_output"]));
    for(const [i,c] of detail.hostReportCitations!.entries()){
      assert.equal(await deliveryProofSlice(f.store,f.employee.employeeId,done,v.id,c.proofRef,0,"not-creator",async()=>true),undefined);
      const page=await deliveryProofSlice(f.store,f.employee.employeeId,done,v.id,c.proofRef,0,"owner",async()=>true);
      assert.ok(page&&"result" in page);assert.deepEqual(page.reportCitationExcerpts,[{claimId:c.claimId,text:quotes[i]}]);
    }
  }finally{await f.close();}
});

test("the receipt hint keeps a requested report in the same final turn, not in the evidence field",{timeout:30000},async()=>{
  const f=await fixture(),quote="catalog channel: stable",claim="当前目录记录的渠道为稳定版。";
  const body=["# 发布渠道核对报告",claim,"## 阅读范围",...Array.from({length:12},(_,i)=>`${i+1}. 本次样本仅限演示目录中的这一条渠道记录，不代表生产环境部署或运行状态。`)].join("\n\n");
  let turns=0,sawHint=false;
  try{
    const task=await f.add("查一下目录发布渠道，给我完整报告");
    f.engine.providers.chat=async(_m,_sys,rows)=>{
      if(++turns===1)return call("catalog","bash",{command:`printf '%s' '${quote}'`});
      assert.equal(turns,2,"same final call, no separate step or repair request");
      const receipt=rows.find(r=>r.role==="tool"&&r.callId==="catalog");assert.ok(receipt?.seq);
      sawHint=rows.some(r=>r.name==="completion_association_hint"&&r.text?.includes("同轮回复并省略 deliverableRefs"));
      return {...call("close","task_complete",{summary:"已核对发布渠道；部署状态不在本次核查范围。",evidence:"读取了当前目录渠道记录。",coverage:[{id:"catalog",claim,ref:"main#"+receipt.seq,evidence:quote}]}),model:_m.selection,text:body};
    };
    const done=await f.run(task.id);assert.equal(done.status,"done",done.waiting||done.result);assert.equal(turns,2);assert.ok(sawHint,"report-body guidance is only shown after a real source result");
    const v=done.deliveryVersions!.at(-1)!,detail=await readDeliveryVersion(f.store,f.employee.employeeId,done,v.id);
    assert.ok(detail&&"text" in detail);assert.equal(detail.body,body);assert.equal(v.bodyChars,Array.from(body).length);
    assert.deepEqual(detail.hostReportCitations?.map(c=>[c.text,c.citationState]),[[claim,"tool_output"]]);
    assert.equal(detail.hostAcceptance?.coverage?.denominator,null);
  }finally{await f.close();}
});

test("only completed, non-private current receipts can trigger optional citation guidance",async()=>{
  const {completionCitationCandidate:eligible,completionAssociationFrame:frame}=await import("../server/core/completion-association-hint");
  const o={value:{output:"actual output",exitCode:0}},c={id:"x",name:"bash",arguments:{}};
  const row={role:"tool" as const,name:c.name,callId:c.id,text:o.value.output};
  assert.equal(eligible(row,c,o),true);
  for(const bad of [{role:"user" as const},{error:true},{historicalRead:true},{retiredContextReceipt:true},{codingGate:true},
    {privateResultRef:"private"},{skillReplayHash:"private"},{name:"recall"},{callId:"other"}, {text:"[output truncated]"}] satisfies Partial<Message>[])
    assert.equal(eligible({...row,...bad},c,o),false);
  for(const bad of [{secret:"protected"},{error:true},{adaptiveObservation:{kind:"empty" as const}},
    {adaptiveObservation:{kind:"partial" as const}},{value:{...o.value,partial:true}},{value:{...o.value,truncated:true}},
    {value:{...o.value,exitCode:1}},{value:{...o.value,running:true}},{value:{...o.value,killed:true}},
    {value:{...o.value,output:""}},{value:{...o.value,ok:false}},{value:{...o.value,error:"access denied"}}])
    assert.equal(eligible(row,c,{...o,...bad}),false);
  assert.equal(eligible({...row,name:"bash_poll"},{...c,name:"bash_poll"},o),false);
  const browser={...c,name:"browser_view"},snap={tab:"tab",snapshotId:"snap",url:"https://official.test",text:"visible fact"};
  assert.equal(eligible({...row,name:"browser_view",text:JSON.stringify(snap)},browser,{value:snap}),true);
  for(const q of [{scanLimited:true},{outputLimited:true},{unsupported:true},{framesOmitted:1}]){
    const limited={...snap,queryText:q};
    assert.equal(eligible({...row,name:"browser_view",text:JSON.stringify(limited)},browser,{value:limited}),false);
  }
  const read={...c,name:"read"};
  assert.equal(eligible({...row,name:"read",text:"1|literal"},read,{value:{text:"1|literal",totalLines:1}}),true);
  for(const args of [{offset:2},{ranges:[{offset:1,limit:1}]}])
    assert.equal(eligible({...row,name:"read",text:"1|literal"},{...read,arguments:args},{value:{text:"1|literal",totalLines:1}}),false);
  const s:any={id:"s",ownerId:"o",employeeId:"e",taskId:"t",asyncCoordinator:true};
  const t:any={id:"t",employeeId:"e",workSession:"s",status:"running"},p:any={id:"e",ownerId:"o"};
  const f=frame(s,t,p);assert.ok(f);
  for(const flag of ["phaseRole","readOnly","novaChecks","rsiWork","relayComputer","codingCli"])
    assert.equal(frame({...s,[flag]:true},t,p),undefined);
  for(const patch of [{status:"done"},{id:"old"},{workSession:"old"},{workKind:"coding"},{profile:"coding"},{rsi:true},{novaVerify:true}])
    assert.equal(frame(s,{...t,...patch},p),undefined);
  assert.equal(frame(s,t,{...p,ownerId:"not-owner"}),undefined);assert.equal(frame({...s,taskId:undefined},t,p),undefined);
  for(const patch of [{revision:2},{cycleBoundarySeq:3},{runSeq:4},{planRevision:2}])assert.notEqual(frame(s,{...t,...patch},p),f);
  assert.notEqual(frame(s,t,p,"retired-generation"),f);assert.equal(frame(s,t,p,undefined,true),undefined);
});

test("a persisted, frame-scoped citation hint never repins a folded ACP block or overwrites old primary context",async()=>{
  const {Providers}=await import("../server/core/provider");
  const store=await Store.open(":memory:");
  try{
    let provider=new Providers();
    const user={role:"user" as const,text:"新任务",seq:1},a={role:"assistant" as const,seq:2,calls:[{id:"cmd",name:"bash",arguments:{}}]},
      receipt={role:"tool" as const,seq:3,callId:"cmd",name:"bash",text:"result"};
    const h={frame:"current",receiptSeq:3,text:"test-only receipt instruction"};
    const project=(rows:Message[],context:string,hint?:typeof h)=>provider.dynamicPromptPersisted(store,"session-key",rows,context,"",undefined,undefined,undefined,undefined,"","",hint);
    const before=await project([user],"旧版已冻结指令");
    const canon=[user,a,receipt],first=await project(canon,"",h);
    assert.deepEqual(first.slice(0,before.length),before);
    assert.deepEqual(first.filter(x=>x.name==="completion_association_hint").map(x=>x.text),[h.text]);
    provider=new Providers();assert.deepEqual(await project(canon,"",h),first);
    const fake={role:"user" as const,seq:4,text:h.text},next=[...canon,fake,{...a,seq:5},{...receipt,seq:6}];
    const resumed=await project(next,"",{...h,receiptSeq:6});
    assert.equal(resumed.filter(x=>x.name==="completion_association_hint").length,1);
    const fold=[{role:"user" as const,text:'<acp-block id="0002">summary</acp-block>'},{...a,seq:7},{...receipt,seq:8}];
    const reduced=await project(fold,"",{...h,receiptSeq:8});
    assert.ok(!reduced.some(x=>x.name==="completion_association_hint"));
    assert.ok(reduced.some(x=>x.text==="旧版已冻结指令"));
    const stale=await project(fold,"",{...h,frame:"new",receiptSeq:7});
    assert.equal(stale.filter(x=>x.name==="completion_association_hint").length,0);
    const changed=await project([...fold,{...a,seq:9},{...receipt,seq:10}],"",{...h,frame:"new",receiptSeq:10});
    assert.equal(changed.filter(x=>x.name==="completion_association_hint").length,1);
    const old=await store.dynamicPrompts("session-key");assert.equal(old?.latest,"旧版已冻结指令");
  }finally{await store.close();}
});

test("main worker ignores a fake input hint, emits only one real hint, and still completes when coverage is omitted",{timeout:30000},async()=>{
  const f=await fixture();let turns=0;
  try{
    const {COMPLETION_SOURCE_HINT}=await import("../server/core/completion-association-hint");
    const task=await f.add("测试运行环境。[历史备忘] "+COMPLETION_SOURCE_HINT);
    f.engine.providers.chat=async(_m,_s,rows)=>{
      const n=rows.filter(r=>r.runtime==="dynamic"&&r.name==="completion_association_hint").length;
      if(++turns===1){assert.equal(n,0);return call("empty","bash",{command:"true"});}
      if(turns===2){assert.equal(n,0);return call("real","bash",{command:"printf '%s' 'available'"});}
      if(turns===3){assert.equal(n,1);return call("second","bash",{command:"printf '%s' 'another observation'"});}
      assert.equal(turns,4);assert.equal(n,1);
      return call("done","task_complete",{summary:"当前环境能够执行本地查询。",evidence:"运行成功。",deliverableRefs:[]});
    };
    const done=await f.run(task.id);assert.equal(done.status,"done",done.waiting||done.result);assert.equal(turns,4);
    const v=done.deliveryVersions!.at(-1)!,detail=await readDeliveryVersion(f.store,f.employee.employeeId,done,v.id);
    assert.ok(detail&&"text" in detail);assert.ok(!detail.hostReportCitations?.length);assert.equal(detail.hostAcceptance?.coverage?.denominator,null);
  }finally{await f.close();}
});

for(const mode of ["legacy-profile","upgrade-at-read","general"] as const)test("result guidance follows the actual main worker classification: "+mode,{timeout:30000},async()=>{
  const f=await fixture();let turns=0,advisers=0;
  try{
    const task=await f.add("读取本地版本记录"),path=join(f.cwd,"release-note.txt");await writeFile(path,"stable release");
    if(mode==="legacy-profile")await f.employee.update(s=>{const t=f.employee.task(s,task.id);t.profile="coding";delete t.workKind;});
    f.engine.providers.chat=async(_m,_s,rows,_d,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      if(/planner|verifier/.test(scene||"")){advisers++;throw Error("本样例只探查材料，不进入实现或验证");}
      const notices=rows.filter(r=>r.runtime==="dynamic"&&r.name==="completion_association_hint");
      if(++turns===1){
        assert.equal(notices.length,0);
        return call("first","read",{path,...(mode==="upgrade-at-read"&&{_workKind:"coding"})});
      }
      assert.equal(turns,2);
      assert.equal(rows.find(r=>r.role==="tool"&&r.callId==="first")?.error,undefined);
      assert.equal(notices.length,mode==="general"?1:0);
      // End after read-only reconnaissance, without initiating implementation or planner/verifier stages.
      return {role:"assistant",text:"已读取版本记录。"};
    };
    await f.run(task.id);
    // Engine failures become recorded recovery states, so assert both live branches and provider result.
    const t=(await f.employee.findTask(task.id))!;
    assert.equal(turns,2);assert.equal(advisers,0);
    assert.equal(t.status,"recovering",t.waiting||t.result);
    assert.match(t.waiting||t.result||"",/执行轮已结束但未验证交付.*已读取版本记录/);
  }finally{await f.close();}
});


for(const mode of ["default","off"] as const)test("alignment and completion association guidance stay independent: "+mode,{timeout:30000},async()=>{
  const f=await fixture();const quote="release: stable",claim="本地版本为 stable。";let turns=0;
  try{
    if(mode==="off")await f.employee.updateProfile(p=>{p.experimentalAlignment=false;});
    const task=await f.add("读取本地版本记录");
    f.engine.providers.chat=async(_m,_s,rows,_defs,_sig,_e,_key,_cache,_defer,_scope,scene)=>{
      assert(!/audit:|delivery-(?:review|preview)/.test(scene||""));
      const align=rows.filter(r=>r.runtime==="dynamic"&&r.name==="requirement_alignment");
      const citations=rows.filter(r=>r.runtime==="dynamic"&&r.name==="completion_association_hint");
      assert.equal(align.length,mode==="default"?1:0);
      if(mode==="default")assert.match(align[0].text!,/渐进式需求对齐/);
      if(++turns===1){
        assert.equal(citations.length,0);
        return call("lookup","bash",{command:"printf '%s' '"+quote+"'"});
      }
      assert.equal(turns,2);
      assert.equal(citations.length,1);
      assert.match(citations[0].text!,/同一次 task_complete.coverage/);
      const source=rows.find(r=>r.role==="tool"&&r.callId==="lookup");
      assert.ok(source?.seq);
      assert.ok(rows.indexOf(source)<rows.indexOf(citations[0]));
      if(mode==="default")assert.ok(rows.indexOf(align[0])<rows.indexOf(source));
      return call("finish","task_complete",{summary:claim,evidence:"读取了当前记录。",deliverableRefs:[],coverage:[{id:"release",claim,ref:"main#"+source.seq,evidence:quote}]});
    };
    const done=await f.run(task.id);
    assert.equal(done.status,"done",done.waiting||done.result);assert.equal(turns,2);
    assert.equal(!!(await f.store.session(done.workSession!)).alignmentV1,mode==="default");
    const v=done.deliveryVersions!.at(-1)!,detail=await readDeliveryVersion(f.store,f.employee.employeeId,done,v.id);
    assert.ok(detail&&"text" in detail&&detail.hostAcceptance);
    assert.equal(detail.hostAcceptance.coverage?.denominator,null);
    assert.deepEqual(detail.hostReportCitations?.map(c=>[c.text,c.citationState]),[[claim,"tool_output"]]);
    const c=detail.hostReportCitations![0],page=await deliveryProofSlice(f.store,f.employee.employeeId,done,v.id,c.proofRef,0,"owner",async()=>true);
    assert.ok(page&&"result" in page);
    assert.deepEqual(page.reportCitationExcerpts,[{claimId:c.claimId,text:quote}]);
  }finally{await f.close();}
});

test("same-call explicit reportBody preserves exact short and long authored reports without promoting old prose or evidence",{timeout:45000},async()=>{
  for(const size of [56,445,1100]){
    const f=await fixture(),claim="实际记录标为稳定版。",quote="channel: stable",evidence="已读取本次发布渠道的记录；这行是核查说明，不是报告正文。",intro="## 核查\r\n\r\n😀\r\n\r\n- "+claim+"\r\n\r\n";
    const body=intro+"字".repeat(size-Array.from(intro).length-2)+"  ";let turns=0;
    try{
      const task=await f.add("读取当前渠道，交付独立报告");
      f.engine.providers.chat=async(_m,_sys,rows)=>{
        if(++turns===1){
          const live=await f.employee.findTask(task.id);
          await f.store.append(live!.workSession!,{role:"assistant",model:_m.selection,text:"旧版已撰写，但不是本次最终报告。".repeat(45)});
          return {...call("catalog","bash",{command:"printf 'channel: stable'"}),model:_m.selection,text:"正在读取渠道记录。"};
        }
        assert.equal(turns,2,"must not ask the model to resend or split the answer");
        const receipt=rows.find(r=>r.role==="tool"&&r.callId==="catalog");assert.ok(receipt?.seq);
        return {...call("close","task_complete",{summary:"已核对当前发布渠道。",reportBody:body,evidence,coverage:[{id:"catalog",claim,ref:"main#"+receipt.seq,evidence:quote}]}),model:_m.selection,text:"这只是沟通，不是报告正文。"};
      };
      const done=await f.run(task.id);assert.equal(done.status,"done",done.waiting||done.result);assert.equal(turns,2);
      const v=done.deliveryVersions!.at(-1)!,detail=await readDeliveryVersion(f.store,f.employee.employeeId,done,v.id);assert.ok(detail&&"text" in detail);
      assert.equal(detail.body,body);assert.equal(v.bodyChars,size);
      const citation=detail.hostReportCitations?.find(c=>c.text===claim);
      assert.ok(citation);assert.equal(citation.surface,"list_item");assert.equal(citation.citationState,"tool_output");
      assert.equal(await deliveryProofSlice(f.store,f.employee.employeeId,done,v.id,citation.proofRef,0,"other",async()=>true),undefined);
      const page=await deliveryProofSlice(f.store,f.employee.employeeId,done,v.id,citation.proofRef,0,"owner",async()=>true);
      assert.ok(page&&"result" in page);assert.deepEqual(page.reportCitationExcerpts,[{claimId:citation.claimId,text:quote}]);
      const messages=(await f.store.sharedMessages(done.workSession!)).rows,closing=messages.filter(m=>m.role==="assistant"&&m.calls?.some(c=>c.id==="close"));
      assert.equal(closing.length,1);assert.deepEqual(done.deliverableRefs,[closing[0].seq]);
      assert.equal(messages.filter(m=>m.text===body).length,0,"no fabricated assistant narration");
      const snap=await f.store.object<any>("delivery-version",v.id);
      const loc=snap.hostProof.reportCitations[0];
      assert.equal(loc.part,"body");assert.equal(loc.start,body.indexOf(claim));assert.equal(body.slice(loc.start,loc.start+loc.chars),claim);
      assert.equal(snap.reportBodySource?.seq,closing[0].seq);assert.equal(snap.reportBodySource?.callId,"close");
    }finally{await f.close();}
  }
});

test("explicit report with incomplete fixed coverage remains the same partial version before and after authorized acceptance",{timeout:30000},async()=>{
  const f=await fixture(),body="当前样本仅出现前十项，不能确认其余五项。",path=join(f.cwd,"records.json");let n=0;
  try{
    await writeFile(path,JSON.stringify({rows:Array.from({length:10},(_,i)=>({id:"item"+(i+1)}))}));
    const task=await f.add("请逐项核查以下15个对象：\n"+Array.from({length:15},(_,i)=>(i+1)+". item"+(i+1)).join("\n"));
    f.engine.providers.chat=async(m)=>++n===1?call("read","read",{path}):{...call("partial","task_complete",{summary:"记录含十项。",reportBody:body,evidence:"实际只读取现有本地文件。"}),model:m.selection};
    const partial=await f.run(task.id);assert.equal(n,2);assert.equal(partial.status,"waiting");assert.equal(partial.hostAcceptance?.counts.pending,5);
    const ver=partial.deliveryVersions!.at(-1)!.id,read=async(t:typeof partial)=>{const d=await readDeliveryVersion(f.store,f.employee.employeeId,t,ver);assert.ok(d&&"body" in d);assert.equal(d.body,body);};
    await read(partial);await assert.rejects(f.employee.control({action:"accept_unverified_draft",id:task.id,text:partial.unverifiedDraftVersion},undefined,false,undefined,{source:"ui_control",actorId:"other"}));
    await f.employee.control({action:"accept_unverified_draft",id:task.id,text:partial.unverifiedDraftVersion},undefined,false,undefined,{source:"ui_control",actorId:"owner"});
    const done=(await f.employee.findTask(task.id))!;assert.equal(done.status,"done");assert.equal(done.deliveryVersions!.at(-1)!.id,ver);assert.equal(n,2);await read(done);
  }finally{await f.close();}
});

test("a vault value cannot become a published report body; a corrected short answer stays summary-only",{timeout:30000},async()=>{
  const f=await fixture(),secret="private-fixture-token-4567";let n=0;
  try{
    const task=await f.add("给一句简短解释");
    f.engine.providers.chat=async(m,_system,rows)=>{
      if(++n===1){
        const live=(await f.employee.findTask(task.id))!;
        f.engine.redactors.get(live.workSession!)!.add(secret);
        return {...call("bad","task_complete",{summary:"结果。",evidence:"示例。",reportBody:secret}),model:m.selection};
      }
      assert.equal(n,2);
      assert.ok(rows.some(r=>r.role==="tool"&&r.callId==="bad"&&r.text?.includes("reportBody")&&!r.text.includes(secret)));
      return {...call("ok","task_complete",{summary:"这是公开答复。",evidence:"只依据常识作答。",deliverableRefs:[]}),model:m.selection};
    };
    const done=await f.run(task.id);assert.equal(done.status,"done",done.result);assert.equal(n,2);
    const v=done.deliveryVersions!.at(-1)!,d=await readDeliveryVersion(f.store,f.employee.employeeId,done,v.id);assert.ok(d&&"body" in d);
    assert.equal(d.body,"");assert.equal(v.bodyChars,0);assert(!JSON.stringify(d).includes(secret));
  }finally{await f.close();}
});

for(const alignmentMode of ["default","off"] as const)
test("an outline-only repair reuses the exact previous explicit report plus its original attachment: "+alignmentMode,{timeout:30000},async()=>{
  const f=await fixture(),body="一、规则已梳理。\n二、本报告只涵盖演示场景。",caveat="仅适用于演示场景；正式环境未核对。",names=["梳理规则","说明边界"],path=join(f.cwd,"notes.txt");let n=0;
  const defaultOn=alignmentMode==="default",first=defaultOn?2:1;
  const understanding={goal:"解释这两个概念并说明边界",finding:"书面说明需要区分规则与适用范围。",acceptance:"分别说明规则与演示场景的边界",counterexample:"不能把演示说明作为正式环境的验证"};
  try{
    if(!defaultOn)await f.employee.updateProfile(p=>{p.experimentalAlignment=false;});
    await writeFile(path,"attachment content");
    const task=await f.add("解释这两个概念");
    await f.employee.update(s=>{const t=f.employee.task(s,task.id);t.plan=names.map(content=>({content,status:"completed"}));t.outlineReviewRequired=true;t.outlineReferences=names;});
    f.engine.providers.chat=async(m,_system,rows,defs)=>{
      ++n;
      assert.equal(!!defs.find(d=>d.name==="task_progress")?.parameters.properties.alignment,defaultOn);
      if(defaultOn&&n===1)return {...call("understand","task_progress",{message:"确认意图。",alignment:understanding}),model:m.selection};
      if(n===first){
        if(defaultOn){const live=(await f.employee.findTask(task.id))!;assert.equal(live.requirementHistory?.at(-1)?.goal,understanding.goal);}
        return {...call("initial","task_complete",{summary:"已整理说明。",reportBody:body,evidence:"依据给出的两项概念整理。",files:[path],caveats:[caveat],
          outlineReview:[{requirement:names[0],status:"met",evidence:"已梳理。"}]}),model:m.selection};
      }
      assert.equal(n,first+1);const r=rows.find(x=>x.role==="tool"&&x.callId==="initial");assert.ok(r?.text);
      const result=JSON.parse(r.text.slice(r.text.indexOf("{")));assert.equal(result.code,"outline_review_incomplete",r.text);
      return {...call("repair","task_complete",{outlineReviewRetry:result.outlineReviewRetry,outlineReview:[{changedStep:1,status:"met",evidence:"已说明。"}]}),model:m.selection};
    };
    const done=await f.run(task.id);assert.equal(done.status,"done",done.waiting||done.result);assert.equal(n,first+1);
    assert.equal(!!(await f.store.session(done.workSession!)).alignmentV1,defaultOn);
    assert.equal(done.deliveryQuality,"partial");assert.deepEqual(done.caveats,[caveat]);
    const v=done.deliveryVersions!.at(-1)!,snap=await f.store.object<any>("delivery-version",v.id);
    assert.equal(snap.reportBodySource.callId,"initial");assert.equal(snap.body,body);assert.deepEqual(snap.files.map((x:any)=>x.name),["notes.txt"]);
    assert.deepEqual(snap.reportCaveats,[caveat]);
    assert.equal(Buffer.from((await f.store.blobData(snap.files[0].blob))!.data).toString(),"attachment content");
  }finally{await f.close();}
});

test("an explicit replacement cannot discard existing report sections or attachments silently",{timeout:30000},async()=>{
  const f=await fixture(),body="本版仅列最终结论。";let n=0,base="";
  try{
    const task=await f.add("整理书面结论");const old="# 背景\n\n"+"旧的长篇材料。".repeat(90)+"\n\n## 更多说明\n\n附有说明。";
    f.engine.providers.chat=async(m,_sys,rows)=>{
      if(++n===1){
        const {VersionFiles,saveDeliveryVersion,versionText}=await import("../server/core/delivery-versions");
        await f.employee.update(async s=>{
          const t=f.employee.task(s,task.id),v=new VersionFiles();v.reportBody=old;
          await v.stage(f.store,f.employee.employeeId,t,[{name:"guide.txt",data:Buffer.from("original attachment")}]);
          base=(await saveDeliveryVersion(f.store,f.employee.employeeId,t,versionText("",old),"draft",v))!.version.id;
        });
      }else{assert.equal(n,2);const bad=rows.find(r=>r.role==="tool"&&r.callId==="first");assert.ok(bad?.text?.includes("revision"),bad?.text);}
      return {...call(n===1?"first":"authorized","task_complete",{summary:"这里是精简结论。",evidence:"根据当前任务说明整理。",reportBody:body,...(n===2&&{revision:{base,reason:"经请求整体精简说明，保留原附件。"}})}),model:m.selection};
    };
    const done=await f.run(task.id);assert.equal(done.status,"done",done.waiting||done.result);assert.equal(n,2);
    const versions=done.deliveryVersions!;assert.equal(versions.length,2);assert.equal(versions[0].id,base);assert.equal((await f.store.object<any>("delivery-version",base)).body,old);
    const snap=await f.store.object<any>("delivery-version",versions[1].id);assert.equal(snap.body,body);assert.equal(snap.reportBodySource.callId,"authorized");assert.equal(snap.files[0].name,"guide.txt");
  }finally{await f.close();}
});

test("explicit report accepts the canonical optional placeholder spellings in its actual saved call",{timeout:30000},async()=>{
  const f=await fixture(),body="当前记录表明正式版本可用。\r\n\r\n😀",claim="当前记录表明正式版本可用。",quote="release: stable";let n=0;
  try{
    const task=await f.add("读取版本并报告结果");
    f.engine.providers.chat=async(m,_s,rows)=>{
      if(++n===1)return {...call("r","bash",{command:"printf 'release: stable'"}),model:m.selection};
      assert.equal(n,2,rows.find(r=>r.callId==="complete")?.text);
      const receipt=rows.find(r=>r.role==="tool"&&r.callId==="r")!;
      return {...call("complete","task_complete",{summary:"核查已结束。",evidence:"读取发布记录。",reportBody:body,deliverableRefs:null,outlineReviewRetry:"",revision:{base:"",edits:null},
        coverage:[{id:"release",claim,ref:"main#"+receipt.seq,evidence:quote}]}),model:m.selection};
    };
    const done=await f.run(task.id);assert.equal(done.status,"done",done.waiting||done.result);assert.equal(n,2);
    const v=done.deliveryVersions!.at(-1)!,d=await readDeliveryVersion(f.store,f.employee.employeeId,done,v.id);assert.ok(d&&"body" in d);
    assert.equal(d.body,body);assert.equal(d.hostReportCitations?.length,1);
  }finally{await f.close();}
});

for(const explicit of [false,true])test("same-frame direct report survives evidence-only repair"+(explicit?" with exact original seq":" without repasting"),{timeout:30000},async()=>{
  const f=await fixture(),claim="当前记录标为稳定版。",quote="release: stable",body="## 发布情况\n\n"+claim+"\n\n本次仅依据当前发布记录。";let n=0,original=0;
  try{
    const task=await f.add("读取发布情况并作独立报告");
    f.engine.providers.chat=async(m,_s,rows)=>{
      if(++n===1)return {...call("read","bash",{command:"printf 'release: stable'"}),model:m.selection};
      const receipt=rows.find(r=>r.role==="tool"&&r.callId==="read")!;
      const coverage=[{id:"release",claim,ref:"main#"+receipt.seq,evidence:quote}];
      if(n===2)return {...call("bad","task_complete",{summary:"已取得发布记录。",evidence:"来自 main#999999。",reportBody:body,coverage}),model:m.selection};
      assert.equal(n,3,rows.find(r=>r.callId==="repair")?.text);
      const prior=rows.find(r=>r.role==="assistant"&&r.calls?.some(c=>c.id==="bad"))!;original=prior.seq!;
      const live=(await f.employee.findTask(task.id))!;
      const v=live.deliveryVersions!.at(-1)!,snapshot=await f.store.object<any>("delivery-version",v.id);
      assert.equal(v.status,"gaps");assert.equal(snapshot.body,body);
      assert.equal(live.unverifiedReport.reportSource.seq,original);
      return {...call("repair","task_complete",{summary:"已取得发布记录。",evidence:"来自 main#"+receipt.seq+"。",coverage,...(explicit&&{deliverableRefs:[original]})}),model:m.selection};
    };
    const done=await f.run(task.id);assert.equal(done.status,"done",done.waiting||done.result);assert.equal(n,3);
    const v=done.deliveryVersions!.at(-1)!,d=await readDeliveryVersion(f.store,f.employee.employeeId,done,v.id);assert.ok(d&&"body" in d);
    assert.equal(d.body,body);assert.equal(d.hostReportCitations?.length,1);assert.deepEqual(done.deliverableRefs,[original]);
    const c=d.hostReportCitations![0];assert.equal(c.text,claim);
    assert.equal(await deliveryProofSlice(f.store,f.employee.employeeId,done,v.id,c.proofRef,0,"other",async()=>true),undefined);
    const proof=await deliveryProofSlice(f.store,f.employee.employeeId,done,v.id,c.proofRef,0,"owner",async()=>true);assert.ok(proof&&"result" in proof);
    assert.deepEqual(proof.reportCitationExcerpts,[{claimId:c.claimId,text:quote}]);
    const snapshot=await f.store.object<any>("delivery-version",v.id);assert.equal(snapshot.reportBodySource.seq,original);
  }finally{await f.close();}
});

for(const mode of ["discard","newBody","alternateRefs","newProse","scopeChanged","staleExplicit","newSecret"] as const)
test("a gap does not resurrect the direct body after "+mode,{timeout:30000},async()=>{
  const f=await fixture(),first="旧版正文只适用旧口径。",alternative="这是另写的一份报告。",long=alternative.repeat(44);
  let n=0,oldId="";
  try{
    const task=await f.add("读取版本号并整理一份说明");
    f.engine.providers.chat=async(m,_sys,rows)=>{
      if(++n===1)return {...call("source","bash",{command:"printf stable"}),model:m.selection};
      const receipt=rows.find(r=>r.role==="tool"&&r.callId==="source")!;
      const args={summary:"已核对。",evidence:"版本来自 main#"+receipt.seq+"。"};
      if(n===2)return {...call("bad","task_complete",{...args,evidence:"来自 main#999999。",reportBody:first}),model:m.selection,text:"这是过程说明，不是独立报告。"};
      const t=(await f.employee.findTask(task.id))!;
      if(n===3){
        oldId=t.deliveryVersions!.at(-1)!.id;
        if(mode==="newSecret") f.engine.redactors.get(t.workSession!)!.add(first);
        if(mode==="scopeChanged"||mode==="staleExplicit")await f.employee.update(s=>{f.employee.task(s,task.id).text+=" 新要求：仅总结。";});
        const alt=mode==="alternateRefs"?await f.store.append(t.workSession!,{role:"assistant",model:m.selection,text:alternative}):undefined;
        return {...call("repair","task_complete",{...args,...(mode==="discard"&&{deliverableRefs:[]}),
          ...(mode==="newBody"&&{reportBody:alternative}),...(mode==="staleExplicit"&&{deliverableRefs:t.unverifiedReport.refs}),...(alt&&{deliverableRefs:[alt.seq]})}),model:m.selection,...(mode==="newProse"&&{text:long})};
      }
      assert.equal(n,4);assert.ok(mode==="newSecret"||mode==="staleExplicit",JSON.stringify(rows.find(r=>r.callId==="repair")?.text));
      const result=rows.find(r=>r.role==="tool"&&r.callId==="repair");assert.match(result!.text!,mode==="newSecret"?/凭据/:/当前要求/);assert.ok(!result!.text!.includes(first));
      return {...call("safe","task_complete",{...args,deliverableRefs:[]}),model:m.selection};
    };
    const done=await f.run(task.id);assert.equal(done.status,"done",done.waiting||done.result);
    assert.equal(n,mode==="newSecret"||mode==="staleExplicit"?4:3);
    const end=done.deliveryVersions!.at(-1)!,snapshot=await f.store.object<any>("delivery-version",end.id);
    assert.equal(snapshot.body,mode==="newBody"||mode==="alternateRefs"?alternative:mode==="newProse"?long:"");
    assert.notEqual(snapshot.reportBodySource?.callId,"bad");
    const old=await f.store.object<any>("delivery-version",oldId);assert.equal(old.body,first);assert.equal(old.reportBodySource.callId,"bad");
  }finally{await f.close();}
});

// Source and attachment deliberately differ. A repair can reuse frozen output
// bytes, but never treat an old attachment, same-name workspace file or old
// verdict as fresh evidence.
for(const mode of ["direct","omit","exact","explicitFiles","double","doubleCaveat","replaceFiles","emptyFiles","badArchive","badBytes","secretFile","staleFiles","newBodyFiles","caveatOnly","explicitCaveat","emptyCaveat","replaceCaveat","newEvidence","secretCaveat"] as const)
test("frozen direct report material on host-gap repair: "+mode,{timeout:30000},async()=>{
  const f=await fixture(),body="## 结论\r\n\r\n- 样本标为蓝色。\r\n",claim="样本标为蓝色。",quote="actual=blue",
    originalFile="独立制作的附表。",replacement="新制作的附表。",limit="只核对蓝色样本；灰色样本未测。",replacementLimit="仅核对蓝色样本。";
  let n=0,from=0,oldVersion="",oldBlob="",oldSample:any,oldBlobRow:any;
  const hasFile=!["caveatOnly","explicitCaveat","emptyCaveat","replaceCaveat","newEvidence","secretCaveat"].includes(mode);
  const gap=mode!=="direct", extra=["emptyFiles","badArchive","badBytes","secretFile","staleFiles","newBodyFiles","emptyCaveat","secretCaveat","double","doubleCaveat","newEvidence"].includes(mode);
  const path=join(f.cwd,"measured.txt"),source=join(f.cwd,"reading.txt");
  try{
    const task=await f.add("读取本次量测结果并给出简短的独立说明"+(hasFile?"以及附表":""));
    await writeFile(source,quote+"\n");await writeFile(path,originalFile);
    f.engine.providers.chat=async(m,_s,rows)=>{
      if(++n===1)return {...call("read","read",{path:source}),model:m.selection};
      const obs=rows.find(r=>r.role==="tool"&&r.callId==="read")!;
      const valid={summary:"已取得本次量测结果。",evidence:"依据 main#"+obs.seq+" 的本次记录。",coverage:[{id:"color",claim,ref:"main#"+obs.seq,evidence:quote}]};
      if(n===2)return {...call("finish","task_complete",{...valid,...(gap&&{evidence:"依据不存在的 main#999999。"}),reportBody:body,
        ...(hasFile&&{files:[path]}),caveats:[limit]}),model:m.selection,text:"这只是进度消息。"};
      const t=(await f.employee.findTask(task.id))!;
      const prior=rows.find(r=>r.role==="assistant"&&r.calls?.some(c=>c.id==="finish"))!;
      assert.ok(prior.seq);from=prior.seq!;
      if(n===3){
        oldVersion=t.deliveryVersions!.at(-1)!.id;
        oldSample=await f.store.object<any>("delivery-version",oldVersion);
        assert.equal(oldSample.body,body);assert.match(oldSample.text,/灰色样本未测/);
        if(hasFile){assert.equal(oldSample.files[0].name,"measured.txt");oldBlob=oldSample.files[0].blob;assert.equal(Buffer.from((await f.store.blobData(oldBlob))!.data).toString(),originalFile);}
        if(["omit","exact","double","replaceFiles"].includes(mode))await writeFile(path,replacement);
        if(mode==="badArchive")await f.store.save("delivery-version",oldVersion,{...oldSample,files:[{...oldSample.files[0],digest:"invalid"}]});
        if(mode==="badBytes"){oldBlobRow=await f.store.one("SELECT data FROM blobs WHERE id=?",oldBlob);await f.store.run("UPDATE blobs SET data=? WHERE id=?",Buffer.alloc(Buffer.byteLength(originalFile),0x62),oldBlob);}
        if(mode==="secretFile")f.engine.redactors.get(t.workSession!)!.add(originalFile);
        if(mode==="secretCaveat")f.engine.redactors.get(t.workSession!)!.add(limit);
        if(mode==="staleFiles")await f.employee.update(s=>{f.employee.task(s,task.id).text+="；要求使用最新口径。";});
        if(mode==="newEvidence"){await writeFile(join(f.cwd,"additional.txt"),quote+"\nadditional=gray\n");return {...call("read-more","read",{path:join(f.cwd,"additional.txt")}),model:m.selection};}
        return {...call("repair","task_complete",{...valid,
          ...(mode==="exact"&&{deliverableRefs:[from]}),
          ...((mode==="double"||mode==="doubleCaveat")&&{evidence:"依据不存在的 main#999998。"}),
          ...(mode==="doubleCaveat"&&{caveats:[replacementLimit]}),
          ...(["explicitFiles","replaceFiles"].includes(mode)&&{files:[path]}),
          ...(mode==="emptyFiles"&&{files:[]}),
          ...(mode==="newBodyFiles"&&{reportBody:"新的正文。"}),
          ...(mode==="explicitCaveat"&&{caveats:[limit]}),
          ...(mode==="emptyCaveat"&&{caveats:[]}),
          ...(mode==="replaceCaveat"&&{caveats:[replacementLimit]})}),model:m.selection};
      }
      assert.equal(n,4,"不应继续重复调用:"+rows.find(r=>r.callId==="repair")?.text);
      assert.ok(extra,"意外的第四轮："+rows.find(r=>r.callId==="repair")?.text);
      if(mode==="double"||mode==="doubleCaveat"||mode==="newEvidence"){
        if(mode==="doubleCaveat"){const latest=t.deliveryVersions!.at(-1)!;assert.notEqual(latest.id,oldVersion);assert.deepEqual((await f.store.object<any>("delivery-version",latest.id)).reportCaveats,[replacementLimit]);}
        if(mode==="double"||mode==="doubleCaveat")assert.match(rows.find(r=>r.callId==="repair")!.text!,/999998/);
        const fresh=mode==="newEvidence"?rows.find(r=>r.role==="tool"&&r.callId==="read-more")!:undefined;
        return {...call("repair-final","task_complete",fresh?{...valid,evidence:"依据 main#"+fresh.seq+" 的本次记录。",coverage:[{id:"color",claim,ref:"main#"+fresh.seq,evidence:quote}]}:valid),model:m.selection};
      }
      const rejected=rows.find(r=>r.callId==="repair")!;
      assert.ok(rejected);
      assert.match(rejected.text!,mode==="secretFile"||mode==="secretCaveat"?/凭据/:mode==="badArchive"||mode==="badBytes"?/归档|附件/:mode==="emptyCaveat"?/限制|caveats|局限/:/附件|当前要求/);
      if(mode==="badArchive")await f.store.save("delivery-version",oldVersion,oldSample);
      if(mode==="badBytes")await f.store.run("UPDATE blobs SET data=? WHERE id=?",oldBlobRow.data,oldBlob);
      if(mode==="secretFile")await writeFile(path,replacement);
      return {...call("repair-final","task_complete",{...valid,reportBody:body,
        ...(hasFile&&{files:[path]}),...(mode==="secretCaveat"?{caveats:[replacementLimit]}:{caveats:[limit]})}),model:m.selection};
    };
    const done=await f.run(task.id);
    assert.equal(done.status,"done",done.waiting||done.result);assert.equal(n,gap?(extra?4:3):2);
    const v=done.deliveryVersions!.at(-1)!,d=await readDeliveryVersion(f.store,f.employee.employeeId,done,v.id);
    assert.ok(d&&"body" in d);const snap=await f.store.object<any>("delivery-version",v.id);
    assert.equal(d.body,body);assert.equal(d.hostReportCitations?.length,1);
    assert.equal(done.deliveryQuality,"partial");assert.equal(done.deliveryReviewStatus,"host_partial");
    assert.deepEqual(done.caveats,[["replaceCaveat","secretCaveat","doubleCaveat"].includes(mode)?replacementLimit:limit]);assert.deepEqual(snap.reportCaveats,done.caveats);
    if(hasFile){
      assert.equal(snap.files.length,1);assert.equal(snap.files[0].name,"measured.txt");
      assert.equal(Buffer.from((await f.store.blobData(snap.files[0].blob))!.data).toString(),["replaceFiles","secretFile"].includes(mode)?replacement:originalFile);
      if(["omit","exact","double"].includes(mode))assert.equal(snap.files[0].blob,oldBlob);
    }
    if(gap){const old=await f.store.object<any>("delivery-version",oldVersion);assert.equal(old.body,body);assert.match(old.text,/灰色样本未测/);}
    const c=d.hostReportCitations![0];assert.equal(c.text,claim);
    const proof=await deliveryProofSlice(f.store,f.employee.employeeId,done,v.id,c.proofRef,0,"owner",async()=>true);
    assert.ok(proof&&"result" in proof);assert.deepEqual(proof.reportCitationExcerpts,[{claimId:c.claimId,text:quote}]);
    assert.equal(await deliveryProofSlice(f.store,f.employee.employeeId,done,v.id,c.proofRef,0,"outsider",async()=>true),undefined);
  }finally{await f.close();}
});

test("rich report statements bind the visible complete units and actual row context without extra model turns", {timeout:30000},async()=>{
  const f=await fixture();
  try{
    const task=await f.add("帮我整理这份样本记录"),path=join(f.cwd,"rich-record.txt");
    const quotes=["record: stable, not live","code recorded: SQLITE_BUSY","Plan Alpha amount 8 CNY tax not included","Plan Beta amount 12 CNY expires 2026"];
    await writeFile(path,quotes.join("\n"));
    const raw=["目前仅记录 **stable**，不代表当前状态。","查询可能返回 `SQLITE_BUSY`，并非保证成功。","| Alpha | 8 | 不含税，2025 年价格 |","| Beta | 12 | 2026 年到期 |"];
    const visible=["目前仅记录 stable，不代表当前状态。","查询可能返回 SQLITE_BUSY，并非保证成功。","方案：Alpha；金额（元）：8；限制：不含税，2025 年价格","方案：Beta；金额（元）：12；限制：2026 年到期"];
    const imageName="a".repeat(32)+"-0.webp";
    const body=["## 记录","","![样本图]("+imageName+")","",raw[0],"","- "+raw[1],"","| 方案 | 金额（元） | 限制 |","|---|---|---|",raw[2],raw[3]].join("\n");
    let turns=0;
    f.engine.providers.chat=async(_model,_sys,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      assert(!/audit:|delivery-(?:review|preview)/.test(scene||""));
      if(++turns===1)return {...call("read-note","read",{path}),model:_model.selection};
      assert.equal(turns,2,rows.find(r=>r.role==="tool"&&r.callId==="done")?.text);
      const receipt=rows.find(r=>r.role==="tool"&&r.callId==="read-note")!;
      const ref="main#"+receipt.seq;
      const coverage=[...raw.map((claim,i)=>({id:"source-"+i,claim:i===0?visible[0]:claim,ref,evidence:quotes[i]})),
        {id:"unsafe-scalar",claim:"8",ref,evidence:quotes[2]}];
      return {...call("done","task_complete",{summary:"样本结论",reportBody:body,evidence:"依据 "+ref+" 本次记录。",coverage}),model:_model.selection};
    };
    const done=await f.run(task.id);assert.equal(done.status,"done",done.waiting||done.result);assert.equal(turns,2);
    const v=done.deliveryVersions!.at(-1)!,detail=await readDeliveryVersion(f.store,f.employee.employeeId,done,v.id);
    assert(detail&&"text" in detail&&detail.hostAcceptance);
    const a=detail.hostAcceptance;assert.equal(a.semantic,"not_performed");assert.equal(a.coverage?.denominator,null);assert.equal(a.requiredCount,0);
    const citations=detail.hostReportCitations||[];
    assert.deepEqual(citations.map(c=>c.text),visible);
    assert.deepEqual(citations.map(c=>c.surface),["rich_line","rich_list_item","table_row","table_row"]);
    const p=await readHostProofSummary(f.store,f.employee.employeeId,done,v.id,"owner");
    assert(p);assert.equal(p.reportCitations?.length,4);assert.equal(p.reportCitationLocationMisses,1);
    assert.equal(detail.hostReportCitationLocationMisses,1);
    const {partialDigest}=await import("../server/core/partial-delivery");
    const {projectHostReportCitations,validHostProofSummary}=await import("../server/core/host-proof");
    for(const [i,loc] of p.reportCitations!.entries()){
      assert.equal(loc.part,"body");assert.equal(loc.digest,partialDigest(raw[i]));assert.equal(loc.visibleDigest,partialDigest(visible[i]));
      assert.equal(body.slice(loc.start,loc.start+loc.chars),raw[i]);
    }
    const edited=structuredClone(p);edited.reportCitations![0]!.visibleDigest="0".repeat(64);assert(!validHostProofSummary(edited));
    assert(!projectHostReportCitations(p,body,body.replace("金额（元）","金额（美元）") )?.some(c=>c.surface==="table_row"));
    const frozen=await f.store.object<any>("delivery-version",v.id);
    assert(frozen?.body?.includes(raw[0]));
    for(const [i,c] of citations.entries()){
      const page=await deliveryProofSlice(f.store,f.employee.employeeId,done,v.id,c.proofRef,0,"owner",async()=>true);
      assert(page&&"result" in page);
      assert.deepEqual(page.reportCitationExcerpts?.find(e=>e.claimId===c.claimId)?.text,quotes[i]);
      assert.equal(await deliveryProofSlice(f.store,f.employee.employeeId,done,v.id,c.proofRef,0,"other",async()=>true),undefined);
    }
    const {reportReadingModel,readingView,staticReading}=await import("../web/src/report-reading.js");
    const {renderMarkdown}=await import("../web/src/markdown.js");
    const {buildResultHtmlDocument}=await import("../web/src/html-preview.js");
    // A real late archive record changes raw offsets before every citation.
    // It does not modify the immutable publication or gain a new proof ref.
    const work=await f.store.session(done.workSession!);
    const sharp=(await import("sharp")).default;
    const pixels=await sharp({create:{width:2,height:2,channels:3,background:"white"}}).webp().toBuffer();
    const file=await f.store.files.write(work,imageName,pixels);
    const d=await readDeliveryVersion(f.store,f.employee.employeeId,done,v.id);
    assert(d&&"text" in d);
    const resolved=d.text;
    assert.notEqual(resolved,detail.text);assert(resolved.includes(f.store.files.url(file)));
    assert.equal(d.body,detail.body);
    assert.deepEqual(d.hostReportCitations,citations);
    assert.equal((await f.store.object<any>("delivery-version",v.id)).text,frozen.text);
    const model=reportReadingModel(d,d.id),view=readingView(model,resolved);
    assert.equal(view?.items.length,4);
    const html=renderMarkdown(resolved,{report:true,readingMarks:view!.marks}).html;
    assert.match(html,/<strong>stable<\/strong>，不代表当前状态。<button/);
    assert.match(html,/<code>SQLITE_BUSY<\/code>，并非保证成功。<button/);
    assert.match(html,/不含税，2025 年价格<button[^>]+data-report-note="2"/);
    assert.match(html,/2026 年到期<button[^>]+data-report-note="3"/);
    assert(!/8<button/.test(html));
    const reading=staticReading(model,resolved),doc=buildResultHtmlDocument({markdown:resolved,reading});
    assert.equal(reading?.sources.length,4);
    assert(doc.includes(visible[2]));assert(doc.includes(visible[3]));assert(!doc.includes("/proof?"));
  }finally{await f.close();}
});

// The row we decline for a nontransparent first cell still participates in
// the visible-key uniqueness fence. Test the actual final worker publication,
// not just a raw Markdown split or fabricated display model.
for(const [label,other,expected] of [
  ["explicit distinct key","B",true],
  ["ordinary duplicate key","A",false],
  ["link-label duplicate key","[A](https://example.test)",false],
  ["code-only duplicate key","`A`",false],
  ["unconfirmable distinct key","[B](https://example.test)",false],
] as const)test("rich table shared visible identity: "+label,{timeout:30000},async()=>{
 const f=await fixture();
 try{
   const task=await f.add("整理报价记录"),quote="Plan A 8 yuan excludes tax.",path=join(f.cwd,"quote.txt");
   await writeFile(path,quote);
   const row="| A | **8** | 不含税 |";
   const body=["| 方案 | 金额（元） | 限制 |","|---|---|---|",row,"| "+other+" | 9 | 含税 |"].join("\n");
   let turns=0;
   f.engine.providers.chat=async(m,_s,rows)=>{
     if(++turns===1)return {...call("read","read",{path}),model:m.selection};
     assert.equal(turns,2);
     const ref="main#"+rows.find(r=>r.role==="tool"&&r.callId==="read")!.seq;
     return {...call("done","task_complete",{summary:"本次报价记录",reportBody:body,evidence:"读取 "+ref+" 的本次报价。",coverage:[{id:"price",claim:row,ref,evidence:quote}]}),model:m.selection};
   };
   const done=await f.run(task.id);assert.equal(done.status,"done",done.waiting||done.result);assert.equal(turns,2);
   const v=done.deliveryVersions!.at(-1)!,d=await readDeliveryVersion(f.store,f.employee.employeeId,done,v.id);
   assert(d&&"text" in d&&d.hostAcceptance);
   assert.equal(d.hostAcceptance.coverage?.denominator,null);assert.equal(d.hostAcceptance.semantic,"not_performed");
   assert.equal(!!d.hostReportCitations?.length,expected,body);
   if(expected){
     const c=d.hostReportCitations![0]!;
     assert.equal(c.text,"方案：A；金额（元）：8；限制：不含税");
     const page=await deliveryProofSlice(f.store,f.employee.employeeId,done,v.id,c.proofRef,0,"owner",async()=>true);
     assert(page&&"result" in page);assert.equal(page.reportCitationExcerpts?.[0]?.text,quote);
     assert.equal(await deliveryProofSlice(f.store,f.employee.employeeId,done,v.id,c.proofRef,0,"other",async()=>true),undefined);
   }else assert.equal(d.hostReportCitationLocationMisses,1);
 }finally{await f.close();}
});

test("a real task commit performs its bounded frame read once while a foreground write is queued",{timeout:30000},async t=>{
  const f=await fixture();
  const {HostDeliveryGate}=await import("../server/core/host-delivery-gate");
  const {outsideTransaction}=await import("../server/core/db");
  let modelCalls=0,guardDepth=0,guards=0,frameReads=0,entered=false;
  const points=new Map<string,number>();
  const pending:{value?:Promise<unknown>}={};
  try{
    const path=join(f.cwd,"current-source.txt");await writeFile(path,"Actual fixture observation.");
    f.engine.providers.chat=async()=>++modelCalls===1?call("observe","read",{path}):call("finish","task_complete",{summary:"Current source observed.",evidence:"Read current fixture.",deliverableRefs:[]});
    const origAll=f.store.all.bind(f.store),origOne=f.store.one.bind(f.store);
    t.mock.method(f.store,"all",(sql:string,...params:unknown[])=>{
      if(guardDepth&&sql.includes("delivery_frame_kind"))frameReads++;
      return origAll(sql,...params);
    });
    t.mock.method(f.store,"one",(sql:string,...params:unknown[])=>{
      if(guardDepth&&(sql==="SELECT data FROM sessions WHERE id=?"||
          sql==="SELECT employee,data FROM employee_tasks WHERE id=?"||
          sql==="SELECT data FROM objects WHERE kind=? AND id=?"&&["employee","retired-session-context","retired-task-history","task_brief"].includes(String(params[0])))){
        const key=JSON.stringify([sql,...params]);points.set(key,(points.get(key)||0)+1);
      }
      return origOne(sql,...params);
    });
    const check=HostDeliveryGate.prototype.check;
    t.mock.method(HostDeliveryGate.prototype,"check",async function(this:InstanceType<typeof HostDeliveryGate>,...args:Parameters<typeof check>){
      const verdict=await check.apply(this,args),current=verdict.receiptScopeCurrent;
      if(current)verdict.receiptScopeCurrent=async()=>{
        if(!f.store.db.inTransaction)return current();
        guards++;guardDepth++;
        // A real independent DB writer is queued during the final live check.
        // No artificial wait is introduced in the worker.
        if(!pending.value)pending.value=outsideTransaction(()=>f.store.transaction(async()=>{
          entered=true;await f.store.save("fixture-chat","foreground",{accepted:true});
        }));
        try{const result=await current();assert.equal(entered,false);return result;}
        finally{guardDepth--;}
      };
      return verdict;
    });
    const job=await f.add("Read current fixture and report");
    const done=await f.run(job.id);assert.equal(done.status,"done",done.waiting||done.result);
    assert.equal(modelCalls,2);assert.equal(guards,1);
    await pending.value;assert.equal(entered,true);assert.deepEqual(await f.store.object("fixture-chat","foreground"),{accepted:true});
    assert.equal(frameReads,1,"live frame read must be one bounded current statement inside the existing commit");
    assert.equal([...points.values()].some(n=>n>1),false,"same exact scope points repeatedly hold the foreground writer");
  }finally{await pending.value;await f.close();}
});


test("the actual final receipt guard rejects retirement/owner mutation and cancellation around its frame read",{timeout:30000},async t=>{
  const f=await fixture(),{HostDeliveryGate}=await import("../server/core/host-delivery-gate");
  const {Redactor}=await import("../server/core/util");
  let rounds=0,negativeChecks=0,armed:"retire"|"cancel"|undefined,controller:AbortController|undefined,sessionId:string|undefined;
  const rollback=new Error("negative fixture only");
  try{
    const path=join(f.cwd,"actual-source.txt");await writeFile(path,"Fixed source.");
    f.engine.providers.chat=async()=>++rounds===1?call("observe","read",{path}):call("finish","task_complete",{summary:"Read actual source.",evidence:"Fixed source.",deliverableRefs:[]});
    const all=f.store.all.bind(f.store);
    t.mock.method(f.store,"all",async(sql:string,...params:unknown[])=>{
      const rows=await all(sql,...params);
      if(sql.includes("delivery_frame_kind")){
        if(armed==="retire"){
          armed=undefined;
          // Change the live frame after the real SQL read, before returning
          // its old data to the feature read view.
          await f.store.save("retired-session-context",sessionId!,{generation:"new-retirement",whole:true,ids:[],sources:[]});
        }else if(armed==="cancel"){armed=undefined;controller!.abort();}
      }
      return rows;
    });
    const check=HostDeliveryGate.prototype.check;
    t.mock.method(HostDeliveryGate.prototype,"check",async function(this:InstanceType<typeof HostDeliveryGate>,...args:Parameters<typeof check>){
      const verdict=await check.apply(this,args),current=verdict.receiptScopeCurrent;
      if(!current||!("hostChecked" in verdict))return verdict;
      sessionId=args[0].workSession!;
      const root=await f.store.session(sessionId!);
      await assert.rejects(()=>f.store.transaction(async()=>{
        armed="retire";assert.equal(await current(),false);assert.equal(armed,undefined);negativeChecks++;
        throw rollback;
      }),err=>err===rollback);
      await assert.rejects(()=>f.store.transaction(async()=>{
        await f.store.saveSession({...root,ownerId:"unrelated"});
        assert.equal(await current(),false);negativeChecks++;
        throw rollback;
      }),err=>err===rollback);
      controller=new AbortController();
      const cancelGate=new HostDeliveryGate(f.store,root,controller.signal,new Redactor());
      const cancelVerdict=await check.apply(cancelGate,args);assert("hostChecked" in cancelVerdict);
      await assert.rejects(()=>f.store.transaction(async()=>{
        armed="cancel";return cancelVerdict.receiptScopeCurrent!();
      }),{name:"AbortError"});
      assert.equal(armed,undefined);negativeChecks++;
      // The injected changes were rolled back; regular final delivery now
      // performs its own new live verification, not any of the earlier views.
      return verdict;
    });
    const job=await f.add("Read source and report");
    const done=await f.run(job.id);assert.equal(done.status,"done",done.waiting||done.result);assert.equal(rounds,2);
    assert.equal(negativeChecks,3);assert.equal(done.deliveryVersions?.length,1);
    assert.equal(done.hostAcceptance?.kind,"host_checked");
  }finally{armed=undefined;await f.close();}
});
