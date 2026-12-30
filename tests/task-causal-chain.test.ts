import test from "node:test";
import assert from "node:assert/strict";
import {join} from "node:path";
import { Store, type Message, type Session } from "../server/core/store";
import { receiptStates } from "../server/core/receipt-states";
import { receipts } from "../server/core/delivery-review";
import { scopeKey } from "../server/core/coding-receipt-scope";
import type { Task } from "../server/core/employee";

const call=(seq:number,id:string,name:string,args:Record<string,unknown>):Message=>({seq,role:"assistant",calls:[{id,name,arguments:args}]});
const result=(seq:number,id:string,name:string,text:string,extra:Partial<Message>={}):Message=>({seq,role:"tool",callId:id,name,text,...extra});
const cwd=process.cwd(),path=join(cwd,"fake-receipt-result.txt");
const text=(label:string)=>"1|"+label;
const buildStates=(root:Session,task:Task,rows:Message[],children:{session:Session;rows:Message[];after:number}[]=[],checks:{ref:string;subject:string;detail:string}[]=[])=>{
  const raw=new Map();
  const sources=[{session:root,rows,after:task.cycleBoundarySeq||0},...children];
  const proofs=sources.flatMap(({session,rows,after})=>receipts(rows,session.id===root.id?"main":session.id,after,raw,[]));
  return receiptStates(root,task,task.cycleBoundarySeq||0,sources,proofs,checks);
};
test("receipt state uses exact issue/result sequence, retains counterevidence, and fails closed on unknown changes",async t=>{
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
  const nodes=buildStates(root,task,rows);
  assert.equal(nodes.get("main#4")?.selfProduced,true);
  assert.equal(nodes.get("main#4")?.state,"invalidated");
  assert.equal(nodes.get("main#6")?.state,"failure");
  assert.equal(nodes.get("main#8")?.state,"unknown");
  assert.equal(nodes.get("main#10")?.selfProduced,true);
  const parallel:Message[]=[{seq:1,role:"assistant",calls:[{id:"w",name:"write",arguments:{path,content:"x"}},{id:"r",name:"read",arguments:{path}}]},
    result(2,"w","write","已写入"),result(3,"r","read",text("x"))];
  const both=buildStates(root,task,parallel);
  assert.equal(both.get("main#2")?.state,"invalidated");
  const duplicated=buildStates(root,task,[...rows.slice(0,4),call(5,"w","write",{path}),result(6,"w","write","another")]);
  assert.equal(duplicated.get("main#2")?.state,"unknown");
  const opaque=buildStates(root,task,[...rows.slice(0,2),call(3,"private","mcp",{tool:"unknown"}),
    result(4,"private","mcp","private-fixture",{privateResultRef:"opaque"}),
    call(5,"r2","read",{path}),result(6,"r2","read",text("new state"))]);
  assert.ok(!opaque.has("main#4"));
  assert.equal(opaque.get("main#6")?.selfProduced,true);
  assert.equal(opaque.get("main#2")?.state,"invalidated");
  const pending=buildStates(root,task,[...rows.slice(0,2),call(3,"unknown-pending","mcp",{tool:"unknown"}),
    call(4,"again","read",{path}),result(5,"again","read",text("state after unknown launch"))]);
  assert.equal(pending.get("main#2")?.state,"invalidated");
  const late=buildStates(root,task,[...rows.slice(0,2),call(3,"late-change","mcp",{tool:"unknown"}),
    call(4,"early-read","read",{path}),result(5,"early-read","read",text("read while change is pending")),
    result(6,"late-change","mcp","returned later")]);
  assert.equal(late.get("main#5")?.state,"invalidated");
  const other=await store.newSession({taskId:"different",ownerId:"mallory",employeeId:"agent",phaseParent:root.id,phaseRole:"browser_agent",phaseSeq:12});
  const latest={...task,cycleBoundarySeq:4,revision:2};
  const fenced=buildStates(root,latest,rows,[{session:other,after:0,rows}]);
  assert.deepEqual([...fenced.keys()],["main#6","main#8","main#10"]);
});
test("typed browser and process observations never infer initial state, effects or checks from output",async t=>{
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
  const nodes=buildStates(root,task,rows,[],[{ref:"main#10",subject:"npm test",detail:"exit=0"}]);
  assert.equal(nodes.get("main#2")?.state,"invalidated");
  assert.equal(nodes.get("main#4")?.state,"invalidated");
  assert.equal(nodes.get("main#6")?.state,"unknown");
  assert.equal(nodes.get("main#10")?.state,"invalidated");
  assert.equal(nodes.get("main#12")?.state,"failure");
  assert.equal(nodes.get("main#14")?.state,"unknown");
  const launch=[call(1,"launch","bash",{command:"npm test",background:true}),
    result(2,"launch","bash","已按 background=true 在后台启动：job_id=7",{commandReceipt:{scope,identity:"job-identity",job:7,running:true}})];
  const finish=call(3,"poll","bash_poll",{job_id:7});
  const terminal=result(4,"poll","bash_poll","exit=0",{commandReceipt:{scope,identity:"job-identity",job:7,exit:0}});
  const checks=[{ref:"main#4",subject:"npm test",detail:"exit=0"}];
  const exact=buildStates(root,task,[...launch,finish,terminal],[],checks);
  assert.equal(exact.get("main#4")?.state,"observed_at");
  const spoof=buildStates(root,task,[...launch,finish,{...terminal,commandReceipt:{...terminal.commandReceipt,identity:"wrong"}}],[],checks);
  assert.equal(spoof.get("main#4")?.state,"unknown");
  const subsequent=[call(5,"w2","write",{path,content:"x"}),result(6,"w2","write","已写入"),
    call(7,"r2","read",{path}),result(8,"r2","read",text("x"))];
  // Missing host scope cannot be hashed or borrowed from the launch. The
  // authentic terminal identity settles runtime overlap but not workspace proof.
  for(const exit of [0,1]){
    const unknown=buildStates(root,task,[...launch,finish,{...terminal,error:exit!==0,
      commandReceipt:{identity:"job-identity",job:7,exit}},...subsequent],[],[{ref:"main#4",subject:"npm test",detail:"exit=0"}]);
    const e=unknown.get("main#4");
    assert(e);assert.equal(e.state,exit===0?"unknown":"failure");
    assert.equal(unknown.get("main#6")?.state,"observed_at","terminated job no longer blocks observations");
  }
  for(const changed of [{job:8},{identity:"other"},{scope:{...scope,assigned:false}},{scope:{...scope,cwd:"other-workspace"}}]){
    const unknown=buildStates(root,task,[...launch,finish,{...terminal,commandReceipt:{...terminal.commandReceipt,...changed}},...subsequent]);
    assert.equal(unknown.get("main#6")?.state,"invalidated","unproved termination must not release running barrier");
  }
  const duplicated=buildStates(root,task,[...launch,
    call(3,"duplicate","bash",{command:"npm test",background:true}),{...launch[1],seq:4,callId:"duplicate"},
    {...finish,seq:5},{...terminal,seq:6,commandReceipt:{identity:"job-identity",job:7,exit:0}},
    ...subsequent.map(r=>({...r,seq:r.seq!+2}))]);
  assert.equal(duplicated.get("main#8")?.state,"invalidated","ambiguous launch");
  const running=buildStates(root,task,[...launch,call(3,"w2","write",{path,content:"x"}),result(4,"w2","write","已写入"),
    call(5,"r2","read",{path}),result(6,"r2","read",text("x"))]);
  assert.equal(running.get("main#4")?.state,"invalidated");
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
  const observed=buildStates(root,task,[...act,list,listResult,...later]);
  const events=observed;
  assert.equal(events.get("main#2")?.state,"observed_at");
  assert.equal(events.get("main#6")?.state,"observed_at");
  const changed=buildStates(root,task,[...act,list,{...listResult,text:JSON.stringify({tabs:[],pausedByHuman:true})},...later]);
  assert.equal(changed.get("main#2")?.state,"invalidated");
  const invalid=buildStates(root,task,[...act,list,{...listResult,text:'{"unknown":true}'},...later]);
  assert.equal(invalid.get("main#2")?.state,"invalidated");
  const navigation=buildStates(root,task,[...act,list,listResult,...later,
    call(7,"go","browser_tabs",{action:"goto",tab:"tab1",url:"https://example.test/next"}),
    result(8,"go","browser_tabs",JSON.stringify({...view,snapshotId:"s2",url:"https://example.test/next"}))]);
  assert.equal(navigation.get("main#6")?.state,"invalidated");
  assert.equal(navigation.get("main#8")?.state,"observed_at");
});

test("same-path self-written readback remains a local possibility after continuity was broken",async t=>{
  const store=await Store.open(":memory:");t.after(()=>store.close());
  const root=await store.newSession({taskId:"task",ownerId:"alice",employeeId:"agent",cwd,asyncCoordinator:true});
  const task:Task={id:"task",owner:{token:"alice",name:"Alice"},workSession:root.id,text:"local fixture",status:"running",profile:"lightweight",createdAt:100,cwd};
  const rows=[call(1,"w","write",{path,content:"self written"}),result(2,"w","write","written"),
    call(3,"unknown","mcp",{tool:"uncertain"}),result(4,"unknown","mcp","unknown effect"),
    call(5,"r","read",{path}),result(6,"r","read",text("self written")),
    call(7,"other","read",{path:path+".different"}),result(8,"other","read",text("different source"))];
  const states=buildStates(root,task,rows);
  assert.equal(states.get("main#6")?.selfProduced,true);
  assert.equal(states.get("main#8")?.selfProduced,undefined);
});
