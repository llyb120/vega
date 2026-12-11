import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Context } from "../server/core/context";

test("legacy toolScene does not rewrite shared history; all scenes address the same dynamic snapshot", async t => {
  const store = await Store.open(":memory:"); t.after(() => store.close());
  const session = await store.newSession({scene:"coding", sceneStack:[{scene:"computer"}], sceneEnumFrozen:["computer"]});
  await store.saveDynamicPrompts(`${session.id}:coding`, { snapshots: { empty: [] }, latest:"old" });
  const a = await Context.open(store, session.id);
  assert.equal(a.dynamicKey, session.id);
  assert.equal((await store.dynamicPrompts(a.dynamicKey))?.latest, "old");
  const text = "result".repeat(100), opaque = [{type:"reasoning", encrypted_content:"same"}];
  await store.append(session.id, {role:"assistant", model:"p/m", toolScene:"computer", thinking:"thought", signature:"signature", opaque, calls:[{id:"r",name:"read",arguments:{path:"file"}}]});
  await store.append(session.id, {role:"tool", name:"read", callId:"r",text});
  const before = await a.promptView(); a.scene = "computer";
  assert.deepEqual(await a.promptView(), before);
  assert.deepEqual(before[0].opaque, opaque); assert.equal(before[0].signature,"signature");
  assert(before[1].text?.endsWith(text)); assert.equal(a.dynamicKey,session.id);
});
