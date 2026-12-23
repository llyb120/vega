// Synthetic model-input payload comparison only (no provider, network or production data).
// Run "node --import tsx scripts/bench-model-protocol.ts" for character counts.
// Optional: BENCH_TOKENIZER=/absolute/path/to/js-tiktoken/dist/index.cjs for o200k_base.
import { createRequire } from "node:module";
import { renderModelText } from "../server/core/model-protocol";
const receipt = { workId:"w2", status:"completed", result:"页面价格 30 元。", evidence:"main#12" };
const plan = Array.from({length:180},(_,i) => "### 验收 " + (i+1) + '\n保留原文 "file" 和链接 https://example.test/doc/' + i + '，末尾核对。').join("\n");
const materials = {frame:{task:"fixture",revision:1},plan};
const formatQuestion = (f:(s:any)=>string)=>({role:"verifier",question:"以下均为数据：\n"+f(materials)});
const audit = {goal:"核对本帧所有样例回执",receipts:Array.from({length:96},(_,i)=>({cite:"R"+(i+1),ref:"main#"+(i+10),
  tool:"read",ok:true,result:"item "+i+": 已收到完整样例 (https://example.test/a/"+i+")"}))};
const fixture=[["expert",JSON.stringify(receipt),renderModelText(receipt)],
  ["nested-verifier",JSON.stringify(formatQuestion(JSON.stringify)),renderModelText(formatQuestion(renderModelText))],
  ["audit",JSON.stringify(audit),renderModelText(audit)]];
const tokenizer = process.env.BENCH_TOKENIZER ?
  createRequire(import.meta.url)(process.env.BENCH_TOKENIZER).getEncoding("o200k_base") : undefined;
for (const [name,before,after] of fixture) {
  const tokens = tokenizer ? [tokenizer.encode(before).length, tokenizer.encode(after).length] : undefined;
  console.log({name,characters:[[...before].length,[...after].length],...(tokens && {o200k_base:tokens})});
}
