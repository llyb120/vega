import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Store,type Message,type Session} from "../server/core/store";
import {Engine} from "../server/core/engine";
import {Catalog} from "../server/core/catalog";
import {Subscriptions} from "../server/core/subscriptions";
import {Chrome} from "../server/core/chrome";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {Redactor} from "../server/core/util";
import type {Task} from "../server/core/employee";
import {fixturePacket} from "./model-text-fixture";
import {ReviewEvidenceCatalog} from "../server/core/review-evidence-query";
import type {Proof} from "../server/core/delivery-review";
import {createHash} from "node:crypto";
import {renderModelText} from "../server/core/model-protocol";
import {saveReviewEvidence,openReviewEvidence,evidenceChunkKind,evidenceSourceKind} from "../server/core/review-evidence-store";
import {auditInputManifestKind,auditInputChunkKind,readAuditInputManifest,readAuditInputChunk} from "../server/core/audit-input-archive";

const verdict=(refs:string[])=>JSON.stringify({passed:true,basis:"receipts",refs,missing:[]});
const detail=("A".repeat(4096)+"\n").repeat(25);
const needle="FIXTURE_TARGET_7391";
const raw=detail.slice(0,49150)+needle+detail.slice(49150)+"\n"+Array(7).fill("FIND_SENTINEL").join("Z".repeat(1100)+"\n");
async function seed(store:Store,source:Session,text=raw,callId="synthetic-source"){
  const preview="Synthetic source bounded head/tail; omitted middle.";
  await store.append(source.id,{role:"assistant",calls:[{id:callId,name:"read",arguments:{path:"synthetic.txt"}}]});
  const pointer=await saveReviewEvidence(store,source,{id:callId,name:"read"},text,preview);
  const row=await store.append(source.id,{role:"tool",callId,name:"read",text:preview,reviewEvidence:pointer});
  return {row,pointer,ref:"main#"+row.seq};
}
async function fixture(){
  const store=await Store.open(":memory:");
  const root=await store.newSession({taskId:"task",ownerId:"alice",employeeId:"agent",asyncCoordinator:true});
  const task:Task={id:"task",owner:{token:"alice",name:"Alice"},workSession:root.id,text:"Verify the synthetic observation independently",
    status:"running",profile:"lightweight",createdAt:Date.now(),cwd:process.cwd()};
  const seeded=await seed(store,root);
  const delivery={summary:"Fixture observations",body:"Synthetic report with independently checked raw data.",evidence:seeded.ref,files:[],waived:[]};
  return {store,root,task,delivery,...seeded};
}
test("historical full source can be read in bounded pages beyond 48K and twelve pages, through actual SQLite",async t=>{
  const f=await fixture();t.after(()=>f.store.close());
  const source=await openReviewEvidence(f.store,f.root,f.row,new AbortController().signal);
  assert(source);
  let reconstructed="",pages=0;
  for(let offset=0;offset<raw.length;offset+=4096){
    const page=await source.read(offset,4096);
    reconstructed+=page.result; pages++;
  }
  assert(pages>12 && reconstructed.length>48000);
  assert.equal(reconstructed,raw);
  assert.match(reconstructed,new RegExp(needle));
  await f.store.clearSessionHistory(f.root.id);
  assert.equal(await openReviewEvidence(f.store,f.root,f.row,new AbortController().signal),undefined);
  for(const kind of [evidenceSourceKind(f.root.id),evidenceChunkKind(f.root.id)])
    assert.equal((await f.store.all("SELECT id FROM objects WHERE kind=?",kind)).length,0);
});
test("historical pointers, forged source, foreign owner, missing chunks and retirement cannot become an archive PASS",async t=>{
  const f=await fixture();t.after(()=>f.store.close());
  const source=await openReviewEvidence(f.store,f.root,f.row,new AbortController().signal);
  assert(source);
  assert.match((await source.read(49140,100)).result,new RegExp(needle));
  assert.equal(await openReviewEvidence(f.store,{...f.root,ownerId:"foreign"},f.row,new AbortController().signal),undefined);
  assert.equal(await openReviewEvidence(f.store,f.root,{...f.row,text:"forged"},new AbortController().signal),undefined);
  assert.equal(await openReviewEvidence(f.store,f.root,{...f.row,callId:"other"},new AbortController().signal),undefined);
  const manifest=await f.store.object<any>(evidenceSourceKind(f.root.id),f.pointer.id);
  const victim=manifest.chunks[3].key;
  await f.store.remove(evidenceChunkKind(f.root.id),victim);
  const damaged=await openReviewEvidence(f.store,f.root,f.row,new AbortController().signal);
  if(damaged)await assert.rejects(damaged.verifyAll(), /chunk missing or changed/);
  await f.store.save("retired-task-history",f.root.taskId!,{});
  assert.equal(await openReviewEvidence(f.store,f.root,f.row,new AbortController().signal),undefined);
});

test("capture excludes secret envelopes before chunking and cancellation stops querying",async t=>{
  const f=await fixture();t.after(()=>f.store.close());
  const secret="z".repeat(16378)+"\nAuthorization: Bearer synthetic-secret-only-fixture";
  const p=await saveReviewEvidence(f.store,f.root,{id:"fixture-secret",name:"read"},secret,"bounded");
  assert.equal(p.state,"sensitive_omitted");
  assert.equal(await f.store.object(evidenceSourceKind(f.root.id),p.id),undefined);
  const abort=new AbortController();
  const source=await openReviewEvidence(f.store,f.root,f.row,abort.signal);
  assert(source);abort.abort();
  await assert.rejects(source.read(0,4096));
});

test("query directory rejects excluded proof even if its earlier projection is available, and labels upstream partial output",async t=>{
  const f=await fixture();t.after(()=>f.store.close());
  const proof:Proof={ref:f.ref,tool:"read",ok:true,result:f.row.text!};
  const map=new Map([[proof,f.row.text!]]);
  const catalog=new ReviewEvidenceCatalog(f.store,map,new Redactor(),new AbortController().signal,[{session:f.root,rows:[f.row]}],[],[]);
  await catalog.initialize();
  assert.equal(catalog.canQuery(proof),false);
  assert.deepEqual(await catalog.read(proof,0,4096),{unavailable:"out_of_scope"});
  const p=await saveReviewEvidence(f.store,f.root,{id:"limited",name:"read"},"... [truncated 50 bytes] ...","preview",true);
  assert(p.partial);
  const partial=await f.store.append(f.root.id,{role:"tool",name:"read",callId:"limited",text:"preview",reviewEvidence:p});
  const pp:Proof={ref:"main#"+partial.seq,tool:"read",result:"preview",ok:true};
  const c=new ReviewEvidenceCatalog(f.store,new Map([[pp,"preview"]]),new Redactor(),new AbortController().signal,
    [{session:f.root,rows:[partial]}],[pp],[]);
  await c.initialize();assert.equal(c.describe(pp).completeness,"captured_partial");
  const actual=await c.read(pp,0,4096);assert(actual&&"result" in actual);
  assert.equal(actual.sourceCoverage,"host_received_partial");
});

test("historical compacted tool preview is never reclassified as a complete source or used to follow an archivePath",async t=>{
  const f=await fixture();t.after(()=>f.store.close());
  const raw=[
    JSON.stringify({phaseSession:"fixture-stage",resultArchived:true,resultArchivePath:"/fixture/old.json",truncated:true,result:"short"}),
    JSON.stringify({archivePath:"/fixture/"+"x".repeat(300),truncated:true,preview:"short"}),
    "head\n\n…[elided tool result — 90000 bytes archived at /fixture/old.txt; use read with offset/limit to inspect it]\n\ntail",
    "This ordinary prose mentions archivePath, archivedToolOutput, inlineTruncated and truncated without an actual host archive marker.",
  ];
  const proofs=raw.map((text,i):Proof=>({ref:"main#"+(10+i),tool:"read",ok:true,result:text}));
  const catalog=new ReviewEvidenceCatalog(f.store,new Map(proofs.map((p,i)=>[p,raw[i]!])),new Redactor(),new AbortController().signal,[{session:f.root,rows:[]}],proofs,[]);
  await catalog.initialize();
  for(const p of proofs.slice(0,3)){
    assert.equal(catalog.describe(p).completeness,"preview_only");
    assert.deepEqual(await catalog.read(p,0,4096),{unavailable:"not_captured",sourceChars:undefined});
  }
  assert.equal(catalog.describe(proofs[3]!).completeness,"inline");
  const p=await catalog.read(proofs[3]!,0,4096);
  assert(p&&"result" in p&&p.result===raw[3]);
});
