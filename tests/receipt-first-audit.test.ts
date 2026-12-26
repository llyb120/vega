import assert from "node:assert/strict";
import { test } from "node:test";
import { decisionFields, parseDecision, type Proof } from "../server/core/delivery-review";
import { ReviewReferences } from "../server/core/review-references";
import { receiptNamespaces } from "../server/core/delivery-evidence";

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
