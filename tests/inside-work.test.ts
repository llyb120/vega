import {test,type TestContext} from "node:test";
import assert from "node:assert/strict";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {designEvidence} from "../server/core/coding-design";
import {Redactor} from "../server/core/util";
import {tmpdir} from "node:os";
import {link,mkdtemp,readFile,realpath,rm,symlink,writeFile} from "node:fs/promises";
import {start} from "./fixtures/dm-route-crash";
import {runInside as dispatchInside,prepareInside,separateInsideFiles,invalidInside,splitTool,insideEnabled,insideBinding,StaleMatterTurn,type InsideContext} from "../server/core/inside-work";
import type {Message} from "../server/core/store";
async function runInside(args:unknown,ctx:InsideContext) {
  const plans=await prepareInside(args,ctx).catch(()=>undefined);
  return plans?dispatchInside(plans,ctx):invalidInside();
}

const action=(name:string,args:any):Message=>({role:"assistant",calls:[{id:"same-id",name,arguments:args}]});
const done=()=>action("branch_done",{summary:"done",evidence:"actual source"});
async function setup(t:TestContext){
 const cwd=await realpath(await mkdtemp(join(tmpdir(),"inside-")));
 t.after(()=>rm(cwd,{force:true,recursive:true}));
 const files=[join(cwd,"one.ts"),join(cwd,"two.ts")];
 const original=["export const one=70;", "export const two=90;"];
 await Promise.all(files.map((p,i)=>writeFile(p,original[i])));
 const args={branches:files.map((path,i)=>({focus:"work "+i,lines:[i+1],files:[path]}))};
 const ctrl=new AbortController();
 const ctx:InsideContext={cwd,goal:"private-one\nprivate-two",signal:ctrl.signal,
   definitions:["read","edit","write","bash","task_complete"].map(name=>({name,description:name,parameters:{}})),
   current:async()=>true,decide:async(l,_sys,rows)=>rows.length===1?action("read",{path:files[l-1]}):done(),
   execute:async(l)=>[{value:{},text:original[l-1]}]};
 return {cwd,ctx,args,ctrl,files,original};
}
test("ready lane resumes before its sibling even finishes reading; call IDs, contexts and join order are isolated",{timeout:5000},async t=>{
 const {ctx,args,files,original}=await setup(t);
 let resume!:()=>void;
 const released=new Promise<void>(yes=>{resume=yes});
 const ended:number[]=[],ids=new Set<string>();
 ctx.decide=async(l,_,rows,defs)=>{
   assert(!defs.some(t=>["task_complete","bash","split_work"].includes(t.name)));
   assert(!JSON.stringify(rows).includes(l===1?"private-two":"private-one"));
   assert(!JSON.stringify(rows).includes(original[2-l]));
   if(rows.length===1)return action("read",{path:files[l-1]});
   assert.equal(rows.at(-1)?.text,original[l-1]);
   ended.push(l);if(l===2)resume();
   return done();
 };
 ctx.execute=async(l,calls)=>{
   assert(!ids.has(calls[0].id));ids.add(calls[0].id);
   if(l===1)await released;
   return [{value:{},text:original[l-1]}];
 };
 const r=await runInside(args,ctx);
 assert.deepEqual(ended,[2,1]);assert.equal(ids.size,2);
 assert.deepEqual(r.value.branches.map((b:any)=>b.lane),[1,2]);assert(!r.error);
});
test("a clause carries the complete literal source and test list, but no sibling clause",async t=>{
 const {ctx,cwd,files,args}=await setup(t);
 const extra=files.map((_,i)=>join(cwd,"regression-"+i+".mjs"));
 ctx.goal=files.map((p,i)=>"Inspect "+p+" and write "+extra[i]+" 。").join("\r\n");
 const proposals=[{lines:[1]},{lines:[2]}];
 const viewed:string[]=[];
 const decide=ctx.decide;
 ctx.decide=async(l,system,rows,...rest)=>{
   viewed.push(rows[0].text!);
   return decide(l,system,rows,...rest);
 };
 assert((await runInside(args,ctx)).error,"partial handwritten scope must fail");
 assert((await runInside({branches:[proposals[0],proposals[0]]},ctx)).error);
 assert.equal(viewed.length,0);
 const r=await runInside({branches:proposals},ctx);
 assert(!r.error);
 for(const i of [0,1]){
   const text=viewed.find(s=>s.includes(files[i]))!;
   assert(text.includes(extra[i])&&!text.includes(extra[1-i]));
   assert(text.includes("第 2 项尚不存在"));
   assert.deepEqual(JSON.parse(text.split("本线文件 ")[1]),[files[i],extra[i]]);
 }
});
test("aliases, links, missing parent, ambiguous files or invalid slices reject the whole proposal before work",async t=>{
 const {ctx,args,cwd,files}=await setup(t);
 let invoked=0;ctx.decide=async()=>{invoked++;return done()};
 const blocked=[files[0],"ONE.ts","../a.ts","missing/b.ts",".config.ts","node_modules/a.ts","n.txt"];
 if(process.platform!=="win32"){
   await symlink(files[0],join(cwd,"alias.ts"));blocked.push("alias.ts");
 }
 for(const path of blocked){
   const plan=structuredClone(args);plan.branches[1].files=[path];assert((await runInside(plan,ctx)).error,path);
 }
 args.branches[1].lines=[3];assert((await runInside(args,ctx)).error);
 args.branches[1].lines=[2];
 await link(files[1],join(cwd,"hard.ts"));assert((await runInside(args,ctx)).error);
 assert.equal(invoked,0);
});
test("pending-read preflight treats Unicode aliases as the same physical destination",async t=>{
  const {cwd,files}=await setup(t);const p=join(cwd,"café.ts");await writeFile(p,"// source");
  assert(!await separateInsideFiles(cwd,[p],[p.normalize("NFD")]));
  assert(await separateInsideFiles(cwd,[p],files));
});
test("one illegal request cannot run a sibling tool or report a successful join",async t=>{
 const {ctx,args,files}=await setup(t);
 const normal=ctx.decide;const executed:number[]=[];
 for(const wrong of [action("read",{path:files[1]}),action("bash",{}),action("write",{path:files[0],content:"x"}),
   action("read",{path:files[0],clientId:"other"}),action("split_work",args),action("task_complete",{})]){
   ctx.decide=async(l,...rest)=>l===1?wrong:normal(l,...rest);
   ctx.execute=async l=>{executed.push(l);return [{value:{},text:"allowed"}]};
   const r=await runInside(args,ctx);
   assert(r.error);assert.deepEqual(r.value.branches.map((b:any)=>b.status),["failed","returned"]);
 }
 assert.deepEqual(executed,[2,2,2,2,2,2]);
});
test("require fresh task identity on response; cancelled work cannot dispatch",async t=>{
 for(const cancel of [false,true]){
   const {ctx,args,files,ctrl}=await setup(t);let live=true,exec=0;
   ctx.current=async()=>live;
   ctx.decide=async l=>{
     if(cancel)ctrl.abort();else live=false;
     return action("read",{path:files[l-1]});
   };
   ctx.execute=async()=>{exec++;return []};
   await assert.rejects(runInside(args,ctx),e=>cancel?(e as Error).name==="AbortError":e instanceof StaleMatterTurn);
   assert.equal(exec,0);
 }
});
test("failed lanes join once without leaking private tool payloads or retrying successful peers",async t=>{
 const {ctx,args}=await setup(t);
 const counts=[0,0];
 ctx.execute=async l=>{counts[l-1]++;return [l===1?{secret:"never returned",value:{}}:{text:"y",value:{}}]};
 const r=await runInside(args,ctx);assert(r.error);
 assert(!JSON.stringify(r).includes("never returned"));assert.deepEqual(counts,[1,1]);
});
test("repeated tool failures stop only the affected lane",async t=>{
 const {ctx,args,files}=await setup(t);
 const normal=ctx.decide;let failed=0;
 ctx.decide=async(l,...rest)=>l===1?action("read",{path:files[0]}):normal(l,...rest);
 ctx.execute=async l=>{if(l===1)failed++;return [{error:l===1,value:{}}]};
 const r=await runInside(args,ctx);assert(r.error);assert.equal(failed,3);assert.equal(r.value.branches[1].status,"returned");
});

test("an unrelated successful change or a reread cannot promote a failed edit",async t=>{
  const {ctx,files,args}=await setup(t);
  let n=0;
  ctx.decide=async(l,_,rows)=>{
    if(l===2)return rows.length===1?action("read",{path:files[1]}):done();
    switch(n++){
      case 0: case 2:return action("read",{path:files[0]});
      case 1:return action("edit",{path:files[0],edits:[]});
      default:return done();
    }
  };
  ctx.execute=async(_,[c])=>[{value:{},error:c.name==="edit"}];
  const r=await runInside(args,ctx);
  assert(r.error);assert.deepEqual(r.value.branches.map((b:any)=>b.status),["failed","returned"]);
});
test("explicit opening reads reach the first decision and a successful final edit needs no closeout request",async t=>{
  const {ctx,files,original}=await setup(t);
  const args={branches:files.map((_,i)=>({lines:[i+1],files:[files[i]],reads:[{file:1,offset:3,limit:9}]}))};
  ctx.definitions[0].parameters={type:"object",properties:{path:{type:"string"},target:{type:"string"}},required:["path"]};
  const decisions:number[]=[],executed:string[]=[];
  ctx.decide=async(l,_,rows,defs)=>{
    decisions.push(l);
    assert.deepEqual(Object.keys(defs[0].parameters.properties),["path"]);
    assert.equal(rows.length,3);
    assert.equal(rows.at(-1)?.text,original[l-1]);
    assert.deepEqual(rows[1].calls?.[0].arguments,{path:files[l-1],offset:3,limit:9});
    return {role:"assistant",calls:[...action("edit",{path:files[l-1],edits:[{oldText:"a",newText:"b"}]}).calls!,...done().calls!]};
  };
  ctx.execute=async(l,[call])=>{
    executed.push(call.name);
    return [{value:{},text:call.name==="read"?original[l-1]:"successful write "+l}];
  };
  const result=await runInside(args,ctx);
  assert.deepEqual(decisions.sort(),[1,2]);
  assert.deepEqual(executed.sort(),["edit","edit","read","read"]);
  assert(!result.error);
  for(const [i,b] of result.value.branches.entries()){
    assert.deepEqual(b.receipts,{[files[i]]:"successful write "+(i+1)});
    assert(!JSON.stringify(b).includes(original[i]));
  }
});
test("invalid opening selections abort all lanes and never cause hidden reads",async t=>{
  const {ctx,files}=await setup(t);let steps=0;
  ctx.decide=async()=>{steps++;return done()};
  ctx.execute=async()=>{steps++;return []};
  for(const reads of [[{file:2}],[{file:1},{file:1}],[{file:1,limit:241}],[{file:1,path:files[0]}]]){
    const result=await runInside({branches:files.map((p,i)=>({focus:"review",files:[p],reads:i?reads:[{file:1}]}))},ctx);
    assert(result.error);
  }
  assert.equal(steps,0);
});
test("failed last edits resume only the affected lane and never promote a speculative claim",async t=>{
  const {ctx,files}=await setup(t);
  const args={branches:files.map(p=>({focus:"fix",files:[p],reads:[{file:1}]}))};
  const counts=[0,0];let failed=false;
  ctx.decide=async(l,_,rows)=>{
    counts[l-1]++;
    if(counts[l-1]>1)assert.equal(rows.at(-1)?.text,"fix failed");
    return {role:"assistant",calls:[...action("edit",{path:files[l-1],edits:[]}).calls!,
      ...action("branch_done",{summary:l===1&&!failed?"premature":"repaired",evidence:"read"}).calls!]};
  };
  ctx.execute=async(l,[c])=>{
    if(c.name==="edit"&&l===1&&!failed){failed=true;return [{value:{},error:true,text:"fix failed"}]}
    return [{value:{},text:"verified"}];
  };
  const r=await runInside(args,ctx);
  assert.deepEqual(counts,[2,1]);assert(!r.error);
  assert(!JSON.stringify(r).includes("premature"));
});
test("conditional return respects host refusal, restricted output, malformed final arguments and read-only scopes",async t=>{
  for(const mode of ["private","malformed","readOnly","stale"]){
    const {ctx,files}=await setup(t);
    const args={branches:files.map(p=>({focus:"fix",files:[p],readOnly:mode==="readOnly",reads:[{file:1}]}))};
    let writes=0,valid=true;
    ctx.current=async()=>valid;
    ctx.decide=async(l,_,rows)=>{
      if(rows.length>3)return done();
      return {role:"assistant",calls:[...action("edit",{path:files[l-1],edits:[]}).calls!,
        ...(mode==="malformed"?action("branch_done",{}):done()).calls!]};
    };
    ctx.execute=async(_,calls)=>{
      if(calls[0].name==="edit"){
        writes++;
        if(mode==="stale")valid=false;
        if(mode==="private")return [{value:{},text:"private-data",privateResultRef:"local"}];
      }
      return [{value:{},text:"ok"}];
    };
    if(mode==="stale"){await assert.rejects(runInside(args,ctx),StaleMatterTurn);continue}
    const r=await runInside(args,ctx);
    assert(r.error);assert(!JSON.stringify(r).includes("private-data"));
    if(mode==="malformed"||mode==="readOnly")assert.equal(writes,0);
  }
});

test("overlapping mutations cannot pass preflight or close a lane",async t=>{
  const {ctx,files}=await setup(t);
  const args={branches:files.map(path=>({focus:"fix",files:[path],reads:[{file:1}]}))};
  let applied=0;
  ctx.decide=async lane=>{
    const edits=action("edit",{path:files[lane-1],edits:[]}).calls!;
    return {role:"assistant",calls:[...edits,...edits,...done().calls!]};
  };
  ctx.execute=async(_,calls)=>{
    applied+=calls.filter(c=>c.name!=="read").length;
    return calls.map(()=>({value:{},text:"read"}));
  };
  const r=await runInside(args,ctx);
  assert(r.error);
  assert.equal(applied,0);
  assert(r.value.branches.every((b:any)=>b.reason.includes("同一文件")));
});

for(const mode of ["independent","ready","required","alias","midwave","steer","lock","capacity","owner","refused"] as const)
test("owner DM → Employee.run: local branches obey the original read/plan window: "+mode,{timeout:20000},async t=>{
  if(mode==="alias" && process.platform==="win32"){t.skip("file symlink fixture");return}
  const {Tools}=await import("../server/core/tools");
  const {CodingAdviserGate}=await import("../server/core/coding-adviser-gate");
  const {cwd,files,original}=await setup(t);
  if(mode==="capacity"){
    files.push(join(cwd,"three.ts"));original.push("export const three=3;");await writeFile(files[2],original[2]);
  }
  const side=join(cwd,"quote.ts"),db=join(cwd,"work.db");
  if(mode==="alias")await symlink(files[1],side);else await writeFile(side,"export const quote = 'independent';\n");
  const f=await start(db);t.after(()=>f.stop());
  const {engine,store}=f;
  let laneOpeningReads=0;
  if(mode==="independent"){
    const reader=new DatabaseSync(db,{readOnly:true}), createLane=Tools.prototype.insideFileTools;
    t.after(()=>reader.close());
    t.mock.method(Tools.prototype,"insideFileTools",function(this:typeof Tools.prototype){
      const lane=createLane.call(this), read=lane.read.bind(lane);
      lane.read=async(...args)=>{
        const row=reader.prepare("SELECT data FROM messages WHERE session=? AND seq=?").get(lane.session.id,lane.runtimeCallSeq!);
        assert.equal(JSON.parse(String(row?.data)).insideWave,true,"another connection must see admission before even the opening read");
        laneOpeningReads++; return read(...args);
      };
      return lane;
    });
  }
  if(mode==="refused"){
    // A nested node:test without clearing this marker exits 0 without executing.
    const ctx=process.env.NODE_TEST_CONTEXT;delete process.env.NODE_TEST_CONTEXT;
    t.after(()=>{if(ctx!==undefined)process.env.NODE_TEST_CONTEXT=ctx;});
    await writeFile(join(cwd,"tiny.test.mjs"),"import test from 'node:test'; import assert from 'node:assert/strict'; test('actual-check-fired',()=>assert.equal(2+2,4));");
  }
  const prev=process.env.VEGA_MATTER_COROUTINES;process.env.VEGA_MATTER_COROUTINES="inside";
  t.after(()=>{if(prev===undefined)delete process.env.VEGA_MATTER_COROUTINES;else process.env.VEGA_MATTER_COROUTINES=prev});
  const cfg={...(mode==="capacity"&&{scheduler:{globalSlots:1,perEmployeeSlots:1}}),model:"p/m",scenes:{lightweight:["p/m"],coding:["p/m"],planner:["p/m"],verifier:["p/m"]},
    provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{m:{limit:{context:128000,output:8192}}}}}};
  await store.put("config",cfg);
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
  const emp=await engine.employee.for((await engine.employee.create({name:"Owner",cwd},"owner")).id);
  await emp.updateProfile(p=>{p.experimentalAlignment=false;});
  await emp.control({action:"settings",useNewScheduler:true},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
  const dm=await emp.chat("owner"),goal=files.map(p=>p+" 修改格式").concat([side+(mode==="required"?" 是两项修改的必备前置，必须先从原文判断是否允许修改。":" 另行引用，不是前置条件。")]).join("\n");
  let route=0;engine.providers.chat=async()=>route++?{role:"assistant",text:"OK"}:action("employee_task_create",{instructions:goal});
  await engine.run(dm.id,{role:"user",actorId:"owner",text:goal,newTask:true});
  const tasks=(await emp.state({runs:false})).tasks;assert.equal(tasks.length,1);
  const id=tasks[0].id;
  await emp.update(s=>{Object.assign(emp.task(s,id),{status:"running",cwd,workKind:"coding"});});
  const order:string[]=[],denied:string[]=[],problems:string[]=[];
  let release!:()=>void,coord:typeof Tools.prototype.coordinator;
  const slow=new Promise<void>(r=>{release=r}), fallback=setTimeout(release,6000);t.after(()=>{clearTimeout(fallback);release()});
  const read=Tools.prototype.read;
  t.mock.method(Tools.prototype,"read",async function(this:typeof Tools.prototype,a:any,...rest:any[]){
    if(a.path===side){coord=this.coordinator;order.push("side started");await slow;order.push("side ready");}
    return read.call(this,a,...rest);
  });
  const before=CodingAdviserGate.prototype.before;
  t.mock.method(CodingAdviserGate.prototype,"before",async function(this:InstanceType<typeof CodingAdviserGate>,...args:Parameters<typeof before>){
    const r=await before.apply(this,args);
    if(r?.value.code==="coding_verify_pending") {denied.push("verify");release();}
    if(mode==="required" && r?.value.code==="coding_plan_pending"){denied.push("plan");release();}
    return r;
  });
  let askedPlan=false,splitCount=0,controller=0,physical=0,peak=0,active=0;const keys=new Set<string>();
  const plan=()=>action("consult",{role:"planner",question:"按给定源码定位修改，另行引用独立文件。"});
  const split=()=>action("split_work",{branches:files.map((_,i)=>({lines:[i+1],reads:[{file:1}]}))});
  engine.providers.chat=async(_m,sys,rows,defs,_sig,_emit,key,_cache,_defer,scope,scene)=>{
    if(scene==="planner"){order.push("plan");return {role:"assistant",text:"分别在原文件将赋值等号两侧加空格，引用独立文件并验证。"}}
    if(defs.some(d=>d.name==="branch_done")){
      const i=files.findIndex(p=>rows[0].text!.includes(p));keys.add(key!);
      if(!rows.at(-1)?.text?.includes(original[i])||files.some((p,j)=>j!==i && JSON.stringify([sys,rows]).includes(p))||
        scope?.task!==id||defs.some(d=>d.name==="task_complete"||d.name==="bash"))problems.push("missing data or leaked scope");
      order.push("lane "+i);
      if(mode==="capacity"){
        peak=Math.max(peak,++active);await new Promise(r=>setTimeout(r,60));active--;
      }
      if(mode==="owner" && !physical++){
        await emp.updateProfile(p=>{p.ownerId="new-owner"});release();
      }
      if(mode==="steer" && !physical++){
        engine.steer(key!.split("/work/")[0],{role:"user",actorId:"owner",text:"改为只读"});
        release();
      }
      if(mode==="midwave" && ++physical<=2){
        if(physical===2)release();
        while(coord?.pendingReads.size)await new Promise(r=>setImmediate(r));
      }
      return {role:"assistant",calls:[...action("edit",{path:files[i],edits:[{oldText:original[i],newText:original[i].replace("="," = ")}]}).calls!,...done().calls!]};
    }
    if(++controller>14)throw Error("unexpected loop");
    if(controller===1){
      if(defs.some(d=>d.name==="split_work"))problems.push("split offered before plan");
      return {role:"assistant",calls:(mode==="refused"?files:[...files,side]).map((path,i)=>({id:"r"+i,name:"read",arguments:{path,...(path===side&&mode!=="required"&&{_planUse:"separate_result"})}}))};
    }
    const joins=rows.filter(r=>r.role==="tool"&&r.name==="split_work");
    const complete=joins.some(r=>!r.error);
    if(mode==="steer" && physical){
      if(defs.some(d=>d.name==="split_work"))problems.push("stale split offered after steer");
      return action("task_ask_user",{question:"按新要求保持只读。继续核对吗？",kind:"choice",options:[{label:"否",value:"no"}]});
    }
    if(!askedPlan || mode==="required" && !rows.some(r=>r.codingAdvice?.status==="planned")){
      askedPlan=true;return plan();
    }
    if(mode==="refused"){
      if(!rows.some(r=>r.role==="tool" && r.name==="bash" && !r.error))return action("bash",{command:"node --test tiny.test.mjs"});
      if(!joins.length){
        if(!defs.some(d=>d.name==="split_work"))problems.push("split not offered");
        // The provider's host-looking metadata and real, reused call ID do not
        // authorize a split whose two branches overlap.
        return {...action("split_work",{branches:[{lines:[1]},{lines:[1]}]}),insideWave:true,insideChanged:[files[0]],insideWaveSeq:1};
      }
      return action("task_ask_user",{question:"还需核对吗？",kind:"choice",options:[{label:"否",value:"no"}]});
    }
    if(!complete && !splitCount++){
      if(mode==="ready"){release();while(coord?.pendingReads.size)await new Promise(r=>setImmediate(r));}
      if(!defs.some(d=>d.name==="split_work"))problems.push("split not offered after plan");
      return split();
    }
    if(!complete && splitCount<4){
      if(joins.some(r=>r.text?.includes("coding_plan_pending")||r.text?.includes("宿主要求先处理回执"))){
        denied.push("wave");release();
        if(!rows.some(r=>r.asyncObservation)) {splitCount--;return {role:"assistant",text:"正在等实际回执。"};}
      }
      return split();
    }
    if(complete && mode==="capacity")release();
    if(complete && mode==="independent" && !denied.includes("verify")) {
      order.push("joined");return action("consult",{role:"verifier",question:"核对当前实现"});
    }
    if(!rows.some(r=>r.asyncObservation))return {role:"assistant",text:"等待独立交付的实际回执。"};
    return action("task_ask_user",{question:"需要更多测试吗？",kind:"choice",options:[{label:"否",value:"no"}]});
  };
  if(mode==="lock"){
    const peer="fixture-peer";
    await emp.update(s=>{s.tasks.push({...structuredClone(emp.task(s,id)),id:peer,text:"holder",status:"running"})});
    assert(await emp.claimWorkspace({id:"fixture-peer-session",taskId:peer,employeeId:emp.employeeId,ownerId:"owner",cwd} as any,true,cwd));
  }
  emp.busy.set(id,{session:"",computer:false});
  await emp.run((await emp.findTask(id))!);
  const committed=(await store.messages((await emp.findTask(id))!.workSession));
  const summary=JSON.stringify({order,denied,problems,tools:committed.filter(r=>r.role==="tool").map(r=>[r.name,r.text?.slice(0,200)])});
  assert.deepEqual(problems,[],summary);
  if(mode==="refused"){
    const proposal=committed.find(r=>r.calls?.some(c=>c.name==="split_work")), refusal=committed.find(r=>r.name==="split_work");
    const check=committed.find(r=>r.name==="bash" && r.commandReceipt?.exit===0);
    assert(check?.text?.includes("actual-check-fired"),summary);assert(proposal?.seq && refusal?.error,summary);
    for(const r of [proposal,refusal]){
      assert.equal(r.insideWave,undefined);assert.equal(r.insideChanged,undefined);assert.equal(r.insideWaveSeq,undefined);
    }
    assert.equal(keys.size,0);assert.deepEqual(await Promise.all(files.map(p=>readFile(p,"utf8"))),original);
    const session=await store.session((await emp.findTask(id))!.workSession);
    const evidence=(rows:Message[])=>designEvidence(store,session,rows,new Redactor());
    const before=await evidence(committed.filter(r=>r.seq!<proposal.seq!)), after=await evidence(committed);
    assert(before.proofs.some(p=>p.kind==="verification" && p.ref==="main#"+check!.seq));
    assert.deepEqual(after,before,"refusal must preserve the exact host check and revision");return;
  }
  if(mode==="owner"){
    assert.deepEqual(await Promise.all(files.map(p=>readFile(p,"utf8"))),original);
    assert(!committed.some(m=>m.name==="split_work"&&!m.error),summary);return;
  }
  if(mode==="lock"||mode==="steer"){
    const outcome=committed.find(m=>m.role==="tool"&&m.name==="split_work");
    assert(outcome?.error && !outcome.insideChanged?.length,summary);
    assert.match(outcome.text!,mode==="lock"?/paused_for_lock/:/事项已调整/);
    assert(!committed.some(m=>m.runtime==="turn_aborted"),summary);
    assert.equal((await emp.findTask(id))?.status,mode==="lock"?"queued":"waiting");
    assert.deepEqual(await Promise.all(files.map(p=>readFile(p,"utf8"))),original);
    return;
  }
  const returned=committed.filter(m=>m.asyncObservation&&m.callId==="r"+files.length);
  assert.equal(returned.length,1,summary);
  assert.equal(keys.size,mode==="midwave"?4:files.length,summary);
  const joined=committed.filter(m=>m.role==="tool"&&m.name==="split_work"&&!m.error);
  assert.equal(joined.length,1,summary);assert.deepEqual(joined[0].insideChanged?.sort(),[...files].sort());
  assert.deepEqual(await Promise.all(files.map(p=>readFile(p,"utf8"))),original.map(s=>s.replace("="," = ")));
  if(mode==="capacity"){assert.equal(peak,2,summary);return}
  if(mode==="independent"){
    assert.equal(laneOpeningReads,2,summary);
    assert(committed.some(r=>r.insideWave && r.seq===joined[0].insideWaveSeq),summary);
    assert(joined[0].text?.includes("本轮不发工具"),summary);
    assert(order.indexOf("joined")<order.indexOf("side ready"),summary);
    assert.deepEqual(denied,["verify"]);
  }else if(mode==="midwave"){
    assert.equal(physical,4,summary);
    const partial=committed.find(m=>m.role==="tool"&&m.name==="split_work"&&m.error&&m.text?.includes("宿主要求先处理回执"));
    assert(partial && !partial.insideChanged?.length,summary);
    assert(returned[0].seq!<joined[0].seq!,summary);
  }else{
    assert(order.indexOf("side ready")<order.indexOf("lane 0")&&order.indexOf("side ready")<order.indexOf("lane 1"),summary);
    assert(denied.includes(mode==="required"?"plan":"wave"),summary);
  }
});

test("only a live owner DM coding frame can offer a file wave; disabling, separate execution identities and pending approvals close it",()=>{
  const s:any={id:"s",cwd:"/tmp/scope",taskId:"t",employeeId:"b",ownerId:"u",scene:"lightweight",asyncCoordinator:true,codingDesignV2:true,codingAdvisersV1:true};
  const t:any={id:"t",creatorId:"u",matterId:"m",text:"do work",workSession:"s",chatSource:{session:"dm",seq:1},status:"running",workKind:"coding"};
  const bind=(session={},task={})=>insideBinding({...s,...session},{...t,...task},"u","dm");
  const v=bind();assert(v);
  for(const session of [{ownerId:"other"},{readOnly:true},{phaseRole:"planner"},{clientId:"c"},{localAgent:true},{codingCli:true},{groupId:"g"},{readerIds:["g"]},{scheduleTemplateId:"sched"},{asyncCoordinator:false}])assert(!bind(session),JSON.stringify(session));
  for(const task of [{creatorId:"v"},{workSession:"v"},{chatSource:{session:"shared",seq:1}},{chatSourceSeqs:[1,2]},{group:{}},{rsi:{}},{status:"waiting"},{supplementPending:true},{pendingActionApproval:{}},{employeeId:"other"},{execution:{ownerId:"other"}},{execution:{localAgent:true}},{execution:{clientId:"B"}}])assert(!bind({},task),JSON.stringify(task));
  for(const task of [{text:"changed"},{cycleBoundarySeq:8},{revision:2},{matterId:"new"}])assert.notEqual(bind({},task),v,JSON.stringify(task));
  const keys=["VEGA_MATTER_COROUTINES","VEGA_CLOUD_ISOLATION","VEGA_CLOUD_BACKEND"];
  const save=keys.map(k=>process.env[k]);
  try{
    for(const k of keys)delete process.env[k];assert(!insideEnabled());
    process.env.VEGA_MATTER_COROUTINES="fork";assert(!insideEnabled());
    process.env.VEGA_MATTER_COROUTINES="inside";assert(insideEnabled());
    process.env.VEGA_CLOUD_ISOLATION="1";assert(!insideEnabled());
    delete process.env.VEGA_CLOUD_ISOLATION;process.env.VEGA_CLOUD_BACKEND="owner-docker";assert(!insideEnabled());
  }finally{keys.forEach((k,i)=>{if(save[i]===undefined)delete process.env[k];else process.env[k]=save[i]})}
});
