import test from "node:test";
import assert from "node:assert/strict";
import {Store} from "../server/core/store";
import {Catalog} from "../server/core/catalog";
import {discoverAndRefreshProviderNames} from "../server/core/provider-name-refresh";
import {createServer} from "node:http";
import {modelOutput} from "../shared/output-limit";
import {bodyFor} from "../server/core/provider";
import {modelContext} from "../shared/context-rules";
import {directoryLimitSource} from "../shared/directory-limits";
test("saved exact channel cap remains when cache has no entry and gateway temporarily omits max",async()=>{
 const store=await Store.open(":memory:");
 let cap:number|undefined, ctx:number|undefined;
 const server=createServer((_q,r)=>r.end(JSON.stringify({data:[{id:"sku",max_completion_tokens:cap,context_length:ctx}]})));
 try{
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));const addr=server.address();assert(addr&&typeof addr==="object");
  const dir={kind:"model",reference:"lab/sku",context:1000000,output:384000};
  const saved={name:"fixture",preset:"openai-compatible",api:"openai-completions",options:{baseURL:"http://127.0.0.1:"+addr.port+"/v1",apiKey:"synthetic"},models:{sku:{name:"SKU",directoryLimits:dir,channelLimits:{output:32000,context:1048000},providerOutputCap:32000,providerContextCap:1048000,limit:{context:1000000,output:384000},contextSource:"catalog",outputSource:"catalog"}}};
  const config={model:"p/sku",provider:{p:saved}};await store.put("config",config);
  const catalog=new Catalog(store,{} as any);catalog.modelMetadata=async()=>({at:Date.now(),data:{},labs:{"lab/sku":{id:"lab/sku",limit:{context:1000000,output:384000}}}});
  const draft=structuredClone(saved);draft.models.sku.channelLimits.output=1000;draft.models.sku.providerOutputCap=1000;
  const result=await discoverAndRefreshProviderNames(store,catalog,"p",draft,config as any);const row=(await store.get<any>("config",{})).provider.p.models.sku;
  assert.equal(result.nameRefresh,"saved");
  assert.deepEqual(row.channelLimits,{output:32000,context:1048000,retained:["context","output"]});
  assert.equal(result.models.sku.providerOutputCap,32000,"transient submitted cap must not supply historical observations");
  assert.equal(row.providerOutputCap,32000,"saved exact connection last known cap must not disappear when cache is empty and field omitted");
  assert.equal(modelOutput(row),32000);
  // The catalog and actual wire construction remain safe on a cold runtime lookup too.
  const current=await store.get<any>("config",{});
  const cold=new Catalog(store,{} as any);
  cold.modelMetadata=catalog.modelMetadata;
  const resolved=await cold.resolve(current);
  assert.equal(resolved.maxOutputTokens,32000);
  assert.equal((await bodyFor(resolved,"sys",[{role:"user",text:"hi"}],[])).body.max_tokens,32000);
  const other=structuredClone(draft);
  other.options.apiKey="synthetic-other";
  const changed=await discoverAndRefreshProviderNames(store,newCatalog(),"p",other,config as any);
  assert.equal(changed.nameRefresh,"draft");
  assert.equal(changed.models.sku.providerOutputCap,undefined,"changed credentials must not borrow stale ceilings");
  assert.equal((await store.get<any>("config",{})).provider.p.models.sku.providerOutputCap,32000);
  // Each explicit fresh value replaces the original; an omitted sibling remains pinned.
  cap=64000;
  await discoverAndRefreshProviderNames(store,newCatalog(),"p",saved,config as any);
  const raised=(await store.get<any>("config",{})).provider.p.models.sku;
  assert.equal(raised.providerOutputCap,64000);
  assert.equal(raised.providerContextCap,1048000);
  cap=8000;ctx=200000;
  await discoverAndRefreshProviderNames(store,newCatalog(),"p",saved,config as any);
  const lowered=(await store.get<any>("config",{})).provider.p.models.sku;
  assert.equal(lowered.providerOutputCap,8000);
  assert.equal(modelContext({},"sku",lowered).context,200000);
  assert.equal(modelOutput(lowered),8000);
  function newCatalog(){ const c=new Catalog(store,{} as any);c.modelMetadata=catalog.modelMetadata;return c; }
 }finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await store.close();}
});
test("partially unavailable public catalog does not turn existing lab model capacity into authoritative miss",async()=>{
 const store=await Store.open(":memory:");const server=createServer((_q,r)=>r.end(JSON.stringify({data:[{id:"sku",max_completion_tokens:32000}]})));
 try{
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));const addr=server.address();assert(addr&&typeof addr==="object");
  const dir={kind:"model",reference:"lab/sku",context:1000000,output:384000};
  const saved={name:"fixture",preset:"openai-compatible",api:"openai-completions",options:{baseURL:"http://127.0.0.1:"+addr.port+"/v1",apiKey:"synthetic"},models:{sku:{name:"SKU",directoryLimits:dir,channelLimits:{output:32000},providerOutputCap:32000,limit:{context:1000000,output:384000},contextSource:"catalog",outputSource:"catalog"}}};
  const config={model:"p/sku",provider:{p:saved}};await store.put("config",config);
  const catalog=new Catalog(store,{} as any);
  // api.json valid, models.json fetch unavailable and no cached copy.
  catalog.modelMetadata=async()=>({at:Date.now(),data:{vendor:{models:{other:{limit:{context:2000,output:1000}}}}}});
  await discoverAndRefreshProviderNames(store,catalog,"p",saved,config as any);const row=(await store.get<any>("config",{})).provider.p.models.sku;
  assert.deepEqual(row.directoryLimits,dir,"absence of lab catalog response is not an authoritative miss");
  assert.equal(row.limit.output,384000);
  // Both source failures (including stale cached old entries) are non-authoritative.
  const failedProvider=new Catalog(store,{} as any);
  failedProvider.modelMetadata=async()=>({at:Date.now(),data:{},providerComplete:false,labs:{"lab/sku":{id:"lab/sku",limit:{context:64000,output:8192}}}});
  await discoverAndRefreshProviderNames(store,failedProvider,"p",saved,config as any);
  assert.deepEqual((await store.get<any>("config",{})).provider.p.models.sku.directoryLimits,dir);
  const staleLab=new Catalog(store,{} as any);
  staleLab.modelMetadata=async()=>({at:Date.now(),data:{},labs:{"lab/other":{id:"lab/other",limit:{context:64000,output:8192}}},labComplete:false});
  await discoverAndRefreshProviderNames(store,staleLab,"p",saved,config as any);
  assert.deepEqual((await store.get<any>("config",{})).provider.p.models.sku.directoryLimits,dir);
  // A genuinely complete lookup may remove a missing directory entry (but not the API cap).
  const completeMiss=new Catalog(store,{} as any);
  completeMiss.modelMetadata=async()=>({at:Date.now(),data:{},providerComplete:true,labs:{"lab/other":{id:"lab/other",limit:{context:64000,output:8192}}},labComplete:true});
  await discoverAndRefreshProviderNames(store,completeMiss,"p",saved,config as any);
  const missing=(await store.get<any>("config",{})).provider.p.models.sku;
  assert.deepEqual(missing.directoryLimits,{});
  assert.equal(missing.limit,undefined);
  assert.equal(missing.providerOutputCap,32000);
 }finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await store.close();}
});

test("each positive provider field refreshes without erasing the other previously exact lab field during a partial outage", async () => {
  const store = await Store.open(":memory:");
  const server = createServer((_q, r) => r.end(JSON.stringify({data: [{id:"sku",max_completion_tokens:32000}]})));
  try {
    await new Promise<void>(r => server.listen(0,"127.0.0.1",r));
    const addr=server.address();assert(addr&&typeof addr==="object");
    const base="http://127.0.0.1:"+addr.port+"/v1";
    const dir={kind:"model",reference:"lab/sku",context:1000000,output:384000};
    const saved={preset:"openai-compatible",api:"openai-completions",options:{baseURL:base,apiKey:"synthetic"},models:{sku:{
      name:"SKU",directoryLimits:dir,channelLimits:{output:32000},providerOutputCap:32000,
      limit:{context:1000000,output:384000},contextSource:"catalog",outputSource:"catalog",
    }}};
    for (const [fresh,retained,newValue,oldValue] of [["context","output",900000,384000],["output","context",128000,1000000]] as const) {
      const config={model:"p/sku",provider:{p:saved}};
      await store.put("config",config);
      const catalog=new Catalog(store,{} as any);
      catalog.modelMetadata=async()=>({at:Date.now(),providerComplete:true,labComplete:false,
        data:{gateway:{api:base,models:{sku:{id:"sku",limit:{[fresh]:newValue}}}}}});
      const result=await discoverAndRefreshProviderNames(store,catalog,"p",saved,config as any);
      const row=(await store.get<any>("config",{})).provider.p.models.sku;
      assert.equal(row.limit[fresh],newValue);
      assert.equal(row.limit[retained],oldValue,"omission during outage cannot erase the previous verified catalog field");
      assert.equal(row.directoryLimits[fresh],newValue);
      assert.equal(row.directoryLimits[retained],oldValue);
      assert.deepEqual(directoryLimitSource(row.directoryLimits,fresh),{kind:"provider",reference:"gateway/sku"});
      assert.deepEqual(directoryLimitSource(row.directoryLimits,retained),{kind:"model",reference:"lab/sku"});
      assert.deepEqual(row.directoryLimits.retained,[retained]);
      assert.equal(result.models.sku.directoryLimits[retained],oldValue);
      assert.deepEqual(directoryLimitSource(result.models.sku.directoryLimits,retained),{kind:"model",reference:"lab/sku"});
      assert.equal(row.providerOutputCap,32000);
      assert.equal(modelOutput(row),32000);
      // Repeat the same observation to ensure retained fields remain attached to their
      // original source. Manually override just the previously retained value.
      const manualConfig=await store.get<any>("config",{});
      const manualRow=manualConfig.provider.p.models.sku;
      manualRow.limit[retained]=9999;manualRow[retained+"Source"]="manual";
      await store.put("config",manualConfig);
      await discoverAndRefreshProviderNames(store,catalog,"p",manualConfig.provider.p,manualConfig);
      const pinned=(await store.get<any>("config",{})).provider.p.models.sku;
      assert.equal(pinned.limit[retained],9999);
      assert.equal(pinned.directoryLimits[retained],oldValue);
      assert.deepEqual(directoryLimitSource(pinned.directoryLimits,retained),{kind:"model",reference:"lab/sku"});
      // A reachable, exact canonical lab can fill the missing provider field, with
      // its own origin and without treating the value as a provider hard ceiling.
      catalog.modelMetadata=async()=>({at:Date.now(),providerComplete:true,labComplete:true,
        data:{gateway:{api:base,models:{sku:{id:"sku",limit:{[fresh]:newValue}}}}},
        labs:{"lab/sku":{id:"lab/sku",limit:{[retained]:76543}}}});
      await discoverAndRefreshProviderNames(store,catalog,"p",manualConfig.provider.p,manualConfig);
      const exact=(await store.get<any>("config",{})).provider.p.models.sku;
      assert.equal(exact.directoryLimits[retained],76543);
      assert.deepEqual(directoryLimitSource(exact.directoryLimits,retained),{kind:"model",reference:"lab/sku"});
      assert.equal(exact.directoryLimits.retained,undefined);
      assert.equal(exact.limit[retained],9999);
      // Once both directories are complete, a missing field really is unknown. Remove
      // only automatic catalog metadata; the expressly pinned manual field survives.
      catalog.modelMetadata=async()=>({at:Date.now(),providerComplete:true,labComplete:true,
        data:{gateway:{api:base,models:{sku:{id:"sku",limit:{[fresh]:newValue}}}}},
        labs:{"lab/other":{id:"lab/other",limit:{context:64000,output:8192}}}});
      await discoverAndRefreshProviderNames(store,catalog,"p",manualConfig.provider.p,manualConfig);
      const complete=(await store.get<any>("config",{})).provider.p.models.sku;
      assert.equal(complete.directoryLimits[retained],undefined);
      assert.equal(complete.directoryLimits.retained,undefined);
      assert.equal(complete.limit[retained],9999);
      assert.equal(complete.limit[fresh],newValue);
    }
  } finally {server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await store.close();}
});
