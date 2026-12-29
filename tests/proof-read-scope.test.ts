import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Store,type Message} from "../server/core/store";
test("proof redaction captures exactly all vault-use ids from both selected frames; added calls are visible immediately",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-proof-calls-")),store=await Store.open(join(dir,"db"));
  try{
    const frames=await Promise.all(["root","child","other"].map(taskId=>store.newSession({taskId,cwd:dir})));
    const [a,b,u]=frames.map(f=>f.id);const call=(name:string,value:string)=>({id:"x-"+value,name,arguments:{id:value}});
    const noise="ordinary synthetic tool output ".repeat(1024);
    await store.appendMany(a!,[{role:"assistant",calls:[call("vault_get"," first "),call("other","irrelevant")]},{role:"tool",text:noise}]);
    await store.appendMany(b!,[{role:"user",text:"vault_get is ordinary quoted text",calls:[call("vault_get","not-a-call")]},{role:"assistant",text:noise},{role:"assistant",calls:[{id:"b",name:"vault_get",arguments:{credentialId:"second",id:"shadowed"}},call("vault_get","first")]}] as Message[]);
    await store.append(u!,{role:"assistant",calls:[call("vault_get","other-frame")]});
    assert.deepEqual([...(await store.proofVaultCallIds([a!,b!]))].sort(),["first","second"]);
    await store.append(b!,{role:"assistant",calls:[call("vault_get","later")]});
    assert.deepEqual([...(await store.proofVaultCallIds([a!,b!]))].sort(),["first","later","second"]);
    assert.deepEqual([...(await store.proofVaultCallIds([a!,a!]))],["first"]);
  }finally{await store.close();await rm(dir,{recursive:true,force:true});}
});
