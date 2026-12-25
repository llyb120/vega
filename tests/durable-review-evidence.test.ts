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
import {DeliveryReview} from "../server/core/delivery-review";
import {Redactor} from "../server/core/util";
import type {Task} from "../server/core/employee";
import {fixturePacket} from "./model-text-fixture";
import {ReviewEvidenceCatalog} from "../server/core/review-evidence-query";
import type {Proof} from "../server/core/delivery-review";
import {ReviewWindow,type ReadCheckpoint} from "../server/core/review-session";
import {createHash} from "node:crypto";
import {renderModelText} from "../server/core/model-protocol";
import {redactReviewWireText} from "../server/core/review-redaction";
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
test("real Engine stores complete large tool evidence and reads more than 48k and 12 pages across model windows", {timeout:60000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-durable-evidence-"));
  const store=await Store.open(join(dir,"state.sqlite"));
  const engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;
  try {
    await writeFile(join(dir,"evidence.txt"),raw);
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
    await store.put("config",{model:"p/m",scenes:{lightweight:["p/m"],audit:["p/a"],audit_backup:["p/b"]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",
      models:{m:{modalities:{input:["text"]},limit:{context:128000,output:8192}},a:{modalities:{input:["text"]},limit:{context:18000,output:4096}},b:{modalities:{input:["text"]},limit:{context:12000,output:2048}}}}}});
    const emp=await engine.employee.for((await engine.employee.create({name:"fixture",cwd:dir},"owner")).id);
    await emp.updateProfile(p=>{p.deliveryReviewEnabled=true;});
    let taskId:string,turns=0,ref="",audits=0,received="",rolling=false,cite="",stages=0,standby=false,failedOver=false;
    const capturedCalls=new Set<string>();
    let capturedRotated=false,capturedBackup=false;
    engine.providers.chat=async(model,_system,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      if(scene==="delivery-review"){
        audits++;
        // Both persisted evidence and the diagnostic archive must refer to the actual
        // fitted messages of this provider call, including recovery/rotated history.
        const current=(await emp.findTask(taskId))!;
        const root=await store.session(current.workSession!);
        const manifests=await store.all("SELECT id FROM objects WHERE kind=?",auditInputManifestKind(root.id));
        const fresh=manifests.filter(row=>!capturedCalls.has(row.id));
        assert.equal(fresh.length,1,"one durable diagnostic snapshot per actual audit call");
        const callId=fresh[0].id as string;capturedCalls.add(callId);
        const archive=await readAuditInputManifest(store,root,callId);
        assert(archive?.state==="recorded");
        assert.equal(archive.originalChars,rows.reduce((n,row)=>n+(row.text?.length||0),0));
        assert.equal(archive.historyOmitted,0);
        assert.equal(archive.components.length,rows.length);
        for(const part of archive.components)
          assert.equal(part.originalChars,rows[part.index].text?.length||0,"diagnostic history must be the exact transmitted fitted window");
        const rotated=rows.some(row=>row.text?.includes("上下文已滚动"));
        if((rotated&&!capturedRotated)||(model.selection==="p/b"&&!capturedBackup)||audits===1){
          for(const part of archive.components){
            if(part.omitted||part.redacted||part.truncated)continue;
            let visible="";
            for(let page=0;page<part.pages;page++)visible+=(await readAuditInputChunk(store,root,callId,part.index,page))!.text;
            assert.equal(visible,rows[part.index].text,"no pre-fit history reconstructed or falsely counted as sent");
          }
          capturedRotated||=rotated;capturedBackup||=model.selection==="p/b";
        }
        if(audits===10&&!failedOver){failedOver=true;throw Error("synthetic provider outage");}
        if(model.selection==="p/b")standby=true;
        if(rows.some(r=>r.text?.includes("上下文已滚动")))rolling=true;
        const p=fixturePacket(rows.at(-1)!.text!);
        if(audits===1){
          assert(!JSON.stringify(p).includes(needle),"initial packet omits middle");
          assert(p.snapshot);
          return {role:"assistant",text:"LIST 0"};
        }
        if(audits===2){
          assert(p.snapshotRead.directory.some((r:any)=>r.ref===ref&&r.completeness==="captured"));
          return {role:"assistant",text:"READ "+ref+" 0"};
        }
        const page=p.snapshotRead;
        if(page?.result!==undefined){
          received+=page.result;cite=page.cite;
          assert.match(page.rangeHash,/^[a-f0-9]{64}$/);
          if(page.next!==undefined)return {role:"assistant",text:"READ "+ref+" "+page.next};
          assert.match(received,new RegExp(needle));
          assert(received.length>48000);
          assert(audits>15);
          stages++;
          return {role:"assistant",text:"FIND "+needle};
        }
        assert.equal(stages,1);
        assert(p.snapshotRead.hits.some((r:any)=>r.result.includes(needle)));
        return {role:"assistant",text:rows.at(-1)!.text!.trimStart().startsWith("{")?verdict([cite]):"REVIEW\tPASS\nBASIS\treceipts\nREFS\t"+cite+"\nEND"};
      }
      const c=(name:string,args:Record<string,unknown>)=>({role:"assistant" as const,model:model.selection,calls:[{id:"fixture-"+(++turns),name,arguments:args}]});
      if(turns===0)return c("bash",{command:"cat evidence.txt"});
      const task=(await emp.findTask(taskId))!;
      const rr=(await store.messages(task.workSession!)).find(r=>r.role==="tool"&&r.name==="bash")!;
      assert(rr.reviewEvidence?.state==="captured",JSON.stringify([rr.name,rr.text?.slice(0,200),rr.reviewEvidence]));
      assert(!rr.text!.includes(needle),"stored original dialogue retains only governed preview");
      ref="main#"+rr.seq;
      return c("task_complete",{summary:"Original synthetic evidence verified",evidence:ref});
    };
    const {value:{id}}=await emp.execute("",{action:"add",kind:"todo",text:"Read the supplied synthetic record and verify its middle value."});
    taskId=id;await emp.update(s=>{emp.task(s,id).status="running";});emp.busy.set(id,{session:"",computer:false});
    await emp.run(emp.task(await emp.state(),id));
    const task=(await emp.findTask(id))!;
    assert.equal(task.status,"done",JSON.stringify((await store.messages(task.workSession!)).slice(-5).map(m=>[m.name,m.text?.slice(0,500)])));
    assert(rolling,"actual configured model context triggered rolling retrieval; no unlimited prompt growth");
    assert(standby,"real configured smaller backup continued the same query window");
    assert(audits>15);assert.equal(turns,2,"no tool replay");
    assert(capturedRotated&&capturedBackup,"diagnostics include the real rolled context and standby call");
    assert.equal(capturedCalls.size,audits);
    const root=await store.session(task.workSession!);
    await store.clearSessionHistory(root.id);
    for(const kind of [auditInputManifestKind(root.id),auditInputChunkKind(root.id),evidenceSourceKind(root.id),evidenceChunkKind(root.id),"review-evidence-checkpoint:"+root.id])
      assert.equal((await store.all("SELECT id FROM objects WHERE kind=?",kind)).length,0,"both audit archives must follow task history retirement");
  }finally{await engine.close();await store.close();await rm(dir,{recursive:true,force:true});}
});

test("paged FIND exposes later matches and cross-chunk targets, including persisted checkpoints on restart",async t=>{
  const f=await fixture();t.after(()=>f.store.close());
  let firstCalls=0;
  const askFirst=async(input:string)=>{
    const p=JSON.parse(input);
    if(++firstCalls===1)return "FIND FIND_SENTINEL";
    assert.equal(p.snapshotRead.hits.length,5);
    assert(p.snapshotRead.nextCursor);
    return "FIND NEXT "+p.snapshotRead.nextCursor;
  };
  const interrupted=new DeliveryReview(f.store,f.root,new AbortController().signal,async raw=>{
    if(firstCalls===2){
      const p=JSON.parse(raw);assert.equal(p.snapshotRead.hits.length,2);throw Error("fixture interruption");
    }
    return askFirst(raw);
  },new Redactor(),"fixture-reviewer");
  const first=await interrupted.check(f.task,await f.store.messages(f.root.id),f.delivery);
  assert(!first.passed&&"unavailable" in first);
  const state=await f.store.objects<any>("review-evidence-checkpoint:"+f.root.id);
  assert(state.some(s=>s.ranges.length>=5),"actual read-range checkpoint persisted");
  let calls=0;
  const resumed=new DeliveryReview(f.store,f.root,new AbortController().signal,async raw=>{
    const p=JSON.parse(raw);
    calls++;
    if(calls===1){assert(p.snapshot.retrievalCheckpoint.ranges>=5);return "FIND "+needle;}
    assert(p.snapshotRead.hits.some((r:any)=>r.result.includes(needle)));
    return verdict([p.snapshotRead.hits[0].cite]);
  },new Redactor(),"fixture-reviewer");
  assert((await resumed.check(f.task,await f.store.messages(f.root.id),f.delivery)).passed);
  assert.equal(calls,2);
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
  let calls=0;
  const review=new DeliveryReview(f.store,f.root,new AbortController().signal,async input=>{
    calls++;
    if(calls===1)return "READ "+f.ref+" 49150";
    const p=JSON.parse(input);assert.equal(p.snapshotRead.unavailable,"archive_unavailable");
    return verdict([f.ref]);
  },new Redactor());
  const result=await review.check(f.task,await f.store.messages(f.root.id),f.delivery);
  assert(!result.passed,JSON.stringify(result));
  assert.equal(calls,2);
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

test("offset+1 loops and different no-hit keywords do not reset no-progress guard or buy standby verdict",async t=>{
  const f=await fixture();t.after(()=>f.store.close());
  const sequence=["READ "+f.ref+" 0",...Array.from({length:8},(_,i)=>i%2?"FIND absent-"+i:"READ "+f.ref+" "+(i+1))];
  let calls=0;
  const review=new DeliveryReview(f.store,f.root,new AbortController().signal,async(_input,_s,_r,{backupModel})=>{
    assert(!backupModel);assert(calls<sequence.length);return sequence[calls++]!;
  },new Redactor(),"primary","standby");
  const result=await review.check(f.task,await f.store.messages(f.root.id),f.delivery);
  assert(!result.passed&&"unavailable" in result);
  assert.match(result.missing.join(""),/未获得新的原文范围/);
  assert(calls<sequence.length);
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

test("a long CSV attachment is searchable and readable by assigned file ID, not arbitrary path or as an independent proof",async t=>{
  const f=await fixture();t.after(()=>f.store.close());
  let calls=0;
  const review=new DeliveryReview(f.store,f.root,new AbortController().signal,async input=>{
    calls++;const p=JSON.parse(input);
    if(calls===1){
      assert(!JSON.stringify(p).includes("CSV_LATE_SENTINEL"));
      assert(p.snapshot.attachmentDirectory.some((d:any)=>d.ref==="F1"));
      return "FIND IN F1 CSV_LATE_SENTINEL";
    }
    if(calls===2){
      assert(p.snapshotRead.hits[0].result.includes("CSV_LATE_SENTINEL"));
      assert.equal(p.snapshotRead.hits[0].cite,undefined);
      return "READ /etc/passwd 0";
    }
    assert.equal(p.readError,"read_target");return verdict([f.ref]);
  },new Redactor());
  const csv=Buffer.from("header,value\n"+"fixture,row\n".repeat(7000)+"CSV_LATE_SENTINEL,42\n"+"fixture,tail\n".repeat(7000));
  const files=review.files([{name:"fixture.csv",data:csv}]);
  assert((await review.check(f.task,await f.store.messages(f.root.id),{...f.delivery,files})).passed);
  assert.equal(calls,3);
});


test("micro-offset reads interleaved with newly manufactured LIST READS metadata never reset the stall guard",async t=>{
  const f=await fixture();t.after(()=>f.store.close());
  const sequence=["READ "+f.ref+" 0"];
  for(let i=1;i<=15;i++)sequence.push("READ "+f.ref+" "+i,"LIST READS "+i);
  let calls=0;
  const reviewer=new DeliveryReview(f.store,f.root,new AbortController().signal,async(_raw,_s,_r,{backupModel})=>{
    assert(!backupModel);assert(calls<sequence.length);return sequence[calls++]!;
  },new Redactor(),"primary","standby");
  const result=await reviewer.check(f.task,await f.store.messages(f.root.id),f.delivery);
  assert(!result.passed&&"unavailable" in result);
  assert.match(result.missing.join(""),/未获得新的原文范围/);
  assert(calls<10,"micro-range metadata must not buy an additional review");
});

test("a restarted note never restores a newly registered credential in compacted history or packets",async()=>{
  const token="synthetic-prior-credential-only-fixture",redact=new Redactor();
  const text="ordinary evidence ".repeat(1200);
  const proof:Proof={ref:"main#1",tool:"read",ok:true,result:text};
  const digest=createHash("sha256").update(text).digest("hex");
  const checkpoint:ReadCheckpoint={ranges:[{ref:"main#1",start:0,end:4096,sourceHash:digest,hash:digest,material:true}],notes:[{ref:"main#1",start:1,quote:token}]};
  redact.add(token);
  const history:Message[]=[{role:"user",text:"Earlier input "+token}];
  const window=new ReviewWindow([{body:"Safe body"}],[proof],new Map([[proof,text]]),redact,()=>"R1",history,false,async()=>true,undefined,[],undefined,
    {checkpoint,capacity:{contextTokens:3000,reserveTokens:500,systemTokens:300}});
  let input=JSON.stringify({goal:"Review the original evidence"});
  for(let offset=0;offset<15000;offset+=4096){
    input=(await window.follow(input,"READ main#1 "+offset))!;
    assert(!JSON.stringify([input,window.turn().history]).includes(token));
  }
  assert(JSON.stringify(window.turn().history).includes("上下文已滚动"));
  assert(!JSON.stringify(window.turn().history).includes(token));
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


test("late credential registration removes JSON-escaped and compact-text escaped values from replay",async()=>{
  const token='SYNTHETIC"_BACKSLASH\\_TOKEN_ONLY_FIXTURE';
  for(const modelText of [false,true]){
    const redact=new Redactor();
    const proof:Proof={ref:"main#1",tool:"read",ok:true,result:token+" "+("ordinary data ".repeat(1400))};
    const initial={goal:"Fixture previous value",visible:token};
    const input=modelText?renderModelText(initial):JSON.stringify(initial);
    const window=new ReviewWindow([{body:"Synthetic body"}],[proof],new Map([[proof,proof.result]]),redact,()=>"R1",[],modelText,async()=>true);
    const returned=(await window.follow(input,"READ main#1 0"))!;
    assert(JSON.stringify(fixturePacket(returned)).includes("TOKEN_ONLY_FIXTURE"));
    redact.add(token);
    const outgoing=window.turn().history;
    assert(!JSON.stringify(outgoing).includes("TOKEN_ONLY_FIXTURE"),"escaped history never restores newly registered value");
    const data=fixturePacket(outgoing[0]!.text!);assert.equal(data.visible,"[credential redacted]");
    assert(!JSON.stringify(fixturePacket(redactReviewWireText(returned,redact))).includes("TOKEN_ONLY_FIXTURE"));
  }
});


test("actual persisted retrieval checkpoint only restores canonical refs and omits newly sensitive literal quotes",async t=>{
  const f=await fixture();t.after(()=>f.store.close());
  let calls=0,quoteStart=raw.indexOf(needle);
  const attempt=new DeliveryReview(f.store,f.root,new AbortController().signal,async input=>{
    calls++;
    if(calls===1)return "READ "+f.ref+" "+quoteStart;
    if(calls===2)return "NOTE "+f.ref+" "+quoteStart+" "+needle;
    throw Error("synthetic restart");
  },new Redactor(),"fixture-reviewer");
  const first=await attempt.check(f.task,await f.store.messages(f.root.id),f.delivery);
  assert(!first.passed&&"unavailable" in first);
  const records=await f.store.all("SELECT id,data FROM objects WHERE kind=?","review-evidence-checkpoint:"+f.root.id);
  assert(records.length===1);
  const stored=JSON.parse(records[0].data);
  assert.equal(stored.notes[0].quote,needle);
  assert(stored.ranges.every((r:any)=>r.cite===undefined));
  // Simulate a legacy local label retained in a previous checkpoint.
  stored.ranges[0].cite="R9999";
  await f.store.save("review-evidence-checkpoint:"+f.root.id,records[0].id,stored);
  const redact=new Redactor();redact.add(needle);
  let seen=false;
  const second=new DeliveryReview(f.store,f.root,new AbortController().signal,async input=>{
    const p=JSON.parse(input);const checkpoint=p.snapshot.retrievalCheckpoint;
    assert(checkpoint.ranges>0);assert.deepEqual(checkpoint.notes,[]);
    assert(!JSON.stringify(checkpoint).includes("R9999"));
    assert(checkpoint.last.every((r:any)=>r.ref===f.ref&&r.cite===undefined));
    assert(!input.includes(needle));
    seen=true;
    return JSON.stringify({passed:false,basis:"receipts",refs:[],missing:["Cannot confirm the restricted original."]});
  },redact,"fixture-reviewer");
  assert(!(await second.check(f.task,await f.store.messages(f.root.id),f.delivery)).passed);
  assert(seen);
});

// Exercise actual SQLite archived sources through the real review window. The
// gate fails on the former serial implementation, rather than relying on a
// wall-clock speed threshold or pretending synchronous P/F slices are faster.
async function parallelFixture(){
  const f=await fixture();
  const secondText="SECOND_SOURCE "+"B".repeat(22000);
  const second=await seed(f.store,f.root,secondText,"synthetic-second-source");
  const proofs=[f,second].map(s=>({ref:s.ref,tool:"read",ok:true,result:s.row.text!} satisfies Proof));
  const rawMap=new Map(proofs.map(p=>[p,p.result]));
  const redact=new Redactor(),controller=new AbortController();
  const catalog=new ReviewEvidenceCatalog(f.store,rawMap,redact,controller.signal,
    [{session:f.root,rows:[f.row,second.row]}],proofs,[]);
  await catalog.initialize();
  return {...f,second,secondText,proofs,rawMap,redact,controller,catalog};
}
const batchRead=(...commands:string[])=>"READ BATCH "+JSON.stringify(commands);

test("same-turn independent archive reads overlap actual asynchronous SQLite retrieval and commit cites in input order",{timeout:10000},async t=>{
  const f=await parallelFixture();t.after(()=>f.store.close());
  const original=f.store.object.bind(f.store);
  let inFlight=0,peak=0,starts=0,opened:string[]=[],finished:string[]=[];
  let release!:()=>void,secondFinished!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const reverse=new Promise<void>(resolve=>{secondFinished=resolve;});
  const timer=setTimeout(()=>release(),1500);t.after(()=>clearTimeout(timer));
  f.store.object=async function<T=any>(kind:string,key:string):Promise<T|undefined>{
    if(kind!==evidenceChunkKind(f.root.id))return original<T>(kind,key);
    const index=++starts;opened.push(key);peak=Math.max(peak,++inFlight);
    try {
      if(index===2)release();
      await gate;
      if(index===1)await Promise.race([reverse,new Promise<void>(resolve=>setTimeout(resolve,250))]);
      const result=await original<T>(kind,key);
      finished.push(key);
      if(index===2)secondFinished();
      return result;
    } finally{inFlight--;}
  };
  const cites:string[]=[],checkpoints:ReadCheckpoint[]=[];
  const w=new ReviewWindow([],f.proofs,f.rawMap,f.redact,p=>{cites.push(p.ref);return "R"+cites.length;},
    [],false,()=>f.catalog.current(),undefined,[],undefined,{catalog:f.catalog,persist:async s=>{checkpoints.push(structuredClone(s));}});
  const p=JSON.parse((await w.follow("synthetic goal",batchRead("READ "+f.second.ref+" 0","READ "+f.ref+" 0")))!);
  assert.equal(peak,2,"both real archives must enter retrieval before either finishes");
  assert.equal(starts,2);
  assert.notEqual(opened[0],opened[1]);assert.deepEqual(finished,[opened[1],opened[0]],"reverse completion actually occurred");
  assert.deepEqual(cites,[f.second.ref,f.ref]);assert.deepEqual(p.snapshotRead.batch.map((r:any)=>[r.ref,r.cite,r.result]),
    [[f.second.ref,"R1",f.secondText.slice(0,4096)],[f.ref,"R2",raw.slice(0,4096)]]);
  assert.equal(p.readCount,2);assert.equal(checkpoints.length,1);
  assert.deepEqual(checkpoints[0]!.ranges.map(r=>r.ref),cites);
  for(const range of checkpoints[0]!.ranges)assert.equal(range.hash,createHash("sha256").update(range.ref===f.ref?raw.slice(0,4096):f.secondText.slice(0,4096)).digest("hex"));
  assert.equal(w.turn().read,2);
  // Same immutable source can be read at different offsets; integrity/redaction
  // transitions remain serialized, not two competing verifyAll/read operations.
  f.store.object=async function<T=any>(kind:string,key:string):Promise<T|undefined>{
    if(kind!==evidenceChunkKind(f.root.id))return original<T>(kind,key);
    peak=Math.max(peak,++inFlight);
    try{await new Promise(resolve=>setTimeout(resolve,10));return await original<T>(kind,key);}finally{inFlight--;}
  };
  peak=0;
  const same=JSON.parse((await w.follow("next",batchRead("READ "+f.ref+" 4096","READ "+f.ref+" 8192")))!);
  assert.equal(peak,1);assert.deepEqual(same.snapshotRead.batch.map((r:any)=>r.start),[4096,8192]);
  assert.equal(w.turn().read,4);
});

test("concurrent batch failures and canonical duplicates grant no citations, checkpoints, ranges or progress",{timeout:10000},async t=>{
  const f=await parallelFixture();t.after(()=>f.store.close());
  const original=f.store.object.bind(f.store);let readIO=0;
  f.store.object=async function<T=any>(kind:string,key:string):Promise<T|undefined>{
    if(kind===evidenceChunkKind(f.root.id))readIO++;
    return original<T>(kind,key);
  };
  const cites:string[]=[],checkpoints:ReadCheckpoint[]=[];
  const aliases=new Map([["stage-alias#9",f.ref]]);
  const w=new ReviewWindow([],f.proofs,f.rawMap,f.redact,p=>{cites.push(p.ref);return "R"+cites.length;},
    [],false,()=>f.catalog.current(),undefined,[],aliases,{catalog:f.catalog,persist:async s=>{checkpoints.push(structuredClone(s));}});
  const duplicate=JSON.parse((await w.follow("goal",batchRead("READ "+f.ref+" 0","READ stage-alias#9 0")))!);
  assert.equal(duplicate.readError,"read_duplicate");assert.equal(readIO,0);
  const invalid=JSON.parse((await w.follow("goal",batchRead("READ "+f.second.ref+" 0","READ unauthorized#9 0")))!);
  assert.equal(invalid.readError,"read_target");assert.equal(invalid.readCount,2);assert(!invalid.snapshotRead);
  assert.deepEqual(cites,[]);assert.deepEqual(checkpoints,[]);assert.equal(w.turn().read,0);
  assert.equal(w.budget.visited.size,0);assert.deepEqual(w.budget.ranges,[]);assert.equal(w.budget.stalled,2);
  assert.doesNotMatch(JSON.stringify(w.turn().history),/SECOND_SOURCE|unauthorized#9|READ BATCH/);
  const valid=JSON.parse((await w.follow("goal",batchRead("READ "+f.second.ref+" 0","READ "+f.ref+" 0")))!);
  assert.equal(valid.readCount,4);assert.deepEqual(cites,[f.second.ref,f.ref]);assert.equal(checkpoints.length,1);
  assert.equal(w.budget.stalled,0);
});

test("in-flight batch scope changes and abort drain both sources without granting any result",{timeout:10000},async t=>{
  for(const cancel of [false,true]){
    const f=await parallelFixture();
    try{
      const original=f.store.object.bind(f.store);
      let active=0,started=0,valid=true,committed=0,persisted=0;
      let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
      const timer=setTimeout(()=>release(),1000);
      try{
        f.store.object=async function<T=any>(kind:string,key:string):Promise<T|undefined>{
          if(kind!==evidenceChunkKind(f.root.id))return original<T>(kind,key);
          ++active;
          try{
            if(++started===2){valid=false;if(cancel)f.controller.abort();release();}
            await gate;
            return await original<T>(kind,key);
          }finally{--active;}
        };
        const w=new ReviewWindow([],f.proofs,f.rawMap,f.redact,()=>{committed++;return "R1";},[],false,
          async()=>valid&&await f.catalog.current(),undefined,[],undefined,{catalog:f.catalog,persist:async()=>{persisted++;}});
        await assert.rejects(w.follow("goal",batchRead("READ "+f.ref+" 0","READ "+f.second.ref+" 0")));
        assert.equal(started,2);assert.equal(active,0,"all reads drained before error is propagated");
        assert.equal(committed,0);assert.equal(persisted,0);assert.deepEqual(w.budget.ranges,[]);
        assert.equal(w.budget.spent,0);assert.equal(w.budget.visited.size,0);assert.deepEqual(w.turn().history,[]);
      }finally{clearTimeout(timer);}
    }finally{await f.store.close();}
  }
});

test("mixed batch keeps prior-only scope, NOTE and FIND NEXT dependencies with no extra model turns",{timeout:30000},async t=>{
  const f=await parallelFixture();t.after(()=>f.store.close());
  // A NOTE can't bootstrap its own proof from an uncommitted sibling READ.
  const w=new ReviewWindow([],f.proofs,f.rawMap,f.redact,()=>"R1",[],false,()=>f.catalog.current(),undefined,[],undefined,{catalog:f.catalog});
  assert.equal(JSON.parse((await w.follow("goal",batchRead("READ "+f.second.ref+" 0","NOTE "+f.second.ref+" 0 SECOND_SOURCE")) )!).readError,"read_target");
  assert.deepEqual(w.budget.ranges,[]);assert.deepEqual(w.budget.notes,[]);
  assert.equal(JSON.parse((await w.follow("goal",batchRead("READ "+f.second.ref+" 0","FIND NEXT "+"a".repeat(32))))!).readError,"read_target");
  assert.deepEqual(w.budget.ranges,[]);
  const first=JSON.parse((await w.follow("goal",batchRead("READ "+f.second.ref+" 0","FIND FIND_SENTINEL")))!);
  assert.equal(first.snapshotRead.batch[0].ref,f.second.ref);
  const cursor=first.snapshotRead.batch[1].nextCursor;
  assert.equal(typeof cursor,"string");
  const next=JSON.parse((await w.follow("goal",batchRead("NOTE "+f.second.ref+" 0 SECOND_SOURCE","FIND NEXT "+cursor,"READ "+f.second.ref+" 4096")))!);
  assert.equal(next.snapshotRead.batch[0].note.quote,"SECOND_SOURCE");
  assert(next.snapshotRead.batch[1].hits.some((r:any)=>r.result.includes("FIND_SENTINEL")));
  assert.equal(next.snapshotRead.batch[2].start,4096);
  assert.equal(w.turn().read,5);
  // True DeliveryReview orchestration with SQLite archive refs and mixed batch,
  // one model request asks for the two reads and one supplies the final verdict.
  for(const modelText of [false,true]){
    f.root.modelTextV1=modelText?true:undefined;
    let turns=0;
    const result=await new DeliveryReview(f.store,f.root,f.controller.signal,async input=>{
      const packet=fixturePacket(input);
      if(++turns===1)return batchRead("READ "+f.ref+" 49150","FIND SECOND_SOURCE");
      assert.equal(turns,2);
      const [left,right]=packet.snapshotRead.batch;
      assert.equal(left.ref,f.ref);assert(left.result.includes(needle));
      const hit=right.hits.find((item:any)=>item.ref===f.second.ref);
      assert(hit?.result.includes("SECOND_SOURCE"));
      return modelText?"REVIEW\tPASS\nBASIS\treceipts\nREFS\t"+left.cite+"\t"+hit.cite+"\nEND":verdict([left.cite,hit.cite]);
    },new Redactor()).check(f.task,await f.store.messages(f.root.id),f.delivery);
    assert(result.passed,JSON.stringify(result));assert.equal(turns,2);
    assert.deepEqual(new Set(result.refs),new Set([f.ref,f.second.ref]));
  }
});
