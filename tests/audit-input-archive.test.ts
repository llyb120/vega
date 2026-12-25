import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Redactor } from "../server/core/util";
import { archiveAuditInput, auditInputChunkKind, auditInputManifestKind, readAuditInputChunk, readAuditInputManifest, exportAuditInput } from "../server/core/audit-input-archive";
import { flowAuditKind } from "../server/core/flow-audit";

async function seed(store: Store, root: string, id: string) {
  await store.save("flow-call:" + root, id, { id, role: "audit", at: Date.now(), status: "returned", anchor: 1 });
  await store.save(flowAuditKind(root), id, { id, role: "audit", archiveCapture: true, input: "old preview" });
}

test("exact large visible input and READ/recovery context retained, paged and deduped within root", async t => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  const root = await store.newSession({taskId: "fixture"}), foreign = await store.newSession({taskId: "other"});
  const text = "查".repeat(16383) + "😀" + "\n材料正文。".repeat(22000); // Unicode boundary and old 48k limit
  const history = [
    {role:"user",text:"original material"},
    {role:"assistant",text:"READ M4",thinking:"NEVER-hidden-reasoning"},
    {role:"user",text:"追加材料：" + text},
    {role:"system",text:"NEVER-system"},
    {role:"tool",text:"NEVER-tool-private"},
    {role:"assistant",text:"Authorization: Bearer NEVER-secret"},
  ];
  const redact = new Redactor();
  const at = performance.now();
  await seed(store,root.id,"audit-first");
  assert.equal(await archiveAuditInput(store,root.id,"audit-first",text,history,"retry with visible answer",redact),true);
  const manifest = await readAuditInputManifest(store,root,"audit-first");
  assert.ok(manifest?.state === "recorded");
  assert.equal(manifest.coverage, "host_visible_text_before_provider");
  assert.equal(manifest.components.length,history.length+2);
  assert.deepEqual(manifest.components.map(c => c.source), [...history.map(()=>"history"),"input","recovery"]);
  assert.equal(manifest.components[4].omitted,"non_visible_role");
  assert.equal(manifest.components[5].omitted,"sensitive_content");
  assert.equal(manifest.components[6].originalChars,text.length);
  assert.equal(manifest.components[6].savedChars,text.length);
  assert.ok(manifest.components[6].pages > 3);
  let assembled = "";
  for (let page = 0; page < manifest.components[6].pages; page++) {
    const payload = await readAuditInputChunk(store,root,"audit-first",6,page);
    assert.ok(payload && payload.text.length <= manifest.limits.chunkChars);
    assert.doesNotMatch(payload.text,/[\uD800-\uDBFF]$/);
    assembled += payload.text;
  }
  assert.equal(assembled,text);
  assert.equal((await readAuditInputChunk(store,root,"audit-first",7,0))?.text,"retry with visible answer");
  const before = (await store.one("SELECT count(*) n FROM objects WHERE kind=?",auditInputChunkKind(root.id)))?.n;
  await seed(store,root.id,"audit-second");
  assert.ok(await archiveAuditInput(store,root.id,"audit-second",text,history,"retry with visible answer",redact));
  assert.equal((await store.one("SELECT count(*) n FROM objects WHERE kind=?",auditInputChunkKind(root.id)))?.n,before,"same redacted bytes dedupe across calls");
  // Same call ID in another root never opens the first archive.
  await seed(store,foreign.id,"audit-first");
  assert.equal(await readAuditInputChunk(store,foreign,"audit-first",6,0),undefined);
  assert.equal(await readAuditInputChunk(store,root,"audit-first",5,0),undefined);
  assert.equal(await readAuditInputChunk(store,root,"audit-first",6,-1),undefined);
  assert.equal(await readAuditInputChunk(store,root,"audit-first",6,99999),undefined);
  assert.equal(await archiveAuditInput(store,root.id,"audit-first","changed text",[],undefined,redact),true);
  assert.equal((await readAuditInputChunk(store,root,"audit-first",0,0))?.text,"original material");
  const exportArchive = await exportAuditInput(store,root,"audit-first",8*1024*1024,new AbortController().signal);
  assert.ok(exportArchive?.state === "recorded" && "content" in exportArchive);
  assert.equal(exportArchive.content.filter(x => x.component===6).map(x=>x.text).join(""),text);
  assert.equal(exportArchive.omittedPages,0);
  assert.doesNotMatch(JSON.stringify(exportArchive),/NEVER-/);
  const bounded = await exportAuditInput(store,root,"audit-first",4000,new AbortController().signal);
  assert.ok(bounded?.state==="recorded" && "content" in bounded && bounded.omittedPages > 0);
  console.log("fixture archive + read + dedupe roundtrip ms", Math.round(performance.now()-at));
  // Same session ID and exact call ID after ownership or task reassignment are
  // NOT permission to read the prior owner's input. A late old-scope request
  // cannot create an archive under the new identity either.
  const reassigned = { ...root, ownerId:"new-fixture-owner", taskId:"new-fixture-task" };
  await store.saveSession(reassigned);
  assert.equal(await readAuditInputChunk(store,reassigned,"audit-first",6,0),undefined);
  assert.equal(await readAuditInputChunk(store,root,"audit-first",6,0),undefined,"even a stale authorized Session object cannot read revoked scope");
  assert.equal(await readAuditInputManifest(store,root,"audit-first"),undefined);
  assert.deepEqual(await readAuditInputManifest(store,reassigned,"audit-first"),{state:"expired_or_missing"});
  await seed(store,root.id,"late-old-scope");
  assert.equal(await archiveAuditInput(store,root.id,"late-old-scope","old-owner data",[],undefined,redact,root),false);
  await seed(store,root.id,"new-scope");
  assert.ok(await archiveAuditInput(store,root.id,"new-scope",text,history,"retry with visible answer",redact,reassigned));
  assert.ok(Number((await store.one("SELECT count(*) n FROM objects WHERE kind=?",auditInputChunkKind(root.id)))?.n) > Number(before),
    "a reassigned root does not dedupe across task/owner boundaries");
  assert.equal(await readAuditInputChunk(store,reassigned,"audit-first",6,0),undefined);
  await store.saveSession(root);
  assert.equal(await readAuditInputChunk(store,root,"new-scope",6,0),undefined);
  // Diagnostics cannot survive clear/delete of the owning root.
  await store.clearSessionHistory(root.id);
  assert.deepEqual(await store.objects(auditInputManifestKind(root.id)),[]);
  assert.deepEqual(await store.objects(auditInputChunkKind(root.id)),[]);
  assert.equal(await readAuditInputChunk(store,root,"audit-first",6,0),undefined);
});

test("explicit redaction, truncation, retention and honest history states", async t => {
  const s=await Store.open(":memory:"); t.after(()=>s.close());
  const root=await s.newSession({taskId:"fixture"}), r=new Redactor();
  r.add("MEASURED-FIXTURE-TOKEN");
  await seed(s,root.id,"audit-sensitive");
  const text = "请求详情：MEASURED-FIXTURE-TOKEN https://example.test/fixture?q=one";
  assert.ok(await archiveAuditInput(s,root.id,"audit-sensitive",text,
    [{role:"user",text:"a"+"\n"+"正文".repeat(1_100_000)},{role:"assistant",text:'Copied field: "private_key": "DO-NOT-LEAK"'}],
    undefined,r));
  const first=await readAuditInputManifest(s,root,"audit-sensitive");
  assert.ok(first?.state==="recorded");
  assert.equal(first.components[1].omitted, "sensitive_content");
  assert.equal(first.components[0].truncated,true);
  assert.equal(first.components[2].redacted,true);
  const input=await readAuditInputChunk(s,root,"audit-sensitive",2,0);
  assert.match(input!.text,/credential redacted/);
  assert.doesNotMatch(input!.text,/MEASURED-FIXTURE-TOKEN|example.test/);
  await s.save("flow-call:"+root.id,"audit-legacy",{id:"audit-legacy",role:"audit"});
  assert.deepEqual(await readAuditInputManifest(s,root,"audit-legacy"),{state:"historical_not_archived"});
  await s.save(flowAuditKind(root.id),"audit-failed",{id:"audit-failed",role:"audit",archiveCapture:false});
  assert.deepEqual(await readAuditInputManifest(s,root,"audit-failed"),{state:"capture_failed"});
  // The first capture is eventually evicted but overlapping content still used
  // by retained manifests remains available; no orphan chunks survive.
  for(let i=0;i<128;i++) {
    const id="retained-"+i.toString().padStart(3,"0");
    await seed(s,root.id,id);
    assert.ok(await archiveAuditInput(s,root.id,id,"identical reuse",[],undefined,r));
  }
  assert.deepEqual(await readAuditInputManifest(s,root,"audit-sensitive"),{state:"expired_or_missing"});
  assert.equal((await readAuditInputChunk(s,root,"retained-127",0,0))?.text,"identical reuse");
  assert.equal((await s.objects(auditInputChunkKind(root.id))).length,1);
  await s.deleteSession(root.id);
  assert.deepEqual(await s.objects(auditInputManifestKind(root.id)),[]);
  assert.deepEqual(await s.objects(auditInputChunkKind(root.id)),[]);
});
