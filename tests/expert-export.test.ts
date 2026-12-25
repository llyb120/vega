import { test } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { Store, type Session } from "../server/core/store";
import { createExpertExport } from "../server/core/expert-export";
import { flowAuditKind } from "../server/core/flow-audit";

const cid = (n: number) => "00000000000-00000001-00000000-0000-4000-8000-" + String(n).padStart(12,"0");
async function pack(store: Store, root: Session, can = async (_: Session) => true) {
  const e = createExpertExport(store,root,can,true), chunks: Buffer[] = [];
  for await (const chunk of e.stream) chunks.push(Buffer.from(chunk));
  return JSON.parse(gunzipSync(Buffer.concat(chunks)).toString());
}
test("shared advisory conversation is split by exact dispatch range, not nearest time or current scene", async t => {
  const store = await Store.open(":memory:"); t.after(() => store.close());
  const root = await store.newSession({ employeeId:"owner-bot", ownerId:"private-owner", taskId:"work-task", cwd:process.cwd() });
  const stage = await store.newSession({ ownerId:root.ownerId, employeeId:root.employeeId, taskId:root.taskId, cwd:process.cwd(),
    stageSource:root.id, phaseParent:root.id, phaseRole:"planner", phaseRuns:[
      {seq:1,startMsgSeq:1,role:"planner", startedAt:9, resumed:false}, {seq:2,startMsgSeq:4,role:"verifier",startedAt:9,resumed:true},
    ] });
  for (const m of [
    { role:"user",text:"Design the fixture" },{role:"assistant",thinking:"NEVER-HIDDEN",text:"Use a blue circle"},{role:"tool",text:"NEVER-TOOL"},
    {role:"user",text:"Verify the blue circle"},{role:"user",runtime:"dynamic" as const,text:"NEVER-DYNAMIC"},
    {role:"assistant",text:"Matched the plan",images:[{mime:"image/png",blobId:"NEVER-BLOB"}]},
  ]) await store.append(stage.id,m);
  for (const [n,role,start,run] of [[1,"planner",1,stage.id],[2,"verifier",4,stage.id+"::run:1"],[3,"verifier",1,stage.id],[4,"planner",2,stage.id]] as const) {
    const id=cid(n); await store.save("flow-call:"+root.id,id,{id,role,at:9,status:"returned",anchor:1,sessionId:stage.id,startMsgSeq:start,runId:run});
  }
  const data=await pack(store,root), [p,v,x,y]=data.calls.map((c:any)=>c.detail);
  assert.deepEqual(p.turns.map((r:any)=>r.content.text),["Design the fixture","Use a blue circle"]);
  assert.deepEqual(v.turns.map((r:any)=>r.content.text),["Verify the blue circle","Matched the plan"]);
  assert.equal(x.reason,"no_matching_run"); assert.equal(y.reason,"no_matching_run");
  assert.doesNotMatch(JSON.stringify(data),/private-owner|NEVER-/);
  assert.equal((await pack(store,root,async()=>false)).calls[0].detail.reason,"no_authorized_run");
  stage.ownerId="different-owner"; await store.saveSession(stage);
  assert.equal((await pack(store,root)).calls[0].detail.reason,"no_authorized_run");
});
test("audit rereads, recovery, absent/foreign traces, safe receipts and stored bounds are distinguished", async t => {
  const store=await Store.open(":memory:"); t.after(()=>store.close());
  const root=await store.newSession({cwd:process.cwd(),taskId:"fixture"}), other=await store.newSession({cwd:process.cwd()});
  for(let n=1;n<=4;n++){ const id=cid(n); await store.save("flow-call:"+root.id,id,{id,role:"audit",at:n,anchor:1,status:n===2?"failed":"returned"}); }
  const trace=(n:number,x:any,session=root.id)=>store.save(flowAuditKind(session),cid(n),{id:cid(n),role:"audit",mode:"review",...x});
  await trace(1,{ input:"Check https://host.test/NEVER-URL and /tmp/NEVER-PATH; send to fixture@example.test",
    reply:"READ 2", parsedReply:{kind:"read_request",command:"NEVER-CMD"}, thinking:"NEVER-HIDDEN", usage:{input:90},
    history:[{role:"system",text:"NEVER-SYSTEM"},{role:"user",text:"ordinary request"},{role:"assistant",text:"Authorization: Bearer NEVER-HEADER"}] });
  await trace(2,{ mode:"read_continuation", readStep:1, emptyRecovery:true, backup:true, section:2,
    userError:"复核模型仅返回推理，未生成结论",adminError:"NEVER-ERROR",input:"again\n[truncated]" });
  await trace(3,{input:"NEVER-OTHER"},other.id);
  await trace(4,{id:cid(3),input:"NEVER-MISMATCH"});
  await store.append(root.id,{ role:"tool",name:"task_complete",text:"NEVER-BODY",diagnostics:{attempts:1,deliveryReview:[
    {section:2,retry:true,inputChars:800,elapsedMs:42,outcome:"failed",failure:"invalid_refs",outputBudget:300,thinkingMs:30},
    {section:3,retry:false,inputChars:900,elapsedMs:950,outcome:"failed",failure:"silent_thinking",thinkingMs:830},
    {section:3,retry:true,inputChars:900,elapsedMs:60,outcome:"failed",thinkingMs:"NEVER-STATS" as unknown as number}
  ]}});
  const d=await pack(store,root), [a,b,c,e]=d.calls.map((x:any)=>x.detail);
  assert.equal(a.history.length,2); assert.equal(a.history[1].content.omitted,"sensitive_content");
  assert.equal(a.parsed.kind,"read_request"); assert.equal(b.input.truncated,true); assert.equal(b.backup,true);
  assert.equal(b.errorCode,"silent_thinking"); assert.equal(b.replyState,"no_final_text_recorded"); assert.equal(b.readStep,1);
  assert.equal(c.reason,"no_exact_call_record"); assert.equal(e.reason,"no_exact_call_record");
  assert.equal(d.submissionReceipts[0].attempts[0].failure,"invalid_refs"); assert.equal(d.submissionReceipts[0].attempts[0].thinkingMs,30); assert.equal(d.submissionReceipts[0].attempts[1].failure,"silent_thinking");
  assert.equal(d.submissionReceipts[0].attempts[1].thinkingMs,830); assert.equal(d.submissionReceipts[0].attempts[2].thinkingMs,undefined); assert.equal(d.submissionReceipts[0].parentSeq,1);
  assert.doesNotMatch(JSON.stringify(d),/NEVER-|fixture@example/i);
});
test("export distinguishes exact host decisions from model returns, even within one submission", async t => {
  const s = await Store.open(":memory:"); t.after(() => s.close());
  const root = await s.newSession({cwd:process.cwd()});
  await s.save("flow-call-cutover", root.id, 0);
  for (let n = 1; n <= 4; n++) {
    const id = cid(n);
    await s.save("flow-call:" + root.id,id,{id,role:"audit",at:n,anchor:1,status:"returned"});
    await s.save(flowAuditKind(root.id),id,{id,role:"audit",mode:"review",input:"fixture",reply:"REVIEW PASS",parsedReply:{kind:"verdict",passed:true,basis:"receipts",refs:["R1"]}});
  }
  const base = {section:1,retry:false,inputChars:8,elapsedMs:1,outcome:"received"} as const;
  const attempts = [
    {...base,flowCallId:cid(3),verdict:"passed",hostDecision:{basis:"receipts",refCount:1,missingCount:0,raw:"NEVER-HOST-SECRET"}},
    {...base,flowCallId:cid(2),failure:"invalid_refs",outcome:"failed"},
    {...base,flowCallId:cid(4),verdict:"passed"},
    {...base,flowCallId:cid(4),verdict:"gaps"},
    {...base,verdict:"passed"}, // unlinked receipt
  ];
  await s.append(root.id,{role:"tool",name:"task_complete",text:'{"ok":true}',diagnostics:{attempts:attempts.length,deliveryReview:attempts as any}});
  const data=await pack(s,root);
  assert.deepEqual(data.calls.map((x:any)=>x.hostVerdict),["unknown","unavailable","passed","unknown"]);
  assert.ok(data.calls.every((x:any)=>x.detail.parsed.passed));
  assert.equal(data.calls[2].hostAttempt.attemptIndex,0);
  assert.equal(data.calls[1].hostAttempt.attemptIndex,1);
  assert.equal(data.calls[0].hostAttempt,undefined);
  assert.equal(data.calls[3].hostAttempt,undefined);
  assert.equal(data.submissionReceipts[0].attempts[0].flowCallId,cid(3));
  assert.doesNotMatch(JSON.stringify(data),/NEVER-HOST-SECRET/);
});

test("call index cap is explicit; synthetic old receipts do not imply full tracing", async t=>{
  const s=await Store.open(":memory:");t.after(()=>s.close());const r=await s.newSession({cwd:process.cwd()});
  await s.append(r.id,{role:"tool",name:"task_complete",text:"-",at:10,diagnostics:{attempts:1,deliveryReview:[
    {section:1,retry:false,inputChars:6,elapsedMs:1,outcome:"received",verdict:"passed"}
  ]}});
  assert.equal((await pack(s,r)).calls[0].detail.reason,"historical_receipt_only");
  await s.transaction(async()=>{for(let n=0;n<514;n++){const id=cid(n);await s.save("flow-call:"+r.id,id,{id,role:"audit",at:n,anchor:1,status:"failed"});}});
  const d=await pack(s,r); assert.equal(d.calls.length,512);assert.equal(d.coverage.callIndexTruncated,true);
});

test("long Markdown, no-at and long address-like tokens are redacted in bounded time", async t => {
  const store=await Store.open(":memory:"); t.after(()=>store.close());
  const root=await store.newSession({cwd:process.cwd()});
  const inputs = [
    "-".repeat(47980) + "\nparagraph",
    "-".repeat(47000) + "@".repeat(500) + "example.test",
    "-".repeat(47000) + "@fixture.example.test notes",
    "Mail: first.last+tag%work@fixture.example, (other@mail.example); @mention.",
  ];
  for (const [i,input] of inputs.entries()) {
    const id=cid(i); await store.save("flow-call:"+root.id,id,{id,role:"audit",at:i+1,anchor:1,status:"returned"});
    await store.save(flowAuditKind(root.id),id,{id,role:"audit",mode:"review",input,reply:"conclusion"});
  }
  const at=performance.now(), report=await pack(store,root), elapsed=performance.now()-at;
  assert.equal(report.calls[0].detail.input.text,inputs[0]);
  assert.equal(report.calls[1].detail.input.text,"[email]");
  assert.equal(report.calls[2].detail.input.text,"[email] notes");
  assert.equal(report.calls[3].detail.input.text,"Mail: [email], ([email]); @mention.");
  assert.ok(elapsed<2000,`redaction and export took ${Math.round(elapsed)}ms for ~143KiB of persisted input`);
});

test("copied secret-key and vault envelopes disappear even when nested, escaped, or multiline", async t => {
  const store=await Store.open(":memory:"); t.after(()=>store.close());
  const root=await store.newSession({cwd:process.cwd()});
  const snippets = [
    '{"configuration":{"private_key":{"material":"NEVER-FIXTURE-SECRET-A"}}}',
    'AWS_SECRET_ACCESS_KEY=NEVER-FIXTURE-SECRET-B',
    'privateKey: \n  value: NEVER-FIXTURE-SECRET-C',
    '`private_key`： NEVER-FIXTURE-SECRET-D',
    String.raw`{"private_key":"NEVER-FIXTURE-SECRET-E"}`,
    '{"tool":"vault_get","result":{"value":"NEVER-FIXTURE-SECRET-F"}}',
    'tool : \n  vault_get\nresult: NEVER-FIXTURE-SECRET-G',
    'name=`vault_get`\nreturn: NEVER-FIXTURE-SECRET-H',
    String.raw`{"tool":{"name":"vault_get"},"data":"NEVER-FIXTURE-SECRET-I"}`,
    'copied: vault_get(...)\nOutput: NEVER-FIXTURE-SECRET-J',
    'vault_get:\n  "NEVER-FIXTURE-SECRET-K"',
    'The private_key field is populated by an administrator. Study vault_get before implementation.',
  ];
  for (const [i,input] of snippets.entries()) {
    const id=cid(i); await store.save("flow-call:"+root.id,id,{id,role:"audit",at:i+1,anchor:1,status:"returned"});
    await store.save(flowAuditKind(root.id),id,{id,role:"audit",mode:"review",input,history:[{role:"user",text:input}],reply:input});
  }
  const report=await pack(store,root);
  for (const c of report.calls.slice(0,-1)) {
    assert.equal(c.detail.input.omitted,"sensitive_content");
    assert.equal(c.detail.history[0].content.omitted,"sensitive_content");
    assert.equal(c.detail.reply.omitted,"sensitive_content");
  }
  assert.doesNotMatch(JSON.stringify(report), /NEVER-FIXTURE-SECRET-/);
  assert.equal(report.calls.at(-1).detail.reply.text,snippets.at(-1));
});
