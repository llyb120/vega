import test from "node:test";
import assert from "node:assert/strict";
import { Store, type Message } from "../server/core/store";
import { Context } from "../server/core/context";
import { liveArm, logPreview, shrinkLogs, samplePassingRows, testReport, reportPreview } from "../server/core/acp-live";
import { governToolText } from "../server/core/history";

const path = "archive/test.txt";
const raw = "HTTP 503 retry\n".repeat(2000) + "错误 TS2322 service.ts:96\n" + "HTTP 503 retry\n".repeat(2000);
const preview = logPreview(raw, path, 0, "B")!;
const text = governToolText(raw, 32768, path);
function rows(suffix = "", read = false): Message[] {
  return [
    {role:"assistant",seq:1,calls:[{id:"a",name:"bash",arguments:{}}]},
    {role:"tool",seq:2,name:"bash",callId:"a",text,acpLog:{path,preview,exit:0}},
    {role:"assistant",seq:3,calls:[{id:"b",name:"read",arguments:{path:read ? path : "other"}}]},
    {role:"tool",seq:4,name:"read",callId:"b",text:suffix},
    {role:"user",seq:5,text:"continue"},
  ];
}

test("archive required, defaults to A, diagnostics survive retry storms", () => {
  assert.equal(liveArm("invalid"), "A");
  assert.equal(logPreview(raw,path,1,"A"),undefined);
  assert.equal(logPreview(raw,"",1,"B"),undefined);
  assert.equal(logPreview("small",path,1,"C"),undefined);
  assert.ok(!text.includes("TS2322"));
  assert.match(preview,/错误 TS2322 service.ts:96/);
  assert.ok(Buffer.byteLength(preview)<8192 && !preview.includes("�"));
  assert.ok(!shrinkLogs(rows(),"A").size);
  const live=shrinkLogs(rows(),"B").get(2)!;
  assert.ok(live.includes("older log") && live.includes("TS2322") && live.includes(path));
});

test("C accounts for the suffix and prior archive reads, and keeps a stable prefix", () => {
  const costly = rows("x".repeat(20000));
  assert.equal(shrinkLogs(costly,"C").get(2),preview);
  assert.notEqual(shrinkLogs(costly,"B").get(2),preview);
  assert.notEqual(shrinkLogs(rows("x".repeat(8500)),"C").get(2),preview);
  assert.equal(shrinkLogs(rows("x".repeat(8500),true),"C").get(2),preview);
  const initial=shrinkLogs(rows(),"C").get(2);
  assert.equal(shrinkLogs([...rows(),{role:"user",seq:6,text:"x".repeat(40000)}],"C").get(2),initial);
});

test("no age-based shrink for open batches, recent units, failed or mixed calls", () => {
  const batch=rows();
  batch[0].calls!.push({id:"other",name:"read",arguments:{}});
  const failed=rows();
  failed[1].error=true;
  for(const r of [rows().slice(0,-1),batch,failed,rows().filter(m=>m.seq!==4)])
    assert.equal(shrinkLogs(r,"B").get(2),preview);
});

test("SQLite projection leaves the stored receipt and stable references intact", async () => {
  const previous=process.env.VEGA_ACP_EXPERIMENT;
  const store=await Store.open(":memory:");
  try {
    const session=await store.newSession(), ctx=await Context.open(store,session.id);
    for(const row of rows()) await store.append(session.id,row);
    process.env.VEGA_ACP_EXPERIMENT="B";
    const projected=(await ctx.promptView())[1];
    assert.match(projected.text!,/^\[m00002\].*partial log/is);
    assert.match(projected.text!,/older log/);
    assert.equal(projected.acpLog,undefined);
    assert.equal((await store.messages(session.id))[1].text,text);
    process.env.VEGA_ACP_EXPERIMENT="A";
    assert.equal((await ctx.promptView())[1].text,"[m00002] "+text);
  } finally {
    if(previous===undefined) delete process.env.VEGA_ACP_EXPERIMENT;
    else process.env.VEGA_ACP_EXPERIMENT=previous;
    await store.close();
  }
});

test("host derives previews only after archive write and redaction", async () => {
  const { Engine } = await import("../server/core/engine");
  const { Redactor } = await import("../server/core/util");
  const previous=process.env.VEGA_ACP_EXPERIMENT;
  const redactor=new Redactor();
  redactor.add("sample-sensitive-content");
  let saved="";
  const host={store:{files:{write:async (_session:unknown,_name:string,body:string)=>{
    saved=body;
    return path;
  }}}};
  const run=(value:object)=> (Engine.prototype as any).prepareOutcome.call(
    host,"unit",{id:"one",name:"bash",arguments:{}},{value,text:raw+"sample-sensitive-content"},redactor,"test",{id:"unit"});
  try {
    process.env.VEGA_ACP_EXPERIMENT="C";
    const entry=await run({exitCode:1});
    assert.ok(saved.includes("TS2322") && !saved.includes("sample-sensitive-content"));
    assert.ok(entry.acpLog.preview.includes("TS2322") && !entry.acpLog.preview.includes("sample-sensitive-content"));
    for (const receipt of [{running:true},{exitCode:0,killed:true},{exitCode:0,truncated:true}])
      assert.equal((await run(receipt)).acpLog,undefined);
    process.env.VEGA_ACP_EXPERIMENT="A";
    assert.equal((await run({exitCode:0})).acpLog,undefined);
  } finally {
    if(previous===undefined) delete process.env.VEGA_ACP_EXPERIMENT;
    else process.env.VEGA_ACP_EXPERIMENT=previous;
  }
});

test("short diagnostics share a byte budget and long lines keep end identifiers", () => {
  const middle = [..."abcdefghijklmnop"].map(letter => "error: module " + letter).join("\n");
  const padding = "progress\n".repeat(4000);
  const log = padding + middle + "\nbundle " + "x".repeat(900) + " final-reference\n" + padding;
  const sample=logPreview(log,path,1,"C")!;
  assert.ok(sample.includes("module p") && sample.includes("final-reference"));
  assert.ok(Buffer.byteLength(sample)<=8192);
});

test("counter normalization never merges distinct failure IDs", () => {
  const padding = "working\n".repeat(6000);
  const result=logPreview(padding+"error: ref aabbcc22\nerror: ref aabbcc33\n"+padding,path,1,"B")!;
  assert.ok(result.includes("aabbcc22") && result.includes("aabbcc33"));
});

test("unanchored rare lines retain middle values or use the baseline", () => {
  const body="progress\n".repeat(6000)+"x".repeat(640)+" unique-id "+"y".repeat(640);
  assert.ok(logPreview(body,path,0,"C")!.includes("unique-id"));
  assert.equal(logPreview(body+"a".repeat(4000),path,0,"C"),undefined);
});

test("failed retry storms retain rare diagnostics, endpoints and a pointer to omitted IDs", () => {
  const retry=Array.from({length:200},(_,n)=>"error: reconnect id="+n.toString(16).padStart(8,"0"));
  const padding="progress event\n".repeat(3000);
  retry.splice(112,0,"fatal: disk full on volume Z");
  const raw=padding+retry.join("\n")+"\n"+padding;
  const result=logPreview(raw,path,3,"C")!;
  for(const token of ["200 occurrences","id=00000000","id=000000c7","fatal: disk full",path,"exit=3"])
    assert.ok(result.includes(token), token);
  assert.ok(Buffer.byteLength(result)<=8192);
  assert.equal(logPreview(raw,path,0,"B"),undefined);
  assert.equal(logPreview(raw,path,3,"A"),undefined);
});

test("preserve the first and last IDs of a short series in source order", () => {
  const padding="progress event\n".repeat(3000);
  const raw=padding+"build=0123abcd\nbuild=aa776655\nbuild=89abcdef\n"+padding;
  const result=logPreview(raw,path,0,"B")!;
  assert.match(result,/0123abcd.*89abcdef/s);
});

test("C collapses only consecutive counters in successful logs and keeps their prefix stable", () => {
  const lines = Array.from({length:1400}, (_,i) => "PASS merge status for record " + i);
  lines[511] = "warning: skipped segment 511";
  lines[750] = "PASS merge status for record 000750";
  lines[801] = "ERROR unexpected delay 801";
  const raw = lines.join("\n");
  const result = logPreview(raw,path,0,"C")!;
  assert.ok(Buffer.byteLength(result) < 1200);
  for (const i of [0,510,511,512,749,750,751,801,1399]) assert.ok(result.split("\n").includes(lines[i]));
  assert.doesNotMatch(logPreview(raw,path,1,"C")!, /consecutive counters/);
  assert.doesNotMatch(logPreview(raw,path,0,"B")!, /consecutive counters/);
  const history = rows();
  history[1].acpLog!.preview = result;
  assert.equal(shrinkLogs(history,"C").get(2),result);
});

test("C samples only timed passes in a complete spec report", () => {
  const report = [
    ...Array.from({length: 8}, (_, n) => "✔ case " + n + " (1.2ms)"),
    "warning: retry", "✖ failed assertion", "ℹ tests 9", "ℹ suites 0", "ℹ pass 8", "ℹ fail 1",
    "ℹ cancelled 0", "ℹ skipped 0", "ℹ todo 0", "ℹ duration_ms 50", "expected 42, got 43",
  ].join("\r\n");
  const body = samplePassingRows(report, 1)!;
  assert.ok(body.includes("case 0") && body.includes("case 7") && !body.includes("case 3"));
  assert.ok(body.endsWith(report.slice(report.indexOf("warning:"))));
  assert.equal(samplePassingRows(report, 0), undefined);
  for (const invalid of [report.replace("duration_ms 50","duration_ms ..."),
    report.replace("✖ failed","other"),report + "\nℹ tests 1"])
    assert.equal(samplePassingRows(invalid,1),undefined);
  assert.equal(samplePassingRows(report.replace("pass 8","pass 7"), 1), undefined);
  assert.equal(samplePassingRows(report.replace("skipped 0","skipped 1"), 1), undefined);
  assert.equal(samplePassingRows(report.replace("✔ case 4","other"), 1), undefined);
  assert.equal(testReport(report, 1, "C"), undefined);
  assert.equal(reportPreview(body, "", 1), undefined);
});

test("path shorthand is reversible, preserves context and resets across gaps", () => {
  const p = "src/alpha-beta/components/File.tsx";
  const q = "src/alpha-beta/components/Other.tsx";
  const raw = [p+":10:中文", p+"-11-   ", "--", ...Array.from({length:16}, (_,i)=>q+":"+(100+i)+":v="+i),
    "warning",q+":123:keep", p+":124:end"].join("\r\n");
  const row: Message = {role:"tool",seq:4,name:"bash",text:raw};
  const shown = shrinkLogs([row],"C").get(4)!;
  assert.ok(shown.includes(p+":10:中文\r\n=-11-   \r\n--\r\n"+q+":100:v=0\r\n=:101:v=1"));
  assert.ok(shown.endsWith("warning\r\n"+q+":123:keep\r\n"+p+":124:end"));
  const restored = shown.split("\n").slice(1).map(l=>l.startsWith("=") ?
    (l.startsWith("=-") ? p : q)+l.slice(1) : l).join("\n");
  assert.equal(restored,raw);
  assert.equal(row.text,raw);
  for (const arm of ["A","B"] as const) assert.equal(shrinkLogs([row],arm).size,0);
  for (const change of [{text:raw+"\n=:55:literal"},{text:"\0"+raw},{text:p+":1:tiny"},
    {name:"read"},{asyncPending:true},{error:true},{privateResultRef:"p"},{historicalRead:true}])
    assert.equal(shrinkLogs([{...row,...change} as Message],"C").size,0);
});

test("workflow hints are opt-in and never touch baseline prompts", async () => {
  const {developmentGuide} = await import("../server/core/acp-live");
  for (const arm of ["A", "B"] as const) assert.equal(developmentGuide(arm,"1"), "");
  for (const flag of ["", "0", "false"]) assert.equal(developmentGuide("C",flag), "");
  const text = developmentGuide("C","1");
  assert.ok(text.startsWith("\n") && text.length <= 1100);
  assert.match(text,/verification/);
  assert.match(text,/required/);
});

test("compound shell success does not mask visible Node test failures", async () => {
  const {developmentView} = await import("../server/core/acp-live");
  const raw = "ℹ tests 2\r\nℹ suites 0\r\nℹ pass 1\r\nℹ fail 1\r\nactual: 2\r\nexpected: 1\r\ndiff --git a/file b/file";
  const annotated = developmentView(raw,true)!;
  assert.ok(annotated.startsWith("[Test report") && annotated.endsWith(raw));
  assert.equal(developmentView(raw,false),undefined);
  assert.equal(developmentView("ℹ fail 1",true),undefined);
  assert.equal(developmentView(raw.replace("fail 1","fail 0"),true),undefined);
  assert.equal(developmentView(raw+"x".repeat(32768),true),undefined);
});
