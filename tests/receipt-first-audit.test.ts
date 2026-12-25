import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DeliveryReview, decisionFields, parseDecision, type Proof } from "../server/core/delivery-review";
import { ReviewReferences } from "../server/core/review-references";
import { receiptNamespaces } from "../server/core/delivery-evidence";
import { reviewFirstPacket, receiptWindows } from "../server/core/review-first-packet";
import { Store, type Message } from "../server/core/store";
import { type Task } from "../server/core/employee";
import { Redactor } from "../server/core/util";
import { fixturePacket } from "./model-text-fixture";
import type { ReviewAttempt } from "../server/core/review-requests";

const verdict=(refs:string[],fact:string,tag="FACT")=>[
  "REVIEW\tPASS","BASIS\treceipts",["REFS",...refs].join("\t"),tag+"\t"+fact,"END",
].join("\n");

test("PASS explanations cannot contribute authority, claims, missing receipts or altered scope",()=>{
  const rows:Proof[]=Array.from({length:4},(_,i)=>({ref:"main#"+(i+10),ok:i!==2,tool:"read",result:"observed"}));
  const citations = new ReviewReferences(rows,receiptNamespaces(rows));
  const parse=(raw:string,valid=rows.map(p=>p.ref))=>parseDecision(decisionFields(raw,citations,true), new Set(valid),[],"");
  const pass=verdict(["R1","R2"],"A confirmed observation.\tR2");
  assert.deepEqual(parse(pass),{passed:true,basis:"receipts",refs:["main#10","main#11"],missing:[]});
  for(const raw of [verdict(["R1"],"Not declared\tR2"),verdict(["R3"],"Failed\tR3"),
    verdict(["R99"],"Not issued\tR99"),verdict(["R1"],"Not an alias\tmain#10"),verdict(["R1"],"no ref"),
    verdict(["R1"],"duplicate\tR1\tR1"),pass.replace("END","LIMIT\t1\twhatever\nEND"),
    pass.replace("END","MISSING\tgap\nEND"),pass.replace("END","REPAIR\t1\tquote\nEND"),
    pass.replace(/\nEND$/,"")]) assert.throws(()=>parse(raw));
  assert.throws(()=>parse(pass,["main#10"]));
  assert.throws(()=>parseDecision(decisionFields(pass,citations,true),new Set(rows.map(p=>p.ref)),[{id:"g1",reason:"unresolved"}],""));
});

test("first-packet index cannot give stale refs or failed tool text a successful cite",()=>{
  const proofs:Proof[]=[
    {ref:"main#2",tool:"bash",ok:true,result:"invoice ledger: sample"},
    {ref:"main#3",tool:"bash",ok:false,result:"invoice ledger: failed"},
    {ref:"main#4",tool:"read",ok:true,result:"invoice ledger: draft",readBackOf:"main#1"},
  ];
  const p=reviewFirstPacket("invoice ledger sample main#2\nfailed main#3\ndraft main#4\ninvoice ledger main#999",proofs,new Map(),new Map())!;
  assert.deepEqual(p.links.map(x=>x.named),[["main#2"],["main#3"],["main#4"],undefined]);
  assert.deepEqual(p.links.at(-1),{line:4,unavailable:1},"explicit missing receipt is never replaced by a similar one");
  const w=receiptWindows("header "+"L".repeat(4200)+" filtered=true sampleCount=5 "+"R".repeat(4500),new Set(["samplecount"]))!;
  assert(w.excerpts.some(r=>r.text.includes("filtered=true sampleCount=5")));
  assert(w.excerpts.reduce((n,r)=>n+r.text.length,0)<1500);
  assert(!reviewFirstPacket("x\n".repeat(25),proofs,new Map(),new Map()));
});

async function replay(t:TestContext,{overclaim=false,dryOnly=false,scheduled=false}={}) {
  const store=await Store.open(":memory:");t.after(()=>store.close());
  const session=await store.newSession({ownerId:"owner",employeeId:"bot",taskId:"task",asyncCoordinator:true,modelTextV1:true});
  const task:Task={id:"task",text:"按实际范围核对状态，确认测试通知结果。",profile:"lightweight",status:"running",
    createdAt:Date.now(),cwd:process.cwd(),workSession:session.id,owner:{token:"owner",name:"owner"},
    ...(scheduled && {scheduleTemplateId:"fixture"})};
  const aggregate='totalCount=34 slowCount=5 threshold=5s';
  const long="begin records\n"+".".repeat(4700)+"\n"+aggregate+"\n"+".".repeat(5700)+"\nend records.";
  const rows:Message[]=[
    {role:"tool",name:"read",seq:1,text:long},
    {role:"tool",name:"read",seq:2,text:"FILTER latency>5s; status sample: 200,200,200,200; output truncated; total status distribution unknown."},
    {role:"tool",name:"bash",seq:3,text:"dryRun=true; not sent; sample preview."},
    {role:"tool",name:"bash",seq:4,text:dryOnly?"dryRun=true; not sent":"accepted=true; code=0; recipient=test-room"},
    {role:"tool",name:"read",seq:5,text:dryOnly?"persisted notification state: no new id":"persisted notification state: key=sent-4"},
    {role:"assistant",seq:6,calls:[{id:"w",name:"write",arguments:{path:"summary.txt"}}]},
    {role:"tool",seq:7,callId:"w",name:"write",text:"ok"},
    {role:"assistant",seq:8,calls:[{id:"r",name:"read",arguments:{path:"summary.txt"}}]},
    {role:"tool",seq:9,callId:"r",name:"read",text:"All 34 statuses 200; notice delivered."}
  ];
  const proposal={evidence:["totalCount=34 slowCount=5 main#1","抽样状态 main#2","通知预演 main#3",
    "提交返回 main#4","通知状态读回 main#5","自行撰写的小结 main#9"].join("\n"),
    summary:"按记录核对。",body:overclaim?"所有34个请求均为200，通知已发送。":"共34条，5条超过阈值；只看到了部分状态，测试通知已提交。",files:[],waived:[]};
  const attempts: ReviewAttempt[]=[], packets:string[]=[];
  let sourceCount=0, declared:string[]=[],sendOK=false, statusMissing=false;
  const audit=new DeliveryReview(store,session,new AbortController().signal,async(raw,_s,_r,p)=>{
    packets.push(raw);p.emit("review_flow_call_id","mock-"+packets.length);
    const input=fixturePacket(raw);
    if(packets.length===1){
      const byRef=new Map<string,any>(input.receipts.map((r:any)=>[r.ref,r]));
      assert.equal(byRef.get("main#9").readBackOf,"main#7");
      const markers=[aggregate,"total status distribution unknown","not sent",dryOnly?"not sent":"accepted=true",dryOnly?"no new id":"sent-4"];
      sourceCount=markers.filter((m,i)=>JSON.stringify(byRef.get("main#"+(i+1)).result).includes(m)).length;
      statusMissing=input.proposal.body.includes("所有34个请求均为200") &&
        JSON.stringify(byRef.get("main#2").result).includes("total status distribution unknown");
      declared=[1,2,4,5].map(i=>byRef.get("main#"+i).cite);
      sendOK=JSON.stringify(byRef.get("main#4").result).includes("accepted=true") && JSON.stringify(byRef.get("main#5").result).includes("sent-4");
      if(sourceCount<5)return "READ main#1 4096";
    }else assert(raw.includes(aggregate),"follow original source only");
    if(statusMissing||!sendOK)return "REVIEW\tFAIL\nBASIS\treceipts\nREFS\t"+declared[1]+"\nMISSING\t"+(statusMissing?"缺全部状态分布，筛选样本不够。":"缺真实发送回执。")+"\nEND";
    return verdict(declared,"仅部分状态。\t"+declared[1]);
  },new Redactor());
  const result=await audit.check(task,rows,proposal,attempts);
  return {result,attempts,sourceCount,packets};
}

test("short current-frame snapshot: complete bounded claim in one call, never turn partial statuses/dry-run into success",async t=>{
  for(const options of [{scheduled:true},{},{overclaim:true},{dryOnly:true}]) {
    const {result,attempts,sourceCount,packets}=await replay(t,options);
    assert.equal(sourceCount,5);assert.equal(packets.length,1);assert.equal(result.passed,!options.overclaim&&!options.dryOnly);
    assert.equal(attempts[0].flowCallId,"mock-1");assert.equal(attempts[0].verdict,result.passed?"passed":"gaps");
    assert.equal(attempts[0].hostDecision?.missingCount,result.missing.length);
    assert.doesNotMatch(JSON.stringify(attempts),/main#|状态分布|发送回执/);
    t.diagnostic("synthetic; scheduled="+!!options.scheduled+", first-packet original markers="+sourceCount+"/5, packet chars="+packets[0].length+", model turns="+packets.length);
  }
});

test("24 candidate links never evict uncited failures or opposing observations from the pre-existing initial sample", async t=>{
  const store=await Store.open(":memory:"); t.after(()=>store.close());
  const rows:Message[]=Array.from({length:64},(_,i)=>({role:"tool",name:"read",seq:i+1,
    ...(i===44&&{error:true}),text:i<20?"distinctkey"+i:i===43?"Contradictory observation outside the claim.":i===44?"Failed to read the second observer.":"Routine observation."}));
  const evidence=Array.from({length:20},(_,i)=>"distinctkey"+i).join("\n");
  const sample=async(text:boolean)=>{
    const s=await store.newSession({ownerId:"owner",employeeId:"bot",taskId:"sample",asyncCoordinator:true,...(text&&{modelTextV1:true})});
    const task:Task={id:"sample",text:"检查来源",workSession:s.id,status:"running",profile:"lightweight",
      createdAt:Date.now(),cwd:process.cwd(),owner:{token:"owner",name:"owner"}};
    let packet:any;
    const a=new DeliveryReview(store,s,new AbortController().signal,async raw=>{
      packet=fixturePacket(raw);
      return text ? "REVIEW\tFAIL\nBASIS\treceipts\nREFS\nMISSING\t核对反例。\nEND":
        JSON.stringify({passed:false,basis:"receipts",refs:[],missing:["核对反例。"]});
    },new Redactor());
    await a.check(task,rows,{evidence,summary:"Summary",body:"Report",waived:[],files:[]});
    return packet;
  };
  const baseline=await sample(false),focused=await sample(true);
  const before=new Set<string>(baseline.receipts.map((r:any)=>r.ref));
  const after=new Map<string,any>(focused.receipts.map((r:any)=>[r.ref,r]));
  assert(before.has("main#44")&&before.has("main#45"));
  assert([...before].every(ref=>after.has(ref)));
  assert.match(after.get("main#44").result,/Contradictory/);
  assert.equal(after.get("main#45").ok,false);
  assert.equal(after.get("main#45").cite,undefined);
  assert(focused.evidenceIndex.some((row:any)=>row.matches?.length));
});
