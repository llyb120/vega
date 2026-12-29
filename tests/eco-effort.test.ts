import test from "node:test";
import {resolveModel,wireOptions} from "../server/core/config";
import assert from "node:assert/strict";
import { convertCatalog, enrichSavedModelsCapabilities } from "../server/core/model-capabilities";
import { listEffectiveVariantKeys, mergeCatalogModels, dedupeProviderModels } from "../shared/reasoning-efforts";
const base="kimi-k3.2-flash", eco=base+"-eco";
const caps=(...values:string[])=>({reasoning:true,reasoning_options:[{type:"effort",values}]});
const directory:any={moonshotai:{models:{[base]:{...caps("low","high"),limit:{context:1048576,output:32000},modalities:{input:["image"]},provider:{npm:"@ai-sdk/anthropic"}}}},opendesign:{models:{[eco]:{name:eco}}}};
const models=(rows:any[],cat:any=directory,preset="opendesign")=>convertCatalog({data:rows},undefined,cat,preset,"openai-completions");
const keys=(m:any,id=eco)=>listEffectiveVariantKeys(m,id);
test("Eco uses only the same endpoint or a uniquely identified original; no routing, limits or other abilities travel",()=>{
  for(const preset of ["opendesign","openai-compatible"]) {
    const out=models([{id:eco,max_output_tokens:8192},{id:base}],directory,preset);
    assert.deepEqual(keys(out[eco]),["low","high"]);
    assert.equal(out[eco].providerOutputCap,8192);
    assert.equal(out[eco].limit,undefined); assert.equal(out[eco].api,undefined); assert.equal(out[eco].modalities,undefined);
  }
  const evil={reasoning:true,variants:{low:{reasoningEffort:"low",headers:{x:"nope"},baseURL:"bad"},high:{reasoningEffort:"high"}},api:"openai-responses",options:{headers:{x:"nope"},baseURL:"https://private.invalid"}};
  assert.deepEqual(keys(enrichSavedModelsCapabilities({[eco]:{},[base]:evil})[eco]),[]);
  const saved=enrichSavedModelsCapabilities({[eco]:{name:"mine",limit:{context:999,output:123}},[base]:{reasoning:true,variants:{low:{reasoningEffort:"low",headers:{x:"never"}},high:{reasoningEffort:"high"}},api:"openai-responses"}});
  assert.deepEqual(keys(saved[eco]),["low","high"]); assert.deepEqual(saved[eco].variants.low,{reasoningEffort:"low"});
  assert.deepEqual(saved[eco].limit,{context:999,output:123}); assert.equal(saved[eco].api,undefined);
});
test("stable identity, strict qualified original, date priority, no unrelated or ambiguous publisher",()=>{
  const rows=[{id:base,...caps("high"),owned_by:"MoonshotAI"},{id:eco,owned_by:"opendesign"},
    {id:base+"-1214",...caps("low")},{id:eco+"-1214"},{id:eco+"-1220"}];
  const out=models(rows,{});assert.deepEqual(keys(out[eco]),["high"]);assert.deepEqual(keys(out[eco+"-1214"]),["low"]);assert.deepEqual(keys(out[eco+"-1220"]),["high"]);
  const only={base:{models:{[base]:caps("low","high")}}};
  assert.deepEqual(keys(models([{id:eco},{id:base}],only)[eco]),[]);
  assert.deepEqual(keys(models([{id:eco,owned_by:"openai"},{id:base,owned_by:"moonshotai",...caps("low")}])[eco]),[]);
  assert.deepEqual(keys(models([{id:eco,owned_by:"moonshot",canonical_model_id:"openai/"+eco}])[eco]),[]);
  assert.deepEqual(keys(models([{id:eco,owned_by:"moonshot",canonical_model_id:"moonshotai/other"}])[eco]),[]);
  const ambiguous={...directory, openai:{models:{[base]:caps("max")}}};
  assert.deepEqual(keys(models([{id:eco}],ambiguous)[eco]),[]);
  assert.deepEqual(keys(models([{id:"moonshotai/"+eco}],ambiguous)["moonshotai/"+eco]),["low","high"]);
  assert.deepEqual(keys(models([{id:"unknown/"+eco}],ambiguous)["unknown/"+eco]),[]);
});
test("an exact prohibition or finite list survives stale configs, manual presets, de-duplication and saved-only enrichment",()=>{
  const stored:any={[eco]:{variants:{high:{reasoningEffort:"high"}},reasoning:true,options:{supportsReasoningEffort:true},reasoningEfforts:["high","low"],reasoningEffortOverride:true},[base]:caps("low","high")};
  for(const [entry,allowed] of [[{reasoning:false},[]],[{reasoning_options:[]},[]],[{reasoning_options:[{type:"effort",values:[]}]},[]],[{options:{supportsReasoningEffort:false}},[]],[caps("low"),["low"]]] as [any,string[]][]) {
    const fresh=models([{id:eco,...entry},{id:base,...caps("low","high")}]);
    assert.deepEqual(keys(fresh[eco]),allowed);
    const merged=mergeCatalogModels(fresh,stored);
    assert.deepEqual(keys(merged[eco]),allowed);
    const persisted=enrichSavedModelsCapabilities(JSON.parse(JSON.stringify(merged)),directory,"opendesign");
    assert.deepEqual(keys(persisted[eco]),allowed);
    const next=mergeCatalogModels(models([{id:eco},{id:base,...caps("low","high")}]),persisted);
    assert.deepEqual(keys(next[eco]),allowed);
    const dated=eco+"-1214";
    const dedup=dedupeProviderModels({[dated]:{name:"Same",variants:{high:{reasoningEffort:"high"}}},[eco]:{...next[eco],name:"Same"}},{selectedIds:new Set([eco])});
    assert.deepEqual(keys(dedup[eco]),allowed);
  }
});
test("conflicting live siblings cannot mask the genuine origin; canonical aliases are not name guesses",()=>{
  const directory={moonshotai:{models:{shared:caps("low"),"original-eco":{},real:caps("high")}}};
  const res=models([
    {id:"shared-eco",owned_by:"moonshotai"},{id:"shared",owned_by:"openai",...caps("ultra")},
    {id:"original-eco",owned_by:"relay"},{id:"original",owned_by:"openai",...caps("ultra")},
    {id:"branded-eco",canonical_model_id:"moonshotai/real"},
    {id:"wrong-eco",canonical_model_id:"moonshotai/missing"},{id:"wrong",canonical_model_id:"moonshotai/other",...caps("max")},
  ],directory);
  assert.deepEqual(keys(res["shared-eco"]),["low"]);assert.deepEqual(keys(res["original-eco"]),[]);
  assert.deepEqual(keys(res["branded-eco"]),["high"]);assert.deepEqual(keys(res["wrong-eco"]),[]);
  const labs={["moonshotai/"+base]:{id:"moonshotai/"+base,...caps("low","high")}};
  const labOnly=convertCatalog({data:[{id:eco}]},undefined,{},"openai-compatible","openai-completions",labs);
  assert.deepEqual(keys(labOnly[eco]),["low","high"]);
});
test("saved legacy positives yield to an exact current directory denial; new explicit channel evidence replaces old ceilings",()=>{
  const old:any={[eco]:{reasoning:true,variants:{high:{reasoningEffort:"high"}}}};
  const meta={opendesign:{models:{[eco]:{reasoning:false}}}};
  assert.deepEqual(keys(enrichSavedModelsCapabilities(old,meta,"opendesign")[eco]),[]);
  const yes=models([{id:eco,...caps("low","high")}]);
  const no=models([{id:eco,reasoning:false}]);
  assert.deepEqual(keys(mergeCatalogModels(yes,no)[eco]),["low","high"]);
  const privateConfig:any={[eco]:{options:{baseURL:"https://separate.fixture.invalid",headers:{"X-Fixture":"fixture"}}}};
  assert.deepEqual(keys(mergeCatalogModels(yes,privateConfig)[eco]),[]);
});
test("OpenRouter null means all declared tiers, [] means none; other compatible endpoints cannot use this convention",()=>{
  function list(supported_efforts:any,mandatory:boolean,preset="openrouter") {
    return keys(models([{id:eco,reasoning:{supported_efforts,mandatory}}],{},preset)[eco]);
  }
  assert.deepEqual(list(null,false),["none","minimal","low","medium","high","xhigh","max"]);
  assert.deepEqual(list(null,true),["minimal","low","medium","high","xhigh","max"]);
  assert.deepEqual(list([],false),[]);assert.deepEqual(list(["low"],true),["low"]);
  assert.deepEqual(list(null,false,"openai-compatible"),[]);
});
test("only the actual routed SKU can authorize effort: aliases to/from Eco, dated siblings, denied plain writers",()=>{
  const fresh=models([{id:base,...caps("low","high")},{id:eco,...caps("low","high")},{id:eco+"-1214",...caps("low")},{id:"writer",reasoning:false}]);
  const stale={reasoning:true,variants:{high:{reasoningEffort:"high"}}};
  for (const [target,want] of [["writer",[]],[eco+"-1214",["low"]],[eco+"-1220",[]]] as [string,string[]][]) {
    const m=enrichSavedModelsCapabilities(mergeCatalogModels(fresh,{[eco]:{localModel:target}}),undefined);
    assert.deepEqual(keys(m[eco],target),want,target);
    assert.equal(m[eco].localModel,target);
    const moved = enrichSavedModelsCapabilities({[eco]:{...fresh[eco],localModel:"writer"}},undefined);
    assert.deepEqual(keys(moved[eco],"writer"),[]);
  }
  const denied=models([{id:eco,reasoning:false},{id:base,...caps("low","high")},{id:"writer",reasoning:false}]);
  const m=enrichSavedModelsCapabilities(mergeCatalogModels(denied,{alias:{...stale,localModel:eco},writer:{...stale}}));
  assert.deepEqual(keys(m.alias),[]);assert.deepEqual(keys(m.writer,"writer"),[]);
});

test("bare-SKU requests cannot revive blocked defaults from provider or nested protocol options",()=>{
  for (const format of ["kimi","openrouter","openai-completions"]) {
    for (const entry of [{reasoning:false},{reasoning_options:[]},caps("low")]) {
      const rows=models([{id:eco,...entry}]);
      const config:any={model:"p/"+eco,provider:{p:{api:"openai-completions",options:{baseURL:"https://fixture.invalid",thinkingFormat:format,
        reasoningEffort:"high",reasoning_effort:"high",reasoning:{effort:"high",summary:"auto"}},models:{
          [eco]:{...rows[eco],reasoningEffortOverride:true,reasoningEfforts:["high"]}
        }}}};
      const model=resolveModel(config),wire=wireOptions(model);
      assert.equal(model.options.reasoningEffort,undefined); assert.equal(model.options.reasoning_effort,undefined);
      assert.equal(wire.reasoning_effort,undefined);assert.equal(wire.reasoning?.effort,undefined);
      assert.equal(wire.reasoning?.summary,"auto");
      assert.throws(()=>resolveModel(config,"p/"+eco+"/variant/high"),/Variant not configured/);
      if ("reasoning_options" in entry && entry.reasoning_options?.length) {
        config.provider.p.options.reasoningEffort="low";
        assert.equal(resolveModel(config).options.reasoningEffort,undefined,"manual high-only override excludes low defaults");
        config.provider.p.models[eco].reasoningEfforts=["low","high"];
        assert.equal(resolveModel(config).options.reasoningEffort,"low","actually supported manually allowed bare default survives");
      }
    }
  }
});

test("an explicit Low replaces a conflicting yet supported High default without discarding unrelated reasoning options",()=>{
  const rows=models([{id:eco,...caps("low","high")}]);
  for(const api of ["openai-completions","openai-responses"]) {
    const config:any={model:"p/"+eco+"/variant/low",provider:{p:{api,models:rows,
      options:{baseURL:"https://fixture.invalid",reasoning_effort:"high",reasoning:{effort:"high",summary:"auto"}}}}};
    const body=wireOptions(resolveModel(config));
    assert.equal(api==="openai-completions"?body.reasoning_effort:body.reasoning.effort,"low");
    assert.equal(api==="openai-completions"?body.reasoning?.effort:body.reasoning_effort,undefined);
    assert.equal(body.reasoning?.summary,"auto");
  }
});

test("manual thinking checkbox veto on exact and aliased SKU survives refresh, and user may switch it back on",()=>{
  const raw=models([{id:eco,...caps("low","high")}]);
  let saved:any={[eco]:{reasoning:false},alias:{localModel:eco,reasoning:false}};
  for(let i=0;i<2;i++) {
    saved=enrichSavedModelsCapabilities(mergeCatalogModels(raw,JSON.parse(JSON.stringify(saved))));
    for(const key of [eco,"alias"]) {
      assert.equal(saved[key].reasoning,false); assert.deepEqual(keys(saved[key]),[]);
      assert.deepEqual(saved[key].effortCapability.values,["low","high"],"the actual observation remains immutable");
    }
  }
  for(const key of [eco,"alias"]) saved[key].reasoning=true;
  saved=enrichSavedModelsCapabilities(mergeCatalogModels(raw,saved));
  for(const key of [eco,"alias"]) assert.deepEqual(keys(saved[key]),["low","high"]);
});

test("real SKU evidence × logical row policy: selector, explicit variant and bare default follow the same contract",()=>{
  const evidence: [string,any[],any,string[]][]=[
    ["exact finite",[{id:eco,...caps("low","high")}],{},["low","high"]],
    ["narrow",[{id:eco,...caps("low")}],{},["low"]],
    ["empty",[{id:eco,...caps()}],{},[]],
    ["disabled",[{id:eco,reasoning:false}],{},[]],
    ["family",[{id:eco},{id:base,...caps("low")}],{},["low"]],
    ["no proof",[{id:eco}],{},[]],
  ];
  for (const [label,rows,dir,physical] of evidence) for(const manual of [undefined,[],["low"],["high","custom"]]) {
    const fresh=models(rows,dir);
    const policy=manual?{reasoningEffortOverride:true,reasoningEfforts:manual}:{};
    const saved = enrichSavedModelsCapabilities(mergeCatalogModels(fresh,{[eco]:{...policy},alias:{...policy,localModel:eco}}));
    for (const display of [eco,"alias"]) {
      const expected= label==="no proof" ? manual || [] : physical.filter(e=>!manual || manual.includes(e));
      const config:any={model:"p/"+display,provider:{p:{api:"openai-completions",options:{baseURL:"https://fixture.invalid"},models:saved}}};
      const row=saved[display];
      assert.deepEqual(keys(row,display),expected,label+" "+display+" "+manual);
      for (const effort of ["low","high","custom"]) {
        config.provider.p.options.reasoningEffort=effort;
        const bare=wireOptions(resolveModel(config));
        assert.equal(bare.reasoning_effort,expected.includes(effort)?effort:undefined,label+" default "+display+" "+effort);
        if(expected.includes(effort)) assert.equal(wireOptions(resolveModel(config,"p/"+display+"/variant/"+effort)).reasoning_effort,effort);
        else assert.throws(()=>resolveModel(config,"p/"+display+"/variant/"+effort),/Variant not configured/);
      }
    }
  }
});
test("saved-only user off can be released without weakening a current exact channel or private route",()=>{
  for(const [known,want] of [[directory,["low","high"]],[{opendesign:{models:{[eco]:{reasoning:false}}}},[]]] as [any,string[]][]) {
    const map=enrichSavedModelsCapabilities({[eco]:{reasoning:false}},known,"opendesign");
    assert.deepEqual(keys(map[eco]),[]);assert.equal(map[eco].effortCapability.manualOff,"reasoning");
    map[eco].reasoning=true;
    enrichSavedModelsCapabilities(map,known,"opendesign");
    assert.deepEqual(keys(map[eco]),want);
  }
});
