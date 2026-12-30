import test from "node:test";
import assert from "node:assert/strict";
import {runPolaris} from "../server/core/polaris";
import {CASES,metrics,namedSymbols,runCase} from "./polaris-nova-parity.fixture";
for(const c of CASES)test(`Nova Polaris parity: ${c.name}`,async()=>{
  const r=await runCase(runPolaris,c);console.log("PARITY_METRICS",JSON.stringify(metrics(r)));
  assert.equal(r.posts,1,"retain the single original fixed auxiliary selection");assert.equal(r.modelRequests,1);
  const has=(m:string)=>r.content.includes(m);
  if(c.name==="architecture")assert(has("ARCH_IMPL_NONCE"),"coarse selection omitted known real implementation");
  else if(c.name==="architecture prefixes"){assert(has("ARCH_IMPL_NONCE"));assert(has("PROVIDER_IMPL_NONCE"));}
  else if(c.name==="architecture diversity"){for(let i=0;i<8;i++)assert(has(`LAYER_${i}_IMPLEMENTATION`),`lost implementation layer ${i}`);assert(r.outputBytes<=220*1024);}
  else if(c.name==="explicit tiny ranges"){assert(!has("NOT_A_REQUESTED_RANGE"));assert.equal(r.files.length,2);assert(r.outputBytes<1024);}
  else if(c.name==="location body cap"){assert(has("function implementationDesign("));assert(!has("BODY_ONLY_AT_END"),"code identifiers must not turn location-only requests into full-body retrieval");}
  else if(c.name==="ts owner"){assert(has("OWNER_RIGHT_NONCE"));assert(!has("OWNER_WRONG_NONCE"),"wrong owner leaked");}
  else if(c.name==="ts import"){assert(has("TS_IMPORT_NONCE"));assert(!has("TS_FOREIGN_NONCE"));}
  else if(c.name==="go import")assert(has("GO_HELPER_NONCE"));
  else if(c.name==="go platform"){assert(has("LINUX_NONCE"));assert(!has("WINDOWS_NONCE"));}
  else if(c.name==="named overflow"){for(const name of namedSymbols)assert(r.rows.some(l=>l.includes(`${name}(`)),`omitted ${name}`);for(const name of namedSymbols)assert(has(`${name}(`));}
  else if(c.name==="overlap"){assert.equal(r.content.split("OVERLAP_ONCE_NONCE").length-1,1);assert(has("HELPER_TAIL_NONCE"));}
  else if(c.name==="ordinary helper"){assert(has("SIMPLE_HELPER_NONCE"));assert(!has("UNRELATED_NONCE"));}
  else if(c.name==="ambiguous go")assert(!has("GO_WRONG_NONCE"));
});
