import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Tools } from "../server/core/tools";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { resolveModel } from "../server/core/config";
import { Redactor } from "../server/core/util";
import { archivePath } from "../server/core/message-archive";
import { isNewWork } from "../server/core/delivery-review";

test("real search/recall → read preserves the source of m228 across scopes, without granting new work", async t => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  t.after(async () => { await engine.close(); await store.close(); });
  const root = await store.newSession({ scene: "lightweight", ownerId: "a" });
  const caller = await store.phaseStage(root, "code_agent", "coding", "p/m", 1);
  const sibling = await store.phaseStage(root, "browser_agent", "computer", "p/m", 2);
  const unrelated = await store.newSession({ ownerId: "a" });
  const wrongOwner = await store.phaseStage(root, "code_agent", "coding", "p/m", 3);
  await store.saveSession({ ...wrongOwner, ownerId: "other" });
  const redactor = new Redactor(); redactor.add("SYNTHETIC_SECRET");
  engine.redactors.set(root.id, redactor);
  for (const [s, label] of [[root,"root"], [caller,"local"], [sibling,"sibling"], [unrelated,"unrelated"], [wrongOwner,"otherowner"]] as const) {
    const m = await store.append(s.id, { role:"assistant", text: "shared-key " + label + " SYNTHETIC_SECRET",
      thinking:"INTERNAL_THOUGHT", signature:"INTERNAL_SIGNATURE", opaque:["INTERNAL_OPAQUE"] }, 227);
    assert.equal(m.seq, 228);
  }
  const sourceRedactor = new Redactor(); sourceRedactor.add("SOURCE_ONLY"); engine.redactors.set(sibling.id, sourceRedactor);
  await store.append(sibling.id, { role:"assistant", text:"SOURCE_ONLY" });
  const privateMsg = await store.append(sibling.id, { role:"tool", name:"vault_get", text:"shared-key VAULT_MARK" });
  const hidden = await store.append(sibling.id, { role:"tool", name:"read", text:"shared-key PRIVATE_MARK", privateResultRef:"private" });
  const config = { contextMode:"acp" as const, model:"p/m", provider:{p:{api:"openai-completions", baseURL:"https://unused.test",
    models:{m:{limit:{context:128000,output:8192}}}}} };
  const model = resolveModel(config, "p/m"), tools = await Tools.create(engine, caller, config, new AbortController().signal, () => {});
  t.after(() => tools.close());
  let n=0;
  const call = (name: string, args: Record<string, any>) => tools.execute({id:String(++n),name,arguments:args}, model);
  const read = (path: string) => call("read",{path});
  const hits = await call("search_context",{scope:"all",query:"shared-key"});
  assert.equal(hits.value.hits.length,2);
  assert.equal((await call("search_context",{scope:"phases",query:"SOURCE_ONLY"})).value.hits.length,0);
  assert.doesNotMatch(JSON.stringify(hits),/SYNTHETIC_SECRET|PRIVATE_MARK|VAULT_MARK|otherowner|unrelated/);
  for (const [s, label, scope] of [[root,"root","parent"],[sibling,"sibling","phase"]] as const) {
    const path = hits.value.hits.find((h:any)=>h.block.includes(s.id)).archivePath;
    assert.ok(hits.text?.includes(path));
    const recall = await call("recall",{scope,phaseSession:s.id,positions:[228]});
    assert.equal(recall.value.archivePaths[0].path,path);
    assert.ok(recall.text?.includes(path));
    const result=await read(path);
    assert.ok(result.text?.includes("shared-key "+label));
    assert.doesNotMatch(JSON.stringify([result,recall]),/SYNTHETIC_SECRET|INTERNAL_THOUGHT|INTERNAL_SIGNATURE|INTERNAL_OPAQUE/);
    await engine.outcome(caller.id,{id:"archive",name:"read",arguments:{path}},result,()=>{},redactor,false,undefined,caller);
    assert.equal(isNewWork((await store.lastMessages([caller.id])).get(caller.id)!),false);
  }
  const local=await read("sqlite:message/228");
  assert.match(local.value.text,/shared-key local/);
  assert.doesNotMatch(local.value.text,/root|sibling|INTERNAL/);
  for (const path of [archivePath(unrelated.id,228),archivePath(wrongOwner.id,228),archivePath(sibling.id,privateMsg.seq!),
    archivePath(sibling.id,hidden.seq!),archivePath(sibling.id,998),archivePath("nonexistent",228),"sqlite:message/bad","sqlite:message/0"]) {
    const result=await read(path);
    assert.equal(result.value.status,"archive_unavailable"); assert.equal(result.value.retryable,false);
    assert.doesNotMatch(JSON.stringify(result),/VAULT_MARK|PRIVATE_MARK|INTERNAL|shared-key|SYNTHETIC_SECRET/);
  }
  const missing="sqlite:message/500";
  const pointRead = store.message.bind(store); let pointReads = 0;
  store.message = async (session, seq) => { if (session === caller.id && seq === 500) pointReads++; return pointRead(session,seq); };
  assert.equal((await read(missing)).value.repeated,false);
  assert.equal((await read(missing)).value.repeated,true);
  assert.equal(pointReads,1,"unchanged missing position must not be reread");
  await store.append(caller.id,{role:"user",text:"now available"},499);
  assert.match((await read(missing)).text!,/now available/);
  await store.saveSession({ ...caller, readerIds:["added-reader"] });
  assert.equal((await read(archivePath(sibling.id,228))).value.status,"archive_unavailable");
  assert.equal((await call("search_context",{scope:"phases",query:"shared-key"})).value.hits.length,0);
  await assert.rejects(call("recall",{scope:"phase",phaseSession:sibling.id,positions:[228]}));
  await store.saveSession(caller);
  await store.deleteSession(sibling.id);
  assert.equal((await read(archivePath(sibling.id,228))).value.status,"archive_unavailable");
});
