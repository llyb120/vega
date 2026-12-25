import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeCatalogModels, dedupeProviderModels } from "../shared/reasoning-efforts";
import { editModelName, useCatalogName } from "../shared/model-names";
import { modelEntries } from "../server/core/config";
import { Catalog } from "../server/core/catalog";
import { alignOpendesignEco, convertCatalog } from "../server/core/model-capabilities";

test("refresh follows upstream; historical labels follow the directory; explicit aliases stay pinned", () => {
  const refresh = (saved: Record<string, any>, name: string) => mergeCatalogModels({ v: { name } }, saved);
  const auto = refresh({}, "Directory");
  assert.deepEqual(auto.v, { name:"Directory", nameSource:"catalog", catalogName:"Directory" });
  assert.equal(refresh(auto, "Renamed").v.name, "Renamed");
  assert.equal(refresh({v:{name:"Directory"}}, "Directory").v.nameSource,"catalog");
  const legacy = refresh({v:{name:"Legacy", contextSource:"catalog"}}, "Directory");
  assert.deepEqual([legacy.v.name, legacy.v.catalogName, legacy.v.nameSource], ["Directory","Directory","catalog"]);
  assert.equal(refresh(legacy,"Next").v.name,"Next");
  const pinned = structuredClone(auto);
  editModelName(pinned.v,"Directory"); // Explicit alias even if spelled identically.
  assert.equal(refresh(pinned,"Next").v.name,"Directory");
  const oldClient = structuredClone(auto);
  oldClient.v.name = "Edited elsewhere";
  assert.equal(refresh(oldClient,"Next").v.name, "Next");
  assert.equal(refresh(oldClient,"Next").v.nameSource,"catalog");
  for (const row of [auto,pinned]) {
    for (const directory of [{}, {v:{}}, {v:{name:"  "}}]) {
      const saved = mergeCatalogModels(directory, row);
      assert.equal(saved.v.name,row.v.name);
      assert.equal(saved.v.catalogName,"Directory");
      assert.equal(refresh(saved,"Returned").v.name, row===auto?"Returned":"Directory");
    }
  }
  useCatalogName(pinned.v);
  assert.equal(pinned.v.name,"Directory");
  assert.equal(refresh(pinned,"Next").v.name,"Next");
  const fallback = mergeCatalogModels({v:{name:"Fallback"}}, {v:{name:"Legacy"}}, "raw", {});
  assert.deepEqual(fallback.v, {name:"Legacy"});
  const unknown = {name:"Unknown"};
  useCatalogName(unknown);
  assert.equal(mergeCatalogModels({}, {v:unknown}).v.name,"Unknown");
  assert.equal(refresh({v:unknown},"Found").v.name,"Found");
  assert.deepEqual(modelEntries({vendor:{nested:{nameSource:"catalog"}}}),{"vendor/nested":{nameSource:"catalog"}});
});

test("editor consumes upstream provenance (not echoed aliases) and preserves in-flight edits", () => {
  const saved={A:{name:"Alias", nameSource:"manual",catalogName:"Old",reasoningEfforts:["low"],cost:{input:1},localModel:"wire-key", api:"openai-completions"}};
  const response=mergeCatalogModels({a:{name:"New",variants:{max:{reasoningEffort:"max"}}}},saved);
  assert.deepEqual(Object.keys(response),["A"]);
  assert.deepEqual(mergeCatalogModels(response,saved,"discovery"),response);
  const edited=structuredClone(saved);
  editModelName(edited.A,"Later");
  assert.equal(mergeCatalogModels(response,edited,"discovery").A.name,"Later");
  useCatalogName(edited.A);
  assert.equal(mergeCatalogModels(response,edited,"discovery").A.name,"New");
  assert.deepEqual(mergeCatalogModels({v:{name:"Echo"}},{v:{name:"Echo"}},"discovery").v,{name:"Echo"});
});

test("real directory display names are not inferred from version numbers; both runtime scopes keep exact IDs", async () => {
  const a="deepseek-v4.1-flash",d=a+"-1214",o="deepseek-v4-flash";
  const live=convertCatalog({data:[{id:d,name:"DeepSeek V4 Flash Vision Exp",supported_endpoints:["/chat/completions"]}]});
  assert.equal(mergeCatalogModels(live,{} as any)[d].name,"DeepSeek V4 Flash Vision Exp");
  const catalog = new Catalog({} as any,{} as any);
  (catalog as any).modelMetadata=async()=>undefined;
  catalog.models=async()=>({models:{[o]:{name:"Old model"},[a]:{name:"Flash"},[d]:{name:"Flash",variants:{high:{reasoningEffort:"high"}}}}});
  const p={preset:"openai-compatible",api:"openai-completions",options:{baseURL:"https://example.invalid/v1"},models:{[d]:{name:"Old",nameSource:"catalog",catalogName:"Old"}}};
  const {models,hiddenCatalogNames}=await catalog.discoverModels(p);
  assert.deepEqual(new Set(Object.keys(models)),new Set([a,o]));
  assert.deepEqual(hiddenCatalogNames,{[d]:"Flash"});
  const cfg={model:"x/"+d+"/variant/high",provider:{x:p}};
  const system=await catalog.list(cfg);
  assert.ok(system.some(row=>row.id==="x/"+d && row.name==="Flash"));
  assert.ok(system.some(row=>row.id==="x/"+o && row.name==="Old model"));
  const personal=await catalog.listUserModels({provider:{x:p},scenes:{scheduler_main:["user:x/"+d+"/variant/high"],coding:["user:x/"+o]}},"fixture");
  assert.ok(personal.some(row=>row.id==="user:x/"+d && row.name==="Flash"));
  const resolved=await catalog.resolve(cfg);
  assert.equal(resolved.id,d);
  assert.equal(resolved.options.reasoningEffort,"high");
  const row=dedupeProviderModels({roll:{},"roll-1214":{name:"Snapshot alias",nameSource:"manual",catalogName:"Snapshot"}},{selectedIds:new Set(["roll"])}).roll;
  assert.equal(row.nameSource,undefined);
  assert.equal(row.catalogName,undefined);
  assert.notEqual(row.name,"Snapshot alias");
  const eco=alignOpendesignEco({[a]:{name:"Base",nameSource:"manual",catalogName:"BASE"},[a+"-eco"]:{}})[a+"-eco"];
  assert.equal(eco.nameSource,undefined);assert.equal(eco.catalogName,undefined);
});
