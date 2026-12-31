import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AsyncCoordinator } from "../server/core/async-coordinator";
import { MCP } from "../server/core/mcp";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Engine } from "../server/core/engine";
import { CODING_ADVISER_GATE_KIND, Store, type Call } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { CodingAdviserGate, currentCodingDesign } from "../server/core/coding-adviser-gate";
import { Redactor } from "../server/core/util";
import { stepVersions, transferStep } from "../server/core/step-transfer";
import type { Task } from "../server/core/employee";

const call = (id:string, name:string, args:Record<string,unknown>): Call => ({id,name,arguments:args});
const doc = "# 详版改动方案\r\n根因：src/export.ts 的 exportRows()。修改 server/api.ts，加回归测试。\r\n";
const design = "实现方案\n复用 existingApi()，不创建平行实现。\n验收标准：入口返回 7。";
const signal = new AbortController().signal;

test("advice is optional, research and existing reports don't plan, a new design does", async () => {
  const store = await Store.open(":memory:");
  try {
    const root = await store.newSession({taskId:"t",employeeId:"bot",asyncCoordinator:true,codingAdvisersV1:true,codingDesignV2:true,workLinesV1:true});
    const task = {id:"t",status:"running",workKind:"general",workSession:root.id,text:"参考 https://example.test/spec 核对需求",cwd:"/repo",createdAt:1,profile:"lightweight",owner:{token:"",name:"example"}} as Task;
    store.employeeTask = async () => ({task} as any);
    const prompts:string[]=[];
    const make = () => new CodingAdviserGate(store,root,async (role,q)=>{
      assert.equal(role,"planner"); prompts.push(q);
      return q.includes("只读局部咨询") ? "直接用已有接口即可" : design;
    },new Redactor(),p=>p.endsWith(".ts"));
    const gate = make();
    const ask = call("a","consult",{role:"planner",mode:"advice",question:"能精简吗？"});
    assert.equal(await gate.before(task,[ask],signal,true),undefined);
    assert.equal((await gate.consult(task,ask,signal)).value.advice,"直接用已有接口即可");
    assert(!await store.object(CODING_ADVISER_GATE_KIND,root.id));
    const ordinary = [
      call("r","read",{path:"/repo/src/api.ts"}),
      call("w","write",{path:"/repo/.tmp/plan.md",content:doc}),
      call("e","edit",{path:"/repo/plan.md",edits:[{newText:doc}],_workKind:"general"}),
      call("s","task_progress",{stepOutput:{step:1,text:doc}}),
      call("p","task_complete",{summary:doc,evidence:"来自已有记录",files:["/repo/plan.md"]}),
    ];
    for (const c of ordinary) assert.equal(await gate.before(task,[c],signal),undefined);
    assert.equal(prompts.length,1);
    const formal = call("d","write",{path:"/repo/notes.md",content:"x",_intent:"design"});
    assert.equal((await gate.before(task,[formal],signal))?.value.code,"coding_plan_ready");
    assert.equal(prompts.length,2,"no extra context nudge");
    assert(await currentCodingDesign(store,root,task));
    assert.equal(await make().before(task,[ordinary.at(-1)!],signal),undefined);
    const change = () => call("w","write",{path:"/repo/api.ts",content:"x",_intent:"operate",_workKind:"general"});
    assert.equal(await make().before(task,[change()],signal),undefined);
    const closed = call("finish","task_complete",{summary:"同步好了",evidence:"检查完毕",_intent:"operate"});
    assert.equal((await make().before(task,[closed],signal,true))?.value.code,"coding_verify_pending");
    task.cwd="/different";
    assert(!await currentCodingDesign(store,root,task));
    assert.equal((await make().before(task,[change()],signal))?.value.code,"coding_plan_ready");
    assert.equal(prompts.length,3);
    const designCall=call("revise","consult",{role:"planner",mode:"design",question:"加入新边界"});
    assert.equal((await make().consult(task,designCall,signal)).value.designRevision,3);
    assert.equal((await make().consult(task,designCall,signal)).value.reused,true);
    assert.equal(prompts.length,4);
    const other=call("free","consult",{role:"planner",mode:"advice",question:"有没有别的办法？"});
    const before=await store.object(CODING_ADVISER_GATE_KIND,root.id);
    await make().consult(task,other,signal);
    assert.deepEqual(await store.object(CODING_ADVISER_GATE_KIND,root.id),before);
  } finally { await store.close(); }
});

test("multi-output selection is explicit, byte-preserving and pinned to the ordered group",()=>{
  const stepOutputs=Array.from({length:5},(_,i)=>({step:6,ref:7+i,label:"section"+i,text:doc+i}));
  const t:Task={id:"t",cwd:"/repo",text:"archive",status:"done",profile:"lightweight",createdAt:1,owner:{token:"",name:"sample"},stepOutputs};
  const items=stepVersions(t,6);
  assert.equal(items.length,6);
  assert.equal(items[5].body,stepOutputs.map(x=>x.text).join("\n\n"));
  stepOutputs.reverse();
  assert.notEqual(stepVersions(t,6)[5].version,items[5].version);
});

test("pinned exports cannot switch versions, follow links, escape scratch or replace another file",async()=>{
  const cwd=await mkdtemp(join(tmpdir(),"workline-"));
  const endpoint={cwd,side:"cloud",platform:"linux",windows:false,explicit:false} as const;
  const out=join(cwd,".tmp","note.md");
  try {
    let n=0;
    await assert.rejects(transferStep(endpoint,out,async()=>String(++n),signal),/版本/);
    await assert.rejects(readFile(out),{code:"ENOENT"});
    await assert.rejects(transferStep(endpoint,join(cwd,"plan.md"),async()=>doc,signal),/\.tmp/);
    await assert.rejects(transferStep(endpoint,out+".ts",async()=>doc,signal),/\.tmp/);
    const put=async(body:string)=>transferStep(endpoint,out,async()=>body,signal);
    assert.equal((await put(doc)).reused,false);
    assert.equal((await put(doc)).reused,true);
    await assert.rejects(put("other"),/未覆盖/);
    assert.equal(await readFile(out,"utf8"),doc);
    if(process.platform!=="win32"){
      const dir=join(cwd,"links"); await mkdir(dir);
      await symlink(join(cwd,".tmp"),join(dir,".tmp"));
      await assert.rejects(transferStep({...endpoint,cwd:dir},join(dir,".tmp","fake.md"),async()=>doc,signal),/临时目录/);
    }
  } finally { await rm(cwd,{recursive:true,force:true}); }
});

async function worker(mixed:boolean, slow = false, variant:"auto"|"explicit"|"updated"|"scope"|"publish" = "auto", fanout?:"fast"|"late"|"legacy"|"idle"|"yield"|"error") {
  const store=await Store.open(":memory:");
  const dir=await mkdtemp(join(tmpdir(),"workline-engine-"));
  const engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;
  const original = MCP.prototype.execute;
  const originalWait = AsyncCoordinator.prototype.wait;
  const measure = fanout==="idle" || fanout==="yield" || fanout==="error";
  const latch=()=>{
    let resolve!:()=>void;
    const promise=new Promise<void>(r=>{resolve=r;});
    return {promise,resolve};
  };
  const releaseLookup=latch(), releasePlan=latch();
  let idle=0, readSeen=false, fixed=false;
  try {
    await store.put("models.dev",{at:Date.now(),data:{}});
    await store.put("config",{model:"p/main",scenes:{scheduler_main:["p/main"],lightweight:["p/main"],planner:["p/main"],verifier:["p/main"]},
      provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{main:{modalities:{input:["text"]},limit:{context:128000,output:8192}}}}}});
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
    const emp=await engine.employee.for((await engine.employee.create({name:"样例",cwd:dir},"owner")).id);
    await emp.updateProfile(p=>{p.experimentalAlignment=false;});
    const add=async(text:string)=>(await emp.execute("",{action:"add",kind:"todo",text,workKind:"general"})).value.id;
    const old=await add("归档样例");
    const body=(doc+"历史原文🟢\n").repeat(400);
    await emp.update(s=>{
      const t=emp.task(s,old); t.status="done"; t.finishedAt=Date.now();
      t.stepOutputs=[{step:6,label:"旧版本",text:"旧版"},{step:6,label:"版本二",text:body,ref:12}];
    });
    const id=await add(mixed?"修复并同步历史方案":"只转存已有方案");
    const output=join(dir,".tmp","plan.md"), file=join(dir,"entry.ts");
    const dependent=join(dir,".tmp","dependent.md");
    const roles:string[]=[];
    const note=join(dir,".tmp","next.md");
    let n=0, overlap=false, version="", continued=false;
    const trigger=join(dir,"trigger.txt");
    let queries=0, copiedBeforeLookup=false;
    // Both arms get identical events: first idle wait unlocks the lookup;
    // the next wait after the model sees that result unlocks the planner.
    if(measure) AsyncCoordinator.prototype.wait=async function(state,signal){
      if(this.planning){
        if(readSeen) releasePlan.resolve();
        else releaseLookup.resolve();
      }
      await originalWait.call(this,state,signal);
    };
    if(fanout){
      await store.save("employee-capabilities",emp.employeeId,{mcp:{fixture:{readOnlyTools:["lookup"]}}});
      await writeFile(trigger,"copy the selected version");
      MCP.prototype.execute=(async(a)=>{
        if(a.arguments?.trigger){
          await new Promise(r=>setTimeout(r,500));
          return {content:[{type:"text",text:"copy the selected version"}]};
        }
        queries++;
        // Handshake, not a speed assertion. The timeout prevents a regression
        // from hanging the suite when the engine waits for the entire batch.
        for(let i=0;i<200;i++){
          if(await readFile(note,"utf8").catch(()=>"")==="second wave"){copiedBeforeLookup=true;break;}
          await new Promise(r=>setTimeout(r,10));
        }
        if(measure) await releaseLookup.promise;
        return {content:[{type:"text",text:"Fixture record."}]};
      }) as typeof MCP.prototype.execute;
    }
    engine.providers.chat=async (_model,_sys,rows,defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      if(scene==="planner"){
        roles.push(scene);
        // The planner cannot finish before the other line produces its real file.
        for(let i=0;i<150;i++){
          if(await readFile(output,"utf8").catch(()=>"")===body){overlap=true;break;}
          await new Promise(r=>setTimeout(r,10));
        }
        if(slow) for(let i=0;i<250;i++){
          if(await readFile(note,"utf8").catch(()=>"")==="second wave"){continued=true;break;}
          await new Promise(r=>setTimeout(r,10));
        }
        if(measure) await releasePlan.promise;
        return {role:"assistant",text:design};
      }
      if(scene==="verifier"){
        roles.push(scene);
        return {role:"assistant",text:"结论：通过\n当前实现复用 existingApi()。"};
      }
      const reply=(...calls:Call[])=>({role:"assistant" as const,calls});
      if(++n===1){
        assert(defs.find(d=>d.name==="write")?.parameters.properties.fromStep);
        return reply(call("index","employee_task_inspect",{taskId:old,section:"step_output",step:6,indexOnly:true}));
      }
      const ts=rows.filter(m=>m.role==="tool");
      if(n===2){
        const idx=ts.find(m=>m.callId==="index")!;
        const keys=idx?.text?.match(/[a-f0-9]{64}/g);
        assert.equal(keys?.length,3,idx?.text?.slice(0,400));
        version=keys![1];
        if (variant==="scope" || variant==="updated") await emp.update(s=>{
          const target=emp.task(s,old);
          if(variant==="scope") target.creatorId="other";
          else target.stepOutputs[1].text="replacement";
        });
        const write=call("copy","write",{path:output,fromStep:{taskId:old,step:6,version}});
        if(!mixed)return reply(write);
        if(fanout)return reply(
          call("question","consult",{role:"planner",...(fanout==="legacy"?{}:{mode:"design"}),question:"修复入口，如何复用接口？"}),
          call("slow","mcp",{op:"call",server:"fixture",tool:"lookup",arguments:{}}),
          fanout==="late"?call("trigger","mcp",{op:"call",server:"fixture",tool:"lookup",arguments:{trigger:true}}):
            call("trigger","read",{path:trigger}));
        if(variant==="explicit")return reply(call("question","consult",{role:"planner",mode:"design",question:"修复入口，如何复用接口？"}),write);
        return reply(call("draft","write",{path:file,content:"NEVER",_workKind:"general",_intent:"operate"}),
          write,call("dependent","write",{path:dependent,content:"not ready",_after:[1]}),
          call("second","write",{path:join(dir,"other.ts"),content:"NEVER"}),
          call("sameFile","read",{path:file}));
      }
      if (variant==="updated" || variant==="scope") {
        assert(n<5);
        return reply(call("ask","task_ask_user",{question:"历史版本已变化，是否重新确认？"}));
      }
      if(fanout && n===3){
        assert(rows.some(m=>(m.callId==="trigger" || m.backgroundReceipt) && m.text?.includes("copy the selected version")),
          "an all-pending batch must wait for a real result");
        return reply(call("copy","write",{path:output,fromStep:{taskId:old,step:6,version}}));
      }
      if (slow && n===(fanout?4:3)) {
        assert(ts.some(m=>m.asyncPending));
        if(measure){
          assert(defs.find(d=>d.name==="write")?.parameters.properties._waitForEvent);
          assert(ts.some(m=>m.asyncPending && m.text?.includes("_waitForEvent")));
        }
        if(fanout==="error") return reply(call("bad","write",{path:note,content:"invalid",fromStep:{taskId:old,step:6,version},_waitForEvent:true}));
        return reply(call("independent","write",{path:note,content:"second wave",...(fanout==="yield"&&{_waitForEvent:true})}));
      }
      if(fanout==="error" && !fixed){
        assert(ts.some(m=>m.callId==="bad" && m.error));
        assert(!ts.some(m=>m.asyncObservation),"the failed write must not wait");
        fixed=true;
        return reply(call("fixed","write",{path:note,content:"second wave",_waitForEvent:true}));
      }
      if(measure && !rows.some(m=>m.backgroundReceipt && m.text?.includes("规划器已结合"))){
        readSeen=rows.some(m=>m.backgroundReceipt && m.text?.includes("Fixture record."));
        if(!readSeen) idle++;
        assert(n<9,"missing planner or read");
        return {role:"assistant",text:"等待。"};
      }
      // Even a fast fixture planner can exceed the coalescing window on a
      // loaded runner. Don't count a rejected write as the approved edit.
      if ((slow || ts.some(m=>m.callId==="draft" && m.asyncPending)) && !rows.some(m=>m.backgroundReceipt && m.text?.includes(variant==="explicit"?"规划器已结合":"coding_plan_ready"))) {
        if(n>6) throw Error("missing background plan");
        return reply(call("early"+n,"write",{path:file,content:"NEVER"}));
      }
      if(mixed && !ts.some(m=>m.callId==="approved")){
        assert.equal(await readFile(output,"utf8"),body);
        await assert.rejects(readFile(file),{code:"ENOENT"});
        await assert.rejects(readFile(dependent),{code:"ENOENT"});
        return reply(call("approved","write",{path:file,content:"export function run() { return existingApi(); }"}));
      }
      if(mixed) assert(ts.some(m=>m.callId==="approved" && !m.error && !m.asyncPending));
      if(mixed && !ts.some(m=>m.callId==="back"))return reply(call("back","read",{path:file}),
        ...(slow?[call("noteCheck","read",{path:note})]:[]));
      if(variant==="publish"){
        const publish=()=>call("publish"+n,"write",{path:note,content:"release note",_intent:"publish"});
        const attempts=ts.filter(m=>m.callId?.startsWith("publish"));
        if(attempts.length===0)return reply(publish());
        if(attempts.length===1 && !ts.some(m=>m.callId==="change")){
          assert(attempts[0].error && attempts[0].text?.includes("coding_verified"),attempts[0].text);
          await assert.rejects(readFile(note),{code:"ENOENT"});
          return reply(call("change","write",{path:file,content:"export function updated() { return existingApi(); }"}));
        }
        if(attempts.length===2){
          assert(attempts[1].error && attempts[1].text?.includes("coding_verified"),attempts[1].text);
          await assert.rejects(readFile(note),{code:"ENOENT"});
        }
        if(attempts.length<3)return reply(publish());
        assert(!attempts[2].error,attempts[2].text);
        return reply(call("ask","task_ask_user",{question:"确认下一项范围？"}));
      }
      if(n>10) throw Error("unexpected retry");
      return reply(call("done"+n,"task_complete",{summary:"已转存选定版本。",evidence:"已在工作区核对。",_intent:"operate"}));
    };
    await emp.update(s=>{emp.task(s,id).status="running";});emp.busy.set(id,{session:"",computer:false});
    await emp.run(emp.task(await emp.state(),id));
    const t=(await emp.findTask(id))!;
    const log=await store.messages(t.workSession);
    const tools=log.filter(m=>m.role==="tool");
    const debug=JSON.stringify(tools.map(m=>[m.callId,m.error,m.text?.slice(0,200)])).slice(0,2200);
    if(variant==="updated" || variant==="scope"){
      assert.equal(t.status,"waiting",debug);
      assert(tools.find(m=>m.callId==="copy")?.error,debug);
      assert(!JSON.stringify(log).includes("历史原文🟢"));
      await assert.rejects(readFile(output),{code:"ENOENT"});
      assert.deepEqual(roles,[]);
      return;
    }
    if(mixed){
      const approved=tools.filter(m=>m.callId==="approved");
      const plans=tools.filter(m=>m.codingAdvice?.status==="planned");
      assert.equal(plans.length,1,debug);
      assert.equal(approved.length,1,debug);
      assert(!approved[0].error && !approved[0].asyncPending && plans[0].seq! < approved[0].seq!,debug);
      assert(tools.filter(m=>m.callId?.startsWith("early")).every(m=>m.error),debug);
    }
    if(variant==="publish"){
      assert.equal(t.status,"waiting",debug);
      assert.equal(await readFile(note,"utf8"),"release note");
      assert.deepEqual(roles,["planner","verifier","verifier"]);
      return;
    }
    assert.equal(t.status,"done",debug+" "+t.result?.slice(0,250));
    assert.equal(await readFile(output,"utf8"),body);
    assert.equal(tools.filter(m=>m.callId==="copy"&&!m.error&&m.historicalRead).length,1,debug);
    assert(!JSON.stringify(log).includes("历史原文🟢"));
    assert.deepEqual(roles,mixed?["planner","verifier"]:[],debug);
    if(mixed){
      assert(overlap,debug);
      if(variant!=="explicit"){
        const same=tools.find(m=>m.callId==="sameFile");
        assert(same?.error && /前置|共享资源/.test(same.text||""),debug);
        assert.deepEqual(tools.slice(1,5).map(m=>m.callId),["draft","copy","dependent","second"]);
        assert(tools.slice(1,5).filter(m=>m.callId!=="copy").every(m=>m.error || m.asyncPending),debug);
      }
      if(slow){
        if(measure){
          assert(readSeen,"the first unrelated read must wake the model before the planner");
          assert.equal(idle,fanout==="idle"?1:0);
          assert.equal(n,fanout==="yield"?8:9);
        }
        assert(continued,"the second wave must make progress before the planner returns");
        assert.equal(tools.filter(m=>m.asyncObservation).length,fanout==="late"?3:fanout?2:1);
        if(fanout){
          assert(copiedBeforeLookup,"second wave did not run until the slow read finished");
          assert.equal(queries,1);
          assert.equal(tools.filter(m=>m.callId==="slow" && m.asyncPending).length,1);
          assert.equal(tools.filter(m=>m.callId==="slow" && m.asyncObservation && !m.error).length,1);
        }
      }
      assert.match(await readFile(file,"utf8"),/existingApi/);
      await assert.rejects(readFile(join(dir,"other.ts")),{code:"ENOENT"});
    }
  } finally {
    if(measure) AsyncCoordinator.prototype.wait=originalWait;
    releaseLookup.resolve();releasePlan.resolve();
    if(fanout) MCP.prototype.execute=original;
    await engine.close();await store.close();await rm(dir,{recursive:true,force:true});
  }
}
test("real task: a long historical source travels by pinned reference, not generated content",()=>worker(false));
test("real task: only the engineering line waits, one plan, no replay, verification survives intent switch",()=>worker(true));
test("slow planner yields across main turns; write retries stay held until the observation is delivered",()=>worker(true,true));
test("formal consult plus independent work also yields across turns",()=>worker(true,true,"explicit"));
test("a fast read drives another real turn before the planner and a slow public lookup finish",()=>worker(true,true,"explicit","fast"));
test("an omitted planner mode advances a fast independent read just like explicit design",()=>worker(true,true,"explicit","legacy"));
test("an all-pending wave waits for the first observation, not another empty turn",()=>worker(true,true,"explicit","late"));
test("unmarked write still hands off immediately to the model",{timeout:10000},()=>worker(true,true,"explicit","idle"));
test("last independent write can yield until the first read, saving one empty turn",{timeout:10000},()=>worker(true,true,"explicit","yield"));
test("failed final write is corrected before waiting",{timeout:10000},()=>worker(true,true,"explicit","error"));
test("reads ready during the model call do not wait for a pending plan or consume later events",{timeout:5000},async t=>{
  const store=await Store.open(":memory:");
  const root=await store.newSession({asyncCoordinator:true,workLinesV1:true});
  const c=new AsyncCoordinator(root,2,async()=>assert.fail(),assert.fail,text=>text);
  let release!:()=>void;
  const plan=new Promise<void>(r=>{release=r;});
  const delivered:string[]=[];
  const receipt=(id:string)=>async()=>{delivered.push(id);return {value:{ok:true}};};
  try{
    c.trackPlan(call("plan","consult",{}),plan,receipt("plan"));
    for(const id of ["a","b"]) c.trackRead(call(id,"read",{}),Promise.resolve(),receipt(id));
    await new Promise<void>(r=>setImmediate(r));
    await c.wait({steer:[]},t.signal);
    await c.flush(store,()=>assert.fail());
    assert.deepEqual(delivered,["a","b"]);
    assert(c.planning);
    const next=c.wait({steer:[]},t.signal);
    release();
    await next;
    await c.flush(store,()=>assert.fail());
    assert.deepEqual(delivered,["a","b","plan"]);
    assert(!c.busy);
  }finally{release();await c.close();await store.close();}
});
test("a superseded reference does not silently switch to new bytes",()=>worker(false,false,"updated"));
test("changing the audience after selection invalidates a transfer",()=>worker(false,false,"scope"));
test("publishing requires an aligned current revision; edits invalidate it and no draft is replayed",()=>worker(true,false,"publish"));

test("general work: formal design waits for alignment, advice and source lookup do not", async () => {
  const store = await Store.open(":memory:");
  try {
    const root = await store.newSession({taskId:"t",employeeId:"bot",ownerId:"owner",asyncCoordinator:true,
      codingAdvisersV1:true,codingDesignV2:true,workLinesV1:true,alignmentV1:true});
    await store.save("employee","bot",{id:"bot",ownerId:"owner",experimentalAlignment:true});
    const task = {id:"t",employeeId:"bot",status:"running",workKind:"general",workSession:root.id,
      text:"核对并整理方案",cwd:"/repo",createdAt:1,profile:"lightweight",owner:{token:"",name:"example"}} as Task;
    const gate = new CodingAdviserGate(store,root,async()=>assert.fail("no planner before alignment"),new Redactor(),p=>p.endsWith(".ts"));
    assert.equal(await gate.before(task,[call("r","read",{path:"/repo/src/file.ts"})],signal),undefined);
    assert.equal(await gate.before(task,[call("a","consult",{role:"planner",mode:"advice",question:"建议？"})],signal),undefined);
    for (const c of [call("d","consult",{role:"planner",mode:"design",question:"正式方案？"}),
      call("p","write",{path:"/repo/notes.md",content:doc,_intent:"design"})]) {
      assert.equal((await gate.before(task,[c],signal))?.value.code,"alignment_needed");
    }
    assert.equal((await gate.before({...task,workKind:"coding"},[call("f","task_complete",{summary:"done",evidence:"none"})],signal))?.value.code,"alignment_needed");
  } finally { await store.close(); }
});

test("real task: JSON data, shell redirection and a source lookup stay independent; project config still needs a plan", async () => {
  const store=await Store.open(":memory:");
  const dir=await mkdtemp(join(tmpdir(),"workline-data-"));
  const engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;
  try {
    await store.put("models.dev",{at:Date.now(),data:{}});
    await store.put("config",{model:"p/main",scenes:{scheduler_main:["p/main"],lightweight:["p/main"],planner:["p/main"],verifier:["p/main"]},
      provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{main:{modalities:{input:["text"]},limit:{context:128000,output:8192}}}}}});
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
    const emp=await engine.employee.for((await engine.employee.create({name:"清单",cwd:dir},"owner")).id);
    await emp.updateProfile(p=>{p.experimentalAlignment=false;});
    const {value:{id}}=await emp.execute("",{action:"add",kind:"todo",text:"查询现有实现，记录结果",workKind:"general"});
    await writeFile(join(dir,"entry.ts"),"export const n = 7");
    const path=join(dir,"records.json"), manifest=join(dir,"package.json");
    const content=JSON.stringify([{id:"A",summary:doc}]);
    let turn=0, plans=0;
    engine.providers.chat=async (_m,_s,_r,_d,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      if(scene==="planner"){assert.equal(turn,4);plans++;return {role:"assistant",text:design};}
      const reply=(...calls:Call[])=>({role:"assistant" as const,calls});
      switch(++turn){
        case 1:return reply(call("source","read",{path:join(dir,"entry.ts")}));
        case 2:return reply(call("list","write",{path,content,_workKind:"general"}));
        case 3:return reply(call("copy","bash",{command:"echo '{}' > copy.json",_workKind:"general"}));
        case 4:return reply(call("project","write",{path:manifest,content:"{}",_workKind:"general",_intent:"operate"}));
        case 5:return reply(call("pause","task_ask_user",{question:"确认工程修改范围？"}));
        default:throw Error("unexpected turn");
      }
    };
    await emp.update(s=>{emp.task(s,id).status="running";});emp.busy.set(id,{session:"",computer:false});
    await emp.run(emp.task(await emp.state(),id));
    const task=(await emp.findTask(id))!;
    const tools=(await store.messages(task.workSession!)).filter(m=>m.role==="tool");
    assert.equal(task.status,"waiting");
    assert.equal(plans,1);
    for(const key of ["source","list","copy"]) assert.equal(tools.filter(m=>m.callId===key&&!m.error).length,1,key);
    assert.match(tools.find(m=>m.callId==="project")?.text||"",/coding_plan_ready/);
    assert.equal(await readFile(path,"utf8"),content);
    assert.equal((await readFile(join(dir,"copy.json"),"utf8")).trim(),"{}");
    await assert.rejects(readFile(manifest),{code:"ENOENT"});
  } finally {await engine.close();await store.close();await rm(dir,{recursive:true,force:true});}
});
