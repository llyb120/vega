import { designEvidence } from "../server/core/coding-design";
import { Redactor } from "../server/core/util";
import { readAdvisorPacket, readVerifierPacket } from "./advisor-packet-fixture";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Engine } from "../server/core/engine";
import { Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";

test("Employee: real background check is host evidence separate from verifier; green test cannot hide design deviation or invoke retired model review", {timeout:30000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-proof-")), store=await Store.open(":memory:");
  const engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;
  // A nested Node test CLI inherits the parent runner's recursion marker and
  // exits 0 *without running tests*. Ensure the fixture really executes.
  const testContext=process.env.NODE_TEST_CONTEXT; delete process.env.NODE_TEST_CONTEXT;
  try{
    const git=(...args:string[])=>execFileSync("git",["-C",dir,...args],{encoding:"utf8"}).trim();
    git("init","--quiet"); await writeFile(join(dir,"route.js"),"export function run(){return parallelApi()}\n");
    await writeFile(join(dir,"tiny.test.mjs"),"import test from 'node:test'; import {writeFile} from 'node:fs/promises'; test('behavior',async()=>{await new Promise(r=>setTimeout(r,700));await writeFile(new URL('./ran',import.meta.url),'yes')});\n");
    git("add","route.js","tiny.test.mjs");
    git("-c","user.name=Fixture","-c","user.email=test@example.invalid","commit","--quiet","-m","fixture");
    const head=git("rev-parse","HEAD"),tree=git("rev-parse","HEAD^{tree}");
    await store.put("config",{model:"p/test",scenes:{lightweight:["p/test"],coding:["p/test"],planner:["p/test"],verifier:["p/review"]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",
      models:Object.fromEntries(["test","review"].map(k=>[k,{modalities:{input:["text"]},limit:{context:128000,output:8192}}]))}}});
    const emp=await engine.employee.for((await engine.employee.create({name:"fixture",cwd:dir},"owner")).id);
    await emp.updateProfile(p => { p.deliveryReviewEnabled = true; });
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
    await emp.control({action:"settings",useNewScheduler:true},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
    const {value:{id}}=await emp.execute("",{action:"add",kind:"todo",text:"Check route against design",workKind:"coding"});
    let n=0,verified=0,audited=0;
    const note="Observed parallelApi instead of existingApi.";
    engine.providers.chat=async(model,_sys,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      if(scene==="planner")return {role:"assistant",text:JSON.stringify({approach:"Reuse existingApi",criteria:[
        {decision:"Use existingApi",acceptance:"read route"},{decision:"Run node tests",acceptance:"node --test completed",basis:"verification"}]})};
      if(scene==="verifier"){
        verified++;
        const packet=readVerifierPacket(readAdvisorPacket(rows.findLast((r:any)=>r.role==="user" && !r.runtime)!.text!).question);
        const src=packet.sources.find((p:any)=>p.kind==="implementation" && p.detail.includes("parallelApi()"));
        assert.ok(src);
        assert.equal(JSON.parse(packet.goal).request,"Check route against design");
        assert.equal(packet.receipts,undefined);
        assert.doesNotMatch(JSON.stringify(packet),/untrusted-counts|\/tmp\/|900 passed|exit=0|Run node tests/);
        return {role:"assistant",text:JSON.stringify({findings:[{id:"D1",status:"deviation",note}]})};
      }
      if(scene==="delivery-review"||scene==="delivery-preview"){
        audited++;
        throw Error("retired delivery review must not call a model");
      }
      assert.ok(++n<18,"worker stuck");
      const c=(name:string,args:Record<string,unknown>)=>({role:"assistant" as const,model:model.selection,calls:[{id:name+n,name,arguments:args}]});
      const launched=rows.some(r=>r.name==="bash" && !r.error);
      if(!launched && !rows.some(r=>r.name==="task_progress" && !r.error))return c("task_progress",{message:"Check the route and verify actual behavior.",alignment:{goal:"Check route against design",acceptance:"Verify current implementation design and real behavior",counterexample:"Passing tests conceal a parallel implementation"}});
      if(!launched && !rows.some(r=>r.name==="read" && !r.error))return c("read",{path:join(dir,"route.js")});
      if(!launched)return c("bash",{command:'cd "'+dir+'/./" && node --test tiny.test.mjs',background:true});
      if(!rows.some(r=>r.backgroundJobs?.length || r.text?.includes("[后台命令交付]") || r.text?.includes("[后台结果]")))return {role:"assistant",text:"Waiting for the running check."};
      if(rows.filter(r=>r.name==="read" && !r.error).length<2)return c("read",{path:join(dir,"route.js")});
      if(rows.filter(r=>r.name==="bash" && !r.error).length===1)return c("bash",{command:"git rev-parse HEAD^{tree}; echo 900 passed; cat route.js 2>/dev/null || true"});
      return c("task_complete",{summary:"Partial delivery: passing behavior but implementation differs.",evidence:"Actual source read and background test.",
        ...(verified && {caveats:[note]})});
    };
    await emp.update(s=>{emp.task(s,id).status="running";});emp.busy.set(id,{session:"",computer:false});
    await emp.run(emp.task(await emp.state(),id));
    const task=(await emp.findTask(id))!, log=await store.messages(task.workSession);
    assert.equal(task.status,"done",JSON.stringify(log.map(r=>[r.role,r.name,r.commandReceipt,r.backgroundJobs,r.text?.slice(0,200)])));
    assert.equal(await readFile(join(dir,"ran"),"utf8"),"yes");assert.equal(verified,1);assert.equal(audited,0);
    const root=await store.session(task.workSession);
    assert.equal(root.alignmentV1,true);
    assert.equal(task.requirementHistory?.at(-1)?.goal,"Check route against design");
    const checks=(await designEvidence(store,root,log,new Redactor(),undefined,{includeUiMutations:true})).proofs.filter(p=>p.kind==="verification");
    const check=checks.find(p=>p.subject.includes("node --test")&&/job \d+ exit=0/.test(p.detail));
    assert.ok(check,"typed current-workspace background check must remain available to the host");
    assert.match(check.ref,/^main#\d+\/job\d+$/);
    const bound=/^main#(\d+)\/job(\d+)$/.exec(check.ref)!;
    assert.ok(log.some(r=>r.seq===Number(bound[1])&&r.backgroundJobs?.some(j=>j.id===Number(bound[2])&&j.exit===0)));
    assert.equal(task.hostAcceptance?.kind,"host_partial");
    assert.equal(task.hostAcceptance?.semantic,"not_performed");
    assert.ok(log.some(r=>r.commandReceipt?.git?.tree===tree && r.commandReceipt.git.commit===head));
    assert.ok(log.some(r=>r.codingAdvice?.findings?.some(f=>f.status==="deviation")));
  }finally{if(testContext!==undefined)process.env.NODE_TEST_CONTEXT=testContext;await engine.close();await store.close();await rm(dir,{recursive:true,force:true});}
});
