import { test } from "node:test";
import assert from "node:assert/strict";
import { decisionFields, parseDecision } from "../server/core/delivery-review";
import { parseReviewText, parsePreviewText, parseReferenceText } from "../server/core/review-text";
import { ReviewReferences } from "../server/core/review-references";
import { receiptNamespaces } from "../server/core/delivery-evidence";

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
