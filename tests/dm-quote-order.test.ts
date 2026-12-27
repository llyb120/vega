import test from "node:test";
import assert from "node:assert/strict";
import {compatibleQuoteOrder,quoteOrdinalNumber} from "../server/core/dm-quote-order";
import {exclusiveOrdinal} from "../server/core/dm-quote-route";
const titles=["Alpha","Beta"];
const forms=[
  ["arabic",(n:number)=>`${n}. `],
  ["chinese",(n:number)=>["一、","二、"][n-1]],
  ["fullwidth",(n:number)=>["１．","２．"][n-1]],
  ["parentheses",(n:number)=>`（${n}）`],
  ["Chinese parentheses",(n:number)=>["（一）","（二）"][n-1]],
  ["markdown bold ordered",(n:number)=>`> **${n}.** `],
  ["markdown bullet plus ordinal",(n:number)=>["- **一、** ","- **二、** "][n-1]],
  ["ordinal label",(n:number)=>`第${n}项：`],
  ["question number",(n:number)=>`第${n}题：`],
  ["circled",(n:number)=>["①","②"][n-1]],
  ["keycap",(n:number)=>["1️⃣","2️⃣"][n-1]+" "],
  ["bare spaced numeral",(n:number)=>`${n} `],
  ["closing paren",(n:number)=>`${n}) `],
  ["bracket number",(n:number)=>`【${n}】`],
  ["financial Chinese",(n:number)=>["壹、","贰、"][n-1]],
] as const;
test("explicit common numbering variants certify only the same exact card order",()=>{
 for(const [label,marker] of forms){
  const rows=(names:string[])=>names.map((name,i)=>marker(i+1)+name+" 价格").join("\n");
  assert(compatibleQuoteOrder(rows(titles),titles),label+" same order");
  assert(!compatibleQuoteOrder(rows([...titles].reverse()),titles),label+" reversed order");
 }
 assert(compatibleQuoteOrder("|序号|名称|\n|---|---|\n|1|Alpha|\n|2|Beta|",titles));
 assert(!compatibleQuoteOrder("|序号|名称|\n|---|---|\n|1|Beta|\n|2|Alpha|",titles));
 assert(compatibleQuoteOrder("|项目|价格|\n|---|---|\n|Alpha|7|\n|Beta|9|",titles));
 assert(!compatibleQuoteOrder("|项目|价格|\n|---|---|\n|Beta|9|\n|Alpha|7|",titles));
 assert(compatibleQuoteOrder("１．**Alpha_1** 价格7\n２．Beta 价格9",["Alpha_1","Beta"]));
 assert(!compatibleQuoteOrder("１．Alpha1 价格7\n２．Beta 价格9",["Alpha_1","Beta"]));
 assert(!compatibleQuoteOrder("1. Alpha 价格7\n2. Beta 价格9",["Ａｌｐｈａ","Beta"]));
 assert(!compatibleQuoteOrder("1. ID A B\n2. Beta",["ID A  B","Beta"]));
 assert(compatibleQuoteOrder("1. ID A  B\n2. Beta",["ID A  B","Beta"]));
 assert.equal(quoteOrdinalNumber("二十"),20);assert.equal(quoteOrdinalNumber("１２"),12);
});
test("an unknown visible order, ambiguous positions or conflicting second list cannot fall back to card order",()=>{
 for(const text of ["A. Alpha\nB. Beta","Ⅰ、Alpha\nⅡ、Beta","甲、Alpha\n乙、Beta","1.1 Alpha\n1.2 Beta", "第廿项 Alpha\n第卅项 Beta",
     "本周：一、Alpha；二、Beta", "本周 一、Alpha 二、Beta", "<ol><li>Alpha</li><li>Beta</li></ol>", "1. Alpha; 2. Beta", "1. Alpha\n1. Beta", "1. Alpha\n3. Beta", "1. Alpha\n（2）Beta\n3. 无关", "1. Alpha\n2. Alpha Beta", "|序号|名称|\n|---|---|\n|A|Alpha|\n|B|Beta|", "- Beta\n- Alpha", "Beta: 价格9\nAlpha: 价格7", "|项目|价格|\n|---|---|\n|Alpha|7|\n|无关|8|", "1. Alpha\n2. Beta\n|项目|价格|\n|---|---|\n|Beta|9|\n|Alpha|7|"]){
   assert(!compatibleQuoteOrder(text,titles),text);
 }
});
test("ordinary explanatory prose and unrelated numeric facts retain original card order",()=>{
 for(const text of ["本周价格如图。", "价格：1.5元；日期：2026-12-27。", "2026-12-27 数据更新。\n12:30 记录。", "Alpha: 价格7\nBeta: 价格9", "本周注意事项：\n- 记录历史数据。\n- 现价需重新核对。", "- Alpha 价格7\n- Beta 价格9", "|指标|数值|\n|---|---|\n|11|涨幅|\n|23|折扣|", "|说明|来源|\n|---|---|\n|参考 Alpha 上期价格|材料|\n|其他解释|备注|"]){
   assert(compatibleQuoteOrder(text,titles),text);
 }
});
test("explicit read-only, question or postponed language never becomes immediate execution syntax",()=>{
 for(const text of ["只更新第二项的现价，会影响第一项吗？", "只更新第二项的现价可以吗。", "只更新第二项的现价（暂不执行）。", "只更新第二项的现价稍后再执行。", "只更新第二项的现价（明早再执行）。", "只更新第二项和 Gamma 的现价。", "只更新第二项的现价（等我确认）。", "只更新第二项的价格，第二项别动。", "只确认第二项的现价。"]){assert.equal(exclusiveOrdinal(text),undefined,text);}
 for(const text of ["只更新第二项的现价，第一项别动。", "只更新第二项的现价和折扣。", "只更新第二项的现价及折扣。", "只更新第二项及其折扣。"]){assert.equal(exclusiveOrdinal(text)?.ordinal,2,text);}
});
