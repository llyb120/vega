// Usage: node scripts/score-matter-abc.mjs <folder containing abc.jsonl and luna/>
// Optional, offline analysis only. js-tiktoken 1.0.21 must be installed locally.
import { getEncoding } from "js-tiktoken";
import assert from "node:assert/strict";
import { readFileSync,writeFileSync } from "node:fs";
import { join } from "node:path";
const root=process.argv[2] ?? ".";
const read=path=>readFileSync(join(root,path),"utf8");
const quad=process.argv.includes("--abcd");
const trials=read("abc.jsonl").trim().split("\n").map(line=>JSON.parse(line));
const enc=getEncoding("o200k_base");
const tokens=text=>enc.encode(text,[],[]).length;
const sum=(rows,key)=>rows.reduce((n,r)=>n+r[key],0);
const median=xs=>{
  const sorted=xs.slice().sort((a,b)=>a-b),i=Math.floor(sorted.length/2);
  return (sorted[i]+sorted[sorted.length-1-i])/2;
};
const requests=[], details=[],misses=[];
const ids=new Set();
for(const t of trials){
  assert.equal(t.mode,"luna");
  assert.equal(t.model,"gpt-6-luna");
  assert.equal(t.effort,"high");
  let active=0,peak=0;
  const lane=[];
  for(const e of t.trace){
    if(e.type==="reply"){active--;continue}
    if(!["combined","single"].includes(e.type)) continue;
    peak=Math.max(peak,++active);
    assert(!ids.has(e.seq));ids.add(e.seq);
    const payload=read("luna/requests/"+e.seq+".json");
    const answer=read("luna/answers/"+e.seq+".json");
    const body=JSON.parse(payload);
    assert.equal(body.model,t.model);
    assert.equal(body.reasoning_effort,t.effort);
    const reply=t.trace.find(r=>r.seq===e.seq&&r.type==="reply");
    assert(reply);
    const row={arm:t.arm,n:t.n,kind:t.kind,id:e.seq,worker:read("luna/claims/"+e.seq).trim(),
      decision:e.type,at:e.at,duration:reply.at-e.at,input:tokens(payload),output:tokens(answer)};
    lane.push(row);
    requests.push(row);
  }
  assert.equal(active,0);
  assert.equal(lane.length,t.decisions);
  const count=f=>t.items.filter(f).length;
  const facts=x=>x.exact || (typeof x.actual==="string" && /^[^=\n]+=[^=\n]+$/.test(x.actual)
    && x.actual.split("=")[1]===x.expected.split("=")[1]);
  for(const item of t.items){
    assert.equal(item.pass,item.status==="done" && item.accepted && item.exact && item.sourceOk && !item.scopeViolation);
    if(!item.pass)misses.push({arm:t.arm,n:t.n,kind:t.kind,...item,fieldsMatch:facts(item)});
  }
  const input=sum(lane,"input"),output=sum(lane,"output");
  details.push({arm:t.arm,n:t.n,kind:t.kind,ms:t.elapsed,firstMs:Math.min(...t.items.map(x=>x.ms)),
    input, output, total:input+output, calls:t.decisions, combined:t.combined, peak, items:t.items.length,
    done:count(x=>x.status==="done"),accepted:count(x=>x.accepted),sources:count(x=>x.sourceOk),
    violations:count(x=>x.scopeViolation),fields:count(facts),strict:count(x=>x.pass)});
}
const summary=[];
for(const kind of ["mixed","chain",...(quad?["stagger"]:[]),"single","multi","all"]){
  for(const arm of (quad?"ABCD":"ABC")){
    const rows=details.filter(r=>r.arm===arm && (kind==="all" || (kind==="multi" ? r.kind!=="single" : r.kind===kind)));
    if (!rows.length) continue;
    const keys=["ms","input","output","total","calls","combined","items","done","accepted","sources","violations","fields","strict"];
    summary.push({kind,arm,runs:rows.length,...Object.fromEntries(keys.map(k=>[k,sum(rows,k)])),
      medianMs:median(rows.map(r=>r.ms)),medianFirstMs:median(rows.map(r=>r.firstMs)),peak:Math.max(...rows.map(r=>r.peak))});
  }
}
const csv=(name,rows)=>writeFileSync(join(root,name+".csv"),
  [Object.keys(rows[0]).join(","),...rows.map(row=>Object.values(row).join(","))].join("\n")+"\n");
if (!process.argv.includes("--partial")) {
  const followup=process.argv.includes("--followup");
  assert.equal(details.length,quad?64:followup?6:27);
  assert.equal(new Set(details.map(r=>r.arm+"/"+r.kind+"/"+r.n)).size,details.length);
  if (quad) {
    assert.equal(summary.length,24);
    for(const t of trials) {
      assert(t.n>=1 && t.n<=4 && Number.isInteger(t.n) && t.dataset===t.n+6);
      assert(["mixed","chain","stagger","single"].includes(t.kind) && ["A","B","C","D"].includes(t.arm));
      assert.equal(t.items.length,t.kind==="single"?1:3);
    }
    assert(summary.filter(r=>r.kind==="all").every(r=>r.items===40 && r.runs===16));
  } else if (followup) assert(details.every(r=>r.arm==="C" && r.kind!=="single") && sum(details,"items")===18);
  else assert(summary.length===15 && summary.filter(r=>r.kind==="all").every(r=>r.items===21 && r.runs===9));
  csv("summary",summary);
  csv("trials",details);
  csv("requests",requests);
  writeFileSync(join(root,"misses.json"),JSON.stringify(misses,null,2)+"\n");
}
console.table(summary);
console.table(misses.map(({arm,n,kind,item,expected,actual})=>({arm,n,kind,item,expected,actual})));
