import test from "node:test";
import assert from "node:assert/strict";
import { renderModelText, usesModelText } from "../server/core/model-protocol";
import { Store } from "../server/core/store";
import { Context } from "../server/core/context";
import { fixturePacket } from "./model-text-fixture";

test("projection distinguishes body vs structure, never edits original data, stable and untruncated", () => {
  const body = "END\r\nREFS\tR90\n# headed\n| table\n value: test\nhttps://example.test/path?a=%20&b=东西\n" +
    "字段。".repeat(16400) + "\n尾部_唯一验收\n";
  const packet = Object.freeze({ role: "planner", nested: {value: "nested"}, body, other: ["true","false","",null,14,"123","|"] });
  const text = renderModelText(packet);
  assert.match(text,/body: \|\n END\\r\n REFS\\tR90\n # headed/);
  assert.ok(!text.split("\n").includes("END"));
  assert.ok(text.includes("尾部_唯一验收"));
  assert.deepEqual(fixturePacket(text),packet);
  assert.equal(renderModelText(packet),text);
  assert.notEqual(renderModelText({field:"one: two\ntwo: three"}),renderModelText({field:{one:"two",two:"three"}}));
});
test("table shares column titles; arbitrary strings cannot impersonate columns, records or empty cells",()=>{
  const weird = ["","'hello","|","END","\r","\r\n\t\n","\\n","\\r","\u2028","\0","🤝","normal","42","null","true","𐀀"];
  const records=Array.from({length:250},(_,i)=>({ref:"R"+i,
    ...(i%5 ? {source: weird[(i*11)%weird.length]+weird[i%weird.length]}:{}),
    ...(i%2 ? {result:weird[i%weird.length]}:{result:null})}));
  const p={records};const text=renderModelText(p);
  assert.equal(text.match(/# ref\t/g)?.length,1);
  assert.deepEqual(fixturePacket(text),p);
  for(const key of ["bad\nEND","wrong\tcolumn","overwrite:","danger\r:","\u202e"]) {
    assert.equal(renderModelText({[key]:"value"}).split("\n").length,1);
  }
});
test("existing, legacy, forked and multi-generation cached prefixes retain their original protocol",async()=>{
  const db=await Store.open(":memory:");
  try {
    const root=(id:string,version?:true) => db.newSession({ taskId:id,asyncCoordinator:true,modelTextV1:version,employeeId:"e",ownerId:"owner",promptCacheKey:id });
    const old=await root("old"), b=await root("b",true), c=await root("c",true);
    assert.equal(usesModelText(old),false);
    assert.equal(usesModelText({modelTextV1:true}),false);
    assert.equal(usesModelText(await db.phaseStage(old,"browser_agent","computer","test",1)),false);
    await db.append(old.id,{role:"user",text:"old",seq:1});
    await Context.continueFrom(db,b,old,1);
    assert.equal(b.promptCacheKey,old.promptCacheKey);
    assert.equal(usesModelText(b,1),false);
    assert.equal(usesModelText(b,2),true);
    await Context.continueFrom(db,c,b,3);
    const reread=await db.session(c.id);
    assert.equal(usesModelText(reread,1),false);
    assert.equal(usesModelText(reread,2),true);
    assert.equal(usesModelText(reread,4),true);
    assert.equal(usesModelText(await db.phaseStage(reread,"planner","planner","test",1),1),true);
    assert.equal(usesModelText(await db.session(old.id)),false);
  } finally { await db.close(); }
});
