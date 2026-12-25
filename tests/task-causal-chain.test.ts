import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type Message, type Session } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { buildCausalLedger, causalSection } from "../server/core/task-causal-chain";
import { DeliveryReview, receipts } from "../server/core/delivery-review";
import { ReviewEvidenceCatalog } from "../server/core/review-evidence-query";
import { Redactor } from "../server/core/util";
import { scopeKey } from "../server/core/coding-receipt-scope";
import { fixturePacket, fixtureReview } from "./model-text-fixture";
import { auditInputManifestKind, readAuditInputManifest, readAuditInputChunk } from "../server/core/audit-input-archive";
import type { Task } from "../server/core/employee";

const call=(seq:number,id:string,name:string,args:Record<string,unknown>):Message=>({seq,role:"assistant",calls:[{id,name,arguments:args}]});
const result=(seq:number,id:string,name:string,text:string,extra:Partial<Message>={}):Message=>({seq,role:"tool",callId:id,name,text,...extra});
const cwd=process.cwd(),path=join(cwd,"fake-causal-result.txt");
const text=(label:string)=>"1|"+label;
const builder=async(store:Store,root:Session,task:Task,rows:Message[],children:{session:Session;rows:Message[];after:number}[]=[],checks:{ref:string;subject:string;detail:string}[]=[])=>{
  const redactor=new Redactor(),raw=new Map();
  const sources=[{session:root,rows,after:task.cycleBoundarySeq||0},...children];
  const proofs=sources.flatMap(({session,rows,after})=>receipts(rows,session.id===root.id?"main":session.id,after,raw,[]));
  const catalog=new ReviewEvidenceCatalog(store,raw,redactor,new AbortController().signal,sources,proofs,[]);
  await catalog.initialize();
  const ledger=buildCausalLedger(root,task,task.cycleBoundarySeq||0,"proposal-hash",undefined,sources,proofs,catalog,checks);
  return {ledger,proofs,report:causalSection(ledger,proofs,new Set(["main#4"]),[{id:"D1"}],"section")};
};
test("causal ledger uses exact issue/result sequence, retains counterevidence, and fails closed on unknown changes",async t=>{
  const store=await Store.open(":memory:");t.after(()=>store.close());
  const root=await store.newSession({taskId:"task",ownerId:"alice",employeeId:"agent",cwd,asyncCoordinator:true});
  const task:Task={id:"task",owner:{token:"alice",name:"Alice"},workSession:root.id,text:"local report",status:"running",profile:"lightweight",createdAt:100,cwd};
  const rows=[
    call(1,"w","write",{path,content:"after"}),result(2,"w","write","已写入"),
    call(3,"r","read",{path}),result(4,"r","read",text("after")),
    call(5,"err","mcp",{tool:"sample"}),result(6,"err","mcp","failure",{error:true}),
    call(7,"retry","mcp",{tool:"sample"}),result(8,"retry","mcp",'{"ok":true}'),
    call(9,"later","read",{path}),result(10,"later","read",text("unrelated")),
  ];
  const {ledger,report}=await builder(store,root,task,rows);
  const nodes=new Map(ledger.events.map(e=>[e.ref,e]));
  assert.equal(nodes.get("main#4")?.after,"main#2");
  assert.equal(nodes.get("main#4")?.relation,"read_after_write");
  assert.equal(nodes.get("main#4")?.state,"invalidated");
  assert.equal(nodes.get("main#4")?.invalidatedBy,"main#6");
  assert.equal(nodes.get("main#6")?.state,"failure");
  assert.equal(nodes.get("main#8")?.result,"tool_returned_effect_unknown");
  assert.equal(nodes.get("main#10")?.after,undefined,"unknown write invalidates continuity");
  assert.equal(report.proposedConclusion.state,"pending_review");
  assert.deepEqual(report.proposedConclusion.authorRefs,["main#4"]);
  assert.equal(report.failures,1);assert.equal(report.shownFailures,1);
  assert(!JSON.stringify(report).includes(path));
  assert(JSON.stringify(report).length<=5200);
  const many:Message[]=[];
  for(let i=1;i<=80;i++){many.push(call(i*2-1,"r"+i,"read",{path}),result(i*2,"r"+i,"read",text("value"+i)));}
  const bounded=await builder(store,root,task,many);
  assert.equal(bounded.report.total,80);
  assert.equal(bounded.report.omitted,80-bounded.report.shown);assert(bounded.report.omitted>0);
  assert(JSON.stringify(bounded.report).length<=5200);
  const parallel:Message[]=[{seq:1,role:"assistant",calls:[{id:"w",name:"write",arguments:{path,content:"x"}},{id:"r",name:"read",arguments:{path}}]},
    result(2,"w","write","已写入"),result(3,"r","read",text("x"))];
  const both=await builder(store,root,task,parallel);
  assert.equal(both.ledger.events.find(e=>e.ref==="main#3")?.after,undefined,"append order is not launch causality");
  const duplicated=await builder(store,root,task,[...rows.slice(0,4),call(5,"w","write",{path}),result(6,"w","write","another")]);
  assert.equal(duplicated.ledger.events.find(e=>e.ref==="main#4")?.after,undefined,"duplicated call identity cannot prove a link");
  const opaque=await builder(store,root,task,[...rows.slice(0,2),call(3,"private","mcp",{tool:"unknown"}),
    result(4,"private","mcp","private-fixture",{privateResultRef:"opaque"}),
    call(5,"r2","read",{path}),result(6,"r2","read",text("new state"))]);
  assert(!opaque.ledger.events.some(e=>e.ref==="main#4"));
  assert.equal(opaque.ledger.events.find(e=>e.ref==="main#6")?.after,undefined);
  assert.equal(opaque.ledger.events.find(e=>e.ref==="main#2")?.state,"invalidated");
  const pending=await builder(store,root,task,[...rows.slice(0,2),call(3,"unknown-pending","mcp",{tool:"unknown"}),
    call(4,"again","read",{path}),result(5,"again","read",text("state after unknown launch"))]);
  assert.equal(pending.ledger.events.find(e=>e.ref==="main#5")?.after,undefined,"unreturned potentially mutating call cannot establish continuous state");
  const late=await builder(store,root,task,[...rows.slice(0,2),call(3,"late-change","mcp",{tool:"unknown"}),
    call(4,"early-read","read",{path}),result(5,"early-read","read",text("read while change is pending")),
    result(6,"late-change","mcp","returned later")]);
  assert.equal(late.ledger.events.find(e=>e.ref==="main#5")?.after,undefined,"an eventual return does not retroactively establish a known state at observation time");
  const unavailable=await builder(store,root,task,[call(1,"secret","read",{path}),
    result(2,"secret","read","bounded preview",{reviewEvidence:{id:"omitted",digest:"a".repeat(64),chars:999,state:"sensitive_omitted"}})]);
  assert.equal(unavailable.report.events[0].evidence,"sensitive_omitted");
  assert.equal(unavailable.report.events[0].queryable,false);
  const other=await store.newSession({taskId:"different",ownerId:"mallory",employeeId:"agent",phaseParent:root.id,phaseRole:"browser_agent",phaseSeq:12});
  const latest={...task,cycleBoundarySeq:4,revision:2};
  const fenced=await builder(store,root,latest,rows,[{session:other,after:0,rows}]);
  assert(fenced.ledger.events.every(e=>e.ref.startsWith("main#")&&Number(e.ref.slice(5))>4));
  assert.notEqual(fenced.ledger.frame.scope,ledger.frame.scope);
});
test("causal typed browser and process observations never infer initial state, effects or checks from output",async t=>{
  const store=await Store.open(":memory:");t.after(()=>store.close());
  const root=await store.newSession({taskId:"task",ownerId:"alice",employeeId:"agent",cwd,asyncCoordinator:true});
  const task:Task={id:"task",owner:{token:"alice",name:"Alice"},workSession:root.id,text:"local checks",status:"running",profile:"lightweight",createdAt:100,cwd};
  const view={tab:"tab1",snapshotId:"s1",url:"https://example.test",text:"synthetic"};
  const scope={workspace:scopeKey({side:"cloud",cwd,windows:false},cwd),cwd:"",assigned:true,windows:false};scope.cwd=scope.workspace;
  const rows=[
    call(1,"act","browser_act",{tab:"tab1",snapshotId:"invented",steps:[{op:"click",id:1}]}),
    result(2,"act","browser_act",JSON.stringify({...view,ok:true,completed:1,actions:[{}]})),
    call(3,"view","browser_view",{tab:"tab1"}),result(4,"view","browser_view",JSON.stringify(view)),
    call(5,"load","browser_act",{tab:"tab1",steps:[{op:"wait",ms:1}]}),
    result(6,"load","browser_act",JSON.stringify({...view,ok:true,completed:1,actions:[{}],loadingHint:"still loading"})),
    call(7,"w","write",{path,content:"x"}),result(8,"w","write","已写入"),
    call(9,"check","bash",{command:"npm test"}),result(10,"check","bash","checks done",{commandReceipt:{scope,exit:0}}),
    call(11,"err","bash",{command:"npm test"}),result(12,"err","bash","failed",{commandReceipt:{scope,exit:1},error:true}),
    call(13,"fake","bash",{command:"echo exit=0"}),result(14,"fake","bash","exit=0"),
  ];
  const {ledger}=await builder(store,root,task,rows,[],[{ref:"main#10",subject:"npm test",detail:"exit=0"}]);
  const nodes=new Map(ledger.events.map(e=>[e.ref,e]));
  assert.equal(nodes.get("main#2")?.initial,"unknown");
  assert.equal(nodes.get("main#2")?.kind,"action_observation");
  assert.equal(nodes.get("main#4")?.relation,"same_tab_observed_later");
  assert.equal(nodes.get("main#6")?.kind,"action");
  assert.equal(nodes.get("main#6")?.state,"unknown");
  assert.equal(nodes.get("main#10")?.relation,"check_launched_after_edit");
  assert.equal(nodes.get("main#10")?.state,"invalidated");
  assert.equal(nodes.get("main#12")?.state,"failure");
  assert.equal(nodes.get("main#14")?.kind,"unknown");
  assert.equal(nodes.get("main#14")?.result,"tool_returned_effect_unknown");
  const launch=[call(1,"launch","bash",{command:"npm test",background:true}),
    result(2,"launch","bash","已按 background=true 在后台启动：job_id=7",{commandReceipt:{scope,identity:"job-identity",job:7,running:true}})];
  const finish=call(3,"poll","bash_poll",{job_id:7});
  const terminal=result(4,"poll","bash_poll","exit=0",{commandReceipt:{scope,identity:"job-identity",job:7,exit:0}});
  const exact=await builder(store,root,task,[...launch,finish,terminal]);
  assert.equal(exact.ledger.events.find(e=>e.ref==="main#4")?.relation,"job_completed");
  const spoof=await builder(store,root,task,[...launch,finish,{...terminal,commandReceipt:{...terminal.commandReceipt,identity:"wrong"}}]);
  assert.equal(spoof.ledger.events.find(e=>e.ref==="main#4")?.relation,undefined);
  const running=await builder(store,root,task,[...launch,call(3,"w2","write",{path,content:"x"}),result(4,"w2","write","已写入"),
    call(5,"r2","read",{path}),result(6,"r2","read",text("x"))]);
  assert.equal(running.ledger.events.find(e=>e.ref==="main#6")?.after,undefined,"running process may mutate the workspace");
});
async function fixture(t:TestContext) {
  const dir=await mkdtemp(join(tmpdir(),"vega-causal-")),db=join(dir,"state.sqlite");
  const store=await Store.open(db);
  const engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;
  t.after(async()=>{await engine.close();await store.close();await rm(dir,{recursive:true,force:true});});
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
  await store.put("config",{model:"p/m",scenes:{lightweight:["p/m"],audit:["p/a"]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",
    models:{m:{limit:{context:128000,output:8192}},a:{limit:{context:128000,output:8192}}}}}});
  const emp=await engine.employee.for((await engine.employee.create({name:"causal",cwd:dir},"owner")).id);
  const actor={source:"ui_control" as const,actorId:"owner"};
  const save=(fields:Record<string,unknown>,who=actor)=>emp.control({action:"settings",...fields},undefined,true,undefined,who);
  return {dir,store,engine,emp,actor,save};
}
test("real Engine and SQLite: causal review opt-in uses exact host policy, links receipt, preserves diagnostic and does not execute extra tools", {timeout:60000},async t=>{
  const f=await fixture(t);
  const {dir,store,engine,emp,save,actor}=f;
  assert.equal((await emp.profile()).experimentalCausalChain,undefined);
  await save({deliveryReviewMode:"strict",experimentalCausalChain:true});
  await assert.rejects(save({experimentalCausalChain:false},{...actor,actorId:"other"}),/管理权限/);
  await assert.rejects(save({experimentalCausalChain:"true"}),/布尔值/);
  assert.equal((await emp.profile()).experimentalCausalChain,true);
  const local=join(dir,"report.txt");
  let taskId="",work=0,audit=0,found=false,cite="",ref="",linkRef="";
  let auditFailure: unknown;
  const value="CAUSAL_SYNTHETIC_VALUE",source=join(dir,"source.txt");
  await writeFile(source,value);
  engine.providers.chat=async(model,_system,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
    if(scene==="delivery-review"){
      audit++;try {
      const p=fixturePacket(rows.at(-1)!.text!);
      if(audit===1){
        const chain=p.causalChain;
        assert(chain?.version==="causal-index-v1");
        const link=chain.events.find((e:any)=>e.ref===linkRef);
        assert(link?.relation==="read_after_write",JSON.stringify(chain));
        assert(link.after!==ref);assert.equal(chain.proposedConclusion.state,"pending_review");
        const current=(await emp.findTask(taskId))!,root=await store.session(current.workSession!);
        const manifests=await store.all("SELECT id FROM objects WHERE kind=?",auditInputManifestKind(root.id));
        assert.equal(manifests.length,1);
        const archive=await readAuditInputManifest(store,root,manifests[0].id);
        assert(archive?.state==="recorded");
        const component=archive.components.at(-1)!;
        let captured="";for(let i=0;i<component.pages;i++)captured+=(await readAuditInputChunk(store,root,manifests[0].id,component.index,i))!.text;
        assert.deepEqual(fixturePacket(captured).causalChain,chain);
        assert(!captured.includes(dir),"authorized diagnostic omits machine paths");
        assert(component.redacted,"archive reports actual redaction");
        return {role:"assistant",text:"READ "+ref+" 0"};
      }
      assert.equal(audit,2);
      assert(p.snapshotRead?.result.includes(value));
      cite=p.snapshotRead.cite;found=true;
      return {role:"assistant",text:fixtureReview(rows.at(-1)!.text!,{passed:true,basis:"receipts",refs:[cite],missing:[]})};
      }catch(error){auditFailure=error;throw error;}
    }
    if(++work===1)return {role:"assistant",calls:[{id:"source",name:"read",arguments:{path:source}}]};
    if(work===2)return {role:"assistant",calls:[{id:"write",name:"write",arguments:{path:local,content:value}}]};
    if(work===3)return {role:"assistant",calls:[{id:"read",name:"read",arguments:{path:local}}]};
    assert.equal(work,4);
    const current=(await emp.findTask(taskId))!;
    const receipts=(await store.messages(current.workSession!)).filter(r=>r.role==="tool"&&r.name==="read");
    assert.equal(receipts.length,2);
    assert(receipts.every(r=>r.text?.includes(value)));ref="main#"+receipts[0].seq;linkRef="main#"+receipts[1].seq;
    // Providers cannot author the host flag.
    return {role:"assistant",calls:[{id:"done",name:"task_complete",arguments:{summary:"报告已读取",evidence:ref}}]};
  };
  const created=(await emp.execute("",{action:"add",kind:"todo",text:"读取本地样本，保存文字报告并读取核对"})).value.id;
  taskId=created;await emp.update(s=>{emp.task(s,created).status="running";});emp.busy.set(created,{session:"",computer:false});
  await emp.run((await emp.findTask(created))!);
  const done=(await emp.findTask(created))!;
  if(auditFailure)throw auditFailure;
  assert.equal(done.status,"done",JSON.stringify({waiting:done.waiting,error:done.error,work,audit,rows:(await store.messages(done.workSession!)).slice(-12).map(r=>[r.role,r.name,r.text?.slice(0,400),r.calls])}));
  assert.equal(work,4);assert.equal(audit,2);assert(found);
  const all=await store.messages(done.workSession!);
  assert.equal(all.filter(r=>r.role==="tool"&&r.name==="write").length,1);
  assert.equal(all.filter(r=>r.role==="tool"&&r.name==="read").length,2);
  assert.equal(all.find(r=>r.role==="assistant"&&r.calls?.some(c=>c.name==="task_complete"))?.experimentalCausalChain,true);
  await save({experimentalCausalChain:false,experimentalProgressiveQuery:true});
  assert.equal((await emp.profile()).experimentalCausalChain,undefined);
  assert.equal((await emp.profile()).deliveryReviewMode,"strict");
  assert.equal((await emp.profile()).experimentalProgressiveQuery,true);
});

test("disabled and legacy-off proposals have identical host provider bytes; review OFF cannot start causal audit", {timeout:30000},async t=>{
  const f=await fixture(t);
  const {engine,store,emp,save}=f;
  const root=await store.newSession({taskId:"same-fixture",ownerId:"owner",employeeId:emp.employeeId,cwd:f.dir,asyncCoordinator:true});
  const task:Task={id:"same-fixture",owner:{token:"",name:"owner"},workSession:root.id,text:"Verify local fixture",status:"running",profile:"lightweight",createdAt:10,cwd:f.dir};
  const row1=await store.append(root.id,{role:"assistant",calls:[{id:"r",name:"read",arguments:{path:join(f.dir,"source.txt")}}]});
  const row2=await store.append(root.id,{role:"tool",callId:"r",name:"read",text:"1|observed value"});
  const ref="main#"+row2.seq;
  const delivery={summary:"observed value",body:"",evidence:ref,files:[],waived:[]};
  const signature:string[]=[];
  engine.providers.chat=async(model,system,rows,defs,_signal,_emit,key,cache,_defer,_scope,scene)=>{
    assert.equal(scene,"delivery-review");const packet=fixturePacket(rows.at(-1)!.text!);assert(!packet.causalChain);
    signature.push(JSON.stringify([model.selection,system,rows,defs,key,cache]));
    return {role:"assistant",text:fixtureReview(rows.at(-1)!.text!,{passed:true,basis:"receipts",refs:[ref],missing:[]})};
  };
  for(const policy of [undefined,false]){
    if(policy!==undefined)await save({experimentalCausalChain:policy});
    const audit=(engine as any).makeDeliveryReview(root,new AbortController().signal,await engine.config(root),()=>{},new Redactor()) as DeliveryReview;
    const verdict=await audit.check(task,[row1,row2],delivery);
    assert(verdict.passed);
  }
  assert.equal(signature.length,2);assert.equal(signature[0],signature[1],"explicitly disabled and legacy absent send byte-identical system/history/tools/cache key");
  // Flag is independent of review mode. Model-written host metadata is ignored.
  await save({experimentalCausalChain:true,deliveryReviewMode:"off"});
  let worker=0;
  engine.providers.chat=async(_m,_s,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
    assert.notEqual(scene,"delivery-review");assert(!rows.some(r=>r.text?.includes("causal-index-v1")));
    assert.equal(++worker,1);
    return {role:"assistant",experimentalCausalChain:true,calls:[{id:"submit",name:"task_complete",arguments:{summary:"纯写作文本",evidence:"No outside claims."}}]};
  };
  const id=(await emp.execute("",{action:"add",kind:"todo",text:"写一段虚构对话"})).value.id;
  await emp.update(s=>{emp.task(s,id).status="running";});emp.busy.set(id,{session:"",computer:false});
  await emp.run((await emp.findTask(id))!);
  const finished=(await emp.findTask(id))!;
  assert.equal(finished.status,"done");assert.equal(worker,1);assert.equal(finished.deliveryReviewStatus,"skipped_by_setting");
  assert.equal((await store.messages(finished.workSession!)).find(r=>r.role==="assistant"&&r.calls?.[0]?.name==="task_complete")?.experimentalCausalChain,undefined);
});

test("private deferred proposal freezes causal opt-in and retains it through the durable job even after turning the setting off", {timeout:30000},async t=>{
  const {store,engine,emp,save}=await fixture(t);
  await save({experimentalCausalChain:true,deliveryReviewMode:"auto"});
  const request="撰写一份仅供我自己参考的草稿";
  const chat=await emp.chat("owner"),user=await store.append(chat.id,{role:"user",actorId:"owner",text:request});
  const id=(await emp.execute("",{action:"add",kind:"todo",text:request})).value.id;
  await emp.updateTask(id,task=>{task.chatSource={session:chat.id,seq:user.seq!};task.creatorId="owner";task.status="running";});
  let worker=0,audit=0;let failure:unknown;
  engine.providers.chat=async(_m,_s,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
    if(scene==="delivery-review"){
      audit++;
      try {const packet=fixturePacket(rows.at(-1)!.text!);
        assert.equal(packet.causalChain?.version,"causal-index-v1");
        assert.equal(packet.causalChain.total,0);
        return {role:"assistant",text:fixtureReview(rows.at(-1)!.text!,{passed:true,basis:"answer",refs:[],missing:[]})};
      }catch(e){failure=e;throw e;}
    }
    assert.equal(++worker,1);
    return {role:"assistant",calls:[{id:"submit",name:"task_complete",arguments:{summary:"本地草稿。",evidence:"纯文本草稿。"}}]};
  };
  emp.busy.set(id,{session:"",computer:false});
  await emp.run((await emp.findTask(id))!);
  const pending=(await emp.findTask(id))!,pointer=pending.pendingDeliveryReview!;
  assert(pointer);assert.equal(pending.status,"review_paused");assert.equal(audit,0);
  const job=await store.object<any>("adaptive-delivery-review",id);
  assert.equal(job.proposal.causalChain,true);
  await save({experimentalCausalChain:false});
  await (emp as any).runAdaptiveReview(id,pointer.id,new AbortController().signal);
  if(failure)throw failure;
  assert.equal((await emp.findTask(id))!.status,"done");assert.equal(worker,1);assert.equal(audit,1);
  assert.equal((await emp.profile()).experimentalCausalChain,undefined);
});

test("synthetic A/B: exact same-tab causal link removes repeated FIND pages, both independently read original action and conclusion", {timeout:30000},async t=>{
  const store=await Store.open(":memory:");t.after(()=>store.close());
  const root=await store.newSession({taskId:"task",ownerId:"owner",employeeId:"agent",asyncCoordinator:true});
  const task:Task={id:"task",owner:{token:"owner",name:"owner"},workSession:root.id,text:"Confirm a target operation using its actual observation",status:"running",profile:"lightweight",createdAt:1,cwd:process.cwd()};
  const tab="shared-fixture-tab",url="https://example.test/a";
  async function append(name:string,args:Record<string,unknown>,value:Record<string,unknown>,id:string){
    await store.append(root.id,{role:"assistant",calls:[{id,name,arguments:args}]});
    return await store.append(root.id,{role:"tool",name,callId:id,text:JSON.stringify(value)});
  }
  for(let i=0;i<24;i++)await append("browser_view",{tab},{tab,snapshotId:"before"+i,url,text:"earlier synthetic state"},"before"+i);
  const action=await append("browser_act",{tab,steps:[{op:"click",id:1}]},{tab,snapshotId:"action",url,text:"ACTION_SENTINEL",ok:true,completed:1,actions:[{}]},"action");
  for(let i=0;i<38;i++)await append("browser_view",{tab},{tab,snapshotId:"after"+i,url,text:"later observation"},"after"+i);
  const final=await append("browser_view",{tab},{tab,snapshotId:"final",url,text:"FINAL_SENTINEL"},"final");
  const actionRef="main#"+action.seq,finalRef="main#"+final.seq,rows=await store.messages(root.id);
  const stats:{on:boolean;calls:number;find:number;read:number}[]=[];
  for(const on of [false,true]){
    const stat={on,calls:0,find:0,read:0};stats.push(stat);
    let finalCite="",actionCite="";
    const review=new DeliveryReview(store,root,new AbortController().signal,async(input)=>{
      stat.calls++;
      const p=fixturePacket(input);
      if(stat.calls===1){
        assert.equal(Boolean(p.causalChain),on);
        const chosen=p.receipts?.find((r:any)=>r.ref===finalRef);
        assert(chosen);assert(JSON.stringify(chosen.result).includes("FINAL_SENTINEL"));finalCite=chosen.cite;
        assert(!p.receipts?.some((r:any)=>r.ref===actionRef),"action is outside bounded first packet");
        if(on){
          const e=p.causalChain.events.find((e:any)=>e.ref===finalRef);
          assert.equal(e.after,actionRef);assert.equal(e.relation,"same_tab_observed_later");
          stat.read++;return "READ "+e.after+" 0";
        }
        stat.find++;return "FIND "+tab;
      }
      if(on){
        assert.equal(p.snapshotRead.ref,actionRef);assert(p.snapshotRead.result.includes("ACTION_SENTINEL"));
        actionCite=p.snapshotRead.cite;
      }else{
        const hit=p.snapshotRead.hits.find((h:any)=>h.ref===actionRef&&h.result.includes("ACTION_SENTINEL"));
        if(!hit){assert(p.snapshotRead.nextCursor);stat.find++;return "FIND NEXT "+p.snapshotRead.nextCursor;}
        actionCite=hit.cite;
      }
      assert(actionCite&&finalCite);return JSON.stringify({passed:true,basis:"receipts",refs:[actionCite,finalCite],missing:[]});
    },new Redactor());
    const verdict=await review.check(task,rows,{summary:"Target observation",body:"Final visible result",evidence:finalRef,files:[],waived:[],...(on&&{causalChain:true})});
    assert(verdict.passed,JSON.stringify(verdict));
    assert.deepEqual(new Set(verdict.refs),new Set([actionRef,finalRef]));
  }
  assert(stats[0].find>1,JSON.stringify(stats));
  assert.equal(stats[1].read,1);assert.equal(stats[1].find,0);assert(stats[1].calls<stats[0].calls,JSON.stringify(stats));
  assert.equal((await store.messages(root.id)).length,rows.length,"neither reviewer repeats business actions");
  t.diagnostic("Synthetic retrieval calls (not live-model latency): "+JSON.stringify(stats));
});
