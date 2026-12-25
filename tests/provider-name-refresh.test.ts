import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Auth } from "../server/core/auth";
import { Catalog } from "../server/core/catalog";
import { discoverAndRefreshProviderNames } from "../server/core/provider-name-refresh";
import { saveUserConfig } from "../server/core/user-config";
import { maskedConfig } from "../server/core/config";

test("one directory refresh persists only names of existing models; rejects changed identity, stale results and missing labels", async () => {
  const store = await Store.open(":memory:");
  try {
    const auth = new Auth(store, "setup-token-1234567890");
    await auth.setup({ setupToken: "setup-token-1234567890", username: "admin", password: "password123456" });
    const user = await auth.add({ username:"model-tester", password:"password123456", role:"operator" });
    const catalog=new Catalog(store,{} as any);
    catalog.modelMetadata=async()=>null;
    const config:any={provider:{x:{preset:"openai-compatible",api:"openai-completions",options:{baseURL:"https://fixture.invalid/v1",apiKey:"fixture-only-key"},models:{
      vendor:{id:{name:"Legacy",limit:{context:123456},reasoningEfforts:["high"]}},
      pinned:{name:"My alias",nameSource:"manual",catalogName:"Old"},
      absent:{name:"Do not overwrite",nameSource:"catalog",catalogName:"Do not overwrite"},
    }}}};
    await store.put("config",config);
    await saveUserConfig(store,user.id,{provider:config.provider},{systemConfig:config});
    const raw = async (uid?: string):Promise<any> => uid ? JSON.parse((await store.getUserConfigRaw(uid))!) : store.get("config",{});
    for(const uid of [undefined,user.id]) {
      const initial=await raw(uid);
      const draft=maskedConfig(config).provider.x;
      draft.models.vendor.id.limit.context=999999;
      draft.options.headers={};
      let hooks:()=>Promise<void>=async()=>{};
      let requests=0;
      catalog.models=async(p)=>{requests++;if(requests===1)assert.equal(p.options.headers,undefined,"must refresh the stored connection cache");await hooks();return {models:{"VENDOR/ID":{name:"New"},"pinned":{name:"New pinned"},absent:{name:"Fallback"},unconfigured:{name:"New model"}},observedNames:{"VENDOR/ID":"New",pinned:"New pinned",unconfigured:"New model"}}};
      const result=await discoverAndRefreshProviderNames(store,catalog,"x",draft,config,uid);
      assert.equal(result.nameRefresh,"saved");assert.equal(result.updatedNames,2);assert.equal(requests,1);
      const current=await raw(uid);
      const expected=structuredClone(initial.provider.x);
      Object.assign(expected.models.vendor.id,{name:"New",nameSource:"catalog",catalogName:"New"});
      Object.assign(expected.models.pinned,{catalogName:"New pinned"});
      assert.deepEqual(current.provider.x,expected);
      for(const changed of [{...draft,options:{...draft.options,apiKey:"new-key"}},{...draft,options:{...draft.options,apiKey:"",baseURL:"https://other.invalid/v1"}}]) {
        const bad=await discoverAndRefreshProviderNames(store,catalog,"x",changed,config,uid);
        assert.equal(bad.nameRefresh,"draft");assert.equal(bad.updatedNames,0);
      }
      const after=await raw(uid);assert.deepEqual(after,current);
      // A concurrent edit wins. Name refresh must not restore the old provider or its limits.
      hooks=async()=>{const c=await raw(uid);c.provider.x.models.pinned.name="Later alias";
        if(uid)await store.setUserConfigRaw(uid,JSON.stringify(c));else await store.put("config",c);};
      const raced=await discoverAndRefreshProviderNames(store,catalog,"x",draft,config,uid);
      assert.equal(raced.nameRefresh,"draft");assert.equal((await raw(uid)).provider.x.models.pinned.name,"Later alias");
    }
  } finally {await store.close();}
});

test("actual directory parser excludes absent/fallback labels from the authoritative name map", async () => {
  const {createServer}=await import("node:http");
  let unavailable=false, hits=0;
  const server=createServer((_req,res)=>{
    hits++;res.setHeader("content-type","application/json");
    if(unavailable){res.statusCode=503;res.end("{}");return;}
    res.end(JSON.stringify({data:[{id:"vendor-v4.1",display_name:"Vendor V4",supported_endpoints:["/chat/completions"]},{id:"vendor-empty",supported_endpoints:["/chat/completions"]}]}));
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  const address=server.address();assert(address&&typeof address==="object");
  const store=await Store.open(":memory:");
  try {
    const catalog=new Catalog(store,{} as any);
    catalog.modelMetadata=async()=>({at:Date.now(),data:{"openai-compatible":{npm:"@ai-sdk/openai-compatible",models:{"vendor-empty":{name:"Metadata fallback",tool_call:true},"vendor-v4.1":{name:"Metadata name",tool_call:true}}}}});
    const p={preset:"openai-compatible",api:"openai-completions",options:{baseURL:`http://127.0.0.1:${address.port}`},models:{"vendor-v4.1":{name:"Legacy"},"vendor-empty":{name:"Keep old"}}};
    const ok=await catalog.discoverModels(p);
    assert.deepEqual(ok.observedNames,{"vendor-v4.1":"Vendor V4"});
    assert.equal(ok.models["vendor-v4.1"].name,"Vendor V4");
    assert.equal(ok.models["vendor-empty"].name,"Keep old");
    unavailable=true;
    const fallback=await catalog.discoverModels(p);
    assert.deepEqual(fallback.observedNames,{});
    assert.equal(fallback.models["vendor-empty"].name,"Keep old");
    assert.equal(hits,2);
  } finally {await store.close();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
