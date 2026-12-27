import { fixturePacket, fixtureReview } from "./model-text-fixture";
import { readAdvisorPacket, readVerifierPacket } from "./advisor-packet-fixture";
import assert from "node:assert/strict";
import test from "node:test";
import {execFileSync} from "node:child_process";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Store} from "../server/core/store";
import {Engine} from "../server/core/engine";
import {Catalog} from "../server/core/catalog";
import {Subscriptions} from "../server/core/subscriptions";
import {Chrome} from "../server/core/chrome";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {readFlowCalls} from "../server/core/flow-calls";
import {TASK_BRIEF_KIND,loadTaskBrief} from "../server/core/phase-context";
import {currentFrameNotes} from "../server/core/frame-evidence";
import {observeGit, scopeKey} from "../server/core/coding-receipt-scope";
import {designEvidence} from "../server/core/coding-design";
import {Redactor} from "../server/core/util";
import {receipts} from "../server/core/delivery-review";

test("a Git follow-up can recall the prior frame but Git, advisers and audit require new-frame evidence",{timeout:30000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-frame-proof-"));
  const db=await Store.open(join(dir,"state.sqlite"));
  const engine=await Engine.create(db,new Catalog(db,new Subscriptions(db,"")),new Chrome(db,new ChromeBridge(),""));
  engine.employee.closed=true;
  try {
    const repo=join(dir,"repo");
    const git=(...args:string[])=>execFileSync("git",args,{cwd:dir,encoding:"utf8"}).trim();
    git("init","-q","-b","main",repo);
    const g=(...args:string[])=>git("-C",repo,...args);
    const commit=(message:string)=>{g("add","route.js");g("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm",message);};
    const file=join(repo,"route.js");
    await writeFile(file,"export function route(){ return baseChoice() }\n");
    commit("initial baseline");
    const oldBase=g("rev-parse","HEAD"), oldBranch="frame-a-retired";
    g("checkout","-qb",oldBranch);
    await writeFile(file,"export function route(){ return frameAOnlyChoice() }\n");
    commit("first frame implementation");
    const aHead=g("rev-parse","HEAD");
    await db.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
    await db.put("config",{model:"p/m",scenes:{lightweight:["p/m"],planner:["p/p"],verifier:["p/v"],audit:["p/a"]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",
      models:Object.fromEntries(["m","p","v","a"].map(k=>[k,{modalities:{input:["text"]},limit:{context:128000,output:8192}}]))}}});
    const emp=await engine.employee.for((await engine.employee.create({name:"frame-fixture",cwd:repo},"owner")).id);
    await emp.updateProfile(p => { p.deliveryReviewEnabled = true; });
    await emp.control({action:"settings",useNewScheduler:true},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
    const absent="f".repeat(aHead.length);
    let frame:"A"|"B"|"C"="A", turns=0, auditsB=0, verifiedB=0, inheritedSeq=0, repaired=false, checkedPin=false;
    const marker="A historical note sentinel never belongs to B's review";
    const answer=(obj:unknown)=>({role:"assistant" as const,text:JSON.stringify(obj)});
    engine.providers.chat=async (model,system,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      if(scene==="planner" || scene==="verifier"){
        const envelope=readAdvisorPacket(rows.findLast((r:any)=>r.role==="user" && !r.runtime)!.text!);
        if(frame==="B") {
          if(scene==="planner") assert.match(envelope.goal,/current main baseline/);
          else assert.ok(envelope.frame?.taskId);
          assert.doesNotMatch(JSON.stringify(rows),/frameAOnlyChoice|historical note sentinel|frame-a-retired/);
        }
        if(frame==="C"&&scene==="planner")return answer({approach:"Verify only explicitly requested local commit objects.",criteria:[
          {decision:"Check the first object.",acceptance:"Verify its full commit identity.",basis:"artifact",commit:aHead},
          {decision:"Check the second object.",acceptance:"Verify its full commit identity.",basis:"artifact",commit:absent},
        ]});
        if(scene==="planner")return answer({approach:"Read the current assigned implementation.",criteria:[
          {decision:frame==="A"?"Inspect first route implementation.":"Verify use of currentBChoice.",acceptance:"Read the source implementation."},
          ...(frame==="B" ? [{decision:"Incorrectly added old object outside the task.",acceptance:"Check A anyway.",basis:"artifact",commit:aHead}] : []),
        ]});
        const packet=readVerifierPacket(envelope.question);
        if(frame==="C"){
          assert.equal(packet.receipts,undefined);
          assert.deepEqual(packet.requested,["approach"]);
          assert.ok(!JSON.stringify(packet).includes(aHead));
          return answer({findings:[{id:"approach",status:"aligned",note:"The approach uses local Git identity checks."}]});
        }
        const source=packet.sources.find((p:any)=>p.kind==="implementation");
        assert.ok(source);
        if(frame==="B"){
          verifiedB++;
          assert.equal(packet.design.criteria.length,1,"unauthorized historical Git pin must never become a B requirement");
          assert.match(source.detail,repaired?/currentBChoice/:/wrongCurrentChoice/);
          assert.ok(Number(source.ref.split("#")[1])>inheritedSeq);
        }
        return answer({findings:[{id:"D1",status:frame==="B"&&!repaired?"deviation":"aligned",note:frame==="B"&&!repaired?"Current route implementation differs.":"Current source matches.",refs:[source.ref]}]});
      }
      if(scene==="delivery-review"){ throw Error("retired independent model audit invoked"); }
      assert.ok(++turns<12);
      const c=(name:string,args:Record<string,unknown>)=>({role:"assistant" as const,model:model.selection,calls:[{id:frame+turns,name,arguments:args}]});
      if(frame==="C"){
        if(turns===1)return c("bash",{command:"git rev-parse --verify "+aHead+"^{commit}"});
        if(turns===2)return c("bash",{command:"git rev-parse --verify "+absent+"^{commit}"});
        if(turns===3)return c("task_progress",{message:"Checked both exact object references.",alignment:{goal:"Verify only these explicit local commit objects.",acceptance:"Check existence of the two exact specified commit IDs",counterexample:"Substitute current HEAD for a missing commit"}});
        if(turns===4)return c("task_complete",{summary:"Pinned objects checked.",evidence:"Check locally only."});
        if(turns===5)return c("task_complete",{summary:"Pinned objects checked.",evidence:"Check locally only."});
        const refusal=rows.findLast(r=>r.name==="task_complete");
        assert.match(refusal?.text||"",/delivery_evidence_missing/);
        assert.match(refusal?.text||"",new RegExp("D2 缺少本轮指定提交 "+absent));
        assert.doesNotMatch(refusal?.text||"",/D1 缺少/);
        checkedPin=true;
        return c("task_ask_user",{question:"The second pinned object is unavailable; should I wait?",hint:"The first object was verified in this frame only."});
      }
      if(frame==="A"){
        if(turns===1)return c("read",{path:file});
        if(turns===2)return c("task_progress",{message:"Inspected the current source.",alignment:{goal:"Inspect the initial branch implementation",acceptance:"Read the route in the current branch",counterexample:"Use an implementation from a different branch"}});
        return c("task_complete",{summary:"First frame inspected.",evidence:"Verified the current route source."});
      }
      if(turns===1){
        assert.doesNotMatch(system+rows.map(r=>r.text||"").join("\n"),/代码分支延续规则（硬约束）|仍须沿用.*frame-a-retired/);
        assert.ok(rows.some(r=>r.text?.includes("历史 Git 记录")));
        return c("recall",{positions:[inheritedSeq]});
      }
      if(turns===2){
        const recall=rows.findLast(r=>r.name==="recall");
        assert.match(recall?.text||"",/frameAOnlyChoice/);
        return c("bash",{command:"git branch --show-current && git rev-parse HEAD"});
      }
      if(turns===3){
        const baseline=rows.findLast(r=>r.name==="bash");
        assert.match(baseline?.text||"",/\bmain\b/);
        assert.match(baseline?.text||"",new RegExp(aHead));
        return c("read",{path:file});
      }
      if(turns===4)return c("task_progress",{message:"Read the current main branch and its route.",alignment:{goal:"Check current main baseline and verify currentBChoice",acceptance:"Verify current branch and route choice against current source",counterexample:"Mistake retired A branch proof for current B implementation"}});
      if(turns===5)return c("task_complete",{summary:"Current main-based route inspected.",evidence:"Verified the current implementation against the requested design."});
      if(turns===6)return c("task_complete",{summary:"Current main-based route inspected.",evidence:"Verified the current implementation against the requested design."});
      if(turns===7){
        const red=rows.findLast(r=>r.name==="task_complete");
        assert.ok(red?.codingGate);
        assert.match(red?.text||"",/coding_verifier_gaps/);
        assert.equal(auditsB,0);
        repaired=true;
        await writeFile(file,"export function route(){ return currentBChoice() }\n");
        return c("read",{path:file});
      }
      return c("task_complete",{summary:"Current main-based route inspected.",evidence:"Verified the current implementation against the requested design."});
    };
    const run=async (text:string,parentTaskId?:string, expected="done")=>{
      const {value:{id}}=await emp.execute("",{action:"add",kind:"todo",text,workKind:"coding",...(parentTaskId?{parentTaskId,relation:"follow_up"}:{})});
      await emp.update(state=>{emp.task(state,id).status="running";});
      emp.busy.set(id,{session:"",computer:false});
      await emp.run(emp.task(await emp.state(),id));
      const task=(await emp.findTask(id))!;
      assert.equal(task.status,expected,JSON.stringify((await db.messages(task.workSession!)).slice(-6).map(m=>[m.name,m.text?.slice(0,500)])));
      return task;
    };
    const a=await run("Inspect A's initial branch implementation.");
    assert.equal((await db.session(a.workSession!)).alignmentV1,true);
    assert.equal(a.requirementHistory?.at(-1)?.goal,"Inspect the initial branch implementation");
    const aRows=await db.messages(a.workSession!);
    inheritedSeq=aRows.find(r=>r.name==="read")!.seq!;
    const brief=await loadTaskBrief(db,a.workSession!);
    await db.save(TASK_BRIEF_KIND,a.workSession!,{...brief,notes:[{key:"old",content:marker,updatedAt:(a.finishedAt||Date.now())-1}]});
    await emp.recordGitSnapshots(a.id,{[repo]:{dir:repo,remote:"origin",branch:oldBranch,headSha:aHead,baseBranch:"main",baseSha:oldBase,
      remoteRefs:{[oldBranch]:aHead},pushedBranches:[oldBranch],updatedAt:Date.now()}});
    g("checkout","-q","main"); g("merge","--ff-only","-q",oldBranch); g("branch","-dq",oldBranch);
    await writeFile(file,"export function route(){ return wrongCurrentChoice() }\n");
    frame="B"; turns=0;
    const b=await run("Check current main baseline and verify currentBChoice.",a.id);
    assert.equal(g("branch","--list",oldBranch),"");
    assert.notEqual(a.workSession,b.workSession);
    assert.ok((await db.session(b.workSession!)).checkpointSeq!>=inheritedSeq);
    assert.equal(b.requirementHistory?.at(-1)?.goal,"Check current main baseline and verify currentBChoice");
    assert.equal(verifiedB,2);
    assert.equal(auditsB,0);
    assert.deepEqual(await db.messages(a.workSession!),aRows);
    frame="C";turns=0;
    const c=await run("Verify only these explicit local commit objects: "+aHead+" and "+absent+".",b.id,"waiting");
    assert.ok(checkedPin);
    assert.equal(c.deliveryQuality,undefined);
    assert.equal(g("branch","--list",oldBranch),"");
    const roles=async (sid:string)=>(await readFlowCalls(db,sid)).calls.map(c=>c.role);
    for(const sid of [a.workSession!,b.workSession!]){
      const seen=await roles(sid);
      assert.ok(seen.includes("planner")&&seen.includes("verifier")&&!seen.includes("audit"));
    }
  } finally {await engine.close();await db.close();await rm(dir,{recursive:true,force:true});}
});

test("frame note provenance distinguishes old checkpoint copies from work in this same frame", async()=>{
  const db=await Store.open(":memory:");
  try {
    const s=await db.newSession({taskId:"b",checkpointSeq:17});
    const notes=[
      {key:"legacy copy",content:"old",updatedAt:s.createdAt-10},
      {key:"tagged old",content:"old",updatedAt:s.createdAt+10,inheritedFromTask:"a"},
      {key:"same-frame resume",content:"current",updatedAt:s.createdAt+10},
    ];
    const b={id:"b",parentId:"a"} as Parameters<typeof currentFrameNotes>[0];
    assert.deepEqual(currentFrameNotes(b,s,notes).map(n=>n.key),["same-frame resume"]);
  } finally {await db.close();}
});

test("pinned local proof distinguishes a squash tree from the original commit and never substitutes HEAD", async()=>{
  const repo=await mkdtemp(join(tmpdir(),"vega-frame-squash-"));
  const git=(...argv:string[])=>execFileSync("git",argv,{cwd:repo,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
  const commit=(text:string)=>{git("add","proof.txt");git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm",text);};
  try {
    git("init","-q","-b","main");const file=join(repo,"proof.txt");
    await writeFile(file,"base\n");commit("base");git("switch","-qc","historical");
    await writeFile(file,"version A\n");commit("historical change");const original=git("rev-parse","HEAD");
    git("switch","-q","main");git("merge","--squash","historical");commit("squash result");
    const head=git("rev-parse","HEAD");assert.notEqual(head,original);
    assert.throws(()=>git("merge-base","--is-ancestor",original,head));
    git("branch","-D","historical");
    const b={side:"cloud",cwd:repo,windows:process.platform==="win32"};
    const probes:string[][]=[];
    const run:Parameters<typeof observeGit>[2]=async (_cwd,argv)=>{
      probes.push([...argv]);try{return {ok:true,exitCode:0,stdout:git(...argv),stderr:""};}catch{return {ok:false,exitCode:1,stdout:"",stderr:"Fixture Git read failed."};}
    };
    const pinned=await observeGit(b,"git rev-parse --verify "+original+"^{commit}",run);
    assert.ok(pinned?.pinned);assert.equal(pinned.commit,original);assert.equal(pinned.tree,git("rev-parse","HEAD^{tree}"));
    assert.equal(probes.length,1);assert.deepEqual(probes[0].slice(0,2),["--no-lazy-fetch","--no-replace-objects"]);
    assert.equal(await observeGit(b,"git rev-parse --verify "+("f".repeat(40))+"^{commit}",run),undefined);
    assert.equal(await observeGit(b,"git rev-parse --verify historical^{commit}",run),undefined);
    assert.equal(git("rev-parse","HEAD"),head);assert.equal(git("branch","--list","historical"),"");
  } finally {await rm(repo,{recursive:true,force:true});}
});

test("audit cannot use an untyped or other-workspace pinned observation as shell proof",()=>{
  const commit="a".repeat(40),tree="b".repeat(40),remote="e".repeat(24),assigned="d".repeat(24);
  const cmd="git rev-parse --verify "+commit+"^{commit}";
  const row=(id:string, seq:number, git?: {workspace:string;commit:string;tree:string;pinned:true})=>[
    {role:"assistant" as const,seq,calls:[{id,name:"bash",arguments:{command:cmd}}]},
    {role:"tool" as const,seq:seq+1,name:"bash",callId:id,text:commit,commandReceipt:{
      exit:0,scope:{workspace:assigned,cwd:assigned,windows:false,assigned:true},...(git && {git}),
    }},
  ];
  const wanted = new Set([commit]);
  const actual=receipts([
    ...row("untyped",1),
    ...row("mismatch",3,{workspace:remote,commit,tree,pinned:true}),
    ...row("match",5,{workspace:assigned,commit,tree,pinned:true}),
  ],"main",0,new Map(),[],wanted);
  assert.deepEqual(actual.map(p=>p.ok),[false,false,true]);
  assert.equal(actual[0].result.includes(commit),false);
  assert.equal(actual[1].pinnedGit,undefined);
  assert.deepEqual(actual[2].pinnedGit,{commit,tree});
});

test("ordinary checkout observations cannot evict the eight explicitly scoped historical criteria",async()=>{
  const db=await Store.open(":memory:");
  try {
    const session=await db.newSession({taskId:"current"});
    const cwd=session.cwd, windows=process.platform==="win32";
    const key=scopeKey({cwd,side:"cloud",windows},cwd);
    const typed=Array.from({length:8},(_,i)=>(i+1).toString(16).repeat(40));
    const checkout="e".repeat(40), tree="f".repeat(40);
    const rows=[...typed,checkout].flatMap((commit,i)=>{
      const pinned=i<typed.length;const id="shell"+i;
      return [
        {role:"assistant" as const,seq:2*i+1,calls:[{id,name:"bash",arguments:{command:pinned ? "git rev-parse --verify "+commit+"^{commit}" : "git rev-parse HEAD"}}]},
        {role:"tool" as const,seq:2*i+2,name:"bash",callId:id,text:commit,commandReceipt:{
          exit:0,scope:{workspace:key,cwd:key,windows,assigned:true},git:{workspace:key,commit,tree,...(pinned && {pinned:true as const})},
        }},
      ];
    });
    const proof=await designEvidence(db,session,rows,new Redactor(),new Set(typed));
    assert.deepEqual(proof.proofs.filter(p=>p.pinnedCommit).map(p=>p.pinnedCommit),typed);
    assert.equal(proof.proofs.filter(p=>p.kind==="artifact" && !p.pinnedCommit).length,1);
  } finally {await db.close();}
});
