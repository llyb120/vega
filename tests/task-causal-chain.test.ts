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
import { receipts } from "../server/core/delivery-review";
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
  const subsequent=[call(5,"w2","write",{path,content:"x"}),result(6,"w2","write","已写入"),
    call(7,"r2","read",{path}),result(8,"r2","read",text("x"))];
  // Missing host scope cannot be hashed or borrowed from the launch. The
  // authentic terminal identity settles runtime overlap but not workspace proof.
  for(const exit of [0,1]){
    const unknown=await builder(store,root,task,[...launch,finish,{...terminal,error:exit!==0,
      commandReceipt:{identity:"job-identity",job:7,exit}},...subsequent],[],[{ref:"main#4",subject:"npm test",detail:"exit=0"}]);
    const e=unknown.ledger.events.find(e=>e.ref==="main#4");
    assert(e);assert.equal(e.state,exit===0?"unknown":"failure");
    assert.equal(e.result,"exit="+exit);assert.equal(e.relation,undefined);assert.equal(e.after,undefined);
    assert.equal(unknown.ledger.events.find(e=>e.ref==="main#8")?.relation,"read_after_write","terminated job is not a ghost running barrier");
  }
  for(const changed of [{job:8},{identity:"other"},{scope:{...scope,assigned:false}},{scope:{...scope,cwd:"other-workspace"}}]){
    const unknown=await builder(store,root,task,[...launch,finish,{...terminal,commandReceipt:{...terminal.commandReceipt,...changed}},...subsequent]);
    assert.equal(unknown.ledger.events.find(e=>e.ref==="main#4")?.relation,undefined);
    assert.equal(unknown.ledger.events.find(e=>e.ref==="main#8")?.relation,undefined,"unproved termination must not release running barrier");
  }
  const duplicated=await builder(store,root,task,[...launch,
    call(3,"duplicate","bash",{command:"npm test",background:true}),{...launch[1],seq:4,callId:"duplicate"},
    {...finish,seq:5},{...terminal,seq:6,commandReceipt:{identity:"job-identity",job:7,exit:0}},
    ...subsequent.map(r=>({...r,seq:r.seq!+2}))]);
  assert.equal(duplicated.ledger.events.find(e=>e.ref==="main#6")?.relation,undefined);
  assert.equal(duplicated.ledger.events.find(e=>e.ref==="main#10")?.relation,undefined,"ambiguous job identities cannot settle either launch");
  const running=await builder(store,root,task,[...launch,call(3,"w2","write",{path,content:"x"}),result(4,"w2","write","已写入"),
    call(5,"r2","read",{path}),result(6,"r2","read",text("x"))]);
  assert.equal(running.ledger.events.find(e=>e.ref==="main#6")?.after,undefined,"running process may mutate the workspace");
});
test("pure tab inventory does not invalidate observations; actual navigation, unknown state and human mutation still do",async t=>{
  const store=await Store.open(":memory:");t.after(()=>store.close());
  const root=await store.newSession({taskId:"task",ownerId:"alice",employeeId:"agent",cwd,asyncCoordinator:true});
  const task:Task={id:"task",owner:{token:"alice",name:"Alice"},workSession:root.id,text:"page inspection",status:"running",profile:"lightweight",createdAt:100,cwd};
  const view={tab:"tab1",snapshotId:"s1",url:"https://example.test",text:"actual receipt"};
  const act=[call(1,"act","browser_act",{tab:"tab1",steps:[{op:"click",id:1}]}),
    result(2,"act","browser_act",JSON.stringify({...view,ok:true,completed:1,actions:[{}]}))];
  const list=call(3,"list","browser_tabs",{action:"list"});
  const listResult=result(4,"list","browser_tabs",JSON.stringify({tabs:[{tag:"tab1",title:"actual list"}]}));
  const later=[call(5,"view","browser_view",{tab:"tab1"}),result(6,"view","browser_view",JSON.stringify(view))];
  const observed=await builder(store,root,task,[...act,list,listResult,...later]);
  const events=new Map(observed.ledger.events.map(e=>[e.ref,e]));
  assert.equal(events.get("main#2")?.state,"observed_at");
  assert.equal(events.get("main#6")?.relation,"same_tab_observed_later");
  assert.equal(events.get("main#6")?.after,"main#2");
  const changed=await builder(store,root,task,[...act,list,{...listResult,text:JSON.stringify({tabs:[],pausedByHuman:true})},...later]);
  assert.equal(changed.ledger.events.find(e=>e.ref==="main#2")?.state,"invalidated");
  assert.equal(changed.ledger.events.find(e=>e.ref==="main#6")?.after,undefined);
  const invalid=await builder(store,root,task,[...act,list,{...listResult,text:'{"unknown":true}'},...later]);
  assert.equal(invalid.ledger.events.find(e=>e.ref==="main#2")?.state,"invalidated");
  const navigation=await builder(store,root,task,[...act,list,listResult,...later,
    call(7,"go","browser_tabs",{action:"goto",tab:"tab1",url:"https://example.test/next"}),
    result(8,"go","browser_tabs",JSON.stringify({...view,snapshotId:"s2",url:"https://example.test/next"}))]);
  assert.equal(navigation.ledger.events.find(e=>e.ref==="main#6")?.state,"invalidated");
  assert.equal(navigation.ledger.events.find(e=>e.ref==="main#8")?.kind,"action_observation");
  assert.equal(navigation.ledger.events.find(e=>e.ref==="main#8")?.state,"observed_at");
});

test("same-path self-written readback remains a local possibility after continuity was broken",async t=>{
  const store=await Store.open(":memory:");t.after(()=>store.close());
  const root=await store.newSession({taskId:"task",ownerId:"alice",employeeId:"agent",cwd,asyncCoordinator:true});
  const task:Task={id:"task",owner:{token:"alice",name:"Alice"},workSession:root.id,text:"local fixture",status:"running",profile:"lightweight",createdAt:100,cwd};
  const rows=[call(1,"w","write",{path,content:"self written"}),result(2,"w","write","written"),
    call(3,"unknown","mcp",{tool:"uncertain"}),result(4,"unknown","mcp","unknown effect"),
    call(5,"r","read",{path}),result(6,"r","read",text("self written")),
    call(7,"other","read",{path:path+".different"}),result(8,"other","read",text("different source"))];
  const {ledger}=await builder(store,root,task,rows);
  assert.equal(ledger.events.find(e=>e.ref==="main#6")?.selfProduced,true);
  assert.equal(ledger.events.find(e=>e.ref==="main#6")?.relation,undefined,"no invented continuous causal relation across unknown mutation");
  assert.equal(ledger.events.find(e=>e.ref==="main#8")?.selfProduced,undefined);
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
