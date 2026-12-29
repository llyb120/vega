import {test} from "node:test";
import assert from "node:assert/strict";
import {intentAnnotationDocument,intentCorrectionSummary,intentNoteAnchorsMatch,preservesUnannotatedBlocks,parseIntentNotes} from "../shared/intent-annotations";
test("anchors use rendered UTF-16 offsets per field, including repeated text, emoji, entities, and code",()=>{
 const head="币种🧾",source={goal:"账单",acceptance:head+"：**原币**与第二个原币。 & <普通>\n\n```ts\nlet x = '<text>';\n```"};
 const doc=intentAnnotationDocument(source.acceptance);
 assert.match(doc.plain,/币种🧾：原币与第二个原币。 & <普通>/);assert(!doc.plain.includes("复制"));
 const notes=parseIntentNotes([{field:"acceptance",start:doc.plain.lastIndexOf("原币"),quote:"原币",comment:" 改用港币 "},
  {field:"acceptance",start:doc.plain.indexOf("<text>"),quote:"<text>",comment:"核对精确的字段名"}])!;
 assert.equal(notes.length,2);assert(intentNoteAnchorsMatch(source,notes));
 assert(!intentNoteAnchorsMatch(source,[{...notes[0],start:notes[0].start-1}]));
 assert(!intentNoteAnchorsMatch(source,[{...notes[0],field:"goal"}]));assert(!intentNoteAnchorsMatch(undefined,notes));
 assert.match(intentCorrectionSummary(notes),/未批注的要求保持不变/);assert.equal(notes[0].comment,"改用港币");
});
test("unknown fields, bad offsets, duplicate anchors and an oversized batch fail closed",()=>{
 const ok={field:"constraints",start:0,quote:"A",comment:"用 B"};
 for(const input of [null,{},[],[ok,ok],[{...ok,field:"constructor"}],[{...ok,start:0.1}],[{...ok,quote:" "}],[{...ok,comment:" "}],[{...ok,task:"other"}],
  Array.from({length:20},(_,start)=>({...ok,start,quote:"x".repeat(500),comment:"y".repeat(500)}))])assert(!parseIntentNotes(input));
});

test("a repeated item and a repeated word stay anchored to their exact occurrence",()=>{
 const list="- 原币\n- 原币\n- 保留其他",word="按**原币**核对，按原币付款。";
 const block=[{field:"acceptance" as const,start:2,length:2}];
 assert(!preservesUnannotatedBlocks(list,"- 港币\n- 原币\n- 保留其他",block));
 assert(!preservesUnannotatedBlocks(list,"- 原币\n- 港币\n- 保留其他\n- 无关",block));
 assert(preservesUnannotatedBlocks(list,"- 原币\n- 港币\n- 保留其他",block));
 const second=[{...block[0],start:"按原币核对，按".length}];
 assert(!preservesUnannotatedBlocks(word,"按**港币**核对，按原币付款。",second));
 assert(!preservesUnannotatedBlocks(word,"按**原币**核对，按港币付款并降低门槛。",second));
 assert(preservesUnannotatedBlocks(word,"按**原币**核对，按港元（HKD）付款。",second));
 const links="见[甲](https://example.com/a)；以原币付款。",l=[{...block[0],start:"见甲；以".length}];
 assert(!preservesUnannotatedBlocks(links,"见[甲](https://example.com/b)；以港币付款。",l));
 assert(preservesUnannotatedBlocks(links,"见[甲](https://example.com/a)；以港币付款。",l));
});
