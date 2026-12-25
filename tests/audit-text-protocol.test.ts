import { test } from "node:test";
import assert from "node:assert/strict";
import { fixturePacket } from "./model-text-fixture";
import { decisionFields, DeliveryReview, parseDecision } from "../server/core/delivery-review";
import { parseReviewText, parsePreviewText, parseReferenceText } from "../server/core/review-text";
import { ReviewReferences } from "../server/core/review-references";
import { receiptNamespaces } from "../server/core/delivery-evidence";
import { Store, type Message } from "../server/core/store";
import { Redactor } from "../server/core/util";
import type { Task } from "../server/core/employee";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Subscriptions } from "../server/core/subscriptions";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pass = (ref="R1")=>["REVIEW\tPASS","BASIS\treceipts","REFS\t"+ref,"END"].join("\n");
const fail = ["REVIEW\tFAIL","BASIS\treceipts","REFS","MISSING\tNo second source.",
  "REPAIR\t1\tAn extra claim","VERIFIED_CLAIM\tFirst conclusion.\tR1","FACT\tFirst conclusion.\tR1","LIMIT\t1\tSecond comparison unavailable.","END"].join("\n");

test("audit text response carries all existing decision fields, preserves prose and rejects smuggled controls",()=>{
  assert.deepEqual(parseReviewText(fail),{
    passed:false,basis:"receipts",refs:[],missing:["No second source."],
    repairs:[{index:1,quote:"An extra claim"}],verifiedClaims:[{text:"First conclusion.",refs:["R1"]}],
    interim:{facts:[{text:"First conclusion.",refs:["R1"]}],limits:[{index:1,text:"Second comparison unavailable."}]}
  });
  const fields = parseReviewText(pass().replace("END",[
    "EXCLUDED\tG1\t用户明确取消。","RESOLVED\tG2\tR2","ACCEPT_LIMIT\tL1","APPROVE_MEMORY\tm1","END"].join("\n")));
  assert.deepEqual(fields.excluded,[{id:"G1",quote:"用户明确取消。"}]);
  assert.deepEqual(fields.resolved,[{id:"G2",refs:["R2"]}]);
  assert.deepEqual(fields.acceptedLimits,["L1"]);
  assert.deepEqual(fields.approvedMemories,["m1"]);
  const original="Line one\r\nEND\nTab:\t path C:\\last\\";
  const escaped=original.replace(/\\/g,"\\\\").replace(/\r/g,"\\r").replace(/\n/g,"\\n").replace(/\t/g,"\\t");
  assert.equal(parseReviewText(pass().replace("END","EXCLUDED\tG1\t"+escaped+"\nEND")).excluded[0].quote,original);
  assert.equal(parseReviewText(fail.replace("An extra claim",escaped)).repairs[0].quote,original);
  assert.throws(()=>parseReviewText(fail.replace("An extra claim","bad\\x")));
  assert.throws(()=>parseReviewText(fail.replace("An extra claim","bad\\")));
  assert.throws(()=>parseReviewText(pass().replace("END","APPROVE_MEMORY\tm1\nAPPROVE_MEMORY\tm1\nEND")));
  assert.throws(()=>parseReviewText(pass().replace("END","EXCLUDED\tG1\twithdrawn\nRESOLVED\tG1\tR1\nEND")));
  assert.throws(()=>parseReviewText(pass().replace("R1","R1\tR1")));

  assert.throws(()=>parseReviewText("REVIEW\tFAIL\nBASIS\treceipts\nREFS\nMISSING\tgap\nVERIFIED_REF\tR1\nEND"));
  for(const raw of [pass().replace("\nEND",""),pass()+"\nGARBAGE",pass().replace("END","BASIS\tanswer\nEND"),
    pass().replace("END","MISSING\tgap\nEND"),pass().replace("END","FAKE\tR1\nEND"),fail.replace("LIMIT\t1","LIMIT\t2"),
    '{"passed":true,"basis":"receipts","refs":["R1"],"missing":[]}',"\n"+pass(),pass().replace("R1","R1\u0000")])
    assert.throws(()=>parseReviewText(raw));
  assert.deepEqual(parsePreviewText("PREVIEW\tSAFE\nFACT\tA fact.\tR1\nLIMIT\t1\tNo second proof.\nEND"),
    {safe:true,facts:[{text:"A fact.",refs:["R1"]}],limits:[{index:1,text:"No second proof."}]});
  assert.throws(()=>parsePreviewText("PREVIEW\tUNSAFE\nFACT\tA fact.\tR1\nEND"));
  assert.throws(()=>parsePreviewText("PREVIEW\tSAFE\nFACT\tA fact.\tR1\nLIMIT\t1\tNo proof."));
  assert.deepEqual(parseReferenceText("REFERENCES\nGROUP\tR1\tR2\nGROUP\tR1\nEND"),[["R1","R2"],["R1"]]);
});

test("repair groups use text but cannot reassign, omit or reorder evidence",async()=>{
  const rows=[{ref:"main#1",ok:true},{ref:"main#2",ok:true}];
  const refs=new ReviewReferences(rows,receiptNamespaces(rows as any));
  const valid=new Set(["main#1","main#2"]);
  let input="";
  assert.deepEqual(await refs.repair(["R1、R2"],valid,async p=>{
    input=p;return "REFERENCES\nGROUP\tR1\tR2\nEND";
  },true),["main#1","main#2"]);
  assert.match(input,/groups/);assert.match(input,/R1、R2/);
  assert.throws(()=>JSON.parse(input));
  await assert.rejects(refs.repair(["R1、R2"],valid,async()=>"REFERENCES\nGROUP\tR2\tR1\nEND",true));
  await assert.rejects(refs.repair(["R1、R99"],valid,async()=>{throw Error("must not call");},true));
});

test("review checks real frame receipts and refuses malformed or historical text verdicts",async()=>{
  const store=await Store.open(":memory:");
  const session=await store.newSession({taskId:"task",ownerId:"alice",employeeId:"agent",asyncCoordinator:true,modelTextV1:true});
  const task:Task={id:"task",text:"检查实际报告数据",workSession:session.id,profile:"lightweight",status:"running",createdAt:Date.now(),cwd:process.cwd(),owner:{token:"alice",name:"Alice"},cycleBoundarySeq:1};
  const rows:Message[]=[{role:"tool",seq:1,name:"read",text:"old private frame"},
    {role:"tool",seq:2,name:"read",text:"Actual result is 42."}];
  const delivery={summary:"实际结果为42。",body:"",evidence:"实查数据。",files:[],waived:[]};
  try{
    for(const reply of [pass("R99"),pass().replace("\nEND",""),JSON.stringify({passed:true,basis:"receipts",refs:["main#2"],missing:[]}),"REVIEW\tPASS\nBASIS\treceipts\nREFS\nEND",pass()]){
      const review=new DeliveryReview(store,session,new AbortController().signal,async (input,_signal,_retry,progress)=>{
        const original=progress.formatHistory?.[0].text ?? input;
        assert.throws(()=>JSON.parse(original));assert.match(original,/Actual result is 42/);
        assert.doesNotMatch(original,/old private frame/);return reply;
      },new Redactor());
      const result=await review.check(task,rows,delivery);
      assert.equal(result.passed,reply===pass(),JSON.stringify(result));
      if(result.passed)assert.deepEqual(result.refs,["main#2"]);
    }
  }finally{await store.close();}
  // The historical parser remains unchanged.
  assert.equal(parseDecision(decisionFields('{"passed":true,"basis":"receipts","refs":["main#2"],"missing":[]}'),new Set(["main#2"]),[],"").passed,true);
});

test("text review carries every gap and rechecks fresh evidence without a precheck",async t=>{
  const store=await Store.open(":memory:");
  t.after(()=>store.close());
  const session=await store.newSession({taskId:"task",ownerId:"alice",employeeId:"agent",asyncCoordinator:true,modelTextV1:true});
  const task:Task={id:"task",text:"检查两份数据",workSession:session.id,profile:"lightweight",status:"running",createdAt:Date.now(),cwd:process.cwd(),owner:{token:"alice",name:"Alice"}};
  const fact="第一份共七条。";
  const gaps=Array.from({length:15},(_,i)=>"另需核实第 "+(i+1)+" 项数据");
  const delivery={summary:"数量核对",body:fact+"\n其余待核对。",evidence:"原始记录",files:[],waived:[]};
  const rows:Message[]=[{role:"tool",seq:1,name:"read",text:fact}];
  const inputs:any[]=[];
  const review=new DeliveryReview(store,session,new AbortController().signal,async packet=>{
    const input=fixturePacket(packet);
    inputs.push(input);
    if(inputs.length===1)return ["REVIEW\tFAIL","BASIS\treceipts","REFS",...gaps.map(g=>"MISSING\t"+g),
      "VERIFIED_CLAIM\t"+fact+"\tR1","FACT\t"+fact+"\tR1",...gaps.map((g,i)=>"LIMIT\t"+(i+1)+"\t"+g),"END"].join("\n");
    return pass(input.receipts.find((p:any)=>p.ref==="main#2").cite);
  },new Redactor());
  const first=await review.check(task,rows,delivery);
  assert.deepEqual(first.missing,gaps);
  assert.deepEqual("interim" in first && first.interim?.limits,gaps);
  rows.push({role:"tool",seq:2,name:"read",text:"其余十五项的原始检查结果"});
  const next=await review.check(task,rows,delivery);
  assert.equal(inputs.length,2);
  assert.deepEqual(inputs[1].priorGaps,gaps);
  assert.deepEqual(inputs[1].unchangedClaims,[{text:fact,refs:["main#1"]}]);
  assert.deepEqual(inputs[1].newRefs,["main#2"]);
  assert(next.passed);
});

test("real engine audit provider boundary sends text for a new task and accepts only text verdict",async()=>{
  const db=await Store.open(":memory:"),dir=await mkdtemp(join(tmpdir(),"vega-audit-text-"));
  const engine=await Engine.create(db,new Catalog(db,new Subscriptions(db,"")),new Chrome(db,new ChromeBridge(),"" ));
  engine.employee.closed=true;
  try{
    const path=join(dir,"report.txt");
    await writeFile(path,"Synthetic audit receipt: account count 42.");
    await db.put("config",{model:"p/m",scenes:{lightweight:["p/m"],audit:["p/m"]},
      provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{m:{modalities:{input:["text"]},limit:{context:128000,output:8192}}}}}});
    await db.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
    const emp=await engine.employee.for((await engine.employee.create({name:"audit",cwd:dir},"owner")).id);
    await emp.updateProfile(p => { p.deliveryReviewEnabled = true; });
    await emp.control({action:"settings",useNewScheduler:true},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
    const {value:{id}}=await emp.execute("",{action:"add",kind:"todo",text:"读取报告并提供实际账户数量。",workKind:"general"});
    let reviews=0,worker=0;
    const prefixes:unknown[]=[];
    engine.providers.chat=async(model,system,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      if(scene==="delivery-review"){
        reviews++;
        assert.match(system,/REVIEW\s+PASS/);assert.match(system,/最后一行必须为 END/);
        const packet=rows[0].text!;
        assert.throws(()=>JSON.parse(packet));assert.match(packet,/Synthetic audit receipt: account count 42/);
        assert.match(packet,/R1/);
        prefixes.push([system,_cache,packet]);
        if(reviews===1)return {role:"assistant",text:pass().replace("\nEND","")};
        assert.equal(rows[1].text,pass().replace("\nEND",""));
        assert.match(rows[2].text!,/END/);
        return {role:"assistant",text:pass()};
      }
      if(++worker===1)return {role:"assistant",model:model.selection,calls:[{id:"read",name:"read",arguments:{path}}]};
      if(worker>3)throw Error("unexpected repeated work");
      return {role:"assistant",model:model.selection,calls:[{id:"done"+worker,name:"task_complete",arguments:{summary:"账户数量为42。",evidence:"已读取报告。"}}]};
    };
    await emp.update(s=>{emp.task(s,id).status="running";});
    emp.busy.set(id,{session:"",computer:false});
    await emp.run(emp.task(await emp.state(),id));
    assert.equal(reviews,2);
    assert.deepEqual(prefixes[0],prefixes[1]);
    const detail=await emp.taskDetail(id);
    assert.equal(detail?.status,"done");
  }finally{await engine.close();await db.close();await rm(dir,{recursive:true,force:true});}
});

test("coding preview text uses current receipt and all missing-limit labels without granting final acceptance",async()=>{
  const store=await Store.open(":memory:");
  const session=await store.newSession({taskId:"task",employeeId:"agent",ownerId:"alice",asyncCoordinator:true,modelTextV1:true});
  const task:Task={id:"task",text:"Inspect source",status:"running",createdAt:Date.now(),cwd:process.cwd(),owner:{token:"alice",name:"Alice"},profile:"coding",workSession:session.id};
  const rows:Message[]=[{seq:1,role:"tool",name:"read",text:"export const answer = 42"}];
  const omissions=[{id:"D2",description:"Worker behavior",reason:"Missing test"}];
  const candidate={scope:"current",reviewKey:"current",omitted:omissions,receipts:[{ref:"main#1",kind:"implementation" as const,detail:"export const answer = 42"}]};
  try{
    for(const reply of ["PREVIEW\tSAFE\nFACT\tA source declaration was inspected.\tR1\nLIMIT\t1\tWorker remains unchecked.\nEND","PREVIEW\tSAFE\nFACT\tA source declaration was inspected.\tR99\nLIMIT\t1\tWorker remains unchecked.\nEND","PREVIEW\tSAFE\nFACT\tA source declaration was inspected.\tR1\nEND"]){
      const review=new DeliveryReview(store,session,new AbortController().signal,async (packet,_signal,_retry,_progress,preview)=>{
        assert.equal(preview,true);
        assert.throws(()=>JSON.parse(packet));
        assert.match(packet,/export const answer = 42/);
        assert.match(packet,/Worker behavior/);
        return reply;
      },new Redactor());
      const result=await review.previewCoding(task,rows,candidate,omissions);
      if(reply.includes("R1") && reply.includes("LIMIT"))assert.deepEqual(result,{facts:[{text:"A source declaration was inspected.",refs:["main#1"]}],limits:["D2 · Worker behavior：Worker remains unchecked."]});
      else assert.equal(result,undefined);
    }
  }finally{await store.close();}
});

test("text multi-section final audit retains >16k tail and resolves R1 against each section's own receipts",async()=>{
  const store=await Store.open(":memory:");
  const session=await store.newSession({taskId:"task",employeeId:"agent",ownerId:"alice",asyncCoordinator:true,modelTextV1:true});
  const task:Task={id:"task",text:"Check report claims against the two original observations.",status:"running",createdAt:Date.now(),cwd:process.cwd(),owner:{token:"alice",name:"Alice"},profile:"lightweight",workSession:session.id,cycleBoundarySeq:1};
  const rows:Message[]=[
    {seq:1,role:"tool",name:"read",text:"Old wrong-frame observation"},
    {seq:2,role:"tool",name:"read",text:"First report: apples 42"},
    {seq:3,role:"tool",name:"read",text:"Second report: pears 16"},
  ];
  const body="First report: apples 42 (main#2)\n"+ "a".repeat(16200)+"\nSecond report: pears 16 (main#3)\n"+ "b".repeat(14000)+"\nTAIL-MARKER";
  const delivery={summary:"Results of two sources",body,evidence:"Read original reports",files:[],waived:[]};
  try {
    for(const mode of ["valid","tail gap","old frame","unknown alias"]){
      const seen=new Map<number,string>(), localRefs=new Map<number,string>();
      const review=new DeliveryReview(store,session,new AbortController().signal,async packet=>{
        const index=Number(/section:\n index: (\d+)/.exec(packet)?.[1]);
        assert.ok(index);
        seen.set(index,packet);
        assert.doesNotMatch(packet,/Old wrong-frame observation/);
        const receiptBlock=packet.split("\nreceipts:\n")[1].split(/\n\S/)[0];
        // The actual provider packet may render receipts as a compact table or as nested records.
        const lines=receiptBlock.split("\n");
        const header=lines.find(line=>line.trimStart().startsWith("# "));
        if(header){
          const keys=header.trimStart().slice(2).split("\t");
          const row=lines.filter(line=>line.trimStart().startsWith("| ")).map(line=>line.trimStart().slice(2).split("\t")).find(c=>c[keys.indexOf("cite")]==="R1");
          assert.ok(row,receiptBlock);localRefs.set(index,row[keys.indexOf("ref")]);
        }else{
          const row=receiptBlock.split(/\n -\s*/).find(r=>/cite: R1(?:\n|$)/.test(r));
          assert.ok(row,receiptBlock);
          localRefs.set(index,/ref: (main#\d+)/.exec(row)![1]);
        }
        const tail=packet.includes("TAIL-MARKER");
        if(tail&&mode==="tail gap")return "REVIEW\tFAIL\nBASIS\treceipts\nREFS\nMISSING\tTail not verified.\nEND";
        return pass(tail&&mode==="old frame"?"main#1":tail&&mode==="unknown alias"?"R99":"R1");
      },new Redactor());
      const result=await review.check(task,rows,delivery);
      assert.ok([...seen.values()].some(p=>p.includes("TAIL-MARKER")));
      assert.ok(seen.size>=2);
      assert.equal(localRefs.get(1),"main#2");
      assert.equal(localRefs.get(2),"main#3");
      assert.equal(result.passed,mode==="valid",JSON.stringify(result));
      if(result.passed)assert.deepEqual(new Set(result.refs),new Set(["main#2","main#3"]));
      if(mode==="tail gap")assert.deepEqual(result.missing,["Tail not verified."]);
    }
  }finally{await store.close();}
});

test("historical audit system prompts are byte stable and text prompts require the explicit record protocol",async()=>{
  const {createHash}=await import("node:crypto");
  const {DELIVERY_REVIEW_RULES, DELIVERY_REVIEW_TEXT_RULES, CODING_PREVIEW_RULES, CODING_PREVIEW_TEXT_RULES}=await import("../server/core/delivery-review");
  assert.deepEqual([DELIVERY_REVIEW_RULES,CODING_PREVIEW_RULES].map(s=>createHash("sha256").update(s).digest("hex")),[
    "8748c9e09284f47a4ba473fdf0c836cc3a0200ebb6c16126e6e1caa2867a8b98",
    "263928bfd12ea8e150d1dd1d1e198b817fbbe095feaf8ceab717b57edf38fe95",
  ]);
  for(const prompt of [DELIVERY_REVIEW_TEXT_RULES,CODING_PREVIEW_TEXT_RULES]){
    assert.match(prompt,/最后一行必须为 END/);
    assert.doesNotMatch(prompt,/仅返回 JSON|返回纯 JSON|\{"passed":|\{"safe":/);
  }
});

test("unsupported optional excerpts cannot replace the negative verdict or enter the verified ledger",()=>{
  const rows=[{ref:"main#1",ok:true}];
  const refs=new ReviewReferences(rows,receiptNamespaces(rows));
  const fields=decisionFields(fail.replace("FACT\tFirst conclusion.\tR1","FACT\tFirst conclusion.\tR99").replace("VERIFIED_CLAIM\tFirst conclusion.\tR1","VERIFIED_CLAIM\tFirst conclusion.\tR99"),refs,true);
  const result=parseDecision(fields,new Set(["main#1"]),[],"");
  assert.equal(result.passed,false);
  assert.deepEqual(result.missing,["No second source."]);
  assert.equal(result.interim,undefined);
  assert.deepEqual(fields.verifiedClaims,[{text:"First conclusion.",refs:["R99"]}]);
});
